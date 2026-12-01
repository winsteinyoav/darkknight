/**
 * ARCH-034 — Auto Straighten & Interactive Horizon Level Ruler Math
 *
 * Implements Spec §3.2:
 *   1. Rec.709 luminance extraction
 *   2. 3×3 Scharr gradients (Ix, Iy) on interior pixels with mag > 0.08
 *   3. Edge tangent orientation modulo 90° into [-45°, +45°)
 *   4. Magnitude-weighted 0.25° orientation histogram over [-15°, +15°] (121 bins)
 *   5. 5-tap Gaussian smoothing [1, 4, 6, 4, 1] / 16 + parabolic sub-bin peak
 *   6. Confidence gating (< 0.15 -> 0°) and 0.5° quantization in [-15°, +15°]
 */

import { acquireFloat32Scratch } from "./scratchBufferPool";

export interface AutoStraightenResult {
  angleDeg: number;
  confidence: number;
}

export interface AutoUprightResult {
  perspectiveVertical: number;
  confidence: number;
  leftTiltDeg: number;
  rightTiltDeg: number;
  edgeCount: number;
}

const MIN_ANGLE_DEG = -15.0;
const MAX_ANGLE_DEG = 15.0;
const BIN_STEP_DEG = 0.25;
const BIN_COUNT = 121; // (-15.0 .. +15.0 in 0.25° steps)
const EDGE_MAG_THRESHOLD = 0.08;
const UPRIGHT_EDGE_MAG_THRESHOLD = 0.1;
const UPRIGHT_MAX_VERT_ANGLE_DEG = 18.0;
const UPRIGHT_MAX_PERSPECTIVE = 65;
const MIN_CONFIDENCE = 0.15;
const RAD_TO_DEG = 180.0 / Math.PI;
const INV_255 = 1.0 / 255.0;
const INV_32 = 1.0 / 32.0;

function extractDownsampledLuma(
  rgba: Uint8ClampedArray,
  width: number,
  height: number
): { luma: Float32Array; gw: number; gh: number } | null {
  if (!rgba || width < 3 || height < 3 || rgba.length < width * height * 4) {
    return null;
  }
  const totalPx = width * height;
  const stride =
    totalPx > 40000 ? Math.max(1, Math.floor(Math.sqrt(totalPx / 19200))) : 1;
  const gw = Math.floor(width / stride);
  const gh = Math.floor(height / stride);
  if (gw < 3 || gh < 3) return null;

  const luma = acquireFloat32Scratch("autoStraighten.luma", gw * gh);
  for (let y = 0; y < gh; y++) {
    const srcRow = y * stride * width;
    const dstRow = y * gw;
    for (let x = 0; x < gw; x++) {
      const p = (srcRow + x * stride) << 2;
      luma[dstRow + x] =
        (0.2126 * rgba[p] + 0.7152 * rgba[p + 1] + 0.0722 * rgba[p + 2]) *
        INV_255;
    }
  }
  return { luma, gw, gh };
}

/**
 * Wraps any angle in degrees modulo 90° into the half-open interval [-45°, +45°).
 * Captures both near-horizontal horizons and near-vertical architecture.
 */
export function normalizeMod90Deg(rawDeg: number): number {
  if (!Number.isFinite(rawDeg)) return 0;
  return ((((rawDeg + 45.0) % 90.0) + 90.0) % 90.0) - 45.0;
}

/**
 * Computes the corrective straighten angle (in degrees, clamped to [-45°, +45°]
 * and quantized to 0.5° steps) for an interactive Horizon Level Ruler drag vector.
 */
export function computeHorizonRulerAngle(dx: number, dy: number): number {
  const len = Math.hypot(dx, dy);
  if (!Number.isFinite(len) || len < 4.0) return 0;
  const rawDeg = Math.atan2(dy, dx) * RAD_TO_DEG;
  const mod90 = normalizeMod90Deg(rawDeg);
  const corrective = -Math.round(mod90 * 2.0) / 2.0;
  const clamped = Math.max(-45.0, Math.min(45.0, corrective));
  return Math.abs(clamped) < 1e-6 ? 0 : clamped;
}

/**
 * Detects the dominant horizon / architectural tilt angle from an RGBA buffer
 * using 3×3 Scharr gradients and a smoothed orientation histogram.
 * Runs in < 4 ms at 160×120 (automatically strided for larger buffers).
 */
export function detectHorizonAngle(
  rgba: Uint8ClampedArray,
  width: number,
  height: number
): AutoStraightenResult {
  const plane = extractDownsampledLuma(rgba, width, height);
  if (!plane) {
    return { angleDeg: 0, confidence: 0 };
  }
  const { luma, gw, gh } = plane;

  // 2. 3x3 Scharr gradients + orientation histogram in [-15°, +15°]
  const hist = new Float64Array(BIN_COUNT);
  let totalEdgeWeight = 0;
  let edgeCount = 0;

  for (let y = 1; y < gh - 1; y++) {
    const rowPrev = (y - 1) * gw;
    const rowCurr = y * gw;
    const rowNext = (y + 1) * gw;

    for (let x = 1; x < gw - 1; x++) {
      const tl = luma[rowPrev + x - 1];
      const tm = luma[rowPrev + x];
      const tr = luma[rowPrev + x + 1];
      const ml = luma[rowCurr + x - 1];
      const mr = luma[rowCurr + x + 1];
      const bl = luma[rowNext + x - 1];
      const bm = luma[rowNext + x];
      const br = luma[rowNext + x + 1];

      const ix = (3.0 * (tr - tl + br - bl) + 10.0 * (mr - ml)) * INV_32;
      const iy = (3.0 * (bl - tl + br - tr) + 10.0 * (bm - tm)) * INV_32;
      const mag = Math.hypot(ix, iy);
      if (mag <= EDGE_MAG_THRESHOLD) continue;

      totalEdgeWeight += mag;
      edgeCount += 1;

      // Edge tangent vector is (-iy, ix); orientation angle in screen coords
      const tangentDeg = Math.atan2(ix, -iy) * RAD_TO_DEG;
      const mod90 = normalizeMod90Deg(tangentDeg);

      if (mod90 >= MIN_ANGLE_DEG && mod90 <= MAX_ANGLE_DEG) {
        const binF = (mod90 - MIN_ANGLE_DEG) / BIN_STEP_DEG;
        const b0 = Math.floor(binF);
        const frac = binF - b0;
        if (b0 >= 0 && b0 < BIN_COUNT) {
          hist[b0] += mag * (1.0 - frac);
        }
        if (b0 + 1 >= 0 && b0 + 1 < BIN_COUNT) {
          hist[b0 + 1] += mag * frac;
        }
      }
    }
  }

  if (edgeCount < 8 || totalEdgeWeight <= 1e-6) {
    return { angleDeg: 0, confidence: 0 };
  }

  // 3. 5-tap Gaussian smoothing [1, 4, 6, 4, 1] / 16
  const smooth = new Float64Array(BIN_COUNT);
  let peakIdx = 0;
  let peakVal = -1;

  for (let i = 0; i < BIN_COUNT; i++) {
    const vM2 = i >= 2 ? hist[i - 2] : hist[0];
    const vM1 = i >= 1 ? hist[i - 1] : hist[0];
    const v0 = hist[i];
    const vP1 = i + 1 < BIN_COUNT ? hist[i + 1] : hist[BIN_COUNT - 1];
    const vP2 = i + 2 < BIN_COUNT ? hist[i + 2] : hist[BIN_COUNT - 1];
    const sVal = (vM2 + 4.0 * vM1 + 6.0 * v0 + 4.0 * vP1 + vP2) * 0.0625;
    smooth[i] = sVal;
    if (sVal > peakVal) {
      peakVal = sVal;
      peakIdx = i;
    }
  }

  // 4. Confidence ratio = energy concentrated within ±1° (4 bins) of peak / total edge weight
  let peakWindowSum = 0;
  const winLo = Math.max(0, peakIdx - 4);
  const winHi = Math.min(BIN_COUNT - 1, peakIdx + 4);
  for (let i = winLo; i <= winHi; i++) {
    peakWindowSum += smooth[i];
  }
  const confidence = Math.max(0, Math.min(1, peakWindowSum / totalEdgeWeight));

  if (confidence < MIN_CONFIDENCE || peakVal <= 1e-6) {
    return { angleDeg: 0, confidence };
  }

  // 5. Parabolic sub-bin peak interpolation
  let refinedBin = peakIdx;
  if (peakIdx > 0 && peakIdx < BIN_COUNT - 1) {
    const yL = smooth[peakIdx - 1];
    const yC = smooth[peakIdx];
    const yR = smooth[peakIdx + 1];
    const denom = yL - 2.0 * yC + yR;
    if (Math.abs(denom) > 1e-9) {
      const delta = Math.max(-0.5, Math.min(0.5, (0.5 * (yL - yR)) / denom));
      refinedBin = peakIdx + delta;
    }
  }

  const tiltDeg = MIN_ANGLE_DEG + refinedBin * BIN_STEP_DEG;
  const corrective = -Math.round(tiltDeg * 2.0) / 2.0;
  const clamped = Math.max(MIN_ANGLE_DEG, Math.min(MAX_ANGLE_DEG, corrective));
  const angleDeg = Math.abs(clamped) < 1e-6 ? 0 : clamped;

  return { angleDeg, confidence };
}

/**
 * ARCH-044 — 1-Click Auto Upright Vertical Convergence Solver (< 4 ms at 160x120).
 *
 * Collects strong near-vertical Scharr edges (|angleFromVertical| <= 18°, mag > 0.10)
 * in the left (x < 0.42w) vs right (x > 0.58w) halves, computes magnitude-weighted
 * dominant tilts, and returns the corrective `perspectiveVertical` in [-65, +65].
 */
export function detectVerticalKeystone(
  rgba: Uint8ClampedArray,
  width: number,
  height: number
): AutoUprightResult {
  const plane = extractDownsampledLuma(rgba, width, height);
  if (!plane) {
    return {
      perspectiveVertical: 0,
      confidence: 0,
      leftTiltDeg: 0,
      rightTiltDeg: 0,
      edgeCount: 0,
    };
  }

  const { luma, gw, gh } = plane;
  const leftBound = gw * 0.42;
  const rightBound = gw * 0.58;

  let leftWeightSum = 0;
  let leftAngleSum = 0;
  let leftAngleSqSum = 0;
  let leftCount = 0;

  let rightWeightSum = 0;
  let rightAngleSum = 0;
  let rightAngleSqSum = 0;
  let rightCount = 0;

  for (let y = 1; y < gh - 1; y++) {
    const rowPrev = (y - 1) * gw;
    const rowCurr = y * gw;
    const rowNext = (y + 1) * gw;

    for (let x = 1; x < gw - 1; x++) {
      const isLeft = x < leftBound;
      const isRight = !isLeft && x > rightBound;
      if (!isLeft && !isRight) continue;

      const tl = luma[rowPrev + x - 1];
      const tm = luma[rowPrev + x];
      const tr = luma[rowPrev + x + 1];
      const ml = luma[rowCurr + x - 1];
      const mr = luma[rowCurr + x + 1];
      const bl = luma[rowNext + x - 1];
      const bm = luma[rowNext + x];
      const br = luma[rowNext + x + 1];

      const ix = (3.0 * (tr - tl + br - bl) + 10.0 * (mr - ml)) * INV_32;
      const iy = (3.0 * (bl - tl + br - tr) + 10.0 * (bm - tm)) * INV_32;
      const mag = Math.hypot(ix, iy);
      if (mag <= UPRIGHT_EDGE_MAG_THRESHOLD) continue;

      const absIx = Math.abs(ix);
      if (absIx < 1e-6) continue;
      // Downward edge tangent: (tx, ty) = ix >= 0 ? (-iy, ix) : (iy, -ix)
      const tx = ix >= 0 ? -iy : iy;
      const angleFromVertDeg = Math.atan2(tx, absIx) * RAD_TO_DEG;
      if (Math.abs(angleFromVertDeg) > UPRIGHT_MAX_VERT_ANGLE_DEG) continue;

      if (isLeft) {
        leftWeightSum += mag;
        leftAngleSum += mag * angleFromVertDeg;
        leftAngleSqSum += mag * angleFromVertDeg * angleFromVertDeg;
        leftCount += 1;
      } else {
        rightWeightSum += mag;
        rightAngleSum += mag * angleFromVertDeg;
        rightAngleSqSum += mag * angleFromVertDeg * angleFromVertDeg;
        rightCount += 1;
      }
    }
  }

  const edgeCount = leftCount + rightCount;
  if (
    leftCount < 6 ||
    rightCount < 6 ||
    leftWeightSum <= 1e-4 ||
    rightWeightSum <= 1e-4
  ) {
    return {
      perspectiveVertical: 0,
      confidence: 0,
      leftTiltDeg: 0,
      rightTiltDeg: 0,
      edgeCount,
    };
  }

  const leftTiltDeg = leftAngleSum / leftWeightSum;
  const rightTiltDeg = rightAngleSum / rightWeightSum;

  const leftVar = Math.max(0, leftAngleSqSum / leftWeightSum - leftTiltDeg * leftTiltDeg);
  const rightVar = Math.max(0, rightAngleSqSum / rightWeightSum - rightTiltDeg * rightTiltDeg);
  const coherence = 1.0 / (1.0 + 0.15 * Math.sqrt(0.5 * (leftVar + rightVar)));
  const support = Math.min(1.0, edgeCount / 40.0);
  const balance = Math.min(leftCount, rightCount) / Math.max(leftCount, rightCount);
  const confidence = Math.max(
    0,
    Math.min(1, coherence * support * (0.5 + 0.5 * balance))
  );

  if (confidence < MIN_CONFIDENCE) {
    return {
      perspectiveVertical: 0,
      confidence,
      leftTiltDeg,
      rightTiltDeg,
      edgeCount,
    };
  }

  const raw = Math.round((leftTiltDeg - rightTiltDeg) * 4.5);
  const clamped = Math.max(
    -UPRIGHT_MAX_PERSPECTIVE,
    Math.min(UPRIGHT_MAX_PERSPECTIVE, raw)
  );
  const perspectiveVertical = clamped === 0 ? 0 : clamped;

  return {
    perspectiveVertical,
    confidence,
    leftTiltDeg,
    rightTiltDeg,
    edgeCount,
  };
}
