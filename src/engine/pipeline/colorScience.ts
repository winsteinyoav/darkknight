import {
  EditSettings,
  hasBwMixEdits,
  hasCalibrationEdits,
  hasHslEdits,
  hasLut3dEdits,
  hasPointCurveEdits,
} from "../../types/darkknight";
import { clamp01 } from "./luts";

// ============================================================================
// Sprint 1 (v0.81.0) — Linear-Light Color Science & Tone-Mapping Primitives
// Exact 3-way shared math specification (TypeScript CPU, WebGL2 GLSL, Rust).
// ============================================================================

/** Exact IEC 61966-2-1 sRGB EOTF (smoothly extended for HDR values > 1.0). */
export function srgbToLinear(c: number): number {
  if (c <= 0.0) return 0.0;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

/** Exact IEC 61966-2-1 sRGB OETF (smoothly extended for HDR values > 1.0). */
export function linearToSrgb(c: number): number {
  if (c <= 0.0) return 0.0;
  return c <= 0.0031308
    ? 12.92 * c
    : 1.055 * Math.pow(c, 1.0 / 2.4) - 0.055;
}

// Standard IEC 61966-2-1 Linear sRGB <-> CIE XYZ (D65) matrices (row-major)
const M_SRGB_TO_XYZ = [
  0.4124564, 0.3575761, 0.1804375,
  0.2126729, 0.7151522, 0.0721750,
  0.0193339, 0.1191920, 0.9503041,
] as const;

const M_XYZ_TO_SRGB = [
   3.2404542, -1.5371385, -0.4985314,
  -0.9692660,  1.8760108,  0.0415560,
   0.0556434, -0.2040259,  1.0572252,
] as const;

// Bradford Cone Response Matrix M_BFD and its exact inverse (row-major)
const M_BFD = [
   0.8951,  0.2664, -0.1614,
  -0.7502,  1.7135,  0.0367,
   0.0389, -0.0685,  1.0296,
] as const;

const M_BFD_INV = [
   0.9869929055, -0.1470542564,  0.1599626517,
   0.4323052697,  0.5183602715,  0.0492912282,
  -0.0085286646,  0.0400428217,  0.9684866958,
] as const;

function mul3x3(a: readonly number[], b: readonly number[]): number[] {
  const c = new Array<number>(9);
  for (let r = 0; r < 3; r++) {
    const r3 = r * 3;
    c[r3]     = a[r3] * b[0] + a[r3 + 1] * b[3] + a[r3 + 2] * b[6];
    c[r3 + 1] = a[r3] * b[1] + a[r3 + 1] * b[4] + a[r3 + 2] * b[7];
    c[r3 + 2] = a[r3] * b[2] + a[r3 + 1] * b[5] + a[r3 + 2] * b[8];
  }
  return c;
}

function mulMat3Vec3(
  m: readonly number[],
  v0: number,
  v1: number,
  v2: number
): [number, number, number] {
  return [
    m[0] * v0 + m[1] * v1 + m[2] * v2,
    m[3] * v0 + m[4] * v1 + m[5] * v2,
    m[6] * v0 + m[7] * v1 + m[8] * v2,
  ];
}

// Precomputed M_BFD * M_SRGB_TO_XYZ and M_XYZ_TO_SRGB * M_BFD_INV for fast WB matrix assembly
const M_SRGB_TO_LMS = mul3x3(M_BFD, M_SRGB_TO_XYZ);
const M_LMS_TO_SRGB = mul3x3(M_XYZ_TO_SRGB, M_BFD_INV);

/** Kang (2002) Planckian locus chromaticity xy(T) across 1667K..50000K. */
function planckianCctToXy(kelvin: number): [number, number] {
  const tc = Math.max(1667.0, Math.min(50000.0, kelvin));
  const invT = 1.0 / tc;
  const invT2 = invT * invT;
  const invT3 = invT2 * invT;
  let x: number;
  let y: number;
  if (tc <= 4000.0) {
    x =
      -0.2661239e9 * invT3 -
      0.2343589e6 * invT2 +
      0.8776956e3 * invT +
      0.17991;
    const x2 = x * x;
    const x3 = x2 * x;
    y =
      tc <= 2222.0
        ? -1.1063814 * x3 - 1.3481102 * x2 + 2.18555832 * x - 0.20219683
        : -0.9549476 * x3 - 1.37418593 * x2 + 2.09137015 * x - 0.16748867;
  } else {
    x =
      -3.0258469e9 * invT3 +
      2.1070379e6 * invT2 +
      0.2226347e3 * invT +
      0.24039;
    const x2 = x * x;
    const x3 = x2 * x;
    y = 3.081758 * x3 - 5.8733867 * x2 + 3.75112997 * x - 0.37001483;
  }
  return [x, y];
}

// CIE 1960 UCS (u, v) — canonical ANSI/CIE space for perpendicular Duv tint shifts
function xyToUv60(x: number, y: number): [number, number] {
  const denom = Math.max(1e-6, -2.0 * x + 12.0 * y + 3.0);
  return [(4.0 * x) / denom, (6.0 * y) / denom];
}

function uv60ToXy(u: number, v: number): [number, number] {
  const denom = Math.max(1e-6, 2.0 * u - 8.0 * v + 4.0);
  const x = (3.0 * u) / denom;
  const y = Math.max(0.05, (2.0 * v) / denom);
  return [x, y];
}

function cctDuvToXyz(kelvin: number, duv: number): [number, number, number] {
  const [x0, y0] = planckianCctToXy(kelvin);
  if (Math.abs(duv) <= 1e-9) {
    return [x0 / y0, 1.0, (1.0 - x0 - y0) / y0];
  }
  const [u0, v0] = xyToUv60(x0, y0);
  const t2 = Math.max(1667.0, kelvin * 0.98);
  const [x1, y1] = planckianCctToXy(t2);
  const [u1, v1] = xyToUv60(x1, y1);
  let tu = u1 - u0;
  let tv = v1 - v0;
  const len = Math.hypot(tu, tv) || 1.0;
  tu /= len;
  tv /= len;
  // Normal pointing greenward (+v, -u): (-tv, +tu).
  // duv > 0 models a green-cast source illuminant; adapting to D65 shifts output Magenta.
  const u = u0 - tv * duv;
  const v = v0 + tu * duv;
  const [x, y] = uv60ToXy(u, v);
  return [x / y, 1.0, (1.0 - x - y) / y];
}

// Reference D65 whitepoint anchored identically on the locus at 6504K, duv = 0
// so temperature=0, tint=0 is algebraically continuous with exact identity!
const XYZ_D65_REF = cctDuvToXyz(6504.0, 0.0);
const LMS_D65_REF = mulMat3Vec3(M_BFD, XYZ_D65_REF[0], XYZ_D65_REF[1], XYZ_D65_REF[2]);

/**
 * Builds the luminance-conserving 3×3 linear-sRGB Bradford Chromatic Adaptation
 * matrix (row-major) for `temperature` in `[-100, +100]` and `tint` in `[-100, +100]`.
 *
 * - `temperature === 0 && tint === 0`: exact identity matrix.
 * - `temperature > 0`: warms output (R increases, B decreases).
 * - `temperature < 0`: cools output (R decreases, B increases; neutralizes warm tungsten).
 * - `tint > 0`: shifts toward Magenta (reduces G relative to R/B).
 * - `tint < 0`: shifts toward Green (increases G relative to R/B).
 * - Normalized so Rec.709 linear luminance of D65 neutral `(1, 1, 1)` is 100.00% conserved.
 */
export function buildBradfordWbMatrix(
  temperature: number,
  tint: number,
  out: Float32Array = new Float32Array(9)
): Float32Array {
  const safeTemp = Number.isFinite(temperature)
    ? Math.max(-100.0, Math.min(100.0, temperature))
    : 0.0;
  const safeTint = Number.isFinite(tint)
    ? Math.max(-100.0, Math.min(100.0, tint))
    : 0.0;

  if (Math.abs(safeTemp) <= 1e-4 && Math.abs(safeTint) <= 1e-4) {
    out[0] = 1; out[1] = 0; out[2] = 0;
    out[3] = 0; out[4] = 1; out[5] = 0;
    out[6] = 0; out[7] = 0; out[8] = 1;
    return out;
  }

  // Exponential mired mapping centered at D65 (153.7515 mireds = 6504K):
  // spans 2,168K (-100) to 19,512K (+100) with zero dead zone and smooth sensitivity around 0.
  const mired = 153.7515 * Math.pow(3.0, -safeTemp / 100.0);
  const kelvin = 1e6 / mired;
  const duv = (safeTint / 100.0) * 0.032;

  const [sx, sy, sz] = cctDuvToXyz(kelvin, duv);
  const [lSrc, mSrc, sSrc] = mulMat3Vec3(M_BFD, sx, sy, sz);

  const gL = LMS_D65_REF[0] / Math.max(1e-5, lSrc);
  const gM = LMS_D65_REF[1] / Math.max(1e-5, mSrc);
  const gS = LMS_D65_REF[2] / Math.max(1e-5, sSrc);

  // Compute M_LMS_TO_SRGB * diag(gL, gM, gS) * M_SRGB_TO_LMS directly
  for (let r = 0; r < 3; r++) {
    const r3 = r * 3;
    const a0 = M_LMS_TO_SRGB[r3] * gL;
    const a1 = M_LMS_TO_SRGB[r3 + 1] * gM;
    const a2 = M_LMS_TO_SRGB[r3 + 2] * gS;
    for (let c = 0; c < 3; c++) {
      out[r3 + c] =
        a0 * M_SRGB_TO_LMS[c] +
        a1 * M_SRGB_TO_LMS[3 + c] +
        a2 * M_SRGB_TO_LMS[6 + c];
    }
  }

  // Normalize so D65 white (1, 1, 1) Rec.709 linear luminance is 100.00% conserved
  const wR = out[0] + out[1] + out[2];
  const wG = out[3] + out[4] + out[5];
  const wB = out[6] + out[7] + out[8];
  const wLum = Math.max(1e-5, 0.2126 * wR + 0.7152 * wG + 0.0722 * wB);
  const invLum = 1.0 / wLum;
  for (let i = 0; i < 9; i++) {
    out[i] *= invLum;
  }
  return out;
}

/** Column-major version of `buildBradfordWbMatrix` for WebGL2 `gl.uniformMatrix3fv(loc, false, out)`. */
export function buildBradfordWbMatrixColMajor(
  temperature: number,
  tint: number,
  out: Float32Array = new Float32Array(9)
): Float32Array {
  const rm = buildBradfordWbMatrix(temperature, tint);
  out[0] = rm[0]; out[1] = rm[3]; out[2] = rm[6];
  out[3] = rm[1]; out[4] = rm[4]; out[5] = rm[7];
  out[6] = rm[2]; out[7] = rm[5]; out[8] = rm[8];
  return out;
}

/** Maximum white-point linear channel gain of a row-major Bradford WB matrix (at least 1.0). */
export function computeBradfordWbMaxGain(rowMajor: Float32Array): number {
  const wR = rowMajor[0] + rowMajor[1] + rowMajor[2];
  const wG = rowMajor[3] + rowMajor[4] + rowMajor[5];
  const wB = rowMajor[6] + rowMajor[7] + rowMajor[8];
  return Math.max(1.0, wR, wG, wB);
}

// ============================================================================
// Monotonic Parametric 4-Zone Tone Curve (processVersion >= 2)
// 6-knot Fritsch-Carlson cubic Hermite spline anchored at (0,0) and (1,1).
// Guarantees strictly non-decreasing output even under opposite extreme sliders.
// ============================================================================

const PARAM_KNOT_X = [0.0, 0.15, 0.38, 0.62, 0.85, 1.0] as const;

// Precomputed basis weights exp(-((xk - cj)/sj)^2) * sin(PI * xk) at the 4 interior knots
function evalRawParametricKnot(
  xk: number,
  sh: number,
  dk: number,
  lt: number,
  hi: number
): number {
  const sinEnv = Math.sin(Math.PI * xk);
  const dSh = (xk - 0.15) / 0.16;
  const dDk = (xk - 0.38) / 0.18;
  const dLt = (xk - 0.62) / 0.18;
  const dHi = (xk - 0.85) / 0.16;
  const delta =
    0.25 *
    ((sh / 100.0) * Math.exp(-(dSh * dSh)) +
      (dk / 100.0) * Math.exp(-(dDk * dDk)) +
      (lt / 100.0) * Math.exp(-(dLt * dLt)) +
      (hi / 100.0) * Math.exp(-(dHi * dHi))) *
    sinEnv;
  return clamp01(xk + delta);
}

export function evalParametricCurveMonotonic(
  x: number,
  curveShadows: number,
  curveDarks: number,
  curveLights: number,
  curveHighlights: number
): number {
  const xc = clamp01(x);
  if (xc <= 0.0) return 0.0;
  if (xc >= 1.0) return 1.0;
  if (
    curveShadows === 0 &&
    curveDarks === 0 &&
    curveLights === 0 &&
    curveHighlights === 0
  ) {
    return xc;
  }

  let y1 = evalRawParametricKnot(0.15, curveShadows, curveDarks, curveLights, curveHighlights);
  let y2 = evalRawParametricKnot(0.38, curveShadows, curveDarks, curveLights, curveHighlights);
  let y3 = evalRawParametricKnot(0.62, curveShadows, curveDarks, curveLights, curveHighlights);
  let y4 = evalRawParametricKnot(0.85, curveShadows, curveDarks, curveLights, curveHighlights);

  // Enforce non-decreasing knot sequence 0 <= y1 <= y2 <= y3 <= y4 <= 1
  for (let pass = 0; pass < 4; pass++) {
    if (y2 < y1) { const m = 0.5 * (y1 + y2); y1 = m; y2 = m; }
    if (y3 < y2) { const m = 0.5 * (y2 + y3); y2 = m; y3 = m; }
    if (y4 < y3) { const m = 0.5 * (y3 + y4); y3 = m; y4 = m; }
  }
  const y0 = 0.0;
  const y5 = 1.0;

  const d0 = (y1 - y0) / 0.15;
  const d1 = (y2 - y1) / 0.23;
  const d2 = (y3 - y2) / 0.24;
  const d3 = (y4 - y3) / 0.23;
  const d4 = (y5 - y4) / 0.15;

  let m0 = d0;
  let m1 = d0 * d1 <= 0.0 ? 0.0 : 0.5 * (d0 + d1);
  let m2 = d1 * d2 <= 0.0 ? 0.0 : 0.5 * (d1 + d2);
  let m3 = d2 * d3 <= 0.0 ? 0.0 : 0.5 * (d2 + d3);
  let m4 = d3 * d4 <= 0.0 ? 0.0 : 0.5 * (d3 + d4);
  let m5 = d4;

  // Fritsch-Carlson tangent length clamp per interval (alpha^2 + beta^2 <= 9)
  const clampSeg = (dk: number, ma: number, mb: number): [number, number] => {
    if (dk < 1e-6) return [0.0, 0.0];
    const alpha = ma / dk;
    const beta = mb / dk;
    const hyp = Math.hypot(alpha, beta);
    if (hyp > 3.0) {
      const tau = 3.0 / hyp;
      return [tau * alpha * dk, tau * beta * dk];
    }
    return [ma, mb];
  };
  [m0, m1] = clampSeg(d0, m0, m1);
  [m1, m2] = clampSeg(d1, m1, m2);
  [m2, m3] = clampSeg(d2, m2, m3);
  [m3, m4] = clampSeg(d3, m3, m4);
  [m4, m5] = clampSeg(d4, m4, m5);

  let xa: number, xb: number, ya: number, yb: number, ma: number, mb: number;
  if (xc <= PARAM_KNOT_X[1]) {
    xa = 0.0; xb = 0.15; ya = y0; yb = y1; ma = m0; mb = m1;
  } else if (xc <= PARAM_KNOT_X[2]) {
    xa = 0.15; xb = 0.38; ya = y1; yb = y2; ma = m1; mb = m2;
  } else if (xc <= PARAM_KNOT_X[3]) {
    xa = 0.38; xb = 0.62; ya = y2; yb = y3; ma = m2; mb = m3;
  } else if (xc <= PARAM_KNOT_X[4]) {
    xa = 0.62; xb = 0.85; ya = y3; yb = y4; ma = m3; mb = m4;
  } else {
    xa = 0.85; xb = 1.0; ya = y4; yb = y5; ma = m4; mb = m5;
  }

  const h = xb - xa;
  const t = (xc - xa) / h;
  const t2 = t * t;
  const t3 = t2 * t;
  return clamp01(
    (2.0 * t3 - 3.0 * t2 + 1.0) * ya +
      (t3 - 2.0 * t2 + t) * h * ma +
      (-2.0 * t3 + 3.0 * t2) * yb +
      (t3 - t2) * h * mb
  );
}

// ============================================================================
// Deterministic Zero-Mean Achromatic TPDF 8-Bit Output Dithering
// ============================================================================

/**
 * Returns `true` when `processVersion >= 2` and ANY tone/color/curve/grading/
 * vignette/dehaze/calibration/LUT edit is active (returns `false` on identity edits
 * so neutral gray charts & passthrough remain bit-exact `MaxErr === 0`).
 */
export function hasToneOrColorEditsForDither(edits: EditSettings): boolean {
  if (edits.processVersion <= 1) return false;
  return (
    edits.cameraProfile !== "standard" ||
    Math.abs(edits.temperature) > 1e-4 ||
    Math.abs(edits.tint) > 1e-4 ||
    Math.abs(edits.exposure) > 1e-4 ||
    Math.abs(edits.contrast) > 1e-4 ||
    Math.abs(edits.highlights) > 1e-4 ||
    Math.abs(edits.shadows) > 1e-4 ||
    Math.abs(edits.whites) > 1e-4 ||
    Math.abs(edits.blacks) > 1e-4 ||
    Math.abs(edits.vibrance) > 1e-4 ||
    Math.abs(edits.saturation) > 1e-4 ||
    Math.abs(edits.curveShadows) > 1e-4 ||
    Math.abs(edits.curveDarks) > 1e-4 ||
    Math.abs(edits.curveLights) > 1e-4 ||
    Math.abs(edits.curveHighlights) > 1e-4 ||
    Math.abs(edits.dehaze) > 1e-4 ||
    Math.abs(edits.clarity) > 1e-4 ||
    Math.abs(edits.texture) > 1e-4 ||
    Math.abs(edits.vignette) > 1e-4 ||
    edits.splitHighlightSat > 1e-4 ||
    edits.splitShadowSat > 1e-4 ||
    edits.splitMidtoneSat > 1e-4 ||
    Math.abs(edits.splitShadowLum) > 1e-4 ||
    Math.abs(edits.splitMidtoneLum) > 1e-4 ||
    Math.abs(edits.splitHighlightLum) > 1e-4 ||
    hasCalibrationEdits(edits) ||
    hasPointCurveEdits(edits) ||
    hasHslEdits(edits.hsl) ||
    (edits.bwEnabled && hasBwMixEdits(edits.bwMix)) ||
    edits.bwEnabled ||
    hasLut3dEdits(edits.lut3d) ||
    edits.halationAmount > 1e-4 ||
    edits.masks.some((m) => m.enabled)
  );
}

/** Deterministic integer hash in `[0, 1)` matching GLSL `hashDitherU01` and Rust. */
function hashDitherU01(px: number, py: number, salt: number): number {
  let h =
    (Math.imul(px >>> 0, 374761393) +
      Math.imul(py >>> 0, 668265263) +
      Math.imul(salt >>> 0, 1442695041)) >>>
    0;
  h = Math.imul(h ^ (h >>> 13), 1274126177) >>> 0;
  h = (h ^ (h >>> 16)) >>> 0;
  return (h & 0x00ffffff) / 16777216.0;
}

/**
 * Deterministic zero-mean triangular probability density function (TPDF) dither
 * offset `(h1 - h2) / 255.0` in `(-1/255, +1/255)`. Applied identically across R, G, B
 * so neutral grays NEVER acquire chromatic cast (`maxCast === 0`).
 */
export function computeTpdfDitherOffset(x: number, y: number): number {
  return (hashDitherU01(x, y, 1) - hashDitherU01(x, y, 2)) / 255.0;
}

/** Applies interior-only (`0.002 < c < 0.998`) TPDF dither to a single normalized channel. */
export function applyTpdfDitherChannel(c: number, tpdf: number): number {
  if (c > 0.002 && c < 0.998) {
    const v = c + tpdf;
    return v <= 0.0 ? 0.0 : v >= 1.0 ? 1.0 : v;
  }
  return c;
}
