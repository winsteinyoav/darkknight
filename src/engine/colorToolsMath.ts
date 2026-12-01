/**
 * Sprint 03 / S4.5 — Color Tools Pipeline Math (Deduplicated Wrapper)
 *
 * Delegates all core pixel math (Tone Curve, RGB<->HSL, 8-Channel HSL Mixer,
 * Dehaze, Clarity, Post-Crop Vignette) directly to the canonical single-source
 * implementation in `src/engine/colorPipeline.ts` so zero math drift exists.
 */

import {
  HslSettings,
  ParametricCurveSettings,
  hasHslEdits,
} from "../types/colorTools";
import {
  applyClarityToRgb,
  applyDehazeToRgb,
  applyHslToRgb,
  applyToneCurveChannel,
  applyVignetteToRgb,
  hslToRgb as canonicalHslToRgb,
  rgbToHsl as canonicalRgbToHsl,
} from "./colorPipeline";

export type RgbTuple = [number, number, number];

export interface ToneCurvePoint {
  x: number;
  y: number;
}

// ============================================================================
// Stage C — Parametric 4-Zone Tone Curve
// ============================================================================

export function evaluateParametricCurve(
  x: number,
  curve: ParametricCurveSettings
): number {
  return applyToneCurveChannel(
    x,
    curve.curveShadows,
    curve.curveDarks,
    curve.curveLights,
    curve.curveHighlights
  );
}

export function applyParametricCurveToRgb(
  r: number,
  g: number,
  b: number,
  curve: ParametricCurveSettings
): RgbTuple {
  return [
    evaluateParametricCurve(r, curve),
    evaluateParametricCurve(g, curve),
    evaluateParametricCurve(b, curve),
  ];
}

export function sampleToneCurvePoints(
  curve: ParametricCurveSettings,
  steps = 64
): ToneCurvePoint[] {
  const safeSteps = Math.max(2, Math.floor(steps));
  const points: ToneCurvePoint[] = new Array(safeSteps + 1);
  for (let i = 0; i <= safeSteps; i++) {
    const x = i / safeSteps;
    points[i] = {
      x,
      y: evaluateParametricCurve(x, curve),
    };
  }
  return points;
}

export function buildToneCurveSvgPath(
  curve: ParametricCurveSettings,
  width = 220,
  height = 140,
  padX = 10,
  padY = 10,
  steps = 64
): string {
  const plotW = width - padX * 2;
  const plotH = height - padY * 2;
  const pts = sampleToneCurvePoints(curve, steps);
  const parts: string[] = new Array(pts.length);

  for (let i = 0; i < pts.length; i++) {
    const px = padX + pts[i].x * plotW;
    const py = padY + (1 - pts[i].y) * plotH;
    parts[i] = `${i === 0 ? "M" : "L"}${px.toFixed(2)},${py.toFixed(2)}`;
  }
  return parts.join(" ");
}

// ============================================================================
// Stage D — 8-Channel HSL / Color Mixer (Re-exported from colorPipeline.ts)
// ============================================================================

export const rgbToHsl: (r: number, g: number, b: number) => RgbTuple =
  canonicalRgbToHsl;

export const hslToRgb: (h: number, s: number, l: number) => RgbTuple =
  canonicalHslToRgb;

export function applyHslMixer(
  r: number,
  g: number,
  b: number,
  hsl: HslSettings
): RgbTuple {
  if (!hasHslEdits(hsl)) {
    const cr = r > 0 ? (r < 1 ? r : 1) : 0;
    const cg = g > 0 ? (g < 1 ? g : 1) : 0;
    const cb = b > 0 ? (b < 1 ? b : 1) : 0;
    return [cr, cg, cb];
  }
  return applyHslToRgb(r, g, b, hsl);
}

// ============================================================================
// Stage E — Dehaze & Clarity, Stage F — Post-Crop Vignette
// ============================================================================

export const applyDehaze: (
  r: number,
  g: number,
  b: number,
  dehaze: number
) => RgbTuple = applyDehazeToRgb;

export const applyClarity: (
  r: number,
  g: number,
  b: number,
  blurR: number,
  blurG: number,
  blurB: number,
  clarity: number
) => RgbTuple = applyClarityToRgb;

export const applyVignette: (
  r: number,
  g: number,
  b: number,
  u: number,
  v: number,
  vignette: number
) => RgbTuple = applyVignetteToRgb;
