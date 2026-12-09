import { U8_TO_F32, clamp01, smoothstep } from "./luts";

// ============================================================================
// Resolution-Normalized Spatial Radii & Grain Cell Size (WebGL2 / TS / Rust)
// ============================================================================

export function getClarityRadius(width: number, height: number): number {
  return Math.max(1, Math.min(8, Math.round(0.002 * Math.max(width, height))));
}

/** v0.82.0 (`processVersion >= 2`): continuous scale-invariant Clarity radius (1.0..28.0 px). */
export function getClarityRadiusV2(width: number, height: number): number {
  const raw = Math.max(1, width, height) * 0.0022;
  return raw < 1.0 ? 1.0 : raw > 28.0 ? 28.0 : raw;
}

export function getTextureRadii(width: number, height: number): [number, number] {
  const longEdge = Math.max(width, height);
  return [
    Math.max(1, Math.round(0.0012 * longEdge)),
    Math.max(2, Math.round(0.0036 * longEdge)),
  ];
}

/** v0.82.0 (`processVersion >= 2`): continuous scale-invariant Texture inner/outer radii. */
export function getTextureRadiiV2(width: number, height: number): [number, number] {
  const rawR1 = Math.max(1, width, height) * 0.0008;
  const r1 = rawR1 < 0.75 ? 0.75 : rawR1 > 10.0 ? 10.0 : rawR1;
  return [r1, r1 * 2.6];
}

export function getSharpnessRadius(width: number, height: number): number {
  return Math.max(1, Math.round(0.001 * Math.max(width, height)));
}

/** v0.82.0 (`processVersion >= 2`): continuous scale-invariant Sharpening radius (0.75..10.0 px). */
export function getSharpnessRadiusV2(width: number, height: number): number {
  const raw = Math.max(1, width, height) * 0.00085;
  return raw < 0.75 ? 0.75 : raw > 10.0 ? 10.0 : raw;
}

export function getGrainCellSize(
  width: number,
  height: number,
  grainSize = 0
): number {
  const resScale = Math.max(1.0, Math.round(Math.max(width, height) / 1000.0));
  const userScale = grainSize > 1e-4 ? 1.0 + grainSize / 25.0 : 1.0;
  return resScale * userScale;
}

/** v0.82.0 (`processVersion >= 2`): fixed UV-space film grain frequency along the long edge. */
export function getGrainGridFreq(grainSize = 0): number {
  const clamped = Number.isFinite(grainSize) ? Math.max(0, Math.min(100, grainSize)) : 0;
  return 900.0 / (1.0 + clamped / 25.0);
}

/**
 * 12 non-center offsets `[dx, dy, spatialWeight]` of the 13-tap Gaussian disc
 * (`4 inner axial @ 0.5*r` + `4 diagonal @ 0.707*r` + `4 outer axial @ r`),
 * weighted by `exp(-(dx^2 + dy^2))` (`sigma = r / sqrt(2)`).
 */
export const BILATERAL_13_TAPS: ReadonlyArray<readonly [number, number, number]> = [
  [-0.5, 0.0, 0.77880078],
  [0.5, 0.0, 0.77880078],
  [0.0, -0.5, 0.77880078],
  [0.0, 0.5, 0.77880078],
  [-0.5, -0.5, 0.60653066],
  [0.5, -0.5, 0.60653066],
  [-0.5, 0.5, 0.60653066],
  [0.5, 0.5, 0.60653066],
  [-1.0, 0.0, 0.36787944],
  [1.0, 0.0, 0.36787944],
  [0.0, -1.0, 0.36787944],
  [0.0, 1.0, 0.36787944],
];

/** 8 non-center offsets `[dx, dy, spatialWeight]` of the 9-tap (3x3) binomial Gaussian. */
export const GAUSSIAN_9_TAPS: ReadonlyArray<readonly [number, number, number]> = [
  [-1.0, 0.0, 0.5],
  [1.0, 0.0, 0.5],
  [0.0, -1.0, 0.5],
  [0.0, 1.0, 0.5],
  [-1.0, -1.0, 0.25],
  [1.0, -1.0, 0.25],
  [-1.0, 1.0, 0.25],
  [1.0, 1.0, 0.25],
];

/** Zero-GC bilinear RGB sampler on a packed float32 RGB buffer (matches GL_LINEAR). */
export function sampleRgbBilinearInto(
  srcRgb: Float32Array,
  outW: number,
  outH: number,
  minX: number,
  fx: number,
  fy: number,
  out: Float32Array
): void {
  const maxX = outW - 1;
  const maxY = outH - 1;
  const cx = fx < minX ? minX : fx > maxX ? maxX : fx;
  const cy = fy < 0 ? 0 : fy > maxY ? maxY : fy;
  const x0 = cx | 0;
  const y0 = cy | 0;
  const x1 = x0 < maxX ? x0 + 1 : maxX;
  const y1 = y0 < maxY ? y0 + 1 : maxY;
  const tx = cx - x0;
  const ty = cy - y0;
  const ix = 1.0 - tx;
  const iy = 1.0 - ty;
  const w00 = ix * iy;
  const w10 = tx * iy;
  const w01 = ix * ty;
  const w11 = tx * ty;
  const row0 = y0 * outW;
  const row1 = y1 * outW;
  const i00 = (row0 + x0) * 3;
  const i10 = (row0 + x1) * 3;
  const i01 = (row1 + x0) * 3;
  const i11 = (row1 + x1) * 3;
  out[0] = srcRgb[i00] * w00 + srcRgb[i10] * w10 + srcRgb[i01] * w01 + srcRgb[i11] * w11;
  out[1] = srcRgb[i00 + 1] * w00 + srcRgb[i10 + 1] * w10 + srcRgb[i01 + 1] * w01 + srcRgb[i11 + 1] * w11;
  out[2] = srcRgb[i00 + 2] * w00 + srcRgb[i10 + 2] * w10 + srcRgb[i01 + 2] * w01 + srcRgb[i11 + 2] * w11;
}

/** Edge-preserving 13-tap bilateral Gaussian disc (shared by v2 Clarity & Texture outer). */
export function sampleBilateral13Into(
  srcRgb: Float32Array,
  outW: number,
  outH: number,
  minX: number,
  x: number,
  y: number,
  radiusPx: number,
  sigmaR: number,
  outRgb: Float32Array,
  tmpTap: Float32Array
): void {
  const cIdx = (y * outW + x) * 3;
  const cR = srcRgb[cIdx];
  const cG = srcRgb[cIdx + 1];
  const cB = srcRgb[cIdx + 2];
  const lumC = 0.2126 * cR + 0.7152 * cG + 0.0722 * cB;
  const invSigmaSq = 1.0 / (sigmaR * sigmaR);
  let sumR = cR;
  let sumG = cG;
  let sumB = cB;
  let sumW = 1.0;

  for (let k = 0; k < 12; k++) {
    const tap = BILATERAL_13_TAPS[k];
    sampleRgbBilinearInto(
      srcRgb,
      outW,
      outH,
      minX,
      x + tap[0] * radiusPx,
      y + tap[1] * radiusPx,
      tmpTap
    );
    const sr = tmpTap[0];
    const sg = tmpTap[1];
    const sb = tmpTap[2];
    const dL = 0.2126 * sr + 0.7152 * sg + 0.0722 * sb - lumC;
    const w = tap[2] * Math.exp(-(dL * dL) * invSigmaSq);
    sumR += sr * w;
    sumG += sg * w;
    sumB += sb * w;
    sumW += w;
  }
  const invW = 1.0 / sumW;
  outRgb[0] = sumR * invW;
  outRgb[1] = sumG * invW;
  outRgb[2] = sumB * invW;
}

/** Edge-preserving 9-tap (3x3) bilateral inner Gaussian (used by v2 Texture). */
export function sampleBilateral9Into(
  srcRgb: Float32Array,
  outW: number,
  outH: number,
  minX: number,
  x: number,
  y: number,
  radiusPx: number,
  sigmaR: number,
  outRgb: Float32Array,
  tmpTap: Float32Array
): void {
  const cIdx = (y * outW + x) * 3;
  const cR = srcRgb[cIdx];
  const cG = srcRgb[cIdx + 1];
  const cB = srcRgb[cIdx + 2];
  const lumC = 0.2126 * cR + 0.7152 * cG + 0.0722 * cB;
  const invSigmaSq = 1.0 / (sigmaR * sigmaR);
  let sumR = cR;
  let sumG = cG;
  let sumB = cB;
  let sumW = 1.0;

  for (let k = 0; k < 8; k++) {
    const tap = GAUSSIAN_9_TAPS[k];
    sampleRgbBilinearInto(
      srcRgb,
      outW,
      outH,
      minX,
      x + tap[0] * radiusPx,
      y + tap[1] * radiusPx,
      tmpTap
    );
    const sr = tmpTap[0];
    const sg = tmpTap[1];
    const sb = tmpTap[2];
    const dL = 0.2126 * sr + 0.7152 * sg + 0.0722 * sb - lumC;
    const w = tap[2] * Math.exp(-(dL * dL) * invSigmaSq);
    sumR += sr * w;
    sumG += sg * w;
    sumB += sb * w;
    sumW += w;
  }
  const invW = 1.0 / sumW;
  outRgb[0] = sumR * invW;
  outRgb[1] = sumG * invW;
  outRgb[2] = sumB * invW;
}

/** 9-tap (3x3 binomial) Rec.709 luminance Gaussian blur at continuous float radius. */
export function sampleGaussian9Luma(
  srcRgb: Float32Array,
  outW: number,
  outH: number,
  minX: number,
  x: number,
  y: number,
  radiusPx: number,
  tmpTap: Float32Array
): number {
  const cIdx = (y * outW + x) * 3;
  let sum =
    0.25 * (0.2126 * srcRgb[cIdx] + 0.7152 * srcRgb[cIdx + 1] + 0.0722 * srcRgb[cIdx + 2]);
  for (let k = 0; k < 8; k++) {
    const tap = GAUSSIAN_9_TAPS[k];
    sampleRgbBilinearInto(
      srcRgb,
      outW,
      outH,
      minX,
      x + tap[0] * radiusPx,
      y + tap[1] * radiusPx,
      tmpTap
    );
    const l = 0.2126 * tmpTap[0] + 0.7152 * tmpTap[1] + 0.0722 * tmpTap[2];
    sum += (tap[2] * 0.25) * l;
  }
  return sum;
}

/**
 * v0.82.0 (`processVersion >= 2`): UV-Normalized Resolution-Independent Film Grain.
 * Mirrors GLSL `sampleUvBilinearGrain` bit-for-bit across preview, 4800px, and 54 MP tiled exports.
 */
export function sampleUvBilinearGrain(
  u: number,
  v: number,
  outW: number,
  outH: number,
  grainSize = 0
): number {
  const longEdge = Math.max(1, outW, outH);
  const gridFreq = getGrainGridFreq(grainSize);
  const gxPos = u * (outW / longEdge) * gridFreq;
  const gyPos = v * (outH / longEdge) * gridFreq;
  const gx0 = gxPos > 0 ? Math.floor(gxPos) : 0;
  const gy0 = gyPos > 0 ? Math.floor(gyPos) : 0;
  const fx = gxPos - gx0;
  const fy = gyPos - gy0;
  const n00 = deterministicGrainNoise(gx0, gy0);
  const n10 = deterministicGrainNoise(gx0 + 1, gy0);
  const n01 = deterministicGrainNoise(gx0, gy0 + 1);
  const n11 = deterministicGrainNoise(gx0 + 1, gy0 + 1);
  const nx0 = n00 + (n10 - n00) * fx;
  const nx1 = n01 + (n11 - n01) * fx;
  const val = (nx0 + (nx1 - nx0) * fy) * 1.5;
  return val < -1.0 ? -1.0 : val > 1.0 ? 1.0 : val;
}

/**
 * Deepening Sprint D1 — Point-Star & Micro-Edge Protector (CPU Fallback Parity).
 * Mirrors `computeStarEdgeProtect` in `spatialPassHelpers.glsl.ts` verbatim:
 *   - Outer `r=2` ring (8 neighbors) avoids self-contamination on 2x2 stars.
 *   - Pre-smoothed 3x3 Sobel luminance gradient suppresses false noise edges in
 *     high-ISO dark sky while locking onto real rooflines & architectural edges.
 */
export function computeStarEdgeProtection(
  lumBuf: Float32Array,
  x: number,
  y: number,
  outW: number,
  outH: number,
  startX: number,
  rad: number,
  detailNorm: number
): number {
  const maxX = outW - 1;
  const maxY = outH - 1;
  const lumC = lumBuf[y * outW + x];
  const r2 = rad * 2;

  const xL1 = x - rad >= startX ? x - rad : startX;
  const xR1 = x + rad <= maxX ? x + rad : maxX;
  const yU1 = y - rad >= 0 ? y - rad : 0;
  const yD1 = y + rad <= maxY ? y + rad : maxY;

  const xL2 = x - r2 >= startX ? x - r2 : startX;
  const xR2 = x + r2 <= maxX ? x + r2 : maxX;
  const yU2 = y - r2 >= 0 ? y - r2 : 0;
  const yD2 = y + r2 <= maxY ? y + r2 : maxY;

  const row0 = y * outW;
  const rowU1 = yU1 * outW;
  const rowD1 = yD1 * outW;
  const rowU2 = yU2 * outW;
  const rowD2 = yD2 * outW;

  const r2L = lumBuf[row0 + xL2];
  const r2R = lumBuf[row0 + xR2];
  const r2U = lumBuf[rowU2 + x];
  const r2D = lumBuf[rowD2 + x];
  const r2TL = lumBuf[rowU2 + xL2];
  const r2TR = lumBuf[rowU2 + xR2];
  const r2BL = lumBuf[rowD2 + xL2];
  const r2BR = lumBuf[rowD2 + xR2];
  const ringSum = r2L + r2R + r2U + r2D + r2TL + r2TR + r2BL + r2BR;
  const ringMean = 0.125 * ringSum;
  const ringSq =
    0.125 *
    (r2L * r2L + r2R * r2R + r2U * r2U + r2D * r2D +
      r2TL * r2TL + r2TR * r2TR + r2BL * r2BL + r2BR * r2BR);
  const ringStd = Math.sqrt(Math.max(0.0, ringSq - ringMean * ringMean));
  const ringMin = Math.min(r2L, r2R, r2U, r2D, r2TL, r2TR, r2BL, r2BR);
  const ringMax = Math.max(r2L, r2R, r2U, r2D, r2TL, r2TR, r2BL, r2BR);
  const neighborMedian = (ringSum - ringMin - ringMax) / 6.0;
  const localNoiseFloor = ringStd > 0.015 ? ringStd : 0.015;

  const peakExcess = lumC - neighborMedian;
  let starMask = 0.0;
  if (lumC > 0.12 && peakExcess > 0.06) {
    const snr = peakExcess / localNoiseFloor;
    const x1L = x > startX ? x - 1 : startX;
    const x1R = x < maxX ? x + 1 : maxX;
    const y1U = y > 0 ? y - 1 : 0;
    const y1D = y < maxY ? y + 1 : maxY;
    const max4Nbr = Math.max(
      lumBuf[row0 + x1L],
      lumBuf[row0 + x1R],
      lumBuf[y1U * outW + x],
      lumBuf[y1D * outW + x]
    );
    const psfSupport = smoothstep(
      0.15,
      0.30,
      (max4Nbr - neighborMedian) / (peakExcess > 0.001 ? peakExcess : 0.001)
    );
    const snrGate = smoothstep(2.8, 4.2, snr);
    const excessGate = smoothstep(0.06, 0.16, peakExcess);
    starMask = excessGate * snrGate * psfSupport;
  }

  const sL = 0.5 * (lumBuf[row0 + xL1] + r2L);
  const sR = 0.5 * (lumBuf[row0 + xR1] + r2R);
  const sU = 0.5 * (lumBuf[rowU1 + x] + r2U);
  const sD = 0.5 * (lumBuf[rowD1 + x] + r2D);
  const sTL = 0.5 * (lumBuf[rowU1 + xL1] + r2TL);
  const sTR = 0.5 * (lumBuf[rowU1 + xR1] + r2TR);
  const sBL = 0.5 * (lumBuf[rowD1 + xL1] + r2BL);
  const sBR = 0.5 * (lumBuf[rowD1 + xR1] + r2BR);

  const gx = (-sTL - 2.0 * sL - sBL) + (sTR + 2.0 * sR + sBR);
  const gy = (-sTL - 2.0 * sU - sTR) + (sBL + 2.0 * sD + sBR);
  const grad = 0.25 * Math.sqrt(gx * gx + gy * gy);
  const edgeMask = smoothstep(0.18 - 0.10 * detailNorm, 0.42 - 0.15 * detailNorm, grad);

  const weightedEdge = edgeMask * (0.45 + 0.55 * detailNorm);
  return clamp01(starMask > weightedEdge ? starMask : weightedEdge);
}

// ============================================================================
// Single-Pixel Helpers (Clarity, Texture, Vignette, Sharpness, Film Grain)
// ============================================================================

export function applyClarityToRgb(
  r: number,
  g: number,
  b: number,
  blurR: number,
  blurG: number,
  blurB: number,
  clarity: number
): [number, number, number] {
  const cr = clamp01(r), cg = clamp01(g), cb = clamp01(b);
  const cl = clarity / 100.0;
  if (Math.abs(cl) < 1e-6) return [cr, cg, cb];
  const lum = 0.2126 * cr + 0.7152 * cg + 0.0722 * cb;
  const gain = cl * 0.85 * (4.0 * lum * (1.0 - lum));
  return [
    clamp01(cr + (cr - blurR) * gain),
    clamp01(cg + (cg - blurG) * gain),
    clamp01(cb + (cb - blurB) * gain),
  ];
}

export function applyTextureToRgb(
  r: number, g: number, b: number,
  b1r: number, b1g: number, b1b: number,
  b2r: number, b2g: number, b2b: number,
  texture: number
): [number, number, number] {
  const cr = clamp01(r), cg = clamp01(g), cb = clamp01(b);
  if (Math.abs(texture) <= 1e-4) return [cr, cg, cb];
  const dL = Math.abs(0.2126 * (b1r - b2r) + 0.7152 * (b1g - b2g) + 0.0722 * (b1b - b2b));
  const scale = (texture / 100.0) * 1.45 * Math.exp(-((dL / 0.22) * (dL / 0.22)));
  const bpR = Math.max(-0.18, Math.min(0.18, b1r - b2r));
  const bpG = Math.max(-0.18, Math.min(0.18, b1g - b2g));
  const bpB = Math.max(-0.18, Math.min(0.18, b1b - b2b));
  return [clamp01(cr + bpR * scale), clamp01(cg + bpG * scale), clamp01(cb + bpB * scale)];
}

export function applyVignetteToRgb(
  r: number,
  g: number,
  b: number,
  u: number,
  v: number,
  vignette: number
): [number, number, number] {
  const cr = clamp01(r), cg = clamp01(g), cb = clamp01(b);
  if (Math.abs(vignette) < 1e-4) return [cr, cg, cb];
  const vig = vignette / 100.0;
  const dx = (u - 0.5) * 2.0, dy = (v - 0.5) * 2.0;
  const vigMask = smoothstep(0.45, 1.42, Math.sqrt(dx * dx + dy * dy));
  if (vig < 0) {
    const mult = 1.0 + vig * 0.85 * vigMask;
    return [clamp01(cr * mult), clamp01(cg * mult), clamp01(cb * mult)];
  }
  const amt = vig * 0.65 * vigMask;
  return [
    clamp01(cr + (1.0 - cr) * amt),
    clamp01(cg + (1.0 - cg) * amt),
    clamp01(cb + (1.0 - cb) * amt),
  ];
}

export function applyUnsharpMaskChannel(
  center: number,
  blur1px: number,
  sharpness: number
): number {
  const c = clamp01(center);
  const s = Number.isFinite(sharpness) ? Math.max(0, Math.min(100, sharpness)) : 0;
  if (s <= 1e-6) return c;
  const b = clamp01(blur1px);
  return clamp01(c + (c - b) * (s / 100.0) * 1.2);
}

export function applyUnsharpMaskRgb(
  r: number,
  g: number,
  b: number,
  blurR: number,
  blurG: number,
  blurB: number,
  sharpness: number
): [number, number, number] {
  return [
    applyUnsharpMaskChannel(r, blurR, sharpness),
    applyUnsharpMaskChannel(g, blurG, sharpness),
    applyUnsharpMaskChannel(b, blurB, sharpness),
  ];
}

export function applyUnsharpMaskBuffer(
  srcRgba: Uint8ClampedArray,
  width: number,
  height: number,
  sharpness: number
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(srcRgba.length);
  const s = Number.isFinite(sharpness) ? Math.max(0, Math.min(100, sharpness)) : 0;
  if (s <= 1e-6 || width <= 0 || height <= 0) {
    out.set(srcRgba);
    return out;
  }
  const gain = (s / 100.0) * 1.2;
  const rad = getSharpnessRadius(width, height);
  const maxX = width - 1, maxY = height - 1;
  const invBlur = 1.0 / (4.0 * 255.0);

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
      const cR = U8_TO_F32[srcRgba[idx]];
      const cG = U8_TO_F32[srcRgba[idx + 1]];
      const cB = U8_TO_F32[srcRgba[idx + 2]];
      const bR = (srcRgba[idxL] + srcRgba[idxR] + srcRgba[idxU] + srcRgba[idxD]) * invBlur;
      const bG = (srcRgba[idxL + 1] + srcRgba[idxR + 1] + srcRgba[idxU + 1] + srcRgba[idxD + 1]) * invBlur;
      const bB = (srcRgba[idxL + 2] + srcRgba[idxR + 2] + srcRgba[idxU + 2] + srcRgba[idxD + 2]) * invBlur;
      out[idx] = (clamp01(cR + (cR - bR) * gain) * 255 + 0.5) | 0;
      out[idx + 1] = (clamp01(cG + (cG - bG) * gain) * 255 + 0.5) | 0;
      out[idx + 2] = (clamp01(cB + (cB - bB) * gain) * 255 + 0.5) | 0;
      out[idx + 3] = srcRgba[idx + 3];
    }
  }
  return out;
}

export function deterministicGrainNoise(px: number, py: number): number {
  const gx = px > 0 ? Math.floor(px) >>> 0 : 0;
  const gy = py > 0 ? Math.floor(py) >>> 0 : 0;
  let h = (Math.imul(gx, 374761393) + Math.imul(gy, 668265263)) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177) >>> 0;
  h = (h ^ (h >>> 16)) >>> 0;
  return ((h & 0x00ffffff) / 16777216.0) * 2.0 - 1.0;
}

export function applyGrainToRgb(
  r: number,
  g: number,
  b: number,
  px: number,
  py: number,
  grainAmount: number,
  grainSize = 0
): [number, number, number] {
  const cr = clamp01(r), cg = clamp01(g), cb = clamp01(b);
  if (grainAmount <= 1e-4) return [cr, cg, cb];
  const cell = grainSize > 1e-4 ? 1.0 + grainSize / 25.0 : 1.0;
  const gx = cell > 1.0 ? Math.floor(px / cell) : px;
  const gy = cell > 1.0 ? Math.floor(py / cell) : py;
  const n = deterministicGrainNoise(gx, gy);
  const lum = 0.2126 * cr + 0.7152 * cg + 0.0722 * cb;
  const delta = n * (grainAmount / 100.0) * 0.14 * (0.35 + 0.65 * (4.0 * lum * (1.0 - lum)));
  return [clamp01(cr + delta), clamp01(cg + delta), clamp01(cb + delta)];
}
