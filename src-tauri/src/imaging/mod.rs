pub mod auto_adjust;
pub mod bracket_align;
pub mod bw_mix;
pub mod cache;
pub mod color_math;
pub mod color_space;
pub mod contact_sheet;
pub mod cr3;
pub mod cr3_boxes;
pub mod cull_group_rank;
pub mod cull_quality;
pub mod cull_scan;
pub mod dehaze_dcp;
pub mod denoise;
pub mod exif;
pub mod export;
pub mod export_sharpen;
pub mod exposure_analysis;
pub mod exposure_fusion;
pub mod focus_analysis;
pub(crate) mod focus_probes;
pub mod frame_border;
pub mod fullres_cache;
pub mod geometry;
pub mod halation;
pub mod hdr_export;
pub mod hdr_raw;
pub mod heif_native;
pub mod lens;
pub mod lens_hdr;
pub mod lens_profiles;
pub mod lensfun;
pub mod lut3d;
pub mod masks;
pub mod masks_apply;
pub mod mastery;
pub mod metadata_inject;
pub mod metadata_preserve;
pub mod perceptual_hash;
pub mod photo_metrics;
pub mod pipeline;
pub mod pipeline_hdr16;
pub mod raw_sensor_metrics;
pub mod retouch;
pub mod retouch_eyes;
pub mod rotation_hash;
pub mod split_toning;
pub mod super_res;
pub(crate) mod super_res_tensor;
pub mod watermark;

use std::fs;
use std::io::Read as _;
use std::path::Path;

use image::codecs::avif::AvifEncoder;
use image::codecs::jpeg::JpegEncoder;
use image::codecs::png::PngEncoder;
use image::codecs::webp::WebPEncoder;
use image::imageops::FilterType;
use image::metadata::Orientation as ImageOrientation;
use image::{DynamicImage, ImageDecoder, ImageReader};

use crate::models::ExportFormat;
use crate::raw;

pub use auto_adjust::{
    compute_auto_adjust, compute_auto_adjust_dynamic, compute_auto_adjust_styled,
    compute_auto_adjust_styled_dynamic, compute_auto_tone, AutoAdjustOutput, AutoStyle,
};
pub use bracket_align::{
    align_bracket_planes, compute_mtb_and_exclusion, estimate_mtb_shift, shift_rgb_plane_clamped,
};
pub use bw_mix::apply_bw_mix;
pub use cache::{
    cleanup_photo_cache, compute_disk_cache_bytes, enforce_disk_cache_limit,
    ensure_preview_cache_version, get_or_generate_preview, get_or_generate_preview_fast,
    get_or_generate_preview_with_cache, get_or_generate_preview_with_options,
    get_or_generate_thumbnail, get_or_generate_thumbnail_fast,
    get_or_generate_thumbnail_with_options, is_cache_entry_fresh, is_decoded_preview_sane,
    preview_cache_paths, thumbnail_cache_path, write_bytes_atomically,
    DEFAULT_DISK_CACHE_MAX_BYTES, PREVIEW_CACHE_VERSION, PREVIEW_JPEG_QUALITY, PREVIEW_MAX_EDGE,
    THUMBNAIL_JPEG_QUALITY, THUMBNAIL_MAX_EDGE,
};
pub use color_space::{
    convert_dynamic_image_color_space, convert_rgb16_color_space, convert_rgb8_color_space,
    convert_rgba8_color_space, convert_srgb_pixel_to_color_space, linear_to_adobe_rgb,
    linear_to_srgb, srgb_to_linear,
};
pub use contact_sheet::{export_contact_sheet_to_file, render_contact_sheet_rgb};
pub use cr3::{
    build_synthetic_cr3_fixture, build_synthetic_cr3_fixture_with_mdat,
    extract_cr3_embedded_jpeg_from_path, extract_cr3_exif, extract_cr3_exif_from_path,
    extract_cr3_preview_jpeg, extract_cr3_preview_jpeg_from_path, extract_cr3_thumbnail_jpeg,
    extract_cr3_thumbnail_jpeg_from_path, is_cr3_bytes, parse_cr3_metadata,
    parse_cr3_metadata_from_path, parse_cr3_metadata_reader, read_cr3_metadata_dimensions,
    Cr3Metadata, CANON_META_UUID, CANON_PRVW_UUID, XMP_UUID,
};
pub use dehaze_dcp::{
    apply_dcp_dehaze_f32, apply_dcp_dehaze_px, apply_dcp_dehaze_u8, dcp_dehaze_radius_px,
};
pub use denoise::{
    apply_denoise_in_place, apply_denoise_in_place_with_options, apply_noise_reduction,
    denoise_radius_px, rgb_to_ycbcr, ycbcr_to_rgb,
};
pub use exif::{
    extract_exif, extract_exif_from_png_bytes, extract_exif_from_tiff_bytes, extract_exif_software,
    format_lens_specification, format_shutter_speed, parse_exif_bytes,
    parse_exif_datetime_to_iso8601, parse_exif_software_bytes, resolve_canon_lens_fallback,
};
pub use export::{
    apply_output_sharpening_rgb16, apply_output_sharpening_rgb8, export_batch_files,
    export_photo_file, format_export_filename, output_sharpen_gain,
};
pub use exposure_analysis::{compute_exposure_analysis, ExposureAnalysis, ExposureVerdict};
pub use exposure_fusion::{fuse_exposure_bracket, ExposureFusionConfig};
pub use focus_analysis::{compute_focus_analysis, FocusAnalysis, FocusVerdict};
pub use frame_border::{
    apply_frame_border_dynamic, apply_frame_border_u16, apply_frame_border_u8, border_mat_rgb,
    compute_border_padding, format_exif_mat_caption,
};
pub use fullres_cache::{
    cleanup_stale_region_files, FullResCacheKey, FullResDecodeCache,
    DEFAULT_FULLRES_CACHE_CAPACITY, FULLRES_REGIONS_SUBDIR, FULLRES_REGION_MAX_EDGE,
    FULLRES_REGION_MIN_EDGE, FULLRES_REGION_RING_MAX_FILES,
};
pub use geometry::apply_geometry;
pub use halation::{
    apply_halation_blend, apply_halation_f32, apply_halation_in_place, apply_halation_uniform_px,
    halation_radii_px, specular_excess,
};
pub use lens::{
    apply_edge_gated_defringe_f32, apply_edge_gated_defringe_split_f32,
    apply_edge_gated_defringe_split_u8, apply_edge_gated_defringe_u8, apply_lens_color_px,
    apply_lens_corrections, apply_lens_defringe_split_v2_px, apply_lens_defringe_v2_px,
    apply_lens_vignette_optical_px, apply_lens_vignette_poly_px, apply_lens_vignette_px,
    compute_lens_auto_scale, defringe_radius_px, warp_lens_uv, warp_lens_uv_optical,
};
pub use lens_hdr::apply_lens_warp_f32;
pub use lens_profiles::{
    builtin_lens_profiles, interpolate_vignette_table_log2, match_lens_profile,
    match_lens_profile_with_options, normalize_lens_name, parse_lens_profiles_json,
    resolve_builtin_lens_profile, resolve_builtin_lens_profile_with_options,
    total_builtin_lens_profile_count, LensFocalPoint, LensProfileDb, LensProfileEntry,
    ResolvedLensCorrection, TcaPoly, VignetteApertureEntry, BUILTIN_LENS_PROFILES_JSON,
};
pub use lensfun::{lensfun_profile_count, parse_lensfun_xml, LENSFUN_DB_JSON};
pub use lut3d::{
    apply_lut3d_pixel, build_builtin_lut3d, builtin_lut3d, parse_cube_lut, resolve_active_lut3d,
    sample_lut3d_trilinear, serialize_cube_lut, Lut3dCube, ResolvedLut3d, BUILTIN_LUT_IDS,
};
pub use masks::{
    apply_local_mask_adjustments, apply_local_mask_adjustments_versioned, apply_masks_in_place,
    apply_masks_in_place_with_version, evaluate_color_range_alpha, evaluate_luminance_range_alpha,
    evaluate_mask_alpha, evaluate_mask_alpha_with_aspect,
};
pub use mastery::{
    apply_camera_calibration, apply_spots_in_place, build_calibration_matrix,
    build_point_curve_luts, evaluate_monotonic_spline, PointCurveLuts, POINT_CURVE_LUT_LEN,
};
pub use metadata_inject::{
    build_exif_tiff_block, build_exif_tiff_block_full, build_exif_tiff_block_with_iptc,
    build_icc_profile, build_srgb_icc_profile, crc32_ieee, encode_tiff16_bytes,
    encode_tiff16_bytes_with_color_space, encode_tiff16_bytes_with_metadata,
    encode_tiff16_bytes_with_preserved_metadata, inject_jpeg_metadata,
    inject_jpeg_metadata_with_color_space, inject_jpeg_metadata_with_iptc, inject_png_metadata,
    inject_png_metadata_with_color_space, inject_png_metadata_with_iptc,
    inject_png_metadata_with_preserved_metadata, zlib_store_compress, SOFTWARE_TAG,
};
pub use metadata_preserve::{
    extract_cr3_metadata_packet_reader, extract_original_metadata_packet,
    extract_original_metadata_packet_from_path, extract_source_captured_at_iso, inflate_zlib,
    is_captured_at_shifted, merge_cr3_cmt_blocks_to_tiff, normalize_exif_tiff_for_export,
    splice_preserved_metadata_into_jpeg, ColorSpacePolicy, NormalizeExifOptions,
    OriginalMetadataPacket, SpliceMetadataOptions,
};
pub use perceptual_hash::{
    cluster_dhashes, compute_dhash_image, compute_dhash_rgb8, compute_dhash_rgba8,
    compute_fingerprint_image, compute_fingerprint_rgb8, compute_fingerprint_rgba8, dhash_to_hex,
    fingerprint_chroma_distance, fingerprint_hamming_distance, hamming_distance,
    scan_catalog_duplicates_and_integrity, similarity_pct_from_hamming, PerceptualFingerprint,
    DEFAULT_MAX_HAMMING, DUPLICATE_HAMMING_THRESHOLD,
};
pub use rotation_hash::{
    cluster_rotation_fingerprints, compute_rotation_fingerprint_image,
    compute_rotation_fingerprint_interleaved, decode_cached_dhash_v3, encode_cached_dhash_v3,
    radial_chroma_distance, rotation_bank_structural_distance, rotation_fingerprint_distance,
    RotationBankFingerprint, RotationMatchResult, CACHE_DHASH_V3_MARKER,
};
pub use photo_metrics::{
    analyze_dynamic_image_metrics, analyze_rgb_metrics, PhotoHistogram, PhotoMetrics, SceneClass,
};
pub use pipeline::{
    apply_adaptive_c1_shoulder, apply_camera_profile, apply_dehaze, apply_edits_to_image,
    apply_edits_to_image_owned, apply_edits_to_rgb, apply_grain_px, apply_hsl_adjustments,
    apply_split_toning, apply_texture_px, apply_tone_curve_channel, apply_vignette_px,
    grain_cell_size_px, hsl_to_rgb, rgb_to_hsl, sharpness_radius_px, spatial_radius_px,
    texture_radii_px,
};
pub use pipeline_hdr16::{
    apply_edits_to_dynamic_image_u16, apply_edits_to_rgb16, rgb16_to_rgb8_dithered,
};
pub use split_toning::apply_color_grading_3way;
pub use super_res::{
    plan_tiles, raised_cosine_weight, upscale_image_super_res, upscale_image_super_res_with_tiling,
    validate_onnx_bytes, validate_onnx_header, TileRegion, DEFAULT_TILE_OVERLAP, DEFAULT_TILE_SIZE,
};
pub use watermark::{apply_watermark_in_place, compute_watermark_metrics};

/// Returns `true` if `ext` (with or without leading dot, case-insensitive) is supported
/// (standard raster formats + pure-Rust camera RAW formats including Canon `.cr3`).
pub fn is_supported_extension(ext: &str) -> bool {
    let lower = ext.trim().trim_start_matches('.').to_ascii_lowercase();
    raw::is_raw_extension(&lower)
        || heif_native::is_heif_extension(&lower)
        || matches!(
            lower.as_str(),
            "jpg" | "jpeg" | "png" | "webp" | "tif" | "tiff" | "bmp"
        )
}

/// Returns the canonical lowercase format string if the file extension is supported
/// (standard raster formats + pure-Rust camera RAW formats + OS-native HEIC/HEIF/.HIF).
pub fn supported_format_for_path(path: &Path) -> Option<&'static str> {
    if let Some(raw_fmt) = raw::raw_format_for_path(path) {
        return Some(raw_fmt);
    }
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    if heif_native::is_heif_extension(&ext) {
        return Some("heif");
    }
    match ext.as_str() {
        "jpg" | "jpeg" => Some("jpeg"),
        "png" => Some("png"),
        "webp" => Some("webp"),
        "tif" | "tiff" => Some("tiff"),
        "bmp" => Some("bmp"),
        _ => None,
    }
}

/// Canonicalizes a path and strips the Windows verbatim `\\?\` prefix for clean display/comparison.
pub fn normalize_path(path: &Path) -> String {
    let resolved = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let s = resolved.to_string_lossy().to_string();
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{}", rest)
    } else if let Some(rest) = s.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        s
    }
}

/// Sniffs container magic bytes (`ftypcrx `, `ftypheic`/`mif1`) so files with mismatched
/// extensions (e.g. iOS Photos exporting Canon `.CR3` or `.HEIC` bytes as `.jpeg`) still decode.
fn sniff_mismatched_container(path: &Path) -> Option<&'static str> {
    let mut header = [0u8; 16];
    let n = fs::File::open(path).ok()?.read(&mut header).ok()?;
    if n >= 12 && &header[4..8] == b"ftyp" {
        let brand = &header[8..12];
        if brand == b"crx " || brand == b"crx\0" {
            return Some("cr3");
        }
        if matches!(
            brand,
            b"heic" | b"heix" | b"mif1" | b"msf1" | b"hevc" | b"hevx"
        ) {
            return Some("heif");
        }
    }
    None
}

/// Reads upright natural `(width, height)` from image header (applying EXIF orientation
/// swap for 90°/270° rotated raster images, pure-Rust RAW header, or ISOBMFF HEIF `ispe`+`irot`).
pub fn read_image_dimensions(path: &Path) -> Result<(u32, u32), String> {
    if raw::is_raw_path(path) {
        return raw::read_raw_dimensions(path);
    }
    if heif_native::is_heif_path(path) {
        return heif_native::read_heif_dimensions(path);
    }
    match sniff_mismatched_container(path) {
        Some("cr3") => {
            if let Some(dims) = cr3::read_cr3_metadata_dimensions(path) {
                return Ok(dims);
            }
            return raw::read_raw_dimensions(path);
        }
        Some("heif") => return heif_native::read_heif_dimensions(path),
        _ => {}
    }
    let mut decoder = ImageReader::open(path)
        .map_err(|e| format!("Failed to open image '{}': {}", path.display(), e))?
        .with_guessed_format()
        .map_err(|e| format!("Failed to detect format for '{}': {}", path.display(), e))?
        .into_decoder()
        .map_err(|e| format!("Failed to read dimensions of '{}': {}", path.display(), e))?;
    let (w, h) = decoder.dimensions();
    let ori = decoder
        .orientation()
        .unwrap_or(ImageOrientation::NoTransforms);
    match ori {
        ImageOrientation::Rotate90
        | ImageOrientation::Rotate270
        | ImageOrientation::Rotate90FlipH
        | ImageOrientation::Rotate270FlipH => Ok((h, w)),
        _ => Ok((w, h)),
    }
}

pub(crate) fn open_dynamic_image(path: &Path) -> Result<DynamicImage, String> {
    if raw::is_raw_path(path) {
        return raw::decode_raw_image(path);
    }
    if heif_native::is_heif_path(path) {
        return heif_native::decode_heif_native(path);
    }
    match sniff_mismatched_container(path) {
        Some("cr3") => return raw::decode_raw_image(path),
        Some("heif") => return heif_native::decode_heif_native(path),
        _ => {}
    }
    let mut decoder = ImageReader::open(path)
        .map_err(|e| format!("Failed to open image '{}': {}", path.display(), e))?
        .with_guessed_format()
        .map_err(|e| format!("Failed to detect format for '{}': {}", path.display(), e))?
        .into_decoder()
        .map_err(|e| format!("Failed to decode image '{}': {}", path.display(), e))?;
    let ori = decoder
        .orientation()
        .unwrap_or(ImageOrientation::NoTransforms);
    let mut img = DynamicImage::from_decoder(decoder)
        .map_err(|e| format!("Failed to decode image '{}': {}", path.display(), e))?;
    img.apply_orientation(ori);
    Ok(img)
}

/// High-precision 16-bit image loader (v0.48.0): decodes camera RAW files directly into
/// 16-bit `DynamicImage::ImageRgb16` (zero 8-bit truncation!) and preserves native 16-bit
/// TIFF/PNG inputs for end-to-end 16-bit / f32 linear RGB export.
pub fn open_dynamic_image_hdr(path: &Path) -> Result<DynamicImage, String> {
    if raw::is_raw_path(path) {
        return raw::decode_raw_image_u16(path);
    }
    open_dynamic_image(path)
}

/// Fast preview-resolution image loader for SDK metrics, fingerprinting, auto-adjust, and small
/// previews. Uses Canon `.CR3` embedded orientation-corrected `PRVW` JPEG and worldwide RAW
/// (`.RAF`, `.CR2`, `.ARW`, `.NEF`, `.DNG`, `.ORF`, `.RW2`, `.PEF`, `.SRW`) embedded orientation-
/// corrected JPEGs in O(1) via streaming `Seek`, falling back seamlessly to `open_dynamic_image`.
pub fn open_analysis_image(path: &Path) -> Result<DynamicImage, String> {
    if let Some(preview) = raw::decode_cr3_preview_image(path) {
        return Ok(preview);
    }
    if let Some(preview) = raw::decode_worldwide_raw_preview_image(path) {
        return Ok(preview);
    }
    if heif_native::is_heif_path(path) {
        return heif_native::decode_heif_thumbnail_native(path, 512);
    }
    open_dynamic_image(path)
}

pub(crate) fn resize_down_only_owned(
    img: DynamicImage,
    max_edge: u32,
    filter: FilterType,
) -> DynamicImage {
    if img.width().max(img.height()) <= max_edge {
        img
    } else {
        img.resize(max_edge, max_edge, filter)
    }
}

pub(crate) fn encode_jpeg_bytes(img: &DynamicImage, quality: u8) -> Result<Vec<u8>, String> {
    let mut buf = Vec::new();
    let encoder = JpegEncoder::new_with_quality(&mut buf, quality.clamp(1, 100));
    if let DynamicImage::ImageRgb8(rgb) = img {
        rgb.write_with_encoder(encoder)
            .map_err(|e| format!("Failed to encode JPEG: {}", e))?;
    } else {
        let rgb = img.to_rgb8();
        rgb.write_with_encoder(encoder)
            .map_err(|e| format!("Failed to encode JPEG: {}", e))?;
    }
    Ok(buf)
}

pub(crate) fn encode_png_bytes(img: &DynamicImage) -> Result<Vec<u8>, String> {
    let mut buf = Vec::new();
    let encoder = PngEncoder::new(&mut buf);
    img.write_with_encoder(encoder)
        .map_err(|e| format!("Failed to encode PNG: {}", e))?;
    Ok(buf)
}

pub(crate) fn encode_webp_bytes(img: &DynamicImage) -> Result<Vec<u8>, String> {
    let mut buf = Vec::new();
    let encoder = WebPEncoder::new_lossless(&mut buf);
    match img {
        DynamicImage::ImageRgb8(rgb) => rgb
            .write_with_encoder(encoder)
            .map_err(|e| format!("Failed to encode WebP: {}", e))?,
        DynamicImage::ImageRgba8(rgba) => rgba
            .write_with_encoder(encoder)
            .map_err(|e| format!("Failed to encode WebP: {}", e))?,
        _ if img.color().has_alpha() => {
            let rgba = img.to_rgba8();
            rgba.write_with_encoder(encoder)
                .map_err(|e| format!("Failed to encode WebP: {}", e))?;
        }
        _ => {
            let rgb = img.to_rgb8();
            rgb.write_with_encoder(encoder)
                .map_err(|e| format!("Failed to encode WebP: {}", e))?;
        }
    }
    Ok(buf)
}

pub(crate) fn encode_avif_bytes(img: &DynamicImage, quality: u8) -> Result<Vec<u8>, String> {
    let mut buf = Vec::new();
    // Speed 6 balances fast pure-Rust rav1e encoding with high perceptual quality.
    let encoder = AvifEncoder::new_with_speed_quality(&mut buf, 6, quality.clamp(1, 100));
    match img {
        DynamicImage::ImageRgb8(rgb) => rgb
            .write_with_encoder(encoder)
            .map_err(|e| format!("Failed to encode AVIF: {}", e))?,
        DynamicImage::ImageRgba8(rgba) => rgba
            .write_with_encoder(encoder)
            .map_err(|e| format!("Failed to encode AVIF: {}", e))?,
        _ if img.color().has_alpha() => {
            let rgba = img.to_rgba8();
            rgba.write_with_encoder(encoder)
                .map_err(|e| format!("Failed to encode AVIF: {}", e))?;
        }
        _ => {
            let rgb = img.to_rgb8();
            rgb.write_with_encoder(encoder)
                .map_err(|e| format!("Failed to encode AVIF: {}", e))?;
        }
    }
    Ok(buf)
}

pub fn encode_image_for_format(
    img: &DynamicImage,
    format: ExportFormat,
    quality: u8,
) -> Result<Vec<u8>, String> {
    match format {
        ExportFormat::Jpeg => encode_jpeg_bytes(img, quality.clamp(1, 100)),
        ExportFormat::Png => encode_png_bytes(img),
        ExportFormat::Webp => encode_webp_bytes(img),
        ExportFormat::Avif => encode_avif_bytes(img, quality.clamp(1, 100)),
        ExportFormat::Tiff16 => {
            let rgb16 = img.to_rgb16();
            let (w, h) = rgb16.dimensions();
            metadata_inject::encode_tiff16_bytes(rgb16.as_raw(), w, h, None, None, false)
        }
        ExportFormat::Tiff32f => {
            let (hdr_f32, _, w, h) = hdr_export::render_linear_rec2020_hdr_f32(
                img.clone(),
                &crate::models::EditSettings::default(),
            );
            hdr_export::encode_tiff32f_bytes(&hdr_f32, w, h)
        }
        ExportFormat::UltraHdrJpeg => {
            let (hdr_f32, sdr, w, h) = hdr_export::render_linear_rec2020_hdr_f32(
                img.clone(),
                &crate::models::EditSettings::default(),
            );
            hdr_export::encode_ultrahdr_jpeg_bytes(&hdr_f32, &sdr, w, h, quality.clamp(1, 100))
        }
        ExportFormat::HdrAvif => {
            let (hdr_f32, _, w, h) = hdr_export::render_linear_rec2020_hdr_f32(
                img.clone(),
                &crate::models::EditSettings::default(),
            );
            hdr_export::encode_hdr_avif_10bit_bytes(&hdr_f32, w, h, quality.clamp(1, 100))
        }
    }
}
