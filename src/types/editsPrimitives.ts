import { clampNumber, cleanZero } from "./editsColorPrimitives";

export * from "./editsColorPrimitives";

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

export type MaskType = "linear" | "radial" | "luminance" | "colorRange" | "brush" | "alphaMap";
export type MaskBooleanOp = "add" | "subtract" | "intersect";
export type MaskSubComponentType = "brush" | "radial" | "linear";

export const MAX_MASK_LAYERS = 8;
export const MAX_BRUSH_STROKES = 32;
export const MAX_ALPHA_MAP_DIM = 1024;
export const MAX_SUB_MASKS = 8;

export interface MaskAlphaMap {
  width: number;  // 2..1024
  height: number; // 2..1024
  data: string;   // base64-encoded R8 (width * height bytes, 0..255, top-down row-major)
}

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

export interface MaskSubComponent {
  id: string;
  op: MaskBooleanOp;
  type: MaskSubComponentType;
  enabled?: boolean; // default true
  inverted?: boolean; // default false
  feather?: number; // 0..100, default 50
  startX?: number;
  startY?: number;
  endX?: number;
  endY?: number;
  centerX?: number;
  centerY?: number;
  radiusX?: number;
  radiusY?: number;
  brushStrokes?: BrushStrokeSegment[];
}

export interface MaskAdjustments {
  exposure: number; // -4.0..4.0, default 0.0 (step 0.05)
  contrast: number; // -100..100, default 0
  highlights: number; // -100..100, default 0
  shadows: number; // -100..100, default 0
  whites: number; // -100..100, default 0
  blacks: number; // -100..100, default 0
  temperature: number; // -100..100, default 0
  tint: number; // -100..100, default 0
  hueShift: number; // -180..180, default 0
  vibrance: number; // -100..100, default 0 (skin-tone protected)
  saturation: number; // -100..100, default 0
  texture: number; // -100..100, default 0
  clarity: number; // -100..100, default 0
  dehaze: number; // -100..100, default 0
  sharpness: number; // 0..100, default 0
  denoise: number; // 0..100, default 0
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
  brushStrokes?: BrushStrokeSegment[]; // <= 32 capsule-SDF segments for brush or alphaMap refinement
  alphaMap?: MaskAlphaMap; // 2D R8 soft-alpha matte for pixel-accurate Auto Sky / Auto Subject
  density?: number; // 0..100 overall mask strength multiplier (default 100)
  refineEdge?: number; // -100..100 soft-edge contract/expand gamma shift (default 0)
  intersect?: MaskIntersectConfig; // ARCH-055 optional range intersection
  subMasks?: MaskSubComponent[]; // v0.84.0 composable Add / Subtract / Intersect sub-masks
  adjustments: MaskAdjustments;
}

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
  whites: 0,
  blacks: 0,
  temperature: 0,
  tint: 0,
  hueShift: 0,
  vibrance: 0,
  saturation: 0,
  texture: 0,
  clarity: 0,
  dehaze: 0,
  sharpness: 0,
  denoise: 0,
});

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
    whites: 0,
    blacks: 0,
    temperature: 0,
    tint: 0,
    hueShift: 0,
    vibrance: 0,
    saturation: 0,
    texture: 0,
    clarity: 0,
    dehaze: 0,
    sharpness: 0,
    denoise: 0,
  };
}

export function createDefaultSubMask(
  op: MaskBooleanOp,
  type: MaskSubComponentType,
  id?: string
): MaskSubComponent {
  const base: MaskSubComponent = {
    id: id ?? generateMaskId(),
    op,
    type,
    enabled: true,
    inverted: false,
  };
  if (type === "brush") {
    base.brushStrokes = [];
  } else if (type === "radial") {
    base.centerX = 0.5;
    base.centerY = 0.5;
    base.radiusX = 0.32;
    base.radiusY = 0.32;
    base.feather = 50;
  } else {
    base.startX = 0.5;
    base.startY = 0.15;
    base.endX = 0.5;
    base.endY = 0.65;
  }
  return base;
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
    case "alphaMap":
      return `AI Mask ${safeIndex}`;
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

export function clampMaskSubComponent(
  input?: Partial<MaskSubComponent> | null
): MaskSubComponent {
  const src = input ?? {};
  const op: MaskBooleanOp =
    src.op === "add" || src.op === "subtract" || src.op === "intersect" ? src.op : "add";
  const type: MaskSubComponentType =
    src.type === "brush" || src.type === "radial" || src.type === "linear" ? src.type : "brush";
  const coord = (v: unknown, fb: number): number =>
    cleanZero(
      typeof v === "number" && Number.isFinite(v) ? clampNumber(v, 0, 1, fb) : fb,
      1_000_000
    );
  const rad = (v: unknown, fb: number): number =>
    cleanZero(
      typeof v === "number" && Number.isFinite(v) ? clampNumber(v, 0.02, 1.5, fb) : fb,
      1_000_000
    );

  const sub: MaskSubComponent = {
    id:
      typeof src.id === "string" && src.id.trim().length > 0
        ? src.id.trim()
        : generateMaskId(),
    op,
    type,
    enabled: typeof src.enabled === "boolean" ? src.enabled : true,
    inverted: Boolean(src.inverted),
  };
  if (type === "brush") {
    sub.brushStrokes = clampBrushStrokes(src.brushStrokes);
  } else if (type === "radial") {
    sub.centerX = coord(src.centerX, 0.5);
    sub.centerY = coord(src.centerY, 0.5);
    sub.radiusX = rad(src.radiusX, 0.32);
    sub.radiusY = rad(src.radiusY, 0.32);
    sub.feather = cleanZero(
      typeof src.feather === "number" && Number.isFinite(src.feather)
        ? clampNumber(src.feather, 0, 100, 50)
        : 50,
      100
    );
  } else {
    sub.startX = coord(src.startX, 0.5);
    sub.startY = coord(src.startY, 0.15);
    sub.endX = coord(src.endX, 0.5);
    sub.endY = coord(src.endY, 0.65);
  }
  return sub;
}

export function clampMaskSubMasks(
  input?: readonly Partial<MaskSubComponent>[] | null
): MaskSubComponent[] {
  if (!Array.isArray(input) || input.length === 0) return [];
  return input
    .slice(0, MAX_SUB_MASKS)
    .map((s) => clampMaskSubComponent(s));
}

export function clampMaskAdjustments(
  input?: Partial<MaskAdjustments> | null
): MaskAdjustments {
  const src = input ?? {};
  const c100 = (v: unknown): number =>
    cleanZero(typeof v === "number" ? clampNumber(v, -100, 100, 0) : 0, 100);
  const c0_100 = (v: unknown): number =>
    cleanZero(typeof v === "number" ? clampNumber(v, 0, 100, 0) : 0, 100);
  return {
    exposure: cleanZero(
      typeof src.exposure === "number" ? clampNumber(src.exposure, -4, 4, 0) : 0,
      100
    ),
    contrast: c100(src.contrast),
    highlights: c100(src.highlights),
    shadows: c100(src.shadows),
    whites: c100(src.whites),
    blacks: c100(src.blacks),
    temperature: c100(src.temperature),
    tint: c100(src.tint),
    hueShift: cleanZero(
      typeof src.hueShift === "number" ? clampNumber(src.hueShift, -180, 180, 0) : 0,
      100
    ),
    vibrance: c100(src.vibrance),
    saturation: c100(src.saturation),
    texture: c100(src.texture),
    clarity: c100(src.clarity),
    dehaze: c100(src.dehaze),
    sharpness: c0_100(src.sharpness),
    denoise: c0_100(src.denoise),
  };
}

function isValidMaskType(raw: unknown): raw is MaskType {
  return (
    raw === "linear" ||
    raw === "radial" ||
    raw === "luminance" ||
    raw === "colorRange" ||
    raw === "brush" ||
    raw === "alphaMap"
  );
}

export function clampMaskAlphaMap(
  input?: Partial<MaskAlphaMap> | null
): MaskAlphaMap | undefined {
  if (!input || typeof input !== "object") return undefined;
  const w = typeof input.width === "number" && Number.isFinite(input.width) ? Math.round(input.width) : 0;
  const h = typeof input.height === "number" && Number.isFinite(input.height) ? Math.round(input.height) : 0;
  const data = typeof input.data === "string" ? input.data.trim() : "";
  if (w < 2 || h < 2 || w > MAX_ALPHA_MAP_DIM || h > MAX_ALPHA_MAP_DIM || data.length === 0) {
    return undefined;
  }
  return { width: w, height: h, data };
}

export function clampMaskLayer(
  input?: (Omit<Partial<MaskLayer>, "adjustments"> & { adjustments?: Partial<MaskAdjustments> | null }) | null,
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
  const clampedAlpha = clampMaskAlphaMap(src.alphaMap);
  if (clampedAlpha) {
    result.alphaMap = clampedAlpha;
  }
  if (typeof src.density === "number" && Number.isFinite(src.density)) {
    const d = cleanZero(clampNumber(src.density, 0, 100, 100), 100);
    if (d !== 100) result.density = d;
  }
  if (typeof src.refineEdge === "number" && Number.isFinite(src.refineEdge)) {
    const re = cleanZero(clampNumber(src.refineEdge, -100, 100, 0), 100);
    if (re !== 0) result.refineEdge = re;
  }
  if (src.intersect && typeof src.intersect === "object") {
    result.intersect = clampMaskIntersect(src.intersect);
  }
  if (Array.isArray(src.subMasks) && src.subMasks.length > 0) {
    result.subMasks = clampMaskSubMasks(src.subMasks);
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
  if (clamped.alphaMap) {
    cloned.alphaMap = { ...clamped.alphaMap };
  }
  if (clamped.intersect) {
    cloned.intersect = { ...clamped.intersect };
  }
  if (clamped.subMasks && clamped.subMasks.length > 0) {
    cloned.subMasks = clamped.subMasks.map((sub) => ({
      ...sub,
      ...(sub.brushStrokes ? { brushStrokes: sub.brushStrokes.map((s) => ({ ...s })) } : {}),
    }));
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
    Math.abs(c.whites) > 1e-4 ||
    Math.abs(c.blacks) > 1e-4 ||
    Math.abs(c.temperature) > 1e-4 ||
    Math.abs(c.tint) > 1e-4 ||
    Math.abs(c.hueShift) > 1e-4 ||
    Math.abs(c.vibrance) > 1e-4 ||
    Math.abs(c.saturation) > 1e-4 ||
    Math.abs(c.texture) > 1e-4 ||
    Math.abs(c.clarity) > 1e-4 ||
    Math.abs(c.dehaze) > 1e-4 ||
    c.sharpness > 1e-4 ||
    c.denoise > 1e-4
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
  if (key === "sharpness" || key === "denoise") return String(Math.round(clean));
  if (key === "hueShift") {
    const rounded = Math.round(clean);
    return rounded > 0 ? `+${rounded}°` : `${rounded}°`;
  }
  const rounded = Math.round(clean);
  return rounded > 0 ? `+${rounded}` : String(rounded);
}
