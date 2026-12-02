//! Sprint v0.58.0 — Scene-Referred Unclamped RAW Linear Rec.2020 Headroom Extractor.
//!
//! Decodes Bayer RAW sensors via 5×5 MHC linear demosaic (`demosaic_bayer_mhc_linear`),
//! white balance, and unclamped camera-to-sRGB->Rec.2020 matrices so HDR exports
//! (`Tiff32f`, `UltraHdrJpeg`, `HdrAvif`) retain genuine `> 1.0` sensor highlight detail.

use std::path::Path;

use image::{DynamicImage, RgbImage};
use rawler::imgop::xyz::Illuminant;
use rawler::RawImageData;
use rayon::prelude::*;

use crate::imaging::hdr_export::{linear_srgb_to_rec2020, render_linear_rec2020_hdr_f32};
use crate::models::EditSettings;
use crate::raw::{
    apply_matrix_3x3_unclamped, compute_cam_to_srgb_from_xyz_to_cam, demosaic_bayer_mhc_linear,
    is_raw_path, normalize_wb_coeffs, IDENTITY_3X3,
};

/// Decodes a camera RAW file into unclamped scene-referred Linear Rec.2020 `f32` RGB.
pub fn decode_raw_unclamped_rec2020_headroom(source_path: &Path) -> Option<(Vec<f32>, u32, u32)> {
    if !is_raw_path(source_path) {
        return None;
    }
    let raw = rawler::decode_file(source_path).ok()?;
    if raw.cpp != 1 || raw.width == 0 || raw.height == 0 {
        return None;
    }
    let cfa = raw.camera.cfa.clone();
    if cfa.width == 0 || cfa.height == 0 {
        return None;
    }
    let samples: Vec<f32> = match &raw.data {
        RawImageData::Integer(v) => v.iter().map(|&x| x as f32).collect(),
        RawImageData::Float(v) => v.clone(),
    };
    let bl = [
        raw.blacklevel
            .levels
            .first()
            .map(|r| r.as_f32())
            .unwrap_or(0.0),
        raw.blacklevel
            .levels
            .get(1)
            .map(|r| r.as_f32())
            .unwrap_or(0.0),
        raw.blacklevel
            .levels
            .get(2)
            .map(|r| r.as_f32())
            .unwrap_or(0.0),
        raw.blacklevel
            .levels
            .get(3)
            .map(|r| r.as_f32())
            .unwrap_or(0.0),
    ];
    let wl = [
        raw.whitelevel.0.first().copied().unwrap_or(16383) as f32,
        raw.whitelevel.0.get(1).copied().unwrap_or(16383) as f32,
        raw.whitelevel.0.get(2).copied().unwrap_or(16383) as f32,
        raw.whitelevel.0.get(3).copied().unwrap_or(16383) as f32,
    ];
    let wb = normalize_wb_coeffs(raw.wb_coeffs);
    let cam_to_srgb = raw
        .color_matrix
        .get(&Illuminant::D65)
        .or_else(|| raw.color_matrix.get(&Illuminant::D50))
        .or_else(|| raw.color_matrix.values().next())
        .filter(|m| m.len() >= 9)
        .map(|m| {
            let xyz_to_cam = [[m[0], m[1], m[2]], [m[3], m[4], m[5]], [m[6], m[7], m[8]]];
            compute_cam_to_srgb_from_xyz_to_cam(xyz_to_cam)
        })
        .unwrap_or(IDENTITY_3X3);

    let lin_cam = demosaic_bayer_mhc_linear(&samples, raw.width, raw.height, &cfa, bl, wl).ok()?;
    let mut rec2020 = vec![0.0_f32; raw.width * raw.height * 3];
    rec2020
        .par_chunks_exact_mut(3)
        .zip(lin_cam.par_iter())
        .for_each(|(dst, px)| {
            let r_wb = px[0] * wb[0];
            let g_wb = px[1] * wb[1];
            let b_wb = px[2] * wb[2];
            let srgb_lin = apply_matrix_3x3_unclamped(&cam_to_srgb, [r_wb, g_wb, b_wb]);
            let rec = linear_srgb_to_rec2020(
                srgb_lin[0].max(0.0),
                srgb_lin[1].max(0.0),
                srgb_lin[2].max(0.0),
            );
            dst[0] = rec[0].clamp(0.0, 6.0);
            dst[1] = rec[1].clamp(0.0, 6.0);
            dst[2] = rec[2].clamp(0.0, 6.0);
        });
    Some((rec2020, raw.width as u32, raw.height as u32))
}

/// Renders an edited photo into scene-referred Linear Rec.2020 HDR + SDR base, upgrading
/// specular highlight headroom directly from unclamped RAW sensor data when available.
pub fn render_linear_rec2020_hdr_from_path(
    source_path: &Path,
    original: DynamicImage,
    edits: &EditSettings,
) -> (Vec<f32>, RgbImage, u32, u32) {
    let (mut hdr_rec2020, sdr_rgb8, w, h) = render_linear_rec2020_hdr_f32(original, edits);
    if !edits.has_geometry_edits() {
        if let Some((raw_rec2020, rw, rh)) = decode_raw_unclamped_rec2020_headroom(source_path) {
            if rw == w && rh == h && raw_rec2020.len() == hdr_rec2020.len() {
                let exp_scale = 2.0_f32.powf((edits.exposure as f32).clamp(-5.0, 5.0));
                hdr_rec2020
                    .par_chunks_exact_mut(3)
                    .zip(raw_rec2020.par_chunks_exact(3))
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
    (hdr_rec2020, sdr_rgb8, w, h)
}
