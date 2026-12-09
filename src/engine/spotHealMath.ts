/**
 * Sprint 07 / Deepening D12 (ARCH-053) / Sprint 2 (v0.82.0) — Spot Removal (Heal & Clone) Math Engine
 *
 * Pure-TS implementations matching WebGL2 (`colorPass.frag.ts`) for:
 *  - Auto Source Selection & Feathered Radial/Capsule Alpha
 *  - Exact 16-Tap 2D Analytic Poisson Kernel Circular Heal (FULL 1.00 seamless matching, zero stamped disc)
 *  - Freeform Polyline Brushstroke Clone & Harmonic SOR Membrane Heal (`spot.points.length >= 2`)
 *  - RGBA8 Image Buffer Processing
 */

import {
  DEFAULT_SPOT_RADIUS,
  MAX_SPOTS,
  SpotMode,
  SpotRemoval,
  clampSpotFeather,
  clampSpotOpacity,
  clampSpotRadius,
  clampUnit,
} from "../types/masteryTools";
import {
  applyContentAwareFillRgba,
  applyPetEyeRgba,
  applyRedEyeRgba,
} from "./retouchFill";

/** 16 evenly spaced unit-circle directions for exact 2D analytic Poisson kernel heal. */
const POISSON_RIM_DIRS_X = new Float64Array(16);
const POISSON_RIM_DIRS_Y = new Float64Array(16);
for (let k = 0; k < 16; k++) {
  const angle = (k * Math.PI * 2) / 16;
  POISSON_RIM_DIRS_X[k] = Math.cos(angle);
  POISSON_RIM_DIRS_Y[k] = Math.sin(angle);
}

const MAX_MEMBRANE_DIM = 384;

function smoothstep(edge0: number, edge1: number, x: number): number {
  const span = edge1 - edge0;
  if (span <= 1e-6) {
    return x >= edge1 ? 1 : 0;
  }
  const t = clampUnit((x - edge0) / span);
  return t * t * (3 - 2 * t);
}

/**
 * Computes aspect-corrected shortest distance from normalized `(u, v)` to a polyline capsule.
 */
export function distanceToPolylineUv(
  u: number,
  v: number,
  points: ReadonlyArray<readonly [number, number]>,
  aspect: number
): number {
  const safeAspect = Math.max(aspect, 1e-4);
  if (points.length === 0) return Infinity;
  if (points.length === 1) {
    return Math.hypot((u - points[0][0]) * safeAspect, v - points[0][1]);
  }
  let best = Infinity;
  for (let i = 0; i < points.length - 1; i++) {
    const ax = points[i][0];
    const ay = points[i][1];
    const bx = points[i + 1][0];
    const by = points[i + 1][1];
    const abx = (bx - ax) * safeAspect;
    const aby = by - ay;
    const lenSq = abx * abx + aby * aby;
    const t =
      lenSq <= 1e-12
        ? 0
        : clampUnit(((u - ax) * safeAspect * abx + (v - ay) * aby) / lenSq);
    const px = ax + (bx - ax) * t;
    const py = ay + (by - ay) * t;
    const d = Math.hypot((u - px) * safeAspect, v - py);
    if (d < best) best = d;
  }
  return best;
}

/**
 * Computes a clean, non-overlapping auto source coordinate `(sourceX, sourceY)`
 * clamped to `[0.05, 0.95]` when placing a new Spot Removal pin at `(tx, ty)`.
 *
 * Matches Section 5.1 default offset `(+0.07, -0.03)` while automatically flipping
 * direction near the right/top frame edges so the source never collapses onto the target.
 */
export function computeAutoSpotSource(
  tx: number,
  ty: number,
  radius = DEFAULT_SPOT_RADIUS
): { sourceX: number; sourceY: number } {
  const safeTx = clampUnit(tx, 0.5);
  const safeTy = clampUnit(ty, 0.5);
  const safeRadius = clampSpotRadius(radius);

  const stepX = Math.max(0.07, safeRadius * 2.2);
  const stepY = 0.03;

  const canGoRight = safeTx + stepX <= 0.95;
  const rawX = canGoRight ? safeTx + stepX : safeTx - stepX;

  const canGoUp = safeTy - stepY >= 0.05;
  const rawY = canGoUp ? safeTy - stepY : safeTy + stepY;

  return {
    sourceX: Math.min(0.95, Math.max(0.05, rawX)),
    sourceY: Math.min(0.95, Math.max(0.05, rawY)),
  };
}

/**
 * Computes the feathered radial (or capsule polyline) mask alpha in `[0, 1]` for a pixel
 * at `(u, v)` under Spot Removal pin `spot` on an image of aspect ratio `width / height`.
 */
export function computeSpotFeatherAlpha(
  u: number,
  v: number,
  spot: Pick<SpotRemoval, "targetX" | "targetY" | "radius" | "feather" | "opacity" | "points">,
  aspect: number
): number {
  const safeAspect = Math.max(aspect, 1e-4);
  const radius = clampSpotRadius(spot.radius);
  const dist =
    Array.isArray(spot.points) && spot.points.length >= 2
      ? distanceToPolylineUv(u, v, spot.points, safeAspect)
      : Math.hypot((u - spot.targetX) * safeAspect, v - spot.targetY);

  if (dist >= radius) {
    return 0;
  }

  const feather = clampSpotFeather(spot.feather);
  const opacity = clampSpotOpacity(spot.opacity);
  const inner = radius * Math.min(0.999, Math.max(0.0, 1.0 - feather / 100.0));
  return (1.0 - smoothstep(inner, radius, dist)) * (opacity / 100.0);
}

/**
 * Blends a target pixel with a source patch pixel using `"clone"` or FULL `1.00` seamless `"heal"` math.
 */
export function blendSpotPixel(
  targetRgb: readonly [number, number, number],
  sourceRgb: readonly [number, number, number],
  alpha: number,
  mode: SpotMode,
  targetRingMean?: readonly [number, number, number],
  sourceRingMean?: readonly [number, number, number]
): [number, number, number] {
  const a = clampUnit(alpha);
  if (a <= 1e-6) {
    return [
      clampUnit(targetRgb[0]),
      clampUnit(targetRgb[1]),
      clampUnit(targetRgb[2]),
    ];
  }

  let pr = sourceRgb[0];
  let pg = sourceRgb[1];
  let pb = sourceRgb[2];

  if (mode === "heal" && targetRingMean && sourceRingMean) {
    pr = clampUnit(pr + (targetRingMean[0] - sourceRingMean[0]));
    pg = clampUnit(pg + (targetRingMean[1] - sourceRingMean[1]));
    pb = clampUnit(pb + (targetRingMean[2] - sourceRingMean[2]));
  } else {
    pr = clampUnit(pr);
    pg = clampUnit(pg);
    pb = clampUnit(pb);
  }

  return [
    clampUnit(targetRgb[0] * (1 - a) + pr * a),
    clampUnit(targetRgb[1] * (1 - a) + pg * a),
    clampUnit(targetRgb[2] * (1 - a) + pb * a),
  ];
}

function sampleRgbaBilinear(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  u: number,
  v: number
): [number, number, number] {
  const wm1 = Math.max(0, width - 1);
  const hm1 = Math.max(0, height - 1);
  const fx = clampUnit(u) * wm1;
  const fy = clampUnit(v) * hm1;
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const x1 = x0 < wm1 ? x0 + 1 : wm1;
  const y1 = y0 < hm1 ? y0 + 1 : hm1;
  const tx = fx - x0;
  const ty = fy - y0;
  const itx = 1 - tx;
  const ity = 1 - ty;
  const w00 = itx * ity;
  const w10 = tx * ity;
  const w01 = itx * ty;
  const w11 = tx * ty;
  const i00 = (y0 * width + x0) * 4;
  const i10 = (y0 * width + x1) * 4;
  const i01 = (y1 * width + x0) * 4;
  const i11 = (y1 * width + x1) * 4;
  const inv255 = 1 / 255;
  return [
    (rgba[i00] * w00 + rgba[i10] * w10 + rgba[i01] * w01 + rgba[i11] * w11) * inv255,
    (rgba[i00 + 1] * w00 + rgba[i10 + 1] * w10 + rgba[i01 + 1] * w01 + rgba[i11 + 1] * w11) * inv255,
    (rgba[i00 + 2] * w00 + rgba[i10 + 2] * w10 + rgba[i01 + 2] * w01 + rgba[i11 + 2] * w11) * inv255,
  ];
}

/**
 * Solves a freeform polyline brushstroke (`spot.points.length >= 2`) in `mode === "clone"`
 * or `mode === "heal"` directly in-place on `rgba` (which may be a full buffer or tight local ROI).
 *
 * - `"clone"`: feathered capsule copy from shifted donor `(u + sourceX - targetX, v + sourceY - targetY)`.
 * - `"heal"`: 1:1 donor high-frequency texture transfer + fast boundary-initialized Gauss-Seidel SOR
 *   harmonic membrane solver (`nabla^2 Delta = 0`, `omega = 1.75`) inside the capsule mask for
 *   zero-seam illumination & color gradient continuity.
 */
export function applyFreeformSpotBrushRgba(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  spot: SpotRemoval
): void {
  if (
    width < 2 ||
    height < 2 ||
    rgba.length < width * height * 4 ||
    (spot.mode !== "heal" && spot.mode !== "clone") ||
    !Array.isArray(spot.points) ||
    spot.points.length < 2 ||
    !Number.isFinite(spot.radius) ||
    spot.radius <= 0
  ) {
    return;
  }

  const pts = spot.points;
  const aspect = width / Math.max(height, 1);
  const radius = spot.radius;
  const ru = radius / Math.max(aspect, 1e-4);
  const feather = clampSpotFeather(spot.feather);
  const opacity = clampSpotOpacity(spot.opacity) / 100;
  const inner = radius * Math.min(0.999, Math.max(0, 1 - feather / 100));

  let minU = 1;
  let maxU = 0;
  let minV = 1;
  let maxV = 0;
  for (let i = 0; i < pts.length; i++) {
    const pu = pts[i][0];
    const pv = pts[i][1];
    if (pu < minU) minU = pu;
    if (pu > maxU) maxU = pu;
    if (pv < minV) minV = pv;
    if (pv > maxV) maxV = pv;
  }

  const marginPx = 4;
  const bx0 = Math.max(0, Math.floor((minU - ru) * (width - 1)) - marginPx);
  const bx1 = Math.min(width, Math.ceil((maxU + ru) * (width - 1)) + marginPx + 1);
  const by0 = Math.max(0, Math.floor((minV - radius) * (height - 1)) - marginPx);
  const by1 = Math.min(height, Math.ceil((maxV + radius) * (height - 1)) + marginPx + 1);
  const bw = bx1 - bx0;
  const bh = by1 - by0;
  if (bw < 2 || bh < 2) return;

  const shiftU = (Number.isFinite(spot.sourceX) ? spot.sourceX : spot.targetX) -
    (Number.isFinite(spot.targetX) ? spot.targetX : pts[0][0]);
  const shiftV = (Number.isFinite(spot.sourceY) ? spot.sourceY : spot.targetY) -
    (Number.isFinite(spot.targetY) ? spot.targetY : pts[0][1]);

  const invWm1 = width > 1 ? 1 / (width - 1) : 0;
  const invHm1 = height > 1 ? 1 / (height - 1) : 0;
  const inv255 = 1 / 255;

  const totalPx = bw * bh;
  const alphaBuf = new Float32Array(totalPx);
  const srcBuf = new Float32Array(totalPx * 3);
  const tgtBuf = new Float32Array(totalPx * 3);
  let activeCount = 0;

  for (let ly = 0; ly < bh; ly++) {
    const gy = by0 + ly;
    const v = gy * invHm1;
    const rowOff = ly * bw;
    for (let lx = 0; lx < bw; lx++) {
      const gx = bx0 + lx;
      const u = gx * invWm1;
      const li = rowOff + lx;
      const gIdx = (gy * width + gx) * 4;
      const o3 = li * 3;
      tgtBuf[o3] = rgba[gIdx] * inv255;
      tgtBuf[o3 + 1] = rgba[gIdx + 1] * inv255;
      tgtBuf[o3 + 2] = rgba[gIdx + 2] * inv255;

      const d = distanceToPolylineUv(u, v, pts, aspect);
      if (d < radius) {
        const a = (1 - smoothstep(inner, radius, d)) * opacity;
        alphaBuf[li] = a;
        if (a > 1e-4) activeCount++;
      }

      // Sample shifted donor RGB from unmodified source image
      const [sr, sg, sb] = sampleRgbaBilinear(rgba, width, height, u + shiftU, v + shiftV);
      srcBuf[o3] = sr;
      srcBuf[o3 + 1] = sg;
      srcBuf[o3 + 2] = sb;
    }
  }

  if (activeCount === 0) return;

  if (spot.mode === "clone") {
    for (let ly = 0; ly < bh; ly++) {
      const gy = by0 + ly;
      const rowOff = ly * bw;
      for (let lx = 0; lx < bw; lx++) {
        const li = rowOff + lx;
        const a = alphaBuf[li];
        if (a <= 1e-4) continue;
        const o3 = li * 3;
        const gIdx = (gy * width + (bx0 + lx)) * 4;
        rgba[gIdx] = Math.round(clampUnit(tgtBuf[o3] * (1 - a) + srcBuf[o3] * a) * 255);
        rgba[gIdx + 1] = Math.round(clampUnit(tgtBuf[o3 + 1] * (1 - a) + srcBuf[o3 + 1] * a) * 255);
        rgba[gIdx + 2] = Math.round(clampUnit(tgtBuf[o3 + 2] * (1 - a) + srcBuf[o3 + 2] * a) * 255);
      }
    }
    return;
  }

  // mode === "heal": Solve smooth harmonic illumination membrane nabla^2(Delta) = 0 inside capsule mask
  // Cap membrane grid at MAX_MEMBRANE_DIM (384px) while preserving 100% 1:1 native donor texture in srcBuf.
  const mScale = Math.max(bw, bh) > MAX_MEMBRANE_DIM ? MAX_MEMBRANE_DIM / Math.max(bw, bh) : 1;
  const mw = Math.max(4, Math.min(bw, Math.round(bw * mScale)));
  const mh = Math.max(4, Math.min(bh, Math.round(bh * mScale)));

  const mMask = new Uint8Array(mw * mh);
  const delta = new Float32Array(mw * mh * 3);
  let maskedCount = 0;
  let hx0 = mw;
  let hx1 = -1;
  let hy0 = mh;
  let hy1 = -1;

  for (let my = 0; my < mh; my++) {
    const ly = mw === bw && mh === bh ? my : Math.min(bh - 1, Math.floor(((my + 0.5) * bh) / mh));
    const v = (by0 + ly) * invHm1;
    for (let mx = 0; mx < mw; mx++) {
      const lx = mw === bw && mh === bh ? mx : Math.min(bw - 1, Math.floor(((mx + 0.5) * bw) / mw));
      const u = (bx0 + lx) * invWm1;
      const mi = my * mw + mx;
      const d = distanceToPolylineUv(u, v, pts, aspect);
      if (d < radius) {
        mMask[mi] = 1;
        maskedCount++;
        if (mx < hx0) hx0 = mx;
        if (mx > hx1) hx1 = mx;
        if (my < hy0) hy0 = my;
        if (my > hy1) hy1 = my;
      } else {
        const o3 = (ly * bw + lx) * 3;
        const d3 = mi * 3;
        delta[d3] = tgtBuf[o3] - srcBuf[o3];
        delta[d3 + 1] = tgtBuf[o3 + 1] - srcBuf[o3 + 1];
        delta[d3 + 2] = tgtBuf[o3 + 2] - srcBuf[o3 + 2];
      }
    }
  }

  if (maskedCount > 0) {
    // Collect exterior boundary rim pixels (4-adjacent to masked interior)
    const rimX: number[] = [];
    const rimY: number[] = [];
    const rimR: number[] = [];
    const rimG: number[] = [];
    const rimB: number[] = [];

    for (let my = 0; my < mh; my++) {
      const row = my * mw;
      for (let mx = 0; mx < mw; mx++) {
        const mi = row + mx;
        if (mMask[mi]) continue;
        const adj =
          (mx > 0 && mMask[mi - 1] === 1) ||
          (mx + 1 < mw && mMask[mi + 1] === 1) ||
          (my > 0 && mMask[mi - mw] === 1) ||
          (my + 1 < mh && mMask[mi + mw] === 1);
        if (adj) {
          const d3 = mi * 3;
          rimX.push(mx);
          rimY.push(my);
          rimR.push(delta[d3]);
          rimG.push(delta[d3 + 1]);
          rimB.push(delta[d3 + 2]);
        }
      }
    }

    // Zero-leakage boundary-IDW initialization inside the capsule mask
    if (rimX.length > 0) {
      const maxSamples = 64;
      const step = rimX.length > maxSamples ? rimX.length / maxSamples : 1;
      const sCount = Math.min(rimX.length, maxSamples);
      const sx = new Float32Array(sCount);
      const sy = new Float32Array(sCount);
      const sr = new Float32Array(sCount);
      const sg = new Float32Array(sCount);
      const sb = new Float32Array(sCount);
      for (let k = 0; k < sCount; k++) {
        const idx = Math.min(rimX.length - 1, Math.floor(k * step));
        sx[k] = rimX[idx];
        sy[k] = rimY[idx];
        sr[k] = rimR[idx];
        sg[k] = rimG[idx];
        sb[k] = rimB[idx];
      }

      for (let my = hy0; my <= hy1; my++) {
        const row = my * mw;
        for (let mx = hx0; mx <= hx1; mx++) {
          const mi = row + mx;
          if (!mMask[mi]) continue;
          let sumR = 0;
          let sumG = 0;
          let sumB = 0;
          let sumW = 0;
          for (let k = 0; k < sCount; k++) {
            const dx = mx - sx[k];
            const dy = my - sy[k];
            const w = 1 / (dx * dx + dy * dy + 0.5);
            sumR += w * sr[k];
            sumG += w * sg[k];
            sumB += w * sb[k];
            sumW += w;
          }
          const invW = sumW > 1e-8 ? 1 / sumW : 0;
          const d3 = mi * 3;
          delta[d3] = sumR * invW;
          delta[d3 + 1] = sumG * invW;
          delta[d3 + 2] = sumB * invW;
        }
      }
    }

    // Fast Red-Black Gauss-Seidel SOR (omega = 1.75) to solve nabla^2(Delta) = 0
    const omega = 1.75;
    const maxIters = 80;
    for (let iter = 0; iter < maxIters; iter++) {
      let maxDiff = 0;
      for (let parity = 0; parity < 2; parity++) {
        for (let my = hy0; my <= hy1; my++) {
          const row = my * mw;
          const startX = hx0 + (((hx0 + my) & 1) === parity ? 0 : 1);
          for (let mx = startX; mx <= hx1; mx += 2) {
            const mi = row + mx;
            if (!mMask[mi]) continue;
            let count = 0;
            let nr = 0;
            let ng = 0;
            let nb = 0;
            if (mx > 0) {
              const n3 = (mi - 1) * 3;
              nr += delta[n3]; ng += delta[n3 + 1]; nb += delta[n3 + 2]; count++;
            }
            if (mx + 1 < mw) {
              const n3 = (mi + 1) * 3;
              nr += delta[n3]; ng += delta[n3 + 1]; nb += delta[n3 + 2]; count++;
            }
            if (my > 0) {
              const n3 = (mi - mw) * 3;
              nr += delta[n3]; ng += delta[n3 + 1]; nb += delta[n3 + 2]; count++;
            }
            if (my + 1 < mh) {
              const n3 = (mi + mw) * 3;
              nr += delta[n3]; ng += delta[n3 + 1]; nb += delta[n3 + 2]; count++;
            }
            if (count === 0) continue;
            const invC = 1 / count;
            const d3 = mi * 3;
            const dR = nr * invC - delta[d3];
            const dG = ng * invC - delta[d3 + 1];
            const dB = nb * invC - delta[d3 + 2];
            delta[d3] += omega * dR;
            delta[d3 + 1] += omega * dG;
            delta[d3 + 2] += omega * dB;
            const stepMax = Math.max(Math.abs(dR), Math.abs(dG), Math.abs(dB));
            if (stepMax > maxDiff) maxDiff = stepMax;
          }
        }
      }
      if (maxDiff < 2e-4) break;
    }
  }

  // Composite full 1:1 native donor texture + smooth harmonic membrane Delta
  const sameRes = mw === bw && mh === bh;
  for (let ly = 0; ly < bh; ly++) {
    const gy = by0 + ly;
    const rowOff = ly * bw;
    const fy = sameRes ? ly : Math.min(mh - 1, Math.max(0, ((ly + 0.5) * mh) / bh - 0.5));
    const iy0 = Math.floor(fy);
    const iy1 = Math.min(mh - 1, iy0 + 1);
    const ty = fy - iy0;
    const ity = 1 - ty;
    for (let lx = 0; lx < bw; lx++) {
      const li = rowOff + lx;
      const a = alphaBuf[li];
      if (a <= 1e-4) continue;
      let dR: number;
      let dG: number;
      let dB: number;
      if (sameRes) {
        const d3 = li * 3;
        dR = delta[d3];
        dG = delta[d3 + 1];
        dB = delta[d3 + 2];
      } else {
        const fx = Math.min(mw - 1, Math.max(0, ((lx + 0.5) * mw) / bw - 0.5));
        const ix0 = Math.floor(fx);
        const ix1 = Math.min(mw - 1, ix0 + 1);
        const tx = fx - ix0;
        const itx = 1 - tx;
        const w00 = itx * ity;
        const w10 = tx * ity;
        const w01 = itx * ty;
        const w11 = tx * ty;
        const i00 = (iy0 * mw + ix0) * 3;
        const i10 = (iy0 * mw + ix1) * 3;
        const i01 = (iy1 * mw + ix0) * 3;
        const i11 = (iy1 * mw + ix1) * 3;
        dR = delta[i00] * w00 + delta[i10] * w10 + delta[i01] * w01 + delta[i11] * w11;
        dG = delta[i00 + 1] * w00 + delta[i10 + 1] * w10 + delta[i01 + 1] * w01 + delta[i11 + 1] * w11;
        dB = delta[i00 + 2] * w00 + delta[i10 + 2] * w10 + delta[i01 + 2] * w01 + delta[i11 + 2] * w11;
      }

      const o3 = li * 3;
      const pr = clampUnit(srcBuf[o3] + dR);
      const pg = clampUnit(srcBuf[o3 + 1] + dG);
      const pb = clampUnit(srcBuf[o3 + 2] + dB);
      const gIdx = (gy * width + (bx0 + lx)) * 4;
      rgba[gIdx] = Math.round(clampUnit(tgtBuf[o3] * (1 - a) + pr * a) * 255);
      rgba[gIdx + 1] = Math.round(clampUnit(tgtBuf[o3 + 1] * (1 - a) + pg * a) * 255);
      rgba[gIdx + 2] = Math.round(clampUnit(tgtBuf[o3 + 2] * (1 - a) + pb * a) * 255);
    }
  }
}

/**
 * Pure-TS reference implementation of Spot Removal on an RGBA8 image buffer.
 * Returns a new `Uint8ClampedArray` without mutating the input buffer.
 *
 * Parity-matched to `colorPass.frag.ts` (16-tap analytic Poisson kernel with FULL 1.00
 * seamless illumination matching for circular heal) and `webglRetouchCache.ts`
 * (freeform polyline capsule heal/clone + multi-scale PatchMatch content-aware remove).
 */
export function applySpotsToImageBuffer(
  sourceRgba: Uint8ClampedArray,
  width: number,
  height: number,
  spots: readonly SpotRemoval[]
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(sourceRgba);
  const count = Math.min(MAX_SPOTS, spots.length);
  if (count === 0 || width <= 0 || height <= 0) {
    return out;
  }

  const aspect = width / Math.max(height, 1);
  const invW = width > 1 ? 1 / (width - 1) : 0;
  const invH = height > 1 ? 1 / (height - 1) : 0;

  const rimDeltaR = new Float64Array(16);
  const rimDeltaG = new Float64Array(16);
  const rimDeltaB = new Float64Array(16);

  for (let sIdx = 0; sIdx < count; sIdx++) {
    const spot = spots[sIdx];
    if (spot.mode === "remove") {
      applyContentAwareFillRgba(out, width, height, spot);
      continue;
    }
    if (spot.mode === "redeye") {
      applyRedEyeRgba(out, width, height, spot);
      continue;
    }
    if (spot.mode === "peteye") {
      applyPetEyeRgba(out, width, height, spot);
      continue;
    }
    if (Array.isArray(spot.points) && spot.points.length >= 2) {
      applyFreeformSpotBrushRgba(out, width, height, spot);
      continue;
    }

    const radius = clampSpotRadius(spot.radius);
    const snapshot = new Uint8ClampedArray(out);
    const isHeal = spot.mode === "heal";
    const rimRadius =
      radius * height < 3.0
        ? Math.max(radius * 1.04, radius + 1.0 / Math.max(height, 1))
        : radius * 1.04;
    const rimRx = rimRadius / Math.max(aspect, 1e-4);
    const rimRy = rimRadius;

    if (isHeal) {
      for (let k = 0; k < 16; k++) {
        const du = POISSON_RIM_DIRS_X[k] * rimRx;
        const dv = POISSON_RIM_DIRS_Y[k] * rimRy;
        const tgtRim = sampleRgbaBilinear(snapshot, width, height, spot.targetX + du, spot.targetY + dv);
        const srcRim = sampleRgbaBilinear(snapshot, width, height, spot.sourceX + du, spot.sourceY + dv);
        rimDeltaR[k] = tgtRim[0] - srcRim[0];
        rimDeltaG[k] = tgtRim[1] - srcRim[1];
        rimDeltaB[k] = tgtRim[2] - srcRim[2];
      }
    }

    const rxUv = radius / Math.max(aspect, 1e-4);
    const minX = Math.max(0, Math.floor((spot.targetX - rxUv) * (width - 1)) - 1);
    const maxX = Math.min(width - 1, Math.ceil((spot.targetX + rxUv) * (width - 1)) + 1);
    const minY = Math.max(0, Math.floor((spot.targetY - radius) * (height - 1)) - 1);
    const maxY = Math.min(height - 1, Math.ceil((spot.targetY + radius) * (height - 1)) + 1);

    for (let py = minY; py <= maxY; py++) {
      const v = py * invH;
      const dy = v - spot.targetY;
      for (let px = minX; px <= maxX; px++) {
        const u = px * invW;
        const alpha = computeSpotFeatherAlpha(u, v, spot, aspect);
        if (alpha <= 1e-6) continue;

        const srcU = clampUnit(spot.sourceX + (u - spot.targetX));
        const srcV = clampUnit(spot.sourceY + (v - spot.targetY));
        const srcRgb = sampleRgbaBilinear(snapshot, width, height, srcU, srcV);

        const idx = (py * width + px) * 4;
        const tgtR = snapshot[idx] / 255;
        const tgtG = snapshot[idx + 1] / 255;
        const tgtB = snapshot[idx + 2] / 255;

        let pr = srcRgb[0];
        let pg = srcRgb[1];
        let pb = srcRgb[2];

        if (isHeal) {
          const dx = (u - spot.targetX) * aspect;
          let zx = dx / Math.max(rimRadius, 1e-5);
          let zy = dy / Math.max(rimRadius, 1e-5);
          const zLen = Math.hypot(zx, zy);
          if (zLen > 0.96) {
            const s = 0.96 / zLen;
            zx *= s;
            zy *= s;
          }
          const oneMinusR2 = Math.max(0.01, 1.0 - (zx * zx + zy * zy));
          let sumR = 0;
          let sumG = 0;
          let sumB = 0;
          let sumW = 0;
          for (let k = 0; k < 16; k++) {
            const dkx = zx - POISSON_RIM_DIRS_X[k];
            const dky = zy - POISSON_RIM_DIRS_Y[k];
            const wK = oneMinusR2 / Math.max(1e-4, dkx * dkx + dky * dky);
            sumR += wK * rimDeltaR[k];
            sumG += wK * rimDeltaG[k];
            sumB += wK * rimDeltaB[k];
            sumW += wK;
          }
          const invW = sumW > 1e-6 ? 1 / sumW : 0;
          pr = clampUnit(pr + sumR * invW);
          pg = clampUnit(pg + sumG * invW);
          pb = clampUnit(pb + sumB * invW);
        }

        out[idx] = Math.round(clampUnit(tgtR * (1 - alpha) + pr * alpha) * 255);
        out[idx + 1] = Math.round(clampUnit(tgtG * (1 - alpha) + pg * alpha) * 255);
        out[idx + 2] = Math.round(clampUnit(tgtB * (1 - alpha) + pb * alpha) * 255);
      }
    }
  }

  return out;
}
