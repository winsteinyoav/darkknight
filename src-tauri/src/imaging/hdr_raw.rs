//! Sprint v0.58.0 / v0.59.0 — Scene-Referred Unclamped RAW Linear Rec.2020 Headroom Extractor.
//!
//! Decodes Bayer RAW sensors via 5×5 MHC linear demosaic (`demosaic_bayer_mhc_linear`),
//! calibrated white balance + camera-to-sRGB->Rec.2020 matrices (without clipping negative
//! sRGB primaries prior to Rec.2020 conversion), active sensor crop (`resolve_crop_rect`),
//! EXIF/CR3 orientation (`resolve_raw_orientation`), and discrete user crop/rotation/flip
//! so portrait, overscanned, and cropped RAW HDR exports (`Tiff32f`, `UltraHdrJpeg`,
//! `HdrAvif`) retain genuine `> 1.0` sensor highlight headroom.

use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::Path;

use image::{DynamicImage, RgbImage};
use rawler::rawimage::RawPhotometricInterpretation;
use rawler::{Orientation, RawImageData};
use rayon::prelude::*;

use crate::imaging::hdr_export::{linear_srgb_to_rec2020, render_linear_rec2020_hdr_f32};
use crate::models::EditSettings;
use crate::raw::{
    apply_matrix_3x3_unclamped, compute_cam_to_srgb_matrix, compute_wb_coeffs,
    decode_raw_file_safe, demosaic_bayer_mhc_linear, is_raw_path, normalize_wb_coeffs,
    resolve_crop_rect, resolve_raw_orientation, sanitize_raw_black_white_levels,
    sanitize_raw_float_black_white_levels,
};

pub(crate) fn crop_f32_rgb(
    buf: &[f32],
    sw: u32,
    sh: u32,
    x: u32,
    y: u32,
    cw: u32,
    ch: u32,
) -> (Vec<f32>, u32, u32) {
    let (sw_u, sh_u) = (sw as usize, sh as usize);
    let (x0, y0) = (x as usize, y as usize);
    let (cw_u, ch_u) = (cw as usize, ch as usize);
    if cw_u == 0 || ch_u == 0 || x0 + cw_u > sw_u || y0 + ch_u > sh_u {
        return (buf.to_vec(), sw, sh);
    }
    let mut out = vec![0.0_f32; cw_u * ch_u * 3];
    let src_stride = sw_u * 3;
    let dst_stride = cw_u * 3;
    out.par_chunks_exact_mut(dst_stride)
        .enumerate()
        .for_each(|(dy, dst_row)| {
            let src_start = (y0 + dy) * src_stride + x0 * 3;
            dst_row.copy_from_slice(&buf[src_start..src_start + dst_stride]);
        });
    (out, cw, ch)
}

pub(crate) fn orient_f32_rgb(
    buf: Vec<f32>,
    w: u32,
    h: u32,
    orientation: Orientation,
) -> (Vec<f32>, u32, u32) {
    if matches!(orientation, Orientation::Normal | Orientation::Unknown) || w == 0 || h == 0 {
        return (buf, w, h);
    }
    let (sw, sh) = (w as usize, h as usize);
    let swap = matches!(
        orientation,
        Orientation::Rotate90
            | Orientation::Rotate270
            | Orientation::Transpose
            | Orientation::Transverse
    );
    let (dw, dh) = if swap { (sh, sw) } else { (sw, sh) };
    let mut out = vec![0.0_f32; dw * dh * 3];
    out.par_chunks_exact_mut(dw * 3)
        .enumerate()
        .for_each(|(dy, row)| {
            for dx in 0..dw {
                let (sx, sy) = match orientation {
                    Orientation::HorizontalFlip => (sw - 1 - dx, dy),
                    Orientation::Rotate180 => (sw - 1 - dx, sh - 1 - dy),
                    Orientation::VerticalFlip => (dx, sh - 1 - dy),
                    Orientation::Rotate90 => (dy, sh - 1 - dx),
                    Orientation::Rotate270 => (sw - 1 - dy, dx),
                    Orientation::Transpose => (dy, dx),
                    Orientation::Transverse => (sw - 1 - dy, sh - 1 - dx),
                    Orientation::Normal | Orientation::Unknown => (dx, dy),
                };
                let si = (sy * sw + sx) * 3;
                let di = dx * 3;
                row[di] = buf[si];
                row[di + 1] = buf[si + 1];
                row[di + 2] = buf[si + 2];
            }
        });
    (out, dw as u32, dh as u32)
}

/// Applies discrete geometry edits (90/180/270 rotation, H/V flip, normalized crop) to an
/// `f32` RGB buffer in exact parity with `geometry::apply_geometry_owned`.
/// Returns `None` when continuous warp edits (`straighten` / `perspective`) are active.
pub(crate) fn apply_discrete_geometry_f32(
    buf: Vec<f32>,
    w: u32,
    h: u32,
    edits: &EditSettings,
) -> Option<(Vec<f32>, u32, u32)> {
    let clamped = edits.clamped();
    if clamped.straighten != 0.0 || clamped.has_perspective_edits() {
        return None;
    }
    if !clamped.has_geometry_edits() {
        return Some((buf, w, h));
    }
    let (mut cur, mut cw, mut ch) = match clamped.rotation {
        90 => orient_f32_rgb(buf, w, h, Orientation::Rotate90),
        180 => orient_f32_rgb(buf, w, h, Orientation::Rotate180),
        270 => orient_f32_rgb(buf, w, h, Orientation::Rotate270),
        _ => (buf, w, h),
    };
    if clamped.flip_h {
        (cur, cw, ch) = orient_f32_rgb(cur, cw, ch, Orientation::HorizontalFlip);
    }
    if clamped.flip_v {
        (cur, cw, ch) = orient_f32_rgb(cur, cw, ch, Orientation::VerticalFlip);
    }
    let has_crop = clamped.crop_x > 0.0
        || clamped.crop_y > 0.0
        || clamped.crop_w < 1.0
        || clamped.crop_h < 1.0;
    if has_crop && cw > 0 && ch > 0 {
        let out_w = ((cw as f64) * clamped.crop_w)
            .round()
            .max(1.0)
            .min(cw as f64) as u32;
        let out_h = ((ch as f64) * clamped.crop_h)
            .round()
            .max(1.0)
            .min(ch as f64) as u32;
        let start_x = ((cw as f64) * clamped.crop_x)
            .round()
            .max(0.0)
            .min((cw - out_w) as f64) as u32;
        let start_y = ((ch as f64) * clamped.crop_y)
            .round()
            .max(0.0)
            .min((ch - out_h) as f64) as u32;
        (cur, cw, ch) = crop_f32_rgb(&cur, cw, ch, start_x, start_y, out_w, out_h);
    }
    Some((cur, cw, ch))
}

/// Decodes a camera RAW file into upright, active-area-cropped, unclamped scene-referred
/// Linear Rec.2020 `f32` RGB (preserving wide-gamut primaries and `> 1.0` specular peaks).
pub fn decode_raw_unclamped_rec2020_headroom(source_path: &Path) -> Option<(Vec<f32>, u32, u32)> {
    catch_unwind(AssertUnwindSafe(|| {
        decode_raw_unclamped_rec2020_headroom_inner(source_path)
    }))
    .ok()
    .flatten()
}

fn decode_raw_unclamped_rec2020_headroom_inner(source_path: &Path) -> Option<(Vec<f32>, u32, u32)> {
    if !is_raw_path(source_path) {
        return None;
    }
    let raw = decode_raw_file_safe(source_path).ok()?;
    if raw.cpp != 1 || raw.width == 0 || raw.height == 0 {
        return None;
    }
    let cfa = match &raw.photometric {
        RawPhotometricInterpretation::Cfa(cfg) => cfg.cfa.clone(),
        _ => raw.camera.cfa.clone(),
    };
    if cfa.width == 0 || cfa.height == 0 {
        return None;
    }
    let (samples, bl, wl): (Vec<f32>, [f32; 4], [f32; 4]) = match &raw.data {
        RawImageData::Integer(v) => {
            let (bl, wl) = sanitize_raw_black_white_levels(&raw, v);
            (v.par_iter().map(|&x| x as f32).collect(), bl, wl)
        }
        RawImageData::Float(v) => {
            let (bl, wl) = sanitize_raw_float_black_white_levels(&raw, v);
            (v.clone(), bl, wl)
        }
    };
    let wb = normalize_wb_coeffs(compute_wb_coeffs(&raw));
    let cam_to_srgb = compute_cam_to_srgb_matrix(&raw);

    let lin_cam = demosaic_bayer_mhc_linear(&samples, raw.width, raw.height, &cfa, bl, wl).ok()?;
    let mut rec2020 = vec![0.0_f32; raw.width * raw.height * 3];
    rec2020
        .par_chunks_exact_mut(3)
        .zip(lin_cam.par_iter())
        .for_each(|(dst, px)| {
            let r_wb = px[0] * wb[0];
            let g_wb = px[1] * wb[1];
            let b_wb = px[2] * wb[2];
            // Do NOT clamp negative linear sRGB values before transforming into Rec.2020,
            // preserving out-of-sRGB-gamut wide-gamut colors cleanly.
            let srgb_lin = apply_matrix_3x3_unclamped(&cam_to_srgb, [r_wb, g_wb, b_wb]);
            let rec = linear_srgb_to_rec2020(srgb_lin[0], srgb_lin[1], srgb_lin[2]);
            dst[0] = rec[0].clamp(0.0, 6.0);
            dst[1] = rec[1].clamp(0.0, 6.0);
            dst[2] = rec[2].clamp(0.0, 6.0);
        });

    let (mut cur, mut cw, mut ch) = (rec2020, raw.width as u32, raw.height as u32);
    if let Some((cx, cy, crop_w, crop_h)) = resolve_crop_rect(&raw) {
        if cx > 0 || cy > 0 || crop_w < cw || crop_h < ch {
            (cur, cw, ch) = crop_f32_rgb(&cur, cw, ch, cx, cy, crop_w, crop_h);
        }
    }
    let orientation = resolve_raw_orientation(source_path, &raw);
    let (oriented, ow, oh) = orient_f32_rgb(cur, cw, ch, orientation);
    Some((oriented, ow, oh))
}

/// Renders an edited photo into scene-referred Linear Rec.2020 HDR + SDR base, upgrading
/// specular highlight headroom directly from unclamped RAW sensor data when available.
pub fn render_linear_rec2020_hdr_from_path(
    source_path: &Path,
    original: DynamicImage,
    edits: &EditSettings,
) -> (Vec<f32>, RgbImage, u32, u32) {
    let (mut hdr_rec2020, sdr_rgb8, w, h) = render_linear_rec2020_hdr_f32(original, edits);
    let clamped = edits.clamped();
    if clamped.straighten == 0.0 && !clamped.has_perspective_edits() {
        if let Some((raw_rec2020, rw, rh)) = decode_raw_unclamped_rec2020_headroom(source_path) {
            if let Some((aligned_raw, aw, ah)) =
                apply_discrete_geometry_f32(raw_rec2020, rw, rh, &clamped)
            {
                if aw == w && ah == h && aligned_raw.len() == hdr_rec2020.len() {
                    let exp_scale = 2.0_f32.powf((clamped.exposure as f32).clamp(-5.0, 5.0));
                    hdr_rec2020
                        .par_chunks_exact_mut(3)
                        .zip(aligned_raw.par_chunks_exact(3))
                        .for_each(|(dst, raw_px)| {
                            let rr = raw_px[0] * exp_scale;
                            let rg = raw_px[1] * exp_scale;
                            let rb = raw_px[2] * exp_scale;
                            let raw_peak = rr.max(rg).max(rb);
                            if raw_peak > 1.0 {
                                dst[0] = dst[0].max(rr.min(6.0));
                                dst[1] = dst[1].max(rg.min(6.0));
                                dst[2] = dst[2].max(rb.min(6.0));
                            }
                        });
                }
            }
        }
    }
    (hdr_rec2020, sdr_rgb8, w, h)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_orient_and_crop_f32_rgb_matches_portrait_and_user_crop() {
        // 6x4 landscape sensor with unique pixel values encoding (x, y)
        let (sw, sh) = (6u32, 4u32);
        let mut buf = vec![0.0_f32; (sw * sh * 3) as usize];
        for y in 0..sh {
            for x in 0..sw {
                let i = ((y * sw + x) * 3) as usize;
                buf[i] = x as f32;
                buf[i + 1] = y as f32;
                buf[i + 2] = 2.5; // > 1.0 unclamped HDR value
            }
        }
        // Active sensor crop: remove 1px border on left/right -> 4x4
        let (cropped, cw, ch) = crop_f32_rgb(&buf, sw, sh, 1, 0, 4, 4);
        assert_eq!((cw, ch), (4, 4));
        assert!((cropped[0] - 1.0).abs() < 1e-6);

        // EXIF Rotate90 (portrait): 4x4 stays 4x4; test non-square 4x2 -> 2x4
        let (sub, sw2, sh2) = crop_f32_rgb(&buf, sw, sh, 1, 1, 4, 2);
        let (rot, rw, rh) = orient_f32_rgb(sub, sw2, sh2, Orientation::Rotate90);
        assert_eq!((rw, rh), (2, 4));
        // Unclamped HDR > 1.0 preserved without clipping
        assert!((rot[2] - 2.5).abs() < 1e-6);

        // User discrete edits: flip_h + crop bottom half -> 2x2
        let edits = EditSettings {
            flip_h: true,
            crop_x: 0.0,
            crop_y: 0.5,
            crop_w: 1.0,
            crop_h: 0.5,
            ..Default::default()
        };
        let (final_buf, fw, fh) = apply_discrete_geometry_f32(rot, rw, rh, &edits).unwrap();
        assert_eq!((fw, fh), (2, 2));
        assert_eq!(final_buf.len(), 2 * 2 * 3);
        assert!((final_buf[2] - 2.5).abs() < 1e-6);
    }

    #[test]
    fn test_apply_discrete_geometry_skips_continuous_straighten() {
        let edits = EditSettings {
            straighten: 2.5,
            ..Default::default()
        };
        assert!(apply_discrete_geometry_f32(vec![0.0; 12], 2, 2, &edits).is_none());
    }

    #[test]
    fn test_v059_area_resize_halfres_ultrahdr_and_fast_420_hdr_avif() {
        use crate::imaging::hdr_export::{
            encode_hdr_avif_10bit_bytes, encode_ultrahdr_jpeg_bytes, resize_hdr_f32_down_only,
        };
        // 16x12 checkerboard with 0.0 and 3.0 unclamped specular highlights -> area average ~1.5
        let (w, h) = (16u32, 12u32);
        let mut hdr = vec![0.0_f32; (w * h * 3) as usize];
        for y in 0..h {
            for x in 0..w {
                let v = if (x + y) % 2 == 0 { 3.0 } else { 0.0 };
                let i = ((y * w + x) * 3) as usize;
                hdr[i] = v;
                hdr[i + 1] = v;
                hdr[i + 2] = v;
            }
        }
        let (ds, dw, dh) = resize_hdr_f32_down_only(hdr.clone(), w, h, 8);
        assert_eq!((dw, dh), (8, 6));
        assert!(
            (ds[0] - 1.5).abs() < 0.05,
            "Area-averaged downsample must avoid aliasing (got {})",
            ds[0]
        );

        // Odd-dimension 15x11 fast 4:2:0 Main10 PQ HDR AVIF
        let odd_hdr = vec![1.8_f32; 15 * 11 * 3];
        let avif = encode_hdr_avif_10bit_bytes(&odd_hdr, 15, 11, 80).unwrap();
        assert!(avif.windows(4).any(|b| b == b"ftyp"));
        assert!(avif.windows(4).any(|b| b == b"avif"));

        // Ultra HDR JPEG with 1/2-res gain map
        let sdr = RgbImage::from_pixel(w, h, image::Rgb([220, 220, 220]));
        let uhdr = encode_ultrahdr_jpeg_bytes(&hdr, &sdr, w, h, 90).unwrap();
        let text = String::from_utf8_lossy(&uhdr);
        assert!(text.contains("hdrgm:GainMapMax"));
        assert!(uhdr.windows(4).any(|b| b == b"MPF\0"));
    }
}
