import { Hono } from "hono";
import {
  ChatClaimRequestSchema,
  CreateChatMessageV2RequestSchema,
  MAX_CHAT_BLOB_CHARS,
  UpdateChatPresenceRequestSchema,
  UpdateChatSettingsRequestSchema,
  type BurnChatRoomResponse,
  type ChatClaimResponse,
  type ChatMessageV2Response,
  type ChatRoomSettings,
  type DeleteChatMessageResponse,
  type GetChatMessagesV2Response,
  type GetChatPresenceResponse,
  type UpdateChatPresenceRequest,
} from "@protectedshare/contracts";
import { type AppContext, type AppEnv, BASE64_URL_PATTERN, jsonError, readJsonBody } from "../lib/env";
import { busyResponse } from "../lib/busy";
import {
  DELETIONS_SQL,
  EXPIRED_DELETE_SQL,
  EXPIRED_DUE_SQL,
  messagesSql,
  PRESENCE_COUNT_SQL,
  ROOM_SQL,
  ROOM_TOUCH_MS,
  STREAM_PEEK_SQL,
  TOUCH_ROOM_SQL,
} from "../lib/chat-sql";
import { authFailed, authKey, limit, lockedOut } from "../lib/limits";
import { CHAT_PRESENCE_TTL_MS, CHAT_TYPING_TTL_MS, PRESENCE_BEAT_SQL, purgeRoomIfAbandoned } from "../lib/presence";
import { timingSafeEqual, verifyToken } from "../lib/tokens";
import { recordUsage } from "../lib/usage";

/** Deletion/burn events are kept this long so reconnecting streams can replay them. */
const CHAT_DELETION_RETENTION_MS = 10 * 60 * 1000;
/** Sentinel message id in chat_deletions marking a burned room. */
const ROOM_BURN_MARKER = "__room__";
const STREAM_POLL_MS = 2000;
/** A room with nothing new for STREAM_QUIET_AFTER_MS is polled this often instead. */
const STREAM_QUIET_POLL_MS = 4000;
const STREAM_QUIET_AFTER_MS = 60_000;
/** Online and typing counts are read at most this often. */
const STREAM_PRESENCE_MS = 4000;
/** The claim is re-checked this often, and always before messages are sent. */
const STREAM_ROOM_CHECK_MS = 20_000;
const STREAM_PURGE_MS = 20_000;
/** A cursor older than this can't gain rows in its own millisecond, so it isn't read again. */
const CURSOR_SETTLED_MS = 10_000;
/**
 * A stream ends itself after this long and the client reopens it. The free plan allows 10 ms of CPU
 * per request and every poll spends some, so a longer stream gets cut off mid-conversation.
 */
const STREAM_MAX_MS = 45_000;

type ChatMessageRow = {
  id: string;
  room_id: string;
  encrypted_blob: string;
  iv: string;
  salt: string;
  created_at: number;
  expires_at: number | null;
  delete_hash: string | null;
  version: number | null;
};

type ChatRoomRow = {
  room_id: string;
  auth_hash: string;
  ttl_seconds: number | null;
  created_at: number;
  last_active_at: number;
  /** Set while the room is locked after too many wrong keys or passwords (epoch seconds). */
  locked_until?: number | null;
};

const ROOM_AUTH_FAILED = () => jsonError("Wrong room key.", "INVALID_ROOM_AUTH", 401);

export const chatRoutes = new Hono<AppEnv>();

export function isValidRoomId(roomId: string | undefined): roomId is string {
  return !!roomId && roomId.length <= 128 && BASE64_URL_PATTERN.test(roomId);
}

function toMessage(row: ChatMessageRow): ChatMessageV2Response {
  const payload: ChatMessageV2Response["payload"] = {
    encryptedBlob: row.encrypted_blob,
    iv: row.iv,
    v: row.version === 2 ? 2 : 1,
  };
  if (row.salt) payload.salt = row.salt;
  return {
    id: row.id,
    payload,
    createdAt: row.created_at,
    expiresAt: row.expires_at ?? null,
    deletable: !!row.delete_hash,
  };
}

async function getRoom(db: D1Database, roomId: string): Promise<ChatRoomRow | null> {
  return db.prepare(ROOM_SQL)
    .bind(roomId, authKey("room", roomId))
    .first<ChatRoomRow>();
}

function toSettings(roomId: string, room: ChatRoomRow | null): ChatRoomSettings {
  return { roomId, claimed: !!room, ttlSeconds: room?.ttl_seconds ?? null };
}

/**
 * Room gate. Legacy rooms (no chat_rooms row) are open, as before.
 * Claimed rooms need X-Auth-Token (or ?token= where `allowQuery`).
 */
async function authorizeRoom(
  c: AppContext,
  options: { allowQuery?: boolean } = {},
): Promise<{ ok: true; roomId: string; room: ChatRoomRow | null } | { ok: false; response: Response }> {
  const roomId = c.req.param("roomId");
  if (!isValidRoomId(roomId)) {
    return { ok: false, response: jsonError("Invalid room ID", "INVALID_ROOM_ID", 400) };
  }
  const room = await getRoom(c.env.DB, roomId);
  if (!room) return { ok: true, roomId, room: null };

  const token = c.req.header("x-auth-token")?.trim() || (options.allowQuery ? c.req.query("token")?.trim() : undefined);
  if (!token) {
    return { ok: false, response: jsonError("This room needs its key.", "ROOM_AUTH_REQUIRED", 401) };
  }
  // Password rooms can be guessed, and the server can't tell them from key rooms: lock both.
  const locked = lockedOut(room.locked_until);
  if (locked) return { ok: false, response: locked };
  if (!(await verifyToken(token, room.auth_hash))) {
    return { ok: false, response: await authFailed(c, "room", roomId, ROOM_AUTH_FAILED(), { lock: true }) };
  }
  return { ok: true, roomId, room };
}

/** Keeps a room in use from being forgotten. Never fails the request it is part of. */
async function touchRoom(db: D1Database, roomId: string, now: number): Promise<void> {
  try {
    await db.prepare(TOUCH_ROOM_SQL).bind(now, roomId, now - ROOM_TOUCH_MS).run();
  } catch (error) {
    console.error("Couldn't mark a chat room active:", error);
  }
}

async function recordDeletions(db: D1Database, roomId: string, ids: string[], now: number): Promise<void> {
  if (ids.length === 0) return;
  await db.batch(
    ids.map((id) =>
      db.prepare(
        `INSERT INTO chat_deletions (room_id, message_id, deleted_at) VALUES (?, ?, ?)
         ON CONFLICT(room_id, message_id) DO UPDATE SET deleted_at = excluded.deleted_at`
      ).bind(roomId, id, now)
    )
  );
}

/**
 * Deletes expired disappearing messages in a room and records them as deletions. Looks before it
 * writes, and never fails the read it is part of: expired messages are filtered out regardless.
 */
async function purgeExpiredMessages(db: D1Database, roomId: string, now: number): Promise<void> {
  try {
    const due = await db.prepare(EXPIRED_DUE_SQL).bind(roomId, now).first();
    if (!due) return;
    const { results } = await db.prepare(EXPIRED_DELETE_SQL)
      .bind(roomId, now)
      .all<{ id: string }>();
    await recordDeletions(db, roomId, results.map((row) => row.id), now);
  } catch (error) {
    console.error("Couldn't purge expired chat messages:", error);
  }
}

async function fetchChatMessages(
  db: D1Database,
  roomId: string,
  since: number,
  now: number,
  inclusive = false,
): Promise<ChatMessageV2Response[]> {
  const { results } = await db.prepare(messagesSql(inclusive))
    .bind(roomId, since, now)
    .all<ChatMessageRow>();
  return results.map(toMessage);
}

function presenceStatement(db: D1Database, roomId: string, now: number): D1PreparedStatement {
  return db.prepare(PRESENCE_COUNT_SQL).bind(roomId, now - CHAT_PRESENCE_TTL_MS, now - CHAT_TYPING_TTL_MS);
}

function toPresence(row: { online: number; typing: number } | null | undefined, now: number): GetChatPresenceResponse {
  return { onlineCount: row?.online ?? 0, typingCount: row?.typing ?? 0, generatedAt: now };
}

/** Live and typing counts in one read. Stale rows are ignored here and deleted by the cron. */
async function countChatPresence(db: D1Database, roomId: string, now: number): Promise<GetChatPresenceResponse> {
  return toPresence(await presenceStatement(db, roomId, now).first<{ online: number; typing: number }>(), now);
}

type StreamPeek = { messages: number; deletions: number };

/** One round trip per stream poll: what is new, and the counts when they are due. */
async function peekRoom(
  db: D1Database,
  roomId: string,
  cursors: { messages: number; deletions: number },
  now: number,
  withPresence: boolean,
): Promise<{ peek: StreamPeek | null; presence: GetChatPresenceResponse | null }> {
  const after = (cursor: number) => (now - cursor > CURSOR_SETTLED_MS ? cursor : cursor - 1);
  const peek = db.prepare(STREAM_PEEK_SQL).bind(roomId, after(cursors.messages), after(cursors.deletions));
  if (!withPresence) return { peek: await peek.first<StreamPeek>(), presence: null };
  const [peeked, counted] = await db.batch([peek, presenceStatement(db, roomId, now)]);
  return {
    peek: (peeked.results[0] ?? null) as StreamPeek | null,
    presence: toPresence(counted.results[0] as { online: number; typing: number } | undefined, now),
  };
}

async function fetchChatPresence(db: D1Database, roomId: string, now: number): Promise<GetChatPresenceResponse> {
  const presence = await countChatPresence(db, roomId, now);
  // Zero-retention: purge all messages the moment a room goes empty.
  if (presence.onlineCount === 0) {
    await purgeRoomIfAbandoned(db, roomId, now);
  }
  return presence;
}

async function updateChatPresence(
  db: D1Database,
  roomId: string,
  request: UpdateChatPresenceRequest,
  now: number,
): Promise<GetChatPresenceResponse> {
  if (request.state === "leave") {
    await db.prepare("DELETE FROM chat_room_presence WHERE room_id = ? AND client_id = ?")
      .bind(roomId, request.clientId)
      .run();
  } else {
    await db.prepare(PRESENCE_BEAT_SQL)
      .bind(roomId, request.clientId, now, request.isTyping ? 1 : 0)
      .run();
  }
  return fetchChatPresence(db, roomId, now);
}

/* ----------------------------- Room claim ----------------------------- */

chatRoutes.post("/api/chat/:roomId/claim", async (c) => {
  const db = c.env.DB;
  const roomId = c.req.param("roomId");
  if (!isValidRoomId(roomId)) return jsonError("Invalid room ID", "INVALID_ROOM_ID", 400);
  // Every join claims the room; past this many a minute it's a script, not people.
  const limited = await limit(c, "RL_CLAIM", `claim:${roomId}`, "Too many people tried to open this room just now. Wait a minute, then try again.");
  if (limited) return limited;
  const read = await readJsonBody(c, 4_000);
  if (!read.ok) return read.response;
  const parsed = ChatClaimRequestSchema.safeParse(read.body);
  if (!parsed.success) return jsonError("Invalid claim payload.", "VALIDATION_ERROR", 400);

  const now = Date.now();
  const ttl = parsed.data.ttlSeconds ?? null;
  // Joining an existing room only reads, so it still works when writes are refused.
  let room = await getRoom(db, roomId);
  if (!room) {
    const inserted = await db.prepare(
      `INSERT INTO chat_rooms (room_id, auth_hash, ttl_seconds, created_at, last_active_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(room_id) DO NOTHING
       RETURNING room_id`
    )
      .bind(roomId, parsed.data.authHash, ttl, now, now)
      .first<{ room_id: string }>();

    if (inserted) {
      recordUsage(c, "chat");
      const response: ChatClaimResponse = { roomId, claimed: true, ttlSeconds: ttl, created: true };
      return c.json(response, 201);
    }
    room = await getRoom(db, roomId);
  }

  const claimedElsewhere = () => jsonError("This room is already claimed with a different key.", "ROOM_CLAIMED", 409);
  if (!room) return claimedElsewhere();
  // A claim with a guessed hash is a password guess too.
  const locked = lockedOut(room.locked_until);
  if (locked) return locked;
  if (!timingSafeEqual(room.auth_hash, parsed.data.authHash)) {
    return authFailed(c, "room", roomId, claimedElsewhere(), { lock: true });
  }
  await touchRoom(db, roomId, now);
  const response: ChatClaimResponse = { ...toSettings(roomId, room), created: false };
  return c.json(response, 200);
});

/* ------------------------------ Settings ------------------------------ */

chatRoutes.get("/api/chat/:roomId/settings", async (c) => {
  const auth = await authorizeRoom(c);
  if (!auth.ok) return auth.response;
  return c.json(toSettings(auth.roomId, auth.room));
});

chatRoutes.patch("/api/chat/:roomId/settings", async (c) => {
  const auth = await authorizeRoom(c);
  if (!auth.ok) return auth.response;
  if (!auth.room) return jsonError("Only claimed rooms have settings.", "ROOM_NOT_CLAIMED", 404);
  const read = await readJsonBody(c, 1_000);
  if (!read.ok) return read.response;
  const parsed = UpdateChatSettingsRequestSchema.safeParse(read.body);
  if (!parsed.success) return jsonError("Invalid settings payload.", "VALIDATION_ERROR", 400);

  const now = Date.now();
  await c.env.DB.prepare("UPDATE chat_rooms SET ttl_seconds = ?, last_active_at = ? WHERE room_id = ?")
    .bind(parsed.data.ttlSeconds, now, auth.roomId)
    .run();
  return c.json(toSettings(auth.roomId, { ...auth.room, ttl_seconds: parsed.data.ttlSeconds }));
});

/* ------------------------------ Messages ------------------------------ */

chatRoutes.post("/api/chat/:roomId", async (c) => {
  const db = c.env.DB;
  const auth = await authorizeRoom(c);
  if (!auth.ok) return auth.response;
  const limited = await limit(c, "RL_CHAT_POST", `chat:${auth.roomId}`, "This room is sending messages too fast. Wait a few seconds, then try again.");
  if (limited) return limited;

  const read = await readJsonBody(c, MAX_CHAT_BLOB_CHARS + 4_000);
  if (!read.ok) return read.response;
  const parsed = CreateChatMessageV2RequestSchema.safeParse(read.body);
  if (!parsed.success) return jsonError("Invalid request payload", "VALIDATION_ERROR", 400);

  const { payload, ttlSeconds, deleteHash } = parsed.data;
  const id = crypto.randomUUID();
  const now = Date.now();
  const expiresAt = ttlSeconds ? now + ttlSeconds * 1000 : null;
  const version = payload.v === 2 ? 2 : 1;

  try {
    await db.prepare(
      `INSERT INTO chat_messages (id, room_id, encrypted_blob, iv, salt, created_at, expires_at, delete_hash, version)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(id, auth.roomId, payload.encryptedBlob, payload.iv, payload.salt ?? "", now, expiresAt, deleteHash ?? null, version)
      .run();
    if (auth.room) await touchRoom(db, auth.roomId, now);
  } catch (error) {
    console.error("Database error in chat POST:", error);
    return busyResponse(error) ?? jsonError("Internal server error", "INTERNAL_ERROR", 500);
  }

  const response: ChatMessageV2Response = {
    id,
    payload: { encryptedBlob: payload.encryptedBlob, iv: payload.iv, v: version, ...(payload.salt ? { salt: payload.salt } : {}) },
    createdAt: now,
    expiresAt,
    deletable: !!deleteHash,
  };
  return c.json(response, 201);
});

chatRoutes.get("/api/chat/:roomId", async (c) => {
  const auth = await authorizeRoom(c);
  if (!auth.ok) return auth.response;
  const sinceParam = c.req.query("since");
  const since = sinceParam ? parseInt(sinceParam, 10) : 0;
  if (Number.isNaN(since)) return jsonError("Invalid since parameter", "INVALID_PARAMETER", 400);

  try {
    const now = Date.now();
    await purgeExpiredMessages(c.env.DB, auth.roomId, now);
    const messages = await fetchChatMessages(c.env.DB, auth.roomId, since, now);
    const response: GetChatMessagesV2Response = { messages };
    return c.json(response, 200);
  } catch (error) {
    console.error("Database error in chat GET:", error);
    return busyResponse(error) ?? jsonError("Internal server error", "INTERNAL_ERROR", 500);
  }
});

chatRoutes.delete("/api/chat/:roomId/messages/:messageId", async (c) => {
  const db = c.env.DB;
  const auth = await authorizeRoom(c);
  if (!auth.ok) return auth.response;
  const messageId = c.req.param("messageId");
  if (!messageId || messageId.length > 64) return jsonError("Message not found.", "MESSAGE_NOT_FOUND", 404);

  const row = await db.prepare("SELECT delete_hash FROM chat_messages WHERE id = ? AND room_id = ?")
    .bind(messageId, auth.roomId)
    .first<{ delete_hash: string | null }>();
  if (!row) return jsonError("Message not found.", "MESSAGE_NOT_FOUND", 404);
  if (!row.delete_hash) return jsonError("This message cannot be deleted.", "MESSAGE_NOT_DELETABLE", 403);
  const token = c.req.header("x-delete-token")?.trim();
  if (!(await verifyToken(token, row.delete_hash))) {
    return jsonError("Invalid delete token.", "INVALID_DELETE_TOKEN", 403);
  }

  const now = Date.now();
  await db.prepare("DELETE FROM chat_messages WHERE id = ? AND room_id = ?").bind(messageId, auth.roomId).run();
  await recordDeletions(db, auth.roomId, [messageId], now);
  const response: DeleteChatMessageResponse = { id: messageId, deleted: true };
  return c.json(response);
});

/**
 * Deletes every message, presence row and the room claim, and records the burn so open streams get
 * a `burned` event. Used by the burn route and by an admin takedown. True if the room or any of its
 * messages existed.
 */
export async function burnRoom(db: D1Database, roomId: string, now: number): Promise<boolean> {
  const [messages, , room] = await db.batch([
    db.prepare("DELETE FROM chat_messages WHERE room_id = ?").bind(roomId),
    db.prepare("DELETE FROM chat_room_presence WHERE room_id = ?").bind(roomId),
    db.prepare("DELETE FROM chat_rooms WHERE room_id = ?").bind(roomId),
    db.prepare("DELETE FROM chat_deletions WHERE room_id = ?").bind(roomId),
    db.prepare("INSERT INTO chat_deletions (room_id, message_id, deleted_at) VALUES (?, ?, ?)")
      .bind(roomId, ROOM_BURN_MARKER, now),
  ]);
  return (messages.meta?.changes ?? 0) + (room.meta?.changes ?? 0) > 0;
}

/** Burn: deletes every message, presence row and the room claim. Streams get a `burned` event. */
chatRoutes.delete("/api/chat/:roomId", async (c) => {
  const auth = await authorizeRoom(c);
  if (!auth.ok) return auth.response;
  const now = Date.now();
  await burnRoom(c.env.DB, auth.roomId, now);
  const response: BurnChatRoomResponse = { roomId: auth.roomId, burnedAt: now };
  return c.json(response);
});

/* ------------------------------ Presence ------------------------------ */

chatRoutes.post("/api/chat/:roomId/presence", async (c) => {
  const auth = await authorizeRoom(c, { allowQuery: true });
  if (!auth.ok) return auth.response;
  const read = await readJsonBody(c, 4_000);
  if (!read.ok) return read.response;
  const result = UpdateChatPresenceRequestSchema.safeParse(read.body);
  if (!result.success) return jsonError("Invalid request payload", "VALIDATION_ERROR", 400);

  try {
    const response = await updateChatPresence(c.env.DB, auth.roomId, result.data, Date.now());
    return c.json(response, 200);
  } catch (error) {
    console.error("Database error in chat presence POST:", error);
    return busyResponse(error) ?? jsonError("Internal server error", "INTERNAL_ERROR", 500);
  }
});

chatRoutes.delete("/api/chat/:roomId/presence", async (c) => {
  const auth = await authorizeRoom(c, { allowQuery: true });
  if (!auth.ok) return auth.response;
  const clientId = c.req.query("clientId");
  if (!clientId || !clientId.trim()) return jsonError("clientId is required", "MISSING_CLIENT_ID", 400);

  try {
    await c.env.DB.prepare("DELETE FROM chat_room_presence WHERE room_id = ? AND client_id = ?")
      .bind(auth.roomId, clientId.trim())
      .run();
    const response = await fetchChatPresence(c.env.DB, auth.roomId, Date.now());
    return c.json(response, 200);
  } catch (error) {
    console.error("Database error in chat presence DELETE:", error);
    return busyResponse(error) ?? jsonError("Internal server error", "INTERNAL_ERROR", 500);
  }
});

/* ------------------------------- Stream ------------------------------- */

chatRoutes.get("/api/chat/:roomId/stream", async (c) => {
  const auth = await authorizeRoom(c, { allowQuery: true });
  if (!auth.ok) return auth.response;
  const { roomId } = auth;
  const db = c.env.DB;
  // What this stream was authorized with. Re-checked while it runs, so a stream opened on an
  // open (legacy) room, or before a burn + re-claim, can't keep reading a room it has no key for.
  const authorizedHash = auth.room?.auth_hash ?? null;
  const presentedToken = c.req.header("x-auth-token")?.trim() || c.req.query("token")?.trim() || undefined;
  let tokenMatchesHash: string | null = authorizedHash;

  const sinceParam = c.req.query("since");
  const initialSince = sinceParam ? parseInt(sinceParam, 10) : 0;
  if (Number.isNaN(initialSince)) return jsonError("Invalid since parameter", "INVALID_PARAMETER", 400);

  const encoder = new TextEncoder();
  const streamStart = Date.now();
  let closed = false;

  const stream = new ReadableStream({
    async start(controller) {
      const push = (data: unknown, eventName: string) => {
        controller.enqueue(encoder.encode(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`));
      };

      // Message cursor: first query is `> since` (legacy semantics); later ones are
      // `>= since` minus ids already sent at that millisecond, so same-ms messages are not lost.
      let since = initialSince;
      let sentAtSince = new Set<string>();
      let inclusive = false;
      // Deletion cursor: replay deletions newer than the client's cursor (bounded by retention).
      let deletionCursor = initialSince > 0 ? Math.max(initialSince, streamStart - CHAT_DELETION_RETENTION_MS) : streamStart;
      let deletionsSeen = new Set<string>();
      // Presence rides the stream (reads only), so clients can heartbeat slowly and still see typing at once.
      let lastPresence = "";
      let presenceAt = 0;
      let roomCheckedAt = streamStart;
      let purgedAt = 0;
      let activeAt = initialSince;

      /** False, after telling the client why, once this stream may no longer read the room. */
      const stillAllowed = async (now: number): Promise<boolean> => {
        roomCheckedAt = now;
        const current = await getRoom(db, roomId);
        if (current) {
          if (current.auth_hash === tokenMatchesHash) return true;
          // Claimed (or burned and re-claimed) since this stream was authorized: it needs the new key.
          if (await verifyToken(presentedToken, current.auth_hash)) {
            tokenMatchesHash = current.auth_hash;
            return true;
          }
        } else if (authorizedHash === null) {
          // The claim is gone and this stream never needed one. Otherwise: burned or forgotten.
          return true;
        }
        const burn = await db.prepare("SELECT deleted_at FROM chat_deletions WHERE room_id = ? AND message_id = ? AND deleted_at >= ?")
          .bind(roomId, ROOM_BURN_MARKER, streamStart)
          .first<{ deleted_at: number }>();
        if (burn) push({ roomId, burnedAt: burn.deleted_at }, "burned");
        else push({ error: "ROOM_AUTH_CHANGED" }, "error");
        return false;
      };

      try {
        push({ connected: true, roomId }, "ready");

        while (!closed) {
          const now = Date.now();
          if (now - streamStart >= STREAM_MAX_MS) {
            push({ since }, "reconnect");
            break;
          }
          if (now - roomCheckedAt >= STREAM_ROOM_CHECK_MS && !(await stillAllowed(now))) break;
          if (now - purgedAt >= STREAM_PURGE_MS) {
            purgedAt = now;
            await purgeExpiredMessages(db, roomId, now);
          }
          let sent = false;

          const withPresence = now - presenceAt >= STREAM_PRESENCE_MS;
          const { peek, presence } = await peekRoom(db, roomId, { messages: since, deletions: deletionCursor }, now, withPresence);

          if (peek?.messages) {
            const fetched = await fetchChatMessages(db, roomId, since, now, inclusive);
            const messages = fetched.filter((message) => !sentAtSince.has(message.id));
            if (messages.length > 0) {
              if (roomCheckedAt !== now && !(await stillAllowed(now))) break;
              push({ messages }, "messages");
              sent = true;
              activeAt = now;
              const newest = Math.max(...messages.map((message) => message.createdAt));
              if (newest !== since) sentAtSince = new Set();
              since = newest;
              for (const message of messages) {
                if (message.createdAt === since) sentAtSince.add(message.id);
              }
            }
          }
          inclusive = true;

          if (peek?.deletions) {
            const { results: deletions } = await db.prepare(DELETIONS_SQL)
              .bind(roomId, deletionCursor)
              .all<{ message_id: string; deleted_at: number }>();
            const fresh = deletions.filter((row) => !deletionsSeen.has(`${row.message_id}:${row.deleted_at}`));
            if (fresh.length > 0) {
              const burn = fresh.find((row) => row.message_id === ROOM_BURN_MARKER);
              if (burn) {
                push({ roomId, burnedAt: burn.deleted_at }, "burned");
                break;
              }
              push({ ids: fresh.map((row) => row.message_id) }, "deleted");
              sent = true;
              activeAt = now;
              const newest = fresh[fresh.length - 1].deleted_at;
              if (newest !== deletionCursor) deletionsSeen = new Set();
              deletionCursor = newest;
              for (const row of fresh) {
                if (row.deleted_at === deletionCursor) deletionsSeen.add(`${row.message_id}:${row.deleted_at}`);
              }
            }
          }

          if (presence) {
            presenceAt = now;
            if (presence.typingCount > 0) activeAt = now;
            const presenceKey = `${presence.onlineCount}:${presence.typingCount}`;
            if (presenceKey !== lastPresence) {
              if (lastPresence) activeAt = now;
              lastPresence = presenceKey;
              push(presence, "presence");
              sent = true;
            }
          }

          if (!sent) controller.enqueue(encoder.encode(`: keep-alive\n\n`));
          const pause = now - activeAt < STREAM_QUIET_AFTER_MS ? STREAM_POLL_MS : STREAM_QUIET_POLL_MS;
          await new Promise((resolve) => setTimeout(resolve, pause));
        }
      } catch (error) {
        if (!closed) {
          console.error("Chat stream error:", error);
          try {
            push({ error: "STREAM_ERROR" }, "error");
          } catch {
            // stream already gone
          }
        }
      } finally {
        try {
          controller.close();
        } catch {
          // already closed
        }
      }
    },
    cancel() {
      closed = true;
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
});
