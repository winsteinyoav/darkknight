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
import { loadLensfunDatabase, parseLensfunXml } from "./lensfunLoader";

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
}

export interface LensProfilesDatabase {
  version: string;
  profiles: LensProfileEntry[];
}

export interface LensProfileMatchOptions {
  /** Shooting aperture f-number (e.g. 2.8, 5.6, 8.0); attenuates vignette above f/2.8. */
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
  chromaticAberration: number;
  framingScale: number;
}

interface IndexedLensEntry {
  entry: LensProfileEntry;
  normPatterns: ReadonlyArray<readonly [string, string]>;
}

const DB = rawLensProfiles as LensProfilesDatabase;

export const LENS_PROFILES_VERSION: string = DB.version;
export const BUILTIN_LENS_PROFILES: readonly LensProfileEntry[] = Object.freeze(DB.profiles);

/** Normalizes an EXIF lens model string (trim, lowercase, collapse whitespace). */
export function normalizeLensName(raw: string): string {
  return raw.trim().toLowerCase().replace(/\s+/g, " ");
}

const stripSpaces = (value: string): string => value.replace(/\s+/g, "");
const cleanInt = (value: number): number => {
  const rounded = Math.round(value);
  return rounded === 0 ? 0 : rounded;
};

function indexEntry(entry: LensProfileEntry): IndexedLensEntry {
  const normPatterns: Array<readonly [string, string]> = [];
  for (const raw of entry.matchPatterns) {
    const norm = normalizeLensName(raw);
    if (norm) {
      normPatterns.push([norm, stripSpaces(norm)]);
    }
  }
  return { entry, normPatterns };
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

function findBestIndexedMatch(
  indexed: readonly IndexedLensEntry[],
  normalized: string,
  compact: string
): LensProfileEntry | null {
  let bestEntry: LensProfileEntry | null = null;
  let bestLen = -1;
  for (let i = 0; i < indexed.length; i++) {
    const item = indexed[i];
    const pats = item.normPatterns;
    for (let j = 0; j < pats.length; j++) {
      const pat = pats[j][0];
      const patCompact = pats[j][1];
      if (normalized.includes(pat) || compact.includes(patCompact)) {
        if (pat.length > bestLen) {
          bestLen = pat.length;
          bestEntry = item.entry;
        }
      }
    }
  }
  return bestEntry;
}

function findFirstIndexedMatch(
  indexed: readonly IndexedLensEntry[],
  normalized: string,
  compact: string
): LensProfileEntry | null {
  for (let i = 0; i < indexed.length; i++) {
    const item = indexed[i];
    const pats = item.normPatterns;
    for (let j = 0; j < pats.length; j++) {
      if (normalized.includes(pats[j][0]) || compact.includes(pats[j][1])) {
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
  const compact = stripSpaces(normalized);

  const matched =
    (customIndexed.length > 0
      ? findBestIndexedMatch(customIndexed, normalized, compact)
      : null) ??
    findFirstIndexedMatch(CURATED_INDEXED, normalized, compact) ??
    (lensfunIndexed.length > 0
      ? findBestIndexedMatch(lensfunIndexed, normalized, compact)
      : null);

  if (!matched || matched.focalPoints.length === 0) return null;

  const resolvedFocal =
    typeof focalLengthMm === "number" && Number.isFinite(focalLengthMm) && focalLengthMm > 0
      ? focalLengthMm
      : matched.focalPoints[0].focalMm;
  const { distortion, distortionK2, vignette: rawVignette, chromaticAberration } =
    interpolateFocalPoints(matched.focalPoints, resolvedFocal);
  const vignette = attenuateVignetteForAperture(rawVignette, options?.aperture);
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
    chromaticAberration,
    framingScale,
  };
}
