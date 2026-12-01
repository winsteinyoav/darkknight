#!/usr/bin/env node
// DarkKnight Real-Photo SDK Evaluator & Interactive HTML Scorecard (v0.31.0)
// Zero external npm dependencies. Strictly read-only on source photo directories.
// Mode 1: node scripts/sdk-eval-report.mjs --from-json ./eval_out/eval_metrics.json --out ./eval_out
// Mode 2: node scripts/sdk-eval-report.mjs --dir "C:\path\to\Google Photos" --sample 400 --out ./eval_out

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.cr3']);
const SKIP = new Set(['.darkknight', '.eval_catalog', '.git', 'node_modules']);
const IMMERKAER = Math.sqrt(Math.PI / 2) / 6;
const INV255 = 1 / 255;

function parseArgs(argv) {
  const c = { dir: null, fromJson: null, out: './eval_out', sample: 400, all: false, seed: 42 };
  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i], eq = raw.indexOf('='), k = eq >= 0 ? raw.slice(0, eq) : raw, val = () => (eq >= 0 ? raw.slice(eq + 1) : argv[++i]);
    if (k === '--dir') c.dir = val(); else if (k === '--from-json') c.fromJson = val(); else if (k === '--out') c.out = val();
    else if (k === '--sample') c.sample = Math.max(1, Number.parseInt(val(), 10) || 400); else if (k === '--seed') c.seed = Number.parseInt(val(), 10) || 42;
    else if (k === '--all') c.all = true; else if (!raw.startsWith('--') && !c.dir && !c.fromJson) c.dir = raw;
  }
  if (!c.dir && !c.fromJson) throw new Error('Usage: sdk-eval-report.mjs (--dir <photos> [--sample 400|--all] [--seed 42] | --from-json <metrics.json>) [--out ./eval_out]');
  return c;
}
function walkPhotos(rootDir) {
  const out = [], stack = [rootDir];
  while (stack.length) {
    let ents; try { ents = fs.readdirSync(stack.pop(), { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      const full = path.join(e.parentPath || e.path, e.name);
      if (e.isDirectory()) { if (!SKIP.has(e.name)) stack.push(full); } else if (e.isFile() && EXTS.has(path.extname(e.name).toLowerCase())) out.push(full);
    }
  }
  return out.sort();
}
function roundRobin(lists, cap) {
  const out = [];
  for (let r = 0; out.length < cap; r++) {
    const b = out.length;
    for (const l of lists) if (r < l.length) { out.push(l[r]); if (out.length >= cap) return out; }
    if (out.length === b) break;
  }
  return out;
}
function stratifiedSample(files, limit, seed) {
  if (!limit || files.length <= limit) return files;
  const byDir = new Map(); for (const f of files) { const d = path.dirname(f); if (!byDir.has(d)) byDir.set(d, []); byDir.get(d).push(f); }
  let s = (seed ^ 0x9e3779b9) >>> 0 || 1;
  const nxt = () => { s ^= s << 13; s ^= s >>> 17; s ^= s << 5; return s >>> 0; };
  return roundRobin([...byDir.keys()].sort().map((d) => {
    const a = byDir.get(d).slice().sort();
    for (let i = a.length - 1; i > 0; i--) { const j = nxt() % (i + 1); [a[i], a[j]] = [a[j], a[i]]; }
    return a;
  }), limit);
}
// Marker-aware Canon CR3 embedded JPEG extractor (matches src-tauri/src/imaging/cr3_boxes.rs).
function findEmbeddedJpeg(buf) {
  let soi = -1;
  for (let i = 0; i + 3 < buf.length; i++) if (buf[i] === 0xff && buf[i + 1] === 0xd8 && buf[i + 2] === 0xff && buf[i + 3] >= 0xc0 && buf[i + 3] !== 0xff) { soi = i; break; }
  if (soi < 0) return null;
  for (let pos = soi + 2, end = buf.length; pos + 1 < end; ) {
    if (buf[pos] !== 0xff) { pos++; continue; }
    while (pos < end && buf[pos] === 0xff) pos++;
    if (pos >= end) break;
    const m = buf[pos++];
    if (m === 0xd9) return buf.subarray(soi, pos);
    if (m === 0x00 || m === 0x01 || (m >= 0xd0 && m <= 0xd8)) continue;
    if (pos + 2 > end) break;
    const len = (buf[pos] << 8) | buf[pos + 1]; if (len < 2 || pos + len > end) break;
    pos += len;
    if (m === 0xda) while (pos + 1 < end) {
      if (buf[pos] === 0xff) { const n = buf[pos + 1]; if (n === 0x00 || (n >= 0xd0 && n <= 0xd7)) { pos += 2; continue; } if (n === 0xff) { pos++; continue; } break; }
      pos++;
    }
  }
  for (let i = buf.length - 2; i > soi + 2; i--) if (buf[i] === 0xff && buf[i + 1] === 0xd9) return buf.subarray(soi, i + 2);
  return null;
}

const PS_WORKER = `Add-Type -AssemblyName System.Drawing
$jEnc = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
$jP = New-Object System.Drawing.Imaging.EncoderParameters(1); $jP.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [long]80)
function Fix-O($im) { try { if ($im.PropertyIdList -contains 0x0112) { $o=[BitConverter]::ToUInt16($im.GetPropertyItem(0x0112).Value,0); if($o-eq 3){$im.RotateFlip(2)}elseif($o-eq 6){$im.RotateFlip(1)}elseif($o-eq 8){$im.RotateFlip(3)} } } catch {} }
function Rsz($s,$m) { $sc=[Math]::Min(1.0,$m/[Math]::Max(1,[Math]::Max($s.Width,$s.Height))); $nw=[Math]::Max(1,[int][Math]::Round($s.Width*$sc)); $nh=[Math]::Max(1,[int][Math]::Round($s.Height*$sc)); $d=New-Object System.Drawing.Bitmap($nw,$nh,[System.Drawing.Imaging.PixelFormat]::Format24bppRgb); $g=[System.Drawing.Graphics]::FromImage($d); $g.InterpolationMode=6; $g.DrawImage($s,0,0,$nw,$nh); $g.Dispose(); return $d }
while (($ln=[Console]::In.ReadLine()) -ne $null) { if ($ln -eq 'QUIT') { break }; $p=$ln -split "\`t"; try {
  if ($p[0] -eq 'DECODE') { $s=[System.Drawing.Image]::FromFile($p[1]); Fix-O $s; $ow=$s.Width; $oh=$s.Height; $b=Rsz $s ([int]$p[2]); $s.Dispose(); $w=$b.Width; $h=$b.Height; $bd=$b.LockBits((New-Object System.Drawing.Rectangle(0,0,$w,$h)),1,[System.Drawing.Imaging.PixelFormat]::Format24bppRgb); $st=[Math]::Abs($bd.Stride); $rw=New-Object byte[] ($st*$h); [Runtime.InteropServices.Marshal]::Copy($bd.Scan0,$rw,0,$rw.Length); $b.UnlockBits($bd); $b.Dispose(); $o=New-Object byte[] ($w*$h*3); for($y=0;$y-lt$h;$y++){[Buffer]::BlockCopy($rw,$y*$st,$o,$y*$w*3,$w*3)}; [IO.File]::WriteAllBytes($p[3],$o); [Console]::Out.WriteLine("OK\`t$ow\`t$oh\`t$w\`t$h") }
  elseif ($p[0] -eq 'THUMB') { $s=[System.Drawing.Image]::FromFile($p[1]); Fix-O $s; $b=Rsz $s ([int]$p[2]); $s.Dispose(); $b.Save($p[3],$jEnc,$jP); $b.Dispose(); [Console]::Out.WriteLine('OK') }
  elseif ($p[0] -eq 'ENCODE') { $w=[int]$p[2]; $h=[int]$p[3]; $bg=[IO.File]::ReadAllBytes($p[1]); $b=New-Object System.Drawing.Bitmap($w,$h,[System.Drawing.Imaging.PixelFormat]::Format24bppRgb); $bd=$b.LockBits((New-Object System.Drawing.Rectangle(0,0,$w,$h)),2,[System.Drawing.Imaging.PixelFormat]::Format24bppRgb); $st=[Math]::Abs($bd.Stride); $pd=New-Object byte[] ($st*$h); for($y=0;$y-lt$h;$y++){[Buffer]::BlockCopy($bg,$y*$w*3,$pd,$y*$st,$w*3)}; [Runtime.InteropServices.Marshal]::Copy($pd,0,$bd.Scan0,$pd.Length); $b.UnlockBits($bd); $b.Save($p[4],$jEnc,$jP); $b.Dispose(); [Console]::Out.WriteLine('OK') }
} catch { [Console]::Out.WriteLine("ERR\`t" + ($_.Exception.Message -replace '[\\r\\n]+',' ')) } }`;

const PY_WORKER = `import sys
from PIL import Image, ImageOps
for ln in sys.stdin:
  ln = ln.rstrip('\\r\\n')
  if ln == 'QUIT': break
  p = ln.split('\\t')
  try:
    if p[0] == 'DECODE':
      im = ImageOps.exif_transpose(Image.open(p[1])).convert('RGB'); ow, oh = im.size; me = int(p[2])
      if max(ow, oh) > me: im.thumbnail((me, me), Image.Resampling.BILINEAR)
      w, h = im.size; rgb = im.tobytes(); bgr = bytearray(len(rgb)); bgr[0::3], bgr[1::3], bgr[2::3] = rgb[2::3], rgb[1::3], rgb[0::3]
      open(p[3], 'wb').write(bgr); print(f'OK\\t{ow}\\t{oh}\\t{w}\\t{h}', flush=True)
    elif p[0] == 'THUMB':
      im = ImageOps.exif_transpose(Image.open(p[1])).convert('RGB'); im.thumbnail((int(p[2]), int(p[2])), Image.Resampling.BILINEAR); im.save(p[3], 'JPEG', quality=80); print('OK', flush=True)
    elif p[0] == 'ENCODE':
      w, h = int(p[2]), int(p[3]); bgr = open(p[1], 'rb').read(); rgb = bytearray(len(bgr)); rgb[0::3], rgb[1::3], rgb[2::3] = bgr[2::3], bgr[1::3], bgr[0::3]
      Image.frombytes('RGB', (w, h), bytes(rgb)).save(p[4], 'JPEG', quality=80); print('OK', flush=True)
  except Exception as e: print('ERR\\t' + str(e).replace('\\n', ' '), flush=True)`;

function createImageWorker() {
  const ch = process.platform === 'win32'
    ? spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', PS_WORKER], { stdio: ['pipe', 'pipe', 'pipe'] })
    : spawn('python3', ['-c', PY_WORKER], { stdio: ['pipe', 'pipe', 'pipe'] });
  const rl = readline.createInterface({ input: ch.stdout }), q = [];
  rl.on('line', (l) => { if (q.length) q.shift()(l); });
  ch.on('exit', () => { while (q.length) q.shift()('ERR\tworker exited'); });
  return {
    send: (cmd) => new Promise((res) => { q.push(res); ch.stdin.write(`${cmd}\n`); }),
    close: () => { try { ch.stdin.write('QUIT\n'); ch.stdin.end(); } catch {} rl.close(); },
  };
}

function binPct(bins, total, frac) {
  let acc = 0;
  for (let i = 0, tgt = Math.max(1, Math.ceil(total * frac)); i < 256; i++) { acc += bins[i]; if (acc >= tgt) return i * INV255; }
  return total > 0 ? 1 : 0;
}

function analyzeBgrImage(bgr, w, h) {
  const pxCnt = w * h, luma = new Float64Array(pxCnt), lHist = new Uint32Array(256);
  let sumLum = 0;
  for (let i = 0, p = 0; i < pxCnt; i++, p += 3) {
    const l = (0.2126 * bgr[p + 2] + 0.7152 * bgr[p + 1] + 0.0722 * bgr[p]) * INV255;
    luma[i] = l; sumLum += l; lHist[Math.min(255, Math.max(0, Math.floor(l * 255 + 0.5)))]++;
  }
  const sx = Math.max(1, Math.ceil(w / 160)), sy = Math.max(1, Math.ceil(h / 120));
  const aw = Math.max(1, Math.ceil(w / sx)), ah = Math.max(1, Math.ceil(h / sy));
  const total = aw * ah, stride = total > 4800 ? 4 : 1;
  const grid = new Float32Array(total), satBins = new Uint32Array(256), samples = [];
  let sumSat = 0, hiG = 0, warmC = 0, skinC = 0, sogC = 0, neuC = 0, idx = 0;
  const sum6 = [0, 0, 0], all6 = [0, 0, 0], neu = [0, 0, 0];
  for (let ay = 0; ay < ah; ay++) {
    const row = Math.min(ay * sy, h - 1) * w;
    for (let ax = 0; ax < aw; ax++, idx++) {
      const o = (row + Math.min(ax * sx, w - 1)) * 3;
      const r = bgr[o + 2] * INV255, g = bgr[o + 1] * INV255, b = bgr[o] * INV255;
      const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      grid[idx] = lum;
      if (idx % stride === 0) samples.push([r, g, b]);
      const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
      if (mx >= 0.99) hiG++;
      let sat = 0;
      if (d > 1e-6) {
        sat = d / Math.max(1e-6, 1 - Math.abs(mx + mn - 1));
        const hDeg = 60 * (r >= g && r >= b ? (g - b) / d + (g < b ? 6 : 0) : g >= b ? (b - r) / d + 2 : (r - g) / d + 4);
        if (hDeg >= 10 && hDeg <= 55 && sat > 0.25) warmC++;
        if (hDeg >= 15 && hDeg <= 45 && sat >= 0.15 && sat <= 0.65 && lum >= 0.22 && lum <= 0.82) skinC++;
      }
      sumSat += sat; satBins[Math.min(255, Math.max(0, Math.floor(sat * 255 + 0.5)))]++;
      const inSog = lum > 0.04 && lum < 0.94, inNeu = sat < 0.28 && lum > 0.06 && lum < 0.92;
      const rgb = [r, g, b];
      for (let c = 0; c < 3; c++) { const v2 = rgb[c] * rgb[c], v6 = v2 * v2 * v2; all6[c] += v6; if (inSog) sum6[c] += v6; if (inNeu) neu[c] += rgb[c]; }
      if (inSog) sogC++; if (inNeu) neuC++;
    }
  }
  const acc = [0, 0, 0], cnt = [0, 0, 0];
  for (let y = 1; y < ah - 1; y++) {
    const u = (y - 1) * aw, r = y * aw, d = (y + 1) * aw;
    for (let x = 1; x < aw - 1; x++) {
      const gr = Math.abs(grid[r + x + 1] - grid[r + x - 1]) + Math.abs(grid[d + x] - grid[u + x]);
      const b = (gr >= 0.10 ? 1 : 0) + (gr >= 0.25 ? 1 : 0);
      acc[b] += Math.abs(4 * grid[r + x] - 2 * (grid[u + x] + grid[d + x] + grid[r + x - 1] + grid[r + x + 1]) + grid[u + x - 1] + grid[u + x + 1] + grid[d + x - 1] + grid[d + x + 1]);
      cnt[b]++;
    }
  }
  const allN = cnt[0] + cnt[1] + cnt[2];
  const nMean = cnt[0] >= Math.max(8, allN * 0.04) ? acc[0] / cnt[0] : (cnt[0] + cnt[1] > 0 ? (acc[0] + acc[1]) / (cnt[0] + cnt[1]) : (acc[0] + acc[1] + acc[2]) / Math.max(1, allN));
  const estNoise = IMMERKAER * nMean, noiseLevel = Math.min(100, Math.max(0, 100 * (1 - Math.exp(-estNoise / 0.05))));
  const denom = sogC > 0 ? sogC : total, useNeu = neuC / total >= 0.05;
  const illum = [0, 1, 2].map((c) => { const s = Math.pow((sogC > 0 ? sum6[c] : all6[c]) / denom, 1 / 6); return useNeu ? 0.6 * s + 0.4 * (neu[c] / Math.max(1, neuC)) : s; });
  const [p01, p02, p05, p25, p50, p95, p98, p99] = [0.01, 0.02, 0.05, 0.25, 0.50, 0.95, 0.98, 0.99].map((f) => binPct(lHist, pxCnt, f));
  const focus = computeFocus(luma, w, h, estNoise), exposure = computeExposure(bgr, w, h, p02, p98);
  const overexposed = Math.min(100, Math.max(exposure.blown, exposure.chHi * 0.65)), underexposed = Math.min(100, exposure.crushed);
  const p90Sat = binPct(satBins, total, 0.90), sp = p95 - p05, hiR = hiG / total, warmFrac = warmC / total, skinFrac = skinC / total;
  let scene = 'Auto Enhanced';
  if (p90Sat < 0.06) scene = 'Monochrome';
  else if (p50 < 0.22 && p95 < 0.72) scene = 'Night Scene';
  else if (warmFrac > 0.22 && illum[0] > illum[2] * 1.15 && p50 >= 0.18) scene = 'Golden Hour';
  else if (sp > 0.76 && p25 < 0.24 && (p95 > 0.86 || hiR > 0.025)) scene = 'Backlit';
  else if (sp < 0.48) scene = 'Overcast';
  else if (p50 >= 0.36 && p50 <= 0.60 && p05 >= 0.04 && p05 <= 0.18 && p95 >= 0.76 && p95 <= 0.94 && hiR < 0.02) scene = 'Balanced';
  const metrics = {
    p01, p05, p25, p50, p95, p99, estNoise, noiseLevel, illum, warmFrac, skinFrac,
    meanSat: Math.min(100, (sumSat / total) * 100), brightness: Math.min(100, (sumLum / pxCnt) * 100),
    scene, focus, exposure, overexposed, underexposed, dhash: computeDhash(luma, w, h),
  };
  return { metrics, autoEdits: computeAutoAdjust(metrics, samples) };
}

function computeFocus(luma, w, h, estNoise) {
  if (w < 3 || h < 3) return { sharpness: 0, subjectSharpness: 0, blurriness: 100, motionBlur: 0, bokehFraction: 0, hasShallowDof: false };
  const nLap = (estNoise * 4.65) ** 2, nGrad = estNoise * 1.45, nG2 = 0.5 * nGrad * nGrad;
  const tiles = Array.from({ length: 64 }, () => [0, 0, 0, 0, 0, 0, 0]); // cnt,gx2,gy2,gxy,g2,lap,lap2
  for (let y = 1; y < h - 1; y++) {
    const ty = Math.min(7, ((y * 8) / h) | 0) * 8, u = (y - 1) * w, m = y * w, d = (y + 1) * w;
    for (let x = 1; x < w - 1; x++) {
      const t = tiles[ty + Math.min(7, ((x * 8) / w) | 0)];
      const gx = (luma[u + x + 1] - luma[u + x - 1] + 2 * (luma[m + x + 1] - luma[m + x - 1]) + luma[d + x + 1] - luma[d + x - 1]) * 0.25;
      const gy = (luma[d + x - 1] + 2 * luma[d + x] + luma[d + x + 1] - luma[u + x - 1] - 2 * luma[u + x] - luma[u + x + 1]) * 0.25;
      const lap = luma[u + x] + luma[d + x] + luma[m + x - 1] + luma[m + x + 1] - 4 * luma[m + x];
      t[0]++; t[1] += gx * gx; t[2] += gy * gy; t[3] += gx * gy; t[4] += gx * gx + gy * gy; t[5] += lap; t[6] += lap * lap;
    }
  }
  const ts = [];
  let gwSum = 0, gwWt = 0, dA = 0, dB = 0, dC = 0, peak = 0;
  for (let i = 0; i < 64; i++) {
    const t = tiles[i]; if (!t[0]) continue;
    const inv = 1 / t[0], rms = Math.max(0, Math.sqrt(t[4] * inv) - nGrad), lm = t[5] * inv;
    const lv = Math.max(0, t[6] * inv - lm * lm - nLap);
    const sc = Math.min(100, Math.max(0, 100 * (1 - Math.exp(-(0.20 * rms + 2.2 * lv) / 0.065))));
    const tx = i % 8, ty = (i / 8) | 0, cw = tx >= 2 && tx <= 5 && ty >= 2 && ty <= 5 ? 1.35 : 1.0;
    ts.push([sc, sc * cw]); if (sc > peak) peak = sc; gwSum += sc * cw; gwWt += cw;
    if (rms >= 0.008) { dA += Math.max(0, t[1] * inv - nG2); dB += Math.max(0, t[2] * inv - nG2); dC += t[3] * inv; }
  }
  if (!ts.length) return { sharpness: 0, subjectSharpness: 0, blurriness: 100, motionBlur: 0, bokehFraction: 0, hasShallowDof: false };
  ts.sort((a, b) => b[1] - a[1]);
  const topK = Math.min(12, Math.max(1, Math.ceil(ts.length * 0.20)));
  const subjectSharpness = ts.slice(0, topK).reduce((s, x) => s + x[0], 0) / topK;
  const bokehFraction = peak >= 40 ? ts.filter((x) => x[0] < Math.min(30, peak * 0.35)).length / ts.length : 0;
  const sw = 0.50 + 0.28 * Math.min(1, bokehFraction / 0.35), gSharp = Math.min(100, gwSum / Math.max(1e-9, gwWt));
  const sharpness = Math.min(100, Math.max(0, sw * subjectSharpness + (1 - sw) * gSharp)), tr = dA + dB;
  return {
    sharpness, subjectSharpness, blurriness: 100 - sharpness, bokehFraction,
    motionBlur: tr > 1e-8 ? Math.min(100, (Math.hypot(dA - dB, 2 * dC) / tr) * 100) : 0,
    hasShallowDof: bokehFraction >= 0.35 && subjectSharpness >= 55,
  };
}

function computeExposure(bgr, w, h, p02, p98) {
  const pxCnt = w * h, blown = new Uint8Array(pxCnt);
  let chHi = 0, crushed = 0, contig = 0;
  for (let i = 0, p = 0; i < pxCnt; i++, p += 3) {
    const r = bgr[p + 2], g = bgr[p + 1], b = bgr[p], mx = Math.max(r, g, b), l10 = 2126 * r + 7152 * g + 722 * b;
    if (mx >= 252) chHi++; if (mx <= 8 && l10 <= 50000) crushed++;
    if ((r >= 251 && g >= 251 && b >= 251) || l10 >= 2500000) blown[i] = 1;
  }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (!blown[y * w + x]) continue;
    let nb = 0;
    for (let ny = Math.max(0, y - 1), y1 = Math.min(h - 1, y + 1); ny <= y1 && nb < 2; ny++)
      for (let nx = Math.max(0, x - 1), x1 = Math.min(w - 1, x + 1); nx <= x1 && nb < 2; nx++)
        if ((nx !== x || ny !== y) && blown[ny * w + nx]) nb++;
    if (nb >= 2) contig++;
  }
  const inv = 100 / Math.max(1, pxCnt);
  return { blown: contig * inv, chHi: chHi * inv, crushed: crushed * inv, drStops: Math.max(0, Math.log2((p98 + 0.004) / (p02 + 0.004))) };
}
function computeDhash(luma, w, h) {
  const g = new Float64Array(72);
  for (let gy = 0; gy < 8; gy++) {
    const y0 = Math.min(h - 1, ((gy * h) / 8) | 0), y1 = Math.min(h, Math.max(y0 + 1, (((gy + 1) * h) / 8) | 0));
    for (let gx = 0; gx < 9; gx++) {
      const x0 = Math.min(w - 1, ((gx * w) / 9) | 0), x1 = Math.min(w, Math.max(x0 + 1, (((gx + 1) * w) / 9) | 0));
      let sum = 0, cnt = 0; for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { sum += luma[y * w + x]; cnt++; }
      g[gy * 9 + gx] = sum / Math.max(1, cnt);
    }
  }
  let hash = 0n; for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) if (g[y * 9 + x + 1] > g[y * 9 + x]) hash |= 1n << BigInt(y * 8 + x);
  return hash;
}
function hamming(a, b) { let x = a ^ b, c = 0; while (x > 0n) { x &= x - 1n; c++; } return c; }
function clusterSimilar(rows, maxH = 10) {
  const n = rows.length, par = Array.from({ length: n }, (_, i) => i), comps = new Map(), groups = [];
  const find = (x) => { while (par[x] !== x) { par[x] = par[par[x]]; x = par[x]; } return x; };
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) if (hamming(rows[i].dhash, rows[j].dhash) <= maxH) { const a = find(i), b = find(j); if (a !== b) par[Math.max(a, b)] = Math.min(a, b); }
  for (let i = 0; i < n; i++) { const r = find(i); if (!comps.has(r)) comps.set(r, []); comps.get(r).push(i); }
  for (const idxs of comps.values()) {
    if (idxs.length < 2) continue;
    let mh = 0, best = idxs[0];
    for (let a = 0; a < idxs.length; a++) {
      if (rows[idxs[a]].sharpness > rows[best].sharpness) best = idxs[a];
      for (let b = a + 1; b < idxs.length; b++) mh = Math.max(mh, hamming(rows[idxs[a]].dhash, rows[idxs[b]].dhash));
    }
    groups.push({ kind: mh <= 4 ? 'Duplicate' : 'Burst', maxHamming: mh, similarityPct: Math.round(((64 - mh) / 64) * 100), winnerId: rows[best].id, memberIndices: idxs });
  }
  groups.sort((a, b) => b.memberIndices.length - a.memberIndices.length || a.maxHamming - b.maxHamming);
  return groups.map((g, i) => ({ ...g, id: `sim-${i + 1}` }));
}

function computeAutoAdjust(m, samples) {
  const cl = (v, lo, hi) => Math.min(hi, Math.max(lo, v)), rc = (v, lo, hi) => cl(Math.round(v), lo, hi), rs = (v) => Math.round(v / 0.05) * 0.05;
  const [ir, ig, ib] = m.illum, rb = 0.5 * (ir + ib), sp = m.p95 - m.p05, ns = m.estNoise;
  const rawT = rc(((ib - ir) / Math.max(0.05, ir + ib)) * 125, -45, 45), rawG = rc(((ig - rb) / Math.max(0.05, ig + rb)) * 135, -35, 35);
  let temp = m.scene === 'Monochrome' ? 0 : rawT, tint = m.scene === 'Monochrome' ? 0 : rawG;
  if (m.scene !== 'Monochrome') {
    if (m.scene === 'Golden Hour' || (m.warmFrac > 0.22 && ir > ib * 1.15 && m.p50 >= 0.18)) { if (temp < 0) temp = Math.max(-6, Math.round(temp * 0.15)); tint = cl(tint, -12, 12); }
    if (m.skinFrac > 0.12) { temp = Math.max(-12, temp); tint = rawG > 18 ? cl(rawG, -14, 24) : cl(tint, -14, 14); }
  }
  let [exp, con, hi, sh, wh, bl, dh] = m.scene === 'Night Scene'
    ? [rs(cl((0.25 - m.p50) * 1.6, -0.30, 0.65)), rc((0.50 - sp) * 20, -5, 10), m.p95 > 0.65 ? -20 : 0, rc(26 * (1 - cl(ns * 12, 0, 0.75)), 5, 28), rc(Math.max(0, 0.80 - m.p99) * 30, 0, 10), rc(-Math.max(0, m.p01 - 0.05) * 80, -12, 0), 0]
    : m.scene === 'Backlit'
      ? [rs(cl((0.40 - m.p50) * 1.1, -0.35, 0.45)), rc((0.84 - sp) * 40, -10, 8), rc(-(35 + Math.max(0, m.p95 - 0.82) * 170), -65, -35), rc(28 + Math.max(0, 0.24 - m.p25) * 120, 28, 52), rc((0.92 - m.p99) * 90, -25, 10), rc(-(m.p01 - 0.03) * 120, -15, 12), ns < 0.028 ? 4 : 0]
      : m.scene === 'Overcast'
        ? [rs(cl((0.46 - m.p50) * 1.8, -0.80, 0.90)), rc(16 + Math.max(0, 0.48 - sp) * 45, 16, 28), rc(-Math.max(0, m.p95 - 0.80) * 150, -30, 0), rc(Math.max(0, 0.18 - m.p05) * 120, 0, 24), rc((0.92 - m.p99) * 90, -15, 32), rc(-(m.p01 - 0.04) * 150, -35, 15), ns < 0.028 ? rc(8 + Math.max(0, 0.48 - sp) * 22, 8, 14) : 0]
        : m.scene === 'Balanced'
          ? [rs(cl((0.48 - m.p50) * 0.65, -0.15, 0.15)), rc((0.76 - sp) * 28, -8, 8), rc(-Math.max(0, m.p95 - 0.86) * 100, -12, 0), rc(Math.max(0, 0.10 - m.p05) * 120, 0, 12), rc((0.94 - m.p99) * 50, -8, 10), rc(-(m.p01 - 0.03) * 80, -10, 8), 0]
          : m.scene === 'Golden Hour'
            ? [rs(cl((0.44 - m.p50) * 1.4, -0.60, 0.65)), rc((0.72 - sp) * 45, -10, 22), rc(-Math.max(0, m.p95 - 0.78) * 200, -55, 0), rc(Math.max(0, 0.16 - m.p05) * 190, 0, 38), rc((0.93 - m.p99) * 100, -20, 25), rc(-(m.p01 - 0.03) * 140, -25, 15), ns < 0.028 && sp < 0.65 ? 4 : 0]
            : [rs(cl((0.48 - m.p50) * 1.9, -1.35, 1.35)), rc((0.72 - sp) * 55, -15, 28), m.p95 > 0.78 ? rc(-(m.p95 - 0.78) * 220, -65, 0) : rc(Math.max(0, 0.62 - m.p95) * 65, 0, 20), m.p05 < 0.16 ? rc((0.16 - m.p05) * 220, 0, 50) : rc(-Math.max(0, m.p05 - 0.32) * 90, -20, 0), rc((0.93 - m.p99) * 110, -25, 35), rc(-(m.p01 - 0.04) * 160, -40, 20), ns < 0.028 && sp < 0.65 ? 5 : 0];
  let vib = m.scene === 'Monochrome' ? 0 : rc((0.44 - m.meanSat * 0.01) * 55, 0, 26);
  if (m.skinFrac > 0.15) vib = Math.round(vib * 0.55);
  let clarity = (m.scene === 'Night Scene' || ns > 0.030) ? (dh = 0, 0) : rc((1 - ns * 28) * (m.scene === 'Overcast' ? 14 : 8), 0, 14);
  const skyR = samples.length ? samples.filter(([r, g, b]) => b > r * 1.18 && b > g * 1.04 && (0.2126 * r + 0.7152 * g + 0.0722 * b) > 0.35).length / samples.length : 0;
  if (skyR > 0.16) { dh = Math.min(dh, 8); if (vib > 0) vib = Math.round(vib * 0.75); }
  if (m.skinFrac > 0.14) { clarity = Math.min(clarity, 3); dh = 0; }
  if (sh > 0) sh = Math.round(sh * (1 - cl((ns - 0.015) * 14, 0, 0.72)));
  const maxWb = Math.max(1 + temp * 0.0025 + tint * 0.0005, 1 - tint * 0.002, 1 - temp * 0.0025 + tint * 0.0005);
  for (let it = 0; it < 40; it++) {
    let c = cl(m.p99 * maxWb * (2 ** (exp / 2.2)), 0, 1);
    if (con) c = cl((c - 0.5) * (1 + con / 200) + 0.5, 0, 1);
    const oml = 1 - c, bb = Math.max(0, 1 - c * 2), wb = Math.max(0, (c - 0.5) * 2);
    c = cl(c + sh * 0.0045 * oml * oml + hi * 0.0045 * c * c + bl * 0.0035 * bb * bb + wh * 0.0035 * wb * wb, 0, 1);
    if (dh) { const d = dh * 0.01; c = cl((c - d * 0.14 * (1 - c)) * (1 + d * 0.28) + d * 0.04, 0, 1); }
    if (c <= 0.98) break;
    if (wh > -60) wh = Math.max(-60, wh - 5); else if (hi > -90) hi = Math.max(-90, hi - 6); else if (exp > -2) exp = rs(exp - 0.05); else break;
  }
  const edits = { temperature: temp, tint, exposure: Number(exp.toFixed(2)), contrast: con, highlights: hi, shadows: sh, whites: wh, blacks: bl, vibrance: vib, clarity, dehaze: dh };
  const autoDelta = Math.abs(exp) * 35 + Math.abs(temp) + Math.abs(tint) + Math.abs(con) * 0.7 + (Math.abs(hi) + Math.abs(sh)) * 0.5 + (Math.abs(wh) + Math.abs(bl)) * 0.4 + Math.abs(vib) * 0.5 + Math.abs(clarity) * 0.6 + Math.abs(dh) * 0.8;
  return { edits, autoDelta };
}

function applyAutoEditsToBgr(src, e) {
  const out = Buffer.allocUnsafe(src.length), cl = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
  const t = e.temperature * 0.01, gS = e.tint * 0.01, expG = 2 ** (e.exposure / 2.2), sl = 1 + e.contrast / 200;
  const wbR = 1 + t * 0.25 + gS * 0.05, wbG = 1 - gS * 0.2, wbB = 1 - t * 0.25 + gS * 0.05;
  const shA = e.shadows * 0.0045, hiA = e.highlights * 0.0045, blA = e.blacks * 0.0035, whA = e.whites * 0.0035, vB = e.vibrance * 0.01, dh = e.dehaze * 0.01;
  for (let i = 0; i < src.length; i += 3) {
    let r = cl(src[i + 2] * INV255 * wbR * expG), g = cl(src[i + 1] * INV255 * wbG * expG), b = cl(src[i] * INV255 * wbB * expG);
    if (e.contrast) { r = cl((r - 0.5) * sl + 0.5); g = cl((g - 0.5) * sl + 0.5); b = cl((b - 0.5) * sl + 0.5); }
    const l = 0.2126 * r + 0.7152 * g + 0.0722 * b, oml = 1 - l, bb = Math.max(0, 1 - l * 2), wb = Math.max(0, (l - 0.5) * 2);
    const d = shA * oml * oml + hiA * l * l + blA * bb * bb + whA * wb * wb;
    r = cl(r + d); g = cl(g + d); b = cl(b + d);
    if (vB) { const vs = 1 + vB * (1 - (Math.max(r, g, b) - Math.min(r, g, b))), l2 = 0.2126 * r + 0.7152 * g + 0.0722 * b; r = cl(l2 + (r - l2) * vs); g = cl(l2 + (g - l2) * vs); b = cl(l2 + (b - l2) * vs); }
    if (dh) { const sub = dh * 0.14 * (1 - Math.min(r, g, b)), dg = 1 + dh * 0.28, dl = dh * 0.04, ds = 1 + dh * 0.22; r = cl((r - sub) * dg + dl); g = cl((g - sub) * dg + dl); b = cl((b - sub) * dg + dl); const ld = 0.2126 * r + 0.7152 * g + 0.0722 * b; r = cl(ld + (r - ld) * ds); g = cl(ld + (g - ld) * ds); b = cl(ld + (b - ld) * ds); }
    out[i + 2] = Math.round(r * 255); out[i + 1] = Math.round(g * 255); out[i] = Math.round(b * 255);
  }
  return out;
}

function percentiles(arr) {
  if (!arr.length) return { p05: 0, p25: 0, p50: 0, p75: 0, p95: 0 };
  const s = arr.slice().sort((a, b) => a - b), q = (f) => Number(s[Math.min(s.length - 1, Math.round((s.length - 1) * f))].toFixed(2));
  return { p05: q(0.05), p25: q(0.25), p50: q(0.50), p75: q(0.75), p95: q(0.95) };
}

function hist10(arr) {
  const b = Array(10).fill(0);
  for (const v of arr) b[Math.min(9, Math.max(0, Math.floor(v / 10)))]++;
  return b;
}

function renderHtml(data) {
  const safeJson = JSON.stringify(data).replace(/<\//g, '<\\/');
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>DarkKnight SDK Eval Scorecard</title><style>:root{--bg:#0d0e11;--panel:#16181e;--card:#1c1f27;--bdr:#2b303c;--txt:#e6e8ee;--mut:#8d96a8;--acc:#5b9bff;--ok:#2ecc71;--bad:#ef5350;--warn:#f5b041}*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--txt);font:13px/1.45 system-ui,-apple-system,sans-serif}header{position:sticky;top:0;z-index:20;background:rgba(13,14,17,.94);backdrop-filter:blur(8px);border-bottom:1px solid var(--bdr);padding:12px 18px;display:flex;flex-wrap:wrap;gap:10px;align-items:center;justify-content:space-between}.cal{display:flex;flex-wrap:wrap;gap:8px;align-items:center}.pill{background:var(--card);border:1px solid var(--bdr);border-radius:999px;padding:4px 10px;font-size:12px}.btn{background:var(--card);color:var(--txt);border:1px solid var(--bdr);border-radius:6px;padding:6px 10px;cursor:pointer;font-size:12px}.btn.pri{background:var(--acc);color:#08101c;border-color:var(--acc);font-weight:600}main{max-width:1440px;margin:0 auto;padding:16px 18px 40px}.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(165px,1fr));gap:10px;margin-bottom:14px}.kpi,.box,.grp{background:var(--panel);border:1px solid var(--bdr);border-radius:8px;padding:10px 12px}.kpi b{display:block;font-size:18px;margin-top:2px}.kpi span,.meta{color:var(--mut);font-size:11px;word-break:break-all}.charts{display:grid;grid-template-columns:repeat(auto-fit,minmax(290px,1fr));gap:12px;margin-bottom:16px}.bar-row{display:grid;grid-template-columns:112px 1fr 44px;gap:8px;align-items:center;margin:4px 0;font-size:12px}.bar{height:8px;background:#232734;border-radius:4px;overflow:hidden}.bar i{display:block;height:100%;background:var(--acc)}.hist{display:grid;grid-template-columns:repeat(10,1fr);gap:4px;align-items:end;height:86px;margin-top:8px}.hist div{display:flex;flex-direction:column;align-items:center;height:100%;justify-content:end}.hist i{width:100%;background:var(--acc);border-radius:3px 3px 0 0;min-height:2px}.hist span{font-size:10px;color:var(--mut);margin-top:3px}.tabs{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:14px}.tab{background:var(--panel);border:1px solid var(--bdr);color:var(--mut);border-radius:6px;padding:6px 10px;cursor:pointer}.tab.on{background:var(--acc);color:#08101c;border-color:var(--acc);font-weight:600}.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(285px,1fr));gap:12px}.card{background:var(--card);border:1px solid var(--bdr);border-radius:8px;overflow:hidden;display:flex;flex-direction:column;outline:none}.card:focus,.card.sel{box-shadow:0 0 0 2px var(--acc)}.card.j-ok{border-color:var(--ok)}.card.j-fp{border-color:var(--bad)}.card.j-edge{border-color:var(--warn)}.card img{width:100%;height:195px;object-fit:contain;background:#08090b}.ba{display:grid;grid-template-columns:1fr 1fr;gap:2px;background:#08090b;position:relative}.ba span{position:absolute;top:4px;font-size:10px;padding:1px 5px;border-radius:3px;background:rgba(0,0,0,.7)}.ba .b-l{left:4px}.ba .a-l{right:4px;color:var(--ok)}.body{padding:10px;display:flex;flex-direction:column;gap:6px;flex:1}.chips{display:flex;flex-wrap:wrap;gap:4px}.chip{background:#12141a;border:1px solid var(--bdr);border-radius:4px;padding:2px 6px;font-size:11px}.acts{display:grid;grid-template-columns:1fr 1fr 1fr;gap:5px;margin-top:auto}.acts button{padding:5px 4px;border-radius:5px;border:1px solid var(--bdr);background:#12141a;color:var(--txt);cursor:pointer;font-size:11px}.acts button.a-ok{background:#143822;border-color:var(--ok);color:#a7f3c9}.acts button.a-fp{background:#3d1616;border-color:var(--bad);color:#ffc2c2}.acts button.a-edge{background:#3b2c12;border-color:var(--warn);color:#fde3a7}.grp{margin-bottom:14px}</style></head><body><header><div><strong>DarkKnight SDK Eval Scorecard</strong> <span id="sub" style="color:var(--mut);margin-left:8px"></span></div><div class="cal"><span class="pill" id="cal-n">Labeled: 0</span><span class="pill" id="cal-p">Precision: —</span><span class="pill" id="cal-c">CFCR: —</span><span class="pill" title="Click a card then press 1=Correct, 2=False Positive, 3=Edge Case">Keys: 1 / 2 / 3</span><button class="btn pri" id="dl">Download labels.json</button><button class="btn" id="clr">Clear</button></div></header><main><div class="kpis" id="kpis"></div><div class="charts" id="charts"></div><div class="tabs" id="tabs"></div><div id="view"></div></main><script>
const D=${safeJson},KEY='dk_eval_labels_'+(D.sourceDir||'default'),L=JSON.parse(localStorage.getItem(KEY)||'{}'),TABS=[['most_blurry','Most Blurry'],['borderline_focus','Borderline Focus'],['shallow_dof_candidates','Shallow DOF'],['most_overexposed','Most Overexposed'],['most_underexposed','Most Underexposed'],['high_motion_blur','Motion Blur'],['similar_groups','Similar / Burst Groups'],['strongest_auto_adjust','Auto Mode Before/After']];let cur=TABS[0][0],selKey=null;const esc=s=>String(s).replace(/[&<>"']/g,m=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[m])),save=()=>{localStorage.setItem(KEY,JSON.stringify(L));updateCal();};
function stats(){let ok=0,fp=0,ed=0,cf=0,cd=0;const per={};for(const [k,v] of Object.entries(L)){const b=k.split('::')[0];per[b]=per[b]||{ok:0,fp:0,ed:0};if(v==='correct'){ok++;per[b].ok++;}else if(v==='false_positive'){fp++;per[b].fp++;}else if(v==='edge_case'){ed++;per[b].ed++;}if(['most_blurry','most_overexposed','most_underexposed'].includes(b)&&v!=='edge_case'){cd++;if(v==='false_positive')cf++;}}return{ok,fp,ed,cf,cd,per};}function updateCal(){const s=stats();document.getElementById('cal-n').textContent=\`Labeled: \${s.ok+s.fp+s.ed} (✓\${s.ok} ✗\${s.fp} !\${s.ed})\`;document.getElementById('cal-p').textContent='Precision: '+(s.ok+s.fp?((s.ok/(s.ok+s.fp))*100).toFixed(1)+'%':'—');document.getElementById('cal-c').textContent='CFCR: '+(s.cd?((s.cf/s.cd)*100).toFixed(1)+'%':'—');document.querySelectorAll('.tab').forEach(el=>{const b=s.per[el.dataset.b];el.textContent=el.dataset.l+(b&&b.ok+b.fp?\` · \${Math.round(100*b.ok/(b.ok+b.fp))}%\`:'');});}function setJudge(b,id,val){const k=b+'::'+id;if(L[k]===val)delete L[k];else L[k]=val;selKey=k;save();renderView();}
function cardHtml(b,p){const k=b+'::'+p.id,j=L[k]||'',cls=(j==='correct'?'j-ok':j==='false_positive'?'j-fp':j==='edge_case'?'j-edge':'')+(selKey===k?' sel':''),e=p.autoEdits||{};const autoTxt=b==='strongest_auto_adjust'?\`<div class="chips"><span class="chip">Δ \${p.autoDelta}</span><span class="chip">Exp \${e.exposure}</span><span class="chip">WB \${e.temperature}/\${e.tint}</span><span class="chip">Con \${e.contrast}</span><span class="chip">Hi \${e.highlights} Sh \${e.shadows}</span><span class="chip">Vib \${e.vibrance} Dh \${e.dehaze}</span></div>\`:'';const img=p.afterThumb&&b==='strongest_auto_adjust'?\`<div class="ba"><span class="b-l">Before</span><span class="a-l">After Auto</span><img src="\${esc(p.thumb)}" loading="lazy"><img src="\${esc(p.afterThumb)}" loading="lazy"></div>\`:\`<img src="\${esc(p.thumb)}" loading="lazy">\`;return \`<div class="card \${cls}" tabindex="0" onclick="selKey='\${esc(k)}'">\${img}<div class="body"><strong>\${esc(p.fileName)}\${p.isWinner?' ★ Sharpest':''}</strong><div class="meta">\${esc(p.relativePath)} (\${p.width}×\${p.height})</div><div class="chips"><span class="chip">Sharp \${p.sharpness}</span><span class="chip">Blur \${p.blurriness}</span><span class="chip">Over \${p.overexposed}%</span><span class="chip">Under \${p.underexposed}%</span><span class="chip">Motion \${p.motionBlur}</span><span class="chip">Scene: \${esc(p.scene)}</span></div>\${autoTxt}<div class="acts"><button class="\${j==='correct'?'a-ok':''}" onclick="event.stopPropagation();setJudge('\${b}','\${esc(p.id)}','correct')">✓ Correct</button><button class="\${j==='false_positive'?'a-fp':''}" onclick="event.stopPropagation();setJudge('\${b}','\${esc(p.id)}','false_positive')">✗ False Pos</button><button class="\${j==='edge_case'?'a-edge':''}" onclick="event.stopPropagation();setJudge('\${b}','\${esc(p.id)}','edge_case')">! Edge Case</button></div></div></div>\`;}
function renderView(){const v=document.getElementById('view');if(cur==='similar_groups'){const gs=D.similarGroups||[];v.innerHTML=gs.length?gs.map(g=>\`<div class="grp"><div style="margin-bottom:8px"><strong>\${esc(g.id)} · \${esc(g.kind)} (\${g.members.length} photos · \${g.similarityPct}% · maxH=\${g.maxHamming})</strong></div><div class="grid">\${g.members.map(p=>cardHtml('similar_groups',p)).join('')}</div></div>\`).join(''):'<p class="meta">No similarity groups found in this sample.</p>';return;}const items=(D.buckets&&D.buckets[cur])||[];v.innerHTML=items.length?\`<div class="grid">\${items.map(p=>cardHtml(cur,p)).join('')}</div>\`:'<p class="meta">No photos matched this bucket.</p>';}
window.addEventListener('keydown',ev=>{if(!selKey||ev.target.tagName==='INPUT')return;const m={'1':'correct','2':'false_positive','3':'edge_case'}[ev.key];if(m){const [b,id]=selKey.split('::');setJudge(b,id,m);}});document.getElementById('sub').textContent=\`\${D.engine} · \${D.sourceDir}\`;document.getElementById('kpis').innerHTML=[['Analyzed / Total',\`\${D.analyzedCount} / \${D.discoveredTotal}\`],['Throughput',\`\${D.timing.photosPerSec} img/s (\${D.timing.msPerPhoto} ms)\`],['Median Sharp / Blur',\`\${D.percentiles.sharpness.p50} / \${D.percentiles.blurriness.p50}\`],['Similar Groups',\`\${D.similaritySummary.groupCount} (\${D.similaritySummary.duplicateGroupCount} dup · \${D.similaritySummary.burstGroupCount} burst)\`],['Total Elapsed',\`\${(D.timing.totalMs/1000).toFixed(2)} s\`]].map(([k,v])=>\`<div class="kpi"><span>\${k}</span><b>\${esc(v)}</b></div>\`).join('');const sh=D.sceneHistogram||{},smax=Math.max(1,...Object.values(sh)),pr=D.percentiles||{},bh=(D.histograms&&D.histograms.blurriness)||null,hmax=bh?Math.max(1,...bh):1;document.getElementById('charts').innerHTML=\`<div class="box"><strong>Scene Distribution</strong>\${Object.entries(sh).map(([k,v])=>\`<div class="bar-row"><span>\${esc(k)}</span><div class="bar"><i style="width:\${(v/smax*100).toFixed(1)}%"></i></div><span>\${v}</span></div>\`).join('')}</div><div class="box"><strong>Percentiles (p05 / p25 / p50 / p75 / p95)</strong>\${Object.entries(pr).map(([k,o])=>\`<div class="bar-row"><span>\${esc(k)}</span><div class="bar"><i style="width:\${Math.min(100,o.p50)}%"></i></div><span>\${o.p50}</span></div><div class="meta" style="margin:-2px 0 4px 120px">\${o.p05} / \${o.p25} / <b>\${o.p50}</b> / \${o.p75} / \${o.p95}</div>\`).join('')}</div>\`+(bh?\`<div class="box"><strong>Blurriness Score Histogram (0–100)</strong><div class="hist">\${bh.map((c,i)=>\`<div title="\${i*10}–\${i*10+10}: \${c} photos"><i style="height:\${Math.round(c/hmax*100)}%"></i><span>\${i*10}</span></div>\`).join('')}</div></div>\`:'');document.getElementById('tabs').innerHTML=TABS.map(([id,lbl])=>\`<button class="tab \${id===cur?'on':''}" data-b="\${id}" data-l="\${lbl}">\${lbl}</button>\`).join('');document.querySelectorAll('.tab').forEach(b=>b.onclick=()=>{cur=b.dataset.b;document.querySelectorAll('.tab').forEach(x=>x.classList.toggle('on',x===b));renderView();});document.getElementById('dl').onclick=()=>{const s=stats(),out={schemaVersion:'1.0',sourceDir:D.sourceDir,engine:D.engine,exportedAt:new Date().toISOString(),summary:{labeled:s.ok+s.fp+s.ed,precision:s.ok+s.fp?Number((s.ok/(s.ok+s.fp)).toFixed(4)):null,cfcr:s.cd?Number((s.cf/s.cd).toFixed(4)):null,perBucket:s.per},labels:Object.entries(L).map(([k,judgment])=>{const [bucket,photoId]=k.split('::');return{bucket,photoId,judgment};})};const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([JSON.stringify(out,null,2)],{type:'application/json'}));a.download='labels.json';a.click();};document.getElementById('clr').onclick=()=>{if(confirm('Clear all saved judgments?')){for(const k of Object.keys(L))delete L[k];save();renderView();}};updateCal();renderView();</script></body></html>`;
}

async function runDirEval(cfg) {
  const t0 = Date.now(), srcRoot = path.resolve(cfg.dir), outDir = path.resolve(cfg.out);
  if (!fs.existsSync(srcRoot) || !fs.statSync(srcRoot).isDirectory()) throw new Error(`Directory not found: ${srcRoot}`);
  const thumbsDir = path.join(outDir, 'thumbs'), tmpDir = path.join(outDir, '.eval_tmp');
  fs.mkdirSync(thumbsDir, { recursive: true }); fs.mkdirSync(tmpDir, { recursive: true });
  const rawScratch = path.join(tmpDir, 'decode.bgr'), afterScratch = path.join(tmpDir, 'after.bgr'), cr3Scratch = path.join(tmpDir, 'cr3.jpg');
  const discovered = walkPhotos(srcRoot), sampled = cfg.all ? discovered : stratifiedSample(discovered, cfg.sample, cfg.seed);
  const scanMs = Date.now() - t0, worker = createImageWorker(), rows = [];
  let failed = 0, autoAdjustMs = 0;
  const resolveSrc = (fp) => { if (path.extname(fp).toLowerCase() !== '.cr3') return fp; const jpg = findEmbeddedJpeg(fs.readFileSync(fp)); if (!jpg) return null; fs.writeFileSync(cr3Scratch, jpg); return cr3Scratch; };
  const tMetrics = Date.now();
  try {
    for (const filePath of sampled) {
      const decSrc = resolveSrc(filePath); if (!decSrc) { failed++; continue; }
      const res = await worker.send(`DECODE\t${decSrc}\t640\t${rawScratch}`); if (!res.startsWith('OK\t')) { failed++; continue; }
      const [, ow, oh, w, h] = res.split('\t').map(Number), tA = Date.now(), { metrics, autoEdits } = analyzeBgrImage(fs.readFileSync(rawScratch), w, h);
      autoAdjustMs += Math.max(0, Date.now() - tA);
      const rel = path.relative(srcRoot, filePath).replace(/\\/g, '/'), id = createHash('sha1').update(rel).digest('hex').slice(0, 12), r2 = (v) => Number(v.toFixed(2));
      rows.push({ id, fileName: path.basename(filePath), relativePath: rel, filePath, thumb: `thumbs/${id}.jpg`, width: ow, height: oh, sharpness: r2(metrics.focus.sharpness), subjectSharpness: r2(metrics.focus.subjectSharpness), blurriness: r2(metrics.focus.blurriness), motionBlur: r2(metrics.focus.motionBlur), bokehFraction: r2(metrics.focus.bokehFraction), hasShallowDof: metrics.focus.hasShallowDof, overexposed: r2(metrics.overexposed), blownHighlights: r2(metrics.exposure.blown), underexposed: r2(metrics.underexposed), crushedShadows: r2(metrics.exposure.crushed), dynamicRangeStops: r2(metrics.exposure.drStops), noiseLevel: r2(metrics.noiseLevel), scene: metrics.scene, autoDelta: r2(autoEdits.autoDelta), autoEdits: autoEdits.edits, dhash: metrics.dhash });
    }
    const metricsMs = Math.max(1, Date.now() - tMetrics), tSim = Date.now(), allGroups = clusterSimilar(rows, 10), similarityMs = Date.now() - tSim;
    const dupCnt = allGroups.filter((g) => g.kind === 'Duplicate').length, groupedPhotos = allGroups.reduce((s, g) => s + g.memberIndices.length, 0), topGroups = allGroups.slice(0, 20);
    const top = (arr, cap, score) => arr.slice().sort((a, b) => score(b) - score(a) || a.fileName.localeCompare(b.fileName)).slice(0, cap);
    const bySc = new Map(); for (const r of rows) { if (!bySc.has(r.scene)) bySc.set(r.scene, []); bySc.get(r.scene).push(r); }
    const buckets = {
      most_blurry: top(rows, 25, (r) => r.blurriness),
      borderline_focus: top(rows.filter((r) => r.blurriness >= 40 && r.blurriness <= 70), 25, (r) => -Math.abs(r.blurriness - 55)),
      shallow_dof_candidates: top(rows.filter((r) => r.hasShallowDof), 25, (r) => r.bokehFraction),
      most_overexposed: top(rows, 25, (r) => r.overexposed),
      most_underexposed: top(rows, 25, (r) => r.underexposed),
      high_motion_blur: top(rows, 25, (r) => r.motionBlur),
      strongest_auto_adjust: roundRobin([...bySc.keys()].sort().map((k) => bySc.get(k).sort((a, b) => b.autoDelta - a.autoDelta)), 20),
    };
    const mined = new Map();
    for (const list of Object.values(buckets)) for (const r of list) mined.set(r.id, r);
    for (const g of topGroups) for (const idx of g.memberIndices) mined.set(rows[idx].id, rows[idx]);
    const autoIds = new Set(buckets.strongest_auto_adjust.map((r) => r.id));
    for (const r of mined.values()) {
      const src = resolveSrc(r.filePath); if (!src) continue;
      await worker.send(`THUMB\t${src}\t360\t${path.join(thumbsDir, `${r.id}.jpg`)}`);
      if (autoIds.has(r.id)) {
        const dRes = await worker.send(`DECODE\t${src}\t360\t${rawScratch}`);
        if (dRes.startsWith('OK\t')) {
          const [, , , tw, th] = dRes.split('\t').map(Number);
          fs.writeFileSync(afterScratch, applyAutoEditsToBgr(fs.readFileSync(rawScratch), r.autoEdits));
          const aName = `${r.id}_after.jpg`;
          if ((await worker.send(`ENCODE\t${afterScratch}\t${tw}\t${th}\t${path.join(thumbsDir, aName)}`)).startsWith('OK')) r.afterThumb = `thumbs/${aName}`;
        }
      }
    }
    const clean = (r, isWinner) => { const { filePath: _f, dhash: _h, ...pub } = r; return isWinner === undefined ? pub : { ...pub, isWinner }; };
    const sceneHistogram = {}; for (const r of rows) sceneHistogram[r.scene] = (sceneHistogram[r.scene] || 0) + 1;
    const payload = {
      schemaVersion: '1.0', engine: 'node-eval', generatedAt: new Date().toISOString(), sourceDir: srcRoot,
      sampleSize: cfg.all ? discovered.length : cfg.sample, discoveredTotal: discovered.length, analyzedCount: rows.length, failedCount: failed, seed: cfg.seed,
      timing: { scanMs, metricsMs, similarityMs, autoAdjustMs, totalMs: Date.now() - t0, msPerPhoto: rows.length ? Number((metricsMs / rows.length).toFixed(2)) : 0, photosPerSec: rows.length ? Number((rows.length / (metricsMs / 1000)).toFixed(2)) : 0 },
      percentiles: { sharpness: percentiles(rows.map((r) => r.sharpness)), blurriness: percentiles(rows.map((r) => r.blurriness)), overexposed: percentiles(rows.map((r) => r.overexposed)), underexposed: percentiles(rows.map((r) => r.underexposed)), noiseLevel: percentiles(rows.map((r) => r.noiseLevel)), dynamicRangeStops: percentiles(rows.map((r) => r.dynamicRangeStops)) },
      histograms: { sharpness: hist10(rows.map((r) => r.sharpness)), blurriness: hist10(rows.map((r) => r.blurriness)) },
      sceneHistogram, similaritySummary: { groupCount: allGroups.length, duplicateGroupCount: dupCnt, burstGroupCount: allGroups.length - dupCnt, groupedPhotoCount: groupedPhotos },
      buckets: Object.fromEntries(Object.entries(buckets).map(([k, v]) => [k, v.map((r) => clean(r))])),
      similarGroups: topGroups.map((g) => ({ id: g.id, kind: g.kind, similarityPct: g.similarityPct, maxHamming: g.maxHamming, winnerId: g.winnerId, members: g.memberIndices.map((idx) => clean(rows[idx], rows[idx].id === g.winnerId)) })),
    };
    fs.writeFileSync(path.join(outDir, 'eval_metrics.json'), JSON.stringify(payload, null, 2));
    fs.writeFileSync(path.join(outDir, 'eval_report.html'), renderHtml(payload));
    console.log(`DarkKnight Node Eval: ${rows.length}/${discovered.length} photos (${payload.timing.photosPerSec} img/s, ${payload.timing.msPerPhoto} ms/img) -> ${outDir}`);
  } finally {
    worker.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function main() {
  const cfg = parseArgs(process.argv.slice(2));
  if (cfg.fromJson) {
    const outDir = path.resolve(cfg.out); fs.mkdirSync(outDir, { recursive: true });
    const htmlPath = path.join(outDir, 'eval_report.html');
    fs.writeFileSync(htmlPath, renderHtml(JSON.parse(fs.readFileSync(path.resolve(cfg.fromJson), 'utf8'))));
    console.log(`Rendered interactive HTML scorecard -> ${htmlPath}`);
  } else { await runDirEval(cfg); }
}
main().catch((err) => { console.error(err.message || err); process.exit(1); });
