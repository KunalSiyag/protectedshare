import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { derivePasswordProof, encrypt } from "@protectedshare/crypto";
import { openWorkspace } from "./workspace";

const PASSWORD = "correct horse battery staple";

/** base64url(SHA-256(password)): the unsalted legacy proof the old open flow sent after any 401. */
function sha256Proof(password: string): string {
  return createHash("sha256").update(password).digest("base64url");
}

type Call = { url: string; method: string; body: string };

function stubFetch(answer: (url: string) => Response): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = decodeURIComponent(String(input instanceof Request ? input.url : input));
      calls.push({ url, method: init?.method ?? "GET", body: typeof init?.body === "string" ? init.body : "" });
      return answer(url);
    }),
  );
  return calls;
}

function expectNoSha256Proof(calls: Call[], password: string): void {
  const hash = sha256Proof(password);
  for (const call of calls) {
    expect(call.url).not.toContain(hash);
    expect(call.body).not.toContain(hash);
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("openWorkspace", () => {
  it("sends one request for a wrong password, with the PBKDF2 proof only", async () => {
    const wrong = "not the password";
    const calls = stubFetch(() => Response.json({ error: "Invalid username or password.", code: "INVALID_CREDENTIALS" }, { status: 401 }));

    await expect(openWorkspace("alice", wrong)).rejects.toThrow("Invalid username or password.");

    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe("GET");
    expect(calls[0].url).toContain(`?proof=${await derivePasswordProof(wrong)}`);
    expectNoSha256Proof(calls, wrong);
  });

  it("opens with one request and never calls migrate-proof", async () => {
    const notes = [{ id: "n1", title: "Groceries", body: "Milk", createdAt: 1, updatedAt: 2 }];
    const verifier = await encrypt("workspace-auth-verifier", PASSWORD);
    const vault = await encrypt(JSON.stringify(notes), PASSWORD);
    const calls = stubFetch(() => Response.json({ username: "hash", verifier, vault, updatedAt: 1_700_000_000 }));

    await expect(openWorkspace("alice", PASSWORD)).resolves.toEqual({ notes, updatedAt: 1_700_000_000 });

    expect(calls).toHaveLength(1);
    expect(calls.some((call) => call.url.includes("migrate-proof"))).toBe(false);
    expectNoSha256Proof(calls, PASSWORD);
  });
});
