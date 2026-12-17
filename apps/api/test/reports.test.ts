import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type Api, type ResendStub, jsonInit, startApi, stubResend, waitForLog } from "./helpers";

function report(overrides: Record<string, unknown> = {}) {
  return { kind: "note", id: "abcde", reason: "phishing", details: "Asks for a bank login.", ...overrides };
}

describe("abuse reports (/api/reports)", () => {
  let api: Api;
  let resend: ResendStub;

  beforeAll(async () => {
    api = await startApi({ secrets: { RESEND_API_KEY: "re_test_key" } });
  });

  afterAll(async () => {
    await api?.close();
  });

  beforeEach(async () => {
    await api.harness.reset();
    resend = stubResend();
  });

  afterEach(() => {
    resend.restore();
  });

  it("stores a report and emails it to the operator", async () => {
    const response = await api.call("/api/reports", jsonInit(report(), { ip: "203.0.113.20" }));
    expect(response.status).toBe(201);
    const { id } = (await response.json()) as { id: string };
    const row = await (await api.db()).prepare("SELECT target_id FROM abuse_reports WHERE id = ?").bind(id).first<{ target_id: string }>();
    expect(row?.target_id).toBe("abcde");
    await vi.waitFor(() => expect(resend.calls).toHaveLength(1));
    expect(resend.calls[0].body).toContain(id);
  });

  it("logs a failed send without the report's details or contact, and still answers 201", async () => {
    resend.restore();
    resend = stubResend(403);
    const details = "do-not-log-these-details";
    const contact = "reporter@example.com";
    const response = await api.call("/api/reports", jsonInit(report({ id: "fghij", details, contact }), { ip: "203.0.113.21" }));
    expect(response.status).toBe(201);
    const { id } = (await response.json()) as { id: string };
    const logged = await waitForLog(api.harness, (message, level) => level === "error" && message.includes("Resend refused"));
    expect(logged).toBe(`Resend refused the email for abuse report ${id}: HTTP 403 (validation_error).`);
    expect(resend.calls).toHaveLength(1);
    expect(api.harness.getLogs().some((log) => log.message.includes(details) || log.message.includes(contact))).toBe(false);
  });
});
