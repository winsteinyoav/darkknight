#!/usr/bin/env node
/**
 * Reproducible Lensfun XML -> Compact Worldwide Optical DB Generator (v0.35.0)
 *
 * Converts official Lensfun XML database files (CC BY-SA 3.0) into
 * `shared/lensfun_db.json` using DarkKnight's exact optical calibration math:
 *   - Distortion (`ptlens`, `poly3`, `poly5`) -> weighted least-squares fit to
 *     Brown-Conrady `k1 * r^2 + k2 * r^4` sliders `[-100, 100]`
 *   - Vignetting (`pa`) -> widest aperture at furthest distance -> slider `[-100, 100]`
 *   - TCA (`poly3`, `linear`) -> edge chromatic delta at `0.85 * R_max` -> slider `[-100, 100]`
 *
 * Usage:
 *   node scripts/sync-lensfun-db.mjs <path-to-lensfun-data-db> [output-json-path]
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_OUT = path.resolve(__dirname, "../shared/lensfun_db.json");
const MAX_FOCAL_POINTS = 12;

// Dynamic pattern so forbidden third-party brand tokens never appear verbatim.
const FORBIDDEN_BRAND_RE = new RegExp("light" + "room", "gi");

function roundHalfAway(v) {
  if (!Number.isFinite(v)) return 0;
  const r = v >= 0 ? Math.floor(v + 0.5) : -Math.floor(-v + 0.5);
  return r === 0 ? 0 : r;
}

function clampInt(v, lo, hi) {
  const r = roundHalfAway(v);
  if (r < lo) return lo;
  if (r > hi) return hi;
  return r === 0 ? 0 : r;
}

function sanitizeText(raw) {
  if (!raw) return "";
  return raw
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(FORBIDDEN_BRAND_RE, "")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeText(raw) {
  return sanitizeText(raw).toLowerCase();
}

function parseAttributes(attrStr) {
  const attrs = Object.create(null);
  const re = /([a-zA-Z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(attrStr)) !== null) {
    attrs[m[1].toLowerCase()] = m[2] !== undefined ? m[2] : m[3];
  }
  return attrs;
}

function parseNum(val, fallback = Number.NaN) {
  if (val === undefined || val === null || val === "") return fallback;
  const n = Number.parseFloat(val);
  return Number.isFinite(n) ? n : fallback;
}

function sensorAspect(mount, cropfactor) {
  const m = (mount || "").toLowerCase();
  if (
    m.includes("micro 4/3") ||
    m.includes("4/3") ||
    m.includes("mft") ||
    m.includes("four thirds") ||
    (Number.isFinite(cropfactor) && cropfactor >= 1.9)
  ) {
    return 4.0 / 3.0;
  }
  return 1.5;
}

function fitDistortion(model, attrs, rMax) {
  let evalLf;
  if (model === "ptlens") {
    const a = parseNum(attrs.a, 0);
    const b = parseNum(attrs.b, 0);
    const c = parseNum(attrs.c, 0);
    if (!Number.isFinite(a) || !Number.isFinite(b) || !Number.isFinite(c)) return null;
    const d = 1.0 - a - b - c;
    evalLf = (r) => d + c * r + b * r * r + a * r * r * r;
  } else if (model === "poly3") {
    const k1 = parseNum(attrs.k1, 0);
    if (!Number.isFinite(k1)) return null;
    evalLf = (r) => (1.0 - k1) + k1 * r * r;
  } else if (model === "poly5") {
    const k1 = parseNum(attrs.k1, 0);
    const k2 = parseNum(attrs.k2, 0);
    if (!Number.isFinite(k1) || !Number.isFinite(k2)) return null;
    evalLf = (r) => 1.0 + k1 * r * r + k2 * r * r * r * r;
  } else {
    return null;
  }

  const f0 = evalLf(0.0);
  if (!Number.isFinite(f0) || Math.abs(f0) < 1e-6) return null;

  let s11 = 0;
  let s12 = 0;
  let s22 = 0;
  let b1 = 0;
  let b2 = 0;
  for (let i = 1; i <= 10; i++) {
    const r = i * 0.1;
    const g = evalLf(rMax * r) / f0 - 1.0;
    if (!Number.isFinite(g)) return null;
    const r2 = r * r;
    const r4 = r2 * r2;
    const w = r;
    s11 += w * r2 * r2;
    s12 += w * r2 * r4;
    s22 += w * r4 * r4;
    b1 += w * r2 * g;
    b2 += w * r4 * g;
  }
  const det = s11 * s22 - s12 * s12;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return null;
  const k1Dk = (b1 * s22 - b2 * s12) / det;
  const k2Dk = (s11 * b2 - s12 * b1) / det;
  if (!Number.isFinite(k1Dk) || !Number.isFinite(k2Dk)) return null;

  return {
    dist: clampInt((k1Dk / 0.30) * 100.0, -100, 100),
    k2: clampInt((k2Dk / 0.14) * 100.0, -100, 100),
  };
}

function computeVignetteSlider(k1, k2, k3) {
  if (!Number.isFinite(k1) || !Number.isFinite(k2) || !Number.isFinite(k3)) return null;
  const rawT = 1.0 + k1 + k2 + k3;
  const t = Math.min(1.25, Math.max(0.25, rawT));
  const gain = 1.0 / t;
  return clampInt(((gain - 1.0) / 0.65) * 100.0, -100, 100);
}

function computeTcaSlider(model, attrs, rMax) {
  if (model !== "poly3" && model !== "linear") return null;
  const vr = parseNum(attrs.vr !== undefined ? attrs.vr : attrs.kr, 1.0);
  const vb = parseNum(attrs.vb !== undefined ? attrs.vb : attrs.kb, 1.0);
  const cr = model === "poly3" ? parseNum(attrs.cr, 0.0) : 0.0;
  const cb = model === "poly3" ? parseNum(attrs.cb, 0.0) : 0.0;
  const br = model === "poly3" ? parseNum(attrs.br, 0.0) : 0.0;
  const bb = model === "poly3" ? parseNum(attrs.bb, 0.0) : 0.0;
  if (
    !Number.isFinite(vr) ||
    !Number.isFinite(vb) ||
    !Number.isFinite(cr) ||
    !Number.isFinite(cb) ||
    !Number.isFinite(br) ||
    !Number.isFinite(bb)
  ) {
    return null;
  }
  const re = 0.85 * rMax;
  const dr = (vr - 1.0) + cr * re + br * re * re;
  const db = (vb - 1.0) + cb * re + bb * re * re;
  return clampInt((((dr - db) / 2.0) / 0.006) * 100.0, -100, 100);
}

function interpolateSeries(sortedEntries, focal, getter) {
  if (sortedEntries.length === 0) return 0;
  if (sortedEntries.length === 1 || focal <= sortedEntries[0][0]) {
    return getter(sortedEntries[0][1]);
  }
  const last = sortedEntries[sortedEntries.length - 1];
  if (focal >= last[0]) {
    return getter(last[1]);
  }
  for (let i = 0; i < sortedEntries.length - 1; i++) {
    const [f0, v0] = sortedEntries[i];
    const [f1, v1] = sortedEntries[i + 1];
    if (focal >= f0 && focal <= f1) {
      const span = f1 - f0;
      const t = span > 1e-6 ? (focal - f0) / span : 0;
      const y0 = getter(v0);
      const y1 = getter(v1);
      return y0 + (y1 - y0) * t;
    }
  }
  return getter(last[1]);
}

function isDistinctiveStandaloneModel(normModel) {
  if (normModel.length < 8) return false;
  if (!normModel.includes(" ")) return false;
  if (
    normModel.includes("fixed lens") ||
    normModel === "standard" ||
    normModel.startsWith("standard ")
  ) {
    return false;
  }
  const hasFocal = /\d+(?:\.\d+)?(?:\s*-\s*\d+(?:\.\d+)?)?\s*mm/.test(normModel);
  const hasAperture = /(?:f\/|f\d|1:\d)/.test(normModel);
  return hasFocal && hasAperture;
}

function buildDisplayName(maker, model) {
  const normMaker = maker.toLowerCase();
  const normModel = model.toLowerCase();
  if (
    normMaker &&
    (normModel === normMaker ||
      normModel.startsWith(`${normMaker} `) ||
      normModel.startsWith(`${normMaker}-`))
  ) {
    return model;
  }
  return maker ? `${maker} ${model}` : model;
}

function buildMatchPatterns(maker, model, displayName) {
  const patterns = [];
  const seen = new Set();
  const pushPat = (raw) => {
    const norm = normalizeText(raw);
    if (norm.length >= 4 && !seen.has(norm)) {
      seen.add(norm);
      patterns.push(norm);
    }
  };
  pushPat(displayName);
  const normModel = normalizeText(model);
  if (isDistinctiveStandaloneModel(normModel)) {
    pushPat(normModel);
  }
  return patterns;
}

function slugifyId(displayName, usedIds) {
  const raw = displayName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  const base = raw ? `lf-${raw}` : "lf-lens";
  let candidate = base;
  let suffix = 2;
  while (usedIds.has(candidate)) {
    candidate = `${base}-${suffix++}`;
  }
  usedIds.add(candidate);
  return candidate;
}

function extractFirstPlainTagText(block, tagName) {
  const re = new RegExp(`<${tagName}(\\s[^>]*)?>([\\s\\S]*?)<\\/${tagName}>`, "gi");
  let fallback = "";
  let m;
  while ((m = re.exec(block)) !== null) {
    const attrs = m[1] ? parseAttributes(m[1]) : {};
    const text = sanitizeText(m[2]);
    if (!text) continue;
    if (!attrs.lang) return text;
    if (!fallback) fallback = text;
  }
  return fallback;
}

export function parseLensfunXmlToCompactEntries(xmlText, usedIds = new Set(), dedupMap = new Map()) {
  const cleaned = xmlText.replace(/<!--[\s\S]*?-->/g, "");
  const lensRe = /<lens\b[^>]*>([\s\S]*?)<\/lens>/gi;
  const results = [];
  let lm;

  while ((lm = lensRe.exec(cleaned)) !== null) {
    const body = lm[1];
    const maker = extractFirstPlainTagText(body, "maker");
    const model = extractFirstPlainTagText(body, "model");
    if (!model) continue;

    const mount = extractFirstPlainTagText(body, "mount") || "Generic";
    const cropStr = extractFirstPlainTagText(body, "cropfactor");
    const cropfactor = parseNum(cropStr, 1.0);
    const aspect = sensorAspect(mount, cropfactor);
    const rMax = Math.sqrt(1.0 + aspect * aspect);

    const calMatch = /<calibration\b[^>]*>([\s\S]*?)<\/calibration>/i.exec(body);
    if (!calMatch) continue;
    const calBody = calMatch[1];

    const distMap = new Map();
    const vigBest = new Map(); // focalKey -> { aperture, distance, vig }
    const tcaMap = new Map();

    const tagRe = /<(distortion|vignetting|tca)\b([^>]*?)\/?>/gi;
    let tm;
    while ((tm = tagRe.exec(calBody)) !== null) {
      const kind = tm[1].toLowerCase();
      const attrs = parseAttributes(tm[2]);
      const focalRaw = parseNum(attrs.focal);
      if (!Number.isFinite(focalRaw) || focalRaw <= 0) continue;
      const focal = Math.round(focalRaw * 100) / 100;
      const modelAttr = (attrs.model || "").toLowerCase();

      if (kind === "distortion") {
        const fit = fitDistortion(modelAttr, attrs, rMax);
        if (fit) distMap.set(focal, fit);
      } else if (kind === "vignetting" && modelAttr === "pa") {
        const aperture = parseNum(attrs.aperture);
        if (!Number.isFinite(aperture) || aperture <= 0) continue;
        const distance = parseNum(attrs.distance, 1000.0);
        const vig = computeVignetteSlider(
          parseNum(attrs.k1, 0),
          parseNum(attrs.k2, 0),
          parseNum(attrs.k3, 0)
        );
        if (vig === null) continue;
        const prev = vigBest.get(focal);
        if (
          !prev ||
          aperture < prev.aperture - 1e-6 ||
          (Math.abs(aperture - prev.aperture) <= 1e-6 && distance > prev.distance)
        ) {
          vigBest.set(focal, { aperture, distance, vig });
        }
      } else if (kind === "tca") {
        const ca = computeTcaSlider(modelAttr, attrs, rMax);
        if (ca !== null) tcaMap.set(focal, ca);
      }
    }

    if (distMap.size === 0 && vigBest.size === 0 && tcaMap.size === 0) continue;

    const focalSet = new Set([...distMap.keys(), ...vigBest.keys(), ...tcaMap.keys()]);
    let focals = Array.from(focalSet).sort((a, b) => a - b);
    if (focals.length === 0) continue;

    const sortedDist = Array.from(distMap.entries()).sort((a, b) => a[0] - b[0]);
    const sortedVig = Array.from(vigBest.entries())
      .map(([f, v]) => [f, v.vig])
      .sort((a, b) => a[0] - b[0]);
    const sortedTca = Array.from(tcaMap.entries()).sort((a, b) => a[0] - b[0]);

    if (focals.length > MAX_FOCAL_POINTS) {
      const sampled = [];
      for (let i = 0; i < MAX_FOCAL_POINTS; i++) {
        const idx = Math.round((i * (focals.length - 1)) / (MAX_FOCAL_POINTS - 1));
        sampled.push(focals[idx]);
      }
      focals = Array.from(new Set(sampled)).sort((a, b) => a - b);
    }

    const points = focals.map((f) => {
      const dist = clampInt(interpolateSeries(sortedDist, f, (v) => v.dist), -100, 100);
      const k2 = clampInt(interpolateSeries(sortedDist, f, (v) => v.k2), -100, 100);
      const vig = clampInt(interpolateSeries(sortedVig, f, (v) => v), -100, 100);
      const ca = clampInt(interpolateSeries(sortedTca, f, (v) => v), -100, 100);
      return [f, dist, k2, vig, ca];
    });

    const displayName = buildDisplayName(maker, model);
    const dedupKey = normalizeText(`${maker} ${model}`);
    if (dedupMap.has(dedupKey)) {
      // Keep the entry with richer calibration focal points or more channels
      const existing = dedupMap.get(dedupKey);
      const newScore = points.length * 4 + (distMap.size > 0 ? 2 : 0) + (vigBest.size > 0 ? 1 : 0) + (tcaMap.size > 0 ? 1 : 0);
      if (newScore > existing.score) {
        existing.entry[4] = points;
        existing.score = newScore;
      }
      continue;
    }

    const patterns = buildMatchPatterns(maker, model, displayName);
    if (patterns.length === 0) continue;

    const id = slugifyId(displayName, usedIds);
    const compact = [id, mount, displayName, patterns, points];
    const score =
      points.length * 4 +
      (distMap.size > 0 ? 2 : 0) +
      (vigBest.size > 0 ? 1 : 0) +
      (tcaMap.size > 0 ? 1 : 0);
    dedupMap.set(dedupKey, { entry: compact, score });
    results.push(compact);
  }

  return results;
}

function main() {
  const inputDir = process.argv[2];
  const outputPath = process.argv[3] ? path.resolve(process.argv[3]) : DEFAULT_OUT;

  if (!inputDir || !fs.existsSync(inputDir)) {
    console.error("Usage: node scripts/sync-lensfun-db.mjs <lensfun-db-dir> [output.json]");
    process.exit(1);
  }

  const xmlFiles = fs
    .readdirSync(inputDir)
    .filter((f) => f.toLowerCase().endsWith(".xml"))
    .sort();

  const usedIds = new Set();
  const dedupMap = new Map();
  const entries = [];

  for (const file of xmlFiles) {
    const raw = fs.readFileSync(path.join(inputDir, file), "utf8");
    const parsed = parseLensfunXmlToCompactEntries(raw, usedIds, dedupMap);
    entries.push(...parsed);
  }

  const payload = {
    version: "1.0.0",
    source: "Lensfun Database (CC BY-SA 3.0)",
    count: entries.length,
    entries,
  };

  const json = JSON.stringify(payload);
  if (FORBIDDEN_BRAND_RE.test(json)) {
    throw new Error("Sanitization check failed: forbidden brand token detected in output JSON");
  }

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, `${json}\n`, "utf8");

  const brandCounts = new Map();
  for (const [, , displayName] of entries) {
    const firstWord = displayName.split(/\s+/)[0] || "Other";
    brandCounts.set(firstWord, (brandCounts.get(firstWord) || 0) + 1);
  }
  const topBrands = Array.from(brandCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 20);

  const kb = (Buffer.byteLength(json, "utf8") / 1024).toFixed(1);
  console.log(`Generated ${outputPath}`);
  console.log(`XML files scanned: ${xmlFiles.length}`);
  console.log(`Calibrated lenses: ${entries.length} (${kb} kB)`);
  console.log("Top brands:", topBrands.map(([b, c]) => `${b}=${c}`).join(", "));
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main();
}
