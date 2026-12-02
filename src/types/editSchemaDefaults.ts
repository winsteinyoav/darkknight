import {
  BwMixAdjustments,
  DEFAULT_BW_MIX_ADJUSTMENTS,
  DEFAULT_HSL_ADJUSTMENTS,
  HslAdjustments,
  MaskLayer,
  RotationDegrees,
  createDefaultBwMix,
  createDefaultHslAdjustments,
} from "./editsPrimitives";
import {
  CurvePoint,
  DEFAULT_IDENTITY_CURVE,
  SpotRemoval,
  createIdentityCurve,
} from "./editsCurveSpot";
import {
  DEFAULT_LUT3D_SETTINGS,
  Lut3dSettings,
  createDefaultLut3d,
} from "./editsLut3d";

export type ProcessVersion = 1 | 2 | 3;
export type HdrFboMode = "rgba16f" | "rgba8";

export function normalizeProcessVersion(input?: unknown): ProcessVersion {
  if (input === 1) return 1;
  if (input === 3) return 3;
  return 2;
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
