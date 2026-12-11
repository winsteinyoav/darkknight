import { acquireFloat32Scratch } from "../scratchBufferPool";
import { buildBradfordWbMatrix, linearToSrgb, srgbToLinear } from "./colorScience";
import { clamp01 } from "./luts";
import { computeStarEdgeProtection } from "./spatial";

// ============================================================================
// Sprint 8 & Sprint 1 (v0.81.0) — Noise Reduction (BT.601 YCbCr Color NR +
// Bilateral Luminance NR) and Bradford White Balance Eyedropper Neutralization
// ============================================================================

export function getDenoiseRadius(width: number, height: number): number {
  return Math.max(1, Math.round(0.0015 * Math.max(width, height)));
}

/**
 * Computes neutralizing White Balance Temperature & Tint from a sampled
 * unmodified source sRGB triplet (channels in [0.0, 1.0]) by inverting
 * `buildBradfordWbMatrix(temp, tint)` in linear light so warm tungsten
 * casts like `[230, 185, 130]` neutralize to `< 2 LSB` residual chroma.
 */
export function computeNeutralizingWb(
  r: number,
  g: number,
  b: number
): { temperature: number; tint: number } {
  const safeR = Number.isFinite(r) ? clamp01(r) : 0.5;
  const safeG = Number.isFinite(g) ? clamp01(g) : 0.5;
  const safeB = Number.isFinite(b) ? clamp01(b) : 0.5;

  const rc = Math.max(safeR, 0.01);
  const gc = Math.max(safeG, 0.01);
  const bc = Math.max(safeB, 0.01);

  const rl = srgbToLinear(rc);
  const gl = srgbToLinear(gc);
  const bl = srgbToLinear(bc);

  if (Math.max(rl, gl, bl) - Math.min(rl, gl, bl) < 1e-6) {
    return { temperature: 0, tint: 0 };
  }

  const mat = new Float32Array(9);
  const evalCost = (temp: number, tint: number): number => {
    buildBradfordWbMatrix(temp, tint, mat);
    const or = Math.max(0.0, mat[0] * rl + mat[1] * gl + mat[2] * bl);
    const og = Math.max(0.0, mat[3] * rl + mat[4] * gl + mat[5] * bl);
    const ob = Math.max(0.0, mat[6] * rl + mat[7] * gl + mat[8] * bl);
    const sr = linearToSrgb(or);
    const sg = linearToSrgb(og);
    const sb = linearToSrgb(ob);
    return Math.abs(sr - sg) + Math.abs(sb - sg) + Math.abs(sr - sb);
  };

  // Pure green/magenta tint casts (R === B) keep temperature anchored at 0 and solve 1D tint
  if (Math.abs(rc - bc) < 1e-6) {
    let bestTi = 0;
    let bestCost = evalCost(0, 0);
    for (let ti = -100; ti <= 100; ti += 1) {
      const c = evalCost(0, ti);
      if (c < bestCost) {
        bestCost = c;
        bestTi = ti;
      }
    }
    return { temperature: 0, tint: bestTi === 0 ? 0 : bestTi };
  }

  let bestT = 0;
  let bestTi = 0;
  let bestCost = evalCost(0, 0);

  // Coarse 11x11 global search over [-100, +100]^2
  for (let t = -100; t <= 100; t += 20) {
    for (let ti = -100; ti <= 100; ti += 20) {
      const c = evalCost(t, ti);
      if (c < bestCost) {
        bestCost = c;
        bestT = t;
        bestTi = ti;
      }
    }
  }

  // Multi-scale coordinate/diagonal refinement down to 1-unit integer slider precision
  const steps = [10, 4, 2, 1];
  const dirs: ReadonlyArray<readonly [number, number]> = [
    [1, 0], [-1, 0], [0, 1], [0, -1],
    [1, 1], [1, -1], [-1, 1], [-1, -1],
  ];
  for (let s = 0; s < steps.length; s++) {
    const step = steps[s];
    let improved = true;
    while (improved) {
      improved = false;
      for (let d = 0; d < dirs.length; d++) {
        const nt = Math.max(-100, Math.min(100, bestT + dirs[d][0] * step));
        const nti = Math.max(-100, Math.min(100, bestTi + dirs[d][1] * step));
        const c = evalCost(nt, nti);
        if (c < bestCost - 1e-9) {
          bestCost = c;
          bestT = nt;
          bestTi = nti;
          improved = true;
        }
      }
    }
  }

  return {
    temperature: bestT === 0 ? 0 : bestT,
    tint: bestTi === 0 ? 0 : bestTi,
  };
}

/**
 * High-speed fused spatial Denoise stage (Color NR + Bilateral Luminance NR,
 * plus Sprint 10 Multi-Scale Night Denoise when `nrNightMode === true`)
 * executed in the spatial pass before Sharpness & Film Grain.
 * Matches `spatialDisplayPass.frag.ts` verbatim.
 */
export function runDenoiseStage(
  srcRgb: Float32Array,
  dstRgb: Float32Array | null,
  dstRgba: Uint8ClampedArray | null,
  unclippedDst: Uint8ClampedArray | null,
  outW: number,
  outH: number,
  startX: number,
  nrLuminance: number,
  nrColor: number,
  showShadowClipping: boolean,
  showHighlightClipping: boolean,
  nrDetail = 50,
  nrSmoothness = 50,
  nrNightMode = false
): void {
  const hasColor = nrColor > 1e-4;
  const hasLuma = nrLuminance > 1e-4;
  const clampedL = Math.min(100, Math.max(0, Number.isFinite(nrLuminance) ? nrLuminance : 0));
  const clampedC = Math.min(100, Math.max(0, Number.isFinite(nrColor) ? nrColor : 0));
  const clampedDetail = Math.min(100, Math.max(0, Number.isFinite(nrDetail) ? nrDetail : 50));
  const clampedSmooth = Math.min(100, Math.max(0, Number.isFinite(nrSmoothness) ? nrSmoothness : 50));

  const rad = getDenoiseRadius(outW, outH);
  const rad2 = Math.max(3, Math.round(rad * (2.2 + clampedSmooth / 28.0)));
  const maxX = outW - 1;
  const maxY = outH - 1;
  const detailNorm = clampedDetail / 100.0;
  const smoothNorm = clampedSmooth / 100.0;
  const blendC = nrNightMode
    ? Math.min(0.99, Math.max(0, (clampedC / 100.0) * (0.88 + 0.11 * smoothNorm)))
    : (clampedC / 100.0) * 0.85;
  const blendL = nrNightMode
    ? Math.min(0.95, Math.max(0, (clampedL / 100.0) * 0.94))
    : (clampedL / 100.0) * 0.85;
  const sigmaR = nrNightMode
    ? Math.max(0.003, (0.03 + (clampedL / 100.0) * 0.16) * (1.30 - detailNorm * 0.70))
    : 0.03 + (clampedL / 100.0) * 0.18;
  const invSigmaRSq = 1.0 / Math.max(sigmaR * sigmaR, 1e-5);
  const invChromaLumSq = 1.0 / (0.11 * 0.11);
  const directPack = dstRgba !== null;
  const checkClip = showShadowClipping || showHighlightClipping;
  const hiClip = 254.0 / 255.0 - 1e-6;
  const shClip = 1.0 / 255.0 + 1e-6;

  // Precompute Rec.709 luminance plane once when Night Denoise luminance NLM is active
  let lumBuf: Float32Array | null = null;
  if (nrNightMode && hasLuma) {
    const total = outW * outH;
    lumBuf = acquireFloat32Scratch("pipelineDenoise.lumBuf", total);
    for (let i = 0; i < total; i++) {
      const c3 = i * 3;
      lumBuf[i] = 0.2126 * srcRgb[c3] + 0.7152 * srcRgb[c3 + 1] + 0.0722 * srcRgb[c3 + 2];
    }
  }

  const chromaDirs: ReadonlyArray<readonly [number, number]> = [
    [-1, 0], [1, 0], [0, -1], [0, 1],
    [-1, -1], [1, -1], [-1, 1], [1, 1],
  ];
  const nlmOffsets: ReadonlyArray<readonly [number, number]> = [
    [-1, -1], [1, -1], [-1, 1], [1, 1],
    [-2, 0], [2, 0], [0, -2], [0, 2],
  ];

  for (let y = 0; y < outH; y++) {
    const rowOff = y * outW;
    const rowUpOff = (y > rad ? y - rad : 0) * outW;
    const rowDnOff = (y + rad < maxY ? y + rad : maxY) * outW;

    for (let x = 0; x < startX; x++) {
      const pxIdx = rowOff + x;
      const cIdx = pxIdx * 3;
      if (directPack) {
        const d4 = pxIdx << 2;
        const r8 = (srcRgb[cIdx] * 255 + 0.5) | 0;
        const g8 = (srcRgb[cIdx + 1] * 255 + 0.5) | 0;
        const b8 = (srcRgb[cIdx + 2] * 255 + 0.5) | 0;
        dstRgba[d4] = r8;
        dstRgba[d4 + 1] = g8;
        dstRgba[d4 + 2] = b8;
        if (unclippedDst) {
          unclippedDst[d4] = r8;
          unclippedDst[d4 + 1] = g8;
          unclippedDst[d4 + 2] = b8;
        }
      } else if (dstRgb && dstRgb !== srcRgb) {
        dstRgb[cIdx] = srcRgb[cIdx];
        dstRgb[cIdx + 1] = srcRgb[cIdx + 1];
        dstRgb[cIdx + 2] = srcRgb[cIdx + 2];
      }
    }

    for (let x = startX; x < outW; x++) {
      const pxIdx = rowOff + x;
      const cIdx = pxIdx * 3;
      const cR = srcRgb[cIdx];
      const cG = srcRgb[cIdx + 1];
      const cB = srcRgb[cIdx + 2];
      let r = cR;
      let g = cG;
      let b = cB;

      const xL = x - rad >= startX ? x - rad : startX;
      const xR = x + rad <= maxX ? x + rad : maxX;
      const lIdx = (rowOff + xL) * 3;
      const rIdx = (rowOff + xR) * 3;
      const uIdx = (rowUpOff + x) * 3;
      const dIdx = (rowDnOff + x) * 3;

      const nLR = srcRgb[lIdx], nLG = srcRgb[lIdx + 1], nLB = srcRgb[lIdx + 2];
      const nRR = srcRgb[rIdx], nRG = srcRgb[rIdx + 1], nRB = srcRgb[rIdx + 2];
      const nUR = srcRgb[uIdx], nUG = srcRgb[uIdx + 1], nUB = srcRgb[uIdx + 2];
      const nDR = srcRgb[dIdx], nDG = srcRgb[dIdx + 1], nDB = srcRgb[dIdx + 2];

      if (nrNightMode) {
        if (hasColor) {
          const y0 = 0.299 * cR + 0.587 * cG + 0.114 * cB;
          const cb0 = -0.168736 * cR - 0.331264 * cG + 0.5 * cB;
          const cr0 = 0.5 * cR - 0.418688 * cG - 0.081312 * cB;

          let sumCb = cb0;
          let sumCr = cr0;
          let sumW = 1.0;

          for (let k = 0; k < 8; k++) {
            const dxDir = chromaDirs[k][0];
            const dyDir = chromaDirs[k][1];

            const qx1 = Math.max(startX, Math.min(maxX, x + dxDir * rad));
            const qy1 = Math.max(0, Math.min(maxY, y + dyDir * rad));
            const q1Idx = (qy1 * outW + qx1) * 3;
            const q1r = srcRgb[q1Idx], q1g = srcRgb[q1Idx + 1], q1b = srcRgb[q1Idx + 2];
            const dy1 = 0.299 * q1r + 0.587 * q1g + 0.114 * q1b - y0;
            const w1 = Math.exp(-(dy1 * dy1) * invChromaLumSq);
            sumCb += w1 * (-0.168736 * q1r - 0.331264 * q1g + 0.5 * q1b);
            sumCr += w1 * (0.5 * q1r - 0.418688 * q1g - 0.081312 * q1b);
            sumW += w1;

            const qx2 = Math.max(startX, Math.min(maxX, x + dxDir * rad2));
            const qy2 = Math.max(0, Math.min(maxY, y + dyDir * rad2));
            const q2Idx = (qy2 * outW + qx2) * 3;
            const q2r = srcRgb[q2Idx], q2g = srcRgb[q2Idx + 1], q2b = srcRgb[q2Idx + 2];
            const dy2 = 0.299 * q2r + 0.587 * q2g + 0.114 * q2b - y0;
            const w2 = Math.exp(-(dy2 * dy2) * invChromaLumSq);
            sumCb += w2 * (-0.168736 * q2r - 0.331264 * q2g + 0.5 * q2b);
            sumCr += w2 * (0.5 * q2r - 0.418688 * q2g - 0.081312 * q2b);
            sumW += w2;
          }

          const avgCb = sumCb / sumW;
          const avgCr = sumCr / sumW;
          const nextCb = cb0 + (avgCb - cb0) * blendC;
          const nextCr = cr0 + (avgCr - cr0) * blendC;

          r = clamp01(y0 + 1.402 * nextCr);
          g = clamp01(y0 - 0.344136 * nextCb - 0.714136 * nextCr);
          b = clamp01(y0 + 1.772 * nextCb);
        }

        if (hasLuma && lumBuf) {
          const lumC = lumBuf[pxIdx];
          const protect = computeStarEdgeProtection(
            lumBuf, x, y, outW, outH, startX, rad, detailNorm
          );
          const cL = lumBuf[rowOff + xL];
          const cR = lumBuf[rowOff + xR];
          const cU = lumBuf[rowUpOff + x];
          const cD = lumBuf[rowDnOff + x];

          let sumY = lumC;
          let sumWL = 1.0;

          for (let k = 0; k < 8; k++) {
            const qx = Math.max(startX, Math.min(maxX, x + nlmOffsets[k][0] * rad));
            const qy = Math.max(0, Math.min(maxY, y + nlmOffsets[k][1] * rad));
            const qRow = qy * outW;
            const q0 = lumBuf[qRow + qx];
            const qL = lumBuf[qRow + (qx - rad >= startX ? qx - rad : startX)];
            const qR = lumBuf[qRow + (qx + rad <= maxX ? qx + rad : maxX)];
            const qU = lumBuf[(qy > rad ? qy - rad : 0) * outW + qx];
            const qD = lumBuf[(qy + rad < maxY ? qy + rad : maxY) * outW + qx];

            const d0 = lumC - q0;
            const dL = cL - qL;
            const dR = cR - qR;
            const dU = cU - qU;
            const dD = cD - qD;
            const patchDist2 = 0.2 * (d0 * d0 + dL * dL + dR * dR + dU * dU + dD * dD);
            const wQ = Math.exp(-patchDist2 * invSigmaRSq);
            sumY += wQ * q0;
            sumWL += wQ;
          }

          const yNlm = sumY / sumWL;
          const effectiveBlend = blendL * (1.0 - 0.90 * protect);
          const dY = (yNlm - lumC) * effectiveBlend;
          r = clamp01(r + dY);
          g = clamp01(g + dY);
          b = clamp01(b + dY);
        }
      } else {
        if (hasColor) {
          const y0 = 0.299 * cR + 0.587 * cG + 0.114 * cB;
          const cb0 = -0.168736 * cR - 0.331264 * cG + 0.5 * cB;
          const cr0 = 0.5 * cR - 0.418688 * cG - 0.081312 * cB;

          const cbL = -0.168736 * nLR - 0.331264 * nLG + 0.5 * nLB;
          const crL = 0.5 * nLR - 0.418688 * nLG - 0.081312 * nLB;
          const cbR = -0.168736 * nRR - 0.331264 * nRG + 0.5 * nRB;
          const crR = 0.5 * nRR - 0.418688 * nRG - 0.081312 * nRB;
          const cbU = -0.168736 * nUR - 0.331264 * nUG + 0.5 * nUB;
          const crU = 0.5 * nUR - 0.418688 * nUG - 0.081312 * nUB;
          const cbD = -0.168736 * nDR - 0.331264 * nDG + 0.5 * nDB;
          const crD = 0.5 * nDR - 0.418688 * nDG - 0.081312 * nDB;

          const avgCb = 0.2 * (cb0 + cbL + cbR + cbU + cbD);
          const avgCr = 0.2 * (cr0 + crL + crR + crU + crD);

          const nextCb = cb0 + (avgCb - cb0) * blendC;
          const nextCr = cr0 + (avgCr - cr0) * blendC;

          r = clamp01(y0 + 1.402 * nextCr);
          g = clamp01(y0 - 0.344136 * nextCb - 0.714136 * nextCr);
          b = clamp01(y0 + 1.772 * nextCb);
        }

        if (hasLuma) {
          const lum0 = 0.2126 * cR + 0.7152 * cG + 0.0722 * cB;
          const dL = 0.2126 * nLR + 0.7152 * nLG + 0.0722 * nLB - lum0;
          const dR = 0.2126 * nRR + 0.7152 * nRG + 0.0722 * nRB - lum0;
          const dU = 0.2126 * nUR + 0.7152 * nUG + 0.0722 * nUB - lum0;
          const dD = 0.2126 * nDR + 0.7152 * nDG + 0.0722 * nDB - lum0;

          const wL = Math.exp(-(dL * dL) * invSigmaRSq);
          const wR = Math.exp(-(dR * dR) * invSigmaRSq);
          const wU = Math.exp(-(dU * dU) * invSigmaRSq);
          const wD = Math.exp(-(dD * dD) * invSigmaRSq);
          const invW = 1.0 / (1.0 + wL + wR + wU + wD);

          const biR = (cR + wL * nLR + wR * nRR + wU * nUR + wD * nDR) * invW;
          const biG = (cG + wL * nLG + wR * nRG + wU * nUG + wD * nDG) * invW;
          const biB = (cB + wL * nLB + wR * nRB + wU * nUB + wD * nDB) * invW;

          r = clamp01(r + (biR - cR) * blendL);
          g = clamp01(g + (biG - cG) * blendL);
          b = clamp01(b + (biB - cB) * blendL);
        }
      }

      if (directPack) {
        const d4 = pxIdx << 2;
        const r8 = (r * 255 + 0.5) | 0;
        const g8 = (g * 255 + 0.5) | 0;
        const b8 = (b * 255 + 0.5) | 0;
        if (unclippedDst) {
          unclippedDst[d4] = r8;
          unclippedDst[d4 + 1] = g8;
          unclippedDst[d4 + 2] = b8;
        }
        if (
          checkClip &&
          showHighlightClipping &&
          r >= hiClip && g >= hiClip && b >= hiClip
        ) {
          dstRgba[d4] = 255;
          dstRgba[d4 + 1] = 36;
          dstRgba[d4 + 2] = 36;
        } else if (
          checkClip &&
          showShadowClipping &&
          r <= shClip && g <= shClip && b <= shClip
        ) {
          dstRgba[d4] = 36;
          dstRgba[d4 + 1] = 110;
          dstRgba[d4 + 2] = 255;
        } else {
          dstRgba[d4] = r8;
          dstRgba[d4 + 1] = g8;
          dstRgba[d4 + 2] = b8;
        }
      } else {
        dstRgb![cIdx] = r;
        dstRgb![cIdx + 1] = g;
        dstRgb![cIdx + 2] = b;
      }
    }
  }
}

/**
 * Standalone RGBA helper applying BT.601 Color NR and Bilateral Luminance NR
 * (plus optional Sprint 10 Multi-Scale Night Denoise) directly to an RGBA8 pixel buffer.
 */
export function applyNoiseReductionToRgba(
  srcRgba: Uint8ClampedArray,
  width: number,
  height: number,
  nrLuminance: number,
  nrColor: number,
  nrDetail = 50,
  nrSmoothness = 50,
  nrNightMode = false
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(srcRgba.length);
  const clampedL = Number.isFinite(nrLuminance)
    ? Math.max(0, Math.min(100, nrLuminance))
    : 0;
  const clampedC = Number.isFinite(nrColor)
    ? Math.max(0, Math.min(100, nrColor))
    : 0;
  if ((clampedL <= 1e-4 && clampedC <= 1e-4) || width <= 0 || height <= 0) {
    out.set(srcRgba);
    return out;
  }

  const total = width * height;
  const floatRgb = acquireFloat32Scratch("pipelineDenoise.floatRgb", total * 3);
  const inv255 = 1.0 / 255.0;
  for (let i = 0; i < total; i++) {
    const s4 = i << 2;
    const c3 = i * 3;
    floatRgb[c3] = srcRgba[s4] * inv255;
    floatRgb[c3 + 1] = srcRgba[s4 + 1] * inv255;
    floatRgb[c3 + 2] = srcRgba[s4 + 2] * inv255;
    out[s4 + 3] = srcRgba[s4 + 3];
  }

  runDenoiseStage(
    floatRgb,
    null,
    out,
    null,
    width,
    height,
    0,
    clampedL,
    clampedC,
    false,
    false,
    nrDetail,
    nrSmoothness,
    nrNightMode
  );
  return out;
}
