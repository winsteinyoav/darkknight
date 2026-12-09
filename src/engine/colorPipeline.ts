/**
 * DarkKnight Non-Destructive Image Processing Pipeline — Public Re-Export Barrel
 *
 * Modularized under `src/engine/pipeline/` per ARCH-014 (Sprint S6.5).
 * Preserves 100% of existing public symbols so zero downstream imports break.
 */

export type {
  CropRect,
  FullPipelineOptions,
  HistogramData,
} from "./pipeline/types";

export {
  CURVE_LUT,
  CURVE_LUT_MAX,
  GAMMA_LUT_SIZE,
  LINEAR_TO_SRGB_LUT,
  SRGB_TO_LINEAR_LUT,
  U8_TO_F32,
  buildToneCurveLut,
  clamp01,
  smoothstep,
} from "./pipeline/luts";

export {
  applyEdgeGatedDefringeToRgb,
  applyLensDefringeToRgb,
  applyLensVignetteToRgb,
  computeAspectCropRect,
  getAspectPresetRatio,
  getDefringeRadius,
  getOutputDimensions,
  getRotatedDimensions,
  getStraightenScale,
  mapOutputUvToSourceUv,
  warpLensDistortionUv,
} from "./pipeline/geometry";

export {
  applyBasicStagesToRgb,
  applyV2StageBToneToRgb,
  applyV2VibranceToRgb,
  precomputeBasicParams,
} from "./pipeline/basic";

export {
  applyTpdfDitherChannel,
  buildBradfordWbMatrix,
  buildBradfordWbMatrixColMajor,
  computeBradfordWbMaxGain,
  computeTpdfDitherOffset,
  evalParametricCurveMonotonic,
  hasToneOrColorEditsForDither,
  linearToSrgb,
  srgbToLinear,
} from "./pipeline/colorScience";

export {
  CAMERA_PROFILE_PARAMS,
  applyBwMixToRgb,
  applyCameraProfileToRgb,
  applyDehazeToRgb,
  applyHslToRgb,
  applySplitToningToRgb,
  applyToneCurveChannel,
  getCameraProfileCode,
  hslToRgb,
  hueToTintRgb,
  precomputeSplitToneParams,
  rgbToHsl,
} from "./pipeline/color";

export {
  applyClarityToRgb,
  applyClippingThresholdMaskToRgba,
  applyGrainToRgb,
  applyHalationToRgb,
  applyTextureToRgb,
  applyUnsharpMaskBuffer,
  applyUnsharpMaskChannel,
  applyUnsharpMaskRgb,
  applyVignetteToRgb,
  deterministicGrainNoise,
  evalHalationExcess,
  getClarityRadius,
  getGrainCellSize,
  getHalationRadius,
  getSharpnessRadius,
  getTextureRadii,
  runHalationStage,
} from "./pipeline/spatial";

export {
  applyDcpDehazePixel,
  getDcpDehazeRadius,
  runDcpDehazeStage,
} from "./pipeline/dehazeDcp";

export {
  applyNoiseReductionToRgba,
  computeNeutralizingWb,
  getDenoiseRadius,
  runDenoiseStage,
} from "./pipeline/denoise";

export {
  applyLocalMaskAdjustmentsPixel,
  applyMaskOverlayPixel,
  evaluateMaskAlphaPixel,
} from "./pipeline/masks";

export {
  POINT_CURVE_LUT_SIZE_F16,
  POINT_CURVE_LUT_SIZE_U8,
  applyCameraCalibrationToRgb,
  buildPointCurveLutFloat,
  buildPointCurveLutRgba8,
  buildPointCurveLutRgbaFloat,
  computeCalibrationMatrixColMajor,
  computeCalibrationMatrixRowMajor,
  computePointCurveSignature,
  evaluateMonotonicSpline,
  runSpotRemovalStage,
  samplePointCurveLut256,
} from "./pipeline/mastery";

export {
  parseDkPresetFile,
  scalePresetEdits,
  serializeDkPresetFile,
} from "./pipeline/presetAmount";

export {
  applyEditSettingsToRgb,
  applyEditSettingsToRgba,
  applyFullPipelineToRgba,
  computeHistogramFromRgba,
} from "./pipeline/index";

export {
  BUILTIN_LUT3D_PRESETS,
  applyLut3dInPlace,
  applyLut3dToRgb,
  exportDevelopGradeToCube,
  getBuiltinLut3d,
  parseCubeLut,
  resolveLut3dData,
  sampleLut3dTrilinear,
  serializeCubeLut,
  type BuiltinLut3dId,
  type BuiltinLut3dPreset,
  type ResolvedLut3d,
} from "./lut3dEngine";
