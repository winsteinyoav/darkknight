//! Fine-Art Gallery Border & EXIF Mat Frame Engine (`ARCH-068`) for 8-bit & 16-bit RGB export.

use image::{DynamicImage, RgbImage};

use crate::imaging::watermark::glyph_5x7;
use crate::models::{ExifData, ExportBorderOptions, ExportBorderStyle, IptcMetadata};

const GLYPH_COLS: usize = 5;
const GLYPH_ROWS: usize = 7;
const WARM_RAG_INNER: [u8; 3] = [0xD4, 0xCE, 0xC2];
const EXIF_TEXT: [u8; 3] = [0x2B, 0x2B, 0x2B];

#[inline]
fn u8_to_u16(c: u8) -> u16 {
    (c as u16) * 257
}

#[inline]
pub fn border_mat_rgb(style: ExportBorderStyle) -> [u8; 3] {
    match style {
        ExportBorderStyle::None | ExportBorderStyle::GalleryWhite => [0xF8, 0xF8, 0xF6],
        ExportBorderStyle::DarkroomBlack => [0x14, 0x14, 0x14],
        ExportBorderStyle::WarmRag => [0xEF, 0xEA, 0xE0],
        ExportBorderStyle::ExifMat => [0xF6, 0xF5, 0xF2],
    }
}

/// Computes `(pad, bottom_pad)` matching Spec §3.3:
/// `pad = max(4, round(min(w, h) * width_pct / 100))`,
/// `bottom_pad = max(round(pad * 1.9), 44)` for `ExifMat` else `pad`.
pub fn compute_border_padding(width: u32, height: u32, border: &ExportBorderOptions) -> (u32, u32) {
    if border.style == ExportBorderStyle::None || width == 0 || height == 0 {
        return (0, 0);
    }
    let c = border.clamped();
    let pad = ((width.min(height) as f64) * (c.width_pct / 100.0))
        .round()
        .max(4.0) as u32;
    let bottom = if c.style == ExportBorderStyle::ExifMat {
        ((pad as f64) * 1.9).round().max(44.0) as u32
    } else {
        pad
    };
    (pad, bottom)
}

/// Formats a crisp gallery EXIF caption strip for `ExifMat` borders.
pub fn format_exif_mat_caption(
    exif: Option<&ExifData>,
    iptc: Option<&IptcMetadata>,
) -> Option<String> {
    let mut parts: Vec<String> = Vec::with_capacity(6);
    let push_opt = |vec: &mut Vec<String>, s: Option<&String>| {
        if let Some(t) = s.map(|v| v.trim()).filter(|v| !v.is_empty()) {
            vec.push(t.to_string());
        }
    };
    if let Some(ex) = exif {
        push_opt(&mut parts, ex.camera_model.as_ref());
        push_opt(&mut parts, ex.lens.as_ref());
        if let Some(fl) = ex.focal_length.filter(|v| v.is_finite() && *v > 0.0) {
            parts.push(if (fl - fl.round()).abs() < 0.05 {
                format!("{}mm", fl.round() as u32)
            } else {
                format!("{fl:.1}mm")
            });
        }
        if let Some(ap) = ex.aperture.filter(|v| v.is_finite() && *v > 0.0) {
            parts.push(format!("f/{ap:.1}"));
        }
        if let Some(ss) = ex
            .shutter_speed
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            parts.push(if ss.ends_with(['s', 'S', '"']) {
                ss.to_string()
            } else {
                format!("{ss}s")
            });
        }
        if let Some(iso) = ex.iso.filter(|&v| v > 0) {
            parts.push(format!("ISO {iso}"));
        }
    }
    if parts.is_empty() {
        if let Some(meta) = iptc {
            push_opt(&mut parts, meta.title.as_ref());
            push_opt(&mut parts, meta.creator.as_ref());
        }
    }
    (!parts.is_empty()).then(|| parts.join(" \u{2022} "))
}

fn draw_centered_caption<F: FnMut(usize, usize, f32)>(
    ow: usize,
    oh: usize,
    y_start: usize,
    b_pad: usize,
    text: &str,
    mut blend: F,
) {
    let chars: Vec<char> = text.chars().collect();
    if chars.is_empty() || b_pad < 10 || ow < 16 {
        return;
    }
    let max_tw = (ow as f64 * 0.88).max(8.0);
    let mut gh = ((b_pad as f64) * 0.34).round().clamp(10.0, 32.0) as i32;
    let dims = |h: i32| {
        let gw = ((h as f64) * (GLYPH_COLS as f64 / GLYPH_ROWS as f64))
            .round()
            .max(5.0) as i32;
        let adv = gw + ((h as f64) * 0.24).round().max(1.0) as i32;
        (gw, adv, (chars.len() as i32 - 1) * adv + gw)
    };
    let (mut gw, mut adv, mut tw) = dims(gh);
    while gh > 7 && (tw as f64) > max_tw {
        gh -= 1;
        (gw, adv, tw) = dims(gh);
    }
    let ox = (ow as i32 - tw) / 2;
    let oy = y_start as i32 + (b_pad as i32 - gh) / 2;
    let (inv_gw, inv_gh) = (GLYPH_COLS as f32 / gw as f32, GLYPH_ROWS as f32 / gh as f32);

    for (idx, &c) in chars.iter().enumerate() {
        let bmp = glyph_5x7(c);
        if bmp == [0; GLYPH_ROWS] {
            continue;
        }
        let gx0 = ox + (idx as i32) * adv;
        for py in oy.max(0)..(oy + gh).min(oh as i32) {
            let ly = (py - oy) as f32;
            for px in gx0.max(0)..(gx0 + gw).min(ow as i32) {
                let lx = (px - gx0) as f32;
                let mut hits = 0.0_f32;
                for sy in [0.25_f32, 0.75_f32] {
                    let row = bmp[(((ly + sy) * inv_gh).floor() as usize).min(GLYPH_ROWS - 1)];
                    for sx in [0.25_f32, 0.75_f32] {
                        let gc = (((lx + sx) * inv_gw).floor() as usize).min(GLYPH_COLS - 1);
                        hits += (((row >> (GLYPH_COLS - 1 - gc)) & 1) as f32) * 0.25;
                    }
                }
                if hits > 0.0 {
                    blend(px as usize, py as usize, hits);
                }
            }
        }
    }
}

fn build_framed<T: Copy + Default, F: FnMut(&mut [T], usize, f32)>(
    src: &[T],
    dims: (u32, u32),
    border: &ExportBorderOptions,
    colors: ([T; 3], [T; 3]),
    meta: (Option<&ExifData>, Option<&IptcMetadata>),
    mut blend: F,
) -> (Vec<T>, u32, u32) {
    let (width, height) = dims;
    let (pad, b_pad) = compute_border_padding(width, height, border);
    let expected = (width as usize)
        .saturating_mul(height as usize)
        .saturating_mul(3);
    if pad == 0 || src.len() != expected {
        return (src.to_vec(), width, height);
    }
    let (out_w, out_h) = (width + pad * 2, height + pad + b_pad);
    let (ow, oh) = (out_w as usize, out_h as usize);
    let (w, h, p) = (width as usize, height as usize, pad as usize);
    let (mat, warm_inner) = colors;
    let mut out = vec![T::default(); ow * oh * 3];
    for px in out.chunks_exact_mut(3) {
        px.copy_from_slice(&mat);
    }
    if border.style == ExportBorderStyle::WarmRag && p >= 1 {
        let (x0, x1, y0, y1) = (p - 1, p + w, p - 1, p + h);
        for x in x0..=x1 {
            out[(y0 * ow + x) * 3..(y0 * ow + x) * 3 + 3].copy_from_slice(&warm_inner);
            out[(y1 * ow + x) * 3..(y1 * ow + x) * 3 + 3].copy_from_slice(&warm_inner);
        }
        for y in y0..=y1 {
            out[(y * ow + x0) * 3..(y * ow + x0) * 3 + 3].copy_from_slice(&warm_inner);
            out[(y * ow + x1) * 3..(y * ow + x1) * 3 + 3].copy_from_slice(&warm_inner);
        }
    }
    for y in 0..h {
        let dst = ((y + p) * ow + p) * 3;
        out[dst..dst + w * 3].copy_from_slice(&src[y * w * 3..(y + 1) * w * 3]);
    }
    if border.style == ExportBorderStyle::ExifMat {
        if let Some(text) = format_exif_mat_caption(meta.0, meta.1) {
            draw_centered_caption(ow, oh, p + h, b_pad as usize, &text, |x, y, a| {
                blend(&mut out, (y * ow + x) * 3, a);
            });
        }
    }
    (out, out_w, out_h)
}

/// Applies fine-art gallery border & optional EXIF mat to a packed 8-bit RGB buffer (`ch == 3`).
pub fn apply_frame_border_u8(
    src_rgb: &[u8],
    width: u32,
    height: u32,
    border: &ExportBorderOptions,
    exif: Option<&ExifData>,
    iptc: Option<&IptcMetadata>,
) -> (Vec<u8>, u32, u32) {
    let colors = (border_mat_rgb(border.style), WARM_RAG_INNER);
    build_framed(
        src_rgb,
        (width, height),
        border,
        colors,
        (exif, iptc),
        |out, off, a| {
            for c in 0..3 {
                let v = out[off + c] as f32 * (1.0 - a) + EXIF_TEXT[c] as f32 * a;
                out[off + c] = v.round() as u8;
            }
        },
    )
}

/// Applies fine-art gallery border & optional EXIF mat to a packed 16-bit RGB buffer (`ch == 3`).
pub fn apply_frame_border_u16(
    src_rgb16: &[u16],
    width: u32,
    height: u32,
    border: &ExportBorderOptions,
    exif: Option<&ExifData>,
    iptc: Option<&IptcMetadata>,
) -> (Vec<u16>, u32, u32) {
    let colors = (
        border_mat_rgb(border.style).map(u8_to_u16),
        WARM_RAG_INNER.map(u8_to_u16),
    );
    let tc = EXIF_TEXT.map(u8_to_u16);
    build_framed(
        src_rgb16,
        (width, height),
        border,
        colors,
        (exif, iptc),
        |out, off, a| {
            for c in 0..3 {
                let v = out[off + c] as f32 * (1.0 - a) + tc[c] as f32 * a;
                out[off + c] = v.round() as u16;
            }
        },
    )
}

/// Applies fine-art gallery border to an 8-bit `DynamicImage` (no-op when `style == None`).
pub fn apply_frame_border_dynamic(
    img: DynamicImage,
    border: &ExportBorderOptions,
    exif: Option<&ExifData>,
    iptc: Option<&IptcMetadata>,
) -> DynamicImage {
    if !border.is_active() {
        return img;
    }
    let rgb = img.into_rgb8();
    let (w, h) = rgb.dimensions();
    let (framed, ow, oh) = apply_frame_border_u8(rgb.as_raw(), w, h, border, exif, iptc);
    DynamicImage::ImageRgb8(RgbImage::from_raw(ow, oh, framed).expect("Framed RGB8 size mismatch"))
}
