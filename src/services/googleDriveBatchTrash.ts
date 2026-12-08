/**
 * Ultra-fast Google Drive Trash engine (`PATCH { trashed: true }` ONLY — NEVER HTTP DELETE).
 *
 * Strategy:
 * - 1–4 files: parallel individual `PATCH /drive/v3/files/{id}?supportsAllDrives=true&fields=id`
 *   (1 RTT, zero multipart overhead).
 * - 5+ files: Google Drive Batch API (`POST https://www.googleapis.com/batch/drive/v3`,
 *   RFC `multipart/mixed`, chunks of 50, max 2 concurrent batches).
 * - Transparent Fallback: if `/batch/drive/v3` is blocked/fails/unparseable (non-401),
 *   automatically falls back to an Adaptive HTTP/2 Concurrent Pool (12 → 4 if throttled).
 * - Automatic Retry: throttled sub-items (`429`, `5xx`, `403 userRateLimitExceeded/rateLimitExceeded/backendError`)
 *   are retried in a throttled concurrent pool (6 → 3) with jittered exponential backoff.
 */

const DRIVE_API_BASE = "https://www.googleapis.com/drive/v3";
const DRIVE_FILE_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;
const RETRYABLE_403_RE = /userRateLimitExceeded|rateLimitExceeded|backendError/i;

export const DRIVE_BATCH_API_URL = "https://www.googleapis.com/batch/drive/v3";
export const DRIVE_BATCH_CHUNK_SIZE = 50;

export interface DriveBatchTrashFailure {
  driveFileId: string;
  error: string;
  status?: number;
}

export interface ParsedDriveBatchResponse {
  parsedCount: number;
  succeeded: string[];
  retryIds: string[];
  failed: DriveBatchTrashFailure[];
  authExpired: boolean;
}

export interface TrashDriveBatchOptions {
  driveFileIds: readonly string[];
  accessToken: string;
  fetchImpl?: typeof fetch;
  chunkSize?: number;
  batchConcurrency?: number;
  fallbackConcurrency?: number;
  retryDelayBaseMs?: number;
  onProgress?: (completed: number, total: number) => void;
}

export interface TrashDriveBatchResult {
  succeeded: string[];
  failed: DriveBatchTrashFailure[];
  authExpired: boolean;
  usedBatchApi: boolean;
  batchRequestsSent: number;
}

function isDriveRetryable403Body(bodyText: string): boolean {
  if (!bodyText) return false;
  if (RETRYABLE_403_RE.test(bodyText)) return true;
  try {
    const parsed = JSON.parse(bodyText) as {
      error?: {
        status?: string;
        message?: string;
        errors?: Array<{ reason?: string; message?: string }>;
      };
    };
    const err = parsed?.error;
    if (!err) return false;
    if (typeof err.status === "string" && RETRYABLE_403_RE.test(err.status)) return true;
    if (typeof err.message === "string" && RETRYABLE_403_RE.test(err.message)) return true;
    if (Array.isArray(err.errors)) {
      return err.errors.some(
        (e) =>
          (typeof e?.reason === "string" && RETRYABLE_403_RE.test(e.reason)) ||
          (typeof e?.message === "string" && RETRYABLE_403_RE.test(e.message))
      );
    }
  } catch {
    // Non-JSON response body already checked via regex above
  }
  return false;
}

function computeRetryDelayMs(
  attempt: number,
  baseMs: number,
  retryAfterHeader?: string | null
): number {
  if (retryAfterHeader && /^\s*\d+(?:\.\d+)?\s*$/.test(retryAfterHeader)) {
    const secs = Number(retryAfterHeader.trim());
    if (Number.isFinite(secs) && secs >= 0) {
      return Math.min(15_000, Math.round(secs * 1000));
    }
  }
  if (baseMs <= 0) return 0;
  const exp = baseMs * Math.pow(2, Math.max(0, attempt));
  const jitter = 0.75 + Math.random() * 0.5;
  return Math.round(exp * jitter);
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((r) => setTimeout(r, ms));
}

function readHeaderSafe(resp: Response, name: string): string | null {
  try {
    if (resp.headers && typeof resp.headers.get === "function") {
      return resp.headers.get(name);
    }
  } catch {
    // ignore malformed mock headers
  }
  return null;
}

async function readTextSafe(resp: Response): Promise<string> {
  try {
    if (typeof resp.text === "function") {
      return await resp.text();
    }
  } catch {
    // ignore unreadable mock body
  }
  return "";
}

interface SingleTrashInternalResult {
  ok: boolean;
  wasThrottled: boolean;
  authExpired: boolean;
  status?: number;
  error?: string;
}

async function trashSingleDriveFileInternal(
  driveFileId: string,
  accessToken: string,
  fetchImpl: typeof fetch,
  retryDelayBaseMs: number
): Promise<SingleTrashInternalResult> {
  const token = accessToken.trim();
  if (!token) {
    return {
      ok: false,
      wasThrottled: false,
      authExpired: true,
      status: 401,
      error: "Google Drive sign-in is required to move files to Drive Trash.",
    };
  }
  const cleanId = driveFileId.trim();
  if (!DRIVE_FILE_ID_RE.test(cleanId)) {
    return {
      ok: false,
      wasThrottled: false,
      authExpired: false,
      error: "Invalid Google Drive file ID.",
    };
  }

  const url = `${DRIVE_API_BASE}/files/${encodeURIComponent(cleanId)}?supportsAllDrives=true&fields=id`;
  let wasThrottled = false;

  for (let attempt = 0; attempt < 3; attempt++) {
    const resp = await fetchImpl(url, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ trashed: true }),
    });
    if (resp.ok) {
      return { ok: true, wasThrottled, authExpired: false, status: resp.status };
    }
    if (resp.status === 401) {
      return {
        ok: false,
        wasThrottled,
        authExpired: true,
        status: 401,
        error: "HTTP 401: Google session expired — sign in again to move files to Drive Trash.",
      };
    }
    if (resp.status === 403) {
      const bodyText = await readTextSafe(resp);
      if (isDriveRetryable403Body(bodyText)) {
        wasThrottled = true;
        if (attempt < 2) {
          const delay = computeRetryDelayMs(
            attempt,
            retryDelayBaseMs,
            readHeaderSafe(resp, "retry-after")
          );
          await sleep(delay);
          continue;
        }
        return {
          ok: false,
          wasThrottled: true,
          authExpired: false,
          status: 403,
          error: "Google Drive Trash rate-limited (HTTP 403).",
        };
      }
      return {
        ok: false,
        wasThrottled,
        authExpired: false,
        status: 403,
        error:
          "HTTP 403: Google Drive Trash permission needed (or file is read-only/shared by someone else).",
      };
    }
    if (resp.status === 404) {
      return {
        ok: false,
        wasThrottled,
        authExpired: false,
        status: 404,
        error: "HTTP 404: File no longer exists on Google Drive.",
      };
    }
    if (resp.status === 429 || resp.status >= 500) {
      wasThrottled = true;
      if (attempt < 2) {
        const delay = computeRetryDelayMs(
          attempt,
          retryDelayBaseMs,
          readHeaderSafe(resp, "retry-after")
        );
        await sleep(delay);
        continue;
      }
    }
    return {
      ok: false,
      wasThrottled,
      authExpired: false,
      status: resp.status,
      error: `Google Drive Trash failed (HTTP ${resp.status}).`,
    };
  }

  return {
    ok: false,
    wasThrottled,
    authExpired: false,
    error: "Google Drive Trash failed.",
  };
}

/**
 * Moves a Google Drive file to 30-day recoverable Google Drive Trash (`PATCH { trashed: true }`).
 * NEVER sends HTTP DELETE (permanent delete). Retries transient 429/5xx and retryable 403
 * (`userRateLimitExceeded` / `rateLimitExceeded` / `backendError`) with jittered exponential backoff.
 */
export async function trashGoogleDriveFile(
  driveFileId: string,
  accessToken: string,
  fetchImpl?: typeof fetch,
  retryDelayBaseMs = 350
): Promise<void> {
  const token = accessToken.trim();
  if (!token) throw new Error("Google Drive sign-in is required to move files to Drive Trash.");
  const cleanId = driveFileId.trim();
  if (!DRIVE_FILE_ID_RE.test(cleanId)) {
    throw new Error("Invalid Google Drive file ID.");
  }
  const res = await trashSingleDriveFileInternal(
    cleanId,
    token,
    fetchImpl ?? fetch,
    retryDelayBaseMs
  );
  if (!res.ok) {
    throw new Error(res.error || "Google Drive Trash failed.");
  }
}

function buildDriveBatchRequestBody(chunkIds: readonly string[], boundary: string): string {
  const parts: string[] = [];
  for (let idx = 0; idx < chunkIds.length; idx++) {
    const id = chunkIds[idx];
    parts.push(
      `--${boundary}\r\n` +
        `Content-Type: application/http\r\n` +
        `Content-ID: <item-${idx}>\r\n\r\n` +
        `PATCH /drive/v3/files/${encodeURIComponent(id)}?supportsAllDrives=true&fields=id\r\n` +
        `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
        `{"trashed":true}\r\n`
    );
  }
  return `${parts.join("")}--${boundary}--\r\n`;
}

function extractMultipartBoundary(contentTypeHeader: string | null): string | null {
  if (!contentTypeHeader) return null;
  const match = contentTypeHeader.match(/boundary\s*=\s*(?:"([^"]+)"|([^\s;]+))/i);
  const boundary = (match?.[1] ?? match?.[2] ?? "").trim();
  return boundary.length > 0 ? boundary : null;
}

function splitHeadersAndBody(raw: string): { headers: string; body: string } {
  const crlfIdx = raw.indexOf("\r\n\r\n");
  const lfIdx = raw.indexOf("\n\n");
  if (crlfIdx !== -1 && (lfIdx === -1 || crlfIdx < lfIdx)) {
    return { headers: raw.slice(0, crlfIdx), body: raw.slice(crlfIdx + 4) };
  }
  if (lfIdx !== -1) {
    return { headers: raw.slice(0, lfIdx), body: raw.slice(lfIdx + 2) };
  }
  return { headers: raw, body: "" };
}

/**
 * Pure parser for Google Drive Batch API `multipart/mixed` responses.
 * Matches `Content-ID: <response-item-N>` (case-insensitive, positional fallback),
 * parses inner `HTTP/x.y NNN` status + body, and classifies succeeded / retryIds / failed / authExpired.
 */
export function parseDriveBatchMultipartResponse(
  responseText: string,
  contentTypeHeader: string | null,
  chunkIds: readonly string[]
): ParsedDriveBatchResponse {
  const result: ParsedDriveBatchResponse = {
    parsedCount: 0,
    succeeded: [],
    retryIds: [],
    failed: [],
    authExpired: false,
  };

  const boundary = extractMultipartBoundary(contentTypeHeader);
  if (!boundary || !responseText) return result;

  const delimiter = `--${boundary}`;
  const rawSegments = responseText.split(delimiter);
  if (rawSegments.length < 2) return result;

  const processedIndices = new Set<number>();
  let positionalIdx = 0;

  for (let i = 1; i < rawSegments.length; i++) {
    const rawSeg = rawSegments[i];
    if (rawSeg.startsWith("--")) break; // closing delimiter

    const trimmedLead = rawSeg.replace(/^\r?\n/, "");
    if (!trimmedLead.trim()) continue;

    const { headers: outerHeaders, body: outerBody } = splitHeadersAndBody(trimmedLead);
    const currentPos = positionalIdx++;

    let itemIndex: number | null = null;
    for (const line of outerHeaders.split(/\r?\n/)) {
      const colonIdx = line.indexOf(":");
      if (colonIdx === -1) continue;
      const key = line.slice(0, colonIdx).trim().toLowerCase();
      if (key === "content-id") {
        const val = line.slice(colonIdx + 1).trim();
        const idMatch = val.match(/(?:response-)?item-(\d+)/i);
        if (idMatch) {
          itemIndex = Number(idMatch[1]);
        }
        break;
      }
    }
    if (itemIndex === null) {
      itemIndex = currentPos;
    }

    if (
      !Number.isInteger(itemIndex) ||
      itemIndex < 0 ||
      itemIndex >= chunkIds.length ||
      processedIndices.has(itemIndex)
    ) {
      continue;
    }

    const innerPayload = outerBody.trimStart();
    const { headers: innerHeaders, body: innerBody } = splitHeadersAndBody(innerPayload);
    const firstLine = innerHeaders.split(/\r?\n/, 1)[0] ?? "";
    const statusMatch = firstLine.match(/^HTTP\/\d(?:\.\d)?\s+(\d{3})\b/i);
    if (!statusMatch) continue;

    processedIndices.add(itemIndex);
    result.parsedCount += 1;

    const status = Number(statusMatch[1]);
    const driveFileId = chunkIds[itemIndex];

    if (status >= 200 && status < 300) {
      result.succeeded.push(driveFileId);
    } else if (status === 401) {
      result.authExpired = true;
      result.failed.push({
        driveFileId,
        status: 401,
        error: "HTTP 401: Google session expired — sign in again to move files to Drive Trash.",
      });
    } else if (
      status === 429 ||
      status >= 500 ||
      (status === 403 && isDriveRetryable403Body(innerBody))
    ) {
      result.retryIds.push(driveFileId);
    } else if (status === 403) {
      result.failed.push({
        driveFileId,
        status: 403,
        error:
          "HTTP 403: Google Drive Trash permission needed (or file is read-only/shared by someone else).",
      });
    } else if (status === 404) {
      result.failed.push({
        driveFileId,
        status: 404,
        error: "HTTP 404: File no longer exists on Google Drive.",
      });
    } else {
      result.failed.push({
        driveFileId,
        status,
        error: `Google Drive Trash failed (HTTP ${status}).`,
      });
    }
  }

  return result;
}

/**
 * Bulk-moves Google Drive files to 30-day recoverable Trash (`PATCH { trashed: true }`).
 * Automatically chooses direct parallel PATCH for <= 4 files, `/batch/drive/v3` multipart
 * chunks (size 50, concurrency 2) for >= 5 files, transparent Adaptive HTTP/2 Pool fallback
 * on outer batch errors, and automatic retry of throttled sub-items.
 */
export async function trashGoogleDriveFilesBatch(
  opts: TrashDriveBatchOptions
): Promise<TrashDriveBatchResult> {
  const doFetch = opts.fetchImpl ?? fetch;
  const token = opts.accessToken.trim();
  const retryDelayBaseMs = Math.max(0, opts.retryDelayBaseMs ?? 400);

  // Deduplicate and validate IDs while preserving input order
  const seen = new Set<string>();
  const validIds: string[] = [];
  const failed: DriveBatchTrashFailure[] = [];

  for (const rawId of opts.driveFileIds) {
    const clean = typeof rawId === "string" ? rawId.trim() : "";
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    if (!DRIVE_FILE_ID_RE.test(clean)) {
      failed.push({ driveFileId: clean, error: "Invalid Google Drive file ID." });
    } else {
      validIds.push(clean);
    }
  }

  const total = validIds.length + failed.length;
  let completed = failed.length;
  const reportProgress = () => {
    if (total > 0) {
      opts.onProgress?.(Math.min(completed, total), total);
    }
  };

  if (!token) {
    for (const id of validIds) {
      failed.push({
        driveFileId: id,
        status: 401,
        error: "Google Drive sign-in is required to move files to Drive Trash.",
      });
    }
    completed = total;
    reportProgress();
    return {
      succeeded: [],
      failed,
      authExpired: true,
      usedBatchApi: false,
      batchRequestsSent: 0,
    };
  }

  if (validIds.length === 0) {
    reportProgress();
    return {
      succeeded: [],
      failed,
      authExpired: false,
      usedBatchApi: false,
      batchRequestsSent: 0,
    };
  }

  const succeeded: string[] = [];
  const settledIds = new Set<string>(failed.map((f) => f.driveFileId));
  let authExpired = false;
  let usedBatchApi = false;
  let batchRequestsSent = 0;

  // Small sets (<= 4): direct parallel PATCH calls (1 RTT, zero multipart overhead)
  if (validIds.length <= 4) {
    await Promise.all(
      validIds.map(async (id) => {
        try {
          const res = await trashSingleDriveFileInternal(id, token, doFetch, retryDelayBaseMs);
          if (res.ok) {
            succeeded.push(id);
          } else {
            if (res.authExpired) authExpired = true;
            failed.push({
              driveFileId: id,
              status: res.status,
              error: res.error || "Google Drive Trash failed.",
            });
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (/HTTP 401/i.test(msg)) authExpired = true;
          failed.push({ driveFileId: id, error: msg });
        } finally {
          settledIds.add(id);
          completed += 1;
          reportProgress();
        }
      })
    );
    return {
      succeeded,
      failed,
      authExpired,
      usedBatchApi: false,
      batchRequestsSent: 0,
    };
  }

  // Adaptive HTTP/2 Concurrent Pool used for fallback & throttled sub-item retries
  const runAdaptivePool = async (
    ids: readonly string[],
    initialConcurrency: number,
    throttledConcurrency: number
  ): Promise<void> => {
    if (ids.length === 0 || authExpired) return;
    let currentLimit = Math.max(1, initialConcurrency);
    const minLimit = Math.max(1, Math.min(currentLimit, throttledConcurrency));
    let activeCount = 0;
    let cursor = 0;

    await new Promise<void>((resolve) => {
      const pump = () => {
        if (authExpired || cursor >= ids.length) {
          if (activeCount === 0) resolve();
          return;
        }
        while (!authExpired && activeCount < currentLimit && cursor < ids.length) {
          const id = ids[cursor++];
          activeCount += 1;
          void (async () => {
            try {
              const res = await trashSingleDriveFileInternal(id, token, doFetch, retryDelayBaseMs);
              if (res.wasThrottled && currentLimit > minLimit) {
                currentLimit = minLimit;
              }
              if (res.ok) {
                succeeded.push(id);
              } else {
                if (res.authExpired) authExpired = true;
                failed.push({
                  driveFileId: id,
                  status: res.status,
                  error: res.error || "Google Drive Trash failed.",
                });
              }
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              if (/HTTP 401/i.test(msg)) authExpired = true;
              failed.push({ driveFileId: id, error: msg });
            } finally {
              settledIds.add(id);
              completed += 1;
              reportProgress();
              activeCount -= 1;
              pump();
            }
          })();
        }
      };
      pump();
    });
  };

  // Bulk sets (>= 5): split into chunks of chunkSize (default 50, clamped 1..100)
  const chunkSize = Math.max(1, Math.min(100, Math.floor(opts.chunkSize ?? DRIVE_BATCH_CHUNK_SIZE)));
  const batchConcurrency = Math.max(1, Math.min(10, Math.floor(opts.batchConcurrency ?? 2)));
  const fallbackConcurrency = Math.max(1, Math.min(20, Math.floor(opts.fallbackConcurrency ?? 12)));

  const chunks: string[][] = [];
  for (let i = 0; i < validIds.length; i += chunkSize) {
    chunks.push(validIds.slice(i, i + chunkSize));
  }

  let batchUnsupported = false;
  const fallbackPendingIds: string[] = [];
  const allRetryIds: string[] = [];
  let nextChunkIdx = 0;

  const processBatchChunk = async (chunkIndex: number): Promise<void> => {
    const chunk = chunks[chunkIndex];
    if (authExpired) return;
    if (batchUnsupported) {
      fallbackPendingIds.push(...chunk);
      return;
    }

    const boundary = `dk_batch_${Date.now().toString(36)}_${chunkIndex}_${Math.random()
      .toString(36)
      .slice(2, 8)}`;
    const body = buildDriveBatchRequestBody(chunk, boundary);

    batchRequestsSent += 1;
    let resp: Response;
    try {
      resp = await doFetch(DRIVE_BATCH_API_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": `multipart/mixed; boundary=${boundary}`,
        },
        body,
      });
    } catch {
      // CORS / network error on batch endpoint -> transparent HTTP/2 pool fallback
      batchUnsupported = true;
      fallbackPendingIds.push(...chunk);
      return;
    }

    if (resp.status === 401) {
      authExpired = true;
      for (const id of chunk) {
        if (!settledIds.has(id)) {
          settledIds.add(id);
          failed.push({
            driveFileId: id,
            status: 401,
            error: "HTTP 401: Google session expired — sign in again to move files to Drive Trash.",
          });
          completed += 1;
        }
      }
      reportProgress();
      return;
    }

    if (!resp.ok) {
      batchUnsupported = true;
      fallbackPendingIds.push(...chunk);
      return;
    }

    const respText = await readTextSafe(resp);
    const contentType = readHeaderSafe(resp, "content-type");
    const parsed = parseDriveBatchMultipartResponse(respText, contentType, chunk);

    if (parsed.parsedCount === 0) {
      batchUnsupported = true;
      fallbackPendingIds.push(...chunk);
      return;
    }

    usedBatchApi = true;
    const chunkHandled = new Set<string>();

    for (const id of parsed.succeeded) {
      chunkHandled.add(id);
      if (!settledIds.has(id)) {
        settledIds.add(id);
        succeeded.push(id);
        completed += 1;
      }
    }
    for (const f of parsed.failed) {
      chunkHandled.add(f.driveFileId);
      if (!settledIds.has(f.driveFileId)) {
        settledIds.add(f.driveFileId);
        failed.push(f);
        completed += 1;
      }
    }
    for (const id of parsed.retryIds) {
      chunkHandled.add(id);
      if (!settledIds.has(id)) {
        allRetryIds.push(id);
      }
    }

    if (parsed.authExpired) {
      authExpired = true;
    } else {
      // Any chunk items omitted from a partial batch response are safely queued for retry
      for (const id of chunk) {
        if (!chunkHandled.has(id) && !settledIds.has(id)) {
          allRetryIds.push(id);
        }
      }
    }

    reportProgress();
  };

  // Run up to `batchConcurrency` batch requests in flight concurrently
  const workerCount = Math.min(batchConcurrency, chunks.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        if (authExpired) break;
        const idx = nextChunkIdx++;
        if (idx >= chunks.length) break;
        await processBatchChunk(idx);
      }
    })
  );

  // Transparent Adaptive HTTP/2 Pool Fallback for any chunks when batch endpoint failed/unparseable
  if (!authExpired && fallbackPendingIds.length > 0) {
    await runAdaptivePool(
      fallbackPendingIds,
      fallbackConcurrency,
      Math.min(4, fallbackConcurrency)
    );
  }

  // Automatic retry of throttled sub-items collected from batch responses
  if (!authExpired && allRetryIds.length > 0) {
    if (retryDelayBaseMs > 0) {
      await sleep(computeRetryDelayMs(0, retryDelayBaseMs));
    }
    await runAdaptivePool(allRetryIds, 6, 3);
  }

  // If 401 halted remaining chunks/items, record explicit session-expired failure for all unsettled IDs
  if (authExpired) {
    let addedAuthFailures = false;
    for (const id of validIds) {
      if (!settledIds.has(id)) {
        settledIds.add(id);
        failed.push({
          driveFileId: id,
          status: 401,
          error: "Google session expired — sign in again to trash remaining Drive files.",
        });
        completed += 1;
        addedAuthFailures = true;
      }
    }
    if (addedAuthFailures) reportProgress();
  }

  return {
    succeeded,
    failed,
    authExpired,
    usedBatchApi,
    batchRequestsSent,
  };
}
