import type { EditSettings } from "./editSchema";
import type { ColorLabel, Flag, PhotoRecord } from "./photo";
import type {
  ExportFormat,
  PresetRecord,
  SnapshotRecord,
  WatermarkOptions,
} from "./presets";

export interface ImportFolderResult {
  importedCount: number;
  skippedCount: number;
  photos: PhotoRecord[];
}

export type ExportColorSpace = "srgb" | "displayP3" | "adobeRgb";

export const DEFAULT_EXPORT_COLOR_SPACE: ExportColorSpace = "srgb";

export function sanitizeExportColorSpace(raw?: unknown): ExportColorSpace {
  if (raw === "displayP3" || raw === "adobeRgb") return raw;
  return "srgb";
}

export type IsoRangeFilter = "low" | "mid" | "high";

export interface ListPhotosFilter {
  minRating?: number | null;
  flag?: Flag | "all" | null;
  colorLabel?: ColorLabel | "all" | null;
  searchQuery?: string | null;
  folderPath?: string | null;
  collectionId?: string | null;
  keyword?: string | null;
  smartCollectionId?: string | null;
  cameraModel?: string | null;
  lens?: string | null;
  isoRange?: IsoRangeFilter | null;
  format?: string | null;
}

export interface PhotoMetadataPatch {
  rating?: number;
  flag?: Flag;
  colorLabel?: ColorLabel;
}

export interface ImageDataResponse {
  photoId: string;
  width: number;
  height: number;
  mimeType: string;
  dataUrl: string;
  fullResStatus?: "ready" | "needs_google_auth" | "unavailable";
}

export type OutputSharpenTarget = "screen" | "matte" | "glossy";
export type OutputSharpenAmount = "low" | "standard" | "high";

export interface OutputSharpeningOptions {
  enabled: boolean; // default false
  target: OutputSharpenTarget; // default "screen"
  amount: OutputSharpenAmount; // default "standard"
}

export const DEFAULT_OUTPUT_SHARPENING: Readonly<OutputSharpeningOptions> =
  Object.freeze({
    enabled: false,
    target: "screen",
    amount: "standard",
  });

export function createDefaultOutputSharpeningOptions(): OutputSharpeningOptions {
  return { ...DEFAULT_OUTPUT_SHARPENING };
}

export function sanitizeOutputSharpeningOptions(
  raw?: Partial<OutputSharpeningOptions> | null
): OutputSharpeningOptions | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const target: OutputSharpenTarget =
    raw.target === "matte" || raw.target === "glossy" ? raw.target : "screen";
  const amount: OutputSharpenAmount =
    raw.amount === "low" || raw.amount === "high" ? raw.amount : "standard";
  return {
    enabled: Boolean(raw.enabled),
    target,
    amount,
  };
}

export type ExportBorderStyle =
  | "none"
  | "galleryWhite"
  | "darkroomBlack"
  | "warmRag"
  | "exifMat";

export interface ExportBorderOptions {
  style: ExportBorderStyle; // default "none"
  widthPct: number; // 1..15, default 5
}

export const DEFAULT_EXPORT_BORDER: Readonly<ExportBorderOptions> =
  Object.freeze({
    style: "none",
    widthPct: 5,
  });

export function createDefaultExportBorderOptions(): ExportBorderOptions {
  return { ...DEFAULT_EXPORT_BORDER };
}

export function sanitizeExportBorderOptions(
  raw?: Partial<ExportBorderOptions> | null
): ExportBorderOptions | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const style: ExportBorderStyle =
    raw.style === "galleryWhite" ||
    raw.style === "darkroomBlack" ||
    raw.style === "warmRag" ||
    raw.style === "exifMat"
      ? raw.style
      : "none";
  const widthPct =
    typeof raw.widthPct === "number" && Number.isFinite(raw.widthPct)
      ? Math.max(1, Math.min(15, Math.round(raw.widthPct * 10) / 10))
      : 5;
  return { style, widthPct };
}

export interface ExportOptions {
  format: ExportFormat;
  quality: number;
  outputPath: string;
  maxEdge?: number | null;
  watermark?: WatermarkOptions | null;
  includeExif?: boolean;
  outputSharpening?: OutputSharpeningOptions | null;
  colorSpace?: ExportColorSpace;
  border?: ExportBorderOptions | null;
}

export interface ExportResult {
  photoId: string;
  outputPath: string;
  width: number;
  height: number;
  fileSize: number;
  format: ExportFormat;
}

// --- Deepening Sprint D4: Darkroom Proofing Controls (ARCH-029) ---

export type ClipChannelColor =
  | "none"
  | "red"
  | "green"
  | "blue"
  | "yellow"
  | "cyan"
  | "magenta"
  | "white";

export type DetailLoupeZoom = 1 | 2 | 4;

// --- Sprint 10: AI Super Resolution (2x / 4x) ---

export type SuperResScale = 2 | 4;

export interface SuperResolutionOptions {
  scale: SuperResScale; // 2 or 4
  denoiseStrength: number; // 0..100, default 25 (pre-upscale clean)
  sharpenStrength: number; // 0..100, default 55 (edge-guided detail synthesis)
  onnxModelPath?: string | null; // Optional local Real-ESRGAN / SwinIR .onnx path
}

export interface SuperResolutionResult {
  photo: PhotoRecord; // Newly created high-res photo in catalog
  sourcePhotoId: string;
  scale: SuperResScale;
  engineUsed: "edge-ibp" | "onnx";
  durationMs: number;
}

export type SuperResOptions = SuperResolutionOptions;
export type SuperResResult = SuperResolutionResult;

// --- Deepening Sprint D6: Atomic Multi-Photo Batch Develop Sync (IPC #35) ---

export interface BatchEditUpdateItem {
  photoId: string;
  edits: EditSettings;
}

export interface BatchSyncEditsResult {
  updatedCount: number;
  photos: PhotoRecord[];
}

// --- Deepening Sprint D10: Catalog Backup / Restore & Batch XMP (IPC #36-#38) ---

export interface CatalogBackupResult {
  backupPath: string;
  photoCount: number;
  fileSize: number;
  verifiedOk: boolean;
  payloadJson?: string;
}

export interface CatalogRestoreResult {
  restoredFrom: string;
  safetyBackupPath: string | null;
  photoCount: number;
}

export interface BatchXmpExportItem {
  photoId: string;
  fileName: string;
  xmpPath: string;
  ok: boolean;
  xml?: string;
  error?: string | null;
}

export interface BatchXmpExportResult {
  totalCount: number;
  succeededCount: number;
  failedCount: number;
  items: BatchXmpExportItem[];
  bundleText?: string;
}

export interface DkCatalogBackupCollection {
  id: string;
  name: string;
  createdAt: string;
  photoIds: string[];
}

export interface DkCatalogBackupFile {
  format: "darkknight-catalog-backup";
  schemaVersion: 1;
  exportedAt: string;
  photos: PhotoRecord[];
  collections: DkCatalogBackupCollection[];
  presets: PresetRecord[];
  snapshots?: SnapshotRecord[];
}

// --- Deepening Sprint D17: Duplicate/Burst Detector (IPC #41) & Contact Sheets (IPC #42) ---

export type DuplicateGroupKind = "duplicate" | "burst";

export type QualityTagSeverity = "positive" | "neutral" | "warn" | "danger";

export interface PhotoQualityTag {
  id: string;
  label: string;
  severity: QualityTagSeverity;
  detail?: string;
}

export interface DuplicatePhotoAssessment {
  photoId: string;
  qualityScore: number;
  sharpnessScore: number;
  exposureScore: number;
  noiseScore: number;
  motionBlurScore: number;
  blownHighlightsPct: number;
  crushedShadowsPct: number;
  focusVerdict: string;
  exposureVerdict: string;
  isRaw: boolean;
  /** True when noise, sharpness, and highlight clipping were verified directly on 14-bit raw Bayer data. */
  sensorVerified?: boolean;
  /** Concise within-group comparison note (e.g. "+7 sharper than #2", "Close tie — pick expression"). */
  relativeNote?: string | null;
  tags: PhotoQualityTag[];
}

export interface DuplicateGroup {
  id: string;
  kind: DuplicateGroupKind;
  photoIds: string[];
  bestPhotoId: string;
  maxHammingDistance: number;
  maxHamming?: number;
  similarityPct: number;
  assessments?: DuplicatePhotoAssessment[];
}

export interface CatalogScanReport {
  scannedCount: number;
  duplicateGroupCount: number;
  burstGroupCount: number;
  offlineCount: number;
  offlinePhotoIds: string[];
  groups: DuplicateGroup[];
  durationMs: number;
}

export interface BackgroundCacheStatus {
  active: boolean;
  completed: number;
  total: number;
  label: string;
}

export type ContactSheetGrid = "2x2" | "3x3" | "4x4" | "5x5";
export type ContactSheetPaper = "letter" | "a4" | "square" | "uhd4k";
export type ContactSheetTheme = "light" | "dark";

export interface ContactSheetOptions {
  photoIds: string[];
  grid: ContactSheetGrid;
  paper: ContactSheetPaper;
  theme: ContactSheetTheme;
  title?: string;
  showFilenames?: boolean;
  showRatings?: boolean;
  outputPath?: string;
  format?: "jpeg" | "png";
  quality?: number;
}

export interface ContactSheetResult {
  outputPath: string;
  width: number;
  height: number;
  photoCount: number;
  fileSize: number;
  format: string;
}

// --- Deepening Sprint D18: EXIF Capture Time Shift (#43) & Smart Photo Stacking (#44-#46) ---

export interface ShiftCaptureTimeInput {
  photoIds: string[];
  offsetSeconds: number;
}

export interface ShiftCaptureTimeResult {
  updatedCount: number;
  photos: PhotoRecord[];
}

export interface StackOperationResult {
  stackId: string;
  count: number;
  photos: PhotoRecord[];
}

export interface AutoStackResult {
  stacksCreated: number;
  photosStacked: number;
  photos: PhotoRecord[];
}

// --- Sprint v0.63.0: Google Drive Negative Vault & 1-Click Publish to Google Photos ---

export interface CloudVaultSettings {
  vaultFolder: string | null;
  autoSyncVaultOnStartup: boolean;
  autoWriteXmpOnPublish: boolean;
  googleClientId: string | null;
  defaultAlbumTitle: string | null;
  defaultPublishFormat: string;
}

export interface GooglePhotosAuthStatus {
  connected: boolean;
  hasClientConfig: boolean;
  clientId: string | null;
  scopes: string[];
  tokenStorage: string;
}

export interface PhotoPublishStatusItem {
  photoId: string;
  provider: string;
  mediaItemId: string;
  productUrl: string;
  albumId: string | null;
  albumTitle: string | null;
  publishedFormat: string;
  editHash: string;
  masterUid: string;
  publishedAt: string;
  prevProductUrl: string | null;
  isModified: boolean;
}

export interface GooglePhotosPublishOptions {
  photoIds: string[];
  format?: ExportFormat | null;
  quality?: number | null;
  albumTitle?: string | null;
  writeXmpSidecars?: boolean | null;
  skipUnchanged?: boolean | null;
}

export interface GooglePhotosPublishItemResult {
  photoId: string;
  fileName: string;
  ok: boolean;
  skipped: boolean;
  mediaItemId: string | null;
  productUrl: string | null;
  prevProductUrl: string | null;
  xmpWritten: boolean;
  error: string | null;
}

export interface GooglePhotosPublishResult {
  totalCount: number;
  publishedCount: number;
  skippedCount: number;
  failedCount: number;
  albumId: string | null;
  albumTitle: string | null;
  albumUrl: string | null;
  items: GooglePhotosPublishItemResult[];
}

export interface SmartRelinkResult {
  matched: boolean;
  matchedPhotoId: string | null;
  matchedFileName: string | null;
  matchedIsRaw: boolean;
  matchTier: "provenance_uid" | "exif_metadata" | "perceptual_dhash" | "none" | string;
  detail: string;
}

// --- Sprint v0.68.0: Google Photos Picker API + Auto .CR3 Vault Upgrade ---

export interface GooglePhotosPickerSession {
  sessionId: string;
  pickerUri: string;
  mediaItemsSet: boolean;
  pollIntervalMs: number;
  expireTime: string | null;
}

export interface GooglePhotosPickerImportResult {
  totalPicked: number;
  importedCount: number;
  upgradedToRawCount: number;
  skippedCount: number;
  failedCount: number;
  photos: PhotoRecord[];
  errors: string[];
}

// --- Sprint v0.75.0: Safe OS Recycle Bin / Trash & Google Drive Trash ---

export interface TrashPhotoFailure {
  photoId: string;
  fileName: string;
  error: string;
}

export interface TrashPhotosResult {
  trashedIds: string[];
  failed: TrashPhotoFailure[];
  freedBytes: number;
}

// --- Sprint v0.86.0: Direct Rust Google Drive Sync, Trash & Local RAW Cache ---

export interface GoogleOAuthClientImportResult {
  clientId: string;
  hasClientSecret: boolean;
  clientType: string;
}

export interface DriveSyncResult {
  folderId: string;
  folderName: string;
  subfoldersScanned: number;
  remoteFilesSeen: number;
  downloadedCount: number;
  skippedDuplicateCount: number;
  failedCount: number;
  bytesDownloaded: number;
  cacheBytesTotal: number;
  importedPhotoIds: string[];
  warnings: string[];
}

export interface DriveSyncProgressEvent {
  stage: string;
  folderName: string;
  current: number;
  total: number;
  currentFileName?: string | null;
  bytesDownloaded: number;
  importedCount: number;
}

export interface DriveTrashResult {
  requestedCount: number;
  trashedCount: number;
  trashedTwinCount: number;
  failedCount: number;
  freedBytes: number;
  trashedPhotoIds: string[];
  failedPhotoIds: string[];
  errors: string[];
}

export interface DriveCacheStats {
  totalBytes: number;
  fileCount: number;
  evictableBytes: number;
  evictableCount: number;
  maxCacheBytes: number;
}

export interface DriveCacheEvictResult {
  evictedFiles: number;
  freedBytes: number;
  remainingBytes: number;
  remainingFiles: number;
}

// --- Sprint v0.87.0: True 1:1 Native-Pixel Zoom & Full-Resolution Live Editing ---

export interface FullResRegionResponse {
  photoId: string;
  cachePath?: string | null;
  dataUrl: string;
  mimeType: string;
  regionWidth: number;
  regionHeight: number;
  cropX: number;
  cropY: number;
  cropW: number;
  cropH: number;
  fullWidth: number;
  fullHeight: number;
}
