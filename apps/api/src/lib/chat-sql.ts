/** The queries an open chat room runs over and over. test/query-plans.test.ts keeps them on an index. */

/** Binds (room id, lock key). */
export const ROOM_SQL = `SELECT room_id, auth_hash, ttl_seconds, created_at, last_active_at,
  (SELECT until FROM auth_lockouts WHERE key = ?2) AS locked_until FROM chat_rooms WHERE room_id = ?1`;

/** Whether a stream has anything to send. Binds (room id, message cursor, deletion cursor). */
export const STREAM_PEEK_SQL = `SELECT
  EXISTS(SELECT 1 FROM chat_messages WHERE room_id = ?1 AND created_at > ?2) AS messages,
  EXISTS(SELECT 1 FROM chat_deletions WHERE room_id = ?1 AND deleted_at > ?3) AS deletions`;

/** Binds (room id, since, now). */
export function messagesSql(inclusive: boolean): string {
  return `SELECT id, room_id, encrypted_blob, iv, salt, created_at, expires_at, delete_hash, version
    FROM chat_messages
    WHERE room_id = ? AND created_at ${inclusive ? ">=" : ">"} ? AND (expires_at IS NULL OR expires_at > ?)
    ORDER BY created_at ASC
    LIMIT 100`;
}

/** Binds (room id, deletion cursor). */
export const DELETIONS_SQL = `SELECT message_id, deleted_at FROM chat_deletions
  WHERE room_id = ? AND deleted_at >= ?
  ORDER BY deleted_at ASC LIMIT 200`;

/** Binds (room id, stale before, typing fresh after). */
export const PRESENCE_COUNT_SQL = `SELECT COUNT(*) AS online,
  COALESCE(SUM(CASE WHEN is_typing = 1 AND last_seen >= ?3 THEN 1 ELSE 0 END), 0) AS typing
  FROM chat_room_presence WHERE room_id = ?1 AND last_seen >= ?2`;

/**
 * Expired disappearing messages in one room. Binds (room id, now). The `+` keeps SQLite off the
 * room index, which would read the whole room: the expiry index holds only what is due.
 */
export const EXPIRED_WHERE = "WHERE +room_id = ? AND expires_at IS NOT NULL AND expires_at <= ?";

/** Binds (now, room id, older than). Writes only when the stored time is old. */
export const TOUCH_ROOM_SQL = "UPDATE chat_rooms SET last_active_at = ? WHERE room_id = ? AND last_active_at < ?";

/** How stale a room's last-active time may get before it is rewritten. */
export const ROOM_TOUCH_MS = 10 * 60 * 1000;

/** Binds (room id, now). Looked up first, so a room with nothing due is never written to. */
export const EXPIRED_DUE_SQL = `SELECT 1 AS due FROM chat_messages ${EXPIRED_WHERE} LIMIT 1`;

/** Binds (room id, now). */
export const EXPIRED_DELETE_SQL = `DELETE FROM chat_messages ${EXPIRED_WHERE} RETURNING id`;
