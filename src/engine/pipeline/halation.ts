import { clamp01 } from "./luts";
import { sampleRgbBilinearInto } from "./spatialFilters";

/**
 * Physical 35mm CineStill 800T Film Halation & Highlight Bloom (ARCH-074 / v0.82.0).
 * Exact 3-way parity formula matching WebGL2 (`#ifdef ENABLE_HALATION`) & Rust.
 */
export function getHalationRadius(width: number, height: number, halationSpread: number): number {
  const spread = Math.min(1.0, Math.max(0.1, halationSpread / 100.0));
  return Math.min(8, Math.max(1, Math.round(0.003 * spread * Math.max(1, width, height))));
}

/**
 * v0.82.0 (`processVersion >= 2`): continuous scale-invariant Halation base radius
 * (`clamp(longEdge * (0.0012 + spread/100 * 0.0020), 1.5, 32.0)`). Outer ring reaches `1.15 * r1`.
 */
export function getHalationRadiusV2(width: number, height: number, halationSpread: number): number {
  const spread = Math.min(1.0, Math.max(0.1, halationSpread / 100.0));
  const raw = Math.max(1, width, height) * (0.0012 + spread * 0.0020);
  return raw < 1.5 ? 1.5 : raw > 32.0 ? 32.0 : raw;
}

export const HALATION_CENTER_WEIGHT = 0.058716;

/**
 * 24 concentric ring taps `[dx, dy, weight]` (8 @ 0.38*r, 8 @ 0.72*r, 8 @ 1.15*r)
 * with golden-ratio octant phase offsets (0.0, 0.30, 0.60 rad) and Gaussian sigma = 0.85*r
 * so zero radial spokes form. Total weight including `HALATION_CENTER_WEIGHT` equals 1.0000.
 */
export const HALATION_25_RING_TAPS: ReadonlyArray<readonly [number, number, number]> = (() => {
  const rings: ReadonlyArray<readonly [number, number, number]> = [
    [0.38, 0.0, 0.053132],
    [0.72, 0.3, 0.041016],
    [1.15, 0.6, 0.023511],
  ];
  const taps: Array<readonly [number, number, number]> = [];
  const step = Math.PI * 0.25;
  for (let rIdx = 0; rIdx < rings.length; rIdx++) {
    const [rad, phase, w] = rings[rIdx];
    for (let k = 0; k < 8; k++) {
      const a = phase + k * step;
      taps.push([Math.cos(a) * rad, Math.sin(a) * rad, w]);
    }
  }
  return taps;
})();

export function evalHalationExcess(r: number, g: number, b: number, thresh: number): number {
  const excess = 0.2126 * r + 0.7152 * g + 0.0722 * b - thresh;
  return excess > 0 ? excess / Math.max(1.0 - thresh, 0.05) : 0;
}

export function applyHalationToRgb(
  r: number,
  g: number,
  b: number,
  halationAmount: number,
  halationThreshold = 82
): [number, number, number] {
  const cr = clamp01(r), cg = clamp01(g), cb = clamp01(b);
  if (!(halationAmount > 1e-4)) return [cr, cg, cb];
  const amt = Math.min(1.0, Math.max(0.0, halationAmount / 100.0));
  const thresh = Math.min(0.98, Math.max(0.5, halationThreshold / 100.0));
  const e = evalHalationExcess(cr, cg, cb, thresh);
  if (e <= 0) return [cr, cg, cb];

  const gs = e * amt * 0.85;
  const cs = e * amt * 0.20;
  const haloR = clamp01(gs + cs);
  const haloG = clamp01(gs * 0.34 + cs * 0.82);
  const haloB = clamp01(gs * 0.08 + cs * 0.60);
  return [
    clamp01(1.0 - (1.0 - cr) * (1.0 - haloR)),
    clamp01(1.0 - (1.0 - cg) * (1.0 - haloG)),
    clamp01(1.0 - (1.0 - cb) * (1.0 - haloB)),
  ];
}

export function runHalationStage(
  srcRgb: Float32Array,
  dstRgb: Float32Array | null,
  dstRgba: Uint8ClampedArray | null,
  unclippedDst: Uint8ClampedArray | null,
  outW: number,
  outH: number,
  startX: number,
  halationAmount: number,
  halationThreshold: number,
  halationSpread: number,
  showShadowClipping: boolean,
  showHighlightClipping: boolean,
  processVersion = 2
): void {
  const amt = Math.min(1.0, Math.max(0.0, halationAmount / 100.0));
  const thresh = Math.min(0.98, Math.max(0.5, halationThreshold / 100.0));
  const invDenom = 1.0 / Math.max(1.0 - thresh, 0.05);
  const isV2 = processVersion >= 2;
  const r1V2 = getHalationRadiusV2(outW, outH, halationSpread);
  const r1V1 = getHalationRadius(outW, outH, halationSpread);
  const r2V1 = r1V1 * 2;
  const d2V1 = Math.max(1, Math.round(0.707 * r2V1));
  const maxX = outW - 1, maxY = outH - 1, minX = Math.max(0, startX);
  const directPack = dstRgba !== null;
  const checkClip = showShadowClipping || showHighlightClipping;
  const hiClip = 254.0 / 255.0 - 1e-6, shClip = 1.0 / 255.0 + 1e-6;
  const glowFactor = amt * 0.85, coreFactor = amt * 0.20;
  const tmpTap = new Float32Array(3);

  const excessAtInt = (x: number, y: number): number => {
    const cx = x < minX ? minX : x > maxX ? maxX : x;
    const cy = y < 0 ? 0 : y > maxY ? maxY : y;
    const idx = (cy * outW + cx) * 3;
    const ex = 0.2126 * srcRgb[idx] + 0.7152 * srcRgb[idx + 1] + 0.0722 * srcRgb[idx + 2] - thresh;
    return ex > 0 ? ex * invDenom : 0;
  };

  for (let y = 0; y < outH; y++) {
    const rowOff = y * outW;
    for (let x = 0; x < startX; x++) {
      const pxIdx = rowOff + x, cIdx = pxIdx * 3;
      if (directPack) {
        const d4 = pxIdx << 2;
        const r8 = (srcRgb[cIdx] * 255 + 0.5) | 0;
        const g8 = (srcRgb[cIdx + 1] * 255 + 0.5) | 0;
        const b8 = (srcRgb[cIdx + 2] * 255 + 0.5) | 0;
        dstRgba[d4] = r8; dstRgba[d4 + 1] = g8; dstRgba[d4 + 2] = b8;
        if (unclippedDst) { unclippedDst[d4] = r8; unclippedDst[d4 + 1] = g8; unclippedDst[d4 + 2] = b8; }
      } else if (dstRgb && dstRgb !== srcRgb) {
        dstRgb[cIdx] = srcRgb[cIdx]; dstRgb[cIdx + 1] = srcRgb[cIdx + 1]; dstRgb[cIdx + 2] = srcRgb[cIdx + 2];
      }
    }

    for (let x = startX; x < outW; x++) {
      const pxIdx = rowOff + x, cIdx = pxIdx * 3;
      let r = srcRgb[cIdx], g = srcRgb[cIdx + 1], b = srcRgb[cIdx + 2];
      const coreEx = 0.2126 * r + 0.7152 * g + 0.0722 * b - thresh;
      const core = coreEx > 0 ? coreEx * invDenom : 0;

      let glow = 0.0;
      if (isV2) {
        glow = HALATION_CENTER_WEIGHT * core;
        for (let k = 0; k < 24; k++) {
          const tap = HALATION_25_RING_TAPS[k];
          sampleRgbBilinearInto(
            srcRgb,
            outW,
            outH,
            minX,
            x + tap[0] * r1V2,
            y + tap[1] * r1V2,
            tmpTap
          );
          const ex = 0.2126 * tmpTap[0] + 0.7152 * tmpTap[1] + 0.0722 * tmpTap[2] - thresh;
          if (ex > 0) {
            glow += tap[2] * ex * invDenom;
          }
        }
      } else {
        const inner =
          excessAtInt(x - r1V1, y) + excessAtInt(x + r1V1, y) + excessAtInt(x, y - r1V1) + excessAtInt(x, y + r1V1);
        const outer =
          excessAtInt(x - r2V1, y) + excessAtInt(x + r2V1, y) + excessAtInt(x, y - r2V1) + excessAtInt(x, y + r2V1) +
          excessAtInt(x - d2V1, y - d2V1) + excessAtInt(x + d2V1, y - d2V1) + excessAtInt(x - d2V1, y + d2V1) + excessAtInt(x + d2V1, y + d2V1);
        glow = 0.14 * inner + 0.055 * outer;
      }

      if (glow > 0 || core > 0) {
        const gs = glow * glowFactor, cs = core * coreFactor;
        const haloR = clamp01(gs + cs);
        const haloG = clamp01(gs * 0.34 + cs * 0.82);
        const haloB = clamp01(gs * 0.08 + cs * 0.60);
        r = clamp01(1.0 - (1.0 - r) * (1.0 - haloR));
        g = clamp01(1.0 - (1.0 - g) * (1.0 - haloG));
        b = clamp01(1.0 - (1.0 - b) * (1.0 - haloB));
      }

      if (directPack) {
        const d4 = pxIdx << 2;
        const r8 = (r * 255 + 0.5) | 0, g8 = (g * 255 + 0.5) | 0, b8 = (b * 255 + 0.5) | 0;
        if (unclippedDst) { unclippedDst[d4] = r8; unclippedDst[d4 + 1] = g8; unclippedDst[d4 + 2] = b8; }
        if (checkClip && showHighlightClipping && r >= hiClip && g >= hiClip && b >= hiClip) {
          dstRgba[d4] = 255; dstRgba[d4 + 1] = 36; dstRgba[d4 + 2] = 36;
        } else if (checkClip && showShadowClipping && r <= shClip && g <= shClip && b <= shClip) {
          dstRgba[d4] = 36; dstRgba[d4 + 1] = 110; dstRgba[d4 + 2] = 255;
        } else {
          dstRgba[d4] = r8; dstRgba[d4 + 1] = g8; dstRgba[d4 + 2] = b8;
        }
      } else {
        dstRgb![cIdx] = r; dstRgb![cIdx + 1] = g; dstRgb![cIdx + 2] = b;
      }
    }
  }
}
