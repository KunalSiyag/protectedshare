import { WORKSPACE_TOKEN_HEADER } from "@protectedshare/contracts/constants";
import { decrypt, encrypt, derivePasswordProof, sha256, type EncryptedPayload } from "@protectedshare/crypto";
import { apiUrl } from "./api";

const WORKSPACE_PREFIX = "protectedshare.workspace.v1";
const WORKSPACE_VERIFIER = "workspace-auth-verifier";
const vaultSaltByUser = new Map<string, string>();

function rememberVaultSalt(username: string, salt: string): void {
  vaultSaltByUser.set(normalizeUsername(username), salt);
}

function vaultSaltFor(username: string): string | undefined {
  return vaultSaltByUser.get(normalizeUsername(username));
}

function forgetVaultSalt(username: string): void {
  vaultSaltByUser.delete(normalizeUsername(username));
}

export type WorkspaceNote = {
  id: string;
  title: string;
  body: string;
  createdAt: number;
  updatedAt: number;
};

type WorkspaceRecord = {
  username: string;
  verifier: EncryptedPayload;
  vault: EncryptedPayload;
};

type GetWorkspaceResponse = {
  username: string;
  verifier: EncryptedPayload;
  vault: EncryptedPayload;
  updatedAt: number;
};

function normalizeUsername(username: string): string {
  return username.trim().toLowerCase();
}

function storageKey(username: string): string {
  return `${WORKSPACE_PREFIX}:${normalizeUsername(username)}`;
}

function parseRecord(value: string | null): WorkspaceRecord | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as Partial<WorkspaceRecord>;
    if (
      !parsed ||
      typeof parsed.username !== "string" ||
      !parsed.verifier ||
      !parsed.vault ||
      typeof parsed.verifier.encryptedBlob !== "string" ||
      typeof parsed.verifier.iv !== "string" ||
      typeof parsed.verifier.salt !== "string" ||
      typeof parsed.vault.encryptedBlob !== "string" ||
      typeof parsed.vault.iv !== "string" ||
      typeof parsed.vault.salt !== "string"
    ) {
      return null;
    }
    return parsed as WorkspaceRecord;
  } catch {
    return null;
  }
}

function requireStorage(): Storage {
  if (typeof window === "undefined" || !window.localStorage) {
    throw new Error("Local storage is unavailable.");
  }
  return window.localStorage;
}

// ──────────────────────────────────────────
// CLOUD SYNC METHOD IMPLEMENTATIONS
// ──────────────────────────────────────────

async function hashUsername(username: string): Promise<string> {
  const normalized = normalizeUsername(username);
  if (!normalized) {
    throw new Error("Username is required.");
  }
  // Zero-knowledge hash of username so it cannot be read on the DB
  return sha256(normalized);
}

export async function createWorkspace(username: string, password: string): Promise<void> {
  const hashedUsername = await hashUsername(username);

  if (!password.trim()) {
    throw new Error("Password is required.");
  }

  const verifier = await encrypt(WORKSPACE_VERIFIER, password);
  const vault = await encrypt(JSON.stringify([]), password);
  rememberVaultSalt(username, vault.salt);
  const passwordProof = await derivePasswordProof(password);

  const payload = {
    username: hashedUsername,
    passwordProof,
    verifier,
    vault
  };

  const response = await fetch(apiUrl("/api/workspaces"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });

  if (!response.ok) {
    const errorPayload = await response.json().catch(() => null) as { error?: string } | null;
    if (response.status === 409) {
      throw new Error("A notepad with this username already exists on the cloud. Please sign in instead.");
    }
    throw new Error(errorPayload?.error ?? "Failed to create notepad online.");
  }
}

export type OpenWorkspaceResult = {
  notes: WorkspaceNote[];
  updatedAt: number;
};

/** Whether a failed open says the notepad may still hold the legacy SHA-256 proof. */
async function flagsLegacyProof(response: Response): Promise<boolean> {
  const payload = await response.clone().json().catch(() => null) as { legacyProof?: unknown } | null;
  return payload?.legacyProof === true;
}

/**
 * Notepads created before the PBKDF2 proof may still store base64url(SHA-256(password)). Only for a notepad the
 * server flags, this sends that legacy proof once, in a POST body (never a URL), with the PBKDF2 proof to replace it.
 */
async function upgradeLegacyProof(hashedUsername: string, password: string, passwordProof: string): Promise<Response> {
  return fetch(apiUrl(`/api/workspaces/${encodeURIComponent(hashedUsername)}/migrate-proof`), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ legacyProof: await sha256(password), newProof: passwordProof })
  });
}

export async function openWorkspace(username: string, password: string): Promise<OpenWorkspaceResult> {
  const hashedUsername = await hashUsername(username);

  if (!password.trim()) {
    throw new Error("Password is required.");
  }

  const passwordProof = await derivePasswordProof(password);
  const open = () => fetch(apiUrl(`/api/workspaces/${encodeURIComponent(hashedUsername)}`), {
    method: "GET",
    headers: { "Accept": "application/json", [WORKSPACE_TOKEN_HEADER]: passwordProof }
  });

  let response = await open();
  if (response.status === 401 && (await flagsLegacyProof(response))) {
    const upgraded = await upgradeLegacyProof(hashedUsername, password, passwordProof);
    if (upgraded.ok) {
      response = await open();
    } else if (upgraded.status !== 401) {
      response = upgraded;
    }
  }

  if (!response.ok) {
    const errorPayload = await response.json().catch(() => null) as { error?: string } | null;
    if (response.status === 401 || response.status === 404) {
      throw new Error("Invalid username or password.");
    }
    throw new Error(errorPayload?.error ?? "Failed to open notepad online.");
  }

  const data = await response.json() as GetWorkspaceResponse;

  const verifier = await decrypt(
    data.verifier.encryptedBlob,
    password,
    data.verifier.iv,
    data.verifier.salt
  );

  if (verifier !== WORKSPACE_VERIFIER) {
    throw new Error("Invalid username or password.");
  }

  const decryptedVault = await decrypt(
    data.vault.encryptedBlob,
    password,
    data.vault.iv,
    data.vault.salt
  );
  rememberVaultSalt(username, data.vault.salt);

  const notes = JSON.parse(decryptedVault) as WorkspaceNote[];
  if (!Array.isArray(notes)) {
    throw new Error("Notepad data is corrupted.");
  }

  const sortedNotes = notes.sort((first, second) => second.updatedAt - first.updatedAt);
  return {
    notes: sortedNotes,
    updatedAt: data.updatedAt
  };
}

export async function saveWorkspaceNotes(
  username: string,
  password: string,
  notes: WorkspaceNote[],
  lastKnownUpdatedAt?: number
): Promise<number> {
  const hashedUsername = await hashUsername(username);
  const vault = await encrypt(JSON.stringify(notes), password, { salt: vaultSaltFor(username) });
  rememberVaultSalt(username, vault.salt);
  const passwordProof = await derivePasswordProof(password);

  const payload = {
    passwordProof,
    vault,
    lastKnownUpdatedAt
  };

  const response = await fetch(apiUrl(`/api/workspaces/${encodeURIComponent(hashedUsername)}`), {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });

  if (!response.ok) {
    const errorPayload = await response.json().catch(() => null) as {
      error?: string;
      code?: string;
      updatedAt?: number;
      vault?: EncryptedPayload;
    } | null;
    if (response.status === 409 && errorPayload?.code === "SYNC_CONFLICT") {
      throw new WorkspaceConflictError(
        errorPayload.error ?? "Conflict detected.",
        errorPayload.updatedAt ?? 0,
        errorPayload.vault
      );
    }
    throw new Error(errorPayload?.error ?? "Failed to save notepad notes online.");
  }

  const resJson = await response.json() as { success: boolean; updatedAt: number };
  return resJson.updatedAt;
}

export async function sendWorkspaceHeartbeat(
  username: string,
  password: string,
  clientId: string
): Promise<number> {
  const hashedUsername = await hashUsername(username);
  const passwordProof = await derivePasswordProof(password);

  const response = await fetch(apiUrl(`/api/workspaces/${encodeURIComponent(hashedUsername)}/heartbeat`), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ passwordProof, clientId })
  });

  if (!response.ok) {
    const errorPayload = await response.json().catch(() => null) as { error?: string } | null;
    throw new Error(errorPayload?.error ?? "Heartbeat failed");
  }

  const resJson = await response.json() as { success: boolean; activeOtherUsers: number };
  return resJson.activeOtherUsers;
}

export async function deleteWorkspace(username: string, password: string): Promise<void> {
  const hashedUsername = await hashUsername(username);
  const passwordProof = await derivePasswordProof(password);

  const response = await fetch(apiUrl(`/api/workspaces/${encodeURIComponent(hashedUsername)}`), {
    method: "DELETE",
    headers: { [WORKSPACE_TOKEN_HEADER]: passwordProof }
  });

  if (!response.ok) {
    const errorPayload = await response.json().catch(() => null) as { error?: string } | null;
    throw new Error(errorPayload?.error ?? "Failed to delete notepad online.");
  }

  forgetVaultSalt(username);
}

// ──────────────────────────────────────────
// LOCAL STORAGE METHOD IMPLEMENTATIONS
// ──────────────────────────────────────────

export async function createWorkspaceLocal(username: string, password: string): Promise<void> {
  const normalized = normalizeUsername(username);
  if (!normalized) {
    throw new Error("Username is required.");
  }
  if (!password.trim()) {
    throw new Error("Password is required.");
  }

  const storage = requireStorage();
  if (storage.getItem(storageKey(normalized))) {
    throw new Error("A local notepad with this username already exists. Please sign in instead.");
  }

  const verifier = await encrypt(WORKSPACE_VERIFIER, password);
  const vault = await encrypt(JSON.stringify([]), password);
  rememberVaultSalt(normalized, vault.salt);

  const record: WorkspaceRecord = {
    username: normalized,
    verifier,
    vault
  };

  storage.setItem(storageKey(normalized), JSON.stringify(record));
}

export async function openWorkspaceLocal(username: string, password: string): Promise<WorkspaceNote[]> {
  const normalized = normalizeUsername(username);
  const storage = requireStorage();
  const record = parseRecord(storage.getItem(storageKey(normalized)));

  if (!record) {
    throw new Error("Local notepad not found. Create one first.");
  }

  const verifier = await decrypt(
    record.verifier.encryptedBlob,
    password,
    record.verifier.iv,
    record.verifier.salt
  );

  if (verifier !== WORKSPACE_VERIFIER) {
    throw new Error("Invalid username or password.");
  }

  const decryptedVault = await decrypt(
    record.vault.encryptedBlob,
    password,
    record.vault.iv,
    record.vault.salt
  );
  rememberVaultSalt(normalized, record.vault.salt);

  const notes = JSON.parse(decryptedVault) as WorkspaceNote[];
  if (!Array.isArray(notes)) {
    throw new Error("Notepad data is corrupted.");
  }

  return notes.sort((first, second) => second.updatedAt - first.updatedAt);
}

export async function saveWorkspaceNotesLocal(username: string, password: string, notes: WorkspaceNote[]): Promise<void> {
  const normalized = normalizeUsername(username);
  const storage = requireStorage();
  const record = parseRecord(storage.getItem(storageKey(normalized)));
  if (!record) {
    throw new Error("Local notepad not found.");
  }

  const vault = await encrypt(JSON.stringify(notes), password, { salt: vaultSaltFor(normalized) });
  rememberVaultSalt(normalized, vault.salt);
  const updatedRecord: WorkspaceRecord = {
    ...record,
    vault
  };

  storage.setItem(storageKey(normalized), JSON.stringify(updatedRecord));
}

export async function deleteWorkspaceLocal(username: string, password: string): Promise<void> {
  const normalized = normalizeUsername(username);
  const storage = requireStorage();
  const record = parseRecord(storage.getItem(storageKey(normalized)));
  if (!record) {
    throw new Error("Local notepad not found.");
  }

  const verifier = await decrypt(
    record.verifier.encryptedBlob,
    password,
    record.verifier.iv,
    record.verifier.salt
  );

  if (verifier !== WORKSPACE_VERIFIER) {
    throw new Error("Invalid password. Cannot delete notepad.");
  }

  storage.removeItem(storageKey(normalized));
  forgetVaultSalt(normalized);
}

export async function renameWorkspaceLocal(
  oldUsername: string,
  newUsername: string,
  password: string
): Promise<void> {
  const oldNormalized = normalizeUsername(oldUsername);
  const newNormalized = normalizeUsername(newUsername);

  if (!newNormalized) {
    throw new Error("New username is required.");
  }
  if (oldNormalized === newNormalized) return;

  const storage = requireStorage();
  const record = parseRecord(storage.getItem(storageKey(oldNormalized)));
  if (!record) {
    throw new Error("Local notepad not found.");
  }

  // Verify password before allowing rename
  const verifier = await decrypt(
    record.verifier.encryptedBlob,
    password,
    record.verifier.iv,
    record.verifier.salt
  );
  if (verifier !== WORKSPACE_VERIFIER) {
    throw new Error("Invalid password.");
  }

  // Block if new username already exists locally
  if (storage.getItem(storageKey(newNormalized))) {
    throw new Error("A local notepad with this username already exists.");
  }

  // Atomic rename: write new key, delete old key
  const updatedRecord: WorkspaceRecord = { ...record, username: newNormalized };
  storage.setItem(storageKey(newNormalized), JSON.stringify(updatedRecord));
  storage.removeItem(storageKey(oldNormalized));
  const previousSalt = vaultSaltFor(oldNormalized) ?? record.vault.salt;
  forgetVaultSalt(oldNormalized);
  rememberVaultSalt(newNormalized, previousSalt);
}

/**
 * Custom error thrown when a cloud sync fails because the username
 * is already taken by a different account (different password).
 * The UI catches this to show the rename prompt.
 */
export class UsernameConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsernameConflictError";
  }
}

export class WorkspaceConflictError extends Error {
  constructor(
    message: string,
    public updatedAt: number,
    public vault?: { encryptedBlob: string; iv: string; salt: string }
  ) {
    super(message);
    this.name = "WorkspaceConflictError";
  }
}

export async function syncLocalWorkspaceToCloud(username: string, password: string, notes: WorkspaceNote[]): Promise<void> {
  try {
    // 1. Try to create the workspace online (this checks if username is unique)
    await createWorkspace(username, password);
    // If creation succeeds, upload all existing local notes to the online database
    await saveWorkspaceNotes(username, password, notes);
  } catch (createError: unknown) {
    const errorMsg = createError instanceof Error ? createError.message : "";
    if (errorMsg.includes("already exists")) {
      // The workspace already exists online under this username.
      // Let's verify if the password matches the online workspace by opening it.
      try {
        const openRes = await openWorkspace(username, password);
        // If authentication succeeds, we can safely sync/overwrite the online notes.
        await saveWorkspaceNotes(username, password, notes, openRes.updatedAt);
      } catch {
        // If opening fails, it means the username belongs to someone else (wrong password).
        throw new UsernameConflictError("This username is already taken on the cloud. Choose a different username to upload your notes.");
      }
    } else {
      // Rethrow other errors (network issues, database errors, etc.)
      throw createError;
    }
  }
}

