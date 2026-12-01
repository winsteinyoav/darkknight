/**
 * Deepening Sprint D14 — 5 Point Curve Film Presets (ARCH-061)
 *
 * Canonical studio/film RGB tone curve control points & matcher.
 */

import { CurvePoint, sanitizeCurvePoints } from "../types/masteryTools";

export type PointCurvePresetId =
  | "linear"
  | "medium-contrast"
  | "strong-contrast"
  | "matte-film"
  | "high-key";

export interface PointCurvePreset {
  readonly id: PointCurvePresetId;
  readonly label: string;
  readonly points: readonly Readonly<CurvePoint>[];
}

export const POINT_CURVE_PRESETS: readonly PointCurvePreset[] = Object.freeze([
  Object.freeze({
    id: "linear",
    label: "Linear",
    points: Object.freeze([
      Object.freeze({ x: 0, y: 0 }),
      Object.freeze({ x: 1, y: 1 }),
    ]),
  }),
  Object.freeze({
    id: "medium-contrast",
    label: "Medium Contrast",
    points: Object.freeze([
      Object.freeze({ x: 0, y: 0 }),
      Object.freeze({ x: 0.25, y: 0.21 }),
      Object.freeze({ x: 0.75, y: 0.79 }),
      Object.freeze({ x: 1, y: 1 }),
    ]),
  }),
  Object.freeze({
    id: "strong-contrast",
    label: "Strong Contrast",
    points: Object.freeze([
      Object.freeze({ x: 0, y: 0 }),
      Object.freeze({ x: 0.25, y: 0.16 }),
      Object.freeze({ x: 0.75, y: 0.84 }),
      Object.freeze({ x: 1, y: 1 }),
    ]),
  }),
  Object.freeze({
    id: "matte-film",
    label: "Matte Film Fade",
    points: Object.freeze([
      Object.freeze({ x: 0, y: 0.1 }),
      Object.freeze({ x: 0.25, y: 0.24 }),
      Object.freeze({ x: 0.75, y: 0.78 }),
      Object.freeze({ x: 1, y: 0.94 }),
    ]),
  }),
  Object.freeze({
    id: "high-key",
    label: "High Key Lift",
    points: Object.freeze([
      Object.freeze({ x: 0, y: 0.04 }),
      Object.freeze({ x: 0.35, y: 0.44 }),
      Object.freeze({ x: 0.72, y: 0.82 }),
      Object.freeze({ x: 1, y: 1 }),
    ]),
  }),
]);

export function getCurvePresetById(id: string): PointCurvePreset | undefined {
  return POINT_CURVE_PRESETS.find((preset) => preset.id === id);
}

export function cloneCurvePresetPoints(id: PointCurvePresetId): CurvePoint[] {
  const preset = getCurvePresetById(id) ?? POINT_CURVE_PRESETS[0];
  return preset.points.map((pt) => ({ x: pt.x, y: pt.y }));
}

export function matchCurvePresetId(
  points: readonly CurvePoint[] | undefined | null
): PointCurvePresetId | "custom" {
  const normalized = sanitizeCurvePoints(points);
  for (const preset of POINT_CURVE_PRESETS) {
    if (normalized.length !== preset.points.length) continue;
    let allMatch = true;
    for (let i = 0; i < normalized.length; i++) {
      if (
        Math.abs(normalized[i].x - preset.points[i].x) > 1e-3 ||
        Math.abs(normalized[i].y - preset.points[i].y) > 1e-3
      ) {
        allMatch = false;
        break;
      }
    }
    if (allMatch) return preset.id;
  }
  return "custom";
}
