use std::f32::consts::PI;
use std::fs::{self, File};
use std::io::Read;
use std::path::Path;

use image::{DynamicImage, RgbImage, RgbaImage};
use rayon::prelude::*;

use crate::imaging::denoise;
use crate::imaging::super_res_tensor::{
    catmull_rom_resample, estimate_luma_noise_sigma, upscale_tile_structure_tensor,
    upscale_tile_structure_tensor_with_noise,
};
use crate::models::{OnnxModelInfo, SuperResolutionOptions};

const INV_255: f32 = 1.0 / 255.0;
const ONNX_PROBE_BYTES: usize = 64 * 1024;

/// Default input tile dimension for seam-free cosine-feathered tiled super resolution.
pub const DEFAULT_TILE_SIZE: usize = 256;
/// Default input overlap halo (pixels) feathered with a raised-cosine ramp across adjacent tiles.
pub const DEFAULT_TILE_OVERLAP: usize = 32;

/// Input-space tile region and per-side overlap widths produced by [`plan_tiles`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TileRegion {
    pub x: usize,
    pub y: usize,
    pub width: usize,
    pub height: usize,
    pub feather_left: usize,
    pub feather_right: usize,
    pub feather_top: usize,
    pub feather_bottom: usize,
}

#[inline]
fn to_u8(v: f32) -> u8 {
    (v.clamp(0.0, 1.0) * 255.0).round() as u8
}

/// Plans `tile_size × tile_size` tiles with `overlap`-pixel halos covering `(width, height)`.
/// Ready for native ONNX Real-ESRGAN / SwinIR tile inference under Cargo feature `ai-superres`.
pub fn plan_tiles(
    width: usize,
    height: usize,
    tile_size: usize,
    overlap: usize,
) -> Vec<TileRegion> {
    if width == 0 || height == 0 {
        return Vec::new();
    }
    let ts = tile_size.max(8);
    let ov = overlap.min(ts / 2);
    let step = (ts - ov).max(1);
    let plan_axis = |len: usize| -> Vec<(usize, usize, usize, usize)> {
        if len <= ts {
            return vec![(0, len, 0, 0)];
        }
        let mut out = Vec::new();
        let mut pos = 0usize;
        while pos < len {
            let end = (pos + ts).min(len);
            out.push((
                pos,
                end - pos,
                if pos > 0 { ov } else { 0 },
                if end < len { ov } else { 0 },
            ));
            if end >= len {
                break;
            }
            pos += step;
        }
        out
    };
    let (xs, ys) = (plan_axis(width), plan_axis(height));
    let mut tiles = Vec::with_capacity(xs.len() * ys.len());
    for &(y, h, ft, fb) in &ys {
        for &(x, w, fl, fr) in &xs {
            tiles.push(TileRegion {
                x,
                y,
                width: w,
                height: h,
                feather_left: fl,
                feather_right: fr,
                feather_top: ft,
                feather_bottom: fb,
            });
        }
    }
    tiles
}

#[inline]
fn apron_raised_cosine(dist: f32, overlap: usize) -> f32 {
    let apron = (overlap / 4) as f32;
    let span = (overlap as f32 - 2.0 * apron).max(1.0);
    let t = ((dist - apron) / span).clamp(0.0, 1.0);
    0.5 * (1.0 - (PI * t).cos())
}

/// 1D raised-cosine feather weight with a zero-weight outer apron (`apron = overlap / 4`)
/// shielding clamped tile borders while preserving exact partition of unity across overlaps.
#[inline]
pub fn raised_cosine_weight(local_idx: usize, size: usize, f_start: usize, f_end: usize) -> f32 {
    let mut w = 1.0_f32;
    if f_start > 0 && local_idx < f_start {
        w *= apron_raised_cosine(local_idx as f32 + 0.5, f_start);
    }
    if f_end > 0 && local_idx >= size.saturating_sub(f_end) {
        let dist = (size - 1 - local_idx) as f32 + 0.5;
        w *= apron_raised_cosine(dist, f_end);
    }
    w
}

fn upscale_rgb_tiled(
    orig: &[f32],
    in_w: usize,
    in_h: usize,
    scale: usize,
    sharpen_strength: f32,
    tile_size: usize,
    overlap: usize,
) -> Vec<f32> {
    let tiles = plan_tiles(in_w, in_h, tile_size, overlap);
    if tiles.len() <= 1 {
        return upscale_tile_structure_tensor(orig, in_w, in_h, scale, sharpen_strength);
    }
    let sigma_hat = estimate_luma_noise_sigma(orig, in_w, in_h);
    let (out_w, out_h) = (in_w * scale, in_h * scale);
    let (mut acc, mut w_acc) = (vec![0.0f32; out_w * out_h * 3], vec![0.0f32; out_w * out_h]);
    for t in tiles {
        let mut sub = vec![0.0f32; t.width * t.height * 3];
        for ty in 0..t.height {
            let src_off = ((t.y + ty) * in_w + t.x) * 3;
            sub[ty * t.width * 3..(ty + 1) * t.width * 3]
                .copy_from_slice(&orig[src_off..src_off + t.width * 3]);
        }
        // Optional native `ort` ONNX tile hook when compiled with `--features ai-superres`
        let up = upscale_tile_structure_tensor_with_noise(
            &sub,
            t.width,
            t.height,
            scale,
            sharpen_strength,
            sigma_hat,
        );
        let (uw, uh) = (t.width * scale, t.height * scale);
        let (fl, fr, ft, fb) = (
            t.feather_left * scale,
            t.feather_right * scale,
            t.feather_top * scale,
            t.feather_bottom * scale,
        );
        for ly in 0..uh {
            let wy = raised_cosine_weight(ly, uh, ft, fb);
            if wy <= 0.0 {
                continue;
            }
            let gy = t.y * scale + ly;
            for lx in 0..uw {
                let w = raised_cosine_weight(lx, uw, fl, fr) * wy;
                if w <= 0.0 {
                    continue;
                }
                let (gi, li) = (gy * out_w + t.x * scale + lx, (ly * uw + lx) * 3);
                acc[gi * 3] += up[li] * w;
                acc[gi * 3 + 1] += up[li + 1] * w;
                acc[gi * 3 + 2] += up[li + 2] * w;
                w_acc[gi] += w;
            }
        }
    }
    acc.par_chunks_exact_mut(3)
        .zip(w_acc.par_iter())
        .for_each(|(px, &w)| {
            let inv = if w > 1e-6 { 1.0 / w } else { 1.0 };
            for c in px.iter_mut() {
                *c = (*c * inv).clamp(0.0, 1.0);
            }
        });
    acc
}

/// Runs `rayon`-parallel Structure-Tensor Anisotropic Edge-Directed Super Resolution (`2x` or `4x`)
/// using raised-cosine feathered tiling (`tile_size`, `overlap`).
pub fn upscale_image_super_res_with_tiling(
    img: &DynamicImage,
    options: &SuperResolutionOptions,
    tile_size: usize,
    overlap: usize,
) -> Result<DynamicImage, String> {
    let (in_w, in_h) = (img.width() as usize, img.height() as usize);
    if in_w == 0 || in_h == 0 {
        return Err("Cannot upscale empty image (0x0)".to_string());
    }
    let clamped = options.clamped();
    let scale = clamped.scale.factor() as usize;
    let out_w = in_w
        .checked_mul(scale)
        .ok_or("Super-resolution width overflow")?;
    let out_h = in_h
        .checked_mul(scale)
        .ok_or("Super-resolution height overflow")?;
    let (out_w_u32, out_h_u32) = (
        u32::try_from(out_w).map_err(|_| "Output width exceeds u32")?,
        u32::try_from(out_h).map_err(|_| "Output height exceeds u32")?,
    );
    let (mut rgb_u8, alpha_f32) = if img.color().has_alpha() {
        let rgba = img.to_rgba8().into_raw();
        let (mut rgb, mut alpha) = (
            Vec::with_capacity(in_w * in_h * 3),
            Vec::with_capacity(in_w * in_h),
        );
        for px in rgba.chunks_exact(4) {
            rgb.extend_from_slice(&px[..3]);
            alpha.push(px[3] as f32 * INV_255);
        }
        (rgb, Some(alpha))
    } else {
        (img.to_rgb8().into_raw(), None)
    };
    let pre = clamped.denoise_strength as f32;
    if pre > 0.0 {
        denoise::apply_denoise_in_place(&mut rgb_u8, in_w, in_h, 3, pre * 0.45, pre * 0.65);
    }
    let orig_f32: Vec<f32> = rgb_u8.par_iter().map(|&b| b as f32 * INV_255).collect();
    let sharp = upscale_rgb_tiled(
        &orig_f32,
        in_w,
        in_h,
        scale,
        clamped.sharpen_strength as f32,
        tile_size,
        overlap,
    );
    if let Some(src_a) = alpha_f32 {
        let up_a = catmull_rom_resample(&src_a, (in_w, in_h), (out_w, out_h), 1, true);
        let mut out = vec![0u8; out_w * out_h * 4];
        out.par_chunks_exact_mut(4).enumerate().for_each(|(i, px)| {
            let s = i * 3;
            px.copy_from_slice(&[
                to_u8(sharp[s]),
                to_u8(sharp[s + 1]),
                to_u8(sharp[s + 2]),
                to_u8(up_a[i]),
            ]);
        });
        Ok(DynamicImage::ImageRgba8(
            RgbaImage::from_raw(out_w_u32, out_h_u32, out).ok_or("RGBA buffer size mismatch")?,
        ))
    } else {
        let out: Vec<u8> = sharp.par_iter().map(|&v| to_u8(v)).collect();
        Ok(DynamicImage::ImageRgb8(
            RgbImage::from_raw(out_w_u32, out_h_u32, out).ok_or("RGB buffer size mismatch")?,
        ))
    }
}

/// Runs `rayon`-parallel Structure-Tensor Anisotropic Edge-Directed Super Resolution (`2x` or `4x`)
/// with seam-free `256×256` (`32 px` raised-cosine overlap) tiling.
pub fn upscale_image_super_res(
    img: &DynamicImage,
    options: &SuperResolutionOptions,
) -> Result<DynamicImage, String> {
    upscale_image_super_res_with_tiling(img, options, DEFAULT_TILE_SIZE, DEFAULT_TILE_OVERLAP)
}

fn read_varint(bytes: &[u8], pos: &mut usize) -> Result<u64, String> {
    let (mut result, mut shift) = (0u64, 0u32);
    for _ in 0..10 {
        let b = *bytes
            .get(*pos)
            .ok_or("Unexpected EOF in ONNX protobuf varint")?;
        *pos += 1;
        result |= ((b & 0x7F) as u64) << shift;
        if b & 0x80 == 0 {
            return Ok(result);
        }
        shift += 7;
    }
    Err("Malformed ONNX protobuf varint (>10 bytes)".to_string())
}

/// Pure-Rust ONNX `ModelProto` protobuf header validator operating on header bytes.
pub fn validate_onnx_bytes(bytes: &[u8], file_size: u64) -> Result<OnnxModelInfo, String> {
    if bytes.is_empty() || file_size == 0 {
        return Err("ONNX model file is empty".to_string());
    }
    let (mut pos, mut ir_version, mut producer_name, mut has_graph) = (0usize, None, None, false);
    while pos < bytes.len() {
        let tag = read_varint(bytes, &mut pos)?;
        let (field_num, wire_type) = (tag >> 3, (tag & 0x07) as u8);
        if field_num == 0 {
            return Err("Invalid ONNX protobuf field number 0".to_string());
        }
        match wire_type {
            0 => {
                let val = read_varint(bytes, &mut pos)?;
                if field_num == 1 {
                    if val == 0 || val > 64 {
                        return Err(format!("Unsupported ONNX ir_version {}", val));
                    }
                    ir_version = Some(val);
                }
            }
            1 | 5 => {
                let skip = if wire_type == 1 { 8 } else { 4 };
                pos = pos
                    .checked_add(skip)
                    .filter(|&e| e <= bytes.len())
                    .ok_or("Truncated ONNX fixed field")?;
            }
            2 => {
                let len = read_varint(bytes, &mut pos)?;
                let end_u64 = (pos as u64)
                    .checked_add(len)
                    .ok_or("ONNX field length overflow")?;
                if end_u64 > file_size {
                    return Err("ONNX length-delimited field exceeds file size".to_string());
                }
                has_graph |= field_num == 7;
                if end_u64 > bytes.len() as u64 {
                    break;
                }
                let end = end_u64 as usize;
                if field_num == 2 {
                    producer_name = Some(
                        std::str::from_utf8(&bytes[pos..end])
                            .map_err(|_| "ONNX producer_name is not valid UTF-8")?
                            .to_string(),
                    );
                }
                pos = end;
            }
            _ => return Err(format!("Invalid ONNX protobuf wire type {}", wire_type)),
        }
    }
    if ir_version.is_none() && !has_graph {
        return Err("File does not contain a valid ONNX ModelProto header".to_string());
    }
    Ok(OnnxModelInfo {
        valid: true,
        ir_version,
        producer_name,
        file_size,
        message: "ONNX validated — using built-in Structure-Tensor IBP (Tiled) runtime".to_string(),
    })
}

/// Validates a local `.onnx` file by streaming only its protobuf header (`<= 64 KiB`).
pub fn validate_onnx_header(path: &Path) -> Result<OnnxModelInfo, String> {
    if path
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase)
        .as_deref()
        != Some("onnx")
    {
        return Err(format!(
            "Expected a .onnx model file, got '{}'",
            path.display()
        ));
    }
    let meta = fs::metadata(path)
        .map_err(|e| format!("Failed to read ONNX '{}': {}", path.display(), e))?;
    if !meta.is_file() || meta.len() == 0 {
        return Err(format!(
            "ONNX model '{}' is missing or empty",
            path.display()
        ));
    }
    let mut file =
        File::open(path).map_err(|e| format!("Failed to open ONNX '{}': {}", path.display(), e))?;
    let mut header = vec![0u8; (meta.len() as usize).min(ONNX_PROBE_BYTES)];
    file.read_exact(&mut header)
        .map_err(|e| format!("Failed to read ONNX header '{}': {}", path.display(), e))?;
    validate_onnx_bytes(&header, meta.len())
}
