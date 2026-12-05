import type { PhotoRecord } from "../types/darkknight";
import type { OutboxItem } from "../types/pipeline";
import { reclaimProcessedPhotoCache } from "./backend/browserCacheHygiene";
import {
  deleteOutboxBlobFromIdb,
  getCachedOutboxBlobSync,
  prewarmOutboxBlobs,
} from "./backend/browserOutboxBlobs";
import { deliverBrowserExport } from "./backend/mobileShareExport";
import { recordProcessedPhoto } from "./processedLedger";
import { normalizeMediaStem } from "./rawPairDedupe";

let shareDeliveryInFlight = false;

export function resetShareDeliveryLockForTests(): void {
  shareDeliveryInFlight = false;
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
}): Promise<{ delivered: number; cancelled: boolean; needsTapAgain?: boolean }> {
  if (shareDeliveryInFlight) return { delivered: 0, cancelled: false };
  shareDeliveryInFlight = true;
  try {
    const { getItems, getPhoto, updateItem, nextRunId, repumpWorker, targetPhotoIds } = params;
    const candidates = getItems().filter(
      (i) =>
        i.status === "ready_to_share" &&
        i.renderedBlobKey &&
        (!targetPhotoIds || targetPhotoIds.includes(i.photoId))
    );
    if (candidates.length === 0) return { delivered: 0, cancelled: false };

    const batch = candidates.slice(0, 10);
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
      return { delivered: 0, cancelled: false, needsTapAgain: anyReadyNow };
    }

    const files: File[] = [];
    const validItems: OutboxItem[] = [];
    for (const it of batch) {
      const blob = getCachedOutboxBlobSync(it.renderedBlobKey!);
      if (!blob) continue;
      const stem = normalizeMediaStem(it.fileName) || it.photoId.slice(0, 8);
      files.push(new File([blob], `${stem}_edited.jpg`, { type: "image/jpeg" }));
      validItems.push(it);
    }
    if (files.length === 0) return { delivered: 0, cancelled: false };

    const succeededItems: OutboxItem[] = [];
    let canNativeShare = false;
    try {
      canNativeShare = Boolean(
        typeof navigator !== "undefined" &&
          typeof navigator.share === "function" &&
          typeof navigator.canShare === "function" &&
          navigator.canShare({ files })
      );
    } catch {
      canNativeShare = false;
    }

    if (canNativeShare) {
      try {
        await navigator.share({ files, title: `DarkKnight (${files.length})` });
        succeededItems.push(...validItems);
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") {
          return { delivered: 0, cancelled: true };
        }
        if (
          err instanceof DOMException &&
          (err.name === "NotAllowedError" || err.name === "InvalidStateError")
        ) {
          return { delivered: 0, cancelled: false, needsTapAgain: true };
        }
      }
    }

    if (succeededItems.length === 0) {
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
      return { delivered: 0, cancelled: false, needsTapAgain: true };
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
      void reclaimProcessedPhotoCache(it.photoId);
    }
    return { delivered: deliveredCount, cancelled: false };
  } finally {
    shareDeliveryInFlight = false;
  }
}
