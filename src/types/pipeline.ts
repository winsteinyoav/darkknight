export type AppWorkflowMode = "pipeline" | "cleanup";

export type RejectedSourceAction = "delete" | "skip";

export type PipelineSourceKind =
  | "google_drive"
  | "local_folder"
  | "device_picker"
  | "google_photos";

export type PipelineDestinationKind =
  | "google_photos"
  | "local_folder"
  | "mobile_share";

export interface PipelineSourceConfig {
  id: string;
  kind: PipelineSourceKind;
  enabled: boolean;
  label: string;
  preferCr3: boolean;
  /** Desktop local folder or mounted Google Drive Vault path (e.g. `Drive/image.canon`). */
  localPath?: string | null;
  /** Web/PWA Google Drive API folder name (e.g. `image.canon`). */
  driveFolderName?: string | null;
  /** Incremental sync cursor (ISO-8601 timestamp). */
  lastSyncedAt?: string | null;
}

export interface PipelineDestinationConfig {
  kind: PipelineDestinationKind;
  albumTitle?: string | null;
  outputDir?: string | null;
  format: "ultraHdrJpeg" | "jpeg" | "hdrAvif" | "webp";
  quality: number;
  writeXmpSidecar: boolean;
  /** True: right-swipe auto-delivers after grace undo window (or pre-renders on iPhone Share Sheet). */
  autoDeliverOnApprove: boolean;
}

export interface PipelineConfig {
  schemaVersion: 1;
  /** Photographer delivery pipeline (`"pipeline"`, default) vs. everyday gallery declutter (`"cleanup"`). */
  workflowMode?: AppWorkflowMode;
  /** What left-swiping / rejecting does to source files (`"delete"` stages RAW/source for OS/Drive Trash; `"skip"` hides only). */
  rejectedSourceAction?: RejectedSourceAction;
  setupCompleted: boolean;
  sources: PipelineSourceConfig[];
  destination: PipelineDestinationConfig | null;
  autoEnhanceOnIngest: boolean;
}

export type OutboxItemStatus =
  | "grace_undo"
  | "queued"
  | "rendering"
  | "uploading"
  | "ready_to_share"
  | "delivered"
  | "failed";

export interface OutboxItem {
  id: string;
  photoId: string;
  fileName: string;
  destinationKind: PipelineDestinationKind;
  editHash: string;
  status: OutboxItemStatus;
  attempts: number;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
  deliveredAt: string | null;
  /** Grace countdown end epoch ms (only set while `status === "grace_undo"`). */
  graceUntilMs?: number | null;
  /** Non-fatal hold reason while `status === "queued"` (e.g. offline, metered cellular, or expired auth). */
  waitingReason?: "offline" | "metered" | "auth" | null;
  /** Monotonic epoch bumped on every enqueue/re-enqueue/edit to prevent stale upload completions. */
  deliveryRunId?: number;
  remoteMediaId?: string | null;
  remoteUrl?: string | null;
  exportedPath?: string | null;
  renderedBlobKey?: string | null;
}

export type ProcessedDisposition = "skipped" | "delivered";

export interface ProcessedPhotoEntry {
  key: string;
  nameSizeKey: string | null;
  stemDayKey: string | null;
  /** True when the recorded photo was a camera RAW (`.CR3`, `.DNG`, etc.). */
  isRaw?: boolean;
  disposition: ProcessedDisposition;
  destinationKind?: PipelineDestinationKind | null;
  editHash?: string | null;
  processedAt: string;
}
