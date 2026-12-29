-- Every chat heartbeat wrote two rows: the presence row and its entry in this index. The primary key
-- (room_id, client_id) already finds a room's rows. The Worker also drops it at runtime (src/lib/schema.ts).
DROP INDEX IF EXISTS idx_chat_room_presence_room_id;
