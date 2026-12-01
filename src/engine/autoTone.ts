import { EditSettings, clampEditSettings } from "../types/darkknight";
import { HistogramData } from "./colorPipeline";
import {
  AutoEnhanceResult,
  AutoStyle,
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

/**
 * Deterministic Histogram-Driven Auto Tone (Sprint 02 Section 4.2).
 * Analyzes the unmodified source image's luminance histogram (256 bins) so repeated
 * clicks always converge to the exact same stable values without drifting.
 * Preserves White Balance (temperature, tint) and Color Presence (vibrance, saturation).
 */
export function computeAutoTone(
  sourceHistogram: HistogramData,
  currentEdits: EditSettings
): EditSettings {
  let total = 0;
  for (let i = 0; i < 256; i++) {
    total += sourceHistogram.luma[i];
  }
  if (total === 0) {
    return clampEditSettings(currentEdits);
  }

  const p01 = findPercentile(sourceHistogram.luma, total, 0.01);
  const p05 = findPercentile(sourceHistogram.luma, total, 0.05);
  const p50 = findPercentile(sourceHistogram.luma, total, 0.5);
  const p95 = findPercentile(sourceHistogram.luma, total, 0.95);
  const p99 = findPercentile(sourceHistogram.luma, total, 0.99);

  // Exposure: target median midtone 0.48, rounded to nearest 0.05, clamped [-1.50, 1.50]
  const rawExposure = clamp((0.48 - p50) * 2.2, -1.5, 1.5);
  const exposure = Math.round(rawExposure * 20) / 20;

  // Highlights
  let highlights = 0;
  if (p95 > 0.78) {
    highlights = clamp(-Math.round((p95 - 0.78) * 220), -60, 0);
  } else if (p95 < 0.65) {
    highlights = clamp(Math.round((0.65 - p95) * 80), 0, 25);
  }

  // Shadows
  let shadows = 0;
  if (p05 < 0.16) {
    shadows = clamp(Math.round((0.16 - p05) * 240), 0, 55);
  } else if (p05 > 0.3) {
    shadows = clamp(-Math.round((p05 - 0.3) * 100), -25, 0);
  }

  // Whites: expand headroom if p99 < 0.94
  const whites = clamp(Math.round((0.94 - p99) * 140), -25, 45);

  // Blacks: anchor black point if p01 > 0.04
  const blacks = clamp(-Math.round((p01 - 0.04) * 180), -45, 25);

  // Contrast: target dynamic spread 0.72
  const spread = p95 - p05;
  const contrast = clamp(Math.round((0.72 - spread) * 65), -20, 35);

  return clampEditSettings({
    temperature: currentEdits.temperature,
    tint: currentEdits.tint,
    exposure,
    contrast,
    highlights,
    shadows,
    whites,
    blacks,
    vibrance: currentEdits.vibrance,
    saturation: currentEdits.saturation,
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
 * Deterministic 1-Click Auto Enhance (Deepening Sprint D1 / Sprint 10).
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
  } else {
    meanR = computeTrimmedChannelMean(sourceHistogram.r) ?? 128;
    meanG = computeTrimmedChannelMean(sourceHistogram.g) ?? 128;
    meanB = computeTrimmedChannelMean(sourceHistogram.b) ?? 128;
  }

  const rawTemp = Math.round(
    ((meanB - meanR) / Math.max(meanR + meanB, 1)) * 95
  );
  let temperature = clamp(rawTemp, -35, 35) || 0;

  const rbAvg = 0.5 * (meanR + meanB);
  const rawTint = Math.round(
    ((meanG - rbAvg) / Math.max(meanG + rbAvg, 1)) * 95
  );
  let tint = clamp(rawTint, -25, 25) || 0;

  const toned =
    total > 0 ? computeAutoTone(sourceHistogram, baseEdits) : baseEdits;

  let contrast = toned.contrast;
  let highlights = toned.highlights;
  let shadows = toned.shadows;
  let blacks = toned.blacks;
  let vibrance = 18;
  let clarity = 12;
  let dehaze = 6;

  if (style === "natural") {
    temperature = Math.round(temperature * 0.65) || 0;
    tint = Math.round(tint * 0.65) || 0;
    contrast = Math.round(contrast * 0.72) || 0;
    shadows = Math.round(shadows * 0.85) || 0;
    vibrance = Math.round(vibrance * 0.65);
    clarity = 0;
    dehaze = 0;
  } else if (style === "vivid") {
    contrast = clamp(contrast + 6, -15, 34);
    vibrance = clamp(Math.round(vibrance * 1.35 + 6), 0, 34);
    clarity = clamp(clarity + 4, 0, 18);
    dehaze = clamp(dehaze + 4, 0, 16);
  } else if (style === "filmic") {
    highlights = clamp(highlights - 8, -75, 10);
    blacks = clamp(blacks - 6, -40, 12);
    temperature = clamp(temperature + 5, -40, 45);
    contrast = clamp(contrast + 4, -12, 26);
    vibrance = clamp(Math.round(vibrance * 0.8), 0, 20);
    clarity = clamp(Math.round(clarity * 0.5), 0, 6);
    dehaze = 0;
  } else if (style === "portrait") {
    temperature = clamp(temperature, -6, 14);
    tint = clamp(tint, -10, 12);
    contrast = clamp(Math.round(contrast * 0.78), -12, 16);
    shadows = clamp(shadows + 6, 0, 42);
    highlights = clamp(highlights - 6, -65, 0);
    vibrance = clamp(Math.round(vibrance * 0.65), 0, 16);
    clarity = Math.min(clarity, 2);
    dehaze = 0;
  }

  return clampEditSettings({
    ...baseEdits,
    temperature,
    tint,
    exposure: toned.exposure,
    contrast,
    highlights,
    shadows,
    whites: toned.whites,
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
  const p05 = findPercentile(sourceHistogram.luma, total, 0.05);
  const p25 = findPercentile(sourceHistogram.luma, total, 0.25);
  const p50 = findPercentile(sourceHistogram.luma, total, 0.50);
  const p95 = findPercentile(sourceHistogram.luma, total, 0.95);
  if (p50 < 0.22 && p95 < 0.72) return "night";
  const spread = p95 - p05;
  if (spread > 0.76 && p25 < 0.24 && p95 > 0.86) return "backlit";
  if (spread < 0.48) return "flat";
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
  style: AutoStyle = "balanced"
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
      style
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
