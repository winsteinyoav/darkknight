/**
 * Pure-TS Ward (2003) Median Threshold Bitmap (MTB) exposure-invariant bracket alignment.
 * 1:1 parity with `src-tauri/src/imaging/bracket_align.rs` (zero DOM/React dependencies).
 */

export const DEFAULT_MTB_TOLERANCE = 4;
const DEFAULT_MAX_SHIFT_PX = 32;
const MIN_PYRAMID_DIM = 12;
const TIE_EPS = 1e-12;

export interface MtbShift {
  dx: number;
  dy: number;
}

export interface MtbResult {
  mtb: Uint8Array;
  excl: Uint8Array;
  median: number;
}

interface MtbLevel {
  w: number;
  h: number;
  mtb: Uint8Array;
  excl: Uint8Array;
}

interface LumaLevel {
  w: number;
  h: number;
  data: Uint8Array;
}

function rgbaToLumaU8(rgba: Uint8ClampedArray, pixelCount: number): Uint8Array {
  const luma = new Uint8Array(pixelCount);
  for (let i = 0; i < pixelCount; i++) {
    const s = i << 2;
    luma[i] = (54 * rgba[s] + 183 * rgba[s + 1] + 19 * rgba[s + 2]) >> 8;
  }
  return luma;
}

function histogramMedian(luma: Uint8Array): number {
  const len = luma.length;
  if (len === 0) return 0;
  const hist = new Uint32Array(256);
  for (let i = 0; i < len; i++) hist[luma[i]] += 1;
  const lowTarget = Math.floor((len - 1) / 2);
  const highTarget = Math.floor(len / 2);
  let acc = 0, low = 0, high = 0, foundLow = false;
  for (let bin = 0; bin < 256; bin++) {
    acc += hist[bin];
    if (!foundLow && acc > lowTarget) { low = bin; foundLow = true; }
    if (acc > highTarget) { high = bin; break; }
  }
  return (low + high) >> 1;
}

export function computeMtbAndExclusion(
  luma: Uint8Array,
  tolerance: number = DEFAULT_MTB_TOLERANCE
): MtbResult {
  const tol = Number.isFinite(tolerance) ? Math.max(0, Math.floor(tolerance)) : DEFAULT_MTB_TOLERANCE;
  const median = histogramMedian(luma);
  const len = luma.length;
  const mtb = new Uint8Array(len);
  const excl = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    const y = luma[i];
    mtb[i] = y > median ? 1 : 0;
    excl[i] = Math.abs(y - median) > tol ? 1 : 0;
  }
  return { mtb, excl, median };
}

function downsampleLuma2x(src: Uint8Array, w: number, h: number): LumaLevel {
  const dw = w >> 1, dh = h >> 1;
  const data = new Uint8Array(dw * dh);
  for (let y = 0; y < dh; y++) {
    const r0 = (2 * y) * w, r1 = (2 * y + 1) * w, outRow = y * dw;
    for (let x = 0; x < dw; x++) {
      const x0 = 2 * x;
      data[outRow + x] = (src[r0 + x0] + src[r0 + x0 + 1] + src[r1 + x0] + src[r1 + x0 + 1] + 2) >> 2;
    }
  }
  return { w: dw, h: dh, data };
}

function buildCoarsePyramid(base: Uint8Array, w: number, h: number, maxBits: number): LumaLevel[] {
  const levels: LumaLevel[] = [];
  for (let i = 0; i < maxBits; i++) {
    const prev = levels.length > 0 ? levels[levels.length - 1] : null;
    const pw = prev ? prev.w : w, ph = prev ? prev.h : h, src = prev ? prev.data : base;
    if ((pw >> 1) < MIN_PYRAMID_DIM || (ph >> 1) < MIN_PYRAMID_DIM) break;
    levels.push(downsampleLuma2x(src, pw, ph));
  }
  return levels;
}

function computeMaxBits(maxShiftPx: number): number {
  if (maxShiftPx <= 1) return 0;
  for (let b = 1; b <= 10; b++) {
    if ((1 << b) >= maxShiftPx) return b;
  }
  return 10;
}

function mtbShiftError(ref: MtbLevel, tgt: MtbLevel, dx: number, dy: number): number | null {
  const { w, h } = ref;
  const xStart = dx > 0 ? dx : 0, xEnd = Math.max(0, Math.min(w, w + dx));
  const yStart = dy > 0 ? dy : 0, yEnd = Math.max(0, Math.min(h, h + dy));
  if (xStart >= xEnd || yStart >= yEnd) return null;
  const span = xEnd - xStart, tgtXStart = xStart - dx;
  const { mtb: rm, excl: re } = ref, { mtb: tm, excl: te } = tgt;
  let diffCount = 0, validCount = 0;
  for (let y = yStart; y < yEnd; y++) {
    const r0 = y * w + xStart, t0 = (y - dy) * w + tgtXStart;
    for (let k = 0; k < span; k++) {
      const mask = re[r0 + k] & te[t0 + k];
      validCount += mask;
      diffCount += (rm[r0 + k] ^ tm[t0 + k]) & mask;
    }
  }
  return validCount > 0 ? diffCount / validCount : null;
}

function estimateMtbShiftLuma(
  refLuma: Uint8Array,
  tgtLuma: Uint8Array,
  width: number,
  height: number,
  maxShiftPx: number
): MtbShift {
  const maxShift = Number.isFinite(maxShiftPx) ? Math.floor(maxShiftPx) : DEFAULT_MAX_SHIFT_PX;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 8 || height < 8 || maxShift <= 0) {
    return { dx: 0, dy: 0 };
  }
  const expected = width * height;
  if (refLuma.length !== expected || tgtLuma.length !== expected) return { dx: 0, dy: 0 };
  const effectiveMax = Math.min(maxShift, Math.floor(Math.min(width, height) / 3));
  if (effectiveMax <= 0) return { dx: 0, dy: 0 };

  const maxBits = computeMaxBits(effectiveMax);
  const refCoarse = buildCoarsePyramid(refLuma, width, height, maxBits);
  const tgtCoarse = buildCoarsePyramid(tgtLuma, width, height, maxBits);
  const coarsest = refCoarse.length;
  let shiftX = 0, shiftY = 0;

  for (let level = coarsest; level >= 0; level--) {
    const lw = level === 0 ? width : refCoarse[level - 1].w;
    const lh = level === 0 ? height : refCoarse[level - 1].h;
    const refMtb = computeMtbAndExclusion(level === 0 ? refLuma : refCoarse[level - 1].data, DEFAULT_MTB_TOLERANCE);
    const tgtMtb = computeMtbAndExclusion(level === 0 ? tgtLuma : tgtCoarse[level - 1].data, DEFAULT_MTB_TOLERANCE);
    const refLvl: MtbLevel = { w: lw, h: lh, mtb: refMtb.mtb, excl: refMtb.excl };
    const tgtLvl: MtbLevel = { w: lw, h: lh, mtb: tgtMtb.mtb, excl: tgtMtb.excl };

    const isCoarsest = level === coarsest;
    const maxR = Math.max(1, Math.floor(Math.min(lw, lh) / 3));
    const coarseR = Math.max(1, Math.min(maxR, Math.floor(effectiveMax / (1 << coarsest))));
    const baseX = isCoarsest ? 0 : shiftX * 2;
    const baseY = isCoarsest ? 0 : shiftY * 2;
    const radius = isCoarsest ? coarseR : 1;
    const levelMax = isCoarsest ? coarseR : (effectiveMax + (1 << level) - 1) >> level;

    let bestDx = Math.max(-levelMax, Math.min(levelMax, baseX));
    let bestDy = Math.max(-levelMax, Math.min(levelMax, baseY));
    let bestErr = Number.POSITIVE_INFINITY, bestDist2 = Number.MAX_SAFE_INTEGER;

    for (let oy = -radius; oy <= radius; oy++) {
      const candDy = baseY + oy;
      if (Math.abs(candDy) > levelMax) continue;
      for (let ox = -radius; ox <= radius; ox++) {
        const candDx = baseX + ox;
        if (Math.abs(candDx) > levelMax) continue;
        const err = mtbShiftError(refLvl, tgtLvl, candDx, candDy);
        if (err !== null) {
          const dist2 = candDx * candDx + candDy * candDy;
          if (err + TIE_EPS < bestErr || (Math.abs(err - bestErr) <= TIE_EPS && dist2 < bestDist2)) {
            bestErr = err; bestDx = candDx; bestDy = candDy; bestDist2 = dist2;
          }
        }
      }
    }

    if (level === 0 && (bestDx !== 0 || bestDy !== 0)) {
      const zeroErr = mtbShiftError(refLvl, tgtLvl, 0, 0);
      if (zeroErr !== null && zeroErr <= bestErr + TIE_EPS) return { dx: 0, dy: 0 };
    }
    shiftX = bestDx;
    shiftY = bestDy;
  }

  return { dx: shiftX || 0, dy: shiftY || 0 };
}

export function estimateMtbShiftRgba(
  reference: Uint8ClampedArray,
  target: Uint8ClampedArray,
  width: number,
  height: number,
  maxShiftPx: number = DEFAULT_MAX_SHIFT_PX
): MtbShift {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 8 || height < 8) {
    return { dx: 0, dy: 0 };
  }
  const pixelCount = width * height;
  const expected = pixelCount * 4;
  if (reference.length !== expected || target.length !== expected) return { dx: 0, dy: 0 };
  return estimateMtbShiftLuma(
    rgbaToLumaU8(reference, pixelCount),
    rgbaToLumaU8(target, pixelCount),
    width,
    height,
    maxShiftPx
  );
}

export function shiftRgbaClamped(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  dx: number,
  dy: number
): Uint8ClampedArray {
  const sdx = Number.isFinite(dx) ? Math.trunc(dx) : 0;
  const sdy = Number.isFinite(dy) ? Math.trunc(dy) : 0;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0 || (sdx === 0 && sdy === 0)) {
    return new Uint8ClampedArray(rgba);
  }
  const expected = width * height * 4;
  if (rgba.length !== expected) return new Uint8ClampedArray(rgba);
  const out = new Uint8ClampedArray(expected);
  const maxX = width - 1, maxY = height - 1;
  for (let y = 0; y < height; y++) {
    const sy = Math.max(0, Math.min(maxY, y - sdy));
    const srcRow = sy * width, dstRow = y * width;
    for (let x = 0; x < width; x++) {
      const sx = Math.max(0, Math.min(maxX, x - sdx));
      const s = (srcRow + sx) << 2, d = (dstRow + x) << 2;
      out[d] = rgba[s]; out[d + 1] = rgba[s + 1]; out[d + 2] = rgba[s + 2]; out[d + 3] = rgba[s + 3];
    }
  }
  return out;
}

export function alignBracketFramesRgba(
  frames: readonly Uint8ClampedArray[],
  width: number,
  height: number,
  maxShiftPx: number = DEFAULT_MAX_SHIFT_PX
): { aligned: Uint8ClampedArray[]; shifts: MtbShift[] } {
  const maxShift = Number.isFinite(maxShiftPx) ? Math.floor(maxShiftPx) : DEFAULT_MAX_SHIFT_PX;
  const expected = Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0 ? width * height * 4 : 0;
  if (frames.length <= 1 || expected === 0 || maxShift <= 0 || frames.some((f) => !f || f.length !== expected)) {
    return { aligned: frames.map((f) => new Uint8ClampedArray(f)), shifts: frames.map(() => ({ dx: 0, dy: 0 })) };
  }
  const pixelCount = width * height;
  const lumas = frames.map((f) => rgbaToLumaU8(f, pixelCount));
  const medians = lumas.map((l) => histogramMedian(l));
  const refIdx = frames.length === 2
    ? (Math.abs(medians[1] - 128) < Math.abs(medians[0] - 128) ? 1 : 0)
    : frames.map((_, i) => i).sort((a, b) => medians[a] - medians[b] || a - b)[Math.floor(frames.length / 2)];
  const refLuma = lumas[refIdx];
  const aligned: Uint8ClampedArray[] = new Array(frames.length);
  const shifts: MtbShift[] = new Array(frames.length);
  for (let i = 0; i < frames.length; i++) {
    if (i === refIdx) {
      aligned[i] = new Uint8ClampedArray(frames[i]);
      shifts[i] = { dx: 0, dy: 0 };
    } else {
      const shift = estimateMtbShiftLuma(refLuma, lumas[i], width, height, maxShift);
      aligned[i] = shiftRgbaClamped(frames[i], width, height, shift.dx, shift.dy);
      shifts[i] = shift;
    }
  }
  return { aligned, shifts };
}
