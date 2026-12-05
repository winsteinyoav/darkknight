use image::DynamicImage;

use crate::models::{ExportWatermark, WatermarkPosition};

const GLYPH_COLS: usize = 5;
const GLYPH_ROWS: usize = 7;

/// Computes `(margin, scaled_font_px)` matching Sprint 6 Section 4.2.
pub fn compute_watermark_metrics(width: u32, height: u32, font_size: f64) -> (i32, i32) {
    let min_edge = width.min(height) as f64;
    let max_edge = width.max(height) as f64;
    let margin = (min_edge * 0.035).round().max(12.0) as i32;
    let clamped_font = if font_size.is_finite() {
        font_size.clamp(12.0, 96.0)
    } else {
        28.0
    };
    let scaled_font_px = (clamped_font * (max_edge / 1920.0)).round().max(10.0) as i32;
    (margin, scaled_font_px)
}

struct TextLayout {
    chars: Vec<char>,
    origin_x: i32,
    origin_y: i32,
    glyph_w: i32,
    glyph_h: i32,
    advance: i32,
    shadow_offset: i32,
    opacity: f32,
}

fn build_watermark_layout(
    width: u32,
    height: u32,
    watermark: &ExportWatermark,
) -> Option<TextLayout> {
    if !watermark.enabled || width == 0 || height == 0 {
        return None;
    }
    let text = watermark.text.trim();
    if text.is_empty() {
        return None;
    }
    let wm = watermark.clamped();
    let opacity = (wm.opacity / 100.0) as f32;
    let (margin, scaled_font_px) = compute_watermark_metrics(width, height, wm.font_size);
    let chars: Vec<char> = text.chars().collect();
    if chars.is_empty() {
        return None;
    }
    let glyph_h = scaled_font_px.max(10);
    let glyph_w = ((glyph_h as f64) * (GLYPH_COLS as f64 / GLYPH_ROWS as f64))
        .round()
        .max(6.0) as i32;
    let spacing = ((glyph_h as f64) * 0.22).round().max(2.0) as i32;
    let advance = glyph_w + spacing;
    let text_w = (chars.len() as i32 - 1) * advance + glyph_w;
    let origin_x = match wm.position {
        WatermarkPosition::TopLeft
        | WatermarkPosition::MiddleLeft
        | WatermarkPosition::BottomLeft => margin,
        WatermarkPosition::TopCenter
        | WatermarkPosition::Center
        | WatermarkPosition::BottomCenter => (width as i32 - text_w) / 2,
        WatermarkPosition::TopRight
        | WatermarkPosition::MiddleRight
        | WatermarkPosition::BottomRight => width as i32 - margin - text_w,
    };
    let origin_y = match wm.position {
        WatermarkPosition::TopLeft | WatermarkPosition::TopCenter | WatermarkPosition::TopRight => {
            margin
        }
        WatermarkPosition::MiddleLeft
        | WatermarkPosition::Center
        | WatermarkPosition::MiddleRight => (height as i32 - glyph_h) / 2,
        WatermarkPosition::BottomLeft
        | WatermarkPosition::BottomCenter
        | WatermarkPosition::BottomRight => height as i32 - margin - glyph_h,
    };
    Some(TextLayout {
        chars,
        origin_x,
        origin_y,
        glyph_w,
        glyph_h,
        advance,
        shadow_offset: (glyph_h / 20).max(1),
        opacity,
    })
}

/// Stamps an antialiased text watermark with subtle 1px dark drop shadow onto `img` in place.
/// Exact no-op when `!watermark.enabled` or `watermark.text.trim().is_empty()`.
pub fn apply_watermark_in_place(img: &mut DynamicImage, watermark: &ExportWatermark) {
    let Some(layout) = build_watermark_layout(img.width(), img.height(), watermark) else {
        return;
    };

    match img {
        DynamicImage::ImageRgb8(rgb) => {
            let (w, h) = (rgb.width() as usize, rgb.height() as usize);
            stamp_with_shadow_sample(rgb.as_mut(), w, h, 3, &layout);
        }
        DynamicImage::ImageRgba8(rgba) => {
            let (w, h) = (rgba.width() as usize, rgba.height() as usize);
            stamp_with_shadow_sample(rgba.as_mut(), w, h, 4, &layout);
        }
        _ if img.color().has_alpha() => {
            let mut rgba = img.to_rgba8();
            let (w, h) = (rgba.width() as usize, rgba.height() as usize);
            stamp_with_shadow_sample(rgba.as_mut(), w, h, 4, &layout);
            *img = DynamicImage::ImageRgba8(rgba);
        }
        _ => {
            let mut rgb = img.to_rgb8();
            let (w, h) = (rgb.width() as usize, rgb.height() as usize);
            stamp_with_shadow_sample(rgb.as_mut(), w, h, 3, &layout);
            *img = DynamicImage::ImageRgb8(rgb);
        }
    }
}

/// Zero-allocation 16-bit RGB watermark compositing (avoids full-frame scratch buffers).
pub(crate) fn apply_watermark_rgb16_in_place(
    rgb16: &mut [u16],
    width: u32,
    height: u32,
    watermark: &ExportWatermark,
) {
    let Some(layout) = build_watermark_layout(width, height, watermark) else {
        return;
    };
    stamp_with_shadow_sample(rgb16, width as usize, height as usize, 3, &layout);
}

fn stamp_with_shadow_sample<T: crate::imaging::color_math::PixelSample>(
    buf: &mut [T],
    w: usize,
    h: usize,
    ch: usize,
    l: &TextLayout,
) {
    if buf.len() < w.saturating_mul(h).saturating_mul(ch) {
        return;
    }
    let stride = w * ch;
    for (ox, oy, color_unit, alpha) in [
        (
            l.origin_x + l.shadow_offset,
            l.origin_y + l.shadow_offset,
            0.0_f32,
            0.45 * l.opacity,
        ),
        (l.origin_x, l.origin_y, 1.0_f32, l.opacity),
    ] {
        if alpha <= 0.0 {
            continue;
        }
        rasterize_text_5x7(
            &l.chars,
            ox,
            oy,
            l.glyph_w,
            l.glyph_h,
            l.advance,
            w,
            h,
            |px, py, hits| {
                let a = (hits * alpha).clamp(0.0, 1.0);
                let inv_a = 1.0 - a;
                let off = py * stride + px * ch;
                for c in 0..3 {
                    buf[off + c] = T::from_unit(buf[off + c].to_unit() * inv_a + color_unit * a);
                }
            },
        );
    }
}

/// Shared 2×2 supersampled 5×7 bitmap text rasterizer used by watermarks, frame captions,
/// and contact sheets.
#[allow(clippy::too_many_arguments)]
pub(crate) fn rasterize_text_5x7(
    chars: &[char],
    origin_x: i32,
    origin_y: i32,
    glyph_w: i32,
    glyph_h: i32,
    advance: i32,
    img_w: usize,
    img_h: usize,
    mut plot: impl FnMut(usize, usize, f32),
) {
    if glyph_w <= 0 || glyph_h <= 0 {
        return;
    }
    let inv_gw = GLYPH_COLS as f32 / glyph_w as f32;
    let inv_gh = GLYPH_ROWS as f32 / glyph_h as f32;
    for (idx, &c) in chars.iter().enumerate() {
        let bitmap = glyph_5x7(c);
        if bitmap == [0; GLYPH_ROWS] {
            continue;
        }
        let gx0 = origin_x + (idx as i32) * advance;
        for py in origin_y.max(0)..(origin_y + glyph_h).min(img_h as i32) {
            let ly = (py - origin_y) as f32;
            for px in gx0.max(0)..(gx0 + glyph_w).min(img_w as i32) {
                let lx = (px - gx0) as f32;
                let mut hits = 0.0_f32;
                for sy in [0.25_f32, 0.75_f32] {
                    let row = bitmap[(((ly + sy) * inv_gh).floor() as usize).min(GLYPH_ROWS - 1)];
                    for sx in [0.25_f32, 0.75_f32] {
                        let gc = (((lx + sx) * inv_gw).floor() as usize).min(GLYPH_COLS - 1);
                        hits += (((row >> (GLYPH_COLS - 1 - gc)) & 1) as f32) * 0.25;
                    }
                }
                if hits > 0.0 {
                    plot(px as usize, py as usize, hits);
                }
            }
        }
    }
}

/// Centers and scales `text` inside `(bx, by, bw, bh)` on a `(img_w, img_h)` canvas and calls `plot`.
#[allow(clippy::too_many_arguments)]
pub(crate) fn rasterize_centered_text_5x7(
    img_w: usize,
    img_h: usize,
    rect: (i32, i32, i32, i32),
    text: &str,
    height_frac: f64,
    width_frac: f64,
    min_gh: f64,
    max_gh: f64,
    plot: impl FnMut(usize, usize, f32),
) {
    let (bx, by, bw, bh) = rect;
    let chars: Vec<char> = text.chars().collect();
    if chars.is_empty() || bw < 12 || bh < 8 {
        return;
    }
    let max_tw = (bw as f64 * width_frac).max(8.0);
    let mut gh = ((bh as f64) * height_frac).round().clamp(min_gh, max_gh) as i32;
    let measure = |h: i32| {
        let gw = ((h as f64) * (GLYPH_COLS as f64 / GLYPH_ROWS as f64))
            .round()
            .max(5.0) as i32;
        let adv = gw + ((h as f64) * 0.24).round().max(1.0) as i32;
        (gw, adv, (chars.len() as i32 - 1) * adv + gw)
    };
    let (mut gw, mut adv, mut tw) = measure(gh);
    while gh > 7 && (tw as f64) > max_tw {
        gh -= 1;
        (gw, adv, tw) = measure(gh);
    }
    rasterize_text_5x7(
        &chars,
        bx + (bw - tw) / 2,
        by + (bh - gh) / 2,
        gw,
        gh,
        adv,
        img_w,
        img_h,
        plot,
    );
}

/// Crisp built-in 5×7 bitmap glyphs (bits 4..0 per row) covering ASCII 0x20..=0x7E + © ® ™ • – —.
pub(crate) fn glyph_5x7(c: char) -> [u8; GLYPH_ROWS] {
    match c {
        ' ' => [0, 0, 0, 0, 0, 0, 0],
        '!' => [0x04, 0x04, 0x04, 0x04, 0x04, 0x00, 0x04],
        '"' => [0x0A, 0x0A, 0x0A, 0x00, 0x00, 0x00, 0x00],
        '#' => [0x0A, 0x0A, 0x1F, 0x0A, 0x1F, 0x0A, 0x0A],
        '$' => [0x04, 0x0F, 0x14, 0x0E, 0x05, 0x1E, 0x04],
        '%' => [0x18, 0x19, 0x02, 0x04, 0x08, 0x13, 0x03],
        '&' => [0x0C, 0x12, 0x14, 0x08, 0x15, 0x12, 0x0D],
        '\'' => [0x04, 0x04, 0x08, 0x00, 0x00, 0x00, 0x00],
        '(' => [0x02, 0x04, 0x08, 0x08, 0x08, 0x04, 0x02],
        ')' => [0x08, 0x04, 0x02, 0x02, 0x02, 0x04, 0x08],
        '*' => [0x00, 0x04, 0x15, 0x0E, 0x15, 0x04, 0x00],
        '+' => [0x00, 0x04, 0x04, 0x1F, 0x04, 0x04, 0x00],
        ',' => [0x00, 0x00, 0x00, 0x00, 0x04, 0x04, 0x08],
        '-' | '\u{2013}' | '\u{2014}' => [0x00, 0x00, 0x00, 0x1F, 0x00, 0x00, 0x00],
        '.' => [0x00, 0x00, 0x00, 0x00, 0x00, 0x06, 0x06],
        '/' => [0x01, 0x01, 0x02, 0x04, 0x08, 0x10, 0x10],
        '0' => [0x0E, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0E],
        '1' => [0x04, 0x0C, 0x04, 0x04, 0x04, 0x04, 0x0E],
        '2' => [0x0E, 0x11, 0x01, 0x02, 0x04, 0x08, 0x1F],
        '3' => [0x1F, 0x02, 0x04, 0x02, 0x01, 0x11, 0x0E],
        '4' => [0x02, 0x06, 0x0A, 0x12, 0x1F, 0x02, 0x02],
        '5' => [0x1F, 0x10, 0x1E, 0x01, 0x01, 0x11, 0x0E],
        '6' => [0x06, 0x08, 0x10, 0x1E, 0x11, 0x11, 0x0E],
        '7' => [0x1F, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08],
        '8' => [0x0E, 0x11, 0x11, 0x0E, 0x11, 0x11, 0x0E],
        '9' => [0x0E, 0x11, 0x11, 0x0F, 0x01, 0x02, 0x0C],
        ':' => [0x00, 0x06, 0x06, 0x00, 0x06, 0x06, 0x00],
        ';' => [0x00, 0x06, 0x06, 0x00, 0x06, 0x04, 0x08],
        '<' => [0x02, 0x04, 0x08, 0x10, 0x08, 0x04, 0x02],
        '=' => [0x00, 0x00, 0x1F, 0x00, 0x1F, 0x00, 0x00],
        '>' => [0x08, 0x04, 0x02, 0x01, 0x02, 0x04, 0x08],
        '?' => [0x0E, 0x11, 0x01, 0x02, 0x04, 0x00, 0x04],
        '@' => [0x0E, 0x11, 0x17, 0x15, 0x17, 0x10, 0x0E],
        'A' => [0x0E, 0x11, 0x11, 0x1F, 0x11, 0x11, 0x11],
        'B' => [0x1E, 0x11, 0x11, 0x1E, 0x11, 0x11, 0x1E],
        'C' => [0x0E, 0x11, 0x10, 0x10, 0x10, 0x11, 0x0E],
        'D' => [0x1C, 0x12, 0x11, 0x11, 0x11, 0x12, 0x1C],
        'E' => [0x1F, 0x10, 0x10, 0x1E, 0x10, 0x10, 0x1F],
        'F' => [0x1F, 0x10, 0x10, 0x1E, 0x10, 0x10, 0x10],
        'G' => [0x0E, 0x11, 0x10, 0x17, 0x11, 0x11, 0x0F],
        'H' => [0x11, 0x11, 0x11, 0x1F, 0x11, 0x11, 0x11],
        'I' => [0x0E, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0E],
        'J' => [0x07, 0x02, 0x02, 0x02, 0x02, 0x12, 0x0C],
        'K' => [0x11, 0x12, 0x14, 0x18, 0x14, 0x12, 0x11],
        'L' => [0x10, 0x10, 0x10, 0x10, 0x10, 0x10, 0x1F],
        'M' => [0x11, 0x1B, 0x15, 0x15, 0x11, 0x11, 0x11],
        'N' => [0x11, 0x19, 0x15, 0x13, 0x11, 0x11, 0x11],
        'O' => [0x0E, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0E],
        'P' => [0x1E, 0x11, 0x11, 0x1E, 0x10, 0x10, 0x10],
        'Q' => [0x0E, 0x11, 0x11, 0x11, 0x15, 0x12, 0x0D],
        'R' => [0x1E, 0x11, 0x11, 0x1E, 0x14, 0x12, 0x11],
        'S' => [0x0F, 0x10, 0x10, 0x0E, 0x01, 0x01, 0x1E],
        'T' => [0x1F, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
        'U' => [0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0E],
        'V' => [0x11, 0x11, 0x11, 0x11, 0x11, 0x0A, 0x04],
        'W' => [0x11, 0x11, 0x11, 0x15, 0x15, 0x1B, 0x11],
        'X' => [0x11, 0x11, 0x0A, 0x04, 0x0A, 0x11, 0x11],
        'Y' => [0x11, 0x11, 0x0A, 0x04, 0x04, 0x04, 0x04],
        'Z' => [0x1F, 0x01, 0x02, 0x04, 0x08, 0x10, 0x1F],
        '[' => [0x0E, 0x08, 0x08, 0x08, 0x08, 0x08, 0x0E],
        '\\' => [0x10, 0x10, 0x08, 0x04, 0x02, 0x01, 0x01],
        ']' => [0x0E, 0x02, 0x02, 0x02, 0x02, 0x02, 0x0E],
        '^' => [0x04, 0x0A, 0x11, 0x00, 0x00, 0x00, 0x00],
        '_' => [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x1F],
        '`' => [0x08, 0x04, 0x02, 0x00, 0x00, 0x00, 0x00],
        'a' => [0x00, 0x00, 0x0E, 0x01, 0x0F, 0x11, 0x0F],
        'b' => [0x10, 0x10, 0x1E, 0x11, 0x11, 0x11, 0x1E],
        'c' => [0x00, 0x00, 0x0E, 0x10, 0x10, 0x11, 0x0E],
        'd' => [0x01, 0x01, 0x0F, 0x11, 0x11, 0x11, 0x0F],
        'e' => [0x00, 0x00, 0x0E, 0x11, 0x1F, 0x10, 0x0E],
        'f' => [0x06, 0x09, 0x08, 0x1C, 0x08, 0x08, 0x08],
        'g' => [0x00, 0x0F, 0x11, 0x11, 0x0F, 0x01, 0x0E],
        'h' => [0x10, 0x10, 0x1E, 0x11, 0x11, 0x11, 0x11],
        'i' => [0x04, 0x00, 0x0C, 0x04, 0x04, 0x04, 0x0E],
        'j' => [0x02, 0x00, 0x06, 0x02, 0x02, 0x12, 0x0C],
        'k' => [0x10, 0x10, 0x12, 0x14, 0x18, 0x14, 0x12],
        'l' => [0x0C, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0E],
        'm' => [0x00, 0x00, 0x1A, 0x15, 0x15, 0x15, 0x11],
        'n' => [0x00, 0x00, 0x1E, 0x11, 0x11, 0x11, 0x11],
        'o' => [0x00, 0x00, 0x0E, 0x11, 0x11, 0x11, 0x0E],
        'p' => [0x00, 0x00, 0x1E, 0x11, 0x1E, 0x10, 0x10],
        'q' => [0x00, 0x00, 0x0F, 0x11, 0x0F, 0x01, 0x01],
        'r' => [0x00, 0x00, 0x16, 0x19, 0x10, 0x10, 0x10],
        's' => [0x00, 0x00, 0x0F, 0x10, 0x0E, 0x01, 0x1E],
        't' => [0x08, 0x08, 0x1C, 0x08, 0x08, 0x09, 0x06],
        'u' => [0x00, 0x00, 0x11, 0x11, 0x11, 0x13, 0x0D],
        'v' => [0x00, 0x00, 0x11, 0x11, 0x11, 0x0A, 0x04],
        'w' => [0x00, 0x00, 0x11, 0x11, 0x15, 0x15, 0x0A],
        'x' => [0x00, 0x00, 0x11, 0x0A, 0x04, 0x0A, 0x11],
        'y' => [0x00, 0x00, 0x11, 0x11, 0x0F, 0x01, 0x0E],
        'z' => [0x00, 0x00, 0x1F, 0x02, 0x04, 0x08, 0x1F],
        '{' => [0x02, 0x04, 0x04, 0x08, 0x04, 0x04, 0x02],
        '|' => [0x04, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
        '}' => [0x08, 0x04, 0x04, 0x02, 0x04, 0x04, 0x08],
        '~' => [0x00, 0x00, 0x08, 0x15, 0x02, 0x00, 0x00],
        '\u{00A9}' => [0x0E, 0x11, 0x15, 0x17, 0x15, 0x11, 0x0E], // ©
        '\u{00AE}' => [0x0E, 0x11, 0x15, 0x16, 0x15, 0x11, 0x0E], // ®
        '\u{2122}' => [0x1B, 0x0A, 0x0E, 0x0A, 0x00, 0x00, 0x00], // ™
        '\u{2022}' => [0x00, 0x00, 0x06, 0x0F, 0x06, 0x00, 0x00], // •
        _ => [0x1F, 0x11, 0x11, 0x11, 0x11, 0x11, 0x1F],
    }
}
