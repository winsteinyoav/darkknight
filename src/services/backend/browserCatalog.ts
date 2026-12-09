import {
  ExportFormat,
  ImageDataResponse,
  ImportFolderResult,
  ListPhotosFilter,
  PhotoRecord,
  SmartCollectionRecord,
  SuperResolutionOptions,
  SuperResolutionResult,
  createDefaultEditSettings,
  hasEdits,
  normalizeKeywordTag,
  normalizeKeywordsList,
} from "../../types/darkknight";
import { createBrowserExportMethods } from "./browserExport";
import {
  BrowserPhotoMutationMethods,
  createBrowserPhotoMutationMethods,
} from "./browserPhotoMutations";
import { runBrowserEnhancePhotoSuperRes } from "./browserSuperRes";
import {
  ImportedMediaEntry,
  readFileAsUint8Array,
} from "./browserCr3Import";
import { decodeSingleBrowserFile } from "./browserFileDecode";
import { resolveBrowserFullResZoomPreview } from "./browserFullResZoom";
import { detectEffectiveExtensionFromBytes } from "./browserMediaResize";
import {
  deleteRawOriginalFromIdb,
  getImportedThumbLruForMediaProxy,
  loadImportedMediaByIdFromIdb,
  loadOriginalMetadataFromIdb,
  loadRawOriginalFromIdb,
  saveOriginalMetadataToIdb,
  saveRawOriginalToIdb,
} from "./browserIdbCache";
import {
  extractOriginalMetadataPacket,
  type OriginalMetadataPacket,
} from "../../engine/metadataPreservation";
import { extractCr3FullJpegTrackLocation } from "../../engine/cr3Parser";
import {
  decodeRawViaWasm,
  isRawWasmSupported,
  prioritizeRawWasmPhoto,
} from "../../engine/rawWasmClient";
import { isJsdomEnv } from "../../engine/previewImageCache";
import { isPhotoRememberedDiscarded } from "../discardMemory";
import { getDriveFileMeta } from "../driveFileMeta";
import { getFileContentHash } from "../googleDriveWebImport";
import { lookupProcessedPhoto } from "../processedLedger";
import {
  dedupePreferCr3Batch,
  getMediaFormatRank,
  normalizeMediaStem,
} from "../rawPairDedupe";
export {
  MAX_IMPORTED_MEDIA_RAM_ENTRIES,
  getImportedMediaCacheStats,
} from "./browserCr3Import";
export type { ImportedMediaCacheStats } from "./browserCr3Import";
import type { BrowserBackendState } from "./browserState";
import { evaluateSmartCollection } from "./browserXmp";
import {
  D14ListPhotosFilter,
  hasMetadataFacetFilter,
  matchesMetadataFacets,
} from "../../store/catalogMetadataFacets";
import {
  BackendService,
  cloneRecord,
  generateUuid,
  loadDemoGalleryModule,
  resolveDemoSpecId,
} from "./types";

const RAW_BROWSER_IMPORT_EXTS = new Set([
  "cr3", "cr2", "dng", "nef", "arw", "raf", "orf", "rw2", "pef", "srw",
]);
const SUPPORTED_BROWSER_IMPORT_EXTS = new Set([
  ...RAW_BROWSER_IMPORT_EXTS,
  "jpg", "jpeg", "png", "webp", "heic", "heif", "hif",
]);

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/** Pure-JS FIPS 180-4 SHA-256 fallback for insecure HTTP / jsdom contexts without `crypto.subtle`. */
export function sha256HexPureJs(data: Uint8Array): string {
  const len = data.byteLength;
  const padLen = ((len + 9 + 63) >> 6) << 6;
  const padded = new Uint8Array(padLen);
  padded.set(data);
  padded[len] = 0x80;
  const bitLenHi = Math.floor((len * 8) / 0x100000000);
  const bitLenLo = (len * 8) >>> 0;
  const view = new DataView(padded.buffer);
  view.setUint32(padLen - 8, bitLenHi, false);
  view.setUint32(padLen - 4, bitLenLo, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < padLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 =
        ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^
        ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^
        (w[i - 15] >>> 3);
      const s1 =
        ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^
        ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^
        (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((v) => v.toString(16).padStart(8, "0"))
    .join("");
}

/** Computes `sha256:<hex>` using native WebCrypto `crypto.subtle` with pure-JS fallback. */
export async function computeSha256ContentHash(bytes: Uint8Array): Promise<string> {
  const subtle = typeof globalThis !== "undefined" ? globalThis.crypto?.subtle : undefined;
  if (subtle && typeof subtle.digest === "function") {
    try {
      const buf =
        bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
          ? (bytes.buffer as ArrayBuffer)
          : bytes.slice().buffer;
      const digest = await subtle.digest("SHA-256", buf);
      const out = new Uint8Array(digest);
      let hex = "";
      for (let i = 0; i < out.length; i += 1) {
        hex += out[i].toString(16).padStart(2, "0");
      }
      return `sha256:${hex}`;
    } catch {
      // Fall through cleanly to pure-JS SHA-256
    }
  }
  return `sha256:${sha256HexPureJs(bytes)}`;
}

const RAW_PAIR_WINDOW_MS = 24 * 60 * 60 * 1000;

function extractCaptureDay(iso?: string | null): string | null {
  const raw = (iso ?? "").trim();
  if (!raw) return null;
  const normalized = /^\d{4}:\d{2}:\d{2}\s/.test(raw)
    ? `${raw.slice(0, 4)}-${raw.slice(5, 7)}-${raw.slice(8, 10)}`
    : raw.slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(normalized) ? normalized : null;
}

function isSameCaptureDayOrWithin24h(a?: string | null, b?: string | null): boolean {
  const dayA = extractCaptureDay(a);
  const dayB = extractCaptureDay(b);
  if (dayA && dayB && dayA === dayB) return true;
  const msA = a ? Date.parse(a) : NaN;
  const msB = b ? Date.parse(b) : NaN;
  if (Number.isFinite(msA) && Number.isFinite(msB)) {
    return Math.abs(msA - msB) <= RAW_PAIR_WINDOW_MS;
  }
  return false;
}

function isRawCatalogPhoto(photo: PhotoRecord): boolean {
  const fmt = (photo.format || "").trim().toLowerCase();
  return RAW_BROWSER_IMPORT_EXTS.has(fmt) || getMediaFormatRank(photo.fileName) >= 2;
}

function isRasterCatalogPhoto(photo: PhotoRecord): boolean {
  return !isRawCatalogPhoto(photo) && getMediaFormatRank(photo.fileName) === 1;
}

const wasmUpgradeInFlight = new Set<string>();

/**
 * Sprint 1 (v0.81.0) WYSIWYG Parity Gate:
 * Local Canon `.CR3` files with a valid embedded full-resolution `trak[0]` JPEG export directly
 * from that same Canon ISP JPEG at full sensor resolution (up to 54 MP). Overwriting their
 * Develop preview with a differently-colored WASM `rawler` demosaic caused Preview-vs-Export
 * color mismatch! Only schedule WASM `rawler` for `.CR3` if `trak[0]` extraction failed, and
 * for non-CR3 RAW formats (`NEF`/`ARW`/`DNG`/`RAF`/etc.) that lack a full-res embedded JPEG.
 */
export function shouldScheduleWasmRawUpgradeForPhoto(
  ext: string,
  mimeType: string,
  hasCr3FullJpegTrack: boolean
): boolean {
  const normExt = ext.trim().toLowerCase();
  if (normExt === "cr3" && mimeType !== "image/svg+xml" && hasCr3FullJpegTrack) {
    return false;
  }
  return RAW_BROWSER_IMPORT_EXTS.has(normExt);
}

function scheduleWasmRawUpgrade(
  state: BrowserBackendState,
  photoId: string,
  fallbackOrientation: number,
  priority: "high" | "normal" = "normal"
): void {
  if (!isRawWasmSupported()) return;
  if (wasmUpgradeInFlight.has(photoId)) {
    if (priority === "high") prioritizeRawWasmPhoto(photoId);
    return;
  }
  wasmUpgradeInFlight.add(photoId);
  void decodeRawViaWasm({
    photoId,
    fallbackOrientation,
    priority,
    loadBytes: async () => {
      const stored = await loadRawOriginalFromIdb(photoId);
      return stored ? stored.blob.arrayBuffer() : null;
    },
  })
    .then(async (decoded) => {
      if (!decoded?.dataUrl) return;
      if (!state.catalog.some((p) => p.id === photoId)) return;
      const existing = await state.getImportedMediaAsync(photoId);
      if (!existing) return;
      const previewSource =
        decoded.mode === "full8" ? "wasm-raw-full8" : "wasm-raw-half8";
      const wasPlaceholder = existing.mimeType === "image/svg+xml";
      const nextThumb = wasPlaceholder
        ? decoded.dataUrl
        : existing.thumbnailDataUrl;
      await state.setImportedMedia(photoId, {
        ...existing,
        previewDataUrl: decoded.dataUrl,
        thumbnailDataUrl: nextThumb,
        width: decoded.width || existing.width,
        height: decoded.height || existing.height,
        mimeType: "image/jpeg",
        previewSource,
        asShotKelvin: decoded.meta.asShotKelvin || existing.asShotKelvin,
      });
      if (wasPlaceholder && decoded.width > 0 && decoded.height > 0) {
        const rec = state.catalog.find((p) => p.id === photoId);
        if (rec) {
          rec.width = decoded.width;
          rec.height = decoded.height;
          state.persist();
        }
      }
      if (typeof window !== "undefined") {
        window.dispatchEvent(
          new CustomEvent("dk-wasm-preview-ready", {
            detail: {
              photoId,
              dataUrl: decoded.dataUrl,
              width: decoded.width || existing.width,
              height: decoded.height || existing.height,
              mimeType: "image/jpeg",
              previewSource,
              upgradeThumbnail: wasPlaceholder,
            },
          })
        );
      }
    })
    .catch(() => {})
    .finally(() => {
      wasmUpgradeInFlight.delete(photoId);
    });
}

function getExtensionLower(fileName: string): string {
  const dot = fileName.lastIndexOf(".");
  if (dot < 0 || dot === fileName.length - 1) return "";
  return fileName.slice(dot + 1).toLowerCase();
}

async function resolveImportedMediaAsync(
  state: BrowserBackendState,
  photo: PhotoRecord
): Promise<ImportedMediaEntry | null> {
  const direct = await state.getImportedMediaAsync(photo.id);
  if (direct) return direct;
  if (photo.parentPhotoId) {
    return state.getImportedMediaAsync(photo.parentPhotoId);
  }
  return null;
}

export { formatBatchExportFilename, triggerBrowserDownload } from "./browserExport";

export function applyFilterAndSort(
  records: PhotoRecord[],
  filter?: D14ListPhotosFilter,
  collectionMemberSet?: Set<string> | null,
  smartCollection?: SmartCollectionRecord | null
): PhotoRecord[] {
  let list = records.slice();

  if (filter) {
    if (filter.collectionId && filter.collectionId.length > 0) {
      list = collectionMemberSet
        ? list.filter((p) => collectionMemberSet.has(p.id))
        : [];
    }
    if (filter.smartCollectionId && filter.smartCollectionId.length > 0) {
      list = smartCollection
        ? list.filter((p) => evaluateSmartCollection(p, smartCollection))
        : [];
    }
    if (filter.keyword && filter.keyword.trim().length > 0) {
      const kwTarget = normalizeKeywordTag(filter.keyword);
      list = list.filter((p) =>
        normalizeKeywordsList(p.keywords).includes(kwTarget)
      );
    }
    if (filter.minRating != null && filter.minRating > 0) {
      list = list.filter((p) => p.rating >= filter.minRating!);
    }
    if (filter.flag && filter.flag !== "all") {
      list = list.filter((p) => p.flag === filter.flag);
    }
    if (filter.colorLabel && filter.colorLabel !== "all") {
      list = list.filter((p) => p.colorLabel === filter.colorLabel);
    }
    if (filter.folderPath) {
      list = list.filter((p) => p.folderPath === filter.folderPath);
    }
    if (filter.searchQuery && filter.searchQuery.trim().length > 0) {
      const q = filter.searchQuery.trim().toLowerCase();
      list = list.filter(
        (p) =>
          p.fileName.toLowerCase().includes(q) ||
          (p.copyName ? p.copyName.toLowerCase().includes(q) : false)
      );
    }
    if (hasMetadataFacetFilter(filter)) {
      list = list.filter((p) => matchesMetadataFacets(p, filter));
    }
  }

  // Ordered by COALESCE(capturedAt, importedAt) DESC, fileName ASC, master before virtual copies
  list.sort((a, b) => {
    const aDate = a.capturedAt ?? a.importedAt;
    const bDate = b.capturedAt ?? b.importedAt;
    if (aDate !== bDate) return bDate.localeCompare(aDate);
    if (a.fileName !== b.fileName) return a.fileName.localeCompare(b.fileName);
    if (a.isVirtualCopy !== b.isVirtualCopy) return a.isVirtualCopy ? 1 : -1;
    const aCopy = a.copyName ?? "";
    const bCopy = b.copyName ?? "";
    if (aCopy !== bCopy) return aCopy.localeCompare(bCopy);
    return a.importedAt.localeCompare(b.importedAt);
  });

  return list;
}

export type BrowserCatalogMethods = BrowserPhotoMutationMethods &
  Pick<
    BackendService,
    | "isDesktopRuntime"
    | "importFolder"
    | "importBrowserFiles"
    | "listPhotos"
    | "getPhotoThumbnail"
    | "getPhotoPreview"
    | "getPhotoFullResPreview"
    | "getPhotoOriginalMetadata"
    | "exportPhoto"
    | "pickImportFolder"
    | "pickExportPath"
    | "pickExportDirectory"
    | "loadDemoGallery"
    | "exportBatch"
    | "enhancePhotoSuperRes"
  >;

export function createBrowserCatalogMethods(
  state: BrowserBackendState
): BrowserCatalogMethods {
  const exportMethods = createBrowserExportMethods(state);
  const mutationMethods = createBrowserPhotoMutationMethods(state);
  // Serialize overlapping importBrowserFiles calls so parallel Drive workers or double-tapped
  // local picks NEVER race past dedupe and insert duplicate catalog rows or IDB blobs!
  let importQueueChain: Promise<void> = Promise.resolve();
  let inFlightDemoLoad: Promise<ImportFolderResult> | null = null;

  return {
    ...exportMethods,
    ...mutationMethods,

    isDesktopRuntime() {
      return false;
    },

    async importFolder(_folderPath: string): Promise<ImportFolderResult> {
      return this.loadDemoGallery();
    },

    async importBrowserFiles(
      files: File[] | FileList
    ): Promise<ImportFolderResult> {
      const rawList = Array.from(files ?? []);
      let out!: ImportFolderResult;
      const run = importQueueChain.then(async () => {
        out = await (async (): Promise<ImportFolderResult> => {
      const { selected: dedupedList } = dedupePreferCr3Batch(
        rawList,
        (f) => (f && typeof f.name === "string" ? f.name : "")
      );
      // Import strictly oldest-to-newest (lastModified ascending, natural numeric filename tie-break)
      const fileList = [...dedupedList].sort((a, b) => {
        const ta = typeof a?.lastModified === "number" && a.lastModified > 0 ? a.lastModified : 0;
        const tb = typeof b?.lastModified === "number" && b.lastModified > 0 ? b.lastModified : 0;
        if (ta !== tb) {
          if (ta === 0) return 1;
          if (tb === 0) return -1;
          return ta - tb;
        }
        return (a?.name ?? "").localeCompare(b?.name ?? "", undefined, {
          numeric: true,
          sensitivity: "base",
        });
      });
      await state.ensureInitialized();
      const added: PhotoRecord[] = [];
      let skippedCount = 0;

      // Exact in-catalog dedupe index so repeated/overlapping syncs NEVER create duplicate photos!
      const existingBySourceUid = new Set<string>();
      const existingByContentHash = new Set<string>();
      const existingByNameSize = new Set<string>();
      const existingByNameCapture = new Set<string>();
      // Cross-batch RAW+JPEG pairing indexes: normalizedStem|YYYY-MM-DD + normalizedStem bucket (±24h)
      const catalogByStem = new Map<string, PhotoRecord[]>();
      const catalogByStemDay = new Map<string, PhotoRecord[]>();
      const indexCatalogStem = (p: PhotoRecord) => {
        if (p.isVirtualCopy) return;
        const stem = normalizeMediaStem(p.fileName);
        if (!stem) return;
        const byStem = catalogByStem.get(stem) ?? [];
        byStem.push(p);
        catalogByStem.set(stem, byStem);
        const day = extractCaptureDay(p.capturedAt);
        if (day) {
          const key = `${stem}|${day}`;
          const byDay = catalogByStemDay.get(key) ?? [];
          byDay.push(p);
          catalogByStemDay.set(key, byDay);
        }
      };
      const unindexCatalogStem = (p: PhotoRecord) => {
        const stem = normalizeMediaStem(p.fileName);
        if (!stem) return;
        const byStem = catalogByStem.get(stem);
        if (byStem) {
          const next = byStem.filter((x) => x.id !== p.id);
          if (next.length > 0) catalogByStem.set(stem, next);
          else catalogByStem.delete(stem);
        }
        const day = extractCaptureDay(p.capturedAt);
        if (day) {
          const key = `${stem}|${day}`;
          const byDay = catalogByStemDay.get(key);
          if (byDay) {
            const next = byDay.filter((x) => x.id !== p.id);
            if (next.length > 0) catalogByStemDay.set(key, next);
            else catalogByStemDay.delete(key);
          }
        }
      };
      const findStemCandidates = (stem: string, capturedAt: string | null): PhotoRecord[] => {
        const day = extractCaptureDay(capturedAt);
        const exactDay = day ? catalogByStemDay.get(`${stem}|${day}`) : undefined;
        const allForStem = catalogByStem.get(stem);
        if (!allForStem || allForStem.length === 0) return [];
        const seen = new Set<string>();
        const out: PhotoRecord[] = [];
        for (const p of exactDay ?? []) {
          if (!seen.has(p.id)) {
            seen.add(p.id);
            out.push(p);
          }
        }
        for (const p of allForStem) {
          if (!seen.has(p.id) && isSameCaptureDayOrWithin24h(p.capturedAt, capturedAt)) {
            seen.add(p.id);
            out.push(p);
          }
        }
        return out;
      };

      for (const p of state.catalog) {
        if (p.sourceUid) existingBySourceUid.add(p.sourceUid);
        if (p.contentHash) existingByContentHash.add(p.contentHash.trim().toLowerCase());
        const lower = (p.fileName || "").trim().toLowerCase();
        if (lower && p.fileSize > 0) existingByNameSize.add(`${lower}|${Math.round(p.fileSize)}`);
        if (lower && p.capturedAt) existingByNameCapture.add(`${lower}|${p.capturedAt}`);
        indexCatalogStem(p);
      }

      for (const file of fileList) {
        if (!file || typeof file.name !== "string") {
          skippedCount++;
          continue;
        }
        const ext = getExtensionLower(file.name);
        if (!SUPPORTED_BROWSER_IMPORT_EXTS.has(ext)) {
          skippedCount++;
          continue;
        }

        const driveMeta = getDriveFileMeta(file);
        const trustedContentHash = getFileContentHash(file);
        const lowerName = file.name.trim().toLowerCase();
        const preFileSize = driveMeta?.realFileSize ?? file.size;
        if (driveMeta?.sourceUid && existingBySourceUid.has(driveMeta.sourceUid)) {
          skippedCount++;
          continue;
        }
        if (trustedContentHash && existingByContentHash.has(trustedContentHash)) {
          skippedCount++;
          continue;
        }
        if (preFileSize > 0 && existingByNameSize.has(`${lowerName}|${Math.round(preFileSize)}`)) {
          skippedCount++;
          continue;
        }

        const bytes = await readFileAsUint8Array(file);
        const contentHash = trustedContentHash ?? (await computeSha256ContentHash(bytes));
        if (existingByContentHash.has(contentHash)) {
          skippedCount++;
          continue;
        }

        const effectiveExt = detectEffectiveExtensionFromBytes(bytes, ext);
        const format = effectiveExt === "jpg" ? "jpeg" : effectiveExt;

        const isRawFile = RAW_BROWSER_IMPORT_EXTS.has(effectiveExt);
        const decoded = await decodeSingleBrowserFile(file, bytes, ext, effectiveExt);
        const {
          width,
          height,
          exif,
          previewDataUrl,
          thumbnailDataUrl,
          mimeType,
          fallbackOrientation,
        } = decoded;
        let capturedAt = decoded.capturedAt;
        let capturedAtSource = decoded.capturedAtSource;

        const effectiveFileSize =
          driveMeta && driveMeta.realFileSize > 0
            ? driveMeta.realFileSize
            : file.size > 0
              ? file.size
              : bytes.byteLength;
        if (
          (effectiveFileSize > 0 &&
            existingByNameSize.has(`${lowerName}|${Math.round(effectiveFileSize)}`)) ||
          (capturedAt && existingByNameCapture.has(`${lowerName}|${capturedAt}`))
        ) {
          skippedCount++;
          continue;
        }

        // Cross-batch RAW+JPEG pairing (S2-2)
        const incomingStem = normalizeMediaStem(file.name);
        let upgradedTarget: PhotoRecord | null = null;
        if (incomingStem) {
          const sameDaySiblings = findStemCandidates(incomingStem, capturedAt);
          // Case A: Late-arriving JPEG/HEIC/PNG/WEBP when same-day RAW is already in catalog -> skip JPEG
          if (!isRawFile && getMediaFormatRank(file.name) === 1) {
            if (sameDaySiblings.some((p) => isRawCatalogPhoto(p))) {
              skippedCount++;
              continue;
            }
          }
          // Case B: Late-arriving RAW when unreviewed (flag === "none", no manual edits) JPEG/HEIC exists -> upgrade in place
          if (isRawFile) {
            upgradedTarget =
              sameDaySiblings.find(
                (p) =>
                  !p.isVirtualCopy &&
                  isRasterCatalogPhoto(p) &&
                  p.flag === "none" &&
                  !hasEdits(p.edits)
              ) ?? null;
            if (
              upgradedTarget &&
              capturedAtSource !== "exif" &&
              upgradedTarget.capturedAt &&
              upgradedTarget.capturedAtSource === "exif"
            ) {
              capturedAt = upgradedTarget.capturedAt;
              capturedAtSource = "exif";
            }
          }
        }

        const ledgerHit = lookupProcessedPhoto(
          {
            fileName: file.name,
            capturedAt,
            fileSize: effectiveFileSize,
            contentHash,
          },
          driveMeta?.sourceUid ?? null,
          contentHash
        );
        const rememberedDiscard =
          ledgerHit?.disposition === "skipped" ||
          isPhotoRememberedDiscarded({
            fileName: file.name,
            capturedAt,
            fileSize: effectiveFileSize,
          });
        const rememberedDelivered = ledgerHit?.disposition === "delivered";
        // BUG-12: Preserve the existing photo's UUID & importedAt when upgrading a JPEG/HEIC
        // in-place to its matching RAW so active Review selection / pinnedPhotoId never jumps.
        const id = upgradedTarget ? upgradedTarget.id : generateUuid();
        const importedAt = upgradedTarget ? upgradedTarget.importedAt : new Date().toISOString();
        const isSmartPreviewOnly = Boolean(driveMeta?.isSmartPreview);
        const folderPath = driveMeta?.sourceUid?.startsWith("gphotos:")
          ? "Google Photos"
          : driveMeta
            ? "Google Drive"
            : "Local Browser Import";
        const record: PhotoRecord = {
          id,
          filePath: `browser://${id}/${file.name}`,
          fileName: file.name,
          folderPath,
          width,
          height,
          fileSize: effectiveFileSize,
          format,
          capturedAt,
          capturedAtSource,
          importedAt,
          rating: upgradedTarget ? upgradedTarget.rating : 0,
          flag: rememberedDiscard ? "reject" : rememberedDelivered ? "pick" : "none",
          colorLabel: upgradedTarget ? upgradedTarget.colorLabel : "none",
          exif,
          edits: createDefaultEditSettings(),
          isVirtualCopy: false,
          parentPhotoId: null,
          copyName: null,
          keywords: upgradedTarget?.keywords ? [...upgradedTarget.keywords] : [],
          sourceUid: driveMeta?.sourceUid ?? null,
          contentHash,
          remoteRawPending: isSmartPreviewOnly || undefined,
        };

        await state.setImportedMedia(id, {
          thumbnailDataUrl,
          previewDataUrl,
          width,
          height,
          mimeType,
          previewSource: isRawFile ? "embedded-jpeg" : undefined,
          orientation: fallbackOrientation > 1 ? fallbackOrientation : undefined,
        });

        try {
          const metadataPacket = extractOriginalMetadataPacket(bytes, file.name);
          if (
            metadataPacket.exifTiff ||
            metadataPacket.xmpXml ||
            metadataPacket.iccProfile ||
            metadataPacket.iptcBlock
          ) {
            await saveOriginalMetadataToIdb(id, metadataPacket);
          }
        } catch {
          // Best-effort metadata preservation — never fail photo import
        }

        if (upgradedTarget) {
          const targetIdx = state.catalog.findIndex((p) => p.id === upgradedTarget!.id);
          if (targetIdx >= 0) {
            state.catalog[targetIdx] = record;
          } else {
            state.catalog.push(record);
          }
          unindexCatalogStem(upgradedTarget);
          // Notify active previews & quality assessments to refresh under the preserved photoId.
          if (typeof window !== "undefined") {
            window.dispatchEvent(
              new CustomEvent("dk-wasm-preview-ready", {
                detail: {
                  photoId: id,
                  dataUrl: previewDataUrl,
                  width,
                  height,
                  mimeType,
                  previewSource: isRawFile ? "embedded-jpeg" : undefined,
                  upgradeThumbnail: true,
                },
              })
            );
          }
        } else {
          state.catalog.push(record);
        }

        added.push(record);
        indexCatalogStem(record);
        if (record.sourceUid) existingBySourceUid.add(record.sourceUid);
        existingByContentHash.add(contentHash);
        if (effectiveFileSize > 0) existingByNameSize.add(`${lowerName}|${Math.round(effectiveFileSize)}`);
        if (capturedAt) existingByNameCapture.add(`${lowerName}|${capturedAt}`);

        const shouldSaveRawOriginal =
          !isSmartPreviewOnly &&
          !isJsdomEnv() &&
          typeof Worker !== "undefined" &&
          bytes.byteLength > 0 &&
          typeof Blob !== "undefined";
        if (shouldSaveRawOriginal) {
          // Persist the disk-backed full-resolution File/Blob for BOTH RAW and standard
          // photos so zooming in can display true native quality (0 extra RAM in Fit mode).
          const rawBlob: Blob = file instanceof Blob ? file : new Blob([bytes.slice()]);
          await saveRawOriginalToIdb(id, rawBlob, {
            fileName: file.name,
            ext: effectiveExt,
            byteLength: bytes.byteLength,
          });
          const hasCr3FullJpegTrack =
            effectiveExt === "cr3" &&
            mimeType !== "image/svg+xml" &&
            extractCr3FullJpegTrackLocation(bytes) !== null;
          if (
            isRawFile &&
            shouldScheduleWasmRawUpgradeForPhoto(
              effectiveExt,
              mimeType,
              hasCr3FullJpegTrack
            ) &&
            isRawWasmSupported()
          ) {
            scheduleWasmRawUpgrade(state, id, fallbackOrientation, "normal");
          }
        } else if (upgradedTarget) {
          void deleteRawOriginalFromIdb(upgradedTarget.id).catch(() => {});
        }
        if (fileList.length > 1 && !isJsdomEnv()) {
          await new Promise<void>((r) => setTimeout(r, 16));
        }
      }

      if (added.length > 0) {
        state.persist();
        if (typeof navigator !== "undefined") {
          navigator.storage?.persist?.().catch(() => {});
        }
      }
      return {
        importedCount: added.length,
        skippedCount,
        photos: added.map(cloneRecord),
      };
        })();
      });
      importQueueChain = run.catch(() => {});
      await run;
      return out;
    },

    async listPhotos(filter?: ListPhotosFilter): Promise<PhotoRecord[]> {
      await state.ensureInitialized();
      const memberSet =
        filter?.collectionId && filter.collectionId.length > 0
          ? new Set(state.collectionPhotos[filter.collectionId] ?? [])
          : null;
      const activeSmart =
        filter?.smartCollectionId && filter.smartCollectionId.length > 0
          ? state.getAllSmartCollections().find((sc) => sc.id === filter.smartCollectionId) ?? null
          : null;
      return applyFilterAndSort(state.catalog, filter, memberSet, activeSmart).map(cloneRecord);
    },

    async getPhotoThumbnail(photoId: string): Promise<ImageDataResponse> {
      await state.ensureInitialized();
      const photo = state.catalog.find((p) => p.id === photoId);
      if (!photo) throw new Error(`Photo not found: ${photoId}`);
      const thumbLru = getImportedThumbLruForMediaProxy(state.importedMedia);
      const cachedThumb =
        thumbLru?.get(photo.id) ??
        (photo.parentPhotoId ? thumbLru?.get(photo.parentPhotoId) : undefined);
      if (cachedThumb) {
        return {
          photoId: photo.id,
          dataUrl: cachedThumb.thumbnailDataUrl,
          width: cachedThumb.width,
          height: cachedThumb.height,
          mimeType: cachedThumb.mimeType,
        };
      }
      const cacheStats = state.getImportedMediaCacheStats();
      if (cacheStats.ramEntries < cacheStats.maxRamEntries) {
        const imported = await resolveImportedMediaAsync(state, photo);
        if (imported) {
          return {
            photoId: photo.id, dataUrl: imported.thumbnailDataUrl,
            width: imported.width, height: imported.height, mimeType: imported.mimeType,
          };
        }
      } else {
        // Preview LRU is already full: check RAM LRU synchronously first, then load thumbnail
        // directly from IDB into the dedicated 64-entry thumbnail LRU so burst strip reads
        // NEVER evict active/upcoming full previews or redundantly hit IDB twice on a miss!
        const ramHit =
          state.importedMedia[photo.id] ??
          (photo.parentPhotoId ? state.importedMedia[photo.parentPhotoId] : undefined);
        if (ramHit) {
          return {
            photoId: photo.id,
            dataUrl: ramHit.thumbnailDataUrl,
            width: ramHit.width,
            height: ramHit.height,
            mimeType: ramHit.mimeType,
          };
        }
        const directIdb = await loadImportedMediaByIdFromIdb(photo.id);
        const idbKey = directIdb ? photo.id : photo.parentPhotoId;
        const fromIdb =
          directIdb ??
          (photo.parentPhotoId ? await loadImportedMediaByIdFromIdb(photo.parentPhotoId) : null);
        if (fromIdb) {
          if (idbKey) {
            thumbLru?.set(idbKey, {
              thumbnailDataUrl: fromIdb.thumbnailDataUrl,
              width: fromIdb.width,
              height: fromIdb.height,
              mimeType: fromIdb.mimeType,
            });
          }
          return {
            photoId: photo.id,
            dataUrl: fromIdb.thumbnailDataUrl,
            width: fromIdb.width,
            height: fromIdb.height,
            mimeType: fromIdb.mimeType,
          };
        }
        if (typeof indexedDB === "undefined") {
          const imported = await resolveImportedMediaAsync(state, photo);
          if (imported) {
            return {
              photoId: photo.id,
              dataUrl: imported.thumbnailDataUrl,
              width: imported.width,
              height: imported.height,
              mimeType: imported.mimeType,
            };
          }
        }
      }
      if (photo.filePath.startsWith("browser://")) {
        throw new Error("Source File Offline / Missing: imported media unavailable");
      }
      const { renderDemoImage } = await loadDemoGalleryModule();
      return { ...renderDemoImage(resolveDemoSpecId(photo), "thumbnail"), photoId: photo.id };
    },

    async getPhotoPreview(photoId: string): Promise<ImageDataResponse> {
      await state.ensureInitialized();
      const photo = state.catalog.find((p) => p.id === photoId);
      if (!photo) throw new Error(`Photo not found: ${photoId}`);
      const imported = await resolveImportedMediaAsync(state, photo);
      if (imported) {
        const previewExt =
          getExtensionLower(photo.fileName) || (photo.format || "").trim().toLowerCase();
        const isCr3WithEmbeddedJpeg =
          previewExt === "cr3" && imported.mimeType !== "image/svg+xml";
        if (
          imported.previewSource === "embedded-jpeg" &&
          !isCr3WithEmbeddedJpeg &&
          isRawWasmSupported()
        ) {
          // Schedule at "normal" priority so speculative lookahead prefetches queue behind
          // the active photo instead of starving active browsing with high-priority WASM jobs.
          scheduleWasmRawUpgrade(
            state,
            photo.parentPhotoId ?? photo.id,
            imported.orientation ?? 1,
            "normal"
          );
        }
        return {
          photoId: photo.id, dataUrl: imported.previewDataUrl,
          width: imported.width, height: imported.height, mimeType: imported.mimeType,
        };
      }
      if (photo.filePath.startsWith("browser://")) {
        throw new Error("Source File Offline / Missing: imported media unavailable");
      }
      const { renderDemoImage } = await loadDemoGalleryModule();
      return { ...renderDemoImage(resolveDemoSpecId(photo), "preview"), photoId: photo.id };
    },

    async getPhotoFullResPreview(
      photoId: string,
      options?: { forExport?: boolean }
    ): Promise<ImageDataResponse | null> {
      await state.ensureInitialized();
      const photo = state.catalog.find((p) => p.id === photoId);
      if (!photo) return null;
      return resolveBrowserFullResZoomPreview(state, photo, options);
    },

    async getPhotoOriginalMetadata(
      photoId: string
    ): Promise<OriginalMetadataPacket | null> {
      await state.ensureInitialized();
      const photo = state.catalog.find((p) => p.id === photoId);
      if (!photo) return null;
      const sourcePhotoId = photo.parentPhotoId ?? photo.id;
      const stored = await loadOriginalMetadataFromIdb(sourcePhotoId);
      if (stored) return stored;

      // Lazy on-the-fly extraction for pre-v0.80.0 photos already cached in `raw_originals`
      const rawEntry = await loadRawOriginalFromIdb(sourcePhotoId);
      if (!rawEntry || rawEntry.blob.size === 0) return null;
      try {
        const rawBytes =
          typeof rawEntry.blob.arrayBuffer === "function"
            ? new Uint8Array(await rawEntry.blob.arrayBuffer())
            : await new Promise<Uint8Array>((resolve, reject) => {
                const reader = new FileReader();
                reader.onload = () => {
                  if (reader.result instanceof ArrayBuffer) {
                    resolve(new Uint8Array(reader.result));
                  } else {
                    reject(new Error("Failed to read Blob bytes"));
                  }
                };
                reader.onerror = () => reject(reader.error ?? new Error("FileReader error"));
                reader.readAsArrayBuffer(rawEntry.blob);
              });
        const packet = extractOriginalMetadataPacket(
          rawBytes,
          rawEntry.fileName || photo.fileName
        );
        if (
          packet.exifTiff ||
          packet.xmpXml ||
          packet.iccProfile ||
          packet.iptcBlock
        ) {
          await saveOriginalMetadataToIdb(sourcePhotoId, packet);
          return packet;
        }
      } catch {
        // ignore extraction failures
      }
      return null;
    },

    async pickImportFolder(): Promise<string | null> {
      return "Demo Sample Gallery";
    },

    async pickExportPath(
      defaultFileName: string,
      format: ExportFormat
    ): Promise<string | null> {
      const ext = format === "png" ? "png" : format === "webp" ? "webp" : "jpg";
      const base = defaultFileName.replace(/\.[^.]+$/, "");
      return `${base}_edited.${ext}`;
    },

    async pickExportDirectory(): Promise<string | null> {
      return "Exports";
    },

    async loadDemoGallery(): Promise<ImportFolderResult> {
      if (inFlightDemoLoad) return inFlightDemoLoad;
      inFlightDemoLoad = (async () => {
        await state.ensureInitialized();
        const { createDemoPhotoRecords } = await loadDemoGalleryModule();
        // Compute existingIds AFTER await so double-clicks never insert duplicate demo IDs!
        const existingIds = new Set(state.catalog.map((p) => p.id));
        const allDemo = createDemoPhotoRecords();
        const newlyAdded = allDemo.filter((p) => !existingIds.has(p.id));
        if (newlyAdded.length > 0) {
          state.catalog = [...state.catalog, ...newlyAdded];
          state.markSeeded();
          state.persist();
        }
        return {
          importedCount: newlyAdded.length,
          skippedCount: allDemo.length - newlyAdded.length,
          photos: newlyAdded.map(cloneRecord),
        };
      })().finally(() => {
        inFlightDemoLoad = null;
      });
      return inFlightDemoLoad;
    },

    async enhancePhotoSuperRes(
      photoId: string,
      options: SuperResolutionOptions
    ): Promise<SuperResolutionResult> {
      return runBrowserEnhancePhotoSuperRes(state, photoId, options);
    },
  };
}
