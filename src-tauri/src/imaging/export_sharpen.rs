//! Post-Resize Output Sharpening (`ARCH-052`), 16-bit Watermarking & Export Naming Helpers (`ARCH-073`).

use std::collections::HashSet;
use std::path::Path;

use chrono::Utc;
use image::{DynamicImage, Rgb, RgbImage};

use crate::imaging::watermark::apply_watermark_in_place;
use crate::models::{
    ExportFormat, ExportWatermark, OutputSharpenAmount, OutputSharpenTarget,
    OutputSharpeningOptions,
};

const INV_255: f32 = 1.0 / 255.0;
const INV_65535: f32 = 1.0 / 65_535.0;
const HALO_CLAMP_EPS: f32 = 0.008;

/// Returns the canonical post-resize Output Sharpening gain (`ARCH-052`) matching TS/Browser export:
/// - `Screen`: `0.45 / 0.75 / 1.10`
/// - `Glossy`: `0.65 / 1.05 / 1.45`
/// - `Matte`:  `0.80 / 1.25 / 1.70`
#[inline]
pub fn output_sharpen_gain(target: OutputSharpenTarget, amount: OutputSharpenAmount) -> f32 {
    use OutputSharpenAmount::*;
    use OutputSharpenTarget::*;
    match (target, amount) {
        (Screen, Low) => 0.45,
        (Screen, Standard) => 0.75,
        (Screen, High) => 1.10,
        (Glossy, Low) => 0.65,
        (Glossy, Standard) => 1.05,
        (Glossy, High) => 1.45,
        (Matte, Low) => 0.80,
        (Matte, Standard) => 1.25,
        (Matte, High) => 1.70,
    }
}

fn gaussian_blur_3x3_luma(src: &[f32], w: usize, h: usize) -> Vec<f32> {
    let mut dst = vec![0.0_f32; w * h];
    let (w_max, h_max) = (w - 1, h - 1);
    for y in 0..h {
        let (r0, r1, r2) = (y.saturating_sub(1) * w, y * w, (y + 1).min(h_max) * w);
        for x in 0..w {
            let (x0, x2) = (x.saturating_sub(1), (x + 1).min(w_max));
            dst[r1 + x] = (src[r0 + x0]
                + 2.0 * src[r0 + x]
                + src[r0 + x2]
                + 2.0 * src[r1 + x0]
                + 4.0 * src[r1 + x]
                + 2.0 * src[r1 + x2]
                + src[r2 + x0]
                + 2.0 * src[r2 + x]
                + src[r2 + x2])
                * (1.0 / 16.0);
        }
    }
    dst
}

fn compute_output_sharpen_deltas(
    y_buf: &[f32],
    w: usize,
    h: usize,
    opts: &OutputSharpeningOptions,
) -> Vec<f32> {
    let gain = output_sharpen_gain(opts.target, opts.amount);
    let blur1 = gaussian_blur_3x3_luma(y_buf, w, h);
    let blur_y = if opts.target == OutputSharpenTarget::Matte {
        gaussian_blur_3x3_luma(&blur1, w, h)
    } else {
        blur1
    };
    let mut deltas = vec![0.0_f32; w * h];
    let (w_max, h_max) = (w - 1, h - 1);
    for y in 0..h {
        let (r0, r1, r2) = (y.saturating_sub(1) * w, y * w, (y + 1).min(h_max) * w);
        for x in 0..w {
            let (x0, x2) = (x.saturating_sub(1), (x + 1).min(w_max));
            let (mut min_y, mut max_y) = (y_buf[r1 + x], y_buf[r1 + x]);
            for r in [r0, r1, r2] {
                for c in [x0, x, x2] {
                    let v = y_buf[r + c];
                    min_y = min_y.min(v);
                    max_y = max_y.max(v);
                }
            }
            let idx = r1 + x;
            let cur = y_buf[idx];
            let sharp_y = (cur + (cur - blur_y[idx]) * gain)
                .clamp(min_y - HALO_CLAMP_EPS, max_y + HALO_CLAMP_EPS);
            deltas[idx] = sharp_y - cur;
        }
    }
    deltas
}

fn apply_output_sharpening_u8_interleaved(
    raw: &mut [u8],
    width: u32,
    height: u32,
    ch: usize,
    opts: &OutputSharpeningOptions,
) {
    let (w, h) = (width as usize, height as usize);
    if !opts.enabled || w == 0 || h == 0 || ch < 3 || raw.len() < w * h * ch {
        return;
    }
    let y_buf: Vec<f32> = raw
        .chunks_exact(ch)
        .take(w * h)
        .map(|px| (0.2126 * px[0] as f32 + 0.7152 * px[1] as f32 + 0.0722 * px[2] as f32) * INV_255)
        .collect();
    let deltas = compute_output_sharpen_deltas(&y_buf, w, h, opts);
    for (px, &d) in raw.chunks_exact_mut(ch).zip(deltas.iter()) {
        for chan in px.iter_mut().take(3) {
            *chan = ((*chan as f32 * INV_255 + d).clamp(0.0, 1.0) * 255.0).round() as u8;
        }
    }
}

/// Applies halo-clamped Rec.709 luminance post-resize Output Sharpening (`ARCH-052`)
/// in-place on a packed 8-bit RGB buffer (`ch == 3`).
pub fn apply_output_sharpening_rgb8(
    raw: &mut [u8],
    width: u32,
    height: u32,
    opts: &OutputSharpeningOptions,
) {
    apply_output_sharpening_u8_interleaved(raw, width, height, 3, opts);
}

/// Applies halo-clamped Rec.709 luminance post-resize Output Sharpening (`ARCH-052`)
/// in-place on a packed 16-bit RGB buffer (`ch == 3`).
pub fn apply_output_sharpening_rgb16(
    raw: &mut [u16],
    width: u32,
    height: u32,
    opts: &OutputSharpeningOptions,
) {
    let (w, h) = (width as usize, height as usize);
    if !opts.enabled || w == 0 || h == 0 || raw.len() < w * h * 3 {
        return;
    }
    let mut y_buf = Vec::with_capacity(w * h);
    for px in raw.chunks_exact(3).take(w * h) {
        let r = px[0] as f32 * INV_65535;
        let g = px[1] as f32 * INV_65535;
        let b = px[2] as f32 * INV_65535;
        y_buf.push(0.2126 * r + 0.7152 * g + 0.0722 * b);
    }
    let deltas = compute_output_sharpen_deltas(&y_buf, w, h, opts);
    for (px, &d) in raw.chunks_exact_mut(3).zip(deltas.iter()) {
        for chan in px.iter_mut() {
            let v = (*chan as f32 * INV_65535 + d).clamp(0.0, 1.0);
            *chan = (v * 65_535.0).round() as u16;
        }
    }
}

pub(crate) fn apply_output_sharpening_dynamic(
    img: &mut DynamicImage,
    opts: &OutputSharpeningOptions,
) {
    if !opts.enabled {
        return;
    }
    let (w, h) = (img.width(), img.height());
    match img {
        DynamicImage::ImageRgb8(buf) => {
            apply_output_sharpening_u8_interleaved(buf.as_mut(), w, h, 3, opts);
        }
        DynamicImage::ImageRgba8(buf) => {
            apply_output_sharpening_u8_interleaved(buf.as_mut(), w, h, 4, opts);
        }
        other => {
            let mut rgb = other.to_rgb8();
            apply_output_sharpening_u8_interleaved(rgb.as_mut(), w, h, 3, opts);
            *other = DynamicImage::ImageRgb8(rgb);
        }
    }
}

pub(crate) fn apply_watermark_rgb16(
    rgb16: &mut [u16],
    width: u32,
    height: u32,
    wm: &ExportWatermark,
) {
    if !wm.enabled || wm.text.trim().is_empty() || width == 0 || height == 0 {
        return;
    }
    let mut black = DynamicImage::ImageRgb8(RgbImage::from_pixel(width, height, Rgb([0, 0, 0])));
    let mut white =
        DynamicImage::ImageRgb8(RgbImage::from_pixel(width, height, Rgb([255, 255, 255])));
    apply_watermark_in_place(&mut black, wm);
    apply_watermark_in_place(&mut white, wm);
    let b_raw = black.into_rgb8().into_raw();
    let w_raw = white.into_rgb8().into_raw();
    for i in 0..rgb16.len() {
        let (b, w) = (b_raw[i], w_raw[i]);
        if b == 0 && w == 255 {
            continue;
        }
        let inv_a = ((w as f32) - (b as f32)).clamp(0.0, 255.0) / 255.0;
        let color_term = (b as f32) / 255.0;
        let src = (rgb16[i] as f32) / 65_535.0;
        rgb16[i] = ((src * inv_a + color_term).clamp(0.0, 1.0) * 65_535.0).round() as u16;
    }
}

pub(crate) fn format_extension(format: ExportFormat) -> &'static str {
    match format {
        ExportFormat::Jpeg | ExportFormat::UltraHdrJpeg => "jpg",
        ExportFormat::Png => "png",
        ExportFormat::Webp => "webp",
        ExportFormat::Avif | ExportFormat::HdrAvif => "avif",
        ExportFormat::Tiff16 | ExportFormat::Tiff32f => "tif",
    }
}

fn extract_yyyymmdd(iso_opt: Option<&str>, fallback_iso: &str) -> String {
    for candidate in [iso_opt, Some(fallback_iso)].into_iter().flatten() {
        let digits: String = candidate
            .chars()
            .take(10)
            .filter(|c| c.is_ascii_digit())
            .collect();
        if digits.len() == 8 {
            return digits;
        }
    }
    Utc::now().format("%Y%m%d").to_string()
}

fn sanitize_filename_stem(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| match c {
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' => '_',
            c if c.is_control() => '_',
            other => other,
        })
        .collect();
    cleaned.trim().trim_end_matches(['.', ' ']).to_string()
}

/// Formats an export filename from a naming template supporting `{original}`, `{date}`, and `{seq}`
/// (1-based zero-padded 3-digit sequence), automatically appending `.jpg`, `.png`, or `.webp`.
pub fn format_export_filename(
    template: &str,
    original_file_name: &str,
    captured_at: Option<&str>,
    imported_at: &str,
    seq: usize,
    format: ExportFormat,
) -> String {
    let stem = Path::new(original_file_name)
        .file_stem()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("photo");

    let date_token = extract_yyyymmdd(captured_at, imported_at);
    let seq_token = format!("{:03}", seq);

    let effective_template = if template.trim().is_empty() {
        "{original}_edited"
    } else {
        template.trim()
    };

    let expanded = effective_template
        .replace("{original}", stem)
        .replace("{date}", &date_token)
        .replace("{seq}", &seq_token);

    let mut sanitized = sanitize_filename_stem(&expanded);
    let lower = sanitized.to_ascii_lowercase();
    for suffix in [".jpeg", ".jpg", ".png", ".webp", ".tiff", ".tif"] {
        if lower.ends_with(suffix) {
            sanitized.truncate(sanitized.len() - suffix.len());
            sanitized = sanitize_filename_stem(&sanitized);
            break;
        }
    }

    if sanitized.is_empty() {
        sanitized = format!("export_{}", seq_token);
    }

    format!("{}.{}", sanitized, format_extension(format))
}

pub(crate) fn deduplicate_batch_filename(
    base_file_name: String,
    format: ExportFormat,
    used_lower: &mut HashSet<String>,
) -> String {
    if used_lower.insert(base_file_name.to_ascii_lowercase()) {
        return base_file_name;
    }

    let ext = format_extension(format);
    let suffix = format!(".{}", ext);
    let stem = base_file_name
        .strip_suffix(&suffix)
        .unwrap_or(&base_file_name);

    let mut counter = 2usize;
    loop {
        let candidate = format!("{}_{}.{}", stem, counter, ext);
        if used_lower.insert(candidate.to_ascii_lowercase()) {
            return candidate;
        }
        counter += 1;
    }
}
