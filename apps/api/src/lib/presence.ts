/**
 * Chat presence: who is in a room, and when an empty room's messages may be deleted.
 *
 * Clients beat every 30 s (tabs opened before that change, every 15 s). D1's free plan allows 100,000 rows written a day, so a beat writes only
 * when the row is new, the typing flag changed, or the stored time is getting old. The stored time
 * therefore trails the real last beat by up to PRESENCE_REFRESH_MS.
 */

/** A stored beat younger than this is not rewritten. */
const PRESENCE_REFRESH_MS = 40_000;
/** While typing, rewrite sooner so the flag stays inside CHAT_TYPING_TTL_MS. */
const TYPING_REFRESH_MS = 10_000;
/** A client counts as online while its stored beat is younger than this. */
export const CHAT_PRESENCE_TTL_MS = 75_000;
/** A typing flag is only trusted while its row is this fresh, so a closed tab stops "typing" quickly. */
export const CHAT_TYPING_TTL_MS = 20_000;
/**
 * A client that never said goodbye still holds its room's messages until its stored beat is this
 * old. Longer than the online window, because deleting is final: a tab whose beats fail backs off
 * to 2 minutes, and a hidden tab's timers may only run once a minute.
 */
const CHAT_ABANDONED_AFTER_MS = 3 * 60_000;
/**
 * D1's daily limits reset at 00:00 UTC. Beats may have been refused for hours before that, so for
 * this long afterwards no stored beat is old enough to count as abandoned.
 */
const LIMIT_RESET_GRACE_MS = 5 * 60_000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Binds (room id, client id, now, is typing). Writes nothing when the stored row is still good. */
export const PRESENCE_BEAT_SQL = `INSERT INTO chat_room_presence (room_id, client_id, last_seen, is_typing, created_at, updated_at)
  VALUES (?1, ?2, ?3, ?4, ?3, ?3)
  ON CONFLICT(room_id, client_id) DO UPDATE SET
    last_seen = excluded.last_seen,
    is_typing = excluded.is_typing,
    updated_at = excluded.updated_at
  WHERE is_typing IS NOT excluded.is_typing
    OR excluded.last_seen - last_seen >= CASE excluded.is_typing WHEN 1 THEN ${TYPING_REFRESH_MS} ELSE ${PRESENCE_REFRESH_MS} END`;

/** Presence rows with a `last_seen` before this are abandoned. */
export function abandonedBefore(now: number): number {
  return now % DAY_MS < LIMIT_RESET_GRACE_MS ? 0 : now - CHAT_ABANDONED_AFTER_MS;
}

/** Binds (room id, abandoned before). */
export const PURGE_ROOM_SQL = `DELETE FROM chat_messages WHERE room_id = ?1
  AND NOT EXISTS (SELECT 1 FROM chat_room_presence WHERE room_id = ?1 AND last_seen >= ?2)`;

/** Deletes a room's messages unless someone may still be in it. */
export async function purgeRoomIfAbandoned(db: D1Database, roomId: string, now: number): Promise<void> {
  await db.prepare(PURGE_ROOM_SQL)
    .bind(roomId, abandonedBefore(now))
    .run();
}

/* Notepad check-ins use the same rule, in seconds. */

/** A notepad tab counts as open elsewhere while its stored check-in is younger than this. */
export const NOTEPAD_PRESENCE_TTL_S = 75;
export const NOTEPAD_ABANDONED_AFTER_S = 180;
const NOTEPAD_REFRESH_S = 40;

/** Binds (username, client id, now). Writes nothing while the stored row is fresh. */
export const NOTEPAD_BEAT_SQL = `INSERT INTO workspace_sessions (username, client_id, last_seen) VALUES (?1, ?2, ?3)
  ON CONFLICT(username, client_id) DO UPDATE SET last_seen = excluded.last_seen
  WHERE excluded.last_seen - last_seen >= ${NOTEPAD_REFRESH_S}`;

/** Binds (username, client id, seen after). */
export const NOTEPAD_OTHERS_SQL = "SELECT COUNT(*) as count FROM workspace_sessions WHERE username = ?1 AND client_id != ?2 AND last_seen >= ?3";
