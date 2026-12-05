/**
 * Device capability & memory profile detector tuned for iPhone / iPad Safari
 * (~1–1.5 GB tab Jetsam ceiling) while leaving Desktop & Vitest/jsdom untouched.
 */

export interface RawDecodeProfile {
  isMobile: boolean;
  isIos: boolean;
  previewMode: "half8" | "full8";
  maxPreviewEdge: number;
  workerIdleRecycleMs: number;
  recycleAfterExport: boolean;
}

export function isIosDevice(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  if (/iPad|iPhone|iPod/i.test(ua)) return true;
  // iPadOS 13+ reports Macintosh UA with touch points > 1
  return navigator.platform === "MacIntel" && (navigator.maxTouchPoints || 0) > 1;
}

export function isMobileMemoryConstrained(): boolean {
  if (typeof window === "undefined" || typeof navigator === "undefined") {
    return false;
  }
  const ua = navigator.userAgent || "";
  if (/iPhone|iPad|iPod|Android|Mobile/i.test(ua) || isIosDevice()) {
    return true;
  }
  if (
    typeof window.matchMedia === "function" &&
    window.matchMedia("(max-width: 768px) and (pointer: coarse)").matches
  ) {
    return true;
  }
  return false;
}

export function detectRawDecodeProfile(): RawDecodeProfile {
  const isIos = isIosDevice();
  const isMobile = isMobileMemoryConstrained();
  const navMem =
    typeof navigator !== "undefined"
      ? (navigator as Navigator & { deviceMemory?: number }).deviceMemory
      : undefined;
  const isLowRam = typeof navMem === "number" && Number.isFinite(navMem) && navMem <= 6;

  if (isMobile || isIos || isLowRam) {
    return {
      isMobile: true,
      isIos,
      previewMode: "half8",
      maxPreviewEdge: 2048,
      workerIdleRecycleMs: 20_000,
      recycleAfterExport: true,
    };
  }
  return {
    isMobile: false,
    isIos: false,
    previewMode: "full8",
    maxPreviewEdge: 3200,
    workerIdleRecycleMs: 60_000,
    recycleAfterExport: false,
  };
}

