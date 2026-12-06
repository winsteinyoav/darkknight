//! Rotation-Tolerant Perceptual Fingerprint Engine (`v0.75.0`).
//!
//! Rust parity mirror of `src/engine/rotationPerceptualHash.ts`.
//! Solves handheld roll-tilt misses (`±2°..±13.5°`) between consecutive retakes via:
//! 1. Half-Angle Inscribed Hash Bank (`-6°, -3°, 0°, +3°, +6°`): 5 uniform-scale inscribed
//!    orientations compared across 13 symmetric cross-angle pairs cover `±13.5°` relative tilt
//!    with `<= 1.5°` residual error and zero black corners.
//! 2. 128-bit H+V gradient dHashes with adaptive noise deadband masks.
//! 3. Strictly rotation-invariant 2-ring radial `(Cb, Cr)` chroma signature + aspect &
//!    low-entropy vetoes to prevent false positives.
//! 4. Bounded-diameter complete-linkage clustering to stop panning-chain drift.

use std::collections::HashMap;

use chrono::{DateTime, NaiveDateTime};
use image::imageops::FilterType;
use image::DynamicImage;

use crate::imaging::perceptual_hash::{similarity_pct_from_hamming, DUPLICATE_HAMMING_THRESHOLD};
use crate::models::{DuplicateGroup, DuplicateGroupKind, Flag, PhotoRecord};

pub const BANK_ANGLES_DEG: [f64; 5] = [-6.0, -3.0, 0.0, 3.0, 6.0];
const MAX_ANGLE_RAD: f64 = 6.0 * std::f64::consts::PI / 180.0;

/// Symmetric cross-angle pairs `(idx_a, idx_b, rel_deg_abs, angle_penalty)`.
const CROSS_ANGLE_PAIRS: [(usize, usize, u8, u32); 13] = [
    (2, 2, 0, 0),  // 0°
    (2, 3, 3, 0),  // +3°
    (1, 2, 3, 0),  // +3°
    (2, 1, 3, 0),  // -3°
    (3, 2, 3, 0),  // -3°
    (1, 3, 6, 0),  // +6°
    (3, 1, 6, 0),  // -6°
    (1, 4, 9, 1),  // +9°
    (0, 3, 9, 1),  // +9°
    (3, 0, 9, 1),  // -9°
    (4, 1, 9, 1),  // -9°
    (0, 4, 12, 2), // +12°
    (4, 0, 12, 2), // -12°
];

const RADIAL_CHROMA_BURST_VETO: f32 = 0.14;
const RADIAL_CHROMA_DUPLICATE_MAX: f32 = 0.07;
const RADIAL_CHROMA_BURST_BOOST_MAX: f32 = 0.09;
const MAX_ASPECT_RATIO_DIFF: f32 = 1.25;
const CONSECUTIVE_BURST_WINDOW_MS: i64 = 20_000;
const WORKING_MAX_EDGE: usize = 48;

/// Compact 5-angle rotation-tolerant perceptual fingerprint + rotation-invariant 2-ring radial chroma.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct RotationBankFingerprint {
    /// For each angle index `0..5`: `[h_hash, v_hash, active_mask_h, active_mask_v]`.
    pub bank: [[u64; 4]; 5],
    /// `[cb_in, cr_in, cb_out, cr_out, std_cb, std_cr]` over inscribed circular disk.
    pub radial_chroma: [f32; 6],
    pub aspect_ratio: f32,
    pub luma_std: f32,
    pub active_fraction: f32,
    pub is_low_entropy: bool,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct RotationMatchResult {
    /// Effective perceptual distance in `0..=64` (includes angle prior & optional burst boost).
    pub dist: u32,
    /// Raw visual distance before temporal burst boost.
    pub visual_dist: u32,
    /// Absolute relative tilt (degrees) of the winning cross-angle pair.
    pub best_delta_deg: u8,
    /// Rotation-invariant 2-ring radial chroma distance.
    pub chroma_dist: f32,
    /// True only for near-exact `0°..3°` duplicates with tight chroma match.
    pub is_duplicate: bool,
}

fn empty_rotation_fp(width: u32, height: u32) -> RotationBankFingerprint {
    RotationBankFingerprint {
        bank: [[0u64; 4]; 5],
        radial_chroma: [0.0; 6],
        aspect_ratio: if width > 0 && height > 0 {
            width as f32 / height as f32
        } else {
            1.0
        },
        luma_std: 0.0,
        active_fraction: 0.0,
        is_low_entropy: true,
    }
}

#[inline]
fn sample_luma_bilinear(luma: &[f32], w: usize, h: usize, px: f64, py: f64) -> f64 {
    let max_x = (w - 1) as f64;
    let max_y = (h - 1) as f64;
    let cx = px.clamp(0.0, max_x);
    let cy = py.clamp(0.0, max_y);
    let x0 = cx as usize;
    let y0 = cy as usize;
    let x1 = (x0 + 1).min(w - 1);
    let y1 = (y0 + 1).min(h - 1);
    let fx = cx - x0 as f64;
    let fy = cy - y0 as f64;
    let row0 = y0 * w;
    let row1 = y1 * w;
    let v00 = luma[row0 + x0] as f64;
    let v10 = luma[row0 + x1] as f64;
    let v01 = luma[row1 + x0] as f64;
    let v11 = luma[row1 + x1] as f64;
    let top = v00 + (v10 - v00) * fx;
    let bot = v01 + (v11 - v01) * fx;
    top + (bot - top) * fy
}

/// Area-averages an interleaved RGB/RGBA buffer down to max edge `WORKING_MAX_EDGE` (48px)
/// when input is larger, providing clean anti-aliasing before bilinear rotated cell sampling.
fn box_downsample_rgb(
    buf: &[u8],
    w: usize,
    h: usize,
    ch: usize,
) -> (Vec<u8>, usize, usize) {
    let max_dim = w.max(h);
    let (tw, th) = if w >= h {
        (WORKING_MAX_EDGE, ((h * WORKING_MAX_EDGE + max_dim / 2) / max_dim).max(4))
    } else {
        (((w * WORKING_MAX_EDGE + max_dim / 2) / max_dim).max(4), WORKING_MAX_EDGE)
    };
    let mut out = vec![0u8; tw * th * 3];
    for gy in 0..th {
        let y0 = (gy * h) / th;
        let y1 = (((gy + 1) * h) / th).max(y0 + 1).min(h);
        for gx in 0..tw {
            let x0 = (gx * w) / tw;
            let x1 = (((gx + 1) * w) / tw).max(x0 + 1).min(w);
            let (mut sr, mut sg, mut sb, mut cnt) = (0u64, 0u64, 0u64, 0u64);
            for y in y0..y1 {
                let row = y * w;
                for x in x0..x1 {
                    let o = (row + x) * ch;
                    sr += buf[o] as u64;
                    sg += buf[o + 1] as u64;
                    sb += buf[o + 2] as u64;
                    cnt += 1;
                }
            }
            let d = (gy * tw + gx) * 3;
            let c = cnt.max(1);
            out[d] = ((sr + c / 2) / c) as u8;
            out[d + 1] = ((sg + c / 2) / c) as u8;
            out[d + 2] = ((sb + c / 2) / c) as u8;
        }
    }
    (out, tw, th)
}

fn compute_rotation_fingerprint_small(
    buf: &[u8],
    w: usize,
    h: usize,
    ch: usize,
    orig_ar: f32,
) -> RotationBankFingerprint {
    let mut bank = [[0u64; 4]; 5];
    let mut radial_chroma = [0.0_f32; 6];

    if w < 4 || h < 4 || ch < 3 || buf.len() < w * h * ch {
        return RotationBankFingerprint {
            bank,
            radial_chroma,
            aspect_ratio: orig_ar,
            luma_std: 0.0,
            active_fraction: 0.0,
            is_low_entropy: true,
        };
    }

    let mut luma = vec![0.0_f32; w * h];
    let cx = (w - 1) as f64 * 0.5;
    let cy = (h - 1) as f64 * 0.5;
    let inv_cx = if cx > 0.0 { 1.0 / cx } else { 1.0 };
    let inv_cy = if cy > 0.0 { 1.0 / cy } else { 1.0 };
    let inv_255 = 1.0_f64 / 255.0;

    let (mut cb_in_sum, mut cr_in_sum, mut in_cnt) = (0.0_f64, 0.0_f64, 0u64);
    let (mut cb_out_sum, mut cr_out_sum, mut out_cnt) = (0.0_f64, 0.0_f64, 0u64);
    let (mut cb_all_sum, mut cr_all_sum, mut cb_all_sq, mut cr_all_sq, mut all_cnt) =
        (0.0_f64, 0.0_f64, 0.0_f64, 0.0_f64, 0u64);

    for y in 0..h {
        let ny = (y as f64 - cy) * inv_cy;
        let ny2 = ny * ny;
        let row_off = y * w;
        for x in 0..w {
            let idx = (row_off + x) * ch;
            let r = buf[idx] as f64;
            let g = buf[idx + 1] as f64;
            let b = buf[idx + 2] as f64;
            luma[row_off + x] = (0.2126 * r + 0.7152 * g + 0.0722 * b) as f32;

            let nx = (x as f64 - cx) * inv_cx;
            let r2 = nx * nx + ny2;
            if r2 <= 1.0 {
                let rn = r * inv_255;
                let gn = g * inv_255;
                let bn = b * inv_255;
                let cb = -0.168_736 * rn - 0.331_264 * gn + 0.5 * bn;
                let cr = 0.5 * rn - 0.418_688 * gn - 0.081_312 * bn;
                cb_all_sum += cb;
                cr_all_sum += cr;
                cb_all_sq += cb * cb;
                cr_all_sq += cr * cr;
                all_cnt += 1;
                if r2 <= 0.3025 {
                    cb_in_sum += cb;
                    cr_in_sum += cr;
                    in_cnt += 1;
                } else {
                    cb_out_sum += cb;
                    cr_out_sum += cr;
                    out_cnt += 1;
                }
            }
        }
    }

    if in_cnt > 0 {
        radial_chroma[0] = (cb_in_sum / in_cnt as f64) as f32;
        radial_chroma[1] = (cr_in_sum / in_cnt as f64) as f32;
    }
    if out_cnt > 0 {
        radial_chroma[2] = (cb_out_sum / out_cnt as f64) as f32;
        radial_chroma[3] = (cr_out_sum / out_cnt as f64) as f32;
    }
    if all_cnt > 0 {
        let m_cb = cb_all_sum / all_cnt as f64;
        let m_cr = cr_all_sum / all_cnt as f64;
        radial_chroma[4] = (cb_all_sq / all_cnt as f64 - m_cb * m_cb).max(0.0).sqrt() as f32;
        radial_chroma[5] = (cr_all_sq / all_cnt as f64 - m_cr * m_cr).max(0.0).sqrt() as f32;
    }

    let ar = w as f64 / h as f64;
    let max_ar = if ar >= 1.0 { ar } else { 1.0 / ar };
    let inscribed_scale = 1.0 / (MAX_ANGLE_RAD.cos() + max_ar * MAX_ANGLE_RAD.sin());
    let rx = inscribed_scale * cx;
    let ry = inscribed_scale * cy;

    let mut grid = [0.0_f64; 81];
    let mut luma_std0 = 0.0_f32;
    let mut active_frac0 = 0.0_f32;

    for (ai, &deg) in BANK_ANGLES_DEG.iter().enumerate() {
        let rad = deg * std::f64::consts::PI / 180.0;
        let cos_a = rad.cos();
        let sin_a = rad.sin();

        let (mut min_l, mut max_l, mut sum_l, mut sum_sq) =
            (f64::INFINITY, f64::NEG_INFINITY, 0.0_f64, 0.0_f64);

        for gy in 0..9usize {
            let v0 = -1.0 + (2.0 * (gy as f64 + 0.25)) / 9.0;
            let v1 = -1.0 + (2.0 * (gy as f64 + 0.75)) / 9.0;
            let dy0 = v0 * ry;
            let dy1 = v1 * ry;
            for gx in 0..9usize {
                let u0 = -1.0 + (2.0 * (gx as f64 + 0.25)) / 9.0;
                let u1 = -1.0 + (2.0 * (gx as f64 + 0.75)) / 9.0;
                let dx0 = u0 * rx;
                let dx1 = u1 * rx;

                let val = 0.25
                    * (sample_luma_bilinear(&luma, w, h, cx + dx0 * cos_a - dy0 * sin_a, cy + dx0 * sin_a + dy0 * cos_a)
                        + sample_luma_bilinear(&luma, w, h, cx + dx1 * cos_a - dy0 * sin_a, cy + dx1 * sin_a + dy0 * cos_a)
                        + sample_luma_bilinear(&luma, w, h, cx + dx0 * cos_a - dy1 * sin_a, cy + dx0 * sin_a + dy1 * cos_a)
                        + sample_luma_bilinear(&luma, w, h, cx + dx1 * cos_a - dy1 * sin_a, cy + dx1 * sin_a + dy1 * cos_a));

                grid[gy * 9 + gx] = val;
                if val < min_l {
                    min_l = val;
                }
                if val > max_l {
                    max_l = val;
                }
                sum_l += val;
                sum_sq += val * val;
            }
        }

        let luma_range = (max_l - min_l).max(0.0);
        let deadband = 2.5_f64.max(0.015 * luma_range);

        let (mut h_hash, mut v_hash, mut mh, mut mv) = (0u64, 0u64, 0u64, 0u64);
        for y in 0..8usize {
            let r0 = y * 9;
            let r1 = r0 + 9;
            for x in 0..8usize {
                let g00 = grid[r0 + x];
                let g10 = grid[r0 + x + 1];
                let g01 = grid[r1 + x];
                let g11 = grid[r1 + x + 1];
                let diff_h = 0.5 * (g10 + g11 - (g00 + g01));
                let diff_v = 0.5 * (g01 + g11 - (g00 + g10));
                let bit = 1u64 << (y * 8 + x);
                if diff_h > 0.0 {
                    h_hash |= bit;
                }
                if diff_h.abs() >= deadband {
                    mh |= bit;
                }
                if diff_v > 0.0 {
                    v_hash |= bit;
                }
                if diff_v.abs() >= deadband {
                    mv |= bit;
                }
            }
        }

        bank[ai] = [h_hash, v_hash, mh, mv];

        if ai == 2 {
            let mean_l = sum_l / 81.0;
            luma_std0 = (sum_sq / 81.0 - mean_l * mean_l).max(0.0).sqrt() as f32;
            active_frac0 = (mh.count_ones() + mv.count_ones()) as f32 / 128.0;
        }
    }

    RotationBankFingerprint {
        bank,
        radial_chroma,
        aspect_ratio: orig_ar,
        luma_std: luma_std0,
        active_fraction: active_frac0,
        is_low_entropy: active_frac0 < 0.25 || luma_std0 < 8.0,
    }
}

/// Computes a 5-angle rotation-tolerant fingerprint from an interleaved RGB8/RGBA8 buffer.
pub fn compute_rotation_fingerprint_interleaved(
    buf: &[u8],
    width: u32,
    height: u32,
    ch: usize,
) -> RotationBankFingerprint {
    let (w, h) = (width as usize, height as usize);
    if w < 4 || h < 4 || ch < 3 || buf.len() < w * h * ch {
        return empty_rotation_fp(width, height);
    }
    let orig_ar = width as f32 / height as f32;
    if w.max(h) > 64 {
        let (small, sw, sh) = box_downsample_rgb(buf, w, h, ch);
        compute_rotation_fingerprint_small(&small, sw, sh, 3, orig_ar)
    } else {
        compute_rotation_fingerprint_small(buf, w, h, ch, orig_ar)
    }
}

/// Computes a 5-angle rotation-tolerant fingerprint from any `DynamicImage`, resizing down
/// to `48px` max edge with bilinear/triangle anti-aliasing for sub-millisecond performance.
pub fn compute_rotation_fingerprint_image(img: &DynamicImage) -> RotationBankFingerprint {
    let (ow, oh) = (img.width(), img.height());
    if ow < 4 || oh < 4 {
        return empty_rotation_fp(ow, oh);
    }
    let orig_ar = ow as f32 / oh as f32;
    if ow.max(oh) > WORKING_MAX_EDGE as u32 {
        let resized = img.resize(
            WORKING_MAX_EDGE as u32,
            WORKING_MAX_EDGE as u32,
            FilterType::Triangle,
        );
        let rgb = resized.to_rgb8();
        compute_rotation_fingerprint_small(
            rgb.as_raw(),
            rgb.width() as usize,
            rgb.height() as usize,
            3,
            orig_ar,
        )
    } else {
        match img {
            DynamicImage::ImageRgb8(b) => compute_rotation_fingerprint_small(
                b.as_raw(),
                b.width() as usize,
                b.height() as usize,
                3,
                orig_ar,
            ),
            DynamicImage::ImageRgba8(b) => compute_rotation_fingerprint_small(
                b.as_raw(),
                b.width() as usize,
                b.height() as usize,
                4,
                orig_ar,
            ),
            other => {
                let rgb = other.to_rgb8();
                compute_rotation_fingerprint_small(
                    rgb.as_raw(),
                    rgb.width() as usize,
                    rgb.height() as usize,
                    3,
                    orig_ar,
                )
            }
        }
    }
}

#[inline]
pub fn radial_chroma_distance(a: &RotationBankFingerprint, b: &RotationBankFingerprint) -> f32 {
    let ca = a.radial_chroma;
    let cb = b.radial_chroma;
    let d_in = (ca[0] - cb[0]).hypot(ca[1] - cb[1]);
    let d_out = (ca[2] - cb[2]).hypot(ca[3] - cb[3]);
    let d_std = (ca[4] - cb[4]).hypot(ca[5] - cb[5]);
    0.45 * d_in + 0.45 * d_out + 0.10 * d_std
}

#[inline]
fn single_angle_masked_distance(a: &[u64; 4], b: &[u64; 4]) -> u32 {
    let mutual_h = a[2] & b[2];
    let mutual_v = a[3] & b[3];
    let active_h = mutual_h.count_ones();
    let active_v = mutual_v.count_ones();
    let mutual_cnt = active_h + active_v;
    let union_h = (a[2] | b[2]).count_ones();
    let union_v = (a[3] | b[3]).count_ones();
    let union_cnt = union_h + union_v;

    if mutual_cnt < 12 || union_cnt == 0 {
        return 64;
    }

    let diff_h = ((a[0] ^ b[0]) & mutual_h).count_ones();
    let diff_v = ((a[1] ^ b[1]) & mutual_v).count_ones();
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

/// Structural-only rotation-tolerant Hamming distance (`0..=64`) across the 13 symmetric
/// cross-angle pairs (no chroma veto), used by SDK exposure-bracket and similarity pipelines
/// that apply their own color / EV policies separately.
pub fn rotation_bank_structural_distance(
    a: &RotationBankFingerprint,
    b: &RotationBankFingerprint,
) -> u32 {
    if a.is_low_entropy || b.is_low_entropy {
        return single_angle_masked_distance(&a.bank[2], &b.bank[2]);
    }
    let mut best = 64u32;
    for &(ia, ib, _deg, pen) in &CROSS_ANGLE_PAIRS {
        let raw = single_angle_masked_distance(&a.bank[ia], &b.bank[ib]);
        let scored = (raw + pen).min(64);
        if scored < best {
            best = scored;
            if best == 0 {
                break;
            }
        }
    }
    best
}

/// Full rotation-tolerant similarity match with aspect-ratio, rotation-invariant radial chroma,
/// and low-entropy guards, plus optional `-2` burst temporal boost when valid EXIF timestamps
/// are `<= 20s` apart.
pub fn rotation_fingerprint_distance(
    a: &RotationBankFingerprint,
    b: &RotationBankFingerprint,
    captured_ms_a: Option<i64>,
    captured_ms_b: Option<i64>,
    allow_temporal_boost: bool,
) -> RotationMatchResult {
    let ar_a = if a.aspect_ratio > 0.0 { a.aspect_ratio } else { 1.0 };
    let ar_b = if b.aspect_ratio > 0.0 { b.aspect_ratio } else { 1.0 };
    let ar_ratio = ar_a.max(ar_b) / ar_a.min(ar_b);
    let chroma_dist = radial_chroma_distance(a, b);

    if ar_ratio > MAX_ASPECT_RATIO_DIFF || chroma_dist > RADIAL_CHROMA_BURST_VETO {
        return RotationMatchResult {
            dist: 64,
            visual_dist: 64,
            best_delta_deg: 0,
            chroma_dist,
            is_duplicate: false,
        };
    }

    if a.is_low_entropy || b.is_low_entropy {
        let d0 = single_angle_masked_distance(&a.bank[2], &b.bank[2]);
        if d0 > 2 || chroma_dist > RADIAL_CHROMA_DUPLICATE_MAX {
            return RotationMatchResult {
                dist: 64,
                visual_dist: 64,
                best_delta_deg: 0,
                chroma_dist,
                is_duplicate: false,
            };
        }
        return RotationMatchResult {
            dist: d0,
            visual_dist: d0,
            best_delta_deg: 0,
            chroma_dist,
            is_duplicate: true,
        };
    }

    let mut best_dist = 64u32;
    let mut best_delta_deg = 0u8;
    let mut zero_angle_dist = 64u32;

    for (p, &(ia, ib, delta_deg, pen)) in CROSS_ANGLE_PAIRS.iter().enumerate() {
        let raw = single_angle_masked_distance(&a.bank[ia], &b.bank[ib]);
        if p == 0 {
            zero_angle_dist = raw;
        }
        let scored = (raw + pen).min(64);
        if scored < best_dist {
            best_dist = scored;
            best_delta_deg = delta_deg;
            if best_dist == 0 {
                break;
            }
        }
    }

    let is_duplicate =
        zero_angle_dist <= 4 && best_delta_deg <= 3 && chroma_dist <= RADIAL_CHROMA_DUPLICATE_MAX;

    let mut eff_dist = best_dist;
    if allow_temporal_boost && chroma_dist <= RADIAL_CHROMA_BURST_BOOST_MAX && best_dist > 5 && best_dist < 64 {
        if let (Some(ta), Some(tb)) = (captured_ms_a, captured_ms_b) {
            if ta > 0 && tb > 0 && (ta - tb).abs() <= CONSECUTIVE_BURST_WINDOW_MS {
                eff_dist = best_dist.saturating_sub(2).max(5);
            }
        }
    }

    RotationMatchResult {
        dist: eff_dist,
        visual_dist: best_dist,
        best_delta_deg,
        chroma_dist,
        is_duplicate,
    }
}

/// Parses an ISO-8601 / EXIF `captured_at` string into Unix epoch milliseconds.
pub fn parse_capture_timestamp_ms(captured_at: Option<&str>) -> Option<i64> {
    let raw = captured_at?.trim();
    if raw.is_empty() {
        return None;
    }
    if let Ok(dt) = DateTime::parse_from_rfc3339(raw) {
        return Some(dt.timestamp_millis());
    }
    for fmt in [
        "%Y-%m-%dT%H:%M:%S%.f",
        "%Y-%m-%dT%H:%M:%S",
        "%Y-%m-%d %H:%M:%S",
        "%Y:%m:%d %H:%M:%S",
    ] {
        if let Ok(ndt) = NaiveDateTime::parse_from_str(raw, fmt) {
            return Some(ndt.and_utc().timestamp_millis());
        }
    }
    None
}

// ---- Compact SQLite `photo_analysis_cache.dhash` v2 Codec (zero schema migration!) ----

const V2_PAYLOAD_BYTES: usize = 20 * 8 + 9 * 4 + 1; // 197 bytes

/// Encodes `(legacy_0deg_dhash, RotationBankFingerprint)` into `"{:016x};v2;{hex}"`
/// so existing `u64` prefix readers (`cloud/relink.rs`) remain 100% compatible with zero DB migration.
pub fn encode_cached_dhash_v2(legacy_dhash: u64, fp: &RotationBankFingerprint) -> String {
    let mut bytes = Vec::with_capacity(V2_PAYLOAD_BYTES);
    for angle in &fp.bank {
        for &w in angle {
            bytes.extend_from_slice(&w.to_be_bytes());
        }
    }
    for &c in &fp.radial_chroma {
        bytes.extend_from_slice(&c.to_be_bytes());
    }
    bytes.extend_from_slice(&fp.aspect_ratio.to_be_bytes());
    bytes.extend_from_slice(&fp.luma_std.to_be_bytes());
    bytes.extend_from_slice(&fp.active_fraction.to_be_bytes());
    bytes.push(u8::from(fp.is_low_entropy));

    let mut out = String::with_capacity(20 + bytes.len() * 2);
    use std::fmt::Write as _;
    let _ = write!(out, "{:016x};v2;", legacy_dhash);
    for b in bytes {
        let _ = write!(out, "{:02x}", b);
    }
    out
}

/// Decodes either a legacy 16-hex `dhash` row or a `v2` rotation-bank row.
pub fn decode_cached_dhash_v2(raw: &str) -> (Option<u64>, Option<RotationBankFingerprint>) {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return (None, None);
    }
    let mut parts = trimmed.split(';');
    let legacy = parts
        .next()
        .and_then(|s| u64::from_str_radix(s.trim(), 16).ok());
    let Some(ver) = parts.next() else {
        return (legacy, None);
    };
    if ver != "v2" {
        return (legacy, None);
    }
    let Some(hex) = parts.next() else {
        return (legacy, None);
    };
    if hex.len() != V2_PAYLOAD_BYTES * 2 {
        return (legacy, None);
    }
    let mut bytes = [0u8; V2_PAYLOAD_BYTES];
    for i in 0..V2_PAYLOAD_BYTES {
        let Ok(b) = u8::from_str_radix(&hex[i * 2..i * 2 + 2], 16) else {
            return (legacy, None);
        };
        bytes[i] = b;
    }

    let mut off = 0usize;
    let mut bank = [[0u64; 4]; 5];
    for angle in &mut bank {
        for word in angle.iter_mut() {
            *word = u64::from_be_bytes(bytes[off..off + 8].try_into().unwrap());
            off += 8;
        }
    }
    let mut radial_chroma = [0.0_f32; 6];
    for c in &mut radial_chroma {
        let v = f32::from_be_bytes(bytes[off..off + 4].try_into().unwrap());
        if !v.is_finite() {
            return (legacy, None);
        }
        *c = v;
        off += 4;
    }
    let aspect_ratio = f32::from_be_bytes(bytes[off..off + 4].try_into().unwrap());
    off += 4;
    let luma_std = f32::from_be_bytes(bytes[off..off + 4].try_into().unwrap());
    off += 4;
    let active_fraction = f32::from_be_bytes(bytes[off..off + 4].try_into().unwrap());
    off += 4;
    let is_low_entropy = bytes[off] != 0;

    if !aspect_ratio.is_finite() || !luma_std.is_finite() || !active_fraction.is_finite() {
        return (legacy, None);
    }

    (
        legacy,
        Some(RotationBankFingerprint {
            bank,
            radial_chroma,
            aspect_ratio,
            luma_std,
            active_fraction,
            is_low_entropy,
        }),
    )
}

fn select_best_photo_id(
    entries: &[(&PhotoRecord, RotationBankFingerprint, Option<i64>)],
    indices: &[usize],
) -> String {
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

/// Clusters photos using rotation-tolerant fingerprints + bounded-diameter complete-linkage
/// (`max_diameter = (max_hamming + 2).min(64)`) to prevent transitive panning-chain drift.
pub fn cluster_rotation_fingerprints(
    entries: &[(&PhotoRecord, RotationBankFingerprint, Option<i64>)],
    max_hamming: u32,
) -> Vec<DuplicateGroup> {
    let n = entries.len();
    if n < 2 {
        return Vec::new();
    }
    let threshold = max_hamming.min(64);
    let max_diameter = (threshold + 2).min(64);

    let mut pair_cache: HashMap<u64, RotationMatchResult> = HashMap::new();
    let mut edges: Vec<(u32, usize, usize)> = Vec::new();

    for i in 0..n {
        for j in (i + 1)..n {
            let res = rotation_fingerprint_distance(
                &entries[i].1,
                &entries[j].1,
                entries[i].2,
                entries[j].2,
                true,
            );
            if res.dist <= max_diameter {
                let key = ((i as u64) << 32) | (j as u64);
                pair_cache.insert(key, res);
                if res.dist <= threshold {
                    edges.push((res.dist, i, j));
                }
            }
        }
    }

    if edges.is_empty() {
        return Vec::new();
    }

    edges.sort_unstable();

    let mut cluster_of: Vec<usize> = (0..n).collect();
    let mut clusters: Vec<Vec<usize>> = (0..n).map(|i| vec![i]).collect();

    for &(_d, i, j) in &edges {
        let ci = cluster_of[i];
        let cj = cluster_of[j];
        if ci == cj {
            continue;
        }
        let mut can_merge = true;
        'outer: for &a in &clusters[ci] {
            for &b in &clusters[cj] {
                let (lo, hi) = if a < b { (a, b) } else { (b, a) };
                let key = ((lo as u64) << 32) | (hi as u64);
                match pair_cache.get(&key) {
                    Some(m) if m.dist <= max_diameter => {}
                    _ => {
                        can_merge = false;
                        break 'outer;
                    }
                }
            }
        }
        if can_merge {
            let (dst, src) = (ci.min(cj), ci.max(cj));
            let moved = std::mem::take(&mut clusters[src]);
            for &m in &moved {
                cluster_of[m] = dst;
            }
            clusters[dst].extend(moved);
        }
    }

    let mut groups: Vec<DuplicateGroup> = Vec::new();
    for mut indices in clusters.into_iter().filter(|v| v.len() >= 2) {
        indices.sort_unstable();
        let mut group_max = 0u32;
        let mut all_dups = true;
        for a in 0..indices.len() {
            for b in (a + 1)..indices.len() {
                let (lo, hi) = (indices[a], indices[b]);
                let key = ((lo as u64) << 32) | (hi as u64);
                let m = pair_cache.get(&key).copied().unwrap_or_else(|| {
                    rotation_fingerprint_distance(
                        &entries[lo].1,
                        &entries[hi].1,
                        entries[lo].2,
                        entries[hi].2,
                        true,
                    )
                });
                if m.dist > group_max {
                    group_max = m.dist;
                }
                if !m.is_duplicate {
                    all_dups = false;
                }
            }
        }

        let kind = if all_dups && group_max <= DUPLICATE_HAMMING_THRESHOLD {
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{ColorLabel, EditSettings, ExifData};

    fn make_photo_record(id: &str, captured_at: Option<&str>) -> PhotoRecord {
        PhotoRecord {
            id: id.to_string(),
            file_path: format!("/tmp/{}.jpg", id),
            file_name: format!("{}.jpg", id),
            folder_path: "/tmp".to_string(),
            width: 1200,
            height: 800,
            format: "jpeg".to_string(),
            file_size: 100_000,
            imported_at: "2026-01-01T00:00:00Z".to_string(),
            captured_at: captured_at.map(|s| s.to_string()),
            rating: 0,
            flag: Flag::None,
            color_label: ColorLabel::None,
            edits: EditSettings::default(),
            exif: ExifData::default(),
            is_virtual_copy: false,
            parent_photo_id: None,
            copy_name: None,
            keywords: Vec::new(),
            iptc: None,
            stack_id: None,
            stack_order: 0,
        }
    }

    /// Generates a rich synthetic landscape/architecture scene rotated by `deg` degrees
    /// (with realistic handheld tilt & optional pan, zero black corners via extended canvas).
    fn render_scene(
        w: u32,
        h: u32,
        seed: u32,
        deg: f64,
        pan_x: f64,
        pan_y: f64,
        tint: (f64, f64, f64),
    ) -> Vec<u8> {
        let mut rgb = vec![0u8; (w * h * 3) as usize];
        let cx = (w as f64 - 1.0) * 0.5;
        let cy = (h as f64 - 1.0) * 0.5;
        let rad = deg * std::f64::consts::PI / 180.0;
        let cos_a = rad.cos();
        let sin_a = rad.sin();
        let s = seed as f64;

        for y in 0..h {
            for x in 0..w {
                let dx = (x as f64 - cx) + pan_x;
                let dy = (y as f64 - cy) + pan_y;
                let sx = (dx * cos_a - dy * sin_a) / (w as f64 * 0.5);
                let sy = (dx * sin_a + dy * cos_a) / (h as f64 * 0.5);

                // Layered natural-like features: tilted horizon + architectural blocks + blobs
                let horizon = 0.12 * (sx * 2.1 + s * 1.3).sin() + 0.05 * s.cos();
                let is_sky = sy < horizon;
                let base = if is_sky {
                    185.0 - (sy + 1.0) * 35.0
                } else {
                    70.0 + (sy - horizon) * 65.0
                };
                let ridge = 42.0 * ((sx * 3.4 + s * 2.7).sin() * (sy * 2.9 + s * 1.9).cos());
                let tower = if (sx - (0.35 * (s * 1.7).sin())).abs() < 0.22 && sy > -0.55 && sy < 0.45 {
                    55.0
                } else {
                    0.0
                };
                let sun_d2 = (sx + 0.45 * (s * 2.3).cos()).powi(2) + (sy + 0.45).powi(2);
                let sun = if sun_d2 < 0.09 { 65.0 } else { 0.0 };

                let l = (base + ridge + tower + sun).clamp(10.0, 245.0);
                let r = (l * tint.0 + if is_sky { 12.0 } else { 20.0 }).clamp(0.0, 255.0) as u8;
                let g = (l * tint.1 + if is_sky { 18.0 } else { 10.0 }).clamp(0.0, 255.0) as u8;
                let b = (l * tint.2 + if is_sky { 38.0 } else { -12.0 }).clamp(0.0, 255.0) as u8;

                let o = ((y * w + x) * 3) as usize;
                rgb[o] = r;
                rgb[o + 1] = g;
                rgb[o + 2] = b;
            }
        }
        rgb
    }

    #[test]
    fn rotated_similar_photos_cluster_reliably_up_to_12_degrees() {
        let base = render_scene(120, 80, 1, 0.0, 0.0, 0.0, (1.0, 0.96, 0.92));
        let fp0 = compute_rotation_fingerprint_interleaved(&base, 120, 80, 3);

        for deg in [-11.5, -8.0, -5.0, -3.5, 4.0, 6.5, 9.5, 11.5] {
            let rot = render_scene(120, 80, 1, deg, 0.0, 0.0, (1.0, 0.96, 0.92));
            let fp_rot = compute_rotation_fingerprint_interleaved(&rot, 120, 80, 3);
            let m = rotation_fingerprint_distance(&fp0, &fp_rot, None, None, false);
            assert!(
                m.dist <= 10,
                "Expected rotated photo at {:+.1}° to match within Balanced(10), got dist={} (delta={}°)",
                deg,
                m.dist,
                m.best_delta_deg
            );
        }

        // Combined tilt + slight handheld pan (7° + 2px shift)
        let tilted_panned = render_scene(120, 80, 1, 7.0, 2.0, -1.5, (1.0, 0.96, 0.92));
        let fp_tp = compute_rotation_fingerprint_interleaved(&tilted_panned, 120, 80, 3);
        let m_tp = rotation_fingerprint_distance(&fp0, &fp_tp, None, None, false);
        assert!(
            m_tp.dist <= 10,
            "Expected 7° tilted + slight pan retake to match within Balanced(10), got dist={}",
            m_tp.dist
        );
    }

    #[test]
    fn unrelated_scenes_different_chroma_and_low_entropy_produce_zero_false_positives() {
        let scene_a = render_scene(120, 80, 1, 0.0, 0.0, 0.0, (1.0, 0.95, 0.90));
        let scene_b = render_scene(120, 80, 7, 5.0, 0.0, 0.0, (0.92, 0.98, 1.0));
        let scene_c = render_scene(120, 80, 19, -7.0, 0.0, 0.0, (1.0, 0.90, 0.85));

        let fp_a = compute_rotation_fingerprint_interleaved(&scene_a, 120, 80, 3);
        let fp_b = compute_rotation_fingerprint_interleaved(&scene_b, 120, 80, 3);
        let fp_c = compute_rotation_fingerprint_interleaved(&scene_c, 120, 80, 3);

        assert!(
            rotation_fingerprint_distance(&fp_a, &fp_b, None, None, false).dist > 14,
            "Unrelated scenes A & B must not cluster even at Loose(14)"
        );
        assert!(
            rotation_fingerprint_distance(&fp_a, &fp_c, None, None, false).dist > 14,
            "Unrelated scenes A & C must not cluster even at Loose(14)"
        );

        // Same structure, completely opposite color temperature (golden sunset vs deep blue twilight)
        let warm = render_scene(120, 80, 1, 0.0, 0.0, 0.0, (1.35, 0.88, 0.40));
        let cool = render_scene(120, 80, 1, 3.0, 0.0, 0.0, (0.45, 0.82, 1.35));
        let fp_warm = compute_rotation_fingerprint_interleaved(&warm, 120, 80, 3);
        let fp_cool = compute_rotation_fingerprint_interleaved(&cool, 120, 80, 3);
        assert_eq!(
            rotation_fingerprint_distance(&fp_warm, &fp_cool, None, None, false).dist,
            64,
            "Radial chroma veto must reject warm-vs-cool scenes"
        );

        // Low-entropy dark/flat frames with slight intensity shift must not falsely cluster
        let flat1 = vec![20u8; 64 * 48 * 3];
        let flat2 = vec![35u8; 64 * 48 * 3];
        let fp_f1 = compute_rotation_fingerprint_interleaved(&flat1, 64, 48, 3);
        let fp_f2 = compute_rotation_fingerprint_interleaved(&flat2, 64, 48, 3);
        assert!(fp_f1.is_low_entropy && fp_f2.is_low_entropy);
        assert_eq!(
            rotation_fingerprint_distance(&fp_f1, &fp_f2, None, None, false).dist,
            64
        );
    }

    #[test]
    fn clusters_rotated_burst_and_roundtrips_sqlite_v2_codec() {
        let p0 = make_photo_record("p0", Some("2026-06-01T10:00:00Z"));
        let p1 = make_photo_record("p1", Some("2026-06-01T10:00:04Z"));
        let p2 = make_photo_record("p2", Some("2026-06-01T10:00:08Z"));

        let img0 = render_scene(120, 80, 3, 0.0, 0.0, 0.0, (1.0, 0.98, 0.94));
        let img1 = render_scene(120, 80, 3, 7.5, 0.0, 0.0, (1.0, 0.98, 0.94));
        let img2 = render_scene(120, 80, 14, 0.0, 0.0, 0.0, (0.90, 1.0, 0.95));

        let fp0 = compute_rotation_fingerprint_interleaved(&img0, 120, 80, 3);
        let fp1 = compute_rotation_fingerprint_interleaved(&img1, 120, 80, 3);
        let fp2 = compute_rotation_fingerprint_interleaved(&img2, 120, 80, 3);

        // Codec round-trip
        let legacy_hash = 0x0123_4567_89ab_cdef_u64;
        let encoded = encode_cached_dhash_v2(legacy_hash, &fp1);
        let (dec_legacy, dec_fp) = decode_cached_dhash_v2(&encoded);
        assert_eq!(dec_legacy, Some(legacy_hash));
        assert_eq!(dec_fp, Some(fp1));

        // Legacy 16-hex row stays readable
        let (old_legacy, old_fp) = decode_cached_dhash_v2("0123456789abcdef");
        assert_eq!(old_legacy, Some(legacy_hash));
        assert_eq!(old_fp, None);

        let entries = vec![
            (&p0, fp0, parse_capture_timestamp_ms(p0.captured_at.as_deref())),
            (&p1, fp1, parse_capture_timestamp_ms(p1.captured_at.as_deref())),
            (&p2, fp2, parse_capture_timestamp_ms(p2.captured_at.as_deref())),
        ];
        let groups = cluster_rotation_fingerprints(&entries, 10);
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0].kind, DuplicateGroupKind::Burst);
        assert_eq!(groups[0].photo_ids, vec!["p0".to_string(), "p1".to_string()]);
    }
}
