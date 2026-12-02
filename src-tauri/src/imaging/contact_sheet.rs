//! Multi-Photo Print Contact Sheet / Client Proof Sheet Engine (`ARCH-072`).

use std::fs;
use std::path::Path;

use image::imageops::FilterType;
use image::{DynamicImage, Rgb, RgbImage};
use rayon::prelude::*;

use crate::imaging::cache::write_bytes_atomically;
use crate::imaging::metadata_inject::{
    inject_jpeg_metadata_with_color_space, inject_png_metadata_with_color_space,
};
use crate::imaging::pipeline::apply_edits_to_image_owned;
use crate::imaging::watermark::glyph_5x7;
use crate::imaging::{
    encode_image_for_format, encode_jpeg_bytes, encode_png_bytes, encode_webp_bytes,
    normalize_path, open_dynamic_image,
};
use crate::models::{
    ContactSheetOptions, ContactSheetResult, ExportColorSpace, ExportFormat, PhotoRecord,
};

const GLYPH_COLS: usize = 5;
const GLYPH_ROWS: usize = 7;

fn draw_centered_text(
    canvas: &mut RgbImage,
    rect: (u32, u32, u32, u32),
    text: &str,
    max_gh: i32,
    color: [u8; 3],
) {
    let (bx, by, bw, bh) = rect;
    let chars: Vec<char> = text.chars().collect();
    if chars.is_empty() || bw < 12 || bh < 8 {
        return;
    }
    let (cw, ch) = (canvas.width() as i32, canvas.height() as i32);
    let max_tw = (bw as f64 * 0.92).max(8.0);
    let mut gh = ((bh as f64) * 0.56).round().clamp(9.0, max_gh as f64) as i32;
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
    let (ox, oy) = (
        bx as i32 + (bw as i32 - tw) / 2,
        by as i32 + (bh as i32 - gh) / 2,
    );
    let (inv_gw, inv_gh) = (GLYPH_COLS as f32 / gw as f32, GLYPH_ROWS as f32 / gh as f32);
    let stride = canvas.width() as usize * 3;
    let raw = canvas.as_mut();

    for (idx, &c) in chars.iter().enumerate() {
        let bmp = glyph_5x7(c);
        if bmp == [0; GLYPH_ROWS] {
            continue;
        }
        let gx0 = ox + (idx as i32) * adv;
        for py in oy.max(0)..(oy + gh).min(ch) {
            let (ly, row_off) = ((py - oy) as f32, (py as usize) * stride);
            for px in gx0.max(0)..(gx0 + gw).min(cw) {
                let (lx, mut hits) = ((px - gx0) as f32, 0.0_f32);
                for sy in [0.25_f32, 0.75_f32] {
                    let row = bmp[(((ly + sy) * inv_gh).floor() as usize).min(GLYPH_ROWS - 1)];
                    for sx in [0.25_f32, 0.75_f32] {
                        let gc = (((lx + sx) * inv_gw).floor() as usize).min(GLYPH_COLS - 1);
                        hits += (((row >> (GLYPH_COLS - 1 - gc)) & 1) as f32) * 0.25;
                    }
                }
                if hits > 0.0 {
                    let off = row_off + (px as usize) * 3;
                    for chan in 0..3 {
                        let v = raw[off + chan] as f32 * (1.0 - hits) + color[chan] as f32 * hits;
                        raw[off + chan] = v.round() as u8;
                    }
                }
            }
        }
    }
}

fn draw_rect_outline(canvas: &mut RgbImage, x0: u32, y0: u32, w: u32, h: u32, color: [u8; 3]) {
    let (cw, ch) = canvas.dimensions();
    let (x1, y1) = ((x0 + w).min(cw), (y0 + h).min(ch));
    if x0 >= x1 || y0 >= y1 {
        return;
    }
    let rgb = Rgb(color);
    for x in x0..x1 {
        canvas.put_pixel(x, y0, rgb);
        canvas.put_pixel(x, y1 - 1, rgb);
    }
    for y in y0..y1 {
        canvas.put_pixel(x0, y, rgb);
        canvas.put_pixel(x1 - 1, y, rgb);
    }
}

fn format_cell_label(photo: &PhotoRecord, show_filenames: bool, show_ratings: bool) -> String {
    let mut parts: Vec<String> = Vec::with_capacity(2);
    if show_filenames {
        let trimmed = photo.file_name.trim();
        let name: String = if trimmed.chars().count() > 28 {
            format!("{}...", trimmed.chars().take(25).collect::<String>())
        } else {
            trimmed.to_string()
        };
        if !name.is_empty() {
            parts.push(name);
        }
    }
    if show_ratings && photo.rating > 0 {
        parts.push("*".repeat(photo.rating.min(5) as usize));
    }
    parts.join("  ")
}

/// Renders a multi-photo print contact sheet into an `RgbImage` using `rayon`-parallel decode,
/// full non-destructive edit pipeline, Lanczos-3 aspect-fit cell placement, and crisp bitmap labels.
pub fn render_contact_sheet_rgb(
    photos: &[PhotoRecord],
    options: &ContactSheetOptions,
) -> Result<RgbImage, String> {
    if photos.is_empty() {
        return Err("Contact sheet requires at least one photo".to_string());
    }
    let (canvas_w, canvas_h) = options.paper.dimensions();
    let (cols, rows) = options.grid.dimensions();
    let slice = &photos[..photos.len().min((cols * rows) as usize)];

    let (mat_rgb, text_rgb, border_rgb) = (
        options.theme.mat_rgb(),
        options.theme.text_rgb(),
        options.theme.border_rgb(),
    );
    let mut canvas = RgbImage::from_pixel(canvas_w, canvas_h, Rgb(mat_rgb));

    let min_edge = canvas_w.min(canvas_h) as f64;
    let margin = (min_edge * 0.045).round().max(24.0) as u32;
    let title_str = options
        .title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let header_h = if title_str.is_some() {
        ((canvas_h as f64) * 0.055).round().max(48.0) as u32
    } else {
        0
    };
    let gutter = (min_edge * 0.018).round().max(12.0) as u32;
    let has_labels = options.show_filenames || options.show_ratings;
    let label_h = if has_labels {
        ((canvas_h as f64) * 0.024).round().clamp(24.0, 56.0) as u32
    } else {
        0
    };

    if let Some(title) = title_str {
        let usable_w = canvas_w.saturating_sub(margin * 2);
        draw_centered_text(
            &mut canvas,
            (margin, margin, usable_w, header_h),
            title,
            42,
            text_rgb,
        );
        let rule_y = (margin + header_h).saturating_sub(6).min(canvas_h - 1);
        for x in margin..canvas_w.saturating_sub(margin) {
            canvas.put_pixel(x, rule_y, Rgb(border_rgb));
        }
    }

    let grid_y = margin + header_h + if header_h > 0 { gutter / 2 } else { 0 };
    let grid_w = canvas_w.saturating_sub(margin * 2);
    let grid_h = canvas_h.saturating_sub(grid_y + margin);
    let cell_w = (grid_w.saturating_sub(gutter * (cols - 1)) / cols).max(16);
    let cell_h = (grid_h.saturating_sub(gutter * (rows - 1)) / rows).max(16);
    let img_box_h = cell_h
        .saturating_sub(if has_labels { label_h + 6 } else { 0 })
        .max(16);

    let prepared: Vec<Result<RgbImage, String>> = slice
        .par_iter()
        .map(|photo| {
            let src = open_dynamic_image(Path::new(&photo.file_path))?;
            let edited = apply_edits_to_image_owned(src, &photo.edits);
            Ok(edited
                .resize(cell_w, img_box_h, FilterType::Lanczos3)
                .into_rgb8())
        })
        .collect();

    let canvas_stride = canvas_w as usize * 3;
    for (idx, cell_res) in prepared.into_iter().enumerate() {
        let cell_img = cell_res?;
        let (col, row) = ((idx as u32) % cols, (idx as u32) / cols);
        let (cx, cy) = (
            margin + col * (cell_w + gutter),
            grid_y + row * (cell_h + gutter),
        );
        let (iw, ih) = cell_img.dimensions();
        let (px0, py0) = (
            cx + cell_w.saturating_sub(iw) / 2,
            cy + img_box_h.saturating_sub(ih) / 2,
        );

        let (src_raw, dst_raw, row_bytes) = (cell_img.as_raw(), canvas.as_mut(), iw as usize * 3);
        for y in 0..ih {
            let dst_y = (py0 + y) as usize;
            if dst_y >= canvas_h as usize {
                break;
            }
            let src_off = (y as usize) * row_bytes;
            let dst_off = dst_y * canvas_stride + (px0 as usize) * 3;
            let len = row_bytes.min(canvas_stride.saturating_sub((px0 as usize) * 3));
            dst_raw[dst_off..dst_off + len].copy_from_slice(&src_raw[src_off..src_off + len]);
        }
        if px0 > 0 && py0 > 0 {
            draw_rect_outline(&mut canvas, px0 - 1, py0 - 1, iw + 2, ih + 2, border_rgb);
        }
        if has_labels {
            let label =
                format_cell_label(&slice[idx], options.show_filenames, options.show_ratings);
            if !label.is_empty() {
                draw_centered_text(
                    &mut canvas,
                    (cx, cy + img_box_h + 4, cell_w, label_h),
                    &label,
                    22,
                    text_rgb,
                );
            }
        }
    }
    Ok(canvas)
}

/// Renders, injects sRGB ICC profile (JPEG/PNG), and atomically writes a contact sheet proof file.
pub fn export_contact_sheet_to_file(
    photos: &[PhotoRecord],
    options: &ContactSheetOptions,
) -> Result<ContactSheetResult, String> {
    let output_trimmed = options.output_path.trim();
    if output_trimmed.is_empty() {
        return Err("Contact sheet outputPath cannot be empty".to_string());
    }
    if photos.is_empty() {
        return Err("Contact sheet export requires at least one photo".to_string());
    }

    let dest_path = Path::new(output_trimmed);
    let norm_dest = normalize_path(dest_path);
    if photos
        .iter()
        .any(|p| normalize_path(Path::new(&p.file_path)).eq_ignore_ascii_case(&norm_dest))
    {
        return Err("Contact sheet destination cannot overwrite a source photo".to_string());
    }

    let photo_count = photos.len().min(options.grid.capacity());
    let sheet = render_contact_sheet_rgb(photos, options)?;
    let (width, height) = sheet.dimensions();
    let dyn_img = DynamicImage::ImageRgb8(sheet);

    let encoded = match options.format {
        ExportFormat::Jpeg => {
            let raw = encode_jpeg_bytes(&dyn_img, options.quality.clamp(1, 100))?;
            inject_jpeg_metadata_with_color_space(&raw, None, None, false, ExportColorSpace::Srgb)
        }
        ExportFormat::Png => {
            let raw = encode_png_bytes(&dyn_img)?;
            inject_png_metadata_with_color_space(&raw, None, None, false, ExportColorSpace::Srgb)
        }
        ExportFormat::Webp => encode_webp_bytes(&dyn_img)?,
        ExportFormat::Avif => {
            encode_image_for_format(&dyn_img, ExportFormat::Avif, options.quality.clamp(1, 100))?
        }
        ExportFormat::Tiff16 => encode_image_for_format(&dyn_img, ExportFormat::Tiff16, 100)?,
        ExportFormat::Tiff32f => encode_image_for_format(&dyn_img, ExportFormat::Tiff32f, 100)?,
        ExportFormat::UltraHdrJpeg => encode_image_for_format(
            &dyn_img,
            ExportFormat::UltraHdrJpeg,
            options.quality.clamp(1, 100),
        )?,
        ExportFormat::HdrAvif => encode_image_for_format(
            &dyn_img,
            ExportFormat::HdrAvif,
            options.quality.clamp(1, 100),
        )?,
    };

    write_bytes_atomically(dest_path, &encoded)?;
    let file_size = fs::metadata(dest_path)
        .map(|m| m.len())
        .unwrap_or(encoded.len() as u64);

    Ok(ContactSheetResult {
        output_path: output_trimmed.to_string(),
        width,
        height,
        photo_count,
        file_size,
        format: options.format,
    })
}
