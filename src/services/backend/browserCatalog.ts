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
  loadRawOriginalFromIdb,
  saveRawOriginalToIdb,
} from "./browserIdbCache";
import {
  decodeRawViaWasm,
  isRawWasmSupported,
  prioritizeRawWasmPhoto,
} from "../../engine/rawWasmClient";
import { isJsdomEnv } from "../../engine/previewImageCache";
import { isPhotoRememberedDiscarded } from "../discardMemory";
import { getDriveFileMeta } from "../driveFileMeta";
import { lookupProcessedPhoto } from "../processedLedger";
import { dedupePreferCr3Batch } from "../rawPairDedupe";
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

const wasmUpgradeInFlight = new Set<string>();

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
      const existingByNameSize = new Set<string>();
      const existingByNameCapture = new Set<string>();
      for (const p of state.catalog) {
        if (p.sourceUid) existingBySourceUid.add(p.sourceUid);
        const lower = (p.fileName || "").trim().toLowerCase();
        if (lower && p.fileSize > 0) existingByNameSize.add(`${lower}|${Math.round(p.fileSize)}`);
        if (lower && p.capturedAt) existingByNameCapture.add(`${lower}|${p.capturedAt}`);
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
        const lowerName = file.name.trim().toLowerCase();
        const preFileSize = driveMeta?.realFileSize ?? file.size;
        if (driveMeta?.sourceUid && existingBySourceUid.has(driveMeta.sourceUid)) {
          skippedCount++;
          continue;
        }
        if (preFileSize > 0 && existingByNameSize.has(`${lowerName}|${Math.round(preFileSize)}`)) {
          skippedCount++;
          continue;
        }

        const bytes = await readFileAsUint8Array(file);
        const effectiveExt = detectEffectiveExtensionFromBytes(bytes, ext);
        const id = generateUuid();
        const importedAt = new Date().toISOString();
        const format = effectiveExt === "jpg" ? "jpeg" : effectiveExt;

        const isRawFile = RAW_BROWSER_IMPORT_EXTS.has(effectiveExt);
        const decoded = await decodeSingleBrowserFile(file, bytes, ext, effectiveExt);
        const {
          width,
          height,
          capturedAt,
          exif,
          previewDataUrl,
          thumbnailDataUrl,
          mimeType,
          fallbackOrientation,
        } = decoded;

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

        const ledgerHit = lookupProcessedPhoto(
          {
            fileName: file.name,
            capturedAt,
            fileSize: effectiveFileSize,
          },
          driveMeta?.sourceUid ?? null
        );
        const rememberedDiscard =
          ledgerHit?.disposition === "skipped" ||
          isPhotoRememberedDiscarded({
            fileName: file.name,
            capturedAt,
            fileSize: effectiveFileSize,
          });
        const rememberedDelivered = ledgerHit?.disposition === "delivered";
        const isSmartPreviewOnly = Boolean(driveMeta?.isSmartPreview);
        const record: PhotoRecord = {
          id,
          filePath: `browser://${id}/${file.name}`,
          fileName: file.name,
          folderPath: driveMeta ? "Google Drive" : "Local Browser Import",
          width,
          height,
          fileSize: effectiveFileSize,
          format,
          capturedAt,
          importedAt,
          rating: 0,
          flag: rememberedDiscard ? "reject" : rememberedDelivered ? "pick" : "none",
          colorLabel: "none",
          exif,
          edits: createDefaultEditSettings(),
          isVirtualCopy: false,
          parentPhotoId: null,
          copyName: null,
          keywords: [],
          sourceUid: driveMeta?.sourceUid ?? null,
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
        state.catalog.push(record);
        added.push(record);
        if (record.sourceUid) existingBySourceUid.add(record.sourceUid);
        if (effectiveFileSize > 0) existingByNameSize.add(`${lowerName}|${Math.round(effectiveFileSize)}`);
        if (capturedAt) existingByNameCapture.add(`${lowerName}|${capturedAt}`);

        if (
          !isSmartPreviewOnly &&
          !isJsdomEnv() &&
          typeof Worker !== "undefined" &&
          bytes.byteLength > 0 &&
          typeof Blob !== "undefined"
        ) {
          // Persist the disk-backed full-resolution File/Blob for BOTH RAW and standard
          // photos so zooming in can display true native quality (0 extra RAM in Fit mode).
          const rawBlob: Blob = file instanceof Blob ? file : new Blob([bytes.slice()]);
          await saveRawOriginalToIdb(id, rawBlob, {
            fileName: file.name,
            ext: effectiveExt,
            byteLength: bytes.byteLength,
          });
          if (isRawFile && isRawWasmSupported()) {
            scheduleWasmRawUpgrade(state, id, fallbackOrientation, "normal");
          }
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
      const imported = await resolveImportedMediaAsync(state, photo);
      if (imported) {
        return {
          photoId: photo.id, dataUrl: imported.thumbnailDataUrl,
          width: imported.width, height: imported.height, mimeType: imported.mimeType,
        };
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
        if (imported.previewSource === "embedded-jpeg" && isRawWasmSupported()) {
          scheduleWasmRawUpgrade(
            state,
            photo.parentPhotoId ?? photo.id,
            imported.orientation ?? 1,
            "high"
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

    async getPhotoFullResPreview(photoId: string): Promise<ImageDataResponse | null> {
      await state.ensureInitialized();
      const photo = state.catalog.find((p) => p.id === photoId);
      if (!photo) return null;
      return resolveBrowserFullResZoomPreview(state, photo);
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
