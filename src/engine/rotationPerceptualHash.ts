/**
 * Multi-Channel Perceptual Similarity Engine (`v3`, `v0.76.0`).
 *
 * Exact TypeScript parity mirror of `src-tauri/src/imaging/rotation_hash.rs`.
 * Solves real-world handheld burst & retake clustering (roll tilt ±12°, framing shift ±15%,
 * micro-zoom ±10%, and minor subject pose/expression changes) while preventing false positives:
 * 1. Compact continuous descriptor: `16×16` Rec.709 luma + `6×6` spatial `(Cb, Cr)` chroma +
 *    2-ring radial chroma + entropy/aspect metadata.
 * 2. Symmetric half-transform factored `(dx, dy, θ, s)` alignment over a `12×12` probe using
 *    5 isotropic aspect-corrected pre-rotated `16×16` planes (`-6°, -3°, 0°, +3°, +6°`).
 * 3. Robust Truncated-L1 luma (`τ = 1.4`) + multi-scale soft-clamped directional gradients +
 *    aligned `4×4` spatial chroma + localized quadrant subject-swap guard + geometric prior.
 * 4. 3-Zone Temporal Policy (time-independent exact duplicates; time-bounded bursts when valid
 *    EXIF timestamps exist).
 */

export const BANK_ANGLES_DEG = [-6, -3, 0, 3, 6] as const;

/** Canonical symmetric cross-angle pairs `(idxA, idxB, relDegAbs)` covering `-12°..+12°` in `3°` steps. */
const CANONICAL_ANGLE_PAIRS: ReadonlyArray<readonly [number, number, number]> = [
  [2, 2, 0],
  [2, 3, 3],
  [3, 2, 3],
  [1, 3, 6],
  [3, 1, 6],
  [1, 4, 9],
  [4, 1, 9],
  [0, 4, 12],
  [4, 0, 12],
];

const RADIAL_CHROMA_BURST_VETO = 0.14;
const RADIAL_CHROMA_MISSING_TS_VETO = 0.12;
const RADIAL_CHROMA_BRACKET_VETO = 0.22;
const RADIAL_CHROMA_DUPLICATE_MAX = 0.06;
const RADIAL_CHROMA_BURST_BOOST_MAX = 0.08;
const SPATIAL_CHROMA_BURST_VETO = 0.13;
const SPATIAL_CHROMA_BRACKET_VETO = 0.20;
const SPATIAL_CHROMA_BAND_VETO = 0.18;
const SPATIAL_CHROMA_BAND_BRACKET_VETO = 0.28;
const SPATIAL_CHROMA_DUPLICATE_MAX = 0.07;
const SPATIAL_CHROMA_BURST_BOOST_MAX = 0.09;
const TOP_BOT_CHROMA_PREFILTER_VETO = 0.22;
const TOP_BOT_CHROMA_BRACKET_VETO = 0.30;
const MAX_ASPECT_RATIO_DIFF = 1.25;
const ACTION_BURST_WINDOW_MS = 3_000;
const EXPOSURE_BRACKET_WINDOW_MS = 5_000;
const EXPOSURE_BRACKET_MIN_LUMA_SHIFT = 18;
const EXPOSURE_BRACKET_MAX_EGRAD = 0.14;
const CONSECUTIVE_BURST_WINDOW_MS = 20_000;
const WORKING_MAX_EDGE = 64;

export interface RotationPerceptualFingerprint {
  /** `16×16` box-averaged Rec.709 sRGB luminance (`0..=255`). */
  y16: Uint8Array;
  /** `6×6` box-averaged `(Cb, Cr)` chroma interleaved (`i8`, scaled by `254`). */
  chroma6: Int8Array;
  /** Rotation-invariant 2-ring radial chroma: `[cbIn, crIn, cbOut, crOut, stdCb, stdCr]`. */
  radialChroma: Float32Array;
  aspectRatio: number;
  lumaStd: number;
  activeFraction: number;
  isLowEntropy: boolean;
}

export interface RotationMatchResult {
  /** Effective perceptual distance in `0..=64` (includes geometric prior & optional burst boost). */
  dist: number;
  /** Raw visual distance before temporal burst boost. */
  visualDist: number;
  /** Absolute relative tilt (degrees) of the winning cross-angle pair. */
  bestDeltaDeg: number;
  /** Rotation-invariant 2-ring radial chroma distance. */
  chromaDist: number;
  /** True only for near-exact zero-transform duplicates with tight chroma match. */
  isDuplicate: boolean;
  /** True when matched via byte-exact cryptographic/cloud `contentHash` short-circuit. */
  exactByteDuplicate?: boolean;
}

export interface AlignmentLimits {
  maxShiftCells: number;
  maxTiltDeg: number;
  allowZoom: boolean;
  zoomDelta: number;
  maxBurstGapMs: number;
  maxBurstSpanMs: number;
  colorSensitive: boolean;
}

export interface PreparedRotationBank {
  y16Bank: Float32Array[];
  y4Norm: Float32Array;
  chroma6F: Float32Array;
  topBotChroma: Float32Array;
  meanY: number;
  fp: RotationPerceptualFingerprint;
}

export function getAlignmentLimitsForThreshold(threshold: number): AlignmentLimits {
  if (threshold <= 4) {
    return {
      maxShiftCells: 0.5,
      maxTiltDeg: 3,
      allowZoom: false,
      zoomDelta: 0,
      maxBurstGapMs: 0,
      maxBurstSpanMs: 0,
      colorSensitive: true,
    };
  }
  if (threshold <= 6) {
    return {
      maxShiftCells: 1.25,
      maxTiltDeg: 6,
      allowZoom: true,
      zoomDelta: 0.05,
      maxBurstGapMs: 60_000,
      maxBurstSpanMs: 120_000,
      colorSensitive: true,
    };
  }
  if (threshold <= 10) {
    return {
      maxShiftCells: 2.4,
      maxTiltDeg: 12,
      allowZoom: true,
      zoomDelta: 0.07,
      maxBurstGapMs: 120_000,
      maxBurstSpanMs: 180_000,
      colorSensitive: true,
    };
  }
  return {
    maxShiftCells: 3.0,
    maxTiltDeg: 12,
    allowZoom: true,
    zoomDelta: 0.09,
    maxBurstGapMs: 600_000,
    maxBurstSpanMs: 600_000,
    colorSensitive: true,
  };
}

export function popcount32(v: number): number {
  let x = v >>> 0;
  x -= (x >>> 1) & 0x55555555;
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return (Math.imul((x + (x >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24) & 0x3f;
}

/** Matches Rust `f64::round()` (ties away from zero) for exact cross-platform quantization. */
function roundAway(x: number): number {
  return x < 0 ? -Math.floor(-x + 0.5) : Math.floor(x + 0.5);
}

function roundAwayI8(v: number): number {
  const scaled = Math.max(-127, Math.min(127, v * 254));
  return roundAway(scaled);
}

function sampleGridBilinear(grid: Float32Array, side: number, px: number, py: number): number {
  const maxC = side - 1;
  const cx = px < 0 ? 0 : px > maxC ? maxC : px;
  const cy = py < 0 ? 0 : py > maxC ? maxC : py;
  const x0 = cx | 0;
  const y0 = cy | 0;
  const x1 = x0 + 1 < side ? x0 + 1 : maxC;
  const y1 = y0 + 1 < side ? y0 + 1 : maxC;
  const fx = cx - x0;
  const fy = cy - y0;
  const r0 = y0 * side;
  const r1 = y1 * side;
  const top = grid[r0 + x0] + (grid[r0 + x1] - grid[r0 + x0]) * fx;
  const bot = grid[r1 + x0] + (grid[r1 + x1] - grid[r1 + x0]) * fx;
  return top + (bot - top) * fy;
}

function sampleChroma6Bilinear(
  chroma6: Float32Array,
  px: number,
  py: number
): [number, number] {
  const cx = px < 0 ? 0 : px > 5 ? 5 : px;
  const cy = py < 0 ? 0 : py > 5 ? 5 : py;
  const x0 = cx | 0;
  const y0 = cy | 0;
  const x1 = x0 + 1 < 6 ? x0 + 1 : 5;
  const y1 = y0 + 1 < 6 ? y0 + 1 : 5;
  const fx = cx - x0;
  const fy = cy - y0;
  const i00 = (y0 * 6 + x0) * 2;
  const i10 = (y0 * 6 + x1) * 2;
  const i01 = (y1 * 6 + x0) * 2;
  const i11 = (y1 * 6 + x1) * 2;
  const cbT = chroma6[i00] + (chroma6[i10] - chroma6[i00]) * fx;
  const cbB = chroma6[i01] + (chroma6[i11] - chroma6[i01]) * fx;
  const crT = chroma6[i00 + 1] + (chroma6[i10 + 1] - chroma6[i00 + 1]) * fx;
  const crB = chroma6[i01 + 1] + (chroma6[i11 + 1] - chroma6[i01 + 1]) * fx;
  return [cbT + (cbB - cbT) * fy, crT + (crB - crT) * fy];
}

function boxDownsampleRgbaToRgb(
  rgba: Uint8Array | Uint8ClampedArray,
  w: number,
  h: number
): { buf: Uint8Array; w: number; h: number } {
  const maxDim = Math.max(w, h);
  const tw = w >= h ? WORKING_MAX_EDGE : Math.max(4, Math.floor((w * WORKING_MAX_EDGE + (maxDim >> 1)) / maxDim));
  const th = w >= h ? Math.max(4, Math.floor((h * WORKING_MAX_EDGE + (maxDim >> 1)) / maxDim)) : WORKING_MAX_EDGE;
  const out = new Uint8Array(tw * th * 3);
  for (let gy = 0; gy < th; gy++) {
    const y0 = Math.floor((gy * h) / th);
    const y1 = Math.min(h, Math.max(y0 + 1, Math.floor(((gy + 1) * h) / th)));
    for (let gx = 0; gx < tw; gx++) {
      const x0 = Math.floor((gx * w) / tw);
      const x1 = Math.min(w, Math.max(x0 + 1, Math.floor(((gx + 1) * w) / tw)));
      let sr = 0, sg = 0, sb = 0, cnt = 0;
      for (let y = y0; y < y1; y++) {
        const row = y * w;
        for (let x = x0; x < x1; x++) {
          const o = (row + x) << 2;
          sr += rgba[o];
          sg += rgba[o + 1];
          sb += rgba[o + 2];
          cnt += 1;
        }
      }
      const d = (gy * tw + gx) * 3;
      const c = Math.max(1, cnt);
      out[d] = Math.floor((sr + (c >> 1)) / c);
      out[d + 1] = Math.floor((sg + (c >> 1)) / c);
      out[d + 2] = Math.floor((sb + (c >> 1)) / c);
    }
  }
  return { buf: out, w: tw, h: th };
}

/**
 * Extracts a `v3` multi-channel perceptual fingerprint (`16×16` luma + `6×6` spatial chroma +
 * 2-ring radial chroma + entropy/aspect metadata) from an RGBA buffer.
 */
export function computeRotationFingerprint(
  rgba: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
  aspectRatioOverride?: number
): RotationPerceptualFingerprint {
  const ow = Math.max(0, width | 0);
  const oh = Math.max(0, height | 0);
  const y16 = new Uint8Array(256);
  const chroma6 = new Int8Array(72);
  const radialChroma = new Float32Array(6);

  const origAr =
    typeof aspectRatioOverride === "number" && Number.isFinite(aspectRatioOverride) && aspectRatioOverride > 0
      ? aspectRatioOverride
      : ow > 0 && oh > 0
        ? ow / oh
        : 1;

  if (ow < 4 || oh < 4 || rgba.length < ow * oh * 4) {
    return {
      y16,
      chroma6,
      radialChroma,
      aspectRatio: origAr,
      lumaStd: 0,
      activeFraction: 0,
      isLowEntropy: true,
    };
  }

  let buf: Uint8Array | Uint8ClampedArray = rgba;
  let w = ow;
  let h = oh;
  let ch = 4;
  if (Math.max(ow, oh) > WORKING_MAX_EDGE) {
    const down = boxDownsampleRgbaToRgb(rgba, ow, oh);
    buf = down.buf;
    w = down.w;
    h = down.h;
    ch = 3;
  }

  const cx = (w - 1) * 0.5;
  const cy = (h - 1) * 0.5;
  const invCx = cx > 0 ? 1 / cx : 1;
  const invCy = cy > 0 ? 1 / cy : 1;
  const inv255 = 1 / 255;

  let cbInSum = 0, crInSum = 0, inCnt = 0;
  let cbOutSum = 0, crOutSum = 0, outCnt = 0;
  let cbAllSum = 0, crAllSum = 0, cbAllSq = 0, crAllSq = 0, allCnt = 0;

  for (let y = 0; y < h; y++) {
    const ny = (y - cy) * invCy;
    const ny2 = ny * ny;
    const rowOff = y * w;
    for (let x = 0; x < w; x++) {
      const nx = (x - cx) * invCx;
      const r2 = nx * nx + ny2;
      if (r2 <= 1.0) {
        const idx = (rowOff + x) * ch;
        const rn = buf[idx] * inv255;
        const gn = buf[idx + 1] * inv255;
        const bn = buf[idx + 2] * inv255;
        const cb = -0.168736 * rn - 0.331264 * gn + 0.5 * bn;
        const cr = 0.5 * rn - 0.418688 * gn - 0.081312 * bn;
        cbAllSum += cb;
        crAllSum += cr;
        cbAllSq += cb * cb;
        crAllSq += cr * cr;
        allCnt += 1;
        if (r2 <= 0.3025) {
          cbInSum += cb;
          crInSum += cr;
          inCnt += 1;
        } else {
          cbOutSum += cb;
          crOutSum += cr;
          outCnt += 1;
        }
      }
    }
  }

  if (inCnt > 0) {
    radialChroma[0] = cbInSum / inCnt;
    radialChroma[1] = crInSum / inCnt;
  }
  if (outCnt > 0) {
    radialChroma[2] = cbOutSum / outCnt;
    radialChroma[3] = crOutSum / outCnt;
  }
  if (allCnt > 0) {
    const mCb = cbAllSum / allCnt;
    const mCr = crAllSum / allCnt;
    radialChroma[4] = Math.sqrt(Math.max(0, cbAllSq / allCnt - mCb * mCb));
    radialChroma[5] = Math.sqrt(Math.max(0, crAllSq / allCnt - mCr * mCr));
  }
  for (let i = 0; i < 6; i++) {
    radialChroma[i] = roundAwayI8(radialChroma[i]) / 254;
  }

  // 16×16 box-averaged Rec.709 sRGB luminance
  let minL = Infinity;
  let maxL = -Infinity;
  let sumL = 0;
  let sumSq = 0;
  for (let gy = 0; gy < 16; gy++) {
    const y0 = Math.min(h - 1, Math.floor((gy * h) / 16));
    const y1 = Math.min(h, Math.max(y0 + 1, Math.floor(((gy + 1) * h) / 16)));
    for (let gx = 0; gx < 16; gx++) {
      const x0 = Math.min(w - 1, Math.floor((gx * w) / 16));
      const x1 = Math.min(w, Math.max(x0 + 1, Math.floor(((gx + 1) * w) / 16)));
      let sl = 0, cnt = 0;
      for (let y = y0; y < y1; y++) {
        const row = y * w;
        for (let x = x0; x < x1; x++) {
          const o = (row + x) * ch;
          sl += 0.2126 * buf[o] + 0.7152 * buf[o + 1] + 0.0722 * buf[o + 2];
          cnt += 1;
        }
      }
      const avg = Math.max(0, Math.min(255, sl / Math.max(1, cnt)));
      const q = roundAway(avg);
      y16[gy * 16 + gx] = q;
      if (q < minL) minL = q;
      if (q > maxL) maxL = q;
      sumL += q;
      sumSq += q * q;
    }
  }

  const meanL = sumL / 256;
  const lumaStd = Math.sqrt(Math.max(0, sumSq / 256 - meanL * meanL));
  const deadband = Math.max(2.5, 0.015 * Math.max(0, maxL - minL));
  let activeCnt = 0;
  for (let y = 0; y < 16; y++) {
    const r = y * 16;
    for (let x = 0; x < 15; x++) {
      if (Math.abs(y16[r + x + 1] - y16[r + x]) >= deadband) activeCnt += 1;
    }
  }
  for (let y = 0; y < 15; y++) {
    const r0 = y * 16;
    const r1 = r0 + 16;
    for (let x = 0; x < 16; x++) {
      if (Math.abs(y16[r1 + x] - y16[r0 + x]) >= deadband) activeCnt += 1;
    }
  }
  const activeFraction = activeCnt / 480;

  // 6×6 box-averaged spatial (Cb, Cr) chroma
  for (let gy = 0; gy < 6; gy++) {
    const y0 = Math.min(h - 1, Math.floor((gy * h) / 6));
    const y1 = Math.min(h, Math.max(y0 + 1, Math.floor(((gy + 1) * h) / 6)));
    for (let gx = 0; gx < 6; gx++) {
      const x0 = Math.min(w - 1, Math.floor((gx * w) / 6));
      const x1 = Math.min(w, Math.max(x0 + 1, Math.floor(((gx + 1) * w) / 6)));
      let sr = 0, sg = 0, sb = 0, cnt = 0;
      for (let y = y0; y < y1; y++) {
        const row = y * w;
        for (let x = x0; x < x1; x++) {
          const o = (row + x) * ch;
          sr += buf[o];
          sg += buf[o + 1];
          sb += buf[o + 2];
          cnt += 1;
        }
      }
      const scale = inv255 / Math.max(1, cnt);
      const r = sr * scale;
      const g = sg * scale;
      const b = sb * scale;
      const cb = -0.168736 * r - 0.331264 * g + 0.5 * b;
      const cr = 0.5 * r - 0.418688 * g - 0.081312 * b;
      const idx = (gy * 6 + gx) * 2;
      chroma6[idx] = roundAwayI8(cb);
      chroma6[idx + 1] = roundAwayI8(cr);
    }
  }

  const arQ = roundAway(Math.max(0.1, Math.min(10.0, origAr)) * 1000) / 1000;
  const lumaStdQ = roundAway(Math.max(0, Math.min(255, lumaStd * 2))) * 0.5;
  const activeFracQ = roundAway(Math.max(0, Math.min(255, activeFraction * 255))) / 255;

  return {
    y16,
    chroma6,
    radialChroma,
    aspectRatio: arQ,
    lumaStd: lumaStdQ,
    activeFraction: activeFracQ,
    isLowEntropy: activeFracQ < 0.20 || lumaStdQ < 8.0,
  };
}

export function prepareRotationBank(fp: RotationPerceptualFingerprint): PreparedRotationBank {
  const baseY = new Float32Array(256);
  let sumY = 0;
  for (let i = 0; i < 256; i++) {
    baseY[i] = fp.y16[i];
    sumY += fp.y16[i];
  }
  const meanY = sumY / 256;

  const ar = fp.aspectRatio > 0 ? fp.aspectRatio : 1;
  const invAr = 1 / ar;

  const y16Bank: Float32Array[] = new Array(5);
  for (let ai = 0; ai < 5; ai++) {
    if (ai === 2) {
      y16Bank[2] = baseY;
      continue;
    }
    const plane = new Float32Array(256);
    const rad = (BANK_ANGLES_DEG[ai] * Math.PI) / 180;
    const cosA = Math.cos(rad);
    const sinA = Math.sin(rad);
    for (let gy = 0; gy < 16; gy++) {
      const dv = gy - 7.5;
      for (let gx = 0; gx < 16; gx++) {
        const du = gx - 7.5;
        const su = 7.5 + du * cosA - dv * invAr * sinA;
        const sv = 7.5 + du * ar * sinA + dv * cosA;
        plane[gy * 16 + gx] = sampleGridBilinear(baseY, 16, su, sv);
      }
    }
    y16Bank[ai] = plane;
  }

  const y4 = new Float32Array(16);
  let sum4 = 0;
  for (let by = 0; by < 4; by++) {
    for (let bx = 0; bx < 4; bx++) {
      let s = 0;
      for (let dy = 0; dy < 4; dy++) {
        const row = (by * 4 + dy) * 16 + bx * 4;
        s += baseY[row] + baseY[row + 1] + baseY[row + 2] + baseY[row + 3];
      }
      const m = s / 16;
      y4[by * 4 + bx] = m;
      sum4 += m;
    }
  }
  const mean4 = sum4 / 16;
  let var4 = 0;
  for (let i = 0; i < 16; i++) {
    const d = y4[i] - mean4;
    var4 += d * d;
  }
  const denom4 = Math.max(6, Math.sqrt(var4 / 16));
  const y4Norm = new Float32Array(16);
  for (let i = 0; i < 16; i++) y4Norm[i] = (y4[i] - mean4) / denom4;

  const chroma6F = new Float32Array(72);
  for (let i = 0; i < 72; i++) chroma6F[i] = fp.chroma6[i] / 254;

  let tCb = 0, tCr = 0, bCb = 0, bCr = 0;
  for (let i = 0; i < 12; i++) {
    tCb += chroma6F[i * 2];
    tCr += chroma6F[i * 2 + 1];
    bCb += chroma6F[(24 + i) * 2];
    bCr += chroma6F[(24 + i) * 2 + 1];
  }
  const topBotChroma = new Float32Array([tCb / 12, tCr / 12, bCb / 12, bCr / 12]);

  return { y16Bank, y4Norm, chroma6F, topBotChroma, meanY, fp };
}

export function radialChromaDistance(
  a: RotationPerceptualFingerprint,
  b: RotationPerceptualFingerprint
): number {
  const ca = a.radialChroma;
  const cb = b.radialChroma;
  const dIn = Math.hypot(ca[0] - cb[0], ca[1] - cb[1]);
  const dOut = Math.hypot(ca[2] - cb[2], ca[3] - cb[3]);
  const dStd = Math.hypot(ca[4] - cb[4], ca[5] - cb[5]);
  return 0.45 * dIn + 0.45 * dOut + 0.1 * dStd;
}

function noMatch(chromaDist: number): RotationMatchResult {
  return { dist: 64, visualDist: 64, bestDeltaDeg: 0, chromaDist, isDuplicate: false };
}

function geomPrior(dx: number, dy: number, deltaDeg: number, scale: number): number {
  const shiftNorm = Math.hypot(dx, dy) / 16;
  const p = 12 * shiftNorm + 2 * (deltaDeg / 12) + 1.5 * (Math.abs(scale - 1) / 0.1);
  return Math.min(5, p);
}

// Reusable scratch buffers to keep O(N²) pairwise matching zero-GC in JS
const SCRATCH_PA = new Float32Array(144);
const SCRATCH_PB = new Float32Array(144);
const SCRATCH_PA6 = new Float32Array(36);
const SCRATCH_PB6 = new Float32Array(36);

function extractSymmetricProbe(
  planeA: Float32Array,
  planeB: Float32Array,
  dx: number,
  dy: number,
  scale: number,
  outA: Float32Array,
  outB: Float32Array
): void {
  const hdx = dx * 0.5;
  const hdy = dy * 0.5;
  const isUnitScale = Math.abs(scale - 1) < 1e-4;
  const isIntHalf =
    isUnitScale && Math.abs(hdx - Math.round(hdx)) < 1e-4 && Math.abs(hdy - Math.round(hdy)) < 1e-4;

  if (isIntHalf) {
    const ix = Math.round(hdx);
    const iy = Math.round(hdy);
    let k = 0;
    for (let py = 0; py < 12; py++) {
      const ay = Math.max(0, Math.min(15, 2 + py - iy)) * 16;
      const by = Math.max(0, Math.min(15, 2 + py + iy)) * 16;
      for (let px = 0; px < 12; px++) {
        const ax = Math.max(0, Math.min(15, 2 + px - ix));
        const bx = Math.max(0, Math.min(15, 2 + px + ix));
        outA[k] = planeA[ay + ax];
        outB[k] = planeB[by + bx];
        k += 1;
      }
    }
    return;
  }

  const sqrtS = isUnitScale ? 1 : Math.sqrt(scale);
  const invSqrtS = 1 / sqrtS;
  let k = 0;
  for (let py = 0; py < 12; py++) {
    const dv = py - 5.5;
    const ay = 7.5 + dv * invSqrtS - hdy;
    const by = 7.5 + dv * sqrtS + hdy;
    for (let px = 0; px < 12; px++) {
      const du = px - 5.5;
      const ax = 7.5 + du * invSqrtS - hdx;
      const bx = 7.5 + du * sqrtS + hdx;
      outA[k] = sampleGridBilinear(planeA, 16, ax, ay);
      outB[k] = sampleGridBilinear(planeB, 16, bx, by);
      k += 1;
    }
  }
}

function fastProbeObjective(
  planeA: Float32Array,
  planeB: Float32Array,
  dx: number,
  dy: number,
  deltaDeg: number,
  scale: number
): number {
  extractSymmetricProbe(planeA, planeB, dx, dy, scale, SCRATCH_PA, SCRATCH_PB);
  let sa = 0, sb = 0;
  for (let k = 0; k < 144; k++) {
    sa += SCRATCH_PA[k];
    sb += SCRATCH_PB[k];
  }
  const ma = sa / 144;
  const mb = sb / 144;
  let va = 0, vb = 0;
  for (let k = 0; k < 144; k++) {
    const da = SCRATCH_PA[k] - ma;
    const db = SCRATCH_PB[k] - mb;
    va += da * da;
    vb += db * db;
  }
  const invSa = 1 / Math.max(6, Math.sqrt(va / 144));
  const invSb = 1 / Math.max(6, Math.sqrt(vb / 144));
  let l1 = 0;
  for (let k = 0; k < 144; k++) {
    const za = (SCRATCH_PA[k] - ma) * invSa;
    const zb = (SCRATCH_PB[k] - mb) * invSb;
    const diff = Math.abs(za - zb);
    l1 += diff < 1.4 ? diff : 1.4;
  }
  return l1 / 144 + 0.08 * geomPrior(dx, dy, deltaDeg, scale);
}

function alignedSpatialChroma(
  a: PreparedRotationBank,
  b: PreparedRotationBank,
  dx: number,
  dy: number,
  ia: number,
  ib: number,
  scale: number
): [number, number] {
  const hdx = dx * 0.5 * 0.375;
  const hdy = dy * 0.5 * 0.375;
  const sqrtS = Math.sqrt(scale);
  const invSqrtS = 1 / sqrtS;

  const radA = (BANK_ANGLES_DEG[ia] * Math.PI) / 180;
  const radB = (BANK_ANGLES_DEG[ib] * Math.PI) / 180;
  const ca = Math.cos(radA), sa = Math.sin(radA);
  const cb = Math.cos(radB), sb = Math.sin(radB);
  const arA = Math.max(0.1, a.fp.aspectRatio);
  const arB = Math.max(0.1, b.fp.aspectRatio);

  let total = 0;
  let r0 = 0, r1 = 0, r2 = 0, r3 = 0;
  for (let gy = 0; gy < 4; gy++) {
    const dv = (gy - 1.5) * 0.9;
    let rowSum = 0;
    for (let gx = 0; gx < 4; gx++) {
      const du = (gx - 1.5) * 0.9;
      const ua = du * invSqrtS - hdx;
      const va = dv * invSqrtS - hdy;
      const ub = du * sqrtS + hdx;
      const vb = dv * sqrtS + hdy;

      const ax = 2.5 + ua * ca - (va / arA) * sa;
      const ay = 2.5 + ua * arA * sa + va * ca;
      const bx = 2.5 + ub * cb - (vb / arB) * sb;
      const by = 2.5 + ub * arB * sb + vb * cb;

      const [cba, cra] = sampleChroma6Bilinear(a.chroma6F, ax, ay);
      const [cbb, crb] = sampleChroma6Bilinear(b.chroma6F, bx, by);
      const d = Math.min(0.25, Math.hypot(cba - cbb, cra - crb));
      total += d;
      rowSum += d;
    }
    if (gy === 0) r0 = rowSum;
    else if (gy === 1) r1 = rowSum;
    else if (gy === 2) r2 = rowSum;
    else r3 = rowSum;
  }

  const meanSpatial = total / 16;
  const maxBand = Math.max(r0 * 0.25, (r1 + r2) * 0.125, r3 * 0.25);
  return [meanSpatial, maxBand];
}

function directionalGradDissimilarity(
  pa: Float32Array,
  pb: Float32Array,
  side: number
): [number, number] {
  const inner = side - 2;
  const count = inner * inner;
  let normASq = 0, normBSq = 0;
  for (let y = 1; y < side - 1; y++) {
    const r = y * side;
    for (let x = 1; x < side - 1; x++) {
      const c = r + x;
      const xa = 0.5 * (pa[c + 1] - pa[c - 1]);
      const ya = 0.5 * (pa[c + side] - pa[c - side]);
      const xb = 0.5 * (pb[c + 1] - pb[c - 1]);
      const yb = 0.5 * (pb[c + side] - pb[c - side]);
      normASq += xa * xa + ya * ya;
      normBSq += xb * xb + yb * yb;
    }
  }
  const invGa = 1 / (Math.sqrt(normASq / count) + 4);
  const invGb = 1 / (Math.sqrt(normBSq / count) + 4);

  let dotX = 0, exA = 0, exB = 0;
  let dotY = 0, eyA = 0, eyB = 0;
  for (let y = 1; y < side - 1; y++) {
    const r = y * side;
    for (let x = 1; x < side - 1; x++) {
      const c = r + x;
      let xa = 0.5 * (pa[c + 1] - pa[c - 1]) * invGa;
      let ya = 0.5 * (pa[c + side] - pa[c - side]) * invGa;
      let xb = 0.5 * (pb[c + 1] - pb[c - 1]) * invGb;
      let yb = 0.5 * (pb[c + side] - pb[c - side]) * invGb;
      xa /= 1 + 0.35 * Math.abs(xa);
      ya /= 1 + 0.35 * Math.abs(ya);
      xb /= 1 + 0.35 * Math.abs(xb);
      yb /= 1 + 0.35 * Math.abs(yb);
      dotX += xa * xb;
      exA += xa * xa;
      exB += xb * xb;
      dotY += ya * yb;
      eyA += ya * ya;
      eyB += yb * yb;
    }
  }

  const rhoX =
    exA > 1e-6 && exB > 1e-6
      ? Math.max(-1, Math.min(1, dotX / Math.sqrt(exA * exB)))
      : exA <= 1e-6 && exB <= 1e-6
        ? 1
        : 0;
  const rhoY =
    eyA > 1e-6 && eyB > 1e-6
      ? Math.max(-1, Math.min(1, dotY / Math.sqrt(eyA * eyB)))
      : eyA <= 1e-6 && eyB <= 1e-6
        ? 1
        : 0;

  const exTot = exA + exB;
  const eyTot = eyA + eyB;
  const fx = exTot / (exTot + eyTot + 1e-6);
  const eGrad = 0.55 * (1 - rhoX) * 0.5 + 0.45 * (1 - rhoY) * 0.5;
  return [eGrad, fx];
}

interface FullEval {
  visualDist: number;
  chromaSpatial: number;
  isTightBracket: boolean;
  vetoed: boolean;
}

interface AlignmentEvalContext {
  isRapidBurst?: boolean;
  isBracketCandidate?: boolean;
  corr4?: number;
}

function evaluateFullAlignment(
  a: PreparedRotationBank,
  b: PreparedRotationBank,
  dx: number,
  dy: number,
  ia: number,
  ib: number,
  deltaDeg: number,
  scale: number,
  colorSensitive: boolean,
  ctx?: AlignmentEvalContext
): FullEval {
  let chromaSpatial = 0;
  let maxBand = 0;
  if (colorSensitive) {
    [chromaSpatial, maxBand] = alignedSpatialChroma(a, b, dx, dy, ia, ib, scale);
    const spatialLimit = ctx?.isBracketCandidate
      ? SPATIAL_CHROMA_BRACKET_VETO
      : SPATIAL_CHROMA_BURST_VETO;
    const bandLimit = ctx?.isBracketCandidate
      ? SPATIAL_CHROMA_BAND_BRACKET_VETO
      : SPATIAL_CHROMA_BAND_VETO;
    if (chromaSpatial > spatialLimit || maxBand > bandLimit) {
      return { visualDist: 64, chromaSpatial, isTightBracket: false, vetoed: true };
    }
  }

  extractSymmetricProbe(a.y16Bank[ia], b.y16Bank[ib], dx, dy, scale, SCRATCH_PA, SCRATCH_PB);
  let sa = 0, sb = 0;
  for (let k = 0; k < 144; k++) {
    sa += SCRATCH_PA[k];
    sb += SCRATCH_PB[k];
  }
  const ma = sa / 144;
  const mb = sb / 144;
  let va = 0, vb = 0;
  for (let k = 0; k < 144; k++) {
    const da = SCRATCH_PA[k] - ma;
    const db = SCRATCH_PB[k] - mb;
    va += da * da;
    vb += db * db;
  }
  const invSa = 1 / Math.max(6, Math.sqrt(va / 144));
  const invSb = 1 / Math.max(6, Math.sqrt(vb / 144));

  let l1 = 0;
  let q0 = 0, q1 = 0, q2 = 0, q3 = 0;
  for (let y = 0; y < 12; y++) {
    const qy = y >= 6 ? 2 : 0;
    const r = y * 12;
    for (let x = 0; x < 12; x++) {
      const k = r + x;
      const za = (SCRATCH_PA[k] - ma) * invSa;
      const zb = (SCRATCH_PB[k] - mb) * invSb;
      const diff = Math.abs(za - zb);
      l1 += diff < 1.4 ? diff : 1.4;
      const qd = diff < 1.6 ? diff : 1.6;
      const qi = qy | (x >= 6 ? 1 : 0);
      if (qi === 0) q0 += qd;
      else if (qi === 1) q1 += qd;
      else if (qi === 2) q2 += qd;
      else q3 += qd;
    }
  }
  const eLuma = l1 / 144;
  const maxQuad = Math.max(q0, q1, q2, q3) / 36;

  for (let gy = 0; gy < 6; gy++) {
    const r0 = gy * 2 * 12;
    const r1 = r0 + 12;
    for (let gx = 0; gx < 6; gx++) {
      const c0 = gx * 2;
      SCRATCH_PA6[gy * 6 + gx] =
        0.25 * (SCRATCH_PA[r0 + c0] + SCRATCH_PA[r0 + c0 + 1] + SCRATCH_PA[r1 + c0] + SCRATCH_PA[r1 + c0 + 1]);
      SCRATCH_PB6[gy * 6 + gx] =
        0.25 * (SCRATCH_PB[r0 + c0] + SCRATCH_PB[r0 + c0 + 1] + SCRATCH_PB[r1 + c0] + SCRATCH_PB[r1 + c0 + 1]);
    }
  }

  const [eGradFine, fxFine] = directionalGradDissimilarity(SCRATCH_PA, SCRATCH_PB, 12);
  const [eGradCoarse, fxCoarse] = directionalGradDissimilarity(SCRATCH_PA6, SCRATCH_PB6, 6);
  let eGrad = 0.65 * eGradCoarse + 0.35 * eGradFine;
  if (
    Math.min(fxFine, fxCoarse) < 0.08 &&
    (eLuma >= 0.08 || (colorSensitive && chromaSpatial >= 0.02))
  ) {
    eGrad += 0.15;
  }

  // Exposure-bracket rescue (dt <= 5s): only admit luminance-induced chroma shift when edge structure is tight
  const isTightBracket =
    Boolean(ctx?.isBracketCandidate) &&
    eGrad <= EXPOSURE_BRACKET_MAX_EGRAD &&
    eLuma <= 0.35;
  if (
    colorSensitive &&
    !isTightBracket &&
    (chromaSpatial > SPATIAL_CHROMA_BURST_VETO || maxBand > SPATIAL_CHROMA_BAND_VETO)
  ) {
    return { visualDist: 64, chromaSpatial, isTightBracket: false, vetoed: true };
  }

  // Action-burst moving-subject rescue (dt <= 3s): soften localized quadrant spike & moving-edge
  // gradient inflation when trusted rapid-burst EXIF + static background quadrants confirm same framing
  const qA = q0 / 36, qB = q1 / 36, qC = q2 / 36, qD = q3 / 36;
  const min1 = Math.min(qA, qB);
  const max1 = Math.max(qA, qB);
  const min2 = Math.min(qC, qD);
  const max2 = Math.max(qC, qD);
  const bgQuadAvg =
    (Math.min(min1, min2) + Math.min(Math.max(min1, min2), Math.min(max1, max2))) * 0.5;
  const isStaticBgActionBurst =
    Boolean(ctx?.isRapidBurst) &&
    (ctx?.corr4 ?? 0) >= 0.60 &&
    bgQuadAvg <= 0.20 &&
    eLuma <= 0.35;
  const canSoftenActionQuad =
    isStaticBgActionBurst ||
    (Boolean(ctx?.isRapidBurst) &&
      (ctx?.corr4 ?? 0) >= 0.35 &&
      eLuma <= 0.48 &&
      (eGrad <= 0.28 || (bgQuadAvg <= 0.32 && eGrad <= 0.36)));
  const quadSpike = canSoftenActionQuad
    ? Math.max(0, maxQuad - 0.82) * 7
    : Math.max(0, maxQuad - 0.72) * 14;
  const gradWeight = isStaticBgActionBurst ? 14 : 32;

  const chromaTerm = !colorSensitive
    ? 0
    : isTightBracket
      ? 18 * Math.max(0, chromaSpatial - 0.03)
      : 36 * Math.max(0, chromaSpatial - 0.015);
  const pGeom = geomPrior(dx, dy, deltaDeg, scale);
  const rawScore = 18 * eLuma + gradWeight * eGrad + chromaTerm + pGeom + quadSpike;
  const visualDist = Math.max(0, Math.min(64, roundAway(rawScore)));
  return { visualDist, chromaSpatial, isTightBracket, vetoed: false };
}

export function matchPreparedRotationBanks(
  a: PreparedRotationBank,
  b: PreparedRotationBank,
  opts: {
    capturedAtMsA?: number | null;
    capturedAtMsB?: number | null;
    capturedAtSourceA?: "exif" | "file_mtime";
    capturedAtSourceB?: "exif" | "file_mtime";
    contentHashA?: string | null;
    contentHashB?: string | null;
    allowTemporalBoost?: boolean;
    limits: AlignmentLimits;
  }
): RotationMatchResult {
  // Byte-exact duplicate short-circuit BEFORE aspect/chroma/low-entropy guards
  const hashA = typeof opts.contentHashA === "string" ? opts.contentHashA.trim().toLowerCase() : "";
  const hashB = typeof opts.contentHashB === "string" ? opts.contentHashB.trim().toLowerCase() : "";
  if (hashA.length > 0 && hashA === hashB) {
    return {
      dist: 0,
      visualDist: 0,
      bestDeltaDeg: 0,
      chromaDist: 0,
      isDuplicate: true,
      exactByteDuplicate: true,
    };
  }

  const { limits } = opts;
  const arA = a.fp.aspectRatio > 0 ? a.fp.aspectRatio : 1;
  const arB = b.fp.aspectRatio > 0 ? b.fp.aspectRatio : 1;
  const arRatio = arA >= arB ? arA / arB : arB / arA;
  const chromaRadial = radialChromaDistance(a.fp, b.fp);

  if (arRatio > MAX_ASPECT_RATIO_DIFF) return noMatch(chromaRadial);

  // EXIF-less batch download guard: never trust file_mtime fallback for burst proximity boosts
  const hasValidTs =
    opts.capturedAtSourceA !== "file_mtime" &&
    opts.capturedAtSourceB !== "file_mtime" &&
    typeof opts.capturedAtMsA === "number" &&
    typeof opts.capturedAtMsB === "number" &&
    opts.capturedAtMsA > 0 &&
    opts.capturedAtMsB > 0;
  const dtMs = hasValidTs ? Math.abs(opts.capturedAtMsA! - opts.capturedAtMsB!) : null;
  const isRapidBurst = dtMs !== null && dtMs <= ACTION_BURST_WINDOW_MS;
  const isBracketCandidate =
    dtMs !== null &&
    dtMs <= EXPOSURE_BRACKET_WINDOW_MS &&
    Math.abs(a.meanY - b.meanY) >= EXPOSURE_BRACKET_MIN_LUMA_SHIFT;

  let exceededNormalChromaPrefilter = false;
  if (limits.colorSensitive) {
    const normalRadialLimit =
      dtMs === null ? RADIAL_CHROMA_MISSING_TS_VETO : RADIAL_CHROMA_BURST_VETO;
    const effectiveRadialLimit = isBracketCandidate
      ? RADIAL_CHROMA_BRACKET_VETO
      : normalRadialLimit;
    if (chromaRadial > effectiveRadialLimit) return noMatch(chromaRadial);
    if (chromaRadial > normalRadialLimit) exceededNormalChromaPrefilter = true;
  }

  if (a.fp.isLowEntropy || b.fp.isLowEntropy) return noMatch(chromaRadial);

  // 3-Zone Temporal Policy: across large time gaps, allow ONLY time-independent exact duplicates
  if (dtMs !== null && dtMs > limits.maxBurstGapMs) {
    if (limits.colorSensitive && chromaRadial > RADIAL_CHROMA_DUPLICATE_MAX) {
      return noMatch(chromaRadial);
    }
    let l1_4 = 0;
    for (let i = 0; i < 16; i++) l1_4 += Math.abs(a.y4Norm[i] - b.y4Norm[i]);
    if (l1_4 / 16 > 0.4) return noMatch(chromaRadial);
    const z = evaluateFullAlignment(a, b, 0, 0, 2, 2, 0, 1, limits.colorSensitive);
    if (
      !z.vetoed &&
      z.visualDist <= 3 &&
      (!limits.colorSensitive || z.chromaSpatial <= SPATIAL_CHROMA_DUPLICATE_MAX)
    ) {
      return {
        dist: z.visualDist,
        visualDist: z.visualDist,
        bestDeltaDeg: 0,
        chromaDist: chromaRadial,
        isDuplicate: true,
      };
    }
    return noMatch(chromaRadial);
  }

  if (limits.colorSensitive) {
    const dTop = Math.hypot(
      a.topBotChroma[0] - b.topBotChroma[0],
      a.topBotChroma[1] - b.topBotChroma[1]
    );
    const dBot = Math.hypot(
      a.topBotChroma[2] - b.topBotChroma[2],
      a.topBotChroma[3] - b.topBotChroma[3]
    );
    const maxTopBot = Math.max(dTop, dBot);
    const effectiveTopBotLimit = isBracketCandidate
      ? TOP_BOT_CHROMA_BRACKET_VETO
      : TOP_BOT_CHROMA_PREFILTER_VETO;
    if (maxTopBot > effectiveTopBotLimit) return noMatch(chromaRadial);
    if (maxTopBot > TOP_BOT_CHROMA_PREFILTER_VETO) exceededNormalChromaPrefilter = true;
  }

  let corr4 = 0;
  for (let i = 0; i < 16; i++) corr4 += a.y4Norm[i] * b.y4Norm[i];
  corr4 /= 16;

  const evalCtx: AlignmentEvalContext = { isRapidBurst, isBracketCandidate, corr4 };
  const zeroEval = evaluateFullAlignment(a, b, 0, 0, 2, 2, 0, 1, limits.colorSensitive, evalCtx);
  if (
    !isBracketCandidate &&
    !zeroEval.vetoed &&
    zeroEval.visualDist <= 3 &&
    (!limits.colorSensitive ||
      (chromaRadial <= RADIAL_CHROMA_DUPLICATE_MAX &&
        zeroEval.chromaSpatial <= SPATIAL_CHROMA_DUPLICATE_MAX))
  ) {
    return {
      dist: zeroEval.visualDist,
      visualDist: zeroEval.visualDist,
      bestDeltaDeg: 0,
      chromaDist: chromaRadial,
      isDuplicate: true,
    };
  }

  if (corr4 < 0.1 && zeroEval.visualDist >= 24) return noMatch(chromaRadial);

  const maxShift = limits.maxShiftCells;
  let bestDx = 0;
  let bestDy = 0;
  let bestObj = fastProbeObjective(a.y16Bank[2], b.y16Bank[2], 0, 0, 0, 1);

  if (maxShift >= 1) {
    const step = maxShift >= 2 ? 2 : 1;
    for (const dy of [-step, 0, step]) {
      for (const dx of [-step, 0, step]) {
        if (dx === 0 && dy === 0) continue;
        const obj = fastProbeObjective(a.y16Bank[2], b.y16Bank[2], dx, dy, 0, 1);
        if (obj < bestObj) {
          bestObj = obj;
          bestDx = dx;
          bestDy = dy;
        }
      }
    }
  }

  let bestIa = 2;
  let bestIb = 2;
  let bestDeg = 0;
  let secDx = bestDx, secDy = bestDy, secIa = 2, secIb = 2, secDeg = 0, secObj = Infinity;

  const seeds: Array<[number, number]> =
    bestDx === 0 && bestDy === 0 ? [[0, 0]] : [[bestDx, bestDy], [0, 0]];
  for (const [sx, sy] of seeds) {
    for (const [ia, ib, deg] of CANONICAL_ANGLE_PAIRS) {
      if (deg > limits.maxTiltDeg) continue;
      const obj = fastProbeObjective(a.y16Bank[ia], b.y16Bank[ib], sx, sy, deg, 1);
      if (obj < bestObj) {
        secDx = bestDx; secDy = bestDy; secIa = bestIa; secIb = bestIb; secDeg = bestDeg; secObj = bestObj;
        bestObj = obj;
        bestDx = sx; bestDy = sy; bestIa = ia; bestIb = ib; bestDeg = deg;
      } else if (obj < secObj && (ia !== bestIa || ib !== bestIb || sx !== bestDx || sy !== bestDy)) {
        secDx = sx; secDy = sy; secIa = ia; secIb = ib; secDeg = deg; secObj = obj;
      }
    }
  }

  if (maxShift >= 1) {
    const cx = bestDx, cy = bestDy;
    for (const oy of [-1, 0, 1]) {
      for (const ox of [-1, 0, 1]) {
        if (ox === 0 && oy === 0) continue;
        const nx = Math.max(-maxShift, Math.min(maxShift, cx + ox));
        const ny = Math.max(-maxShift, Math.min(maxShift, cy + oy));
        if (Math.abs(nx - cx) < 1e-4 && Math.abs(ny - cy) < 1e-4) continue;
        const obj = fastProbeObjective(a.y16Bank[bestIa], b.y16Bank[bestIb], nx, ny, bestDeg, 1);
        if (obj < bestObj) {
          bestObj = obj;
          bestDx = nx;
          bestDy = ny;
        }
      }
    }
  }

  if (maxShift >= 0.5) {
    const cx = bestDx, cy = bestDy;
    for (const [ox, oy] of [[-0.5, 0], [0.5, 0], [0, -0.5], [0, 0.5]]) {
      const nx = Math.max(-maxShift, Math.min(maxShift, cx + ox));
      const ny = Math.max(-maxShift, Math.min(maxShift, cy + oy));
      const obj = fastProbeObjective(a.y16Bank[bestIa], b.y16Bank[bestIb], nx, ny, bestDeg, 1);
      if (obj < bestObj) {
        bestObj = obj;
        bestDx = nx;
        bestDy = ny;
      }
    }
  }

  let bestScale = 1;
  if (limits.allowZoom && limits.zoomDelta > 0) {
    for (const s of [1 - limits.zoomDelta, 1 + limits.zoomDelta]) {
      const obj = fastProbeObjective(a.y16Bank[bestIa], b.y16Bank[bestIb], bestDx, bestDy, bestDeg, s);
      if (obj < bestObj) {
        bestObj = obj;
        bestScale = s;
      }
    }
  }

  let bestEval = zeroEval;
  let winDx = 0, winDy = 0, winDeg = 0, winScale = 1;

  const cand1 = evaluateFullAlignment(
    a, b, bestDx, bestDy, bestIa, bestIb, bestDeg, bestScale, limits.colorSensitive, evalCtx
  );
  if (!cand1.vetoed && (bestEval.vetoed || cand1.visualDist < bestEval.visualDist)) {
    bestEval = cand1;
    winDx = bestDx; winDy = bestDy; winDeg = bestDeg; winScale = bestScale;
  }

  if (Number.isFinite(secObj) && secObj - bestObj < 0.08) {
    const cand2 = evaluateFullAlignment(
      a, b, secDx, secDy, secIa, secIb, secDeg, 1, limits.colorSensitive, evalCtx
    );
    if (!cand2.vetoed && (bestEval.vetoed || cand2.visualDist < bestEval.visualDist)) {
      bestEval = cand2;
      winDx = secDx; winDy = secDy; winDeg = secDeg; winScale = 1;
    }
  }

  if (bestEval.vetoed) return noMatch(chromaRadial);
  if (exceededNormalChromaPrefilter && !bestEval.isTightBracket) return noMatch(chromaRadial);

  const isDuplicate =
    !isBracketCandidate &&
    !zeroEval.vetoed &&
    zeroEval.visualDist <= 3 &&
    winDeg <= 3 &&
    Math.hypot(winDx, winDy) <= 0.5 &&
    Math.abs(winScale - 1) <= 0.02 &&
    (!limits.colorSensitive ||
      (chromaRadial <= RADIAL_CHROMA_DUPLICATE_MAX &&
        bestEval.chromaSpatial <= SPATIAL_CHROMA_DUPLICATE_MAX));

  let visualDist = bestEval.visualDist;
  if (!isDuplicate && visualDist <= 3) {
    visualDist = 4;
  }

  const boostRadialLimit = bestEval.isTightBracket
    ? RADIAL_CHROMA_BRACKET_VETO
    : RADIAL_CHROMA_BURST_BOOST_MAX;
  const boostSpatialLimit = bestEval.isTightBracket
    ? SPATIAL_CHROMA_BRACKET_VETO
    : SPATIAL_CHROMA_BURST_BOOST_MAX;

  let effDist = visualDist;
  if (
    opts.allowTemporalBoost !== false &&
    dtMs !== null &&
    dtMs <= CONSECUTIVE_BURST_WINDOW_MS &&
    (!limits.colorSensitive ||
      (chromaRadial <= boostRadialLimit &&
        bestEval.chromaSpatial <= boostSpatialLimit)) &&
    visualDist > 5 &&
    visualDist < 64
  ) {
    effDist = Math.max(5, visualDist - 2);
  }

  return {
    dist: effDist,
    visualDist,
    bestDeltaDeg: winDeg,
    chromaDist: chromaRadial,
    isDuplicate,
  };
}

/**
 * Computes `v3` multi-channel similarity distance (`0..=64`) between two fingerprints
 * under `Balanced` alignment limits.
 */
export function rotationFingerprintDistance(
  a: RotationPerceptualFingerprint,
  b: RotationPerceptualFingerprint,
  opts?: {
    capturedAtMsA?: number | null;
    capturedAtMsB?: number | null;
    capturedAtSourceA?: "exif" | "file_mtime";
    capturedAtSourceB?: "exif" | "file_mtime";
    contentHashA?: string | null;
    contentHashB?: string | null;
    allowTemporalBoost?: boolean;
  }
): RotationMatchResult {
  const pa = prepareRotationBank(a);
  const pb = prepareRotationBank(b);
  return matchPreparedRotationBanks(pa, pb, {
    capturedAtMsA: opts?.capturedAtMsA,
    capturedAtMsB: opts?.capturedAtMsB,
    capturedAtSourceA: opts?.capturedAtSourceA,
    capturedAtSourceB: opts?.capturedAtSourceB,
    contentHashA: opts?.contentHashA,
    contentHashB: opts?.contentHashB,
    allowTemporalBoost: opts?.allowTemporalBoost,
    limits: getAlignmentLimitsForThreshold(10),
  });
}
