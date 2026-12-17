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

/** A 413 when the encrypted vault is over the cap, otherwise null. */
export function vaultTooLarge(vault: unknown): Response | null {
  const blob = vault && typeof vault === "object" ? (vault as { encryptedBlob?: unknown }).encryptedBlob : undefined;
  if (typeof blob === "string" && blob.length > MAX_WORKSPACE_VAULT_CHARS) {
    return jsonError("This notepad is too large to sync. Shorten or delete some notes, then try again.", "WORKSPACE_TOO_LARGE", 413);
  }
  return null;
}
