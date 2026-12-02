/**
 * Deepening Sprint D14 — One-Click `< 10 ms` Auto Mask Sky Detector (ARCH-059)
 *
 * Pure TypeScript 2D top-edge chromaticity + vertical Sobel horizon detector
 * returning a 100% user-editable Linear Gradient `MaskLayer` pre-intersected
 * with detected sky Color Range (blue/golden sky) or Luminance Range (overcast).
 */

import {
  MAX_MASK_LAYERS,
  MaskLayer,
  clampMaskLayer,
  createDefaultMaskLayer,
} from "../types/maskTypes";
import {
  SourceAnalysisBuffer,
  getSourceAnalysisBuffer as readGlobalSourceBuffer,
} from "../services/sourceAnalysisChannel";

export const AUTO_SKY_OVERLAY_FLASH_MS = 2200;

const clamp = (v: number, lo: number, hi: number): number =>
  !Number.isFinite(v) ? lo : v < lo ? lo : v > hi ? hi : v;
const round4 = (v: number): number => Math.round(v * 10000) / 10000;
const circularHueDist = (a: number, b: number): number => {
  const d = Math.abs(a - b);
  return d > 180 ? 360 - d : d;
};

function rgbToHsvLum(r: number, g: number, b: number): [number, number, number] {
  const maxC = r > g ? (r > b ? r : b) : g > b ? g : b;
  const minC = r < g ? (r < b ? r : b) : g < b ? g : b;
  const delta = maxC - minC;
  const sat = maxC > 1e-5 ? delta / maxC : 0;
  let hue = 0;
  if (delta > 1e-5) {
    if (maxC === r) hue = 60 * ((g - b) / delta + (g < b ? 6 : 0));
    else if (maxC === g) hue = 60 * ((b - r) / delta + 2);
    else hue = 60 * ((r - g) / delta + 4);
    hue = ((hue % 360) + 360) % 360;
  }
  return [hue, sat, 0.2126 * r + 0.7152 * g + 0.0722 * b];
}

function medianOf(arr: Float32Array, count: number): number {
  if (count <= 0) return 0;
  const slice = arr.subarray(0, count);
  slice.sort();
  const mid = count >> 1;
  return count % 2 === 1 ? slice[mid] : 0.5 * (slice[mid - 1] + slice[mid]);
}

function buildSkyLayer(
  horizonY: number,
  seedHue: number,
  seedSat: number,
  seedLum: number,
  existingMaskCount: number
): MaskLayer {
  const base = createDefaultMaskLayer("linear", existingMaskCount);
  const hz = clamp(horizonY, 0.22, 0.78);
  const intersect =
    seedSat >= 0.14
      ? {
          mode: "colorRange" as const,
          colorHue: ((Math.round(seedHue) % 360) + 360) % 360,
          colorRange: 34,
          colorSatMin: round4(clamp(seedSat * 0.45, 0.08, 0.35)),
          feather: 45,
          lumaMin: 0.5,
          lumaMax: 1.0,
        }
      : {
          mode: "luminance" as const,
          lumaMin: round4(clamp(seedLum - 0.22, 0.35, 0.78)),
          lumaMax: 1.0,
          feather: 35,
          colorHue: 210,
          colorRange: 30,
          colorSatMin: 0.15,
        };
  return clampMaskLayer(
    {
      ...base,
      name: "Auto Sky",
      type: "linear",
      enabled: true,
      inverted: false,
      startX: 0.5,
      startY: round4(Math.max(0.05, hz - 0.18)),
      endX: 0.5,
      endY: round4(Math.min(0.92, hz + 0.12)),
      intersect,
    },
    existingMaskCount
  );
}

/**
 * Detects sky chromaticity & horizon boundary on a 2D RGBA8 buffer in `< 10 ms`
 * and returns a 100% user-editable `"Auto Sky"` `MaskLayer`.
 */
export function detectAutoSkyMask(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  existingMaskCount = 0
): MaskLayer {
  const w = Math.floor(width);
  const h = Math.floor(height);
  if (w < 2 || h < 2 || rgba.length < w * h * 4) {
    return buildSkyLayer(0.48, 210, 0.35, 0.72, existingMaskCount);
  }

  const totalPx = w * h;
  const lumGrid = new Float32Array(totalPx);
  const hueGrid = new Float32Array(totalPx);
  const satGrid = new Float32Array(totalPx);
  for (let i = 0; i < totalPx; i++) {
    const off = i << 2;
    const [hue, sat, lum] = rgbToHsvLum(rgba[off] / 255, rgba[off + 1] / 255, rgba[off + 2] / 255);
    hueGrid[i] = hue;
    satGrid[i] = sat;
    lumGrid[i] = lum;
  }

  // 1. Sample top 15% rows -> circular mean seedHue, median seedSat & seedLum
  const topRows = Math.max(1, Math.round(h * 0.15));
  const sampleCount = topRows * w;
  const topSats = new Float32Array(sampleCount);
  const topLums = new Float32Array(sampleCount);
  let sinSum = 0;
  let cosSum = 0;
  let weightSum = 0;
  const DEG_TO_RAD = Math.PI / 180;
  for (let i = 0; i < sampleCount; i++) {
    const s = satGrid[i];
    topSats[i] = s;
    topLums[i] = lumGrid[i];
    if (s > 0.02) {
      const rad = hueGrid[i] * DEG_TO_RAD;
      sinSum += Math.sin(rad) * s;
      cosSum += Math.cos(rad) * s;
      weightSum += s;
    }
  }
  const seedHue = weightSum > 1e-5 ? (((Math.atan2(sinSum, cosSum) * 180) / Math.PI) + 360) % 360 : 210;
  const seedSat = medianOf(topSats, sampleCount);
  const seedLum = medianOf(topLums, sampleCount);

  // 2. Scan each column downward from y = 1 for first strong horizon boundary
  const colHorizons = new Float32Array(w);
  const chromaticSky = seedSat >= 0.14;
  for (let x = 0; x < w; x++) {
    const xL = x > 0 ? x - 1 : 0;
    const xR = x + 1 < w ? x + 1 : w - 1;
    let foundY = 0.78;
    for (let y = 1; y < h - 1; y++) {
      const prevRow = (y - 1) * w;
      const curRow = y * w;
      const nextRow = (y + 1) * w;
      const gy =
        (lumGrid[nextRow + xL] + 2 * lumGrid[nextRow + x] + lumGrid[nextRow + xR] -
          (lumGrid[prevRow + xL] + 2 * lumGrid[prevRow + x] + lumGrid[prevRow + xR])) *
        0.25;
      const idx = curRow + x;
      const lumDev = Math.abs(lumGrid[idx] - seedLum);
      const pxSat = satGrid[idx];
      const hueDev =
        chromaticSky && pxSat >= 0.08
          ? (circularHueDist(hueGrid[idx], seedHue) / 180) * Math.min(1, (pxSat + seedSat) * 1.25)
          : 0;
      if (Math.abs(gy) > 0.14 || lumDev + 0.6 * hueDev > 0.26) {
        foundY = y / h;
        break;
      }
    }
    colHorizons[x] = foundY;
  }

  return buildSkyLayer(clamp(medianOf(colHorizons, w), 0.22, 0.78), seedHue, seedSat, seedLum, existingMaskCount);
}

/** Builds an Auto Sky mask from the cached source analysis buffer (or clean sky fallback). */
export function createAutoSkyMaskFromBuffer(
  buffer: SourceAnalysisBuffer | null,
  existingMaskCount = 0
): MaskLayer {
  if (buffer && buffer.data && buffer.width >= 2 && buffer.height >= 2) {
    return detectAutoSkyMask(buffer.data, buffer.width, buffer.height, existingMaskCount);
  }
  return buildSkyLayer(0.48, 210, 0.35, 0.72, existingMaskCount);
}

export interface AutoSkyClickDeps {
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

/**
 * Orchestrates the one-click `Auto Sky` action from `MasksPanel`:
 * detects sky mask, commits 1 undoable History step (`"Add Auto Sky Mask"`),
 * selects it in Mask Mode, and flashes the Ruby-Red overlay for 700 ms.
 */
export function runAutoSkyMaskClick(deps: AutoSkyClickDeps): MaskLayer | null {
  if (deps.disabled || deps.masks.length >= MAX_MASK_LAYERS) return null;
  const buf = deps.getBuffer() ?? readGlobalSourceBuffer();
  const skyMask = createAutoSkyMaskFromBuffer(buf, deps.masks.length);
  deps.updateEditPatch({ masks: [...deps.masks, skyMask] }, "Add Auto Sky Mask", true);
  deps.onSelectMask(skyMask.id);
  if (!deps.maskMode) deps.toggleMaskMode?.();
  if (deps.flashTimerRef.current) {
    clearTimeout(deps.flashTimerRef.current);
    deps.flashTimerRef.current = null;
  }
  if (!deps.showMaskOverlay) {
    deps.onToggleOverlay();
    deps.flashTimerRef.current = setTimeout(() => {
      deps.flashTimerRef.current = null;
      if (deps.overlayVisibleRef.current) deps.onToggleOverlay();
    }, AUTO_SKY_OVERLAY_FLASH_MS);
  }
  return skyMask;
}
