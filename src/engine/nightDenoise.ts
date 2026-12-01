/**
 * Deepening Sprint D1 (`v0.11.0`) — Studio-Grade Pure-TS Night Denoise & 1:1 Detail Loupe Engine
 * Zero external dependencies. Implements:
 *  - Guardrail #1: Outer r=2 Chebyshev ring (16-pixel) Point-Star Mask
 *  - Guardrail #2: 3×3 box pre-smoothed Sobel Micro-Edge Mask
 *  - Guardrail #3: Cascaded 2-scale 9-tap luminance-guided (sigmaY=0.11) YCbCr Chroma Denoise
 *  - 3×3 Patch-Based NLM Luminance Denoise + `renderDetailLoupeCrop` (Before/After, NR, Sharpness, Grain)
 */

import type { EditSettings } from "../types/darkknight";
import type { NightDenoiseSlice } from "../types/enhanceTypes";
import {
  acquireFloat32Scratch,
  acquireUint8ClampedScratch,
} from "./scratchBufferPool";

const clamp01 = (v: number): number => (v >= 1 ? 1 : v > 0 ? v : 0);
const clampIdx = (v: number, maxVal: number): number => (v <= 0 ? 0 : v >= maxVal ? maxVal : v);
const clamp100 = (v: number | undefined, fallback: number): number =>
  typeof v !== "number" || !Number.isFinite(v) ? fallback : v <= 0 ? 0 : v >= 100 ? 100 : v;

function smoothstep(e0: number, e1: number, x: number): number {
  const span = e1 - e0;
  if (span <= 1e-8) return x >= e1 ? 1 : 0;
  const t = clamp01((x - e0) / span);
  return t * t * (3.0 - 2.0 * t);
}

function computeStarEdgeProtectMap(
  yPlane: Float32Array,
  w: number,
  h: number,
  r1: number,
  detail: number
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
  const edgeWeight = 0.45 + 0.55 * detail, ring2 = 2 * r1, inv16 = 1.0 / 16.0;

  for (let y = 0; y < h; y++) {
    const rC = y * w, yU = (y > 0 ? y - 1 : 0) * w, yD = (y < maxY ? y + 1 : maxY) * w;
    const rM2 = clampIdx(y - ring2, maxY) * w, rM1 = clampIdx(y - r1, maxY) * w;
    const rP1 = clampIdx(y + r1, maxY) * w, rP2 = clampIdx(y + ring2, maxY) * w;
    for (let x = 0; x < w; x++) {
      const idx = rC + x, lumP = yPlane[idx];
      let starMask = 0.0;
      if (lumP > 0.30) {
        // Guardrail #1: Outer r=2 Chebyshev ring mean (16 pixels at max(|dx|,|dy|) == 2)
        const xM2 = clampIdx(x - ring2, maxX), xM1 = clampIdx(x - r1, maxX);
        const xP1 = clampIdx(x + r1, maxX), xP2 = clampIdx(x + ring2, maxX);
        const ringSum =
          yPlane[rM2 + xM2] + yPlane[rM2 + xM1] + yPlane[rM2 + x] + yPlane[rM2 + xP1] + yPlane[rM2 + xP2] +
          yPlane[rM1 + xM2] + yPlane[rM1 + xP2] + yPlane[rC + xM2] + yPlane[rC + xP2] +
          yPlane[rP1 + xM2] + yPlane[rP1 + xP2] +
          yPlane[rP2 + xM2] + yPlane[rP2 + xM1] + yPlane[rP2 + x] + yPlane[rP2 + xP1] + yPlane[rP2 + xP2];
        const peakExcess = lumP - ringSum * inv16;
        if (peakExcess > 0.15) starMask = smoothstep(0.15, 0.35, peakExcess);
      }
      // Guardrail #2b: 3×3 Sobel gradient on pre-smoothed luminance
      const xL = x > 0 ? x - 1 : 0, xR = x < maxX ? x + 1 : maxX;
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
    const rows = [clampIdx(y - stride, maxY) * w, y * w, clampIdx(y + stride, maxY) * w];
    for (let x = 0; x < w; x++) {
      const pIdx = rows[1] + x, yP = yPlane[pIdx];
      const cols = [clampIdx(x - stride, maxX), x, clampIdx(x + stride, maxX)];
      let sumCb = 0.0, sumCr = 0.0, sumW = 0.0;
      for (let ry = 0; ry < 3; ry++) {
        const ro = rows[ry];
        for (let rx = 0; rx < 3; rx++) {
          const q = ro + cols[rx];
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

export function applyPatchNlmNightDenoise(
  srcRgba: Uint8ClampedArray,
  width: number,
  height: number,
  opts?: Partial<NightDenoiseSlice>,
  dst?: Uint8ClampedArray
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

  const r1 = Math.max(1, Math.round(0.0015 * Math.max(width, height)));
  const r2 = Math.max(3, Math.round(r1 * (2.2 + nrSmoothness / 28.0)));

  // Guardrail #3: Cascaded 2-Scale 9-Tap Guided YCbCr Chroma Denoise
  let cbFinal = cbPlane, crFinal = crPlane;
  if (nrColor > 1e-6) {
    const cbS1 = acquireFloat32Scratch("nightDenoise.cbS1", total);
    const crS1 = acquireFloat32Scratch("nightDenoise.crS1", total);
    const cbS2 = acquireFloat32Scratch("nightDenoise.cbS2", total);
    const crS2 = acquireFloat32Scratch("nightDenoise.crS2", total);
    runGuidedChroma9TapPass(yPlane, cbPlane, crPlane, cbS1, crS1, width, height, r1);
    runGuidedChroma9TapPass(yPlane, cbS1, crS1, cbS2, crS2, width, height, r2);
    const blendC = Math.min(0.99, (nrColor / 100.0) * (0.88 + 0.11 * (nrSmoothness / 100.0)));
    for (let i = 0; i < total; i++) {
      cbS2[i] = cbPlane[i] + (cbS2[i] - cbPlane[i]) * blendC;
      crS2[i] = crPlane[i] + (crS2[i] - crPlane[i]) * blendC;
    }
    cbFinal = cbS2;
    crFinal = crS2;
  }

  // 3×3 Patch-Based NLM Luminance Denoise modulated by Star/Edge Protection
  let yFinal = yPlane;
  if (nrLuminance > 1e-6) {
    const detailNorm = nrDetail / 100.0, lumaNorm = nrLuminance / 100.0;
    const protect = computeStarEdgeProtectMap(yPlane, width, height, r1, detailNorm);
    const hBw = (0.03 + lumaNorm * 0.16) * (1.30 - detailNorm * 0.70);
    const inv9HSq = 1.0 / (9.0 * Math.max(hBw * hBw, 1e-5));
    const baseBlend = lumaNorm * 0.94, maxX = width - 1, maxY = height - 1;
    const yOut = acquireFloat32Scratch("nightDenoise.yOut", total);

    for (let y = 0; y < height; y++) {
      const pyM = (y > 0 ? y - 1 : 0) * width, py0 = y * width, pyP = (y < maxY ? y + 1 : maxY) * width;
      for (let x = 0; x < width; x++) {
        const pIdx = py0 + x, yP = yPlane[pIdx];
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

  for (let i = 0; i < total; i++) {
    const yV = yFinal[i], cbV = cbFinal[i], crV = crFinal[i], i4 = i << 2;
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
  finalDst?: Uint8ClampedArray
): Uint8ClampedArray {
  const rad = Math.max(1, Math.round(0.0015 * Math.max(w, h)));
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

export function renderDetailLoupeCrop(
  srcRgba: Uint8ClampedArray,
  srcW: number,
  srcH: number,
  edits: EditSettings,
  options?: { showBefore?: boolean; dst?: Uint8ClampedArray; usePooledOutput?: boolean }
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
      ? applyPatchNlmNightDenoise(srcRgba, srcW, srcH, edits, denoiseTarget)
      : applyStandard5TapDenoise(srcRgba, srcW, srcH, nrLuma, nrColor, denoiseTarget);
  } else if (!hasSharpness) {
    out.set(srcRgba);
  }

  const inv255 = 1.0 / 255.0, maxX = srcW - 1, maxY = srcH - 1;

  if (hasSharpness) {
    const gain = (sharpness / 100.0) * 1.2;
    const rad = Math.max(1, Math.round(0.001 * Math.max(srcW, srcH))), inv4 = 0.25 * inv255;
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

  if (grainAmount > 1e-6) {
    const cell = grainSize > 1e-4 ? 1.0 + grainSize / 25.0 : 1.0;
    const invCell = cell > 1.0001 ? 1.0 / cell : 1.0, factor = (grainAmount / 100.0) * 0.14;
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
  return out;
}
