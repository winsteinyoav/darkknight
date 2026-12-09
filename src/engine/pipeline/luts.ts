// ============================================================================
// Precomputed Lookup Tables & Reusable Scratch Buffers (ARCH-003 / ARCH-014)
// Zero Per-Pixel Transcendentals & Zero Per-Frame Multi-MB Allocations
// ============================================================================

export const GAMMA_LUT_SIZE = 4096;

/** Precomputed 4096-entry sRGB -> Linear (gamma 2.2) lookup table. */
export const SRGB_TO_LINEAR_LUT = (() => {
  const lut = new Float32Array(GAMMA_LUT_SIZE + 1);
  for (let i = 0; i <= GAMMA_LUT_SIZE; i++) {
    lut[i] = Math.pow(i / GAMMA_LUT_SIZE, 2.2);
  }
  return lut;
})();

/** Precomputed 4096-entry Linear -> sRGB (gamma 1/2.2) lookup table. */
export const LINEAR_TO_SRGB_LUT = (() => {
  const lut = new Float32Array(GAMMA_LUT_SIZE + 1);
  const inv22 = 1.0 / 2.2;
  for (let i = 0; i <= GAMMA_LUT_SIZE; i++) {
    lut[i] = Math.pow(i / GAMMA_LUT_SIZE, inv22);
  }
  return lut;
})();

/** Precomputed 256-entry u8 -> normalized [0, 1] float table. */
export const U8_TO_F32 = (() => {
  const lut = new Float32Array(256);
  for (let i = 0; i < 256; i++) {
    lut[i] = i / 255.0;
  }
  return lut;
})();

export const CURVE_LUT_MAX = 2048;
export const CURVE_LUT = new Float32Array(CURVE_LUT_MAX + 1);

/**
 * Precomputed 2049-entry 2^x LUT over x in [-2.0, +2.0] (+1 guard entry for branchless lerp).
 * Max linear-interpolation error < 1e-6; eliminates per-pixel Math.pow in v2 HDR Stage B.
 */
export const POW2_LUT_SCALE = 512.0; // 2048 steps / 4.0 range
export const POW2_LUT = (() => {
  const steps = 2048;
  const lut = new Float32Array(steps + 2);
  for (let i = 0; i <= steps; i++) {
    lut[i] = Math.pow(2.0, -2.0 + i / POW2_LUT_SCALE);
  }
  lut[steps + 1] = lut[steps];
  return lut;
})();

// Reusable scratch buffers for Clarity, Sharpness & Local Masks passes (~4MP RGB cap)
const MAX_RETAINED_SCRATCH_FLOATS = 12_000_000;
let cachedWorkRgb: Float32Array | null = null;
let cachedSharpRgb: Float32Array | null = null;
let cachedMaskRgb: Float32Array | null = null;

export function acquireWorkRgb(needed: number): Float32Array {
  if (needed <= MAX_RETAINED_SCRATCH_FLOATS) {
    if (!cachedWorkRgb || cachedWorkRgb.length < needed) {
      cachedWorkRgb = new Float32Array(needed);
    }
    return cachedWorkRgb;
  }
  return new Float32Array(needed);
}

export function acquireSharpRgb(needed: number): Float32Array {
  if (needed <= MAX_RETAINED_SCRATCH_FLOATS) {
    if (!cachedSharpRgb || cachedSharpRgb.length < needed) {
      cachedSharpRgb = new Float32Array(needed);
    }
    return cachedSharpRgb;
  }
  return new Float32Array(needed);
}

export function acquireMaskRgb(needed: number): Float32Array {
  if (needed <= MAX_RETAINED_SCRATCH_FLOATS) {
    if (!cachedMaskRgb || cachedMaskRgb.length < needed) {
      cachedMaskRgb = new Float32Array(needed);
    }
    return cachedMaskRgb;
  }
  return new Float32Array(needed);
}

export function clamp01(v: number): number {
  if (!(v > 0)) return 0;
  return v >= 1 ? 1 : v;
}

export function smoothstep(edge0: number, edge1: number, x: number): number {
  const denom = edge1 - edge0;
  if (Math.abs(denom) < 1e-12) {
    return x < edge0 ? 0 : 1;
  }
  const t = clamp01((x - edge0) / denom);
  return t * t * (3.0 - 2.0 * t);
}

/**
 * Populates the 2049-entry parametric tone-curve LUT once per frame
 * (replaces 3M sin + 12M exp calls per 1MP frame).
 *
 * - `processVersion === 1`: exact legacy Sprint 1-10 Gaussian-sine curve.
 * - `processVersion >= 2`: monotonic 6-knot Fritsch-Carlson cubic Hermite spline (zero solarization).
 */
export function buildToneCurveLut(
  lut: Float32Array,
  curveShadows: number,
  curveDarks: number,
  curveLights: number,
  curveHighlights: number,
  processVersion: number = 2
): void {
  const invMax = 1.0 / CURVE_LUT_MAX;

  lut[0] = 0;
  lut[CURVE_LUT_MAX] = 1;

  if (processVersion === 1) {
    const cSh = curveShadows * 0.0025;
    const cDk = curveDarks * 0.0025;
    const cLt = curveLights * 0.0025;
    const cHi = curveHighlights * 0.0025;

    for (let i = 1; i < CURVE_LUT_MAX; i++) {
      const xc = i * invMax;
      const sinEnv = Math.sin(Math.PI * xc);
      const dSh = (xc - 0.15) * 6.25;
      const dDk = (xc - 0.38) * (1.0 / 0.18);
      const dLt = (xc - 0.62) * (1.0 / 0.18);
      const dHi = (xc - 0.85) * 6.25;
      const delta =
        (cSh * Math.exp(-(dSh * dSh)) +
          cDk * Math.exp(-(dDk * dDk)) +
          cLt * Math.exp(-(dLt * dLt)) +
          cHi * Math.exp(-(dHi * dHi))) *
        sinEnv;
      const v = xc + delta;
      lut[i] = v < 0 ? 0 : v > 1 ? 1 : v;
    }
    return;
  }

  // processVersion >= 2: 6-knot monotonic Fritsch-Carlson cubic Hermite spline
  const evalRawKnot = (xk: number): number => {
    const sinEnv = Math.sin(Math.PI * xk);
    const dSh = (xk - 0.15) / 0.16;
    const dDk = (xk - 0.38) / 0.18;
    const dLt = (xk - 0.62) / 0.18;
    const dHi = (xk - 0.85) / 0.16;
    const delta =
      0.25 *
      ((curveShadows / 100.0) * Math.exp(-(dSh * dSh)) +
        (curveDarks / 100.0) * Math.exp(-(dDk * dDk)) +
        (curveLights / 100.0) * Math.exp(-(dLt * dLt)) +
        (curveHighlights / 100.0) * Math.exp(-(dHi * dHi))) *
      sinEnv;
    return clamp01(xk + delta);
  };

  let y1 = evalRawKnot(0.15);
  let y2 = evalRawKnot(0.38);
  let y3 = evalRawKnot(0.62);
  let y4 = evalRawKnot(0.85);
  for (let pass = 0; pass < 4; pass++) {
    if (y2 < y1) { const m = 0.5 * (y1 + y2); y1 = m; y2 = m; }
    if (y3 < y2) { const m = 0.5 * (y2 + y3); y2 = m; y3 = m; }
    if (y4 < y3) { const m = 0.5 * (y3 + y4); y3 = m; y4 = m; }
  }
  const d0 = y1 / 0.15;
  const d1 = (y2 - y1) / 0.23;
  const d2 = (y3 - y2) / 0.24;
  const d3 = (y4 - y3) / 0.23;
  const d4 = (1.0 - y4) / 0.15;

  let m0 = d0;
  let m1 = d0 * d1 <= 0.0 ? 0.0 : 0.5 * (d0 + d1);
  let m2 = d1 * d2 <= 0.0 ? 0.0 : 0.5 * (d1 + d2);
  let m3 = d2 * d3 <= 0.0 ? 0.0 : 0.5 * (d2 + d3);
  let m4 = d3 * d4 <= 0.0 ? 0.0 : 0.5 * (d3 + d4);
  let m5 = d4;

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

  for (let i = 1; i < CURVE_LUT_MAX; i++) {
    const xc = i * invMax;
    let xa: number, h: number, ya: number, yb: number, ma: number, mb: number;
    if (xc <= 0.15) {
      xa = 0.0; h = 0.15; ya = 0.0; yb = y1; ma = m0; mb = m1;
    } else if (xc <= 0.38) {
      xa = 0.15; h = 0.23; ya = y1; yb = y2; ma = m1; mb = m2;
    } else if (xc <= 0.62) {
      xa = 0.38; h = 0.24; ya = y2; yb = y3; ma = m2; mb = m3;
    } else if (xc <= 0.85) {
      xa = 0.62; h = 0.23; ya = y3; yb = y4; ma = m3; mb = m4;
    } else {
      xa = 0.85; h = 0.15; ya = y4; yb = 1.0; ma = m4; mb = m5;
    }
    const t = (xc - xa) / h;
    const t2 = t * t;
    const t3 = t2 * t;
    const v =
      (2.0 * t3 - 3.0 * t2 + 1.0) * ya +
      (t3 - 2.0 * t2 + t) * h * ma +
      (-2.0 * t3 + 3.0 * t2) * yb +
      (t3 - t2) * h * mb;
    lut[i] = v < 0 ? 0 : v > 1 ? 1 : v;
  }
}
