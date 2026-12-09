import type { ImageDataResponse, PhotoRecord } from "../../types/darkknight";
import { detectRawDecodeProfile } from "../../engine/deviceProfile";
import {
  extractCr3FullJpegTrackLocation,
  parseCr3Buffer,
} from "../../engine/cr3Parser";
import { computeFullResUploadMaxDim } from "../../engine/hidpi";
import {
  extractOriginalMetadataPacket,
  type OriginalMetadataPacket,
} from "../../engine/metadataPreservation";
import { decodeRawViaWasm, isRawWasmSupported } from "../../engine/rawWasmClient";
import { isJsdomEnv } from "../../engine/previewImageCache";
import {
  downloadDriveFileRangeById,
  downloadDriveRawBytesById,
  extractGoogleDriveFileId,
  listDriveImageFiles,
} from "../googleDriveWebImport";
import { loadPipelineConfig } from "../pipelineConfig";
import {
  getValidGoogleAccessToken,
  invalidateGoogleAccessTokenInRam,
} from "../googleWebAuth";
import { decodeHeicBytesViaWasm } from "./browserHeicDecode";
import {
  loadOriginalMetadataFromIdb,
  loadRawOriginalFromIdb,
  saveOriginalMetadataToIdb,
  saveRawOriginalToIdb,
  type StoredRawOriginalEntry,
} from "./browserIdbCache";
import {
  shouldApplyManualOrientation,
  sniffImageDimensions,
  uint8ArrayToDataUrl,
} from "./browserCr3Import";
import type { BrowserBackendState } from "./browserState";

const RAW_EXTS = new Set([
  "cr3", "cr2", "dng", "nef", "arw", "raf", "orf", "rw2", "pef", "srw",
]);
const HEIC_EXTS = new Set(["heic", "heif", "hif"]);

/** Bounded 2-slot LRU so mobile Safari never accumulates full-resolution object URLs in memory. */
const MAX_FULL_RES_CACHE_ENTRIES = 2;
/** Initial 2 MiB CR3 header slice covers normal `moov` + `XMP` UUID boxes in a single read. */
const CR3_HEADER_SLICE_BYTES = 2_097_152;
/** Hard safety cap when expanding a Canon `.CR3` header read for oversized `moov` boxes (>2 MiB). */
const CR3_MOOV_MAX_CAP_BYTES = 16 * 1024 * 1024;
/** Extra headroom after an expanded `moov` box to also capture an immediately following top-level `uuid(XMP)` box. */
const CR3_POST_MOOV_XMP_HEADROOM_BYTES = 65_536;
/** Tail scan window for Canon `.CR3` `uuid(XMP)` boxes appended after `mdat` by desktop tools. */
const CR3_TAIL_XMP_SCAN_BYTES = 512 * 1024;
/** Adobe XMP UUID in ISOBMFF / Canon CR3: be7acfcb-97a9-42e8-9c71-999491e3afac */
const CR3_XMP_UUID = new Uint8Array([
  0xbe, 0x7a, 0xcf, 0xcb, 0x97, 0xa9, 0x42, 0xe8,
  0x9c, 0x71, 0x99, 0x94, 0x91, 0xe3, 0xaf, 0xac,
]);
/** Export decode ceiling that avoids downscaling 54 MP (9000x6000) / 45 MP (8192x5464) sensors. */
const EXPORT_MAX_DECODE_EDGE = 16_384;

interface CachedFullResEntry {
  url: string;
  isObjectUrl: boolean;
  width: number;
  height: number;
  mimeType: string;
}

const fullResLru = new Map<string, CachedFullResEntry>();
const inFlightFullRes = new Map<string, Promise<ImageDataResponse | null>>();
let inFlightRelink: Promise<void> | null = null;
let lastRelinkAtMs = 0;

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
  inFlightRelink = null;
  lastRelinkAtMs = 0;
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

function readBlobAsArrayBuffer(blob: Blob): Promise<ArrayBuffer> {
  if (typeof blob.arrayBuffer === "function") {
    return blob.arrayBuffer();
  }
  return new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (reader.result instanceof ArrayBuffer) {
        resolve(reader.result);
      } else {
        reject(new Error("Failed to read blob as ArrayBuffer"));
      }
    };
    reader.onerror = () => reject(reader.error ?? new Error("FileReader failed"));
    reader.readAsArrayBuffer(blob);
  });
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

function isAuthExpiredError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /\b401\b|unauthorized|invalid_token|expired/i.test(msg);
}

/**
 * Losslessly injects a minimal 36-byte EXIF APP1 Orientation segment right after JPEG `SOI`
 * (`FF D8`) for bare Canon `.CR3` `trak[0]` JPEGs that omit an APP1 orientation header, so
 * portrait Canon shots decode upright at full 6000×4000 / 8192×5464 resolution with 0 re-encoding.
 */
function ensureJpegBlobOrientation(
  jpegBlob: Blob,
  headBytes: Uint8Array,
  orientation: number
): Blob {
  if (
    !Number.isInteger(orientation) ||
    orientation < 2 ||
    orientation > 8 ||
    !shouldApplyManualOrientation(headBytes, orientation)
  ) {
    return jpegBlob;
  }
  const app1 = new Uint8Array([
    0xff, 0xe1, 0x00, 0x22, // APP1 marker + length (34 bytes)
    0x45, 0x78, 0x69, 0x66, 0x00, 0x00, // "Exif\0\0"
    0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08, // Big-endian TIFF header
    0x00, 0x01, // 1 IFD0 entry
    0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, // Tag 0x0112 Orientation, SHORT, count=1
    0x00, orientation & 0xff, 0x00, 0x00, // Orientation value
    0x00, 0x00, 0x00, 0x00, // Next IFD = 0
  ]);
  const soi = new Uint8Array([0xff, 0xd8]);
  return new Blob([soi, app1, jpegBlob.slice(2)], { type: "image/jpeg" });
}

function orientDims(width: number, height: number, orientation: number): { width: number; height: number } {
  if (orientation >= 5 && orientation <= 8) {
    return { width: height, height: width };
  }
  return { width, height };
}

/**
 * Walks top-level ISOBMFF boxes in an initial Canon `.CR3` prefix read.
 * If a `moov` box begins inside `prefixBytes` and its declared `boxEnd = offset + size`
 * exceeds `prefixBytes.byteLength` (up to `maxCap`), returns `boxEnd` so callers can
 * expand the slice/Range to the full `moov`; otherwise returns `prefixBytes.byteLength`
 * to preserve the fast 1-request path for normal `.CR3` files.
 */
export function computeCr3MoovRangeEnd(
  prefixBytes: Uint8Array,
  maxCap = CR3_MOOV_MAX_CAP_BYTES
): number {
  const len = prefixBytes.byteLength;
  if (len < 16) return len;
  const view = new DataView(prefixBytes.buffer, prefixBytes.byteOffset, len);
  let pos = 0;
  while (pos + 8 <= len) {
    const size32 = view.getUint32(pos, false);
    const type = String.fromCharCode(
      prefixBytes[pos + 4],
      prefixBytes[pos + 5],
      prefixBytes[pos + 6],
      prefixBytes[pos + 7]
    );
    let headerSize = 8;
    let boxSize: number;
    if (size32 === 1) {
      if (pos + 16 > len) break;
      boxSize =
        view.getUint32(pos + 8, false) * 0x100000000 +
        view.getUint32(pos + 12, false);
      headerSize = 16;
    } else if (size32 === 0) {
      break;
    } else {
      boxSize = size32;
    }
    if (!Number.isFinite(boxSize) || boxSize < headerSize) break;
    const boxEnd = pos + boxSize;
    if (type === "moov") {
      if (boxEnd > len && boxEnd <= maxCap) {
        return boxEnd;
      }
      return len;
    }
    if (boxEnd <= pos || boxEnd > len) break;
    pos = boxEnd;
  }
  return len;
}

function matchesCr3XmpUuid(bytes: Uint8Array, offset: number): boolean {
  if (offset < 0 || offset + 16 > bytes.byteLength) return false;
  for (let i = 0; i < 16; i += 1) {
    if (bytes[offset + i] !== CR3_XMP_UUID[i]) return false;
  }
  return true;
}

function isUuidFourCC(bytes: Uint8Array, offset: number): boolean {
  return (
    offset >= 0 &&
    offset + 4 <= bytes.byteLength &&
    bytes[offset] === 0x75 &&
    bytes[offset + 1] === 0x75 &&
    bytes[offset + 2] === 0x69 &&
    bytes[offset + 3] === 0x64
  );
}

/**
 * Scans an arbitrary byte slice (such as the last 512 KiB tail of a `.CR3` after `mdat`)
 * for an ISOBMFF `uuid(be7acfcb-97a9-42e8-9c71-999491e3afac)` XMP box and returns its
 * trimmed UTF-8 XML payload.
 */
function extractCr3UuidXmpFromSlice(bytes: Uint8Array): Uint8Array | null {
  const len = bytes.byteLength;
  if (len < 24) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, len);

  for (let i = len - 16; i >= 8; i -= 1) {
    if (bytes[i] !== 0xbe || bytes[i + 1] !== 0x7a || !matchesCr3XmpUuid(bytes, i)) {
      continue;
    }
    let boxEnd = -1;
    if (isUuidFourCC(bytes, i - 4)) {
      const size32 = view.getUint32(i - 8, false);
      if (size32 === 0) {
        boxEnd = len;
      } else if (size32 >= 24 && i - 8 + size32 <= len) {
        boxEnd = i - 8 + size32;
      }
    } else if (i >= 16 && isUuidFourCC(bytes, i - 12) && view.getUint32(i - 16, false) === 1) {
      const boxSize =
        view.getUint32(i - 8, false) * 0x100000000 + view.getUint32(i - 4, false);
      if (Number.isFinite(boxSize) && boxSize >= 32 && i - 16 + boxSize <= len) {
        boxEnd = i - 16 + boxSize;
      }
    }
    if (boxEnd > i + 16) {
      let payloadEnd = boxEnd;
      while (payloadEnd > i + 16 && bytes[payloadEnd - 1] === 0) {
        payloadEnd -= 1;
      }
      if (payloadEnd > i + 16) {
        return bytes.slice(i + 16, payloadEnd);
      }
    }
  }
  return null;
}

/**
 * Resolves effective EXIF orientation for a Canon `.CR3`: when the catalog record's
 * stored `orientation <= 1` (e.g., pre-v0.80.0 imports), falls back to `CMT1`
 * orientation parsed from the CR3 `moov` header so portrait shots never export sideways.
 */
function resolveCr3EffectiveOrientation(
  orientation: number,
  headerBytes: Uint8Array
): number {
  if (Number.isInteger(orientation) && orientation >= 2 && orientation <= 8) {
    return orientation;
  }
  try {
    const parsed = parseCr3Buffer(headerBytes);
    if (
      parsed.isCr3 &&
      Number.isInteger(parsed.orientation) &&
      parsed.orientation >= 2 &&
      parsed.orientation <= 8
    ) {
      return parsed.orientation;
    }
  } catch {
    // Ignore parse errors and keep caller orientation
  }
  return orientation;
}

async function persistMetadataFromBytes(
  sourcePhotoId: string,
  bytes: Uint8Array,
  fileName?: string
): Promise<void> {
  try {
    const packet = extractOriginalMetadataPacket(bytes, fileName);
    const existing = await loadOriginalMetadataFromIdb(sourcePhotoId);
    const merged: OriginalMetadataPacket = {
      exifTiff: packet.exifTiff ?? existing?.exifTiff ?? null,
      xmpXml: packet.xmpXml ?? existing?.xmpXml ?? null,
      iccProfile: packet.iccProfile ?? existing?.iccProfile ?? null,
      iptcBlock: packet.iptcBlock ?? existing?.iptcBlock ?? null,
    };
    if (merged.exifTiff || merged.xmpXml || merged.iccProfile || merged.iptcBlock) {
      await saveOriginalMetadataToIdb(sourcePhotoId, merged);
    }
  } catch {
    // Best-effort metadata preservation — never fail zoom or export
  }
}

async function persistCr3MetadataPacket(
  sourcePhotoId: string,
  headerBytes: Uint8Array,
  track0HeadBytes: Uint8Array | null,
  fileName?: string,
  rawBlob?: Blob | null
): Promise<void> {
  try {
    const packet = extractOriginalMetadataPacket(headerBytes, fileName);
    if (!packet.iccProfile && track0HeadBytes && track0HeadBytes.byteLength > 16) {
      const trackPacket = extractOriginalMetadataPacket(track0HeadBytes, "track0.jpg");
      if (trackPacket.iccProfile) {
        packet.iccProfile = trackPacket.iccProfile;
      }
    }
    if (!packet.xmpXml && rawBlob && rawBlob.size > headerBytes.byteLength) {
      const tailLen = Math.min(
        CR3_TAIL_XMP_SCAN_BYTES,
        rawBlob.size - headerBytes.byteLength
      );
      if (tailLen >= 24) {
        const tailBytes = new Uint8Array(
          await readBlobAsArrayBuffer(rawBlob.slice(rawBlob.size - tailLen, rawBlob.size))
        );
        packet.xmpXml = extractCr3UuidXmpFromSlice(tailBytes);
      }
    }
    const existing = await loadOriginalMetadataFromIdb(sourcePhotoId);
    const merged: OriginalMetadataPacket = {
      exifTiff: packet.exifTiff ?? existing?.exifTiff ?? null,
      xmpXml: packet.xmpXml ?? existing?.xmpXml ?? null,
      iccProfile: packet.iccProfile ?? existing?.iccProfile ?? null,
      iptcBlock: packet.iptcBlock ?? existing?.iptcBlock ?? null,
    };
    if (merged.exifTiff || merged.xmpXml || merged.iccProfile || merged.iptcBlock) {
      await saveOriginalMetadataToIdb(sourcePhotoId, merged);
    }
  } catch {
    // Best-effort metadata preservation
  }
}

/**
 * Fast-path full-sensor JPEG extractor for Canon `.CR3` on Google Drive:
 * Fetches ONLY the 2 MB `moov` header (expanding dynamically if `moov > 2 MiB`) +
 * the exact 2–5 MB full-resolution `trak[0]` JPEG (6000×4000 / 8192×5464) via HTTP Range
 * (~10× faster than downloading a 35 MB `.CR3` and 0 WASM demosaic wait / 0 4096px downsampling!),
 * while persisting full CR3 EXIF/GPS/XMP/ICC without clobbering existing IDB metadata.
 */
async function tryRangeFetchCr3FullJpegFromDrive(
  driveId: string,
  token: string,
  orientation: number,
  sourcePhotoId: string,
  fileName?: string
): Promise<{ blob: Blob; width: number; height: number } | null> {
  try {
    const headerBuf = await downloadDriveFileRangeById(
      driveId,
      token,
      0,
      CR3_HEADER_SLICE_BYTES - 1
    );
    let headerBytes = new Uint8Array(headerBuf);
    const moovRangeEnd = computeCr3MoovRangeEnd(headerBytes);
    if (moovRangeEnd > headerBytes.byteLength) {
      const expandedEnd = Math.min(
        CR3_MOOV_MAX_CAP_BYTES,
        moovRangeEnd + CR3_POST_MOOV_XMP_HEADROOM_BYTES
      );
      const extraBuf = await downloadDriveFileRangeById(
        driveId,
        token,
        headerBytes.byteLength,
        expandedEnd - 1
      );
      const extraBytes = new Uint8Array(extraBuf);
      if (extraBytes.byteLength > 0) {
        const combined = new Uint8Array(headerBytes.byteLength + extraBytes.byteLength);
        combined.set(headerBytes, 0);
        combined.set(extraBytes, headerBytes.byteLength);
        headerBytes = combined;
      }
    }
    const loc = extractCr3FullJpegTrackLocation(headerBytes);
    if (!loc || loc.offset <= 0 || loc.size < 50_000) {
      await persistCr3MetadataPacket(sourcePhotoId, headerBytes, null, fileName);
      return null;
    }
    const jpegBuf = await downloadDriveFileRangeById(
      driveId,
      token,
      loc.offset,
      loc.offset + loc.size - 1
    );
    const jpegBytes = new Uint8Array(jpegBuf);
    if (!isValidJpegPrefix(jpegBytes)) {
      await persistCr3MetadataPacket(sourcePhotoId, headerBytes, null, fileName);
      return null;
    }
    const headBytes = jpegBytes.subarray(0, Math.min(jpegBytes.byteLength, 65_536));
    await persistCr3MetadataPacket(sourcePhotoId, headerBytes, headBytes, fileName);
    const dims = sniffImageDimensions(jpegBytes);
    const rawW = dims?.width || loc.width || 0;
    const rawH = dims?.height || loc.height || 0;
    if (Math.max(rawW, rawH) < 2000) return null;
    const effectiveOrientation = resolveCr3EffectiveOrientation(orientation, headerBytes);
    const oriented = orientDims(rawW, rawH, effectiveOrientation);
    const rawBlob = new Blob([jpegBytes], { type: "image/jpeg" });
    return {
      blob: ensureJpegBlobOrientation(rawBlob, headBytes, effectiveOrientation),
      width: oriented.width,
      height: oriented.height,
    };
  } catch (err) {
    if (isAuthExpiredError(err)) throw err;
    return null;
  }
}

/**
 * Instant (2ms) full-sensor JPEG slicer for a Canon `.CR3` already stored in IndexedDB.
 */
async function tryExtractCr3FullJpegFromBlob(
  rawBlob: Blob,
  orientation: number,
  sourcePhotoId: string,
  fileName?: string
): Promise<{ blob: Blob; width: number; height: number } | null> {
  try {
    const headerLen = Math.min(rawBlob.size, CR3_HEADER_SLICE_BYTES);
    if (headerLen < 64) return null;
    let headerBytes = new Uint8Array(await readBlobAsArrayBuffer(rawBlob.slice(0, headerLen)));
    const moovRangeEnd = computeCr3MoovRangeEnd(headerBytes);
    if (moovRangeEnd > headerBytes.byteLength && rawBlob.size > headerBytes.byteLength) {
      const expandedEnd = Math.min(
        rawBlob.size,
        Math.min(CR3_MOOV_MAX_CAP_BYTES, moovRangeEnd + CR3_POST_MOOV_XMP_HEADROOM_BYTES)
      );
      headerBytes = new Uint8Array(await readBlobAsArrayBuffer(rawBlob.slice(0, expandedEnd)));
    }
    const loc = extractCr3FullJpegTrackLocation(headerBytes);
    if (!loc || loc.offset <= 0 || loc.offset + loc.size > rawBlob.size) {
      await persistCr3MetadataPacket(sourcePhotoId, headerBytes, null, fileName, rawBlob);
      return null;
    }
    const jpegBlob = rawBlob.slice(loc.offset, loc.offset + loc.size, "image/jpeg");
    const headBytes = new Uint8Array(
      await readBlobAsArrayBuffer(jpegBlob.slice(0, Math.min(jpegBlob.size, 65_536)))
    );
    if (!isValidJpegPrefix(headBytes)) {
      await persistCr3MetadataPacket(sourcePhotoId, headerBytes, null, fileName, rawBlob);
      return null;
    }
    await persistCr3MetadataPacket(sourcePhotoId, headerBytes, headBytes, fileName, rawBlob);
    const dims = sniffImageDimensions(headBytes);
    const rawW = dims?.width || loc.width || 0;
    const rawH = dims?.height || loc.height || 0;
    if (Math.max(rawW, rawH) < 2000) return null;
    const effectiveOrientation = resolveCr3EffectiveOrientation(orientation, headerBytes);
    const oriented = orientDims(rawW, rawH, effectiveOrientation);
    return {
      blob: ensureJpegBlobOrientation(jpegBlob, headBytes, effectiveOrientation),
      width: oriented.width,
      height: oriented.height,
    };
  } catch {
    return null;
  }
}

/**
 * Self-heals `sourceUid` (`gdrive:<id>`) for existing Google Drive catalog photos whose
 * `sourceUid` was previously stripped on reload by an older storage sanitizer.
 * Lists the configured Drive folder once (`pageSize: 1000`), matches all unlinked Drive
 * photos by `fileName|fileSize` (or `fileName`), and persists the repaired `sourceUid`s.
 */
async function relinkMissingDriveSourceUids(
  state: BrowserBackendState,
  token: string
): Promise<void> {
  if (inFlightRelink) {
    await inFlightRelink;
    return;
  }
  const now = Date.now();
  if (now - lastRelinkAtMs < 10_000) return;
  lastRelinkAtMs = now;

  const job = (async () => {
    const cfg = loadPipelineConfig(false);
    const driveSrc = cfg.sources.find((s) => s.kind === "google_drive");
    const folderName = driveSrc?.driveFolderName?.trim() || "image.canon";
    const listed = await listDriveImageFiles({
      accessToken: token,
      folderName,
      preferRaw: false,
      pageSize: 1000,
    });
    if (listed.files.length === 0) return;

    const byNameSize = new Map<string, string>();
    const byName = new Map<string, string>();
    for (const f of listed.files) {
      const lower = f.name.trim().toLowerCase();
      if (!lower || !f.id) continue;
      if (f.size > 0) byNameSize.set(`${lower}|${Math.round(f.size)}`, f.id);
      if (!byName.has(lower)) byName.set(lower, f.id);
    }

    let repaired = 0;
    for (const p of state.catalog) {
      if (p.folderPath !== "Google Drive" || extractGoogleDriveFileId(p)) continue;
      const lower = (p.fileName || "").trim().toLowerCase();
      if (!lower) continue;
      const matchedId =
        (p.fileSize > 0 ? byNameSize.get(`${lower}|${Math.round(p.fileSize)}`) : undefined) ??
        byName.get(lower);
      if (matchedId) {
        p.sourceUid = `gdrive:${matchedId}`;
        repaired += 1;
      }
    }
    if (repaired > 0) {
      state.persist();
    }
  })();

  inFlightRelink = job;
  try {
    await job;
  } finally {
    if (inFlightRelink === job) inFlightRelink = null;
  }
}

async function ensureOriginalBlob(
  state: BrowserBackendState,
  photo: PhotoRecord,
  sourcePhotoId: string,
  ext: string,
  orientation: number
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
  let driveId = extractGoogleDriveFileId(photo);
  const isGoogleDrivePhoto = Boolean(driveId) || photo.folderPath === "Google Drive";
  if (!isGoogleDrivePhoto) return { entry: null, needsGoogleAuth: false };

  const token = getValidGoogleAccessToken();
  if (!token) return { entry: null, needsGoogleAuth: true };

  // Self-heal missing sourceUid for existing Google Drive photos in one Drive listing call
  if (!driveId) {
    try {
      await relinkMissingDriveSourceUids(state, token);
      const liveRec = state.catalog.find((p) => p.id === sourcePhotoId) ?? photo;
      driveId = extractGoogleDriveFileId(liveRec);
    } catch (err) {
      if (isAuthExpiredError(err)) {
        invalidateGoogleAccessTokenInRam("Google session expired — tap Sign in for HD", token);
        return { entry: null, needsGoogleAuth: true };
      }
    }
    if (!driveId) return { entry: null, needsGoogleAuth: false };
  }

  // Canon .CR3 ultra-fast path: Range-fetch ONLY the 2–5 MB full-resolution 6000×4000 / 8192×5464
  // embedded JPEG track instead of downloading a 35 MB RAW + waiting 6s for WASM demosaic!
  if (ext === "cr3") {
    try {
      const fastJpeg = await tryRangeFetchCr3FullJpegFromDrive(
        driveId,
        token,
        orientation,
        sourcePhotoId,
        photo.fileName
      );
      if (fastJpeg) {
        return { entry: null, cr3FullJpeg: fastJpeg, needsGoogleAuth: false };
      }
    } catch (err) {
      if (isAuthExpiredError(err)) {
        invalidateGoogleAccessTokenInRam("Google session expired — tap Sign in for HD", token);
        return { entry: null, needsGoogleAuth: true };
      }
    }
  }

  let buf: ArrayBuffer;
  try {
    buf = await downloadDriveRawBytesById(driveId, token);
  } catch (err) {
    if (isAuthExpiredError(err)) {
      invalidateGoogleAccessTokenInRam("Google session expired — tap Sign in for HD", token);
      return { entry: null, needsGoogleAuth: true };
    }
    throw err;
  }
  if (!buf || buf.byteLength === 0) return { entry: null, needsGoogleAuth: false };
  await persistMetadataFromBytes(sourcePhotoId, new Uint8Array(buf), photo.fileName);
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
  photo: PhotoRecord,
  options?: { forExport?: boolean }
): Promise<ImageDataResponse | null> {
  const sourcePhotoId = photo.parentPhotoId ?? photo.id;
  const forExport = Boolean(options?.forExport);
  const cached = getCachedFullRes(sourcePhotoId);
  const photoMaxDim = Math.max(photo.width || 0, photo.height || 0);
  const cachedWasCappedForZoom =
    forExport &&
    Boolean(cached) &&
    photoMaxDim > 0 &&
    Math.max(cached!.width, cached!.height) < photoMaxDim;
  if (cached && !cachedWasCappedForZoom) {
    return {
      photoId: photo.id,
      dataUrl: cached.url,
      width: cached.width,
      height: cached.height,
      mimeType: cached.mimeType,
    };
  }

  const inflightKey = forExport ? `${sourcePhotoId}:export` : sourcePhotoId;
  const inflight = inFlightFullRes.get(inflightKey);
  if (inflight) {
    const res = await inflight;
    return res ? { ...res, photoId: photo.id } : null;
  }

  const work = (async (): Promise<ImageDataResponse | null> => {
    const imported = await state.getImportedMediaAsync(sourcePhotoId);
    if (!imported) return null;

    const ext = getExtLower(photo.fileName);
    const isRaw = RAW_EXTS.has(ext) || imported.previewSource !== undefined;
    const targetMaxEdge = forExport ? EXPORT_MAX_DECODE_EDGE : computeFullResUploadMaxDim();

    const { entry: original, cr3FullJpeg, needsGoogleAuth } = await ensureOriginalBlob(
      state,
      photo,
      sourcePhotoId,
      ext,
      imported.orientation ?? 1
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
      // Preserves 100% WYSIWYG Preview-vs-Export color parity: if preview already fell back to
      // WASM `rawler` (e.g. a CR3 without valid trak[0] or legacy cache), export via WASM too.
      const previewUsesWasmRaw =
        imported.previewSource === "wasm-raw-half8" ||
        imported.previewSource === "wasm-raw-full8";
      if (effectiveExt === "cr3" && !previewUsesWasmRaw) {
        const extracted = await tryExtractCr3FullJpegFromBlob(
          original.blob,
          imported.orientation ?? 1,
          sourcePhotoId,
          photo.fileName
        );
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

  inFlightFullRes.set(inflightKey, work);
  try {
    return await work;
  } catch {
    return null;
  } finally {
    if (inFlightFullRes.get(inflightKey) === work) {
      inFlightFullRes.delete(inflightKey);
    }
  }
}
