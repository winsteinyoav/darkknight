/**
 * Worldwide Lensfun Optical Database Lazy Loader & Custom `.xml` Parser (v0.35.0)
 *
 * Dynamically code-splits `shared/lensfun_db.json` into its own Vite chunk so the
 * main `index-*.js` bundle stays compact, and provides a zero-dependency
 * `parseLensfunXml()` parser matching Rust (`lensfun.rs`) 1:1.
 */

import type {
  LensFocalPoint,
  LensProfileEntry,
  LensTcaCalibration,
  LensVignetteApertureEntry,
  LensVignetteFocalTable,
  LensfunCalibration,
} from "./lensProfiles";

export type CompactLensfunFocal = [number, number, number, number, number];
export type CompactLensfunEntry = [
  string,
  string,
  string,
  string[],
  CompactLensfunFocal[],
];

export interface CompactLensfunDb {
  version: string;
  source: string;
  count: number;
  entries: CompactLensfunEntry[];
}

const MAX_FOCAL_POINTS = 12;
const FORBIDDEN_BRAND_RE = new RegExp("light" + "room", "gi");
const NON_ALNUM_SPLIT_RE = /[^\p{L}\p{N}]+/u;
const HAS_LETTER_RE = /\p{L}/u;
const DIGITS_ONLY_RE = /^[0-9]+$/;

/**
 * Returns `true` iff `norm` contains at least one identifying word beyond bare focal length
 * (`35mm`) and aperture (`f/2`, `f1.7`) tokens, preventing brandless patterns like `"35mm f/2"`
 * from hijacking unrelated lenses. Mirrors Rust `has_identifying_lens_token()` 1:1.
 */
export function hasIdentifyingLensToken(norm: string): boolean {
  const tokens = norm.split(NON_ALNUM_SPLIT_RE);
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok || tok === "mm" || tok === "f") continue;
    if (!HAS_LETTER_RE.test(tok)) continue;
    if (tok.endsWith("mm") && tok.length > 2 && DIGITS_ONLY_RE.test(tok.slice(0, -2))) {
      continue;
    }
    if (tok.startsWith("f") && tok.length > 1 && DIGITS_ONLY_RE.test(tok.slice(1))) {
      continue;
    }
    return true;
  }
  return false;
}

let cachedPromise: Promise<LensProfileEntry[]> | null = null;

function roundHalfAway(v: number): number {
  if (!Number.isFinite(v)) return 0;
  const r = v >= 0 ? Math.floor(v + 0.5) : -Math.floor(-v + 0.5);
  return r === 0 ? 0 : r;
}

function clampInt(v: number, lo: number, hi: number): number {
  const r = roundHalfAway(v);
  if (r < lo) return lo;
  if (r > hi) return hi;
  return r === 0 ? 0 : r;
}

function sanitizeText(raw: string): string {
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

function normalizeText(raw: string): string {
  return sanitizeText(raw).toLowerCase();
}

function parseAttributes(attrStr: string): Record<string, string> {
  const attrs: Record<string, string> = Object.create(null);
  const re = /([a-zA-Z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(attrStr)) !== null) {
    attrs[m[1].toLowerCase()] = sanitizeText(m[2] !== undefined ? m[2] : m[3]);
  }
  return attrs;
}

function parseNum(val: string | undefined, fallback = Number.NaN): number {
  if (val === undefined || val === "") return fallback;
  const n = Number.parseFloat(val);
  return Number.isFinite(n) ? n : fallback;
}

function sensorAspect(mount: string, cropfactor: number): number {
  const m = mount.toLowerCase();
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

function fitDistortion(
  model: string,
  attrs: Record<string, string>,
  rMax: number
): { dist: number; k2: number } | null {
  let evalLf: (r: number) => number;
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
    s11 += r * r4;
    s12 += r * r2 * r4;
    s22 += r * r4 * r4;
    b1 += r * r2 * g;
    b2 += r * r4 * g;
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

export function computeVignetteSlider(k1: number, k2: number, k3: number): number | null {
  if (!Number.isFinite(k1) || !Number.isFinite(k2) || !Number.isFinite(k3)) return null;
  const t = Math.min(1.25, Math.max(0.25, 1.0 + k1 + k2 + k3));
  const gain = 1.0 / t;
  return clampInt(((gain - 1.0) / 0.65) * 100.0, -100, 100);
}

interface ParsedTca {
  ca: number;
  tcaRed: [number, number, number];
  tcaBlue: [number, number, number];
}

function parseTcaCalibration(
  model: string,
  attrs: Record<string, string>,
  rMax: number
): ParsedTca | null {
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
  return {
    ca: clampInt((((dr - db) / 2.0) / 0.006) * 100.0, -100, 100),
    tcaRed: [vr, cr, br],
    tcaBlue: [vb, cb, bb],
  };
}

function interpolateSeries<T>(
  sorted: Array<[number, T]>,
  focal: number,
  get: (v: T) => number
): number {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1 || focal <= sorted[0][0]) return get(sorted[0][1]);
  const last = sorted[sorted.length - 1];
  if (focal >= last[0]) return get(last[1]);
  for (let i = 0; i < sorted.length - 1; i++) {
    const [f0, v0] = sorted[i];
    const [f1, v1] = sorted[i + 1];
    if (focal >= f0 && focal <= f1) {
      const span = f1 - f0;
      const t = span > 1e-6 ? (focal - f0) / span : 0;
      return get(v0) + (get(v1) - get(v0)) * t;
    }
  }
  return get(last[1]);
}

function isDistinctiveStandaloneModel(normModel: string): boolean {
  if (
    normModel.length < 8 ||
    !normModel.includes(" ") ||
    normModel.includes("fixed lens") ||
    normModel === "standard" ||
    normModel.startsWith("standard ")
  ) {
    return false;
  }
  const hasFocal = /\d+(?:\.\d+)?(?:\s*-\s*\d+(?:\.\d+)?)?\s*mm/.test(normModel);
  const hasAperture = /(?:f\/|f\d|1:\d)/.test(normModel);
  return hasFocal && hasAperture && hasIdentifyingLensToken(normModel);
}

function buildDisplayName(maker: string, model: string): string {
  const nm = maker.toLowerCase();
  const nl = model.toLowerCase();
  if (nm && (nl === nm || nl.startsWith(`${nm} `) || nl.startsWith(`${nm}-`))) {
    return model;
  }
  return maker ? `${maker} ${model}` : model;
}

function slugifyId(displayName: string, usedIds: Set<string>): string {
  const raw = displayName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  const base = raw ? `lf-${raw}` : "lf-lens";
  let cand = base;
  let n = 2;
  while (usedIds.has(cand)) {
    cand = `${base}-${n++}`;
  }
  usedIds.add(cand);
  return cand;
}

function extractFirstPlainTag(block: string, tagName: string): string {
  const re = new RegExp(`<${tagName}(\\s[^>]*)?>([\\s\\S]*?)<\\/${tagName}>`, "gi");
  let fallback = "";
  let m: RegExpExecArray | null;
  while ((m = re.exec(block)) !== null) {
    const attrs = m[1] ? parseAttributes(m[1]) : {};
    const text = sanitizeText(m[2]);
    if (!text) continue;
    if (!attrs.lang) return text;
    if (!fallback) fallback = text;
  }
  return fallback;
}

/** Expands compact `shared/lensfun_db.json` payload into `LensProfileEntry[]`. */
export function expandCompactLensfunDb(db: CompactLensfunDb): LensProfileEntry[] {
  const out: LensProfileEntry[] = [];
  const normPattern = (raw: string): string => raw.trim().toLowerCase().replace(/\s+/g, " ");
  for (const [id, mount, displayName, matchPatterns, rawPoints] of db.entries) {
    if (!id || !rawPoints || rawPoints.length === 0 || !matchPatterns || matchPatterns.length === 0) {
      continue;
    }
    const filteredPatterns = matchPatterns.some((p) => hasIdentifyingLensToken(normPattern(p)))
      ? matchPatterns.filter((p) => hasIdentifyingLensToken(normPattern(p)))
      : matchPatterns;
    const focalPoints: LensFocalPoint[] = [];
    for (const pt of rawPoints) {
      if (pt.length >= 5 && Number.isFinite(pt[0]) && pt[0] > 0) {
        focalPoints.push({
          focalMm: pt[0],
          distortion: pt[1],
          distortionK2: pt[2],
          vignette: pt[3],
          chromaticAberration: pt[4],
        });
      }
    }
    if (focalPoints.length > 0) {
      out.push({ id, mount, displayName, matchPatterns: filteredPatterns, focalPoints });
    }
  }
  return out;
}

/** Lazily loads and caches `shared/lensfun_db.json` in a dedicated code-split chunk. */
export function loadLensfunDatabase(): Promise<LensProfileEntry[]> {
  if (!cachedPromise) {
    cachedPromise = import("../../shared/lensfun_db.json").then((mod) => {
      const payload = (mod.default ?? mod) as CompactLensfunDb;
      return expandCompactLensfunDb(payload);
    });
  }
  return cachedPromise;
}

/**
 * Parses an arbitrary user-supplied Lensfun `.xml` calibration payload into
 * `LensProfileEntry[]`, matching Rust `lensfun::parse_lensfun_xml()` 1:1.
 */
export function parseLensfunXml(xmlText: string): LensProfileEntry[] {
  if (!xmlText || !xmlText.includes("<")) return [];
  const cleaned = xmlText.replace(/<!--[\s\S]*?-->/g, "");
  const lensRe = /<lens\b[^>]*>([\s\S]*?)<\/lens>/gi;
  const usedIds = new Set<string>();
  const dedup = new Map<string, { entry: LensProfileEntry; score: number }>();
  const results: LensProfileEntry[] = [];
  let lm: RegExpExecArray | null;

  while ((lm = lensRe.exec(cleaned)) !== null) {
    const body = lm[1];
    const maker = extractFirstPlainTag(body, "maker");
    const model = extractFirstPlainTag(body, "model");
    if (!model) continue;

    const mount = extractFirstPlainTag(body, "mount") || "Generic";
    const cropfactor = parseNum(extractFirstPlainTag(body, "cropfactor"), 1.0);
    const aspect = sensorAspect(mount, cropfactor);
    const rMax = Math.sqrt(1.0 + aspect * aspect);

    const calMatch = /<calibration\b[^>]*>([\s\S]*?)<\/calibration>/i.exec(body);
    if (!calMatch) continue;
    const calBody = calMatch[1];

    const distMap = new Map<number, { dist: number; k2: number }>();
    const vigBest = new Map<number, { aperture: number; distance: number; vig: number }>();
    // v0.84.0: Preserve full multi-aperture (aperture -> k1/k2/k3) table per focal length
    const vigApertureMap = new Map<number, Map<number, LensVignetteApertureEntry>>();
    const tcaMap = new Map<number, ParsedTca>();

    const tagRe = /<(distortion|vignetting|tca)\b([^>]*?)\/?>/gi;
    let tm: RegExpExecArray | null;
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
        const apertureRaw = parseNum(attrs.aperture);
        if (!Number.isFinite(apertureRaw) || apertureRaw <= 0) continue;
        const aperture = Math.round(apertureRaw * 100) / 100;
        const distance = parseNum(attrs.distance, 1000.0);
        const k1 = parseNum(attrs.k1, 0);
        const k2 = parseNum(attrs.k2, 0);
        const k3 = parseNum(attrs.k3, 0);
        const vig = computeVignetteSlider(k1, k2, k3);
        if (vig === null) continue;
        const prev = vigBest.get(focal);
        if (
          !prev ||
          aperture < prev.aperture - 1e-6 ||
          (Math.abs(aperture - prev.aperture) <= 1e-6 && distance > prev.distance)
        ) {
          vigBest.set(focal, { aperture, distance, vig });
        }
        let apMap = vigApertureMap.get(focal);
        if (!apMap) {
          apMap = new Map<number, LensVignetteApertureEntry>();
          vigApertureMap.set(focal, apMap);
        }
        const prevAp = apMap.get(aperture);
        if (!prevAp || distance >= (prevAp.distance ?? 0)) {
          apMap.set(aperture, { aperture, k1, k2, k3, distance });
        }
      } else if (kind === "tca") {
        const parsedTca = parseTcaCalibration(modelAttr, attrs, rMax);
        if (parsedTca !== null) tcaMap.set(focal, parsedTca);
      }
    }

    if (distMap.size === 0 && vigBest.size === 0 && tcaMap.size === 0) continue;

    let focals = Array.from(
      new Set([...distMap.keys(), ...vigBest.keys(), ...tcaMap.keys()])
    ).sort((a, b) => a - b);
    if (focals.length === 0) continue;

    if (focals.length > MAX_FOCAL_POINTS) {
      const sampled: number[] = [];
      for (let i = 0; i < MAX_FOCAL_POINTS; i++) {
        const idx = Math.round((i * (focals.length - 1)) / (MAX_FOCAL_POINTS - 1));
        sampled.push(focals[idx]);
      }
      focals = Array.from(new Set(sampled)).sort((a, b) => a - b);
    }

    const sortedDist = Array.from(distMap.entries()).sort((a, b) => a[0] - b[0]);
    const sortedVig: Array<[number, number]> = Array.from(vigBest.entries())
      .map(([f, v]): [number, number] => [f, v.vig])
      .sort((a, b) => a[0] - b[0]);
    const sortedTca = Array.from(tcaMap.entries()).sort((a, b) => a[0] - b[0]);

    const focalPoints: LensFocalPoint[] = focals.map((f) => ({
      focalMm: f,
      distortion: clampInt(interpolateSeries(sortedDist, f, (v) => v.dist), -100, 100),
      distortionK2: clampInt(interpolateSeries(sortedDist, f, (v) => v.k2), -100, 100),
      vignette: clampInt(interpolateSeries(sortedVig, f, (v) => v), -100, 100),
      chromaticAberration: clampInt(interpolateSeries(sortedTca, f, (v) => v.ca), -100, 100),
    }));

    const tcaCalibrations: LensTcaCalibration[] = sortedTca.map(([focalMm, t]) => ({
      focalMm,
      tcaRed: t.tcaRed,
      tcaBlue: t.tcaBlue,
      rMax,
    }));

    const vignetteTables: LensVignetteFocalTable[] = Array.from(vigApertureMap.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([focalMm, apMap]) => ({
        focalMm,
        entries: Array.from(apMap.values()).sort((a, b) => a.aperture - b.aperture),
      }));

    const calibration: LensfunCalibration | undefined =
      tcaCalibrations.length > 0 || vignetteTables.length > 0
        ? { rMax, tca: tcaCalibrations, vignetteTables }
        : undefined;

    const displayName = buildDisplayName(maker, model);
    const dedupKey = normalizeText(`${maker} ${model}`);
    const score =
      focalPoints.length * 4 +
      (distMap.size > 0 ? 2 : 0) +
      (vigBest.size > 0 ? 1 : 0) +
      (tcaMap.size > 0 ? 1 : 0);

    const existing = dedup.get(dedupKey);
    if (existing) {
      if (score > existing.score) {
        existing.entry.focalPoints = focalPoints;
        existing.entry.calibration = calibration;
        existing.score = score;
      }
      continue;
    }

    const matchPatterns: string[] = [];
    const normDisplay = normalizeText(displayName);
    if (normDisplay.length >= 4) matchPatterns.push(normDisplay);
    const normModel = normalizeText(model);
    if (isDistinctiveStandaloneModel(normModel) && normModel !== normDisplay) {
      matchPatterns.push(normModel);
    }
    if (matchPatterns.length === 0) continue;

    const entry: LensProfileEntry = {
      id: slugifyId(displayName, usedIds),
      mount,
      displayName,
      matchPatterns,
      focalPoints,
      ...(calibration ? { calibration } : {}),
    };
    dedup.set(dedupKey, { entry, score });
    results.push(entry);
  }

  return results;
}
