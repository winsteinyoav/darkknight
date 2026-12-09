/**
 * Sprint 05 — Local Adjustments & Selective Masking Types
 *
 * Delegates canonical mask schemas and clamping helpers to `src/types/darkknight.ts`
 * while providing panel slider specs and geometry patch types.
 */

export {
  DEFAULT_MASK_ADJUSTMENTS,
  DEFAULT_MASK_INTERSECT,
  MAX_ALPHA_MAP_DIM,
  MAX_BRUSH_STROKES,
  MAX_MASK_LAYERS,
  MAX_SUB_MASKS,
  clampBrushStrokeSegment,
  clampBrushStrokes,
  clampMaskAdjustments,
  clampMaskAlphaMap,
  clampMaskIntersect,
  clampMaskLayer,
  clampMaskSubComponent,
  clampMaskSubMasks,
  createDefaultMaskAdjustments,
  createDefaultMaskIntersect,
  createDefaultMaskLayer,
  createDefaultSubMask,
  formatMaskAdjustmentValue,
  generateMaskId,
  hasMaskAdjustments,
} from "./darkknight";
export type {
  BrushStrokeSegment,
  MaskAdjustmentKey,
  MaskAdjustments,
  MaskAlphaMap,
  MaskBooleanOp,
  MaskIntersectConfig,
  MaskIntersectMode,
  MaskLayer,
  MaskSubComponent,
  MaskSubComponentType,
  MaskType,
} from "./darkknight";
import type { MaskAdjustmentKey, MaskLayer, MaskType } from "./darkknight";
import { clampNumber, cleanZero } from "./editsPrimitives";

export type MaskGeometryPatch = Partial<
  Pick<
    MaskLayer,
    | "feather"
    | "startX"
    | "startY"
    | "endX"
    | "endY"
    | "centerX"
    | "centerY"
    | "radiusX"
    | "radiusY"
    | "lumaMin"
    | "lumaMax"
    | "colorHue"
    | "colorSatMin"
    | "colorRange"
    | "colorFeather"
    | "brushStrokes"
    | "alphaMap"
    | "density"
    | "refineEdge"
    | "intersect"
    | "subMasks"
  >
>;

export interface MaskAdjustmentSpec {
  key: MaskAdjustmentKey;
  label: string;
  group: "Tone" | "White Balance" | "Color" | "Presence" | "Detail";
  min: number;
  max: number;
  step: number;
  decimals: number;
  defaultValue: number;
  trackClass?: string;
}

export const MASK_ADJUSTMENT_SPECS: readonly MaskAdjustmentSpec[] = [
  { key: "exposure", label: "Exposure", group: "Tone", min: -4.0, max: 4.0, step: 0.05, decimals: 2, defaultValue: 0 },
  { key: "contrast", label: "Contrast", group: "Tone", min: -100, max: 100, step: 1, decimals: 0, defaultValue: 0 },
  { key: "highlights", label: "Highlights", group: "Tone", min: -100, max: 100, step: 1, decimals: 0, defaultValue: 0 },
  { key: "shadows", label: "Shadows", group: "Tone", min: -100, max: 100, step: 1, decimals: 0, defaultValue: 0 },
  { key: "whites", label: "Whites", group: "Tone", min: -100, max: 100, step: 1, decimals: 0, defaultValue: 0 },
  { key: "blacks", label: "Blacks", group: "Tone", min: -100, max: 100, step: 1, decimals: 0, defaultValue: 0 },
  { key: "temperature", label: "Temp", group: "White Balance", min: -100, max: 100, step: 1, decimals: 0, defaultValue: 0, trackClass: "slider-track-temperature" },
  { key: "tint", label: "Tint", group: "White Balance", min: -100, max: 100, step: 1, decimals: 0, defaultValue: 0, trackClass: "slider-track-tint" },
  { key: "hueShift", label: "Hue", group: "Color", min: -180, max: 180, step: 1, decimals: 0, defaultValue: 0 },
  { key: "vibrance", label: "Vibrance", group: "Color", min: -100, max: 100, step: 1, decimals: 0, defaultValue: 0 },
  { key: "saturation", label: "Saturation", group: "Color", min: -100, max: 100, step: 1, decimals: 0, defaultValue: 0 },
  { key: "texture", label: "Texture", group: "Presence", min: -100, max: 100, step: 1, decimals: 0, defaultValue: 0 },
  { key: "clarity", label: "Clarity", group: "Presence", min: -100, max: 100, step: 1, decimals: 0, defaultValue: 0 },
  { key: "dehaze", label: "Dehaze", group: "Presence", min: -100, max: 100, step: 1, decimals: 0, defaultValue: 0 },
  { key: "sharpness", label: "Sharpness", group: "Detail", min: 0, max: 100, step: 1, decimals: 0, defaultValue: 0 },
  { key: "denoise", label: "Denoise", group: "Detail", min: 0, max: 100, step: 1, decimals: 0, defaultValue: 0 },
] as const;

export const MASK_TYPE_LABELS: Readonly<Record<MaskType, string>> =
  Object.freeze({
    linear: "Linear Gradient",
    radial: "Radial Gradient",
    luminance: "Luminance Range",
    colorRange: "Color Range",
    brush: "Brush",
    alphaMap: "AI Mask",
  });

export const DEFAULT_RADIAL_FEATHER = 50;
export const DEFAULT_LUMINANCE_FEATHER = 30;
export const DEFAULT_LINEAR_FEATHER = 50;
export const DEFAULT_LUMA_MIN = 0.55;
export const DEFAULT_LUMA_MAX = 1.0;
export const DEFAULT_COLOR_HUE = 210;
export const DEFAULT_COLOR_SAT_MIN = 0.15;
export const DEFAULT_COLOR_RANGE = 30;
export const DEFAULT_COLOR_FEATHER = 40;
export const DEFAULT_BRUSH_RADIUS = 0.06;
export const DEFAULT_BRUSH_FEATHER = 50;
export const DEFAULT_BRUSH_FLOW = 100;

export function clampMaskAdjustmentValue(
  key: MaskAdjustmentKey,
  value: number
): number {
  if (key === "exposure") return cleanZero(clampNumber(value, -4.0, 4.0, 0), 100);
  if (key === "sharpness" || key === "denoise") return cleanZero(clampNumber(value, 0, 100, 0), 100);
  if (key === "hueShift") return cleanZero(clampNumber(value, -180, 180, 0), 100);
  return cleanZero(clampNumber(value, -100, 100, 0), 100);
}
