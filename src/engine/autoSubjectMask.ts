/**
 * Milestone Sprint D15 — One-Click `< 12 ms` Auto Mask Subject Detector (ARCH-064)
 *
 * Pure TypeScript Frequency-Tuned CIE Lab color saliency + center-weighted
 * Gaussian prior + 2nd-moment elliptical fitting. Emits a 100% user-editable
 * `"Auto Subject"` Radial Gradient `MaskLayer` pre-intersected with detected
 * subject Color Range or Luminance Range.
 */

import {
  MAX_MASK_LAYERS, MaskIntersectConfig, MaskLayer,
  clampMaskLayer, createDefaultMaskLayer,
} from "../types/maskTypes";
import {
  SourceAnalysisBuffer,
  getSourceAnalysisBuffer as readGlobalSourceBuffer,
} from "../services/sourceAnalysisChannel";

export const AUTO_SUBJECT_OVERLAY_FLASH_MS = 2200;

const SRGB_TO_LIN = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const c = i / 255;
  SRGB_TO_LIN[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}
const LAB_LUT_SCALE = 4095;
const LAB_F_LUT = new Float32Array(LAB_LUT_SCALE + 1);
for (let i = 0; i <= LAB_LUT_SCALE; i++) {
  const t = i / LAB_LUT_SCALE;
  LAB_F_LUT[i] = t > 0.00885645 ? Math.cbrt(t) : 7.787037 * t + 0.13793103;
}
const HIST_BINS = 256, SHARED_HIST = new Uint32Array(HIST_BINS), DEG_TO_RAD = Math.PI / 180;
const clamp = (v: number, lo: number, hi: number): number => (!Number.isFinite(v) ? lo : v < lo ? lo : v > hi ? hi : v);
const round4 = (v: number): number => Math.round(v * 10000) / 10000;
const labFLookup = (t: number): number => (t <= 0 ? LAB_F_LUT[0] : t >= 1 ? LAB_F_LUT[LAB_LUT_SCALE] : LAB_F_LUT[(t * LAB_LUT_SCALE) | 0]);
const circularHueDist = (a: number, b: number): number => { const d = Math.abs(a - b); return d > 180 ? 360 - d : d; };

function computeHue(r: number, g: number, b: number, maxC: number, delta: number): number {
  const hue = maxC === r ? 60 * ((g - b) / delta + (g < b ? 6 : 0)) : maxC === g ? 60 * ((b - r) / delta + 2) : 60 * ((r - g) / delta + 4);
  return hue < 0 ? hue + 360 : hue >= 360 ? hue - 360 : hue;
}

function smooth3x3InPlace(buf: Float32Array, tmp: Float32Array, w: number, h: number): void {
  for (let y = 0; y < h; y++) {
    const r = y * w;
    tmp[r] = (3 * buf[r] + buf[r + 1]) * 0.25;
    for (let x = 1; x < w - 1; x++) tmp[r + x] = (buf[r + x - 1] + 2 * buf[r + x] + buf[r + x + 1]) * 0.25;
    tmp[r + w - 1] = (buf[r + w - 2] + 3 * buf[r + w - 1]) * 0.25;
  }
  for (let x = 0; x < w; x++) {
    buf[x] = (3 * tmp[x] + tmp[w + x]) * 0.25;
    for (let y = 1; y < h - 1; y++) buf[y * w + x] = (tmp[(y - 1) * w + x] + 2 * tmp[y * w + x] + tmp[(y + 1) * w + x]) * 0.25;
    const last = (h - 1) * w + x;
    buf[last] = (tmp[(h - 2) * w + x] + 3 * tmp[last]) * 0.25;
  }
}

function quantileHistogram(arr: Float32Array, count: number, minV: number, maxV: number, q: number): number {
  const span = maxV - minV;
  if (count <= 0 || span <= 1e-6) return minV;
  SHARED_HIST.fill(0);
  const invSpan = (HIST_BINS - 1) / span;
  for (let i = 0; i < count; i++) {
    const bin = ((arr[i] - minV) * invSpan) | 0;
    SHARED_HIST[bin < 0 ? 0 : bin >= HIST_BINS ? HIST_BINS - 1 : bin]++;
  }
  const target = count * q;
  for (let b = 0, acc = 0; b < HIST_BINS; b++) {
    acc += SHARED_HIST[b];
    if (acc >= target) return minV + ((b + 0.5) / HIST_BINS) * span;
  }
  return maxV;
}

const FALLBACK_INTERSECT: MaskIntersectConfig = {
  mode: "luminance", lumaMin: 0.25, lumaMax: 0.95, feather: 35,
  colorHue: 210, colorRange: 36, colorSatMin: 0.12,
};

function buildSubjectLayer(
  cx: number, cy: number, rx: number, ry: number,
  intersect: MaskIntersectConfig, existingMaskCount: number
): MaskLayer {
  const base = createDefaultMaskLayer("radial", existingMaskCount);
  return clampMaskLayer({
    ...base, name: "Auto Subject", type: "radial", enabled: true, inverted: false,
    centerX: round4(clamp(cx, 0.2, 0.8)), centerY: round4(clamp(cy, 0.2, 0.8)),
    radiusX: round4(clamp(rx, 0.14, 0.44)), radiusY: round4(clamp(ry, 0.14, 0.44)),
    feather: 45, intersect,
  }, existingMaskCount);
}

let cachedCap = 0;
let bufL = new Float32Array(0), bufA = new Float32Array(0), bufB = new Float32Array(0), bufS = new Float32Array(0);
let rimL = new Float32Array(0), rimA = new Float32Array(0), rimB = new Float32Array(0);
let rimSat = new Float32Array(0), rimLum = new Float32Array(0);

function ensureScratch(totalPx: number): void {
  if (totalPx <= cachedCap) return;
  cachedCap = totalPx;
  bufL = new Float32Array(totalPx); bufA = new Float32Array(totalPx); bufB = new Float32Array(totalPx); bufS = new Float32Array(totalPx);
  rimL = new Float32Array(totalPx); rimA = new Float32Array(totalPx); rimB = new Float32Array(totalPx);
  rimSat = new Float32Array(totalPx); rimLum = new Float32Array(totalPx);
}

/** Detects the primary foreground subject on a 2D RGBA8 buffer in `< 12 ms`. */
export function detectAutoSubjectMask(
  rgba: Uint8ClampedArray, width: number, height: number, existingMaskCount = 0
): MaskLayer {
  const w = Math.floor(width), h = Math.floor(height);
  if (w < 4 || h < 4 || rgba.length < w * h * 4) {
    return buildSubjectLayer(0.5, 0.5, 0.28, 0.32, FALLBACK_INTERSECT, existingMaskCount);
  }
  const totalPx = w * h;
  ensureScratch(totalPx);
  const rimX = Math.max(1, Math.round(w * 0.1)), rimY = Math.max(1, Math.round(h * 0.1));
  let rimCount = 0, bgSin = 0, bgCos = 0, bgHueW = 0;

  for (let y = 0; y < h; y++) {
    const isRimY = y < rimY || y >= h - rimY, row = y * w;
    for (let x = 0; x < w; x++) {
      const idx = row + x, off = idx << 2, r8 = rgba[off], g8 = rgba[off + 1], b8 = rgba[off + 2];
      const rLin = SRGB_TO_LIN[r8], gLin = SRGB_TO_LIN[g8], bLin = SRGB_TO_LIN[b8];
      const fx = labFLookup(0.433953 * rLin + 0.376219 * gLin + 0.189828 * bLin);
      const fy = labFLookup(0.212673 * rLin + 0.715152 * gLin + 0.072175 * bLin);
      const fz = labFLookup(0.017756 * rLin + 0.109468 * gLin + 0.872775 * bLin);
      const L = 116 * fy - 16, a = 500 * (fx - fy), b = 200 * (fy - fz);
      bufL[idx] = L; bufA[idx] = a; bufB[idx] = b;
      if (isRimY || x < rimX || x >= w - rimX) {
        rimL[rimCount] = L; rimA[rimCount] = a; rimB[rimCount] = b;
        const maxC = r8 > g8 ? (r8 > b8 ? r8 : b8) : g8 > b8 ? g8 : b8;
        const minC = r8 < g8 ? (r8 < b8 ? r8 : b8) : g8 < b8 ? g8 : b8;
        const delta = maxC - minC, sat = maxC > 0 ? delta / maxC : 0;
        rimSat[rimCount] = sat; rimLum[rimCount] = (0.2126 * r8 + 0.7152 * g8 + 0.0722 * b8) / 255;
        if (sat > 0.04 && delta > 0) {
          const rad = computeHue(r8, g8, b8, maxC, delta) * DEG_TO_RAD;
          bgSin += Math.sin(rad) * sat; bgCos += Math.cos(rad) * sat; bgHueW += sat;
        }
        rimCount++;
      }
    }
  }

  const lBg = quantileHistogram(rimL, rimCount, 0, 100, 0.5), aBg = quantileHistogram(rimA, rimCount, -128, 128, 0.5), bBg = quantileHistogram(rimB, rimCount, -128, 128, 0.5);
  const bgSat = quantileHistogram(rimSat, rimCount, 0, 1, 0.5), bgLum = quantileHistogram(rimLum, rimCount, 0, 1, 0.5);
  const bgHue = bgHueW > 1e-5 ? (((Math.atan2(bgSin, bgCos) * 180) / Math.PI) + 360) % 360 : 0;

  smooth3x3InPlace(bufL, bufS, w, h); smooth3x3InPlace(bufA, bufS, w, h); smooth3x3InPlace(bufB, bufS, w, h);

  const priorX = new Float32Array(w);
  for (let x = 0; x < w; x++) { const du = ((x + 0.5) / w - 0.5) / 0.42; priorX[x] = du * du; }
  let sumS = 0, minS = Infinity, maxS = -Infinity;
  for (let y = 0; y < h; y++) {
    const dv = ((y + 0.5) / h - 0.5) / 0.45, py = dv * dv, row = y * w;
    for (let x = 0; x < w; x++) {
      const idx = row + x, dL = bufL[idx] - lBg, dA = bufA[idx] - aBg, dB = bufB[idx] - bBg;
      const sVal = Math.sqrt(dL * dL + 1.4 * dA * dA + 1.4 * dB * dB) * (0.35 + 0.65 * Math.exp(-(priorX[x] + py)));
      bufS[idx] = sVal; sumS += sVal;
      if (sVal < minS) minS = sVal;
      if (sVal > maxS) maxS = sVal;
    }
  }
  if (maxS - minS < 1e-3) return buildSubjectLayer(0.5, 0.5, 0.28, 0.32, FALLBACK_INTERSECT, existingMaskCount);

  const threshold = Math.max(quantileHistogram(bufS, totalPx, minS, maxS, 0.75), (sumS / totalPx) * 1.15);
  let sumW = 0, sumU = 0, sumV = 0, fgSin = 0, fgCos = 0, fgHueW = 0, sumSat = 0, sumLum = 0, sumLumSq = 0;
  for (let y = 0; y < h; y++) {
    const v = (y + 0.5) / h, row = y * w;
    for (let x = 0; x < w; x++) {
      const idx = row + x, wt = bufS[idx];
      if (wt <= threshold) continue;
      sumW += wt; sumU += wt * ((x + 0.5) / w); sumV += wt * v;
      const off = idx << 2, r8 = rgba[off], g8 = rgba[off + 1], b8 = rgba[off + 2];
      const maxC = r8 > g8 ? (r8 > b8 ? r8 : b8) : g8 > b8 ? g8 : b8;
      const minC = r8 < g8 ? (r8 < b8 ? r8 : b8) : g8 < b8 ? g8 : b8;
      const delta = maxC - minC, sat = maxC > 0 ? delta / maxC : 0;
      const lum = (0.2126 * r8 + 0.7152 * g8 + 0.0722 * b8) / 255;
      sumSat += wt * sat; sumLum += wt * lum; sumLumSq += wt * lum * lum;
      if (sat > 0.05 && delta > 0) {
        const rad = computeHue(r8, g8, b8, maxC, delta) * DEG_TO_RAD, hw = wt * sat;
        fgSin += Math.sin(rad) * hw; fgCos += Math.cos(rad) * hw; fgHueW += hw;
      }
    }
  }
  if (sumW <= 1e-5) return buildSubjectLayer(0.5, 0.5, 0.28, 0.32, FALLBACK_INTERSECT, existingMaskCount);

  const cx = sumU / sumW, cy = sumV / sumW;
  let varX = 0, varY = 0;
  for (let y = 0; y < h; y++) {
    const dv = (y + 0.5) / h - cy, dv2 = dv * dv, row = y * w;
    for (let x = 0; x < w; x++) {
      const wt = bufS[row + x];
      if (wt <= threshold) continue;
      const du = (x + 0.5) / w - cx;
      varX += wt * du * du; varY += wt * dv2;
    }
  }

  const subjSat = sumSat / sumW, subjLum = sumLum / sumW;
  const subjLumStd = Math.sqrt(Math.max(0, sumLumSq / sumW - subjLum * subjLum));
  const subjHue = fgHueW > 1e-5 ? (((Math.atan2(fgSin, fgCos) * 180) / Math.PI) + 360) % 360 : 210;
  const distinctChromatic = subjSat >= 0.16 && (bgSat < 0.12 || circularHueDist(subjHue, bgHue) >= 25);
  const spread = Math.max(0.18, subjLumStd * 1.8), mid = 0.5 * (subjLum + bgLum);
  const lumaMin = subjLum >= bgLum ? round4(clamp(Math.max(mid, subjLum - spread), 0.05, 0.88)) : round4(clamp(Math.min(mid - 0.12, subjLum - spread), 0.0, 0.82));
  const lumaMax = subjLum >= bgLum ? round4(clamp(Math.max(lumaMin + 0.12, subjLum + spread), 0.18, 1.0)) : round4(clamp(Math.min(mid, subjLum + spread), 0.12, 0.95));

  const intersect: MaskIntersectConfig = distinctChromatic
    ? { mode: "colorRange", colorHue: ((Math.round(subjHue) % 360) + 360) % 360, colorRange: 36, colorSatMin: round4(clamp(subjSat * 0.4, 0.08, 0.35)), feather: 45, lumaMin: 0.25, lumaMax: 1.0 }
    : { mode: "luminance", lumaMin, lumaMax, feather: 35, colorHue: 210, colorRange: 36, colorSatMin: 0.15 };

  return buildSubjectLayer(cx, cy, 2 * Math.sqrt(varX / sumW), 2 * Math.sqrt(varY / sumW), intersect, existingMaskCount);
}

/** Builds an Auto Subject mask from the cached source analysis buffer (or clean fallback). */
export function createAutoSubjectMaskFromBuffer(buffer: SourceAnalysisBuffer | null, existingMaskCount = 0): MaskLayer {
  if (buffer && buffer.data && buffer.width >= 4 && buffer.height >= 4) {
    return detectAutoSubjectMask(buffer.data, buffer.width, buffer.height, existingMaskCount);
  }
  return buildSubjectLayer(0.5, 0.5, 0.28, 0.32, FALLBACK_INTERSECT, existingMaskCount);
}

export interface AutoSubjectClickDeps {
  masks: readonly MaskLayer[];
  disabled: boolean;
  showMaskOverlay: boolean;
  maskMode: boolean;
  getBuffer: () => SourceAnalysisBuffer | null;
  updateEditPatch: (patch: { masks: MaskLayer[] }, label: string, commitHistory: boolean) => void;
  onSelectMask: (id: string) => void;
  toggleMaskMode?: () => void;
  onToggleOverlay: () => void;
  flashTimerRef: { current: ReturnType<typeof setTimeout> | null };
  overlayVisibleRef: { current: boolean };
}

/** Orchestrates one-click `Auto Subject`: commits 1 History step & flashes Ruby-Red overlay. */
export function runAutoSubjectMaskClick(deps: AutoSubjectClickDeps): MaskLayer | null {
  if (deps.disabled || deps.masks.length >= MAX_MASK_LAYERS) return null;
  const subjectMask = createAutoSubjectMaskFromBuffer(deps.getBuffer() ?? readGlobalSourceBuffer(), deps.masks.length);
  deps.updateEditPatch({ masks: [...deps.masks, subjectMask] }, "Add Auto Subject Mask", true);
  deps.onSelectMask(subjectMask.id);
  if (!deps.maskMode) deps.toggleMaskMode?.();
  if (deps.flashTimerRef.current) { clearTimeout(deps.flashTimerRef.current); deps.flashTimerRef.current = null; }
  if (!deps.showMaskOverlay) {
    deps.onToggleOverlay();
    deps.flashTimerRef.current = setTimeout(() => {
      deps.flashTimerRef.current = null;
      if (deps.overlayVisibleRef.current) deps.onToggleOverlay();
    }, AUTO_SUBJECT_OVERLAY_FLASH_MS);
  }
  return subjectMask;
}
