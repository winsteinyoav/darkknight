import {
  AutoStackResult,
  BatchEditUpdateItem,
  BatchExportOptions,
  BatchExportResult,
  BatchSyncEditsResult,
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
  CreatePresetInput,
  CreateSmartCollectionInput,
  CreateSnapshotInput,
  EditSettings,
  ExportFormat,
  ExportOptions,
  ExportPresetRecord,
  ExportResult,
  ExportWatermark,
  ImageDataResponse,
  ImportFolderResult,
  IptcMetadata,
  KeywordRecord,
  ListPhotosFilter,
  PhotoMetadataPatch,
  PhotoRecord,
  PresetRecord,
  ShiftCaptureTimeInput,
  ShiftCaptureTimeResult,
  SmartCollectionRecord,
  SnapshotRecord,
  StackOperationResult,
  SuperResolutionOptions,
  SuperResolutionResult,
  WatermarkPosition,
  XmpSidecarResult,
  normalizeEditSettings,
  normalizeIptcMetadata,
  normalizeKeywordsList,
  sanitizeExportBorderOptions,
  sanitizeOutputSharpeningOptions,
} from "../../types/darkknight";
import type { StorageQuotaErrorInfo } from "../../store/storageGuard";
import type { OriginalMetadataPacket } from "../../engine/metadataPreservation";

export interface TrashPhotosOptions {
  onProgress?: (completed: number, total: number) => void;
}

export interface BackendService {
  isDesktopRuntime(): boolean;
  importFolder(folderPath: string): Promise<ImportFolderResult>;
  importBrowserFiles(files: File[] | FileList): Promise<ImportFolderResult>;
  listPhotos(filter?: ListPhotosFilter): Promise<PhotoRecord[]>;
  getPhotoThumbnail(photoId: string): Promise<ImageDataResponse>;
  getPhotoPreview(photoId: string): Promise<ImageDataResponse>;
  /** Loads full-resolution media on demand when the user zooms in (hydrates remote Drive RAW if needed). */
  getPhotoFullResPreview?(
    photoId: string,
    options?: { forExport?: boolean }
  ): Promise<ImageDataResponse | null>;
  /** Decodes a cropped full-resolution native sensor region on demand for true 1:1 zoom & live editing (v0.87.0). */
  getPhotoFullResRegion?(
    photoId: string,
    normX: number,
    normY: number,
    normW: number,
    normH: number,
    targetMaxEdge: number
  ): Promise<import("../../types/ipc").FullResRegionResponse>;
  /** Evicts the Rust 1-slot full-resolution decode cache to reclaim RAM on view transitions (v0.87.0). */
  evictFullResDecodeCache?(): Promise<void>;
  /** Loads preserved original binary metadata packet (EXIF TIFF, XMP, ICC, IPTC) for lossless export splicing. */
  getPhotoOriginalMetadata?(photoId: string): Promise<OriginalMetadataPacket | null>;
  updatePhotoMetadata(photoId: string, patch: PhotoMetadataPatch): Promise<PhotoRecord>;
  updatePhotoEdits(photoId: string, edits: EditSettings): Promise<PhotoRecord>;
  resetPhotoEdits(photoId: string): Promise<PhotoRecord>;
  exportPhoto(photoId: string, options: ExportOptions): Promise<ExportResult>;
  exportPhotoToTemp?(photoId: string, options: Partial<ExportOptions>): Promise<ExportResult>;
  deletePhotoFromCatalog(photoId: string): Promise<boolean>;
  restorePhotoToCatalog?(photoId: string): Promise<PhotoRecord | null>;
  /** Moves confirmed photos to OS Recycle Bin / Trash (Desktop) or Google Drive Trash (30-day recoverable). */
  trashPhotos?(
    photoIds: string[],
    options?: TrashPhotosOptions
  ): Promise<import("../../types/ipc").TrashPhotosResult>;
  pickImportFolder(): Promise<string | null>;
  pickExportPath(defaultFileName: string, format: ExportFormat): Promise<string | null>;
  pickExportDirectory(): Promise<string | null>;
  loadDemoGallery(): Promise<ImportFolderResult>;
  // Sprint 2: Presets & Snapshots
  listPresets(): Promise<PresetRecord[]>;
  createPreset(input: CreatePresetInput): Promise<PresetRecord>;
  deletePreset(presetId: string): Promise<boolean>;
  listSnapshots(photoId: string): Promise<SnapshotRecord[]>;
  createSnapshot(input: CreateSnapshotInput): Promise<SnapshotRecord>;
  deleteSnapshot(snapshotId: string): Promise<boolean>;
  // Sprint 4: Virtual Copies, Collections & Batch Export
  createVirtualCopy(photoId: string, copyName?: string | null): Promise<PhotoRecord>;
  exportBatch(options: BatchExportOptions): Promise<BatchExportResult>;
  listCollections(): Promise<CollectionRecord[]>;
  createCollection(input: CreateCollectionInput): Promise<CollectionRecord>;
  deleteCollection(collectionId: string): Promise<boolean>;
  addToCollection(input: CollectionPhotosInput): Promise<CollectionRecord>;
  removeFromCollection(input: CollectionPhotosInput): Promise<CollectionRecord>;
  // Sprint 6: Keywords, Smart Collections & XMP Sidecars
  listKeywords(): Promise<KeywordRecord[]>;
  addKeywords(photoId: string, keywords: string[]): Promise<PhotoRecord>;
  removeKeyword(photoId: string, keyword: string): Promise<PhotoRecord>;
  listSmartCollections(): Promise<SmartCollectionRecord[]>;
  createSmartCollection(input: CreateSmartCollectionInput): Promise<SmartCollectionRecord>;
  deleteSmartCollection(smartCollectionId: string): Promise<boolean>;
  exportXmpSidecar(photoId: string): Promise<XmpSidecarResult>;
  importXmpSidecar(photoId: string, xmpXml?: string | null): Promise<PhotoRecord>;
  // Sprint 8: Saved Export Presets
  listExportPresets(): Promise<ExportPresetRecord[]>;
  createExportPreset(input: CreateExportPresetInput): Promise<ExportPresetRecord>;
  deleteExportPreset(presetId: string): Promise<boolean>;
  // Sprint 10: AI Super Resolution (2x / 4x)
  enhancePhotoSuperRes(
    photoId: string,
    options: SuperResolutionOptions
  ): Promise<SuperResolutionResult>;
  // Deepening Sprint D6: Multi-Photo Batch Develop Sync (IPC #35)
  syncPhotoEditsBatch(
    items: BatchEditUpdateItem[]
  ): Promise<BatchSyncEditsResult>;
  // Deepening Sprint D10: Catalog Backup / Restore & Batch XMP Sidecars (IPC #36-#38)
  backupCatalog(
    destPath?: string
  ): Promise<CatalogBackupResult & { payloadJson?: string }>;
  restoreCatalog(sourcePathOrJson: string): Promise<CatalogRestoreResult>;
  exportXmpSidecarsBatch(
    photoIds: string[]
  ): Promise<BatchXmpExportResult & { bundleText?: string }>;
  // Deepening Sprint D16: IPTC Metadata Batch Editor (IPC #40)
  updatePhotoIptcBatch(
    photoIds: string[],
    iptc: IptcMetadata
  ): Promise<PhotoRecord[]>;
  // Deepening Sprint D17: Duplicate/Burst Detector (IPC #41) & Print Contact Sheet (IPC #42)
  scanCatalogDuplicatesAndIntegrity(
    maxHammingDistance?: number | null
  ): Promise<CatalogScanReport>;
  exportContactSheet(options: ContactSheetOptions): Promise<ContactSheetResult>;
  // Deepening Sprint D18: EXIF Capture Time Shift (IPC #43) & Smart Photo Stacking (IPC #44-#46)
  shiftCaptureTimeBatch(input: ShiftCaptureTimeInput): Promise<ShiftCaptureTimeResult>;
  stackPhotos(photoIds: string[]): Promise<StackOperationResult>;
  unstackPhotos(stackId: string): Promise<StackOperationResult>;
  autoStackByCaptureTime(thresholdSeconds?: number | null): Promise<AutoStackResult>;
  // v0.43.0: Multi-Scale Exposure Fusion HDR Merge
  mergeHdrBracket(photoIds: string[], align?: boolean): Promise<PhotoRecord>;
  // v0.62.0: Live post-import background SQLite cache progress
  getBackgroundCacheStatus?: () => Promise<import("../../types/ipc").BackgroundCacheStatus>;
  // v0.63.0: Google Drive Negative Vault & 1-Click Publish to Google Photos
  getCloudSettings?: () => Promise<import("../../types/ipc").CloudVaultSettings>;
  saveCloudSettings?: (
    settings: import("../../types/ipc").CloudVaultSettings
  ) => Promise<import("../../types/ipc").CloudVaultSettings>;
  listPhotoPublishStates?: () => Promise<import("../../types/ipc").PhotoPublishStatusItem[]>;
  getGooglePhotosAuthStatus?: () => Promise<import("../../types/ipc").GooglePhotosAuthStatus>;
  saveGooglePhotosCredentials?: (
    clientId: string,
    clientSecret?: string | null
  ) => Promise<import("../../types/ipc").GooglePhotosAuthStatus>;
  connectGooglePhotos?: (
    clientId: string,
    clientSecret?: string | null
  ) => Promise<import("../../types/ipc").GooglePhotosAuthStatus>;
  disconnectGooglePhotos?: () => Promise<import("../../types/ipc").GooglePhotosAuthStatus>;
  publishPhotosToGooglePhotos?: (
    options: import("../../types/ipc").GooglePhotosPublishOptions
  ) => Promise<import("../../types/ipc").GooglePhotosPublishResult>;
  syncDriveVaultFolder?: () => Promise<ImportFolderResult>;
  relinkExportedFile?: (filePath: string) => Promise<import("../../types/ipc").SmartRelinkResult>;
  pickRelinkFile?: () => Promise<string | null>;
  openGoogleUrl?: (url: string) => Promise<void>;
  // v0.68.0: Google Photos Picker API (photospicker.mediaitems.readonly) + Auto .CR3 Upgrade
  createGooglePhotosPickerSession?: (
    openBrowser?: boolean
  ) => Promise<import("../../types/ipc").GooglePhotosPickerSession>;
  pollGooglePhotosPickerSession?: (
    sessionId: string
  ) => Promise<import("../../types/ipc").GooglePhotosPickerSession>;
  importGooglePhotosPickerSession?: (
    sessionId: string
  ) => Promise<import("../../types/ipc").GooglePhotosPickerImportResult>;
  // v0.86.0: Direct Rust Google Drive Sync, Trash, Session Token & Local RAW Cache
  setGoogleSessionToken?: (params: {
    accessToken: string;
    expiresInSec?: number;
  }) => Promise<void>;
  importGoogleOAuthClientJson?: (
    jsonContent: string
  ) => Promise<import("../../types/ipc").GoogleOAuthClientImportResult>;
  syncGoogleDriveSource?: (params: {
    folderName: string;
    accessToken: string;
    maxFiles?: number;
    maxCacheBytes?: number;
  }) => Promise<import("../../types/ipc").DriveSyncResult>;
  trashGoogleDrivePhotos?: (params: {
    photoIds: string[];
    accessToken: string;
  }) => Promise<import("../../types/ipc").DriveTrashResult>;
  getDriveCacheStats?: () => Promise<import("../../types/ipc").DriveCacheStats>;
  evictDriveCache?: (
    targetMaxBytes: number
  ) => Promise<import("../../types/ipc").DriveCacheEvictResult>;
}

export interface BrowserBackendOptions {
  storage?: Storage | null;
  autoSeed?: boolean;
  onQuotaExceeded?: (info: StorageQuotaErrorInfo) => void;
}

export interface TauriImageDataResponse extends ImageDataResponse {
  cachePath?: string | null;
}

export const STORAGE_CATALOG_KEY = "darkknight_catalog_v1";
export const STORAGE_SEEDED_KEY = "darkknight_seeded_v1";
export const STORAGE_PRESETS_KEY = "darkknight_presets_v1";
export const STORAGE_SNAPSHOTS_KEY = "darkknight_snapshots_v1";
export const STORAGE_COLLECTIONS_KEY = "darkknight_collections_v1";
export const STORAGE_COLLECTION_PHOTOS_KEY = "darkknight_collection_photos_v1";
export const STORAGE_SMART_COLLECTIONS_KEY = "darkknight_smart_collections_v1";
export const STORAGE_XMP_CACHE_KEY = "darkknight_xmp_cache_v1";
export const STORAGE_EXPORT_PRESETS_KEY = "darkknight_export_presets_v1";
export const STORAGE_IMPORTED_MEDIA_KEY = "darkknight_imported_media_v1";

export const DEMO_PHOTO_IDS = new Set([
  "demo-01-golden-alps",
  "demo-02-neon-shibuya",
  "demo-03-pacific-dusk",
  "demo-04-emerald-mist",
  "demo-05-atrium-geometry",
  "demo-06-studio-botanicals",
]);

type DemoGalleryModule = typeof import("../demoGallery");
let demoGalleryModulePromise: Promise<DemoGalleryModule> | null = null;

export function loadDemoGalleryModule(): Promise<DemoGalleryModule> {
  if (!demoGalleryModulePromise) {
    demoGalleryModulePromise = import("../demoGallery");
  }
  return demoGalleryModulePromise;
}

export function isDemoPhotoId(photoId: string): boolean {
  return DEMO_PHOTO_IDS.has(photoId);
}

export function resolveDemoSpecId(photo: PhotoRecord): string {
  if (photo.parentPhotoId && isDemoPhotoId(photo.parentPhotoId)) {
    return photo.parentPhotoId;
  }
  if (photo.filePath.startsWith("demo://")) {
    const idFromPath = photo.filePath.slice("demo://".length);
    if (isDemoPhotoId(idFromPath)) return idFromPath;
  }
  return photo.id;
}

export function detectTauriRuntime(): boolean {
  return (
    typeof window !== "undefined" &&
    "__TAURI_INTERNALS__" in (window as unknown as Record<string, unknown>)
  );
}

export function isDesktopRuntime(): boolean {
  return detectTauriRuntime();
}

export function generateUuid(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `dk-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function cloneRecord(record: PhotoRecord): PhotoRecord {
  const iptc =
    record.iptc && typeof record.iptc === "object"
      ? normalizeIptcMetadata(record.iptc)
      : record.iptc === null
        ? null
        : undefined;
  const stackId =
    typeof record.stackId === "string" && record.stackId.trim().length > 0
      ? record.stackId.trim()
      : record.stackId === null
        ? null
        : undefined;
  const stackOrder =
    typeof record.stackOrder === "number" && Number.isFinite(record.stackOrder)
      ? Math.max(0, Math.round(record.stackOrder))
      : undefined;
  return {
    ...record,
    isVirtualCopy: Boolean(record.isVirtualCopy),
    parentPhotoId: record.parentPhotoId ?? null,
    copyName: record.copyName ?? null,
    keywords: normalizeKeywordsList(record.keywords),
    exif: { ...record.exif },
    edits: normalizeEditSettings(record.edits),
    ...(iptc !== undefined ? { iptc } : {}),
    ...(stackId !== undefined ? { stackId } : {}),
    ...(stackOrder !== undefined ? { stackOrder } : {}),
  };
}

export function clonePreset(preset: PresetRecord): PresetRecord {
  return { ...preset, edits: normalizeEditSettings(preset.edits) };
}

export function cloneSnapshot(snapshot: SnapshotRecord): SnapshotRecord {
  return { ...snapshot, edits: normalizeEditSettings(snapshot.edits) };
}

export function sortPresets(presets: PresetRecord[]): PresetRecord[] {
  return presets.slice().sort((a, b) => {
    if (a.isBuiltin !== b.isBuiltin) return a.isBuiltin ? -1 : 1;
    if (a.category !== b.category) return a.category.localeCompare(b.category);
    return a.name.localeCompare(b.name);
  });
}

const VALID_WATERMARK_POSITIONS = new Set<WatermarkPosition>([
  "top-left", "top-center", "top-right",
  "middle-left", "center", "middle-right",
  "bottom-left", "bottom-center", "bottom-right",
]);

export function sanitizeExportWatermark(
  wm?: ExportWatermark | null
): ExportWatermark | null {
  if (!wm || typeof wm !== "object") return null;
  return {
    enabled: Boolean(wm.enabled),
    text: typeof wm.text === "string" ? wm.text.slice(0, 128) : "",
    opacity:
      typeof wm.opacity === "number" && Number.isFinite(wm.opacity)
        ? Math.max(10, Math.min(100, Math.round(wm.opacity)))
        : 65,
    position: VALID_WATERMARK_POSITIONS.has(wm.position)
      ? wm.position
      : "bottom-right",
    fontSize:
      typeof wm.fontSize === "number" && Number.isFinite(wm.fontSize)
        ? Math.max(12, Math.min(96, Math.round(wm.fontSize)))
        : 28,
  };
}

export function cloneExportPreset(preset: ExportPresetRecord): ExportPresetRecord {
  const format: ExportFormat =
    preset.format === "png" ||
    preset.format === "webp" ||
    preset.format === "avif" ||
    preset.format === "tiff16" ||
    preset.format === "tiff32f" ||
    preset.format === "ultraHdrJpeg" ||
    preset.format === "hdrAvif"
      ? preset.format
      : "jpeg";
  const quality =
    typeof preset.quality === "number" && Number.isFinite(preset.quality)
      ? Math.max(1, Math.min(100, Math.round(preset.quality)))
      : 90;
  const maxEdge =
    typeof preset.maxEdge === "number" &&
    Number.isFinite(preset.maxEdge) &&
    preset.maxEdge > 0
      ? Math.round(preset.maxEdge)
      : null;
  const namingTemplate =
    typeof preset.namingTemplate === "string" &&
    preset.namingTemplate.trim().length > 0
      ? preset.namingTemplate.trim()
      : "{original}_edited";
  const outputSharpening = sanitizeOutputSharpeningOptions(
    preset.outputSharpening
  );
  const border = sanitizeExportBorderOptions(preset.border);
  const rawCs = (preset as { colorSpace?: string }).colorSpace;
  const colorSpace =
    rawCs === "displayP3" || rawCs === "adobeRgb" || rawCs === "srgb"
      ? rawCs
      : undefined;
  return {
    id: preset.id,
    name: preset.name,
    isBuiltin: Boolean(preset.isBuiltin),
    format,
    quality,
    maxEdge,
    namingTemplate,
    watermark: sanitizeExportWatermark(preset.watermark),
    ...(outputSharpening ? { outputSharpening } : {}),
    ...(colorSpace ? { colorSpace } : {}),
    ...(border ? { border } : {}),
    createdAt:
      typeof preset.createdAt === "string" && preset.createdAt.length > 0
        ? preset.createdAt
        : "2026-01-01T00:00:00.000Z",
  } as ExportPresetRecord;
}

export function sortExportPresets(
  presets: ExportPresetRecord[]
): ExportPresetRecord[] {
  return presets.slice().sort((a, b) => {
    if (a.isBuiltin !== b.isBuiltin) return a.isBuiltin ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}
