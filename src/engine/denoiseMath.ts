/**
 * Sprint 08 — Pure-TypeScript Noise Reduction & White Balance Neutralization Math
 *
 * Implements the exact Section 4 shared equations from `docs/sprints/sprint-08.md`
 * for bit-accurate parity across WebGL2 shaders, Canvas2D fallback, and Rust `denoise.rs`:
 *   1. BT.601 RGB <-> YCbCr conversion (`rgbToYCbCr`, `yCbCrToRgb`)
 *   2. 5-tap cross YCbCr Color Noise Reduction (`applyColorDenoiseBuffer`)
 *   3. 5-tap cross edge-preserving bilateral Luminance NR (`applyLuminanceDenoiseBuffer`)
 *   4. One-click White Balance Eyedropper neutralization (`computeNeutralizingWb`)
 */

import { clampNrValue } from "../types/denoiseExportPresets";

export interface NeutralizingWbResult {
  /** Balanced Temperature adjustment in [-100, 100]. */
  temperature: number;
  /** Balanced Tint adjustment in [-100, 100]. */
  tint: number;
}

function clamp01(v: number): number {
  if (v <= 0) return 0;
  if (v >= 1) return 1;
  return v;
}

/**
 * Resolution-normalized sampling radius shared across WebGL2, TypeScript, and Rust:
 *   `rad = max(1, round(0.0015 * max(w, h)))`
 */
export function getDenoiseRadius(width: number, height: number): number {
  const longest = Math.max(
    Number.isFinite(width) ? width : 0,
    Number.isFinite(height) ? height : 0
  );
  return Math.max(1, Math.round(0.0015 * longest));
}

/**
 * Converts normalized RGB `[0, 1]` to BT.601 YCbCr:
 *   `Y  =  0.299000 * r + 0.587000 * g + 0.114000 * b`
 *   `Cb = -0.168736 * r - 0.331264 * g + 0.500000 * b`
 *   `Cr =  0.500000 * r - 0.418688 * g - 0.081312 * b`
 */
export function rgbToYCbCr(
  r: number,
  g: number,
  b: number
): [number, number, number] {
  const cr = clamp01(r);
  const cg = clamp01(g);
  const cb = clamp01(b);
  const y = 0.299 * cr + 0.587 * cg + 0.114 * cb;
  const u = -0.168736 * cr - 0.331264 * cg + 0.5 * cb;
  const v = 0.5 * cr - 0.418688 * cg - 0.081312 * cb;
  return [y, u, v];
}

/**
 * Converts BT.601 YCbCr back to clamped normalized RGB `[0, 1]`:
 *   `r = clamp(Y + 1.402000 * Cr, 0, 1)`
 *   `g = clamp(Y - 0.344136 * Cb - 0.714136 * Cr, 0, 1)`
 *   `b = clamp(Y + 1.772000 * Cb, 0, 1)`
 */
export function yCbCrToRgb(
  y: number,
  cb: number,
  cr: number
): [number, number, number] {
  const r = clamp01(y + 1.402 * cr);
  const g = clamp01(y - 0.344136 * cb - 0.714136 * cr);
  const b = clamp01(y + 1.772 * cb);
  return [r, g, b];
}

/**
 * Applies Section 4.1 BT.601 YCbCr Color Noise Reduction to an RGBA8 image buffer.
 * Smooths `Cb` and `Cr` across the 5-tap cross `(center + ±rad)` while keeping
 * center luminance `Y` strictly untouched.
 *
 * Non-mutating: always returns a newly allocated `Uint8ClampedArray`.
 */
export function applyColorDenoiseBuffer(
  srcRgba: Uint8ClampedArray,
  width: number,
  height: number,
  nrColor: number
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(srcRgba.length);
  const strength = clampNrValue(nrColor);
  if (
    strength <= 1e-6 ||
    width <= 0 ||
    height <= 0 ||
    srcRgba.length < width * height * 4
  ) {
    out.set(srcRgba);
    return out;
  }

  const rad = getDenoiseRadius(width, height);
  const blendC = (strength / 100.0) * 0.85;
  const maxX = width - 1;
  const maxY = height - 1;
  const inv255 = 1.0 / 255.0;

  for (let y = 0; y < height; y++) {
    const rowOff = y * width;
    const rowUpOff = (y > rad ? y - rad : 0) * width;
    const rowDnOff = (y + rad < maxY ? y + rad : maxY) * width;

    for (let x = 0; x < width; x++) {
      const idx = (rowOff + x) << 2;
      const idxL = (rowOff + (x > rad ? x - rad : 0)) << 2;
      const idxR = (rowOff + (x + rad < maxX ? x + rad : maxX)) << 2;
      const idxU = (rowUpOff + x) << 2;
      const idxD = (rowDnOff + x) << 2;

      const rC = srcRgba[idx] * inv255;
      const gC = srcRgba[idx + 1] * inv255;
      const bC = srcRgba[idx + 2] * inv255;
      const [yC, cbC, crC] = rgbToYCbCr(rC, gC, bC);

      const [, cbL, crL] = rgbToYCbCr(
        srcRgba[idxL] * inv255,
        srcRgba[idxL + 1] * inv255,
        srcRgba[idxL + 2] * inv255
      );
      const [, cbR, crR] = rgbToYCbCr(
        srcRgba[idxR] * inv255,
        srcRgba[idxR + 1] * inv255,
        srcRgba[idxR + 2] * inv255
      );
      const [, cbU, crU] = rgbToYCbCr(
        srcRgba[idxU] * inv255,
        srcRgba[idxU + 1] * inv255,
        srcRgba[idxU + 2] * inv255
      );
      const [, cbD, crD] = rgbToYCbCr(
        srcRgba[idxD] * inv255,
        srcRgba[idxD + 1] * inv255,
        srcRgba[idxD + 2] * inv255
      );

      const avgCb = (cbC + cbL + cbR + cbU + cbD) * 0.2;
      const avgCr = (crC + crL + crR + crU + crD) * 0.2;

      const cbOut = cbC + (avgCb - cbC) * blendC;
      const crOut = crC + (avgCr - crC) * blendC;

      const [rOut, gOut, bOut] = yCbCrToRgb(yC, cbOut, crOut);
      out[idx] = (rOut * 255.0 + 0.5) | 0;
      out[idx + 1] = (gOut * 255.0 + 0.5) | 0;
      out[idx + 2] = (bOut * 255.0 + 0.5) | 0;
      out[idx + 3] = srcRgba[idx + 3];
    }
  }

  return out;
}

/**
 * Applies Section 4.1 edge-preserving 5-tap bilateral Luminance Noise Reduction
 * to an RGBA8 image buffer:
 *   - `sigmaR = 0.03 + (nrLuminance / 100) * 0.18`
 *   - `w_q = exp(-((lum(q) - lum(p)) / sigmaR)^2)`
 *   - `bilateralRgb = sum(w_q * q) / sum(w_q)`
 *   - `rgb = clamp(mix(rgb, bilateralRgb, (nrLuminance / 100) * 0.85), 0, 1)`
 *
 * Non-mutating: always returns a newly allocated `Uint8ClampedArray`.
 */
export function applyLuminanceDenoiseBuffer(
  srcRgba: Uint8ClampedArray,
  width: number,
  height: number,
  nrLuminance: number
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(srcRgba.length);
  const strength = clampNrValue(nrLuminance);
  if (
    strength <= 1e-6 ||
    width <= 0 ||
    height <= 0 ||
    srcRgba.length < width * height * 4
  ) {
    out.set(srcRgba);
    return out;
  }

  const rad = getDenoiseRadius(width, height);
  const normStrength = strength / 100.0;
  const sigmaR = 0.03 + normStrength * 0.18;
  const invSigmaR = 1.0 / sigmaR;
  const blendL = normStrength * 0.85;
  const maxX = width - 1;
  const maxY = height - 1;
  const inv255 = 1.0 / 255.0;

  for (let y = 0; y < height; y++) {
    const rowOff = y * width;
    const rowUpOff = (y > rad ? y - rad : 0) * width;
    const rowDnOff = (y + rad < maxY ? y + rad : maxY) * width;

    for (let x = 0; x < width; x++) {
      const idx = (rowOff + x) << 2;
      const idxL = (rowOff + (x > rad ? x - rad : 0)) << 2;
      const idxR = (rowOff + (x + rad < maxX ? x + rad : maxX)) << 2;
      const idxU = (rowUpOff + x) << 2;
      const idxD = (rowDnOff + x) << 2;

      const rC = srcRgba[idx] * inv255;
      const gC = srcRgba[idx + 1] * inv255;
      const bC = srcRgba[idx + 2] * inv255;
      const lumC = 0.2126 * rC + 0.7152 * gC + 0.0722 * bC;

      // Center sample has weight 1.0 (delta = 0 -> exp(0) = 1)
      let sumR = rC;
      let sumG = gC;
      let sumB = bC;
      let sumW = 1.0;

      // Left neighbor
      const rL = srcRgba[idxL] * inv255;
      const gL = srcRgba[idxL + 1] * inv255;
      const bL = srcRgba[idxL + 2] * inv255;
      const dL = (0.2126 * rL + 0.7152 * gL + 0.0722 * bL - lumC) * invSigmaR;
      const wL = Math.exp(-(dL * dL));
      sumR += wL * rL;
      sumG += wL * gL;
      sumB += wL * bL;
      sumW += wL;

      // Right neighbor
      const rR = srcRgba[idxR] * inv255;
      const gR = srcRgba[idxR + 1] * inv255;
      const bR = srcRgba[idxR + 2] * inv255;
      const dR = (0.2126 * rR + 0.7152 * gR + 0.0722 * bR - lumC) * invSigmaR;
      const wR = Math.exp(-(dR * dR));
      sumR += wR * rR;
      sumG += wR * gR;
      sumB += wR * bR;
      sumW += wR;

      // Up neighbor
      const rU = srcRgba[idxU] * inv255;
      const gU = srcRgba[idxU + 1] * inv255;
      const bU = srcRgba[idxU + 2] * inv255;
      const dU = (0.2126 * rU + 0.7152 * gU + 0.0722 * bU - lumC) * invSigmaR;
      const wU = Math.exp(-(dU * dU));
      sumR += wU * rU;
      sumG += wU * gU;
      sumB += wU * bU;
      sumW += wU;

      // Down neighbor
      const rD = srcRgba[idxD] * inv255;
      const gD = srcRgba[idxD + 1] * inv255;
      const bD = srcRgba[idxD + 2] * inv255;
      const dD = (0.2126 * rD + 0.7152 * gD + 0.0722 * bD - lumC) * invSigmaR;
      const wD = Math.exp(-(dD * dD));
      sumR += wD * rD;
      sumG += wD * gD;
      sumB += wD * bD;
      sumW += wD;

      const invSumW = 1.0 / sumW;
      const bilR = sumR * invSumW;
      const bilG = sumG * invSumW;
      const bilB = sumB * invSumW;

      const rOut = clamp01(rC + (bilR - rC) * blendL);
      const gOut = clamp01(gC + (bilG - gC) * blendL);
      const bOut = clamp01(bC + (bilB - bC) * blendL);

      out[idx] = (rOut * 255.0 + 0.5) | 0;
      out[idx + 1] = (gOut * 255.0 + 0.5) | 0;
      out[idx + 2] = (bOut * 255.0 + 0.5) | 0;
      out[idx + 3] = srcRgba[idx + 3];
    }
  }

  return out;
}

/**
 * Convenience combined pass matching Section 4.1 stage order:
 * Color NR first, then edge-preserving bilateral Luminance NR.
 */
export function applyNoiseReductionBuffer(
  srcRgba: Uint8ClampedArray,
  width: number,
  height: number,
  nrLuminance: number,
  nrColor: number
): Uint8ClampedArray {
  const c = clampNrValue(nrColor);
  const l = clampNrValue(nrLuminance);
  if (c <= 1e-6 && l <= 1e-6) {
    return new Uint8ClampedArray(srcRgba);
  }
  const afterColor =
    c > 1e-6 ? applyColorDenoiseBuffer(srcRgba, width, height, c) : srcRgba;
  return l > 1e-6
    ? applyLuminanceDenoiseBuffer(afterColor, width, height, l)
    : afterColor === srcRgba
      ? new Uint8ClampedArray(srcRgba)
      : afterColor;
}

/**
 * Section 4.2 White Balance Eyedropper Neutralization.
 *
 * Given sampled unmodified source RGB `r, g, b ∈ [0.0, 1.0]`:
 *   - Floors channels at `0.02` (`rc`, `gc`, `bc`) to avoid shadow blow-ups
 *   - `temperature = clamp(round(((bc - rc) / (rc + bc)) * 140), -100, 100)`
 *   - `rbMean = 0.5 * (rc + bc)`
 *   - `tint = clamp(round(((gc - rbMean) / (gc + rbMean)) * 150), -100, 100)`
 */
export function computeNeutralizingWb(
  r: number,
  g: number,
  b: number
): NeutralizingWbResult {
  const safeR = Number.isFinite(r) ? clamp01(r) : 0.5;
  const safeG = Number.isFinite(g) ? clamp01(g) : 0.5;
  const safeB = Number.isFinite(b) ? clamp01(b) : 0.5;

  const rc = Math.max(safeR, 0.02);
  const gc = Math.max(safeG, 0.02);
  const bc = Math.max(safeB, 0.02);

  const rawTemperature = Math.round(((bc - rc) / (rc + bc)) * 140);
  const temperature = Math.max(-100, Math.min(100, rawTemperature));

  const rbMean = 0.5 * (rc + bc);
  const rawTint = Math.round(((gc - rbMean) / (gc + rbMean)) * 150);
  const tint = Math.max(-100, Math.min(100, rawTint));

  return {
    temperature: temperature === 0 ? 0 : temperature,
    tint: tint === 0 ? 0 : tint,
  };
}
