import { EditSettings, clampEditSettings } from "../types/darkknight";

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
  wh: number; bl: number; vib: number; clarity: number; dh: number;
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

function isInclusiveSkin(r: number, g: number, b: number): boolean {
  const y = 0.299 * r + 0.587 * g + 0.114 * b;
  if (y < 0.08 || y > 0.92) return false;
  const r255 = r * 255.0, g255 = g * 255.0, b255 = b * 255.0;
  const cb = 128.0 - 0.168736 * r255 - 0.331264 * g255 + 0.5 * b255;
  const cr = 128.0 + 0.5 * r255 - 0.418688 * g255 - 0.081312 * b255;
  return cb >= 77.0 && cb <= 127.0 && cr >= 133.0 && cr <= 173.0;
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

function runInternalAnalysis(rgba: Uint8ClampedArray, width: number, height: number): InternalAnalysis {
  const safeW = Math.max(0, width | 0), safeH = Math.max(0, height | 0);
  if (safeW === 0 || safeH === 0 || rgba.length < safeW * safeH * 4) {
    return {
      metrics: {
        p01: 0, p05: 0, p25: 0.25, p50: 0.5, p75: 0.75, p95: 0.95, p99: 1,
        meanLum: 0.5, meanSat: 0, p90Sat: 0, clipHighRatio: 0, clipLowRatio: 0,
        warmFraction: 0, skinFraction: 0, estimatedNoise: 0, sogR: 0.5, sogG: 0.5, sogB: 0.5,
      },
      sampleR: new Float32Array(0), sampleG: new Float32Array(0), sampleB: new Float32Array(0), sampleCount: 0,
    };
  }
  const stepX = safeW > 160 ? Math.ceil(safeW / 160) : 1, stepY = safeH > 120 ? Math.ceil(safeH / 120) : 1;
  const aw = Math.max(1, Math.ceil(safeW / stepX)), ah = Math.max(1, Math.ceil(safeH / stepY)), total = aw * ah;
  const lumaGrid = new Float32Array(total), lumaBins = new Uint32Array(256), satBins = new Uint32Array(256);
  const clipStride = total > 4800 ? 4 : 1, maxSamples = Math.ceil(total / clipStride);
  const sampleR = new Float32Array(maxSamples), sampleG = new Float32Array(maxSamples), sampleB = new Float32Array(maxSamples);

  let sampleCount = 0, gridIdx = 0, sumLum = 0, sumSat = 0, clipHigh = 0, clipLow = 0, warmCount = 0, skinCount = 0;
  let sumR6 = 0, sumG6 = 0, sumB6 = 0, sogCount = 0, allR6 = 0, allG6 = 0, allB6 = 0;

  for (let ay = 0; ay < ah; ay++) {
    const rowBase = Math.min(safeH - 1, ay * stepY) * safeW;
    for (let ax = 0; ax < aw; ax++) {
      const o = (rowBase + Math.min(safeW - 1, ax * stepX)) << 2;
      const r = rgba[o] * INV_255, g = rgba[o + 1] * INV_255, b = rgba[o + 2] * INV_255;
      const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      lumaGrid[gridIdx] = lum;
      if (gridIdx % clipStride === 0) { sampleR[sampleCount] = r; sampleG[sampleCount] = g; sampleB[sampleCount++] = b; }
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
        const hue = maxC === r ? ((g - b) / d + (g < b ? 6.0 : 0.0)) * 60.0
          : maxC === g ? ((b - r) / d + 2.0) * 60.0 : ((r - g) / d + 4.0) * 60.0;
        if (hue >= 10.0 && hue <= 55.0 && sat > 0.25) warmCount++;
      }
      if (isInclusiveSkin(r, g, b)) skinCount++;
      sumSat += sat;
      satBins[sat >= 1 ? 255 : (sat * 255 + 0.5) | 0]++;
      const r2 = r * r, g2 = g * g, b2 = b * b;
      const r6 = r2 * r2 * r2, g6 = g2 * g2 * g2, b6 = b2 * b2 * b2;
      allR6 += r6; allG6 += g6; allB6 += b6;
      if (lum > 0.04 && lum < 0.94) { sumR6 += r6; sumG6 += g6; sumB6 += b6; sogCount++; }
    }
  }

  let flatLap = 0, flatN = 0, wideLap = 0, wideN = 0, allLap = 0, allN = 0;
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
  let estimatedNoise = 0;
  if (flatN >= Math.max(8, allN * 0.04)) estimatedNoise = IMMERKAER_SCALE * (flatLap / flatN);
  else if (flatN + wideN > 0) estimatedNoise = IMMERKAER_SCALE * ((flatLap + wideLap) / (flatN + wideN));
  else if (allN > 0) estimatedNoise = IMMERKAER_SCALE * (allLap / allN);

  const denom = sogCount > 0 ? sogCount : total;
  return {
    metrics: {
      p01: findBinPercentile(lumaBins, total, 0.01), p05: findBinPercentile(lumaBins, total, 0.05),
      p25: findBinPercentile(lumaBins, total, 0.25), p50: findBinPercentile(lumaBins, total, 0.50),
      p75: findBinPercentile(lumaBins, total, 0.75), p95: findBinPercentile(lumaBins, total, 0.95),
      p99: findBinPercentile(lumaBins, total, 0.99),
      meanLum: sumLum / total, meanSat: sumSat / total, p90Sat: findBinPercentile(satBins, total, 0.90),
      clipHighRatio: clipHigh / total, clipLowRatio: clipLow / total,
      warmFraction: warmCount / total, skinFraction: skinCount / total, estimatedNoise,
      sogR: Math.pow((sogCount > 0 ? sumR6 : allR6) / denom, 1 / 6),
      sogG: Math.pow((sogCount > 0 ? sumG6 : allG6) / denom, 1 / 6),
      sogB: Math.pow((sogCount > 0 ? sumB6 : allB6) / denom, 1 / 6),
    },
    sampleR, sampleG, sampleB, sampleCount,
  };
}

export function analyzeSceneMetrics(rgba: Uint8ClampedArray, width: number, height: number): SceneMetrics {
  return runInternalAnalysis(rgba, width, height).metrics;
}

function analyzeSamples(a: InternalAnalysis): SampleFeatures {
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
    const isSky = mx > 0.38 && b > r * 1.18 && b > g * 1.04;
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
    skinFrac: skinC * invN, darkMass: darkM * invN, brightMass: brightM * invN, midMass: midM * invN,
    p90Sat: findBinPercentile(satBins, n, 0.90), p98: findBinPercentile(lumBins, n, 0.98),
    neuFrac, neuR, neuG, neuB, illumLinR, illumLinG, illumLinB,
    illumR: Math.pow(Math.max(illumLinR, 1e-6), INV_2_2),
    illumG: Math.pow(Math.max(illumLinG, 1e-6), INV_2_2),
    illumB: Math.pow(Math.max(illumLinB, 1e-6), INV_2_2),
  };
}

function classifyScene(m: SceneMetrics, sf: SampleFeatures, highKeyConf: number): SceneClass {
  if (sf.p90Sat < 0.06 || (sf.p90Sat < 0.09 && m.meanSat < 0.035)) return "monochrome";
  const daylightCanopy = sf.daylightSkyRatio >= 0.05 || (sf.sunlitFoliageRatio >= 0.08 && m.p95 >= 0.80);
  const darkFrame = m.p50 < 0.22 && (m.p95 < 0.72 || m.p75 < 0.36);
  if (darkFrame && !daylightCanopy) return "night";
  if (darkFrame && daylightCanopy && (m.p95 >= 0.80 || sf.srcClipHigh > 0.02)) return "backlit";
  if (m.warmFraction > 0.22 && m.warmFraction > sf.skinFrac + 0.12 && sf.illumR > sf.illumB * 1.15 && m.p50 >= 0.18) {
    return "sunset";
  }
  const sp = m.p95 - m.p05;
  if (sp > 0.76 && m.p25 < 0.24 && (m.p95 > 0.86 || sf.srcClipHigh > 0.025)) return "backlit";
  if (sp < 0.48 && highKeyConf <= 0.35) return "flat";
  if (m.p50 >= 0.36 && m.p50 <= 0.60 && m.p05 >= 0.04 && m.p05 <= 0.18 && m.p95 >= 0.76 && m.p95 <= 0.94 && sf.srcClipHigh < 0.02) {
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
  const hiS = p.hi * 0.0085, shS = p.sh * 0.0115, whS = p.wh * 0.0055, blS = p.bl * 0.0022;
  const H = clamp(
    Math.max(1.0, rWb, gWb, bWb) * (p.exp > 0 ? expG : 1.0) * (p.wh > 0 ? Math.pow(2.0, whS) : 1.0) * (1.0 + (p.con > 0 ? p.con * 0.005 : 0.0)),
    1.0, 2.0
  );
  const shoulderA = 1.0 - 0.22 / Math.max(H - 0.78, 0.22);
  const vibB = p.vib * 0.01, dh = p.dh * 0.01, dh14 = dh * 0.14, dhG = 1.0 + dh * 0.28, dhL = dh * 0.04, dhS = 1.0 + dh * 0.22;
  const { sampleR, sampleG, sampleB } = a;
  let clipAny = 0, clipLuma = 0;

  for (let i = 0; i < n; i++) {
    let r = sampleR[i], g = sampleG[i], b = sampleB[i];
    if (!isV2) {
      r = clamp(r * rWb * expG, 0, 1); g = clamp(g * gWb * expG, 0, 1); b = clamp(b * bWb * expG, 0, 1);
      if (p.con !== 0) { r = clamp((r - 0.5) * slope + 0.5, 0, 1); g = clamp((g - 0.5) * slope + 0.5, 0, 1); b = clamp((b - 0.5) * slope + 0.5, 0, 1); }
      const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b, oml = 1.0 - lum;
      const bb = lum < 0.5 ? 1.0 - lum * 2.0 : 0, wb = lum > 0.5 ? (lum - 0.5) * 2.0 : 0;
      const d = shA * oml * oml + hiA * lum * lum + blA * bb * bb + whA * wb * wb;
      r = clamp(r + d, 0, 1); g = clamp(g + d, 0, 1); b = clamp(b + d, 0, 1);
    } else {
      r = Math.max(0, r * rWb * expG); g = Math.max(0, g * gWb * expG); b = Math.max(0, b * bWb * expG);
      if (p.hi !== 0 || p.sh !== 0) {
        const L = Math.max(1e-5, 0.2126 * r + 0.7152 * g + 0.0722 * b);
        const gHS = Math.pow(2.0, hiS * ss(0.38, 1.15, L) + shS * (1.0 - ss(0.0, 0.52, L)) * ss(0.0, 0.015, L));
        r *= gHS; g *= gHS; b *= gHS;
      }
      if (p.wh !== 0 || p.bl !== 0) {
        const L2 = Math.max(1e-5, 0.2126 * r + 0.7152 * g + 0.0722 * b);
        const wG = p.wh !== 0 ? Math.pow(2.0, whS * ss(0.50, 1.20, L2)) : 1.0;
        const bB = clamp(1.0 - L2 * 2.0, 0, 1), bO = blS * bB * bB;
        r = Math.max(0, r * wG + bO); g = Math.max(0, g * wG + bO); b = Math.max(0, b * wG + bO);
      }
      if (p.con !== 0) { r = Math.max(0, (r - 0.5) * slope + 0.5); g = Math.max(0, (g - 0.5) * slope + 0.5); b = Math.max(0, (b - 0.5) * slope + 0.5); }
      if (H > 1.0001) {
        const peak = r > g ? (r > b ? r : b) : g > b ? g : b;
        if (peak > 0.82) {
          const L3 = 0.2126 * r + 0.7152 * g + 0.0722 * b, ds = Math.min(0.85, (peak - 0.82) / 1.8), d2 = ds * ds;
          r += (L3 - r) * d2; g += (L3 - g) * d2; b += (L3 - b) * d2;
        }
      }
      if (shoulderA > 0) {
        if (r > 0.78) { const u = r - 0.78; r = 0.78 + (0.22 * u) / (0.22 + shoulderA * u); }
        if (g > 0.78) { const u = g - 0.78; g = 0.78 + (0.22 * u) / (0.22 + shoulderA * u); }
        if (b > 0.78) { const u = b - 0.78; b = 0.78 + (0.22 * u) / (0.22 + shoulderA * u); }
      }
      r = clamp(r, 0, 1); g = clamp(g, 0, 1); b = clamp(b, 0, 1);
    }
    if (p.vib !== 0) {
      const mx = r > g ? (r > b ? r : b) : g > b ? g : b, mn = r < g ? (r < b ? r : b) : g < b ? g : b;
      const vs = 1.0 + vibB * (1.0 - (mx - mn)), l2 = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      r = clamp(l2 + (r - l2) * vs, 0, 1); g = clamp(l2 + (g - l2) * vs, 0, 1); b = clamp(l2 + (b - l2) * vs, 0, 1);
    }
    if (p.dh !== 0) {
      const sub = dh14 * (1.0 - (r < g ? (r < b ? r : b) : g < b ? g : b));
      r = clamp((r - sub) * dhG + dhL, 0, 1); g = clamp((g - sub) * dhG + dhL, 0, 1); b = clamp((b - sub) * dhG + dhL, 0, 1);
      const ld = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      r = clamp(ld + (r - ld) * dhS, 0, 1); g = clamp(ld + (g - ld) * dhS, 0, 1); b = clamp(ld + (b - ld) * dhS, 0, 1);
    }
    if (r >= 0.99 || g >= 0.99 || b >= 0.99) clipAny++;
    if (0.2126 * r + 0.7152 * g + 0.0722 * b >= 0.99) clipLuma++;
  }
  return [clipAny / n, clipLuma / n];
}

function solveSceneParams(
  m: SceneMetrics, sf: SampleFeatures, scene: SceneClass, highKeyConf: number, style: AutoStyle
): ToneParams {
  const { p01, p05, p25, p50, p95, p99, estimatedNoise: ns } = m;
  const mono = scene === "monochrome", sp = p95 - p05;
  const adapt = 0.65 * (0.30 + 0.70 * ss(0.02, 0.18, sf.neuFrac));
  const rawTemp = rc(((sf.illumLinB - sf.illumLinR) / Math.max(sf.illumLinR + sf.illumLinB, 0.05)) * 125.0 * adapt, -45, 45);
  const rbL = 0.5 * (sf.illumLinR + sf.illumLinB);
  const rawTint = rc(((sf.illumLinG - rbL) / Math.max(sf.illumLinG + rbL, 0.05)) * 135.0 * adapt, -35, 35);
  const skinConf = ss(0.03, 0.15, sf.skinFrac);
  const neuGreen = sf.neuFrac >= 0.08 && sf.neuG > 0.5 * (sf.neuR + sf.neuB) * 1.05;

  let temp = mono ? 0 : rawTemp, tint = mono ? 0 : rawTint;
  if (!mono) {
    if (scene === "sunset" || (m.warmFraction > 0.22 && m.warmFraction > sf.skinFrac + 0.12 && sf.illumR > sf.illumB * 1.15 && p50 >= 0.18)) {
      if (temp < 0) temp = Math.max(-6, roundAway(temp * 0.15));
      tint = clamp(tint, -12, 12);
    }
    if (sf.illumR > sf.illumB * 1.30) temp = Math.max(temp, -15);
    if (skinConf > 0) {
      temp = Math.max(temp, roundAway(lerp(-45, style === "portrait" ? -18 : -12, skinConf)));
      tint = clamp(tint, roundAway(lerp(-35, -14, skinConf)), roundAway(lerp(35, rawTint > 18 && neuGreen ? 24 : 14, skinConf)));
    }
    if (sf.skyRatio > 0.15) temp = Math.min(temp, roundAway(lerp(45, 10, ss(0.15, 0.25, sf.skyRatio))));
    if (sf.foliageRatio > 0.15 && !neuGreen) tint = Math.min(tint, roundAway(lerp(35, 8, ss(0.15, 0.25, sf.foliageRatio))));
  }

  const silConf = ss(0.20, 0.42, sf.darkMass) * ss(0.22, 0.45, sf.brightMass) * (1.0 - ss(0.12, 0.28, sf.midMass));
  let exp = 0, con = 0, hi = 0, sh = 0, wh = 0, bl = 0, dh = 0;
  if (scene === "night") {
    const dt = ss(0.10, 0.20, p50);
    exp = roundStep(clamp((lerp(0.18, 0.26, dt) - p50) * 1.5, -0.25, lerp(0.25, 0.45, dt)));
    con = rc((0.50 - sp) * 20, -5, 10);
    hi = p95 > 0.65 ? rc(-((p95 - 0.60) * 90), -35, -15) : 0;
    sh = rc(lerp(16, 24, dt), 0, 24);
    wh = p95 > 0.75 ? rc((0.92 - p99) * 40, -15, 5) : rc(Math.max(0, 0.80 - p99) * 30, 0, 10);
    bl = rc(-Math.max(0, p01 - 0.05) * 80, -12, 0);
  } else if (scene === "backlit") {
    exp = roundStep(clamp((0.40 - p50) * 1.1, -0.35, 0.45));
    con = rc((0.84 - sp) * 40, -10, 8);
    hi = rc(-(35 + Math.max(0, p95 - 0.82) * 170), -65, -35);
    const shRaw = rc(28 + Math.max(0, 0.24 - p25) * 120, 28, 52);
    sh = rc(lerp(shRaw, Math.min(shRaw, 18), silConf), 0, 52);
    wh = rc((0.92 - p99) * 90, -25, 10);
    bl = rc(-((p01 - 0.03) * 120), -15, 12);
    dh = ns < 0.028 ? 4 : 0;
  } else if (scene === "flat") {
    exp = roundStep(clamp((0.46 - p50) * 1.8, -0.80, 0.90));
    con = rc(16 + Math.max(0, 0.48 - sp) * 45, 16, 28);
    hi = rc(-Math.max(0, p95 - 0.80) * 150, -30, 0);
    sh = rc(Math.max(0, 0.18 - p05) * 120, 0, 24);
    wh = rc((0.92 - p99) * 90, -15, 32);
    bl = rc(-((p01 - 0.04) * 150), -35, 15);
    dh = ns < 0.028 ? rc(8 + Math.max(0, 0.48 - sp) * 22, 8, 14) : 0;
  } else if (scene === "well-exposed") {
    exp = roundStep(clamp((0.48 - p50) * 0.65, -0.15, 0.15));
    con = rc((0.76 - sp) * 28, -8, 8);
    hi = rc(-Math.max(0, p95 - 0.86) * 100, -12, 0);
    sh = rc(Math.max(0, 0.10 - p05) * 120, 0, 12);
    wh = rc((0.94 - p99) * 50, -8, 10);
    bl = rc(-((p01 - 0.03) * 80), -10, 8);
  } else if (scene === "sunset") {
    exp = roundStep(clamp((0.44 - p50) * 1.4, -0.60, 0.65));
    con = rc((0.72 - sp) * 45, -10, 22);
    hi = rc(-Math.max(0, p95 - 0.78) * 200, -55, 0);
    sh = rc(Math.max(0, 0.16 - p05) * 190, 0, 38);
    wh = rc((0.93 - p99) * 100, -20, 25);
    bl = rc(-((p01 - 0.03) * 140), -25, 15);
    dh = ns < 0.028 && sp < 0.65 ? 4 : 0;
  } else {
    exp = roundStep(clamp((0.48 - p50) * 1.9, -1.35, 1.35));
    con = rc((0.72 - sp) * 55, -15, 28);
    hi = p95 > 0.78 ? rc(-((p95 - 0.78) * 220), -65, 0) : rc(Math.max(0, 0.62 - p95) * 65, 0, 20);
    sh = p05 < 0.16 ? rc((0.16 - p05) * 220, 0, 50) : rc(-Math.max(0, p05 - 0.32) * 90, -20, 0);
    wh = rc((0.93 - p99) * 110, -25, 35);
    bl = rc(-((p01 - 0.04) * 160), -40, 20);
    dh = ns < 0.028 && sp < 0.65 ? 5 : 0;
  }

  let vib = mono ? 0 : roundAway(rc((0.44 - m.meanSat) * 55, 0, 26) * lerp(1.0, 0.55, skinConf));
  let clarity = scene === "night" || ns > 0.030 ? ((dh = 0), 0) : rc((1.0 - ns * 28.0) * (scene === "flat" ? 14.0 : 8.0), 0, 14);
  if (mono) clarity = Math.min(clarity, 4);

  if (highKeyConf > 0.35) {
    exp = roundStep(clamp((lerp(0.48, 0.76, highKeyConf) - p50) * 1.1, -0.20, 0.35));
    con = clamp(con, -8, 12); hi = Math.max(hi, -18); bl = Math.max(bl, -10); dh = 0; temp = Math.min(temp, 8);
  }
  const wbScore = scene !== "night" && scene !== "backlit" && scene !== "sunset" && highKeyConf <= 0.35
    ? ss(0.28, 0.36, p50) * (1.0 - ss(0.60, 0.68, p50)) * ss(0.62, 0.72, sp) * (1.0 - ss(0.92, 0.98, sp)) * (1.0 - ss(0.975, 0.995, sf.p98))
    : 0;
  if (wbScore > 0) {
    const dt = lerp(1.0, 0.35, wbScore), dw = lerp(1.0, 0.40, wbScore), dp = lerp(1.0, 0.25, wbScore);
    const lim = wbScore > 0.5 ? 0.15 : 1.35;
    exp = roundStep(clamp(exp * dt, -lim, lim));
    con = roundAway(con * dt); hi = roundAway(hi * dt); sh = roundAway(sh * dt); wh = roundAway(wh * dt); bl = roundAway(bl * dt);
    temp = roundAway(temp * dw); tint = roundAway(tint * dw); vib = roundAway(vib * dw); clarity = roundAway(clarity * dp);
    if (wbScore > 0.3) dh = 0;
  }
  return { temp: temp || 0, tint: tint || 0, exp, con, hi, sh, wh, bl, vib, clarity, dh };
}

function applyStyleShaping(p: ToneParams, m: SceneMetrics, sf: SampleFeatures, scene: SceneClass, style: AutoStyle): void {
  const mono = scene === "monochrome", ns = m.estimatedNoise;
  if (style === "natural") {
    p.exp = roundStep(p.exp * 0.65); p.temp = rc(p.temp * 0.65, -45, 45); p.tint = rc(p.tint * 0.65, -35, 35);
    p.con = rc(p.con * 0.70, -15, 28); p.hi = rc(p.hi * 0.70, -75, 25); p.sh = rc(p.sh * 0.80, -20, 52);
    p.wh = rc(p.wh * 0.70, -30, 35); p.bl = rc(p.bl * 0.65, -40, 20); p.vib = rc(p.vib * 0.60, 0, 26);
    p.clarity = 0; p.dh = 0;
  } else if (style === "vivid") {
    p.con = rc(p.con + 6, -15, 34);
    const hr = Math.max(0.0, 0.78 - sf.p90Sat);
    p.vib = mono ? 0 : rc(p.vib * (1.0 + hr * 0.75) + Math.min(10.0, hr * 22.0), 0, 32);
    if (scene !== "night" && ns <= 0.030) p.clarity = rc(p.clarity + 4, 0, mono ? 4 : 18);
    if (scene !== "night" && ns < 0.028) p.dh = rc(p.dh + 4, 0, 16);
  } else if (style === "filmic") {
    p.hi = rc(p.hi - 8, -75, 10); p.bl = rc(Math.max(p.bl, -14) + 4, -14, 14);
    if (!mono) p.temp = rc(p.temp + 4, -40, 45);
    p.con = rc(p.con + 2, -12, 24); p.vib = mono ? 0 : rc(p.vib * 0.78, 0, 18);
    p.clarity = rc(p.clarity * 0.45, 0, 4); p.dh = 0;
  } else if (style === "portrait") {
    if (!mono) { p.temp = clamp(p.temp, -18, 14) || 0; p.tint = clamp(p.tint, -10, 12) || 0; }
    p.clarity = Math.min(p.clarity, 2); p.dh = 0; p.con = rc(p.con * 0.78, -12, 16);
    p.sh = rc(p.sh + 6, 0, 42); p.hi = rc(p.hi - 6, -65, 0); p.vib = mono ? 0 : rc(p.vib * 0.65, 0, 16);
  }
}

function applyOpticalGuards(p: ToneParams, m: SceneMetrics, sf: SampleFeatures, highKeyConf: number): void {
  const skyGuard = ss(0.08, 0.30, sf.skyRatio);
  if (skyGuard > 0) {
    p.dh = Math.min(p.dh, roundAway(lerp(16, 8, skyGuard)));
    if (p.vib > 0) p.vib = roundAway(p.vib * lerp(1.0, 0.72, skyGuard));
  }
  const folGuard = ss(0.12, 0.32, sf.foliageRatio);
  if (folGuard > 0 && p.vib > 0) p.vib = roundAway(p.vib * lerp(1.0, 0.75, folGuard));
  const skinConf = ss(0.03, 0.15, sf.skinFrac);
  if (skinConf > 0) {
    p.clarity = Math.min(p.clarity, roundAway(lerp(18, 3, skinConf)));
    p.dh = roundAway(p.dh * (1.0 - skinConf));
    if (p.vib > 0) p.vib = Math.min(p.vib, roundAway(lerp(34, 18, skinConf)));
  }
  if (highKeyConf > 0.35) {
    p.exp = Math.max(p.exp, -0.20); p.hi = Math.max(p.hi, -18); p.bl = Math.max(p.bl, -10);
    p.dh = 0; p.temp = Math.min(p.temp, 8);
  }
  if (p.sh > 0) p.sh = roundAway(p.sh * (1.0 - clamp((m.estimatedNoise - 0.015) * 14.0, 0, 0.72)));
  if (m.estimatedNoise > 0.030) {
    p.clarity = 0;
    p.dh = 0;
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
  }
}

export function computeDeepAutoEnhance(
  rgba: Uint8ClampedArray, width: number, height: number,
  currentEdits?: EditSettings, style: AutoStyle = "balanced", strength = 1.0,
  options?: DeepAutoEnhanceOptions
): AutoEnhanceResult {
  const baseEdits = clampEditSettings(currentEdits);
  const analysis = runInternalAnalysis(rgba, width, height);
  const m = analysis.metrics, sf = analyzeSamples(analysis);
  const isoNoiseFloor = computeIsoNoiseFloor(options?.exifIso);
  if (isoNoiseFloor > m.estimatedNoise) {
    m.estimatedNoise = isoNoiseFloor;
  }
  const highKeyConf = ss(0.28, 0.55, sf.brightNeutralRatio) * ss(0.60, 0.74, m.p50) * (1.0 - ss(0.14, 0.28, sf.srcClipHigh));
  const scene = classifyScene(m, sf, highKeyConf);
  const s = Number.isFinite(strength) ? clamp(strength, 0, 1.5) : 0;
  if (s <= 0 || analysis.sampleCount === 0) {
    return { edits: baseEdits, scene, sceneLabel: SCENE_LABELS[scene], style, metrics: m };
  }

  const p = solveSceneParams(m, sf, scene, highKeyConf, style);
  applyStyleShaping(p, m, sf, scene, style);
  applyOpticalGuards(p, m, sf, highKeyConf);

  const sc = (v: number): number => clamp(roundAway(v * s), -100, 100);
  p.temp = sc(p.temp); p.tint = sc(p.tint); p.exp = clamp(roundStep(p.exp * s, 0.05), -5, 5);
  p.con = sc(p.con); p.hi = sc(p.hi); p.sh = sc(p.sh); p.wh = sc(p.wh);
  p.bl = sc(p.bl); p.vib = sc(p.vib); p.clarity = sc(p.clarity); p.dh = sc(p.dh);

  const isV2 = baseEdits.processVersion !== 1, clipBudget = Math.min(0.99, sf.srcClipHigh + 0.012);
  for (let i = 0; i < 40; i++) {
    const [clipAny, clipLuma] = evaluateProjectedClip(analysis, p, isV2);
    if (clipAny <= clipBudget) break;
    if (clipAny > clipLuma + 0.003 && (p.dh > 0 || p.vib > 0)) {
      if (p.dh > 0) p.dh = Math.max(0, p.dh - 3); else p.vib = Math.max(0, p.vib - 5);
    } else if (p.wh > -60) p.wh = Math.max(-60, p.wh - 5);
    else if (p.hi > -90) p.hi = Math.max(-90, p.hi - 6);
    else if (p.exp > -2.0) p.exp = roundStep(p.exp - 0.05);
    else break;
  }

  return {
    edits: clampEditSettings({
      ...baseEdits,
      temperature: p.temp, tint: p.tint, exposure: p.exp, contrast: p.con,
      highlights: p.hi, shadows: p.sh, whites: p.wh, blacks: p.bl,
      vibrance: p.vib, clarity: p.clarity, dehaze: p.dh,
    }),
    scene, sceneLabel: SCENE_LABELS[scene], style, metrics: m,
  };
}
