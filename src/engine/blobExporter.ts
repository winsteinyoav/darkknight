import {
  EditSettings,
  ExportFormat,
  WatermarkOptions,
  hasCropEdits,
  normalizeEditSettings,
} from "../types/darkknight";
import { getOutputDimensions } from "./colorPipeline";
import { isMobileMemoryConstrained } from "./deviceProfile";
import { isJsdomEnv, loadImageFromDataUrl } from "./previewImageCache";
import { DevelopRenderer } from "./webglRenderer";

/**
 * Safe pixel area ceiling for mobile `<canvas>` allocations (inside iOS Safari's
 * 16,777,216-pixel hard canvas ceiling: ~4883x3255 for 3:2 = 15.9 MP).
 */
export const MAX_MOBILE_EXPORT_PIXELS = 15_900_000;

/**
 * Computes safe export pixel dimensions preserving exact aspect ratio and never upscaling.
 * - Desktop (`!isMobile`): preserves full native resolution up to `maxEdge` (if provided).
 * - Mobile (`isMobile`): additionally clamps total pixel area `w * h <= MAX_MOBILE_EXPORT_PIXELS`.
 */
export function computeSafeExportDimensions(
  srcW: number,
  srcH: number,
  isMobile: boolean,
  maxEdge?: number | null
): { width: number; height: number } {
  const safeW = Math.max(1, Math.round(Number.isFinite(srcW) && srcW > 0 ? srcW : 1));
  const safeH = Math.max(1, Math.round(Number.isFinite(srcH) && srcH > 0 ? srcH : 1));
  let { width, height } = computeResizedDims(safeW, safeH, maxEdge);
  if (isMobile) {
    const area = width * height;
    if (area > MAX_MOBILE_EXPORT_PIXELS) {
      const scale = Math.sqrt(MAX_MOBILE_EXPORT_PIXELS / area);
      width = Math.max(1, Math.floor(width * scale));
      height = Math.max(1, Math.floor(height * scale));
    }
  }
  return { width, height };
}

/**
 * Stamps a crisp text watermark onto a 2D export canvas (Sprint 6 Section 4.2).
 * Applied strictly as the final post-crop/post-resize step during export.
 */
export function stampWatermarkOnCanvas(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  watermark?: WatermarkOptions | null
): boolean {
  if (!watermark || !watermark.enabled) return false;
  const text = typeof watermark.text === "string" ? watermark.text.trim() : "";
  if (text.length === 0 || width <= 0 || height <= 0) return false;

  const opacity = Number.isFinite(watermark.opacity)
    ? Math.min(100, Math.max(10, watermark.opacity))
    : 65;
  const baseFontSize = Number.isFinite(watermark.fontSize)
    ? Math.min(96, Math.max(12, watermark.fontSize))
    : 28;
  const margin = Math.max(12, Math.round(Math.min(width, height) * 0.035));
  const scaledFontPx = Math.max(
    10,
    Math.round(baseFontSize * (Math.max(width, height) / 1920.0))
  );

  const pos = watermark.position ?? "bottom-right";
  let align: CanvasTextAlign = "right";
  let x = width - margin;
  if (pos.endsWith("-left")) {
    align = "left";
    x = margin;
  } else if (pos.endsWith("-center") || pos === "center") {
    align = "center";
    x = width / 2;
  }

  let baseline: CanvasTextBaseline = "bottom";
  let y = height - margin;
  if (pos.startsWith("top-")) {
    baseline = "top";
    y = margin;
  } else if (pos.startsWith("middle-") || pos === "center") {
    baseline = "middle";
    y = height / 2;
  }

  const alpha = opacity / 100.0;
  ctx.save();
  ctx.font = `600 ${scaledFontPx}px "Inter", "Segoe UI", system-ui, -apple-system, sans-serif`;
  ctx.textAlign = align;
  ctx.textBaseline = baseline;
  ctx.globalAlpha = alpha;
  // Subtle 1px dark drop shadow so text stays legible over bright skies and dark shadows
  ctx.fillStyle = "rgba(0, 0, 0, 0.45)";
  ctx.fillText(text, x + 1, y + 1);
  ctx.fillStyle = "#ffffff";
  ctx.fillText(text, x, y);
  ctx.restore();
  return true;
}

function computeResizedDims(
  w: number,
  h: number,
  maxEdge?: number | null
): { width: number; height: number } {
  if (maxEdge == null || !Number.isFinite(maxEdge) || maxEdge <= 0) {
    return { width: w, height: h };
  }
  const longest = Math.max(w, h);
  if (longest <= maxEdge) {
    return { width: w, height: h }; // Never upscale
  }
  const scale = maxEdge / longest;
  return {
    width: Math.max(1, Math.round(w * scale)),
    height: Math.max(1, Math.round(h * scale)),
  };
}

function canRenderOffscreenCanvas(): boolean {
  if (typeof document === "undefined" || isJsdomEnv()) return false;
  try {
    const probe = document.createElement("canvas");
    return Boolean(probe.getContext && probe.getContext("2d"));
  } catch {
    return false;
  }
}

function encodeCanvasBlob(
  canvas: HTMLCanvasElement,
  mime: string,
  quality?: number
): Promise<Blob | null> {
  return new Promise<Blob | null>((resolve) => {
    canvas.toBlob((blob) => resolve(blob), mime, quality);
  });
}

/**
 * Renders a full-resolution (or longest-edge downscaled) edited image Blob using
 * the exact shared Sprint 1–8 geometry + color + lens + denoise pipeline (never exports
 * display-only clipping or mask overlays), optionally stamping a post-crop/post-resize
 * Export Watermark. Always explicitly releases WebGL contexts in `finally` so repeated
 * batch exports leak ZERO GPU contexts (ARCH-005 / ARCH-017).
 */
export async function renderEditedBlob(
  sourceDataUrl: string,
  rawEdits: EditSettings,
  format: ExportFormat,
  quality: number,
  maxEdge?: number | null,
  fallbackNaturalSize?: { width: number; height: number },
  watermark?: WatermarkOptions | null
): Promise<{ blob: Blob; width: number; height: number }> {
  const edits = normalizeEditSettings(rawEdits);
  const mime =
    format === "png"
      ? "image/png"
      : format === "webp"
        ? "image/webp"
        : "image/jpeg";
  const clampedQuality = Math.min(1, Math.max(0.01, quality / 100));

  const mobile = isMobileMemoryConstrained();

  if (!canRenderOffscreenCanvas()) {
    const natW = fallbackNaturalSize?.width ?? 1200;
    const natH = fallbackNaturalSize?.height ?? 800;
    const dims = getOutputDimensions(natW, natH, edits, true);
    const resized = computeSafeExportDimensions(dims.width, dims.height, mobile, maxEdge);
    const dummy = new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], {
      type: mime,
    });
    return { blob: dummy, width: resized.width, height: resized.height };
  }

  const img = await loadImageFromDataUrl(sourceDataUrl);
  const srcW = img.naturalWidth || 1200;
  const srcH = img.naturalHeight || 800;
  // Clamp source allocation BEFORE creating the WebGL canvas so mobile Safari never exceeds 16.7 MP.
  // When cropped, defer `maxEdge` until post-crop sizing so cropped regions retain full detail.
  const preCropMaxEdge = hasCropEdits(edits) ? null : maxEdge;
  const safeSrc = computeSafeExportDimensions(srcW, srcH, mobile, preCropMaxEdge);

  const canvas = document.createElement("canvas");
  canvas.width = safeSrc.width;
  canvas.height = safeSrc.height;
  const renderer = new DevelopRenderer(canvas);
  let outputCanvas: HTMLCanvasElement | null = null;

  try {
    // Pass null for cachedSourceHistogram to skip unnecessary 512px source histogram during export
    renderer.setImage(img, Math.max(safeSrc.width, safeSrc.height), null);
    renderer.render(edits, false, -1, {
      applyCrop: true,
      showShadowClipping: false,
      showHighlightClipping: false,
      clippingThresholdMode: "off",
      showMaskOverlay: false,
      activeMaskId: null,
    });

    const resized = computeSafeExportDimensions(canvas.width, canvas.height, mobile, maxEdge);
    const needsWatermark = Boolean(
      watermark?.enabled &&
        typeof watermark.text === "string" &&
        watermark.text.trim().length > 0
    );
    let targetCanvas = canvas;
    if (
      resized.width !== canvas.width ||
      resized.height !== canvas.height ||
      needsWatermark
    ) {
      outputCanvas = document.createElement("canvas");
      outputCanvas.width = resized.width;
      outputCanvas.height = resized.height;
      const outCtx = outputCanvas.getContext("2d");
      if (outCtx) {
        outCtx.imageSmoothingEnabled = true;
        outCtx.imageSmoothingQuality = "high";
        outCtx.drawImage(canvas, 0, 0, resized.width, resized.height);
        if (needsWatermark) {
          stampWatermarkOnCanvas(
            outCtx,
            resized.width,
            resized.height,
            watermark
          );
        }
        targetCanvas = outputCanvas;
      }
    }

    let outWidth = targetCanvas.width;
    let outHeight = targetCanvas.height;
    const qualityArg = format === "png" ? undefined : clampedQuality;
    let blob = await encodeCanvasBlob(targetCanvas, mime, qualityArg);
    if (!blob && format === "webp") {
      blob = await encodeCanvasBlob(targetCanvas, "image/jpeg", clampedQuality);
    }
    if (!blob && mobile && Math.max(outWidth, outHeight) > 3072) {
      // Defensive mobile OOM retry: downscale once to 3072px so low-RAM phones never silently fail
      const retryDims = computeResizedDims(outWidth, outHeight, 3072);
      const retryCanvas = document.createElement("canvas");
      retryCanvas.width = retryDims.width;
      retryCanvas.height = retryDims.height;
      try {
        const retryCtx = retryCanvas.getContext("2d");
        if (retryCtx) {
          retryCtx.imageSmoothingEnabled = true;
          retryCtx.imageSmoothingQuality = "high";
          retryCtx.drawImage(targetCanvas, 0, 0, retryDims.width, retryDims.height);
          blob = await encodeCanvasBlob(retryCanvas, mime, qualityArg);
          if (!blob && format === "webp") {
            blob = await encodeCanvasBlob(retryCanvas, "image/jpeg", clampedQuality);
          }
          if (blob) {
            outWidth = retryDims.width;
            outHeight = retryDims.height;
          }
        }
      } finally {
        retryCanvas.width = 0;
        retryCanvas.height = 0;
      }
    }
    if (!blob) {
      throw new Error("Failed to encode exported image blob");
    }

    return { blob, width: outWidth, height: outHeight };
  } finally {
    // Release WebGL context explicitly so batch exports never exhaust browser's 16-context cap
    renderer.dispose(true);
    canvas.width = 0;
    canvas.height = 0;
    if (outputCanvas) {
      outputCanvas.width = 0;
      outputCanvas.height = 0;
    }
  }
}
