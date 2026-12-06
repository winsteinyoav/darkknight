//! Multi-Channel Perceptual Similarity Engine (`v3`, `v0.76.0`).
//!
//! Rust parity mirror of `src/engine/rotationPerceptualHash.ts`.
//! Solves real-world handheld burst & retake clustering (roll tilt ±12°, framing shift ±15%,
//! micro-zoom ±10%, and minor subject pose/expression changes) while preventing false positives:
//! 1. Compact 340-byte continuous descriptor (`16×16` Rec.709 luma + `6×6` spatial `(Cb, Cr)`
//!    chroma + 2-ring radial chroma + entropy/aspect metadata), stored zero-migration as
//!    `"{legacy_16hex};v3;{base64url}"` in `photo_analysis_cache.dhash`.
//! 2. Symmetric half-transform factored `(dx, dy, θ, s)` alignment over an inner `10×10` probe
//!    using 5 aspect-corrected pre-rotated `16×16` planes (`-6°, -3°, 0°, +3°, +6°`).
//! 3. Robust Truncated-L1 luma (`τ = 1.4`) + soft-clamped directional gradient dissimilarity +
//!    aligned `4×4` spatial chroma + smooth geometric deformation prior.
//! 4. 3-Zone Temporal Policy (time-independent exact duplicates; time-bounded bursts when valid
//!    EXIF timestamps exist) + Medoid-Anchored Bounded-Linkage clustering (prevents burst
//!    shattering AND prevents transitive panning chains).

use std::collections::HashMap;

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use chrono::{DateTime, NaiveDateTime};
use image::imageops::FilterType;
use image::DynamicImage;

use crate::imaging::perceptual_hash::{
    finalize_duplicate_groups, select_best_photo_id, similarity_pct_from_hamming,
    DUPLICATE_HAMMING_THRESHOLD,
};
use crate::models::{DuplicateGroup, DuplicateGroupKind, PhotoRecord};

pub const BANK_ANGLES_DEG: [f64; 5] = [-6.0, -3.0, 0.0, 3.0, 6.0];
pub const CACHE_DHASH_V3_MARKER: &str = ";v3;";

/// Canonical symmetric cross-angle pairs `(idx_a, idx_b, rel_deg_abs)` covering `-12°..+12°` in `3°` steps.
const CANONICAL_ANGLE_PAIRS: [(usize, usize, u8); 9] = [
    (2, 2, 0),  //  0°
    (2, 3, 3),  // +3°
    (3, 2, 3),  // -3°
    (1, 3, 6),  // +6°
    (3, 1, 6),  // -6°
    (1, 4, 9),  // +9°
    (4, 1, 9),  // -9°
    (0, 4, 12), // +12°
    (4, 0, 12), // -12°
];

const RADIAL_CHROMA_BURST_VETO: f32 = 0.14;
const RADIAL_CHROMA_MISSING_TS_VETO: f32 = 0.12;
const RADIAL_CHROMA_DUPLICATE_MAX: f32 = 0.06;
const RADIAL_CHROMA_BURST_BOOST_MAX: f32 = 0.08;
const SPATIAL_CHROMA_BURST_VETO: f32 = 0.13;
const SPATIAL_CHROMA_BAND_VETO: f32 = 0.18;
const SPATIAL_CHROMA_DUPLICATE_MAX: f32 = 0.07;
const SPATIAL_CHROMA_BURST_BOOST_MAX: f32 = 0.09;
const TOP_BOT_CHROMA_PREFILTER_VETO: f32 = 0.22;
const MAX_ASPECT_RATIO_DIFF: f32 = 1.25;
const CONSECUTIVE_BURST_WINDOW_MS: i64 = 20_000;
const WORKING_MAX_EDGE: usize = 64;

const V3_PAYLOAD_BYTES: usize = 340;

#[inline]
fn round_away_i8(v: f64) -> i8 {
    let scaled = (v * 254.0).clamp(-127.0, 127.0);
    scaled.round() as i8
}

/// Compact 340-byte continuous multi-channel perceptual fingerprint (`v3`).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct RotationBankFingerprint {
    /// `16×16` box-averaged Rec.709 sRGB luminance (`0..=255`).
    pub y16: [u8; 256],
    /// `6×6` box-averaged `(Cb, Cr)` chroma interleaved (`i8`, scaled by `254`).
    pub chroma6: [i8; 72],
    /// `[cb_in, cr_in, cb_out, cr_out, std_cb, std_cr]` over inscribed circular disk.
    pub radial_chroma: [f32; 6],
    pub aspect_ratio: f32,
    pub luma_std: f32,
    pub active_fraction: f32,
    pub is_low_entropy: bool,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct RotationMatchResult {
    /// Effective perceptual distance in `0..=64` (includes geometric prior & optional burst boost).
    pub dist: u32,
    /// Raw visual distance before temporal burst boost.
    pub visual_dist: u32,
    /// Absolute relative tilt (degrees) of the winning cross-angle pair.
    pub best_delta_deg: u8,
    /// Rotation-invariant 2-ring radial chroma distance.
    pub chroma_dist: f32,
    /// True only for near-exact zero-transform duplicates with tight chroma match.
    pub is_duplicate: bool,
}

/// Precomputed in-memory multi-angle planes & coarse layout summary (computed once per photo in O(N)).
#[derive(Debug, Clone)]
struct PreparedBank {
    y16_bank: [[f32; 256]; 5],
    y4_norm: [f32; 16],
    chroma6_f: [f32; 72],
    top_bot_chroma: [f32; 4],
    fp: RotationBankFingerprint,
}

#[derive(Debug, Clone, Copy)]
struct AlignmentLimits {
    max_shift_cells: f32,
    max_tilt_deg: u8,
    allow_zoom: bool,
    zoom_delta: f32,
    max_burst_gap_ms: i64,
    max_burst_span_ms: i64,
    color_sensitive: bool,
}

impl AlignmentLimits {
    fn for_threshold(threshold: u32) -> Self {
        if threshold <= DUPLICATE_HAMMING_THRESHOLD {
            Self {
                max_shift_cells: 0.5,
                max_tilt_deg: 3,
                allow_zoom: false,
                zoom_delta: 0.0,
                max_burst_gap_ms: 0,
                max_burst_span_ms: 0,
                color_sensitive: true,
            }
        } else if threshold <= 6 {
            Self {
                max_shift_cells: 1.25,
                max_tilt_deg: 6,
                allow_zoom: true,
                zoom_delta: 0.05,
                max_burst_gap_ms: 60_000,
                max_burst_span_ms: 120_000,
                color_sensitive: true,
            }
        } else if threshold <= 10 {
            Self {
                max_shift_cells: 2.4,
                max_tilt_deg: 12,
                allow_zoom: true,
                zoom_delta: 0.07,
                max_burst_gap_ms: 300_000,
                max_burst_span_ms: 300_000,
                color_sensitive: true,
            }
        } else {
            Self {
                max_shift_cells: 3.0,
                max_tilt_deg: 12,
                allow_zoom: true,
                zoom_delta: 0.09,
                max_burst_gap_ms: 900_000,
                max_burst_span_ms: 900_000,
                color_sensitive: true,
            }
        }
    }

    fn structural_default() -> Self {
        Self {
            max_shift_cells: 2.4,
            max_tilt_deg: 12,
            allow_zoom: true,
            zoom_delta: 0.07,
            max_burst_gap_ms: i64::MAX,
            max_burst_span_ms: i64::MAX,
            color_sensitive: false,
        }
    }
}

fn empty_rotation_fp_with_ar(aspect_ratio: f32) -> RotationBankFingerprint {
    RotationBankFingerprint {
        y16: [0u8; 256],
        chroma6: [0i8; 72],
        radial_chroma: [0.0; 6],
        aspect_ratio,
        luma_std: 0.0,
        active_fraction: 0.0,
        is_low_entropy: true,
    }
}

fn empty_rotation_fp(width: u32, height: u32) -> RotationBankFingerprint {
    let ar = if width > 0 && height > 0 {
        width as f32 / height as f32
    } else {
        1.0
    };
    empty_rotation_fp_with_ar(ar)
}

#[inline]
fn sample_grid_bilinear(grid: &[f32], side: usize, px: f32, py: f32) -> f32 {
    let max_c = (side - 1) as f32;
    let cx = px.clamp(0.0, max_c);
    let cy = py.clamp(0.0, max_c);
    let x0 = cx as usize;
    let y0 = cy as usize;
    let x1 = (x0 + 1).min(side - 1);
    let y1 = (y0 + 1).min(side - 1);
    let fx = cx - x0 as f32;
    let fy = cy - y0 as f32;
    let r0 = y0 * side;
    let r1 = y1 * side;
    let top = grid[r0 + x0] + (grid[r0 + x1] - grid[r0 + x0]) * fx;
    let bot = grid[r1 + x0] + (grid[r1 + x1] - grid[r1 + x0]) * fx;
    top + (bot - top) * fy
}

#[inline]
fn sample_chroma6_bilinear(chroma6: &[f32; 72], px: f32, py: f32) -> (f32, f32) {
    let cx = px.clamp(0.0, 5.0);
    let cy = py.clamp(0.0, 5.0);
    let x0 = cx as usize;
    let y0 = cy as usize;
    let x1 = (x0 + 1).min(5);
    let y1 = (y0 + 1).min(5);
    let fx = cx - x0 as f32;
    let fy = cy - y0 as f32;
    let i00 = (y0 * 6 + x0) * 2;
    let i10 = (y0 * 6 + x1) * 2;
    let i01 = (y1 * 6 + x0) * 2;
    let i11 = (y1 * 6 + x1) * 2;
    let cb_t = chroma6[i00] + (chroma6[i10] - chroma6[i00]) * fx;
    let cb_b = chroma6[i01] + (chroma6[i11] - chroma6[i01]) * fx;
    let cr_t = chroma6[i00 + 1] + (chroma6[i10 + 1] - chroma6[i00 + 1]) * fx;
    let cr_b = chroma6[i01 + 1] + (chroma6[i11 + 1] - chroma6[i01 + 1]) * fx;
    (cb_t + (cb_b - cb_t) * fy, cr_t + (cr_b - cr_t) * fy)
}

fn prepare_bank(fp: &RotationBankFingerprint) -> PreparedBank {
    let mut base_y = [0.0_f32; 256];
    for i in 0..256 {
        base_y[i] = fp.y16[i] as f32;
    }

    let ar = (if fp.aspect_ratio > 0.0 {
        fp.aspect_ratio
    } else {
        1.0
    }) as f64;
    let inv_ar = 1.0 / ar;

    let mut y16_bank = [[0.0_f32; 256]; 5];
    for (ai, &deg) in BANK_ANGLES_DEG.iter().enumerate() {
        if ai == 2 {
            y16_bank[2] = base_y;
            continue;
        }
        let rad = deg * std::f64::consts::PI / 180.0;
        let cos_a = rad.cos();
        let sin_a = rad.sin();
        for gy in 0..16usize {
            let dv = gy as f64 - 7.5;
            for gx in 0..16usize {
                let du = gx as f64 - 7.5;
                // Isotropic physical-coordinate rotation so 3:2 / 16:9 / 2:3 frames have zero shear
                let su = (7.5 + du * cos_a - dv * inv_ar * sin_a) as f32;
                let sv = (7.5 + du * ar * sin_a + dv * cos_a) as f32;
                y16_bank[ai][gy * 16 + gx] = sample_grid_bilinear(&base_y, 16, su, sv);
            }
        }
    }

    // 4×4 pooled Z-normalized luma for Stage-1 O(1) layout prefilter
    let mut y4 = [0.0_f32; 16];
    let mut sum4 = 0.0_f32;
    for by in 0..4usize {
        for bx in 0..4usize {
            let mut s = 0.0_f32;
            for dy in 0..4usize {
                let row = (by * 4 + dy) * 16 + bx * 4;
                s += base_y[row] + base_y[row + 1] + base_y[row + 2] + base_y[row + 3];
            }
            let m = s * (1.0 / 16.0);
            y4[by * 4 + bx] = m;
            sum4 += m;
        }
    }
    let mean4 = sum4 * (1.0 / 16.0);
    let mut var4 = 0.0_f32;
    for &v in &y4 {
        let d = v - mean4;
        var4 += d * d;
    }
    let denom4 = (var4 * (1.0 / 16.0)).sqrt().max(6.0);
    let mut y4_norm = [0.0_f32; 16];
    for i in 0..16 {
        y4_norm[i] = (y4[i] - mean4) / denom4;
    }

    let mut chroma6_f = [0.0_f32; 72];
    for i in 0..72 {
        chroma6_f[i] = fp.chroma6[i] as f32 * (1.0 / 254.0);
    }

    let (mut t_cb, mut t_cr, mut b_cb, mut b_cr) = (0.0_f32, 0.0_f32, 0.0_f32, 0.0_f32);
    for i in 0..12 {
        t_cb += chroma6_f[i * 2];
        t_cr += chroma6_f[i * 2 + 1];
        b_cb += chroma6_f[(24 + i) * 2];
        b_cr += chroma6_f[(24 + i) * 2 + 1];
    }
    let top_bot_chroma = [t_cb / 12.0, t_cr / 12.0, b_cb / 12.0, b_cr / 12.0];

    PreparedBank {
        y16_bank,
        y4_norm,
        chroma6_f,
        top_bot_chroma,
        fp: *fp,
    }
}

/// Area-averages an interleaved RGB/RGBA buffer down to max edge `WORKING_MAX_EDGE` (64px)
/// when input is larger, providing clean anti-aliasing before descriptor extraction.
fn box_downsample_rgb(buf: &[u8], w: usize, h: usize, ch: usize) -> (Vec<u8>, usize, usize) {
    let max_dim = w.max(h);
    let (tw, th) = if w >= h {
        (
            WORKING_MAX_EDGE,
            ((h * WORKING_MAX_EDGE + max_dim / 2) / max_dim).max(4),
        )
    } else {
        (
            ((w * WORKING_MAX_EDGE + max_dim / 2) / max_dim).max(4),
            WORKING_MAX_EDGE,
        )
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
    if w < 4 || h < 4 || ch < 3 || buf.len() < w * h * ch {
        return empty_rotation_fp_with_ar(orig_ar);
    }

    let mut radial_chroma = [0.0_f32; 6];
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
            let nx = (x as f64 - cx) * inv_cx;
            let r2 = nx * nx + ny2;
            if r2 <= 1.0 {
                let idx = (row_off + x) * ch;
                let rn = buf[idx] as f64 * inv_255;
                let gn = buf[idx + 1] as f64 * inv_255;
                let bn = buf[idx + 2] as f64 * inv_255;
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

    // Quantize radial_chroma to match v3 wire precision identically in-RAM & from-cache
    for c in &mut radial_chroma {
        *c = round_away_i8(*c as f64) as f32 * (1.0 / 254.0);
    }

    // 16×16 box-averaged Rec.709 sRGB luminance
    let mut y16 = [0u8; 256];
    let (mut min_l, mut max_l, mut sum_l, mut sum_sq) =
        (f64::INFINITY, f64::NEG_INFINITY, 0.0_f64, 0.0_f64);
    for gy in 0..16usize {
        let y0 = ((gy * h) / 16).min(h - 1);
        let y1 = (((gy + 1) * h) / 16).max(y0 + 1).min(h);
        for gx in 0..16usize {
            let x0 = ((gx * w) / 16).min(w - 1);
            let x1 = (((gx + 1) * w) / 16).max(x0 + 1).min(w);
            let (mut sl, mut cnt) = (0.0_f64, 0u64);
            for y in y0..y1 {
                let row = y * w;
                for x in x0..x1 {
                    let o = (row + x) * ch;
                    sl += 0.2126 * buf[o] as f64
                        + 0.7152 * buf[o + 1] as f64
                        + 0.0722 * buf[o + 2] as f64;
                    cnt += 1;
                }
            }
            let avg = (sl / cnt.max(1) as f64).clamp(0.0, 255.0);
            let q = avg.round() as u8;
            y16[gy * 16 + gx] = q;
            let qf = q as f64;
            min_l = min_l.min(qf);
            max_l = max_l.max(qf);
            sum_l += qf;
            sum_sq += qf * qf;
        }
    }

    let mean_l = sum_l / 256.0;
    let luma_std = ((sum_sq / 256.0) - mean_l * mean_l).max(0.0).sqrt() as f32;
    let deadband = 2.5_f64.max(0.015 * (max_l - min_l).max(0.0));
    let mut active_cnt = 0u32;
    for y in 0..16usize {
        for x in 0..15usize {
            if (y16[y * 16 + x + 1] as f64 - y16[y * 16 + x] as f64).abs() >= deadband {
                active_cnt += 1;
            }
        }
    }
    for y in 0..15usize {
        for x in 0..16usize {
            if (y16[(y + 1) * 16 + x] as f64 - y16[y * 16 + x] as f64).abs() >= deadband {
                active_cnt += 1;
            }
        }
    }
    let active_fraction = active_cnt as f32 / 480.0;

    // 6×6 box-averaged spatial (Cb, Cr) chroma
    let mut chroma6 = [0i8; 72];
    for gy in 0..6usize {
        let y0 = ((gy * h) / 6).min(h - 1);
        let y1 = (((gy + 1) * h) / 6).max(y0 + 1).min(h);
        for gx in 0..6usize {
            let x0 = ((gx * w) / 6).min(w - 1);
            let x1 = (((gx + 1) * w) / 6).max(x0 + 1).min(w);
            let (mut sr, mut sg, mut sb, mut cnt) = (0.0_f64, 0.0_f64, 0.0_f64, 0u64);
            for y in y0..y1 {
                let row = y * w;
                for x in x0..x1 {
                    let o = (row + x) * ch;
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
            let idx = (gy * 6 + gx) * 2;
            chroma6[idx] = round_away_i8(cb);
            chroma6[idx + 1] = round_away_i8(cr);
        }
    }

    let ar_q = (orig_ar.clamp(0.1, 10.0) * 1000.0).round() / 1000.0;
    let luma_std_q = (luma_std * 2.0).clamp(0.0, 255.0).round() * 0.5;
    let active_frac_q = (active_fraction * 255.0).clamp(0.0, 255.0).round() / 255.0;

    RotationBankFingerprint {
        y16,
        chroma6,
        radial_chroma,
        aspect_ratio: ar_q,
        luma_std: luma_std_q,
        active_fraction: active_frac_q,
        is_low_entropy: active_frac_q < 0.20 || luma_std_q < 8.0,
    }
}

/// Computes a `v3` multi-channel perceptual fingerprint from an interleaved RGB8/RGBA8 buffer.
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
    if w.max(h) > WORKING_MAX_EDGE {
        let (small, sw, sh) = box_downsample_rgb(buf, w, h, ch);
        compute_rotation_fingerprint_small(&small, sw, sh, 3, orig_ar)
    } else {
        compute_rotation_fingerprint_small(buf, w, h, ch, orig_ar)
    }
}

/// Computes a `v3` multi-channel perceptual fingerprint from any `DynamicImage`, resizing down
/// to `64px` max edge with triangle anti-aliasing for sub-millisecond performance.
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

/// Computes normalized perceptual Hamming distance (`0..=64`) over mutually active
/// horizontal + vertical gradient bits (`[h_hash, v_hash, active_mask_h, active_mask_v]`),
/// retained for `PerceptualFingerprint::fingerprint_hamming_distance` 0° compatibility.
#[inline]
pub(crate) fn masked_hv_hamming_distance(a: &[u64; 4], b: &[u64; 4]) -> u32 {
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

#[inline]
fn no_match(chroma_dist: f32) -> RotationMatchResult {
    RotationMatchResult {
        dist: 64,
        visual_dist: 64,
        best_delta_deg: 0,
        chroma_dist,
        is_duplicate: false,
    }
}

#[inline]
fn geom_prior(dx: f32, dy: f32, delta_deg: u8, scale: f32) -> f32 {
    let shift_norm = dx.hypot(dy) * (1.0 / 16.0);
    let p = 12.0 * shift_norm + 2.0 * (delta_deg as f32 / 12.0) + 1.5 * ((scale - 1.0).abs() / 0.10);
    p.min(5.0)
}

/// Samples the symmetric `12×12` probe (`du, dv ∈ {-5.5..+5.5}`, 144 cells = 56.25% area,
/// staying strictly inside `[0, 15]` up to ±15% shift) using half-transform `(∓dx/2, ∓dy/2, s^∓0.5)`
/// so `dist(A, B) == dist(B, A)` bit-for-bit.
fn extract_symmetric_probe(
    plane_a: &[f32; 256],
    plane_b: &[f32; 256],
    dx: f32,
    dy: f32,
    scale: f32,
    out_a: &mut [f32; 144],
    out_b: &mut [f32; 144],
) {
    let hdx = dx * 0.5;
    let hdy = dy * 0.5;
    let is_unit_scale = (scale - 1.0).abs() < 1e-4;
    let is_int_half = is_unit_scale
        && (hdx - hdx.round()).abs() < 1e-4
        && (hdy - hdy.round()).abs() < 1e-4;

    if is_int_half {
        let ix = hdx.round() as isize;
        let iy = hdy.round() as isize;
        let mut k = 0usize;
        for py in 0..12isize {
            let ay = (2 + py - iy).clamp(0, 15) as usize * 16;
            let by = (2 + py + iy).clamp(0, 15) as usize * 16;
            for px in 0..12isize {
                let ax = (2 + px - ix).clamp(0, 15) as usize;
                let bx = (2 + px + ix).clamp(0, 15) as usize;
                out_a[k] = plane_a[ay + ax];
                out_b[k] = plane_b[by + bx];
                k += 1;
            }
        }
        return;
    }

    let sqrt_s = if is_unit_scale { 1.0 } else { scale.sqrt() };
    let inv_sqrt_s = 1.0 / sqrt_s;
    let mut k = 0usize;
    for py in 0..12usize {
        let dv = py as f32 - 5.5;
        let ay = 7.5 + dv * inv_sqrt_s - hdy;
        let by = 7.5 + dv * sqrt_s + hdy;
        for px in 0..12usize {
            let du = px as f32 - 5.5;
            let ax = 7.5 + du * inv_sqrt_s - hdx;
            let bx = 7.5 + du * sqrt_s + hdx;
            out_a[k] = sample_grid_bilinear(plane_a, 16, ax, ay);
            out_b[k] = sample_grid_bilinear(plane_b, 16, bx, by);
            k += 1;
        }
    }
}

/// Fast Stage-2 candidate objective: `E_luma + 0.08 * P_geom` over `12×12` probe.
fn fast_probe_objective(
    plane_a: &[f32; 256],
    plane_b: &[f32; 256],
    dx: f32,
    dy: f32,
    delta_deg: u8,
    scale: f32,
) -> f32 {
    let mut pa = [0.0_f32; 144];
    let mut pb = [0.0_f32; 144];
    extract_symmetric_probe(plane_a, plane_b, dx, dy, scale, &mut pa, &mut pb);

    let (mut sa, mut sb) = (0.0_f32, 0.0_f32);
    for k in 0..144 {
        sa += pa[k];
        sb += pb[k];
    }
    let ma = sa * (1.0 / 144.0);
    let mb = sb * (1.0 / 144.0);
    let (mut va, mut vb) = (0.0_f32, 0.0_f32);
    for k in 0..144 {
        let da = pa[k] - ma;
        let db = pb[k] - mb;
        va += da * da;
        vb += db * db;
    }
    let inv_sa = 1.0 / (va * (1.0 / 144.0)).sqrt().max(6.0);
    let inv_sb = 1.0 / (vb * (1.0 / 144.0)).sqrt().max(6.0);

    let mut l1 = 0.0_f32;
    for k in 0..144 {
        let za = (pa[k] - ma) * inv_sa;
        let zb = (pb[k] - mb) * inv_sb;
        l1 += (za - zb).abs().min(1.4);
    }
    l1 * (1.0 / 144.0) + 0.08 * geom_prior(dx, dy, delta_deg, scale)
}

/// Aligned `4×4` spatial chroma distance over `chroma6` under the winning `(dx, dy, deg, scale)`.
fn aligned_spatial_chroma(
    a: &PreparedBank,
    b: &PreparedBank,
    dx: f32,
    dy: f32,
    ia: usize,
    ib: usize,
    scale: f32,
) -> (f32, f32) {
    // Convert 16×16 cell shift to 6×6 grid shift (factor 6/16 = 0.375)
    let hdx = dx * 0.5 * 0.375;
    let hdy = dy * 0.5 * 0.375;
    let sqrt_s = scale.sqrt();
    let inv_sqrt_s = 1.0 / sqrt_s;

    let rad_a = (BANK_ANGLES_DEG[ia] * std::f64::consts::PI / 180.0) as f32;
    let rad_b = (BANK_ANGLES_DEG[ib] * std::f64::consts::PI / 180.0) as f32;
    let (ca, sa) = (rad_a.cos(), rad_a.sin());
    let (cb, sb) = (rad_b.cos(), rad_b.sin());
    let ar_a = a.fp.aspect_ratio.max(0.1);
    let ar_b = b.fp.aspect_ratio.max(0.1);

    let mut total = 0.0_f32;
    let mut row_sums = [0.0_f32; 4];

    for gy in 0..4usize {
        let dv = (gy as f32 - 1.5) * 0.9;
        for gx in 0..4usize {
            let du = (gx as f32 - 1.5) * 0.9;
            let ua = du * inv_sqrt_s - hdx;
            let va = dv * inv_sqrt_s - hdy;
            let ub = du * sqrt_s + hdx;
            let vb = dv * sqrt_s + hdy;

            let ax = 2.5 + ua * ca - (va / ar_a) * sa;
            let ay = 2.5 + ua * ar_a * sa + va * ca;
            let bx = 2.5 + ub * cb - (vb / ar_b) * sb;
            let by = 2.5 + ub * ar_b * sb + vb * cb;

            let (cba, cra) = sample_chroma6_bilinear(&a.chroma6_f, ax, ay);
            let (cbb, crb) = sample_chroma6_bilinear(&b.chroma6_f, bx, by);
            let d = (cba - cbb).hypot(cra - crb).min(0.25);
            total += d;
            row_sums[gy] += d;
        }
    }

    let mean_spatial = total * (1.0 / 16.0);
    let top_band = row_sums[0] * 0.25;
    let mid_band = (row_sums[1] + row_sums[2]) * 0.125;
    let bot_band = row_sums[3] * 0.25;
    let max_band = top_band.max(mid_band).max(bot_band);
    (mean_spatial, max_band)
}

#[derive(Debug, Clone, Copy)]
struct FullEval {
    visual_dist: u32,
    chroma_spatial: f32,
    vetoed: bool,
}

/// Computes soft-clamped directional gradient dissimilarity `(e_grad, fx)` over the
/// interior `(side-2)×(side-2)` cells of a square luma patch.
fn directional_grad_dissimilarity(pa: &[f32], pb: &[f32], side: usize) -> (f32, f32) {
    let inner = side - 2;
    let count = (inner * inner) as f32;
    let (mut norm_a_sq, mut norm_b_sq) = (0.0_f32, 0.0_f32);
    for y in 1..(side - 1) {
        for x in 1..(side - 1) {
            let c = y * side + x;
            let xa = 0.5 * (pa[c + 1] - pa[c - 1]);
            let ya = 0.5 * (pa[c + side] - pa[c - side]);
            let xb = 0.5 * (pb[c + 1] - pb[c - 1]);
            let yb = 0.5 * (pb[c + side] - pb[c - side]);
            norm_a_sq += xa * xa + ya * ya;
            norm_b_sq += xb * xb + yb * yb;
        }
    }
    let inv_ga = 1.0 / ((norm_a_sq / count).sqrt() + 4.0);
    let inv_gb = 1.0 / ((norm_b_sq / count).sqrt() + 4.0);

    let (mut dot_x, mut ex_a, mut ex_b) = (0.0_f32, 0.0_f32, 0.0_f32);
    let (mut dot_y, mut ey_a, mut ey_b) = (0.0_f32, 0.0_f32, 0.0_f32);
    for y in 1..(side - 1) {
        for x in 1..(side - 1) {
            let c = y * side + x;
            let xa = 0.5 * (pa[c + 1] - pa[c - 1]) * inv_ga;
            let ya = 0.5 * (pa[c + side] - pa[c - side]) * inv_ga;
            let xb = 0.5 * (pb[c + 1] - pb[c - 1]) * inv_gb;
            let yb = 0.5 * (pb[c + side] - pb[c - side]) * inv_gb;
            let xa = xa / (1.0 + 0.35 * xa.abs());
            let ya = ya / (1.0 + 0.35 * ya.abs());
            let xb = xb / (1.0 + 0.35 * xb.abs());
            let yb = yb / (1.0 + 0.35 * yb.abs());
            dot_x += xa * xb;
            ex_a += xa * xa;
            ex_b += xb * xb;
            dot_y += ya * yb;
            ey_a += ya * ya;
            ey_b += yb * yb;
        }
    }

    let rho_x = if ex_a > 1e-6 && ex_b > 1e-6 {
        (dot_x / (ex_a * ex_b).sqrt()).clamp(-1.0, 1.0)
    } else if ex_a <= 1e-6 && ex_b <= 1e-6 {
        1.0
    } else {
        0.0
    };
    let rho_y = if ey_a > 1e-6 && ey_b > 1e-6 {
        (dot_y / (ey_a * ey_b).sqrt()).clamp(-1.0, 1.0)
    } else if ey_a <= 1e-6 && ey_b <= 1e-6 {
        1.0
    } else {
        0.0
    };

    let ex_tot = ex_a + ex_b;
    let ey_tot = ey_a + ey_b;
    let fx = ex_tot / (ex_tot + ey_tot + 1e-6);
    let e_grad = 0.55 * (1.0 - rho_x) * 0.5 + 0.45 * (1.0 - rho_y) * 0.5;
    (e_grad, fx)
}

fn evaluate_full_alignment(
    a: &PreparedBank,
    b: &PreparedBank,
    dx: f32,
    dy: f32,
    ia: usize,
    ib: usize,
    delta_deg: u8,
    scale: f32,
    color_sensitive: bool,
) -> FullEval {
    let (chroma_spatial, max_band) = if color_sensitive {
        aligned_spatial_chroma(a, b, dx, dy, ia, ib, scale)
    } else {
        (0.0, 0.0)
    };
    if color_sensitive
        && (chroma_spatial > SPATIAL_CHROMA_BURST_VETO || max_band > SPATIAL_CHROMA_BAND_VETO)
    {
        return FullEval {
            visual_dist: 64,
            chroma_spatial,
            vetoed: true,
        };
    }

    let mut pa = [0.0_f32; 144];
    let mut pb = [0.0_f32; 144];
    extract_symmetric_probe(&a.y16_bank[ia], &b.y16_bank[ib], dx, dy, scale, &mut pa, &mut pb);

    let (mut sa, mut sb) = (0.0_f32, 0.0_f32);
    for k in 0..144 {
        sa += pa[k];
        sb += pb[k];
    }
    let ma = sa * (1.0 / 144.0);
    let mb = sb * (1.0 / 144.0);
    let (mut va, mut vb) = (0.0_f32, 0.0_f32);
    for k in 0..144 {
        let da = pa[k] - ma;
        let db = pb[k] - mb;
        va += da * da;
        vb += db * db;
    }
    let inv_sa = 1.0 / (va * (1.0 / 144.0)).sqrt().max(6.0);
    let inv_sb = 1.0 / (vb * (1.0 / 144.0)).sqrt().max(6.0);

    let mut l1 = 0.0_f32;
    let mut quad_l1 = [0.0_f32; 4];
    for y in 0..12usize {
        let qy = usize::from(y >= 6) << 1;
        for x in 0..12usize {
            let k = y * 12 + x;
            let za = (pa[k] - ma) * inv_sa;
            let zb = (pb[k] - mb) * inv_sb;
            let diff = (za - zb).abs();
            l1 += diff.min(1.4);
            quad_l1[qy | usize::from(x >= 6)] += diff.min(1.6);
        }
    }
    let e_luma = l1 * (1.0 / 144.0);
    let max_quad = quad_l1[0]
        .max(quad_l1[1])
        .max(quad_l1[2])
        .max(quad_l1[3])
        * (1.0 / 36.0);
    // Localized subject-swap guard (e.g. different person posing in front of the same building)
    let quad_spike = (max_quad - 0.72).max(0.0) * 14.0;

    // 2×2-pooled coarse 6×6 patch absorbs micro head-tilt / pose jitter while preserving macro-structure
    let mut pa6 = [0.0_f32; 36];
    let mut pb6 = [0.0_f32; 36];
    for gy in 0..6usize {
        let r0 = (gy * 2) * 12;
        let r1 = r0 + 12;
        for gx in 0..6usize {
            let c0 = gx * 2;
            pa6[gy * 6 + gx] =
                0.25 * (pa[r0 + c0] + pa[r0 + c0 + 1] + pa[r1 + c0] + pa[r1 + c0 + 1]);
            pb6[gy * 6 + gx] =
                0.25 * (pb[r0 + c0] + pb[r0 + c0 + 1] + pb[r1 + c0] + pb[r1 + c0 + 1]);
        }
    }

    let (e_grad_fine, fx_fine) = directional_grad_dissimilarity(&pa, &pb, 12);
    let (e_grad_coarse, fx_coarse) = directional_grad_dissimilarity(&pa6, &pb6, 6);
    let mut e_grad = 0.65 * e_grad_coarse + 0.35 * e_grad_fine;
    if fx_fine.min(fx_coarse) < 0.08
        && (e_luma >= 0.08 || (color_sensitive && chroma_spatial >= 0.02))
    {
        // Horizon-dominated scene (sky over dark mountain): guard against distinct ridges colliding
        e_grad += 0.15;
    }

    let chroma_term = if color_sensitive {
        36.0 * (chroma_spatial - 0.015).max(0.0)
    } else {
        0.0
    };
    let p_geom = geom_prior(dx, dy, delta_deg, scale);
    let raw_score = 18.0 * e_luma + 32.0 * e_grad + chroma_term + p_geom + quad_spike;
    let visual_dist = raw_score.round().clamp(0.0, 64.0) as u32;

    FullEval {
        visual_dist,
        chroma_spatial,
        vetoed: false,
    }
}

fn match_prepared_banks(
    a: &PreparedBank,
    b: &PreparedBank,
    captured_ms_a: Option<i64>,
    captured_ms_b: Option<i64>,
    allow_temporal_boost: bool,
    limits: AlignmentLimits,
) -> RotationMatchResult {
    let ar_a = if a.fp.aspect_ratio > 0.0 {
        a.fp.aspect_ratio
    } else {
        1.0
    };
    let ar_b = if b.fp.aspect_ratio > 0.0 {
        b.fp.aspect_ratio
    } else {
        1.0
    };
    let ar_ratio = ar_a.max(ar_b) / ar_a.min(ar_b);
    let chroma_radial = radial_chroma_distance(&a.fp, &b.fp);

    if ar_ratio > MAX_ASPECT_RATIO_DIFF {
        return no_match(chroma_radial);
    }

    let dt_ms: Option<i64> = match (captured_ms_a, captured_ms_b) {
        (Some(ta), Some(tb)) if ta > 0 && tb > 0 => Some((ta - tb).abs()),
        _ => None,
    };

    if limits.color_sensitive {
        let radial_limit = if dt_ms.is_none() {
            RADIAL_CHROMA_MISSING_TS_VETO
        } else {
            RADIAL_CHROMA_BURST_VETO
        };
        if chroma_radial > radial_limit {
            return no_match(chroma_radial);
        }
    }

    // Low-entropy guard (blank skies / starry dark frames): never visually cluster featureless frames
    // (virtual copies of a low-entropy master are handled separately by lineage short-circuit).
    if a.fp.is_low_entropy || b.fp.is_low_entropy {
        return no_match(chroma_radial);
    }

    // 3-Zone Temporal Policy: if both timestamps exist and gap > max_burst_gap_ms,
    // allow ONLY time-independent exact duplicates (skip Stage 2 completely!)
    if let Some(dt) = dt_ms {
        if dt > limits.max_burst_gap_ms {
            if limits.color_sensitive && chroma_radial > RADIAL_CHROMA_DUPLICATE_MAX {
                return no_match(chroma_radial);
            }
            let mut l1_4 = 0.0_f32;
            for i in 0..16 {
                l1_4 += (a.y4_norm[i] - b.y4_norm[i]).abs();
            }
            if l1_4 * (1.0 / 16.0) > 0.40 {
                return no_match(chroma_radial);
            }
            let z = evaluate_full_alignment(a, b, 0.0, 0.0, 2, 2, 0, 1.0, limits.color_sensitive);
            if !z.vetoed
                && z.visual_dist <= 3
                && (!limits.color_sensitive || z.chroma_spatial <= SPATIAL_CHROMA_DUPLICATE_MAX)
            {
                return RotationMatchResult {
                    dist: z.visual_dist,
                    visual_dist: z.visual_dist,
                    best_delta_deg: 0,
                    chroma_dist: chroma_radial,
                    is_duplicate: true,
                };
            }
            return no_match(chroma_radial);
        }
    }

    // Stage 1: O(1) top/bottom sky-ground chroma & 4×4 layout prefilter
    if limits.color_sensitive {
        let d_top = (a.top_bot_chroma[0] - b.top_bot_chroma[0])
            .hypot(a.top_bot_chroma[1] - b.top_bot_chroma[1]);
        let d_bot = (a.top_bot_chroma[2] - b.top_bot_chroma[2])
            .hypot(a.top_bot_chroma[3] - b.top_bot_chroma[3]);
        if d_top.max(d_bot) > TOP_BOT_CHROMA_PREFILTER_VETO {
            return no_match(chroma_radial);
        }
    }

    let mut corr4 = 0.0_f32;
    for i in 0..16 {
        corr4 += a.y4_norm[i] * b.y4_norm[i];
    }
    corr4 *= 1.0 / 16.0;

    // Zero-transform full evaluation (also rescues exact duplicates regardless of corr4)
    let zero_eval = evaluate_full_alignment(a, b, 0.0, 0.0, 2, 2, 0, 1.0, limits.color_sensitive);
    if !zero_eval.vetoed
        && zero_eval.visual_dist <= 3
        && (!limits.color_sensitive
            || (chroma_radial <= RADIAL_CHROMA_DUPLICATE_MAX
                && zero_eval.chroma_spatial <= SPATIAL_CHROMA_DUPLICATE_MAX))
    {
        return RotationMatchResult {
            dist: zero_eval.visual_dist,
            visual_dist: zero_eval.visual_dist,
            best_delta_deg: 0,
            chroma_dist: chroma_radial,
            is_duplicate: true,
        };
    }

    if corr4 < 0.10 && zero_eval.visual_dist >= 24 {
        return no_match(chroma_radial);
    }

    // Stage 2: Symmetric factored (dx, dy, θ, s) alignment
    let max_shift = limits.max_shift_cells;

    // Pass 1: Coarse translation at 0°
    let mut best_dx = 0.0_f32;
    let mut best_dy = 0.0_f32;
    let mut best_obj = fast_probe_objective(&a.y16_bank[2], &b.y16_bank[2], 0.0, 0.0, 0, 1.0);
    if max_shift >= 1.0 {
        let step = if max_shift >= 2.0 { 2.0_f32 } else { 1.0_f32 };
        for &dy in &[-step, 0.0, step] {
            for &dx in &[-step, 0.0, step] {
                if dx == 0.0 && dy == 0.0 {
                    continue;
                }
                let obj = fast_probe_objective(&a.y16_bank[2], &b.y16_bank[2], dx, dy, 0, 1.0);
                if obj < best_obj {
                    best_obj = obj;
                    best_dx = dx;
                    best_dy = dy;
                }
            }
        }
    }

    // Pass 2: Angle sweep at winning (dx, dy) AND at (0, 0) if different
    let mut best_ia = 2usize;
    let mut best_ib = 2usize;
    let mut best_deg = 0u8;
    let mut second = (best_dx, best_dy, 2usize, 2usize, 0u8, f32::INFINITY);

    let seed_shifts: [(f32, f32); 2] = [(best_dx, best_dy), (0.0, 0.0)];
    let seed_count = if best_dx == 0.0 && best_dy == 0.0 { 1 } else { 2 };

    for &(sx, sy) in &seed_shifts[..seed_count] {
        for &(ia, ib, deg) in &CANONICAL_ANGLE_PAIRS {
            if deg > limits.max_tilt_deg {
                continue;
            }
            let obj = fast_probe_objective(&a.y16_bank[ia], &b.y16_bank[ib], sx, sy, deg, 1.0);
            if obj < best_obj {
                second = (best_dx, best_dy, best_ia, best_ib, best_deg, best_obj);
                best_obj = obj;
                best_dx = sx;
                best_dy = sy;
                best_ia = ia;
                best_ib = ib;
                best_deg = deg;
            } else if obj < second.5 && (ia != best_ia || ib != best_ib || sx != best_dx || sy != best_dy) {
                second = (sx, sy, ia, ib, deg, obj);
            }
        }
    }

    // Pass 3a: Fine integer neighbor translation around winning (dx, dy, ia, ib)
    if max_shift >= 1.0 {
        let cx = best_dx;
        let cy = best_dy;
        for &oy in &[-1.0_f32, 0.0, 1.0] {
            for &ox in &[-1.0_f32, 0.0, 1.0] {
                if ox == 0.0 && oy == 0.0 {
                    continue;
                }
                let nx = (cx + ox).clamp(-max_shift, max_shift);
                let ny = (cy + oy).clamp(-max_shift, max_shift);
                if (nx - cx).abs() < 1e-4 && (ny - cy).abs() < 1e-4 {
                    continue;
                }
                let obj = fast_probe_objective(
                    &a.y16_bank[best_ia],
                    &b.y16_bank[best_ib],
                    nx,
                    ny,
                    best_deg,
                    1.0,
                );
                if obj < best_obj {
                    best_obj = obj;
                    best_dx = nx;
                    best_dy = ny;
                }
            }
        }
    }

    // Pass 3b: Half-cell translation refinement (<= 0.25 cell = 1.56% residual shift error)
    if max_shift >= 0.5 {
        let cx = best_dx;
        let cy = best_dy;
        for &(ox, oy) in &[(-0.5_f32, 0.0), (0.5, 0.0), (0.0, -0.5), (0.0, 0.5)] {
            let nx = (cx + ox).clamp(-max_shift, max_shift);
            let ny = (cy + oy).clamp(-max_shift, max_shift);
            let obj = fast_probe_objective(
                &a.y16_bank[best_ia],
                &b.y16_bank[best_ib],
                nx,
                ny,
                best_deg,
                1.0,
            );
            if obj < best_obj {
                best_obj = obj;
                best_dx = nx;
                best_dy = ny;
            }
        }
    }

    // Pass 4: Micro-zoom refinement at winning (dx, dy, ia, ib)
    let mut best_scale = 1.0_f32;
    if limits.allow_zoom && limits.zoom_delta > 0.0 {
        let s_lo = 1.0 - limits.zoom_delta;
        let s_hi = 1.0 + limits.zoom_delta;
        for &s in &[s_lo, s_hi] {
            let obj = fast_probe_objective(
                &a.y16_bank[best_ia],
                &b.y16_bank[best_ib],
                best_dx,
                best_dy,
                best_deg,
                s,
            );
            if obj < best_obj {
                best_obj = obj;
                best_scale = s;
            }
        }
    }

    // Final Full Evaluation: take best of zero-transform, winning candidate, and runner-up candidate
    let mut best_eval = zero_eval;
    let mut win_dx = 0.0_f32;
    let mut win_dy = 0.0_f32;
    let mut win_deg = 0u8;
    let mut win_scale = 1.0_f32;

    let cand1 = evaluate_full_alignment(
        a,
        b,
        best_dx,
        best_dy,
        best_ia,
        best_ib,
        best_deg,
        best_scale,
        limits.color_sensitive,
    );
    if !cand1.vetoed && (best_eval.vetoed || cand1.visual_dist < best_eval.visual_dist) {
        best_eval = cand1;
        win_dx = best_dx;
        win_dy = best_dy;
        win_deg = best_deg;
        win_scale = best_scale;
    }

    if second.5.is_finite() && (second.5 - best_obj) < 0.08 {
        let cand2 = evaluate_full_alignment(
            a,
            b,
            second.0,
            second.1,
            second.2,
            second.3,
            second.4,
            1.0,
            limits.color_sensitive,
        );
        if !cand2.vetoed && (best_eval.vetoed || cand2.visual_dist < best_eval.visual_dist) {
            best_eval = cand2;
            win_dx = second.0;
            win_dy = second.1;
            win_deg = second.4;
            win_scale = 1.0;
        }
    }

    if best_eval.vetoed {
        return no_match(chroma_radial);
    }

    let is_duplicate = !zero_eval.vetoed
        && zero_eval.visual_dist <= 3
        && win_deg <= 3
        && win_dx.hypot(win_dy) <= 0.5
        && (win_scale - 1.0).abs() <= 0.02
        && (!limits.color_sensitive
            || (chroma_radial <= RADIAL_CHROMA_DUPLICATE_MAX
                && best_eval.chroma_spatial <= SPATIAL_CHROMA_DUPLICATE_MAX));

    let mut visual_dist = best_eval.visual_dist;
    if !is_duplicate && visual_dist <= 3 {
        // Non-zero geometric transform (shift/tilt/zoom) can never impersonate an exact duplicate
        visual_dist = 4;
    }

    let mut eff_dist = visual_dist;
    if allow_temporal_boost
        && (!limits.color_sensitive
            || (chroma_radial <= RADIAL_CHROMA_BURST_BOOST_MAX
                && best_eval.chroma_spatial <= SPATIAL_CHROMA_BURST_BOOST_MAX))
        && visual_dist > 5
        && visual_dist < 64
    {
        if let Some(dt) = dt_ms {
            if dt <= CONSECUTIVE_BURST_WINDOW_MS {
                eff_dist = visual_dist.saturating_sub(2).max(5);
            }
        }
    }

    RotationMatchResult {
        dist: eff_dist,
        visual_dist,
        best_delta_deg: win_deg,
        chroma_dist: chroma_radial,
        is_duplicate,
    }
}

/// Structural-only shift+rotation+zoom perceptual distance (`0..=64`, no chroma veto),
/// used by SDK exposure-bracket and similarity pipelines that apply their own color / EV policies.
pub fn rotation_bank_structural_distance(
    a: &RotationBankFingerprint,
    b: &RotationBankFingerprint,
) -> u32 {
    let pa = prepare_bank(a);
    let pb = prepare_bank(b);
    let m = match_prepared_banks(&pa, &pb, None, None, false, AlignmentLimits::structural_default());
    m.visual_dist
}

/// Full multi-channel shift+rotation+zoom similarity match (`Balanced` limits) with aspect-ratio,
/// radial & spatial chroma, low-entropy, and 3-zone temporal guards.
pub fn rotation_fingerprint_distance(
    a: &RotationBankFingerprint,
    b: &RotationBankFingerprint,
    captured_ms_a: Option<i64>,
    captured_ms_b: Option<i64>,
    allow_temporal_boost: bool,
) -> RotationMatchResult {
    let pa = prepare_bank(a);
    let pb = prepare_bank(b);
    match_prepared_banks(
        &pa,
        &pb,
        captured_ms_a,
        captured_ms_b,
        allow_temporal_boost,
        AlignmentLimits::for_threshold(10),
    )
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

// ---- Compact SQLite `photo_analysis_cache.dhash` v3 Codec (zero schema migration!) ----

/// Encodes `(legacy_0deg_dhash, RotationBankFingerprint)` into `"{:016x};v3;{base64url}"`
/// so existing `u64` prefix readers (`cloud/relink.rs`) remain 100% compatible with zero DB migration.
pub fn encode_cached_dhash_v3(legacy_dhash: u64, fp: &RotationBankFingerprint) -> String {
    let mut bytes = [0u8; V3_PAYLOAD_BYTES];
    let ar_milli = (fp.aspect_ratio.clamp(0.1, 10.0) * 1000.0).round() as u16;
    bytes[0..2].copy_from_slice(&ar_milli.to_be_bytes());
    bytes[2] = (fp.luma_std * 2.0).clamp(0.0, 255.0).round() as u8;
    bytes[3] = (fp.active_fraction * 255.0).clamp(0.0, 255.0).round() as u8;
    bytes[4] = u8::from(fp.is_low_entropy);
    bytes[5] = 0;
    for i in 0..6 {
        bytes[6 + i] = round_away_i8(fp.radial_chroma[i] as f64) as u8;
    }
    bytes[12..268].copy_from_slice(&fp.y16);
    for i in 0..72 {
        bytes[268 + i] = fp.chroma6[i] as u8;
    }
    let b64 = URL_SAFE_NO_PAD.encode(bytes);
    format!("{:016x}{}{}", legacy_dhash, CACHE_DHASH_V3_MARKER, b64)
}

/// Decodes a cached `dhash` row.
/// - Legacy 16-hex and old `;v2;` rows return `(Some(legacy), None)` for transparent lazy upgrade.
/// - Current `;v3;` rows return `(Some(legacy), Some(RotationBankFingerprint))`.
pub fn decode_cached_dhash_v3(raw: &str) -> (Option<u64>, Option<RotationBankFingerprint>) {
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
    if ver != "v3" {
        return (legacy, None);
    }
    let Some(b64) = parts.next() else {
        return (legacy, None);
    };
    let Ok(decoded) = URL_SAFE_NO_PAD.decode(b64.as_bytes()) else {
        return (legacy, None);
    };
    if decoded.len() != V3_PAYLOAD_BYTES {
        return (legacy, None);
    }

    let ar_milli = u16::from_be_bytes([decoded[0], decoded[1]]);
    if ar_milli < 100 || ar_milli > 10_000 {
        return (legacy, None);
    }
    let aspect_ratio = ar_milli as f32 / 1000.0;
    let luma_std = decoded[2] as f32 * 0.5;
    let active_fraction = decoded[3] as f32 / 255.0;
    let is_low_entropy = (decoded[4] & 1) != 0 || active_fraction < 0.20 || luma_std < 8.0;

    let mut radial_chroma = [0.0_f32; 6];
    for i in 0..6 {
        radial_chroma[i] = (decoded[6 + i] as i8) as f32 * (1.0 / 254.0);
    }
    let mut y16 = [0u8; 256];
    y16.copy_from_slice(&decoded[12..268]);
    let mut chroma6 = [0i8; 72];
    for i in 0..72 {
        chroma6[i] = decoded[268 + i] as i8;
    }

    (
        legacy,
        Some(RotationBankFingerprint {
            y16,
            chroma6,
            radial_chroma,
            aspect_ratio,
            luma_std,
            active_fraction,
            is_low_entropy,
        }),
    )
}

/// Compatibility alias for callers referencing the v2 codec name.
pub fn encode_cached_dhash_v2(legacy_dhash: u64, fp: &RotationBankFingerprint) -> String {
    encode_cached_dhash_v3(legacy_dhash, fp)
}

/// Compatibility alias for callers referencing the v2 codec name.
pub fn decode_cached_dhash_v2(raw: &str) -> (Option<u64>, Option<RotationBankFingerprint>) {
    decode_cached_dhash_v3(raw)
}

#[inline]
fn pair_key(a: usize, b: usize) -> u64 {
    let (lo, hi) = if a < b { (a, b) } else { (b, a) };
    ((lo as u64) << 32) | (hi as u64)
}

#[inline]
fn shares_virtual_copy_lineage(a: &PhotoRecord, b: &PhotoRecord) -> bool {
    let root_a = a.parent_photo_id.as_deref().unwrap_or(a.id.as_str());
    let root_b = b.parent_photo_id.as_deref().unwrap_or(b.id.as_str());
    root_a == root_b
}

/// Clusters photos using `v3` multi-channel shift+rotation+zoom fingerprints and
/// **Medoid-Anchored Bounded-Linkage** clustering:
/// - Prevents shattering real 6–10 shot handheld bursts (`D_hard = threshold + max(4, round(0.6*threshold))`
///   with average cross-link `<= threshold` and a medoid anchor `<= threshold + 1` from every member).
/// - Prevents transitive panning chains and cross-day burst false positives (`max_burst_span_ms`).
pub fn cluster_rotation_fingerprints(
    entries: &[(&PhotoRecord, RotationBankFingerprint, Option<i64>)],
    max_hamming: u32,
) -> Vec<DuplicateGroup> {
    let n = entries.len();
    if n < 2 {
        return Vec::new();
    }
    let threshold = max_hamming.min(64);
    let limits = AlignmentLimits::for_threshold(threshold);
    let allow_temporal_boost = threshold > 0;
    let d_hard_ts = if threshold <= DUPLICATE_HAMMING_THRESHOLD {
        threshold
    } else {
        (threshold + ((threshold as f32 * 0.6).round() as u32).max(4)).min(64)
    };
    let d_hard_no_ts = (threshold + 2).min(64);

    let prepared: Vec<PreparedBank> = entries.iter().map(|e| prepare_bank(&e.1)).collect();

    let mut pair_cache: HashMap<u64, RotationMatchResult> = HashMap::new();
    let mut edges: Vec<(u32, usize, usize)> = Vec::new();

    for i in 0..n {
        for j in (i + 1)..n {
            let res = if shares_virtual_copy_lineage(entries[i].0, entries[j].0) {
                RotationMatchResult {
                    dist: 0,
                    visual_dist: 0,
                    best_delta_deg: 0,
                    chroma_dist: 0.0,
                    is_duplicate: true,
                }
            } else {
                match_prepared_banks(
                    &prepared[i],
                    &prepared[j],
                    entries[i].2,
                    entries[j].2,
                    allow_temporal_boost,
                    limits,
                )
            };
            if res.dist <= d_hard_ts {
                pair_cache.insert(pair_key(i, j), res);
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
        let list_a = &clusters[ci];
        let list_b = &clusters[cj];

        // Determine if all members in union have valid EXIF timestamps
        let mut all_have_ts = true;
        let mut min_ts = i64::MAX;
        let mut max_ts = i64::MIN;
        for &m in list_a.iter().chain(list_b.iter()) {
            match entries[m].2 {
                Some(ts) if ts > 0 => {
                    min_ts = min_ts.min(ts);
                    max_ts = max_ts.max(ts);
                }
                _ => {
                    all_have_ts = false;
                }
            }
        }

        // Cross-cluster pairwise checks: D_hard + average linkage + duplicate detection
        let d_hard = if all_have_ts { d_hard_ts } else { d_hard_no_ts };
        let mut cross_sum = 0u64;
        let mut cross_cnt = 0u64;
        let mut all_cross_dups = true;
        let mut can_merge = true;

        'cross: for &a in list_a {
            for &b in list_b {
                match pair_cache.get(&pair_key(a, b)) {
                    Some(m) if m.dist <= d_hard => {
                        cross_sum += m.dist as u64;
                        cross_cnt += 1;
                        if !m.is_duplicate {
                            all_cross_dups = false;
                        }
                    }
                    _ => {
                        can_merge = false;
                        break 'cross;
                    }
                }
            }
        }
        if !can_merge {
            continue;
        }

        // Temporal span guard for burst merges (never blocks exact duplicates!)
        if all_have_ts && !all_cross_dups && (max_ts - min_ts) > limits.max_burst_span_ms {
            continue;
        }

        // Average cross-linkage (UPGMA) gate
        if cross_cnt > 0 && cross_sum > (threshold as u64) * cross_cnt {
            continue;
        }

        // Medoid Anchor gate: union must have at least one anchor photo within (threshold + 1) of every member
        let anchor_limit = (threshold + 1).min(64);
        let union_len = list_a.len() + list_b.len();
        if union_len > 2 {
            let mut has_anchor = false;
            for &cand in list_a.iter().chain(list_b.iter()) {
                let mut ok = true;
                for &other in list_a.iter().chain(list_b.iter()) {
                    if cand == other {
                        continue;
                    }
                    let d = pair_cache
                        .get(&pair_key(cand, other))
                        .map(|m| m.dist)
                        .unwrap_or(64);
                    if d > anchor_limit {
                        ok = false;
                        break;
                    }
                }
                if ok {
                    has_anchor = true;
                    break;
                }
            }
            if !has_anchor {
                continue;
            }
        }

        let (dst, src) = (ci.min(cj), ci.max(cj));
        let moved = std::mem::take(&mut clusters[src]);
        for &m in &moved {
            cluster_of[m] = dst;
        }
        clusters[dst].extend(moved);
    }

    let mut groups: Vec<DuplicateGroup> = Vec::new();
    for mut indices in clusters.into_iter().filter(|v| v.len() >= 2) {
        indices.sort_unstable();
        let mut group_max = 0u32;
        let mut all_dups = true;
        for a in 0..indices.len() {
            for b in (a + 1)..indices.len() {
                let (lo, hi) = (indices[a], indices[b]);
                let m = pair_cache.get(&pair_key(lo, hi)).copied().unwrap_or_else(|| {
                    match_prepared_banks(
                        &prepared[lo],
                        &prepared[hi],
                        entries[lo].2,
                        entries[hi].2,
                        allow_temporal_boost,
                        limits,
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
            best_photo_id: select_best_photo_id(indices.iter().map(|&i| entries[i].0)),
            similarity_pct: similarity_pct_from_hamming(group_max),
            max_hamming: group_max,
            assessments: Vec::new(),
        });
    }

    finalize_duplicate_groups(&mut groups);
    groups
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{ColorLabel, EditSettings, ExifData, Flag};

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

    fn render_scene(
        w: u32,
        h: u32,
        seed: u32,
        deg: f64,
        pan_x: f64,
        pan_y: f64,
        zoom: f64,
        tint: (f64, f64, f64),
    ) -> Vec<u8> {
        let mut rgb = vec![0u8; (w * h * 3) as usize];
        let cx = (w as f64 - 1.0) * 0.5;
        let cy = (h as f64 - 1.0) * 0.5;
        let rad = deg * std::f64::consts::PI / 180.0;
        let cos_a = rad.cos();
        let sin_a = rad.sin();
        let s = seed as f64;
        let inv_z = 1.0 / zoom.max(0.5);

        for y in 0..h {
            for x in 0..w {
                let dx = (x as f64 - cx) * inv_z + pan_x;
                let dy = (y as f64 - cy) * inv_z + pan_y;
                let sx = (dx * cos_a - dy * sin_a) / (w as f64 * 0.5);
                let sy = (dx * sin_a + dy * cos_a) / (h as f64 * 0.5);

                let horizon = 0.12 * (sx * 2.1 + s * 1.3).sin() + 0.05 * s.cos();
                let is_sky = sy < horizon;
                let base = if is_sky {
                    185.0 - (sy + 1.0) * 35.0
                } else {
                    70.0 + (sy - horizon) * 65.0
                };
                let ridge = 42.0 * ((sx * 3.4 + s * 2.7).sin() * (sy * 2.9 + s * 1.9).cos());
                let tower = if (sx - (0.35 * (s * 1.7).sin())).abs() < 0.22
                    && sy > -0.55
                    && sy < 0.45
                {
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
    fn rotated_shifted_and_zoomed_retakes_cluster_reliably() {
        let base = render_scene(120, 80, 1, 0.0, 0.0, 0.0, 1.0, (1.0, 0.96, 0.92));
        let fp0 = compute_rotation_fingerprint_interleaved(&base, 120, 80, 3);

        for deg in [-11.5, -8.0, -5.0, -3.5, 4.0, 6.5, 9.5, 11.5] {
            let rot = render_scene(120, 80, 1, deg, 0.0, 0.0, 1.0, (1.0, 0.96, 0.92));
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

        // Combined 7° tilt + 8% handheld pan shift (10px on 120px) + 6% micro-zoom
        let tilted_panned = render_scene(120, 80, 1, 7.0, 9.5, -5.5, 1.06, (1.0, 0.96, 0.92));
        let fp_tp = compute_rotation_fingerprint_interleaved(&tilted_panned, 120, 80, 3);
        let m_tp = rotation_fingerprint_distance(&fp0, &fp_tp, None, None, false);
        assert!(
            m_tp.dist <= 10,
            "Expected 7° tilt + 8% pan + 6% zoom retake to match within Balanced(10), got dist={}",
            m_tp.dist
        );
        assert!(!m_tp.is_duplicate, "Shifted/tilted retake must classify as burst, not duplicate");
    }

    #[test]
    fn unrelated_scenes_different_chroma_and_low_entropy_produce_zero_false_positives() {
        let scene_a = render_scene(120, 80, 1, 0.0, 0.0, 0.0, 1.0, (1.0, 0.95, 0.90));
        let scene_b = render_scene(120, 80, 7, 5.0, 0.0, 0.0, 1.0, (0.92, 0.98, 1.0));
        let scene_c = render_scene(120, 80, 19, -7.0, 0.0, 0.0, 1.0, (1.0, 0.90, 0.85));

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

        let warm = render_scene(120, 80, 1, 0.0, 0.0, 0.0, 1.0, (1.35, 0.88, 0.40));
        let cool = render_scene(120, 80, 1, 3.0, 0.0, 0.0, 1.0, (0.45, 0.82, 1.35));
        let fp_warm = compute_rotation_fingerprint_interleaved(&warm, 120, 80, 3);
        let fp_cool = compute_rotation_fingerprint_interleaved(&cool, 120, 80, 3);
        assert_eq!(
            rotation_fingerprint_distance(&fp_warm, &fp_cool, None, None, false).dist,
            64,
            "Radial & spatial chroma veto must reject warm-vs-cool scenes"
        );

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
    fn clusters_rotated_burst_blocks_cross_day_burst_and_roundtrips_sqlite_v3_codec() {
        let p0 = make_photo_record("p0", Some("2026-06-01T10:00:00Z"));
        let p1 = make_photo_record("p1", Some("2026-06-01T10:00:04Z"));
        let p2 = make_photo_record("p2", Some("2026-06-01T10:00:08Z"));
        let p_next_day = make_photo_record("p_next_day", Some("2026-06-03T10:00:00Z"));

        let img0 = render_scene(120, 80, 3, 0.0, 0.0, 0.0, 1.0, (1.0, 0.98, 0.94));
        let img1 = render_scene(120, 80, 3, 7.5, 6.0, -3.0, 1.04, (1.0, 0.98, 0.94));
        let img2 = render_scene(120, 80, 14, 0.0, 0.0, 0.0, 1.0, (0.90, 1.0, 0.95));
        let img_other_day = render_scene(120, 80, 3, -5.0, -6.0, 4.0, 0.97, (1.0, 0.98, 0.94));

        let fp0 = compute_rotation_fingerprint_interleaved(&img0, 120, 80, 3);
        let fp1 = compute_rotation_fingerprint_interleaved(&img1, 120, 80, 3);
        let fp2 = compute_rotation_fingerprint_interleaved(&img2, 120, 80, 3);
        let fp_other_day = compute_rotation_fingerprint_interleaved(&img_other_day, 120, 80, 3);

        // v3 Codec round-trip
        let legacy_hash = 0x0123_4567_89ab_cdef_u64;
        let encoded = encode_cached_dhash_v3(legacy_hash, &fp1);
        assert!(encoded.contains(CACHE_DHASH_V3_MARKER));
        let (dec_legacy, dec_fp) = decode_cached_dhash_v3(&encoded);
        assert_eq!(dec_legacy, Some(legacy_hash));
        assert_eq!(dec_fp, Some(fp1));

        // Legacy 16-hex and old ;v2; rows keep legacy prefix readable and return None for v3 fp
        let (old_legacy, old_fp) = decode_cached_dhash_v3("0123456789abcdef");
        assert_eq!(old_legacy, Some(legacy_hash));
        assert_eq!(old_fp, None);
        let (v2_legacy, v2_fp) = decode_cached_dhash_v3("0123456789abcdef;v2;deadbeef");
        assert_eq!(v2_legacy, Some(legacy_hash));
        assert_eq!(v2_fp, None);

        let entries = vec![
            (&p0, fp0, parse_capture_timestamp_ms(p0.captured_at.as_deref())),
            (&p1, fp1, parse_capture_timestamp_ms(p1.captured_at.as_deref())),
            (&p2, fp2, parse_capture_timestamp_ms(p2.captured_at.as_deref())),
            // Reframed shot of the same scene 2 days later must NOT merge as a burst!
            (
                &p_next_day,
                fp_other_day,
                parse_capture_timestamp_ms(p_next_day.captured_at.as_deref()),
            ),
        ];
        let groups = cluster_rotation_fingerprints(&entries, 10);
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0].kind, DuplicateGroupKind::Burst);
        assert_eq!(groups[0].photo_ids, vec!["p0".to_string(), "p1".to_string()]);
    }
}
