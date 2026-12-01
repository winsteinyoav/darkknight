import { BwMixAdjustments, createDefaultBwMix } from "../types/darkknight";

const BAND_BASE_BIAS = [10, 16, 14, 6, -14, -26, -16, -6] as const;

function clampInt45(val: number): number {
  const clamped = Math.max(-45, Math.min(45, Math.round(val)));
  return clamped === 0 ? 0 : clamped;
}

/**
 * ARCH-054: Auto B&W Mix Analyzer.
 *
 * Inspects a downsampled RGBA preview buffer (typically 160x120) and computes
 * balanced, scene-adaptive 8-channel B&W luminance offsets in [-45, +45]:
 * - Darkens bright cool sky/water bands (aqua/blue/purple) for classic Zone-System drama.
 * - Gently lifts warm skin/sunlight/foliage bands (red/orange/yellow/green) for tonal separation.
 * - Keeps absent color bands and purely neutral/monochrome frames strictly at 0.
 */
export function computeAutoBwMix(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number
): BwMixAdjustments {
  const result = createDefaultBwMix();
  const totalPixels = Math.min(
    Math.max(0, Math.floor(width) * Math.floor(height)),
    Math.floor(rgba.length / 4)
  );
  if (totalPixels <= 0) return result;

  const weightSum = new Float64Array(8);
  const lumaSum = new Float64Array(8);
  let globalLumaSum = 0;

  for (let i = 0; i < totalPixels; i++) {
    const off = i << 2;
    const r = rgba[off] / 255;
    const g = rgba[off + 1] / 255;
    const b = rgba[off + 2] / 255;
    const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    globalLumaSum += y;

    const maxC = r > g ? (r > b ? r : b) : g > b ? g : b;
    const minC = r < g ? (r < b ? r : b) : g < b ? g : b;
    const delta = maxC - minC;
    const sat = maxC > 1e-5 ? delta / maxC : 0;
    if (sat < 0.08) continue;

    let hue = 0;
    if (maxC === r) hue = 60 * ((g - b) / delta + (g < b ? 6 : 0));
    else if (maxC === g) hue = 60 * ((b - r) / delta + 2);
    else hue = 60 * ((r - g) / delta + 4);
    hue = ((hue % 360) + 360) % 360;

    let k0 = 0;
    let k1 = 1;
    let t = 0;
    if (hue < 30) { k0 = 0; k1 = 1; t = hue / 30; }
    else if (hue < 60) { k0 = 1; k1 = 2; t = (hue - 30) / 30; }
    else if (hue < 120) { k0 = 2; k1 = 3; t = (hue - 60) / 60; }
    else if (hue < 180) { k0 = 3; k1 = 4; t = (hue - 120) / 60; }
    else if (hue < 240) { k0 = 4; k1 = 5; t = (hue - 180) / 60; }
    else if (hue < 275) { k0 = 5; k1 = 6; t = (hue - 240) / 35; }
    else if (hue < 315) { k0 = 6; k1 = 7; t = (hue - 275) / 40; }
    else { k0 = 7; k1 = 0; t = (hue - 315) / 45; }

    const w0 = sat * (1 - t);
    const w1 = sat * t;
    weightSum[k0] += w0;
    lumaSum[k0] += w0 * y;
    weightSum[k1] += w1;
    lumaSum[k1] += w1 * y;
  }

  const globalMeanY = globalLumaSum / totalPixels;
  const out = new Int32Array(8);

  for (let k = 0; k < 8; k++) {
    const presence = weightSum[k] / totalPixels;
    if (presence < 0.002) {
      out[k] = 0;
      continue;
    }
    const bandLuma = lumaSum[k] / weightSum[k];
    const conf = Math.min(1, presence / 0.018);
    let offset = BAND_BASE_BIAS[k];
    if (k >= 4 && k <= 6) {
      // Cool sky/water bands: deepen bright skies more strongly, protect dark shadows
      offset -= (bandLuma - globalMeanY) * 38;
      if (bandLuma < 0.28) offset *= 0.45;
    } else if (k <= 3) {
      // Warm skin & foliage bands: gently brighten darker midtones, keep highlights clean
      offset += (0.58 - bandLuma) * 26;
    } else {
      // Magenta: mild tonal separation against frame average
      offset += (globalMeanY - bandLuma) * 22;
    }
    out[k] = clampInt45(offset * conf);
  }

  return {
    red: out[0],
    orange: out[1],
    yellow: out[2],
    green: out[3],
    aqua: out[4],
    blue: out[5],
    purple: out[6],
    magenta: out[7],
  };
}
