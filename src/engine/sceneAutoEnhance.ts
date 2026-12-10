import { EditSettings, clampEditSettings, createDefaultEditSettings } from "../types/darkknight";
import { applyV2StageBToneToRgb, applyV2VibranceToRgb, precomputeBasicParams } from "./pipeline/basic";
import { applyDcpDehazePixel } from "./pipeline/dehazeDcp";

export type SceneClass = "monochrome" | "night" | "sunset" | "backlit" | "flat" | "well-exposed" | "general";
export type AutoStyle = "balanced" | "natural" | "vivid" | "filmic" | "portrait";

export const AUTO_STYLES: readonly AutoStyle[] = Object.freeze([
  "balanced", "natural", "vivid", "filmic", "portrait",
]);
export const AUTO_STYLE_LABELS: Readonly<Record<AutoStyle, string>> = Object.freeze({
  balanced: "Balanced", natural: "Natural", vivid: "Vivid", filmic: "Filmic", portrait: "Portrait",
});
export const SCENE_LABELS: Readonly<Record<SceneClass, string>> = Object.freeze({
  monochrome: "Monochrome", night: "Night Scene", sunset: "Golden Hour",
  backlit: "Backlit", flat: "Overcast", "well-exposed": "Balanced", general: "Auto Enhanced",
});

export interface SceneMetrics {
  p01: number; p05: number; p25: number; p50: number; p75: number; p95: number; p99: number;
  meanLum: number; meanSat: number; p90Sat: number;
  clipHighRatio: number; clipLowRatio: number;
  warmFraction: number; skinFraction: number;
  estimatedNoise: number;
  sogR: number; sogG: number; sogB: number;
}
export interface AutoEnhanceResult {
  edits: EditSettings; scene: SceneClass; sceneLabel: string; style: AutoStyle; metrics: SceneMetrics;
}
export interface DeepAutoEnhanceOptions {
  /** Optional EXIF ISO sensitivity so downscaled analysis still engages the high-ISO noise guard. */
  exifIso?: number | null;
}

/**
 * Returns a conservative Immerkaer-scale noise floor inferred from EXIF ISO when downscaling
 * (e.g., 1600x1200 -> 160x120) averages out sensor noise before 2D scene analysis.
 */
export function computeIsoNoiseFloor(exifIso?: number | null): number {
  if (typeof exifIso !== "number" || !Number.isFinite(exifIso) || exifIso < 1600) {
    return 0;
  }
  if (exifIso >= 12800) return 0.065;
  if (exifIso >= 6400) return 0.052;
  if (exifIso >= 3200) return 0.038;
  return 0.028;
}
interface ToneParams {
  temp: number; tint: number; exp: number; con: number; hi: number; sh: number;
  wh: number; bl: number; vib: number; sat: number; tex: number; clarity: number; dh: number;
  cH: number; cL: number; cD: number; cS: number;
}
interface SpatialSceneFeatures {
  topHalfWarmFrac: number;
  topSunsetSkyFrac: number;
  topMeanY: number;
  botMeanY: number;
  topDarkFrac: number;
  centerP50: number;
  darkFoliageFrac: number;
}
interface SampleFeatures {
  srcClipHigh: number; brightNeutralRatio: number; skyRatio: number; foliageRatio: number;
  daylightSkyRatio: number; sunlitFoliageRatio: number;
  skinFrac: number; darkMass: number; brightMass: number; midMass: number;
  p90Sat: number; p98: number; neuFrac: number;
  neuR: number; neuG: number; neuB: number;
  illumLinR: number; illumLinG: number; illumLinB: number;
  illumR: number; illumG: number; illumB: number;
}
interface InternalAnalysis {
  metrics: SceneMetrics;
  spatial: SpatialSceneFeatures;
  sampleR: Float32Array; sampleG: Float32Array; sampleB: Float32Array; sampleCount: number;
}

const IMMERKAER_SCALE = Math.sqrt(Math.PI / 2) / 6.0;
const INV_255 = 1.0 / 255.0;
const INV_2_2 = 1.0 / 2.2;

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);
const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
const ss = (e0: number, e1: number, x: number): number => {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3.0 - 2.0 * t);
};
const roundAway = (v: number): number => (v < 0 ? -Math.round(-v) : Math.round(v)) || 0;
const roundStep = (v: number, step = 0.05): number => (roundAway(v / step) * step) || 0;
const rc = (v: number, lo: number, hi: number): number => clamp(roundAway(v), lo, hi) || 0;

/**
 * Inclusive Fitzpatrick I–VI skin-tone predicate with tightened YCbCr + RGB-ratio +
 * HSL-saturation bounds so warm terracotta brick, amber wood grain, and desert sand
 * are rejected while human skin under daylight, tungsten, and fluorescent casts passes.
 */
export function isInclusiveSkin(r: number, g: number, b: number): boolean {
  const y = 0.299 * r + 0.587 * g + 0.114 * b;
  if (y < 0.08 || y > 0.92) return false;
  if (!(r > g && r > b)) return false;
  const minC = g < b ? g : b;
  const d = r - minC;
  if (d < 0.04) return false;
  const safeG = g > 0.01 ? g : 0.01;
  // Reject saturated terracotta/brick (R/G > 1.85) and blue-depleted amber wood/desert (B/G < 0.48)
  if (r / safeG > 1.85 || b / safeG < 0.48) return false;
  const l = 0.5 * (r + minC);
  const sat = l > 0.5 ? d / Math.max(2.0 - r - minC, 1e-6) : d / Math.max(r + minC, 1e-6);
  if (sat < 0.10 || sat > 0.68) return false;
  const r255 = r * 255.0, g255 = g * 255.0, b255 = b * 255.0;
  const cb = 128.0 - 0.168736 * r255 - 0.331264 * g255 + 0.5 * b255;
  const cr = 128.0 + 0.5 * r255 - 0.418688 * g255 - 0.081312 * b255;
  return cb >= 88.0 && cb <= 127.0 && cr >= 134.0 && cr <= 166.0;
}

export interface AreaAveragedSceneAnalysis {
  width: number;
  height: number;
  metrics: SceneMetrics;
}

function findBinPercentile(bins: Uint32Array, total: number, frac: number): number {
  const target = Math.max(1, Math.ceil(total * frac));
  let acc = 0;
  for (let i = 0; i < 256; i++) {
    acc += bins[i];
    if (acc >= target) return i * INV_255;
  }
  return 1.0;
}

function runInternalAnalysis(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  maxW = 320,
  maxH = 240
): InternalAnalysis & { analyzedWidth: number; analyzedHeight: number; spatialSkinScale: number } {
  const safeW = Math.max(0, width | 0), safeH = Math.max(0, height | 0);
  if (safeW === 0 || safeH === 0 || rgba.length < safeW * safeH * 4) {
    return {
      analyzedWidth: 0,
      analyzedHeight: 0,
      spatialSkinScale: 1,
      metrics: {
        p01: 0, p05: 0, p25: 0.25, p50: 0.5, p75: 0.75, p95: 0.95, p99: 1,
        meanLum: 0.5, meanSat: 0, p90Sat: 0, clipHighRatio: 0, clipLowRatio: 0,
        warmFraction: 0, skinFraction: 0, estimatedNoise: 0, sogR: 0.5, sogG: 0.5, sogB: 0.5,
      },
      spatial: {
        topHalfWarmFrac: 0, topSunsetSkyFrac: 0, topMeanY: 0.5, botMeanY: 0.5,
        topDarkFrac: 0, centerP50: 0.5, darkFoliageFrac: 0,
      },
      sampleR: new Float32Array(0), sampleG: new Float32Array(0), sampleB: new Float32Array(0), sampleCount: 0,
    };
  }

  // v0.84.0: Native 1:1 analysis up to 320x240, or clean area-averaged box downsampling above 320x240
  const needsAreaAvg = safeW > maxW || safeH > maxH;
  const aw = needsAreaAvg ? Math.max(1, Math.min(safeW, maxW)) : safeW;
  const ah = needsAreaAvg ? Math.max(1, Math.min(safeH, maxH)) : safeH;
  const total = aw * ah;
  const scaleX = safeW / aw;
  const scaleY = safeH / ah;

  const lumaGrid = new Float32Array(total);
  const skinMask = new Uint8Array(total);
  const lumaBins = new Uint32Array(256), satBins = new Uint32Array(256), centerLumaBins = new Uint32Array(256);
  const clipStride = total > 4800 ? Math.max(1, Math.floor(total / 4800)) : 1;
  const maxSamples = Math.ceil(total / clipStride);
  const sampleR = new Float32Array(maxSamples), sampleG = new Float32Array(maxSamples), sampleB = new Float32Array(maxSamples);

  let sampleCount = 0, gridIdx = 0, sumLum = 0, sumSat = 0, clipHigh = 0, clipLow = 0, warmCount = 0, skinCount = 0;
  let borderSkin = 0, borderTotal = 0, centerSkin = 0, centerTotal = 0;
  let topWarmCount = 0, topSunsetCount = 0, topDarkCount = 0, topLumSum = 0, topCount = 0;
  let botLumSum = 0, botCount = 0, centerLumCount = 0, darkFolCount = 0;
  let sumR6 = 0, sumG6 = 0, sumB6 = 0, sogCount = 0, allR6 = 0, allG6 = 0, allB6 = 0;

  const bX0 = Math.max(1, Math.floor(aw * 0.1));
  const bX1 = Math.min(aw - 1, Math.ceil(aw * 0.9));
  const bY0 = Math.max(1, Math.floor(ah * 0.1));
  const bY1 = Math.min(ah - 1, Math.ceil(ah * 0.9));
  const cX0 = Math.floor(aw * 0.2);
  const cX1 = Math.ceil(aw * 0.8);
  const cY0 = Math.floor(ah * 0.2);
  const cY1 = Math.ceil(ah * 0.8);
  const subCX0 = Math.floor(aw * 0.25);
  const subCX1 = Math.ceil(aw * 0.75);
  const subCY0 = Math.floor(ah * 0.25);
  const subCY1 = Math.ceil(ah * 0.75);
  const topYEnd = Math.ceil(ah * 0.45);
  const botYStart = Math.floor(ah * 0.55);

  for (let ay = 0; ay < ah; ay++) {
    const sy0 = needsAreaAvg ? Math.floor(ay * scaleY) : ay;
    const sy1 = needsAreaAvg ? Math.max(sy0 + 1, Math.min(safeH, Math.floor((ay + 1) * scaleY))) : ay + 1;
    const subStepY = sy1 - sy0 > 4 ? Math.ceil((sy1 - sy0) / 4) : 1;
    const inBorderY = ay < bY0 || ay >= bY1;
    const inCenterY = ay >= cY0 && ay < cY1;
    const inSubCenterY = ay >= subCY0 && ay < subCY1;
    const inTopZone = ay < topYEnd;
    const inBotZone = ay >= botYStart;

    for (let ax = 0; ax < aw; ax++) {
      let r: number, g: number, b: number;
      if (!needsAreaAvg) {
        const o = (ay * safeW + ax) << 2;
        r = rgba[o] * INV_255;
        g = rgba[o + 1] * INV_255;
        b = rgba[o + 2] * INV_255;
      } else {
        const sx0 = Math.floor(ax * scaleX);
        const sx1 = Math.max(sx0 + 1, Math.min(safeW, Math.floor((ax + 1) * scaleX)));
        const subStepX = sx1 - sx0 > 4 ? Math.ceil((sx1 - sx0) / 4) : 1;
        let sr = 0, sg = 0, sb = 0, cnt = 0;
        for (let sy = sy0; sy < sy1; sy += subStepY) {
          const rowOff = sy * safeW;
          for (let sx = sx0; sx < sx1; sx += subStepX) {
            const o = (rowOff + sx) << 2;
            sr += rgba[o];
            sg += rgba[o + 1];
            sb += rgba[o + 2];
            cnt++;
          }
        }
        const invCnt = INV_255 / Math.max(1, cnt);
        r = sr * invCnt;
        g = sg * invCnt;
        b = sb * invCnt;
      }

      const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      lumaGrid[gridIdx] = lum;
      if (gridIdx % clipStride === 0) { sampleR[sampleCount] = r; sampleG[sampleCount] = g; sampleB[sampleCount++] = b; }
      const isSkinPx = isInclusiveSkin(r, g, b);
      if (isSkinPx) {
        skinMask[gridIdx] = 1;
        skinCount++;
      }
      const inBorder = inBorderY || ax < bX0 || ax >= bX1;
      if (inBorder) {
        borderTotal++;
        if (isSkinPx) borderSkin++;
      } else if (inCenterY && ax >= cX0 && ax < cX1) {
        centerTotal++;
        if (isSkinPx) centerSkin++;
      }

      gridIdx++;
      sumLum += lum;
      const lumBin = lum >= 1 ? 255 : (lum * 255 + 0.5) | 0;
      lumaBins[lumBin]++;
      if (inSubCenterY && ax >= subCX0 && ax < subCX1) {
        centerLumaBins[lumBin]++;
        centerLumCount++;
      }
      const maxC = r > g ? (r > b ? r : b) : g > b ? g : b;
      const minC = r < g ? (r < b ? r : b) : g < b ? g : b;
      if (maxC >= 0.99) clipHigh++;
      if (minC <= 0.01) clipLow++;
      if (g > r * 1.04 && g > b * 1.18 && r > b * 1.08 && maxC > 0.04) darkFolCount++;
      const d = maxC - minC;
      let sat = 0;
      if (d > 1e-6) {
        const l = 0.5 * (maxC + minC);
        sat = l > 0.5 ? d / Math.max(2.0 - maxC - minC, 1e-6) : d / Math.max(maxC + minC, 1e-6);
        const hue = maxC === r ? ((g - b) / d + (g < b ? 6.0 : 0.0)) * 60.0
          : maxC === g ? ((b - r) / d + 2.0) * 60.0 : ((r - g) / d + 4.0) * 60.0;
        if (hue >= 10.0 && hue <= 55.0 && sat > 0.25) warmCount++;
      }
      if (inTopZone) {
        topCount++;
        topLumSum += lum;
        if (lum < 0.12) topDarkCount++;
        if (r > g * 1.08 && r > b * 1.28 && lum > 0.20) {
          topWarmCount++;
          if (r > g * 1.10 && r > b * 1.40 && sat > 0.28) topSunsetCount++;
        }
      } else if (inBotZone) {
        botCount++;
        botLumSum += lum;
      }
      sumSat += sat;
      satBins[sat >= 1 ? 255 : (sat * 255 + 0.5) | 0]++;
      const r2 = r * r, g2 = g * g, b2 = b * b;
      const r6 = r2 * r2 * r2, g6 = g2 * g2 * g2, b6 = b2 * b2 * b2;
      allR6 += r6; allG6 += g6; allB6 += b6;
      if (lum > 0.04 && lum < 0.94) { sumR6 += r6; sumG6 += g6; sumB6 += b6; sogCount++; }
    }
  }

  let flatLap = 0, flatN = 0, wideLap = 0, wideN = 0, allLap = 0, allN = 0;
  let skinGradSum = 0, skinGradN = 0;
  for (let y = 1; y < ah - 1; y++) {
    const row = y * aw, rowU = row - aw, rowD = row + aw;
    for (let x = 1; x < aw - 1; x++) {
      const i = row + x;
      const grad = Math.abs(lumaGrid[i + 1] - lumaGrid[i - 1]) + Math.abs(lumaGrid[rowD + x] - lumaGrid[rowU + x]);
      if (skinMask[i] === 1) {
        skinGradSum += grad;
        skinGradN++;
      }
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
  let estimatedNoise = 0;
  if (flatN >= Math.max(8, allN * 0.04)) estimatedNoise = IMMERKAER_SCALE * (flatLap / flatN);
  else if (flatN + wideN > 0) estimatedNoise = IMMERKAER_SCALE * ((flatLap + wideLap) / (flatN + wideN));
  else if (allN > 0) estimatedNoise = IMMERKAER_SCALE * (allLap / allN);

  // Spatial portrait-plausibility bounds: reject wall-to-wall textured brick/wood/desert
  const rawSkinFrac = skinCount / total;
  let spatialSkinScale = 1.0;
  if (skinCount > 0) {
    const borderSkinFrac = borderTotal > 0 ? borderSkin / borderTotal : 0;
    const centerSkinFrac = centerTotal > 0 ? centerSkin / centerTotal : 0;
    // Uniform wall-to-wall background covering > 72% of frame including outer border ring
    if (rawSkinFrac > 0.72 && borderSkinFrac >= centerSkinFrac * 0.85) {
      spatialSkinScale *= 0.15;
    }
    // High-frequency rough texture inside skin candidates (e.g., brick mortar / wood grain)
    if (skinGradN > 0) {
      const meanSkinGrad = skinGradSum / skinGradN;
      spatialSkinScale *= 1.0 - 0.85 * ss(0.08, 0.20, meanSkinGrad);
    }
  }
  const effectiveSkinFrac = rawSkinFrac * spatialSkinScale;

  const denom = sogCount > 0 ? sogCount : total;
  return {
    analyzedWidth: aw,
    analyzedHeight: ah,
    spatialSkinScale,
    metrics: {
      p01: findBinPercentile(lumaBins, total, 0.01), p05: findBinPercentile(lumaBins, total, 0.05),
      p25: findBinPercentile(lumaBins, total, 0.25), p50: findBinPercentile(lumaBins, total, 0.50),
      p75: findBinPercentile(lumaBins, total, 0.75), p95: findBinPercentile(lumaBins, total, 0.95),
      p99: findBinPercentile(lumaBins, total, 0.99),
      meanLum: sumLum / total, meanSat: sumSat / total, p90Sat: findBinPercentile(satBins, total, 0.90),
      clipHighRatio: clipHigh / total, clipLowRatio: clipLow / total,
      warmFraction: warmCount / total, skinFraction: effectiveSkinFrac, estimatedNoise,
      sogR: Math.pow((sogCount > 0 ? sumR6 : allR6) / denom, 1 / 6),
      sogG: Math.pow((sogCount > 0 ? sumG6 : allG6) / denom, 1 / 6),
      sogB: Math.pow((sogCount > 0 ? sumB6 : allB6) / denom, 1 / 6),
    },
    spatial: {
      topHalfWarmFrac: topCount > 0 ? topWarmCount / topCount : 0,
      topSunsetSkyFrac: topCount > 0 ? topSunsetCount / topCount : 0,
      topMeanY: topCount > 0 ? topLumSum / topCount : sumLum / total,
      botMeanY: botCount > 0 ? botLumSum / botCount : sumLum / total,
      topDarkFrac: topCount > 0 ? topDarkCount / topCount : 0,
      centerP50: centerLumCount > 0 ? findBinPercentile(centerLumaBins, centerLumCount, 0.50) : findBinPercentile(lumaBins, total, 0.50),
      darkFoliageFrac: darkFolCount / total,
    },
    sampleR, sampleG, sampleB, sampleCount,
  };
}

export function analyzeSceneMetrics(rgba: Uint8ClampedArray, width: number, height: number): SceneMetrics {
  return runInternalAnalysis(rgba, width, height).metrics;
}

/**
 * v0.84.0: Explicit 320×240 area-averaged (box-downsampled) scene analysis entry point
 * replacing strided nearest-neighbor subsampling for aliasing-free tone/WB/skin metrics.
 */
export function analyzeSceneAreaAveraged(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  maxW = 320,
  maxH = 240
): AreaAveragedSceneAnalysis {
  const res = runInternalAnalysis(rgba, width, height, maxW, maxH);
  return {
    width: res.analyzedWidth,
    height: res.analyzedHeight,
    metrics: res.metrics,
  };
}

function analyzeSamples(
  a: InternalAnalysis & { spatialSkinScale?: number }
): SampleFeatures {
  const n = a.sampleCount;
  if (n === 0) {
    return {
      srcClipHigh: 0, brightNeutralRatio: 0, skyRatio: 0, foliageRatio: 0,
      daylightSkyRatio: 0, sunlitFoliageRatio: 0, skinFrac: 0,
      darkMass: 0, brightMass: 0, midMass: 0, p90Sat: 0, p98: 0, neuFrac: 0,
      neuR: 0.5, neuG: 0.5, neuB: 0.5, illumLinR: 1, illumLinG: 1, illumLinB: 1, illumR: 1, illumG: 1, illumB: 1,
    };
  }
  const { sampleR, sampleG, sampleB } = a;
  const satBins = new Uint32Array(256), lumBins = new Uint32Array(256);
  let clipHi = 0, brightNeu = 0, skyC = 0, folC = 0, daySkyC = 0, sunFolC = 0;
  let skinC = 0, darkM = 0, brightM = 0, midM = 0;
  let cleanR = 0, cleanG = 0, cleanB = 0, cleanC = 0, allR = 0, allG = 0, allB = 0;
  let neuLinR = 0, neuLinG = 0, neuLinB = 0, neuSR = 0, neuSG = 0, neuSB = 0, neuC = 0;

  for (let i = 0; i < n; i++) {
    const r = sampleR[i], g = sampleG[i], b = sampleB[i];
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const mx = r > g ? (r > b ? r : b) : g > b ? g : b, mn = r < g ? (r < b ? r : b) : g < b ? g : b;
    const d = mx - mn, sat = d > 1e-6 ? d / Math.max(1.0 - Math.abs(mx + mn - 1.0), 1e-6) : 0.0;
    lumBins[lum >= 1 ? 255 : (lum * 255 + 0.5) | 0]++;
    satBins[sat >= 1 ? 255 : (sat * 255 + 0.5) | 0]++;
    if (mx >= 0.99) clipHi++;
    if (lum > 0.72 && d < 0.18) brightNeu++;
    if (lum < 0.08) darkM++;
    if (lum > 0.75) brightM++;
    if (lum >= 0.18 && lum <= 0.68) midM++;
    if (isInclusiveSkin(r, g, b)) skinC++;
    const isSky = mx > 0.38 && b > r * 1.18 && b > g * 1.04 && sat > 0.22;
    const isFol = g > r * 1.12 && g > b * 1.12 && mx > 0.15;
    if (isSky) skyC++;
    if (isFol) folC++;
    if (b > 0.72 && g > 0.55 && r > 0.40 && b >= r * 1.05) daySkyC++;
    if (g > 0.25 && g > r * 1.12 && g > b * 1.15) sunFolC++;
    const rl = Math.pow(r, 2.2), gl = Math.pow(g, 2.2), bl = Math.pow(b, 2.2);
    allR += rl; allG += gl; allB += bl;
    if (!isSky && !isFol && lum > 0.04 && lum < 0.94) { cleanR += rl; cleanG += gl; cleanB += bl; cleanC++; }
    if (d < 0.16 && sat < 0.28 && lum > 0.08 && lum < 0.90) {
      neuLinR += rl; neuLinG += gl; neuLinB += bl; neuSR += r; neuSG += g; neuSB += b; neuC++;
    }
  }

  const invN = 1.0 / n, useClean = cleanC >= Math.max(8, Math.floor(n / 20)), cDen = useClean ? cleanC : n;
  let bR = (useClean ? cleanR : allR) / cDen, bG = (useClean ? cleanG : allG) / cDen, bB = (useClean ? cleanB : allB) / cDen;
  const bMean = (bR + bG + bB) / 3.0;
  if (bMean > 1e-6) { bR /= bMean; bG /= bMean; bB /= bMean; } else { bR = 1; bG = 1; bB = 1; }
  const neuFrac = neuC * invN;
  let illumLinR = bR, illumLinG = bG, illumLinB = bB, neuR = 0.5, neuG = 0.5, neuB = 0.5;
  if (neuC > 0) {
    neuR = neuSR / neuC; neuG = neuSG / neuC; neuB = neuSB / neuC;
    const nR = neuLinR / neuC, nG = neuLinG / neuC, nB = neuLinB / neuC, nMean = (nR + nG + nB) / 3.0;
    if (nMean > 1e-6) {
      const wNeu = 0.65 * ss(0.03, 0.18, neuFrac);
      illumLinR = lerp(bR, nR / nMean, wNeu); illumLinG = lerp(bG, nG / nMean, wNeu); illumLinB = lerp(bB, nB / nMean, wNeu);
    }
  }
  return {
    srcClipHigh: clipHi * invN, brightNeutralRatio: brightNeu * invN, skyRatio: skyC * invN, foliageRatio: folC * invN,
    daylightSkyRatio: daySkyC * invN, sunlitFoliageRatio: sunFolC * invN,
    skinFrac: skinC * invN * (a.spatialSkinScale ?? 1.0), darkMass: darkM * invN, brightMass: brightM * invN, midMass: midM * invN,
    p90Sat: findBinPercentile(satBins, n, 0.90), p98: findBinPercentile(lumBins, n, 0.98),
    neuFrac, neuR, neuG, neuB, illumLinR, illumLinG, illumLinB,
    illumR: Math.pow(Math.max(illumLinR, 1e-6), INV_2_2),
    illumG: Math.pow(Math.max(illumLinG, 1e-6), INV_2_2),
    illumB: Math.pow(Math.max(illumLinB, 1e-6), INV_2_2),
  };
}

function isUnderexposedForestScene(m: SceneMetrics, spf: SpatialSceneFeatures): boolean {
  return (
    m.p50 < 0.24 &&
    (spf.darkFoliageFrac > 0.12 ||
      (m.estimatedNoise < 0.020 && m.p95 > 0.35 && spf.darkFoliageFrac > 0.08))
  );
}

function isDimWarmIndoorScene(m: SceneMetrics, spf: SpatialSceneFeatures): boolean {
  return (
    m.p50 < 0.24 &&
    m.p99 > 0.75 &&
    m.p95 > 0.52 &&
    m.warmFraction > 0.55 &&
    m.meanSat > 0.45 &&
    m.estimatedNoise < 0.020 &&
    spf.topDarkFrac < 0.62
  );
}

function classifyScene(
  m: SceneMetrics,
  sf: SampleFeatures,
  spf: SpatialSceneFeatures,
  highKeyConf: number
): SceneClass {
  if (sf.p90Sat < 0.06 || (sf.p90Sat < 0.09 && m.meanSat < 0.035)) return "monochrome";
  const daylightCanopy =
    sf.daylightSkyRatio >= 0.05 || (sf.sunlitFoliageRatio >= 0.08 && m.p95 >= 0.80);
  const underexposedForest = isUnderexposedForestScene(m, spf);
  const dimWarmIndoor = isDimWarmIndoorScene(m, spf);
  const darkFrame = m.p50 < 0.22 && (m.p95 < 0.72 || m.p75 < 0.36);

  if (darkFrame && daylightCanopy && (m.p95 >= 0.80 || sf.srcClipHigh > 0.02)) return "backlit";
  if (darkFrame && !daylightCanopy && !underexposedForest && !dimWarmIndoor) return "night";

  const sp = m.p95 - m.p05;
  // Backlit check before sunset so warm golden-hour backlit portraits classify as backlit
  if (
    (sp > 0.76 && m.p25 < 0.24 && (m.p95 > 0.86 || sf.srcClipHigh > 0.025)) ||
    ((sf.srcClipHigh > 0.05 || m.p95 > 0.92) &&
      spf.centerP50 < 0.48 &&
      m.p95 - spf.centerP50 > 0.42)
  ) {
    return "backlit";
  }

  // Sunset / golden hour: upper-half warm sky + brighter sky than foreground
  if (
    m.p50 >= 0.16 &&
    spf.topMeanY > spf.botMeanY * 1.15 &&
    (spf.topSunsetSkyFrac > 0.14 ||
      (spf.topHalfWarmFrac > 0.20 && m.warmFraction > 0.18 && sf.illumR > sf.illumB * 1.12))
  ) {
    return "sunset";
  }

  // Flat / overcast / hazy (excluding high-key snow and dark underexposed daylight/indoor)
  if (
    highKeyConf <= 0.35 &&
    !underexposedForest &&
    !dimWarmIndoor &&
    (sp < 0.48 ||
      (sp < 0.62 && m.p01 > 0.06) ||
      (m.p05 > 0.18 && sp < 0.65) ||
      (m.p01 >= 0.075 && m.meanSat < 0.16))
  ) {
    return "flat";
  }

  if (
    m.p50 >= 0.36 &&
    m.p50 <= 0.60 &&
    m.p05 >= 0.04 &&
    m.p05 <= 0.18 &&
    m.p95 >= 0.76 &&
    m.p95 <= 0.94 &&
    sf.srcClipHigh < 0.02
  ) {
    return "well-exposed";
  }
  return "general";
}

function evaluateProjectedClip(a: InternalAnalysis, p: ToneParams, isV2: boolean): [number, number] {
  const n = a.sampleCount;
  if (n === 0) return [0, 0];
  const t = p.temp * 0.01, gS = p.tint * 0.01;
  const rWb = 1.0 + t * 0.25 + gS * 0.05, gWb = 1.0 - gS * 0.2, bWb = 1.0 - t * 0.25 + gS * 0.05;
  const expG = Math.pow(2.0, p.exp / 2.2), slope = 1.0 + p.con * 0.005;
  const shA = p.sh * 0.0045, hiA = p.hi * 0.0045, blA = p.bl * 0.0035, whA = p.wh * 0.0035;
  const vibB = p.vib * 0.01, satS = 1.0 + p.sat * 0.01;
  const dh = p.dh * 0.01, dh14 = dh * 0.14, dhG = 1.0 + dh * 0.28, dhL = dh * 0.04, dhS = 1.0 + dh * 0.22;
  const v2Params = isV2
    ? precomputeBasicParams({
        ...createDefaultEditSettings(),
        processVersion: 2,
        temperature: p.temp,
        tint: p.tint,
        exposure: p.exp,
        contrast: p.con,
        highlights: p.hi,
        shadows: p.sh,
        whites: p.wh,
        blacks: p.bl,
        vibrance: p.vib,
        saturation: p.sat,
      })
    : null;
  const { sampleR, sampleG, sampleB } = a;
  // v2 Filmic highlight rolloff smoothly compresses highlights without hard clip
  const hiThresh = isV2 ? 0.992 : 0.99;
  const cLAmt = p.cL * 0.0022;
  let clipAny = 0, clipLuma = 0;

  for (let i = 0; i < n; i++) {
    let r = sampleR[i], g = sampleG[i], b = sampleB[i];
    if (!isV2 || !v2Params) {
      r = clamp(r * rWb * expG, 0, 1); g = clamp(g * gWb * expG, 0, 1); b = clamp(b * bWb * expG, 0, 1);
      if (p.con !== 0) { r = clamp((r - 0.5) * slope + 0.5, 0, 1); g = clamp((g - 0.5) * slope + 0.5, 0, 1); b = clamp((b - 0.5) * slope + 0.5, 0, 1); }
      const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b, oml = 1.0 - lum;
      const bb = lum < 0.5 ? 1.0 - lum * 2.0 : 0, wb = lum > 0.5 ? (lum - 0.5) * 2.0 : 0;
      const d = shA * oml * oml + hiA * lum * lum + blA * bb * bb + whA * wb * wb;
      r = clamp(r + d, 0, 1); g = clamp(g + d, 0, 1); b = clamp(b + d, 0, 1);
      if (p.vib !== 0) {
        const mx = r > g ? (r > b ? r : b) : g > b ? g : b, mn = r < g ? (r < b ? r : b) : g < b ? g : b;
        const vs = 1.0 + vibB * (1.0 - (mx - mn)), l2 = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        r = clamp(l2 + (r - l2) * vs, 0, 1); g = clamp(l2 + (g - l2) * vs, 0, 1); b = clamp(l2 + (b - l2) * vs, 0, 1);
      }
      if (p.sat !== 0) {
        const l3 = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        r = clamp(l3 + (r - l3) * satS, 0, 1); g = clamp(l3 + (g - l3) * satS, 0, 1); b = clamp(l3 + (b - l3) * satS, 0, 1);
      }
    } else {
      [r, g, b] = applyV2StageBToneToRgb(r, g, b, v2Params);
      if (p.vib !== 0) {
        [r, g, b] = applyV2VibranceToRgb(r, g, b, v2Params.vibBase);
      }
      if (p.sat !== 0) {
        const l3 = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        r = clamp(l3 + (r - l3) * satS, 0, 1); g = clamp(l3 + (g - l3) * satS, 0, 1); b = clamp(l3 + (b - l3) * satS, 0, 1);
      }
    }
    if (cLAmt !== 0) {
      const lc = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      const wL = lc > 0.35 ? Math.sin(clamp((lc - 0.35) / 0.65, 0, 1) * Math.PI) : 0;
      const dL = cLAmt * wL;
      r = clamp(r + dL, 0, 1); g = clamp(g + dL, 0, 1); b = clamp(b + dL, 0, 1);
    }
    if (p.dh !== 0) {
      if (isV2) {
        const minC = r < g ? (r < b ? r : b) : g < b ? g : b;
        const maxC = r > g ? (r > b ? r : b) : g > b ? g : b;
        [r, g, b] = applyDcpDehazePixel(r, g, b, minC, p.dh, maxC);
      } else {
        const sub = dh14 * (1.0 - (r < g ? (r < b ? r : b) : g < b ? g : b));
        r = clamp((r - sub) * dhG + dhL, 0, 1); g = clamp((g - sub) * dhG + dhL, 0, 1); b = clamp((b - sub) * dhG + dhL, 0, 1);
        const ld = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        r = clamp(ld + (r - ld) * dhS, 0, 1); g = clamp(ld + (g - ld) * dhS, 0, 1); b = clamp(ld + (b - ld) * dhS, 0, 1);
      }
    }
    if (r >= hiThresh || g >= hiThresh || b >= hiThresh) clipAny++;
    if (0.2126 * r + 0.7152 * g + 0.0722 * b >= hiThresh) clipLuma++;
  }
  return [clipAny / n, clipLuma / n];
}

/**
 * Evaluates projected highlight clipping `[clipAny, clipLuma]` for an edit state
 * using Sprint 1 linear tone science + Sprint 2 v2 Koschmieder DCP Dehaze (for `processVersion >= 2`)
 * or legacy v1 math (for `processVersion === 1`).
 */
export function evaluateProjectedClipForEdits(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  edits: Partial<EditSettings>
): [number, number] {
  const e = clampEditSettings(edits);
  const analysis = runInternalAnalysis(rgba, width, height);
  return evaluateProjectedClip(
    analysis,
    {
      temp: e.temperature,
      tint: e.tint,
      exp: e.exposure,
      con: e.contrast,
      hi: e.highlights,
      sh: e.shadows,
      wh: e.whites,
      bl: e.blacks,
      vib: e.vibrance,
      sat: e.saturation,
      tex: e.texture,
      clarity: e.clarity,
      dh: e.dehaze,
      cH: e.curveHighlights,
      cL: e.curveLights,
      cD: e.curveDarks,
      cS: e.curveShadows,
    },
    e.processVersion !== 1
  );
}

function solveBlacks(p01Val: number, maxNeg: number, gain = 140): number {
  return p01Val > 0.035 ? rc(-((p01Val - 0.035) * gain), -maxNeg, 0) : 0;
}

function solveSceneParams(
  m: SceneMetrics,
  sf: SampleFeatures,
  spf: SpatialSceneFeatures,
  scene: SceneClass,
  highKeyConf: number,
  style: AutoStyle
): ToneParams {
  const { p01, p05, p25, p50, p95, p99, estimatedNoise: ns } = m;
  const mono = scene === "monochrome", sp = p95 - p05;
  const underexposedForest = isUnderexposedForestScene(m, spf);
  const isSevereUnderexposedForest =
    underexposedForest && p50 < 0.16 && spf.darkFoliageFrac > 0.12;
  const dimWarmIndoor = isDimWarmIndoorScene(m, spf);
  const isHeavyHaze = scene === "flat" && p05 >= 0.25 && sp <= 0.55 && m.meanSat < 0.14;
  const isOvercastFlat = scene === "flat" && !isHeavyHaze && p50 >= 0.30 && p50 <= 0.55;
  const isNeonCityNight = scene === "night" && p95 > 0.48 && p50 >= 0.13 && ns < 0.025;
  const foliageFrac = Math.max(sf.foliageRatio, spf.darkFoliageFrac);

  // Disable false portrait skin damping on sunset clouds, neon walls, forest bark, & terracotta pots
  const effectiveSkinConf =
    scene === "sunset" || scene === "night" || underexposedForest
      ? 0
      : ss(0.10, 0.16, sf.skinFrac);

  const adapt = 0.65 * (0.30 + 0.70 * ss(0.02, 0.18, sf.neuFrac));
  const rawTemp = rc(((sf.illumLinB - sf.illumLinR) / Math.max(sf.illumLinR + sf.illumLinB, 0.05)) * 125.0 * adapt, -45, 45);
  const rbL = 0.5 * (sf.illumLinR + sf.illumLinB);
  const rawTint = rc(((sf.illumLinG - rbL) / Math.max(sf.illumLinG + rbL, 0.05)) * 135.0 * adapt, -35, 35);
  const neuGreen = sf.neuFrac >= 0.08 && sf.neuG > 0.5 * (sf.neuR + sf.neuB) * 1.05;

  let temp = mono ? 0 : rawTemp;
  let tint = mono ? 0 : rawTint;

  if (!mono) {
    const isGoldenOutdoor =
      scene === "sunset" ||
      (spf.topSunsetSkyFrac > 0.11 &&
        spf.topMeanY > spf.botMeanY * 1.15 &&
        !dimWarmIndoor &&
        scene !== "night");
    const isStrongIndoorTungsten =
      !isGoldenOutdoor &&
      foliageFrac < 0.08 &&
      (dimWarmIndoor || (sf.illumR > sf.illumB * 1.50 && m.warmFraction > 0.45 && p50 < 0.35));

    if (scene === "sunset") {
      // Protect & enrich golden-hour sunset warmth
      temp = clamp(Math.max(5, roundAway(temp * 0.2 + 5)), 4, 6);
      tint = clamp(tint, -2, 3);
    } else if (isGoldenOutdoor) {
      // Golden rim light / warm sunlit sky (e.g., backlit golden portrait): never cool!
      temp = clamp(Math.max(2, roundAway(temp * 0.2 + 2)), 2, 5);
      tint = clamp(tint, -2, 2);
    } else if (isSevereUnderexposedForest) {
      // Sunlit emerald redwood forest: warm golden sunbeams, zero cool/magenta shift
      temp = 2;
      tint = 0;
    } else if (foliageFrac > 0.14 && (underexposedForest || !neuGreen)) {
      // Forest / nature / ferns: NEVER cool blue-purple and NEVER push magenta tint
      temp = clamp(temp, -2, 4);
      tint = clamp(tint, -2, 1);
    } else if (scene === "night") {
      // Night neon / city alley: zero green-cyan shift; keep crisp neon glow
      const extremeTungsten = sf.illumR > sf.illumB * 1.75 && m.warmFraction > 0.75;
      if (isNeonCityNight && !extremeTungsten) {
        temp = clamp(roundAway(temp * 0.30), -2, 1);
        tint = clamp(roundAway(tint * 0.35), -1, 1);
      } else {
        temp = clamp(temp, extremeTungsten ? -10 : -4, 4);
        tint = clamp(tint, -2, 2);
      }
    } else if (isStrongIndoorTungsten) {
      // Tasteful partial tungsten cleanup while keeping cozy warm indoor ambiance
      const cleaned = rawTemp < -4 ? roundAway(rawTemp * 0.6) : -7;
      temp = clamp(cleaned, -12, -5);
      tint = clamp(roundAway(rawTint * 0.4), -3, 0);
    } else {
      if (sf.illumR > sf.illumB * 1.30) temp = Math.max(temp, -15);
      if (scene === "backlit") {
        // Backlit subjects: add subtle flattering golden warmth instead of turning skin grey-blue
        if (effectiveSkinConf > 0.3 && sf.illumR >= sf.illumB * 0.92) {
          temp = clamp(Math.max(temp, 2), 2, 3);
          tint = clamp(tint, -2, 2);
        } else {
          temp = clamp(Math.max(temp, -2), -2, 6);
          tint = clamp(tint, -3, 3);
        }
      } else if (effectiveSkinConf > 0) {
        // Indoor tungsten portraits still neutralize cleanly when neutral wall has orange cast
        const hasWarmNeutralWall = sf.neuFrac >= 0.08 && sf.neuR > sf.neuB * 1.18;
        const minTemp = hasWarmNeutralWall
          ? style === "portrait" ? -18 : -14
          : -4;
        temp = Math.max(temp, roundAway(lerp(-45, minTemp, effectiveSkinConf)));
        tint = clamp(
          tint,
          roundAway(lerp(-35, -10, effectiveSkinConf)),
          roundAway(lerp(35, rawTint > 12 && neuGreen ? 24 : 8, effectiveSkinConf))
        );
      }
      if (scene === "flat" && highKeyConf <= 0.35 && (sf.illumB > sf.illumR * 1.02 || m.sogB > m.sogR * 1.015)) {
        // Subtle warming on cool grey overcast skies & hazy water
        temp = clamp(Math.max(temp, 3), 2, 6);
        tint = clamp(tint, -2, 2);
      }
      if (sf.skyRatio > 0.15) {
        temp = Math.min(temp, roundAway(lerp(45, 10, ss(0.15, 0.25, sf.skyRatio))));
      }
      if (foliageFrac > 0.12 && !neuGreen) {
        tint = Math.min(tint, 2);
      }
      // Bright sunlit scenes with mild warm stone/walls (not indoor tungsten cast): preserve sunny warmth
      const isWarmTungstenNeutral = sf.neuFrac >= 0.08 && sf.neuR > sf.neuB * 1.25;
      if (scene === "well-exposed" && !isWarmTungstenNeutral && sf.illumR <= sf.illumB * 1.32 && temp < -1) {
        temp = clamp(roundAway(temp * 0.25), -1, 1);
        tint = clamp(roundAway(tint * 0.35), -1, 1);
      } else if (p50 > 0.35 && sf.illumR <= sf.illumB * 1.32 && !isWarmTungstenNeutral && temp < -4) {
        temp = clamp(roundAway(temp * 0.35), -4, 4);
      }
      if (sf.neuFrac < 0.08 && sf.illumR <= sf.illumB * 1.35) {
        temp = clamp(temp, -6, 6);
      }
    }
  }

  const silConf = ss(0.20, 0.42, sf.darkMass) * ss(0.22, 0.45, sf.brightMass) * (1.0 - ss(0.12, 0.28, sf.midMass));
  let exp = 0, con = 0, hi = 0, sh = 0, wh = 0, bl = 0, dh = 0;
  let tex = 0, cH = 0, cL = 0, cD = 0, cS = 0;

  if (scene === "night") {
    if (isNeonCityNight) {
      // Cinematic low-noise neon city night: glowing highlights, crisp wet reflections, rich punch
      exp = roundStep(clamp((0.26 - p50) * 1.6, 0.15, 0.20));
      con = rc(14 + Math.max(0, 0.56 - sp) * 20, 14, 18);
      hi = -18;
      sh = rc(22 + Math.max(0, 0.10 - p25) * 80, 22, 26);
      wh = p99 < 0.94 ? rc((0.94 - p99) * 140, 14, 18) : 6;
      bl = 0;
      dh = 0;
      tex = 10;
      cL = 12;
      cD = -5;
    } else {
      const dt = ss(0.10, 0.20, p50);
      const isStarryLowKey = p95 < 0.35 || ns > 0.025;
      exp = roundStep(clamp((lerp(0.16, 0.24, dt) - p50) * 1.4, -0.20, lerp(0.20, 0.25, dt)));
      con = rc(6 + Math.max(0, 0.52 - sp) * 18, 4, ns > 0.025 ? 6 : 14);
      hi = p95 > 0.45 ? rc(-((p95 - 0.38) * 75), -40, -15) : 0;
      sh = rc(lerp(14, 20, dt), 0, 20);
      wh = p99 < 0.92 ? rc((0.92 - p99) * 35, 0, 8) : 0;
      bl = p01 > 0.08 ? solveBlacks(p01, 6, 80) : 0;
      dh = 0;
      tex = !isStarryLowKey && ns < 0.018 ? 6 : 0;
      cL = ns > 0.025 ? 4 : 8;
      cD = isStarryLowKey ? 0 : -4;
    }
  } else if (scene === "backlit") {
    const isPortraitBacklit = effectiveSkinConf > 0.3;
    exp = isPortraitBacklit
      ? p50 < 0.32
        ? roundStep(clamp((0.46 - p50) * 1.25, 0.28, 0.45))
        : roundStep(clamp((0.56 - spf.centerP50) * 1.85, 0.28, 0.35))
      : p50 < 0.32
        ? roundStep(clamp((0.40 - p50) * 1.15, 0.15, 0.45))
        : roundStep(clamp((0.52 - spf.centerP50) * 1.8, 0.15, 0.30));
    con = rc(10 + Math.max(0, 0.85 - sp) * 20, 10, 16);
    hi = isPortraitBacklit
      ? rc(-(36 + Math.max(0, p95 - 0.84) * 55), -45, -38)
      : rc(-(35 + Math.max(0, p95 - 0.82) * 130), -56, -35);
    const shRaw = isPortraitBacklit
      ? rc(38 + Math.max(0, 0.40 - p25) * 90, 38, 45)
      : rc(28 + Math.max(0, 0.38 - p25) * 95, 28, 44);
    sh = rc(lerp(shRaw, Math.min(shRaw, 18), silConf), 0, 45);
    wh = isPortraitBacklit ? 8 : sf.srcClipHigh > 0.08 ? 4 : rc((0.95 - p99) * 80, 0, 10);
    bl = solveBlacks(p01, isPortraitBacklit ? 8 : 10, 105);
    dh = 0;
    tex = ns < 0.025 ? (isPortraitBacklit ? 6 : 10) : 0;
    cL = isPortraitBacklit ? 12 : 10;
    cD = isPortraitBacklit ? -5 : -6;
  } else if (scene === "flat") {
    const isHazy = p01 >= 0.16 && sp < 0.58;
    if (isHeavyHaze) {
      // Heavy atmospheric haze (misty skyline/bridge/water): real atmospheric clearing, zero crush
      exp = roundStep(clamp((0.54 - p50) * 1.55, -0.45, -0.35));
      con = rc(30 + Math.max(0, 0.52 - sp) * 40, 30, 34);
      hi = rc(-Math.max(0, p95 - 0.84) * 140, -24, 0);
      sh = 0;
      wh = p99 < 0.96 ? rc((0.96 - p99) * 140, 6, 14) : 0;
      bl = solveBlacks(p01, 34, 120);
      dh = ns < 0.028 ? rc(32 + Math.max(0, 0.52 - sp) * 80, 32, 40) : 0;
      tex = ns < 0.025 ? 20 : 0;
      cL = 8;
      cD = -18;
    } else if (isOvercastFlat) {
      // Overcast landscape (alpine lake/mountains): lift midtones & foliage cleanly so it comes alive
      exp = roundStep(clamp((0.54 - p50) * 1.65, 0.18, 0.25));
      con = rc(20 + Math.max(0, 0.78 - sp) * 24, 20, 26);
      hi = rc(-Math.max(0, p95 - 0.82) * 140, -24, 0);
      sh = rc(18 + Math.max(0, 0.32 - p25) * 110, 22, 28);
      wh = p99 < 0.97 ? rc((0.97 - p99) * 210, 12, 16) : 6;
      bl = solveBlacks(p01, 10, 120);
      dh = ns < 0.028 ? rc(12 + Math.max(0, 0.78 - sp) * 25, 12, 16) : 0;
      tex = ns < 0.025 ? 16 : 0;
      cL = 12;
      cD = -8;
    } else {
      exp =
        isHazy && p50 > 0.62
          ? roundStep(clamp((0.56 - p50) * 1.1, -0.35, -0.10))
          : roundStep(clamp((0.46 - p50) * 1.7, -0.45, 0.85));
      con = isHazy
        ? rc(22 + Math.max(0, 0.55 - sp) * 30, 22, 30)
        : rc(18 + Math.max(0, 0.72 - sp) * 24, 18, 28);
      hi = rc(-Math.max(0, p95 - 0.82) * 140, -28, 0);
      sh = p05 < 0.16 ? rc((0.16 - p05) * 140, 0, 24) : 0;
      wh = p99 < 0.96 ? rc((0.96 - p99) * 140, 4, 24) : 0;
      bl = isHazy ? solveBlacks(p01, 20, 120) : solveBlacks(p01, 16, 150);
      dh =
        ns < 0.028
          ? isHazy
            ? rc(18 + Math.max(0, 0.55 - sp) * 35, 18, 26)
            : rc(10 + Math.max(0, 0.60 - sp) * 20, 10, 16)
          : 0;
      tex = ns < 0.025 ? (isHazy ? 16 : 14) : 0;
      cL = isHazy ? 8 : 10;
      cD = isHazy ? -14 : -10;
    }
  } else if (scene === "well-exposed") {
    exp = roundStep(clamp((0.46 - p50) * 0.60, -0.15, 0.15));
    con = rc(4 + Math.max(0, 0.78 - sp) * 16, 4, 8);
    hi = p95 > 0.78 ? rc(-((p95 - 0.78) * 180 + 10), -24, -14) : 0;
    sh = p25 < 0.28 ? rc(16 + (0.28 - p25) * 150, 18, 24) : rc(Math.max(0, 0.14 - p05) * 140, 0, 16);
    wh = p99 < 0.96 ? rc((0.96 - p99) * 160, 8, 12) : 4;
    bl = solveBlacks(p01, 6, 100);
    dh = 0;
    tex = ns < 0.025 ? 12 : 0;
    cL = 10;
    cD = -8;
  } else if (scene === "sunset") {
    exp = roundStep(clamp((0.40 - p50) * 1.35, -0.35, 0.45));
    con = rc(12 + Math.max(0, 0.78 - sp) * 22, 12, 18);
    hi = rc(-Math.max(0, p95 - 0.65) * 180 - 14, -48, -22);
    sh = p05 < 0.18 ? rc(18 + (0.18 - p05) * 165, 16, 46) : 0;
    wh = p99 < 0.95 ? rc((0.95 - p99) * 85, 6, 14) : 0;
    bl = p05 < 0.06 ? 0 : solveBlacks(p01, 8, 100);
    dh = ns < 0.028 && m.meanSat < 0.40 ? rc(5 + Math.max(0, 0.78 - sp) * 20, 5, 8) : 0;
    tex = ns < 0.025 ? 14 : 0;
    cL = 10;
    cD = p05 < 0.06 ? -4 : -7;
  } else if (isSevereUnderexposedForest) {
    // Severely underexposed redwood/forest trail: bold sunlit emerald recovery + crisp ferns
    exp = roundStep(clamp((0.58 - p50) * 2.5, 1.10, 1.25));
    con = 16;
    hi = p95 > 0.72 ? rc(-((p95 - 0.72) * 160), -35, 0) : 0;
    sh = rc(42 + Math.max(0, 0.12 - p25) * 100, 44, 48);
    wh = p99 < 0.90 ? rc((0.90 - p99) * 45, 18, 22) : 0;
    bl = 0;
    dh = ns < 0.028 ? 6 : 0;
    tex = ns < 0.025 ? 12 : 0;
    cL = 12;
    cD = -6;
  } else if (underexposedForest) {
    // Underexposed daylight forest: bold exposure recovery + open shadows + crisp ferns
    exp = roundStep(clamp((0.44 - p50) * 2.5, 0.65, 1.05));
    con = 14;
    hi = p95 > 0.72 ? rc(-((p95 - 0.72) * 160), -35, 0) : 0;
    sh = rc(32 + Math.max(0, 0.12 - p25) * 140, 28, 42);
    wh = p99 < 0.90 ? rc((0.90 - p99) * 30, 6, 14) : 0;
    bl = 0;
    dh = 0;
    tex = ns < 0.025 ? 12 : 0;
    cL = 10;
    cD = -6;
  } else if (dimWarmIndoor) {
    // Dim warm indoor cafe with bright window: clean lift + window highlight protection + rich depth
    exp = roundStep(clamp((0.36 - p50) * 2.1, 0.35, 0.60));
    con = 12;
    hi = rc(-Math.max(0, p95 - 0.48) * 120 - 14, -40, -18);
    sh = rc(28 + Math.max(0, 0.15 - p25) * 100, 26, 38);
    wh = p99 < 0.94 ? rc((0.94 - p99) * 70, 4, 10) : 0;
    bl = 0;
    dh = 0;
    tex = ns < 0.025 ? 10 : 0;
    cL = 10;
    cD = -6;
  } else {
    exp = roundStep(clamp((0.46 - p50) * 1.85, -1.20, 1.20));
    con = rc(8 + Math.max(0, 0.76 - sp) * 38, 6, 26);
    hi = p95 > 0.76 ? rc(-((p95 - 0.76) * 200), -58, 0) : rc(Math.max(0, 0.62 - p95) * 50, 0, 14);
    sh = p05 < 0.16 ? rc((0.16 - p05) * 210, 0, 44) : 0;
    wh = p99 < 0.95 ? rc((0.95 - p99) * 100, 4, 24) : 0;
    bl = solveBlacks(p01, 20, 140);
    dh = ns < 0.028 && sp < 0.62 ? 6 : 0;
    tex = ns < 0.025 ? 10 : 0;
    cL = 10;
    cD = -8;
  }

  // v2 Vibrance already protects skin hues by 72% — stop triple-damping!
  let vib: number;
  let sat: number;
  if (mono) {
    vib = 0;
    sat = 0;
  } else if (isHeavyHaze) {
    vib = 34;
    sat = 8;
  } else if (isOvercastFlat) {
    vib = m.meanSat >= 0.44 ? 0 : rc(26 + Math.max(0, 0.20 - m.meanSat) * 40, 26, 30);
    sat = m.meanSat >= 0.24 ? 0 : 4;
  } else if (isSevereUnderexposedForest) {
    vib = 24;
    sat = 4;
  } else if (isNeonCityNight) {
    vib = m.meanSat >= 0.44 ? 0 : rc(22 + Math.max(0, 0.32 - m.meanSat) * 40, 22, 26);
    sat = m.meanSat >= 0.36 ? 0 : 3;
  } else if (scene === "sunset") {
    vib = m.meanSat >= 0.44 ? 0 : rc(20 + Math.max(0, 0.30 - m.meanSat) * 40, 20, 24);
    sat = m.meanSat >= 0.30 ? 0 : 4;
  } else if (scene === "backlit" && effectiveSkinConf > 0.3) {
    vib = m.meanSat >= 0.44 ? 0 : 20;
    sat = 0;
  } else if (scene === "well-exposed") {
    vib = m.meanSat >= 0.44 ? 0 : rc(20 + Math.max(0, 0.30 - m.meanSat) * 40, 20, 24);
    sat = 0;
  } else {
    vib = m.meanSat >= 0.44 ? 0 : rc(14 + Math.max(0, 0.36 - m.meanSat) * 48, 14, 26);
    sat = m.meanSat >= 0.24 || effectiveSkinConf > 0.3 ? 0 : rc((0.24 - m.meanSat) * 30, 0, 4);
  }

  let clarity =
    scene === "night" || ns > 0.030
      ? ((dh = 0), 0)
      : isHeavyHaze
        ? 18
        : isOvercastFlat
          ? 12
          : isSevereUnderexposedForest
            ? 6
            : scene === "well-exposed"
              ? 3
              : rc((1.0 - ns * 28.0) * (scene === "flat" ? 12.0 : 8.0), 0, 14);
  if (mono) clarity = Math.min(clarity, 4);

  if (highKeyConf > 0.35) {
    exp = roundStep(clamp((lerp(0.48, 0.76, highKeyConf) - p50) * 1.1, -0.20, 0.35));
    con = clamp(con, 2, 12);
    hi = Math.max(hi, -18);
    bl = clamp(Math.max(bl, -10), -10, 0);
    wh = Math.min(wh, 4);
    dh = 0;
    cL = 0;
    temp = Math.min(temp, 8);
  }

  return {
    temp: temp || 0, tint: tint || 0, exp, con, hi, sh, wh, bl,
    vib, sat, tex, clarity, dh, cH, cL, cD, cS,
  };
}

function applyStyleShaping(
  p: ToneParams,
  m: SceneMetrics,
  sf: SampleFeatures,
  spf: SpatialSceneFeatures,
  scene: SceneClass,
  highKeyConf: number,
  style: AutoStyle
): void {
  const mono = scene === "monochrome", ns = m.estimatedNoise;
  const underexposedForest = isUnderexposedForestScene(m, spf);
  const effectiveSkinConf =
    scene === "sunset" || scene === "night" || underexposedForest
      ? 0
      : ss(0.10, 0.16, sf.skinFrac);
  const isHeavyHaze = scene === "flat" && m.p05 >= 0.25 && m.p95 - m.p05 <= 0.55 && m.meanSat < 0.14;

  if (style === "natural") {
    p.exp = roundStep(p.exp * 0.65); p.temp = rc(p.temp * 0.65, -45, 45); p.tint = rc(p.tint * 0.65, -35, 35);
    p.con = rc(p.con * 0.70, 2, 24); p.hi = rc(p.hi * 0.70, -75, 25); p.sh = rc(p.sh * 0.80, -20, 48);
    p.wh = rc(p.wh * 0.70, 0, 24); p.bl = rc(p.bl * 0.65, -18, 0);
    p.vib = rc(p.vib * 0.65, 0, 22); p.sat = 0;
    p.tex = rc(p.tex * 0.5, 0, 10); p.clarity = 0; p.dh = 0;
    p.cL = rc(p.cL * 0.5, 0, 6); p.cD = rc(p.cD * 0.5, -6, 0);
  } else if (style === "vivid") {
    p.con = rc(p.con + 10, 8, isHeavyHaze ? 44 : 38);
    const hr = Math.max(0.0, 0.78 - sf.p90Sat);
    p.vib = mono || m.meanSat >= 0.44
      ? 0
      : rc(p.vib + Math.max(8, Math.min(14, hr * 24)), 0, isHeavyHaze ? 44 : 38);
    p.sat = mono || m.meanSat >= 0.44
      ? 0
      : effectiveSkinConf > 0.3
        ? 3
        : rc(p.sat + 7, 5, isHeavyHaze ? 16 : 12);
    p.cL = highKeyConf > 0.35 ? 0 : Math.min(16, p.cL + 4);
    p.cD = scene === "night" || ns > 0.030 ? p.cD : Math.max(isHeavyHaze ? -22 : -16, p.cD - 4);
    if (ns <= 0.025) p.tex = rc(p.tex + 4, 0, effectiveSkinConf > 0.3 ? 8 : 24);
    if (scene !== "night" && ns <= 0.030) p.clarity = rc(p.clarity + 6, 0, mono ? 4 : isHeavyHaze ? 26 : 22);
    if (scene !== "night" && ns < 0.028 && highKeyConf <= 0.35) p.dh = rc(p.dh + 7, 0, isHeavyHaze ? 48 : 34);
  } else if (style === "filmic") {
    p.hi = rc(p.hi - 10, -75, 0);
    // Keep blacks <= 0 (zero linear milky fog), subtle toe via curveShadows only
    p.bl = clamp(Math.max(p.bl, -6), -6, 0);
    if (!mono) p.temp = rc(p.temp + 4, -40, highKeyConf > 0.35 ? 8 : 45);
    p.con = rc(p.con + 2, 4, 24);
    p.vib = mono ? 0 : rc(p.vib * 0.80, 0, 18);
    p.sat = mono ? 0 : -3;
    p.clarity = rc(p.clarity * 0.45, 0, 4);
    p.dh = 0;
    p.cH = -12;
    p.cL = highKeyConf > 0.35 ? 0 : 8;
    p.cD = scene === "night" || ns > 0.030 ? 0 : -10;
    p.cS = 10;
  } else if (style === "portrait") {
    if (!mono) { p.temp = clamp(p.temp, -18, 14) || 0; p.tint = clamp(p.tint, -10, 12) || 0; }
    p.clarity = Math.min(p.clarity, 2);
    p.tex = Math.min(p.tex, 5);
    p.dh = 0;
    p.con = rc(p.con * 0.80, 2, 16);
    p.sh = rc(p.sh + 6, 0, 45);
    p.hi = rc(p.hi - 6, -65, 0);
    p.vib = mono ? 0 : rc(p.vib * 0.78, 0, 18);
    p.sat = 0;
  }
}

function applyOpticalGuards(
  p: ToneParams,
  m: SceneMetrics,
  sf: SampleFeatures,
  spf: SpatialSceneFeatures,
  scene: SceneClass,
  highKeyConf: number,
  style: AutoStyle
): void {
  const isHeavyHaze = scene === "flat" && m.p05 >= 0.25 && m.p95 - m.p05 <= 0.55 && m.meanSat < 0.14;
  const underexposedForest = isUnderexposedForestScene(m, spf);
  const skyGuard = isHeavyHaze ? 0 : ss(0.08, 0.30, sf.skyRatio);
  if (skyGuard > 0) {
    p.dh = Math.min(p.dh, roundAway(lerp(16, 8, skyGuard)));
    if (p.vib > 0) p.vib = Math.min(p.vib, roundAway(lerp(32, style === "vivid" ? 26 : 22, skyGuard)));
    if (p.sat > 0) p.sat = Math.min(p.sat, roundAway(lerp(10, style === "vivid" ? 6 : 2, skyGuard)));
    if (p.wh > 6) p.wh = Math.min(p.wh, roundAway(lerp(24, 8, skyGuard)));
    if (p.cL > 6) p.cL = Math.min(p.cL, roundAway(lerp(12, 8, skyGuard)));
  }
  const folGuard = ss(0.18, 0.42, sf.foliageRatio);
  if (folGuard > 0 && m.meanSat > 0.32 && !underexposedForest && p.vib > 0) {
    p.vib = roundAway(p.vib * lerp(1.0, 0.86, folGuard));
  }
  // Do NOT engage portrait skin damping on sunset clouds, night neon walls, or dark forest bark
  const effectiveSkinConf =
    scene === "sunset" || scene === "night" || underexposedForest
      ? 0
      : ss(0.10, 0.16, sf.skinFrac);
  if (effectiveSkinConf > 0) {
    p.clarity = Math.min(p.clarity, roundAway(lerp(18, 3, effectiveSkinConf)));
    p.tex = Math.min(p.tex, roundAway(lerp(18, 6, effectiveSkinConf)));
    p.dh = roundAway(p.dh * (1.0 - effectiveSkinConf));
    const maxSkinVib = style === "vivid" ? 26 : 20;
    if (p.vib > 0) p.vib = Math.min(p.vib, roundAway(lerp(34, maxSkinVib, effectiveSkinConf)));
    if (p.sat > 0) p.sat = Math.min(p.sat, roundAway(lerp(10, style === "vivid" ? 3 : 0, effectiveSkinConf)));
  }
  if (highKeyConf > 0.35) {
    p.exp = Math.max(p.exp, -0.20);
    p.hi = Math.max(p.hi, -18);
    p.bl = clamp(Math.max(p.bl, -10), -10, 0);
    p.dh = 0;
    p.cL = 0;
    p.temp = Math.min(p.temp, 8);
  }
  // Never output milky positive linear blacks
  if (p.bl > 0) p.bl = 0;
  if (p.sh > 0) p.sh = roundAway(p.sh * (1.0 - clamp((m.estimatedNoise - 0.015) * 14.0, 0, 0.72)));
  if (m.estimatedNoise > 0.030) {
    p.clarity = 0;
    p.dh = 0;
    p.tex = 0;
  }
  const highNoiseAmt = ss(0.032, 0.058, m.estimatedNoise);
  if (highNoiseAmt > 0) {
    const maxSh = roundAway(lerp(22, 6, highNoiseAmt));
    if (p.sh > maxSh) p.sh = maxSh;
    const maxExp = roundStep(lerp(0.55, 0.20, highNoiseAmt), 0.05);
    if (p.exp > maxExp) p.exp = maxExp;
    const maxCon = roundAway(lerp(14, 4, highNoiseAmt));
    if (p.con > maxCon) p.con = maxCon;
    const minBl = roundAway(lerp(-8, 0, highNoiseAmt));
    if (p.bl < minBl) p.bl = minBl;
    p.cD = 0;
  }
}

export function computeDeepAutoEnhance(
  rgba: Uint8ClampedArray, width: number, height: number,
  currentEdits?: EditSettings, style: AutoStyle = "balanced", strength = 1.0,
  options?: DeepAutoEnhanceOptions
): AutoEnhanceResult {
  // Defensive support if a JS caller passes an options object `{ style, strength, exifIso }` as 5th arg
  let resolvedStyle: AutoStyle = style;
  let resolvedStrength = strength;
  let resolvedOptions = options;
  if (typeof style === "object" && style !== null) {
    const obj = style as unknown as DeepAutoEnhanceOptions & { style?: AutoStyle; strength?: number };
    resolvedStyle =
      obj.style && (AUTO_STYLES as readonly string[]).includes(obj.style)
        ? obj.style
        : "balanced";
    if (typeof obj.strength === "number") resolvedStrength = obj.strength;
    resolvedOptions = obj;
  }

  const baseEdits = clampEditSettings(currentEdits);
  const analysis = runInternalAnalysis(rgba, width, height);
  const m = analysis.metrics, sf = analyzeSamples(analysis), spf = analysis.spatial;
  const isoNoiseFloor = computeIsoNoiseFloor(resolvedOptions?.exifIso);
  if (isoNoiseFloor > m.estimatedNoise) {
    m.estimatedNoise = isoNoiseFloor;
  }
  const sp = m.p95 - m.p05;
  // Distinguish hazy/foggy lifted frames (p01 >= 0.20, p05 >= 0.32, compressed spread) from true alpine snow
  const hazyLiftConf =
    ss(0.18, 0.28, m.p01) * ss(0.30, 0.40, m.p05) * (1.0 - ss(0.50, 0.62, sp));
  const highKeyConf =
    ss(0.28, 0.55, sf.brightNeutralRatio) *
    ss(0.60, 0.74, m.p50) *
    (1.0 - ss(0.14, 0.28, sf.srcClipHigh)) *
    (1.0 - hazyLiftConf);
  const scene = classifyScene(m, sf, spf, highKeyConf);
  const s = Number.isFinite(resolvedStrength) ? clamp(resolvedStrength, 0, 1.5) : 0;
  if (s <= 0 || analysis.sampleCount === 0) {
    return { edits: baseEdits, scene, sceneLabel: SCENE_LABELS[scene], style: resolvedStyle, metrics: m };
  }

  const p = solveSceneParams(m, sf, spf, scene, highKeyConf, resolvedStyle);
  applyStyleShaping(p, m, sf, spf, scene, highKeyConf, resolvedStyle);
  applyOpticalGuards(p, m, sf, spf, scene, highKeyConf, resolvedStyle);

  const sc = (v: number): number => clamp(roundAway(v * s), -100, 100);
  p.temp = sc(p.temp); p.tint = sc(p.tint); p.exp = clamp(roundStep(p.exp * s, 0.05), -5, 5);
  p.con = sc(p.con); p.hi = sc(p.hi); p.sh = sc(p.sh); p.wh = sc(p.wh);
  p.bl = Math.min(0, sc(p.bl)); p.vib = sc(p.vib); p.sat = sc(p.sat);
  p.tex = sc(p.tex); p.clarity = sc(p.clarity); p.dh = sc(p.dh);
  p.cH = sc(p.cH); p.cL = sc(p.cL); p.cD = sc(p.cD); p.cS = sc(p.cS);

  const isV2 = baseEdits.processVersion !== 1, clipBudget = Math.min(0.99, sf.srcClipHigh + 0.012);
  for (let i = 0; i < 40; i++) {
    const [clipAny, clipLuma] = evaluateProjectedClip(analysis, p, isV2);
    if (clipAny <= clipBudget) break;
    if (scene === "sunset" && p.hi > -52) {
      // Protect glowing golden sunset discs via highlight recovery BEFORE cannibalizing golden color
      p.hi = Math.max(-52, p.hi - 6);
    } else if (scene === "sunset" && p.wh > 4) {
      p.wh = Math.max(4, p.wh - 4);
    } else if (clipAny > clipLuma + 0.003 && (p.dh > 0 || p.sat > 0 || p.vib > 0)) {
      if (p.dh > 0) p.dh = Math.max(0, p.dh - 3);
      else if (p.sat > 0) p.sat = Math.max(0, p.sat - 2);
      else p.vib = Math.max(0, p.vib - 5);
    } else if (p.wh > 0) p.wh = Math.max(0, p.wh - 4);
    else if (p.hi > -80) p.hi = Math.max(-80, p.hi - 6);
    else if (p.wh > -25) p.wh = Math.max(-25, p.wh - 5);
    else if (p.exp > -2.0) p.exp = roundStep(p.exp - 0.05);
    else break;
  }

  return {
    edits: clampEditSettings({
      ...baseEdits,
      temperature: p.temp, tint: p.tint, exposure: p.exp, contrast: p.con,
      highlights: p.hi, shadows: p.sh, whites: p.wh, blacks: p.bl,
      vibrance: p.vib, saturation: p.sat, texture: p.tex, clarity: p.clarity, dehaze: p.dh,
      curveHighlights: p.cH, curveLights: p.cL, curveDarks: p.cD, curveShadows: p.cS,
    }),
    scene, sceneLabel: SCENE_LABELS[scene], style: resolvedStyle, metrics: m,
  };
}
