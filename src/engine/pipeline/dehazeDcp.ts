import { clamp01 } from "./luts";
import { BILATERAL_13_TAPS, sampleRgbBilinearInto } from "./spatialFilters";

const ATMOSPHERIC_LIGHT_BASE = 0.96;
const DCP_OMEGA = 0.78;
const DCP_MIN_TRANSMISSION = 0.22;
const MIST_VEIL = 0.94;
const DCP_GUIDE_INV_SIGMA_SQ = 1.0 / (0.12 * 0.12);

/** Legacy v1/integer Spatial DCP radius: `clamp(round(0.004 * max(w, h)), 2, 10)`. */
export function getDcpDehazeRadius(width: number, height: number): number {
  const raw = Math.round(0.004 * Math.max(width, height));
  return raw < 2 ? 2 : raw > 10 ? 10 : raw;
}

/** v0.82.0 (`processVersion >= 2`): continuous scale-invariant DCP radius (2.0..32.0 px). */
export function getDcpDehazeRadiusV2(width: number, height: number): number {
  const raw = Math.max(1, width, height) * 0.0035;
  return raw < 2.0 ? 2.0 : raw > 32.0 ? 32.0 : raw;
}

/**
 * Softly blends atmospheric light `A` toward edge-guided upper-quartile local sky
 * brightness (clamped safely to `[0.85, 0.98]`) instead of a blind constant `0.96`.
 */
export function computeAdaptiveAtmosphericLight(localSkyUpper: number): number {
  const skyRef = localSkyUpper < 0.85 ? 0.85 : localSkyUpper > 0.98 ? 0.98 : localSkyUpper;
  return ATMOSPHERIC_LIGHT_BASE + (skyRef - ATMOSPHERIC_LIGHT_BASE) * 0.35;
}

/** Exact Koschmieder Atmospheric Scattering Recovery (`dh > 0`) & Mist (`dh < 0`) for `v2+`. */
export function applyDcpDehazePixel(
  r: number,
  g: number,
  b: number,
  jDark: number,
  dehaze: number,
  localSkyUpper?: number
): [number, number, number] {
  const cr = clamp01(r), cg = clamp01(g), cb = clamp01(b);
  if (Math.abs(dehaze) <= 1e-4) return [cr, cg, cb];
  const dh = dehaze / 100.0;
  const jd = clamp01(jDark);
  if (dh > 0) {
    const maxC = cr > cg ? (cr > cb ? cr : cb) : cg > cb ? cg : cb;
    const atmA = computeAdaptiveAtmosphericLight(
      localSkyUpper !== undefined ? localSkyUpper : maxC
    );
    const rawT = 1.0 - DCP_OMEGA * dh * (jd / atmA);
    const invT = 1.0 / (rawT < DCP_MIN_TRANSMISSION ? DCP_MIN_TRANSMISSION : rawT > 1.0 ? 1.0 : rawT);
    const recR = clamp01((cr - atmA) * invT + atmA);
    const recG = clamp01((cg - atmA) * invT + atmA);
    const recB = clamp01((cb - atmA) * invT + atmA);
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
 * Spatial Pass 2a — Edge-Preserving Guided 13-Tap Soft-Min Dark Channel Prior (DCP)
 * Atmospheric Dehaze (`v0.82.0`).
 *
 * Weights neighbor dark-channel samples by `exp(-((L_s - L_c) / 0.12)^2)` over a
 * continuous-radius 13-tap Gaussian disc and blends atmospheric light `A` toward
 * edge-guided upper-quartile local sky brightness, eliminating hard roofline box halos.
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
  _precomputedMinRgb: Float32Array | null = null
): void {
  const rad = getDcpDehazeRadiusV2(outW, outH);
  const dh = dehaze / 100.0;
  const isPositive = dh > 0;
  const satScale = 1.0 + dh * 0.16;
  const omegaDh = DCP_OMEGA * dh;
  const negDh65 = -dh * 0.65;
  const directPack = dstRgba !== null;
  const checkClip = showShadowClipping || showHighlightClipping;
  const hiClip = 254.0 / 255.0 - 1e-6;
  const shClip = 1.0 / 255.0 + 1e-6;
  const tmpTap = new Float32Array(3);

  for (let y = 0; y < outH; y++) {
    const rowOff = y * outW;

    for (let x = 0; x < startX; x++) {
      const pxIdx = rowOff + x;
      const c3 = pxIdx * 3;
      if (directPack) {
        const d4 = pxIdx << 2;
        const r8 = (srcRgb[c3] * 255 + 0.5) | 0;
        const g8 = (srcRgb[c3 + 1] * 255 + 0.5) | 0;
        const b8 = (srcRgb[c3 + 2] * 255 + 0.5) | 0;
        dstRgba[d4] = r8;
        dstRgba[d4 + 1] = g8;
        dstRgba[d4 + 2] = b8;
        if (unclippedDst) {
          unclippedDst[d4] = r8;
          unclippedDst[d4 + 1] = g8;
          unclippedDst[d4 + 2] = b8;
        }
      } else if (dstRgb && dstRgb !== srcRgb) {
        dstRgb[c3] = srcRgb[c3];
        dstRgb[c3 + 1] = srcRgb[c3 + 1];
        dstRgb[c3 + 2] = srcRgb[c3 + 2];
      }
    }

    for (let x = startX; x < outW; x++) {
      const pxIdx = rowOff + x;
      const c3 = pxIdx * 3;
      const cR = srcRgb[c3];
      const cG = srcRgb[c3 + 1];
      const cB = srcRgb[c3 + 2];
      const lumC = 0.2126 * cR + 0.7152 * cG + 0.0722 * cB;
      const mc = cR < cG ? (cR < cB ? cR : cB) : cG < cB ? cG : cB;
      const maxC = cR > cG ? (cR > cB ? cR : cB) : cG > cB ? cG : cB;

      let sumW = 1.0;
      let sumM = mc;
      let sumSoftW = 1.0;
      let sumSoftM = mc;
      let sumBrightW = 1.0;
      let sumBright = maxC;

      for (let k = 0; k < 12; k++) {
        const tap = BILATERAL_13_TAPS[k];
        sampleRgbBilinearInto(
          srcRgb,
          outW,
          outH,
          startX,
          x + tap[0] * rad,
          y + tap[1] * rad,
          tmpTap
        );
        const sr = tmpTap[0];
        const sg = tmpTap[1];
        const sb = tmpTap[2];
        const lq = 0.2126 * sr + 0.7152 * sg + 0.0722 * sb;
        const dL = lq - lumC;
        const w = tap[2] * Math.exp(-(dL * dL) * DCP_GUIDE_INV_SIGMA_SQ);
        const mq = sr < sg ? (sr < sb ? sr : sb) : sg < sb ? sg : sb;
        const maxQ = sr > sg ? (sr > sb ? sr : sb) : sg > sb ? sg : sb;

        sumW += w;
        sumM += w * mq;

        const wSoft = w * Math.exp(-8.0 * (mq - mc));
        sumSoftW += wSoft;
        sumSoftM += wSoft * mq;

        const wHi = w * Math.exp(6.0 * (maxQ - maxC));
        sumBrightW += wHi;
        sumBright += wHi * maxQ;
      }

      const guidedMean = sumM / sumW;
      const guidedSoftMin = sumSoftM / sumSoftW;
      const jDark = guidedSoftMin + (guidedMean - guidedSoftMin) * 0.35;

      let r = cR;
      let g = cG;
      let b = cB;
      if (isPositive) {
        const atmA = computeAdaptiveAtmosphericLight(sumBright / sumBrightW);
        const rawT = 1.0 - omegaDh * (jDark / atmA);
        const invT =
          1.0 / (rawT < DCP_MIN_TRANSMISSION ? DCP_MIN_TRANSMISSION : rawT > 1.0 ? 1.0 : rawT);
        let rr = (r - atmA) * invT + atmA;
        let rg = (g - atmA) * invT + atmA;
        let rb = (b - atmA) * invT + atmA;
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
        r += (MIST_VEIL - r) * mistAmt;
        g += (MIST_VEIL - g) * mistAmt;
        b += (MIST_VEIL - b) * mistAmt;
      }

      if (r > 1) r = 1; else if (r < 0) r = 0;
      if (g > 1) g = 1; else if (g < 0) g = 0;
      if (b > 1) b = 1; else if (b < 0) b = 0;

      if (directPack) {
        const d4 = pxIdx << 2;
        const r8 = (r * 255 + 0.5) | 0;
        const g8 = (g * 255 + 0.5) | 0;
        const b8 = (b * 255 + 0.5) | 0;
        if (unclippedDst) {
          unclippedDst[d4] = r8;
          unclippedDst[d4 + 1] = g8;
          unclippedDst[d4 + 2] = b8;
        }
        if (checkClip && showHighlightClipping && r >= hiClip && g >= hiClip && b >= hiClip) {
          dstRgba[d4] = 255;
          dstRgba[d4 + 1] = 36;
          dstRgba[d4 + 2] = 36;
        } else if (checkClip && showShadowClipping && r <= shClip && g <= shClip && b <= shClip) {
          dstRgba[d4] = 36;
          dstRgba[d4 + 1] = 110;
          dstRgba[d4 + 2] = 255;
        } else {
          dstRgba[d4] = r8;
          dstRgba[d4 + 1] = g8;
          dstRgba[d4 + 2] = b8;
        }
      } else {
        dstRgb![c3] = r;
        dstRgb![c3 + 1] = g;
        dstRgb![c3 + 2] = b;
      }
    }
  }
}
