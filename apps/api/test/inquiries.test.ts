import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type Api, type ResendStub, jsonInit, startApi, startOfHourWindow, startOfRateWindow, stubResend, waitForLog } from "./helpers";

const RATE_LIMIT = 5; // RL_INQUIRY in wrangler.toml
const HOURLY_EMAIL_LIMIT = 5; // INQUIRY_EMAIL_HOURLY_LIMIT in wrangler.toml

function inquiry(overrides: Record<string, unknown> = {}) {
  return { name: "Test Person", email: "person@example.com", company: "Example", message: "Hello there.", ...overrides };
}

async function storedCount(api: Api): Promise<number> {
  const row = await (await api.db()).prepare("SELECT COUNT(*) AS n FROM inquiries").first<{ n: number }>();
  return row?.n ?? 0;
}

describe("contact form (/api/inquiries)", () => {
  let api: Api;
  let resend: ResendStub;

  beforeAll(async () => {
    api = await startApi({ secrets: { RESEND_API_KEY: "re_test_key" } });
  });

  afterAll(async () => {
    await api?.close();
  });

  beforeEach(async () => {
    // Fresh storage and limiter counts for every test.
    await api.harness.reset();
    resend = stubResend();
  });

  afterEach(() => {
    resend.restore();
  });

  it("stores a message and emails it", async () => {
    const response = await api.call("/api/inquiries", jsonInit(inquiry(), { ip: "203.0.113.1" }));
    expect(response.status).toBe(201);
    const { id } = (await response.json()) as { id: string };
    expect(await storedCount(api)).toBe(1);
    expect(resend.calls).toHaveLength(1);
    expect(resend.calls[0].body).toContain(id);
  });

  it("refuses an invalid email address (400)", async () => {
    for (const email of ["not-an-email", "a b@example.com", "person@example", `${"a".repeat(250)}@example.com`]) {
      const response = await api.call("/api/inquiries", jsonInit(inquiry({ email }), { ip: "203.0.113.2" }));
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ code: "INVALID_EMAIL" });
    }
    expect(await storedCount(api)).toBe(0);
    expect(resend.calls).toHaveLength(0);
  });

  it("refuses an oversized body before parsing it (413)", async () => {
    for (const size of [17_000, 3_000_000]) {
      const response = await api.call("/api/inquiries", jsonInit(inquiry({ message: "x".repeat(size) }), { ip: "203.0.113.3" }));
      expect(response.status).toBe(413);
      expect(await response.json()).toMatchObject({ code: "PAYLOAD_TOO_LARGE" });
    }
    expect(await storedCount(api)).toBe(0);
    expect(resend.calls).toHaveLength(0);
  });

  it("limits messages per client IP (429)", async () => {
    await startOfRateWindow();
    for (let i = 0; i < RATE_LIMIT; i++) {
      expect((await api.call("/api/inquiries", jsonInit(inquiry(), { ip: "203.0.113.4" }))).status).toBe(201);
    }
    const limited = await api.call("/api/inquiries", jsonInit(inquiry(), { ip: "203.0.113.4" }));
    expect(limited.status).toBe(429);
    expect(limited.headers.get("Retry-After")).toBeTruthy();
    expect(await limited.json()).toMatchObject({ code: "RATE_LIMITED" });
    // Another address isn't affected.
    expect((await api.call("/api/inquiries", jsonInit(inquiry(), { ip: "198.51.100.4" }))).status).toBe(201);
    expect(await storedCount(api)).toBe(RATE_LIMIT + 1);
  });

  it("stores messages past the global email cap without emailing them", async () => {
    await startOfHourWindow();
    const total = HOURLY_EMAIL_LIMIT + 2;
    for (let i = 0; i < total; i++) {
      expect((await api.call("/api/inquiries", jsonInit(inquiry(), { ip: `192.0.2.${i + 10}` }))).status).toBe(201);
    }
    expect(await storedCount(api)).toBe(total);
    expect(resend.calls).toHaveLength(HOURLY_EMAIL_LIMIT);
  });

  it("logs a failed send without the message, and still answers 201", async () => {
    resend.restore();
    resend = stubResend(403);
    const secret = "do-not-log-this-message";
    const response = await api.call("/api/inquiries", jsonInit(inquiry({ message: secret }), { ip: "203.0.113.6" }));
    expect(response.status).toBe(201);
    const { id } = (await response.json()) as { id: string };
    expect(resend.calls).toHaveLength(1);
    const logged = await waitForLog(api.harness, (message, level) => level === "error" && message.includes("Resend refused"));
    expect(logged).toBe(`Resend refused the email for inquiry ${id}: HTTP 403 (validation_error).`);
    expect(api.harness.getLogs().some((log) => log.message.includes(secret))).toBe(false);
  });
});
