/**
 * Fast O(N) Edge-Preserving Guided Image Filter & Segmentation Primitives (v0.47.0)
 *
 * Implements He, Sun & Tang (TPAMI 2013) Color Guided Filter using separable O(N)
 * sliding-window box sums + 3x3 regularized covariance inversion, plus connected-
 * component filtering and CIE Lab conversion helpers shared by Auto Sky v2 & Auto Subject v2.
 */

const SRGB_TO_LIN = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const c = i / 255;
  SRGB_TO_LIN[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}
const LAB_LUT_SCALE = 4095;
const LAB_F_LUT = new Float32Array(LAB_LUT_SCALE + 1);
for (let i = 0; i <= LAB_LUT_SCALE; i++) {
  const t = i / LAB_LUT_SCALE;
  LAB_F_LUT[i] = t > 0.00885645 ? Math.cbrt(t) : 7.787037 * t + 0.13793103;
}

export function clamp01(v: number): number {
  return !(v > 0) ? 0 : v >= 1 ? 1 : v;
}

/** Converts RGBA8 buffer into separated normalized CIE Lab planes (L in 0..100, a/b in -128..128). */
export function rgbaToLabPlanes(
  rgba: Uint8ClampedArray,
  w: number,
  h: number
): { L: Float32Array; a: Float32Array; b: Float32Array } {
  const n = w * h;
  const L = new Float32Array(n);
  const a = new Float32Array(n);
  const b = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const o = i << 2;
    const rl = SRGB_TO_LIN[rgba[o]];
    const gl = SRGB_TO_LIN[rgba[o + 1]];
    const bl = SRGB_TO_LIN[rgba[o + 2]];
    const x = 0.433953 * rl + 0.376219 * gl + 0.189828 * bl;
    const y = 0.212673 * rl + 0.715152 * gl + 0.072175 * bl;
    const z = 0.017756 * rl + 0.109468 * gl + 0.872775 * bl;
    const fx = LAB_F_LUT[x <= 0 ? 0 : x >= 1 ? LAB_LUT_SCALE : (x * LAB_LUT_SCALE) | 0];
    const fy = LAB_F_LUT[y <= 0 ? 0 : y >= 1 ? LAB_LUT_SCALE : (y * LAB_LUT_SCALE) | 0];
    const fz = LAB_F_LUT[z <= 0 ? 0 : z >= 1 ? LAB_LUT_SCALE : (z * LAB_LUT_SCALE) | 0];
    L[i] = 116 * fy - 16;
    a[i] = 500 * (fx - fy);
    b[i] = 200 * (fy - fz);
  }
  return { L, a, b };
}

/** O(N) separable sliding-window mean filter with clamped border padding. */
export function boxFilterMean(
  src: Float32Array,
  w: number,
  h: number,
  radius: number,
  dst?: Float32Array,
  tmp?: Float32Array
): Float32Array {
  const n = w * h;
  const out = dst ?? new Float32Array(n);
  const buf = tmp ?? new Float32Array(n);
  const r = Math.max(1, Math.min(radius | 0, Math.max(w, h) - 1));
  const invDia = 1 / (2 * r + 1);

  // Horizontal pass
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let sum = src[row] * (r + 1);
    for (let dx = 1; dx <= r; dx++) {
      sum += src[row + (dx < w ? dx : w - 1)];
    }
    buf[row] = sum * invDia;
    for (let x = 1; x < w; x++) {
      const addX = x + r < w ? x + r : w - 1;
      const remX = x - r - 1 >= 0 ? x - r - 1 : 0;
      sum += src[row + addX] - src[row + remX];
      buf[row + x] = sum * invDia;
    }
  }

  // Vertical pass
  for (let x = 0; x < w; x++) {
    let sum = buf[x] * (r + 1);
    for (let dy = 1; dy <= r; dy++) {
      sum += buf[(dy < h ? dy : h - 1) * w + x];
    }
    out[x] = sum * invDia;
    for (let y = 1; y < h; y++) {
      const addY = y + r < h ? y + r : h - 1;
      const remY = y - r - 1 >= 0 ? y - r - 1 : 0;
      sum += buf[addY * w + x] - buf[remY * w + x];
      out[y * w + x] = sum * invDia;
    }
  }
  return out;
}

function guidedFilterRgbPlanes(
  Ir: Float32Array,
  Ig: Float32Array,
  Ib: Float32Array,
  p: Float32Array,
  w: number,
  h: number,
  radius: number,
  eps: number,
  tmp: Float32Array,
  prod: Float32Array
): Float32Array {
  const n = w * h;
  const meanR = boxFilterMean(Ir, w, h, radius, undefined, tmp);
  const meanG = boxFilterMean(Ig, w, h, radius, undefined, tmp);
  const meanB = boxFilterMean(Ib, w, h, radius, undefined, tmp);
  const meanP = boxFilterMean(p, w, h, radius, undefined, tmp);

  const mulMean = (u: Float32Array, v: Float32Array): Float32Array => {
    for (let i = 0; i < n; i++) prod[i] = u[i] * v[i];
    return boxFilterMean(prod, w, h, radius, undefined, tmp);
  };

  const corrRR = mulMean(Ir, Ir);
  const corrRG = mulMean(Ir, Ig);
  const corrRB = mulMean(Ir, Ib);
  const corrGG = mulMean(Ig, Ig);
  const corrGB = mulMean(Ig, Ib);
  const corrBB = mulMean(Ib, Ib);

  const corrRP = mulMean(Ir, p);
  const corrGP = mulMean(Ig, p);
  const corrBP = mulMean(Ib, p);

  const aR = new Float32Array(n);
  const aG = new Float32Array(n);
  const aB = new Float32Array(n);
  const bCoef = new Float32Array(n);

  // Invert regularized 3x3 covariance matrix per pixel: (Sigma + eps * I)^-1 * cov(I, p)
  for (let i = 0; i < n; i++) {
    const mr = meanR[i];
    const mg = meanG[i];
    const mb = meanB[i];
    const mp = meanP[i];

    const sRR = corrRR[i] - mr * mr + eps;
    const sRG = corrRG[i] - mr * mg;
    const sRB = corrRB[i] - mr * mb;
    const sGG = corrGG[i] - mg * mg + eps;
    const sGB = corrGB[i] - mg * mb;
    const sBB = corrBB[i] - mb * mb + eps;

    const cR = corrRP[i] - mr * mp;
    const cG = corrGP[i] - mg * mp;
    const cB = corrBP[i] - mb * mp;

    // Cofactors of symmetric 3x3 matrix
    const inv00 = sGG * sBB - sGB * sGB;
    const inv01 = sRB * sGB - sRG * sBB;
    const inv02 = sRG * sGB - sRB * sGG;
    const inv11 = sRR * sBB - sRB * sRB;
    const inv12 = sRG * sRB - sRR * sGB;
    const inv22 = sRR * sGG - sRG * sRG;

    const det = sRR * inv00 + sRG * inv01 + sRB * inv02;
    const invDet = Math.abs(det) > 1e-12 ? 1 / det : 0;

    const ar = (inv00 * cR + inv01 * cG + inv02 * cB) * invDet;
    const ag = (inv01 * cR + inv11 * cG + inv12 * cB) * invDet;
    const ab = (inv02 * cR + inv12 * cG + inv22 * cB) * invDet;

    aR[i] = ar;
    aG[i] = ag;
    aB[i] = ab;
    bCoef[i] = mp - (ar * mr + ag * mg + ab * mb);
  }

  const meanAR = boxFilterMean(aR, w, h, radius, undefined, tmp);
  const meanAG = boxFilterMean(aG, w, h, radius, undefined, tmp);
  const meanAB = boxFilterMean(aB, w, h, radius, undefined, tmp);
  const meanBCoef = boxFilterMean(bCoef, w, h, radius, undefined, tmp);

  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    out[i] = clamp01(meanAR[i] * Ir[i] + meanAG[i] * Ig[i] + meanAB[i] * Ib[i] + meanBCoef[i]);
  }
  return out;
}

/**
 * Full Color Guided Filter (He et al., TPAMI 2013):
 * aligns a coarse soft alpha probability map `p` tightly to the RGB edges of `rgba`
 * in O(N) time, preventing haloing across trees, hair, and roofs.
 */
export function guidedFilterRgb(
  rgba: Uint8ClampedArray,
  p: Float32Array,
  w: number,
  h: number,
  radius = 4,
  eps = 0.0025
): Float32Array {
  const n = w * h;
  const Ir = new Float32Array(n);
  const Ig = new Float32Array(n);
  const Ib = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const o = i << 2;
    Ir[i] = rgba[o] / 255;
    Ig[i] = rgba[o + 1] / 255;
    Ib[i] = rgba[o + 2] / 255;
  }
  const tmp = new Float32Array(n);
  const prod = new Float32Array(n);
  return guidedFilterRgbPlanes(Ir, Ig, Ib, p, w, h, radius, eps, tmp, prod);
}

/**
 * Multi-Pass Edge-Aware Color Guided Filter (v0.84.0):
 *   Pass 1 (broad structure): `r = 6, eps = 1e-4` -> snaps matte to rooflines, horizons & silhouettes
 *   Pass 2 (crisp detail):    `r = 2, eps = 5e-5` -> resolves fine hair, foliage & branch cutouts cleanly
 */
export function guidedFilterRgbMultiPass(
  rgba: Uint8ClampedArray,
  p: Float32Array,
  w: number,
  h: number,
  coarseRadius = 6,
  coarseEps = 1e-4,
  fineRadius = 2,
  fineEps = 5e-5
): Float32Array {
  const n = w * h;
  const Ir = new Float32Array(n);
  const Ig = new Float32Array(n);
  const Ib = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const o = i << 2;
    Ir[i] = rgba[o] / 255;
    Ig[i] = rgba[o + 1] / 255;
    Ib[i] = rgba[o + 2] / 255;
  }
  const tmp = new Float32Array(n);
  const prod = new Float32Array(n);
  const pass1 = guidedFilterRgbPlanes(Ir, Ig, Ib, p, w, h, coarseRadius, coarseEps, tmp, prod);
  return guidedFilterRgbPlanes(Ir, Ig, Ib, pass1, w, h, fineRadius, fineEps, tmp, prod);
}

/**
 * Retains primary connected foreground component(s) above `threshold` while suppressing
 * tiny disconnected noise specks (`< minRelativeArea * largestArea`).
 */
export function filterSignificantComponents(
  prob: Float32Array,
  w: number,
  h: number,
  threshold = 0.42,
  minRelativeArea = 0.14
): Float32Array {
  const n = w * h;
  const labels = new Int32Array(n);
  const queue = new Int32Array(n);
  const areas: number[] = [0];
  let nextLabel = 0;
  let maxArea = 0;

  for (let i = 0; i < n; i++) {
    if (labels[i] !== 0 || prob[i] < threshold) continue;
    nextLabel++;
    let head = 0;
    let tail = 0;
    queue[tail++] = i;
    labels[i] = nextLabel;
    while (head < tail) {
      const cur = queue[head++];
      const x = cur % w;
      const y = (cur - x) / w;
      if (x > 0 && labels[cur - 1] === 0 && prob[cur - 1] >= threshold) {
        labels[cur - 1] = nextLabel;
        queue[tail++] = cur - 1;
      }
      if (x + 1 < w && labels[cur + 1] === 0 && prob[cur + 1] >= threshold) {
        labels[cur + 1] = nextLabel;
        queue[tail++] = cur + 1;
      }
      if (y > 0 && labels[cur - w] === 0 && prob[cur - w] >= threshold) {
        labels[cur - w] = nextLabel;
        queue[tail++] = cur - w;
      }
      if (y + 1 < h && labels[cur + w] === 0 && prob[cur + w] >= threshold) {
        labels[cur + w] = nextLabel;
        queue[tail++] = cur + w;
      }
    }
    areas.push(tail);
    if (tail > maxArea) maxArea = tail;
  }

  if (maxArea === 0) return prob;
  const minKeep = Math.max(8, Math.floor(maxArea * minRelativeArea));
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const lbl = labels[i];
    if (lbl > 0 && areas[lbl] >= minKeep) {
      out[i] = prob[i];
    } else if (lbl === 0 && prob[i] > 0.05) {
      // Keep soft halo only if adjacent to a kept component (dilated check)
      const x = i % w;
      const y = (i - x) / w;
      const nearKept =
        (x > 0 && labels[i - 1] > 0 && areas[labels[i - 1]] >= minKeep) ||
        (x + 1 < w && labels[i + 1] > 0 && areas[labels[i + 1]] >= minKeep) ||
        (y > 0 && labels[i - w] > 0 && areas[labels[i - w]] >= minKeep) ||
        (y + 1 < h && labels[i + w] > 0 && areas[labels[i + w]] >= minKeep);
      out[i] = nearKept ? prob[i] * 0.7 : 0;
    }
  }
  return out;
}

/** Quantizes a `[0, 1]` Float32Array alpha matte into `Uint8Array` (0..255). */
export function quantizeAlphaToU8(alpha: Float32Array): Uint8Array {
  const out = new Uint8Array(alpha.length);
  for (let i = 0; i < alpha.length; i++) {
    const v = alpha[i];
    out[i] = v <= 0 ? 0 : v >= 1 ? 255 : (v * 255 + 0.5) | 0;
  }
  return out;
}
