import {
  CropAspectPreset,
  EditSettings,
  RotationDegrees,
  normalizeEditSettings,
} from "../../types/darkknight";
import { U8_TO_F32, clamp01, smoothstep } from "./luts";
import { CropRect } from "./types";
import {
  applyLensVignetteOpticalPixel,
  applyLensVignettePolyPixel,
  computeEffectiveLensUniforms,
  computeLensAutoScale,
  evalLateralTcaScale,
  greenFringeExcess,
  isNonIdentityTca,
  purpleFringeExcess,
  warpLensUvOptical,
} from "../lensWatermarkMath";

export {
  applyLensVignetteOpticalPixel,
  applyLensVignettePolyPixel,
  computeLensAutoScale,
  evalLateralTcaScale,
  warpLensUvOptical,
};

// ============================================================================
// Stage A — Geometry Helpers (Rotate -> Flip -> Straighten -> Crop)
// ============================================================================

export function getRotatedDimensions(
  srcW: number,
  srcH: number,
  rotation: RotationDegrees
): { width: number; height: number } {
  if (rotation === 90 || rotation === 270) {
    return { width: srcH, height: srcW };
  }
  return { width: srcW, height: srcH };
}

export function getOutputDimensions(
  srcW: number,
  srcH: number,
  rawEdits: EditSettings,
  applyCrop = true
): { width: number; height: number; rotWidth: number; rotHeight: number } {
  const edits = normalizeEditSettings(rawEdits);
  const { width: rotWidth, height: rotHeight } = getRotatedDimensions(
    srcW,
    srcH,
    edits.rotation
  );
  if (!applyCrop) {
    return { width: rotWidth, height: rotHeight, rotWidth, rotHeight };
  }
  const width = Math.max(1, Math.round(rotWidth * edits.cropW));
  const height = Math.max(1, Math.round(rotHeight * edits.cropH));
  return { width, height, rotWidth, rotHeight };
}

export function getStraightenScale(
  straightenDeg: number,
  rotW: number,
  rotH: number
): number {
  const absRad = Math.abs(straightenDeg) * (Math.PI / 180.0);
  if (absRad < 1e-7) return 1.0;
  const aspect = rotH > 0 ? rotW / rotH : 1.0;
  const maxRatio = Math.max(aspect, 1.0 / Math.max(aspect, 1e-6));
  return Math.cos(absRad) + Math.sin(absRad) * maxRatio;
}

export function mapOutputUvToSourceUv(
  uOut: number,
  vOut: number,
  srcW: number,
  srcH: number,
  edits: EditSettings,
  applyCrop = true
): [number, number] {
  let u = applyCrop ? edits.cropX + uOut * edits.cropW : uOut;
  let v = applyCrop ? edits.cropY + vOut * edits.cropH : vOut;

  if (
    Math.abs(edits.perspectiveVertical) > 1e-4 ||
    Math.abs(edits.perspectiveHorizontal) > 1e-4
  ) {
    const kv = (edits.perspectiveVertical / 100.0) * 0.45;
    const kh = (edits.perspectiveHorizontal / 100.0) * 0.45;
    const s = 1.0 / (1.0 + 0.5 * (Math.abs(kv) + Math.abs(kh)));
    const px = (u - 0.5) * s;
    const py = (v - 0.5) * s;
    const denom = 1.0 + kv * py + kh * px;
    u = clamp01(px / denom + 0.5);
    v = clamp01(py / denom + 0.5);
  }

  if (Math.abs(edits.straighten) > 1e-4) {
    const { width: rotW, height: rotH } = getRotatedDimensions(
      srcW,
      srcH,
      edits.rotation
    );
    const aspect = rotH > 0 ? rotW / rotH : 1.0;
    const rad = (edits.straighten * Math.PI) / 180.0;
    const cosR = Math.cos(rad);
    const sinR = Math.sin(rad);
    const scale = getStraightenScale(edits.straighten, rotW, rotH);

    const dx = (u - 0.5) * aspect;
    const dy = v - 0.5;
    const rx = (dx * cosR + dy * sinR) / scale;
    const ry = (-dx * sinR + dy * cosR) / scale;
    u = rx / aspect + 0.5;
    v = ry + 0.5;
  }

  if (edits.flipH) u = 1.0 - u;
  if (edits.flipV) v = 1.0 - v;

  let srcU = u;
  let srcV = v;
  if (edits.rotation === 90) {
    srcU = v;
    srcV = 1.0 - u;
  } else if (edits.rotation === 180) {
    srcU = 1.0 - u;
    srcV = 1.0 - v;
  } else if (edits.rotation === 270) {
    srcU = 1.0 - v;
    srcV = u;
  }

  return [clamp01(srcU), clamp01(srcV)];
}

// ============================================================================
// Stage A.2 — Sprint 6 Optical Lens Corrections (Distortion, Vignette, Defringe)
// ============================================================================

export function warpLensDistortionUv(
  u: number,
  v: number,
  lensDistortion: number
): [number, number] {
  if (Math.abs(lensDistortion) <= 1e-4) {
    return [clamp01(u), clamp01(v)];
  }
  const px = (u - 0.5) * 2.0;
  const py = (v - 0.5) * 2.0;
  const r2 = px * px + py * py;
  const k = (lensDistortion / 100.0) * 0.25;
  const scale = k < 0 ? 1.0 / (1.0 + k * 2.0) : 1.0;
  const mult = (1.0 + k * r2) * scale;
  return [clamp01(px * mult * 0.5 + 0.5), clamp01(py * mult * 0.5 + 0.5)];
}

export function applyLensVignetteToRgb(
  r: number,
  g: number,
  b: number,
  srcU: number,
  srcV: number,
  lensVignette: number
): [number, number, number] {
  const cr = clamp01(r);
  const cg = clamp01(g);
  const cb = clamp01(b);
  if (Math.abs(lensVignette) <= 1e-4) {
    return [cr, cg, cb];
  }
  const px = (srcU - 0.5) * 2.0;
  const py = (srcV - 0.5) * 2.0;
  const r2 = px * px + py * py;
  const radial = clamp01(r2 * 0.5);
  const gain = Math.max(0.1, 1.0 + (lensVignette / 100.0) * 0.65 * radial);
  return [clamp01(cr * gain), clamp01(cg * gain), clamp01(cb * gain)];
}

export function applyLensDefringeToRgb(
  r: number,
  g: number,
  b: number,
  lensDefringe: number
): [number, number, number] {
  const cr = clamp01(r);
  const cg = clamp01(g);
  const cb = clamp01(b);
  if (lensDefringe <= 1e-4) {
    return [cr, cg, cb];
  }
  const minRB = cr < cb ? cr : cb;
  const fringe = clamp01(minRB - cg);
  if (fringe <= 1e-4) {
    return [cr, cg, cb];
  }
  const lum = 0.2126 * cr + 0.7152 * cg + 0.0722 * cb;
  const desatAmt = clamp01(fringe * 3.5 * (lensDefringe / 100.0));
  return [
    clamp01(cr + (lum - cr) * desatAmt),
    clamp01(cg + (lum - cg) * desatAmt),
    clamp01(cb + (lum - cb) * desatAmt),
  ];
}

export function getDefringeRadius(width: number, height: number): number {
  return Math.max(1, Math.round(0.0015 * Math.max(width, height)));
}

/**
 * ARCH-049 & v0.84.0 Edge-Gated Split Purple & Green Optical Defringe (`processVersion >= 2`).
 * Strictly gates desaturation to high-contrast edges so flat purple/green subjects
 * retain >= 95% chroma while backlit edge fringes lose >= 80% chroma.
 */
export function applyEdgeGatedDefringeToRgb(
  r: number,
  g: number,
  b: number,
  edgeContrast: number,
  lensDefringe: number,
  lensDefringeGreen = 0
): [number, number, number] {
  const cr = clamp01(r), cg = clamp01(g), cb = clamp01(b);
  const pAmt = lensDefringe > 1e-4 ? lensDefringe / 100.0 : 0.0;
  const gAmt = lensDefringeGreen > 1e-4 ? lensDefringeGreen / 100.0 : 0.0;
  if (pAmt <= 1e-6 && gAmt <= 1e-6) return [cr, cg, cb];
  const edgeGate = smoothstep(0.08, 0.28, edgeContrast > 0 ? edgeContrast : 0);
  if (edgeGate <= 1e-6) return [cr, cg, cb];
  const purpleFringe = purpleFringeExcess(cr, cg, cb);
  const greenFringe = greenFringeExcess(cr, cg, cb);
  const pDesat = purpleFringe * 4.0 * pAmt * edgeGate;
  const gDesat = greenFringe * 4.0 * gAmt * edgeGate;
  const desatAmt = clamp01(pDesat > gDesat ? pDesat : gDesat);
  if (desatAmt <= 1e-6) return [cr, cg, cb];
  const lum = 0.2126 * cr + 0.7152 * cg + 0.0722 * cb;
  return [
    clamp01(cr + (lum - cr) * desatAmt),
    clamp01(cg + (lum - cg) * desatAmt),
    clamp01(cb + (lum - cb) * desatAmt),
  ];
}

export function getAspectPresetRatio(
  preset: CropAspectPreset,
  frameW: number,
  frameH: number
): number | null {
  switch (preset) {
    case "free":
      return null;
    case "original":
      return frameH > 0 ? frameW / frameH : 1;
    case "1:1":
      return 1;
    case "4:3":
      return 4 / 3;
    case "3:2":
      return 3 / 2;
    case "16:9":
      return 16 / 9;
    case "4:5":
      return 4 / 5;
  }
}

export function computeAspectCropRect(
  preset: CropAspectPreset,
  frameW: number,
  frameH: number
): CropRect {
  const targetRatio = getAspectPresetRatio(preset, frameW, frameH);
  if (targetRatio === null || frameW <= 0 || frameH <= 0) {
    return { cropX: 0, cropY: 0, cropW: 1, cropH: 1 };
  }

  const frameAspect = frameW / frameH;
  const normRatio = targetRatio / frameAspect;

  let cropW: number;
  let cropH: number;
  if (normRatio >= 1.0) {
    cropW = 1.0;
    cropH = Math.max(0.05, Math.min(1.0, 1.0 / normRatio));
  } else {
    cropH = 1.0;
    cropW = Math.max(0.05, Math.min(1.0, normRatio));
  }

  const cropX = Math.max(0, (1.0 - cropW) / 2.0);
  const cropY = Math.max(0, (1.0 - cropH) / 2.0);

  return {
    cropX: Math.round(cropX * 1_000_000) / 1_000_000,
    cropY: Math.round(cropY * 1_000_000) / 1_000_000,
    cropW: Math.round(cropW * 1_000_000) / 1_000_000,
    cropH: Math.round(cropH * 1_000_000) / 1_000_000,
  };
}

// ============================================================================
// Full-Frame Stage A + A.2 Buffer Loader (Geometry + Optical Lens Corrections)
// ============================================================================

function sampleBilinearChannel(
  src: Uint8ClampedArray,
  srcW: number,
  srcWMinus1: number,
  srcHMinus1: number,
  tu: number,
  tv: number,
  ch: number
): number {
  const fx = tu * srcWMinus1;
  const fy = tv * srcHMinus1;
  const x0 = fx | 0;
  const y0 = fy | 0;
  const x1 = x0 < srcWMinus1 ? x0 + 1 : srcWMinus1;
  const y1 = y0 < srcHMinus1 ? y0 + 1 : srcHMinus1;
  const tx = fx - x0;
  const ty = fy - y0;
  const itx = 1.0 - tx;
  const ity = 1.0 - ty;
  const idx00 = ((y0 * srcW + x0) << 2) + ch;
  const idx10 = ((y0 * srcW + x1) << 2) + ch;
  const idx01 = ((y1 * srcW + x0) << 2) + ch;
  const idx11 = ((y1 * srcW + x1) << 2) + ch;
  return (
    (src[idx00] * itx * ity +
      src[idx10] * tx * ity +
      src[idx01] * itx * ty +
      src[idx11] * tx * ty) *
    (1.0 / 255.0)
  );
}

/**
 * Sprint 2 (v0.82.0): Single-pass 16-tap Catmull-Rom cubic spline channel sampler (B=0, C=0.5)
 * with gentle anti-ringing 2x2 neighborhood overshoot clamp (+/- 0.04).
 * Exact CPU parity mirror of `sampleImageCatmullRom` in `colorPassHelpers.glsl.ts`.
 */
export function sampleCatmullRomChannel(
  src: Uint8ClampedArray,
  srcW: number,
  srcWMinus1: number,
  srcHMinus1: number,
  tu: number,
  tv: number,
  ch: number
): number {
  const fx = clamp01(tu) * srcWMinus1;
  const fy = clamp01(tv) * srcHMinus1;
  const x1 = fx | 0;
  const y1 = fy | 0;
  const tx = fx - x1;
  const ty = fy - y1;

  const tx2 = tx * tx;
  const tx3 = tx2 * tx;
  const wx0 = -0.5 * tx3 + tx2 - 0.5 * tx;
  const wx1 = 1.5 * tx3 - 2.5 * tx2 + 1.0;
  const wx2 = -1.5 * tx3 + 2.0 * tx2 + 0.5 * tx;
  const wx3 = 0.5 * tx3 - 0.5 * tx2;

  const ty2 = ty * ty;
  const ty3 = ty2 * ty;
  const wy0 = -0.5 * ty3 + ty2 - 0.5 * ty;
  const wy1 = 1.5 * ty3 - 2.5 * ty2 + 1.0;
  const wy2 = -1.5 * ty3 + 2.0 * ty2 + 0.5 * ty;
  const wy3 = 0.5 * ty3 - 0.5 * ty2;

  const ix0 = x1 > 0 ? x1 - 1 : 0;
  const ix1 = x1 < srcWMinus1 ? x1 : srcWMinus1;
  const ix2 = x1 + 1 < srcWMinus1 ? x1 + 1 : srcWMinus1;
  const ix3 = x1 + 2 < srcWMinus1 ? x1 + 2 : srcWMinus1;

  const iy0 = y1 > 0 ? y1 - 1 : 0;
  const iy1 = y1 < srcHMinus1 ? y1 : srcHMinus1;
  const iy2 = y1 + 1 < srcHMinus1 ? y1 + 1 : srcHMinus1;
  const iy3 = y1 + 2 < srcHMinus1 ? y1 + 2 : srcHMinus1;

  const row0 = iy0 * srcW;
  const row1 = iy1 * srcW;
  const row2 = iy2 * srcW;
  const row3 = iy3 * srcW;

  const c11 = src[((row1 + ix1) << 2) + ch];
  const c21 = src[((row1 + ix2) << 2) + ch];
  const c12 = src[((row2 + ix1) << 2) + ch];
  const c22 = src[((row2 + ix2) << 2) + ch];

  const r0 =
    src[((row0 + ix0) << 2) + ch] * wx0 +
    src[((row0 + ix1) << 2) + ch] * wx1 +
    src[((row0 + ix2) << 2) + ch] * wx2 +
    src[((row0 + ix3) << 2) + ch] * wx3;
  const r1 =
    src[((row1 + ix0) << 2) + ch] * wx0 +
    c11 * wx1 +
    c21 * wx2 +
    src[((row1 + ix3) << 2) + ch] * wx3;
  const r2 =
    src[((row2 + ix0) << 2) + ch] * wx0 +
    c12 * wx1 +
    c22 * wx2 +
    src[((row2 + ix3) << 2) + ch] * wx3;
  const r3 =
    src[((row3 + ix0) << 2) + ch] * wx0 +
    src[((row3 + ix1) << 2) + ch] * wx1 +
    src[((row3 + ix2) << 2) + ch] * wx2 +
    src[((row3 + ix3) << 2) + ch] * wx3;

  const inv255 = 1.0 / 255.0;
  const cubic = (r0 * wy0 + r1 * wy1 + r2 * wy2 + r3 * wy3) * inv255;

  let min2 = c11 < c21 ? c11 : c21;
  const min2b = c12 < c22 ? c12 : c22;
  if (min2b < min2) min2 = min2b;
  let max2 = c11 > c21 ? c11 : c21;
  const max2b = c12 > c22 ? c12 : c22;
  if (max2b > max2) max2 = max2b;

  const lo = Math.max(0.0, min2 * inv255 - 0.04);
  const hi = Math.min(1.0, max2 * inv255 + 0.04);
  return cubic < lo ? lo : cubic > hi ? hi : cubic;
}

/**
 * Sprint 2 (v0.82.0): Exact 16-tap Catmull-Rom RGBA sampler returning normalized
 * `[r, g, b]` in `[0, 1]` (with +/- 0.04 anti-ringing clamp) and bilinear `alpha` in `[0, 255]`.
 */
export function sampleCatmullRomRgba(
  src: Uint8ClampedArray,
  srcW: number,
  srcH: number,
  tu: number,
  tv: number
): [number, number, number, number] {
  const srcWMinus1 = Math.max(0, srcW - 1);
  const srcHMinus1 = Math.max(0, srcH - 1);
  const r = sampleCatmullRomChannel(src, srcW, srcWMinus1, srcHMinus1, tu, tv, 0);
  const g = sampleCatmullRomChannel(src, srcW, srcWMinus1, srcHMinus1, tu, tv, 1);
  const b = sampleCatmullRomChannel(src, srcW, srcWMinus1, srcHMinus1, tu, tv, 2);
  const a = Math.round(
    sampleBilinearChannel(src, srcW, srcWMinus1, srcHMinus1, clamp01(tu), clamp01(tv), 3) * 255
  );
  return [r, g, b, a];
}

/**
 * Unpacks source RGBA into normalized float RGB working buffer while applying
 * Stage A (Geometry) and Stage A.2 (Lens Distortion, CA, Vignette, Defringe).
 * Writes output alpha directly into `dst` (and optional `unclippedDst`).
 */
export function runGeometryAndLensStage(
  src: Uint8ClampedArray,
  srcW: number,
  srcH: number,
  rgbBuf: Float32Array,
  dst: Uint8ClampedArray,
  unclippedDst: Uint8ClampedArray | null,
  outW: number,
  outH: number,
  edits: EditSettings,
  applyCrop: boolean,
  showBefore: boolean,
  splitCol: number,
  hasGeometry: boolean
): void {
  const effLens = computeEffectiveLensUniforms(edits);
  const hasLensDistortion =
    !showBefore &&
    (Math.abs(effLens.lensDistortion) > 1e-4 || Math.abs(effLens.lensDistortionK2) > 1e-4);
  const hasLensCa =
    !showBefore &&
    (isNonIdentityTca(effLens.tcaRed) || isNonIdentityTca(effLens.tcaBlue));
  const hasLensDefringe =
    !showBefore && (effLens.lensDefringe > 1e-4 || effLens.lensDefringeGreen > 1e-4);
  const hasLegacyV1Defringe = !showBefore && effLens.lensDefringe > 1e-4 && edits.processVersion <= 1;
  const hasV2EdgeDefringe = hasLensDefringe && edits.processVersion >= 2;
  const hasLensVigPoly =
    !showBefore &&
    edits.processVersion >= 2 &&
    (Math.abs(effLens.lensVignettePoly[0]) > 1e-6 ||
      Math.abs(effLens.lensVignettePoly[1]) > 1e-6 ||
      Math.abs(effLens.lensVignettePoly[2]) > 1e-6);
  const hasLensVignette =
    !showBefore && (Math.abs(effLens.lensVignette) > 1e-4 || hasLensVigPoly);
  const hasLensWarp = hasLensDistortion || hasLensCa;
  const u8Lut = U8_TO_F32;

  // Fast 1:1 unpack when no geometry, lens warp, lens vignette, or defringe is active
  if (!hasGeometry && !hasLensWarp && !hasLensVignette && !hasLensDefringe) {
    const total = outW * outH;
    for (let i = 0; i < total; i++) {
      const s4 = i << 2;
      const d3 = i * 3;
      rgbBuf[d3] = u8Lut[src[s4]];
      rgbBuf[d3 + 1] = u8Lut[src[s4 + 1]];
      rgbBuf[d3 + 2] = u8Lut[src[s4 + 2]];
      const a = src[s4 + 3];
      dst[s4 + 3] = a;
      if (unclippedDst) unclippedDst[s4 + 3] = a;
    }
    return;
  }

  const srcAspect = srcH > 0 ? Math.max(srcW / srcH, 0.01) : 1.0;
  const invDiag = 1.0 / Math.sqrt(srcAspect * srcAspect + 1.0);
  const lensAx = srcAspect * invDiag;
  const lensAy = invDiag;
  const lensK1 = (effLens.lensDistortion / 100.0) * 0.30;
  const lensK2 = (effLens.lensDistortionK2 / 100.0) * 0.14;
  const lensScale =
    hasLensDistortion && edits.lensConstrainCrop
      ? computeLensAutoScale(srcAspect, effLens.lensDistortion, effLens.lensDistortionK2)
      : 1.0;
  const [tcaR0, tcaR1, tcaR2] = effLens.tcaRed;
  const [tcaB0, tcaB1, tcaB2] = effLens.tcaBlue;
  const [vigP1, vigP2, vigP3] = effLens.lensVignettePoly;
  const lensVigFactor = (effLens.lensVignette / 100.0) * 0.65;
  const lensDefringeFactor = (effLens.lensDefringe / 100.0) * 3.5;

  const hasPerspective =
    Math.abs(edits.perspectiveVertical) > 1e-4 ||
    Math.abs(edits.perspectiveHorizontal) > 1e-4;
  const perspKv = (edits.perspectiveVertical / 100.0) * 0.45;
  const perspKh = (edits.perspectiveHorizontal / 100.0) * 0.45;
  const perspScale = hasPerspective
    ? 1.0 / (1.0 + 0.5 * (Math.abs(perspKv) + Math.abs(perspKh)))
    : 1.0;

  const hasStraighten = Math.abs(edits.straighten) > 1e-4;
  let rotAspect = 1.0, invRotAspect = 1.0, strCos = 1.0, strSin = 0.0, invStrScale = 1.0;
  if (hasGeometry && hasStraighten) {
    const { width: rotW, height: rotH } = getRotatedDimensions(srcW, srcH, edits.rotation);
    rotAspect = rotH > 0 ? rotW / rotH : 1.0;
    invRotAspect = 1.0 / rotAspect;
    const rad = (edits.straighten * Math.PI) / 180.0;
    strCos = Math.cos(rad);
    strSin = Math.sin(rad);
    invStrScale = 1.0 / getStraightenScale(edits.straighten, rotW, rotH);
  }

  const rotDeg = edits.rotation, flipH = edits.flipH, flipV = edits.flipV;
  const cropX = edits.cropX, cropY = edits.cropY, cropW = edits.cropW, cropH = edits.cropH;
  const srcWMinus1 = srcW - 1, srcHMinus1 = srcH - 1;
  const invOutW = outW > 1 ? 1.0 / (outW - 1) : 0;
  const invOutH = outH > 1 ? 1.0 / (outH - 1) : 0;
  const inv255 = 1.0 / 255.0;
  const hasSplit = splitCol >= 0;

  for (let y = 0; y < outH; y++) {
    const vOut = outH > 1 ? y * invOutH : 0.5;
    const rowOff = y * outW;
    for (let x = 0; x < outW; x++) {
      const pxIdx = rowOff + x;
      const dstIdx = pxIdx << 2;
      const c3 = pxIdx * 3;
      const isBefore = showBefore || (hasSplit && x < splitCol);

      const uOut = outW > 1 ? x * invOutW : 0.5;
      let u = applyCrop ? cropX + uOut * cropW : uOut;
      let v = applyCrop ? cropY + vOut * cropH : vOut;
      if (hasPerspective) {
        const px = (u - 0.5) * perspScale;
        const py = (v - 0.5) * perspScale;
        const denom = 1.0 + perspKv * py + perspKh * px;
        u = clamp01(px / denom + 0.5);
        v = clamp01(py / denom + 0.5);
      }
      if (hasStraighten) {
        const dx = (u - 0.5) * rotAspect;
        const dy = v - 0.5;
        u = ((dx * strCos + dy * strSin) * invStrScale) * invRotAspect + 0.5;
        v = (-dx * strSin + dy * strCos) * invStrScale + 0.5;
      }
      if (flipH) u = 1.0 - u;
      if (flipV) v = 1.0 - v;
      let su = u, sv = v;
      if (rotDeg === 90) { su = v; sv = 1.0 - u; }
      else if (rotDeg === 180) { su = 1.0 - u; sv = 1.0 - v; }
      else if (rotDeg === 270) { su = 1.0 - v; sv = u; }
      const srcU = su < 0 ? 0 : su > 1 ? 1 : su;
      const srcV = sv < 0 ? 0 : sv > 1 ? 1 : sv;

      let r: number, g: number, b: number, srcA: number;
      let vigU = srcU, vigV = srcV;
      if (!hasGeometry && (!hasLensWarp || isBefore)) {
        r = u8Lut[src[dstIdx]];
        g = u8Lut[src[dstIdx + 1]];
        b = u8Lut[src[dstIdx + 2]];
        srcA = src[dstIdx + 3];
      } else {
        let sampleU = srcU, sampleV = srcV;
        if (!isBefore && hasLensDistortion) {
          const px = (srcU - 0.5) * 2.0 * lensAx;
          const py = (srcV - 0.5) * 2.0 * lensAy;
          const r2 = px * px + py * py;
          const mult = (1.0 + lensK1 * r2 + lensK2 * r2 * r2) * lensScale;
          sampleU = clamp01((srcU - 0.5) * mult + 0.5);
          sampleV = clamp01((srcV - 0.5) * mult + 0.5);
          vigU = sampleU;
          vigV = sampleV;
        }
        const useBicubic = hasStraighten || hasPerspective || (!isBefore && hasLensWarp);
        const fx = sampleU * srcWMinus1, fy = sampleV * srcHMinus1;
        const x0 = fx | 0, y0 = fy | 0;
        const x1 = x0 < srcWMinus1 ? x0 + 1 : srcWMinus1;
        const y1 = y0 < srcHMinus1 ? y0 + 1 : srcHMinus1;
        const tx = fx - x0, ty = fy - y0, itx = 1.0 - tx, ity = 1.0 - ty;
        const w00 = itx * ity, w10 = tx * ity, w01 = itx * ty, w11 = tx * ty;
        const i00 = (y0 * srcW + x0) << 2, i10 = (y0 * srcW + x1) << 2;
        const i01 = (y1 * srcW + x0) << 2, i11 = (y1 * srcW + x1) << 2;

        if (!isBefore && hasLensCa) {
          const tpx = (sampleU - 0.5) * 2.0 * lensAx;
          const tpy = (sampleV - 0.5) * 2.0 * lensAy;
          const rTca = Math.sqrt(tpx * tpx + tpy * tpy);
          const scaleR = evalLateralTcaScale(tcaR0, tcaR1, tcaR2, rTca);
          const scaleB = evalLateralTcaScale(tcaB0, tcaB1, tcaB2, rTca);
          r = sampleCatmullRomChannel(src, srcW, srcWMinus1, srcHMinus1, clamp01((sampleU - 0.5) * scaleR + 0.5), clamp01((sampleV - 0.5) * scaleR + 0.5), 0);
          g = sampleCatmullRomChannel(src, srcW, srcWMinus1, srcHMinus1, sampleU, sampleV, 1);
          b = sampleCatmullRomChannel(src, srcW, srcWMinus1, srcHMinus1, clamp01((sampleU - 0.5) * scaleB + 0.5), clamp01((sampleV - 0.5) * scaleB + 0.5), 2);
        } else if (useBicubic) {
          r = sampleCatmullRomChannel(src, srcW, srcWMinus1, srcHMinus1, sampleU, sampleV, 0);
          g = sampleCatmullRomChannel(src, srcW, srcWMinus1, srcHMinus1, sampleU, sampleV, 1);
          b = sampleCatmullRomChannel(src, srcW, srcWMinus1, srcHMinus1, sampleU, sampleV, 2);
        } else {
          r = (src[i00] * w00 + src[i10] * w10 + src[i01] * w01 + src[i11] * w11) * inv255;
          g = (src[i00 + 1] * w00 + src[i10 + 1] * w10 + src[i01 + 1] * w01 + src[i11 + 1] * w11) * inv255;
          b = (src[i00 + 2] * w00 + src[i10 + 2] * w10 + src[i01 + 2] * w01 + src[i11 + 2] * w11) * inv255;
        }
        srcA = (src[i00 + 3] * w00 + src[i10 + 3] * w10 + src[i01 + 3] * w01 + src[i11 + 3] * w11 + 0.5) | 0;
      }

      if (!isBefore && hasLensVignette) {
        if (hasLensVigPoly) {
          [r, g, b] = applyLensVignettePolyPixel(r, g, b, vigU, vigV, srcAspect, vigP1, vigP2, vigP3);
        } else if (edits.processVersion >= 2) {
          const lpx = (vigU - 0.5) * 2.0 * lensAx, lpy = (vigV - 0.5) * 2.0 * lensAy;
          const lr2 = Math.min(1.0, lpx * lpx + lpy * lpy);
          const falloff = 0.35 * lr2 + 0.65 * lr2 * lr2;
          const peak = r > g ? (r > b ? r : b) : (g > b ? g : b);
          const rolloff = lensVigFactor > 0 ? 1.0 - 0.65 * smoothstep(0.75, 0.98, peak) : 1.0;
          let gain = Math.max(0.1, 1.0 + lensVigFactor * falloff * rolloff);
          if (lensVigFactor > 0 && peak > 1e-6) {
            const boosted = peak * gain;
            if (boosted > 0.85) {
              const start = peak > 0.85 ? peak : 0.85;
              const m = Math.max(0.0, 1.0 - start);
              const u = boosted - start;
              gain = (m > 1e-6 ? start + (m * u) / (m + u) : start) / peak;
            }
          }
          r = clamp01(r * gain); g = clamp01(g * gain); b = clamp01(b * gain);
        } else {
          const lpx = (srcU - 0.5) * 2.0, lpy = (srcV - 0.5) * 2.0;
          const radial = Math.min(1.0, (lpx * lpx + lpy * lpy) * 0.5);
          const gain = Math.max(0.1, 1.0 + lensVigFactor * radial);
          r = clamp01(r * gain); g = clamp01(g * gain); b = clamp01(b * gain);
        }
      }
      if (!isBefore && hasLegacyV1Defringe) {
        const fringe = (r < b ? r : b) - g;
        if (fringe > 1e-4) {
          const lumF = 0.2126 * r + 0.7152 * g + 0.0722 * b;
          let desatAmt = (fringe > 1.0 ? 1.0 : fringe) * lensDefringeFactor;
          if (desatAmt > 1.0) desatAmt = 1.0;
          r += (lumF - r) * desatAmt;
          g += (lumF - g) * desatAmt;
          b += (lumF - b) * desatAmt;
        }
      }

      rgbBuf[c3] = r;
      rgbBuf[c3 + 1] = g;
      rgbBuf[c3 + 2] = b;
      dst[dstIdx + 3] = srcA;
      if (unclippedDst) unclippedDst[dstIdx + 3] = srcA;
    }
  }

  if (hasV2EdgeDefringe) {
    // v0.84.0: Compact +/-1..2px multi-pixel chromatic-gradient split Purple & Green defringe
    const total = outW * outH;
    const lumBuf = new Float32Array(total);
    const pBuf = new Float32Array(total);
    const gBuf = new Float32Array(total);
    for (let i = 0; i < total; i++) {
      const c3 = i * 3;
      const cr = rgbBuf[c3], cg = rgbBuf[c3 + 1], cb = rgbBuf[c3 + 2];
      lumBuf[i] = 0.2126 * cr + 0.7152 * cg + 0.0722 * cb;
      pBuf[i] = purpleFringeExcess(cr, cg, cb);
      gBuf[i] = greenFringeExcess(cr, cg, cb);
    }
    const maxX = outW - 1, maxY = outH - 1;
    const startX = hasSplit ? splitCol : 0;
    const purpleAmt = effLens.lensDefringe / 100.0;
    const greenAmt = effLens.lensDefringeGreen / 100.0;
    for (let y = 0; y < outH; y++) {
      const rowOff = y * outW;
      const rowN1 = (y > 0 ? y - 1 : 0) * outW;
      const rowS1 = (y < maxY ? y + 1 : maxY) * outW;
      const rowN2 = (y > 1 ? y - 2 : 0) * outW;
      const rowS2 = (y + 2 < maxY ? y + 2 : maxY) * outW;
      for (let x = startX; x < outW; x++) {
        const idx = rowOff + x;
        const pC = pBuf[idx];
        const gC = gBuf[idx];
        if ((purpleAmt <= 1e-6 || pC <= 1e-6) && (greenAmt <= 1e-6 || gC <= 1e-6)) continue;

        const xW1 = x > 0 ? x - 1 : 0;
        const xE1 = x < maxX ? x + 1 : maxX;
        const xW2 = x > 1 ? x - 2 : 0;
        const xE2 = x + 2 < maxX ? x + 2 : maxX;

        const lE1 = lumBuf[rowOff + xE1], lW1 = lumBuf[rowOff + xW1];
        const lN1 = lumBuf[rowN1 + x], lS1 = lumBuf[rowS1 + x];
        const lE2 = lumBuf[rowOff + xE2], lW2 = lumBuf[rowOff + xW2];
        const lN2 = lumBuf[rowN2 + x], lS2 = lumBuf[rowS2 + x];

        const dH1 = lE1 > lW1 ? lE1 - lW1 : lW1 - lE1;
        const dH2 = lE2 > lW2 ? lE2 - lW2 : lW2 - lE2;
        const dV1 = lN1 > lS1 ? lN1 - lS1 : lS1 - lN1;
        const dV2 = lN2 > lS2 ? lN2 - lS2 : lS2 - lN2;
        const dLumX = dH1 > dH2 ? dH1 : dH2;
        const dLumY = dV1 > dV2 ? dV1 : dV2;

        const maxLocalLum = Math.max(lE1, lW1, lN1, lS1, lE2, lW2, lN2, lS2);
        const brightGate = smoothstep(0.32, 0.58, maxLocalLum);
        if (brightGate <= 1e-6) continue;
        const edgeX = smoothstep(0.10, 0.30, dLumX);
        const edgeY = smoothstep(0.10, 0.30, dLumY);
        if (edgeX <= 1e-6 && edgeY <= 1e-6) continue;

        let desatAmt = 0.0;
        if (purpleAmt > 1e-6 && pC > 1e-6) {
          const pMaxX = pBuf[rowOff + xW2] > pBuf[rowOff + xE2] ? pBuf[rowOff + xW2] : pBuf[rowOff + xE2];
          const pMaxY = pBuf[rowN2 + x] > pBuf[rowS2 + x] ? pBuf[rowN2 + x] : pBuf[rowS2 + x];
          const pIsoX = clamp01((pC - pMaxX) / pC);
          const pIsoY = clamp01((pC - pMaxY) / pC);
          const pGateX = edgeX * smoothstep(0.25, 0.65, pIsoX);
          const pGateY = edgeY * smoothstep(0.25, 0.65, pIsoY);
          const pGate = (pGateX > pGateY ? pGateX : pGateY) * brightGate;
          const pDesat = pC * 4.0 * purpleAmt * pGate;
          if (pDesat > desatAmt) desatAmt = pDesat;
        }
        if (greenAmt > 1e-6 && gC > 1e-6) {
          const gMaxX = gBuf[rowOff + xW2] > gBuf[rowOff + xE2] ? gBuf[rowOff + xW2] : gBuf[rowOff + xE2];
          const gMaxY = gBuf[rowN2 + x] > gBuf[rowS2 + x] ? gBuf[rowN2 + x] : gBuf[rowS2 + x];
          const gIsoX = clamp01((gC - gMaxX) / gC);
          const gIsoY = clamp01((gC - gMaxY) / gC);
          const gGateX = edgeX * smoothstep(0.25, 0.65, gIsoX);
          const gGateY = edgeY * smoothstep(0.25, 0.65, gIsoY);
          const gGate = (gGateX > gGateY ? gGateX : gGateY) * brightGate;
          const gDesat = gC * 4.0 * greenAmt * gGate;
          if (gDesat > desatAmt) desatAmt = gDesat;
        }
        if (desatAmt <= 1e-6) continue;
        if (desatAmt > 1.0) desatAmt = 1.0;

        const c3 = idx * 3;
        const cr = rgbBuf[c3], cg = rgbBuf[c3 + 1], cb = rgbBuf[c3 + 2];
        const lumF = lumBuf[idx];
        rgbBuf[c3] = cr + (lumF - cr) * desatAmt;
        rgbBuf[c3 + 1] = cg + (lumF - cg) * desatAmt;
        rgbBuf[c3 + 2] = cb + (lumF - cb) * desatAmt;
      }
    }
  }
}
