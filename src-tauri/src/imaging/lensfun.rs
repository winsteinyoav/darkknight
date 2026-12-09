//! Worldwide Lensfun Optical Database Loader & Custom `.xml` Parser (v0.35.0).
//!
//! Loads the compact CC BY-SA 3.0 optical calibration catalog (`shared/lensfun_db.json`)
//! into an indexed `OnceLock` cache for sub-millisecond O(N) lens matching and provides
//! a zero-dependency pure-Rust `parse_lensfun_xml()` parser matching TypeScript 1:1.

use std::collections::HashSet;
use std::sync::OnceLock;

use serde::Deserialize;

use crate::imaging::lens_profiles::{
    boundary_pattern_matches, brands_compatible, canonicalize_lens_compact,
    extract_lens_brand_mask, has_identifying_lens_token, normalize_lens_name, LensFocalPoint,
    LensProfileEntry,
};

#[path = "lensfun_xml.rs"]
mod xml;

pub use xml::parse_lensfun_xml;

pub const LENSFUN_DB_JSON: &str = include_str!("../../../shared/lensfun_db.json");

type CompactEntry = (String, String, String, Vec<String>, Vec<[f64; 5]>);

#[derive(Debug, Deserialize)]
struct CompactLensfunDb {
    entries: Vec<CompactEntry>,
}

/// Pre-normalized lens profile entry for allocation-free O(N) boundary-safe matching.
#[derive(Debug, Clone)]
pub(crate) struct IndexedLensProfile {
    pub entry: LensProfileEntry,
    pub brand_mask: u64,
    pub norm_patterns: Vec<(String, String)>,
}

pub(crate) fn index_profile(entry: LensProfileEntry) -> IndexedLensProfile {
    let brand_mask = extract_lens_brand_mask(&normalize_lens_name(&entry.display_name));
    let norm_patterns = entry
        .match_patterns
        .iter()
        .filter_map(|raw| {
            let norm = normalize_lens_name(raw);
            (!norm.is_empty()).then(|| {
                let compact = canonicalize_lens_compact(&norm);
                (norm, compact)
            })
        })
        .collect();
    IndexedLensProfile {
        entry,
        brand_mask,
        norm_patterns,
    }
}

fn load_compact_lensfun_db() -> Vec<IndexedLensProfile> {
    let db: CompactLensfunDb = serde_json::from_str(LENSFUN_DB_JSON)
        .expect("LENSFUN_DB_JSON must be valid compact Lensfun DB JSON");
    db.entries
        .into_iter()
        .filter_map(
            |(id, mount, display_name, mut match_patterns, raw_points)| {
                if id.is_empty() || raw_points.is_empty() || match_patterns.is_empty() {
                    return None;
                }
                if match_patterns
                    .iter()
                    .any(|p| has_identifying_lens_token(&normalize_lens_name(p)))
                {
                    match_patterns.retain(|p| has_identifying_lens_token(&normalize_lens_name(p)));
                }
                let focal_points: Vec<LensFocalPoint> = raw_points
                    .into_iter()
                    .filter(|p| p.iter().all(|v| v.is_finite()) && p[0] > 0.0)
                    .map(|p| LensFocalPoint {
                        focal_mm: p[0],
                        distortion: p[1],
                        distortion_k2: p[2],
                        vignette: p[3],
                        chromatic_aberration: p[4],
                        tca_red: None,
                        tca_blue: None,
                        vignette_table: Vec::new(),
                    })
                    .collect();
                (!focal_points.is_empty()).then(|| {
                    index_profile(LensProfileEntry {
                        id,
                        mount,
                        display_name,
                        match_patterns,
                        focal_points,
                    })
                })
            },
        )
        .collect()
}

pub(crate) fn lensfun_indexed_profiles() -> &'static [IndexedLensProfile] {
    static INDEXED: OnceLock<Vec<IndexedLensProfile>> = OnceLock::new();
    INDEXED.get_or_init(load_compact_lensfun_db)
}

/// Returns the number of calibrated worldwide profiles bundled from Lensfun.
pub fn lensfun_profile_count() -> usize {
    lensfun_indexed_profiles().len()
}

/// Matches a pre-normalized lens string against the worldwide Lensfun catalog using
/// brand compatibility, token/number boundary checks, and longest-pattern specificity.
pub(crate) fn match_lensfun_profile(
    normalized: &str,
    compact: &str,
    byte_map: &[usize],
    input_brands: u64,
) -> Option<&'static LensProfileEntry> {
    let mut best: Option<(&'static LensProfileEntry, usize)> = None;
    for item in lensfun_indexed_profiles() {
        if !brands_compatible(input_brands, item.brand_mask) {
            continue;
        }
        for (pat, pat_compact) in &item.norm_patterns {
            if boundary_pattern_matches(normalized, compact, byte_map, pat_compact)
                && best.is_none_or(|(_, best_len)| pat.len() > best_len)
            {
                best = Some((&item.entry, pat.len()));
            }
        }
    }
    best.map(|(entry, _)| entry)
}

fn has_distinctive_optical_signature(norm_model: &str) -> bool {
    if norm_model.len() < 8
        || !norm_model.contains(' ')
        || norm_model.contains("fixed lens")
        || norm_model == "standard"
        || norm_model.starts_with("standard ")
    {
        return false;
    }
    let b = norm_model.as_bytes();
    let has_focal = norm_model.match_indices("mm").any(|(i, _)| {
        b[..i]
            .iter()
            .rev()
            .find(|c| !c.is_ascii_whitespace())
            .is_some_and(|c| c.is_ascii_digit())
    });
    let has_ap = norm_model.contains("f/")
        || norm_model.contains("1:")
        || b.windows(2).any(|w| w[0] == b'f' && w[1].is_ascii_digit());
    has_focal && has_ap && has_identifying_lens_token(norm_model)
}

fn build_display_name(maker: &str, model: &str) -> String {
    let (nm, nl) = (maker.to_ascii_lowercase(), model.to_ascii_lowercase());
    if !nm.is_empty()
        && (nl == nm || nl.starts_with(&format!("{nm} ")) || nl.starts_with(&format!("{nm}-")))
    {
        model.to_string()
    } else if !maker.is_empty() {
        format!("{maker} {model}")
    } else {
        model.to_string()
    }
}

fn slugify_id(display_name: &str, used_ids: &mut HashSet<String>) -> String {
    let mut slug = String::new();
    let mut prev_dash = true;
    for ch in display_name.chars() {
        if ch.is_ascii_alphanumeric() {
            slug.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if !prev_dash {
            slug.push('-');
            prev_dash = true;
        }
        if slug.len() >= 64 {
            break;
        }
    }
    let trimmed = slug.trim_matches('-');
    let base = if trimmed.is_empty() {
        "lf-lens".to_string()
    } else {
        format!("lf-{trimmed}")
    };
    let mut cand = base.clone();
    let mut n = 2usize;
    while !used_ids.insert(cand.clone()) {
        cand = format!("{base}-{n}");
        n += 1;
    }
    cand
}
