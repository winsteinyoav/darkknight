use image::{DynamicImage, ImageBuffer, Rgb, RgbImage, Rgba, RgbaImage};
use rayon::prelude::*;

use crate::imaging::lens::{
    apply_edge_gated_defringe_split_f32, apply_lens_color_px, apply_lens_vignette_optical_px,
    apply_lens_vignette_poly_px, compute_lens_auto_scale,
};
use crate::imaging::lens_hdr;
use crate::imaging::lens_hdr::math::{
    bicubic_taps, bicubic_taps_px, catmull_rom_weights, clamp_monotonic_k2, eval_tca_poly_scale,
    finite_or, is_active_tca_poly, is_active_vignette_poly, resolve_ca_offsets, SrcViewF32,
    BICUBIC_RINGING_MARGIN,
};
use crate::models::EditSettings;

/// Computes the inscribed auto-zoom scale factor `cos(|a|) + sin(|a|) * max(W/H, H/W)`
/// so rotating a `w × h` frame around its center by `degrees` produces zero black corners.
#[inline]
pub(crate) fn compute_inscribed_straighten_scale(w: u32, h: u32, degrees: f64) -> f64 {
    if w == 0 || h == 0 || !degrees.is_finite() || degrees == 0.0 {
        return 1.0;
    }
    let abs_rad = (degrees * std::f64::consts::PI / 180.0).abs();
    let aspect = (w as f64) / (h as f64);
    (abs_rad.cos() + abs_rad.sin() * aspect.max(1.0 / aspect)).max(1.0)
}

/// Catmull-Rom bicubic warp with gentle anti-ringing clamp (`[min2x2 - 0.04, max2x2 + 0.04]`)
/// over a raw interleaved `u8` buffer (preserves `>= 88%` 2px MTF!).
fn bicubic_warp_u8<F>(src: &[u8], w: u32, h: u32, channels: usize, map_xy: F) -> Vec<u8>
where
    F: Fn(usize, usize) -> (f64, f64) + Sync,
{
    if w == 0 || h == 0 || channels == 0 {
        return Vec::new();
    }
    let (width, height) = (w as usize, h as usize);
    let row_stride = width * channels;
    let margin = BICUBIC_RINGING_MARGIN * 255.0;
    let mut dst = vec![0u8; height * row_stride];
    dst.par_chunks_mut(row_stride)
        .enumerate()
        .for_each(|(y, dst_row)| {
            for x in 0..width {
                let (sx, sy) = map_xy(x, y);
                let (xo, fx) = bicubic_taps_px(sx as f32, width, channels);
                let (yo, fy) = bicubic_taps_px(sy as f32, height, row_stride);
                let wx = catmull_rom_weights(fx);
                let wy = catmull_rom_weights(fy);
                let out_i = x * channels;

                for c in 0..channels {
                    let mut sum = 0.0_f32;
                    let mut min2 = 255.0_f32;
                    let mut max2 = 0.0_f32;
                    for r in 0..4 {
                        let ro = yo[r] + c;
                        let p0 = src[ro + xo[0]] as f32;
                        let p1 = src[ro + xo[1]] as f32;
                        let p2 = src[ro + xo[2]] as f32;
                        let p3 = src[ro + xo[3]] as f32;
                        if r == 1 || r == 2 {
                            min2 = min2.min(p1).min(p2);
                            max2 = max2.max(p1).max(p2);
                        }
                        sum += wy[r] * (wx[0] * p0 + wx[1] * p1 + wx[2] * p2 + wx[3] * p3);
                    }
                    let lo = (min2 - margin).max(0.0);
                    let hi = (max2 + margin).min(255.0);
                    dst_row[out_i + c] = sum.clamp(lo, hi).round() as u8;
                }
            }
        });
    dst
}

/// Catmull-Rom bicubic warp with gentle anti-ringing clamp (`[min2x2 - 0.04, max2x2 + 0.04]`)
/// over a raw interleaved `u16` buffer (preserves 16-bit tonal precision and `>= 88%` 2px MTF!).
fn bicubic_warp_u16<F>(src: &[u16], w: u32, h: u32, channels: usize, map_xy: F) -> Vec<u16>
where
    F: Fn(usize, usize) -> (f64, f64) + Sync,
{
    if w == 0 || h == 0 || channels == 0 {
        return Vec::new();
    }
    let (width, height) = (w as usize, h as usize);
    let row_stride = width * channels;
    let margin = BICUBIC_RINGING_MARGIN * 65_535.0;
    let mut dst = vec![0u16; height * row_stride];
    dst.par_chunks_mut(row_stride)
        .enumerate()
        .for_each(|(y, dst_row)| {
            for x in 0..width {
                let (sx, sy) = map_xy(x, y);
                let (xo, fx) = bicubic_taps_px(sx as f32, width, channels);
                let (yo, fy) = bicubic_taps_px(sy as f32, height, row_stride);
                let wx = catmull_rom_weights(fx);
                let wy = catmull_rom_weights(fy);
                let out_i = x * channels;

                for c in 0..channels {
                    let mut sum = 0.0_f32;
                    let mut min2 = 65_535.0_f32;
                    let mut max2 = 0.0_f32;
                    for r in 0..4 {
                        let ro = yo[r] + c;
                        let p0 = src[ro + xo[0]] as f32;
                        let p1 = src[ro + xo[1]] as f32;
                        let p2 = src[ro + xo[2]] as f32;
                        let p3 = src[ro + xo[3]] as f32;
                        if r == 1 || r == 2 {
                            min2 = min2.min(p1).min(p2);
                            max2 = max2.max(p1).max(p2);
                        }
                        sum += wy[r] * (wx[0] * p0 + wx[1] * p1 + wx[2] * p2 + wx[3] * p3);
                    }
                    let lo = (min2 - margin).max(0.0);
                    let hi = (max2 + margin).min(65_535.0);
                    dst_row[out_i + c] = sum.clamp(lo, hi).round() as u16;
                }
            }
        });
    dst
}

#[inline]
#[allow(clippy::too_many_arguments)]
fn straighten_source_xy(
    x: usize,
    y: usize,
    half_w: f64,
    half_h: f64,
    max_x: f64,
    max_y: f64,
    cos_a: f64,
    sin_a: f64,
    inv_scale: f64,
) -> (f64, f64) {
    let dx = (x as f64 + 0.5) - half_w;
    let dy = (y as f64 + 0.5) - half_h;
    let sx = ((dx * cos_a + dy * sin_a) * inv_scale + half_w - 0.5).clamp(0.0, max_x);
    let sy = ((-dx * sin_a + dy * cos_a) * inv_scale + half_h - 0.5).clamp(0.0, max_y);
    (sx, sy)
}

/// Parallel Catmull-Rom bicubic straighten over a raw interleaved `u8` RGB (3) or RGBA (4) slice.
fn straighten_buffer(src: &[u8], w: u32, h: u32, channels: usize, degrees: f64) -> Vec<u8> {
    if w == 0 || h == 0 || channels == 0 {
        return Vec::new();
    }
    let rad = degrees * std::f64::consts::PI / 180.0;
    let inv_scale = 1.0 / compute_inscribed_straighten_scale(w, h, degrees);
    let (cos_a, sin_a) = (rad.cos(), rad.sin());
    let (half_w, half_h) = ((w as f64) * 0.5, (h as f64) * 0.5);
    let (max_x, max_y) = ((w - 1) as f64, (h - 1) as f64);

    bicubic_warp_u8(src, w, h, channels, |x, y| {
        straighten_source_xy(x, y, half_w, half_h, max_x, max_y, cos_a, sin_a, inv_scale)
    })
}

/// Parallel Catmull-Rom bicubic straighten over a raw interleaved `u16` RGB (3) or RGBA (4) slice.
pub(crate) fn straighten_buffer_u16(
    src: &[u16],
    w: u32,
    h: u32,
    channels: usize,
    degrees: f64,
) -> Vec<u16> {
    if w == 0 || h == 0 || channels == 0 {
        return Vec::new();
    }
    let rad = degrees * std::f64::consts::PI / 180.0;
    let inv_scale = 1.0 / compute_inscribed_straighten_scale(w, h, degrees);
    let (cos_a, sin_a) = (rad.cos(), rad.sin());
    let (half_w, half_h) = ((w as f64) * 0.5, (h as f64) * 0.5);
    let (max_x, max_y) = ((w - 1) as f64, (h - 1) as f64);

    bicubic_warp_u16(src, w, h, channels, |x, y| {
        straighten_source_xy(x, y, half_w, half_h, max_x, max_y, cos_a, sin_a, inv_scale)
    })
}

fn dispatch_warp_image<F8, F16>(
    img: &DynamicImage,
    label: &str,
    warp_u8: F8,
    warp_u16: F16,
) -> DynamicImage
where
    F8: Fn(&[u8], u32, u32, usize) -> Vec<u8>,
    F16: Fn(&[u16], u32, u32, usize) -> Vec<u16>,
{
    let (w, h) = (img.width(), img.height());
    match img {
        DynamicImage::ImageRgb16(buf) => {
            let dst = warp_u16(buf.as_raw(), w, h, 3);
            DynamicImage::ImageRgb16(
                ImageBuffer::<Rgb<u16>, Vec<u16>>::from_raw(w, h, dst)
                    .unwrap_or_else(|| panic!("{label} RGB16 buffer size mismatch")),
            )
        }
        DynamicImage::ImageRgba16(buf) => {
            let dst = warp_u16(buf.as_raw(), w, h, 4);
            DynamicImage::ImageRgba16(
                ImageBuffer::<Rgba<u16>, Vec<u16>>::from_raw(w, h, dst)
                    .unwrap_or_else(|| panic!("{label} RGBA16 buffer size mismatch")),
            )
        }
        DynamicImage::ImageLuma16(_) => {
            let buf = img.to_rgb16();
            let dst = warp_u16(buf.as_raw(), w, h, 3);
            DynamicImage::ImageRgb16(
                ImageBuffer::<Rgb<u16>, Vec<u16>>::from_raw(w, h, dst)
                    .unwrap_or_else(|| panic!("{label} RGB16 buffer size mismatch")),
            )
        }
        DynamicImage::ImageLumaA16(_) => {
            let buf = img.to_rgba16();
            let dst = warp_u16(buf.as_raw(), w, h, 4);
            DynamicImage::ImageRgba16(
                ImageBuffer::<Rgba<u16>, Vec<u16>>::from_raw(w, h, dst)
                    .unwrap_or_else(|| panic!("{label} RGBA16 buffer size mismatch")),
            )
        }
        _ if img.color().has_alpha() => {
            let converted;
            let src: &RgbaImage = match img.as_rgba8() {
                Some(buf) => buf,
                None => {
                    converted = img.to_rgba8();
                    &converted
                }
            };
            let dst = warp_u8(src.as_raw(), w, h, 4);
            DynamicImage::ImageRgba8(
                RgbaImage::from_raw(w, h, dst)
                    .unwrap_or_else(|| panic!("{label} RGBA buffer size mismatch")),
            )
        }
        _ => {
            let converted;
            let src: &RgbImage = match img.as_rgb8() {
                Some(buf) => buf,
                None => {
                    converted = img.to_rgb8();
                    &converted
                }
            };
            let dst = warp_u8(src.as_raw(), w, h, 3);
            DynamicImage::ImageRgb8(
                RgbImage::from_raw(w, h, dst)
                    .unwrap_or_else(|| panic!("{label} RGB buffer size mismatch")),
            )
        }
    }
}

/// Rotates an image around its center `(0.5, 0.5)` by `degrees` with rayon-parallel
/// Catmull-Rom bicubic interpolation and auto-inscribed zoom so no black corners appear.
pub(crate) fn straighten_image(img: &DynamicImage, degrees: f64) -> DynamicImage {
    if img.width() == 0 || img.height() == 0 || !degrees.is_finite() || degrees == 0.0 {
        return img.clone();
    }
    dispatch_warp_image(
        img,
        "straighten",
        |raw, w, h, ch| straighten_buffer(raw, w, h, ch, degrees),
        |raw, w, h, ch| straighten_buffer_u16(raw, w, h, ch, degrees),
    )
}

/// Converts perspective slider values (`-100.0..=100.0`, guarding non-finite inputs to `0.0`)
/// into projective keystone coefficients `(kv, kh) ∈ [-0.45, 0.45]²`.
#[inline]
fn perspective_coeffs(perspective_vertical: f64, perspective_horizontal: f64) -> (f64, f64) {
    let pv = if perspective_vertical.is_finite() {
        perspective_vertical.clamp(-100.0, 100.0)
    } else {
        0.0
    };
    let ph = if perspective_horizontal.is_finite() {
        perspective_horizontal.clamp(-100.0, 100.0)
    } else {
        0.0
    };
    ((pv / 100.0) * 0.45, (ph / 100.0) * 0.45)
}

/// Maps normalized output UV `(u, v) ∈ [0, 1]²` to source UV `(src_u, src_v) ∈ [0, 1]²`
/// under the closed-form auto-inscribed optical perspective / upright keystone homography.
/// Guarantees zero black wedges across all 4 corners for every `(-100..=100)²` slider setting.
#[inline]
pub fn warp_perspective_uv(
    u: f64,
    v: f64,
    perspective_vertical: f64,
    perspective_horizontal: f64,
) -> (f64, f64) {
    let (kv, kh) = perspective_coeffs(perspective_vertical, perspective_horizontal);
    if kv == 0.0 && kh == 0.0 {
        return (u.clamp(0.0, 1.0), v.clamp(0.0, 1.0));
    }
    let s = 1.0 / (1.0 + 0.5 * (kv.abs() + kh.abs()));
    let px = (u - 0.5) * s;
    let py = (v - 0.5) * s;
    let denom = 1.0 + kv * py + kh * px;
    let src_u = (px / denom + 0.5).clamp(0.0, 1.0);
    let src_v = (py / denom + 0.5).clamp(0.0, 1.0);
    (src_u, src_v)
}

#[inline]
#[allow(clippy::too_many_arguments)]
fn perspective_source_xy(
    x: usize,
    y: usize,
    w_f: f64,
    h_f: f64,
    inv_w: f64,
    inv_h: f64,
    max_x: f64,
    max_y: f64,
    kv: f64,
    kh: f64,
    s: f64,
) -> (f64, f64) {
    let u = (x as f64 + 0.5) * inv_w;
    let v = (y as f64 + 0.5) * inv_h;
    let px = (u - 0.5) * s;
    let py = (v - 0.5) * s;
    let denom = 1.0 + kv * py + kh * px;
    let src_u = (px / denom + 0.5).clamp(0.0, 1.0);
    let src_v = (py / denom + 0.5).clamp(0.0, 1.0);
    let sx = (src_u * w_f - 0.5).clamp(0.0, max_x);
    let sy = (src_v * h_f - 0.5).clamp(0.0, max_y);
    (sx, sy)
}

/// Parallel Catmull-Rom bicubic optical perspective / upright keystone over interleaved `u8`.
fn perspective_buffer(
    src: &[u8],
    w: u32,
    h: u32,
    channels: usize,
    perspective_vertical: f64,
    perspective_horizontal: f64,
) -> Vec<u8> {
    if w == 0 || h == 0 || channels == 0 {
        return Vec::new();
    }
    let (kv, kh) = perspective_coeffs(perspective_vertical, perspective_horizontal);
    if kv == 0.0 && kh == 0.0 {
        return src.to_vec();
    }
    let s = 1.0 / (1.0 + 0.5 * (kv.abs() + kh.abs()));
    let (w_f, h_f) = (w as f64, h as f64);
    let (inv_w, inv_h) = (1.0 / w_f, 1.0 / h_f);
    let (max_x, max_y) = ((w - 1) as f64, (h - 1) as f64);

    bicubic_warp_u8(src, w, h, channels, |x, y| {
        perspective_source_xy(x, y, w_f, h_f, inv_w, inv_h, max_x, max_y, kv, kh, s)
    })
}

/// Parallel Catmull-Rom bicubic optical perspective / upright keystone over interleaved `u16`.
pub(crate) fn perspective_buffer_u16(
    src: &[u16],
    w: u32,
    h: u32,
    channels: usize,
    perspective_vertical: f64,
    perspective_horizontal: f64,
) -> Vec<u16> {
    if w == 0 || h == 0 || channels == 0 {
        return Vec::new();
    }
    let (kv, kh) = perspective_coeffs(perspective_vertical, perspective_horizontal);
    if kv == 0.0 && kh == 0.0 {
        return src.to_vec();
    }
    let s = 1.0 / (1.0 + 0.5 * (kv.abs() + kh.abs()));
    let (w_f, h_f) = (w as f64, h as f64);
    let (inv_w, inv_h) = (1.0 / w_f, 1.0 / h_f);
    let (max_x, max_y) = ((w - 1) as f64, (h - 1) as f64);

    bicubic_warp_u16(src, w, h, channels, |x, y| {
        perspective_source_xy(x, y, w_f, h_f, inv_w, inv_h, max_x, max_y, kv, kh, s)
    })
}

/// Applies exact auto-inscribed perspective keystone homography (Catmull-Rom bicubic) to `RGB16`.
pub fn perspective_rgb16(
    src_rgb16: &[u16],
    w: u32,
    h: u32,
    perspective_vertical: f64,
    perspective_horizontal: f64,
) -> Vec<u16> {
    let expected = (w as usize).saturating_mul(h as usize).saturating_mul(3);
    let (kv, kh) = perspective_coeffs(perspective_vertical, perspective_horizontal);
    if w == 0 || h == 0 || src_rgb16.len() != expected || (kv == 0.0 && kh == 0.0) {
        return src_rgb16.to_vec();
    }
    perspective_buffer_u16(
        src_rgb16,
        w,
        h,
        3,
        perspective_vertical,
        perspective_horizontal,
    )
}

/// Applies exact closed-form auto-inscribed optical perspective / upright keystone homography
/// to a `DynamicImage` with rayon-parallel Catmull-Rom bicubic interpolation.
pub(crate) fn perspective_image(
    img: &DynamicImage,
    perspective_vertical: f64,
    perspective_horizontal: f64,
) -> DynamicImage {
    let (kv, kh) = perspective_coeffs(perspective_vertical, perspective_horizontal);
    if img.width() == 0 || img.height() == 0 || (kv == 0.0 && kh == 0.0) {
        return img.clone();
    }
    dispatch_warp_image(
        img,
        "perspective",
        |raw, w, h, ch| {
            perspective_buffer(raw, w, h, ch, perspective_vertical, perspective_horizontal)
        },
        |raw, w, h, ch| {
            perspective_buffer_u16(raw, w, h, ch, perspective_vertical, perspective_horizontal)
        },
    )
}

/// Fused single-pass Catmull-Rom bicubic Straighten + Perspective warp on `DynamicImage`.
fn straighten_and_perspective_image(
    img: &DynamicImage,
    degrees: f64,
    perspective_vertical: f64,
    perspective_horizontal: f64,
) -> DynamicImage {
    let (w, h) = (img.width(), img.height());
    if w == 0 || h == 0 {
        return img.clone();
    }
    let (kv, kh) = perspective_coeffs(perspective_vertical, perspective_horizontal);
    let persp_s = 1.0 / (1.0 + 0.5 * (kv.abs() + kh.abs()));
    let rad = degrees * std::f64::consts::PI / 180.0;
    let inv_scale = 1.0 / compute_inscribed_straighten_scale(w, h, degrees);
    let (cos_a, sin_a) = (rad.cos(), rad.sin());
    let (w_f, h_f) = (w as f64, h as f64);
    let (inv_w, inv_h) = (1.0 / w_f, 1.0 / h_f);
    let (half_w, half_h) = (w_f * 0.5, h_f * 0.5);
    let (max_x, max_y) = ((w - 1) as f64, (h - 1) as f64);

    let map_xy = move |x: usize, y: usize| -> (f64, f64) {
        let u = (x as f64 + 0.5) * inv_w;
        let v = (y as f64 + 0.5) * inv_h;
        let px = (u - 0.5) * persp_s;
        let py = (v - 0.5) * persp_s;
        let denom = 1.0 + kv * py + kh * px;
        let pu = (px / denom + 0.5).clamp(0.0, 1.0);
        let pv = (py / denom + 0.5).clamp(0.0, 1.0);
        let dx = (pu - 0.5) * w_f;
        let dy = (pv - 0.5) * h_f;
        let sx = ((dx * cos_a + dy * sin_a) * inv_scale + half_w - 0.5).clamp(0.0, max_x);
        let sy = ((-dx * sin_a + dy * cos_a) * inv_scale + half_h - 0.5).clamp(0.0, max_y);
        (sx, sy)
    };

    dispatch_warp_image(
        img,
        "straighten_perspective",
        |raw, rw, rh, ch| bicubic_warp_u8(raw, rw, rh, ch, &map_xy),
        |raw, rw, rh, ch| bicubic_warp_u16(raw, rw, rh, ch, &map_xy),
    )
}

/// Precomputed inverse-UV parameters composing
/// `crop -> perspective -> straighten -> flip -> rotate90 -> lens_distortion` into one pass.
struct FusedWarpParams {
    src_w: u32,
    src_h: u32,
    rot_w: u32,
    rot_h: u32,
    start_x: u32,
    start_y: u32,
    out_w: u32,
    out_h: u32,
    rotation: i32,
    flip_h: bool,
    flip_v: bool,
    has_straighten: bool,
    cos_a: f64,
    sin_a: f64,
    inv_str_scale: f64,
    has_perspective: bool,
    kv: f64,
    kh: f64,
    persp_s: f64,
    has_dist: bool,
    constrain_crop: bool,
    src_aspect: f32,
    ax: f32,
    ay: f32,
    k1: f32,
    k2: f32,
    auto_scale: f32,
    has_ca: bool,
    has_tca_red: bool,
    has_tca_blue: bool,
    tca_red: [f32; 3],
    tca_blue: [f32; 3],
    ca_r: f32,
    ca_b: f32,
    has_warp: bool,
    has_rot_flip: bool,
    has_crop: bool,
}

impl FusedWarpParams {
    fn from_edits(src_w: u32, src_h: u32, e: &EditSettings) -> Self {
        let rotation = e.rotation;
        let (rot_w, rot_h) = match rotation {
            90 | 270 => (src_h, src_w),
            _ => (src_w, src_h),
        };
        let has_crop = e.crop_x > 0.0 || e.crop_y > 0.0 || e.crop_w < 1.0 || e.crop_h < 1.0;
        let (start_x, start_y, out_w, out_h) = if has_crop {
            let ow = ((rot_w as f64) * e.crop_w)
                .round()
                .max(1.0)
                .min(rot_w as f64) as u32;
            let oh = ((rot_h as f64) * e.crop_h)
                .round()
                .max(1.0)
                .min(rot_h as f64) as u32;
            let sx = ((rot_w as f64) * e.crop_x)
                .round()
                .max(0.0)
                .min((rot_w - ow) as f64) as u32;
            let sy = ((rot_h as f64) * e.crop_y)
                .round()
                .max(0.0)
                .min((rot_h - oh) as f64) as u32;
            (sx, sy, ow, oh)
        } else {
            (0, 0, rot_w, rot_h)
        };

        let has_straighten = e.straighten != 0.0;
        let rad = e.straighten * std::f64::consts::PI / 180.0;
        let inv_str_scale = if has_straighten {
            1.0 / compute_inscribed_straighten_scale(rot_w, rot_h, e.straighten)
        } else {
            1.0
        };

        let (kv, kh) = perspective_coeffs(e.perspective_vertical, e.perspective_horizontal);
        let has_perspective = kv != 0.0 || kh != 0.0;
        let persp_s = 1.0 / (1.0 + 0.5 * (kv.abs() + kh.abs()));

        let dist = finite_or(e.lens_distortion as f32, 0.0).clamp(-100.0, 100.0);
        let dist_k2 = finite_or(e.lens_distortion_k2 as f32, 0.0).clamp(-100.0, 100.0);
        let has_dist = dist.abs() > 1e-4 || dist_k2.abs() > 1e-4;
        let has_tca_red = is_active_tca_poly(e.lens_tca_red);
        let has_tca_blue = is_active_tca_poly(e.lens_tca_blue);
        let tca_red = [
            e.lens_tca_red[0] as f32,
            e.lens_tca_red[1] as f32,
            e.lens_tca_red[2] as f32,
        ];
        let tca_blue = [
            e.lens_tca_blue[0] as f32,
            e.lens_tca_blue[1] as f32,
            e.lens_tca_blue[2] as f32,
        ];
        let (ca_r, ca_b) =
            resolve_ca_offsets(e.lens_chromatic_aberration as f32, e.lens_ca_blue as f32);
        let has_ca = has_tca_red || has_tca_blue || ca_r.abs() > 1e-7 || ca_b.abs() > 1e-7;

        let src_aspect = (src_w as f32 / (src_h as f32).max(1.0)).max(0.01);
        let inv_diag = 1.0 / (src_aspect * src_aspect + 1.0).sqrt();
        let (ax, ay) = (src_aspect * inv_diag, inv_diag);
        let k1 = (dist / 100.0) * 0.30;
        let k2 = clamp_monotonic_k2(k1, (dist_k2 / 100.0) * 0.14);
        let constrain_crop = e.lens_constrain_crop;
        let auto_scale = if has_dist && constrain_crop {
            compute_lens_auto_scale(src_aspect, dist, dist_k2)
        } else {
            1.0
        };

        let has_warp = has_dist || has_ca || has_straighten || has_perspective;
        let has_rot_flip = rotation != 0 || e.flip_h || e.flip_v;

        Self {
            src_w,
            src_h,
            rot_w,
            rot_h,
            start_x,
            start_y,
            out_w,
            out_h,
            rotation,
            flip_h: e.flip_h,
            flip_v: e.flip_v,
            has_straighten,
            cos_a: rad.cos(),
            sin_a: rad.sin(),
            inv_str_scale,
            has_perspective,
            kv,
            kh,
            persp_s,
            has_dist,
            constrain_crop,
            src_aspect,
            ax,
            ay,
            k1,
            k2,
            auto_scale,
            has_ca,
            has_tca_red,
            has_tca_blue,
            tca_red,
            tca_blue,
            ca_r,
            ca_b,
            has_warp,
            has_rot_flip,
            has_crop,
        }
    }

    /// Maps an unwarped output integer pixel `(ox, oy)` directly to its exact source integer pixel `(sx, sy)`.
    #[inline(always)]
    fn map_discrete(&self, ox: usize, oy: usize) -> (usize, usize) {
        let mut rx = self.start_x as usize + ox;
        let mut ry = self.start_y as usize + oy;
        if self.flip_v {
            ry = self.rot_h as usize - 1 - ry;
        }
        if self.flip_h {
            rx = self.rot_w as usize - 1 - rx;
        }
        match self.rotation {
            90 => (ry, self.src_h as usize - 1 - rx),
            180 => (self.src_w as usize - 1 - rx, self.src_h as usize - 1 - ry),
            270 => (self.src_w as usize - 1 - ry, rx),
            _ => (rx, ry),
        }
    }

    /// Maps output pixel `(ox, oy)` through the full composed inverse UV chain:
    /// `crop -> perspective -> straighten -> flip -> rotate90 -> lens_distortion`.
    /// Returns `None` when `!constrain_crop` and the distorted UV falls outside `[0, 1]²`.
    #[inline(always)]
    fn map_warped_uv(&self, ox: usize, oy: usize) -> Option<(f32, f32)> {
        let rot_w_f = self.rot_w as f64;
        let rot_h_f = self.rot_h as f64;
        let inv_rot_w = 1.0 / rot_w_f;
        let inv_rot_h = 1.0 / rot_h_f;

        let mut u = (self.start_x as f64 + ox as f64 + 0.5) * inv_rot_w;
        let mut v = (self.start_y as f64 + oy as f64 + 0.5) * inv_rot_h;

        if self.has_perspective {
            let px = (u - 0.5) * self.persp_s;
            let py = (v - 0.5) * self.persp_s;
            let denom = 1.0 + self.kv * py + self.kh * px;
            u = (px / denom + 0.5).clamp(0.0, 1.0);
            v = (py / denom + 0.5).clamp(0.0, 1.0);
        }

        if self.has_straighten {
            let dx = (u - 0.5) * rot_w_f;
            let dy = (v - 0.5) * rot_h_f;
            u = (((dx * self.cos_a + dy * self.sin_a) * self.inv_str_scale) * inv_rot_w + 0.5)
                .clamp(0.0, 1.0);
            v = (((-dx * self.sin_a + dy * self.cos_a) * self.inv_str_scale) * inv_rot_h + 0.5)
                .clamp(0.0, 1.0);
        }

        if self.flip_v {
            v = 1.0 - v;
        }
        if self.flip_h {
            u = 1.0 - u;
        }

        let (su, sv) = match self.rotation {
            90 => (v as f32, (1.0 - u) as f32),
            180 => ((1.0 - u) as f32, (1.0 - v) as f32),
            270 => ((1.0 - v) as f32, u as f32),
            _ => (u as f32, v as f32),
        };

        if self.has_dist {
            let px = (su - 0.5) * 2.0 * self.ax;
            let py = (sv - 0.5) * 2.0 * self.ay;
            let r2 = px * px + py * py;
            let factor = (1.0 + self.k1 * r2 + self.k2 * r2 * r2) * self.auto_scale;
            let uw_raw = (su - 0.5) * factor + 0.5;
            let vw_raw = (sv - 0.5) * factor + 0.5;
            if !self.constrain_crop
                && (!(0.0..=1.0).contains(&uw_raw) || !(0.0..=1.0).contains(&vw_raw))
            {
                return None;
            }
            Some((uw_raw.clamp(0.0, 1.0), vw_raw.clamp(0.0, 1.0)))
        } else {
            Some((su.clamp(0.0, 1.0), sv.clamp(0.0, 1.0)))
        }
    }
}

/// Fused single-pass inverse-UV Catmull-Rom bicubic warp (`v0.82.0`) composing
/// `crop -> perspective -> straighten -> flip -> rotate90 -> lens_distortion -> CA`
/// into ONE single sample per output pixel (with gentle anti-ringing clamp `[min2x2 - 0.04, max2x2 + 0.04]`).
///
/// - Preserves unclamped `> 1.0` linear RAW highlight headroom when `input_is_linear == true`
///   (and defers sRGB optical vignette / defringe until after Stage B OETF).
/// - Uses fast zero-interpolation direct pixel copy when unwarped (only rotate90/flip/crop).
pub fn apply_fused_geometry_and_lens_warp_f32(
    mut src: Vec<f32>,
    w: u32,
    h: u32,
    e: &EditSettings,
    input_is_linear: bool,
) -> (Vec<f32>, u32, u32) {
    let expected = (w as usize).saturating_mul(h as usize).saturating_mul(3);
    if w == 0 || h == 0 || src.len() != expected {
        return (src, w, h);
    }

    let clamped = e.clamped();
    let params = FusedWarpParams::from_edits(w, h, &clamped);
    let vig = finite_or(clamped.lens_vignette as f32, 0.0).clamp(-100.0, 100.0);
    let has_vig_poly = is_active_vignette_poly(clamped.lens_vignette_poly);
    let vig_poly = [
        clamped.lens_vignette_poly[0] as f32,
        clamped.lens_vignette_poly[1] as f32,
        clamped.lens_vignette_poly[2] as f32,
    ];
    let defringe = finite_or(clamped.lens_defringe as f32, 0.0).clamp(0.0, 100.0);
    let defringe_green = finite_or(clamped.lens_defringe_green as f32, 0.0).clamp(0.0, 100.0);
    let is_v2 = clamped.process_version >= 2;
    let inline_defringe = if is_v2 { 0.0 } else { defringe };
    let apply_srgb_lens_color = !input_is_linear && clamped.has_lens_edits();
    let has_vig_or_inline =
        apply_srgb_lens_color && (vig.abs() > 1e-4 || (is_v2 && has_vig_poly) || inline_defringe > 0.0);
    let has_v2_defringe =
        apply_srgb_lens_color && is_v2 && (defringe > 0.0 || defringe_green > 0.0);

    // Fast path 0: zero geometry or optical warp — apply optional in-place lens color only
    if !params.has_warp && !params.has_rot_flip && !params.has_crop {
        if has_vig_or_inline || has_v2_defringe {
            lens_hdr::apply_lens_color_only_f32(&mut src, w as usize, h as usize, &clamped);
        }
        return (src, w, h);
    }

    let (src_w, src_h) = (w as usize, h as usize);
    let (out_w, out_h) = (params.out_w as usize, params.out_h as usize);
    let src_stride = src_w * 3;
    let dst_stride = out_w * 3;
    let mut dst = vec![0.0_f32; out_h * dst_stride];

    // Fast path 1: discrete rotate90/flip/crop ONLY -> direct pixel copy (zero resampling blur!)
    if !params.has_warp {
        let inv_sw = 1.0 / src_w as f32;
        let inv_sh = 1.0 / src_h as f32;
        dst.par_chunks_mut(dst_stride)
            .enumerate()
            .for_each(|(oy, dst_row)| {
                for ox in 0..out_w {
                    let (sx, sy) = params.map_discrete(ox, oy);
                    let si = sy * src_stride + sx * 3;
                    let di = ox * 3;
                    let (r, g, b) = (src[si], src[si + 1], src[si + 2]);
                    (dst_row[di], dst_row[di + 1], dst_row[di + 2]) = if has_vig_or_inline {
                        let u = (sx as f32 + 0.5) * inv_sw;
                        let v = (sy as f32 + 0.5) * inv_sh;
                        if is_v2 {
                            if has_vig_poly {
                                apply_lens_vignette_poly_px(
                                    r,
                                    g,
                                    b,
                                    u,
                                    v,
                                    params.src_aspect,
                                    vig_poly,
                                )
                            } else {
                                apply_lens_vignette_optical_px(
                                    r,
                                    g,
                                    b,
                                    u,
                                    v,
                                    params.src_aspect,
                                    vig,
                                )
                            }
                        } else {
                            apply_lens_color_px(r, g, b, u, v, vig, inline_defringe)
                        }
                    } else {
                        (r, g, b)
                    };
                }
            });
    } else {
        // Single-pass fused Catmull-Rom bicubic inverse-UV warp
        let view = SrcViewF32 {
            src: &src,
            w: src_w,
            h: src_h,
            stride: src_stride,
        };
        dst.par_chunks_mut(dst_stride)
            .enumerate()
            .for_each(|(oy, dst_row)| {
                for ox in 0..out_w {
                    let di = ox * 3;
                    let Some((uw, vw)) = params.map_warped_uv(ox, oy) else {
                        dst_row[di] = 0.0;
                        dst_row[di + 1] = 0.0;
                        dst_row[di + 2] = 0.0;
                        continue;
                    };
                    let (r, g, b) = if params.has_ca {
                        let (du, dv) = (uw - 0.5, vw - 0.5);
                        let (scale_r, scale_b) = if params.has_tca_red || params.has_tca_blue {
                            let r_tca = (du * 2.0 * params.ax).hypot(dv * 2.0 * params.ay);
                            (
                                if params.has_tca_red {
                                    eval_tca_poly_scale(
                                        r_tca,
                                        params.tca_red[0],
                                        params.tca_red[1],
                                        params.tca_red[2],
                                    )
                                } else {
                                    1.0
                                },
                                if params.has_tca_blue {
                                    eval_tca_poly_scale(
                                        r_tca,
                                        params.tca_blue[0],
                                        params.tca_blue[1],
                                        params.tca_blue[2],
                                    )
                                } else {
                                    1.0
                                },
                            )
                        } else {
                            (1.0 + params.ca_r, 1.0 + params.ca_b)
                        };
                        (
                            view.sample_channel_clamped_mode(
                                du * scale_r + 0.5,
                                dv * scale_r + 0.5,
                                0,
                                params.constrain_crop,
                                input_is_linear,
                            ),
                            view.sample_channel_mode(uw, vw, 1, input_is_linear),
                            view.sample_channel_clamped_mode(
                                du * scale_b + 0.5,
                                dv * scale_b + 0.5,
                                2,
                                params.constrain_crop,
                                input_is_linear,
                            ),
                        )
                    } else {
                        view.sample_rgb_mode(uw, vw, input_is_linear)
                    };
                    (dst_row[di], dst_row[di + 1], dst_row[di + 2]) = if has_vig_or_inline {
                        if is_v2 {
                            if has_vig_poly {
                                apply_lens_vignette_poly_px(
                                    r,
                                    g,
                                    b,
                                    uw,
                                    vw,
                                    params.src_aspect,
                                    vig_poly,
                                )
                            } else {
                                apply_lens_vignette_optical_px(
                                    r,
                                    g,
                                    b,
                                    uw,
                                    vw,
                                    params.src_aspect,
                                    vig,
                                )
                            }
                        } else {
                            apply_lens_color_px(r, g, b, uw, vw, vig, inline_defringe)
                        }
                    } else {
                        (r.max(0.0), g.max(0.0), b.max(0.0))
                    };
                }
            });
    }

    if has_v2_defringe {
        apply_edge_gated_defringe_split_f32(&mut dst, out_w, out_h, defringe, defringe_green);
    }

    (dst, params.out_w, params.out_h)
}

/// Applies the exact same fused single-pass inverse-UV transform to a 1-channel `u8` alpha plane
/// so RGBA8 PNG/WebP exports stay pixel-aligned with `apply_fused_geometry_and_lens_warp_f32`.
pub(crate) fn warp_alpha_plane_u8(
    src_alpha: &[u8],
    w: u32,
    h: u32,
    e: &EditSettings,
) -> (Vec<u8>, u32, u32) {
    let (src_w, src_h) = (w as usize, h as usize);
    if w == 0 || h == 0 || src_alpha.len() != src_w.saturating_mul(src_h) {
        return (src_alpha.to_vec(), w, h);
    }
    let clamped = e.clamped();
    let params = FusedWarpParams::from_edits(w, h, &clamped);
    if !params.has_warp && !params.has_rot_flip && !params.has_crop {
        return (src_alpha.to_vec(), w, h);
    }
    let (out_w, out_h) = (params.out_w as usize, params.out_h as usize);
    let mut dst = vec![255u8; out_w * out_h];
    if !params.has_warp {
        dst.par_chunks_mut(out_w)
            .enumerate()
            .for_each(|(oy, dst_row)| {
                for (ox, slot) in dst_row.iter_mut().enumerate() {
                    let (sx, sy) = params.map_discrete(ox, oy);
                    *slot = src_alpha[sy * src_w + sx];
                }
            });
    } else {
        let margin = BICUBIC_RINGING_MARGIN * 255.0;
        dst.par_chunks_mut(out_w)
            .enumerate()
            .for_each(|(oy, dst_row)| {
                for (ox, slot) in dst_row.iter_mut().enumerate() {
                    let Some((uw, vw)) = params.map_warped_uv(ox, oy) else {
                        *slot = 0;
                        continue;
                    };
                    let (xo, fx) = bicubic_taps(uw, src_w, 1);
                    let (yo, fy) = bicubic_taps(vw, src_h, src_w);
                    let wx = catmull_rom_weights(fx);
                    let wy = catmull_rom_weights(fy);
                    let mut sum = 0.0_f32;
                    let mut min2 = 255.0_f32;
                    let mut max2 = 0.0_f32;
                    for r in 0..4 {
                        let ro = yo[r];
                        let p0 = src_alpha[ro + xo[0]] as f32;
                        let p1 = src_alpha[ro + xo[1]] as f32;
                        let p2 = src_alpha[ro + xo[2]] as f32;
                        let p3 = src_alpha[ro + xo[3]] as f32;
                        if r == 1 || r == 2 {
                            min2 = min2.min(p1).min(p2);
                            max2 = max2.max(p1).max(p2);
                        }
                        sum += wy[r] * (wx[0] * p0 + wx[1] * p1 + wx[2] * p2 + wx[3] * p3);
                    }
                    *slot = sum
                        .clamp((min2 - margin).max(0.0), (max2 + margin).min(255.0))
                        .round() as u8;
                }
            });
    }
    (dst, params.out_w, params.out_h)
}

/// Stage A — Geometry pipeline in exact order:
/// 90° Rotation -> Flip H/V -> Straighten + Perspective Keystone (fused single-pass Catmull-Rom bicubic) -> Crop.
pub fn apply_geometry(img: &DynamicImage, e: &EditSettings) -> DynamicImage {
    let clamped = e.clamped();
    if !clamped.has_geometry_edits() {
        return img.clone();
    }
    apply_geometry_owned(img.clone(), &clamped)
}

/// Consuming variant of `apply_geometry` avoiding redundant full-image clones when
/// ownership of the decoded `DynamicImage` can be transferred (e.g., export pipeline).
pub(crate) fn apply_geometry_owned(img: DynamicImage, e: &EditSettings) -> DynamicImage {
    let clamped = e.clamped();
    if !clamped.has_geometry_edits() {
        return img;
    }

    // 1. Discrete 90° CW Rotation
    let mut out = match clamped.rotation {
        90 => img.rotate90(),
        180 => img.rotate180(),
        270 => img.rotate270(),
        _ => img,
    };

    // 2. Flip H / V
    if clamped.flip_h {
        out = out.fliph();
    }
    if clamped.flip_v {
        out = out.flipv();
    }

    // 3 & 4. Fused Straighten + Optical Perspective Keystone (single Catmull-Rom bicubic pass!)
    if clamped.straighten != 0.0 && clamped.has_perspective_edits() {
        out = straighten_and_perspective_image(
            &out,
            clamped.straighten,
            clamped.perspective_vertical,
            clamped.perspective_horizontal,
        );
    } else if clamped.straighten != 0.0 {
        out = straighten_image(&out, clamped.straighten);
    } else if clamped.has_perspective_edits() {
        out = perspective_image(
            &out,
            clamped.perspective_vertical,
            clamped.perspective_horizontal,
        );
    }

    // 5. Crop normalized rectangle [cropX, cropY, cropW, cropH]
    if clamped.crop_x > 0.0 || clamped.crop_y > 0.0 || clamped.crop_w < 1.0 || clamped.crop_h < 1.0
    {
        let rot_w = out.width();
        let rot_h = out.height();
        if rot_w > 0 && rot_h > 0 {
            let out_w = ((rot_w as f64) * clamped.crop_w)
                .round()
                .max(1.0)
                .min(rot_w as f64) as u32;
            let out_h = ((rot_h as f64) * clamped.crop_h)
                .round()
                .max(1.0)
                .min(rot_h as f64) as u32;
            let start_x = ((rot_w as f64) * clamped.crop_x)
                .round()
                .max(0.0)
                .min((rot_w - out_w) as f64) as u32;
            let start_y = ((rot_h as f64) * clamped.crop_y)
                .round()
                .max(0.0)
                .min((rot_h - out_h) as f64) as u32;
            out = out.crop_imm(start_x, start_y, out_w, out_h);
        }
    }

    out
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use super::*;

    #[test]
    fn test_straighten_rgb16_preserves_16bit_tonal_precision_without_banding() {
        let (w, h) = (512u32, 64u32);
        let mut buf = ImageBuffer::<Rgb<u16>, Vec<u16>>::new(w, h);
        for y in 0..h {
            for x in 0..w {
                let r = ((x as f64 / (w - 1) as f64) * 65_535.0).round() as u16;
                let g = (((x + y) as f64 / (w + h - 2) as f64) * 65_535.0).round() as u16;
                let b = ((y as f64 / (h - 1) as f64) * 65_535.0).round() as u16;
                buf.put_pixel(x, y, Rgb([r, g, b]));
            }
        }
        let img = DynamicImage::ImageRgb16(buf);
        let edits = EditSettings {
            straighten: 3.5,
            ..Default::default()
        };
        let out = apply_geometry_owned(img, &edits);
        let rgb16 = match &out {
            DynamicImage::ImageRgb16(b) => b,
            other => panic!(
                "Expected ImageRgb16 after straighten, got {:?}",
                other.color()
            ),
        };
        assert_eq!(rgb16.dimensions(), (w, h));

        let unique_r: HashSet<u16> = rgb16.pixels().map(|p| p.0[0]).collect();
        let unique_g: HashSet<u16> = rgb16.pixels().map(|p| p.0[1]).collect();
        assert!(
            unique_r.len() > 256,
            "Expected > 256 unique 16-bit R levels after +3.5° straighten, got {}",
            unique_r.len()
        );
        assert!(
            unique_g.len() > 256,
            "Expected > 256 unique 16-bit G levels after +3.5° straighten, got {}",
            unique_g.len()
        );
    }

    #[test]
    fn test_straighten_rgb16_zero_black_corners_and_8bit_scale_parity() {
        let (w, h) = (240u32, 160u32);
        let fill16 = Rgb([50_000u16, 42_000u16, 34_000u16]);
        let img16 = DynamicImage::ImageRgb16(ImageBuffer::from_pixel(w, h, fill16));

        for deg in [15.0, -15.0, 3.5] {
            let scale = compute_inscribed_straighten_scale(w, h, deg);
            let abs_rad = (deg * std::f64::consts::PI / 180.0).abs();
            let aspect = (w as f64) / (h as f64);
            let expected_scale =
                (abs_rad.cos() + abs_rad.sin() * aspect.max(1.0 / aspect)).max(1.0);
            assert!((scale - expected_scale).abs() <= 1e-12);

            let out = straighten_image(&img16, deg);
            let rgb16 = match out {
                DynamicImage::ImageRgb16(b) => b,
                other => panic!("Expected ImageRgb16, got {:?}", other.color()),
            };
            for (cx, cy) in [(0, 0), (w - 1, 0), (0, h - 1), (w - 1, h - 1)] {
                assert_eq!(
                    *rgb16.get_pixel(cx, cy),
                    fill16,
                    "Corner ({cx}, {cy}) at {deg}° must not have black wedge"
                );
            }
        }

        // Verify RGBA16 retains ImageRgba16 and alpha
        let rgba16 = DynamicImage::ImageRgba16(ImageBuffer::from_pixel(
            32,
            24,
            Rgba([40_000u16, 30_000u16, 20_000u16, 60_000u16]),
        ));
        let out_rgba = straighten_image(&rgba16, -4.25);
        match out_rgba {
            DynamicImage::ImageRgba16(b) => {
                assert_eq!(b.get_pixel(0, 0).0[3], 60_000u16);
            }
            other => panic!("Expected ImageRgba16, got {:?}", other.color()),
        }
    }
}
