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
  computeOrientedDimensions,
  downscaleImportedDataUrl,
} from "./browserMediaResize";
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

const SUPPORTED_BROWSER_IMPORT_EXTS = new Set([
  "cr3", "cr2", "dng", "nef", "arw", "raf", "orf", "rw2", "pef", "srw",
  "jpg", "jpeg", "png", "webp",
]);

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
        const id = generateUuid();
        const importedAt = new Date().toISOString();
        const format = ext === "jpg" ? "jpeg" : ext;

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

        if (ext === "cr3") {
          const parsed = parseCr3BytesForBrowser(bytes);
          exif = { ...parsed.exif };
          if (parsed.capturedAt) capturedAt = parsed.capturedAt;
          const prevBytes = parsed.previewJpeg ?? parsed.thumbnailJpeg;
          const thumbBytes = parsed.thumbnailJpeg ?? parsed.previewJpeg;
          const cr3Orientation = parsed.orientation ?? 1;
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
            const rawPrevUrl = uint8ArrayToDataUrl(prevBytes, "image/jpeg");
            const rawThumbUrl =
              thumbBytes && thumbBytes.length > 0
                ? uint8ArrayToDataUrl(thumbBytes, "image/jpeg")
                : null;
            const resized = await downscaleImportedDataUrl(
              rawPrevUrl,
              "image/jpeg",
              width,
              height,
              `${file.name} (CR3)`,
              rawThumbUrl,
              manualOrientation
            );
            previewDataUrl = resized.previewDataUrl;
            thumbnailDataUrl = resized.thumbnailDataUrl;
            mimeType = resized.mimeType;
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
        } else if (ext === "jpeg" || ext === "jpg" || ext === "png" || ext === "webp") {
          mimeType = ext === "png" ? "image/png" : ext === "webp" ? "image/webp" : "image/jpeg";
          const dims = sniffImageDimensions(bytes);
          if (dims) { width = dims.width; height = dims.height; }
          if (bytes.length > 0) {
            const rawUrl = uint8ArrayToDataUrl(bytes, mimeType);
            const resized = await downscaleImportedDataUrl(
              rawUrl, mimeType, width, height, file.name
            );
            previewDataUrl = resized.previewDataUrl;
            thumbnailDataUrl = resized.thumbnailDataUrl;
            width = resized.width;
            height = resized.height;
            mimeType = resized.mimeType;
          } else {
            previewDataUrl = createNeutralRawPlaceholderDataUrl(file.name, 480, 320);
            thumbnailDataUrl = previewDataUrl;
            mimeType = "image/svg+xml";
          }
        } else {
          const worldwide = extractWorldwideRawPreviewFromBytes(bytes, file.name);
          const embedded = worldwide?.jpegBytes ?? extractEmbeddedJpeg(bytes);
          const rawOrientation =
            worldwide?.orientation ?? (embedded ? readJpegExifOrientation(embedded) ?? 1 : 1);
          if (embedded && embedded.length > 0) {
            const dims = sniffImageDimensions(embedded);
            if (dims) { width = dims.width; height = dims.height; }
            const orientedDims = computeOrientedDimensions(width, height, rawOrientation);
            const manualOrientation = shouldApplyManualOrientation(embedded, rawOrientation)
              ? rawOrientation
              : 1;
            const rawUrl = uint8ArrayToDataUrl(embedded, "image/jpeg");
            const resized = await downscaleImportedDataUrl(
              rawUrl,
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

        const record: PhotoRecord = {
          id,
          filePath: `browser://${id}/${file.name}`,
          fileName: file.name,
          folderPath: "Local Browser Import",
          width,
          height,
          fileSize: file.size > 0 ? file.size : bytes.byteLength,
          format,
          capturedAt,
          importedAt,
          rating: 0,
          flag: "none",
          colorLabel: "none",
          exif,
          edits: createDefaultEditSettings(),
          isVirtualCopy: false,
          parentPhotoId: null,
          copyName: null,
          keywords: [],
        };

        await state.setImportedMedia(id, {
          thumbnailDataUrl, previewDataUrl, width, height, mimeType,
        });
        state.catalog.push(record);
        added.push(record);
      }

      if (added.length > 0) state.persist();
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
