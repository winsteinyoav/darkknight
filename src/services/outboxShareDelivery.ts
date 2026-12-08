import type { PhotoRecord } from "../types/darkknight";
import type { OutboxItem } from "../types/pipeline";
import { reclaimProcessedPhotoCache } from "./backend/browserCacheHygiene";
import {
  deleteOutboxBlobFromIdb,
  getCachedOutboxBlobSync,
  isIosShareEnvironment,
  MAX_ANDROID_SHARE_BATCH,
  MAX_ANDROID_SHARE_BYTES,
  MAX_IOS_RAM_OUTBOX_BLOBS,
  prewarmOutboxBlobs,
} from "./backend/browserOutboxBlobs";
import { deliverBrowserExport } from "./backend/mobileShareExport";
import { recordProcessedPhoto } from "./processedLedger";
import { normalizeMediaStem } from "./rawPairDedupe";

export interface ReadyToShareDeliveryResult {
  delivered: number;
  cancelled: boolean;
  needsTapAgain?: boolean;
  remainingReady: number;
}

let shareDeliveryInFlight = false;

export function resetShareDeliveryLockForTests(): void {
  shareDeliveryInFlight = false;
}

function getErrorName(err: unknown): string {
  if (!err || typeof err !== "object") return "";
  const name = (err as { name?: unknown }).name;
  return typeof name === "string" ? name : "";
}

/**
 * Negotiates the largest prefix of `files` accepted by `navigator.canShare({ files })`.
 * Checks the full array first (1 call on the happy path, e.g. all 78 files on iOS),
 * then binary-searches `[1, files.length - 1]` if the OS enforces a lower cap.
 * Returns `0` when Web Share for files is unavailable or rejects even a 1-file array.
 */
function negotiateMaxCanShareCount(files: readonly File[]): number {
  if (
    files.length === 0 ||
    typeof navigator === "undefined" ||
    typeof navigator.share !== "function" ||
    typeof navigator.canShare !== "function"
  ) {
    return 0;
  }

  const canSharePrefix = (count: number): boolean => {
    try {
      const subset = count === files.length ? [...files] : files.slice(0, count);
      return Boolean(navigator.canShare({ files: subset }));
    } catch {
      return false;
    }
  };

  if (canSharePrefix(files.length)) {
    return files.length;
  }
  if (files.length === 1 || !canSharePrefix(1)) {
    return 0;
  }

  let lo = 1;
  let hi = files.length - 1;
  let best = 1;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (canSharePrefix(mid)) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

/**
 * Single-flight native Share Sheet / browser download delivery for pre-rendered
 * `ready_to_share` Outbox items. Prevents double-tap `InvalidStateError` fallthroughs,
 * duplicate downloads, and premature blob deletion while OS Share Sheet is open.
 */
export async function executeReadyToShareDelivery(params: {
  getItems: () => readonly OutboxItem[];
  getPhoto: (photoId: string) => PhotoRecord | null;
  updateItem: (photoId: string, patch: Partial<OutboxItem>) => void;
  nextRunId: () => number;
  repumpWorker: () => void;
  targetPhotoIds?: readonly string[];
}): Promise<ReadyToShareDeliveryResult> {
  const { getItems, getPhoto, updateItem, nextRunId, repumpWorker, targetPhotoIds } = params;
  const getReadyCandidates = () =>
    getItems().filter(
      (i) =>
        i.status === "ready_to_share" &&
        Boolean(i.renderedBlobKey) &&
        (!targetPhotoIds || targetPhotoIds.includes(i.photoId))
    );

  if (shareDeliveryInFlight) {
    return { delivered: 0, cancelled: false, remainingReady: getReadyCandidates().length };
  }
  shareDeliveryInFlight = true;
  try {
    const candidates = getReadyCandidates();
    if (candidates.length === 0) {
      return { delivered: 0, cancelled: false, remainingReady: 0 };
    }

    const ios = isIosShareEnvironment();
    const batch = ios
      ? candidates.slice(0, MAX_IOS_RAM_OUTBOX_BLOBS)
      : candidates.slice(0, MAX_ANDROID_SHARE_BATCH);

    const missingKeys = batch
      .map((it) => it.renderedBlobKey!)
      .filter((key) => !getCachedOutboxBlobSync(key));

    if (missingKeys.length > 0) {
      await prewarmOutboxBlobs(missingKeys);
      let requeuedAny = false;
      for (const it of batch) {
        if (!getCachedOutboxBlobSync(it.renderedBlobKey!)) {
          requeuedAny = true;
          updateItem(it.photoId, {
            status: "queued",
            renderedBlobKey: null,
            deliveryRunId: nextRunId(),
          });
        }
      }
      if (requeuedAny) repumpWorker();
      const anyReadyNow = batch.some((it) => Boolean(getCachedOutboxBlobSync(it.renderedBlobKey!)));
      return {
        delivered: 0,
        cancelled: false,
        needsTapAgain: anyReadyNow,
        remainingReady: getReadyCandidates().length,
      };
    }

    const files: File[] = [];
    const validItems: OutboxItem[] = [];
    let totalBytes = 0;
    for (const it of batch) {
      const blob = getCachedOutboxBlobSync(it.renderedBlobKey!);
      if (!blob) continue;
      if (!ios && files.length > 0 && totalBytes + blob.size > MAX_ANDROID_SHARE_BYTES) {
        break;
      }
      const stem = normalizeMediaStem(it.fileName) || it.photoId.slice(0, 8);
      files.push(new File([blob], `${stem}_edited.jpg`, { type: "image/jpeg" }));
      validItems.push(it);
      totalBytes += blob.size;
    }
    if (files.length === 0) {
      return { delivered: 0, cancelled: false, remainingReady: getReadyCandidates().length };
    }

    const succeededItems: OutboxItem[] = [];
    const shareCount = negotiateMaxCanShareCount(files);

    if (shareCount > 0) {
      const filesToShare = shareCount === files.length ? files : files.slice(0, shareCount);
      const itemsToShare =
        shareCount === validItems.length ? validItems : validItems.slice(0, shareCount);
      try {
        await navigator.share({
          files: filesToShare,
          title: `DarkKnight (${filesToShare.length})`,
        });
        succeededItems.push(...itemsToShare);
      } catch (err) {
        const errName = getErrorName(err);
        if (errName === "AbortError") {
          return {
            delivered: 0,
            cancelled: true,
            remainingReady: getReadyCandidates().length,
          };
        }
        return {
          delivered: 0,
          cancelled: false,
          needsTapAgain: true,
          remainingReady: getReadyCandidates().length,
        };
      }
    } else {
      for (let i = 0; i < files.length; i += 1) {
        const outcome = await deliverBrowserExport(files[i], files[i].name, false);
        if (outcome === "shared" || outcome === "downloaded") {
          succeededItems.push(validItems[i]);
        } else if (outcome === "cancelled") {
          break;
        }
      }
    }

    if (succeededItems.length === 0) {
      return {
        delivered: 0,
        cancelled: false,
        needsTapAgain: true,
        remainingReady: getReadyCandidates().length,
      };
    }

    const now = new Date().toISOString();
    let deliveredCount = 0;
    for (const it of succeededItems) {
      const live = getItems().find((x) => x.photoId === it.photoId);
      if (!live || live.status !== "ready_to_share" || live.editHash !== it.editHash) continue;
      if (it.renderedBlobKey) void deleteOutboxBlobFromIdb(it.renderedBlobKey);
      updateItem(it.photoId, {
        status: "delivered",
        waitingReason: null,
        deliveredAt: now,
        renderedBlobKey: null,
        lastError: null,
      });
      deliveredCount += 1;
      const photo = getPhoto(it.photoId);
      if (photo) {
        recordProcessedPhoto(photo, "delivered", {
          destinationKind: "mobile_share",
          editHash: it.editHash,
          sourceUid: photo.sourceUid ?? null,
        });
      }
      void reclaimProcessedPhotoCache(it.photoId, {
        isCloudBacked: Boolean(photo?.sourceUid?.startsWith("gdrive:")),
      });
    }
    return {
      delivered: deliveredCount,
      cancelled: false,
      remainingReady: getReadyCandidates().length,
    };
  } finally {
    shareDeliveryInFlight = false;
  }
}
