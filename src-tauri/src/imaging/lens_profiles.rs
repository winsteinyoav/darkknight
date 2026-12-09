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

/// Independent 3-coefficient Lensfun lateral TCA polynomial (`poly3` / `linear`) for a single
/// color channel (Red or Blue): `r_src = r * (v + c * r + b * r^2)`.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TcaPoly {
    pub v: f64,
    pub c: f64,
    pub b: f64,
}

impl Default for TcaPoly {
    fn default() -> Self {
        Self {
            v: 1.0,
            c: 0.0,
            b: 0.0,
        }
    }
}

impl TcaPoly {
    /// Evaluates the radial scale factor `v + c*r + b*r^2` at sensor radius `r`.
    #[inline]
    pub fn eval_scale(&self, r: f64) -> f64 {
        self.v + self.c * r + self.b * r * r
    }

    /// Evaluates the equivalent DarkKnight TCA slider (`-100..=100`) at reference radius `r_ref`.
    #[inline]
    pub fn to_slider(&self, r_ref: f64) -> f64 {
        round_clamped(((self.eval_scale(r_ref) - 1.0) / 0.006) * 100.0)
    }

    #[inline]
    pub fn is_finite(&self) -> bool {
        self.v.is_finite() && self.c.is_finite() && self.b.is_finite()
    }

    #[inline]
    pub fn lerp(&self, other: &Self, t: f64) -> Self {
        Self {
            v: self.v + (other.v - self.v) * t,
            c: self.c + (other.c - self.c) * t,
            b: self.b + (other.b - self.b) * t,
        }
    }
}

/// Multi-aperture Lensfun `pa` (polynomial) vignetting calibration row:
/// `I_vignetted / I_center = 1 + k1*r^2 + k2*r^4 + k3*r^6` at f-number `aperture`.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VignetteApertureEntry {
    pub aperture: f64,
    pub k1: f64,
    pub k2: f64,
    pub k3: f64,
}

impl VignetteApertureEntry {
    #[inline]
    pub fn is_valid(&self) -> bool {
        self.aperture.is_finite()
            && self.aperture > 0.0
            && self.k1.is_finite()
            && self.k2.is_finite()
            && self.k3.is_finite()
    }

    /// Evaluates relative corner falloff `1 + k1*r^2 + k2*r^4 + k3*r^6` clamped to `[0.25, 1.25]`.
    #[inline]
    pub fn eval_falloff(&self, r: f64) -> f64 {
        let r2 = r * r;
        let r4 = r2 * r2;
        let r6 = r4 * r2;
        (1.0 + self.k1 * r2 + self.k2 * r4 + self.k3 * r6).clamp(0.25, 1.25)
    }

    /// Converts `(k1, k2, k3)` corner falloff to DarkKnight `lens_vignette` slider (`-100..=100`).
    #[inline]
    pub fn to_vignette_slider(&self) -> f64 {
        let gain = 1.0 / self.eval_falloff(1.0);
        round_clamped((gain - 1.0) / 0.65 * 100.0)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LensFocalPoint {
    pub focal_mm: f64,
    pub distortion: f64,
    #[serde(default)]
    pub distortion_k2: f64,
    pub vignette: f64,
    pub chromatic_aberration: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tca_red: Option<TcaPoly>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tca_blue: Option<TcaPoly>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub vignette_table: Vec<VignetteApertureEntry>,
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
    #[serde(default)]
    pub lens_ca_blue: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tca_red: Option<TcaPoly>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tca_blue: Option<TcaPoly>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vignette_poly: Option<[f64; 3]>,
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
                || fp.tca_red.is_some_and(|p| !p.is_finite())
                || fp.tca_blue.is_some_and(|p| !p.is_finite())
                || fp.vignette_table.iter().any(|v| !v.is_valid())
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

/// Interpolates a multi-aperture `(aperture, k1, k2, k3)` Lensfun vignetting table smoothly
/// in `log2(f_number)` space (linear in photographic stops!), clamping cleanly at endpoints.
pub fn interpolate_vignette_table_log2(
    table: &[VignetteApertureEntry],
    aperture_f_stop: f64,
) -> Option<[f64; 3]> {
    let mut valid: Vec<VignetteApertureEntry> =
        table.iter().copied().filter(VignetteApertureEntry::is_valid).collect();
    if valid.is_empty() {
        return None;
    }
    valid.sort_by(|a, b| a.aperture.total_cmp(&b.aperture));
    if !aperture_f_stop.is_finite() || aperture_f_stop <= 0.0 {
        let first = valid[0];
        return Some([first.k1, first.k2, first.k3]);
    }
    if valid.len() == 1 || aperture_f_stop <= valid[0].aperture {
        let first = valid[0];
        return Some([first.k1, first.k2, first.k3]);
    }
    let last = valid[valid.len() - 1];
    if aperture_f_stop >= last.aperture {
        return Some([last.k1, last.k2, last.k3]);
    }
    let log_f = aperture_f_stop.log2();
    for pair in valid.windows(2) {
        let (lo, hi) = (pair[0], pair[1]);
        if aperture_f_stop >= lo.aperture && aperture_f_stop <= hi.aperture {
            let log_lo = lo.aperture.log2();
            let log_hi = hi.aperture.log2();
            let span = log_hi - log_lo;
            let t = if span.abs() > 1e-9 {
                ((log_f - log_lo) / span).clamp(0.0, 1.0)
            } else {
                0.0
            };
            return Some([
                lo.k1 + (hi.k1 - lo.k1) * t,
                lo.k2 + (hi.k2 - lo.k2) * t,
                lo.k3 + (hi.k3 - lo.k3) * t,
            ]);
        }
    }
    Some([last.k1, last.k2, last.k3])
}

struct InterpolatedFocal {
    focal_mm: f64,
    distortion: f64,
    distortion_k2: f64,
    vignette: f64,
    chromatic_aberration: f64,
    tca_red: Option<TcaPoly>,
    tca_blue: Option<TcaPoly>,
    vignette_poly: Option<[f64; 3]>,
}

fn lerp_opt_poly(a: Option<TcaPoly>, b: Option<TcaPoly>, t: f64) -> Option<TcaPoly> {
    match (a, b) {
        (Some(pa), Some(pb)) => Some(pa.lerp(&pb, t)),
        (Some(pa), None) => Some(pa),
        (None, Some(pb)) => Some(pb),
        (None, None) => None,
    }
}

fn eval_focal_vignette_poly(
    lo: &LensFocalPoint,
    hi: &LensFocalPoint,
    t: f64,
    aperture_f_stop: Option<f64>,
) -> Option<[f64; 3]> {
    let f_val = aperture_f_stop.filter(|v| v.is_finite() && *v > 0.0).unwrap_or(0.0);
    let p_lo = (lo.vignette_table.len() >= 2)
        .then(|| interpolate_vignette_table_log2(&lo.vignette_table, f_val))
        .flatten();
    let p_hi = (hi.vignette_table.len() >= 2)
        .then(|| interpolate_vignette_table_log2(&hi.vignette_table, f_val))
        .flatten();
    match (p_lo, p_hi) {
        (Some(a), Some(b)) => Some([
            a[0] + (b[0] - a[0]) * t,
            a[1] + (b[1] - a[1]) * t,
            a[2] + (b[2] - a[2]) * t,
        ]),
        (Some(a), None) => Some(a),
        (None, Some(b)) => Some(b),
        (None, None) => None,
    }
}

fn interpolate_focal_points(
    points: &[LensFocalPoint],
    requested_focal_mm: f64,
    aperture_f_stop: Option<f64>,
) -> Option<InterpolatedFocal> {
    let first = points.first()?;
    let last = points.last()?;
    let focal_mm = requested_focal_mm.clamp(first.focal_mm, last.focal_mm);
    let f_val = aperture_f_stop.filter(|v| v.is_finite() && *v > 0.0).unwrap_or(0.0);

    if points.len() == 1 || focal_mm <= first.focal_mm {
        return Some(InterpolatedFocal {
            focal_mm,
            distortion: round_clamped(first.distortion),
            distortion_k2: round_clamped(first.distortion_k2),
            vignette: round_clamped(first.vignette),
            chromatic_aberration: round_clamped(first.chromatic_aberration),
            tca_red: first.tca_red,
            tca_blue: first.tca_blue,
            vignette_poly: (first.vignette_table.len() >= 2)
                .then(|| interpolate_vignette_table_log2(&first.vignette_table, f_val))
                .flatten(),
        });
    }
    if focal_mm >= last.focal_mm {
        return Some(InterpolatedFocal {
            focal_mm,
            distortion: round_clamped(last.distortion),
            distortion_k2: round_clamped(last.distortion_k2),
            vignette: round_clamped(last.vignette),
            chromatic_aberration: round_clamped(last.chromatic_aberration),
            tca_red: last.tca_red,
            tca_blue: last.tca_blue,
            vignette_poly: (last.vignette_table.len() >= 2)
                .then(|| interpolate_vignette_table_log2(&last.vignette_table, f_val))
                .flatten(),
        });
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
            return Some(InterpolatedFocal {
                focal_mm,
                distortion: round_clamped(dist),
                distortion_k2: round_clamped(dist_k2),
                vignette: round_clamped(vig),
                chromatic_aberration: round_clamped(ca),
                tca_red: lerp_opt_poly(lo.tca_red, hi.tca_red, t),
                tca_blue: lerp_opt_poly(lo.tca_blue, hi.tca_blue, t),
                vignette_poly: eval_focal_vignette_poly(lo, hi, t, aperture_f_stop),
            });
        }
    }

    Some(InterpolatedFocal {
        focal_mm,
        distortion: round_clamped(last.distortion),
        distortion_k2: round_clamped(last.distortion_k2),
        vignette: round_clamped(last.vignette),
        chromatic_aberration: round_clamped(last.chromatic_aberration),
        tca_red: last.tca_red,
        tca_blue: last.tca_blue,
        vignette_poly: (last.vignette_table.len() >= 2)
            .then(|| interpolate_vignette_table_log2(&last.vignette_table, f_val))
            .flatten(),
    })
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
    let interp = interpolate_focal_points(&profile.focal_points, requested_focal, aperture_f_stop)?;
    let aspect_f64 = aspect_ratio
        .filter(|v| v.is_finite() && *v > 0.0)
        .unwrap_or(1.5)
        .clamp(0.25, 4.0);
    let r_ref = 0.85 * (1.0 + aspect_f64 * aspect_f64).sqrt();

    let lens_vignette = if let Some([k1, k2, k3]) = interp.vignette_poly {
        VignetteApertureEntry {
            aperture: aperture_f_stop.unwrap_or(2.8),
            k1,
            k2,
            k3,
        }
        .to_vignette_slider()
    } else {
        attenuate_vignette_for_aperture(interp.vignette, aperture_f_stop)
    };

    let (lens_chromatic_aberration, lens_ca_blue) = match (interp.tca_red, interp.tca_blue) {
        (Some(tr), Some(tb)) => (tr.to_slider(r_ref), tb.to_slider(r_ref)),
        (Some(tr), None) => (tr.to_slider(r_ref), 0.0),
        (None, Some(tb)) => (interp.chromatic_aberration, tb.to_slider(r_ref)),
        (None, None) => (interp.chromatic_aberration, 0.0),
    };

    let aspect = aspect_f64 as f32;
    let framing_scale = compute_lens_auto_scale(
        aspect,
        interp.distortion as f32,
        interp.distortion_k2 as f32,
    ) as f64;

    Some(ResolvedLensCorrection {
        profile_id: profile.id.clone(),
        display_name: profile.display_name.clone(),
        mount: profile.mount.clone(),
        focal_mm: interp.focal_mm,
        lens_distortion: interp.distortion,
        lens_distortion_k2: interp.distortion_k2,
        lens_vignette,
        lens_chromatic_aberration,
        lens_ca_blue,
        tca_red: interp.tca_red,
        tca_blue: interp.tca_blue,
        vignette_poly: interp.vignette_poly,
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
    fn test_all_1494_profiles_zero_cross_brand_self_collisions() {
        assert_eq!(total_builtin_lens_profile_count(), 1494);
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

    #[test]
    fn test_sprint4_independent_tca_polys_and_log2_multi_aperture_vignette_table() {
        let xml = r#"
        <lensdatabase>
          <lens>
            <maker>DarkKnight Optics</maker>
            <model>DK 35mm f/1.4 Test Prime</model>
            <mount>Sony E</mount>
            <cropfactor>1.0</cropfactor>
            <calibration>
              <distortion model="poly3" focal="35" k1="-0.02" />
              <tca model="poly3" focal="35" vr="1.0024" cr="0.0008" br="0.0" vb="0.9994" cb="-0.0002" bb="0.0004" />
              <vignetting model="pa" focal="35" aperture="1.4" distance="1000" k1="-0.45" k2="0.10" k3="0.00" />
              <vignetting model="pa" focal="35" aperture="2.8" distance="1000" k1="-0.25" k2="0.05" k3="0.00" />
              <vignetting model="pa" focal="35" aperture="5.6" distance="1000" k1="-0.08" k2="0.01" k3="0.00" />
            </calibration>
          </lens>
        </lensdatabase>
        "#;
        let parsed = crate::imaging::lensfun::parse_lensfun_xml(xml).expect("valid Lensfun XML");
        assert_eq!(parsed.len(), 1);
        let fp = &parsed[0].focal_points[0];
        assert_eq!(fp.vignette_table.len(), 3, "must preserve all 3 aperture vignette rows");
        let tr = fp.tca_red.expect("tca_red polynomial preserved");
        let tb = fp.tca_blue.expect("tca_blue polynomial preserved");
        assert!((tr.v - 1.0024).abs() < 1e-9 && (tr.c - 0.0008).abs() < 1e-9);
        assert!((tb.v - 0.9994).abs() < 1e-9 && (tb.b - 0.0004).abs() < 1e-9);

        // Smooth log2(f_number) interpolation at f/2.0 between f/1.4 and f/2.8
        let r_f14 = match_lens_profile_with_options(
            &parsed,
            "DK 35mm f/1.4 Test Prime",
            Some(35.0),
            Some(1.4),
            Some(1.5),
        )
        .unwrap();
        let r_f20 = match_lens_profile_with_options(
            &parsed,
            "DK 35mm f/1.4 Test Prime",
            Some(35.0),
            Some(2.0),
            Some(1.5),
        )
        .unwrap();
        let r_f28 = match_lens_profile_with_options(
            &parsed,
            "DK 35mm f/1.4 Test Prime",
            Some(35.0),
            Some(2.8),
            Some(1.5),
        )
        .unwrap();
        let r_f56 = match_lens_profile_with_options(
            &parsed,
            "DK 35mm f/1.4 Test Prime",
            Some(35.0),
            Some(5.6),
            Some(1.5),
        )
        .unwrap();

        let expected_t = (2.0_f64.log2() - 1.4_f64.log2()) / (2.8_f64.log2() - 1.4_f64.log2());
        let expected_k1 = -0.45 + (-0.25 - (-0.45)) * expected_t;
        let expected_k2 = 0.10 + (0.05 - 0.10) * expected_t;
        let poly_f20 = r_f20.vignette_poly.expect("interpolated vignette_poly");
        assert!(
            (poly_f20[0] - expected_k1).abs() < 1e-6 && (poly_f20[1] - expected_k2).abs() < 1e-6,
            "Expected exact log2(f_number) interpolation [{expected_k1:.6}, {expected_k2:.6}], got {poly_f20:?}"
        );
        // Must differ from naive linear-in-f-number interpolation
        let naive_linear_k1 = -0.45 + (-0.25 - (-0.45)) * ((2.0 - 1.4) / (2.8 - 1.4));
        assert!((poly_f20[0] - naive_linear_k1).abs() > 0.01);

        // Monotonic vignette reduction as lens stops down f/1.4 -> f/2.0 -> f/2.8 -> f/5.6
        assert!(
            r_f14.lens_vignette > r_f20.lens_vignette
                && r_f20.lens_vignette > r_f28.lens_vignette
                && r_f28.lens_vignette > r_f56.lens_vignette,
            "Vignette slider must drop monotonically with aperture: f1.4={} f2={} f2.8={} f5.6={}",
            r_f14.lens_vignette,
            r_f20.lens_vignette,
            r_f28.lens_vignette,
            r_f56.lens_vignette
        );

        // Independent R/B TCA channels must NOT be forced symmetric (r != -b)
        assert!(
            r_f20.lens_chromatic_aberration > 30.0
                && (r_f20.lens_chromatic_aberration + r_f20.lens_ca_blue).abs() > 15.0,
            "Independent R/B TCA must preserve asymmetric red={} and blue={}",
            r_f20.lens_chromatic_aberration,
            r_f20.lens_ca_blue
        );
    }
}
