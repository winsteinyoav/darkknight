import type { ImageDataResponse, PhotoRecord } from "../../types/darkknight";
import { detectRawDecodeProfile } from "../../engine/deviceProfile";
import { extractCr3FullJpegTrackLocation } from "../../engine/cr3Parser";
import { computeFullResUploadMaxDim } from "../../engine/hidpi";
import { decodeRawViaWasm, isRawWasmSupported } from "../../engine/rawWasmClient";
import { isJsdomEnv } from "../../engine/previewImageCache";
import {
  downloadDriveFileRangeById,
  downloadDriveRawBytesById,
  extractGoogleDriveFileId,
} from "../googleDriveWebImport";
import { getValidGoogleAccessToken } from "../googleWebAuth";
import { decodeHeicBytesViaWasm } from "./browserHeicDecode";
import {
  loadRawOriginalFromIdb,
  saveRawOriginalToIdb,
  type StoredRawOriginalEntry,
} from "./browserIdbCache";
import { sniffImageDimensions, uint8ArrayToDataUrl } from "./browserCr3Import";
import type { BrowserBackendState } from "./browserState";

const RAW_EXTS = new Set([
  "cr3", "cr2", "dng", "nef", "arw", "raf", "orf", "rw2", "pef", "srw",
]);
const HEIC_EXTS = new Set(["heic", "heif", "hif"]);

/** Bounded 2-slot LRU so mobile Safari never accumulates full-resolution object URLs in memory. */
const MAX_FULL_RES_CACHE_ENTRIES = 2;

interface CachedFullResEntry {
  url: string;
  isObjectUrl: boolean;
  width: number;
  height: number;
  mimeType: string;
}

const fullResLru = new Map<string, CachedFullResEntry>();
const inFlightFullRes = new Map<string, Promise<ImageDataResponse | null>>();

function revokeEntry(entry: CachedFullResEntry | undefined): void {
  if (!entry?.isObjectUrl) return;
  try {
    URL.revokeObjectURL(entry.url);
  } catch {
    // ignore
  }
}

function getCachedFullRes(sourcePhotoId: string): CachedFullResEntry | null {
  const hit = fullResLru.get(sourcePhotoId);
  if (!hit) return null;
  fullResLru.delete(sourcePhotoId);
  fullResLru.set(sourcePhotoId, hit);
  return hit;
}

function setCachedFullRes(sourcePhotoId: string, entry: CachedFullResEntry): void {
  const prev = fullResLru.get(sourcePhotoId);
  if (prev && prev.url !== entry.url) revokeEntry(prev);
  fullResLru.delete(sourcePhotoId);
  fullResLru.set(sourcePhotoId, entry);
  while (fullResLru.size > MAX_FULL_RES_CACHE_ENTRIES) {
    const oldestKey = fullResLru.keys().next().value;
    if (oldestKey === undefined) break;
    revokeEntry(fullResLru.get(oldestKey));
    fullResLru.delete(oldestKey);
  }
}

export function evictFullResZoomCache(photoId: string): void {
  revokeEntry(fullResLru.get(photoId));
  fullResLru.delete(photoId);
}

export function clearFullResZoomCache(): void {
  for (const entry of fullResLru.values()) revokeEntry(entry);
  fullResLru.clear();
  inFlightFullRes.clear();
}

function getExtLower(fileName: string): string {
  const dot = fileName.lastIndexOf(".");
  return dot >= 0 ? fileName.slice(dot + 1).trim().toLowerCase() : "";
}

function mimeFromExt(ext: string, fallback: string): string {
  if (ext === "png") return "image/png";
  if (ext === "webp") return "image/webp";
  if (HEIC_EXTS.has(ext)) return "image/heic";
  if (ext === "jpg" || ext === "jpeg") return "image/jpeg";
  return fallback || "image/jpeg";
}

function createBlobDisplayUrl(blob: Blob, fallbackMime: string): Promise<{
  url: string;
  isObjectUrl: boolean;
}> {
  if (
    !isJsdomEnv() &&
    typeof URL !== "undefined" &&
    typeof URL.createObjectURL === "function"
  ) {
    return Promise.resolve({ url: URL.createObjectURL(blob), isObjectUrl: true });
  }
  const mime = blob.type || fallbackMime;
  if (typeof blob.arrayBuffer === "function") {
    return blob.arrayBuffer().then((buf) => ({
      url: uint8ArrayToDataUrl(new Uint8Array(buf), mime),
      isObjectUrl: false,
    }));
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") {
        resolve({ url: reader.result, isObjectUrl: false });
      } else {
        reject(new Error("Failed to read blob"));
      }
    };
    reader.onerror = () => reject(reader.error ?? new Error("FileReader failed"));
    reader.readAsDataURL(blob);
  });
}

async function canBrowserDecodeBlobNatively(blob: Blob): Promise<boolean> {
  if (isJsdomEnv() || typeof createImageBitmap !== "function") return false;
  try {
    const bmp = await createImageBitmap(blob);
    bmp.close();
    return true;
  } catch {
    return false;
  }
}

function isValidJpegPrefix(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength > 1024 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  );
}

/**
 * Fast-path full-sensor JPEG extractor for Canon `.CR3` on Google Drive:
 * Fetches ONLY the 512 KB `moov` header + the exact 2–5 MB full-resolution `trak[0]` JPEG
 * (6000×4000 / 8192×5464) via HTTP Range (~10× faster than downloading a 35 MB `.CR3`
 * and 0 WASM demosaic wait / 0 4096px downsampling!).
 */
async function tryRangeFetchCr3FullJpegFromDrive(
  driveId: string,
  token: string
): Promise<{ blob: Blob; width: number; height: number } | null> {
  try {
    const headerBuf = await downloadDriveFileRangeById(driveId, token, 0, 524_287);
    const loc = extractCr3FullJpegTrackLocation(headerBuf);
    if (!loc || loc.offset <= 0 || loc.size < 50_000) return null;
    const jpegBuf = await downloadDriveFileRangeById(
      driveId,
      token,
      loc.offset,
      loc.offset + loc.size - 1
    );
    const jpegBytes = new Uint8Array(jpegBuf);
    if (!isValidJpegPrefix(jpegBytes)) return null;
    const dims = sniffImageDimensions(jpegBytes);
    const width = dims?.width || loc.width || 0;
    const height = dims?.height || loc.height || 0;
    if (Math.max(width, height) < 2000) return null;
    return {
      blob: new Blob([jpegBytes], { type: "image/jpeg" }),
      width,
      height,
    };
  } catch {
    return null;
  }
}

/**
 * Instant (2ms) full-sensor JPEG slicer for a Canon `.CR3` already stored in IndexedDB.
 */
async function tryExtractCr3FullJpegFromBlob(
  rawBlob: Blob
): Promise<{ blob: Blob; width: number; height: number } | null> {
  try {
    const headerLen = Math.min(rawBlob.size, 524_288);
    if (headerLen < 64) return null;
    const headerBuf = await rawBlob.slice(0, headerLen).arrayBuffer();
    const loc = extractCr3FullJpegTrackLocation(headerBuf);
    if (!loc || loc.offset <= 0 || loc.offset + loc.size > rawBlob.size) return null;
    const jpegBlob = rawBlob.slice(loc.offset, loc.offset + loc.size, "image/jpeg");
    const headBytes = new Uint8Array(await jpegBlob.slice(0, Math.min(jpegBlob.size, 65_536)).arrayBuffer());
    if (!isValidJpegPrefix(headBytes)) return null;
    const dims = sniffImageDimensions(headBytes);
    const width = dims?.width || loc.width || 0;
    const height = dims?.height || loc.height || 0;
    if (Math.max(width, height) < 2000) return null;
    return { blob: jpegBlob, width, height };
  } catch {
    return null;
  }
}

async function ensureOriginalBlob(
  state: BrowserBackendState,
  photo: PhotoRecord,
  sourcePhotoId: string,
  ext: string
): Promise<{
  entry: StoredRawOriginalEntry | null;
  cr3FullJpeg?: { blob: Blob; width: number; height: number } | null;
  needsGoogleAuth: boolean;
}> {
  const existing = await loadRawOriginalFromIdb(sourcePhotoId);
  if (existing && existing.blob.size > 0) {
    return { entry: existing, needsGoogleAuth: false };
  }

  // Hydrate full original bytes on demand from Google Drive
  const driveId = extractGoogleDriveFileId(photo);
  if (!driveId) return { entry: null, needsGoogleAuth: false };
  const token = getValidGoogleAccessToken();
  if (!token) return { entry: null, needsGoogleAuth: true };

  // Canon .CR3 ultra-fast path: Range-fetch ONLY the 2–5 MB full-resolution 6000×4000 / 8192×5464
  // embedded JPEG track instead of downloading a 35 MB RAW + waiting 6s for WASM demosaic!
  if (ext === "cr3") {
    const fastJpeg = await tryRangeFetchCr3FullJpegFromDrive(driveId, token);
    if (fastJpeg) {
      return { entry: null, cr3FullJpeg: fastJpeg, needsGoogleAuth: false };
    }
  }

  const buf = await downloadDriveRawBytesById(driveId, token);
  if (!buf || buf.byteLength === 0) return { entry: null, needsGoogleAuth: false };
  const blob = new Blob([buf], {
    type: RAW_EXTS.has(ext) ? "application/octet-stream" : mimeFromExt(ext, "image/jpeg"),
  });
  await saveRawOriginalToIdb(sourcePhotoId, blob, {
    fileName: photo.fileName,
    ext: ext || "jpg",
    byteLength: buf.byteLength,
  });

  if (photo.remoteRawPending) {
    const liveRec = state.catalog.find((p) => p.id === sourcePhotoId);
    if (liveRec?.remoteRawPending) {
      liveRec.remoteRawPending = undefined;
      state.persist();
    }
  }
  return {
    entry: {
      blob,
      fileName: photo.fileName,
      ext: ext || "jpg",
      byteLength: buf.byteLength,
      lastAccessedAt: Date.now(),
    },
    needsGoogleAuth: false,
  };
}

/**
 * Resolves a full-resolution preview URL on demand when the user zooms in:
 * - Standard JPEG/PNG/WebP: serves the original disk-backed Blob directly (0 quality loss)
 * - HEIC/HEIF: uses native Safari decode or full-res WASM decode
 * - Camera RAW (CR3/DNG/ARW/NEF/RAF/...): hydrates remote Drive RAW if needed, then runs
 *   full-resolution WASM demosaic (4096px mobile / 8192px desktop).
 */
export async function resolveBrowserFullResZoomPreview(
  state: BrowserBackendState,
  photo: PhotoRecord
): Promise<ImageDataResponse | null> {
  const sourcePhotoId = photo.parentPhotoId ?? photo.id;
  const cached = getCachedFullRes(sourcePhotoId);
  if (cached) {
    return {
      photoId: photo.id,
      dataUrl: cached.url,
      width: cached.width,
      height: cached.height,
      mimeType: cached.mimeType,
    };
  }

  const inflight = inFlightFullRes.get(sourcePhotoId);
  if (inflight) {
    const res = await inflight;
    return res ? { ...res, photoId: photo.id } : null;
  }

  const work = (async (): Promise<ImageDataResponse | null> => {
    const imported = await state.getImportedMediaAsync(sourcePhotoId);
    if (!imported) return null;

    const ext = getExtLower(photo.fileName);
    const isRaw = RAW_EXTS.has(ext) || imported.previewSource !== undefined;
    const targetMaxEdge = computeFullResUploadMaxDim();

    const { entry: original, cr3FullJpeg, needsGoogleAuth } = await ensureOriginalBlob(
      state,
      photo,
      sourcePhotoId,
      ext
    );
    if (cr3FullJpeg) {
      const display = await createBlobDisplayUrl(cr3FullJpeg.blob, "image/jpeg");
      const width = cr3FullJpeg.width || photo.width || imported.width;
      const height = cr3FullJpeg.height || photo.height || imported.height;
      setCachedFullRes(sourcePhotoId, {
        url: display.url,
        isObjectUrl: display.isObjectUrl,
        width,
        height,
        mimeType: "image/jpeg",
      });
      return {
        photoId: photo.id,
        dataUrl: display.url,
        width,
        height,
        mimeType: "image/jpeg",
        fullResStatus: "ready",
      };
    }
    if (!original) {
      if (needsGoogleAuth) {
        return {
          photoId: photo.id,
          dataUrl: "",
          width: 0,
          height: 0,
          mimeType: "",
          fullResStatus: "needs_google_auth",
        };
      }
      return null;
    }

    const effectiveExt = (original.ext || ext).toLowerCase();
    const isOriginalRaw = RAW_EXTS.has(effectiveExt) || isRaw;

    if (isOriginalRaw) {
      // Instant 2ms full-sensor 6000×4000 / 8192×5464 JPEG extraction for local Canon .CR3!
      if (effectiveExt === "cr3") {
        const extracted = await tryExtractCr3FullJpegFromBlob(original.blob);
        if (extracted) {
          const display = await createBlobDisplayUrl(extracted.blob, "image/jpeg");
          const width = extracted.width || photo.width || imported.width;
          const height = extracted.height || photo.height || imported.height;
          setCachedFullRes(sourcePhotoId, {
            url: display.url,
            isObjectUrl: display.isObjectUrl,
            width,
            height,
            mimeType: "image/jpeg",
          });
          return {
            photoId: photo.id,
            dataUrl: display.url,
            width,
            height,
            mimeType: "image/jpeg",
            fullResStatus: "ready",
          };
        }
      }

      if (!isRawWasmSupported()) return null;
      const profile = detectRawDecodeProfile();
      let decoded = await decodeRawViaWasm({
        photoId: sourcePhotoId,
        mode: "full8",
        maxPreviewEdge: targetMaxEdge,
        fallbackOrientation: imported.orientation ?? 1,
        priority: "high",
        recycleAfter: profile.isMobile,
        skipDataUrl: true,
        loadBytes: () => original.blob.arrayBuffer(),
      });
      if (!decoded && profile.isMobile) {
        decoded = await decodeRawViaWasm({
          photoId: sourcePhotoId,
          mode: "half8",
          maxPreviewEdge: targetMaxEdge,
          fallbackOrientation: imported.orientation ?? 1,
          priority: "high",
          recycleAfter: true,
          skipDataUrl: true,
          loadBytes: () => original.blob.arrayBuffer(),
        });
      }
      if (!decoded) return null;

      let url: string | null = null;
      let isObjectUrl = false;
      if (decoded.blob && decoded.blob.size > 0) {
        const display = await createBlobDisplayUrl(decoded.blob, "image/jpeg");
        url = display.url;
        isObjectUrl = display.isObjectUrl;
      } else if (decoded.dataUrl) {
        url = decoded.dataUrl;
      }
      if (!url) return null;

      const width = decoded.width || photo.width || imported.width;
      const height = decoded.height || photo.height || imported.height;
      setCachedFullRes(sourcePhotoId, {
        url,
        isObjectUrl,
        width,
        height,
        mimeType: "image/jpeg",
      });
      return {
        photoId: photo.id,
        dataUrl: url,
        width,
        height,
        mimeType: "image/jpeg",
        fullResStatus: "ready",
      };
    }

    if (HEIC_EXTS.has(effectiveExt)) {
      const nativeOk = await canBrowserDecodeBlobNatively(original.blob);
      if (nativeOk) {
        const display = await createBlobDisplayUrl(original.blob, "image/heic");
        const width = photo.width || imported.width;
        const height = photo.height || imported.height;
        setCachedFullRes(sourcePhotoId, {
          url: display.url,
          isObjectUrl: display.isObjectUrl,
          width,
          height,
          mimeType: "image/heic",
        });
        return {
          photoId: photo.id,
          dataUrl: display.url,
          width,
          height,
          mimeType: "image/heic",
        };
      }
      const bytes = new Uint8Array(await original.blob.arrayBuffer());
      const decodedHeic = await decodeHeicBytesViaWasm(bytes, targetMaxEdge);
      if (!decodedHeic?.previewDataUrl) return null;
      const width = decodedHeic.width || photo.width || imported.width;
      const height = decodedHeic.height || photo.height || imported.height;
      setCachedFullRes(sourcePhotoId, {
        url: decodedHeic.previewDataUrl,
        isObjectUrl: false,
        width,
        height,
        mimeType: "image/jpeg",
      });
      return {
        photoId: photo.id,
        dataUrl: decodedHeic.previewDataUrl,
        width,
        height,
        mimeType: "image/jpeg",
      };
    }

    // Standard JPEG / PNG / WebP: stream the original full-resolution Blob directly with 0 re-compression!
    const mime = mimeFromExt(effectiveExt, original.blob.type || imported.mimeType);
    const display = await createBlobDisplayUrl(original.blob, mime);
    const width = photo.width || imported.width;
    const height = photo.height || imported.height;
    setCachedFullRes(sourcePhotoId, {
      url: display.url,
      isObjectUrl: display.isObjectUrl,
      width,
      height,
      mimeType: mime,
    });
    return {
      photoId: photo.id,
      dataUrl: display.url,
      width,
      height,
      mimeType: mime,
    };
  })();

  inFlightFullRes.set(sourcePhotoId, work);
  try {
    return await work;
  } catch {
    return null;
  } finally {
    if (inFlightFullRes.get(sourcePhotoId) === work) {
      inFlightFullRes.delete(sourcePhotoId);
    }
  }
}
