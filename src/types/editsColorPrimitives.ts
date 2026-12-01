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

export type CropAspectPreset =
  | "original"
  | "free"
  | "1:1"
  | "4:3"
  | "3:2"
  | "16:9"
  | "4:5";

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
