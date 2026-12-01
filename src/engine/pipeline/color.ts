import { BwMixAdjustments, CameraProfile, HslAdjustments } from "../../types/darkknight";
import { BasicPrecomp } from "./basic";
import { applyBwMixToRgb, applyCameraProfileToRgb } from "./hslCalibration";
import {
  CURVE_LUT,
  CURVE_LUT_MAX,
  POW2_LUT,
  POW2_LUT_SCALE,
  U8_TO_F32,
  clamp01,
} from "./luts";

export type { CameraProfileParams, SplitTonePrecomp } from "./hslCalibration";
export {
  CAMERA_PROFILE_PARAMS,
  applyBwMixToRgb,
  applyCameraProfileToRgb,
  applyHslToRgb,
  applySplitToningToRgb,
  getCameraProfileCode,
  hslToRgb,
  hueToTintRgb,
  precomputeSplitToneParams,
  rgbToHsl,
} from "./hslCalibration";

// ============================================================================
// Stage C — Parametric 4-Zone Tone Curve
// ============================================================================

export function applyToneCurveChannel(
  x: number,
  curveShadows: number,
  curveDarks: number,
  curveLights: number,
  curveHighlights: number
): number {
  const xc = clamp01(x);
  if (xc <= 0) return 0;
  if (xc >= 1) return 1;
  if (
    curveShadows === 0 &&
    curveDarks === 0 &&
    curveLights === 0 &&
    curveHighlights === 0
  ) {
    return xc;
  }

  const sinEnv = Math.sin(Math.PI * xc);
  const dSh = (xc - 0.15) / 0.16;
  const dDk = (xc - 0.38) / 0.18;
  const dLt = (xc - 0.62) / 0.18;
  const dHi = (xc - 0.85) / 0.16;

  const delta =
    0.25 *
    ((curveShadows / 100.0) * Math.exp(-(dSh * dSh)) * sinEnv +
      (curveDarks / 100.0) * Math.exp(-(dDk * dDk)) * sinEnv +
      (curveLights / 100.0) * Math.exp(-(dLt * dLt)) * sinEnv +
      (curveHighlights / 100.0) * Math.exp(-(dHi * dHi)) * sinEnv);

  return clamp01(xc + delta);
}

// ============================================================================
// Stage E.1 — Dehaze
// ============================================================================

export function applyDehazeToRgb(
  r: number,
  g: number,
  b: number,
  dehaze: number
): [number, number, number] {
  const cr = clamp01(r), cg = clamp01(g), cb = clamp01(b);
  if (Math.abs(dehaze) < 1e-4) return [cr, cg, cb];
  const dh = dehaze / 100.0;
  const minC = cr < cg ? (cr < cb ? cr : cb) : cg < cb ? cg : cb;
  const darkSub = dh * 0.14 * (1.0 - minC);
  const gain = 1.0 + dh * 0.28;
  const lift = dh * 0.04;

  const nr = clamp01((cr - darkSub) * gain + lift);
  const ng = clamp01((cg - darkSub) * gain + lift);
  const nb = clamp01((cb - darkSub) * gain + lift);
  const lum = 0.2126 * nr + 0.7152 * ng + 0.0722 * nb;
  const satBoost = 1.0 + dh * 0.22;
  return [
    clamp01(lum + (nr - lum) * satBoost),
    clamp01(lum + (ng - lum) * satBoost),
    clamp01(lum + (nb - lum) * satBoost),
  ];
}

// ============================================================================
// High-Speed Monomorphic Fused Pass 1 -> Float32 RGB (Stages B + C + D + E.1)
// ============================================================================

export function runFusedColorToFloat(
  srcRgba: Uint8ClampedArray | null,
  rgbBuf: Float32Array,
  outW: number,
  outH: number,
  startX: number,
  basic: BasicPrecomp,
  hasCurve: boolean,
  hsl: HslAdjustments,
  useHsl: boolean,
  dehaze: number,
  useDehaze: boolean,
  hasCalibration = false,
  calShadowTint = 0,
  calMatrix: Float32Array | null = null,
  hasPointCurve = false,
  pointCurveLut: Float32Array | null = null,
  cameraProfile: CameraProfile = "standard",
  dstAlphaRgba: Uint8ClampedArray | null = null,
  unclippedAlphaRgba: Uint8ClampedArray | null = null,
  outMinRgb: Float32Array | null = null,
  bwEnabled = false,
  bwMix: BwMixAdjustments | null = null
): void {
  const {
    processVersion,
    hasWb, rWb, gWb, bWb,
    hasExposure, expGain,
    hasContrast, contrastSlope,
    hasToneRegions, shadowsAmt, highlightsAmt, blacksAmt, whitesAmt,
    hasHighlightsShadows, highlightsScale, shadowsScale,
    hasWhitesBlacks, whitesScale, blacksScale,
    hasHdrHeadroom, shoulderA,
    hasVibrance, vibBase,
    hasSaturation, satScale,
  } = basic;
  const isV1 = processVersion === 1;
  const hasStageBTone =
    hasWb || hasExposure || hasHighlightsShadows || hasWhitesBlacks || hasContrast;

  const hasProfile = cameraProfile !== "standard";

  const hasCalShadow = hasCalibration && Math.abs(calShadowTint) > 1e-4;
  const calShadowScale = (calShadowTint / 100.0) * 0.2;
  const m00 = calMatrix ? calMatrix[0] : 1, m01 = calMatrix ? calMatrix[1] : 0, m02 = calMatrix ? calMatrix[2] : 0;
  const m10 = calMatrix ? calMatrix[3] : 0, m11 = calMatrix ? calMatrix[4] : 1, m12 = calMatrix ? calMatrix[5] : 0;
  const m20 = calMatrix ? calMatrix[6] : 0, m21 = calMatrix ? calMatrix[7] : 0, m22 = calMatrix ? calMatrix[8] : 1;

  const { red: hRed, orange: hOrg, yellow: hYel, green: hGrn, aqua: hAqu, blue: hBlu, purple: hPur, magenta: hMag } = hsl;
  const rH = hRed.h * 0.3, rS = hRed.s * 0.01, rL = hRed.l * 0.0035;
  const oH = hOrg.h * 0.3, oS = hOrg.s * 0.01, oL = hOrg.l * 0.0035;
  const yH = hYel.h * 0.3, yS = hYel.s * 0.01, yL = hYel.l * 0.0035;
  const gH = hGrn.h * 0.3, gS = hGrn.s * 0.01, gL = hGrn.l * 0.0035;
  const aH = hAqu.h * 0.3, aS = hAqu.s * 0.01, aL = hAqu.l * 0.0035;
  const bH = hBlu.h * 0.3, bS = hBlu.s * 0.01, bL = hBlu.l * 0.0035;
  const pH = hPur.h * 0.3, pS = hPur.s * 0.01, pL = hPur.l * 0.0035;
  const mH = hMag.h * 0.3, mS = hMag.s * 0.01, mL = hMag.l * 0.0035;

  const dh = dehaze * 0.01, dh14 = dh * 0.14, dhGain = 1.0 + dh * 0.28;
  const dhLift = dh * 0.04, dhSat = 1.0 + dh * 0.22;
  const u8Lut = U8_TO_F32, curveLut = CURVE_LUT, pow2Lut = POW2_LUT;

  // Unpack left-of-split Before pixels if reading from srcRgba
  if (srcRgba && startX > 0) {
    for (let y = 0; y < outH; y++) {
      const rowOff = y * outW;
      for (let x = 0; x < startX; x++) {
        const pxIdx = rowOff + x, s4 = pxIdx << 2, c3 = pxIdx * 3;
        rgbBuf[c3] = u8Lut[srcRgba[s4]];
        rgbBuf[c3 + 1] = u8Lut[srcRgba[s4 + 1]];
        rgbBuf[c3 + 2] = u8Lut[srcRgba[s4 + 2]];
        if (dstAlphaRgba !== null) {
          const a = srcRgba[s4 + 3];
          dstAlphaRgba[s4 + 3] = a;
          if (unclippedAlphaRgba !== null) unclippedAlphaRgba[s4 + 3] = a;
        }
      }
    }
  }

  for (let y = 0; y < outH; y++) {
    const rowOff = y * outW;
    for (let x = startX; x < outW; x++) {
      const pxIdx = rowOff + x;
      const c3 = pxIdx * 3;
      let r: number, g: number, b: number;
      if (srcRgba !== null) {
        const d4 = pxIdx << 2;
        r = u8Lut[srcRgba[d4]]; g = u8Lut[srcRgba[d4 + 1]]; b = u8Lut[srcRgba[d4 + 2]];
        if (dstAlphaRgba !== null) {
          const a = srcRgba[d4 + 3];
          dstAlphaRgba[d4 + 3] = a;
          if (unclippedAlphaRgba !== null) unclippedAlphaRgba[d4 + 3] = a;
        }
      } else {
        r = rgbBuf[c3]; g = rgbBuf[c3 + 1]; b = rgbBuf[c3 + 2];
      }

      if (hasProfile) {
        const [pr, pg, pb] = applyCameraProfileToRgb(r, g, b, cameraProfile);
        r = pr; g = pg; b = pb;
      }

      if (isV1) {
        if (hasWb) { r *= rWb; g *= gWb; b *= bWb; }
        if (hasExposure) { r = r > 0 ? r * expGain : 0; g = g > 0 ? g * expGain : 0; b = b > 0 ? b * expGain : 0; }
        if (hasWb || hasExposure) {
          if (r > 1) r = 1; else if (r < 0) r = 0;
          if (g > 1) g = 1; else if (g < 0) g = 0;
          if (b > 1) b = 1; else if (b < 0) b = 0;
        }
        if (hasContrast) {
          r = (r - 0.5) * contrastSlope + 0.5;
          g = (g - 0.5) * contrastSlope + 0.5;
          b = (b - 0.5) * contrastSlope + 0.5;
          if (r > 1) r = 1; else if (r < 0) r = 0;
          if (g > 1) g = 1; else if (g < 0) g = 0;
          if (b > 1) b = 1; else if (b < 0) b = 0;
        }
        if (hasToneRegions) {
          const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
          const oml = 1.0 - lum;
          let bb = 1.0 - lum * 2.0; if (bb < 0) bb = 0;
          let wb = (lum - 0.5) * 2.0; if (wb < 0) wb = 0;
          const delta = shadowsAmt * oml * oml + highlightsAmt * lum * lum +
            blacksAmt * bb * bb + whitesAmt * wb * wb;
          r += delta; g += delta; b += delta;
          if (r > 1) r = 1; else if (r < 0) r = 0;
          if (g > 1) g = 1; else if (g < 0) g = 0;
          if (b > 1) b = 1; else if (b < 0) b = 0;
        }
      } else if (hasStageBTone) {
        if (hasWb) {
          r *= rWb; if (r < 0) r = 0;
          g *= gWb; if (g < 0) g = 0;
          b *= bWb; if (b < 0) b = 0;
        }
        if (hasExposure) {
          r *= expGain; if (r < 0) r = 0;
          g *= expGain; if (g < 0) g = 0;
          b *= expGain; if (b < 0) b = 0;
        }
        if (hasHighlightsShadows) {
          const lRaw = 0.2126 * r + 0.7152 * g + 0.0722 * b;
          const L = lRaw > 1e-5 ? lRaw : 1e-5;
          let expHS = 0.0;
          if (highlightsScale !== 0) {
            let tH = (L - 0.38) * (1.0 / 0.77);
            if (tH > 0) {
              if (tH > 1) tH = 1;
              expHS += highlightsScale * tH * tH * (3.0 - 2.0 * tH);
            }
          }
          if (shadowsScale !== 0) {
            let tS1 = L * (1.0 / 0.52);
            if (tS1 < 1) {
              if (tS1 < 0) tS1 = 0;
              const s1 = tS1 * tS1 * (3.0 - 2.0 * tS1);
              let tS2 = L * (1.0 / 0.015);
              if (tS2 > 1) tS2 = 1; else if (tS2 < 0) tS2 = 0;
              const s2 = tS2 * tS2 * (3.0 - 2.0 * tS2);
              const wS = (1.0 - s1) * s2;
              if (wS > 0) expHS += shadowsScale * wS;
            }
          }
          if (expHS !== 0) {
            const pIdx = (expHS + 2.0) * POW2_LUT_SCALE;
            const pi = pIdx | 0;
            const gainHS = pow2Lut[pi] + (pow2Lut[pi + 1] - pow2Lut[pi]) * (pIdx - pi);
            r *= gainHS; g *= gainHS; b *= gainHS;
          }
        }
        if (hasWhitesBlacks) {
          const l2Raw = 0.2126 * r + 0.7152 * g + 0.0722 * b;
          const L2 = l2Raw > 1e-5 ? l2Raw : 1e-5;
          let whiteGain = 1.0;
          if (whitesScale !== 0) {
            let tW = (L2 - 0.50) * (1.0 / 0.70);
            if (tW > 0) {
              if (tW > 1) tW = 1;
              const expW = whitesScale * tW * tW * (3.0 - 2.0 * tW);
              const pIdx = (expW + 2.0) * POW2_LUT_SCALE;
              const pi = pIdx | 0;
              whiteGain = pow2Lut[pi] + (pow2Lut[pi + 1] - pow2Lut[pi]) * (pIdx - pi);
            }
          }
          let blackOffset = 0.0;
          if (blacksScale !== 0) {
            let bBase = 1.0 - L2 * 2.0;
            if (bBase > 0) {
              if (bBase > 1) bBase = 1;
              blackOffset = blacksScale * bBase * bBase;
            }
          }
          r = r * whiteGain + blackOffset; if (r < 0) r = 0;
          g = g * whiteGain + blackOffset; if (g < 0) g = 0;
          b = b * whiteGain + blackOffset; if (b < 0) b = 0;
        }
        if (hasContrast) {
          r = (r - 0.5) * contrastSlope + 0.5; if (r < 0) r = 0;
          g = (g - 0.5) * contrastSlope + 0.5; if (g < 0) g = 0;
          b = (b - 0.5) * contrastSlope + 0.5; if (b < 0) b = 0;
        }
        if (hasHdrHeadroom) {
          const peak = r > g ? (r > b ? r : b) : g > b ? g : b;
          if (peak > 0.82) {
            const L3 = 0.2126 * r + 0.7152 * g + 0.0722 * b;
            let desat = (peak - 0.82) / 1.8;
            if (desat > 0.85) desat = 0.85;
            const d2 = desat * desat;
            r += (L3 - r) * d2;
            g += (L3 - g) * d2;
            b += (L3 - b) * d2;
          }
        }
        if (shoulderA > 0) {
          if (r > 0.78) { const u = r - 0.78; r = 0.78 + (0.22 * u) / (0.22 + shoulderA * u); }
          if (g > 0.78) { const u = g - 0.78; g = 0.78 + (0.22 * u) / (0.22 + shoulderA * u); }
          if (b > 0.78) { const u = b - 0.78; b = 0.78 + (0.22 * u) / (0.22 + shoulderA * u); }
        }
        if (r > 1) r = 1; else if (r < 0) r = 0;
        if (g > 1) g = 1; else if (g < 0) g = 0;
        if (b > 1) b = 1; else if (b < 0) b = 0;
      }
      if (hasVibrance) {
        const maxC = r > g ? (r > b ? r : b) : g > b ? g : b;
        const minC = r < g ? (r < b ? r : b) : g < b ? g : b;
        const vibScale = 1.0 + vibBase * (1.0 - (maxC - minC));
        const lum2 = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        r = lum2 + (r - lum2) * vibScale; g = lum2 + (g - lum2) * vibScale; b = lum2 + (b - lum2) * vibScale;
      }
      if (hasSaturation) {
        const lum3 = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        r = lum3 + (r - lum3) * satScale; g = lum3 + (g - lum3) * satScale; b = lum3 + (b - lum3) * satScale;
        if (r > 1) r = 1; else if (r < 0) r = 0;
        if (g > 1) g = 1; else if (g < 0) g = 0;
        if (b > 1) b = 1; else if (b < 0) b = 0;
      } else if (hasVibrance) {
        if (r > 1) r = 1; else if (r < 0) r = 0;
        if (g > 1) g = 1; else if (g < 0) g = 0;
        if (b > 1) b = 1; else if (b < 0) b = 0;
      }
      if (hasCalibration) {
        if (hasCalShadow) {
          const lumCal = 0.2126 * r + 0.7152 * g + 0.0722 * b;
          const omlCal = 1.0 - lumCal;
          const st = calShadowScale * omlCal * omlCal;
          r += st * 0.5; g -= st; b += st * 0.5;
          if (r > 1) r = 1; else if (r < 0) r = 0;
          if (g > 1) g = 1; else if (g < 0) g = 0;
          if (b > 1) b = 1; else if (b < 0) b = 0;
        }
        if (calMatrix) {
          const nr = m00 * r + m01 * g + m02 * b;
          const ng = m10 * r + m11 * g + m12 * b;
          const nb = m20 * r + m21 * g + m22 * b;
          r = nr > 1 ? 1 : nr < 0 ? 0 : nr;
          g = ng > 1 ? 1 : ng < 0 ? 0 : ng;
          b = nb > 1 ? 1 : nb < 0 ? 0 : nb;
        }
      }
      if (hasCurve) {
        r = curveLut[(r * CURVE_LUT_MAX + 0.5) | 0];
        g = curveLut[(g * CURVE_LUT_MAX + 0.5) | 0];
        b = curveLut[(b * CURVE_LUT_MAX + 0.5) | 0];
      }
      if (hasPointCurve && pointCurveLut) {
        const sr = r * 255.0; const ir0 = sr | 0; const ir1 = ir0 < 255 ? ir0 + 1 : 255;
        const fr = sr - ir0;
        r = pointCurveLut[ir0 * 3] + (pointCurveLut[ir1 * 3] - pointCurveLut[ir0 * 3]) * fr;
        const sg = g * 255.0; const ig0 = sg | 0; const ig1 = ig0 < 255 ? ig0 + 1 : 255;
        const fg = sg - ig0;
        g = pointCurveLut[ig0 * 3 + 1] + (pointCurveLut[ig1 * 3 + 1] - pointCurveLut[ig0 * 3 + 1]) * fg;
        const sb = b * 255.0; const ib0 = sb | 0; const ib1 = ib0 < 255 ? ib0 + 1 : 255;
        const fb = sb - ib0;
        b = pointCurveLut[ib0 * 3 + 2] + (pointCurveLut[ib1 * 3 + 2] - pointCurveLut[ib0 * 3 + 2]) * fb;
      }
      if (useHsl) {
        const maxH = r > g ? (r > b ? r : b) : g > b ? g : b;
        const minH = r < g ? (r < b ? r : b) : g < b ? g : b;
        const dH = maxH - minH;
        if (dH >= 1e-6) {
          const lH = (maxH + minH) * 0.5;
          const sH = lH > 0.5 ? dH / (2.0 - maxH - minH) : dH / (maxH + minH);
          let hue = maxH === r ? ((g - b) / dH + (g < b ? 6.0 : 0.0)) * 60.0
            : maxH === g ? ((b - r) / dH + 2.0) * 60.0 : ((r - g) / dH + 4.0) * 60.0;
          if (hue >= 360.0) hue -= 360.0; else if (hue < 0.0) hue += 360.0;
          let adjH: number, adjS: number, adjL: number;
          if (hue < 180.0) {
            if (hue < 60.0) {
              if (hue < 30.0) { const f = hue * (1.0 / 30.0); adjH = rH + (oH - rH) * f; adjS = rS + (oS - rS) * f; adjL = rL + (oL - rL) * f; }
              else { const f = (hue - 30.0) * (1.0 / 30.0); adjH = oH + (yH - oH) * f; adjS = oS + (yS - oS) * f; adjL = oL + (yL - oL) * f; }
            } else if (hue < 120.0) { const f = (hue - 60.0) * (1.0 / 60.0); adjH = yH + (gH - yH) * f; adjS = yS + (gS - yS) * f; adjL = yL + (gL - yL) * f; }
            else { const f = (hue - 120.0) * (1.0 / 60.0); adjH = gH + (aH - gH) * f; adjS = gS + (aS - gS) * f; adjL = gL + (aL - gL) * f; }
          } else if (hue < 275.0) {
            if (hue < 240.0) { const f = (hue - 180.0) * (1.0 / 60.0); adjH = aH + (bH - aH) * f; adjS = aS + (bS - aS) * f; adjL = aL + (bL - aL) * f; }
            else { const f = (hue - 240.0) * (1.0 / 35.0); adjH = bH + (pH - bH) * f; adjS = bS + (pS - bS) * f; adjL = bL + (pL - bL) * f; }
          } else if (hue < 315.0) { const f = (hue - 275.0) * (1.0 / 40.0); adjH = pH + (mH - pH) * f; adjS = pS + (mS - pS) * f; adjL = pL + (mL - pL) * f; }
          else { const f = (hue - 315.0) * (1.0 / 45.0); adjH = mH + (rH - mH) * f; adjS = mS + (rS - mS) * f; adjL = mL + (rL - mL) * f; }
          let hP = hue + adjH; if (hP >= 360.0) hP -= 360.0; else if (hP < 0.0) hP += 360.0;
          let sP = sH * (1.0 + adjS); if (sP > 1) sP = 1; else if (sP < 0) sP = 0;
          let lP = lH + adjL * sH; if (lP > 1) lP = 1; else if (lP < 0) lP = 0;
          if (sP < 1e-6) { r = lP; g = lP; b = lP; }
          else {
            const c = (1.0 - Math.abs(2.0 * lP - 1.0)) * sP;
            const h6 = hP * (1.0 / 60.0);
            const xVal = c * (1.0 - Math.abs(h6 - ((h6 * 0.5) | 0) * 2.0 - 1.0));
            const mVal = lP - c * 0.5;
            if (h6 < 1.0) { r = c + mVal; g = xVal + mVal; b = mVal; }
            else if (h6 < 2.0) { r = xVal + mVal; g = c + mVal; b = mVal; }
            else if (h6 < 3.0) { r = mVal; g = c + mVal; b = xVal + mVal; }
            else if (h6 < 4.0) { r = mVal; g = xVal + mVal; b = c + mVal; }
            else if (h6 < 5.0) { r = xVal + mVal; g = mVal; b = c + mVal; }
            else { r = c + mVal; g = mVal; b = xVal + mVal; }
            if (r > 1) r = 1; else if (r < 0) r = 0;
            if (g > 1) g = 1; else if (g < 0) g = 0;
            if (b > 1) b = 1; else if (b < 0) b = 0;
          }
        }
      }
      if (bwEnabled && bwMix) {
        const [br, bg, bb] = applyBwMixToRgb(r, g, b, bwMix);
        r = br; g = bg; b = bb;
      }
      if (useDehaze) {
        const minD = r < g ? (r < b ? r : b) : g < b ? g : b;
        const darkSub = dh14 * (1.0 - minD);
        r = (r - darkSub) * dhGain + dhLift; g = (g - darkSub) * dhGain + dhLift; b = (b - darkSub) * dhGain + dhLift;
        if (r > 1) r = 1; else if (r < 0) r = 0;
        if (g > 1) g = 1; else if (g < 0) g = 0;
        if (b > 1) b = 1; else if (b < 0) b = 0;
        const lumD = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        r = lumD + (r - lumD) * dhSat; g = lumD + (g - lumD) * dhSat; b = lumD + (b - lumD) * dhSat;
        if (r > 1) r = 1; else if (r < 0) r = 0;
        if (g > 1) g = 1; else if (g < 0) g = 0;
        if (b > 1) b = 1; else if (b < 0) b = 0;
      }

      rgbBuf[c3] = r; rgbBuf[c3 + 1] = g; rgbBuf[c3 + 2] = b;
      if (outMinRgb !== null) {
        outMinRgb[pxIdx] = r < g ? (r < b ? r : b) : g < b ? g : b;
      }
    }
  }
}
