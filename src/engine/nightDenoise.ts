/**
 * Deepening Sprint D1 / v0.33.0 — Studio-Grade Pure-TS Night Denoise & 1:1 Detail Loupe Engine
 * Zero external dependencies. Implements:
 *  - Guardrail #1: Scaled Chebyshev ring (r=2..5) Faint & Bright Point-Star Mask
 *  - Guardrail #2: 3×3 box pre-smoothed Sobel Micro-Edge Mask
 *  - Guardrail #3: Fine 9-tap + Dense 2-level Luminance-Guided Chroma Pyramid (crushes 16–36px blotches)
 *  - Shadow-Adaptive 3×3 Patch-Based NLM Luminance Denoise + `renderDetailLoupeCrop`
 */

import type { EditSettings } from "../types/darkknight";
import type { NightDenoiseSlice } from "../types/enhanceTypes";
import {
  acquireFloat32Scratch,
  acquireUint8ClampedScratch,
} from "./scratchBufferPool";
import {
  GAUSSIAN_9_TAPS,
  getSharpnessRadiusV2,
  sampleUvBilinearGrain,
} from "./pipeline/spatialFilters";

const clamp01 = (v: number): number => (v >= 1 ? 1 : v > 0 ? v : 0);
const clampIdx = (v: number, maxVal: number): number => (v <= 0 ? 0 : v >= maxVal ? maxVal : v);
const clamp100 = (v: number | undefined, fallback: number): number =>
  typeof v !== "number" || !Number.isFinite(v) ? fallback : v <= 0 ? 0 : v >= 100 ? 100 : v;

// Separable 1D Gaussian spatial weights for quarter-res 5×5 dense chroma bilateral (sigma_sp = 2.0)
const SP5_1D = [0.60653066, 0.8824969, 1.0, 0.8824969, 0.60653066];

function smoothstep(e0: number, e1: number, x: number): number {
  const span = e1 - e0;
  if (span <= 1e-8) return x >= e1 ? 1 : 0;
  const t = clamp01((x - e0) / span);
  return t * t * (3.0 - 2.0 * t);
}

function starRingRadiusPx(w: number, h: number): number {
  const r = Math.round(0.0008 * Math.max(w, h));
  return r < 2 ? 2 : r > 5 ? 5 : r;
}

function chromaGuideSigmaY(yVal: number): number {
  return 0.03 + 0.085 * Math.sqrt(yVal > 0 ? yVal : 0);
}

function computeStarEdgeProtectMap(
  yPlane: Float32Array,
  w: number,
  h: number,
  detail: number,
  scaleW = w,
  scaleH = h
): Float32Array {
  const total = w * h, maxX = w - 1, maxY = h - 1;
  const ySmooth = acquireFloat32Scratch("nightDenoise.ySmooth", total);
  const protect = acquireFloat32Scratch("nightDenoise.protect", total);

  // Guardrail #2a: 3×3 box pre-smooth luminance before Sobel
  const inv9 = 1.0 / 9.0;
  for (let y = 0; y < h; y++) {
    const r0 = (y > 0 ? y - 1 : 0) * w, rC = y * w, r2 = (y < maxY ? y + 1 : maxY) * w;
    for (let x = 0; x < w; x++) {
      const x0 = x > 0 ? x - 1 : 0, x2 = x < maxX ? x + 1 : maxX;
      ySmooth[rC + x] =
        (yPlane[r0 + x0] + yPlane[r0 + x] + yPlane[r0 + x2] +
         yPlane[rC + x0] + yPlane[rC + x] + yPlane[rC + x2] +
         yPlane[r2 + x0] + yPlane[r2 + x] + yPlane[r2 + x2]) * inv9;
    }
  }

  const edgeLo = 0.18 - 0.10 * detail, edgeHi = 0.42 - 0.15 * detail;
  const edgeWeight = 0.45 + 0.55 * detail;
  const ringR = starRingRadiusPx(scaleW, scaleH), invRing = 1.0 / (8 * ringR);

  for (let y = 0; y < h; y++) {
    const rC = y * w, yU = (y > 0 ? y - 1 : 0) * w, yD = (y < maxY ? y + 1 : maxY) * w;
    const rTop = clampIdx(y - ringR, maxY) * w, rBot = clampIdx(y + ringR, maxY) * w;
    for (let x = 0; x < w; x++) {
      const idx = rC + x, lumP = yPlane[idx];
      const xL = x > 0 ? x - 1 : 0, xR = x < maxX ? x + 1 : maxX;
      let starMask = 0.0;
      if (lumP > 0.12) {
        // Guardrail #1: Scaled Chebyshev ring mean & std (8*ringR pixels) for faint & bright stars
        const xRingL = clampIdx(x - ringR, maxX), xRingR = clampIdx(x + ringR, maxX);
        let ringSum = 0.0, ringSq = 0.0;
        for (let dx = -ringR; dx <= ringR; dx++) {
          const rx = clampIdx(x + dx, maxX);
          const vt = yPlane[rTop + rx], vb = yPlane[rBot + rx];
          ringSum += vt + vb;
          ringSq += vt * vt + vb * vb;
        }
        for (let dy = -(ringR - 1); dy <= ringR - 1; dy++) {
          const ry = clampIdx(y + dy, maxY) * w;
          const vl = yPlane[ry + xRingL], vr = yPlane[ry + xRingR];
          ringSum += vl + vr;
          ringSq += vl * vl + vr * vr;
        }
        const ringMean = ringSum * invRing;
        const peakExcess = lumP - ringMean;
        if (peakExcess > 0.08) {
          if (lumP > 0.35 && peakExcess > 0.15) {
            starMask = smoothstep(0.15, 0.35, peakExcess);
          }
          const max4Nbr = Math.max(
            yPlane[yU + x], yPlane[yD + x], yPlane[rC + xL], yPlane[rC + xR]
          );
          if (max4Nbr > ringMean + 0.25 * peakExcess) {
            const ringVar = ringSq * invRing - ringMean * ringMean;
            const ringStd = Math.sqrt(ringVar > 0 ? ringVar : 0);
            const snr = peakExcess / (ringStd > 0.015 ? ringStd : 0.015);
            const faintMask = smoothstep(0.08, 0.16, peakExcess) * smoothstep(2.6, 4.0, snr);
            if (faintMask > starMask) starMask = faintMask;
          }
        }
      }
      // Guardrail #2b: 3×3 Sobel gradient on pre-smoothed luminance
      const tl = ySmooth[yU + xL], tm = ySmooth[yU + x], tr = ySmooth[yU + xR];
      const ml = ySmooth[rC + xL], mr = ySmooth[rC + xR];
      const bl = ySmooth[yD + xL], bm = ySmooth[yD + x], br = ySmooth[yD + xR];
      const gx = 0.25 * ((tr + 2.0 * mr + br) - (tl + 2.0 * ml + bl));
      const gy = 0.25 * ((bl + 2.0 * bm + br) - (tl + 2.0 * tm + tr));
      const edgeMask = smoothstep(edgeLo, edgeHi, Math.sqrt(gx * gx + gy * gy));
      const p = Math.max(starMask, edgeMask * edgeWeight);
      protect[idx] = p > 1 ? 1 : p;
    }
  }
  return protect;
}

function runGuidedChroma9TapPass(
  yPlane: Float32Array,
  cbIn: Float32Array,
  crIn: Float32Array,
  cbOut: Float32Array,
  crOut: Float32Array,
  w: number,
  h: number,
  stride: number
): void {
  const maxX = w - 1, maxY = h - 1, invSigmaYSq = 1.0 / (0.11 * 0.11);
  for (let y = 0; y < h; y++) {
    const r0 = clampIdx(y - stride, maxY) * w, r1 = y * w, r2 = clampIdx(y + stride, maxY) * w;
    for (let x = 0; x < w; x++) {
      const pIdx = r1 + x, yP = yPlane[pIdx];
      const c0 = clampIdx(x - stride, maxX), c2 = clampIdx(x + stride, maxX);
      let sumCb = 0.0, sumCr = 0.0, sumW = 0.0;
      for (let ry = 0; ry < 3; ry++) {
        const ro = ry === 0 ? r0 : ry === 1 ? r1 : r2;
        for (let rx = 0; rx < 3; rx++) {
          const q = ro + (rx === 0 ? c0 : rx === 1 ? x : c2);
          const dy = yPlane[q] - yP;
          const wt = dy === 0 ? 1.0 : Math.exp(-(dy * dy) * invSigmaYSq);
          sumCb += wt * cbIn[q];
          sumCr += wt * crIn[q];
          sumW += wt;
        }
      }
      const invW = 1.0 / sumW;
      cbOut[pIdx] = sumCb * invW;
      crOut[pIdx] = sumCr * invW;
    }
  }
}

function boxDownsample2x(
  yIn: Float32Array, cbIn: Float32Array, crIn: Float32Array,
  yOut: Float32Array, cbOut: Float32Array, crOut: Float32Array,
  w: number, h: number, w2: number, h2: number
): void {
  const maxX = w - 1, maxY = h - 1;
  for (let y = 0; y < h2; y++) {
    const sy0 = y << 1, sy1 = sy0 < maxY ? sy0 + 1 : maxY;
    const row0 = sy0 * w, row1 = sy1 * w, dstRow = y * w2;
    for (let x = 0; x < w2; x++) {
      const sx0 = x << 1, sx1 = sx0 < maxX ? sx0 + 1 : maxX;
      const i00 = row0 + sx0, i10 = row0 + sx1, i01 = row1 + sx0, i11 = row1 + sx1;
      const dst = dstRow + x;
      yOut[dst] = 0.25 * (yIn[i00] + yIn[i10] + yIn[i01] + yIn[i11]);
      cbOut[dst] = 0.25 * (cbIn[i00] + cbIn[i10] + cbIn[i01] + cbIn[i11]);
      crOut[dst] = 0.25 * (crIn[i00] + crIn[i10] + crIn[i01] + crIn[i11]);
    }
  }
}

function runDense5x5GuidedChromaPass(
  yBuf: Float32Array, cbIn: Float32Array, crIn: Float32Array,
  cbOut: Float32Array, crOut: Float32Array, w: number, h: number
): void {
  const maxX = w - 1, maxY = h - 1;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const idx = row + x, y0 = yBuf[idx];
      const sigY = chromaGuideSigmaY(y0), inv2SigSq = 1.0 / (2.0 * sigY * sigY);
      let sumW = 0.0, sumCb = 0.0, sumCr = 0.0;
      for (let dy = -2; dy <= 2; dy++) {
        const qRow = clampIdx(y + dy, maxY) * w, spY = SP5_1D[dy + 2];
        for (let dx = -2; dx <= 2; dx++) {
          const qi = qRow + clampIdx(x + dx, maxX);
          const dLum = yBuf[qi] - y0;
          const wt = spY * SP5_1D[dx + 2] * Math.exp(-(dLum * dLum) * inv2SigSq);
          sumW += wt;
          sumCb += wt * cbIn[qi];
          sumCr += wt * crIn[qi];
        }
      }
      const invW = 1.0 / (sumW > 1e-6 ? sumW : 1e-6);
      cbOut[idx] = sumCb * invW;
      crOut[idx] = sumCr * invW;
    }
  }
}

function applyGuidedChromaPyramid(
  yPlane: Float32Array,
  cbPlane: Float32Array,
  crPlane: Float32Array,
  w: number,
  h: number,
  r1: number,
  nrColor: number,
  nrSmoothness: number
): void {
  const total = w * h;
  const cbS1 = acquireFloat32Scratch("nightDenoise.cbS1", total);
  const crS1 = acquireFloat32Scratch("nightDenoise.crS1", total);
  runGuidedChroma9TapPass(yPlane, cbPlane, crPlane, cbS1, crS1, w, h, r1);

  const w2 = (w + 1) >> 1, h2 = (h + 1) >> 1, n2 = w2 * h2;
  const w4 = (w2 + 1) >> 1, h4 = (h2 + 1) >> 1, n4 = w4 * h4;
  const y2 = acquireFloat32Scratch("nightDenoise.pyrY2", n2);
  const cb2 = acquireFloat32Scratch("nightDenoise.pyrCb2", n2);
  const cr2 = acquireFloat32Scratch("nightDenoise.pyrCr2", n2);
  const y4 = acquireFloat32Scratch("nightDenoise.pyrY4", n4);
  const cb4A = acquireFloat32Scratch("nightDenoise.pyrCb4A", n4);
  const cr4A = acquireFloat32Scratch("nightDenoise.pyrCr4A", n4);
  const cb4B = acquireFloat32Scratch("nightDenoise.pyrCb4B", n4);
  const cr4B = acquireFloat32Scratch("nightDenoise.pyrCr4B", n4);

  boxDownsample2x(yPlane, cbS1, crS1, y2, cb2, cr2, w, h, w2, h2);
  boxDownsample2x(y2, cb2, cr2, y4, cb4A, cr4A, w2, h2, w4, h4);
  runDense5x5GuidedChromaPass(y4, cb4A, cr4A, cb4B, cr4B, w4, h4);
  runDense5x5GuidedChromaPass(y4, cb4B, cr4B, cb4A, cr4A, w4, h4);

  const smoothW = 0.35 + 0.55 * (nrSmoothness / 100.0);
  const blendC = Math.min(0.99, (nrColor / 100.0) * (0.88 + 0.11 * (nrSmoothness / 100.0)));
  const scaleX = w4 / w, scaleY = h4 / h, maxX4 = w4 - 1, maxY4 = h4 - 1;

  for (let y = 0; y < h; y++) {
    const gy = (y + 0.5) * scaleY - 0.5;
    const cy0 = clampIdx(Math.floor(gy), maxY4), cy1 = cy0 < maxY4 ? cy0 + 1 : maxY4;
    const fy = clamp01(gy - cy0), iy = 1.0 - fy;
    const r0 = cy0 * w4, r1c = cy1 * w4, dstRow = y * w;
    for (let x = 0; x < w; x++) {
      const idx = dstRow + x, yFull = yPlane[idx];
      const sigY = chromaGuideSigmaY(yFull), inv2SigSq = 1.0 / (2.0 * sigY * sigY);
      const gx = (x + 0.5) * scaleX - 0.5;
      const cx0 = clampIdx(Math.floor(gx), maxX4), cx1 = cx0 < maxX4 ? cx0 + 1 : maxX4;
      const fx = clamp01(gx - cx0), ix = 1.0 - fx;

      const q00 = r0 + cx0, q10 = r0 + cx1, q01 = r1c + cx0, q11 = r1c + cx1;
      const d00 = yFull - y4[q00], d10 = yFull - y4[q10];
      const d01 = yFull - y4[q01], d11 = yFull - y4[q11];
      const w00 = ix * iy * Math.exp(-(d00 * d00) * inv2SigSq);
      const w10 = fx * iy * Math.exp(-(d10 * d10) * inv2SigSq);
      const w01 = ix * fy * Math.exp(-(d01 * d01) * inv2SigSq);
      const w11 = fx * fy * Math.exp(-(d11 * d11) * inv2SigSq);
      const sumW = w00 + w10 + w01 + w11;

      let cbM = cbS1[idx], crM = crS1[idx];
      if (sumW > 1e-5) {
        const invW = 1.0 / sumW;
        const cbUp = (w00 * cb4A[q00] + w10 * cb4A[q10] + w01 * cb4A[q01] + w11 * cb4A[q11]) * invW;
        const crUp = (w00 * cr4A[q00] + w10 * cr4A[q10] + w01 * cr4A[q01] + w11 * cr4A[q11]) * invW;
        const wCoarse = smoothW * (sumW > 1.0 ? 1.0 : sumW);
        cbM = cbM + (cbUp - cbM) * wCoarse;
        crM = crM + (crUp - crM) * wCoarse;
      }
      cbPlane[idx] = cbPlane[idx] + (cbM - cbPlane[idx]) * blendC;
      crPlane[idx] = crPlane[idx] + (crM - crPlane[idx]) * blendC;
    }
  }
}

export function applyPatchNlmNightDenoise(
  srcRgba: Uint8ClampedArray,
  width: number,
  height: number,
  opts?: Partial<NightDenoiseSlice>,
  dst?: Uint8ClampedArray,
  fullImageWidth?: number,
  fullImageHeight?: number
): Uint8ClampedArray {
  const out =
    dst && dst.length >= srcRgba.length
      ? dst.length === srcRgba.length
        ? dst
        : dst.subarray(0, srcRgba.length)
      : new Uint8ClampedArray(srcRgba.length);
  const nrLuminance = clamp100(opts?.nrLuminance, 0);
  const nrColor = clamp100(opts?.nrColor, 0);
  const nrDetail = clamp100(opts?.nrDetail, 50);
  const nrSmoothness = clamp100(opts?.nrSmoothness, 50);

  if (width <= 0 || height <= 0 || srcRgba.length < width * height * 4 || (nrLuminance <= 1e-6 && nrColor <= 1e-6)) {
    out.set(srcRgba);
    return out;
  }

  const total = width * height, inv255 = 1.0 / 255.0;
  const yPlane = acquireFloat32Scratch("nightDenoise.yPlane", total);
  const cbPlane = acquireFloat32Scratch("nightDenoise.cbPlane", total);
  const crPlane = acquireFloat32Scratch("nightDenoise.crPlane", total);

  for (let i = 0; i < total; i++) {
    const i4 = i << 2;
    const r = srcRgba[i4] * inv255, g = srcRgba[i4 + 1] * inv255, b = srcRgba[i4 + 2] * inv255;
    yPlane[i] = 0.299 * r + 0.587 * g + 0.114 * b;
    cbPlane[i] = -0.168736 * r - 0.331264 * g + 0.5 * b;
    crPlane[i] = 0.5 * r - 0.418688 * g - 0.081312 * b;
  }

  const scaleW = fullImageWidth && fullImageWidth > 0 ? fullImageWidth : width;
  const scaleH = fullImageHeight && fullImageHeight > 0 ? fullImageHeight : height;
  const r1 = Math.max(1, Math.round(0.0015 * Math.max(scaleW, scaleH)));

  // Shadow-Adaptive 3×3 Patch-Based NLM Luminance Denoise modulated by Star/Edge Protection
  // Runs first so the denoised, edge-sharp luminance guides the multi-scale chroma pyramid cleanly.
  let yFinal = yPlane;
  if (nrLuminance > 1e-6) {
    const detailNorm = nrDetail / 100.0, lumaNorm = nrLuminance / 100.0;
    const protect = computeStarEdgeProtectMap(yPlane, width, height, detailNorm, scaleW, scaleH);
    const hBase = (0.03 + lumaNorm * 0.16) * (1.30 - detailNorm * 0.70);
    const baseBlend = lumaNorm * 0.94, maxX = width - 1, maxY = height - 1;
    const yOut = acquireFloat32Scratch("nightDenoise.yOut", total);

    for (let y = 0; y < height; y++) {
      const pyM = (y > 0 ? y - 1 : 0) * width, py0 = y * width, pyP = (y < maxY ? y + 1 : maxY) * width;
      for (let x = 0; x < width; x++) {
        const pIdx = py0 + x, yP = yPlane[pIdx];
        const hEff = hBase * (1.18 - 0.38 * smoothstep(0.08, 0.65, yP));
        const inv9HSq = 1.0 / (9.0 * Math.max(hEff * hEff, 1e-5));
        const pxM = x > 0 ? x - 1 : 0, pxP = x < maxX ? x + 1 : maxX;
        const p00 = yPlane[pyM + pxM], p01 = yPlane[pyM + x], p02 = yPlane[pyM + pxP];
        const p10 = yPlane[py0 + pxM], p12 = yPlane[py0 + pxP];
        const p20 = yPlane[pyP + pxM], p21 = yPlane[pyP + x], p22 = yPlane[pyP + pxP];
        let sumY = yP, sumW = 1.0;

        for (let sy = -2; sy <= 2; sy++) {
          const qy = clampIdx(y + sy * r1, maxY);
          const qyM = (qy > 0 ? qy - 1 : 0) * width, qy0 = qy * width, qyP = (qy < maxY ? qy + 1 : maxY) * width;
          for (let sx = -2; sx <= 2; sx++) {
            if (sx === 0 && sy === 0) continue;
            const qx = clampIdx(x + sx * r1, maxX);
            const qxM = qx > 0 ? qx - 1 : 0, qxP = qx < maxX ? qx + 1 : maxX;
            const d00 = p00 - yPlane[qyM + qxM], d01 = p01 - yPlane[qyM + qx], d02 = p02 - yPlane[qyM + qxP];
            const d10 = p10 - yPlane[qy0 + qxM], d11 = yP - yPlane[qy0 + qx],  d12 = p12 - yPlane[qy0 + qxP];
            const d20 = p20 - yPlane[qyP + qxM], d21 = p21 - yPlane[qyP + qx], d22 = p22 - yPlane[qyP + qxP];
            const ssd =
              d00 * d00 + d01 * d01 + d02 * d02 +
              d10 * d10 + d11 * d11 + d12 * d12 +
              d20 * d20 + d21 * d21 + d22 * d22;
            const wq = Math.exp(-ssd * inv9HSq);
            sumY += wq * yPlane[qy0 + qx];
            sumW += wq;
          }
        }
        const effectiveBlend = baseBlend * (1.0 - 0.90 * protect[pIdx]);
        yOut[pIdx] = yP + (sumY / sumW - yP) * effectiveBlend;
      }
    }
    yFinal = yOut;
  }

  // Guardrail #3: Fine 9-Tap + Dense 2-Level Luminance-Guided Chroma Pyramid
  if (nrColor > 1e-6) {
    applyGuidedChromaPyramid(yFinal, cbPlane, crPlane, width, height, r1, nrColor, nrSmoothness);
  }

  for (let i = 0; i < total; i++) {
    const yV = yFinal[i], cbV = cbPlane[i], crV = crPlane[i], i4 = i << 2;
    out[i4] = (clamp01(yV + 1.402 * crV) * 255.0 + 0.5) | 0;
    out[i4 + 1] = (clamp01(yV - 0.344136 * cbV - 0.714136 * crV) * 255.0 + 0.5) | 0;
    out[i4 + 2] = (clamp01(yV + 1.772 * cbV) * 255.0 + 0.5) | 0;
    out[i4 + 3] = srcRgba[i4 + 3];
  }
  return out;
}

function applyStandard5TapDenoise(
  src: Uint8ClampedArray,
  w: number,
  h: number,
  nrLuminance: number,
  nrColor: number,
  finalDst?: Uint8ClampedArray,
  scaleW = w,
  scaleH = h
): Uint8ClampedArray {
  const rad = Math.max(1, Math.round(0.0015 * Math.max(scaleW, scaleH)));
  const maxX = w - 1, maxY = h - 1, inv255 = 1.0 / 255.0;
  const hasColor = nrColor > 1e-6;
  const hasLuma = nrLuminance > 1e-6;
  const outBuf = finalDst ?? new Uint8ClampedArray(src.length);
  let cur: Uint8ClampedArray = src;

  if (hasColor) {
    const dst = hasLuma
      ? acquireUint8ClampedScratch("nightDenoise.stdColor", src.length)
      : outBuf;
    const blendC = (nrColor / 100.0) * 0.85;
    for (let y = 0; y < h; y++) {
      const r0 = y * w, rU = clampIdx(y - rad, maxY) * w, rD = clampIdx(y + rad, maxY) * w;
      for (let x = 0; x < w; x++) {
        const i4 = (r0 + x) << 2, l4 = (r0 + clampIdx(x - rad, maxX)) << 2, r4 = (r0 + clampIdx(x + rad, maxX)) << 2;
        const u4 = (rU + x) << 2, d4 = (rD + x) << 2;
        const rC = cur[i4] * inv255, gC = cur[i4 + 1] * inv255, bC = cur[i4 + 2] * inv255;
        const y0 = 0.299 * rC + 0.587 * gC + 0.114 * bC;
        const cb0 = -0.168736 * rC - 0.331264 * gC + 0.5 * bC, cr0 = 0.5 * rC - 0.418688 * gC - 0.081312 * bC;
        const sR = (cur[l4] + cur[r4] + cur[u4] + cur[d4]) * inv255;
        const sG = (cur[l4 + 1] + cur[r4 + 1] + cur[u4 + 1] + cur[d4 + 1]) * inv255;
        const sB = (cur[l4 + 2] + cur[r4 + 2] + cur[u4 + 2] + cur[d4 + 2]) * inv255;
        const cbO = cb0 + ((cb0 + (-0.168736 * sR - 0.331264 * sG + 0.5 * sB)) * 0.2 - cb0) * blendC;
        const crO = cr0 + ((cr0 + (0.5 * sR - 0.418688 * sG - 0.081312 * sB)) * 0.2 - cr0) * blendC;
        dst[i4] = (clamp01(y0 + 1.402 * crO) * 255.0 + 0.5) | 0;
        dst[i4 + 1] = (clamp01(y0 - 0.344136 * cbO - 0.714136 * crO) * 255.0 + 0.5) | 0;
        dst[i4 + 2] = (clamp01(y0 + 1.772 * cbO) * 255.0 + 0.5) | 0;
        dst[i4 + 3] = cur[i4 + 3];
      }
    }
    cur = dst;
  }

  if (hasLuma) {
    const dst = outBuf, normL = nrLuminance / 100.0;
    const invSigmaSq = 1.0 / ((0.03 + normL * 0.18) * (0.03 + normL * 0.18)), blendL = normL * 0.85;
    for (let y = 0; y < h; y++) {
      const r0 = y * w, rU = clampIdx(y - rad, maxY) * w, rD = clampIdx(y + rad, maxY) * w;
      for (let x = 0; x < w; x++) {
        const i4 = (r0 + x) << 2;
        const cR = cur[i4] * inv255, cG = cur[i4 + 1] * inv255, cB = cur[i4 + 2] * inv255;
        const lum0 = 0.2126 * cR + 0.7152 * cG + 0.0722 * cB;
        let sR = cR, sG = cG, sB = cB, sW = 1.0;
        const taps = [(r0 + clampIdx(x - rad, maxX)) << 2, (r0 + clampIdx(x + rad, maxX)) << 2, (rU + x) << 2, (rD + x) << 2];
        for (let t = 0; t < 4; t++) {
          const k = taps[t], qR = cur[k] * inv255, qG = cur[k + 1] * inv255, qB = cur[k + 2] * inv255;
          const dl = 0.2126 * qR + 0.7152 * qG + 0.0722 * qB - lum0;
          const wt = Math.exp(-(dl * dl) * invSigmaSq);
          sR += wt * qR; sG += wt * qG; sB += wt * qB; sW += wt;
        }
        const invW = 1.0 / sW;
        dst[i4] = (clamp01(cR + (sR * invW - cR) * blendL) * 255.0 + 0.5) | 0;
        dst[i4 + 1] = (clamp01(cG + (sG * invW - cG) * blendL) * 255.0 + 0.5) | 0;
        dst[i4 + 2] = (clamp01(cB + (sB * invW - cB) * blendL) * 255.0 + 0.5) | 0;
        dst[i4 + 3] = cur[i4 + 3];
      }
    }
    cur = dst;
  }
  if (cur === src) {
    outBuf.set(src);
    return outBuf;
  }
  return cur;
}

function sampleRgbaLumaBilinear(
  buf: Uint8ClampedArray,
  w: number,
  h: number,
  fx: number,
  fy: number,
  inv255: number
): number {
  const maxX = w - 1;
  const maxY = h - 1;
  const cx = fx < 0 ? 0 : fx > maxX ? maxX : fx;
  const cy = fy < 0 ? 0 : fy > maxY ? maxY : fy;
  const x0 = cx | 0;
  const y0 = cy | 0;
  const x1 = x0 < maxX ? x0 + 1 : maxX;
  const y1 = y0 < maxY ? y0 + 1 : maxY;
  const tx = cx - x0;
  const ty = cy - y0;
  const ix = 1.0 - tx;
  const iy = 1.0 - ty;
  const row0 = y0 * w;
  const row1 = y1 * w;
  const i00 = (row0 + x0) << 2;
  const i10 = (row0 + x1) << 2;
  const i01 = (row1 + x0) << 2;
  const i11 = (row1 + x1) << 2;
  const l00 = 0.2126 * buf[i00] + 0.7152 * buf[i00 + 1] + 0.0722 * buf[i00 + 2];
  const l10 = 0.2126 * buf[i10] + 0.7152 * buf[i10 + 1] + 0.0722 * buf[i10 + 2];
  const l01 = 0.2126 * buf[i01] + 0.7152 * buf[i01 + 1] + 0.0722 * buf[i01 + 2];
  const l11 = 0.2126 * buf[i11] + 0.7152 * buf[i11 + 1] + 0.0722 * buf[i11 + 2];
  return (l00 * ix * iy + l10 * tx * iy + l01 * ix * ty + l11 * tx * ty) * inv255;
}

export function renderDetailLoupeCrop(
  srcRgba: Uint8ClampedArray,
  srcW: number,
  srcH: number,
  edits: EditSettings,
  options?: {
    showBefore?: boolean;
    dst?: Uint8ClampedArray;
    usePooledOutput?: boolean;
    fullImageWidth?: number;
    fullImageHeight?: number;
  }
): Uint8ClampedArray {
  const out =
    options?.dst && options.dst.length >= srcRgba.length
      ? options.dst.length === srcRgba.length
        ? options.dst
        : options.dst.subarray(0, srcRgba.length)
      : options?.usePooledOutput
        ? acquireUint8ClampedScratch("detailLoupe.out", srcRgba.length)
        : new Uint8ClampedArray(srcRgba.length);

  if (options?.showBefore || srcW <= 0 || srcH <= 0 || srcRgba.length < srcW * srcH * 4) {
    out.set(srcRgba);
    return out;
  }

  const scaleW = options?.fullImageWidth && options.fullImageWidth > 0 ? options.fullImageWidth : srcW;
  const scaleH = options?.fullImageHeight && options.fullImageHeight > 0 ? options.fullImageHeight : srcH;
  const isV2 = (edits.processVersion ?? 2) >= 2;

  const nrLuma = clamp100(edits.nrLuminance, 0), nrColor = clamp100(edits.nrColor, 0);
  const sharpness = clamp100(edits.sharpness, 0), grainAmount = clamp100(edits.grainAmount, 0);
  const grainSize = clamp100(edits.grainSize, 0);
  const hasDenoise = nrLuma > 1e-6 || nrColor > 1e-6;
  const hasSharpness = sharpness > 1e-6;

  let sharpSrc: Uint8ClampedArray = srcRgba;
  if (hasDenoise) {
    const denoiseTarget = hasSharpness
      ? acquireUint8ClampedScratch("detailLoupe.preSharp", srcRgba.length)
      : out;
    sharpSrc = edits.nrNightMode
      ? applyPatchNlmNightDenoise(srcRgba, srcW, srcH, edits, denoiseTarget, scaleW, scaleH)
      : applyStandard5TapDenoise(srcRgba, srcW, srcH, nrLuma, nrColor, denoiseTarget, scaleW, scaleH);
  } else if (!hasSharpness) {
    out.set(srcRgba);
  }

  const inv255 = 1.0 / 255.0, maxX = srcW - 1, maxY = srcH - 1;

  if (hasSharpness) {
    const sharpAmt = sharpness / 100.0;
    const gain = sharpAmt * 1.2;
    if (isV2) {
      const sharpRad = getSharpnessRadiusV2(scaleW, scaleH);
      const nrFloor = nrLuma > 0.001 ? (nrLuma / 100.0) * 0.065 : 0.0;
      for (let y = 0; y < srcH; y++) {
        const r0 = y * srcW;
        for (let x = 0; x < srcW; x++) {
          const i4 = (r0 + x) << 2;
          const cR = sharpSrc[i4] * inv255, cG = sharpSrc[i4 + 1] * inv255, cB = sharpSrc[i4 + 2] * inv255;
          const lumC = 0.2126 * cR + 0.7152 * cG + 0.0722 * cB;
          let lumBlur = 0.25 * lumC;
          for (let k = 0; k < 8; k++) {
            const tap = GAUSSIAN_9_TAPS[k];
            lumBlur += (tap[2] * 0.25) * sampleRgbaLumaBilinear(sharpSrc, srcW, srcH, x + tap[0] * sharpRad, y + tap[1] * sharpRad, inv255);
          }
          const lumaDiff = lumC - lumBlur;
          const absDiff = Math.abs(lumaDiff);
          let edgeMask = smoothstep(0.024, 0.068, absDiff);
          if (nrFloor > 0.0) {
            edgeMask *= smoothstep(nrFloor * 0.6, nrFloor * 2.2, absDiff);
          }
          const rawDelta = lumaDiff * gain * edgeMask;
          const negLimit = 0.065 * sharpAmt * (0.55 + 0.45 * smoothstep(0.05, 0.25, lumC));
          const posLimit = 0.085 * sharpAmt * (1.0 - 0.45 * smoothstep(0.75, 0.96, lumC));
          const clampedDelta = rawDelta < -negLimit ? -negLimit : rawDelta > posLimit ? posLimit : rawDelta;
          const maxC = cR > cG ? (cR > cB ? cR : cB) : cG > cB ? cG : cB;
          const minC = cR < cG ? (cR < cB ? cR : cB) : cG < cB ? cG : cB;
          const safeDelta =
            clampedDelta >= 0.0
              ? Math.min(clampedDelta, Math.max(0.0, 1.0 - maxC) * 0.85 + clampedDelta * 0.15)
              : Math.max(clampedDelta, -minC * 0.85 + clampedDelta * 0.15);
          out[i4] = (clamp01(cR + safeDelta) * 255.0 + 0.5) | 0;
          out[i4 + 1] = (clamp01(cG + safeDelta) * 255.0 + 0.5) | 0;
          out[i4 + 2] = (clamp01(cB + safeDelta) * 255.0 + 0.5) | 0;
          out[i4 + 3] = sharpSrc[i4 + 3];
        }
      }
    } else {
      const rad = Math.max(1, Math.round(0.001 * Math.max(scaleW, scaleH))), inv4 = 0.25 * inv255;
      for (let y = 0; y < srcH; y++) {
        const r0 = y * srcW, rU = clampIdx(y - rad, maxY) * srcW, rD = clampIdx(y + rad, maxY) * srcW;
        for (let x = 0; x < srcW; x++) {
          const i4 = (r0 + x) << 2, l4 = (r0 + clampIdx(x - rad, maxX)) << 2, r4 = (r0 + clampIdx(x + rad, maxX)) << 2;
          const u4 = (rU + x) << 2, d4 = (rD + x) << 2;
          const cR = sharpSrc[i4] * inv255, cG = sharpSrc[i4 + 1] * inv255, cB = sharpSrc[i4 + 2] * inv255;
          const bR = (sharpSrc[l4] + sharpSrc[r4] + sharpSrc[u4] + sharpSrc[d4]) * inv4;
          const bG = (sharpSrc[l4 + 1] + sharpSrc[r4 + 1] + sharpSrc[u4 + 1] + sharpSrc[d4 + 1]) * inv4;
          const bB = (sharpSrc[l4 + 2] + sharpSrc[r4 + 2] + sharpSrc[u4 + 2] + sharpSrc[d4 + 2]) * inv4;
          out[i4] = (clamp01(cR + (cR - bR) * gain) * 255.0 + 0.5) | 0;
          out[i4 + 1] = (clamp01(cG + (cG - bG) * gain) * 255.0 + 0.5) | 0;
          out[i4 + 2] = (clamp01(cB + (cB - bB) * gain) * 255.0 + 0.5) | 0;
          out[i4 + 3] = sharpSrc[i4 + 3];
        }
      }
    }
  }

  if (grainAmount > 1e-6) {
    const factor = (grainAmount / 100.0) * 0.14;
    if (isV2) {
      const invScaleW = 1.0 / Math.max(1, scaleW);
      const invScaleH = 1.0 / Math.max(1, scaleH);
      for (let y = 0; y < srcH; y++) {
        const rowOff = y * srcW;
        const vCoord = (y + 0.5) * invScaleH;
        for (let x = 0; x < srcW; x++) {
          const i4 = (rowOff + x) << 2;
          const noise = sampleUvBilinearGrain((x + 0.5) * invScaleW, vCoord, scaleW, scaleH, grainSize);
          const r = out[i4] * inv255, g = out[i4 + 1] * inv255, b = out[i4 + 2] * inv255;
          const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
          const delta = noise * factor * (0.35 + 2.6 * lum * (1.0 - lum));
          out[i4] = (clamp01(r + delta) * 255.0 + 0.5) | 0;
          out[i4 + 1] = (clamp01(g + delta) * 255.0 + 0.5) | 0;
          out[i4 + 2] = (clamp01(b + delta) * 255.0 + 0.5) | 0;
        }
      }
    } else {
      const cell = grainSize > 1e-4 ? 1.0 + grainSize / 25.0 : 1.0;
      const invCell = cell > 1.0001 ? 1.0 / cell : 1.0;
      for (let y = 0; y < srcH; y++) {
        const gyHash = Math.imul((cell > 1.0001 ? Math.floor(y * invCell) : y) >>> 0, 668265263) >>> 0, rowOff = y * srcW;
        for (let x = 0; x < srcW; x++) {
          const i4 = (rowOff + x) << 2, gx = (cell > 1.0001 ? Math.floor(x * invCell) : x) >>> 0;
          let hG = (Math.imul(gx, 374761393) + gyHash) >>> 0;
          hG = Math.imul(hG ^ (hG >>> 13), 1274126177) >>> 0;
          hG = (hG ^ (hG >>> 16)) >>> 0;
          const noise = ((hG & 0x00ffffff) / 16777216.0) * 2.0 - 1.0;
          const r = out[i4] * inv255, g = out[i4 + 1] * inv255, b = out[i4 + 2] * inv255;
          const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
          const delta = noise * factor * (0.35 + 2.6 * lum * (1.0 - lum));
          out[i4] = (clamp01(r + delta) * 255.0 + 0.5) | 0;
          out[i4 + 1] = (clamp01(g + delta) * 255.0 + 0.5) | 0;
          out[i4 + 2] = (clamp01(b + delta) * 255.0 + 0.5) | 0;
        }
      }
    }
  }
  return out;
}
