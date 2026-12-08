import type { PhotoRecord } from "../types/darkknight";
import { isRawFormat } from "../types/darkknight";
import type {
  CatalogScanReport,
  DuplicateGroup,
  DuplicatePhotoAssessment,
  PhotoQualityTag,
  QualityTagSeverity,
} from "../types/ipc";

export type CullDecision = "keep" | "throw" | "undecided";
export type QualityThresholdMode = "absolute" | "relative";
export type CullAutoStagePreset = "best1" | "acceptable" | "defects" | "manual";

export const DEFAULT_ABSOLUTE_THRESHOLD = 80;
export const DEFAULT_RELATIVE_DELTA = 8;

export function parseShutterSeconds(raw?: string | null): number | null {
  if (!raw) return null;
  const s = raw.trim().replace(/s$/i, "").trim();
  if (!s) return null;
  if (s.includes("/")) {
    const [nStr, dStr] = s.split("/", 2);
    const n = Number(nStr.trim());
    const d = Number(dStr.trim());
    if (Number.isFinite(n) && Number.isFinite(d) && n > 0 && d > 0) return n / d;
    return null;
  }
  const v = Number(s);
  return Number.isFinite(v) && v > 0 ? v : null;
}

function isoCleanliness(iso: number): number {
  if (iso <= 400) return 100;
  if (iso <= 800) return 94;
  if (iso <= 1600) return 86;
  if (iso <= 3200) return 76;
  if (iso <= 6400) return 58;
  if (iso <= 12800) return 36;
  return 18;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function isPhotoRaw(photo: PhotoRecord): boolean {
  if (isRawFormat(photo.format)) return true;
  const ext = photo.fileName.split(".").pop() ?? "";
  return isRawFormat(ext);
}

const INV_255 = 1 / 255;
const MAD_TO_SIGMA = 0.24710037; // 1 / (6 * 0.67448975) for 3x3 Immerkaer filter
const DIR2_MAD_TO_SIGMA = 1 / (Math.SQRT2 * Math.sqrt(3) * 0.67448975); // 1 / (sqrt(6) * 0.6745) ≈ 0.6052 for 1D 2nd-diff
const CHROMA_WT = 0.2;
const HIGH_ISO_TAG_THRESHOLD = 6400;
const RAW_GROUP_SHARPNESS_COMPENSATION = 16;

function sobelG2(b: Float32Array, w: number, r: number, x: number): number {
  const u = (r - 1) * w;
  const m = r * w;
  const d = (r + 1) * w;
  const gx =
    (b[u + x + 1] -
      b[u + x - 1] +
      2 * (b[m + x + 1] - b[m + x - 1]) +
      b[d + x + 1] -
      b[d + x - 1]) *
    0.25;
  const gy =
    (b[d + x - 1] +
      2 * b[d + x] +
      b[d + x + 1] -
      b[u + x - 1] -
      2 * b[u + x] -
      b[u + x + 1]) *
    0.25;
  return gx * gx + gy * gy;
}

function lapAt(b: Float32Array, w: number, r: number, x: number): number {
  const u = (r - 1) * w;
  const m = r * w;
  const d = (r + 1) * w;
  return b[u + x] + b[d + x] + b[m + x - 1] + b[m + x + 1] - 4 * b[m + x];
}

const NOISE_HIST_BINS = 1024;
const NOISE_HIST_LAST = NOISE_HIST_BINS - 1;
const IMM_HIST_SCALE = 512;
const IMM_HIST_INV = 1 / IMM_HIST_SCALE;
const IMM_HIST_MAX = NOISE_HIST_LAST * IMM_HIST_INV;
const DIR_HIST_SCALE = 1024;
const DIR_HIST_INV = 1 / DIR_HIST_SCALE;
const DIR_HIST_MAX = NOISE_HIST_LAST * DIR_HIST_INV;

// Reusable L1-cache-resident scratch histograms (6 × 4 KB = 24 KB total; zero per-call allocations).
const scratchHistY = new Uint32Array(NOISE_HIST_BINS);
const scratchHistC = new Uint32Array(NOISE_HIST_BINS);
const scratchHistH = new Uint32Array(NOISE_HIST_BINS);
const scratchHistV = new Uint32Array(NOISE_HIST_BINS);
const scratchHistD1 = new Uint32Array(NOISE_HIST_BINS);
const scratchHistD2 = new Uint32Array(NOISE_HIST_BINS);

function histMedianQuantized(
  hist: Uint32Array,
  maxBin: number,
  target: number,
  invScale: number
): number {
  let acc = 0;
  for (let b = 0; b <= maxBin; b++) {
    acc += hist[b];
    if (acc >= target) return b * invScale;
  }
  return maxBin * invScale;
}

function gaussian5Separable(src: Float32Array, w: number, h: number): Float32Array {
  const n = w * h;
  const tmp = new Float32Array(n);
  const dst = new Float32Array(n);
  const wm1 = w - 1;
  const hm1 = h - 1;

  for (let y = 0; y < h; y++) {
    const r = y * w;
    for (let x = 0; x < w; x++) {
      const xm2 = x >= 2 ? x - 2 : 0;
      const xm1 = x >= 1 ? x - 1 : 0;
      const xp1 = x + 1 <= wm1 ? x + 1 : wm1;
      const xp2 = x + 2 <= wm1 ? x + 2 : wm1;
      tmp[r + x] =
        (src[r + xm2] +
          4 * src[r + xm1] +
          6 * src[r + x] +
          4 * src[r + xp1] +
          src[r + xp2]) *
        0.0625;
    }
  }

  for (let y = 0; y < h; y++) {
    const ym2 = (y >= 2 ? y - 2 : 0) * w;
    const ym1 = (y >= 1 ? y - 1 : 0) * w;
    const y0 = y * w;
    const yp1 = (y + 1 <= hm1 ? y + 1 : hm1) * w;
    const yp2 = (y + 2 <= hm1 ? y + 2 : hm1) * w;
    for (let x = 0; x < w; x++) {
      dst[y0 + x] =
        (tmp[ym2 + x] +
          4 * tmp[ym1 + x] +
          6 * tmp[y0 + x] +
          4 * tmp[yp1 + x] +
          tmp[yp2 + x]) *
        0.0625;
    }
  }
  return dst;
}

function scoreReblurAndLap(
  rmsOrig: number,
  rmsBlur: number,
  lapVar: number,
  tileVar: number
): number {
  const r = Math.max(0, rmsOrig - rmsBlur) / (rmsOrig + 1e-6);
  const ac = Math.sqrt(Math.max(0, lapVar)) / (rmsOrig + 1e-6);
  const acGate = clamp((ac - 0.32) / 0.62, 0, 1);
  const varGate = tileVar / (tileVar + 0.0022);
  const sReblur = 100 * (1 - Math.exp(-(r * acGate * varGate) / 0.135));
  const sLap = 100 * (1 - Math.exp(-(lapVar / (tileVar + 0.0025)) / 0.55));
  return clamp(0.7 * sReblur + 0.3 * sLap, 0, 100);
}

function histPercentile(hist: Uint32Array, total: number, frac: number): number {
  const target = Math.max(1, Math.ceil(total * frac));
  let acc = 0;
  for (let i = 0; i < 256; i++) {
    acc += hist[i];
    if (acc >= target) return i * INV_255;
  }
  return 1;
}

function estimateUnclippedNoise(
  yBuf: Float32Array,
  cbBuf: Float32Array,
  crBuf: Float32Array,
  ybBuf: Float32Array,
  w: number,
  h: number,
  gridX: number,
  gridY: number
): { estNy: number; estNc: number; flatPixels: number } {
  const ym: number[] = [];
  const cm: number[] = [];
  let flatPixels = 0;

  // Iterate per tile so all 6 quantized histograms fit in 24 KB of L1 cache with zero per-pixel allocations
  // and exact integer tile bounds matching Math.min(grid - 1, Math.floor((coord * grid) / dim)).
  for (let ty = 0; ty < gridY; ty++) {
    const rStart = Math.max(1, ((ty * h + gridY - 1) / gridY) | 0);
    const rEnd = Math.min(h - 1, (((ty + 1) * h + gridY - 1) / gridY) | 0);
    if (rStart >= rEnd) continue;

    for (let tx = 0; tx < gridX; tx++) {
      const xStart = Math.max(1, ((tx * w + gridX - 1) / gridX) | 0);
      const xEnd = Math.min(w - 1, (((tx + 1) * w + gridX - 1) / gridX) | 0);
      if (xStart >= xEnd) continue;

      let tileFlat = 0;
      let maxY = 0;
      let maxC = 0;
      let maxH = 0;
      let maxV = 0;
      let maxD1 = 0;
      let maxD2 = 0;

      for (let r = rStart; r < rEnd; r++) {
        const u = (r - 1) * w;
        const m = r * w;
        const d = (r + 1) * w;
        for (let x = xStart; x < xEnd; x++) {
          const vc = yBuf[m + x];
          const vu = yBuf[u + x];
          const vd = yBuf[d + x];
          const vl = yBuf[m + x - 1];
          const vr = yBuf[m + x + 1];
          if (
            vc <= 0.02 || vc >= 0.98 ||
            vu <= 0.02 || vu >= 0.98 ||
            vd <= 0.02 || vd >= 0.98 ||
            vl <= 0.02 || vl >= 0.98 ||
            vr <= 0.02 || vr >= 0.98
          ) {
            continue;
          }
          const gOrig = Math.abs(vr - vl) + Math.abs(vd - vu);
          if (gOrig >= 0.24) continue;
          const gBlur =
            Math.abs(ybBuf[m + x + 1] - ybBuf[m + x - 1]) +
            Math.abs(ybBuf[d + x] - ybBuf[u + x]);
          if (gBlur >= 0.08) continue;

          const vul = yBuf[u + x - 1];
          const vur = yBuf[u + x + 1];
          const vdl = yBuf[d + x - 1];
          const vdr = yBuf[d + x + 1];

          const immY = Math.abs(
            4 * vc - 2 * (vu + vd + vl + vr) + (vul + vur + vdl + vdr)
          );
          const immCb = Math.abs(
            4 * cbBuf[m + x] -
              2 * (cbBuf[u + x] + cbBuf[d + x] + cbBuf[m + x - 1] + cbBuf[m + x + 1]) +
              (cbBuf[u + x - 1] + cbBuf[u + x + 1] + cbBuf[d + x - 1] + cbBuf[d + x + 1])
          );
          const immCr = Math.abs(
            4 * crBuf[m + x] -
              2 * (crBuf[u + x] + crBuf[d + x] + crBuf[m + x - 1] + crBuf[m + x + 1]) +
              (crBuf[u + x - 1] + crBuf[u + x + 1] + crBuf[d + x - 1] + crBuf[d + x + 1])
          );
          const immC = 0.5 * (immCb + immCr);

          // Directional 1D 2nd-differences prevent 1D edges/motion-blur streaks from leaking into isotropic noise floor
          const twoVc = 2 * vc;
          const dH = Math.abs(twoVc - vl - vr);
          const dV = Math.abs(twoVc - vu - vd);
          const d1 = Math.abs(twoVc - vul - vdr);
          const d2 = Math.abs(twoVc - vur - vdl);

          const bY = immY >= IMM_HIST_MAX ? NOISE_HIST_LAST : (immY * IMM_HIST_SCALE + 0.5) | 0;
          const bC = immC >= IMM_HIST_MAX ? NOISE_HIST_LAST : (immC * IMM_HIST_SCALE + 0.5) | 0;
          const bH = dH >= DIR_HIST_MAX ? NOISE_HIST_LAST : (dH * DIR_HIST_SCALE + 0.5) | 0;
          const bV = dV >= DIR_HIST_MAX ? NOISE_HIST_LAST : (dV * DIR_HIST_SCALE + 0.5) | 0;
          const bD1 = d1 >= DIR_HIST_MAX ? NOISE_HIST_LAST : (d1 * DIR_HIST_SCALE + 0.5) | 0;
          const bD2 = d2 >= DIR_HIST_MAX ? NOISE_HIST_LAST : (d2 * DIR_HIST_SCALE + 0.5) | 0;

          scratchHistY[bY]++;
          scratchHistC[bC]++;
          scratchHistH[bH]++;
          scratchHistV[bV]++;
          scratchHistD1[bD1]++;
          scratchHistD2[bD2]++;

          if (bY > maxY) maxY = bY;
          if (bC > maxC) maxC = bC;
          if (bH > maxH) maxH = bH;
          if (bV > maxV) maxV = bV;
          if (bD1 > maxD1) maxD1 = bD1;
          if (bD2 > maxD2) maxD2 = bD2;
          tileFlat++;
        }
      }

      if (tileFlat > 0) {
        if (tileFlat >= 12) {
          const target = (tileFlat >> 1) + 1;
          const immSig =
            histMedianQuantized(scratchHistY, maxY, target, IMM_HIST_INV) * MAD_TO_SIGMA;
          const dirMinSig =
            Math.min(
              histMedianQuantized(scratchHistH, maxH, target, DIR_HIST_INV),
              histMedianQuantized(scratchHistV, maxV, target, DIR_HIST_INV),
              histMedianQuantized(scratchHistD1, maxD1, target, DIR_HIST_INV),
              histMedianQuantized(scratchHistD2, maxD2, target, DIR_HIST_INV)
            ) * DIR2_MAD_TO_SIGMA;
          ym.push(Math.min(immSig, dirMinSig));
          cm.push(
            histMedianQuantized(scratchHistC, maxC, target, IMM_HIST_INV) * MAD_TO_SIGMA
          );
        }
        scratchHistY.fill(0, 0, maxY + 1);
        scratchHistC.fill(0, 0, maxC + 1);
        scratchHistH.fill(0, 0, maxH + 1);
        scratchHistV.fill(0, 0, maxV + 1);
        scratchHistD1.fill(0, 0, maxD1 + 1);
        scratchHistD2.fill(0, 0, maxD2 + 1);
        flatPixels += tileFlat;
      }
    }
  }

  if (ym.length === 0) {
    return { estNy: 0, estNc: 0, flatPixels };
  }
  ym.sort((a, b) => a - b);
  cm.sort((a, b) => a - b);
  const p15 = Math.floor(((ym.length - 1) * 15) / 100);
  return { estNy: ym[p15], estNc: cm[p15], flatPixels };
}

/**
 * 4-axis 1D directional re-blur asymmetry (`0°`, `45°`, `90°`, `135°`) evaluated on subject tiles.
 * Genuine motion blur softens edges along the motion axis while keeping perpendicular edges crisp;
 * crisp horizons/architecture lack smeared edge energy parallel to the horizon (`eLo < ePar`).
 */
function compute4AxisMotionBlur(
  yBuf: Float32Array,
  w: number,
  h: number,
  estNoise: number,
  hist: Uint32Array,
  subjectMask: Uint8Array | null,
  gridX: number,
  gridY: number
): number {
  if (w < 7 || h < 7) return 0;
  const nPx = w * h;
  const lumaRange = Math.max(0, histPercentile(hist, nPx, 0.95) - histPercentile(hist, nPx, 0.05));
  const contrastScale = clamp(lumaRange, 0.18, 1.0);

  const dirs: ReadonlyArray<readonly [number, number]> = [
    [1, 0],  // 0° horizontal
    [1, 1],  // 45° diagonal
    [0, 1],  // 90° vertical
    [-1, 1], // 135° diagonal
  ];
  const sAx = [0, 0, 0, 0];
  const eAx = [0, 0, 0, 0];
  const n2 = estNoise * estNoise;

  for (let di = 0; di < 4; di++) {
    const dx = dirs[di][0];
    const dy = dirs[di][1];
    let d2Orig = 0;
    let d2Blur = 0;
    let cnt = 0;
    for (let row = 3; row < h - 3; row++) {
      const ty = subjectMask ? Math.min(gridY - 1, Math.floor((row * gridY) / h)) : 0;
      const rowBase = row * w;
      for (let col = 3; col < w - 3; col++) {
        if (subjectMask) {
          const tx = Math.min(gridX - 1, Math.floor((col * gridX) / w));
          if (subjectMask[ty * gridX + tx] === 0) continue;
        }
        const i0 = rowBase + col;
        const step = dy * w + dx;
        const vM2 = yBuf[i0 - 2 * step];
        const vM1 = yBuf[i0 - step];
        const v0 = yBuf[i0];
        const vP1 = yBuf[i0 + step];
        const vP2 = yBuf[i0 + 2 * step];
        const vP3 = yBuf[i0 + 3 * step];

        const d0 = vP1 - v0;
        const b0 = (vM2 + 4 * vM1 + 6 * v0 + 4 * vP1 + vP2) * 0.0625;
        const b1 = (vM1 + 4 * v0 + 6 * vP1 + 4 * vP2 + vP3) * 0.0625;
        const db = b1 - b0;
        d2Orig += d0 * d0;
        d2Blur += db * db;
        cnt++;
      }
    }
    if (cnt === 0) continue;
    const inv = 1 / cnt;
    const origD = Math.sqrt(Math.max(0, d2Orig * inv - 2.4 * n2));
    const blurD = Math.sqrt(Math.max(0, d2Blur * inv - 0.132 * n2));
    sAx[di] = Math.max(0, origD - blurD) / (origD + 1e-6);
    eAx[di] = blurD;
  }

  const ePar = Math.max(0.0025 * contrastScale, estNoise * 1.2);
  const ePerp = Math.max(0.008 * contrastScale, estNoise * 2.0);
  const pairs: ReadonlyArray<readonly [number, number]> = [
    [0, 2],
    [1, 3],
  ];
  let best = 0;
  for (let pi = 0; pi < pairs.length; pi++) {
    const [a, b] = pairs[pi];
    const aHigher = sAx[a] >= sAx[b];
    const sHi = aHigher ? sAx[a] : sAx[b];
    const eHi = aHigher ? eAx[a] : eAx[b];
    const sLo = aHigher ? sAx[b] : sAx[a];
    const eLo = aHigher ? eAx[b] : eAx[a];

    // Diagonal axes (45°/135°) step by sqrt(2) px so their 5-tap re-blur ratio sits ~0.08 higher.
    // Tightening the cardinal ceiling (0.34) prevents crisp horizontal wave ripples / coastal
    // horizons (where the weaker horizontal axis still retains sLo ~ 0.30-0.40 sharpness) from
    // masquerading as motion blur, while genuine smeared axes (sLo <= 0.24 cardinal / <= 0.30 diag)
    // still score 75-95.
    const sLoCeiling = pi === 1 ? 0.42 : 0.34;
    // Require genuine smeared edge energy along the weak axis (not a smooth sky/sea gradient parallel to waves)
    if (eHi >= ePerp && eLo >= Math.max(ePar, eHi * 0.2) && sHi >= 0.22) {
      const asym = Math.max(0, sHi - sLo);
      const gate = clamp((sLoCeiling - sLo) / 0.14, 0, 1);
      const ratio = asym / Math.max(1e-6, sHi);
      const sc = 100 * Math.min(1, asym / 0.18) * (0.6 + 0.4 * ratio) * gate;
      if (sc > best) best = clamp(sc, 0, 100);
    }
  }
  return best;
}

interface DecodedPixelMetrics {
  sharpness: number;
  bokehFraction: number;
  motionScore: number;
  blownPct: number;
  crushedPct: number;
  centerCrushedPct: number;
  meanLuma: number;
  noiseEst: number;
  chromaNoiseEst: number;
  noiseConfidence: number;
}

function analyzeDecodedPixels(
  rgba: Uint8ClampedArray,
  w: number,
  h: number
): DecodedPixelMetrics {
  const n = w * h;
  const yBuf = new Float32Array(n);
  const cbBuf = new Float32Array(n);
  const crBuf = new Float32Array(n);
  const hist = new Uint32Array(256);

  let blown = 0;
  let crushed = 0;
  let centerCrushed = 0;
  let centerCount = 0;
  let lumaSum = 0;

  const cx0 = Math.floor(w * 0.25);
  const cx1 = Math.ceil(w * 0.75);
  const cy0 = Math.floor(h * 0.25);
  const cy1 = Math.ceil(h * 0.75);

  for (let py = 0; py < h; py++) {
    const inCy = py >= cy0 && py < cy1;
    const row = py * w;
    for (let px = 0; px < w; px++) {
      const i = row + px;
      const o = i * 4;
      const r = rgba[o];
      const g = rgba[o + 1];
      const b = rgba[o + 2];
      const y255 = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      const yv = y255 * INV_255;
      yBuf[i] = yv;
      cbBuf[i] = (b * INV_255 - yv) * 0.5389;
      crBuf[i] = (r * INV_255 - yv) * 0.635;
      hist[Math.min(255, Math.max(0, Math.round(y255)))]++;
      lumaSum += y255;

      if (y255 >= 250 || (r >= 252 && g >= 252 && b >= 252)) blown++;
      const isCrushed = y255 <= 6;
      if (isCrushed) crushed++;
      if (inCy && px >= cx0 && px < cx1) {
        centerCount++;
        if (isCrushed) centerCrushed++;
      }
    }
  }

  const blownPct = (blown / n) * 100;
  const crushedPct = (crushed / n) * 100;
  const centerCrushedPct = centerCount > 0 ? (centerCrushed / centerCount) * 100 : crushedPct;
  const meanLuma = lumaSum / n;

  const gridX = Math.min(8, Math.max(2, Math.floor(w / 4)));
  const gridY = Math.min(8, Math.max(2, Math.floor(h / 4)));
  const tileCount = gridX * gridY;

  const yb = gaussian5Separable(yBuf, w, h);
  const cbb = gaussian5Separable(cbBuf, w, h);
  const crb = gaussian5Separable(crBuf, w, h);

  const { estNy, estNc, flatPixels } = estimateUnclippedNoise(
    yBuf,
    cbBuf,
    crBuf,
    yb,
    w,
    h,
    gridX,
    gridY
  );
  const ny2 = estNy * estNy;
  const nc2 = estNc * estNc;

  const cnt = new Uint32Array(tileCount);
  const g2Yo = new Float64Array(tileCount);
  const g2Yb = new Float64Array(tileCount);
  const g2Co = new Float64Array(tileCount);
  const g2Cb = new Float64Array(tileCount);
  const l1 = new Float64Array(tileCount);
  const l2 = new Float64Array(tileCount);
  const lc2 = new Float64Array(tileCount);
  const y1 = new Float64Array(tileCount);
  const y2 = new Float64Array(tileCount);
  const cb1 = new Float64Array(tileCount);
  const cb2 = new Float64Array(tileCount);
  const cr1 = new Float64Array(tileCount);
  const cr2 = new Float64Array(tileCount);

  for (let r = 1; r < h - 1; r++) {
    const ty = Math.min(gridY - 1, Math.floor((r * gridY) / h));
    const row = r * w;
    for (let x = 1; x < w - 1; x++) {
      const tx = Math.min(gridX - 1, Math.floor((x * gridX) / w));
      const ti = ty * gridX + tx;
      const i = row + x;
      const ly = lapAt(yBuf, w, r, x);
      const lcb = lapAt(cbBuf, w, r, x);
      const lcr = lapAt(crBuf, w, r, x);

      cnt[ti]++;
      g2Yo[ti] += sobelG2(yBuf, w, r, x);
      g2Yb[ti] += sobelG2(yb, w, r, x);
      g2Co[ti] += sobelG2(cbBuf, w, r, x) + sobelG2(crBuf, w, r, x);
      g2Cb[ti] += sobelG2(cbb, w, r, x) + sobelG2(crb, w, r, x);
      l1[ti] += ly;
      l2[ti] += ly * ly;
      lc2[ti] += lcb * lcb + lcr * lcr;
      const yv = yBuf[i];
      const cbv = cbBuf[i];
      const crv = crBuf[i];
      y1[ti] += yv;
      y2[ti] += yv * yv;
      cb1[ti] += cbv;
      cb2[ti] += cbv * cbv;
      cr1[ti] += crv;
      cr2[ti] += crv * crv;
    }
  }

  const evalThresh = Math.max(0.008, estNy * 2.4);
  const bokehThresh = Math.max(0.001, estNy * 1.5);
  const evalTiles: Array<{ sc: number; rmsB: number; ti: number }> = [];
  let smoothNonSky = 0;

  for (let ti = 0; ti < tileCount; ti++) {
    const c = cnt[ti];
    if (c === 0) continue;
    const inv = 1 / c;
    const rmsO = Math.sqrt(
      Math.max(0, g2Yo[ti] * inv - 1.875 * ny2) +
        CHROMA_WT * Math.max(0, g2Co[ti] * inv - 3.75 * nc2)
    );
    const rmsB = Math.sqrt(
      Math.max(0, g2Yb[ti] * inv - 0.185 * ny2) +
        CHROMA_WT * Math.max(0, g2Cb[ti] * inv - 0.37 * nc2)
    );
    const my = y1[ti] * inv;
    const mcb = cb1[ti] * inv;
    const mcr = cr1[ti] * inv;

    if (rmsB >= evalThresh) {
      const meanLap = l1[ti] * inv;
      const lapVar =
        Math.max(0, l2[ti] * inv - meanLap * meanLap - 25.0 * ny2) +
        CHROMA_WT * Math.max(0, lc2[ti] * inv - 50.0 * nc2);
      const yVar = Math.max(0, y2[ti] * inv - my * my - ny2);
      const cVar = Math.max(
        0,
        cb2[ti] * inv - mcb * mcb + (cr2[ti] * inv - mcr * mcr) - 2.0 * nc2
      );
      const sc = scoreReblurAndLap(rmsO, rmsB, lapVar, yVar + CHROMA_WT * cVar);
      evalTiles.push({ sc, rmsB, ti });
    } else if (rmsB >= bokehThresh && !(my > 0.3 && mcb > 0.035 && mcr < 0.01)) {
      smoothNonSky++;
    }
  }

  let sharpness = 5;
  let bokehFraction = 0;
  let subjectMask: Uint8Array | null = null;

  if (evalTiles.length > 0) {
    evalTiles.sort((a, b) => b.sc - a.sc);
    const nEval = evalTiles.length;
    const peakS = evalTiles[0].sc;
    let sumAll = 0;
    for (let i = 0; i < nEval; i++) sumAll += evalTiles[i].sc;
    const globalSharpness = clamp(sumAll / nEval, 0, 100);

    const topK = clamp(Math.ceil(nEval * 0.25), 1, Math.min(8, nEval));
    let sumTop = 0;
    for (let i = 0; i < topK; i++) sumTop += evalTiles[i].sc;
    const subjectSharpness = clamp(sumTop / topK, 0, 100);

    const peakGate = clamp((peakS - 35) / 20, 0, 1);
    const softCutoff = Math.min(peakS * 0.35, 30);
    let softEval = 0;
    for (let i = 0; i < nEval; i++) {
      if (evalTiles[i].sc < softCutoff) softEval++;
    }
    bokehFraction = clamp(
      ((softEval + smoothNonSky) / Math.max(1, nEval + smoothNonSky)) * peakGate,
      0,
      1
    );

    const subjW = 0.55 + 0.35 * Math.min(1, bokehFraction / 0.35);
    sharpness = clamp(subjW * subjectSharpness + (1 - subjW) * globalSharpness, 5, 100);

    // Evaluate directional motion blur across all evaluable textured/subject tiles (excludes smooth bokeh background)
    subjectMask = new Uint8Array(tileCount);
    for (let i = 0; i < nEval; i++) {
      subjectMask[evalTiles[i].ti] = 1;
    }
  }

  const motionScore = compute4AxisMotionBlur(
    yBuf,
    w,
    h,
    estNy,
    hist,
    subjectMask,
    gridX,
    gridY
  );

  const noiseConfidence = clamp(flatPixels / Math.max(24, n * 0.08), 0, 1);
  const noiseEst = noiseConfidence > 0 ? clamp(estNy * 500, 2, 95) : 4;
  const chromaNoiseEst = noiseConfidence > 0 ? clamp(estNc * 700, 2, 95) : 3;

  return {
    sharpness,
    bokehFraction,
    motionScore,
    blownPct,
    crushedPct,
    centerCrushedPct,
    meanLuma,
    noiseEst,
    chromaNoiseEst,
    noiseConfidence,
  };
}

/**
 * Pure-TS quality scorer & precision-first defect tagger (`v0.78.2`) for browser-mode
 * duplicate scans and solo/fallback assessments.
 * Uses 8×8 tiled bokeh-safe re-blur sharpness, Immerkaer noise-floor compensation,
 * 4-axis directional re-blur asymmetry for motion blur, and EXIF sanity gating.
 */
export function assessPhotoQualityTs(
  photo: PhotoRecord,
  decoded?: { rgba: Uint8ClampedArray; width: number; height: number } | null
): DuplicatePhotoAssessment {
  const isRaw = isPhotoRaw(photo);
  const hasPixels = Boolean(decoded && decoded.width >= 8 && decoded.height >= 8);

  let sharpness = 0;
  let blownPct = 0;
  let crushedPct = 0;
  let centerCrushedPct = 0;
  let meanLuma = 128;
  let noiseEst = 4;
  let chromaNoiseEst = 3;
  let noiseConfidence = 0;
  let motionScore = 0;

  if (hasPixels && decoded) {
    const m = analyzeDecodedPixels(decoded.rgba, decoded.width, decoded.height);
    sharpness = m.sharpness;
    blownPct = m.blownPct;
    crushedPct = m.crushedPct;
    centerCrushedPct = m.centerCrushedPct;
    meanLuma = m.meanLuma;
    noiseEst = m.noiseEst;
    chromaNoiseEst = m.chromaNoiseEst;
    noiseConfidence = m.noiseConfidence;
    motionScore = m.motionScore;
  }

  const shutterSecs = parseShutterSeconds(photo.exif?.shutterSpeed);
  const fastShutter = shutterSecs !== null && shutterSecs <= 1 / 500 + 1e-6;
  const motionBlurConfirmed = hasPixels && motionScore >= 70 && !fastShutter;

  const focusVerdict = !hasPixels
    ? "unscoreable"
    : motionBlurConfirmed
      ? "motionBlurred"
      : sharpness < 28
        ? "blurry"
        : sharpness < 46
          ? "soft"
          : sharpness >= 68
            ? "sharp"
            : "acceptable";

  const focusScore =
    focusVerdict === "sharp"
      ? 100
      : focusVerdict === "acceptable"
        ? 82
        : focusVerdict === "unscoreable"
          ? 35
          : focusVerdict === "soft"
            ? 52
            : focusVerdict === "blurry"
              ? 18
              : 12;

  const isOverexposed = hasPixels && blownPct >= 14;
  // Unify Crushed Shadows / Underexposed threshold and avoid false alarms on small intentional dark backgrounds
  const isUnderexposed =
    hasPixels &&
    !isOverexposed &&
    crushedPct >= 35 &&
    (centerCrushedPct >= 20 || crushedPct >= 50 || meanLuma < 45);

  const exposureVerdict = isOverexposed
    ? "overexposed"
    : isUnderexposed
      ? "underexposed"
      : "wellExposed";

  const exposureScore = !hasPixels
    ? 70
    : clamp(
        (exposureVerdict === "wellExposed" ? 100 : 38) -
          blownPct * 0.65 -
          crushedPct * 0.4,
        0,
        100
      );

  const iso = photo.exif?.iso ?? null;
  const isoClean = iso && iso > 0 ? isoCleanliness(iso) : 92;
  const measuredClean = clamp(100 - Math.max(noiseEst, chromaNoiseEst) * 1.15, 0, 100);
  const pixelWeight = hasPixels ? clamp(noiseConfidence * 0.65, 0, 0.65) : 0;
  const noiseScore =
    iso !== null && iso <= 400
      ? Math.max(92, (1 - pixelWeight) * isoClean + pixelWeight * measuredClean)
      : (1 - pixelWeight) * isoClean + pixelWeight * measuredClean;

  const fidelityScore = isRaw
    ? 100
    : photo.format.toLowerCase() === "tiff"
      ? 80
      : photo.format.toLowerCase() === "png"
        ? 65
        : 55;

  let quality =
    0.48 * (0.72 * sharpness + 0.28 * focusScore) +
    0.28 * exposureScore +
    0.18 * noiseScore +
    0.06 * fidelityScore;

  if (!hasPixels) {
    // Undecoded fallback stays strictly below any decoded sharp/acceptable photo
    quality = Math.min(quality, 50);
  } else if (focusVerdict === "motionBlurred") {
    quality = Math.min(quality, 58);
  } else if (focusVerdict === "blurry") {
    quality = Math.min(quality, 52);
  }
  if (exposureVerdict === "overexposed" && blownPct >= 20) {
    quality = Math.min(quality, 64);
  }

  const isoHigh = iso !== null && iso >= 3200;
  const isoVeryHigh = iso !== null && iso >= HIGH_ISO_TAG_THRESHOLD;
  const confirmedHeavyNoise =
    hasPixels &&
    ((isoVeryHigh && noiseConfidence >= 0.4 && noiseEst >= 20) ||
      ((iso === null || iso >= 1600) &&
        noiseConfidence >= 0.65 &&
        noiseEst >= 26 &&
        chromaNoiseEst >= 14));
  const confirmedModNoise =
    hasPixels &&
    !confirmedHeavyNoise &&
    ((isoHigh && noiseConfidence >= 0.4 && noiseEst >= 14) ||
      ((iso === null || iso >= 800) &&
        noiseConfidence >= 0.6 &&
        noiseEst >= 20 &&
        chromaNoiseEst >= 10));

  if (confirmedHeavyNoise || isoVeryHigh) quality = Math.min(quality, 76);

  const tags: PhotoQualityTag[] = [];
  const pushTag = (
    id: string,
    label: string,
    severity: QualityTagSeverity,
    detail?: string
  ) => tags.push({ id, label, severity, detail });

  if (focusVerdict === "motionBlurred") {
    pushTag("motion_blur", "Motion Blur", "danger", `Directional blur (${Math.round(motionScore)}/100)`);
  } else if (focusVerdict === "blurry") {
    pushTag("blurry", "Blurry", "danger", `Out of focus (${Math.round(sharpness)}/100)`);
  }

  if (isOverexposed) {
    pushTag("blown_highlights", "Blown Highlights", "danger", `Clipped highlights: ${blownPct.toFixed(1)}%`);
  }
  if (isUnderexposed) {
    pushTag("crushed_shadows", "Crushed Shadows", "warn", `Crushed shadows: ${crushedPct.toFixed(1)}%`);
  }
  if (confirmedHeavyNoise) {
    pushTag(
      "noisy",
      "Heavy Noise",
      "danger",
      `Verified noise (luma ${Math.round(noiseEst)}, chroma ${Math.round(chromaNoiseEst)})`
    );
  } else if (confirmedModNoise) {
    pushTag(
      "noisy",
      "Noisy",
      "warn",
      `Visible grain (luma ${Math.round(noiseEst)}, chroma ${Math.round(chromaNoiseEst)})`
    );
  }
  if (iso !== null && iso >= HIGH_ISO_TAG_THRESHOLD) {
    pushTag("high_iso", `High ISO ${iso}`, "warn", `Captured at ISO ${iso}`);
  }
  if (hasPixels && shutterSecs !== null && shutterSecs >= 1 / 30 - 1e-4 && motionScore >= 40) {
    pushTag("slow_shutter", `Slow Shutter (${photo.exif?.shutterSpeed})`, "warn");
  }

  return {
    photoId: photo.id,
    qualityScore: Math.round(clamp(quality, 0, 100)),
    sharpnessScore: Math.round(clamp(sharpness, 0, 100)),
    exposureScore: Math.round(clamp(exposureScore, 0, 100)),
    noiseScore: Math.round(clamp(noiseScore, 0, 100)),
    motionBlurScore: Math.round(clamp(motionScore, 0, 100)),
    blownHighlightsPct: Math.round(blownPct * 10) / 10,
    crushedShadowsPct: Math.round(crushedPct * 10) / 10,
    focusVerdict,
    exposureVerdict,
    isRaw,
    sensorVerified: false,
    relativeNote: null,
    tags,
  };
}

function isPixelAssessed(a?: DuplicatePhotoAssessment): boolean {
  return Boolean(a && a.focusVerdict !== "unscoreable");
}

function effectiveGroupSharpness(
  a: DuplicatePhotoAssessment,
  mixedRawJpeg: boolean,
  isRawMember: boolean
): number {
  if (mixedRawJpeg && isRawMember && isPixelAssessed(a)) {
    return clamp(a.sharpnessScore + RAW_GROUP_SHARPNESS_COMPENSATION, 0, 100);
  }
  return a.sharpnessScore;
}

export function sortAndAnnotateDuplicateGroupTs(
  group: DuplicateGroup,
  photoById: ReadonlyMap<string, PhotoRecord>,
  assessmentsById: ReadonlyMap<string, DuplicatePhotoAssessment>
): DuplicateGroup {
  const flagRank = (f?: PhotoRecord["flag"]) =>
    f === "pick" ? 2 : f === "reject" ? 0 : 1;

  const isRawMember = (pid: string): boolean => {
    const a = assessmentsById.get(pid);
    if (a?.isRaw) return true;
    const p = photoById.get(pid);
    return p ? isPhotoRaw(p) : false;
  };

  const hasRaw = group.photoIds.some((pid) => isRawMember(pid));
  const hasNonRaw = group.photoIds.some((pid) => !isRawMember(pid));
  const mixedRawJpeg = hasRaw && hasNonRaw;

  const assessedSharpVals = group.photoIds
    .map((pid) => {
      const a = assessmentsById.get(pid);
      if (!a || !isPixelAssessed(a)) return null;
      return effectiveGroupSharpness(a, mixedRawJpeg, isRawMember(pid));
    })
    .filter((v): v is number => v !== null)
    .sort((a, b) => a - b);
  const medSharp =
    assessedSharpVals.length > 0
      ? assessedSharpVals[Math.floor(assessedSharpVals.length / 2)]
      : 0;

  const rankKey = (pid: string): number => {
    const a = assessmentsById.get(pid);
    if (!a || !isPixelAssessed(a)) return Number.NEGATIVE_INFINITY;
    const rawFlag = isRawMember(pid);
    const effSharp = effectiveGroupSharpness(a, mixedRawJpeg, rawFlag);
    const sharpDelta = effSharp - a.sharpnessScore;
    const effQuality = clamp(a.qualityScore + Math.round(sharpDelta * 0.35), 0, 100);
    const sharpRel = clamp(effSharp - medSharp, -25, 25);
    const rawBonus = mixedRawJpeg && rawFlag ? 8 : 0;
    return effQuality * 2 + sharpRel + rawBonus;
  };

  const sortedIds = group.photoIds.slice().sort((a, b) => {
    const aa = assessmentsById.get(a);
    const ab = assessmentsById.get(b);
    const hasPixA = isPixelAssessed(aa);
    const hasPixB = isPixelAssessed(ab);
    if (hasPixA !== hasPixB) return hasPixB ? 1 : -1;

    const ka = rankKey(a);
    const kb = rankKey(b);
    const rankDiff = hasPixA && hasPixB ? kb - ka : 0;

    const pa = photoById.get(a);
    const pb = photoById.get(b);
    const rawA = isRawMember(a);
    const rawB = isRawMember(b);
    const sa = aa ? effectiveGroupSharpness(aa, mixedRawJpeg, rawA) : 0;
    const sb = ab ? effectiveGroupSharpness(ab, mixedRawJpeg, rawB) : 0;

    return (
      rankDiff ||
      ((ab?.qualityScore ?? 0) - (aa?.qualityScore ?? 0)) ||
      (sb - sa) ||
      (Number(rawB) - Number(rawA)) ||
      (Number(pa?.isVirtualCopy ?? false) - Number(pb?.isVirtualCopy ?? false)) ||
      ((pb ? pb.width * pb.height : 0) - (pa ? pa.width * pa.height : 0)) ||
      (flagRank(pb?.flag) - flagRank(pa?.flag)) ||
      ((pb?.rating ?? 0) - (pa?.rating ?? 0)) ||
      a.localeCompare(b)
    );
  });

  const bestId = sortedIds[0];
  const bestAss = bestId ? assessmentsById.get(bestId) : undefined;
  const bestViable = Boolean(
    bestAss &&
      isPixelAssessed(bestAss) &&
      bestAss.qualityScore >= 55 &&
      bestAss.focusVerdict !== "blurry" &&
      bestAss.focusVerdict !== "motionBlurred"
  );
  const bestEffSharp =
    bestAss && bestId
      ? effectiveGroupSharpness(bestAss, mixedRawJpeg, isRawMember(bestId))
      : 0;
  const runnerUpId = sortedIds[1];
  const runnerUp = runnerUpId ? assessmentsById.get(runnerUpId) : undefined;
  const runnerUpPixelAssessed = isPixelAssessed(runnerUp);
  const runnerUpEffSharp =
    runnerUp && runnerUpId
      ? effectiveGroupSharpness(runnerUp, mixedRawJpeg, isRawMember(runnerUpId))
      : 0;

  const orderedAssessments: DuplicatePhotoAssessment[] = [];

  for (let i = 0; i < sortedIds.length; i++) {
    const pid = sortedIds[i];
    const base = assessmentsById.get(pid);
    if (!base) continue;
    const rawFlag = isRawMember(pid);
    const itemEffSharp = effectiveGroupSharpness(base, mixedRawJpeg, rawFlag);
    const tags = base.tags.filter(
      (t) => !["top_pick", "sharpest", "softer", "raw_master"].includes(t.id)
    );
    let relativeNote: string | null = null;

    if (i === 0 && bestViable) {
      const leadQ =
        runnerUp && runnerUpPixelAssessed ? base.qualityScore - runnerUp.qualityScore : 10;
      const leadSharp =
        runnerUp && runnerUpPixelAssessed ? itemEffSharp - runnerUpEffSharp : 0;
      const rawBeatsJpegPair = Boolean(
        runnerUp && runnerUpId && mixedRawJpeg && rawFlag && !isRawMember(runnerUpId)
      );
      const isTie =
        runnerUpPixelAssessed &&
        Math.abs(leadQ) <= 2 &&
        Math.abs(leadSharp) <= 4 &&
        !rawBeatsJpegPair;

      if (isTie) {
        relativeNote = "Close tie — pick expression";
        tags.unshift({
          id: "top_pick",
          label: "Best",
          severity: "positive",
          detail: "Tied for highest technical quality in this group",
        });
      } else if (runnerUpPixelAssessed && leadSharp >= 5 && itemEffSharp >= 58) {
        relativeNote = `+${leadSharp} sharper than #2`;
        tags.unshift({
          id: "sharpest",
          label: "Sharpest",
          severity: "positive",
          detail: `Clearly sharpest frame in group (+${leadSharp} vs #2)`,
        });
      } else {
        relativeNote = "Best in group";
        tags.unshift({
          id: "top_pick",
          label: "Best",
          severity: "positive",
          detail: "Highest technical quality in this group",
        });
      }
    } else if (i > 0 && bestViable && isPixelAssessed(base) && bestEffSharp >= 45) {
      // Compare strictly against #1 Best (matching Rust cull_group_rank.rs)
      const drop = Math.max(0, bestEffSharp - itemEffSharp);
      if (drop >= 12) {
        relativeNote = `-${drop} softer than Best`;
        if (!tags.some((t) => t.id === "blurry" || t.id === "motion_blur")) {
          tags.push({
            id: "softer",
            label: "Softer",
            severity: "warn",
            detail: `Sharpness ${itemEffSharp} vs group best ${bestEffSharp}`,
          });
        }
      }
    }

    if (mixedRawJpeg && rawFlag) {
      tags.push({
        id: "raw_master",
        label: "RAW",
        severity: "neutral",
        detail: "Camera RAW master (paired with JPEG in group)",
      });
    }

    orderedAssessments.push({ ...base, isRaw: rawFlag, relativeNote, tags });
  }

  return {
    ...group,
    photoIds: sortedIds,
    bestPhotoId: sortedIds[0] ?? group.bestPhotoId,
    assessments: orderedAssessments,
  };
}

/** Alias for `sortAndAnnotateDuplicateGroupTs` matching within-group quality ranking callers. */
export const scoreGroupQualityTs = sortAndAnnotateDuplicateGroupTs;

/**
 * Computes DarkKnight's default staged Keep/Throw/Skip recommendation for a photo inside
 * a quality-sorted duplicate/burst group (`v0.62.0`).
 */
export function computeDefaultCullDecision(params: {
  rank: number;
  qualityScore: number;
  groupBestScore: number;
  existingFlag?: PhotoRecord["flag"];
  hasDangerDefect?: boolean;
  preset?: CullAutoStagePreset;
  mode?: QualityThresholdMode;
  threshold?: number;
}): CullDecision {
  const {
    rank,
    qualityScore,
    groupBestScore,
    existingFlag,
    hasDangerDefect = false,
    preset,
    mode = "relative",
    threshold = DEFAULT_RELATIVE_DELTA,
  } = params;

  if (existingFlag === "pick") return "keep";
  if (existingFlag === "reject") return "throw";

  if (preset === "manual") {
    return "undecided";
  }
  if (preset === "defects") {
    return hasDangerDefect ? "throw" : "undecided";
  }
  if (preset === "best1") {
    return rank === 0 ? "keep" : "throw";
  }
  if (preset === "acceptable") {
    if (rank === 0) return "keep";
    if (hasDangerDefect) return "throw";
    return qualityScore >= groupBestScore - threshold ? "keep" : "throw";
  }

  // Legacy mode compatibility
  if (rank === 0) return "keep";
  if (mode === "absolute") {
    return qualityScore >= threshold ? "keep" : "throw";
  }
  return qualityScore >= groupBestScore - threshold ? "keep" : "throw";
}

export function resolveCullDecision(
  photoId: string,
  defaultDecision: CullDecision,
  manualDecisions: Readonly<Record<string, CullDecision>>
): CullDecision {
  return manualDecisions[photoId] ?? defaultDecision;
}

export function qualityToneClass(score: number): "is-high" | "is-mid" | "is-low" {
  if (score >= 80) return "is-high";
  if (score >= 60) return "is-mid";
  return "is-low";
}

export function formatExifTelemetry(photo?: PhotoRecord | null): string {
  if (!photo) return "";
  const parts: string[] = [
    photo.format.toUpperCase(),
    `${photo.width}×${photo.height}`,
  ];
  const e = photo.exif;
  if (e?.focalLength) parts.push(`${Math.round(e.focalLength)}mm`);
  if (e?.aperture) parts.push(`f/${e.aperture}`);
  if (e?.shutterSpeed) parts.push(e.shutterSpeed);
  if (e?.iso) parts.push(`ISO ${e.iso}`);
  return parts.join(" · ");
}

export function buildFallbackScanReport(allPhotos: PhotoRecord[]): CatalogScanReport {
  const started = typeof performance !== "undefined" ? performance.now() : Date.now();
  const buckets = new Map<string, PhotoRecord[]>();
  const offlinePhotoIds: string[] = [];

  for (const photo of allPhotos) {
    if (photo.filePath.startsWith("missing://")) offlinePhotoIds.push(photo.id);
    const key = photo.parentPhotoId ?? photo.filePath;
    const list = buckets.get(key);
    if (list) list.push(photo);
    else buckets.set(key, [photo]);
  }

  const photoById = new Map(allPhotos.map((p) => [p.id, p]));
  const assessedById = new Map<string, DuplicatePhotoAssessment>();
  const groups: DuplicateGroup[] = [];
  let idx = 1;
  for (const members of buckets.values()) {
    if (members.length < 2) continue;
    for (const m of members) {
      if (!assessedById.has(m.id)) assessedById.set(m.id, assessPhotoQualityTs(m, null));
    }
    const baseGroup: DuplicateGroup = {
      id: `grp-${idx++}`,
      kind: "duplicate",
      photoIds: members.map((m) => m.id),
      bestPhotoId: members[0].id,
      similarityPct: 100,
      maxHammingDistance: 0,
    };
    groups.push(sortAndAnnotateDuplicateGroupTs(baseGroup, photoById, assessedById));
  }

  const elapsed = (typeof performance !== "undefined" ? performance.now() : Date.now()) - started;
  return {
    scannedCount: allPhotos.length,
    duplicateGroupCount: groups.length,
    burstGroupCount: 0,
    offlineCount: offlinePhotoIds.length,
    offlinePhotoIds,
    groups,
    durationMs: Math.max(1, Math.round(elapsed)),
  };
}
