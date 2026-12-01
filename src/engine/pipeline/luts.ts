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
 */
export function buildToneCurveLut(
  lut: Float32Array,
  curveShadows: number,
  curveDarks: number,
  curveLights: number,
  curveHighlights: number
): void {
  const cSh = curveShadows * 0.0025;
  const cDk = curveDarks * 0.0025;
  const cLt = curveLights * 0.0025;
  const cHi = curveHighlights * 0.0025;
  const invMax = 1.0 / CURVE_LUT_MAX;

  lut[0] = 0;
  lut[CURVE_LUT_MAX] = 1;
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
}
