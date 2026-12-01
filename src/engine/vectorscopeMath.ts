/** Broadcast BT.709 Vectorscope & 123 deg Skin-Tone I-Line Engine (`ARCH-070`). */

export const VECTORSCOPE_GRID_SIZE = 128;
export const SKIN_TONE_LINE_ANGLE_DEG = 123;
export const SKIN_TONE_LINE_RAD = (SKIN_TONE_LINE_ANGLE_DEG * Math.PI) / 180;
export const SKIN_TONE_LINE_VECTOR: Readonly<{ u: number; v: number }> = Object.freeze({
  u: Math.cos(SKIN_TONE_LINE_RAD),
  v: Math.sin(SKIN_TONE_LINE_RAD),
});

export type VectorscopeTargetId = "R" | "Mg" | "B" | "Cy" | "G" | "Yl";
export type VectorscopeSkinStatus = "none" | "aligned" | "green-cast" | "magenta-cast";

export interface VectorscopeColorTarget {
  id: VectorscopeTargetId;
  label: string;
  rgb: readonly [number, number, number];
  cb: number;
  cr: number;
  u: number;
  v: number;
  u75: number;
  v75: number;
  angleDeg: number;
}

export interface VectorscopeSkinToneHint {
  status: VectorscopeSkinStatus;
  message: string;
  meanAngleDeg: number | null;
  skinCoveragePct: number;
}

export interface VectorscopeData {
  gridSize: number;
  density: Uint32Array;
  maxDensity: number;
  sampledPixels: number;
  skinToneHint: VectorscopeSkinToneHint;
}

export interface Bt709YCbCr {
  y: number;
  cb: number;
  cr: number;
  u: number;
  v: number;
  chroma: number;
  angleDeg: number;
}

const RAD_TO_DEG = 180 / Math.PI;
const Y_R = 0.2126 / 255, Y_G = 0.7152 / 255, Y_B = 0.0722 / 255;
const U_R = -0.229144 / 255, U_G = -0.770856 / 255, U_B = 1.0 / 255;
const V_R = 1.0 / 255, V_G = -0.908306 / 255, V_B = -0.091694 / 255;
const TAN_30 = 0.5773502691896257; // 180 - 150 deg
const TAN_85 = 11.430052302761343; // 180 - 95 deg

export function rgbToBt709YCbCr(r: number, g: number, b: number): Bt709YCbCr {
  const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const cb = -0.114572 * r - 0.385428 * g + 0.5 * b;
  const cr = 0.5 * r - 0.454153 * g - 0.045847 * b;
  const u = cb * 2.0, v = cr * 2.0;
  const rawDeg = Math.atan2(v, u) * RAD_TO_DEG;
  return { y, cb, cr, u, v, chroma: Math.hypot(u, v), angleDeg: rawDeg < 0 ? rawDeg + 360 : rawDeg };
}

function makeTarget(id: VectorscopeTargetId, rgb: readonly [number, number, number]): VectorscopeColorTarget {
  const { cb, cr, u, v, angleDeg } = rgbToBt709YCbCr(rgb[0], rgb[1], rgb[2]);
  return Object.freeze({ id, label: id, rgb, cb, cr, u, v, u75: u * 0.75, v75: v * 0.75, angleDeg });
}

export const BT709_VECTORSCOPE_TARGETS: readonly VectorscopeColorTarget[] = Object.freeze([
  makeTarget("R", [1, 0, 0]),
  makeTarget("Mg", [1, 0, 1]),
  makeTarget("B", [0, 0, 1]),
  makeTarget("Cy", [0, 1, 1]),
  makeTarget("G", [0, 1, 0]),
  makeTarget("Yl", [1, 1, 0]),
]);

export function classifySkinToneHint(
  meanAngleDeg: number | null,
  skinCoveragePct: number
): VectorscopeSkinToneHint {
  if (meanAngleDeg === null || !Number.isFinite(meanAngleDeg) || skinCoveragePct < 2) {
    return { status: "none", message: "No skin tones detected", meanAngleDeg: null, skinCoveragePct };
  }
  if (meanAngleDeg > 130) {
    return { status: "green-cast", message: "Skin tones lean green — try +Tint", meanAngleDeg, skinCoveragePct };
  }
  if (meanAngleDeg < 116) {
    return { status: "magenta-cast", message: "Skin tones lean magenta — try -Tint", meanAngleDeg, skinCoveragePct };
  }
  return { status: "aligned", message: "Skin tones aligned on I-line", meanAngleDeg, skinCoveragePct };
}

export function computeVectorscopeData(
  rgba: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number
): VectorscopeData {
  const gridSize = VECTORSCOPE_GRID_SIZE;
  const density = new Uint32Array(gridSize * gridSize);
  const totalPixels = Math.max(0, width | 0) * Math.max(0, height | 0);
  if (totalPixels <= 0 || rgba.length < 4) {
    return { gridSize, density, maxDensity: 0, sampledPixels: 0, skinToneHint: classifySkinToneHint(null, 0) };
  }

  const maxPixels = Math.min(totalPixels, rgba.length >> 2);
  const stride = maxPixels > 30_000 ? Math.max(1, Math.floor(maxPixels / 19_200)) : 1;
  const maxIdx = gridSize - 1, halfScale = maxIdx * 0.5;
  let maxDensity = 0, sampledPixels = 0, skinCount = 0, skinSumU = 0, skinSumV = 0;

  for (let p = 0; p < maxPixels; p += stride) {
    const off = p << 2;
    const r = rgba[off], g = rgba[off + 1], b = rgba[off + 2];
    const u = U_R * r + U_G * g + U_B * b;
    const v = V_R * r + V_G * g + V_B * b;

    let gx = ((u + 1.0) * halfScale + 0.5) | 0;
    let gy = ((1.0 - v) * halfScale + 0.5) | 0;
    if (gx < 0) gx = 0; else if (gx > maxIdx) gx = maxIdx;
    if (gy < 0) gy = 0; else if (gy > maxIdx) gy = maxIdx;

    const idx = gy * gridSize + gx;
    const next = density[idx] + 1;
    density[idx] = next;
    if (next > maxDensity) maxDensity = next;
    sampledPixels += 1;

    if (u < 0 && v > 0) {
      const negU = -u;
      if (v >= negU * TAN_30 && v <= negU * TAN_85) {
        const c2 = u * u + v * v;
        if (c2 >= 0.0064 && c2 <= 0.3025) {
          const y = Y_R * r + Y_G * g + Y_B * b;
          if (y >= 0.15 && y <= 0.85) {
            skinCount += 1;
            skinSumU += u;
            skinSumV += v;
          }
        }
      }
    }
  }

  const skinCoveragePct = sampledPixels > 0 ? (skinCount / sampledPixels) * 100 : 0;
  const meanAngleDeg = skinCount > 0 ? Math.atan2(skinSumV, skinSumU) * RAD_TO_DEG : null;
  return {
    gridSize,
    density,
    maxDensity,
    sampledPixels,
    skinToneHint: classifySkinToneHint(meanAngleDeg, skinCoveragePct),
  };
}
