import {
  BwMixAdjustments,
  DEFAULT_BW_MIX_ADJUSTMENTS,
  DEFAULT_HSL_ADJUSTMENTS,
  HslAdjustments,
  HslBandValues,
  MAX_MASK_LAYERS,
  MaskLayer,
  RotationDegrees,
  clampMaskLayer,
  clampNumber,
  cleanZero,
  createDefaultBwMix,
  createDefaultHslAdjustments,
  normalizeBwMix,
  normalizeRotation,
} from "./editsPrimitives";
import {
  CurvePoint,
  DEFAULT_IDENTITY_CURVE,
  MAX_SPOTS,
  SpotRemoval,
  clampSpotRemoval,
  createIdentityCurve,
  sanitizeCurvePoints,
} from "./editsCurveSpot";
import {
  DEFAULT_LUT3D_SETTINGS,
  Lut3dSettings,
  createDefaultLut3d,
  normalizeLut3d,
} from "./editsLut3d";

export type ProcessVersion = 1 | 2;
export type HdrFboMode = "rgba16f" | "rgba8";

export function normalizeProcessVersion(input?: unknown): ProcessVersion {
  return input === 1 ? 1 : 2;
}

export type CameraProfile =
  | "standard"
  | "portrait"
  | "landscape"
  | "neutral"
  | "monochrome";

export const CAMERA_PROFILES: readonly CameraProfile[] = [
  "standard",
  "portrait",
  "landscape",
  "neutral",
  "monochrome",
] as const;

export const CAMERA_PROFILE_LABELS: Record<CameraProfile, string> = {
  standard: "Camera Standard",
  portrait: "Camera Portrait",
  landscape: "Camera Landscape",
  neutral: "Camera Neutral",
  monochrome: "Camera Monochrome",
};

export function normalizeCameraProfile(input?: unknown): CameraProfile {
  if (typeof input === "string") {
    const lower = input.trim().toLowerCase();
    if (
      lower === "standard" ||
      lower === "portrait" ||
      lower === "landscape" ||
      lower === "neutral" ||
      lower === "monochrome"
    ) {
      return lower;
    }
  }
  return "standard";
}

export interface EditSettings {
  // --- Deepening Sprint D2 Pipeline Process Version (1 = legacy Sprint 1-10, 2 = HDR C1 Filmic) ---
  processVersion: ProcessVersion; // default 2

  // --- Sprint 9 RAW & Camera Color Profile ---
  cameraProfile: CameraProfile; // default "standard"

  // --- Sprint 1 Basic ---
  temperature: number; // -100..100, default 0 (step 1)
  tint: number; // -100..100, default 0 (step 1)
  exposure: number; // -5.0..5.0, default 0.0 (step 0.05)
  contrast: number; // -100..100, default 0 (step 1)
  highlights: number; // -100..100, default 0 (step 1)
  shadows: number; // -100..100, default 0 (step 1)
  whites: number; // -100..100, default 0 (step 1)
  blacks: number; // -100..100, default 0 (step 1)
  vibrance: number; // -100..100, default 0 (step 1)
  saturation: number; // -100..100, default 0 (step 1)

  // --- Sprint 3 Crop & Geometry ---
  cropX: number; // 0.0..0.95, default 0.0
  cropY: number; // 0.0..0.95, default 0.0
  cropW: number; // 0.05..1.0, default 1.0
  cropH: number; // 0.05..1.0, default 1.0
  straighten: number; // -45.0..45.0 degrees, default 0.0
  rotation: RotationDegrees; // 0 | 90 | 180 | 270, default 0 (clockwise)
  flipH: boolean; // default false
  flipV: boolean; // default false

  // --- Sprint 3 & D11 Presence & Effects ---
  texture: number; // -100..100, default 0 (ARCH-046 Band-Pass Edge-Stopped Texture)
  clarity: number; // -100..100, default 0
  dehaze: number; // -100..100, default 0
  vignette: number; // -100..100, default 0

  // --- Sprint 3 Parametric Tone Curve ---
  curveHighlights: number; // -100..100, default 0
  curveLights: number; // -100..100, default 0
  curveDarks: number; // -100..100, default 0
  curveShadows: number; // -100..100, default 0

  // --- Sprint 3 8-Channel HSL / Color Mixer ---
  hsl: HslAdjustments;

  // --- Deepening Sprint D13: 8-Channel B&W Luminance Mixer (ARCH-054) ---
  bwEnabled: boolean; // default false
  bwMix: BwMixAdjustments; // default all 0

  // --- Sprint 4 & D10 3-Way Color Grading (Shadows / Midtones / Highlights) & Detail/Grain ---
  splitHighlightHue: number; // 0.0..360.0, default 0
  splitHighlightSat: number; // 0.0..100.0, default 0
  splitMidtoneHue: number; // 0.0..360.0, default 0
  splitMidtoneSat: number; // 0.0..100.0, default 0
  splitShadowHue: number; // 0.0..360.0, default 0
  splitShadowSat: number; // 0.0..100.0, default 0
  splitBalance: number; // -100.0..100.0, default 0
  splitShadowLum: number; // -100.0..100.0, default 0
  splitMidtoneLum: number; // -100.0..100.0, default 0
  splitHighlightLum: number; // -100.0..100.0, default 0
  splitBlending: number; // 0.0..100.0, default 50
  sharpness: number; // 0.0..100.0, default 0
  grainAmount: number; // 0.0..100.0, default 0
  grainSize?: number; // optional 0.0..100.0

  // --- Sprint 5 Local Adjustments & Selective Masking ---
  masks: MaskLayer[]; // default [], up to MAX_MASK_LAYERS = 8

  // --- Sprint 6 & v0.30 Optical Lens Corrections ---
  lensDistortion: number; // -100..100, default 0
  lensDistortionK2: number; // -100..100, default 0 (2nd-order Brown-Conrady k2*r^4)
  lensConstrainCrop: boolean; // default true (exact inscribed-frame auto-scale)
  lensChromaticAberration: number; // -100..100, default 0
  lensDefringe: number; // 0..100, default 0
  lensVignette: number; // -100..100, default 0

  // --- Deepening Sprint D9 Optical Perspective / Upright Keystone (ARCH-040) ---
  perspectiveVertical: number; // -100..100, default 0
  perspectiveHorizontal: number; // -100..100, default 0

  // --- Sprint 7 Pro Darkroom Mastery ---
  pointCurveRgb: CurvePoint[]; // default [{x:0,y:0},{x:1,y:1}], max 16 pts
  pointCurveRed: CurvePoint[];
  pointCurveGreen: CurvePoint[];
  pointCurveBlue: CurvePoint[];
  spots: SpotRemoval[]; // default [], max 32 spots
  calShadowTint: number; // -100..100, default 0
  calRedHue: number; // -100..100, default 0
  calRedSat: number; // -100..100, default 0
  calGreenHue: number; // -100..100, default 0
  calGreenSat: number; // -100..100, default 0
  calBlueHue: number; // -100..100, default 0
  calBlueSat: number; // -100..100, default 0

  // --- Sprint 8 Studio Finishing (Noise Reduction) ---
  nrLuminance: number; // 0..100, default 0
  nrColor: number; // 0..100, default 0

  // --- Sprint 10 Multi-Scale Night Denoise ---
  nrDetail: number; // 0..100, default 50 (edge & star preservation)
  nrSmoothness: number; // 0..100, default 50 (wide-radius night chroma smoothing)
  nrNightMode: boolean; // default false (engages 2-pass multi-scale NLM pyramid)

  // --- Deepening Sprint D16: True 3D LUT Engine (ARCH-066) ---
  lut3d: Lut3dSettings; // default { id: null, name: null, intensity: 100 }

  // --- Deepening Sprint D18: Physical Film Halation (ARCH-074) ---
  halationAmount: number; // 0..100, default 0
  halationThreshold: number; // 50..98, default 82
  halationSpread: number; // 10..100, default 50
}

export type NumericEditSettingKey =
  | "temperature"
  | "tint"
  | "exposure"
  | "contrast"
  | "highlights"
  | "shadows"
  | "whites"
  | "blacks"
  | "vibrance"
  | "saturation"
  | "cropX"
  | "cropY"
  | "cropW"
  | "cropH"
  | "straighten"
  | "texture"
  | "clarity"
  | "dehaze"
  | "vignette"
  | "curveHighlights"
  | "curveLights"
  | "curveDarks"
  | "curveShadows"
  | "splitHighlightHue"
  | "splitHighlightSat"
  | "splitMidtoneHue"
  | "splitMidtoneSat"
  | "splitShadowHue"
  | "splitShadowSat"
  | "splitBalance"
  | "splitShadowLum"
  | "splitMidtoneLum"
  | "splitHighlightLum"
  | "splitBlending"
  | "sharpness"
  | "grainAmount"
  | "lensDistortion"
  | "lensDistortionK2"
  | "lensChromaticAberration"
  | "lensDefringe"
  | "lensVignette"
  | "perspectiveVertical"
  | "perspectiveHorizontal"
  | "calShadowTint"
  | "calRedHue"
  | "calRedSat"
  | "calGreenHue"
  | "calGreenSat"
  | "calBlueHue"
  | "calBlueSat"
  | "nrLuminance"
  | "nrColor"
  | "nrDetail"
  | "nrSmoothness"
  | "halationAmount"
  | "halationThreshold"
  | "halationSpread";

export type EditSettingKey = NumericEditSettingKey;
export type AnyEditSettingKey = keyof EditSettings;

const EMPTY_MASK_LAYERS: readonly MaskLayer[] = Object.freeze([]);
const EMPTY_SPOTS: readonly SpotRemoval[] = Object.freeze([]);

export const DEFAULT_EDIT_SETTINGS: Readonly<EditSettings> = Object.freeze({
  processVersion: 2,
  cameraProfile: "standard",
  temperature: 0,
  tint: 0,
  exposure: 0,
  contrast: 0,
  highlights: 0,
  shadows: 0,
  whites: 0,
  blacks: 0,
  vibrance: 0,
  saturation: 0,
  cropX: 0,
  cropY: 0,
  cropW: 1,
  cropH: 1,
  straighten: 0,
  rotation: 0,
  flipH: false,
  flipV: false,
  texture: 0,
  clarity: 0,
  dehaze: 0,
  vignette: 0,
  curveHighlights: 0,
  curveLights: 0,
  curveDarks: 0,
  curveShadows: 0,
  hsl: DEFAULT_HSL_ADJUSTMENTS,
  bwEnabled: false,
  bwMix: DEFAULT_BW_MIX_ADJUSTMENTS,
  splitHighlightHue: 0,
  splitHighlightSat: 0,
  splitMidtoneHue: 0,
  splitMidtoneSat: 0,
  splitShadowHue: 0,
  splitShadowSat: 0,
  splitBalance: 0,
  splitShadowLum: 0,
  splitMidtoneLum: 0,
  splitHighlightLum: 0,
  splitBlending: 50,
  sharpness: 0,
  grainAmount: 0,
  masks: EMPTY_MASK_LAYERS as MaskLayer[],
  lensDistortion: 0,
  lensDistortionK2: 0,
  lensConstrainCrop: true,
  lensChromaticAberration: 0,
  lensDefringe: 0,
  lensVignette: 0,
  perspectiveVertical: 0,
  perspectiveHorizontal: 0,
  pointCurveRgb: DEFAULT_IDENTITY_CURVE as CurvePoint[],
  pointCurveRed: DEFAULT_IDENTITY_CURVE as CurvePoint[],
  pointCurveGreen: DEFAULT_IDENTITY_CURVE as CurvePoint[],
  pointCurveBlue: DEFAULT_IDENTITY_CURVE as CurvePoint[],
  spots: EMPTY_SPOTS as SpotRemoval[],
  calShadowTint: 0,
  calRedHue: 0,
  calRedSat: 0,
  calGreenHue: 0,
  calGreenSat: 0,
  calBlueHue: 0,
  calBlueSat: 0,
  nrLuminance: 0,
  nrColor: 0,
  nrDetail: 50,
  nrSmoothness: 50,
  nrNightMode: false,
  lut3d: DEFAULT_LUT3D_SETTINGS,
  halationAmount: 0,
  halationThreshold: 82,
  halationSpread: 50,
});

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
  { key: "exposure", label: "Exposure", group: "Tone", min: -5.0, max: 5.0, step: 0.05, decimals: 2 },
  { key: "contrast", label: "Contrast", group: "Tone", min: -100, max: 100, step: 1, decimals: 0 },
  { key: "highlights", label: "Highlights", group: "Tone", min: -100, max: 100, step: 1, decimals: 0 },
  { key: "shadows", label: "Shadows", group: "Tone", min: -100, max: 100, step: 1, decimals: 0 },
  { key: "whites", label: "Whites", group: "Tone", min: -100, max: 100, step: 1, decimals: 0 },
  { key: "blacks", label: "Blacks", group: "Tone", min: -100, max: 100, step: 1, decimals: 0 },
  { key: "vibrance", label: "Vibrance", group: "Presence", min: -100, max: 100, step: 1, decimals: 0 },
  { key: "saturation", label: "Saturation", group: "Presence", min: -100, max: 100, step: 1, decimals: 0 },
] as const;

export function createDefaultEditSettings(): EditSettings {
  return {
    processVersion: 2,
    cameraProfile: "standard",
    temperature: 0,
    tint: 0,
    exposure: 0,
    contrast: 0,
    highlights: 0,
    shadows: 0,
    whites: 0,
    blacks: 0,
    vibrance: 0,
    saturation: 0,
    cropX: 0,
    cropY: 0,
    cropW: 1,
    cropH: 1,
    straighten: 0,
    rotation: 0,
    flipH: false,
    flipV: false,
    texture: 0,
    clarity: 0,
    dehaze: 0,
    vignette: 0,
    curveHighlights: 0,
    curveLights: 0,
    curveDarks: 0,
    curveShadows: 0,
    hsl: createDefaultHslAdjustments(),
    bwEnabled: false,
    bwMix: createDefaultBwMix(),
    splitHighlightHue: 0,
    splitHighlightSat: 0,
    splitMidtoneHue: 0,
    splitMidtoneSat: 0,
    splitShadowHue: 0,
    splitShadowSat: 0,
    splitBalance: 0,
    splitShadowLum: 0,
    splitMidtoneLum: 0,
    splitHighlightLum: 0,
    splitBlending: 50,
    sharpness: 0,
    grainAmount: 0,
    masks: [],
    lensDistortion: 0,
    lensDistortionK2: 0,
    lensConstrainCrop: true,
    lensChromaticAberration: 0,
    lensDefringe: 0,
    lensVignette: 0,
    perspectiveVertical: 0,
    perspectiveHorizontal: 0,
    pointCurveRgb: createIdentityCurve(),
    pointCurveRed: createIdentityCurve(),
    pointCurveGreen: createIdentityCurve(),
    pointCurveBlue: createIdentityCurve(),
    spots: [],
    calShadowTint: 0,
    calRedHue: 0,
    calRedSat: 0,
    calGreenHue: 0,
    calGreenSat: 0,
    calBlueHue: 0,
    calBlueSat: 0,
    nrLuminance: 0,
    nrColor: 0,
    nrDetail: 50,
    nrSmoothness: 50,
    nrNightMode: false,
    lut3d: createDefaultLut3d(),
    halationAmount: 0,
    halationThreshold: 82,
    halationSpread: 50,
  };
}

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
    lensDefringe: clamp0to100(src.lensDefringe),
    lensVignette: clamp100(src.lensVignette),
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
