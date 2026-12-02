/**
 * Sprint 07 — Pro Darkroom Mastery Types
 *
 * Delegates canonical CurvePoint, SpotRemoval, sanitization, and edit-detection
 * helpers to `src/types/darkknight.ts` while providing UI metadata & slider specs.
 */

export {
  DEFAULT_IDENTITY_CURVE,
  MAX_CURVE_POINTS,
  MAX_SPOTS,
  clampSpotRemoval,
  createIdentityCurve,
  hasCalibrationEdits,
  hasPointCurveEdits,
  isIdentityCurve,
  sanitizeCurvePoints,
} from "./darkknight";
export type {
  CurvePoint,
  PointCurveChannel,
  SpotMode,
  SpotRemoval,
} from "./darkknight";

import type { CurvePoint, PointCurveChannel, SpotMode } from "./darkknight";
import { createIdentityCurve } from "./darkknight";
import { cleanZero } from "./editsPrimitives";

export type PointCurveKey =
  | "pointCurveRgb"
  | "pointCurveRed"
  | "pointCurveGreen"
  | "pointCurveBlue";

export type ToneCurveMode = "parametric" | "point";

export interface PointCurveSlice {
  pointCurveRgb: CurvePoint[];
  pointCurveRed: CurvePoint[];
  pointCurveGreen: CurvePoint[];
  pointCurveBlue: CurvePoint[];
}

export type PointCurvePatch = Partial<PointCurveSlice>;

export interface PointCurveChannelMeta {
  channel: PointCurveChannel;
  key: PointCurveKey;
  label: string;
  shortLabel: string;
  stroke: string;
  fillTint: string;
}

export const MIN_CURVE_POINT_GAP = 0.005;

export const POINT_CURVE_CHANNELS: readonly PointCurveChannelMeta[] =
  Object.freeze([
    { channel: "rgb", key: "pointCurveRgb", label: "RGB", shortLabel: "RGB", stroke: "#e0e0e0", fillTint: "rgba(224, 224, 224, 0.06)" },
    { channel: "red", key: "pointCurveRed", label: "Red", shortLabel: "R", stroke: "#e05555", fillTint: "rgba(224, 85, 85, 0.09)" },
    { channel: "green", key: "pointCurveGreen", label: "Green", shortLabel: "G", stroke: "#4caf6e", fillTint: "rgba(76, 175, 110, 0.09)" },
    { channel: "blue", key: "pointCurveBlue", label: "Blue", shortLabel: "B", stroke: "#4c8bf5", fillTint: "rgba(76, 139, 245, 0.09)" },
  ]);

export function pointCurveKeyForChannel(
  channel: PointCurveChannel
): PointCurveKey {
  switch (channel) {
    case "rgb":
      return "pointCurveRgb";
    case "red":
      return "pointCurveRed";
    case "green":
      return "pointCurveGreen";
    case "blue":
      return "pointCurveBlue";
  }
}

export function createDefaultPointCurves(): PointCurveSlice {
  return {
    pointCurveRgb: createIdentityCurve(),
    pointCurveRed: createIdentityCurve(),
    pointCurveGreen: createIdentityCurve(),
    pointCurveBlue: createIdentityCurve(),
  };
}

export type CalibrationKey =
  | "calShadowTint"
  | "calRedHue"
  | "calRedSat"
  | "calGreenHue"
  | "calGreenSat"
  | "calBlueHue"
  | "calBlueSat";

export type CalibrationGroup =
  | "Shadows"
  | "Red Primary"
  | "Green Primary"
  | "Blue Primary";

export interface CalibrationSlice {
  calShadowTint: number;
  calRedHue: number;
  calRedSat: number;
  calGreenHue: number;
  calGreenSat: number;
  calBlueHue: number;
  calBlueSat: number;
}

export type CalibrationPatch = Partial<CalibrationSlice>;

export interface CalibrationSliderSpec {
  key: CalibrationKey;
  label: string;
  group: CalibrationGroup;
  min: number;
  max: number;
  step: number;
  defaultValue: number;
  trackClass: string;
  hint: string;
}

export const DEFAULT_CALIBRATION: Readonly<CalibrationSlice> = Object.freeze({
  calShadowTint: 0,
  calRedHue: 0,
  calRedSat: 0,
  calGreenHue: 0,
  calGreenSat: 0,
  calBlueHue: 0,
  calBlueSat: 0,
});

export function createDefaultCalibration(): CalibrationSlice {
  return { ...DEFAULT_CALIBRATION };
}

export const CALIBRATION_GROUPS: readonly {
  name: CalibrationGroup;
  dotColor: string;
}[] = Object.freeze([
  { name: "Shadows", dotColor: "#9a9a9a" },
  { name: "Red Primary", dotColor: "#e05555" },
  { name: "Green Primary", dotColor: "#4caf6e" },
  { name: "Blue Primary", dotColor: "#4c8bf5" },
]);

export const CALIBRATION_SLIDER_SPECS: readonly CalibrationSliderSpec[] =
  Object.freeze([
    { key: "calShadowTint", label: "Tint", group: "Shadows", min: -100, max: 100, step: 1, defaultValue: 0, trackClass: "slider-track-cal-shadow-tint", hint: "Shift green/magenta color balance exclusively in shadows" },
    { key: "calRedHue", label: "Hue", group: "Red Primary", min: -100, max: 100, step: 1, defaultValue: 0, trackClass: "slider-track-cal-red-hue", hint: "Shift the Red camera primary toward magenta (-) or orange (+)" },
    { key: "calRedSat", label: "Saturation", group: "Red Primary", min: -100, max: 100, step: 1, defaultValue: 0, trackClass: "slider-track-cal-red-sat", hint: "Adjust chromatic purity of the Red primary while preserving neutral white" },
    { key: "calGreenHue", label: "Hue", group: "Green Primary", min: -100, max: 100, step: 1, defaultValue: 0, trackClass: "slider-track-cal-green-hue", hint: "Shift the Green camera primary toward yellow (-) or teal (+)" },
    { key: "calGreenSat", label: "Saturation", group: "Green Primary", min: -100, max: 100, step: 1, defaultValue: 0, trackClass: "slider-track-cal-green-sat", hint: "Adjust chromatic purity of the Green primary while preserving neutral white" },
    { key: "calBlueHue", label: "Hue", group: "Blue Primary", min: -100, max: 100, step: 1, defaultValue: 0, trackClass: "slider-track-cal-blue-hue", hint: "Shift the Blue camera primary toward cyan (-) or violet (+)" },
    { key: "calBlueSat", label: "Saturation", group: "Blue Primary", min: -100, max: 100, step: 1, defaultValue: 0, trackClass: "slider-track-cal-blue-sat", hint: "Adjust chromatic purity of the Blue primary while preserving neutral white" },
  ]);

export type SpotPatch = Partial<Omit<import("./darkknight").SpotRemoval, "id">>;

export interface SpotToolDefaults {
  mode: SpotMode;
  radius: number;
  feather: number;
  opacity: number;
}

export const SPOT_RADIUS_MIN = 0.005;
export const SPOT_RADIUS_MAX = 0.15;
export const DEFAULT_SPOT_RADIUS = 0.028;
export const SPOT_FEATHER_MIN = 0;
export const SPOT_FEATHER_MAX = 100;
export const DEFAULT_SPOT_FEATHER = 50;
export const SPOT_OPACITY_MIN = 1;
export const SPOT_OPACITY_MAX = 100;
export const DEFAULT_SPOT_OPACITY = 100;

export const DEFAULT_SPOT_TOOL_DEFAULTS: Readonly<SpotToolDefaults> =
  Object.freeze({
    mode: "heal",
    radius: DEFAULT_SPOT_RADIUS,
    feather: DEFAULT_SPOT_FEATHER,
    opacity: DEFAULT_SPOT_OPACITY,
  });

export function createDefaultSpotToolDefaults(): SpotToolDefaults {
  return { ...DEFAULT_SPOT_TOOL_DEFAULTS };
}

export interface DkPresetFilePayload<
  TEdits extends Record<string, unknown> = Record<string, unknown>,
> {
  format: "darkknight-preset";
  version: 1;
  name: string;
  category: string;
  edits: TEdits;
}

export function clampUnit(value: number | undefined | null, fallback = 0): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(1, Math.max(0, value));
}

export function clampCalibrationSigned100(value: number | undefined | null): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return cleanZero(Math.min(100, Math.max(-100, value)), 10_000);
}

export function clampCalibration(
  input?: Partial<CalibrationSlice> | null
): CalibrationSlice {
  const src = input ?? {};
  return {
    calShadowTint: clampCalibrationSigned100(src.calShadowTint),
    calRedHue: clampCalibrationSigned100(src.calRedHue),
    calRedSat: clampCalibrationSigned100(src.calRedSat),
    calGreenHue: clampCalibrationSigned100(src.calGreenHue),
    calGreenSat: clampCalibrationSigned100(src.calGreenSat),
    calBlueHue: clampCalibrationSigned100(src.calBlueHue),
    calBlueSat: clampCalibrationSigned100(src.calBlueSat),
  };
}

export function formatCalibrationValue(value: number): string {
  const clamped = clampCalibrationSigned100(value);
  const rounded = Math.abs(clamped) < 1e-6 ? 0 : Math.round(clamped);
  return rounded > 0 ? `+${rounded}` : String(rounded);
}

export function clampSpotRadius(value: number | undefined | null): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_SPOT_RADIUS;
  return Math.round(Math.min(SPOT_RADIUS_MAX, Math.max(SPOT_RADIUS_MIN, value)) * 10_000) / 10_000;
}

export function clampSpotFeather(value: number | undefined | null): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_SPOT_FEATHER;
  return Math.round(Math.min(SPOT_FEATHER_MAX, Math.max(SPOT_FEATHER_MIN, value)));
}

export function clampSpotOpacity(value: number | undefined | null): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_SPOT_OPACITY;
  return Math.round(Math.min(SPOT_OPACITY_MAX, Math.max(SPOT_OPACITY_MIN, value)));
}

export function isSpotMode(value: unknown): value is SpotMode {
  return (
    value === "heal" ||
    value === "clone" ||
    value === "remove" ||
    value === "redeye" ||
    value === "peteye"
  );
}

export function formatSpotModeLabel(mode: SpotMode): string {
  switch (mode) {
    case "remove":
      return "Remove";
    case "redeye":
      return "Red-Eye";
    case "peteye":
      return "Pet-Eye";
    case "clone":
      return "Clone";
    default:
      return "Heal";
  }
}

export function formatSpotRadius(radius: number): string {
  return `${(clampSpotRadius(radius) * 100).toFixed(1)}%`;
}
