/**
 * Mobile-aware browser export delivery (v0.65.0).
 * Uses the Web Share API (`navigator.share({ files })`) on mobile browsers so iPhone
 * and Android users can save edited photos straight to their Camera Roll / Photos app,
 * with clean `<a download>` fallback and iOS transient-activation recovery.
 */

export type BrowserExportDeliveryOutcome =
  | "shared"
  | "downloaded"
  | "cancelled"
  | "needs-user-gesture";

export interface PendingNativeShare {
  file: File;
  blob: Blob;
  fileName: string;
}

export const PENDING_SHARE_EVENT = "dk-pending-native-share";

let pendingShare: PendingNativeShare | null = null;
let lastDeliveryOutcome: BrowserExportDeliveryOutcome | null = null;

function notifyPendingShare(): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(PENDING_SHARE_EVENT));
  }
}

export function getPendingNativeShare(): PendingNativeShare | null {
  return pendingShare;
}

export function getLastExportDeliveryOutcome(): BrowserExportDeliveryOutcome | null {
  return lastDeliveryOutcome;
}

export function clearPendingNativeShare(): void {
  lastDeliveryOutcome = null;
  if (pendingShare !== null) {
    pendingShare = null;
    notifyPendingShare();
  }
}

function getErrorName(err: unknown): string {
  return (err as { name?: string } | null)?.name ?? "";
}

export function isMobileShareViewport(): boolean {
  if (typeof window === "undefined") return false;
  if (window.innerWidth > 0 && window.innerWidth <= 768) return true;
  if (typeof window.matchMedia === "function") {
    try {
      return window.matchMedia("(pointer: coarse)").matches;
    } catch {
      return false;
    }
  }
  return false;
}

export function canNativeShareImageFiles(): boolean {
  if (typeof navigator === "undefined" || typeof File === "undefined") return false;
  if (typeof navigator.share !== "function" || typeof navigator.canShare !== "function") {
    return false;
  }
  try {
    const probe = new File([new Uint8Array([0xff, 0xd8])], "darkknight.jpg", {
      type: "image/jpeg",
    });
    return navigator.canShare({ files: [probe] });
  } catch {
    return false;
  }
}

export function triggerBrowserDownload(blob: Blob, fileName: string): void {
  if (typeof document === "undefined" || typeof URL === "undefined") return;
  if (typeof URL.createObjectURL !== "function") return;
  try {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = fileName;
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    // Keep object URL alive for 30s so iOS Safari's native Download prompt can read it
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
  } catch {
    // Ignore download errors in constrained headless environments
  }
}

export const SHAREABLE_EXPORT_FORMATS = new Set(["jpeg", "png", "webp", "avif"]);

const SHAREABLE_MIME_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/avif",
]);

export async function deliverBrowserExport(
  blob: Blob,
  fileName: string,
  preferShare?: boolean
): Promise<BrowserExportDeliveryOutcome> {
  clearPendingNativeShare();
  const mime = blob.type || "image/jpeg";
  const wantShare =
    (preferShare ?? isMobileShareViewport()) &&
    SHAREABLE_MIME_TYPES.has(mime) &&
    typeof navigator !== "undefined" &&
    typeof File !== "undefined" &&
    typeof navigator.share === "function" &&
    typeof navigator.canShare === "function";

  if (!wantShare) {
    triggerBrowserDownload(blob, fileName);
    lastDeliveryOutcome = "downloaded";
    return "downloaded";
  }

  const file = new File([blob], fileName, { type: mime });
  let canShareActual = false;
  try {
    canShareActual = navigator.canShare({ files: [file] });
  } catch {
    canShareActual = false;
  }
  if (!canShareActual) {
    triggerBrowserDownload(blob, fileName);
    lastDeliveryOutcome = "downloaded";
    return "downloaded";
  }

  try {
    await navigator.share({ files: [file], title: fileName });
    lastDeliveryOutcome = "shared";
    return "shared";
  } catch (err) {
    const name = getErrorName(err);
    if (name === "AbortError") {
      lastDeliveryOutcome = "cancelled";
      return "cancelled";
    }
    if (name === "NotAllowedError") {
      // iOS Safari expires transient user activation if WASM RAW decode took >2s;
      // surface a 1-tap "Photo Ready — Tap to Save / Share" CTA in the modal.
      pendingShare = { file, blob, fileName };
      lastDeliveryOutcome = "needs-user-gesture";
      notifyPendingShare();
      return "needs-user-gesture";
    }
    triggerBrowserDownload(blob, fileName);
    lastDeliveryOutcome = "downloaded";
    return "downloaded";
  }
}

export async function retryPendingNativeShare(): Promise<BrowserExportDeliveryOutcome> {
  const current = pendingShare;
  if (!current) return "cancelled";
  try {
    await navigator.share({ files: [current.file], title: current.fileName });
    pendingShare = null;
    lastDeliveryOutcome = "shared";
    notifyPendingShare();
    return "shared";
  } catch (err) {
    if (getErrorName(err) === "AbortError") {
      // Keep pendingShare alive so an accidental sheet dismiss doesn't lose a decoded RAW export
      lastDeliveryOutcome = "cancelled";
      return "cancelled";
    }
    pendingShare = null;
    lastDeliveryOutcome = "downloaded";
    notifyPendingShare();
    triggerBrowserDownload(current.blob, current.fileName);
    return "downloaded";
  }
}
