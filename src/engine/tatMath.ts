import {
  HslBandKey, HslChannel, HslSettings, ParametricCurveSettings,
  clampSigned100, formatSignedInt,
} from "../types/colorTools";

export interface TatHslBandWeight {
  band: HslBandKey;
  label: string;
  weight: number;
}

export interface TatHslWeightsResult {
  hue: number;
  saturation: number;
  weights: TatHslBandWeight[];
  label: string;
}

export interface TatCurveWeightsResult {
  luminance: number;
  shadows: number;
  darks: number;
  lights: number;
  highlights: number;
}

const HSL_TAT_STOPS: ReadonlyArray<{ deg: number; band: HslBandKey; label: string }> = [
  { deg: 0, band: "red", label: "Reds" },
  { deg: 30, band: "orange", label: "Oranges" },
  { deg: 60, band: "yellow", label: "Yellows" },
  { deg: 120, band: "green", label: "Greens" },
  { deg: 180, band: "aqua", label: "Aquas" },
  { deg: 240, band: "blue", label: "Blues" },
  { deg: 275, band: "purple", label: "Purples" },
  { deg: 315, band: "magenta", label: "Magentas" },
  { deg: 360, band: "red", label: "Reds" },
];

const CURVE_ZONES: ReadonlyArray<{
  weightKey: "shadows" | "darks" | "lights" | "highlights";
  curveKey: keyof ParametricCurveSettings;
  label: string;
}> = [
  { weightKey: "shadows", curveKey: "curveShadows", label: "Shadows" },
  { weightKey: "darks", curveKey: "curveDarks", label: "Darks" },
  { weightKey: "lights", curveKey: "curveLights", label: "Lights" },
  { weightKey: "highlights", curveKey: "curveHighlights", label: "Highlights" },
];

function normalizeRgb01(rIn: number, gIn: number, bIn: number): [number, number, number] {
  const scale = rIn > 1 || gIn > 1 || bIn > 1 ? 255 : 1;
  const clamp = (v: number) => (Number.isFinite(v) ? Math.max(0, Math.min(1, v / scale)) : 0);
  return [clamp(rIn), clamp(gIn), clamp(bIn)];
}

/** Bracketing HSL hue bands & linear weights `(1 - t, t)` for TAT (`ARCH-051`). */
export function computeHslTatWeights(rIn: number, gIn: number, bIn: number): TatHslWeightsResult {
  const [r, g, b] = normalizeRgb01(rIn, gIn, bIn);
  const maxC = Math.max(r, g, b), minC = Math.min(r, g, b), delta = maxC - minC;
  const saturation = maxC > 1e-6 ? delta / maxC : 0;

  let hue = 0;
  if (delta > 1e-6) {
    if (maxC === r) hue = 60 * (((g - b) / delta) % 6);
    else if (maxC === g) hue = 60 * ((b - r) / delta + 2);
    else hue = 60 * ((r - g) / delta + 4);
    hue = ((hue % 360) + 360) % 360;
  }

  let segIdx = 0;
  for (let i = 0; i < HSL_TAT_STOPS.length - 1; i++) {
    if (hue >= HSL_TAT_STOPS[i].deg && hue < HSL_TAT_STOPS[i + 1].deg) { segIdx = i; break; }
  }
  const s0 = HSL_TAT_STOPS[segIdx], s1 = HSL_TAT_STOPS[segIdx + 1];
  const t = Math.max(0, Math.min(1, (hue - s0.deg) / Math.max(1e-6, s1.deg - s0.deg)));
  const w0 = 1 - t, w1 = t;

  const weights: TatHslBandWeight[] = [];
  if (w0 > 1e-4) weights.push({ band: s0.band, label: s0.label, weight: w0 });
  if (w1 > 1e-4 && s1.band !== s0.band) weights.push({ band: s1.band, label: s1.label, weight: w1 });
  if (weights.length === 0) weights.push({ band: s0.band, label: s0.label, weight: 1 });
  weights.sort((a, bItem) => bItem.weight - a.weight);

  return { hue, saturation, weights, label: weights.map((w) => w.label).join(" • ") };
}

/** Formats studio-style HSL TAT HUD readout, e.g. `"Blues +24 • Aquas +8"`. */
export function formatHslTatHudLabel(
  weights: readonly TatHslBandWeight[], nextHsl: HslSettings, channel: HslChannel
): string {
  return weights.map((w) => `${w.label} ${formatSignedInt(nextHsl[w.band][channel])}`).join(" • ");
}

/** Applies a raw drag delta proportionally across the 1–2 bracketing HSL bands. */
export function applyHslTatDelta(
  baseHsl: HslSettings, weights: readonly TatHslBandWeight[], channel: HslChannel, rawDelta: number
): HslSettings {
  const next: HslSettings = {
    red: { ...baseHsl.red }, orange: { ...baseHsl.orange }, yellow: { ...baseHsl.yellow },
    green: { ...baseHsl.green }, aqua: { ...baseHsl.aqua }, blue: { ...baseHsl.blue },
    purple: { ...baseHsl.purple }, magenta: { ...baseHsl.magenta },
  };
  const safeDelta = Number.isFinite(rawDelta) ? rawDelta : 0;
  for (const w of weights) {
    next[w.band][channel] = clampSigned100(Math.round(baseHsl[w.band][channel] + safeDelta * w.weight));
  }
  return next;
}

/** Rec.709 luminance & normalized 4-zone parametric Tone Curve TAT weights. */
export function computeCurveTatWeights(rIn: number, gIn: number, bIn: number): TatCurveWeightsResult {
  const [r, g, b] = normalizeRgb01(rIn, gIn, bIn);
  const Y = Math.max(0, Math.min(1, 0.2126 * r + 0.7152 * g + 0.0722 * b));
  const dSh = (Y - 0.15) / 0.16, dDk = (Y - 0.38) / 0.18;
  const dLt = (Y - 0.62) / 0.18, dHi = (Y - 0.85) / 0.16;
  const rawSh = Math.exp(-(dSh * dSh)), rawDk = Math.exp(-(dDk * dDk));
  const rawLt = Math.exp(-(dLt * dLt)), rawHi = Math.exp(-(dHi * dHi));
  const sum = rawSh + rawDk + rawLt + rawHi;

  if (sum <= 1e-8) {
    return {
      luminance: Y,
      shadows: Y < 0.25 ? 1 : 0,
      darks: Y >= 0.25 && Y < 0.5 ? 1 : 0,
      lights: Y >= 0.5 && Y < 0.75 ? 1 : 0,
      highlights: Y >= 0.75 ? 1 : 0,
    };
  }
  return { luminance: Y, shadows: rawSh / sum, darks: rawDk / sum, lights: rawLt / sum, highlights: rawHi / sum };
}

/** Applies a raw drag delta proportionally across all 4 parametric Tone Curve zones. */
export function applyCurveTatDelta(
  baseCurve: ParametricCurveSettings, weights: TatCurveWeightsResult, rawDelta: number
): ParametricCurveSettings {
  const d = Number.isFinite(rawDelta) ? rawDelta : 0;
  return {
    curveShadows: clampSigned100(Math.round(baseCurve.curveShadows + d * weights.shadows)),
    curveDarks: clampSigned100(Math.round(baseCurve.curveDarks + d * weights.darks)),
    curveLights: clampSigned100(Math.round(baseCurve.curveLights + d * weights.lights)),
    curveHighlights: clampSigned100(Math.round(baseCurve.curveHighlights + d * weights.highlights)),
  };
}

/** Formats studio-style Tone Curve TAT HUD readout, e.g. `"Lights +18 • Highlights +6"`. */
export function formatCurveTatHudLabel(
  weights: TatCurveWeightsResult, nextCurve: ParametricCurveSettings
): string {
  const ranked = CURVE_ZONES.map((z) => ({ ...z, w: weights[z.weightKey] })).sort((a, b) => b.w - a.w);
  const shown = ranked.filter((z, idx) => idx === 0 || (idx === 1 && z.w >= 0.12));
  return shown.map((z) => `${z.label} ${formatSignedInt(nextCurve[z.curveKey])}`).join(" • ");
}

/** Vertical TAT drag sensitivity: `0.5` units/px normal, `0.125` units/px (`0.25×`) with `Shift`. */
export function computeTatDragDelta(startY: number, curY: number, shiftKey: boolean): number {
  return (startY - curY) * (shiftKey ? 0.125 : 0.5);
}
