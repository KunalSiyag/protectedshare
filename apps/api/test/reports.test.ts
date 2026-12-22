import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type Api, type ResendStub, jsonInit, randomBase64Url, sha256Base64Url, startApi, stubResend, waitForLog } from "./helpers";

function report(overrides: Record<string, unknown> = {}) {
  return { kind: "note", id: "abcde", reason: "phishing", details: "Asks for a bank login.", ...overrides };
}

/** Claims a room as the web client does and posts one message to it. Returns the room's auth token. */
async function openRoomWithMessage(api: Api, roomId: string): Promise<string> {
  const token = randomBase64Url();
  const claim = await api.call(`/api/chat/${roomId}/claim`, jsonInit({ authHash: sha256Base64Url(token) }, { ip: "198.51.100.30" }));
  expect(claim.status).toBe(201);
  const message = await api.call(
    `/api/chat/${roomId}`,
    jsonInit({ payload: { encryptedBlob: randomBase64Url(24), iv: randomBase64Url(12), v: 2 } }, { headers: { "X-Auth-Token": token } }),
  );
  expect(message.status).toBe(201);
  return token;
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

  it("stores a chat room report by room id and emails it with the burn command", async () => {
    await openRoomWithMessage(api, "RoomCode2345");
    const response = await api.call(
      "/api/reports",
      jsonInit(report({ kind: "chat", id: "RoomCode2345", reason: "illegal", details: "Threats in the room." }), { ip: "203.0.113.22" }),
    );
    expect(response.status).toBe(201);
    const { id } = (await response.json()) as { id: string };
    const row = await (await api.db()).prepare("SELECT kind, target_id FROM abuse_reports WHERE id = ?").bind(id).first<{ kind: string; target_id: string }>();
    expect(row).toEqual({ kind: "chat", target_id: "RoomCode2345" });
    await vi.waitFor(() => expect(resend.calls).toHaveLength(1));
    const email = JSON.parse(resend.calls[0].body) as { subject: string; html: string };
    expect(email.subject).toBe("Abuse report (illegal): chat RoomCode2345");
    expect(email.html).toContain("<strong>Room:</strong> chat <code>RoomCode2345</code>");
    expect(email.html).toContain("<strong>Still on the server:</strong> yes");
    expect(email.html).toContain("DELETE /api/admin/chat/RoomCode2345");
  });

  it("takes room codes up to the 128 characters a room id allows", async () => {
    const longCode = "c".repeat(128);
    const accepted = await api.call("/api/reports", jsonInit(report({ kind: "chat", id: longCode }), { ip: "203.0.113.23" }));
    expect(accepted.status).toBe(201);
    const tooLong = await api.call("/api/reports", jsonInit(report({ kind: "chat", id: `${longCode}c` }), { ip: "203.0.113.23" }));
    expect(tooLong.status).toBe(400);
    const longShareId = await api.call("/api/reports", jsonInit(report({ kind: "note", id: "n".repeat(65) }), { ip: "203.0.113.23" }));
    expect(longShareId.status).toBe(400);
  });

  it("refuses a chat room report that carries the room key, and stores nothing", async () => {
    const details = "They sent https://protectedshare.me/chat#r=RoomCode2345&k=abcdefghijklmnop";
    const response = await api.call("/api/reports", jsonInit(report({ kind: "chat", id: "RoomCode2345", details }), { ip: "203.0.113.24" }));
    expect(response.status).toBe(400);
    expect(((await response.json()) as { code: string }).code).toBe("KEY_IN_REPORT");
    const stored = await (await api.db()).prepare("SELECT COUNT(*) AS n FROM abuse_reports").first<{ n: number }>();
    expect(stored?.n).toBe(0);
    expect(resend.calls).toHaveLength(0);
  });
});

describe("admin takedown of a chat room (/api/admin/chat/:id)", () => {
  const adminToken = randomBase64Url(32);
  let api: Api;

  beforeAll(async () => {
    api = await startApi({ secrets: { ADMIN_TOKEN: adminToken } });
  });

  afterAll(async () => {
    await api?.close();
  });

  beforeEach(async () => {
    await api.harness.reset();
  });

  it("burns the room: its messages and claim are deleted, and the burn is recorded for open streams", async () => {
    const roomToken = await openRoomWithMessage(api, "TakeDown2345");
    const takedown = await api.call("/api/admin/chat/TakeDown2345", { method: "DELETE", headers: { "X-Admin-Token": adminToken } });
    expect(takedown.status).toBe(200);
    expect(await takedown.json()).toEqual({ kind: "chat", id: "TakeDown2345", deleted: true, receiptRevoked: false });

    const db = await api.db();
    const left = await db.prepare(
      `SELECT (SELECT COUNT(*) FROM chat_messages WHERE room_id = ?1) AS messages,
              (SELECT COUNT(*) FROM chat_rooms WHERE room_id = ?1) AS rooms,
              (SELECT COUNT(*) FROM chat_deletions WHERE room_id = ?1 AND message_id = '__room__') AS burns`,
    ).bind("TakeDown2345").first<{ messages: number; rooms: number; burns: number }>();
    expect(left).toEqual({ messages: 0, rooms: 0, burns: 1 });

    const read = await api.call("/api/chat/TakeDown2345?since=0", { headers: { "X-Auth-Token": roomToken } });
    expect(read.status).toBe(200);
    expect(((await read.json()) as { messages: unknown[] }).messages).toHaveLength(0);

    const again = await api.call("/api/admin/chat/TakeDown2345", { method: "DELETE", headers: { "X-Admin-Token": adminToken } });
    expect(await again.json()).toEqual({ kind: "chat", id: "TakeDown2345", deleted: false, receiptRevoked: false });
  });

  it("needs the admin token", async () => {
    await openRoomWithMessage(api, "KeepThis2345");
    const refused = await api.call("/api/admin/chat/KeepThis2345", { method: "DELETE", headers: { "X-Admin-Token": randomBase64Url(32) } });
    expect(refused.status).toBe(401);
    const rooms = await (await api.db()).prepare("SELECT COUNT(*) AS n FROM chat_rooms WHERE room_id = ?").bind("KeepThis2345").first<{ n: number }>();
    expect(rooms?.n).toBe(1);
  });
});
