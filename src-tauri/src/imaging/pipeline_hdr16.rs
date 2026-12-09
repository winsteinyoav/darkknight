use image::DynamicImage;
use rayon::prelude::*;

use crate::imaging::color_math::{
    apply_color_stages_clamped, apply_color_stages_linear_clamped, apply_linear_stage_b_to_srgb,
    apply_post_linear_srgb_stages, build_parametric_curve_lut, smoothstep, SplitTonePrecomp,
    StageBV2Precomp,
};
use crate::imaging::dehaze_dcp::{self, BILATERAL_13_TAPS};
use crate::imaging::denoise::apply_denoise_f32_with_settings;
use crate::imaging::geometry::apply_fused_geometry_and_lens_warp_f32;
use crate::imaging::halation;
use crate::imaging::lens_hdr;
use crate::imaging::lut3d::{apply_lut3d_pixel, resolve_active_lut3d};
use crate::imaging::masks;
use crate::imaging::mastery::{
    apply_spots_in_place_f32, build_point_curve_luts, CalibrationPrecomp,
};
use crate::imaging::pipeline::{
    apply_grain_px, apply_grain_uv_px, apply_texture_px, apply_texture_v2_px, apply_vignette_px,
    clarity_sigma_px, grain_cell_size_px, sharpness_radius_f32, sharpness_radius_px,
    spatial_radius_px, texture_radii_f32, texture_radii_px,
};
use crate::models::EditSettings;

const INV_65535: f32 = 1.0 / 65_535.0;

/// Exact 8 non-center offsets `[dx, dy, spatialWeight]` of the 9-tap (3x3) binomial Gaussian,
/// matching `GAUSSIAN_9_TAPS` in WebGL2 & TS (`spatialFilters.ts`).
const GAUSSIAN_9_TAPS: [(f32, f32, f32); 8] = [
    (-1.0, 0.0, 0.5),
    (1.0, 0.0, 0.5),
    (0.0, -1.0, 0.5),
    (0.0, 1.0, 0.5),
    (-1.0, -1.0, 0.25),
    (1.0, -1.0, 0.25),
    (-1.0, 1.0, 0.25),
    (1.0, 1.0, 0.25),
];

/// Exact 3-way parity range precision `1 / sigma_r^2` matching WebGL2 & TS `spatialFilters.ts`:
/// Clarity v2 `sigma_r = 0.175`, Texture v2 `sigma_r = 0.12`.
const CLARITY_INV_SIGMA_SQ: f32 = 1.0 / (0.175 * 0.175);
const TEXTURE_INV_SIGMA_SQ: f32 = 1.0 / (0.12 * 0.12);

#[inline]
fn to_u16(v: f32) -> u16 {
    (v.clamp(0.0, 1.0) * 65_535.0).round() as u16
}

#[inline(always)]
fn sample_bilinear_f32(
    src: &[f32],
    w: usize,
    h: usize,
    stride: usize,
    fx: f32,
    fy: f32,
) -> (f32, f32, f32) {
    let cx = fx.clamp(0.0, (w - 1) as f32);
    let cy = fy.clamp(0.0, (h - 1) as f32);
    let x0 = cx as usize;
    let y0 = cy as usize;
    let x1 = (x0 + 1).min(w - 1);
    let y1 = (y0 + 1).min(h - 1);
    let tx = cx - x0 as f32;
    let ty = cy - y0 as f32;
    let ix = 1.0 - tx;
    let iy = 1.0 - ty;
    let w00 = ix * iy;
    let w10 = tx * iy;
    let w01 = ix * ty;
    let w11 = tx * ty;
    let r0 = y0 * stride;
    let r1 = y1 * stride;
    let i00 = r0 + x0 * 3;
    let i10 = r0 + x1 * 3;
    let i01 = r1 + x0 * 3;
    let i11 = r1 + x1 * 3;
    (
        src[i00] * w00 + src[i10] * w10 + src[i01] * w01 + src[i11] * w11,
        src[i00 + 1] * w00 + src[i10 + 1] * w10 + src[i01 + 1] * w01 + src[i11 + 1] * w11,
        src[i00 + 2] * w00 + src[i10 + 2] * w10 + src[i01 + 2] * w01 + src[i11 + 2] * w11,
    )
}

#[inline]
#[allow(clippy::too_many_arguments)]
fn sample_bilateral_taps(
    src: &[f32],
    w: usize,
    h: usize,
    stride: usize,
    fx: f32,
    fy: f32,
    c0: (f32, f32, f32),
    lum0: f32,
    radius: f32,
    inv_2sr2: f32,
    taps: &[(f32, f32, f32)],
) -> (f32, f32, f32) {
    let (mut sw, mut sr, mut sg, mut sb) = (1.0_f32, c0.0, c0.1, c0.2);
    for &(ox, oy, ws) in taps {
        let (qr, qg, qb) = sample_bilinear_f32(src, w, h, stride, fx + ox * radius, fy + oy * radius);
        let dl = (0.2126 * qr + 0.7152 * qg + 0.0722 * qb) - lum0;
        let wt = ws * (-(dl * dl) * inv_2sr2).exp();
        sw += wt;
        sr += wt * qr;
        sg += wt * qg;
        sb += wt * qb;
    }
    let inv = 1.0 / sw.max(1e-6);
    (sr * inv, sg * inv, sb * inv)
}

/// 9-tap 3x3 binomial Gaussian blur at continuous radius `r` for luminance sharpening.
#[inline]
fn sample_gaussian_9tap_f32(
    src: &[f32],
    w: usize,
    h: usize,
    stride: usize,
    fx: f32,
    fy: f32,
    c0: (f32, f32, f32),
    r: f32,
) -> (f32, f32, f32) {
    let l = sample_bilinear_f32(src, w, h, stride, fx - r, fy);
    let ri = sample_bilinear_f32(src, w, h, stride, fx + r, fy);
    let u = sample_bilinear_f32(src, w, h, stride, fx, fy - r);
    let d = sample_bilinear_f32(src, w, h, stride, fx, fy + r);
    let tl = sample_bilinear_f32(src, w, h, stride, fx - r, fy - r);
    let tr = sample_bilinear_f32(src, w, h, stride, fx + r, fy - r);
    let bl = sample_bilinear_f32(src, w, h, stride, fx - r, fy + r);
    let br = sample_bilinear_f32(src, w, h, stride, fx + r, fy + r);
    (
        0.25 * c0.0 + 0.125 * (l.0 + ri.0 + u.0 + d.0) + 0.0625 * (tl.0 + tr.0 + bl.0 + br.0),
        0.25 * c0.1 + 0.125 * (l.1 + ri.1 + u.1 + d.1) + 0.0625 * (tl.1 + tr.1 + bl.1 + br.1),
        0.25 * c0.2 + 0.125 * (l.2 + ri.2 + u.2 + d.2) + 0.0625 * (tl.2 + tr.2 + bl.2 + br.2),
    )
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
    let (inv_w, inv_h) = (1.0 / (w as f32), 1.0 / (h as f32));

    // Pass 0: Spot Removal (Heal, Clone, Remove, Redeye, Peteye) in full f32 precision
    // For unclamped linear RAW (v2+), defer spots & sRGB lens color until right after Linear Stage B OETF
    // so `> 1.0` sensor highlight headroom survives intact into Stage B!
    let defer_linear_post_oetf = input_is_linear
        && e.process_version >= 2
        && (e.has_spot_edits()
            || e.lens_vignette.abs() > 1e-4
            || e.has_lens_vignette_poly()
            || e.lens_defringe > 0.0
            || e.lens_defringe_green > 0.0);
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
        if e.lens_vignette.abs() > 1e-4
            || e.has_lens_vignette_poly()
            || e.lens_defringe > 0.0
            || e.lens_defringe_green > 0.0
        {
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

    // Pass 2.0 (ARCH-050 + v0.82.0): Edge-Aware Guided Spatial DCP Atmospheric Dehaze (v2+)
    if e.process_version >= 2 && e.dehaze != 0.0 {
        dehaze_dcp::apply_dcp_dehaze_f32(buf, w, h, e.dehaze as f32);
    }

    // Pass 2a (Stage E): Edge-Aware Bilateral 13-tap Clarity + Bilateral DoG Texture
    // + Post-Crop Vignette + 3-Way Color Grading + True 3D LUT
    let is_v2 = e.process_version >= 2;
    let split = SplitTonePrecomp::from_edits(e);
    let active_lut = resolve_active_lut3d(&e.lut3d);
    let vig = (e.vignette as f32) / 100.0;
    let clarity_sigma = clarity_sigma_px(w, h);
    let (tex_r1, tex_r2) = texture_radii_f32(w, h);
    let legacy_cl_rad = spatial_radius_px(w, h);
    let (legacy_tex_r1, legacy_tex_r2) = texture_radii_px(w, h);
    let (w_max, h_max) = (w - 1, h - 1);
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
                let fy = y as f32;
                let v = (fy + 0.5) * inv_h;
                let row = y * stride;
                let row_up = y.saturating_sub(legacy_cl_rad) * stride;
                let row_dn = (y + legacy_cl_rad).min(h_max) * stride;
                let row_u1 = y.saturating_sub(legacy_tex_r1) * stride;
                let row_d1 = (y + legacy_tex_r1).min(h_max) * stride;
                let row_u2 = y.saturating_sub(legacy_tex_r2) * stride;
                let row_d2 = (y + legacy_tex_r2).min(h_max) * stride;
                for x in 0..w {
                    let fx = x as f32;
                    let i = x * 3;
                    let c0 = (src[row + i], src[row + i + 1], src[row + i + 2]);
                    let lum0 = 0.2126 * c0.0 + 0.7152 * c0.1 + 0.0722 * c0.2;
                    let (mut r, mut g, mut b) = c0;
                    if has_clarity {
                        if is_v2 {
                            let blur = sample_bilateral_taps(
                                src,
                                w,
                                h,
                                stride,
                                fx,
                                fy,
                                c0,
                                lum0,
                                clarity_sigma,
                                CLARITY_INV_SIGMA_SQ,
                                &BILATERAL_13_TAPS,
                            );
                            let (dr, dg, db) = (r - blur.0, g - blur.1, b - blur.2);
                            let detail_l = 0.2126 * dr + 0.7152 * dg + 0.0722 * db;
                            let noise_gate = if cl > 0.0 {
                                smoothstep(0.012, 0.04, detail_l.abs())
                            } else {
                                1.0
                            };
                            let gain = cl * 0.85 * (4.0 * lum0 * (1.0 - lum0)) * noise_gate;
                            r = (r + dr * gain).clamp(0.0, 1.0);
                            g = (g + dg * gain).clamp(0.0, 1.0);
                            b = (b + db * gain).clamp(0.0, 1.0);
                        } else {
                            let il = x.saturating_sub(legacy_cl_rad) * 3;
                            let ir = (x + legacy_cl_rad).min(w_max) * 3;
                            let br =
                                0.25 * (src[row + il] + src[row + ir] + src[row_up + i] + src[row_dn + i]);
                            let bg = 0.25
                                * (src[row + il + 1]
                                    + src[row + ir + 1]
                                    + src[row_up + i + 1]
                                    + src[row_dn + i + 1]);
                            let bb = 0.25
                                * (src[row + il + 2]
                                    + src[row + ir + 2]
                                    + src[row_up + i + 2]
                                    + src[row_dn + i + 2]);
                            let gain = cl * 0.85 * (4.0 * lum0 * (1.0 - lum0));
                            r = (r + (r - br) * gain).clamp(0.0, 1.0);
                            g = (g + (g - bg) * gain).clamp(0.0, 1.0);
                            b = (b + (b - bb) * gain).clamp(0.0, 1.0);
                        }
                    }
                    if has_texture {
                        if is_v2 {
                            let blur1 = sample_bilateral_taps(
                                src,
                                w,
                                h,
                                stride,
                                fx,
                                fy,
                                c0,
                                lum0,
                                tex_r1,
                                TEXTURE_INV_SIGMA_SQ,
                                &GAUSSIAN_9_TAPS,
                            );
                            let blur2 = sample_bilateral_taps(
                                src,
                                w,
                                h,
                                stride,
                                fx,
                                fy,
                                c0,
                                lum0,
                                tex_r2,
                                TEXTURE_INV_SIGMA_SQ,
                                &BILATERAL_13_TAPS,
                            );
                            (r, g, b) = apply_texture_v2_px(r, g, b, blur1, blur2, tex);
                        } else {
                            let il1 = x.saturating_sub(legacy_tex_r1) * 3;
                            let ir1 = (x + legacy_tex_r1).min(w_max) * 3;
                            let il2 = x.saturating_sub(legacy_tex_r2) * 3;
                            let ir2 = (x + legacy_tex_r2).min(w_max) * 3;
                            const INV_6: f32 = 1.0 / 6.0;
                            let blur1 = (
                                (2.0 * c0.0 + src[row + il1] + src[row + ir1] + src[row_u1 + i] + src[row_d1 + i]) * INV_6,
                                (2.0 * c0.1 + src[row + il1 + 1] + src[row + ir1 + 1] + src[row_u1 + i + 1] + src[row_d1 + i + 1]) * INV_6,
                                (2.0 * c0.2 + src[row + il1 + 2] + src[row + ir1 + 2] + src[row_u1 + i + 2] + src[row_d1 + i + 2]) * INV_6,
                            );
                            let blur2 = (
                                (2.0 * c0.0 + src[row + il2] + src[row + ir2] + src[row_u2 + i] + src[row_d2 + i]) * INV_6,
                                (2.0 * c0.1 + src[row + il2 + 1] + src[row + ir2 + 1] + src[row_u2 + i + 1] + src[row_d2 + i + 1]) * INV_6,
                                (2.0 * c0.2 + src[row + il2 + 2] + src[row + ir2 + 2] + src[row_u2 + i + 2] + src[row_d2 + i + 2]) * INV_6,
                            );
                            (r, g, b) = apply_texture_px(r, g, b, blur1, blur2, tex);
                        }
                    }
                    if vig != 0.0 {
                        (r, g, b) = apply_vignette_px(r, g, b, (fx + 0.5) * inv_w, v, vig);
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

    // Pass 2a.2 (ARCH-074 + v0.82.0): Smooth 25-tap Concentric Physical Film Halation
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

    // Pass 2a.5: Full-precision f32 Noise Reduction (immediately before Local Masks, Sharpness & Grain)
    if e.has_active_denoise() {
        apply_denoise_f32(buf, w, h, e);
    }

    // Pass 2a.8 (Sprint 4 / v0.84.0, process_version >= 2): Pre-Grain & Pre-Sharpness Local Masks!
    // Runs on clean post-denoise f32 RGB BEFORE Film Grain & Sharpness so local Exposure boosts
    // NEVER amplify Film Grain and local Clarity/Texture/Sharpness operate on denoised RGB.
    if is_v2 && e.has_active_masks() {
        masks::apply_masks_f32_in_place_with_version(buf, w, h, &e.masks, e.process_version);
    }

    // Pass 2b (Stage F): Edge-Masked Halo-Clamped Luminance Sharpness + UV-Normalized Film Grain
    let grain_strength = (e.grain_amount as f32 / 100.0) * 0.14;
    let grain_size = e.grain_size as f32;
    let legacy_grain_v1 = !is_v2;
    let legacy_grain_cell = grain_cell_size_px(w, h);

    if e.sharpness > 0.0 {
        let sharp_rad = sharpness_radius_f32(w, h);
        let legacy_sharp_rad = sharpness_radius_px(w, h);
        let amount = (e.sharpness as f32 / 100.0).clamp(0.0, 1.0);
        let gain = amount * 1.2;
        let nr_floor = if e.nr_luminance > 0.001 {
            (e.nr_luminance as f32 / 100.0).clamp(0.0, 1.0) * 0.065
        } else {
            0.0
        };

        let src: &[f32] = buf;
        let mut dst = vec![0.0_f32; buf.len()];
        dst.par_chunks_mut(stride)
            .enumerate()
            .for_each(|(y, dst_row)| {
                let fy = y as f32;
                let row = y * stride;
                let row_up = y.saturating_sub(legacy_sharp_rad) * stride;
                let row_dn = (y + legacy_sharp_rad).min(h_max) * stride;
                for x in 0..w {
                    let fx = x as f32;
                    let i = x * 3;
                    let c0 = (src[row + i], src[row + i + 1], src[row + i + 2]);
                    let (mut r, mut g, mut b) = if is_v2 {
                        let blur =
                            sample_gaussian_9tap_f32(src, w, h, stride, fx, fy, c0, sharp_rad);
                        let lum_c = 0.2126 * c0.0 + 0.7152 * c0.1 + 0.0722 * c0.2;
                        let lum_b = 0.2126 * blur.0 + 0.7152 * blur.1 + 0.0722 * blur.2;
                        let luma_diff = lum_c - lum_b;
                        let abs_diff = luma_diff.abs();
                        let mut edge_mask = smoothstep(0.024, 0.068, abs_diff);
                        if nr_floor > 0.0 {
                            edge_mask *= smoothstep(nr_floor * 0.6, nr_floor * 2.2, abs_diff);
                        }
                        let raw_delta = luma_diff * gain * edge_mask;
                        let neg_limit =
                            0.065 * amount * (0.55 + 0.45 * smoothstep(0.05, 0.25, lum_c));
                        let pos_limit =
                            0.085 * amount * (1.0 - 0.45 * smoothstep(0.75, 0.96, lum_c));
                        let clamped_delta = raw_delta.clamp(-neg_limit, pos_limit);
                        let max_c = c0.0.max(c0.1).max(c0.2);
                        let min_c = c0.0.min(c0.1).min(c0.2);
                        let safe_delta = if clamped_delta >= 0.0 {
                            clamped_delta
                                .min((1.0 - max_c).max(0.0) * 0.85 + clamped_delta * 0.15)
                        } else {
                            clamped_delta.max(-min_c * 0.85 + clamped_delta * 0.15)
                        };
                        (
                            (c0.0 + safe_delta).clamp(0.0, 1.0),
                            (c0.1 + safe_delta).clamp(0.0, 1.0),
                            (c0.2 + safe_delta).clamp(0.0, 1.0),
                        )
                    } else {
                        let il = x.saturating_sub(legacy_sharp_rad) * 3;
                        let ir = (x + legacy_sharp_rad).min(w_max) * 3;
                        let br = 0.25
                            * (src[row + il] + src[row + ir] + src[row_up + i] + src[row_dn + i]);
                        let bg = 0.25
                            * (src[row + il + 1]
                                + src[row + ir + 1]
                                + src[row_up + i + 1]
                                + src[row_dn + i + 1]);
                        let bb = 0.25
                            * (src[row + il + 2]
                                + src[row + ir + 2]
                                + src[row_up + i + 2]
                                + src[row_dn + i + 2]);
                        (
                            (c0.0 + (c0.0 - br) * gain).clamp(0.0, 1.0),
                            (c0.1 + (c0.1 - bg) * gain).clamp(0.0, 1.0),
                            (c0.2 + (c0.2 - bb) * gain).clamp(0.0, 1.0),
                        )
                    };
                    if grain_strength > 0.0 {
                        (r, g, b) = if legacy_grain_v1 {
                            apply_grain_px(r, g, b, x, y, grain_strength, legacy_grain_cell)
                        } else {
                            apply_grain_uv_px(r, g, b, x, y, w, h, grain_strength, grain_size)
                        };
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
                let (r, g, b) = if legacy_grain_v1 {
                    apply_grain_px(
                        row[i],
                        row[i + 1],
                        row[i + 2],
                        x,
                        y,
                        grain_strength,
                        legacy_grain_cell,
                    )
                } else {
                    apply_grain_uv_px(
                        row[i],
                        row[i + 1],
                        row[i + 2],
                        x,
                        y,
                        w,
                        h,
                        grain_strength,
                        grain_size,
                    )
                };
                row[i] = r;
                row[i + 1] = g;
                row[i + 2] = b;
            }
        });
    }

    // Pass 3 (legacy process_version <= 1 ONLY): Post-Grain Local Adjustment Masks
    if !is_v2 && e.has_active_masks() {
        masks::apply_masks_f32_in_place_with_version(buf, w, h, &e.masks, e.process_version);
    }
}

/// True full-precision `f32 -> u16` non-destructive pipeline for 16-bit TIFF export (`ARCH-026`).
/// Fuses optical lens + perspective keystone into a single Catmull-Rom bicubic pass in `f32`,
/// executes Stage B/C/D/E/F (and local masks) end-to-end in `f32`, and quantizes ONCE to `u16`.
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

    let do_persp = apply_perspective && e.has_perspective_edits();
    if !do_persp && !has_rgb16_pixel_stages(e, true) {
        return src_rgb16.to_vec();
    }

    let mut buf: Vec<f32> = src_rgb16
        .par_iter()
        .map(|&v| v as f32 * INV_65535)
        .collect();

    if do_persp || e.has_lens_edits() {
        // Keep output dimensions (w, h) invariant for slice API: only lens + perspective active here
        let mut warp_edits = e.clone();
        warp_edits.crop_x = 0.0;
        warp_edits.crop_y = 0.0;
        warp_edits.crop_w = 1.0;
        warp_edits.crop_h = 1.0;
        warp_edits.rotation = 0;
        warp_edits.flip_h = false;
        warp_edits.flip_v = false;
        warp_edits.straighten = 0.0;
        if !do_persp {
            warp_edits.perspective_vertical = 0.0;
            warp_edits.perspective_horizontal = 0.0;
        }
        let (warped, _, _) =
            apply_fused_geometry_and_lens_warp_f32(buf, width, height, &warp_edits, false);
        buf = warped;
    }

    if has_rgb16_pixel_stages(e, false) {
        run_f32_pipeline_stages(&mut buf, w, h, e, false);
    }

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

/// Consuming RAW export entry point: applies fused single-pass Catmull-Rom bicubic
/// geometry + optical lens warp (preserving `> 1.0` linear RAW highlight headroom!)
/// followed by the full linear-light `f32` pipeline, quantizing ONCE to 16-bit sRGB `Vec<u16>`.
pub fn apply_edits_f32_linear_to_rgb16(
    src_linear_rgb: Vec<f32>,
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

    let (mut buf, w, h) =
        apply_fused_geometry_and_lens_warp_f32(src_linear_rgb, width, height, &clamped, true);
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

/// Applies fused single-pass Catmull-Rom bicubic optical lens + geometry + full `f32 -> u16`
/// pipeline directly to a `DynamicImage`, preserving full 16-bit tonal precision for `ExportFormat::Tiff16`.
pub fn apply_edits_to_dynamic_image_u16(
    img: DynamicImage,
    edits: &EditSettings,
) -> (Vec<u16>, u32, u32) {
    let clamped = edits.clamped();
    let rgb16_img = img.into_rgb16();
    let (w, h) = rgb16_img.dimensions();
    let raw16 = rgb16_img.into_raw();
    if w == 0 || h == 0 || clamped.is_identity() {
        return (raw16, w, h);
    }

    let mut buf: Vec<f32> = raw16.par_iter().map(|&v| v as f32 * INV_65535).collect();

    let (out_w, out_h) = if clamped.has_lens_edits() || clamped.has_geometry_edits() {
        let (warped, gw, gh) =
            apply_fused_geometry_and_lens_warp_f32(buf, w, h, &clamped, false);
        buf = warped;
        (gw, gh)
    } else {
        (w, h)
    };

    if has_rgb16_pixel_stages(&clamped, false) {
        run_f32_pipeline_stages(&mut buf, out_w as usize, out_h as usize, &clamped, false);
    }

    (buf.into_par_iter().map(to_u16).collect(), out_w, out_h)
}
