import {
  BUILT_IN_EXPORT_PRESETS, BUILT_IN_EXPORT_PRESET_IDS, BatchXmpExportItem, BatchXmpExportResult,
  CatalogBackupResult, CatalogRestoreResult, CatalogScanReport, ContactSheetOptions,
  ContactSheetResult, CreateExportPresetInput, DkCatalogBackupFile, ExportFormat,
  ExportPresetRecord, PhotoRecord, XmpSidecarResult, normalizeEditSettings,
  normalizeIptcMetadata, normalizeKeywordsList, sanitizeOutputSharpeningOptions,
} from "../../types/darkknight";
import {
  PerceptualHashEntry, clusterPhotoDuplicates, computeDHash64, deterministicFallbackHash64,
} from "../../engine/perceptualHash";
import {
  decodeDataUrlToSmallRgba, exportContactSheetBrowser, triggerBrowserDownload,
} from "./browserExport";
import type { BrowserBackendState } from "./browserState";
import {
  buildBatchXmpBundle, parseAndValidateCatalogBackup, parseXmpSidecar, serializePhotoToXmp,
} from "./browserXmp";
import {
  BackendService, cloneExportPreset, clonePreset, cloneRecord, cloneSnapshot,
  generateUuid, loadDemoGalleryModule, resolveDemoSpecId, sanitizeExportWatermark,
  sortExportPresets,
} from "./types";

export type BrowserStudioHelperMethods = Pick<
  BackendService,
  | "exportXmpSidecar" | "importXmpSidecar"
  | "listExportPresets" | "createExportPreset" | "deleteExportPreset"
  | "backupCatalog" | "restoreCatalog" | "exportXmpSidecarsBatch"
  | "scanCatalogDuplicatesAndIntegrity" | "exportContactSheet"
>;

export function createBrowserStudioHelperMethods(
  state: BrowserBackendState
): BrowserStudioHelperMethods {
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
      const format: ExportFormat =
        input.format === "png" ||
        input.format === "webp" ||
        input.format === "tiff16"
          ? input.format
          : "jpeg";
      const quality =
        typeof input.quality === "number" && Number.isFinite(input.quality)
          ? Math.max(1, Math.min(100, Math.round(input.quality)))
          : 90;
      const maxEdge =
        typeof input.maxEdge === "number" &&
        Number.isFinite(input.maxEdge) &&
        input.maxEdge > 0
          ? Math.round(input.maxEdge)
          : null;
      const namingTemplate =
        typeof input.namingTemplate === "string" &&
        input.namingTemplate.trim().length > 0
          ? input.namingTemplate.trim()
          : "{original}_edited";
      const outputSharpening = sanitizeOutputSharpeningOptions(
        input.outputSharpening
      );
      const rawCs = (input as { colorSpace?: string }).colorSpace;
      const colorSpace =
        rawCs === "displayP3" || rawCs === "adobeRgb" || rawCs === "srgb"
          ? rawCs
          : undefined;
      const record: ExportPresetRecord = {
        id: generateUuid(),
        name: trimmedName,
        isBuiltin: false,
        format,
        quality,
        maxEdge,
        namingTemplate,
        watermark: sanitizeExportWatermark(input.watermark ?? null),
        ...(outputSharpening ? { outputSharpening } : {}),
        ...(colorSpace ? { colorSpace } : {}),
        createdAt: new Date().toISOString(),
      } as ExportPresetRecord;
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
      const hashCache = new Map<string, bigint>();
      const entries: PerceptualHashEntry[] = [];
      const { renderDemoImage } = await loadDemoGalleryModule();

      for (const photo of state.catalog) {
        const fp = (photo.filePath ?? "").trim();
        if (!fp || fp.startsWith("missing://") || fp.startsWith("offline://")) {
          offlinePhotoIds.push(photo.id);
        }
        const sourceKey = photo.parentPhotoId
          ? `master:${photo.parentPhotoId}`
          : fp.startsWith("demo://")
            ? `demo:${resolveDemoSpecId(photo)}`
            : fp.length > 0
              ? `file:${fp}`
              : `name:${photo.fileName.toLowerCase()}`;

        let hash = hashCache.get(sourceKey);
        if (hash === undefined) {
          const imported =
            (await state.getImportedMediaAsync(photo.id)) ??
            (photo.parentPhotoId ? await state.getImportedMediaAsync(photo.parentPhotoId) : null);
          const dataUrl = imported
            ? imported.thumbnailDataUrl || imported.previewDataUrl
            : fp.startsWith("demo://")
              ? renderDemoImage(resolveDemoSpecId(photo), "thumbnail").dataUrl
              : "";
          const decoded = dataUrl ? await decodeDataUrlToSmallRgba(dataUrl, 36) : null;
          hash = decoded
            ? computeDHash64(decoded.rgba, decoded.width, decoded.height)
            : deterministicFallbackHash64(sourceKey);
          hashCache.set(sourceKey, hash);
        }
        entries.push({
          photoId: photo.id,
          hash,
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

      const groups = clusterPhotoDuplicates(entries, maxHamming);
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
  };
}
