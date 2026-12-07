/**
 * Direct Zero-Server Browser/iPhone PWA Google Drive REST API v3 Importer.
 *
 * Supports:
 * - `.CR3` > other RAW > JPEG deduplication
 * - Paginated folder listing (`nextPageToken`, up to 300 files)
 * - Fast 3 MB HTTP `Range` Smart Preview for `.CR3` files (~10x faster on travel Wi-Fi)
 * - Off-main-thread Web Worker fetching (`driveSync.worker.ts`) for 60fps UI while syncing
 */
import { parseCr3Buffer } from "../engine/cr3Parser";
import { isJsdomEnv } from "../engine/previewImageCache";
import { attachDriveFileMeta } from "./driveFileMeta";

const DRIVE_API_BASE = "https://www.googleapis.com/drive/v3";
/** 3 MiB header slice holds Canon CR3 `ftyp` + `moov` (EXIF/THMB) + `PRVW` full-res JPEG (~10x smaller than 30 MB RAW). */
export const CR3_SMART_PREVIEW_RANGE_BYTES = 3 * 1024 * 1024;
const CR3_FULL_DOWNLOAD_THRESHOLD_BYTES = 4 * 1024 * 1024;

const RAW_EXTS = new Set([
  "cr3", "cr2", "dng", "nef", "arw", "raf", "orf", "rw2", "pef", "srw",
]);
const SUPPORTED_EXTS = new Set([
  ...RAW_EXTS, "jpg", "jpeg", "png", "webp", "heic", "heif", "hif",
]);

export interface DriveMediaFile {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  /** EXIF capture timestamp from Google Drive `imageMediaMetadata.time` (normalized ISO when available). */
  capturedTime?: string | null;
  modifiedTime: string | null;
  createdTime: string | null;
  isRaw: boolean;
  isCr3: boolean;
}

let driveWorker: Worker | null = null;
let driveWorkerFailed = false;
let workerReqSeq = 0;
const pendingWorkerReqs = new Map<
  number,
  { resolve: (buf: ArrayBuffer) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }
>();

function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number
): Promise<Response> {
  if (typeof AbortController === "undefined") return fetchImpl(url, init);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  return fetchImpl(url, { ...init, signal: ctrl.signal }).finally(() => clearTimeout(timer));
}

function getDriveFetchWorker(): Worker | null {
  if (driveWorkerFailed || isJsdomEnv() || typeof Worker === "undefined") return null;
  if (driveWorker) return driveWorker;
  try {
    const w = new Worker(new URL("./driveSync.worker.ts", import.meta.url), {
      type: "module",
    });
    const failAllPending = (msg: string) => {
      driveWorkerFailed = true;
      for (const [, p] of pendingWorkerReqs) {
        clearTimeout(p.timer);
        p.reject(new Error(msg));
      }
      pendingWorkerReqs.clear();
      try { w.terminate(); } catch { /* ignore */ }
      driveWorker = null;
    };
    w.onmessage = (e: MessageEvent<{ reqId: number; ok: boolean; buffer?: ArrayBuffer; error?: string }>) => {
      const entry = pendingWorkerReqs.get(e.data.reqId);
      if (!entry) return;
      clearTimeout(entry.timer);
      pendingWorkerReqs.delete(e.data.reqId);
      if (e.data.ok && e.data.buffer) entry.resolve(e.data.buffer);
      else entry.reject(new Error(e.data.error || "Drive worker fetch failed"));
    };
    w.onerror = () => failAllPending("Drive worker crashed");
    w.onmessageerror = () => failAllPending("Drive worker message error");
    driveWorker = w;
    return w;
  } catch {
    driveWorkerFailed = true;
    return null;
  }
}

async function fetchDriveBinaryBytes(
  url: string,
  token: string,
  rangeEnd?: number | null,
  fetchImpl?: typeof fetch
): Promise<ArrayBuffer> {
  const timeoutMs = typeof rangeEnd === "number" && rangeEnd > 0 ? 30_000 : 120_000;
  // Use dedicated background Web Worker when running in real browser with default fetch
  const worker = !fetchImpl || fetchImpl === fetch ? getDriveFetchWorker() : null;
  if (worker) {
    const reqId = ++workerReqSeq;
    return new Promise<ArrayBuffer>((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingWorkerReqs.delete(reqId);
        reject(new Error("Drive download timed out on slow Wi-Fi"));
      }, timeoutMs + 5_000);
      pendingWorkerReqs.set(reqId, { resolve, reject, timer });
      worker.postMessage({ reqId, url, token, rangeEnd: rangeEnd ?? null, timeoutMs });
    });
  }

  const impl = fetchImpl ?? fetch;
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  if (typeof rangeEnd === "number" && rangeEnd > 0) {
    headers.Range = `bytes=0-${Math.floor(rangeEnd)}`;
  }
  const resp = await fetchWithTimeout(impl, url, { headers }, timeoutMs);
  if (!resp.ok && resp.status !== 206) {
    throw new Error(`Google Drive download failed (HTTP ${resp.status})`);
  }
  return resp.arrayBuffer();
}

function getExtLower(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot >= 0 ? name.slice(dot + 1).trim().toLowerCase() : "";
}

export function getNormalizedMediaStem(fileName: string): string {
  const dot = fileName.lastIndexOf(".");
  const base = (dot >= 0 ? fileName.slice(0, dot) : fileName).trim().toLowerCase();
  return base.replace(/(_edited|_uhdr|_hdr|-effects|~2)$/i, "");
}

export function isSupportedDriveImageName(name: string): boolean {
  return SUPPORTED_EXTS.has(getExtLower(name));
}

export function isCr3FileName(name: string): boolean {
  return getExtLower(name) === "cr3";
}

export function isRawFileName(name: string): boolean {
  return RAW_EXTS.has(getExtLower(name));
}

/**
 * Normalizes EXIF timestamps returned by Google Drive (`"YYYY:MM:DD HH:MM:SS"`)
 * into ISO-8601 (`"YYYY-MM-DDTHH:MM:SS"`) for reliable chronological comparison.
 */
export function normalizeDriveExifTime(raw?: string | null): string | null {
  const s = (raw ?? "").trim();
  if (!s) return null;
  if (/^\d{4}:\d{2}:\d{2}\s/.test(s)) {
    return `${s.slice(0, 4)}-${s.slice(5, 7)}-${s.slice(8, 10)}T${s.slice(11)}`;
  }
  return s;
}

function parseDriveChronoMs(file: DriveMediaFile): number {
  const candidates = [file.capturedTime, file.modifiedTime, file.createdTime];
  for (const raw of candidates) {
    const norm = normalizeDriveExifTime(raw);
    if (!norm) continue;
    const ms = Date.parse(norm);
    if (Number.isFinite(ms) && ms > 0) return ms;
  }
  return 0;
}

/**
 * Sorts Drive media files strictly oldest-to-newest using EXIF capture time first
 * (`imageMediaMetadata.time`), then original file `modifiedTime`, then `createdTime`,
 * with natural numeric filename tie-breaking (`IMG_0001` < `IMG_0002` < `IMG_0010`).
 */
export function sortDriveFilesChronologically(
  files: readonly DriveMediaFile[]
): DriveMediaFile[] {
  return [...files].sort((a, b) => {
    const ta = parseDriveChronoMs(a);
    const tb = parseDriveChronoMs(b);
    if (ta !== tb) {
      if (ta === 0) return 1;
      if (tb === 0) return -1;
      return ta - tb;
    }
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
  });
}

export function dedupePreferRawDriveFiles(
  files: readonly DriveMediaFile[]
): { selected: DriveMediaFile[]; upgradedCount: number } {
  const byStem = new Map<string, DriveMediaFile>();
  let upgradedCount = 0;
  const rank = (f: DriveMediaFile): number => (f.isCr3 ? 3 : f.isRaw ? 2 : 1);

  for (const file of files) {
    const stem = getNormalizedMediaStem(file.name);
    if (!stem) continue;
    const prev = byStem.get(stem);
    if (!prev) {
      byStem.set(stem, file);
      continue;
    }
    const prevRank = rank(prev);
    const nextRank = rank(file);
    if (nextRank > prevRank) {
      if (prevRank === 1 && nextRank >= 2) upgradedCount += 1;
      // Preserve EXIF captureTime from the JPEG twin if Drive did not index EXIF on the RAW yet
      byStem.set(stem, {
        ...file,
        capturedTime: file.capturedTime ?? prev.capturedTime ?? null,
      });
    } else if (prevRank >= 2 && nextRank === 1) {
      upgradedCount += 1;
      if (!prev.capturedTime && file.capturedTime) {
        byStem.set(stem, { ...prev, capturedTime: file.capturedTime });
      }
    }
  }

  const selected = sortDriveFilesChronologically(Array.from(byStem.values()));
  return { selected, upgradedCount };
}

function escapeDriveQueryLiteral(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

async function resolveFolderIdByName(
  accessToken: string,
  folderName: string,
  fetchImpl: typeof fetch
): Promise<string | null> {
  const clean = folderName.trim();
  if (!clean) return null;
  const q = `mimeType = 'application/vnd.google-apps.folder' and trashed = false and name = '${escapeDriveQueryLiteral(clean)}'`;
  const url = `${DRIVE_API_BASE}/files?q=${encodeURIComponent(q)}&fields=files(id,name)&pageSize=5`;
  const resp = await fetchWithTimeout(
    fetchImpl,
    url,
    { headers: { Authorization: `Bearer ${accessToken}` } },
    25_000
  );
  if (!resp.ok) throw new Error(`Google Drive folder lookup failed (HTTP ${resp.status})`);
  const data = (await resp.json()) as { files?: Array<{ id?: string }> };
  return data.files?.[0]?.id ?? null;
}

export async function listDriveImageFiles(options: {
  accessToken: string;
  folderName?: string;
  preferRaw?: boolean;
  pageSize?: number;
  modifiedAfterIso?: string | null;
  fetchImpl?: typeof fetch;
}): Promise<{ files: DriveMediaFile[]; upgradedCount: number; folderMatched: boolean; truncated: boolean }> {
  const token = options.accessToken.trim();
  if (!token) throw new Error("Google Drive access token is required");
  const fetchImpl = options.fetchImpl ?? fetch;
  const pageSize = Math.max(1, Math.min(1000, options.pageSize ?? 500));

  let folderId: string | null = null;
  if (options.folderName?.trim()) {
    folderId = await resolveFolderIdByName(token, options.folderName, fetchImpl);
    if (!folderId) return { files: [], upgradedCount: 0, folderMatched: false, truncated: false };
  }

  const clauses = ["trashed = false", "mimeType != 'application/vnd.google-apps.folder'"];
  if (folderId) clauses.push(`'${escapeDriveQueryLiteral(folderId)}' in parents`);
  if (options.modifiedAfterIso && options.modifiedAfterIso.trim()) {
    clauses.push(`modifiedTime > '${escapeDriveQueryLiteral(options.modifiedAfterIso.trim())}'`);
  }
  const q = clauses.join(" and ");

  const parsed: DriveMediaFile[] = [];
  let pageToken: string | undefined;
  let truncated = false;
  const maxPages = 100;
  for (let page = 0; page < maxPages; page += 1) {
    let url =
      `${DRIVE_API_BASE}/files?q=${encodeURIComponent(q)}` +
      `&orderBy=modifiedTime%20asc&pageSize=${pageSize}` +
      `&fields=nextPageToken,files(id,name,mimeType,size,modifiedTime,createdTime,imageMediaMetadata(time))`;
    if (pageToken) url += `&pageToken=${encodeURIComponent(pageToken)}`;
    const resp = await fetchWithTimeout(
      fetchImpl,
      url,
      { headers: { Authorization: `Bearer ${token}` } },
      25_000
    );
    if (!resp.ok) throw new Error(`Google Drive list failed (HTTP ${resp.status})`);
    const json = (await resp.json()) as {
      nextPageToken?: string;
      files?: Array<{
        id?: string;
        name?: string;
        mimeType?: string;
        size?: string | number;
        modifiedTime?: string;
        createdTime?: string;
        imageMediaMetadata?: { time?: string };
      }>;
    };
    for (const raw of json.files ?? []) {
      if (!raw.id || !raw.name || !isSupportedDriveImageName(raw.name)) continue;
      const sizeNum = typeof raw.size === "number" ? raw.size : Number(raw.size ?? 0);
      parsed.push({
        id: raw.id,
        name: raw.name,
        mimeType: raw.mimeType || "application/octet-stream",
        size: Number.isFinite(sizeNum) ? Math.max(0, sizeNum) : 0,
        capturedTime: normalizeDriveExifTime(raw.imageMediaMetadata?.time),
        modifiedTime: raw.modifiedTime ?? null,
        createdTime: raw.createdTime ?? null,
        isRaw: isRawFileName(raw.name),
        isCr3: isCr3FileName(raw.name),
      });
    }
    if (!json.nextPageToken || json.nextPageToken === pageToken) break;
    if (page === maxPages - 1) {
      truncated = true;
      break;
    }
    pageToken = json.nextPageToken;
  }

  if (options.preferRaw ?? true) {
    const { selected, upgradedCount } = dedupePreferRawDriveFiles(parsed);
    return { files: selected, upgradedCount, folderMatched: Boolean(folderId), truncated };
  }
  return {
    files: sortDriveFilesChronologically(parsed),
    upgradedCount: 0,
    folderMatched: Boolean(folderId),
    truncated,
  };
}

/** Downloads a complete Google Drive file via background Web Worker (or main-thread fallback). */
export async function downloadDriveFileAsFile(
  file: DriveMediaFile,
  accessToken: string,
  fetchImpl?: typeof fetch
): Promise<File> {
  const token = accessToken.trim();
  if (!token) throw new Error("Google Drive access token is required");
  const url = `${DRIVE_API_BASE}/files/${encodeURIComponent(file.id)}?alt=media`;
  const buf = await fetchDriveBinaryBytes(url, token, null, fetchImpl);
  const tsRaw = normalizeDriveExifTime(file.capturedTime) ?? file.modifiedTime ?? file.createdTime;
  const lastModified = tsRaw ? Date.parse(tsRaw) : Date.now();
  const out = new File([buf], file.name, {
    type: file.mimeType || "application/octet-stream",
    lastModified: Number.isFinite(lastModified) ? lastModified : Date.now(),
  });
  return attachDriveFileMeta(out, {
    sourceUid: `gdrive:${file.id}`,
    realFileSize: file.size > 0 ? file.size : buf.byteLength,
    isSmartPreview: false,
  });
}

/**
 * Travel-Wi-Fi Fast Path for `.CR3`: fetches ONLY the first 3 MB (`Range: bytes=0-3145727`)
 * off the main thread to extract Canon's complete EXIF + full-res `PRVW` JPEG (~10x faster!).
 * Automatically falls back to full download if `PRVW` isn't present in the first 3 MB.
 */
export async function downloadDriveFileFast(
  file: DriveMediaFile,
  accessToken: string,
  fetchImpl?: typeof fetch
): Promise<{ file: File; usedFastPreview: boolean }> {
  const token = accessToken.trim();
  if (!token) throw new Error("Google Drive access token is required");
  const canTryFastRange = file.isCr3 && file.size > CR3_FULL_DOWNLOAD_THRESHOLD_BYTES;

  if (canTryFastRange) {
    try {
      const url = `${DRIVE_API_BASE}/files/${encodeURIComponent(file.id)}?alt=media`;
      const buf = await fetchDriveBinaryBytes(
        url,
        token,
        CR3_SMART_PREVIEW_RANGE_BYTES - 1,
        fetchImpl
      );
      const parsed = parseCr3Buffer(buf);
      if (parsed.isCr3 && parsed.previewJpeg && parsed.previewJpeg.length > 4096) {
        const tsRaw = file.createdTime ?? file.modifiedTime;
        const lastModified = tsRaw ? Date.parse(tsRaw) : Date.now();
        const smartFile = new File([buf], file.name, {
          type: file.mimeType || "application/octet-stream",
          lastModified: Number.isFinite(lastModified) ? lastModified : Date.now(),
        });
        attachDriveFileMeta(smartFile, {
          sourceUid: `gdrive:${file.id}`,
          realFileSize: file.size,
          isSmartPreview: true,
        });
        return { file: smartFile, usedFastPreview: true };
      }
    } catch {
      // Fall through cleanly to full download
    }
  }

  const fullFile = await downloadDriveFileAsFile(file, token, fetchImpl);
  return { file: fullFile, usedFastPreview: false };
}

/** Downloads full 14-bit RAW bytes for a single Google Drive file ID (on-demand hydration). */
export async function downloadDriveRawBytesById(
  driveFileId: string,
  accessToken: string,
  fetchImpl?: typeof fetch
): Promise<ArrayBuffer> {
  const token = accessToken.trim();
  if (!token) throw new Error("Google Drive access token is required");
  const url = `${DRIVE_API_BASE}/files/${encodeURIComponent(driveFileId)}?alt=media`;
  return fetchDriveBinaryBytes(url, token, null, fetchImpl);
}

/** Downloads an exact byte range `[startByte, endByte]` from a Google Drive file ID. */
export async function downloadDriveFileRangeById(
  driveFileId: string,
  accessToken: string,
  startByte: number,
  endByte: number,
  fetchImpl?: typeof fetch
): Promise<ArrayBuffer> {
  const token = accessToken.trim();
  if (!token) throw new Error("Google Drive access token is required");
  const start = Math.max(0, Math.floor(startByte));
  const end = Math.max(start, Math.floor(endByte));
  const url = `${DRIVE_API_BASE}/files/${encodeURIComponent(driveFileId)}?alt=media`;
  const resp = await fetchWithTimeout(
    fetchImpl ?? fetch,
    url,
    {
      headers: {
        Authorization: `Bearer ${token}`,
        Range: `bytes=${start}-${end}`,
      },
    },
    30_000
  );
  if (!resp.ok && resp.status !== 206) {
    throw new Error(`Google Drive range fetch failed (HTTP ${resp.status})`);
  }
  return resp.arrayBuffer();
}

/** Extracts a validated Google Drive file ID from `photo.sourceUid` (`"gdrive:<fileId>"`). */
export function extractGoogleDriveFileId(photo: { sourceUid?: string | null }): string | null {
  const uid = photo.sourceUid?.trim() ?? "";
  if (!uid.startsWith("gdrive:")) return null;
  const id = uid.slice("gdrive:".length).trim();
  return /^[A-Za-z0-9_-]{8,128}$/.test(id) ? id : null;
}

/**
 * Moves a Google Drive file to 30-day recoverable Google Drive Trash (`PATCH { trashed: true }`).
 * NEVER sends HTTP DELETE (permanent delete). Retries transient 429/5xx up to 2 times.
 */
export async function trashGoogleDriveFile(
  driveFileId: string,
  accessToken: string,
  fetchImpl?: typeof fetch
): Promise<void> {
  const token = accessToken.trim();
  if (!token) throw new Error("Google Drive sign-in is required to move files to Drive Trash.");
  const cleanId = driveFileId.trim();
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(cleanId)) {
    throw new Error("Invalid Google Drive file ID.");
  }
  const doFetch = fetchImpl ?? fetch;
  const url = `${DRIVE_API_BASE}/files/${encodeURIComponent(cleanId)}?supportsAllDrives=true`;

  for (let attempt = 0; attempt < 3; attempt++) {
    const resp = await doFetch(url, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ trashed: true }),
    });
    if (resp.ok) return;
    if (resp.status === 401) {
      throw new Error("HTTP 401: Google session expired — sign in again to move files to Drive Trash.");
    }
    if (resp.status === 403) {
      throw new Error(
        "HTTP 403: Google Drive Trash permission needed (or file is read-only/shared by someone else)."
      );
    }
    if (resp.status === 404) {
      throw new Error("HTTP 404: File no longer exists on Google Drive.");
    }
    if ((resp.status === 429 || resp.status >= 500) && attempt < 2) {
      await new Promise((r) => setTimeout(r, 350 * (attempt + 1)));
      continue;
    }
    throw new Error(`Google Drive Trash failed (HTTP ${resp.status}).`);
  }
}
