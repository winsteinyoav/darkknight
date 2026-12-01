#!/usr/bin/env node
// DarkKnight Real-Photo SDK Evaluator & Interactive HTML Scorecard (v0.32.0)
// Zero external npm dependencies. Strictly read-only on source photo directories.
// Mode 1: node scripts/sdk-eval-report.mjs --from-json ./eval_out/eval_metrics.json --out ./eval_out
// Mode 2: node scripts/sdk-eval-report.mjs --dir "C:\path\to\photos" --sample 400 --out ./eval_out

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { analyzeBgrV31, applyAutoEditsV2Bgr, clusterSimilarV31 } from './sdk-eval-v31-engine.mjs';

const EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.cr3']);
const SKIP = new Set(['.darkknight', '.eval_catalog', '.git', 'node_modules']);
const CANON_META_UUID = '85c0b687820f11e08111f4ce462b6a48';
const CANON_PRVW_UUID = 'eaf42b5e1c984b88b9fbb7dc406e4d16';
const TIFF_TYPE_SZ = [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8];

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

// Marker-aware JPEG slice extractor for bounded PRVW/THMB boxes (or 4 MB fallback prefix).
function findEmbeddedJpeg(buf, start = 0, end = buf.length) {
  let soi = -1;
  for (let i = start; i + 3 < end; i++) {
    if (buf[i] === 0xff && buf[i + 1] === 0xd8 && buf[i + 2] === 0xff && buf[i + 3] >= 0xc0 && buf[i + 3] !== 0xff) { soi = i; break; }
  }
  if (soi < 0) return null;
  for (let pos = soi + 2; pos + 1 < end; ) {
    if (buf[pos] !== 0xff) { pos++; continue; }
    while (pos < end && buf[pos] === 0xff) pos++;
    if (pos >= end) break;
    const m = buf[pos++];
    if (m === 0xd9) return buf.subarray(soi, pos);
    if (m === 0x00 || m === 0x01 || (m >= 0xd0 && m <= 0xd8)) continue;
    if (pos + 2 > end) break;
    const len = (buf[pos] << 8) | buf[pos + 1];
    if (len < 2 || pos + len > end) break;
    pos += len;
    if (m === 0xda) {
      while (pos + 1 < end) {
        if (buf[pos] === 0xff) {
          const n = buf[pos + 1];
          if (n === 0x00 || (n >= 0xd0 && n <= 0xd7)) { pos += 2; continue; }
          if (n === 0xff) { pos++; continue; }
          break;
        }
        pos++;
      }
    }
  }
  for (let i = end - 2; i >= soi + 2; i--) if (buf[i] === 0xff && buf[i + 1] === 0xd9) return buf.subarray(soi, i + 2);
  return null;
}

function findLargestEmbeddedJpeg(buf) {
  let best = null, scanPos = 0;
  while (scanPos + 4 < buf.length) {
    const slice = findEmbeddedJpeg(buf, scanPos, buf.length);
    if (!slice) break;
    if (slice.length > 100 && (!best || slice.length > best.length)) best = slice;
    scanPos = slice.byteOffset - buf.byteOffset + Math.max(2, slice.length);
  }
  return best;
}

function readExactFd(fd, buf, pos) {
  let off = 0;
  while (off < buf.length) {
    const n = fs.readSync(fd, buf, off, buf.length - off, pos + off);
    if (n <= 0) return false;
    off += n;
  }
  return true;
}

function readRangeFd(fd, start, end, maxBytes) {
  const len = end - start;
  if (len <= 0 || len > maxBytes) return null;
  const buf = Buffer.allocUnsafe(len);
  return readExactFd(fd, buf, start) ? buf : null;
}

function readBoxHeaderFd(fd, pos, limit, hdrBuf) {
  if (pos + 8 > limit || !readExactFd(fd, hdrBuf.subarray(0, 8), pos)) return null;
  const size32 = hdrBuf.readUInt32BE(0), type = hdrBuf.toString('ascii', 4, 8);
  let hdrLen = 8, boxSize = size32;
  if (size32 === 0) boxSize = limit - pos;
  else if (size32 === 1) {
    if (pos + 16 > limit || !readExactFd(fd, hdrBuf.subarray(8, 16), pos + 8)) return null;
    boxSize = Number(hdrBuf.readBigUInt64BE(8));
    hdrLen = 16;
  }
  if (!Number.isSafeInteger(boxSize) || boxSize < hdrLen || pos + boxSize > limit) return null;
  return { type, start: pos, payloadStart: pos + hdrLen, end: pos + boxSize };
}

function walkBoxesBuf(buf, start, end, onBox) {
  for (let pos = start; pos + 8 <= end; ) {
    const size32 = buf.readUInt32BE(pos), type = buf.toString('ascii', pos + 4, pos + 8);
    let hdrLen = 8, boxSize = size32;
    if (size32 === 0) boxSize = end - pos;
    else if (size32 === 1) {
      if (pos + 16 > end) break;
      boxSize = Number(buf.readBigUInt64BE(pos + 8));
      hdrLen = 16;
    }
    if (!Number.isSafeInteger(boxSize) || boxSize < hdrLen || pos + boxSize > end) break;
    const bEnd = pos + boxSize;
    onBox({ type, start: pos, payloadStart: pos + hdrLen, end: bEnd });
    pos = bEnd;
  }
}

function parseTiffIfd(buf, start, end, meta) {
  if (end - start < 10) return;
  const le = buf[start] === 0x49 && buf[start + 1] === 0x49 ? true : buf[start] === 0x4d && buf[start + 1] === 0x4d ? false : null;
  if (le === null) return;
  const u16 = (o) => (le ? buf.readUInt16LE(o) : buf.readUInt16BE(o));
  const u32 = (o) => (le ? buf.readUInt32LE(o) : buf.readUInt32BE(o));
  if (u16(start + 2) !== 42) return;
  const ifdOff = start + u32(start + 4);
  if (ifdOff < start + 8 || ifdOff + 2 > end) return;
  const count = u16(ifdOff);
  for (let i = 0; i < count; i++) {
    const e = ifdOff + 2 + i * 12;
    if (e + 12 > end) break;
    const tag = u16(e), ty = u16(e + 2), n = u32(e + 4), tsz = TIFF_TYPE_SZ[ty] || 0;
    if (!tsz || !n) continue;
    const blen = n * tsz;
    if (!Number.isSafeInteger(blen) || blen <= 0) continue;
    const vPos = blen <= 4 ? e + 8 : start + u32(e + 8);
    if (vPos < start || vPos + blen > end) continue;
    if (tag === 0x0112) {
      const ov = ty === 3 ? u16(vPos) : ty === 4 ? u32(vPos) : 0;
      if (ov >= 1 && ov <= 8) meta.orientation = ov;
    } else if (tag === 0x9003 || tag === 0x9004 || tag === 0x0132) {
      let sEnd = vPos;
      while (sEnd < vPos + blen && buf[sEnd] !== 0) sEnd++;
      const s = buf.toString('ascii', vPos, sEnd).trim();
      if (s) {
        if (tag === 0x9003) meta.dtOrig = s;
        else if (tag === 0x9004 && !meta.dtDig) meta.dtDig = s;
        else if (tag === 0x0132 && !meta.dtMod) meta.dtMod = s;
      }
    }
  }
}

function extractPrvwJpeg(buf) {
  let jpg = null;
  const scanAt = (off) => {
    walkBoxesBuf(buf, off, buf.length, (b) => {
      if (b.type === 'PRVW' && !jpg) {
        const skip8 = b.payloadStart + 8 < b.end ? findEmbeddedJpeg(buf, b.payloadStart + 8, b.end) : null;
        jpg = skip8 || findEmbeddedJpeg(buf, b.payloadStart, b.end);
      }
    });
  };
  scanAt(0);
  if (!jpg && buf.length > 8) scanAt(8);
  return jpg || findEmbeddedJpeg(buf, 0, buf.length);
}

// O(1) ISO-BMFF Canon CR3 reader: reads ONLY box headers, moov (CMT1/CMT2/THMB), and PRVW (~400 KB),
// NEVER reading the 35+ MB mdat RAW payload into memory.
export function parseCr3File(filePath) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const fileSize = fs.fstatSync(fd).size, hdrBuf = Buffer.allocUnsafe(16), uuidBuf = Buffer.allocUnsafe(16);
    const meta = { orientation: 0, dtOrig: null, dtDig: null, dtMod: null };
    let isCr3 = false, previewJpeg = null, thumbJpeg = null, pos = 0;
    while (pos < fileSize) {
      const box = readBoxHeaderFd(fd, pos, fileSize, hdrBuf);
      if (!box || box.end <= pos) break;
      if (box.type === 'ftyp') {
        const pay = readRangeFd(fd, box.payloadStart, box.end, 4096);
        if (pay && pay.length >= 4) {
          if (pay.toString('ascii', 0, 4) === 'crx ') isCr3 = true;
          else for (let o = 8; o + 4 <= pay.length; o += 4) if (pay.toString('ascii', o, o + 4) === 'crx ') { isCr3 = true; break; }
        }
      } else if (box.type === 'moov') {
        const moov = readRangeFd(fd, box.payloadStart, box.end, 4 * 1024 * 1024);
        if (moov) {
          walkBoxesBuf(moov, 0, moov.length, (mb) => {
            if (mb.type === 'uuid' && mb.payloadStart + 16 <= mb.end && moov.subarray(mb.payloadStart, mb.payloadStart + 16).toString('hex') === CANON_META_UUID) {
              walkBoxesBuf(moov, mb.payloadStart + 16, mb.end, (cb) => {
                if (cb.type === 'CMT1' || cb.type === 'CMT2') parseTiffIfd(moov, cb.payloadStart, cb.end, meta);
                else if (cb.type === 'THMB' && !thumbJpeg) thumbJpeg = findEmbeddedJpeg(moov, cb.payloadStart, cb.end);
              });
            }
          });
        }
      } else if (box.type === 'uuid' && !previewJpeg && box.payloadStart + 16 <= box.end) {
        if (readExactFd(fd, uuidBuf, box.payloadStart) && uuidBuf.toString('hex') === CANON_PRVW_UUID) {
          const prvwPay = readRangeFd(fd, box.payloadStart + 16, box.end, 16 * 1024 * 1024);
          if (prvwPay) previewJpeg = extractPrvwJpeg(prvwPay);
        }
      } else if (box.type === 'mdat') {
        // Never read mdat payload; stop immediately once preview is already extracted (standard Canon layout).
        if (previewJpeg) break;
      }
      pos = box.end;
    }
    let jpeg = previewJpeg || thumbJpeg;
    if (!jpeg) {
      const prefix = readRangeFd(fd, 0, Math.min(fileSize, 4 * 1024 * 1024), 4 * 1024 * 1024);
      if (prefix) jpeg = findLargestEmbeddedJpeg(prefix);
    }
    return { isCr3, jpeg, orientation: meta.orientation, dateTimeOriginal: meta.dtOrig || meta.dtDig || meta.dtMod || null };
  } finally {
    fs.closeSync(fd);
  }
}

function parseExifDateEpoch(str) {
  if (!str) return null;
  const m = String(str).match(/(\d{4}):(\d{2}):(\d{2})\s+(\d{2}):(\d{2}):(\d{2})/);
  if (!m) return null;
  const ms = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

const PS_WORKER = `Add-Type -AssemblyName System.Drawing
$jEnc = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
$jP = New-Object System.Drawing.Imaging.EncoderParameters(1); $jP.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [long]82)
$rfMap = @{2=4;3=2;4=6;5=5;6=1;7=7;8=3}
function Get-Dt($im) { try { if ($im.PropertyIdList -contains 0x9003) { return ([System.Text.Encoding]::ASCII.GetString($im.GetPropertyItem(0x9003).Value) -replace '\\0','').Trim() } } catch {}; return '' }
function Fix-O($im,[int]$fo) { try { $o=$fo; if ($o -le 0 -and ($im.PropertyIdList -contains 0x0112)) { $o=[int][BitConverter]::ToUInt16($im.GetPropertyItem(0x0112).Value,0) }; if ($rfMap.ContainsKey($o)) { $im.RotateFlip($rfMap[$o]) } } catch {} }
function Rsz($s,$m) { $sc=[Math]::Min(1.0,$m/[Math]::Max(1,[Math]::Max($s.Width,$s.Height))); $nw=[Math]::Max(1,[int][Math]::Round($s.Width*$sc)); $nh=[Math]::Max(1,[int][Math]::Round($s.Height*$sc)); $d=New-Object System.Drawing.Bitmap($nw,$nh,[System.Drawing.Imaging.PixelFormat]::Format24bppRgb); $g=[System.Drawing.Graphics]::FromImage($d); $g.InterpolationMode=7; $g.DrawImage($s,0,0,$nw,$nh); $g.Dispose(); return $d }
while (($ln=[Console]::In.ReadLine()) -ne $null) { if ($ln -eq 'QUIT') { break }; $p=$ln -split "\`t"; try {
  if ($p[0] -eq 'DECODE') { $fo=if($p.Length -gt 4){[int]$p[4]}else{0}; $s=[System.Drawing.Image]::FromFile($p[1]); $dt=Get-Dt $s; Fix-O $s $fo; $ow=$s.Width; $oh=$s.Height; $b=Rsz $s ([int]$p[2]); $s.Dispose(); $w=$b.Width; $h=$b.Height; $bd=$b.LockBits((New-Object System.Drawing.Rectangle(0,0,$w,$h)),1,[System.Drawing.Imaging.PixelFormat]::Format24bppRgb); $st=[Math]::Abs($bd.Stride); $rw=New-Object byte[] ($st*$h); [Runtime.InteropServices.Marshal]::Copy($bd.Scan0,$rw,0,$rw.Length); $b.UnlockBits($bd); $b.Dispose(); $o=New-Object byte[] ($w*$h*3); for($y=0;$y-lt$h;$y++){[Buffer]::BlockCopy($rw,$y*$st,$o,$y*$w*3,$w*3)}; [IO.File]::WriteAllBytes($p[3],$o); [Console]::Out.WriteLine("OK\`t$ow\`t$oh\`t$w\`t$h\`t$dt") }
  elseif ($p[0] -eq 'THUMB') { $fo=if($p.Length -gt 4){[int]$p[4]}else{0}; $s=[System.Drawing.Image]::FromFile($p[1]); Fix-O $s $fo; $b=Rsz $s ([int]$p[2]); $s.Dispose(); $b.Save($p[3],$jEnc,$jP); $b.Dispose(); [Console]::Out.WriteLine('OK') }
  elseif ($p[0] -eq 'ENCODE') { $w=[int]$p[2]; $h=[int]$p[3]; $bg=[IO.File]::ReadAllBytes($p[1]); $b=New-Object System.Drawing.Bitmap($w,$h,[System.Drawing.Imaging.PixelFormat]::Format24bppRgb); $bd=$b.LockBits((New-Object System.Drawing.Rectangle(0,0,$w,$h)),2,[System.Drawing.Imaging.PixelFormat]::Format24bppRgb); $st=[Math]::Abs($bd.Stride); $pd=New-Object byte[] ($st*$h); for($y=0;$y-lt$h;$y++){[Buffer]::BlockCopy($bg,$y*$w*3,$pd,$y*$st,$w*3)}; [Runtime.InteropServices.Marshal]::Copy($pd,0,$bd.Scan0,$pd.Length); $b.UnlockBits($bd); $b.Save($p[4],$jEnc,$jP); $b.Dispose(); [Console]::Out.WriteLine('OK') }
} catch { [Console]::Out.WriteLine("ERR\`t" + ($_.Exception.Message -replace '[\\r\\n]+',' ')) } }`;

const PY_WORKER = `import sys
from PIL import Image, ImageOps
OMAP = {2: Image.Transpose.FLIP_LEFT_RIGHT, 3: Image.Transpose.ROTATE_180, 4: Image.Transpose.FLIP_TOP_BOTTOM, 5: Image.Transpose.TRANSPOSE, 6: Image.Transpose.ROTATE_270, 7: Image.Transpose.TRANSVERSE, 8: Image.Transpose.ROTATE_90}
def fix_o(im, fo):
  if fo > 0: return im.transpose(OMAP[fo]) if fo in OMAP else im
  return ImageOps.exif_transpose(im)
for ln in sys.stdin:
  ln = ln.rstrip('\\r\\n')
  if ln == 'QUIT': break
  p = ln.split('\\t')
  try:
    if p[0] == 'DECODE':
      fo = int(p[4]) if len(p) > 4 else 0
      raw = Image.open(p[1]); dt = (raw.getexif().get(36867) or '')
      im = fix_o(raw, fo).convert('RGB'); ow, oh = im.size; me = int(p[2])
      if max(ow, oh) > me: im.thumbnail((me, me), Image.Resampling.LANCZOS)
      w, h = im.size; rgb = im.tobytes(); bgr = bytearray(len(rgb)); bgr[0::3], bgr[1::3], bgr[2::3] = rgb[2::3], rgb[1::3], rgb[0::3]
      open(p[3], 'wb').write(bgr); print(f'OK\\t{ow}\\t{oh}\\t{w}\\t{h}\\t{dt}', flush=True)
    elif p[0] == 'THUMB':
      fo = int(p[4]) if len(p) > 4 else 0
      im = fix_o(Image.open(p[1]), fo).convert('RGB'); im.thumbnail((int(p[2]), int(p[2])), Image.Resampling.LANCZOS); im.save(p[3], 'JPEG', quality=82); print('OK', flush=True)
    elif p[0] == 'ENCODE':
      w, h = int(p[2]), int(p[3]); bgr = open(p[1], 'rb').read(); rgb = bytearray(len(bgr)); rgb[0::3], rgb[1::3], rgb[2::3] = bgr[2::3], bgr[1::3], bgr[0::3]
      Image.frombytes('RGB', (w, h), bytes(rgb)).save(p[4], 'JPEG', quality=82); print('OK', flush=True)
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

function percentiles(arr) {
  if (!arr.length) return { p05: 0, p25: 0, p50: 0, p75: 0, p95: 0 };
  const s = arr.slice().sort((a, b) => a - b), q = (f) => Number(s[Math.min(s.length - 1, Math.round((s.length - 1) * f))].toFixed(2));
  return { p05: q(0.05), p25: q(0.25), p50: q(0.50), p75: q(0.75), p95: q(0.95) };
}
function hist10(arr) { const b = Array(10).fill(0); for (const v of arr) b[Math.min(9, Math.max(0, Math.floor(v / 10)))]++; return b; }

function renderHtml(data) {
  const safeJson = JSON.stringify(data).replace(/<\//g, '<\\/');
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>DarkKnight SDK Eval Scorecard (v0.32)</title><style>:root{--bg:#0d0e11;--panel:#16181e;--card:#1c1f27;--bdr:#2b303c;--txt:#e6e8ee;--mut:#8d96a8;--acc:#5b9bff;--ok:#2ecc71;--bad:#ef5350;--warn:#f5b041}*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--txt);font:13px/1.45 system-ui,-apple-system,sans-serif}header{position:sticky;top:0;z-index:20;background:rgba(13,14,17,.94);backdrop-filter:blur(8px);border-bottom:1px solid var(--bdr);padding:12px 18px;display:flex;flex-wrap:wrap;gap:10px;align-items:center;justify-content:space-between}.cal{display:flex;flex-wrap:wrap;gap:8px;align-items:center}.pill{background:var(--card);border:1px solid var(--bdr);border-radius:999px;padding:4px 10px;font-size:12px}.btn{background:var(--card);color:var(--txt);border:1px solid var(--bdr);border-radius:6px;padding:6px 10px;cursor:pointer;font-size:12px}.btn.pri{background:var(--acc);color:#08101c;border-color:var(--acc);font-weight:600}main{max-width:1440px;margin:0 auto;padding:16px 18px 40px}.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(165px,1fr));gap:10px;margin-bottom:14px}.kpi,.box,.grp{background:var(--panel);border:1px solid var(--bdr);border-radius:8px;padding:10px 12px}.kpi b{display:block;font-size:18px;margin-top:2px}.kpi span,.meta{color:var(--mut);font-size:11px;word-break:break-all}.charts{display:grid;grid-template-columns:repeat(auto-fit,minmax(290px,1fr));gap:12px;margin-bottom:16px}.bar-row{display:grid;grid-template-columns:125px 1fr 44px;gap:8px;align-items:center;margin:4px 0;font-size:12px}.bar{height:8px;background:#232734;border-radius:4px;overflow:hidden}.bar i{display:block;height:100%;background:var(--acc)}.hist{display:grid;grid-template-columns:repeat(10,1fr);gap:4px;align-items:end;height:86px;margin-top:8px}.hist div{display:flex;flex-direction:column;align-items:center;height:100%;justify-content:end}.hist i{width:100%;background:var(--acc);border-radius:3px 3px 0 0;min-height:2px}.hist span{font-size:10px;color:var(--mut);margin-top:3px}.tabs{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:14px}.tab{background:var(--panel);border:1px solid var(--bdr);color:var(--mut);border-radius:6px;padding:6px 10px;cursor:pointer}.tab.on{background:var(--acc);color:#08101c;border-color:var(--acc);font-weight:600}.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(295px,1fr));gap:12px}.card{background:var(--card);border:1px solid var(--bdr);border-radius:8px;overflow:hidden;display:flex;flex-direction:column;outline:none}.card:focus,.card.sel{box-shadow:0 0 0 2px var(--acc)}.card.j-ok{border-color:var(--ok)}.card.j-fp{border-color:var(--bad)}.card.j-edge{border-color:var(--warn)}.card img{width:100%;height:195px;object-fit:contain;background:#08090b}.ba{display:grid;grid-template-columns:1fr 1fr;gap:2px;background:#08090b;position:relative}.ba span{position:absolute;top:4px;font-size:10px;padding:1px 5px;border-radius:3px;background:rgba(0,0,0,.7)}.ba .b-l{left:4px}.ba .a-l{right:4px;color:var(--ok)}.body{padding:10px;display:flex;flex-direction:column;gap:6px;flex:1}.chips{display:flex;flex-wrap:wrap;gap:4px}.chip{background:#12141a;border:1px solid var(--bdr);border-radius:4px;padding:2px 6px;font-size:11px}.acts{display:grid;grid-template-columns:1fr 1fr 1fr;gap:5px;margin-top:auto}.acts button{padding:5px 4px;border-radius:5px;border:1px solid var(--bdr);background:#12141a;color:var(--txt);cursor:pointer;font-size:11px}.acts button.a-ok{background:#143822;border-color:var(--ok);color:#a7f3c9}.acts button.a-fp{background:#3d1616;border-color:var(--bad);color:#ffc2c2}.acts button.a-edge{background:#3b2c12;border-color:var(--warn);color:#fde3a7}.grp{margin-bottom:14px}</style></head><body><header><div><strong>DarkKnight SDK Eval Scorecard (v0.32.0)</strong> <span id="sub" style="color:var(--mut);margin-left:8px"></span></div><div class="cal"><span class="pill" id="cal-n">Labeled: 0</span><span class="pill" id="cal-p">Precision: —</span><span class="pill" id="cal-c">CFCR: —</span><span class="pill" title="Click a card then press 1=Correct, 2=False Positive, 3=Edge Case">Keys: 1 / 2 / 3</span><button class="btn pri" id="dl">Download labels.json</button><button class="btn" id="clr">Clear</button></div></header><main><div class="kpis" id="kpis"></div><div class="charts" id="charts"></div><div class="tabs" id="tabs"></div><div id="view"></div></main><script>
const D=${safeJson},KEY='dk_eval_labels_v32_'+(D.sourceDir||'default'),L=JSON.parse(localStorage.getItem(KEY)||'{}'),TABS=[['most_blurry','Most Blurry'],['low_confidence_focus','Unscoreable / Low Conf'],['borderline_focus','Borderline Focus'],['shallow_dof_candidates','Shallow DOF'],['most_overexposed','Most Overexposed'],['most_underexposed','Most Underexposed'],['blown_background_backlit','Blown BG / Backlit'],['high_motion_blur','Motion Blur'],['similar_groups','Similar / Burst Groups'],['strongest_auto_adjust','Auto Mode Before/After']];let cur=TABS[0][0],selKey=null;const esc=s=>String(s).replace(/[&<>"']/g,m=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[m])),save=()=>{localStorage.setItem(KEY,JSON.stringify(L));updateCal();};
function stats(){let ok=0,fp=0,ed=0,cf=0,cd=0;const per={};for(const [k,v] of Object.entries(L)){const b=k.split('::')[0];per[b]=per[b]||{ok:0,fp:0,ed:0};if(v==='correct'){ok++;per[b].ok++;}else if(v==='false_positive'){fp++;per[b].fp++;}else if(v==='edge_case'){ed++;per[b].ed++;}if(['most_blurry','most_overexposed','most_underexposed'].includes(b)&&v!=='edge_case'){cd++;if(v==='false_positive')cf++;}}return{ok,fp,ed,cf,cd,per};}function updateCal(){const s=stats();document.getElementById('cal-n').textContent=\`Labeled: \${s.ok+s.fp+s.ed} (✓\${s.ok} ✗\${s.fp} !\${s.ed})\`;document.getElementById('cal-p').textContent='Precision: '+(s.ok+s.fp?((s.ok/(s.ok+s.fp))*100).toFixed(1)+'%':'—');document.getElementById('cal-c').textContent='CFCR: '+(s.cd?((s.cf/s.cd)*100).toFixed(1)+'%':'—');document.querySelectorAll('.tab').forEach(el=>{const b=s.per[el.dataset.b];el.textContent=el.dataset.l+(b&&b.ok+b.fp?\` · \${Math.round(100*b.ok/(b.ok+b.fp))}%\`:'');});}function setJudge(b,id,val){const k=b+'::'+id;if(L[k]===val)delete L[k];else L[k]=val;selKey=k;save();renderView();}
function cardHtml(b,p){const k=b+'::'+p.id,j=L[k]||'',cls=(j==='correct'?'j-ok':j==='false_positive'?'j-fp':j==='edge_case'?'j-edge':'')+(selKey===k?' sel':''),e=p.autoEdits||{};const autoTxt=b==='strongest_auto_adjust'?\`<div class="chips"><span class="chip">Δ \${p.autoDelta}</span><span class="chip">Exp \${e.exposure}</span><span class="chip">WB \${e.temperature}/\${e.tint}</span><span class="chip">Con \${e.contrast}</span><span class="chip">Hi \${e.highlights} Sh \${e.shadows}</span><span class="chip">Vib \${e.vibrance} Dh \${e.dehaze}</span></div>\`:'';const img=p.afterThumb&&b==='strongest_auto_adjust'?\`<div class="ba"><span class="b-l">Before</span><span class="a-l">After Auto</span><img src="\${esc(p.thumb)}" loading="lazy"><img src="\${esc(p.afterThumb)}" loading="lazy"></div>\`:\`<img src="\${esc(p.thumb)}" loading="lazy">\`;return \`<div class="card \${cls}" tabindex="0" onclick="selKey='\${esc(k)}'">\${img}<div class="body"><strong>\${esc(p.fileName)}\${p.isWinner?' ★ Best Overall':''}</strong><div class="meta">\${esc(p.relativePath)} (\${p.width}×\${p.height})</div><div class="chips"><span class="chip">Sharp \${p.sharpness} (\${esc(p.focusVerdict||'-')})</span><span class="chip">Conf \${p.focusConfidence!=null?Math.round(p.focusConfidence*100)+'%':'-'}</span><span class="chip">Exp: \${esc(p.exposureVerdict||'-')} (\${p.subjectExposureEv!=null?p.subjectExposureEv+'EV':'-'})</span><span class="chip">Over \${p.overexposed}% · Sky \${p.upperSkyBlownPct??0}%</span><span class="chip">Under \${p.underexposed}% · DR \${p.dynamicRangeStops}st</span><span class="chip">Motion \${p.motionBlur} · \${esc(p.scene)}</span></div>\${autoTxt}<div class="acts"><button class="\${j==='correct'?'a-ok':''}" onclick="event.stopPropagation();setJudge('\${b}','\${esc(p.id)}','correct')">✓ Correct</button><button class="\${j==='false_positive'?'a-fp':''}" onclick="event.stopPropagation();setJudge('\${b}','\${esc(p.id)}','false_positive')">✗ False Pos</button><button class="\${j==='edge_case'?'a-edge':''}" onclick="event.stopPropagation();setJudge('\${b}','\${esc(p.id)}','edge_case')">! Edge Case</button></div></div></div>\`;}
function renderView(){const v=document.getElementById('view');if(cur==='similar_groups'){const gs=D.similarGroups||[];v.innerHTML=gs.length?gs.map(g=>\`<div class="grp"><div style="margin-bottom:8px"><strong>\${esc(g.id)} · \${esc(g.kind)} (\${g.members.length} photos · \${g.similarityPct}% · maxH=\${g.maxHamming})</strong></div><div class="grid">\${g.members.map(p=>cardHtml('similar_groups',p)).join('')}</div></div>\`).join(''):'<p class="meta">No similarity groups found in this sample.</p>';return;}const items=(D.buckets&&D.buckets[cur])||[];v.innerHTML=items.length?\`<div class="grid">\${items.map(p=>cardHtml(cur,p)).join('')}</div>\`:'<p class="meta">No photos matched this bucket.</p>';}
window.addEventListener('keydown',ev=>{if(!selKey||ev.target.tagName==='INPUT')return;const m={'1':'correct','2':'false_positive','3':'edge_case'}[ev.key];if(m){const [b,id]=selKey.split('::');setJudge(b,id,m);}});document.getElementById('sub').textContent=\`\${D.engine} · \${D.sourceDir}\`;document.getElementById('kpis').innerHTML=[['Analyzed / Total',\`\${D.analyzedCount} / \${D.discoveredTotal}\`],['Throughput',\`\${D.timing.photosPerSec} img/s (\${D.timing.msPerPhoto} ms)\`],['Median Sharp / Blur',\`\${D.percentiles.sharpness.p50} / \${D.percentiles.blurriness.p50}\`],['Similar Groups',\`\${D.similaritySummary.groupCount} (\${D.similaritySummary.duplicateGroupCount} dup · \${D.similaritySummary.burstGroupCount} burst)\`],['Total Elapsed',\`\${(D.timing.totalMs/1000).toFixed(2)} s\`]].map(([k,v])=>\`<div class="kpi"><span>\${k}</span><b>\${esc(v)}</b></div>\`).join('');const sh=D.sceneHistogram||{},smax=Math.max(1,...Object.values(sh)),pr=D.percentiles||{},bh=(D.histograms&&D.histograms.blurriness)||null,hmax=bh?Math.max(1,...bh):1;document.getElementById('charts').innerHTML=\`<div class="box"><strong>Scene Distribution</strong>\${Object.entries(sh).map(([k,v])=>\`<div class="bar-row"><span>\${esc(k)}</span><div class="bar"><i style="width:\${(v/smax*100).toFixed(1)}%"></i></div><span>\${v}</span></div>\`).join('')}</div><div class="box"><strong>Percentiles (p05 / p25 / p50 / p75 / p95)</strong>\${Object.entries(pr).map(([k,o])=>\`<div class="bar-row"><span>\${esc(k)}</span><div class="bar"><i style="width:\${Math.min(100,o.p50)}%"></i></div><span>\${o.p50}</span></div><div class="meta" style="margin:-2px 0 4px 132px">\${o.p05} / \${o.p25} / <b>\${o.p50}</b> / \${o.p75} / \${o.p95}</div>\`).join('')}</div>\`+(bh?\`<div class="box"><strong>Blurriness Score Histogram (0–100)</strong><div class="hist">\${bh.map((c,i)=>\`<div title="\${i*10}–\${i*10+10}: \${c} photos"><i style="height:\${Math.round(c/hmax*100)}%"></i><span>\${i*10}</span></div>\`).join('')}</div></div>\`:'');document.getElementById('tabs').innerHTML=TABS.map(([id,lbl])=>\`<button class="tab \${id===cur?'on':''}" data-b="\${id}" data-l="\${lbl}">\${lbl}</button>\`).join('');document.querySelectorAll('.tab').forEach(b=>b.onclick=()=>{cur=b.dataset.b;document.querySelectorAll('.tab').forEach(x=>x.classList.toggle('on',x===b));renderView();});document.getElementById('dl').onclick=()=>{const s=stats(),out={schemaVersion:'1.1',sourceDir:D.sourceDir,engine:D.engine,exportedAt:new Date().toISOString(),summary:{labeled:s.ok+s.fp+s.ed,precision:s.ok+s.fp?Number((s.ok/(s.ok+s.fp)).toFixed(4)):null,cfcr:s.cd?Number((s.cf/s.cd).toFixed(4)):null,perBucket:s.per},labels:Object.entries(L).map(([k,judgment])=>{const [bucket,photoId]=k.split('::');return{bucket,photoId,judgment};})};const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([JSON.stringify(out,null,2)],{type:'application/json'}));a.download='labels.json';a.click();};document.getElementById('clr').onclick=()=>{if(confirm('Clear all saved judgments?')){for(const k of Object.keys(L))delete L[k];save();renderView();}};updateCal();renderView();</script></body></html>`;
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
  const resolveSrc = (fp) => {
    if (path.extname(fp).toLowerCase() !== '.cr3') return { src: fp, forceOrient: 0, dt: null };
    const info = parseCr3File(fp);
    if (!info.jpeg) return null;
    fs.writeFileSync(cr3Scratch, info.jpeg);
    return { src: cr3Scratch, forceOrient: info.orientation || 0, dt: info.dateTimeOriginal };
  };
  const tMetrics = Date.now();
  try {
    for (const filePath of sampled) {
      const resolved = resolveSrc(filePath); if (!resolved) { failed++; continue; }
      const res = await worker.send(`DECODE\t${resolved.src}\t640\t${rawScratch}\t${resolved.forceOrient}`);
      if (!res.startsWith('OK\t')) { failed++; continue; }
      const parts = res.split('\t'), ow = +parts[1], oh = +parts[2], w = +parts[3], h = +parts[4], dtStr = resolved.dt || parts[5] || '';
      const captureEpoch = parseExifDateEpoch(dtStr) ?? Math.floor(fs.statSync(filePath).mtimeMs / 1000);
      const tA = Date.now(), { metrics, autoEdits } = analyzeBgrV31(fs.readFileSync(rawScratch), w, h);
      autoAdjustMs += Math.max(0, Date.now() - tA);
      const rel = path.relative(srcRoot, filePath).replace(/\\/g, '/'), id = createHash('sha1').update(rel).digest('hex').slice(0, 12), r2 = (v) => Number(v.toFixed(2));
      rows.push({
        id, fileName: path.basename(filePath), relativePath: rel, filePath, forceOrient: resolved.forceOrient, thumb: `thumbs/${id}.jpg`, width: ow, height: oh, captureEpoch,
        sharpness: r2(metrics.focus.sharpness), subjectSharpness: r2(metrics.focus.subjectSharpness), blurriness: r2(metrics.focus.blurriness),
        focusConfidence: r2(metrics.focus.focusConfidence), evaluableTileFraction: r2(metrics.focus.evaluableTileFraction), focusVerdict: metrics.focus.verdict,
        motionBlur: r2(metrics.focus.motionBlur), bokehFraction: r2(metrics.focus.bokehFraction), hasShallowDof: metrics.focus.hasShallowDof,
        backFocusSuspect: metrics.focus.backFocusSuspect,
        overexposed: r2(metrics.overexposed), blownHighlights: r2(metrics.exposure.blown), upperSkyBlownPct: r2(metrics.exposure.upperSkyBlownPct),
        saturatedChannelClip: r2(metrics.exposure.satClip), specularGlintPct: r2(metrics.exposure.specGlint),
        underexposed: r2(metrics.underexposed), crushedShadows: r2(metrics.exposure.crushed),
        dynamicRangeStops: r2(metrics.exposure.drStops), subjectExposureEv: r2(metrics.exposure.subjectEv), exposureVerdict: metrics.exposure.verdict,
        noiseLevel: r2(metrics.noiseLevel), scene: autoEdits.effectiveScene === 'HighKey' ? 'High-Key' : metrics.scene,
        autoDelta: r2(autoEdits.autoDelta), autoEdits: autoEdits.edits, fp: metrics.fp,
      });
    }
    const metricsMs = Math.max(1, Date.now() - tMetrics), tSim = Date.now(), allGroups = clusterSimilarV31(rows), similarityMs = Date.now() - tSim;
    const dupCnt = allGroups.filter((g) => g.kind === 'Duplicate').length, groupedPhotos = allGroups.reduce((s, g) => s + g.memberIndices.length, 0), topGroups = allGroups.slice(0, 20);
    const top = (arr, cap, score) => arr.slice().sort((a, b) => score(b) - score(a) || a.fileName.localeCompare(b.fileName)).slice(0, cap);
    const bySc = new Map(); for (const r of rows) { if (!bySc.has(r.scene)) bySc.set(r.scene, []); bySc.get(r.scene).push(r); }
    const buckets = {
      most_blurry: top(rows.filter((r) => r.focusConfidence >= 0.30), 25, (r) => r.blurriness),
      low_confidence_focus: top(rows.filter((r) => r.focusConfidence < 0.30), 25, (r) => -r.focusConfidence),
      borderline_focus: top(rows.filter((r) => r.focusConfidence >= 0.30 && r.blurriness >= 40 && r.blurriness <= 70), 25, (r) => -Math.abs(r.blurriness - 55)),
      shallow_dof_candidates: top(rows.filter((r) => r.hasShallowDof), 25, (r) => r.bokehFraction),
      most_overexposed: top(rows, 25, (r) => r.overexposed),
      most_underexposed: top(rows, 25, (r) => r.underexposed),
      blown_background_backlit: top(rows.filter((r) => r.exposureVerdict === 'blown-background-only' || r.scene === 'Backlit'), 25, (r) => r.blownHighlights + (r.scene === 'Backlit' ? 10 : 0)),
      high_motion_blur: top(rows, 25, (r) => r.motionBlur),
      strongest_auto_adjust: roundRobin([...bySc.keys()].sort().map((k) => bySc.get(k).sort((a, b) => b.autoDelta - a.autoDelta)), 20),
    };
    const mined = new Map();
    for (const list of Object.values(buckets)) for (const r of list) mined.set(r.id, r);
    for (const g of topGroups) for (const idx of g.memberIndices) mined.set(rows[idx].id, rows[idx]);
    const autoIds = new Set(buckets.strongest_auto_adjust.map((r) => r.id));
    for (const r of mined.values()) {
      const resolved = resolveSrc(r.filePath); if (!resolved) continue;
      const fo = r.forceOrient ?? resolved.forceOrient ?? 0;
      await worker.send(`THUMB\t${resolved.src}\t420\t${path.join(thumbsDir, `${r.id}.jpg`)}\t${fo}`);
      if (autoIds.has(r.id)) {
        const dRes = await worker.send(`DECODE\t${resolved.src}\t420\t${rawScratch}\t${fo}`);
        if (dRes.startsWith('OK\t')) {
          const ps = dRes.split('\t'), tw = +ps[3], th = +ps[4];
          fs.writeFileSync(afterScratch, applyAutoEditsV2Bgr(fs.readFileSync(rawScratch), r.autoEdits));
          const aName = `${r.id}_after.jpg`;
          if ((await worker.send(`ENCODE\t${afterScratch}\t${tw}\t${th}\t${path.join(thumbsDir, aName)}`)).startsWith('OK')) r.afterThumb = `thumbs/${aName}`;
        }
      }
    }
    const clean = (r, isWinner) => { const { filePath: _f, fp: _h, forceOrient: _o, ...pub } = r; return isWinner === undefined ? pub : { ...pub, isWinner }; };
    const sceneHistogram = {}, focusVerdictHist = {}, expVerdictHist = {};
    for (const r of rows) {
      sceneHistogram[r.scene] = (sceneHistogram[r.scene] || 0) + 1;
      focusVerdictHist[r.focusVerdict] = (focusVerdictHist[r.focusVerdict] || 0) + 1;
      expVerdictHist[r.exposureVerdict] = (expVerdictHist[r.exposureVerdict] || 0) + 1;
    }
    const payload = {
      schemaVersion: '1.1', engine: 'node-eval-v0.32', generatedAt: new Date().toISOString(), sourceDir: srcRoot,
      sampleSize: cfg.all ? discovered.length : cfg.sample, discoveredTotal: discovered.length, analyzedCount: rows.length, failedCount: failed, seed: cfg.seed,
      timing: { scanMs, metricsMs, similarityMs, autoAdjustMs, totalMs: Date.now() - t0, msPerPhoto: rows.length ? Number((metricsMs / rows.length).toFixed(2)) : 0, photosPerSec: rows.length ? Number((rows.length / (metricsMs / 1000)).toFixed(2)) : 0 },
      percentiles: { sharpness: percentiles(rows.map((r) => r.sharpness)), blurriness: percentiles(rows.map((r) => r.blurriness)), overexposed: percentiles(rows.map((r) => r.overexposed)), underexposed: percentiles(rows.map((r) => r.underexposed)), noiseLevel: percentiles(rows.map((r) => r.noiseLevel)), dynamicRangeStops: percentiles(rows.map((r) => r.dynamicRangeStops)) },
      histograms: { sharpness: hist10(rows.map((r) => r.sharpness)), blurriness: hist10(rows.map((r) => r.blurriness)) },
      sceneHistogram, focusVerdictHistogram: focusVerdictHist, exposureVerdictHistogram: expVerdictHist,
      similaritySummary: { groupCount: allGroups.length, duplicateGroupCount: dupCnt, burstGroupCount: allGroups.length - dupCnt, groupedPhotoCount: groupedPhotos },
      buckets: Object.fromEntries(Object.entries(buckets).map(([k, v]) => [k, v.map((r) => clean(r))])),
      similarGroups: topGroups.map((g) => ({ id: g.id, kind: g.kind, similarityPct: g.similarityPct, maxHamming: g.maxHamming, winnerId: g.winnerId, members: g.memberIndices.map((idx) => clean(rows[idx], rows[idx].id === g.winnerId)) })),
    };
    fs.writeFileSync(path.join(outDir, 'eval_metrics.json'), JSON.stringify(payload, null, 2));
    fs.writeFileSync(path.join(outDir, 'eval_report.html'), renderHtml(payload));
    console.log(`DarkKnight v0.32 Eval: ${rows.length}/${discovered.length} photos (failed=${failed}, ${payload.timing.photosPerSec} img/s, ${payload.timing.msPerPhoto} ms/img) -> ${outDir}`);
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

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => { console.error(err.message || err); process.exit(1); });
}
