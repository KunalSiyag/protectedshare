import { createHash } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SCHEMA_STATEMENTS, SCHEMA_VERSION } from "../src/lib/schema";
import { type Api, startApi } from "./helpers";

/** A module instance of its own, as a new Worker isolate has: nothing remembered. */
async function newIsolate(): Promise<typeof import("../src/lib/schema")> {
  vi.resetModules();
  return import("../src/lib/schema");
}

/** Counts round trips: each statement run on its own is one, and so is a whole batch. */
function counted(db: D1Database, fail?: (sql: string) => boolean): { db: D1Database; trips: () => number } {
  let trips = 0;
  const statement = (sql: string, real: D1PreparedStatement): any => ({
    real,
    bind: (...values: unknown[]) => statement(sql, real.bind(...values)),
    run: async () => {
      trips++;
      if (fail?.(sql)) throw new Error("D1_ERROR: refused");
      return real.run();
    },
    first: async () => {
      trips++;
      return real.first();
    },
  });
  return {
    db: {
      prepare: (sql: string) => statement(sql, db.prepare(sql)),
      batch: async (statements: Array<{ real: D1PreparedStatement }>) => {
        trips++;
        return db.batch(statements.map((each) => each.real));
      },
    } as unknown as D1Database,
    trips: () => trips,
  };
}

async function names(db: D1Database, type: "table" | "index"): Promise<string[]> {
  const { results } = await db.prepare("SELECT name FROM sqlite_master WHERE type = ?").bind(type).all<{ name: string }>();
  return results.map((row) => row.name);
}

async function version(db: D1Database): Promise<number | undefined> {
  return (await db.prepare("SELECT version FROM schema_version WHERE id = 1").first<{ version: number }>())?.version;
}

async function columns(db: D1Database, table: string): Promise<string[]> {
  const { results } = await db.prepare(`SELECT name FROM pragma_table_info('${table}')`).all<{ name: string }>();
  return results.map((row) => row.name);
}

describe("runtime schema pass", () => {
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

  it("builds a brand-new database, then costs one read", async () => {
    const db = await api.db();
    const first = counted(db);
    await (await newIsolate()).ensureSchema(first.db);
    expect(await names(db, "table")).toEqual(expect.arrayContaining(["notes", "chat_messages", "email_waiting", "drop_storage"]));
    expect(await version(db)).toBe(SCHEMA_VERSION);

    const second = counted(db);
    await (await newIsolate()).ensureSchema(second.db);
    expect(first.trips()).toBeGreaterThan(10);
    expect(second.trips()).toBe(1);
  });

  it("upgrades an old database and drops the presence index", async () => {
    const db = await api.db();
    await db.batch(
      [
        "CREATE TABLE notes (id TEXT PRIMARY KEY, encrypted_blob TEXT NOT NULL, iv TEXT NOT NULL, salt TEXT NOT NULL, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL)",
        "CREATE TABLE chat_messages (id TEXT PRIMARY KEY, room_id TEXT NOT NULL, encrypted_blob TEXT NOT NULL, iv TEXT NOT NULL, salt TEXT NOT NULL, created_at INTEGER NOT NULL)",
        "CREATE TABLE chat_room_presence (room_id TEXT NOT NULL, client_id TEXT NOT NULL, last_seen INTEGER NOT NULL, is_typing INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (room_id, client_id))",
        "CREATE INDEX idx_chat_room_presence_room_id ON chat_room_presence (room_id, last_seen)",
      ].map((sql) => db.prepare(sql)),
    );

    await (await newIsolate()).ensureSchema(db);

    expect(await columns(db, "notes")).toEqual(expect.arrayContaining(["password_proof", "version", "kdf"]));
    expect(await columns(db, "chat_messages")).toEqual(expect.arrayContaining(["expires_at", "delete_hash", "version"]));
    expect(await names(db, "index")).not.toContain("idx_chat_room_presence_room_id");
    expect(await version(db)).toBe(SCHEMA_VERSION);
  });

  it("runs the pass again for an older version and leaves a newer one alone", async () => {
    const db = await api.db();
    await (await newIsolate()).ensureSchema(db);

    await db.prepare("UPDATE schema_version SET version = ?").bind(SCHEMA_VERSION - 1).run();
    const older = counted(db);
    await (await newIsolate()).ensureSchema(older.db);
    expect(older.trips()).toBeGreaterThan(10);
    expect(await version(db)).toBe(SCHEMA_VERSION);

    await db.prepare("UPDATE schema_version SET version = ?").bind(SCHEMA_VERSION + 1).run();
    const newer = counted(db);
    await (await newIsolate()).ensureSchema(newer.db);
    expect(newer.trips()).toBe(1);
    expect(await version(db)).toBe(SCHEMA_VERSION + 1);
  });

  it("records nothing when a step fails, and tries again", async () => {
    const db = await api.db();
    const isolate = await newIsolate();
    let refuse = true;
    const flaky = counted(db, (sql) => refuse && sql.includes("idx_chat_messages_expires_at"));

    await isolate.ensureSchema(flaky.db);
    expect(await names(db, "table")).not.toContain("schema_version");

    refuse = false;
    await isolate.ensureSchema(flaky.db);
    expect(await version(db)).toBe(SCHEMA_VERSION);
    expect(await names(db, "index")).toContain("idx_chat_messages_expires_at");
  });

  it("is harmless when two isolates run it at once", async () => {
    const db = await api.db();
    const one = await newIsolate();
    const two = await newIsolate();
    const errors = vi.spyOn(console, "error");

    await Promise.all([one.ensureSchema(db), two.ensureSchema(db)]);

    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
    expect(await version(db)).toBe(SCHEMA_VERSION);
    expect((await db.prepare("SELECT COUNT(*) AS n FROM drop_storage").first<{ n: number }>())?.n).toBe(1);
  });

  it("has a new SCHEMA_VERSION whenever a statement changes", () => {
    const fingerprint = createHash("sha256").update(SCHEMA_STATEMENTS.join(";")).digest("hex").slice(0, 16);
    const recorded: Record<number, string> = { 12: "58c6d66d6addaee8" };
    expect(fingerprint).toBe(recorded[SCHEMA_VERSION]);
  });
});
