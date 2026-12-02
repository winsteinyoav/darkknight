/**
 * Sprint 07 / Deepening D12 (ARCH-053) — Spot Removal (Heal & Clone) Math Engine
 *
 * Pure-TS implementations matching Rust (`imaging/pipeline.rs`) and WebGL2
 * (`colorPass.frag.ts`) for Auto Source Selection, Feathered Radial Alpha,
 * Clone/Heal Ring-Mean Blending, and RGBA8 Image Buffer Processing.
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

function smoothstep(edge0: number, edge1: number, x: number): number {
  const span = edge1 - edge0;
  if (span <= 1e-6) {
    return x >= edge1 ? 1 : 0;
  }
  const t = clampUnit((x - edge0) / span);
  return t * t * (3 - 2 * t);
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
 * Computes the feathered radial mask alpha in `[0, 1]` for a pixel at `(u, v)`
 * under Spot Removal pin `spot` on an image of aspect ratio `width / height`.
 */
export function computeSpotFeatherAlpha(
  u: number,
  v: number,
  spot: Pick<SpotRemoval, "targetX" | "targetY" | "radius" | "feather" | "opacity">,
  aspect: number
): number {
  const safeAspect = Math.max(aspect, 1e-4);
  const radius = clampSpotRadius(spot.radius);
  const dx = (u - spot.targetX) * safeAspect;
  const dy = v - spot.targetY;
  const dist = Math.hypot(dx, dy);

  if (dist >= radius) {
    return 0;
  }

  const feather = clampSpotFeather(spot.feather);
  const opacity = clampSpotOpacity(spot.opacity);
  const inner = radius * Math.min(0.999, Math.max(0.0, 1.0 - feather / 100.0));
  return (1.0 - smoothstep(inner, radius, dist)) * (opacity / 100.0);
}

/**
 * Blends a target pixel with a source patch pixel using Section 4.1 `"clone"` or `"heal"` math.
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
    pr = clampUnit(pr + (targetRingMean[0] - sourceRingMean[0]) * 0.75);
    pg = clampUnit(pg + (targetRingMean[1] - sourceRingMean[1]) * 0.75);
    pb = clampUnit(pb + (targetRingMean[2] - sourceRingMean[2]) * 0.75);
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

function sampleRgbaNormalized(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  u: number,
  v: number
): [number, number, number] {
  const px = Math.min(
    width - 1,
    Math.max(0, Math.round(clampUnit(u) * (width - 1)))
  );
  const py = Math.min(
    height - 1,
    Math.max(0, Math.round(clampUnit(v) * (height - 1)))
  );
  const idx = (py * width + px) * 4;
  return [rgba[idx] / 255, rgba[idx + 1] / 255, rgba[idx + 2] / 255];
}

function sampleFourTapRingMean(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  cx: number,
  cy: number,
  radius: number
): [number, number, number] {
  const aspect = width / Math.max(height, 1);
  const rx = radius / Math.max(aspect, 1e-4);
  const ry = radius;
  const s0 = sampleRgbaNormalized(rgba, width, height, cx + rx, cy);
  const s1 = sampleRgbaNormalized(rgba, width, height, cx - rx, cy);
  const s2 = sampleRgbaNormalized(rgba, width, height, cx, cy + ry);
  const s3 = sampleRgbaNormalized(rgba, width, height, cx, cy - ry);
  return [
    (s0[0] + s1[0] + s2[0] + s3[0]) * 0.25,
    (s0[1] + s1[1] + s2[1] + s3[1]) * 0.25,
    (s0[2] + s1[2] + s2[2] + s3[2]) * 0.25,
  ];
}

/**
 * Pure-TS reference implementation of Section 4.1 Spot Removal on an RGBA8 image buffer.
 * Returns a new `Uint8ClampedArray` without mutating the input buffer.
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
    const radius = clampSpotRadius(spot.radius);
    const snapshot = new Uint8ClampedArray(out);

    const tgtMean =
      spot.mode === "heal"
        ? sampleFourTapRingMean(snapshot, width, height, spot.targetX, spot.targetY, radius)
        : undefined;
    const srcMean =
      spot.mode === "heal"
        ? sampleFourTapRingMean(snapshot, width, height, spot.sourceX, spot.sourceY, radius)
        : undefined;

    const rxUv = radius / Math.max(aspect, 1e-4);
    const minX = Math.max(0, Math.floor((spot.targetX - rxUv) * (width - 1)) - 1);
    const maxX = Math.min(width - 1, Math.ceil((spot.targetX + rxUv) * (width - 1)) + 1);
    const minY = Math.max(0, Math.floor((spot.targetY - radius) * (height - 1)) - 1);
    const maxY = Math.min(height - 1, Math.ceil((spot.targetY + radius) * (height - 1)) + 1);

    for (let py = minY; py <= maxY; py++) {
      const v = py * invH;
      for (let px = minX; px <= maxX; px++) {
        const u = px * invW;
        const alpha = computeSpotFeatherAlpha(u, v, spot, aspect);
        if (alpha <= 1e-6) continue;

        const srcU = clampUnit(spot.sourceX + (u - spot.targetX));
        const srcV = clampUnit(spot.sourceY + (v - spot.targetY));
        const srcRgb = sampleRgbaNormalized(snapshot, width, height, srcU, srcV);

        const idx = (py * width + px) * 4;
        const tgtRgb: [number, number, number] = [
          snapshot[idx] / 255,
          snapshot[idx + 1] / 255,
          snapshot[idx + 2] / 255,
        ];

        const [nr, ng, nb] = blendSpotPixel(tgtRgb, srcRgb, alpha, spot.mode, tgtMean, srcMean);
        out[idx] = Math.round(nr * 255);
        out[idx + 1] = Math.round(ng * 255);
        out[idx + 2] = Math.round(nb * 255);
      }
    }
  }

  return out;
}
