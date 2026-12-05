import {
  deleteRawOriginalFromIdb,
  loadImportedMediaByIdFromIdb,
  saveImportedMediaToIdb,
} from "./browserIdbCache";

/**
 * Reclaims heavy cached storage (~400-600 KB preview + ~30 MB RAW original) for a
 * photo that has already been safely delivered or skipped, while preserving its tiny
 * ~15 KB thumbnail so Outbox history cards remain crisp without hitting Safari's
 * storage quota during a multi-day trip.
 */
export async function reclaimProcessedPhotoCache(photoId: string): Promise<void> {
  try {
    await deleteRawOriginalFromIdb(photoId);
    const entry = await loadImportedMediaByIdFromIdb(photoId);
    if (!entry) return;
    // Already compact (thumbnail-only or identical data URL)
    if (!entry.previewDataUrl || entry.previewDataUrl === entry.thumbnailDataUrl) return;
    if (entry.thumbnailDataUrl) {
      await saveImportedMediaToIdb(photoId, {
        ...entry,
        previewDataUrl: entry.thumbnailDataUrl,
      });
    }
  } catch {
    // Best-effort background hygiene — never disrupt review/delivery
  }
}

/**
 * Silently requests persistent browser storage once so iOS Safari / Chromium
 * are far less likely to evict cached offline travel previews & queued Outbox blobs.
 */
let persistRequested = false;
export function requestPersistentOfflineStorage(): void {
  if (persistRequested || typeof navigator === "undefined") return;
  persistRequested = true;
  try {
    const storage = (navigator as unknown as { storage?: { persist?: () => Promise<boolean> } }).storage;
    if (typeof storage?.persist === "function") {
      void storage.persist().catch(() => {});
    }
  } catch {
    // ignore
  }
}
