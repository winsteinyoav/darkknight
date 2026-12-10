import { formatFileSize, type PhotoRecord } from "../types/darkknight";
import type { TrashPhotosResult } from "../types/ipc";
import type { BackendService } from "./backend/types";
import {
  evictDriveCache,
  trashGoogleDrivePhotos,
} from "./backend/tauriClient";
import { unstageFromCleanupTrash } from "./cleanupTrashStore";
import { extractGoogleDriveFileId } from "./googleDriveWebImport";
import {
  getGoogleWebClientId,
  hasGoogleDriveTrashScope,
  signInForGoogleDriveTrash,
} from "./googleWebAuth";
import { getOutboxSnapshot, removeOutboxItem } from "./outboxStore";
import {
  getEffectiveMaxDriveCacheGb,
  getEffectiveWifiOnlyBackgroundSync,
  loadPipelineConfig,
} from "./pipelineConfig";
import {
  ensureRustGoogleSessionToken,
  getAndroidAuthStatus,
  getAndroidNetworkState,
  hasAndroidAuthBridge,
  isAndroidNativeRuntime,
  startAndroidForegroundSync,
  stopAndroidForegroundSync,
} from "./androidNativeBridge";

export const PENDING_DRIVE_TRASH_KEY = "dk_pending_drive_trash_v1";

/**
 * Returns `true` when a photo is backed by Google Drive (either `sourceUid: "gdrive:..."`
 * or synced into the local `/drive-sync/` cache directory on Android/Desktop).
 */
export function isDriveBackedPhoto(
  photo: Pick<PhotoRecord, "sourceUid" | "filePath">
): boolean {
  if (Boolean(extractGoogleDriveFileId(photo))) return true;
  if (photo.sourceUid?.trim().startsWith("gdrive:")) return true;
  return /[/\\]drive-sync[/\\]/i.test(photo.filePath || "");
}

function writePendingDriveTrashIds(ids: readonly string[]): string[] {
  const unique = Array.from(
    new Set(ids.filter((id): id is string => typeof id === "string" && id.trim().length > 0))
  );
  try {
    if (typeof localStorage !== "undefined") {
      if (unique.length === 0) {
        localStorage.removeItem(PENDING_DRIVE_TRASH_KEY);
      } else {
        localStorage.setItem(PENDING_DRIVE_TRASH_KEY, JSON.stringify(unique));
      }
    }
  } catch {
    // ignore storage errors
  }
  return unique;
}

export function getPendingAndroidDriveTrashIds(): string[] {
  try {
    if (typeof localStorage === "undefined") return [];
    const raw = localStorage.getItem(PENDING_DRIVE_TRASH_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return Array.from(
      new Set(
        parsed.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
      )
    );
  } catch {
    return [];
  }
}

export function enqueuePendingAndroidDriveTrash(photoIds: readonly string[]): string[] {
  const existing = getPendingAndroidDriveTrashIds();
  return writePendingDriveTrashIds([...existing, ...photoIds]);
}

export function removePendingAndroidDriveTrash(photoIds: readonly string[]): string[] {
  if (photoIds.length === 0) return getPendingAndroidDriveTrashIds();
  const removeSet = new Set(photoIds);
  const remaining = getPendingAndroidDriveTrashIds().filter((id) => !removeSet.has(id));
  return writePendingDriveTrashIds(remaining);
}

export function clearPendingAndroidDriveTrashForTests(): void {
  writePendingDriveTrashIds([]);
}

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
    } else if (isDriveBackedPhoto(p)) {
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
  | {
      ok: true;
      result: TrashPhotosResult;
      queuedDriveTrashCount?: number;
      statusMessage?: string;
    };

export interface FlushAndroidDriveTrashResult {
  flushed: boolean;
  waitingForWifi: boolean;
  trashedIds: string[];
  failedIds: string[];
  freedBytes: number;
  errors: string[];
}

/**
 * Flushes queued (and optional newly requested) Android Google Drive Trash IDs through Rust
 * `trash_google_drive_photos`, wrapped in Android's Foreground Sync notification, then evicts
 * local Drive cache down to the configured cap.
 */
export async function flushPendingAndroidDriveTrash(opts: {
  backend: BackendService;
  refreshCatalog: () => Promise<void>;
  extraPhotoIds?: readonly string[];
  force?: boolean;
}): Promise<FlushAndroidDriveTrashResult> {
  const { backend, refreshCatalog, extraPhotoIds = [], force = false } = opts;
  const queued = getPendingAndroidDriveTrashIds();
  const targetIds = Array.from(new Set([...queued, ...extraPhotoIds]));
  if (targetIds.length === 0) {
    return {
      flushed: false,
      waitingForWifi: false,
      trashedIds: [],
      failedIds: [],
      freedBytes: 0,
      errors: [],
    };
  }

  const cfg = loadPipelineConfig(true);
  const net = getAndroidNetworkState();
  const wifiOnly = getEffectiveWifiOnlyBackgroundSync(cfg);
  if (!net.isOnline || (!force && wifiOnly && !net.isUnmeteredWifi)) {
    enqueuePendingAndroidDriveTrash(targetIds);
    return {
      flushed: false,
      waitingForWifi: true,
      trashedIds: [],
      failedIds: [],
      freedBytes: 0,
      errors: [],
    };
  }

  if (hasAndroidAuthBridge() && !getAndroidAuthStatus()?.connected) {
    enqueuePendingAndroidDriveTrash(targetIds);
    return {
      flushed: false,
      waitingForWifi: false,
      trashedIds: [],
      failedIds: targetIds,
      freedBytes: 0,
      errors: ["Sign in with Google to trash Drive photos"],
    };
  }

  const pushToken = backend.setGoogleSessionToken
    ? (p: { accessToken: string; expiresInSec?: number }) => backend.setGoogleSessionToken!(p)
    : undefined;
  const accessToken = await ensureRustGoogleSessionToken(false, pushToken);

  startAndroidForegroundSync(
    "DarkKnight Wi-Fi Sync",
    `Cleaning ${targetIds.length} rejected Drive ${targetIds.length === 1 ? "photo" : "photos"}…`,
    0,
    targetIds.length
  );

  try {
    const trashFn = backend.trashGoogleDrivePhotos ?? trashGoogleDrivePhotos;
    const res = await trashFn({ photoIds: targetIds, accessToken });

    if (res.trashedPhotoIds.length > 0) {
      removePendingAndroidDriveTrash(res.trashedPhotoIds);
      unstageFromCleanupTrash(res.trashedPhotoIds);
      const maxCacheBytes = getEffectiveMaxDriveCacheGb(cfg) * 1024 * 1024 * 1024;
      const evictFn = backend.evictDriveCache ?? evictDriveCache;
      await evictFn(maxCacheBytes).catch(() => null);
      await refreshCatalog();
    }
    if (res.failedPhotoIds.length > 0) {
      enqueuePendingAndroidDriveTrash(res.failedPhotoIds);
    }

    return {
      flushed: true,
      waitingForWifi: false,
      trashedIds: res.trashedPhotoIds,
      failedIds: res.failedPhotoIds,
      freedBytes: res.freedBytes,
      errors: res.errors,
    };
  } finally {
    stopAndroidForegroundSync();
  }
}

/**
 * Single source of truth for safely moving confirmed photos to OS Recycle Bin / Trash
 * or 30-day recoverable Google Drive Trash:
 * 1. Requests incremental Drive write scope only when Drive files are included.
 * 2. Cancels any conflicting pending Outbox deliveries before trashing backing files.
 * 3. On Android Native, splits Drive-backed photos vs local device photos: queues Drive Trash
 *    on `dk_pending_drive_trash_v1` when offline or background-cellular, and flushes via Rust
 *    `trash_google_drive_photos` on Wi-Fi.
 * 4. Invokes `backend.trashPhotos` for local files, unstages succeeded IDs, and refreshes the catalog.
 */
export async function executeSafePhotoTrash(opts: {
  photos: readonly PhotoRecord[];
  backend: BackendService;
  refreshCatalog: () => Promise<void>;
  onProgress?: (completed: number, total: number) => void;
  background?: boolean;
}): Promise<ExecuteTrashOutcome> {
  const { photos, backend, refreshCatalog, onProgress, background = false } = opts;
  if (photos.length === 0) {
    return { ok: false, reason: "unavailable" };
  }

  const outboxByPhoto = getOutboxSnapshot().byPhotoId;
  const targetIds = photos.map((p) => p.id);
  for (const id of targetIds) {
    if (outboxByPhoto.has(id)) removeOutboxItem(id);
  }

  // Android Native path: route Drive-backed photos through Rust `trash_google_drive_photos` / Wi-Fi queue
  if (isAndroidNativeRuntime()) {
    const drivePhotos = photos.filter((p) => isDriveBackedPhoto(p));
    const localPhotos = photos.filter((p) => !isDriveBackedPhoto(p));

    const combined: TrashPhotosResult = {
      trashedIds: [],
      failed: [],
      freedBytes: 0,
    };
    let queuedDriveTrashCount = 0;
    let statusMessage: string | undefined;

    if (localPhotos.length > 0 && backend.trashPhotos) {
      const localRes = await backend.trashPhotos(
        localPhotos.map((p) => p.id),
        onProgress ? { onProgress: (done) => onProgress(done, photos.length) } : undefined
      );
      combined.trashedIds.push(...localRes.trashedIds);
      combined.failed.push(...localRes.failed);
      combined.freedBytes += localRes.freedBytes;
      if (localRes.trashedIds.length > 0) {
        unstageFromCleanupTrash(localRes.trashedIds);
      }
    }

    if (drivePhotos.length > 0) {
      const driveIds = drivePhotos.map((p) => p.id);
      const net = getAndroidNetworkState();
      const cfg = loadPipelineConfig(true);
      const wifiOnly = getEffectiveWifiOnlyBackgroundSync(cfg);
      const shouldQueueForWifi =
        !net.isOnline || (background && wifiOnly && !net.isUnmeteredWifi);

      if (shouldQueueForWifi) {
        enqueuePendingAndroidDriveTrash(driveIds);
        queuedDriveTrashCount = driveIds.length;
        statusMessage = "Queued for Drive Trash on Wi-Fi";
      } else {
        const flushed = await flushPendingAndroidDriveTrash({
          backend,
          refreshCatalog,
          extraPhotoIds: driveIds,
          force: !background,
        });
        if (flushed.waitingForWifi) {
          queuedDriveTrashCount = driveIds.length;
          statusMessage = "Queued for Drive Trash on Wi-Fi";
        } else {
          combined.trashedIds.push(...flushed.trashedIds);
          combined.freedBytes += flushed.freedBytes;
          const byId = new Map(drivePhotos.map((p) => [p.id, p]));
          flushed.failedIds.forEach((fid, idx) => {
            combined.failed.push({
              photoId: fid,
              fileName: byId.get(fid)?.fileName ?? fid,
              error: flushed.errors[idx] || flushed.errors[0] || "Could not move Drive file to Trash",
            });
          });
        }
      }
      onProgress?.(photos.length, photos.length);
    }

    if (combined.trashedIds.length > 0 && drivePhotos.length === 0) {
      await refreshCatalog();
    }

    return {
      ok: true,
      result: combined,
      ...(queuedDriveTrashCount > 0 ? { queuedDriveTrashCount, statusMessage } : {}),
    };
  }

  if (!backend.trashPhotos) {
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
