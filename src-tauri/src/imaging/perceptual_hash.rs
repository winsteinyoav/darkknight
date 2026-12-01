//! Smart `64-bit dHash` Perceptual Duplicate/Burst Detector & Catalog Integrity (`ARCH-071`).

use std::collections::BTreeMap;
use std::path::Path;
use std::time::Instant;

use image::DynamicImage;
use rayon::prelude::*;

use crate::imaging::cache::thumbnail_cache_path;
use crate::imaging::open_dynamic_image;
use crate::models::{CatalogScanReport, DuplicateGroup, DuplicateGroupKind, Flag, PhotoRecord};

pub const DUPLICATE_HAMMING_THRESHOLD: u32 = 4;
pub const DEFAULT_MAX_HAMMING: u32 = 10;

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
            let img = if thumb.exists() {
                open_dynamic_image(&thumb).or_else(|_| open_dynamic_image(src))
            } else {
                open_dynamic_image(src)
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
    let groups = cluster_dhashes(&hashed_entries, max_hamming);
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
