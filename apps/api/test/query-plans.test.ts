import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DELETIONS_SQL,
  EXPIRED_DELETE_SQL,
  EXPIRED_DUE_SQL,
  messagesSql,
  PRESENCE_COUNT_SQL,
  ROOM_SQL,
  STREAM_PEEK_SQL,
  TOUCH_ROOM_SQL,
} from "../src/lib/chat-sql";
import { NOTEPAD_BEAT_SQL, NOTEPAD_OTHERS_SQL, PRESENCE_BEAT_SQL, PURGE_ROOM_SQL } from "../src/lib/presence";
import { USAGE_STATS_SQL } from "../src/lib/usage";
import { type Api, startApi } from "./helpers";

/** Everything that runs while a room or notepad is just open, or on every message. */
const HOT: Record<string, string> = {
  room: ROOM_SQL,
  streamPeek: STREAM_PEEK_SQL,
  messagesAfter: messagesSql(false),
  messagesFrom: messagesSql(true),
  deletions: DELETIONS_SQL,
  presenceCount: PRESENCE_COUNT_SQL,
  presenceBeat: PRESENCE_BEAT_SQL,
  purgeAbandonedRoom: PURGE_ROOM_SQL,
  expiredDue: EXPIRED_DUE_SQL,
  expiredDelete: EXPIRED_DELETE_SQL,
  touchRoom: TOUCH_ROOM_SQL,
  notepadBeat: NOTEPAD_BEAT_SQL,
  notepadOthers: NOTEPAD_OTHERS_SQL,
  notepadStale: "DELETE FROM workspace_sessions WHERE last_seen < ?",
  stats: USAGE_STATS_SQL,
};

describe("hot queries", () => {
  let api: Api;

  beforeAll(async () => {
    api = await startApi();
    // The schema, including the notepad tables, which the first notepad request creates.
    await api.call("/api/stats");
    await api.call(`/api/workspaces/${"u".repeat(43)}/heartbeat`, {
      method: "POST",
      body: JSON.stringify({ passwordProof: "p".repeat(43), clientId: "tab" }),
    });
  });

  afterAll(async () => {
    await api?.close();
  });

  async function plan(sql: string): Promise<string[]> {
    const parameters = Math.max(0, ...[...sql.matchAll(/\?(\d*)/g)].map((match, index) => Number(match[1] || index + 1)));
    const { results } = await (await api.db())
      .prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .bind(...Array<number>(parameters).fill(1))
      .all<{ detail: string }>();
    return results.map((row) => row.detail);
  }

  it.each(Object.entries(HOT))("%s never scans a whole table", async (_name, sql) => {
    expect((await plan(sql)).filter((step) => /^SCAN (?!CONSTANT ROW)/.test(step))).toEqual([]);
  });

  it("looks for expired messages by expiry, not through the whole room", async () => {
    expect((await plan(EXPIRED_DUE_SQL)).join()).toContain("idx_chat_messages_expires_at");

    const db = await api.db();
    await db.batch(
      Array.from({ length: 200 }, (_, i) =>
        db.prepare("INSERT INTO chat_messages (id, room_id, encrypted_blob, iv, salt, created_at) VALUES (?, 'big', 'x', 'y', '', ?)").bind(`m${i}`, i),
      ),
    );
    const due = await db.prepare(EXPIRED_DUE_SQL).bind("big", Date.now()).all();
    expect(due.meta.rows_read).toBeLessThanOrEqual(1);
  });
});
