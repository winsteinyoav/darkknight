import {
  ClippingThresholdMode,
  EditSettings,
  SplitOrientation,
} from "../types/darkknight";
import {
  HistogramData,
  applyFullPipelineToRgba,
  computeHistogramFromRgba,
  mapOutputUvToSourceUv,
} from "./colorPipeline";
import {
  mountSiblingFallbackCanvas2d,
  rasterizeImageToData,
} from "./previewImageCache";
import { applySoftProofOverlay2d } from "./shaders/spatialDisplayPass.frag";
import { publishScopeReadbackFrame } from "../store/histogramChannel";

export { mountSiblingFallbackCanvas2d, rasterizeImageToData };

export type CpuImageInput = HTMLImageElement | HTMLCanvasElement | ImageBitmap;

export interface CpuRenderOptions {
  applyCrop?: boolean;
  showShadowClipping?: boolean;
  showHighlightClipping?: boolean;
  highlightBlinkOverlay?: boolean;
  clippingThresholdMode?: ClippingThresholdMode;
  showMaskOverlay?: boolean;
  activeMaskId?: string | null;
  softProofMode?: boolean;
  splitOrientation?: SplitOrientation;
}

export interface ResizeSurfaceState {
  canvas: HTMLCanvasElement | null;
  ctx: CanvasRenderingContext2D | null;
}

export interface Cpu2dFrameParams {
  sourceImageData: ImageData;
  imageWidth: number;
  imageHeight: number;
  outW: number;
  outH: number;
  backingW: number;
  backingH: number;
  edits: EditSettings;
  showBefore: boolean;
  activeSplit: number;
  splitOrientation: SplitOrientation;
  applyCrop: boolean;
  showShadowClipping: boolean;
  showHighlightClipping: boolean;
  highlightBlinkOverlay: boolean;
  clippingThresholdMode: ClippingThresholdMode;
  showMaskOverlay: boolean;
  activeMaskId: string | null;
  enableSoftProof: boolean;
  active2d: CanvasRenderingContext2D | null;
  targetCanvas: HTMLCanvasElement | null;
  unclipped2dBuffer: Uint8ClampedArray | null;
  destImageData: ImageData | null;
  resizeSurface: ResizeSurfaceState;
}

export interface Cpu2dFrameResult {
  unclipped2dBuffer: Uint8ClampedArray;
  destImageData: ImageData | null;
}

export function normalizeDevelopRenderOptions(
  options?: CpuRenderOptions
): Required<CpuRenderOptions> {
  return {
    applyCrop: options?.applyCrop ?? true,
    showShadowClipping: options?.showShadowClipping ?? false,
    showHighlightClipping: options?.showHighlightClipping ?? false,
    highlightBlinkOverlay: options?.highlightBlinkOverlay ?? false,
    clippingThresholdMode: options?.clippingThresholdMode ?? "off",
    showMaskOverlay: options?.showMaskOverlay ?? false,
    activeMaskId: options?.activeMaskId ?? null,
    softProofMode: options?.softProofMode ?? false,
    splitOrientation: options?.splitOrientation ?? "vertical",
  };
}

export function ensureResizeSurface2d(
  state: ResizeSurfaceState,
  width: number,
  height: number
): { ctx: CanvasRenderingContext2D; canvas: HTMLCanvasElement } | null {
  if (typeof document === "undefined") return null;
  if (!state.canvas) {
    state.canvas = document.createElement("canvas");
    state.ctx = state.canvas.getContext("2d");
  }
  if (!state.ctx) return null;
  if (state.canvas.width !== width || state.canvas.height !== height) {
    state.canvas.width = width;
    state.canvas.height = height;
  }
  return { ctx: state.ctx, canvas: state.canvas };
}

export function unmountSiblingFallbackCanvas2d(canvas: HTMLCanvasElement | null): void {
  if (!canvas) return;
  canvas.remove();
  canvas.width = 0;
  canvas.height = 0;
}

export function prepareCpuFallbackBuffers(
  source: CpuImageInput | null,
  imageWidth: number,
  imageHeight: number,
  active2d: CanvasRenderingContext2D | null
): {
  sourceImageData: ImageData;
  destImageData: ImageData | null;
  unclipped2dBuffer: Uint8ClampedArray;
} | null {
  if (!source || imageWidth <= 0 || imageHeight <= 0) return null;
  const sourceImageData = rasterizeImageToData(source, imageWidth, imageHeight);
  if (!sourceImageData) return null;
  return {
    sourceImageData,
    destImageData: active2d ? active2d.createImageData(imageWidth, imageHeight) : null,
    unclipped2dBuffer: new Uint8ClampedArray(imageWidth * imageHeight * 4),
  };
}

export function rasterizeSampleBufferForEyedropper(
  source: CpuImageInput | null,
  imageWidth: number,
  imageHeight: number
): ImageData | null {
  if (!source || imageWidth <= 0 || imageHeight <= 0) return null;
  const scale = Math.min(1, 512 / Math.max(imageWidth, imageHeight));
  return rasterizeImageToData(
    source,
    Math.max(1, Math.round(imageWidth * scale)),
    Math.max(1, Math.round(imageHeight * scale))
  );
}

/**
 * Downsamples the current source image into a compact RGBA analysis buffer
 * (used by Auto Upright, Auto Straighten, and subject/scene analyzers).
 */
export function sampleAnalysisBuffer(
  lastImageSource: CpuImageInput | null,
  sourceImageData: ImageData | null,
  imageWidth: number,
  imageHeight: number,
  capW: number,
  capH: number
): { data: Uint8ClampedArray; width: number; height: number } | null {
  if (imageWidth <= 0 || imageHeight <= 0) return null;

  const scale = Math.min(1, capW / imageWidth, capH / imageHeight);
  const aw = Math.max(1, Math.round(imageWidth * scale));
  const ah = Math.max(1, Math.round(imageHeight * scale));

  if (lastImageSource) {
    const imgData = rasterizeImageToData(lastImageSource, aw, ah);
    if (imgData) {
      return { data: imgData.data, width: aw, height: ah };
    }
  }
  if (!sourceImageData) return null;

  const { data: sData, width: sW, height: sH } = sourceImageData;
  const out = new Uint8ClampedArray(aw * ah * 4);
  for (let y = 0; y < ah; y++) {
    const sy = Math.min(sH - 1, Math.floor((y * sH) / ah));
    for (let x = 0; x < aw; x++) {
      const si = (sy * sW + Math.min(sW - 1, Math.floor((x * sW) / aw))) << 2;
      const di = (y * aw + x) << 2;
      out[di] = sData[si];
      out[di + 1] = sData[si + 1];
      out[di + 2] = sData[si + 2];
      out[di + 3] = sData[si + 3];
    }
  }
  return { data: out, width: aw, height: ah };
}

/**
 * Samples a 3x3 averaged normalized RGB value from the source buffer mapped
 * backwards through crop/rotation/lens geometry from output UV coordinates.
 */
export function sampleSourcePixelRgbFromData(
  buf: ImageData | null,
  normX: number,
  normY: number,
  imageWidth: number,
  imageHeight: number,
  edits: EditSettings | null,
  applyCrop: boolean
): { r: number; g: number; b: number } | null {
  if (!buf || buf.width <= 0 || buf.height <= 0) return null;

  const uOut = Math.max(0, Math.min(1, Number.isFinite(normX) ? normX : 0.5));
  const vOut = Math.max(0, Math.min(1, Number.isFinite(normY) ? normY : 0.5));
  const [srcU, srcV] = edits
    ? mapOutputUvToSourceUv(uOut, vOut, imageWidth, imageHeight, edits, applyCrop)
    : [uOut, vOut];

  const cx = Math.max(0, Math.min(buf.width - 1, Math.round(srcU * (buf.width - 1))));
  const cy = Math.max(0, Math.min(buf.height - 1, Math.round(srcV * (buf.height - 1))));
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let count = 0;
  for (let dy = -1; dy <= 1; dy++) {
    const rowOff = Math.max(0, Math.min(buf.height - 1, cy + dy)) * buf.width;
    for (let dx = -1; dx <= 1; dx++) {
      const idx = (rowOff + Math.max(0, Math.min(buf.width - 1, cx + dx))) << 2;
      sumR += buf.data[idx];
      sumG += buf.data[idx + 1];
      sumB += buf.data[idx + 2];
      count++;
    }
  }
  if (count === 0) return null;
  const inv = 1.0 / (count * 255.0);
  return { r: sumR * inv, g: sumG * inv, b: sumB * inv };
}

/**
 * Executes the CPU 2D fallback pipeline and blits the result onto either the
 * primary 2D canvas or a sibling fallback canvas created after WebGL context loss.
 */
export function renderCpu2dFrame(params: Cpu2dFrameParams): Cpu2dFrameResult {
  const {
    sourceImageData, imageWidth, imageHeight, outW, outH, backingW, backingH,
    edits, showBefore, activeSplit, splitOrientation, applyCrop,
    showShadowClipping, showHighlightClipping, highlightBlinkOverlay, clippingThresholdMode,
    showMaskOverlay, activeMaskId, enableSoftProof, active2d, targetCanvas,
    resizeSurface,
  } = params;

  const needed = outW * outH * 4;
  let unclipped2dBuffer = params.unclipped2dBuffer;
  if (!unclipped2dBuffer || unclipped2dBuffer.length !== needed) {
    unclipped2dBuffer = new Uint8ClampedArray(needed);
  }
  let destImageData = params.destImageData;

  if (!active2d) {
    applyFullPipelineToRgba(
      sourceImageData.data, imageWidth, imageHeight, unclipped2dBuffer, outW, outH, edits,
      {
        showBefore, splitX: activeSplit, splitOrientation, applyCrop,
        showShadowClipping: false, showHighlightClipping: false,
        clippingThresholdMode: "off", showMaskOverlay: false, activeMaskId: null,
      }
    );
    return { unclipped2dBuffer, destImageData };
  }

  if (targetCanvas && (targetCanvas.width !== backingW || targetCanvas.height !== backingH)) {
    targetCanvas.width = backingW;
    targetCanvas.height = backingH;
  }
  if (!destImageData || destImageData.width !== outW || destImageData.height !== outH) {
    destImageData = active2d.createImageData(outW, outH);
  }

  applyFullPipelineToRgba(
    sourceImageData.data, imageWidth, imageHeight, destImageData.data, outW, outH, edits,
    {
      showBefore, splitX: activeSplit, splitOrientation, applyCrop,
      showShadowClipping, showHighlightClipping, clippingThresholdMode,
      showMaskOverlay, activeMaskId, unclippedDst: unclipped2dBuffer,
    }
  );

  if (enableSoftProof && clippingThresholdMode === "off") {
    applySoftProofOverlay2d(
      destImageData.data, unclipped2dBuffer, outW, outH, activeSplit,
      showShadowClipping, showHighlightClipping, splitOrientation
    );
  }

  if (highlightBlinkOverlay && !showBefore && clippingThresholdMode === "off") {
    const out = destImageData.data;
    const src = sourceImageData.data;
    const sameDims = imageWidth === outW && imageHeight === outH;
    const isIdentityGeometry =
      sameDims &&
      edits.rotation === 0 &&
      !edits.flipH &&
      !edits.flipV &&
      Math.abs(edits.straighten) < 0.01 &&
      Math.abs(edits.perspectiveVertical) < 0.01 &&
      Math.abs(edits.perspectiveHorizontal) < 0.01 &&
      (!applyCrop ||
        (edits.cropX === 0 &&
          edits.cropY === 0 &&
          edits.cropW === 1 &&
          edits.cropH === 1));

    if (isIdentityGeometry) {
      const pixelCount = outW * outH;
      for (let i = 0; i < pixelCount; i++) {
        const o = i * 4;
        const postMax = Math.max(out[o], out[o + 1], out[o + 2]);
        let blown = postMax >= 253;
        if (!blown) {
          const sMin = Math.min(src[o], src[o + 1], src[o + 2]);
          const sLuma = 0.2126 * src[o] + 0.7152 * src[o + 1] + 0.0722 * src[o + 2];
          blown = sMin >= 248 || sLuma >= 248;
        }
        if (blown) {
          out[o] = 13;
          out[o + 1] = 13;
          out[o + 2] = 18;
        }
      }
    } else {
      const hasSource = imageWidth > 0 && imageHeight > 0;
      const maxSx = imageWidth - 1;
      const maxSy = imageHeight - 1;
      for (let y = 0; y < outH; y++) {
        const vOut = (y + 0.5) / outH;
        const rowOff = y * outW;
        for (let x = 0; x < outW; x++) {
          const o = (rowOff + x) << 2;
          const postMax = Math.max(out[o], out[o + 1], out[o + 2]);
          let blown = postMax >= 253;
          if (!blown && hasSource) {
            const [srcU, srcV] = mapOutputUvToSourceUv(
              (x + 0.5) / outW,
              vOut,
              imageWidth,
              imageHeight,
              edits,
              applyCrop
            );
            const sx = Math.max(0, Math.min(maxSx, Math.floor(srcU * imageWidth)));
            const sy = Math.max(0, Math.min(maxSy, Math.floor(srcV * imageHeight)));
            const so = (sy * imageWidth + sx) << 2;
            const sMin = Math.min(src[so], src[so + 1], src[so + 2]);
            const sLuma = 0.2126 * src[so] + 0.7152 * src[so + 1] + 0.0722 * src[so + 2];
            blown = sMin >= 248 || sLuma >= 248;
          }
          if (blown) {
            out[o] = 13;
            out[o + 1] = 13;
            out[o + 2] = 18;
          }
        }
      }
    }
  }

  if (backingW !== outW || backingH !== outH) {
    const surface = ensureResizeSurface2d(resizeSurface, outW, outH);
    if (surface) {
      surface.ctx.putImageData(destImageData, 0, 0);
      active2d.imageSmoothingEnabled = true;
      active2d.drawImage(surface.canvas, 0, 0, backingW, backingH);
      return { unclipped2dBuffer, destImageData };
    }
  }
  active2d.putImageData(destImageData, 0, 0);
  return { unclipped2dBuffer, destImageData };
}

/**
 * Publishes the CPU 2D fallback frame to the live scope channel and computes
 * an adaptively strided histogram.
 */
export function computeHistogramFromCpuFallback(
  buf: Uint8ClampedArray | undefined | null,
  width: number,
  height: number
): HistogramData | null {
  if (!buf) return null;
  publishScopeReadbackFrame(buf, width, height);
  const totalPixels = width * height;
  const stride = totalPixels > 400_000 ? 4 : totalPixels > 120_000 ? 2 : 1;
  return computeHistogramFromRgba(buf, stride);
}

/**
 * Samples an 8-bit RGB triple at clamped normalized UV coordinates from a CPU
 * 2D fallback RGBA buffer.
 */
export function samplePixelFromCpuFallback(
  buf: Uint8ClampedArray | undefined | null,
  width: number,
  height: number,
  cu: number,
  cv: number
): [number, number, number] | null {
  if (!buf || width <= 0 || height <= 0 || buf.length < width * height * 4) {
    return null;
  }
  const i = (Math.round(cv * (height - 1)) * width + Math.round(cu * (width - 1))) << 2;
  return [buf[i], buf[i + 1], buf[i + 2]];
}
