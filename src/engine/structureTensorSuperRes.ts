/**
 * Sprint D2 (ARCH-023) — Structure-Tensor Anisotropic Edge-Directed Super Resolution (2× / 4×)
 * with 2-Iteration Back-Projection (IBP), Halo-Clamped Across-Edge Sharpening,
 * and Seamless 256×256 (32px Overlap) Cosine-Feathered Tiled Execution (< 380 LOC).
 */

export const DEFAULT_TILE_SIZE = 256;
export const DEFAULT_TILE_OVERLAP = 32;

export interface TileRect {
  x: number; y: number; width: number; height: number;
  coreX: number; coreY: number; coreWidth: number; coreHeight: number;
  padLeft: number; padRight: number; padTop: number; padBottom: number;
}

interface StructureTensorField {
  lam1: Float32Array; coh: Float32Array; nx: Float32Array; ny: Float32Array;
}

const clamp01 = (v: number): number => (v <= 0 ? 0 : v >= 1 ? 1 : v);
const clampInt = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);
const luma709 = (r: number, g: number, b: number): number => 0.2126 * r + 0.7152 * g + 0.0722 * b;
const smoothstep = (e0: number, e1: number, x: number): number => {
  const t = clamp01((x - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
};
const catmullRom = (t: number): number => {
  const a = Math.abs(t);
  return a < 1 ? (1.5 * a - 2.5) * a * a + 1 : a < 2 ? ((-0.5 * a + 2.5) * a - 4) * a + 2 : 0;
};

/** Fast edge-rejected Immerkaer 3×3 Laplacian-MAD luminance noise estimator (`sigmaHat` in `[0, 0.5]`, parity with Rust). */
export function estimateLumaNoiseSigma(
  buf: Float32Array | Uint8ClampedArray, w: number, h: number, stride = 3, scale = 1
): number {
  if (w < 3 || h < 3) return 0;
  const lum = (x: number, y: number): number => {
    const i = (y * w + x) * stride;
    return luma709(buf[i], buf[i + 1], buf[i + 2]) * scale;
  };
  const interior = (w - 2) * (h - 2);
  const step = Math.max(1, Math.floor(Math.sqrt(Math.floor(interior / 4096))));
  const responses: number[] = [];
  for (let y = 1; y < h - 1; y += step) {
    for (let x = 1; x < w - 1; x += step) {
      const tl = lum(x - 1, y - 1), tc = lum(x, y - 1), tr = lum(x + 1, y - 1);
      const ml = lum(x - 1, y), mc = lum(x, y), mr = lum(x + 1, y);
      const bl = lum(x - 1, y + 1), bc = lum(x, y + 1), br = lum(x + 1, y + 1);
      const mn = Math.min(tl, tc, tr, ml, mc, mr, bl, bc, br);
      const mx = Math.max(tl, tc, tr, ml, mc, mr, bl, bc, br);
      if (mx - mn >= 0.45) continue;
      const lap = tl - 2 * tc + tr - 2 * ml + 4 * mc - 2 * mr + bl - 2 * bc + br;
      responses.push(Math.abs(lap));
    }
  }
  if (responses.length < 8) return 0;
  responses.sort((a, b) => a - b);
  // Immerkaer 3x3 kernel L2 norm = 6.0; MAD-to-sigma = 1 / (6 * 0.67449) = 1 / 4.04694
  const sigma = responses[responses.length >> 1] / 4.04694;
  return sigma <= 0 ? 0 : sigma >= 0.5 ? 0.5 : sigma;
}

/** 1D raised-cosine border feather: w(d) = 0.5 * (1 - cos(PI * clamp(d / overlap, 0, 1))). */
export function cosineFeather1D(dist: number, overlap: number): number {
  return overlap <= 0 ? (dist >= 0 ? 1 : 0) : 0.5 * (1 - Math.cos(Math.PI * clamp01(dist / overlap)));
}

/** Plans overlapping source tiles with overlap halos for seam-free tiled execution. */
export function planTiles(
  width: number, height: number, tileSize = DEFAULT_TILE_SIZE, overlap = DEFAULT_TILE_OVERLAP
): TileRect[] {
  const safeW = Math.max(0, Math.floor(width)), safeH = Math.max(0, Math.floor(height));
  if (safeW === 0 || safeH === 0) return [];
  const step = Math.max(16, Math.floor(tileSize)), ov = Math.max(0, Math.min(Math.floor(overlap), step));
  const tiles: TileRect[] = [];
  for (let coreY = 0; coreY < safeH; coreY += step) {
    const coreH = Math.min(step, safeH - coreY), y0 = Math.max(0, coreY - ov), y1 = Math.min(safeH, coreY + coreH + ov);
    for (let coreX = 0; coreX < safeW; coreX += step) {
      const coreW = Math.min(step, safeW - coreX), x0 = Math.max(0, coreX - ov), x1 = Math.min(safeW, coreX + coreW + ov);
      tiles.push({
        x: x0, y: y0, width: x1 - x0, height: y1 - y0,
        coreX, coreY, coreWidth: coreW, coreHeight: coreH,
        padLeft: coreX - x0, padRight: x1 - (coreX + coreW), padTop: coreY - y0, padBottom: y1 - (coreY + coreH),
      });
    }
  }
  return tiles;
}

/** Separable 4-tap Catmull-Rom resampler (`ch` channels) with monotonic segment clamping (zero overshoot). */
function resampleCatmullRom(
  src: Float32Array, inW: number, inH: number, outW: number, outH: number, ch: number, clampUnit: boolean
): Float32Array {
  const horiz = new Float32Array(outW * inH * ch), scaleX = inW / outW, maxInX = inW - 1;
  const ix0 = new Int32Array(outW), ix1 = new Int32Array(outW), ix2 = new Int32Array(outW), ix3 = new Int32Array(outW);
  const wx0 = new Float32Array(outW), wx1 = new Float32Array(outW), wx2 = new Float32Array(outW), wx3 = new Float32Array(outW);
  for (let x = 0; x < outW; x++) {
    const gx = (x + 0.5) * scaleX - 0.5, ix = Math.floor(gx), fx = gx - ix;
    ix0[x] = clampInt(ix - 1, 0, maxInX); ix1[x] = clampInt(ix, 0, maxInX);
    ix2[x] = clampInt(ix + 1, 0, maxInX); ix3[x] = clampInt(ix + 2, 0, maxInX);
    const w0 = catmullRom(-1 - fx), w1 = catmullRom(-fx), w2 = catmullRom(1 - fx), w3 = catmullRom(2 - fx);
    const invW = 1 / (w0 + w1 + w2 + w3);
    wx0[x] = w0 * invW; wx1[x] = w1 * invW; wx2[x] = w2 * invW; wx3[x] = w3 * invW;
  }
  for (let y = 0; y < inH; y++) {
    const srcRow = y * inW, dstRow = y * outW;
    for (let x = 0; x < outW; x++) {
      const i0 = (srcRow + ix0[x]) * ch, i1 = (srcRow + ix1[x]) * ch, i2 = (srcRow + ix2[x]) * ch, i3 = (srcRow + ix3[x]) * ch;
      const dst = (dstRow + x) * ch, w0 = wx0[x], w1 = wx1[x], w2 = wx2[x], w3 = wx3[x];
      for (let c = 0; c < ch; c++) {
        const a = src[i1 + c], b = src[i2 + c], v = src[i0 + c] * w0 + a * w1 + b * w2 + src[i3 + c] * w3;
        const lo = a < b ? a : b, hi = a > b ? a : b;
        horiz[dst + c] = v < lo ? lo : v > hi ? hi : v;
      }
    }
  }
  const dstBuf = new Float32Array(outW * outH * ch), scaleY = inH / outH, maxInY = inH - 1;
  for (let y = 0; y < outH; y++) {
    const gy = (y + 0.5) * scaleY - 0.5, iy = Math.floor(gy), fy = gy - iy;
    const y0 = clampInt(iy - 1, 0, maxInY) * outW, y1 = clampInt(iy, 0, maxInY) * outW;
    const y2 = clampInt(iy + 1, 0, maxInY) * outW, y3 = clampInt(iy + 2, 0, maxInY) * outW;
    const w0 = catmullRom(-1 - fy), w1 = catmullRom(-fy), w2 = catmullRom(1 - fy), w3 = catmullRom(2 - fy);
    const invW = 1 / (w0 + w1 + w2 + w3), k0 = w0 * invW, k1 = w1 * invW, k2 = w2 * invW, k3 = w3 * invW, dstRow = y * outW;
    for (let x = 0; x < outW; x++) {
      const i0 = (y0 + x) * ch, i1 = (y1 + x) * ch, i2 = (y2 + x) * ch, i3 = (y3 + x) * ch, dst = (dstRow + x) * ch;
      for (let c = 0; c < ch; c++) {
        const a = horiz[i1 + c], b = horiz[i2 + c];
        let v = horiz[i0 + c] * k0 + a * k1 + b * k2 + horiz[i3 + c] * k3;
        const lo = a < b ? a : b, hi = a > b ? a : b;
        v = v < lo ? lo : v > hi ? hi : v;
        dstBuf[dst + c] = clampUnit ? clamp01(v) : v;
      }
    }
  }
  return dstBuf;
}

/** Separable 3×3 local min/max over source RGB (bounds IBP & sharpening for zero ringing). */
function computeSourceBounds3x3(src: Float32Array, w: number, h: number): { minBuf: Float32Array; maxBuf: Float32Array } {
  const len = w * h * 3, maxX = w - 1, maxY = h - 1;
  const hMin = new Float32Array(len), hMax = new Float32Array(len);
  const minBuf = new Float32Array(len), maxBuf = new Float32Array(len);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const iL = (row + (x > 0 ? x - 1 : 0)) * 3, iC = (row + x) * 3, iR = (row + (x < maxX ? x + 1 : maxX)) * 3;
      for (let c = 0; c < 3; c++) {
        hMin[iC + c] = Math.min(src[iL + c], src[iC + c], src[iR + c]);
        hMax[iC + c] = Math.max(src[iL + c], src[iC + c], src[iR + c]);
      }
    }
  }
  for (let y = 0; y < h; y++) {
    const ym = (y > 0 ? y - 1 : 0) * w, yc = y * w, yp = (y < maxY ? y + 1 : maxY) * w;
    for (let x = 0; x < w; x++) {
      const iT = (ym + x) * 3, iC = (yc + x) * 3, iB = (yp + x) * 3;
      for (let c = 0; c < 3; c++) {
        minBuf[iC + c] = Math.min(hMin[iT + c], hMin[iC + c], hMin[iB + c]);
        maxBuf[iC + c] = Math.max(hMax[iT + c], hMax[iC + c], hMax[iB + c]);
      }
    }
  }
  return { minBuf, maxBuf };
}

/** 3×3 Scharr gradients + 3×3 Gaussian-smoothed 2×2 Structure Tensor on luminance Y. */
function computeStructureTensor(hi: Float32Array, w: number, h: number): StructureTensorField {
  const n = w * h, lum = new Float32Array(n), maxX = w - 1, maxY = h - 1, inv32 = 1 / 32;
  for (let p = 0, i = 0; p < n; p++, i += 3) lum[p] = 0.2126 * hi[i] + 0.7152 * hi[i + 1] + 0.0722 * hi[i + 2];
  const rxx = new Float32Array(n), rxy = new Float32Array(n), ryy = new Float32Array(n);
  for (let y = 0; y < h; y++) {
    const ym = (y > 0 ? y - 1 : 0) * w, yc = y * w, yp = (y < maxY ? y + 1 : maxY) * w;
    for (let x = 0; x < w; x++) {
      const xm = x > 0 ? x - 1 : 0, xp = x < maxX ? x + 1 : maxX;
      const tl = lum[ym + xm], tc = lum[ym + x], tr = lum[ym + xp], ml = lum[yc + xm], mr = lum[yc + xp];
      const bl = lum[yp + xm], bc = lum[yp + x], br = lum[yp + xp];
      const gx = (-3 * tl + 3 * tr - 10 * ml + 10 * mr - 3 * bl + 3 * br) * inv32;
      const gy = (-3 * tl - 10 * tc - 3 * tr + 3 * bl + 10 * bc + 3 * br) * inv32;
      const p = yc + x;
      rxx[p] = gx * gx; rxy[p] = gx * gy; ryy[p] = gy * gy;
    }
  }
  const lam1 = new Float32Array(n), coh = new Float32Array(n), nx = new Float32Array(n), ny = new Float32Array(n);
  for (let y = 0; y < h; y++) {
    const ym = (y > 0 ? y - 1 : 0) * w, yc = y * w, yp = (y < maxY ? y + 1 : maxY) * w;
    for (let x = 0; x < w; x++) {
      const xm = x > 0 ? x - 1 : 0, xp = x < maxX ? x + 1 : maxX;
      const i00 = ym + xm, i01 = ym + x, i02 = ym + xp, i10 = yc + xm, i11 = yc + x, i12 = yc + xp;
      const i20 = yp + xm, i21 = yp + x, i22 = yp + xp;
      const jxx = (rxx[i00] + 2 * rxx[i01] + rxx[i02] + 2 * rxx[i10] + 4 * rxx[i11] + 2 * rxx[i12] + rxx[i20] + 2 * rxx[i21] + rxx[i22]) * 0.0625;
      const jxy = (rxy[i00] + 2 * rxy[i01] + rxy[i02] + 2 * rxy[i10] + 4 * rxy[i11] + 2 * rxy[i12] + rxy[i20] + 2 * rxy[i21] + rxy[i22]) * 0.0625;
      const jyy = (ryy[i00] + 2 * ryy[i01] + ryy[i02] + 2 * ryy[i10] + 4 * ryy[i11] + 2 * ryy[i12] + ryy[i20] + 2 * ryy[i21] + ryy[i22]) * 0.0625;
      const trace = jxx + jyy, diff = jxx - jyy, disc = Math.hypot(diff, 2 * jxy);
      const l1 = 0.5 * (trace + disc), l2 = Math.max(0, 0.5 * (trace - disc)), phi = 0.5 * Math.atan2(2 * jxy, diff);
      lam1[i11] = l1; coh[i11] = (l1 - l2) / (l1 + l2 + 1e-6); nx[i11] = Math.cos(phi); ny[i11] = Math.sin(phi);
    }
  }
  return { lam1, coh, nx, ny };
}

function sampleBilinearChannel(buf: Float32Array, w: number, h: number, fx: number, fy: number, c: number): number {
  const cx = fx <= 0 ? 0 : fx >= w - 1 ? w - 1 : fx, cy = fy <= 0 ? 0 : fy >= h - 1 ? h - 1 : fy;
  const x0 = cx | 0, y0 = cy | 0, x1 = x0 < w - 1 ? x0 + 1 : x0, y1 = y0 < h - 1 ? y0 + 1 : y0;
  const tx = cx - x0, ty = cy - y0;
  const i00 = (y0 * w + x0) * 3 + c, i10 = (y0 * w + x1) * 3 + c, i01 = (y1 * w + x0) * 3 + c, i11 = (y1 * w + x1) * 3 + c;
  const top = buf[i00] + (buf[i10] - buf[i00]) * tx;
  return top + (buf[i01] + (buf[i11] - buf[i01]) * tx - top) * ty;
}

function sampleBilinearLuma(buf: Float32Array, w: number, h: number, fx: number, fy: number): number {
  const cx = fx <= 0 ? 0 : fx >= w - 1 ? w - 1 : fx, cy = fy <= 0 ? 0 : fy >= h - 1 ? h - 1 : fy;
  const x0 = cx | 0, y0 = cy | 0, x1 = x0 < w - 1 ? x0 + 1 : x0, y1 = y0 < h - 1 ? y0 + 1 : y0;
  const tx = cx - x0, ty = cy - y0;
  const i00 = (y0 * w + x0) * 3, i10 = (y0 * w + x1) * 3, i01 = (y1 * w + x0) * 3, i11 = (y1 * w + x1) * 3;
  const y00 = luma709(buf[i00], buf[i00 + 1], buf[i00 + 2]), y10 = luma709(buf[i10], buf[i10 + 1], buf[i10 + 2]);
  const y01 = luma709(buf[i01], buf[i01 + 1], buf[i01 + 2]), y11 = luma709(buf[i11], buf[i11 + 1], buf[i11 + 2]);
  const top = y00 + (y10 - y00) * tx;
  return top + (y01 + (y11 - y01) * tx - top) * ty;
}

/** Along-edge anisotropic anti-aliasing (noise-gated to prevent high-ISO worms). */
function applyAlongEdgeAA(
  hi: Float32Array, w: number, h: number, st: StructureTensorField, aaLo: number, aaHi: number, strength = 0.32
): Float32Array {
  const out = new Float32Array(hi.length);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const p = row + x, ci = p * 3, wAA = strength * st.coh[p] * smoothstep(aaLo, aaHi, st.lam1[p]);
      if (wAA <= 1e-5) { out[ci] = hi[ci]; out[ci + 1] = hi[ci + 1]; out[ci + 2] = hi[ci + 2]; continue; }
      const tx = -st.ny[p], ty = st.nx[p], ring = 1 / Math.max(Math.abs(tx), Math.abs(ty), 1e-6);
      const dx = tx * ring, dy = ty * ring, px = x + dx, py = y + dy, mx = x - dx, my = y - dy;
      for (let c = 0; c < 3; c++) {
        const alongAvg = 0.5 * (sampleBilinearChannel(hi, w, h, px, py, c) + sampleBilinearChannel(hi, w, h, mx, my, c));
        out[ci + c] = hi[ci + c] + (alongAvg - hi[ci + c]) * wAA;
      }
    }
  }
  return out;
}

function downsampleAreaRgb(hi: Float32Array, outW: number, outH: number, inW: number, inH: number): Float32Array {
  const down = new Float32Array(inW * inH * 3), rx = outW / inW, ry = outH / inH;
  for (let y = 0; y < inH; y++) {
    const y0 = Math.floor(y * ry), y1 = Math.max(y0 + 1, Math.min(outH, Math.ceil((y + 1) * ry)));
    for (let x = 0; x < inW; x++) {
      const x0 = Math.floor(x * rx), x1 = Math.max(x0 + 1, Math.min(outW, Math.ceil((x + 1) * rx)));
      let sr = 0, sg = 0, sb = 0, n = 0;
      for (let yy = y0; yy < y1; yy++) {
        const rowOff = yy * outW;
        for (let xx = x0; xx < x1; xx++) { const i = (rowOff + xx) * 3; sr += hi[i]; sg += hi[i + 1]; sb += hi[i + 2]; n++; }
      }
      const d = (y * inW + x) * 3, inv = 1 / n;
      down[d] = sr * inv; down[d + 1] = sg * inv; down[d + 2] = sb * inv;
    }
  }
  return down;
}

/** Luminance-domain across-edge halo-clamped sharpening (zero diagonal RGB fringing, 0/255 overshoot). */
function applyAcrossEdgeSharpen(
  hi: Float32Array, w: number, h: number, inW: number, inH: number,
  srcMin: Float32Array, srcMax: Float32Array, st: StructureTensorField,
  sharpenStrength: number, l1Lo: number, l1Hi: number
): Float32Array {
  if (sharpenStrength <= 0) return hi;
  const out = new Float32Array(hi.length), gain = (sharpenStrength / 100) * 1.35;
  const scaleX = inW / w, scaleY = inH / h, maxX = w - 1, maxY = h - 1, maxInX = inW - 1, maxInY = inH - 1;
  for (let y = 0; y < h; y++) {
    const ym = (y > 0 ? y - 1 : 0) * w, yc = y * w, yp = (y < maxY ? y + 1 : maxY) * w;
    const iy = clampInt(Math.floor((y + 0.5) * scaleY), 0, maxInY) * inW;
    for (let x = 0; x < w; x++) {
      const p = yc + x, ci = p * 3, edgeMask = smoothstep(l1Lo, l1Hi, st.lam1[p]) * (0.4 + 0.6 * st.coh[p]) * gain;
      if (edgeMask <= 1e-5) { out[ci] = hi[ci]; out[ci + 1] = hi[ci + 1]; out[ci + 2] = hi[ci + 2]; continue; }
      const xm = x > 0 ? x - 1 : 0, xp = x < maxX ? x + 1 : maxX;
      const px = x + st.nx[p], py = y + st.ny[p], mx = x - st.nx[p], my = y - st.ny[p];
      const yCenter = luma709(hi[ci], hi[ci + 1], hi[ci + 2]);
      const dY = (yCenter - 0.5 * (sampleBilinearLuma(hi, w, h, px, py) + sampleBilinearLuma(hi, w, h, mx, my))) * edgeMask;
      const sIdx = (iy + clampInt(Math.floor((x + 0.5) * scaleX), 0, maxInX)) * 3;
      const i0 = (ym + xm) * 3, i1 = (ym + x) * 3, i2 = (ym + xp) * 3, i3 = (yc + xm) * 3;
      const i5 = (yc + xp) * 3, i6 = (yp + xm) * 3, i7 = (yp + x) * 3, i8 = (yp + xp) * 3;
      for (let c = 0; c < 3; c++) {
        const cur = hi[ci + c];
        const loNb = Math.min(cur, hi[i0 + c], hi[i1 + c], hi[i2 + c], hi[i3 + c], hi[i5 + c], hi[i6 + c], hi[i7 + c], hi[i8 + c]);
        const hiNb = Math.max(cur, hi[i0 + c], hi[i1 + c], hi[i2 + c], hi[i3 + c], hi[i5 + c], hi[i6 + c], hi[i7 + c], hi[i8 + c]);
        const loB = Math.max(srcMin[sIdx + c], loNb - 0.007), hiB = Math.min(srcMax[sIdx + c], hiNb + 0.007);
        const cand = cur + dY;
        out[ci + c] = clamp01(loB <= hiB ? (cand < loB ? loB : cand > hiB ? hiB : cand) : Math.max(srcMin[sIdx + c], Math.min(srcMax[sIdx + c], cand)));
      }
    }
  }
  return out;
}

/** Core untiled Structure-Tensor Anisotropic Edge-Directed Super Resolution (float RGB). */
function runStructureTensorCoreFloat(
  srcRgba: Uint8ClampedArray, srcW: number, srcH: number, outW: number, outH: number,
  sharpenStrength: number, precomputedSigma?: number
): Float32Array {
  const inv255 = 1 / 255, srcFloat = new Float32Array(srcW * srcH * 3);
  for (let p = 0; p < srcW * srcH; p++) {
    const s = p << 2, d = p * 3;
    srcFloat[d] = srcRgba[s] * inv255; srcFloat[d + 1] = srcRgba[s + 1] * inv255; srcFloat[d + 2] = srcRgba[s + 2] * inv255;
  }
  const sigmaHat = precomputedSigma ?? estimateLumaNoiseSigma(srcFloat, srcW, srcH, 3, 1);
  const sig2 = sigmaHat * sigmaHat;
  const aaLo = Math.max(0.0008, 2.5 * sig2), aaHi = Math.max(0.012, 12.0 * sig2);
  const l1Lo = Math.max(0.001, 2.5 * sig2), l1Hi = Math.max(0.018, 12.0 * sig2);
  const ibpGate = 1.4 * sigmaHat;

  const { minBuf: srcMin, maxBuf: srcMax } = computeSourceBounds3x3(srcFloat, srcW, srcH);
  let hi = resampleCatmullRom(srcFloat, srcW, srcH, outW, outH, 3, true);
  hi = applyAlongEdgeAA(hi, outW, outH, computeStructureTensor(hi, outW, outH), aaLo, aaHi);

  const residual = new Float32Array(srcFloat.length), scaleX = srcW / outW, scaleY = srcH / outH;
  const maxInX = srcW - 1, maxInY = srcH - 1;
  for (let iter = 0; iter < 2; iter++) {
    const down = downsampleAreaRgb(hi, outW, outH, srcW, srcH);
    for (let i = 0; i < srcFloat.length; i++) {
      const r = srcFloat[i] - down[i];
      residual[i] = ibpGate > 1e-4 ? r * smoothstep(0, ibpGate, Math.abs(r)) : r;
    }
    const upRes = resampleCatmullRom(residual, srcW, srcH, outW, outH, 3, false);
    for (let y = 0; y < outH; y++) {
      const iy = clampInt(Math.floor((y + 0.5) * scaleY), 0, maxInY) * srcW, dstRow = y * outW;
      for (let x = 0; x < outW; x++) {
        const sIdx = (iy + clampInt(Math.floor((x + 0.5) * scaleX), 0, maxInX)) * 3, dIdx = (dstRow + x) * 3;
        for (let c = 0; c < 3; c++) {
          const v = hi[dIdx + c] + 0.55 * upRes[dIdx + c], lo = srcMin[sIdx + c], hiB = srcMax[sIdx + c];
          hi[dIdx + c] = clamp01(v < lo ? lo : v > hiB ? hiB : v);
        }
      }
    }
  }
  if (sharpenStrength > 0) {
    const stPost = computeStructureTensor(hi, outW, outH);
    hi = applyAlongEdgeAA(
      applyAcrossEdgeSharpen(hi, outW, outH, srcW, srcH, srcMin, srcMax, stPost, sharpenStrength, l1Lo, l1Hi),
      outW, outH, stPost, aaLo, aaHi
    );
  }
  return hi;
}

function packRgbaWithAlpha(
  rgbFloat: Float32Array, srcRgba: Uint8ClampedArray, srcW: number, srcH: number, outW: number, outH: number
): Uint8ClampedArray {
  const srcPixels = srcW * srcH, outPixels = outW * outH, rgba = new Uint8ClampedArray(outPixels * 4);
  let hasTransparency = false;
  for (let p = 0; p < srcPixels; p++) {
    if (srcRgba[(p << 2) + 3] !== 255) { hasTransparency = true; break; }
  }
  let upAlpha: Float32Array | null = null;
  if (hasTransparency) {
    const inv255 = 1 / 255, srcAlpha = new Float32Array(srcPixels);
    for (let p = 0; p < srcPixels; p++) srcAlpha[p] = srcRgba[(p << 2) + 3] * inv255;
    upAlpha = resampleCatmullRom(srcAlpha, srcW, srcH, outW, outH, 1, true);
  }
  for (let p = 0; p < outPixels; p++) {
    const dst = p << 2, hiIdx = p * 3;
    rgba[dst] = (rgbFloat[hiIdx] * 255 + 0.5) | 0;
    rgba[dst + 1] = (rgbFloat[hiIdx + 1] * 255 + 0.5) | 0;
    rgba[dst + 2] = (rgbFloat[hiIdx + 2] * 255 + 0.5) | 0;
    rgba[dst + 3] = upAlpha ? (upAlpha[p] * 255 + 0.5) | 0 : 255;
  }
  return rgba;
}

/** Untiled Structure-Tensor Anisotropic Edge-Directed Super Resolution. */
export function upscaleStructureTensorRgba(
  srcRgba: Uint8ClampedArray, srcW: number, srcH: number, outW: number, outH: number, sharpenStrength = 55
): Uint8ClampedArray {
  if (srcW <= 0 || srcH <= 0 || outW <= 0 || outH <= 0 || srcRgba.length < srcW * srcH * 4) return new Uint8ClampedArray(Math.max(0, outW * outH * 4));
  return packRgbaWithAlpha(runStructureTensorCoreFloat(srcRgba, srcW, srcH, outW, outH, sharpenStrength), srcRgba, srcW, srcH, outW, outH);
}

/** 1D cosine feather across a tile axis with outer apron shielding artificial tile borders. */
function buildAxisFeatherWeights(
  tileStart: number, tileLen: number, coreStart: number, coreLen: number, imgLen: number, scale: number, overlap: number
): Float32Array {
  const outLen = tileLen * scale, weights = new Float32Array(outLen), coreEnd = coreStart + coreLen;
  const hasLeft = coreStart > 0, hasRight = coreEnd < imgLen, half = overlap * 0.5;
  const leftLo = coreStart - Math.min(half, coreStart), leftHi = coreStart + Math.min(half, imgLen - coreStart);
  const rightLo = coreEnd - Math.min(half, coreEnd), rightHi = coreEnd + Math.min(half, imgLen - coreEnd);
  for (let i = 0; i < outLen; i++) {
    const sx = tileStart + (i + 0.5) / scale;
    let w = 1;
    if (hasLeft) w *= cosineFeather1D(sx - leftLo, leftHi - leftLo);
    if (hasRight) w *= cosineFeather1D(rightHi - sx, rightHi - rightLo);
    weights[i] = w;
  }
  return weights;
}

/** Seamless 256×256 (32px overlap) cosine-feathered tiled Structure-Tensor Super Resolution. */
export function upscaleStructureTensorTiledRgba(
  srcRgba: Uint8ClampedArray, srcW: number, srcH: number, scale: 2 | 4,
  sharpenStrength = 55, tileSize = DEFAULT_TILE_SIZE, overlap = DEFAULT_TILE_OVERLAP,
  onProgress?: (completedTiles: number, totalTiles: number) => void
): Uint8ClampedArray {
  const outW = srcW * scale, outH = srcH * scale;
  if (srcW <= 0 || srcH <= 0 || srcRgba.length < srcW * srcH * 4) return new Uint8ClampedArray(Math.max(0, outW * outH * 4));
  const tiles = planTiles(srcW, srcH, tileSize, overlap);
  if (tiles.length <= 1) {
    const res = upscaleStructureTensorRgba(srcRgba, srcW, srcH, outW, outH, sharpenStrength);
    onProgress?.(1, 1);
    return res;
  }

  const globalSigma = estimateLumaNoiseSigma(srcRgba, srcW, srcH, 4, 1 / 255);
  const accum = new Float32Array(outW * outH * 3), weightSum = new Float32Array(outW * outH);
  const effOv = Math.max(0, Math.min(Math.floor(overlap), Math.max(16, Math.floor(tileSize))));
  for (let t = 0; t < tiles.length; t++) {
    const tile = tiles[t], tileSrc = new Uint8ClampedArray(tile.width * tile.height * 4);
    for (let y = 0; y < tile.height; y++) {
      const srcOff = ((tile.y + y) * srcW + tile.x) << 2;
      tileSrc.set(srcRgba.subarray(srcOff, srcOff + (tile.width << 2)), y * (tile.width << 2));
    }
    const tileOutW = tile.width * scale, tileOutH = tile.height * scale;
    const tileHi = runStructureTensorCoreFloat(
      tileSrc, tile.width, tile.height, tileOutW, tileOutH, sharpenStrength, globalSigma
    );
    const wx = buildAxisFeatherWeights(tile.x, tile.width, tile.coreX, tile.coreWidth, srcW, scale, effOv);
    const wy = buildAxisFeatherWeights(tile.y, tile.height, tile.coreY, tile.coreHeight, srcH, scale, effOv);
    const dstX0 = tile.x * scale, dstY0 = tile.y * scale;
    for (let ly = 0; ly < tileOutH; ly++) {
      const wyVal = wy[ly];
      if (wyVal <= 0) continue;
      const gRow = (dstY0 + ly) * outW + dstX0, lRow = ly * tileOutW;
      for (let lx = 0; lx < tileOutW; lx++) {
        const w = wyVal * wx[lx];
        if (w <= 0) continue;
        const gp = gRow + lx, lp = (lRow + lx) * 3, gd = gp * 3;
        accum[gd] += tileHi[lp] * w; accum[gd + 1] += tileHi[lp + 1] * w; accum[gd + 2] += tileHi[lp + 2] * w;
        weightSum[gp] += w;
      }
    }
    onProgress?.(t + 1, tiles.length);
  }
  for (let p = 0; p < outW * outH; p++) {
    const invW = weightSum[p] > 1e-8 ? 1 / weightSum[p] : 1, d = p * 3;
    accum[d] = clamp01(accum[d] * invW); accum[d + 1] = clamp01(accum[d + 1] * invW); accum[d + 2] = clamp01(accum[d + 2] * invW);
  }
  return packRgbaWithAlpha(accum, srcRgba, srcW, srcH, outW, outH);
}

/** Auto-dispatches tiled execution when max(srcW, srcH) > 256 for exact integer 2×/4× scales. */
export function upscaleStructureTensorAutoRgba(
  srcRgba: Uint8ClampedArray, srcW: number, srcH: number, outW: number, outH: number, scale: 2 | 4, sharpenStrength = 55,
  onProgress?: (completedTiles: number, totalTiles: number) => void
): Uint8ClampedArray {
  if (Math.max(srcW, srcH) > DEFAULT_TILE_SIZE && outW === srcW * scale && outH === srcH * scale) {
    return upscaleStructureTensorTiledRgba(
      srcRgba, srcW, srcH, scale, sharpenStrength, DEFAULT_TILE_SIZE, DEFAULT_TILE_OVERLAP, onProgress
    );
  }
  const res = upscaleStructureTensorRgba(srcRgba, srcW, srcH, outW, outH, sharpenStrength);
  onProgress?.(1, 1);
  return res;
}
