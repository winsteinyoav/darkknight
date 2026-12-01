//! Pure-Rust Sobel + orientation-histogram horizon and vertical-architecture tilt detector.
//!
//! Ported from DarkKnight's TypeScript auto-straighten engine (`src/engine/autoStraighten.ts`)
//! with 0.1° histogram resolution (`[-15.0°, +15.0°]`, 301 bins), 3-tap histogram smoothing,
//! parabolic sub-bin peak refinement, and confidence + deadband gating.

use image::imageops::FilterType;
use image::DynamicImage;

use crate::sdk::reports::AutoStraightenResult;

const MAX_ANALYSIS_EDGE: u32 = 320;
const MIN_ANGLE_DEG: f64 = -15.0;
const MAX_ANGLE_DEG: f64 = 15.0;
const BIN_STEP_DEG: f64 = 0.1;
const BIN_COUNT: usize = 301;
const EDGE_MAG_THRESHOLD: f32 = 0.06;
const MIN_STRONG_EDGES: usize = 8;
const PEAK_WINDOW_HALF_BINS: usize = 10; // ±1.0° at 0.1°/bin
const MIN_CONFIDENCE: f32 = 0.15;
const MIN_CORRECTION_DEG: f32 = 0.25;
const INV_255: f32 = 1.0 / 255.0;
const INV_8: f32 = 0.125;

/// Wraps an angle in degrees modulo `90°` into `[-45°, +45°)`, folding both near-horizontal
/// horizons and near-vertical architectural lines onto the same tilt axis.
#[inline]
pub fn normalize_mod90_deg(raw_deg: f64) -> f64 {
    if !raw_deg.is_finite() {
        return 0.0;
    }
    (raw_deg + 45.0).rem_euclid(90.0) - 45.0
}

/// Extracts a downscaled (`max_edge <= 320`) Rec.709 luminance plane in `[0.0, 1.0]`.
fn extract_luma_plane(img: &DynamicImage) -> Option<(Vec<f32>, usize, usize)> {
    let (w, h) = (img.width(), img.height());
    if w < 3 || h < 3 {
        return None;
    }
    let rgb = if w.max(h) > MAX_ANALYSIS_EDGE {
        img.resize(MAX_ANALYSIS_EDGE, MAX_ANALYSIS_EDGE, FilterType::Triangle)
            .to_rgb8()
    } else {
        img.to_rgb8()
    };
    let (gw, gh) = (rgb.width() as usize, rgb.height() as usize);
    if gw < 3 || gh < 3 {
        return None;
    }
    let raw = rgb.as_raw();
    let mut luma = Vec::with_capacity(gw * gh);
    for px in raw.chunks_exact(3) {
        let y = (0.2126 * f32::from(px[0]) + 0.7152 * f32::from(px[1]) + 0.0722 * f32::from(px[2]))
            * INV_255;
        luma.push(y);
    }
    Some((luma, gw, gh))
}

/// Separable 5-tap isotropic Gaussian pre-filter (`[1, 4, 6, 4, 1] / 16`) that suppresses
/// pixel-level sensor noise and staircase aliasing while preserving exact edge angles.
fn gaussian5_luma(src: &[f32], w: usize, h: usize) -> Vec<f32> {
    let mut tmp = vec![0.0_f32; w * h];
    let max_x = w - 1;
    let max_y = h - 1;

    for y in 0..h {
        let row = y * w;
        for x in 0..w {
            let xm2 = x.saturating_sub(2);
            let xm1 = x.saturating_sub(1);
            let xp1 = (x + 1).min(max_x);
            let xp2 = (x + 2).min(max_x);
            tmp[row + x] = (src[row + xm2]
                + 4.0 * src[row + xm1]
                + 6.0 * src[row + x]
                + 4.0 * src[row + xp1]
                + src[row + xp2])
                * 0.0625;
        }
    }

    let mut dst = vec![0.0_f32; w * h];
    for y in 0..h {
        let ym2 = y.saturating_sub(2) * w;
        let ym1 = y.saturating_sub(1) * w;
        let y0 = y * w;
        let yp1 = (y + 1).min(max_y) * w;
        let yp2 = (y + 2).min(max_y) * w;
        for x in 0..w {
            dst[y0 + x] = (tmp[ym2 + x]
                + 4.0 * tmp[ym1 + x]
                + 6.0 * tmp[y0 + x]
                + 4.0 * tmp[yp1 + x]
                + tmp[yp2 + x])
                * 0.0625;
        }
    }
    dst
}

/// Detects the corrective horizon / vertical-architecture straighten angle (`[-15.0°, +15.0°]`)
/// from an analysis [`DynamicImage`].
///
/// Positive image tilt (clockwise slope downward to the right) yields a negative corrective
/// `angle_deg` matching DarkKnight's `EditSettings::straighten` rotation convention.
/// Level (`|angle_deg| < 0.25°`) or low-confidence (`confidence < 0.15`) images snap to `0.0°`.
pub fn detect_auto_straighten_angle(img: &DynamicImage) -> AutoStraightenResult {
    let Some((raw_luma, gw, gh)) = extract_luma_plane(img) else {
        return AutoStraightenResult::default();
    };
    let luma = gaussian5_luma(&raw_luma, gw, gh);

    let mut hist = [0.0_f64; BIN_COUNT];
    let mut total_edge_weight = 0.0_f64;
    let mut strong_edge_count = 0usize;

    for y in 1..(gh - 1) {
        let row_prev = (y - 1) * gw;
        let row_curr = y * gw;
        let row_next = (y + 1) * gw;

        for x in 1..(gw - 1) {
            let tl = luma[row_prev + x - 1];
            let tm = luma[row_prev + x];
            let tr = luma[row_prev + x + 1];
            let ml = luma[row_curr + x - 1];
            let mr = luma[row_curr + x + 1];
            let bl = luma[row_next + x - 1];
            let bm = luma[row_next + x];
            let br = luma[row_next + x + 1];

            let gx = ((tr - tl) + 2.0 * (mr - ml) + (br - bl)) * INV_8;
            let gy = ((bl - tl) + 2.0 * (bm - tm) + (br - tr)) * INV_8;
            let mag = gx.hypot(gy);
            if mag < EDGE_MAG_THRESHOLD {
                continue;
            }

            let weight = f64::from(mag);
            total_edge_weight += weight;
            strong_edge_count += 1;

            // Edge tangent vector is (-gy, gx); fold both horizons (0°) and verticals (90°) mod 90°.
            let tangent_deg = f64::from(gx).atan2(-f64::from(gy)).to_degrees();
            let mod90 = normalize_mod90_deg(tangent_deg);
            if (MIN_ANGLE_DEG..=MAX_ANGLE_DEG).contains(&mod90) {
                let bin_f = (mod90 - MIN_ANGLE_DEG) / BIN_STEP_DEG;
                let b0 = bin_f.floor() as usize;
                let frac = bin_f - b0 as f64;
                if b0 < BIN_COUNT {
                    hist[b0] += weight * (1.0 - frac);
                }
                if b0 + 1 < BIN_COUNT {
                    hist[b0 + 1] += weight * frac;
                }
            }
        }
    }

    if strong_edge_count < MIN_STRONG_EDGES || total_edge_weight <= 1e-6 {
        return AutoStraightenResult {
            angle_deg: 0.0,
            confidence: 0.0,
            strong_edge_count,
            applied: false,
        };
    }

    // 3-tap histogram smoothing [1, 2, 1] / 4 + dominant peak search.
    let mut smooth = [0.0_f64; BIN_COUNT];
    let mut peak_idx = 0usize;
    let mut peak_val = 0.0_f64;
    let mut smooth_sum = 0.0_f64;

    for (i, slot) in smooth.iter_mut().enumerate() {
        let prev = if i > 0 { hist[i - 1] } else { hist[0] };
        let curr = hist[i];
        let next = if i + 1 < BIN_COUNT {
            hist[i + 1]
        } else {
            hist[BIN_COUNT - 1]
        };
        let val = (prev + 2.0 * curr + next) * 0.25;
        *slot = val;
        smooth_sum += val;
        if val > peak_val {
            peak_val = val;
            peak_idx = i;
        }
    }

    if peak_val <= 1e-6 || smooth_sum <= 1e-6 {
        return AutoStraightenResult {
            angle_deg: 0.0,
            confidence: 0.0,
            strong_edge_count,
            applied: false,
        };
    }

    // Confidence combines energy share within ±1.0° of peak and peak prominence vs mean bin energy.
    let win_lo = peak_idx.saturating_sub(PEAK_WINDOW_HALF_BINS);
    let win_hi = (peak_idx + PEAK_WINDOW_HALF_BINS).min(BIN_COUNT - 1);
    let peak_window_sum: f64 = smooth[win_lo..=win_hi].iter().sum();
    let window_share = (peak_window_sum / total_edge_weight).clamp(0.0, 1.0);
    let mean_energy = (smooth_sum / BIN_COUNT as f64).max(1e-9);
    let prominence_ratio = (peak_val / mean_energy).max(1.0);
    let prominence = ((prominence_ratio - 1.0) / (prominence_ratio + 5.0)).clamp(0.0, 1.0);
    let confidence = (window_share * prominence).sqrt().clamp(0.0, 1.0) as f32;

    // Parabolic sub-bin peak refinement.
    let mut refined_bin = peak_idx as f64;
    if peak_idx > 0 && peak_idx + 1 < BIN_COUNT {
        let y_l = smooth[peak_idx - 1];
        let y_c = smooth[peak_idx];
        let y_r = smooth[peak_idx + 1];
        let denom = y_l - 2.0 * y_c + y_r;
        if denom.abs() > 1e-9 {
            let delta = (0.5 * (y_l - y_r) / denom).clamp(-0.5, 0.5);
            refined_bin += delta;
        }
    }

    let tilt_deg = MIN_ANGLE_DEG + refined_bin * BIN_STEP_DEG;
    let raw_corrective = (-tilt_deg).clamp(MIN_ANGLE_DEG, MAX_ANGLE_DEG) as f32;
    let angle_deg = if confidence < MIN_CONFIDENCE || raw_corrective.abs() < MIN_CORRECTION_DEG {
        0.0
    } else {
        raw_corrective
    };

    AutoStraightenResult {
        angle_deg,
        confidence,
        strong_edge_count,
        applied: false,
    }
}
