//! Canonical 18-Lens Optical Profile Database & Piecewise-Linear Focal Interpolator (`ARCH-065`).
//!
//! Mirrors `shared/lens_profiles.json` verbatim so Rust export/preview pipelines and the
//! TypeScript Develop UI resolve identical distortion (`k1`, `k2`), framing scale, vignette,
//! and chromatic aberration values.

use std::sync::OnceLock;

use serde::{Deserialize, Serialize};

use crate::imaging::lens::compute_lens_auto_scale;
use crate::imaging::lensfun::{
    index_profile, lensfun_profile_count, match_lensfun_profile, IndexedLensProfile,
};

pub const BUILTIN_LENS_PROFILES_JSON: &str = include_str!("../../../shared/lens_profiles.json");

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LensFocalPoint {
    pub focal_mm: f64,
    pub distortion: f64,
    #[serde(default)]
    pub distortion_k2: f64,
    pub vignette: f64,
    pub chromatic_aberration: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LensProfileEntry {
    pub id: String,
    pub mount: String,
    pub display_name: String,
    pub match_patterns: Vec<String>,
    pub focal_points: Vec<LensFocalPoint>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LensProfileDb {
    pub version: String,
    pub profiles: Vec<LensProfileEntry>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedLensCorrection {
    pub profile_id: String,
    pub display_name: String,
    pub mount: String,
    pub focal_mm: f64,
    pub lens_distortion: f64,
    pub lens_distortion_k2: f64,
    pub lens_vignette: f64,
    pub lens_chromatic_aberration: f64,
    pub framing_scale: f64,
}

/// Normalizes a raw EXIF lens model string by trimming, collapsing whitespace runs
/// to a single ASCII space, and lowercasing.
pub fn normalize_lens_name(raw: &str) -> String {
    raw.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

#[inline]
fn strip_spaces(s: &str) -> String {
    s.chars().filter(|c| !c.is_whitespace()).collect()
}

#[inline]
fn round_clamped(value: f64) -> f64 {
    let rounded = value.round().clamp(-100.0, 100.0);
    if rounded == 0.0 {
        0.0
    } else {
        rounded
    }
}

/// Parses and validates a canonical `lens_profiles.json` payload.
///
/// Enforces non-empty `id`, non-empty `focal_points`, finite values, and strictly
/// ascending `focal_mm` ordering on every profile entry.
pub fn parse_lens_profiles_json(raw_json: &str) -> Result<Vec<LensProfileEntry>, String> {
    let db: LensProfileDb = serde_json::from_str(raw_json)
        .map_err(|err| format!("Invalid lens profiles JSON: {err}"))?;

    for (idx, entry) in db.profiles.iter().enumerate() {
        if entry.id.trim().is_empty() {
            return Err(format!("Lens profile at index {idx} has empty id"));
        }
        if entry.focal_points.is_empty() {
            return Err(format!("Lens profile '{}' has empty focalPoints", entry.id));
        }
        for fp in &entry.focal_points {
            if !fp.focal_mm.is_finite()
                || fp.focal_mm <= 0.0
                || !fp.distortion.is_finite()
                || !fp.distortion_k2.is_finite()
                || !fp.vignette.is_finite()
                || !fp.chromatic_aberration.is_finite()
            {
                return Err(format!(
                    "Lens profile '{}' contains non-finite or non-positive focal point values",
                    entry.id
                ));
            }
        }
        for pair in entry.focal_points.windows(2) {
            if pair[1].focal_mm <= pair[0].focal_mm {
                return Err(format!(
                    "Lens profile '{}' focalPoints are not sorted ascending ({} -> {})",
                    entry.id, pair[0].focal_mm, pair[1].focal_mm
                ));
            }
        }
    }

    Ok(db.profiles)
}

fn interpolate_focal_points(
    points: &[LensFocalPoint],
    requested_focal_mm: f64,
) -> Option<(f64, f64, f64, f64, f64)> {
    let first = points.first()?;
    let last = points.last()?;
    let focal_mm = requested_focal_mm.clamp(first.focal_mm, last.focal_mm);

    if points.len() == 1 || focal_mm <= first.focal_mm {
        return Some((
            focal_mm,
            round_clamped(first.distortion),
            round_clamped(first.distortion_k2),
            round_clamped(first.vignette),
            round_clamped(first.chromatic_aberration),
        ));
    }
    if focal_mm >= last.focal_mm {
        return Some((
            focal_mm,
            round_clamped(last.distortion),
            round_clamped(last.distortion_k2),
            round_clamped(last.vignette),
            round_clamped(last.chromatic_aberration),
        ));
    }

    for pair in points.windows(2) {
        let lo = &pair[0];
        let hi = &pair[1];
        if focal_mm >= lo.focal_mm && focal_mm <= hi.focal_mm {
            let span = hi.focal_mm - lo.focal_mm;
            let t = if span > 0.0 {
                (focal_mm - lo.focal_mm) / span
            } else {
                0.0
            };
            let dist = lo.distortion + (hi.distortion - lo.distortion) * t;
            let dist_k2 = lo.distortion_k2 + (hi.distortion_k2 - lo.distortion_k2) * t;
            let vig = lo.vignette + (hi.vignette - lo.vignette) * t;
            let ca =
                lo.chromatic_aberration + (hi.chromatic_aberration - lo.chromatic_aberration) * t;
            return Some((
                focal_mm,
                round_clamped(dist),
                round_clamped(dist_k2),
                round_clamped(vig),
                round_clamped(ca),
            ));
        }
    }

    Some((
        focal_mm,
        round_clamped(last.distortion),
        round_clamped(last.distortion_k2),
        round_clamped(last.vignette),
        round_clamped(last.chromatic_aberration),
    ))
}

#[inline]
fn attenuate_vignette_for_aperture(vignette: f64, aperture_f_stop: Option<f64>) -> f64 {
    let Some(f_stop) = aperture_f_stop.filter(|v| v.is_finite() && *v > 2.8) else {
        return round_clamped(vignette);
    };
    let stops_above = (f_stop / 2.8).log2().max(0.0);
    let factor = 1.0 / (1.0 + 0.55 * stops_above);
    round_clamped(vignette * factor)
}

fn resolve_matched_entry(
    profile: &LensProfileEntry,
    focal_length_mm: Option<f64>,
    aperture_f_stop: Option<f64>,
    aspect_ratio: Option<f64>,
) -> Option<ResolvedLensCorrection> {
    let first_focal = profile.focal_points.first()?.focal_mm;
    let requested_focal = focal_length_mm
        .filter(|v| v.is_finite())
        .unwrap_or(first_focal);
    let (focal_mm, lens_distortion, lens_distortion_k2, raw_vignette, lens_chromatic_aberration) =
        interpolate_focal_points(&profile.focal_points, requested_focal)?;
    let lens_vignette = attenuate_vignette_for_aperture(raw_vignette, aperture_f_stop);
    let aspect = aspect_ratio
        .filter(|v| v.is_finite() && *v > 0.0)
        .unwrap_or(1.5)
        .clamp(0.25, 4.0) as f32;
    let framing_scale =
        compute_lens_auto_scale(aspect, lens_distortion as f32, lens_distortion_k2 as f32) as f64;

    Some(ResolvedLensCorrection {
        profile_id: profile.id.clone(),
        display_name: profile.display_name.clone(),
        mount: profile.mount.clone(),
        focal_mm,
        lens_distortion,
        lens_distortion_k2,
        lens_vignette,
        lens_chromatic_aberration,
        framing_scale,
    })
}

/// Matches an EXIF lens model string against `profiles` and evaluates piecewise-linear
/// optical corrections at `focal_length_mm` with optional aperture vignette attenuation
/// and aspect-aware inscribed framing scale.
pub fn match_lens_profile_with_options(
    profiles: &[LensProfileEntry],
    lens_model: &str,
    focal_length_mm: Option<f64>,
    aperture_f_stop: Option<f64>,
    aspect_ratio: Option<f64>,
) -> Option<ResolvedLensCorrection> {
    let normalized = normalize_lens_name(lens_model);
    if normalized.is_empty() {
        return None;
    }
    let compact = strip_spaces(&normalized);

    let profile = profiles.iter().find(|entry| {
        entry.match_patterns.iter().any(|pattern| {
            let pat = normalize_lens_name(pattern);
            !pat.is_empty() && (normalized.contains(&pat) || compact.contains(&strip_spaces(&pat)))
        })
    })?;

    resolve_matched_entry(profile, focal_length_mm, aperture_f_stop, aspect_ratio)
}

/// Matches an EXIF lens model string against `profiles` and evaluates piecewise-linear
/// optical corrections at `focal_length_mm` (defaulting to the profile's minimum focal length).
pub fn match_lens_profile(
    profiles: &[LensProfileEntry],
    lens_model: &str,
    focal_length_mm: Option<f64>,
) -> Option<ResolvedLensCorrection> {
    match_lens_profile_with_options(profiles, lens_model, focal_length_mm, None, Some(1.5))
}

fn builtin_profiles_cached() -> &'static [LensProfileEntry] {
    static PROFILES: OnceLock<Vec<LensProfileEntry>> = OnceLock::new();
    PROFILES.get_or_init(|| {
        parse_lens_profiles_json(BUILTIN_LENS_PROFILES_JSON)
            .expect("BUILTIN_LENS_PROFILES_JSON must be valid canonical lens profile JSON")
    })
}

fn builtin_indexed_cached() -> &'static [IndexedLensProfile] {
    static INDEXED: OnceLock<Vec<IndexedLensProfile>> = OnceLock::new();
    INDEXED.get_or_init(|| {
        builtin_profiles_cached()
            .iter()
            .cloned()
            .map(index_profile)
            .collect()
    })
}

/// Returns all 18 canonical curated flagship optical lens profiles.
pub fn builtin_lens_profiles() -> Vec<LensProfileEntry> {
    builtin_profiles_cached().to_vec()
}

/// Returns total built-in lens profiles across the 18 curated flagship profiles
/// plus the bundled worldwide Lensfun optical database.
pub fn total_builtin_lens_profile_count() -> usize {
    builtin_profiles_cached().len() + lensfun_profile_count()
}

/// Resolves optical lens corrections against the 18 curated flagship profiles first,
/// falling back seamlessly to the worldwide Lensfun optical database, with optional
/// aperture vignette attenuation (`aperture_f_stop > 2.8`) and aspect-aware
/// `framing_scale` (`aspect_ratio` clamped to `0.25..4.0`).
pub fn resolve_builtin_lens_profile_with_options(
    lens_model: &str,
    focal_length_mm: Option<f64>,
    aperture_f_stop: Option<f64>,
    aspect_ratio: Option<f64>,
) -> Option<ResolvedLensCorrection> {
    let normalized = normalize_lens_name(lens_model);
    if normalized.is_empty() {
        return None;
    }
    let compact = strip_spaces(&normalized);

    let curated = builtin_indexed_cached()
        .iter()
        .find(|item| {
            item.norm_patterns
                .iter()
                .any(|(pat, pat_compact)| normalized.contains(pat) || compact.contains(pat_compact))
        })
        .map(|item| &item.entry);

    let profile = curated.or_else(|| match_lensfun_profile(&normalized, &compact))?;
    resolve_matched_entry(profile, focal_length_mm, aperture_f_stop, aspect_ratio)
}

/// Resolves optical lens corrections against the built-in curated + worldwide Lensfun database.
pub fn resolve_builtin_lens_profile(
    lens_model: &str,
    focal_length_mm: Option<f64>,
) -> Option<ResolvedLensCorrection> {
    resolve_builtin_lens_profile_with_options(lens_model, focal_length_mm, None, Some(1.5))
}
