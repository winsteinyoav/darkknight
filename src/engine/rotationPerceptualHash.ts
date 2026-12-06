/**
 * Rotation-Tolerant Perceptual Fingerprint Engine (`v0.75.0`).
 *
 * Solves handheld roll-tilt misses (±2°..±13.5°) between consecutive retakes via:
 * 1. Half-Angle Inscribed Hash Bank (`-6°, -3°, 0°, +3°, +6°`): 5 uniform-scale inscribed
 *    orientations compared across 13 symmetric cross-angle pairs cover ±13.5° relative tilt
 *    with ≤1.5° residual error and zero black corners.
 * 2. 128-bit H+V gradient dHashes with adaptive noise deadband masks (eliminates horizon
 *    sign-flip avalanches on tilted horizons/rooflines).
 * 3. Strictly rotation-invariant 2-ring radial `(Cb, Cr)` chroma signature + aspect &
 *    low-entropy vetoes to prevent false positives.
 */

export const BANK_ANGLES_DEG = [-6, -3, 0, 3, 6] as const;
const WORDS_PER_ANGLE = 8;
const ZERO_ANGLE_IDX = 2;
const ZERO_ANGLE_OFFSET = ZERO_ANGLE_IDX * WORDS_PER_ANGLE;
const MAX_ANGLE_RAD = (6 * Math.PI) / 180;
const COS_MAX = Math.cos(MAX_ANGLE_RAD);
const SIN_MAX = Math.sin(MAX_ANGLE_RAD);

/** Symmetric cross-angle pairs `(idxA, idxB, relDegAbs, anglePenalty)`. */
const CROSS_ANGLE_PAIRS: ReadonlyArray<readonly [number, number, number, number]> = [
  [2, 2, 0, 0], // 0°
  [2, 3, 3, 0], // +3°
  [1, 2, 3, 0], // +3°
  [2, 1, 3, 0], // -3°
  [3, 2, 3, 0], // -3°
  [1, 3, 6, 0], // +6°
  [3, 1, 6, 0], // -6°
  [1, 4, 9, 1], // +9°
  [0, 3, 9, 1], // +9°
  [3, 0, 9, 1], // -9°
  [4, 1, 9, 1], // -9°
  [0, 4, 12, 2], // +12°
  [4, 0, 12, 2], // -12°
];

export interface RotationPerceptualFingerprint {
  /**
   * Flat packed 32-bit words for the 5 angles (8 u32s per angle = 40 u32s):
   * `[hLo, hHi, vLo, vHi, mhLo, mhHi, mvLo, mvHi]` per angle index `0..4`.
   * Stored as Uint32Array to avoid BigInt heap allocations in O(N²) pairwise matching.
   */
  bank: Uint32Array;
  /** Rotation-invariant 2-ring radial chroma: `[cbIn, crIn, cbOut, crOut, stdCb, stdCr]`. */
  radialChroma: Float32Array;
  aspectRatio: number;
  lumaStd: number;
  activeFraction: number;
  isLowEntropy: boolean;
}

export interface RotationMatchResult {
  /** Effective perceptual distance in `0..=64` (includes angle prior & optional burst boost). */
  dist: number;
  /** Raw visual distance before temporal burst boost. */
  visualDist: number;
  /** Absolute relative tilt (degrees) of the winning cross-angle pair. */
  bestDeltaDeg: number;
  /** Rotation-invariant 2-ring radial chroma distance. */
  chromaDist: number;
  /** True only for near-exact 0°..3° duplicates with tight chroma match. */
  isDuplicate: boolean;
}

const RADIAL_CHROMA_BURST_VETO = 0.14;
const RADIAL_CHROMA_DUPLICATE_MAX = 0.07;
const RADIAL_CHROMA_BURST_BOOST_MAX = 0.09;
const MAX_ASPECT_RATIO_DIFF = 1.25;
const CONSECUTIVE_BURST_WINDOW_MS = 20_000;

export function popcount32(v: number): number {
  let x = v >>> 0;
  x -= (x >>> 1) & 0x55555555;
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return (Math.imul((x + (x >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24) & 0x3f;
}

function sampleLumaBilinear(
  luma: Float32Array,
  w: number,
  h: number,
  px: number,
  py: number
): number {
  const cx = px < 0 ? 0 : px > w - 1 ? w - 1 : px;
  const cy = py < 0 ? 0 : py > h - 1 ? h - 1 : py;
  const x0 = cx | 0;
  const y0 = cy | 0;
  const x1 = x0 + 1 < w ? x0 + 1 : w - 1;
  const y1 = y0 + 1 < h ? y0 + 1 : h - 1;
  const fx = cx - x0;
  const fy = cy - y0;
  const row0 = y0 * w;
  const row1 = y1 * w;
  const v00 = luma[row0 + x0];
  const v10 = luma[row0 + x1];
  const v01 = luma[row1 + x0];
  const v11 = luma[row1 + x1];
  const top = v00 + (v10 - v00) * fx;
  const bot = v01 + (v11 - v01) * fx;
  return top + (bot - top) * fy;
}

/**
 * Extracts a rotation-tolerant 5-angle perceptual fingerprint + rotation-invariant
 * 2-ring radial `(Cb, Cr)` chroma signature from an RGBA buffer (ideally ~48px max edge).
 */
export function computeRotationFingerprint(
  rgba: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number
): RotationPerceptualFingerprint {
  const w = Math.max(0, width | 0);
  const h = Math.max(0, height | 0);
  const bank = new Uint32Array(BANK_ANGLES_DEG.length * WORDS_PER_ANGLE);
  const radialChroma = new Float32Array(6);

  if (w < 4 || h < 4 || rgba.length < w * h * 4) {
    return {
      bank,
      radialChroma,
      aspectRatio: w > 0 && h > 0 ? w / h : 1,
      lumaStd: 0,
      activeFraction: 0,
      isLowEntropy: true,
    };
  }

  // Pass 1: Build float luma plane + rotation-invariant 2-ring radial (Cb, Cr) signature
  const luma = new Float32Array(w * h);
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
      const idx = (rowOff + x) << 2;
      const r = rgba[idx];
      const g = rgba[idx + 1];
      const b = rgba[idx + 2];
      luma[rowOff + x] = 0.2126 * r + 0.7152 * g + 0.0722 * b;

      const nx = (x - cx) * invCx;
      const r2 = nx * nx + ny2;
      if (r2 <= 1.0) {
        const rn = r * inv255;
        const gn = g * inv255;
        const bn = b * inv255;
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

  // Exact uniform inscribed crop scale for ±6° so every angle covers identical visual radius
  const ar = w / h;
  const maxAr = ar >= 1 ? ar : 1 / ar;
  const inscribedScale = 1 / (COS_MAX + maxAr * SIN_MAX);
  const rx = inscribedScale * cx;
  const ry = inscribedScale * cy;

  const grid = new Float64Array(81); // 9x9
  let lumaStd0 = 0;
  let activeFrac0 = 0;

  for (let ai = 0; ai < BANK_ANGLES_DEG.length; ai++) {
    const rad = (BANK_ANGLES_DEG[ai] * Math.PI) / 180;
    const cosA = Math.cos(rad);
    const sinA = Math.sin(rad);

    let minL = Infinity;
    let maxL = -Infinity;
    let sumL = 0;
    let sumSq = 0;

    for (let gy = 0; gy < 9; gy++) {
      const v0 = -1 + (2 * (gy + 0.25)) / 9;
      const v1 = -1 + (2 * (gy + 0.75)) / 9;
      const dy0 = v0 * ry;
      const dy1 = v1 * ry;
      for (let gx = 0; gx < 9; gx++) {
        const u0 = -1 + (2 * (gx + 0.25)) / 9;
        const u1 = -1 + (2 * (gx + 0.75)) / 9;
        const dx0 = u0 * rx;
        const dx1 = u1 * rx;

        const val =
          0.25 *
          (sampleLumaBilinear(luma, w, h, cx + dx0 * cosA - dy0 * sinA, cy + dx0 * sinA + dy0 * cosA) +
            sampleLumaBilinear(luma, w, h, cx + dx1 * cosA - dy0 * sinA, cy + dx1 * sinA + dy0 * cosA) +
            sampleLumaBilinear(luma, w, h, cx + dx0 * cosA - dy1 * sinA, cy + dx0 * sinA + dy1 * cosA) +
            sampleLumaBilinear(luma, w, h, cx + dx1 * cosA - dy1 * sinA, cy + dx1 * sinA + dy1 * cosA));

        grid[gy * 9 + gx] = val;
        if (val < minL) minL = val;
        if (val > maxL) maxL = val;
        sumL += val;
        sumSq += val * val;
      }
    }

    const lumaRange = Math.max(0, maxL - minL);
    const deadband = Math.max(2.5, 0.015 * lumaRange);

    let hLo = 0, hHi = 0, vLo = 0, vHi = 0;
    let mhLo = 0, mhHi = 0, mvLo = 0, mvHi = 0;

    for (let y = 0; y < 8; y++) {
      const r0 = y * 9;
      const r1 = r0 + 9;
      for (let x = 0; x < 8; x++) {
        const g00 = grid[r0 + x];
        const g10 = grid[r0 + x + 1];
        const g01 = grid[r1 + x];
        const g11 = grid[r1 + x + 1];
        const diffH = 0.5 * (g10 + g11 - (g00 + g01));
        const diffV = 0.5 * (g01 + g11 - (g00 + g10));
        const bitIdx = y * 8 + x;

        if (bitIdx < 32) {
          const bit = 1 << bitIdx;
          if (diffH > 0) hLo |= bit;
          if (Math.abs(diffH) >= deadband) mhLo |= bit;
          if (diffV > 0) vLo |= bit;
          if (Math.abs(diffV) >= deadband) mvLo |= bit;
        } else {
          const bit = 1 << (bitIdx - 32);
          if (diffH > 0) hHi |= bit;
          if (Math.abs(diffH) >= deadband) mhHi |= bit;
          if (diffV > 0) vHi |= bit;
          if (Math.abs(diffV) >= deadband) mvHi |= bit;
        }
      }
    }

    const base = ai * WORDS_PER_ANGLE;
    bank[base] = hLo >>> 0;
    bank[base + 1] = hHi >>> 0;
    bank[base + 2] = vLo >>> 0;
    bank[base + 3] = vHi >>> 0;
    bank[base + 4] = mhLo >>> 0;
    bank[base + 5] = mhHi >>> 0;
    bank[base + 6] = mvLo >>> 0;
    bank[base + 7] = mvHi >>> 0;

    if (ai === ZERO_ANGLE_IDX) {
      const meanL = sumL / 81;
      lumaStd0 = Math.sqrt(Math.max(0, sumSq / 81 - meanL * meanL));
      const actCount =
        popcount32(mhLo) + popcount32(mhHi) + popcount32(mvLo) + popcount32(mvHi);
      activeFrac0 = actCount / 128;
    }
  }

  return {
    bank,
    radialChroma,
    aspectRatio: ar,
    lumaStd: lumaStd0,
    activeFraction: activeFrac0,
    isLowEntropy: activeFrac0 < 0.25 || lumaStd0 < 8.0,
  };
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

function singleAngleMaskedDistance(
  bankA: Uint32Array,
  offA: number,
  bankB: Uint32Array,
  offB: number
): number {
  const mhLo = bankA[offA + 4] & bankB[offB + 4];
  const mhHi = bankA[offA + 5] & bankB[offB + 5];
  const mvLo = bankA[offA + 6] & bankB[offB + 6];
  const mvHi = bankA[offA + 7] & bankB[offB + 7];

  const activeH = popcount32(mhLo) + popcount32(mhHi);
  const activeV = popcount32(mvLo) + popcount32(mvHi);
  const mutualCnt = activeH + activeV;

  const unionH = popcount32(bankA[offA + 4] | bankB[offB + 4]) + popcount32(bankA[offA + 5] | bankB[offB + 5]);
  const unionV = popcount32(bankA[offA + 6] | bankB[offB + 6]) + popcount32(bankA[offA + 7] | bankB[offB + 7]);
  const unionCnt = unionH + unionV;

  if (mutualCnt < 12 || unionCnt === 0) return 64;

  const diffH =
    popcount32((bankA[offA] ^ bankB[offB]) & mhLo) +
    popcount32((bankA[offA + 1] ^ bankB[offB + 1]) & mhHi);
  const diffV =
    popcount32((bankA[offA + 2] ^ bankB[offB + 2]) & mvLo) +
    popcount32((bankA[offA + 3] ^ bankB[offB + 3]) & mvHi);

  const exactMatch = diffH === 0 && diffV === 0 && unionCnt === mutualCnt;
  let baseRate: number;
  if (activeH >= 6 && activeV >= 6) {
    const rateH = diffH / activeH;
    const rateV = diffV / activeV;
    const horizonPen = !exactMatch && activeH < 10 && activeV >= 20 ? 0.18 : 0;
    baseRate = 0.55 * rateH + 0.45 * rateV + horizonPen;
  } else if (activeH < 10 && activeV >= 20) {
    if (exactMatch) {
      baseRate = 0;
    } else {
      const rateV = diffV / activeV;
      const rateH = unionH > 0 ? 1 - Math.max(0, activeH - diffH) / unionH : 0;
      const horizonPen = rateH > 0 || diffV > 0 ? 0.18 : 0;
      baseRate = 0.55 * rateH + 0.45 * rateV + horizonPen;
    }
  } else {
    baseRate = (diffH + diffV) / mutualCnt;
  }

  const mutualDist = baseRate * 64;
  const overlapRatio = mutualCnt / unionCnt;
  const penalty = overlapRatio < 0.6 ? (0.6 - overlapRatio) * 64 : 0;
  return Math.max(0, Math.min(64, Math.round(mutualDist + penalty)));
}

function noMatch(chromaDist: number): RotationMatchResult {
  return { dist: 64, visualDist: 64, bestDeltaDeg: 0, chromaDist, isDuplicate: false };
}

/**
 * Computes rotation-tolerant similarity distance (`0..=64`) between two fingerprints,
 * enforcing aspect-ratio, rotation-invariant radial chroma, and low-entropy guards,
 * plus an optional `-2` burst-proximity boost when both have valid EXIF `capturedAtMs` ≤ 20s apart.
 */
export function rotationFingerprintDistance(
  a: RotationPerceptualFingerprint,
  b: RotationPerceptualFingerprint,
  opts?: { capturedAtMsA?: number | null; capturedAtMsB?: number | null; allowTemporalBoost?: boolean }
): RotationMatchResult {
  const arA = a.aspectRatio > 0 ? a.aspectRatio : 1;
  const arB = b.aspectRatio > 0 ? b.aspectRatio : 1;
  const arRatio = arA >= arB ? arA / arB : arB / arA;
  const chromaDist = radialChromaDistance(a, b);

  if (arRatio > MAX_ASPECT_RATIO_DIFF || chromaDist > RADIAL_CHROMA_BURST_VETO) {
    return noMatch(chromaDist);
  }

  // Low-entropy guard (blank skies / dark frames): restrict to 0° exact-only, never search angles
  if (a.isLowEntropy || b.isLowEntropy) {
    const d0 = singleAngleMaskedDistance(a.bank, ZERO_ANGLE_OFFSET, b.bank, ZERO_ANGLE_OFFSET);
    if (d0 > 2 || chromaDist > RADIAL_CHROMA_DUPLICATE_MAX) {
      return noMatch(chromaDist);
    }
    return { dist: d0, visualDist: d0, bestDeltaDeg: 0, chromaDist, isDuplicate: true };
  }

  let bestDist = 64;
  let bestDeltaDeg = 0;
  let zeroAngleDist = 64;

  for (let p = 0; p < CROSS_ANGLE_PAIRS.length; p++) {
    const [ia, ib, deltaDeg, pen] = CROSS_ANGLE_PAIRS[p];
    const raw = singleAngleMaskedDistance(
      a.bank,
      ia * WORDS_PER_ANGLE,
      b.bank,
      ib * WORDS_PER_ANGLE
    );
    if (p === 0) zeroAngleDist = raw;
    const scored = Math.min(64, raw + pen);
    if (scored < bestDist) {
      bestDist = scored;
      bestDeltaDeg = deltaDeg;
      if (bestDist === 0) break;
    }
  }

  const isDuplicate =
    zeroAngleDist <= 4 && bestDeltaDeg <= 3 && chromaDist <= RADIAL_CHROMA_DUPLICATE_MAX;

  let effDist = bestDist;
  if (
    opts?.allowTemporalBoost !== false &&
    typeof opts?.capturedAtMsA === "number" &&
    typeof opts?.capturedAtMsB === "number" &&
    opts.capturedAtMsA > 0 &&
    opts.capturedAtMsB > 0 &&
    Math.abs(opts.capturedAtMsA - opts.capturedAtMsB) <= CONSECUTIVE_BURST_WINDOW_MS &&
    chromaDist <= RADIAL_CHROMA_BURST_BOOST_MAX &&
    bestDist > 5 &&
    bestDist < 64
  ) {
    effDist = Math.max(5, bestDist - 2);
  }

  return {
    dist: effDist,
    visualDist: bestDist,
    bestDeltaDeg,
    chromaDist,
    isDuplicate,
  };
}
