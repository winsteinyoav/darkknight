use image::{ImageBuffer, Rgb, RgbImage};
use rayon::prelude::*;

use super::color_matrix::{
    apply_matrix_3x3, apply_matrix_3x3_unclamped, linear_to_srgb_u16, linear_to_srgb_u8,
    srgb16_lut, srgb_lut, IDENTITY_3X3,
};

/// Pre-WB sensor saturation threshold at which a channel is treated as hard-clipped.
pub const RAW_CLIP_THRESHOLD: f32 = 0.985;

/// Pre-WB sensor level at which smooth chromatic convergence toward neutral white begins.
/// Using `[0.92, 0.985]` ensures any channel clipped at `>= 0.985` (e.g., Green at `0.99` on
/// sunlit clouds) reaches `t = 1.0` and reconstructs exact neutral white with zero magenta cast.
pub const RAW_RECOVERY_START: f32 = 0.92;

#[inline]
fn smoothstep(edge0: f32, edge1: f32, x: f32) -> f32 {
    let denom = edge1 - edge0;
    if denom.abs() < 1e-6 {
        return if x >= edge1 { 1.0 } else { 0.0 };
    }
    let t = ((x - edge0) / denom).clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

#[inline]
fn mix(a: f32, b: f32, t: f32) -> f32 {
    a + (b - a) * t
}

/// Normalizes 4-channel white balance coefficients so that Green (`wb_coeffs[1]`) equals `1.0`.
/// Falls back to `[1.0, 1.0, 1.0, 1.0]` when coefficients are missing, zero, negative, or non-finite.
pub fn normalize_wb_coeffs(wb_coeffs: [f32; 4]) -> [f32; 4] {
    let g_valid = wb_coeffs[1].is_finite() && wb_coeffs[1] > 0.0;
    let r_valid = wb_coeffs[0].is_finite() && wb_coeffs[0] > 0.0;
    let b_valid = wb_coeffs[2].is_finite() && wb_coeffs[2] > 0.0;

    if !g_valid || (!r_valid && !b_valid) {
        return [1.0, 1.0, 1.0, 1.0];
    }

    let g = wb_coeffs[1];
    let mut out = [1.0_f32; 4];
    for c in 0..4 {
        if wb_coeffs[c].is_finite() && wb_coeffs[c] > 0.0 {
            out[c] = wb_coeffs[c] / g;
        }
    }
    out
}

/// Pre-WB Channel-Ratio Highlight Magenta Recovery for a single linear camera RGB pixel.
///
/// 1. Tracks the unclipped sensor peak `max_raw = max(r_cam, g_cam, b_cam)` BEFORE white balance.
/// 2. Multiplies by green-normalized WB `[wb_r, 1.0, wb_b]` without upper clamping.
/// 3. For `max_raw > 0.92`:
///    - **Case A** (all 3 raw channels `>= 0.985`): outputs neutral `(wb_ceiling, wb_ceiling, wb_ceiling)`.
///    - **Case B** (1 or 2 channels approaching/at saturation, e.g. Green clips first on sunlit sky):
///      computes `t = smoothstep(0.92, 0.985, max_raw)` and blends `rgb_wb` smoothly toward
///      neutral target luminance `l_target = min(max(r_wb, g_wb, b_wb), max(wb_r, wb_g, wb_b))`
///      by `t * t`, eliminating pink/magenta highlight skew (`|R - G| <= 2/255`, `|B - G| <= 2/255`).
#[inline]
pub fn recover_highlight_pixel(cam_rgb: [f32; 3], wb_norm: [f32; 4]) -> [f32; 3] {
    let r_cam = if cam_rgb[0].is_finite() {
        cam_rgb[0].max(0.0)
    } else {
        0.0
    };
    let g_cam = if cam_rgb[1].is_finite() {
        cam_rgb[1].max(0.0)
    } else {
        0.0
    };
    let b_cam = if cam_rgb[2].is_finite() {
        cam_rgb[2].max(0.0)
    } else {
        0.0
    };

    let max_raw = r_cam.max(g_cam).max(b_cam);
    let wb_r = wb_norm[0];
    let wb_g = wb_norm[1];
    let wb_b = wb_norm[2];

    let r_wb = r_cam * wb_r;
    let g_wb = g_cam * wb_g;
    let b_wb = b_cam * wb_b;

    if max_raw <= RAW_RECOVERY_START {
        return [r_wb, g_wb, b_wb];
    }

    if r_cam >= RAW_CLIP_THRESHOLD && g_cam >= RAW_CLIP_THRESHOLD && b_cam >= RAW_CLIP_THRESHOLD {
        // Use the continuous upper WB ceiling (matching Case B's `l_target` up to `wb_max`)
        // so `cam_rgb ∈ [0.90..1.00]` is strictly monotonic with zero dark-hole cliff!
        let wb_max = wb_r.max(wb_g).max(wb_b);
        let wb_ceiling = r_wb.max(g_wb).max(b_wb).min(wb_max);
        return [wb_ceiling, wb_ceiling, wb_ceiling];
    }

    let t = smoothstep(RAW_RECOVERY_START, RAW_CLIP_THRESHOLD, max_raw);
    let t2 = t * t;
    let wb_max = wb_r.max(wb_g).max(wb_b);
    let l_target = r_wb.max(g_wb).max(b_wb).min(wb_max);

    [
        mix(r_wb, l_target, t2),
        mix(g_wb, l_target, t2),
        mix(b_wb, l_target, t2),
    ]
}

/// Applies green-normalized white balance and Pre-WB Channel-Ratio Highlight Magenta Recovery
/// in-place over a flat linear camera RGB buffer.
pub fn apply_wb_and_highlight_recovery_in_place(pixels: &mut [[f32; 3]], wb_coeffs: [f32; 4]) {
    let wb = normalize_wb_coeffs(wb_coeffs);
    for px in pixels.iter_mut() {
        *px = recover_highlight_pixel(*px, wb);
    }
}

/// Converts multi-channel linear RAW samples (`cpp >= 3`, e.g., linear DNG / sRAW) in parallel
/// with Pre-WB Highlight Recovery, 3×3 Color Matrix, and 4096-entry sRGB LUT.
#[allow(clippy::too_many_arguments)]
pub(crate) fn convert_linear_rgb_samples(
    samples: &[f32],
    w: usize,
    h: usize,
    cpp: usize,
    bl: [f32; 4],
    wl: [f32; 4],
    wb_coeffs: [f32; 4],
    cam_to_srgb: [[f32; 3]; 3],
) -> Result<RgbImage, String> {
    let expected = (w > 0 && h > 0 && cpp >= 3)
        .then(|| w.checked_mul(h).and_then(|n| n.checked_mul(cpp)))
        .flatten()
        .ok_or("Invalid multi-channel RAW image layout")?;
    if samples.len() < expected {
        return Err(format!(
            "RAW RGB buffer too short: expected {}, got {}",
            expected,
            samples.len()
        ));
    }
    let (wb, lut, use_mat) = (
        normalize_wb_coeffs(wb_coeffs),
        srgb_lut(),
        cam_to_srgb != IDENTITY_3X3,
    );
    let inv = [0, 1, 2].map(|c| {
        let span = wl[c] - bl[c];
        if span.is_finite() && span > 1e-6 {
            1.0 / span
        } else {
            0.0
        }
    });
    let mut bytes = vec![0u8; w * h * 3];
    bytes
        .par_chunks_mut(w * 3)
        .enumerate()
        .for_each(|(y, out)| {
            for x in 0..w {
                let base = (y * w + x) * cpp;
                let cam = [0, 1, 2].map(|c| {
                    let v = samples[base + c];
                    if v.is_finite() {
                        ((v - bl[c]) * inv[c]).max(0.0)
                    } else {
                        0.0
                    }
                });
                let mut lin = recover_highlight_pixel(cam, wb);
                if use_mat {
                    lin = apply_matrix_3x3(&cam_to_srgb, lin);
                }
                let o = x * 3;
                out[o] = linear_to_srgb_u8(lut, lin[0]);
                out[o + 1] = linear_to_srgb_u8(lut, lin[1]);
                out[o + 2] = linear_to_srgb_u8(lut, lin[2]);
            }
        });
    RgbImage::from_raw(w as u32, h as u32, bytes)
        .ok_or_else(|| "Linear RGB RAW buffer error".to_string())
}

/// Full 16-bit variant of `convert_linear_rgb_samples` preserving 65,536 tonal levels per channel.
#[allow(clippy::too_many_arguments)]
pub(crate) fn convert_linear_rgb_samples_rgb16(
    samples: &[f32],
    w: usize,
    h: usize,
    cpp: usize,
    bl: [f32; 4],
    wl: [f32; 4],
    wb_coeffs: [f32; 4],
    cam_to_srgb: [[f32; 3]; 3],
) -> Result<ImageBuffer<Rgb<u16>, Vec<u16>>, String> {
    let expected = (w > 0 && h > 0 && cpp >= 3)
        .then(|| w.checked_mul(h).and_then(|n| n.checked_mul(cpp)))
        .flatten()
        .ok_or("Invalid multi-channel RAW image layout")?;
    if samples.len() < expected {
        return Err(format!(
            "RAW RGB buffer too short: expected {}, got {}",
            expected,
            samples.len()
        ));
    }
    let (wb, lut16, use_mat) = (
        normalize_wb_coeffs(wb_coeffs),
        srgb16_lut(),
        cam_to_srgb != IDENTITY_3X3,
    );
    let inv = [0, 1, 2].map(|c| {
        let span = wl[c] - bl[c];
        if span.is_finite() && span > 1e-6 {
            1.0 / span
        } else {
            0.0
        }
    });
    let mut out16 = vec![0u16; w * h * 3];
    out16
        .par_chunks_mut(w * 3)
        .enumerate()
        .for_each(|(y, out)| {
            for x in 0..w {
                let base = (y * w + x) * cpp;
                let cam = [0, 1, 2].map(|c| {
                    let v = samples[base + c];
                    if v.is_finite() {
                        ((v - bl[c]) * inv[c]).max(0.0)
                    } else {
                        0.0
                    }
                });
                let mut lin = recover_highlight_pixel(cam, wb);
                if use_mat {
                    lin = apply_matrix_3x3(&cam_to_srgb, lin);
                }
                let o = x * 3;
                out[o] = linear_to_srgb_u16(lut16, lin[0]);
                out[o + 1] = linear_to_srgb_u16(lut16, lin[1]);
                out[o + 2] = linear_to_srgb_u16(lut16, lin[2]);
            }
        });
    ImageBuffer::<Rgb<u16>, Vec<u16>>::from_raw(w as u32, h as u32, out16)
        .ok_or_else(|| "Linear RGB16 RAW buffer error".to_string())
}

/// Unclamped linear `f32` variant of `convert_linear_rgb_samples` preserving true `> 1.0` sensor
/// highlight headroom (no upper `[0, 1]` clamp and no sRGB gamma baking).
#[allow(clippy::too_many_arguments)]
pub(crate) fn convert_linear_rgb_samples_f32_linear(
    samples: &[f32],
    w: usize,
    h: usize,
    cpp: usize,
    bl: [f32; 4],
    wl: [f32; 4],
    wb_coeffs: [f32; 4],
    cam_to_srgb: [[f32; 3]; 3],
) -> Result<Vec<f32>, String> {
    let expected = (w > 0 && h > 0 && cpp >= 3)
        .then(|| w.checked_mul(h).and_then(|n| n.checked_mul(cpp)))
        .flatten()
        .ok_or("Invalid multi-channel RAW image layout")?;
    if samples.len() < expected {
        return Err(format!(
            "RAW RGB buffer too short: expected {}, got {}",
            expected,
            samples.len()
        ));
    }
    let (wb, use_mat) = (normalize_wb_coeffs(wb_coeffs), cam_to_srgb != IDENTITY_3X3);
    let inv = [0, 1, 2].map(|c| {
        let span = wl[c] - bl[c];
        if span.is_finite() && span > 1e-6 {
            1.0 / span
        } else {
            0.0
        }
    });
    let mut out_f32 = vec![0.0_f32; w * h * 3];
    out_f32
        .par_chunks_mut(w * 3)
        .enumerate()
        .for_each(|(y, out)| {
            for x in 0..w {
                let base = (y * w + x) * cpp;
                let cam = [0, 1, 2].map(|c| {
                    let v = samples[base + c];
                    if v.is_finite() {
                        ((v - bl[c]) * inv[c]).max(0.0)
                    } else {
                        0.0
                    }
                });
                let mut lin = recover_highlight_pixel(cam, wb);
                if use_mat {
                    lin = apply_matrix_3x3_unclamped(&cam_to_srgb, lin);
                }
                let o = x * 3;
                out[o] = lin[0];
                out[o + 1] = lin[1];
                out[o + 2] = lin[2];
            }
        });
    Ok(out_f32)
}
