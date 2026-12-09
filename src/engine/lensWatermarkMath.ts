/**
 * Sprint 06 — Pure-TypeScript Optical Lens Corrections & Export Watermark Math
 *
 * Implements Section 4 of `docs/sprints/sprint-06.md` verbatim for bit-for-bit
 * algorithmic parity across WebGL2 shaders, Canvas2D export, and Rust backend:
 *   1. Radial Lens Distortion (with auto-scale corner protection for k < 0)
 *   2. Radial Chromatic Aberration (R/B channel UV shift relative to G)
 *   3. Pre-Crop Optical Lens Vignette (corner falloff compensation)
 *   4. Purple/Magenta High-Contrast Defringe (selective magenta desaturation)
 *   5. 9-Grid Export Watermark Anchor Layout & Canvas2D Stamping
 */

import type { EditSettings } from "../types/editSchemaDefaults";
import {
  WatermarkOptions,
  WatermarkPosition,
  clampLensSigned100,
  clampLensUnsigned100,
  clampWatermarkFontSize,
  clampWatermarkOptions,
  isWatermarkActive,
} from "../types/lensWatermark";

export type UvTuple = [number, number];
export type RgbTuple = [number, number, number];
export type Poly3Tuple = [number, number, number];

export interface EffectiveLensUniforms {
  lensDistortion: number;
  lensDistortionK2: number;
  lensConstrainCrop: number;
  lensChromaticAberration: number;
  lensCaBlue: number;
  tcaRed: Poly3Tuple;
  tcaBlue: Poly3Tuple;
  lensDefringe: number;
  lensDefringeGreen: number;
  lensVignette: number;
  lensVignetteK2: number;
  lensVignettePoly: Poly3Tuple;
}

export interface ChromaticAberrationUvs {
  r: UvTuple;
  g: UvTuple;
  b: UvTuple;
}

export interface WatermarkAnchor {
  /** Horizontal draw coordinate matching `textAlign` (px). */
  x: number;
  /** Vertical draw coordinate matching `textBaseline` (px). */
  y: number;
  /** Left edge of the watermark text bounding box (px). */
  left: number;
  /** Top edge of the watermark text bounding box (px). */
  top: number;
  textAlign: CanvasTextAlign;
  textBaseline: CanvasTextBaseline;
}

function clamp01(v: number): number {
  if (!(v > 0)) return 0;
  return v >= 1 ? 1 : v;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3.0 - 2.0 * t);
}

// ============================================================================
// 1. Radial Lens Distortion (Section 4.1.1)
// ============================================================================

/**
 * Computes warped normalized lens UV coordinates for radial barrel/pincushion distortion.
 *
 * - `lensDistortion` ∈ [-100, 100]; returns clamped identity when 0.
 * - Uses auto-scale compensation `scale = 1 / (1 + k * 2)` when `k < 0` so
 *   corners never reveal black border.
 */
export function computeRadialDistortionUv(
  u: number,
  v: number,
  lensDistortion: number
): UvTuple {
  const safeU = Number.isFinite(u) ? u : 0.5;
  const safeV = Number.isFinite(v) ? v : 0.5;
  const d = clampLensSigned100(lensDistortion);

  if (Math.abs(d) <= 1e-6) {
    return [clamp01(safeU), clamp01(safeV)];
  }

  const px = (safeU - 0.5) * 2.0;
  const py = (safeV - 0.5) * 2.0;
  const r2 = px * px + py * py;
  const k = (d / 100.0) * 0.25;
  const scale = k < 0 ? 1.0 / (1.0 + k * 2.0) : 1.0;
  const factor = (1.0 + k * r2) * scale;

  const uWarped = clamp01(px * factor * 0.5 + 0.5);
  const vWarped = clamp01(py * factor * 0.5 + 0.5);
  return [uWarped, vWarped];
}

/**
 * Computes the exact closed-form inscribed-rectangle auto-scale factor for
 * aspect-normalized Brown-Conrady `1 + k1*r^2 + k2*r^4` optical distortion so
 * zero out-of-bounds borders occur for barrel, pincushion, or mustache profiles.
 */
export function computeLensAutoScale(
  aspect: number,
  lensDistortion: number,
  lensDistortionK2 = 0
): number {
  const d1 = clampLensSigned100(lensDistortion);
  const d2 = clampLensSigned100(lensDistortionK2);
  if (Math.abs(d1) <= 1e-4 && Math.abs(d2) <= 1e-4) {
    return 1.0;
  }
  const a = Number.isFinite(aspect) ? Math.max(aspect, 0.01) : 1.0;
  const invDiagSq = 1.0 / (a * a + 1.0);
  const ax2 = a * a * invDiagSq;
  const ay2 = invDiagSq;
  const r2Min = Math.min(ax2, ay2);
  const k1 = (d1 / 100.0) * 0.30;
  const k2 = (d2 / 100.0) * 0.14;
  const poly = (r2: number): number => 1.0 + k1 * r2 + k2 * r2 * r2;

  let maxPoly = Math.max(poly(r2Min), poly(1.0), poly(Math.max(ax2, ay2)));
  for (const t2 of [0.0625, 0.25, 0.5625]) {
    const pTop = poly(ay2 + t2 * ax2);
    const pSide = poly(ax2 + t2 * ay2);
    if (pTop > maxPoly) maxPoly = pTop;
    if (pSide > maxPoly) maxPoly = pSide;
  }
  if (Math.abs(k2) > 1e-6) {
    const r2Crit = Math.min(1.0, Math.max(r2Min, -k1 / (2.0 * k2)));
    const pCrit = poly(r2Crit);
    if (pCrit > maxPoly) maxPoly = pCrit;
  }
  return 1.0 / Math.max(maxPoly, 0.25);
}

/**
 * Computes aspect-normalized Brown-Conrady `1 + k1*r^2 + k2*r^4` optical UV warp
 * (`r = 1.0` at all 4 image corners, circularly symmetric in physical sensor space)
 * with optional exact inscribed-rectangle auto-scale (`constrainCrop`).
 */
export function warpLensUvOptical(
  u: number,
  v: number,
  aspect: number,
  lensDistortion: number,
  lensDistortionK2 = 0,
  constrainCrop = true
): UvTuple {
  const safeU = Number.isFinite(u) ? u : 0.5;
  const safeV = Number.isFinite(v) ? v : 0.5;
  const d1 = clampLensSigned100(lensDistortion);
  const d2 = clampLensSigned100(lensDistortionK2);
  if (Math.abs(d1) <= 1e-4 && Math.abs(d2) <= 1e-4) {
    return [clamp01(safeU), clamp01(safeV)];
  }
  const a = Number.isFinite(aspect) ? Math.max(aspect, 0.01) : 1.0;
  const invDiag = 1.0 / Math.sqrt(a * a + 1.0);
  const ax = a * invDiag;
  const ay = invDiag;
  const px = (safeU - 0.5) * 2.0 * ax;
  const py = (safeV - 0.5) * 2.0 * ay;
  const r2 = px * px + py * py;
  const k1 = (d1 / 100.0) * 0.30;
  const k2 = (d2 / 100.0) * 0.14;
  const scale = constrainCrop ? computeLensAutoScale(a, d1, d2) : 1.0;
  const factor = (1.0 + k1 * r2 + k2 * r2 * r2) * scale;
  return [
    clamp01((safeU - 0.5) * factor + 0.5),
    clamp01((safeV - 0.5) * factor + 0.5),
  ];
}

/** Backwards-compatible alias for legacy 3-arg radial distortion UV warp. */
export const warpLensUv = computeRadialDistortionUv;

// ============================================================================
// 2. Radial & Independent Cubic Lateral Chromatic Aberration (v0.84.0)
// ============================================================================

/**
 * Evaluates Lensfun's cubic lateral TCA radial scale factor:
 *   `scale(radius) = v + c * radius + b * radius^2`
 * so `r_src = r_dst * scale(r_dst) = v*r + c*r^2 + b*r^3`.
 *
 * Returns exact `1.0` for identity `[1, 0, 0]`, and safely clamps extreme
 * polynomial coefficients to `[0.95, 1.05]`.
 */
export function evalLateralTcaScale(
  v: number,
  c: number,
  b: number,
  radius: number
): number {
  const safeV = Number.isFinite(v) ? v : 1.0;
  const safeC = Number.isFinite(c) ? c : 0.0;
  const safeB = Number.isFinite(b) ? b : 0.0;
  const r = Number.isFinite(radius) && radius > 0 ? radius : 0.0;
  const scale = safeV + safeC * r + safeB * r * r;
  return scale < 0.95 ? 0.95 : scale > 1.05 ? 1.05 : scale;
}

export function isNonIdentityTca(tca?: readonly [number, number, number] | null): boolean {
  if (!tca) return false;
  return (
    Math.abs(tca[0] - 1.0) > 1e-6 ||
    Math.abs(tca[1]) > 1e-6 ||
    Math.abs(tca[2]) > 1e-6
  );
}

/**
 * Computes effective WebGL2 / CPU optical lens uniforms from `EditSettings`,
 * unifying independent R/B cubic TCA polynomials (`tcaRed`/`tcaBlue`),
 * independent Blue CA (`lensCaBlue`), split Purple/Green Defringe, and
 * multi-aperture vignette polynomials (`lensVignettePoly`) with 100%
 * backward-compatible fallback when defaults are 0.
 */
export function computeEffectiveLensUniforms(
  edits?: Partial<EditSettings> | null
): EffectiveLensUniforms {
  const d1 = clampLensSigned100(edits?.lensDistortion);
  const d2 = clampLensSigned100(edits?.lensDistortionK2);
  const constrainCrop =
    typeof edits?.lensConstrainCrop === "boolean"
      ? edits.lensConstrainCrop
        ? 1
        : 0
      : 1;
  const caRedSlider = clampLensSigned100(edits?.lensChromaticAberration);
  const caBlueSlider = clampLensSigned100(edits?.lensCaBlue);
  const caRedOff = (caRedSlider / 100.0) * 0.006;
  const caBlueOff = (caBlueSlider / 100.0) * 0.006;

  const hasCustomTca =
    isNonIdentityTca(edits?.lensTcaRed) || isNonIdentityTca(edits?.lensTcaBlue);
  let tcaRed: Poly3Tuple;
  let tcaBlue: Poly3Tuple;
  if (hasCustomTca) {
    const rSrc = edits?.lensTcaRed ?? [1.0, 0.0, 0.0];
    const bSrc = edits?.lensTcaBlue ?? [1.0, 0.0, 0.0];
    tcaRed = [rSrc[0] + caRedOff, rSrc[1], rSrc[2]];
    tcaBlue = [bSrc[0] + caBlueOff, bSrc[1], bSrc[2]];
  } else if (Math.abs(caBlueSlider) > 1e-4) {
    tcaRed = [1.0 + caRedOff, 0.0, 0.0];
    tcaBlue = [1.0 + caBlueOff, 0.0, 0.0];
  } else {
    tcaRed = [1.0 + caRedOff, 0.0, 0.0];
    tcaBlue = [1.0 - caRedOff, 0.0, 0.0];
  }

  const defringePurple = clampLensUnsigned100(edits?.lensDefringe);
  const defringeGreen = clampLensUnsigned100(edits?.lensDefringeGreen);
  const vig = clampLensSigned100(edits?.lensVignette);
  const vigK2 = clampLensSigned100(edits?.lensVignetteK2);
  const vp = edits?.lensVignettePoly;
  const lensVignettePoly: Poly3Tuple =
    vp &&
    vp.length === 3 &&
    (Math.abs(vp[0]) > 1e-6 || Math.abs(vp[1]) > 1e-6 || Math.abs(vp[2]) > 1e-6)
      ? [vp[0], vp[1], vp[2]]
      : [0.0, 0.0, 0.0];

  return {
    lensDistortion: d1,
    lensDistortionK2: d2,
    lensConstrainCrop: constrainCrop,
    lensChromaticAberration: caRedSlider,
    lensCaBlue: caBlueSlider,
    tcaRed,
    tcaBlue,
    lensDefringe: defringePurple,
    lensDefringeGreen: defringeGreen,
    lensVignette: vig,
    lensVignetteK2: vigK2,
    lensVignettePoly,
  };
}

/**
 * Computes per-channel UV sample coordinates for radial or independent cubic
 * lateral Chromatic Aberration correction.
 *
 * - Legacy symmetric 3-arg call (`lensCaBlue = 0`, no cubic `tcaRed`/`tcaBlue`):
 *   Red at `(uv - 0.5) * (1 + ca) + 0.5`, Blue at `(uv - 0.5) * (1 - ca) + 0.5`.
 * - Independent R/B cubic TCA mode: evaluates `evalLateralTcaScale` for Red and Blue
 *   independently at the aspect-normalized physical sensor radius `r ∈ [0, 1]`.
 */
export function computeChromaticAberrationUvs(
  u: number,
  v: number,
  lensChromaticAberration: number,
  lensCaBlue = 0,
  aspect = 1.5,
  tcaRed?: readonly [number, number, number] | null,
  tcaBlue?: readonly [number, number, number] | null
): ChromaticAberrationUvs {
  const gu = clamp01(Number.isFinite(u) ? u : 0.5);
  const gv = clamp01(Number.isFinite(v) ? v : 0.5);
  const caSlider = clampLensSigned100(lensChromaticAberration);
  const caBlueSlider = clampLensSigned100(lensCaBlue);
  const hasCubic = isNonIdentityTca(tcaRed) || isNonIdentityTca(tcaBlue);

  if (Math.abs(caSlider) <= 1e-6 && Math.abs(caBlueSlider) <= 1e-6 && !hasCubic) {
    return {
      r: [gu, gv],
      g: [gu, gv],
      b: [gu, gv],
    };
  }

  let scaleR: number;
  let scaleB: number;
  if (hasCubic) {
    const a = Number.isFinite(aspect) ? Math.max(aspect, 0.01) : 1.5;
    const invDiag = 1.0 / Math.sqrt(a * a + 1.0);
    const px = (gu - 0.5) * 2.0 * a * invDiag;
    const py = (gv - 0.5) * 2.0 * invDiag;
    const radius = Math.sqrt(px * px + py * py);
    const rPoly = tcaRed ?? [1.0, 0.0, 0.0];
    const bPoly = tcaBlue ?? [1.0, 0.0, 0.0];
    scaleR = evalLateralTcaScale(
      rPoly[0] + (caSlider / 100.0) * 0.006,
      rPoly[1],
      rPoly[2],
      radius
    );
    scaleB = evalLateralTcaScale(
      bPoly[0] + (caBlueSlider / 100.0) * 0.006,
      bPoly[1],
      bPoly[2],
      radius
    );
  } else if (Math.abs(caBlueSlider) > 1e-6) {
    scaleR = 1.0 + (caSlider / 100.0) * 0.006;
    scaleB = 1.0 + (caBlueSlider / 100.0) * 0.006;
  } else {
    const ca = (caSlider / 100.0) * 0.006;
    scaleR = 1.0 + ca;
    scaleB = 1.0 - ca;
  }

  const uvR: UvTuple = [
    clamp01((gu - 0.5) * scaleR + 0.5),
    clamp01((gv - 0.5) * scaleR + 0.5),
  ];
  const uvB: UvTuple = [
    clamp01((gu - 0.5) * scaleB + 0.5),
    clamp01((gv - 0.5) * scaleB + 0.5),
  ];

  return {
    r: uvR,
    g: [gu, gv],
    b: uvB,
  };
}

// ============================================================================
// 3. Optical Lens Vignette (Section 4.1.3)
// ============================================================================

/**
 * Computes pre-crop optical vignette gain at normalized lens UV `(u, v)`.
 *
 * - Positive `lensVignette` brightens dark corners (`gain > 1.0`).
 * - Negative `lensVignette` darkens corners (`gain < 1.0`, floored at `0.1`).
 * - Frame center `(0.5, 0.5)` always has gain `1.0`.
 */
export function computeLensVignetteGain(
  u: number,
  v: number,
  lensVignette: number
): number {
  const vig = clampLensSigned100(lensVignette);
  if (Math.abs(vig) <= 1e-6) {
    return 1.0;
  }

  const safeU = Number.isFinite(u) ? u : 0.5;
  const safeV = Number.isFinite(v) ? v : 0.5;
  const px = (safeU - 0.5) * 2.0;
  const py = (safeV - 0.5) * 2.0;
  const r2 = px * px + py * py;
  const radialWeight = clamp01(r2 * 0.5);

  return Math.max(0.1, 1.0 + (vig / 100.0) * 0.65 * radialWeight);
}

/**
 * Applies pre-crop optical lens vignette gain to an RGB pixel in [0, 1] (legacy v1).
 */
export function applyLensVignettePixel(
  r: number,
  g: number,
  b: number,
  u: number,
  v: number,
  lensVignette: number
): RgbTuple {
  const cr = clamp01(r);
  const cg = clamp01(g);
  const cb = clamp01(b);
  const gain = computeLensVignetteGain(u, v, lensVignette);
  if (Math.abs(gain - 1.0) <= 1e-6) {
    return [cr, cg, cb];
  }
  return [clamp01(cr * gain), clamp01(cg * gain), clamp01(cb * gain)];
}

/**
 * Applies circular corner-normalized optical lens vignette with highlight-preserving rolloff.
 * Normalizes physical sensor radius (`r^2 = 1.0` at corners, `0.308` at top/bottom mid-edge on 3:2)
 * and softly rolls off positive corner gain on bright highlights to prevent cyan/white sky halos.
 */
export function applyLensVignetteOpticalPixel(
  r: number,
  g: number,
  b: number,
  uw: number,
  vw: number,
  aspect: number,
  lensVignette: number
): RgbTuple {
  const cr = clamp01(r), cg = clamp01(g), cb = clamp01(b);
  const vig = clampLensSigned100(lensVignette);
  if (Math.abs(vig) <= 1e-4) return [cr, cg, cb];
  const su = Number.isFinite(uw) ? uw : 0.5;
  const sv = Number.isFinite(vw) ? vw : 0.5;
  const a = Number.isFinite(aspect) ? Math.max(aspect, 0.01) : 1.0;
  const invDiag = 1.0 / Math.sqrt(a * a + 1.0);
  const px = (su - 0.5) * 2.0 * a * invDiag;
  const py = (sv - 0.5) * 2.0 * invDiag;
  const r2 = clamp01(px * px + py * py);
  const falloff = 0.35 * r2 + 0.65 * r2 * r2;
  const peak = Math.max(cr, cg, cb);
  const rolloff = vig > 0 ? 1.0 - 0.65 * smoothstep(0.75, 0.98, peak) : 1.0;
  let gain = Math.max(0.1, 1.0 + (vig / 100.0) * 0.65 * falloff * rolloff);
  if (vig > 0 && peak > 1e-6) {
    const boosted = peak * gain;
    if (boosted > 0.85) {
      const start = Math.max(peak, 0.85);
      const m = Math.max(0.0, 1.0 - start);
      const u = boosted - start;
      const safePeak = m > 1e-6 ? start + (m * u) / (m + u) : start;
      gain = safePeak / peak;
    }
  }
  return [clamp01(cr * gain), clamp01(cg * gain), clamp01(cb * gain)];
}

/**
 * Evaluates Lensfun's calibrated 6th-order radial vignette compensation gain:
 *   `T(r) = 1 + k1*r^2 + k2*r^4 + k3*r^6`, `gain = 1 / clamp(T(r), 0.25, 1.5)`.
 */
export function evalLensfunVignetteGain(
  r2: number,
  k1: number,
  k2: number,
  k3: number
): number {
  const sr2 = clamp01(Number.isFinite(r2) ? r2 : 0);
  const sr4 = sr2 * sr2;
  const sr6 = sr4 * sr2;
  const t = 1.0 + k1 * sr2 + k2 * sr4 + k3 * sr6;
  const safeT = t < 0.25 ? 0.25 : t > 1.5 ? 1.5 : t;
  return 1.0 / safeT;
}

/**
 * Applies calibrated Lensfun `(k1, k2, k3)` optical radial vignette compensation
 * with highlight-preserving shoulder rolloff so bright sky corners never clip.
 */
export function applyLensVignettePolyPixel(
  r: number,
  g: number,
  b: number,
  uw: number,
  vw: number,
  aspect: number,
  k1: number,
  k2: number,
  k3: number
): RgbTuple {
  const cr = clamp01(r), cg = clamp01(g), cb = clamp01(b);
  if (Math.abs(k1) <= 1e-6 && Math.abs(k2) <= 1e-6 && Math.abs(k3) <= 1e-6) {
    return [cr, cg, cb];
  }
  const su = Number.isFinite(uw) ? uw : 0.5;
  const sv = Number.isFinite(vw) ? vw : 0.5;
  const a = Number.isFinite(aspect) ? Math.max(aspect, 0.01) : 1.0;
  const invDiag = 1.0 / Math.sqrt(a * a + 1.0);
  const px = (su - 0.5) * 2.0 * a * invDiag;
  const py = (sv - 0.5) * 2.0 * invDiag;
  const r2 = clamp01(px * px + py * py);
  const rawGain = evalLensfunVignetteGain(r2, k1, k2, k3);
  const peak = Math.max(cr, cg, cb);
  const deltaGain = rawGain - 1.0;
  const rolloff = deltaGain > 0 ? 1.0 - 0.65 * smoothstep(0.75, 0.98, peak) : 1.0;
  let gain = Math.max(0.1, 1.0 + deltaGain * rolloff);
  if (deltaGain > 0 && peak > 1e-6) {
    const boosted = peak * gain;
    if (boosted > 0.85) {
      const start = Math.max(peak, 0.85);
      const m = Math.max(0.0, 1.0 - start);
      const u = boosted - start;
      const safePeak = m > 1e-6 ? start + (m * u) / (m + u) : start;
      gain = safePeak / peak;
    }
  }
  return [clamp01(cr * gain), clamp01(cg * gain), clamp01(cb * gain)];
}

// ============================================================================
// 4. Purple/Magenta & Split Green Chromatic-Gradient Defringe (v0.84.0)
// ============================================================================

export function purpleFringeExcess(r: number, g: number, b: number): number {
  const minRB = r < b ? r : b;
  return clamp01(minRB - g);
}

export function greenFringeExcess(r: number, g: number, b: number): number {
  const maxRB = r > b * 0.88 ? r : b * 0.88;
  return clamp01(g - maxRB);
}

/**
 * Split Purple/Magenta & Green/Cyan Chromatic-Gradient Defringe pixel operator.
 * Requires both a high-contrast luminance edge (`edgeContrast`) on a bright
 * transition (`maxNeighborLum`) AND local chromatic-band isolation (`purpleIsolation` /
 * `greenIsolation`) so narrow 1–2px optical fringes lose >= 50–90% chroma while
 * backlit green foliage and real purple fabric/flowers retain > 95% chroma.
 */
export function applySplitDefringePixel(
  r: number,
  g: number,
  b: number,
  edgeContrast: number,
  purpleAmount: number,
  greenAmount: number,
  purpleIsolation = 1.0,
  greenIsolation = 1.0,
  maxNeighborLum = 1.0
): RgbTuple {
  const cr = clamp01(r);
  const cg = clamp01(g);
  const cb = clamp01(b);
  const pAmt = clampLensUnsigned100(purpleAmount) / 100.0;
  const gAmt = clampLensUnsigned100(greenAmount) / 100.0;
  if (pAmt <= 1e-6 && gAmt <= 1e-6) return [cr, cg, cb];

  const brightGate = smoothstep(0.32, 0.58, maxNeighborLum);
  const edgeGate = smoothstep(0.10, 0.30, edgeContrast > 0 ? edgeContrast : 0) * brightGate;
  if (edgeGate <= 1e-6) return [cr, cg, cb];

  const pExcess = purpleFringeExcess(cr, cg, cb);
  const gExcess = greenFringeExcess(cr, cg, cb);
  const pGate = smoothstep(0.25, 0.65, clamp01(purpleIsolation));
  const gGate = smoothstep(0.25, 0.65, clamp01(greenIsolation));

  const pDesat = pExcess * 4.0 * pAmt * edgeGate * pGate;
  const gDesat = gExcess * 4.0 * gAmt * edgeGate * gGate;
  const desatAmt = clamp01(pDesat > gDesat ? pDesat : gDesat);
  if (desatAmt <= 1e-6) return [cr, cg, cb];

  const lum = 0.2126 * cr + 0.7152 * cg + 0.0722 * cb;
  return [
    clamp01(cr + (lum - cr) * desatAmt),
    clamp01(cg + (lum - cg) * desatAmt),
    clamp01(cb + (lum - cb) * desatAmt),
  ];
}

/**
 * Selectively suppresses purple/magenta fringing where both Red & Blue exceed Green,
 * pulling affected pixels smoothly toward Rec.709 luminance while leaving greens,
 * yellows, cyans, and neutral grays untouched.
 */
export function applyDefringePixel(
  r: number,
  g: number,
  b: number,
  lensDefringe: number
): RgbTuple {
  const cr = clamp01(r);
  const cg = clamp01(g);
  const cb = clamp01(b);
  const amount = clampLensUnsigned100(lensDefringe);

  if (amount <= 1e-6) {
    return [cr, cg, cb];
  }

  const fringe = clamp01(Math.min(cr, cb) - cg);
  if (fringe <= 1e-6) {
    return [cr, cg, cb];
  }

  const lum = 0.2126 * cr + 0.7152 * cg + 0.0722 * cb;
  const desatAmt = clamp01(fringe * 3.5 * (amount / 100.0));

  return [
    clamp01(cr + (lum - cr) * desatAmt),
    clamp01(cg + (lum - cg) * desatAmt),
    clamp01(cb + (lum - cb) * desatAmt),
  ];
}

// ============================================================================
// 5. Export Watermark 9-Grid Layout & Canvas2D Stamping (Section 4.2)
// ============================================================================

/**
 * Computes watermark edge margin inset: `max(12, round(min(width, height) * 0.035))`.
 */
export function computeWatermarkMargin(width: number, height: number): number {
  const safeW = Number.isFinite(width) ? Math.max(1, width) : 1;
  const safeH = Number.isFinite(height) ? Math.max(1, height) : 1;
  return Math.max(12, Math.round(Math.min(safeW, safeH) * 0.035));
}

/**
 * Scales watermark font size proportionally to the output long edge relative to 1920px:
 * `max(10, round(fontSize * (max(width, height) / 1920)))`.
 */
export function computeWatermarkScaledFontSize(
  fontSize: number,
  width: number,
  height: number
): number {
  const clampedFont = clampWatermarkFontSize(fontSize);
  const safeW = Number.isFinite(width) ? Math.max(1, width) : 1;
  const safeH = Number.isFinite(height) ? Math.max(1, height) : 1;
  const longEdge = Math.max(safeW, safeH);
  return Math.max(10, Math.round(clampedFont * (longEdge / 1920.0)));
}

/**
 * Computes Canvas2D anchor coordinates, text alignment, and bounding-box origin
 * for any of the 9 watermark grid positions.
 */
export function computeWatermarkAnchor(
  pos: WatermarkPosition,
  width: number,
  height: number,
  textWidth: number,
  fontSize: number,
  padding?: number
): WatermarkAnchor {
  const safeW = Number.isFinite(width) ? Math.max(1, width) : 1;
  const safeH = Number.isFinite(height) ? Math.max(1, height) : 1;
  const safeTextW = Number.isFinite(textWidth) ? Math.max(0, textWidth) : 0;
  const safeFont = Number.isFinite(fontSize) ? Math.max(1, fontSize) : 12;
  const pad =
    typeof padding === "number" && Number.isFinite(padding)
      ? Math.max(0, padding)
      : computeWatermarkMargin(safeW, safeH);

  let x: number;
  let left: number;
  let textAlign: CanvasTextAlign;

  if (pos.endsWith("-left")) {
    textAlign = "left";
    x = pad;
    left = pad;
  } else if (pos.endsWith("-right")) {
    textAlign = "right";
    x = safeW - pad;
    left = safeW - pad - safeTextW;
  } else {
    textAlign = "center";
    x = safeW * 0.5;
    left = safeW * 0.5 - safeTextW * 0.5;
  }

  let y: number;
  let top: number;
  let textBaseline: CanvasTextBaseline;

  if (pos.startsWith("top-")) {
    textBaseline = "top";
    y = pad;
    top = pad;
  } else if (pos.startsWith("bottom-")) {
    textBaseline = "bottom";
    y = safeH - pad;
    top = safeH - pad - safeFont;
  } else {
    textBaseline = "middle";
    y = safeH * 0.5;
    top = safeH * 0.5 - safeFont * 0.5;
  }

  return { x, y, left, top, textAlign, textBaseline };
}

/**
 * Stamps a crisp, legible text watermark onto an export Canvas2D context.
 *
 * - Draws in `#ffffff` with a subtle 1px dark drop shadow (`rgba(0,0,0,0.45)`)
 *   scaled by `watermark.opacity / 100`.
 * - Returns `true` when a watermark was stamped, or `false` when disabled/empty.
 */
export function renderWatermarkToCanvas(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  watermark?: Partial<WatermarkOptions> | null
): boolean {
  const clean = clampWatermarkOptions(watermark);
  if (!isWatermarkActive(clean) || width <= 0 || height <= 0) {
    return false;
  }

  const label = clean.text.trim();
  const margin = computeWatermarkMargin(width, height);
  const scaledFontPx = computeWatermarkScaledFontSize(
    clean.fontSize,
    width,
    height
  );
  const alpha = clean.opacity / 100.0;

  ctx.save();
  try {
    ctx.font = `600 ${scaledFontPx}px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif`;
    const measured =
      typeof ctx.measureText === "function" ? ctx.measureText(label).width : 0;
    const textWidth =
      Number.isFinite(measured) && measured > 0
        ? measured
        : label.length * scaledFontPx * 0.55;

    const anchor = computeWatermarkAnchor(
      clean.position,
      width,
      height,
      textWidth,
      scaledFontPx,
      margin
    );

    ctx.textAlign = anchor.textAlign;
    ctx.textBaseline = anchor.textBaseline;

    // 1px dark drop shadow scaled by watermark opacity for legibility on bright skies
    const shadowAlpha = Number((0.45 * alpha).toFixed(4));
    ctx.fillStyle = `rgba(0, 0, 0, ${shadowAlpha})`;
    ctx.fillText(label, anchor.x + 1, anchor.y + 1);

    // Crisp white watermark foreground
    const fgAlpha = Number(alpha.toFixed(4));
    ctx.fillStyle = `rgba(255, 255, 255, ${fgAlpha})`;
    ctx.fillText(label, anchor.x, anchor.y);
  } finally {
    ctx.restore();
  }

  return true;
}

/** Canonical spec alias matching Section 2 / Post-Merge wiring (`drawWatermarkOverlay`). */
export const drawWatermarkOverlay = renderWatermarkToCanvas;

// ============================================================================
// 6. WebGL2 GLSL ES 3.00 Reference Snippet (Drop-in for colorPass.frag.ts)
// ============================================================================

export const LENS_CORRECTIONS_GLSL_SNIPPET = `
// Sprint 06 & v0.30 — Pre-Crop Optical Lens Corrections (Brown-Conrady k1+k2, CA, Vignette, Defringe)
uniform float u_lensDistortion;
uniform float u_lensDistortionK2;
uniform int u_lensConstrainCrop;
uniform float u_imageAspect;
uniform float u_lensChromaticAberration;
uniform vec3 u_lensTcaRed;
uniform vec3 u_lensTcaBlue;
uniform float u_lensDefringe;
uniform float u_lensDefringeGreen;
uniform float u_lensVignette;
uniform vec3 u_lensVignettePoly;

float evalLateralTcaScale(float v, float c, float b, float radius) {
  float r = max(0.0, radius);
  return clamp(v + c * r + b * r * r, 0.95, 1.05);
}

float evalLensPoly(float r2, float k1, float k2) {
  return 1.0 + k1 * r2 + k2 * r2 * r2;
}

float computeLensAutoScaleGlsl(float aspect, float k1, float k2) {
  float a = max(aspect, 0.01);
  float invDiagSq = 1.0 / (a * a + 1.0);
  float ax2 = a * a * invDiagSq;
  float ay2 = invDiagSq;
  float r2Min = min(ax2, ay2);
  float maxPoly = max(evalLensPoly(r2Min, k1, k2), max(evalLensPoly(1.0, k1, k2), evalLensPoly(max(ax2, ay2), k1, k2)));
  maxPoly = max(maxPoly, max(evalLensPoly(ay2 + 0.0625 * ax2, k1, k2), evalLensPoly(ax2 + 0.0625 * ay2, k1, k2)));
  maxPoly = max(maxPoly, max(evalLensPoly(ay2 + 0.25 * ax2, k1, k2), evalLensPoly(ax2 + 0.25 * ay2, k1, k2)));
  maxPoly = max(maxPoly, max(evalLensPoly(ay2 + 0.5625 * ax2, k1, k2), evalLensPoly(ax2 + 0.5625 * ay2, k1, k2)));
  if (abs(k2) > 0.000001) {
    float r2Crit = clamp(-k1 / (2.0 * k2), r2Min, 1.0);
    maxPoly = max(maxPoly, evalLensPoly(r2Crit, k1, k2));
  }
  return 1.0 / max(maxPoly, 0.25);
}

vec2 applyLensDistortionUv(vec2 uv) {
  if (abs(u_lensDistortion) <= 0.0001 && abs(u_lensDistortionK2) <= 0.0001) {
    return clamp(uv, 0.0, 1.0);
  }
  float a = max(u_imageAspect, 0.01);
  float invDiag = inversesqrt(a * a + 1.0);
  vec2 p = (uv - 0.5) * 2.0 * vec2(a * invDiag, invDiag);
  float r2 = dot(p, p);
  float k1 = (clamp(u_lensDistortion, -100.0, 100.0) / 100.0) * 0.30;
  float k2 = (clamp(u_lensDistortionK2, -100.0, 100.0) / 100.0) * 0.14;
  float scale = (u_lensConstrainCrop == 1) ? computeLensAutoScaleGlsl(a, k1, k2) : 1.0;
  float factor = evalLensPoly(r2, k1, k2) * scale;
  return clamp((uv - 0.5) * factor + 0.5, 0.0, 1.0);
}

vec3 sampleLensChromaticAberration(sampler2D img, vec2 uvWarped) {
  if (abs(u_lensChromaticAberration) <= 0.0001) {
    return clamp(texture(img, uvWarped).rgb, 0.0, 1.0);
  }
  float ca = (clamp(u_lensChromaticAberration, -100.0, 100.0) / 100.0) * 0.006;
  vec2 uvR = clamp((uvWarped - 0.5) * (1.0 + ca) + 0.5, 0.0, 1.0);
  vec2 uvB = clamp((uvWarped - 0.5) * (1.0 - ca) + 0.5, 0.0, 1.0);
  float r = texture(img, uvR).r;
  float g = texture(img, uvWarped).g;
  float b = texture(img, uvB).b;
  return clamp(vec3(r, g, b), 0.0, 1.0);
}

vec3 applyLensVignetteStage(vec3 rgb, vec2 preCropUv) {
  vec3 c = clamp(rgb, 0.0, 1.0);
  float vig = clamp(u_lensVignette, -100.0, 100.0);
  if (abs(vig) <= 0.0001) return c;
  float a = max(u_imageAspect, 0.01);
  float invDiag = inversesqrt(a * a + 1.0);
  vec2 p = (preCropUv - 0.5) * 2.0 * vec2(a * invDiag, invDiag);
  float r2 = clamp(dot(p, p), 0.0, 1.0);
  float falloff = 0.35 * r2 + 0.65 * r2 * r2;
  float peak = max(c.r, max(c.g, c.b));
  float rolloff = (vig > 0.0) ? (1.0 - 0.65 * smoothstep(0.75, 0.98, peak)) : 1.0;
  float gain = max(0.1, 1.0 + (vig / 100.0) * 0.65 * falloff * rolloff);
  if (vig > 0.0 && peak > 0.000001) {
    float boosted = peak * gain;
    if (boosted > 0.85) {
      float start = max(peak, 0.85);
      float m = max(0.0, 1.0 - start);
      float u = boosted - start;
      gain = ((m > 0.000001) ? (start + (m * u) / (m + u)) : start) / peak;
    }
  }
  return clamp(c * gain, 0.0, 1.0);
}

vec3 applyLensDefringeStage(vec3 rgb) {
  if (u_lensDefringe <= 0.0001) {
    return rgb;
  }
  float fringe = clamp(min(rgb.r, rgb.b) - rgb.g, 0.0, 1.0);
  if (fringe <= 0.0001) {
    return rgb;
  }
  float lum = 0.2126 * rgb.r + 0.7152 * rgb.g + 0.0722 * rgb.b;
  float desatAmt = clamp(fringe * 3.5 * (clamp(u_lensDefringe, 0.0, 100.0) / 100.0), 0.0, 1.0);
  return clamp(mix(rgb, vec3(lum), desatAmt), 0.0, 1.0);
}
`.trim();
