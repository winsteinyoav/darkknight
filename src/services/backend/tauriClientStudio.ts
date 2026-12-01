import {
  AutoStackResult,
  BatchExportOptions,
  BatchExportResult,
  BatchXmpExportResult,
  CatalogBackupResult,
  CatalogRestoreResult,
  CatalogScanReport,
  CollectionPhotosInput,
  CollectionRecord,
  ContactSheetOptions,
  ContactSheetResult,
  CreateCollectionInput,
  CreateExportPresetInput,
  CreateSmartCollectionInput,
  ExportOptions,
  ExportPresetRecord,
  ExportResult,
  KeywordRecord,
  PhotoRecord,
  ShiftCaptureTimeInput,
  ShiftCaptureTimeResult,
  SmartCollectionRecord,
  StackOperationResult,
  SuperResolutionOptions,
  SuperResolutionResult,
  XmpSidecarResult,
  normalizeKeywordTag,
  sanitizeExportBorderOptions,
  sanitizeExportColorSpace,
  sanitizeOutputSharpeningOptions,
} from "../../types/darkknight";
import { BackendService, cloneExportPreset, cloneRecord } from "./types";

export interface TauriClientStudioContext {
  demoFallback: BackendService;
  demoCopyIds: Set<string>;
  isDemoEnabled: () => boolean;
  isDemoOrDemoCopy: (photoId: string) => boolean;
  invokeCmd: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
}

export type TauriClientStudioMethods = Pick<
  BackendService,
  | "exportPhoto"
  | "exportBatch"
  | "listCollections"
  | "createCollection"
  | "deleteCollection"
  | "addToCollection"
  | "removeFromCollection"
  | "listKeywords"
  | "addKeywords"
  | "removeKeyword"
  | "listSmartCollections"
  | "createSmartCollection"
  | "deleteSmartCollection"
  | "exportXmpSidecar"
  | "importXmpSidecar"
  | "exportXmpSidecarsBatch"
  | "listExportPresets"
  | "createExportPreset"
  | "deleteExportPreset"
  | "enhancePhotoSuperRes"
  | "backupCatalog"
  | "restoreCatalog"
  | "scanCatalogDuplicatesAndIntegrity"
  | "exportContactSheet"
  | "shiftCaptureTimeBatch"
  | "stackPhotos"
  | "unstackPhotos"
  | "autoStackByCaptureTime"
>;

export function createTauriClientStudioMethods(
  ctx: TauriClientStudioContext
): TauriClientStudioMethods {
  const { demoFallback, demoCopyIds, isDemoEnabled, isDemoOrDemoCopy, invokeCmd } = ctx;

  return {
    async exportPhoto(photoId: string, options: ExportOptions): Promise<ExportResult> {
      const cleanSharpen = sanitizeOutputSharpeningOptions(options.outputSharpening);
      const cleanBorder = sanitizeExportBorderOptions(options.border);
      const normalizedOptions: ExportOptions = {
        ...options,
        includeExif: options.includeExif ?? true,
        colorSpace: sanitizeExportColorSpace(options.colorSpace),
        ...(cleanSharpen ? { outputSharpening: cleanSharpen } : {}),
        ...(cleanBorder ? { border: cleanBorder } : {}),
      };
      if (!cleanSharpen) delete normalizedOptions.outputSharpening;
      if (!cleanBorder) delete normalizedOptions.border;
      if (isDemoOrDemoCopy(photoId)) {
        return demoFallback.exportPhoto(photoId, normalizedOptions);
      }
      return invokeCmd<ExportResult>("export_photo", {
        photoId,
        options: normalizedOptions,
      });
    },

    async exportBatch(options: BatchExportOptions): Promise<BatchExportResult> {
      const cleanSharpen = sanitizeOutputSharpeningOptions(options.outputSharpening);
      const cleanBorder = sanitizeExportBorderOptions(options.border);
      const normalizedOptions: BatchExportOptions = {
        ...options,
        includeExif: options.includeExif ?? true,
        colorSpace: sanitizeExportColorSpace(options.colorSpace),
        ...(cleanSharpen ? { outputSharpening: cleanSharpen } : {}),
        ...(cleanBorder ? { border: cleanBorder } : {}),
      };
      if (!cleanSharpen) delete normalizedOptions.outputSharpening;
      if (!cleanBorder) delete normalizedOptions.border;
      const allDemo =
        isDemoEnabled() &&
        normalizedOptions.photoIds.length > 0 &&
        normalizedOptions.photoIds.every((id) => isDemoOrDemoCopy(id));
      if (allDemo) return demoFallback.exportBatch(normalizedOptions);
      return invokeCmd<BatchExportResult>("export_batch", {
        options: normalizedOptions,
      });
    },

    async listCollections(): Promise<CollectionRecord[]> {
      return invokeCmd<CollectionRecord[]>("list_collections", {});
    },

    async createCollection(input: CreateCollectionInput): Promise<CollectionRecord> {
      return invokeCmd<CollectionRecord>("create_collection", { input });
    },

    async deleteCollection(collectionId: string): Promise<boolean> {
      return invokeCmd<boolean>("delete_collection", { collectionId });
    },

    async addToCollection(input: CollectionPhotosInput): Promise<CollectionRecord> {
      return invokeCmd<CollectionRecord>("add_to_collection", { input });
    },

    async removeFromCollection(
      input: CollectionPhotosInput
    ): Promise<CollectionRecord> {
      return invokeCmd<CollectionRecord>("remove_from_collection", { input });
    },

    async listKeywords(): Promise<KeywordRecord[]> {
      const diskKws = await invokeCmd<KeywordRecord[]>("list_keywords", {});
      if (!isDemoEnabled()) return diskKws;
      const demoKws = await demoFallback.listKeywords();
      const merged = new Map<string, KeywordRecord>();
      for (const kw of [...diskKws, ...demoKws]) {
        const key = normalizeKeywordTag(kw.name);
        const existing = merged.get(key);
        if (existing) existing.photoCount += kw.photoCount;
        else merged.set(key, { ...kw, name: key });
      }
      return Array.from(merged.values()).sort((a, b) =>
        b.photoCount !== a.photoCount
          ? b.photoCount - a.photoCount
          : a.name.localeCompare(b.name)
      );
    },

    async addKeywords(photoId: string, keywords: string[]): Promise<PhotoRecord> {
      if (isDemoOrDemoCopy(photoId)) {
        return demoFallback.addKeywords(photoId, keywords);
      }
      return cloneRecord(
        await invokeCmd<PhotoRecord>("add_keywords", { photoId, keywords })
      );
    },

    async removeKeyword(photoId: string, keyword: string): Promise<PhotoRecord> {
      if (isDemoOrDemoCopy(photoId)) {
        return demoFallback.removeKeyword(photoId, keyword);
      }
      return cloneRecord(
        await invokeCmd<PhotoRecord>("remove_keyword", { photoId, keyword })
      );
    },

    async listSmartCollections(): Promise<SmartCollectionRecord[]> {
      return invokeCmd<SmartCollectionRecord[]>("list_smart_collections", {});
    },

    async createSmartCollection(
      input: CreateSmartCollectionInput
    ): Promise<SmartCollectionRecord> {
      return invokeCmd<SmartCollectionRecord>("create_smart_collection", { input });
    },

    async deleteSmartCollection(smartCollectionId: string): Promise<boolean> {
      return invokeCmd<boolean>("delete_smart_collection", { smartCollectionId });
    },

    async exportXmpSidecar(photoId: string): Promise<XmpSidecarResult> {
      if (isDemoOrDemoCopy(photoId)) return demoFallback.exportXmpSidecar(photoId);
      return invokeCmd<XmpSidecarResult>("export_xmp_sidecar", { photoId });
    },

    async importXmpSidecar(
      photoId: string,
      xmpXml?: string | null
    ): Promise<PhotoRecord> {
      if (isDemoOrDemoCopy(photoId)) {
        return demoFallback.importXmpSidecar(photoId, xmpXml);
      }
      return cloneRecord(
        await invokeCmd<PhotoRecord>("import_xmp_sidecar", {
          photoId,
          xmpXml: xmpXml ?? null,
        })
      );
    },

    async exportXmpSidecarsBatch(
      photoIds: string[]
    ): Promise<BatchXmpExportResult & { bundleText?: string }> {
      const allDemo =
        isDemoEnabled() &&
        photoIds.length > 0 &&
        photoIds.every((id) => isDemoOrDemoCopy(id));
      if (allDemo) {
        return demoFallback.exportXmpSidecarsBatch(photoIds);
      }
      return invokeCmd<BatchXmpExportResult>("export_xmp_sidecars_batch", {
        photoIds,
      });
    },

    async listExportPresets(): Promise<ExportPresetRecord[]> {
      return (
        await invokeCmd<ExportPresetRecord[]>("list_export_presets", {})
      ).map(cloneExportPreset);
    },

    async createExportPreset(
      input: CreateExportPresetInput
    ): Promise<ExportPresetRecord> {
      const cleanSharpen = sanitizeOutputSharpeningOptions(input.outputSharpening);
      const normalizedInput: CreateExportPresetInput = {
        ...input,
        ...(input.colorSpace
          ? { colorSpace: sanitizeExportColorSpace(input.colorSpace) }
          : {}),
        ...(cleanSharpen ? { outputSharpening: cleanSharpen } : {}),
      };
      if (!cleanSharpen) delete normalizedInput.outputSharpening;
      return cloneExportPreset(
        await invokeCmd<ExportPresetRecord>("create_export_preset", {
          input: normalizedInput,
        })
      );
    },

    async deleteExportPreset(presetId: string): Promise<boolean> {
      return invokeCmd<boolean>("delete_export_preset", { presetId });
    },

    async enhancePhotoSuperRes(
      photoId: string,
      options: SuperResolutionOptions
    ): Promise<SuperResolutionResult> {
      if (isDemoOrDemoCopy(photoId)) {
        const res = await demoFallback.enhancePhotoSuperRes(photoId, options);
        demoCopyIds.add(res.photo.id);
        return res;
      }
      const res = await invokeCmd<SuperResolutionResult>(
        "enhance_photo_super_res",
        { photoId, options }
      );
      return { ...res, photo: cloneRecord(res.photo) };
    },

    async backupCatalog(
      destPath?: string
    ): Promise<CatalogBackupResult & { payloadJson?: string }> {
      let targetPath = typeof destPath === "string" ? destPath.trim() : "";
      if (!targetPath) {
        const { save } = await import("@tauri-apps/plugin-dialog");
        const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, "");
        const chosen = await save({
          title: "Save Catalog Backup",
          defaultPath: `darkknight-catalog-${stamp}.db`,
          filters: [{ name: "SQLite Catalog Backup", extensions: ["db"] }],
        });
        if (typeof chosen !== "string" || chosen.trim().length === 0) {
          throw new Error("Catalog backup cancelled");
        }
        targetPath = chosen.trim();
      }
      return invokeCmd<CatalogBackupResult>("backup_catalog", {
        destPath: targetPath,
      });
    },

    async restoreCatalog(sourcePathOrJson: string): Promise<CatalogRestoreResult> {
      return invokeCmd<CatalogRestoreResult>("restore_catalog", {
        sourcePath: sourcePathOrJson,
      });
    },

    async scanCatalogDuplicatesAndIntegrity(
      maxHammingDistance?: number | null
    ): Promise<CatalogScanReport> {
      return invokeCmd<CatalogScanReport>("scan_catalog_duplicates_and_integrity", {
        maxHammingDistance: maxHammingDistance ?? null,
      });
    },

    async exportContactSheet(
      options: ContactSheetOptions
    ): Promise<ContactSheetResult> {
      const allDemo =
        isDemoEnabled() &&
        options.photoIds.length > 0 &&
        options.photoIds.every((id) => isDemoOrDemoCopy(id));
      if (allDemo) return demoFallback.exportContactSheet(options);
      return invokeCmd<ContactSheetResult>("export_contact_sheet", { options });
    },

    async shiftCaptureTimeBatch(
      input: ShiftCaptureTimeInput
    ): Promise<ShiftCaptureTimeResult> {
      if (!input || !Array.isArray(input.photoIds) || input.photoIds.length === 0) {
        return { updatedCount: 0, photos: [] };
      }
      const demoIds = input.photoIds.filter((id) => isDemoOrDemoCopy(id));
      const diskIds = input.photoIds.filter((id) => !isDemoOrDemoCopy(id));
      let updatedCount = 0;
      const photos: PhotoRecord[] = [];
      if (diskIds.length > 0) {
        const res = await invokeCmd<ShiftCaptureTimeResult>(
          "shift_capture_time_batch",
          { input: { photoIds: diskIds, offsetSeconds: input.offsetSeconds } }
        );
        updatedCount += res.updatedCount;
        photos.push(...res.photos.map(cloneRecord));
      }
      if (demoIds.length > 0) {
        const res = await demoFallback.shiftCaptureTimeBatch({
          photoIds: demoIds,
          offsetSeconds: input.offsetSeconds,
        });
        updatedCount += res.updatedCount;
        photos.push(...res.photos.map(cloneRecord));
      }
      return { updatedCount, photos };
    },

    async stackPhotos(photoIds: string[]): Promise<StackOperationResult> {
      const allDemo =
        isDemoEnabled() &&
        photoIds.length > 0 &&
        photoIds.every((id) => isDemoOrDemoCopy(id));
      if (allDemo) return demoFallback.stackPhotos(photoIds);
      const res = await invokeCmd<StackOperationResult>("stack_photos", { photoIds });
      return { ...res, photos: res.photos.map(cloneRecord) };
    },

    async unstackPhotos(stackId: string): Promise<StackOperationResult> {
      if (isDemoEnabled()) {
        const demoRes = await demoFallback.unstackPhotos(stackId);
        if (demoRes.count > 0) return demoRes;
      }
      const res = await invokeCmd<StackOperationResult>("unstack_photos", { stackId });
      return { ...res, photos: res.photos.map(cloneRecord) };
    },

    async autoStackByCaptureTime(
      thresholdSeconds?: number | null
    ): Promise<AutoStackResult> {
      const diskRes = await invokeCmd<AutoStackResult>(
        "auto_stack_by_capture_time",
        { thresholdSeconds: thresholdSeconds ?? null }
      );
      const photos = diskRes.photos.map(cloneRecord);
      let stacksCreated = diskRes.stacksCreated;
      let photosStacked = diskRes.photosStacked;
      if (isDemoEnabled()) {
        const demoRes = await demoFallback.autoStackByCaptureTime(thresholdSeconds);
        stacksCreated += demoRes.stacksCreated;
        photosStacked += demoRes.photosStacked;
        photos.push(...demoRes.photos.map(cloneRecord));
      }
      return { stacksCreated, photosStacked, photos };
    },
  };
}
