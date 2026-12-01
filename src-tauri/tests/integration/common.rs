#![allow(dead_code)]

use std::fs;
use std::path::Path;

use image::{Rgb, RgbImage, Rgba, RgbaImage};
use sha2::{Digest, Sha256};
use tempfile::TempDir;

use darkknight_lib::commands::CatalogService;

pub(crate) fn sha256_file(path: &Path) -> String {
    let bytes = fs::read(path).expect("failed to read file for hashing");
    let mut hasher = Sha256::new();
    hasher.update(&bytes);
    format!("{:x}", hasher.finalize())
}

pub(crate) fn create_colorful_rgb_image(width: u32, height: u32) -> RgbImage {
    let mut img = RgbImage::new(width, height);
    for y in 0..height {
        for x in 0..width {
            // Vivid mid-tone color gradient (not clipped at 0 or 255) so exposure & saturation effects are unmistakable.
            let r = (60 + ((x * 120) / width.max(1))) as u8;
            let g = (40 + ((y * 100) / height.max(1))) as u8;
            let b = (140 - (((x + y) * 80) / (width + height).max(1))) as u8;
            img.put_pixel(x, y, Rgb([r, g, b]));
        }
    }
    img
}

pub(crate) fn create_alpha_rgba_image(width: u32, height: u32) -> RgbaImage {
    let mut img = RgbaImage::new(width, height);
    for y in 0..height {
        for x in 0..width {
            let alpha = if x < width / 2 { 255 } else { 128 };
            img.put_pixel(x, y, Rgba([180, 90, 50, alpha]));
        }
    }
    img
}

pub(crate) fn setup_service() -> (TempDir, CatalogService) {
    let tmp = TempDir::new().expect("failed to create tempdir");
    let db_path = tmp.path().join("catalog.db");
    let cache_dir = tmp.path().join("cache");
    let service = CatalogService::new(db_path, cache_dir).expect("failed to init CatalogService");
    (tmp, service)
}

pub(crate) fn average_luminance(img: &RgbImage) -> f64 {
    let mut sum = 0.0_f64;
    let count = (img.width() as u64 * img.height() as u64) as f64;
    for p in img.pixels() {
        let r = p[0] as f64 / 255.0;
        let g = p[1] as f64 / 255.0;
        let b = p[2] as f64 / 255.0;
        sum += 0.2126 * r + 0.7152 * g + 0.0722 * b;
    }
    sum / count
}

pub(crate) fn region_mean_luma_255(img: &RgbImage, x0: u32, y0: u32, x1: u32, y1: u32) -> f64 {
    let mut sum = 0.0_f64;
    let mut count = 0u64;
    for y in y0..y1 {
        for x in x0..x1 {
            let p = img.get_pixel(x, y);
            sum += 0.2126 * p[0] as f64 + 0.7152 * p[1] as f64 + 0.0722 * p[2] as f64;
            count += 1;
        }
    }
    sum / count.max(1) as f64
}

pub(crate) fn encode_test_jpeg(img: &RgbImage, quality: u8) -> Vec<u8> {
    let mut buf = Vec::new();
    let encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut buf, quality);
    img.write_with_encoder(encoder)
        .expect("JPEG encoding for synthetic CR3 fixture must succeed");
    buf
}

pub(crate) fn parse_le_tiff_ifd0_tags(
    bytes: &[u8],
) -> std::collections::HashMap<u16, (u16, u32, u32)> {
    assert!(bytes.len() >= 14 && &bytes[0..4] == b"II\x2A\x00");
    let ifd0_off = u32::from_le_bytes(bytes[4..8].try_into().unwrap()) as usize;
    let count = u16::from_le_bytes(bytes[ifd0_off..ifd0_off + 2].try_into().unwrap()) as usize;
    let mut map = std::collections::HashMap::new();
    for i in 0..count {
        let p = ifd0_off + 2 + i * 12;
        let tag = u16::from_le_bytes(bytes[p..p + 2].try_into().unwrap());
        let ty = u16::from_le_bytes(bytes[p + 2..p + 4].try_into().unwrap());
        let cnt = u32::from_le_bytes(bytes[p + 4..p + 8].try_into().unwrap());
        let val = u32::from_le_bytes(bytes[p + 8..p + 12].try_into().unwrap());
        map.insert(tag, (ty, cnt, val));
    }
    map
}

pub(crate) fn tiff_ifd0_tag_bytes<'a>(
    bytes: &'a [u8],
    tags: &std::collections::HashMap<u16, (u16, u32, u32)>,
    tag: u16,
) -> Option<&'a [u8]> {
    let &(_ty, cnt, off) = tags.get(&tag)?;
    let start = off as usize;
    let end = start.checked_add(cnt as usize)?;
    bytes.get(start..end)
}

pub(crate) fn count_orphaned_temp_files(dir: &Path) -> usize {
    let Ok(entries) = fs::read_dir(dir) else {
        return 0;
    };
    let mut count = 0usize;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            count += count_orphaned_temp_files(&path);
        } else if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
            let lower = name.to_ascii_lowercase();
            if lower.ends_with(".tmp")
                || lower.ends_with(".part")
                || lower.starts_with(".darkknight_tmp_")
            {
                count += 1;
            }
        }
    }
    count
}
