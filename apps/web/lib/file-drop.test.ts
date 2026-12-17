import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildCreateBody, createDropSession, newUploadState, uploadDrop } from "./file-drop";

type Outcome = { status: number; body: unknown } | "network-error";

/** Enough of XMLHttpRequest for putChunk: answers each PUT with the next outcome queued for its URL. */
class FakeXhr {
  static puts: string[] = [];
  static outcomes = new Map<string, Outcome[]>();

  upload: { onprogress: ((event: { loaded: number }) => void) | null } = { onprogress: null };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  status = 0;
  responseText = "";
  private url = "";

  open(_method: string, url: string): void {
    this.url = url;
  }

  setRequestHeader(): void {}

  abort(): void {
    this.onabort?.();
  }

  send(): void {
    FakeXhr.puts.push(this.url);
    const outcome = FakeXhr.outcomes.get(this.url)?.shift() ?? { status: 200, body: {} };
    setTimeout(() => {
      if (outcome === "network-error") return this.onerror?.();
      this.status = outcome.status;
      this.responseText = JSON.stringify(outcome.body);
      this.onload?.();
    }, 0);
  }
}

beforeEach(() => {
  FakeXhr.puts = [];
  FakeXhr.outcomes = new Map();
  vi.stubGlobal("window", globalThis);
  vi.stubGlobal("XMLHttpRequest", FakeXhr);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/drops") return Response.json({ id: "drop123", uploadToken: "upload-token" }, { status: 201 });
      if (url === "/api/drops/drop123/complete") return Response.json({ id: "drop123", totalBytes: 0, chunkCount: 2 });
      return Response.json({ error: "Unexpected request.", code: "UNEXPECTED" }, { status: 500 });
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("uploadDrop", () => {
  it("counts a chunk the server already stored (409 CHUNK_ALREADY_STORED) as uploaded", async () => {
    // The first PUT of chunk 1 lands on the server, but its answer is lost; the retry is told it's stored.
    FakeXhr.outcomes.set("/api/drops/drop123/chunks/1", [
      "network-error",
      { status: 409, body: { error: "This chunk is already uploaded.", code: "CHUNK_ALREADY_STORED" } },
    ]);
    const files = [new File([new Uint8Array(1_048_576 + 1_000)], "report.bin")];
    const session = await createDropSession();
    const state = newUploadState(await buildCreateBody(session, files, { maxDownloads: 1, expiresAt: Math.floor(Date.now() / 1000) + 3600 }));

    await expect(uploadDrop(session, files, state)).resolves.toEqual({ id: "drop123" });

    expect(FakeXhr.puts.filter((url) => url.endsWith("/chunks/1"))).toHaveLength(2);
    expect([...state.uploaded].sort()).toEqual([0, 1]);
    expect(state.completed).toBe(true);
    expect(vi.mocked(fetch).mock.calls.map(([url]) => String(url))).toEqual(["/api/drops", "/api/drops/drop123/complete"]);
  });

  it("still fails on other 409s from a chunk PUT", async () => {
    FakeXhr.outcomes.set("/api/drops/drop123/chunks/0", [{ status: 409, body: { error: "This drop is already sealed.", code: "DROP_ALREADY_COMPLETE" } }]);
    const files = [new File([new Uint8Array(10)], "note.txt")];
    const session = await createDropSession();
    const state = newUploadState(await buildCreateBody(session, files, { maxDownloads: 1, expiresAt: Math.floor(Date.now() / 1000) + 3600 }));

    await expect(uploadDrop(session, files, state)).rejects.toMatchObject({ code: "server", status: 409 });
    expect(state.uploaded.size).toBe(0);
  });
});
