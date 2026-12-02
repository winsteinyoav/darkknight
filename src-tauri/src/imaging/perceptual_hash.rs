//! Smart `64-bit dHash` Perceptual Duplicate/Burst Detector & Catalog Integrity (`ARCH-071`).

use std::collections::BTreeMap;
use std::path::Path;
use std::time::Instant;

use image::DynamicImage;
use rayon::prelude::*;

use crate::imaging::cache::{is_cache_entry_fresh, thumbnail_cache_path};
use crate::imaging::open_dynamic_image;
use crate::models::{CatalogScanReport, DuplicateGroup, DuplicateGroupKind, Flag, PhotoRecord};

pub const DUPLICATE_HAMMING_THRESHOLD: u32 = 4;
pub const DEFAULT_MAX_HAMMING: u32 = 10;

/// Multi-axis perceptual fingerprint combining 64-bit horizontal & vertical dHashes,
/// noise-deadband activity masks, luminance entropy statistics, 4×4 spatial `(Cb, Cr)`
/// chroma signature, and aspect ratio.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PerceptualFingerprint {
    pub h_hash: u64,
    pub v_hash: u64,
    pub active_mask_h: u64,
    pub active_mask_v: u64,
    pub luma_std: f32,
    pub active_fraction: f32,
    pub chroma_grid: [[f32; 2]; 16],
    pub aspect_ratio: f32,
}

impl PerceptualFingerprint {
    /// Returns `true` for flat/near-uniform frames (clear skies, dark night frames,
    /// lens-cap shots) that lack reliable gradient structure for perceptual clustering.
    #[inline]
    pub fn is_low_entropy(&self) -> bool {
        self.active_fraction < 0.25 || self.luma_std < 8.0
    }
}

fn empty_fingerprint(width: u32, height: u32) -> PerceptualFingerprint {
    PerceptualFingerprint {
        h_hash: 0,
        v_hash: 0,
        active_mask_h: 0,
        active_mask_v: 0,
        luma_std: 0.0,
        active_fraction: 0.0,
        chroma_grid: [[0.0; 2]; 16],
        aspect_ratio: if width > 0 && height > 0 {
            width as f32 / height as f32
        } else {
            1.0
        },
    }
}

fn average_luma_grid(
    buf: &[u8],
    w: usize,
    h: usize,
    ch: usize,
    cols: usize,
    rows: usize,
    out: &mut [f64],
) {
    for gy in 0..rows {
        let y0 = ((gy * h) / rows).min(h - 1);
        let y1 = (((gy + 1) * h) / rows).max(y0 + 1).min(h);
        for gx in 0..cols {
            let x0 = ((gx * w) / cols).min(w - 1);
            let x1 = (((gx + 1) * w) / cols).max(x0 + 1).min(w);
            let (mut sum, mut count) = (0.0_f64, 0u64);
            for y in y0..y1 {
                for x in x0..x1 {
                    let o = (y * w + x) * ch;
                    sum += 0.2126 * buf[o] as f64
                        + 0.7152 * buf[o + 1] as f64
                        + 0.0722 * buf[o + 2] as f64;
                    count += 1;
                }
            }
            out[gy * cols + gx] = sum / count.max(1) as f64;
        }
    }
}

fn compute_fingerprint_interleaved(
    buf: &[u8],
    width: u32,
    height: u32,
    ch: usize,
) -> PerceptualFingerprint {
    let (w, h) = (width as usize, height as usize);
    if w == 0 || h == 0 || ch < 3 || buf.len() < w * h * ch {
        return empty_fingerprint(width, height);
    }

    let mut luma_h = [0.0_f64; 72];
    let mut luma_v = [0.0_f64; 72];
    average_luma_grid(buf, w, h, ch, 9, 8, &mut luma_h);
    average_luma_grid(buf, w, h, ch, 8, 9, &mut luma_v);

    let (mut min_l, mut max_l, mut sum_l, mut sum_sq) =
        (f64::INFINITY, f64::NEG_INFINITY, 0.0, 0.0);
    for &v in luma_h.iter().chain(luma_v.iter()) {
        min_l = min_l.min(v);
        max_l = max_l.max(v);
        sum_l += v;
        sum_sq += v * v;
    }
    let n_cells = (luma_h.len() + luma_v.len()) as f64;
    let mean_l = sum_l / n_cells;
    let luma_std = ((sum_sq / n_cells) - mean_l * mean_l).max(0.0).sqrt() as f32;
    let luma_range = (max_l - min_l).max(0.0);
    let deadband = 2.5_f64.max(0.015 * luma_range);

    let (mut h_hash, mut active_mask_h) = (0u64, 0u64);
    for y in 0..8usize {
        for x in 0..8usize {
            let diff = luma_h[y * 9 + x + 1] - luma_h[y * 9 + x];
            let bit = 1u64 << (y * 8 + x);
            if diff > 0.0 {
                h_hash |= bit;
            }
            if diff.abs() >= deadband {
                active_mask_h |= bit;
            }
        }
    }

    let (mut v_hash, mut active_mask_v) = (0u64, 0u64);
    for y in 0..8usize {
        for x in 0..8usize {
            let diff = luma_v[(y + 1) * 8 + x] - luma_v[y * 8 + x];
            let bit = 1u64 << (y * 8 + x);
            if diff > 0.0 {
                v_hash |= bit;
            }
            if diff.abs() >= deadband {
                active_mask_v |= bit;
            }
        }
    }

    let active_fraction = (active_mask_h.count_ones() + active_mask_v.count_ones()) as f32 / 128.0;

    let mut chroma_grid = [[0.0_f32; 2]; 16];
    let inv_255 = 1.0_f64 / 255.0;
    for gy in 0..4usize {
        let y0 = ((gy * h) / 4).min(h - 1);
        let y1 = (((gy + 1) * h) / 4).max(y0 + 1).min(h);
        for gx in 0..4usize {
            let x0 = ((gx * w) / 4).min(w - 1);
            let x1 = (((gx + 1) * w) / 4).max(x0 + 1).min(w);
            let (mut sr, mut sg, mut sb, mut cnt) = (0.0_f64, 0.0_f64, 0.0_f64, 0u64);
            for y in y0..y1 {
                for x in x0..x1 {
                    let o = (y * w + x) * ch;
                    sr += buf[o] as f64;
                    sg += buf[o + 1] as f64;
                    sb += buf[o + 2] as f64;
                    cnt += 1;
                }
            }
            let scale = inv_255 / cnt.max(1) as f64;
            let (r, g, b) = (sr * scale, sg * scale, sb * scale);
            let cb = -0.168_736 * r - 0.331_264 * g + 0.5 * b;
            let cr = 0.5 * r - 0.418_688 * g - 0.081_312 * b;
            chroma_grid[gy * 4 + gx] = [cb as f32, cr as f32];
        }
    }

    PerceptualFingerprint {
        h_hash,
        v_hash,
        active_mask_h,
        active_mask_v,
        luma_std,
        active_fraction,
        chroma_grid,
        aspect_ratio: width as f32 / height as f32,
    }
}

pub fn compute_fingerprint_rgb8(rgb: &[u8], width: u32, height: u32) -> PerceptualFingerprint {
    compute_fingerprint_interleaved(rgb, width, height, 3)
}

pub fn compute_fingerprint_rgba8(rgba: &[u8], width: u32, height: u32) -> PerceptualFingerprint {
    compute_fingerprint_interleaved(rgba, width, height, 4)
}

pub fn compute_fingerprint_image(img: &DynamicImage) -> PerceptualFingerprint {
    match img {
        DynamicImage::ImageRgb8(b) => compute_fingerprint_rgb8(b.as_raw(), b.width(), b.height()),
        DynamicImage::ImageRgba8(b) => compute_fingerprint_rgba8(b.as_raw(), b.width(), b.height()),
        other => {
            let rgb = other.to_rgb8();
            compute_fingerprint_rgb8(rgb.as_raw(), rgb.width(), rgb.height())
        }
    }
}

/// Computes normalized perceptual Hamming distance (`0..=64`) over mutually active
/// horizontal + vertical gradient bits, guarding against horizon-dominated matches
/// and penalizing severe structural-mask mismatch.
pub fn fingerprint_hamming_distance(a: &PerceptualFingerprint, b: &PerceptualFingerprint) -> u32 {
    let mutual_h = a.active_mask_h & b.active_mask_h;
    let mutual_v = a.active_mask_v & b.active_mask_v;
    let active_h = mutual_h.count_ones();
    let active_v = mutual_v.count_ones();
    let mutual_cnt = active_h + active_v;
    let union_h = (a.active_mask_h | b.active_mask_h).count_ones();
    let union_v = (a.active_mask_v | b.active_mask_v).count_ones();
    let union_cnt = union_h + union_v;
    if mutual_cnt < 12 || union_cnt == 0 {
        return 64;
    }
    let diff_h = ((a.h_hash ^ b.h_hash) & mutual_h).count_ones();
    let diff_v = ((a.v_hash ^ b.v_hash) & mutual_v).count_ones();
    let exact_match = diff_h == 0 && diff_v == 0 && union_cnt == mutual_cnt;
    let base_rate = if active_h >= 6 && active_v >= 6 {
        let rate_h = diff_h as f64 / active_h as f64;
        let rate_v = diff_v as f64 / active_v as f64;
        let horizon_pen = if !exact_match && active_h < 10 && active_v >= 20 {
            0.18
        } else {
            0.0
        };
        0.55 * rate_h + 0.45 * rate_v + horizon_pen
    } else if active_h < 10 && active_v >= 20 {
        if exact_match {
            0.0
        } else {
            let rate_v = diff_v as f64 / active_v as f64;
            let rate_h = if union_h > 0 {
                1.0 - (active_h.saturating_sub(diff_h) as f64 / union_h as f64)
            } else {
                0.0
            };
            let horizon_pen = if rate_h > 0.0 || diff_v > 0 {
                0.18
            } else {
                0.0
            };
            0.55 * rate_h + 0.45 * rate_v + horizon_pen
        }
    } else {
        (diff_h + diff_v) as f64 / mutual_cnt as f64
    };
    let mutual_dist = base_rate * 64.0;
    let overlap_ratio = mutual_cnt as f64 / union_cnt as f64;
    let penalty = if overlap_ratio < 0.6 {
        (0.6 - overlap_ratio) * 64.0
    } else {
        0.0
    };
    (mutual_dist + penalty).round().clamp(0.0, 64.0) as u32
}

/// Computes mean Euclidean `(Cb, Cr)` spatial chroma distance across the 4×4 grid.
pub fn fingerprint_chroma_distance(a: &PerceptualFingerprint, b: &PerceptualFingerprint) -> f32 {
    let mut sum = 0.0_f32;
    for i in 0..16 {
        let dcb = a.chroma_grid[i][0] - b.chroma_grid[i][0];
        let dcr = a.chroma_grid[i][1] - b.chroma_grid[i][1];
        sum += (dcb * dcb + dcr * dcr).sqrt();
    }
    sum / 16.0
}

fn compute_dhash_interleaved(buf: &[u8], width: u32, height: u32, ch: usize) -> u64 {
    let (w, h) = (width as usize, height as usize);
    if w == 0 || h == 0 || ch < 3 || buf.len() < w * h * ch {
        return 0;
    }
    let mut luma = [0.0_f64; 72];
    for gy in 0..8usize {
        let y0 = ((gy * h) / 8).min(h - 1);
        let y1 = (((gy + 1) * h) / 8).max(y0 + 1).min(h);
        for gx in 0..9usize {
            let x0 = ((gx * w) / 9).min(w - 1);
            let x1 = (((gx + 1) * w) / 9).max(x0 + 1).min(w);
            let (mut sum, mut count) = (0.0_f64, 0u64);
            for y in y0..y1 {
                for x in x0..x1 {
                    let o = (y * w + x) * ch;
                    sum += 0.2126 * buf[o] as f64
                        + 0.7152 * buf[o + 1] as f64
                        + 0.0722 * buf[o + 2] as f64;
                    count += 1;
                }
            }
            luma[gy * 9 + gx] = sum / count.max(1) as f64;
        }
    }
    let mut hash = 0u64;
    for y in 0..8usize {
        for x in 0..8usize {
            if luma[y * 9 + x + 1] > luma[y * 9 + x] {
                hash |= 1u64 << (y * 8 + x);
            }
        }
    }
    hash
}

pub fn compute_dhash_rgb8(rgb: &[u8], width: u32, height: u32) -> u64 {
    compute_dhash_interleaved(rgb, width, height, 3)
}

pub fn compute_dhash_rgba8(rgba: &[u8], width: u32, height: u32) -> u64 {
    compute_dhash_interleaved(rgba, width, height, 4)
}

pub fn compute_dhash_image(img: &DynamicImage) -> u64 {
    match img {
        DynamicImage::ImageRgb8(b) => compute_dhash_rgb8(b.as_raw(), b.width(), b.height()),
        DynamicImage::ImageRgba8(b) => compute_dhash_rgba8(b.as_raw(), b.width(), b.height()),
        other => {
            let rgb = other.to_rgb8();
            compute_dhash_rgb8(rgb.as_raw(), rgb.width(), rgb.height())
        }
    }
}

#[inline]
pub fn dhash_to_hex(hash: u64) -> String {
    format!("{:016x}", hash)
}

#[inline]
pub fn hamming_distance(a: u64, b: u64) -> u32 {
    (a ^ b).count_ones()
}

#[inline]
pub fn similarity_pct_from_hamming(dist: u32) -> u8 {
    (((64 - dist.min(64)) as f64 / 64.0) * 100.0).round() as u8
}

fn dsu_find(parent: &mut [usize], mut x: usize) -> usize {
    while parent[x] != x {
        parent[x] = parent[parent[x]];
        x = parent[x];
    }
    x
}

fn select_best_photo_id(entries: &[(&PhotoRecord, u64)], indices: &[usize]) -> String {
    let rank = |p: &PhotoRecord| {
        (
            u8::from(p.flag == Flag::Pick),
            p.rating,
            (p.width as u64) * (p.height as u64),
        )
    };
    let mut best = (indices[0], rank(entries[indices[0]].0));
    for &i in &indices[1..] {
        let r = rank(entries[i].0);
        if r > best.1 {
            best = (i, r);
        }
    }
    entries[best.0].0.id.clone()
}

/// Clusters `(photo, dhash)` entries via Union-Find connected components (`<= max_hamming`).
/// Components with `max_hamming <= 4` are `Duplicate`; `5..=max_hamming` are `Burst`.
pub fn cluster_dhashes(entries: &[(&PhotoRecord, u64)], max_hamming: u32) -> Vec<DuplicateGroup> {
    let n = entries.len();
    if n < 2 {
        return Vec::new();
    }
    let threshold = max_hamming.min(64);
    let mut parent: Vec<usize> = (0..n).collect();
    for i in 0..n {
        for j in (i + 1)..n {
            if hamming_distance(entries[i].1, entries[j].1) <= threshold {
                let (ra, rb) = (dsu_find(&mut parent, i), dsu_find(&mut parent, j));
                if ra != rb {
                    parent[ra.max(rb)] = ra.min(rb);
                }
            }
        }
    }
    let mut comps: BTreeMap<usize, Vec<usize>> = BTreeMap::new();
    for i in 0..n {
        comps.entry(dsu_find(&mut parent, i)).or_default().push(i);
    }
    let mut groups: Vec<DuplicateGroup> = Vec::new();
    for indices in comps.into_values().filter(|v| v.len() >= 2) {
        let mut group_max = 0u32;
        for a in 0..indices.len() {
            for b in (a + 1)..indices.len() {
                group_max = group_max.max(hamming_distance(
                    entries[indices[a]].1,
                    entries[indices[b]].1,
                ));
            }
        }
        let kind = if group_max <= DUPLICATE_HAMMING_THRESHOLD {
            DuplicateGroupKind::Duplicate
        } else {
            DuplicateGroupKind::Burst
        };
        groups.push(DuplicateGroup {
            id: String::new(),
            kind,
            photo_ids: indices.iter().map(|&i| entries[i].0.id.clone()).collect(),
            best_photo_id: select_best_photo_id(entries, &indices),
            similarity_pct: similarity_pct_from_hamming(group_max),
            max_hamming: group_max,
            assessments: Vec::new(),
        });
    }
    groups.sort_by(|a, b| {
        u8::from(a.kind == DuplicateGroupKind::Burst)
            .cmp(&u8::from(b.kind == DuplicateGroupKind::Burst))
            .then_with(|| a.max_hamming.cmp(&b.max_hamming))
            .then_with(|| a.best_photo_id.cmp(&b.best_photo_id))
    });
    for (idx, g) in groups.iter_mut().enumerate() {
        g.id = format!("dup-{}", idx + 1);
    }
    groups
}

/// Scans catalog photos in parallel (`rayon`) for offline files and duplicate/burst clusters.
pub fn scan_catalog_duplicates_and_integrity(
    photos: &[PhotoRecord],
    cache_dir: &Path,
    max_hamming_distance: Option<u32>,
) -> CatalogScanReport {
    let started = Instant::now();
    let max_hamming = max_hamming_distance.unwrap_or(DEFAULT_MAX_HAMMING).min(64);
    let scanned: Vec<(usize, bool, Option<u64>)> = photos
        .par_iter()
        .enumerate()
        .map(|(idx, photo)| {
            let src = Path::new(&photo.file_path);
            if !src.exists() {
                return (idx, false, None);
            }
            let thumb = thumbnail_cache_path(cache_dir, &photo.id);
            let img = if is_cache_entry_fresh(&thumb, src) {
                open_dynamic_image(&thumb).or_else(|_| crate::imaging::open_analysis_image(src))
            } else {
                crate::imaging::open_analysis_image(src)
            };
            (idx, true, img.ok().map(|d| compute_dhash_image(&d)))
        })
        .collect();
    let mut offline_photo_ids = Vec::new();
    let mut hashed_entries: Vec<(&PhotoRecord, u64)> = Vec::with_capacity(photos.len());
    for (idx, exists, maybe_hash) in scanned {
        if !exists {
            offline_photo_ids.push(photos[idx].id.clone());
        } else if let Some(hash) = maybe_hash {
            hashed_entries.push((&photos[idx], hash));
        }
    }
    let mut groups = cluster_dhashes(&hashed_entries, max_hamming);

    // Phase 2 (v0.61.0): Run high-resolution quality & defect analysis ONLY on photos that
    // landed in duplicate/burst groups (parallel via Rayon, using preview cache or O(1) embedded previews).
    if !groups.is_empty() {
        use std::collections::{HashMap, HashSet};
        let photo_by_id: HashMap<&str, &PhotoRecord> =
            photos.iter().map(|p| (p.id.as_str(), p)).collect();
        let mut unique_ids: Vec<&str> = Vec::new();
        let mut seen: HashSet<&str> = HashSet::new();
        for g in &groups {
            for pid in &g.photo_ids {
                if seen.insert(pid.as_str()) {
                    unique_ids.push(pid.as_str());
                }
            }
        }
        let assessed: HashMap<String, crate::models::catalog_tools::DuplicatePhotoAssessment> =
            unique_ids
                .par_iter()
                .filter_map(|&pid| {
                    let photo = *photo_by_id.get(pid)?;
                    let src = Path::new(&photo.file_path);
                    let (prev_jpg, prev_png) =
                        crate::imaging::cache::preview_cache_paths(cache_dir, &photo.id);
                    let img = if is_cache_entry_fresh(&prev_jpg, src) {
                        open_dynamic_image(&prev_jpg)
                            .or_else(|_| crate::imaging::open_analysis_image(src))
                    } else if is_cache_entry_fresh(&prev_png, src) {
                        open_dynamic_image(&prev_png)
                            .or_else(|_| crate::imaging::open_analysis_image(src))
                    } else {
                        crate::imaging::open_analysis_image(src)
                    }
                    .ok()?;
                    Some((
                        photo.id.clone(),
                        crate::imaging::cull_quality::assess_photo_quality(photo, &img),
                    ))
                })
                .collect();

        for g in &mut groups {
            crate::imaging::cull_quality::sort_and_annotate_group(g, &photo_by_id, &assessed);
        }
    }

    let dup_cnt = groups
        .iter()
        .filter(|g| g.kind == DuplicateGroupKind::Duplicate)
        .count();
    CatalogScanReport {
        scanned_count: photos.len(),
        duplicate_group_count: dup_cnt,
        burst_group_count: groups.len() - dup_cnt,
        offline_count: offline_photo_ids.len(),
        offline_photo_ids,
        groups,
        duration_ms: started.elapsed().as_millis() as u64,
    }
}
