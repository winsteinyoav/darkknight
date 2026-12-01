/**
 * Sprint 07 / Deepening D12 (ARCH-053) — Pure Pro Darkroom Mastery Math Engine
 *
 * Exact Section 4 mathematical implementations matching Rust (`imaging/color_math.rs`,
 * `imaging/pipeline.rs`) and WebGL2 shaders (`colorPass.frag.ts`, `spatialDisplayPass.frag.ts`):
 *  - 4.2 Camera Color Calibration (Shadow Tint + White-Preserving 3x3 Primary Matrix)
 *  - 4.3 Monotonic Fritsch–Carlson Cubic Hermite Point Tone Curve + 256-Entry LUT
 *  - Re-exports Spot Removal (`./spotHealMath`) & `.dkpreset` Codec (`./dkPresetCodec`)
 */

import {
  CalibrationSlice,
  CurvePoint,
  PointCurveSlice,
  clampCalibration,
  clampUnit,
  hasCalibrationEdits,
  sanitizeCurvePoints,
} from "../types/masteryTools";

export {
  applySpotsToImageBuffer,
  blendSpotPixel,
  computeAutoSpotSource,
  computeSpotFeatherAlpha,
} from "./spotHealMath";
export {
  serializeDkPreset,
  validateDkPresetJson,
  type DkPresetValidationResult,
} from "./dkPresetCodec";

// ============================================================================
// 4.3 Monotonic Fritsch–Carlson Cubic Hermite Spline & 256-Entry LUT
// ============================================================================

interface SplinePrecomputed {
  points: CurvePoint[];
  tangents: number[];
}

function precomputeFritschCarlson(
  rawPoints: readonly CurvePoint[]
): SplinePrecomputed {
  const points = sanitizeCurvePoints(rawPoints);
  const n = points.length;
  const slopes = new Array<number>(n - 1);

  for (let i = 0; i < n - 1; i++) {
    const dx = Math.max(points[i + 1].x - points[i].x, 1e-6);
    slopes[i] = (points[i + 1].y - points[i].y) / dx;
  }

  const tangents = new Array<number>(n);
  tangents[0] = slopes[0];
  tangents[n - 1] = slopes[n - 2];

  for (let i = 1; i < n - 1; i++) {
    if (slopes[i - 1] * slopes[i] <= 0) {
      tangents[i] = 0;
    } else {
      tangents[i] = 0.5 * (slopes[i - 1] + slopes[i]);
    }
  }

  // Fritsch–Carlson monotonicity enforcement: guarantees zero overshoot/undershoot
  for (let i = 0; i < n - 1; i++) {
    const d = slopes[i];
    if (Math.abs(d) < 1e-6) {
      tangents[i] = 0;
      tangents[i + 1] = 0;
    } else {
      const alpha = tangents[i] / d;
      const beta = tangents[i + 1] / d;
      const hypot = Math.hypot(alpha, beta);
      if (hypot > 3.0) {
        const scale = 3.0 / hypot;
        tangents[i] = scale * alpha * d;
        tangents[i + 1] = scale * beta * d;
      }
    }
  }

  return { points, tangents };
}

function evaluatePrecomputedSpline(
  spline: SplinePrecomputed,
  rawX: number
): number {
  const { points, tangents } = spline;
  const n = points.length;
  const x = clampUnit(rawX);

  if (x <= points[0].x) {
    return clampUnit(points[0].y);
  }
  if (x >= points[n - 1].x) {
    return clampUnit(points[n - 1].y);
  }

  // Binary search segment i where points[i].x <= x <= points[i + 1].x
  let lo = 0;
  let hi = n - 2;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (x < points[mid].x) {
      hi = mid - 1;
    } else if (x > points[mid + 1].x) {
      lo = mid + 1;
    } else {
      lo = mid;
      break;
    }
  }

  const i = Math.min(Math.max(lo, 0), n - 2);
  const p0 = points[i];
  const p1 = points[i + 1];
  const h = Math.max(p1.x - p0.x, 1e-6);
  const t = clampUnit((x - p0.x) / h);
  const t2 = t * t;
  const t3 = t2 * t;

  const h00 = 2 * t3 - 3 * t2 + 1;
  const h10 = t3 - 2 * t2 + t;
  const h01 = -2 * t3 + 3 * t2;
  const h11 = t3 - t2;

  const y =
    h00 * p0.y +
    h10 * h * tangents[i] +
    h01 * p1.y +
    h11 * h * tangents[i + 1];

  return clampUnit(y);
}

/**
 * Evaluates a 1D Fritsch–Carlson monotonic cubic Hermite spline at `x ∈ [0, 1]`.
 * Strictly preserves monotonicity between every pair of control points (zero overshoot).
 */
export function evaluateFritschCarlsonSpline(
  points: readonly CurvePoint[],
  x: number
): number {
  const spline = precomputeFritschCarlson(points);
  return evaluatePrecomputedSpline(spline, x);
}

/** Alias matching Section 4.3 pseudocode identifier. */
export const evaluateMonotonicSpline = evaluateFritschCarlsonSpline;

/**
 * Builds a 256-entry normalized `[0, 1]` Float32 LUT for a single point curve channel.
 */
export function buildPointCurveLut256(
  points: readonly CurvePoint[]
): Float32Array {
  const spline = precomputeFritschCarlson(points);
  const lut = new Float32Array(256);
  for (let i = 0; i < 256; i++) {
    lut[i] = evaluatePrecomputedSpline(spline, i / 255);
  }
  return lut;
}

/**
 * Builds the composed 256×1 RGBA8 LUT texture (`1024` bytes) matching Section 4.3:
 *   mid = eval(rgb, u)
 *   LUT[i].r = eval(red, mid)
 *   LUT[i].g = eval(green, mid)
 *   LUT[i].b = eval(blue, mid)
 *   LUT[i].a = 255
 */
export function buildComposedPointCurveLutRGBA8(
  curves: PointCurveSlice
): Uint8Array {
  const rgbSpline = precomputeFritschCarlson(curves.pointCurveRgb);
  const redSpline = precomputeFritschCarlson(curves.pointCurveRed);
  const greenSpline = precomputeFritschCarlson(curves.pointCurveGreen);
  const blueSpline = precomputeFritschCarlson(curves.pointCurveBlue);

  const rgba = new Uint8Array(256 * 4);
  for (let i = 0; i < 256; i++) {
    const u = i / 255;
    const mid = evaluatePrecomputedSpline(rgbSpline, u);
    const r = evaluatePrecomputedSpline(redSpline, mid);
    const g = evaluatePrecomputedSpline(greenSpline, mid);
    const b = evaluatePrecomputedSpline(blueSpline, mid);

    const offset = i * 4;
    rgba[offset] = Math.round(r * 255);
    rgba[offset + 1] = Math.round(g * 255);
    rgba[offset + 2] = Math.round(b * 255);
    rgba[offset + 3] = 255;
  }
  return rgba;
}

/**
 * Generates an SVG `<path d="...">` string for a point curve inside a padded box.
 */
export function buildPointCurveSvgPath(
  points: readonly CurvePoint[],
  width: number,
  height: number,
  padX = 10,
  padY = 10,
  samples = 96
): string {
  const spline = precomputeFritschCarlson(points);
  const plotW = Math.max(1, width - padX * 2);
  const plotH = Math.max(1, height - padY * 2);
  const steps = Math.max(8, Math.round(samples));

  const cmds: string[] = [];
  for (let i = 0; i <= steps; i++) {
    const u = i / steps;
    const y = evaluatePrecomputedSpline(spline, u);
    const sx = padX + u * plotW;
    const sy = padY + (1 - y) * plotH;
    cmds.push(`${i === 0 ? "M" : "L"}${sx.toFixed(2)},${sy.toFixed(2)}`);
  }
  return cmds.join(" ");
}

// ============================================================================
// 4.2 Camera Color Calibration — White-Preserving 3x3 Matrix + Shadow Tint
// ============================================================================

/** Row-major 3×3 matrix `[m00, m01, m02, m10, m11, m12, m20, m21, m22]`. */
export type Mat3RowMajor = [
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
];

function saturatePrimaryColumn(
  col: [number, number, number],
  sat: number
): [number, number, number] {
  const mean = (col[0] + col[1] + col[2]) / 3.0;
  return [
    mean + (col[0] - mean) * sat,
    mean + (col[1] - mean) * sat,
    mean + (col[2] - mean) * sat,
  ];
}

/**
 * Computes the row-normalized 3×3 Camera Primary Calibration Matrix (Section 4.2).
 * Every row sums to exactly 1.0, guaranteeing `M * (1, 1, 1) === (1, 1, 1)` so
 * pure white and neutral grays remain strictly unshifted.
 */
export function computeCalibrationMatrix(
  rawCal: Partial<CalibrationSlice>
): Mat3RowMajor {
  const cal = clampCalibration(rawCal);

  const rh = (cal.calRedHue / 100.0) * 0.35;
  const gh = (cal.calGreenHue / 100.0) * 0.35;
  const bh = (cal.calBlueHue / 100.0) * 0.35;

  const rs = 1.0 + (cal.calRedSat / 100.0) * 0.65;
  const gs = 1.0 + (cal.calGreenSat / 100.0) * 0.65;
  const bs = 1.0 + (cal.calBlueSat / 100.0) * 0.65;

  const prBase: [number, number, number] = [1.0, Math.max(0.0, rh), Math.max(0.0, -rh)];
  const pgBase: [number, number, number] = [Math.max(0.0, -gh), 1.0, Math.max(0.0, gh)];
  const pbBase: [number, number, number] = [Math.max(0.0, bh), Math.max(0.0, -bh), 1.0];

  const pr = saturatePrimaryColumn(prBase, rs);
  const pg = saturatePrimaryColumn(pgBase, gs);
  const pb = saturatePrimaryColumn(pbBase, bs);

  const row0Sum = Math.max(pr[0] + pg[0] + pb[0], 1e-4);
  const row1Sum = Math.max(pr[1] + pg[1] + pb[1], 1e-4);
  const row2Sum = Math.max(pr[2] + pg[2] + pb[2], 1e-4);

  return [
    pr[0] / row0Sum,
    pg[0] / row0Sum,
    pb[0] / row0Sum,
    pr[1] / row1Sum,
    pg[1] / row1Sum,
    pb[1] / row1Sum,
    pr[2] / row2Sum,
    pg[2] / row2Sum,
    pb[2] / row2Sum,
  ];
}

/**
 * Applies full Section 4.2 Camera Color Calibration (Shadow Tint + Primary 3×3 Matrix)
 * to a single normalized RGB pixel `[r, g, b]` in `[0, 1]`.
 */
export function applyCalibrationPixel(
  r: number,
  g: number,
  b: number,
  rawCal: Partial<CalibrationSlice>
): [number, number, number] {
  const cal = clampCalibration(rawCal);
  if (!hasCalibrationEdits(cal)) {
    return [clampUnit(r), clampUnit(g), clampUnit(b)];
  }

  let r1 = clampUnit(r);
  let g1 = clampUnit(g);
  let b1 = clampUnit(b);

  // 1. Shadow Tint (affects shadows quadratically, zero impact on pure white lum = 1)
  if (Math.abs(cal.calShadowTint) > 1e-4) {
    const lum = 0.2126 * r1 + 0.7152 * g1 + 0.0722 * b1;
    const st = (cal.calShadowTint / 100.0) * 0.2 * Math.pow(1.0 - lum, 2.0);
    r1 = clampUnit(r1 + st * 0.5);
    g1 = clampUnit(g1 - st);
    b1 = clampUnit(b1 + st * 0.5);
  }

  // 2. White-preserving 3×3 Primary Calibration Matrix
  const m = computeCalibrationMatrix(cal);
  const outR = clampUnit(m[0] * r1 + m[1] * g1 + m[2] * b1);
  const outG = clampUnit(m[3] * r1 + m[4] * g1 + m[5] * b1);
  const outB = clampUnit(m[6] * r1 + m[7] * g1 + m[8] * b1);

  return [outR, outG, outB];
}
