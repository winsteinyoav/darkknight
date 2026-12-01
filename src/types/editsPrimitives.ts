export type RotationDegrees = 0 | 90 | 180 | 270;

export type SplitOrientation = "vertical" | "horizontal";

export type HslColorBand =
  | "red"
  | "orange"
  | "yellow"
  | "green"
  | "aqua"
  | "blue"
  | "purple"
  | "magenta";

export const HSL_COLOR_BANDS: readonly HslColorBand[] = [
  "red",
  "orange",
  "yellow",
  "green",
  "aqua",
  "blue",
  "purple",
  "magenta",
] as const;

export type HslChannel = "h" | "s" | "l";

export interface HslBandValues {
  h: number; // -100 to 100, default 0
  s: number; // -100 to 100, default 0
  l: number; // -100 to 100, default 0
}

export interface HslAdjustments {
  red: HslBandValues;
  orange: HslBandValues;
  yellow: HslBandValues;
  green: HslBandValues;
  aqua: HslBandValues;
  blue: HslBandValues;
  purple: HslBandValues;
  magenta: HslBandValues;
}

export interface BwMixAdjustments {
  red: number; // -100..100, default 0
  orange: number; // -100..100, default 0
  yellow: number; // -100..100, default 0
  green: number; // -100..100, default 0
  aqua: number; // -100..100, default 0
  blue: number; // -100..100, default 0
  purple: number; // -100..100, default 0
  magenta: number; // -100..100, default 0
}

export type MaskIntersectMode = "none" | "luminance" | "colorRange";

export interface MaskIntersectConfig {
  mode: MaskIntersectMode; // default "none"
  lumaMin: number; // 0.0..1.0, default 0.50
  lumaMax: number; // 0.0..1.0, default 1.00
  colorHue: number; // 0.0..360.0, default 210.0
  colorRange: number; // 5.0..90.0, default 30.0
  colorSatMin: number; // 0.0..1.0, default 0.15
  feather: number; // 0.0..100.0, default 35.0
}

export type CropAspectPreset =
  | "original"
  | "free"
  | "1:1"
  | "4:3"
  | "3:2"
  | "16:9"
  | "4:5";

export type MaskType = "linear" | "radial" | "luminance" | "colorRange" | "brush";

export const MAX_MASK_LAYERS = 8;
export const MAX_BRUSH_STROKES = 32;

export interface BrushStrokeSegment {
  x0: number;      // 0..1 normalized post-crop UV start
  y0: number;      // 0..1 normalized post-crop UV start
  x1: number;      // 0..1 normalized post-crop UV end
  y1: number;      // 0..1 normalized post-crop UV end
  radius: number;  // 0.005..0.25 normalized to image height
  feather: number; // 0..100
  flow: number;    // 1..100
  erase: boolean;  // false = paint (+), true = erase (-)
}

export interface MaskAdjustments {
  exposure: number; // -4.0..4.0, default 0.0 (step 0.05)
  contrast: number; // -100..100, default 0
  highlights: number; // -100..100, default 0
  shadows: number; // -100..100, default 0
  temperature: number; // -100..100, default 0
  tint: number; // -100..100, default 0
  saturation: number; // -100..100, default 0
  clarity: number; // -100..100, default 0
  sharpness: number; // 0..100, default 0
}

export type MaskAdjustmentKey = keyof MaskAdjustments;

export interface MaskLayer {
  id: string;
  name: string;
  type: MaskType;
  enabled: boolean;
  inverted: boolean;
  feather: number; // 0..100 (Radial/Linear default 50; Luminance default 30)
  startX: number;
  startY: number;
  endX: number;
  endY: number;
  centerX: number;
  centerY: number;
  radiusX: number; // 0.02..1.5, default 0.30
  radiusY: number; // 0.02..1.5, default 0.30
  lumaMin: number; // 0.0..1.0, default 0.55
  lumaMax: number; // 0.0..1.0, default 1.00
  colorHue: number; // 0.0..360.0 deg, default 210.0 (Sky Blue)
  colorSatMin: number; // 0.0..1.0, default 0.15
  colorRange: number; // 5.0..90.0 deg half-width, default 30.0
  colorFeather: number; // 0.0..100.0, default 40.0
  brushStrokes?: BrushStrokeSegment[]; // <= 32 capsule-SDF segments for type === "brush"
  intersect?: MaskIntersectConfig; // ARCH-055 optional range intersection
  adjustments: MaskAdjustments;
}

export type CopyGroupKey =
  | "toneCurve"
  | "hsl"
  | "effects"
  | "colorGrading"
  | "detail"
  | "cropTransform"
  | "masks"
  | "calibration"
  | "spots";

export const COPY_GROUP_KEYS: readonly CopyGroupKey[] = [
  "toneCurve",
  "hsl",
  "effects",
  "colorGrading",
  "detail",
  "cropTransform",
  "masks",
  "calibration",
  "spots",
] as const;

const ZERO_HSL_BAND: Readonly<HslBandValues> = Object.freeze({
  h: 0,
  s: 0,
  l: 0,
});

export const DEFAULT_HSL_ADJUSTMENTS: Readonly<HslAdjustments> = Object.freeze({
  red: ZERO_HSL_BAND,
  orange: ZERO_HSL_BAND,
  yellow: ZERO_HSL_BAND,
  green: ZERO_HSL_BAND,
  aqua: ZERO_HSL_BAND,
  blue: ZERO_HSL_BAND,
  purple: ZERO_HSL_BAND,
  magenta: ZERO_HSL_BAND,
});

export const DEFAULT_BW_MIX_ADJUSTMENTS: Readonly<BwMixAdjustments> = Object.freeze({
  red: 0,
  orange: 0,
  yellow: 0,
  green: 0,
  aqua: 0,
  blue: 0,
  purple: 0,
  magenta: 0,
});

export const DEFAULT_MASK_INTERSECT: Readonly<MaskIntersectConfig> = Object.freeze({
  mode: "none",
  lumaMin: 0.5,
  lumaMax: 1.0,
  colorHue: 210,
  colorRange: 30,
  colorSatMin: 0.15,
  feather: 35,
});

export const DEFAULT_MASK_ADJUSTMENTS: Readonly<MaskAdjustments> = Object.freeze({
  exposure: 0,
  contrast: 0,
  highlights: 0,
  shadows: 0,
  temperature: 0,
  tint: 0,
  saturation: 0,
  clarity: 0,
  sharpness: 0,
});

export function clampNumber(
  val: number,
  min: number,
  max: number,
  fallback = 0
): number {
  if (!Number.isFinite(val)) return fallback;
  return Math.min(max, Math.max(min, val));
}

export function cleanZero(val: number, precision = 100): number {
  const rounded = Math.round(val * precision) / precision;
  return Math.abs(rounded) < 1e-6 ? 0 : rounded;
}

export function normalizeRotation(raw?: number | null): RotationDegrees {
  if (raw === undefined || raw === null || !Number.isFinite(raw)) return 0;
  const snapped = (((Math.round(raw / 90) * 90) % 360) + 360) % 360;
  if (snapped === 90 || snapped === 180 || snapped === 270) return snapped;
  return 0;
}

export function createDefaultHslAdjustments(): HslAdjustments {
  return {
    red: { h: 0, s: 0, l: 0 },
    orange: { h: 0, s: 0, l: 0 },
    yellow: { h: 0, s: 0, l: 0 },
    green: { h: 0, s: 0, l: 0 },
    aqua: { h: 0, s: 0, l: 0 },
    blue: { h: 0, s: 0, l: 0 },
    purple: { h: 0, s: 0, l: 0 },
    magenta: { h: 0, s: 0, l: 0 },
  };
}

export function cloneHslAdjustments(hsl: HslAdjustments): HslAdjustments {
  return {
    red: { ...hsl.red },
    orange: { ...hsl.orange },
    yellow: { ...hsl.yellow },
    green: { ...hsl.green },
    aqua: { ...hsl.aqua },
    blue: { ...hsl.blue },
    purple: { ...hsl.purple },
    magenta: { ...hsl.magenta },
  };
}

export function createDefaultBwMix(): BwMixAdjustments {
  return { red: 0, orange: 0, yellow: 0, green: 0, aqua: 0, blue: 0, purple: 0, magenta: 0 };
}

export function cloneBwMix(bwMix: BwMixAdjustments): BwMixAdjustments {
  return { ...bwMix };
}

export function normalizeBwMix(input?: Partial<BwMixAdjustments> | null): BwMixAdjustments {
  const c100 = (v: unknown): number =>
    cleanZero(typeof v === "number" ? clampNumber(v, -100, 100, 0) : 0, 100);
  return {
    red: c100(input?.red),
    orange: c100(input?.orange),
    yellow: c100(input?.yellow),
    green: c100(input?.green),
    aqua: c100(input?.aqua),
    blue: c100(input?.blue),
    purple: c100(input?.purple),
    magenta: c100(input?.magenta),
  };
}

export function hasBwMixEdits(bwMix?: Partial<BwMixAdjustments> | null): boolean {
  if (!bwMix) return false;
  for (const band of HSL_COLOR_BANDS) {
    const v = bwMix[band];
    if (typeof v === "number" && Math.abs(v) > 1e-4) return true;
  }
  return false;
}

export function createDefaultMaskIntersect(): MaskIntersectConfig {
  return { mode: "none", lumaMin: 0.5, lumaMax: 1.0, colorHue: 210, colorRange: 30, colorSatMin: 0.15, feather: 35 };
}

export function clampMaskIntersect(input?: Partial<MaskIntersectConfig> | null): MaskIntersectConfig {
  const src = input ?? {};
  const mode: MaskIntersectMode =
    src.mode === "luminance" || src.mode === "colorRange" ? src.mode : "none";
  const lumaMin = cleanZero(
    typeof src.lumaMin === "number" && Number.isFinite(src.lumaMin) ? clampNumber(src.lumaMin, 0, 1, 0.5) : 0.5,
    1_000_000
  );
  const rawMax = typeof src.lumaMax === "number" && Number.isFinite(src.lumaMax) ? src.lumaMax : 1.0;
  return {
    mode,
    lumaMin,
    lumaMax: cleanZero(clampNumber(rawMax, lumaMin, 1.0, 1.0), 1_000_000),
    colorHue: cleanZero(typeof src.colorHue === "number" && Number.isFinite(src.colorHue) ? clampNumber(src.colorHue, 0, 360, 210) : 210, 100),
    colorRange: cleanZero(typeof src.colorRange === "number" && Number.isFinite(src.colorRange) ? clampNumber(src.colorRange, 5, 90, 30) : 30, 100),
    colorSatMin: cleanZero(typeof src.colorSatMin === "number" && Number.isFinite(src.colorSatMin) ? clampNumber(src.colorSatMin, 0, 1, 0.15) : 0.15, 1_000_000),
    feather: cleanZero(typeof src.feather === "number" && Number.isFinite(src.feather) ? clampNumber(src.feather, 0, 100, 35) : 35, 100),
  };
}

let maskIdFallbackCounter = 0;

export function generateMaskId(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return crypto.randomUUID();
  }
  maskIdFallbackCounter += 1;
  const rand = Math.random().toString(16).slice(2, 10).padEnd(8, "0");
  const ts = Date.now().toString(16).slice(-8).padStart(8, "0");
  const cnt = maskIdFallbackCounter.toString(16).padStart(4, "0");
  return `${ts}-${cnt}-4000-8000-${rand}${cnt}`;
}

export function createDefaultMaskAdjustments(): MaskAdjustments {
  return {
    exposure: 0,
    contrast: 0,
    highlights: 0,
    shadows: 0,
    temperature: 0,
    tint: 0,
    saturation: 0,
    clarity: 0,
    sharpness: 0,
  };
}

function getDefaultMaskName(type: MaskType, index: number): string {
  const safeIndex = Math.max(1, Math.floor(index));
  switch (type) {
    case "linear":
      return `Linear Gradient ${safeIndex}`;
    case "radial":
      return `Radial Gradient ${safeIndex}`;
    case "luminance":
      return `Luminance Range ${safeIndex}`;
    case "colorRange":
      return `Color Range ${safeIndex}`;
    case "brush":
      return `Brush ${safeIndex}`;
  }
}

export function createDefaultMaskLayer(
  type: MaskType,
  index = 1,
  id?: string
): MaskLayer {
  const layer: MaskLayer = {
    id: id ?? generateMaskId(),
    name: getDefaultMaskName(type, index),
    type,
    enabled: true,
    inverted: false,
    feather: type === "luminance" ? 30 : 50,
    startX: 0.5,
    startY: 0.15,
    endX: 0.5,
    endY: 0.65,
    centerX: 0.5,
    centerY: 0.5,
    radiusX: 0.3,
    radiusY: 0.3,
    lumaMin: 0.55,
    lumaMax: 1.0,
    colorHue: 210,
    colorSatMin: 0.15,
    colorRange: 30,
    colorFeather: 40,
    adjustments: createDefaultMaskAdjustments(),
  };
  if (type === "brush") {
    layer.brushStrokes = [];
  }
  return layer;
}

export function clampBrushStrokeSegment(
  input?: Partial<BrushStrokeSegment> | null
): BrushStrokeSegment {
  const src = input ?? {};
  const uv = (v: unknown, fb: number): number =>
    cleanZero(
      typeof v === "number" && Number.isFinite(v) ? clampNumber(v, 0, 1, fb) : fb,
      1_000_000
    );
  return {
    x0: uv(src.x0, 0.5),
    y0: uv(src.y0, 0.5),
    x1: uv(src.x1, 0.5),
    y1: uv(src.y1, 0.5),
    radius: cleanZero(
      typeof src.radius === "number" && Number.isFinite(src.radius)
        ? clampNumber(src.radius, 0.005, 0.25, 0.06)
        : 0.06,
      1_000_000
    ),
    feather: cleanZero(
      typeof src.feather === "number" && Number.isFinite(src.feather)
        ? clampNumber(src.feather, 0, 100, 50)
        : 50,
      100
    ),
    flow: cleanZero(
      typeof src.flow === "number" && Number.isFinite(src.flow)
        ? clampNumber(src.flow, 1, 100, 100)
        : 100,
      100
    ),
    erase: Boolean(src.erase),
  };
}

export function clampBrushStrokes(
  input?: readonly Partial<BrushStrokeSegment>[] | null
): BrushStrokeSegment[] {
  if (!Array.isArray(input) || input.length === 0) return [];
  return input
    .slice(0, MAX_BRUSH_STROKES)
    .map((seg) => clampBrushStrokeSegment(seg));
}

export function clampMaskAdjustments(
  input?: Partial<MaskAdjustments> | null
): MaskAdjustments {
  const src = input ?? {};
  const c100 = (v: unknown): number =>
    cleanZero(typeof v === "number" ? clampNumber(v, -100, 100, 0) : 0, 100);
  return {
    exposure: cleanZero(
      typeof src.exposure === "number" ? clampNumber(src.exposure, -4, 4, 0) : 0,
      100
    ),
    contrast: c100(src.contrast),
    highlights: c100(src.highlights),
    shadows: c100(src.shadows),
    temperature: c100(src.temperature),
    tint: c100(src.tint),
    saturation: c100(src.saturation),
    clarity: c100(src.clarity),
    sharpness: cleanZero(
      typeof src.sharpness === "number" ? clampNumber(src.sharpness, 0, 100, 0) : 0,
      100
    ),
  };
}

function isValidMaskType(raw: unknown): raw is MaskType {
  return (
    raw === "linear" ||
    raw === "radial" ||
    raw === "luminance" ||
    raw === "colorRange" ||
    raw === "brush"
  );
}

export function clampMaskLayer(
  input?: Partial<MaskLayer> | null,
  fallbackIndex = 1
): MaskLayer {
  const src = input ?? {};
  const type: MaskType = isValidMaskType(src.type) ? src.type : "linear";
  const defaultFeather = type === "luminance" ? 30 : 50;
  const coord = (v: unknown, fb: number): number =>
    cleanZero(
      typeof v === "number" && Number.isFinite(v) ? clampNumber(v, 0, 1, fb) : fb,
      1_000_000
    );
  const radius = (v: unknown, fb: number): number =>
    cleanZero(
      typeof v === "number" && Number.isFinite(v)
        ? clampNumber(v, 0.02, 1.5, fb)
        : fb,
      1_000_000
    );

  const lumaMin = coord(src.lumaMin, 0.55);
  const rawLumaMax =
    typeof src.lumaMax === "number" && Number.isFinite(src.lumaMax)
      ? src.lumaMax
      : 1.0;
  const lumaMax = cleanZero(clampNumber(rawLumaMax, lumaMin, 1.0, 1.0), 1_000_000);
  const feather = cleanZero(
    typeof src.feather === "number" && Number.isFinite(src.feather)
      ? clampNumber(src.feather, 0, 100, defaultFeather)
      : defaultFeather,
    100
  );
  const colorHue = cleanZero(
    typeof src.colorHue === "number" && Number.isFinite(src.colorHue)
      ? clampNumber(src.colorHue, 0, 360, 210)
      : 210,
    100
  );
  const colorSatMin = coord(src.colorSatMin, 0.15);
  const colorRange = cleanZero(
    typeof src.colorRange === "number" && Number.isFinite(src.colorRange)
      ? clampNumber(src.colorRange, 5, 90, 30)
      : 30,
    100
  );
  const colorFeather = cleanZero(
    typeof src.colorFeather === "number" && Number.isFinite(src.colorFeather)
      ? clampNumber(src.colorFeather, 0, 100, 40)
      : 40,
    100
  );

  const result: MaskLayer = {
    id:
      typeof src.id === "string" && src.id.trim().length > 0
        ? src.id.trim()
        : generateMaskId(),
    name:
      typeof src.name === "string" && src.name.trim().length > 0
        ? src.name.trim()
        : getDefaultMaskName(type, fallbackIndex),
    type,
    enabled: typeof src.enabled === "boolean" ? src.enabled : true,
    inverted: Boolean(src.inverted),
    feather,
    startX: coord(src.startX, 0.5),
    startY: coord(src.startY, 0.15),
    endX: coord(src.endX, 0.5),
    endY: coord(src.endY, 0.65),
    centerX: coord(src.centerX, 0.5),
    centerY: coord(src.centerY, 0.5),
    radiusX: radius(src.radiusX, 0.3),
    radiusY: radius(src.radiusY, 0.3),
    lumaMin,
    lumaMax,
    colorHue,
    colorSatMin,
    colorRange,
    colorFeather,
    adjustments: clampMaskAdjustments(src.adjustments),
  };
  if (type === "brush" || Array.isArray(src.brushStrokes)) {
    result.brushStrokes = clampBrushStrokes(src.brushStrokes);
  }
  if (src.intersect && typeof src.intersect === "object") {
    result.intersect = clampMaskIntersect(src.intersect);
  }
  return result;
}

export function cloneMaskLayer(mask: MaskLayer, newId?: string): MaskLayer {
  const clamped = clampMaskLayer(mask);
  const cloned: MaskLayer = {
    ...clamped,
    id: newId ?? clamped.id,
    adjustments: { ...clamped.adjustments },
  };
  if (clamped.brushStrokes) {
    cloned.brushStrokes = clamped.brushStrokes.map((s) => ({ ...s }));
  }
  if (clamped.intersect) {
    cloned.intersect = { ...clamped.intersect };
  }
  return cloned;
}

export function cloneMaskLayers(
  masks: readonly MaskLayer[],
  regenerateIds = false
): MaskLayer[] {
  return masks
    .slice(0, MAX_MASK_LAYERS)
    .map((m) => cloneMaskLayer(m, regenerateIds ? generateMaskId() : undefined));
}

export function hasMaskEdits(masks?: readonly MaskLayer[] | null): boolean {
  return Boolean(masks && masks.length > 0);
}

export function hasMaskAdjustments(
  adj?: Partial<MaskAdjustments> | null
): boolean {
  if (!adj) return false;
  const c = clampMaskAdjustments(adj);
  return (
    Math.abs(c.exposure) > 1e-4 ||
    Math.abs(c.contrast) > 1e-4 ||
    Math.abs(c.highlights) > 1e-4 ||
    Math.abs(c.shadows) > 1e-4 ||
    Math.abs(c.temperature) > 1e-4 ||
    Math.abs(c.tint) > 1e-4 ||
    Math.abs(c.saturation) > 1e-4 ||
    Math.abs(c.clarity) > 1e-4 ||
    c.sharpness > 1e-4
  );
}

export function formatMaskAdjustmentValue(
  key: MaskAdjustmentKey,
  value: number
): string {
  const clean = Math.abs(value) < 1e-6 ? 0 : value;
  if (key === "exposure") {
    const formatted = clean.toFixed(2);
    return clean > 0 ? `+${formatted}` : formatted;
  }
  if (key === "sharpness") return String(Math.round(clean));
  const rounded = Math.round(clean);
  return rounded > 0 ? `+${rounded}` : String(rounded);
}
