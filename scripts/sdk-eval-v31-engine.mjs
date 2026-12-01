// DarkKnight v0.32.0 Evaluation Engine (Focus v2, Exposure v2, Auto Mode v2, Similarity v2 + Real-Photo Calibrations)
// Mirrors src-tauri/src/imaging/{focus_analysis,exposure_analysis,photo_metrics,auto_adjust,perceptual_hash}.rs

const IMMERKAER = Math.sqrt(Math.PI / 2) / 6;
const INV255 = 1 / 255;
const LINEAR_FLOOR = 0.0005;

const SRGB_TO_LIN = new Float64Array(256);
for (let i = 0; i < 256; i++) {
  const c = i * INV255;
  SRGB_TO_LIN[i] = c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

const cl = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const ss = (e0, e1, x) => { const t = cl((x - e0) / (e1 - e0), 0, 1); return t * t * (3 - 2 * t); };
const rc = (v, lo, hi) => cl(Math.round(v), lo, hi);
const rs = (v) => Math.round(v / 0.05) * 0.05;

function binPct(bins, total, frac) {
  let acc = 0;
  for (let i = 0, tgt = Math.max(1, Math.ceil(total * frac)); i < 256; i++) { acc += bins[i]; if (acc >= tgt) return i * INV255; }
  return total > 0 ? 1 : 0;
}

function gaussianBlur5(src, w, h) {
  const tmp = new Float64Array(w * h), dst = new Float64Array(w * h);
  for (let y = 0; y < h; y++) {
    const r = y * w;
    for (let x = 0; x < w; x++) tmp[r + x] = (src[r + Math.max(0, x - 2)] + 4 * src[r + Math.max(0, x - 1)] + 6 * src[r + x] + 4 * src[r + Math.min(w - 1, x + 1)] + src[r + Math.min(w - 1, x + 2)]) * 0.0625;
  }
  for (let y = 0; y < h; y++) {
    const ym2 = Math.max(0, y - 2) * w, ym1 = Math.max(0, y - 1) * w, y0 = y * w, yp1 = Math.min(h - 1, y + 1) * w, yp2 = Math.min(h - 1, y + 2) * w;
    for (let x = 0; x < w; x++) dst[y0 + x] = (tmp[ym2 + x] + 4 * tmp[ym1 + x] + 6 * tmp[y0 + x] + 4 * tmp[yp1 + x] + tmp[yp2 + x]) * 0.0625;
  }
  return dst;
}

function computeTileNoiseMad(yBuf, blurBuf, w, h) {
  const tileNoise = [];
  for (let ty = 0; ty < 8; ty++) {
    const y0 = Math.max(1, ((ty * h) / 8) | 0), y1 = Math.min(h - 1, (((ty + 1) * h) / 8) | 0);
    for (let tx = 0; tx < 8; tx++) {
      const x0 = Math.max(1, ((tx * w) / 8) | 0), x1 = Math.min(w - 1, (((tx + 1) * w) / 8) | 0);
      let flatSum = 0, flatN = 0, allSum = 0, allN = 0;
      for (let y = y0; y < y1; y++) {
        const u = (y - 1) * w, m = y * w, d = (y + 1) * w;
        for (let x = x0; x < x1; x++) {
          const v = yBuf[m + x];
          if (v <= 0.02 || v >= 0.98) continue;
          const gOrig = Math.abs(yBuf[m + x + 1] - yBuf[m + x - 1]) + Math.abs(yBuf[d + x] - yBuf[u + x]);
          const gBlur = Math.abs(blurBuf[m + x + 1] - blurBuf[m + x - 1]) + Math.abs(blurBuf[d + x] - blurBuf[u + x]);
          const lap = Math.abs(4 * v - 2 * (yBuf[u + x] + yBuf[d + x] + yBuf[m + x - 1] + yBuf[m + x + 1]) + yBuf[u + x - 1] + yBuf[u + x + 1] + yBuf[d + x - 1] + yBuf[d + x + 1]);
          allSum += lap; allN++;
          if (gOrig < 0.08 && gBlur < 0.05) { flatSum += lap; flatN++; }
        }
      }
      if (flatN >= 16) tileNoise.push(IMMERKAER * (flatSum / flatN));
      else if (allN >= 32) tileNoise.push(IMMERKAER * (allSum / allN));
    }
  }
  if (!tileNoise.length) return 0;
  tileNoise.sort((a, b) => a - b);
  return tileNoise[Math.min(tileNoise.length - 1, Math.floor(tileNoise.length * 0.15))];
}

function computeMotionBlur4Axis(yBuf, blurBuf, w, h, noise, contrastSpan = 1.0) {
  if (w < 6 || h < 6) return 0;
  const dirs = [[1, 0], [0, 1], [1, 1], [1, -1]];
  const sArr = [0, 0, 0, 0], eArr = [0, 0, 0, 0];
  const nFloor = noise * 1.4, cScale = Math.max(0.18, contrastSpan);
  const pxFloor = 0.004 * cScale, eLo = 0.004 * cScale, eHi = 0.018 * cScale;
  for (let di = 0; di < 4; di++) {
    const [dx, dy] = dirs[di], scale = dx && dy ? 0.7071 : 1.0;
    let sumO = 0, sumB = 0, cnt = 0;
    for (let y = 2; y < h - 2; y += 2) {
      for (let x = 2; x < w - 2; x += 2) {
        const i1 = (y + dy) * w + (x + dx), i0 = (y - dy) * w + (x - dx);
        const go = Math.abs(yBuf[i1] - yBuf[i0]) * 0.5 * scale, gb = Math.abs(blurBuf[i1] - blurBuf[i0]) * 0.5 * scale;
        const goC = Math.max(0, go - nFloor), gbC = Math.max(0, gb - nFloor * 0.5);
        if (goC > pxFloor || gbC > pxFloor) { sumO += goC; sumB += gbC; cnt++; }
      }
    }
    eArr[di] = cnt ? sumB / Math.max(1, ((w - 4) * (h - 4)) / 4) : 0;
    sArr[di] = sumO > 1e-6 ? cl(1 - sumB / sumO, 0, 1) : 0;
  }
  let best = 0;
  for (const [a, b] of [[0, 1], [1, 0], [2, 3], [3, 2]]) {
    const deltaS = Math.max(0, sArr[b] - sArr[a]), softPar = cl((0.55 - sArr[a]) / 0.35, 0, 1);
    const eGate = ss(eLo, eHi, eArr[a]) * ss(eLo, eHi, eArr[b]);
    const sc = 100 * cl(deltaS / 0.32, 0, 1) * softPar * eGate;
    if (sc > best) best = sc;
  }
  return best;
}

export function computeFocusV31(bgr, w, h, p50, contrastSpan = 1.0) {
  const n = w * h;
  if (w < 4 || h < 4 || bgr.length < n * 3) {
    return { sharpness: 0, subjectSharpness: 0, globalSharpness: 0, blurriness: 100, focusConfidence: 0, evaluableTileFraction: 0, motionBlur: 0, bokehFraction: 0, hasShallowDof: false, centerSharpness: 0, backFocusSuspect: false, verdict: 'unscoreable', tileSharp: new Float64Array(64), noiseDirect: 0 };
  }
  const yBuf = new Float64Array(n), cbBuf = new Float64Array(n), crBuf = new Float64Array(n);
  for (let i = 0, p = 0; i < n; i++, p += 3) {
    const r = bgr[p + 2] * INV255, g = bgr[p + 1] * INV255, b = bgr[p] * INV255;
    const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    yBuf[i] = y; cbBuf[i] = (b - y) * 0.5389; crBuf[i] = (r - y) * 0.6350;
  }
  const blurY = gaussianBlur5(yBuf, w, h), noiseDirect = computeTileNoiseMad(yBuf, blurY, w, h);
  const nGrad = noiseDirect * 1.45, nLap = (noiseDirect * 4.5) ** 2, structThresh = Math.max(0.008, noiseDirect * 2.4);

  const tiles = Array.from({ length: 64 }, () => ({ cnt: 0, g2: 0, bg2: 0, lap: 0, lap2: 0, ySum: 0, y2Sum: 0 }));
  for (let y = 1; y < h - 1; y++) {
    const ty = Math.min(7, ((y * 8) / h) | 0) * 8, u = (y - 1) * w, m = y * w, d = (y + 1) * w;
    for (let x = 1; x < w - 1; x++) {
      const t = tiles[ty + Math.min(7, ((x * 8) / w) | 0)];
      const gx = (yBuf[u + x + 1] - yBuf[u + x - 1] + 2 * (yBuf[m + x + 1] - yBuf[m + x - 1]) + yBuf[d + x + 1] - yBuf[d + x - 1]) * 0.25;
      const gy = (yBuf[d + x - 1] + 2 * yBuf[d + x] + yBuf[d + x + 1] - yBuf[u + x - 1] - 2 * yBuf[u + x] - yBuf[u + x + 1]) * 0.25;
      const cgx = (cbBuf[m + x + 1] - cbBuf[m + x - 1]) * 0.5, cgy = (cbBuf[d + x] - cbBuf[u + x]) * 0.5;
      const rgx = (crBuf[m + x + 1] - crBuf[m + x - 1]) * 0.5, rgy = (crBuf[d + x] - crBuf[u + x]) * 0.5;
      const bgx = (blurY[u + x + 1] - blurY[u + x - 1] + 2 * (blurY[m + x + 1] - blurY[m + x - 1]) + blurY[d + x + 1] - blurY[d + x - 1]) * 0.25;
      const bgy = (blurY[d + x - 1] + 2 * blurY[d + x] + blurY[d + x + 1] - blurY[u + x - 1] - 2 * blurY[u + x] - blurY[u + x + 1]) * 0.25;
      const lap = yBuf[u + x] + yBuf[d + x] + yBuf[m + x - 1] + yBuf[m + x + 1] - 4 * yBuf[m + x], yv = yBuf[m + x];
      t.cnt++;
      t.g2 += gx * gx + gy * gy + 0.20 * (cgx * cgx + cgy * cgy + rgx * rgx + rgy * rgy);
      t.bg2 += bgx * bgx + bgy * bgy;
      t.lap += lap; t.lap2 += lap * lap; t.ySum += yv; t.y2Sum += yv * yv;
    }
  }

  const evalTiles = [], tileSharp = new Float64Array(64);
  let centerSum = 0, centerN = 0, outerMax = 0, topSnr = 0;
  for (let i = 0; i < 64; i++) {
    const t = tiles[i]; if (!t.cnt) continue;
    const inv = 1 / t.cnt, rmsOrig = Math.sqrt(t.g2 * inv), rmsBlur = Math.sqrt(t.bg2 * inv);
    const rmsD = Math.max(0, rmsOrig - nGrad), rmsBD = Math.max(0, rmsBlur - nGrad * 0.5);
    const ym = t.ySum * inv, yVar = Math.max(0, t.y2Sum * inv - ym * ym);
    const lm = t.lap * inv, lapVarD = Math.max(0, t.lap2 * inv - lm * lm - nLap);
    if (!(rmsBlur >= structThresh || (rmsD >= structThresh * 1.1 && Math.sqrt(yVar) >= Math.max(0.015, noiseDirect * 2.5)))) continue;
    const reblurRatio = rmsD > 1e-6 ? cl((rmsD - rmsBD) / (rmsD + 1e-6), 0, 1) : 0;
    const reblurScore = cl((reblurRatio / 0.56) * 100, 0, 100);
    const lapScore = cl(100 * (1 - Math.exp(-(lapVarD / (yVar + 0.0025)) / 0.16)), 0, 100);
    const sc = cl(0.68 * reblurScore + 0.32 * lapScore, 0, 100);
    const tx = i % 8, ty = (i / 8) | 0, isCenter = tx >= 2 && tx <= 5 && ty >= 2 && ty <= 5;
    const snr = rmsD / Math.max(0.004, noiseDirect);
    tileSharp[i] = sc; evalTiles.push({ sc, isCenter, snr });
    if (snr > topSnr) topSnr = snr;
    if (isCenter) { centerSum += sc; centerN++; } else if (sc > outerMax) outerMax = sc;
  }

  const evalFrac = evalTiles.length / 64;
  let starBoost = 0;
  if (p50 < 0.18 && evalFrac < 0.15) {
    let stars = 0, tight = 0;
    const thr = Math.max(0.14, p50 + Math.max(0.10, noiseDirect * 6));
    for (let y = 2; y < h - 2; y++) {
      for (let x = 2; x < w - 2; x++) {
        const v = yBuf[y * w + x]; if (v < thr) continue;
        if (v >= yBuf[y * w + x - 1] && v >= yBuf[y * w + x + 1] && v >= yBuf[(y - 1) * w + x] && v >= yBuf[(y + 1) * w + x]) {
          const ring = 0.25 * (yBuf[(y - 2) * w + x] + yBuf[(y + 2) * w + x] + yBuf[y * w + x - 2] + yBuf[y * w + x + 2]);
          if (v - ring > 0.08) { stars++; if (ring < v * 0.45) tight++; }
        }
      }
    }
    if (stars >= 8) starBoost = cl((tight / stars) * 85, 0, 85);
  }

  let sharpness = 0, subjectSharpness = 0, globalSharpness = 0, bokehFraction = 0;
  let focusConfidence = ss(0.02, 0.20, evalFrac) * ss(1.4, 4.0, topSnr);
  if (evalTiles.length) {
    evalTiles.sort((a, b) => b.sc - a.sc);
    const k = cl(Math.ceil(evalTiles.length * 0.25), 1, 8);
    subjectSharpness = evalTiles.slice(0, k).reduce((s, t) => s + t.sc, 0) / k;
    globalSharpness = evalTiles.reduce((s, t) => s + t.sc, 0) / evalTiles.length;
    const peak = evalTiles[0].sc, peakGate = cl((peak - 30) / 20, 0, 1);
    bokehFraction = peakGate * (evalTiles.filter((t) => t.sc < Math.min(32, peak * 0.38)).length / evalTiles.length);
    const sw = 0.55 + 0.30 * cl(bokehFraction / 0.35, 0, 1);
    sharpness = cl(sw * subjectSharpness + (1 - sw) * globalSharpness, 0, 100);
  }
  if (starBoost > sharpness) { sharpness = starBoost; subjectSharpness = Math.max(subjectSharpness, starBoost); focusConfidence = Math.max(focusConfidence, 0.72); }
  const motionBlur = computeMotionBlur4Axis(yBuf, blurY, w, h, noiseDirect, contrastSpan);
  const centerSharpness = centerN ? centerSum / centerN : 0;
  const backFocusSuspect = centerN >= 2 && centerSharpness < 38 && outerMax >= 65 && (outerMax - centerSharpness) >= 28;
  const blurriness = cl(100 - sharpness, 0, 100);
  const verdict = focusConfidence < 0.30 ? 'unscoreable'
    : motionBlur >= 55 && sharpness < 55 ? 'motion-blurred'
      : sharpness >= 65 ? 'sharp' : sharpness >= 45 ? 'acceptable' : sharpness >= 28 ? 'soft' : 'blurry';
  return {
    sharpness, subjectSharpness, globalSharpness, blurriness, focusConfidence, evaluableTileFraction: evalFrac,
    motionBlur, bokehFraction, hasShallowDof: bokehFraction >= 0.35 && subjectSharpness >= 55 && evalFrac >= 0.12,
    centerSharpness, backFocusSuspect, verdict, tileSharp, noiseDirect,
  };
}

export function computeExposureV31(bgr, w, h, lHist, tileSharp, p02, p25, p50, p90, p95, p98, p99) {
  const n = w * h;
  if (!n) return { blown: 0, chHi: 0, satClip: 0, specGlint: 0, crushed: 0, chLo: 0, drStops: 0, headroomStops: 0, globalEv: 0, subjectEv: 0, subjectVsBgEv: 0, subjectBlown: 0, upperSkyBlownPct: 0, wallRatio: 0, verdict: 'well-exposed' };
  let chHi = 0, satClip = 0, crushed = 0, chLo = 0, sumLogLin = 0, upperBlown = 0, upperCnt = 0;
  const tileLin = new Float64Array(64), tileBlown = new Float64Array(64), tileCnt = new Uint32Array(64);
  const ds = Math.min(1, 320 / Math.max(w, h)), gw = Math.max(1, Math.round(w * ds)), gh = Math.max(1, Math.round(h * ds));
  const blownGrid = new Uint8Array(gw * gh), upperY = Math.max(1, Math.ceil(h * 0.40));

  for (let y = 0; y < h; y++) {
    const ty = Math.min(7, ((y * 8) / h) | 0) * 8, gy = Math.min(gh - 1, ((y * gh) / h) | 0) * gw, isUpper = y < upperY;
    for (let x = 0; x < w; x++) {
      const i = y * w + x, p = i * 3, r = bgr[p + 2], g = bgr[p + 1], b = bgr[p];
      const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
      const lLin = 0.2126 * SRGB_TO_LIN[r] + 0.7152 * SRGB_TO_LIN[g] + 0.0722 * SRGB_TO_LIN[b];
      sumLogLin += Math.log(Math.max(lLin, LINEAR_FLOOR));
      if (mx >= 252) chHi++;
      if (mx >= 254 && mn < 230) satClip++;
      if (mn <= 3) chLo++;
      if (mx <= 8 && (2126 * r + 7152 * g + 722 * b) <= 50000) crushed++;
      const isBlown = r >= 254 && g >= 254 && b >= 254;
      if (isUpper) { upperCnt++; if (isBlown) upperBlown++; }
      const ti = ty + Math.min(7, ((x * 8) / w) | 0);
      tileCnt[ti]++; tileLin[ti] += lLin;
      if (isBlown) { tileBlown[ti]++; blownGrid[gy + Math.min(gw - 1, ((x * gw) / w) | 0)] = 1; }
    }
  }
  const vis = new Uint8Array(gw * gh), minArea = Math.max(4, Math.ceil(gw * gh * 0.004)), q = new Int32Array(gw * gh);
  let blownPx = 0, specPx = 0;
  for (let idx = 0; idx < gw * gh; idx++) {
    if (!blownGrid[idx] || vis[idx]) continue;
    let head = 0, tail = 0; q[tail++] = idx; vis[idx] = 1;
    while (head < tail) {
      const cur = q[head++], cy = (cur / gw) | 0, cx = cur - cy * gw;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = cy + dy; if (ny < 0 || ny >= gh) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = cx + dx; if (nx < 0 || nx >= gw) continue;
          const ni = ny * gw + nx;
          if (blownGrid[ni] && !vis[ni]) { vis[ni] = 1; q[tail++] = ni; }
        }
      }
    }
    if (tail >= minArea) blownPx += tail; else specPx += tail;
  }
  const blown = (blownPx * 100) / (gw * gh), specGlint = (specPx * 100) / (gw * gh), invN = 100 / n;
  const chHiPct = chHi * invN, satClipPct = satClip * invN, crushedPct = crushed * invN, chLoPct = chLo * invN;
  const upperSkyBlownPct = (upperBlown * 100) / Math.max(1, upperCnt);
  const y02 = SRGB_TO_LIN[cl(Math.round(p02 * 255), 0, 255)], y98 = SRGB_TO_LIN[cl(Math.round(p98 * 255), 0, 255)];
  const drStops = Math.max(0, Math.log2((y98 + LINEAR_FLOOR) / (y02 + LINEAR_FLOOR)));
  const headroomStops = Math.max(0, Math.log2(1 / Math.max(y98, 0.001)));
  const globalEv = Math.log2(Math.exp(sumLogLin / n) / 0.18);

  let hiTop = lHist[254] + lHist[255], hiBand = 0;
  for (let b = 240; b <= 255; b++) hiBand += lHist[b];
  const wallRatio = hiTop / Math.max(1, hiBand), peakSharp = Math.max(20, ...tileSharp);
  let subW = 0, subLin = 0, subBlown = 0, bgW = 0, bgLin = 0;
  for (let i = 0; i < 64; i++) {
    if (!tileCnt[i]) continue;
    const tx = i % 8, ty = (i / 8) | 0, cw = tx >= 2 && tx <= 5 && ty >= 2 && ty <= 5 ? 1.5 : 0.7;
    const wSub = (0.25 + 0.75 * (tileSharp[i] / peakSharp)) * cw * (ty < 2 && tileSharp[i] < 18 ? 0.5 : 1.0);
    const meanL = tileLin[i] / tileCnt[i], bPct = (tileBlown[i] * 100) / tileCnt[i];
    subW += wSub; subLin += wSub * meanL; subBlown += wSub * bPct;
    const wBg = 1.6 - Math.min(1.4, wSub);
    if (wBg > 0) { bgW += wBg; bgLin += wBg * meanL; }
  }
  const subjectEv = Math.log2(Math.max(subLin / Math.max(1e-9, subW), LINEAR_FLOOR) / 0.18);
  const bgEv = Math.log2(Math.max(bgLin / Math.max(1e-9, bgW), LINEAR_FLOOR) / 0.18);
  const subjectVsBgEv = subjectEv - bgEv, subjectBlown = subBlown / Math.max(1e-9, subW);

  let verdict = 'well-exposed';
  if ((p98 < 0.35 && p50 < 0.18 && subjectEv < -1.5) || (crushedPct > 90 && p99 < 0.25)) verdict = 'underexposed';
  else if (subjectBlown < 4 && subjectEv >= -1.0 && subjectEv <= 1.2 && blown >= 10 && blown < 35) verdict = 'blown-background-only';
  else if (subjectBlown >= 12 || (blown >= 15 && wallRatio >= 0.40)) verdict = 'overexposed';
  else if (crushedPct > 25 && (subjectEv >= -1.2 || (p99 >= 0.55 && drStops >= 5.5))) verdict = (p95 >= 0.78 && p90 - p25 > 0.55) ? 'silhouette' : 'intentional-low-key';
  else if (p50 > 0.65 && wallRatio < 0.35 && blown < 12) verdict = 'intentional-high-key';
  else if (subjectEv < -1.6 && subjectVsBgEv < -1.5) verdict = 'underexposed-subject';
  else if (blown >= 10 && subjectBlown < 4 && subjectEv >= -1.0 && subjectEv <= 1.2) verdict = 'blown-background-only';
  return { blown, chHi: chHiPct, satClip: satClipPct, specGlint, crushed: crushedPct, chLo: chLoPct, drStops, headroomStops, globalEv, subjectEv, subjectVsBgEv, subjectBlown, upperSkyBlownPct, wallRatio, verdict };
}

export function computeFingerprintV31(bgr, w, h) {
  const gH = new Float64Array(72), gV = new Float64Array(72), chroma = Array.from({ length: 16 }, () => [0, 0]);
  let minL = 255, maxL = 0, sumL = 0, sumL2 = 0;
  const gridMean = (gx, gy, nx, ny) => {
    const y0 = Math.min(h - 1, ((gy * h) / ny) | 0), y1 = Math.min(h, Math.max(y0 + 1, (((gy + 1) * h) / ny) | 0));
    const x0 = Math.min(w - 1, ((gx * w) / nx) | 0), x1 = Math.min(w, Math.max(x0 + 1, (((gx + 1) * w) / nx) | 0));
    let s = 0, c = 0;
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { const o = (y * w + x) * 3; s += 0.2126 * bgr[o + 2] + 0.7152 * bgr[o + 1] + 0.0722 * bgr[o]; c++; }
    return s / Math.max(1, c);
  };
  for (let gy = 0; gy < 8; gy++) for (let gx = 0; gx < 9; gx++) {
    const m = gridMean(gx, gy, 9, 8); gH[gy * 9 + gx] = m;
    if (m < minL) minL = m; if (m > maxL) maxL = m; sumL += m; sumL2 += m * m;
  }
  for (let gy = 0; gy < 9; gy++) for (let gx = 0; gx < 8; gx++) gV[gy * 8 + gx] = gridMean(gx, gy, 8, 9);
  for (let cy = 0; cy < 4; cy++) {
    const y0 = ((cy * h) / 4) | 0, y1 = Math.max(y0 + 1, (((cy + 1) * h) / 4) | 0);
    for (let cx = 0; cx < 4; cx++) {
      const x0 = ((cx * w) / 4) | 0, x1 = Math.max(x0 + 1, (((cx + 1) * w) / 4) | 0);
      let cb = 0, cr = 0, c = 0;
      for (let y = y0; y < y1; y += 2) for (let x = x0; x < x1; x += 2) {
        const o = (y * w + x) * 3, r = bgr[o + 2] * INV255, g = bgr[o + 1] * INV255, b = bgr[o] * INV255;
        const yv = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        cb += (b - yv) * 0.5389; cr += (r - yv) * 0.6350; c++;
      }
      chroma[cy * 4 + cx] = [cb / Math.max(1, c), cr / Math.max(1, c)];
    }
  }
  const dead = Math.max(2.5, 0.015 * (maxL - minL));
  let hHash = 0n, vHash = 0n, hMask = 0n, vMask = 0n, active = 0;
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) {
    const bit = 1n << BigInt(y * 8 + x);
    const dh = gH[y * 9 + x + 1] - gH[y * 9 + x]; if (dh > 0) hHash |= bit; if (Math.abs(dh) >= dead) { hMask |= bit; active++; }
    const dv = gV[(y + 1) * 8 + x] - gV[y * 8 + x]; if (dv > 0) vHash |= bit; if (Math.abs(dv) >= dead) { vMask |= bit; active++; }
  }
  const lumaStd = Math.sqrt(Math.max(0, sumL2 / 72 - (sumL / 72) ** 2)), activeFraction = active / 128;
  return { hHash, vHash, hMask, vMask, lumaStd, activeFraction, lowEntropy: activeFraction < 0.25 || lumaStd < 8, chroma, aspect: w / Math.max(1, h) };
}

function popcnt64(x) { let c = 0; while (x > 0n) { x &= x - 1n; c++; } return c; }
export function fpHamming(a, b) {
  const mh = a.hMask & b.hMask, mv = a.vMask & b.vMask;
  const activeH = popcnt64(mh), activeV = popcnt64(mv), active = activeH + activeV;
  if (active < 16) return 64;
  const diffH = popcnt64((a.hHash ^ b.hHash) & mh), diffV = popcnt64((a.vHash ^ b.vHash) & mv);
  let rate = activeH > 0 && activeV > 0
    ? 0.55 * (diffH / activeH) + 0.45 * (diffV / activeV)
    : (activeH > 0 ? diffH / activeH : diffV / activeV);
  if (activeH < 10 && activeV >= 20) rate = Math.min(1, rate + 0.18);
  return Math.min(64, Math.round(rate * 64));
}
function fpChroma(a, b) {
  let s = 0;
  for (let i = 0; i < 16; i++) s += Math.hypot(a.chroma[i][0] - b.chroma[i][0], a.chroma[i][1] - b.chroma[i][1]);
  return s / 16;
}

export function clusterSimilarV31(rows) {
  const n = rows.length, edges = [];
  const canPair = (i, j, diam) => {
    const a = rows[i], b = rows[j];
    if (a.fp.lowEntropy || b.fp.lowEntropy) return null;
    if (Math.max(a.fp.aspect, b.fp.aspect) / Math.max(1e-6, Math.min(a.fp.aspect, b.fp.aspect)) > 1.25) return null;
    const h = fpHamming(a.fp, b.fp), ch = fpChroma(a.fp, b.fp);
    if (h <= 3 && ch <= 0.07) return { h, ch, dup: true };
    if (h <= diam && ch <= 0.14) {
      if (a.captureEpoch != null && b.captureEpoch != null && Math.abs(a.captureEpoch - b.captureEpoch) <= 60) return { h, ch, dup: false };
      if (a.captureEpoch == null && b.captureEpoch == null && h <= 6 && ch <= 0.09) return { h, ch, dup: false };
    }
    return null;
  };
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
    const m = canPair(i, j, 10);
    if (m) edges.push([i, j, m.h + m.ch * 20, m.h]);
  }
  edges.sort((x, y) => x[2] - y[2]);
  const clusters = Array.from({ length: n }, (_, i) => [i]), owner = Array.from({ length: n }, (_, i) => i);
  for (const [u, v] of edges) {
    const ca = owner[u], cb = owner[v]; if (ca === cb) continue;
    const A = clusters[ca], B = clusters[cb];
    let ok = true, minT = Infinity, maxT = -Infinity;
    for (const x of [...A, ...B]) if (rows[x].captureEpoch != null) { minT = Math.min(minT, rows[x].captureEpoch); maxT = Math.max(maxT, rows[x].captureEpoch); }
    for (const x of A) for (const y of B) {
      const m = canPair(x, y, 12);
      if (!m || (!m.dup && Number.isFinite(minT) && maxT - minT > 180)) { ok = false; break; }
    }
    if (!ok) continue;
    for (const y of B) { A.push(y); owner[y] = ca; }
    clusters[cb] = [];
  }
  const groups = [];
  for (const idxs of clusters) {
    if (idxs.length < 2) continue;
    let mh = 0;
    for (let a = 0; a < idxs.length; a++) for (let b = a + 1; b < idxs.length; b++) mh = Math.max(mh, fpHamming(rows[idxs[a]].fp, rows[idxs[b]].fp));
    const maxS = Math.max(1, ...idxs.map((i) => rows[i].sharpness));
    const minO = Math.min(...idxs.map((i) => rows[i].overexposed)), minU = Math.min(...idxs.map((i) => rows[i].underexposed)), minN = Math.min(...idxs.map((i) => rows[i].noiseLevel));
    let best = idxs[0], bestScore = -Infinity;
    for (const i of idxs) {
      const r = rows[i], isRaw = r.fileName.toLowerCase().endsWith('.cr3');
      const sc = 0.55 * (r.sharpness / maxS) + 0.25 * (1 - Math.min(1, (r.overexposed - minO) / 20)) + 0.10 * (1 - Math.min(1, (r.underexposed - minU) / 35)) + 0.10 * (1 - Math.min(1, (r.noiseLevel - minN) / 100)) + (isRaw ? 0.08 : 0);
      if (sc > bestScore) { bestScore = sc; best = i; }
    }
    groups.push({ kind: mh <= 3 ? 'Duplicate' : 'Burst', maxHamming: mh, similarityPct: Math.round(((64 - mh) / 64) * 100), winnerId: rows[best].id, memberIndices: idxs });
  }
  groups.sort((a, b) => b.memberIndices.length - a.memberIndices.length || a.maxHamming - b.maxHamming);
  return groups.map((g, i) => ({ ...g, id: `sim-${i + 1}` }));
}

export function computeAutoAdjustV31(m, samples) {
  let bnrC = 0, skyC = 0, folC = 0, skinC = 0, neuC = 0, hiSrc = 0;
  let linR = 0, linG = 0, linB = 0, linN = 0, neuR = 0, neuG = 0, neuB = 0;
  for (const [r, g, b] of samples) {
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b, mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
    if (mx >= 0.99) hiSrc++;
    if (lum > 0.72 && d < 0.18) bnrC++;
    const isSky = mx > 0.38 && b > r * 1.18 && b > g * 1.04, isFol = mx > 0.15 && g > r * 1.12 && g > b * 1.12;
    if (isSky) skyC++; if (isFol) folC++;
    const cb = 128 - 43.028 * r - 84.972 * g + 128 * b, cr = 128 + 128 * r - 107.185 * g - 20.815 * b;
    if (lum >= 0.08 && lum <= 0.92 && cb >= 77 && cb <= 127 && cr >= 133 && cr <= 173) skinC++;
    if (d < 0.16 && lum > 0.08 && lum < 0.90) { neuR += r; neuG += g; neuB += b; neuC++; }
    if (!isSky && !isFol && lum > 0.04 && lum < 0.94) { linR += r ** 2.2; linG += g ** 2.2; linB += b ** 2.2; linN++; }
  }
  const n = Math.max(1, samples.length), bnr = bnrC / n, skyR = skyC / n, folR = folC / n, skinF = skinC / n, neuF = neuC / n, srcClip = hiSrc / n;
  const highKeyConf = ss(0.28, 0.55, bnr) * ss(0.60, 0.74, m.p50) * (1 - ss(0.14, 0.28, srcClip));
  const skinConf = ss(0.03, 0.15, skinF), wbConf = 0.65 * (0.30 + 0.70 * ss(0.02, 0.18, neuF));
  const ir = linN ? (linR / linN) ** (1 / 2.2) : m.illum[0], ig = linN ? (linG / linN) ** (1 / 2.2) : m.illum[1], ib = linN ? (linB / linN) ** (1 / 2.2) : m.illum[2];
  const rb = 0.5 * (ir + ib);
  let temp = m.scene === 'Monochrome' ? 0 : rc(((ib - ir) / Math.max(0.05, ir + ib)) * 125 * wbConf, -40, 40);
  let tint = m.scene === 'Monochrome' ? 0 : rc(((ig - rb) / Math.max(0.05, ig + rb)) * 135 * wbConf, -30, 30);
  if (m.scene !== 'Monochrome') {
    if (m.scene === 'Golden Hour' || (ir > ib * 1.30)) temp = Math.max(-15, temp);
    if (skyR > 0.25) temp = Math.min(10, temp);
    if (highKeyConf > 0.35) temp = Math.min(8, temp);
    const neuGreen = neuF >= 0.08 && (neuG / neuC) > 0.5 * ((neuR + neuB) / neuC) * 1.05;
    if (folR > 0.25 && !neuGreen) tint = Math.min(8, tint);
    if (skinConf > 0.4) tint = cl(tint, -12, 12);
  }
  const sp = m.p95 - m.p05, ns = m.estNoise, effScene = highKeyConf > 0.35 ? 'HighKey' : m.scene;
  let [exp, con, hi, sh, wh, bl, dh] = effScene === 'HighKey'
    ? [rs(cl(((0.48 + 0.28 * highKeyConf) - m.p50) * 1.2, -0.20, 0.25)), rc((0.55 - sp) * 20, -6, 12), rc(-Math.max(0, m.p95 - 0.88) * 140, -18, 0), rc(Math.max(0, 0.14 - m.p05) * 100, 0, 16), rc((0.96 - m.p99) * 60, -10, 10), rc(-Math.max(0, m.p01 - 0.04) * 60, -10, 0), 0]
    : effScene === 'Night Scene'
      ? [rs(cl((Math.min(0.22, m.p50 + 0.06) - m.p50) * 1.4, -0.25, 0.25)), rc((0.50 - sp) * 20, -5, 10), m.p95 > 0.65 ? -28 : 0, rc(22 * (1 - cl((ns - 0.015) * 14, 0, 0.72)), 4, 22), rc(Math.max(0, 0.80 - m.p99) * 30, 0, 8), rc(-Math.max(0, m.p01 - 0.05) * 60, -10, 0), 0]
      : effScene === 'Backlit'
        ? [rs(cl((0.40 - m.p50) * 1.1, -0.35, 0.45)), rc((0.84 - sp) * 40, -10, 8), rc(-(35 + Math.max(0, m.p95 - 0.82) * 170), -65, -35), rc(22 + Math.max(0, 0.24 - m.p25) * 100, 14, 42), rc((0.92 - m.p99) * 90, -25, 10), rc(-(m.p01 - 0.03) * 120, -15, 12), ns < 0.028 ? 4 : 0]
        : effScene === 'Overcast'
          ? [rs(cl((0.46 - m.p50) * 1.8, -0.80, 0.90)), rc(16 + Math.max(0, 0.48 - sp) * 45, 16, 28), rc(-Math.max(0, m.p95 - 0.80) * 150, -30, 0), rc(Math.max(0, 0.18 - m.p05) * 120, 0, 24), rc((0.92 - m.p99) * 90, -15, 32), rc(-(m.p01 - 0.04) * 150, -35, 15), ns < 0.028 ? rc(8 + Math.max(0, 0.48 - sp) * 22, 8, 14) : 0]
          : effScene === 'Balanced'
            ? [rs(cl((0.48 - m.p50) * 0.65, -0.15, 0.15)), rc((0.76 - sp) * 28, -8, 8), rc(-Math.max(0, m.p95 - 0.86) * 100, -12, 0), rc(Math.max(0, 0.10 - m.p05) * 120, 0, 12), rc((0.94 - m.p99) * 50, -8, 10), rc(-(m.p01 - 0.03) * 80, -10, 8), 0]
            : effScene === 'Golden Hour'
              ? [rs(cl((0.44 - m.p50) * 1.4, -0.60, 0.65)), rc((0.72 - sp) * 45, -10, 22), rc(-Math.max(0, m.p95 - 0.78) * 200, -55, 0), rc(Math.max(0, 0.16 - m.p05) * 190, 0, 38), rc((0.93 - m.p99) * 100, -20, 25), rc(-(m.p01 - 0.03) * 140, -25, 15), ns < 0.028 && sp < 0.65 ? 4 : 0]
              : [rs(cl((0.48 - m.p50) * 1.9, -1.35, 1.35)), rc((0.72 - sp) * 55, -15, 28), m.p95 > 0.78 ? rc(-(m.p95 - 0.78) * 220, -65, 0) : rc(Math.max(0, 0.62 - m.p95) * 65, 0, 20), m.p05 < 0.16 ? rc((0.16 - m.p05) * 220, 0, 50) : rc(-Math.max(0, m.p05 - 0.32) * 90, -20, 0), rc((0.93 - m.p99) * 110, -25, 35), rc(-(m.p01 - 0.04) * 160, -40, 20), ns < 0.028 && sp < 0.65 ? 5 : 0];

  let vib = m.scene === 'Monochrome' ? 0 : rc((0.44 - m.meanSat * 0.01) * 55, 0, 26);
  const skyG = ss(0.08, 0.30, skyR);
  dh = Math.round(dh * (1 - 0.5 * skyG)); if (skyG > 0.4) dh = Math.min(dh, 8);
  if (vib > 0) vib = Math.round(vib * (1 - 0.25 * skyG) * (1 - 0.45 * skinConf));
  let clarity = (effScene === 'Night Scene' || ns > 0.030) ? (dh = 0, 0) : rc((1 - ns * 28) * (effScene === 'Overcast' ? 14 : 8), 0, 14);
  if (skinConf > 0.4) { clarity = Math.min(clarity, 3); dh = 0; }
  if (sh > 0 && effScene !== 'Night Scene') sh = Math.round(sh * (1 - cl((ns - 0.015) * 14, 0, 0.72)));
  const damp = 1 - 0.65 * ss(0.30, 0.42, m.p50) * (1 - ss(0.56, 0.68, m.p50)) * ss(0.64, 0.74, sp) * (1 - ss(0.95, 0.99, m.p98));
  exp = rs(exp * damp); con = Math.round(con * damp); hi = Math.round(hi * damp); sh = Math.round(sh * damp);
  vib = Math.round(vib * damp); clarity = Math.round(clarity * damp); dh = Math.round(dh * damp);

  const tN = temp * 0.01, gN = tint * 0.01, wb = [1 + tN * 0.25 + gN * 0.05, 1 - gN * 0.2, 1 - tN * 0.25 + gN * 0.05];
  for (let it = 0; it < 30; it++) {
    let chClip = 0, lumClip = 0;
    const eg = 2 ** (exp / 2.2), sl = 1 + con / 200;
    for (let si = 0; si < samples.length; si += 2) {
      let [r, g, b] = samples[si];
      r *= wb[0] * eg; g *= wb[1] * eg; b *= wb[2] * eg;
      const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      const gain = (2 ** ((hi / 100) * 0.85 * ss(0.38, 1.15, y))) * (2 ** ((sh / 100) * 0.85 * (1 - ss(0.0, 0.55, y)))) * (1 + (wh / 100) * 0.35 * ss(0.55, 1.1, y));
      const shld = (v) => (v <= 0.78 ? Math.max(0, v) : 0.78 + (0.22 * (v - 0.78)) / (0.22 + (v - 0.78)));
      r = shld(con ? (r * gain - 0.5) * sl + 0.5 : r * gain); g = shld(con ? (g * gain - 0.5) * sl + 0.5 : g * gain); b = shld(con ? (b * gain - 0.5) * sl + 0.5 : b * gain);
      if (Math.max(r, g, b) >= 0.99) chClip++;
      if (0.2126 * r + 0.7152 * g + 0.0722 * b >= 0.985) lumClip++;
    }
    const tot = Math.max(1, Math.ceil(samples.length / 2));
    if (chClip / tot <= srcClip + 0.012) break;
    if ((chClip - lumClip) / tot > 0.008 && (dh > 0 || vib > 0)) { dh = Math.max(0, dh - 3); vib = Math.max(0, vib - 4); }
    else if (wh > -50) wh -= 5; else if (hi > -80) hi -= 6; else if (exp > -1.5) exp = rs(exp - 0.05); else break;
  }
  const edits = { temperature: temp, tint, exposure: Number(exp.toFixed(2)), contrast: con, highlights: hi, shadows: sh, whites: wh, blacks: bl, vibrance: vib, clarity, dehaze: dh };
  const autoDelta = Math.abs(exp) * 35 + Math.abs(temp) + Math.abs(tint) + Math.abs(con) * 0.7 + (Math.abs(hi) + Math.abs(sh)) * 0.5 + (Math.abs(wh) + Math.abs(bl)) * 0.4 + Math.abs(vib) * 0.5 + Math.abs(clarity) * 0.6 + Math.abs(dh) * 0.8;
  return { edits, autoDelta, effectiveScene: effScene };
}

export function applyAutoEditsV2Bgr(src, e) {
  const out = Buffer.allocUnsafe(src.length);
  const t = e.temperature * 0.01, gS = e.tint * 0.01, expG = 2 ** (e.exposure / 2.2), sl = 1 + e.contrast / 200;
  const wbR = 1 + t * 0.25 + gS * 0.05, wbG = 1 - gS * 0.2, wbB = 1 - t * 0.25 + gS * 0.05;
  const vB = e.vibrance * 0.01, dh = e.dehaze * 0.01;
  const shld = (v) => (v <= 0.78 ? cl(v, 0, 1) : 0.78 + (0.22 * (v - 0.78)) / (0.22 + (v - 0.78)));
  for (let i = 0; i < src.length; i += 3) {
    let r = src[i + 2] * INV255 * wbR * expG, g = src[i + 1] * INV255 * wbG * expG, b = src[i] * INV255 * wbB * expG;
    const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const gain = (2 ** ((e.highlights / 100) * 0.85 * ss(0.38, 1.15, y))) * (2 ** ((e.shadows / 100) * 0.85 * (1 - ss(0.0, 0.55, y)))) * (1 + (e.whites / 100) * 0.35 * ss(0.55, 1.1, y));
    const blOff = (e.blacks / 100) * 0.12 * (1 - ss(0.0, 0.40, y));
    r = shld(e.contrast ? (r * gain + blOff - 0.5) * sl + 0.5 : r * gain + blOff);
    g = shld(e.contrast ? (g * gain + blOff - 0.5) * sl + 0.5 : g * gain + blOff);
    b = shld(e.contrast ? (b * gain + blOff - 0.5) * sl + 0.5 : b * gain + blOff);
    if (vB) { const vs = 1 + vB * (1 - (Math.max(r, g, b) - Math.min(r, g, b))), l2 = 0.2126 * r + 0.7152 * g + 0.0722 * b; r = cl(l2 + (r - l2) * vs, 0, 1); g = cl(l2 + (g - l2) * vs, 0, 1); b = cl(l2 + (b - l2) * vs, 0, 1); }
    if (dh) { const sub = dh * 0.14 * (1 - Math.min(r, g, b)), dg = 1 + dh * 0.28, dl = dh * 0.04; r = cl((r - sub) * dg + dl, 0, 1); g = cl((g - sub) * dg + dl, 0, 1); b = cl((b - sub) * dg + dl, 0, 1); }
    out[i + 2] = Math.round(r * 255); out[i + 1] = Math.round(g * 255); out[i] = Math.round(b * 255);
  }
  return out;
}

export function analyzeBgrV31(bgr, w, h) {
  const pxCnt = w * h, lHist = new Uint32Array(256);
  let sumLum = 0;
  for (let i = 0, p = 0; i < pxCnt; i++, p += 3) {
    const l = (0.2126 * bgr[p + 2] + 0.7152 * bgr[p + 1] + 0.0722 * bgr[p]) * INV255;
    sumLum += l; lHist[cl(Math.floor(l * 255 + 0.5), 0, 255)]++;
  }
  const sx = Math.max(1, Math.ceil(w / 160)), sy = Math.max(1, Math.ceil(h / 120));
  const aw = Math.max(1, Math.ceil(w / sx)), ah = Math.max(1, Math.ceil(h / sy)), total = aw * ah, stride = total > 4800 ? 4 : 1;
  const satBins = new Uint32Array(256), samples = [];
  let sumSat = 0, hiG = 0, warmC = 0, daySkyC = 0, sunlitFolC = 0, idx = 0;
  const sum6 = [0, 0, 0];
  for (let ay = 0; ay < ah; ay++) {
    const row = Math.min(ay * sy, h - 1) * w;
    for (let ax = 0; ax < aw; ax++, idx++) {
      const o = (row + Math.min(ax * sx, w - 1)) * 3;
      const r = bgr[o + 2] * INV255, g = bgr[o + 1] * INV255, b = bgr[o] * INV255;
      const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      if (idx % stride === 0) samples.push([r, g, b]);
      const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
      if (mx >= 0.99) hiG++;
      if (lum > 0.38 && b > r * 1.14 && b > g * 1.02) daySkyC++;
      if (lum > 0.18 && g > r * 1.08 && g > b * 1.15) sunlitFolC++;
      let sat = 0;
      if (d > 1e-6) {
        sat = d / Math.max(1e-6, 1 - Math.abs(mx + mn - 1));
        const hDeg = 60 * (r >= g && r >= b ? (g - b) / d + (g < b ? 6 : 0) : g >= b ? (b - r) / d + 2 : (r - g) / d + 4);
        if (hDeg >= 10 && hDeg <= 55 && sat > 0.25) warmC++;
      }
      sumSat += sat; satBins[cl(Math.floor(sat * 255 + 0.5), 0, 255)]++;
      sum6[0] += r ** 6; sum6[1] += g ** 6; sum6[2] += b ** 6;
    }
  }
  const [p01, p02, p05, p25, p50, p75, p90, p95, p98, p99] = [0.01, 0.02, 0.05, 0.25, 0.50, 0.75, 0.90, 0.95, 0.98, 0.99].map((f) => binPct(lHist, pxCnt, f));
  const sp = p95 - p05;
  const focus = computeFocusV31(bgr, w, h, p50, sp);
  const exposure = computeExposureV31(bgr, w, h, lHist, focus.tileSharp, p02, p25, p50, p90, p95, p98, p99);
  const illum = sum6.map((v) => (v / total) ** (1 / 6));
  const estNoise = focus.noiseDirect, noiseLevel = cl(100 * (1 - Math.exp(-estNoise / 0.05)), 0, 100);
  const p90Sat = binPct(satBins, total, 0.90), hiR = hiG / total, warmFrac = warmC / total;
  const daylightSkyRatio = daySkyC / total, sunlitFoliageRatio = sunlitFolC / total;
  const daylightCanopy = daylightSkyRatio >= 0.05 || (sunlitFoliageRatio >= 0.08 && p95 >= 0.80);
  let scene = 'Auto Enhanced';
  if (p90Sat < 0.06) scene = 'Monochrome';
  else if (p50 < 0.22 && p75 < 0.36 && daylightCanopy) scene = 'Backlit';
  else if (p50 < 0.22 && (p95 < 0.72 || p75 < 0.36)) scene = 'Night Scene';
  else if (warmFrac > 0.22 && illum[0] > illum[2] * 1.15 && p50 >= 0.18) scene = 'Golden Hour';
  else if (sp > 0.76 && p25 < 0.24 && p75 > 0.42 && (p95 > 0.86 || hiR > 0.025)) scene = 'Backlit';
  else if (sp < 0.48) scene = 'Overcast';
  else if (p50 >= 0.36 && p50 <= 0.60 && p05 >= 0.04 && p05 <= 0.18 && p95 >= 0.76 && p95 <= 0.94 && hiR < 0.02) scene = 'Balanced';
  const metrics = { p01, p05, p25, p50, p75, p95, p98, p99, estNoise, noiseLevel, illum, warmFrac, daylightSkyRatio, sunlitFoliageRatio, meanSat: cl((sumSat / total) * 100, 0, 100), brightness: cl((sumLum / pxCnt) * 100, 0, 100), scene, focus, exposure, overexposed: exposure.blown, underexposed: exposure.crushed, fp: computeFingerprintV31(bgr, w, h) };
  return { metrics, autoEdits: computeAutoAdjustV31(metrics, samples) };
}
