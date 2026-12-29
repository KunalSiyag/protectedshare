import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import { WORKSPACE_TOKEN_HEADER, type HealthCheck } from "@protectedshare/contracts";
import { type AppEnv, type Bindings, createId, jsonError, nowEpochSeconds, readJsonBody } from "./lib/env";
import { ensureSchema } from "./lib/schema";
import { busyResponse } from "./lib/busy";
import { NOTEPAD_ABANDONED_AFTER_S, NOTEPAD_BEAT_SQL, NOTEPAD_OTHERS_SQL, NOTEPAD_PRESENCE_TTL_S } from "./lib/presence";
import { runScheduledPurge } from "./lib/cron";
import { MAX_INQUIRY_BODY_BYTES, emailInquiry, isValidEmail } from "./lib/inquiries";
import {
  MAX_WORKSPACE_BODY_BYTES,
  MAX_WORKSPACE_SMALL_BODY_BYTES,
  MAX_WORKSPACE_VAULT_CHARS,
  WORKSPACE_USERNAME_PATTERN,
  type WorkspacePayload,
  isShortText,
  isWorkspacePayload,
  isWorkspaceProof,
  mayHoldLegacyProof,
  openDenied,
  storedProof,
  vaultTooLarge,
  verifyWorkspaceProof,
  workspaceProofParam,
  workspaceUsernameParam,
} from "./lib/workspaces";
import { sharesRoutes } from "./routes/shares";
import { manageRoutes } from "./routes/manage";
import { dropsRoutes } from "./routes/drops";
import { requestsRoutes } from "./routes/requests";
import { chatRoutes } from "./routes/chat";
import { statsRoutes } from "./routes/stats";
import { reportsRoutes } from "./routes/reports";
import { notifyRoutes, purgeClosedWatchers } from "./routes/notify";
import { createFloodGuard, inquiryLimit, verifyProofWithLock } from "./lib/limits";
import { sendWaitingSummary } from "./lib/email-budget";

const app = new Hono<AppEnv>();

app.use(
  "/api/*",
  cors({
    origin: "*",
    allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowHeaders: ["Content-Type", "Authorization", "X-Auth-Token", "X-Manage-Token", "X-Upload-Token", "X-Delete-Token", "X-Download-Token", WORKSPACE_TOKEN_HEADER],
    exposeHeaders: ["Retry-After"],
    maxAge: 600,
  })
);

app.onError((error, c) => {
  console.error(error);
  return busyResponse(error) ?? c.text("Internal Server Error", 500);
});

// Self-healing schema (once per isolate) and no caching of API responses.
app.use("/api/*", async (c, next) => {
  await ensureSchema(c.env.DB);
  await next();
  if (!c.res.headers.has("Cache-Control")) {
    c.res.headers.set("Cache-Control", "no-store");
  }
});

app.get("/health", () => {
  const payload: HealthCheck = { status: "ok" };
  return Response.json(payload);
});

app.route("/", sharesRoutes);
app.route("/", manageRoutes);
app.route("/", dropsRoutes);
app.route("/", requestsRoutes);
app.route("/", chatRoutes);
app.route("/", statsRoutes);
app.route("/", reportsRoutes);
app.route("/", notifyRoutes);

type CreateWorkspaceRequest = {
  username: string;
  passwordProof: string;
  verifier: WorkspacePayload;
  vault: WorkspacePayload;
};

type UpdateWorkspaceRequest = {
  passwordProof: string;
  vault: WorkspacePayload;
  lastKnownUpdatedAt?: number;
};

type WorkspaceRow = {
  username: string;
  password_proof: string;
  verifier_blob: string;
  verifier_iv: string;
  verifier_salt: string;
  vault_blob: string;
  vault_iv: string;
  vault_salt: string;
  updated_at: number;
  created_at: number;
};

// The notepad tables are created on the first notepad request an isolate serves. A refused CREATE is
// not fatal: the queries that follow fail by themselves if a table really is missing.
let workspacesReady = false;
let workspaceSessionsReady = false;

async function ensureWorkspacesTable(db: D1Database): Promise<void> {
  if (workspacesReady) return;
  try {
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS workspaces (
        username TEXT PRIMARY KEY,
        password_proof TEXT NOT NULL,
        verifier_blob TEXT NOT NULL,
        verifier_iv TEXT NOT NULL,
        verifier_salt TEXT NOT NULL,
        vault_blob TEXT NOT NULL,
        vault_iv TEXT NOT NULL,
        vault_salt TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      )
    `).run();
    workspacesReady = true;
  } catch (error) {
    console.error("Couldn't ensure the notepad table:", error);
  }
}

async function ensureWorkspaceSessionsTable(db: D1Database): Promise<void> {
  if (workspaceSessionsReady) return;
  try {
    await db.batch([
      db.prepare(`
        CREATE TABLE IF NOT EXISTS workspace_sessions (
          username TEXT NOT NULL,
          client_id TEXT NOT NULL,
          last_seen INTEGER NOT NULL,
          PRIMARY KEY (username, client_id)
        )
      `),
      db.prepare("CREATE INDEX IF NOT EXISTS idx_workspace_sessions_last_seen ON workspace_sessions (last_seen)"),
    ]);
    workspaceSessionsReady = true;
  } catch (error) {
    console.error("Couldn't ensure the notepad sessions table:", error);
  }
}

// Workspace API handler functions for both /api/workspaces and /api/workspace
const handleCreateWorkspace = async (c: Context<{ Bindings: Bindings }>) => {
  const flooded = await createFloodGuard(c);
  if (flooded) return flooded;
  // Sizes and shapes are checked before anything reaches D1 (lib/workspaces.ts).
  const read = await readJsonBody(c, MAX_WORKSPACE_BODY_BYTES);
  if (!read.ok) return read.response;
  const body = (read.body && typeof read.body === "object" ? read.body : {}) as Partial<CreateWorkspaceRequest>;
  const tooLarge = vaultTooLarge(body.vault);
  if (tooLarge) return tooLarge;
  if (
    typeof body.username !== "string" ||
    !isWorkspaceProof(body.passwordProof) ||
    !isWorkspacePayload(body.verifier) ||
    !isWorkspacePayload(body.vault, MAX_WORKSPACE_VAULT_CHARS)
  ) {
    return jsonError("Invalid workspace registration payload.", "INVALID_PAYLOAD", 400);
  }
  const hashedUsername = body.username.trim();
  if (!WORKSPACE_USERNAME_PATTERN.test(hashedUsername)) {
    return jsonError("Invalid notepad username.", "INVALID_USERNAME", 400);
  }

  await ensureWorkspacesTable(c.env.DB);
  const username = hashedUsername.toLowerCase();
  const createdAt = nowEpochSeconds();

  // Check if exists
  const existing = await c.env.DB.prepare(
    "SELECT username FROM workspaces WHERE username = ?"
  )
    .bind(username)
    .first<{ username: string }>();

  if (existing) {
    return jsonError("A notepad with this username already exists.", "WORKSPACE_ALREADY_EXISTS", 409);
  }

  try {
    await c.env.DB.prepare(
      `INSERT INTO workspaces (
        username,
        password_proof,
        verifier_blob,
        verifier_iv,
        verifier_salt,
        vault_blob,
        vault_iv,
        vault_salt,
        updated_at,
        created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        username,
        await storedProof(body.passwordProof),
        body.verifier.encryptedBlob,
        body.verifier.iv,
        body.verifier.salt,
        body.vault.encryptedBlob,
        body.vault.iv,
        body.vault.salt,
        createdAt,
        createdAt
      )
      .run();
  } catch (err: unknown) {
    console.error("Failed to create notepad:", err);
    return busyResponse(err) ?? jsonError("Couldn't create the notepad. Try again in a moment.", "DATABASE_ERROR", 500);
  }

  return c.json({ success: true, username }, 201);
};

const handleGetWorkspace = async (c: Context<{ Bindings: Bindings }>) => {
  const param = workspaceUsernameParam(c);
  if (!param.ok) return param.response;
  const { username } = param;
  const { proof, fromQuery } = workspaceProofParam(c);

  if (!isWorkspaceProof(proof)) {
    return jsonError("A valid password proof is required.", "INVALID_PASSWORD_PROOF", 400);
  }

  await ensureWorkspacesTable(c.env.DB);
  const row = await c.env.DB.prepare(
    `SELECT username, password_proof, verifier_blob, verifier_iv, verifier_salt, vault_blob, vault_iv, vault_salt, updated_at, created_at
     FROM workspaces
     WHERE username = ?`
  )
    .bind(username)
    .first<WorkspaceRow>();

  if (!row) {
    return jsonError("Notepad not found. Create one first.", "WORKSPACE_NOT_FOUND", 404);
  }

  // Password guesses are counted per notepad; too many lock it for a while (lib/limits.ts).
  const denied = await verifyWorkspaceProof(c, username, row.password_proof, proof, () => openDenied(row), { upgrade: !fromQuery });
  if (denied) return denied;

  return c.json({
    username: row.username,
    verifier: {
      encryptedBlob: row.verifier_blob,
      iv: row.verifier_iv,
      salt: row.verifier_salt
    },
    vault: {
      encryptedBlob: row.vault_blob,
      iv: row.vault_iv,
      salt: row.vault_salt
    },
    updatedAt: row.updated_at
  });
};

const handleUpdateWorkspace = async (c: Context<{ Bindings: Bindings }>) => {
  const param = workspaceUsernameParam(c);
  if (!param.ok) return param.response;
  const { username } = param;
  const read = await readJsonBody(c, MAX_WORKSPACE_BODY_BYTES);
  if (!read.ok) return read.response;
  const body = (read.body && typeof read.body === "object" ? read.body : {}) as Partial<UpdateWorkspaceRequest>;
  const tooLarge = vaultTooLarge(body.vault);
  if (tooLarge) return tooLarge;

  if (!isWorkspaceProof(body.passwordProof) || !isWorkspacePayload(body.vault, MAX_WORKSPACE_VAULT_CHARS)) {
    return jsonError("Invalid save payload.", "INVALID_PAYLOAD", 400);
  }

  await ensureWorkspacesTable(c.env.DB);
  // Verify proof and fetch current updated_at
  const row = await c.env.DB.prepare(
    "SELECT password_proof, verifier_blob, verifier_iv, verifier_salt, vault_blob, vault_iv, vault_salt, updated_at FROM workspaces WHERE username = ?"
  )
    .bind(username)
    .first<WorkspaceRow>();

  if (!row) {
    return jsonError("Notepad not found.", "WORKSPACE_NOT_FOUND", 404);
  }

  const denied = await verifyWorkspaceProof(c, username, row.password_proof, body.passwordProof, () =>
    jsonError("Invalid credentials.", "INVALID_CREDENTIALS", 401), { upgrade: true }
  );
  if (denied) return denied;

  // Conflict check (OCC)
  if (typeof body.lastKnownUpdatedAt === "number" && row.updated_at > body.lastKnownUpdatedAt) {
    return c.json({
      error: "Conflict detected. This notepad has been updated on another device.",
      code: "SYNC_CONFLICT",
      updatedAt: row.updated_at,
      vault: {
        encryptedBlob: row.vault_blob,
        iv: row.vault_iv,
        salt: row.vault_salt
      }
    }, 409);
  }

  const updatedAt = nowEpochSeconds();

  try {
    await c.env.DB.prepare(
      `UPDATE workspaces
       SET vault_blob = ?, vault_iv = ?, vault_salt = ?, updated_at = ?
       WHERE username = ?`
    )
      .bind(
        body.vault.encryptedBlob,
        body.vault.iv,
        body.vault.salt,
        updatedAt,
        username
      )
      .run();
  } catch (err: unknown) {
    console.error("Failed to save notepad:", err);
    return busyResponse(err) ?? jsonError("Couldn't save the notepad. Try again in a moment.", "DATABASE_ERROR", 500);
  }

  return c.json({ success: true, updatedAt });
};

const handleDeleteWorkspace = async (c: Context<{ Bindings: Bindings }>) => {
  const param = workspaceUsernameParam(c);
  if (!param.ok) return param.response;
  const { username } = param;
  const { proof } = workspaceProofParam(c);

  if (!isWorkspaceProof(proof)) {
    return jsonError("A valid password proof is required.", "INVALID_PASSWORD_PROOF", 400);
  }

  await ensureWorkspacesTable(c.env.DB);
  const row = await c.env.DB.prepare(
    "SELECT password_proof FROM workspaces WHERE username = ?"
  )
    .bind(username)
    .first<{ password_proof: string }>();

  if (!row) {
    return jsonError("Notepad not found.", "WORKSPACE_NOT_FOUND", 404);
  }

  const denied = await verifyWorkspaceProof(c, username, row.password_proof, proof, () =>
    jsonError("Invalid credentials.", "INVALID_CREDENTIALS", 401), { upgrade: false }
  );
  if (denied) return denied;

  try {
    await c.env.DB.prepare("DELETE FROM workspaces WHERE username = ?")
      .bind(username)
      .run();
  } catch (err: unknown) {
    console.error("Failed to delete notepad:", err);
    return busyResponse(err) ?? jsonError("Couldn't delete the notepad. Try again in a moment.", "DATABASE_ERROR", 500);
  }

  return c.json({ success: true });
};

const handleWorkspaceHeartbeat = async (c: Context<{ Bindings: Bindings }>) => {
  const param = workspaceUsernameParam(c);
  if (!param.ok) return param.response;
  const { username } = param;

  const read = await readJsonBody(c, MAX_WORKSPACE_SMALL_BODY_BYTES);
  if (!read.ok) return read.response;
  const body = (read.body && typeof read.body === "object" ? read.body : {}) as { passwordProof?: unknown; clientId?: unknown };
  if (!isWorkspaceProof(body.passwordProof) || !isShortText(body.clientId)) {
    return jsonError("Invalid heartbeat payload.", "INVALID_PAYLOAD", 400);
  }

  await ensureWorkspaceSessionsTable(c.env.DB);
  await ensureWorkspacesTable(c.env.DB);
  // Verify ownership
  const row = await c.env.DB.prepare(
    "SELECT password_proof FROM workspaces WHERE username = ?"
  )
    .bind(username)
    .first<{ password_proof: string }>();

  if (!row) {
    return jsonError("Notepad not found.", "WORKSPACE_NOT_FOUND", 404);
  }

  const denied = await verifyWorkspaceProof(c, username, row.password_proof, body.passwordProof, () =>
    jsonError("Invalid credentials.", "INVALID_CREDENTIALS", 401), { upgrade: true }
  );
  if (denied) return denied;

  const now = nowEpochSeconds();

  try {
    // Register this session; a fresh one is left as it is. Stale ones are cleared when something is written.
    const beat = await c.env.DB.prepare(NOTEPAD_BEAT_SQL).bind(username, body.clientId, now).run();
    if (beat.meta.changes > 0) {
      await c.env.DB.prepare("DELETE FROM workspace_sessions WHERE last_seen < ?")
        .bind(now - NOTEPAD_ABANDONED_AFTER_S)
        .run();
    }

    // Get other active users count
    const { count } = await c.env.DB.prepare(NOTEPAD_OTHERS_SQL)
      .bind(username, body.clientId, now - NOTEPAD_PRESENCE_TTL_S)
      .first<{ count: number }>() || { count: 0 };

    return c.json({ success: true, activeOtherUsers: count });
  } catch (err: unknown) {
    console.error("Notepad heartbeat failed:", err);
    return busyResponse(err) ?? jsonError("Heartbeat failed. Try again in a moment.", "DATABASE_ERROR", 500);
  }
};

// Replaces a notepad's legacy SHA-256 proof with the PBKDF2 one. The client calls it only after an open's 401 flags
// the notepad (openDenied in lib/workspaces.ts), with both proofs in the body.
const handleMigratePasswordProof = async (c: Context<{ Bindings: Bindings }>) => {
  const param = workspaceUsernameParam(c);
  if (!param.ok) return param.response;
  const { username } = param;

  const read = await readJsonBody(c, MAX_WORKSPACE_SMALL_BODY_BYTES);
  if (!read.ok) return read.response;
  const body = (read.body && typeof read.body === "object" ? read.body : {}) as { legacyProof?: unknown; newProof?: unknown };
  if (!isWorkspaceProof(body.legacyProof) || !isWorkspaceProof(body.newProof)) {
    return jsonError("Invalid migration payload.", "INVALID_PAYLOAD", 400);
  }

  await ensureWorkspacesTable(c.env.DB);
  const row = await c.env.DB.prepare(
    "SELECT password_proof, created_at, updated_at FROM workspaces WHERE username = ?"
  )
    .bind(username)
    .first<{ password_proof: string; created_at: number; updated_at: number }>();

  if (!row) {
    return jsonError("Notepad not found.", "WORKSPACE_NOT_FOUND", 404);
  }
  // A flagged row holds a raw proof, so the legacy proof is compared as presented.
  if (!mayHoldLegacyProof(row)) {
    return jsonError("This notepad already uses the current password proof.", "NOT_LEGACY_WORKSPACE", 409);
  }

  const denied = await verifyProofWithLock(c, "workspace", username, row.password_proof, body.legacyProof, () =>
    jsonError("Invalid credentials.", "INVALID_CREDENTIALS", 401)
  );
  if (denied) return denied;

  try {
    await c.env.DB.prepare(
      "UPDATE workspaces SET password_proof = ? WHERE username = ? AND password_proof = ?"
    )
      .bind(await storedProof(body.newProof), username, row.password_proof)
      .run();
  } catch (err: unknown) {
    console.error("Failed to upgrade notepad password proof:", err);
    return busyResponse(err) ?? jsonError("Couldn't update the notepad. Try again in a moment.", "DATABASE_ERROR", 500);
  }

  return c.json({ success: true });
};

// Bind handlers to both plural and singular routes for backward/forward compatibility
app.post("/api/workspaces", handleCreateWorkspace);
app.post("/api/workspace", handleCreateWorkspace);

app.get("/api/workspaces/:username", handleGetWorkspace);
app.get("/api/workspace/:username", handleGetWorkspace);

app.put("/api/workspaces/:username", handleUpdateWorkspace);
app.put("/api/workspace/:username", handleUpdateWorkspace);

app.delete("/api/workspaces/:username", handleDeleteWorkspace);
app.delete("/api/workspace/:username", handleDeleteWorkspace);

app.post("/api/workspaces/:username/heartbeat", handleWorkspaceHeartbeat);
app.post("/api/workspace/:username/heartbeat", handleWorkspaceHeartbeat);

app.post("/api/workspaces/:username/migrate-proof", handleMigratePasswordProof);
app.post("/api/workspace/:username/migrate-proof", handleMigratePasswordProof);

app.post("/api/inquiries", async (c) => {
  const flooded = await createFloodGuard(c);
  if (flooded) return flooded;
  const read = await readJsonBody(c, MAX_INQUIRY_BODY_BYTES);
  if (!read.ok) return read.response;
  const body = (read.body && typeof read.body === "object" ? read.body : {}) as { name?: unknown; email?: unknown; company?: unknown; message?: unknown };

  const name = typeof body.name === "string" ? body.name.trim().slice(0, 200) : "";
  const email = typeof body.email === "string" ? body.email.trim() : "";
  const company = typeof body.company === "string" ? body.company.trim().slice(0, 200) : "";
  const message = typeof body.message === "string" ? body.message.trim().slice(0, 10_000) : "";
  if (!name || !email || !message) {
    return jsonError("Name, email, and message are required fields.", "MISSING_FIELDS", 400);
  }
  if (!isValidEmail(email)) {
    return jsonError("Enter a valid email address so we can reply.", "INVALID_EMAIL", 400);
  }

  const limited = await inquiryLimit(c);
  if (limited) return limited;

  const id = createId(16);
  const createdAt = nowEpochSeconds();

  try {
    await c.env.DB.prepare(
      `INSERT INTO inquiries (id, name, email, company, message, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
      .bind(id, name, email, company || null, message, createdAt)
      .run();
  } catch (error: unknown) {
    console.error("Failed to save inquiry:", error);
    return busyResponse(error) ?? jsonError("Failed to save inquiry.", "DATABASE_ERROR", 500);
  }

  // Every message is stored. The email goes out within the daily email budget (lib/email-budget.ts),
  // so a flood can't flood the inbox or use up the Resend quota that abuse reports and other apps share.
  // A held-back or failed email is counted as waiting and never fails the request.
  await emailInquiry(c.env, { id, name, email, company, message });

  return c.json({ success: true, id }, 201);
});

const scheduled: ExportedHandlerScheduledHandler<Bindings> = async (event, env) => {
  await runScheduledPurge(env, event.scheduledTime);
  await purgeClosedWatchers(env.DB);
  await sendWaitingSummary(env);
};

export default {
  fetch: app.fetch,
  scheduled
};
