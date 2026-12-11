import { ClippingThresholdMode, EditSettings } from "../../types/darkknight";
import { SplitTonePrecomp } from "./color";
import { applyTpdfDitherChannel, computeTpdfDitherOffset } from "./colorScience";
import { clamp01, smoothstep } from "./luts";
import {
  getClarityRadius,
  getClarityRadiusV2,
  getGrainCellSize,
  getSharpnessRadius,
  getSharpnessRadiusV2,
  getTextureRadii,
  getTextureRadiiV2,
  sampleBilateral13Into,
  sampleBilateral9Into,
  sampleGaussian9Luma,
  sampleUvBilinearGrain,
} from "./spatialFilters";

export {
  applyHalationToRgb,
  evalHalationExcess,
  getHalationRadius,
  getHalationRadiusV2,
  runHalationStage,
} from "./halation";

export {
  applyClarityToRgb,
  applyGrainToRgb,
  applyTextureToRgb,
  applyUnsharpMaskBuffer,
  applyUnsharpMaskChannel,
  applyUnsharpMaskRgb,
  applyVignetteToRgb,
  computeStarEdgeProtection,
  deterministicGrainNoise,
  getClarityRadius,
  getClarityRadiusV2,
  getGrainCellSize,
  getGrainGridFreq,
  getSharpnessRadius,
  getSharpnessRadiusV2,
  getTextureRadii,
  getTextureRadiiV2,
  sampleUvBilinearGrain,
} from "./spatialFilters";

// ============================================================================
// High-Speed Fused Spatial Passes (Clarity+Vig+Split / Sharpness+Grain+Pack)
// ============================================================================

export function runClarityVigSplitStage(
  srcRgb: Float32Array,
  dstRgb: Float32Array | null,
  dstRgba: Uint8ClampedArray | null,
  unclippedDst: Uint8ClampedArray | null,
  outW: number,
  outH: number,
  startX: number,
  applyCrop: boolean,
  edits: EditSettings,
  hasClarity: boolean,
  hasVignette: boolean,
  split: SplitTonePrecomp,
  showShadowClipping: boolean,
  showHighlightClipping: boolean,
  ditherEnabled = false
): void {
  const isV2 = edits.processVersion >= 2;
  const clGainBase = (edits.clarity / 100.0) * 0.85 * 4.0;
  const rad = getClarityRadius(outW, outH);
  const clarityRadV2 = getClarityRadiusV2(outW, outH);
  const hasTexture = Math.abs(edits.texture) > 1e-4;
  const [texR1, texR2] = getTextureRadii(outW, outH);
  const [texR1V2, texR2V2] = getTextureRadiiV2(outW, outH);
  const texGain = (edits.texture / 100.0) * (isV2 ? 1.60 : 1.45);
  const tmpBlur1 = isV2 && (hasClarity || hasTexture) ? new Float32Array(3) : null;
  const tmpBlur2 = isV2 && hasTexture ? new Float32Array(3) : null;
  const tmpTap = isV2 && (hasClarity || hasTexture) ? new Float32Array(3) : null;
  const maxX = outW - 1, maxY = outH - 1;
  const invOutW = outW > 1 ? 1.0 / (outW - 1) : 0;
  const invOutH = outH > 1 ? 1.0 / (outH - 1) : 0;
  const vig = edits.vignette * 0.01;
  const vigIsNeg = vig < 0;
  const vigStrength = vigIsNeg ? vig * 0.85 : vig * 0.65;
  const invVigRange = 1.0 / (1.42 - 0.45);
  const cropX = edits.cropX, cropY = edits.cropY;
  const invCropW = 1.0 / Math.max(edits.cropW, 1e-4);
  const invCropH = 1.0 / Math.max(edits.cropH, 1e-4);
  const directPack = dstRgba !== null;
  const checkClip = showShadowClipping || showHighlightClipping;
  const hiClip = 254.0 / 255.0 - 1e-6, shClip = 1.0 / 255.0 + 1e-6;

  for (let y = 0; y < outH; y++) {
    const vOut = outH > 1 ? y * invOutH : 0.5;
    const vigV = applyCrop ? vOut : clamp01((vOut - cropY) * invCropH);
    const vigDy = (vigV - 0.5) * 2.0;
    const vigDySq = vigDy * vigDy;
    const rowOff = y * outW;
    const rowUpOff = (y > rad ? y - rad : 0) * outW;
    const rowDnOff = (y + rad < maxY ? y + rad : maxY) * outW;
    const rowUpT1 = (y > texR1 ? y - texR1 : 0) * outW;
    const rowDnT1 = (y + texR1 < maxY ? y + texR1 : maxY) * outW;
    const rowUpT2 = (y > texR2 ? y - texR2 : 0) * outW;
    const rowDnT2 = (y + texR2 < maxY ? y + texR2 : maxY) * outW;

    for (let x = 0; x < startX; x++) {
      const pxIdx = rowOff + x;
      const cIdx = pxIdx * 3;
      if (directPack) {
        const d4 = pxIdx << 2;
        const r8 = (srcRgb[cIdx] * 255 + 0.5) | 0;
        const g8 = (srcRgb[cIdx + 1] * 255 + 0.5) | 0;
        const b8 = (srcRgb[cIdx + 2] * 255 + 0.5) | 0;
        dstRgba[d4] = r8; dstRgba[d4 + 1] = g8; dstRgba[d4 + 2] = b8;
        if (unclippedDst) { unclippedDst[d4] = r8; unclippedDst[d4 + 1] = g8; unclippedDst[d4 + 2] = b8; }
      } else if (dstRgb && dstRgb !== srcRgb) {
        dstRgb[cIdx] = srcRgb[cIdx]; dstRgb[cIdx + 1] = srcRgb[cIdx + 1]; dstRgb[cIdx + 2] = srcRgb[cIdx + 2];
      }
    }

    for (let x = startX; x < outW; x++) {
      const pxIdx = rowOff + x;
      const cIdx = pxIdx * 3;
      let r = srcRgb[cIdx], g = srcRgb[cIdx + 1], b = srcRgb[cIdx + 2];

      if (hasClarity) {
        if (isV2 && tmpBlur1 && tmpTap) {
          sampleBilateral13Into(srcRgb, outW, outH, startX, x, y, clarityRadV2, 0.175, tmpBlur1, tmpTap);
          const dR = r - tmpBlur1[0];
          const dG = g - tmpBlur1[1];
          const dB = b - tmpBlur1[2];
          const detailL = 0.2126 * dR + 0.7152 * dG + 0.0722 * dB;
          const noiseGate = edits.clarity > 0 ? smoothstep(0.012, 0.04, Math.abs(detailL)) : 1.0;
          const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
          const gain = clGainBase * lum * (1.0 - lum) * noiseGate;
          r += dR * gain; g += dG * gain; b += dB * gain;
        } else {
          const lIdx = (rowOff + (x > rad ? x - rad : 0)) * 3;
          const rIdx = (rowOff + (x + rad < maxX ? x + rad : maxX)) * 3;
          const uIdx = (rowUpOff + x) * 3;
          const dIdx = (rowDnOff + x) * 3;
          const blurR = 0.25 * (srcRgb[lIdx] + srcRgb[rIdx] + srcRgb[uIdx] + srcRgb[dIdx]);
          const blurG = 0.25 * (srcRgb[lIdx + 1] + srcRgb[rIdx + 1] + srcRgb[uIdx + 1] + srcRgb[dIdx + 1]);
          const blurB = 0.25 * (srcRgb[lIdx + 2] + srcRgb[rIdx + 2] + srcRgb[uIdx + 2] + srcRgb[dIdx + 2]);
          const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
          const gain = clGainBase * lum * (1.0 - lum);
          r += (r - blurR) * gain; g += (g - blurG) * gain; b += (b - blurB) * gain;
        }
        if (r > 1) r = 1; else if (r < 0) r = 0;
        if (g > 1) g = 1; else if (g < 0) g = 0;
        if (b > 1) b = 1; else if (b < 0) b = 0;
      }

      if (hasTexture) {
        if (isV2 && tmpBlur1 && tmpBlur2 && tmpTap) {
          sampleBilateral9Into(srcRgb, outW, outH, startX, x, y, texR1V2, 0.12, tmpBlur1, tmpTap);
          sampleBilateral13Into(srcRgb, outW, outH, startX, x, y, texR2V2, 0.12, tmpBlur2, tmpTap);
          const bpR = tmpBlur1[0] - tmpBlur2[0];
          const bpG = tmpBlur1[1] - tmpBlur2[1];
          const bpB = tmpBlur1[2] - tmpBlur2[2];
          const dL = Math.abs(0.2126 * bpR + 0.7152 * bpG + 0.0722 * bpB);
          const texNoiseGate = edits.texture > 0 ? smoothstep(0.008, 0.022, dL) : 1.0;
          const tScale = texGain * Math.exp(-((dL / 0.22) * (dL / 0.22))) * texNoiseGate;
          r += (bpR < -0.18 ? -0.18 : bpR > 0.18 ? 0.18 : bpR) * tScale;
          g += (bpG < -0.18 ? -0.18 : bpG > 0.18 ? 0.18 : bpG) * tScale;
          b += (bpB < -0.18 ? -0.18 : bpB > 0.18 ? 0.18 : bpB) * tScale;
        } else {
          const c0r = srcRgb[cIdx], c0g = srcRgb[cIdx + 1], c0b = srcRgb[cIdx + 2];
          const l1 = (rowOff + (x - texR1 >= startX ? x - texR1 : startX)) * 3;
          const r1 = (rowOff + (x + texR1 < maxX ? x + texR1 : maxX)) * 3;
          const u1 = (rowUpT1 + x) * 3, d1 = (rowDnT1 + x) * 3;
          const b1r = (2.0 * c0r + srcRgb[l1] + srcRgb[r1] + srcRgb[u1] + srcRgb[d1]) / 6.0;
          const b1g = (2.0 * c0g + srcRgb[l1 + 1] + srcRgb[r1 + 1] + srcRgb[u1 + 1] + srcRgb[d1 + 1]) / 6.0;
          const b1b = (2.0 * c0b + srcRgb[l1 + 2] + srcRgb[r1 + 2] + srcRgb[u1 + 2] + srcRgb[d1 + 2]) / 6.0;
          const l2 = (rowOff + (x - texR2 >= startX ? x - texR2 : startX)) * 3;
          const r2 = (rowOff + (x + texR2 < maxX ? x + texR2 : maxX)) * 3;
          const u2 = (rowUpT2 + x) * 3, d2 = (rowDnT2 + x) * 3;
          const b2r = (2.0 * c0r + srcRgb[l2] + srcRgb[r2] + srcRgb[u2] + srcRgb[d2]) / 6.0;
          const b2g = (2.0 * c0g + srcRgb[l2 + 1] + srcRgb[r2 + 1] + srcRgb[u2 + 1] + srcRgb[d2 + 1]) / 6.0;
          const b2b = (2.0 * c0b + srcRgb[l2 + 2] + srcRgb[r2 + 2] + srcRgb[u2 + 2] + srcRgb[d2 + 2]) / 6.0;
          const dL = Math.abs(0.2126 * (b1r - b2r) + 0.7152 * (b1g - b2g) + 0.0722 * (b1b - b2b));
          const tScale = texGain * Math.exp(-((dL / 0.22) * (dL / 0.22)));
          const bpR = b1r - b2r, bpG = b1g - b2g, bpB = b1b - b2b;
          r += (bpR < -0.18 ? -0.18 : bpR > 0.18 ? 0.18 : bpR) * tScale;
          g += (bpG < -0.18 ? -0.18 : bpG > 0.18 ? 0.18 : bpG) * tScale;
          b += (bpB < -0.18 ? -0.18 : bpB > 0.18 ? 0.18 : bpB) * tScale;
        }
        if (r > 1) r = 1; else if (r < 0) r = 0;
        if (g > 1) g = 1; else if (g < 0) g = 0;
        if (b > 1) b = 1; else if (b < 0) b = 0;
      }

      if (hasVignette) {
        const uOut = outW > 1 ? x * invOutW : 0.5;
        const vigU = applyCrop ? uOut : clamp01((uOut - cropX) * invCropW);
        const vigDx = (vigU - 0.5) * 2.0;
        const distSq = vigDx * vigDx + vigDySq;
        if (distSq > 0.2025) {
          let vt = (Math.sqrt(distSq) - 0.45) * invVigRange;
          if (vt > 1) vt = 1;
          const vigMask = vt * vt * (3.0 - 2.0 * vt);
          if (vigIsNeg) {
            const mult = 1.0 + vigStrength * vigMask;
            r *= mult; g *= mult; b *= mult;
            if (r < 0) r = 0; if (g < 0) g = 0; if (b < 0) b = 0;
          } else {
            const amt = vigStrength * vigMask;
            r += (1.0 - r) * amt; g += (1.0 - g) * amt; b += (1.0 - b) * amt;
            if (r > 1) r = 1; if (g > 1) g = 1; if (b > 1) b = 1;
          }
        }
      }

      if (split.active) {
        const lumS = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        let st = (lumS - split.lo) * split.invRange;
        if (st < 0) st = 0; else if (st > 1) st = 1;
        const hiW = st * st * (3.0 - 2.0 * st);
        const shW = 1.0 - hiW;
        let midW = 4.0 * shW * hiW;
        if (midW > 1) midW = 1; else if (midW < 0) midW = 0;
        if (split.hasShadow) {
          const sMix = split.sSat45 * shW;
          r += (r * split.stMulR - r) * sMix; g += (g * split.stMulG - g) * sMix; b += (b * split.stMulB - b) * sMix;
        }
        if (split.hasHighlight) {
          const hMix = split.hSat45 * hiW;
          if (split.isV2) {
            const amt = hMix * 0.45;
            r *= 1.0 + (split.htNormR - 1.0) * amt;
            g *= 1.0 + (split.htNormG - 1.0) * amt;
            b *= 1.0 + (split.htNormB - 1.0) * amt;
          } else {
            r += (split.htR - r) * 0.45 * hMix; g += (split.htG - g) * 0.45 * hMix; b += (split.htB - b) * 0.45 * hMix;
          }
        }
        if (split.hasMidtone) {
          const mMix = split.mSat45 * midW;
          r += (split.mtR - r) * 0.4 * mMix; g += (split.mtG - g) * 0.4 * mMix; b += (split.mtB - b) * 0.4 * mMix;
        }
        if (split.hasLum) {
          if (split.isV2) {
            const lumGain = Math.pow(2.0, split.sLumNorm * shW + split.mLumNorm * midW + split.hLumNorm * hiW);
            r *= lumGain; g *= lumGain; b *= lumGain;
          } else {
            const lumDelta = split.sLum22 * shW + split.mLum22 * midW + split.hLum22 * hiW;
            r += lumDelta; g += lumDelta; b += lumDelta;
          }
        }
        if (r > 1) r = 1; else if (r < 0) r = 0;
        if (g > 1) g = 1; else if (g < 0) g = 0;
        if (b > 1) b = 1; else if (b < 0) b = 0;
      }

      if (directPack) {
        const preR = r, preG = g, preB = b;
        if (ditherEnabled) {
          const tpdf = computeTpdfDitherOffset(x, y);
          r = applyTpdfDitherChannel(preR, tpdf);
          g = applyTpdfDitherChannel(preG, tpdf);
          b = applyTpdfDitherChannel(preB, tpdf);
        }
        const d4 = pxIdx << 2;
        const r8 = (r * 255 + 0.5) | 0, g8 = (g * 255 + 0.5) | 0, b8 = (b * 255 + 0.5) | 0;
        if (unclippedDst) {
          if (ditherEnabled) {
            unclippedDst[d4] = (preR * 255 + 0.5) | 0;
            unclippedDst[d4 + 1] = (preG * 255 + 0.5) | 0;
            unclippedDst[d4 + 2] = (preB * 255 + 0.5) | 0;
          } else {
            unclippedDst[d4] = r8; unclippedDst[d4 + 1] = g8; unclippedDst[d4 + 2] = b8;
          }
        }
        if (checkClip && showHighlightClipping && preR >= hiClip && preG >= hiClip && preB >= hiClip) {
          dstRgba[d4] = 255; dstRgba[d4 + 1] = 36; dstRgba[d4 + 2] = 36;
        } else if (checkClip && showShadowClipping && preR <= shClip && preG <= shClip && preB <= shClip) {
          dstRgba[d4] = 36; dstRgba[d4 + 1] = 110; dstRgba[d4 + 2] = 255;
        } else {
          dstRgba[d4] = r8; dstRgba[d4 + 1] = g8; dstRgba[d4 + 2] = b8;
        }
      } else {
        dstRgb![cIdx] = r; dstRgb![cIdx + 1] = g; dstRgb![cIdx + 2] = b;
      }
    }
  }
}

export function runSharpnessGrainStage(
  srcRgb: Float32Array,
  dstRgb: Float32Array | null,
  dstRgba: Uint8ClampedArray | null,
  unclippedDst: Uint8ClampedArray | null,
  outW: number,
  outH: number,
  startX: number,
  sharpness: number,
  hasSharpness: boolean,
  grainAmount: number,
  grainSize: number,
  hasGrain: boolean,
  showShadowClipping: boolean,
  showHighlightClipping: boolean,
  ditherEnabled = false,
  processVersion = 2,
  nrLuminance = 0
): void {
  const isV2 = processVersion >= 2;
  const sharpAmt = Math.max(0, Math.min(1, sharpness / 100.0));
  const sharpGain = sharpAmt * 1.2;
  const rad = getSharpnessRadius(outW, outH);
  const sharpRadV2 = getSharpnessRadiusV2(outW, outH);
  const maxX = outW - 1, maxY = outH - 1;
  const invOutW = outW > 0 ? 1.0 / outW : 1.0;
  const invOutH = outH > 0 ? 1.0 / outH : 1.0;
  const grainCell = getGrainCellSize(outW, outH, grainSize);
  const invGrainCell = grainCell > 1.0001 ? 1.0 / grainCell : 1.0;
  const useCellGrain = grainCell > 1.0001;
  const grainFactor = (grainAmount / 100.0) * 0.14;
  const directPack = dstRgba !== null;
  const checkClip = showShadowClipping || showHighlightClipping;
  const hiClip = 254.0 / 255.0 - 1e-6, shClip = 1.0 / 255.0 + 1e-6;
  const tmpTap = isV2 && hasSharpness ? new Float32Array(3) : null;
  const nrFloor = nrLuminance > 0.001 ? (nrLuminance / 100.0) * 0.065 : 0.0;

  for (let y = 0; y < outH; y++) {
    const rowOff = y * outW;
    const rowUpOff = (y > rad ? y - rad : 0) * outW;
    const rowDnOff = (y + rad < maxY ? y + rad : maxY) * outW;
    const gyCoord = (useCellGrain ? Math.floor(y * invGrainCell) : y) >>> 0;
    const gyHash = Math.imul(gyCoord, 668265263) >>> 0;

    for (let x = 0; x < startX; x++) {
      const pxIdx = rowOff + x;
      const cIdx = pxIdx * 3;
      if (directPack) {
        const d4 = pxIdx << 2;
        const r8 = (srcRgb[cIdx] * 255 + 0.5) | 0;
        const g8 = (srcRgb[cIdx + 1] * 255 + 0.5) | 0;
        const b8 = (srcRgb[cIdx + 2] * 255 + 0.5) | 0;
        dstRgba[d4] = r8; dstRgba[d4 + 1] = g8; dstRgba[d4 + 2] = b8;
        if (unclippedDst) { unclippedDst[d4] = r8; unclippedDst[d4 + 1] = g8; unclippedDst[d4 + 2] = b8; }
      } else if (dstRgb && dstRgb !== srcRgb) {
        dstRgb[cIdx] = srcRgb[cIdx]; dstRgb[cIdx + 1] = srcRgb[cIdx + 1]; dstRgb[cIdx + 2] = srcRgb[cIdx + 2];
      }
    }

    for (let x = startX; x < outW; x++) {
      const pxIdx = rowOff + x;
      const cIdx = pxIdx * 3;
      let r = srcRgb[cIdx], g = srcRgb[cIdx + 1], b = srcRgb[cIdx + 2];

      if (hasSharpness) {
        if (isV2 && tmpTap) {
          const lumC = 0.2126 * r + 0.7152 * g + 0.0722 * b;
          const lumBlur = sampleGaussian9Luma(srcRgb, outW, outH, startX, x, y, sharpRadV2, tmpTap);
          const lumaDiff = lumC - lumBlur;
          const absDiff = Math.abs(lumaDiff);
          let edgeMask = smoothstep(0.024, 0.068, absDiff);
          if (nrFloor > 0.0) {
            edgeMask *= smoothstep(nrFloor * 0.6, nrFloor * 2.2, absDiff);
          }
          const rawDelta = lumaDiff * sharpGain * edgeMask;
          const negLimit = 0.065 * sharpAmt * (0.55 + 0.45 * smoothstep(0.05, 0.25, lumC));
          const posLimit = 0.085 * sharpAmt * (1.0 - 0.45 * smoothstep(0.75, 0.96, lumC));
          const clampedDelta =
            rawDelta < -negLimit ? -negLimit : rawDelta > posLimit ? posLimit : rawDelta;
          const maxC = r > g ? (r > b ? r : b) : g > b ? g : b;
          const minC = r < g ? (r < b ? r : b) : g < b ? g : b;
          const safeDelta =
            clampedDelta >= 0.0
              ? Math.min(clampedDelta, Math.max(0.0, 1.0 - maxC) * 0.85 + clampedDelta * 0.15)
              : Math.max(clampedDelta, -minC * 0.85 + clampedDelta * 0.15);
          r += safeDelta; g += safeDelta; b += safeDelta;
        } else {
          const lIdx = (rowOff + (x > rad ? x - rad : 0)) * 3;
          const rIdx = (rowOff + (x + rad < maxX ? x + rad : maxX)) * 3;
          const uIdx = (rowUpOff + x) * 3;
          const dIdx = (rowDnOff + x) * 3;
          const blurR = 0.25 * (srcRgb[lIdx] + srcRgb[rIdx] + srcRgb[uIdx] + srcRgb[dIdx]);
          const blurG = 0.25 * (srcRgb[lIdx + 1] + srcRgb[rIdx + 1] + srcRgb[uIdx + 1] + srcRgb[dIdx + 1]);
          const blurB = 0.25 * (srcRgb[lIdx + 2] + srcRgb[rIdx + 2] + srcRgb[uIdx + 2] + srcRgb[dIdx + 2]);
          r += (r - blurR) * sharpGain; g += (g - blurG) * sharpGain; b += (b - blurB) * sharpGain;
        }
        if (r > 1) r = 1; else if (r < 0) r = 0;
        if (g > 1) g = 1; else if (g < 0) g = 0;
        if (b > 1) b = 1; else if (b < 0) b = 0;
      }

      if (hasGrain) {
        let nG: number;
        if (isV2) {
          nG = sampleUvBilinearGrain((x + 0.5) * invOutW, (y + 0.5) * invOutH, outW, outH, grainSize);
        } else {
          const gx = (useCellGrain ? Math.floor(x * invGrainCell) : x) >>> 0;
          let hG = (Math.imul(gx, 374761393) + gyHash) >>> 0;
          hG = Math.imul(hG ^ (hG >>> 13), 1274126177) >>> 0;
          hG = (hG ^ (hG >>> 16)) >>> 0;
          nG = ((hG & 0x00ffffff) / 16777216.0) * 2.0 - 1.0;
        }
        const lumG = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        const dG = nG * grainFactor * (0.35 + 2.6 * lumG * (1.0 - lumG));
        r += dG; g += dG; b += dG;
        if (r > 1) r = 1; else if (r < 0) r = 0;
        if (g > 1) g = 1; else if (g < 0) g = 0;
        if (b > 1) b = 1; else if (b < 0) b = 0;
      }

      if (directPack) {
        const preR = r, preG = g, preB = b;
        if (ditherEnabled) {
          const tpdf = computeTpdfDitherOffset(x, y);
          r = applyTpdfDitherChannel(preR, tpdf);
          g = applyTpdfDitherChannel(preG, tpdf);
          b = applyTpdfDitherChannel(preB, tpdf);
        }
        const d4 = pxIdx << 2;
        const r8 = (r * 255 + 0.5) | 0, g8 = (g * 255 + 0.5) | 0, b8 = (b * 255 + 0.5) | 0;
        if (unclippedDst) {
          if (ditherEnabled) {
            unclippedDst[d4] = (preR * 255 + 0.5) | 0;
            unclippedDst[d4 + 1] = (preG * 255 + 0.5) | 0;
            unclippedDst[d4 + 2] = (preB * 255 + 0.5) | 0;
          } else {
            unclippedDst[d4] = r8; unclippedDst[d4 + 1] = g8; unclippedDst[d4 + 2] = b8;
          }
        }
        if (checkClip && showHighlightClipping && preR >= hiClip && preG >= hiClip && preB >= hiClip) {
          dstRgba[d4] = 255; dstRgba[d4 + 1] = 36; dstRgba[d4 + 2] = 36;
        } else if (checkClip && showShadowClipping && preR <= shClip && preG <= shClip && preB <= shClip) {
          dstRgba[d4] = 36; dstRgba[d4 + 1] = 110; dstRgba[d4 + 2] = 255;
        } else {
          dstRgba[d4] = r8; dstRgba[d4 + 1] = g8; dstRgba[d4 + 2] = b8;
        }
      } else {
        dstRgb![cIdx] = r; dstRgb![cIdx + 1] = g; dstRgb![cIdx + 2] = b;
      }
    }
  }
}

export function packRgbToRgbaOutput(
  rgbBuf: Float32Array,
  dst: Uint8ClampedArray,
  unclippedDst: Uint8ClampedArray | null,
  outW: number,
  outH: number,
  startX = 0,
  showShadowClipping = false,
  showHighlightClipping = false,
  ditherEnabled = false
): void {
  const checkClip = showShadowClipping || showHighlightClipping;
  const hiClip = 254.0 / 255.0 - 1e-6, shClip = 1.0 / 255.0 + 1e-6;
  if (!checkClip && !ditherEnabled) {
    const total = outW * outH;
    for (let i = 0; i < total; i++) {
      const c3 = i * 3, d4 = i << 2;
      const r8 = (rgbBuf[c3] * 255 + 0.5) | 0;
      const g8 = (rgbBuf[c3 + 1] * 255 + 0.5) | 0;
      const b8 = (rgbBuf[c3 + 2] * 255 + 0.5) | 0;
      dst[d4] = r8; dst[d4 + 1] = g8; dst[d4 + 2] = b8;
      if (unclippedDst) { unclippedDst[d4] = r8; unclippedDst[d4 + 1] = g8; unclippedDst[d4 + 2] = b8; }
    }
    return;
  }
  for (let y = 0; y < outH; y++) {
    const rowOff = y * outW;
    for (let x = 0; x < outW; x++) {
      const pxIdx = rowOff + x, c3 = pxIdx * 3, d4 = pxIdx << 2;
      const preR = rgbBuf[c3], preG = rgbBuf[c3 + 1], preB = rgbBuf[c3 + 2];
      let r = preR, g = preG, b = preB;
      const applyDither = ditherEnabled && x >= startX;
      if (applyDither) {
        const tpdf = computeTpdfDitherOffset(x, y);
        r = applyTpdfDitherChannel(preR, tpdf);
        g = applyTpdfDitherChannel(preG, tpdf);
        b = applyTpdfDitherChannel(preB, tpdf);
      }
      const r8 = (r * 255 + 0.5) | 0, g8 = (g * 255 + 0.5) | 0, b8 = (b * 255 + 0.5) | 0;
      if (unclippedDst) {
        if (applyDither) {
          unclippedDst[d4] = (preR * 255 + 0.5) | 0;
          unclippedDst[d4 + 1] = (preG * 255 + 0.5) | 0;
          unclippedDst[d4 + 2] = (preB * 255 + 0.5) | 0;
        } else {
          unclippedDst[d4] = r8; unclippedDst[d4 + 1] = g8; unclippedDst[d4 + 2] = b8;
        }
      }
      if (checkClip && x >= startX && showHighlightClipping && preR >= hiClip && preG >= hiClip && preB >= hiClip) {
        dst[d4] = 255; dst[d4 + 1] = 36; dst[d4 + 2] = 36;
      } else if (checkClip && x >= startX && showShadowClipping && preR <= shClip && preG <= shClip && preB <= shClip) {
        dst[d4] = 36; dst[d4 + 1] = 110; dst[d4 + 2] = 255;
      } else {
        dst[d4] = r8; dst[d4 + 1] = g8; dst[d4 + 2] = b8;
      }
    }
  }
}

/**
 * Sprint 10 Section 4.1 — Display-Only Alt-Drag Clipping Threshold Mask.
 * Applies darkroom-style pure-black highlight threshold mask (`"highlights"`)
 * or pure-white shadow threshold mask (`"shadows"`) in-place onto `dst`
 * (never touching `unclippedDst` or exports).
 */
export function applyClippingThresholdMaskToRgba(
  dst: Uint8ClampedArray,
  outW: number,
  outH: number,
  startX: number,
  mode: ClippingThresholdMode
): void {
  if (mode === "off" || outW <= 0 || outH <= 0) return;
  const x0 = Math.max(0, Math.min(outW, startX));
  if (mode === "highlights") {
    for (let y = 0; y < outH; y++) {
      const rowOff = y * outW;
      for (let x = x0; x < outW; x++) {
        const d4 = (rowOff + x) << 2;
        dst[d4] = dst[d4] >= 254 ? 255 : 0;
        dst[d4 + 1] = dst[d4 + 1] >= 254 ? 255 : 0;
        dst[d4 + 2] = dst[d4 + 2] >= 254 ? 255 : 0;
      }
    }
  } else {
    for (let y = 0; y < outH; y++) {
      const rowOff = y * outW;
      for (let x = x0; x < outW; x++) {
        const d4 = (rowOff + x) << 2;
        dst[d4] = dst[d4] <= 1 ? 0 : 255;
        dst[d4 + 1] = dst[d4 + 1] <= 1 ? 0 : 255;
        dst[d4 + 2] = dst[d4 + 2] <= 1 ? 0 : 255;
      }
    }
  }
}
