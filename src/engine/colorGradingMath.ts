/**
 * Sprint 04 / S4.5 — Color Grading, Sharpness & Film Grain Math (Deduplicated Wrapper)
 *
 * Delegates canonical Split Toning, Sharpness, and Deterministic Film Grain math
 * directly to `src/engine/colorPipeline.ts` so zero duplicate implementations exist.
 */

import {
  SplitToningSettings,
  clampBalance,
  clampGrainSize,
  clampPercent,
  formatExportFilename,
} from "../types/studioExport";
import {
  applySplitToningToRgb,
  applyUnsharpMaskBuffer as canonicalUnsharpMaskBuffer,
  applyUnsharpMaskChannel as canonicalUnsharpMaskChannel,
  applyUnsharpMaskRgb as canonicalUnsharpMaskRgb,
  deterministicGrainNoise as canonicalDeterministicGrainNoise,
  hueToTintRgb as canonicalHueToTintRgb,
} from "./colorPipeline";

export { formatExportFilename };

export type RgbTuple = [number, number, number];

function clamp01(v: number): number {
  if (!(v > 0)) return 0;
  return v >= 1 ? 1 : v;
}

export const hueToTintRgb: (hueDeg: number) => RgbTuple = canonicalHueToTintRgb;

// ============================================================================
// 1. Color Grading (Split Toning)
// ============================================================================

export interface ThreeWayColorGradingParams extends SplitToningSettings {
  splitMidtoneHue?: number;
  splitMidtoneSat?: number;
  splitShadowLum?: number;
  splitMidtoneLum?: number;
  splitHighlightLum?: number;
  splitBlending?: number;
}

export function applySplitToning(
  r: number,
  g: number,
  b: number,
  grading: ThreeWayColorGradingParams
): RgbTuple {
  return applySplitToningToRgb(
    r,
    g,
    b,
    grading.splitHighlightHue,
    clampPercent(grading.splitHighlightSat),
    grading.splitShadowHue,
    clampPercent(grading.splitShadowSat),
    clampBalance(grading.splitBalance),
    grading.splitMidtoneHue ?? 0,
    clampPercent(grading.splitMidtoneSat ?? 0),
    clampBalance(grading.splitShadowLum ?? 0),
    clampBalance(grading.splitMidtoneLum ?? 0),
    clampBalance(grading.splitHighlightLum ?? 0),
    grading.splitBlending === undefined ? 50 : clampPercent(grading.splitBlending)
  );
}

// ============================================================================
// 2. Sharpness (1px Unsharp Mask)
// ============================================================================

export const applyUnsharpMaskChannel = canonicalUnsharpMaskChannel;
export const applyUnsharpMaskRgb: (
  r: number,
  g: number,
  b: number,
  blurR: number,
  blurG: number,
  blurB: number,
  sharpness: number
) => RgbTuple = canonicalUnsharpMaskRgb;
export const applyUnsharpMaskBuffer = canonicalUnsharpMaskBuffer;

// ============================================================================
// 3. Deterministic Film Grain
// ============================================================================

export const deterministicGrainNoise = canonicalDeterministicGrainNoise;

export function applyDeterministicGrain(
  r: number,
  g: number,
  b: number,
  x: number,
  y: number,
  amount: number,
  size = 1
): RgbTuple {
  const cr = clamp01(r);
  const cg = clamp01(g);
  const cb = clamp01(b);

  const clampedAmount = clampPercent(amount);
  if (clampedAmount <= 1e-6) {
    return [cr, cg, cb];
  }

  const safeX = Number.isFinite(x) ? x : 0;
  const safeY = Number.isFinite(y) ? y : 0;

  let px: number;
  let py: number;
  if (size <= 1) {
    px = Math.floor(safeX);
    py = Math.floor(safeY);
  } else {
    const clampedSize = clampGrainSize(size);
    const cellSize = 1.0 + ((clampedSize - 1.0) / 99.0) * 3.0;
    px = Math.floor(safeX / cellSize);
    py = Math.floor(safeY / cellSize);
  }

  const n = canonicalDeterministicGrainNoise(px, py);
  const lum = 0.2126 * cr + 0.7152 * cg + 0.0722 * cb;
  const lumMask = 0.35 + 0.65 * (4.0 * lum * (1.0 - lum));
  const delta = n * (clampedAmount / 100.0) * 0.14 * lumMask;

  return [clamp01(cr + delta), clamp01(cg + delta), clamp01(cb + delta)];
}

// ============================================================================
// 4. WebGL2 GLSL ES 3.00 Reference Snippet (Preserved Export)
// ============================================================================

export const COLOR_GRADING_GLSL_SNIPPET = `
// Sprint 04 & D10 — 3-Way Color Grading, Sharpness & Film Grain
uniform float u_splitHighlightHue;
uniform float u_splitHighlightSat;
uniform float u_splitMidtoneHue;
uniform float u_splitMidtoneSat;
uniform float u_splitShadowHue;
uniform float u_splitShadowSat;
uniform float u_splitBalance;
uniform float u_splitShadowLum;
uniform float u_splitMidtoneLum;
uniform float u_splitHighlightLum;
uniform float u_splitBlending;
uniform float u_sharpness;
uniform float u_grainAmount;

vec3 applySplitToningStage(vec3 rgb) {
  if (
    u_splitHighlightSat <= 0.0001 && u_splitShadowSat <= 0.0001 && u_splitMidtoneSat <= 0.0001
    && abs(u_splitShadowLum) <= 0.0001 && abs(u_splitMidtoneLum) <= 0.0001 && abs(u_splitHighlightLum) <= 0.0001
  ) {
    return rgb;
  }
  float lum = 0.2126 * rgb.r + 0.7152 * rgb.g + 0.0722 * rgb.b;
  float pivot = clamp(0.5 - (clamp(u_splitBalance, -100.0, 100.0) / 100.0) * 0.35, 0.15, 0.85);
  float halfSpan = 0.05 + (clamp(u_splitBlending, 0.0, 100.0) / 100.0) * 0.40;
  float lo = max(0.0, pivot - halfSpan);
  float hi = pivot + halfSpan;
  float shadowWeight = 1.0 - smoothstep(lo, hi, lum);
  float highlightWeight = 1.0 - shadowWeight;
  float midtoneWeight = clamp(4.0 * shadowWeight * highlightWeight, 0.0, 1.0);

  vec3 shadowTintRgb = hslToRgb(vec3(u_splitShadowHue, 1.0, 0.5));
  vec3 highlightTintRgb = hslToRgb(vec3(u_splitHighlightHue, 1.0, 0.5));
  vec3 midtoneTintRgb = hslToRgb(vec3(u_splitMidtoneHue, 1.0, 0.5));

  if (u_splitShadowSat > 0.0001) {
    float sMix = (clamp(u_splitShadowSat, 0.0, 100.0) / 100.0) * 0.45 * shadowWeight;
    rgb = mix(rgb, rgb * (0.65 + 0.70 * shadowTintRgb), sMix);
  }
  if (u_splitHighlightSat > 0.0001) {
    float hMix = (clamp(u_splitHighlightSat, 0.0, 100.0) / 100.0) * 0.45 * highlightWeight;
    rgb = mix(rgb, mix(rgb, highlightTintRgb, 0.45), hMix);
  }
  if (u_splitMidtoneSat > 0.0001) {
    float mMix = (clamp(u_splitMidtoneSat, 0.0, 100.0) / 100.0) * 0.45 * midtoneWeight;
    rgb = mix(rgb, mix(rgb, midtoneTintRgb, 0.40), mMix);
  }
  if (abs(u_splitShadowLum) > 0.0001 || abs(u_splitMidtoneLum) > 0.0001 || abs(u_splitHighlightLum) > 0.0001) {
    float lumDelta = (u_splitShadowLum / 100.0) * 0.22 * shadowWeight
                   + (u_splitMidtoneLum / 100.0) * 0.22 * midtoneWeight
                   + (u_splitHighlightLum / 100.0) * 0.22 * highlightWeight;
    rgb = clamp(rgb + vec3(lumDelta), 0.0, 1.0);
  } else {
    rgb = clamp(rgb, 0.0, 1.0);
  }
  return rgb;
}

vec3 applySharpnessStage(vec3 rgb, vec3 blur1px) {
  if (u_sharpness <= 0.0001) {
    return rgb;
  }
  float gain = (clamp(u_sharpness, 0.0, 100.0) / 100.0) * 1.2;
  return clamp(rgb + (rgb - blur1px) * gain, 0.0, 1.0);
}

vec3 applyFilmGrainStage(vec3 rgb, vec2 pixelCoord) {
  if (u_grainAmount <= 0.0001) {
    return rgb;
  }
  vec2 p = max(vec2(0.0), floor(pixelCoord));
  uint h = uint(p.x) * 374761393u + uint(p.y) * 668265263u;
  h = (h ^ (h >> 13u)) * 1274126177u;
  h = h ^ (h >> 16u);
  float n = (float(h & 0x00FFFFFFu) / 16777216.0) * 2.0 - 1.0;
  float lum = 0.2126 * rgb.r + 0.7152 * rgb.g + 0.0722 * rgb.b;
  float lumMask = 0.35 + 0.65 * (4.0 * lum * (1.0 - lum));
  float delta = n * (clamp(u_grainAmount, 0.0, 100.0) / 100.0) * 0.14 * lumMask;
  return clamp(rgb + vec3(delta), 0.0, 1.0);
}
`.trim();
