import { EditSettings, ProcessVersion } from "../../types/darkknight";
import {
  CURVE_LUT,
  CURVE_LUT_MAX,
  POW2_LUT,
  POW2_LUT_SCALE,
  U8_TO_F32,
  clamp01,
  smoothstep,
} from "./luts";

// ============================================================================
// Stage B — Basic Color Pipeline
//   processVersion === 1 (Legacy Sprint 1-10):
//     B.1 WB -> B.2 Exposure -> clamp -> B.3 Contrast -> B.4 Tone Regions ->
//     B.5 Vibrance -> B.6 Saturation
//   processVersion === 2 (ARCH-021 Extended HDR + Adaptive C1 Filmic Shoulder):
//     B.1 WB (unclamped >=0) -> B.2 Exposure (unclamped >=0) ->
//     B.3 Multiplicative Highlights & Black-Anchored Shadows ->
//     B.4 Whites & Blacks -> B.5 Contrast ->
//     B.6 Adaptive Headroom Chromatic Convergence & C1 Hyperbolic Shoulder ->
//     clamp [0,1] -> Vibrance -> Saturation
// ============================================================================

export interface BasicPrecomp {
  processVersion: ProcessVersion;
  hasAny: boolean;
  hasWb: boolean;
  rWb: number;
  gWb: number;
  bWb: number;
  hasExposure: boolean;
  expGain: number;
  hasContrast: boolean;
  contrastSlope: number;
  hasToneRegions: boolean;
  shadowsAmt: number;
  highlightsAmt: number;
  blacksAmt: number;
  whitesAmt: number;
  hasHighlightsShadows: boolean;
  highlightsScale: number;
  shadowsScale: number;
  hasWhitesBlacks: boolean;
  whitesScale: number;
  blacksScale: number;
  hdrHeadroom: number;
  hasHdrHeadroom: boolean;
  shoulderA: number;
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
  const hasWb = edits.temperature !== 0 || edits.tint !== 0;
  const hasExposure = edits.exposure !== 0;
  const hasContrast = edits.contrast !== 0;
  const shadowsAmt = (edits.shadows / 100.0) * 0.45;
  const highlightsAmt = (edits.highlights / 100.0) * 0.45;
  const blacksAmt = (edits.blacks / 100.0) * 0.35;
  const whitesAmt = (edits.whites / 100.0) * 0.35;
  const hasToneRegions =
    shadowsAmt !== 0 ||
    highlightsAmt !== 0 ||
    blacksAmt !== 0 ||
    whitesAmt !== 0;
  const hasHighlightsShadows = edits.highlights !== 0 || edits.shadows !== 0;
  const hasWhitesBlacks = edits.whites !== 0 || edits.blacks !== 0;
  const highlightsScale = (edits.highlights / 100.0) * 0.85;
  const shadowsScale = (edits.shadows / 100.0) * 1.15;
  const whitesScale = (edits.whites / 100.0) * 0.55;
  const blacksScale = (edits.blacks / 100.0) * 0.22;

  const maxWb = Math.max(1.0, rWb, gWb, bWb);
  const expGainPos = edits.exposure > 0 ? Math.pow(2.0, edits.exposure / 2.2) : 1.0;
  const whiteGainPos =
    edits.whites > 0 ? Math.pow(2.0, (edits.whites / 100.0) * 0.55) : 1.0;
  const contrastPos =
    1.0 + (edits.contrast > 0 ? (edits.contrast / 100.0) * 0.5 : 0.0);
  const rawH = maxWb * expGainPos * whiteGainPos * contrastPos;
  // Cap filmic headroom at 2.0 (~+2.2 EV) so moderate highlight recovery stays silky
  // while extreme +3..+5 EV overexposure genuinely clips past 1.0 for J / Alt-drag clipping warnings.
  const hdrHeadroom = rawH < 1.0 ? 1.0 : rawH > 2.0 ? 2.0 : rawH;
  const hasHdrHeadroom = hdrHeadroom > 1.0001;
  const shoulderW = Math.max(hdrHeadroom - 0.78, 0.22);
  const shoulderA = 1.0 - 0.22 / shoulderW;

  const hasVibrance = edits.vibrance !== 0;
  const hasSaturation = edits.saturation !== 0;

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
    hasExposure,
    // Exact algebraic identity: ((c^2.2) * 2^ev)^(1/2.2) === c * 2^(ev / 2.2)
    expGain: hasExposure ? Math.pow(2.0, edits.exposure / 2.2) : 1.0,
    hasContrast,
    contrastSlope: 1.0 + (edits.contrast / 100.0) * 0.5,
    hasToneRegions,
    shadowsAmt,
    highlightsAmt,
    blacksAmt,
    whitesAmt,
    hasHighlightsShadows,
    highlightsScale,
    shadowsScale,
    hasWhitesBlacks,
    whitesScale,
    blacksScale,
    hdrHeadroom,
    hasHdrHeadroom,
    shoulderA,
    hasVibrance,
    vibBase: edits.vibrance / 100.0,
    hasSaturation,
    satScale: 1.0 + edits.saturation / 100.0,
  };
}

/**
 * Reference single-pixel Stage B (White Balance, Exposure, Highlights/Shadows,
 * Whites/Blacks, Contrast, Adaptive C1 Filmic Shoulder [v2], Vibrance, Saturation)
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

  const t = edits.temperature / 100.0;
  const gShift = edits.tint / 100.0;
  const rWb = 1.0 + t * 0.25 + gShift * 0.05;
  const gWb = 1.0 - gShift * 0.2;
  const bWb = 1.0 - t * 0.25 + gShift * 0.05;

  if (edits.processVersion === 1) {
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
  } else {
    // processVersion >= 2: Extended-Headroom HDR Stage B + Adaptive C1 Filmic Shoulder
    // 1. White Balance (lower-clamp >= 0 ONLY, no upper 1.0 clamp)
    r = Math.max(0.0, r * rWb);
    g = Math.max(0.0, g * gWb);
    b = Math.max(0.0, b * bWb);

    // 2. Exposure (lower-clamp >= 0 ONLY)
    if (edits.exposure !== 0) {
      const expGain = Math.pow(2.0, edits.exposure / 2.2);
      r = Math.max(0.0, r * expGain);
      g = Math.max(0.0, g * expGain);
      b = Math.max(0.0, b * expGain);
    }

    // 3. Multiplicative Highlights & Black-Anchored Shadows
    if (edits.highlights !== 0 || edits.shadows !== 0) {
      const L = Math.max(1e-5, 0.2126 * r + 0.7152 * g + 0.0722 * b);
      const wH = smoothstep(0.38, 1.15, L);
      const gainH = Math.pow(2.0, (edits.highlights / 100.0) * 0.85 * wH);
      const wS = (1.0 - smoothstep(0.0, 0.52, L)) * smoothstep(0.0, 0.015, L);
      const gainS = Math.pow(2.0, (edits.shadows / 100.0) * 1.15 * wS);
      const gainHS = gainH * gainS;
      r *= gainHS;
      g *= gainHS;
      b *= gainHS;
    }

    // 4. Whites & Blacks
    if (edits.whites !== 0 || edits.blacks !== 0) {
      const L2 = Math.max(1e-5, 0.2126 * r + 0.7152 * g + 0.0722 * b);
      const whiteMask = smoothstep(0.50, 1.20, L2);
      const blackBase = clamp01(1.0 - L2 * 2.0);
      const blackMask = blackBase * blackBase;
      const whiteGain = Math.pow(2.0, (edits.whites / 100.0) * 0.55 * whiteMask);
      const blackOffset = (edits.blacks / 100.0) * 0.22 * blackMask;
      r = Math.max(0.0, r * whiteGain + blackOffset);
      g = Math.max(0.0, g * whiteGain + blackOffset);
      b = Math.max(0.0, b * whiteGain + blackOffset);
    }

    // 5. Contrast (lower-clamp >= 0 ONLY)
    if (edits.contrast !== 0) {
      const slope = 1.0 + (edits.contrast / 100.0) * 0.5;
      r = Math.max(0.0, (r - 0.5) * slope + 0.5);
      g = Math.max(0.0, (g - 0.5) * slope + 0.5);
      b = Math.max(0.0, (b - 0.5) * slope + 0.5);
    }

    // 6. Adaptive Headroom Ceiling & Chromatic Convergence + C1 Shoulder
    const maxWb = Math.max(1.0, rWb, gWb, bWb);
    const expGainPos = Math.pow(2.0, Math.max(0.0, edits.exposure) / 2.2);
    const whiteGainPos = Math.pow(2.0, (Math.max(0.0, edits.whites) / 100.0) * 0.55);
    const contrastPos = 1.0 + (Math.max(0.0, edits.contrast) / 100.0) * 0.5;
    const H = Math.min(2.0, Math.max(1.0, maxWb * expGainPos * whiteGainPos * contrastPos));

    const L3 = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const peak = Math.max(r, g, b);
    if (H > 1.0001 && peak > 0.82) {
      const desat = Math.min(0.85, Math.max(0.0, (peak - 0.82) / 1.8));
      const d2 = desat * desat;
      r += (L3 - r) * d2;
      g += (L3 - g) * d2;
      b += (L3 - b) * d2;
    }

    const k = 0.78;
    const m = 0.22;
    const W = Math.max(H - k, m);
    const a = 1.0 - m / W;
    if (r > k) {
      const u = r - k;
      r = k + (m * u) / (m + a * u);
    }
    if (g > k) {
      const u = g - k;
      g = k + (m * u) / (m + a * u);
    }
    if (b > k) {
      const u = b - k;
      b = k + (m * u) / (m + a * u);
    }

    r = clamp01(r);
    g = clamp01(g);
    b = clamp01(b);
  }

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
  showHighlightClipping: boolean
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
  const dh = dehaze * 0.01, dh14 = dh * 0.14, dhGain = 1.0 + dh * 0.28;
  const dhLift = dh * 0.04, dhSat = 1.0 + dh * 0.22;
  const u8Lut = U8_TO_F32, curveLut = CURVE_LUT, pow2Lut = POW2_LUT;
  const checkClip = showShadowClipping || showHighlightClipping;
  const hiClip = 254.0 / 255.0, shClip = 1.0 / 255.0;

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
        r = lum2 + (r - lum2) * vibScale;
        g = lum2 + (g - lum2) * vibScale;
        b = lum2 + (b - lum2) * vibScale;
      }
      if (hasSaturation) {
        const lum3 = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        r = lum3 + (r - lum3) * satScale;
        g = lum3 + (g - lum3) * satScale;
        b = lum3 + (b - lum3) * satScale;
        if (r > 1) r = 1; else if (r < 0) r = 0;
        if (g > 1) g = 1; else if (g < 0) g = 0;
        if (b > 1) b = 1; else if (b < 0) b = 0;
      } else if (hasVibrance) {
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

      const r8 = (r * 255 + 0.5) | 0, g8 = (g * 255 + 0.5) | 0, b8 = (b * 255 + 0.5) | 0;
      const a8 = src[d4 + 3];
      if (unclippedDst) {
        unclippedDst[d4] = r8; unclippedDst[d4 + 1] = g8;
        unclippedDst[d4 + 2] = b8; unclippedDst[d4 + 3] = a8;
      }
      if (checkClip && showHighlightClipping && (r >= hiClip || g >= hiClip || b >= hiClip)) {
        dst[d4] = 255; dst[d4 + 1] = 36; dst[d4 + 2] = 36;
      } else if (checkClip && showShadowClipping && (r <= shClip || g <= shClip || b <= shClip)) {
        dst[d4] = 36; dst[d4 + 1] = 110; dst[d4 + 2] = 255;
      } else {
        dst[d4] = r8; dst[d4 + 1] = g8; dst[d4 + 2] = b8;
      }
      dst[d4 + 3] = a8;
    }
  }
}
