import {
  BUILT_IN_EXPORT_PRESETS, BUILT_IN_EXPORT_PRESET_IDS, BatchXmpExportItem, BatchXmpExportResult,
  CatalogBackupResult, CatalogRestoreResult, CatalogScanReport, CollectionPhotosInput,
  CollectionRecord, ContactSheetOptions, ContactSheetResult, CreateCollectionInput,
  CreateExportPresetInput, CreatePresetInput, CreateSmartCollectionInput, CreateSnapshotInput,
  DkCatalogBackupFile, ExportFormat, ExportPresetRecord, KeywordRecord, PhotoRecord,
  PresetRecord, SmartCollectionRecord, SmartCollectionRule, SnapshotRecord, XmpSidecarResult,
  normalizeEditSettings, normalizeIptcMetadata, normalizeKeywordTag, normalizeKeywordsList,
  sanitizeOutputSharpeningOptions,
} from "../../types/darkknight";
import { BUILTIN_PRESETS, BUILTIN_PRESET_IDS } from "../builtinPresets";
import type { StoredCollectionRecord } from "../../store/storageGuard";
import {
  PerceptualHashEntry, clusterPhotoDuplicates, computeDHash64, deterministicFallbackHash64,
} from "../../engine/perceptualHash";
import { triggerBrowserDownload } from "./browserCatalog";
import { decodeDataUrlToSmallRgba, exportContactSheetBrowser } from "./browserExport";
import type { BrowserBackendState } from "./browserState";
import {
  BUILTIN_SMART_COLLECTION_IDS, buildBatchXmpBundle, evaluateSmartCollection,
  parseAndValidateCatalogBackup, parseXmpSidecar, serializePhotoToXmp,
} from "./browserXmp";
import {
  BackendService, cloneExportPreset, clonePreset, cloneRecord, cloneSnapshot,
  generateUuid, loadDemoGalleryModule, resolveDemoSpecId, sanitizeExportWatermark,
  sortExportPresets, sortPresets,
} from "./types";

export type BrowserStudioMethods = Pick<
  BackendService,
  | "listPresets" | "createPreset" | "deletePreset"
  | "listSnapshots" | "createSnapshot" | "deleteSnapshot"
  | "listCollections" | "createCollection" | "deleteCollection" | "addToCollection" | "removeFromCollection"
  | "listKeywords" | "addKeywords" | "removeKeyword"
  | "listSmartCollections" | "createSmartCollection" | "deleteSmartCollection"
  | "exportXmpSidecar" | "importXmpSidecar"
  | "listExportPresets" | "createExportPreset" | "deleteExportPreset"
  | "backupCatalog" | "restoreCatalog" | "exportXmpSidecarsBatch"
  | "scanCatalogDuplicatesAndIntegrity" | "exportContactSheet"
>;

export function createBrowserStudioMethods(
  state: BrowserBackendState
): BrowserStudioMethods {
  return {
    async listPresets(): Promise<PresetRecord[]> {
      await state.ensureInitialized();
      return sortPresets([
        ...BUILTIN_PRESETS.map(clonePreset),
        ...state.userPresets.map(clonePreset),
      ]);
    },

    async createPreset(input: CreatePresetInput): Promise<PresetRecord> {
      await state.ensureInitialized();
      const trimmedName = input.name.trim().slice(0, 64);
      if (!trimmedName) throw new Error("Preset name cannot be empty");
      const trimmedCategory = input.category?.trim();
      const record: PresetRecord = {
        id: generateUuid(),
        name: trimmedName,
        category:
          trimmedCategory && trimmedCategory.length > 0 ? trimmedCategory : "User",
        isBuiltin: false,
        edits: normalizeEditSettings(input.edits),
        createdAt: new Date().toISOString(),
      };
      state.userPresets.push(record);
      state.persistPresets();
      return clonePreset(record);
    },

    async deletePreset(presetId: string): Promise<boolean> {
      await state.ensureInitialized();
      if (BUILTIN_PRESET_IDS.has(presetId)) {
        throw new Error("Cannot delete built-in preset");
      }
      const idx = state.userPresets.findIndex((p) => p.id === presetId);
      if (idx === -1) return false;
      state.userPresets.splice(idx, 1);
      state.persistPresets();
      return true;
    },

    async listSnapshots(photoId: string): Promise<SnapshotRecord[]> {
      await state.ensureInitialized();
      return state.snapshots
        .filter((s) => s.photoId === photoId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .map(cloneSnapshot);
    },

    async createSnapshot(input: CreateSnapshotInput): Promise<SnapshotRecord> {
      await state.ensureInitialized();
      if (!state.catalog.some((p) => p.id === input.photoId)) {
        throw new Error(`Photo not found: ${input.photoId}`);
      }
      const trimmedName = input.name.trim().slice(0, 64);
      if (!trimmedName) throw new Error("Snapshot name cannot be empty");
      const record: SnapshotRecord = {
        id: generateUuid(),
        photoId: input.photoId,
        name: trimmedName,
        edits: normalizeEditSettings(input.edits),
        createdAt: new Date().toISOString(),
      };
      state.snapshots.push(record);
      state.persistSnapshots();
      return cloneSnapshot(record);
    },

    async deleteSnapshot(snapshotId: string): Promise<boolean> {
      await state.ensureInitialized();
      const idx = state.snapshots.findIndex((s) => s.id === snapshotId);
      if (idx === -1) return false;
      state.snapshots.splice(idx, 1);
      state.persistSnapshots();
      return true;
    },

    async listCollections(): Promise<CollectionRecord[]> {
      await state.ensureInitialized();
      return state.collections
        .map((c) => state.toCollectionRecord(c))
        .sort((a, b) => a.name.localeCompare(b.name));
    },

    async createCollection(
      input: CreateCollectionInput
    ): Promise<CollectionRecord> {
      await state.ensureInitialized();
      const trimmed = input.name.trim().slice(0, 64);
      if (!trimmed) throw new Error("Collection name cannot be empty");
      const created: StoredCollectionRecord = {
        id: generateUuid(),
        name: trimmed,
        createdAt: new Date().toISOString(),
      };
      state.collections.push(created);
      state.collectionPhotos[created.id] = [];
      state.persistCollections();
      return state.toCollectionRecord(created);
    },

    async deleteCollection(collectionId: string): Promise<boolean> {
      await state.ensureInitialized();
      const idx = state.collections.findIndex((c) => c.id === collectionId);
      if (idx === -1) return false;
      state.collections.splice(idx, 1);
      delete state.collectionPhotos[collectionId];
      state.persistCollections();
      return true;
    },

    async addToCollection(
      input: CollectionPhotosInput
    ): Promise<CollectionRecord> {
      await state.ensureInitialized();
      const col = state.collections.find((c) => c.id === input.collectionId);
      if (!col) throw new Error(`Collection not found: ${input.collectionId}`);
      const validIds = new Set(state.catalog.map((p) => p.id));
      const existing = new Set(state.collectionPhotos[col.id] ?? []);
      for (const pid of input.photoIds) {
        if (validIds.has(pid)) existing.add(pid);
      }
      state.collectionPhotos[col.id] = Array.from(existing);
      state.persistCollections();
      return state.toCollectionRecord(col);
    },

    async removeFromCollection(
      input: CollectionPhotosInput
    ): Promise<CollectionRecord> {
      await state.ensureInitialized();
      const col = state.collections.find((c) => c.id === input.collectionId);
      if (!col) throw new Error(`Collection not found: ${input.collectionId}`);
      const toRemove = new Set(input.photoIds);
      state.collectionPhotos[col.id] = (
        state.collectionPhotos[col.id] ?? []
      ).filter((id) => !toRemove.has(id));
      state.persistCollections();
      return state.toCollectionRecord(col);
    },

    async listKeywords(): Promise<KeywordRecord[]> {
      await state.ensureInitialized();
      const counts = new Map<string, number>();
      for (const photo of state.catalog) {
        for (const tag of normalizeKeywordsList(photo.keywords)) {
          counts.set(tag, (counts.get(tag) ?? 0) + 1);
        }
      }
      return Array.from(counts.entries())
        .map(([name, photoCount]) => ({ id: `kw-${name}`, name, photoCount }))
        .sort((a, b) =>
          b.photoCount !== a.photoCount
            ? b.photoCount - a.photoCount
            : a.name.localeCompare(b.name)
        );
    },

    async addKeywords(photoId: string, keywords: string[]): Promise<PhotoRecord> {
      await state.ensureInitialized();
      const idx = state.catalog.findIndex((p) => p.id === photoId);
      if (idx === -1) throw new Error(`Photo not found: ${photoId}`);
      const current = state.catalog[idx];
      const next: PhotoRecord = {
        ...current,
        keywords: normalizeKeywordsList([...(current.keywords ?? []), ...keywords]),
      };
      state.catalog[idx] = next;
      state.persist();
      return cloneRecord(next);
    },

    async removeKeyword(photoId: string, keyword: string): Promise<PhotoRecord> {
      await state.ensureInitialized();
      const idx = state.catalog.findIndex((p) => p.id === photoId);
      if (idx === -1) throw new Error(`Photo not found: ${photoId}`);
      const target = normalizeKeywordTag(keyword);
      const current = state.catalog[idx];
      const next: PhotoRecord = {
        ...current,
        keywords: normalizeKeywordsList(current.keywords).filter(
          (k) => k !== target
        ),
      };
      state.catalog[idx] = next;
      state.persist();
      return cloneRecord(next);
    },

    async listSmartCollections(): Promise<SmartCollectionRecord[]> {
      await state.ensureInitialized();
      return state.getAllSmartCollections();
    },

    async createSmartCollection(
      input: CreateSmartCollectionInput
    ): Promise<SmartCollectionRecord> {
      await state.ensureInitialized();
      const trimmedName = input.name.trim().slice(0, 64);
      if (!trimmedName) throw new Error("Smart collection name cannot be empty");
      if (!Array.isArray(input.rules) || input.rules.length === 0) {
        throw new Error("Smart collection must include at least one rule");
      }
      const sanitizedRules: SmartCollectionRule[] = input.rules.map((r) => ({
        field: r.field,
        op: r.op,
        value: String(r.value ?? "").trim(),
      }));
      const created: SmartCollectionRecord = {
        id: generateUuid(),
        name: trimmedName,
        matchMode: input.matchMode === "any" ? "any" : "all",
        rules: sanitizedRules,
        isBuiltin: false,
        photoCount: 0,
        createdAt: new Date().toISOString(),
      };
      state.userSmartCollections.push(created);
      state.persistSmartCollections();
      return {
        ...created,
        rules: created.rules.map((r) => ({ ...r })),
        photoCount: state.catalog.reduce(
          (acc, photo) => acc + (evaluateSmartCollection(photo, created) ? 1 : 0),
          0
        ),
      };
    },

    async deleteSmartCollection(smartCollectionId: string): Promise<boolean> {
      await state.ensureInitialized();
      if (BUILTIN_SMART_COLLECTION_IDS.has(smartCollectionId)) {
        throw new Error("Cannot delete built-in smart collection");
      }
      const idx = state.userSmartCollections.findIndex(
        (sc) => sc.id === smartCollectionId
      );
      if (idx === -1) return false;
      state.userSmartCollections.splice(idx, 1);
      state.persistSmartCollections();
      return true;
    },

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
