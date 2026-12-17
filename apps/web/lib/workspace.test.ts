import { afterEach, describe, expect, it, vi } from "vitest";
import { derivePasswordProof, encrypt } from "@protectedshare/crypto";
import { deleteWorkspace, openWorkspace } from "./workspace";

const PASSWORD = "correct horse battery staple";
const WRONG_PASSWORD = "not the password";

/** base64url(SHA-256(password)): the unsalted legacy proof, precomputed. */
const LEGACY_PROOF = {
  password: "xLvLH77JnWW_WdhcjLYu4tuWPw_hBvSD2a-nO9Tjmoo",
  wrongPassword: "75a0sLNZxWOWsmcB97rWNpUn4h4Ux_wJtv5o3BxMcfU",
};

const INVALID = { error: "Invalid username or password.", code: "INVALID_CREDENTIALS" };
const NOTES = [{ id: "n1", title: "Groceries", body: "Milk", createdAt: 1, updatedAt: 2 }];

/** `proof` is the X-Workspace-Token header, or null when the request has none. */
type Call = { url: string; method: string; body: string; proof: string | null };

function stubFetch(answer: (url: string, method: string) => Response): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = decodeURIComponent(String(input instanceof Request ? input.url : input));
      const method = init?.method ?? "GET";
      const proof = new Headers(init?.headers).get("X-Workspace-Token");
      calls.push({ url, method, body: typeof init?.body === "string" ? init.body : "", proof });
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
    expect(call.proof).not.toBe(legacyProof);
  }
}

function expectNoQuery(calls: Call[]): void {
  for (const call of calls) expect(call.url).not.toContain("?");
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("openWorkspace", () => {
  it("sends one request for a wrong password, with the PBKDF2 proof in the header only", async () => {
    const calls = stubFetch(() => Response.json(INVALID, { status: 401 }));

    await expect(openWorkspace("alice", WRONG_PASSWORD)).rejects.toThrow("Invalid username or password.");

    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe("GET");
    expect(calls[0].proof).toBe(await derivePasswordProof(WRONG_PASSWORD));
    expectNoQuery(calls);
    expectNoLegacyProof(calls, LEGACY_PROOF.wrongPassword);
  });

  it("opens with one request and never calls migrate-proof", async () => {
    const workspace = await workspaceFor(PASSWORD);
    const calls = stubFetch(() => Response.json(workspace));

    await expect(openWorkspace("alice", PASSWORD)).resolves.toEqual({ notes: NOTES, updatedAt: 1_700_000_000 });

    expect(calls).toHaveLength(1);
    expect(calls[0].proof).toBe(await derivePasswordProof(PASSWORD));
    expect(calls.some((call) => call.url.includes("migrate-proof"))).toBe(false);
    expectNoQuery(calls);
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
    expect(calls[1].proof).toBeNull();
    expect(calls[2].proof).toBe(proof);
    expectNoQuery(calls);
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
    expectNoQuery(calls);
    for (const call of calls) expect(call.url).not.toContain(LEGACY_PROOF.wrongPassword);
  });
});

describe("deleteWorkspace", () => {
  it("sends the PBKDF2 proof in the header, not the URL", async () => {
    const calls = stubFetch(() => Response.json({ success: true }));

    await deleteWorkspace("alice", PASSWORD);

    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe("DELETE");
    expect(calls[0].proof).toBe(await derivePasswordProof(PASSWORD));
    expectNoQuery(calls);
  });
});
