import { EditSettings, SpotRemoval } from "../types/darkknight";
import { warpLensUvOptical } from "./lensWatermarkMath";
import { getOutputDimensions, mapOutputUvToSourceUv } from "./pipeline/geometry";
import { applyContentAwareFillRgba } from "./retouchFill";
import { applyFreeformSpotBrushRgba, distanceToPolylineUv } from "./spotHealMath";
import { ResizeSurfaceState, ensureResizeSurface2d } from "./webglCpuFallback";

/**
 * Maximum working pixel area for a single local-ROI PatchMatch canvas (2048x2048 = 16 MB RGBA).
 * Prevents allocating a full 54 MP (9000x6000 = 216 MB) 2D canvas on desktop or crashing iOS Safari's
 * 16.7 MP hard canvas ceiling when solving `mode === "remove"` spots.
 */
export const MAX_RETOUCH_ROI_PIXELS = 4_194_304;

export interface RemoveSpotRoiPx {
  rx0: number;
  ry0: number;
  rw: number;
  rh: number;
  workW: number;
  workH: number;
}

export interface RemoveSpotRoiCluster {
  roi: RemoveSpotRoiPx;
  spots: SpotRemoval[];
}

export interface RetouchSourceSubRect {
  cropX: number;
  cropY: number;
  cropW: number;
  cropH: number;
  fullW: number;
  fullH: number;
}

interface CachedSolvedRoi {
  roi: RemoveSpotRoiPx;
  canvas: HTMLCanvasElement;
  isDownscaled: boolean;
}

function clamp01(v: number): number {
  return !Number.isFinite(v) ? 0 : v <= 0 ? 0 : v >= 1 ? 1 : v;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const span = edge1 - edge0;
  if (span <= 1e-6) return x >= edge1 ? 1 : 0;
  const t = clamp01((x - edge0) / span);
  return t * t * (3 - 2 * t);
}

/**
 * Returns true if `spot` is solved in the local-ROI CPU retouch cache:
 *  - `mode === "remove"` (circular or freeform polyline Content-Aware PatchMatch)
 *  - `mode === "heal" | "clone"` with freeform polyline `spot.points.length >= 2`
 */
export function isPrebakedRetouchSpot(spot: SpotRemoval): boolean {
  if (spot.mode === "remove") return true;
  if (
    (spot.mode === "heal" || spot.mode === "clone") &&
    Array.isArray(spot.points) &&
    spot.points.length >= 2
  ) {
    return true;
  }
  return false;
}

/**
 * Returns true when any Stage A.1 geometry (crop, 90deg rotate, flip, straighten, perspective)
 * or Stage A.2 optical lens distortion transform is active.
 */
export function hasGeometryOrLensTransform(edits: EditSettings): boolean {
  return (
    edits.rotation !== 0 ||
    edits.flipH ||
    edits.flipV ||
    Math.abs(edits.cropX) > 1e-6 ||
    Math.abs(edits.cropY) > 1e-6 ||
    Math.abs(edits.cropW - 1) > 1e-6 ||
    Math.abs(edits.cropH - 1) > 1e-6 ||
    Math.abs(edits.straighten) > 1e-4 ||
    Math.abs(edits.perspectiveVertical) > 1e-4 ||
    Math.abs(edits.perspectiveHorizontal) > 1e-4 ||
    Math.abs(edits.lensDistortion) > 1e-4 ||
    Math.abs(edits.lensDistortionK2) > 1e-4
  );
}

function mapPostCropUvToSourceUvFull(
  pcU: number,
  pcV: number,
  srcW: number,
  srcH: number,
  edits: EditSettings
): [number, number] {
  const [sU, sV] = mapOutputUvToSourceUv(clamp01(pcU), clamp01(pcV), srcW, srcH, edits, true);
  if (Math.abs(edits.lensDistortion) > 1e-4 || Math.abs(edits.lensDistortionK2) > 1e-4) {
    const imageAspect = srcH > 0 ? Math.max(srcW / srcH, 0.01) : 1.0;
    return warpLensUvOptical(
      sU,
      sV,
      imageAspect,
      edits.lensDistortion,
      edits.lensDistortionK2,
      edits.lensConstrainCrop
    );
  }
  return [sU, sV];
}

/**
 * Maps a `SpotRemoval` stored in post-crop output UV space (`targetX/Y`, `sourceX/Y`,
 * every vertex of `spot.points`, and aspect-corrected `radius`) through the exact inverse
 * Stage A.1 geometry + Stage A.2 optical lens warp into raw source-image UV space.
 *
 * When `edits` has identity geometry and zero lens distortion, returns `spot` directly
 * with zero allocation overhead.
 */
export function mapSpotToSourceUvSpace(
  spot: SpotRemoval,
  edits: EditSettings,
  srcW: number,
  srcH: number
): SpotRemoval {
  if (!hasGeometryOrLensTransform(edits) || srcW <= 0 || srcH <= 0) {
    return spot;
  }

  const { width: outW, height: outH } = getOutputDimensions(srcW, srcH, edits, true);
  const outAspect = Math.max(outW / Math.max(outH, 1), 1e-4);

  const [srcTargetX, srcTargetY] = mapPostCropUvToSourceUvFull(
    spot.targetX,
    spot.targetY,
    srcW,
    srcH,
    edits
  );
  const [srcSourceX, srcSourceY] = mapPostCropUvToSourceUvFull(
    spot.sourceX,
    spot.sourceY,
    srcW,
    srcH,
    edits
  );

  // Measure local Jacobian magnitude of post-crop -> source pixel mapping at the spot center
  // so radius scales accurately across crop, 90/270 deg rotation, straighten zoom, perspective & lens warp.
  const eps = Math.min(Math.max(spot.radius * 0.25, 0.002), 0.01);
  const du = eps / outAspect;
  const dv = eps;
  const probeU = spot.targetX + du <= 1.0 ? spot.targetX + du : Math.max(0, spot.targetX - du);
  const probeV = spot.targetY + dv <= 1.0 ? spot.targetY + dv : Math.max(0, spot.targetY - dv);
  const actualDu = Math.abs(probeU - spot.targetX);
  const actualDv = Math.abs(probeV - spot.targetY);

  const [pxU, pxV] = mapPostCropUvToSourceUvFull(probeU, spot.targetY, srcW, srcH, edits);
  const [pyU, pyV] = mapPostCropUvToSourceUvFull(spot.targetX, probeV, srcW, srcH, edits);

  const scaleX =
    actualDu > 1e-7
      ? (Math.hypot((pxU - srcTargetX) * srcW, (pxV - srcTargetY) * srcH) * (spot.radius / (actualDu * outAspect)))
      : spot.radius * outH;
  const scaleY =
    actualDv > 1e-7
      ? (Math.hypot((pyU - srcTargetX) * srcW, (pyV - srcTargetY) * srcH) * (spot.radius / actualDv))
      : spot.radius * outH;
  const srcRadiusPx = 0.5 * (scaleX + scaleY);
  const srcRadius = Math.max(1e-4, srcRadiusPx / Math.max(srcH, 1));

  const mapped: SpotRemoval = {
    ...spot,
    targetX: srcTargetX,
    targetY: srcTargetY,
    sourceX: srcSourceX,
    sourceY: srcSourceY,
    radius: srcRadius,
  };

  if (Array.isArray(spot.points) && spot.points.length > 0) {
    const hasNonLinear =
      Math.abs(edits.perspectiveVertical) > 1e-4 ||
      Math.abs(edits.perspectiveHorizontal) > 1e-4 ||
      Math.abs(edits.lensDistortion) > 1e-4 ||
      Math.abs(edits.lensDistortionK2) > 1e-4;

    if (!hasNonLinear || spot.points.length === 1) {
      mapped.points = spot.points.map(([pu, pv]) =>
        mapPostCropUvToSourceUvFull(pu, pv, srcW, srcH, edits)
      );
    } else {
      // Subdivide long segments under perspective/lens distortion so curved paths track < 0.25px
      const dense: Array<[number, number]> = [];
      for (let i = 0; i < spot.points.length - 1; i++) {
        const [ax, ay] = spot.points[i];
        const [bx, by] = spot.points[i + 1];
        const segLen = Math.hypot((bx - ax) * outAspect, by - ay);
        const steps = Math.max(1, Math.min(32, Math.ceil(segLen / 0.04)));
        for (let s = 0; s < steps; s++) {
          const t = s / steps;
          dense.push(
            mapPostCropUvToSourceUvFull(ax + (bx - ax) * t, ay + (by - ay) * t, srcW, srcH, edits)
          );
        }
      }
      const last = spot.points[spot.points.length - 1];
      dense.push(mapPostCropUvToSourceUvFull(last[0], last[1], srcW, srcH, edits));
      mapped.points = dense;
    }
  }

  return mapped;
}

/**
 * Remaps a spot already in full-source UV space `[0, 1]^2` into the local `[0, 1]^2` UV space
 * of a cropped sensor region texture (`cropX, cropY, cropW, cropH` of `fullW × fullH`).
 * Returns `null` when the spot's footprint does not intersect the region texture.
 */
export function remapSourceSpotToSubRect(
  spot: SpotRemoval,
  sub: RetouchSourceSubRect
): SpotRemoval | null {
  if (
    !Number.isFinite(sub.cropW) ||
    !Number.isFinite(sub.cropH) ||
    sub.cropW <= 1e-6 ||
    sub.cropH <= 1e-6 ||
    sub.fullW <= 0 ||
    sub.fullH <= 0
  ) {
    return null;
  }

  const localTargetX = (spot.targetX - sub.cropX) / sub.cropW;
  const localTargetY = (spot.targetY - sub.cropY) / sub.cropH;
  const localSourceX = (spot.sourceX - sub.cropX) / sub.cropW;
  const localSourceY = (spot.sourceY - sub.cropY) / sub.cropH;
  const localRadius = spot.radius / sub.cropH;

  let localPoints: Array<[number, number]> | undefined;
  let minU = localTargetX;
  let maxU = localTargetX;
  let minV = localTargetY;
  let maxV = localTargetY;
  if (Array.isArray(spot.points) && spot.points.length > 0) {
    minU = Infinity;
    maxU = -Infinity;
    minV = Infinity;
    maxV = -Infinity;
    localPoints = spot.points.map(([pu, pv]) => {
      const lu = (pu - sub.cropX) / sub.cropW;
      const lv = (pv - sub.cropY) / sub.cropH;
      if (lu < minU) minU = lu;
      if (lu > maxU) maxU = lu;
      if (lv < minV) minV = lv;
      if (lv > maxV) maxV = lv;
      return [lu, lv] as [number, number];
    });
  }

  const regionAspect = Math.max((sub.cropW * sub.fullW) / Math.max(1e-4, sub.cropH * sub.fullH), 1e-4);
  const ru = localRadius / regionAspect;
  const rv = localRadius;
  // Skip spots strictly outside the cropped region's [0, 1] footprint
  if (maxU + ru < 0 || minU - ru > 1 || maxV + rv < 0 || minV - rv > 1) {
    return null;
  }

  return {
    ...spot,
    targetX: localTargetX,
    targetY: localTargetY,
    sourceX: localSourceX,
    sourceY: localSourceY,
    radius: localRadius,
    ...(localPoints ? { points: localPoints } : {}),
  };
}

/**
 * Builds the cache invalidation key for prebaked retouch ROIs, including active Stage A.1
 * geometry and Stage A.2 optical lens distortion parameters whenever non-identity.
 */
export function buildRetouchSpotKey(
  sourceVersion: number,
  imageWidth: number,
  imageHeight: number,
  edits: EditSettings,
  prebakedSpots: readonly SpotRemoval[],
  sourceSubRect?: RetouchSourceSubRect | null
): string {
  if (prebakedSpots.length === 0) return "";
  let key = `v${sourceVersion}@${imageWidth}x${imageHeight}|`;
  if (sourceSubRect) {
    key +=
      `sub:${sourceSubRect.cropX.toFixed(5)},${sourceSubRect.cropY.toFixed(5)},` +
      `${sourceSubRect.cropW.toFixed(5)},${sourceSubRect.cropH.toFixed(5)}:` +
      `${sourceSubRect.fullW}x${sourceSubRect.fullH}|`;
  }
  if (hasGeometryOrLensTransform(edits)) {
    key +=
      `g:${edits.rotation},${edits.flipH ? 1 : 0},${edits.flipV ? 1 : 0},` +
      `${edits.cropX.toFixed(5)},${edits.cropY.toFixed(5)},${edits.cropW.toFixed(5)},${edits.cropH.toFixed(5)},` +
      `${edits.straighten.toFixed(3)},${edits.perspectiveVertical.toFixed(2)},${edits.perspectiveHorizontal.toFixed(2)},` +
      `${edits.lensDistortion.toFixed(2)},${edits.lensDistortionK2.toFixed(2)},${edits.lensConstrainCrop ? 1 : 0}|`;
  }
  for (const s of prebakedSpots) {
    key += `${s.mode}:${s.id}:${s.targetX.toFixed(4)},${s.targetY.toFixed(4)},${s.sourceX.toFixed(4)},${s.sourceY.toFixed(4)},${s.radius.toFixed(4)},${s.feather},${s.opacity},${s.seed ?? 0}`;
    if (Array.isArray(s.points) && s.points.length > 0) {
      key += "[";
      for (const [px, py] of s.points) {
        key += `${px.toFixed(3)},${py.toFixed(3)};`;
      }
      key += "]";
    }
    key += "|";
  }
  return key;
}

function applyPrebakedSpotToRoiRgba(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  localSpot: SpotRemoval
): void {
  if (localSpot.mode === "remove") {
    applyContentAwareFillRgba(rgba, width, height, localSpot);
  } else if (
    (localSpot.mode === "heal" || localSpot.mode === "clone") &&
    Array.isArray(localSpot.points) &&
    localSpot.points.length >= 2
  ) {
    applyFreeformSpotBrushRgba(rgba, width, height, localSpot);
  }
}

/**
 * Evaluates the tight outer envelope alpha in `[0, 1]` for a union of local-ROI spots.
 * Strictly `0` outside every spot's radius (preserving 100% native 1:1 background pixels with
 * `MaxDiff === 0` when a >4 MP ROI is downscaled) and `1` across the active interior (preventing
 * double-feathering since the spot solver already applied feather blending).
 */
export function computeClusterEnvelopeAlpha(
  u: number,
  v: number,
  localSpots: readonly SpotRemoval[],
  roiAspect: number
): number {
  const safeAspect = Math.max(roiAspect, 1e-4);
  let best = 0;
  for (let i = 0; i < localSpots.length; i++) {
    const s = localSpots[i];
    const radius = s.radius;
    if (!Number.isFinite(radius) || radius <= 0 || s.opacity <= 1e-4) continue;
    const dist =
      Array.isArray(s.points) && s.points.length >= 2
        ? distanceToPolylineUv(u, v, s.points, safeAspect)
        : Math.hypot((u - s.targetX) * safeAspect, v - s.targetY);
    if (dist >= radius) continue;
    let a: number;
    if (s.feather <= 1) {
      a = 1;
    } else {
      const inner = radius * Math.min(0.999, Math.max(0, 1 - s.feather / 100));
      const fadeStart = Math.max(inner, radius * 0.92);
      a = 1 - smoothstep(fadeStart, radius, dist);
    }
    if (a > best) {
      best = a;
      if (best >= 0.9999) return 1;
    }
  }
  return best;
}

/**
 * Writes the tight stroke/hole union envelope into the alpha channel of a downscaled working
 * ROI RGBA buffer so compositing over crisp native 1:1 `cleanSource` leaves 100% of unmasked
 * exterior background pixels untouched (`alpha = 0`, `MaxDiff === 0`).
 */
export function applyDownscaledRoiMaskAlpha(
  workRgba: Uint8ClampedArray,
  workW: number,
  workH: number,
  localSpots: readonly SpotRemoval[]
): void {
  const aspect = workW / Math.max(workH, 1);
  for (let y = 0; y < workH; y++) {
    const v = (y + 0.5) / workH;
    const rowOff = y * workW;
    for (let x = 0; x < workW; x++) {
      const u = (x + 0.5) / workW;
      const env = computeClusterEnvelopeAlpha(u, v, localSpots, aspect);
      workRgba[(rowOff + x) * 4 + 3] = Math.round(clamp01(env) * 255);
    }
  }
}

function getSourceNaturalDimensions(
  src: TexImageSource,
  fallbackW: number,
  fallbackH: number
): { width: number; height: number } {
  const s = src as {
    naturalWidth?: number;
    naturalHeight?: number;
    videoWidth?: number;
    videoHeight?: number;
    width?: number;
    height?: number;
  };
  const w = s.naturalWidth || s.videoWidth || s.width || fallbackW;
  const h = s.naturalHeight || s.videoHeight || s.height || fallbackH;
  return {
    width: Math.max(1, w),
    height: Math.max(1, h),
  };
}

function computeCappedWorkingSize(
  rw: number,
  rh: number,
  maxPixels = MAX_RETOUCH_ROI_PIXELS
): { workW: number; workH: number } {
  const area = rw * rh;
  if (area <= maxPixels) {
    return { workW: rw, workH: rh };
  }
  const scale = Math.sqrt(maxPixels / area);
  return {
    workW: Math.max(8, Math.min(rw, Math.floor(rw * scale))),
    workH: Math.max(8, Math.min(rh, Math.floor(rh * scale))),
  };
}

/**
 * Computes the tight local pixel ROI `[rx0, ry0, rw, rh]` around a prebaked retouch spot
 * (circular or freehand polyline `spot.points`) with a generous PatchMatch search margin
 * (`>= 4x radius` or `256px` min margin, clamped to image bounds) and capped working dimensions.
 */
export function computeRemoveSpotRoiPx(
  imageWidth: number,
  imageHeight: number,
  spot: SpotRemoval,
  maxPixels = MAX_RETOUCH_ROI_PIXELS
): RemoveSpotRoiPx | null {
  if (
    imageWidth < 8 ||
    imageHeight < 8 ||
    !Number.isFinite(spot.radius) ||
    spot.radius <= 0 ||
    !Number.isFinite(spot.targetX) ||
    !Number.isFinite(spot.targetY)
  ) {
    return null;
  }

  const aspect = imageWidth / Math.max(imageHeight, 1);
  const ru = spot.radius / Math.max(aspect, 1e-4);

  let minU = spot.targetX;
  let maxU = spot.targetX;
  let minV = spot.targetY;
  let maxV = spot.targetY;
  if (Array.isArray(spot.points) && spot.points.length > 0) {
    minU = 1;
    maxU = 0;
    minV = 1;
    maxV = 0;
    for (const [pu, pv] of spot.points) {
      if (pu < minU) minU = pu;
      if (pu > maxU) maxU = pu;
      if (pv < minV) minV = pv;
      if (pv > maxV) maxV = pv;
    }
  }

  const isFreeformHealOrClone =
    (spot.mode === "heal" || spot.mode === "clone") &&
    Array.isArray(spot.points) &&
    spot.points.length >= 2;
  if (isFreeformHealOrClone) {
    const shiftU =
      (Number.isFinite(spot.sourceX) ? spot.sourceX : spot.targetX) - spot.targetX;
    const shiftV =
      (Number.isFinite(spot.sourceY) ? spot.sourceY : spot.targetY) - spot.targetY;
    minU = Math.max(0, Math.min(minU, minU + shiftU));
    maxU = Math.min(1, Math.max(maxU, maxU + shiftU));
    minV = Math.max(0, Math.min(minV, minV + shiftV));
    maxV = Math.min(1, Math.max(maxV, maxV + shiftV));
  }

  const radiusPxX = ru * imageWidth;
  const radiusPxY = spot.radius * imageHeight;
  const minMargin = isFreeformHealOrClone
    ? 24
    : Math.min(256, Math.max(32, Math.ceil(Math.min(imageWidth, imageHeight) * 0.08)));
  const padMult = isFreeformHealOrClone ? 2 : 4;
  const padPxX = Math.max(Math.ceil(radiusPxX * padMult), minMargin, 16);
  const padPxY = Math.max(Math.ceil(radiusPxY * padMult), minMargin, 16);

  const rx0 = Math.max(0, Math.min(imageWidth - 1, Math.floor(minU * imageWidth) - padPxX));
  const rx1 = Math.max(rx0 + 1, Math.min(imageWidth, Math.ceil(maxU * imageWidth) + padPxX));
  const ry0 = Math.max(0, Math.min(imageHeight - 1, Math.floor(minV * imageHeight) - padPxY));
  const ry1 = Math.max(ry0 + 1, Math.min(imageHeight, Math.ceil(maxV * imageHeight) + padPxY));

  const rw = rx1 - rx0;
  const rh = ry1 - ry0;
  if (rw < 8 || rh < 8) return null;

  const { workW, workH } = computeCappedWorkingSize(rw, rh, maxPixels);
  return { rx0, ry0, rw, rh, workW, workH };
}

/**
 * Merges overlapping local ROIs into disjoint clusters so overlapping prebaked spots
 * execute sequentially in one combined ROI while distant spots stay tiny independent ROIs.
 */
export function mergeOverlappingRemoveSpotRois(
  imageWidth: number,
  imageHeight: number,
  removeSpots: readonly SpotRemoval[],
  maxPixels = MAX_RETOUCH_ROI_PIXELS
): RemoveSpotRoiCluster[] {
  const clusters: Array<{ rx0: number; ry0: number; rx1: number; ry1: number; spots: SpotRemoval[] }> = [];

  for (const spot of removeSpots) {
    const roi = computeRemoveSpotRoiPx(imageWidth, imageHeight, spot, maxPixels);
    if (!roi) continue;
    let cur = {
      rx0: roi.rx0,
      ry0: roi.ry0,
      rx1: roi.rx0 + roi.rw,
      ry1: roi.ry0 + roi.rh,
      spots: [spot],
    };

    // Transitive merge with any existing overlapping cluster
    let merged = true;
    while (merged) {
      merged = false;
      for (let i = 0; i < clusters.length; i++) {
        const other = clusters[i];
        const overlaps =
          cur.rx0 < other.rx1 &&
          cur.rx1 > other.rx0 &&
          cur.ry0 < other.ry1 &&
          cur.ry1 > other.ry0;
        if (overlaps) {
          cur = {
            rx0: Math.min(cur.rx0, other.rx0),
            ry0: Math.min(cur.ry0, other.ry0),
            rx1: Math.max(cur.rx1, other.rx1),
            ry1: Math.max(cur.ry1, other.ry1),
            spots: [...other.spots, ...cur.spots],
          };
          clusters.splice(i, 1);
          merged = true;
          break;
        }
      }
    }
    clusters.push(cur);
  }

  return clusters.map((c) => {
    const rw = c.rx1 - c.rx0;
    const rh = c.ry1 - c.ry0;
    const { workW, workH } = computeCappedWorkingSize(rw, rh, maxPixels);
    return {
      roi: { rx0: c.rx0, ry0: c.ry0, rw, rh, workW, workH },
      spots: c.spots,
    };
  });
}

/**
 * Remaps a full-image normalized `SpotRemoval` into the local `[0, 1] x [0, 1]` UV coordinates
 * of an ROI `[rx0, ry0, rw, rh]`, preserving exact pixel radius, aspect ratio, feather falloff,
 * and polyline vertex positions.
 */
export function remapSpotToRoi(
  spot: SpotRemoval,
  imageWidth: number,
  imageHeight: number,
  roi: { rx0: number; ry0: number; rw: number; rh: number }
): SpotRemoval {
  const safeRw = Math.max(1, roi.rw);
  const safeRh = Math.max(1, roi.rh);
  const remapped: SpotRemoval = {
    ...spot,
    targetX: (spot.targetX * imageWidth - roi.rx0) / safeRw,
    targetY: (spot.targetY * imageHeight - roi.ry0) / safeRh,
    sourceX: (spot.sourceX * imageWidth - roi.rx0) / safeRw,
    sourceY: (spot.sourceY * imageHeight - roi.ry0) / safeRh,
    radius: spot.radius * (imageHeight / safeRh),
  };
  if (Array.isArray(spot.points) && spot.points.length > 0) {
    remapped.points = spot.points.map(([pu, pv]) => [
      (pu * imageWidth - roi.rx0) / safeRw,
      (pv * imageHeight - roi.ry0) / safeRh,
    ]);
  }
  return remapped;
}

/**
 * Pure-RGBA local-ROI retouch runner:
 * - Maps spots through `mapSpotToSourceUvSpace` when `edits` has active geometry/lens transforms.
 * - Extracts strictly the local ROI pixels (never copying the full image).
 * - When an ROI exceeds `maxPixels` (`workW < rw || workH < rh`), solves at `(workW, workH)` and
 *   composites strictly inside the tight feathered stroke/hole envelope mask so 100% of unmasked
 *   background pixels stay bit-for-bit identical (`MaxDiff === 0`) at native 1:1 sharpness.
 */
export function applyLocalRoiRemoveSpotsToRgba(
  fullRgba: Uint8ClampedArray,
  imageWidth: number,
  imageHeight: number,
  removeSpots: readonly SpotRemoval[],
  edits?: EditSettings,
  maxPixels = MAX_RETOUCH_ROI_PIXELS
): { clusters: RemoveSpotRoiCluster[]; peakRoiPixels: number } {
  const sourceSpots =
    edits && hasGeometryOrLensTransform(edits)
      ? removeSpots.map((s) => mapSpotToSourceUvSpace(s, edits, imageWidth, imageHeight))
      : removeSpots;
  const clusters = mergeOverlappingRemoveSpotRois(imageWidth, imageHeight, sourceSpots, maxPixels);
  let peakRoiPixels = 0;
  if (
    imageWidth < 8 ||
    imageHeight < 8 ||
    fullRgba.length < imageWidth * imageHeight * 4 ||
    clusters.length === 0
  ) {
    return { clusters, peakRoiPixels };
  }

  for (const cluster of clusters) {
    const { rx0, ry0, rw, rh, workW, workH } = cluster.roi;
    peakRoiPixels = Math.max(peakRoiPixels, workW * workH);
    const localSpots = cluster.spots.map((s) => remapSpotToRoi(s, imageWidth, imageHeight, cluster.roi));

    if (workW === rw && workH === rh) {
      const roiBuf = new Uint8ClampedArray(rw * rh * 4);
      const rowBytes = rw * 4;
      for (let y = 0; y < rh; y++) {
        const srcOff = ((ry0 + y) * imageWidth + rx0) * 4;
        roiBuf.set(fullRgba.subarray(srcOff, srcOff + rowBytes), y * rowBytes);
      }
      for (const localSpot of localSpots) {
        applyPrebakedSpotToRoiRgba(roiBuf, rw, rh, localSpot);
      }
      for (let y = 0; y < rh; y++) {
        const dstOff = ((ry0 + y) * imageWidth + rx0) * 4;
        fullRgba.set(roiBuf.subarray(y * rowBytes, (y + 1) * rowBytes), dstOff);
      }
      continue;
    }

    // Downscaled >4 MP ROI: downsample cleanly into workBuf, solve, and composite strictly inside
    // the tight stroke/hole envelope mask so 100% of unmasked background stays bit-exact (MaxDiff === 0).
    const workBuf = new Uint8ClampedArray(workW * workH * 4);
    for (let wy = 0; wy < workH; wy++) {
      const fy = Math.min(rh - 1, Math.max(0, ((wy + 0.5) * rh) / workH - 0.5));
      const y0 = Math.floor(fy);
      const y1 = Math.min(rh - 1, y0 + 1);
      const ty = fy - y0;
      const ity = 1 - ty;
      for (let wx = 0; wx < workW; wx++) {
        const fx = Math.min(rw - 1, Math.max(0, ((wx + 0.5) * rw) / workW - 0.5));
        const x0 = Math.floor(fx);
        const x1 = Math.min(rw - 1, x0 + 1);
        const tx = fx - x0;
        const itx = 1 - tx;
        const w00 = itx * ity;
        const w10 = tx * ity;
        const w01 = itx * ty;
        const w11 = tx * ty;
        const i00 = ((ry0 + y0) * imageWidth + (rx0 + x0)) * 4;
        const i10 = ((ry0 + y0) * imageWidth + (rx0 + x1)) * 4;
        const i01 = ((ry0 + y1) * imageWidth + (rx0 + x0)) * 4;
        const i11 = ((ry0 + y1) * imageWidth + (rx0 + x1)) * 4;
        const o = (wy * workW + wx) * 4;
        workBuf[o] = Math.round(fullRgba[i00] * w00 + fullRgba[i10] * w10 + fullRgba[i01] * w01 + fullRgba[i11] * w11);
        workBuf[o + 1] = Math.round(fullRgba[i00 + 1] * w00 + fullRgba[i10 + 1] * w10 + fullRgba[i01 + 1] * w01 + fullRgba[i11 + 1] * w11);
        workBuf[o + 2] = Math.round(fullRgba[i00 + 2] * w00 + fullRgba[i10 + 2] * w10 + fullRgba[i01 + 2] * w01 + fullRgba[i11 + 2] * w11);
        workBuf[o + 3] = 255;
      }
    }

    for (const localSpot of localSpots) {
      applyPrebakedSpotToRoiRgba(workBuf, workW, workH, localSpot);
    }

    const roiAspect = rw / Math.max(rh, 1);
    for (let y = 0; y < rh; y++) {
      const v = (y + 0.5) / rh;
      const fy = Math.min(workH - 1, Math.max(0, ((y + 0.5) * workH) / rh - 0.5));
      const wy0 = Math.floor(fy);
      const wy1 = Math.min(workH - 1, wy0 + 1);
      const ty = fy - wy0;
      const ity = 1 - ty;
      for (let x = 0; x < rw; x++) {
        const u = (x + 0.5) / rw;
        const env = computeClusterEnvelopeAlpha(u, v, localSpots, roiAspect);
        if (env <= 1e-4) continue; // Untouched native 1:1 background (MaxDiff === 0)
        const fx = Math.min(workW - 1, Math.max(0, ((x + 0.5) * workW) / rw - 0.5));
        const wx0 = Math.floor(fx);
        const wx1 = Math.min(workW - 1, wx0 + 1);
        const tx = fx - wx0;
        const itx = 1 - tx;
        const w00 = itx * ity;
        const w10 = tx * ity;
        const w01 = itx * ty;
        const w11 = tx * ty;
        const s00 = (wy0 * workW + wx0) * 4;
        const s10 = (wy0 * workW + wx1) * 4;
        const s01 = (wy1 * workW + wx0) * 4;
        const s11 = (wy1 * workW + wx1) * 4;
        const dst = ((ry0 + y) * imageWidth + (rx0 + x)) * 4;
        for (let c = 0; c < 3; c++) {
          const solved = workBuf[s00 + c] * w00 + workBuf[s10 + c] * w10 + workBuf[s01 + c] * w01 + workBuf[s11 + c] * w11;
          fullRgba[dst + c] = Math.round(fullRgba[dst + c] * (1 - env) + solved * env);
        }
      }
    }
  }

  return { clusters, peakRoiPixels };
}

/**
 * Sprint v0.57.0 + Sprint Q5 (v0.80.3) + Sprint 2 (v0.82.0) — Geometry/Lens-Aligned
 * Local-ROI Pre-Composited PatchMatch & Freeform Brushstroke Retouch Cache.
 *
 * Maps post-crop/post-geometry spots through the exact inverse Stage A.1 + A.2 transform
 * into source-image space, solves `mode === "remove"` and freeform `heal`/`clone` polylines
 * strictly inside tight local ROI canvases (`<= 16 MB` even on 54 MP 9000x6000 images),
 * and alpha-masks downscaled >4 MP ROIs so unmasked background stays 1:1 native sharpness.
 */
export class WebglRetouchCache {
  private lastKey = "";
  private lastCleanSource: TexImageSource | null = null;
  private lastWidth = 0;
  private lastHeight = 0;
  private surface: ResizeSurfaceState = { canvas: null, ctx: null };
  private cachedRois: CachedSolvedRoi[] = [];
  private dirtyRois: RemoveSpotRoiPx[] = [];
  private isPrebakedOnGpu = false;

  private releaseCachedRois(): void {
    for (const item of this.cachedRois) {
      item.canvas.width = 0;
      item.canvas.height = 0;
    }
    this.cachedRois = [];
  }

  public invalidate(): void {
    this.lastKey = "";
    this.lastCleanSource = null;
    this.lastWidth = 0;
    this.lastHeight = 0;
    this.isPrebakedOnGpu = false;
    this.dirtyRois = [];
    this.releaseCachedRois();
  }

  public dispose(): void {
    this.invalidate();
    if (this.surface.canvas) {
      this.surface.canvas.width = 0;
      this.surface.canvas.height = 0;
    }
    this.surface.canvas = null;
    this.surface.ctx = null;
  }

  public hasPrebakedOnGpu(): boolean {
    return this.isPrebakedOnGpu;
  }

  public getCachedRoiPixelCount(): number {
    let total = 0;
    for (const item of this.cachedRois) {
      total += item.roi.workW * item.roi.workH;
    }
    return total;
  }

  private uploadCleanRectToTexture(
    gl: WebGL2RenderingContext,
    sourceTexture: WebGLTexture,
    cleanSource: TexImageSource,
    imageWidth: number,
    imageHeight: number,
    roi: RemoveSpotRoiPx
  ): void {
    const { width: natW, height: natH } = getSourceNaturalDimensions(
      cleanSource,
      imageWidth,
      imageHeight
    );
    const maxStripH = Math.max(1, Math.min(roi.rh, Math.floor(MAX_RETOUCH_ROI_PIXELS / Math.max(1, roi.rw))));
    if (typeof gl.activeTexture === "function" && typeof gl.TEXTURE0 === "number") {
      gl.activeTexture(gl.TEXTURE0);
    }
    gl.bindTexture(gl.TEXTURE_2D, sourceTexture);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    for (let yOff = 0; yOff < roi.rh; yOff += maxStripH) {
      const stripH = Math.min(maxStripH, roi.rh - yOff);
      const surf = ensureResizeSurface2d(this.surface, roi.rw, stripH);
      if (!surf) return;
      surf.ctx.clearRect(0, 0, roi.rw, stripH);
      surf.ctx.imageSmoothingEnabled = true;
      surf.ctx.imageSmoothingQuality = "high";
      const srcX = (roi.rx0 / imageWidth) * natW;
      const srcY = ((roi.ry0 + yOff) / imageHeight) * natH;
      const srcW = (roi.rw / imageWidth) * natW;
      const srcH = (stripH / imageHeight) * natH;
      surf.ctx.drawImage(cleanSource as CanvasImageSource, srcX, srcY, srcW, srcH, 0, 0, roi.rw, stripH);
      gl.texSubImage2D(
        gl.TEXTURE_2D,
        0,
        roi.rx0,
        roi.ry0 + yOff,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        surf.canvas
      );
    }
  }

  private uploadSolvedRoiToTexture(
    gl: WebGL2RenderingContext,
    sourceTexture: WebGLTexture,
    cleanSource: TexImageSource,
    imageWidth: number,
    imageHeight: number,
    solved: CachedSolvedRoi
  ): void {
    const { roi, canvas, isDownscaled } = solved;
    if (typeof gl.activeTexture === "function" && typeof gl.TEXTURE0 === "number") {
      gl.activeTexture(gl.TEXTURE0);
    }
    gl.bindTexture(gl.TEXTURE_2D, sourceTexture);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    if (!isDownscaled && roi.workW === roi.rw && roi.workH === roi.rh) {
      gl.texSubImage2D(
        gl.TEXTURE_2D,
        0,
        roi.rx0,
        roi.ry0,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        canvas
      );
      return;
    }
    const { width: natW, height: natH } = getSourceNaturalDimensions(
      cleanSource,
      imageWidth,
      imageHeight
    );
    const maxStripH = Math.max(1, Math.min(roi.rh, Math.floor(MAX_RETOUCH_ROI_PIXELS / Math.max(1, roi.rw))));
    for (let yOff = 0; yOff < roi.rh; yOff += maxStripH) {
      const stripH = Math.min(maxStripH, roi.rh - yOff);
      const surf = ensureResizeSurface2d(this.surface, roi.rw, stripH);
      if (!surf) return;
      surf.ctx.clearRect(0, 0, roi.rw, stripH);
      surf.ctx.imageSmoothingEnabled = true;
      surf.ctx.imageSmoothingQuality = "high";
      // 1. Lay down crisp native 1:1 cleanSource background first so unmasked pixels stay 100% sharp
      const srcX = (roi.rx0 / imageWidth) * natW;
      const srcY = ((roi.ry0 + yOff) / imageHeight) * natH;
      const srcW = (roi.rw / imageWidth) * natW;
      const srcH = (stripH / imageHeight) * natH;
      surf.ctx.drawImage(cleanSource as CanvasImageSource, srcX, srcY, srcW, srcH, 0, 0, roi.rw, stripH);
      // 2. Composite alpha-masked solved ROI strictly over the stroke/hole region
      const sy = (yOff / roi.rh) * roi.workH;
      const sh = (stripH / roi.rh) * roi.workH;
      surf.ctx.drawImage(canvas, 0, sy, roi.workW, sh, 0, 0, roi.rw, stripH);
      gl.texSubImage2D(
        gl.TEXTURE_2D,
        0,
        roi.rx0,
        roi.ry0 + yOff,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        surf.canvas
      );
    }
  }

  /**
   * Solves and caches local-ROI canvases for all prebaked spots (`mode === "remove"` and
   * freeform `heal`/`clone` polylines) mapped into source-image space at `(imageWidth, imageHeight)`
   * without ever allocating a full-image 2D canvas.
   */
  public prepareRemoveSpotRois(
    cleanSource: TexImageSource | null,
    imageWidth: number,
    imageHeight: number,
    sourceVersion: number,
    edits: EditSettings,
    showBefore = false,
    sourceSubRect?: RetouchSourceSubRect | null
  ): boolean {
    if (!cleanSource || imageWidth <= 0 || imageHeight <= 0) {
      return false;
    }
    const rawPrebakedSpots = showBefore
      ? []
      : edits.spots.filter(isPrebakedRetouchSpot);
    if (rawPrebakedSpots.length === 0) {
      this.releaseCachedRois();
      this.lastKey = "";
      return true;
    }

    const nextKey = buildRetouchSpotKey(
      sourceVersion,
      imageWidth,
      imageHeight,
      edits,
      rawPrebakedSpots,
      sourceSubRect
    );
    if (
      this.cachedRois.length > 0 &&
      nextKey === this.lastKey &&
      cleanSource === this.lastCleanSource &&
      this.lastWidth === imageWidth &&
      this.lastHeight === imageHeight
    ) {
      return true;
    }

    if (typeof document === "undefined") {
      return false;
    }

    // Map post-crop/post-geometry/post-lens spots into exact raw source-image UV coordinates,
    // and remap into local region texture UV space when operating on a cropped 1:1 sensor region.
    const fullW = sourceSubRect ? sourceSubRect.fullW : imageWidth;
    const fullH = sourceSubRect ? sourceSubRect.fullH : imageHeight;
    const fullSourceSpots = hasGeometryOrLensTransform(edits)
      ? rawPrebakedSpots.map((s) => mapSpotToSourceUvSpace(s, edits, fullW, fullH))
      : rawPrebakedSpots;
    const sourceSpots = sourceSubRect
      ? fullSourceSpots
          .map((s) => remapSourceSpotToSubRect(s, sourceSubRect))
          .filter((s): s is SpotRemoval => s !== null)
      : fullSourceSpots;

    const clusters = mergeOverlappingRemoveSpotRois(imageWidth, imageHeight, sourceSpots);
    if (clusters.length === 0) {
      this.releaseCachedRois();
      this.lastKey = nextKey;
      this.lastCleanSource = cleanSource;
      this.lastWidth = imageWidth;
      this.lastHeight = imageHeight;
      return true;
    }

    const { width: natW, height: natH } = getSourceNaturalDimensions(
      cleanSource,
      imageWidth,
      imageHeight
    );
    const nextSolved: CachedSolvedRoi[] = [];
    try {
      for (const cluster of clusters) {
        const { roi, spots } = cluster;
        const isDownscaled = roi.workW < roi.rw || roi.workH < roi.rh;
        const roiCanvas = document.createElement("canvas");
        roiCanvas.width = roi.workW;
        roiCanvas.height = roi.workH;
        const roiCtx = roiCanvas.getContext("2d", { willReadFrequently: true });
        if (!roiCtx) {
          for (const item of nextSolved) {
            item.canvas.width = 0;
            item.canvas.height = 0;
          }
          return false;
        }
        roiCtx.clearRect(0, 0, roi.workW, roi.workH);
        roiCtx.imageSmoothingEnabled = true;
        roiCtx.imageSmoothingQuality = "high";
        const srcX = (roi.rx0 / imageWidth) * natW;
        const srcY = (roi.ry0 / imageHeight) * natH;
        const srcW = (roi.rw / imageWidth) * natW;
        const srcH = (roi.rh / imageHeight) * natH;
        roiCtx.drawImage(
          cleanSource as CanvasImageSource,
          srcX,
          srcY,
          srcW,
          srcH,
          0,
          0,
          roi.workW,
          roi.workH
        );
        const imgData = roiCtx.getImageData(0, 0, roi.workW, roi.workH);
        const localSpots = spots.map((s) => remapSpotToRoi(s, imageWidth, imageHeight, roi));
        for (const localSpot of localSpots) {
          applyPrebakedSpotToRoiRgba(imgData.data, roi.workW, roi.workH, localSpot);
        }
        if (isDownscaled) {
          // Alpha-mask exterior pixels to 0 so upscaled compositing NEVER blurs untouched 54 MP background
          applyDownscaledRoiMaskAlpha(imgData.data, roi.workW, roi.workH, localSpots);
        }
        roiCtx.putImageData(imgData, 0, 0);
        nextSolved.push({ roi, canvas: roiCanvas, isDownscaled });
      }
      this.releaseCachedRois();
      this.cachedRois = nextSolved;
      this.lastKey = nextKey;
      this.lastCleanSource = cleanSource;
      this.lastWidth = imageWidth;
      this.lastHeight = imageHeight;
      return true;
    } catch {
      for (const item of nextSolved) {
        item.canvas.width = 0;
        item.canvas.height = 0;
      }
      return false;
    }
  }

  /**
   * Composites any cached local ROIs that intersect a tiled source slice
   * `[sliceX, sliceY, sliceW, sliceH]` drawn at `(drawW, drawH)` onto `ctx`.
   * Downscaled >4 MP ROIs carry a tight stroke alpha mask so unmasked slice pixels stay 1:1 sharp.
   */
  public compositePreparedRoisOntoSlice(
    ctx: CanvasRenderingContext2D,
    sliceX: number,
    sliceY: number,
    sliceW: number,
    sliceH: number,
    drawW: number,
    drawH: number
  ): void {
    if (this.cachedRois.length === 0 || sliceW <= 0 || sliceH <= 0 || drawW <= 0 || drawH <= 0) {
      return;
    }
    const sliceRight = sliceX + sliceW;
    const sliceBottom = sliceY + sliceH;
    for (const { roi, canvas } of this.cachedRois) {
      const ix0 = Math.max(sliceX, roi.rx0);
      const iy0 = Math.max(sliceY, roi.ry0);
      const ix1 = Math.min(sliceRight, roi.rx0 + roi.rw);
      const iy1 = Math.min(sliceBottom, roi.ry0 + roi.rh);
      if (ix1 <= ix0 || iy1 <= iy0) continue;

      const sx = ((ix0 - roi.rx0) / roi.rw) * roi.workW;
      const sy = ((iy0 - roi.ry0) / roi.rh) * roi.workH;
      const sw = ((ix1 - ix0) / roi.rw) * roi.workW;
      const sh = ((iy1 - iy0) / roi.rh) * roi.workH;
      const dx = ((ix0 - sliceX) / sliceW) * drawW;
      const dy = ((iy0 - sliceY) / sliceH) * drawH;
      const dw = ((ix1 - ix0) / sliceW) * drawW;
      const dh = ((iy1 - iy0) / sliceH) * drawH;
      ctx.drawImage(canvas, sx, sy, sw, sh, dx, dy, dw, dh);
    }
  }

  /**
   * Synchronizes the WebGL2 `sourceTexture` with either:
   * - the local-ROI retouched sub-rectangles (when `!showBefore` and prebaked spots exist), or
   * - the clean original sub-rectangles (when `showBefore` or all prebaked spots were deleted).
   */
  public syncSourceTexture(
    gl: WebGL2RenderingContext,
    sourceTexture: WebGLTexture,
    cleanSource: TexImageSource | null,
    imageWidth: number,
    imageHeight: number,
    sourceVersion: number,
    edits: EditSettings,
    showBefore: boolean,
    sourceSubRect?: RetouchSourceSubRect | null
  ): { prebakedRemove: boolean; textureChanged: boolean } {
    if (!cleanSource || imageWidth <= 0 || imageHeight <= 0) {
      return { prebakedRemove: false, textureChanged: false };
    }
    const rawPrebakedSpots = showBefore
      ? []
      : edits.spots.filter(isPrebakedRetouchSpot);

    if (rawPrebakedSpots.length === 0) {
      if (this.isPrebakedOnGpu) {
        try {
          if (typeof gl.texSubImage2D === "function" && this.dirtyRois.length > 0) {
            for (const roi of this.dirtyRois) {
              this.uploadCleanRectToTexture(gl, sourceTexture, cleanSource, imageWidth, imageHeight, roi);
            }
          }
        } catch {
          // Ignore headless canvas/readback errors when restoring clean texture
        }
        this.dirtyRois = [];
        this.releaseCachedRois();
        this.isPrebakedOnGpu = false;
        this.lastKey = "";
        return { prebakedRemove: false, textureChanged: true };
      }
      return { prebakedRemove: false, textureChanged: false };
    }

    const nextKey = buildRetouchSpotKey(
      sourceVersion,
      imageWidth,
      imageHeight,
      edits,
      rawPrebakedSpots,
      sourceSubRect
    );
    if (
      this.isPrebakedOnGpu &&
      nextKey === this.lastKey &&
      cleanSource === this.lastCleanSource &&
      this.lastWidth === imageWidth &&
      this.lastHeight === imageHeight
    ) {
      return { prebakedRemove: true, textureChanged: false };
    }

    const prevDirty =
      this.isPrebakedOnGpu &&
      cleanSource === this.lastCleanSource &&
      this.lastWidth === imageWidth &&
      this.lastHeight === imageHeight
        ? this.dirtyRois
        : [];

    const prepared = this.prepareRemoveSpotRois(
      cleanSource,
      imageWidth,
      imageHeight,
      sourceVersion,
      edits,
      showBefore,
      sourceSubRect
    );
    if (!prepared) {
      return { prebakedRemove: false, textureChanged: false };
    }

    try {
      if (typeof gl.texSubImage2D !== "function") {
        return { prebakedRemove: false, textureChanged: false };
      }
      for (const oldRoi of prevDirty) {
        this.uploadCleanRectToTexture(gl, sourceTexture, cleanSource, imageWidth, imageHeight, oldRoi);
      }
      for (const solved of this.cachedRois) {
        this.uploadSolvedRoiToTexture(gl, sourceTexture, cleanSource, imageWidth, imageHeight, solved);
      }
      this.dirtyRois = this.cachedRois.map((item) => item.roi);
      this.isPrebakedOnGpu = true;
      return { prebakedRemove: true, textureChanged: true };
    } catch {
      // Cross-origin or headless canvas readback restricted — gracefully fall back to GLSL preview
      return { prebakedRemove: false, textureChanged: false };
    }
  }
}
