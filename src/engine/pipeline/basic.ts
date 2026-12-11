import { EditSettings, ProcessVersion } from "../../types/darkknight";
import {
  applyTpdfDitherChannel,
  buildBradfordWbMatrix,
  computeBradfordWbMaxGain,
  computeTpdfDitherOffset,
  linearToSrgb,
  srgbToLinear,
} from "./colorScience";
import {
  CURVE_LUT,
  CURVE_LUT_MAX,
  U8_TO_F32,
  clamp01,
  smoothstep,
} from "./luts";

// ============================================================================
// Stage B — Basic Color Pipeline
//   processVersion === 1 (Legacy Sprint 1-10 — 100% bit-exact 54-vector parity):
//     B.1 WB -> B.2 Exposure -> clamp -> B.3 Contrast -> B.4 Tone Regions ->
//     B.5 Vibrance -> B.6 Saturation
//   processVersion >= 2 (Sprint 1 v0.81.0 Linear-Light Color Science & Filmic Core):
//     sRGB EOTF -> B.1 Linear Bradford WB -> B.2 Linear EV Exposure ->
//     B.3 White-Point-Anchored Highlights & Black-Anchored Shadows ->
//     B.4 Decoupled Whites & Blacks -> B.5 18%-Gray Luminance Log S-Curve Contrast ->
//     B.6 Ratio-Preserving Filmic Highlight Rolloff + Overexposure White Convergence ->
//     sRGB OETF -> B.7 Skin-Tone Protected Vibrance -> B.8 Saturation
// ============================================================================

export interface BasicPrecomp {
  processVersion: ProcessVersion;
  hasAny: boolean;
  hasWb: boolean;
  // v1 legacy per-channel WB gains
  rWb: number;
  gWb: number;
  bWb: number;
  // v2 linear-light Bradford 3x3 WB matrix (row-major) & max whitepoint gain
  wbMatrix: Float32Array;
  wbMaxGain: number;
  hasExposure: boolean;
  expGain: number;     // v1 gamma-2.2 gain 2^(ev/2.2)
  expGainLin: number;  // v2 true linear EV gain 2^ev
  hasContrast: boolean;
  contrastSlope: number; // v1 slope
  contrastPow: number;   // v2 log S-curve exponent around 0.18 linear
  hasToneRegions: boolean;
  shadowsAmt: number;
  highlightsAmt: number;
  blacksAmt: number;
  whitesAmt: number;
  hasHighlightsShadows: boolean;
  highlightsVal: number;
  shadowsVal: number;
  hasWhitesBlacks: boolean;
  whitesVal: number;
  blacksVal: number;
  hdrHeadroomLin: number;
  hasVibrance: boolean;
  vibBase: number;
  hasSaturation: boolean;
  satScale: number;
}

export function precomputeBasicParams(edits: EditSettings): BasicPrecomp {
  const processVersion: ProcessVersion = edits.processVersion === 1 ? 1 : 2;
  const t = edits.temperature / 100.0;
  const gShift = edits.tint / 100.0;
  const rWb = 1.0 + t * 0.25 + gShift * 0.05;
  const gWb = 1.0 - gShift * 0.2;
  const bWb = 1.0 - t * 0.25 + gShift * 0.05;
  const hasWb = Math.abs(edits.temperature) > 1e-4 || Math.abs(edits.tint) > 1e-4;
  const wbMatrix = buildBradfordWbMatrix(edits.temperature, edits.tint);
  const wbMaxGain = hasWb ? computeBradfordWbMaxGain(wbMatrix) : 1.0;

  const hasExposure = Math.abs(edits.exposure) > 1e-4;
  const hasContrast = Math.abs(edits.contrast) > 1e-4;
  const contrastPow =
    edits.contrast >= 0.0
      ? 1.0 + (edits.contrast / 100.0) * 0.65
      : 1.0 / (1.0 + (-edits.contrast / 100.0) * 0.55);

  const shadowsAmt = (edits.shadows / 100.0) * 0.45;
  const highlightsAmt = (edits.highlights / 100.0) * 0.45;
  const blacksAmt = (edits.blacks / 100.0) * 0.35;
  const whitesAmt = (edits.whites / 100.0) * 0.35;
  const hasToneRegions =
    shadowsAmt !== 0 ||
    highlightsAmt !== 0 ||
    blacksAmt !== 0 ||
    whitesAmt !== 0;
  const hasHighlightsShadows =
    Math.abs(edits.highlights) > 1e-4 || Math.abs(edits.shadows) > 1e-4;
  const hasWhitesBlacks =
    Math.abs(edits.whites) > 1e-4 || Math.abs(edits.blacks) > 1e-4;

  const expPos = edits.exposure > 0 ? Math.pow(2.0, edits.exposure) : 1.0;
  const whitePos =
    edits.whites > 0 ? Math.pow(2.0, (edits.whites / 100.0) * 1.1) : 1.0;
  const pPos = edits.contrast > 0 ? 1.0 + (edits.contrast / 100.0) * 0.65 : 1.0;
  const contrastPos =
    edits.contrast > 0 ? 0.18 * Math.pow(1.0 / 0.18, pPos) : 1.0;
  const rawHLin = wbMaxGain * expPos * whitePos * contrastPos;
  const hdrHeadroomLin = rawHLin < 1.0 ? 1.0 : rawHLin > 4.0 ? 4.0 : rawHLin;

  const hasVibrance = Math.abs(edits.vibrance) > 1e-4;
  const hasSaturation = Math.abs(edits.saturation) > 1e-4;

  return {
    processVersion,
    hasAny:
      hasWb ||
      hasExposure ||
      hasContrast ||
      hasToneRegions ||
      hasVibrance ||
      hasSaturation,
    hasWb,
    rWb,
    gWb,
    bWb,
    wbMatrix,
    wbMaxGain,
    hasExposure,
    expGain: hasExposure ? Math.pow(2.0, edits.exposure / 2.2) : 1.0,
    expGainLin: hasExposure ? Math.pow(2.0, edits.exposure) : 1.0,
    hasContrast,
    contrastSlope: 1.0 + (edits.contrast / 100.0) * 0.5,
    contrastPow,
    hasToneRegions,
    shadowsAmt,
    highlightsAmt,
    blacksAmt,
    whitesAmt,
    hasHighlightsShadows,
    highlightsVal: edits.highlights,
    shadowsVal: edits.shadows,
    hasWhitesBlacks,
    whitesVal: edits.whites,
    blacksVal: edits.blacks,
    hdrHeadroomLin,
    hasVibrance,
    vibBase: edits.vibrance / 100.0,
    hasSaturation,
    satScale: 1.0 + edits.saturation / 100.0,
  };
}

/**
 * Shared v2 Linear-Light Stage B Tone Core (WB -> Exposure -> Highlights/Shadows ->
 * Whites/Blacks -> 18%-Gray Luminance S-Curve Contrast -> Ratio-Preserving Filmic Rolloff).
 * Expects clamped sRGB [0, 1] inputs; returns clamped sRGB [0, 1].
 */
export function applyV2StageBToneToRgb(
  inR: number,
  inG: number,
  inB: number,
  basic: BasicPrecomp
): [number, number, number] {
  const {
    hasWb,
    wbMatrix,
    hasExposure,
    expGainLin,
    hasHighlightsShadows,
    highlightsVal,
    shadowsVal,
    hasWhitesBlacks,
    whitesVal,
    blacksVal,
    hasContrast,
    contrastPow,
    hdrHeadroomLin,
  } = basic;

  if (!hasWb && !hasExposure && !hasHighlightsShadows && !hasWhitesBlacks && !hasContrast) {
    return [clamp01(inR), clamp01(inG), clamp01(inB)];
  }

  // Enter linear light via exact sRGB EOTF
  let r = srgbToLinear(inR);
  let g = srgbToLinear(inG);
  let b = srgbToLinear(inB);

  // 1. Linear-Light Bradford Chromatic Adaptation WB (luminance-conserving)
  if (hasWb) {
    const nr = wbMatrix[0] * r + wbMatrix[1] * g + wbMatrix[2] * b;
    const ng = wbMatrix[3] * r + wbMatrix[4] * g + wbMatrix[5] * b;
    const nb = wbMatrix[6] * r + wbMatrix[7] * g + wbMatrix[8] * b;
    r = nr > 0.0 ? nr : 0.0;
    g = ng > 0.0 ? ng : 0.0;
    b = nb > 0.0 ? nb : 0.0;
  }

  // 2. True Linear EV Stops Exposure
  if (hasExposure) {
    r = r > 0.0 ? r * expGainLin : 0.0;
    g = g > 0.0 ? g * expGainLin : 0.0;
    b = b > 0.0 ? b * expGainLin : 0.0;
  }

  // 3. Strictly Monotonic Log2-Luminance Highlights & Smooth Perceptual-Toe Shadows
  if (hasHighlightsShadows) {
    const yRaw = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const Y = yRaw > 1e-6 ? yRaw : 1e-6;
    let gainH = 1.0;
    if (highlightsVal < -1e-4) {
      const ev = Math.log2(Y);
      const wHSdr = smoothstep(-2.8, -0.35, ev) * (1.0 - 0.62 * smoothstep(-0.38, 0.08, ev));
      const wHHdr = smoothstep(-0.35, 2.2, ev);
      const wH = wHSdr > wHHdr ? wHSdr : wHHdr;
      gainH = Math.pow(2.0, (highlightsVal / 100.0) * 1.05 * wH);
    } else if (highlightsVal > 1e-4) {
      const ev = Math.log2(Y);
      const wH = smoothstep(-2.8, 0.0, ev);
      gainH = Math.pow(2.0, (highlightsVal / 100.0) * 0.9 * wH);
    }
    let gainS = 1.0;
    if (Math.abs(shadowsVal) > 1e-4) {
      const pL = linearToSrgb(Y < 1.0 ? Y : 1.0);
      const wS = (1.0 - smoothstep(0.0, 0.56, pL)) * smoothstep(0.0, 0.14, pL);
      gainS = Math.pow(2.0, (shadowsVal / 100.0) * 1.35 * wS);
    }
    const gainHS = gainH * gainS;
    r *= gainHS;
    g *= gainHS;
    b *= gainHS;
  }

  // 4. Decoupled Whites & Blacks
  if (hasWhitesBlacks) {
    const y2Raw = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const Y2 = y2Raw > 1e-6 ? y2Raw : 1e-6;
    const whiteMask = smoothstep(0.15, 0.65, Y2);
    const gainW =
      Math.abs(whitesVal) > 1e-4
        ? Math.pow(2.0, (whitesVal / 100.0) * 1.1 * whiteMask)
        : 1.0;
    const blackBase = clamp01(1.0 - Y2 / 0.18);
    const blackMask = blackBase * blackBase;
    const blackOff = (blacksVal / 100.0) * 0.045 * blackMask;
    r = r * gainW + blackOff; if (r < 0.0) r = 0.0;
    g = g * gainW + blackOff; if (g < 0.0) g = 0.0;
    b = b * gainW + blackOff; if (b < 0.0) b = 0.0;
  }

  // 5. Luminance-Preserving Filmic Log S-Curve Contrast pivoted at 18% middle gray (0.18 linear)
  if (hasContrast) {
    const ycRaw = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    if (ycRaw > 1e-6) {
      const yOut = 0.18 * Math.pow(ycRaw / 0.18, contrastPow);
      const scale = yOut / ycRaw;
      r *= scale;
      g *= scale;
      b *= scale;
    }
  }

  // 6. Ratio-Preserving Filmic Highlight Rolloff (fixed per-frame H_lin, strictly monotonic)
  const peak = r > g ? (r > b ? r : b) : g > b ? g : b;
  if (hdrHeadroomLin > 1.0001 && peak > 0.72) {
    const kLin = 0.72;
    const mLin = 0.28;
    const wSpan = Math.max(hdrHeadroomLin - kLin, mLin);
    const a = 1.0 - mLin / wSpan;
    const u = peak - kLin;
    const rawPeakOut = kLin + (mLin * u) / (mLin + a * u);
    const peakOut = rawPeakOut < 1.0 ? rawPeakOut : 1.0;
    const sc = peakOut / peak;
    r *= sc;
    g *= sc;
    b *= sc;
    if (peak > 1.0) {
      const d = smoothstep(1.0, 3.5, peak) * 0.55;
      r += (peakOut - r) * d;
      g += (peakOut - g) * d;
      b += (peakOut - b) * d;
    }
  }

  // Exit linear light via exact sRGB OETF
  return [
    clamp01(linearToSrgb(r > 0.0 ? r : 0.0)),
    clamp01(linearToSrgb(g > 0.0 ? g : 0.0)),
    clamp01(linearToSrgb(b > 0.0 ? b : 0.0)),
  ];
}

/**
 * Skin-tone protected Vibrance (processVersion >= 2).
 * Protects hues around 24 deg (human skin tones) by 72% on positive boost.
 */
export function applyV2VibranceToRgb(
  r: number,
  g: number,
  b: number,
  vibBase: number
): [number, number, number] {
  const maxC = r > g ? (r > b ? r : b) : g > b ? g : b;
  const minC = r < g ? (r < b ? r : b) : g < b ? g : b;
  const sat = maxC - minC;
  let vibAmt: number;
  if (vibBase > 0.0) {
    let skinProtect = 0.0;
    if (sat > 1e-6) {
      let hDeg: number;
      if (maxC === r) {
        hDeg = ((g - b) / sat + (g < b ? 6.0 : 0.0)) * 60.0;
      } else if (maxC === g) {
        hDeg = ((b - r) / sat + 2.0) * 60.0;
      } else {
        hDeg = ((r - g) / sat + 4.0) * 60.0;
      }
      if (hDeg >= 360.0) hDeg -= 360.0;
      else if (hDeg < 0.0) hDeg += 360.0;
      const diff = Math.abs(hDeg - 24.0);
      const dSkin = diff < 360.0 - diff ? diff : 360.0 - diff;
      skinProtect = 1.0 - smoothstep(14.0, 34.0, dSkin);
    }
    vibAmt = vibBase * (1.0 - sat) * (1.0 - 0.72 * skinProtect);
  } else {
    vibAmt = vibBase * (1.0 - sat * 0.5);
  }
  const lum2 = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const scale = 1.0 + vibAmt;
  return [
    clamp01(lum2 + (r - lum2) * scale),
    clamp01(lum2 + (g - lum2) * scale),
    clamp01(lum2 + (b - lum2) * scale),
  ];
}

/**
 * Reference single-pixel Stage B (White Balance, Exposure, Highlights/Shadows,
 * Whites/Blacks, Contrast, Filmic Highlight Rolloff [v2], Vibrance, Saturation)
 * on normalized sRGB channels in [0, 1].
 */
export function applyBasicStagesToRgb(
  inR: number,
  inG: number,
  inB: number,
  edits: EditSettings
): [number, number, number] {
  let r = clamp01(inR);
  let g = clamp01(inG);
  let b = clamp01(inB);

  if (edits.processVersion === 1) {
    const t = edits.temperature / 100.0;
    const gShift = edits.tint / 100.0;
    const rWb = 1.0 + t * 0.25 + gShift * 0.05;
    const gWb = 1.0 - gShift * 0.2;
    const bWb = 1.0 - t * 0.25 + gShift * 0.05;

    r *= rWb;
    g *= gWb;
    b *= bWb;

    if (edits.exposure !== 0) {
      const expGain = Math.pow(2.0, edits.exposure / 2.2);
      r = clamp01((r > 0 ? r : 0) * expGain);
      g = clamp01((g > 0 ? g : 0) * expGain);
      b = clamp01((b > 0 ? b : 0) * expGain);
    } else {
      r = clamp01(r);
      g = clamp01(g);
      b = clamp01(b);
    }

    const slope = 1.0 + (edits.contrast / 100.0) * 0.5;
    r = clamp01((r - 0.5) * slope + 0.5);
    g = clamp01((g - 0.5) * slope + 0.5);
    b = clamp01((b - 0.5) * slope + 0.5);

    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const shadowMask = (1.0 - lum) * (1.0 - lum);
    const highlightMask = lum * lum;
    const blackBase = clamp01(1.0 - lum * 2.0);
    const blackMask = blackBase * blackBase;
    const whiteBase = clamp01((lum - 0.5) * 2.0);
    const whiteMask = whiteBase * whiteBase;

    const delta =
      (edits.shadows / 100.0) * 0.45 * shadowMask +
      (edits.highlights / 100.0) * 0.45 * highlightMask +
      (edits.blacks / 100.0) * 0.35 * blackMask +
      (edits.whites / 100.0) * 0.35 * whiteMask;

    r = clamp01(r + delta);
    g = clamp01(g + delta);
    b = clamp01(b + delta);

    const maxC = Math.max(r, g, b);
    const minC = Math.min(r, g, b);
    const sat = maxC - minC;
    const vibScale = 1.0 + (edits.vibrance / 100.0) * (1.0 - sat);
    const lum2 = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    r = lum2 + (r - lum2) * vibScale;
    g = lum2 + (g - lum2) * vibScale;
    b = lum2 + (b - lum2) * vibScale;

    const lum3 = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const satScale = 1.0 + edits.saturation / 100.0;
    r = clamp01(lum3 + (r - lum3) * satScale);
    g = clamp01(lum3 + (g - lum3) * satScale);
    b = clamp01(lum3 + (b - lum3) * satScale);

    return [r, g, b];
  }

  // processVersion >= 2: Linear-Light Bradford WB, Filmic Tone & Skin-Protected Vibrance
  const basic = precomputeBasicParams(edits);
  [r, g, b] = applyV2StageBToneToRgb(r, g, b, basic);

  if (basic.hasVibrance) {
    [r, g, b] = applyV2VibranceToRgb(r, g, b, basic.vibBase);
  }
  if (basic.hasSaturation) {
    const lum3 = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const satScale = basic.satScale;
    r = clamp01(lum3 + (r - lum3) * satScale);
    g = clamp01(lum3 + (g - lum3) * satScale);
    b = clamp01(lum3 + (b - lum3) * satScale);
  }
  return [r, g, b];
}

/**
 * Monomorphic zero-allocation fast-path for Basic + Curve + Dehaze directly from
 * `Uint8ClampedArray` -> `Uint8ClampedArray` (skips intermediate Float32Array).
 */
export function runDirectBasicCurveDehazePass(
  src: Uint8ClampedArray,
  dst: Uint8ClampedArray,
  unclippedDst: Uint8ClampedArray | null,
  outW: number,
  outH: number,
  startX: number,
  basic: BasicPrecomp,
  hasCurve: boolean,
  dehaze: number,
  useDehaze: boolean,
  showShadowClipping: boolean,
  showHighlightClipping: boolean,
  ditherEnabled = false
): void {
  const {
    processVersion,
    hasWb, rWb, gWb, bWb,
    hasExposure, expGain,
    hasContrast, contrastSlope,
    hasToneRegions, shadowsAmt, highlightsAmt, blacksAmt, whitesAmt,
    hasHighlightsShadows,
    hasWhitesBlacks,
    hasVibrance, vibBase,
    hasSaturation, satScale,
  } = basic;
  const isV1 = processVersion === 1;
  const hasStageBTone =
    hasWb || hasExposure || hasHighlightsShadows || hasWhitesBlacks || hasContrast;
  const dh = dehaze * 0.01, dh14 = dh * 0.14, dhGain = 1.0 + dh * 0.28;
  const dhLift = dh * 0.04, dhSat = 1.0 + dh * 0.22;
  const u8Lut = U8_TO_F32, curveLut = CURVE_LUT;
  const checkClip = showShadowClipping || showHighlightClipping;
  const hiClip = 254.0 / 255.0 - 1e-6, shClip = 1.0 / 255.0 + 1e-6;

  for (let y = 0; y < outH; y++) {
    const rowOff = y * outW;
    for (let x = 0; x < startX; x++) {
      const s4 = (rowOff + x) << 2;
      dst[s4] = src[s4]; dst[s4 + 1] = src[s4 + 1];
      dst[s4 + 2] = src[s4 + 2]; dst[s4 + 3] = src[s4 + 3];
      if (unclippedDst) {
        unclippedDst[s4] = src[s4]; unclippedDst[s4 + 1] = src[s4 + 1];
        unclippedDst[s4 + 2] = src[s4 + 2]; unclippedDst[s4 + 3] = src[s4 + 3];
      }
    }
    for (let x = startX; x < outW; x++) {
      const d4 = (rowOff + x) << 2;
      let r = u8Lut[src[d4]], g = u8Lut[src[d4 + 1]], b = u8Lut[src[d4 + 2]];

      if (isV1) {
        if (hasWb) { r *= rWb; g *= gWb; b *= bWb; }
        if (hasExposure) {
          r = r > 0 ? r * expGain : 0;
          g = g > 0 ? g * expGain : 0;
          b = b > 0 ? b * expGain : 0;
        }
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
        if (hasVibrance) {
          const maxC = r > g ? (r > b ? r : b) : g > b ? g : b;
          const minC = r < g ? (r < b ? r : b) : g < b ? g : b;
          const vibScale = 1.0 + vibBase * (1.0 - (maxC - minC));
          const lum2 = 0.2126 * r + 0.7152 * g + 0.0722 * b;
          r = lum2 + (r - lum2) * vibScale;
          g = lum2 + (g - lum2) * vibScale;
          b = lum2 + (b - lum2) * vibScale;
        }
      } else {
        if (hasStageBTone) {
          const v2 = applyV2StageBToneToRgb(r, g, b, basic);
          r = v2[0]; g = v2[1]; b = v2[2];
        }
        if (hasVibrance) {
          const vv = applyV2VibranceToRgb(r, g, b, vibBase);
          r = vv[0]; g = vv[1]; b = vv[2];
        }
      }

      if (hasSaturation) {
        const lum3 = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        r = lum3 + (r - lum3) * satScale;
        g = lum3 + (g - lum3) * satScale;
        b = lum3 + (b - lum3) * satScale;
        if (r > 1) r = 1; else if (r < 0) r = 0;
        if (g > 1) g = 1; else if (g < 0) g = 0;
        if (b > 1) b = 1; else if (b < 0) b = 0;
      } else if (isV1 && hasVibrance) {
        if (r > 1) r = 1; else if (r < 0) r = 0;
        if (g > 1) g = 1; else if (g < 0) g = 0;
        if (b > 1) b = 1; else if (b < 0) b = 0;
      }
      if (hasCurve) {
        r = curveLut[(r * CURVE_LUT_MAX + 0.5) | 0];
        g = curveLut[(g * CURVE_LUT_MAX + 0.5) | 0];
        b = curveLut[(b * CURVE_LUT_MAX + 0.5) | 0];
      }
      if (useDehaze) {
        const minD = r < g ? (r < b ? r : b) : g < b ? g : b;
        const darkSub = dh14 * (1.0 - minD);
        r = (r - darkSub) * dhGain + dhLift;
        g = (g - darkSub) * dhGain + dhLift;
        b = (b - darkSub) * dhGain + dhLift;
        if (r > 1) r = 1; else if (r < 0) r = 0;
        if (g > 1) g = 1; else if (g < 0) g = 0;
        if (b > 1) b = 1; else if (b < 0) b = 0;
        const lumD = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        r = lumD + (r - lumD) * dhSat;
        g = lumD + (g - lumD) * dhSat;
        b = lumD + (b - lumD) * dhSat;
        if (r > 1) r = 1; else if (r < 0) r = 0;
        if (g > 1) g = 1; else if (g < 0) g = 0;
        if (b > 1) b = 1; else if (b < 0) b = 0;
      }

      const preR = r, preG = g, preB = b;
      if (ditherEnabled) {
        const tpdf = computeTpdfDitherOffset(x, y);
        r = applyTpdfDitherChannel(preR, tpdf);
        g = applyTpdfDitherChannel(preG, tpdf);
        b = applyTpdfDitherChannel(preB, tpdf);
      }

      const r8 = (r * 255 + 0.5) | 0, g8 = (g * 255 + 0.5) | 0, b8 = (b * 255 + 0.5) | 0;
      const a8 = src[d4 + 3];
      if (unclippedDst) {
        if (ditherEnabled) {
          unclippedDst[d4] = (preR * 255 + 0.5) | 0;
          unclippedDst[d4 + 1] = (preG * 255 + 0.5) | 0;
          unclippedDst[d4 + 2] = (preB * 255 + 0.5) | 0;
        } else {
          unclippedDst[d4] = r8; unclippedDst[d4 + 1] = g8; unclippedDst[d4 + 2] = b8;
        }
        unclippedDst[d4 + 3] = a8;
      }
      if (checkClip && showHighlightClipping && preR >= hiClip && preG >= hiClip && preB >= hiClip) {
        dst[d4] = 255; dst[d4 + 1] = 36; dst[d4 + 2] = 36;
      } else if (checkClip && showShadowClipping && preR <= shClip && preG <= shClip && preB <= shClip) {
        dst[d4] = 36; dst[d4 + 1] = 110; dst[d4 + 2] = 255;
      } else {
        dst[d4] = r8; dst[d4 + 1] = g8; dst[d4 + 2] = b8;
      }
      dst[d4 + 3] = a8;
    }
  }
}
