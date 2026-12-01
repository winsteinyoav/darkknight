//! Worldwide Lensfun Optical Database Loader & Custom `.xml` Parser (v0.35.0).
//!
//! Loads the compact CC BY-SA 3.0 optical calibration catalog (`shared/lensfun_db.json`)
//! into an indexed `OnceLock` cache for sub-millisecond O(N) lens matching and provides
//! a zero-dependency pure-Rust `parse_lensfun_xml()` parser matching TypeScript 1:1.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::OnceLock;

use serde::Deserialize;

use crate::imaging::lens_profiles::{
    boundary_pattern_matches, brands_compatible, canonicalize_lens_compact,
    extract_lens_brand_mask, has_identifying_lens_token, normalize_lens_name, LensFocalPoint,
    LensProfileEntry,
};

pub const LENSFUN_DB_JSON: &str = include_str!("../../../shared/lensfun_db.json");
const MAX_FOCAL_POINTS: usize = 12;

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

#[inline]
fn clamp_round(value: f64) -> f64 {
    if !value.is_finite() {
        return 0.0;
    }
    f64::from((value.round() as i32).clamp(-100, 100))
}

fn attr_f64(attrs: &HashMap<String, String>, key: &str, default: f64) -> Option<f64> {
    match attrs.get(key) {
        Some(v) => v.trim().parse::<f64>().ok().filter(|n| n.is_finite()),
        None => Some(default),
    }
}

fn sensor_aspect(mount: &str, cropfactor: f64) -> f64 {
    let m = mount.to_ascii_lowercase();
    let is_43 = ["micro 4/3", "4/3", "mft", "four thirds"]
        .iter()
        .any(|k| m.contains(k));
    if is_43 || (cropfactor.is_finite() && cropfactor >= 1.9) {
        4.0 / 3.0
    } else {
        1.5
    }
}

fn fit_distortion(model: &str, attrs: &HashMap<String, String>, r_max: f64) -> Option<(f64, f64)> {
    let g_attr = |k| attr_f64(attrs, k, 0.0);
    let (f0, c) = match model {
        "ptlens" => {
            let (a, b, cv) = (g_attr("a")?, g_attr("b")?, g_attr("c")?);
            let d = 1.0 - a - b - cv;
            (d, [d, cv, b, a])
        }
        "poly3" => {
            let k1 = g_attr("k1")?;
            (1.0 - k1, [1.0 - k1, 0.0, k1, 0.0])
        }
        "poly5" => (1.0, [1.0, g_attr("k1")?, g_attr("k2")?, 0.0]),
        _ => return None,
    };
    if !f0.is_finite() || f0.abs() < 1e-6 {
        return None;
    }
    let (mut s11, mut s12, mut s22, mut b1, mut b2) = (0.0, 0.0, 0.0, 0.0, 0.0);
    for step in 1..=10 {
        let r = f64::from(step) * 0.1;
        let rl = r_max * r;
        let fl = if model == "poly5" {
            let rl2 = rl * rl;
            c[0] + c[1] * rl2 + c[2] * rl2 * rl2
        } else {
            c[0] + c[1] * rl + c[2] * rl * rl + c[3] * rl * rl * rl
        };
        let g = fl / f0 - 1.0;
        if !g.is_finite() {
            return None;
        }
        let (r2, r4) = (r * r, r * r * r * r);
        s11 += r * r4;
        s12 += r * r2 * r4;
        s22 += r * r4 * r4;
        b1 += r * r2 * g;
        b2 += r * r4 * g;
    }
    let det = s11 * s22 - s12 * s12;
    if !det.is_finite() || det.abs() < 1e-12 {
        return None;
    }
    let (k1_dk, k2_dk) = ((b1 * s22 - b2 * s12) / det, (s11 * b2 - s12 * b1) / det);
    (k1_dk.is_finite() && k2_dk.is_finite()).then(|| {
        (
            clamp_round(k1_dk / 0.30 * 100.0),
            clamp_round(k2_dk / 0.14 * 100.0),
        )
    })
}

fn compute_vignette_slider(k1: f64, k2: f64, k3: f64) -> Option<f64> {
    (k1.is_finite() && k2.is_finite() && k3.is_finite()).then(|| {
        let gain = 1.0 / (1.0 + k1 + k2 + k3).clamp(0.25, 1.25);
        clamp_round((gain - 1.0) / 0.65 * 100.0)
    })
}

fn compute_tca_slider(model: &str, attrs: &HashMap<String, String>, r_max: f64) -> Option<f64> {
    if !matches!(model, "poly3" | "linear") {
        return None;
    }
    let rk = if attrs.contains_key("vr") { "vr" } else { "kr" };
    let bk = if attrs.contains_key("vb") { "vb" } else { "kb" };
    let (vr, vb) = (attr_f64(attrs, rk, 1.0)?, attr_f64(attrs, bk, 1.0)?);
    let ga = |k| attr_f64(attrs, k, 0.0);
    let (cr, cb, br, bb) = if model == "poly3" {
        (ga("cr")?, ga("cb")?, ga("br")?, ga("bb")?)
    } else {
        (0.0, 0.0, 0.0, 0.0)
    };
    let re = 0.85 * r_max;
    let dr = (vr - 1.0) + cr * re + br * re * re;
    let db = (vb - 1.0) + cb * re + bb * re * re;
    Some(clamp_round(((dr - db) * 0.5 / 0.006) * 100.0))
}

fn strip_xml_comments(xml: &str) -> String {
    let mut out = String::with_capacity(xml.len());
    let mut rest = xml;
    while let Some(start) = rest.find("<!--") {
        out.push_str(&rest[..start]);
        let Some(end) = rest[start + 4..].find("-->") else {
            return out;
        };
        rest = &rest[start + 4 + end + 3..];
    }
    out.push_str(rest);
    out
}

fn decode_xml_text(raw: &str) -> String {
    raw.replace("&amp;", "&")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn parse_xml_attributes(input: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let (bytes, mut i) = (input.as_bytes(), 0);
    while i < bytes.len() {
        while i < bytes.len() && (bytes[i].is_ascii_whitespace() || bytes[i] == b'/') {
            i += 1;
        }
        let ks = i;
        while i < bytes.len() && !bytes[i].is_ascii_whitespace() && !matches!(bytes[i], b'=' | b'/')
        {
            i += 1;
        }
        let key = input[ks..i].trim().to_ascii_lowercase();
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if bytes.get(i) != Some(&b'=') {
            continue;
        }
        i += 1;
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if let Some(&q @ (b'"' | b'\'')) = bytes.get(i) {
            i += 1;
            let vs = i;
            while i < bytes.len() && bytes[i] != q {
                i += 1;
            }
            if !key.is_empty() {
                map.insert(key, decode_xml_text(&input[vs..i]));
            }
            i = (i + 1).min(bytes.len());
        }
    }
    map
}

fn scan_tag_elements<'a>(src: &'a str, tag: &str) -> Vec<(&'a str, &'a str)> {
    let lower = src.to_ascii_lowercase();
    let open = format!("<{tag}");
    let close = format!("</{tag}>");
    let mut out = Vec::new();
    let mut pos = 0;
    while let Some(rel) = lower[pos..].find(&open) {
        let after = pos + rel + open.len();
        let next = lower.as_bytes().get(after).copied();
        if !matches!(next, Some(b'>' | b' ' | b'\t' | b'\n' | b'\r')) {
            pos = after;
            continue;
        }
        let Some(end_open) = lower[after..].find('>') else {
            break;
        };
        let body_start = after + end_open + 1;
        let Some(end_close) = lower[body_start..].find(&close) else {
            break;
        };
        out.push((
            &src[after..after + end_open],
            &src[body_start..body_start + end_close],
        ));
        pos = body_start + end_close + close.len();
    }
    out
}

fn extract_first_plain_tag(block: &str, tag: &str) -> Option<String> {
    let mut fallback = None;
    for (attrs_raw, body) in scan_tag_elements(block, tag) {
        let text = decode_xml_text(body);
        if text.is_empty() {
            continue;
        }
        if !parse_xml_attributes(attrs_raw).contains_key("lang") {
            return Some(text);
        }
        if fallback.is_none() {
            fallback = Some(text);
        }
    }
    fallback
}

fn interpolate_series(series: &[(f64, f64)], focal: f64) -> f64 {
    let Some(&first) = series.first() else {
        return 0.0;
    };
    if series.len() == 1 || focal <= first.0 {
        return first.1;
    }
    let last = series[series.len() - 1];
    if focal >= last.0 {
        return last.1;
    }
    for pair in series.windows(2) {
        let ((f0, v0), (f1, v1)) = (pair[0], pair[1]);
        if focal >= f0 && focal <= f1 {
            let t = if f1 - f0 > 1e-6 {
                (focal - f0) / (f1 - f0)
            } else {
                0.0
            };
            return v0 + (v1 - v0) * t;
        }
    }
    last.1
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

fn attr_pos_f64(attrs: &HashMap<String, String>, key: &str) -> Option<f64> {
    attrs
        .get(key)
        .and_then(|v| v.trim().parse::<f64>().ok())
        .filter(|n| n.is_finite() && *n > 0.0)
}

fn parse_calibration_points(cal_body: &str, r_max: f64) -> (Vec<LensFocalPoint>, usize) {
    let mut dist_map: BTreeMap<i64, (f64, f64)> = BTreeMap::new();
    let mut vig_best: BTreeMap<i64, (f64, f64, f64)> = BTreeMap::new();
    let mut tca_map: BTreeMap<i64, f64> = BTreeMap::new();

    let mut pos = 0;
    while let Some(rel) = cal_body[pos..].find('<') {
        let start = pos + rel;
        let Some(end_rel) = cal_body[start..].find('>') else {
            break;
        };
        let inner = cal_body[start + 1..start + end_rel].trim();
        pos = start + end_rel + 1;
        if inner.starts_with(['/', '!', '?']) {
            continue;
        }
        let ne = inner
            .find(|c: char| c.is_ascii_whitespace() || c == '/')
            .unwrap_or(inner.len());
        let kind = inner[..ne].to_ascii_lowercase();
        if !matches!(kind.as_str(), "distortion" | "vignetting" | "tca") {
            continue;
        }
        let attrs = parse_xml_attributes(&inner[ne..]);
        let Some(focal_raw) = attr_pos_f64(&attrs, "focal") else {
            continue;
        };
        let fk = (focal_raw * 100.0).round() as i64;
        let m = attrs
            .get("model")
            .map(|s| s.to_ascii_lowercase())
            .unwrap_or_default();

        match kind.as_str() {
            "distortion" => {
                if let Some(fit) = fit_distortion(&m, &attrs, r_max) {
                    dist_map.insert(fk, fit);
                }
            }
            "vignetting" if m == "pa" => {
                let Some(ap) = attr_pos_f64(&attrs, "aperture") else {
                    continue;
                };
                let dist = attr_f64(&attrs, "distance", 1000.0).unwrap_or(1000.0);
                let (k1, k2, k3) = (
                    attr_f64(&attrs, "k1", 0.0).unwrap_or(0.0),
                    attr_f64(&attrs, "k2", 0.0).unwrap_or(0.0),
                    attr_f64(&attrs, "k3", 0.0).unwrap_or(0.0),
                );
                if let Some(vig) = compute_vignette_slider(k1, k2, k3) {
                    let take = vig_best.get(&fk).is_none_or(|(pa, pd, _)| {
                        ap < pa - 1e-6 || ((ap - pa).abs() <= 1e-6 && dist > *pd)
                    });
                    if take {
                        vig_best.insert(fk, (ap, dist, vig));
                    }
                }
            }
            "tca" => {
                if let Some(ca) = compute_tca_slider(&m, &attrs, r_max) {
                    tca_map.insert(fk, ca);
                }
            }
            _ => {}
        }
    }
    if dist_map.is_empty() && vig_best.is_empty() && tca_map.is_empty() {
        return (Vec::new(), 0);
    }

    let mut keys: Vec<i64> = dist_map
        .keys()
        .chain(vig_best.keys())
        .chain(tca_map.keys())
        .copied()
        .collect();
    keys.sort_unstable();
    keys.dedup();
    if keys.len() > MAX_FOCAL_POINTS {
        let n = keys.len();
        keys = (0..MAX_FOCAL_POINTS)
            .map(|i| {
                keys[(((i * (n - 1)) as f64 / (MAX_FOCAL_POINTS - 1) as f64).round() as usize)
                    .min(n - 1)]
            })
            .collect();
        keys.sort_unstable();
        keys.dedup();
    }

    let to_series = |it: Vec<(i64, f64)>| -> Vec<(f64, f64)> {
        it.into_iter().map(|(k, v)| (k as f64 / 100.0, v)).collect()
    };
    let dk1 = to_series(dist_map.iter().map(|(&k, v)| (k, v.0)).collect());
    let dk2 = to_series(dist_map.iter().map(|(&k, v)| (k, v.1)).collect());
    let vg = to_series(vig_best.iter().map(|(&k, v)| (k, v.2)).collect());
    let tc = to_series(tca_map.iter().map(|(&k, &v)| (k, v)).collect());

    let points: Vec<LensFocalPoint> = keys
        .iter()
        .map(|&fk| {
            let f = fk as f64 / 100.0;
            LensFocalPoint {
                focal_mm: f,
                distortion: clamp_round(interpolate_series(&dk1, f)),
                distortion_k2: clamp_round(interpolate_series(&dk2, f)),
                vignette: clamp_round(interpolate_series(&vg, f)),
                chromatic_aberration: clamp_round(interpolate_series(&tc, f)),
            }
        })
        .collect();
    let score = points.len() * 4
        + usize::from(!dist_map.is_empty()) * 2
        + usize::from(!vig_best.is_empty())
        + usize::from(!tca_map.is_empty());
    (points, score)
}

/// Parses an arbitrary Lensfun `.xml` calibration string into DarkKnight `LensProfileEntry`
/// records using the exact same optical math as `scripts/sync-lensfun-db.mjs` and TypeScript.
pub fn parse_lensfun_xml(xml: &str) -> Result<Vec<LensProfileEntry>, String> {
    if xml.trim().is_empty() || !xml.contains('<') {
        return Err("Invalid Lensfun XML: input is empty or missing XML tags".to_string());
    }
    let cleaned = strip_xml_comments(xml);
    let mut used_ids = HashSet::new();
    let mut dedup: HashMap<String, (usize, usize)> = HashMap::new();
    let mut entries: Vec<LensProfileEntry> = Vec::new();

    for (_, lens_body) in scan_tag_elements(&cleaned, "lens") {
        let Some(model) = extract_first_plain_tag(lens_body, "model") else {
            continue;
        };
        let maker = extract_first_plain_tag(lens_body, "maker").unwrap_or_default();
        let mount =
            extract_first_plain_tag(lens_body, "mount").unwrap_or_else(|| "Generic".to_string());
        let cropfactor = extract_first_plain_tag(lens_body, "cropfactor")
            .and_then(|s| s.parse::<f64>().ok())
            .filter(|v| v.is_finite())
            .unwrap_or(1.0);
        let aspect = sensor_aspect(&mount, cropfactor);
        let r_max = (1.0 + aspect * aspect).sqrt();

        let cal_elems = scan_tag_elements(lens_body, "calibration");
        let Some((_, cal_body)) = cal_elems.first() else {
            continue;
        };
        let (focal_points, score) = parse_calibration_points(cal_body, r_max);
        if focal_points.is_empty() {
            continue;
        }

        let display_name = build_display_name(&maker, &model);
        let dedup_key = normalize_lens_name(&format!("{maker} {model}"));
        if let Some((existing_idx, existing_score)) = dedup.get_mut(&dedup_key) {
            if score > *existing_score {
                entries[*existing_idx].focal_points = focal_points;
                *existing_score = score;
            }
            continue;
        }

        let mut match_patterns = Vec::new();
        let norm_display = normalize_lens_name(&display_name);
        if norm_display.len() >= 4 {
            match_patterns.push(norm_display.clone());
        }
        let norm_model = normalize_lens_name(&model);
        if has_distinctive_optical_signature(&norm_model) && norm_model != norm_display {
            match_patterns.push(norm_model);
        }
        if match_patterns.is_empty() {
            continue;
        }

        let id = slugify_id(&display_name, &mut used_ids);
        let idx = entries.len();
        entries.push(LensProfileEntry {
            id,
            mount,
            display_name,
            match_patterns,
            focal_points,
        });
        dedup.insert(dedup_key, (idx, score));
    }

    Ok(entries)
}
