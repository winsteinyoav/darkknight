//! Production low-RAM WebAssembly RAW decoder for DarkKnight PWA (mobile & desktop browsers).
//!
//! Shares DarkKnight's canonical 5×5 Malvar–He–Cutler demosaic, pre-WB highlight magenta
//! recovery, Bradford D50→D65 color matrix, and sqrt-indexed 16-bit sRGB LUT directly from
//! `src-tauri/src/raw/`.

pub mod raw;
mod superpixel;

use std::sync::Arc;

use rawler::decoders::RawDecodeParams;
use rawler::imgop::xyz::{Illuminant, SRGB_TO_XYZ_D65};
use rawler::rawimage::RawPhotometricInterpretation;
use rawler::rawsource::RawSource;
use rawler::{Orientation, RawImage, RawImageData};

use raw::color_matrix::{
    compute_as_shot_kelvin, compute_cam_to_srgb_from_xyz_to_cam, compute_canon_eos_r50_cam_to_srgb,
    is_canon_eos_r50_model, linear_to_srgb_u16, linear_to_srgb_u8, matmul_3x3, srgb16_lut,
    srgb_lut, CANON_EOS_R50_COLOR_MATRIX_2, CANON_EOS_R50_COLOR_MATRIX_2_F64, IDENTITY_3X3,
};
use raw::demosaic::{
    demosaic_bayer_streaming_rows, demosaic_bayer_with_matrix, demosaic_bayer_with_matrix_rgb16,
    CropRect, RawSample,
};
use raw::highlight_recovery::{
    convert_linear_rgb_samples, convert_linear_rgb_samples_rgb16, normalize_wb_coeffs,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DecodeMode {
    /// Half-resolution 2×2 Bayer super-pixel proxy into RGBA8 (iPhone / low-RAM default).
    Half8 = 0,
    /// Full-resolution 5×5 MHC streaming demosaic into RGBA8.
    Full8 = 1,
    /// Full-resolution 5×5 MHC streaming demosaic into RGB16 (little-endian bytes for TIFF-16 export).
    Full16 = 2,
}

impl DecodeMode {
    pub fn from_u32(v: u32) -> Self {
        match v {
            0 => Self::Half8,
            2 => Self::Full16,
            _ => Self::Full8,
        }
    }
}

pub struct DecodedRaw {
    pub pixels: Vec<u8>,
    pub width: u32,
    pub height: u32,
    pub orientation: u16,
    pub as_shot_kelvin: u32,
    pub is_16bit: bool,
    pub make: String,
    pub model: String,
}

fn orientation_to_exif(o: Orientation) -> u16 {
    match o {
        Orientation::Normal => 1,
        Orientation::HorizontalFlip => 2,
        Orientation::Rotate180 => 3,
        Orientation::VerticalFlip => 4,
        Orientation::Transpose => 5,
        Orientation::Rotate90 => 6,
        Orientation::Transverse => 7,
        Orientation::Rotate270 => 8,
        Orientation::Unknown => 1,
    }
}

fn extract_xyz_to_cam_3x3(raw: &RawImage) -> Option<[[f32; 3]; 3]> {
    let flat_opt = raw
        .color_matrix
        .get(&Illuminant::D65)
        .or_else(|| raw.color_matrix.get(&Illuminant::D50))
        .or_else(|| raw.color_matrix.get(&Illuminant::Daylight))
        .or_else(|| raw.color_matrix.values().next());
    if let Some(flat) = flat_opt {
        if flat.len() >= 9 && flat[..9].iter().all(|v| v.is_finite()) {
            let energy: f32 = flat[..9].iter().map(|v| v.abs()).sum();
            if energy > 1e-4 {
                return Some([
                    [flat[0], flat[1], flat[2]],
                    [flat[3], flat[4], flat[5]],
                    [flat[6], flat[7], flat[8]],
                ]);
            }
        }
    }
    let m = [raw.xyz_to_cam[0], raw.xyz_to_cam[1], raw.xyz_to_cam[2]];
    if m.iter().flatten().all(|v| v.is_finite())
        && m.iter().flatten().map(|v| v.abs()).sum::<f32>() > 1e-4
    {
        Some(m)
    } else {
        None
    }
}

fn compute_cam_to_srgb_matrix(raw: &RawImage) -> [[f32; 3]; 3] {
    if is_canon_eos_r50_model(&raw.model) || is_canon_eos_r50_model(&raw.clean_model) {
        return compute_canon_eos_r50_cam_to_srgb();
    }
    extract_xyz_to_cam_3x3(raw)
        .map(compute_cam_to_srgb_from_xyz_to_cam)
        .unwrap_or(IDENTITY_3X3)
}

fn compute_wb_coeffs(raw: &RawImage) -> [f32; 4] {
    if raw.wb_coeffs[1].is_finite()
        && raw.wb_coeffs[1] > 0.0
        && ((raw.wb_coeffs[0].is_finite() && raw.wb_coeffs[0] > 0.0)
            || (raw.wb_coeffs[2].is_finite() && raw.wb_coeffs[2] > 0.0))
    {
        return raw.wb_coeffs;
    }
    let xyz_to_cam =
        if is_canon_eos_r50_model(&raw.model) || is_canon_eos_r50_model(&raw.clean_model) {
            Some(CANON_EOS_R50_COLOR_MATRIX_2)
        } else {
            extract_xyz_to_cam_3x3(raw)
        };
    if let Some(xyz_to_cam) = xyz_to_cam {
        let srgb_to_cam = matmul_3x3(xyz_to_cam, SRGB_TO_XYZ_D65);
        let sums = [
            srgb_to_cam[0][0] + srgb_to_cam[0][1] + srgb_to_cam[0][2],
            srgb_to_cam[1][0] + srgb_to_cam[1][1] + srgb_to_cam[1][2],
            srgb_to_cam[2][0] + srgb_to_cam[2][1] + srgb_to_cam[2][2],
        ];
        if sums.iter().all(|&s| s.is_finite() && s > 1e-6) {
            return [sums[1] / sums[0], 1.0, sums[1] / sums[2], 1.0];
        }
    }
    normalize_wb_coeffs(raw.neutralwb())
}

fn resolve_crop_rect(raw: &RawImage) -> CropRect {
    if let Some(rect) = raw.crop_area.or(raw.active_area) {
        if rect.d.w > 0 && rect.d.h > 0 {
            if let (Some(end_x), Some(end_y)) =
                (rect.p.x.checked_add(rect.d.w), rect.p.y.checked_add(rect.d.h))
            {
                if end_x <= raw.width && end_y <= raw.height {
                    return CropRect {
                        x: rect.p.x,
                        y: rect.p.y,
                        w: rect.d.w,
                        h: rect.d.h,
                    };
                }
            }
        }
    }
    CropRect {
        x: 0,
        y: 0,
        w: raw.width,
        h: raw.height,
    }
}

fn rgb8_to_rgba8_cropped(rgb: &[u8], w: usize, crop: CropRect) -> Vec<u8> {
    let mut out = vec![255u8; crop.w * crop.h * 4];
    for y in 0..crop.h {
        let sy = crop.y + y;
        for x in 0..crop.w {
            let s = (sy * w + crop.x + x) * 3;
            let d = (y * crop.w + x) * 4;
            out[d] = rgb[s];
            out[d + 1] = rgb[s + 1];
            out[d + 2] = rgb[s + 2];
            out[d + 3] = 255;
        }
    }
    out
}

fn rgb16_to_le_bytes_cropped(rgb16: &[u16], w: usize, crop: CropRect) -> Vec<u8> {
    let mut out = vec![0u8; crop.w * crop.h * 6];
    for y in 0..crop.h {
        let sy = crop.y + y;
        for x in 0..crop.w {
            let s = (sy * w + crop.x + x) * 3;
            let d = (y * crop.w + x) * 6;
            out[d..d + 2].copy_from_slice(&rgb16[s].to_le_bytes());
            out[d + 2..d + 4].copy_from_slice(&rgb16[s + 1].to_le_bytes());
            out[d + 4..d + 6].copy_from_slice(&rgb16[s + 2].to_le_bytes());
        }
    }
    out
}

fn develop_streaming_bayer<S: RawSample>(
    samples: &[S],
    sensor_w: usize,
    sensor_h: usize,
    crop: CropRect,
    cfa: &rawler::CFA,
    bl: [f32; 4],
    wl: [f32; 4],
    wb: [f32; 4],
    cam_to_srgb: [[f32; 3]; 3],
    mode: DecodeMode,
) -> Result<Vec<u8>, String> {
    if mode == DecodeMode::Full16 {
        let lut16 = srgb16_lut();
        let mut out = vec![0u8; crop.w * crop.h * 6];
        demosaic_bayer_streaming_rows(
            samples,
            sensor_w,
            sensor_h,
            crop,
            cfa,
            bl,
            wl,
            wb,
            cam_to_srgb,
            |x, y, lin| {
                let o = (y * crop.w + x) * 6;
                out[o..o + 2].copy_from_slice(&linear_to_srgb_u16(lut16, lin[0]).to_le_bytes());
                out[o + 2..o + 4].copy_from_slice(&linear_to_srgb_u16(lut16, lin[1]).to_le_bytes());
                out[o + 4..o + 6].copy_from_slice(&linear_to_srgb_u16(lut16, lin[2]).to_le_bytes());
            },
        )?;
        Ok(out)
    } else {
        let lut = srgb_lut();
        let mut out = vec![255u8; crop.w * crop.h * 4];
        demosaic_bayer_streaming_rows(
            samples,
            sensor_w,
            sensor_h,
            crop,
            cfa,
            bl,
            wl,
            wb,
            cam_to_srgb,
            |x, y, lin| {
                let o = (y * crop.w + x) * 4;
                out[o] = linear_to_srgb_u8(lut, lin[0]);
                out[o + 1] = linear_to_srgb_u8(lut, lin[1]);
                out[o + 2] = linear_to_srgb_u8(lut, lin[2]);
                out[o + 3] = 255;
            },
        )?;
        Ok(out)
    }
}

/// Decodes an owned RAW file buffer (`CR3`, `DNG`, `NEF`, `ARW`, `RAF`, `ORF`, `RW2`, etc.)
/// using zero-copy input ownership (`RawSource::new_from_shared_vec`), streaming 5-row
/// ring-buffer MHC demosaic, fused active-area crop, and immediate raw buffer release.
pub fn develop_raw_owned(bytes: Vec<u8>, mode: DecodeMode) -> Result<DecodedRaw, String> {
    let source = RawSource::new_from_shared_vec(Arc::new(bytes));
    let raw = rawler::decode(&source, &RawDecodeParams::default()).map_err(|e| e.to_string())?;
    drop(source);

    let make = raw.make.clone();
    let model = raw.clean_model.clone();
    let orientation = orientation_to_exif(raw.orientation);
    let wb = compute_wb_coeffs(&raw);
    let cam_to_srgb = compute_cam_to_srgb_matrix(&raw);
    let color_mat_f64 = if is_canon_eos_r50_model(&raw.model) || is_canon_eos_r50_model(&model) {
        Some(CANON_EOS_R50_COLOR_MATRIX_2_F64)
    } else {
        extract_xyz_to_cam_3x3(&raw).map(|m| {
            [
                [m[0][0] as f64, m[0][1] as f64, m[0][2] as f64],
                [m[1][0] as f64, m[1][1] as f64, m[1][2] as f64],
                [m[2][0] as f64, m[2][1] as f64, m[2][2] as f64],
            ]
        })
    };
    let as_shot_kelvin = color_mat_f64
        .and_then(|m| compute_as_shot_kelvin([wb[0], wb[1], wb[2]], m))
        .unwrap_or(5500);

    let crop = resolve_crop_rect(&raw);
    let raw_bl = raw.blacklevel.as_bayer_array();
    let raw_wl = raw.whitelevel.as_bayer_array();
    let cfa_opt = match &raw.photometric {
        RawPhotometricInterpretation::Cfa(cfg) => Some(&cfg.cfa),
        _ => None,
    };
    let is_2x2_bayer = raw.cpp == 1
        && cfa_opt.is_some_and(|c| c.width == 2 && c.height == 2);

    // Fast path 1: Half-res 2x2 Bayer super-pixel proxy (lowest RAM for iPhone editing)
    if mode == DecodeMode::Half8 && is_2x2_bayer {
        let half_opt = match &raw.data {
            RawImageData::Integer(data) => {
                superpixel::half_res_superpixel_rgba8(&raw, data, crop, raw_bl, raw_wl, wb, cam_to_srgb)
            }
            RawImageData::Float(data) => {
                let (bl, wl) = resolve_float_levels(data, raw_bl, raw_wl);
                superpixel::half_res_superpixel_rgba8(&raw, data, crop, bl, wl, wb, cam_to_srgb)
            }
        };
        if let Some((pixels, width, height)) = half_opt {
            drop(raw);
            return Ok(DecodedRaw {
                pixels,
                width,
                height,
                orientation,
                as_shot_kelvin,
                is_16bit: false,
                make,
                model,
            });
        }
    }

    // Fast path 2: Streaming 5-row ring-buffer 5x5 MHC with fused active-area crop
    if is_2x2_bayer {
        if let Some(cfa) = cfa_opt {
            let pixels = match &raw.data {
                RawImageData::Integer(data) => develop_streaming_bayer(
                    data, raw.width, raw.height, crop, cfa, raw_bl, raw_wl, wb, cam_to_srgb, mode,
                )?,
                RawImageData::Float(data) => {
                    let (bl, wl) = resolve_float_levels(data, raw_bl, raw_wl);
                    develop_streaming_bayer(
                        data, raw.width, raw.height, crop, cfa, bl, wl, wb, cam_to_srgb, mode,
                    )?
                }
            };
            drop(raw);
            return Ok(DecodedRaw {
                pixels,
                width: crop.w as u32,
                height: crop.h as u32,
                orientation,
                as_shot_kelvin,
                is_16bit: mode == DecodeMode::Full16,
                make,
                model,
            });
        }
    }

    // Fallback path: X-Trans (e.g. Fujifilm RAF), monochrome, or LinearRaw (cpp >= 3)
    let (samples, bl, wl): (Vec<f32>, [f32; 4], [f32; 4]) = match &raw.data {
        RawImageData::Integer(data) => (data.iter().map(|&v| v as f32).collect(), raw_bl, raw_wl),
        RawImageData::Float(data) => {
            let (bl, wl) = resolve_float_levels(data, raw_bl, raw_wl);
            (data.clone(), bl, wl)
        }
    };
    let (sensor_w, sensor_h, cpp) = (raw.width, raw.height, raw.cpp);
    let pixels = if cpp >= 3 {
        if mode == DecodeMode::Full16 {
            let img16 = convert_linear_rgb_samples_rgb16(
                &samples, sensor_w, sensor_h, cpp, bl, wl, wb, cam_to_srgb,
            )?;
            rgb16_to_le_bytes_cropped(img16.as_raw(), sensor_w, crop)
        } else {
            let img8 = convert_linear_rgb_samples(
                &samples, sensor_w, sensor_h, cpp, bl, wl, wb, cam_to_srgb,
            )?;
            rgb8_to_rgba8_cropped(img8.as_raw(), sensor_w, crop)
        }
    } else if mode == DecodeMode::Full16 {
        let img16 = demosaic_bayer_with_matrix_rgb16(
            &samples, sensor_w, sensor_h, cfa_opt, bl, wl, wb, cam_to_srgb,
        )?;
        rgb16_to_le_bytes_cropped(img16.as_raw(), sensor_w, crop)
    } else {
        let img8 = demosaic_bayer_with_matrix(
            &samples, sensor_w, sensor_h, cfa_opt, bl, wl, wb, cam_to_srgb,
        )?;
        rgb8_to_rgba8_cropped(img8.as_raw(), sensor_w, crop)
    };
    drop(samples);
    drop(raw);

    Ok(DecodedRaw {
        pixels,
        width: crop.w as u32,
        height: crop.h as u32,
        orientation,
        as_shot_kelvin,
        is_16bit: mode == DecodeMode::Full16,
        make,
        model,
    })
}

fn resolve_float_levels(data: &[f32], raw_bl: [f32; 4], raw_wl: [f32; 4]) -> ([f32; 4], [f32; 4]) {
    let max_sample = data
        .iter()
        .copied()
        .filter(|v| v.is_finite())
        .fold(0.0_f32, f32::max);
    if max_sample <= 2.0 && raw_wl[1] > 1.0 {
        ([0.0; 4], [1.0; 4])
    } else {
        (raw_bl, raw_wl)
    }
}

#[cfg(target_arch = "wasm32")]
mod wasm_api {
    use super::*;
    use wasm_bindgen::prelude::*;

    #[wasm_bindgen]
    pub struct RawDecodeOutput {
        inner: DecodedRaw,
    }

    #[wasm_bindgen]
    impl RawDecodeOutput {
        #[wasm_bindgen(getter)]
        pub fn width(&self) -> u32 {
            self.inner.width
        }

        #[wasm_bindgen(getter)]
        pub fn height(&self) -> u32 {
            self.inner.height
        }

        #[wasm_bindgen(getter)]
        pub fn orientation(&self) -> u16 {
            self.inner.orientation
        }

        #[wasm_bindgen(getter)]
        pub fn as_shot_kelvin(&self) -> u32 {
            self.inner.as_shot_kelvin
        }

        #[wasm_bindgen(getter)]
        pub fn is_16bit(&self) -> bool {
            self.inner.is_16bit
        }

        #[wasm_bindgen(getter)]
        pub fn make(&self) -> String {
            self.inner.make.clone()
        }

        #[wasm_bindgen(getter)]
        pub fn model(&self) -> String {
            self.inner.model.clone()
        }

        /// Direct pointer into WASM linear memory (zero-clone handoff; call `.free()` after reading).
        pub fn pixels_ptr(&self) -> *const u8 {
            self.inner.pixels.as_ptr()
        }

        pub fn pixels_len(&self) -> usize {
            self.inner.pixels.len()
        }
    }

    /// Develops an owned RAW byte buffer in WASM.
    /// `mode`: `0` = Half8 (RGBA8 proxy), `1` = Full8 (RGBA8 full-res), `2` = Full16 (RGB16 LE).
    #[wasm_bindgen]
    pub fn develop_raw(bytes: Vec<u8>, mode: u32) -> Result<RawDecodeOutput, JsValue> {
        let decoded = develop_raw_owned(bytes, DecodeMode::from_u32(mode))
            .map_err(|e| JsValue::from_str(&e))?;
        Ok(RawDecodeOutput { inner: decoded })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use raw::color_matrix::{linear_to_srgb, linear_to_srgb_u16, srgb16_lut};
    use raw::demosaic::{demosaic_bayer_with_matrix, parse_cfa};

    #[test]
    fn streaming_bayer_is_bit_identical_to_full_demosaic_plus_crop() {
        let (w, h) = (32, 24);
        let cfa = parse_cfa("RGGB").unwrap();
        let u16_samples: Vec<u16> = (0..w * h)
            .map(|i| (((i * 37 + (i / w) * 113) % 14000) + 512) as u16)
            .collect();
        let f32_samples: Vec<f32> = u16_samples.iter().map(|&v| v as f32).collect();
        let bl = [512.0; 4];
        let wl = [15000.0; 4];
        let wb = [2.1, 1.0, 1.65, 1.0];
        let mat = compute_canon_eos_r50_cam_to_srgb();

        let full = demosaic_bayer_with_matrix(&f32_samples, w, h, Some(&cfa), bl, wl, wb, mat).unwrap();
        let crop = CropRect { x: 4, y: 2, w: 22, h: 18 };
        let expected = rgb8_to_rgba8_cropped(full.as_raw(), w, crop);
        let actual = develop_streaming_bayer(
            &u16_samples,
            w,
            h,
            crop,
            &cfa,
            bl,
            wl,
            wb,
            mat,
            DecodeMode::Full8,
        )
        .unwrap();
        assert_eq!(actual, expected);
    }

    #[test]
    fn srgb16_lut_matches_exact_powf_within_1_lsb() {
        let lut = srgb16_lut();
        let mut max_diff = 0u32;
        for i in 0..=100_000 {
            let c = i as f32 / 100_000.0;
            let exact = (linear_to_srgb(c).clamp(0.0, 1.0) * 65_535.0 + 0.5) as u16;
            let fast = linear_to_srgb_u16(lut, c);
            max_diff = max_diff.max(exact.abs_diff(fast) as u32);
        }
        assert!(max_diff <= 1, "Expected <= 1 LSB error, got {}", max_diff);
    }
}
