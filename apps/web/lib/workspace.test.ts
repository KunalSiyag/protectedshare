import { afterEach, describe, expect, it, vi } from "vitest";
import { derivePasswordProof, encrypt } from "@protectedshare/crypto";
import { openWorkspace } from "./workspace";

const PASSWORD = "correct horse battery staple";
const WRONG_PASSWORD = "not the password";

/** base64url(SHA-256(password)): the unsalted legacy proof the old open flow sent after any 401, precomputed. */
const LEGACY_PROOF = {
  password: "xLvLH77JnWW_WdhcjLYu4tuWPw_hBvSD2a-nO9Tjmoo",
  wrongPassword: "75a0sLNZxWOWsmcB97rWNpUn4h4Ux_wJtv5o3BxMcfU",
};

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
    const calls = stubFetch(() => Response.json({ error: "Invalid username or password.", code: "INVALID_CREDENTIALS" }, { status: 401 }));

    await expect(openWorkspace("alice", WRONG_PASSWORD)).rejects.toThrow("Invalid username or password.");

    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe("GET");
    expect(calls[0].url).toContain(`?proof=${await derivePasswordProof(WRONG_PASSWORD)}`);
    expectNoLegacyProof(calls, LEGACY_PROOF.wrongPassword);
  });

  it("opens with one request and never calls migrate-proof", async () => {
    const notes = [{ id: "n1", title: "Groceries", body: "Milk", createdAt: 1, updatedAt: 2 }];
    const verifier = await encrypt("workspace-auth-verifier", PASSWORD);
    const vault = await encrypt(JSON.stringify(notes), PASSWORD);
    const calls = stubFetch(() => Response.json({ username: "hash", verifier, vault, updatedAt: 1_700_000_000 }));

    await expect(openWorkspace("alice", PASSWORD)).resolves.toEqual({ notes, updatedAt: 1_700_000_000 });

    expect(calls).toHaveLength(1);
    expect(calls.some((call) => call.url.includes("migrate-proof"))).toBe(false);
    expectNoLegacyProof(calls, LEGACY_PROOF.password);
  });
});
