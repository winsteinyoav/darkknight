/**
 * Canonical Curated 18-Lens + Worldwide Lensfun Optical Profile DB (v0.35.0 / ARCH-065)
 *
 * - Keeps the 18 curated flagship profiles synchronous (`shared/lens_profiles.json`)
 *   with zero main-bundle bloat.
 * - Lazily code-splits and indexes the worldwide Lensfun optical catalog
 *   (`shared/lensfun_db.json`) via `ensureLensfunDbLoaded()`.
 * - Supports user-imported custom Lensfun `.xml` calibrations via `importLensfunXml()`.
 */

import rawLensProfiles from "../../shared/lens_profiles.json";
import { computeLensAutoScale } from "./lensWatermarkMath";
import {
  computeVignetteSlider,
  hasIdentifyingLensToken,
  loadLensfunDatabase,
  parseLensfunXml,
} from "./lensfunLoader";

export { hasIdentifyingLensToken };

export interface LensVignetteApertureEntry {
  aperture: number;
  k1: number;
  k2: number;
  k3: number;
  distance?: number;
}

export interface LensTcaCalibration {
  focalMm: number;
  tcaRed: [number, number, number]; // [vr, cr, br]
  tcaBlue: [number, number, number]; // [vb, cb, bb]
  rMax: number;
}

export interface LensVignetteFocalTable {
  focalMm: number;
  entries: LensVignetteApertureEntry[]; // sorted ascending by aperture f-number
}

export interface LensfunCalibration {
  rMax: number;
  tca: LensTcaCalibration[];
  vignetteTables: LensVignetteFocalTable[];
}

export interface LensFocalPoint {
  focalMm: number;
  distortion: number;
  distortionK2?: number;
  vignette: number;
  chromaticAberration: number;
}

export interface LensProfileEntry {
  id: string;
  mount: string;
  displayName: string;
  matchPatterns: string[];
  focalPoints: LensFocalPoint[];
  calibration?: LensfunCalibration;
}

export interface LensProfilesDatabase {
  version: string;
  profiles: LensProfileEntry[];
}

export interface LensProfileMatchOptions {
  /** Shooting aperture f-number (e.g. 1.4, 2.8, 4.0, 8.0). */
  aperture?: number | null;
  /** Image aspect ratio `width / height` (clamped to `[0.25, 4.0]`; defaults to `1.5`). */
  aspectRatio?: number | null;
}

export interface MatchedLensProfile {
  profile: LensProfileEntry;
  shortName: string;
  badgeLabel: string;
  focalMm: number;
  distortion: number;
  distortionK2: number;
  vignette: number;
  vignetteCoeffs?: [number, number, number];
  chromaticAberration: number;
  caBlue?: number;
  tcaRed?: [number, number, number];
  tcaBlue?: [number, number, number];
  framingScale: number;
}

export type LensProfileCorrection = MatchedLensProfile;

interface IndexedLensEntry {
  entry: LensProfileEntry;
  brandMask: bigint;
  normPatterns: ReadonlyArray<readonly [string, string]>;
}

const DB = rawLensProfiles as LensProfilesDatabase;

export const LENS_PROFILES_VERSION: string = DB.version;
export const BUILTIN_LENS_PROFILES: readonly LensProfileEntry[] = Object.freeze(DB.profiles);

/** Normalizes an EXIF lens model string (trim, lowercase, collapse whitespace). */
export function normalizeLensName(raw: string): string {
  return raw.trim().toLowerCase().replace(/\s+/g, " ");
}

const isAsciiDigit = (c: number): boolean => c >= 48 && c <= 57;
const isAsciiAlnum = (c: number): boolean =>
  (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
const isWhitespaceCode = (c: number, ch: string): boolean =>
  c === 32 || (c >= 9 && c <= 13) || (c > 127 && /\s/.test(ch));

/**
 * Canonicalizes a normalized lowercase lens string for space- and `f/`-tolerant matching
 * (`f/2.8` == `f2.8`), returning `{ compact, indexMap }` where `indexMap[i]` is the exact
 * UTF-16 offset in `norm` corresponding to `compact[i]`. Mirrors Rust 1:1.
 */
export function canonicalizeLensCompactWithMap(norm: string): {
  compact: string;
  indexMap: number[];
} {
  let compact = "";
  const indexMap: number[] = [];
  const len = norm.length;
  for (let i = 0; i < len; i++) {
    const ch = norm[i];
    const code = norm.charCodeAt(i);
    if (isWhitespaceCode(code, ch)) {
      continue;
    }
    if (
      code === 47 &&
      compact.length > 0 &&
      compact.charCodeAt(compact.length - 1) === 102 &&
      i + 1 < len &&
      isAsciiDigit(norm.charCodeAt(i + 1))
    ) {
      continue;
    }
    compact += ch;
    indexMap.push(i);
  }
  return { compact, indexMap };
}

/** Canonical compact representation of a normalized lens pattern for pre-indexed matching. */
export function canonicalizeLensCompact(norm: string): string {
  return canonicalizeLensCompactWithMap(norm).compact;
}

/**
 * Matches `patCompact` inside `(hayNorm, hayCompact, hayMap)` while enforcing token and
 * numeric boundaries in `hayNorm` so `"35mm f/2"` never matches `"12-35mm f/2.8"` and
 * `"e 85mm f1.8"` never matches `"fe 85mm f1.8"`. Mirrors Rust 1:1.
 */
export function boundaryPatternMatches(
  hayNorm: string,
  hayCompact: string,
  hayMap: readonly number[],
  patCompact: string
): boolean {
  const patLen = patCompact.length;
  if (patLen === 0) return false;
  let idx = hayCompact.indexOf(patCompact, 0);
  if (idx === -1) return false;

  const firstCode = patCompact.charCodeAt(0);
  const lastCode = patCompact.charCodeAt(patLen - 1);
  const firstIsDigit = isAsciiDigit(firstCode);
  const firstIsAlnum = isAsciiAlnum(firstCode);
  const lastIsDigit = isAsciiDigit(lastCode);
  const normLen = hayNorm.length;
  const compactLen = hayCompact.length;

  while (idx !== -1) {
    const origStart = hayMap[idx];
    const origEnd = hayMap[idx + patLen - 1] + 1;
    const prev = origStart > 0 ? hayNorm.charCodeAt(origStart - 1) : -1;
    const next = origEnd < normLen ? hayNorm.charCodeAt(origEnd) : -1;

    const leftOk = firstIsDigit
      ? prev === -1 || (!isAsciiAlnum(prev) && prev !== 46 && prev !== 45)
      : firstIsAlnum
        ? prev === -1 || !isAsciiAlnum(prev)
        : true;

    let rightOk = true;
    if (lastIsDigit) {
      const blockedRange =
        next === 45 && origEnd + 1 < normLen && isAsciiDigit(hayNorm.charCodeAt(origEnd + 1));
      rightOk = (next === -1 || (!isAsciiDigit(next) && next !== 46)) && !blockedRange;
    }

    if (leftOk && rightOk) return true;
    const nextFrom = idx + 1;
    if (nextFrom >= compactLen) break;
    idx = hayCompact.indexOf(patCompact, nextFrom);
  }
  return false;
}

const BRAND_TABLE =
  "canon|rf-s|ef-s|ef-m;nikon|nikkor;sony|oss;fujifilm|fujinon;sigma;tamron;" +
  "olympus|zuiko|om digital|om system;panasonic|lumix;" +
  "leica|summilux|summicron|elmarit|noctilux|vario-elmarit;pentax;" +
  "zeiss|batis|loxia|touit|otus|milvus|distagon|planar|sonnar|biogon|vario-tessar;" +
  "samyang|rokinon|walimex;tokina;viltrox;" +
  "voigtlander|voigtländer|nokton|ultron|color-skopar|heliar|apo-lanthar;" +
  "mamiya;minolta;konica;ricoh;hasselblad;samsung;fujian;meike;ttartisan;7artisans;" +
  "laowa|venus optics;irix;sirui;yongnuo;schneider;vivitar;cosina;contax;yashica;" +
  "mitakon|zhongyi;zenitar;kodak;gopro;dji;apple|iphone;google|pixel";

const BRAND_GROUPS: ReadonlyArray<{ bit: bigint; tokens: readonly string[] }> = BRAND_TABLE.split(
  ";"
).map((group, idx) => ({
  bit: 1n << BigInt(idx),
  tokens: group.split("|"),
}));

function containsBrandToken(norm: string, tok: string): boolean {
  let from = 0;
  const normLen = norm.length;
  const tokLen = tok.length;
  while (from < normLen) {
    const idx = norm.indexOf(tok, from);
    if (idx === -1) return false;
    const end = idx + tokLen;
    const prev = idx > 0 ? norm.charCodeAt(idx - 1) : -1;
    const next = end < normLen ? norm.charCodeAt(end) : -1;
    const leftOk = prev === -1 || !isAsciiAlnum(prev);
    const rightOk =
      next === -1 || !isAsciiAlnum(next) || (tok === "rf-s" && isAsciiDigit(next));
    if (leftOk && rightOk) return true;
    from = idx + 1;
  }
  return false;
}

/**
 * Extracts a canonical maker/brand bitmask from a normalized lens string for
 * fast cross-brand anti-collision checks. Mirrors Rust `extract_lens_brand_mask()` 1:1.
 */
export function extractLensBrandMask(norm: string): bigint {
  let mask = 0n;
  for (let i = 0; i < BRAND_GROUPS.length; i++) {
    const group = BRAND_GROUPS[i];
    const tokens = group.tokens;
    for (let j = 0; j < tokens.length; j++) {
      if (containsBrandToken(norm, tokens[j])) {
        mask |= group.bit;
        break;
      }
    }
  }
  return mask;
}

/** Returns `true` when neither side identifies a brand or both share at least one brand bit. */
export function brandsCompatible(inputMask: bigint, profileMask: bigint): boolean {
  return inputMask === 0n || profileMask === 0n || (inputMask & profileMask) !== 0n;
}

const cleanInt = (value: number): number => {
  const rounded = Math.round(value);
  return rounded === 0 ? 0 : rounded;
};

function indexEntry(entry: LensProfileEntry): IndexedLensEntry {
  const brandMask = extractLensBrandMask(normalizeLensName(entry.displayName));
  const normPatterns: Array<readonly [string, string]> = [];
  for (const raw of entry.matchPatterns) {
    const norm = normalizeLensName(raw);
    if (norm) {
      normPatterns.push([norm, canonicalizeLensCompact(norm)]);
    }
  }
  return { entry, brandMask, normPatterns };
}

const CURATED_INDEXED: readonly IndexedLensEntry[] = BUILTIN_LENS_PROFILES.map(indexEntry);

let lensfunLoaded = false;
let lensfunProfiles: LensProfileEntry[] = [];
let lensfunIndexed: IndexedLensEntry[] = [];
let customProfiles: LensProfileEntry[] = [];
let customIndexed: IndexedLensEntry[] = [];

/** Returns `true` once the lazy worldwide Lensfun database chunk has been loaded. */
export function isLensfunDbLoaded(): boolean {
  return lensfunLoaded;
}

/** Returns the number of loaded worldwide Lensfun profiles (0 until lazily loaded). */
export function getLensfunProfileCount(): number {
  return lensfunProfiles.length;
}

/**
 * Lazily loads the code-split worldwide Lensfun optical catalog (`shared/lensfun_db.json`)
 * and pre-indexes match patterns once for sub-millisecond lookups.
 * Returns the total number of active optical profiles across all tiers.
 */
export async function ensureLensfunDbLoaded(): Promise<number> {
  if (!lensfunLoaded) {
    const loaded = await loadLensfunDatabase();
    if (!lensfunLoaded) {
      lensfunProfiles = loaded;
      lensfunIndexed = loaded.map(indexEntry);
      lensfunLoaded = true;
    }
  }
  return customProfiles.length + BUILTIN_LENS_PROFILES.length + lensfunProfiles.length;
}

/**
 * Returns all currently active optical profiles (custom XML + 18 curated flagship +
 * loaded worldwide Lensfun catalog).
 */
export function getAllLensProfiles(): readonly LensProfileEntry[] {
  return [...customProfiles, ...BUILTIN_LENS_PROFILES, ...lensfunProfiles];
}

/**
 * Parses and registers user-supplied Lensfun `.xml` calibration profiles in memory.
 * Imported custom profiles take priority over built-in profiles on match.
 */
export function importLensfunXml(xmlText: string): LensProfileEntry[] {
  const parsed = parseLensfunXml(xmlText);
  if (parsed.length === 0) return [];
  const byId = new Map<string, LensProfileEntry>();
  for (const existing of customProfiles) {
    byId.set(existing.id, existing);
  }
  for (const entry of parsed) {
    byId.set(entry.id, entry);
  }
  customProfiles = Array.from(byId.values());
  customIndexed = customProfiles.map(indexEntry);
  return parsed;
}

/** Clears all user-imported custom XML lens profiles (used for resets & tests). */
export function clearCustomLensProfiles(): void {
  customProfiles = [];
  customIndexed = [];
}

/** Concise label for the Develop Lens Corrections badge (e.g. "Canon RF-S 18-45mm"). */
export function formatShortLensName(displayName: string): string {
  const shortened = displayName
    .replace(/\s+(?:F\d|f\/|R\s+LM|IS\s|STM|USM|GM|VR|ASPH).*$/i, "")
    .trim();
  return shortened.length > 0 ? shortened : displayName;
}

function interpolateFocalPoints(
  points: readonly LensFocalPoint[],
  focalMm: number
): {
  distortion: number;
  distortionK2: number;
  vignette: number;
  chromaticAberration: number;
} {
  const first = points[0];
  const last = points[points.length - 1];
  const k2Of = (pt: LensFocalPoint): number =>
    typeof pt.distortionK2 === "number" && Number.isFinite(pt.distortionK2)
      ? pt.distortionK2
      : 0;
  if (points.length === 1 || focalMm <= first.focalMm) {
    return {
      distortion: cleanInt(first.distortion),
      distortionK2: cleanInt(k2Of(first)),
      vignette: cleanInt(first.vignette),
      chromaticAberration: cleanInt(first.chromaticAberration),
    };
  }
  if (focalMm >= last.focalMm) {
    return {
      distortion: cleanInt(last.distortion),
      distortionK2: cleanInt(k2Of(last)),
      vignette: cleanInt(last.vignette),
      chromaticAberration: cleanInt(last.chromaticAberration),
    };
  }
  for (let i = 0; i < points.length - 1; i++) {
    const lo = points[i];
    const hi = points[i + 1];
    if (focalMm >= lo.focalMm && focalMm <= hi.focalMm) {
      const span = hi.focalMm - lo.focalMm;
      const t = span > 1e-6 ? (focalMm - lo.focalMm) / span : 0;
      const loK2 = k2Of(lo);
      const hiK2 = k2Of(hi);
      return {
        distortion: cleanInt(lo.distortion + (hi.distortion - lo.distortion) * t),
        distortionK2: cleanInt(loK2 + (hiK2 - loK2) * t),
        vignette: cleanInt(lo.vignette + (hi.vignette - lo.vignette) * t),
        chromaticAberration: cleanInt(
          lo.chromaticAberration + (hi.chromaticAberration - lo.chromaticAberration) * t
        ),
      };
    }
  }
  return {
    distortion: cleanInt(last.distortion),
    distortionK2: cleanInt(k2Of(last)),
    vignette: cleanInt(last.vignette),
    chromaticAberration: cleanInt(last.chromaticAberration),
  };
}

function attenuateVignetteForAperture(
  vignette: number,
  aperture?: number | null
): number {
  if (typeof aperture !== "number" || !Number.isFinite(aperture) || aperture <= 2.8) {
    return cleanInt(vignette);
  }
  const stopsAbove = Math.max(0.0, Math.log2(aperture / 2.8));
  const factor = 1.0 / (1.0 + 0.55 * stopsAbove);
  return cleanInt(vignette * factor);
}

/**
 * Smoothly interpolates multi-aperture Lensfun `(k1, k2, k3)` vignette tables
 * in `log2(fNumber)` space so f/1.4, f/2.8, f/4, and f/8 each receive physically
 * calibrated radial falloff polynomials instead of a scalar approximation.
 */
export function interpolateVignetteApertureTable(
  entries: readonly LensVignetteApertureEntry[],
  aperture?: number | null
): [number, number, number] {
  if (entries.length === 0) return [0, 0, 0];
  const sorted =
    entries.length > 1
      ? [...entries].sort((a, b) => a.aperture - b.aperture)
      : entries;
  const first = sorted[0];
  const last = sorted[sorted.length - 1];
  if (typeof aperture !== "number" || !Number.isFinite(aperture) || aperture <= 0) {
    return [first.k1, first.k2, first.k3];
  }
  if (aperture <= first.aperture) {
    return [first.k1, first.k2, first.k3];
  }
  if (sorted.length === 1) {
    const stopsAbove = Math.max(0.0, Math.log2(aperture / Math.max(first.aperture, 0.5)));
    const factor = 1.0 / (1.0 + 0.55 * stopsAbove);
    return [first.k1 * factor, first.k2 * factor, first.k3 * factor];
  }
  if (aperture >= last.aperture) {
    return [last.k1, last.k2, last.k3];
  }
  const logAp = Math.log2(aperture);
  for (let i = 0; i < sorted.length - 1; i++) {
    const lo = sorted[i];
    const hi = sorted[i + 1];
    if (aperture >= lo.aperture && aperture <= hi.aperture) {
      if (Math.abs(aperture - lo.aperture) <= 1e-6) {
        return [lo.k1, lo.k2, lo.k3];
      }
      if (Math.abs(aperture - hi.aperture) <= 1e-6) {
        return [hi.k1, hi.k2, hi.k3];
      }
      const logLo = Math.log2(Math.max(lo.aperture, 0.5));
      const logHi = Math.log2(Math.max(hi.aperture, 0.5));
      const span = logHi - logLo;
      const t = span > 1e-6 ? (logAp - logLo) / span : 0;
      return [
        lo.k1 + (hi.k1 - lo.k1) * t,
        lo.k2 + (hi.k2 - lo.k2) * t,
        lo.k3 + (hi.k3 - lo.k3) * t,
      ];
    }
  }
  return [last.k1, last.k2, last.k3];
}

export function interpolateVignetteFocalTables(
  tables: readonly LensVignetteFocalTable[],
  focalMm: number,
  aperture?: number | null
): [number, number, number] | null {
  if (tables.length === 0) return null;
  if (tables.length === 1 || focalMm <= tables[0].focalMm) {
    return interpolateVignetteApertureTable(tables[0].entries, aperture);
  }
  const last = tables[tables.length - 1];
  if (focalMm >= last.focalMm) {
    return interpolateVignetteApertureTable(last.entries, aperture);
  }
  for (let i = 0; i < tables.length - 1; i++) {
    const lo = tables[i];
    const hi = tables[i + 1];
    if (focalMm >= lo.focalMm && focalMm <= hi.focalMm) {
      const span = hi.focalMm - lo.focalMm;
      const t = span > 1e-6 ? (focalMm - lo.focalMm) / span : 0;
      const cLo = interpolateVignetteApertureTable(lo.entries, aperture);
      const cHi = interpolateVignetteApertureTable(hi.entries, aperture);
      return [
        cLo[0] + (cHi[0] - cLo[0]) * t,
        cLo[1] + (cHi[1] - cLo[1]) * t,
        cLo[2] + (cHi[2] - cLo[2]) * t,
      ];
    }
  }
  return interpolateVignetteApertureTable(last.entries, aperture);
}

function interpolateTcaCalibration(
  tcaList: readonly LensTcaCalibration[],
  focalMm: number
): { tcaRed: [number, number, number]; tcaBlue: [number, number, number]; rMax: number } | null {
  if (tcaList.length === 0) return null;
  if (tcaList.length === 1 || focalMm <= tcaList[0].focalMm) {
    return {
      tcaRed: [...tcaList[0].tcaRed] as [number, number, number],
      tcaBlue: [...tcaList[0].tcaBlue] as [number, number, number],
      rMax: tcaList[0].rMax,
    };
  }
  const last = tcaList[tcaList.length - 1];
  if (focalMm >= last.focalMm) {
    return {
      tcaRed: [...last.tcaRed] as [number, number, number],
      tcaBlue: [...last.tcaBlue] as [number, number, number],
      rMax: last.rMax,
    };
  }
  for (let i = 0; i < tcaList.length - 1; i++) {
    const lo = tcaList[i];
    const hi = tcaList[i + 1];
    if (focalMm >= lo.focalMm && focalMm <= hi.focalMm) {
      const span = hi.focalMm - lo.focalMm;
      const t = span > 1e-6 ? (focalMm - lo.focalMm) / span : 0;
      return {
        tcaRed: [
          lo.tcaRed[0] + (hi.tcaRed[0] - lo.tcaRed[0]) * t,
          lo.tcaRed[1] + (hi.tcaRed[1] - lo.tcaRed[1]) * t,
          lo.tcaRed[2] + (hi.tcaRed[2] - lo.tcaRed[2]) * t,
        ],
        tcaBlue: [
          lo.tcaBlue[0] + (hi.tcaBlue[0] - lo.tcaBlue[0]) * t,
          lo.tcaBlue[1] + (hi.tcaBlue[1] - lo.tcaBlue[1]) * t,
          lo.tcaBlue[2] + (hi.tcaBlue[2] - lo.tcaBlue[2]) * t,
        ],
        rMax: lo.rMax + (hi.rMax - lo.rMax) * t,
      };
    }
  }
  return {
    tcaRed: [...last.tcaRed] as [number, number, number],
    tcaBlue: [...last.tcaBlue] as [number, number, number],
    rMax: last.rMax,
  };
}

function findBestIndexedMatch(
  indexed: readonly IndexedLensEntry[],
  normalized: string,
  compact: string,
  indexMap: readonly number[],
  inputBrands: bigint
): LensProfileEntry | null {
  let bestEntry: LensProfileEntry | null = null;
  let bestLen = -1;
  for (let i = 0; i < indexed.length; i++) {
    const item = indexed[i];
    if (!brandsCompatible(inputBrands, item.brandMask)) continue;
    const pats = item.normPatterns;
    for (let j = 0; j < pats.length; j++) {
      const pat = pats[j][0];
      const patCompact = pats[j][1];
      if (
        pat.length > bestLen &&
        boundaryPatternMatches(normalized, compact, indexMap, patCompact)
      ) {
        bestLen = pat.length;
        bestEntry = item.entry;
      }
    }
  }
  return bestEntry;
}

function findFirstIndexedMatch(
  indexed: readonly IndexedLensEntry[],
  normalized: string,
  compact: string,
  indexMap: readonly number[],
  inputBrands: bigint
): LensProfileEntry | null {
  for (let i = 0; i < indexed.length; i++) {
    const item = indexed[i];
    if (!brandsCompatible(inputBrands, item.brandMask)) continue;
    const pats = item.normPatterns;
    for (let j = 0; j < pats.length; j++) {
      if (boundaryPatternMatches(normalized, compact, indexMap, pats[j][1])) {
        return item.entry;
      }
    }
  }
  return null;
}

/**
 * Matches an EXIF lens model string across custom imported XML profiles,
 * the 18 curated flagship profiles, and the lazily loaded worldwide Lensfun catalog,
 * computing clamped piecewise-linear optical corrections at `focalLengthMm`.
 */
export function matchLensProfile(
  lensModel: string | null | undefined,
  focalLengthMm?: number | null,
  options?: LensProfileMatchOptions
): MatchedLensProfile | null {
  if (!lensModel) return null;
  const normalized = normalizeLensName(lensModel);
  if (!normalized) return null;
  const { compact, indexMap } = canonicalizeLensCompactWithMap(normalized);
  const inputBrands = extractLensBrandMask(normalized);

  const matched =
    (customIndexed.length > 0
      ? findBestIndexedMatch(customIndexed, normalized, compact, indexMap, inputBrands)
      : null) ??
    findFirstIndexedMatch(CURATED_INDEXED, normalized, compact, indexMap, inputBrands) ??
    (lensfunIndexed.length > 0
      ? findBestIndexedMatch(lensfunIndexed, normalized, compact, indexMap, inputBrands)
      : null);

  if (!matched || matched.focalPoints.length === 0) return null;

  const resolvedFocal =
    typeof focalLengthMm === "number" && Number.isFinite(focalLengthMm) && focalLengthMm > 0
      ? focalLengthMm
      : matched.focalPoints[0].focalMm;
  const { distortion, distortionK2, vignette: rawVignette, chromaticAberration } =
    interpolateFocalPoints(matched.focalPoints, resolvedFocal);

  const cal = matched.calibration;
  const vignetteCoeffs =
    cal && cal.vignetteTables.length > 0
      ? interpolateVignetteFocalTables(cal.vignetteTables, resolvedFocal, options?.aperture)
      : null;
  const vignetteFromTable = vignetteCoeffs
    ? computeVignetteSlider(vignetteCoeffs[0], vignetteCoeffs[1], vignetteCoeffs[2])
    : null;
  const vignette =
    vignetteFromTable !== null
      ? vignetteFromTable
      : attenuateVignetteForAperture(rawVignette, options?.aperture);

  const interpTca =
    cal && cal.tca.length > 0 ? interpolateTcaCalibration(cal.tca, resolvedFocal) : null;
  let caBlue: number | undefined;
  if (interpTca) {
    const re = 0.85 * interpTca.rMax;
    const db =
      (interpTca.tcaBlue[0] - 1.0) +
      interpTca.tcaBlue[1] * re +
      interpTca.tcaBlue[2] * re * re;
    caBlue = Math.max(-100, Math.min(100, cleanInt((db / 0.006) * 100.0)));
  }

  const shortName = formatShortLensName(matched.displayName);
  const rawAspect = options?.aspectRatio;
  const aspect =
    typeof rawAspect === "number" && Number.isFinite(rawAspect) && rawAspect > 0
      ? Math.min(4.0, Math.max(0.25, rawAspect))
      : 1.5;
  const framingScale = computeLensAutoScale(aspect, distortion, distortionK2);

  return {
    profile: matched,
    shortName,
    badgeLabel: `${shortName} · ${Math.round(resolvedFocal)}mm`,
    focalMm: resolvedFocal,
    distortion,
    distortionK2,
    vignette,
    ...(vignetteCoeffs ? { vignetteCoeffs } : {}),
    chromaticAberration,
    ...(caBlue !== undefined ? { caBlue } : {}),
    ...(interpTca ? { tcaRed: interpTca.tcaRed, tcaBlue: interpTca.tcaBlue } : {}),
    framingScale,
  };
}
