import { deleteRawOriginalFromIdb } from "./browserIdbCache";

/**
 * Reclaims the heavy ~30 MB RAW original blob from IndexedDB for a photo that has been
 * safely delivered or skipped. Intentionally preserves the high-res preview so
 * "Skipped -> Restore & Approve" and "Delivered -> Edit -> Re-send" NEVER export a tiny thumbnail!
 */
export async function reclaimProcessedPhotoCache(
  photoId: string,
  options?: { isReferencedByVirtualCopy?: boolean }
): Promise<void> {
  if (options?.isReferencedByVirtualCopy) return;
  try {
    await deleteRawOriginalFromIdb(photoId);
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
