/**
 * Bidirectional reciprocal-mired White Balance Kelvin scale (2000K-12000K)
 * and studio-standard WB presets (ARCH-035).
 */

export const KELVIN_MIN = 2000;
export const KELVIN_ZERO = 5500;
export const KELVIN_MAX = 12000;

export const MIRED_MAX = 1e6 / KELVIN_MIN; // 500.000 mired (2000 K)
export const MIRED_ZERO = 1e6 / KELVIN_ZERO; // 181.818 mired (5500 K)
export const MIRED_MIN = 1e6 / KELVIN_MAX; // 83.333 mired (12000 K)

export type WbPresetId =
  | "as-shot"
  | "daylight"
  | "cloudy"
  | "shade"
  | "tungsten"
  | "fluorescent";

export interface WbPreset {
  readonly id: WbPresetId;
  readonly label: string;
  readonly kelvin: number;
  readonly temperature: number;
  readonly tint: number;
}

function resolveBaseKelvin(baseKelvin?: number): number {
  if (typeof baseKelvin !== "number" || !Number.isFinite(baseKelvin)) {
    return KELVIN_ZERO;
  }
  return Math.max(KELVIN_MIN, Math.min(KELVIN_MAX, baseKelvin));
}

/**
 * Converts relative Temperature (`[-100, 100]`) to Kelvin (`[2000, 12000]`)
 * via two-segment reciprocal-mired mapping (`-100->2000K`, `0->baseKelvin`, `+100->12000K`).
 */
export function wbSliderToKelvin(temp: number, baseKelvin = KELVIN_ZERO): number {
  const safe = Number.isFinite(temp) ? temp : 0;
  const clamped = Math.max(-100, Math.min(100, safe));
  const anchorKelvin = resolveBaseKelvin(baseKelvin);
  const miredZero = 1e6 / anchorKelvin;
  const mired =
    clamped <= 0
      ? MIRED_MAX + ((clamped + 100) / 100) * (miredZero - MIRED_MAX)
      : miredZero + (clamped / 100) * (MIRED_MIN - miredZero);
  return Math.round(1e6 / mired);
}

/** Exact algebraic inverse of `wbSliderToKelvin`, rounded to an integer in `[-100, 100]`. */
export function kelvinToWbSlider(kelvin: number, baseKelvin = KELVIN_ZERO): number {
  const anchorKelvin = resolveBaseKelvin(baseKelvin);
  const safe = Number.isFinite(kelvin) ? kelvin : anchorKelvin;
  const clamped = Math.max(KELVIN_MIN, Math.min(KELVIN_MAX, safe));
  const miredZero = 1e6 / anchorKelvin;
  const mired = 1e6 / clamped;
  let raw: number;
  if (mired >= miredZero) {
    const denom = miredZero - MIRED_MAX;
    raw = Math.abs(denom) < 1e-6 ? -100 : ((mired - MIRED_MAX) / denom) * 100 - 100;
  } else {
    const denom = MIRED_MIN - miredZero;
    raw = Math.abs(denom) < 1e-6 ? 100 : ((mired - miredZero) / denom) * 100;
  }
  const rounded = Math.max(-100, Math.min(100, Math.round(raw)));
  return rounded === 0 ? 0 : rounded;
}

/** Formats a Kelvin value deterministically with thousands separator (e.g. `"5,500 K"`). */
export function formatKelvin(kelvin: number): string {
  const rounded = Math.round(Number.isFinite(kelvin) ? kelvin : KELVIN_ZERO);
  const clamped = Math.max(KELVIN_MIN, Math.min(KELVIN_MAX, rounded));
  return `${clamped.toLocaleString("en-US")} K`;
}

export const WB_PRESETS: readonly WbPreset[] = [
  { id: "as-shot", label: "As Shot", kelvin: 5500, temperature: 0, tint: 0 },
  { id: "daylight", label: "Daylight (5500K)", kelvin: 5500, temperature: kelvinToWbSlider(5500), tint: 0 },
  { id: "cloudy", label: "Cloudy (6500K)", kelvin: 6500, temperature: kelvinToWbSlider(6500), tint: 4 },
  { id: "shade", label: "Shade (7500K)", kelvin: 7500, temperature: kelvinToWbSlider(7500), tint: 8 },
  { id: "tungsten", label: "Tungsten (3200K)", kelvin: 3200, temperature: kelvinToWbSlider(3200), tint: -2 },
  { id: "fluorescent", label: "Fluorescent (4000K)", kelvin: 4000, temperature: kelvinToWbSlider(4000), tint: 18 },
] as const;

/** Matches a `(temperature, tint)` pair to a WB preset id, or `"custom"`. */
export function matchWbPresetId(
  temperature: number,
  tint: number
): WbPresetId | "custom" {
  const t = Math.round(Number.isFinite(temperature) ? temperature : 0);
  const g = Math.round(Number.isFinite(tint) ? tint : 0);
  const found = WB_PRESETS.find((p) => p.temperature === t && p.tint === g);
  return found ? found.id : "custom";
}

/** Returns exact preset Kelvin when matched (or anchored `baseKelvin` for As Shot), otherwise `wbSliderToKelvin(temperature, baseKelvin)`. */
export function getDisplayKelvin(
  temperature: number,
  tint: number,
  baseKelvin = KELVIN_ZERO
): number {
  const anchorKelvin = resolveBaseKelvin(baseKelvin);
  const matchedId = matchWbPresetId(temperature, tint);
  if (matchedId === "as-shot") {
    return Math.round(anchorKelvin);
  }
  if (matchedId !== "custom" && Math.abs(anchorKelvin - KELVIN_ZERO) < 1e-4) {
    const preset = WB_PRESETS.find((p) => p.id === matchedId);
    if (preset) return preset.kelvin;
  }
  return wbSliderToKelvin(temperature, anchorKelvin);
}
