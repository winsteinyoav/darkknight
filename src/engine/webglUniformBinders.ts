import {
  ClippingThresholdMode,
  EditSettings,
  HSL_COLOR_BANDS,
  MAX_MASK_LAYERS,
  MAX_SPOTS,
  SplitOrientation,
  clampMaskIntersect,
  hasCalibrationEdits,
  hasHslEdits,
  hasPointCurveEdits,
} from "../types/darkknight";
import {
  POINT_CURVE_LUT_SIZE_F16,
  buildBradfordWbMatrixColMajor,
  buildPointCurveLutRgba8,
  buildPointCurveLutRgbaFloat,
  computeCalibrationMatrixColMajor,
  computePointCurveSignature,
  getCameraProfileCode,
  getClarityRadius,
  getDcpDehazeRadius,
  getDenoiseRadius,
  getStraightenScale,
  getTextureRadii,
  hasToneOrColorEditsForDither,
  hueToTintRgb,
} from "./colorPipeline";
import { getDcpDehazeRadiusV2 } from "./pipeline/dehazeDcp";
import { getClarityRadiusV2, getTextureRadiiV2 } from "./pipeline/spatialFilters";
import { computeEffectiveLensUniforms } from "./lensWatermarkMath";
import { hasActiveComposableSubMasks } from "./maskAtlasCache";

export const PASS1_SCALAR_UNIFORMS = [
  "u_image", "u_cameraProfile", "u_processVersion", "u_temperature", "u_tint", "u_wbMatrix", "u_exposure", "u_contrast",
  "u_highlights", "u_shadows", "u_whites", "u_blacks", "u_vibrance",
  "u_saturation", "u_showBefore", "u_cropRect", "u_applyCrop",
  "u_straightenRad", "u_straightenScale", "u_rotAspect", "u_rotation",
  "u_flipH", "u_flipV", "u_perspectiveVertical", "u_perspectiveHorizontal",
  "u_curve", "u_hasHsl", "u_bwEnabled", "u_dehaze",
  "u_lensDistortion", "u_lensDistortionK2", "u_lensConstrainCrop", "u_imageAspect",
  "u_lensChromaticAberration", "u_lensDefringe",
  "u_lensVignette", "u_lensTcaRed", "u_lensTcaBlue", "u_lensDefringeGreen", "u_lensVignettePoly",
  "u_pointCurveLut", "u_hasPointCurve", "u_pointCurveLutSize",
  "u_hasCalibration", "u_calShadowTint", "u_calMatrix",
  "u_spotCount", "u_outputAspect",
] as const;

export const PASS1_ARRAY_UNIFORMS = [
  "u_hsl", "u_bwMix", "u_spotTargetSource", "u_spotParams",
] as const;

export const PASS2_SCALAR_UNIFORMS = [
  "u_pass1Tex", "u_sourceTex", "u_processVersion", "u_ditherEnabled", "u_showBefore", "u_splitX", "u_splitOrientation",
  "u_cropRect", "u_applyCrop",
  "u_perspectiveVertical", "u_perspectiveHorizontal",
  "u_straightenRad", "u_straightenScale", "u_rotAspect", "u_rotation", "u_flipH", "u_flipV",
  "u_fboTexelSize", "u_texture", "u_textureR1", "u_textureR2",
  "u_clarity", "u_clarityRadius", "u_vignette", "u_dcpDehaze", "u_dcpRadius",
  "u_splitHighlightTint", "u_splitHighlightSat",
  "u_splitMidtoneTint", "u_splitMidtoneSat",
  "u_splitShadowTint", "u_splitShadowSat",
  "u_splitBalance", "u_splitShadowLum", "u_splitMidtoneLum",
  "u_splitHighlightLum", "u_splitBlending",
  "u_nrLuminance", "u_nrColor",
  "u_nrRadius", "u_nrDetail", "u_nrSmoothness", "u_nrNightMode", "u_skipDenoise",
  "u_sharpness", "u_grainAmount", "u_grainSize",
  "u_outputSize", "u_maskCount", "u_showMaskOverlay", "u_activeMaskIndex",
  "u_maskAtlasTex",
  "u_showShadowClipping", "u_showHighlightClipping", "u_clippingThresholdMode",
  "u_softProofMode", "u_lut3dTex", "u_lutSize", "u_lutIntensity",
  "u_halationAmount", "u_halationThreshold", "u_halationSpread",
] as const;

export const PASS2_ARRAY_UNIFORMS = [
  "u_maskMeta", "u_maskGeom", "u_maskAdj0", "u_maskAdj1", "u_maskAdj2", "u_maskAdj3", "u_maskSharpness",
  "u_maskIntersectA", "u_maskIntersectB",
] as const;

export type UniformMap<
  S extends readonly string[],
  A extends readonly string[],
> = Record<S[number] | A[number], WebGLUniformLocation | null>;

export type Pass1UniformLocations = UniformMap<
  typeof PASS1_SCALAR_UNIFORMS,
  typeof PASS1_ARRAY_UNIFORMS
>;
export type Pass2UniformLocations = UniformMap<
  typeof PASS2_SCALAR_UNIFORMS,
  typeof PASS2_ARRAY_UNIFORMS
>;

export interface WebglUniformScratch {
  pointCurveLutBuffer: Uint8Array;
  pointCurveLutFloatBuffer: Float32Array;
  lastPointCurveSig: string;
  wbMatrixArray: Float32Array;
  calMatrixArray: Float32Array;
  spotTargetSourceArray: Float32Array;
  spotParamsArray: Float32Array;
  hslUniformArray: Float32Array;
  bwMixUniformArray: Float32Array;
  maskMetaArray: Float32Array;
  maskGeomArray: Float32Array;
  maskAdj0Array: Float32Array;
  maskAdj1Array: Float32Array;
  maskAdj2Array: Float32Array;
  maskAdj3Array: Float32Array;
  maskSharpnessArray: Float32Array;
  maskIntersectAArray: Float32Array;
  maskIntersectBArray: Float32Array;
}

export function createUniformScratch(): WebglUniformScratch {
  return {
    pointCurveLutBuffer: new Uint8Array(256 * 4),
    pointCurveLutFloatBuffer: new Float32Array(POINT_CURVE_LUT_SIZE_F16 * 4),
    lastPointCurveSig: "",
    wbMatrixArray: new Float32Array(9),
    calMatrixArray: new Float32Array(9),
    spotTargetSourceArray: new Float32Array(MAX_SPOTS * 4),
    spotParamsArray: new Float32Array(MAX_SPOTS * 4),
    hslUniformArray: new Float32Array(24),
    bwMixUniformArray: new Float32Array(8),
    maskMetaArray: new Float32Array(MAX_MASK_LAYERS * 4),
    maskGeomArray: new Float32Array(MAX_MASK_LAYERS * 4),
    maskAdj0Array: new Float32Array(MAX_MASK_LAYERS * 4),
    maskAdj1Array: new Float32Array(MAX_MASK_LAYERS * 4),
    maskAdj2Array: new Float32Array(MAX_MASK_LAYERS * 4),
    maskAdj3Array: new Float32Array(MAX_MASK_LAYERS * 4),
    maskSharpnessArray: new Float32Array(MAX_MASK_LAYERS),
    maskIntersectAArray: new Float32Array(MAX_MASK_LAYERS * 4),
    maskIntersectBArray: new Float32Array(MAX_MASK_LAYERS * 4),
  };
}

export function resolveUniforms<
  S extends readonly string[],
  A extends readonly string[],
>(
  gl: WebGL2RenderingContext,
  program: WebGLProgram,
  scalars: S,
  arrays: A
): UniformMap<S, A> {
  const out = {} as Record<string, WebGLUniformLocation | null>;
  for (const name of scalars) out[name] = gl.getUniformLocation(program, name);
  for (const name of arrays) {
    out[name] =
      gl.getUniformLocation(program, name) ??
      gl.getUniformLocation(program, `${name}[0]`);
  }
  return out as UniformMap<S, A>;
}

export interface Pass1BindArgs {
  gl: WebGL2RenderingContext;
  program: WebGLProgram;
  vao: WebGLVertexArrayObject | null;
  sourceTexture: WebGLTexture;
  pointCurveLutTex: WebGLTexture | null;
  pointCurveLutSize?: number;
  pointCurveLutIsFloat?: boolean;
  u1: Pass1UniformLocations;
  scratch: WebglUniformScratch;
  edits: EditSettings;
  showBefore: boolean;
  applyCrop: boolean;
  outW: number;
  outH: number;
  rotWidth: number;
  rotHeight: number;
}

function unbindTextureUnit(gl: WebGL2RenderingContext, unitOffset: number, include3d = false): void {
  if (typeof gl.activeTexture !== "function" || typeof gl.TEXTURE0 !== "number") return;
  gl.activeTexture(gl.TEXTURE0 + unitOffset);
  gl.bindTexture(gl.TEXTURE_2D, null);
  if (include3d && typeof gl.TEXTURE_3D === "number") {
    gl.bindTexture(gl.TEXTURE_3D, null);
  }
}

export function bindPass1Uniforms(args: Pass1BindArgs): void {
  const {
    gl, program, vao, sourceTexture, pointCurveLutTex,
    pointCurveLutSize = 256, pointCurveLutIsFloat = false,
    u1, scratch,
    edits, showBefore, applyCrop, outW, outH, rotWidth, rotHeight,
  } = args;

  gl.useProgram(program);
  if (vao) gl.bindVertexArray(vao);

  // Explicitly unbind unused texture units (TEXTURE2..TEXTURE3) so no FBO attachment can alias a sampler unit
  unbindTextureUnit(gl, 2, true);
  unbindTextureUnit(gl, 3, false);

  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, sourceTexture);
  gl.uniform1i(u1.u_image, 0);

  gl.uniform1i(u1.u_cameraProfile, getCameraProfileCode(edits.cameraProfile));
  gl.uniform1i(u1.u_processVersion, edits.processVersion === 1 ? 1 : 2);
  gl.uniform1f(u1.u_temperature, edits.temperature);
  gl.uniform1f(u1.u_tint, edits.tint);
  if (u1.u_wbMatrix && typeof gl.uniformMatrix3fv === "function") {
    buildBradfordWbMatrixColMajor(edits.temperature, edits.tint, scratch.wbMatrixArray);
    gl.uniformMatrix3fv(u1.u_wbMatrix, false, scratch.wbMatrixArray);
  }
  gl.uniform1f(u1.u_exposure, edits.exposure);
  gl.uniform1f(u1.u_contrast, edits.contrast);
  gl.uniform1f(u1.u_highlights, edits.highlights);
  gl.uniform1f(u1.u_shadows, edits.shadows);
  gl.uniform1f(u1.u_whites, edits.whites);
  gl.uniform1f(u1.u_blacks, edits.blacks);
  gl.uniform1f(u1.u_vibrance, edits.vibrance);
  gl.uniform1f(u1.u_saturation, edits.saturation);

  gl.uniform1i(u1.u_showBefore, showBefore ? 1 : 0);
  gl.uniform4f(u1.u_cropRect, edits.cropX, edits.cropY, edits.cropW, edits.cropH);
  gl.uniform1i(u1.u_applyCrop, applyCrop ? 1 : 0);
  gl.uniform1f(u1.u_perspectiveVertical, edits.perspectiveVertical);
  gl.uniform1f(u1.u_perspectiveHorizontal, edits.perspectiveHorizontal);
  gl.uniform1f(u1.u_straightenRad, (edits.straighten * Math.PI) / 180.0);
  gl.uniform1f(
    u1.u_straightenScale,
    getStraightenScale(edits.straighten, rotWidth, rotHeight)
  );
  gl.uniform1f(u1.u_rotAspect, rotHeight > 0 ? rotWidth / rotHeight : 1.0);
  gl.uniform1i(u1.u_rotation, edits.rotation);
  gl.uniform1i(u1.u_flipH, edits.flipH ? 1 : 0);
  gl.uniform1i(u1.u_flipV, edits.flipV ? 1 : 0);
  gl.uniform4f(
    u1.u_curve,
    edits.curveShadows, edits.curveDarks, edits.curveLights, edits.curveHighlights
  );

  const hslActive = hasHslEdits(edits.hsl);
  gl.uniform1i(u1.u_hasHsl, hslActive ? 1 : 0);
  if (hslActive && u1.u_hsl) {
    for (let i = 0; i < HSL_COLOR_BANDS.length; i++) {
      const band = edits.hsl[HSL_COLOR_BANDS[i]];
      scratch.hslUniformArray[i * 3] = band.h;
      scratch.hslUniformArray[i * 3 + 1] = band.s;
      scratch.hslUniformArray[i * 3 + 2] = band.l;
    }
    gl.uniform3fv(u1.u_hsl, scratch.hslUniformArray);
  }

  gl.uniform1i(u1.u_bwEnabled, edits.bwEnabled ? 1 : 0);
  if (edits.bwEnabled && u1.u_bwMix) {
    for (let i = 0; i < HSL_COLOR_BANDS.length; i++) {
      scratch.bwMixUniformArray[i] = edits.bwMix[HSL_COLOR_BANDS[i]];
    }
    gl.uniform1fv(u1.u_bwMix, scratch.bwMixUniformArray);
  }

  gl.uniform1f(u1.u_dehaze, edits.dehaze);
  const srcW = edits.rotation === 90 || edits.rotation === 270 ? rotHeight : rotWidth;
  const srcH = edits.rotation === 90 || edits.rotation === 270 ? rotWidth : rotHeight;
  const imageAspect = srcH > 0 ? Math.max(srcW / srcH, 0.01) : 1.0;
  gl.uniform1f(u1.u_lensDistortion, edits.lensDistortion);
  gl.uniform1f(u1.u_lensDistortionK2, edits.lensDistortionK2);
  gl.uniform1i(u1.u_lensConstrainCrop, edits.lensConstrainCrop ? 1 : 0);
  gl.uniform1f(u1.u_imageAspect, imageAspect);
  gl.uniform1f(u1.u_lensChromaticAberration, edits.lensChromaticAberration);
  gl.uniform1f(u1.u_lensDefringe, edits.lensDefringe);
  gl.uniform1f(u1.u_lensVignette, edits.lensVignette);
  const lensU = computeEffectiveLensUniforms(edits);
  if (u1.u_lensTcaRed) gl.uniform3fv(u1.u_lensTcaRed, lensU.tcaRed);
  if (u1.u_lensTcaBlue) gl.uniform3fv(u1.u_lensTcaBlue, lensU.tcaBlue);
  if (u1.u_lensDefringeGreen) gl.uniform1f(u1.u_lensDefringeGreen, lensU.lensDefringeGreen);
  if (u1.u_lensVignettePoly) gl.uniform3fv(u1.u_lensVignettePoly, lensU.lensVignettePoly);

  const spotCount = Math.min(edits.spots.length, MAX_SPOTS);
  if (u1.u_spotCount) {
    gl.uniform1i(u1.u_spotCount, spotCount);
    if (spotCount > 0) {
      const postCropAspect = applyCrop
        ? outW / Math.max(outH, 1)
        : (outW * Math.max(edits.cropW, 1e-4)) /
          Math.max(outH * Math.max(edits.cropH, 1e-4), 1);
      gl.uniform1f(u1.u_outputAspect, postCropAspect);
      for (let i = 0; i < spotCount; i++) {
        const s = edits.spots[i];
        const off = i * 4;
        scratch.spotTargetSourceArray[off] = s.targetX;
        scratch.spotTargetSourceArray[off + 1] = s.targetY;
        if (s.mode === "redeye" || s.mode === "peteye") {
          const defaultDarken = s.mode === "peteye" ? 75 : 55;
          scratch.spotTargetSourceArray[off + 2] =
            Math.max(0, Math.min(100, s.eyeDarken ?? defaultDarken)) / 100;
          scratch.spotTargetSourceArray[off + 3] = s.eyeCatchlight === false ? 0 : 1;
        } else {
          scratch.spotTargetSourceArray[off + 2] = s.sourceX;
          scratch.spotTargetSourceArray[off + 3] = s.sourceY;
        }
        scratch.spotParamsArray[off] = s.radius;
        scratch.spotParamsArray[off + 1] = s.feather;
        scratch.spotParamsArray[off + 2] = s.opacity;
        scratch.spotParamsArray[off + 3] =
          s.mode === "clone"
            ? 1
            : s.mode === "remove"
              ? 2
              : s.mode === "redeye"
                ? 3
                : s.mode === "peteye"
                  ? 4
                  : 0;
      }
      if (u1.u_spotTargetSource) {
        gl.uniform4fv(u1.u_spotTargetSource, scratch.spotTargetSourceArray);
      }
      if (u1.u_spotParams) gl.uniform4fv(u1.u_spotParams, scratch.spotParamsArray);
    }
  }

  const calActive = hasCalibrationEdits(edits);
  gl.uniform1i(u1.u_hasCalibration, calActive ? 1 : 0);
  if (calActive) {
    gl.uniform1f(u1.u_calShadowTint, edits.calShadowTint);
    computeCalibrationMatrixColMajor(edits, scratch.calMatrixArray);
    if (u1.u_calMatrix) gl.uniformMatrix3fv(u1.u_calMatrix, false, scratch.calMatrixArray);
  }

  const pointCurveActive = hasPointCurveEdits(edits);
  gl.uniform1i(u1.u_hasPointCurve, pointCurveActive ? 1 : 0);
  if (u1.u_pointCurveLutSize) {
    gl.uniform1f(u1.u_pointCurveLutSize, pointCurveLutSize);
  }
  gl.activeTexture(gl.TEXTURE1);
  gl.bindTexture(gl.TEXTURE_2D, pointCurveLutTex);
  gl.uniform1i(u1.u_pointCurveLut, 1);
  if (pointCurveActive && pointCurveLutTex) {
    const sig = `${pointCurveLutIsFloat ? "f" : "u"}${pointCurveLutSize}|${computePointCurveSignature(edits)}`;
    if (sig !== scratch.lastPointCurveSig) {
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      if (pointCurveLutIsFloat && typeof gl.FLOAT === "number") {
        buildPointCurveLutRgbaFloat(
          edits.pointCurveRgb, edits.pointCurveRed,
          edits.pointCurveGreen, edits.pointCurveBlue,
          scratch.pointCurveLutFloatBuffer
        );
        gl.texSubImage2D(
          gl.TEXTURE_2D, 0, 0, 0, pointCurveLutSize, 1,
          gl.RGBA, gl.FLOAT, scratch.pointCurveLutFloatBuffer
        );
      } else {
        buildPointCurveLutRgba8(
          edits.pointCurveRgb, edits.pointCurveRed,
          edits.pointCurveGreen, edits.pointCurveBlue,
          scratch.pointCurveLutBuffer
        );
        gl.texSubImage2D(
          gl.TEXTURE_2D, 0, 0, 0, 256, 1,
          gl.RGBA, gl.UNSIGNED_BYTE, scratch.pointCurveLutBuffer
        );
      }
      scratch.lastPointCurveSig = sig;
    }
  }
  // Always restore active texture unit to TEXTURE0 so subsequent texture allocations never leak onto TEXTURE1
  gl.activeTexture(gl.TEXTURE0);
}

export interface Pass2BindArgs {
  gl: WebGL2RenderingContext;
  program: WebGLProgram;
  vao: WebGLVertexArrayObject | null;
  pass1Tex: WebGLTexture;
  sourceTexture?: WebGLTexture | null;
  u2: Pass2UniformLocations;
  scratch: WebglUniformScratch;
  edits: EditSettings;
  showBefore: boolean;
  activeSplit: number;
  splitOrientation?: SplitOrientation;
  applyCrop: boolean;
  outW: number;
  outH: number;
  rotWidth?: number;
  rotHeight?: number;
  targetW: number;
  targetH: number;
  showShadowClipping: boolean;
  showHighlightClipping: boolean;
  highlightBlinkOverlay?: boolean;
  clippingThresholdMode?: ClippingThresholdMode;
  showMaskOverlay?: boolean;
  activeMaskId?: string | null;
  softProofMode?: boolean;
  lut3dTexture?: WebGLTexture | null;
  lut3dSize?: number;
  lut3dIntensity?: number;
  maskAtlasTexture?: WebGLTexture | null;
  ditherEnabled?: boolean;
  forceDither?: boolean;
  skipDcpDehaze?: boolean;
  skipDenoise?: boolean;
}

export function bindPass2Uniforms(args: Pass2BindArgs): void {
  const {
    gl, program, vao, pass1Tex, sourceTexture = null, u2, scratch, edits, showBefore,
    activeSplit, splitOrientation = "vertical", applyCrop, outW, outH,
    rotWidth = outW, rotHeight = outH, targetW, targetH, showShadowClipping, showHighlightClipping,
    highlightBlinkOverlay = false,
    clippingThresholdMode = "off", showMaskOverlay = false, activeMaskId = null,
    softProofMode = false, lut3dTexture = null, lut3dSize = 0, lut3dIntensity = 0,
    maskAtlasTexture = null, ditherEnabled = true, forceDither = false,
    skipDcpDehaze = false, skipDenoise = false,
  } = args;

  gl.useProgram(program);
  if (vao) gl.bindVertexArray(vao);

  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, pass1Tex);
  gl.uniform1i(u2.u_pass1Tex, 0);

  if (u2.u_processVersion) {
    gl.uniform1i(u2.u_processVersion, edits.processVersion === 1 ? 1 : 2);
  }
  if (u2.u_ditherEnabled) {
    const enableDither =
      ditherEnabled && !showBefore && (forceDither || hasToneOrColorEditsForDither(edits));
    gl.uniform1i(u2.u_ditherEnabled, enableDither ? 1 : 0);
  }
  gl.uniform1i(u2.u_showBefore, showBefore ? 1 : 0);
  gl.uniform1f(u2.u_splitX, activeSplit);
  if (u2.u_splitOrientation) {
    gl.uniform1i(u2.u_splitOrientation, splitOrientation === "horizontal" ? 1 : 0);
  }
  if ((activeSplit >= 0 || highlightBlinkOverlay) && sourceTexture && u2.u_sourceTex) {
    gl.activeTexture(gl.TEXTURE0 + 1);
    gl.bindTexture(gl.TEXTURE_2D, sourceTexture);
    gl.uniform1i(u2.u_sourceTex, 1);
    gl.uniform1f(u2.u_perspectiveVertical, edits.perspectiveVertical);
    gl.uniform1f(u2.u_perspectiveHorizontal, edits.perspectiveHorizontal);
    gl.uniform1f(u2.u_straightenRad, (edits.straighten * Math.PI) / 180.0);
    gl.uniform1f(u2.u_straightenScale, getStraightenScale(edits.straighten, rotWidth, rotHeight));
    gl.uniform1f(u2.u_rotAspect, rotHeight > 0 ? rotWidth / rotHeight : 1.0);
    gl.uniform1i(u2.u_rotation, edits.rotation);
    gl.uniform1i(u2.u_flipH, edits.flipH ? 1 : 0);
    gl.uniform1i(u2.u_flipV, edits.flipV ? 1 : 0);
  } else {
    // Explicitly unbind TEXTURE1 and reset u_sourceTex -> 0 so an FBO target can NEVER alias unit 1
    unbindTextureUnit(gl, 1, false);
    if (u2.u_sourceTex) gl.uniform1i(u2.u_sourceTex, 0);
  }
  gl.uniform4f(u2.u_cropRect, edits.cropX, edits.cropY, edits.cropW, edits.cropH);
  gl.uniform1i(u2.u_applyCrop, applyCrop ? 1 : 0);
  gl.uniform2f(u2.u_fboTexelSize, 1.0 / Math.max(1, outW), 1.0 / Math.max(1, outH));
  const isV2Spatial = edits.processVersion >= 2;
  gl.uniform1f(u2.u_texture, edits.texture);
  const [texR1, texR2] = isV2Spatial ? getTextureRadiiV2(outW, outH) : getTextureRadii(outW, outH);
  gl.uniform1f(u2.u_textureR1, texR1);
  gl.uniform1f(u2.u_textureR2, texR2);
  gl.uniform1f(u2.u_clarity, edits.clarity);
  gl.uniform1f(
    u2.u_clarityRadius,
    isV2Spatial ? getClarityRadiusV2(outW, outH) : getClarityRadius(outW, outH)
  );
  gl.uniform1f(u2.u_vignette, edits.vignette);
  if (u2.u_dcpDehaze) {
    gl.uniform1f(u2.u_dcpDehaze, isV2Spatial && !skipDcpDehaze ? edits.dehaze : 0);
  }
  if (u2.u_dcpRadius) {
    gl.uniform1f(
      u2.u_dcpRadius,
      isV2Spatial ? getDcpDehazeRadiusV2(outW, outH) : getDcpDehazeRadius(outW, outH)
    );
  }

  const [htR, htG, htB] =
    edits.splitHighlightSat > 0.0001 ? hueToTintRgb(edits.splitHighlightHue) : [0, 0, 0];
  const [mtR, mtG, mtB] =
    edits.splitMidtoneSat > 0.0001 ? hueToTintRgb(edits.splitMidtoneHue) : [0, 0, 0];
  const [stR, stG, stB] =
    edits.splitShadowSat > 0.0001 ? hueToTintRgb(edits.splitShadowHue) : [0, 0, 0];

  gl.uniform3f(u2.u_splitHighlightTint, htR, htG, htB);
  gl.uniform1f(u2.u_splitHighlightSat, edits.splitHighlightSat);
  gl.uniform3f(u2.u_splitMidtoneTint, mtR, mtG, mtB);
  gl.uniform1f(u2.u_splitMidtoneSat, edits.splitMidtoneSat);
  gl.uniform3f(u2.u_splitShadowTint, stR, stG, stB);
  gl.uniform1f(u2.u_splitShadowSat, edits.splitShadowSat);
  gl.uniform1f(u2.u_splitBalance, edits.splitBalance);
  gl.uniform1f(u2.u_splitShadowLum, edits.splitShadowLum);
  gl.uniform1f(u2.u_splitMidtoneLum, edits.splitMidtoneLum);
  gl.uniform1f(u2.u_splitHighlightLum, edits.splitHighlightLum);
  gl.uniform1f(u2.u_splitBlending, edits.splitBlending);

  gl.uniform1f(u2.u_nrLuminance, edits.nrLuminance);
  gl.uniform1f(u2.u_nrColor, edits.nrColor);
  gl.uniform1f(u2.u_nrRadius, getDenoiseRadius(outW, outH));
  gl.uniform1f(u2.u_nrDetail, edits.nrDetail);
  gl.uniform1f(u2.u_nrSmoothness, edits.nrSmoothness);
  gl.uniform1i(u2.u_nrNightMode, edits.nrNightMode ? 1 : 0);
  if (u2.u_skipDenoise) {
    gl.uniform1i(u2.u_skipDenoise, skipDenoise ? 1 : 0);
  }
  gl.uniform1f(u2.u_sharpness, edits.sharpness);
  gl.uniform1f(u2.u_grainAmount, edits.grainAmount);
  gl.uniform1f(u2.u_grainSize, edits.grainSize ?? 0);
  gl.uniform2f(u2.u_outputSize, targetW, targetH);

  const masks = edits.masks;
  const maskCount = Math.min(masks.length, MAX_MASK_LAYERS);
  gl.uniform1i(u2.u_maskCount, maskCount);

  let activeIdx = -1;
  if (maskCount > 0) {
    for (let i = 0; i < maskCount; i++) {
      const m = masks[i];
      if (showMaskOverlay && activeMaskId && m.id === activeMaskId) activeIdx = i;
      const off = i * 4;
      const hasSubs = hasActiveComposableSubMasks(m);
      const bakeIntoAtlas =
        m.type === "brush" ||
        m.type === "alphaMap" ||
        ((m.type === "linear" || m.type === "radial") && hasSubs);
      const typeCode = bakeIntoAtlas
        ? 4
        : m.type === "linear"
          ? 0
          : m.type === "radial"
            ? 1
            : m.type === "luminance"
              ? 2
              : 3;
      scratch.maskMetaArray[off] = typeCode;
      scratch.maskMetaArray[off + 1] = m.enabled ? 1 : 0;
      // Atlas tiles already bake primary `m.inverted` BEFORE composable sub-masks, so pass 0.0 to avoid double-inversion!
      scratch.maskMetaArray[off + 2] = bakeIntoAtlas ? 0 : m.inverted ? 1 : 0;
      scratch.maskMetaArray[off + 3] = m.feather;

      if (typeCode === 0) {
        scratch.maskGeomArray.set([m.startX, m.startY, m.endX, m.endY], off);
      } else if (typeCode === 1) {
        scratch.maskGeomArray.set([m.centerX, m.centerY, m.radiusX, m.radiusY], off);
      } else if (typeCode === 2) {
        scratch.maskGeomArray.set([m.lumaMin, m.lumaMax, 0, 0], off);
      } else if (typeCode === 3) {
        scratch.maskGeomArray.set(
          [
            m.colorHue / 360.0,
            m.colorSatMin,
            m.colorRange / 90.0,
            m.colorFeather / 100.0,
          ],
          off
        );
      } else {
        // Atlas slot index `i` (covers Brush, 2D AI AlphaMap & composable geometric sub-masks)
        scratch.maskGeomArray.set([i, 0, 0, 0], off);
      }

      const a = m.adjustments;
      scratch.maskAdj0Array.set([a.exposure, a.contrast, a.highlights, a.shadows], off);
      scratch.maskAdj1Array.set([a.temperature, a.tint, a.saturation, a.clarity], off);
      scratch.maskAdj2Array.set([a.whites ?? 0, a.blacks ?? 0, a.texture ?? 0, a.dehaze ?? 0], off);
      scratch.maskAdj3Array.set([a.vibrance ?? 0, a.denoise ?? 0, a.hueShift ?? 0, 0], off);
      scratch.maskSharpnessArray[i] = a.sharpness;

      let rangeSubOp = 0;
      if (!bakeIntoAtlas && hasSubs) {
        const firstActiveSub = (m.subMasks ?? []).find(
          (s) => s.enabled !== false && (s.type !== "brush" || (s.brushStrokes?.length ?? 0) > 0)
        );
        if (firstActiveSub) {
          rangeSubOp =
            firstActiveSub.op === "add" ? 1 : firstActiveSub.op === "subtract" ? 2 : 3;
        }
      }

      const densityNorm = Math.max(0, Math.min(1, (m.density ?? 100) / 100));
      const inter = clampMaskIntersect(m.intersect);
      if (inter.mode === "luminance") {
        scratch.maskIntersectAArray.set([1, inter.lumaMin, inter.lumaMax, inter.feather], off);
        scratch.maskIntersectBArray.set([0, densityNorm, rangeSubOp, 0], off);
      } else if (inter.mode === "colorRange") {
        scratch.maskIntersectAArray.set([2, inter.colorHue, inter.colorRange, inter.feather], off);
        scratch.maskIntersectBArray.set([inter.colorSatMin, densityNorm, rangeSubOp, 0], off);
      } else {
        scratch.maskIntersectAArray.set([0, 0, 0, 0], off);
        scratch.maskIntersectBArray.set([0, densityNorm, rangeSubOp, 0], off);
      }
    }

    if (u2.u_maskMeta) gl.uniform4fv(u2.u_maskMeta, scratch.maskMetaArray);
    if (u2.u_maskGeom) gl.uniform4fv(u2.u_maskGeom, scratch.maskGeomArray);
    if (u2.u_maskAdj0) gl.uniform4fv(u2.u_maskAdj0, scratch.maskAdj0Array);
    if (u2.u_maskAdj1) gl.uniform4fv(u2.u_maskAdj1, scratch.maskAdj1Array);
    if (u2.u_maskAdj2) gl.uniform4fv(u2.u_maskAdj2, scratch.maskAdj2Array);
    if (u2.u_maskAdj3) gl.uniform4fv(u2.u_maskAdj3, scratch.maskAdj3Array);
    if (u2.u_maskSharpness) gl.uniform1fv(u2.u_maskSharpness, scratch.maskSharpnessArray);
    if (u2.u_maskIntersectA) gl.uniform4fv(u2.u_maskIntersectA, scratch.maskIntersectAArray);
    if (u2.u_maskIntersectB) gl.uniform4fv(u2.u_maskIntersectB, scratch.maskIntersectBArray);
    if (u2.u_maskAtlasTex && maskAtlasTexture) {
      gl.activeTexture(gl.TEXTURE0 + 3);
      gl.bindTexture(gl.TEXTURE_2D, maskAtlasTexture);
      gl.uniform1i(u2.u_maskAtlasTex, 3);
    } else {
      unbindTextureUnit(gl, 3, false);
      if (u2.u_maskAtlasTex) gl.uniform1i(u2.u_maskAtlasTex, 0);
    }
  } else {
    unbindTextureUnit(gl, 3, false);
    if (u2.u_maskAtlasTex) gl.uniform1i(u2.u_maskAtlasTex, 0);
  }

  gl.uniform1i(u2.u_showMaskOverlay, showMaskOverlay && activeIdx >= 0 ? 1 : 0);
  gl.uniform1i(u2.u_activeMaskIndex, activeIdx);
  gl.uniform1i(u2.u_showShadowClipping, showShadowClipping ? 1 : 0);
  gl.uniform1i(
    u2.u_showHighlightClipping,
    highlightBlinkOverlay ? 2 : showHighlightClipping ? 1 : 0
  );
  const thresholdCode =
    clippingThresholdMode === "highlights"
      ? 1
      : clippingThresholdMode === "shadows"
        ? 2
        : 0;
  gl.uniform1i(u2.u_clippingThresholdMode, thresholdCode);
  if (u2.u_softProofMode) {
    gl.uniform1i(u2.u_softProofMode, softProofMode ? 1 : 0);
  }
  if (u2.u_lut3dTex && lut3dTexture && lut3dSize > 1) {
    gl.activeTexture(gl.TEXTURE0 + 2);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.bindTexture(gl.TEXTURE_3D, lut3dTexture);
    gl.uniform1i(u2.u_lut3dTex, 2);
    if (u2.u_lutSize) gl.uniform1f(u2.u_lutSize, lut3dSize);
    if (u2.u_lutIntensity) gl.uniform1f(u2.u_lutIntensity, lut3dIntensity);
  } else {
    unbindTextureUnit(gl, 2, true);
    if (u2.u_lutIntensity) gl.uniform1f(u2.u_lutIntensity, 0);
  }
  if (u2.u_halationAmount) gl.uniform1f(u2.u_halationAmount, edits.halationAmount);
  if (u2.u_halationThreshold) gl.uniform1f(u2.u_halationThreshold, edits.halationThreshold);
  if (u2.u_halationSpread) gl.uniform1f(u2.u_halationSpread, edits.halationSpread);
  // Always restore active texture unit to TEXTURE0
  gl.activeTexture(gl.TEXTURE0);
}
