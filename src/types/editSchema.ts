import {
  HslAdjustments,
  HslBandValues,
  MAX_MASK_LAYERS,
  clampMaskLayer,
  clampNumber,
  cleanZero,
  normalizeBwMix,
  normalizeRotation,
} from "./editsPrimitives";
import {
  MAX_SPOTS,
  clampSpotRemoval,
  sanitizeCurvePoints,
} from "./editsCurveSpot";
import { normalizeLut3d } from "./editsLut3d";
import {
  EditSettingKey,
  EditSettings,
  normalizeCameraProfile,
  normalizeProcessVersion,
} from "./editSchemaDefaults";

export * from "./editSchemaDefaults";

export interface SliderSpec {
  key: EditSettingKey;
  label: string;
  group: "White Balance" | "Tone" | "Presence";
  min: number;
  max: number;
  step: number;
  decimals: number;
  trackClass?: string;
}

export const EDIT_SLIDER_SPECS: readonly SliderSpec[] = [
  { key: "temperature", label: "Temp", group: "White Balance", min: -100, max: 100, step: 1, decimals: 0, trackClass: "slider-track-temperature" },
  { key: "tint", label: "Tint", group: "White Balance", min: -100, max: 100, step: 1, decimals: 0, trackClass: "slider-track-tint" },
  { key: "exposure", label: "Exposure", group: "Tone", min: -5.0, max: 5.0, step: 0.05, decimals: 2, trackClass: "slider-track-exposure" },
  { key: "contrast", label: "Contrast", group: "Tone", min: -100, max: 100, step: 1, decimals: 0 },
  { key: "highlights", label: "Highlights", group: "Tone", min: -100, max: 100, step: 1, decimals: 0, trackClass: "slider-track-highlights" },
  { key: "shadows", label: "Shadows", group: "Tone", min: -100, max: 100, step: 1, decimals: 0, trackClass: "slider-track-shadows" },
  { key: "whites", label: "Whites", group: "Tone", min: -100, max: 100, step: 1, decimals: 0 },
  { key: "blacks", label: "Blacks", group: "Tone", min: -100, max: 100, step: 1, decimals: 0 },
  { key: "vibrance", label: "Vibrance", group: "Presence", min: -100, max: 100, step: 1, decimals: 0, trackClass: "slider-track-vibrance" },
  { key: "saturation", label: "Saturation", group: "Presence", min: -100, max: 100, step: 1, decimals: 0, trackClass: "slider-track-saturation" },
] as const;

function normalizeHslBand(band?: Partial<HslBandValues> | null): HslBandValues {
  const c100 = (v: unknown): number =>
    cleanZero(typeof v === "number" ? clampNumber(v, -100, 100, 0) : 0, 100);
  return { h: c100(band?.h), s: c100(band?.s), l: c100(band?.l) };
}

/**
 * Upgrades partial / legacy Sprint 1-8 EditSettings cleanly to the full schema
 * (with cropW = 1.0, cropH = 1.0, masks = [], identity point curves) and clamps all values.
 */
export function normalizeEditSettings(
  input?: Partial<EditSettings> | null
): EditSettings {
  const src = input ?? {};
  const clamp100 = (v: number | undefined): number =>
    cleanZero(clampNumber(v ?? 0, -100, 100, 0), 100);
  const clamp0to100 = (v: number | undefined): number =>
    cleanZero(clampNumber(v ?? 0, 0, 100, 0), 100);
  const clampHue360 = (v: number | undefined): number =>
    cleanZero(clampNumber(v ?? 0, 0, 360, 0), 100);

  const rawCropW =
    typeof src.cropW === "number" && Number.isFinite(src.cropW) ? src.cropW : 1.0;
  const rawCropH =
    typeof src.cropH === "number" && Number.isFinite(src.cropH) ? src.cropH : 1.0;
  const cropW = cleanZero(clampNumber(rawCropW, 0.05, 1.0, 1.0), 1_000_000);
  const cropH = cleanZero(clampNumber(rawCropH, 0.05, 1.0, 1.0), 1_000_000);
  const rawCropX =
    typeof src.cropX === "number" && Number.isFinite(src.cropX) ? src.cropX : 0;
  const rawCropY =
    typeof src.cropY === "number" && Number.isFinite(src.cropY) ? src.cropY : 0;

  const srcHsl = src.hsl;
  const hsl: HslAdjustments = {
    red: normalizeHslBand(srcHsl?.red),
    orange: normalizeHslBand(srcHsl?.orange),
    yellow: normalizeHslBand(srcHsl?.yellow),
    green: normalizeHslBand(srcHsl?.green),
    aqua: normalizeHslBand(srcHsl?.aqua),
    blue: normalizeHslBand(srcHsl?.blue),
    purple: normalizeHslBand(srcHsl?.purple),
    magenta: normalizeHslBand(srcHsl?.magenta),
  };

  const result: EditSettings = {
    processVersion: normalizeProcessVersion(src.processVersion),
    cameraProfile: normalizeCameraProfile(src.cameraProfile),
    temperature: clamp100(src.temperature),
    tint: clamp100(src.tint),
    exposure: cleanZero(clampNumber(src.exposure ?? 0, -5.0, 5.0, 0), 100),
    contrast: clamp100(src.contrast),
    highlights: clamp100(src.highlights),
    shadows: clamp100(src.shadows),
    whites: clamp100(src.whites),
    blacks: clamp100(src.blacks),
    vibrance: clamp100(src.vibrance),
    saturation: clamp100(src.saturation),
    cropX: cleanZero(clampNumber(rawCropX, 0.0, Math.max(0, 1.0 - cropW), 0), 1_000_000),
    cropY: cleanZero(clampNumber(rawCropY, 0.0, Math.max(0, 1.0 - cropH), 0), 1_000_000),
    cropW,
    cropH,
    straighten: cleanZero(clampNumber(src.straighten ?? 0, -45.0, 45.0, 0), 100),
    rotation: normalizeRotation(src.rotation),
    flipH: Boolean(src.flipH),
    flipV: Boolean(src.flipV),
    texture: clamp100(src.texture),
    clarity: clamp100(src.clarity),
    dehaze: clamp100(src.dehaze),
    vignette: clamp100(src.vignette),
    curveHighlights: clamp100(src.curveHighlights),
    curveLights: clamp100(src.curveLights),
    curveDarks: clamp100(src.curveDarks),
    curveShadows: clamp100(src.curveShadows),
    hsl,
    bwEnabled: Boolean(src.bwEnabled),
    bwMix: normalizeBwMix(src.bwMix),
    splitHighlightHue: clampHue360(src.splitHighlightHue),
    splitHighlightSat: clamp0to100(src.splitHighlightSat),
    splitMidtoneHue: clampHue360(src.splitMidtoneHue),
    splitMidtoneSat: clamp0to100(src.splitMidtoneSat),
    splitShadowHue: clampHue360(src.splitShadowHue),
    splitShadowSat: clamp0to100(src.splitShadowSat),
    splitBalance: clamp100(src.splitBalance),
    splitShadowLum: clamp100(src.splitShadowLum),
    splitMidtoneLum: clamp100(src.splitMidtoneLum),
    splitHighlightLum: clamp100(src.splitHighlightLum),
    splitBlending: cleanZero(clampNumber(src.splitBlending ?? 50, 0, 100, 50), 100),
    sharpness: clamp0to100(src.sharpness),
    grainAmount: clamp0to100(src.grainAmount),
    masks: Array.isArray(src.masks)
      ? src.masks.slice(0, MAX_MASK_LAYERS).map((m, idx) => clampMaskLayer(m, idx + 1))
      : [],
    lensDistortion: clamp100(src.lensDistortion),
    lensDistortionK2: clamp100(src.lensDistortionK2),
    lensConstrainCrop:
      typeof src.lensConstrainCrop === "boolean" ? src.lensConstrainCrop : true,
    lensChromaticAberration: clamp100(src.lensChromaticAberration),
    lensCaBlue: clamp100(src.lensCaBlue),
    lensDefringe: clamp0to100(src.lensDefringe),
    lensDefringeGreen: clamp0to100(src.lensDefringeGreen),
    lensVignette: clamp100(src.lensVignette),
    lensVignetteK2: clamp100(src.lensVignetteK2),
    perspectiveVertical: clamp100(src.perspectiveVertical),
    perspectiveHorizontal: clamp100(src.perspectiveHorizontal),
    pointCurveRgb: sanitizeCurvePoints(src.pointCurveRgb),
    pointCurveRed: sanitizeCurvePoints(src.pointCurveRed),
    pointCurveGreen: sanitizeCurvePoints(src.pointCurveGreen),
    pointCurveBlue: sanitizeCurvePoints(src.pointCurveBlue),
    spots: Array.isArray(src.spots)
      ? src.spots.slice(0, MAX_SPOTS).map((s) => clampSpotRemoval(s))
      : [],
    calShadowTint: clamp100(src.calShadowTint),
    calRedHue: clamp100(src.calRedHue),
    calRedSat: clamp100(src.calRedSat),
    calGreenHue: clamp100(src.calGreenHue),
    calGreenSat: clamp100(src.calGreenSat),
    calBlueHue: clamp100(src.calBlueHue),
    calBlueSat: clamp100(src.calBlueSat),
    nrLuminance: clamp0to100(src.nrLuminance),
    nrColor: clamp0to100(src.nrColor),
    nrDetail: cleanZero(clampNumber(src.nrDetail ?? 50, 0, 100, 50), 100),
    nrSmoothness: cleanZero(clampNumber(src.nrSmoothness ?? 50, 0, 100, 50), 100),
    nrNightMode: Boolean(src.nrNightMode),
    lut3d: normalizeLut3d(src.lut3d),
    halationAmount: clamp0to100(src.halationAmount),
    halationThreshold: cleanZero(clampNumber(src.halationThreshold ?? 82, 50, 98, 82), 100),
    halationSpread: cleanZero(clampNumber(src.halationSpread ?? 50, 10, 100, 50), 100),
  };

  if (typeof src.grainSize === "number" && Number.isFinite(src.grainSize)) {
    result.grainSize = clamp0to100(src.grainSize);
  }
  if (
    Array.isArray(src.lensTcaRed) &&
    src.lensTcaRed.length === 3 &&
    src.lensTcaRed.every((v) => typeof v === "number" && Number.isFinite(v)) &&
    src.lensTcaRed[0] > 0.5 &&
    Math.abs(src.lensTcaRed[0] - 1.0) +
      Math.abs(src.lensTcaRed[1]) +
      Math.abs(src.lensTcaRed[2]) >
      1e-5
  ) {
    result.lensTcaRed = [
      clampNumber(src.lensTcaRed[0], 0.95, 1.05, 1.0),
      clampNumber(src.lensTcaRed[1], -0.05, 0.05, 0.0),
      clampNumber(src.lensTcaRed[2], -0.05, 0.05, 0.0),
    ];
  }
  if (
    Array.isArray(src.lensTcaBlue) &&
    src.lensTcaBlue.length === 3 &&
    src.lensTcaBlue.every((v) => typeof v === "number" && Number.isFinite(v)) &&
    src.lensTcaBlue[0] > 0.5 &&
    Math.abs(src.lensTcaBlue[0] - 1.0) +
      Math.abs(src.lensTcaBlue[1]) +
      Math.abs(src.lensTcaBlue[2]) >
      1e-5
  ) {
    result.lensTcaBlue = [
      clampNumber(src.lensTcaBlue[0], 0.95, 1.05, 1.0),
      clampNumber(src.lensTcaBlue[1], -0.05, 0.05, 0.0),
      clampNumber(src.lensTcaBlue[2], -0.05, 0.05, 0.0),
    ];
  }
  if (
    Array.isArray(src.lensVignettePoly) &&
    src.lensVignettePoly.length === 3 &&
    src.lensVignettePoly.every((v) => typeof v === "number" && Number.isFinite(v)) &&
    Math.abs(src.lensVignettePoly[0]) +
      Math.abs(src.lensVignettePoly[1]) +
      Math.abs(src.lensVignettePoly[2]) >
      1e-5
  ) {
    result.lensVignettePoly = [
      clampNumber(src.lensVignettePoly[0], -2.0, 2.0, 0.0),
      clampNumber(src.lensVignettePoly[1], -2.0, 2.0, 0.0),
      clampNumber(src.lensVignettePoly[2], -2.0, 2.0, 0.0),
    ];
  }

  return result;
}

export function clampEditSettings(
  input?: Partial<EditSettings> | null
): EditSettings {
  return normalizeEditSettings(input);
}

export function formatEditValue(key: EditSettingKey, value: number): string {
  const clean = Math.abs(value) < 1e-6 ? 0 : value;
  if (key === "exposure") {
    const formatted = clean.toFixed(2);
    return clean > 0 ? `+${formatted}` : formatted;
  }
  if (key === "straighten") {
    const formatted = clean.toFixed(1);
    return clean > 0 ? `+${formatted}°` : `${formatted}°`;
  }
  if (
    key === "splitHighlightHue" ||
    key === "splitMidtoneHue" ||
    key === "splitShadowHue"
  ) {
    return `${Math.round(clean)}°`;
  }
  if (
    key === "splitHighlightSat" ||
    key === "splitMidtoneSat" ||
    key === "splitShadowSat" ||
    key === "splitBlending" ||
    key === "sharpness" ||
    key === "grainAmount" ||
    key === "lensDefringe" ||
    key === "lensDefringeGreen" ||
    key === "nrLuminance" ||
    key === "nrColor" ||
    key === "nrDetail" ||
    key === "nrSmoothness" ||
    key === "halationAmount" ||
    key === "halationThreshold" ||
    key === "halationSpread"
  ) {
    return String(Math.round(clean));
  }
  const rounded = Math.round(clean);
  return rounded > 0 ? `+${rounded}` : String(rounded);
}
