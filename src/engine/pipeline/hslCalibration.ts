import {
  BwMixAdjustments,
  CameraProfile,
  EditSettings,
  HslAdjustments,
  HslBandValues,
  ProcessVersion,
} from "../../types/darkknight";
import { clamp01, smoothstep } from "./luts";

// ============================================================================
// Stage B.0 — Camera Color Profiles
// ============================================================================

export interface CameraProfileParams {
  temperature: number;
  tint: number;
  contrast: number;
  highlights: number;
  shadows: number;
  vibrance: number;
  saturation: number;
}

export const CAMERA_PROFILE_PARAMS: Readonly<
  Record<CameraProfile, Readonly<CameraProfileParams>>
> = Object.freeze({
  standard: Object.freeze({ temperature: 0, tint: 0, contrast: 0, highlights: 0, shadows: 0, vibrance: 0, saturation: 0 }),
  portrait: Object.freeze({ temperature: 5, tint: 3, contrast: -8, highlights: -6, shadows: 8, vibrance: 4, saturation: -6 }),
  landscape: Object.freeze({ temperature: 0, tint: 0, contrast: 12, highlights: -8, shadows: 6, vibrance: 18, saturation: 8 }),
  neutral: Object.freeze({ temperature: 0, tint: 0, contrast: -18, highlights: -10, shadows: 10, vibrance: -4, saturation: -12 }),
  monochrome: Object.freeze({ temperature: 0, tint: 0, contrast: 18, highlights: 0, shadows: 0, vibrance: 0, saturation: -100 }),
});

export function getCameraProfileCode(profile?: CameraProfile | null): number {
  switch (profile) {
    case "portrait": return 1;
    case "landscape": return 2;
    case "neutral": return 3;
    case "monochrome": return 4;
    default: return 0;
  }
}

export function applyCameraProfileToRgb(
  inR: number, inG: number, inB: number, profile: CameraProfile
): [number, number, number] {
  if (profile === "standard") return [clamp01(inR), clamp01(inG), clamp01(inB)];
  const p = CAMERA_PROFILE_PARAMS[profile];
  let r = clamp01(inR), g = clamp01(inG), b = clamp01(inB);

  if (p.temperature !== 0 || p.tint !== 0) {
    const t = p.temperature / 100.0, gShift = p.tint / 100.0;
    r = clamp01(r * (1.0 + t * 0.25 + gShift * 0.05));
    g = clamp01(g * (1.0 - gShift * 0.2));
    b = clamp01(b * (1.0 - t * 0.25 + gShift * 0.05));
  }
  if (p.contrast !== 0) {
    const slope = 1.0 + (p.contrast / 100.0) * 0.5;
    r = clamp01((r - 0.5) * slope + 0.5);
    g = clamp01((g - 0.5) * slope + 0.5);
    b = clamp01((b - 0.5) * slope + 0.5);
  }
  if (p.shadows !== 0 || p.highlights !== 0) {
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const oml = 1.0 - lum;
    const delta =
      (p.shadows / 100.0) * 0.45 * oml * oml +
      (p.highlights / 100.0) * 0.45 * lum * lum;
    r = clamp01(r + delta);
    g = clamp01(g + delta);
    b = clamp01(b + delta);
  }
  if (p.vibrance !== 0) {
    const maxC = r > g ? (r > b ? r : b) : g > b ? g : b;
    const minC = r < g ? (r < b ? r : b) : g < b ? g : b;
    const vibScale = 1.0 + (p.vibrance / 100.0) * (1.0 - (maxC - minC));
    const lum2 = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    r = lum2 + (r - lum2) * vibScale;
    g = lum2 + (g - lum2) * vibScale;
    b = lum2 + (b - lum2) * vibScale;
  }
  if (p.saturation !== 0) {
    const lum3 = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const satScale = 1.0 + p.saturation / 100.0;
    r = clamp01(lum3 + (r - lum3) * satScale);
    g = clamp01(lum3 + (g - lum3) * satScale);
    b = clamp01(lum3 + (b - lum3) * satScale);
  } else if (p.vibrance !== 0) {
    r = clamp01(r); g = clamp01(g); b = clamp01(b);
  }
  return [r, g, b];
}

// ============================================================================
// Stage D — 8-Channel HSL / Color Mixer
// ============================================================================

export function rgbToHsl(
  r: number,
  g: number,
  b: number
): [number, number, number] {
  const cr = clamp01(r), cg = clamp01(g), cb = clamp01(b);
  const maxC = cr > cg ? (cr > cb ? cr : cb) : cg > cb ? cg : cb;
  const minC = cr < cg ? (cr < cb ? cr : cb) : cg < cb ? cg : cb;
  const d = maxC - minC;
  const l = (maxC + minC) * 0.5;
  if (d < 1e-6) return [0, 0, l];

  const s = l > 0.5 ? d / (2.0 - maxC - minC) : d / (maxC + minC);
  let h = 0;
  if (maxC === cr) h = ((cg - cb) / d + (cg < cb ? 6.0 : 0.0)) * 60.0;
  else if (maxC === cg) h = ((cb - cr) / d + 2.0) * 60.0;
  else h = ((cr - cg) / d + 4.0) * 60.0;
  return [((h % 360.0) + 360.0) % 360.0, clamp01(s), clamp01(l)];
}

export function hslToRgb(
  hDeg: number,
  s: number,
  l: number
): [number, number, number] {
  const sc = clamp01(s), lc = clamp01(l);
  if (sc < 1e-6) return [lc, lc, lc];

  const h = ((hDeg % 360.0) + 360.0) % 360.0;
  const c = (1.0 - Math.abs(2.0 * lc - 1.0)) * sc;
  const h6 = h / 60.0;
  const x = c * (1.0 - Math.abs((h6 % 2.0) - 1.0));
  const m = lc - c * 0.5;

  let r1 = 0, g1 = 0, b1 = 0;
  if (h6 < 1.0) { r1 = c; g1 = x; }
  else if (h6 < 2.0) { r1 = x; g1 = c; }
  else if (h6 < 3.0) { g1 = c; b1 = x; }
  else if (h6 < 4.0) { g1 = x; b1 = c; }
  else if (h6 < 5.0) { r1 = x; b1 = c; }
  else { r1 = c; b1 = x; }
  return [clamp01(r1 + m), clamp01(g1 + m), clamp01(b1 + m)];
}

export function applyHslToRgb(
  r: number,
  g: number,
  b: number,
  hsl: HslAdjustments,
  processVersion: ProcessVersion = 2
): [number, number, number] {
  const cr = clamp01(r), cg = clamp01(g), cb = clamp01(b);
  const [h, s, l] = rgbToHsl(cr, cg, cb);
  if (s < 1e-6) return [cr, cg, cb];

  let b0: HslBandValues, b1: HslBandValues, t: number;
  if (h < 30.0) { b0 = hsl.red; b1 = hsl.orange; t = h / 30.0; }
  else if (h < 60.0) { b0 = hsl.orange; b1 = hsl.yellow; t = (h - 30.0) / 30.0; }
  else if (h < 120.0) { b0 = hsl.yellow; b1 = hsl.green; t = (h - 60.0) / 60.0; }
  else if (h < 180.0) { b0 = hsl.green; b1 = hsl.aqua; t = (h - 120.0) / 60.0; }
  else if (h < 240.0) { b0 = hsl.aqua; b1 = hsl.blue; t = (h - 180.0) / 60.0; }
  else if (h < 275.0) { b0 = hsl.blue; b1 = hsl.purple; t = (h - 240.0) / 35.0; }
  else if (h < 315.0) { b0 = hsl.purple; b1 = hsl.magenta; t = (h - 275.0) / 40.0; }
  else { b0 = hsl.magenta; b1 = hsl.red; t = (h - 315.0) / 45.0; }

  const isV2 = processVersion >= 2;
  const w1 = isV2 ? 0.5 * (1.0 - Math.cos(3.14159265 * t)) : t;
  const satGate = isV2 ? smoothstep(0.0, 0.10, s) : 1.0;

  const dHNorm = ((b0.h + (b1.h - b0.h) * w1) / 100.0) * satGate;
  const dSNorm = ((b0.s + (b1.s - b0.s) * w1) / 100.0) * satGate;
  const dLNorm = ((b0.l + (b1.l - b0.l) * w1) / 100.0) * satGate;

  return hslToRgb(
    (((h + dHNorm * 30.0) % 360.0) + 360.0) % 360.0,
    clamp01(s * (1.0 + dSNorm)),
    clamp01(l + dLNorm * 0.35 * s)
  );
}

// ============================================================================
// Stage D.5 — 8-Channel B&W Luminance Mixer (ARCH-054)
// ============================================================================

export function applyBwMixToRgb(
  r: number,
  g: number,
  b: number,
  bwMix: BwMixAdjustments,
  processVersion: ProcessVersion = 2
): [number, number, number] {
  const cr = clamp01(r), cg = clamp01(g), cb = clamp01(b);
  const y = 0.2126 * cr + 0.7152 * cg + 0.0722 * cb;
  const maxC = cr > cg ? (cr > cb ? cr : cb) : cg > cb ? cg : cb;
  const minC = cr < cg ? (cr < cb ? cr : cb) : cg < cb ? cg : cb;
  const delta = maxC - minC;
  const sat = maxC > 1e-5 ? delta / maxC : 0.0;
  if (sat <= 1e-5) {
    const bw = clamp01(y);
    return [bw, bw, bw];
  }
  let hue = 0.0;
  if (maxC === cr) hue = 60.0 * ((cg - cb) / delta + (cg < cb ? 6.0 : 0.0));
  else if (maxC === cg) hue = 60.0 * ((cb - cr) / delta + 2.0);
  else hue = 60.0 * ((cr - cg) / delta + 4.0);
  hue = ((hue % 360.0) + 360.0) % 360.0;

  let w0: number, w1: number, t: number;
  if (hue < 30.0) { w0 = bwMix.red; w1 = bwMix.orange; t = hue / 30.0; }
  else if (hue < 60.0) { w0 = bwMix.orange; w1 = bwMix.yellow; t = (hue - 30.0) / 30.0; }
  else if (hue < 120.0) { w0 = bwMix.yellow; w1 = bwMix.green; t = (hue - 60.0) / 60.0; }
  else if (hue < 180.0) { w0 = bwMix.green; w1 = bwMix.aqua; t = (hue - 120.0) / 60.0; }
  else if (hue < 240.0) { w0 = bwMix.aqua; w1 = bwMix.blue; t = (hue - 180.0) / 60.0; }
  else if (hue < 275.0) { w0 = bwMix.blue; w1 = bwMix.purple; t = (hue - 240.0) / 35.0; }
  else if (hue < 315.0) { w0 = bwMix.purple; w1 = bwMix.magenta; t = (hue - 275.0) / 40.0; }
  else { w0 = bwMix.magenta; w1 = bwMix.red; t = (hue - 315.0) / 45.0; }

  const isV2 = processVersion >= 2;
  const weight1 = isV2 ? 0.5 * (1.0 - Math.cos(3.14159265 * t)) : t;
  const satGate = isV2 ? smoothstep(0.0, 0.10, sat) : 1.0;

  const mixNorm = (w0 + (w1 - w0) * weight1) / 100.0;
  const deltaL = mixNorm * 0.45 * Math.pow(clamp01(sat), 0.75) * satGate;
  const bwY = clamp01(y + deltaL);
  return [bwY, bwY, bwY];
}

// ============================================================================
// Stage F.2 — Split Toning (Color Grading)
// ============================================================================

export function hueToTintRgb(hueDeg: number): [number, number, number] {
  const h = Number.isFinite(hueDeg) ? ((hueDeg % 360) + 360) % 360 : 0;
  const h6 = h / 60.0;
  const x = 1.0 - Math.abs((h6 % 2.0) - 1.0);
  if (h6 < 1.0) return [1.0, x, 0.0];
  if (h6 < 2.0) return [x, 1.0, 0.0];
  if (h6 < 3.0) return [0.0, 1.0, x];
  if (h6 < 4.0) return [0.0, x, 1.0];
  if (h6 < 5.0) return [x, 0.0, 1.0];
  return [1.0, 0.0, x];
}

export function applySplitToningToRgb(
  r: number,
  g: number,
  b: number,
  splitHighlightHue: number,
  splitHighlightSat: number,
  splitShadowHue: number,
  splitShadowSat: number,
  splitBalance: number,
  splitMidtoneHue = 0,
  splitMidtoneSat = 0,
  splitShadowLum = 0,
  splitMidtoneLum = 0,
  splitHighlightLum = 0,
  splitBlending = 50,
  processVersion: ProcessVersion = 1
): [number, number, number] {
  const cr = clamp01(r), cg = clamp01(g), cb = clamp01(b);
  const hasShadow = splitShadowSat > 1e-4;
  const hasHighlight = splitHighlightSat > 1e-4;
  const hasMidtone = splitMidtoneSat > 1e-4;
  const hasLum =
    Math.abs(splitShadowLum) > 1e-4 ||
    Math.abs(splitMidtoneLum) > 1e-4 ||
    Math.abs(splitHighlightLum) > 1e-4;
  if (!hasShadow && !hasHighlight && !hasMidtone && !hasLum) return [cr, cg, cb];

  const lum = 0.2126 * cr + 0.7152 * cg + 0.0722 * cb;
  const pivot = Math.min(0.85, Math.max(0.15, 0.5 - (splitBalance / 100.0) * 0.35));
  const halfSpan = 0.05 + (Math.min(100, Math.max(0, splitBlending)) / 100.0) * 0.4;
  const shadowWeight = 1.0 - smoothstep(Math.max(0.0, pivot - halfSpan), pivot + halfSpan, lum);
  const highlightWeight = 1.0 - shadowWeight;
  const midtoneWeight = clamp01(4.0 * shadowWeight * highlightWeight);
  const isV2 = processVersion >= 2;

  let nr = cr, ng = cg, nb = cb;
  if (hasShadow) {
    const [stR, stG, stB] = hueToTintRgb(splitShadowHue);
    const sMix = (splitShadowSat / 100.0) * 0.45 * shadowWeight;
    nr += (nr * (0.65 + 0.7 * stR) - nr) * sMix;
    ng += (ng * (0.65 + 0.7 * stG) - ng) * sMix;
    nb += (nb * (0.65 + 0.7 * stB) - nb) * sMix;
  }
  if (hasHighlight) {
    const [htR, htG, htB] = hueToTintRgb(splitHighlightHue);
    const hMix = (splitHighlightSat / 100.0) * 0.45 * highlightWeight;
    if (isV2) {
      const maxT = Math.max(0.01, htR, htG, htB);
      const tR = htR / maxT, tG = htG / maxT, tB = htB / maxT;
      const amt = hMix * 0.45;
      nr *= 1.0 + (tR - 1.0) * amt;
      ng *= 1.0 + (tG - 1.0) * amt;
      nb *= 1.0 + (tB - 1.0) * amt;
    } else {
      nr += (htR - nr) * 0.45 * hMix;
      ng += (htG - ng) * 0.45 * hMix;
      nb += (htB - nb) * 0.45 * hMix;
    }
  }
  if (hasMidtone) {
    const [mtR, mtG, mtB] = hueToTintRgb(splitMidtoneHue);
    const mMix = (splitMidtoneSat / 100.0) * 0.45 * midtoneWeight;
    nr += (mtR - nr) * 0.4 * mMix;
    ng += (mtG - ng) * 0.4 * mMix;
    nb += (mtB - nb) * 0.4 * mMix;
  }
  if (hasLum) {
    if (isV2) {
      const lumExp =
        ((splitShadowLum / 100.0) * shadowWeight +
          (splitMidtoneLum / 100.0) * midtoneWeight +
          (splitHighlightLum / 100.0) * highlightWeight) *
        0.45;
      const lumGain = Math.pow(2.0, lumExp);
      nr *= lumGain;
      ng *= lumGain;
      nb *= lumGain;
    } else {
      const lumDelta =
        (splitShadowLum / 100.0) * 0.22 * shadowWeight +
        (splitMidtoneLum / 100.0) * 0.22 * midtoneWeight +
        (splitHighlightLum / 100.0) * 0.22 * highlightWeight;
      nr += lumDelta;
      ng += lumDelta;
      nb += lumDelta;
    }
  }
  return [clamp01(nr), clamp01(ng), clamp01(nb)];
}

export interface SplitTonePrecomp {
  active: boolean;
  isV2: boolean;
  hasShadow: boolean;
  hasHighlight: boolean;
  hasMidtone: boolean;
  hasLum: boolean;
  lo: number;
  invRange: number;
  stMulR: number;
  stMulG: number;
  stMulB: number;
  sSat45: number;
  htR: number;
  htG: number;
  htB: number;
  htNormR: number;
  htNormG: number;
  htNormB: number;
  hSat45: number;
  mtR: number;
  mtG: number;
  mtB: number;
  mSat45: number;
  sLum22: number;
  mLum22: number;
  hLum22: number;
  sLumNorm: number;
  mLumNorm: number;
  hLumNorm: number;
}

export function precomputeSplitToneParams(
  edits: EditSettings,
  showBefore: boolean
): SplitTonePrecomp {
  const isV2 = edits.processVersion >= 2;
  const hasShadow = !showBefore && edits.splitShadowSat > 1e-4;
  const hasHighlight = !showBefore && edits.splitHighlightSat > 1e-4;
  const hasMidtone = !showBefore && edits.splitMidtoneSat > 1e-4;
  const hasLum =
    !showBefore &&
    (Math.abs(edits.splitShadowLum) > 1e-4 ||
      Math.abs(edits.splitMidtoneLum) > 1e-4 ||
      Math.abs(edits.splitHighlightLum) > 1e-4);
  const active = hasShadow || hasHighlight || hasMidtone || hasLum;
  const pivot = Math.min(0.85, Math.max(0.15, 0.5 - (edits.splitBalance / 100.0) * 0.35));
  const halfSpan = 0.05 + (Math.min(100, Math.max(0, edits.splitBlending)) / 100.0) * 0.4;
  const lo = Math.max(0.0, pivot - halfSpan);
  const hi = pivot + halfSpan;
  const [stR, stG, stB] = hasShadow ? hueToTintRgb(edits.splitShadowHue) : [0, 0, 0];
  const [htR, htG, htB] = hasHighlight ? hueToTintRgb(edits.splitHighlightHue) : [0, 0, 0];
  const [mtR, mtG, mtB] = hasMidtone ? hueToTintRgb(edits.splitMidtoneHue) : [0, 0, 0];
  const maxHt = Math.max(0.01, htR, htG, htB);
  return {
    active, isV2, hasShadow, hasHighlight, hasMidtone, hasLum, lo,
    invRange: 1.0 / Math.max(1e-6, hi - lo),
    stMulR: 0.65 + 0.7 * stR, stMulG: 0.65 + 0.7 * stG, stMulB: 0.65 + 0.7 * stB,
    sSat45: (edits.splitShadowSat / 100.0) * 0.45,
    htR, htG, htB,
    htNormR: htR / maxHt, htNormG: htG / maxHt, htNormB: htB / maxHt,
    hSat45: (edits.splitHighlightSat / 100.0) * 0.45,
    mtR, mtG, mtB,
    mSat45: (edits.splitMidtoneSat / 100.0) * 0.45,
    sLum22: (edits.splitShadowLum / 100.0) * 0.22,
    mLum22: (edits.splitMidtoneLum / 100.0) * 0.22,
    hLum22: (edits.splitHighlightLum / 100.0) * 0.22,
    sLumNorm: (edits.splitShadowLum / 100.0) * 0.45,
    mLumNorm: (edits.splitMidtoneLum / 100.0) * 0.45,
    hLumNorm: (edits.splitHighlightLum / 100.0) * 0.45,
  };
}
