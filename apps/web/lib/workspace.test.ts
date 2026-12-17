import { afterEach, describe, expect, it, vi } from "vitest";
import { derivePasswordProof, encrypt } from "@protectedshare/crypto";
import { openWorkspace } from "./workspace";

const PASSWORD = "correct horse battery staple";
const WRONG_PASSWORD = "not the password";

/** base64url(SHA-256(password)): the unsalted legacy proof, precomputed. */
const LEGACY_PROOF = {
  password: "xLvLH77JnWW_WdhcjLYu4tuWPw_hBvSD2a-nO9Tjmoo",
  wrongPassword: "75a0sLNZxWOWsmcB97rWNpUn4h4Ux_wJtv5o3BxMcfU",
};

const INVALID = { error: "Invalid username or password.", code: "INVALID_CREDENTIALS" };
const NOTES = [{ id: "n1", title: "Groceries", body: "Milk", createdAt: 1, updatedAt: 2 }];

type Call = { url: string; method: string; body: string };

function stubFetch(answer: (url: string, method: string) => Response): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = decodeURIComponent(String(input instanceof Request ? input.url : input));
      const method = init?.method ?? "GET";
      calls.push({ url, method, body: typeof init?.body === "string" ? init.body : "" });
      return answer(url, method);
    }),
  );
  return calls;
}

async function workspaceFor(password: string) {
  const verifier = await encrypt("workspace-auth-verifier", password);
  const vault = await encrypt(JSON.stringify(NOTES), password);
  return { username: "hash", verifier, vault, updatedAt: 1_700_000_000 };
}

function expectNoLegacyProof(calls: Call[], legacyProof: string): void {
  for (const call of calls) {
    expect(call.url).not.toContain(legacyProof);
    expect(call.body).not.toContain(legacyProof);
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("openWorkspace", () => {
  it("sends one request for a wrong password, with the PBKDF2 proof only", async () => {
    const calls = stubFetch(() => Response.json(INVALID, { status: 401 }));

    await expect(openWorkspace("alice", WRONG_PASSWORD)).rejects.toThrow("Invalid username or password.");

    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe("GET");
    expect(calls[0].url).toContain(`?proof=${await derivePasswordProof(WRONG_PASSWORD)}`);
    expectNoLegacyProof(calls, LEGACY_PROOF.wrongPassword);
  });

  it("opens with one request and never calls migrate-proof", async () => {
    const workspace = await workspaceFor(PASSWORD);
    const calls = stubFetch(() => Response.json(workspace));

    await expect(openWorkspace("alice", PASSWORD)).resolves.toEqual({ notes: NOTES, updatedAt: 1_700_000_000 });

    expect(calls).toHaveLength(1);
    expect(calls.some((call) => call.url.includes("migrate-proof"))).toBe(false);
    expectNoLegacyProof(calls, LEGACY_PROOF.password);
  });

  it("upgrades a notepad the server flags as legacy: the old proof goes once, in a POST body, then it opens", async () => {
    const workspace = await workspaceFor(PASSWORD);
    let opens = 0;
    const calls = stubFetch((url, method) => {
      if (method === "POST" && url.endsWith("/migrate-proof")) return Response.json({ success: true });
      opens += 1;
      return opens === 1 ? Response.json({ ...INVALID, legacyProof: true }, { status: 401 }) : Response.json(workspace);
    });

    await expect(openWorkspace("alice", PASSWORD)).resolves.toEqual({ notes: NOTES, updatedAt: 1_700_000_000 });

    const proof = await derivePasswordProof(PASSWORD);
    expect(calls.map((call) => call.method)).toEqual(["GET", "POST", "GET"]);
    expect(calls[1].url).toMatch(/\/api\/workspaces\/[^/?]+\/migrate-proof$/);
    expect(JSON.parse(calls[1].body)).toEqual({ legacyProof: LEGACY_PROOF.password, newProof: proof });
    expect(calls[2].url).toContain(`?proof=${proof}`);
    for (const call of calls) expect(call.url).not.toContain(LEGACY_PROOF.password);
  });

  it("fails a wrong password on a flagged notepad after one legacy check, sent in the body", async () => {
    const calls = stubFetch((url, method) =>
      method === "POST" && url.endsWith("/migrate-proof")
        ? Response.json({ error: "Invalid credentials.", code: "INVALID_CREDENTIALS" }, { status: 401 })
        : Response.json({ ...INVALID, legacyProof: true }, { status: 401 }),
    );

    await expect(openWorkspace("alice", WRONG_PASSWORD)).rejects.toThrow("Invalid username or password.");

    expect(calls.map((call) => call.method)).toEqual(["GET", "POST"]);
    expect(JSON.parse(calls[1].body)).toMatchObject({ legacyProof: LEGACY_PROOF.wrongPassword });
    for (const call of calls) expect(call.url).not.toContain(LEGACY_PROOF.wrongPassword);
  });
});
