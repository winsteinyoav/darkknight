import { U8_TO_F32, clamp01, smoothstep } from "./luts";

// ============================================================================
// Resolution-Normalized Spatial Radii & Grain Cell Size (WebGL2 / TS / Rust)
// ============================================================================

export function getClarityRadius(width: number, height: number): number {
  return Math.max(1, Math.min(8, Math.round(0.002 * Math.max(width, height))));
}

export function getTextureRadii(width: number, height: number): [number, number] {
  const longEdge = Math.max(width, height);
  return [
    Math.max(1, Math.round(0.0012 * longEdge)),
    Math.max(2, Math.round(0.0036 * longEdge)),
  ];
}

export function getSharpnessRadius(width: number, height: number): number {
  return Math.max(1, Math.round(0.001 * Math.max(width, height)));
}

export function getGrainCellSize(
  width: number,
  height: number,
  grainSize = 0
): number {
  const resScale = Math.max(1.0, Math.round(Math.max(width, height) / 1000.0));
  const userScale = grainSize > 1e-4 ? 1.0 + grainSize / 25.0 : 1.0;
  return resScale * userScale;
}

/**
 * Deepening Sprint D1 — Point-Star & Micro-Edge Protector (CPU Fallback Parity).
 * Mirrors `computeStarEdgeProtect` in `spatialPassHelpers.glsl.ts` verbatim:
 *   - Outer `r=2` ring (8 neighbors) avoids self-contamination on 2x2 stars.
 *   - Pre-smoothed 3x3 Sobel luminance gradient suppresses false noise edges in
 *     high-ISO dark sky while locking onto real rooflines & architectural edges.
 */
export function computeStarEdgeProtection(
  lumBuf: Float32Array,
  x: number,
  y: number,
  outW: number,
  outH: number,
  startX: number,
  rad: number,
  detailNorm: number
): number {
  const maxX = outW - 1;
  const maxY = outH - 1;
  const lumC = lumBuf[y * outW + x];
  const r2 = rad * 2;

  const xL1 = x - rad >= startX ? x - rad : startX;
  const xR1 = x + rad <= maxX ? x + rad : maxX;
  const yU1 = y - rad >= 0 ? y - rad : 0;
  const yD1 = y + rad <= maxY ? y + rad : maxY;

  const xL2 = x - r2 >= startX ? x - r2 : startX;
  const xR2 = x + r2 <= maxX ? x + r2 : maxX;
  const yU2 = y - r2 >= 0 ? y - r2 : 0;
  const yD2 = y + r2 <= maxY ? y + r2 : maxY;

  const row0 = y * outW;
  const rowU1 = yU1 * outW;
  const rowD1 = yD1 * outW;
  const rowU2 = yU2 * outW;
  const rowD2 = yD2 * outW;

  const r2L = lumBuf[row0 + xL2];
  const r2R = lumBuf[row0 + xR2];
  const r2U = lumBuf[rowU2 + x];
  const r2D = lumBuf[rowD2 + x];
  const r2TL = lumBuf[rowU2 + xL2];
  const r2TR = lumBuf[rowU2 + xR2];
  const r2BL = lumBuf[rowD2 + xL2];
  const r2BR = lumBuf[rowD2 + xR2];
  const ringMean = 0.125 * (r2L + r2R + r2U + r2D + r2TL + r2TR + r2BL + r2BR);

  const peakExcess = lumC - ringMean;
  const starMask =
    lumC > 0.30 && peakExcess > 0.15 ? smoothstep(0.15, 0.35, peakExcess) : 0.0;

  const sL = 0.5 * (lumBuf[row0 + xL1] + r2L);
  const sR = 0.5 * (lumBuf[row0 + xR1] + r2R);
  const sU = 0.5 * (lumBuf[rowU1 + x] + r2U);
  const sD = 0.5 * (lumBuf[rowD1 + x] + r2D);
  const sTL = 0.5 * (lumBuf[rowU1 + xL1] + r2TL);
  const sTR = 0.5 * (lumBuf[rowU1 + xR1] + r2TR);
  const sBL = 0.5 * (lumBuf[rowD1 + xL1] + r2BL);
  const sBR = 0.5 * (lumBuf[rowD1 + xR1] + r2BR);

  const gx = (-sTL - 2.0 * sL - sBL) + (sTR + 2.0 * sR + sBR);
  const gy = (-sTL - 2.0 * sU - sTR) + (sBL + 2.0 * sD + sBR);
  const grad = 0.25 * Math.sqrt(gx * gx + gy * gy);
  const edgeMask = smoothstep(0.18 - 0.10 * detailNorm, 0.42 - 0.15 * detailNorm, grad);

  const weightedEdge = edgeMask * (0.45 + 0.55 * detailNorm);
  return clamp01(starMask > weightedEdge ? starMask : weightedEdge);
}

// ============================================================================
// Single-Pixel Helpers (Clarity, Texture, Vignette, Sharpness, Film Grain)
// ============================================================================

export function applyClarityToRgb(
  r: number,
  g: number,
  b: number,
  blurR: number,
  blurG: number,
  blurB: number,
  clarity: number
): [number, number, number] {
  const cr = clamp01(r), cg = clamp01(g), cb = clamp01(b);
  const cl = clarity / 100.0;
  if (Math.abs(cl) < 1e-6) return [cr, cg, cb];
  const lum = 0.2126 * cr + 0.7152 * cg + 0.0722 * cb;
  const gain = cl * 0.85 * (4.0 * lum * (1.0 - lum));
  return [
    clamp01(cr + (cr - blurR) * gain),
    clamp01(cg + (cg - blurG) * gain),
    clamp01(cb + (cb - blurB) * gain),
  ];
}

export function applyTextureToRgb(
  r: number, g: number, b: number,
  b1r: number, b1g: number, b1b: number,
  b2r: number, b2g: number, b2b: number,
  texture: number
): [number, number, number] {
  const cr = clamp01(r), cg = clamp01(g), cb = clamp01(b);
  if (Math.abs(texture) <= 1e-4) return [cr, cg, cb];
  const dL = Math.abs(0.2126 * (b1r - b2r) + 0.7152 * (b1g - b2g) + 0.0722 * (b1b - b2b));
  const scale = (texture / 100.0) * 1.45 * Math.exp(-((dL / 0.22) * (dL / 0.22)));
  const bpR = Math.max(-0.18, Math.min(0.18, b1r - b2r));
  const bpG = Math.max(-0.18, Math.min(0.18, b1g - b2g));
  const bpB = Math.max(-0.18, Math.min(0.18, b1b - b2b));
  return [clamp01(cr + bpR * scale), clamp01(cg + bpG * scale), clamp01(cb + bpB * scale)];
}

export function applyVignetteToRgb(
  r: number,
  g: number,
  b: number,
  u: number,
  v: number,
  vignette: number
): [number, number, number] {
  const cr = clamp01(r), cg = clamp01(g), cb = clamp01(b);
  if (Math.abs(vignette) < 1e-4) return [cr, cg, cb];
  const vig = vignette / 100.0;
  const dx = (u - 0.5) * 2.0, dy = (v - 0.5) * 2.0;
  const vigMask = smoothstep(0.45, 1.42, Math.sqrt(dx * dx + dy * dy));
  if (vig < 0) {
    const mult = 1.0 + vig * 0.85 * vigMask;
    return [clamp01(cr * mult), clamp01(cg * mult), clamp01(cb * mult)];
  }
  const amt = vig * 0.65 * vigMask;
  return [
    clamp01(cr + (1.0 - cr) * amt),
    clamp01(cg + (1.0 - cg) * amt),
    clamp01(cb + (1.0 - cb) * amt),
  ];
}

export function applyUnsharpMaskChannel(
  center: number,
  blur1px: number,
  sharpness: number
): number {
  const c = clamp01(center);
  const s = Number.isFinite(sharpness) ? Math.max(0, Math.min(100, sharpness)) : 0;
  if (s <= 1e-6) return c;
  const b = clamp01(blur1px);
  return clamp01(c + (c - b) * (s / 100.0) * 1.2);
}

export function applyUnsharpMaskRgb(
  r: number,
  g: number,
  b: number,
  blurR: number,
  blurG: number,
  blurB: number,
  sharpness: number
): [number, number, number] {
  return [
    applyUnsharpMaskChannel(r, blurR, sharpness),
    applyUnsharpMaskChannel(g, blurG, sharpness),
    applyUnsharpMaskChannel(b, blurB, sharpness),
  ];
}

export function applyUnsharpMaskBuffer(
  srcRgba: Uint8ClampedArray,
  width: number,
  height: number,
  sharpness: number
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(srcRgba.length);
  const s = Number.isFinite(sharpness) ? Math.max(0, Math.min(100, sharpness)) : 0;
  if (s <= 1e-6 || width <= 0 || height <= 0) {
    out.set(srcRgba);
    return out;
  }
  const gain = (s / 100.0) * 1.2;
  const rad = getSharpnessRadius(width, height);
  const maxX = width - 1, maxY = height - 1;
  const invBlur = 1.0 / (4.0 * 255.0);

  for (let y = 0; y < height; y++) {
    const rowOff = y * width;
    const rowUpOff = (y > rad ? y - rad : 0) * width;
    const rowDnOff = (y + rad < maxY ? y + rad : maxY) * width;
    for (let x = 0; x < width; x++) {
      const idx = (rowOff + x) << 2;
      const idxL = (rowOff + (x > rad ? x - rad : 0)) << 2;
      const idxR = (rowOff + (x + rad < maxX ? x + rad : maxX)) << 2;
      const idxU = (rowUpOff + x) << 2;
      const idxD = (rowDnOff + x) << 2;
      const cR = U8_TO_F32[srcRgba[idx]];
      const cG = U8_TO_F32[srcRgba[idx + 1]];
      const cB = U8_TO_F32[srcRgba[idx + 2]];
      const bR = (srcRgba[idxL] + srcRgba[idxR] + srcRgba[idxU] + srcRgba[idxD]) * invBlur;
      const bG = (srcRgba[idxL + 1] + srcRgba[idxR + 1] + srcRgba[idxU + 1] + srcRgba[idxD + 1]) * invBlur;
      const bB = (srcRgba[idxL + 2] + srcRgba[idxR + 2] + srcRgba[idxU + 2] + srcRgba[idxD + 2]) * invBlur;
      out[idx] = (clamp01(cR + (cR - bR) * gain) * 255 + 0.5) | 0;
      out[idx + 1] = (clamp01(cG + (cG - bG) * gain) * 255 + 0.5) | 0;
      out[idx + 2] = (clamp01(cB + (cB - bB) * gain) * 255 + 0.5) | 0;
      out[idx + 3] = srcRgba[idx + 3];
    }
  }
  return out;
}

export function deterministicGrainNoise(px: number, py: number): number {
  const gx = px > 0 ? Math.floor(px) >>> 0 : 0;
  const gy = py > 0 ? Math.floor(py) >>> 0 : 0;
  let h = (Math.imul(gx, 374761393) + Math.imul(gy, 668265263)) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177) >>> 0;
  h = (h ^ (h >>> 16)) >>> 0;
  return ((h & 0x00ffffff) / 16777216.0) * 2.0 - 1.0;
}

export function applyGrainToRgb(
  r: number,
  g: number,
  b: number,
  px: number,
  py: number,
  grainAmount: number,
  grainSize = 0
): [number, number, number] {
  const cr = clamp01(r), cg = clamp01(g), cb = clamp01(b);
  if (grainAmount <= 1e-4) return [cr, cg, cb];
  const cell = grainSize > 1e-4 ? 1.0 + grainSize / 25.0 : 1.0;
  const gx = cell > 1.0 ? Math.floor(px / cell) : px;
  const gy = cell > 1.0 ? Math.floor(py / cell) : py;
  const n = deterministicGrainNoise(gx, gy);
  const lum = 0.2126 * cr + 0.7152 * cg + 0.0722 * cb;
  const delta = n * (grainAmount / 100.0) * 0.14 * (0.35 + 0.65 * (4.0 * lum * (1.0 - lum)));
  return [clamp01(cr + delta), clamp01(cg + delta), clamp01(cb + delta)];
}
