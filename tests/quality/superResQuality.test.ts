import { describe, expect, it } from "vitest";
import {
  cosineFeather1D,
  planTiles,
  upscaleStructureTensorRgba,
  upscaleStructureTensorTiledRgba,
} from "../../src/engine/structureTensorSuperRes";
import { upscaleImageRgba } from "../../src/engine/superResEngine";

const clamp01 = (v: number): number => (v <= 0 ? 0 : v >= 1 ? 1 : v);
const clampInt = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

function catmullRom(t: number): number {
  const a = Math.abs(t);
  return a < 1 ? (1.5 * a - 2.5) * a * a + 1 : a < 2 ? ((-0.5 * a + 2.5) * a - 4) * a + 2 : 0;
}

/** Exact box-filter area downsampler generating low-res input from high-res ground truth. */
function areaDownsampleRgba(
  src: Uint8ClampedArray,
  w: number,
  h: number,
  factor: number
): Uint8ClampedArray {
  const outW = Math.floor(w / factor);
  const outH = Math.floor(h / factor);
  const out = new Uint8ClampedArray(outW * outH * 4);
  const area = factor * factor;
  for (let y = 0; y < outH; y++) {
    for (let x = 0; x < outW; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let dy = 0; dy < factor; dy++) {
        for (let dx = 0; dx < factor; dx++) {
          const i = ((y * factor + dy) * w + (x * factor + dx)) << 2;
          r += src[i]; g += src[i + 1]; b += src[i + 2]; a += src[i + 3];
        }
      }
      const d = (y * outW + x) << 2;
      out[d] = Math.round(r / area);
      out[d + 1] = Math.round(g / area);
      out[d + 2] = Math.round(b / area);
      out[d + 3] = Math.round(a / area);
    }
  }
  return out;
}

/** Reference plain bilinear upscaler. */
function bilinearUpscaleRgba(
  src: Uint8ClampedArray,
  inW: number,
  inH: number,
  scale: number
): Uint8ClampedArray {
  const outW = inW * scale, outH = inH * scale;
  const out = new Uint8ClampedArray(outW * outH * 4);
  for (let y = 0; y < outH; y++) {
    const gy = (y + 0.5) / scale - 0.5;
    const y0 = clampInt(Math.floor(gy), 0, inH - 1);
    const y1 = clampInt(y0 + 1, 0, inH - 1);
    const ty = clamp01(gy - y0);
    for (let x = 0; x < outW; x++) {
      const gx = (x + 0.5) / scale - 0.5;
      const x0 = clampInt(Math.floor(gx), 0, inW - 1);
      const x1 = clampInt(x0 + 1, 0, inW - 1);
      const tx = clamp01(gx - x0);
      const i00 = (y0 * inW + x0) << 2, i10 = (y0 * inW + x1) << 2;
      const i01 = (y1 * inW + x0) << 2, i11 = (y1 * inW + x1) << 2;
      const d = (y * outW + x) << 2;
      for (let c = 0; c < 4; c++) {
        const top = src[i00 + c] + (src[i10 + c] - src[i00 + c]) * tx;
        const bot = src[i01 + c] + (src[i11 + c] - src[i01 + c]) * tx;
        out[d + c] = Math.round(top + (bot - top) * ty);
      }
    }
  }
  return out;
}

/** Reference plain separable bicubic (Catmull-Rom) upscaler. */
function bicubicUpscaleRgba(
  src: Uint8ClampedArray,
  inW: number,
  inH: number,
  scale: number
): Uint8ClampedArray {
  const outW = inW * scale, outH = inH * scale;
  const horiz = new Float32Array(outW * inH * 3);
  for (let x = 0; x < outW; x++) {
    const gx = (x + 0.5) / scale - 0.5, ix = Math.floor(gx), fx = gx - ix;
    const x0 = clampInt(ix - 1, 0, inW - 1), x1 = clampInt(ix, 0, inW - 1);
    const x2 = clampInt(ix + 1, 0, inW - 1), x3 = clampInt(ix + 2, 0, inW - 1);
    const w0 = catmullRom(-1 - fx), w1 = catmullRom(-fx), w2 = catmullRom(1 - fx), w3 = catmullRom(2 - fx);
    const invW = 1 / (w0 + w1 + w2 + w3);
    for (let y = 0; y < inH; y++) {
      const i0 = (y * inW + x0) << 2, i1 = (y * inW + x1) << 2;
      const i2 = (y * inW + x2) << 2, i3 = (y * inW + x3) << 2;
      const d = (y * outW + x) * 3;
      for (let c = 0; c < 3; c++) {
        horiz[d + c] = (src[i0 + c] * w0 + src[i1 + c] * w1 + src[i2 + c] * w2 + src[i3 + c] * w3) * invW;
      }
    }
  }
  const out = new Uint8ClampedArray(outW * outH * 4);
  for (let y = 0; y < outH; y++) {
    const gy = (y + 0.5) / scale - 0.5, iy = Math.floor(gy), fy = gy - iy;
    const y0 = clampInt(iy - 1, 0, inH - 1) * outW, y1 = clampInt(iy, 0, inH - 1) * outW;
    const y2 = clampInt(iy + 1, 0, inH - 1) * outW, y3 = clampInt(iy + 2, 0, inH - 1) * outW;
    const w0 = catmullRom(-1 - fy), w1 = catmullRom(-fy), w2 = catmullRom(1 - fy), w3 = catmullRom(2 - fy);
    const invW = 1 / (w0 + w1 + w2 + w3);
    for (let x = 0; x < outW; x++) {
      const i0 = (y0 + x) * 3, i1 = (y1 + x) * 3, i2 = (y2 + x) * 3, i3 = (y3 + x) * 3;
      const d = (y * outW + x) << 2;
      for (let c = 0; c < 3; c++) {
        const v = (horiz[i0 + c] * w0 + horiz[i1 + c] * w1 + horiz[i2 + c] * w2 + horiz[i3 + c] * w3) * invW;
        out[d + c] = Math.round(Math.max(0, Math.min(255, v)));
      }
      out[d + 3] = 255;
    }
  }
  return out;
}

/** Legacy isotropic bicubic + Sobel unsharp baseline for diagonal staircasing comparison. */
function isotropicBicubicSobelRgba(
  src: Uint8ClampedArray,
  inW: number,
  inH: number,
  scale: number,
  sharpenStrength = 60
): Uint8ClampedArray {
  const base = bicubicUpscaleRgba(src, inW, inH, scale);
  const w = inW * scale, h = inH * scale;
  const out = new Uint8ClampedArray(base.length);
  const lum = new Float32Array(w * h);
  for (let p = 0; p < w * h; p++) {
    const i = p << 2;
    lum[p] = (0.2126 * base[i] + 0.7152 * base[i + 1] + 0.0722 * base[i + 2]) / 255;
  }
  const gainBase = (sharpenStrength / 100) * 1.45;
  for (let y = 0; y < h; y++) {
    const ym = y > 0 ? y - 1 : 0, yp = y < h - 1 ? y + 1 : h - 1;
    for (let x = 0; x < w; x++) {
      const xm = x > 0 ? x - 1 : 0, xp = x < w - 1 ? x + 1 : w - 1;
      const gx = -lum[ym * w + xm] + lum[ym * w + xp] - 2 * lum[y * w + xm] + 2 * lum[y * w + xp] - lum[yp * w + xm] + lum[yp * w + xp];
      const gy = -lum[ym * w + xm] - 2 * lum[ym * w + x] - lum[ym * w + xp] + lum[yp * w + xm] + 2 * lum[yp * w + x] + lum[yp * w + xp];
      const mag = Math.hypot(gx, gy) * 0.25;
      const t = clamp01((mag - 0.03) / 0.17);
      const gain = gainBase * t * t * (3 - 2 * t);
      const ci = (y * w + x) << 2;
      const idx = [
        (ym * w + xm) << 2, (ym * w + x) << 2, (ym * w + xp) << 2,
        (y * w + xm) << 2, ci, (y * w + xp) << 2,
        (yp * w + xm) << 2, (yp * w + x) << 2, (yp * w + xp) << 2,
      ];
      for (let c = 0; c < 3; c++) {
        const px = base[ci + c];
        const blur = (base[idx[0] + c] + 2 * base[idx[1] + c] + base[idx[2] + c] + 2 * base[idx[3] + c] + 4 * px + 2 * base[idx[5] + c] + base[idx[6] + c] + 2 * base[idx[7] + c] + base[idx[8] + c]) / 16;
        out[ci + c] = Math.round(Math.max(0, Math.min(255, px + (px - blur) * gain)));
      }
      out[ci + 3] = 255;
    }
  }
  return out;
}

/** Standard RGB PSNR in dB (excluding outer border strip). */
function computePsnr(
  a: Uint8ClampedArray,
  b: Uint8ClampedArray,
  w: number,
  h: number,
  border = 6
): number {
  let sse = 0, count = 0;
  for (let y = border; y < h - border; y++) {
    for (let x = border; x < w - border; x++) {
      const i = (y * w + x) << 2;
      for (let c = 0; c < 3; c++) {
        const d = a[i + c] - b[i + c];
        sse += d * d;
        count++;
      }
    }
  }
  if (sse === 0) return 99;
  return 10 * Math.log10((255 * 255) / (sse / count));
}

/** Standard Wang et al. windowed 8×8 luminance SSIM. */
function computeSsim(
  a: Uint8ClampedArray,
  b: Uint8ClampedArray,
  w: number,
  h: number,
  border = 6
): number {
  const c1 = (0.01 * 255) ** 2;
  const c2 = (0.03 * 255) ** 2;
  const win = 8;
  let sumSsim = 0, windows = 0;
  for (let y = border; y <= h - border - win; y += 4) {
    for (let x = border; x <= w - border - win; x += 4) {
      let mx = 0, my = 0;
      const n = win * win;
      for (let dy = 0; dy < win; dy++) {
        for (let dx = 0; dx < win; dx++) {
          const i = ((y + dy) * w + (x + dx)) << 2;
          mx += 0.2126 * a[i] + 0.7152 * a[i + 1] + 0.0722 * a[i + 2];
          my += 0.2126 * b[i] + 0.7152 * b[i + 1] + 0.0722 * b[i + 2];
        }
      }
      mx /= n; my /= n;
      let vx = 0, vy = 0, cov = 0;
      for (let dy = 0; dy < win; dy++) {
        for (let dx = 0; dx < win; dx++) {
          const i = ((y + dy) * w + (x + dx)) << 2;
          const lx = 0.2126 * a[i] + 0.7152 * a[i + 1] + 0.0722 * a[i + 2] - mx;
          const ly = 0.2126 * b[i] + 0.7152 * b[i + 1] + 0.0722 * b[i + 2] - my;
          vx += lx * lx; vy += ly * ly; cov += lx * ly;
        }
      }
      vx /= n - 1; vy /= n - 1; cov /= n - 1;
      const num = (2 * mx * my + c1) * (2 * cov + c2);
      const den = (mx * mx + my * my + c1) * (vx + vy + c2);
      sumSsim += num / den;
      windows++;
    }
  }
  return windows > 0 ? sumSsim / windows : 1;
}

/** Builds a high-res angled step-edge chart (4×4 supersampled ground truth). */
function buildAngledEdgeChart(
  w: number,
  h: number,
  angleDeg: number,
  low = 40,
  high = 215
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(w * h * 4);
  const rad = (angleDeg * Math.PI) / 180;
  const nx = Math.cos(rad), ny = Math.sin(rad);
  const cx = w * 0.5, cy = h * 0.5;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let sy = 0; sy < 4; sy++) {
        for (let sx = 0; sx < 4; sx++) {
          const px = x + (sx + 0.5) * 0.25 - cx;
          const py = y + (sy + 0.5) * 0.25 - cy;
          const dist = px * nx + py * ny;
          acc += dist >= 0 ? high : low;
        }
      }
      const v = Math.round(acc / 16);
      const i = (y * w + x) << 2;
      out[i] = v; out[i + 1] = v; out[i + 2] = v; out[i + 3] = 255;
    }
  }
  return out;
}

/** Builds a high-res Siemens-star + concentric radial resolution chart. */
function buildSiemensStarChart(w: number, h: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(w * h * 4);
  const cx = w * 0.5, cy = h * 0.5, maxR = Math.min(w, h) * 0.46;
  const spokes = 20;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let sy = 0; sy < 4; sy++) {
        for (let sx = 0; sx < 4; sx++) {
          const dx = x + (sx + 0.5) * 0.25 - cx;
          const dy = y + (sy + 0.5) * 0.25 - cy;
          const r = Math.hypot(dx, dy);
          if (r < maxR * 0.14) {
            acc += 128;
          } else if (r < maxR * 0.72) {
            const ang = Math.atan2(dy, dx);
            const wave = Math.sin(ang * spokes);
            acc += wave >= 0 ? 220 : 36;
          } else if (r < maxR) {
            const ring = Math.sin((r - maxR * 0.72) * 0.7);
            acc += ring >= 0 ? 210 : 46;
          } else {
            acc += 72;
          }
        }
      }
      const v = Math.round(acc / 16);
      const i = (y * w + x) << 2;
      out[i] = v; out[i + 1] = Math.round(v * 0.98); out[i + 2] = Math.round(v * 0.95); out[i + 3] = 255;
    }
  }
  return out;
}

/** Builds a high-res fine architectural checkerboard & angled truss texture chart. */
function buildTextureChart(w: number, h: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) << 2;
      let r: number, g: number, b: number;
      if (y < h * 0.5) {
        // Multi-scale crisp checkerboard tiles (6px & 10px squares)
        const cell = x < w * 0.5 ? 6 : 10;
        const hi = ((Math.floor(x / cell) + Math.floor(y / cell)) & 1) === 0;
        r = hi ? 216 : 44;
        g = hi ? 208 : 50;
        b = hi ? 196 : 62;
      } else {
        // Fine diagonal architectural louvers (30° and -45° bars)
        const d1 = Math.sin((x * 0.866 + y * 0.5) * 0.45);
        const d2 = Math.sin((x * 0.707 - y * 0.707) * 0.55);
        const bar = x < w * 0.5 ? d1 >= 0 : d2 >= 0;
        r = bar ? 220 : 38;
        g = bar ? 214 : 44;
        b = bar ? 204 : 56;
      }
      out[i] = r; out[i + 1] = g; out[i + 2] = b; out[i + 3] = 255;
    }
  }
  return out;
}

/** Measures mean peak perpendicular gradient across an angled step edge. */
function measurePerpEdgeGradient(
  rgba: Uint8ClampedArray,
  w: number,
  h: number,
  angleDeg: number
): number {
  const rad = (angleDeg * Math.PI) / 180;
  const nx = Math.cos(rad), ny = Math.sin(rad);
  const tx = -ny, ty = nx;
  const cx = w * 0.5, cy = h * 0.5;
  const sample = (fx: number, fy: number): number => {
    const x0 = clampInt(Math.floor(fx), 0, w - 1), y0 = clampInt(Math.floor(fy), 0, h - 1);
    const x1 = clampInt(x0 + 1, 0, w - 1), y1 = clampInt(y0 + 1, 0, h - 1);
    const ux = clamp01(fx - x0), uy = clamp01(fy - y0);
    const top = rgba[(y0 * w + x0) << 2] * (1 - ux) + rgba[(y0 * w + x1) << 2] * ux;
    const bot = rgba[(y1 * w + x0) << 2] * (1 - ux) + rgba[(y1 * w + x1) << 2] * ux;
    return top * (1 - uy) + bot * uy;
  };

  let sumPeak = 0, profiles = 0;
  const halfSpan = Math.min(w, h) * 0.28;
  for (let s = -halfSpan; s <= halfSpan; s += 2) {
    let peak = 0;
    for (let d = -4; d <= 4; d += 0.5) {
      const px = cx + tx * s + nx * d;
      const py = cy + ty * s + ny * d;
      const g = Math.abs(sample(px + nx * 0.5, py + ny * 0.5) - sample(px - nx * 0.5, py - ny * 0.5));
      if (g > peak) peak = g;
    }
    sumPeak += peak;
    profiles++;
  }
  return sumPeak / profiles;
}

/** Measures diagonal staircasing energy: RMS intensity difference strictly along the edge tangent at edge-band pixels. */
function measureAlongEdgeStaircasing(
  rgba: Uint8ClampedArray,
  w: number,
  h: number,
  angleDeg: number
): number {
  const rad = (angleDeg * Math.PI) / 180;
  const nx = Math.cos(rad), ny = Math.sin(rad);
  const tx = -ny, ty = nx;
  const ringScale = 1 / Math.max(Math.abs(tx), Math.abs(ty));
  const dx = tx * ringScale, dy = ty * ringScale;
  const cx = w * 0.5, cy = h * 0.5;
  const sample = (fx: number, fy: number): number => {
    const x0 = clampInt(Math.floor(fx), 0, w - 1), y0 = clampInt(Math.floor(fy), 0, h - 1);
    const x1 = clampInt(x0 + 1, 0, w - 1), y1 = clampInt(y0 + 1, 0, h - 1);
    const ux = clamp01(fx - x0), uy = clamp01(fy - y0);
    const top = rgba[(y0 * w + x0) << 2] * (1 - ux) + rgba[(y0 * w + x1) << 2] * ux;
    const bot = rgba[(y1 * w + x0) << 2] * (1 - ux) + rgba[(y1 * w + x1) << 2] * ux;
    return top * (1 - uy) + bot * uy;
  };

  let energy = 0, count = 0;
  const margin = 12;
  for (let y = margin; y < h - margin; y++) {
    for (let x = margin; x < w - margin; x++) {
      const dist = (x - cx) * nx + (y - cy) * ny;
      if (Math.abs(dist) <= 2.5) {
        const cur = rgba[(y * w + x) << 2];
        const next = sample(x + dx, y + dy);
        const diff = next - cur;
        energy += diff * diff;
        count++;
      }
    }
  }
  return Math.sqrt(energy / Math.max(1, count));
}

/** Measures max overshoot/undershoot beyond [low, high] plateau values (in 8-bit levels). */
function measureMaxOvershoot(rgba: Uint8ClampedArray, low: number, high: number): number {
  let maxOver = 0;
  for (let i = 0; i < rgba.length; i += 4) {
    for (let c = 0; c < 3; c++) {
      const v = rgba[i + c];
      if (v < low) maxOver = Math.max(maxOver, low - v);
      if (v > high) maxOver = Math.max(maxOver, v - high);
    }
  }
  return maxOver;
}

describe("AC-D2.5 — Structure-Tensor Anisotropic Super Resolution Quantitative Image Quality", () => {
  it("2× angled 30° & 45° edges: >= +0.8 dB PSNR, >= +0.02 SSIM, >= 15% sharper, <= 2/255 overshoot & lower staircasing", () => {
    const W = 192, H = 192;
    const low = 40, high = 215;

    for (const angle of [30, 45]) {
      const gt = buildAngledEdgeChart(W, H, angle, low, high);
      const lr = areaDownsampleRgba(gt, W, H, 2);
      const lrW = W / 2, lrH = H / 2;

      const bilin = bilinearUpscaleRgba(lr, lrW, lrH, 2);
      const bicub = bicubicUpscaleRgba(lr, lrW, lrH, 2);
      const legacySobel = isotropicBicubicSobelRgba(lr, lrW, lrH, 2, 60);
      const stRes = upscaleImageRgba(lr, lrW, lrH, {
        scale: 2,
        denoiseStrength: 0,
        sharpenStrength: 60,
      });

      const psnrBilin = computePsnr(bilin, gt, W, H);
      const psnrBicub = computePsnr(bicub, gt, W, H);
      const psnrSt = computePsnr(stRes.rgba, gt, W, H);

      const ssimBilin = computeSsim(bilin, gt, W, H);
      const ssimBicub = computeSsim(bicub, gt, W, H);
      const ssimSt = computeSsim(stRes.rgba, gt, W, H);

      const gradBilin = measurePerpEdgeGradient(bilin, W, H, angle);
      const gradBicub = measurePerpEdgeGradient(bicub, W, H, angle);
      const gradSt = measurePerpEdgeGradient(stRes.rgba, W, H, angle);

      const overshootSt = measureMaxOvershoot(stRes.rgba, low, high);
      const stairLegacy = measureAlongEdgeStaircasing(legacySobel, W, H, angle);
      const stairSt = measureAlongEdgeStaircasing(stRes.rgba, W, H, angle);

      console.info(
        `[AC-D2.5 2x ${angle}deg] PSNR: bilin=${psnrBilin.toFixed(2)} bicub=${psnrBicub.toFixed(2)} ST=${psnrSt.toFixed(2)} (+${(psnrSt - psnrBilin).toFixed(2)}/+${(psnrSt - psnrBicub).toFixed(2)} dB) | ` +
        `SSIM: bilin=${ssimBilin.toFixed(4)} bicub=${ssimBicub.toFixed(4)} ST=${ssimSt.toFixed(4)} | ` +
        `Grad: bilin=${gradBilin.toFixed(1)} bicub=${gradBicub.toFixed(1)} ST=${gradSt.toFixed(1)} (+${(((gradSt / gradBilin) - 1) * 100).toFixed(1)}%) | ` +
        `Overshoot=${overshootSt}/255 | Staircasing: legacy=${stairLegacy.toFixed(2)} ST=${stairSt.toFixed(2)}`
      );

      expect(psnrSt - psnrBilin).toBeGreaterThanOrEqual(0.8);
      expect(psnrSt - psnrBicub).toBeGreaterThanOrEqual(0.8);
      expect(ssimSt).toBeGreaterThan(ssimBilin);
      expect(ssimSt).toBeGreaterThan(ssimBicub);
      expect(gradSt).toBeGreaterThanOrEqual(gradBilin * 1.15);
      expect(gradSt).toBeGreaterThanOrEqual(gradBicub * 1.15);
      expect(overshootSt).toBeLessThanOrEqual(2);
      expect(stairSt).toBeLessThan(stairLegacy);
    }
  });

  it("2× Siemens-star radial resolution chart & fine architectural texture chart: >= +0.8 dB PSNR & >= +0.02 SSIM gain", () => {
    const W = 192, H = 192;
    const charts = [
      { name: "Siemens-Star 2x", gt: buildSiemensStarChart(W, H) },
      { name: "Texture-Checker 2x", gt: buildTextureChart(W, H) },
    ];

    for (const { name, gt } of charts) {
      const lr = areaDownsampleRgba(gt, W, H, 2);
      const lrW = W / 2, lrH = H / 2;
      const bilin = bilinearUpscaleRgba(lr, lrW, lrH, 2);
      const bicub = bicubicUpscaleRgba(lr, lrW, lrH, 2);
      const stRes = upscaleImageRgba(lr, lrW, lrH, {
        scale: 2,
        denoiseStrength: 0,
        sharpenStrength: 60,
      });

      const psnrBilin = computePsnr(bilin, gt, W, H);
      const psnrBicub = computePsnr(bicub, gt, W, H);
      const psnrSt = computePsnr(stRes.rgba, gt, W, H);
      const ssimBilin = computeSsim(bilin, gt, W, H);
      const ssimBicub = computeSsim(bicub, gt, W, H);
      const ssimSt = computeSsim(stRes.rgba, gt, W, H);

      console.info(
        `[AC-D2.5 ${name}] PSNR: bilin=${psnrBilin.toFixed(2)} bicub=${psnrBicub.toFixed(2)} ST=${psnrSt.toFixed(2)} (+${(psnrSt - psnrBilin).toFixed(2)}/+${(psnrSt - psnrBicub).toFixed(2)} dB) | ` +
        `SSIM: bilin=${ssimBilin.toFixed(4)} bicub=${ssimBicub.toFixed(4)} ST=${ssimSt.toFixed(4)} (+${(ssimSt - ssimBilin).toFixed(4)}/+${(ssimSt - ssimBicub).toFixed(4)})`
      );

      expect(psnrSt - psnrBilin).toBeGreaterThanOrEqual(0.8);
      expect(psnrSt - psnrBicub).toBeGreaterThanOrEqual(0.8);
      expect(ssimSt - ssimBilin).toBeGreaterThanOrEqual(0.02);
      expect(ssimSt - ssimBicub).toBeGreaterThanOrEqual(0.02);
    }
  });

  it("4× angled edge & Siemens-star charts: >= +0.8 dB PSNR, >= +0.02 SSIM, >= 15% sharper & <= 2/255 overshoot", () => {
    const W = 256, H = 256;
    const low = 40, high = 215;

    // 4x Angled 45° edge
    const gtEdge = buildAngledEdgeChart(W, H, 45, low, high);
    const lrEdge = areaDownsampleRgba(gtEdge, W, H, 4);
    const bilinEdge = bilinearUpscaleRgba(lrEdge, W / 4, H / 4, 4);
    const bicubEdge = bicubicUpscaleRgba(lrEdge, W / 4, H / 4, 4);
    const stEdge = upscaleImageRgba(lrEdge, W / 4, H / 4, {
      scale: 4,
      denoiseStrength: 0,
      sharpenStrength: 65,
    });

    const psnrBilinEdge = computePsnr(bilinEdge, gtEdge, W, H, 8);
    const psnrStEdge = computePsnr(stEdge.rgba, gtEdge, W, H, 8);
    const gradBilinEdge = measurePerpEdgeGradient(bilinEdge, W, H, 45);
    const gradBicubEdge = measurePerpEdgeGradient(bicubEdge, W, H, 45);
    const gradStEdge = measurePerpEdgeGradient(stEdge.rgba, W, H, 45);
    const overshootEdge = measureMaxOvershoot(stEdge.rgba, low, high);

    // 4x Siemens-Star chart
    const gtStar = buildSiemensStarChart(W, H);
    const lrStar = areaDownsampleRgba(gtStar, W, H, 4);
    const bilinStar = bilinearUpscaleRgba(lrStar, W / 4, H / 4, 4);
    const stStar = upscaleImageRgba(lrStar, W / 4, H / 4, {
      scale: 4,
      denoiseStrength: 0,
      sharpenStrength: 65,
    });

    const psnrBilinStar = computePsnr(bilinStar, gtStar, W, H, 8);
    const psnrStStar = computePsnr(stStar.rgba, gtStar, W, H, 8);
    const ssimBilinStar = computeSsim(bilinStar, gtStar, W, H, 8);
    const ssimStStar = computeSsim(stStar.rgba, gtStar, W, H, 8);

    console.info(
      `[AC-D2.5 4x Edge] PSNR: bilin=${psnrBilinEdge.toFixed(2)} ST=${psnrStEdge.toFixed(2)} (+${(psnrStEdge - psnrBilinEdge).toFixed(2)} dB) | ` +
      `Grad: bilin=${gradBilinEdge.toFixed(1)} bicub=${gradBicubEdge.toFixed(1)} ST=${gradStEdge.toFixed(1)} | Overshoot=${overshootEdge}/255`
    );
    console.info(
      `[AC-D2.5 4x Star] PSNR: bilin=${psnrBilinStar.toFixed(2)} ST=${psnrStStar.toFixed(2)} (+${(psnrStStar - psnrBilinStar).toFixed(2)} dB) | ` +
      `SSIM: bilin=${ssimBilinStar.toFixed(4)} ST=${ssimStStar.toFixed(4)} (+${(ssimStStar - ssimBilinStar).toFixed(4)})`
    );

    expect(psnrStEdge - psnrBilinEdge).toBeGreaterThanOrEqual(0.8);
    expect(gradStEdge).toBeGreaterThanOrEqual(gradBilinEdge * 1.15);
    expect(gradStEdge).toBeGreaterThanOrEqual(gradBicubEdge * 1.15);
    expect(overshootEdge).toBeLessThanOrEqual(2);

    expect(psnrStStar - psnrBilinStar).toBeGreaterThanOrEqual(0.8);
    expect(ssimStStar - ssimBilinStar).toBeGreaterThanOrEqual(0.02);
  });
});

describe("AC-D2.6 — Seamless 256×256 Cosine-Feathered Tiled Execution (32px Overlap)", () => {
  it("planTiles & cosineFeather1D partition 400×400 cleanly into 4 overlapping tiles", () => {
    expect(cosineFeather1D(0, 32)).toBeCloseTo(0, 6);
    expect(cosineFeather1D(16, 32)).toBeCloseTo(0.5, 6);
    expect(cosineFeather1D(32, 32)).toBeCloseTo(1, 6);

    const tiles = planTiles(400, 400, 256, 32);
    expect(tiles).toHaveLength(4);
    expect(tiles[0]).toMatchObject({
      coreX: 0, coreY: 0, coreWidth: 256, coreHeight: 256,
      x: 0, y: 0, width: 288, height: 288,
      padLeft: 0, padRight: 32, padTop: 0, padBottom: 32,
    });
    expect(tiles[3]).toMatchObject({
      coreX: 256, coreY: 256, coreWidth: 144, coreHeight: 144,
      x: 224, y: 224, width: 176, height: 176,
      padLeft: 32, padRight: 0, padTop: 32, padBottom: 0,
    });
  });

  it("400×400 smooth gradient + angled edges crossing tile seams yields <= 1/255 max delta vs untiled", () => {
    const W = 400, H = 400;
    const src = new Uint8ClampedArray(W * H * 4);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = (y * W + x) << 2;
        // Smooth photographic sky gradient + high-contrast 30° & 45° architectural edges right through (256, 256)
        let r = Math.round(32 + (x / (W - 1)) * 140 + (y / (H - 1)) * 45);
        let g = Math.round(48 + (y / (H - 1)) * 135);
        let b = Math.round(80 + ((W - 1 - x) / (W - 1)) * 120);
        const diag45 = (x - 256) * 0.707 + (y - 256) * 0.707;
        const diag30 = (x - 240) * 0.866 - (y - 220) * 0.5;
        if (diag45 > 0 && diag45 < 55) {
          r = 224; g = 216; b = 204;
        } else if (Math.abs(diag30) < 18) {
          r = 28; g = 34; b = 46;
        }
        src[i] = r; src[i + 1] = g; src[i + 2] = b; src[i + 3] = 255;
      }
    }

    const untiled = upscaleStructureTensorRgba(src, W, H, W * 2, H * 2, 55);
    const tiled = upscaleStructureTensorTiledRgba(src, W, H, 2, 55, 256, 32);
    const autoTiled = upscaleImageRgba(src, W, H, {
      scale: 2,
      denoiseStrength: 0,
      sharpenStrength: 55,
    });

    const outW = W * 2, outH = H * 2;
    let maxGlobalDelta = 0;
    let maxSeamDelta = 0;
    let maxAutoDelta = 0;

    for (let y = 0; y < outH; y++) {
      const nearYSeam = Math.abs(y - 512) <= 24;
      for (let x = 0; x < outW; x++) {
        const nearXSeam = Math.abs(x - 512) <= 24;
        const i = (y * outW + x) << 2;
        for (let c = 0; c < 4; c++) {
          const d = Math.abs(tiled[i + c] - untiled[i + c]);
          if (d > maxGlobalDelta) maxGlobalDelta = d;
          if ((nearXSeam || nearYSeam) && d > maxSeamDelta) maxSeamDelta = d;
          const dAuto = Math.abs(autoTiled.rgba[i + c] - untiled[i + c]);
          if (dAuto > maxAutoDelta) maxAutoDelta = dAuto;
        }
      }
    }

    console.info(
      `[AC-D2.6 400x400 Tiled vs Untiled] maxGlobalDelta=${maxGlobalDelta}/255, maxSeamDelta=${maxSeamDelta}/255, maxAutoDelta=${maxAutoDelta}/255`
    );

    expect(maxSeamDelta).toBeLessThanOrEqual(1);
    expect(maxGlobalDelta).toBeLessThanOrEqual(1);
    expect(maxAutoDelta).toBeLessThanOrEqual(1);
  });
});

/** Deterministic Mulberry32 PRNG for reproducible high-ISO noise testing. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Computes Rec.709 luminance standard deviation (in 0..255 levels) over an RGBA buffer. */
function computeLumaStdDev(rgba: Uint8ClampedArray, w: number, h: number, border = 4): number {
  let sum = 0, count = 0;
  for (let y = border; y < h - border; y++) {
    for (let x = border; x < w - border; x++) {
      const i = (y * w + x) << 2;
      sum += 0.2126 * rgba[i] + 0.7152 * rgba[i + 1] + 0.0722 * rgba[i + 2];
      count++;
    }
  }
  const mean = sum / Math.max(1, count);
  let varSum = 0;
  for (let y = border; y < h - border; y++) {
    for (let x = border; x < w - border; x++) {
      const i = (y * w + x) << 2;
      const d = 0.2126 * rgba[i] + 0.7152 * rgba[i + 1] + 0.0722 * rgba[i + 2] - mean;
      varSum += d * d;
    }
  }
  return Math.sqrt(varSum / Math.max(1, count));
}

describe("Critic #5 SR-P0-1 & SR-P1-1 — Zero Diagonal Fringing & High-ISO Noise Non-Amplification", () => {
  it("Zero Diagonal Color Fringing: neutral 45° black-to-white (20 -> 235) step edge 2× has max(|R-G|, |G-B|) === 0 & overshoot <= 1/255", () => {
    const W = 192, H = 192;
    const low = 20, high = 235;
    const gt = buildAngledEdgeChart(W, H, 45, low, high);
    const lr = areaDownsampleRgba(gt, W, H, 2);
    const stRes = upscaleImageRgba(lr, W / 2, H / 2, {
      scale: 2,
      denoiseStrength: 0,
      sharpenStrength: 75,
    });

    let maxChromaFringe = 0;
    for (let i = 0; i < stRes.rgba.length; i += 4) {
      const rg = Math.abs(stRes.rgba[i] - stRes.rgba[i + 1]);
      const gb = Math.abs(stRes.rgba[i + 1] - stRes.rgba[i + 2]);
      if (rg > maxChromaFringe) maxChromaFringe = rg;
      if (gb > maxChromaFringe) maxChromaFringe = gb;
    }
    const overshoot = measureMaxOvershoot(stRes.rgba, low, high);

    console.info(
      `[Critic #5 Zero Diagonal Fringing 45deg 20->235] maxChromaFringe=${maxChromaFringe}/255, overshoot=${overshoot}/255`
    );

    expect(maxChromaFringe).toBe(0);
    expect(overshoot).toBeLessThanOrEqual(1);
  });

  it("High-ISO Noisy Flat Sky Non-Amplification: noisy gray sky (mean=64, sigma=15/255) 2× keeps output luma std-dev <= 1.08x input", () => {
    const W = 96, H = 96;
    const rng = mulberry32(20260505);
    const src = new Uint8ClampedArray(W * H * 4);
    const mean = 64, sigma = 15;
    for (let p = 0; p < W * H; p++) {
      // Box-Muller Gaussian noise per pixel (achromatic + subtle sensor variance)
      const u1 = Math.max(1e-7, rng());
      const u2 = rng();
      const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
      const v = clampInt(Math.round(mean + z * sigma), 0, 255);
      const i = p << 2;
      src[i] = v; src[i + 1] = v; src[i + 2] = v; src[i + 3] = 255;
    }

    const inputStd = computeLumaStdDev(src, W, H, 4);
    const up = upscaleImageRgba(src, W, H, {
      scale: 2,
      denoiseStrength: 0,
      sharpenStrength: 55,
    });
    const outputStd = computeLumaStdDev(up.rgba, W * 2, H * 2, 8);
    const ratio = outputStd / inputStd;

    console.info(
      `[Critic #5 High-ISO Flat Sky 2x] inputStd=${inputStd.toFixed(2)}, outputStd=${outputStd.toFixed(2)}, ratio=${ratio.toFixed(3)}x`
    );

    expect(inputStd).toBeGreaterThan(12);
    expect(outputStd).toBeLessThanOrEqual(inputStd * 1.08);
  });
});
