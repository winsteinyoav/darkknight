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

/// Canonicalizes a normalized lowercase lens string for space- and slash-tolerant matching
/// (`f/2.8` == `f2.8`), returning `(compact, byte_map)` where `byte_map[i]` is the exact byte
/// offset in `norm` corresponding to byte `i` of `compact`.
pub(crate) fn canonicalize_lens_compact_with_map(norm: &str) -> (String, Vec<usize>) {
    let mut compact = String::with_capacity(norm.len());
    let mut byte_map = Vec::with_capacity(norm.len());
    let mut chars = norm.char_indices().peekable();
    while let Some((byte_idx, ch)) = chars.next() {
        if ch.is_whitespace() {
            continue;
        }
        if ch == '/'
            && compact.ends_with('f')
            && chars
                .peek()
                .is_some_and(|(_, next_c)| next_c.is_ascii_digit())
        {
            continue;
        }
        compact.push(ch);
        for off in 0..ch.len_utf8() {
            byte_map.push(byte_idx + off);
        }
    }
    (compact, byte_map)
}

/// Canonical compact representation of a normalized lens pattern for pre-indexed matching.
pub(crate) fn canonicalize_lens_compact(norm: &str) -> String {
    canonicalize_lens_compact_with_map(norm).0
}

/// Matches `pat_compact` inside `(hay_norm, hay_compact, hay_map)` while enforcing token and
/// numeric boundaries in `hay_norm` so e.g. `"35mm f/2"` never matches `"12-35mm f/2.8"` and
/// `"e 85mm f1.8"` never matches `"fe 85mm f1.8"`.
pub(crate) fn boundary_pattern_matches(
    hay_norm: &str,
    hay_compact: &str,
    hay_map: &[usize],
    pat_compact: &str,
) -> bool {
    if pat_compact.is_empty() {
        return false;
    }
    let first = pat_compact.chars().next().unwrap_or('\0');
    let last = pat_compact.chars().next_back().unwrap_or('\0');
    let mut from = 0usize;
    while let Some(rel) = hay_compact[from..].find(pat_compact) {
        let idx = from + rel;
        let orig_start = hay_map[idx];
        let orig_end = hay_map[idx + pat_compact.len() - 1] + 1;
        let prev = hay_norm[..orig_start].chars().next_back();
        let next = hay_norm[orig_end..].chars().next();

        let left_ok = if first.is_ascii_digit() {
            !prev.is_some_and(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-'))
        } else if first.is_ascii_alphanumeric() {
            !prev.is_some_and(|c| c.is_ascii_alphanumeric())
        } else {
            true
        };

        let right_ok = if last.is_ascii_digit() {
            let blocked_range = next == Some('-')
                && hay_norm[orig_end + 1..]
                    .chars()
                    .next()
                    .is_some_and(|c| c.is_ascii_digit());
            !next.is_some_and(|c| c.is_ascii_digit() || c == '.') && !blocked_range
        } else {
            true
        };

        if left_ok && right_ok {
            return true;
        }
        from = idx + hay_compact[idx..].chars().next().map_or(1, char::len_utf8);
        if from >= hay_compact.len() {
            break;
        }
    }
    false
}

/// Returns `true` iff `norm` contains at least one identifying word beyond bare focal length
/// (`35mm`) and aperture (`f/2`, `f1.7`) tokens, preventing brandless patterns like `"35mm f/2"`
/// from hijacking unrelated lenses.
pub(crate) fn has_identifying_lens_token(norm: &str) -> bool {
    norm.split(|c: char| !c.is_alphanumeric()).any(|tok| {
        if tok.is_empty() || tok == "mm" || tok == "f" {
            return false;
        }
        if !tok.chars().any(char::is_alphabetic) {
            return false;
        }
        if let Some(prefix) = tok.strip_suffix("mm") {
            if !prefix.is_empty() && prefix.chars().all(|c| c.is_ascii_digit()) {
                return false;
            }
        }
        if let Some(rest) = tok.strip_prefix('f') {
            if !rest.is_empty() && rest.chars().all(|c| c.is_ascii_digit()) {
                return false;
            }
        }
        true
    })
}

const BRAND_TABLE: &str = concat!(
    "canon|rf-s|ef-s|ef-m;nikon|nikkor;sony|oss;fujifilm|fujinon;sigma;tamron;",
    "olympus|zuiko|om digital|om system;panasonic|lumix;",
    "leica|summilux|summicron|elmarit|noctilux|vario-elmarit;pentax;",
    "zeiss|batis|loxia|touit|otus|milvus|distagon|planar|sonnar|biogon|vario-tessar;",
    "samyang|rokinon|walimex;tokina;viltrox;",
    "voigtlander|voigtländer|nokton|ultron|color-skopar|heliar|apo-lanthar;",
    "mamiya;minolta;konica;ricoh;hasselblad;samsung;fujian;meike;ttartisan;7artisans;",
    "laowa|venus optics;irix;sirui;yongnuo;schneider;vivitar;cosina;contax;yashica;",
    "mitakon|zhongyi;zenitar;kodak;gopro;dji;apple|iphone;google|pixel"
);

fn contains_brand_token(norm: &str, tok: &str) -> bool {
    let mut from = 0usize;
    while let Some(rel) = norm[from..].find(tok) {
        let idx = from + rel;
        let end = idx + tok.len();
        let prev = norm[..idx].chars().next_back();
        let next = norm[end..].chars().next();
        let left_ok = !prev.is_some_and(|c| c.is_ascii_alphanumeric());
        let right_ok = !next.is_some_and(|c| c.is_ascii_alphanumeric())
            || (tok == "rf-s" && next.is_some_and(|c| c.is_ascii_digit()));
        if left_ok && right_ok {
            return true;
        }
        from = idx + norm[idx..].chars().next().map_or(1, char::len_utf8);
        if from >= norm.len() {
            break;
        }
    }
    false
}

/// Extracts a 64-bit canonical maker/brand bitmask from a normalized lens string for
/// zero-allocation cross-brand anti-collision checks.
pub(crate) fn extract_lens_brand_mask(norm: &str) -> u64 {
    let mut mask = 0u64;
    for (bit, group) in BRAND_TABLE.split(';').enumerate() {
        if group.split('|').any(|tok| contains_brand_token(norm, tok)) {
            mask |= 1u64 << bit;
        }
    }
    mask
}

/// Returns `true` when neither side identifies a brand or both share at least one brand bit.
#[inline]
pub(crate) fn brands_compatible(input_mask: u64, profile_mask: u64) -> bool {
    input_mask == 0 || profile_mask == 0 || (input_mask & profile_mask) != 0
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
    let (compact, byte_map) = canonicalize_lens_compact_with_map(&normalized);
    let input_brands = extract_lens_brand_mask(&normalized);

    let profile = profiles.iter().find(|entry| {
        let entry_brands = extract_lens_brand_mask(&normalize_lens_name(&entry.display_name));
        if !brands_compatible(input_brands, entry_brands) {
            return false;
        }
        entry.match_patterns.iter().any(|pattern| {
            let pat = normalize_lens_name(pattern);
            !pat.is_empty()
                && boundary_pattern_matches(
                    &normalized,
                    &compact,
                    &byte_map,
                    &canonicalize_lens_compact(&pat),
                )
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
    let (compact, byte_map) = canonicalize_lens_compact_with_map(&normalized);
    let input_brands = extract_lens_brand_mask(&normalized);

    let curated = builtin_indexed_cached()
        .iter()
        .find(|item| {
            brands_compatible(input_brands, item.brand_mask)
                && item.norm_patterns.iter().any(|(_, pat_compact)| {
                    boundary_pattern_matches(&normalized, &compact, &byte_map, pat_compact)
                })
        })
        .map(|item| &item.entry);

    let profile = curated
        .or_else(|| match_lensfun_profile(&normalized, &compact, &byte_map, input_brands))?;
    resolve_matched_entry(profile, focal_length_mm, aperture_f_stop, aspect_ratio)
}

/// Resolves optical lens corrections against the built-in curated + worldwide Lensfun database.
pub fn resolve_builtin_lens_profile(
    lens_model: &str,
    focal_length_mm: Option<f64>,
) -> Option<ResolvedLensCorrection> {
    resolve_builtin_lens_profile_with_options(lens_model, focal_length_mm, None, Some(1.5))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::imaging::lensfun::lensfun_indexed_profiles;

    #[test]
    fn test_cross_brand_and_boundary_anti_collision_regressions() {
        // Sony E 55-210mm must match Sony Lensfun profile, NEVER Canon RF-S 55-210mm!
        let sony_55 = resolve_builtin_lens_profile("Sony E 55-210mm f/4.5-6.3 OSS", Some(100.0))
            .expect("Sony E 55-210mm");
        assert_eq!(sony_55.profile_id, "lf-sony-e-55-210mm-f-4-5-6-3-oss");
        let sony_55_exif = resolve_builtin_lens_profile("E 55-210mm F4.5-6.3 OSS", Some(100.0))
            .expect("E 55-210mm EXIF");
        assert_eq!(sony_55_exif.profile_id, "lf-sony-e-55-210mm-f-4-5-6-3-oss");
        let canon_55 = resolve_builtin_lens_profile("RF-S55-210mm F5-7.1 IS STM", Some(100.0))
            .expect("Canon RF-S 55-210mm");
        assert_eq!(canon_55.profile_id, "canon-rfs-55-210");

        // Boundary guard: "12-35mm f/2.8" must NEVER match brandless "35mm f/2" (Voigtländer)
        assert!(resolve_builtin_lens_profile(
            "Panasonic Lumix G Vario 12-35mm f/2.8 Asph. Power O.I.S.",
            Some(20.0),
        )
        .is_none());
        assert!(
            resolve_builtin_lens_profile("Leica Summicron-M 35mm f/2 ASPH", Some(35.0)).is_none()
        );
        assert_eq!(
            resolve_builtin_lens_profile("Voigtländer 35mm f/2", Some(35.0))
                .expect("Voigtländer 35mm f/2")
                .profile_id,
            "lf-voigtl-nder-35mm-f-2"
        );

        // Left-boundary guard: "FE 85mm F1.8" / "FE 24mm F2.8 G" must NOT match Zeiss/Tamron "E ..."
        assert_eq!(
            resolve_builtin_lens_profile("Sony FE 85mm F1.8", Some(85.0))
                .expect("Sony FE 85mm F1.8")
                .profile_id,
            "lf-sony-fe-85mm-f-1-8"
        );
        assert_eq!(
            resolve_builtin_lens_profile("Sony FE 24mm F2.8 G", Some(24.0))
                .expect("Sony FE 24mm F2.8 G")
                .profile_id,
            "lf-sony-fe-24mm-f-2-8-g"
        );
        assert_eq!(
            resolve_builtin_lens_profile("FE 85mm F1.4 GM", Some(85.0))
                .expect("FE 85mm F1.4 GM")
                .profile_id,
            "lf-sony-fe-85mm-f-1-4-gm"
        );
    }

    #[test]
    fn test_all_1493_profiles_zero_cross_brand_self_collisions() {
        assert_eq!(total_builtin_lens_profile_count(), 1493);
        for item in builtin_indexed_cached()
            .iter()
            .chain(lensfun_indexed_profiles())
        {
            let resolved = resolve_builtin_lens_profile(&item.entry.display_name, None)
                .unwrap_or_else(|| panic!("Profile '{}' failed to self-resolve", item.entry.id));
            let resolved_brands =
                extract_lens_brand_mask(&normalize_lens_name(&resolved.display_name));
            assert!(
                brands_compatible(item.brand_mask, resolved_brands),
                "Cross-brand collision: '{}' resolved to '{}'",
                item.entry.display_name,
                resolved.display_name
            );
        }
    }
}
