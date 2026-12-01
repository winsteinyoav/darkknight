/**
 * Milestone Sprint D15 / v0.30 — Canonical Shared 18-Lens Optical Profile DB (ARCH-065)
 *
 * Consumes `shared/lens_profiles.json` directly (shared verbatim with Rust's
 * `lens_profiles.rs`) and provides normalized fuzzy lens matching plus clamped
 * piecewise-linear focal-length interpolation for Distortion (k1 & k2), Vignette,
 * CA, and exact inscribed-frame auto-scale.
 */

import rawLensProfiles from "../../shared/lens_profiles.json";
import { computeLensAutoScale } from "./lensWatermarkMath";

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
 * Matches an EXIF lens model string against `BUILTIN_LENS_PROFILES` and
 * computes clamped piecewise-linear optical corrections at `focalLengthMm`
 * with optional aperture vignette attenuation and aspect-aware framing scale.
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

  const matched = BUILTIN_LENS_PROFILES.find((entry) =>
    entry.matchPatterns.some((pattern) => {
      const normPat = normalizeLensName(pattern);
      return normalized.includes(normPat) || compact.includes(stripSpaces(normPat));
    })
  );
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
