import {
  EditSettings,
  MAX_MASK_LAYERS,
  hasCalibrationEdits,
  hasHslEdits,
  hasLut3dEdits,
  hasPointCurveEdits,
  normalizeEditSettings,
} from "../../types/darkknight";
import {
  applyBasicStagesToRgb,
  precomputeBasicParams,
  runDirectBasicCurveDehazePass,
} from "./basic";
import {
  applyBwMixToRgb,
  applyCameraProfileToRgb,
  applyDehazeToRgb,
  applyHslToRgb,
  applySplitToningToRgb,
  applyToneCurveChannel,
  precomputeSplitToneParams,
  runFusedColorToFloat,
} from "./color";
import {
  applyLensDefringeToRgb,
  applyLensVignetteToRgb,
  runGeometryAndLensStage,
} from "./geometry";
import {
  CURVE_LUT,
  acquireSharpRgb,
  acquireWorkRgb,
  buildToneCurveLut,
  clamp01,
} from "./luts";
import {
  applyLocalMaskAdjustmentsPixel,
  evaluateMaskAlphaPixel,
  runMaskPostPass,
} from "./masks";
import {
  applyCameraCalibrationToRgb,
  buildPointCurveLutFloat,
  computeCalibrationMatrixRowMajor,
  evaluateMonotonicSpline,
  runSpotRemovalStage,
} from "./mastery";
import {
  applyClippingThresholdMaskToRgba,
  applyGrainToRgb,
  applyHalationToRgb,
  applyVignetteToRgb,
  packRgbToRgbaOutput,
  runClarityVigSplitStage,
  runHalationStage,
  runSharpnessGrainStage,
} from "./spatial";
import { acquireFloat32Scratch } from "../scratchBufferPool";
import { applyLut3dInPlace, applyLut3dToRgb } from "../lut3dEngine";
import { applyDcpDehazePixel, runDcpDehazeStage } from "./dehazeDcp";
import { runDenoiseStage } from "./denoise";
import { FullPipelineOptions, HistogramData } from "./types";

export * from "./types";
export * from "./luts";
export * from "./geometry";
export * from "./basic";
export * from "./color";
export * from "./spatial";
export * from "./dehazeDcp";
export * from "./denoise";
export * from "./masks";
export * from "./mastery";
export * from "./presetAmount";

// ============================================================================
// Single-Pixel Reference Pipeline (Stages A.2 -> B -> C -> D -> E.1 -> F..F.5)
// ============================================================================

export function applyEditSettingsToRgb(
  inR: number,
  inG: number,
  inB: number,
  rawEdits: EditSettings,
  postCropUv?: [number, number],
  pixelCoords?: [number, number]
): [number, number, number] {
  const edits = normalizeEditSettings(rawEdits);
  let r = clamp01(inR), g = clamp01(inG), b = clamp01(inB);

  if (postCropUv && Math.abs(edits.lensVignette) > 1e-4) {
    [r, g, b] = applyLensVignetteToRgb(r, g, b, postCropUv[0], postCropUv[1], edits.lensVignette);
  }
  if (edits.lensDefringe > 1e-4 && edits.processVersion <= 1) {
    [r, g, b] = applyLensDefringeToRgb(r, g, b, edits.lensDefringe);
  }

  if (edits.cameraProfile !== "standard") {
    [r, g, b] = applyCameraProfileToRgb(r, g, b, edits.cameraProfile);
  }

  [r, g, b] = applyBasicStagesToRgb(r, g, b, edits);

  if (hasCalibrationEdits(edits)) {
    [r, g, b] = applyCameraCalibrationToRgb(r, g, b, edits);
  }

  if (
    edits.curveShadows !== 0 ||
    edits.curveDarks !== 0 ||
    edits.curveLights !== 0 ||
    edits.curveHighlights !== 0
  ) {
    r = applyToneCurveChannel(r, edits.curveShadows, edits.curveDarks, edits.curveLights, edits.curveHighlights);
    g = applyToneCurveChannel(g, edits.curveShadows, edits.curveDarks, edits.curveLights, edits.curveHighlights);
    b = applyToneCurveChannel(b, edits.curveShadows, edits.curveDarks, edits.curveLights, edits.curveHighlights);
  }

  if (hasPointCurveEdits(edits)) {
    const mr = evaluateMonotonicSpline(edits.pointCurveRgb, r);
    const mg = evaluateMonotonicSpline(edits.pointCurveRgb, g);
    const mb = evaluateMonotonicSpline(edits.pointCurveRgb, b);
    r = evaluateMonotonicSpline(edits.pointCurveRed, mr);
    g = evaluateMonotonicSpline(edits.pointCurveGreen, mg);
    b = evaluateMonotonicSpline(edits.pointCurveBlue, mb);
  }

  if (hasHslEdits(edits.hsl)) [r, g, b] = applyHslToRgb(r, g, b, edits.hsl);
  if (edits.bwEnabled) [r, g, b] = applyBwMixToRgb(r, g, b, edits.bwMix);
  if (edits.dehaze !== 0) {
    if (edits.processVersion <= 1) {
      [r, g, b] = applyDehazeToRgb(r, g, b, edits.dehaze);
    } else {
      const jDark = r < g ? (r < b ? r : b) : g < b ? g : b;
      [r, g, b] = applyDcpDehazePixel(r, g, b, jDark, edits.dehaze);
    }
  }
  if (postCropUv && edits.vignette !== 0) {
    [r, g, b] = applyVignetteToRgb(r, g, b, postCropUv[0], postCropUv[1], edits.vignette);
  }
  if (
    edits.splitHighlightSat > 1e-4 ||
    edits.splitShadowSat > 1e-4 ||
    edits.splitMidtoneSat > 1e-4 ||
    Math.abs(edits.splitShadowLum) > 1e-4 ||
    Math.abs(edits.splitMidtoneLum) > 1e-4 ||
    Math.abs(edits.splitHighlightLum) > 1e-4
  ) {
    [r, g, b] = applySplitToningToRgb(
      r, g, b,
      edits.splitHighlightHue, edits.splitHighlightSat,
      edits.splitShadowHue, edits.splitShadowSat,
      edits.splitBalance,
      edits.splitMidtoneHue, edits.splitMidtoneSat,
      edits.splitShadowLum, edits.splitMidtoneLum, edits.splitHighlightLum,
      edits.splitBlending
    );
  }
  if (hasLut3dEdits(edits.lut3d)) {
    [r, g, b] = applyLut3dToRgb(r, g, b, edits.lut3d);
  }
  if (edits.halationAmount > 1e-4) {
    [r, g, b] = applyHalationToRgb(r, g, b, edits.halationAmount, edits.halationThreshold);
  }
  if (pixelCoords && edits.grainAmount > 0) {
    [r, g, b] = applyGrainToRgb(
      r, g, b, pixelCoords[0], pixelCoords[1], edits.grainAmount, edits.grainSize ?? 0
    );
  }

  if (edits.masks.length > 0) {
    const u = postCropUv ? postCropUv[0] : 0.5;
    const v = postCropUv ? postCropUv[1] : 0.5;
    const count = Math.min(edits.masks.length, MAX_MASK_LAYERS);
    for (let i = 0; i < count; i++) {
      const mask = edits.masks[i];
      if (!mask.enabled) continue;
      const alpha = evaluateMaskAlphaPixel(mask, u, v, r, g, b);
      if (alpha <= 0.001) continue;
      const [ar, ag, ab] = applyLocalMaskAdjustmentsPixel(r, g, b, mask.adjustments);
      r += (ar - r) * alpha;
      g += (ag - g) * alpha;
      b += (ab - b) * alpha;
    }
  }

  return [clamp01(r), clamp01(g), clamp01(b)];
}

// ============================================================================
// High-Speed Fused Full Frame Buffer Pipeline Orchestrator (ARCH-014)
// ============================================================================

export function applyFullPipelineToRgba(
  src: Uint8ClampedArray,
  srcW: number,
  srcH: number,
  dst: Uint8ClampedArray,
  outW: number,
  outH: number,
  rawEdits: EditSettings,
  options: FullPipelineOptions = {}
): void {
  const edits = normalizeEditSettings(rawEdits);
  const showBefore = options.showBefore ?? false;
  const splitX = options.splitX ?? -1;
  const splitOrientation = options.splitOrientation ?? "vertical";
  const applyCrop = options.applyCrop ?? true;
  const clippingThresholdMode = options.clippingThresholdMode ?? "off";
  const hasThresholdMask = !showBefore && clippingThresholdMode !== "off";
  const showShadowClipping = hasThresholdMask
    ? false
    : (options.showShadowClipping ?? false);
  const showHighlightClipping = hasThresholdMask
    ? false
    : (options.showHighlightClipping ?? false);
  const showMaskOverlay = options.showMaskOverlay ?? false;
  const activeMaskId = options.activeMaskId ?? null;
  const unclippedDst = options.unclippedDst ?? null;

  const hasAnySplit = !showBefore && splitX >= 0 && splitX <= 1 && outW > 0 && outH > 0;
  const isHorizSplit = hasAnySplit && splitOrientation === "horizontal";
  const hasSplit = hasAnySplit && !isHorizSplit;
  const splitCol = hasSplit ? Math.round(outW * splitX) : -1;
  const splitRow = isHorizSplit ? Math.round(outH * splitX) : -1;
  const startX = hasSplit ? splitCol : 0;

  const finalizeThreshold = () => {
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
  };

  const hasGeometry =
    edits.rotation !== 0 ||
    edits.flipH ||
    edits.flipV ||
    Math.abs(edits.perspectiveVertical) > 1e-4 ||
    Math.abs(edits.perspectiveHorizontal) > 1e-4 ||
    Math.abs(edits.straighten) > 1e-4 ||
    (applyCrop &&
      (edits.cropX > 1e-4 ||
        edits.cropY > 1e-4 ||
        edits.cropW < 1 - 1e-4 ||
        edits.cropH < 1 - 1e-4)) ||
    outW !== srcW ||
    outH !== srcH;

  if (showBefore && !hasGeometry) {
    dst.set(src.subarray(0, outW * outH * 4));
    if (unclippedDst) unclippedDst.set(src.subarray(0, outW * outH * 4));
    return;
  }

  const hasLensAny =
    !showBefore &&
    (Math.abs(edits.lensDistortion) > 1e-4 ||
      Math.abs(edits.lensDistortionK2) > 1e-4 ||
      Math.abs(edits.lensChromaticAberration) > 1e-4 ||
      edits.lensDefringe > 1e-4 ||
      Math.abs(edits.lensVignette) > 1e-4);

  const hasDcpDehaze =
    !showBefore && edits.processVersion >= 2 && Math.abs(edits.dehaze) > 1e-4;
  const hasTexture = !showBefore && Math.abs(edits.texture) > 1e-4;
  const hasClarity = !showBefore && Math.abs(edits.clarity) > 1e-4;
  const hasVignette = !showBefore && Math.abs(edits.vignette) > 1e-4;
  const split = precomputeSplitToneParams(edits, showBefore);
  const hasLut3d = !showBefore && hasLut3dEdits(edits.lut3d);
  const hasHalation = !showBefore && edits.halationAmount > 1e-4;
  const hasDenoise =
    !showBefore && (edits.nrLuminance > 1e-4 || edits.nrColor > 1e-4);
  const hasSharpness = !showBefore && edits.sharpness > 1e-4;
  const hasGrain = !showBefore && edits.grainAmount > 1e-4;
  const activeMasks = !showBefore ? edits.masks.slice(0, MAX_MASK_LAYERS) : [];
  const activeMaskIndex =
    showMaskOverlay && activeMaskId
      ? activeMasks.findIndex((m) => m.id === activeMaskId)
      : -1;
  const runMasks = activeMasks.some((m) => m.enabled) || activeMaskIndex >= 0;

  const needPostColor =
    hasDcpDehaze ||
    hasTexture ||
    hasClarity ||
    hasVignette ||
    split.active ||
    hasLut3d ||
    hasHalation ||
    hasDenoise ||
    hasSharpness ||
    hasGrain ||
    runMasks;
  const hasCurve =
    edits.curveShadows !== 0 ||
    edits.curveDarks !== 0 ||
    edits.curveLights !== 0 ||
    edits.curveHighlights !== 0;
  if (!showBefore && hasCurve) {
    buildToneCurveLut(CURVE_LUT, edits.curveShadows, edits.curveDarks, edits.curveLights, edits.curveHighlights);
  }
  const basic = precomputeBasicParams(edits);
  const useHsl = hasHslEdits(edits.hsl);
  const useDehaze = edits.processVersion <= 1 && Math.abs(edits.dehaze) > 1e-4;
  const hasCameraProfile = !showBefore && edits.cameraProfile !== "standard";
  const hasSpots = !showBefore && edits.spots.length > 0;
  const hasCalibration = !showBefore && hasCalibrationEdits(edits);
  const hasPointCurve = !showBefore && hasPointCurveEdits(edits);
  const calMatrix = hasCalibration ? computeCalibrationMatrixRowMajor(edits) : null;
  const pointCurveLut = hasPointCurve
    ? buildPointCurveLutFloat(
        edits.pointCurveRgb,
        edits.pointCurveRed,
        edits.pointCurveGreen,
        edits.pointCurveBlue
      )
    : null;

  // Fast single-pass direct path: src u8 -> Basic+Curve+Dehaze -> dst u8 (0 intermediate floats!)
  if (
    !showBefore &&
    !hasCameraProfile &&
    !hasGeometry &&
    !hasLensAny &&
    !hasSpots &&
    !hasCalibration &&
    !hasPointCurve &&
    !needPostColor &&
    !useHsl &&
    !edits.bwEnabled
  ) {
    runDirectBasicCurveDehazePass(
      src, dst, unclippedDst, outW, outH, startX,
      basic, hasCurve, edits.dehaze, useDehaze,
      showShadowClipping, showHighlightClipping
    );
    finalizeThreshold();
    return;
  }

  const totalFloats = outW * outH * 3;
  let curRgb = acquireWorkRgb(totalFloats);
  let altRgb: Float32Array | null = null;
  const getAltRgb = (): Float32Array => {
    if (!altRgb) altRgb = acquireSharpRgb(totalFloats);
    return altRgb;
  };

  const dcpMinPlane = hasDcpDehaze ? acquireFloat32Scratch("dcp_pre_min", outW * outH) : null;

  if (hasGeometry || hasLensAny || hasSpots || showBefore) {
    runGeometryAndLensStage(
      src, srcW, srcH, curRgb, dst, unclippedDst, outW, outH,
      edits, applyCrop, showBefore, splitCol, hasGeometry
    );
    if (showBefore) {
      packRgbToRgbaOutput(curRgb, dst, unclippedDst, outW, outH);
      return;
    }
    if (hasSpots) {
      runSpotRemovalStage(curRgb, outW, outH, edits.spots, applyCrop, edits, startX);
    }
    runFusedColorToFloat(
      null, curRgb, outW, outH, startX,
      basic, hasCurve, edits.hsl, useHsl, edits.dehaze, useDehaze,
      hasCalibration, edits.calShadowTint, calMatrix, hasPointCurve, pointCurveLut,
      edits.cameraProfile, null, null, dcpMinPlane, edits.bwEnabled, edits.bwMix
    );
  } else {
    runFusedColorToFloat(
      src, curRgb, outW, outH, startX,
      basic, hasCurve, edits.hsl, useHsl, edits.dehaze, useDehaze,
      hasCalibration, edits.calShadowTint, calMatrix, hasPointCurve, pointCurveLut,
      edits.cameraProfile, dst, unclippedDst, dcpMinPlane, edits.bwEnabled, edits.bwMix
    );
  }

  if (!needPostColor) {
    packRgbToRgbaOutput(
      curRgb, dst, unclippedDst, outW, outH,
      startX, showShadowClipping, showHighlightClipping
    );
    finalizeThreshold();
    return;
  }

  // Pass 2a: Spatial Dark Channel Prior (DCP) Atmospheric Dehaze (processVersion >= 2)
  const needPostDcp =
    hasTexture || hasClarity || hasVignette || split.active || hasLut3d ||
    hasHalation || hasDenoise || hasSharpness || hasGrain || runMasks;
  if (hasDcpDehaze) {
    if (!needPostDcp) {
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
  }

  // Pass 2b: Fused Clarity + Texture + Post-Crop Vignette + Split Toning
  const needPostClarity = hasLut3d || hasHalation || hasDenoise || hasSharpness || hasGrain || runMasks;
  const needsSpatialAlt = hasClarity || hasTexture;
  if (hasTexture || hasClarity || hasVignette || split.active) {
    if (!needPostClarity) {
      runClarityVigSplitStage(
        curRgb, null, dst, unclippedDst, outW, outH, startX, applyCrop, edits,
        hasClarity, hasVignette, split, showShadowClipping, showHighlightClipping
      );
      finalizeThreshold();
      return;
    }
    const targetRgb = needsSpatialAlt ? getAltRgb() : curRgb;
    runClarityVigSplitStage(
      curRgb, targetRgb, null, null, outW, outH, startX, applyCrop, edits,
      hasClarity, hasVignette, split, false, false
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
        startX, showShadowClipping, showHighlightClipping
      );
      finalizeThreshold();
      return;
    }
  }

  // Pass 2d: Physical 35mm Film Halation (Stage F.23 — right after 3D LUT, before Denoise/Sharpness/Grain)
  if (hasHalation) {
    const needPostHalation = hasDenoise || hasSharpness || hasGrain || runMasks;
    if (!needPostHalation) {
      runHalationStage(
        curRgb, null, dst, unclippedDst, outW, outH, startX,
        edits.halationAmount, edits.halationThreshold, edits.halationSpread,
        showShadowClipping, showHighlightClipping
      );
      finalizeThreshold();
      return;
    }
    const targetRgb = getAltRgb();
    runHalationStage(
      curRgb, targetRgb, null, null, outW, outH, startX,
      edits.halationAmount, edits.halationThreshold, edits.halationSpread, false, false
    );
    altRgb = curRgb;
    curRgb = targetRgb;
  }

  // Pass 2.5: Edge-Preserving Luminance NR & YCbCr Color NR (before Sharpness & Grain)
  if (hasDenoise) {
    const needSharpGrainOrMasks = hasSharpness || hasGrain || runMasks;
    if (!needSharpGrainOrMasks) {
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
  }

  // Pass 3: Fused Sharpness + Deterministic Film Grain
  if (hasSharpness || hasGrain) {
    if (!runMasks) {
      runSharpnessGrainStage(
        curRgb, null, dst, unclippedDst, outW, outH, startX,
        edits.sharpness, hasSharpness, edits.grainAmount, edits.grainSize ?? 0, hasGrain,
        showShadowClipping, showHighlightClipping
      );
      finalizeThreshold();
      return;
    }
    const targetRgb = hasSharpness ? getAltRgb() : curRgb;
    runSharpnessGrainStage(
      curRgb, targetRgb, null, null, outW, outH, startX,
      edits.sharpness, hasSharpness, edits.grainAmount, edits.grainSize ?? 0, hasGrain,
      false, false
    );
    if (hasSharpness) {
      altRgb = curRgb;
      curRgb = targetRgb;
    }
  }

  // Pass 4: Multi-Mask Local Adjustments + Ruby Overlay + Clipping
  if (runMasks) {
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
      outW, outH,
      invOutW: outW > 1 ? 1.0 / (outW - 1) : 0,
      invOutH: outH > 1 ? 1.0 / (outH - 1) : 0,
      startX, applyCrop, edits, activeMasks, activeMaskIndex, showMaskOverlay,
      checkClipping: showShadowClipping || showHighlightClipping,
      showShadowClipping, showHighlightClipping, dst, unclippedDst,
    });
    finalizeThreshold();
  }
}

export function applyEditSettingsToRgba(
  src: Uint8ClampedArray,
  dst: Uint8ClampedArray,
  rawEdits: EditSettings,
  showBefore = false,
  splitX = -1,
  width = 0
): void {
  const totalPixels = Math.floor(src.length / 4);
  if (totalPixels === 0) return;
  const w = width > 0 ? width : totalPixels;
  const h = Math.max(1, Math.floor(totalPixels / w));
  applyFullPipelineToRgba(src, w, h, dst, w, h, rawEdits, {
    showBefore, splitX, applyCrop: false, showShadowClipping: false, showHighlightClipping: false,
  });
}

export function computeHistogramFromRgba(
  rgba: Uint8Array | Uint8ClampedArray,
  stridePixels = 1
): HistogramData {
  const rBins = new Uint32Array(256), gBins = new Uint32Array(256);
  const bBins = new Uint32Array(256), lumaBins = new Uint32Array(256);
  const step = Math.max(1, stridePixels) << 2;
  const len = rgba.length;
  let pixelCount = 0, shadowClippedPixels = 0, highlightClippedPixels = 0;

  for (let i = 0; i < len; i += step) {
    const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2];
    const luma = (0.2126 * r + 0.7152 * g + 0.0722 * b + 0.5) | 0;
    rBins[r]++; gBins[g]++; bBins[b]++;
    lumaBins[luma > 255 ? 255 : luma]++;
    if (r <= 1 || g <= 1 || b <= 1) shadowClippedPixels++;
    if (r >= 254 || g >= 254 || b >= 254) highlightClippedPixels++;
    pixelCount++;
  }

  let maxCount = 1, innerMax = 0;
  for (let i = 2; i < 254; i++) {
    if (rBins[i] > innerMax) innerMax = rBins[i];
    if (gBins[i] > innerMax) innerMax = gBins[i];
    if (bBins[i] > innerMax) innerMax = bBins[i];
    if (lumaBins[i] > innerMax) innerMax = lumaBins[i];
  }
  for (let i = 0; i < 256; i++) {
    if (rBins[i] > maxCount) maxCount = rBins[i];
    if (gBins[i] > maxCount) maxCount = gBins[i];
    if (bBins[i] > maxCount) maxCount = bBins[i];
    if (lumaBins[i] > maxCount) maxCount = lumaBins[i];
  }
  if (innerMax > 0) maxCount = Math.min(maxCount, Math.max(innerMax * 1.25, 1));
  const clipThreshold = Math.max(1, Math.floor(pixelCount * 0.001));

  return {
    r: rBins, g: gBins, b: bBins, luma: lumaBins, maxCount, pixelCount,
    hasShadowClipping: pixelCount > 0 && shadowClippedPixels >= clipThreshold,
    hasHighlightClipping: pixelCount > 0 && highlightClippedPixels >= clipThreshold,
  };
}
