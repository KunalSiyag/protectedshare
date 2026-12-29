/**
 * Self-healing schema. Mirrors schema.sql + migrations/0005_v2.sql, 0006_security.sql,
 * 0007_r2_limits_stats_reports.sql, 0008_push.sql, 0009_drop_budget.sql, 0010_email_budget.sql
 * and 0011_presence_index.sql
 * so a Worker pointed at an older D1 database upgrades it on first use. Checked once per isolate:
 * a database already at SCHEMA_VERSION costs one row read.
 */

/**
 * The number of the newest migration. Raise it with every change to the statements below, or
 * existing databases never get the change (test/schema.test.ts checks).
 */
export const SCHEMA_VERSION = 12;

const CREATE_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS notes (
    id TEXT PRIMARY KEY,
    encrypted_blob TEXT NOT NULL,
    iv TEXT NOT NULL,
    salt TEXT NOT NULL,
    password_proof TEXT NOT NULL,
    is_burn_after_read INTEGER NOT NULL DEFAULT 0,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    kdf TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_notes_expires_at ON notes (expires_at)`,
  `CREATE TABLE IF NOT EXISTS secrets (
    id TEXT PRIMARY KEY,
    encrypted_blob TEXT NOT NULL,
    iv TEXT NOT NULL,
    salt TEXT NOT NULL,
    password_proof TEXT NOT NULL,
    is_burn_after_read INTEGER NOT NULL DEFAULT 1,
    reads_remaining INTEGER DEFAULT 1,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    kdf TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_secrets_expires_at ON secrets (expires_at)`,
  `CREATE TABLE IF NOT EXISTS inquiries (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    email TEXT NOT NULL,
    company TEXT,
    message TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS share_receipts (
    kind TEXT NOT NULL,
    id TEXT NOT NULL,
    manage_hash TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    reads INTEGER NOT NULL DEFAULT 0,
    max_reads INTEGER,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    first_read_at INTEGER,
    last_read_at INTEGER,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (kind, id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_share_receipts_expires_at ON share_receipts (expires_at)`,
  `CREATE TABLE IF NOT EXISTS drops (
    id TEXT PRIMARY KEY,
    manifest_blob TEXT NOT NULL,
    manifest_iv TEXT NOT NULL,
    salt TEXT NOT NULL,
    auth_hash TEXT NOT NULL,
    upload_hash TEXT NOT NULL,
    total_bytes INTEGER NOT NULL,
    chunk_count INTEGER NOT NULL,
    downloads_remaining INTEGER NOT NULL,
    is_complete INTEGER NOT NULL DEFAULT 0,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_drops_expires_at ON drops (expires_at)`,
  `CREATE TABLE IF NOT EXISTS drop_chunks (
    drop_id TEXT NOT NULL,
    idx INTEGER NOT NULL,
    data BLOB NOT NULL,
    size INTEGER,
    PRIMARY KEY (drop_id, idx)
  )`,
  `CREATE TABLE IF NOT EXISTS drop_sessions (
    drop_id TEXT NOT NULL,
    token_hash TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (drop_id, token_hash)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_drop_sessions_expires_at ON drop_sessions (expires_at)`,
  `CREATE TABLE IF NOT EXISTS requests (
    id TEXT PRIMARY KEY,
    public_key TEXT NOT NULL,
    label_blob TEXT,
    label_iv TEXT,
    inbox_hash TEXT NOT NULL,
    response_blob TEXT,
    response_iv TEXT,
    response_salt TEXT,
    response_epk TEXT,
    responded_at INTEGER,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    respond_hash TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_requests_expires_at ON requests (expires_at)`,
  `CREATE TABLE IF NOT EXISTS chat_messages (
    id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL,
    encrypted_blob TEXT NOT NULL,
    iv TEXT NOT NULL,
    salt TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_chat_messages_room_id ON chat_messages (room_id, created_at)`,
  `CREATE TABLE IF NOT EXISTS chat_room_presence (
    room_id TEXT NOT NULL,
    client_id TEXT NOT NULL,
    last_seen INTEGER NOT NULL,
    is_typing INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (room_id, client_id)
  )`,
  // 0011: that index doubled every heartbeat write; the primary key already finds a room's rows.
  `DROP INDEX IF EXISTS idx_chat_room_presence_room_id`,
  `CREATE TABLE IF NOT EXISTS chat_rooms (
    room_id TEXT PRIMARY KEY,
    auth_hash TEXT NOT NULL,
    ttl_seconds INTEGER,
    created_at INTEGER NOT NULL,
    last_active_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS chat_deletions (
    room_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    deleted_at INTEGER NOT NULL,
    PRIMARY KEY (room_id, message_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_chat_deletions_room ON chat_deletions (room_id, deleted_at)`,
  // 0007: usage counters, abuse reports, auth lockouts.
  `CREATE TABLE IF NOT EXISTS usage_daily (
    day TEXT NOT NULL,
    kind TEXT NOT NULL,
    created INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, kind)
  )`,
  `CREATE TABLE IF NOT EXISTS abuse_reports (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    target_id TEXT NOT NULL,
    reason TEXT NOT NULL,
    details TEXT,
    contact TEXT,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_abuse_reports_created_at ON abuse_reports (created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_abuse_reports_target ON abuse_reports (kind, target_id)`,
  `CREATE TABLE IF NOT EXISTS auth_lockouts (
    key TEXT PRIMARY KEY,
    until INTEGER NOT NULL
  )`,
  // 0008: read notifications (Web Push subscriptions per share) and their cleanup triggers.
  `CREATE TABLE IF NOT EXISTS share_watchers (
    kind TEXT NOT NULL,
    id TEXT NOT NULL,
    endpoint TEXT NOT NULL,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (kind, id, endpoint)
  )`,
  `CREATE TRIGGER IF NOT EXISTS share_watchers_on_revoke
    AFTER UPDATE OF status ON share_receipts
    WHEN NEW.status = 'revoked'
    BEGIN
      DELETE FROM share_watchers WHERE kind = NEW.kind AND id = NEW.id;
    END`,
  `CREATE TRIGGER IF NOT EXISTS share_watchers_on_receipt_delete
    AFTER DELETE ON share_receipts
    BEGIN
      DELETE FROM share_watchers WHERE kind = OLD.kind AND id = OLD.id;
    END`,
  // 0010: the operator email budget (lib/email-budget.ts).
  `CREATE TABLE IF NOT EXISTS email_daily (
    day TEXT PRIMARY KEY,
    sent INTEGER NOT NULL DEFAULT 0,
    inquiry_hour INTEGER,
    inquiry_hour_sent INTEGER NOT NULL DEFAULT 0,
    summary_sent INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS email_waiting (
    kind TEXT PRIMARY KEY,
    count INTEGER NOT NULL DEFAULT 0,
    since INTEGER NOT NULL
  )`,
];

/** Columns added after a table's first release. `ALTER ... ADD COLUMN` fails harmlessly when present. */
const COLUMN_ADDITIONS = [
  `ALTER TABLE notes ADD COLUMN password_proof TEXT`,
  `ALTER TABLE notes ADD COLUMN is_burn_after_read INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE notes ADD COLUMN version INTEGER NOT NULL DEFAULT 1`,
  `ALTER TABLE notes ADD COLUMN kdf TEXT`,
  `ALTER TABLE secrets ADD COLUMN password_proof TEXT`,
  `ALTER TABLE secrets ADD COLUMN is_burn_after_read INTEGER NOT NULL DEFAULT 1`,
  `ALTER TABLE secrets ADD COLUMN reads_remaining INTEGER DEFAULT 1`,
  `ALTER TABLE secrets ADD COLUMN version INTEGER NOT NULL DEFAULT 1`,
  `ALTER TABLE secrets ADD COLUMN kdf TEXT`,
  `ALTER TABLE chat_messages ADD COLUMN expires_at INTEGER`,
  `ALTER TABLE chat_messages ADD COLUMN delete_hash TEXT`,
  `ALTER TABLE chat_messages ADD COLUMN version INTEGER NOT NULL DEFAULT 1`,
  `ALTER TABLE requests ADD COLUMN respond_hash TEXT`,
  `ALTER TABLE drop_chunks ADD COLUMN size INTEGER`,
];

const POST_COLUMN_STATEMENTS = [
  `CREATE INDEX IF NOT EXISTS idx_chat_messages_expires_at ON chat_messages (expires_at)`,
];

/**
 * 0009: the file-drop spending guard (lib/drop-budget.ts). Needs drop_chunks.size, so it runs after
 * the column additions, in one batch so no chunk lands between the first count and the triggers.
 */
const BUDGET_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS drop_storage (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    bytes INTEGER NOT NULL DEFAULT 0
  )`,
  `INSERT OR IGNORE INTO drop_storage (id, bytes)
    SELECT 1, COALESCE(SUM(COALESCE(size, LENGTH(data))), 0) FROM drop_chunks`,
  `CREATE TRIGGER IF NOT EXISTS drop_storage_on_chunk_insert
    AFTER INSERT ON drop_chunks
    BEGIN
      UPDATE drop_storage SET bytes = bytes + COALESCE(NEW.size, LENGTH(NEW.data)) WHERE id = 1;
    END`,
  `CREATE TRIGGER IF NOT EXISTS drop_storage_on_chunk_update
    AFTER UPDATE OF data, size ON drop_chunks
    BEGIN
      UPDATE drop_storage
      SET bytes = bytes - COALESCE(OLD.size, LENGTH(OLD.data)) + COALESCE(NEW.size, LENGTH(NEW.data))
      WHERE id = 1;
    END`,
  `CREATE TRIGGER IF NOT EXISTS drop_storage_on_chunk_delete
    AFTER DELETE ON drop_chunks
    BEGIN
      UPDATE drop_storage SET bytes = bytes - COALESCE(OLD.size, LENGTH(OLD.data)) WHERE id = 1;
    END`,
  `CREATE TABLE IF NOT EXISTS r2_ops_daily (
    day TEXT PRIMARY KEY,
    class_a INTEGER NOT NULL DEFAULT 0,
    class_b INTEGER NOT NULL DEFAULT 0
  )`,
];

function isIgnorableAlterError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /duplicate column/i.test(message) || /no such table/i.test(message);
}

let ensured = false;

/** Every statement of a full pass, for the test that ties them to SCHEMA_VERSION. */
export const SCHEMA_STATEMENTS = [...CREATE_STATEMENTS, ...COLUMN_ADDITIONS, ...POST_COLUMN_STATEMENTS, ...BUDGET_STATEMENTS];

/** The version of the last full pass, 0 for a database that never recorded one. */
async function storedVersion(db: D1Database): Promise<number> {
  try {
    const row = await db.prepare("SELECT version FROM schema_version WHERE id = 1").first<{ version: number }>();
    return row?.version ?? 0;
  } catch (error) {
    if (/no such table/i.test(error instanceof Error ? error.message : String(error))) return 0;
    throw error;
  }
}

/** Throws unless every step succeeded, so a failed pass records nothing and is run again. */
async function runEnsure(db: D1Database): Promise<void> {
  if ((await storedVersion(db)) >= SCHEMA_VERSION) return;
  await db.batch(CREATE_STATEMENTS.map((sql) => db.prepare(sql)));
  for (const sql of COLUMN_ADDITIONS) {
    try {
      await db.prepare(sql).run();
    } catch (error) {
      if (!isIgnorableAlterError(error)) throw error;
    }
  }
  for (const sql of POST_COLUMN_STATEMENTS) {
    await db.prepare(sql).run();
  }
  await db.batch(BUDGET_STATEMENTS.map((sql) => db.prepare(sql)));
  await db.batch([
    db.prepare("CREATE TABLE IF NOT EXISTS schema_version (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL)"),
    db.prepare(
      "INSERT INTO schema_version (id, version) VALUES (1, ?1) ON CONFLICT(id) DO UPDATE SET version = MAX(version, ?1)"
    ).bind(SCHEMA_VERSION),
  ]);
}

/**
 * Ensures all v2 tables/columns exist. Memoized per isolate as a flag, not a shared promise:
 * Workers won't let one request await a promise another request created (it never settles), so
 * requests that arrive before the first run finishes run their own (idempotent) pass instead.
 * Retried after a failure.
 */
export async function ensureSchema(db: D1Database): Promise<void> {
  if (ensured) return;
  try {
    await runEnsure(db);
    ensured = true;
  } catch (error) {
    console.error("Schema ensure failed:", error);
  }
}
