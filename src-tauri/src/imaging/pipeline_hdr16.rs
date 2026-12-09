use image::{DynamicImage, ImageBuffer, Rgb};
use rayon::prelude::*;

use crate::imaging::color_math::{
    apply_color_stages_clamped, apply_color_stages_linear_clamped, apply_linear_stage_b_to_srgb,
    apply_post_linear_srgb_stages, build_parametric_curve_lut, SplitTonePrecomp, StageBV2Precomp,
};
use crate::imaging::dehaze_dcp;
use crate::imaging::denoise::apply_denoise_f32_with_settings;
use crate::imaging::geometry::{
    apply_geometry_owned, compute_inscribed_straighten_scale, perspective_rgb16,
    warp_perspective_uv,
};
use crate::imaging::halation;
use crate::imaging::hdr_raw::{crop_f32_rgb, orient_f32_rgb};
use crate::imaging::lens_hdr;
use crate::imaging::lut3d::{apply_lut3d_pixel, resolve_active_lut3d};
use crate::imaging::masks;
use crate::imaging::mastery::{
    apply_spots_in_place_f32, build_point_curve_luts, CalibrationPrecomp,
};
use crate::imaging::pipeline::{
    apply_grain_px, apply_texture_px, apply_vignette_px, grain_cell_size_px, sharpness_radius_px,
    spatial_radius_px, texture_radii_px,
};
use crate::models::EditSettings;

const INV_65535: f32 = 1.0 / 65_535.0;

#[inline]
fn to_u16(v: f32) -> u16 {
    (v.clamp(0.0, 1.0) * 65_535.0).round() as u16
}

#[inline]
fn sample_cross_blur_f32(
    src: &[f32],
    row: usize,
    row_up: usize,
    row_dn: usize,
    i: usize,
    il: usize,
    ir: usize,
) -> (f32, f32, f32) {
    let br = 0.25 * (src[row + il] + src[row + ir] + src[row_up + i] + src[row_dn + i]);
    let bg =
        0.25 * (src[row + il + 1] + src[row + ir + 1] + src[row_up + i + 1] + src[row_dn + i + 1]);
    let bb =
        0.25 * (src[row + il + 2] + src[row + ir + 2] + src[row_up + i + 2] + src[row_dn + i + 2]);
    (br, bg, bb)
}

#[inline]
fn sample_cross_blur_5tap_f32(
    src: &[f32],
    row: usize,
    row_up: usize,
    row_dn: usize,
    i: usize,
    il: usize,
    ir: usize,
) -> (f32, f32, f32) {
    const INV_6: f32 = 1.0 / 6.0;
    let br =
        (2.0 * src[row + i] + src[row + il] + src[row + ir] + src[row_up + i] + src[row_dn + i])
            * INV_6;
    let bg = (2.0 * src[row + i + 1]
        + src[row + il + 1]
        + src[row + ir + 1]
        + src[row_up + i + 1]
        + src[row_dn + i + 1])
        * INV_6;
    let bb = (2.0 * src[row + i + 2]
        + src[row + il + 2]
        + src[row + ir + 2]
        + src[row_up + i + 2]
        + src[row_dn + i + 2])
        * INV_6;
    (br, bg, bb)
}

#[inline]
fn has_rgb16_pixel_stages(e: &EditSettings, include_lens: bool) -> bool {
    (include_lens && e.has_lens_edits())
        || e.has_camera_profile_edit()
        || e.has_basic_edits()
        || e.has_calibration_edits()
        || e.has_curve_edits()
        || e.has_point_curve_edits()
        || e.has_hsl_edits()
        || e.bw_enabled
        || e.dehaze != 0.0
        || e.has_effects_edits()
        || e.has_split_toning_edits()
        || e.has_lut3d_edits()
        || e.has_halation_edits()
        || e.has_active_denoise()
        || e.has_detail_edits()
        || e.has_spot_edits()
        || e.has_active_masks()
}

fn apply_denoise_f32(buf: &mut [f32], w: usize, h: usize, e: &EditSettings) {
    apply_denoise_f32_with_settings(buf, w, h, e);
}

/// Unclamped bilinear warp over an interleaved `f32` RGB buffer (preserves `> 1.0` linear RAW headroom!).
fn bilinear_warp_f32<F>(src: &[f32], w: u32, h: u32, map_xy: F) -> Vec<f32>
where
    F: Fn(usize, usize) -> (f64, f64) + Sync,
{
    if w == 0 || h == 0 {
        return Vec::new();
    }
    let (width, height) = (w as usize, h as usize);
    let stride = width * 3;
    let mut dst = vec![0.0_f32; height * stride];
    dst.par_chunks_mut(stride)
        .enumerate()
        .for_each(|(y, dst_row)| {
            for x in 0..width {
                let (sx, sy) = map_xy(x, y);
                let x0 = (sx.floor() as usize).min(width - 1);
                let y0 = (sy.floor() as usize).min(height - 1);
                let x1 = (x0 + 1).min(width - 1);
                let y1 = (y0 + 1).min(height - 1);
                let fx = (sx - x0 as f64) as f32;
                let fy = (sy - y0 as f64) as f32;
                let inv_fx = 1.0 - fx;
                let inv_fy = 1.0 - fy;

                let i00 = y0 * stride + x0 * 3;
                let i10 = y0 * stride + x1 * 3;
                let i01 = y1 * stride + x0 * 3;
                let i11 = y1 * stride + x1 * 3;
                let out_i = x * 3;
                for c in 0..3 {
                    let top = src[i00 + c] * inv_fx + src[i10 + c] * fx;
                    let bot = src[i01 + c] * inv_fx + src[i11 + c] * fx;
                    dst_row[out_i + c] = (top * inv_fy + bot * fy).max(0.0);
                }
            }
        });
    dst
}

/// Applies full Stage A geometry (rotation, flip, straighten, perspective, crop) directly on an
/// unclamped `f32` RGB buffer so `> 1.0` linear RAW highlight headroom survives geometry edits.
fn apply_geometry_f32(
    buf: Vec<f32>,
    w: u32,
    h: u32,
    clamped: &EditSettings,
) -> (Vec<f32>, u32, u32) {
    if !clamped.has_geometry_edits() || w == 0 || h == 0 {
        return (buf, w, h);
    }
    let (mut cur, mut cw, mut ch) = match clamped.rotation {
        90 => orient_f32_rgb(buf, w, h, rawler::Orientation::Rotate90),
        180 => orient_f32_rgb(buf, w, h, rawler::Orientation::Rotate180),
        270 => orient_f32_rgb(buf, w, h, rawler::Orientation::Rotate270),
        _ => (buf, w, h),
    };
    if clamped.flip_h {
        (cur, cw, ch) = orient_f32_rgb(cur, cw, ch, rawler::Orientation::HorizontalFlip);
    }
    if clamped.flip_v {
        (cur, cw, ch) = orient_f32_rgb(cur, cw, ch, rawler::Orientation::VerticalFlip);
    }
    if clamped.straighten != 0.0 {
        let rad = clamped.straighten * std::f64::consts::PI / 180.0;
        let inv_scale = 1.0 / compute_inscribed_straighten_scale(cw, ch, clamped.straighten);
        let (cos_a, sin_a) = (rad.cos(), rad.sin());
        let (half_w, half_h) = ((cw as f64) * 0.5, (ch as f64) * 0.5);
        let (max_x, max_y) = ((cw - 1) as f64, (ch - 1) as f64);
        cur = bilinear_warp_f32(&cur, cw, ch, |x, y| {
            let dx = (x as f64 + 0.5) - half_w;
            let dy = (y as f64 + 0.5) - half_h;
            let sx = ((dx * cos_a + dy * sin_a) * inv_scale + half_w - 0.5).clamp(0.0, max_x);
            let sy = ((-dx * sin_a + dy * cos_a) * inv_scale + half_h - 0.5).clamp(0.0, max_y);
            (sx, sy)
        });
    }
    if clamped.has_perspective_edits() {
        let (w_f, h_f) = (cw as f64, ch as f64);
        let (inv_w, inv_h) = (1.0 / w_f, 1.0 / h_f);
        let (max_x, max_y) = ((cw - 1) as f64, (ch - 1) as f64);
        let (pv, ph) = (clamped.perspective_vertical, clamped.perspective_horizontal);
        cur = bilinear_warp_f32(&cur, cw, ch, |x, y| {
            let u = (x as f64 + 0.5) * inv_w;
            let v = (y as f64 + 0.5) * inv_h;
            let (su, sv) = warp_perspective_uv(u, v, pv, ph);
            (
                (su * w_f - 0.5).clamp(0.0, max_x),
                (sv * h_f - 0.5).clamp(0.0, max_y),
            )
        });
    }
    if clamped.crop_x > 0.0 || clamped.crop_y > 0.0 || clamped.crop_w < 1.0 || clamped.crop_h < 1.0
    {
        let out_w = ((cw as f64) * clamped.crop_w)
            .round()
            .max(1.0)
            .min(cw as f64) as u32;
        let out_h = ((ch as f64) * clamped.crop_h)
            .round()
            .max(1.0)
            .min(ch as f64) as u32;
        let start_x = ((cw as f64) * clamped.crop_x)
            .round()
            .max(0.0)
            .min((cw - out_w) as f64) as u32;
        let start_y = ((ch as f64) * clamped.crop_y)
            .round()
            .max(0.0)
            .min((ch - out_h) as f64) as u32;
        (cur, cw, ch) = crop_f32_rgb(&cur, cw, ch, start_x, start_y, out_w, out_h);
    }
    (cur, cw, ch)
}

/// Shared single-buffer full-`f32` pixel pipeline (zero intermediate `u8`/`u16` round-trips!).
/// Used by `pipeline.rs` (8-bit working buffer + final TPDF dither), `pipeline_hdr16.rs` (16-bit
/// sRGB sources), and `apply_edits_f32_linear*` (unclamped `> 1.0` linear RAW sensor headroom!).
pub(crate) fn run_f32_pipeline_stages(
    buf: &mut Vec<f32>,
    w: usize,
    h: usize,
    e: &EditSettings,
    input_is_linear: bool,
) {
    if w == 0 || h == 0 || buf.len() != w.saturating_mul(h).saturating_mul(3) {
        return;
    }

    let stride = w * 3;
    let (w_max, h_max) = (w - 1, h - 1);
    let (inv_w, inv_h) = (1.0 / (w as f32), 1.0 / (h as f32));

    // Pass 0: Spot Removal (Heal, Clone, Remove, Redeye, Peteye) in full f32 precision
    // For unclamped linear RAW (v2+), defer spots & sRGB lens color until right after Linear Stage B OETF
    // so `> 1.0` sensor highlight headroom survives intact into Stage B!
    let defer_linear_post_oetf = input_is_linear
        && e.process_version >= 2
        && (e.has_spot_edits() || e.lens_vignette.abs() > 1e-4 || e.lens_defringe > 0.0);
    if !input_is_linear && e.has_spot_edits() {
        apply_spots_in_place_f32(buf, w, h, &e.spots);
    }

    // Pass 1 (Stage B/C/D): Linear Stage B (v2+) / Legacy (v1) -> Camera Profile ->
    // Camera Calibration -> Parametric & Point Curves -> HSL -> B&W Mix -> Legacy Dehaze (v1)
    let stage_b_v2 = (e.process_version >= 2)
        .then(|| StageBV2Precomp::from_edits_with_linear_headroom(e, input_is_linear));
    let curve_lut = e.has_curve_edits().then(|| build_parametric_curve_lut(e));
    let cal = e
        .has_calibration_edits()
        .then(|| CalibrationPrecomp::from_edits(e));
    let point_lut = e.has_point_curve_edits().then(|| build_point_curve_luts(e));

    if defer_linear_post_oetf {
        // 1a. Linear Stage B + sRGB OETF on unclamped > 1.0 RAW pixels
        buf.par_chunks_mut(stride).for_each(|row| {
            for px in row.chunks_exact_mut(3) {
                (px[0], px[1], px[2]) =
                    apply_linear_stage_b_to_srgb(px[0], px[1], px[2], e, stage_b_v2.as_ref());
            }
        });
        // 1b. sRGB optical vignette & edge-gated defringe (now safely in [0, 1] sRGB)
        if e.lens_vignette.abs() > 1e-4 || e.lens_defringe > 0.0 {
            lens_hdr::apply_lens_color_only_f32(buf, w, h, e);
        }
        // 1c. Spot Removal in [0, 1] sRGB
        if e.has_spot_edits() {
            apply_spots_in_place_f32(buf, w, h, &e.spots);
        }
        // 1d. Post-OETF Camera Profile -> Vibrance/Sat -> Calibration -> Curves -> HSL -> B&W Mix
        if e.has_camera_profile_edit()
            || e.vibrance != 0.0
            || e.saturation != 0.0
            || e.has_calibration_edits()
            || e.has_curve_edits()
            || e.has_point_curve_edits()
            || e.has_hsl_edits()
            || e.bw_enabled
        {
            buf.par_chunks_mut(stride).for_each(|row| {
                for px in row.chunks_exact_mut(3) {
                    (px[0], px[1], px[2]) = apply_post_linear_srgb_stages(
                        px[0],
                        px[1],
                        px[2],
                        e,
                        curve_lut.as_ref(),
                        cal.as_ref(),
                        point_lut.as_ref(),
                    );
                }
            });
        }
    } else if input_is_linear
        || e.has_camera_profile_edit()
        || e.has_basic_edits()
        || e.has_calibration_edits()
        || e.has_curve_edits()
        || e.has_point_curve_edits()
        || e.has_hsl_edits()
        || e.bw_enabled
        || (e.dehaze != 0.0 && e.process_version <= 1)
    {
        if input_is_linear && e.process_version <= 1 && e.has_spot_edits() {
            apply_spots_in_place_f32(buf, w, h, &e.spots);
        }
        buf.par_chunks_mut(stride).for_each(|row| {
            for px in row.chunks_exact_mut(3) {
                let (r, g, b) = if input_is_linear {
                    apply_color_stages_linear_clamped(
                        px[0],
                        px[1],
                        px[2],
                        e,
                        stage_b_v2.as_ref(),
                        curve_lut.as_ref(),
                        cal.as_ref(),
                        point_lut.as_ref(),
                    )
                } else {
                    apply_color_stages_clamped(
                        px[0],
                        px[1],
                        px[2],
                        e,
                        stage_b_v2.as_ref(),
                        curve_lut.as_ref(),
                        cal.as_ref(),
                        point_lut.as_ref(),
                    )
                };
                px[0] = r;
                px[1] = g;
                px[2] = b;
            }
        });
    }

    // Pass 2.0 (ARCH-050): Spatial Dark Channel Prior Atmospheric Dehaze (v2+, right before Clarity/Texture)
    if e.process_version >= 2 && e.dehaze != 0.0 {
        dehaze_dcp::apply_dcp_dehaze_f32(buf, w, h, e.dehaze as f32);
    }

    // Pass 2a (Stage E): Resolution-Normalized Clarity + Band-Pass Edge-Stopped Texture
    // + Post-Crop Vignette + 3-Way Color Grading + True 3D LUT
    let split = SplitTonePrecomp::from_edits(e);
    let active_lut = resolve_active_lut3d(&e.lut3d);
    let vig = (e.vignette as f32) / 100.0;
    let radius = spatial_radius_px(w, h);
    let (tex_r1, tex_r2) = texture_radii_px(w, h);
    let has_clarity = e.clarity != 0.0;
    let has_texture = e.texture.abs() > 1e-4;
    if has_clarity || has_texture {
        let cl = (e.clarity as f32) / 100.0;
        let tex = e.texture as f32;
        let src: &[f32] = buf;
        let mut dst = vec![0.0_f32; buf.len()];
        dst.par_chunks_mut(stride)
            .enumerate()
            .for_each(|(y, dst_row)| {
                let v = (y as f32 + 0.5) * inv_h;
                let row = y * stride;
                let row_up = y.saturating_sub(radius) * stride;
                let row_dn = (y + radius).min(h_max) * stride;
                let row_u1 = y.saturating_sub(tex_r1) * stride;
                let row_d1 = (y + tex_r1).min(h_max) * stride;
                let row_u2 = y.saturating_sub(tex_r2) * stride;
                let row_d2 = (y + tex_r2).min(h_max) * stride;
                for x in 0..w {
                    let i = x * 3;
                    let (mut r, mut g, mut b) = (src[row + i], src[row + i + 1], src[row + i + 2]);
                    if has_clarity {
                        let il = x.saturating_sub(radius) * 3;
                        let ir = (x + radius).min(w_max) * 3;
                        let (br, bg, bb) =
                            sample_cross_blur_f32(src, row, row_up, row_dn, i, il, ir);
                        let lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
                        let gain = cl * 0.85 * (4.0 * lum * (1.0 - lum));
                        r = (r + (r - br) * gain).clamp(0.0, 1.0);
                        g = (g + (g - bg) * gain).clamp(0.0, 1.0);
                        b = (b + (b - bb) * gain).clamp(0.0, 1.0);
                    }
                    if has_texture {
                        let il1 = x.saturating_sub(tex_r1) * 3;
                        let ir1 = (x + tex_r1).min(w_max) * 3;
                        let il2 = x.saturating_sub(tex_r2) * 3;
                        let ir2 = (x + tex_r2).min(w_max) * 3;
                        let blur1 =
                            sample_cross_blur_5tap_f32(src, row, row_u1, row_d1, i, il1, ir1);
                        let blur2 =
                            sample_cross_blur_5tap_f32(src, row, row_u2, row_d2, i, il2, ir2);
                        (r, g, b) = apply_texture_px(r, g, b, blur1, blur2, tex);
                    }
                    if vig != 0.0 {
                        (r, g, b) = apply_vignette_px(r, g, b, (x as f32 + 0.5) * inv_w, v, vig);
                    }
                    if split.active {
                        (r, g, b) = split.apply(r, g, b);
                    }
                    if let Some((ref lut, intensity)) = active_lut {
                        (r, g, b) = apply_lut3d_pixel(r, g, b, lut.as_cube(), intensity);
                    }
                    dst_row[i] = r;
                    dst_row[i + 1] = g;
                    dst_row[i + 2] = b;
                }
            });
        *buf = dst;
    } else if vig != 0.0 || split.active || active_lut.is_some() {
        buf.par_chunks_mut(stride).enumerate().for_each(|(y, row)| {
            let v = (y as f32 + 0.5) * inv_h;
            for x in 0..w {
                let i = x * 3;
                let (mut r, mut g, mut b) = (row[i], row[i + 1], row[i + 2]);
                if vig != 0.0 {
                    (r, g, b) = apply_vignette_px(r, g, b, (x as f32 + 0.5) * inv_w, v, vig);
                }
                if split.active {
                    (r, g, b) = split.apply(r, g, b);
                }
                if let Some((ref lut, intensity)) = active_lut {
                    (r, g, b) = apply_lut3d_pixel(r, g, b, lut.as_cube(), intensity);
                }
                row[i] = r;
                row[i + 1] = g;
                row[i + 2] = b;
            }
        });
    }

    // Pass 2a.2 (ARCH-074): Physical 35mm Film Halation in full f32 precision (after 3D LUT, before Grain/Masks)
    if e.has_halation_edits() {
        halation::apply_halation_f32(
            buf,
            w,
            h,
            e.halation_amount as f32,
            e.halation_threshold as f32,
            e.halation_spread as f32,
        );
    }

    // Pass 2a.5: Full-precision f32 Noise Reduction (immediately before Sharpness & Grain)
    if e.has_active_denoise() {
        apply_denoise_f32(buf, w, h, e);
    }

    // Pass 2b (Stage F): Resolution-Normalized Sharpness + Deterministic Film Grain
    let grain_strength = (e.grain_amount as f32 / 100.0) * 0.14;
    let grain_cell = grain_cell_size_px(w, h);
    if e.sharpness > 0.0 {
        let sharp_radius = sharpness_radius_px(w, h);
        let gain = (e.sharpness as f32 / 100.0) * 1.2;
        let src: &[f32] = buf;
        let mut dst = vec![0.0_f32; buf.len()];
        dst.par_chunks_mut(stride)
            .enumerate()
            .for_each(|(y, dst_row)| {
                let row = y * stride;
                let row_up = y.saturating_sub(sharp_radius) * stride;
                let row_dn = (y + sharp_radius).min(h_max) * stride;
                for x in 0..w {
                    let i = x * 3;
                    let il = x.saturating_sub(sharp_radius) * 3;
                    let ir = (x + sharp_radius).min(w_max) * 3;
                    let (p0, p1, p2) = (src[row + i], src[row + i + 1], src[row + i + 2]);
                    let (br, bg, bb) = sample_cross_blur_f32(src, row, row_up, row_dn, i, il, ir);
                    let mut r = (p0 + (p0 - br) * gain).clamp(0.0, 1.0);
                    let mut g = (p1 + (p1 - bg) * gain).clamp(0.0, 1.0);
                    let mut b = (p2 + (p2 - bb) * gain).clamp(0.0, 1.0);
                    if grain_strength > 0.0 {
                        (r, g, b) = apply_grain_px(r, g, b, x, y, grain_strength, grain_cell);
                    }
                    dst_row[i] = r;
                    dst_row[i + 1] = g;
                    dst_row[i + 2] = b;
                }
            });
        *buf = dst;
    } else if grain_strength > 0.0 {
        buf.par_chunks_mut(stride).enumerate().for_each(|(y, row)| {
            for x in 0..w {
                let i = x * 3;
                let (r, g, b) = apply_grain_px(
                    row[i],
                    row[i + 1],
                    row[i + 2],
                    x,
                    y,
                    grain_strength,
                    grain_cell,
                );
                row[i] = r;
                row[i + 1] = g;
                row[i + 2] = b;
            }
        });
    }

    // Pass 3: Local Adjustment Masks in full f32 precision (with split clarity/sharpness radii)
    if e.has_active_masks() {
        masks::apply_masks_f32_in_place(buf, w, h, &e.masks);
    }
}

/// True full-precision `f32 -> u16` non-destructive pipeline for 16-bit TIFF export (`ARCH-026`).
/// Applies optical perspective keystone (if present) directly on `RGB16`, converts to `f32`
/// (`v / 65535.0`), executes Stage B/C/D/E/F (and local masks) end-to-end in `f32` with zero
/// 8-bit truncation, and quantizes directly to `u16` (`(c.clamp(0.0, 1.0) * 65535.0).round() as u16`).
pub fn apply_edits_to_rgb16(
    src_rgb16: &[u16],
    width: u32,
    height: u32,
    edits: &EditSettings,
) -> Vec<u16> {
    let e = edits.clamped();
    apply_edits_to_rgb16_inner(src_rgb16, width, height, &e, true)
}

fn apply_edits_to_rgb16_inner(
    src_rgb16: &[u16],
    width: u32,
    height: u32,
    e: &EditSettings,
    apply_perspective: bool,
) -> Vec<u16> {
    let (w, h) = (width as usize, height as usize);
    let expected = w.saturating_mul(h).saturating_mul(3);
    if w == 0 || h == 0 || src_rgb16.len() != expected || e.is_identity() {
        return src_rgb16.to_vec();
    }

    let (warped_storage, lens_done) = if apply_perspective && e.has_perspective_edits() {
        let pre = e
            .has_lens_edits()
            .then(|| lens_hdr::apply_lens_corrections_rgb16(src_rgb16, w, h, e));
        let persp_in = pre.as_deref().unwrap_or(src_rgb16);
        let persp_out = perspective_rgb16(
            persp_in,
            width,
            height,
            e.perspective_vertical,
            e.perspective_horizontal,
        );
        (Some(persp_out), pre.is_some())
    } else {
        (None, false)
    };

    if !has_rgb16_pixel_stages(e, !lens_done) {
        return warped_storage.unwrap_or_else(|| src_rgb16.to_vec());
    }

    let active_src = warped_storage.as_deref().unwrap_or(src_rgb16);
    let mut buf: Vec<f32> = active_src
        .par_iter()
        .map(|&v| v as f32 * INV_65535)
        .collect();

    // Pre-grade optical lens corrections (distortion + CA warp, optical/legacy vignette, defringe) in full f32
    if !lens_done && e.has_lens_edits() {
        lens_hdr::apply_lens_corrections_f32(&mut buf, w, h, e);
    }

    run_f32_pipeline_stages(&mut buf, w, h, e, false);

    buf.into_par_iter().map(to_u16).collect()
}

/// Applies the full non-destructive pipeline directly to an **unclamped linear sRGB `f32`** buffer
/// (preserving true `> 1.0` 14-bit RAW highlight headroom straight into Linear Stage B before OETF!),
/// returning display sRGB `f32` in `[0.0, 1.0]`.
pub fn apply_edits_f32_linear(
    src_linear_rgb: &[f32],
    width: u32,
    height: u32,
    edits: &EditSettings,
) -> Vec<f32> {
    let e = edits.clamped();
    let (w, h) = (width as usize, height as usize);
    let expected = w.saturating_mul(h).saturating_mul(3);
    if w == 0 || h == 0 || src_linear_rgb.len() != expected {
        return src_linear_rgb.to_vec();
    }
    let mut buf = src_linear_rgb.to_vec();
    if e.has_lens_edits() {
        // Pure geometric distortion + CA warp ONLY (unclamped > 1.0!); optical vignette &
        // edge-gated defringe run after Linear Stage B OETF inside `run_f32_pipeline_stages`.
        lens_hdr::apply_lens_warp_f32(&mut buf, w, h, &e);
    }
    run_f32_pipeline_stages(&mut buf, w, h, &e, true);
    buf
}

/// Consuming RAW export entry point: applies optical lens corrections, unclamped Stage A geometry,
/// and the full linear-light `f32` pipeline directly to an unclamped linear sRGB `f32` RAW buffer
/// (`> 1.0` sensor headroom intact!), quantizing ONCE to 16-bit sRGB `Vec<u16>`.
pub fn apply_edits_f32_linear_to_rgb16(
    mut src_linear_rgb: Vec<f32>,
    width: u32,
    height: u32,
    edits: &EditSettings,
) -> (Vec<u16>, u32, u32) {
    let clamped = edits.clamped();
    let expected = (width as usize)
        .saturating_mul(height as usize)
        .saturating_mul(3);
    if width == 0 || height == 0 || src_linear_rgb.len() != expected {
        return (
            src_linear_rgb.into_par_iter().map(to_u16).collect(),
            width,
            height,
        );
    }

    if clamped.has_lens_edits() {
        // Pure geometric distortion + CA warp ONLY (unclamped > 1.0!); optical vignette &
        // edge-gated defringe run after Linear Stage B OETF inside `run_f32_pipeline_stages`.
        lens_hdr::apply_lens_warp_f32(
            &mut src_linear_rgb,
            width as usize,
            height as usize,
            &clamped,
        );
    }
    let (mut buf, w, h) = apply_geometry_f32(src_linear_rgb, width, height, &clamped);
    run_f32_pipeline_stages(&mut buf, w as usize, h as usize, &clamped, true);
    (buf.into_par_iter().map(to_u16).collect(), w, h)
}

/// Converts a 16-bit RGB buffer to 8-bit `RgbImage` at final encode time using deterministic
/// sub-LSB triangular-PDF (TPDF) dithering to prevent sky & shadow gradient banding while
/// preserving exact 0 and 255 endpoints.
pub fn rgb16_to_rgb8_dithered(rgb16: &[u16], width: u32, height: u32) -> image::RgbImage {
    let w = width as usize;
    let h = height as usize;
    let total = w.saturating_mul(h).saturating_mul(3);
    let mut out = vec![0u8; total];
    if total == 0 || rgb16.len() < total {
        return image::RgbImage::from_raw(width, height, out)
            .unwrap_or_else(|| image::RgbImage::new(width, height));
    }
    const SCALE: f32 = 255.0 / 65_535.0;
    let stride = w * 3;
    out.par_chunks_mut(stride)
        .enumerate()
        .for_each(|(y, dst_row)| {
            let src_row = &rgb16[y * stride..(y + 1) * stride];
            for x in 0..w {
                // Deterministic hash for full-amplitude TPDF noise in (-1.0, +1.0) LSB
                let mut h1 = (x as u32)
                    .wrapping_mul(374_761_393)
                    .wrapping_add((y as u32).wrapping_mul(668_265_263));
                h1 = (h1 ^ (h1 >> 13)).wrapping_mul(1_274_126_177);
                let u1 = ((h1 ^ (h1 >> 16)) & 0xFFFF) as f32 * (1.0 / 65_536.0);
                let h2 = h1.wrapping_mul(2_246_822_519).wrapping_add(326_648_991);
                let u2 = ((h2 ^ (h2 >> 16)) & 0xFFFF) as f32 * (1.0 / 65_536.0);
                let dither = u1 - u2;

                let i = x * 3;
                for c in 0..3 {
                    let s = src_row[i + c];
                    dst_row[i + c] = if s == 0 {
                        0
                    } else if s == 65_535 {
                        255
                    } else {
                        (s as f32 * SCALE + dither + 0.5).clamp(0.0, 255.0) as u8
                    };
                }
            }
        });
    image::RgbImage::from_raw(width, height, out)
        .unwrap_or_else(|| image::RgbImage::new(width, height))
}

/// Applies optical lens + geometry + full `f32 -> u16` pipeline directly to a `DynamicImage`,
/// bypassing 8-bit truncation so 16-bit sources preserve full 16-bit tonal precision for `ExportFormat::Tiff16`.
pub fn apply_edits_to_dynamic_image_u16(
    img: DynamicImage,
    edits: &EditSettings,
) -> (Vec<u16>, u32, u32) {
    let clamped = edits.clamped();
    let (raw16, w, h, inner_edits) = if clamped.has_geometry_edits() {
        let lens_img = if clamped.has_lens_edits() {
            let rgb16 = img.into_rgb16();
            let (lw, lh) = rgb16.dimensions();
            let warped = lens_hdr::apply_lens_corrections_rgb16(
                rgb16.as_raw(),
                lw as usize,
                lh as usize,
                &clamped,
            );
            DynamicImage::ImageRgb16(
                ImageBuffer::<Rgb<u16>, Vec<u16>>::from_raw(lw, lh, warped)
                    .expect("lens HDR16 buffer size mismatch"),
            )
        } else {
            img
        };
        let geom_img = apply_geometry_owned(lens_img, &clamped);
        let rgb16_img = geom_img.into_rgb16();
        let (gw, gh) = rgb16_img.dimensions();
        let mut next = clamped;
        next.lens_distortion = 0.0;
        next.lens_distortion_k2 = 0.0;
        next.lens_chromatic_aberration = 0.0;
        next.lens_vignette = 0.0;
        next.lens_defringe = 0.0;
        (rgb16_img.into_raw(), gw, gh, next)
    } else {
        let rgb16_img = img.into_rgb16();
        let (gw, gh) = rgb16_img.dimensions();
        (rgb16_img.into_raw(), gw, gh, clamped)
    };
    if inner_edits.is_identity() || !has_rgb16_pixel_stages(&inner_edits, true) {
        return (raw16, w, h);
    }
    let edited = apply_edits_to_rgb16_inner(&raw16, w, h, &inner_edits, false);
    (edited, w, h)
}
