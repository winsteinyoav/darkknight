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

/** Deterministic Barnes et al. PatchMatch + Laplace seamless fill for `mode === "remove"`. */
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

  const scale = Math.max(rw, rh) > 128 ? 128 / Math.max(rw, rh) : 1;
  const sw = Math.max(6, Math.min(rw, Math.round(rw * scale)));
  const sh = Math.max(6, Math.min(rh, Math.round(rh * scale)));

  const roi = new Float32Array(sw * sh * 3);
  const mask = new Uint8Array(sw * sh);
  let maskedCount = 0;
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
      if (d < radius && (1 - smoothstep(inner, radius, d)) * opacity > 0.05) {
        mask[sy * sw + sx] = 1;
        maskedCount++;
      }
    }
  }
  if (maskedCount === 0) return;

  const HALF_P = 2;
  const validDonors: Array<[number, number]> = [];
  const donorGrid = new Uint8Array(sw * sh);
  for (let y = HALF_P; y < sh - HALF_P; y++) {
    for (let x = HALF_P; x < sw - HALF_P; x++) {
      let clean = true;
      for (let dy = -HALF_P; dy <= HALF_P && clean; dy++) {
        const row = (y + dy) * sw;
        for (let dx = -HALF_P; dx <= HALF_P; dx++) {
          if (mask[row + x + dx]) { clean = false; break; }
        }
      }
      if (clean) {
        validDonors.push([x, y]);
        donorGrid[y * sw + x] = 1;
      }
    }
  }
  if (validDonors.length === 0) return;

  let work = new Float32Array(roi);
  let tmp = new Float32Array(roi);
  for (let iter = 0; iter < 20; iter++) {
    for (let y = 1; y < sh - 1; y++) {
      for (let x = 1; x < sw - 1; x++) {
        const idx = y * sw + x;
        if (!mask[idx]) continue;
        const o = idx * 3;
        for (let c = 0; c < 3; c++) {
          tmp[o + c] = 0.25 * (
            work[((y - 1) * sw + x) * 3 + c] + work[((y + 1) * sw + x) * 3 + c] +
            work[(y * sw + x - 1) * 3 + c] + work[(y * sw + x + 1) * 3 + c]
          );
        }
      }
    }
    const swap = work; work = tmp; tmp = swap;
  }

  const rng = { v: ((spot.seed ?? 0x51a7beef) ^ (sw << 16) ^ sh) >>> 0 };
  const nnfX = new Int32Array(sw * sh);
  const nnfY = new Int32Array(sw * sh);
  const nnfCost = new Float32Array(sw * sh).fill(Infinity);

  const patchSsd = (x: number, y: number, dx: number, dy: number): number => {
    let sum = 0;
    for (let py = -HALF_P; py <= HALF_P; py++) {
      for (let px = -HALF_P; px <= HALF_P; px++) {
        const wi = ((y + py) * sw + (x + px)) * 3;
        const si = ((dy + py) * sw + (dx + px)) * 3;
        const wt = mask[(y + py) * sw + (x + px)] ? 1 : 3;
        const dr = work[wi] - roi[si];
        const dg = work[wi + 1] - roi[si + 1];
        const db = work[wi + 2] - roi[si + 2];
        sum += wt * (dr * dr + dg * dg + db * db);
      }
    }
    return sum;
  };

  for (let y = HALF_P; y < sh - HALF_P; y++) {
    for (let x = HALF_P; x < sw - HALF_P; x++) {
      const idx = y * sw + x;
      if (!mask[idx]) continue;
      const [dx, dy] = validDonors[xorshift32(rng) % validDonors.length];
      nnfX[idx] = dx; nnfY[idx] = dy;
      nnfCost[idx] = patchSsd(x, y, dx, dy);
    }
  }

  for (let iter = 0; iter < 4; iter++) {
    const rev = iter % 2 === 1;
    for (let y = rev ? sh - HALF_P - 1 : HALF_P; rev ? y >= HALF_P : y < sh - HALF_P; y += rev ? -1 : 1) {
      for (let x = rev ? sw - HALF_P - 1 : HALF_P; rev ? x >= HALF_P : x < sw - HALF_P; x += rev ? -1 : 1) {
        const idx = y * sw + x;
        if (!mask[idx]) continue;
        let bx = nnfX[idx]; let by = nnfY[idx]; let best = nnfCost[idx];
        const nx = rev ? x + 1 : x - 1;
        const ny = rev ? y + 1 : y - 1;
        const cands: Array<[number, number]> = [
          [rev ? nnfX[y * sw + nx] - 1 : nnfX[y * sw + nx] + 1, nnfY[y * sw + nx]],
          [nnfX[ny * sw + x], rev ? nnfY[ny * sw + x] - 1 : nnfY[ny * sw + x] + 1],
        ];
        for (const [cx, cy] of cands) {
          if (cx >= HALF_P && cx < sw - HALF_P && cy >= HALF_P && cy < sh - HALF_P && donorGrid[cy * sw + cx]) {
            const c = patchSsd(x, y, cx, cy);
            if (c < best) { best = c; bx = cx; by = cy; }
          }
        }
        for (let r = 0; r < 3; r++) {
          const [rx, ry] = validDonors[xorshift32(rng) % validDonors.length];
          const c = patchSsd(x, y, rx, ry);
          if (c < best) { best = c; bx = rx; by = ry; }
        }
        nnfX[idx] = bx; nnfY[idx] = by; nnfCost[idx] = best;
      }
    }
    for (let y = HALF_P; y < sh - HALF_P; y++) {
      for (let x = HALF_P; x < sw - HALF_P; x++) {
        const idx = y * sw + x;
        if (!mask[idx]) continue;
        const di = (nnfY[idx] * sw + nnfX[idx]) * 3;
        const wi = idx * 3;
        work[wi] = roi[di]; work[wi + 1] = roi[di + 1]; work[wi + 2] = roi[di + 2];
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
