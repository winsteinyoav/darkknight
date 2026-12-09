import {
  CurvePoint,
  EditSettings,
  MAX_SPOTS,
  SpotRemoval,
  hasCalibrationEdits,
  sanitizeCurvePoints,
} from "../../types/darkknight";
import { clamp01, smoothstep } from "./luts";
import {
  applyContentAwareFillRgba,
  applyPetEyeRgba,
  applyRedEyeRgba,
} from "../retouchFill";

// ============================================================================
// Stage C.2 — Fritsch–Carlson Monotonic Cubic Hermite Spline & 256-Entry LUT
// ============================================================================

export function evaluateMonotonicSpline(
  rawPoints: readonly CurvePoint[],
  x: number
): number {
  const pts = sanitizeCurvePoints(rawPoints);
  const n = pts.length;
  const xc = clamp01(x);
  if (xc <= pts[0].x) return clamp01(pts[0].y);
  if (xc >= pts[n - 1].x) return clamp01(pts[n - 1].y);

  const d = new Float64Array(n - 1);
  for (let i = 0; i < n - 1; i++) {
    d[i] = (pts[i + 1].y - pts[i].y) / Math.max(pts[i + 1].x - pts[i].x, 1e-6);
  }

  const m = new Float64Array(n);
  m[0] = d[0];
  m[n - 1] = d[n - 2];
  for (let i = 1; i < n - 1; i++) {
    m[i] = d[i - 1] * d[i] <= 0 ? 0 : 0.5 * (d[i - 1] + d[i]);
  }

  for (let i = 0; i < n - 1; i++) {
    if (Math.abs(d[i]) < 1e-6) {
      m[i] = 0;
      m[i + 1] = 0;
    } else {
      const alpha = m[i] / d[i];
      const beta = m[i + 1] / d[i];
      const hyp = Math.hypot(alpha, beta);
      if (hyp > 3.0) {
        const tau = 3.0 / hyp;
        m[i] = tau * alpha * d[i];
        m[i + 1] = tau * beta * d[i];
      }
    }
  }

  let seg = n - 2;
  for (let i = 0; i < n - 1; i++) {
    if (xc <= pts[i + 1].x) {
      seg = i;
      break;
    }
  }

  const h = Math.max(pts[seg + 1].x - pts[seg].x, 1e-6);
  const t = (xc - pts[seg].x) / h, t2 = t * t, t3 = t2 * t;
  const h00 = 2 * t3 - 3 * t2 + 1, h10 = t3 - 2 * t2 + t;
  const h01 = -2 * t3 + 3 * t2, h11 = t3 - t2;
  return clamp01(
    h00 * pts[seg].y + h10 * h * m[seg] + h01 * pts[seg + 1].y + h11 * h * m[seg + 1]
  );
}

export const POINT_CURVE_LUT_SIZE_U8 = 256;
export const POINT_CURVE_LUT_SIZE_F16 = 1024;

export function buildPointCurveLutFloat(
  rgbPts: readonly CurvePoint[],
  redPts: readonly CurvePoint[],
  greenPts: readonly CurvePoint[],
  bluePts: readonly CurvePoint[],
  out: Float32Array = new Float32Array(256 * 3)
): Float32Array {
  const sRgb = sanitizeCurvePoints(rgbPts), sRed = sanitizeCurvePoints(redPts);
  const sGreen = sanitizeCurvePoints(greenPts), sBlue = sanitizeCurvePoints(bluePts);
  const count = Math.max(2, Math.floor(out.length / 3));
  const invMax = 1.0 / (count - 1);
  for (let i = 0; i < count; i++) {
    const mid = evaluateMonotonicSpline(sRgb, i * invMax);
    const o = i * 3;
    out[o] = evaluateMonotonicSpline(sRed, mid);
    out[o + 1] = evaluateMonotonicSpline(sGreen, mid);
    out[o + 2] = evaluateMonotonicSpline(sBlue, mid);
  }
  return out;
}

/**
 * Sprint 1 (v0.81.0): 1024x1 RGBA16F Point-Curve LUT builder for WebGL2 GPU
 * (eliminates 8-bit curve quantization banding in lifted shadows).
 */
export function buildPointCurveLutRgbaFloat(
  rgbPts: readonly CurvePoint[],
  redPts: readonly CurvePoint[],
  greenPts: readonly CurvePoint[],
  bluePts: readonly CurvePoint[],
  out: Float32Array = new Float32Array(POINT_CURVE_LUT_SIZE_F16 * 4)
): Float32Array {
  const sRgb = sanitizeCurvePoints(rgbPts), sRed = sanitizeCurvePoints(redPts);
  const sGreen = sanitizeCurvePoints(greenPts), sBlue = sanitizeCurvePoints(bluePts);
  const count = Math.max(2, Math.floor(out.length / 4));
  const invMax = 1.0 / (count - 1);
  for (let i = 0; i < count; i++) {
    const mid = evaluateMonotonicSpline(sRgb, i * invMax);
    const o4 = i * 4;
    out[o4] = clamp01(evaluateMonotonicSpline(sRed, mid));
    out[o4 + 1] = clamp01(evaluateMonotonicSpline(sGreen, mid));
    out[o4 + 2] = clamp01(evaluateMonotonicSpline(sBlue, mid));
    out[o4 + 3] = 1.0;
  }
  return out;
}

export function buildPointCurveLutRgba8(
  rgbPts: readonly CurvePoint[],
  redPts: readonly CurvePoint[],
  greenPts: readonly CurvePoint[],
  bluePts: readonly CurvePoint[],
  out: Uint8Array = new Uint8Array(256 * 4)
): Uint8Array {
  const fLut = buildPointCurveLutFloat(rgbPts, redPts, greenPts, bluePts);
  for (let i = 0; i < 256; i++) {
    const o3 = i * 3, o4 = i * 4;
    out[o4] = Math.round(clamp01(fLut[o3]) * 255);
    out[o4 + 1] = Math.round(clamp01(fLut[o3 + 1]) * 255);
    out[o4 + 2] = Math.round(clamp01(fLut[o3 + 2]) * 255);
    out[o4 + 3] = 255;
  }
  return out;
}

export function samplePointCurveLut256(
  lut: Float32Array,
  val: number,
  channelOffset: 0 | 1 | 2
): number {
  const maxIdx = Math.max(1, Math.floor(lut.length / 3) - 1);
  const scaled = clamp01(val) * maxIdx;
  const i0 = scaled | 0, i1 = i0 < maxIdx ? i0 + 1 : maxIdx;
  const v0 = lut[i0 * 3 + channelOffset];
  return v0 + (lut[i1 * 3 + channelOffset] - v0) * (scaled - i0);
}

export function computePointCurveSignature(edits: EditSettings): string {
  const fmt = (pts: readonly CurvePoint[]) =>
    pts.map((p) => `${p.x.toFixed(4)},${p.y.toFixed(4)}`).join(";");
  return `${fmt(edits.pointCurveRgb)}|${fmt(edits.pointCurveRed)}|${fmt(edits.pointCurveGreen)}|${fmt(edits.pointCurveBlue)}`;
}

// ============================================================================
// Stage B.7 — White-Preserving 3x3 Camera Calibration Matrix + Shadow Tint
// ============================================================================

type CalibrationPrimaryFields = Pick<
  EditSettings,
  "calRedHue" | "calRedSat" | "calGreenHue" | "calGreenSat" | "calBlueHue" | "calBlueSat"
>;

function saturateCol(c0: number, c1: number, c2: number, sat: number): [number, number, number] {
  const mean = (c0 + c1 + c2) / 3.0;
  return [mean + (c0 - mean) * sat, mean + (c1 - mean) * sat, mean + (c2 - mean) * sat];
}

export function computeCalibrationMatrixRowMajor(
  edits: CalibrationPrimaryFields,
  out: Float32Array = new Float32Array(9)
): Float32Array {
  const rh = (edits.calRedHue / 100.0) * 0.35;
  const gh = (edits.calGreenHue / 100.0) * 0.35;
  const bh = (edits.calBlueHue / 100.0) * 0.35;
  const rs = 1.0 + (edits.calRedSat / 100.0) * 0.65;
  const gs = 1.0 + (edits.calGreenSat / 100.0) * 0.65;
  const bs = 1.0 + (edits.calBlueSat / 100.0) * 0.65;

  const pr = saturateCol(1.0, Math.max(0, rh), Math.max(0, -rh), rs);
  const pg = saturateCol(Math.max(0, -gh), 1.0, Math.max(0, gh), gs);
  const pb = saturateCol(Math.max(0, bh), Math.max(0, -bh), 1.0, bs);

  const r0Sum = Math.max(pr[0] + pg[0] + pb[0], 1e-4);
  const r1Sum = Math.max(pr[1] + pg[1] + pb[1], 1e-4);
  const r2Sum = Math.max(pr[2] + pg[2] + pb[2], 1e-4);

  out[0] = pr[0] / r0Sum; out[1] = pg[0] / r0Sum; out[2] = pb[0] / r0Sum;
  out[3] = pr[1] / r1Sum; out[4] = pg[1] / r1Sum; out[5] = pb[1] / r1Sum;
  out[6] = pr[2] / r2Sum; out[7] = pg[2] / r2Sum; out[8] = pb[2] / r2Sum;
  return out;
}

export function computeCalibrationMatrixColMajor(
  edits: CalibrationPrimaryFields,
  out: Float32Array = new Float32Array(9)
): Float32Array {
  const rm = computeCalibrationMatrixRowMajor(edits);
  out[0] = rm[0]; out[1] = rm[3]; out[2] = rm[6];
  out[3] = rm[1]; out[4] = rm[4]; out[5] = rm[7];
  out[6] = rm[2]; out[7] = rm[5]; out[8] = rm[8];
  return out;
}

export function applyCameraCalibrationToRgb(
  inR: number,
  inG: number,
  inB: number,
  edits: EditSettings,
  rowMajorMat?: Float32Array
): [number, number, number] {
  let r = clamp01(inR), g = clamp01(inG), b = clamp01(inB);
  if (!hasCalibrationEdits(edits)) return [r, g, b];

  if (Math.abs(edits.calShadowTint) > 1e-4) {
    const oml = 1.0 - (0.2126 * r + 0.7152 * g + 0.0722 * b);
    const st = (edits.calShadowTint / 100.0) * 0.2 * oml * oml;
    r = clamp01(r + st * 0.5);
    g = clamp01(g - st);
    b = clamp01(b + st * 0.5);
  }

  const m = rowMajorMat ?? computeCalibrationMatrixRowMajor(edits);
  return [
    clamp01(m[0] * r + m[1] * g + m[2] * b),
    clamp01(m[3] * r + m[4] * g + m[5] * b),
    clamp01(m[6] * r + m[7] * g + m[8] * b),
  ];
}

// ============================================================================
// Stage A.3 — Aspect-True Circular Spot Removal (Heal & Clone, up to 32 spots)
// ============================================================================

function sampleRgbBilinear(
  buf: Float32Array,
  w: number,
  h: number,
  u: number,
  v: number
): [number, number, number] {
  const wm1 = Math.max(0, w - 1), hm1 = Math.max(0, h - 1);
  const fx = clamp01(u) * wm1, fy = clamp01(v) * hm1;
  const x0 = fx | 0, y0 = fy | 0;
  const x1 = x0 < wm1 ? x0 + 1 : wm1, y1 = y0 < hm1 ? y0 + 1 : hm1;
  const tx = fx - x0, ty = fy - y0, itx = 1.0 - tx, ity = 1.0 - ty;
  const w00 = itx * ity, w10 = tx * ity, w01 = itx * ty, w11 = tx * ty;
  const i00 = (y0 * w + x0) * 3, i10 = (y0 * w + x1) * 3;
  const i01 = (y1 * w + x0) * 3, i11 = (y1 * w + x1) * 3;
  return [
    buf[i00] * w00 + buf[i10] * w10 + buf[i01] * w01 + buf[i11] * w11,
    buf[i00 + 1] * w00 + buf[i10 + 1] * w10 + buf[i01 + 1] * w01 + buf[i11 + 1] * w11,
    buf[i00 + 2] * w00 + buf[i10 + 2] * w10 + buf[i01 + 2] * w01 + buf[i11 + 2] * w11,
  ];
}

const SPOT_RIM_DIRS_X = new Float32Array([
  1, Math.SQRT1_2, 0, -Math.SQRT1_2, -1, -Math.SQRT1_2, 0, Math.SQRT1_2,
]);
const SPOT_RIM_DIRS_Y = new Float32Array([
  0, Math.SQRT1_2, 1, Math.SQRT1_2, 0, -Math.SQRT1_2, -1, -Math.SQRT1_2,
]);

function sampleRimDeltas8(
  buf: Float32Array,
  w: number,
  h: number,
  tgtX: number,
  tgtY: number,
  srcX: number,
  srcY: number,
  rimRx: number,
  rimRy: number,
  applyCrop: boolean,
  cropX: number,
  cropY: number,
  cropW: number,
  cropH: number,
  deltaR: Float32Array,
  deltaG: Float32Array,
  deltaB: Float32Array
): void {
  for (let k = 0; k < 8; k++) {
    const du = SPOT_RIM_DIRS_X[k] * rimRx;
    const dv = SPOT_RIM_DIRS_Y[k] * rimRy;
    const tu = clamp01(tgtX + du);
    const tv = clamp01(tgtY + dv);
    const su = clamp01(srcX + du);
    const sv = clamp01(srcY + dv);
    const tRgb = sampleRgbBilinear(
      buf, w, h,
      applyCrop ? tu : cropX + tu * cropW,
      applyCrop ? tv : cropY + tv * cropH
    );
    const sRgb = sampleRgbBilinear(
      buf, w, h,
      applyCrop ? su : cropX + su * cropW,
      applyCrop ? sv : cropY + sv * cropH
    );
    deltaR[k] = tRgb[0] - sRgb[0];
    deltaG[k] = tRgb[1] - sRgb[1];
    deltaB[k] = tRgb[2] - sRgb[2];
  }
}

export function runSpotRemovalStage(
  rgbBuf: Float32Array,
  outW: number,
  outH: number,
  spots: readonly SpotRemoval[],
  applyCrop: boolean,
  edits: EditSettings,
  startX: number
): void {
  const count = Math.min(spots.length, MAX_SPOTS);
  if (count === 0 || outW <= 0 || outH <= 0) return;

  const origBuf = rgbBuf.slice(0, outW * outH * 3);
  const invOutW = outW > 1 ? 1.0 / (outW - 1) : 0;
  const invOutH = outH > 1 ? 1.0 / (outH - 1) : 0;
  const cropX = edits.cropX, cropY = edits.cropY;
  const cropW = Math.max(edits.cropW, 1e-4), cropH = Math.max(edits.cropH, 1e-4);
  const aspect = applyCrop
    ? outW / Math.max(outH, 1.0)
    : (outW * cropW) / Math.max(outH * cropH, 1.0);
  const deltaR = new Float32Array(8);
  const deltaG = new Float32Array(8);
  const deltaB = new Float32Array(8);

  for (let i = 0; i < count; i++) {
    const s = spots[i];
    if (s.mode === "remove" || s.mode === "redeye" || s.mode === "peteye") {
      const rgba = new Uint8ClampedArray(outW * outH * 4);
      for (let p = 0; p < outW * outH; p++) {
        rgba[p * 4] = Math.round(clamp01(rgbBuf[p * 3]) * 255);
        rgba[p * 4 + 1] = Math.round(clamp01(rgbBuf[p * 3 + 1]) * 255);
        rgba[p * 4 + 2] = Math.round(clamp01(rgbBuf[p * 3 + 2]) * 255);
        rgba[p * 4 + 3] = 255;
      }
      if (s.mode === "remove") applyContentAwareFillRgba(rgba, outW, outH, s);
      else if (s.mode === "redeye") applyRedEyeRgba(rgba, outW, outH, s);
      else applyPetEyeRgba(rgba, outW, outH, s);
      for (let y = 0; y < outH; y++) {
        for (let x = startX; x < outW; x++) {
          const p = y * outW + x;
          rgbBuf[p * 3] = rgba[p * 4] / 255;
          rgbBuf[p * 3 + 1] = rgba[p * 4 + 1] / 255;
          rgbBuf[p * 3 + 2] = rgba[p * 4 + 2] / 255;
        }
      }
      origBuf.set(rgbBuf.subarray(0, outW * outH * 3));
      continue;
    }
    const radius = s.radius;
    const rxUv = radius / Math.max(aspect, 1e-4);
    const ryUv = radius;
    const inner = radius * Math.min(0.999, Math.max(0.0, 1.0 - s.feather / 100.0));
    const opacityScale = s.opacity / 100.0;
    const isHeal = s.mode === "heal";

    if (isHeal) {
      sampleRimDeltas8(
        origBuf, outW, outH, s.targetX, s.targetY, s.sourceX, s.sourceY,
        rxUv * 1.05, ryUv * 1.05, applyCrop, cropX, cropY, cropW, cropH,
        deltaR, deltaG, deltaB
      );
    }

    const outMinU = applyCrop ? s.targetX - rxUv : cropX + (s.targetX - rxUv) * cropW;
    const outMaxU = applyCrop ? s.targetX + rxUv : cropX + (s.targetX + rxUv) * cropW;
    const outMinV = applyCrop ? s.targetY - ryUv : cropY + (s.targetY - ryUv) * cropH;
    const outMaxV = applyCrop ? s.targetY + ryUv : cropY + (s.targetY + ryUv) * cropH;

    const minX = Math.max(startX, Math.floor(clamp01(outMinU) * (outW - 1)));
    const maxX = Math.min(outW - 1, Math.ceil(clamp01(outMaxU) * (outW - 1)));
    const minY = Math.max(0, Math.floor(clamp01(outMinV) * (outH - 1)));
    const maxY = Math.min(outH - 1, Math.ceil(clamp01(outMaxV) * (outH - 1)));

    for (let y = minY; y <= maxY; y++) {
      const vOut = outH > 1 ? y * invOutH : 0.5;
      const v = applyCrop ? vOut : (vOut - cropY) / cropH;
      const dy = v - s.targetY;
      const rowOff = y * outW;

      for (let x = minX; x <= maxX; x++) {
        const uOut = outW > 1 ? x * invOutW : 0.5;
        const u = applyCrop ? uOut : (uOut - cropX) / cropW;
        const dx = (u - s.targetX) * aspect;
        const dist = Math.sqrt(dx * dx + dy * dy);
        if (dist >= radius) continue;

        const alpha = (1.0 - smoothstep(inner, radius, dist)) * opacityScale;
        if (alpha <= 1e-4) continue;

        const srcPcU = clamp01(s.sourceX + (u - s.targetX));
        const srcPcV = clamp01(s.sourceY + (v - s.targetY));
        const [sr, sg, sb] = sampleRgbBilinear(
          origBuf,
          outW,
          outH,
          applyCrop ? srcPcU : cropX + srcPcU * cropW,
          applyCrop ? srcPcV : cropY + srcPcV * cropH
        );
        let pr = sr, pg = sg, pb = sb;
        if (isHeal) {
          let sumR = 0, sumG = 0, sumB = 0, sumW = 0;
          if (dist >= 1e-4) {
            const invDist = 1.0 / dist;
            const px = dx * invDist;
            const py = dy * invDist;
            for (let k = 0; k < 8; k++) {
              const dotVal = px * SPOT_RIM_DIRS_X[k] + py * SPOT_RIM_DIRS_Y[k];
              const d = (dotVal > 0 ? dotVal : 0) * 0.5 + 0.5;
              const wK = d * d;
              sumR += wK * deltaR[k];
              sumG += wK * deltaG[k];
              sumB += wK * deltaB[k];
              sumW += wK;
            }
          } else {
            for (let k = 0; k < 8; k++) {
              sumR += 0.25 * deltaR[k];
              sumG += 0.25 * deltaG[k];
              sumB += 0.25 * deltaB[k];
              sumW += 0.25;
            }
          }
          const scale = 0.8 / (sumW > 1e-6 ? sumW : 1e-6);
          pr = clamp01(sr + sumR * scale);
          pg = clamp01(sg + sumG * scale);
          pb = clamp01(sb + sumB * scale);
        }

        const c3 = (rowOff + x) * 3;
        rgbBuf[c3] += (pr - rgbBuf[c3]) * alpha;
        rgbBuf[c3 + 1] += (pg - rgbBuf[c3 + 1]) * alpha;
        rgbBuf[c3 + 2] += (pb - rgbBuf[c3 + 2]) * alpha;
      }
    }
  }
}
