use image::{DynamicImage, ImageBuffer, Rgb, RgbImage, Rgba, RgbaImage};
use rayon::prelude::*;

use crate::models::EditSettings;

/// Parallel bilinear straighten over a raw interleaved RGB (3) or RGBA (4) pixel slice.
/// Uses pixel-center coordinates `(x + 0.5, y + 0.5)` and inscribed auto-zoom
/// `scale = cos(|a|) + sin(|a|) * max(W/H, H/W)` so no black corners appear.
fn straighten_buffer(src: &[u8], w: u32, h: u32, channels: usize, degrees: f64) -> Vec<u8> {
    let width = w as usize;
    let height = h as usize;
    let row_stride = width * channels;
    let rad = degrees * std::f64::consts::PI / 180.0;
    let abs_rad = rad.abs();
    let aspect = (w as f64) / (h as f64);
    let scale = abs_rad.cos() + abs_rad.sin() * aspect.max(1.0 / aspect);
    let inv_scale = 1.0 / scale.max(1.0);
    let cos_a = rad.cos();
    let sin_a = rad.sin();
    let half_w = (w as f64) * 0.5;
    let half_h = (h as f64) * 0.5;
    let max_x = (w - 1) as f64;
    let max_y = (h - 1) as f64;

    let mut dst = vec![0u8; height * row_stride];
    dst.par_chunks_mut(row_stride)
        .enumerate()
        .for_each(|(y, dst_row)| {
            let dy = (y as f64 + 0.5) - half_h;
            for x in 0..width {
                let dx = (x as f64 + 0.5) - half_w;
                let sx = ((dx * cos_a + dy * sin_a) * inv_scale + half_w - 0.5).clamp(0.0, max_x);
                let sy = ((-dx * sin_a + dy * cos_a) * inv_scale + half_h - 0.5).clamp(0.0, max_y);

                let x0 = sx.floor() as usize;
                let y0 = sy.floor() as usize;
                let x1 = (x0 + 1).min(width - 1);
                let y1 = (y0 + 1).min(height - 1);
                let fx = sx - x0 as f64;
                let fy = sy - y0 as f64;
                let inv_fx = 1.0 - fx;
                let inv_fy = 1.0 - fy;

                let i00 = y0 * row_stride + x0 * channels;
                let i10 = y0 * row_stride + x1 * channels;
                let i01 = y1 * row_stride + x0 * channels;
                let i11 = y1 * row_stride + x1 * channels;
                let out_i = x * channels;

                for c in 0..channels {
                    let top = src[i00 + c] as f64 * inv_fx + src[i10 + c] as f64 * fx;
                    let bot = src[i01 + c] as f64 * inv_fx + src[i11 + c] as f64 * fx;
                    let val = top * inv_fy + bot * fy;
                    dst_row[out_i + c] = val.round().clamp(0.0, 255.0) as u8;
                }
            }
        });

    dst
}

/// Rotates an image around its center `(0.5, 0.5)` by `degrees` with rayon-parallel
/// bilinear interpolation and auto-inscribed zoom so no black corners appear.
pub(crate) fn straighten_image(img: &DynamicImage, degrees: f64) -> DynamicImage {
    let w = img.width();
    let h = img.height();
    if w == 0 || h == 0 || degrees == 0.0 {
        return img.clone();
    }

    if img.color().has_alpha() {
        let converted;
        let src: &RgbaImage = match img.as_rgba8() {
            Some(buf) => buf,
            None => {
                converted = img.to_rgba8();
                &converted
            }
        };
        let dst = straighten_buffer(src.as_raw(), w, h, 4, degrees);
        DynamicImage::ImageRgba8(
            RgbaImage::from_raw(w, h, dst).expect("straighten RGBA buffer size mismatch"),
        )
    } else {
        let converted;
        let src: &RgbImage = match img.as_rgb8() {
            Some(buf) => buf,
            None => {
                converted = img.to_rgb8();
                &converted
            }
        };
        let dst = straighten_buffer(src.as_raw(), w, h, 3, degrees);
        DynamicImage::ImageRgb8(
            RgbImage::from_raw(w, h, dst).expect("straighten RGB buffer size mismatch"),
        )
    }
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

/// Parallel bilinear optical perspective / upright keystone homography over a raw interleaved
/// `u8` RGB (3) or RGBA (4) pixel slice using exact closed-form auto-inscribed scaling.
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
    let width = w as usize;
    let height = h as usize;
    let row_stride = width * channels;
    let (kv, kh) = perspective_coeffs(perspective_vertical, perspective_horizontal);
    if kv == 0.0 && kh == 0.0 {
        return src.to_vec();
    }

    let s = 1.0 / (1.0 + 0.5 * (kv.abs() + kh.abs()));
    let w_f = w as f64;
    let h_f = h as f64;
    let inv_w = 1.0 / w_f;
    let inv_h = 1.0 / h_f;
    let max_x = (w - 1) as f64;
    let max_y = (h - 1) as f64;

    let mut dst = vec![0u8; height * row_stride];
    dst.par_chunks_mut(row_stride)
        .enumerate()
        .for_each(|(y, dst_row)| {
            for x in 0..width {
                let (sx, sy) =
                    perspective_source_xy(x, y, w_f, h_f, inv_w, inv_h, max_x, max_y, kv, kh, s);
                let x0 = sx.floor() as usize;
                let y0 = sy.floor() as usize;
                let x1 = (x0 + 1).min(width - 1);
                let y1 = (y0 + 1).min(height - 1);
                let fx = sx - x0 as f64;
                let fy = sy - y0 as f64;
                let inv_fx = 1.0 - fx;
                let inv_fy = 1.0 - fy;

                let i00 = y0 * row_stride + x0 * channels;
                let i10 = y0 * row_stride + x1 * channels;
                let i01 = y1 * row_stride + x0 * channels;
                let i11 = y1 * row_stride + x1 * channels;
                let out_i = x * channels;

                for c in 0..channels {
                    let top = src[i00 + c] as f64 * inv_fx + src[i10 + c] as f64 * fx;
                    let bot = src[i01 + c] as f64 * inv_fx + src[i11 + c] as f64 * fx;
                    let val = top * inv_fy + bot * fy;
                    dst_row[out_i + c] = val.round().clamp(0.0, 255.0) as u8;
                }
            }
        });

    dst
}

/// Parallel bilinear optical perspective / upright keystone homography over a raw interleaved
/// `u16` RGB (3) or RGBA (4) pixel slice, preserving full 16-bit tonal precision.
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
    let width = w as usize;
    let height = h as usize;
    let row_stride = width * channels;
    let (kv, kh) = perspective_coeffs(perspective_vertical, perspective_horizontal);
    if kv == 0.0 && kh == 0.0 {
        return src.to_vec();
    }

    let s = 1.0 / (1.0 + 0.5 * (kv.abs() + kh.abs()));
    let w_f = w as f64;
    let h_f = h as f64;
    let inv_w = 1.0 / w_f;
    let inv_h = 1.0 / h_f;
    let max_x = (w - 1) as f64;
    let max_y = (h - 1) as f64;

    let mut dst = vec![0u16; height * row_stride];
    dst.par_chunks_mut(row_stride)
        .enumerate()
        .for_each(|(y, dst_row)| {
            for x in 0..width {
                let (sx, sy) =
                    perspective_source_xy(x, y, w_f, h_f, inv_w, inv_h, max_x, max_y, kv, kh, s);
                let x0 = sx.floor() as usize;
                let y0 = sy.floor() as usize;
                let x1 = (x0 + 1).min(width - 1);
                let y1 = (y0 + 1).min(height - 1);
                let fx = sx - x0 as f64;
                let fy = sy - y0 as f64;
                let inv_fx = 1.0 - fx;
                let inv_fy = 1.0 - fy;

                let i00 = y0 * row_stride + x0 * channels;
                let i10 = y0 * row_stride + x1 * channels;
                let i01 = y1 * row_stride + x0 * channels;
                let i11 = y1 * row_stride + x1 * channels;
                let out_i = x * channels;

                for c in 0..channels {
                    let top = src[i00 + c] as f64 * inv_fx + src[i10 + c] as f64 * fx;
                    let bot = src[i01 + c] as f64 * inv_fx + src[i11 + c] as f64 * fx;
                    let val = top * inv_fy + bot * fy;
                    dst_row[out_i + c] = val.round().clamp(0.0, 65_535.0) as u16;
                }
            }
        });

    dst
}

/// Applies exact auto-inscribed perspective keystone homography to an interleaved `RGB16` buffer.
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
/// to a `DynamicImage` with rayon-parallel bilinear interpolation, preserving 16-bit fidelity
/// for 16-bit image variants (`ImageRgb16`, `ImageRgba16`, `ImageLuma16`, `ImageLumaA16`).
pub(crate) fn perspective_image(
    img: &DynamicImage,
    perspective_vertical: f64,
    perspective_horizontal: f64,
) -> DynamicImage {
    let w = img.width();
    let h = img.height();
    let (kv, kh) = perspective_coeffs(perspective_vertical, perspective_horizontal);
    if w == 0 || h == 0 || (kv == 0.0 && kh == 0.0) {
        return img.clone();
    }

    match img {
        DynamicImage::ImageRgb16(buf) => {
            let dst = perspective_buffer_u16(
                buf.as_raw(),
                w,
                h,
                3,
                perspective_vertical,
                perspective_horizontal,
            );
            DynamicImage::ImageRgb16(
                ImageBuffer::<Rgb<u16>, Vec<u16>>::from_raw(w, h, dst)
                    .expect("perspective RGB16 buffer size mismatch"),
            )
        }
        DynamicImage::ImageRgba16(buf) => {
            let dst = perspective_buffer_u16(
                buf.as_raw(),
                w,
                h,
                4,
                perspective_vertical,
                perspective_horizontal,
            );
            DynamicImage::ImageRgba16(
                ImageBuffer::<Rgba<u16>, Vec<u16>>::from_raw(w, h, dst)
                    .expect("perspective RGBA16 buffer size mismatch"),
            )
        }
        DynamicImage::ImageLuma16(_) => {
            let buf = img.to_rgb16();
            let dst = perspective_buffer_u16(
                buf.as_raw(),
                w,
                h,
                3,
                perspective_vertical,
                perspective_horizontal,
            );
            DynamicImage::ImageRgb16(
                ImageBuffer::<Rgb<u16>, Vec<u16>>::from_raw(w, h, dst)
                    .expect("perspective RGB16 buffer size mismatch"),
            )
        }
        DynamicImage::ImageLumaA16(_) => {
            let buf = img.to_rgba16();
            let dst = perspective_buffer_u16(
                buf.as_raw(),
                w,
                h,
                4,
                perspective_vertical,
                perspective_horizontal,
            );
            DynamicImage::ImageRgba16(
                ImageBuffer::<Rgba<u16>, Vec<u16>>::from_raw(w, h, dst)
                    .expect("perspective RGBA16 buffer size mismatch"),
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
            let dst = perspective_buffer(
                src.as_raw(),
                w,
                h,
                4,
                perspective_vertical,
                perspective_horizontal,
            );
            DynamicImage::ImageRgba8(
                RgbaImage::from_raw(w, h, dst).expect("perspective RGBA buffer size mismatch"),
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
            let dst = perspective_buffer(
                src.as_raw(),
                w,
                h,
                3,
                perspective_vertical,
                perspective_horizontal,
            );
            DynamicImage::ImageRgb8(
                RgbImage::from_raw(w, h, dst).expect("perspective RGB buffer size mismatch"),
            )
        }
    }
}

/// Stage A — Geometry pipeline in exact order:
/// 90° Rotation -> Flip H/V -> Straighten -> Perspective Keystone -> Crop rectangle extraction.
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

    // 3. Straighten (around center with inscribed zoom so no black corners appear)
    if clamped.straighten != 0.0 {
        out = straighten_image(&out, clamped.straighten);
    }

    // 4. Optical Perspective / Upright Keystone (auto-inscribed projective homography)
    if clamped.has_perspective_edits() {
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
