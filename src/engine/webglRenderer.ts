import { DEFAULT_EDIT_SETTINGS, EditSettings, HdrFboMode, SpotRemoval, hasLut3dEdits, normalizeEditSettings } from "../types/darkknight";
import {
  HistogramData,
  computeHistogramFromRgba,
  getClarityRadius,
  getDenoiseRadius,
  getOutputDimensions,
  getTextureRadii,
  hasToneOrColorEditsForDither,
  mapOutputUvToSourceUv,
} from "./colorPipeline";
import { getDcpDehazeRadiusV2 } from "./pipeline/dehazeDcp";
import { getHalationRadiusV2 } from "./pipeline/halation";
import { getClarityRadiusV2, getSharpnessRadiusV2, getTextureRadiiV2 } from "./pipeline/spatialFilters";
import { warpLensUvOptical } from "./lensWatermarkMath";
import { resolveLut3dData } from "./lut3dEngine";
import { computeHiDpiBackingSize, getEffectiveDpr } from "./hidpi";
import { computePass1Signature } from "./pass1Signature";
import { computeSourceHistogramFromImage } from "./previewImageCache";
import { bindPass1Uniforms, bindPass2Uniforms, createUniformScratch } from "./webglUniformBinders";
import { HISTOGRAM_FBO_HEIGHT, HISTOGRAM_FBO_WIDTH, WebglFboManager } from "./webglFboManager";
import { WebglMaskAtlasManager, maskUsesAtlas } from "./maskAtlasCache";
import { WebglProgramCache } from "./webglProgramCache";
import { WebglRetouchCache, isPrebakedRetouchSpot } from "./webglRetouchCache";
import { publishScopeReadbackFrame } from "../store/histogramChannel";
import {
  CpuImageInput,
  CpuRenderOptions,
  ResizeSurfaceState,
  computeHistogramFromCpuFallback,
  ensureResizeSurface2d,
  mountSiblingFallbackCanvas2d,
  normalizeDevelopRenderOptions,
  prepareCpuFallbackBuffers,
  rasterizeSampleBufferForEyedropper,
  renderCpu2dFrame,
  sampleAnalysisBuffer,
  samplePixelFromCpuFallback,
  sampleSourcePixelRgbFromData,
  unmountSiblingFallbackCanvas2d,
} from "./webglCpuFallback";

export {
  DECODED_IMAGE_CACHE_MAX_ENTRIES, DESKTOP_DECODED_IMAGE_CACHE_MAX_ENTRIES,
  MOBILE_DECODED_IMAGE_CACHE_MAX_ENTRIES, DecodedImageLruCache, clearDecodedImageCache,
  computeDataUrlCacheKey, computeSourceHistogramFromImage, loadCachedPreviewImage,
  loadImageFromDataUrl, peekCachedPreviewImage, previewImageLruCache,
  type CachedDecodedImage, type CachedPreviewImage,
} from "./previewImageCache";
export { renderEditedBlob, stampWatermarkOnCanvas } from "./blobExporter";
export { HISTOGRAM_FBO_HEIGHT, HISTOGRAM_FBO_WIDTH } from "./webglFboManager";

export type DevelopRenderOptions = CpuRenderOptions;

export interface DevelopRendererOptions {
  /**
   * Defer WebGL2 context acquisition & ResizeObserver attachment until first `setImage()` / `render()`.
   * Prevents idle overlays (e.g. ZoomRetinaTileOverlay in Fit mode) from holding a 2nd live WebGL2 context.
   */
  lazyInit?: boolean;
}

export interface TileSourceSubRect {
  sx: number;
  sy: number;
  sw: number;
  sh: number;
  /** Normalized full-source sub-rect `(sx/srcW, sy/srcH, sw/srcW, sh/srcH)` for Pass 1 `u_srcRect`. */
  srcRectX: number;
  srcRectY: number;
  srcRectW: number;
  srcRectH: number;
  /** True when computed via generalized non-affine / lens / spot-expanded inverse mapping. */
  isNonAffine: boolean;
  subCropX: number;
  subCropY: number;
  subCropW: number;
  subCropH: number;
  subRotW: number;
  subRotH: number;
}

export interface RenderTileOptions {
  fullSourceImage?: CpuImageInput | null;
  sourceWidth?: number;
  sourceHeight?: number;
  haloPx?: number;
  destTopDownRgba?: Uint8Array | Uint8ClampedArray;
  destRowStrideBytes?: number;
  destByteOffset?: number;
}

export interface RegionSourceMeta {
  cropX: number;
  cropY: number;
  cropW: number;
  cropH: number;
  fullW: number;
  fullH: number;
}

export interface ViewportRegionRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

const MAX_TILE_SLICE_CANVAS_PIXELS = 15_900_000;

const SPOT_RIM_DIRS: ReadonlyArray<readonly [number, number]> = [
  [1, 0],
  [Math.SQRT1_2, Math.SQRT1_2],
  [0, 1],
  [-Math.SQRT1_2, Math.SQRT1_2],
  [-1, 0],
  [-Math.SQRT1_2, -Math.SQRT1_2],
  [0, -1],
  [Math.SQRT1_2, -Math.SQRT1_2],
];

function clamp01(v: number): number {
  return v <= 0 ? 0 : v >= 1 ? 1 : v;
}

function clearBoundColorBuffer(gl: WebGL2RenderingContext): void {
  if (
    typeof gl.clearColor === "function" &&
    typeof gl.clear === "function" &&
    typeof gl.COLOR_BUFFER_BIT === "number"
  ) {
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
  }
}

function checkFatalFboDrawError(gl: WebGL2RenderingContext): boolean {
  if (typeof gl.getError !== "function") return false;
  const oom = typeof gl.OUT_OF_MEMORY === "number" ? gl.OUT_OF_MEMORY : 0x0505;
  const invalidFbo =
    typeof gl.INVALID_FRAMEBUFFER_OPERATION === "number"
      ? gl.INVALID_FRAMEBUFFER_OPERATION
      : 0x0506;
  let fatal = false;
  for (let i = 0; i < 8; i++) {
    const err = gl.getError();
    if (!err) break;
    if (err === oom || err === invalidFbo) fatal = true;
  }
  return fatal;
}

/**
 * Returns true strictly when Pass 1 Stage A is a pure axis-aligned affine transform
 * (crop + 90-degree rotation + flip, with zero straighten, perspective, optical lens, or spots).
 */
export function isPureAffineTilePass1(edits: EditSettings): boolean {
  return (
    Math.abs(edits.straighten) <= 1e-4 &&
    Math.abs(edits.perspectiveVertical) <= 1e-4 &&
    Math.abs(edits.perspectiveHorizontal) <= 1e-4 &&
    Math.abs(edits.lensDistortion) <= 1e-4 &&
    Math.abs(edits.lensDistortionK2) <= 1e-4 &&
    Math.abs(edits.lensChromaticAberration) <= 1e-4 &&
    Math.abs(edits.lensDefringe) <= 1e-4 &&
    Math.abs(edits.lensVignette) <= 1e-4 &&
    edits.spots.length === 0
  );
}

/**
 * Sprint Q5 (v0.80.3): Generalized conservative source-rect slicing supports BOTH pure affine
 * edits AND non-affine transforms (straighten, perspective H/V, Brown-Conrady lens distortion,
 * chromatic aberration, defringe, lens vignette) AND cross-tile heal/clone/remove/eye spots,
 * eliminating full 54 MP texture uploads and 8192px GPU downscaling during tiled export.
 */
export function canSliceSourceTextureForTile(_edits: EditSettings): boolean {
  return true;
}

/**
 * Computes the extra source-pixel sample radius required by v2 edge-gated axial defringe
 * (`0.0015 * max(srcW, srcH)` in `colorPassHelpers.glsl.ts`).
 */
export function getDefringeSourcePadPx(
  srcW: number,
  srcH: number,
  edits: EditSettings
): number {
  if (edits.lensDefringe <= 1e-4 || edits.processVersion <= 1) return 0;
  return Math.max(1, Math.floor(0.0015 * Math.max(srcW, srcH) + 0.5));
}

/**
 * Pure TypeScript mirror of Pass 1 GLSL Stage A.1 + A.2 inverse coordinate mapping:
 * maps a full-image post-crop UV `(pcU, pcV)` through crop -> perspective -> straighten ->
 * flip -> rotation -> Brown-Conrady lens distortion -> radial chromatic aberration,
 * returning every normalized full-source UV `(u, v) in [0, 1]^2` that the shader samples.
 */
export function mapPostCropUvToShaderSourceSamples(
  pcU: number,
  pcV: number,
  srcW: number,
  srcH: number,
  edits: EditSettings
): Array<[number, number]> {
  const [sU, sV] = mapOutputUvToSourceUv(clamp01(pcU), clamp01(pcV), srcW, srcH, edits, true);
  let wU = sU;
  let wV = sV;
  if (Math.abs(edits.lensDistortion) > 1e-4 || Math.abs(edits.lensDistortionK2) > 1e-4) {
    const imageAspect = srcH > 0 ? Math.max(srcW / srcH, 0.01) : 1.0;
    [wU, wV] = warpLensUvOptical(
      sU,
      sV,
      imageAspect,
      edits.lensDistortion,
      edits.lensDistortionK2,
      edits.lensConstrainCrop
    );
  }
  if (Math.abs(edits.lensChromaticAberration) > 1e-4) {
    const ca = (edits.lensChromaticAberration / 100.0) * 0.006;
    const rU = clamp01((wU - 0.5) * (1.0 + ca) + 0.5);
    const rV = clamp01((wV - 0.5) * (1.0 + ca) + 0.5);
    const bU = clamp01((wU - 0.5) * (1.0 - ca) + 0.5);
    const bV = clamp01((wV - 0.5) * (1.0 - ca) + 0.5);
    return [
      [wU, wV],
      [rU, rV],
      [bU, bV],
    ];
  }
  return [[wU, wV]];
}

/**
 * Exact circle-vs-AABB intersection test in aspect-corrected full post-crop UV space.
 * Matches the shader's `sqrt((dx * aspect)^2 + dy^2) < radius` gate in `colorPass.frag.ts`.
 */
export function doesSpotIntersectTile(
  spot: SpotRemoval,
  p1NormX: number,
  p1NormY: number,
  p1NormW: number,
  p1NormH: number,
  fullOutAspect: number
): boolean {
  if (!Number.isFinite(spot.radius) || spot.radius <= 0) return false;
  const cx = Math.max(p1NormX, Math.min(p1NormX + p1NormW, spot.targetX));
  const cy = Math.max(p1NormY, Math.min(p1NormY + p1NormH, spot.targetY));
  const dx = (cx - spot.targetX) * Math.max(fullOutAspect, 1e-4);
  const dy = cy - spot.targetY;
  return Math.hypot(dx, dy) < spot.radius + 1e-5;
}

/**
 * Pure TypeScript mirror of GLSL `toSourceTexUv`: converts a full-source normalized UV
 * into the sliced sub-texture's `[0, 1] x [0, 1]` UV coordinate space.
 */
export function mapFullSourceUvToSliceUv(
  fullSrcU: number,
  fullSrcV: number,
  sub: Pick<TileSourceSubRect, "srcRectX" | "srcRectY" | "srcRectW" | "srcRectH">
): [number, number] {
  if (sub.srcRectW <= 0 || sub.srcRectH <= 0) {
    return [fullSrcU, fullSrcV];
  }
  return [
    (fullSrcU - sub.srcRectX) / sub.srcRectW,
    (fullSrcV - sub.srcRectY) / sub.srcRectH,
  ];
}

/**
 * Computes the synthetic `u_cropRect` values passed with `u_applyCrop = 0` in tiled Pass 1 so
 * `colorPass.frag.ts`'s unchanged `postCropUv = (v_texCoord - u_cropRect.xy) / u_cropRect.zw`
 * evaluates to exact full-image post-crop UVs `p1NormXY + v_texCoord * p1NormWH`, preventing
 * cross-tile Heal/Clone/Remove spots from clamping to tile boundaries.
 */
export function computePass1TileCropRemap(
  p1NormX: number,
  p1NormY: number,
  p1NormW: number,
  p1NormH: number
): { cropX: number; cropY: number; cropW: number; cropH: number } {
  const safeW = Math.max(p1NormW, 1e-6);
  const safeH = Math.max(p1NormH, 1e-6);
  return {
    cropX: -p1NormX / safeW,
    cropY: -p1NormY / safeH,
    cropW: 1.0 / safeW,
    cropH: 1.0 / safeH,
  };
}

/**
 * Returns true when v2 Spatial DCP Dehaze is combined with downstream Pass-2 spatial
 * filters that sample `u_pass1Tex` neighborhoods (Clarity, Texture, Sharpness, Halation,
 * Denoise, or local mask Clarity/Sharpness). Running Dehaze in an intermediate Pass 1.5
 * ping-pong FBO guarantees downstream filters subtract post-Dehaze blur, eliminating
 * pre-vs-post Dehaze coupling artifacts and matching sequential TS/Rust 100%.
 */
export function needsDehazePingPong(edits: EditSettings, showBefore = false): boolean {
  if (showBefore || edits.processVersion < 2 || Math.abs(edits.dehaze) <= 1e-4) {
    return false;
  }
  return (
    Math.abs(edits.clarity) > 1e-4 ||
    Math.abs(edits.texture) > 1e-4 ||
    edits.sharpness > 1e-4 ||
    edits.halationAmount > 1e-4 ||
    edits.nrLuminance > 1e-4 ||
    edits.nrColor > 1e-4 ||
    edits.masks.some(
      (m) =>
        m.enabled &&
        (Math.abs(m.adjustments.clarity) > 1e-4 || m.adjustments.sharpness > 1e-4)
    )
  );
}

/**
 * Returns true when Noise Reduction (`nrLuminance > 0 || nrColor > 0`) is combined with
 * Sharpness (or local mask Clarity/Sharpness). Running Pass 2A up through Denoise into
 * a ping-pong FBO guarantees Stage F.3 Sharpness samples post-Denoise pixels instead of
 * re-injecting pre-Denoise noise spikes from `u_pass1Tex`, matching TS & Rust 100%.
 */
export function needsDenoiseSharpPingPong(edits: EditSettings, showBefore = false): boolean {
  if (showBefore) return false;
  if (edits.nrLuminance <= 1e-4 && edits.nrColor <= 1e-4) return false;
  return (
    edits.sharpness > 1e-4 ||
    edits.masks.some(
      (m) =>
        m.enabled &&
        (m.adjustments.sharpness > 1e-4 || Math.abs(m.adjustments.clarity) > 1e-4)
    )
  );
}

function buildPostDenoiseFinishEdits(edits: EditSettings): EditSettings {
  return {
    ...DEFAULT_EDIT_SETTINGS,
    processVersion: edits.processVersion,
    cropX: edits.cropX,
    cropY: edits.cropY,
    cropW: edits.cropW,
    cropH: edits.cropH,
    rotation: edits.rotation,
    flipH: edits.flipH,
    flipV: edits.flipV,
    straighten: edits.straighten,
    perspectiveVertical: edits.perspectiveVertical,
    perspectiveHorizontal: edits.perspectiveHorizontal,
    nrLuminance: edits.nrLuminance,
    sharpness: edits.sharpness,
    grainAmount: edits.grainAmount,
    grainSize: edits.grainSize,
    masks: edits.masks,
  };
}

function computePreDenoiseSignature(
  pass1Sig: string,
  edits: EditSettings,
  applyCrop: boolean
): string {
  return [
    pass1Sig,
    applyCrop ? 1 : 0,
    edits.dehaze,
    edits.clarity,
    edits.texture,
    edits.vignette,
    edits.splitHighlightHue,
    edits.splitHighlightSat,
    edits.splitMidtoneHue,
    edits.splitMidtoneSat,
    edits.splitShadowHue,
    edits.splitShadowSat,
    edits.splitBalance,
    edits.splitShadowLum,
    edits.splitMidtoneLum,
    edits.splitHighlightLum,
    edits.splitBlending,
    edits.lut3d.id ?? "",
    edits.lut3d.intensity,
    edits.halationAmount,
    edits.halationThreshold,
    edits.halationSpread,
    edits.nrLuminance,
    edits.nrColor,
    edits.nrDetail,
    edits.nrSmoothness,
    edits.nrNightMode ? 1 : 0,
  ].join("|");
}

export function computeTileHaloPx(
  edits: EditSettings,
  fullOutW: number,
  fullOutH: number
): number {
  const isV2 = edits.processVersion >= 2;
  let preSharpReach = 0;
  let postDenoiseReach = 0;
  const hasMaskClarity = edits.masks.some(
    (m) => m.enabled && Math.abs(m.adjustments.clarity) > 1e-4
  );
  const hasMaskSharp = edits.masks.some(
    (m) => m.enabled && m.adjustments.sharpness > 1e-4
  );
  const clarityReach = isV2
    ? getClarityRadiusV2(fullOutW, fullOutH)
    : getClarityRadius(fullOutW, fullOutH);
  if (Math.abs(edits.clarity) > 1e-4) {
    preSharpReach = Math.max(preSharpReach, clarityReach);
  }
  if (hasMaskClarity) {
    postDenoiseReach = Math.max(postDenoiseReach, clarityReach);
  }
  if (Math.abs(edits.texture) > 1e-4) {
    const texReach = isV2
      ? Math.max(getTextureRadiiV2(fullOutW, fullOutH)[1], getTextureRadii(fullOutW, fullOutH)[1])
      : getTextureRadii(fullOutW, fullOutH)[1];
    preSharpReach = Math.max(preSharpReach, texReach);
  }
  if (edits.sharpness > 1e-4 || hasMaskSharp) {
    const sharpReach = isV2
      ? getSharpnessRadiusV2(fullOutW, fullOutH)
      : Math.max(1, Math.round(0.001 * Math.max(fullOutW, fullOutH)));
    postDenoiseReach = Math.max(postDenoiseReach, sharpReach);
  }
  if (edits.nrLuminance > 1e-4 || edits.nrColor > 1e-4) {
    const nrRad = getDenoiseRadius(fullOutW, fullOutH);
    if (edits.nrNightMode) {
      const nightLumaReach = edits.nrLuminance > 1e-4 ? Math.max(5, 3 * nrRad) : 0;
      const nightColorReach =
        edits.nrColor > 1e-4
          ? Math.max(22, Math.round(nrRad * (2.2 + (edits.nrSmoothness ?? 50) / 28.0)))
          : 0;
      preSharpReach = Math.max(preSharpReach, nightLumaReach, nightColorReach);
    } else {
      preSharpReach = Math.max(preSharpReach, nrRad);
    }
  }
  if (edits.halationAmount > 1e-4) {
    const halationReach = isV2
      ? 1.15 * getHalationRadiusV2(fullOutW, fullOutH, edits.halationSpread)
      : 16;
    preSharpReach = Math.max(preSharpReach, halationReach);
  }
  const dehazeReach =
    isV2 && Math.abs(edits.dehaze) > 1e-4
      ? getDcpDehazeRadiusV2(fullOutW, fullOutH)
      : 0;
  let maxRadius: number;
  if (needsDenoiseSharpPingPong(edits, false)) {
    maxRadius = (dehazeReach > 0 ? dehazeReach : 0) + preSharpReach + postDenoiseReach;
  } else {
    const downstreamReach = Math.max(preSharpReach, postDenoiseReach);
    maxRadius =
      dehazeReach > 0 && downstreamReach > 0
        ? dehazeReach + downstreamReach
        : Math.max(dehazeReach, downstreamReach);
  }
  if (maxRadius <= 0) return 0;
  return Math.min(128, Math.ceil(maxRadius) + 2);
}

export function computeTileSourceSubRect(
  srcW: number,
  srcH: number,
  fullOutW: number,
  fullOutH: number,
  p1X: number,
  p1Y: number,
  p1W: number,
  p1H: number,
  edits: EditSettings,
  activeSpotsOverride?: readonly SpotRemoval[]
): TileSourceSubRect {
  const safeSrcW = Math.max(1, srcW);
  const safeSrcH = Math.max(1, srcH);
  const safeOutW = Math.max(1, fullOutW);
  const safeOutH = Math.max(1, fullOutH);

  const u0 = p1X / safeOutW;
  const u1 = (p1X + p1W) / safeOutW;
  const v0 = p1Y / safeOutH;
  const v1 = (p1Y + p1H) / safeOutH;
  const isSwap = edits.rotation === 90 || edits.rotation === 270;

  const spotsToCheck = activeSpotsOverride ?? edits.spots;
  const pureAffine = isPureAffineTilePass1(edits) && spotsToCheck.length === 0;

  if (pureAffine) {
    const cU0 = edits.cropX + u0 * edits.cropW;
    const cU1 = edits.cropX + u1 * edits.cropW;
    const cV0 = edits.cropY + v0 * edits.cropH;
    const cV1 = edits.cropY + v1 * edits.cropH;

    const invFlipRot = (rx: number, ry: number): [number, number] => {
      const fx = edits.flipH ? 1.0 - rx : rx;
      const fy = edits.flipV ? 1.0 - ry : ry;
      if (edits.rotation === 90) return [fy, 1.0 - fx];
      if (edits.rotation === 180) return [1.0 - fx, 1.0 - fy];
      if (edits.rotation === 270) return [1.0 - fy, fx];
      return [fx, fy];
    };

    const [sU0, sV0] = invFlipRot(cU0, cV0);
    const [sU1, sV1] = invFlipRot(cU1, cV1);

    const minSrcU = Math.min(sU0, sU1);
    const maxSrcU = Math.max(sU0, sU1);
    const minSrcV = Math.min(sV0, sV1);
    const maxSrcV = Math.max(sV0, sV1);

    const sx = Math.max(0, Math.floor(minSrcU * safeSrcW) - 2);
    const sy = Math.max(0, Math.floor(minSrcV * safeSrcH) - 2);
    const sx2 = Math.min(safeSrcW, Math.ceil(maxSrcU * safeSrcW) + 2);
    const sy2 = Math.min(safeSrcH, Math.ceil(maxSrcV * safeSrcH) + 2);
    const sw = Math.max(1, sx2 - sx);
    const sh = Math.max(1, sy2 - sy);

    const subU0 = (sU0 * safeSrcW - sx) / sw;
    const subV0 = (sV0 * safeSrcH - sy) / sh;
    const subU1 = (sU1 * safeSrcW - sx) / sw;
    const subV1 = (sV1 * safeSrcH - sy) / sh;

    const fwdRotFlip = (su: number, sv: number): [number, number] => {
      let fx = su;
      let fy = sv;
      if (edits.rotation === 90) {
        fx = 1.0 - sv;
        fy = su;
      } else if (edits.rotation === 180) {
        fx = 1.0 - su;
        fy = 1.0 - sv;
      } else if (edits.rotation === 270) {
        fx = sv;
        fy = 1.0 - su;
      }
      return [edits.flipH ? 1.0 - fx : fx, edits.flipV ? 1.0 - fy : fy];
    };

    const [rx0, ry0] = fwdRotFlip(subU0, subV0);
    const [rx1, ry1] = fwdRotFlip(subU1, subV1);

    return {
      sx,
      sy,
      sw,
      sh,
      srcRectX: sx / safeSrcW,
      srcRectY: sy / safeSrcH,
      srcRectW: sw / safeSrcW,
      srcRectH: sh / safeSrcH,
      isNonAffine: false,
      subCropX: rx0,
      subCropY: ry0,
      subCropW: rx1 - rx0,
      subCropH: ry1 - ry0,
      subRotW: isSwap ? sh : sw,
      subRotH: isSwap ? sw : sh,
    };
  }

  // Generalized conservative inverse-mapping bounding box for non-affine Stage A geometry,
  // optical lens distortion/CA/defringe, and cross-tile spot source/rim sampling.
  let minSrcU = 1.0;
  let maxSrcU = 0.0;
  let minSrcV = 1.0;
  let maxSrcV = 0.0;

  const includePostCropPoint = (pcU: number, pcV: number): void => {
    const samples = mapPostCropUvToShaderSourceSamples(pcU, pcV, safeSrcW, safeSrcH, edits);
    for (let k = 0; k < samples.length; k++) {
      const [su, sv] = samples[k];
      if (su < minSrcU) minSrcU = su;
      if (su > maxSrcU) maxSrcU = su;
      if (sv < minSrcV) minSrcV = sv;
      if (sv > maxSrcV) maxSrcV = sv;
    }
  };

  // 17x17 dense perimeter + interior grid guarantees curvature sagitta < 1px even at +/-100
  // Brown-Conrady k1+k2 distortion, +/-100 perspective, and +/-45 deg straighten.
  const GRID_STEPS = 16;
  const p1NormW = u1 - u0;
  const p1NormH = v1 - v0;
  for (let iy = 0; iy <= GRID_STEPS; iy++) {
    const pcV = v0 + (p1NormH * iy) / GRID_STEPS;
    for (let ix = 0; ix <= GRID_STEPS; ix++) {
      const pcU = u0 + (p1NormW * ix) / GRID_STEPS;
      includePostCropPoint(pcU, pcV);
    }
  }

  // Expand source bbox for every active spot whose target circle intersects this tile
  if (spotsToCheck.length > 0) {
    const fullOutAspect = safeOutW / safeOutH;
    const includePostCropPatch = (cx: number, cy: number, halfW: number, halfH: number): void => {
      const pu0 = clamp01(cx - halfW);
      const pu1 = clamp01(cx + halfW);
      const pv0 = clamp01(cy - halfH);
      const pv1 = clamp01(cy + halfH);
      for (let iy = 0; iy <= 4; iy++) {
        const pv = pv0 + ((pv1 - pv0) * iy) / 4;
        for (let ix = 0; ix <= 4; ix++) {
          const pu = pu0 + ((pu1 - pu0) * ix) / 4;
          includePostCropPoint(pu, pv);
        }
      }
      for (let d = 0; d < SPOT_RIM_DIRS.length; d++) {
        const [dx, dy] = SPOT_RIM_DIRS[d];
        includePostCropPoint(clamp01(cx + dx * halfW), clamp01(cy + dy * halfH));
      }
    };

    for (let i = 0; i < spotsToCheck.length; i++) {
      const spot = spotsToCheck[i];
      if (!doesSpotIntersectTile(spot, u0, v0, p1NormW, p1NormH, fullOutAspect)) {
        continue;
      }
      const rx = spot.radius / Math.max(fullOutAspect, 1e-4);
      const ry = spot.radius;
      if (spot.mode === "clone") {
        includePostCropPatch(spot.sourceX, spot.sourceY, rx, ry);
      } else if (spot.mode === "heal") {
        // Heal samples both source patch + 8-point rim at 1.05x radius around BOTH target and source
        includePostCropPatch(spot.sourceX, spot.sourceY, rx * 1.06, ry * 1.06);
        includePostCropPatch(spot.targetX, spot.targetY, rx * 1.06, ry * 1.06);
      } else if (spot.mode === "remove") {
        // GLSL fallback for remove samples 8-point surround rim at 1.18x radius around target
        includePostCropPatch(spot.targetX, spot.targetY, rx * 1.2, ry * 1.2);
      }
    }
  }

  if (minSrcU > maxSrcU) {
    minSrcU = 0;
    maxSrcU = 1;
  }
  if (minSrcV > maxSrcV) {
    minSrcV = 0;
    maxSrcV = 1;
  }

  const padPx = 6 + getDefringeSourcePadPx(safeSrcW, safeSrcH, edits);
  const sx = Math.max(0, Math.floor(minSrcU * safeSrcW) - padPx);
  const sy = Math.max(0, Math.floor(minSrcV * safeSrcH) - padPx);
  const sx2 = Math.min(safeSrcW, Math.ceil(maxSrcU * safeSrcW) + padPx);
  const sy2 = Math.min(safeSrcH, Math.ceil(maxSrcV * safeSrcH) + padPx);
  const sw = Math.max(1, sx2 - sx);
  const sh = Math.max(1, sy2 - sy);

  return {
    sx,
    sy,
    sw,
    sh,
    srcRectX: sx / safeSrcW,
    srcRectY: sy / safeSrcH,
    srcRectW: sw / safeSrcW,
    srcRectH: sh / safeSrcH,
    isNonAffine: true,
    subCropX: 0,
    subCropY: 0,
    subCropW: 1,
    subCropH: 1,
    subRotW: isSwap ? sh : sw,
    subRotH: isSwap ? sw : sh,
  };
}

export class DevelopRenderer {
  private canvas: HTMLCanvasElement;
  private gl: WebGL2RenderingContext | null = null;
  private ctx2d: CanvasRenderingContext2D | null = null;
  private fallbackCanvas: HTMLCanvasElement | null = null;
  private fallbackCtx2d: CanvasRenderingContext2D | null = null;
  private readonly fboManager = new WebglFboManager();
  private readonly maskAtlas = new WebglMaskAtlasManager();
  private readonly programCache = new WebglProgramCache();
  private readonly retouchCache = new WebglRetouchCache();
  private readonly uniformScratch = createUniformScratch();
  private readonly tileUniformLocCache = new WeakMap<
    WebGLProgram,
    {
      fboRect: WebGLUniformLocation | null;
      outRect: WebGLUniformLocation | null;
      tileSrcRect: WebGLUniformLocation | null;
    }
  >();
  private readonly pass1TileUniformLocCache = new WeakMap<
    WebGLProgram,
    {
      p1TileRect: WebGLUniformLocation | null;
      fullCropRect: WebGLUniformLocation | null;
      srcRect: WebGLUniformLocation | null;
      srcFullSize: WebGLUniformLocation | null;
    }
  >();
  private tileReadbackBuf: Uint8Array | null = null;

  private readonly resizeSurface: ResizeSurfaceState = { canvas: null, ctx: null };
  private sourceImageData: ImageData | null = null;
  private sourceSampleImageData: ImageData | null = null;
  private sourceAnalysisCache: {
    data: Uint8ClampedArray; width: number; height: number; maxW: number; maxH: number;
  } | null = null;
  private destImageData: ImageData | null = null;
  private unclipped2dBuffer: Uint8ClampedArray | null = null;
  private sourceHistogram: HistogramData | null = null;

  private contextLost = false;
  private initialized = false;
  private hasHistReadback = false;
  private sourceVersion = 0;
  private lastPass1Signature = "";
  private lastDehazeSignature = "";
  private lastDenoiseSignature = "";
  private pass1RenderCount = 0;
  private pass2RenderCount = 0;
  private cachedCssWidth = 0;
  private cachedCssHeight = 0;
  private hasMeasuredCssSize = false;
  private resizeObserver: ResizeObserver | null = null;
  private lastImageSource: CpuImageInput | null = null;
  private lastMaxDimension = 1600;
  private regionSrcRect: [number, number, number, number] | null = null;
  private regionSrcFullSize: [number, number] | null = null;
  private regionMeta: RegionSourceMeta | null = null;
  private lastRegionPass1: {
    p1X: number;
    p1Y: number;
    p1W: number;
    p1H: number;
    effectiveFullOutW: number;
    effectiveFullOutH: number;
    basePass1Sig: string;
  } | null = null;
  private lastRenderState: {
    edits: EditSettings; showBefore: boolean; splitPosition: number; options?: DevelopRenderOptions;
  } | null = null;
  private onModeChange?: (mode: "webgl2" | "canvas2d") => void;

  public mode: "webgl2" | "canvas2d" = "canvas2d";
  public imageWidth = 0;
  public imageHeight = 0;
  public renderWidth = 0;
  public renderHeight = 0;

  private readonly handleContextLost = (e: Event): void => {
    e.preventDefault();
    this.contextLost = true;
    this.clearGlHandleRefs(true);
    this.mode = "canvas2d";
    if (!this.ctx2d && !this.fallbackCtx2d) {
      const mounted = mountSiblingFallbackCanvas2d(this.canvas);
      if (mounted) {
        this.fallbackCanvas = mounted.canvas;
        this.fallbackCtx2d = mounted.ctx;
        // Hide the lost WebGL2 canvas surface (prevents pure-white filler bars on Windows WebView2)
        // while keeping opacity:0 so pointer/click/eyedropper events still target this.canvas.
        if (this.canvas.style) this.canvas.style.opacity = "0";
      }
    }
    this.prepareCpuFallbackFromLastImage();
    this.onModeChange?.("canvas2d");
    if (this.lastRenderState) {
      const { edits, showBefore, splitPosition, options } = this.lastRenderState;
      this.render(edits, showBefore, splitPosition, options);
    }
  };

  private readonly handleContextRestored = (): void => {
    this.contextLost = false;
    this.initWebGL2();
    if (this.gl && this.mode === "webgl2") {
      unmountSiblingFallbackCanvas2d(this.fallbackCanvas);
      this.fallbackCanvas = this.fallbackCtx2d = null;
      if (this.canvas.style) this.canvas.style.opacity = "";
      this.onModeChange?.("webgl2");
      if (this.lastImageSource) {
        this.setImage(this.lastImageSource, this.lastMaxDimension, this.sourceHistogram ?? undefined);
      }
      if (this.lastRenderState) {
        const { edits, showBefore, splitPosition, options } = this.lastRenderState;
        this.render(edits, showBefore, splitPosition, options);
      }
    }
  };

  constructor(
    canvas: HTMLCanvasElement,
    onModeChange?: (mode: "webgl2" | "canvas2d") => void,
    options?: DevelopRendererOptions
  ) {
    this.canvas = canvas;
    this.onModeChange = onModeChange;
    if (!options?.lazyInit) {
      this.ensureInitialized();
    }
  }

  private ensureInitialized(): void {
    if (this.initialized) return;
    this.initialized = true;
    if (typeof this.canvas.addEventListener === "function") {
      this.canvas.addEventListener("webglcontextlost", this.handleContextLost, false);
      this.canvas.addEventListener("webglcontextrestored", this.handleContextRestored, false);
    }
    if (typeof ResizeObserver !== "undefined" && typeof Element !== "undefined" && this.canvas instanceof Element) {
      this.resizeObserver = new ResizeObserver((entries) => {
        const entry = entries[entries.length - 1];
        if (!entry) return;
        this.cachedCssWidth = entry.contentRect.width;
        this.cachedCssHeight = entry.contentRect.height;
        this.hasMeasuredCssSize = true;
      });
      this.resizeObserver.observe(this.canvas);
    }
    this.initWebGL2();
    if (!this.gl) {
      this.ctx2d = this.canvas.getContext("2d", { willReadFrequently: true });
      this.mode = "canvas2d";
    }
  }

  public setOnModeChange(cb?: (mode: "webgl2" | "canvas2d") => void): void { this.onModeChange = cb; }
  public setOnHdrFboModeChange(cb?: (mode: HdrFboMode) => void): void { this.fboManager.setOnHdrFboModeChange(cb); }
  public getHdrFboMode(): HdrFboMode { return this.fboManager.getHdrFboMode(); }
  public isContextLost(): boolean { return this.contextLost || Boolean(this.gl && this.gl.isContextLost()); }
  public hasCompiledSpotShader(): boolean { return this.programCache.hasCompiledSpotShader(); }
  public hasCompiledNightDenoiseShader(): boolean { return this.programCache.hasCompiledNightDenoiseShader(); }
  public hasCompiledMaskShader(): boolean { return this.programCache.hasCompiledMaskShader(); }
  public hasCompiledBrushMaskShader(): boolean { return this.programCache.hasCompiledBrushMaskShader(); }
  public hasCompiledSoftProofShader(): boolean { return this.programCache.hasCompiledSoftProofShader(); }
  public hasCompiledDcpDehazeShader(): boolean { return this.programCache.hasCompiledDcpDehazeShader(); }
  public hasCompiledLut3dShader(): boolean { return this.programCache.hasCompiledLut3dShader(); }
  public hasCompiledHalationShader(): boolean { return this.programCache.hasCompiledHalationShader(); }
  public getCompiledPass2VariantCount(): number { return this.programCache.getCompiledPass2VariantCount(); }
  public getPass1RenderCount(): number { return this.pass1RenderCount; }
  public getPass2RenderCount(): number { return this.pass2RenderCount; }
  public getSourceHistogram(): HistogramData | null { return this.sourceHistogram; }
  public sampleSourcePixelAtUv(u: number, v: number): { r: number; g: number; b: number } | null { return this.sampleSourcePixelRgb(u, v); }

  private clearGlHandleRefs(notifyHdrChange = false): void {
    this.gl = null;
    this.hasHistReadback = false;
    this.lastPass1Signature = "";
    this.lastDehazeSignature = "";
    this.lastDenoiseSignature = "";
    this.lastRegionPass1 = null;
    this.sourceVersion += 1;
    this.uniformScratch.lastPointCurveSig = "";
    this.programCache.clearGlHandleRefs();
    this.maskAtlas.clearGlHandleRefs();
    this.fboManager.clearGlHandleRefs(notifyHdrChange);
  }

  private initWebGL2(): void {
    try {
      const gl = this.canvas.getContext("webgl2", {
        preserveDrawingBuffer: true, alpha: false, antialias: false,
        depth: false, stencil: false, powerPreference: "high-performance",
      });
      if (!gl || (typeof gl.isContextLost === "function" && gl.isContextLost())) return;
      if (!this.programCache.initBase(gl)) return;
      if (
        !this.fboManager.init(
          gl,
          this.uniformScratch.pointCurveLutBuffer,
          this.uniformScratch.pointCurveLutFloatBuffer
        )
      ) {
        this.programCache.dispose(gl);
        return;
      }
      this.gl = gl;
      this.uniformScratch.lastPointCurveSig = "";
      this.mode = "webgl2";
    } catch {
      this.clearGlHandleRefs(false);
      this.mode = "canvas2d";
    }
  }

  private prepareCpuFallbackFromLastImage(): void {
    const prepared = prepareCpuFallbackBuffers(
      this.lastImageSource, this.imageWidth, this.imageHeight, this.ctx2d ?? this.fallbackCtx2d
    );
    if (!prepared) return;
    this.sourceImageData = prepared.sourceImageData;
    if (prepared.destImageData) this.destImageData = prepared.destImageData;
    this.unclipped2dBuffer = prepared.unclipped2dBuffer;
  }

  public getMaxTextureSize(): number | null {
    if (!this.initialized) {
      this.ensureInitialized();
    }
    if (!this.gl || this.isContextLost() || typeof this.gl.getParameter !== "function") return null;
    const raw = Number(this.gl.getParameter(this.gl.MAX_TEXTURE_SIZE));
    return Number.isFinite(raw) && raw > 0 ? raw : null;
  }

  private getTileUniformLocations(
    gl: WebGL2RenderingContext,
    program: WebGLProgram
  ): {
    fboRect: WebGLUniformLocation | null;
    outRect: WebGLUniformLocation | null;
    tileSrcRect: WebGLUniformLocation | null;
  } {
    let entry = this.tileUniformLocCache.get(program);
    if (!entry) {
      entry = {
        fboRect: gl.getUniformLocation(program, "u_tileFboRect"),
        outRect: gl.getUniformLocation(program, "u_tileOutRect"),
        tileSrcRect: gl.getUniformLocation(program, "u_tileSrcRect"),
      };
      this.tileUniformLocCache.set(program, entry);
    }
    return entry;
  }

  private getPass1TileUniformLocations(
    gl: WebGL2RenderingContext,
    program: WebGLProgram
  ): {
    p1TileRect: WebGLUniformLocation | null;
    fullCropRect: WebGLUniformLocation | null;
    srcRect: WebGLUniformLocation | null;
    srcFullSize: WebGLUniformLocation | null;
  } {
    let entry = this.pass1TileUniformLocCache.get(program);
    if (!entry) {
      entry = {
        p1TileRect: gl.getUniformLocation(program, "u_p1TileRect"),
        fullCropRect: gl.getUniformLocation(program, "u_fullCropRect"),
        srcRect: gl.getUniformLocation(program, "u_srcRect"),
        srcFullSize: gl.getUniformLocation(program, "u_srcFullSize"),
      };
      this.pass1TileUniformLocCache.set(program, entry);
    }
    return entry;
  }

  private resolvePass2Program(
    gl: WebGL2RenderingContext, edits: EditSettings, showBefore: boolean, enableSoftProof: boolean,
    postCropAspect: number, skipDcpDehaze = false, skipDenoise = false
  ) {
    const needNightDenoise = !showBefore && !skipDenoise && edits.nrNightMode && (edits.nrLuminance > 0 || edits.nrColor > 0);
    const needMasks = !showBefore && edits.masks.length > 0;
    const needBrushMask = needMasks && edits.masks.some(maskUsesAtlas);
    const needDcpDehaze = !showBefore && !skipDcpDehaze && edits.processVersion >= 2 && Math.abs(edits.dehaze) > 1e-4;
    const resolvedLut = !showBefore && hasLut3dEdits(edits.lut3d) ? resolveLut3dData(edits.lut3d) : null;
    const lut3dTexture = resolvedLut ? this.fboManager.ensureLut3dTexture(gl, resolvedLut) : null;
    const maskAtlasTexture = needBrushMask ? this.maskAtlas.ensureAndSync(gl, edits.masks, postCropAspect) : null;
    const needHalation = !showBefore && edits.halationAmount > 1e-4;
    const pass2Base = this.programCache.getPass2Base()!;
    const activePass2 =
      this.programCache.getPass2Variant(
        gl, needNightDenoise, needMasks, enableSoftProof, needBrushMask, needDcpDehaze, Boolean(lut3dTexture), needHalation
      ) ?? pass2Base;
    return {
      activePass2,
      lut3dTexture,
      lut3dSize: resolvedLut?.size ?? 0,
      lut3dIntensity: resolvedLut ? edits.lut3d.intensity / 100 : 0,
      maskAtlasTexture,
    };
  }

  /**
   * Executes Pass 2A (Clarity -> Texture -> Vignette -> Split -> 3D LUT -> Halation -> Denoise)
   * into the ping-pong `denoiseFbo` so Pass 2B Stage F.3 Sharpness samples post-Denoise pixels.
   */
  private executePreSharpenDenoisePass(
    gl: WebGL2RenderingContext,
    inputTex: WebGLTexture,
    denoiseFbo: WebGLFramebuffer,
    edits: EditSettings,
    applyCrop: boolean,
    fboW: number,
    fboH: number,
    fullOutW: number,
    fullOutH: number,
    rotWidth: number,
    rotHeight: number,
    skipDcpDehaze: boolean,
    tileOutRect?: [number, number, number, number]
  ): boolean {
    const preEdits: EditSettings = {
      ...edits,
      sharpness: 0,
      grainAmount: 0,
      masks: [],
    };
    const postCropAspect = applyCrop
      ? fullOutW / Math.max(fullOutH, 1)
      : (fullOutW * Math.max(edits.cropW, 1e-4)) / Math.max(fullOutH * Math.max(edits.cropH, 1e-4), 1);
    const { activePass2, lut3dTexture, lut3dSize, lut3dIntensity } = this.resolvePass2Program(
      gl, preEdits, false, false, postCropAspect, skipDcpDehaze, false
    );
    // Bind input textures & unbind unused texture units BEFORE binding target FBO (zero feedback loops)
    bindPass2Uniforms({
      gl,
      program: activePass2.program,
      vao: this.fboManager.getVao(),
      pass1Tex: inputTex,
      sourceTexture: null,
      u2: activePass2.uniforms,
      scratch: this.uniformScratch,
      edits: preEdits,
      showBefore: false,
      activeSplit: -1,
      splitOrientation: "vertical",
      applyCrop,
      outW: fullOutW,
      outH: fullOutH,
      rotWidth,
      rotHeight,
      targetW: fullOutW,
      targetH: fullOutH,
      showShadowClipping: false,
      showHighlightClipping: false,
      highlightBlinkOverlay: false,
      clippingThresholdMode: "off",
      showMaskOverlay: false,
      activeMaskId: null,
      softProofMode: false,
      lut3dTexture,
      lut3dSize,
      lut3dIntensity,
      ditherEnabled: false,
      skipDcpDehaze,
      skipDenoise: false,
    });
    gl.uniform2f(activePass2.uniforms.u_fboTexelSize, 1.0 / Math.max(1, fboW), 1.0 / Math.max(1, fboH));
    const tileLocs = this.getTileUniformLocations(gl, activePass2.program);
    if (tileLocs.fboRect) gl.uniform4f(tileLocs.fboRect, 0, 0, 0, 0);
    if (tileLocs.outRect) {
      if (tileOutRect) {
        gl.uniform4f(tileLocs.outRect, tileOutRect[0], tileOutRect[1], tileOutRect[2], tileOutRect[3]);
      } else {
        gl.uniform4f(tileLocs.outRect, 0, 0, 0, 0);
      }
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, denoiseFbo);
    gl.viewport(0, 0, fboW, fboH);
    clearBoundColorBuffer(gl);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    if (tileOutRect && tileLocs.outRect) {
      gl.uniform4f(tileLocs.outRect, 0, 0, 0, 0);
    }
    return !checkFatalFboDrawError(gl);
  }

  /**
   * Executes Pass 1.5 (v2 DCP Dehaze only) from `pass1Tex` into the ping-pong `dehazeFbo`
   * so downstream Clarity/Texture/Sharpness/Halation/NR sample post-Dehaze neighborhoods.
   */
  private executeDehazePingPongPass(
    gl: WebGL2RenderingContext,
    pass1Tex: WebGLTexture,
    dehazeFbo: WebGLFramebuffer,
    fboW: number,
    fboH: number,
    fullOutW: number,
    fullOutH: number,
    dehazeAmount: number
  ): boolean {
    const dehazeProg =
      this.programCache.getPass2Variant(gl, false, false, false, false, true, false, false) ??
      this.programCache.getPass2Base()!;
    const dehazeOnlyEdits: EditSettings = {
      ...DEFAULT_EDIT_SETTINGS,
      processVersion: 2,
      dehaze: dehazeAmount,
    };
    // Bind input textures & unbind unused texture units BEFORE binding target FBO (zero feedback loops)
    bindPass2Uniforms({
      gl,
      program: dehazeProg.program,
      vao: this.fboManager.getVao(),
      pass1Tex,
      sourceTexture: null,
      u2: dehazeProg.uniforms,
      scratch: this.uniformScratch,
      edits: dehazeOnlyEdits,
      showBefore: false,
      activeSplit: -1,
      splitOrientation: "vertical",
      applyCrop: true,
      outW: fullOutW,
      outH: fullOutH,
      rotWidth: fullOutW,
      rotHeight: fullOutH,
      targetW: fullOutW,
      targetH: fullOutH,
      showShadowClipping: false,
      showHighlightClipping: false,
      highlightBlinkOverlay: false,
      clippingThresholdMode: "off",
      showMaskOverlay: false,
      activeMaskId: null,
      softProofMode: false,
      ditherEnabled: false,
    });
    gl.uniform2f(dehazeProg.uniforms.u_fboTexelSize, 1.0 / Math.max(1, fboW), 1.0 / Math.max(1, fboH));
    const tileLocs = this.getTileUniformLocations(gl, dehazeProg.program);
    if (tileLocs.fboRect) gl.uniform4f(tileLocs.fboRect, 0, 0, 0, 0);
    if (tileLocs.outRect) gl.uniform4f(tileLocs.outRect, 0, 0, 0, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, dehazeFbo);
    gl.viewport(0, 0, fboW, fboH);
    clearBoundColorBuffer(gl);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    return !checkFatalFboDrawError(gl);
  }

  public setImage(img: CpuImageInput, maxDimension = 1600, cachedSourceHistogram?: HistogramData | null): void {
    const naturalW = "naturalWidth" in img ? img.naturalWidth : img.width;
    const naturalH = "naturalHeight" in img ? img.naturalHeight : img.height;
    if (naturalW <= 0 || naturalH <= 0) return;

    if (!this.initialized) {
      this.ensureInitialized();
    }

    this.lastImageSource = img;
    this.lastMaxDimension = maxDimension;
    this.regionSrcRect = null;
    this.regionSrcFullSize = null;
    this.regionMeta = null;
    this.lastRegionPass1 = null;
    this.sourceSampleImageData = this.sourceAnalysisCache = null;
    this.hasHistReadback = false;
    this.sourceVersion += 1;
    this.lastPass1Signature = "";
    this.lastDehazeSignature = "";
    this.lastDenoiseSignature = "";
    this.fboManager.invalidatePass1();

    const maxTex = this.getMaxTextureSize();
    const effectiveMaxDim = maxTex ? Math.min(maxDimension, maxTex) : maxDimension;
    const scale = Math.min(1, effectiveMaxDim / Math.max(naturalW, naturalH));
    const targetW = Math.max(1, Math.round(naturalW * scale));
    const targetH = Math.max(1, Math.round(naturalH * scale));
    this.imageWidth = this.renderWidth = targetW;
    this.imageHeight = this.renderHeight = targetH;

    this.sourceHistogram =
      cachedSourceHistogram !== undefined ? cachedSourceHistogram : computeSourceHistogramFromImage(img);

    const sourceTexture = this.fboManager.getSourceTexture();
    if (this.gl && sourceTexture && !this.isContextLost()) {
      let uploadSource: TexImageSource = img;
      if (naturalW > targetW || naturalH > targetH) {
        const surface = ensureResizeSurface2d(this.resizeSurface, targetW, targetH);
        if (surface) {
          surface.ctx.clearRect(0, 0, targetW, targetH);
          surface.ctx.imageSmoothingEnabled = true;
          surface.ctx.imageSmoothingQuality = "high";
          surface.ctx.drawImage(img, 0, 0, targetW, targetH);
          uploadSource = surface.canvas;
        }
      }
      this.gl.viewport(0, 0, targetW, targetH);
      if (typeof this.gl.activeTexture === "function" && typeof this.gl.TEXTURE0 === "number") {
        this.gl.activeTexture(this.gl.TEXTURE0);
      }
      this.gl.bindTexture(this.gl.TEXTURE_2D, sourceTexture);
      this.gl.pixelStorei(this.gl.UNPACK_ALIGNMENT, 1);
      this.gl.texImage2D(this.gl.TEXTURE_2D, 0, this.gl.RGBA, this.gl.RGBA, this.gl.UNSIGNED_BYTE, uploadSource);
      this.retouchCache.invalidate();
    } else if (this.ctx2d || this.contextLost) {
      this.prepareCpuFallbackFromLastImage();
      if (!this.sourceHistogram && this.sourceImageData) {
        this.sourceHistogram = computeHistogramFromRgba(this.sourceImageData.data, 2);
      }
    }
  }

  /**
   * Uploads a decoded native-resolution sensor sub-region (`cropX, cropY, cropW, cropH` in
   * full-source `[0, 1]` UV coordinates of a `fullW × fullH` photo) ONCE into `sourceTexture`
   * for zero-upload 60 FPS live editing and panning via `renderViewportRegion()`.
   */
  public setRegionSource(
    img: HTMLImageElement | HTMLCanvasElement | ImageBitmap,
    meta: RegionSourceMeta
  ): void {
    const naturalW = "naturalWidth" in img ? img.naturalWidth : img.width;
    const naturalH = "naturalHeight" in img ? img.naturalHeight : img.height;
    if (
      naturalW <= 0 ||
      naturalH <= 0 ||
      !Number.isFinite(meta.cropW) ||
      !Number.isFinite(meta.cropH) ||
      meta.cropW <= 1e-6 ||
      meta.cropH <= 1e-6 ||
      meta.fullW <= 0 ||
      meta.fullH <= 0
    ) {
      return;
    }

    if (!this.initialized) {
      this.ensureInitialized();
    }

    const fullW = Math.max(1, Math.round(meta.fullW));
    const fullH = Math.max(1, Math.round(meta.fullH));
    // Defensive pixel->normalized conversion if a caller passes source pixel rects (> 1.0)
    const isPixelRect =
      meta.cropX > 1 || meta.cropY > 1 || meta.cropW > 1 || meta.cropH > 1;
    const rawCropX = isPixelRect ? meta.cropX / fullW : meta.cropX;
    const rawCropY = isPixelRect ? meta.cropY / fullH : meta.cropY;
    const rawCropW = isPixelRect ? meta.cropW / fullW : meta.cropW;
    const rawCropH = isPixelRect ? meta.cropH / fullH : meta.cropH;
    const cropX = clamp01(rawCropX);
    const cropY = clamp01(rawCropY);
    const cropW = Math.max(1e-5, Math.min(1 - cropX, rawCropW));
    const cropH = Math.max(1e-5, Math.min(1 - cropY, rawCropH));

    this.lastImageSource = img;
    this.regionSrcRect = [cropX, cropY, cropW, cropH];
    this.regionSrcFullSize = [fullW, fullH];
    this.regionMeta = { cropX, cropY, cropW, cropH, fullW, fullH };
    this.sourceSampleImageData = this.sourceAnalysisCache = null;
    this.hasHistReadback = false;
    this.sourceVersion += 1;
    this.lastPass1Signature = "";
    this.lastDehazeSignature = "";
    this.lastDenoiseSignature = "";
    this.lastRegionPass1 = null;
    this.fboManager.invalidatePass1();
    this.retouchCache.invalidate();

    const maxTex = this.getMaxTextureSize();
    const scale = maxTex && Math.max(naturalW, naturalH) > maxTex
      ? maxTex / Math.max(naturalW, naturalH)
      : 1;
    const targetW = Math.max(1, Math.round(naturalW * scale));
    const targetH = Math.max(1, Math.round(naturalH * scale));
    this.imageWidth = targetW;
    this.imageHeight = targetH;
    this.lastMaxDimension = Math.max(targetW, targetH);

    const sourceTexture = this.fboManager.getSourceTexture();
    if (this.gl && sourceTexture && !this.isContextLost()) {
      let uploadSource: TexImageSource = img;
      if (naturalW > targetW || naturalH > targetH) {
        const surface = ensureResizeSurface2d(this.resizeSurface, targetW, targetH);
        if (surface) {
          surface.ctx.clearRect(0, 0, targetW, targetH);
          surface.ctx.imageSmoothingEnabled = true;
          surface.ctx.imageSmoothingQuality = "high";
          surface.ctx.drawImage(img, 0, 0, targetW, targetH);
          uploadSource = surface.canvas;
        }
      }
      if (typeof this.gl.activeTexture === "function" && typeof this.gl.TEXTURE0 === "number") {
        this.gl.activeTexture(this.gl.TEXTURE0);
      }
      this.gl.bindTexture(this.gl.TEXTURE_2D, sourceTexture);
      this.gl.pixelStorei(this.gl.UNPACK_ALIGNMENT, 1);
      this.gl.texImage2D(
        this.gl.TEXTURE_2D,
        0,
        this.gl.RGBA,
        this.gl.RGBA,
        this.gl.UNSIGNED_BYTE,
        uploadSource
      );
    }
  }

  /**
   * Renders the visible post-crop viewport region `viewRectNorm` at live 60 FPS using the
   * region texture uploaded via `setRegionSource()`, preserving 1:1 native pixel density
   * at >= 100% zoom, 100% scale-invariant spatial filter radii from 1.05x to 800%,
   * full Pass-1 / Dehaze / Denoise FBO caching when scrubbing Pass-2 sliders, and
   * native Split Curtain + Highlight Blinkies via `u_tileSrcRect`.
   */
  public renderViewportRegion(
    rawEdits: EditSettings,
    viewRectNorm: ViewportRegionRect,
    canvasPxW: number,
    canvasPxH: number,
    showBefore = false,
    splitPosition: number | null = -1,
    options?: DevelopRenderOptions
  ): void {
    if (!this.regionSrcRect || !this.regionSrcFullSize || !this.regionMeta) return;
    if (this.imageWidth <= 0 || this.imageHeight <= 0) return;
    if (!this.initialized) {
      this.ensureInitialized();
    }

    const gl = this.gl;
    const pass1Base = this.programCache.getPass1Base();
    const pass2Base = this.programCache.getPass2Base();
    const sourceTexture = this.fboManager.getSourceTexture();
    const pass1Fbo = this.fboManager.getPass1Fbo();
    const pass1Tex = this.fboManager.getPass1Tex();
    if (!gl || this.isContextLost() || !pass1Base || !pass2Base || !sourceTexture || !pass1Fbo || !pass1Tex) {
      return;
    }

    const vx = clamp01(viewRectNorm.x);
    const vy = clamp01(viewRectNorm.y);
    const vw = Math.max(1e-5, Math.min(1 - vx, viewRectNorm.w));
    const vh = Math.max(1e-5, Math.min(1 - vy, viewRectNorm.h));

    const maxTex = this.getMaxTextureSize() ?? 4096;
    const targetCanvasW = Math.max(1, Math.min(maxTex, Math.round(canvasPxW)));
    const targetCanvasH = Math.max(1, Math.min(maxTex, Math.round(canvasPxH)));
    if (this.canvas.width !== targetCanvasW || this.canvas.height !== targetCanvasH) {
      this.canvas.width = targetCanvasW;
      this.canvas.height = targetCanvasH;
    }
    this.renderWidth = targetCanvasW;
    this.renderHeight = targetCanvasH;

    const edits = normalizeEditSettings(rawEdits);
    const normOpts = normalizeDevelopRenderOptions(options);
    const {
      showShadowClipping,
      showHighlightClipping,
      highlightBlinkOverlay,
      clippingThresholdMode,
      showMaskOverlay,
      activeMaskId,
      softProofMode,
      splitOrientation,
    } = normOpts;
    const numSplit = typeof splitPosition === "number" ? splitPosition : -1;
    const activeSplit = !showBefore && numSplit >= 0 && numSplit <= 1 ? numSplit : -1;
    const enableSoftProof = softProofMode && !showBefore;

    const [fullW, fullH] = this.regionSrcFullSize;
    const regionSrcRect = this.regionSrcRect;
    const fullNativeOut = getOutputDimensions(fullW, fullH, edits, true);
    const fullRotW = fullNativeOut.rotWidth;
    const fullRotH = fullNativeOut.rotHeight;

    const visNativeW = fullNativeOut.width * vw;
    const visNativeH = fullNativeOut.height * vh;
    let effectiveFullOutW: number;
    let effectiveFullOutH: number;
    if (visNativeW <= targetCanvasW && visNativeH <= targetCanvasH) {
      // >= 1:1 zoom: run Pass 1 at exact 1:1 native sensor pixel density
      effectiveFullOutW = fullNativeOut.width;
      effectiveFullOutH = fullNativeOut.height;
    } else {
      // Intermediate zoom: match canvas pixel density so spatial filter radii stay 100% scale-invariant
      const densityScale = Math.min(
        1.0,
        targetCanvasW / Math.max(1, visNativeW),
        targetCanvasH / Math.max(1, visNativeH)
      );
      effectiveFullOutW = Math.max(1, Math.round(fullNativeOut.width * densityScale));
      effectiveFullOutH = Math.max(1, Math.round(fullNativeOut.height * densityScale));
    }

    const computePass1RegionBounds = (outW: number, outH: number, haloOverride?: number) => {
      const halo = haloOverride ?? computeTileHaloPx(edits, outW, outH);
      const tX = Math.max(0, Math.min(outW - 1, Math.floor(vx * outW)));
      const tY = Math.max(0, Math.min(outH - 1, Math.floor(vy * outH)));
      const tR = Math.max(tX + 1, Math.min(outW, Math.ceil((vx + vw) * outW)));
      const tB = Math.max(tY + 1, Math.min(outH, Math.ceil((vy + vh) * outH)));
      const p1X = Math.max(0, tX - halo);
      const p1Y = Math.max(0, tY - halo);
      const p1R = Math.min(outW, tR + halo);
      const p1B = Math.min(outH, tB + halo);
      return {
        p1X,
        p1Y,
        p1W: Math.max(1, p1R - p1X),
        p1H: Math.max(1, p1B - p1Y),
      };
    };

    const requiredHalo = computeTileHaloPx(edits, effectiveFullOutW, effectiveFullOutH);
    const baselineHalo = Math.max(
      requiredHalo,
      Math.min(96, Math.ceil(Math.max(effectiveFullOutW, effectiveFullOutH) * 0.012) + 8)
    );
    let reqBounds = computePass1RegionBounds(effectiveFullOutW, effectiveFullOutH, requiredHalo);
    let bounds = computePass1RegionBounds(effectiveFullOutW, effectiveFullOutH, baselineHalo);
    if (Math.max(bounds.p1W, bounds.p1H) > maxTex) {
      const clampScale = (maxTex - 4) / Math.max(bounds.p1W, bounds.p1H);
      effectiveFullOutW = Math.max(1, Math.floor(effectiveFullOutW * clampScale));
      effectiveFullOutH = Math.max(1, Math.floor(effectiveFullOutH * clampScale));
      const clampedReqHalo = computeTileHaloPx(edits, effectiveFullOutW, effectiveFullOutH);
      reqBounds = computePass1RegionBounds(effectiveFullOutW, effectiveFullOutH, clampedReqHalo);
      bounds = computePass1RegionBounds(effectiveFullOutW, effectiveFullOutH, clampedReqHalo);
    }

    const basePass1Sig = computePass1Signature(
      this.sourceVersion,
      effectiveFullOutW,
      effectiveFullOutH,
      true,
      showBefore,
      edits
    );

    // Reuse already-cached Pass-1 FBO bounds whenever they cover the required halo & match Pass-1 edits
    // (guarantees 0 Pass-1 redraws when toggling/scrubbing Clarity, Texture, Sharpness, NR, Grain, Masks, Split!)
    const prevRegion = this.lastRegionPass1;
    if (
      prevRegion &&
      this.fboManager.hasValidPass1() &&
      prevRegion.effectiveFullOutW === effectiveFullOutW &&
      prevRegion.effectiveFullOutH === effectiveFullOutH &&
      prevRegion.basePass1Sig === basePass1Sig &&
      prevRegion.p1X <= reqBounds.p1X &&
      prevRegion.p1Y <= reqBounds.p1Y &&
      prevRegion.p1X + prevRegion.p1W >= reqBounds.p1X + reqBounds.p1W &&
      prevRegion.p1Y + prevRegion.p1H >= reqBounds.p1Y + reqBounds.p1H
    ) {
      bounds = {
        p1X: prevRegion.p1X,
        p1Y: prevRegion.p1Y,
        p1W: prevRegion.p1W,
        p1H: prevRegion.p1H,
      };
    }

    const { p1X, p1Y, p1W, p1H } = bounds;
    const p1NormX = p1X / effectiveFullOutW;
    const p1NormY = p1Y / effectiveFullOutH;
    const p1NormW = p1W / effectiveFullOutW;
    const p1NormH = p1H / effectiveFullOutH;

    const { prebakedRemove, textureChanged } = this.retouchCache.syncSourceTexture(
      gl,
      sourceTexture,
      this.lastImageSource,
      this.imageWidth,
      this.imageHeight,
      this.sourceVersion,
      edits,
      showBefore,
      this.regionMeta
    );
    const nonPrebakedSpots =
      prebakedRemove && edits.spots.some(isPrebakedRetouchSpot)
        ? edits.spots.filter((s) => !isPrebakedRetouchSpot(s))
        : edits.spots;
    const fullOutAspect = effectiveFullOutW / Math.max(effectiveFullOutH, 1);
    const activeSpots = nonPrebakedSpots.filter((s) =>
      doesSpotIntersectTile(s, p1NormX, p1NormY, p1NormW, p1NormH, fullOutAspect)
    );

    const tileCropRemap = computePass1TileCropRemap(p1NormX, p1NormY, p1NormW, p1NormH);
    const pass1Edits: EditSettings = {
      ...edits,
      cropX: tileCropRemap.cropX,
      cropY: tileCropRemap.cropY,
      cropW: tileCropRemap.cropW,
      cropH: tileCropRemap.cropH,
      spots: activeSpots,
    };

    const pass1Sig = `R|${p1X},${p1Y},${p1W},${p1H}|${basePass1Sig}`;
    const vao = this.fboManager.getVao();

    const runRegionPass1 = (): boolean => {
      const activePass1 =
        this.programCache.getPass1Variant(gl, !showBefore && pass1Edits.spots.length > 0) ?? pass1Base;
      bindPass1Uniforms({
        gl,
        program: activePass1.program,
        vao,
        sourceTexture,
        pointCurveLutTex: this.fboManager.getPointCurveLutTex(),
        pointCurveLutSize: this.fboManager.getPointCurveLutSize(),
        pointCurveLutIsFloat: this.fboManager.isPointCurveLutFloat(),
        u1: activePass1.uniforms,
        scratch: this.uniformScratch,
        edits: pass1Edits,
        showBefore,
        applyCrop: false,
        outW: p1W,
        outH: p1H,
        rotWidth: fullRotW,
        rotHeight: fullRotH,
      });
      const p1TileLocs = this.getPass1TileUniformLocations(gl, activePass1.program);
      if (p1TileLocs.p1TileRect) {
        gl.uniform4f(p1TileLocs.p1TileRect, p1NormX, p1NormY, p1NormW, p1NormH);
      }
      if (p1TileLocs.fullCropRect) {
        gl.uniform4f(p1TileLocs.fullCropRect, edits.cropX, edits.cropY, edits.cropW, edits.cropH);
      }
      if (p1TileLocs.srcRect) {
        gl.uniform4f(
          p1TileLocs.srcRect,
          regionSrcRect[0],
          regionSrcRect[1],
          regionSrcRect[2],
          regionSrcRect[3]
        );
      }
      if (p1TileLocs.srcFullSize) {
        gl.uniform2f(p1TileLocs.srcFullSize, fullW, fullH);
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, pass1Fbo);
      gl.viewport(0, 0, p1W, p1H);
      clearBoundColorBuffer(gl);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      // Reset Pass-1 tile uniforms so any subsequent full-frame render() stays pristine
      if (p1TileLocs.p1TileRect) gl.uniform4f(p1TileLocs.p1TileRect, 0, 0, 0, 0);
      if (p1TileLocs.fullCropRect) gl.uniform4f(p1TileLocs.fullCropRect, 0, 0, 1, 1);
      if (p1TileLocs.srcRect) gl.uniform4f(p1TileLocs.srcRect, 0, 0, 0, 0);
      if (p1TileLocs.srcFullSize) gl.uniform2f(p1TileLocs.srcFullSize, 0, 0);
      if (checkFatalFboDrawError(gl)) {
        return false;
      }
      this.fboManager.markPass1Valid();
      this.fboManager.invalidateDehaze();
      this.lastPass1Signature = pass1Sig;
      this.lastRegionPass1 = {
        p1X,
        p1Y,
        p1W,
        p1H,
        effectiveFullOutW,
        effectiveFullOutH,
        basePass1Sig,
      };
      this.pass1RenderCount += 1;
      return true;
    };

    const renderRegionPasses = (allowHdrRetry: boolean): boolean => {
      if (!this.fboManager.ensurePass1Size(gl, p1W, p1H)) return false;

      let pass1Updated = false;
      if (textureChanged || pass1Sig !== this.lastPass1Signature || !this.fboManager.hasValidPass1()) {
        if (!runRegionPass1()) {
          if (allowHdrRetry && this.fboManager.getHdrFboMode() === "rgba16f") {
            this.fboManager.downgradeHdrToRgba8(gl);
            this.lastPass1Signature = "";
            this.lastDehazeSignature = "";
            this.lastDenoiseSignature = "";
            return renderRegionPasses(false);
          }
          return false;
        }
        pass1Updated = true;
      }

      let activePass1Tex = pass1Tex;
      let skipDcpDehaze = false;
      let dehazeUpdated = false;
      if (needsDehazePingPong(edits, showBefore) && this.fboManager.ensureDehazeSize(gl, p1W, p1H)) {
        if (!this.fboManager.hasValidPass1()) {
          if (!runRegionPass1()) return false;
          pass1Updated = true;
        }
        const dehazeFbo = this.fboManager.getDehazeFbo();
        const dehazeTex = this.fboManager.getDehazeTex();
        if (dehazeFbo && dehazeTex) {
          const dehazeSig = `${pass1Sig}|${edits.dehaze}`;
          if (pass1Updated || dehazeSig !== this.lastDehazeSignature || !this.fboManager.hasValidDehaze()) {
            if (
              !this.executeDehazePingPongPass(
                gl,
                pass1Tex,
                dehazeFbo,
                p1W,
                p1H,
                effectiveFullOutW,
                effectiveFullOutH,
                edits.dehaze
              )
            ) {
              if (allowHdrRetry && this.fboManager.getHdrFboMode() === "rgba16f") {
                this.fboManager.downgradeHdrToRgba8(gl);
                this.lastPass1Signature = "";
                this.lastDehazeSignature = "";
                this.lastDenoiseSignature = "";
                return renderRegionPasses(false);
              }
              return false;
            }
            this.fboManager.markDehazeValid();
            this.fboManager.invalidateDenoise();
            this.lastDehazeSignature = dehazeSig;
            dehazeUpdated = true;
          }
          activePass1Tex = dehazeTex;
          skipDcpDehaze = true;
        }
      }

      let pass2Edits = edits;
      let skipDenoise = false;
      let forceDither = false;
      if (needsDenoiseSharpPingPong(edits, showBefore) && this.fboManager.ensureDenoiseSize(gl, p1W, p1H)) {
        if (!this.fboManager.hasValidPass1()) {
          if (!runRegionPass1()) return false;
          pass1Updated = true;
          if (skipDcpDehaze) {
            const dehazeFbo = this.fboManager.getDehazeFbo();
            const dehazeTex = this.fboManager.getDehazeTex();
            if (dehazeFbo && dehazeTex) {
              if (
                !this.executeDehazePingPongPass(
                  gl,
                  pass1Tex,
                  dehazeFbo,
                  p1W,
                  p1H,
                  effectiveFullOutW,
                  effectiveFullOutH,
                  edits.dehaze
                )
              ) {
                return false;
              }
              this.fboManager.markDehazeValid();
              this.fboManager.invalidateDenoise();
              this.lastDehazeSignature = `${pass1Sig}|${edits.dehaze}`;
              activePass1Tex = dehazeTex;
              dehazeUpdated = true;
            }
          }
        }
        const denoiseFbo = this.fboManager.getDenoiseFbo();
        const denoiseTex = this.fboManager.getDenoiseTex();
        if (denoiseFbo && denoiseTex) {
          const denoiseSig = computePreDenoiseSignature(pass1Sig, edits, true);
          if (
            pass1Updated ||
            dehazeUpdated ||
            denoiseSig !== this.lastDenoiseSignature ||
            !this.fboManager.hasValidDenoise()
          ) {
            if (
              !this.executePreSharpenDenoisePass(
                gl,
                activePass1Tex,
                denoiseFbo,
                edits,
                true,
                p1W,
                p1H,
                effectiveFullOutW,
                effectiveFullOutH,
                fullRotW,
                fullRotH,
                skipDcpDehaze,
                [p1NormX, p1NormY, p1NormW, p1NormH]
              )
            ) {
              if (allowHdrRetry && this.fboManager.getHdrFboMode() === "rgba16f") {
                this.fboManager.downgradeHdrToRgba8(gl);
                this.lastPass1Signature = "";
                this.lastDehazeSignature = "";
                this.lastDenoiseSignature = "";
                return renderRegionPasses(false);
              }
              return false;
            }
            this.fboManager.markDenoiseValid();
            this.lastDenoiseSignature = denoiseSig;
          }
          activePass1Tex = denoiseTex;
          pass2Edits = buildPostDenoiseFinishEdits(edits);
          skipDcpDehaze = true;
          skipDenoise = true;
          forceDither = hasToneOrColorEditsForDither(edits);
        }
      }

      const { activePass2, lut3dTexture, lut3dSize, lut3dIntensity, maskAtlasTexture } =
        this.resolvePass2Program(
          gl,
          pass2Edits,
          showBefore,
          enableSoftProof,
          fullOutAspect,
          skipDcpDehaze,
          skipDenoise
        );

      bindPass2Uniforms({
        gl,
        program: activePass2.program,
        vao,
        pass1Tex: activePass1Tex,
        sourceTexture,
        u2: activePass2.uniforms,
        scratch: this.uniformScratch,
        edits: pass2Edits,
        showBefore,
        activeSplit,
        splitOrientation,
        applyCrop: true,
        outW: effectiveFullOutW,
        outH: effectiveFullOutH,
        rotWidth: fullRotW,
        rotHeight: fullRotH,
        targetW: effectiveFullOutW,
        targetH: effectiveFullOutH,
        showShadowClipping,
        showHighlightClipping,
        highlightBlinkOverlay,
        clippingThresholdMode,
        showMaskOverlay,
        activeMaskId,
        softProofMode: enableSoftProof,
        lut3dTexture,
        lut3dSize,
        lut3dIntensity,
        maskAtlasTexture,
        forceDither,
        skipDcpDehaze,
        skipDenoise,
      });

      const fboX = clamp01((vx - p1NormX) / Math.max(1e-6, p1NormW));
      const fboW = Math.max(1e-6, Math.min(1 - fboX, vw / Math.max(1e-6, p1NormW)));
      const fboBottom = clamp01((p1NormY + p1NormH - (vy + vh)) / Math.max(1e-6, p1NormH));
      const fboH = Math.max(1e-6, Math.min(1 - fboBottom, vh / Math.max(1e-6, p1NormH)));

      gl.uniform2f(activePass2.uniforms.u_fboTexelSize, 1.0 / p1W, 1.0 / p1H);
      const tileLocs = this.getTileUniformLocations(gl, activePass2.program);
      if (tileLocs.fboRect) {
        gl.uniform4f(tileLocs.fboRect, fboX, fboBottom, fboW, fboH);
      }
      if (tileLocs.outRect) {
        gl.uniform4f(tileLocs.outRect, vx, vy, vw, vh);
      }
      if (tileLocs.tileSrcRect) {
        gl.uniform4f(
          tileLocs.tileSrcRect,
          regionSrcRect[0],
          regionSrcRect[1],
          regionSrcRect[2],
          regionSrcRect[3]
        );
      }

      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, gl.drawingBufferWidth || targetCanvasW, gl.drawingBufferHeight || targetCanvasH);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      this.pass2RenderCount += 1;

      // Reset tile & region uniforms so any subsequent full-frame render() is 100% unaffected
      if (tileLocs.fboRect) gl.uniform4f(tileLocs.fboRect, 0, 0, 0, 0);
      if (tileLocs.outRect) gl.uniform4f(tileLocs.outRect, 0, 0, 0, 0);
      if (tileLocs.tileSrcRect) gl.uniform4f(tileLocs.tileSrcRect, 0, 0, 0, 0);
      return true;
    };

    renderRegionPasses(true);
  }

  /**
   * Shrinks Pass-1 / Dehaze / Denoise FBOs, `sourceTexture`, and the canvas backing store
   * to `1×1` when returning to `"fit"` — freeing 100% of Tier-2 VRAM while keeping compiled
   * shader programs alive for instant re-entry on next zoom!
   */
  public releaseFbos(): void {
    const gl = this.gl;
    if (gl && !this.isContextLost()) {
      this.fboManager.ensurePass1Size(gl, 1, 1);
      if (this.fboManager.getDehazeTex()) {
        this.fboManager.ensureDehazeSize(gl, 1, 1);
      }
      if (this.fboManager.getDenoiseTex()) {
        this.fboManager.ensureDenoiseSize(gl, 1, 1);
      }
      const sourceTexture = this.fboManager.getSourceTexture();
      if (sourceTexture) {
        if (typeof gl.activeTexture === "function" && typeof gl.TEXTURE0 === "number") {
          gl.activeTexture(gl.TEXTURE0);
        }
        gl.bindTexture(gl.TEXTURE_2D, sourceTexture);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
        gl.bindTexture(gl.TEXTURE_2D, null);
      }
      this.fboManager.invalidatePass1();
    }
    this.retouchCache.invalidate();
    this.lastPass1Signature = "";
    this.lastDehazeSignature = "";
    this.lastDenoiseSignature = "";
    this.regionSrcRect = null;
    this.regionSrcFullSize = null;
    this.regionMeta = null;
    this.lastRegionPass1 = null;
    this.lastImageSource = null;
    this.imageWidth = 0;
    this.imageHeight = 0;
    this.renderWidth = 0;
    this.renderHeight = 0;
    if (this.canvas.width !== 1 || this.canvas.height !== 1) {
      this.canvas.width = 1;
      this.canvas.height = 1;
    }
    if (this.resizeSurface.canvas) {
      this.resizeSurface.canvas.width = 0;
      this.resizeSurface.canvas.height = 0;
    }
  }

  public getSourceAnalysisBuffer(
    maxW = 320,
    maxH = 240
  ): { data: Uint8ClampedArray; width: number; height: number } | null {
    const capW = Math.max(1, maxW | 0);
    const capH = Math.max(1, maxH | 0);
    if (this.sourceAnalysisCache?.maxW === capW && this.sourceAnalysisCache.maxH === capH) {
      const { data, width, height } = this.sourceAnalysisCache;
      return { data, width, height };
    }
    let sampled = sampleAnalysisBuffer(
      this.lastImageSource, this.sourceImageData, this.imageWidth, this.imageHeight, capW, capH
    );
    if (!sampled && this.gl && !this.isContextLost() && this.hasHistReadback) {
      // Zero-taint WebGL2 fallback: read upright top-down RGBA from Histogram FBO readback
      const buf = this.fboManager.getHistReadbackBuffer();
      const fw = HISTOGRAM_FBO_WIDTH;
      const fh = HISTOGRAM_FBO_HEIGHT;
      const flipped = new Uint8ClampedArray(fw * fh * 4);
      const rowBytes = fw * 4;
      for (let y = 0; y < fh; y++) {
        const srcOff = (fh - 1 - y) * rowBytes;
        flipped.set(buf.subarray(srcOff, srcOff + rowBytes), y * rowBytes);
      }
      sampled = { data: flipped, width: fw, height: fh };
    }
    if (!sampled) return null;
    this.sourceAnalysisCache = { ...sampled, maxW: capW, maxH: capH };
    return sampled;
  }

  public sampleSourcePixelRgb(normX: number, normY: number): { r: number; g: number; b: number } | null {
    if (!this.sourceImageData && !this.sourceSampleImageData) {
      this.sourceSampleImageData = rasterizeSampleBufferForEyedropper(
        this.lastImageSource, this.imageWidth, this.imageHeight
      );
    }
    return sampleSourcePixelRgbFromData(
      this.sourceImageData ?? this.sourceSampleImageData,
      normX, normY, this.imageWidth, this.imageHeight,
      this.lastRenderState?.edits ?? null,
      this.lastRenderState?.options?.applyCrop ?? true
    );
  }

  private computeBackingSize(outW: number, outH: number, dpr: number): { width: number; height: number } {
    // Offscreen export canvases (detached from DOM) must render at exact pixel dimensions —
    // never scale up by window.devicePixelRatio (which would 2x upscale crops or blow past iOS Safari's 16.7 MP limit).
    if (this.canvas.isConnected === false || dpr <= 1) return { width: outW, height: outH };
    if (!this.hasMeasuredCssSize && typeof this.canvas.getBoundingClientRect === "function") {
      const rect = this.canvas.getBoundingClientRect();
      this.cachedCssWidth = rect.width;
      this.cachedCssHeight = rect.height;
      this.hasMeasuredCssSize = true;
    }
    const maxTex = this.getMaxTextureSize();
    const rawMaxDim = Math.max(this.lastMaxDimension, outW, outH);
    const backingMaxDim = maxTex ? Math.min(maxTex, rawMaxDim) : rawMaxDim;
    const size = computeHiDpiBackingSize(
      outW,
      outH,
      this.cachedCssWidth,
      this.cachedCssHeight,
      dpr,
      backingMaxDim
    );
    if (Math.max(size.width, size.height) > backingMaxDim) {
      const s = backingMaxDim / Math.max(size.width, size.height);
      return { width: Math.max(1, Math.round(size.width * s)), height: Math.max(1, Math.round(size.height * s)) };
    }
    return size;
  }

  public syncHiDpiBackingSize(): void {
    if (!this.lastRenderState || this.imageWidth <= 0 || this.imageHeight <= 0) return;
    const dpr = getEffectiveDpr();
    if (dpr <= 1) return;
    if (!this.resizeObserver && typeof this.canvas.getBoundingClientRect === "function") {
      const rect = this.canvas.getBoundingClientRect();
      this.cachedCssWidth = rect.width;
      this.cachedCssHeight = rect.height;
      this.hasMeasuredCssSize = true;
    }
    const { edits, showBefore, splitPosition, options } = this.lastRenderState;
    const { width: outW, height: outH } = getOutputDimensions(
      this.imageWidth, this.imageHeight, edits, options?.applyCrop ?? true
    );
    const { width: backingW, height: backingH } = this.computeBackingSize(outW, outH, dpr);
    if (Math.abs(this.canvas.width - backingW) <= 2 && Math.abs(this.canvas.height - backingH) <= 2) return;
    this.render(edits, showBefore, splitPosition, options);
  }

  public render(
    rawEdits: EditSettings, showBefore = false, splitPosition = -1, options?: DevelopRenderOptions
  ): void {
    if (this.imageWidth <= 0 || this.imageHeight <= 0) return;
    if (!this.initialized) {
      this.ensureInitialized();
    }
    const edits = normalizeEditSettings(rawEdits);
    const normOpts = normalizeDevelopRenderOptions(options);
    this.lastRenderState = { edits, showBefore, splitPosition, options: normOpts };

    const {
      applyCrop, showShadowClipping, showHighlightClipping, highlightBlinkOverlay, clippingThresholdMode,
      showMaskOverlay, activeMaskId, softProofMode, splitOrientation,
    } = normOpts;
    const activeSplit = !showBefore && splitPosition >= 0 && splitPosition <= 1 ? splitPosition : -1;
    const { width: outW, height: outH, rotWidth, rotHeight } = getOutputDimensions(
      this.imageWidth, this.imageHeight, edits, applyCrop
    );
    const { width: backingW, height: backingH } = this.computeBackingSize(outW, outH, getEffectiveDpr());
    if (this.canvas.width !== backingW || this.canvas.height !== backingH) {
      this.canvas.width = backingW;
      this.canvas.height = backingH;
    }
    this.renderWidth = outW;
    this.renderHeight = outH;

    const pass1Base = this.programCache.getPass1Base();
    const pass2Base = this.programCache.getPass2Base();
    const sourceTexture = this.fboManager.getSourceTexture();
    const pass1Fbo = this.fboManager.getPass1Fbo();
    const pass1Tex = this.fboManager.getPass1Tex();
    const enableSoftProof = softProofMode && !showBefore && applyCrop;

    if (
      this.gl && !this.isContextLost() && pass1Base && pass2Base &&
      sourceTexture && pass1Fbo && pass1Tex &&
      this.fboManager.ensurePass1Size(this.gl, outW, outH)
    ) {
      const gl = this.gl;
      const vao = this.fboManager.getVao();
      const { prebakedRemove, textureChanged } = this.retouchCache.syncSourceTexture(
        gl, sourceTexture, this.lastImageSource, this.imageWidth, this.imageHeight,
        this.sourceVersion, edits, showBefore
      );
      const pass1Edits =
        prebakedRemove && edits.spots.some(isPrebakedRetouchSpot)
          ? { ...edits, spots: edits.spots.filter((s) => !isPrebakedRetouchSpot(s)) }
          : edits;
      const pass1Sig = computePass1Signature(this.sourceVersion, outW, outH, applyCrop, showBefore, edits);

      const runPass1 = (): boolean => {
        const activePass1 = this.programCache.getPass1Variant(gl, !showBefore && pass1Edits.spots.length > 0) ?? pass1Base;
        bindPass1Uniforms({
          gl, program: activePass1.program, vao, sourceTexture,
          pointCurveLutTex: this.fboManager.getPointCurveLutTex(),
          pointCurveLutSize: this.fboManager.getPointCurveLutSize(),
          pointCurveLutIsFloat: this.fboManager.isPointCurveLutFloat(),
          u1: activePass1.uniforms,
          scratch: this.uniformScratch, edits: pass1Edits, showBefore, applyCrop, outW, outH, rotWidth, rotHeight,
        });
        gl.bindFramebuffer(gl.FRAMEBUFFER, pass1Fbo);
        gl.viewport(0, 0, outW, outH);
        clearBoundColorBuffer(gl);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        if (checkFatalFboDrawError(gl)) {
          return false;
        }
        this.fboManager.markPass1Valid();
        this.fboManager.invalidateDehaze();
        this.lastPass1Signature = pass1Sig;
        this.pass1RenderCount += 1;
        return true;
      };

      const renderWebglPasses = (allowHdrRetry: boolean): boolean => {
        if (!this.fboManager.ensurePass1Size(gl, outW, outH)) return false;

        let pass1Updated = false;
        if (textureChanged || pass1Sig !== this.lastPass1Signature || !this.fboManager.hasValidPass1()) {
          if (!runPass1()) {
            if (allowHdrRetry && this.fboManager.getHdrFboMode() === "rgba16f") {
              this.fboManager.downgradeHdrToRgba8(gl);
              this.lastPass1Signature = "";
              this.lastDehazeSignature = "";
              this.lastDenoiseSignature = "";
              return renderWebglPasses(false);
            }
            return false;
          }
          pass1Updated = true;
        }

        let activePass1Tex = pass1Tex;
        let skipDcpDehaze = false;
        let dehazeUpdated = false;
        if (needsDehazePingPong(edits, showBefore) && this.fboManager.ensureDehazeSize(gl, outW, outH)) {
          // If ensureDehazeSize downgraded RGBA16F -> RGBA8, pass1Tex was re-allocated as RGBA8: re-run Pass 1 first!
          if (!this.fboManager.hasValidPass1()) {
            if (!runPass1()) return false;
            pass1Updated = true;
          }
          const dehazeFbo = this.fboManager.getDehazeFbo();
          const dehazeTex = this.fboManager.getDehazeTex();
          if (dehazeFbo && dehazeTex) {
            const dehazeSig = `${pass1Sig}|${edits.dehaze}`;
            if (pass1Updated || dehazeSig !== this.lastDehazeSignature || !this.fboManager.hasValidDehaze()) {
              if (!this.executeDehazePingPongPass(gl, pass1Tex, dehazeFbo, outW, outH, outW, outH, edits.dehaze)) {
                if (allowHdrRetry && this.fboManager.getHdrFboMode() === "rgba16f") {
                  this.fboManager.downgradeHdrToRgba8(gl);
                  this.lastPass1Signature = "";
                  this.lastDehazeSignature = "";
                  this.lastDenoiseSignature = "";
                  return renderWebglPasses(false);
                }
                return false;
              }
              this.fboManager.markDehazeValid();
              this.fboManager.invalidateDenoise();
              this.lastDehazeSignature = dehazeSig;
              dehazeUpdated = true;
            }
            activePass1Tex = dehazeTex;
            skipDcpDehaze = true;
          }
        }

        let pass2Edits = edits;
        let skipDenoise = false;
        let forceDither = false;
        if (needsDenoiseSharpPingPong(edits, showBefore) && this.fboManager.ensureDenoiseSize(gl, outW, outH)) {
          // If ensureDenoiseSize downgraded RGBA16F -> RGBA8, rebuild Pass 1 (and Dehaze if active) in RGBA8!
          if (!this.fboManager.hasValidPass1()) {
            if (!runPass1()) return false;
            pass1Updated = true;
            if (skipDcpDehaze) {
              const dehazeFbo = this.fboManager.getDehazeFbo();
              const dehazeTex = this.fboManager.getDehazeTex();
              if (dehazeFbo && dehazeTex) {
                if (!this.executeDehazePingPongPass(gl, pass1Tex, dehazeFbo, outW, outH, outW, outH, edits.dehaze)) {
                  return false;
                }
                this.fboManager.markDehazeValid();
                this.fboManager.invalidateDenoise();
                this.lastDehazeSignature = `${pass1Sig}|${edits.dehaze}`;
                activePass1Tex = dehazeTex;
                dehazeUpdated = true;
              }
            }
          }
          const denoiseFbo = this.fboManager.getDenoiseFbo();
          const denoiseTex = this.fboManager.getDenoiseTex();
          if (denoiseFbo && denoiseTex) {
            const denoiseSig = computePreDenoiseSignature(pass1Sig, edits, applyCrop);
            if (pass1Updated || dehazeUpdated || denoiseSig !== this.lastDenoiseSignature || !this.fboManager.hasValidDenoise()) {
              if (
                !this.executePreSharpenDenoisePass(
                  gl, activePass1Tex, denoiseFbo, edits, applyCrop,
                  outW, outH, outW, outH, rotWidth, rotHeight, skipDcpDehaze
                )
              ) {
                if (allowHdrRetry && this.fboManager.getHdrFboMode() === "rgba16f") {
                  this.fboManager.downgradeHdrToRgba8(gl);
                  this.lastPass1Signature = "";
                  this.lastDehazeSignature = "";
                  this.lastDenoiseSignature = "";
                  return renderWebglPasses(false);
                }
                return false;
              }
              this.fboManager.markDenoiseValid();
              this.lastDenoiseSignature = denoiseSig;
            }
            activePass1Tex = denoiseTex;
            pass2Edits = buildPostDenoiseFinishEdits(edits);
            skipDcpDehaze = true;
            skipDenoise = true;
            forceDither = hasToneOrColorEditsForDither(edits);
          }
        }

        const postCropAspect = applyCrop
          ? outW / Math.max(outH, 1)
          : (outW * Math.max(edits.cropW, 1e-4)) / Math.max(outH * Math.max(edits.cropH, 1e-4), 1);
        const { activePass2, lut3dTexture, lut3dSize, lut3dIntensity, maskAtlasTexture } = this.resolvePass2Program(
          gl, pass2Edits, showBefore, enableSoftProof, postCropAspect, skipDcpDehaze, skipDenoise
        );
        bindPass2Uniforms({
          gl, program: activePass2.program, vao, pass1Tex: activePass1Tex, sourceTexture, u2: activePass2.uniforms,
          scratch: this.uniformScratch, edits: pass2Edits, showBefore, activeSplit, splitOrientation, applyCrop,
          outW, outH, rotWidth, rotHeight, targetW: outW, targetH: outH, showShadowClipping, showHighlightClipping,
          highlightBlinkOverlay,
          clippingThresholdMode, showMaskOverlay, activeMaskId, softProofMode: enableSoftProof,
          lut3dTexture, lut3dSize, lut3dIntensity, maskAtlasTexture, forceDither, skipDcpDehaze, skipDenoise,
        });
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.viewport(0, 0, gl.drawingBufferWidth || backingW, gl.drawingBufferHeight || backingH);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        this.pass2RenderCount += 1;
        return true;
      };

      if (renderWebglPasses(true)) {
        return;
      }
    }

    if (!this.sourceImageData) {
      this.prepareCpuFallbackFromLastImage();
    }
    if (!this.sourceImageData) return;
    const cpuResult = renderCpu2dFrame({
      sourceImageData: this.sourceImageData, imageWidth: this.imageWidth, imageHeight: this.imageHeight,
      outW, outH, backingW, backingH, edits, showBefore, activeSplit, splitOrientation, applyCrop,
      showShadowClipping, showHighlightClipping, highlightBlinkOverlay, clippingThresholdMode, showMaskOverlay, activeMaskId,
      enableSoftProof, active2d: this.ctx2d ?? this.fallbackCtx2d,
      targetCanvas: this.ctx2d ? this.canvas : this.fallbackCanvas,
      unclipped2dBuffer: this.unclipped2dBuffer, destImageData: this.destImageData,
      resizeSurface: this.resizeSurface,
    });
    this.unclipped2dBuffer = cpuResult.unclipped2dBuffer;
    this.destImageData = cpuResult.destImageData;
  }

  public computeHistogram(): HistogramData | null {
    const w = this.renderWidth || this.imageWidth;
    const h = this.renderHeight || this.imageHeight;
    if (w <= 0 || h <= 0) return null;

    const pass2Base = this.programCache.getPass2Base();
    const pass1Tex = this.fboManager.getPass1Tex();
    const histFbo = this.fboManager.getHistFbo();
    if (this.gl && !this.isContextLost() && pass2Base && pass1Tex && histFbo && this.lastRenderState) {
      const gl = this.gl;
      const { edits, showBefore, splitPosition, options } = this.lastRenderState;
      const activeSplit = !showBefore && splitPosition >= 0 && splitPosition <= 1 ? splitPosition : -1;
      const applyCropHist = options?.applyCrop ?? true;
      const histAspect = applyCropHist
        ? w / Math.max(h, 1)
        : (w * Math.max(edits.cropW, 1e-4)) / Math.max(h * Math.max(edits.cropH, 1e-4), 1);
      const useDenoiseHistTex =
        needsDenoiseSharpPingPong(edits, showBefore) &&
        this.fboManager.hasValidDenoise() &&
        Boolean(this.fboManager.getDenoiseTex());
      const useDehazeHistTex =
        !useDenoiseHistTex &&
        needsDehazePingPong(edits, showBefore) &&
        this.fboManager.hasValidDehaze() &&
        Boolean(this.fboManager.getDehazeTex());
      const histInputTex = useDenoiseHistTex
        ? this.fboManager.getDenoiseTex()!
        : useDehazeHistTex
          ? this.fboManager.getDehazeTex()!
          : pass1Tex;
      const histEdits = useDenoiseHistTex ? buildPostDenoiseFinishEdits(edits) : edits;
      const histSkipDehaze = useDenoiseHistTex || useDehazeHistTex;
      const { activePass2, lut3dTexture, lut3dSize, lut3dIntensity, maskAtlasTexture } = this.resolvePass2Program(
        gl, histEdits, showBefore, false, histAspect, histSkipDehaze, useDenoiseHistTex
      );
      const readback = this.fboManager.getHistReadbackBuffer();
      const { rotWidth, rotHeight } = getOutputDimensions(
        this.imageWidth, this.imageHeight, edits, applyCropHist
      );
      bindPass2Uniforms({
        gl, program: activePass2.program, vao: this.fboManager.getVao(), pass1Tex: histInputTex,
        sourceTexture: this.fboManager.getSourceTexture(), u2: activePass2.uniforms,
        scratch: this.uniformScratch, edits: histEdits, showBefore, activeSplit,
        splitOrientation: options?.splitOrientation ?? "vertical", applyCrop: applyCropHist,
        outW: w, outH: h, rotWidth, rotHeight, targetW: HISTOGRAM_FBO_WIDTH, targetH: HISTOGRAM_FBO_HEIGHT,
        showShadowClipping: false, showHighlightClipping: false, clippingThresholdMode: "off",
        showMaskOverlay: false, activeMaskId: null, softProofMode: false,
        lut3dTexture, lut3dSize, lut3dIntensity, maskAtlasTexture, ditherEnabled: false,
        skipDcpDehaze: histSkipDehaze, skipDenoise: useDenoiseHistTex,
      });
      gl.bindFramebuffer(gl.FRAMEBUFFER, histFbo);
      gl.viewport(0, 0, HISTOGRAM_FBO_WIDTH, HISTOGRAM_FBO_HEIGHT);
      clearBoundColorBuffer(gl);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.readPixels(0, 0, HISTOGRAM_FBO_WIDTH, HISTOGRAM_FBO_HEIGHT, gl.RGBA, gl.UNSIGNED_BYTE, readback);
      this.hasHistReadback = true;
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(
        0,
        0,
        gl.drawingBufferWidth || this.canvas.width || w,
        gl.drawingBufferHeight || this.canvas.height || h
      );
      publishScopeReadbackFrame(readback, HISTOGRAM_FBO_WIDTH, HISTOGRAM_FBO_HEIGHT);
      return computeHistogramFromRgba(readback, 1);
    }

    return computeHistogramFromCpuFallback(this.unclipped2dBuffer ?? this.destImageData?.data, w, h);
  }

  /**
   * Renders an exact output sub-rectangle `[tileX, tileY, tileW, tileH]` of a full-resolution
   * `fullOutW x fullOutH` edited image onto a small `tileW x tileH` WebGL2 canvas.
   *
   * - Pass 1 FBO is sized strictly to `(tileW + 2*halo) x (tileH + 2*halo)` (~2-4 MB VRAM vs 432 MB!).
   * - When `options.fullSourceImage` is provided and edits are affine in Pass 1, uploads ONLY the
   *   exact source sub-region needed for the tile (bypassing `MAX_TEXTURE_SIZE` caps with 0 downscale
   *   and keeping peak mobile VRAM under ~10 MB even on 54 MP 9000x6000 images).
   * - Automatically flips `gl.readPixels` rows into top-down order when `destTopDownRgba` is supplied.
   */
  public renderTile(
    rawEdits: EditSettings,
    fullOutW: number,
    fullOutH: number,
    tileX: number,
    tileY: number,
    tileW: number,
    tileH: number,
    options?: RenderTileOptions
  ): boolean {
    if (tileW <= 0 || tileH <= 0 || fullOutW <= 0 || fullOutH <= 0) return false;
    if (!this.initialized) {
      this.ensureInitialized();
    }
    const gl = this.gl;
    const pass1Base = this.programCache.getPass1Base();
    const pass2Base = this.programCache.getPass2Base();
    const sourceTexture = this.fboManager.getSourceTexture();
    const pass1Fbo = this.fboManager.getPass1Fbo();
    const pass1Tex = this.fboManager.getPass1Tex();
    if (!gl || this.isContextLost() || !pass1Base || !pass2Base || !sourceTexture || !pass1Fbo || !pass1Tex) {
      return false;
    }

    const edits = normalizeEditSettings(rawEdits);
    const halo = options?.haloPx ?? computeTileHaloPx(edits, fullOutW, fullOutH);
    const p1X = Math.max(0, tileX - halo);
    const p1Y = Math.max(0, tileY - halo);
    const p1Right = Math.min(fullOutW, tileX + tileW + halo);
    const p1Bottom = Math.min(fullOutH, tileY + tileH + halo);
    const p1W = Math.max(1, p1Right - p1X);
    const p1H = Math.max(1, p1Bottom - p1Y);
    const haloL = tileX - p1X;
    const haloB = p1Bottom - (tileY + tileH);

    if (this.canvas.width !== tileW || this.canvas.height !== tileH) {
      this.canvas.width = tileW;
      this.canvas.height = tileH;
    }
    if (!this.fboManager.ensurePass1Size(gl, p1W, p1H)) {
      return false;
    }

    const srcImg = options?.fullSourceImage ?? null;
    const srcW =
      options?.sourceWidth ??
      (srcImg ? ("naturalWidth" in srcImg ? srcImg.naturalWidth : srcImg.width) : this.imageWidth);
    const srcH =
      options?.sourceHeight ??
      (srcImg ? ("naturalHeight" in srcImg ? srcImg.naturalHeight : srcImg.height) : this.imageHeight);
    const useSubSlice = Boolean(srcImg && srcW > 0 && srcH > 0 && canSliceSourceTextureForTile(edits));

    const { rotWidth: fullRotW, rotHeight: fullRotH } = getOutputDimensions(
      Math.max(1, srcW),
      Math.max(1, srcH),
      edits,
      true
    );

    const p1NormX = p1X / fullOutW;
    const p1NormY = p1Y / fullOutH;
    const p1NormW = p1W / fullOutW;
    const p1NormH = p1H / fullOutH;
    const fullOutAspect = fullOutW / Math.max(fullOutH, 1);

    let activeSpots: SpotRemoval[] = edits.spots;
    let sliceSrcRect: [number, number, number, number] = [0, 0, 0, 0];
    let sliceSrcFullSize: [number, number] = [0, 0];

    if (useSubSlice && srcImg) {
      const hasRemoveSpot = edits.spots.some(isPrebakedRetouchSpot);
      const prebakedRemove = hasRemoveSpot
        ? this.retouchCache.prepareRemoveSpotRois(
            srcImg,
            srcW,
            srcH,
            this.sourceVersion,
            edits,
            false
          )
        : false;
      activeSpots = prebakedRemove
        ? edits.spots.filter((s) => !isPrebakedRetouchSpot(s))
        : edits.spots;
      const tileIntersectingSpots = activeSpots.filter((s) =>
        doesSpotIntersectTile(s, p1NormX, p1NormY, p1NormW, p1NormH, fullOutAspect)
      );
      activeSpots = tileIntersectingSpots;

      const sub = computeTileSourceSubRect(
        srcW,
        srcH,
        fullOutW,
        fullOutH,
        p1X,
        p1Y,
        p1W,
        p1H,
        edits,
        tileIntersectingSpots
      );
      const maxTex = this.getMaxTextureSize();
      const isSwap = edits.rotation === 90 || edits.rotation === 270;
      const srcCropSpanW = srcW * (isSwap ? edits.cropH : edits.cropW);
      const srcCropSpanH = srcH * (isSwap ? edits.cropW : edits.cropH);
      const outSpanW = isSwap ? fullOutH : fullOutW;
      const outSpanH = isSwap ? fullOutW : fullOutH;
      const exportDownscaleX = srcCropSpanW / Math.max(1, outSpanW);
      const exportDownscaleY = srcCropSpanH / Math.max(1, outSpanH);

      let drawW = sub.sw;
      let drawH = sub.sh;
      if (exportDownscaleX > 2.0) {
        drawW = Math.max(1, Math.round(sub.sw * (2.0 / exportDownscaleX)));
      }
      if (exportDownscaleY > 2.0) {
        drawH = Math.max(1, Math.round(sub.sh * (2.0 / exportDownscaleY)));
      }
      if (maxTex && Math.max(drawW, drawH) > maxTex) {
        const s = maxTex / Math.max(drawW, drawH);
        drawW = Math.max(1, Math.round(drawW * s));
        drawH = Math.max(1, Math.round(drawH * s));
      }
      if (drawW * drawH > MAX_TILE_SLICE_CANVAS_PIXELS) {
        const s = Math.sqrt(MAX_TILE_SLICE_CANVAS_PIXELS / (drawW * drawH));
        drawW = Math.max(1, Math.floor(drawW * s));
        drawH = Math.max(1, Math.floor(drawH * s));
      }
      const surface = ensureResizeSurface2d(this.resizeSurface, drawW, drawH);
      if (!surface) return false;
      surface.ctx.clearRect(0, 0, drawW, drawH);
      surface.ctx.imageSmoothingEnabled = true;
      surface.ctx.imageSmoothingQuality = "high";
      surface.ctx.drawImage(srcImg, sub.sx, sub.sy, sub.sw, sub.sh, 0, 0, drawW, drawH);
      if (prebakedRemove) {
        this.retouchCache.compositePreparedRoisOntoSlice(
          surface.ctx,
          sub.sx,
          sub.sy,
          sub.sw,
          sub.sh,
          drawW,
          drawH
        );
      }
      if (typeof gl.activeTexture === "function" && typeof gl.TEXTURE0 === "number") {
        gl.activeTexture(gl.TEXTURE0);
      }
      gl.bindTexture(gl.TEXTURE_2D, sourceTexture);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, surface.canvas);

      sliceSrcRect = [sub.srcRectX, sub.srcRectY, sub.srcRectW, sub.srcRectH];
      sliceSrcFullSize = [srcW, srcH];
    } else {
      const { prebakedRemove } = this.retouchCache.syncSourceTexture(
        gl,
        sourceTexture,
        this.lastImageSource,
        this.imageWidth,
        this.imageHeight,
        this.sourceVersion,
        edits,
        false
      );
      const nonRemoveSpots =
        prebakedRemove && edits.spots.some(isPrebakedRetouchSpot)
          ? edits.spots.filter((s) => !isPrebakedRetouchSpot(s))
          : edits.spots;
      activeSpots = nonRemoveSpots.filter((s) =>
        doesSpotIntersectTile(s, p1NormX, p1NormY, p1NormW, p1NormH, fullOutAspect)
      );
    }

    // Unified Pass 1 tile coordinate mapping:
    // Pass `applyCrop = false` with `u_cropRect = computePass1TileCropRemap(...)` so
    // `colorPass.frag.ts` evaluates `postCropUv` in exact full-image [0, 1] coordinates
    // (eliminating cross-tile spot clamping), while `u_p1TileRect`, `u_fullCropRect`, and
    // `u_srcRect` map both primary pixels and cross-tile spot samples cleanly into the slice.
    const tileCropRemap = computePass1TileCropRemap(p1NormX, p1NormY, p1NormW, p1NormH);
    const pass1Edits: EditSettings = {
      ...edits,
      cropX: tileCropRemap.cropX,
      cropY: tileCropRemap.cropY,
      cropW: tileCropRemap.cropW,
      cropH: tileCropRemap.cropH,
      spots: activeSpots,
    };

    const vao = this.fboManager.getVao();
    const runTilePass1 = (): boolean => {
      const activePass1 = this.programCache.getPass1Variant(gl, pass1Edits.spots.length > 0) ?? pass1Base;
      bindPass1Uniforms({
        gl,
        program: activePass1.program,
        vao,
        sourceTexture,
        pointCurveLutTex: this.fboManager.getPointCurveLutTex(),
        pointCurveLutSize: this.fboManager.getPointCurveLutSize(),
        pointCurveLutIsFloat: this.fboManager.isPointCurveLutFloat(),
        u1: activePass1.uniforms,
        scratch: this.uniformScratch,
        edits: pass1Edits,
        showBefore: false,
        applyCrop: false,
        outW: p1W,
        outH: p1H,
        rotWidth: fullRotW,
        rotHeight: fullRotH,
      });
      const p1TileLocs = this.getPass1TileUniformLocations(gl, activePass1.program);
      if (p1TileLocs.p1TileRect) {
        gl.uniform4f(p1TileLocs.p1TileRect, p1NormX, p1NormY, p1NormW, p1NormH);
      }
      if (p1TileLocs.fullCropRect) {
        gl.uniform4f(p1TileLocs.fullCropRect, edits.cropX, edits.cropY, edits.cropW, edits.cropH);
      }
      if (p1TileLocs.srcRect) {
        gl.uniform4f(
          p1TileLocs.srcRect,
          sliceSrcRect[0],
          sliceSrcRect[1],
          sliceSrcRect[2],
          sliceSrcRect[3]
        );
      }
      if (p1TileLocs.srcFullSize) {
        gl.uniform2f(p1TileLocs.srcFullSize, sliceSrcFullSize[0], sliceSrcFullSize[1]);
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, pass1Fbo);
      gl.viewport(0, 0, p1W, p1H);
      clearBoundColorBuffer(gl);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      // Reset Pass 1 tile uniforms so any subsequent full-frame render() stays pristine
      if (p1TileLocs.p1TileRect) gl.uniform4f(p1TileLocs.p1TileRect, 0, 0, 0, 0);
      if (p1TileLocs.fullCropRect) gl.uniform4f(p1TileLocs.fullCropRect, 0, 0, 1, 1);
      if (p1TileLocs.srcRect) gl.uniform4f(p1TileLocs.srcRect, 0, 0, 0, 0);
      if (p1TileLocs.srcFullSize) gl.uniform2f(p1TileLocs.srcFullSize, 0, 0);
      this.fboManager.invalidatePass1();
      this.lastPass1Signature = "";
      this.lastDehazeSignature = "";
      this.lastDenoiseSignature = "";
      this.pass1RenderCount += 1;
      return !checkFatalFboDrawError(gl);
    };

    if (!runTilePass1()) {
      if (this.fboManager.getHdrFboMode() === "rgba16f") {
        this.fboManager.downgradeHdrToRgba8(gl);
        if (!this.fboManager.ensurePass1Size(gl, p1W, p1H) || !runTilePass1()) {
          return false;
        }
      } else {
        return false;
      }
    }

    let tilePass1Tex = pass1Tex;
    let skipTileDehaze = false;
    if (needsDehazePingPong(edits, false)) {
      const hdrBefore = this.fboManager.getHdrFboMode();
      if (this.fboManager.ensureDehazeSize(gl, p1W, p1H)) {
        if (hdrBefore === "rgba16f" && this.fboManager.getHdrFboMode() === "rgba8") {
          if (!runTilePass1()) return false;
        }
        const dehazeFbo = this.fboManager.getDehazeFbo();
        const dehazeTex = this.fboManager.getDehazeTex();
        if (dehazeFbo && dehazeTex) {
          if (!this.executeDehazePingPongPass(gl, pass1Tex, dehazeFbo, p1W, p1H, fullOutW, fullOutH, edits.dehaze)) {
            if (this.fboManager.getHdrFboMode() === "rgba16f") {
              this.fboManager.downgradeHdrToRgba8(gl);
              if (
                !this.fboManager.ensurePass1Size(gl, p1W, p1H) ||
                !this.fboManager.ensureDehazeSize(gl, p1W, p1H) ||
                !runTilePass1() ||
                !this.executeDehazePingPongPass(gl, pass1Tex, dehazeFbo, p1W, p1H, fullOutW, fullOutH, edits.dehaze)
              ) {
                return false;
              }
            } else {
              return false;
            }
          }
          this.fboManager.invalidateDehaze();
          tilePass1Tex = dehazeTex;
          skipTileDehaze = true;
        }
      }
    }

    let tilePass2Edits = edits;
    let skipTileDenoise = false;
    let forceTileDither = false;
    if (needsDenoiseSharpPingPong(edits, false)) {
      const hdrBefore = this.fboManager.getHdrFboMode();
      if (this.fboManager.ensureDenoiseSize(gl, p1W, p1H)) {
        if (hdrBefore === "rgba16f" && this.fboManager.getHdrFboMode() === "rgba8") {
          if (!runTilePass1()) return false;
          if (skipTileDehaze) {
            const dehazeFbo = this.fboManager.getDehazeFbo();
            if (dehazeFbo && !this.executeDehazePingPongPass(gl, pass1Tex, dehazeFbo, p1W, p1H, fullOutW, fullOutH, edits.dehaze)) {
              return false;
            }
          }
        }
        const denoiseFbo = this.fboManager.getDenoiseFbo();
        const denoiseTex = this.fboManager.getDenoiseTex();
        if (denoiseFbo && denoiseTex) {
          if (
            !this.executePreSharpenDenoisePass(
              gl, tilePass1Tex, denoiseFbo, edits, true,
              p1W, p1H, fullOutW, fullOutH, fullRotW, fullRotH, skipTileDehaze,
              [p1NormX, p1NormY, p1NormW, p1NormH]
            )
          ) {
            return false;
          }
          this.fboManager.invalidateDenoise();
          tilePass1Tex = denoiseTex;
          tilePass2Edits = buildPostDenoiseFinishEdits(edits);
          skipTileDehaze = true;
          skipTileDenoise = true;
          forceTileDither = hasToneOrColorEditsForDither(edits);
        }
      }
    }

    const postCropAspect = fullOutW / Math.max(fullOutH, 1);
    const { activePass2, lut3dTexture, lut3dSize, lut3dIntensity, maskAtlasTexture } =
      this.resolvePass2Program(gl, tilePass2Edits, false, false, postCropAspect, skipTileDehaze, skipTileDenoise);

    bindPass2Uniforms({
      gl,
      program: activePass2.program,
      vao,
      pass1Tex: tilePass1Tex,
      sourceTexture,
      u2: activePass2.uniforms,
      scratch: this.uniformScratch,
      edits: tilePass2Edits,
      showBefore: false,
      activeSplit: -1,
      splitOrientation: "vertical",
      applyCrop: true,
      outW: fullOutW,
      outH: fullOutH,
      rotWidth: fullRotW,
      rotHeight: fullRotH,
      targetW: fullOutW,
      targetH: fullOutH,
      showShadowClipping: false,
      showHighlightClipping: false,
      highlightBlinkOverlay: false,
      clippingThresholdMode: "off",
      showMaskOverlay: false,
      activeMaskId: null,
      softProofMode: false,
      lut3dTexture,
      lut3dSize,
      lut3dIntensity,
      maskAtlasTexture,
      forceDither: forceTileDither,
      skipDcpDehaze: skipTileDehaze,
      skipDenoise: skipTileDenoise,
    });

    // Override texel step for the actual Pass 1 tile+halo FBO and set exact tile UV remaps
    gl.uniform2f(activePass2.uniforms.u_fboTexelSize, 1.0 / p1W, 1.0 / p1H);
    const tileLocs = this.getTileUniformLocations(gl, activePass2.program);
    if (tileLocs.fboRect) {
      gl.uniform4f(tileLocs.fboRect, haloL / p1W, haloB / p1H, tileW / p1W, tileH / p1H);
    }
    if (tileLocs.outRect) {
      gl.uniform4f(tileLocs.outRect, tileX / fullOutW, tileY / fullOutH, tileW / fullOutW, tileH / fullOutH);
    }

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, gl.drawingBufferWidth || tileW, gl.drawingBufferHeight || tileH);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    this.pass2RenderCount += 1;

    // Reset tile UV remaps to identity so any subsequent full-frame render stays pristine
    if (tileLocs.fboRect) gl.uniform4f(tileLocs.fboRect, 0, 0, 0, 0);
    if (tileLocs.outRect) gl.uniform4f(tileLocs.outRect, 0, 0, 0, 0);

    if (options?.destTopDownRgba) {
      const tileBytes = tileW * tileH * 4;
      if (!this.tileReadbackBuf || this.tileReadbackBuf.byteLength < tileBytes) {
        this.tileReadbackBuf = new Uint8Array(tileBytes);
      }
      const readBuf = this.tileReadbackBuf.subarray(0, tileBytes);
      gl.readPixels(0, 0, tileW, tileH, gl.RGBA, gl.UNSIGNED_BYTE, readBuf);

      const dst = options.destTopDownRgba;
      const tileRowBytes = tileW * 4;
      const dstStride = options.destRowStrideBytes ?? tileRowBytes;
      const dstBase = options.destByteOffset ?? 0;
      for (let y = 0; y < tileH; y++) {
        const srcOff = (tileH - 1 - y) * tileRowBytes;
        dst.set(readBuf.subarray(srcOff, srcOff + tileRowBytes), dstBase + y * dstStride);
      }
    }

    return true;
  }

  public sampleRenderedPixelAtUv(u: number, v: number): [number, number, number] | null {
    if (!Number.isFinite(u) || !Number.isFinite(v)) return null;
    const cu = Math.max(0, Math.min(1, u)), cv = Math.max(0, Math.min(1, v));
    if (this.mode === "webgl2" && this.hasHistReadback) {
      const buf = this.fboManager.getHistReadbackBuffer();
      const i = (Math.round((1 - cv) * (HISTOGRAM_FBO_HEIGHT - 1)) * HISTOGRAM_FBO_WIDTH + Math.round(cu * (HISTOGRAM_FBO_WIDTH - 1))) << 2;
      return [buf[i], buf[i + 1], buf[i + 2]];
    }
    return samplePixelFromCpuFallback(
      this.unclipped2dBuffer ?? this.destImageData?.data,
      this.renderWidth || this.imageWidth, this.renderHeight || this.imageHeight, cu, cv
    );
  }

  public dispose(releaseContext = false): void {
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    if (typeof this.canvas.removeEventListener === "function") {
      this.canvas.removeEventListener("webglcontextlost", this.handleContextLost, false);
      this.canvas.removeEventListener("webglcontextrestored", this.handleContextRestored, false);
    }
    const gl = this.gl;
    const glAlive = Boolean(gl && !(typeof gl.isContextLost === "function" && gl.isContextLost()));
    this.fboManager.dispose(glAlive ? gl : null);
    this.maskAtlas.dispose(glAlive ? gl : null);
    this.programCache.dispose(glAlive ? gl : null);
    if (gl && glAlive && releaseContext) gl.getExtension("WEBGL_lose_context")?.loseContext();

    this.clearGlHandleRefs(false);
    this.retouchCache.dispose();
    unmountSiblingFallbackCanvas2d(this.fallbackCanvas);
    if (this.canvas.style) this.canvas.style.opacity = "";
    this.fallbackCanvas = this.fallbackCtx2d = this.ctx2d = null;
    this.sourceImageData = this.sourceSampleImageData = this.destImageData = null;
    this.sourceAnalysisCache = this.unclipped2dBuffer = this.sourceHistogram = null;
    this.tileReadbackBuf = null;
    if (this.resizeSurface.canvas) {
      this.resizeSurface.canvas.width = 0;
      this.resizeSurface.canvas.height = 0;
    }
    this.lastImageSource = this.lastRenderState = this.resizeSurface.canvas = this.resizeSurface.ctx = null;
    this.regionSrcRect = this.regionSrcFullSize = this.regionMeta = this.lastRegionPass1 = null;
    this.initialized = false;
    this.onModeChange = undefined;
  }
}
