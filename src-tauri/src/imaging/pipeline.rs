use image::{DynamicImage, RgbImage, RgbaImage};
use rayon::prelude::*;

use crate::imaging::color_math::{
    apply_color_stages_clamped, smoothstep, SplitTonePrecomp, CURVE_LUT_LEN,
};
use crate::imaging::dehaze_dcp;
use crate::imaging::denoise;
use crate::imaging::geometry::apply_geometry_owned;
use crate::imaging::halation;
use crate::imaging::lens::apply_lens_corrections_owned;
use crate::imaging::lut3d::{apply_lut3d_pixel, resolve_active_lut3d};
use crate::imaging::masks;
use crate::imaging::mastery::{self, build_point_curve_luts, CalibrationPrecomp};
use crate::models::EditSettings;

pub use crate::imaging::color_math::{
    apply_adaptive_c1_shoulder, apply_bw_mix, apply_camera_profile, apply_color_grading_3way,
    apply_dehaze, apply_edits_to_rgb, apply_hsl_adjustments, apply_split_toning,
    apply_tone_curve_channel, hsl_to_rgb, rgb_to_hsl,
};
pub use crate::imaging::geometry::{perspective_rgb16, warp_perspective_uv};
pub use crate::imaging::pipeline_hdr16::{apply_edits_to_dynamic_image_u16, apply_edits_to_rgb16};

const INV_255: f32 = 1.0 / 255.0;

#[inline]
fn to_u8(v: f32) -> u8 {
    (v.clamp(0.0, 1.0) * 255.0).round() as u8
}

/// Resolution-normalized Clarity spatial radius matching WebGL2 Pass 2 and TS CPU:
/// `radius = max(1, round(0.002 * max(width, height)))`.
#[inline]
pub fn spatial_radius_px(width: usize, height: usize) -> usize {
    (0.002 * width.max(height) as f32).round().max(1.0) as usize
}

/// Resolution-normalized Band-Pass `Texture` DoG radii (`ARCH-046`) matching WebGL2 & TS CPU:
/// `r1 = max(1, round(0.0012 * max(w, h)))`, `r2 = max(2, round(0.0036 * max(w, h)))`.
#[inline]
pub fn texture_radii_px(width: usize, height: usize) -> (usize, usize) {
    let edge = width.max(height) as f32;
    let r1 = (0.0012 * edge).round().max(1.0) as usize;
    let r2 = (0.0036 * edge).round().max(2.0) as usize;
    (r1, r2)
}

/// Band-Pass Edge-Stopped `Texture` single-pixel update (`ARCH-046`) matching WebGL2 & TS CPU.
/// Skips completely when `texture.abs() <= 1e-4`.
#[inline]
pub fn apply_texture_px(
    r: f32,
    g: f32,
    b: f32,
    blur1: (f32, f32, f32),
    blur2: (f32, f32, f32),
    texture: f32,
) -> (f32, f32, f32) {
    if texture.abs() <= 1e-4 {
        return (r, g, b);
    }
    let lum1 = 0.2126 * blur1.0 + 0.7152 * blur1.1 + 0.0722 * blur1.2;
    let lum2 = 0.2126 * blur2.0 + 0.7152 * blur2.1 + 0.0722 * blur2.2;
    let dl = (lum1 - lum2).abs();
    let edge_stop = (-(dl / 0.22).powi(2)).exp();
    let scale = (texture / 100.0) * 1.45 * edge_stop;
    let bp_r = (blur1.0 - blur2.0).clamp(-0.18, 0.18);
    let bp_g = (blur1.1 - blur2.1).clamp(-0.18, 0.18);
    let bp_b = (blur1.2 - blur2.2).clamp(-0.18, 0.18);
    (
        (r + bp_r * scale).clamp(0.0, 1.0),
        (g + bp_g * scale).clamp(0.0, 1.0),
        (b + bp_b * scale).clamp(0.0, 1.0),
    )
}

/// Resolution-normalized Sharpness neighbor tap radius matching WebGL2 Pass 2 and TS CPU:
/// `radius = max(1, round(0.001 * max(width, height)))` (1px at 1000px, scaling cleanly on 24MP).
#[inline]
pub fn sharpness_radius_px(width: usize, height: usize) -> usize {
    (0.001 * width.max(height) as f32).round().max(1.0) as usize
}

/// Resolution-normalized deterministic film grain cell size matching WebGL2 Pass 2 and TS CPU:
/// `cell_size = max(1.0, round(max(width, height) / 1000.0))`.
#[inline]
pub fn grain_cell_size_px(width: usize, height: usize) -> f64 {
    ((width.max(height) as f64) / 1000.0).round().max(1.0)
}

#[inline]
pub fn apply_vignette_px(r: f32, g: f32, b: f32, u: f32, v: f32, vig: f32) -> (f32, f32, f32) {
    let dx = (u - 0.5) * 2.0;
    let dy = (v - 0.5) * 2.0;
    let vig_mask = smoothstep(0.45, 1.42, (dx * dx + dy * dy).sqrt());
    if vig_mask <= 0.0 {
        return (r, g, b);
    }
    if vig < 0.0 {
        let factor = (1.0 + vig * 0.85 * vig_mask).max(0.0);
        (
            (r * factor).clamp(0.0, 1.0),
            (g * factor).clamp(0.0, 1.0),
            (b * factor).clamp(0.0, 1.0),
        )
    } else {
        let amt = (vig * 0.65 * vig_mask).clamp(0.0, 1.0);
        (
            (r + (1.0 - r) * amt).clamp(0.0, 1.0),
            (g + (1.0 - g) * amt).clamp(0.0, 1.0),
            (b + (1.0 - b) * amt).clamp(0.0, 1.0),
        )
    }
}

#[inline]
pub fn hash_grain_coord(gx: u32, gy: u32) -> f32 {
    let mut h = gx
        .wrapping_mul(374_761_393)
        .wrapping_add(gy.wrapping_mul(668_265_263));
    h = (h ^ (h >> 13)).wrapping_mul(1_274_126_177);
    h ^= h >> 16;
    ((h & 0x00FF_FFFF) as f32 / 16_777_216.0) * 2.0 - 1.0
}

#[inline]
pub fn apply_grain_px(
    r: f32,
    g: f32,
    b: f32,
    x: usize,
    y: usize,
    strength: f32,
    cell_size: f64,
) -> (f32, f32, f32) {
    let cell = cell_size.max(1.0);
    let gx = ((x as f64) / cell).floor().max(0.0) as u32;
    let gy = ((y as f64) / cell).floor().max(0.0) as u32;
    let n = hash_grain_coord(gx, gy);
    let lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    let delta = n * strength * (0.35 + 0.65 * (4.0 * lum * (1.0 - lum)));
    (
        (r + delta).clamp(0.0, 1.0),
        (g + delta).clamp(0.0, 1.0),
        (b + delta).clamp(0.0, 1.0),
    )
}

#[inline]
pub(crate) fn sample_cross_blur(
    src: &[u8],
    row: usize,
    row_up: usize,
    row_dn: usize,
    i: usize,
    il: usize,
    ir: usize,
) -> (f32, f32, f32) {
    let br = 0.25
        * (src[row + il] as f32
            + src[row + ir] as f32
            + src[row_up + i] as f32
            + src[row_dn + i] as f32)
        * INV_255;
    let bg = 0.25
        * (src[row + il + 1] as f32
            + src[row + ir + 1] as f32
            + src[row_up + i + 1] as f32
            + src[row_dn + i + 1] as f32)
        * INV_255;
    let bb = 0.25
        * (src[row + il + 2] as f32
            + src[row + ir + 2] as f32
            + src[row_up + i + 2] as f32
            + src[row_dn + i + 2] as f32)
        * INV_255;
    (br, bg, bb)
}

#[inline]
fn sample_cross_blur_5tap(
    src: &[u8],
    row: usize,
    row_up: usize,
    row_dn: usize,
    i: usize,
    il: usize,
    ir: usize,
) -> (f32, f32, f32) {
    const INV_6_255: f32 = 1.0 / (6.0 * 255.0);
    let br = (2.0 * src[row + i] as f32
        + src[row + il] as f32
        + src[row + ir] as f32
        + src[row_up + i] as f32
        + src[row_dn + i] as f32)
        * INV_6_255;
    let bg = (2.0 * src[row + i + 1] as f32
        + src[row + il + 1] as f32
        + src[row + ir + 1] as f32
        + src[row_up + i + 1] as f32
        + src[row_dn + i + 1] as f32)
        * INV_6_255;
    let bb = (2.0 * src[row + i + 2] as f32
        + src[row + il + 2] as f32
        + src[row + ir + 2] as f32
        + src[row_up + i + 2] as f32
        + src[row_dn + i + 2] as f32)
        * INV_6_255;
    (br, bg, bb)
}

fn process_pixels_parallel(raw: &mut Vec<u8>, w: usize, h: usize, ch: usize, e: &EditSettings) {
    if w == 0 || h == 0 {
        return;
    }

    // Pass 0 (Sprint 7): Spot Removal â€” Heal & Clone (post-geometry, pre-color grading)
    if e.has_spot_edits() {
        mastery::apply_spots_in_place(raw, w, h, ch, &e.spots);
    }

    let stride = w * ch;
    let curve_lut = if e.has_curve_edits() {
        let mut lut = [0.0_f32; CURVE_LUT_LEN];
        for (i, slot) in lut.iter_mut().enumerate() {
            *slot = apply_tone_curve_channel(i as f32 / ((CURVE_LUT_LEN - 1) as f32), e);
        }
        Some(lut)
    } else {
        None
    };
    let cal = if e.has_calibration_edits() {
        Some(CalibrationPrecomp::from_edits(e))
    } else {
        None
    };
    let point_lut = if e.has_point_curve_edits() {
        Some(build_point_curve_luts(e))
    } else {
        None
    };

    // Pass 1 (in-place): Camera Profile -> Extended HDR Basic & C1 Shoulder (v2) / Legacy (v1) ->
    // Camera Calibration -> Parametric & Point Curve -> HSL -> Legacy Dehaze (v1 only)
    if e.has_camera_profile_edit()
        || e.has_basic_edits()
        || e.has_calibration_edits()
        || e.has_curve_edits()
        || e.has_point_curve_edits()
        || e.has_hsl_edits()
        || e.bw_enabled
        || (e.dehaze != 0.0 && e.process_version <= 1)
    {
        raw.par_chunks_mut(stride).for_each(|row| {
            for px in row.chunks_exact_mut(ch) {
                let (r, g, b) = apply_color_stages_clamped(
                    px[0] as f32 * INV_255,
                    px[1] as f32 * INV_255,
                    px[2] as f32 * INV_255,
                    e,
                    curve_lut.as_ref(),
                    cal.as_ref(),
                    point_lut.as_ref(),
                );
                px[0] = to_u8(r);
                px[1] = to_u8(g);
                px[2] = to_u8(b);
            }
        });
    }

    // Pass 2.0 (ARCH-050): Spatial Dark Channel Prior Atmospheric Dehaze (v2+, right before Clarity/Texture)
    if e.process_version >= 2 && e.dehaze != 0.0 {
        dehaze_dcp::apply_dcp_dehaze_u8(raw, w, h, ch, e.dehaze as f32);
    }

    let split = SplitTonePrecomp::from_edits(e);
    let active_lut = resolve_active_lut3d(&e.lut3d);
    let vig = (e.vignette as f32) / 100.0;
    let inv_w = 1.0 / (w as f32);
    let inv_h = 1.0 / (h as f32);
    let radius = spatial_radius_px(w, h);
    let (tex_r1, tex_r2) = texture_radii_px(w, h);
    let has_clarity = e.clarity != 0.0;
    let has_texture = e.texture.abs() > 1e-4;
    let (w_max, h_max) = (w - 1, h - 1);

    // Pass 2a: Resolution-Normalized Clarity + Band-Pass Edge-Stopped Texture
    // (+ fused Post-Crop Vignette, 3-Way Color Grading & True 3D LUT)
    if has_clarity || has_texture {
        let cl = (e.clarity as f32) / 100.0;
        let tex = e.texture as f32;
        let src: &[u8] = raw;
        let mut dst = vec![0u8; raw.len()];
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
                    let i = x * ch;
                    let (mut r, mut g, mut b) = (
                        src[row + i] as f32 * INV_255,
                        src[row + i + 1] as f32 * INV_255,
                        src[row + i + 2] as f32 * INV_255,
                    );
                    if has_clarity {
                        let il = x.saturating_sub(radius) * ch;
                        let ir = (x + radius).min(w_max) * ch;
                        let (br, bg, bb) = sample_cross_blur(src, row, row_up, row_dn, i, il, ir);
                        let lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
                        let gain = cl * 0.85 * (4.0 * lum * (1.0 - lum));
                        r = (r + (r - br) * gain).clamp(0.0, 1.0);
                        g = (g + (g - bg) * gain).clamp(0.0, 1.0);
                        b = (b + (b - bb) * gain).clamp(0.0, 1.0);
                    }
                    if has_texture {
                        let il1 = x.saturating_sub(tex_r1) * ch;
                        let ir1 = (x + tex_r1).min(w_max) * ch;
                        let il2 = x.saturating_sub(tex_r2) * ch;
                        let ir2 = (x + tex_r2).min(w_max) * ch;
                        let blur1 = sample_cross_blur_5tap(src, row, row_u1, row_d1, i, il1, ir1);
                        let blur2 = sample_cross_blur_5tap(src, row, row_u2, row_d2, i, il2, ir2);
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
                    dst_row[i] = to_u8(r);
                    dst_row[i + 1] = to_u8(g);
                    dst_row[i + 2] = to_u8(b);
                    if ch == 4 {
                        dst_row[i + 3] = src[row + i + 3];
                    }
                }
            });
        *raw = dst;
    } else if vig != 0.0 || split.active || active_lut.is_some() {
        raw.par_chunks_mut(stride).enumerate().for_each(|(y, row)| {
            let v = (y as f32 + 0.5) * inv_h;
            for x in 0..w {
                let i = x * ch;
                let (mut r, mut g, mut b) = (
                    row[i] as f32 * INV_255,
                    row[i + 1] as f32 * INV_255,
                    row[i + 2] as f32 * INV_255,
                );
                if vig != 0.0 {
                    (r, g, b) = apply_vignette_px(r, g, b, (x as f32 + 0.5) * inv_w, v, vig);
                }
                if split.active {
                    (r, g, b) = split.apply(r, g, b);
                }
                if let Some((ref lut, intensity)) = active_lut {
                    (r, g, b) = apply_lut3d_pixel(r, g, b, lut.as_cube(), intensity);
                }
                row[i] = to_u8(r);
                row[i + 1] = to_u8(g);
                row[i + 2] = to_u8(b);
            }
        });
    }

    // Pass 2a.2 (ARCH-074): Physical 35mm Film Halation & Highlight Bloom (after 3D LUT, before Grain/Masks)
    if e.has_halation_edits() {
        halation::apply_halation_in_place(
            raw,
            w,
            h,
            ch,
            e.halation_amount as f32,
            e.halation_threshold as f32,
            e.halation_spread as f32,
        );
    }

    // Pass 2a.5 (Sprint 8 + Sprint 10): Edge-Preserving Noise Reduction & Multi-Scale Night Denoise
    // Applied in Spatial Stage immediately before Sharpness & Film Grain per Section 4.3.
    if e.has_active_denoise() {
        denoise::apply_denoise_in_place_with_options(
            raw,
            w,
            h,
            ch,
            e.nr_luminance as f32,
            e.nr_color as f32,
            e.nr_detail as f32,
            e.nr_smoothness as f32,
            e.nr_night_mode,
        );
    }

    // Pass 2b: Resolution-Normalized Sharpness (+ fused Deterministic Film Grain)
    let grain_strength = (e.grain_amount as f32 / 100.0) * 0.14;
    let grain_cell = grain_cell_size_px(w, h);
    if e.sharpness > 0.0 {
        let sharp_radius = sharpness_radius_px(w, h);
        let gain = (e.sharpness as f32 / 100.0) * 1.2;
        let src: &[u8] = raw;
        let mut dst = vec![0u8; raw.len()];
        dst.par_chunks_mut(stride)
            .enumerate()
            .for_each(|(y, dst_row)| {
                let row = y * stride;
                let row_up = y.saturating_sub(sharp_radius) * stride;
                let row_dn = (y + sharp_radius).min(h_max) * stride;
                for x in 0..w {
                    let i = x * ch;
                    let il = x.saturating_sub(sharp_radius) * ch;
                    let ir = (x + sharp_radius).min(w_max) * ch;
                    let (p0, p1, p2) = (
                        src[row + i] as f32 * INV_255,
                        src[row + i + 1] as f32 * INV_255,
                        src[row + i + 2] as f32 * INV_255,
                    );
                    let (br, bg, bb) = sample_cross_blur(src, row, row_up, row_dn, i, il, ir);
                    let mut r = (p0 + (p0 - br) * gain).clamp(0.0, 1.0);
                    let mut g = (p1 + (p1 - bg) * gain).clamp(0.0, 1.0);
                    let mut b = (p2 + (p2 - bb) * gain).clamp(0.0, 1.0);
                    if grain_strength > 0.0 {
                        (r, g, b) = apply_grain_px(r, g, b, x, y, grain_strength, grain_cell);
                    }
                    dst_row[i] = to_u8(r);
                    dst_row[i + 1] = to_u8(g);
                    dst_row[i + 2] = to_u8(b);
                    if ch == 4 {
                        dst_row[i + 3] = src[row + i + 3];
                    }
                }
            });
        *raw = dst;
    } else if grain_strength > 0.0 {
        raw.par_chunks_mut(stride).enumerate().for_each(|(y, row)| {
            for x in 0..w {
                let i = x * ch;
                let (r, g, b) = apply_grain_px(
                    row[i] as f32 * INV_255,
                    row[i + 1] as f32 * INV_255,
                    row[i + 2] as f32 * INV_255,
                    x,
                    y,
                    grain_strength,
                    grain_cell,
                );
                row[i] = to_u8(r);
                row[i + 1] = to_u8(g);
                row[i + 2] = to_u8(b);
            }
        });
    }

    // Pass 3 (Sprint 5): Local Adjustment Masks in post-crop normalized UV
    if e.has_active_masks() {
        masks::apply_masks_in_place(raw, w, h, ch, &e.masks);
    }
}

/// Consuming variant of `apply_edits_to_image` avoiding redundant full-frame clones on export
/// so peak RAM for a 45MP image stays well under 500 MB.
pub fn apply_edits_to_image_owned(img: DynamicImage, edits: &EditSettings) -> DynamicImage {
    let clamped = edits.clamped();
    if clamped.is_identity() {
        return match img {
            DynamicImage::ImageRgb8(_) | DynamicImage::ImageRgba8(_) => img,
            _ if img.color().has_alpha() => DynamicImage::ImageRgba8(img.into_rgba8()),
            _ => DynamicImage::ImageRgb8(img.into_rgb8()),
        };
    }
    let lens_img = if clamped.has_lens_edits() {
        apply_lens_corrections_owned(img, &clamped)
    } else {
        img
    };
    let geom_img = apply_geometry_owned(lens_img, &clamped);
    let has_color = clamped.has_camera_profile_edit()
        || clamped.has_basic_edits()
        || clamped.has_calibration_edits()
        || clamped.has_curve_edits()
        || clamped.has_point_curve_edits()
        || clamped.has_spot_edits()
        || clamped.has_hsl_edits()
        || clamped.bw_enabled
        || clamped.has_effects_edits()
        || clamped.has_split_toning_edits()
        || clamped.has_lut3d_edits()
        || clamped.has_halation_edits()
        || clamped.has_active_denoise()
        || clamped.has_detail_edits()
        || clamped.has_active_masks();
    if !has_color {
        return match geom_img {
            DynamicImage::ImageRgb8(_) | DynamicImage::ImageRgba8(_) => geom_img,
            _ if geom_img.color().has_alpha() => DynamicImage::ImageRgba8(geom_img.into_rgba8()),
            _ => DynamicImage::ImageRgb8(geom_img.into_rgb8()),
        };
    }
    if geom_img.color().has_alpha() {
        let buf = geom_img.into_rgba8();
        let (w, h) = buf.dimensions();
        let mut raw = buf.into_raw();
        process_pixels_parallel(&mut raw, w as usize, h as usize, 4, &clamped);
        DynamicImage::ImageRgba8(RgbaImage::from_raw(w, h, raw).expect("RGBA buffer size mismatch"))
    } else {
        let buf = geom_img.into_rgb8();
        let (w, h) = buf.dimensions();
        let mut raw = buf.into_raw();
        process_pixels_parallel(&mut raw, w as usize, h as usize, 3, &clamped);
        DynamicImage::ImageRgb8(RgbImage::from_raw(w, h, raw).expect("RGB buffer size mismatch"))
    }
}

/// Applies the full non-destructive pipeline across a borrowed `DynamicImage`, preserving alpha.
pub fn apply_edits_to_image(img: &DynamicImage, edits: &EditSettings) -> DynamicImage {
    apply_edits_to_image_owned(img.clone(), edits)
}
