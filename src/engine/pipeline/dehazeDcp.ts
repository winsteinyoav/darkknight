import { acquireFloat32Scratch } from "../scratchBufferPool";
import { clamp01 } from "./luts";

const ATMOSPHERIC_LIGHT = 0.96;
const INV_ATMOSPHERIC_LIGHT = 1.0 / ATMOSPHERIC_LIGHT;
const DCP_OMEGA = 0.78;
const DCP_MIN_TRANSMISSION = 0.22;
const MIST_VEIL = 0.94;
const INV_9 = 1.0 / 9.0;

/** Resolution-normalized Spatial DCP radius: `clamp(round(0.004 * max(w, h)), 2, 10)`. */
export function getDcpDehazeRadius(width: number, height: number): number {
  const raw = Math.round(0.004 * Math.max(width, height));
  return raw < 2 ? 2 : raw > 10 ? 10 : raw;
}

/** Exact Koschmieder Atmospheric Scattering Recovery (`dh > 0`) & Mist (`dh < 0`) for `v2+`. */
export function applyDcpDehazePixel(
  r: number, g: number, b: number, jDark: number, dehaze: number
): [number, number, number] {
  const cr = clamp01(r), cg = clamp01(g), cb = clamp01(b);
  if (Math.abs(dehaze) <= 1e-4) return [cr, cg, cb];
  const dh = dehaze / 100.0;
  const jd = clamp01(jDark);
  if (dh > 0) {
    const rawT = 1.0 - DCP_OMEGA * dh * (jd / ATMOSPHERIC_LIGHT);
    const invT = 1.0 / (rawT < DCP_MIN_TRANSMISSION ? DCP_MIN_TRANSMISSION : rawT > 1.0 ? 1.0 : rawT);
    const recR = clamp01((cr - ATMOSPHERIC_LIGHT) * invT + ATMOSPHERIC_LIGHT);
    const recG = clamp01((cg - ATMOSPHERIC_LIGHT) * invT + ATMOSPHERIC_LIGHT);
    const recB = clamp01((cb - ATMOSPHERIC_LIGHT) * invT + ATMOSPHERIC_LIGHT);
    const lum = 0.2126 * recR + 0.7152 * recG + 0.0722 * recB;
    const satScale = 1.0 + dh * 0.16;
    return [
      clamp01(lum + (recR - lum) * satScale),
      clamp01(lum + (recG - lum) * satScale),
      clamp01(lum + (recB - lum) * satScale),
    ];
  }
  const rawMist = -dh * 0.65 * (0.45 + 0.55 * (1.0 - jd));
  const mistAmt = rawMist < 0.0 ? 0.0 : rawMist > 0.72 ? 0.72 : rawMist;
  return [
    clamp01(cr + (MIST_VEIL - cr) * mistAmt),
    clamp01(cg + (MIST_VEIL - cg) * mistAmt),
    clamp01(cb + (MIST_VEIL - cb) * mistAmt),
  ];
}

/**
 * Spatial Pass 2a — Separable 9-Tap Soft Dark Channel Prior (DCP) Atmospheric Dehaze (`ARCH-050`).
 * Exact Cartesian decomposition of `{-rad, 0, +rad} x {-rad, 0, +rad}` over a pooled 1-channel
 * dark-channel scratch plane (6 scalar loads/px vs 27 RGB loads/px, 0 steady-state GC).
 */
export function runDcpDehazeStage(
  srcRgb: Float32Array,
  dstRgb: Float32Array | null,
  dstRgba: Uint8ClampedArray | null,
  unclippedDst: Uint8ClampedArray | null,
  outW: number,
  outH: number,
  startX: number,
  dehaze: number,
  showShadowClipping: boolean,
  showHighlightClipping: boolean,
  precomputedMinRgb: Float32Array | null = null
): void {
  const rad = getDcpDehazeRadius(outW, outH);
  const maxX = outW - 1, maxY = outH - 1;
  const dh = dehaze / 100.0, isPositive = dh > 0, satScale = 1.0 + dh * 0.16;
  const omegaDhInvA = DCP_OMEGA * dh * INV_ATMOSPHERIC_LIGHT;
  const negDh65 = -dh * 0.65;
  const directPack = dstRgba !== null;
  const checkClip = showShadowClipping || showHighlightClipping;
  const hiClip = 254.0 / 255.0, shClip = 1.0 / 255.0;

  // Step 1+2 fused: (2*rad + 1)-row ring buffer (~72 KB in L2 cache vs 8 MB full-frame!)
  const ringSlots = rad * 2 + 1;
  const rowMin = precomputedMinRgb === null ? acquireFloat32Scratch("dcp_row_min", outW) : null;
  const ringHMin = acquireFloat32Scratch("dcp_ring_hmin", ringSlots * outW);
  const ringHSum = acquireFloat32Scratch("dcp_ring_hsum", ringSlots * outW);
  const leftStop = Math.min(outW, startX + rad);
  const rightStart = Math.max(leftStop, outW - rad);

  const computeHorizRow = (srcY: number): void => {
    const srcRowOff = srcY * outW;
    const dstOff = (srcY % ringSlots) * outW;
    if (precomputedMinRgb !== null) {
      const edgeL = precomputedMinRgb[srcRowOff + startX];
      for (let x = startX; x < leftStop; x++) {
        const p = dstOff + x, b = precomputedMinRgb[srcRowOff + x];
        const c = precomputedMinRgb[srcRowOff + (x + rad < maxX ? x + rad : maxX)];
        ringHMin[p] = edgeL < b ? (edgeL < c ? edgeL : c) : b < c ? b : c;
        ringHSum[p] = edgeL + b + c;
      }
      for (let x = leftStop; x < rightStart; x++) {
        const p = dstOff + x, m = srcRowOff + x;
        const a = precomputedMinRgb[m - rad], b = precomputedMinRgb[m], c = precomputedMinRgb[m + rad];
        ringHMin[p] = a < b ? (a < c ? a : c) : b < c ? b : c;
        ringHSum[p] = a + b + c;
      }
      const edgeR = precomputedMinRgb[srcRowOff + maxX];
      for (let x = rightStart; x < outW; x++) {
        const p = dstOff + x;
        const a = precomputedMinRgb[srcRowOff + (x - rad >= startX ? x - rad : startX)];
        const b = precomputedMinRgb[srcRowOff + x];
        ringHMin[p] = a < b ? (a < edgeR ? a : edgeR) : b < edgeR ? b : edgeR;
        ringHSum[p] = a + b + edgeR;
      }
      return;
    }
    const rm = rowMin!;
    for (let x = startX, c3 = (srcRowOff + startX) * 3; x < outW; x++, c3 += 3) {
      const r = srcRgb[c3], g = srcRgb[c3 + 1], b = srcRgb[c3 + 2];
      rm[x] = r < g ? (r < b ? r : b) : g < b ? g : b;
    }
    const edgeL = rm[startX];
    for (let x = startX; x < leftStop; x++) {
      const p = dstOff + x, b = rm[x];
      const c = rm[x + rad < maxX ? x + rad : maxX];
      ringHMin[p] = edgeL < b ? (edgeL < c ? edgeL : c) : b < c ? b : c;
      ringHSum[p] = edgeL + b + c;
    }
    for (let x = leftStop; x < rightStart; x++) {
      const p = dstOff + x;
      const a = rm[x - rad], b = rm[x], c = rm[x + rad];
      ringHMin[p] = a < b ? (a < c ? a : c) : b < c ? b : c;
      ringHSum[p] = a + b + c;
    }
    const edgeR = rm[maxX];
    for (let x = rightStart; x < outW; x++) {
      const p = dstOff + x;
      const a = rm[x - rad >= startX ? x - rad : startX];
      const b = rm[x];
      ringHMin[p] = a < b ? (a < edgeR ? a : edgeR) : b < edgeR ? b : edgeR;
      ringHSum[p] = a + b + edgeR;
    }
  };

  // Pre-fill initial rows [0 .. min(maxY, rad)]
  const initEnd = rad < maxY ? rad : maxY;
  for (let sy = 0; sy <= initEnd; sy++) {
    computeHorizRow(sy);
  }
  let lastComputedY = initEnd;

  const fastDirectPack = directPack && !checkClip && !unclippedDst;
  for (let y = 0; y < outH; y++) {
    const needY = y + rad < maxY ? y + rad : maxY;
    if (needY > lastComputedY) {
      computeHorizRow(needY);
      lastComputedY = needY;
    }
    const rowOff = y * outW;
    const upOff = ((y > rad ? y - rad : 0) % ringSlots) * outW;
    const curOff = (y % ringSlots) * outW;
    const dnOff = (needY % ringSlots) * outW;

    for (let x = 0; x < startX; x++) {
      const pxIdx = rowOff + x, c3 = pxIdx * 3;
      if (directPack) {
        const d4 = pxIdx << 2;
        const r8 = (srcRgb[c3] * 255 + 0.5) | 0, g8 = (srcRgb[c3 + 1] * 255 + 0.5) | 0, b8 = (srcRgb[c3 + 2] * 255 + 0.5) | 0;
        dstRgba[d4] = r8; dstRgba[d4 + 1] = g8; dstRgba[d4 + 2] = b8;
        if (unclippedDst) { unclippedDst[d4] = r8; unclippedDst[d4 + 1] = g8; unclippedDst[d4 + 2] = b8; }
      } else if (dstRgb && dstRgb !== srcRgb) {
        dstRgb[c3] = srcRgb[c3]; dstRgb[c3 + 1] = srcRgb[c3 + 1]; dstRgb[c3 + 2] = srcRgb[c3 + 2];
      }
    }

    if (fastDirectPack && isPositive) {
      for (let x = startX; x < outW; x++) {
        const pxIdx = rowOff + x, c3 = pxIdx * 3, d4 = pxIdx << 2;
        const uIdx = upOff + x, mIdx = curOff + x, dIdx = dnOff + x;
        const mU = ringHMin[uIdx], mC = ringHMin[mIdx], mD = ringHMin[dIdx];
        const minM = mU < mC ? (mU < mD ? mU : mD) : mC < mD ? mC : mD;
        const jDark = minM + ((ringHSum[uIdx] + ringHSum[mIdx] + ringHSum[dIdx]) * INV_9 - minM) * 0.35;
        const rawT = 1.0 - omegaDhInvA * jDark;
        const invT = 1.0 / (rawT < DCP_MIN_TRANSMISSION ? DCP_MIN_TRANSMISSION : rawT > 1.0 ? 1.0 : rawT);
        let rr = (srcRgb[c3] - ATMOSPHERIC_LIGHT) * invT + ATMOSPHERIC_LIGHT;
        let rg = (srcRgb[c3 + 1] - ATMOSPHERIC_LIGHT) * invT + ATMOSPHERIC_LIGHT;
        let rb = (srcRgb[c3 + 2] - ATMOSPHERIC_LIGHT) * invT + ATMOSPHERIC_LIGHT;
        if (rr > 1) rr = 1; else if (rr < 0) rr = 0;
        if (rg > 1) rg = 1; else if (rg < 0) rg = 0;
        if (rb > 1) rb = 1; else if (rb < 0) rb = 0;
        const lum = 0.2126 * rr + 0.7152 * rg + 0.0722 * rb;
        let r = lum + (rr - lum) * satScale;
        let g = lum + (rg - lum) * satScale;
        let b = lum + (rb - lum) * satScale;
        if (r > 1) r = 1; else if (r < 0) r = 0;
        if (g > 1) g = 1; else if (g < 0) g = 0;
        if (b > 1) b = 1; else if (b < 0) b = 0;
        dstRgba![d4] = (r * 255 + 0.5) | 0;
        dstRgba![d4 + 1] = (g * 255 + 0.5) | 0;
        dstRgba![d4 + 2] = (b * 255 + 0.5) | 0;
      }
      continue;
    }

    for (let x = startX; x < outW; x++) {
      const pxIdx = rowOff + x, c3 = pxIdx * 3;
      const uIdx = upOff + x, mIdx = curOff + x, dIdx = dnOff + x;
      const mU = ringHMin[uIdx], mC = ringHMin[mIdx], mD = ringHMin[dIdx];
      const minM = mU < mC ? (mU < mD ? mU : mD) : mC < mD ? mC : mD;
      const meanM = (ringHSum[uIdx] + ringHSum[mIdx] + ringHSum[dIdx]) * INV_9;
      const jDark = minM + (meanM - minM) * 0.35;

      let r = srcRgb[c3], g = srcRgb[c3 + 1], b = srcRgb[c3 + 2];
      if (isPositive) {
        const rawT = 1.0 - omegaDhInvA * jDark;
        const invT = 1.0 / (rawT < DCP_MIN_TRANSMISSION ? DCP_MIN_TRANSMISSION : rawT > 1.0 ? 1.0 : rawT);
        let rr = (r - ATMOSPHERIC_LIGHT) * invT + ATMOSPHERIC_LIGHT;
        let rg = (g - ATMOSPHERIC_LIGHT) * invT + ATMOSPHERIC_LIGHT;
        let rb = (b - ATMOSPHERIC_LIGHT) * invT + ATMOSPHERIC_LIGHT;
        if (rr > 1) rr = 1; else if (rr < 0) rr = 0;
        if (rg > 1) rg = 1; else if (rg < 0) rg = 0;
        if (rb > 1) rb = 1; else if (rb < 0) rb = 0;
        const lum = 0.2126 * rr + 0.7152 * rg + 0.0722 * rb;
        r = lum + (rr - lum) * satScale;
        g = lum + (rg - lum) * satScale;
        b = lum + (rb - lum) * satScale;
      } else {
        const rawMist = negDh65 * (0.45 + 0.55 * (1.0 - jDark));
        const mistAmt = rawMist < 0.0 ? 0.0 : rawMist > 0.72 ? 0.72 : rawMist;
        r += (MIST_VEIL - r) * mistAmt; g += (MIST_VEIL - g) * mistAmt; b += (MIST_VEIL - b) * mistAmt;
      }

      if (r > 1) r = 1; else if (r < 0) r = 0;
      if (g > 1) g = 1; else if (g < 0) g = 0;
      if (b > 1) b = 1; else if (b < 0) b = 0;

      if (directPack) {
        const d4 = pxIdx << 2;
        const r8 = (r * 255 + 0.5) | 0, g8 = (g * 255 + 0.5) | 0, b8 = (b * 255 + 0.5) | 0;
        if (unclippedDst) { unclippedDst[d4] = r8; unclippedDst[d4 + 1] = g8; unclippedDst[d4 + 2] = b8; }
        if (checkClip && showHighlightClipping && (r >= hiClip || g >= hiClip || b >= hiClip)) {
          dstRgba[d4] = 255; dstRgba[d4 + 1] = 36; dstRgba[d4 + 2] = 36;
        } else if (checkClip && showShadowClipping && (r <= shClip || g <= shClip || b <= shClip)) {
          dstRgba[d4] = 36; dstRgba[d4 + 1] = 110; dstRgba[d4 + 2] = 255;
        } else {
          dstRgba[d4] = r8; dstRgba[d4 + 1] = g8; dstRgba[d4 + 2] = b8;
        }
      } else {
        dstRgb![c3] = r; dstRgb![c3 + 1] = g; dstRgb![c3 + 2] = b;
      }
    }
  }
}
