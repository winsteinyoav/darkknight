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
// 2. Radial Chromatic Aberration (Section 4.1.2)
// ============================================================================

/**
 * Computes per-channel UV sample coordinates for radial Chromatic Aberration correction.
 *
 * - Red is sampled at `(uv - 0.5) * (1 + ca) + 0.5`
 * - Green is sampled at `uv`
 * - Blue is sampled at `(uv - 0.5) * (1 - ca) + 0.5`
 * where `ca = (lensChromaticAberration / 100) * 0.006`.
 */
export function computeChromaticAberrationUvs(
  u: number,
  v: number,
  lensChromaticAberration: number
): ChromaticAberrationUvs {
  const gu = clamp01(Number.isFinite(u) ? u : 0.5);
  const gv = clamp01(Number.isFinite(v) ? v : 0.5);
  const caSlider = clampLensSigned100(lensChromaticAberration);

  if (Math.abs(caSlider) <= 1e-6) {
    return {
      r: [gu, gv],
      g: [gu, gv],
      b: [gu, gv],
    };
  }

  const ca = (caSlider / 100.0) * 0.006;
  const uvR: UvTuple = [
    clamp01((gu - 0.5) * (1.0 + ca) + 0.5),
    clamp01((gv - 0.5) * (1.0 + ca) + 0.5),
  ];
  const uvB: UvTuple = [
    clamp01((gu - 0.5) * (1.0 - ca) + 0.5),
    clamp01((gv - 0.5) * (1.0 - ca) + 0.5),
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

// ============================================================================
// 4. Purple/Magenta Defringe (Section 4.1.4)
// ============================================================================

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
uniform float u_lensDefringe;
uniform float u_lensVignette;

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
