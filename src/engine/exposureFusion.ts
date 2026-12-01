/**
 * Pure-TypeScript Mertens–Kautz–Van Reeth (2007) Multi-Scale Laplacian Pyramid
 * Exposure Fusion — 1:1 parity with `src-tauri/src/imaging/exposure_fusion.rs`.
 */

import { alignBracketFramesRgba } from "./bracketAlign";

export interface ExposureFusionOptions {
  contrastWeight?: number;
  saturationWeight?: number;
  wellExposednessWeight?: number;
  exposureSigma?: number;
  pyramidLevels?: number;
  alignFrames?: boolean;
  maxAlignShiftPx?: number;
}

interface Plane {
  w: number;
  h: number;
  data: Float32Array;
}

const KERNEL_5: readonly number[] = [1 / 16, 4 / 16, 6 / 16, 4 / 16, 1 / 16];
const METRIC_FLOOR = 1e-3;
const WEIGHT_EPS = 1e-12;
const MAX_PYRAMID_LEVELS = 8;
const INV_255 = 1 / 255;
const INV_3 = 1 / 3;

function sanitizeNonNeg(v: number | undefined, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? (v > 0 ? v : 0) : fallback;
}

function powWeight(val: number, power: number): number {
  if (power <= 0) return 1.0;
  return Math.abs(power - 1.0) < 1e-6 ? val : Math.pow(val, power);
}

function reflectIdx(i: number, len: number): number {
  if (len <= 1) return 0;
  let idx = i;
  const max = len - 1;
  while (idx < 0 || idx > max) {
    if (idx < 0) idx = -idx;
    if (idx > max) idx = 2 * max - idx;
  }
  return idx;
}

function resolvePyramidLevels(w: number, h: number, requested: number): number {
  const floorLog2 = Math.floor(Math.log2(Math.max(1, Math.min(w, h))));
  const target = requested <= 0 ? floorLog2 - 2 : Math.floor(requested);
  return Math.max(1, Math.min(MAX_PYRAMID_LEVELS, target));
}

function rgbaToRgbPlane(rgba: Uint8ClampedArray, w: number, h: number): Plane {
  const pxCount = w * h;
  const data = new Float32Array(pxCount * 3);
  for (let i = 0; i < pxCount; i++) {
    const s = i << 2;
    const d = i * 3;
    data[d] = rgba[s] * INV_255;
    data[d + 1] = rgba[s + 1] * INV_255;
    data[d + 2] = rgba[s + 2] * INV_255;
  }
  return { w, h, data };
}

function computeWeightMap(
  plane: Plane,
  wc: number,
  ws: number,
  we: number,
  inv2Sigma2: number
): Plane {
  const { w, h, data } = plane;
  const pxCount = w * h;
  const luma = new Float32Array(pxCount);
  for (let i = 0; i < pxCount; i++) {
    const p = i * 3;
    luma[i] = 0.2126 * data[p] + 0.7152 * data[p + 1] + 0.0722 * data[p + 2];
  }

  const weights = new Float32Array(pxCount);
  for (let y = 0; y < h; y++) {
    const ym = (y > 0 ? y - 1 : 0) * w;
    const y0 = y * w;
    const yp = (y + 1 < h ? y + 1 : h - 1) * w;
    for (let x = 0; x < w; x++) {
      const xm = x > 0 ? x - 1 : 0;
      const xp = x + 1 < w ? x + 1 : w - 1;
      const lap = Math.abs(
        luma[ym + x] + luma[yp + x] + luma[y0 + xm] + luma[y0 + xp] - 4.0 * luma[y0 + x]
      );

      const p = (y0 + x) * 3;
      const r = data[p];
      const g = data[p + 1];
      const b = data[p + 2];
      const mean = (r + g + b) * INV_3;
      const dr = r - mean;
      const dg = g - mean;
      const db = b - mean;
      const sat = Math.sqrt((dr * dr + dg * dg + db * db) * INV_3);

      const er = r - 0.5;
      const eg = g - 0.5;
      const eb = b - 0.5;
      const expW = Math.exp(-(er * er + eg * eg + eb * eb) * inv2Sigma2);

      weights[y0 + x] =
        powWeight(lap + METRIC_FLOOR, wc) *
          powWeight(sat + METRIC_FLOOR, ws) *
          powWeight(expW, we) +
        WEIGHT_EPS;
    }
  }
  return { w, h, data: weights };
}

function normalizeWeights(weights: Plane[]): void {
  const k = weights.length;
  const invK = 1 / k;
  const len = weights[0].data.length;
  const sums = new Float32Array(len);
  for (let m = 0; m < k; m++) {
    const wData = weights[m].data;
    for (let i = 0; i < len; i++) sums[i] += wData[i];
  }
  for (let m = 0; m < k; m++) {
    const wData = weights[m].data;
    for (let i = 0; i < len; i++) {
      const s = sums[i];
      wData[i] = s > 0 ? wData[i] / s : invK;
    }
  }
}

function pyrDown(src: Plane, channels: 1 | 3): Plane {
  const sw = src.w;
  const sh = src.h;
  const dw = (sw + 1) >> 1;
  const dh = (sh + 1) >> 1;
  const tmp = new Float32Array(dw * sh * channels);

  for (let y = 0; y < sh; y++) {
    const srcRow = y * sw;
    const tmpRow = y * dw;
    for (let x = 0; x < dw; x++) {
      const cx = x * 2;
      const dstOff = (tmpRow + x) * channels;
      for (let t = 0; t < 5; t++) {
        const k = KERNEL_5[t];
        const srcOff = (srcRow + reflectIdx(cx + t - 2, sw)) * channels;
        for (let c = 0; c < channels; c++) {
          tmp[dstOff + c] += k * src.data[srcOff + c];
        }
      }
    }
  }

  const dst = new Float32Array(dw * dh * channels);
  for (let y = 0; y < dh; y++) {
    const cy = y * 2;
    const r0 = reflectIdx(cy - 2, sh) * dw;
    const r1 = reflectIdx(cy - 1, sh) * dw;
    const r2 = reflectIdx(cy, sh) * dw;
    const r3 = reflectIdx(cy + 1, sh) * dw;
    const r4 = reflectIdx(cy + 2, sh) * dw;
    const dstRow = y * dw;
    for (let x = 0; x < dw; x++) {
      const i0 = (r0 + x) * channels;
      const i1 = (r1 + x) * channels;
      const i2 = (r2 + x) * channels;
      const i3 = (r3 + x) * channels;
      const i4 = (r4 + x) * channels;
      const d = (dstRow + x) * channels;
      for (let c = 0; c < channels; c++) {
        dst[d + c] =
          KERNEL_5[0] * tmp[i0 + c] +
          KERNEL_5[1] * tmp[i1 + c] +
          KERNEL_5[2] * tmp[i2 + c] +
          KERNEL_5[3] * tmp[i3 + c] +
          KERNEL_5[4] * tmp[i4 + c];
      }
    }
  }
  return { w: dw, h: dh, data: dst };
}

function pyrUpRgb(src: Plane, dstW: number, dstH: number): Plane {
  const sw = src.w;
  const sh = src.h;
  const tmp = new Float32Array(dstW * sh * 3);

  for (let y = 0; y < sh; y++) {
    const srcRow = y * sw;
    const tmpRow = y * dstW;
    for (let x = 0; x < dstW; x++) {
      const i = x >> 1;
      const d = (tmpRow + x) * 3;
      if ((x & 1) === 0) {
        const a = (srcRow + reflectIdx(i - 1, sw)) * 3;
        const b = (srcRow + reflectIdx(i, sw)) * 3;
        const c = (srcRow + reflectIdx(i + 1, sw)) * 3;
        for (let ch = 0; ch < 3; ch++) {
          tmp[d + ch] = 0.125 * src.data[a + ch] + 0.75 * src.data[b + ch] + 0.125 * src.data[c + ch];
        }
      } else {
        const a = (srcRow + reflectIdx(i, sw)) * 3;
        const b = (srcRow + reflectIdx(i + 1, sw)) * 3;
        for (let ch = 0; ch < 3; ch++) {
          tmp[d + ch] = 0.5 * (src.data[a + ch] + src.data[b + ch]);
        }
      }
    }
  }

  const dst = new Float32Array(dstW * dstH * 3);
  for (let y = 0; y < dstH; y++) {
    const j = y >> 1;
    const dstRow = y * dstW;
    if ((y & 1) === 0) {
      const r0 = reflectIdx(j - 1, sh) * dstW;
      const r1 = reflectIdx(j, sh) * dstW;
      const r2 = reflectIdx(j + 1, sh) * dstW;
      for (let x = 0; x < dstW; x++) {
        const a = (r0 + x) * 3;
        const b = (r1 + x) * 3;
        const c = (r2 + x) * 3;
        const d = (dstRow + x) * 3;
        for (let ch = 0; ch < 3; ch++) {
          dst[d + ch] = 0.125 * tmp[a + ch] + 0.75 * tmp[b + ch] + 0.125 * tmp[c + ch];
        }
      }
    } else {
      const r0 = reflectIdx(j, sh) * dstW;
      const r1 = reflectIdx(j + 1, sh) * dstW;
      for (let x = 0; x < dstW; x++) {
        const a = (r0 + x) * 3;
        const b = (r1 + x) * 3;
        const d = (dstRow + x) * 3;
        for (let ch = 0; ch < 3; ch++) {
          dst[d + ch] = 0.5 * (tmp[a + ch] + tmp[b + ch]);
        }
      }
    }
  }
  return { w: dstW, h: dstH, data: dst };
}

/**
 * Fuses 2 or more exposure-bracketed RGBA8 frames of matching dimensions into
 * an RGBA8 HDR composite (`A = 255`) using Mertens–Kautz–Van Reeth multi-scale
 * Laplacian pyramid exposure fusion.
 */
export function fuseExposureBracketRgba(
  frames: readonly Uint8ClampedArray[],
  width: number,
  height: number,
  options?: ExposureFusionOptions
): Uint8ClampedArray {
  if (!Array.isArray(frames) || frames.length < 2) {
    throw new Error(
      `Exposure fusion requires at least 2 frames, got ${Array.isArray(frames) ? frames.length : 0}`
    );
  }
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error(
      `Exposure fusion requires positive integer dimensions, got ${width}x${height}`
    );
  }

  const expectedLen = width * height * 4;
  for (let i = 0; i < frames.length; i++) {
    const frame = frames[i];
    if (!frame || frame.length !== expectedLen) {
      throw new Error(
        `Frame ${i} buffer length (${frame ? frame.length : 0}) does not match expected ${expectedLen} (${width}x${height}x4)`
      );
    }
  }

  const wc = sanitizeNonNeg(options?.contrastWeight, 1.0);
  const ws = sanitizeNonNeg(options?.saturationWeight, 1.0);
  const we = sanitizeNonNeg(options?.wellExposednessWeight, 1.0);
  const rawSigma = options?.exposureSigma;
  const sigma =
    typeof rawSigma === "number" && Number.isFinite(rawSigma) && rawSigma > 1e-4 ? rawSigma : 0.2;
  const inv2Sigma2 = 0.5 / (sigma * sigma);
  const requestedLevels =
    typeof options?.pyramidLevels === "number" &&
    Number.isFinite(options.pyramidLevels) &&
    options.pyramidLevels > 0
      ? Math.floor(options.pyramidLevels)
      : 0;

  const alignFrames = options?.alignFrames !== false;
  const rawMaxShift = options?.maxAlignShiftPx;
  const maxAlignShiftPx =
    typeof rawMaxShift === "number" && Number.isFinite(rawMaxShift)
      ? Math.floor(rawMaxShift)
      : 32;
  const workingFrames =
    alignFrames && width >= 32 && height >= 32
      ? alignBracketFramesRgba(frames, width, height, maxAlignShiftPx).aligned
      : frames;
  const planes = workingFrames.map((f) => rgbaToRgbPlane(f, width, height));
  const weights = planes.map((p) => computeWeightMap(p, wc, ws, we, inv2Sigma2));
  normalizeWeights(weights);

  const levels = resolvePyramidLevels(width, height, requestedLevels);
  const fusedPyr: Plane[] = [];
  let lw = width;
  let lh = height;
  for (let l = 0; l < levels; l++) {
    fusedPyr.push({ w: lw, h: lh, data: new Float32Array(lw * lh * 3) });
    lw = (lw + 1) >> 1;
    lh = (lh + 1) >> 1;
  }

  for (let m = 0; m < planes.length; m++) {
    let imgCur = planes[m];
    let wCur = weights[m];
    for (let l = 0; l < levels - 1; l++) {
      const imgNext = pyrDown(imgCur, 3);
      const wNext = pyrDown(wCur, 1);
      const imgUp = pyrUpRgb(imgNext, imgCur.w, imgCur.h);
      const bandData = fusedPyr[l].data;
      for (let i = 0; i < wCur.data.length; i++) {
        const wv = wCur.data[i];
        const p = i * 3;
        bandData[p] += wv * (imgCur.data[p] - imgUp.data[p]);
        bandData[p + 1] += wv * (imgCur.data[p + 1] - imgUp.data[p + 1]);
        bandData[p + 2] += wv * (imgCur.data[p + 2] - imgUp.data[p + 2]);
      }
      imgCur = imgNext;
      wCur = wNext;
    }
    const baseData = fusedPyr[levels - 1].data;
    for (let i = 0; i < wCur.data.length; i++) {
      const wv = wCur.data[i];
      const p = i * 3;
      baseData[p] += wv * imgCur.data[p];
      baseData[p + 1] += wv * imgCur.data[p + 1];
      baseData[p + 2] += wv * imgCur.data[p + 2];
    }
  }

  let cur = fusedPyr[levels - 1];
  for (let l = levels - 2; l >= 0; l--) {
    const band = fusedPyr[l];
    const up = pyrUpRgb(cur, band.w, band.h);
    for (let i = 0; i < up.data.length; i++) up.data[i] += band.data[i];
    cur = up;
  }

  const pxCount = width * height;
  const out = new Uint8ClampedArray(pxCount * 4);
  for (let i = 0; i < pxCount; i++) {
    const s = i * 3;
    const d = i << 2;
    const r = cur.data[s];
    const g = cur.data[s + 1];
    const b = cur.data[s + 2];
    out[d] = Math.round((r < 0 ? 0 : r > 1 ? 1 : r) * 255);
    out[d + 1] = Math.round((g < 0 ? 0 : g > 1 ? 1 : g) * 255);
    out[d + 2] = Math.round((b < 0 ? 0 : b > 1 ? 1 : b) * 255);
    out[d + 3] = 255;
  }
  return out;
}
