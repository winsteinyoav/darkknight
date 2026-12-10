pub mod color_matrix;
pub mod demosaic;
pub mod highlight_recovery;
pub mod preview_extract;

pub use color_matrix::{
    apply_matrix_3x3, apply_matrix_3x3_unclamped, compute_as_shot_kelvin,
    compute_cam_to_srgb_from_xyz_d65_to_cam, compute_cam_to_srgb_from_xyz_to_cam,
    compute_cam_to_srgb_from_xyz_to_cam_with_illuminant, compute_canon_eos_r50_cam_to_srgb,
    invert_3x3, invert_3x3_f64, is_canon_eos_r50_model, linear_to_srgb, linear_to_srgb_u8,
    matmul_3x3, row_normalize_3x3, srgb_lut, BRADFORD_D50_TO_D65, CANON_EOS_R50_COLOR_MATRIX_2,
    CANON_EOS_R50_COLOR_MATRIX_2_F64, IDENTITY_3X3, SRGB_LUT_LEN, XYZ_D65_TO_LINEAR_SRGB,
};
pub use demosaic::{
    demosaic_bayer_bilinear, demosaic_bayer_mhc_linear, demosaic_bayer_with_matrix,
    demosaic_bayer_with_matrix as demosaic_bayer_mhc_to_rgb8, demosaic_bayer_with_matrix_f32_linear,
    demosaic_bayer_with_matrix_rgb16, demosaic_u16_bayer_bilinear, demosaic_xtrans,
    demosaic_xtrans_f32_linear,
};
pub use highlight_recovery::{
    apply_wb_and_highlight_recovery_in_place, normalize_wb_coeffs, recover_highlight_pixel,
    RAW_CLIP_THRESHOLD, RAW_RECOVERY_START,
};
pub use preview_extract::{
    apply_exif_orientation, decode_worldwide_raw_preview_image,
    extract_raw_preview_jpeg_with_orientation_from_path,
    extract_raw_preview_jpeg_with_orientation_from_reader, is_worldwide_raw_preview_path,
    parse_jpeg_app1_orientation, RAF_MAGIC, WORLDWIDE_RAW_PREVIEW_EXTENSIONS,
};

use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::Path;

use image::DynamicImage;
use rawler::imgop::xyz::{Illuminant, SRGB_TO_XYZ_D65};
use rawler::rawimage::RawPhotometricInterpretation;
use rawler::{Orientation, RawImage, RawImageData};
use rayon::prelude::*;

use crate::imaging::cr3;

/// Supported pure-Rust camera RAW file extensions (lowercase, without leading dot).
pub const RAW_EXTENSIONS: &[&str] = &[
    "cr3", "dng", "cr2", "nef", "arw", "raf", "orf", "rw2", "pef", "srw",
];

/// Returns `true` if `ext` (with or without leading dot, case-insensitive) is a supported RAW format.
pub fn is_raw_extension(ext: &str) -> bool {
    let lower = ext.trim().trim_start_matches('.').to_ascii_lowercase();
    RAW_EXTENSIONS.contains(&lower.as_str())
}

/// Returns the canonical lowercase RAW format string if the path has a supported RAW extension.
pub fn raw_format_for_path(path: &Path) -> Option<&'static str> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    match ext.as_str() {
        "cr3" => Some("cr3"),
        "dng" => Some("dng"),
        "cr2" => Some("cr2"),
        "nef" => Some("nef"),
        "arw" => Some("arw"),
        "raf" => Some("raf"),
        "orf" => Some("orf"),
        "rw2" => Some("rw2"),
        "pef" => Some("pef"),
        "srw" => Some("srw"),
        _ => None,
    }
}

/// Returns `true` if the path has a supported RAW camera extension.
pub fn is_raw_path(path: &Path) -> bool {
    raw_format_for_path(path).is_some()
}

fn parse_valid_3x3(flat: &[f32]) -> Option<[[f32; 3]; 3]> {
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
    None
}

/// Extracts `(xyz_to_cam_3x3, illuminant_is_d65)` from a decoded `RawImage`.
/// Tracks whether the selected matrix is already D65-referenced (`Illuminant::D65`) so
/// callers NEVER double-apply Bradford `D50 -> D65` chromatic adaptation.
fn extract_xyz_to_cam_3x3(raw: &RawImage) -> Option<([[f32; 3]; 3], bool)> {
    if let Some(m) = raw
        .color_matrix
        .get(&Illuminant::D65)
        .and_then(|flat| parse_valid_3x3(flat))
    {
        return Some((m, true));
    }
    if let Some(m) = raw
        .color_matrix
        .get(&Illuminant::D50)
        .and_then(|flat| parse_valid_3x3(flat))
    {
        return Some((m, false));
    }
    if let Some(m) = raw
        .color_matrix
        .get(&Illuminant::Daylight)
        .and_then(|flat| parse_valid_3x3(flat))
    {
        return Some((m, false));
    }
    for (illum, flat) in &raw.color_matrix {
        if let Some(m) = parse_valid_3x3(flat) {
            return Some((m, *illum == Illuminant::D65));
        }
    }

    let m = [raw.xyz_to_cam[0], raw.xyz_to_cam[1], raw.xyz_to_cam[2]];
    if m.iter().flatten().all(|v| v.is_finite())
        && m.iter().flatten().map(|v| v.abs()).sum::<f32>() > 1e-4
    {
        Some((m, false))
    } else {
        None
    }
}

/// Selects the calibrated `Camera RGB -> Linear sRGB` matrix for a decoded `RawImage`.
/// Automatically applies the canonical Canon EOS R50 DNG `ColorMatrix2` + Bradford D50->D65
/// matrix when `model` or `clean_model` contains `"EOS R50"`, and only applies Bradford
/// `D50 -> D65` for other cameras when their selected matrix is non-D65 (never double-adapting D65!).
pub(crate) fn compute_cam_to_srgb_matrix(raw: &RawImage) -> [[f32; 3]; 3] {
    if is_canon_eos_r50_model(&raw.model) || is_canon_eos_r50_model(&raw.clean_model) {
        return compute_canon_eos_r50_cam_to_srgb();
    }
    extract_xyz_to_cam_3x3(raw)
        .map(|(mat, is_d65)| compute_cam_to_srgb_from_xyz_to_cam_with_illuminant(mat, is_d65))
        .unwrap_or(IDENTITY_3X3)
}

pub(crate) fn compute_wb_coeffs(raw: &RawImage) -> [f32; 4] {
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
            extract_xyz_to_cam_3x3(raw).map(|(m, _)| m)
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

pub(crate) fn decode_raw_file_safe(path: &Path) -> Result<RawImage, String> {
    let path_buf = path.to_path_buf();
    let decoded = catch_unwind(AssertUnwindSafe(move || rawler::decode_file(&path_buf)));
    match decoded {
        Ok(Ok(raw)) => Ok(raw),
        Ok(Err(err)) => Err(format!(
            "Failed to decode RAW file '{}': {}",
            path.display(),
            err
        )),
        Err(_) => Err(format!(
            "RAW decoder encountered malformed or unsupported data in '{}'",
            path.display()
        )),
    }
}

fn safe_blacklevel_bayer(raw: &RawImage) -> [f32; 4] {
    let levels = &raw.blacklevel.levels;
    match levels.len() {
        0 => [0.0; 4],
        3 => [
            levels[0].as_f32(),
            levels[1].as_f32(),
            levels[2].as_f32(),
            levels[1].as_f32(),
        ],
        4 => [
            levels[0].as_f32(),
            levels[1].as_f32(),
            levels[2].as_f32(),
            levels[3].as_f32(),
        ],
        _ => [levels[0].as_f32(); 4],
    }
}

fn safe_whitelevel_bayer(raw: &RawImage) -> [f32; 4] {
    let levels = &raw.whitelevel.0;
    match levels.len() {
        0 => [0.0; 4],
        3 => [
            levels[0] as f32,
            levels[1] as f32,
            levels[2] as f32,
            levels[1] as f32,
        ],
        4 => [
            levels[0] as f32,
            levels[1] as f32,
            levels[2] as f32,
            levels[3] as f32,
        ],
        _ => [levels[0] as f32; 4],
    }
}

/// Core black/white-level validator preventing both Canon `.CR3` `whitelevel <= blacklevel`
/// ("Starry Night" `inv = 1.0` blowout) and `u16::MAX` white-level fallbacks on 14-bit sensors.
pub(crate) fn sanitize_raw_black_white_levels_core(
    mut bl: [f32; 4],
    mut wl: [f32; 4],
    bps: usize,
    max_sample: u16,
) -> ([f32; 4], [f32; 4]) {
    let max_sample_f = max_sample as f32;
    let valid_bps = (10..=16).contains(&bps);
    let bps_ceil = if valid_bps {
        ((1u32 << bps) - 1) as f32
    } else {
        16383.0
    };

    for i in 0..4 {
        if !bl[i].is_finite() || bl[i] < 0.0 || bl[i] >= 65535.0 || (valid_bps && bl[i] >= bps_ceil)
        {
            bl[i] = 0.0;
        }
        if !wl[i].is_finite() || wl[i] <= bl[i] + 255.0 {
            wl[i] = max_sample_f.max(bps_ceil).max(bl[i] + 1024.0);
        } else if wl[i] >= 65000.0 && max_sample <= 16383 && bps > 0 && bps <= 14 {
            wl[i] = bps_ceil.max(max_sample_f).max(bl[i] + 1024.0);
        }
    }

    (bl, wl)
}

/// Safely extracts and validates 2×2 Bayer black & white levels for integer RAW sensor buffers.
/// Never panics on empty `raw.blacklevel.levels` or `raw.whitelevel.0`.
pub(crate) fn sanitize_raw_black_white_levels(
    raw: &RawImage,
    samples: &[u16],
) -> ([f32; 4], [f32; 4]) {
    let bl = safe_blacklevel_bayer(raw);
    let wl = safe_whitelevel_bayer(raw);
    let max_sample = samples.iter().copied().max().unwrap_or(0);
    sanitize_raw_black_white_levels_core(bl, wl, raw.bps, max_sample)
}

/// Safely extracts and validates 2×2 Bayer black & white levels for floating-point RAW buffers.
/// Handles both normalized `[0.0, 1.0]` float DNGs and integer-scaled float sensor buffers.
pub(crate) fn sanitize_raw_float_black_white_levels(
    raw: &RawImage,
    samples: &[f32],
) -> ([f32; 4], [f32; 4]) {
    let mut bl = safe_blacklevel_bayer(raw);
    let mut wl = safe_whitelevel_bayer(raw);
    let max_sample = samples
        .iter()
        .copied()
        .filter(|v| v.is_finite())
        .fold(0.0_f32, f32::max);

    if max_sample <= 2.0 {
        if wl.iter().any(|&w| w > 2.0) || wl.iter().all(|&w| !w.is_finite() || w <= 0.0) {
            return ([0.0; 4], [1.0; 4]);
        }
        let fallback_wl = max_sample.max(1.0);
        for i in 0..4 {
            if !bl[i].is_finite() || bl[i] < 0.0 || bl[i] >= fallback_wl {
                bl[i] = 0.0;
            }
            if !wl[i].is_finite() || wl[i] <= bl[i] + 1e-4 {
                wl[i] = fallback_wl.max(bl[i] + 1.0);
            }
        }
        return (bl, wl);
    }

    let max_u16 = max_sample.clamp(0.0, u16::MAX as f32).round() as u16;
    sanitize_raw_black_white_levels_core(bl, wl, raw.bps, max_u16)
}

fn decode_raw_metadata_safe(path: &Path) -> Option<RawImage> {
    let path_buf = path.to_path_buf();
    catch_unwind(AssertUnwindSafe(move || {
        let source = rawler::rawsource::RawSource::new(&path_buf).ok()?;
        rawler::decode_dummy(&source).ok()
    }))
    .ok()
    .flatten()
}

fn decode_raw_metadata_bytes_safe(bytes: &[u8]) -> Option<RawImage> {
    let owned = bytes.to_vec();
    catch_unwind(AssertUnwindSafe(move || {
        let source = rawler::rawsource::RawSource::new_from_slice(&owned);
        rawler::decode_dummy(&source).ok()
    }))
    .ok()
    .flatten()
}

/// Computes the true camera As-Shot correlated color temperature (Kelvin, `[2000, 12000]`)
/// for a `RawImage` from its camera `wb_coeffs` and `XYZ_D50 -> Camera RGB` `ColorMatrix2`
/// via McCamy's CCT equation (`ARCH-049`).
pub fn compute_raw_image_as_shot_kelvin(raw: &RawImage) -> Option<u32> {
    let wb = raw.wb_coeffs;
    let mat_f32 = if is_canon_eos_r50_model(&raw.model) || is_canon_eos_r50_model(&raw.clean_model)
    {
        CANON_EOS_R50_COLOR_MATRIX_2
    } else {
        extract_xyz_to_cam_3x3(raw)?.0
    };
    let mat_f64 = [
        [
            mat_f32[0][0] as f64,
            mat_f32[0][1] as f64,
            mat_f32[0][2] as f64,
        ],
        [
            mat_f32[1][0] as f64,
            mat_f32[1][1] as f64,
            mat_f32[1][2] as f64,
        ],
        [
            mat_f32[2][0] as f64,
            mat_f32[2][1] as f64,
            mat_f32[2][2] as f64,
        ],
    ];
    compute_as_shot_kelvin([wb[0], wb[1], wb[2]], mat_f64)
}

/// Reads camera As-Shot Kelvin from a RAW file (such as Canon `.CR3`) via header-only
/// `rawler::decode_dummy` without decompressing the full sensor payload.
pub fn read_raw_as_shot_kelvin(path: &Path) -> Option<u32> {
    let raw = decode_raw_metadata_safe(path)?;
    compute_raw_image_as_shot_kelvin(&raw)
}

/// Reads camera As-Shot Kelvin from in-memory RAW bytes (such as Canon `.CR3`).
pub fn read_raw_as_shot_kelvin_bytes(bytes: &[u8]) -> Option<u32> {
    let raw = decode_raw_metadata_bytes_safe(bytes)?;
    compute_raw_image_as_shot_kelvin(&raw)
}

pub(crate) fn resolve_crop_rect(raw: &RawImage) -> Option<(u32, u32, u32, u32)> {
    let rect = raw.crop_area.or(raw.active_area)?;
    if rect.d.w == 0 || rect.d.h == 0 {
        return None;
    }
    let end_x = rect.p.x.checked_add(rect.d.w)?;
    let end_y = rect.p.y.checked_add(rect.d.h)?;
    if end_x <= raw.width && end_y <= raw.height {
        Some((
            rect.p.x as u32,
            rect.p.y as u32,
            rect.d.w as u32,
            rect.d.h as u32,
        ))
    } else {
        None
    }
}

fn compute_cropped_dimensions(raw: &RawImage) -> (u32, u32) {
    let (cw, ch) = resolve_crop_rect(raw)
        .map(|(_, _, w, h)| (w, h))
        .unwrap_or((raw.width as u32, raw.height as u32));

    match raw.orientation {
        Orientation::Rotate90
        | Orientation::Rotate270
        | Orientation::Transpose
        | Orientation::Transverse => (ch, cw),
        _ => (cw, ch),
    }
}

pub(crate) fn resolve_raw_orientation(path: &Path, raw: &RawImage) -> Orientation {
    let is_cr3 = raw_format_for_path(path) == Some("cr3") || raw.make.eq_ignore_ascii_case("canon");
    if is_cr3 && matches!(raw.orientation, Orientation::Normal | Orientation::Unknown) {
        let meta = cr3::parse_cr3_metadata_from_path(path);
        if meta.is_cr3 && meta.orientation > 1 {
            return Orientation::from_u16(meta.orientation);
        }
    }
    raw.orientation
}

fn apply_raw_orientation(img: DynamicImage, orientation: Orientation) -> DynamicImage {
    match orientation {
        Orientation::Normal | Orientation::Unknown => img,
        Orientation::HorizontalFlip => img.fliph(),
        Orientation::Rotate180 => img.rotate180(),
        Orientation::VerticalFlip => img.flipv(),
        Orientation::Transpose => img.rotate90().fliph(),
        Orientation::Rotate90 => img.rotate90(),
        Orientation::Transverse => img.rotate270().fliph(),
        Orientation::Rotate270 => img.rotate270(),
    }
}

/// Reads the post-crop, post-orientation `(width, height)` of a camera RAW file.
/// For Canon `.CR3` files, uses the O(1) streaming `Seek` header reader before falling back to full decode.
pub fn read_raw_dimensions(path: &Path) -> Result<(u32, u32), String> {
    if raw_format_for_path(path) == Some("cr3") {
        if let Some((w, h)) = cr3::read_cr3_metadata_dimensions(path) {
            return Ok((w, h));
        }
    }
    let raw = decode_raw_file_safe(path)?;
    let (w, h) = compute_cropped_dimensions(&raw);
    if w == 0 || h == 0 {
        return Err(format!(
            "RAW file '{}' has empty dimensions",
            path.display()
        ));
    }
    Ok((w, h))
}

/// Fast O(1) embedded `PRVW` JPEG loader for Canon `.CR3` analysis/preview workflows.
/// Skips the `mdat` RAW sensor payload via streaming `Seek` and applies `CMT1` EXIF orientation.
pub fn decode_cr3_preview_image(path: &Path) -> Option<DynamicImage> {
    if raw_format_for_path(path) != Some("cr3") {
        return None;
    }
    let (jpeg, orientation) = cr3::extract_cr3_preview_jpeg_with_orientation_from_path(path)?;
    let img = image::load_from_memory(&jpeg).ok()?;
    Some(apply_raw_orientation(
        img,
        Orientation::from_u16(orientation),
    ))
}

fn decode_cr3_preview_fallback(path: &Path, raw_err: &str) -> Option<DynamicImage> {
    let jpeg = cr3::extract_cr3_embedded_jpeg_from_path(path, true)?;
    eprintln!(
        "Warning: rawler decode failed for '{}', falling back to embedded CR3 PRVW JPEG: {}",
        path.display(),
        raw_err
    );
    let img = image::load_from_memory(&jpeg).ok()?;
    let meta = cr3::parse_cr3_metadata_from_path(path);
    let orient = Orientation::from_u16(meta.orientation);
    Some(apply_raw_orientation(img, orient))
}

/// Pure-Rust RAW file decoder supporting `.cr3` (Canon EOS R50 / CRX), `.dng`, `.cr2`, `.nef`,
/// `.arw`, `.raf`, `.orf`, and `.rw2`.
/// Performs black/white level normalization, `rayon`-parallel 5×5 Malvar–He–Cutler (MHC) Bayer
/// demosaicing, Pre-WB Channel-Ratio Highlight Magenta Recovery, calibrated Camera RGB → linear
/// sRGB color matrix (including Canon EOS R50 DNG `ColorMatrix2` + Bradford D50→D65), 4096-entry
/// sRGB LUT conversion, active-area cropping, and EXIF orientation correction, with seamless
/// `PRVW` JPEG fallback for unsupported Canon C-RAW variants.
pub fn decode_raw_image(path: &Path) -> Result<DynamicImage, String> {
    catch_unwind(AssertUnwindSafe(|| decode_raw_image_inner(path, false))).unwrap_or_else(|_| {
        if raw_format_for_path(path) == Some("cr3") {
            if let Some(fallback_img) =
                decode_cr3_preview_fallback(path, "unexpected panic during RAW decode")
            {
                return Ok(fallback_img);
            }
        }
        Err(format!(
            "RAW decoder panicked while processing '{}'",
            path.display()
        ))
    })
}

/// Full 16-bit RAW decoder (v0.48.0): demosaics directly into `DynamicImage::ImageRgb16`
/// (zero 8-bit quantization) so RAW exports preserve full 14/16-bit dynamic range end-to-end.
pub fn decode_raw_image_u16(path: &Path) -> Result<DynamicImage, String> {
    catch_unwind(AssertUnwindSafe(|| decode_raw_image_inner(path, true))).unwrap_or_else(|_| {
        if raw_format_for_path(path) == Some("cr3") {
            if let Some(fallback_img) =
                decode_cr3_preview_fallback(path, "unexpected panic during 16-bit RAW decode")
            {
                return Ok(fallback_img);
            }
        }
        Err(format!(
            "RAW decoder panicked while processing '{}'",
            path.display()
        ))
    })
}

fn dynamic_image_to_f32_linear(img: DynamicImage) -> (Vec<f32>, u32, u32) {
    let rgb8 = img.into_rgb8();
    let (w, h) = rgb8.dimensions();
    let lin: Vec<f32> = rgb8
        .into_raw()
        .par_iter()
        .map(|&v| crate::imaging::color_space::srgb_to_linear(v as f32 / 255.0))
        .collect();
    (lin, w, h)
}

/// Unclamped linear `f32` RAW decoder (v0.81.0): demosaics sensor data via 5×5 MHC + Pre-WB
/// Highlight Recovery + calibrated `Camera RGB -> Linear sRGB` matrix WITHOUT upper `[0, 1]`
/// clamping or sRGB gamma baking, preserving true `> 1.0` 14-bit sensor highlight headroom
/// directly into `pipeline_hdr16` / `apply_edits_f32_linear_to_rgb16`.
pub fn decode_raw_image_f32_linear(path: &Path) -> Result<(Vec<f32>, u32, u32), String> {
    catch_unwind(AssertUnwindSafe(|| decode_raw_image_f32_linear_inner(path))).unwrap_or_else(|_| {
        if raw_format_for_path(path) == Some("cr3") {
            if let Some(fallback_img) =
                decode_cr3_preview_fallback(path, "unexpected panic during linear f32 RAW decode")
            {
                return Ok(dynamic_image_to_f32_linear(fallback_img));
            }
        }
        Err(format!(
            "RAW decoder panicked while processing '{}'",
            path.display()
        ))
    })
}

fn decode_raw_image_f32_linear_inner(path: &Path) -> Result<(Vec<f32>, u32, u32), String> {
    let is_cr3 = raw_format_for_path(path) == Some("cr3");
    let raw = match decode_raw_file_safe(path) {
        Ok(raw) => raw,
        Err(err) => {
            if is_cr3 {
                if let Some(fallback_img) = decode_cr3_preview_fallback(path, &err) {
                    return Ok(dynamic_image_to_f32_linear(fallback_img));
                }
            }
            return Err(err);
        }
    };

    if raw.width == 0 || raw.height == 0 {
        return Err(format!(
            "RAW file '{}' has empty dimensions",
            path.display()
        ));
    }

    let (samples, bl, wl): (Vec<f32>, [f32; 4], [f32; 4]) = match &raw.data {
        RawImageData::Integer(data) => {
            let (bl, wl) = sanitize_raw_black_white_levels(&raw, data);
            let samples = data.par_iter().map(|&v| v as f32).collect();
            (samples, bl, wl)
        }
        RawImageData::Float(data) => {
            let (bl, wl) = sanitize_raw_float_black_white_levels(&raw, data);
            (data.clone(), bl, wl)
        }
    };

    let wb = compute_wb_coeffs(&raw);
    let cam_to_srgb = compute_cam_to_srgb_matrix(&raw);

    let cfa_opt = match &raw.photometric {
        RawPhotometricInterpretation::Cfa(cfg) => Some(&cfg.cfa),
        RawPhotometricInterpretation::BlackIsZero | RawPhotometricInterpretation::LinearRaw => None,
    };

    let lin_buf = if raw.cpp == 1 {
        demosaic_bayer_with_matrix_f32_linear(
            &samples,
            raw.width,
            raw.height,
            cfa_opt,
            bl,
            wl,
            wb,
            cam_to_srgb,
        )?
    } else if raw.cpp >= 3 {
        highlight_recovery::convert_linear_rgb_samples_f32_linear(
            &samples,
            raw.width,
            raw.height,
            raw.cpp,
            bl,
            wl,
            wb,
            cam_to_srgb,
        )?
    } else {
        return Err(format!(
            "Unsupported RAW components-per-pixel ({}) in '{}'",
            raw.cpp,
            path.display()
        ));
    };

    let (mut cur, mut cw, mut ch) = (lin_buf, raw.width as u32, raw.height as u32);
    if let Some((x, y, w, h)) = resolve_crop_rect(&raw) {
        if x > 0 || y > 0 || w < cw || h < ch {
            (cur, cw, ch) = crate::imaging::hdr_raw::crop_f32_rgb(&cur, cw, ch, x, y, w, h);
        }
    }
    let orientation = resolve_raw_orientation(path, &raw);
    Ok(crate::imaging::hdr_raw::orient_f32_rgb(
        cur,
        cw,
        ch,
        orientation,
    ))
}

fn decode_raw_image_inner(path: &Path, high_bit_depth: bool) -> Result<DynamicImage, String> {
    let is_cr3 = raw_format_for_path(path) == Some("cr3");
    let raw = match decode_raw_file_safe(path) {
        Ok(raw) => raw,
        Err(err) => {
            if is_cr3 {
                if let Some(fallback_img) = decode_cr3_preview_fallback(path, &err) {
                    return Ok(fallback_img);
                }
            }
            return Err(err);
        }
    };

    if raw.width == 0 || raw.height == 0 {
        return Err(format!(
            "RAW file '{}' has empty dimensions",
            path.display()
        ));
    }

    let (samples, bl, wl): (Vec<f32>, [f32; 4], [f32; 4]) = match &raw.data {
        RawImageData::Integer(data) => {
            let (bl, wl) = sanitize_raw_black_white_levels(&raw, data);
            let samples = data.par_iter().map(|&v| v as f32).collect();
            (samples, bl, wl)
        }
        RawImageData::Float(data) => {
            let (bl, wl) = sanitize_raw_float_black_white_levels(&raw, data);
            (data.clone(), bl, wl)
        }
    };

    let wb = compute_wb_coeffs(&raw);
    let cam_to_srgb = compute_cam_to_srgb_matrix(&raw);

    let cfa_opt = match &raw.photometric {
        RawPhotometricInterpretation::Cfa(cfg) => Some(&cfg.cfa),
        RawPhotometricInterpretation::BlackIsZero | RawPhotometricInterpretation::LinearRaw => None,
    };

    let mut dyn_img = if raw.cpp == 1 {
        if high_bit_depth {
            DynamicImage::ImageRgb16(demosaic_bayer_with_matrix_rgb16(
                &samples,
                raw.width,
                raw.height,
                cfa_opt,
                bl,
                wl,
                wb,
                cam_to_srgb,
            )?)
        } else {
            DynamicImage::ImageRgb8(demosaic_bayer_with_matrix(
                &samples,
                raw.width,
                raw.height,
                cfa_opt,
                bl,
                wl,
                wb,
                cam_to_srgb,
            )?)
        }
    } else if raw.cpp >= 3 {
        if high_bit_depth {
            DynamicImage::ImageRgb16(highlight_recovery::convert_linear_rgb_samples_rgb16(
                &samples,
                raw.width,
                raw.height,
                raw.cpp,
                bl,
                wl,
                wb,
                cam_to_srgb,
            )?)
        } else {
            DynamicImage::ImageRgb8(highlight_recovery::convert_linear_rgb_samples(
                &samples,
                raw.width,
                raw.height,
                raw.cpp,
                bl,
                wl,
                wb,
                cam_to_srgb,
            )?)
        }
    } else {
        return Err(format!(
            "Unsupported RAW components-per-pixel ({}) in '{}'",
            raw.cpp,
            path.display()
        ));
    };

    if let Some((x, y, w, h)) = resolve_crop_rect(&raw) {
        if x > 0 || y > 0 || w < raw.width as u32 || h < raw.height as u32 {
            dyn_img = dyn_img.crop_imm(x, y, w, h);
        }
    }

    let orientation = resolve_raw_orientation(path, &raw);
    Ok(apply_raw_orientation(dyn_img, orientation))
}

/// Convenience helper for 12/14/16-bit Bayer buffers using 5×5 MHC + Highlight Recovery + Color Matrix.
#[allow(clippy::too_many_arguments)]
pub fn demosaic_u16_bayer_mhc(
    raw: &[u16],
    w: usize,
    h: usize,
    cfa_pattern: &str,
    bl: [u16; 4],
    wl: [u16; 4],
    wb: [f32; 4],
    cam_to_srgb: [[f32; 3]; 3],
) -> Result<image::RgbImage, String> {
    let cfa = demosaic::parse_cfa(cfa_pattern)?;
    let samples: Vec<f32> = raw.par_iter().map(|&v| v as f32).collect();
    demosaic_bayer_with_matrix(
        &samples,
        w,
        h,
        Some(&cfa),
        bl.map(|v| v as f32),
        wl.map(|v| v as f32),
        wb,
        cam_to_srgb,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use rawler::decoders::Camera;
    use rawler::rawimage::{BlackLevel, WhiteLevel};
    use rawler::CFA;

    fn make_synthetic_raw(
        bps: usize,
        bl: BlackLevel,
        wl: WhiteLevel,
        samples: Vec<u16>,
    ) -> RawImage {
        let mut raw = RawImage::new(
            Camera::default(),
            rawler::pixarray::PixU16::new_with(samples, 16, 16),
            1,
            [1.0; 4],
            RawPhotometricInterpretation::BlackIsZero,
            Some(bl.clone()),
            Some(wl.clone()),
            false,
        );
        raw.bps = bps;
        raw.blacklevel = bl;
        raw.whitelevel = wl;
        raw
    }

    #[test]
    fn test_sanitize_raw_black_white_levels_prevents_starry_night_and_u16_max_bug() {
        let (w, h) = (16usize, 16usize);
        // 14-bit Canon R-series sensor mid-tone (~25% linear above bl=2048 -> ~5632)
        let mid_samples: Vec<u16> = (0..(w * h))
            .map(|i| if i == 0 { 15000 } else { 5632 })
            .collect();

        // 1. Canon R-series specular_whitelevel == 0 (the exact Starry Night inv=1.0 bug!)
        let raw_wl_zero = make_synthetic_raw(
            14,
            BlackLevel::new(&[2048u16; 4], 2, 2, 1),
            WhiteLevel::new(vec![0u32; 4]),
            mid_samples.clone(),
        );
        let (bl_z, wl_z) = sanitize_raw_black_white_levels(&raw_wl_zero, &mid_samples);
        assert_eq!(bl_z, [2048.0; 4]);
        assert_eq!(wl_z, [16383.0; 4]);

        // Demosaicing with sanitized levels must yield clean mid-gray (NOT starry-night blown white!)
        let cfa = CFA::new("RGGB");
        let f_samples: Vec<f32> = mid_samples.iter().map(|&v| v as f32).collect();
        let img = demosaic_bayer_with_matrix(
            &f_samples,
            w,
            h,
            Some(&cfa),
            bl_z,
            wl_z,
            [1.0; 4],
            IDENTITY_3X3,
        )
        .expect("demosaic with sanitized levels must succeed");
        let center = img.get_pixel(8, 8).0;
        assert!(
            center[0] > 110 && center[0] < 165 && (center[0] as i32 - center[1] as i32).abs() <= 2,
            "Sanitized wl==0 must produce clean mid-gray, not starry-night blowout; got {:?}",
            center
        );

        // 2. wl <= bl (e.g., wl == bl == 2048 or wl == bl + 100)
        let raw_wl_le_bl = make_synthetic_raw(
            14,
            BlackLevel::new(&[2048u16; 4], 2, 2, 1),
            WhiteLevel::new(vec![2048u32, 2100, 1000, 0]),
            mid_samples.clone(),
        );
        let (bl_le, wl_le) = sanitize_raw_black_white_levels(&raw_wl_le_bl, &mid_samples);
        assert_eq!(bl_le, [2048.0; 4]);
        assert_eq!(wl_le, [16383.0; 4]);

        // 3. rawler 0.7.0 WhiteLevel::default() == 65535 on 14-bit sensor (bps=14, max_sample=15000)
        let raw_wl_u16max = make_synthetic_raw(
            14,
            BlackLevel::new(&[512u16; 4], 2, 2, 1),
            WhiteLevel::new(vec![65535u32; 4]),
            mid_samples.clone(),
        );
        let (bl_14, wl_14) = sanitize_raw_black_white_levels(&raw_wl_u16max, &mid_samples);
        assert_eq!(bl_14, [512.0; 4]);
        assert_eq!(wl_14, [16383.0; 4]);

        // 4. Empty blacklevel.levels / whitelevel.0 must NEVER panic
        let raw_empty = make_synthetic_raw(
            14,
            BlackLevel {
                levels: vec![],
                cpp: 1,
                width: 0,
                height: 0,
            },
            WhiteLevel(vec![]),
            mid_samples.clone(),
        );
        let (bl_e, wl_e) = sanitize_raw_black_white_levels(&raw_empty, &mid_samples);
        assert_eq!(bl_e, [0.0; 4]);
        assert_eq!(wl_e, [16383.0; 4]);

        // 5. Legitimate 14-bit calibrated whitelevel (e.g., Canon R50 15280) is preserved untouched
        let raw_valid = make_synthetic_raw(
            14,
            BlackLevel::new(&[512u16, 513, 514, 515], 2, 2, 1),
            WhiteLevel::new(vec![15280u32; 4]),
            mid_samples.clone(),
        );
        let (bl_v, wl_v) = sanitize_raw_black_white_levels(&raw_valid, &mid_samples);
        assert_eq!(bl_v, [512.0, 513.0, 514.0, 515.0]);
        assert_eq!(wl_v, [15280.0; 4]);
    }
}
