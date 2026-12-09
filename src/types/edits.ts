import type { EditClipboard } from "./photo";
import {
  EditSettingKey,
  EditSettings,
  normalizeEditSettings,
} from "./editSchema";
import {
  CopyGroupKey,
  HSL_COLOR_BANDS,
  HslAdjustments,
  MaskLayer,
  clampMaskIntersect,
  cloneBwMix,
  cloneHslAdjustments,
  cloneMaskLayers,
  hasBwMixEdits,
  hasMaskEdits,
} from "./editsPrimitives";
import {
  CurvePoint,
  SpotRemoval,
  cloneCurvePoints,
  cloneSpotRemovals,
  hasSpotEdits,
  isIdentityCurve,
} from "./editsCurveSpot";
import { areLut3dEqual, cloneLut3d, hasLut3dEdits } from "./editsLut3d";

export * from "./editsPrimitives";
export * from "./editsCurveSpot";
export * from "./editsLut3d";
export * from "./editSchema";

export function hasCropEdits(edits?: Partial<EditSettings> | null): boolean {
  if (!edits) return false;
  const e = normalizeEditSettings(edits);
  return (
    e.cropX > 1e-4 ||
    e.cropY > 1e-4 ||
    e.cropW < 1 - 1e-4 ||
    e.cropH < 1 - 1e-4 ||
    Math.abs(e.straighten) > 1e-4 ||
    e.rotation !== 0 ||
    e.flipH ||
    e.flipV
  );
}

export function hasPointCurveEdits(
  edits?: Partial<EditSettings> | null
): boolean {
  if (!edits) return false;
  return (
    !isIdentityCurve(edits.pointCurveRgb) ||
    !isIdentityCurve(edits.pointCurveRed) ||
    !isIdentityCurve(edits.pointCurveGreen) ||
    !isIdentityCurve(edits.pointCurveBlue)
  );
}

export function hasCalibrationEdits(
  edits?: Partial<EditSettings> | null
): boolean {
  if (!edits) return false;
  const e = normalizeEditSettings(edits);
  return (
    Math.abs(e.calShadowTint) > 1e-4 ||
    Math.abs(e.calRedHue) > 1e-4 ||
    Math.abs(e.calRedSat) > 1e-4 ||
    Math.abs(e.calGreenHue) > 1e-4 ||
    Math.abs(e.calGreenSat) > 1e-4 ||
    Math.abs(e.calBlueHue) > 1e-4 ||
    Math.abs(e.calBlueSat) > 1e-4
  );
}

export function hasToneCurveEdits(
  edits?: Partial<EditSettings> | null
): boolean {
  if (!edits) return false;
  const e = normalizeEditSettings(edits);
  return (
    Math.abs(e.curveHighlights) > 1e-4 ||
    Math.abs(e.curveLights) > 1e-4 ||
    Math.abs(e.curveDarks) > 1e-4 ||
    Math.abs(e.curveShadows) > 1e-4 ||
    hasPointCurveEdits(e)
  );
}

export function hasHalationEdits(edits?: Partial<EditSettings> | null): boolean {
  if (!edits) return false;
  const e = normalizeEditSettings(edits);
  return e.halationAmount > 1e-4;
}

export function hasEffectsEdits(edits?: Partial<EditSettings> | null): boolean {
  if (!edits) return false;
  const e = normalizeEditSettings(edits);
  return (
    Math.abs(e.texture) > 1e-4 ||
    Math.abs(e.clarity) > 1e-4 ||
    Math.abs(e.dehaze) > 1e-4 ||
    Math.abs(e.vignette) > 1e-4 ||
    e.halationAmount > 1e-4
  );
}

export function hasHslEdits(hsl?: Partial<HslAdjustments> | null): boolean {
  if (!hsl) return false;
  for (const band of HSL_COLOR_BANDS) {
    const v = hsl[band];
    if (!v) continue;
    if (
      Math.abs(v.h) > 1e-4 ||
      Math.abs(v.s) > 1e-4 ||
      Math.abs(v.l) > 1e-4
    ) {
      return true;
    }
  }
  return false;
}

export function hasColorGradingEdits(
  edits?: Partial<EditSettings> | null
): boolean {
  if (!edits) return false;
  const e = normalizeEditSettings(edits);
  return (
    e.splitHighlightSat > 1e-4 ||
    e.splitMidtoneSat > 1e-4 ||
    e.splitShadowSat > 1e-4 ||
    e.splitHighlightHue > 1e-4 ||
    e.splitMidtoneHue > 1e-4 ||
    e.splitShadowHue > 1e-4 ||
    Math.abs(e.splitBalance) > 1e-4 ||
    Math.abs(e.splitShadowLum) > 1e-4 ||
    Math.abs(e.splitMidtoneLum) > 1e-4 ||
    Math.abs(e.splitHighlightLum) > 1e-4 ||
    Math.abs(e.splitBlending - 50) > 1e-4
  );
}

export function hasDetailGrainEdits(
  edits?: Partial<EditSettings> | null
): boolean {
  if (!edits) return false;
  const e = normalizeEditSettings(edits);
  return e.sharpness > 1e-4 || e.grainAmount > 1e-4;
}

export function hasNoiseReductionEdits(
  edits?: Partial<EditSettings> | null
): boolean {
  if (!edits) return false;
  const e = normalizeEditSettings(edits);
  return (
    e.nrLuminance > 1e-4 ||
    e.nrColor > 1e-4 ||
    e.nrNightMode ||
    Math.abs(e.nrDetail - 50) > 1e-4 ||
    Math.abs(e.nrSmoothness - 50) > 1e-4
  );
}

export function hasPerspectiveEdits(
  edits?: Partial<EditSettings> | null
): boolean {
  if (!edits) return false;
  const e = normalizeEditSettings(edits);
  return (
    Math.abs(e.perspectiveVertical) > 1e-4 ||
    Math.abs(e.perspectiveHorizontal) > 1e-4
  );
}

export function hasGeometryEdits(
  edits?: Partial<EditSettings> | null
): boolean {
  return hasCropEdits(edits) || hasPerspectiveEdits(edits);
}

function hasNonIdentityTcaTuple(t?: readonly [number, number, number]): boolean {
  if (!t) return false;
  return Math.abs(t[0] - 1.0) > 1e-6 || Math.abs(t[1]) > 1e-6 || Math.abs(t[2]) > 1e-6;
}

function hasNonZeroPolyTuple(p?: readonly [number, number, number]): boolean {
  if (!p) return false;
  return Math.abs(p[0]) > 1e-6 || Math.abs(p[1]) > 1e-6 || Math.abs(p[2]) > 1e-6;
}

function areTuple3Equal(
  a?: readonly [number, number, number],
  b?: readonly [number, number, number],
  defaultFirst = 0
): boolean {
  const a0 = a ? a[0] : defaultFirst;
  const a1 = a ? a[1] : 0;
  const a2 = a ? a[2] : 0;
  const b0 = b ? b[0] : defaultFirst;
  const b1 = b ? b[1] : 0;
  const b2 = b ? b[2] : 0;
  return (
    Math.abs(a0 - b0) < 1e-6 &&
    Math.abs(a1 - b1) < 1e-6 &&
    Math.abs(a2 - b2) < 1e-6
  );
}

export function hasLensCorrectionsEdits(
  edits?: Partial<EditSettings> | null
): boolean {
  if (!edits) return false;
  const e = normalizeEditSettings(edits);
  return (
    Math.abs(e.lensDistortion) > 1e-4 ||
    Math.abs(e.lensDistortionK2) > 1e-4 ||
    Math.abs(e.lensChromaticAberration) > 1e-4 ||
    Math.abs(e.lensCaBlue) > 1e-4 ||
    e.lensDefringe > 1e-4 ||
    e.lensDefringeGreen > 1e-4 ||
    Math.abs(e.lensVignette) > 1e-4 ||
    Math.abs(e.lensVignetteK2) > 1e-4 ||
    hasNonIdentityTcaTuple(e.lensTcaRed) ||
    hasNonIdentityTcaTuple(e.lensTcaBlue) ||
    hasNonZeroPolyTuple(e.lensVignettePoly)
  );
}

export function isCopyGroupModified(
  edits: EditSettings,
  group: CopyGroupKey
): boolean {
  switch (group) {
    case "toneCurve":
      return hasToneCurveEdits(edits);
    case "hsl":
      return hasHslEdits(edits.hsl) || edits.bwEnabled || hasBwMixEdits(edits.bwMix);
    case "effects":
      return hasEffectsEdits(edits);
    case "colorGrading":
      return hasColorGradingEdits(edits);
    case "detail":
      return hasDetailGrainEdits(edits) || hasNoiseReductionEdits(edits);
    case "cropTransform":
      return hasCropEdits(edits);
    case "masks":
      return hasMaskEdits(edits.masks);
    case "calibration":
      return hasCalibrationEdits(edits);
    case "spots":
      return hasSpotEdits(edits.spots);
  }
}

export function buildClipboardEdits(
  sourceEdits: EditSettings,
  selectedKeys: readonly EditSettingKey[],
  selectedGroups: readonly CopyGroupKey[] = []
): Partial<EditSettings> {
  const src = normalizeEditSettings(sourceEdits);
  const partial: Partial<EditSettings> = {};

  for (const key of selectedKeys) {
    partial[key] = src[key];
  }

  for (const group of selectedGroups) {
    switch (group) {
      case "toneCurve":
        partial.curveHighlights = src.curveHighlights;
        partial.curveLights = src.curveLights;
        partial.curveDarks = src.curveDarks;
        partial.curveShadows = src.curveShadows;
        partial.pointCurveRgb = cloneCurvePoints(src.pointCurveRgb);
        partial.pointCurveRed = cloneCurvePoints(src.pointCurveRed);
        partial.pointCurveGreen = cloneCurvePoints(src.pointCurveGreen);
        partial.pointCurveBlue = cloneCurvePoints(src.pointCurveBlue);
        break;
      case "hsl":
        partial.hsl = cloneHslAdjustments(src.hsl);
        partial.bwEnabled = src.bwEnabled;
        partial.bwMix = cloneBwMix(src.bwMix);
        break;
      case "effects":
        partial.texture = src.texture;
        partial.clarity = src.clarity;
        partial.dehaze = src.dehaze;
        partial.vignette = src.vignette;
        partial.halationAmount = src.halationAmount;
        partial.halationThreshold = src.halationThreshold;
        partial.halationSpread = src.halationSpread;
        break;
      case "colorGrading":
        partial.splitHighlightHue = src.splitHighlightHue;
        partial.splitHighlightSat = src.splitHighlightSat;
        partial.splitMidtoneHue = src.splitMidtoneHue;
        partial.splitMidtoneSat = src.splitMidtoneSat;
        partial.splitShadowHue = src.splitShadowHue;
        partial.splitShadowSat = src.splitShadowSat;
        partial.splitBalance = src.splitBalance;
        partial.splitShadowLum = src.splitShadowLum;
        partial.splitMidtoneLum = src.splitMidtoneLum;
        partial.splitHighlightLum = src.splitHighlightLum;
        partial.splitBlending = src.splitBlending;
        break;
      case "detail":
        partial.sharpness = src.sharpness;
        partial.grainAmount = src.grainAmount;
        if (typeof src.grainSize === "number") partial.grainSize = src.grainSize;
        partial.nrLuminance = src.nrLuminance;
        partial.nrColor = src.nrColor;
        partial.nrDetail = src.nrDetail;
        partial.nrSmoothness = src.nrSmoothness;
        partial.nrNightMode = src.nrNightMode;
        break;
      case "cropTransform":
        partial.cropX = src.cropX;
        partial.cropY = src.cropY;
        partial.cropW = src.cropW;
        partial.cropH = src.cropH;
        partial.straighten = src.straighten;
        partial.rotation = src.rotation;
        partial.flipH = src.flipH;
        partial.flipV = src.flipV;
        partial.perspectiveVertical = src.perspectiveVertical;
        partial.perspectiveHorizontal = src.perspectiveHorizontal;
        break;
      case "masks":
        partial.masks = cloneMaskLayers(src.masks, false);
        break;
      case "calibration":
        partial.calShadowTint = src.calShadowTint;
        partial.calRedHue = src.calRedHue;
        partial.calRedSat = src.calRedSat;
        partial.calGreenHue = src.calGreenHue;
        partial.calGreenSat = src.calGreenSat;
        partial.calBlueHue = src.calBlueHue;
        partial.calBlueSat = src.calBlueSat;
        break;
      case "spots":
        partial.spots = cloneSpotRemovals(src.spots, false);
        break;
    }
  }

  return partial;
}

export function applyClipboardToEdits(
  targetEdits: EditSettings,
  clipboard: EditClipboard
): EditSettings {
  const patch: Partial<EditSettings> = { ...clipboard.edits };
  if (clipboard.edits.hsl) {
    patch.hsl = cloneHslAdjustments(clipboard.edits.hsl);
  }
  if (clipboard.edits.bwMix) {
    patch.bwMix = cloneBwMix(clipboard.edits.bwMix);
  }
  if (Array.isArray(clipboard.edits.masks)) {
    patch.masks = cloneMaskLayers(clipboard.edits.masks, true);
  }
  if (Array.isArray(clipboard.edits.spots)) {
    patch.spots = cloneSpotRemovals(clipboard.edits.spots, true);
  }
  if (Array.isArray(clipboard.edits.pointCurveRgb)) {
    patch.pointCurveRgb = cloneCurvePoints(clipboard.edits.pointCurveRgb);
  }
  if (Array.isArray(clipboard.edits.pointCurveRed)) {
    patch.pointCurveRed = cloneCurvePoints(clipboard.edits.pointCurveRed);
  }
  if (Array.isArray(clipboard.edits.pointCurveGreen)) {
    patch.pointCurveGreen = cloneCurvePoints(clipboard.edits.pointCurveGreen);
  }
  if (Array.isArray(clipboard.edits.pointCurveBlue)) {
    patch.pointCurveBlue = cloneCurvePoints(clipboard.edits.pointCurveBlue);
  }
  if (clipboard.edits.lut3d) {
    patch.lut3d = cloneLut3d(clipboard.edits.lut3d);
  }
  return normalizeEditSettings({ ...targetEdits, ...patch });
}

export function hasEdits(edits?: Partial<EditSettings> | null): boolean {
  if (!edits) return false;
  const e = normalizeEditSettings(edits);
  return (
    e.cameraProfile !== "standard" ||
    Math.abs(e.temperature) > 1e-4 ||
    Math.abs(e.tint) > 1e-4 ||
    Math.abs(e.exposure) > 1e-4 ||
    Math.abs(e.contrast) > 1e-4 ||
    Math.abs(e.highlights) > 1e-4 ||
    Math.abs(e.shadows) > 1e-4 ||
    Math.abs(e.whites) > 1e-4 ||
    Math.abs(e.blacks) > 1e-4 ||
    Math.abs(e.vibrance) > 1e-4 ||
    Math.abs(e.saturation) > 1e-4 ||
    hasCropEdits(e) ||
    hasPerspectiveEdits(e) ||
    hasEffectsEdits(e) ||
    hasToneCurveEdits(e) ||
    hasHslEdits(e.hsl) ||
    e.bwEnabled ||
    hasBwMixEdits(e.bwMix) ||
    e.splitHighlightSat > 1e-4 ||
    e.splitMidtoneSat > 1e-4 ||
    e.splitShadowSat > 1e-4 ||
    Math.abs(e.splitBalance) > 1e-4 ||
    Math.abs(e.splitShadowLum) > 1e-4 ||
    Math.abs(e.splitMidtoneLum) > 1e-4 ||
    Math.abs(e.splitHighlightLum) > 1e-4 ||
    Math.abs(e.splitBlending - 50) > 1e-4 ||
    hasDetailGrainEdits(e) ||
    e.masks.length > 0 ||
    hasLensCorrectionsEdits(e) ||
    e.spots.length > 0 ||
    hasCalibrationEdits(e) ||
    hasNoiseReductionEdits(e) ||
    hasLut3dEdits(e.lut3d)
  );
}

function areMaskLayersEqual(a: MaskLayer, b: MaskLayer): boolean {
  if (
    a.id !== b.id ||
    a.name !== b.name ||
    a.type !== b.type ||
    a.enabled !== b.enabled ||
    a.inverted !== b.inverted ||
    Math.abs(a.feather - b.feather) >= 1e-4 ||
    Math.abs(a.startX - b.startX) >= 1e-4 ||
    Math.abs(a.startY - b.startY) >= 1e-4 ||
    Math.abs(a.endX - b.endX) >= 1e-4 ||
    Math.abs(a.endY - b.endY) >= 1e-4 ||
    Math.abs(a.centerX - b.centerX) >= 1e-4 ||
    Math.abs(a.centerY - b.centerY) >= 1e-4 ||
    Math.abs(a.radiusX - b.radiusX) >= 1e-4 ||
    Math.abs(a.radiusY - b.radiusY) >= 1e-4 ||
    Math.abs(a.lumaMin - b.lumaMin) >= 1e-4 ||
    Math.abs(a.lumaMax - b.lumaMax) >= 1e-4 ||
    Math.abs(a.colorHue - b.colorHue) >= 1e-4 ||
    Math.abs(a.colorSatMin - b.colorSatMin) >= 1e-4 ||
    Math.abs(a.colorRange - b.colorRange) >= 1e-4 ||
    Math.abs(a.colorFeather - b.colorFeather) >= 1e-4
  ) {
    return false;
  }
  const aStrokes = a.brushStrokes ?? [];
  const bStrokes = b.brushStrokes ?? [];
  if (aStrokes.length !== bStrokes.length) return false;
  for (let i = 0; i < aStrokes.length; i++) {
    const sa = aStrokes[i];
    const sb = bStrokes[i];
    if (
      sa.erase !== sb.erase ||
      Math.abs(sa.x0 - sb.x0) >= 1e-4 ||
      Math.abs(sa.y0 - sb.y0) >= 1e-4 ||
      Math.abs(sa.x1 - sb.x1) >= 1e-4 ||
      Math.abs(sa.y1 - sb.y1) >= 1e-4 ||
      Math.abs(sa.radius - sb.radius) >= 1e-4 ||
      Math.abs(sa.feather - sb.feather) >= 1e-4 ||
      Math.abs(sa.flow - sb.flow) >= 1e-4
    ) {
      return false;
    }
  }
  if (
    Math.abs((a.density ?? 100) - (b.density ?? 100)) >= 1e-4 ||
    Math.abs((a.refineEdge ?? 0) - (b.refineEdge ?? 0)) >= 1e-4
  ) {
    return false;
  }
  if (Boolean(a.alphaMap) !== Boolean(b.alphaMap)) return false;
  if (
    a.alphaMap &&
    b.alphaMap &&
    (a.alphaMap.width !== b.alphaMap.width ||
      a.alphaMap.height !== b.alphaMap.height ||
      a.alphaMap.data !== b.alphaMap.data)
  ) {
    return false;
  }
  const ia = clampMaskIntersect(a.intersect);
  const ib = clampMaskIntersect(b.intersect);
  if (
    ia.mode !== ib.mode ||
    Math.abs(ia.lumaMin - ib.lumaMin) >= 1e-4 ||
    Math.abs(ia.lumaMax - ib.lumaMax) >= 1e-4 ||
    Math.abs(ia.colorHue - ib.colorHue) >= 1e-4 ||
    Math.abs(ia.colorRange - ib.colorRange) >= 1e-4 ||
    Math.abs(ia.colorSatMin - ib.colorSatMin) >= 1e-4 ||
    Math.abs(ia.feather - ib.feather) >= 1e-4
  ) {
    return false;
  }
  const aa = a.adjustments;
  const ba = b.adjustments;
  return (
    Math.abs(aa.exposure - ba.exposure) < 1e-4 &&
    Math.abs(aa.contrast - ba.contrast) < 1e-4 &&
    Math.abs(aa.highlights - ba.highlights) < 1e-4 &&
    Math.abs(aa.shadows - ba.shadows) < 1e-4 &&
    Math.abs(aa.temperature - ba.temperature) < 1e-4 &&
    Math.abs(aa.tint - ba.tint) < 1e-4 &&
    Math.abs(aa.saturation - ba.saturation) < 1e-4 &&
    Math.abs(aa.clarity - ba.clarity) < 1e-4 &&
    Math.abs(aa.sharpness - ba.sharpness) < 1e-4
  );
}

function areCurvePointsEqual(
  a: readonly CurvePoint[],
  b: readonly CurvePoint[]
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (Math.abs(a[i].x - b[i].x) >= 1e-4 || Math.abs(a[i].y - b[i].y) >= 1e-4) {
      return false;
    }
  }
  return true;
}

function areSpotRemovalsEqual(a: SpotRemoval, b: SpotRemoval): boolean {
  return (
    a.id === b.id &&
    a.mode === b.mode &&
    Math.abs(a.targetX - b.targetX) < 1e-4 &&
    Math.abs(a.targetY - b.targetY) < 1e-4 &&
    Math.abs(a.sourceX - b.sourceX) < 1e-4 &&
    Math.abs(a.sourceY - b.sourceY) < 1e-4 &&
    Math.abs(a.radius - b.radius) < 1e-4 &&
    Math.abs(a.feather - b.feather) < 1e-4 &&
    Math.abs(a.opacity - b.opacity) < 1e-4
  );
}

const SCALAR_KEYS: readonly (keyof EditSettings)[] = [
  "temperature", "tint", "exposure", "contrast", "highlights", "shadows",
  "whites", "blacks", "vibrance", "saturation", "cropX", "cropY", "cropW",
  "cropH", "straighten", "texture", "clarity", "dehaze", "vignette", "curveHighlights",
  "curveLights", "curveDarks", "curveShadows", "splitHighlightHue",
  "splitHighlightSat", "splitMidtoneHue", "splitMidtoneSat", "splitShadowHue",
  "splitShadowSat", "splitBalance", "splitShadowLum", "splitMidtoneLum",
  "splitHighlightLum", "splitBlending",
  "sharpness", "grainAmount", "lensDistortion", "lensDistortionK2", "lensChromaticAberration",
  "lensCaBlue", "lensDefringe", "lensDefringeGreen", "lensVignette", "lensVignetteK2",
  "perspectiveVertical", "perspectiveHorizontal",
  "calShadowTint", "calRedHue", "calRedSat",
  "calGreenHue", "calGreenSat", "calBlueHue", "calBlueSat", "nrLuminance",
  "nrColor", "nrDetail", "nrSmoothness",
  "halationAmount", "halationThreshold", "halationSpread",
];

export function areEditsEqual(a: EditSettings, b: EditSettings): boolean {
  const na = normalizeEditSettings(a);
  const nb = normalizeEditSettings(b);
  if (
    na.processVersion !== nb.processVersion ||
    na.cameraProfile !== nb.cameraProfile ||
    na.rotation !== nb.rotation ||
    na.flipH !== nb.flipH ||
    na.flipV !== nb.flipV ||
    na.bwEnabled !== nb.bwEnabled ||
    na.nrNightMode !== nb.nrNightMode ||
    na.lensConstrainCrop !== nb.lensConstrainCrop ||
    Math.abs((na.grainSize ?? 0) - (nb.grainSize ?? 0)) >= 1e-4 ||
    !areTuple3Equal(na.lensTcaRed, nb.lensTcaRed, 1.0) ||
    !areTuple3Equal(na.lensTcaBlue, nb.lensTcaBlue, 1.0) ||
    !areTuple3Equal(na.lensVignettePoly, nb.lensVignettePoly, 0.0)
  ) {
    return false;
  }
  for (const key of SCALAR_KEYS) {
    if (Math.abs((na[key] as number) - (nb[key] as number)) >= 1e-4) {
      return false;
    }
  }
  for (const band of HSL_COLOR_BANDS) {
    const ba = na.hsl[band];
    const bb = nb.hsl[band];
    if (
      Math.abs(ba.h - bb.h) >= 1e-4 ||
      Math.abs(ba.s - bb.s) >= 1e-4 ||
      Math.abs(ba.l - bb.l) >= 1e-4 ||
      Math.abs(na.bwMix[band] - nb.bwMix[band]) >= 1e-4
    ) {
      return false;
    }
  }
  if (na.masks.length !== nb.masks.length) return false;
  for (let i = 0; i < na.masks.length; i++) {
    if (!areMaskLayersEqual(na.masks[i], nb.masks[i])) return false;
  }
  if (
    !areCurvePointsEqual(na.pointCurveRgb, nb.pointCurveRgb) ||
    !areCurvePointsEqual(na.pointCurveRed, nb.pointCurveRed) ||
    !areCurvePointsEqual(na.pointCurveGreen, nb.pointCurveGreen) ||
    !areCurvePointsEqual(na.pointCurveBlue, nb.pointCurveBlue)
  ) {
    return false;
  }
  if (na.spots.length !== nb.spots.length) return false;
  for (let i = 0; i < na.spots.length; i++) {
    if (!areSpotRemovalsEqual(na.spots[i], nb.spots[i])) return false;
  }
  if (!areLut3dEqual(na.lut3d, nb.lut3d)) return false;
  return true;
}
