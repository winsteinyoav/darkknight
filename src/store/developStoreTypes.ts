import {
  BatchExportOptions,
  BatchExportResult,
  BeforeAfterMode,
  CameraProfile,
  ClippingThresholdMode,
  CopyGroupKey,
  CreateExportPresetInput,
  CurvePoint,
  DkPresetFile,
  EDIT_SLIDER_SPECS,
  EditClipboard,
  EditSettingKey,
  EditSettings,
  ExportOptions,
  ExportPresetRecord,
  ExportResult,
  HistoryEntry,
  MaskAdjustmentKey,
  MaskLayer,
  MaskType,
  PhotoRecord,
  PointCurveChannel,
  PresetRecord,
  SnapshotRecord,
  SpotMode,
  SpotRemoval,
  XmpSidecarResult,
  ZoomLevel,
} from "../types/darkknight";
import { HistogramData } from "../engine/colorPipeline";
import { AutoStyle, SceneClass } from "../engine/sceneAutoEnhance";
import { SourceAnalysisBuffer } from "../services/sourceAnalysisChannel";
import type { DevelopPanelSection } from "../components/PanelBypassSwitch";

export interface DetailLoupeCenter {
  x: number;
  y: number;
}

export interface AutoEnhanceSceneInfo {
  photoId: string;
  scene: SceneClass;
  label: string;
  style?: AutoStyle;
}

export interface AutoEnhanceSession extends AutoEnhanceSceneInfo {
  baselineEdits: EditSettings;
  targetEdits: EditSettings;
  amount: number;
  style: AutoStyle;
}

export interface PendingSliderCommit {
  photoId: string;
  key: string;
  label: string;
  edits: EditSettings;
  timer: ReturnType<typeof setTimeout>;
}

export type ExtendedCopyGroupKey =
  | CopyGroupKey
  | "lensCorrections"
  | "pointCurves"
  | "noiseReduction";

export interface SpotToolDefaults {
  mode: SpotMode;
  radius: number;
  feather: number;
  opacity: number;
}

export const DEFAULT_SPOT_TOOL_DEFAULTS: Readonly<SpotToolDefaults> =
  Object.freeze({
    mode: "heal",
    radius: 0.028,
    feather: 50,
    opacity: 100,
  });

export type TatMode = "off" | "hsl" | "curve";
export type TatHslChannel = "h" | "s" | "l";
export type SplitOrientation = "vertical" | "horizontal";

// --- Slice 2: Viewport State & Actions ---

export interface ViewportState {
  beforeAfterMode: BeforeAfterMode;
  splitPosition: number;
  splitOrientation: SplitOrientation;
  showBefore: boolean;
  histogram: HistogramData | null;
  sourceHistogram: HistogramData | null;
  cropMode: boolean;
  zoomLevel: ZoomLevel;
  panOffset: { x: number; y: number };
  showShadowClipping: boolean;
  showHighlightClipping: boolean;
  clippingThresholdMode: ClippingThresholdMode;
  softProofMode: boolean;
  maskMode: boolean;
  activeMaskId: string | null;
  showMaskOverlay: boolean;
  isMaskDragging: boolean;
  maskColorPickerActive: boolean;
  spotMode: boolean;
  activeSpotId: string | null;
  spotToolDefaults: SpotToolDefaults;
  wbPickerMode: boolean;
  tatMode: TatMode;
  tatHslChannel: TatHslChannel;
  referenceViewActive: boolean;
  referencePhotoId: string | null;
  detailLoupeCenter: DetailLoupeCenter;
  bypassedPanels: ReadonlySet<DevelopPanelSection>;
}

export interface ViewportActions {
  setShowBefore: (show: boolean) => void;
  toggleShowBefore: () => void;
  toggleSplitView: () => void;
  setSplitPosition: (pos: number) => void;
  toggleSplitOrientation: () => void;
  recenterSplitPosition: () => void;
  setHistogram: (data: HistogramData | null) => void;
  setSourceHistogram: (data: HistogramData | null) => void;
  toggleCropMode: () => void;
  exitCropMode: () => void;
  setZoomLevel: (level: ZoomLevel) => void;
  toggleZoomFit100: () => void;
  setPanOffset: (offset: { x: number; y: number }) => void;
  toggleClippingOverlays: () => void;
  toggleShadowClipping: () => void;
  toggleHighlightClipping: () => void;
  setClippingThresholdMode: (mode: ClippingThresholdMode) => void;
  toggleSoftProofMode: () => void;
  toggleMaskMode: () => void;
  exitMaskMode: () => void;
  setActiveMaskId: (maskId: string | null) => void;
  toggleMaskOverlay: () => void;
  setIsMaskDragging: (dragging: boolean) => void;
  toggleMaskColorPicker: () => void;
  exitMaskColorPicker: () => void;
  toggleSpotMode: () => void;
  exitSpotMode: () => void;
  setActiveSpotId: (spotId: string | null) => void;
  setSpotToolDefaults: (patch: Partial<SpotToolDefaults>) => void;
  toggleWbPickerMode: () => void;
  exitWbPickerMode: () => void;
  setTatMode: (mode: TatMode) => void;
  toggleTatMode: (target: "hsl" | "curve") => void;
  setTatHslChannel: (channel: TatHslChannel) => void;
  toggleReferenceView: () => void;
  pinReferencePhoto: (photoId: string) => void;
  setDetailLoupeCenter: (center: DetailLoupeCenter) => void;
  resetDetailLoupeCenter: () => void;
  togglePanelBypass: (section: DevelopPanelSection) => void;
  getSourceAnalysisBuffer: (photoId?: string | null) => SourceAnalysisBuffer | null;
}

export type ViewportContextValue = ViewportState & ViewportActions;

// --- Slice 4: Develop State & Actions ---

export interface DevelopState {
  activeEdits: EditSettings | null;
  selectedPhoto: PhotoRecord | null;
  selectedPhotoCount: number;
  presets: PresetRecord[];
  snapshots: SnapshotRecord[];
  previewEdits: EditSettings | null;
  historyEntries: HistoryEntry[];
  historyIndex: number;
  canUndo: boolean;
  canRedo: boolean;
  clipboard: EditClipboard | null;
  activePresetId: string | null;
  presetAmount: number;
  exportPresets: ExportPresetRecord[];
  lastAutoEnhanceScene: AutoEnhanceSceneInfo | null;
  autoEnhanceAmount: number;
  autoEnhanceStyle: AutoStyle;
}

export interface DevelopActions {
  setEditValue: (key: EditSettingKey, value: number) => void;
  setCameraProfile: (profile: CameraProfile) => void;
  commitSliderEdit: () => void;
  resetSingleEdit: (key: EditSettingKey) => void;
  resetAllEdits: () => Promise<void>;
  flushPendingEdits: (photoId?: string) => Promise<void>;
  exportSelectedPhoto: (options: ExportOptions) => Promise<ExportResult | null>;
  exportBatchPhotos: (
    options: BatchExportOptions
  ) => Promise<BatchExportResult | null>;
  undo: () => boolean | void;
  redo: () => boolean | void;
  jumpToHistory: (targetIndex: number) => void;
  setPreviewEdits: (edits: EditSettings | null) => void;
  applyPreset: (preset: PresetRecord) => void;
  createUserPreset: (name: string) => Promise<PresetRecord | null>;
  deleteUserPreset: (presetId: string) => Promise<boolean>;
  createPhotoSnapshot: (name: string) => Promise<SnapshotRecord | null>;
  deletePhotoSnapshot: (snapshotId: string) => Promise<boolean>;
  applySnapshot: (snapshot: SnapshotRecord) => void;
  renamePhotoSnapshot: (
    snapshotId: string,
    newName: string
  ) => Promise<SnapshotRecord | null>;
  applyAutoTone: () => void;
  applyAutoEnhance: () => void;
  setAutoEnhanceAmount: (amount: number, commit?: boolean) => void;
  setAutoEnhanceStyle: (style: AutoStyle) => void;
  copySettings: (
    selectedKeys: EditSettingKey[],
    selectedGroups?: readonly ExtendedCopyGroupKey[]
  ) => void;
  pasteSettings: () => void;
  pastePreviousEdits: (sourcePhotoId?: string) => boolean;
  syncSettingsToSelectedPhotos: (
    selectedKeys: EditSettingKey[],
    selectedGroups?: readonly ExtendedCopyGroupKey[]
  ) => Promise<number>;
  setCropRect: (
    rect: { cropX: number; cropY: number; cropW: number; cropH: number },
    commitHistory?: boolean
  ) => void;
  updateEditPatch: (
    patch: Partial<EditSettings>,
    label?: string,
    commitHistory?: boolean
  ) => void;
  rotate90CW: () => void;
  rotate90CCW: () => void;
  toggleFlipH: () => void;
  toggleFlipV: () => void;
  resetCrop: () => void;
  resetToneCurve: () => void;
  resetHsl: () => void;
  resetEffects: () => void;
  resetColorGrading: () => void;
  resetDetailGrain: () => void;
  resetLensCorrections: () => void;
  addMask: (type: MaskType) => MaskLayer | null;
  updateMask: (
    maskId: string,
    patch: Partial<MaskLayer>,
    commitHistory?: boolean,
    label?: string
  ) => void;
  updateMaskAdjustment: (
    maskId: string,
    key: MaskAdjustmentKey,
    value: number
  ) => void;
  toggleMaskEnabled: (maskId: string) => void;
  toggleMaskInverted: (maskId: string) => void;
  duplicateMask: (maskId: string) => MaskLayer | null;
  deleteMask: (maskId: string) => void;
  resetMaskAdjustments: (maskId: string) => void;
  exportPhotoXmp: (photoId?: string) => Promise<XmpSidecarResult | null>;
  importPhotoXmp: (
    xmpXml?: string | null,
    photoId?: string
  ) => Promise<PhotoRecord | null>;
  addSpot: (
    targetX: number,
    targetY: number,
    overrides?: Partial<SpotRemoval>
  ) => SpotRemoval | null;
  updateSpot: (
    spotId: string,
    patch: Partial<SpotRemoval>,
    commitHistory?: boolean,
    label?: string
  ) => void;
  deleteSpot: (spotId: string) => void;
  clearSpots: () => void;
  setPointCurve: (
    channel: PointCurveChannel,
    points: CurvePoint[],
    commitHistory?: boolean
  ) => void;
  resetPointCurve: (channel?: PointCurveChannel) => void;
  resetCalibration: () => void;
  setPresetAmount: (amount: number) => void;
  exportPresetFile: (presetId: string) => DkPresetFile | null;
  importPresetFile: (
    rawJsonOrFile: string | File
  ) => Promise<PresetRecord | null>;
  applyWbEyedropperSample: (r: number, g: number, b: number) => void;
  resetNoiseReduction: () => void;
  applyNightDenoisePreset: () => void;
  refreshExportPresets: () => Promise<void>;
  createExportPreset: (
    input: CreateExportPresetInput
  ) => Promise<ExportPresetRecord | null>;
  deleteExportPreset: (presetId: string) => Promise<boolean>;
}

export type DevelopContextValue = DevelopState & DevelopActions;

const EXTRA_SLIDER_LABELS: Partial<Record<EditSettingKey, string>> = {
  straighten: "Straighten",
  clarity: "Clarity",
  dehaze: "Dehaze",
  vignette: "Vignette",
  curveHighlights: "Curve Highlights",
  curveLights: "Curve Lights",
  curveDarks: "Curve Darks",
  curveShadows: "Curve Shadows",
  cropX: "Crop",
  cropY: "Crop",
  cropW: "Crop",
  cropH: "Crop",
  splitHighlightHue: "Highlights Hue",
  splitHighlightSat: "Highlights Sat",
  splitShadowHue: "Shadows Hue",
  splitShadowSat: "Shadows Sat",
  splitBalance: "Split Balance",
  sharpness: "Sharpness",
  grainAmount: "Film Grain",
  lensDistortion: "Distortion",
  lensDistortionK2: "2nd-Order Distortion (k2)",
  lensChromaticAberration: "Chromatic Aberration",
  lensDefringe: "Defringe",
  lensVignette: "Lens Vignette",
  calShadowTint: "Shadows Tint",
  calRedHue: "Red Primary Hue",
  calRedSat: "Red Primary Sat",
  calGreenHue: "Green Primary Hue",
  calGreenSat: "Green Primary Sat",
  calBlueHue: "Blue Primary Hue",
  calBlueSat: "Blue Primary Sat",
  nrLuminance: "Luminance NR",
  nrColor: "Color NR",
  nrDetail: "Detail Preservation",
  nrSmoothness: "Color Smoothness",
};

export function getSliderLabel(key: EditSettingKey): string {
  return (
    EDIT_SLIDER_SPECS.find((s) => s.key === key)?.label ??
    EXTRA_SLIDER_LABELS[key] ??
    key
  );
}

const MASK_ADJUSTMENT_LABELS: Record<MaskAdjustmentKey, string> = {
  exposure: "Exposure",
  contrast: "Contrast",
  highlights: "Highlights",
  shadows: "Shadows",
  whites: "Whites",
  blacks: "Blacks",
  temperature: "Temp",
  tint: "Tint",
  hueShift: "Hue",
  vibrance: "Vibrance",
  saturation: "Saturation",
  texture: "Texture",
  clarity: "Clarity",
  dehaze: "Dehaze",
  sharpness: "Sharpness",
  denoise: "Denoise",
};

export function getMaskAdjustmentLabel(key: MaskAdjustmentKey): string {
  return MASK_ADJUSTMENT_LABELS[key] ?? key;
}
