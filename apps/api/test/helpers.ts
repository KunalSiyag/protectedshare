import { createHash, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { vi } from "vitest";
import { createTestHarness, type TestHarness } from "wrangler";

/**
 * The API Worker from apps/api/wrangler.toml, run by wrangler's test harness in a local workerd:
 * the real Hono routes over in-memory D1, R2 and rate limiters (fresh for each server). The
 * Worker's outbound fetches go through this process's globalThis.fetch, so stubResend() can
 * answer them.
 */
/** A request to the Worker, from a client at `ip` (sent as CF-Connecting-IP) when given. */
export type CallInit = { method?: string; headers?: Record<string, string>; body?: string | Uint8Array; ip?: string };

export type Api = {
  harness: TestHarness;
  call(path: string, init?: CallInit): Promise<Response>;
  db(): Promise<D1Database>;
  bucket(): Promise<R2Bucket>;
  close(): Promise<void>;
};

export async function startApi(options: { vars?: Record<string, string | number>; secrets?: Record<string, string> } = {}): Promise<Api> {
  const harness = createTestHarness({
    root: fileURLToPath(new URL("..", import.meta.url)),
    workers: [{ configPath: "./wrangler.toml", vars: options.vars, secrets: options.secrets }],
  });
  await harness.listen();
  const worker = () => harness.getWorker<{ DB: D1Database; DROPS_BUCKET: R2Bucket }>();
  return {
    harness,
    async call(path, { ip, ...init } = {}) {
      const headers = { ...init.headers, ...(ip ? { "cf-connecting-ip": ip } : {}) };
      // Miniflare answers with undici's Response, the same API as the Workers one used here.
      return (await worker().fetch(path, { ...init, headers })) as unknown as Response;
    },
    db: async () => (await worker().getEnv()).DB,
    bucket: async () => (await worker().getEnv()).DROPS_BUCKET,
    close: () => harness.close(),
  };
}

/** POSTs (or PUTs) a JSON body. */
export function jsonInit(body: unknown, init: CallInit = {}): CallInit {
  return { method: "POST", ...init, headers: { "Content-Type": "application/json", ...init.headers }, body: JSON.stringify(body) };
}

export function base64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

/** A random base64url value of `bytes` bytes (a 32-byte one is 43 characters, like a SHA-256 hash). */
export function randomBase64Url(bytes = 32): string {
  return base64Url(randomBytes(bytes));
}

export function sha256Base64Url(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("base64url");
}

/** Waits until a runtime log line matches (logs arrive from workerd shortly after the response). */
export async function waitForLog(server: TestHarness, match: (message: string, level: string) => boolean, timeoutMs = 5_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = server.getLogs().find((log) => match(log.message, log.level));
    if (found) return found.message;
    if (Date.now() > deadline) throw new Error("No matching runtime log line.");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/**
 * Local rate limiters count in windows aligned to the wall clock (60 seconds here). A test that
 * needs several hits in one window waits out the end of the current one first.
 */
export async function startOfRateWindow(minRemainingMs = 5_000): Promise<void> {
  const remaining = 60_000 - (Date.now() % 60_000);
  if (remaining < minRemainingMs) await new Promise((resolve) => setTimeout(resolve, remaining + 250));
}

/**
 * The email budget counts per UTC hour and day (lib/email-budget.ts). A test that counts emails over
 * several requests waits out the end of the current hour first, so its counts can't reset halfway.
 */
export async function startOfHourWindow(minRemainingMs = 15_000): Promise<void> {
  const remaining = 3_600_000 - (Date.now() % 3_600_000);
  if (remaining < minRemainingMs) await new Promise((resolve) => setTimeout(resolve, remaining + 250));
}

export type ResendStub = { calls: Array<{ url: string; body: string }>; restore(): void };

/** Answers the Worker's calls to Resend with `status` and passes every other fetch through. */
export function stubResend(status = 200): ResendStub {
  const realFetch = globalThis.fetch;
  const calls: ResendStub["calls"] = [];
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith("https://api.resend.com/")) return realFetch(input, init);
    const body = init?.body ? await new Response(init.body).text() : "";
    calls.push({ url, body });
    return status === 200
      ? Response.json({ id: "email_test" })
      : Response.json({ statusCode: status, name: "validation_error", message: "The domain is not verified." }, { status });
  });
  return { calls, restore: () => spy.mockRestore() };
}
