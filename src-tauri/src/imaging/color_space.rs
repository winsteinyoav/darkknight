//! Wide-gamut D65 export color space transforms (`ARCH-058`):
//! `sRGB` (identity), `Display P3`, and `Adobe RGB (1998)` with exact EOTF/OETF TRCs
//! and rayon-parallel 8-bit / 16-bit buffer conversion.

use image::DynamicImage;
use rayon::prelude::*;

use crate::models::ExportColorSpace;

const ADOBE_RGB_INV_GAMMA: f64 = 256.0 / 563.0;
const INV_65535: f64 = 1.0 / 65_535.0;

#[inline]
fn srgb_to_linear_f64(c: f64) -> f64 {
    let c = c.clamp(0.0, 1.0);
    if c <= 0.04045 {
        c / 12.92
    } else {
        ((c + 0.055) / 1.055).powf(2.4)
    }
}

#[inline]
fn linear_to_srgb_f64(c: f64) -> f64 {
    let c = c.clamp(0.0, 1.0);
    if c <= 0.0031308 {
        12.92 * c
    } else {
        1.055 * c.powf(1.0 / 2.4) - 0.055
    }
}

#[inline]
fn linear_to_adobe_rgb_f64(c: f64) -> f64 {
    c.clamp(0.0, 1.0).powf(ADOBE_RGB_INV_GAMMA)
}

/// Decodes a normalized sRGB channel (`[0, 1]`) into linear light via exact sRGB EOTF.
#[inline]
pub fn srgb_to_linear(c: f32) -> f32 {
    srgb_to_linear_f64(c as f64) as f32
}

/// Encodes a linear-light channel (`[0, 1]`) via exact sRGB OETF.
#[inline]
pub fn linear_to_srgb(c: f32) -> f32 {
    linear_to_srgb_f64(c as f64) as f32
}

/// Encodes a linear-light channel (`[0, 1]`) via exact Adobe RGB (1998) TRC (`256/563`).
#[inline]
pub fn linear_to_adobe_rgb(c: f32) -> f32 {
    linear_to_adobe_rgb_f64(c as f64) as f32
}

#[inline]
fn convert_linear_srgb_f64(r: f64, g: f64, b: f64, cs: ExportColorSpace) -> (f64, f64, f64) {
    match cs {
        ExportColorSpace::Srgb => (
            linear_to_srgb_f64(r),
            linear_to_srgb_f64(g),
            linear_to_srgb_f64(b),
        ),
        ExportColorSpace::DisplayP3 => {
            let r_p3 = 0.822462 * r + 0.177538 * g;
            let g_p3 = 0.033194 * r + 0.966806 * g;
            let b_p3 = 0.017083 * r + 0.072397 * g + 0.910520 * b;
            (
                linear_to_srgb_f64(r_p3),
                linear_to_srgb_f64(g_p3),
                linear_to_srgb_f64(b_p3),
            )
        }
        ExportColorSpace::AdobeRgb => {
            let r_a = 0.715146 * r + 0.284854 * g;
            let g_a = g;
            let b_a = 0.041166 * g + 0.958834 * b;
            (
                linear_to_adobe_rgb_f64(r_a),
                linear_to_adobe_rgb_f64(g_a),
                linear_to_adobe_rgb_f64(b_a),
            )
        }
    }
}

/// Converts a normalized sRGB pixel `(r, g, b)` into the target export color space (`[0, 1]`).
#[inline]
pub fn convert_srgb_pixel_to_color_space(
    r: f32,
    g: f32,
    b: f32,
    cs: ExportColorSpace,
) -> (f32, f32, f32) {
    if cs == ExportColorSpace::Srgb {
        return (r.clamp(0.0, 1.0), g.clamp(0.0, 1.0), b.clamp(0.0, 1.0));
    }
    let lr = srgb_to_linear_f64(r as f64);
    let lg = srgb_to_linear_f64(g as f64);
    let lb = srgb_to_linear_f64(b as f64);
    let (or, og, ob) = convert_linear_srgb_f64(lr, lg, lb, cs);
    (or as f32, og as f32, ob as f32)
}

fn build_srgb_u8_to_linear_lut() -> [f64; 256] {
    let mut lut = [0.0_f64; 256];
    for (i, slot) in lut.iter_mut().enumerate() {
        *slot = srgb_to_linear_f64(i as f64 / 255.0);
    }
    lut
}

fn convert_u8_interleaved_color_space(buf: &mut [u8], channels: usize, cs: ExportColorSpace) {
    if cs == ExportColorSpace::Srgb || channels < 3 {
        return;
    }
    let lut = build_srgb_u8_to_linear_lut();
    buf.par_chunks_exact_mut(channels).for_each(|px| {
        let lr = lut[px[0] as usize];
        let lg = lut[px[1] as usize];
        let lb = lut[px[2] as usize];
        let (or, og, ob) = convert_linear_srgb_f64(lr, lg, lb, cs);
        px[0] = (or * 255.0).round() as u8;
        px[1] = (og * 255.0).round() as u8;
        px[2] = (ob * 255.0).round() as u8;
    });
}

/// Converts a packed 8-bit RGB buffer in-place from sRGB to `cs` (zero-op fast-skip for `Srgb`).
pub fn convert_rgb8_color_space(buf: &mut [u8], cs: ExportColorSpace) {
    convert_u8_interleaved_color_space(buf, 3, cs);
}

/// Converts a packed 8-bit RGBA buffer in-place from sRGB to `cs`, preserving alpha.
pub fn convert_rgba8_color_space(buf: &mut [u8], cs: ExportColorSpace) {
    convert_u8_interleaved_color_space(buf, 4, cs);
}

/// Converts a packed 16-bit RGB buffer in-place from sRGB to `cs` (zero-op fast-skip for `Srgb`).
pub fn convert_rgb16_color_space(buf: &mut [u16], cs: ExportColorSpace) {
    if cs == ExportColorSpace::Srgb {
        return;
    }
    buf.par_chunks_exact_mut(3).for_each(|px| {
        let lr = srgb_to_linear_f64(px[0] as f64 * INV_65535);
        let lg = srgb_to_linear_f64(px[1] as f64 * INV_65535);
        let lb = srgb_to_linear_f64(px[2] as f64 * INV_65535);
        let (or, og, ob) = convert_linear_srgb_f64(lr, lg, lb, cs);
        px[0] = (or * 65_535.0).round() as u16;
        px[1] = (og * 65_535.0).round() as u16;
        px[2] = (ob * 65_535.0).round() as u16;
    });
}

/// Converts a `DynamicImage` in-place from sRGB to `cs` (zero-op fast-skip for `Srgb`).
pub fn convert_dynamic_image_color_space(img: &mut DynamicImage, cs: ExportColorSpace) {
    if cs == ExportColorSpace::Srgb {
        return;
    }
    match img {
        DynamicImage::ImageRgb8(buf) => convert_rgb8_color_space(buf.as_mut(), cs),
        DynamicImage::ImageRgba8(buf) => convert_rgba8_color_space(buf.as_mut(), cs),
        DynamicImage::ImageRgb16(buf) => convert_rgb16_color_space(buf.as_mut(), cs),
        other => {
            let mut rgb = other.to_rgb8();
            convert_rgb8_color_space(rgb.as_mut(), cs);
            *other = DynamicImage::ImageRgb8(rgb);
        }
    }
}
