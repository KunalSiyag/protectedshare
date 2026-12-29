import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { runScheduledPurge } from "../src/lib/cron";
import { abandonedBefore, PRESENCE_BEAT_SQL, purgeRoomIfAbandoned } from "../src/lib/presence";
import { type Api, jsonInit, startApi } from "./helpers";

const NOON = Date.parse("2026-12-30T12:00:00Z");
const JUST_AFTER_RESET = Date.parse("2026-12-30T00:00:00Z");

async function beat(api: Api, roomId: string, clientId: string, isTyping = false): Promise<{ onlineCount: number; typingCount: number }> {
  const response = await api.call(`/api/chat/${roomId}/presence`, jsonInit({ clientId, isTyping, state: "active" }));
  expect(response.status).toBe(200);
  return response.json() as Promise<{ onlineCount: number; typingCount: number }>;
}

/** Moves a client's stored beat into the past. */
async function age(api: Api, clientId: string, ms: number): Promise<void> {
  await (await api.db()).prepare("UPDATE chat_room_presence SET last_seen = ? WHERE client_id = ?").bind(Date.now() - ms, clientId).run();
}

async function storedBeat(api: Api, clientId: string): Promise<number | undefined> {
  const row = await (await api.db()).prepare("SELECT last_seen FROM chat_room_presence WHERE client_id = ?").bind(clientId).first<{ last_seen: number }>();
  return row?.last_seen;
}

async function addMessage(api: Api, roomId: string): Promise<void> {
  await (await api.db())
    .prepare("INSERT INTO chat_messages (id, room_id, encrypted_blob, iv, salt, created_at) VALUES (?, ?, 'x', 'y', '', ?)")
    .bind(crypto.randomUUID(), roomId, Date.now())
    .run();
}

async function addPresence(api: Api, roomId: string, clientId: string, lastSeen: number): Promise<void> {
  await (await api.db())
    .prepare("INSERT INTO chat_room_presence (room_id, client_id, last_seen, is_typing, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)")
    .bind(roomId, clientId, lastSeen, lastSeen, lastSeen)
    .run();
}

async function messageCount(api: Api, roomId: string): Promise<number> {
  const row = await (await api.db()).prepare("SELECT COUNT(*) AS n FROM chat_messages WHERE room_id = ?").bind(roomId).first<{ n: number }>();
  return row?.n ?? 0;
}

describe("chat presence", () => {
  let api: Api;

  beforeAll(async () => {
    api = await startApi();
  });

  afterAll(async () => {
    await api?.close();
  });

  beforeEach(async () => {
    await api.harness.reset();
    await api.call("/api/stats");
  });

  it("writes one row for a beat that changes something and none otherwise", async () => {
    const db = await api.db();
    const written = async (now: number, typing: 0 | 1) =>
      (await db.prepare(PRESENCE_BEAT_SQL).bind("room", "tab", now, typing).run()).meta.rows_written;

    expect(await written(NOON, 0)).toBeGreaterThan(0);
    expect(await written(NOON + 15_000, 0)).toBe(0);
    expect(await written(NOON + 30_000, 0)).toBe(0);
    expect(await written(NOON + 45_000, 0)).toBe(1);
    expect(await written(NOON + 46_000, 1)).toBe(1);
    expect(await written(NOON + 47_000, 1)).toBe(0);
    expect(await written(NOON + 61_000, 1)).toBe(1);
    expect(await written(NOON + 62_000, 0)).toBe(1);
  });

  it("has dropped the index that doubled each beat's writes", async () => {
    const index = await (await api.db())
      .prepare("SELECT name FROM sqlite_master WHERE name = 'idx_chat_room_presence_room_id'")
      .first();
    expect(index).toBeNull();
  });

  it("counts a room's presence without scanning other rooms", async () => {
    const db = await api.db();
    for (let i = 0; i < 50; i++) await addPresence(api, `other${i}`, `c${i}`, Date.now());
    await addPresence(api, "mine", "me", Date.now());
    const result = await db.prepare("SELECT COUNT(*) FROM chat_room_presence WHERE room_id = ?1 AND last_seen >= ?2").bind("mine", 0).all();
    expect(result.meta.rows_read).toBeLessThanOrEqual(2);
  });

  it("keeps a client online and typing while its beats are skipped", async () => {
    await beat(api, "room", "a");
    await age(api, "a", 30_000);
    const before = await storedBeat(api, "a");
    expect(await beat(api, "room", "a")).toMatchObject({ onlineCount: 1, typingCount: 0 });
    expect(await storedBeat(api, "a")).toBe(before);

    expect(await beat(api, "room", "a", true)).toMatchObject({ typingCount: 1 });
    await age(api, "a", 15_000);
    expect(await beat(api, "room", "a", true)).toMatchObject({ typingCount: 1 });
    expect(Date.now() - (await storedBeat(api, "a"))!).toBeLessThan(5_000);
    expect(await beat(api, "room", "a", false)).toMatchObject({ typingCount: 0 });
  });

  it("still counts a tab whose beats only come once a minute", async () => {
    await beat(api, "room", "hidden");
    await age(api, "hidden", 70_000);
    expect(await beat(api, "room", "other")).toMatchObject({ onlineCount: 2 });
  });

  it("purges at once when the last member leaves", async () => {
    await beat(api, "room", "a");
    await addMessage(api, "room");
    const left = await api.call("/api/chat/room/presence?clientId=a", { method: "DELETE" });
    expect(left.status).toBe(200);
    expect(await messageCount(api, "room")).toBe(0);
  });

  it("keeps messages when the one who is left has a late beat", async () => {
    await addPresence(api, "room", "late", NOON - 150_000);
    await addMessage(api, "room");
    await purgeRoomIfAbandoned(await api.db(), "room", NOON);
    expect(await messageCount(api, "room")).toBe(1);

    await purgeRoomIfAbandoned(await api.db(), "room", NOON + 60_000);
    expect(await messageCount(api, "room")).toBe(0);
  });

  it("keeps messages right after the daily limit reset, when beats were refused for hours", async () => {
    const env = { DB: await api.db() };
    await addPresence(api, "stale", "a", JUST_AFTER_RESET - 8 * 60 * 60_000);
    await addMessage(api, "stale");
    await addMessage(api, "joinedDuringOutage");

    await runScheduledPurge(env, JUST_AFTER_RESET);
    await purgeRoomIfAbandoned(env.DB, "stale", JUST_AFTER_RESET + 60_000);
    expect(await messageCount(api, "stale")).toBe(1);
    expect(await messageCount(api, "joinedDuringOutage")).toBe(1);

    await addPresence(api, "live", "b", JUST_AFTER_RESET + 4 * 60_000);
    await addMessage(api, "live");
    await runScheduledPurge(env, JUST_AFTER_RESET + 5 * 60_000);
    expect(await messageCount(api, "stale")).toBe(0);
    expect(await messageCount(api, "joinedDuringOutage")).toBe(0);
    expect(await messageCount(api, "live")).toBe(1);
  });

  it("is scheduled so that no run lands while the reset grace holds the purge back", () => {
    const config = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
    const minutes = /^crons = \["([\d,]+) \* \* \* \*"\]$/m.exec(config)![1].split(",").map(Number);
    expect(minutes).toEqual([5, 35]);
    for (const minute of minutes) expect(abandonedBefore(JUST_AFTER_RESET + minute * 60_000)).toBeGreaterThan(0);
  });

  it("keeps messages when presence writes are refused", async () => {
    const db = await api.db();
    await addPresence(api, "room", "a", Date.now() - 8 * 60 * 60_000);
    await addMessage(api, "room");
    await db.prepare("CREATE TRIGGER refuse_insert BEFORE INSERT ON chat_room_presence BEGIN SELECT RAISE(ABORT, 'refused'); END").run();
    const response = await api.call("/api/chat/room/presence", jsonInit({ clientId: "b", isTyping: false, state: "active" }));
    expect(response.status).toBe(500);
    expect(await messageCount(api, "room")).toBe(1);
  });
});
