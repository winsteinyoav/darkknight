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
  acquireWorkRgb,
  buildToneCurveLut,
  clamp01,
} from "./luts";
import {
  applyLocalMaskAdjustmentsPixel,
  evaluateMaskAlphaPixel,
} from "./masks";
import {
  applyCameraCalibrationToRgb,
  buildPointCurveLutFloat,
  computeCalibrationMatrixRowMajor,
  evaluateMonotonicSpline,
  POINT_CURVE_LUT_SIZE_F16,
  runSpotRemovalStage,
} from "./mastery";
import { hasToneOrColorEditsForDither } from "./colorScience";
import {
  applyGrainToRgb,
  applyHalationToRgb,
  applyVignetteToRgb,
  packRgbToRgbaOutput,
} from "./spatial";
import { acquireFloat32Scratch } from "../scratchBufferPool";
import { applyLut3dToRgb } from "../lut3dEngine";
import { applyDcpDehazePixel } from "./dehazeDcp";
import {
  finalizeThresholdAndHorizSplit,
  runPostColorSpatialFinish,
} from "./spatialFinish";
import { FullPipelineOptions, HistogramData } from "./types";

export * from "./types";
export * from "./luts";
export * from "./colorScience";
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
    const pv = edits.processVersion === 1 ? 1 : 2;
    r = applyToneCurveChannel(r, edits.curveShadows, edits.curveDarks, edits.curveLights, edits.curveHighlights, pv);
    g = applyToneCurveChannel(g, edits.curveShadows, edits.curveDarks, edits.curveLights, edits.curveHighlights, pv);
    b = applyToneCurveChannel(b, edits.curveShadows, edits.curveDarks, edits.curveLights, edits.curveHighlights, pv);
  }

  if (hasPointCurveEdits(edits)) {
    const mr = evaluateMonotonicSpline(edits.pointCurveRgb, r);
    const mg = evaluateMonotonicSpline(edits.pointCurveRgb, g);
    const mb = evaluateMonotonicSpline(edits.pointCurveRgb, b);
    r = evaluateMonotonicSpline(edits.pointCurveRed, mr);
    g = evaluateMonotonicSpline(edits.pointCurveGreen, mg);
    b = evaluateMonotonicSpline(edits.pointCurveBlue, mb);
  }

  const pvStage = edits.processVersion === 1 ? 1 : 2;
  if (hasHslEdits(edits.hsl)) [r, g, b] = applyHslToRgb(r, g, b, edits.hsl, pvStage);
  if (edits.bwEnabled) [r, g, b] = applyBwMixToRgb(r, g, b, edits.bwMix, pvStage);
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
      edits.splitBlending,
      pvStage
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

  const finalizeThreshold = () => {
    finalizeThresholdAndHorizSplit({
      src, srcW, srcH, dst, unclippedDst, outW, outH, startX,
      hasThresholdMask, clippingThresholdMode, isHorizSplit, splitRow,
      hasGeometry, applyCrop, edits,
    });
  };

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
  const pv = edits.processVersion === 1 ? 1 : 2;
  if (!showBefore && hasCurve) {
    buildToneCurveLut(CURVE_LUT, edits.curveShadows, edits.curveDarks, edits.curveLights, edits.curveHighlights, pv);
  }
  const basic = precomputeBasicParams(edits);
  const ditherEnabled = !showBefore && !hasThresholdMask && hasToneOrColorEditsForDither(edits);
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
        edits.pointCurveBlue,
        new Float32Array(POINT_CURVE_LUT_SIZE_F16 * 3)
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
      showShadowClipping, showHighlightClipping, ditherEnabled
    );
    finalizeThreshold();
    return;
  }

  const totalFloats = outW * outH * 3;
  const curRgb = acquireWorkRgb(totalFloats);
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
      startX, showShadowClipping, showHighlightClipping, ditherEnabled
    );
    finalizeThreshold();
    return;
  }

  runPostColorSpatialFinish({
    curRgb, totalFloats, dst, unclippedDst, outW, outH, startX, hasSplit, splitCol,
    applyCrop, edits, dcpMinPlane, hasDcpDehaze, hasTexture, hasClarity,
    hasVignette, split, hasLut3d, hasHalation, hasDenoise, hasSharpness,
    hasGrain, activeMasks, activeMaskIndex, showMaskOverlay, runMasks,
    showShadowClipping, showHighlightClipping, ditherEnabled, finalizeThreshold,
  });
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
