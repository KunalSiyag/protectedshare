import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type Api, jsonInit, randomBase64Url, sha256Base64Url, startApi } from "./helpers";

const LIMIT_MESSAGE =
  "Your account has exceeded D1's free tier daily row write limit. Upgrade to a paid plan or wait until tomorrow (midnight UTC) to continue.";
const BUSY = { error: "ProtectedShare is busy right now. Try again later.", code: "SERVICE_BUSY" };

type Room = { id: string; token: string; headers: Record<string, string> };

function payload() {
  return { encryptedBlob: randomBase64Url(24), iv: randomBase64Url(12), v: 2 };
}

async function claim(api: Api, id: string, token: string): Promise<Response> {
  return api.call(`/api/chat/${id}/claim`, jsonInit({ authHash: sha256Base64Url(token) }));
}

async function openRoom(api: Api, id = randomBase64Url(9)): Promise<Room> {
  const token = randomBase64Url();
  expect((await claim(api, id, token)).status).toBe(201);
  return { id, token, headers: { "X-Auth-Token": token } };
}

async function send(api: Api, room: Room, extra: Record<string, unknown> = {}): Promise<Response> {
  return api.call(`/api/chat/${room.id}`, jsonInit({ payload: payload(), ...extra }, { headers: room.headers }));
}

async function sent(api: Api, room: Room): Promise<string> {
  const response = await send(api, room);
  expect(response.status).toBe(201);
  return ((await response.json()) as { id: string }).id;
}

/** Stands in for D1 refusing writes over the daily limit: every write to these tables fails with its message. */
async function refuseWrites(api: Api, ...tables: string[]): Promise<void> {
  const db = await api.db();
  for (const table of tables) {
    for (const operation of ["INSERT", "UPDATE", "DELETE"]) {
      await db
        .prepare(`CREATE TRIGGER refuse_${table}_${operation} BEFORE ${operation} ON ${table} BEGIN SELECT RAISE(ABORT, '${LIMIT_MESSAGE.replaceAll("'", "''")}'); END`)
        .run();
    }
  }
}

/** Reads a stream until `done` accepts what has arrived, then closes it. */
async function readStream(response: Response, done: (text: string) => boolean, timeoutMs = 15_000): Promise<string> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const deadline = setTimeout(() => void reader.cancel(), timeoutMs);
  let text = "";
  try {
    while (!done(text)) {
      const { value, done: ended } = await reader.read();
      if (ended) break;
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    clearTimeout(deadline);
    await reader.cancel().catch(() => undefined);
  }
  return text;
}

describe("chat reads", () => {
  let api: Api;

  beforeAll(async () => {
    api = await startApi();
  });

  afterAll(async () => {
    await api?.close();
  });

  beforeEach(async () => {
    await api.harness.reset();
  });

  it("delivers a message sent after a quiet stream opened", async () => {
    const room = await openRoom(api);
    const stream = await api.call(`/api/chat/${room.id}/stream?since=0&token=${room.token}`);
    const reading = readStream(stream, (text) => text.includes("event: messages"));
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    const id = await sent(api, room);
    expect(await reading).toContain(id);
  });

  it("ends a stream after 45 seconds, saying where the next one resumes", async () => {
    const room = await openRoom(api);
    const stream = await api.call(`/api/chat/${room.id}/stream?since=0&token=${room.token}`);
    const opened = Date.now();
    const reading = readStream(stream, (text) => text.includes("event: reconnect"), 55_000);
    const id = await sent(api, room);
    const text = await reading;
    expect(Date.now() - opened).toBeLessThan(52_000);
    const resume = Number(/event: reconnect\ndata: \{"since":(\d+)\}/.exec(text)?.[1]);
    const stored = await (await api.db()).prepare("SELECT created_at FROM chat_messages WHERE id = ?").bind(id).first<{ created_at: number }>();
    expect(resume).toBe(stored!.created_at);
  }, 70_000);

  it("reports deletions and burns on an open stream", async () => {
    const room = await openRoom(api);
    const deleteToken = randomBase64Url();
    const posted = await send(api, room, { deleteHash: sha256Base64Url(deleteToken) });
    const message = (await posted.json()) as { id: string; createdAt: number };

    const stream = await api.call(`/api/chat/${room.id}/stream?since=${message.createdAt}&token=${room.token}`);
    const reading = readStream(stream, (text) => text.includes("event: burned"));
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    const deleted = await api.call(`/api/chat/${room.id}/messages/${message.id}`, { method: "DELETE", headers: { ...room.headers, "X-Delete-Token": deleteToken } });
    expect(deleted.status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    await api.call(`/api/chat/${room.id}`, { method: "DELETE", headers: room.headers });

    const text = await reading;
    expect(text).toContain("event: deleted");
    expect(text).toContain("event: burned");
  });

  it("sends nothing from a room claimed after an open stream started", async () => {
    const id = randomBase64Url(9);
    const stream = await api.call(`/api/chat/${id}/stream?since=0`);
    const reading = readStream(stream, (text) => text.includes("event: error"));
    await new Promise((resolve) => setTimeout(resolve, 500));
    const room = await openRoom(api, id);
    const message = await sent(api, room);

    const text = await reading;
    expect(text).toContain("ROOM_AUTH_CHANGED");
    expect(text).not.toContain(message);
  });

  it("still joins and reads a room while writes are refused", async () => {
    const room = await openRoom(api);
    const kept = await sent(api, room);
    const db = await api.db();
    await db.prepare("UPDATE chat_rooms SET last_active_at = 0").run();
    await db
      .prepare("INSERT INTO chat_messages (id, room_id, encrypted_blob, iv, salt, created_at, expires_at) VALUES ('old', ?, 'x', 'y', '', 1, 2)")
      .bind(room.id)
      .run();
    await refuseWrites(api, "chat_messages", "chat_rooms", "chat_room_presence", "chat_deletions");

    expect((await claim(api, room.id, room.token)).status).toBe(200);
    const list = await api.call(`/api/chat/${room.id}?since=0`, { headers: room.headers });
    expect(list.status).toBe(200);
    const { messages } = (await list.json()) as { messages: Array<{ id: string }> };
    expect(messages.map((message) => message.id)).toEqual([kept]);

    const stream = await api.call(`/api/chat/${room.id}/stream?since=0&token=${room.token}`);
    const text = await readStream(stream, (seen) => seen.includes("event: presence"));
    expect(text).toContain(kept);
    expect(text).not.toContain("event: error");
  });

  it("answers a refused write with a plain busy message", async () => {
    const room = await openRoom(api);
    await refuseWrites(api, "chat_messages", "chat_rooms", "chat_room_presence", "notes");

    const origin = { Origin: "https://protectedshare.me" };
    const message = await api.call(`/api/chat/${room.id}`, jsonInit({ payload: payload() }, { headers: { ...room.headers, ...origin } }));
    expect(message.status).toBe(503);
    expect(message.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(Number(message.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(await message.json()).toEqual(BUSY);

    const newRoom = await claim(api, randomBase64Url(9), randomBase64Url());
    expect([newRoom.status, await newRoom.json()]).toEqual([503, BUSY]);

    const beat = await api.call(`/api/chat/${room.id}/presence`, jsonInit({ clientId: "a", isTyping: false, state: "active" }, { headers: room.headers }));
    expect([beat.status, await beat.json()]).toEqual([503, BUSY]);

    // A route with no handling of its own goes through the app's error handler.
    const note = await api.call(
      "/api/notes",
      jsonInit(
        { payload: { encryptedBlob: "abc", iv: "abc", salt: "abc" }, passwordProof: "p".repeat(43), isBurnAfterRead: true, expiresAt: Math.floor(Date.now() / 1000) + 3600 },
        { headers: origin },
      ),
    );
    expect(note.status).toBe(503);
    expect(note.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(await note.json()).toEqual(BUSY);
  });

  it("keeps other database errors as they were", async () => {
    const room = await openRoom(api);
    await (await api.db()).prepare("CREATE TRIGGER broken BEFORE INSERT ON chat_messages BEGIN SELECT RAISE(ABORT, 'disk trouble'); END").run();
    const response = await send(api, room);
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ code: "INTERNAL_ERROR" });
  });

  it("stores a message even when the room's activity time can't be written", async () => {
    const room = await openRoom(api);
    await (await api.db()).prepare("UPDATE chat_rooms SET last_active_at = 0").run();
    await refuseWrites(api, "chat_rooms");
    expect((await send(api, room)).status).toBe(201);
  });

  it("writes a room's activity time only once it is ten minutes old", async () => {
    const room = await openRoom(api);
    const db = await api.db();
    const lastActive = async () => (await db.prepare("SELECT last_active_at FROM chat_rooms WHERE room_id = ?").bind(room.id).first<{ last_active_at: number }>())!.last_active_at;

    const fresh = Date.now() - 60_000;
    await db.prepare("UPDATE chat_rooms SET last_active_at = ?").bind(fresh).run();
    await sent(api, room);
    expect(await lastActive()).toBe(fresh);

    await db.prepare("UPDATE chat_rooms SET last_active_at = ?").bind(Date.now() - 11 * 60_000).run();
    await sent(api, room);
    expect(Date.now() - (await lastActive())).toBeLessThan(60_000);
  });

  it("purges a due message and tells open streams", async () => {
    const room = await openRoom(api);
    const db = await api.db();
    await db
      .prepare("INSERT INTO chat_messages (id, room_id, encrypted_blob, iv, salt, created_at, expires_at) VALUES ('due', ?, 'x', 'y', '', 1, 2)")
      .bind(room.id)
      .run();
    expect((await api.call(`/api/chat/${room.id}?since=0`, { headers: room.headers })).status).toBe(200);
    expect(await db.prepare("SELECT id FROM chat_messages WHERE id = 'due'").first()).toBeNull();
    expect(await db.prepare("SELECT message_id FROM chat_deletions WHERE message_id = 'due'").first()).not.toBeNull();
  });
});
