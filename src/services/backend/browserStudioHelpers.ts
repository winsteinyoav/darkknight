import {
  BUILT_IN_EXPORT_PRESETS, BUILT_IN_EXPORT_PRESET_IDS, BatchXmpExportItem, BatchXmpExportResult,
  CatalogBackupResult, CatalogRestoreResult, CatalogScanReport, ContactSheetOptions,
  ContactSheetResult, CreateExportPresetInput, DEFAULT_EDIT_SETTINGS, DkCatalogBackupFile,
  DuplicatePhotoAssessment, ExportPresetRecord, PhotoRecord, XmpSidecarResult,
  normalizeEditSettings, normalizeIptcMetadata, normalizeKeywordsList,
} from "../../types/darkknight";
import { fuseExposureBracketRgba } from "../../engine/exposureFusion";
import {
  PerceptualHashEntry,
  RotationPerceptualFingerprint,
  clusterPhotoDuplicatesAsync,
  computeDHash64,
  computeRotationFingerprint,
  deterministicFallbackHash64,
  dhashToHex,
  hexToDHash64,
} from "../../engine/perceptualHash";
import {
  assessPhotoQualityTs, sortAndAnnotateDuplicateGroupTs,
} from "../../engine/photoQualityScore";
import { isJsdomEnv, loadImageFromDataUrl } from "../../engine/previewImageCache";
import {
  decodeDataUrlToSmallRgba, exportContactSheetBrowser, triggerBrowserDownload,
} from "./browserExport";
import type { BrowserBackendState } from "./browserState";
import {
  buildBatchXmpBundle, parseAndValidateCatalogBackup, parseXmpSidecar, serializePhotoToXmp,
} from "./browserXmp";
import {
  BackendService, cloneExportPreset, clonePreset, cloneRecord, cloneSnapshot,
  generateUuid, loadDemoGalleryModule, resolveDemoSpecId, sortExportPresets,
} from "./types";

const HDR_FALLBACK_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const HDR_BROWSER_MAX_EDGE = 1200;
const HDR_THUMB_MAX_EDGE = 420;
const PERCEPTUAL_CACHE_STORAGE_KEY = "dk_perceptual_fp_cache_v3";
const MAX_PERSISTED_PERCEPTUAL_ENTRIES = 1200;
const MAX_BURST_QUALITY_CACHE_ENTRIES = 600;

type WindowWithIdleCallback = Window & {
  requestIdleCallback?: (cb: () => void, opts?: { timeout?: number }) => number;
  cancelIdleCallback?: (id: number) => void;
};

interface DeferredPerceptualPersistState {
  timerId: ReturnType<typeof setTimeout> | null;
  idleId: number | null;
  dirty: boolean;
  lifecycleBound: boolean;
}

const deferredPerceptualPersistByState = new WeakMap<
  BrowserBackendState,
  DeferredPerceptualPersistState
>();

function getDeferredPerceptualState(
  state: BrowserBackendState
): DeferredPerceptualPersistState {
  let rec = deferredPerceptualPersistByState.get(state);
  if (!rec) {
    rec = { timerId: null, idleId: null, dirty: false, lifecycleBound: false };
    deferredPerceptualPersistByState.set(state, rec);
  }
  return rec;
}

interface SerializedPerceptualEntry {
  h: string;
  y: string;
  c: string;
  r: number[];
  ar: number;
  ls: number;
  af: number;
  le: number;
}

function bytesToBase64(bytes: Uint8Array): string {
  if (typeof btoa !== "function") return "";
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function base64ToBytes(b64: string, expectedLen: number): Uint8Array | null {
  if (typeof atob !== "function" || !b64) return null;
  try {
    const bin = atob(b64);
    if (bin.length !== expectedLen) return null;
    const out = new Uint8Array(expectedLen);
    for (let i = 0; i < expectedLen; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

function hydratePersistedPerceptualCache(
  state: BrowserBackendState
): void {
  if (state.perceptualCache.size > 0 || !state.storage || isJsdomEnv()) return;
  try {
    const raw = state.storage.getItem(PERCEPTUAL_CACHE_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Record<string, SerializedPerceptualEntry>;
    if (!parsed || typeof parsed !== "object") return;
    for (const [key, item] of Object.entries(parsed)) {
      if (!item || typeof item.h !== "string" || !Array.isArray(item.r) || item.r.length !== 6) {
        continue;
      }
      const y16 = base64ToBytes(item.y, 256);
      const cBytes = base64ToBytes(item.c, 72);
      if (!y16 || !cBytes) continue;
      state.perceptualCache.set(key, {
        hash: hexToDHash64(item.h),
        fingerprint: {
          y16,
          chroma6: new Int8Array(cBytes.buffer, cBytes.byteOffset, 72),
          radialChroma: new Float32Array(item.r),
          aspectRatio: Number.isFinite(item.ar) ? item.ar : 1,
          lumaStd: Number.isFinite(item.ls) ? item.ls : 0,
          activeFraction: Number.isFinite(item.af) ? item.af : 0,
          isLowEntropy: Boolean(item.le),
        },
      });
    }
  } catch {
    // Ignore corrupt cache; will regenerate lazily
  }
}

function persistPerceptualCache(state: BrowserBackendState): void {
  if (!state.storage || isJsdomEnv() || state.perceptualCache.size === 0) return;
  try {
    const entries = Array.from(state.perceptualCache.entries()).slice(
      -MAX_PERSISTED_PERCEPTUAL_ENTRIES
    );
    const out: Record<string, SerializedPerceptualEntry> = {};
    for (const [key, val] of entries) {
      const fp = val.fingerprint;
      const cView = new Uint8Array(fp.chroma6.buffer, fp.chroma6.byteOffset, fp.chroma6.byteLength);
      out[key] = {
        h: dhashToHex(val.hash),
        y: bytesToBase64(fp.y16),
        c: bytesToBase64(cView),
        r: Array.from(fp.radialChroma, (v) => Math.round(v * 10000) / 10000),
        ar: Math.round(fp.aspectRatio * 1000) / 1000,
        ls: Math.round(fp.lumaStd * 1000) / 1000,
        af: Math.round(fp.activeFraction * 1000) / 1000,
        le: fp.isLowEntropy ? 1 : 0,
      };
    }
    state.storage.setItem(PERCEPTUAL_CACHE_STORAGE_KEY, JSON.stringify(out));
  } catch {
    // Ignore localStorage quota — RAM cache still accelerates current session
  }
}

function flushPerceptualCacheNow(state: BrowserBackendState): void {
  const rec = getDeferredPerceptualState(state);
  if (rec.timerId !== null) {
    clearTimeout(rec.timerId);
    rec.timerId = null;
  }
  if (rec.idleId !== null && typeof window !== "undefined") {
    (window as WindowWithIdleCallback).cancelIdleCallback?.(rec.idleId);
    rec.idleId = null;
  }
  if (!rec.dirty) return;
  rec.dirty = false;
  persistPerceptualCache(state);
}

function schedulePersistPerceptualCache(state: BrowserBackendState): void {
  if (!state.storage || isJsdomEnv() || state.perceptualCache.size === 0) return;
  const rec = getDeferredPerceptualState(state);
  rec.dirty = true;
  if (!rec.lifecycleBound && typeof window !== "undefined") {
    rec.lifecycleBound = true;
    window.addEventListener("pagehide", () => flushPerceptualCacheNow(state));
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", () => {
        if (document.hidden) flushPerceptualCacheNow(state);
      });
    }
  }
  if (rec.idleId !== null || rec.timerId !== null) return;
  const ric =
    typeof window !== "undefined"
      ? (window as WindowWithIdleCallback).requestIdleCallback
      : undefined;
  if (typeof ric === "function") {
    rec.idleId = ric(
      () => {
        rec.idleId = null;
        flushPerceptualCacheNow(state);
      },
      { timeout: 1000 }
    );
  } else {
    rec.timerId = setTimeout(() => {
      rec.timerId = null;
      flushPerceptualCacheNow(state);
    }, 150);
  }
}

function buildQualityAssessmentCacheKey(sourceKey: string, photo: PhotoRecord): string {
  const iso = photo.exif?.iso ?? "";
  const shutterSpeed = photo.exif?.shutterSpeed ?? "";
  return `${sourceKey}|${photo.width}x${photo.height}|${iso}|${shutterSpeed}`;
}

function buildHdrFileName(sourceFileName: string, existingLower: Set<string>): string {
  const dot = sourceFileName.lastIndexOf(".");
  const stem = dot > 0 ? sourceFileName.slice(0, dot) : sourceFileName || "photo";
  const base = `${stem}_HDR.png`;
  if (!existingLower.has(base.toLowerCase())) return base;
  for (let i = 2; i < 9999; i++) {
    const candidate = `${stem}_HDR_${i}.png`;
    if (!existingLower.has(candidate.toLowerCase())) return candidate;
  }
  return `${stem}_HDR_${Date.now().toString(36)}.png`;
}

function buildSyntheticBracketFrame(
  width: number,
  height: number,
  frameIdx: number,
  totalFrames: number
): Uint8ClampedArray {
  const rgba = new Uint8ClampedArray(width * height * 4);
  const gain = Math.pow(2, ((frameIdx / Math.max(1, totalFrames - 1)) - 0.5) * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) << 2;
      const base = y < height / 2 ? 0.65 + (x / width) * 0.6 : 0.14 + (y / height) * 0.2;
      rgba[idx] = Math.min(255, Math.round(base * gain * 235));
      rgba[idx + 1] = Math.min(255, Math.round(base * gain * 215));
      rgba[idx + 2] = Math.min(255, Math.round(base * gain * 195));
      rgba[idx + 3] = 255;
    }
  }
  return rgba;
}

export type BrowserStudioHelperMethods = Pick<
  BackendService,
  | "exportXmpSidecar" | "importXmpSidecar"
  | "listExportPresets" | "createExportPreset" | "deleteExportPreset"
  | "backupCatalog" | "restoreCatalog" | "exportXmpSidecarsBatch"
  | "scanCatalogDuplicatesAndIntegrity" | "exportContactSheet"
  | "mergeHdrBracket"
>;

export function createBrowserStudioHelperMethods(
  state: BrowserBackendState
): BrowserStudioHelperMethods {
  // Bounded LRU cache (max 600 entries) so repeated burst scans during sync skip redundant
  // IDB thumbnail reads and canvas decodes for already-assessed burst siblings.
  const qualityAssessmentCache = new Map<string, DuplicatePhotoAssessment>();

  return {
    async exportXmpSidecar(photoId: string): Promise<XmpSidecarResult> {
      await state.ensureInitialized();
      const photo = state.catalog.find((p) => p.id === photoId);
      if (!photo) throw new Error(`Photo not found: ${photoId}`);
      const xml = serializePhotoToXmp(photo);
      const xmpPath = `${photo.fileName.replace(/\.[^.]+$/, "")}.xmp`;

      state.xmpCache[photo.id] = xml;
      state.xmpCache.__last__ = xml;
      state.persistXmpCache();

      if (typeof Blob !== "undefined") {
        triggerBrowserDownload(
          new Blob([xml], { type: "application/rdf+xml;charset=utf-8" }),
          xmpPath
        );
      }

      const result: XmpSidecarResult = { photoId: photo.id, xmpPath, xml };
      if (typeof window !== "undefined") {
        (
          window as unknown as { __DARKKNIGHT_LAST_XMP__?: XmpSidecarResult }
        ).__DARKKNIGHT_LAST_XMP__ = result;
      }
      return result;
    },

    async importXmpSidecar(
      photoId: string,
      xmpXml?: string | null
    ): Promise<PhotoRecord> {
      await state.ensureInitialized();
      const idx = state.catalog.findIndex((p) => p.id === photoId);
      if (idx === -1) throw new Error(`Photo not found: ${photoId}`);
      const xmlSource =
        typeof xmpXml === "string" && xmpXml.trim().length > 0
          ? xmpXml
          : state.xmpCache[photoId] ?? state.xmpCache.__last__ ?? null;
      if (!xmlSource) throw new Error("No XMP sidecar found for this photo");

      const parsed = parseXmpSidecar(xmlSource);
      const current = state.catalog[idx];
      const next: PhotoRecord = {
        ...current,
        rating: parsed.rating !== undefined ? parsed.rating : current.rating,
        colorLabel:
          parsed.colorLabel !== undefined ? parsed.colorLabel : current.colorLabel,
        keywords:
          parsed.keywords !== undefined
            ? parsed.keywords
            : normalizeKeywordsList(current.keywords),
        edits:
          parsed.edits !== undefined
            ? normalizeEditSettings(parsed.edits)
            : normalizeEditSettings(current.edits),
        ...(parsed.iptc !== undefined
          ? { iptc: normalizeIptcMetadata(parsed.iptc) }
          : {}),
      };
      state.catalog[idx] = next;
      state.persist();
      return cloneRecord(next);
    },

    async listExportPresets(): Promise<ExportPresetRecord[]> {
      await state.ensureInitialized();
      return sortExportPresets([
        ...BUILT_IN_EXPORT_PRESETS.map(cloneExportPreset),
        ...state.userExportPresets.map(cloneExportPreset),
      ]);
    },

    async createExportPreset(
      input: CreateExportPresetInput
    ): Promise<ExportPresetRecord> {
      await state.ensureInitialized();
      const trimmedName = input.name.trim().slice(0, 64);
      if (!trimmedName) throw new Error("Export preset name cannot be empty");
      const record = cloneExportPreset({
        ...input,
        id: generateUuid(),
        name: trimmedName,
        isBuiltin: false,
        watermark: input.watermark ?? null,
        createdAt: new Date().toISOString(),
      } as ExportPresetRecord);
      state.userExportPresets.push(record);
      state.persistExportPresets();
      return cloneExportPreset(record);
    },

    async deleteExportPreset(presetId: string): Promise<boolean> {
      await state.ensureInitialized();
      if (BUILT_IN_EXPORT_PRESET_IDS.has(presetId)) {
        throw new Error("Cannot delete built-in export preset");
      }
      const idx = state.userExportPresets.findIndex((p) => p.id === presetId);
      if (idx === -1) return false;
      state.userExportPresets.splice(idx, 1);
      state.persistExportPresets();
      return true;
    },

    async backupCatalog(
      destPath?: string
    ): Promise<CatalogBackupResult & { payloadJson?: string }> {
      await state.ensureInitialized();
      const backup: DkCatalogBackupFile = {
        format: "darkknight-catalog-backup",
        schemaVersion: 1,
        exportedAt: new Date().toISOString(),
        photos: state.catalog.map(cloneRecord),
        collections: state.collections.map((c) => ({
          id: c.id,
          name: c.name,
          createdAt: c.createdAt,
          photoIds: [...(state.collectionPhotos[c.id] ?? [])],
        })),
        presets: state.userPresets.map(clonePreset),
        snapshots: state.snapshots.map(cloneSnapshot),
      };
      const payloadJson = JSON.stringify(backup, null, 2);
      // Self-verify round-trip integrity before reporting verifiedOk
      parseAndValidateCatalogBackup(payloadJson);
      const fileSize =
        typeof TextEncoder !== "undefined"
          ? new TextEncoder().encode(payloadJson).byteLength
          : payloadJson.length;
      const stamp = backup.exportedAt.slice(0, 10).replace(/-/g, "");
      const backupPath =
        typeof destPath === "string" && destPath.trim().length > 0
          ? destPath.trim()
          : `darkknight-catalog-${stamp}.dkcatalog.json`;
      return {
        backupPath,
        photoCount: backup.photos.length,
        fileSize,
        verifiedOk: true,
        payloadJson,
      };
    },

    async restoreCatalog(sourcePathOrJson: string): Promise<CatalogRestoreResult> {
      await state.ensureInitialized();
      // Validate strictly BEFORE mutating any live catalog state
      const validated = parseAndValidateCatalogBackup(sourcePathOrJson);
      state.catalog = validated.photos.map(cloneRecord);
      state.collections = validated.collections.map((c) => ({
        id: c.id,
        name: c.name,
        createdAt: c.createdAt,
      }));
      const nextCollectionPhotos: Record<string, string[]> = {};
      for (const c of validated.collections) {
        nextCollectionPhotos[c.id] = [...c.photoIds];
      }
      state.collectionPhotos = nextCollectionPhotos;
      state.userPresets = validated.presets.map(clonePreset);
      state.snapshots = (validated.snapshots ?? []).map(cloneSnapshot);

      state.persist();
      state.persistCollections();
      state.persistPresets();
      state.persistSnapshots();
      state.markSeeded();

      return {
        restoredFrom: "catalog-backup.dkcatalog.json",
        safetyBackupPath: null,
        photoCount: state.catalog.length,
      };
    },

    async exportXmpSidecarsBatch(
      photoIds: string[]
    ): Promise<BatchXmpExportResult & { bundleText?: string }> {
      await state.ensureInitialized();
      const uniqueIds = Array.from(new Set(photoIds.filter(Boolean)));
      const items: BatchXmpExportItem[] = [];
      let succeededCount = 0;
      let failedCount = 0;

      for (const photoId of uniqueIds) {
        const photo = state.catalog.find((p) => p.id === photoId);
        if (!photo) {
          failedCount += 1;
          items.push({
            photoId,
            fileName: "",
            xmpPath: "",
            ok: false,
            error: `Photo not found: ${photoId}`,
          });
          continue;
        }
        const xml = serializePhotoToXmp(photo);
        const xmpPath = `${photo.fileName.replace(/\.[^.]+$/, "")}.xmp`;
        state.xmpCache[photo.id] = xml;
        state.xmpCache.__last__ = xml;
        succeededCount += 1;
        items.push({
          photoId: photo.id,
          fileName: photo.fileName,
          xmpPath,
          ok: true,
          xml,
          error: null,
        });
      }

      if (succeededCount > 0) {
        state.persistXmpCache();
      }
      const bundleText = buildBatchXmpBundle(items);
      return {
        totalCount: items.length,
        succeededCount,
        failedCount,
        items,
        bundleText,
      };
    },

    async scanCatalogDuplicatesAndIntegrity(
      maxHammingDistance?: number | null
    ): Promise<CatalogScanReport> {
      const t0 = typeof performance !== "undefined" ? performance.now() : Date.now();
      await state.ensureInitialized();
      const maxHamming =
        typeof maxHammingDistance === "number" && Number.isFinite(maxHammingDistance)
          ? Math.max(0, Math.min(64, Math.round(maxHammingDistance)))
          : 10;
      const offlinePhotoIds: string[] = [];
      const localFallbackCache = new Map<string, bigint>();
      const sourceKeyById = new Map<string, string>();
      const entries: PerceptualHashEntry[] = [];
      const { renderDemoImage } = await loadDemoGalleryModule();
      hydratePersistedPerceptualCache(state);
      let newlyComputedFingerprints = 0;

      const parseExifCaptureMs = (raw?: string | null): number | null => {
        const s = (raw ?? "").trim();
        if (!s) return null;
        const norm = /^\d{4}:\d{2}:\d{2}\s/.test(s)
          ? `${s.slice(0, 4)}-${s.slice(5, 7)}-${s.slice(8, 10)}T${s.slice(11)}`
          : s;
        const ms = Date.parse(norm);
        return Number.isFinite(ms) && ms > 0 ? ms : null;
      };

      for (const photo of state.catalog) {
        const fp = (photo.filePath ?? "").trim();
        if (!fp || fp.startsWith("missing://") || fp.startsWith("offline://")) {
          offlinePhotoIds.push(photo.id);
        }
        const normalizedContentHash =
          typeof photo.contentHash === "string" ? photo.contentHash.trim().toLowerCase() : "";
        const sourceKey = photo.parentPhotoId
          ? `master:${photo.parentPhotoId}`
          : normalizedContentHash.length > 0
            ? `content:${normalizedContentHash}`
            : fp.startsWith("demo://")
              ? `demo:${resolveDemoSpecId(photo)}`
              : fp.length > 0
                ? `file:${fp}`
                : `name:${photo.fileName.toLowerCase()}`;
        sourceKeyById.set(photo.id, sourceKey);

        let hash: bigint;
        let fingerprint: RotationPerceptualFingerprint | null = null;
        const cached = state.perceptualCache.get(sourceKey);
        if (cached) {
          hash = cached.hash;
          fingerprint = cached.fingerprint;
        } else {
          const imported =
            (await state.getImportedMediaAsync(photo.id)) ??
            (photo.parentPhotoId ? await state.getImportedMediaAsync(photo.parentPhotoId) : null);
          const dataUrl = imported
            ? imported.thumbnailDataUrl || imported.previewDataUrl
            : fp.startsWith("demo://")
              ? renderDemoImage(resolveDemoSpecId(photo), "thumbnail").dataUrl
              : "";
          const isPlaceholderSvg =
            imported?.mimeType === "image/svg+xml" ||
            dataUrl.startsWith("data:image/svg+xml");
          const decoded =
            dataUrl && !isPlaceholderSvg
              ? await decodeDataUrlToSmallRgba(dataUrl, 64)
              : null;
          if (decoded && decoded.width >= 4 && decoded.height >= 4) {
            hash = computeDHash64(decoded.rgba, decoded.width, decoded.height);
            const trueAr =
              photo.width > 0 && photo.height > 0 ? photo.width / photo.height : undefined;
            fingerprint = computeRotationFingerprint(
              decoded.rgba,
              decoded.width,
              decoded.height,
              trueAr
            );
            state.perceptualCache.set(sourceKey, { hash, fingerprint });
            newlyComputedFingerprints += 1;
            if (!isJsdomEnv() && newlyComputedFingerprints % 4 === 0) {
              await new Promise<void>((r) => setTimeout(r, 0));
            }
          } else {
            const fb = localFallbackCache.get(sourceKey) ?? deterministicFallbackHash64(sourceKey);
            localFallbackCache.set(sourceKey, fb);
            hash = fb;
          }
        }
        entries.push({
          photoId: photo.id,
          hash,
          fingerprint,
          capturedAtMs: parseExifCaptureMs(photo.capturedAt),
          capturedAtSource: photo.capturedAtSource,
          contentHash: normalizedContentHash || null,
          rating: photo.rating,
          flag: photo.flag,
          width: photo.width,
          height: photo.height,
          fileSize: photo.fileSize,
          isVirtualCopy: photo.isVirtualCopy,
          parentPhotoId: photo.parentPhotoId,
          sourceKey,
        });
      }

      if (newlyComputedFingerprints > 0) {
        schedulePersistPerceptualCache(state);
      }

      const rawGroups = await clusterPhotoDuplicatesAsync(entries, maxHamming);
      const photoById = new Map(state.catalog.map((p) => [p.id, p]));
      const assessedById = new Map<string, DuplicatePhotoAssessment>();
      let assessedCount = 0;
      for (const g of rawGroups) {
        for (const pid of g.photoIds) {
          if (assessedById.has(pid)) continue;
          const photo = photoById.get(pid);
          if (!photo) continue;
          const sourceKey = sourceKeyById.get(pid) ?? `id:${pid}`;
          const qualityKey = buildQualityAssessmentCacheKey(sourceKey, photo);
          const cachedQuality = qualityAssessmentCache.get(qualityKey);
          if (cachedQuality) {
            // Refresh LRU recency and clone with this photo's ID & tags
            qualityAssessmentCache.delete(qualityKey);
            qualityAssessmentCache.set(qualityKey, cachedQuality);
            assessedById.set(pid, {
              ...cachedQuality,
              photoId: pid,
              tags: cachedQuality.tags.map((t) => ({ ...t })),
            });
            continue;
          }
          const fp = (photo.filePath ?? "").trim();
          const imp =
            (await state.getImportedMediaAsync(pid)) ??
            (photo.parentPhotoId ? await state.getImportedMediaAsync(photo.parentPhotoId) : null);
          // Decode the compact 400px thumbnail (not 2048px preview) since assessment only uses 160px!
          const url = imp
            ? imp.thumbnailDataUrl || imp.previewDataUrl
            : fp.startsWith("demo://")
              ? renderDemoImage(resolveDemoSpecId(photo), "thumbnail").dataUrl
              : "";
          const dec = url ? await decodeDataUrlToSmallRgba(url, 160) : null;
          const assessment = assessPhotoQualityTs(photo, dec);
          assessedById.set(pid, assessment);
          if (dec && dec.width >= 8 && dec.height >= 8) {
            if (qualityAssessmentCache.has(qualityKey)) {
              qualityAssessmentCache.delete(qualityKey);
            } else if (qualityAssessmentCache.size >= MAX_BURST_QUALITY_CACHE_ENTRIES) {
              const oldestKey = qualityAssessmentCache.keys().next().value;
              if (oldestKey !== undefined) qualityAssessmentCache.delete(oldestKey);
            }
            qualityAssessmentCache.set(qualityKey, {
              ...assessment,
              tags: assessment.tags.map((t) => ({ ...t })),
            });
          }
          assessedCount += 1;
          if (!isJsdomEnv() && assessedCount % 6 === 0) {
            await new Promise<void>((r) => setTimeout(r, 0));
          }
        }
      }
      const groups = rawGroups.map((g) => sortAndAnnotateDuplicateGroupTs(g, photoById, assessedById));
      const duplicateGroupCount = groups.filter((g) => g.kind === "duplicate").length;
      const burstGroupCount = groups.filter((g) => g.kind === "burst").length;
      const elapsed = (typeof performance !== "undefined" ? performance.now() : Date.now()) - t0;
      return {
        scannedCount: state.catalog.length,
        duplicateGroupCount,
        burstGroupCount,
        offlineCount: offlinePhotoIds.length,
        offlinePhotoIds,
        groups,
        durationMs: Math.max(0, Math.round(elapsed * 100) / 100),
      };
    },

    async exportContactSheet(options: ContactSheetOptions): Promise<ContactSheetResult> {
      return exportContactSheetBrowser(state, options);
    },

    async mergeHdrBracket(
      photoIds: string[],
      align?: boolean
    ): Promise<PhotoRecord> {
      const alignFrames = align ?? true;
      await state.ensureInitialized();
      const ids = Array.isArray(photoIds) ? photoIds.filter(Boolean) : [];
      if (ids.length < 2) {
        throw new Error(`Merge HDR requires at least 2 photos, got ${ids.length}`);
      }
      const sources: PhotoRecord[] = [];
      for (const pid of ids) {
        const found = state.catalog.find((p) => p.id === pid);
        if (!found) throw new Error(`Photo not found: ${pid}`);
        sources.push(found);
      }
      const first = sources[0];
      const { renderDemoImage } = await loadDemoGalleryModule();

      const sourceDataUrls: string[] = [];
      for (const photo of sources) {
        const imported =
          (await state.getImportedMediaAsync(photo.id)) ??
          (photo.parentPhotoId
            ? await state.getImportedMediaAsync(photo.parentPhotoId)
            : null);
        if (imported && (imported.previewDataUrl || imported.thumbnailDataUrl)) {
          sourceDataUrls.push(imported.previewDataUrl || imported.thumbnailDataUrl);
        } else if (!photo.filePath.startsWith("browser://")) {
          sourceDataUrls.push(
            renderDemoImage(resolveDemoSpecId(photo), "preview").dataUrl
          );
        } else {
          sourceDataUrls.push("");
        }
      }

      let outW = Math.max(1, first.width || 1200);
      let outH = Math.max(1, first.height || 800);
      let previewDataUrl = sourceDataUrls[0] || HDR_FALLBACK_PNG_DATA_URL;
      let thumbnailDataUrl = previewDataUrl;
      const mimeType = "image/png";
      let fusedOnCanvas = false;

      if (
        typeof document !== "undefined" &&
        typeof Image !== "undefined" &&
        !isJsdomEnv() &&
        sourceDataUrls.every((u) => u.length > 0)
      ) {
        try {
          const imgs = await Promise.all(
            sourceDataUrls.map((u) => loadImageFromDataUrl(u))
          );
          const natW = Math.max(1, imgs[0].naturalWidth || outW);
          const natH = Math.max(1, imgs[0].naturalHeight || outH);
          const scale = Math.min(1, HDR_BROWSER_MAX_EDGE / Math.max(natW, natH));
          const rasterW = Math.max(1, Math.round(natW * scale));
          const rasterH = Math.max(1, Math.round(natH * scale));

          const workCanvas = document.createElement("canvas");
          workCanvas.width = rasterW;
          workCanvas.height = rasterH;
          const workCtx = workCanvas.getContext("2d", { willReadFrequently: true });
          if (workCtx) {
            const rgbaFrames: Uint8ClampedArray[] = [];
            for (const img of imgs) {
              workCtx.clearRect(0, 0, rasterW, rasterH);
              workCtx.drawImage(img, 0, 0, rasterW, rasterH);
              rgbaFrames.push(
                new Uint8ClampedArray(workCtx.getImageData(0, 0, rasterW, rasterH).data)
              );
            }
            const fusedRgba = fuseExposureBracketRgba(rgbaFrames, rasterW, rasterH, {
              alignFrames,
            });
            const outData = workCtx.createImageData(rasterW, rasterH);
            outData.data.set(fusedRgba);
            workCtx.putImageData(outData, 0, 0);
            previewDataUrl = workCanvas.toDataURL("image/png");
            outW = rasterW;
            outH = rasterH;

            const thumbScale = Math.min(
              1,
              HDR_THUMB_MAX_EDGE / Math.max(rasterW, rasterH)
            );
            const thumbCanvas = document.createElement("canvas");
            thumbCanvas.width = Math.max(1, Math.round(rasterW * thumbScale));
            thumbCanvas.height = Math.max(1, Math.round(rasterH * thumbScale));
            const thumbCtx = thumbCanvas.getContext("2d");
            if (thumbCtx) {
              thumbCtx.drawImage(
                workCanvas,
                0,
                0,
                thumbCanvas.width,
                thumbCanvas.height
              );
              thumbnailDataUrl = thumbCanvas.toDataURL("image/jpeg", 0.88);
            } else {
              thumbnailDataUrl = previewDataUrl;
            }
            fusedOnCanvas = true;
          }
        } catch {
          fusedOnCanvas = false;
        }
      }

      if (!fusedOnCanvas) {
        const syntheticFrames = sources.map((_, idx) =>
          buildSyntheticBracketFrame(16, 16, idx, sources.length)
        );
        fuseExposureBracketRgba(syntheticFrames, 16, 16, { alignFrames });
      }

      const id = generateUuid();
      const existingLower = new Set(
        state.catalog.map((p) => p.fileName.toLowerCase())
      );
      const fileName = buildHdrFileName(first.fileName, existingLower);
      const nowIso = new Date().toISOString();

      const hdrRecord: PhotoRecord = {
        ...cloneRecord(first),
        id,
        filePath: `browser://${id}/${fileName}`,
        fileName,
        width: outW,
        height: outH,
        fileSize: Math.max(first.fileSize, previewDataUrl.length),
        format: "png",
        importedAt: nowIso,
        edits: normalizeEditSettings(DEFAULT_EDIT_SETTINGS),
        isVirtualCopy: false,
        parentPhotoId: null,
        copyName: null,
        stackId: null,
        stackOrder: 0,
      };

      await state.setImportedMedia(id, {
        thumbnailDataUrl,
        previewDataUrl,
        width: outW,
        height: outH,
        mimeType,
      });
      state.catalog.unshift(hdrRecord);
      state.persist();
      return cloneRecord(hdrRecord);
    },
  };
}
