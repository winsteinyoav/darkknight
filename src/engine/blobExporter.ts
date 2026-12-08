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
import { StreamingJpegEncoder } from "./streamingJpegEncoder";
import { DevelopRenderer, canSliceSourceTextureForTile } from "./webglRenderer";

/**
 * Safe pixel area ceiling for mobile `<canvas>` allocations (inside iOS Safari's
 * 16,777,216-pixel hard canvas ceiling: ~4883x3255 for 3:2 = 15.9 MP).
 */
export const MAX_MOBILE_EXPORT_PIXELS = 15_900_000;
/**
 * Safe single-canvas pixel area ceiling for Desktop WebGL2 exports (strictly below
 * Chromium's 33,177,600-pixel DrawingBuffer::Resize() 8K cap so 54 MP 9000x6000 photos
 * route through tiled export instead of being silently clamped to 7054x4703).
 */
export const MAX_DESKTOP_SINGLE_CANVAS_PIXELS = 32_000_000;

const TILED_BAND_HEIGHT = 256; // Exact multiple of 16 for JPEG 4:2:0 MCUs
const SINGLE_CANVAS_STRIP_HEIGHT = 256; // Multiple of 8 (4:4:4 MCU) & 16 (4:2:0 MCU)
const TILED_WIDTH_MOBILE = 1024; // 1024x256 = 0.26 MP (64x under iOS Safari's 16.7 MP cap)
const TILED_WIDTH_DESKTOP = 2048; // 2048x256 = 0.52 MP

export type ExportBandTransform = (
  rgba: Uint8ClampedArray,
  width: number,
  height: number
) => Uint8ClampedArray | void;

/**
 * Decides whether an edited export must route through the tiled WebGL2 + StreamingJpegEncoder
 * path to preserve 100% full native resolution (e.g. 9000x6000 / 6000x9000 on Mobile iOS Safari
 * or Chromium Desktop past its 33.17 MP DrawingBuffer::Resize cap) without hitting single-canvas
 * or texture-size ceilings.
 */
export function shouldUseTiledExport(
  srcW: number,
  srcH: number,
  targetW: number,
  targetH: number,
  isMobile: boolean,
  maxTex: number,
  format: ExportFormat
): boolean {
  if (format !== "jpeg") return false;
  const maxCanvasPixels = isMobile
    ? MAX_MOBILE_EXPORT_PIXELS
    : MAX_DESKTOP_SINGLE_CANVAS_PIXELS;
  const exceedsCanvasArea =
    targetW * targetH > maxCanvasPixels || srcW * srcH > maxCanvasPixels;
  const exceedsMaxTex = Math.max(srcW, srcH, targetW, targetH) > maxTex;
  return exceedsCanvasArea || exceedsMaxTex;
}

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

function normalizeBlobQuality(quality?: number): {
  normalized01: number | undefined;
  quality100: number | null;
} {
  if (quality === undefined || !Number.isFinite(quality)) {
    return { normalized01: undefined, quality100: null };
  }
  if (quality > 1) {
    const q100 = Math.round(Math.min(100, Math.max(1, quality)));
    return { normalized01: q100 / 100, quality100: q100 };
  }
  const q01 = Math.min(1, Math.max(0.01, quality));
  return { normalized01: q01, quality100: Math.round(q01 * 100) };
}

async function encodeCanvasToStreamingJpeg444(
  canvas: HTMLCanvasElement,
  quality100: number
): Promise<Blob | null> {
  const width = Math.round(canvas.width);
  const height = Math.round(canvas.height);
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width < 1 ||
    height < 1 ||
    width > 65535 ||
    height > 65535
  ) {
    return null;
  }

  const stripHeight = Math.min(SINGLE_CANVAS_STRIP_HEIGHT, height);
  const getCtx =
    typeof canvas.getContext === "function"
      ? canvas.getContext.bind(canvas)
      : null;

  // Path 1: 2D canvas — read horizontal 256px strips directly (low peak RAM, zero double color-conversion)
  let ctx2d: CanvasRenderingContext2D | null = null;
  if (getCtx) {
    try {
      ctx2d = getCtx("2d") as CanvasRenderingContext2D | null;
    } catch {
      ctx2d = null;
    }
  }
  if (ctx2d && typeof ctx2d.getImageData === "function") {
    try {
      const encoder = new StreamingJpegEncoder(width, height, quality100, "444");
      let bandIdx = 0;
      for (let y = 0; y < height; y += stripHeight) {
        const rows = Math.min(stripHeight, height - y);
        const imgData = ctx2d.getImageData(0, y, width, rows);
        if (!imgData?.data || imgData.data.length < width * rows * 4) {
          return null;
        }
        encoder.appendRgbaBand(imgData.data, rows);
        bandIdx += 1;
        if (bandIdx % 4 === 0 && y + rows < height) {
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
        }
      }
      return encoder.finishBlob();
    } catch {
      return null;
    }
  }

  // Path 2: WebGL2 / WebGL canvas — read horizontal 256px strips directly from default drawing buffer
  let gl: WebGL2RenderingContext | WebGLRenderingContext | null = null;
  if (getCtx) {
    try {
      gl =
        (getCtx("webgl2") as WebGL2RenderingContext | null) ??
        (getCtx("webgl") as WebGLRenderingContext | null);
    } catch {
      gl = null;
    }
  }
  if (
    gl &&
    typeof gl.readPixels === "function" &&
    (!gl.isContextLost || !gl.isContextLost()) &&
    gl.drawingBufferWidth === width &&
    gl.drawingBufferHeight === height
  ) {
    try {
      if (typeof gl.bindFramebuffer === "function") {
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      }
      if (typeof gl.pixelStorei === "function") {
        gl.pixelStorei(gl.PACK_ALIGNMENT, 1);
      }
      const canYield =
        gl.getContextAttributes?.()?.preserveDrawingBuffer !== false;
      const encoder = new StreamingJpegEncoder(width, height, quality100, "444");
      const rowStride = width * 4;
      const rawStrip = new Uint8Array(rowStride * stripHeight);
      const topDownStrip = new Uint8Array(rowStride * stripHeight);
      let bandIdx = 0;
      for (let y = 0; y < height; y += stripHeight) {
        const rows = Math.min(stripHeight, height - y);
        const stripBytes = rowStride * rows;
        const rawSlice = rawStrip.subarray(0, stripBytes);
        // WebGL origin is bottom-left: top-down [y, y + rows) maps to bottom-up glY = height - y - rows
        const glY = height - y - rows;
        gl.readPixels(0, glY, width, rows, gl.RGBA, gl.UNSIGNED_BYTE, rawSlice);
        for (let r = 0; r < rows; r++) {
          const srcOff = (rows - 1 - r) * rowStride;
          topDownStrip.set(
            rawSlice.subarray(srcOff, srcOff + rowStride),
            r * rowStride
          );
        }
        encoder.appendRgbaBand(topDownStrip.subarray(0, stripBytes), rows);
        bandIdx += 1;
        if (canYield && bandIdx % 4 === 0 && y + rows < height) {
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
        }
      }
      return encoder.finishBlob();
    } catch {
      // Fall through to 2D scratch strip copy
    }
  }

  // Path 3: Reusable width x 256 2D scratch canvas fallback for any other drawable canvas
  if (
    typeof document !== "undefined" &&
    typeof document.createElement === "function"
  ) {
    let scratchCanvas: HTMLCanvasElement | null = null;
    try {
      scratchCanvas = document.createElement("canvas");
      scratchCanvas.width = width;
      scratchCanvas.height = stripHeight;
      const scratchCtx = scratchCanvas.getContext("2d", {
        willReadFrequently: true,
      });
      if (
        scratchCtx &&
        typeof scratchCtx.drawImage === "function" &&
        typeof scratchCtx.getImageData === "function"
      ) {
        const encoder = new StreamingJpegEncoder(
          width,
          height,
          quality100,
          "444"
        );
        let bandIdx = 0;
        for (let y = 0; y < height; y += stripHeight) {
          const rows = Math.min(stripHeight, height - y);
          scratchCtx.clearRect(0, 0, width, rows);
          scratchCtx.drawImage(canvas, 0, y, width, rows, 0, 0, width, rows);
          const imgData = scratchCtx.getImageData(0, 0, width, rows);
          if (!imgData?.data || imgData.data.length < width * rows * 4) {
            return null;
          }
          encoder.appendRgbaBand(imgData.data, rows);
          bandIdx += 1;
          if (bandIdx % 4 === 0 && y + rows < height) {
            await new Promise<void>((resolve) => setTimeout(resolve, 0));
          }
        }
        return encoder.finishBlob();
      }
    } catch {
      return null;
    } finally {
      if (scratchCanvas) {
        scratchCanvas.width = 0;
        scratchCanvas.height = 0;
      }
    }
  }

  return null;
}

/**
 * Encodes a single `<canvas>` (2D or WebGL2) into an image Blob.
 *
 * For high-quality JPEG exports (`mime === "image/jpeg"` and `quality >= 0.9`,
 * accepting either 0..1 or 1..100 quality scales), streams 256px horizontal strips
 * through `StreamingJpegEncoder` in full-chroma `4:4:4` mode so single-canvas
 * exports never suffer browser `canvas.toBlob()` 4:2:0 chroma subsampling bleed.
 * Falls back cleanly to native `canvas.toBlob()` for lower-quality JPEGs, PNG/WebP,
 * or non-readable/mocked test canvases.
 */
export async function canvasToBlob(
  canvas: HTMLCanvasElement,
  mime: string,
  quality?: number
): Promise<Blob | null> {
  const { normalized01, quality100 } = normalizeBlobQuality(quality);
  const isHighQualityJpeg =
    mime.toLowerCase() === "image/jpeg" &&
    normalized01 !== undefined &&
    normalized01 >= 0.9 &&
    quality100 !== null;

  if (isHighQualityJpeg) {
    const encoded = await encodeCanvasToStreamingJpeg444(
      canvas,
      Math.max(90, Math.min(100, quality100))
    );
    if (encoded) {
      return encoded;
    }
  }

  if (typeof canvas.toBlob !== "function") {
    return null;
  }
  return new Promise<Blob | null>((resolve) => {
    canvas.toBlob((blob) => resolve(blob), mime, normalized01);
  });
}

export function bandIntersectsWatermark(
  bandY: number,
  stripH: number,
  fullW: number,
  fullH: number,
  watermark?: WatermarkOptions | null
): boolean {
  if (!watermark || !watermark.enabled) return false;
  const text = typeof watermark.text === "string" ? watermark.text.trim() : "";
  if (text.length === 0) return false;
  const baseFontSize = Number.isFinite(watermark.fontSize)
    ? Math.min(96, Math.max(12, watermark.fontSize))
    : 28;
  const margin = Math.max(12, Math.round(Math.min(fullW, fullH) * 0.035));
  const scaledFontPx = Math.max(
    10,
    Math.round(baseFontSize * (Math.max(fullW, fullH) / 1920.0))
  );
  const pad = Math.ceil(scaledFontPx * 1.6) + 8;
  const descenderPad = Math.ceil(scaledFontPx * 0.4) + 12;
  const pos = watermark.position ?? "bottom-right";
  let wmTop = fullH - margin - pad;
  let wmBottom = fullH - margin + descenderPad;
  if (pos.startsWith("top-")) {
    wmTop = margin - descenderPad;
    wmBottom = margin + pad;
  } else if (pos.startsWith("middle-") || pos === "center") {
    const mid = fullH / 2;
    wmTop = mid - pad;
    wmBottom = mid + pad;
  }
  return bandY + stripH > wmTop && bandY < wmBottom;
}

/**
 * Renders a full-resolution edited JPEG (e.g., 9000x6000 / 6000x9000 54 MP) by tiling WebGL2
 * rendering onto a tiny `<= 0.52 MP` canvas in 256px horizontal bands and streaming RGBA8 strips
 * directly into `StreamingJpegEncoder` — staying 32x-64x under iOS Safari's 16.7 MP canvas limit
 * and bypassing GPU `MAX_TEXTURE_SIZE` ceilings with zero downscaling.
 */
export async function renderEditedBlobTiled(
  renderer: DevelopRenderer,
  img: HTMLImageElement,
  srcW: number,
  srcH: number,
  edits: EditSettings,
  targetW: number,
  targetH: number,
  quality: number,
  isMobile: boolean,
  watermark?: WatermarkOptions | null,
  bandTransform?: ExportBandTransform | null
): Promise<{ blob: Blob; width: number; height: number }> {
  const bandH = TILED_BAND_HEIGHT;
  const tileW = isMobile ? TILED_WIDTH_MOBILE : TILED_WIDTH_DESKTOP;
  const useSubSlice = canSliceSourceTextureForTile(edits);

  if (!useSubSlice) {
    renderer.setImage(img, Math.max(srcW, srcH), null);
  }

  const encoder = new StreamingJpegEncoder(targetW, targetH, quality);
  const rowStrideBytes = targetW * 4;
  const bandRgba = new Uint8ClampedArray(targetW * bandH * 4);
  let wmCanvas: HTMLCanvasElement | null = null;
  let wmCtx: CanvasRenderingContext2D | null = null;

  try {
    let bandIdx = 0;
    for (let bandY = 0; bandY < targetH; bandY += bandH) {
      const stripH = Math.min(bandH, targetH - bandY);
      for (let tileX = 0; tileX < targetW; tileX += tileW) {
        const tw = Math.min(tileW, targetW - tileX);
        const ok = renderer.renderTile(
          edits,
          targetW,
          targetH,
          tileX,
          bandY,
          tw,
          stripH,
          {
            fullSourceImage: useSubSlice ? img : null,
            sourceWidth: srcW,
            sourceHeight: srcH,
            destTopDownRgba: bandRgba,
            destRowStrideBytes: rowStrideBytes,
            destByteOffset: tileX * 4,
          }
        );
        if (!ok) {
          throw new Error("Tiled WebGL2 render failed");
        }
      }

      let bandToEncode: Uint8ClampedArray = bandRgba.subarray(
        0,
        stripH * rowStrideBytes
      );
      if (bandTransform) {
        const transformed = bandTransform(bandToEncode, targetW, stripH);
        if (transformed) {
          bandToEncode = transformed;
        }
      }
      if (bandIntersectsWatermark(bandY, stripH, targetW, targetH, watermark)) {
        if (!wmCanvas) {
          wmCanvas = document.createElement("canvas");
          wmCtx = wmCanvas.getContext("2d", { willReadFrequently: true });
        }
        if (wmCanvas && wmCtx) {
          if (wmCanvas.width !== targetW || wmCanvas.height !== stripH) {
            wmCanvas.width = targetW;
            wmCanvas.height = stripH;
          }
          const imgData = wmCtx.createImageData(targetW, stripH);
          imgData.data.set(bandToEncode);
          wmCtx.putImageData(imgData, 0, 0);
          wmCtx.save();
          wmCtx.translate(0, -bandY);
          stampWatermarkOnCanvas(wmCtx, targetW, targetH, watermark);
          wmCtx.restore();
          bandToEncode = wmCtx.getImageData(0, 0, targetW, stripH).data;
        }
      }

      encoder.appendRgbaBand(bandToEncode, stripH);
      bandIdx += 1;
      if (bandIdx % 4 === 0 && bandY + stripH < targetH) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
    }

    const blob = encoder.finishBlob();
    return { blob, width: targetW, height: targetH };
  } finally {
    if (wmCanvas) {
      wmCanvas.width = 0;
      wmCanvas.height = 0;
    }
  }
}

/**
 * Composites tiled WebGL2 bands onto a full-resolution 2D `<canvas>` for non-JPEG
 * formats (PNG/WebP) whenever WebGL2 single-canvas dimensions exceed Chromium's
 * 33.17 MP `DrawingBuffer::Resize` clamp or `MAX_TEXTURE_SIZE`, preventing silent
 * top-right viewport cropping on >32 MP photos.
 */
async function renderTiledToCanvas2d(
  renderer: DevelopRenderer,
  img: HTMLImageElement,
  srcW: number,
  srcH: number,
  edits: EditSettings,
  targetW: number,
  targetH: number,
  isMobile: boolean,
  watermark?: WatermarkOptions | null,
  bandTransform?: ExportBandTransform | null
): Promise<HTMLCanvasElement> {
  const outputCanvas = document.createElement("canvas");
  outputCanvas.width = targetW;
  outputCanvas.height = targetH;
  const outCtx = outputCanvas.getContext("2d");
  if (!outCtx) {
    outputCanvas.width = 0;
    outputCanvas.height = 0;
    throw new Error("Failed to acquire 2D canvas context for tiled export");
  }

  const bandH = TILED_BAND_HEIGHT;
  const tileW = isMobile ? TILED_WIDTH_MOBILE : TILED_WIDTH_DESKTOP;
  const useSubSlice = canSliceSourceTextureForTile(edits);

  if (!useSubSlice) {
    renderer.setImage(img, Math.max(srcW, srcH), null);
  }

  const rowStrideBytes = targetW * 4;
  const bandRgba = new Uint8ClampedArray(targetW * bandH * 4);
  let bandIdx = 0;

  for (let bandY = 0; bandY < targetH; bandY += bandH) {
    const stripH = Math.min(bandH, targetH - bandY);
    for (let tileX = 0; tileX < targetW; tileX += tileW) {
      const tw = Math.min(tileW, targetW - tileX);
      const ok = renderer.renderTile(
        edits,
        targetW,
        targetH,
        tileX,
        bandY,
        tw,
        stripH,
        {
          fullSourceImage: useSubSlice ? img : null,
          sourceWidth: srcW,
          sourceHeight: srcH,
          destTopDownRgba: bandRgba,
          destRowStrideBytes: rowStrideBytes,
          destByteOffset: tileX * 4,
        }
      );
      if (!ok) {
        outputCanvas.width = 0;
        outputCanvas.height = 0;
        throw new Error("Tiled WebGL2 render failed");
      }
    }

    let bandPixels: Uint8ClampedArray = bandRgba.subarray(
      0,
      stripH * rowStrideBytes
    );
    if (bandTransform) {
      const transformed = bandTransform(bandPixels, targetW, stripH);
      if (transformed) {
        bandPixels = transformed;
      }
    }
    const imgData = outCtx.createImageData(targetW, stripH);
    imgData.data.set(bandPixels);
    outCtx.putImageData(imgData, 0, bandY);

    bandIdx += 1;
    if (bandIdx % 4 === 0 && bandY + stripH < targetH) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
  }

  if (
    watermark?.enabled &&
    typeof watermark.text === "string" &&
    watermark.text.trim().length > 0
  ) {
    stampWatermarkOnCanvas(outCtx, targetW, targetH, watermark);
  }

  return outputCanvas;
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
  watermark?: WatermarkOptions | null,
  bandTransform?: ExportBandTransform | null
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
    const resized =
      format === "jpeg"
        ? computeResizedDims(dims.width, dims.height, maxEdge)
        : computeSafeExportDimensions(dims.width, dims.height, mobile, maxEdge);
    const dummy = new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], {
      type: mime,
    });
    return { blob: dummy, width: resized.width, height: resized.height };
  }

  const img = await loadImageFromDataUrl(sourceDataUrl);
  const srcW = img.naturalWidth || 1200;
  const srcH = img.naturalHeight || 800;
  const fullOut = getOutputDimensions(srcW, srcH, edits, true);
  const target = computeResizedDims(fullOut.width, fullOut.height, maxEdge);

  const canvas = document.createElement("canvas");
  canvas.width = 16;
  canvas.height = 16;
  const renderer = new DevelopRenderer(canvas);
  let outputCanvas: HTMLCanvasElement | null = null;

  try {
    const maxTex = renderer.getMaxTextureSize() ?? 8192;
    const useTiled =
      renderer.mode === "webgl2" &&
      shouldUseTiledExport(
        srcW,
        srcH,
        target.width,
        target.height,
        mobile,
        maxTex,
        format
      );

    if (useTiled) {
      return await renderEditedBlobTiled(
        renderer,
        img,
        srcW,
        srcH,
        edits,
        target.width,
        target.height,
        quality,
        mobile,
        watermark,
        bandTransform
      );
    }

    // Fast native single-canvas path (when output fits safely inside single-canvas & GPU ceilings)
    const preCropMaxEdge = hasCropEdits(edits) ? null : maxEdge;
    const safeSrc = computeSafeExportDimensions(srcW, srcH, mobile, preCropMaxEdge);
    const safeNonJpegTarget = computeSafeExportDimensions(
      fullOut.width,
      fullOut.height,
      mobile,
      maxEdge
    );
    let targetCanvas: HTMLCanvasElement = canvas;

    // For non-JPEG (PNG/WebP) exceeding Desktop 32 MP single-canvas cap or GPU MAX_TEXTURE_SIZE,
    // composite WebGL2 tiles directly onto a full-res 2D canvas without triggering Chromium's
    // 33.17 MP WebGL DrawingBuffer::Resize clamp (which silently crops the top-right!).
    const needsUpfrontTiled2d =
      format !== "jpeg" &&
      renderer.mode === "webgl2" &&
      ((!mobile &&
        (safeNonJpegTarget.width * safeNonJpegTarget.height >
          MAX_DESKTOP_SINGLE_CANVAS_PIXELS ||
          srcW * srcH > MAX_DESKTOP_SINGLE_CANVAS_PIXELS)) ||
        Math.max(srcW, srcH, safeNonJpegTarget.width, safeNonJpegTarget.height) >
          maxTex);

    if (needsUpfrontTiled2d) {
      outputCanvas = await renderTiledToCanvas2d(
        renderer,
        img,
        srcW,
        srcH,
        edits,
        safeNonJpegTarget.width,
        safeNonJpegTarget.height,
        mobile,
        watermark,
        bandTransform
      );
      targetCanvas = outputCanvas;
    } else {
      canvas.width = safeSrc.width;
      canvas.height = safeSrc.height;

      // Defense-in-depth: if browser/GPU silently clamped WebGL2 drawingBuffer below requested
      // canvas dimensions (e.g. Chromium DrawingBuffer::Resize cap), fall back to tiled export!
      let handledByTiled2d = false;
      if (renderer.mode === "webgl2") {
        const gl = canvas.getContext("webgl2");
        if (
          gl &&
          (gl.drawingBufferWidth < canvas.width ||
            gl.drawingBufferHeight < canvas.height)
        ) {
          if (format === "jpeg") {
            return await renderEditedBlobTiled(
              renderer,
              img,
              srcW,
              srcH,
              edits,
              target.width,
              target.height,
              quality,
              mobile,
              watermark,
              bandTransform
            );
          }
          outputCanvas = await renderTiledToCanvas2d(
            renderer,
            img,
            srcW,
            srcH,
            edits,
            safeNonJpegTarget.width,
            safeNonJpegTarget.height,
            mobile,
            watermark,
            bandTransform
          );
          targetCanvas = outputCanvas;
          handledByTiled2d = true;
        }
      }

      if (!handledByTiled2d) {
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

        const resized = computeSafeExportDimensions(
          canvas.width,
          canvas.height,
          mobile,
          maxEdge
        );
        const needsWatermark = Boolean(
          watermark?.enabled &&
            typeof watermark.text === "string" &&
            watermark.text.trim().length > 0
        );
        if (
          resized.width !== canvas.width ||
          resized.height !== canvas.height ||
          needsWatermark ||
          Boolean(bandTransform)
        ) {
          outputCanvas = document.createElement("canvas");
          outputCanvas.width = resized.width;
          outputCanvas.height = resized.height;
          const outCtx = outputCanvas.getContext("2d", {
            willReadFrequently:
              Boolean(bandTransform) ||
              (format === "jpeg" && clampedQuality >= 0.9),
          });
          if (outCtx) {
            outCtx.imageSmoothingEnabled = true;
            outCtx.imageSmoothingQuality = "high";
            outCtx.drawImage(canvas, 0, 0, resized.width, resized.height);
            if (bandTransform) {
              for (
                let bandY = 0;
                bandY < resized.height;
                bandY += TILED_BAND_HEIGHT
              ) {
                const stripH = Math.min(
                  TILED_BAND_HEIGHT,
                  resized.height - bandY
                );
                const imgData = outCtx.getImageData(
                  0,
                  bandY,
                  resized.width,
                  stripH
                );
                const transformed = bandTransform(
                  imgData.data,
                  resized.width,
                  stripH
                );
                if (transformed && transformed !== imgData.data) {
                  imgData.data.set(transformed);
                }
                outCtx.putImageData(imgData, 0, bandY);
              }
            }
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
      }
    }

    let outWidth = targetCanvas.width;
    let outHeight = targetCanvas.height;
    const qualityArg = format === "png" ? undefined : clampedQuality;
    let blob = await canvasToBlob(targetCanvas, mime, qualityArg);
    if (!blob && format === "webp") {
      blob = await canvasToBlob(targetCanvas, "image/jpeg", clampedQuality);
    }
    if (!blob && mobile && Math.max(outWidth, outHeight) > 3072) {
      // Defensive mobile OOM retry: downscale once to 3072px so low-RAM phones never silently fail
      const retryDims = computeResizedDims(outWidth, outHeight, 3072);
      const retryCanvas = document.createElement("canvas");
      retryCanvas.width = retryDims.width;
      retryCanvas.height = retryDims.height;
      try {
        const retryCtx = retryCanvas.getContext("2d", {
          willReadFrequently: format === "jpeg" && clampedQuality >= 0.9,
        });
        if (retryCtx) {
          retryCtx.imageSmoothingEnabled = true;
          retryCtx.imageSmoothingQuality = "high";
          retryCtx.drawImage(targetCanvas, 0, 0, retryDims.width, retryDims.height);
          blob = await canvasToBlob(retryCanvas, mime, qualityArg);
          if (!blob && format === "webp") {
            blob = await canvasToBlob(retryCanvas, "image/jpeg", clampedQuality);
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
