import type {
  ClippingThresholdMode,
  EditSettings,
  MaskLayer,
} from "../../types/darkknight";
import { applyLut3dInPlace } from "../lut3dEngine";
import { acquireFloat32Scratch } from "../scratchBufferPool";
import type { SplitTonePrecomp } from "./color";
import { runDcpDehazeStage } from "./dehazeDcp";
import { runDenoiseStage } from "./denoise";
import { runGeometryAndLensStage } from "./geometry";
import { acquireSharpRgb } from "./luts";
import { applyMaskOverlayToRgba, runMaskPostPass } from "./masks";
import {
  applyClippingThresholdMaskToRgba,
  packRgbToRgbaOutput,
  runClarityVigSplitStage,
  runHalationStage,
  runSharpnessGrainStage,
} from "./spatial";

export interface FinalizeThresholdContext {
  src: Uint8ClampedArray;
  srcW: number;
  srcH: number;
  dst: Uint8ClampedArray;
  unclippedDst: Uint8ClampedArray | null;
  outW: number;
  outH: number;
  startX: number;
  hasThresholdMask: boolean;
  clippingThresholdMode: ClippingThresholdMode;
  isHorizSplit: boolean;
  splitRow: number;
  hasGeometry: boolean;
  applyCrop: boolean;
  edits: EditSettings;
}

export function finalizeThresholdAndHorizSplit(ctx: FinalizeThresholdContext): void {
  const {
    src, srcW, srcH, dst, unclippedDst, outW, outH, startX,
    hasThresholdMask, clippingThresholdMode, isHorizSplit, splitRow,
    hasGeometry, applyCrop, edits,
  } = ctx;

  if (hasThresholdMask) {
    applyClippingThresholdMaskToRgba(
      dst,
      outW,
      outH,
      startX,
      clippingThresholdMode
    );
  }
  if (isHorizSplit && splitRow > 0) {
    const topBytes = splitRow * outW * 4;
    if (!hasGeometry) {
      dst.set(src.subarray(0, topBytes));
      if (unclippedDst) unclippedDst.set(src.subarray(0, topBytes));
    } else {
      const beforeRgb = acquireFloat32Scratch("hsplit_before", outW * outH * 3);
      runGeometryAndLensStage(
        src, srcW, srcH, beforeRgb, dst, unclippedDst, outW, outH,
        edits, applyCrop, true, -1, true
      );
      for (let i = 0; i < splitRow * outW; i++) {
        const c3 = i * 3, d4 = i << 2;
        const r8 = (beforeRgb[c3] * 255 + 0.5) | 0;
        const g8 = (beforeRgb[c3 + 1] * 255 + 0.5) | 0;
        const b8 = (beforeRgb[c3 + 2] * 255 + 0.5) | 0;
        dst[d4] = r8; dst[d4 + 1] = g8; dst[d4 + 2] = b8; dst[d4 + 3] = 255;
        if (unclippedDst) {
          unclippedDst[d4] = r8; unclippedDst[d4 + 1] = g8; unclippedDst[d4 + 2] = b8; unclippedDst[d4 + 3] = 255;
        }
      }
    }
  }
}

export interface PostColorSpatialFinishContext {
  curRgb: Float32Array;
  totalFloats: number;
  dst: Uint8ClampedArray;
  unclippedDst: Uint8ClampedArray | null;
  outW: number;
  outH: number;
  startX: number;
  hasSplit: boolean;
  splitCol: number;
  applyCrop: boolean;
  edits: EditSettings;
  dcpMinPlane: Float32Array | null;
  hasDcpDehaze: boolean;
  hasTexture: boolean;
  hasClarity: boolean;
  hasVignette: boolean;
  split: SplitTonePrecomp;
  hasLut3d: boolean;
  hasHalation: boolean;
  hasDenoise: boolean;
  hasSharpness: boolean;
  hasGrain: boolean;
  activeMasks: MaskLayer[];
  activeMaskIndex: number;
  showMaskOverlay: boolean;
  runMasks: boolean;
  showShadowClipping: boolean;
  showHighlightClipping: boolean;
  ditherEnabled?: boolean;
  finalizeThreshold: () => void;
}

export function runPostColorSpatialFinish(ctx: PostColorSpatialFinishContext): void {
  const {
    totalFloats, dst, unclippedDst, outW, outH, startX, hasSplit, splitCol,
    applyCrop, edits, dcpMinPlane, hasDcpDehaze, hasTexture, hasClarity,
    hasVignette, split, hasLut3d, hasHalation, hasDenoise, hasSharpness,
    hasGrain, activeMasks, activeMaskIndex, showMaskOverlay, runMasks,
    showShadowClipping, showHighlightClipping, ditherEnabled = false, finalizeThreshold,
  } = ctx;

  let curRgb = ctx.curRgb;
  let altRgb: Float32Array | null = null;
  const getAltRgb = (): Float32Array => {
    if (!altRgb) altRgb = acquireSharpRgb(totalFloats);
    return altRgb;
  };

  // Pass 2a: Spatial Dark Channel Prior (DCP) Atmospheric Dehaze (processVersion >= 2)
  const needPostDcp =
    hasTexture || hasClarity || hasVignette || split.active || hasLut3d ||
    hasHalation || hasDenoise || hasSharpness || hasGrain || runMasks;
  if (hasDcpDehaze) {
    if (!needPostDcp && !ditherEnabled) {
      runDcpDehazeStage(
        curRgb, null, dst, unclippedDst, outW, outH, startX,
        edits.dehaze, showShadowClipping, showHighlightClipping, dcpMinPlane
      );
      finalizeThreshold();
      return;
    }
    const targetRgb = getAltRgb();
    runDcpDehazeStage(
      curRgb, targetRgb, null, null, outW, outH, startX,
      edits.dehaze, false, false, dcpMinPlane
    );
    altRgb = curRgb;
    curRgb = targetRgb;
    if (!needPostDcp) {
      packRgbToRgbaOutput(
        curRgb, dst, unclippedDst, outW, outH,
        startX, showShadowClipping, showHighlightClipping, ditherEnabled
      );
      finalizeThreshold();
      return;
    }
  }

  // Pass 2b: Fused Clarity + Texture + Post-Crop Vignette + Split Toning
  const needPostClarity = hasLut3d || hasHalation || hasDenoise || hasSharpness || hasGrain || runMasks;
  const needsSpatialAlt = hasClarity || hasTexture;
  if (hasTexture || hasClarity || hasVignette || split.active) {
    if (!needPostClarity) {
      runClarityVigSplitStage(
        curRgb, null, dst, unclippedDst, outW, outH, startX, applyCrop, edits,
        hasClarity, hasVignette, split, showShadowClipping, showHighlightClipping, ditherEnabled
      );
      finalizeThreshold();
      return;
    }
    const targetRgb = needsSpatialAlt ? getAltRgb() : curRgb;
    runClarityVigSplitStage(
      curRgb, targetRgb, null, null, outW, outH, startX, applyCrop, edits,
      hasClarity, hasVignette, split, false, false, false
    );
    if (needsSpatialAlt) {
      altRgb = curRgb;
      curRgb = targetRgb;
    }
  }

  // Pass 2c: True 3D LUT (Stage F.22 — right after Color Grading, before Halation/Denoise/Sharpness/Grain/Masks)
  if (hasLut3d) {
    applyLut3dInPlace(curRgb, outW, outH, startX, edits.lut3d);
    if (!(hasHalation || hasDenoise || hasSharpness || hasGrain || runMasks)) {
      packRgbToRgbaOutput(
        curRgb, dst, unclippedDst, outW, outH,
        startX, showShadowClipping, showHighlightClipping, ditherEnabled
      );
      finalizeThreshold();
      return;
    }
  }

  // Pass 2d: Physical 35mm Film Halation (Stage F.23 — right after 3D LUT, before Denoise/Sharpness/Grain)
  if (hasHalation) {
    const needPostHalation = hasDenoise || hasSharpness || hasGrain || runMasks;
    if (!needPostHalation && !ditherEnabled) {
      runHalationStage(
        curRgb, null, dst, unclippedDst, outW, outH, startX,
        edits.halationAmount, edits.halationThreshold, edits.halationSpread,
        showShadowClipping, showHighlightClipping, edits.processVersion
      );
      finalizeThreshold();
      return;
    }
    const targetRgb = getAltRgb();
    runHalationStage(
      curRgb, targetRgb, null, null, outW, outH, startX,
      edits.halationAmount, edits.halationThreshold, edits.halationSpread, false, false,
      edits.processVersion
    );
    altRgb = curRgb;
    curRgb = targetRgb;
    if (!needPostHalation) {
      packRgbToRgbaOutput(
        curRgb, dst, unclippedDst, outW, outH,
        startX, showShadowClipping, showHighlightClipping, ditherEnabled
      );
      finalizeThreshold();
      return;
    }
  }

  // Pass 2.5: Edge-Preserving Luminance NR & YCbCr Color NR (before Sharpness & Grain)
  if (hasDenoise) {
    const needSharpGrainOrMasks = hasSharpness || hasGrain || runMasks;
    if (!needSharpGrainOrMasks && !ditherEnabled) {
      runDenoiseStage(
        curRgb, null, dst, unclippedDst, outW, outH, startX,
        edits.nrLuminance, edits.nrColor,
        showShadowClipping, showHighlightClipping,
        edits.nrDetail, edits.nrSmoothness, edits.nrNightMode
      );
      finalizeThreshold();
      return;
    }
    const targetRgb = getAltRgb();
    runDenoiseStage(
      curRgb, targetRgb, null, null, outW, outH, startX,
      edits.nrLuminance, edits.nrColor,
      false, false,
      edits.nrDetail, edits.nrSmoothness, edits.nrNightMode
    );
    altRgb = curRgb;
    curRgb = targetRgb;
    if (!needSharpGrainOrMasks) {
      packRgbToRgbaOutput(
        curRgb, dst, unclippedDst, outW, outH,
        startX, showShadowClipping, showHighlightClipping, ditherEnabled
      );
      finalizeThreshold();
      return;
    }
  }

  // Pass 2.75 (v0.84.0): Multi-Mask Local Adjustments BEFORE Sharpness & Film Grain!
  // Guarantees lifting mask Exposure +2 EV never amplifies Film Grain and Local Clarity/
  // Texture/Sharpness always sample the post-denoise image.
  let deferredOverlayAlpha: Float32Array | null = null;
  if (runMasks) {
    const invOutW = outW > 1 ? 1.0 / (outW - 1) : 0;
    const invOutH = outH > 1 ? 1.0 / (outH - 1) : 0;
    if (!hasSharpness && !hasGrain) {
      if (hasSplit) {
        for (let y = 0; y < outH; y++) {
          const rowOff = y * outW;
          for (let x = 0; x < splitCol; x++) {
            const pxIdx = rowOff + x, c3 = pxIdx * 3, d4 = pxIdx << 2;
            const r8 = (curRgb[c3] * 255 + 0.5) | 0, g8 = (curRgb[c3 + 1] * 255 + 0.5) | 0, b8 = (curRgb[c3 + 2] * 255 + 0.5) | 0;
            dst[d4] = r8; dst[d4 + 1] = g8; dst[d4 + 2] = b8;
            if (unclippedDst) { unclippedDst[d4] = r8; unclippedDst[d4 + 1] = g8; unclippedDst[d4 + 2] = b8; }
          }
        }
      }
      runMaskPostPass(curRgb, {
        outW, outH, invOutW, invOutH,
        startX, applyCrop, edits, activeMasks, activeMaskIndex, showMaskOverlay,
        checkClipping: showShadowClipping || showHighlightClipping,
        showShadowClipping, showHighlightClipping, dst, unclippedDst, ditherEnabled,
      });
      finalizeThreshold();
      return;
    }

    const targetRgb = getAltRgb();
    deferredOverlayAlpha =
      showMaskOverlay && activeMaskIndex >= 0
        ? acquireFloat32Scratch("mask_overlay_alpha", outW * outH)
        : null;
    runMaskPostPass(curRgb, {
      outW, outH, invOutW, invOutH,
      startX, applyCrop, edits, activeMasks, activeMaskIndex, showMaskOverlay,
      checkClipping: false,
      showShadowClipping: false,
      showHighlightClipping: false,
      dst,
      unclippedDst: null,
      dstRgb: targetRgb,
      overlayAlphaOut: deferredOverlayAlpha,
    });
    altRgb = curRgb;
    curRgb = targetRgb;
  }

  // Pass 3: Fused Sharpness + Deterministic Film Grain (runs AFTER Local Masks!)
  if (hasSharpness || hasGrain) {
    runSharpnessGrainStage(
      curRgb, null, dst, unclippedDst, outW, outH, startX,
      edits.sharpness, hasSharpness, edits.grainAmount, edits.grainSize ?? 0, hasGrain,
      showShadowClipping, showHighlightClipping, ditherEnabled,
      edits.processVersion, edits.nrLuminance
    );
    if (deferredOverlayAlpha) {
      applyMaskOverlayToRgba(
        dst, deferredOverlayAlpha, outW, outH, startX, showShadowClipping, showHighlightClipping
      );
    }
    finalizeThreshold();
  }
}
