/**
 * Sprint 03 — Color Tools Types & Defaults
 *
 * Delegates canonical HSL types, defaults, and edit-detection helpers to
 * `src/types/darkknight.ts` while providing UI slider metadata.
 */

export {
  hasEffectsEdits,
  hasHslEdits,
} from "./darkknight";
export type {
  HslAdjustments,
  HslBandValues,
  HslChannel,
  HslColorBand,
} from "./darkknight";

import {
  DEFAULT_HSL_ADJUSTMENTS,
  HSL_COLOR_BANDS,
  HslAdjustments,
  HslBandValues,
  HslChannel,
  HslColorBand,
  createDefaultHslAdjustments,
  hasEffectsEdits,
  hasHslEdits,
} from "./darkknight";
import { cleanZero } from "./editsPrimitives";

export type HslBandKey = HslColorBand;
export type HslSettings = HslAdjustments;

export type ParametricCurveKey =
  | "curveHighlights"
  | "curveLights"
  | "curveDarks"
  | "curveShadows";

export interface ParametricCurveSettings {
  curveHighlights: number;
  curveLights: number;
  curveDarks: number;
  curveShadows: number;
}

export type EffectsKey = "clarity" | "dehaze" | "vignette";

export interface EffectsSettings {
  clarity: number;
  dehaze: number;
  vignette: number;
}

export interface ColorToolsSlice
  extends ParametricCurveSettings,
    EffectsSettings {
  hsl: HslSettings;
}

export type ColorToolsPatch = Partial<Omit<ColorToolsSlice, "hsl">> & {
  hsl?: HslSettings;
};

export interface HslBandMeta {
  key: HslBandKey;
  label: string;
  swatch: string;
  centerHue: number;
}

export const HSL_BANDS: readonly HslBandMeta[] = Object.freeze([
  { key: "red", label: "Red", swatch: "#e04848", centerHue: 0 },
  { key: "orange", label: "Orange", swatch: "#e08a38", centerHue: 30 },
  { key: "yellow", label: "Yellow", swatch: "#d9c83c", centerHue: 60 },
  { key: "green", label: "Green", swatch: "#4cb866", centerHue: 120 },
  { key: "aqua", label: "Aqua", swatch: "#3cb8c4", centerHue: 180 },
  { key: "blue", label: "Blue", swatch: "#4a89dc", centerHue: 240 },
  { key: "purple", label: "Purple", swatch: "#8a5cd9", centerHue: 275 },
  { key: "magenta", label: "Magenta", swatch: "#d455a8", centerHue: 315 },
]);

export const HSL_BAND_KEYS: readonly HslBandKey[] = HSL_COLOR_BANDS;

export interface CurveSliderMeta {
  key: ParametricCurveKey;
  label: string;
  centerX: number;
  rangeMin: number;
  rangeMax: number;
}

export const PARAMETRIC_CURVE_SLIDERS: readonly CurveSliderMeta[] =
  Object.freeze([
    { key: "curveHighlights", label: "Highlights", centerX: 0.85, rangeMin: 0.75, rangeMax: 1.0 },
    { key: "curveLights", label: "Lights", centerX: 0.62, rangeMin: 0.5, rangeMax: 0.75 },
    { key: "curveDarks", label: "Darks", centerX: 0.38, rangeMin: 0.25, rangeMax: 0.5 },
    { key: "curveShadows", label: "Shadows", centerX: 0.15, rangeMin: 0.0, rangeMax: 0.25 },
  ]);

export interface EffectsSliderMeta {
  key: EffectsKey;
  label: string;
  hint: string;
}

export const EFFECTS_SLIDERS: readonly EffectsSliderMeta[] = Object.freeze([
  { key: "clarity", label: "Clarity", hint: "Midtone local contrast" },
  { key: "dehaze", label: "Dehaze", hint: "Atmospheric haze & depth" },
  { key: "vignette", label: "Post-Crop Vignette", hint: "Negative darkens edges, positive brightens" },
]);

export const DEFAULT_HSL_BAND: Readonly<HslBandValues> = Object.freeze({
  h: 0,
  s: 0,
  l: 0,
});

export const DEFAULT_HSL_SETTINGS: Readonly<HslSettings> =
  DEFAULT_HSL_ADJUSTMENTS;

export const DEFAULT_CURVE_SETTINGS: Readonly<ParametricCurveSettings> =
  Object.freeze({ curveHighlights: 0, curveLights: 0, curveDarks: 0, curveShadows: 0 });

export const DEFAULT_EFFECTS_SETTINGS: Readonly<EffectsSettings> =
  Object.freeze({ clarity: 0, dehaze: 0, vignette: 0 });

export const DEFAULT_COLOR_TOOLS_SLICE: Readonly<ColorToolsSlice> =
  Object.freeze({
    ...DEFAULT_CURVE_SETTINGS,
    ...DEFAULT_EFFECTS_SETTINGS,
    hsl: DEFAULT_HSL_SETTINGS,
  });

export const createDefaultHslSettings = createDefaultHslAdjustments;

export function createDefaultCurveSettings(): ParametricCurveSettings {
  return { ...DEFAULT_CURVE_SETTINGS };
}

export function createDefaultEffectsSettings(): EffectsSettings {
  return { ...DEFAULT_EFFECTS_SETTINGS };
}

export function createDefaultColorToolsSlice(): ColorToolsSlice {
  return {
    ...DEFAULT_CURVE_SETTINGS,
    ...DEFAULT_EFFECTS_SETTINGS,
    hsl: createDefaultHslSettings(),
  };
}

export function clampSigned100(value: number | undefined | null): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return cleanZero(Math.min(100, Math.max(-100, value)), 100);
}

export function clampHslBand(input?: Partial<HslBandValues> | null): HslBandValues {
  const src = input ?? {};
  return {
    h: clampSigned100(src.h),
    s: clampSigned100(src.s),
    l: clampSigned100(src.l),
  };
}

export function clampHslSettings(
  input?: Partial<Record<HslBandKey, Partial<HslBandValues>>> | null
): HslSettings {
  const src = input ?? {};
  return {
    red: clampHslBand(src.red),
    orange: clampHslBand(src.orange),
    yellow: clampHslBand(src.yellow),
    green: clampHslBand(src.green),
    aqua: clampHslBand(src.aqua),
    blue: clampHslBand(src.blue),
    purple: clampHslBand(src.purple),
    magenta: clampHslBand(src.magenta),
  };
}

export function clampCurveSettings(
  input?: Partial<ParametricCurveSettings> | null
): ParametricCurveSettings {
  const src = input ?? {};
  return {
    curveHighlights: clampSigned100(src.curveHighlights),
    curveLights: clampSigned100(src.curveLights),
    curveDarks: clampSigned100(src.curveDarks),
    curveShadows: clampSigned100(src.curveShadows),
  };
}

export function clampEffectsSettings(
  input?: Partial<EffectsSettings> | null
): EffectsSettings {
  const src = input ?? {};
  return {
    clarity: clampSigned100(src.clarity),
    dehaze: clampSigned100(src.dehaze),
    vignette: clampSigned100(src.vignette),
  };
}

export function clampColorToolsSlice(
  input?: Partial<ColorToolsSlice> | null
): ColorToolsSlice {
  const src = input ?? {};
  return {
    ...clampCurveSettings(src),
    ...clampEffectsSettings(src),
    hsl: clampHslSettings(src.hsl),
  };
}

export function cloneHslWithValue(
  hsl: HslSettings,
  band: HslBandKey,
  channel: HslChannel,
  value: number
): HslSettings {
  return {
    ...hsl,
    [band]: { ...hsl[band], [channel]: clampSigned100(value) },
  };
}

export function hasCurveEdits(
  curve?: Partial<ParametricCurveSettings> | null
): boolean {
  if (!curve) return false;
  return (
    Math.abs(curve.curveHighlights ?? 0) > 1e-4 ||
    Math.abs(curve.curveLights ?? 0) > 1e-4 ||
    Math.abs(curve.curveDarks ?? 0) > 1e-4 ||
    Math.abs(curve.curveShadows ?? 0) > 1e-4
  );
}

export function hasColorToolsEdits(
  slice?: Partial<ColorToolsSlice> | null
): boolean {
  if (!slice) return false;
  return (
    hasCurveEdits(slice) ||
    hasHslEdits(slice.hsl) ||
    hasEffectsEdits(slice)
  );
}

export function formatSignedInt(value: number): string {
  const clean = Math.abs(value) < 1e-6 ? 0 : Math.round(value);
  return clean > 0 ? `+${clean}` : String(clean);
}
