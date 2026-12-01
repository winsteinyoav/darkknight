/**
 * Deepening Sprint D12 (ARCH-052) — Smart Post-Resize Output Sharpening
 *
 * Halo-Clamped Rec.709 Luminance Unsharp Mask matching Rust `export.rs` verbatim:
 *  - Gains: screen (0.45/0.75/1.10), glossy (0.65/1.05/1.45), matte (0.80/1.25/1.70)
 *  - 3x3 Gaussian [1,2,1;2,4,2;1,2,1]/16: 1 pass (screen/glossy), 2 passes (matte)
 *  - Halo clamp: sharpY = clamp(Y + (Y - blurY) * gain, minY - 0.008, maxY + 0.008)
 */

import type {
  OutputSharpenAmount,
  OutputSharpenTarget,
  OutputSharpeningOptions,
} from "../types/ipc";

const HALO_LIMIT = 0.008;

const SHARPEN_GAINS: Record<
  OutputSharpenTarget,
  Record<OutputSharpenAmount, number>
> = {
  screen: { low: 0.45, standard: 0.75, high: 1.1 },
  glossy: { low: 0.65, standard: 1.05, high: 1.45 },
  matte: { low: 0.8, standard: 1.25, high: 1.7 },
};

export interface OutputSharpenParams {
  gain: number;
  blurPasses: 1 | 2;
}

export function resolveOutputSharpenParams(
  options: OutputSharpeningOptions
): OutputSharpenParams {
  const target: OutputSharpenTarget =
    options.target === "matte" || options.target === "glossy"
      ? options.target
      : "screen";
  const amount: OutputSharpenAmount =
    options.amount === "low" || options.amount === "high"
      ? options.amount
      : "standard";
  return {
    gain: SHARPEN_GAINS[target][amount],
    blurPasses: target === "matte" ? 2 : 1,
  };
}

function gaussianBlur3x3Pass(
  src: Float32Array,
  dst: Float32Array,
  w: number,
  h: number
): void {
  const maxX = w - 1;
  const maxY = h - 1;
  for (let y = 0; y < h; y++) {
    const ym1 = y > 0 ? (y - 1) * w : 0;
    const y0 = y * w;
    const yp1 = y < maxY ? (y + 1) * w : maxY * w;
    for (let x = 0; x < w; x++) {
      const xm1 = x > 0 ? x - 1 : 0;
      const xp1 = x < maxX ? x + 1 : maxX;
      dst[y0 + x] =
        (src[ym1 + xm1] + src[ym1 + x] * 2 + src[ym1 + xp1] +
          src[y0 + xm1] * 2 + src[y0 + x] * 4 + src[y0 + xp1] * 2 +
          src[yp1 + xm1] + src[yp1 + x] * 2 + src[yp1 + xp1]) * 0.0625;
    }
  }
}

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

/**
 * Applies halo-clamped Rec.709 luminance post-resize output sharpening to RGBA8
 * without mutating the source buffer. Returns an unmodified copy if disabled or < 3x3.
 */
export function applyOutputSharpeningRgba(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  options?: OutputSharpeningOptions | null
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(rgba);
  const w = Math.floor(width);
  const h = Math.floor(height);
  if (!options?.enabled || w < 3 || h < 3 || rgba.length < w * h * 4) {
    return out;
  }

  const { gain, blurPasses } = resolveOutputSharpenParams(options);
  const count = w * h;
  const luma = new Float32Array(count);
  const inv255 = 1.0 / 255.0;

  for (let i = 0; i < count; i++) {
    const p = i << 2;
    luma[i] = (0.2126 * rgba[p] + 0.7152 * rgba[p + 1] + 0.0722 * rgba[p + 2]) * inv255;
  }

  let blurBuf = new Float32Array(count);
  gaussianBlur3x3Pass(luma, blurBuf, w, h);
  if (blurPasses === 2) {
    const blurBuf2 = new Float32Array(count);
    gaussianBlur3x3Pass(blurBuf, blurBuf2, w, h);
    blurBuf = blurBuf2;
  }

  const maxX = w - 1;
  const maxY = h - 1;
  for (let y = 0; y < h; y++) {
    const ym1 = y > 0 ? (y - 1) * w : 0;
    const y0 = y * w;
    const yp1 = y < maxY ? (y + 1) * w : maxY * w;
    for (let x = 0; x < w; x++) {
      const xm1 = x > 0 ? x - 1 : 0;
      const xp1 = x < maxX ? x + 1 : maxX;
      const idx = y0 + x;
      const n0 = luma[ym1 + xm1], n1 = luma[ym1 + x], n2 = luma[ym1 + xp1];
      const n3 = luma[y0 + xm1],  n4 = luma[idx],     n5 = luma[y0 + xp1];
      const n6 = luma[yp1 + xm1], n7 = luma[yp1 + x], n8 = luma[yp1 + xp1];

      const minY = Math.min(n0, n1, n2, n3, n4, n5, n6, n7, n8);
      const maxYVal = Math.max(n0, n1, n2, n3, n4, n5, n6, n7, n8);
      const rawSharp = n4 + (n4 - blurBuf[idx]) * gain;
      const sharpY = Math.min(maxYVal + HALO_LIMIT, Math.max(minY - HALO_LIMIT, rawSharp));
      const delta = sharpY - n4;

      const p = idx << 2;
      out[p] = Math.round(clamp01(rgba[p] * inv255 + delta) * 255);
      out[p + 1] = Math.round(clamp01(rgba[p + 1] * inv255 + delta) * 255);
      out[p + 2] = Math.round(clamp01(rgba[p + 2] * inv255 + delta) * 255);
    }
  }
  return out;
}
