use image::DynamicImage;
use rayon::prelude::*;

use crate::imaging::color_math::{
    apply_color_stages_clamped, apply_tone_curve_channel, mix, SplitTonePrecomp, CURVE_LUT_LEN,
};
use crate::imaging::dehaze_dcp;
use crate::imaging::denoise::{denoise_radius_px, rgb_to_ycbcr, ycbcr_to_rgb};
use crate::imaging::geometry::{apply_geometry_owned, perspective_rgb16};
use crate::imaging::halation;
use crate::imaging::lens::{
    apply_edge_gated_defringe_f32, apply_lens_color_px, apply_lens_corrections_owned,
    apply_lens_vignette_px,
};
use crate::imaging::lut3d::{apply_lut3d_pixel, resolve_active_lut3d};
use crate::imaging::masks;
use crate::imaging::mastery::{build_point_curve_luts, CalibrationPrecomp};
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
fn has_rgb16_pixel_stages(e: &EditSettings) -> bool {
    e.lens_vignette != 0.0
        || e.lens_defringe > 0.0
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
        || e.has_active_masks()
}

fn run_5tap_f32<F>(buf: &mut Vec<f32>, w: usize, h: usize, rad: usize, op: F)
where
    F: Fn([f32; 3], [[f32; 3]; 4]) -> (f32, f32, f32) + Sync,
{
    let (stride, w_max, h_max, src) = (w * 3, w - 1, h - 1, buf.as_slice());
    let px = |o: usize| [src[o], src[o + 1], src[o + 2]];
    let mut dst = vec![0.0_f32; buf.len()];
    dst.par_chunks_mut(stride).enumerate().for_each(|(y, out)| {
        let (row, r_u, r_d) = (
            y * stride,
            y.saturating_sub(rad) * stride,
            (y + rad).min(h_max) * stride,
        );
        for x in 0..w {
            let (i, il, ir) = (x * 3, x.saturating_sub(rad) * 3, (x + rad).min(w_max) * 3);
            let nb = [px(row + il), px(row + ir), px(r_u + i), px(r_d + i)];
            let (r, g, b) = op(px(row + i), nb);
            (out[i], out[i + 1], out[i + 2]) = (r, g, b);
        }
    });
    *buf = dst;
}

/// Full-precision `f32` Noise Reduction stage for 16-bit HDR exports (zero 8-bit truncation).
fn apply_denoise_f32(buf: &mut Vec<f32>, w: usize, h: usize, e: &EditSettings) {
    let (c_str, l_str) = (
        (e.nr_color as f32).clamp(0.0, 100.0),
        (e.nr_luminance as f32).clamp(0.0, 100.0),
    );
    if w == 0 || h == 0 || (c_str <= 0.0 && l_str <= 0.0) {
        return;
    }
    let rad = denoise_radius_px(w, h);
    if c_str > 0.0 {
        let sm = (e.nr_smoothness as f32).clamp(0.0, 100.0) / 100.0;
        let blend = if e.nr_night_mode {
            ((c_str / 100.0) * (0.85 + 0.14 * sm)).clamp(0.0, 0.99)
        } else {
            (c_str / 100.0) * 0.85
        };
        let inv_sig2 = 1.0 / (0.11_f32 * 0.11_f32);
        run_5tap_f32(buf, w, h, rad, |p0, nb| {
            let (y0, cb0, cr0) = rgb_to_ycbcr(p0[0], p0[1], p0[2]);
            let (mut sw, mut scb, mut scr) = (1.0_f32, cb0, cr0);
            for q in nb {
                let (yn, cb, cr) = rgb_to_ycbcr(q[0], q[1], q[2]);
                let wq = if e.nr_night_mode {
                    (-(yn - y0).powi(2) * inv_sig2).exp()
                } else {
                    1.0
                };
                sw += wq;
                scb += wq * cb;
                scr += wq * cr;
            }
            let inv_w = 1.0 / sw.max(1e-6);
            ycbcr_to_rgb(
                y0,
                mix(cb0, scb * inv_w, blend),
                mix(cr0, scr * inv_w, blend),
            )
        });
    }
    if l_str > 0.0 {
        let det = (e.nr_detail as f32).clamp(0.0, 100.0) / 100.0;
        let sigma = if e.nr_night_mode {
            (0.03 + (l_str / 100.0) * 0.16) * (1.30 - det * 0.70)
        } else {
            0.03 + (l_str / 100.0) * 0.18
        };
        let blend = (l_str / 100.0) * if e.nr_night_mode { 0.94 } else { 0.85 };
        let inv_sig2 = 1.0 / (sigma * sigma).max(1e-5);
        let luma = |p: [f32; 3]| 0.2126 * p[0] + 0.7152 * p[1] + 0.0722 * p[2];
        run_5tap_f32(buf, w, h, rad, |p0, nb| {
            let (lum0, mut sw, mut sr, mut sg, mut sb) = (luma(p0), 1.0_f32, p0[0], p0[1], p0[2]);
            for q in nb {
                let wq = (-(luma(q) - lum0).powi(2) * inv_sig2).exp();
                sw += wq;
                sr += wq * q[0];
                sg += wq * q[1];
                sb += wq * q[2];
            }
            let inv_w = 1.0 / sw.max(1e-6);
            (
                mix(p0[0], sr * inv_w, blend).clamp(0.0, 1.0),
                mix(p0[1], sg * inv_w, blend).clamp(0.0, 1.0),
                mix(p0[2], sb * inv_w, blend).clamp(0.0, 1.0),
            )
        });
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

    let warped_storage = if apply_perspective && e.has_perspective_edits() {
        Some(perspective_rgb16(
            src_rgb16,
            width,
            height,
            e.perspective_vertical,
            e.perspective_horizontal,
        ))
    } else {
        None
    };

    if !has_rgb16_pixel_stages(e) {
        return warped_storage.unwrap_or_else(|| src_rgb16.to_vec());
    }

    let active_src = warped_storage.as_deref().unwrap_or(src_rgb16);
    let stride = w * 3;
    let (w_max, h_max) = (w - 1, h - 1);
    let (inv_w, inv_h) = (1.0 / (w as f32), 1.0 / (h as f32));
    let mut buf: Vec<f32> = active_src
        .par_iter()
        .map(|&v| v as f32 * INV_65535)
        .collect();

    // Pre-grade optical color adjustments (Lens Vignette + Defringe) in full f32
    if e.lens_vignette != 0.0 || e.lens_defringe > 0.0 {
        let (lvig, ldef) = (e.lens_vignette as f32, e.lens_defringe as f32);
        if e.process_version <= 1 {
            buf.par_chunks_mut(stride).enumerate().for_each(|(y, row)| {
                let v = (y as f32 + 0.5) * inv_h;
                for x in 0..w {
                    let i = x * 3;
                    let (r, g, b) = apply_lens_color_px(
                        row[i],
                        row[i + 1],
                        row[i + 2],
                        (x as f32 + 0.5) * inv_w,
                        v,
                        lvig,
                        ldef,
                    );
                    row[i] = r;
                    row[i + 1] = g;
                    row[i + 2] = b;
                }
            });
        } else {
            if lvig != 0.0 {
                buf.par_chunks_mut(stride).enumerate().for_each(|(y, row)| {
                    let v = (y as f32 + 0.5) * inv_h;
                    for x in 0..w {
                        let i = x * 3;
                        let (r, g, b) = apply_lens_vignette_px(
                            row[i],
                            row[i + 1],
                            row[i + 2],
                            (x as f32 + 0.5) * inv_w,
                            v,
                            lvig,
                        );
                        row[i] = r;
                        row[i + 1] = g;
                        row[i + 2] = b;
                    }
                });
            }
            if ldef > 0.0 {
                apply_edge_gated_defringe_f32(&mut buf, w, h, ldef);
            }
        }
    }

    // Pass 1 (Stage B/C/D): Camera Profile -> Extended HDR Basic & C1 Shoulder ->
    // Camera Calibration -> Parametric & Point Curves -> HSL -> Dehaze
    let curve_lut = e.has_curve_edits().then(|| {
        let mut lut = [0.0_f32; CURVE_LUT_LEN];
        for (i, slot) in lut.iter_mut().enumerate() {
            *slot = apply_tone_curve_channel(i as f32 / ((CURVE_LUT_LEN - 1) as f32), e);
        }
        lut
    });
    let cal = e
        .has_calibration_edits()
        .then(|| CalibrationPrecomp::from_edits(e));
    let point_lut = e.has_point_curve_edits().then(|| build_point_curve_luts(e));

    if e.has_camera_profile_edit()
        || e.has_basic_edits()
        || e.has_calibration_edits()
        || e.has_curve_edits()
        || e.has_point_curve_edits()
        || e.has_hsl_edits()
        || e.bw_enabled
        || (e.dehaze != 0.0 && e.process_version <= 1)
    {
        buf.par_chunks_mut(stride).for_each(|row| {
            for px in row.chunks_exact_mut(3) {
                let (r, g, b) = apply_color_stages_clamped(
                    px[0],
                    px[1],
                    px[2],
                    e,
                    curve_lut.as_ref(),
                    cal.as_ref(),
                    point_lut.as_ref(),
                );
                px[0] = r;
                px[1] = g;
                px[2] = b;
            }
        });
    }

    // Pass 2.0 (ARCH-050): Spatial Dark Channel Prior Atmospheric Dehaze (v2+, right before Clarity/Texture)
    if e.process_version >= 2 && e.dehaze != 0.0 {
        dehaze_dcp::apply_dcp_dehaze_f32(&mut buf, w, h, e.dehaze as f32);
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
        let src = &buf;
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
        buf = dst;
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
            &mut buf,
            w,
            h,
            e.halation_amount as f32,
            e.halation_threshold as f32,
            e.halation_spread as f32,
        );
    }

    // Pass 2a.5: Full-precision f32 Noise Reduction (immediately before Sharpness & Grain)
    if e.has_active_denoise() {
        apply_denoise_f32(&mut buf, w, h, e);
    }

    // Pass 2b (Stage F): Resolution-Normalized Sharpness + Deterministic Film Grain
    let grain_strength = (e.grain_amount as f32 / 100.0) * 0.14;
    let grain_cell = grain_cell_size_px(w, h);
    if e.sharpness > 0.0 {
        let sharp_radius = sharpness_radius_px(w, h);
        let gain = (e.sharpness as f32 / 100.0) * 1.2;
        let src = &buf;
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
        buf = dst;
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

    // Pass 3: Local Adjustment Masks in full f32 precision
    if e.has_active_masks() {
        let aspect = (w as f32) / (h as f32).max(1.0);
        for mask in &e.masks {
            if !mask.enabled || mask.adjustments.is_identity() {
                continue;
            }
            let spatial = mask.adjustments.has_spatial_edits();
            let snap = spatial.then(|| buf.clone());
            let m_rad = spatial_radius_px(w, h);
            buf.par_chunks_mut(stride).enumerate().for_each(|(y, row)| {
                let v = (y as f32 + 0.5) * inv_h;
                let row_off = y * stride;
                let row_up = y.saturating_sub(m_rad) * stride;
                let row_dn = (y + m_rad).min(h_max) * stride;
                for x in 0..w {
                    let i = x * 3;
                    let (r0, g0, b0) = (row[i], row[i + 1], row[i + 2]);
                    let alpha = masks::evaluate_mask_alpha_with_aspect(
                        mask,
                        (x as f32 + 0.5) * inv_w,
                        v,
                        r0,
                        g0,
                        b0,
                        aspect,
                    );
                    if alpha <= 0.001 {
                        continue;
                    }
                    let hp = snap.as_deref().map(|src| {
                        let il = x.saturating_sub(m_rad) * 3;
                        let ir = (x + m_rad).min(w_max) * 3;
                        let (br, bg, bb) =
                            sample_cross_blur_f32(src, row_off, row_up, row_dn, i, il, ir);
                        (r0 - br, g0 - bg, b0 - bb)
                    });
                    let (ar, ag, ab) =
                        masks::apply_local_mask_adjustments(r0, g0, b0, &mask.adjustments, hp);
                    row[i] = mix(r0, ar, alpha).clamp(0.0, 1.0);
                    row[i + 1] = mix(g0, ag, alpha).clamp(0.0, 1.0);
                    row[i + 2] = mix(b0, ab, alpha).clamp(0.0, 1.0);
                }
            });
        }
    }

    buf.into_par_iter().map(to_u16).collect()
}

/// Applies geometry + full `f32 -> u16` pipeline directly to a `DynamicImage`, bypassing 8-bit
/// truncation so 16-bit sources preserve full 16-bit tonal precision for `ExportFormat::Tiff16`.
pub fn apply_edits_to_dynamic_image_u16(
    img: DynamicImage,
    edits: &EditSettings,
) -> (Vec<u16>, u32, u32) {
    let clamped = edits.clamped();
    let ran_lens_pre = clamped.lens_distortion != 0.0
        || clamped.lens_distortion_k2 != 0.0
        || clamped.lens_chromatic_aberration != 0.0;
    let lens_img = if ran_lens_pre {
        apply_lens_corrections_owned(img, &clamped)
    } else {
        img
    };
    let geom_img = if clamped.has_geometry_edits() {
        apply_geometry_owned(lens_img, &clamped)
    } else {
        lens_img
    };
    let rgb16_img = geom_img.into_rgb16();
    let (w, h) = rgb16_img.dimensions();
    let raw16 = rgb16_img.into_raw();
    let mut inner_edits = clamped;
    if ran_lens_pre {
        inner_edits.lens_vignette = 0.0;
        inner_edits.lens_defringe = 0.0;
    }
    if inner_edits.is_identity() || !has_rgb16_pixel_stages(&inner_edits) {
        return (raw16, w, h);
    }
    let edited = apply_edits_to_rgb16_inner(&raw16, w, h, &inner_edits, false);
    (edited, w, h)
}
