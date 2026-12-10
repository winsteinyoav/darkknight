import { EditSettings, clampEditSettings } from "../types/darkknight";
import { HistogramData } from "./colorPipeline";
import {
  AutoEnhanceResult,
  AutoStyle,
  DeepAutoEnhanceOptions,
  SCENE_LABELS,
  SceneClass,
  computeDeepAutoEnhance,
} from "./sceneAutoEnhance";

export interface SourceRgbaBuffer {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

function clamp(val: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, val));
}

function roundAway(v: number): number {
  return (v < 0 ? -Math.round(-v) : Math.round(v)) || 0;
}

function roundStep(v: number, step = 0.05): number {
  return roundAway(v / step) * step || 0;
}

function findPercentile(
  lumaBins: Uint32Array,
  totalPixels: number,
  fraction: number
): number {
  const target = Math.max(1, Math.ceil(totalPixels * fraction));
  let cumulative = 0;
  for (let i = 0; i < 256; i++) {
    cumulative += lumaBins[i];
    if (cumulative >= target) {
      return i / 255.0;
    }
  }
  return 1.0;
}

function isMonochromeHistogram(hist: HistogramData): boolean {
  for (let i = 0; i < 256; i++) {
    if (hist.r[i] !== hist.g[i] || hist.g[i] !== hist.b[i]) return false;
  }
  return true;
}

/**
 * Deterministic Histogram-Driven Auto Tone (Sprint 02 Section 4.2 + v0.31 guards).
 * Analyzes the unmodified source image's luminance histogram (256 bins) so repeated
 * clicks always converge to the exact same stable values without drifting.
 * Preserves ALL non-tone edits (crop, masks, curves, HSL, presence, lens, WB, processVersion).
 */
export function computeAutoTone(
  sourceHistogram: HistogramData,
  currentEdits: EditSettings
): EditSettings {
  const baseEdits = clampEditSettings(currentEdits);
  let total = 0;
  for (let i = 0; i < 256; i++) {
    total += sourceHistogram.luma[i];
  }
  if (total === 0) {
    return baseEdits;
  }

  const p01 = findPercentile(sourceHistogram.luma, total, 0.01);
  const p05 = findPercentile(sourceHistogram.luma, total, 0.05);
  const p50 = findPercentile(sourceHistogram.luma, total, 0.5);
  const p95 = findPercentile(sourceHistogram.luma, total, 0.95);
  const p99 = findPercentile(sourceHistogram.luma, total, 0.99);

  const isHighKey = p50 > 0.68 && p05 < 0.36 && p95 < 0.96;
  const isDarkNight = p50 < 0.16 && (p01 <= 0.04 || p95 >= 0.50);

  let exposure = roundStep(clamp((0.46 - p50) * 1.9, -1.25, 1.25));

  let highlights = 0;
  if (p95 > 0.78) {
    highlights = clamp(-roundAway((p95 - 0.78) * 200), -58, 0);
  } else if (p95 < 0.65) {
    highlights = clamp(roundAway((0.65 - p95) * 65), 0, 18);
  }

  let shadows = 0;
  if (p05 < 0.16) {
    shadows = clamp(roundAway((0.16 - p05) * 220), 0, 48);
  } else if (p05 > 0.32) {
    shadows = clamp(-roundAway((p05 - 0.32) * 80), -18, 0);
  }

  const whites = p99 < 0.96 ? clamp(roundAway((0.96 - p99) * 120), 0, 32) : 0;
  // Never emit milky positive linear blacks on normal scenes
  let blacks = p01 > 0.035 ? clamp(-roundAway((p01 - 0.035) * 150), -35, 0) : 0;
  const spread = p95 - p05;
  // Never flatten contrast negative on normal scenes
  let contrast = clamp(roundAway(6 + Math.max(0, 0.76 - spread) * 50), 4, 30);

  if (isHighKey) {
    exposure = roundStep(clamp((0.74 - p50) * 1.1, -0.20, 0.30));
    highlights = clamp(highlights, -18, 0);
    blacks = clamp(blacks, -10, 0);
    contrast = clamp(contrast, 2, 12);
  } else if (isDarkNight) {
    const cap = p50 < 0.12 ? 0.25 : 0.40;
    exposure = roundStep(clamp((0.20 - p50) * 1.4, -0.20, cap));
    shadows = clamp(roundAway(shadows * 0.40), 0, 20);
    blacks = Math.min(0, blacks);
    contrast = clamp(contrast, 4, 14);
  }

  return clampEditSettings({
    ...baseEdits,
    exposure,
    contrast,
    highlights,
    shadows,
    whites,
    blacks,
  });
}

export interface SourceRgbStats {
  meanR: number;
  meanG: number;
  meanB: number;
}

function computeTrimmedChannelMean(
  bins: Uint32Array,
  minBin = 12,
  maxBin = 244
): number | null {
  let sum = 0;
  let count = 0;
  for (let i = minBin; i <= maxBin; i++) {
    const c = bins[i];
    if (c > 0) {
      sum += i * c;
      count += c;
    }
  }
  if (count > 0) {
    return sum / count;
  }
  for (let i = 0; i < 256; i++) {
    const c = bins[i];
    if (c > 0) {
      sum += i * c;
      count += c;
    }
  }
  return count > 0 ? sum / count : null;
}

/**
 * Deterministic 1-Click Auto Enhance (Deepening Sprint D1 / Sprint 10 / v0.31).
 * Delegates to the 2D scene-adaptive `computeDeepAutoEnhance` engine when an
 * unmodified `sourceRgba` buffer is supplied, falling back cleanly to the
 * histogram-driven Auto WB + Auto Tone + Presence heuristic when absent.
 */
export function computeAutoEnhance(
  sourceHistogram: HistogramData,
  currentEdits?: EditSettings | null,
  sourceRgbStats?: SourceRgbStats | null,
  sourceRgba?: SourceRgbaBuffer | null,
  style: AutoStyle = "balanced"
): EditSettings {
  if (
    sourceRgba &&
    sourceRgba.width > 0 &&
    sourceRgba.height > 0 &&
    sourceRgba.data.length >= sourceRgba.width * sourceRgba.height * 4
  ) {
    return computeDeepAutoEnhance(
      sourceRgba.data,
      sourceRgba.width,
      sourceRgba.height,
      currentEdits ?? undefined,
      style
    ).edits;
  }

  const baseEdits = clampEditSettings(currentEdits);
  let total = 0;
  for (let i = 0; i < 256; i++) {
    total += sourceHistogram.luma[i];
  }
  if (total === 0 && !sourceRgbStats) {
    return baseEdits;
  }

  let meanR: number;
  let meanG: number;
  let meanB: number;
  let hasColorStats = false;

  if (
    sourceRgbStats &&
    Number.isFinite(sourceRgbStats.meanR) &&
    Number.isFinite(sourceRgbStats.meanG) &&
    Number.isFinite(sourceRgbStats.meanB)
  ) {
    const maxStat = Math.max(
      sourceRgbStats.meanR,
      sourceRgbStats.meanG,
      sourceRgbStats.meanB
    );
    const scale = maxStat <= 1.0 && maxStat > 0 ? 255.0 : 1.0;
    meanR = Math.max(0, sourceRgbStats.meanR * scale);
    meanG = Math.max(0, sourceRgbStats.meanG * scale);
    meanB = Math.max(0, sourceRgbStats.meanB * scale);
    hasColorStats = Math.max(meanR, meanG, meanB) - Math.min(meanR, meanG, meanB) >= 2;
  } else {
    meanR = computeTrimmedChannelMean(sourceHistogram.r) ?? 128;
    meanG = computeTrimmedChannelMean(sourceHistogram.g) ?? 128;
    meanB = computeTrimmedChannelMean(sourceHistogram.b) ?? 128;
  }

  const isMono = !hasColorStats && total > 0 && isMonochromeHistogram(sourceHistogram);
  const p05 = total > 0 ? findPercentile(sourceHistogram.luma, total, 0.05) : 0.1;
  const p50 = total > 0 ? findPercentile(sourceHistogram.luma, total, 0.50) : 0.5;
  const p75 = total > 0 ? findPercentile(sourceHistogram.luma, total, 0.75) : 0.75;
  const p95 = total > 0 ? findPercentile(sourceHistogram.luma, total, 0.95) : 0.9;
  const isDark = total > 0 && p50 < 0.22 && (p95 < 0.72 || p75 < 0.36);
  const isHighKey = total > 0 && p50 > 0.68 && p05 < 0.45 && p95 < 0.96;

  const rawTemp = roundAway(((meanB - meanR) / Math.max(meanR + meanB, 1)) * 95);
  let temperature = isMono ? 0 : clamp(rawTemp, -35, 35) || 0;

  const rbAvg = 0.5 * (meanR + meanB);
  const rawTint = roundAway(((meanG - rbAvg) / Math.max(meanG + rbAvg, 1)) * 95);
  let tint = isMono ? 0 : clamp(rawTint, -25, 25) || 0;
  if (isHighKey) temperature = Math.min(temperature, 8);

  const toned =
    total > 0 ? computeAutoTone(sourceHistogram, baseEdits) : baseEdits;

  let exposure = toned.exposure;
  let contrast = toned.contrast;
  let highlights = toned.highlights;
  let shadows = toned.shadows;
  let whites = toned.whites;
  let blacks = toned.blacks;
  let vibrance = isMono ? 0 : isDark ? 8 : 18;
  let clarity = isDark ? 0 : isHighKey ? 4 : 12;
  let dehaze = isDark || isHighKey ? 0 : 6;

  if (style === "natural") {
    exposure = roundStep(exposure * 0.65);
    temperature = roundAway(temperature * 0.65);
    tint = roundAway(tint * 0.65);
    contrast = roundAway(contrast * 0.70);
    highlights = roundAway(highlights * 0.70);
    shadows = roundAway(shadows * 0.80);
    whites = roundAway(whites * 0.70);
    blacks = roundAway(blacks * 0.65);
    vibrance = roundAway(vibrance * 0.60);
    clarity = 0;
    dehaze = 0;
  } else if (style === "vivid") {
    contrast = clamp(contrast + 6, -15, 34);
    vibrance = isMono ? 0 : clamp(roundAway(vibrance * 1.35 + 6), 0, 32);
    if (!isDark) clarity = clamp(clarity + 4, 0, 18);
    if (!isDark && !isHighKey) dehaze = clamp(dehaze + 4, 0, 16);
  } else if (style === "filmic") {
    highlights = clamp(highlights - 8, -75, 10);
    blacks = clamp(Math.max(blacks, -14) + 4, -14, 14);
    if (!isMono) temperature = clamp(temperature + 4, -40, isHighKey ? 8 : 45);
    contrast = clamp(contrast + 2, -12, 24);
    vibrance = isMono ? 0 : clamp(roundAway(vibrance * 0.78), 0, 18);
    clarity = clamp(roundAway(clarity * 0.45), 0, 4);
    dehaze = 0;
  } else if (style === "portrait") {
    if (!isMono) {
      temperature = clamp(temperature, -18, isHighKey ? 8 : 14);
      tint = clamp(tint, -10, 12);
    }
    contrast = clamp(roundAway(contrast * 0.78), -12, 16);
    shadows = clamp(shadows + 6, 0, 42);
    highlights = clamp(highlights - 6, -65, 0);
    vibrance = isMono ? 0 : clamp(roundAway(vibrance * 0.65), 0, 16);
    clarity = Math.min(clarity, 2);
    dehaze = 0;
  }

  return clampEditSettings({
    ...baseEdits,
    temperature,
    tint,
    exposure,
    contrast,
    highlights,
    shadows,
    whites,
    blacks,
    vibrance,
    clarity,
    dehaze,
  });
}

function classifyHistogramFallbackScene(sourceHistogram: HistogramData): SceneClass {
  let total = 0;
  for (let i = 0; i < 256; i++) total += sourceHistogram.luma[i];
  if (total === 0) return "general";
  if (isMonochromeHistogram(sourceHistogram)) return "monochrome";
  const p05 = findPercentile(sourceHistogram.luma, total, 0.05);
  const p25 = findPercentile(sourceHistogram.luma, total, 0.25);
  const p50 = findPercentile(sourceHistogram.luma, total, 0.50);
  const p75 = findPercentile(sourceHistogram.luma, total, 0.75);
  const p95 = findPercentile(sourceHistogram.luma, total, 0.95);
  if (p50 < 0.22 && (p95 < 0.72 || p75 < 0.36)) return "night";
  const spread = p95 - p05;
  if (spread > 0.76 && p25 < 0.24 && p95 > 0.86) return "backlit";
  const isHighKey = p50 > 0.68 && p05 < 0.45 && p95 < 0.96;
  if (spread < 0.48 && !isHighKey) return "flat";
  if (p50 >= 0.36 && p50 <= 0.60 && p05 >= 0.04 && p05 <= 0.18 && p95 >= 0.76 && p95 <= 0.94) {
    return "well-exposed";
  }
  return "general";
}

export function computeAutoEnhanceWithScene(
  sourceHistogram: HistogramData,
  currentEdits?: EditSettings | null,
  sourceRgbStats?: SourceRgbStats | null,
  sourceRgba?: SourceRgbaBuffer | null,
  style: AutoStyle = "balanced",
  options?: DeepAutoEnhanceOptions
): Pick<AutoEnhanceResult, "edits" | "scene" | "sceneLabel" | "style"> {
  if (
    sourceRgba &&
    sourceRgba.width > 0 &&
    sourceRgba.height > 0 &&
    sourceRgba.data.length >= sourceRgba.width * sourceRgba.height * 4
  ) {
    const deep = computeDeepAutoEnhance(
      sourceRgba.data,
      sourceRgba.width,
      sourceRgba.height,
      currentEdits ?? undefined,
      style,
      1.0,
      options
    );
    return {
      edits: deep.edits,
      scene: deep.scene,
      sceneLabel: deep.sceneLabel,
      style: deep.style,
    };
  }
  const edits = computeAutoEnhance(sourceHistogram, currentEdits, sourceRgbStats, null, style);
  const scene = classifyHistogramFallbackScene(sourceHistogram);
  return { edits, scene, sceneLabel: SCENE_LABELS[scene], style };
}
