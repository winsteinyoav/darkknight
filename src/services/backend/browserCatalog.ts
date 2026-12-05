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
  createNeutralRawPlaceholderDataUrl,
  extractEmbeddedJpeg,
  parseCr3BytesForBrowser,
  readFileAsUint8Array,
  readJpegExifOrientation,
  shouldApplyManualOrientation,
  sniffImageDimensions,
  uint8ArrayToDataUrl,
} from "./browserCr3Import";
import { extractWorldwideRawPreviewFromBytes } from "./browserRawPreview";
import {
  bytesToTempImageUrl,
  computeOrientedDimensions,
  detectEffectiveExtensionFromBytes,
  detectMimeTypeFromBytes,
  downscaleImportedDataUrl,
  formatBytesDiagnostic,
} from "./browserMediaResize";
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
      const fileList = Array.from(files ?? []);
      await state.ensureInitialized();
      const added: PhotoRecord[] = [];
      let skippedCount = 0;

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

        const bytes = await readFileAsUint8Array(file);
        const effectiveExt = detectEffectiveExtensionFromBytes(bytes, ext);
        const id = generateUuid();
        const importedAt = new Date().toISOString();
        const format = effectiveExt === "jpg" ? "jpeg" : effectiveExt;

        let width = 1200;
        let height = 800;
        let capturedAt: string | null =
          typeof file.lastModified === "number" && file.lastModified > 0
            ? new Date(file.lastModified).toISOString()
            : null;
        let exif: PhotoRecord["exif"] = {
          cameraMake: null, cameraModel: null, lens: null,
          iso: null, shutterSpeed: null, aperture: null, focalLength: null,
        };
        let previewDataUrl: string;
        let thumbnailDataUrl: string;
        let mimeType = "image/jpeg";
        let fallbackOrientation = 1;
        const isRawFile = RAW_BROWSER_IMPORT_EXTS.has(effectiveExt);

        if (effectiveExt === "cr3") {
          const parsed = parseCr3BytesForBrowser(bytes);
          exif = { ...parsed.exif };
          if (parsed.capturedAt) capturedAt = parsed.capturedAt;
          const prevBytes = parsed.previewJpeg ?? parsed.thumbnailJpeg;
          const thumbBytes = parsed.thumbnailJpeg ?? parsed.previewJpeg;
          const cr3Orientation = parsed.orientation ?? 1;
          fallbackOrientation = cr3Orientation;
          if (parsed.width > 0 && parsed.height > 0) {
            width = parsed.width;
            height = parsed.height;
          } else if (prevBytes) {
            const dims = sniffImageDimensions(prevBytes);
            if (dims) { width = dims.width; height = dims.height; }
          }
          const orientedDims = computeOrientedDimensions(width, height, cr3Orientation);
          const manualOrientation = shouldApplyManualOrientation(prevBytes, cr3Orientation)
            ? cr3Orientation
            : 1;
          if (prevBytes && prevBytes.length > 0) {
            const prevSrc = bytesToTempImageUrl(prevBytes, "image/jpeg");
            const thumbSrc =
              thumbBytes && thumbBytes.length > 0
                ? bytesToTempImageUrl(thumbBytes, "image/jpeg")
                : null;
            try {
              const resized = await downscaleImportedDataUrl(
                prevSrc.url,
                "image/jpeg",
                width,
                height,
                `${file.name} (CR3)`,
                thumbSrc?.url ?? null,
                manualOrientation
              );
              previewDataUrl = resized.previewDataUrl;
              thumbnailDataUrl = resized.thumbnailDataUrl;
              mimeType = resized.mimeType;
            } finally {
              prevSrc.revoke();
              thumbSrc?.revoke();
            }
            width = orientedDims.width;
            height = orientedDims.height;
          } else {
            width = orientedDims.width;
            height = orientedDims.height;
            previewDataUrl = createNeutralRawPlaceholderDataUrl(
              `${file.name} (CR3)`, Math.min(width, 640), Math.min(height, 480)
            );
            thumbnailDataUrl = previewDataUrl;
            mimeType = "image/svg+xml";
          }
        } else if (
          effectiveExt === "jpeg" || effectiveExt === "jpg" || effectiveExt === "png" ||
          effectiveExt === "webp" || effectiveExt === "heic" || effectiveExt === "heif" ||
          effectiveExt === "hif"
        ) {
          const extMime =
            effectiveExt === "png"
              ? "image/png"
              : effectiveExt === "webp"
                ? "image/webp"
                : effectiveExt === "heic" || effectiveExt === "heif" || effectiveExt === "hif"
                  ? "image/heic"
                  : "image/jpeg";
          mimeType = detectMimeTypeFromBytes(bytes, extMime);
          const dims = sniffImageDimensions(bytes);
          if (dims) { width = dims.width; height = dims.height; }
          if (bytes.length > 0) {
            const src = bytesToTempImageUrl(bytes, mimeType);
            try {
              const resized = await downscaleImportedDataUrl(
                src.url, mimeType, width, height, file.name, null, 1, file
              );
              const isRealRasterMagic =
                (bytes[0] === 0xff && bytes[1] === 0xd8) ||
                (bytes[0] === 0x89 && bytes[1] === 0x50) ||
                (bytes[0] === 0x52 && bytes[1] === 0x49);
              if (
                resized.decodeFailed &&
                isRealRasterMagic &&
                bytes.byteLength <= 12_000_000 &&
                (mimeType === "image/jpeg" || mimeType === "image/png" || mimeType === "image/webp")
              ) {
                const rawUrl = uint8ArrayToDataUrl(bytes, mimeType);
                previewDataUrl = rawUrl;
                thumbnailDataUrl = rawUrl;
              } else if (resized.decodeFailed) {
                const diag = formatBytesDiagnostic(
                  bytes, file.type || "", mimeType, resized.failureReason ?? "decode-fail"
                );
                previewDataUrl = createNeutralRawPlaceholderDataUrl(file.name, 480, 320, diag);
                thumbnailDataUrl = previewDataUrl;
                mimeType = "image/svg+xml";
              } else {
                previewDataUrl = resized.previewDataUrl;
                thumbnailDataUrl = resized.thumbnailDataUrl;
                width = resized.width;
                height = resized.height;
                mimeType = resized.mimeType;
              }
            } finally {
              src.revoke();
            }
          } else {
            const diag = formatBytesDiagnostic(bytes, file.type || "", mimeType, "0-bytes");
            previewDataUrl = createNeutralRawPlaceholderDataUrl(file.name, 480, 320, diag);
            thumbnailDataUrl = previewDataUrl;
            mimeType = "image/svg+xml";
          }
        } else {
          const worldwide = extractWorldwideRawPreviewFromBytes(bytes, file.name);
          const embedded = worldwide?.jpegBytes ?? extractEmbeddedJpeg(bytes);
          const rawOrientation =
            worldwide?.orientation ?? (embedded ? readJpegExifOrientation(embedded) ?? 1 : 1);
          fallbackOrientation = rawOrientation;
          if (embedded && embedded.length > 0) {
            const dims = sniffImageDimensions(embedded);
            if (dims) { width = dims.width; height = dims.height; }
            const orientedDims = computeOrientedDimensions(width, height, rawOrientation);
            const manualOrientation = shouldApplyManualOrientation(embedded, rawOrientation)
              ? rawOrientation
              : 1;
            const src = bytesToTempImageUrl(embedded, "image/jpeg");
            try {
              const resized = await downscaleImportedDataUrl(
                src.url,
                "image/jpeg",
                width,
                height,
                `${ext.toUpperCase()} RAW`,
                null,
                manualOrientation
              );
              previewDataUrl = resized.previewDataUrl;
              thumbnailDataUrl = resized.thumbnailDataUrl;
              mimeType = resized.mimeType;
            } finally {
              src.revoke();
            }
            width = orientedDims.width;
            height = orientedDims.height;
          } else {
            previewDataUrl = createNeutralRawPlaceholderDataUrl(
              `${ext.toUpperCase()} RAW`, 480, 320
            );
            thumbnailDataUrl = previewDataUrl;
            mimeType = "image/svg+xml";
          }
        }

        const effectiveFileSize = file.size > 0 ? file.size : bytes.byteLength;
        const rememberedDiscard = isPhotoRememberedDiscarded({
          fileName: file.name,
          capturedAt,
          fileSize: effectiveFileSize,
        });
        const record: PhotoRecord = {
          id,
          filePath: `browser://${id}/${file.name}`,
          fileName: file.name,
          folderPath: "Local Browser Import",
          width,
          height,
          fileSize: effectiveFileSize,
          format,
          capturedAt,
          importedAt,
          rating: 0,
          flag: rememberedDiscard ? "reject" : "none",
          colorLabel: "none",
          exif,
          edits: createDefaultEditSettings(),
          isVirtualCopy: false,
          parentPhotoId: null,
          copyName: null,
          keywords: [],
        };

        await state.setImportedMedia(id, {
          thumbnailDataUrl,
          previewDataUrl,
          width,
          height,
          mimeType,
          previewSource: isRawFile ? "embedded-jpeg" : undefined,
        });
        state.catalog.push(record);
        added.push(record);

        if (
          isRawFile &&
          bytes.byteLength > 0 &&
          typeof Blob !== "undefined" &&
          isRawWasmSupported()
        ) {
          // Persist the disk-backed File/Blob directly without copying 30 MB into an extra Uint8Array
          const rawBlob: Blob = file instanceof Blob ? file : new Blob([bytes.slice()]);
          await saveRawOriginalToIdb(id, rawBlob, {
            fileName: file.name,
            ext: effectiveExt,
            byteLength: bytes.byteLength,
          });
          scheduleWasmRawUpgrade(state, id, fallbackOrientation, "normal");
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
          scheduleWasmRawUpgrade(state, photo.parentPhotoId ?? photo.id, 1, "high");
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
      await state.ensureInitialized();
      const existingIds = new Set(state.catalog.map((p) => p.id));
      const { createDemoPhotoRecords } = await loadDemoGalleryModule();
      const allDemo = createDemoPhotoRecords();
      const newlyAdded = allDemo.filter((p) => !existingIds.has(p.id));
      state.catalog = [...state.catalog, ...newlyAdded];
      state.markSeeded();
      state.persist();
      return {
        importedCount: newlyAdded.length,
        skippedCount: allDemo.length - newlyAdded.length,
        photos: newlyAdded.map(cloneRecord),
      };
    },

    async enhancePhotoSuperRes(
      photoId: string,
      options: SuperResolutionOptions
    ): Promise<SuperResolutionResult> {
      return runBrowserEnhancePhotoSuperRes(state, photoId, options);
    },
  };
}
