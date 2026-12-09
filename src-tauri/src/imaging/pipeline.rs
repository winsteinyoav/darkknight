use image::{DynamicImage, RgbImage, RgbaImage};
use rayon::prelude::*;

use crate::imaging::color_math::smoothstep;
use crate::imaging::geometry::apply_geometry_owned;
use crate::imaging::lens::apply_lens_corrections_owned;
use crate::imaging::pipeline_hdr16::run_f32_pipeline_stages;
use crate::models::EditSettings;

pub use crate::imaging::color_math::{
    apply_adaptive_c1_shoulder, apply_bw_mix, apply_camera_profile, apply_color_grading_3way,
    apply_dehaze, apply_edits_to_rgb, apply_hsl_adjustments, apply_hsl_adjustments_v2,
    apply_split_toning, apply_tone_curve_channel, build_bradford_wb_matrix, hsl_to_rgb,
    linear_to_srgb, rgb_to_hsl, srgb_to_linear,
};
pub use crate::imaging::geometry::{perspective_rgb16, warp_perspective_uv};
pub use crate::imaging::pipeline_hdr16::{
    apply_edits_f32_linear, apply_edits_f32_linear_to_rgb16, apply_edits_to_dynamic_image_u16,
    apply_edits_to_rgb16,
};

const INV_255: f32 = 1.0 / 255.0;

/// Deterministic integer hash in `[0, 1)` matching TS `hashDitherU01` and WebGL2 GLSL.
#[inline]
fn hash_dither_u01(px: u32, py: u32, salt: u32) -> f32 {
    let mut h = px
        .wrapping_mul(374_761_393)
        .wrapping_add(py.wrapping_mul(668_265_263))
        .wrapping_add(salt.wrapping_mul(1_442_695_041));
    h = (h ^ (h >> 13)).wrapping_mul(1_274_126_177);
    h ^= h >> 16;
    (h & 0x00FF_FFFF) as f32 / 16_777_216.0
}

/// Deterministic zero-mean achromatic TPDF dither offset `(h1 - h2) / 255.0` in `(-1/255, +1/255)`
/// matching TS `computeTpdfDitherOffset` and WebGL2 Pass 2 GLSL.
#[inline]
pub fn compute_tpdf_dither_offset(x: usize, y: usize) -> f32 {
    (hash_dither_u01(x as u32, y as u32, 1) - hash_dither_u01(x as u32, y as u32, 2)) * INV_255
}

/// Returns `true` when `process_version >= 2` and any GLOBAL tone/color/curve/grading/vignette/
/// dehaze/calibration/LUT/halation edit is active.
#[inline]
fn has_global_tone_or_color_edits_for_dither(e: &EditSettings) -> bool {
    if e.process_version <= 1 {
        return false;
    }
    e.has_camera_profile_edit()
        || e.has_basic_edits()
        || e.has_calibration_edits()
        || e.has_curve_edits()
        || e.has_point_curve_edits()
        || e.has_hsl_edits()
        || e.bw_enabled
        || e.dehaze.abs() > 1e-4
        || e.clarity.abs() > 1e-4
        || e.texture.abs() > 1e-4
        || e.vignette.abs() > 1e-4
        || e.has_split_toning_edits()
        || e.has_lut3d_edits()
        || e.has_halation_edits()
}

/// Returns `true` when `process_version >= 2` and any tone/color/curve/grading/vignette/
/// dehaze/calibration/LUT/halation/mask edit is active (exact parity with TS `hasToneOrColorEditsForDither`).
#[inline]
pub fn has_tone_or_color_edits_for_dither(e: &EditSettings) -> bool {
    if e.process_version <= 1 {
        return false;
    }
    has_global_tone_or_color_edits_for_dither(e) || e.has_active_masks()
}

#[inline]
fn quantize_f32_to_u8_dithered(v: f32, tpdf_offset: f32) -> u8 {
    if !v.is_finite() || v <= 0.0 {
        return 0;
    }
    if v >= 1.0 {
        return 255;
    }
    let dithered = if v > 0.002 && v < 0.998 {
        (v + tpdf_offset).clamp(0.0, 1.0)
    } else {
        v
    };
    (dithered * 255.0).round() as u8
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

/// Single-conversion full-`f32` pixel pipeline (v0.81.0): converts input `u8` RGB/RGBA to a
/// single working `Vec<f32>` RGB buffer ONCE, runs ALL spot/color/curve/HSL/grading/spatial/mask
/// stages in `f32` with ZERO intermediate `u8` round-trips, and quantizes back to `u8` ONCE at
/// the very end with deterministic TPDF dithering (preserving alpha verbatim when `ch == 4`).
fn process_pixels_parallel(raw: &mut Vec<u8>, w: usize, h: usize, ch: usize, e: &EditSettings) {
    if w == 0 || h == 0 || ch < 3 {
        return;
    }

    let expected = w.saturating_mul(h).saturating_mul(ch);
    if raw.len() < expected {
        return;
    }

    // 1. Convert input u8 RGB/RGBA -> single working f32 RGB buffer ONCE
    let mut buf = vec![0.0_f32; w * h * 3];
    buf.par_chunks_exact_mut(3)
        .zip(raw[..expected].par_chunks_exact(ch))
        .for_each(|(dst, src)| {
            dst[0] = src[0] as f32 * INV_255;
            dst[1] = src[1] as f32 * INV_255;
            dst[2] = src[2] as f32 * INV_255;
        });

    // 2. Execute ALL stages end-to-end in f32 (zero intermediate u8 round-trips!)
    run_f32_pipeline_stages(&mut buf, w, h, e, false);

    // 3. Quantize ONCE to u8 with deterministic TPDF dithering `(h1 - h2) / 255.0`
    //    for interior pixels when non-identity v2 tone/color edits are active (zero dither on identity,
    //    and zero dither on untouched pixels outside local masks when only local masks are active!).
    let apply_global_tpdf = has_global_tone_or_color_edits_for_dither(e);
    let apply_masked_tpdf = !apply_global_tpdf && e.process_version >= 2 && e.has_active_masks();
    let dst_stride = w * ch;
    let src_stride = w * 3;
    raw[..expected]
        .par_chunks_exact_mut(dst_stride)
        .enumerate()
        .for_each(|(y, dst_row)| {
            let src_row = &buf[y * src_stride..(y + 1) * src_stride];
            for x in 0..w {
                let si = x * 3;
                let di = x * ch;
                let dither = if apply_global_tpdf {
                    compute_tpdf_dither_offset(x, y)
                } else if apply_masked_tpdf {
                    let changed = (src_row[si] - dst_row[di] as f32 * INV_255).abs() > 1e-6
                        || (src_row[si + 1] - dst_row[di + 1] as f32 * INV_255).abs() > 1e-6
                        || (src_row[si + 2] - dst_row[di + 2] as f32 * INV_255).abs() > 1e-6;
                    if changed {
                        compute_tpdf_dither_offset(x, y)
                    } else {
                        0.0
                    }
                } else {
                    0.0
                };
                dst_row[di] = quantize_f32_to_u8_dithered(src_row[si], dither);
                dst_row[di + 1] = quantize_f32_to_u8_dithered(src_row[si + 1], dither);
                dst_row[di + 2] = quantize_f32_to_u8_dithered(src_row[si + 2], dither);
            }
        });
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
