import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LEGACY_PROOF_CUTOFF, MAX_WORKSPACE_BODY_BYTES, MAX_WORKSPACE_SMALL_BODY_BYTES, MAX_WORKSPACE_VAULT_CHARS } from "../src/lib/workspaces";
import { type Api, type CallInit, jsonInit, randomBase64Url, startApi, waitForLog } from "./helpers";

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

/** 2026-06-20: a notepad from before the PBKDF2 proof. */
const BEFORE_CUTOFF = 1_781_913_600;
/** A proof as the API stores it: "h1:" + base64url(SHA-256(proof)). */
const HASHED_PROOF = /^h1:[A-Za-z0-9_-]{43}$/;

/** Sets a notepad row the way older versions left it: a raw proof (legacy or PBKDF2) and older dates. */
async function setRow(api: Api, username: string, fields: { proof?: string; createdAt?: number; updatedAt?: number }): Promise<void> {
  const db = await api.db();
  const key = username.toLowerCase();
  if (fields.proof !== undefined) await db.prepare("UPDATE workspaces SET password_proof = ? WHERE username = ?").bind(fields.proof, key).run();
  if (fields.createdAt !== undefined) await db.prepare("UPDATE workspaces SET created_at = ? WHERE username = ?").bind(fields.createdAt, key).run();
  if (fields.updatedAt !== undefined) await db.prepare("UPDATE workspaces SET updated_at = ? WHERE username = ?").bind(fields.updatedAt, key).run();
}

async function proofColumn(api: Api, username: string): Promise<string | undefined> {
  const db = await api.db();
  const row = await db.prepare("SELECT password_proof FROM workspaces WHERE username = ?").bind(username.toLowerCase()).first<{ password_proof: string }>();
  return row?.password_proof;
}

/** A request carrying the proof the way the web client sends it on GET and DELETE. */
function withProof(proof: string, init: CallInit = {}): CallInit {
  return { ...init, headers: { ...init.headers, "X-Workspace-Token": proof } };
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

  it("takes the proof from the X-Workspace-Token header and stores only its hash", async () => {
    const { username, passwordProof, body } = newNotepad();
    expect((await api.call("/api/workspaces", jsonInit(body))).status).toBe(201);
    const stored = await proofColumn(api, username);
    expect(stored).toMatch(HASHED_PROOF);
    expect(stored).not.toContain(passwordProof);

    expect((await api.call(`/api/workspaces/${username}`, withProof(passwordProof))).status).toBe(200);
    // Clients from before the header still send ?proof=.
    expect((await api.call(`/api/workspaces/${username}?proof=${passwordProof}`)).status).toBe(200);
    const missing = await api.call(`/api/workspaces/${username}`);
    expect(missing.status).toBe(400);
    expect(await missing.json()).toMatchObject({ code: "INVALID_PASSWORD_PROOF" });
    // What the table holds doesn't open the notepad.
    expect((await api.call(`/api/workspaces/${username}`, withProof(String(stored).slice("h1:".length)))).status).toBe(401);

    expect((await api.call(`/api/workspaces/${username}`, withProof(passwordProof, { method: "DELETE" }))).status).toBe(200);
    expect((await api.call(`/api/workspaces/${username}`, withProof(passwordProof))).status).toBe(404);
  });

  it("allows the X-Workspace-Token header in the CORS preflight", async () => {
    const response = await api.call("/api/workspaces/abc", {
      method: "OPTIONS",
      headers: { Origin: "https://protectedshare.me", "Access-Control-Request-Method": "GET", "Access-Control-Request-Headers": "x-workspace-token" },
    });
    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-headers")?.toLowerCase()).toContain("x-workspace-token");
  });

  it("rewrites a raw stored proof to its hash after a header, save or heartbeat check, never after ?proof=", async () => {
    const opened = newNotepad();
    expect((await api.call("/api/workspaces", jsonInit(opened.body))).status).toBe(201);
    await setRow(api, opened.username, { proof: opened.passwordProof });
    expect((await api.call(`/api/workspaces/${opened.username}?proof=${opened.passwordProof}`)).status).toBe(200);
    expect(await proofColumn(api, opened.username)).toBe(opened.passwordProof);
    expect((await api.call(`/api/workspaces/${opened.username}`, withProof(opened.passwordProof))).status).toBe(200);
    expect(await proofColumn(api, opened.username)).toMatch(HASHED_PROOF);
    expect((await api.call(`/api/workspaces/${opened.username}`, withProof(opened.passwordProof))).status).toBe(200);

    const saved = newNotepad();
    expect((await api.call("/api/workspaces", jsonInit(saved.body))).status).toBe(201);
    await setRow(api, saved.username, { proof: saved.passwordProof });
    const save = await api.call(`/api/workspaces/${saved.username}`, jsonInit({ passwordProof: saved.passwordProof, vault: vault(10) }, { method: "PUT" }));
    expect(save.status).toBe(200);
    expect(await proofColumn(api, saved.username)).toMatch(HASHED_PROOF);

    const beating = newNotepad();
    expect((await api.call("/api/workspaces", jsonInit(beating.body))).status).toBe(201);
    await setRow(api, beating.username, { proof: beating.passwordProof });
    const heartbeat = await api.call(`/api/workspaces/${beating.username}/heartbeat`, jsonInit({ passwordProof: beating.passwordProof, clientId: "c1" }));
    expect(heartbeat.status).toBe(200);
    expect(await proofColumn(api, beating.username)).toMatch(HASHED_PROOF);
  });

  it("flags an old notepad on a failed open, and swaps its legacy proof for the hash of the PBKDF2 one", async () => {
    const { username, passwordProof, body } = newNotepad();
    const legacyProof = randomBase64Url();
    expect((await api.call("/api/workspaces", jsonInit(body))).status).toBe(201);
    await setRow(api, username, { proof: legacyProof, createdAt: BEFORE_CUTOFF, updatedAt: BEFORE_CUTOFF });

    const flagged = await api.call(`/api/workspaces/${username}`, withProof(passwordProof));
    expect(flagged.status).toBe(401);
    expect(await flagged.json()).toEqual({ error: "Invalid username or password.", code: "INVALID_CREDENTIALS", legacyProof: true });

    // A wrong legacy proof is refused and changes nothing.
    const wrong = await api.call(`/api/workspaces/${username}/migrate-proof`, jsonInit({ legacyProof: randomBase64Url(), newProof: passwordProof }));
    expect(wrong.status).toBe(401);
    expect(await proofColumn(api, username)).toBe(legacyProof);

    const upgraded = await api.call(`/api/workspaces/${username}/migrate-proof`, jsonInit({ legacyProof, newProof: passwordProof }));
    expect(upgraded.status).toBe(200);
    expect(await proofColumn(api, username)).toMatch(HASHED_PROOF);
    expect((await api.call(`/api/workspaces/${username}`, withProof(passwordProof))).status).toBe(200);
    expect((await api.call(`/api/workspaces/${username}`, withProof(legacyProof))).status).toBe(401);
  });

  it("stops flagging an old notepad once a header open shows it holds the PBKDF2 proof", async () => {
    const { username, passwordProof, body } = newNotepad();
    expect((await api.call("/api/workspaces", jsonInit(body))).status).toBe(201);
    await setRow(api, username, { proof: passwordProof, createdAt: BEFORE_CUTOFF, updatedAt: BEFORE_CUTOFF });

    const before = await api.call(`/api/workspaces/${username}`, withProof(randomBase64Url()));
    expect(await before.json()).toMatchObject({ legacyProof: true });
    expect((await api.call(`/api/workspaces/${username}`, withProof(passwordProof))).status).toBe(200);
    const after = await api.call(`/api/workspaces/${username}`, withProof(randomBase64Url()));
    expect(after.status).toBe(401);
    expect(await after.json()).not.toHaveProperty("legacyProof");
    const refused = await api.call(`/api/workspaces/${username}/migrate-proof`, jsonInit({ legacyProof: passwordProof, newProof: randomBase64Url() }));
    expect(refused.status).toBe(409);
  });

  it("doesn't flag a notepad created or saved since the PBKDF2 proof, or let migrate-proof touch it", async () => {
    const { username, passwordProof, body } = newNotepad();
    expect((await api.call("/api/workspaces", jsonInit(body))).status).toBe(201);
    const stored = await proofColumn(api, username);

    const wrong = await api.call(`/api/workspaces/${username}`, withProof(randomBase64Url()));
    expect(wrong.status).toBe(401);
    expect(await wrong.json()).toEqual({ error: "Invalid username or password.", code: "INVALID_CREDENTIALS" });
    const refused = await api.call(`/api/workspaces/${username}/migrate-proof`, jsonInit({ legacyProof: passwordProof, newProof: randomBase64Url() }));
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: "NOT_LEGACY_WORKSPACE" });
    expect(await proofColumn(api, username)).toBe(stored);

    // A raw proof from before the cutoff, but saved after it: a save needs the PBKDF2 proof, so no flag either.
    await setRow(api, username, { proof: passwordProof, createdAt: BEFORE_CUTOFF, updatedAt: LEGACY_PROOF_CUTOFF });
    const savedSince = await api.call(`/api/workspaces/${username}`, withProof(randomBase64Url()));
    expect(await savedSince.json()).not.toHaveProperty("legacyProof");
    expect((await api.call(`/api/workspaces/${username}/migrate-proof`, jsonInit({ legacyProof: passwordProof, newProof: randomBase64Url() }))).status).toBe(409);
  });

  it("validates and caps the migrate-proof body", async () => {
    const { username, passwordProof, body } = newNotepad();
    expect((await api.call("/api/workspaces", jsonInit(body))).status).toBe(201);
    await setRow(api, username, { proof: passwordProof, createdAt: BEFORE_CUTOFF, updatedAt: BEFORE_CUTOFF });
    const path = `/api/workspaces/${username}/migrate-proof`;

    for (const payload of [{ legacyProof: randomBase64Url() }, { legacyProof: "not base64url!", newProof: randomBase64Url() }, { legacyProof: randomBase64Url(), newProof: "x".repeat(600) }]) {
      const response = await api.call(path, jsonInit(payload));
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ code: "INVALID_PAYLOAD" });
    }
    const oversized = await api.call(path, jsonInit({ legacyProof: randomBase64Url(), newProof: randomBase64Url(), padding: "x".repeat(MAX_WORKSPACE_SMALL_BODY_BYTES) }));
    expect(oversized.status).toBe(413);
    expect(await proofColumn(api, username)).toBe(passwordProof);
  });
});
