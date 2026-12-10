import { formatFileSize, type PhotoRecord } from "../types/darkknight";
import type { TrashPhotosResult } from "../types/ipc";
import type { BackendService } from "./backend/types";
import { unstageFromCleanupTrash } from "./cleanupTrashStore";
import { extractGoogleDriveFileId } from "./googleDriveWebImport";
import {
  getGoogleWebClientId,
  hasGoogleDriveTrashScope,
  signInForGoogleDriveTrash,
} from "./googleWebAuth";
import { getOutboxSnapshot, removeOutboxItem } from "./outboxStore";
import { isAndroidNativeRuntime } from "./androidNativeBridge";

export interface TrashCandidateClassification {
  demoCount: number;
  driveCount: number;
  diskCount: number;
  browserLocalCount: number;
  deletablePhotos: PhotoRecord[];
  browserLocalPhotos: PhotoRecord[];
  totalBytes: number;
  deletableBytes: number;
  osTrashName: string;
  destinationLabel: string;
}

export function getOsTrashName(): string {
  if (isAndroidNativeRuntime()) {
    return "Android Trash";
  }
  if (
    typeof navigator !== "undefined" &&
    /win/i.test(navigator.platform || navigator.userAgent)
  ) {
    return "Recycle Bin";
  }
  return "Trash";
}

/**
 * Classifies staged photos into deletable targets (Desktop disk, Google Drive, Demo)
 * vs browser-local device files that cannot be deleted due to browser sandboxing.
 */
export function classifyTrashCandidates(
  photos: readonly PhotoRecord[],
  isDesktop: boolean
): TrashCandidateClassification {
  let demoCount = 0;
  let driveCount = 0;
  let diskCount = 0;
  let browserLocalCount = 0;
  let totalBytes = 0;
  let deletableBytes = 0;
  const deletablePhotos: PhotoRecord[] = [];
  const browserLocalPhotos: PhotoRecord[] = [];

  for (const p of photos) {
    const bytes = Math.max(0, p.fileSize || 0);
    totalBytes += bytes;
    if (p.filePath.startsWith("demo://")) {
      demoCount += 1;
      deletablePhotos.push(p);
      deletableBytes += bytes;
    } else if (extractGoogleDriveFileId(p)) {
      driveCount += 1;
      deletablePhotos.push(p);
      deletableBytes += bytes;
    } else if (isDesktop && !p.filePath.startsWith("browser://")) {
      diskCount += 1;
      deletablePhotos.push(p);
      deletableBytes += bytes;
    } else {
      browserLocalCount += 1;
      browserLocalPhotos.push(p);
    }
  }

  const osTrashName = getOsTrashName();
  let destinationLabel = osTrashName;
  if (deletablePhotos.length === 0) {
    destinationLabel = "Trash Checklist";
  } else if (demoCount === deletablePhotos.length) {
    destinationLabel = "Sample Trash (Demo)";
  } else if (diskCount > 0 && driveCount > 0) {
    destinationLabel = `${osTrashName} & Google Drive Trash`;
  } else if (driveCount > 0) {
    destinationLabel = "Google Drive Trash";
  }

  return {
    demoCount,
    driveCount,
    diskCount,
    browserLocalCount,
    deletablePhotos,
    browserLocalPhotos,
    totalBytes,
    deletableBytes,
    osTrashName,
    destinationLabel,
  };
}

export type ExecuteTrashOutcome =
  | { ok: false; reason: "unavailable" | "missing_google_client_id" }
  | { ok: true; result: TrashPhotosResult };

/**
 * Single source of truth for safely moving confirmed photos to OS Recycle Bin / Trash
 * or 30-day recoverable Google Drive Trash:
 * 1. Requests incremental Drive write scope only when Drive files are included.
 * 2. Cancels any conflicting pending Outbox deliveries before trashing backing files.
 * 3. Invokes `backend.trashPhotos`, unstages succeeded IDs, and refreshes the catalog.
 */
export async function executeSafePhotoTrash(opts: {
  photos: readonly PhotoRecord[];
  backend: BackendService;
  refreshCatalog: () => Promise<void>;
  onProgress?: (completed: number, total: number) => void;
}): Promise<ExecuteTrashOutcome> {
  const { photos, backend, refreshCatalog, onProgress } = opts;
  if (photos.length === 0 || !backend.trashPhotos) {
    return { ok: false, reason: "unavailable" };
  }

  const hasDrive = photos.some((p) => Boolean(extractGoogleDriveFileId(p)));
  if (hasDrive && !hasGoogleDriveTrashScope()) {
    const cid = getGoogleWebClientId();
    if (!cid) {
      return { ok: false, reason: "missing_google_client_id" };
    }
    await signInForGoogleDriveTrash(cid);
  }

  const outboxByPhoto = getOutboxSnapshot().byPhotoId;
  const targetIds = photos.map((p) => p.id);
  for (const id of targetIds) {
    if (outboxByPhoto.has(id)) removeOutboxItem(id);
  }

  const result = await backend.trashPhotos(
    targetIds,
    onProgress ? { onProgress } : undefined
  );
  if (result.trashedIds.length > 0) {
    unstageFromCleanupTrash(result.trashedIds);
    await refreshCatalog();
  }
  return { ok: true, result };
}

export async function copyPhotoChecklistToClipboard(
  headerTitle: string,
  photos: readonly PhotoRecord[],
  includeSizes = true
): Promise<boolean> {
  if (photos.length === 0) return false;
  const totalBytes = photos.reduce((acc, p) => acc + Math.max(0, p.fileSize || 0), 0);
  const lines = photos.map((p) =>
    includeSizes && p.fileSize > 0
      ? `${p.fileName} (${formatFileSize(p.fileSize)})`
      : p.fileName
  );
  const text = `${headerTitle} (${photos.length} photos · ${formatFileSize(totalBytes)}):\n${lines.join("\n")}`;
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
