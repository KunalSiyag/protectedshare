import { BASE64_URL_PATTERN, jsonError, type AppContext } from "./env";

/**
 * Input limits for Notepad sync (the /api/workspaces routes), checked before anything reaches D1.
 *
 * - Username: the web client sends base64url(SHA-256(username)), 43 characters. The API has always
 *   stored and looked usernames up trimmed and lower-cased, so every route still does, and existing
 *   rows stay reachable. A create must send that hash; the routes that address an existing notepad
 *   only cap the length.
 * - Vault: the whole notepad as base64url AES-GCM ciphertext. The web client has no size limit of its
 *   own, and D1 refuses any string or row over 2 MB. 1,000,000 characters is about 730 KB of notes
 *   and leaves half of that row limit unused.
 */
export const WORKSPACE_USERNAME_PATTERN = /^[A-Za-z0-9_-]{43}$/;
export const MAX_WORKSPACE_USERNAME_CHARS = 128;
export const MAX_WORKSPACE_VAULT_CHARS = 1_000_000;
/** Password proofs, IVs, salts, the encrypted check value and heartbeat client ids are far shorter. */
export const MAX_WORKSPACE_FIELD_CHARS = 512;
/** A create or a save: the vault plus a few short fields. */
export const MAX_WORKSPACE_BODY_BYTES = MAX_WORKSPACE_VAULT_CHARS + 8_000;
/** Heartbeats carry short fields only. */
export const MAX_WORKSPACE_SMALL_BODY_BYTES = 4_000;

export type WorkspacePayload = {
  encryptedBlob: string;
  iv: string;
  salt: string;
};

/** The :username path parameter, trimmed and lower-cased, or a 400 when it's missing or too long. */
export function workspaceUsernameParam(c: AppContext): { ok: true; username: string } | { ok: false; response: Response } {
  const username = (c.req.param("username") || "").trim().toLowerCase();
  if (!username) {
    return { ok: false, response: jsonError("Username is required.", "MISSING_USERNAME", 400) };
  }
  if (username.length > MAX_WORKSPACE_USERNAME_CHARS) {
    return { ok: false, response: jsonError("Invalid notepad username.", "INVALID_USERNAME", 400) };
  }
  return { ok: true, username };
}

/** A password proof as the client sends it: base64url and short. */
export function isWorkspaceProof(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_WORKSPACE_FIELD_CHARS && BASE64_URL_PATTERN.test(value);
}

/** A short identifier, such as a heartbeat's client id. */
export function isShortText(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_WORKSPACE_FIELD_CHARS && value.trim().length > 0;
}

/** An encrypted payload whose ciphertext is at most `maxBlobChars` and whose IV and salt are short. */
export function isWorkspacePayload(value: unknown, maxBlobChars = MAX_WORKSPACE_FIELD_CHARS): value is WorkspacePayload {
  if (!value || typeof value !== "object") return false;
  const { encryptedBlob, iv, salt } = value as Record<string, unknown>;
  return (
    typeof encryptedBlob === "string" &&
    encryptedBlob.length <= maxBlobChars &&
    typeof iv === "string" &&
    iv.length <= MAX_WORKSPACE_FIELD_CHARS &&
    typeof salt === "string" &&
    salt.length <= MAX_WORKSPACE_FIELD_CHARS
  );
}

/**
 * Notepads created before the web client switched to the PBKDF2 proof (live 2026-07-01 21:16 UTC) store
 * base64url(SHA-256(password)) until an open upgrades them. A save needs the PBKDF2 proof, so only a notepad
 * created and last saved before this cutoff can still hold the old one. The two weeks of margin cover tabs that
 * kept running the old script.
 */
export const LEGACY_PROOF_CUTOFF = 1_784_160_000; // 2026-07-16T00:00:00Z

type WorkspaceDates = { created_at: number; updated_at: number };

/** Whether a notepad may still hold the legacy SHA-256 proof (see LEGACY_PROOF_CUTOFF). */
export function mayHoldLegacyProof(row: WorkspaceDates): boolean {
  return row.created_at < LEGACY_PROOF_CUTOFF && row.updated_at < LEGACY_PROOF_CUTOFF;
}

/**
 * The 401 for a wrong proof on open. When the notepad may still hold the legacy proof it says so
 * (`legacyProof: true`); only then does the client send that proof, in a POST body to migrate-proof.
 */
export function openDenied(row: WorkspaceDates): Response {
  const flag = mayHoldLegacyProof(row) ? { legacyProof: true } : {};
  return Response.json(
    { error: "Invalid username or password.", code: "INVALID_CREDENTIALS", ...flag },
    { status: 401, headers: { "Cache-Control": "no-store" } },
  );
}

/** A 413 when the encrypted vault is over the cap, otherwise null. */
export function vaultTooLarge(vault: unknown): Response | null {
  const blob = vault && typeof vault === "object" ? (vault as { encryptedBlob?: unknown }).encryptedBlob : undefined;
  if (typeof blob === "string" && blob.length > MAX_WORKSPACE_VAULT_CHARS) {
    return jsonError("This notepad is too large to sync. Shorten or delete some notes, then try again.", "WORKSPACE_TOO_LARGE", 413);
  }
  return null;
}
