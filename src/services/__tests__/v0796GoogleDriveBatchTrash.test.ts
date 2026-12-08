import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_EDIT_SETTINGS, type PhotoRecord } from "../../types/darkknight";
import { createBrowserBackend } from "../backend";
import {
  DRIVE_BATCH_API_URL,
  DRIVE_BATCH_CHUNK_SIZE,
  parseDriveBatchMultipartResponse,
  trashGoogleDriveFile,
  trashGoogleDriveFilesBatch,
} from "../googleDriveWebImport";
import {
  GOOGLE_DRIVE_WRITE_SCOPE,
  GOOGLE_PIPELINE_SCOPES,
  getValidGoogleAccessToken,
  resetGoogleWebAuthForTests,
  setGoogleAccessTokenInRam,
} from "../googleWebAuth";

function makeDriveIds(count: number, prefix = "drvFileId_"): string[] {
  return Array.from({ length: count }, (_, i) => `${prefix}${String(i).padStart(4, "0")}`);
}

/** Extracts ordered `{ itemIdx, method, path, body }` from a multipart/mixed batch request. */
function inspectBatchRequest(body: string, contentType: string) {
  const bMatch = contentType.match(/boundary\s*=\s*(?:"([^"]+)"|([^\s;]+))/i);
  const boundary = bMatch?.[1] ?? bMatch?.[2] ?? "";
  expect(boundary.length).toBeGreaterThan(0);

  const segments = body.split(`--${boundary}`);
  const parts: Array<{ itemIdx: number; method: string; path: string; body: string }> = [];
  for (let i = 1; i < segments.length; i++) {
    const seg = segments[i];
    if (seg.startsWith("--")) break;
    const clean = seg.replace(/^\r\n/, "");
    const outerSplitIdx = clean.indexOf("\r\n\r\n");
    expect(outerSplitIdx).toBeGreaterThan(-1);
    const outerHdrs = clean.slice(0, outerSplitIdx);
    const outerBody = clean.slice(outerSplitIdx + 4);
    const idMatch = outerHdrs.match(/Content-ID:\s*<item-(\d+)>/i);
    expect(idMatch).not.toBeNull();
    const itemIdx = Number(idMatch![1]);
    const innerSplitIdx = outerBody.indexOf("\r\n\r\n");
    expect(innerSplitIdx).toBeGreaterThan(-1);
    const innerHdrs = outerBody.slice(0, innerSplitIdx);
    const innerBody = outerBody.slice(innerSplitIdx + 4).trim();
    const reqLine = innerHdrs.split("\r\n")[0];
    const [method, path] = reqLine.split(" ");
    parts.push({ itemIdx, method, path, body: innerBody });
  }
  return { boundary, parts };
}

function buildMultipartBatchResponse(
  boundary: string,
  entries: Array<{ itemIdx: number; status: number; statusText?: string; json?: unknown }>
): Response {
  const chunks = entries.map((e) => {
    const bodyStr = e.json !== undefined ? JSON.stringify(e.json) : "{}";
    return (
      `--${boundary}\r\n` +
      `Content-Type: application/http\r\n` +
      `Content-ID: <response-item-${e.itemIdx}>\r\n\r\n` +
      `HTTP/1.1 ${e.status} ${e.statusText ?? (e.status === 200 ? "OK" : "Error")}\r\n` +
      `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
      `${bodyStr}\r\n`
    );
  });
  const payload = `${chunks.join("")}--${boundary}--\r\n`;
  return new Response(payload, {
    status: 200,
    headers: { "Content-Type": `multipart/mixed; boundary=${boundary}` },
  });
}

function makeDrivePhotoRecord(idx: number, overrides: Partial<PhotoRecord> = {}): PhotoRecord {
  const id = overrides.id ?? `photo-${idx}`;
  const driveId = `drvBulkId_${String(idx).padStart(4, "0")}`;
  return {
    id,
    filePath: `browser://${id}/IMG_${String(idx).padStart(4, "0")}.CR3`,
    fileName: `IMG_${String(idx).padStart(4, "0")}.CR3`,
    folderPath: "Google Drive",
    width: 6000,
    height: 4000,
    fileSize: 25_000_000,
    format: "cr3",
    capturedAt: "2026-10-01T10:00:00.000Z",
    importedAt: "2026-10-01T10:01:00.000Z",
    rating: 0,
    flag: "reject",
    colorLabel: "none",
    sourceUid: `gdrive:${driveId}`,
    exif: {
      cameraMake: "Canon",
      cameraModel: "EOS R50",
      lens: null,
      iso: 200,
      shutterSpeed: "1/500",
      aperture: 4,
      focalLength: 35,
    },
    edits: { ...DEFAULT_EDIT_SETTINGS },
    isVirtualCopy: false,
    parentPhotoId: null,
    copyName: null,
    ...overrides,
  };
}

describe("v0.79.6 Ultra-Fast Google Drive Bulk Trash", () => {
  beforeEach(() => {
    localStorage.clear();
    resetGoogleWebAuthForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetGoogleWebAuthForTests();
  });

  it("trashes 200 Drive files in EXACTLY 4 /batch/drive/v3 requests (chunks of 50, max 2 concurrent), PATCH-only, out-of-order Content-IDs, live progress", async () => {
    expect(DRIVE_BATCH_API_URL).toBe("https://www.googleapis.com/batch/drive/v3");
    expect(DRIVE_BATCH_CHUNK_SIZE).toBe(50);

    const ids = makeDriveIds(200);
    let inFlight = 0;
    let maxInFlight = 0;
    const batchChunkSizes: number[] = [];

    const fetchMock = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      expect(String(url)).toBe(DRIVE_BATCH_API_URL);
      expect(init?.method).toBe("POST");
      const headers = (init?.headers ?? {}) as Record<string, string>;
      expect(headers.Authorization).toBe("Bearer tok-200");
      const bodyStr = String(init?.body ?? "");
      // Safety invariant: NEVER HTTP DELETE
      expect(bodyStr).not.toMatch(/\bDELETE\b/i);

      const { parts } = inspectBatchRequest(bodyStr, headers["Content-Type"]);
      batchChunkSizes.push(parts.length);
      for (const p of parts) {
        expect(p.method).toBe("PATCH");
        expect(p.path).toContain("?supportsAllDrives=true&fields=id");
        expect(JSON.parse(p.body)).toEqual({ trashed: true });
      }

      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 15));
      inFlight -= 1;

      // Return parts in reversed (out-of-order) Content-ID sequence
      const reversedEntries = [...parts]
        .reverse()
        .map((p) => ({ itemIdx: p.itemIdx, status: 200, json: { id: `ok-${p.itemIdx}` } }));
      return buildMultipartBatchResponse("batch_resp_200", reversedEntries);
    });

    const progressEvents: Array<[number, number]> = [];
    const res = await trashGoogleDriveFilesBatch({
      driveFileIds: ids,
      accessToken: "tok-200",
      fetchImpl: fetchMock as unknown as typeof fetch,
      retryDelayBaseMs: 0,
      onProgress: (completed, total) => progressEvents.push([completed, total]),
    });

    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(batchChunkSizes).toEqual([50, 50, 50, 50]);
    expect(maxInFlight).toBeLessThanOrEqual(2);
    expect(maxInFlight).toBe(2);
    expect(res.usedBatchApi).toBe(true);
    expect(res.batchRequestsSent).toBe(4);
    expect(res.authExpired).toBe(false);
    expect(res.failed).toEqual([]);
    expect(res.succeeded.length).toBe(200);
    expect(new Set(res.succeeded)).toEqual(new Set(ids));

    expect(progressEvents.length).toBeGreaterThanOrEqual(4);
    expect(progressEvents[progressEvents.length - 1]).toEqual([200, 200]);
  });

  it("retries ONLY 429 & 403 userRateLimitExceeded sub-items while failing genuine 403 & 404 without retry", async () => {
    const ids = makeDriveIds(10, "drvRetry_");
    const retriedIds: string[] = [];

    const fetchMock = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = String(url);
      if (urlStr === DRIVE_BATCH_API_URL) {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        const { parts } = inspectBatchRequest(String(init?.body ?? ""), headers["Content-Type"]);
        const entries = parts.map((p) => {
          if (p.itemIdx === 2) {
            return { itemIdx: 2, status: 429, statusText: "Too Many Requests", json: { error: { code: 429 } } };
          }
          if (p.itemIdx === 4) {
            return {
              itemIdx: 4,
              status: 403,
              statusText: "Forbidden",
              json: { error: { code: 403, errors: [{ reason: "userRateLimitExceeded" }] } },
            };
          }
          if (p.itemIdx === 6) {
            return {
              itemIdx: 6,
              status: 403,
              statusText: "Forbidden",
              json: { error: { code: 403, errors: [{ reason: "insufficientFilePermissions" }] } },
            };
          }
          if (p.itemIdx === 8) {
            return {
              itemIdx: 8,
              status: 404,
              statusText: "Not Found",
              json: { error: { code: 404, message: "File not found" } },
            };
          }
          return { itemIdx: p.itemIdx, status: 200, json: { id: ids[p.itemIdx] } };
        });
        return buildMultipartBatchResponse("batch_partial_mix", entries);
      }

      // Individual PATCH retries
      expect(init?.method).toBe("PATCH");
      const match = urlStr.match(/\/files\/([^?]+)/);
      const id = decodeURIComponent(match![1]);
      retriedIds.push(id);
      return new Response(JSON.stringify({ id }), { status: 200 });
    });

    const res = await trashGoogleDriveFilesBatch({
      driveFileIds: ids,
      accessToken: "tok-retry",
      fetchImpl: fetchMock as unknown as typeof fetch,
      retryDelayBaseMs: 0,
    });

    // ONLY items 2 (429) and 4 (403 userRateLimitExceeded) were retried!
    expect(new Set(retriedIds)).toEqual(new Set([ids[2], ids[4]]));
    expect(res.succeeded.length).toBe(8);
    expect(res.failed.length).toBe(2);

    const permFail = res.failed.find((f) => f.driveFileId === ids[6]);
    const notFoundFail = res.failed.find((f) => f.driveFileId === ids[8]);
    expect(permFail?.error).toContain("HTTP 403: Google Drive Trash permission needed");
    expect(notFoundFail?.error).toContain("HTTP 404");

    // Also verify single trashGoogleDriveFile retries 403 userRateLimitExceeded with Retry-After
    let singleCalls = 0;
    const singleFetch = vi.fn(async () => {
      singleCalls += 1;
      if (singleCalls === 1) {
        return new Response(
          JSON.stringify({ error: { errors: [{ reason: "userRateLimitExceeded" }] } }),
          { status: 403, headers: { "Retry-After": "0" } }
        );
      }
      return new Response(JSON.stringify({ id: "drvSingle_0001" }), { status: 200 });
    });
    await trashGoogleDriveFile("drvSingle_0001", "tok-s", singleFetch as unknown as typeof fetch, 0);
    expect(singleCalls).toBe(2);
  });

  it("transparently falls back to Adaptive HTTP/2 Concurrent Pool (<= 12) when outer /batch/drive/v3 throws CORS/network error", async () => {
    const ids = makeDriveIds(30, "drvFallback_");
    let batchCalls = 0;
    let inFlightPatch = 0;
    let maxInFlightPatch = 0;

    const fetchMock = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = String(url);
      if (urlStr === DRIVE_BATCH_API_URL) {
        batchCalls += 1;
        throw new TypeError("Failed to fetch (CORS blocked)");
      }
      expect(init?.method).toBe("PATCH");
      expect(urlStr).toContain("?supportsAllDrives=true&fields=id");
      inFlightPatch += 1;
      maxInFlightPatch = Math.max(maxInFlightPatch, inFlightPatch);
      await new Promise((r) => setTimeout(r, 8));
      inFlightPatch -= 1;
      return new Response(JSON.stringify({ id: "ok" }), { status: 200 });
    });

    const progress: Array<[number, number]> = [];
    const res = await trashGoogleDriveFilesBatch({
      driveFileIds: ids,
      accessToken: "tok-fb",
      fetchImpl: fetchMock as unknown as typeof fetch,
      chunkSize: 10,
      fallbackConcurrency: 12,
      retryDelayBaseMs: 0,
      onProgress: (c, t) => progress.push([c, t]),
    });

    // Should stop sending batch requests once batchUnsupported triggers (<= batchConcurrency of 2)
    expect(batchCalls).toBeLessThanOrEqual(2);
    expect(maxInFlightPatch).toBeLessThanOrEqual(12);
    expect(maxInFlightPatch).toBeGreaterThan(1);
    expect(res.usedBatchApi).toBe(false);
    expect(res.failed).toEqual([]);
    expect(res.succeeded.length).toBe(30);
    expect(progress[progress.length - 1]).toEqual([30, 30]);
  });

  it("halts remaining chunks immediately on outer or inner 401 Unauthorized and invalidates RAM token", async () => {
    // 1. Outer 401 on chunk 0 halts chunks 1..3 (with batchConcurrency=1 so deterministic)
    const ids = makeDriveIds(150, "drvAuthOut_");
    let outerBatchCalls = 0;
    const outer401Fetch = vi.fn(async (url: RequestInfo | URL) => {
      expect(String(url)).toBe(DRIVE_BATCH_API_URL);
      outerBatchCalls += 1;
      return new Response(JSON.stringify({ error: { code: 401 } }), { status: 401 });
    });

    const outerRes = await trashGoogleDriveFilesBatch({
      driveFileIds: ids,
      accessToken: "tok-expired",
      fetchImpl: outer401Fetch as unknown as typeof fetch,
      batchConcurrency: 1,
      retryDelayBaseMs: 0,
    });

    expect(outerBatchCalls).toBe(1);
    expect(outerRes.authExpired).toBe(true);
    expect(outerRes.succeeded).toEqual([]);
    expect(outerRes.failed.length).toBe(150);

    // 2. Inner 401 via browserBackend.trashPhotos invalidates RAM Google token and halts remaining chunks
    setGoogleAccessTokenInRam("tok-inner-401", 3600, [
      ...GOOGLE_PIPELINE_SCOPES,
      GOOGLE_DRIVE_WRITE_SCOPE,
    ]);
    expect(getValidGoogleAccessToken()).toBe("tok-inner-401");

    const records = Array.from({ length: 120 }, (_, i) => makeDrivePhotoRecord(i));
    localStorage.setItem("darkknight_catalog_v1", JSON.stringify(records));
    const backend = createBrowserBackend({ autoSeed: false });

    let innerBatchCalls = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      expect(String(url)).toBe(DRIVE_BATCH_API_URL);
      innerBatchCalls += 1;
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const { parts } = inspectBatchRequest(String(init?.body ?? ""), headers["Content-Type"]);
      // First 5 items succeed, item 5 returns 401
      const entries = parts.map((p) =>
        p.itemIdx < 5
          ? { itemIdx: p.itemIdx, status: 200, json: { id: `ok-${p.itemIdx}` } }
          : { itemIdx: p.itemIdx, status: 401, statusText: "Unauthorized", json: { error: { code: 401 } } }
      );
      return buildMultipartBatchResponse("batch_inner_401", entries);
    }) as unknown as typeof fetch;

    try {
      const result = await backend.trashPhotos!(records.map((r) => r.id));
      // At most 2 chunks could have been launched concurrently; chunk 3 was halted!
      expect(innerBatchCalls).toBeLessThanOrEqual(2);
      expect(getValidGoogleAccessToken()).toBeNull();
      expect(result.failed.length).toBeGreaterThan(0);
      expect(result.trashedIds.length).toBeGreaterThan(0);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("uses direct parallel PATCH calls for small sets (<= 4 files) without multipart batch overhead", async () => {
    const ids = makeDriveIds(3, "drvSmall_");
    let inFlight = 0;
    let maxInFlight = 0;

    const fetchMock = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = String(url);
      expect(urlStr).not.toBe(DRIVE_BATCH_API_URL);
      expect(urlStr).toContain("?supportsAllDrives=true&fields=id");
      expect(init?.method).toBe("PATCH");
      expect(JSON.parse(String(init?.body))).toEqual({ trashed: true });
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 15));
      inFlight -= 1;
      return new Response(JSON.stringify({ id: "ok" }), { status: 200 });
    });

    const res = await trashGoogleDriveFilesBatch({
      driveFileIds: ids,
      accessToken: "tok-small",
      fetchImpl: fetchMock as unknown as typeof fetch,
      retryDelayBaseMs: 0,
    });

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(maxInFlight).toBe(3); // All 3 in flight in 1 RTT
    expect(res.usedBatchApi).toBe(false);
    expect(res.batchRequestsSent).toBe(0);
    expect(res.succeeded).toEqual(ids);
    expect(res.failed).toEqual([]);
  });

  it("parses quoted boundaries, case-insensitive Content-IDs, and positional fallbacks in parseDriveBatchMultipartResponse", () => {
    const chunkIds = ["drvParse_0001", "drvParse_0002", "drvParse_0003"];
    const payload =
      `--batch_q1\r\n` +
      `Content-Type: application/http\r\n` +
      `content-id: <response-item-2>\r\n\r\n` +
      `HTTP/2 200\r\n\r\n{"id":"drvParse_0003"}\r\n` +
      `--batch_q1\r\n` +
      `Content-Type: application/http\r\n\r\n` + // No Content-ID -> positional index 1
      `HTTP/1.1 503 Service Unavailable\r\n\r\n{"error":"backend"}\r\n` +
      `--batch_q1\r\n` +
      `Content-Type: application/http\r\n` +
      `Content-ID: <response-item-0>\r\n\r\n` +
      `HTTP/1.1 200 OK\r\n\r\n{"id":"drvParse_0001"}\r\n` +
      `--batch_q1--\r\n`;

    const parsed = parseDriveBatchMultipartResponse(
      payload,
      'multipart/mixed; boundary="batch_q1"',
      chunkIds
    );
    expect(parsed.parsedCount).toBe(3);
    expect(parsed.succeeded).toEqual(["drvParse_0003", "drvParse_0001"]);
    expect(parsed.retryIds).toEqual(["drvParse_0002"]);
    expect(parsed.failed).toEqual([]);
    expect(parsed.authExpired).toBe(false);
  });

  it("full browserBackend.trashPhotos integration: 120 Drive photos + virtual copy sibling guard + shared sourceUid deduplication + O(N) removal", async () => {
    setGoogleAccessTokenInRam("tok-integration", 3600, [
      ...GOOGLE_PIPELINE_SCOPES,
      GOOGLE_DRIVE_WRITE_SCOPE,
    ]);

    // 120 base Drive photos (each 25 MB)
    const records: PhotoRecord[] = Array.from({ length: 120 }, (_, i) => makeDrivePhotoRecord(i));

    // Photo #0 has an UNBATCHED virtual copy -> MUST block trashing photo #0!
    const unbatchedCopy: PhotoRecord = {
      ...records[0],
      id: "vc-unbatched-0",
      isVirtualCopy: true,
      parentPhotoId: records[0].id,
      copyName: "Copy 1",
    };

    // Photo #1 has a BATCHED virtual copy sharing the SAME sourceUid -> Drive file trashed ONCE,
    // freedBytes counted ONCE, BOTH local catalog records removed!
    const batchedCopy: PhotoRecord = {
      ...records[1],
      id: "vc-batched-1",
      isVirtualCopy: true,
      parentPhotoId: records[1].id,
      copyName: "Copy 1",
    };

    // Keep 5 unrelated photos untouched in catalog
    const keptPhotos = Array.from({ length: 5 }, (_, i) =>
      makeDrivePhotoRecord(500 + i, { flag: "pick" })
    );

    localStorage.setItem(
      "darkknight_catalog_v1",
      JSON.stringify([...records, unbatchedCopy, batchedCopy, ...keptPhotos])
    );

    const backend = createBrowserBackend({ autoSeed: false });

    const trashedDriveIdsOnServer: string[] = [];
    let batchRequests = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      expect(String(url)).toBe(DRIVE_BATCH_API_URL);
      batchRequests += 1;
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const { parts } = inspectBatchRequest(String(init?.body ?? ""), headers["Content-Type"]);
      for (const p of parts) {
        const m = p.path.match(/\/files\/([^?]+)/);
        trashedDriveIdsOnServer.push(decodeURIComponent(m![1]));
      }
      const entries = parts.map((p) => ({
        itemIdx: p.itemIdx,
        status: 200,
        json: { id: `ok-${p.itemIdx}` },
      }));
      return buildMultipartBatchResponse("batch_integ", entries);
    }) as unknown as typeof fetch;

    try {
      const targetIds = [...records.map((r) => r.id), batchedCopy.id];
      const progressLog: Array<[number, number]> = [];
      const res = await backend.trashPhotos!(targetIds, {
        onProgress: (completed, total) => progressLog.push([completed, total]),
      });

      // Photo #0 blocked by unbatchedCopy; remaining 119 unique Drive IDs trashed across 3 batch requests (50+50+19)
      expect(batchRequests).toBe(3);
      expect(trashedDriveIdsOnServer.length).toBe(119);
      expect(new Set(trashedDriveIdsOnServer).size).toBe(119);
      expect(trashedDriveIdsOnServer).not.toContain("drvBulkId_0000");

      // 119 unique Drive files -> 120 local records removed (including batchedCopy for photo #1)
      expect(res.trashedIds.length).toBe(120);
      expect(res.trashedIds).toContain(records[1].id);
      expect(res.trashedIds).toContain(batchedCopy.id);
      expect(res.trashedIds).not.toContain(records[0].id);

      // Only photo #0 failed due to active unbatched virtual copy
      expect(res.failed.length).toBe(1);
      expect(res.failed[0].photoId).toBe(records[0].id);
      expect(res.failed[0].error).toMatch(/active virtual copies/i);

      // freedBytes counted ONCE per unique Drive file (119 * 25 MB, NOT 120 * 25 MB!)
      expect(res.freedBytes).toBe(119 * 25_000_000);

      // Live progress reported up to (119, 119)
      expect(progressLog.length).toBeGreaterThanOrEqual(3);
      expect(progressLog[progressLog.length - 1]).toEqual([119, 119]);

      // Remaining catalog has EXACTLY photo #0, unbatchedCopy, and the 5 kept photos = 7 photos
      const remaining = await backend.listPhotos();
      expect(remaining.length).toBe(7);
      const remainingIds = new Set(remaining.map((p) => p.id));
      expect(remainingIds.has(records[0].id)).toBe(true);
      expect(remainingIds.has(unbatchedCopy.id)).toBe(true);
      for (const kp of keptPhotos) {
        expect(remainingIds.has(kp.id)).toBe(true);
      }
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
