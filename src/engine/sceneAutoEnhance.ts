import { EditSettings, clampEditSettings } from "../types/darkknight";

export type SceneClass = "monochrome" | "night" | "sunset" | "backlit" | "flat" | "well-exposed" | "general";

export interface SceneMetrics {
  p01: number; p05: number; p25: number; p50: number; p75: number; p95: number; p99: number;
  meanLum: number; meanSat: number; p90Sat: number;
  clipHighRatio: number; clipLowRatio: number;
  warmFraction: number; skinFraction: number;
  estimatedNoise: number;
  sogR: number; sogG: number; sogB: number;
}

export interface AutoEnhanceResult {
  edits: EditSettings;
  scene: SceneClass;
  sceneLabel: string;
  metrics: SceneMetrics;
}

export const SCENE_LABELS: Readonly<Record<SceneClass, string>> = Object.freeze({
  monochrome: "Monochrome", night: "Night Scene", sunset: "Golden Hour",
  backlit: "Backlit", flat: "Overcast", "well-exposed": "Balanced", general: "Auto Enhanced",
});

interface InternalAnalysis {
  metrics: SceneMetrics;
  illumR: number; illumG: number; illumB: number;
  sampleR: Float32Array; sampleG: Float32Array; sampleB: Float32Array;
  sampleCount: number;
}

const IMMERKAER_SCALE = Math.sqrt(Math.PI / 2) / 6.0;
const INV_255 = 1.0 / 255.0;

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);
const roundStep = (v: number, step = 0.05): number => Math.round(v / step) * step;

function findBinPercentile(bins: Uint32Array, total: number, frac: number): number {
  const target = Math.max(1, Math.ceil(total * frac));
  let acc = 0;
  for (let i = 0; i < 256; i++) {
    acc += bins[i];
    if (acc >= target) return i * INV_255;
  }
  return 1.0;
}

function runInternalAnalysis(rgba: Uint8ClampedArray, width: number, height: number): InternalAnalysis {
  const safeW = Math.max(0, width | 0), safeH = Math.max(0, height | 0);
  if (safeW === 0 || safeH === 0 || rgba.length < safeW * safeH * 4) {
    return {
      metrics: {
        p01: 0, p05: 0, p25: 0.25, p50: 0.5, p75: 0.75, p95: 0.95, p99: 1,
        meanLum: 0.5, meanSat: 0, p90Sat: 0, clipHighRatio: 0, clipLowRatio: 0,
        warmFraction: 0, skinFraction: 0, estimatedNoise: 0, sogR: 0.5, sogG: 0.5, sogB: 0.5,
      },
      illumR: 0.5, illumG: 0.5, illumB: 0.5,
      sampleR: new Float32Array(0), sampleG: new Float32Array(0), sampleB: new Float32Array(0), sampleCount: 0,
    };
  }
  const stepX = safeW > 160 ? Math.ceil(safeW / 160) : 1, stepY = safeH > 120 ? Math.ceil(safeH / 120) : 1;
  const aw = Math.max(1, Math.ceil(safeW / stepX)), ah = Math.max(1, Math.ceil(safeH / stepY)), total = aw * ah;

  const lumaGrid = new Float32Array(total), lumaBins = new Uint32Array(256), satBins = new Uint32Array(256);
  const clipStride = total > 4800 ? 4 : 1, maxSamples = Math.ceil(total / clipStride);
  const sampleR = new Float32Array(maxSamples), sampleG = new Float32Array(maxSamples), sampleB = new Float32Array(maxSamples);

  let sampleCount = 0, gridIdx = 0;
  let sumLum = 0, sumSat = 0, clipHigh = 0, clipLow = 0, warmCount = 0, skinCount = 0;
  let sumR6 = 0, sumG6 = 0, sumB6 = 0, sogCount = 0, allR6 = 0, allG6 = 0, allB6 = 0;
  let neuR = 0, neuG = 0, neuB = 0, neuCount = 0;

  for (let ay = 0; ay < ah; ay++) {
    const rowBase = Math.min(safeH - 1, ay * stepY) * safeW;
    for (let ax = 0; ax < aw; ax++) {
      const o = (rowBase + Math.min(safeW - 1, ax * stepX)) << 2;
      const r = rgba[o] * INV_255, g = rgba[o + 1] * INV_255, b = rgba[o + 2] * INV_255;
      const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      lumaGrid[gridIdx] = lum;
      if (gridIdx % clipStride === 0) {
        sampleR[sampleCount] = r; sampleG[sampleCount] = g; sampleB[sampleCount] = b;
        sampleCount++;
      }
      gridIdx++;

      sumLum += lum;
      lumaBins[lum >= 1 ? 255 : (lum * 255 + 0.5) | 0]++;

      const maxC = r > g ? (r > b ? r : b) : g > b ? g : b;
      const minC = r < g ? (r < b ? r : b) : g < b ? g : b;
      if (maxC >= 0.99) clipHigh++;
      if (minC <= 0.01) clipLow++;

      const d = maxC - minC;
      let sat = 0;
      if (d > 1e-6) {
        const l = 0.5 * (maxC + minC);
        sat = l > 0.5 ? d / Math.max(2.0 - maxC - minC, 1e-6) : d / Math.max(maxC + minC, 1e-6);
        const hue =
          maxC === r ? ((g - b) / d + (g < b ? 6.0 : 0.0)) * 60.0
            : maxC === g ? ((b - r) / d + 2.0) * 60.0
              : ((r - g) / d + 4.0) * 60.0;
        if (hue >= 10.0 && hue <= 55.0 && sat > 0.25) warmCount++;
        if (hue >= 15.0 && hue <= 45.0 && sat >= 0.15 && sat <= 0.65 && lum >= 0.22 && lum <= 0.82) {
          skinCount++;
        }
      }

      sumSat += sat;
      satBins[sat >= 1 ? 255 : (sat * 255 + 0.5) | 0]++;

      const r2 = r * r, g2 = g * g, b2 = b * b;
      const r6 = r2 * r2 * r2, g6 = g2 * g2 * g2, b6 = b2 * b2 * b2;
      allR6 += r6; allG6 += g6; allB6 += b6;
      if (lum > 0.04 && lum < 0.94) { sumR6 += r6; sumG6 += g6; sumB6 += b6; sogCount++; }
      if (sat < 0.28 && lum > 0.06 && lum < 0.92) { neuR += r; neuG += g; neuB += b; neuCount++; }
    }
  }

  // Step 1: Immerkaer 3x3 Laplacian MAD noise estimator on flat interior regions
  let flatLap = 0, flatN = 0, wideLap = 0, wideN = 0, allLap = 0, allN = 0;
  if (aw >= 3 && ah >= 3) {
    for (let y = 1; y < ah - 1; y++) {
      const row = y * aw, rowU = row - aw, rowD = row + aw;
      for (let x = 1; x < aw - 1; x++) {
        const i = row + x;
        const grad = Math.abs(lumaGrid[i + 1] - lumaGrid[i - 1]) + Math.abs(lumaGrid[rowD + x] - lumaGrid[rowU + x]);
        const lap = Math.abs(
          lumaGrid[rowU + x - 1] - 2.0 * lumaGrid[rowU + x] + lumaGrid[rowU + x + 1] -
          2.0 * lumaGrid[i - 1] + 4.0 * lumaGrid[i] - 2.0 * lumaGrid[i + 1] +
          lumaGrid[rowD + x - 1] - 2.0 * lumaGrid[rowD + x] + lumaGrid[rowD + x + 1]
        );
        allLap += lap; allN++;
        if (grad < 0.10) { flatLap += lap; flatN++; }
        else if (grad < 0.25) { wideLap += lap; wideN++; }
      }
    }
  }

  let estimatedNoise = 0;
  if (flatN >= Math.max(8, allN * 0.04)) estimatedNoise = IMMERKAER_SCALE * (flatLap / flatN);
  else if (flatN + wideN > 0) estimatedNoise = IMMERKAER_SCALE * ((flatLap + wideLap) / (flatN + wideN));
  else if (allN > 0) estimatedNoise = IMMERKAER_SCALE * (allLap / allN);

  // Step 2: Shades-of-Gray (p=6) + Neutral-Subset illuminant estimate
  const denom = sogCount > 0 ? sogCount : total;
  const sogR = Math.pow((sogCount > 0 ? sumR6 : allR6) / denom, 1 / 6);
  const sogG = Math.pow((sogCount > 0 ? sumG6 : allG6) / denom, 1 / 6);
  const sogB = Math.pow((sogCount > 0 ? sumB6 : allB6) / denom, 1 / 6);
  const useNeu = neuCount / total >= 0.05;
  const illumR = useNeu ? 0.60 * sogR + 0.40 * (neuR / neuCount) : sogR;
  const illumG = useNeu ? 0.60 * sogG + 0.40 * (neuG / neuCount) : sogG;
  const illumB = useNeu ? 0.60 * sogB + 0.40 * (neuB / neuCount) : sogB;

  return {
    metrics: {
      p01: findBinPercentile(lumaBins, total, 0.01), p05: findBinPercentile(lumaBins, total, 0.05),
      p25: findBinPercentile(lumaBins, total, 0.25), p50: findBinPercentile(lumaBins, total, 0.50),
      p75: findBinPercentile(lumaBins, total, 0.75), p95: findBinPercentile(lumaBins, total, 0.95),
      p99: findBinPercentile(lumaBins, total, 0.99),
      meanLum: sumLum / total, meanSat: sumSat / total, p90Sat: findBinPercentile(satBins, total, 0.90),
      clipHighRatio: clipHigh / total, clipLowRatio: clipLow / total,
      warmFraction: warmCount / total, skinFraction: skinCount / total,
      estimatedNoise, sogR, sogG, sogB,
    },
    illumR, illumG, illumB, sampleR, sampleG, sampleB, sampleCount,
  };
}

export function analyzeSceneMetrics(rgba: Uint8ClampedArray, width: number, height: number): SceneMetrics {
  return runInternalAnalysis(rgba, width, height).metrics;
}

function classifyScene(m: SceneMetrics, illumR: number, illumB: number): SceneClass {
  if (m.p90Sat < 0.06) return "monochrome";
  if (m.p50 < 0.22 && m.p95 < 0.72) return "night";
  if (m.warmFraction > 0.22 && illumR > illumB * 1.15 && m.p50 >= 0.18) return "sunset";
  const spread = m.p95 - m.p05;
  if (spread > 0.76 && m.p25 < 0.24 && (m.p95 > 0.86 || m.clipHighRatio > 0.025)) return "backlit";
  if (spread < 0.48) return "flat";
  if (m.p50 >= 0.36 && m.p50 <= 0.60 && m.p05 >= 0.04 && m.p05 <= 0.18 && m.p95 >= 0.76 && m.p95 <= 0.94 && m.clipHighRatio < 0.02) {
    return "well-exposed";
  }
  return "general";
}

function projectStageBScalar(
  x: number, wbGain: number, exp: number, con: number, hi: number, sh: number, wh: number, bl: number, dhVal: number
): number {
  let c = clamp(x * wbGain * Math.pow(2.0, exp / 2.2), 0, 1);
  if (con !== 0) c = clamp((c - 0.5) * (1.0 + con / 200.0) + 0.5, 0, 1);
  const oml = 1.0 - c, bb = c < 0.5 ? 1.0 - c * 2.0 : 0, wb = c > 0.5 ? (c - 0.5) * 2.0 : 0;
  c = clamp(c + (sh / 100.0) * 0.45 * oml * oml + (hi / 100.0) * 0.45 * c * c + (bl / 100.0) * 0.35 * bb * bb + (wh / 100.0) * 0.35 * wb * wb, 0, 1);
  if (dhVal !== 0) {
    const dh = dhVal / 100.0;
    c = clamp((c - dh * 0.14 * (1.0 - c)) * (1.0 + dh * 0.28) + dh * 0.04, 0, 1);
  }
  return c;
}

function evaluateProjectedClipHighRatio(
  a: InternalAnalysis, temp: number, tint: number, exp: number, con: number,
  hi: number, sh: number, wh: number, bl: number, vib: number, dhVal: number
): number {
  const n = a.sampleCount;
  if (n === 0) return 0;
  const t = temp / 100.0, gS = tint / 100.0;
  const rWb = 1.0 + t * 0.25 + gS * 0.05, gWb = 1.0 - gS * 0.2, bWb = 1.0 - t * 0.25 + gS * 0.05;
  const expG = Math.pow(2.0, exp / 2.2), slope = 1.0 + con / 200.0;
  const shA = (sh / 100.0) * 0.45, hiA = (hi / 100.0) * 0.45, blA = (bl / 100.0) * 0.35, whA = (wh / 100.0) * 0.35;
  const vibB = vib / 100.0, dh = dhVal / 100.0, dh14 = dh * 0.14, dhG = 1.0 + dh * 0.28, dhL = dh * 0.04, dhS = 1.0 + dh * 0.22;
  const { sampleR, sampleG, sampleB } = a;
  let clipped = 0;

  for (let i = 0; i < n; i++) {
    let r = clamp(sampleR[i] * rWb * expG, 0, 1), g = clamp(sampleG[i] * gWb * expG, 0, 1), b = clamp(sampleB[i] * bWb * expG, 0, 1);
    if (con !== 0) {
      r = clamp((r - 0.5) * slope + 0.5, 0, 1); g = clamp((g - 0.5) * slope + 0.5, 0, 1); b = clamp((b - 0.5) * slope + 0.5, 0, 1);
    }
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const oml = 1.0 - lum, bb = lum < 0.5 ? 1.0 - lum * 2.0 : 0, wb = lum > 0.5 ? (lum - 0.5) * 2.0 : 0;
    const d = shA * oml * oml + hiA * lum * lum + blA * bb * bb + whA * wb * wb;
    r = clamp(r + d, 0, 1); g = clamp(g + d, 0, 1); b = clamp(b + d, 0, 1);
    if (vib !== 0) {
      const mx = r > g ? (r > b ? r : b) : g > b ? g : b, mn = r < g ? (r < b ? r : b) : g < b ? g : b;
      const vs = 1.0 + vibB * (1.0 - (mx - mn)), l2 = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      r = clamp(l2 + (r - l2) * vs, 0, 1); g = clamp(l2 + (g - l2) * vs, 0, 1); b = clamp(l2 + (b - l2) * vs, 0, 1);
    }
    if (dhVal !== 0) {
      const mnD = r < g ? (r < b ? r : b) : g < b ? g : b, sub = dh14 * (1.0 - mnD);
      r = clamp((r - sub) * dhG + dhL, 0, 1); g = clamp((g - sub) * dhG + dhL, 0, 1); b = clamp((b - sub) * dhG + dhL, 0, 1);
      const ld = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      r = clamp(ld + (r - ld) * dhS, 0, 1); g = clamp(ld + (g - ld) * dhS, 0, 1); b = clamp(ld + (b - ld) * dhS, 0, 1);
    }
    if (r >= 0.99 || g >= 0.99 || b >= 0.99) clipped++;
  }
  return clipped / n;
}

export function computeDeepAutoEnhance(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  currentEdits?: EditSettings
): AutoEnhanceResult {
  const baseEdits = clampEditSettings(currentEdits);
  const analysis = runInternalAnalysis(rgba, width, height);
  const m = analysis.metrics;
  const { illumR, illumG, illumB } = analysis;
  const scene = classifyScene(m, illumR, illumB);

  // Step 2: Shades-of-Gray + Neutral-Weighted AWB with Monochrome, Sunset & Skin Guards
  const rawTemp = clamp(Math.round(((illumB - illumR) / Math.max(illumR + illumB, 0.05)) * 125), -45, 45);
  const rbAvg = 0.5 * (illumR + illumB);
  const rawTint = clamp(Math.round(((illumG - rbAvg) / Math.max(illumG + rbAvg, 0.05)) * 135), -35, 35);

  let temperature = rawTemp, tint = rawTint;
  if (scene === "monochrome") {
    temperature = 0; tint = 0;
  } else {
    const isGolden = scene === "sunset" || (m.warmFraction > 0.22 && illumR > illumB * 1.15 && m.p50 >= 0.18);
    if (isGolden) {
      if (temperature < 0) temperature = Math.max(-6, Math.round(temperature * 0.15));
      tint = clamp(tint, -12, 12);
    }
    if (m.skinFraction > 0.12) {
      temperature = Math.max(-12, temperature);
      tint = rawTint > 18 ? clamp(rawTint, -14, 24) : clamp(tint, -14, 14);
    }
  }
  temperature = temperature || 0; tint = tint || 0;

  // Step 3: Scene-Adaptive Tone Solver
  const spread = m.p95 - m.p05;
  let exposure = 0, contrast = 0, highlights = 0, shadows = 0, whites = 0, blacks = 0, dehaze = 0;

  if (scene === "night") {
    exposure = roundStep(clamp((0.25 - m.p50) * 1.6, -0.30, 0.65));
    shadows = clamp(Math.round(26 * (1.0 - clamp(m.estimatedNoise * 12, 0, 0.75))), 5, 28);
    highlights = m.p95 > 0.65 ? -20 : 0;
    contrast = clamp(Math.round((0.50 - spread) * 20), -5, 10);
    whites = m.p99 < 0.80 ? clamp(Math.round((0.80 - m.p99) * 30), 0, 10) : 0;
    blacks = m.p01 > 0.05 ? clamp(-Math.round((m.p01 - 0.05) * 80), -12, 0) : 0;
  } else if (scene === "backlit") {
    exposure = roundStep(clamp((0.40 - m.p50) * 1.1, -0.35, 0.45));
    highlights = clamp(-Math.round(35 + Math.max(0, m.p95 - 0.82) * 170), -65, -35);
    shadows = clamp(Math.round(28 + Math.max(0, 0.24 - m.p25) * 120), 28, 52);
    contrast = clamp(Math.round((0.84 - spread) * 40), -10, 8);
    whites = clamp(Math.round((0.92 - m.p99) * 90), -25, 10);
    blacks = clamp(-Math.round((m.p01 - 0.03) * 120), -15, 12);
    dehaze = m.estimatedNoise < 0.028 ? 4 : 0;
  } else if (scene === "flat") {
    exposure = roundStep(clamp((0.46 - m.p50) * 1.8, -0.80, 0.90));
    contrast = clamp(Math.round(16 + Math.max(0, 0.48 - spread) * 45), 16, 28);
    highlights = m.p95 > 0.80 ? clamp(-Math.round((m.p95 - 0.80) * 150), -30, 0) : 0;
    shadows = m.p05 < 0.18 ? clamp(Math.round((0.18 - m.p05) * 120), 0, 24) : 0;
    whites = clamp(Math.round((0.92 - m.p99) * 90), -15, 32);
    blacks = clamp(-Math.round((m.p01 - 0.04) * 150), -35, 15);
    dehaze = m.estimatedNoise < 0.028 ? clamp(Math.round(8 + Math.max(0, 0.48 - spread) * 22), 8, 14) : 0;
  } else if (scene === "well-exposed") {
    exposure = roundStep(clamp((0.48 - m.p50) * 0.65, -0.15, 0.15));
    contrast = clamp(Math.round((0.76 - spread) * 28), -8, 8);
    highlights = m.p95 > 0.86 ? clamp(-Math.round((m.p95 - 0.86) * 100), -12, 0) : 0;
    shadows = m.p05 < 0.10 ? clamp(Math.round((0.10 - m.p05) * 120), 0, 12) : 0;
    whites = clamp(Math.round((0.94 - m.p99) * 50), -8, 10);
    blacks = clamp(-Math.round((m.p01 - 0.03) * 80), -10, 8);
  } else if (scene === "sunset") {
    exposure = roundStep(clamp((0.44 - m.p50) * 1.4, -0.60, 0.65));
    highlights = m.p95 > 0.78 ? clamp(-Math.round((m.p95 - 0.78) * 200), -55, 0) : 0;
    shadows = m.p05 < 0.16 ? clamp(Math.round((0.16 - m.p05) * 190), 0, 38) : 0;
    contrast = clamp(Math.round((0.72 - spread) * 45), -10, 22);
    whites = clamp(Math.round((0.93 - m.p99) * 100), -20, 25);
    blacks = clamp(-Math.round((m.p01 - 0.03) * 140), -25, 15);
    dehaze = m.estimatedNoise < 0.028 && spread < 0.65 ? 4 : 0;
  } else {
    exposure = roundStep(clamp((0.48 - m.p50) * 1.9, -1.35, 1.35));
    highlights = m.p95 > 0.78 ? clamp(-Math.round((m.p95 - 0.78) * 220), -65, 0)
      : m.p95 < 0.62 ? clamp(Math.round((0.62 - m.p95) * 65), 0, 20) : 0;
    shadows = m.p05 < 0.16 ? clamp(Math.round((0.16 - m.p05) * 220), 0, 50)
      : m.p05 > 0.32 ? clamp(-Math.round((m.p05 - 0.32) * 90), -20, 0) : 0;
    contrast = clamp(Math.round((0.72 - spread) * 55), -15, 28);
    whites = clamp(Math.round((0.93 - m.p99) * 110), -25, 35);
    blacks = clamp(-Math.round((m.p01 - 0.04) * 160), -40, 20);
    dehaze = m.estimatedNoise < 0.028 && spread < 0.65 ? 5 : 0;
  }

  // Step 4: Inverse-Saturation Adaptive Vibrance & Noise-Gated Clarity/Dehaze
  let vibrance = scene === "monochrome" ? 0 : clamp(Math.round((0.44 - m.meanSat) * 55), 0, 26);
  if (m.skinFraction > 0.15) vibrance = Math.round(vibrance * 0.55);

  let clarity = 0;
  if (scene === "night" || m.estimatedNoise > 0.030) {
    clarity = 0; dehaze = 0;
  } else {
    clarity = clamp(Math.round((1.0 - m.estimatedNoise * 28) * (scene === "flat" ? 14 : 8)), 0, 14);
  }

  // Iterative Zero-Clipping Guard (projectedP99 <= 0.98 && projectedClipHighRatio <= 0.015)
  const tN = temperature / 100.0, gN = tint / 100.0;
  const maxWbGain = Math.max(1.0 + tN * 0.25 + gN * 0.05, 1.0 - gN * 0.2, 1.0 - tN * 0.25 + gN * 0.05);

  for (let i = 0; i < 40; i++) {
    const p99Out = projectStageBScalar(m.p99, maxWbGain, exposure, contrast, highlights, shadows, whites, blacks, dehaze);
    const clipOut = p99Out <= 0.98
      ? evaluateProjectedClipHighRatio(analysis, temperature, tint, exposure, contrast, highlights, shadows, whites, blacks, vibrance, dehaze)
      : 1.0;
    if (p99Out <= 0.98 && clipOut <= 0.015) break;
    if (whites > -60) whites = Math.max(-60, whites - 5);
    else if (highlights > -90) highlights = Math.max(-90, highlights - 6);
    else if (exposure > -2.0) exposure = roundStep(exposure - 0.05);
    else break;
  }

  return {
    edits: clampEditSettings({
      ...baseEdits,
      temperature, tint,
      exposure: exposure || 0, contrast: contrast || 0, highlights: highlights || 0,
      shadows: shadows || 0, whites: whites || 0, blacks: blacks || 0,
      vibrance: vibrance || 0, clarity: clarity || 0, dehaze: dehaze || 0,
    }),
    scene,
    sceneLabel: SCENE_LABELS[scene],
    metrics: m,
  };
}
