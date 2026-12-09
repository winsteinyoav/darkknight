use image::{DynamicImage, RgbImage, RgbaImage};
use rayon::prelude::*;

use crate::imaging::color_math::smoothstep;
use crate::imaging::geometry::{apply_fused_geometry_and_lens_warp_f32, warp_alpha_plane_u8};
use crate::imaging::pipeline_hdr16::run_f32_pipeline_stages;
use crate::models::EditSettings;

pub use crate::imaging::color_math::{
    apply_adaptive_c1_shoulder, apply_bw_mix, apply_camera_profile, apply_color_grading_3way,
    apply_dehaze, apply_edits_to_rgb, apply_hsl_adjustments, apply_hsl_adjustments_v2,
    apply_split_toning, apply_tone_curve_channel, build_bradford_wb_matrix, hsl_to_rgb,
    linear_to_srgb, rgb_to_hsl, srgb_to_linear,
};
pub use crate::imaging::geometry::{
    apply_fused_geometry_and_lens_warp_f32 as fused_geometry_and_lens_warp_f32, perspective_rgb16,
    warp_perspective_uv,
};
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

/// Legacy integer Clarity spatial radius (`max(1, round(0.002 * max(width, height)))`).
#[inline]
pub fn spatial_radius_px(width: usize, height: usize) -> usize {
    (0.002 * width.max(height) as f32).round().max(1.0) as usize
}

/// Scale-invariant continuous Clarity Gaussian sigma (`v0.82.0`):
/// `clarity_sigma = clamp(long_edge * 0.0022, 1.0, 28.0)`.
#[inline]
pub fn clarity_sigma_px(width: usize, height: usize) -> f32 {
    (width.max(height) as f32 * 0.0022).clamp(1.0, 28.0)
}

/// Legacy integer Band-Pass `Texture` DoG radii (`ARCH-046`):
/// `r1 = max(1, round(0.0012 * max(w, h)))`, `r2 = max(2, round(0.0036 * max(w, h)))`.
#[inline]
pub fn texture_radii_px(width: usize, height: usize) -> (usize, usize) {
    let edge = width.max(height) as f32;
    let r1 = (0.0012 * edge).round().max(1.0) as usize;
    let r2 = (0.0036 * edge).round().max(2.0) as usize;
    (r1, r2)
}

/// Scale-invariant continuous Band-Pass `Texture` DoG radii (`v0.82.0`):
/// `r1 = clamp(long_edge * 0.0008, 0.75, 10.0)`, `r2 = r1 * 2.6`.
#[inline]
pub fn texture_radii_f32(width: usize, height: usize) -> (f32, f32) {
    let r1 = (width.max(height) as f32 * 0.0008).clamp(0.75, 10.0);
    (r1, r1 * 2.6)
}

/// Band-Pass Edge-Stopped `Texture` single-pixel update (`ARCH-046`, legacy `v1` gain `1.45`).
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

/// Band-Pass Edge-Aware `Texture` v2 single-pixel update (`v0.82.0`) matching WebGL2 & TS CPU:
/// `tex_gain = 1.60` + positive-only micro-noise gate `smoothstep(0.008, 0.022, d_l)`.
#[inline]
pub fn apply_texture_v2_px(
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
    let bp_r = blur1.0 - blur2.0;
    let bp_g = blur1.1 - blur2.1;
    let bp_b = blur1.2 - blur2.2;
    let dl = (0.2126 * bp_r + 0.7152 * bp_g + 0.0722 * bp_b).abs();
    let edge_stop = (-(dl / 0.22).powi(2)).exp();
    let tex_noise_gate = if texture > 0.0 {
        smoothstep(0.008, 0.022, dl)
    } else {
        1.0
    };
    let scale = (texture / 100.0) * 1.60 * edge_stop * tex_noise_gate;
    (
        (r + bp_r.clamp(-0.18, 0.18) * scale).clamp(0.0, 1.0),
        (g + bp_g.clamp(-0.18, 0.18) * scale).clamp(0.0, 1.0),
        (b + bp_b.clamp(-0.18, 0.18) * scale).clamp(0.0, 1.0),
    )
}

/// Legacy integer Sharpness neighbor tap radius (`max(1, round(0.001 * max(width, height)))`).
#[inline]
pub fn sharpness_radius_px(width: usize, height: usize) -> usize {
    (0.001 * width.max(height) as f32).round().max(1.0) as usize
}

/// Scale-invariant continuous Sharpness Gaussian blur radius (`v0.82.0`):
/// `sharp_rad = clamp(long_edge * 0.00085, 0.75, 10.0)`.
#[inline]
pub fn sharpness_radius_f32(width: usize, height: usize) -> f32 {
    (width.max(height) as f32 * 0.00085).clamp(0.75, 10.0)
}

/// Legacy quantized deterministic film grain cell size (`process_version <= 1`):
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

/// Legacy quantized deterministic film grain (`process_version <= 1` parity).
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

/// Continuous UV-normalized bilinearly interpolated resolution-independent film grain (`v0.82.0`):
/// `grid_freq = 900.0 / (1.0 + grain_size / 25.0)` cells across the long edge so 1200px, 2400px,
/// 4800px, and 54MP exports render identical physical grain size and perceptual RMS strength.
#[inline]
#[allow(clippy::too_many_arguments)]
pub fn apply_grain_uv_px(
    r: f32,
    g: f32,
    b: f32,
    x: usize,
    y: usize,
    w: usize,
    h: usize,
    strength: f32,
    grain_size: f32,
) -> (f32, f32, f32) {
    let long_edge = (w.max(h) as f32).max(1.0);
    let gs = if grain_size.is_finite() {
        grain_size.clamp(0.0, 100.0)
    } else {
        25.0
    };
    let grid_freq = 900.0_f32 / (1.0 + gs / 25.0);
    let gx_f = ((x as f32 + 0.5) / long_edge) * grid_freq;
    let gy_f = ((y as f32 + 0.5) / long_edge) * grid_freq;
    let ix = gx_f.floor().max(0.0) as u32;
    let iy = gy_f.floor().max(0.0) as u32;
    let fx = gx_f - gx_f.floor();
    let fy = gy_f - gy_f.floor();

    let n00 = hash_grain_coord(ix, iy);
    let n10 = hash_grain_coord(ix.wrapping_add(1), iy);
    let n01 = hash_grain_coord(ix, iy.wrapping_add(1));
    let n11 = hash_grain_coord(ix.wrapping_add(1), iy.wrapping_add(1));
    let top = n00 + (n10 - n00) * fx;
    let bot = n01 + (n11 - n01) * fx;
    // Bilinear value noise has 2/3 the RMS of point-sampled uniform noise; 1.5x restores canonical RMS.
    let n = ((top + (bot - top) * fy) * 1.5).clamp(-1.0, 1.0);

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
fn has_post_warp_pixel_stages(clamped: &EditSettings) -> bool {
    clamped.has_camera_profile_edit()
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
        || clamped.has_active_masks()
}

/// Quantizes a packed `f32` RGB buffer ONCE to interleaved `u8` RGB/RGBA with deterministic
/// TPDF dithering (zero dither on identity or untouched pixels outside local masks).
fn quantize_f32_buf_to_u8(
    buf: &[f32],
    pre_mask_ref: Option<&[f32]>,
    alpha_plane: Option<&[u8]>,
    w: usize,
    h: usize,
    e: &EditSettings,
) -> Vec<u8> {
    let ch = if alpha_plane.is_some() { 4 } else { 3 };
    let apply_global_tpdf = has_global_tone_or_color_edits_for_dither(e);
    let apply_masked_tpdf = !apply_global_tpdf && e.process_version >= 2 && e.has_active_masks();
    let dst_stride = w * ch;
    let src_stride = w * 3;
    let mut out = vec![0u8; h * dst_stride];

    out.par_chunks_exact_mut(dst_stride)
        .enumerate()
        .for_each(|(y, dst_row)| {
            let src_row = &buf[y * src_stride..(y + 1) * src_stride];
            let ref_row = pre_mask_ref.map(|r| &r[y * src_stride..(y + 1) * src_stride]);
            let a_row = alpha_plane.map(|a| &a[y * w..(y + 1) * w]);
            for x in 0..w {
                let si = x * 3;
                let di = x * ch;
                let dither = if apply_global_tpdf {
                    compute_tpdf_dither_offset(x, y)
                } else if apply_masked_tpdf {
                    let changed = if let Some(rr) = ref_row {
                        (src_row[si] - rr[si]).abs() > 1e-6
                            || (src_row[si + 1] - rr[si + 1]).abs() > 1e-6
                            || (src_row[si + 2] - rr[si + 2]).abs() > 1e-6
                    } else {
                        true
                    };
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
                if let Some(ar) = a_row {
                    dst_row[di + 3] = ar[x];
                }
            }
        });
    out
}

/// Consuming single-conversion full-`f32` non-destructive pipeline (`v0.82.0`):
/// converts input `DynamicImage` to `f32` ONCE, executes fused single-pass Catmull-Rom bicubic
/// geometry + optical lens warp (zero multi-warp blur compounding!), runs ALL color/spatial/mask
/// stages in `f32`, and quantizes ONCE to `u8` with deterministic TPDF dithering.
pub fn apply_edits_to_image_owned(img: DynamicImage, edits: &EditSettings) -> DynamicImage {
    let clamped = edits.clamped();
    if clamped.is_identity() {
        return match img {
            DynamicImage::ImageRgb8(_) | DynamicImage::ImageRgba8(_) => img,
            _ if img.color().has_alpha() => DynamicImage::ImageRgba8(img.into_rgba8()),
            _ => DynamicImage::ImageRgb8(img.into_rgb8()),
        };
    }

    let has_alpha = img.color().has_alpha();
    let (w, h, mut buf, mut alpha_plane) = if has_alpha {
        let rgba = img.into_rgba8();
        let (w, h) = rgba.dimensions();
        let raw = rgba.into_raw();
        let npix = (w as usize) * (h as usize);
        let mut rgb_f32 = vec![0.0_f32; npix * 3];
        let mut alpha = vec![255u8; npix];
        rgb_f32
            .par_chunks_exact_mut(3)
            .zip(alpha.par_iter_mut())
            .zip(raw.par_chunks_exact(4))
            .for_each(|((dst, a_dst), src)| {
                dst[0] = src[0] as f32 * INV_255;
                dst[1] = src[1] as f32 * INV_255;
                dst[2] = src[2] as f32 * INV_255;
                *a_dst = src[3];
            });
        (w, h, rgb_f32, Some(alpha))
    } else {
        let rgb = img.into_rgb8();
        let (w, h) = rgb.dimensions();
        let raw = rgb.into_raw();
        let mut rgb_f32 = vec![0.0_f32; raw.len()];
        rgb_f32
            .par_iter_mut()
            .zip(raw.par_iter())
            .for_each(|(dst, &src)| {
                *dst = src as f32 * INV_255;
            });
        (w, h, rgb_f32, None)
    };

    if w == 0 || h == 0 {
        return if has_alpha {
            DynamicImage::ImageRgba8(RgbaImage::new(w, h))
        } else {
            DynamicImage::ImageRgb8(RgbImage::new(w, h))
        };
    }

    // 1. Single-pass fused Catmull-Rom bicubic geometry + optical lens warp (zero multi-warp blur!)
    let (out_w, out_h) = if clamped.has_lens_edits() || clamped.has_geometry_edits() {
        let (warped, gw, gh) =
            apply_fused_geometry_and_lens_warp_f32(buf, w, h, &clamped, false);
        buf = warped;
        if let Some(ref a) = alpha_plane {
            let (wa, _, _) = warp_alpha_plane_u8(a, w, h, &clamped);
            alpha_plane = Some(wa);
        }
        (gw, gh)
    } else {
        (w, h)
    };

    // 2. Full-precision f32 color, spatial, retouch, denoise, grain & local mask stages
    let has_color = has_post_warp_pixel_stages(&clamped);
    let need_masked_ref = has_color
        && !has_global_tone_or_color_edits_for_dither(&clamped)
        && clamped.process_version >= 2
        && clamped.has_active_masks();
    let pre_mask_ref = need_masked_ref.then(|| buf.clone());

    if has_color {
        run_f32_pipeline_stages(&mut buf, out_w as usize, out_h as usize, &clamped, false);
    }

    // 3. Single final quantization to u8 with deterministic TPDF dithering
    let out_raw = quantize_f32_buf_to_u8(
        &buf,
        pre_mask_ref.as_deref(),
        alpha_plane.as_deref(),
        out_w as usize,
        out_h as usize,
        &clamped,
    );

    if has_alpha {
        DynamicImage::ImageRgba8(
            RgbaImage::from_raw(out_w, out_h, out_raw).expect("RGBA buffer size mismatch"),
        )
    } else {
        DynamicImage::ImageRgb8(
            RgbImage::from_raw(out_w, out_h, out_raw).expect("RGB buffer size mismatch"),
        )
    }
}

/// Applies the full non-destructive pipeline across a borrowed `DynamicImage`, preserving alpha.
pub fn apply_edits_to_image(img: &DynamicImage, edits: &EditSettings) -> DynamicImage {
    apply_edits_to_image_owned(img.clone(), edits)
}
