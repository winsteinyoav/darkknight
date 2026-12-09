/**
 * Sprint v0.51.0 — Non-Generative Content-Aware Fill (PatchMatch + Laplace Blend),
 * Red-Eye & Pet-Eye Correction, and Smart Auto-Source Donor Search (Pure TS).
 *
 * Parity-matched to `src-tauri/src/imaging/retouch.rs`.
 */

import type { SpotRemoval } from "../types/editsCurveSpot";

const clamp01 = (v: number): number => (!Number.isFinite(v) ? 0 : v < 0 ? 0 : v > 1 ? 1 : v);
const mix = (a: number, b: number, t: number): number => a + (b - a) * t;
const smoothstep = (e0: number, e1: number, x: number): number => {
  const t = clamp01((x - e0) / Math.max(e1 - e0, 1e-6));
  return t * t * (3 - 2 * t);
};

function xorshift32(s: { v: number }): number {
  let x = (s.v >>> 0) || 0x9e3779b9;
  x ^= x << 13;
  x ^= x >>> 17;
  x ^= x << 5;
  s.v = x >>> 0;
  return s.v;
}

function spotDistanceUv(u: number, v: number, spot: SpotRemoval, aspect: number): number {
  const pts = spot.points;
  if (Array.isArray(pts) && pts.length > 0) {
    if (pts.length === 1) {
      return Math.hypot((u - pts[0][0]) * aspect, v - pts[0][1]);
    }
    let best = Infinity;
    for (let i = 0; i < pts.length - 1; i++) {
      const [ax, ay] = pts[i];
      const [bx, by] = pts[i + 1];
      const abx = (bx - ax) * aspect;
      const aby = by - ay;
      const lenSq = abx * abx + aby * aby;
      const t = lenSq <= 1e-12 ? 0 : clamp01(((u - ax) * aspect * abx + (v - ay) * aby) / lenSq);
      const d = Math.hypot((u - (ax + (bx - ax) * t)) * aspect, v - (ay + (by - ay) * t));
      if (d < best) best = d;
    }
    return best;
  }
  return Math.hypot((u - spot.targetX) * aspect, v - spot.targetY);
}

/**
 * Evaluates 16 non-overlapping candidate donor rings around `(tx, ty)` and picks the
 * lowest rim-SSD clean donor coordinate (avoiding harsh edges/blemishes).
 */
export function findSmartSpotSource(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  tx: number,
  ty: number,
  radius = 0.028
): { sourceX: number; sourceY: number } {
  const safeTx = Number.isFinite(tx) ? clamp01(tx) : 0.5;
  const safeTy = Number.isFinite(ty) ? clamp01(ty) : 0.5;
  const safeRadius = Number.isFinite(radius) ? Math.max(0.002, Math.min(0.45, radius)) : 0.028;
  let bestX = clamp01(safeTx + 0.07 <= 0.95 ? safeTx + 0.07 : safeTx - 0.07);
  let bestY = clamp01(safeTy - 0.03 >= 0.05 ? safeTy - 0.03 : safeTy + 0.03);
  if (width <= 0 || height <= 0 || rgba.length < width * height * 4) {
    return {
      sourceX: Math.round(bestX * 10_000) / 10_000,
      sourceY: Math.round(bestY * 10_000) / 10_000,
    };
  }
  const aspect = width / Math.max(height, 1);
  const rx = (safeRadius * 1.15) / Math.max(aspect, 1e-4);
  const ry = safeRadius * 1.15;
  const ringStep = Math.max(0.055, safeRadius * 2.4);

  const sampleRgb = (u: number, v: number): [number, number, number] => {
    const px = Math.min(width - 1, Math.max(0, Math.round(clamp01(u) * (width - 1))));
    const py = Math.min(height - 1, Math.max(0, Math.round(clamp01(v) * (height - 1))));
    const idx = (py * width + px) * 4;
    return [rgba[idx] / 255, rgba[idx + 1] / 255, rgba[idx + 2] / 255];
  };

  const dirs = [
    [1, 0], [0.707, 0.707], [0, 1], [-0.707, 0.707],
    [-1, 0], [-0.707, -0.707], [0, -1], [0.707, -0.707],
  ];
  const tgtRim = dirs.map(([dx, dy]) => sampleRgb(safeTx + dx * rx, safeTy + dy * ry));

  let bestScore = Infinity;

  for (let i = 0; i < 16; i++) {
    const angle = (i / 16) * Math.PI * 2;
    const cx = safeTx + (Math.cos(angle) * ringStep) / Math.max(aspect, 1e-4);
    const cy = safeTy + Math.sin(angle) * ringStep;
    if (cx < 0.04 || cx > 0.96 || cy < 0.04 || cy > 0.96) continue;

    let rimSsd = 0;
    let centerDiff = 0;
    const center = sampleRgb(cx, cy);
    for (let k = 0; k < 8; k++) {
      const s = sampleRgb(cx + dirs[k][0] * rx, cy + dirs[k][1] * ry);
      const tr = tgtRim[k];
      rimSsd += (s[0] - tr[0]) ** 2 + (s[1] - tr[1]) ** 2 + (s[2] - tr[2]) ** 2;
      centerDiff += (s[0] - center[0]) ** 2 + (s[1] - center[1]) ** 2 + (s[2] - center[2]) ** 2;
    }
    // Prefer donors whose rim matches the target rim AND whose interior is smooth/blemish-free
    const score = rimSsd + centerDiff * 0.35;
    if (score < bestScore) {
      bestScore = score;
      bestX = cx;
      bestY = cy;
    }
  }
  return {
    sourceX: Math.round(clamp01(bestX) * 10_000) / 10_000,
    sourceY: Math.round(clamp01(bestY) * 10_000) / 10_000,
  };
}

/** Applies Human Red-Eye desaturation + darkening (preserving white specular catchlights). */
export function applyRedEyeRgba(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  spot: SpotRemoval
): void {
  if (
    width <= 0 || height <= 0 || rgba.length < width * height * 4 ||
    !Number.isFinite(spot.radius) || spot.radius <= 0 ||
    !Number.isFinite(spot.targetX) || !Number.isFinite(spot.targetY)
  ) return;
  const aspect = width / Math.max(height, 1);
  const radius = spot.radius;
  const ru = radius / Math.max(aspect, 1e-4);
  const inner = radius * Math.min(0.999, Math.max(0, 1 - spot.feather / 100));
  const opacity = clamp01(spot.opacity / 100);
  const darkGain = mix(0.85, 0.25, clamp01((spot.eyeDarken ?? 55) / 100));

  const x0 = Math.max(0, Math.floor((spot.targetX - ru) * width));
  const x1 = Math.min(width, Math.ceil((spot.targetX + ru) * width));
  const y0 = Math.max(0, Math.floor((spot.targetY - radius) * height));
  const y1 = Math.min(height, Math.ceil((spot.targetY + radius) * height));

  for (let y = y0; y < y1; y++) {
    const v = (y + 0.5) / height;
    const dy = v - spot.targetY;
    for (let x = x0; x < x1; x++) {
      const u = (x + 0.5) / width;
      const dist = Math.hypot((u - spot.targetX) * aspect, dy);
      if (dist >= radius) continue;
      const radial = (1 - smoothstep(inner, radius, dist)) * opacity;
      const idx = (y * width + x) * 4;
      const r = rgba[idx] / 255;
      const g = rgba[idx + 1] / 255;
      const b = rgba[idx + 2] / 255;
      if (Math.min(r, g, b) > 0.78) continue;
      const gbMax = Math.max(g, b, 1e-4);
      const redMask =
        smoothstep(1.18, 1.65, r / gbMax) * smoothstep(0.04, 0.14, Math.max(0, r - gbMax));
      const a = clamp01(radial * redMask);
      if (a <= 1e-4) continue;
      const neutral = (0.55 * g + 0.45 * b) * darkGain;
      rgba[idx] = Math.round(clamp01(mix(r, neutral, a)) * 255);
      rgba[idx + 1] = Math.round(clamp01(mix(g, g * mix(1, darkGain, 0.55), a)) * 255);
      rgba[idx + 2] = Math.round(clamp01(mix(b, b * mix(1, darkGain, 0.55), a)) * 255);
    }
  }
}

/** Applies Pet-Eye tapetum glare suppression with optional subtle specular catchlight. */
export function applyPetEyeRgba(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  spot: SpotRemoval
): void {
  if (
    width <= 0 || height <= 0 || rgba.length < width * height * 4 ||
    !Number.isFinite(spot.radius) || spot.radius <= 0 ||
    !Number.isFinite(spot.targetX) || !Number.isFinite(spot.targetY)
  ) return;
  const aspect = width / Math.max(height, 1);
  const radius = spot.radius;
  const ru = radius / Math.max(aspect, 1e-4);
  const inner = radius * Math.min(0.999, Math.max(0, 1 - spot.feather / 100));
  const opacity = clamp01(spot.opacity / 100);
  const pupilVal = mix(0.14, 0.035, clamp01((spot.eyeDarken ?? 75) / 100));
  const addCatch = spot.eyeCatchlight !== false;
  const catchX = spot.targetX - ru * 0.24;
  const catchY = spot.targetY - radius * 0.24;
  const catchR = Math.max(radius * 0.16, 1e-4);

  const x0 = Math.max(0, Math.floor((spot.targetX - ru) * width));
  const x1 = Math.min(width, Math.ceil((spot.targetX + ru) * width));
  const y0 = Math.max(0, Math.floor((spot.targetY - radius) * height));
  const y1 = Math.min(height, Math.ceil((spot.targetY + radius) * height));

  for (let y = y0; y < y1; y++) {
    const v = (y + 0.5) / height;
    const dy = v - spot.targetY;
    for (let x = x0; x < x1; x++) {
      const u = (x + 0.5) / width;
      const dist = Math.hypot((u - spot.targetX) * aspect, dy);
      if (dist >= radius) continue;
      const radial = (1 - smoothstep(inner, radius, dist)) * opacity;
      const idx = (y * width + x) * 4;
      const r = rgba[idx] / 255;
      const g = rgba[idx + 1] / 255;
      const b = rgba[idx + 2] / 255;
      const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      const a = clamp01(radial * smoothstep(0.18, 0.36, luma));
      if (a <= 1e-4) continue;
      let pr = pupilVal;
      let pg = pupilVal;
      let pb = Math.min(1, pupilVal * 1.08);
      if (addCatch) {
        const cd = Math.hypot((u - catchX) * aspect, v - catchY);
        if (cd < catchR) {
          const cw = 1 - smoothstep(catchR * 0.2, catchR, cd);
          pr = mix(pr, 0.92, cw);
          pg = mix(pg, 0.93, cw);
          pb = mix(pb, 0.96, cw);
        }
      }
      rgba[idx] = Math.round(clamp01(mix(r, pr, a)) * 255);
      rgba[idx + 1] = Math.round(clamp01(mix(g, pg, a)) * 255);
      rgba[idx + 2] = Math.round(clamp01(mix(b, pb, a)) * 255);
    }
  }
}

const MAX_REMOVE_WORK_DIM = 384;

const PATCH_GAUSS_5X5 = new Float32Array([
  0.25, 0.50, 0.65, 0.50, 0.25,
  0.50, 0.85, 1.00, 0.85, 0.50,
  0.65, 1.00, 1.25, 1.00, 0.65,
  0.50, 0.85, 1.00, 0.85, 0.50,
  0.25, 0.50, 0.65, 0.50, 0.25,
]);

/**
 * Solves Laplace's equation `nabla^2 u = 0` strictly on masked interior pixels (`mask[i] === 1`)
 * given fixed Dirichlet boundary values on exterior pixels (`mask[i] === 0`), using zero-leakage
 * boundary-IDW initialization followed by Red-Black Gauss-Seidel SOR (`omega = 1.75`).
 */
function solveHarmonicSor(
  buf: Float32Array,
  mask: Uint8Array,
  w: number,
  h: number,
  hx0: number,
  hy0: number,
  hx1: number,
  hy1: number,
  maxIters: number,
  tol: number,
  clampUnitRange: boolean
): void {
  const rimX: number[] = [];
  const rimY: number[] = [];
  const rimR: number[] = [];
  const rimG: number[] = [];
  const rimB: number[] = [];

  const rxMin = Math.max(0, hx0 - 1);
  const rxMax = Math.min(w - 1, hx1 + 1);
  const ryMin = Math.max(0, hy0 - 1);
  const ryMax = Math.min(h - 1, hy1 + 1);

  for (let y = ryMin; y <= ryMax; y++) {
    const row = y * w;
    for (let x = rxMin; x <= rxMax; x++) {
      const idx = row + x;
      if (mask[idx]) continue;
      const adj =
        (x > 0 && mask[idx - 1] === 1) ||
        (x + 1 < w && mask[idx + 1] === 1) ||
        (y > 0 && mask[idx - w] === 1) ||
        (y + 1 < h && mask[idx + w] === 1);
      if (adj) {
        const o = idx * 3;
        rimX.push(x);
        rimY.push(y);
        rimR.push(buf[o]);
        rimG.push(buf[o + 1]);
        rimB.push(buf[o + 2]);
      }
    }
  }

  // Zero-blemish-leakage boundary-IDW initialization from exterior rim pixels ONLY
  if (rimX.length > 0) {
    const maxSamples = 64;
    const sCount = Math.min(rimX.length, maxSamples);
    const step = rimX.length > maxSamples ? rimX.length / maxSamples : 1;
    const sx = new Float32Array(sCount);
    const sy = new Float32Array(sCount);
    const sr = new Float32Array(sCount);
    const sg = new Float32Array(sCount);
    const sb = new Float32Array(sCount);
    for (let k = 0; k < sCount; k++) {
      const i = Math.min(rimX.length - 1, Math.floor(k * step));
      sx[k] = rimX[i];
      sy[k] = rimY[i];
      sr[k] = rimR[i];
      sg[k] = rimG[i];
      sb[k] = rimB[i];
    }
    for (let y = hy0; y <= hy1; y++) {
      const row = y * w;
      for (let x = hx0; x <= hx1; x++) {
        const idx = row + x;
        if (!mask[idx]) continue;
        let sumR = 0;
        let sumG = 0;
        let sumB = 0;
        let sumW = 0;
        for (let k = 0; k < sCount; k++) {
          const dx = x - sx[k];
          const dy = y - sy[k];
          const wt = 1 / (dx * dx + dy * dy + 0.5);
          sumR += wt * sr[k];
          sumG += wt * sg[k];
          sumB += wt * sb[k];
          sumW += wt;
        }
        const invW = sumW > 1e-8 ? 1 / sumW : 0;
        const o = idx * 3;
        buf[o] = sumR * invW;
        buf[o + 1] = sumG * invW;
        buf[o + 2] = sumB * invW;
      }
    }
  }

  // Fast Red-Black Gauss-Seidel Successive Over-Relaxation (omega = 1.75)
  const omega = 1.75;
  for (let iter = 0; iter < maxIters; iter++) {
    let maxUpdate = 0;
    for (let parity = 0; parity < 2; parity++) {
      for (let y = hy0; y <= hy1; y++) {
        const row = y * w;
        const startX = hx0 + (((hx0 + y) & 1) === parity ? 0 : 1);
        for (let x = startX; x <= hx1; x += 2) {
          const idx = row + x;
          if (!mask[idx]) continue;
          let count = 0;
          let nr = 0;
          let ng = 0;
          let nb = 0;
          if (x > 0) {
            const n = (idx - 1) * 3;
            nr += buf[n]; ng += buf[n + 1]; nb += buf[n + 2]; count++;
          }
          if (x + 1 < w) {
            const n = (idx + 1) * 3;
            nr += buf[n]; ng += buf[n + 1]; nb += buf[n + 2]; count++;
          }
          if (y > 0) {
            const n = (idx - w) * 3;
            nr += buf[n]; ng += buf[n + 1]; nb += buf[n + 2]; count++;
          }
          if (y + 1 < h) {
            const n = (idx + w) * 3;
            nr += buf[n]; ng += buf[n + 1]; nb += buf[n + 2]; count++;
          }
          if (count === 0) continue;
          const invC = 1 / count;
          const o = idx * 3;
          const dR = nr * invC - buf[o];
          const dG = ng * invC - buf[o + 1];
          const dB = nb * invC - buf[o + 2];
          let vR = buf[o] + omega * dR;
          let vG = buf[o + 1] + omega * dG;
          let vB = buf[o + 2] + omega * dB;
          if (clampUnitRange) {
            vR = clamp01(vR);
            vG = clamp01(vG);
            vB = clamp01(vB);
          }
          buf[o] = vR;
          buf[o + 1] = vG;
          buf[o + 2] = vB;
          const step = Math.max(Math.abs(dR), Math.abs(dG), Math.abs(dB));
          if (step > maxUpdate) maxUpdate = step;
        }
      }
    }
    if (maxUpdate < tol) break;
  }
}

/**
 * Runs one pyramid level of Barnes et al. PatchMatch with 5x5 patches, exponentially shrinking
 * random search, and multi-patch Gaussian-weighted voting reconstruction.
 */
function runPatchMatchLevel(
  work: Float32Array,
  roi: Float32Array,
  mask: Uint8Array,
  w: number,
  h: number,
  rng: { v: number },
  iterations: number,
  seedNnfX?: Int32Array,
  seedNnfY?: Int32Array
): { nnfX: Int32Array; nnfY: Int32Array; solved: boolean } {
  const HALF_P = 2;
  const total = w * h;
  const nnfX = new Int32Array(total).fill(-1);
  const nnfY = new Int32Array(total).fill(-1);
  if (w < 6 || h < 6) {
    return { nnfX, nnfY, solved: false };
  }

  const validDonorX: number[] = [];
  const validDonorY: number[] = [];
  const donorGrid = new Uint8Array(total);
  for (let y = HALF_P; y < h - HALF_P; y++) {
    for (let x = HALF_P; x < w - HALF_P; x++) {
      let clean = true;
      for (let dy = -HALF_P; dy <= HALF_P && clean; dy++) {
        const row = (y + dy) * w;
        for (let dx = -HALF_P; dx <= HALF_P; dx++) {
          if (mask[row + x + dx]) {
            clean = false;
            break;
          }
        }
      }
      if (clean) {
        validDonorX.push(x);
        validDonorY.push(y);
        donorGrid[y * w + x] = 1;
      }
    }
  }
  const donorCount = validDonorX.length;
  if (donorCount === 0) {
    return { nnfX, nnfY, solved: false };
  }

  const nnfCost = new Float32Array(total).fill(Infinity);
  const maskedIndices: number[] = [];
  const minY = HALF_P;
  const maxY = h - HALF_P - 1;
  const minX = HALF_P;
  const maxX = w - HALF_P - 1;

  const patchSsd = (x: number, y: number, dx: number, dy: number): number => {
    let sum = 0;
    for (let py = -HALF_P; py <= HALF_P; py++) {
      const wyRow = (y + py) * w;
      const dyRow = (dy + py) * w;
      for (let px = -HALF_P; px <= HALF_P; px++) {
        const wIdx = wyRow + x + px;
        const wi = wIdx * 3;
        const si = (dyRow + dx + px) * 3;
        const wt = mask[wIdx] ? 1 : 3;
        const dr = work[wi] - roi[si];
        const dg = work[wi + 1] - roi[si + 1];
        const db = work[wi + 2] - roi[si + 2];
        sum += wt * (dr * dr + dg * dg + db * db);
      }
    }
    return sum;
  };

  // Initialize NNF (prefer valid coarse upsampled seed, refined against random probes)
  for (let y = minY; y <= maxY; y++) {
    const row = y * w;
    for (let x = minX; x <= maxX; x++) {
      const idx = row + x;
      if (!mask[idx]) continue;
      maskedIndices.push(idx);
      let bx = -1;
      let by = -1;
      let best = Infinity;
      if (seedNnfX && seedNnfY) {
        const sx = seedNnfX[idx];
        const sy = seedNnfY[idx];
        if (sx >= minX && sx <= maxX && sy >= minY && sy <= maxY && donorGrid[sy * w + sx]) {
          bx = sx;
          by = sy;
          best = patchSsd(x, y, sx, sy);
        }
      }
      const initProbes = bx >= 0 ? 2 : 4;
      for (let p = 0; p < initProbes; p++) {
        const pick = xorshift32(rng) % donorCount;
        const dx = validDonorX[pick];
        const dy = validDonorY[pick];
        const c = patchSsd(x, y, dx, dy);
        if (c < best) {
          best = c;
          bx = dx;
          by = dy;
        }
      }
      nnfX[idx] = bx;
      nnfY[idx] = by;
      nnfCost[idx] = best;
    }
  }

  if (maskedIndices.length === 0) {
    return { nnfX, nnfY, solved: false };
  }

  const voteRgb = new Float32Array(total * 3);
  const voteW = new Float32Array(total);
  const maxSearchRad = Math.max(2, Math.max(w, h) >> 1);

  for (let iter = 0; iter < iterations; iter++) {
    const rev = iter % 2 === 1;
    const step = rev ? -1 : 1;
    for (let y = rev ? maxY : minY; rev ? y >= minY : y <= maxY; y += step) {
      const row = y * w;
      for (let x = rev ? maxX : minX; rev ? x >= minX : x <= maxX; x += step) {
        const idx = row + x;
        if (!mask[idx]) continue;
        let bx = nnfX[idx];
        let by = nnfY[idx];
        let best = iter === 0 ? nnfCost[idx] : patchSsd(x, y, bx, by);

        // 1. Causal spatial propagation
        const nx = x - step;
        if (nx >= minX && nx <= maxX) {
          const nIdx = row + nx;
          if (mask[nIdx] && nnfX[nIdx] >= 0) {
            const cx = nnfX[nIdx] + step;
            const cy = nnfY[nIdx];
            if (cx >= minX && cx <= maxX && cy >= minY && cy <= maxY && donorGrid[cy * w + cx]) {
              const c = patchSsd(x, y, cx, cy);
              if (c < best) { best = c; bx = cx; by = cy; }
            }
          }
        }
        const ny = y - step;
        if (ny >= minY && ny <= maxY) {
          const nIdx = ny * w + x;
          if (mask[nIdx] && nnfX[nIdx] >= 0) {
            const cx = nnfX[nIdx];
            const cy = nnfY[nIdx] + step;
            if (cx >= minX && cx <= maxX && cy >= minY && cy <= maxY && donorGrid[cy * w + cx]) {
              const c = patchSsd(x, y, cx, cy);
              if (c < best) { best = c; bx = cx; by = cy; }
            }
          }
        }

        // 2. Exponentially shrinking random search around (bx, by)
        for (let rad = maxSearchRad; rad >= 1; rad >>= 1) {
          const span = rad * 2 + 1;
          const rx = bx + ((xorshift32(rng) % span) - rad);
          const ry = by + ((xorshift32(rng) % span) - rad);
          if (rx >= minX && rx <= maxX && ry >= minY && ry <= maxY && donorGrid[ry * w + rx]) {
            const c = patchSsd(x, y, rx, ry);
            if (c < best) { best = c; bx = rx; by = ry; }
          }
        }

        // 3. Global random donor probe (prevents local minima)
        const gPick = xorshift32(rng) % donorCount;
        const gx = validDonorX[gPick];
        const gy = validDonorY[gPick];
        const gc = patchSsd(x, y, gx, gy);
        if (gc < best) { best = gc; bx = gx; by = gy; }

        nnfX[idx] = bx;
        nnfY[idx] = by;
        nnfCost[idx] = best;
      }
    }

    // 4. Multi-Patch Weighted Voting reconstruction (eliminates blocky nearest-pixel seams)
    voteRgb.fill(0);
    voteW.fill(0);
    for (let m = 0; m < maskedIndices.length; m++) {
      const idx = maskedIndices[m];
      const dx = nnfX[idx];
      const dy = nnfY[idx];
      if (dx < 0 || dy < 0) continue;
      const x = idx % w;
      const y = (idx - x) / w;
      const patchWeight = 1 / (nnfCost[idx] * 2.5 + 0.01);
      for (let py = -HALF_P; py <= HALF_P; py++) {
        const ty = y + py;
        const sy = dy + py;
        const gRow = (py + HALF_P) * 5;
        const tRow = ty * w;
        const sRow = sy * w;
        for (let px = -HALF_P; px <= HALF_P; px++) {
          const tIdx = tRow + (x + px);
          if (!mask[tIdx]) continue;
          const wt = patchWeight * PATCH_GAUSS_5X5[gRow + px + HALF_P];
          const s3 = (sRow + (dx + px)) * 3;
          const t3 = tIdx * 3;
          voteRgb[t3] += wt * roi[s3];
          voteRgb[t3 + 1] += wt * roi[s3 + 1];
          voteRgb[t3 + 2] += wt * roi[s3 + 2];
          voteW[tIdx] += wt;
        }
      }
    }

    for (let m = 0; m < maskedIndices.length; m++) {
      const idx = maskedIndices[m];
      const vw = voteW[idx];
      if (vw > 1e-8) {
        const inv = 1 / vw;
        const o = idx * 3;
        work[o] = voteRgb[o] * inv;
        work[o + 1] = voteRgb[o + 1] * inv;
        work[o + 2] = voteRgb[o + 2] * inv;
      }
    }
  }

  return { nnfX, nnfY, solved: true };
}

/**
 * Sprint 2 (v0.82.0) — Deterministic 2-Level Multi-Scale Pyramid PatchMatch + Weighted Patch
 * Voting + Zero-Leakage SOR Harmonic Initialization & Gradient-Domain Illumination Correction
 * for `mode === "remove"`.
 */
export function applyContentAwareFillRgba(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  spot: SpotRemoval
): void {
  if (
    width < 8 || height < 8 || rgba.length < width * height * 4 ||
    !Number.isFinite(spot.radius) || spot.radius <= 0 ||
    !Number.isFinite(spot.targetX) || !Number.isFinite(spot.targetY)
  ) return;
  const aspect = width / Math.max(height, 1);
  const radius = spot.radius;
  const ru = radius / Math.max(aspect, 1e-4);
  const inner = radius * Math.min(0.999, Math.max(0, 1 - spot.feather / 100));
  const opacity = clamp01(spot.opacity / 100);
  if (opacity <= 1e-4) return;

  let minU = spot.targetX;
  let maxU = spot.targetX;
  let minV = spot.targetY;
  let maxV = spot.targetY;
  if (Array.isArray(spot.points) && spot.points.length > 0) {
    minU = 1; maxU = 0; minV = 1; maxV = 0;
    for (const [pu, pv] of spot.points) {
      if (pu < minU) minU = pu;
      if (pu > maxU) maxU = pu;
      if (pv < minV) minV = pv;
      if (pv > maxV) maxV = pv;
    }
  }

  const padU = Math.max(ru * 3, 16 / width);
  const padV = Math.max(radius * 3, 16 / height);
  const rx0 = Math.max(0, Math.min(width - 1, Math.floor((minU - padU) * width)));
  const rx1 = Math.max(1, Math.min(width, Math.ceil((maxU + padU) * width)));
  const ry0 = Math.max(0, Math.min(height - 1, Math.floor((minV - padV) * height)));
  const ry1 = Math.max(1, Math.min(height, Math.ceil((maxV + padV) * height)));
  const rw = rx1 - rx0;
  const rh = ry1 - ry0;
  if (rw < 6 || rh < 6) return;

  // 1. Raise working ROI resolution ceiling from 128px -> 384px (1:1 native when <= 384px)
  const scale = Math.max(rw, rh) > MAX_REMOVE_WORK_DIM ? MAX_REMOVE_WORK_DIM / Math.max(rw, rh) : 1;
  const sw = Math.max(6, Math.min(rw, Math.round(rw * scale)));
  const sh = Math.max(6, Math.min(rh, Math.round(rh * scale)));

  const roi = new Float32Array(sw * sh * 3);
  const mask = new Uint8Array(sw * sh);
  let maskedCount = 0;
  let hx0 = sw;
  let hx1 = -1;
  let hy0 = sh;
  let hy1 = -1;

  for (let sy = 0; sy < sh; sy++) {
    const gy = ry0 + Math.min(rh - 1, Math.floor(((sy + 0.5) * rh) / sh));
    const v = (gy + 0.5) / height;
    for (let sx = 0; sx < sw; sx++) {
      const gx = rx0 + Math.min(rw - 1, Math.floor(((sx + 0.5) * rw) / sw));
      const u = (gx + 0.5) / width;
      const gi = (gy * width + gx) * 4;
      const si = (sy * sw + sx) * 3;
      roi[si] = rgba[gi] / 255;
      roi[si + 1] = rgba[gi + 1] / 255;
      roi[si + 2] = rgba[gi + 2] / 255;
      const d = spotDistanceUv(u, v, spot, aspect);
      if (d < radius && (1 - smoothstep(inner, radius, d)) * opacity > 0.005) {
        mask[sy * sw + sx] = 1;
        maskedCount++;
        if (sx < hx0) hx0 = sx;
        if (sx > hx1) hx1 = sx;
        if (sy < hy0) hy0 = sy;
        if (sy > hy1) hy1 = sy;
      }
    }
  }
  if (maskedCount === 0) return;

  // 2. Zero blemish-pixel leakage harmonic membrane init + converged SOR (omega = 1.75)
  const harmonicInit = new Float32Array(roi);
  solveHarmonicSor(harmonicInit, mask, sw, sh, hx0, hy0, hx1, hy1, 80, 3e-4, true);

  const work = new Float32Array(harmonicInit);
  const rng = { v: ((spot.seed ?? 0x51a7beef) ^ (sw << 16) ^ sh) >>> 0 };

  // 3. Coarse-to-Fine 2-Level Pyramid PatchMatch + Multi-Patch Weighted Voting
  let seedNnfX: Int32Array | undefined;
  let seedNnfY: Int32Array | undefined;

  if (Math.max(sw, sh) >= 32 && maskedCount >= 16) {
    const cw = Math.max(8, sw >> 1);
    const ch = Math.max(8, sh >> 1);
    const roiC = new Float32Array(cw * ch * 3);
    const workC = new Float32Array(cw * ch * 3);
    const maskC = new Uint8Array(cw * ch);

    for (let cy = 0; cy < ch; cy++) {
      const fy0 = Math.min(sh - 1, cy * 2);
      const fy1 = Math.min(sh - 1, fy0 + 1);
      for (let cx = 0; cx < cw; cx++) {
        const fx0 = Math.min(sw - 1, cx * 2);
        const fx1 = Math.min(sw - 1, fx0 + 1);
        const f00 = fy0 * sw + fx0;
        const f10 = fy0 * sw + fx1;
        const f01 = fy1 * sw + fx0;
        const f11 = fy1 * sw + fx1;
        const ci = cy * cw + cx;
        if (mask[f00] || mask[f10] || mask[f01] || mask[f11]) {
          maskC[ci] = 1;
        }
        const c3 = ci * 3;
        for (let chIdx = 0; chIdx < 3; chIdx++) {
          roiC[c3 + chIdx] = 0.25 * (
            roi[f00 * 3 + chIdx] + roi[f10 * 3 + chIdx] +
            roi[f01 * 3 + chIdx] + roi[f11 * 3 + chIdx]
          );
          workC[c3 + chIdx] = 0.25 * (
            work[f00 * 3 + chIdx] + work[f10 * 3 + chIdx] +
            work[f01 * 3 + chIdx] + work[f11 * 3 + chIdx]
          );
        }
      }
    }

    const coarse = runPatchMatchLevel(workC, roiC, maskC, cw, ch, rng, 4);
    if (coarse.solved) {
      seedNnfX = new Int32Array(sw * sh).fill(-1);
      seedNnfY = new Int32Array(sw * sh).fill(-1);
      for (let y = 0; y < sh; y++) {
        const cy = Math.min(ch - 1, y >> 1);
        for (let x = 0; x < sw; x++) {
          const idx = y * sw + x;
          if (!mask[idx]) continue;
          const cx = Math.min(cw - 1, x >> 1);
          const ci = cy * cw + cx;
          if (coarse.nnfX[ci] >= 0) {
            seedNnfX[idx] = Math.min(sw - 1, coarse.nnfX[ci] * 2 + (x & 1));
            seedNnfY[idx] = Math.min(sh - 1, coarse.nnfY[ci] * 2 + (y & 1));
          }
        }
      }
    }
  }

  const fine = runPatchMatchLevel(work, roi, mask, sw, sh, rng, 4, seedNnfX, seedNnfY);

  // 4. Seamless Gradient-Domain Harmonic Illumination Correction (nabla^2 Delta = 0)
  // Preserves 100% of PatchMatch's synthesized interior texture while guaranteeing exact
  // illumination & color gradient continuity at the hole boundary (zero dark-smudge bias).
  if (fine.solved) {
    const corr = new Float32Array(sw * sh * 3);
    const rxMin = Math.max(0, hx0 - 1);
    const rxMax = Math.min(sw - 1, hx1 + 1);
    const ryMin = Math.max(0, hy0 - 1);
    const ryMax = Math.min(sh - 1, hy1 + 1);

    for (let y = ryMin; y <= ryMax; y++) {
      const row = y * sw;
      for (let x = rxMin; x <= rxMax; x++) {
        const idx = row + x;
        if (mask[idx]) continue;
        // Measure local rim illumination mismatch between exact harmonicInit and PatchMatch work
        // over adjacent masked pixels (3x3 neighborhood cancels single-pixel texture noise)
        let sumR = 0;
        let sumG = 0;
        let sumB = 0;
        let cnt = 0;
        for (let dy = -1; dy <= 1; dy++) {
          const ny = y + dy;
          if (ny < 0 || ny >= sh) continue;
          const nRow = ny * sw;
          for (let dx = -1; dx <= 1; dx++) {
            const nx = x + dx;
            if (nx < 0 || nx >= sw) continue;
            const nIdx = nRow + nx;
            if (!mask[nIdx]) continue;
            const n3 = nIdx * 3;
            sumR += harmonicInit[n3] - work[n3];
            sumG += harmonicInit[n3 + 1] - work[n3 + 1];
            sumB += harmonicInit[n3 + 2] - work[n3 + 2];
            cnt++;
          }
        }
        if (cnt > 0) {
          const invC = 1 / cnt;
          const o = idx * 3;
          corr[o] = sumR * invC;
          corr[o + 1] = sumG * invC;
          corr[o + 2] = sumB * invC;
        }
      }
    }

    solveHarmonicSor(corr, mask, sw, sh, hx0, hy0, hx1, hy1, 60, 2e-4, false);

    for (let y = hy0; y <= hy1; y++) {
      const row = y * sw;
      for (let x = hx0; x <= hx1; x++) {
        const idx = row + x;
        if (!mask[idx]) continue;
        const o = idx * 3;
        work[o] = clamp01(work[o] + corr[o]);
        work[o + 1] = clamp01(work[o + 1] + corr[o + 1]);
        work[o + 2] = clamp01(work[o + 2] + corr[o + 2]);
      }
    }
  }

  for (let gy = ry0; gy < ry1; gy++) {
    const v = (gy + 0.5) / height;
    const fy = Math.min(sh - 1, Math.max(0, ((gy - ry0 + 0.5) * sh) / rh - 0.5));
    const iy0 = Math.floor(fy); const iy1 = Math.min(sh - 1, iy0 + 1); const ty = fy - iy0;
    for (let gx = rx0; gx < rx1; gx++) {
      const u = (gx + 0.5) / width;
      const d = spotDistanceUv(u, v, spot, aspect);
      if (d >= radius) continue;
      const a = (1 - smoothstep(inner, radius, d)) * opacity;
      if (a <= 1e-4) continue;
      const fx = Math.min(sw - 1, Math.max(0, ((gx - rx0 + 0.5) * sw) / rw - 0.5));
      const ix0 = Math.floor(fx); const ix1 = Math.min(sw - 1, ix0 + 1); const tx = fx - ix0;
      const i00 = (iy0 * sw + ix0) * 3; const i10 = (iy0 * sw + ix1) * 3;
      const i01 = (iy1 * sw + ix0) * 3; const i11 = (iy1 * sw + ix1) * 3;
      const o = (gy * width + gx) * 4;
      for (let c = 0; c < 3; c++) {
        const filled = mix(mix(work[i00 + c], work[i10 + c], tx), mix(work[i01 + c], work[i11 + c], tx), ty);
        rgba[o + c] = Math.round(clamp01(mix(rgba[o + c] / 255, filled, a)) * 255);
      }
    }
  }
}
