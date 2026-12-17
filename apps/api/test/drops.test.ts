import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Api, jsonInit, randomBase64Url, sha256Base64Url, startApi } from "./helpers";

type Drop = { id: string; uploadToken: string; authToken: string };

async function createDrop(api: Api, totalBytes: number, chunkCount: number): Promise<Drop> {
  const authToken = randomBase64Url();
  const response = await api.call(
    "/api/drops",
    jsonInit({
      manifest: { encryptedBlob: randomBase64Url(64), iv: randomBase64Url(12) },
      salt: randomBase64Url(16),
      authHash: sha256Base64Url(authToken),
      totalBytes,
      chunkCount,
      maxDownloads: 1,
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    }),
  );
  expect(response.status).toBe(201);
  const { id, uploadToken } = (await response.json()) as { id: string; uploadToken: string };
  return { id, uploadToken, authToken };
}

function putChunk(api: Api, drop: Drop, idx: number, bytes: Uint8Array): Promise<Response> {
  return api.call(`/api/drops/${drop.id}/chunks/${idx}`, {
    method: "PUT",
    headers: { "X-Upload-Token": drop.uploadToken, "Content-Type": "application/octet-stream" },
    body: bytes,
  });
}

/** R2 writes (Class A) counted today, and the stored-bytes total the storage cap is checked on. */
async function budget(api: Api): Promise<{ classA: number; storedBytes: number }> {
  const db = await api.db();
  const ops = await db.prepare("SELECT class_a FROM r2_ops_daily WHERE day = ?").bind(new Date().toISOString().slice(0, 10)).first<{ class_a: number }>();
  const storage = await db.prepare("SELECT bytes FROM drop_storage WHERE id = 1").first<{ bytes: number }>();
  return { classA: ops?.class_a ?? 0, storedBytes: storage?.bytes ?? 0 };
}

async function storedObject(api: Api, drop: Drop, idx: number): Promise<Uint8Array | null> {
  const object = await (await api.bucket()).get(`drops/${drop.id}/${idx}`);
  return object ? new Uint8Array(await object.arrayBuffer()) : null;
}

describe("file-drop chunk uploads against the R2 budget", () => {
  let api: Api;

  beforeAll(async () => {
    // A 1 MB storage cap, so the storage check can be reached with small chunks.
    api = await startApi({ vars: { DROP_STORAGE_LIMIT_GB: 0.001 } });
  });

  afterAll(async () => {
    await api?.close();
  });

  it("doesn't count refused PUTs against the daily write cap", async () => {
    const drop = await createDrop(api, 1_000, 2);
    expect((await putChunk(api, drop, 0, randomBytes(600))).status).toBe(200);
    const afterFirst = await budget(api);

    // Over the declared totalBytes.
    const tooLarge = await putChunk(api, drop, 1, randomBytes(600));
    expect(tooLarge.status).toBe(413);
    expect(await tooLarge.json()).toMatchObject({ code: "DROP_TOO_LARGE" });
    expect(await budget(api)).toEqual(afterFirst);

    // Over the storage cap.
    const first = await createDrop(api, 600_000, 1);
    const second = await createDrop(api, 600_000, 1);
    expect((await putChunk(api, first, 0, randomBytes(600_000))).status).toBe(200);
    const beforeFull = await budget(api);
    const full = await putChunk(api, second, 0, randomBytes(600_000));
    expect(full.status).toBe(503);
    expect(await full.json()).toMatchObject({ code: "DROP_CAPACITY" });
    expect(await budget(api)).toEqual(beforeFull);
    expect(await storedObject(api, second, 0)).toBeNull();

    // After the drop is sealed.
    expect((await putChunk(api, drop, 1, randomBytes(400))).status).toBe(200);
    expect((await api.call(`/api/drops/${drop.id}/complete`, { method: "POST", headers: { "X-Upload-Token": drop.uploadToken } })).status).toBe(200);
    const sealed = await budget(api);
    const late = await putChunk(api, drop, 1, randomBytes(400));
    expect(late.status).toBe(409);
    expect(await late.json()).toMatchObject({ code: "DROP_ALREADY_COMPLETE" });
    expect(await budget(api)).toEqual(sealed);
  });

  it("refuses a re-PUT of a stored chunk with 409 and spends nothing on it", async () => {
    const drop = await createDrop(api, 2_000, 2);
    const original = randomBytes(500);
    expect((await putChunk(api, drop, 0, original)).status).toBe(200);
    const before = await budget(api);

    for (let attempt = 0; attempt < 5; attempt++) {
      const again = await putChunk(api, drop, 0, randomBytes(500));
      expect(again.status).toBe(409);
      expect(await again.json()).toMatchObject({ code: "CHUNK_ALREADY_STORED" });
    }
    expect(await budget(api)).toEqual(before);
    expect(await storedObject(api, drop, 0)).toEqual(new Uint8Array(original));
  });
});

describe("file-drop chunk uploads at the daily write cap", () => {
  let api: Api;

  beforeAll(async () => {
    api = await startApi({ vars: { R2_CLASS_A_DAILY_LIMIT: 3 } });
  });

  afterAll(async () => {
    await api?.close();
  });

  it("releases a chunk the cap refuses, so nothing is counted that wasn't stored", async () => {
    // Each create checks for chunkCount + 1 writes of headroom; the chunks then use it up.
    const first = await createDrop(api, 200, 2);
    const second = await createDrop(api, 200, 2);
    expect((await putChunk(api, first, 0, randomBytes(100))).status).toBe(200);
    expect((await putChunk(api, first, 1, randomBytes(100))).status).toBe(200);
    expect((await putChunk(api, second, 0, randomBytes(100))).status).toBe(200);
    expect(await budget(api)).toEqual({ classA: 3, storedBytes: 300 });

    const refused = await putChunk(api, second, 1, randomBytes(100));
    expect(refused.status).toBe(503);
    expect(await refused.json()).toMatchObject({ code: "DROP_CAPACITY" });
    expect(await budget(api)).toEqual({ classA: 3, storedBytes: 300 });
    const db = await api.db();
    expect(await db.prepare("SELECT 1 FROM drop_chunks WHERE drop_id = ? AND idx = 1").bind(second.id).first()).toBeNull();
    expect(await storedObject(api, second, 1)).toBeNull();
  });
});

describe("file-drop end to end", () => {
  let api: Api;

  beforeAll(async () => {
    api = await startApi();
  });

  afterAll(async () => {
    await api?.close();
  });

  it("uploads a multi-chunk drop, seals it, downloads it and deletes it after the last download", async () => {
    // A 2.5 MB file as the web client sends it: 1 MiB plaintext chunks plus 28 bytes each.
    const chunks = [randomBytes(1_048_576 + 28), randomBytes(1_048_576 + 28), randomBytes(524_288 + 28)];
    const totalBytes = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
    const drop = await createDrop(api, totalBytes, chunks.length);

    const uploads = await Promise.all(chunks.map((chunk, idx) => putChunk(api, drop, idx, chunk)));
    for (const [idx, response] of uploads.entries()) {
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ idx, size: chunks[idx].byteLength });
    }
    // A retry of a chunk that already landed is answered 409, and the upload can still finish.
    expect((await putChunk(api, drop, 1, chunks[1])).status).toBe(409);

    const complete = await api.call(`/api/drops/${drop.id}/complete`, { method: "POST", headers: { "X-Upload-Token": drop.uploadToken } });
    expect(complete.status).toBe(200);
    expect(await complete.json()).toEqual({ id: drop.id, totalBytes, chunkCount: chunks.length });

    const auth = { "X-Auth-Token": drop.authToken };
    const meta = await api.call(`/api/drops/${drop.id}/meta`);
    expect(meta.status).toBe(200);
    expect(await meta.json()).toMatchObject({ chunkCount: chunks.length, totalBytes, downloadsRemaining: 1 });
    expect((await api.call(`/api/drops/${drop.id}/manifest`, { headers: auth })).status).toBe(200);

    const start = await api.call(`/api/drops/${drop.id}/start`, { method: "POST", headers: auth });
    expect(start.status).toBe(201);
    const { downloadToken } = (await start.json()) as { downloadToken: string };
    for (const [idx, chunk] of chunks.entries()) {
      const response = await api.call(`/api/drops/${drop.id}/chunks/${idx}`, { headers: { ...auth, "X-Download-Token": downloadToken } });
      expect(response.status).toBe(200);
      expect(sha256Base64Url(new Uint8Array(await response.arrayBuffer()))).toBe(sha256Base64Url(chunk));
    }

    const finished = await api.call(`/api/drops/${drop.id}/consume`, { method: "POST", headers: { "X-Download-Token": downloadToken } });
    expect(finished.status).toBe(200);
    expect(await finished.json()).toEqual({ downloadsRemaining: 0, deleted: true });
    expect((await api.call(`/api/drops/${drop.id}/meta`)).status).toBe(404);
    expect(await storedObject(api, drop, 0)).toBeNull();
  });
});
