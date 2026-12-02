/**
 * Sprint 05 — Pure TypeScript Mask Alpha Evaluation & Local Compositing Math
 *
 * Implements docs/sprints/sprint-05.md Section 4 verbatim for exact parity
 * with the WebGL2 Pass 2 fragment shader (Branch B) and Rust export engine (Branch A).
 */

import {
  BrushStrokeSegment,
  MAX_BRUSH_STROKES,
  MAX_MASK_LAYERS,
  MaskAdjustments,
  MaskLayer,
  clampMaskAdjustments,
  clampMaskLayer,
} from "../types/maskTypes";
import {
  applyMaskEdgeAndDensity,
  decodeMaskAlphaMap,
  sampleDecodedAlphaMapBilinear,
} from "./maskAtlasCache";

export { clampMaskAdjustments, clampMaskLayer };

export type RgbTuple = [number, number, number];

function clamp01(value: number): number {
  if (!(value > 0)) return 0;
  return value >= 1 ? 1 : value;
}

function clampRange(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

export function smoothstep(edge0: number, edge1: number, x: number): number {
  const denom = edge1 - edge0;
  if (Math.abs(denom) < 1e-12) {
    return x < edge0 ? 0 : 1;
  }
  const t = clamp01((x - edge0) / denom);
  return t * t * (3.0 - 2.0 * t);
}

export function rec709Luminance(r: number, g: number, b: number): number {
  return 0.2126 * clamp01(r) + 0.7152 * clamp01(g) + 0.0722 * clamp01(b);
}

// ============================================================================
// 4.1 Mask Alpha Evaluation
// ============================================================================

/**
 * Evaluates raw (pre-inversion) Linear Gradient mask alpha at post-crop UV `(u, v)`.
 * Full strength `1.0` at/behind `(startX, startY)`, smooth fade to `0.0` at/past `(endX, endY)`.
 */
export function computeLinearMaskAlpha(
  u: number,
  v: number,
  startX: number,
  startY: number,
  endX: number,
  endY: number
): number {
  const dx = endX - startX;
  const dy = endY - startY;
  const lenSq = Math.max(dx * dx + dy * dy, 1e-6);
  const t = clamp01(((u - startX) * dx + (v - startY) * dy) / lenSq);
  return clamp01(1.0 - smoothstep(0.0, 1.0, t));
}

/**
 * Evaluates raw (pre-inversion) Radial Gradient mask alpha at post-crop UV `(u, v)`.
 * Full strength `1.0` inside core ellipse, smooth fade to `0.0` at `dist = 1.0`.
 */
export function computeRadialMaskAlpha(
  u: number,
  v: number,
  centerX: number,
  centerY: number,
  radiusX: number,
  radiusY: number,
  feather: number
): number {
  const rx = Math.max(radiusX, 0.02);
  const ry = Math.max(radiusY, 0.02);
  const nx = (u - centerX) / rx;
  const ny = (v - centerY) / ry;
  const dist = Math.sqrt(nx * nx + ny * ny);
  const safeFeather = clampRange(feather, 0.0, 100.0);
  const inner = clampRange(1.0 - safeFeather / 100.0, 0.0, 0.999);
  return clamp01(1.0 - smoothstep(inner, 1.0, dist));
}

/**
 * Evaluates raw (pre-inversion) Luminance Range mask alpha for normalized sRGB `(r, g, b)`.
 * Targets `[lumaMin, lumaMax]` in Rec.709 luminance with smooth feather ramps.
 */
export function computeLuminanceMaskAlpha(
  r: number,
  g: number,
  b: number,
  lumaMin: number,
  lumaMax: number,
  feather: number
): number {
  const lum = rec709Luminance(r, g, b);
  const minVal = clamp01(lumaMin);
  const maxVal = Math.max(minVal, clamp01(lumaMax));
  const safeFeather = clampRange(feather, 0.0, 100.0);
  const f = Math.max(0.01, (safeFeather / 100.0) * 0.35);

  const lowRamp =
    minVal <= 0.001
      ? 1.0
      : smoothstep(minVal - f, minVal + f * 0.25, lum);
  const highRamp =
    maxVal >= 0.999
      ? 1.0
      : 1.0 - smoothstep(maxVal - f * 0.25, maxVal + f, lum);

  return clamp01(lowRamp * highRamp);
}

/**
 * Evaluates raw (pre-inversion) Color Range mask alpha for normalized sRGB `(r, g, b)`
 * using exact Spec Section 3.1 circular HSV hue distance + saturation rejection gate.
 */
export function computeColorRangeMaskAlpha(
  r: number,
  g: number,
  b: number,
  colorHue: number,
  colorSatMin: number,
  colorRange: number,
  colorFeather: number
): number {
  const cr = clamp01(r);
  const cg = clamp01(g);
  const cb = clamp01(b);
  const maxC = Math.max(cr, cg, cb);
  const minC = Math.min(cr, cg, cb);
  const delta = maxC - minC;
  const s = maxC > 1e-5 ? delta / maxC : 0.0;

  let h = 0.0;
  if (delta > 1e-5) {
    if (maxC === cr) {
      h = 60.0 * ((cg - cb) / delta + (cg < cb ? 6.0 : 0.0));
    } else if (maxC === cg) {
      h = 60.0 * ((cb - cr) / delta + 2.0);
    } else {
      h = 60.0 * ((cr - cg) / delta + 4.0);
    }
    h = ((h % 360.0) + 360.0) % 360.0;
  }

  const targetHue = ((clampRange(colorHue, 0.0, 360.0) % 360.0) + 360.0) % 360.0;
  const rawDiff = Math.abs(h - targetHue);
  const hueDist = Math.min(rawDiff, 360.0 - rawDiff);

  const halfW = clampRange(colorRange, 5.0, 90.0);
  const fDeg = Math.max(1.0, (clampRange(colorFeather, 0.0, 100.0) / 100.0) * halfW);
  const hueAlpha =
    1.0 - smoothstep(Math.max(0.0, halfW - fDeg * 0.5), halfW + fDeg * 0.5, hueDist);

  const satMin = clamp01(colorSatMin);
  const satRamp = Math.max(0.02, satMin * 0.4 + 0.03);
  const satAlpha =
    satMin <= 0.001
      ? 1.0
      : smoothstep(Math.max(0.0, satMin - satRamp), satMin + satRamp * 0.5, s);

  return clamp01(hueAlpha * satAlpha);
}

/**
 * Evaluates raw (pre-inversion) Capsule-SDF Brush mask alpha at post-crop UV `(u, v)`
 * with aspect ratio `width / max(height, 1)` (Spec §3.2 verbatim).
 */
export function computeBrushMaskAlpha(
  u: number,
  v: number,
  brushStrokes?: readonly BrushStrokeSegment[] | null,
  aspect = 1.0
): number {
  if (!Array.isArray(brushStrokes) || brushStrokes.length === 0) {
    return 0.0;
  }
  const safeAspect = Number.isFinite(aspect) && aspect > 1e-4 ? aspect : 1.0;
  const px = u * safeAspect;
  const py = v;
  let acc = 0.0;
  const count = Math.min(brushStrokes.length, MAX_BRUSH_STROKES);
  for (let i = 0; i < count; i++) {
    const s = brushStrokes[i];
    const ax = s.x0 * safeAspect;
    const ay = s.y0;
    const bx = s.x1 * safeAspect;
    const by = s.y1;
    const pax = px - ax;
    const pay = py - ay;
    const bax = bx - ax;
    const bay = by - ay;
    const h = clamp01((pax * bax + pay * bay) / Math.max(bax * bax + bay * bay, 1e-6));
    const dx = pax - bax * h;
    const dy = pay - bay * h;
    const dist = Math.sqrt(dx * dx + dy * dy);
    const rad = clampRange(s.radius, 0.005, 0.25);
    const inner = rad * clampRange(1.0 - clampRange(s.feather, 0.0, 100.0) / 100.0, 0.0, 0.999);
    const sa =
      (1.0 - smoothstep(inner, Math.max(rad, inner + 1e-4), dist)) *
      (clampRange(s.flow, 1.0, 100.0) / 100.0);
    acc = !s.erase ? clamp01(acc + (1.0 - acc) * sa) : clamp01(acc * (1.0 - sa));
  }
  return clamp01(acc);
}

/**
 * Evaluates full mask alpha in `[0.0, 1.0]` including `enabled` gate and `inverted` flag.
 */
export function computeMaskAlpha(
  mask: MaskLayer,
  u: number,
  v: number,
  rgb: RgbTuple,
  options?: { ignoreDisabled?: boolean; aspect?: number }
): number {
  if (!options?.ignoreDisabled && !mask.enabled) {
    return 0.0;
  }

  let rawAlpha: number;
  switch (mask.type) {
    case "linear":
      rawAlpha = computeLinearMaskAlpha(
        u,
        v,
        mask.startX,
        mask.startY,
        mask.endX,
        mask.endY
      );
      break;
    case "radial":
      rawAlpha = computeRadialMaskAlpha(
        u,
        v,
        mask.centerX,
        mask.centerY,
        mask.radiusX,
        mask.radiusY,
        mask.feather
      );
      break;
    case "luminance":
      rawAlpha = computeLuminanceMaskAlpha(
        rgb[0],
        rgb[1],
        rgb[2],
        mask.lumaMin,
        mask.lumaMax,
        mask.feather
      );
      break;
    case "colorRange":
      rawAlpha = computeColorRangeMaskAlpha(
        rgb[0],
        rgb[1],
        rgb[2],
        mask.colorHue,
        mask.colorSatMin,
        mask.colorRange,
        mask.colorFeather
      );
      break;
    case "brush":
      rawAlpha = computeBrushMaskAlpha(u, v, mask.brushStrokes, options?.aspect ?? 1.0);
      break;
    case "alphaMap": {
      const decoded = decodeMaskAlphaMap(mask.alphaMap);
      let acc = applyMaskEdgeAndDensity(
        sampleDecodedAlphaMapBilinear(decoded, u, v),
        mask.refineEdge ?? 0,
        100
      );
      if (Array.isArray(mask.brushStrokes) && mask.brushStrokes.length > 0) {
        const safeAspect = Number.isFinite(options?.aspect ?? 1) && (options?.aspect ?? 1) > 1e-4 ? (options?.aspect ?? 1) : 1.0;
        const px = u * safeAspect;
        const py = v;
        const count = Math.min(mask.brushStrokes.length, MAX_BRUSH_STROKES);
        for (let i = 0; i < count; i++) {
          const s = mask.brushStrokes[i];
          const ax = s.x0 * safeAspect;
          const ay = s.y0;
          const bx = s.x1 * safeAspect;
          const by = s.y1;
          const pax = px - ax;
          const pay = py - ay;
          const bax = bx - ax;
          const bay = by - ay;
          const h = clamp01((pax * bax + pay * bay) / Math.max(bax * bax + bay * bay, 1e-6));
          const dx = pax - bax * h;
          const dy = pay - bay * h;
          const dist = Math.sqrt(dx * dx + dy * dy);
          const rad = clampRange(s.radius, 0.005, 0.25);
          const inner = rad * clampRange(1.0 - clampRange(s.feather, 0.0, 100.0) / 100.0, 0.0, 0.999);
          const sa =
            (1.0 - smoothstep(inner, Math.max(rad, inner + 1e-4), dist)) *
            (clampRange(s.flow, 1.0, 100.0) / 100.0);
          acc = !s.erase ? clamp01(acc + (1.0 - acc) * sa) : clamp01(acc * (1.0 - sa));
        }
      }
      rawAlpha = acc;
      break;
    }
    default:
      rawAlpha = 0.0;
      break;
  }

  let alpha = mask.inverted ? 1.0 - rawAlpha : rawAlpha;
  const inter = mask.intersect;
  if (inter && alpha > 0.001) {
    if (inter.mode === "luminance") {
      alpha *= computeLuminanceMaskAlpha(rgb[0], rgb[1], rgb[2], inter.lumaMin, inter.lumaMax, inter.feather);
    } else if (inter.mode === "colorRange") {
      alpha *= computeColorRangeMaskAlpha(rgb[0], rgb[1], rgb[2], inter.colorHue, inter.colorSatMin, inter.colorRange, inter.feather);
    }
  }
  const density = mask.density ?? 100;
  if (density < 99.999) {
    alpha *= clamp01(density / 100.0);
  }
  return clamp01(alpha);
}

/**
 * Spec Section 4.1 canonical alias for `computeMaskAlpha`.
 */
export function evaluateMaskAlpha(
  mask: MaskLayer,
  u: number,
  v: number,
  rgb: RgbTuple
): number {
  return computeMaskAlpha(mask, u, v, rgb);
}

// ============================================================================
// 4.2 Per-Mask Local Adjustments & Multi-Layer Compositing
// ============================================================================

/**
 * Applies a single mask's local adjustments to normalized sRGB `rgb` using the
 * exact Sprint 1/3/4 color stage formulas (Section 4.2):
 *   White Balance -> Exposure -> Contrast -> Highlights & Shadows ->
 *   Saturation -> Local Clarity & Sharpness (when neighborhood blur sample is provided).
 */
export function applyLocalMaskAdjustments(
  rgb: RgbTuple,
  rawAdjustments: Partial<MaskAdjustments>,
  blurRgb?: RgbTuple
): RgbTuple {
  const adj = clampMaskAdjustments(rawAdjustments);

  let r = clamp01(rgb[0]);
  let g = clamp01(rgb[1]);
  let b = clamp01(rgb[2]);

  // 1. White Balance (temperature, tint in [-100, 100])
  if (adj.temperature !== 0 || adj.tint !== 0) {
    const t = adj.temperature / 100.0;
    const gShift = adj.tint / 100.0;
    r *= 1.0 + t * 0.25 + gShift * 0.05;
    g *= 1.0 - gShift * 0.2;
    b *= 1.0 - t * 0.25 + gShift * 0.05;
  }

  // 2. Exposure ([-4.0, 4.0] EV) in gamma 2.2 space:
  // pow(pow(max(c, 0), 2.2) * pow(2, exposure), 1/2.2) === max(c, 0) * 2^(exposure / 2.2)
  if (adj.exposure !== 0) {
    const expGain = Math.pow(2.0, adj.exposure / 2.2);
    r = clamp01((r > 0 ? r : 0) * expGain);
    g = clamp01((g > 0 ? g : 0) * expGain);
    b = clamp01((b > 0 ? b : 0) * expGain);
  } else {
    r = clamp01(r);
    g = clamp01(g);
    b = clamp01(b);
  }

  // 3. Contrast ([-100, 100])
  if (adj.contrast !== 0) {
    const slope = 1.0 + adj.contrast / 200.0;
    r = clamp01((r - 0.5) * slope + 0.5);
    g = clamp01((g - 0.5) * slope + 0.5);
    b = clamp01((b - 0.5) * slope + 0.5);
  }

  // 4. Highlights & Shadows ([-100, 100])
  if (adj.highlights !== 0 || adj.shadows !== 0) {
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const shadowMask = (1.0 - lum) * (1.0 - lum);
    const highlightMask = lum * lum;
    const delta =
      (adj.shadows / 100.0) * 0.45 * shadowMask +
      (adj.highlights / 100.0) * 0.45 * highlightMask;
    r = clamp01(r + delta);
    g = clamp01(g + delta);
    b = clamp01(b + delta);
  }

  // 5. Saturation ([-100, 100])
  if (adj.saturation !== 0) {
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const satScale = 1.0 + adj.saturation / 100.0;
    r = clamp01(lum + (r - lum) * satScale);
    g = clamp01(lum + (g - lum) * satScale);
    b = clamp01(lum + (b - lum) * satScale);
  }

  // 6. Local Clarity & Sharpness (high-pass tap when blur sample is supplied)
  if (blurRgb) {
    const blurR = clamp01(blurRgb[0]);
    const blurG = clamp01(blurRgb[1]);
    const blurB = clamp01(blurRgb[2]);

    if (adj.clarity !== 0) {
      const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      const midMask = 4.0 * lum * (1.0 - lum);
      const gain = (adj.clarity / 100.0) * 0.85 * midMask;
      r = clamp01(r + (r - blurR) * gain);
      g = clamp01(g + (g - blurG) * gain);
      b = clamp01(b + (b - blurB) * gain);
    }

    if (adj.sharpness > 0) {
      const gain = (adj.sharpness / 100.0) * 1.2;
      r = clamp01(r + (r - blurR) * gain);
      g = clamp01(g + (g - blurG) * gain);
      b = clamp01(b + (b - blurB) * gain);
    }
  }

  return [clamp01(r), clamp01(g), clamp01(b)];
}

/**
 * Composites up to `MAX_MASK_LAYERS` (8) masks sequentially onto normalized sRGB `rgb`
 * at post-crop UV `(u, v)`.
 */
export function applyMaskLayersToPixel(
  rgb: RgbTuple,
  u: number,
  v: number,
  masks: readonly MaskLayer[],
  blurRgb?: RgbTuple
): RgbTuple {
  const baseRgb: RgbTuple = [clamp01(rgb[0]), clamp01(rgb[1]), clamp01(rgb[2])];
  let r = baseRgb[0];
  let g = baseRgb[1];
  let b = baseRgb[2];

  const count = Math.min(masks.length, MAX_MASK_LAYERS);
  for (let i = 0; i < count; i++) {
    const mask = masks[i];
    const alpha = computeMaskAlpha(mask, u, v, baseRgb);
    if (alpha <= 0.001) {
      continue;
    }
    const [adjR, adjG, adjB] = applyLocalMaskAdjustments(
      [r, g, b],
      mask.adjustments,
      blurRgb
    );
    r = r + (adjR - r) * alpha;
    g = g + (adjG - g) * alpha;
    b = b + (adjB - b) * alpha;
  }

  return [clamp01(r), clamp01(g), clamp01(b)];
}

// ============================================================================
// 4.3 Display-Only Ruby-Red Mask Overlay
// ============================================================================

/**
 * Blends the display-only ruby-red mask overlay (`vec3(0.90, 0.18, 0.18)` at `0.55 * alpha`).
 */
export function applyMaskOverlayTint(
  rgb: RgbTuple,
  activeMask: MaskLayer | null | undefined,
  u: number,
  v: number
): RgbTuple {
  const r = clamp01(rgb[0]);
  const g = clamp01(rgb[1]);
  const b = clamp01(rgb[2]);
  if (!activeMask) {
    return [r, g, b];
  }
  const overlayAlpha = computeMaskAlpha(activeMask, u, v, [r, g, b]);
  if (overlayAlpha <= 0.001) {
    return [r, g, b];
  }
  const weight = 0.55 * overlayAlpha;
  return [
    clamp01(r + (0.9 - r) * weight),
    clamp01(g + (0.18 - g) * weight),
    clamp01(b + (0.18 - b) * weight),
  ];
}
