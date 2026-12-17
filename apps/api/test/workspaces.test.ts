import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MAX_WORKSPACE_BODY_BYTES, MAX_WORKSPACE_VAULT_CHARS } from "../src/lib/workspaces";
import { type Api, jsonInit, randomBase64Url, startApi, waitForLog } from "./helpers";

/** What the web client sends: base64url SHA-256 values (43 characters, mixed case) and AES-GCM payloads. */
function newNotepad(vaultChars = 64) {
  const username = randomBase64Url();
  const passwordProof = randomBase64Url();
  return {
    username,
    passwordProof,
    body: {
      username,
      passwordProof,
      verifier: { encryptedBlob: randomBase64Url(39), iv: randomBase64Url(12), salt: randomBase64Url(16) },
      vault: { encryptedBlob: "A".repeat(vaultChars), iv: randomBase64Url(12), salt: randomBase64Url(16) },
    },
  };
}

function vault(chars: number) {
  return { encryptedBlob: "B".repeat(chars), iv: randomBase64Url(12), salt: randomBase64Url(16) };
}

async function rowCount(api: Api): Promise<number> {
  const db = await api.db();
  const row = await db.prepare("SELECT COUNT(*) AS n FROM workspaces").first<{ n: number }>();
  return row?.n ?? 0;
}

describe("notepad sync (/api/workspaces)", () => {
  let api: Api;

  beforeAll(async () => {
    api = await startApi();
  });

  afterAll(async () => {
    await api?.close();
  });

  it("creates, opens, saves, heartbeats and deletes a notepad", async () => {
    const { username, passwordProof, body } = newNotepad();
    const created = await api.call("/api/workspaces", jsonInit(body));
    expect(created.status).toBe(201);
    expect(await created.json()).toEqual({ success: true, username: username.toLowerCase() });

    // The client sends the mixed-case hash; the server has always stored it lower-cased.
    const opened = await api.call(`/api/workspaces/${username}?proof=${passwordProof}`);
    expect(opened.status).toBe(200);
    const openedBody = (await opened.json()) as { updatedAt: number; vault: { encryptedBlob: string } };
    expect(openedBody.vault.encryptedBlob).toBe(body.vault.encryptedBlob);
    expect((await api.call(`/api/workspaces/${username.toLowerCase()}?proof=${passwordProof}`)).status).toBe(200);

    // A save just under the vault cap still goes through.
    const big = vault(MAX_WORKSPACE_VAULT_CHARS);
    const saved = await api.call(
      `/api/workspaces/${username}`,
      jsonInit({ passwordProof, vault: big, lastKnownUpdatedAt: openedBody.updatedAt }, { method: "PUT" }),
    );
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({ success: true });
    const reopened = (await (await api.call(`/api/workspaces/${username}?proof=${passwordProof}`)).json()) as { vault: { encryptedBlob: string } };
    expect(reopened.vault.encryptedBlob).toBe(big.encryptedBlob);

    const heartbeat = await api.call(`/api/workspaces/${username}/heartbeat`, jsonInit({ passwordProof, clientId: crypto.randomUUID() }));
    expect(heartbeat.status).toBe(200);
    expect(await heartbeat.json()).toEqual({ success: true, activeOtherUsers: 0 });

    const wrong = await api.call(`/api/workspaces/${username}?proof=${randomBase64Url()}`);
    expect(wrong.status).toBe(401);

    const deleted = await api.call(`/api/workspaces/${username}?proof=${passwordProof}`, { method: "DELETE" });
    expect(deleted.status).toBe(200);
    expect((await api.call(`/api/workspaces/${username}?proof=${passwordProof}`)).status).toBe(404);
  });

  it("refuses a username that isn't the 43-character hash the client sends (400)", async () => {
    const before = await rowCount(api);
    for (const username of ["x".repeat(500_000), randomBase64Url().slice(0, 42), `${randomBase64Url().slice(0, 42)}!`, "alice"]) {
      const response = await api.call("/api/workspaces", jsonInit({ ...newNotepad().body, username }));
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ code: "INVALID_USERNAME" });
    }
    expect(await rowCount(api)).toBe(before);
  });

  it("caps the username on the routes that address an existing notepad (400)", async () => {
    const long = "a".repeat(129);
    const proof = randomBase64Url();
    const responses = await Promise.all([
      api.call(`/api/workspaces/${long}?proof=${proof}`),
      api.call(`/api/workspaces/${long}`, jsonInit({ passwordProof: proof, vault: vault(10) }, { method: "PUT" })),
      api.call(`/api/workspaces/${long}?proof=${proof}`, { method: "DELETE" }),
      api.call(`/api/workspaces/${long}/heartbeat`, jsonInit({ passwordProof: proof, clientId: "c" })),
    ]);
    for (const response of responses) {
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ code: "INVALID_USERNAME" });
    }
  });

  it("refuses an oversized vault or body with 413 and leaves D1 untouched", async () => {
    const before = await rowCount(api);
    const tooBig = await api.call("/api/workspaces", jsonInit({ ...newNotepad().body, vault: vault(MAX_WORKSPACE_VAULT_CHARS + 1) }));
    expect(tooBig.status).toBe(413);
    expect(await tooBig.json()).toMatchObject({ code: "WORKSPACE_TOO_LARGE" });
    const fiveMegabytes = await api.call("/api/workspaces", jsonInit({ ...newNotepad().body, vault: vault(5_000_000) }));
    expect(fiveMegabytes.status).toBe(413);
    expect(await rowCount(api)).toBe(before);

    const { username, passwordProof, body } = newNotepad();
    expect((await api.call("/api/workspaces", jsonInit(body))).status).toBe(201);
    const db = await api.db();
    const stored = await db.prepare("SELECT vault_blob, updated_at FROM workspaces WHERE username = ?").bind(username.toLowerCase()).first();

    const oversizedSave = await api.call(`/api/workspaces/${username}`, jsonInit({ passwordProof, vault: vault(MAX_WORKSPACE_VAULT_CHARS + 1) }, { method: "PUT" }));
    expect(oversizedSave.status).toBe(413);
    expect(await oversizedSave.json()).toMatchObject({ code: "WORKSPACE_TOO_LARGE" });
    // Over the body cap: refused from Content-Length, before the body is read or parsed.
    const oversizedBody = await api.call(
      `/api/workspaces/${username}`,
      jsonInit({ passwordProof, vault: vault(10), padding: "x".repeat(MAX_WORKSPACE_BODY_BYTES) }, { method: "PUT" }),
    );
    expect(oversizedBody.status).toBe(413);
    expect(await oversizedBody.json()).toMatchObject({ code: "PAYLOAD_TOO_LARGE" });
    const heartbeat = await api.call(`/api/workspaces/${username}/heartbeat`, jsonInit({ passwordProof, clientId: "c".repeat(5_000) }));
    expect(heartbeat.status).toBe(413);

    expect(await db.prepare("SELECT vault_blob, updated_at FROM workspaces WHERE username = ?").bind(username.toLowerCase()).first()).toEqual(stored);
  });

  it("answers an oversized vault before any notepad query runs", async () => {
    // A fresh Worker: the workspaces table only exists once a notepad route has queried D1.
    const fresh = await startApi();
    try {
      const response = await fresh.call("/api/workspaces", jsonInit({ ...newNotepad().body, vault: vault(MAX_WORKSPACE_VAULT_CHARS + 1) }));
      expect(response.status).toBe(413);
      const db = await fresh.db();
      const table = await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'workspaces'").first();
      expect(table).toBeNull();
    } finally {
      await fresh.close();
    }
  });

  it("returns a generic message when D1 fails, and logs the details", async () => {
    const { username, passwordProof, body } = newNotepad();
    expect((await api.call("/api/workspaces", jsonInit(body))).status).toBe(201);
    const db = await api.db();
    await db.prepare("CREATE TRIGGER fail_workspace_writes BEFORE INSERT ON workspaces BEGIN SELECT RAISE(ABORT, 'simulated D1 failure'); END").run();
    await db.prepare("CREATE TRIGGER fail_workspace_saves BEFORE UPDATE ON workspaces BEGIN SELECT RAISE(ABORT, 'simulated D1 failure'); END").run();
    try {
      const created = await api.call("/api/workspaces", jsonInit(newNotepad().body));
      expect(created.status).toBe(500);
      const createdBody = await created.json();
      expect(createdBody).toEqual({ error: "Couldn't create the notepad. Try again in a moment.", code: "DATABASE_ERROR" });

      const saved = await api.call(`/api/workspaces/${username}`, jsonInit({ passwordProof, vault: vault(10) }, { method: "PUT" }));
      expect(saved.status).toBe(500);
      expect(await saved.json()).toEqual({ error: "Couldn't save the notepad. Try again in a moment.", code: "DATABASE_ERROR" });

      const logged = await waitForLog(api.harness, (message, level) => level === "error" && message.includes("Failed to create notepad"));
      expect(logged).toContain("simulated D1 failure");
    } finally {
      await db.prepare("DROP TRIGGER fail_workspace_writes").run();
      await db.prepare("DROP TRIGGER fail_workspace_saves").run();
    }
  });
});
