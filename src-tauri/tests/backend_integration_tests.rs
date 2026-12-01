use std::fs;
use std::io::{self, Cursor, Read, Seek, SeekFrom};
use std::path::Path;

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine;
use image::{DynamicImage, Rgb, RgbImage, Rgba, RgbaImage};
use sha2::{Digest, Sha256};
use tempfile::TempDir;

use darkknight_lib::commands::CatalogService;
use darkknight_lib::db::{parse_timestamp_epoch_seconds, shift_timestamp_by_seconds, CatalogDb};
use darkknight_lib::imaging::{
    apply_bw_mix, apply_camera_calibration, apply_camera_profile, apply_color_grading_3way,
    apply_dcp_dehaze_px, apply_dehaze, apply_denoise_in_place, apply_denoise_in_place_with_options,
    apply_edits_to_dynamic_image_u16, apply_edits_to_image, apply_edits_to_rgb,
    apply_edits_to_rgb16, apply_frame_border_u16, apply_frame_border_u8, apply_halation_f32,
    apply_halation_in_place, apply_halation_uniform_px, apply_hsl_adjustments, apply_lens_color_px,
    apply_lens_defringe_v2_px, apply_local_mask_adjustments, apply_lut3d_pixel,
    apply_output_sharpening_rgb16, apply_output_sharpening_rgb8, apply_split_toning,
    apply_spots_in_place, apply_texture_px, apply_tone_curve_channel, apply_watermark_in_place,
    border_mat_rgb, build_builtin_lut3d, build_calibration_matrix, build_exif_tiff_block,
    build_icc_profile, build_point_curve_luts, build_srgb_icc_profile, build_synthetic_cr3_fixture,
    build_synthetic_cr3_fixture_with_mdat, builtin_lens_profiles, cluster_dhashes,
    compute_border_padding, compute_dhash_image, compute_dhash_rgb8, convert_rgb16_color_space,
    convert_rgb8_color_space, convert_srgb_pixel_to_color_space, crc32_ieee, dcp_dehaze_radius_px,
    defringe_radius_px, denoise_radius_px, dhash_to_hex, encode_tiff16_bytes,
    encode_tiff16_bytes_with_color_space, evaluate_color_range_alpha,
    evaluate_luminance_range_alpha, evaluate_mask_alpha, evaluate_mask_alpha_with_aspect,
    evaluate_monotonic_spline, export_photo_file, extract_cr3_preview_jpeg,
    extract_cr3_thumbnail_jpeg, extract_exif, extract_exif_from_png_bytes,
    extract_exif_from_tiff_bytes, extract_exif_software, format_exif_mat_caption,
    format_export_filename, format_lens_specification, format_shutter_speed, hamming_distance,
    hsl_to_rgb, inject_jpeg_metadata, inject_jpeg_metadata_with_color_space, inject_png_metadata,
    inject_png_metadata_with_color_space, is_cr3_bytes, is_supported_extension, match_lens_profile,
    normalize_lens_name, output_sharpen_gain, parse_cr3_metadata_reader, parse_cube_lut,
    parse_exif_bytes, parse_exif_datetime_to_iso8601, parse_exif_software_bytes,
    parse_lens_profiles_json, plan_tiles, preview_cache_paths, render_contact_sheet_rgb,
    resolve_builtin_lens_profile, resolve_canon_lens_fallback, rgb_to_hsl, rgb_to_ycbcr,
    sample_lut3d_trilinear, serialize_cube_lut, similarity_pct_from_hamming,
    supported_format_for_path, texture_radii_px, thumbnail_cache_path, upscale_image_super_res,
    upscale_image_super_res_with_tiling, validate_onnx_bytes, validate_onnx_header, warp_lens_uv,
    ycbcr_to_rgb, zlib_store_compress, BUILTIN_LENS_PROFILES_JSON, BUILTIN_LUT_IDS,
    DEFAULT_MAX_HAMMING, DEFAULT_TILE_OVERLAP, DEFAULT_TILE_SIZE, DUPLICATE_HAMMING_THRESHOLD,
    SOFTWARE_TAG,
};
use darkknight_lib::migrations::CURRENT_SCHEMA_VERSION;
use darkknight_lib::models::{
    default_identity_curve, is_identity_curve, sanitize_curve_points, AutoStackResult,
    BatchEditUpdateItem, BatchExportOptions, BatchSyncEditsResult, BatchXmpExportResult,
    BrushStrokeSegment, BwMixAdjustments, CameraProfile, CatalogBackupResult, CatalogRestoreResult,
    CatalogScanReport, CollectionPhotosInput, CollectionRecord, ColorLabel, ColorLabelFilter,
    ContactSheetGrid, ContactSheetOptions, ContactSheetPaper, ContactSheetResult,
    ContactSheetTheme, CreateCollectionInput, CreateExportPresetInput, CreatePresetInput,
    CreateSmartCollectionInput, CreateSnapshotInput, CurvePoint, DuplicateGroup,
    DuplicateGroupKind, EditSettings, ExifData, ExportBorderOptions, ExportBorderStyle,
    ExportColorSpace, ExportFormat, ExportOptions, ExportPresetRecord, ExportWatermark, Flag,
    FlagFilter, HslAdjustments, HslBandValues, IptcMetadata, ListPhotosFilter, Lut3dSettings,
    MaskAdjustments, MaskIntersectConfig, MaskIntersectMode, MaskLayer, MaskType, OnnxModelInfo,
    OutputSharpenAmount, OutputSharpenTarget, OutputSharpeningOptions, PhotoMetadataPatch,
    PhotoRecord, PresetRecord, ShiftCaptureTimeInput, ShiftCaptureTimeResult, SmartCollectionRule,
    SmartMatchMode, SmartRuleField, SmartRuleOp, SnapshotRecord, SpotMode, SpotRemoval,
    StackOperationResult, SuperResOptions, SuperResResult, SuperResScale, SuperResolutionOptions,
    SuperResolutionResult, WatermarkPosition, MAX_BRUSH_STROKES, MAX_CURVE_POINTS, MAX_MASK_LAYERS,
    MAX_SPOTS,
};
use darkknight_lib::raw::{
    apply_matrix_3x3, compute_as_shot_kelvin, compute_cam_to_srgb_from_xyz_to_cam,
    compute_canon_eos_r50_cam_to_srgb, decode_raw_image, demosaic_u16_bayer_bilinear,
    demosaic_u16_bayer_mhc, is_canon_eos_r50_model, is_raw_extension, is_raw_path, linear_to_srgb,
    normalize_wb_coeffs, raw_format_for_path, read_raw_dimensions, recover_highlight_pixel,
    CANON_EOS_R50_COLOR_MATRIX_2_F64, IDENTITY_3X3,
};
use darkknight_lib::xmp::{parse_xmp_sidecar, serialize_xmp_sidecar};

fn sha256_file(path: &Path) -> String {
    let bytes = fs::read(path).expect("failed to read file for hashing");
    let mut hasher = Sha256::new();
    hasher.update(&bytes);
    format!("{:x}", hasher.finalize())
}

fn create_colorful_rgb_image(width: u32, height: u32) -> RgbImage {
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

fn create_alpha_rgba_image(width: u32, height: u32) -> RgbaImage {
    let mut img = RgbaImage::new(width, height);
    for y in 0..height {
        for x in 0..width {
            let alpha = if x < width / 2 { 255 } else { 128 };
            img.put_pixel(x, y, Rgba([180, 90, 50, alpha]));
        }
    }
    img
}

fn setup_service() -> (TempDir, CatalogService) {
    let tmp = TempDir::new().expect("failed to create tempdir");
    let db_path = tmp.path().join("catalog.db");
    let cache_dir = tmp.path().join("cache");
    let service = CatalogService::new(db_path, cache_dir).expect("failed to init CatalogService");
    (tmp, service)
}

fn average_luminance(img: &RgbImage) -> f64 {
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

#[test]
fn test_camelcase_json_serialization_and_edit_clamping() {
    let record = PhotoRecord {
        id: "uuid-1234".to_string(),
        file_path: "C:\\Photos\\DSC04210.jpg".to_string(),
        file_name: "DSC04210.jpg".to_string(),
        folder_path: "C:\\Photos".to_string(),
        width: 6000,
        height: 4000,
        file_size: 12_345_678,
        format: "jpeg".to_string(),
        captured_at: Some("2025-04-20T18:15:00Z".to_string()),
        imported_at: "2025-05-01T10:00:00Z".to_string(),
        rating: 4,
        flag: Flag::Pick,
        color_label: ColorLabel::Blue,
        exif: ExifData {
            camera_make: Some("Sony".to_string()),
            camera_model: Some("ILCE-7M4".to_string()),
            lens: Some("FE 35mm F1.4 GM".to_string()),
            iso: Some(400),
            shutter_speed: Some("1/250".to_string()),
            aperture: Some(2.8),
            focal_length: Some(35.0),
            as_shot_kelvin: None,
        },
        edits: EditSettings {
            temperature: 25.0,
            tint: -10.0,
            exposure: 1.25,
            contrast: 15.0,
            highlights: -30.0,
            shadows: 40.0,
            whites: 10.0,
            blacks: -5.0,
            vibrance: 20.0,
            saturation: -15.0,
            ..Default::default()
        },
        is_virtual_copy: false,
        parent_photo_id: None,
        copy_name: None,
        keywords: Vec::new(),
        iptc: None,
        stack_id: None,
        stack_order: 0,
    };

    let json_val = serde_json::to_value(&record).expect("serialize PhotoRecord");
    let obj = json_val
        .as_object()
        .expect("PhotoRecord should be JSON object");

    // Verify exact camelCase keys per Section 3.1
    for key in [
        "id",
        "filePath",
        "fileName",
        "folderPath",
        "width",
        "height",
        "fileSize",
        "format",
        "capturedAt",
        "importedAt",
        "rating",
        "flag",
        "colorLabel",
        "exif",
        "edits",
    ] {
        assert!(obj.contains_key(key), "Missing camelCase key '{}'", key);
    }
    assert_eq!(obj["flag"], "pick");
    assert_eq!(obj["colorLabel"], "blue");

    let exif_obj = obj["exif"].as_object().unwrap();
    for key in [
        "cameraMake",
        "cameraModel",
        "lens",
        "iso",
        "shutterSpeed",
        "aperture",
        "focalLength",
    ] {
        assert!(exif_obj.contains_key(key), "Missing EXIF key '{}'", key);
    }

    let edits_obj = obj["edits"].as_object().unwrap();
    for key in [
        "temperature",
        "tint",
        "exposure",
        "contrast",
        "highlights",
        "shadows",
        "whites",
        "blacks",
        "vibrance",
        "saturation",
    ] {
        assert!(
            edits_obj.contains_key(key),
            "Missing EditSettings key '{}'",
            key
        );
    }

    // Roundtrip deserialize
    let roundtrip: PhotoRecord = serde_json::from_value(json_val).expect("deserialize PhotoRecord");
    assert_eq!(roundtrip, record);

    // Verify clamping including NaN/Inf
    let wild = EditSettings {
        temperature: 250.0,
        tint: -999.0,
        exposure: 12.0,
        contrast: f64::NAN,
        highlights: f64::INFINITY,
        shadows: -120.0,
        whites: 105.0,
        blacks: -101.0,
        vibrance: 100.5,
        saturation: -200.0,
        ..Default::default()
    };
    let clamped = wild.clamped();
    assert_eq!(clamped.temperature, 100.0);
    assert_eq!(clamped.tint, -100.0);
    assert_eq!(clamped.exposure, 5.0);
    assert_eq!(clamped.contrast, 0.0);
    assert_eq!(clamped.highlights, 0.0);
    assert_eq!(clamped.shadows, -100.0);
    assert_eq!(clamped.whites, 100.0);
    assert_eq!(clamped.blacks, -100.0);
    assert_eq!(clamped.vibrance, 100.0);
    assert_eq!(clamped.saturation, -100.0);
}

#[test]
fn test_exif_helper_formatting() {
    assert_eq!(format_shutter_speed(1, 250), Some("1/250".to_string()));
    assert_eq!(format_shutter_speed(10, 2500), Some("1/250".to_string()));
    assert_eq!(format_shutter_speed(2, 1), Some("2s".to_string()));
    assert_eq!(format_shutter_speed(5, 2), Some("2.5s".to_string()));
    assert_eq!(format_shutter_speed(0, 100), None);
    assert_eq!(format_shutter_speed(1, 0), None);

    assert_eq!(
        parse_exif_datetime_to_iso8601("2025:06:15 14:30:22", None),
        Some("2025-06-15T14:30:22Z".to_string())
    );
    assert_eq!(
        parse_exif_datetime_to_iso8601("2025:06:15 14:30:22", Some("+02:00")),
        Some("2025-06-15T14:30:22+02:00".to_string())
    );
    assert_eq!(parse_exif_datetime_to_iso8601("invalid", None), None);
}

#[test]
fn test_import_folder_recursive_duplicates_and_unsupported() {
    let (_tmp, service) = setup_service();
    let media_dir = TempDir::new().expect("create media dir");
    let nested = media_dir.path().join("day1").join("sunset");
    fs::create_dir_all(&nested).unwrap();

    // Write valid JPEG, PNG, BMP
    let jpg_path = media_dir.path().join("alpine.jpg");
    DynamicImage::ImageRgb8(create_colorful_rgb_image(320, 200))
        .save(&jpg_path)
        .unwrap();

    let png_path = nested.join("portrait.png");
    DynamicImage::ImageRgba8(create_alpha_rgba_image(180, 270))
        .save(&png_path)
        .unwrap();

    let bmp_path = nested.join("studio.bmp");
    DynamicImage::ImageRgb8(create_colorful_rgb_image(120, 90))
        .save(&bmp_path)
        .unwrap();

    // Write unsupported & corrupt files
    fs::write(media_dir.path().join("notes.txt"), b"not an image").unwrap();
    fs::write(
        nested.join("corrupt.jpg"),
        b"definitely not valid jpeg bytes",
    )
    .unwrap();

    // First import
    let res1 = service
        .import_folder(media_dir.path().to_str().unwrap())
        .expect("import_folder should succeed");
    assert_eq!(res1.imported_count, 3);
    assert_eq!(res1.skipped_count, 2); // notes.txt + corrupt.jpg
    assert_eq!(res1.photos.len(), 3);

    let alpine = res1
        .photos
        .iter()
        .find(|p| p.file_name == "alpine.jpg")
        .expect("alpine.jpg imported");
    assert_eq!(alpine.width, 320);
    assert_eq!(alpine.height, 200);
    assert_eq!(alpine.format, "jpeg");
    assert!(alpine.file_size > 0);
    assert_eq!(alpine.rating, 0);
    assert_eq!(alpine.flag, Flag::None);
    assert_eq!(alpine.color_label, ColorLabel::None);
    assert_eq!(alpine.edits, EditSettings::default());

    let portrait = res1
        .photos
        .iter()
        .find(|p| p.file_name == "portrait.png")
        .expect("portrait.png imported");
    assert_eq!(portrait.width, 180);
    assert_eq!(portrait.height, 270);
    assert_eq!(portrait.format, "png");

    // Re-importing the exact same folder skips all duplicates cleanly
    let res2 = service
        .import_folder(media_dir.path().to_str().unwrap())
        .expect("second import_folder should succeed");
    assert_eq!(res2.imported_count, 0);
    assert_eq!(res2.skipped_count, 5); // 3 duplicates + notes.txt + corrupt.jpg
    assert!(res2.photos.is_empty());

    // Non-existent folder returns error
    let err = service.import_folder(media_dir.path().join("missing").to_str().unwrap());
    assert!(err.is_err());
}

#[test]
fn test_list_photos_filters_and_metadata_updates() {
    let (_tmp, service) = setup_service();
    let media_dir = TempDir::new().unwrap();

    for name in ["sunset_beach.jpg", "mountain_peak.png", "city_night.jpg"] {
        DynamicImage::ImageRgb8(create_colorful_rgb_image(100, 80))
            .save(media_dir.path().join(name))
            .unwrap();
    }

    let imported = service
        .import_folder(media_dir.path().to_str().unwrap())
        .unwrap();
    assert_eq!(imported.imported_count, 3);

    let find_id = |name: &str| -> String {
        imported
            .photos
            .iter()
            .find(|p| p.file_name == name)
            .unwrap()
            .id
            .clone()
    };

    let sunset_id = find_id("sunset_beach.jpg");
    let mountain_id = find_id("mountain_peak.png");
    let city_id = find_id("city_night.jpg");

    // Update metadata with out-of-range rating clamping
    let updated_sunset = service
        .update_photo_metadata(
            &sunset_id,
            PhotoMetadataPatch {
                rating: Some(99), // clamped to 5
                flag: Some(Flag::Pick),
                color_label: Some(ColorLabel::Red),
            },
        )
        .unwrap();
    assert_eq!(updated_sunset.rating, 5);
    assert_eq!(updated_sunset.flag, Flag::Pick);
    assert_eq!(updated_sunset.color_label, ColorLabel::Red);

    // Partial update preserves previous fields
    let updated_sunset_partial = service
        .update_photo_metadata(
            &sunset_id,
            PhotoMetadataPatch {
                rating: None,
                flag: None,
                color_label: Some(ColorLabel::Yellow),
            },
        )
        .unwrap();
    assert_eq!(updated_sunset_partial.rating, 5);
    assert_eq!(updated_sunset_partial.flag, Flag::Pick);
    assert_eq!(updated_sunset_partial.color_label, ColorLabel::Yellow);

    let updated_mountain = service
        .update_photo_metadata(
            &mountain_id,
            PhotoMetadataPatch {
                rating: Some(3),
                flag: Some(Flag::Reject),
                color_label: Some(ColorLabel::Blue),
            },
        )
        .unwrap();
    assert_eq!(updated_mountain.rating, 3);

    let updated_city = service
        .update_photo_metadata(
            &city_id,
            PhotoMetadataPatch {
                rating: Some(-4), // clamped to 0
                flag: Some(Flag::None),
                color_label: Some(ColorLabel::Red),
            },
        )
        .unwrap();
    assert_eq!(updated_city.rating, 0);

    // Filter: None -> all 3
    assert_eq!(service.list_photos(None).unwrap().len(), 3);

    // Filter: minRating >= 4 -> sunset only
    let high_rated = service
        .list_photos(Some(ListPhotosFilter {
            min_rating: Some(4),
            ..Default::default()
        }))
        .unwrap();
    assert_eq!(high_rated.len(), 1);
    assert_eq!(high_rated[0].id, sunset_id);

    // Filter: flag == Reject -> mountain only
    let rejected = service
        .list_photos(Some(ListPhotosFilter {
            flag: Some(FlagFilter::Reject),
            ..Default::default()
        }))
        .unwrap();
    assert_eq!(rejected.len(), 1);
    assert_eq!(rejected[0].id, mountain_id);

    // Filter: flag == All -> all 3
    let all_flags = service
        .list_photos(Some(ListPhotosFilter {
            flag: Some(FlagFilter::All),
            ..Default::default()
        }))
        .unwrap();
    assert_eq!(all_flags.len(), 3);

    // Filter: colorLabel == Red -> city only
    let red_labeled = service
        .list_photos(Some(ListPhotosFilter {
            color_label: Some(ColorLabelFilter::Red),
            ..Default::default()
        }))
        .unwrap();
    assert_eq!(red_labeled.len(), 1);
    assert_eq!(red_labeled[0].id, city_id);

    // Filter: searchQuery case-insensitive substring
    let search_res = service
        .list_photos(Some(ListPhotosFilter {
            search_query: Some("PEAK".to_string()),
            ..Default::default()
        }))
        .unwrap();
    assert_eq!(search_res.len(), 1);
    assert_eq!(search_res[0].id, mountain_id);

    // Combined filter: minRating >= 3 + flag Pick + color Yellow + search "sunset"
    let combined = service
        .list_photos(Some(ListPhotosFilter {
            min_rating: Some(3),
            flag: Some(FlagFilter::Pick),
            color_label: Some(ColorLabelFilter::Yellow),
            search_query: Some("sunset".to_string()),
            folder_path: None,
            collection_id: None,
            ..Default::default()
        }))
        .unwrap();
    assert_eq!(combined.len(), 1);
    assert_eq!(combined[0].id, sunset_id);
}

#[test]
fn test_update_and_reset_photo_edits() {
    let (_tmp, service) = setup_service();
    let media_dir = TempDir::new().unwrap();
    DynamicImage::ImageRgb8(create_colorful_rgb_image(120, 80))
        .save(media_dir.path().join("develop_test.jpg"))
        .unwrap();

    let photo = &service
        .import_folder(media_dir.path().to_str().unwrap())
        .unwrap()
        .photos[0];

    let edits = EditSettings {
        temperature: 45.0,
        tint: -12.0,
        exposure: 6.5, // should clamp to 5.0
        contrast: 30.0,
        highlights: -50.0,
        shadows: 35.0,
        whites: 15.0,
        blacks: -20.0,
        vibrance: 25.0,
        saturation: -150.0, // should clamp to -100.0
        ..Default::default()
    };

    let updated = service.update_photo_edits(&photo.id, edits).unwrap();
    assert_eq!(updated.edits.exposure, 5.0);
    assert_eq!(updated.edits.saturation, -100.0);
    assert_eq!(updated.edits.temperature, 45.0);

    // Verify persisted in SQLite
    let fetched = service.list_photos(None).unwrap();
    assert_eq!(fetched[0].edits, updated.edits);

    // Reset edits
    let reset = service.reset_photo_edits(&photo.id).unwrap();
    assert_eq!(reset.edits, EditSettings::default());
    let fetched_after_reset = service.list_photos(None).unwrap();
    assert_eq!(fetched_after_reset[0].edits, EditSettings::default());
}

#[test]
fn test_thumbnails_and_previews_dimensions_and_caching() {
    let (_tmp, service) = setup_service();
    let media_dir = TempDir::new().unwrap();

    // Large RGB landscape photo (2400x1600) to test downscaling for both thumb (400px) and preview (2048px)
    let large_path = media_dir.path().join("large_landscape.jpg");
    DynamicImage::ImageRgb8(create_colorful_rgb_image(2400, 1600))
        .save(&large_path)
        .unwrap();

    // Small RGBA photo with alpha (160x120) to verify no upscaling & PNG preview preservation
    let alpha_path = media_dir.path().join("small_alpha.png");
    DynamicImage::ImageRgba8(create_alpha_rgba_image(160, 120))
        .save(&alpha_path)
        .unwrap();

    let imported = service
        .import_folder(media_dir.path().to_str().unwrap())
        .unwrap();
    let large = imported
        .photos
        .iter()
        .find(|p| p.file_name == "large_landscape.jpg")
        .unwrap();
    let alpha = imported
        .photos
        .iter()
        .find(|p| p.file_name == "small_alpha.png")
        .unwrap();

    // Large thumbnail: max edge 400
    let thumb = service.get_photo_thumbnail(&large.id).unwrap();
    assert_eq!(thumb.photo_id, large.id);
    assert_eq!(thumb.mime_type, "image/jpeg");
    assert!(thumb.data_url.starts_with("data:image/jpeg;base64,"));
    assert_eq!(thumb.width.max(thumb.height), 400);
    assert_eq!(thumb.width, 400);
    assert!(thumb.height >= 266 && thumb.height <= 268);

    // Decode dataUrl to verify valid JPEG bytes
    let raw_b64 = thumb
        .data_url
        .strip_prefix("data:image/jpeg;base64,")
        .unwrap();
    let decoded_bytes = BASE64_STANDARD.decode(raw_b64).unwrap();
    let decoded_img = image::load_from_memory(&decoded_bytes).unwrap();
    assert_eq!(decoded_img.width(), thumb.width);
    assert_eq!(decoded_img.height(), thumb.height);

    // Cache file must exist on disk, and second call returns identical dimensions
    assert!(thumbnail_cache_path(service.cache_dir(), &large.id).is_file());
    let thumb_cached = service.get_photo_thumbnail(&large.id).unwrap();
    assert_eq!(thumb_cached.width, thumb.width);
    assert_eq!(thumb_cached.height, thumb.height);

    // Large preview: max edge 2048
    let preview = service.get_photo_preview(&large.id).unwrap();
    assert_eq!(preview.mime_type, "image/jpeg");
    assert!(preview.data_url.starts_with("data:image/jpeg;base64,"));
    assert_eq!(preview.width.max(preview.height), 2048);

    // Small alpha photo: no upscaling, preview uses PNG
    let alpha_thumb = service.get_photo_thumbnail(&alpha.id).unwrap();
    assert_eq!(alpha_thumb.width, 160);
    assert_eq!(alpha_thumb.height, 120);

    let alpha_preview = service.get_photo_preview(&alpha.id).unwrap();
    assert_eq!(alpha_preview.width, 160);
    assert_eq!(alpha_preview.height, 120);
    assert_eq!(alpha_preview.mime_type, "image/png");
    assert!(alpha_preview.data_url.starts_with("data:image/png;base64,"));
}

#[test]
fn test_pixel_pipeline_math_accuracy() {
    let default = EditSettings::default();
    let (r, g, b) = apply_edits_to_rgb(0.4, 0.6, 0.2, &default);
    assert!((r - 0.4).abs() < 1e-5);
    assert!((g - 0.6).abs() < 1e-5);
    assert!((b - 0.2).abs() < 1e-5);

    // Saturation -100 produces exact grayscale (R == G == B)
    let desat = EditSettings {
        saturation: -100.0,
        ..Default::default()
    };
    let (gr, gg, gb) = apply_edits_to_rgb(0.8, 0.3, 0.1, &desat);
    assert!((gr - gg).abs() < 1e-6);
    assert!((gg - gb).abs() < 1e-6);

    // Exposure +2.0 brightens midtone significantly
    let bright = EditSettings {
        exposure: 2.0,
        ..Default::default()
    };
    let (br, bg, bb) = apply_edits_to_rgb(0.3, 0.3, 0.3, &bright);
    assert!(br > 0.5);
    assert!(bg > 0.5);
    assert!(bb > 0.5);

    // Warm temperature boosts red and reduces blue
    let warm = EditSettings {
        temperature: 80.0,
        ..Default::default()
    };
    let (wr, _wg, wb) = apply_edits_to_rgb(0.5, 0.5, 0.5, &warm);
    assert!(wr > 0.55);
    assert!(wb < 0.45);
}

#[test]
fn test_export_photo_ac11_non_destructive_and_pixel_parity() {
    let (_tmp, service) = setup_service();
    let media_dir = TempDir::new().unwrap();
    let export_dir = TempDir::new().unwrap();

    let src_path = media_dir.path().join("vivid_original.png");
    let orig_img = create_colorful_rgb_image(480, 320);
    DynamicImage::ImageRgb8(orig_img.clone())
        .save(&src_path)
        .unwrap();

    let original_hash_before = sha256_file(&src_path);
    let original_lum = average_luminance(&orig_img);

    let photo = service
        .import_folder(media_dir.path().to_str().unwrap())
        .unwrap()
        .photos
        .remove(0);

    // 1. Apply Saturation = -100 and export full-res PNG -> verify pure grayscale (R == G == B)
    service
        .update_photo_edits(
            &photo.id,
            EditSettings {
                saturation: -100.0,
                ..Default::default()
            },
        )
        .unwrap();

    let png_out = export_dir.path().join("exported_bw.png");
    let png_res = service
        .export_photo(
            &photo.id,
            ExportOptions {
                format: ExportFormat::Png,
                quality: 90,
                output_path: png_out.to_string_lossy().to_string(),
                max_edge: None,
                watermark: None,
                include_exif: true,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .expect("PNG export should succeed");

    assert_eq!(png_res.photo_id, photo.id);
    assert_eq!(png_res.width, 480);
    assert_eq!(png_res.height, 320);
    assert_eq!(png_res.format, ExportFormat::Png);
    assert!(png_res.file_size > 0);
    assert!(png_out.is_file());

    let decoded_png = image::open(&png_out)
        .expect("decode exported PNG")
        .to_rgb8();
    assert_eq!(decoded_png.width(), 480);
    assert_eq!(decoded_png.height(), 320);
    for p in decoded_png.pixels() {
        assert_eq!(p[0], p[1], "Exported grayscale PNG must have R == G");
        assert_eq!(p[1], p[2], "Exported grayscale PNG must have G == B");
    }

    // 2. Apply Exposure = +2.0 and export full-res JPEG -> verify brighter luminance
    service
        .update_photo_edits(
            &photo.id,
            EditSettings {
                exposure: 2.0,
                ..Default::default()
            },
        )
        .unwrap();

    let jpg_out = export_dir.path().join("exported_bright.jpg");
    let jpg_res = service
        .export_photo(
            &photo.id,
            ExportOptions {
                format: ExportFormat::Jpeg,
                quality: 92,
                output_path: jpg_out.to_string_lossy().to_string(),
                max_edge: None,
                watermark: None,
                include_exif: true,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .expect("JPEG export should succeed");

    assert_eq!(jpg_res.width, 480);
    assert_eq!(jpg_res.height, 320);
    assert_eq!(jpg_res.format, ExportFormat::Jpeg);
    assert!(jpg_res.file_size > 0);

    let decoded_jpg = image::open(&jpg_out)
        .expect("decode exported JPEG")
        .to_rgb8();
    assert_eq!(decoded_jpg.width(), 480);
    assert_eq!(decoded_jpg.height(), 320);
    let bright_lum = average_luminance(&decoded_jpg);
    assert!(
        bright_lum > original_lum + 0.15,
        "Expected exposure +2.0 export luminance ({:.3}) to be significantly higher than original ({:.3})",
        bright_lum,
        original_lum
    );

    // 3. Attempting to export over the original source file must be rejected
    let overwrite_attempt = service.export_photo(
        &photo.id,
        ExportOptions {
            format: ExportFormat::Png,
            quality: 90,
            output_path: photo.file_path.clone(),
            max_edge: None,
            watermark: None,
            include_exif: true,
            output_sharpening: None,
            color_space: ExportColorSpace::Srgb,
            border: None,
        },
    );
    assert!(overwrite_attempt.is_err());

    // 4. Verify original source file SHA-256 hash is 100% untouched!
    let original_hash_after = sha256_file(&src_path);
    assert_eq!(
        original_hash_before, original_hash_after,
        "Original source photo bytes must NEVER be modified"
    );
}

#[test]
fn test_delete_photo_from_catalog_ac12_preserves_original_and_cleans_cache() {
    let (_tmp, service) = setup_service();
    let media_dir = TempDir::new().unwrap();

    let src_path = media_dir.path().join("keep_me_on_disk.jpg");
    DynamicImage::ImageRgb8(create_colorful_rgb_image(500, 350))
        .save(&src_path)
        .unwrap();
    let original_hash = sha256_file(&src_path);

    let photo = service
        .import_folder(media_dir.path().to_str().unwrap())
        .unwrap()
        .photos
        .remove(0);

    // Populate thumbnail & preview caches
    service.get_photo_thumbnail(&photo.id).unwrap();
    service.get_photo_preview(&photo.id).unwrap();

    let thumb_path = thumbnail_cache_path(service.cache_dir(), &photo.id);
    let (prev_jpg, prev_png) = preview_cache_paths(service.cache_dir(), &photo.id);
    assert!(thumb_path.is_file(), "thumbnail cache should exist");
    assert!(
        prev_jpg.is_file() || prev_png.is_file(),
        "preview cache should exist"
    );

    // Delete from catalog
    let deleted = service.delete_photo_from_catalog(&photo.id).unwrap();
    assert!(deleted);

    // Second delete returns false
    let deleted_again = service.delete_photo_from_catalog(&photo.id).unwrap();
    assert!(!deleted_again);

    // DB row removed
    assert!(service.list_photos(None).unwrap().is_empty());

    // Cache files cleaned up
    assert!(!thumb_path.exists(), "thumbnail cache should be removed");
    assert!(!prev_jpg.exists(), "jpeg preview cache should be removed");
    assert!(!prev_png.exists(), "png preview cache should be removed");

    // Original file MUST still exist and be 100% intact
    assert!(
        src_path.is_file(),
        "original file on disk must NEVER be deleted"
    );
    assert_eq!(sha256_file(&src_path), original_hash);
}

#[test]
fn test_sprint2_preset_and_snapshot_camelcase_serialization() {
    let preset = PresetRecord {
        id: "builtin-portra-warm".to_string(),
        name: "Portra Warm".to_string(),
        category: "Film".to_string(),
        is_builtin: true,
        edits: EditSettings {
            temperature: 16.0,
            exposure: 0.2,
            ..Default::default()
        },
        created_at: "2025-01-01T00:00:00Z".to_string(),
    };

    let preset_json = serde_json::to_value(&preset).expect("serialize PresetRecord");
    let preset_obj = preset_json.as_object().unwrap();
    for key in ["id", "name", "category", "isBuiltin", "edits", "createdAt"] {
        assert!(
            preset_obj.contains_key(key),
            "Missing camelCase key '{}' on PresetRecord",
            key
        );
    }
    assert_eq!(preset_obj["isBuiltin"], true);
    let preset_roundtrip: PresetRecord =
        serde_json::from_value(preset_json).expect("deserialize PresetRecord");
    assert_eq!(preset_roundtrip, preset);

    // Verify CreatePresetInput deserializes with optional category omitted
    let create_preset_json = serde_json::json!({
        "name": "My Look",
        "edits": {
            "temperature": 12,
            "tint": 0,
            "exposure": 0.5,
            "contrast": 10,
            "highlights": -20,
            "shadows": 15,
            "whites": 0,
            "blacks": 0,
            "vibrance": 10,
            "saturation": -5
        }
    });
    let parsed_preset_input: CreatePresetInput =
        serde_json::from_value(create_preset_json).expect("deserialize CreatePresetInput");
    assert_eq!(parsed_preset_input.name, "My Look");
    assert_eq!(parsed_preset_input.category, None);
    assert_eq!(parsed_preset_input.edits.exposure, 0.5);

    let snapshot = SnapshotRecord {
        id: "snap-uuid-1".to_string(),
        photo_id: "photo-uuid-1".to_string(),
        name: "Warm Sunset".to_string(),
        edits: EditSettings {
            temperature: 30.0,
            saturation: 15.0,
            ..Default::default()
        },
        created_at: "2025-06-01T12:00:00Z".to_string(),
    };

    let snap_json = serde_json::to_value(&snapshot).expect("serialize SnapshotRecord");
    let snap_obj = snap_json.as_object().unwrap();
    for key in ["id", "photoId", "name", "edits", "createdAt"] {
        assert!(
            snap_obj.contains_key(key),
            "Missing camelCase key '{}' on SnapshotRecord",
            key
        );
    }
    let snap_roundtrip: SnapshotRecord =
        serde_json::from_value(snap_json).expect("deserialize SnapshotRecord");
    assert_eq!(snap_roundtrip, snapshot);

    let create_snap_json = serde_json::json!({
        "photoId": "photo-uuid-1",
        "name": "Warm Cut",
        "edits": EditSettings::default()
    });
    let parsed_snap_input: CreateSnapshotInput =
        serde_json::from_value(create_snap_json).expect("deserialize CreateSnapshotInput");
    assert_eq!(parsed_snap_input.photo_id, "photo-uuid-1");
    assert_eq!(parsed_snap_input.name, "Warm Cut");
}

#[test]
fn test_sprint2_builtin_presets_seeding_and_idempotency() {
    let tmp = TempDir::new().unwrap();
    let db_path = tmp.path().join("catalog.db");
    let cache_dir = tmp.path().join("cache");

    let service1 = CatalogService::new(db_path.clone(), cache_dir.clone()).unwrap();
    let presets1 = service1.list_presets().unwrap();
    assert_eq!(presets1.len(), 8, "Should seed exactly 8 built-in presets");
    assert!(presets1.iter().all(|p| p.is_builtin));

    let expected_ids = [
        "builtin-portra-warm",
        "builtin-trix-mono",
        "builtin-velvia-vivid",
        "builtin-cine-teal-orange",
        "builtin-matte-film",
        "builtin-golden-hour",
        "builtin-moody-noir",
        "builtin-natural-clarity",
    ];
    for id in expected_ids {
        assert!(
            presets1.iter().any(|p| p.id == id),
            "Expected built-in preset '{}' to be seeded",
            id
        );
    }

    // Spot-check canonical EditSettings values from docs/sprints/sprint-02.md
    let portra = presets1
        .iter()
        .find(|p| p.id == "builtin-portra-warm")
        .unwrap();
    assert_eq!(portra.name, "Portra Warm");
    assert_eq!(portra.category, "Film");
    assert_eq!(portra.edits.temperature, 16.0);
    assert_eq!(portra.edits.tint, 4.0);
    assert_eq!(portra.edits.exposure, 0.20);
    assert_eq!(portra.edits.contrast, -10.0);
    assert_eq!(portra.edits.highlights, -25.0);
    assert_eq!(portra.edits.shadows, 28.0);
    assert_eq!(portra.edits.whites, -10.0);
    assert_eq!(portra.edits.blacks, 15.0);
    assert_eq!(portra.edits.vibrance, 12.0);
    assert_eq!(portra.edits.saturation, -8.0);

    let trix = presets1
        .iter()
        .find(|p| p.id == "builtin-trix-mono")
        .unwrap();
    assert_eq!(trix.name, "Tri-X Monochrome");
    assert_eq!(trix.category, "B&W");
    assert_eq!(trix.edits.contrast, 42.0);
    assert_eq!(trix.edits.saturation, -100.0);

    let noir = presets1
        .iter()
        .find(|p| p.id == "builtin-moody-noir")
        .unwrap();
    assert_eq!(noir.edits.exposure, -0.35);
    assert_eq!(noir.edits.contrast, 58.0);
    assert_eq!(noir.edits.blacks, -40.0);
    assert_eq!(noir.edits.saturation, -100.0);

    // Re-open CatalogService on the exact same DB file -> seeding must be idempotent
    drop(service1);
    let service2 = CatalogService::new(db_path, cache_dir).unwrap();
    let presets2 = service2.list_presets().unwrap();
    assert_eq!(presets2.len(), 8);
    assert_eq!(presets1, presets2);
}

#[test]
fn test_sprint2_custom_preset_crud_and_builtin_delete_guard() {
    let (_tmp, service) = setup_service();

    // Blank name rejected
    let blank_err = service.create_preset(CreatePresetInput {
        name: "   ".to_string(),
        category: None,
        edits: EditSettings::default(),
    });
    assert!(blank_err.is_err());

    // Create custom user preset with out-of-range edits and blank category
    let created = service
        .create_preset(CreatePresetInput {
            name: "  My Moody Look  ".to_string(),
            category: Some("   ".to_string()),
            edits: EditSettings {
                temperature: 250.0, // clamped to 100
                exposure: -9.0,     // clamped to -5.0
                contrast: 35.0,
                saturation: -40.0,
                ..Default::default()
            },
        })
        .expect("create_preset should succeed");

    assert!(!created.is_builtin);
    assert_eq!(created.name, "My Moody Look");
    assert_eq!(created.category, "User");
    assert_eq!(created.edits.temperature, 100.0);
    assert_eq!(created.edits.exposure, -5.0);
    assert_eq!(created.edits.contrast, 35.0);
    assert_eq!(created.edits.saturation, -40.0);

    // Total presets = 8 built-ins + 1 user preset
    let all = service.list_presets().unwrap();
    assert_eq!(all.len(), 9);
    assert!(all.iter().any(|p| p.id == created.id && !p.is_builtin));

    // Built-in preset MUST NOT be deletable
    let del_builtin = service.delete_preset("builtin-trix-mono");
    assert_eq!(
        del_builtin.unwrap_err(),
        "Cannot delete built-in preset".to_string()
    );
    assert_eq!(service.list_presets().unwrap().len(), 9);

    // Delete user preset cleanly
    assert!(service.delete_preset(&created.id).unwrap());
    assert!(!service.delete_preset(&created.id).unwrap()); // second delete -> false
    assert!(!service.delete_preset("non-existent-id").unwrap());
    assert_eq!(service.list_presets().unwrap().len(), 8);
}

#[test]
fn test_sprint2_snapshots_crud_and_cascade_delete() {
    let (_tmp, service) = setup_service();
    let media_dir = TempDir::new().unwrap();

    for name in ["photo_a.jpg", "photo_b.jpg"] {
        DynamicImage::ImageRgb8(create_colorful_rgb_image(120, 80))
            .save(media_dir.path().join(name))
            .unwrap();
    }

    let imported = service
        .import_folder(media_dir.path().to_str().unwrap())
        .unwrap();
    let photo_a = imported
        .photos
        .iter()
        .find(|p| p.file_name == "photo_a.jpg")
        .unwrap();
    let photo_b = imported
        .photos
        .iter()
        .find(|p| p.file_name == "photo_b.jpg")
        .unwrap();

    // Reject missing photo & blank name
    assert!(service
        .create_snapshot(CreateSnapshotInput {
            photo_id: "missing-photo-id".to_string(),
            name: "Cut 1".to_string(),
            edits: EditSettings::default(),
        })
        .is_err());

    assert!(service
        .create_snapshot(CreateSnapshotInput {
            photo_id: photo_a.id.clone(),
            name: "   ".to_string(),
            edits: EditSettings::default(),
        })
        .is_err());

    // Create 2 snapshots for photo A and 1 snapshot for photo B
    let snap_a1 = service
        .create_snapshot(CreateSnapshotInput {
            photo_id: photo_a.id.clone(),
            name: "Warm Sunset".to_string(),
            edits: EditSettings {
                temperature: 32.0,
                exposure: 7.0, // clamped to 5.0
                ..Default::default()
            },
        })
        .unwrap();
    assert_eq!(snap_a1.edits.exposure, 5.0);

    let snap_a2 = service
        .create_snapshot(CreateSnapshotInput {
            photo_id: photo_a.id.clone(),
            name: "High Contrast B&W".to_string(),
            edits: EditSettings {
                contrast: 55.0,
                saturation: -100.0,
                ..Default::default()
            },
        })
        .unwrap();

    let snap_b1 = service
        .create_snapshot(CreateSnapshotInput {
            photo_id: photo_b.id.clone(),
            name: "Photo B Cut".to_string(),
            edits: EditSettings {
                vibrance: 25.0,
                ..Default::default()
            },
        })
        .unwrap();

    // Scoped per photo & ordered newest first
    let list_a = service.list_snapshots(&photo_a.id).unwrap();
    assert_eq!(list_a.len(), 2);
    assert_eq!(list_a[0].id, snap_a2.id);
    assert_eq!(list_a[1].id, snap_a1.id);

    let list_b = service.list_snapshots(&photo_b.id).unwrap();
    assert_eq!(list_b.len(), 1);
    assert_eq!(list_b[0].id, snap_b1.id);

    // Delete individual snapshot
    assert!(service.delete_snapshot(&snap_a1.id).unwrap());
    assert!(!service.delete_snapshot(&snap_a1.id).unwrap());
    assert_eq!(service.list_snapshots(&photo_a.id).unwrap().len(), 1);

    // Deleting photo A from catalog MUST cascade delete its remaining snapshot(s)
    assert!(service.delete_photo_from_catalog(&photo_a.id).unwrap());
    assert!(
        service.list_snapshots(&photo_a.id).unwrap().is_empty(),
        "Snapshots for deleted photo must be removed via ON DELETE CASCADE"
    );

    // Photo B's snapshot remains completely intact
    let list_b_after = service.list_snapshots(&photo_b.id).unwrap();
    assert_eq!(list_b_after.len(), 1);
    assert_eq!(list_b_after[0].id, snap_b1.id);
}

#[test]
fn test_sprint3_ac31_legacy_edit_settings_deserialization_and_clamping() {
    // 1. Legacy Sprint 1/2 10-field JSON blob MUST deserialize cleanly to uncropped full-frame defaults
    let legacy_json = r#"{
        "temperature": 18.0,
        "tint": -4.0,
        "exposure": 0.75,
        "contrast": 22.0,
        "highlights": -30.0,
        "shadows": 25.0,
        "whites": 10.0,
        "blacks": -12.0,
        "vibrance": 15.0,
        "saturation": -5.0
    }"#;

    let parsed: EditSettings =
        serde_json::from_str(legacy_json).expect("legacy 10-field JSON must deserialize cleanly");

    assert_eq!(parsed.temperature, 18.0);
    assert_eq!(parsed.tint, -4.0);
    assert_eq!(parsed.exposure, 0.75);
    assert_eq!(parsed.contrast, 22.0);
    assert_eq!(parsed.highlights, -30.0);
    assert_eq!(parsed.shadows, 25.0);
    assert_eq!(parsed.whites, 10.0);
    assert_eq!(parsed.blacks, -12.0);
    assert_eq!(parsed.vibrance, 15.0);
    assert_eq!(parsed.saturation, -5.0);

    // Critical Sprint 3 default invariants (cropW == 1.0, cropH == 1.0!)
    assert_eq!(parsed.crop_x, 0.0);
    assert_eq!(parsed.crop_y, 0.0);
    assert_eq!(parsed.crop_w, 1.0);
    assert_eq!(parsed.crop_h, 1.0);
    assert_eq!(parsed.straighten, 0.0);
    assert_eq!(parsed.rotation, 0);
    assert!(!parsed.flip_h);
    assert!(!parsed.flip_v);
    assert_eq!(parsed.clarity, 0.0);
    assert_eq!(parsed.dehaze, 0.0);
    assert_eq!(parsed.vignette, 0.0);
    assert_eq!(parsed.curve_highlights, 0.0);
    assert_eq!(parsed.curve_lights, 0.0);
    assert_eq!(parsed.curve_darks, 0.0);
    assert_eq!(parsed.curve_shadows, 0.0);
    assert_eq!(parsed.hsl, HslAdjustments::default());
    assert!(parsed.hsl.is_identity());

    // 2. Verify camelCase serialization keys & full round-trip for Sprint 3 fields
    let mut full = EditSettings {
        crop_x: 0.1,
        crop_y: 0.2,
        crop_w: 0.6,
        crop_h: 0.5,
        straighten: -12.5,
        rotation: 90,
        flip_h: true,
        flip_v: false,
        clarity: 40.0,
        dehaze: 35.0,
        vignette: -55.0,
        curve_highlights: -20.0,
        curve_lights: 15.0,
        curve_darks: -10.0,
        curve_shadows: 25.0,
        ..Default::default()
    };
    full.hsl.red = HslBandValues {
        h: 12.0,
        s: -25.0,
        l: 8.0,
    };
    full.hsl.blue = HslBandValues {
        h: -18.0,
        s: -100.0,
        l: 30.0,
    };

    let serialized = serde_json::to_value(&full).expect("serialize Sprint 3 EditSettings");
    let obj = serialized.as_object().unwrap();
    for key in [
        "cropX",
        "cropY",
        "cropW",
        "cropH",
        "straighten",
        "rotation",
        "flipH",
        "flipV",
        "clarity",
        "dehaze",
        "vignette",
        "curveHighlights",
        "curveLights",
        "curveDarks",
        "curveShadows",
        "hsl",
    ] {
        assert!(
            obj.contains_key(key),
            "Missing Sprint 3 camelCase key '{}' on EditSettings",
            key
        );
    }

    let hsl_obj = obj["hsl"].as_object().unwrap();
    for band in [
        "red", "orange", "yellow", "green", "aqua", "blue", "purple", "magenta",
    ] {
        let band_obj = hsl_obj
            .get(band)
            .and_then(|v| v.as_object())
            .unwrap_or_else(|| panic!("Missing HSL band '{}'", band));
        assert!(band_obj.contains_key("h"));
        assert!(band_obj.contains_key("s"));
        assert!(band_obj.contains_key("l"));
    }

    let roundtrip: EditSettings =
        serde_json::from_value(serialized).expect("round-trip Sprint 3 EditSettings");
    assert_eq!(roundtrip, full);

    // 3. Verify Sprint 3 clamping & rotation normalization & NaN/Inf safety
    let mut wild = EditSettings {
        crop_x: 0.9,
        crop_y: -0.25,
        crop_w: 0.5,  // crop_x must clamp to 1.0 - 0.5 = 0.5
        crop_h: 0.01, // must clamp to >= 0.05
        straighten: 90.0,
        rotation: -90,
        clarity: 250.0,
        dehaze: f64::NAN,
        vignette: -180.0,
        curve_highlights: f64::INFINITY,
        curve_lights: 140.0,
        curve_darks: -140.0,
        curve_shadows: f64::NEG_INFINITY,
        ..Default::default()
    };
    wild.hsl.blue = HslBandValues {
        h: 999.0,
        s: -500.0,
        l: f64::NAN,
    };

    let clamped = wild.clamped();
    assert_eq!(clamped.crop_w, 0.5);
    assert_eq!(clamped.crop_h, 0.05);
    assert_eq!(clamped.crop_x, 0.5);
    assert_eq!(clamped.crop_y, 0.0);
    assert_eq!(clamped.straighten, 45.0);
    assert_eq!(clamped.rotation, 270);
    assert_eq!(clamped.clarity, 100.0);
    assert_eq!(clamped.dehaze, 0.0);
    assert_eq!(clamped.vignette, -100.0);
    assert_eq!(clamped.curve_highlights, 0.0);
    assert_eq!(clamped.curve_lights, 100.0);
    assert_eq!(clamped.curve_darks, -100.0);
    assert_eq!(clamped.curve_shadows, 0.0);
    assert_eq!(clamped.hsl.blue.h, 100.0);
    assert_eq!(clamped.hsl.blue.s, -100.0);
    assert_eq!(clamped.hsl.blue.l, 0.0);

    // NaN crop_w/crop_h fall back safely to 1.0 (full frame)
    let nan_crop = EditSettings {
        crop_w: f64::NAN,
        crop_h: f64::INFINITY,
        rotation: 450,
        ..Default::default()
    }
    .clamped();
    assert_eq!(nan_crop.crop_w, 1.0);
    assert_eq!(nan_crop.crop_h, 1.0);
    assert_eq!(nan_crop.rotation, 90);

    // is_identity / has_edits checks
    assert!(EditSettings::default().is_identity());
    assert!(!EditSettings::default().has_edits());
    assert!(EditSettings {
        flip_h: true,
        ..Default::default()
    }
    .has_edits());
    assert!(EditSettings {
        crop_w: 0.8,
        ..Default::default()
    }
    .has_edits());

    // 4. Verify legacy 10-field JSON stored directly in SQLite loads via CatalogService seamlessly
    let tmp = TempDir::new().unwrap();
    let db_path = tmp.path().join("catalog.db");
    let cache_dir = tmp.path().join("cache");
    let media_dir = TempDir::new().unwrap();
    let img_path = media_dir.path().join("legacy_row.png");
    DynamicImage::ImageRgb8(create_colorful_rgb_image(120, 80))
        .save(&img_path)
        .unwrap();

    let service = CatalogService::new(db_path.clone(), cache_dir.clone()).unwrap();
    let photo = service
        .import_folder(media_dir.path().to_str().unwrap())
        .unwrap()
        .photos
        .remove(0);
    drop(service);

    // Overwrite edits_json in SQLite with a raw Sprint 1/2 10-field JSON row
    let conn = rusqlite::Connection::open(&db_path).unwrap();
    conn.execute(
        "UPDATE photos SET edits_json = ?1 WHERE id = ?2",
        rusqlite::params![legacy_json, photo.id],
    )
    .unwrap();
    drop(conn);

    // Re-open CatalogService and verify the row loads with cropW == 1.0, cropH == 1.0
    let service2 = CatalogService::new(db_path, cache_dir).unwrap();
    let loaded = service2.list_photos(None).unwrap();
    assert_eq!(loaded.len(), 1);
    assert_eq!(loaded[0].edits.temperature, 18.0);
    assert_eq!(loaded[0].edits.crop_w, 1.0);
    assert_eq!(loaded[0].edits.crop_h, 1.0);
    assert_eq!(loaded[0].edits.crop_x, 0.0);
    assert_eq!(loaded[0].edits.crop_y, 0.0);
    assert_eq!(loaded[0].edits.rotation, 0);
    assert!(loaded[0].edits.hsl.is_identity());
}

#[test]
fn test_sprint3_ac32_export_geometry_crop_rotate_flip_straighten() {
    let (_tmp, service) = setup_service();
    let media_dir = TempDir::new().unwrap();
    let export_dir = TempDir::new().unwrap();

    // Create a 480x320 quadrant test image:
    // Top-left: Red, Top-right: Blue, Bottom-left: Green, Bottom-right: Yellow
    let mut quad = RgbImage::new(480, 320);
    for y in 0..320 {
        for x in 0..480 {
            let color = match (x < 240, y < 160) {
                (true, true) => Rgb([220, 30, 30]),    // Top-left: Red
                (false, true) => Rgb([30, 60, 220]),   // Top-right: Blue
                (true, false) => Rgb([30, 200, 50]),   // Bottom-left: Green
                (false, false) => Rgb([220, 200, 30]), // Bottom-right: Yellow
            };
            quad.put_pixel(x, y, color);
        }
    }
    let src_path = media_dir.path().join("quadrants.png");
    DynamicImage::ImageRgb8(quad).save(&src_path).unwrap();
    let src_hash_before = sha256_file(&src_path);

    let photo = service
        .import_folder(media_dir.path().to_str().unwrap())
        .unwrap()
        .photos
        .remove(0);

    // (a) Crop 0.5 x 0.5 -> half width (240) and half height (160)
    service
        .update_photo_edits(
            &photo.id,
            EditSettings {
                crop_x: 0.0,
                crop_y: 0.0,
                crop_w: 0.5,
                crop_h: 0.5,
                ..Default::default()
            },
        )
        .unwrap();
    let cropped_out = export_dir.path().join("cropped.png");
    let crop_res = service
        .export_photo(
            &photo.id,
            ExportOptions {
                format: ExportFormat::Png,
                quality: 90,
                output_path: cropped_out.to_string_lossy().to_string(),
                max_edge: None,
                watermark: None,
                include_exif: true,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .unwrap();
    assert_eq!(crop_res.width, 240);
    assert_eq!(crop_res.height, 160);
    let decoded_crop = image::open(&cropped_out).unwrap().to_rgb8();
    assert_eq!(decoded_crop.width(), 240);
    assert_eq!(decoded_crop.height(), 160);
    // Top-left quadrant is pure Red
    let center_px = decoded_crop.get_pixel(120, 80).0;
    assert!(center_px[0] > 200 && center_px[1] < 50 && center_px[2] < 50);

    // (b) Rotation 90° CW swaps exported width & height (480x320 -> 320x480)
    service
        .update_photo_edits(
            &photo.id,
            EditSettings {
                rotation: 90,
                ..Default::default()
            },
        )
        .unwrap();
    let rot_out = export_dir.path().join("rotated90.png");
    let rot_res = service
        .export_photo(
            &photo.id,
            ExportOptions {
                format: ExportFormat::Png,
                quality: 90,
                output_path: rot_out.to_string_lossy().to_string(),
                max_edge: None,
                watermark: None,
                include_exif: true,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .unwrap();
    assert_eq!(rot_res.width, 320);
    assert_eq!(rot_res.height, 480);
    let decoded_rot = image::open(&rot_out).unwrap().to_rgb8();
    assert_eq!(decoded_rot.width(), 320);
    assert_eq!(decoded_rot.height(), 480);
    // After 90° CW rotation, original top-left (Red) moves to top-right
    let rot_top_right = decoded_rot.get_pixel(240, 120).0;
    assert!(
        rot_top_right[0] > 200 && rot_top_right[1] < 50 && rot_top_right[2] < 50,
        "Expected Red at top-right after 90° CW rotation, got {:?}",
        rot_top_right
    );

    // Rotation 90° + Crop 0.5x0.5 -> 160x240
    service
        .update_photo_edits(
            &photo.id,
            EditSettings {
                rotation: 90,
                crop_x: 0.5,
                crop_y: 0.0,
                crop_w: 0.5,
                crop_h: 0.5,
                ..Default::default()
            },
        )
        .unwrap();
    let rot_crop_out = export_dir.path().join("rot_crop.png");
    let rot_crop_res = service
        .export_photo(
            &photo.id,
            ExportOptions {
                format: ExportFormat::Png,
                quality: 90,
                output_path: rot_crop_out.to_string_lossy().to_string(),
                max_edge: None,
                watermark: None,
                include_exif: true,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .unwrap();
    assert_eq!(rot_crop_res.width, 160);
    assert_eq!(rot_crop_res.height, 240);

    // Flip H swaps left (Red) and right (Blue)
    service
        .update_photo_edits(
            &photo.id,
            EditSettings {
                flip_h: true,
                ..Default::default()
            },
        )
        .unwrap();
    let flip_out = export_dir.path().join("flip_h.png");
    service
        .export_photo(
            &photo.id,
            ExportOptions {
                format: ExportFormat::Png,
                quality: 90,
                output_path: flip_out.to_string_lossy().to_string(),
                max_edge: None,
                watermark: None,
                include_exif: true,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .unwrap();
    let decoded_flip = image::open(&flip_out).unwrap().to_rgb8();
    let left_px = decoded_flip.get_pixel(60, 40).0;
    let right_px = decoded_flip.get_pixel(420, 40).0;
    assert!(
        left_px[2] > 200 && left_px[0] < 50,
        "Expected Blue on left after Flip H"
    );
    assert!(
        right_px[0] > 200 && right_px[2] < 50,
        "Expected Red on right after Flip H"
    );

    // Straighten +15° on a bright uniform image produces zero black corners (inscribed auto-zoom)
    let bright_solid = RgbImage::from_pixel(240, 160, Rgb([190, 180, 170]));
    let straightened = apply_edits_to_image(
        &DynamicImage::ImageRgb8(bright_solid),
        &EditSettings {
            straighten: 15.0,
            ..Default::default()
        },
    )
    .to_rgb8();
    assert_eq!(straightened.width(), 240);
    assert_eq!(straightened.height(), 160);
    for (cx, cy) in [(0, 0), (239, 0), (0, 159), (239, 159)] {
        let px = straightened.get_pixel(cx, cy).0;
        assert!(
            px[0] >= 185 && px[1] >= 175 && px[2] >= 165,
            "Straighten corner ({}, {}) must not have black wedge, got {:?}",
            cx,
            cy,
            px
        );
    }

    // Source file bytes remain 100% immutable
    assert_eq!(sha256_file(&src_path), src_hash_before);
}

#[test]
fn test_sprint3_ac32_export_hsl_vignette_curve_clarity_dehaze() {
    let (_tmp, service) = setup_service();
    let media_dir = TempDir::new().unwrap();
    let export_dir = TempDir::new().unwrap();

    // Unit-check RGB <-> HSL round-trip
    for (r, g, b) in [
        (0.9, 0.1, 0.1),
        (0.1, 0.8, 0.2),
        (0.1, 0.2, 0.9),
        (0.5, 0.5, 0.5),
    ] {
        let (h, s, l) = rgb_to_hsl(r, g, b);
        let (rr, gg, bb) = hsl_to_rgb(h, s, l);
        assert!((rr - r).abs() < 1e-4);
        assert!((gg - g).abs() < 1e-4);
        assert!((bb - b).abs() < 1e-4);
    }

    // (c) HSL: hsl.blue.s = -100 desaturates blue half while leaving red half vibrant
    let mut split_rb = RgbImage::new(200, 100);
    for y in 0..100 {
        for x in 0..200 {
            if x < 100 {
                split_rb.put_pixel(x, y, Rgb([220, 30, 30])); // Red
            } else {
                split_rb.put_pixel(x, y, Rgb([30, 30, 220])); // Pure Blue (H = 240°)
            }
        }
    }
    let rb_path = media_dir.path().join("red_blue.png");
    DynamicImage::ImageRgb8(split_rb).save(&rb_path).unwrap();
    let rb_hash_before = sha256_file(&rb_path);

    let rb_photo = service
        .import_folder(media_dir.path().to_str().unwrap())
        .unwrap()
        .photos
        .remove(0);

    let mut hsl_edits = EditSettings::default();
    hsl_edits.hsl.blue.s = -100.0;
    service.update_photo_edits(&rb_photo.id, hsl_edits).unwrap();

    let hsl_out = export_dir.path().join("hsl_blue_desat.png");
    service
        .export_photo(
            &rb_photo.id,
            ExportOptions {
                format: ExportFormat::Png,
                quality: 95,
                output_path: hsl_out.to_string_lossy().to_string(),
                max_edge: None,
                watermark: None,
                include_exif: true,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .unwrap();
    let decoded_hsl = image::open(&hsl_out).unwrap().to_rgb8();
    let red_px = decoded_hsl.get_pixel(50, 50).0;
    let blue_px = decoded_hsl.get_pixel(150, 50).0;

    // Red pixel remains untouched and vibrant
    assert!(
        red_px[0] > 210 && red_px[1] < 40 && red_px[2] < 40,
        "Red half should stay vibrant, got {:?}",
        red_px
    );
    // Blue pixel becomes completely desaturated grayscale (R == G == B)
    assert!(
        (blue_px[0] as i32 - blue_px[1] as i32).abs() <= 1
            && (blue_px[1] as i32 - blue_px[2] as i32).abs() <= 1,
        "Blue half should be desaturated grayscale, got {:?}",
        blue_px
    );

    // Neutral gray remains unshifted even with extreme HSL luminance shift
    let mut lum_hsl = HslAdjustments::default();
    lum_hsl.blue.l = 100.0;
    lum_hsl.red.l = -100.0;
    let (gr, gg, gb) = apply_hsl_adjustments(0.5, 0.5, 0.5, &lum_hsl);
    assert!((gr - 0.5).abs() < 1e-5 && (gg - 0.5).abs() < 1e-5 && (gb - 0.5).abs() < 1e-5);

    // (d) Post-Crop Vignette: vignette = -100 darkens corners relative to center
    let gray_path = media_dir.path().join("uniform_gray.png");
    DynamicImage::ImageRgb8(RgbImage::from_pixel(240, 160, Rgb([160, 160, 160])))
        .save(&gray_path)
        .unwrap();
    let gray_hash_before = sha256_file(&gray_path);
    let gray_photo = service
        .import_folder(media_dir.path().to_str().unwrap())
        .unwrap()
        .photos
        .remove(0);

    service
        .update_photo_edits(
            &gray_photo.id,
            EditSettings {
                crop_x: 0.25,
                crop_y: 0.25,
                crop_w: 0.5,
                crop_h: 0.5,
                vignette: -100.0,
                ..Default::default()
            },
        )
        .unwrap();
    let vig_out = export_dir.path().join("vignette_post_crop.png");
    let vig_res = service
        .export_photo(
            &gray_photo.id,
            ExportOptions {
                format: ExportFormat::Png,
                quality: 95,
                output_path: vig_out.to_string_lossy().to_string(),
                max_edge: None,
                watermark: None,
                include_exif: true,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .unwrap();
    assert_eq!(vig_res.width, 120);
    assert_eq!(vig_res.height, 80);
    let decoded_vig = image::open(&vig_out).unwrap().to_rgb8();
    let center_vig = decoded_vig.get_pixel(60, 40).0[0];
    let tl_vig = decoded_vig.get_pixel(0, 0).0[0];
    let br_vig = decoded_vig.get_pixel(119, 79).0[0];
    assert!(
        (center_vig as i32 - 160).abs() <= 2,
        "Post-crop vignette center should stay ~160, got {}",
        center_vig
    );
    assert!(
        (center_vig as i32 - tl_vig as i32) > 80 && (center_vig as i32 - br_vig as i32) > 80,
        "Post-crop vignette corners ({}, {}) must be significantly darker than center ({})",
        tl_vig,
        br_vig,
        center_vig
    );

    // (e) Parametric Tone Curve: curveHighlights = -100 lowers bright tones without moving 0.0 / 1.0 endpoints
    let curve_edits = EditSettings {
        curve_highlights: -100.0,
        ..Default::default()
    };
    assert_eq!(apply_tone_curve_channel(0.0, &curve_edits), 0.0);
    assert_eq!(apply_tone_curve_channel(1.0, &curve_edits), 1.0);
    let hi_mapped = apply_tone_curve_channel(0.85, &curve_edits);
    assert!(
        hi_mapped < 0.78,
        "curveHighlights = -100 should clearly lower 0.85 highlight, got {}",
        hi_mapped
    );

    // Verify curveHighlights = -100 on exported PNG with black, bright (217), and white bands
    let mut ramp = RgbImage::new(90, 30);
    for y in 0..30 {
        for x in 0..90 {
            let v = if x < 30 {
                0
            } else if x < 60 {
                217 // ~0.85
            } else {
                255
            };
            ramp.put_pixel(x, y, Rgb([v, v, v]));
        }
    }
    let ramp_path = media_dir.path().join("tone_ramp.png");
    DynamicImage::ImageRgb8(ramp).save(&ramp_path).unwrap();
    let ramp_hash_before = sha256_file(&ramp_path);
    let ramp_photo = service
        .import_folder(media_dir.path().to_str().unwrap())
        .unwrap()
        .photos
        .remove(0);

    service
        .update_photo_edits(&ramp_photo.id, curve_edits)
        .unwrap();
    let curve_out = export_dir.path().join("curve_highlights.png");
    service
        .export_photo(
            &ramp_photo.id,
            ExportOptions {
                format: ExportFormat::Png,
                quality: 95,
                output_path: curve_out.to_string_lossy().to_string(),
                max_edge: None,
                watermark: None,
                include_exif: true,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .unwrap();
    let decoded_curve = image::open(&curve_out).unwrap().to_rgb8();
    assert_eq!(
        decoded_curve.get_pixel(15, 15).0[0],
        0,
        "Black endpoint must remain anchored at 0"
    );
    assert_eq!(
        decoded_curve.get_pixel(75, 15).0[0],
        255,
        "White endpoint must remain anchored at 255"
    );
    let bright_after = decoded_curve.get_pixel(45, 15).0[0];
    assert!(
        bright_after < 200,
        "Bright tone (217) must drop significantly with curveHighlights=-100, got {}",
        bright_after
    );

    // Clarity +100 increases local contrast across a midtone edge; Dehaze +80 alters hazy pixel
    let mut stripe = RgbImage::new(40, 40);
    for y in 0..40 {
        for x in 0..40 {
            let v = if x < 20 { 110 } else { 145 };
            stripe.put_pixel(x, y, Rgb([v, v, v]));
        }
    }
    let clarified = apply_edits_to_image(
        &DynamicImage::ImageRgb8(stripe),
        &EditSettings {
            clarity: 100.0,
            ..Default::default()
        },
    )
    .to_rgb8();
    let dark_edge = clarified.get_pixel(19, 20).0[0];
    let light_edge = clarified.get_pixel(20, 20).0[0];
    assert!(
        (light_edge as i32 - dark_edge as i32) > (145 - 110),
        "Clarity +100 should increase edge contrast: left={} right={}",
        dark_edge,
        light_edge
    );

    let (dh_r, _dh_g, dh_b) = apply_edits_to_rgb(
        0.55,
        0.50,
        0.48,
        &EditSettings {
            dehaze: 80.0,
            ..Default::default()
        },
    );
    assert!(
        (dh_r - 0.55).abs() > 0.01 || (dh_b - 0.48).abs() > 0.01,
        "Dehaze +80 must alter hazy midtone pixel"
    );

    // All original source files remain 100% immutable (SHA-256 verified)
    assert_eq!(sha256_file(&rb_path), rb_hash_before);
    assert_eq!(sha256_file(&gray_path), gray_hash_before);
    assert_eq!(sha256_file(&ramp_path), ramp_hash_before);
}

#[test]
fn test_sprint4_ac41_raw_extensions_bayer_demosaic_and_error_handling() {
    // 1. Supported RAW extensions (case-insensitive)
    for (file, expected_fmt) in [
        ("IMG_001.dng", "dng"),
        ("IMG_002.DNG", "dng"),
        ("DSC_100.cr2", "cr2"),
        ("DSC_101.NEF", "nef"),
        ("A7M4_01.arw", "arw"),
        ("XT5_001.RAF", "raf"),
        ("OM1_001.orf", "orf"),
        ("S5II_01.rw2", "rw2"),
    ] {
        let p = Path::new(file);
        assert!(is_raw_path(p), "Expected '{}' to be detected as RAW", file);
        assert_eq!(supported_format_for_path(p), Some(expected_fmt));
    }
    assert!(!is_raw_path(Path::new("photo.jpg")));
    assert!(!is_raw_path(Path::new("notes.txt")));

    // 2. sRGB transfer curve & WB normalization math
    assert_eq!(linear_to_srgb(0.0), 0.0);
    assert!((linear_to_srgb(0.002) - 12.92 * 0.002).abs() < 1e-6);
    assert!((linear_to_srgb(0.18) - 0.461356).abs() < 0.002);
    assert!((linear_to_srgb(1.0) - 1.0).abs() < 1e-6);
    assert_eq!(linear_to_srgb(-0.5), 0.0);
    assert_eq!(linear_to_srgb(f32::NAN), 0.0);

    let wb = normalize_wb_coeffs([2.0, 1.0, 1.5, 1.0]);
    assert!((wb[0] - 2.0).abs() < 1e-6);
    assert!((wb[1] - 1.0).abs() < 1e-6);
    assert!((wb[2] - 1.5).abs() < 1e-6);
    assert_eq!(
        normalize_wb_coeffs([0.0, 0.0, 0.0, 0.0]),
        [1.0, 1.0, 1.0, 1.0]
    );

    // 3. Synthetic 14-bit RGGB Bayer CFA demosaicing (uniform mid-gray scene)
    let w = 16usize;
    let h = 16usize;
    let black = [512_u16; 4];
    let white = [16383_u16; 4];
    // Raw level corresponding to ~0.25 linear (sRGB ~0.537 -> ~137/255)
    let mid_raw = 512 + ((16383 - 512) / 4);
    let gray_cfa = vec![mid_raw; w * h];
    let gray_rgb =
        demosaic_u16_bayer_bilinear(&gray_cfa, w, h, "RGGB", black, white, [1.0, 1.0, 1.0, 1.0])
            .expect("uniform gray RGGB demosaic should succeed");
    assert_eq!(gray_rgb.width(), w as u32);
    assert_eq!(gray_rgb.height(), h as u32);
    let center = gray_rgb.get_pixel(8, 8).0;
    assert!(
        (center[0] as i32 - 137).abs() <= 2
            && (center[1] as i32 - 137).abs() <= 2
            && (center[2] as i32 - 137).abs() <= 2,
        "Expected sRGB ~137 neutral gray after linear_to_srgb(0.25), got {:?}",
        center
    );

    // 4. Synthetic RGGB pure-red scene (only R sites illuminated)
    let mut red_cfa = vec![512_u16; w * h];
    for y in 0..h {
        for x in 0..w {
            if y % 2 == 0 && x % 2 == 0 {
                red_cfa[y * w + x] = 16383; // R site at full saturation
            }
        }
    }
    let red_rgb =
        demosaic_u16_bayer_bilinear(&red_cfa, w, h, "RGGB", black, white, [1.0, 1.0, 1.0, 1.0])
            .expect("pure red RGGB demosaic should succeed");
    for y in 2..(h - 2) {
        for x in 2..(w - 2) {
            let px = red_rgb.get_pixel(x as u32, y as u32).0;
            assert!(
                px[0] >= 250 && px[1] <= 5 && px[2] <= 5,
                "Expected pure red at ({}, {}), got {:?}",
                x,
                y,
                px
            );
        }
    }

    // 5. Synthetic BGGR pure-blue scene (only B sites at even,even illuminated)
    let mut blue_cfa = vec![512_u16; w * h];
    for y in 0..h {
        for x in 0..w {
            if y % 2 == 0 && x % 2 == 0 {
                blue_cfa[y * w + x] = 16383; // B site in BGGR
            }
        }
    }
    let blue_rgb =
        demosaic_u16_bayer_bilinear(&blue_cfa, w, h, "BGGR", black, white, [1.0, 1.0, 1.0, 1.0])
            .expect("pure blue BGGR demosaic should succeed");
    let b_px = blue_rgb.get_pixel(7, 7).0;
    assert!(
        b_px[2] >= 250 && b_px[0] <= 5 && b_px[1] <= 5,
        "Expected pure blue in BGGR demosaic, got {:?}",
        b_px
    );

    // 6. Graceful error handling on corrupted / malformed RAW files (zero panics!)
    let tmp_dir = TempDir::new().unwrap();
    let corrupt_dng = tmp_dir.path().join("corrupted.dng");
    fs::write(&corrupt_dng, b"NOT A VALID DNG OR TIFF HEADER 0123456789").unwrap();
    assert!(decode_raw_image(&corrupt_dng).is_err());
    assert!(read_raw_dimensions(&corrupt_dng).is_err());

    let truncated_cr2 = tmp_dir.path().join("truncated.cr2");
    fs::write(&truncated_cr2, b"II*\x00\x08\x00\x00\x00").unwrap();
    assert!(decode_raw_image(&truncated_cr2).is_err());

    // Importing a folder with corrupted RAW files + a valid PNG must succeed and skip bad RAWs cleanly
    let valid_png = tmp_dir.path().join("valid_frame.png");
    DynamicImage::ImageRgb8(create_colorful_rgb_image(120, 90))
        .save(&valid_png)
        .unwrap();

    let (_svc_tmp, service) = setup_service();
    let imported = service
        .import_folder(tmp_dir.path().to_str().unwrap())
        .expect("import_folder must skip corrupted RAWs without panicking");
    assert_eq!(imported.imported_count, 1);
    assert_eq!(imported.skipped_count, 2);
    assert_eq!(imported.photos[0].file_name, "valid_frame.png");
}

#[test]
fn test_sprint4_ac42_virtual_copies_migration_and_collections() {
    let tmp = TempDir::new().unwrap();
    let db_path = tmp.path().join("legacy_catalog.db");
    let cache_dir = tmp.path().join("cache");
    let media_dir = TempDir::new().unwrap();

    let master_path = media_dir.path().join("studio_portrait.png");
    DynamicImage::ImageRgb8(create_colorful_rgb_image(300, 200))
        .save(&master_path)
        .unwrap();
    let master_hash_before = sha256_file(&master_path);

    let second_path = media_dir.path().join("landscape_wide.jpg");
    DynamicImage::ImageRgb8(create_colorful_rgb_image(300, 200))
        .save(&second_path)
        .unwrap();

    // 1. Simulate a legacy Sprint 1-3 SQLite database with inline `file_path TEXT NOT NULL UNIQUE`
    //    and a pre-existing photo + snapshot referencing it.
    let norm_master_path = darkknight_lib::imaging::normalize_path(&master_path);
    let norm_folder_path = darkknight_lib::imaging::normalize_path(media_dir.path());
    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "
            PRAGMA foreign_keys = ON;
            CREATE TABLE photos (
                id TEXT PRIMARY KEY NOT NULL,
                file_path TEXT NOT NULL UNIQUE,
                file_name TEXT NOT NULL,
                folder_path TEXT NOT NULL,
                width INTEGER NOT NULL,
                height INTEGER NOT NULL,
                file_size INTEGER NOT NULL,
                format TEXT NOT NULL,
                captured_at TEXT,
                imported_at TEXT NOT NULL,
                rating INTEGER NOT NULL DEFAULT 0,
                flag TEXT NOT NULL DEFAULT 'none',
                color_label TEXT NOT NULL DEFAULT 'none',
                exif_json TEXT NOT NULL,
                edits_json TEXT NOT NULL
            );
            CREATE UNIQUE INDEX idx_photos_file_path ON photos(file_path);
            CREATE TABLE snapshots (
                id TEXT PRIMARY KEY NOT NULL,
                photo_id TEXT NOT NULL,
                name TEXT NOT NULL,
                edits_json TEXT NOT NULL,
                created_at TEXT NOT NULL,
                FOREIGN KEY(photo_id) REFERENCES photos(id) ON DELETE CASCADE
            );
            ",
        )
        .unwrap();

        conn.execute(
            "INSERT INTO photos (
                id, file_path, file_name, folder_path,
                width, height, file_size, format,
                captured_at, imported_at,
                rating, flag, color_label, exif_json, edits_json
            ) VALUES (?1, ?2, 'studio_portrait.png', ?3, 300, 200, 1024, 'png',
                      '2026-06-01T12:00:00Z', '2026-06-01T12:05:00Z',
                      3, 'pick', 'blue', '{}', '{\"exposure\": 0.5}')",
            rusqlite::params!["legacy-master-1", norm_master_path, norm_folder_path],
        )
        .unwrap();

        conn.execute(
            "INSERT INTO snapshots (id, photo_id, name, edits_json, created_at)
             VALUES ('snap-legacy-1', 'legacy-master-1', 'Initial Look', '{\"exposure\": 0.5}', '2026-06-01T12:06:00Z')",
            [],
        )
        .unwrap();
    }

    // Open migrated DB via CatalogService (and re-open a second time to verify idempotency)
    {
        let _svc_first = CatalogService::new(db_path.clone(), cache_dir.clone())
            .expect("first open should migrate legacy schema cleanly");
    }
    let service = CatalogService::new(db_path.clone(), cache_dir.clone())
        .expect("second open must be idempotent");

    // Legacy photo & snapshot survived intact
    let initial_photos = service.list_photos(None).unwrap();
    assert_eq!(initial_photos.len(), 1);
    assert_eq!(initial_photos[0].id, "legacy-master-1");
    assert!(!initial_photos[0].is_virtual_copy);
    assert_eq!(initial_photos[0].parent_photo_id, None);
    assert_eq!(initial_photos[0].copy_name, None);
    assert_eq!(initial_photos[0].edits.exposure, 0.5);
    let legacy_snaps = service.list_snapshots("legacy-master-1").unwrap();
    assert_eq!(legacy_snaps.len(), 1);
    assert_eq!(legacy_snaps[0].id, "snap-legacy-1");

    // Re-importing media_dir deduplicates legacy-master-1 via master-only partial unique index
    // and only imports landscape_wide.jpg!
    let reimport = service
        .import_folder(media_dir.path().to_str().unwrap())
        .unwrap();
    assert_eq!(reimport.imported_count, 1);
    assert_eq!(reimport.skipped_count, 1);
    let second_photo = reimport.photos[0].clone();

    // 2. Virtual Copies: create Copy 1 from master, Copy 2 from Copy 1 (resolving root master!), and named copy
    let vc1 = service
        .create_virtual_copy("legacy-master-1", None)
        .expect("create_virtual_copy should allow same file_path");
    assert_ne!(vc1.id, "legacy-master-1");
    assert_eq!(vc1.file_path, initial_photos[0].file_path);
    assert!(vc1.is_virtual_copy);
    assert_eq!(vc1.parent_photo_id.as_deref(), Some("legacy-master-1"));
    assert_eq!(vc1.copy_name.as_deref(), Some("Copy 1"));
    assert_eq!(vc1.edits.exposure, 0.5); // Cloned source edits
    assert_eq!(vc1.rating, 3);

    // Copying a virtual copy resolves parentPhotoId to the root master and auto-increments Copy 2
    let vc2 = service
        .create_virtual_copy(&vc1.id, None)
        .expect("copying a virtual copy should succeed");
    assert_eq!(vc2.parent_photo_id.as_deref(), Some("legacy-master-1"));
    assert_eq!(vc2.copy_name.as_deref(), Some("Copy 2"));

    // Custom copy name
    let vc3 = service
        .create_virtual_copy("legacy-master-1", Some("  B&W Print  ".to_string()))
        .expect("named virtual copy should succeed");
    assert_eq!(vc3.copy_name.as_deref(), Some("B&W Print"));

    // Verify camelCase serialization of Virtual Copy fields
    let vc1_json = serde_json::to_value(&vc1).unwrap();
    assert_eq!(vc1_json["isVirtualCopy"], true);
    assert_eq!(vc1_json["parentPhotoId"], "legacy-master-1");
    assert_eq!(vc1_json["copyName"], "Copy 1");

    // Independent edits & rating on Virtual Copy leave master 100% untouched
    service
        .update_photo_edits(
            &vc1.id,
            EditSettings {
                saturation: -100.0,
                contrast: 40.0,
                ..Default::default()
            },
        )
        .unwrap();
    service
        .update_photo_metadata(
            &vc1.id,
            PhotoMetadataPatch {
                rating: Some(5),
                flag: Some(Flag::Reject),
                color_label: Some(ColorLabel::Purple),
            },
        )
        .unwrap();

    let all_after_vc = service.list_photos(None).unwrap();
    let master_now = all_after_vc
        .iter()
        .find(|p| p.id == "legacy-master-1")
        .unwrap();
    let vc1_now = all_after_vc.iter().find(|p| p.id == vc1.id).unwrap();
    assert_eq!(master_now.edits.exposure, 0.5);
    assert_eq!(master_now.edits.saturation, 0.0);
    assert_eq!(master_now.rating, 3);
    assert_eq!(master_now.flag, Flag::Pick);
    assert_eq!(vc1_now.edits.saturation, -100.0);
    assert_eq!(vc1_now.rating, 5);
    assert_eq!(vc1_now.flag, Flag::Reject);

    // Deleting a virtual copy preserves the master photo AND source file on disk
    assert!(service.delete_photo_from_catalog(&vc2.id).unwrap());
    let after_del_vc = service.list_photos(None).unwrap();
    assert!(after_del_vc.iter().any(|p| p.id == "legacy-master-1"));
    assert!(!after_del_vc.iter().any(|p| p.id == vc2.id));
    assert_eq!(sha256_file(&master_path), master_hash_before);

    // 3. Collections CRUD & filtering
    assert!(service
        .create_collection(CreateCollectionInput {
            name: "   ".to_string()
        })
        .is_err());

    let col_portfolio = service
        .create_collection(CreateCollectionInput {
            name: "Portfolio Selects".to_string(),
        })
        .unwrap();
    assert_eq!(col_portfolio.name, "Portfolio Selects");
    assert_eq!(col_portfolio.photo_count, 0);

    let col_client = service
        .create_collection(CreateCollectionInput {
            name: "Client Delivery".to_string(),
        })
        .unwrap();

    // camelCase serialization check on CollectionRecord
    let col_json = serde_json::to_value(&col_portfolio).unwrap();
    for key in ["id", "name", "photoCount", "createdAt"] {
        assert!(
            col_json.as_object().unwrap().contains_key(key),
            "Missing camelCase key '{}' on CollectionRecord",
            key
        );
    }
    let _roundtrip: CollectionRecord = serde_json::from_value(col_json).unwrap();

    // Ordered by name ASC ("Client Delivery" before "Portfolio Selects")
    let listed_cols = service.list_collections().unwrap();
    assert_eq!(listed_cols.len(), 2);
    assert_eq!(listed_cols[0].name, "Client Delivery");
    assert_eq!(listed_cols[1].name, "Portfolio Selects");

    // Add master + virtual copy + second photo (with duplicate ID to test INSERT OR IGNORE)
    let updated_col = service
        .add_to_collection(CollectionPhotosInput {
            collection_id: col_portfolio.id.clone(),
            photo_ids: vec![
                "legacy-master-1".to_string(),
                vc1.id.clone(),
                vc1.id.clone(),
                second_photo.id.clone(),
            ],
        })
        .unwrap();
    assert_eq!(updated_col.photo_count, 3);

    // Filter list_photos by collectionId
    let col_photos = service
        .list_photos(Some(ListPhotosFilter {
            collection_id: Some(col_portfolio.id.clone()),
            ..Default::default()
        }))
        .unwrap();
    assert_eq!(col_photos.len(), 3);
    assert!(!col_photos.iter().any(|p| p.id == vc3.id));

    // Remove one photo from collection
    let after_remove = service
        .remove_from_collection(CollectionPhotosInput {
            collection_id: col_portfolio.id.clone(),
            photo_ids: vec![second_photo.id.clone()],
        })
        .unwrap();
    assert_eq!(after_remove.photo_count, 2);

    // Delete collection MUST NOT delete any photos from catalog!
    let total_photos_before_del_col = service.list_photos(None).unwrap().len();
    assert!(service.delete_collection(&col_portfolio.id).unwrap());
    assert!(!service.delete_collection(&col_portfolio.id).unwrap());
    assert_eq!(
        service.list_photos(None).unwrap().len(),
        total_photos_before_del_col
    );
    assert_eq!(service.list_collections().unwrap().len(), 1);
    assert_eq!(service.list_collections().unwrap()[0].id, col_client.id);
}

#[test]
fn test_sprint4_ac43_batch_export_templates_resize_webp_and_color_grading() {
    // 1. Legacy EditSettings & PhotoRecord JSON backward compatibility + Sprint 4 clamping
    let legacy_edits: EditSettings = serde_json::from_str(r#"{"exposure": 1.0}"#).unwrap();
    assert_eq!(legacy_edits.split_highlight_hue, 0.0);
    assert_eq!(legacy_edits.split_highlight_sat, 0.0);
    assert_eq!(legacy_edits.split_shadow_hue, 0.0);
    assert_eq!(legacy_edits.split_shadow_sat, 0.0);
    assert_eq!(legacy_edits.split_balance, 0.0);
    assert_eq!(legacy_edits.sharpness, 0.0);
    assert_eq!(legacy_edits.grain_amount, 0.0);

    let wild_s4 = EditSettings {
        split_highlight_hue: 500.0,
        split_highlight_sat: 150.0,
        split_shadow_hue: -20.0,
        split_shadow_sat: f64::NAN,
        split_balance: -250.0,
        sharpness: 180.0,
        grain_amount: -10.0,
        ..Default::default()
    }
    .clamped();
    assert_eq!(wild_s4.split_highlight_hue, 360.0);
    assert_eq!(wild_s4.split_highlight_sat, 100.0);
    assert_eq!(wild_s4.split_shadow_hue, 0.0);
    assert_eq!(wild_s4.split_shadow_sat, 0.0);
    assert_eq!(wild_s4.split_balance, -100.0);
    assert_eq!(wild_s4.sharpness, 100.0);
    assert_eq!(wild_s4.grain_amount, 0.0);

    // 2. Split Toning math verification (warm highlights @ 40°, cool shadows @ 220°)
    let grading = EditSettings {
        split_highlight_hue: 40.0,
        split_highlight_sat: 85.0,
        split_shadow_hue: 220.0,
        split_shadow_sat: 85.0,
        split_balance: 0.0,
        ..Default::default()
    };
    let (hi_r, _hi_g, hi_b) = apply_split_toning(0.85, 0.85, 0.85, &grading);
    assert!(
        hi_r > hi_b + 0.05,
        "Warm highlight split toning must shift bright neutral warmer: r={:.3}, b={:.3}",
        hi_r,
        hi_b
    );
    let (sh_r, _sh_g, sh_b) = apply_split_toning(0.18, 0.18, 0.18, &grading);
    assert!(
        sh_b > sh_r + 0.02,
        "Cool shadow split toning must shift dark neutral cooler: r={:.3}, b={:.3}",
        sh_r,
        sh_b
    );

    // 3. Sharpness (unsharp mask) increases contrast across a step edge
    let mut edge_img = RgbImage::new(24, 24);
    for y in 0..24 {
        for x in 0..24 {
            let v = if x < 12 { 100 } else { 150 };
            edge_img.put_pixel(x, y, Rgb([v, v, v]));
        }
    }
    let sharpened = apply_edits_to_image(
        &DynamicImage::ImageRgb8(edge_img),
        &EditSettings {
            sharpness: 80.0,
            ..Default::default()
        },
    )
    .to_rgb8();
    let left_edge = sharpened.get_pixel(11, 12).0[0];
    let right_edge = sharpened.get_pixel(12, 12).0[0];
    assert!(
        (right_edge as i32 - left_edge as i32) > (150 - 100),
        "Sharpness +80 must increase local edge contrast: left={} right={}",
        left_edge,
        right_edge
    );

    // 4. Deterministic Film Grain alters uniform midtone gray reproducibly
    let uniform_gray = DynamicImage::ImageRgb8(RgbImage::from_pixel(32, 32, Rgb([128, 128, 128])));
    let grain_edits = EditSettings {
        grain_amount: 90.0,
        ..Default::default()
    };
    let grained_1 = apply_edits_to_image(&uniform_gray, &grain_edits).to_rgb8();
    let grained_2 = apply_edits_to_image(&uniform_gray, &grain_edits).to_rgb8();
    assert_eq!(
        grained_1.as_raw(),
        grained_2.as_raw(),
        "Film grain must be 100% deterministic"
    );
    let altered_pixels = grained_1
        .pixels()
        .filter(|p| (p[0] as i32 - 128).abs() >= 3)
        .count();
    assert!(
        altered_pixels > 400,
        "Film grain 90 must visibly alter midtone pixels (altered={})",
        altered_pixels
    );

    // 5. Filename template formatting
    assert_eq!(
        format_export_filename(
            "{date}_{seq}_{original}",
            "golden_hour.jpg",
            Some("2026-11-30T17:45:00Z"),
            "2026-12-01T00:00:00Z",
            1,
            ExportFormat::Webp,
        ),
        "20261130_001_golden_hour.webp"
    );
    assert_eq!(
        format_export_filename(
            "{original}_edited",
            "DSC04210.dng",
            None,
            "2026-11-30T10:00:00Z",
            7,
            ExportFormat::Jpeg,
        ),
        "DSC04210_edited.jpg"
    );
    assert_eq!(
        format_export_filename(
            "DarkKnight_{seq}",
            "any.png",
            None,
            "2026-11-30T10:00:00Z",
            12,
            ExportFormat::Png,
        ),
        "DarkKnight_012.png"
    );

    // 6. Full Batch Export integration test (WebP + maxEdge resize + no upscaling + templates + Virtual Copy + SHA-256)
    let (_tmp, service) = setup_service();
    let media_dir = TempDir::new().unwrap();
    let export_webp_dir = TempDir::new().unwrap();
    let export_jpeg_dir = TempDir::new().unwrap();

    let large_path = media_dir.path().join("golden_hour.png");
    DynamicImage::ImageRgb8(create_colorful_rgb_image(480, 320))
        .save(&large_path)
        .unwrap();
    let small_path = media_dir.path().join("tiny_card.png");
    DynamicImage::ImageRgb8(create_colorful_rgb_image(120, 80))
        .save(&small_path)
        .unwrap();

    let large_hash = sha256_file(&large_path);
    let small_hash = sha256_file(&small_path);

    let imported = service
        .import_folder(media_dir.path().to_str().unwrap())
        .unwrap();
    let large = imported
        .photos
        .iter()
        .find(|p| p.file_name == "golden_hour.png")
        .unwrap()
        .clone();
    let small = imported
        .photos
        .iter()
        .find(|p| p.file_name == "tiny_card.png")
        .unwrap()
        .clone();

    // Create a virtual copy of large with Split Toning + Grain edits
    let vc = service
        .create_virtual_copy(&large.id, Some("Warm Grain".to_string()))
        .unwrap();
    service
        .update_photo_edits(
            &vc.id,
            EditSettings {
                split_highlight_hue: 40.0,
                split_highlight_sat: 85.0,
                split_shadow_hue: 220.0,
                split_shadow_sat: 85.0,
                grain_amount: 60.0,
                ..Default::default()
            },
        )
        .unwrap();

    // Batch export 3 photos to WebP with maxEdge = 200 and template "{date}_{seq}_{original}"
    let batch_res = service
        .export_batch(BatchExportOptions {
            photo_ids: vec![large.id.clone(), vc.id.clone(), small.id.clone()],
            output_dir: export_webp_dir.path().to_string_lossy().to_string(),
            format: ExportFormat::Webp,
            quality: 90,
            max_edge: Some(200),
            naming_template: "{date}_{seq}_{original}".to_string(),
            watermark: None,
            include_exif: true,
            output_sharpening: None,
            color_space: ExportColorSpace::Srgb,
            border: None,
        })
        .expect("WebP batch export should succeed");

    assert_eq!(batch_res.total_count, 3);
    assert_eq!(batch_res.succeeded_count, 3);
    assert_eq!(batch_res.failed_count, 0);
    assert_eq!(batch_res.items.len(), 3);

    // Verify camelCase serialization of BatchExportResult
    let batch_json = serde_json::to_value(&batch_res).unwrap();
    for key in [
        "totalCount",
        "succeededCount",
        "failedCount",
        "outputDir",
        "items",
    ] {
        assert!(batch_json.as_object().unwrap().contains_key(key));
    }

    // Large photo resized to longest edge 200 (200x133)
    let item0 = &batch_res.items[0];
    assert!(item0.success);
    assert!(item0.file_name.ends_with("_001_golden_hour.webp"));
    assert_eq!(item0.width.max(item0.height), 200);
    assert!(item0.file_size > 0);
    let dec0 = image::open(&item0.output_path).expect("decode exported WebP 0");
    assert_eq!(dec0.width(), item0.width);
    assert_eq!(dec0.height(), item0.height);

    // Virtual copy exported with distinct sequence number and visibly different pixels from unedited master
    let item1 = &batch_res.items[1];
    assert!(item1.success);
    assert!(item1.file_name.ends_with("_002_golden_hour.webp"));
    let dec1 = image::open(&item1.output_path).expect("decode exported WebP 1");
    assert_ne!(
        dec0.to_rgb8().as_raw(),
        dec1.to_rgb8().as_raw(),
        "Virtual copy with Split Toning + Grain must export different pixels than unedited master"
    );

    // Small 120x80 photo must NOT be upscaled to 200
    let item2 = &batch_res.items[2];
    assert!(item2.success);
    assert!(item2.file_name.ends_with("_003_tiny_card.webp"));
    assert_eq!(item2.width, 120);
    assert_eq!(item2.height, 80);

    // Batch export master + virtual copy using "{original}_edited" (collision deduplication) + missing ID
    let jpeg_batch = service
        .export_batch(BatchExportOptions {
            photo_ids: vec![large.id.clone(), vc.id.clone(), "missing-id".to_string()],
            output_dir: export_jpeg_dir.path().to_string_lossy().to_string(),
            format: ExportFormat::Jpeg,
            quality: 88,
            max_edge: None,
            naming_template: "{original}_edited".to_string(),
            watermark: None,
            include_exif: true,
            output_sharpening: None,
            color_space: ExportColorSpace::Srgb,
            border: None,
        })
        .expect("JPEG batch export should return partial summary");
    assert_eq!(jpeg_batch.total_count, 3);
    assert_eq!(jpeg_batch.succeeded_count, 2);
    assert_eq!(jpeg_batch.failed_count, 1);
    assert_eq!(jpeg_batch.items[0].file_name, "golden_hour_edited.jpg");
    assert_eq!(jpeg_batch.items[1].file_name, "golden_hour_edited_2.jpg");
    assert!(!jpeg_batch.items[2].success);
    assert!(jpeg_batch.items[2].error.is_some());

    // Original source files remain 100% immutable (SHA-256 verified)
    assert_eq!(sha256_file(&large_path), large_hash);
    assert_eq!(sha256_file(&small_path), small_hash);
}

fn region_mean_luma_255(img: &RgbImage, x0: u32, y0: u32, x1: u32, y1: u32) -> f64 {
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

#[test]
fn test_sprint5_ac51_mask_schema_backward_compat_and_clamping() {
    // 1. Legacy Sprint 1-4 EditSettings JSON (no `masks` key) deserializes cleanly to masks: []
    let legacy_json = r#"{
        "temperature": 12.0,
        "tint": -5.0,
        "exposure": 0.75,
        "contrast": 10.0,
        "highlights": -20.0,
        "shadows": 15.0,
        "whites": 0.0,
        "blacks": 0.0,
        "vibrance": 8.0,
        "saturation": 4.0,
        "splitHighlightHue": 35.0,
        "splitHighlightSat": 40.0,
        "sharpness": 25.0,
        "grainAmount": 10.0
    }"#;
    let decoded_legacy: EditSettings =
        serde_json::from_str(legacy_json).expect("legacy Sprint 1-4 JSON must deserialize");
    assert!(decoded_legacy.masks.is_empty());
    assert_eq!(decoded_legacy.exposure, 0.75);
    assert_eq!(decoded_legacy.sharpness, 25.0);
    assert!(!decoded_legacy.has_mask_edits());

    // 2. Populated MaskLayer camelCase + `"type"` serialization round-trip for all 3 MaskType variants
    let linear_mask = MaskLayer {
        id: "mask-linear-1".to_string(),
        name: "Linear Gradient 1".to_string(),
        mask_type: MaskType::Linear,
        enabled: true,
        inverted: false,
        feather: 50.0,
        start_x: 0.5,
        start_y: 0.15,
        end_x: 0.5,
        end_y: 0.65,
        center_x: 0.5,
        center_y: 0.5,
        radius_x: 0.3,
        radius_y: 0.3,
        luma_min: 0.55,
        luma_max: 1.0,
        color_hue: 210.0,
        color_sat_min: 0.15,
        color_range: 30.0,
        color_feather: 40.0,
        brush_strokes: Vec::new(),
        intersect: MaskIntersectConfig::default(),
        adjustments: MaskAdjustments {
            exposure: -1.5,
            contrast: 20.0,
            highlights: -30.0,
            shadows: 15.0,
            temperature: 12.0,
            tint: -4.0,
            saturation: 18.0,
            clarity: 25.0,
            sharpness: 35.0,
        },
    };
    let radial_mask = MaskLayer {
        id: "mask-radial-1".to_string(),
        name: "Radial Gradient 1".to_string(),
        mask_type: MaskType::Radial,
        inverted: true,
        feather: 60.0,
        ..Default::default()
    };
    let luma_mask = MaskLayer {
        id: "mask-luma-1".to_string(),
        name: "Luminance Range 1".to_string(),
        mask_type: MaskType::Luminance,
        feather: 30.0,
        luma_min: 0.6,
        luma_max: 0.95,
        ..Default::default()
    };

    let linear_val = serde_json::to_value(&linear_mask).unwrap();
    let linear_obj = linear_val.as_object().unwrap();
    for key in [
        "id",
        "name",
        "type",
        "enabled",
        "inverted",
        "feather",
        "startX",
        "startY",
        "endX",
        "endY",
        "centerX",
        "centerY",
        "radiusX",
        "radiusY",
        "lumaMin",
        "lumaMax",
        "colorHue",
        "colorSatMin",
        "colorRange",
        "colorFeather",
        "adjustments",
    ] {
        assert!(
            linear_obj.contains_key(key),
            "Missing camelCase MaskLayer key '{}'",
            key
        );
    }
    assert_eq!(linear_obj["type"], "linear");
    assert_eq!(
        serde_json::to_value(&radial_mask).unwrap()["type"],
        "radial"
    );
    assert_eq!(
        serde_json::to_value(&luma_mask).unwrap()["type"],
        "luminance"
    );

    let adj_obj = linear_obj["adjustments"].as_object().unwrap();
    for key in [
        "exposure",
        "contrast",
        "highlights",
        "shadows",
        "temperature",
        "tint",
        "saturation",
        "clarity",
        "sharpness",
    ] {
        assert!(
            adj_obj.contains_key(key),
            "Missing MaskAdjustments key '{}'",
            key
        );
    }

    let roundtrip: MaskLayer = serde_json::from_value(linear_val).unwrap();
    assert_eq!(roundtrip, linear_mask);

    // 3. Clamping coordinates, adjustments (including NaN/Inf), and MAX_MASK_LAYERS = 8 cap
    let wild_mask = MaskLayer {
        id: "wild".to_string(),
        name: "Wild".to_string(),
        mask_type: MaskType::Radial,
        enabled: true,
        inverted: false,
        feather: 250.0,
        start_x: -0.5,
        start_y: 1.8,
        end_x: f64::NAN,
        end_y: f64::INFINITY,
        center_x: 2.0,
        center_y: -1.0,
        radius_x: 0.001,
        radius_y: 5.0,
        luma_min: 0.8,
        luma_max: 0.3, // below luma_min -> clamped to luma_min (0.8)
        color_hue: 450.0,
        color_sat_min: -0.5,
        color_range: 2.0,
        color_feather: f64::NAN,
        brush_strokes: Vec::new(),
        intersect: MaskIntersectConfig::default(),
        adjustments: MaskAdjustments {
            exposure: 9.0,
            contrast: -250.0,
            highlights: f64::NAN,
            shadows: 140.0,
            temperature: -180.0,
            tint: 180.0,
            saturation: f64::NEG_INFINITY,
            clarity: 200.0,
            sharpness: -15.0,
        },
    };
    let mut ten_masks = vec![wild_mask];
    for idx in 1..10 {
        ten_masks.push(MaskLayer {
            id: format!("extra-{}", idx),
            ..Default::default()
        });
    }
    let edits_wild = EditSettings {
        masks: ten_masks,
        ..Default::default()
    };
    assert!(edits_wild.has_edits());
    assert!(edits_wild.has_mask_edits());

    let clamped = edits_wild.clamped();
    assert_eq!(clamped.masks.len(), MAX_MASK_LAYERS);
    let cm = &clamped.masks[0];
    assert_eq!(cm.feather, 100.0);
    assert_eq!(cm.start_x, 0.0);
    assert_eq!(cm.start_y, 1.0);
    assert_eq!(cm.end_x, 0.50);
    assert_eq!(cm.end_y, 0.65);
    assert_eq!(cm.center_x, 1.0);
    assert_eq!(cm.center_y, 0.0);
    assert_eq!(cm.radius_x, 0.02);
    assert_eq!(cm.radius_y, 1.5);
    assert_eq!(cm.luma_min, 0.8);
    assert_eq!(cm.luma_max, 0.8);
    assert_eq!(cm.color_hue, 360.0);
    assert_eq!(cm.color_sat_min, 0.0);
    assert_eq!(cm.color_range, 5.0);
    assert_eq!(cm.color_feather, 40.0);
    assert_eq!(cm.adjustments.exposure, 4.0);
    assert_eq!(cm.adjustments.contrast, -100.0);
    assert_eq!(cm.adjustments.highlights, 0.0);
    assert_eq!(cm.adjustments.shadows, 100.0);
    assert_eq!(cm.adjustments.temperature, -100.0);
    assert_eq!(cm.adjustments.tint, 100.0);
    assert_eq!(cm.adjustments.saturation, 0.0);
    assert_eq!(cm.adjustments.clarity, 100.0);
    assert_eq!(cm.adjustments.sharpness, 0.0);

    // 4. SQLite persistence & reset_photo_edits clears masks
    let (_tmp, service) = setup_service();
    let media_dir = TempDir::new().unwrap();
    DynamicImage::ImageRgb8(create_colorful_rgb_image(80, 60))
        .save(media_dir.path().join("mask_persist.png"))
        .unwrap();
    let photo = service
        .import_folder(media_dir.path().to_str().unwrap())
        .unwrap()
        .photos
        .remove(0);

    let saved = service
        .update_photo_edits(
            &photo.id,
            EditSettings {
                masks: vec![linear_mask.clone(), radial_mask.clone()],
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(saved.edits.masks.len(), 2);
    assert_eq!(saved.edits.masks[0], linear_mask);
    assert_eq!(saved.edits.masks[1], radial_mask);

    let listed = service.list_photos(None).unwrap();
    assert_eq!(listed[0].edits.masks.len(), 2);
    assert_eq!(listed[0].edits.masks[0].mask_type, MaskType::Linear);

    let reset = service.reset_photo_edits(&photo.id).unwrap();
    assert!(reset.edits.masks.is_empty());
    assert!(reset.edits.is_identity());
}

#[test]
fn test_sprint5_ac52_full_res_local_mask_export_parity_and_immutability() {
    let (_tmp, service) = setup_service();
    let media_dir = TempDir::new().unwrap();
    let export_dir = TempDir::new().unwrap();

    // Uniform mid-gray 200x200 image for clean Linear & Radial measurements
    let uniform_path = media_dir.path().join("uniform_midgray.png");
    let uniform_img = RgbImage::from_pixel(200, 200, Rgb([150, 150, 150]));
    DynamicImage::ImageRgb8(uniform_img)
        .save(&uniform_path)
        .unwrap();
    let uniform_hash_before = sha256_file(&uniform_path);

    // Split bright (left: 220) / dark (right: 45) 200x200 image for Luminance Range test
    let split_path = media_dir.path().join("luma_split.png");
    let mut split_img = RgbImage::new(200, 200);
    for y in 0..200 {
        for x in 0..200 {
            let v = if x < 100 { 220 } else { 45 };
            split_img.put_pixel(x, y, Rgb([v, v, v]));
        }
    }
    DynamicImage::ImageRgb8(split_img)
        .save(&split_path)
        .unwrap();
    let split_hash_before = sha256_file(&split_path);

    let imported = service
        .import_folder(media_dir.path().to_str().unwrap())
        .unwrap();
    let uniform_photo = imported
        .photos
        .iter()
        .find(|p| p.file_name == "uniform_midgray.png")
        .unwrap()
        .clone();
    let split_photo = imported
        .photos
        .iter()
        .find(|p| p.file_name == "luma_split.png")
        .unwrap()
        .clone();

    // --- (a1) Linear Gradient darkening top quarter (AC-5.2 verbatim) ---
    let linear_darken = MaskLayer {
        id: "lin-dark".to_string(),
        name: "Sky Burn".to_string(),
        mask_type: MaskType::Linear,
        enabled: true,
        inverted: false,
        start_x: 0.5,
        start_y: 0.15,
        end_x: 0.5,
        end_y: 0.65,
        adjustments: MaskAdjustments {
            exposure: -2.5,
            ..Default::default()
        },
        ..Default::default()
    };
    service
        .update_photo_edits(
            &uniform_photo.id,
            EditSettings {
                masks: vec![linear_darken],
                ..Default::default()
            },
        )
        .unwrap();
    let out_lin_dark = export_dir.path().join("linear_dark.png");
    service
        .export_photo(
            &uniform_photo.id,
            ExportOptions {
                format: ExportFormat::Png,
                quality: 95,
                output_path: out_lin_dark.to_string_lossy().to_string(),
                max_edge: None,
                watermark: None,
                include_exif: true,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .unwrap();
    let dec_lin_dark = image::open(&out_lin_dark).unwrap().to_rgb8();
    let top_q_dark = region_mean_luma_255(&dec_lin_dark, 0, 0, 200, 30);
    let bot_q_dark = region_mean_luma_255(&dec_lin_dark, 0, 150, 200, 200);
    assert!(
        150.0 - top_q_dark > 30.0,
        "Linear -2.5 EV must darken top quarter by >30 luma (got top={:.2})",
        top_q_dark
    );
    assert!(
        (bot_q_dark - 150.0).abs() < 2.0,
        "Linear -2.5 EV must leave bottom quarter unchanged (got bottom={:.2})",
        bot_q_dark
    );

    // --- (a2) Linear Gradient top-half +2.0 EV brightening ---
    let linear_bright = MaskLayer {
        id: "lin-bright".to_string(),
        name: "Top Lift".to_string(),
        mask_type: MaskType::Linear,
        enabled: true,
        inverted: false,
        start_x: 0.5,
        start_y: 0.15,
        end_x: 0.5,
        end_y: 0.65,
        adjustments: MaskAdjustments {
            exposure: 2.0,
            ..Default::default()
        },
        ..Default::default()
    };
    service
        .update_photo_edits(
            &uniform_photo.id,
            EditSettings {
                masks: vec![linear_bright],
                ..Default::default()
            },
        )
        .unwrap();
    let out_lin_bright = export_dir.path().join("linear_bright.png");
    service
        .export_photo(
            &uniform_photo.id,
            ExportOptions {
                format: ExportFormat::Png,
                quality: 95,
                output_path: out_lin_bright.to_string_lossy().to_string(),
                max_edge: None,
                watermark: None,
                include_exif: true,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .unwrap();
    let dec_lin_bright = image::open(&out_lin_bright).unwrap().to_rgb8();
    let top_q_bright = region_mean_luma_255(&dec_lin_bright, 0, 0, 200, 30);
    let bot_q_bright = region_mean_luma_255(&dec_lin_bright, 0, 150, 200, 200);
    assert!(
        top_q_bright - 150.0 > 40.0,
        "Linear +2.0 EV must brighten top quarter significantly (got top={:.2})",
        top_q_bright
    );
    assert!(
        (bot_q_bright - 150.0).abs() < 2.0,
        "Linear +2.0 EV must leave bottom quarter unchanged (got bottom={:.2})",
        bot_q_bright
    );

    // --- (b1) Radial Gradient (non-inverted): brightens center, corners untouched ---
    let radial_normal = MaskLayer {
        id: "rad-norm".to_string(),
        name: "Center Lift".to_string(),
        mask_type: MaskType::Radial,
        enabled: true,
        inverted: false,
        feather: 40.0,
        center_x: 0.5,
        center_y: 0.5,
        radius_x: 0.25,
        radius_y: 0.25,
        adjustments: MaskAdjustments {
            exposure: 2.0,
            ..Default::default()
        },
        ..Default::default()
    };
    service
        .update_photo_edits(
            &uniform_photo.id,
            EditSettings {
                masks: vec![radial_normal.clone()],
                ..Default::default()
            },
        )
        .unwrap();
    let out_rad_norm = export_dir.path().join("radial_normal.png");
    service
        .export_photo(
            &uniform_photo.id,
            ExportOptions {
                format: ExportFormat::Png,
                quality: 95,
                output_path: out_rad_norm.to_string_lossy().to_string(),
                max_edge: None,
                watermark: None,
                include_exif: true,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .unwrap();
    let dec_rad_norm = image::open(&out_rad_norm).unwrap().to_rgb8();
    let center_norm = region_mean_luma_255(&dec_rad_norm, 90, 90, 110, 110);
    let corner_norm = region_mean_luma_255(&dec_rad_norm, 0, 0, 20, 20);
    assert!(
        center_norm - 150.0 > 40.0,
        "Radial +2.0 EV must brighten center (got center={:.2})",
        center_norm
    );
    assert!(
        (corner_norm - 150.0).abs() < 2.0,
        "Radial +2.0 EV must leave corners unchanged (got corner={:.2})",
        corner_norm
    );

    // --- (b2) Inverted Radial Gradient: darkens corners, center untouched (AC-5.2) ---
    let radial_inv = MaskLayer {
        inverted: true,
        adjustments: MaskAdjustments {
            exposure: -2.5,
            ..Default::default()
        },
        ..radial_normal
    };
    service
        .update_photo_edits(
            &uniform_photo.id,
            EditSettings {
                masks: vec![radial_inv],
                ..Default::default()
            },
        )
        .unwrap();
    let out_rad_inv = export_dir.path().join("radial_inverted.png");
    service
        .export_photo(
            &uniform_photo.id,
            ExportOptions {
                format: ExportFormat::Png,
                quality: 95,
                output_path: out_rad_inv.to_string_lossy().to_string(),
                max_edge: None,
                watermark: None,
                include_exif: true,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .unwrap();
    let dec_rad_inv = image::open(&out_rad_inv).unwrap().to_rgb8();
    let center_inv = region_mean_luma_255(&dec_rad_inv, 90, 90, 110, 110);
    let corner_inv = region_mean_luma_255(&dec_rad_inv, 0, 0, 20, 20);
    assert!(
        150.0 - corner_inv > 30.0,
        "Inverted Radial -2.5 EV must darken corners by >30 luma (got corner={:.2})",
        corner_inv
    );
    assert!(
        (center_inv - 150.0).abs() < 2.0,
        "Inverted Radial -2.5 EV must keep center unchanged (got center={:.2})",
        center_inv
    );

    // --- (c) Luminance Range Mask (0.7-1.0, exposure = -2.0): darkens bright, leaves dark untouched ---
    let luma_range = MaskLayer {
        id: "luma-hi".to_string(),
        name: "Highlight Recovery".to_string(),
        mask_type: MaskType::Luminance,
        enabled: true,
        inverted: false,
        feather: 30.0,
        luma_min: 0.70,
        luma_max: 1.00,
        adjustments: MaskAdjustments {
            exposure: -2.0,
            ..Default::default()
        },
        ..Default::default()
    };
    service
        .update_photo_edits(
            &split_photo.id,
            EditSettings {
                masks: vec![luma_range],
                ..Default::default()
            },
        )
        .unwrap();
    let out_luma = export_dir.path().join("luma_range.png");
    service
        .export_photo(
            &split_photo.id,
            ExportOptions {
                format: ExportFormat::Png,
                quality: 95,
                output_path: out_luma.to_string_lossy().to_string(),
                max_edge: None,
                watermark: None,
                include_exif: true,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .unwrap();
    let dec_luma = image::open(&out_luma).unwrap().to_rgb8();
    let bright_side = region_mean_luma_255(&dec_luma, 10, 10, 90, 190);
    let dark_side = region_mean_luma_255(&dec_luma, 110, 10, 190, 190);
    assert!(
        220.0 - bright_side > 50.0,
        "Luminance mask must darken bright pixels significantly (got {:.2})",
        bright_side
    );
    assert!(
        (dark_side - 45.0).abs() < 2.0,
        "Luminance mask must leave dark pixels unchanged (got {:.2})",
        dark_side
    );

    // --- (d) Disabled mask is an exact pixel-for-pixel no-op ---
    let disabled_mask = MaskLayer {
        id: "disabled-1".to_string(),
        name: "Disabled Boost".to_string(),
        mask_type: MaskType::Linear,
        enabled: false,
        adjustments: MaskAdjustments {
            exposure: 3.5,
            temperature: 80.0,
            ..Default::default()
        },
        ..Default::default()
    };
    assert_eq!(
        evaluate_mask_alpha(&disabled_mask, 0.5, 0.0, 0.5, 0.5, 0.5),
        0.0
    );
    service
        .update_photo_edits(
            &uniform_photo.id,
            EditSettings {
                masks: vec![disabled_mask],
                ..Default::default()
            },
        )
        .unwrap();
    let out_disabled = export_dir.path().join("disabled_noop.png");
    service
        .export_photo(
            &uniform_photo.id,
            ExportOptions {
                format: ExportFormat::Png,
                quality: 95,
                output_path: out_disabled.to_string_lossy().to_string(),
                max_edge: None,
                watermark: None,
                include_exif: true,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .unwrap();
    let dec_disabled = image::open(&out_disabled).unwrap().to_rgb8();
    for p in dec_disabled.pixels() {
        assert_eq!(p.0, [150, 150, 150], "Disabled mask must be an exact no-op");
    }

    // --- (e) Local spatial clarity/sharpness + RGBA alpha channel preservation ---
    let mut rgba_edge = RgbaImage::new(64, 64);
    for y in 0..64 {
        for x in 0..64 {
            let v = if x % 2 == 0 { 110 } else { 150 };
            let a = if y < 32 { 255 } else { 128 };
            rgba_edge.put_pixel(x, y, Rgba([v, v, v, a]));
        }
    }
    let spatial_mask = MaskLayer {
        id: "spatial-1".to_string(),
        name: "Local Detail".to_string(),
        mask_type: MaskType::Linear,
        enabled: true,
        start_x: 0.5,
        start_y: 0.0,
        end_x: 0.5,
        end_y: 0.5,
        adjustments: MaskAdjustments {
            clarity: 80.0,
            sharpness: 80.0,
            ..Default::default()
        },
        ..Default::default()
    };
    let edited_rgba = apply_edits_to_image(
        &DynamicImage::ImageRgba8(rgba_edge.clone()),
        &EditSettings {
            masks: vec![spatial_mask],
            ..Default::default()
        },
    )
    .to_rgba8();
    // Top rows (inside mask) gain local edge contrast while bottom rows stay unchanged
    let top_diff =
        (edited_rgba.get_pixel(11, 2)[0] as i32 - edited_rgba.get_pixel(10, 2)[0] as i32).abs();
    let bot_diff =
        (edited_rgba.get_pixel(11, 56)[0] as i32 - edited_rgba.get_pixel(10, 56)[0] as i32).abs();
    assert!(
        top_diff > 45,
        "Local clarity+sharpness should boost edge contrast inside mask (got {})",
        top_diff
    );
    assert_eq!(
        bot_diff, 40,
        "Bottom region outside mask must keep original edge contrast"
    );
    assert_eq!(edited_rgba.get_pixel(10, 5)[3], 255);
    assert_eq!(edited_rgba.get_pixel(10, 56)[3], 128);

    // Quick sanity check on local saturation = -100 producing grayscale
    let (gr, gg, gb) = apply_local_mask_adjustments(
        0.8,
        0.3,
        0.1,
        &MaskAdjustments {
            saturation: -100.0,
            ..Default::default()
        },
        None,
    );
    assert!((gr - gg).abs() < 1e-6 && (gg - gb).abs() < 1e-6);

    // --- (f) Original source files remain 100% immutable (SHA-256 verified) ---
    assert_eq!(
        sha256_file(&uniform_path),
        uniform_hash_before,
        "Original uniform image must NEVER be modified"
    );
    assert_eq!(
        sha256_file(&split_path),
        split_hash_before,
        "Original split image must NEVER be modified"
    );
}

#[test]
fn test_sprint6_ac6_1_v3_migration_keywords_and_smart_collections() {
    // --- (a) Verify v2 -> v3 SQLite migration with .v2.bak backup & 3 built-in smart collections ---
    let mig_tmp = TempDir::new().unwrap();
    let v2_db_path = mig_tmp.path().join("legacy_v2.db");
    {
        let conn = rusqlite::Connection::open(&v2_db_path).unwrap();
        conn.execute_batch(
            "
            CREATE TABLE photos (
                id TEXT PRIMARY KEY NOT NULL,
                file_path TEXT NOT NULL,
                file_name TEXT NOT NULL,
                folder_path TEXT NOT NULL,
                width INTEGER NOT NULL,
                height INTEGER NOT NULL,
                file_size INTEGER NOT NULL,
                format TEXT NOT NULL,
                captured_at TEXT,
                imported_at TEXT NOT NULL,
                rating INTEGER NOT NULL DEFAULT 0,
                flag TEXT NOT NULL DEFAULT 'none',
                color_label TEXT NOT NULL DEFAULT 'none',
                exif_json TEXT NOT NULL,
                edits_json TEXT NOT NULL,
                is_virtual_copy INTEGER NOT NULL DEFAULT 0,
                parent_photo_id TEXT,
                copy_name TEXT
            );
            INSERT INTO photos VALUES (
                'v2-photo-1', 'C:\\\\Photos\\\\legacy.jpg', 'legacy.jpg', 'C:\\\\Photos',
                1000, 800, 12345, 'jpeg', NULL, '2026-01-01T00:00:00Z',
                5, 'pick', 'none', '{}', '{}', 0, NULL, NULL
            );
            PRAGMA user_version = 2;
            ",
        )
        .unwrap();
    }

    let migrated_db = CatalogDb::open(&v2_db_path).expect("v2 -> v3 migration should succeed");
    assert_eq!(
        migrated_db.schema_version().unwrap(),
        CURRENT_SCHEMA_VERSION
    );
    const {
        assert!(CURRENT_SCHEMA_VERSION >= 3);
    }
    assert!(
        mig_tmp.path().join("legacy_v2.db.v2.bak").exists(),
        "Upgrading v2 -> v3 must create a pre-migration .v2.bak backup"
    );

    let starter_smart = migrated_db.list_smart_collections().unwrap();
    let starter_ids: Vec<&str> = starter_smart.iter().map(|s| s.id.as_str()).collect();
    assert!(starter_ids.contains(&"smart-5-star-picks"));
    assert!(starter_ids.contains(&"smart-edited-keepers"));
    assert!(starter_ids.contains(&"smart-unedited-raws"));
    let five_star_sc = starter_smart
        .iter()
        .find(|s| s.id == "smart-5-star-picks")
        .unwrap();
    assert!(five_star_sc.is_builtin);
    assert_eq!(five_star_sc.photo_count, 1);

    // --- (b) Keywords CRUD, normalization, case-insensitive filtering & orphan pruning ---
    let (_tmp, service) = setup_service();
    let media_dir = TempDir::new().unwrap();
    let p1_path = media_dir.path().join("hero_portrait.png");
    let p2_path = media_dir.path().join("studio_blue.png");
    let p3_path = media_dir.path().join("reject_frame.png");
    DynamicImage::ImageRgb8(create_colorful_rgb_image(120, 80))
        .save(&p1_path)
        .unwrap();
    DynamicImage::ImageRgb8(create_colorful_rgb_image(120, 80))
        .save(&p2_path)
        .unwrap();
    DynamicImage::ImageRgb8(create_colorful_rgb_image(120, 80))
        .save(&p3_path)
        .unwrap();

    let imported = service
        .import_folder(media_dir.path().to_str().unwrap())
        .unwrap();
    assert_eq!(imported.imported_count, 3);
    let p1 = imported
        .photos
        .iter()
        .find(|p| p.file_name == "hero_portrait.png")
        .unwrap()
        .clone();
    let p2 = imported
        .photos
        .iter()
        .find(|p| p.file_name == "studio_blue.png")
        .unwrap()
        .clone();
    let p3 = imported
        .photos
        .iter()
        .find(|p| p.file_name == "reject_frame.png")
        .unwrap()
        .clone();

    let p1_tagged = service
        .add_keywords(
            &p1.id,
            vec![
                " Portrait ".to_string(),
                "studio".to_string(),
                "STUDIO".to_string(),
                "   ".to_string(),
            ],
        )
        .unwrap();
    assert_eq!(
        p1_tagged.keywords,
        vec!["portrait".to_string(), "studio".to_string()]
    );

    service
        .add_keywords(&p2.id, vec!["studio".to_string(), "blue-hour".to_string()])
        .unwrap();

    let all_keywords = service.list_keywords().unwrap();
    assert_eq!(all_keywords.len(), 3);
    // Ordered by photoCount DESC, name ASC -> "studio" (2) first, then "blue-hour" (1), "portrait" (1)
    assert_eq!(all_keywords[0].name, "studio");
    assert_eq!(all_keywords[0].photo_count, 2);
    assert_eq!(all_keywords[1].name, "blue-hour");
    assert_eq!(all_keywords[2].name, "portrait");

    let kw_json = serde_json::to_value(&all_keywords[0]).unwrap();
    assert!(kw_json.as_object().unwrap().contains_key("photoCount"));

    // Filter list_photos by keyword (case-insensitive)
    let portrait_photos = service
        .list_photos(Some(ListPhotosFilter {
            keyword: Some("PORTRAIT".to_string()),
            ..Default::default()
        }))
        .unwrap();
    assert_eq!(portrait_photos.len(), 1);
    assert_eq!(portrait_photos[0].id, p1.id);

    // Remove keyword from p1 -> "portrait" becomes orphaned and is pruned cleanly
    let p1_after_rm = service.remove_keyword(&p1.id, "PORTRAIT").unwrap();
    assert_eq!(p1_after_rm.keywords, vec!["studio".to_string()]);
    let remaining_kw_names: Vec<String> = service
        .list_keywords()
        .unwrap()
        .into_iter()
        .map(|k| k.name)
        .collect();
    assert!(!remaining_kw_names.contains(&"portrait".to_string()));
    assert!(remaining_kw_names.contains(&"studio".to_string()));

    // --- (c) Dynamic Smart Collections (multi-rule All/Any + built-in delete guard) ---
    service
        .update_photo_metadata(
            &p1.id,
            PhotoMetadataPatch {
                rating: Some(5),
                flag: Some(Flag::Pick),
                color_label: Some(ColorLabel::None),
            },
        )
        .unwrap();
    service
        .update_photo_edits(
            &p1.id,
            EditSettings {
                exposure: 0.75,
                ..Default::default()
            },
        )
        .unwrap();
    service
        .update_photo_metadata(
            &p2.id,
            PhotoMetadataPatch {
                rating: Some(4),
                flag: Some(Flag::None),
                color_label: Some(ColorLabel::Blue),
            },
        )
        .unwrap();
    service
        .update_photo_metadata(
            &p3.id,
            PhotoMetadataPatch {
                rating: Some(2),
                flag: Some(Flag::Reject),
                color_label: Some(ColorLabel::Red),
            },
        )
        .unwrap();

    // Custom ALL Smart Collection: rating >= 4 AND colorLabel == blue -> matches p2
    let custom_all = service
        .create_smart_collection(CreateSmartCollectionInput {
            name: "4+ Star Blue".to_string(),
            match_mode: SmartMatchMode::All,
            rules: vec![
                SmartCollectionRule {
                    field: SmartRuleField::Rating,
                    op: SmartRuleOp::Gte,
                    value: "4".to_string(),
                },
                SmartCollectionRule {
                    field: SmartRuleField::ColorLabel,
                    op: SmartRuleOp::Eq,
                    value: "blue".to_string(),
                },
            ],
        })
        .unwrap();
    assert!(!custom_all.is_builtin);
    assert_eq!(custom_all.photo_count, 1);

    let sc_json = serde_json::to_value(&custom_all).unwrap();
    for key in [
        "id",
        "name",
        "matchMode",
        "rules",
        "isBuiltin",
        "photoCount",
        "createdAt",
    ] {
        assert!(sc_json.as_object().unwrap().contains_key(key));
    }

    let matched_all = service
        .list_photos(Some(ListPhotosFilter {
            smart_collection_id: Some(custom_all.id.clone()),
            ..Default::default()
        }))
        .unwrap();
    assert_eq!(matched_all.len(), 1);
    assert_eq!(matched_all[0].id, p2.id);

    // Custom ANY Smart Collection: flag == reject OR keyword == blue-hour -> matches p2 & p3
    let custom_any = service
        .create_smart_collection(CreateSmartCollectionInput {
            name: "Rejects or Blue Hour".to_string(),
            match_mode: SmartMatchMode::Any,
            rules: vec![
                SmartCollectionRule {
                    field: SmartRuleField::Flag,
                    op: SmartRuleOp::Eq,
                    value: "reject".to_string(),
                },
                SmartCollectionRule {
                    field: SmartRuleField::Keyword,
                    op: SmartRuleOp::Eq,
                    value: "blue-hour".to_string(),
                },
            ],
        })
        .unwrap();
    assert_eq!(custom_any.photo_count, 2);

    // Built-in Edited Keepers matches p1 (edited + not rejected)
    let edited_keepers = service
        .list_photos(Some(ListPhotosFilter {
            smart_collection_id: Some("smart-edited-keepers".to_string()),
            ..Default::default()
        }))
        .unwrap();
    assert_eq!(edited_keepers.len(), 1);
    assert_eq!(edited_keepers[0].id, p1.id);

    // Built-in Smart Collection cannot be deleted
    let err = service
        .delete_smart_collection("smart-5-star-picks")
        .expect_err("Built-in smart collection deletion must be rejected");
    assert_eq!(err, "Cannot delete built-in smart collection");

    // User Smart Collection can be deleted cleanly
    assert!(service.delete_smart_collection(&custom_all.id).unwrap());
    assert!(service.delete_smart_collection(&custom_any.id).unwrap());
}

#[test]
fn test_sprint6_ac6_2_xmp_sidecar_roundtrip_and_crs_fallback() {
    let (_tmp, service) = setup_service();
    let media_dir = TempDir::new().unwrap();
    let src_path = media_dir.path().join("xmp_roundtrip.png");
    DynamicImage::ImageRgb8(create_colorful_rgb_image(160, 120))
        .save(&src_path)
        .unwrap();
    let src_hash_before = sha256_file(&src_path);

    let photo = service
        .import_folder(media_dir.path().to_str().unwrap())
        .unwrap()
        .photos
        .remove(0);

    service
        .update_photo_metadata(
            &photo.id,
            PhotoMetadataPatch {
                rating: Some(5),
                flag: Some(Flag::Pick),
                color_label: Some(ColorLabel::Purple),
            },
        )
        .unwrap();
    service
        .add_keywords(
            &photo.id,
            vec![
                "client & studio".to_string(),
                "golden-hour".to_string(),
                "hero <1>".to_string(),
            ],
        )
        .unwrap();
    let rich_edits = EditSettings {
        exposure: 1.25,
        contrast: 24.0,
        temperature: 14.0,
        saturation: -12.0,
        lens_distortion: -35.0,
        lens_chromatic_aberration: 18.0,
        lens_defringe: 60.0,
        lens_vignette: 40.0,
        ..Default::default()
    };
    service
        .update_photo_edits(&photo.id, rich_edits.clone())
        .unwrap();

    let exported = service
        .export_xmp_sidecar(&photo.id)
        .expect("export_xmp_sidecar should succeed");
    assert!(exported.xmp_path.ends_with("xmp_roundtrip.xmp"));
    assert!(Path::new(&exported.xmp_path).exists());
    assert!(exported.xml.contains("<x:xmpmeta"));
    assert!(exported.xml.contains("xmp:Rating=\"5\""));
    assert!(exported.xml.contains("xmp:Label=\"purple\""));
    assert!(exported.xml.contains("client &amp; studio"));
    assert!(exported.xml.contains("hero &lt;1&gt;"));
    assert!(exported.xml.contains("<dk:EditSettingsJson>"));

    // Source image must remain 100% untouched
    assert_eq!(
        sha256_file(&src_path),
        src_hash_before,
        "Exporting XMP sidecar must NEVER modify the original image"
    );

    // Reset rating, label, edits, and remove keywords
    service.reset_photo_edits(&photo.id).unwrap();
    service
        .update_photo_metadata(
            &photo.id,
            PhotoMetadataPatch {
                rating: Some(0),
                flag: None,
                color_label: Some(ColorLabel::None),
            },
        )
        .unwrap();
    for kw in ["client & studio", "golden-hour", "hero <1>"] {
        service.remove_keyword(&photo.id, kw).unwrap();
    }

    // Import back from disk (<stem>.xmp)
    let restored = service
        .import_xmp_sidecar(&photo.id, None)
        .expect("import_xmp_sidecar from disk should succeed");
    assert_eq!(restored.rating, 5);
    assert_eq!(restored.color_label, ColorLabel::Purple);
    assert_eq!(
        restored.keywords,
        vec![
            "client & studio".to_string(),
            "golden-hour".to_string(),
            "hero <1>".to_string()
        ]
    );
    assert_eq!(restored.edits, rich_edits.clamped());

    // Direct serialize/parse sanity check + standard XMP crs:* fallback without dk:EditSettingsJson
    let direct_xml = serialize_xmp_sidecar(&restored).unwrap();
    let parsed_direct = parse_xmp_sidecar(&direct_xml).unwrap();
    assert_eq!(parsed_direct.rating, Some(5));
    assert_eq!(parsed_direct.color_label, Some(ColorLabel::Purple));

    let adobe_crs_xml = r#"
    <x:xmpmeta xmlns:x="adobe:ns:meta/">
      <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
        <rdf:Description rdf:about=""
          xmlns:xmp="http://ns.adobe.com/xap/1.0/"
          xmlns:dc="http://purl.org/dc/elements/1.1/"
          xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/"
          xmp:Rating="4"
          xmp:Label="Green"
          crs:Exposure2012="0.85"
          crs:Contrast2012="15"
          crs:LensManualDistortionAmount="-20"
          crs:DefringePurpleAmount="45"
          crs:VignetteAmount="30">
          <dc:subject><rdf:Bag><rdf:li>landscape</rdf:li></rdf:Bag></dc:subject>
        </rdf:Description>
      </rdf:RDF>
    </x:xmpmeta>
    "#;
    let imported_crs = service
        .import_xmp_sidecar(&photo.id, Some(adobe_crs_xml.to_string()))
        .expect("import_xmp_sidecar crs fallback should succeed");
    assert_eq!(imported_crs.rating, 4);
    assert_eq!(imported_crs.color_label, ColorLabel::Green);
    assert_eq!(imported_crs.keywords, vec!["landscape".to_string()]);
    assert!((imported_crs.edits.exposure - 0.85).abs() < 1e-6);
    assert!((imported_crs.edits.contrast - 15.0).abs() < 1e-6);
    assert!((imported_crs.edits.lens_distortion + 20.0).abs() < 1e-6);
    assert!((imported_crs.edits.lens_defringe - 45.0).abs() < 1e-6);
    assert!((imported_crs.edits.lens_vignette - 30.0).abs() < 1e-6);

    assert!(service
        .import_xmp_sidecar(&photo.id, Some("<not-xmp/>".to_string()))
        .is_err());
}

#[test]
fn test_sprint6_ac6_3_lens_corrections_and_watermark_export() {
    let (_tmp, service) = setup_service();
    let media_dir = TempDir::new().unwrap();
    let export_dir = TempDir::new().unwrap();

    // Fixture 1: uniform mid-gray (120, 120, 120) for optical lens vignette
    let gray_path = media_dir.path().join("lens_gray.png");
    DynamicImage::ImageRgb8(RgbImage::from_pixel(300, 200, Rgb([120, 120, 120])))
        .save(&gray_path)
        .unwrap();
    let gray_hash = sha256_file(&gray_path);

    // Fixture 2: magenta fringe (220, 40, 220) left half, clean green (60, 180, 60) right half
    let mut fringe_img = RgbImage::new(160, 160);
    for y in 0..160 {
        for x in 0..160 {
            let px = if x < 80 {
                Rgb([220, 40, 220])
            } else {
                Rgb([60, 180, 60])
            };
            fringe_img.put_pixel(x, y, px);
        }
    }
    let fringe_path = media_dir.path().join("lens_fringe.png");
    DynamicImage::ImageRgb8(fringe_img)
        .save(&fringe_path)
        .unwrap();
    let fringe_hash = sha256_file(&fringe_path);

    // Fixture 3: dark canvas (40, 40, 40) 400x300 for watermark placement check
    let dark_path = media_dir.path().join("wm_dark.png");
    DynamicImage::ImageRgb8(RgbImage::from_pixel(400, 300, Rgb([40, 40, 40])))
        .save(&dark_path)
        .unwrap();
    let dark_hash = sha256_file(&dark_path);

    let imported = service
        .import_folder(media_dir.path().to_str().unwrap())
        .unwrap();
    assert_eq!(imported.imported_count, 3);
    let gray_photo = imported
        .photos
        .iter()
        .find(|p| p.file_name == "lens_gray.png")
        .unwrap()
        .clone();
    let fringe_photo = imported
        .photos
        .iter()
        .find(|p| p.file_name == "lens_fringe.png")
        .unwrap()
        .clone();
    let dark_photo = imported
        .photos
        .iter()
        .find(|p| p.file_name == "wm_dark.png")
        .unwrap()
        .clone();

    // --- (a) Optical Lens Vignette (+100) brightens corner pixels relative to center & baseline ---
    service
        .update_photo_edits(
            &gray_photo.id,
            EditSettings {
                lens_vignette: 100.0,
                ..Default::default()
            },
        )
        .unwrap();
    let out_vig = export_dir.path().join("lens_vignette.png");
    service
        .export_photo(
            &gray_photo.id,
            ExportOptions {
                format: ExportFormat::Png,
                quality: 95,
                output_path: out_vig.to_string_lossy().to_string(),
                max_edge: None,
                watermark: None,
                include_exif: true,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .unwrap();
    let dec_vig = image::open(&out_vig).unwrap().to_rgb8();
    let corner_val = dec_vig.get_pixel(2, 2).0[0];
    let center_val = dec_vig.get_pixel(150, 100).0[0];
    assert!(
        corner_val > center_val + 50,
        "lensVignette = +100 must brighten corner ({}) substantially above center ({})",
        corner_val,
        center_val
    );
    assert!(
        (center_val as i32 - 120).abs() <= 2,
        "Center pixel should stay ~120, got {}",
        center_val
    );

    // --- (b) Purple/Magenta Defringe (100) suppresses magenta (220, 40, 220) saturation ---
    service
        .update_photo_edits(
            &fringe_photo.id,
            EditSettings {
                lens_defringe: 100.0,
                ..Default::default()
            },
        )
        .unwrap();
    let out_defringe = export_dir.path().join("lens_defringe.png");
    service
        .export_photo(
            &fringe_photo.id,
            ExportOptions {
                format: ExportFormat::Png,
                quality: 95,
                output_path: out_defringe.to_string_lossy().to_string(),
                max_edge: None,
                watermark: None,
                include_exif: true,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .unwrap();
    let dec_defringe = image::open(&out_defringe).unwrap().to_rgb8();
    // Edge-gated defringe (ARCH-048) suppresses high-contrast purple/magenta boundary fringe
    // at x=79 (adjacent to green/bright transition) while preserving flat interior magenta (40,80).
    let edge_mag_px = dec_defringe.get_pixel(79, 80).0;
    let edge_mag_chroma = *edge_mag_px.iter().max().unwrap() - *edge_mag_px.iter().min().unwrap();
    assert!(
        edge_mag_chroma < 80,
        "lensDefringe = 100 must suppress high-contrast edge magenta fringe, got {:?} (chroma {})",
        edge_mag_px,
        edge_mag_chroma
    );
    let flat_mag_px = dec_defringe.get_pixel(40, 80).0;
    let flat_mag_chroma = *flat_mag_px.iter().max().unwrap() - *flat_mag_px.iter().min().unwrap();
    assert!(
        flat_mag_chroma > 150,
        "edge-gated defringe must preserve flat interior magenta subject, got {:?}",
        flat_mag_px
    );
    let grn_px = dec_defringe.get_pixel(120, 80).0;
    assert_eq!(
        grn_px,
        [60, 180, 60],
        "lensDefringe must leave clean green pixels untouched"
    );

    // Unit-check optical warp & CA math
    let (uw_pos, _) = warp_lens_uv(0.9, 0.5, 80.0);
    assert!(uw_pos > 0.9, "Positive distortion should warp outward");
    let (uw_neg, _) = warp_lens_uv(0.9, 0.5, -80.0);
    assert!(
        (0.0..=1.0).contains(&uw_neg),
        "Negative distortion auto-scale must stay inside [0, 1]"
    );
    let (dr, dg, db) = apply_lens_color_px(0.86, 0.16, 0.86, 0.5, 0.5, 0.0, 100.0);
    assert!((dr - dg).abs() < 1e-4 && (dg - db).abs() < 1e-4);

    // --- (c) Export Watermark Stamping: TopLeft vs BottomRight corner isolation ---
    let out_wm_tl = export_dir.path().join("wm_top_left.png");
    service
        .export_photo(
            &dark_photo.id,
            ExportOptions {
                format: ExportFormat::Png,
                quality: 95,
                output_path: out_wm_tl.to_string_lossy().to_string(),
                max_edge: None,
                watermark: Some(ExportWatermark {
                    enabled: true,
                    text: "© Studio Test".to_string(),
                    opacity: 90.0,
                    position: WatermarkPosition::TopLeft,
                    font_size: 48.0,
                }),
                include_exif: true,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .unwrap();
    let dec_tl = image::open(&out_wm_tl).unwrap().to_rgb8();
    let tl_max = (0..180)
        .flat_map(|x| (0..80).map(move |y| (x, y)))
        .map(|(x, y)| dec_tl.get_pixel(x, y).0[0])
        .max()
        .unwrap();
    assert!(
        tl_max > 160,
        "Top-left watermark must stamp bright visible pixels in top-left quadrant (max {})",
        tl_max
    );
    for y in 220..300 {
        for x in 220..400 {
            assert_eq!(
                dec_tl.get_pixel(x, y).0,
                [40, 40, 40],
                "Top-left watermark must leave bottom-right corner completely untouched"
            );
        }
    }

    let out_wm_br = export_dir.path().join("wm_bottom_right.png");
    service
        .export_photo(
            &dark_photo.id,
            ExportOptions {
                format: ExportFormat::Png,
                quality: 95,
                output_path: out_wm_br.to_string_lossy().to_string(),
                max_edge: None,
                watermark: Some(ExportWatermark {
                    enabled: true,
                    text: "© Studio Test".to_string(),
                    opacity: 90.0,
                    position: WatermarkPosition::BottomRight,
                    font_size: 48.0,
                }),
                include_exif: true,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .unwrap();
    let dec_br = image::open(&out_wm_br).unwrap().to_rgb8();
    let br_max = (220..400)
        .flat_map(|x| (220..300).map(move |y| (x, y)))
        .map(|(x, y)| dec_br.get_pixel(x, y).0[0])
        .max()
        .unwrap();
    assert!(
        br_max > 160,
        "Bottom-right watermark must stamp bright visible pixels in bottom-right quadrant (max {})",
        br_max
    );
    for y in 0..80 {
        for x in 0..180 {
            assert_eq!(
                dec_br.get_pixel(x, y).0,
                [40, 40, 40],
                "Bottom-right watermark must leave top-left corner completely untouched"
            );
        }
    }

    // Disabled watermark is an exact no-op
    let mut noop_img = DynamicImage::ImageRgb8(RgbImage::from_pixel(120, 80, Rgb([40, 40, 40])));
    apply_watermark_in_place(
        &mut noop_img,
        &ExportWatermark {
            enabled: false,
            text: "Should Not Render".to_string(),
            opacity: 100.0,
            position: WatermarkPosition::Center,
            font_size: 40.0,
        },
    );
    assert!(noop_img.to_rgb8().pixels().all(|p| p.0 == [40, 40, 40]));

    // --- (d) Original source files remain 100% immutable (SHA-256 verified) ---
    assert_eq!(sha256_file(&gray_path), gray_hash);
    assert_eq!(sha256_file(&fringe_path), fringe_hash);
    assert_eq!(sha256_file(&dark_path), dark_hash);
}

#[test]
fn test_sprint7_ac71_schema_backward_compat_roundtrip_and_clamping() {
    // 1. Legacy Sprint 1-6 EditSettings JSON (missing all Sprint 7 fields) must deserialize
    //    with identity point curves [(0,0),(1,1)], empty spots, and 0.0 calibration fields.
    let legacy_json = r#"{
        "temperature": 12.0,
        "tint": -4.0,
        "exposure": 0.35,
        "contrast": 15.0,
        "highlights": -20.0,
        "shadows": 25.0,
        "whites": 5.0,
        "blacks": -5.0,
        "vibrance": 10.0,
        "saturation": 4.0,
        "lensDistortion": -10.0
    }"#;
    let parsed: EditSettings =
        serde_json::from_str(legacy_json).expect("legacy JSON must deserialize cleanly");
    let identity = default_identity_curve();
    assert_eq!(parsed.point_curve_rgb, identity);
    assert_eq!(parsed.point_curve_red, identity);
    assert_eq!(parsed.point_curve_green, identity);
    assert_eq!(parsed.point_curve_blue, identity);
    assert!(parsed.spots.is_empty());
    assert_eq!(parsed.cal_shadow_tint, 0.0);
    assert_eq!(parsed.cal_red_hue, 0.0);
    assert_eq!(parsed.cal_red_sat, 0.0);
    assert_eq!(parsed.cal_green_hue, 0.0);
    assert_eq!(parsed.cal_green_sat, 0.0);
    assert_eq!(parsed.cal_blue_hue, 0.0);
    assert_eq!(parsed.cal_blue_sat, 0.0);
    assert!(!parsed.has_point_curve_edits());
    assert!(!parsed.has_spot_edits());
    assert!(!parsed.has_calibration_edits());

    // 2. Full Sprint 7 EditSettings camelCase JSON serialization & exact round-trip
    let full = EditSettings {
        point_curve_rgb: vec![
            CurvePoint { x: 0.0, y: 0.15 },
            CurvePoint { x: 0.5, y: 0.55 },
            CurvePoint { x: 1.0, y: 0.95 },
        ],
        point_curve_red: vec![
            CurvePoint { x: 0.0, y: 0.0 },
            CurvePoint { x: 0.4, y: 0.52 },
            CurvePoint { x: 1.0, y: 1.0 },
        ],
        point_curve_green: identity.clone(),
        point_curve_blue: vec![
            CurvePoint { x: 0.0, y: 0.08 },
            CurvePoint { x: 1.0, y: 0.92 },
        ],
        spots: vec![
            SpotRemoval {
                id: "spot-1".to_string(),
                mode: SpotMode::Heal,
                target_x: 0.3,
                target_y: 0.4,
                source_x: 0.5,
                source_y: 0.4,
                radius: 0.04,
                feather: 60.0,
                opacity: 90.0,
            },
            SpotRemoval {
                id: "spot-2".to_string(),
                mode: SpotMode::Clone,
                target_x: 0.7,
                target_y: 0.6,
                source_x: 0.2,
                source_y: 0.2,
                radius: 0.025,
                feather: 25.0,
                opacity: 100.0,
            },
        ],
        cal_shadow_tint: -25.0,
        cal_red_hue: 15.0,
        cal_red_sat: 20.0,
        cal_green_hue: -10.0,
        cal_green_sat: 5.0,
        cal_blue_hue: -80.0,
        cal_blue_sat: 65.0,
        ..Default::default()
    };

    let serialized = serde_json::to_value(&full).expect("serialize Sprint 7 EditSettings");
    let obj = serialized.as_object().unwrap();
    for key in [
        "pointCurveRgb",
        "pointCurveRed",
        "pointCurveGreen",
        "pointCurveBlue",
        "spots",
        "calShadowTint",
        "calRedHue",
        "calRedSat",
        "calGreenHue",
        "calGreenSat",
        "calBlueHue",
        "calBlueSat",
    ] {
        assert!(
            obj.contains_key(key),
            "Missing Sprint 7 camelCase key '{}' on EditSettings",
            key
        );
    }

    let spot0 = obj["spots"].as_array().unwrap()[0].as_object().unwrap();
    assert_eq!(spot0["mode"].as_str(), Some("heal"));
    for key in [
        "id", "mode", "targetX", "targetY", "sourceX", "sourceY", "radius", "feather", "opacity",
    ] {
        assert!(spot0.contains_key(key), "Missing SpotRemoval key '{}'", key);
    }
    let spot1 = obj["spots"].as_array().unwrap()[1].as_object().unwrap();
    assert_eq!(spot1["mode"].as_str(), Some("clone"));

    let roundtrip: EditSettings =
        serde_json::from_value(serialized).expect("round-trip Sprint 7 EditSettings");
    assert_eq!(roundtrip, full);
    assert!(roundtrip.has_point_curve_edits());
    assert!(roundtrip.has_spot_edits());
    assert!(roundtrip.has_calibration_edits());
    assert!(roundtrip.has_edits());

    // 3. Clamping, NaN/Inf safety, curve sanitization, and MAX_SPOTS (32) / MAX_CURVE_POINTS (16) caps
    let mut wild_spots = Vec::new();
    for i in 0..40 {
        wild_spots.push(SpotRemoval {
            id: format!("s-{}", i),
            mode: if i % 2 == 0 {
                SpotMode::Heal
            } else {
                SpotMode::Clone
            },
            target_x: 1.8,
            target_y: -0.5,
            source_x: f64::NAN,
            source_y: f64::INFINITY,
            radius: 0.9,
            feather: 150.0,
            opacity: -10.0,
        });
    }
    let mut many_pts = Vec::new();
    for i in 0..24 {
        many_pts.push(CurvePoint {
            x: (i as f32) / 23.0,
            y: ((i as f32) / 23.0).powf(0.8),
        });
    }
    let wild = EditSettings {
        point_curve_rgb: many_pts,
        point_curve_red: vec![CurvePoint { x: 0.5, y: 0.5 }], // < 2 pts -> identity fallback
        point_curve_green: vec![
            CurvePoint { x: 1.2, y: 1.5 },
            CurvePoint { x: -0.2, y: -0.3 },
            CurvePoint { x: 0.5, y: 0.7 },
            CurvePoint { x: 0.502, y: 0.9 }, // merged because dx < 0.005
        ],
        spots: wild_spots,
        cal_shadow_tint: 250.0,
        cal_red_hue: -250.0,
        cal_red_sat: f64::NAN,
        cal_green_hue: f64::INFINITY,
        cal_green_sat: 120.0,
        cal_blue_hue: -180.0,
        cal_blue_sat: f64::NEG_INFINITY,
        ..Default::default()
    };

    let clamped = wild.clamped();
    assert_eq!(clamped.spots.len(), MAX_SPOTS);
    assert_eq!(clamped.spots[0].target_x, 1.0);
    assert_eq!(clamped.spots[0].target_y, 0.0);
    assert_eq!(clamped.spots[0].source_x, 0.57);
    assert_eq!(clamped.spots[0].source_y, 0.47);
    assert_eq!(clamped.spots[0].radius, 0.15);
    assert_eq!(clamped.spots[0].feather, 100.0);
    assert_eq!(clamped.spots[0].opacity, 1.0);

    assert_eq!(clamped.point_curve_rgb.len(), MAX_CURVE_POINTS);
    assert!((clamped.point_curve_rgb.last().unwrap().x - 1.0).abs() < 1e-5);
    assert_eq!(clamped.point_curve_red, identity);
    assert!(is_identity_curve(&clamped.point_curve_red));
    assert_eq!(clamped.point_curve_green.len(), 3);
    assert_eq!(clamped.point_curve_green[0], CurvePoint { x: 0.0, y: 0.0 });
    assert_eq!(clamped.point_curve_green[1], CurvePoint { x: 0.5, y: 0.7 });
    assert_eq!(clamped.point_curve_green[2], CurvePoint { x: 1.0, y: 1.0 });

    assert_eq!(clamped.cal_shadow_tint, 100.0);
    assert_eq!(clamped.cal_red_hue, -100.0);
    assert_eq!(clamped.cal_red_sat, 0.0);
    assert_eq!(clamped.cal_green_hue, 0.0);
    assert_eq!(clamped.cal_green_sat, 100.0);
    assert_eq!(clamped.cal_blue_hue, -100.0);
    assert_eq!(clamped.cal_blue_sat, 0.0);

    // Default has_edits / is_identity checks
    assert!(EditSettings::default().is_identity());
    assert!(EditSettings {
        cal_blue_hue: -10.0,
        ..Default::default()
    }
    .has_edits());
    assert!(EditSettings {
        point_curve_rgb: vec![CurvePoint { x: 0.0, y: 0.2 }, CurvePoint { x: 1.0, y: 1.0 }],
        ..Default::default()
    }
    .has_edits());
    assert!(EditSettings {
        spots: vec![SpotRemoval::default()],
        ..Default::default()
    }
    .has_edits());
    assert_eq!(sanitize_curve_points(&[]), identity);

    // 4. Verify legacy SQLite row loads via CatalogService with Sprint 7 defaults intact
    let tmp = TempDir::new().unwrap();
    let db_path = tmp.path().join("catalog_s7.db");
    let cache_dir = tmp.path().join("cache");
    let media_dir = TempDir::new().unwrap();
    let img_path = media_dir.path().join("legacy_s7.png");
    DynamicImage::ImageRgb8(create_colorful_rgb_image(120, 80))
        .save(&img_path)
        .unwrap();

    let service = CatalogService::new(db_path.clone(), cache_dir.clone()).unwrap();
    let photo = service
        .import_folder(media_dir.path().to_str().unwrap())
        .unwrap()
        .photos
        .remove(0);
    drop(service);

    let conn = rusqlite::Connection::open(&db_path).unwrap();
    conn.execute(
        "UPDATE photos SET edits_json = ?1 WHERE id = ?2",
        rusqlite::params![legacy_json, photo.id],
    )
    .unwrap();
    drop(conn);

    let service2 = CatalogService::new(db_path, cache_dir).unwrap();
    let loaded = service2.list_photos(None).unwrap();
    assert_eq!(loaded.len(), 1);
    assert_eq!(loaded[0].edits.point_curve_rgb, identity);
    assert_eq!(loaded[0].edits.point_curve_red, identity);
    assert_eq!(loaded[0].edits.point_curve_green, identity);
    assert_eq!(loaded[0].edits.point_curve_blue, identity);
    assert!(loaded[0].edits.spots.is_empty());
    assert_eq!(loaded[0].edits.cal_blue_hue, 0.0);
}

#[test]
fn test_sprint7_ac72_point_curves_calibration_spots_export_and_immutability() {
    let (_tmp, service) = setup_service();
    let media_dir = TempDir::new().unwrap();
    let export_dir = TempDir::new().unwrap();

    // --- Unit math verification: Fritsch-Carlson spline monotonicity (zero overshoot) ---
    let steep_s = vec![
        CurvePoint { x: 0.0, y: 0.0 },
        CurvePoint { x: 0.30, y: 0.04 },
        CurvePoint { x: 0.50, y: 0.96 },
        CurvePoint { x: 1.0, y: 1.0 },
    ];
    let mut prev = -1.0_f32;
    for i in 0..=200 {
        let u = i as f32 / 200.0;
        let y = evaluate_monotonic_spline(&steep_s, u);
        assert!(
            (0.0..=1.0).contains(&y),
            "Spline output out of [0,1]: {} at u={}",
            y,
            u
        );
        assert!(
            y >= prev - 1e-6,
            "Fritsch-Carlson spline must never overshoot/invert: {} < {} at u={}",
            y,
            prev,
            u
        );
        prev = y;
    }

    // --- Unit math verification: Calibration 3x3 row-normalization & white preservation ---
    let cal_extreme = EditSettings {
        cal_red_hue: 85.0,
        cal_red_sat: 90.0,
        cal_green_hue: -70.0,
        cal_green_sat: -50.0,
        cal_blue_hue: -100.0,
        cal_blue_sat: 80.0,
        ..Default::default()
    };
    let mat = build_calibration_matrix(&cal_extreme);
    for (row_idx, row) in mat.iter().enumerate() {
        let sum = row[0] + row[1] + row[2];
        assert!(
            (sum - 1.0).abs() < 1e-5,
            "Calibration matrix row {} sum must equal 1.0, got {}",
            row_idx,
            sum
        );
    }
    let (wr, wg, wb) = apply_camera_calibration(1.0, 1.0, 1.0, &cal_extreme);
    assert!((wr - 1.0).abs() < 1e-4 && (wg - 1.0).abs() < 1e-4 && (wb - 1.0).abs() < 1e-4);
    let (gr, gg, gb) = apply_camera_calibration(0.5, 0.5, 0.5, &cal_extreme);
    assert!((gr - 0.5).abs() < 1e-4 && (gg - 0.5).abs() < 1e-4 && (gb - 0.5).abs() < 1e-4);

    // Shadow tint shifts shadows (magenta) while leaving pure white untouched
    let st_edits = EditSettings {
        cal_shadow_tint: 100.0,
        ..Default::default()
    };
    let (sr, sg, sb) = apply_camera_calibration(0.2, 0.2, 0.2, &st_edits);
    assert!(sr > 0.2 && sb > 0.2 && sg < 0.2);
    let (swr, swg, swb) = apply_camera_calibration(1.0, 1.0, 1.0, &st_edits);
    assert!((swr - 1.0).abs() < 1e-5 && (swg - 1.0).abs() < 1e-5 && (swb - 1.0).abs() < 1e-5);

    // --- Fixture 1: 4 vertical bands (Black, Mid-Gray, Pure White, Saturated Blue) ---
    let mut bands = RgbImage::new(200, 100);
    for y in 0..100 {
        for x in 0..200 {
            let px = if x < 50 {
                Rgb([0, 0, 0]) // Pure Black
            } else if x < 100 {
                Rgb([128, 128, 128]) // Neutral Mid-Gray
            } else if x < 150 {
                Rgb([255, 255, 255]) // Pure White
            } else {
                Rgb([30, 40, 220]) // Saturated Blue
            };
            bands.put_pixel(x, y, px);
        }
    }
    let bands_path = media_dir.path().join("s7_bands.png");
    DynamicImage::ImageRgb8(bands).save(&bands_path).unwrap();
    let bands_hash = sha256_file(&bands_path);

    // --- Fixture 2: 200x200 image with cool left half + dark blemish & warm gold right half (Clone) ---
    let mut clone_img = RgbImage::new(200, 200);
    for y in 0..200 {
        for x in 0..200 {
            let base = if x < 100 {
                Rgb([120, 140, 160])
            } else {
                Rgb([230, 180, 60])
            };
            clone_img.put_pixel(x, y, base);
            let dx = x as i32 - 50;
            let dy = y as i32 - 100;
            if dx * dx + dy * dy <= 10 * 10 {
                clone_img.put_pixel(x, y, Rgb([20, 20, 20]));
            }
        }
    }
    let clone_path = media_dir.path().join("s7_clone_blemish.png");
    DynamicImage::ImageRgb8(clone_img)
        .save(&clone_path)
        .unwrap();
    let clone_hash = sha256_file(&clone_path);

    // --- Fixture 3: 200x200 split-luminance image (left=140 w/ dark blemish, right=200) for Heal ---
    let mut heal_img = RgbImage::new(200, 200);
    for y in 0..200 {
        for x in 0..200 {
            let base = if x < 100 {
                Rgb([140, 140, 140])
            } else {
                Rgb([200, 200, 200])
            };
            heal_img.put_pixel(x, y, base);
            let dx = x as i32 - 50;
            let dy = y as i32 - 100;
            if dx * dx + dy * dy <= 8 * 8 {
                heal_img.put_pixel(x, y, Rgb([15, 15, 15]));
            }
        }
    }
    let heal_path = media_dir.path().join("s7_heal_blemish.png");
    DynamicImage::ImageRgb8(heal_img).save(&heal_path).unwrap();
    let heal_hash = sha256_file(&heal_path);

    let imported = service
        .import_folder(media_dir.path().to_str().unwrap())
        .unwrap();
    assert_eq!(imported.imported_count, 3);
    let bands_photo = imported
        .photos
        .iter()
        .find(|p| p.file_name == "s7_bands.png")
        .unwrap()
        .clone();
    let clone_photo = imported
        .photos
        .iter()
        .find(|p| p.file_name == "s7_clone_blemish.png")
        .unwrap()
        .clone();
    let heal_photo = imported
        .photos
        .iter()
        .find(|p| p.file_name == "s7_heal_blemish.png")
        .unwrap()
        .clone();

    // --- (a) Point Curves: RGB lifted blacks (0 -> ~51) + Red channel midtone boost ---
    let curve_edits = EditSettings {
        point_curve_rgb: vec![CurvePoint { x: 0.0, y: 0.2 }, CurvePoint { x: 1.0, y: 1.0 }],
        point_curve_red: vec![
            CurvePoint { x: 0.0, y: 0.0 },
            CurvePoint { x: 0.5, y: 0.8 },
            CurvePoint { x: 1.0, y: 1.0 },
        ],
        ..Default::default()
    };
    let plut = build_point_curve_luts(&curve_edits);
    assert!((plut.g[0] - 0.2).abs() < 1e-4);
    assert!(plut.r[128] > plut.g[128] + 0.15);

    service
        .update_photo_edits(&bands_photo.id, curve_edits)
        .unwrap();
    let curve_out = export_dir.path().join("s7_point_curve.png");
    service
        .export_photo(
            &bands_photo.id,
            ExportOptions {
                format: ExportFormat::Png,
                quality: 95,
                output_path: curve_out.to_string_lossy().to_string(),
                max_edge: None,
                watermark: None,
                include_exif: true,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .unwrap();
    let dec_curve = image::open(&curve_out).unwrap().to_rgb8();
    let blk_px = dec_curve.get_pixel(25, 50).0;
    // Green & Blue have identity channel curves so black (0) lifts via RGB curve to 0.2 * 255 = ~51
    assert!(
        (blk_px[1] as i32 - 51).abs() <= 2 && (blk_px[2] as i32 - 51).abs() <= 2,
        "Lifted pointCurveRgb[0].y=0.2 must raise black pixels from 0 to ~51, got {:?}",
        blk_px
    );
    let mid_px = dec_curve.get_pixel(75, 50).0;
    assert!(
        mid_px[0] > mid_px[1] + 35 && (mid_px[1] as i32 - mid_px[2] as i32).abs() <= 2,
        "Red point curve must selectively lift Red channel above G/B on neutral mid-gray, got {:?}",
        mid_px
    );
    let wht_px = dec_curve.get_pixel(125, 50).0;
    assert_eq!(wht_px, [255, 255, 255], "Pure white must stay at 255");

    // --- (b) Camera Calibration: blue shifts toward cyan; white & mid-gray stay neutral ---
    service
        .update_photo_edits(
            &bands_photo.id,
            EditSettings {
                cal_blue_hue: -100.0,
                cal_blue_sat: 80.0,
                ..Default::default()
            },
        )
        .unwrap();
    let cal_out = export_dir.path().join("s7_calibration.png");
    service
        .export_photo(
            &bands_photo.id,
            ExportOptions {
                format: ExportFormat::Png,
                quality: 95,
                output_path: cal_out.to_string_lossy().to_string(),
                max_edge: None,
                watermark: None,
                include_exif: true,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .unwrap();
    let dec_cal = image::open(&cal_out).unwrap().to_rgb8();
    let cal_white = dec_cal.get_pixel(125, 50).0;
    assert!(
        cal_white[0] >= 253 && cal_white[1] >= 253 && cal_white[2] >= 253,
        "Camera Calibration must preserve pure white (255,255,255), got {:?}",
        cal_white
    );
    let cal_gray = dec_cal.get_pixel(75, 50).0;
    assert!(
        (cal_gray[0] as i32 - cal_gray[1] as i32).abs() <= 2
            && (cal_gray[1] as i32 - cal_gray[2] as i32).abs() <= 2
            && (cal_gray[0] as i32 - 128).abs() <= 2,
        "Camera Calibration must preserve neutral mid-gray (128,128,128), got {:?}",
        cal_gray
    );
    let cal_blue = dec_cal.get_pixel(175, 50).0;
    assert!(
        cal_blue[1] > 40 + 25,
        "calBlueHue=-100, calBlueSat=+80 must shift blue (30,40,220) toward cyan (higher G), got {:?}",
        cal_blue
    );

    // --- (c1) Spot Removal Clone: replaces dark blemish with bright source patch ---
    service
        .update_photo_edits(
            &clone_photo.id,
            EditSettings {
                spots: vec![SpotRemoval {
                    id: "clone-1".to_string(),
                    mode: SpotMode::Clone,
                    target_x: 0.25,
                    target_y: 0.50,
                    source_x: 0.75,
                    source_y: 0.50,
                    radius: 0.08,
                    feather: 20.0,
                    opacity: 100.0,
                }],
                ..Default::default()
            },
        )
        .unwrap();
    let clone_out = export_dir.path().join("s7_spot_clone.png");
    service
        .export_photo(
            &clone_photo.id,
            ExportOptions {
                format: ExportFormat::Png,
                quality: 95,
                output_path: clone_out.to_string_lossy().to_string(),
                max_edge: None,
                watermark: None,
                include_exif: true,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .unwrap();
    let dec_clone = image::open(&clone_out).unwrap().to_rgb8();
    let cloned_center = dec_clone.get_pixel(50, 100).0;
    assert!(
        (cloned_center[0] as i32 - 230).abs() <= 3
            && (cloned_center[1] as i32 - 180).abs() <= 3
            && (cloned_center[2] as i32 - 60).abs() <= 3,
        "Clone spot must replace dark (20,20,20) blemish with distinct warm source (230,180,60), got {:?}",
        cloned_center
    );
    assert_eq!(
        dec_clone.get_pixel(10, 10).0,
        [120, 140, 160],
        "Distant pixel outside spot radius must remain untouched"
    );

    // --- (c2) Spot Removal Heal: 4-tap ring luminance-matched transfer ---
    service
        .update_photo_edits(
            &heal_photo.id,
            EditSettings {
                spots: vec![SpotRemoval {
                    id: "heal-1".to_string(),
                    mode: SpotMode::Heal,
                    target_x: 0.25,
                    target_y: 0.50,
                    source_x: 0.75,
                    source_y: 0.50,
                    radius: 0.08,
                    feather: 20.0,
                    opacity: 100.0,
                }],
                ..Default::default()
            },
        )
        .unwrap();
    let heal_out = export_dir.path().join("s7_spot_heal.png");
    service
        .export_photo(
            &heal_photo.id,
            ExportOptions {
                format: ExportFormat::Png,
                quality: 95,
                output_path: heal_out.to_string_lossy().to_string(),
                max_edge: None,
                watermark: None,
                include_exif: true,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .unwrap();
    let dec_heal = image::open(&heal_out).unwrap().to_rgb8();
    let healed_center = dec_heal.get_pixel(50, 100).0;
    // Expected: src(200) + (tgtMean(140) - srcMean(200)) * 0.75 = 155
    assert!(
        (healed_center[0] as i32 - 155).abs() <= 4,
        "Heal spot must blend source texture to target ring luminance (~155), got {:?}",
        healed_center
    );
    assert_eq!(
        dec_heal.get_pixel(10, 10).0,
        [140, 140, 140],
        "Distant pixel outside heal spot must remain untouched"
    );

    // Direct apply_spots_in_place safety check on empty/noop input
    let mut tiny = vec![100u8; 3 * 4 * 4];
    apply_spots_in_place(&mut tiny, 4, 4, 3, &[]);
    assert!(tiny.iter().all(|&b| b == 100));

    // --- (d) All original source files remain 100% immutable (SHA-256 verified) ---
    assert_eq!(sha256_file(&bands_path), bands_hash);
    assert_eq!(sha256_file(&clone_path), clone_hash);
    assert_eq!(sha256_file(&heal_path), heal_hash);
}

#[test]
fn test_sprint8_ac81_v4_migration_export_presets_crud_and_legacy_edits() {
    // --- (a) SQLite v3 -> v4+ migration, pre-migration backup, and 4 canonical built-in Export Presets ---
    const {
        assert!(CURRENT_SCHEMA_VERSION >= 4);
    }
    let mig_tmp = TempDir::new().unwrap();
    let v3_db_path = mig_tmp.path().join("legacy_v3.db");
    {
        let conn = rusqlite::Connection::open(&v3_db_path).unwrap();
        conn.execute_batch(
            "
            CREATE TABLE photos (
                id TEXT PRIMARY KEY NOT NULL,
                file_path TEXT NOT NULL,
                file_name TEXT NOT NULL,
                folder_path TEXT NOT NULL,
                width INTEGER NOT NULL,
                height INTEGER NOT NULL,
                file_size INTEGER NOT NULL,
                format TEXT NOT NULL,
                captured_at TEXT,
                imported_at TEXT NOT NULL,
                rating INTEGER NOT NULL DEFAULT 0,
                flag TEXT NOT NULL DEFAULT 'none',
                color_label TEXT NOT NULL DEFAULT 'none',
                exif_json TEXT NOT NULL,
                edits_json TEXT NOT NULL,
                is_virtual_copy INTEGER NOT NULL DEFAULT 0,
                parent_photo_id TEXT,
                copy_name TEXT
            );
            INSERT INTO photos VALUES (
                'v3-photo-1', 'C:\\\\Photos\\\\v3_frame.jpg', 'v3_frame.jpg', 'C:\\\\Photos',
                1200, 800, 54321, 'jpeg', NULL, '2026-06-01T00:00:00Z',
                4, 'pick', 'green', '{}', '{\"exposure\":0.75,\"sharpness\":35}', 0, NULL, NULL
            );
            PRAGMA user_version = 3;
            ",
        )
        .unwrap();
    }

    let migrated_db = CatalogDb::open(&v3_db_path).expect("v3 -> v4 migration must succeed");
    assert_eq!(
        migrated_db.schema_version().unwrap(),
        CURRENT_SCHEMA_VERSION
    );
    assert!(
        mig_tmp.path().join("legacy_v3.db.v3.bak").exists(),
        "Upgrading v3 -> v4 must create a pre-migration .v3.bak backup"
    );

    // Reopen to verify idempotency (no duplicate built-in presets)
    drop(migrated_db);
    let service =
        CatalogService::new(v3_db_path.clone(), mig_tmp.path().join("cache")).expect("reopen v4");

    // Existing v3 photo loads with Sprint 8 nrLuminance/nrColor defaulted to 0.0
    let loaded_photos = service.list_photos(None).unwrap();
    assert_eq!(loaded_photos.len(), 1);
    assert_eq!(loaded_photos[0].edits.exposure, 0.75);
    assert_eq!(loaded_photos[0].edits.nr_luminance, 0.0);
    assert_eq!(loaded_photos[0].edits.nr_color, 0.0);
    assert!(!loaded_photos[0].edits.has_denoise_edits());

    // Verify all 4 canonical built-in Export Presets ordered by is_builtin DESC, name ASC
    let builtins = service.list_export_presets().unwrap();
    assert_eq!(builtins.len(), 4);
    assert!(builtins.iter().all(|p| p.is_builtin));

    let by_id = |id: &str| {
        builtins
            .iter()
            .find(|p| p.id == id)
            .unwrap_or_else(|| panic!("Missing built-in export preset '{}'", id))
    };

    let web = by_id("export-web-2048-jpeg");
    assert_eq!(web.name, "Web 2048px JPEG");
    assert_eq!(web.format, ExportFormat::Jpeg);
    assert_eq!(web.quality, 85);
    assert_eq!(web.max_edge, Some(2048));
    assert_eq!(web.naming_template, "{original}_web");
    assert_eq!(web.watermark, None);

    let print = by_id("export-print-full-png");
    assert_eq!(print.name, "Print Full-Res PNG");
    assert_eq!(print.format, ExportFormat::Png);
    assert_eq!(print.quality, 100);
    assert_eq!(print.max_edge, None);
    assert_eq!(print.naming_template, "{original}_print");
    assert_eq!(print.watermark, None);

    let social = by_id("export-instagram-webp");
    assert_eq!(social.name, "Social 1080px WebP");
    assert_eq!(social.format, ExportFormat::Webp);
    assert_eq!(social.quality, 82);
    assert_eq!(social.max_edge, Some(1080));
    assert_eq!(social.naming_template, "{date}_{seq}_{original}");
    assert_eq!(social.watermark, None);

    let proof = by_id("export-client-proof");
    assert_eq!(proof.name, "Client Proof Watermarked");
    assert_eq!(proof.format, ExportFormat::Jpeg);
    assert_eq!(proof.quality, 78);
    assert_eq!(proof.max_edge, Some(1600));
    assert_eq!(proof.naming_template, "{original}_proof");
    let proof_wm = proof
        .watermark
        .as_ref()
        .expect("Client Proof must carry watermark");
    assert!(proof_wm.enabled);
    assert_eq!(proof_wm.text, "© Proof — Do Not Print");
    assert_eq!(proof_wm.opacity, 55.0);
    assert_eq!(proof_wm.position, WatermarkPosition::BottomRight);
    assert_eq!(proof_wm.font_size, 28.0);

    // Exact camelCase JSON contract verification on ExportPresetRecord
    let proof_json = serde_json::to_value(proof).unwrap();
    let proof_obj = proof_json.as_object().unwrap();
    for key in [
        "id",
        "name",
        "isBuiltin",
        "format",
        "quality",
        "maxEdge",
        "namingTemplate",
        "watermark",
        "createdAt",
    ] {
        assert!(
            proof_obj.contains_key(key),
            "Missing camelCase key '{}' on ExportPresetRecord",
            key
        );
    }
    let proof_roundtrip: ExportPresetRecord = serde_json::from_value(proof_json).unwrap();
    assert_eq!(&proof_roundtrip, proof);

    // --- (b) Custom Export Preset CRUD, clamping & built-in deletion guard ---
    assert!(service
        .create_export_preset(CreateExportPresetInput {
            name: "   ".to_string(),
            format: ExportFormat::Jpeg,
            quality: 90,
            max_edge: None,
            naming_template: "{original}".to_string(),
            watermark: None,
        })
        .is_err());

    let custom_wm = ExportWatermark {
        enabled: true,
        text: "Studio 4K Proof".to_string(),
        opacity: 72.0,
        position: WatermarkPosition::TopLeft,
        font_size: 36.0,
    };
    let custom = service
        .create_export_preset(CreateExportPresetInput {
            name: "  My 4K WebP  ".to_string(),
            format: ExportFormat::Webp,
            quality: 150, // clamped to 100
            max_edge: Some(3840),
            naming_template: "{date}_{original}_4k".to_string(),
            watermark: Some(custom_wm.clone()),
        })
        .expect("create_export_preset should succeed");
    assert!(!custom.is_builtin);
    assert_eq!(custom.name, "My 4K WebP");
    assert_eq!(custom.format, ExportFormat::Webp);
    assert_eq!(custom.quality, 100);
    assert_eq!(custom.max_edge, Some(3840));
    assert_eq!(custom.naming_template, "{date}_{original}_4k");
    assert_eq!(custom.watermark, Some(custom_wm));

    let min_q = service
        .create_export_preset(CreateExportPresetInput {
            name: "Low Quality Draft".to_string(),
            format: ExportFormat::Jpeg,
            quality: 0, // clamped to 1
            max_edge: Some(0),
            naming_template: "   ".to_string(),
            watermark: None,
        })
        .unwrap();
    assert_eq!(min_q.quality, 1);
    assert_eq!(min_q.max_edge, None);
    assert_eq!(min_q.naming_template, "{original}_edited");

    // Listing places built-ins first, then custom presets alphabetically
    let all_presets = service.list_export_presets().unwrap();
    assert_eq!(all_presets.len(), 6);
    assert!(all_presets[..4].iter().all(|p| p.is_builtin));
    assert!(all_presets[4..].iter().all(|p| !p.is_builtin));
    assert_eq!(all_presets[4].name, "Low Quality Draft");
    assert_eq!(all_presets[5].name, "My 4K WebP");

    // Built-in delete guard
    for builtin_id in [
        "export-web-2048-jpeg",
        "export-print-full-png",
        "export-instagram-webp",
        "export-client-proof",
    ] {
        let err = service
            .delete_export_preset(builtin_id)
            .expect_err("Built-in export preset deletion MUST be rejected");
        assert_eq!(err, "Cannot delete built-in export preset");
    }

    // Delete user presets
    assert!(service.delete_export_preset(&custom.id).unwrap());
    assert!(!service.delete_export_preset(&custom.id).unwrap());
    assert!(service.delete_export_preset(&min_q.id).unwrap());
    assert_eq!(service.list_export_presets().unwrap().len(), 4);

    // --- (c) Legacy Sprint 1-7 EditSettings JSON backward compatibility & Sprint 8 clamping ---
    let legacy_json = r#"{"exposure": 0.4, "contrast": 12.0, "calBlueHue": -20.0}"#;
    let legacy: EditSettings = serde_json::from_str(legacy_json).unwrap();
    assert_eq!(legacy.nr_luminance, 0.0);
    assert_eq!(legacy.nr_color, 0.0);
    assert!(!legacy.has_denoise_edits());

    let nr_edits = EditSettings {
        nr_luminance: 65.0,
        nr_color: 40.0,
        ..Default::default()
    };
    assert!(nr_edits.has_denoise_edits());
    assert!(nr_edits.has_edits());
    let nr_json = serde_json::to_value(&nr_edits).unwrap();
    assert_eq!(nr_json["nrLuminance"], 65.0);
    assert_eq!(nr_json["nrColor"], 40.0);

    let wild_nr = EditSettings {
        nr_luminance: 180.0,
        nr_color: -25.0,
        ..Default::default()
    }
    .clamped();
    assert_eq!(wild_nr.nr_luminance, 100.0);
    assert_eq!(wild_nr.nr_color, 0.0);

    let nan_nr = EditSettings {
        nr_luminance: f64::NAN,
        nr_color: f64::INFINITY,
        ..Default::default()
    }
    .clamped();
    assert_eq!(nan_nr.nr_luminance, 0.0);
    assert_eq!(nan_nr.nr_color, 0.0);
    assert!(nan_nr.is_identity());
}

#[test]
fn test_sprint8_ac82_bilateral_luminance_nr_ycbcr_color_nr_and_immutability() {
    // --- (a) BT.601 YCbCr round-trip & radius calculation ---
    assert_eq!(denoise_radius_px(200, 120), 1);
    assert_eq!(denoise_radius_px(2000, 1333), 3);
    for (r, g, b) in [
        (0.5, 0.5, 0.5),
        (0.8, 0.3, 0.2),
        (0.2, 0.7, 0.4),
        (0.15, 0.35, 0.85),
    ] {
        let (y, cb, cr) = rgb_to_ycbcr(r, g, b);
        let (rr, gg, bb) = ycbcr_to_rgb(y, cb, cr);
        assert!((rr - r).abs() < 1e-4);
        assert!((gg - g).abs() < 1e-4);
        assert!((bb - b).abs() < 1e-4);
    }

    let (_tmp, service) = setup_service();
    let media_dir = TempDir::new().unwrap();
    let export_dir = TempDir::new().unwrap();

    // Deterministic LCG helper for reproducible pseudo-Gaussian noise (zero RNG crate needed)
    let mut seed: u64 = 0x5EED_8808_1234_5678;
    let mut next_unit = || -> f64 {
        seed = seed
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        ((seed >> 33) as f64) / ((1u64 << 31) as f64)
    };
    let mut next_gaussian_approx = || -> f64 {
        // Central limit sum of 4 uniforms in [-1, 1] -> approx N(0, 1)
        (next_unit() + next_unit() + next_unit() + next_unit() - 2.0) * 1.2
    };

    // --- (b) Luminance NR fixture: left half noisy flat gray (128 ± ~14), right half clean step edge (40 | 220) ---
    let (lw, lh) = (200u32, 120u32);
    let mut luma_img = RgbImage::new(lw, lh);
    for y in 0..lh {
        for x in 0..lw {
            if x < 100 {
                let n = (next_gaussian_approx() * 14.0).round();
                let v = (128.0 + n).clamp(10.0, 245.0) as u8;
                luma_img.put_pixel(x, y, Rgb([v, v, v]));
            } else if x < 150 {
                luma_img.put_pixel(x, y, Rgb([40, 40, 40]));
            } else {
                luma_img.put_pixel(x, y, Rgb([220, 220, 220]));
            }
        }
    }
    let luma_path = media_dir.path().join("s8_luma_noise.png");
    DynamicImage::ImageRgb8(luma_img.clone())
        .save(&luma_path)
        .unwrap();
    let luma_hash = sha256_file(&luma_path);

    // --- (c) Color NR fixture: constant Y = 0.50 with high-frequency red/blue chroma speckle ---
    let (cw, ch) = (160u32, 120u32);
    let mut chroma_img = RgbImage::new(cw, ch);
    for y in 0..ch {
        for x in 0..cw {
            let cb = (next_gaussian_approx() * 0.08).clamp(-0.14, 0.14) as f32;
            let cr = (next_gaussian_approx() * 0.08).clamp(-0.14, 0.14) as f32;
            let (r, g, b) = ycbcr_to_rgb(0.50, cb, cr);
            chroma_img.put_pixel(
                x,
                y,
                Rgb([
                    (r * 255.0).round() as u8,
                    (g * 255.0).round() as u8,
                    (b * 255.0).round() as u8,
                ]),
            );
        }
    }
    let chroma_path = media_dir.path().join("s8_chroma_noise.png");
    DynamicImage::ImageRgb8(chroma_img.clone())
        .save(&chroma_path)
        .unwrap();
    let chroma_hash = sha256_file(&chroma_path);

    let imported = service
        .import_folder(media_dir.path().to_str().unwrap())
        .unwrap();
    assert_eq!(imported.imported_count, 2);
    let luma_photo = imported
        .photos
        .iter()
        .find(|p| p.file_name == "s8_luma_noise.png")
        .unwrap()
        .clone();
    let chroma_photo = imported
        .photos
        .iter()
        .find(|p| p.file_name == "s8_chroma_noise.png")
        .unwrap()
        .clone();

    // Export Luminance NR = 100
    service
        .update_photo_edits(
            &luma_photo.id,
            EditSettings {
                nr_luminance: 100.0,
                ..Default::default()
            },
        )
        .unwrap();
    let luma_out = export_dir.path().join("s8_luma_nr100.png");
    service
        .export_photo(
            &luma_photo.id,
            ExportOptions {
                format: ExportFormat::Png,
                quality: 100,
                output_path: luma_out.to_string_lossy().to_string(),
                max_edge: None,
                watermark: None,
                include_exif: true,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .unwrap();
    let dec_luma = image::open(&luma_out).unwrap().to_rgb8();

    let region_luma_var = |img: &RgbImage| -> f64 {
        let mut vals = Vec::new();
        for y in 8..(lh - 8) {
            for x in 8..92 {
                let p = img.get_pixel(x, y).0;
                let l =
                    (0.2126 * p[0] as f64 + 0.7152 * p[1] as f64 + 0.0722 * p[2] as f64) / 255.0;
                vals.push(l);
            }
        }
        let mean = vals.iter().sum::<f64>() / vals.len() as f64;
        vals.iter().map(|v| (v - mean).powi(2)).sum::<f64>() / vals.len() as f64
    };

    let var_before = region_luma_var(&luma_img);
    let var_after = region_luma_var(&dec_luma);
    let luma_reduction = (var_before - var_after) / var_before;
    assert!(
        luma_reduction >= 0.30,
        "nrLuminance=100 must reduce flat-region noise variance by >= 30%, got {:.1}% (before={:.6}, after={:.6})",
        luma_reduction * 100.0,
        var_before,
        var_after
    );

    // Sharp step edge at x=149 (40) vs x=150 (220) must be preserved by bilateral range weight
    let edge_left = dec_luma.get_pixel(149, 60).0[0];
    let edge_right = dec_luma.get_pixel(150, 60).0[0];
    assert!(
        edge_left <= 44 && edge_right >= 216,
        "Bilateral Luminance NR must preserve sharp step edge (40 | 220), got ({} | {})",
        edge_left,
        edge_right
    );

    // Export Color NR = 100
    service
        .update_photo_edits(
            &chroma_photo.id,
            EditSettings {
                nr_color: 100.0,
                ..Default::default()
            },
        )
        .unwrap();
    let chroma_out = export_dir.path().join("s8_chroma_nr100.png");
    service
        .export_photo(
            &chroma_photo.id,
            ExportOptions {
                format: ExportFormat::Png,
                quality: 100,
                output_path: chroma_out.to_string_lossy().to_string(),
                max_edge: None,
                watermark: None,
                include_exif: true,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .unwrap();
    let dec_chroma = image::open(&chroma_out).unwrap().to_rgb8();

    let region_chroma_var = |img: &RgbImage| -> f64 {
        let mut cbs = Vec::new();
        let mut crs = Vec::new();
        for y in 8..(ch - 8) {
            for x in 8..(cw - 8) {
                let p = img.get_pixel(x, y).0;
                let (_, cb, cr) = rgb_to_ycbcr(
                    p[0] as f32 / 255.0,
                    p[1] as f32 / 255.0,
                    p[2] as f32 / 255.0,
                );
                cbs.push(cb as f64);
                crs.push(cr as f64);
            }
        }
        let mean_cb = cbs.iter().sum::<f64>() / cbs.len() as f64;
        let mean_cr = crs.iter().sum::<f64>() / crs.len() as f64;
        let v_cb = cbs.iter().map(|v| (v - mean_cb).powi(2)).sum::<f64>() / cbs.len() as f64;
        let v_cr = crs.iter().map(|v| (v - mean_cr).powi(2)).sum::<f64>() / crs.len() as f64;
        v_cb + v_cr
    };

    let cvar_before = region_chroma_var(&chroma_img);
    let cvar_after = region_chroma_var(&dec_chroma);
    let chroma_reduction = (cvar_before - cvar_after) / cvar_before;
    assert!(
        chroma_reduction >= 0.40,
        "nrColor=100 must reduce chroma speckle variance by >= 40%, got {:.1}% (before={:.6}, after={:.6})",
        chroma_reduction * 100.0,
        cvar_before,
        cvar_after
    );

    // Luminance Y must remain unchanged (<= 2/255) across interior pixels
    let mut max_y_diff = 0.0_f32;
    for y in 8..(ch - 8) {
        for x in 8..(cw - 8) {
            let p0 = chroma_img.get_pixel(x, y).0;
            let p1 = dec_chroma.get_pixel(x, y).0;
            let (y0, _, _) = rgb_to_ycbcr(
                p0[0] as f32 / 255.0,
                p0[1] as f32 / 255.0,
                p0[2] as f32 / 255.0,
            );
            let (y1, _, _) = rgb_to_ycbcr(
                p1[0] as f32 / 255.0,
                p1[1] as f32 / 255.0,
                p1[2] as f32 / 255.0,
            );
            max_y_diff = max_y_diff.max((y1 - y0).abs());
        }
    }
    assert!(
        max_y_diff <= 2.0 / 255.0,
        "Color NR must preserve luminance Y within <= 2/255, got {:.6} ({:.2}/255)",
        max_y_diff,
        max_y_diff * 255.0
    );

    // Direct RGBA alpha preservation & no-op check
    let mut rgba_buf = [120u8, 130, 140, 199].repeat(16);
    apply_denoise_in_place(&mut rgba_buf, 4, 4, 4, 0.0, 0.0);
    assert_eq!(&rgba_buf[0..4], &[120, 130, 140, 199]);
    apply_denoise_in_place(&mut rgba_buf, 4, 4, 4, 80.0, 80.0);
    for px in rgba_buf.chunks_exact(4) {
        assert_eq!(px[3], 199, "Alpha channel must remain untouched by denoise");
    }

    // --- (d) Original source files remain 100% immutable (SHA-256 verified) ---
    assert_eq!(sha256_file(&luma_path), luma_hash);
    assert_eq!(sha256_file(&chroma_path), chroma_hash);
}

fn encode_test_jpeg(img: &RgbImage, quality: u8) -> Vec<u8> {
    let mut buf = Vec::new();
    let encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut buf, quality);
    img.write_with_encoder(encoder)
        .expect("JPEG encoding for synthetic CR3 fixture must succeed");
    buf
}

struct CountingSeekReader<R> {
    inner: R,
    bytes_read: usize,
}

impl<R: Read> Read for CountingSeekReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let n = self.inner.read(buf)?;
        self.bytes_read += n;
        Ok(n)
    }
}

impl<R: Seek> Seek for CountingSeekReader<R> {
    fn seek(&mut self, pos: SeekFrom) -> io::Result<u64> {
        self.inner.seek(pos)
    }
}

#[test]
fn test_sprint9_ac91_cr3_extension_registration_and_color_matrix() {
    // 1. Canon .CR3 extension registration (case-insensitive)
    for (file, ext) in [("IMG_0001.CR3", "CR3"), ("r50_shot.cr3", ".cr3")] {
        let p = Path::new(file);
        assert!(
            is_raw_extension(ext),
            "is_raw_extension must accept '{}'",
            ext
        );
        assert!(
            is_supported_extension(ext),
            "is_supported_extension must accept '{}'",
            ext
        );
        assert!(is_raw_path(p), "is_raw_path must accept '{}'", file);
        assert_eq!(raw_format_for_path(p), Some("cr3"));
        assert_eq!(supported_format_for_path(p), Some("cr3"));
    }
    assert!(is_supported_extension("jpeg"));
    assert!(!is_supported_extension("txt"));
    assert!(!is_raw_extension("jpg"));

    // 2. Canon EOS R50 D65 color matrix -> white-preserving Camera RGB -> linear sRGB 3x3
    let r50_xyz_to_cam = [
        [0.9269_f32, -0.2012, -0.1107],
        [-0.3990, 1.1762, 0.2527],
        [-0.0569, 0.2093, 0.4913],
    ];
    let cam_to_srgb = compute_cam_to_srgb_from_xyz_to_cam(r50_xyz_to_cam);
    assert_ne!(
        cam_to_srgb, IDENTITY_3X3,
        "EOS R50 color matrix must produce a non-identity Camera->sRGB transform"
    );
    for (row_idx, row) in cam_to_srgb.iter().enumerate() {
        let row_sum = row[0] + row[1] + row[2];
        assert!(
            (row_sum - 1.0).abs() < 1e-4,
            "Row {} of cam_to_srgb must preserve D65 white (sum == 1.0), got {}",
            row_idx,
            row_sum
        );
    }

    // Singular / zero matrix falls back safely to IDENTITY_3X3
    assert_eq!(
        compute_cam_to_srgb_from_xyz_to_cam([[0.0; 3]; 3]),
        IDENTITY_3X3
    );
}

#[test]
fn test_sprint9_ac92_cr3_isobmff_exif_streaming_mdat_skip_and_fast_thumbnail() {
    let preview_img = create_colorful_rgb_image(320, 213);
    let thumb_img = create_colorful_rgb_image(160, 106);
    let preview_jpeg = encode_test_jpeg(&preview_img, 90);
    let thumb_jpeg = encode_test_jpeg(&thumb_img, 80);

    // 1. Verify BOTH Little-Endian (II) and Big-Endian (MM) CR3 fixtures with a 2 MiB `mdat` box
    //    skipped in O(1) via streaming `Seek`.
    let mdat_bytes = 2 * 1024 * 1024;
    for be in [false, true] {
        let fixture = build_synthetic_cr3_fixture_with_mdat(
            be,
            &preview_jpeg,
            &thumb_jpeg,
            320,
            213,
            mdat_bytes,
        );
        assert!(is_cr3_bytes(&fixture));

        let mut reader = CountingSeekReader {
            inner: Cursor::new(&fixture),
            bytes_read: 0,
        };
        let meta = parse_cr3_metadata_reader(&mut reader);
        assert!(meta.is_cr3);
        assert_eq!(meta.width, 320);
        assert_eq!(meta.height, 213);
        assert_eq!(meta.exif.camera_make.as_deref(), Some("Canon"));
        assert_eq!(meta.exif.camera_model.as_deref(), Some("Canon EOS R50"));
        assert_eq!(
            meta.exif.lens.as_deref(),
            Some("RF-S18-45mm F4.5-6.3 IS STM")
        );
        assert_eq!(meta.exif.iso, Some(200));
        assert_eq!(meta.exif.shutter_speed.as_deref(), Some("1/500"));
        assert_eq!(meta.exif.aperture, Some(5.6));
        assert_eq!(meta.exif.focal_length, Some(35.0));
        assert_eq!(meta.captured_at.as_deref(), Some("2026-05-14T16:42:10Z"));
        assert!(
            reader.bytes_read < 8192,
            "Streaming CR3 box walker must skip 2 MiB mdat in O(1) (be={}), but read {} bytes",
            be,
            reader.bytes_read
        );

        let extracted_prvw =
            extract_cr3_preview_jpeg(&fixture).expect("PRVW JPEG must be extracted");
        assert_eq!(extracted_prvw, preview_jpeg);
        let extracted_thmb =
            extract_cr3_thumbnail_jpeg(&fixture).expect("THMB JPEG must be extracted");
        assert_eq!(extracted_thmb, thumb_jpeg);
    }

    // 2. Import synthetic Canon EOS R50 .CR3 file through CatalogService + verify Smart Collection
    //    and fast embedded thumbnailing.
    let media_dir = TempDir::new().unwrap();
    let cr3_path = media_dir.path().join("EOS_R50_0042.CR3");
    let cr3_bytes = build_synthetic_cr3_fixture_with_mdat(
        false,
        &preview_jpeg,
        &thumb_jpeg,
        320,
        213,
        512 * 1024,
    );
    fs::write(&cr3_path, &cr3_bytes).unwrap();
    let cr3_hash = sha256_file(&cr3_path);

    let (_svc_tmp, service) = setup_service();
    let imported = service
        .import_folder(media_dir.path().to_str().unwrap())
        .expect("import_folder must import Canon EOS R50 .CR3 cleanly");
    assert_eq!(imported.imported_count, 1);
    assert_eq!(imported.skipped_count, 0);

    let photo = &imported.photos[0];
    assert_eq!(photo.format, "cr3");
    assert_eq!(photo.width, 320);
    assert_eq!(photo.height, 213);
    assert_eq!(photo.exif.camera_make.as_deref(), Some("Canon"));
    assert_eq!(photo.exif.camera_model.as_deref(), Some("Canon EOS R50"));
    assert_eq!(
        photo.exif.lens.as_deref(),
        Some("RF-S18-45mm F4.5-6.3 IS STM")
    );
    assert_eq!(photo.exif.iso, Some(200));
    assert_eq!(photo.exif.shutter_speed.as_deref(), Some("1/500"));
    assert_eq!(photo.exif.aperture, Some(5.6));
    assert_eq!(photo.exif.focal_length, Some(35.0));
    assert_eq!(photo.captured_at.as_deref(), Some("2026-05-14T16:42:10Z"));

    // Built-in "Unedited RAWs" Smart Collection must match the newly imported .CR3
    let smart_collections = service
        .list_smart_collections()
        .expect("list_smart_collections must succeed");
    let unedited_raws = smart_collections
        .iter()
        .find(|sc| sc.id == "smart-unedited-raws")
        .expect("Built-in 'Unedited RAWs' smart collection must exist");
    assert_eq!(
        unedited_raws.photo_count, 1,
        "Unedited Canon .CR3 must appear in 'Unedited RAWs' smart collection"
    );

    // Fast CR3 thumbnail extraction (THMB/PRVW path)
    let thumb = service
        .get_photo_thumbnail(&photo.id)
        .expect("get_photo_thumbnail must succeed for .CR3");
    assert_eq!(thumb.mime_type, "image/jpeg");
    assert!(thumb.width > 0 && thumb.width <= 400);
    assert!(thumb.height > 0 && thumb.height <= 400);
    assert!(thumb.data_url.starts_with("data:image/jpeg;base64,"));
    assert!(thumb.cache_path.is_some());

    // Corrupt / non-CR3 input fails gracefully without panicking
    let corrupt_cr3 = media_dir.path().join("corrupt.cr3");
    fs::write(&corrupt_cr3, b"NOT A VALID ISOBMFF CR3 FILE").unwrap();
    assert!(!is_cr3_bytes(b"NOT A VALID ISOBMFF CR3 FILE"));
    assert!(extract_cr3_preview_jpeg(b"NOT A VALID ISOBMFF CR3 FILE").is_none());
    assert!(decode_raw_image(&corrupt_cr3).is_err());
    assert!(read_raw_dimensions(&corrupt_cr3).is_err());

    // Source .CR3 remains 100% immutable
    assert_eq!(sha256_file(&cr3_path), cr3_hash);
}

#[test]
fn test_sprint9_ac93_camera_profile_legacy_json_xmp_and_cr3_export_immutability() {
    // 1. Legacy Sprint 1-8 EditSettings JSON without `cameraProfile` deserializes to Standard
    let legacy_json = r#"{"temperature":0.0,"tint":0.0,"exposure":0.0,"contrast":0.0}"#;
    let legacy_edits: EditSettings =
        serde_json::from_str(legacy_json).expect("Legacy EditSettings JSON must deserialize");
    assert_eq!(legacy_edits.camera_profile, CameraProfile::Standard);
    assert!(!legacy_edits.has_camera_profile_edit());
    assert!(legacy_edits.is_identity());

    // 2. CameraProfile::Standard is an exact identity fast-skip
    for (r, g, b) in [(0.2_f32, 0.5, 0.8), (0.75, 0.3, 0.15), (0.0, 1.0, 0.5)] {
        assert_eq!(
            apply_camera_profile(r, g, b, CameraProfile::Standard),
            (r, g, b),
            "CameraProfile::Standard must be an exact mathematical identity"
        );
    }

    // 3. CameraProfile::Monochrome produces exact grayscale (R == G == B) and Landscape boosts chroma
    let mono_px = apply_camera_profile(0.75, 0.42, 0.20, CameraProfile::Monochrome);
    assert!(
        (mono_px.0 - mono_px.1).abs() < 1e-6 && (mono_px.1 - mono_px.2).abs() < 1e-6,
        "Monochrome profile must produce R == G == B, got {:?}",
        mono_px
    );
    let std_chroma = 0.75_f32 - 0.20_f32;
    let land_px = apply_camera_profile(0.75, 0.42, 0.20, CameraProfile::Landscape);
    let land_chroma =
        land_px.0.max(land_px.1.max(land_px.2)) - land_px.0.min(land_px.1.min(land_px.2));
    assert!(
        land_chroma > std_chroma,
        "Landscape profile must visibly increase color chroma ({} > {})",
        land_chroma,
        std_chroma
    );

    // 4. End-to-end Canon EOS R50 .CR3 import -> CameraProfile::Monochrome edit -> XMP -> Export
    let preview_img = create_colorful_rgb_image(320, 213);
    let thumb_img = create_colorful_rgb_image(160, 106);
    let cr3_bytes = build_synthetic_cr3_fixture(
        false,
        &encode_test_jpeg(&preview_img, 92),
        &encode_test_jpeg(&thumb_img, 80),
        320,
        213,
    );

    let media_dir = TempDir::new().unwrap();
    let export_dir = TempDir::new().unwrap();
    let cr3_path = media_dir.path().join("DK_005_Atrium_R50.CR3");
    fs::write(&cr3_path, &cr3_bytes).unwrap();
    let cr3_hash_before = sha256_file(&cr3_path);

    let (_svc_tmp, service) = setup_service();
    let imported = service
        .import_folder(media_dir.path().to_str().unwrap())
        .expect("import_folder must import .CR3");
    let photo_id = imported.photos[0].id.clone();

    // Apply CameraProfile::Monochrome edit
    let mono_edits = EditSettings {
        camera_profile: CameraProfile::Monochrome,
        ..Default::default()
    };
    assert!(mono_edits.has_camera_profile_edit());
    assert!(mono_edits.has_edits());

    let updated = service
        .update_photo_edits(&photo_id, mono_edits)
        .expect("update_photo_edits must persist CameraProfile::Monochrome");
    assert_eq!(updated.edits.camera_profile, CameraProfile::Monochrome);

    // Once edited, photo leaves "Unedited RAWs" Smart Collection
    let smart_after = service.list_smart_collections().unwrap();
    let unedited_raws = smart_after
        .iter()
        .find(|sc| sc.id == "smart-unedited-raws")
        .unwrap();
    assert_eq!(
        unedited_raws.photo_count, 0,
        "Edited .CR3 with Monochrome CameraProfile must leave 'Unedited RAWs'"
    );

    // XMP sidecar serialization & CRS fallback parsing for CameraProfile
    let xmp_xml = serialize_xmp_sidecar(&updated).expect("serialize_xmp_sidecar must succeed");
    assert!(
        xmp_xml.contains("crs:CameraProfile=\"Camera Monochrome\""),
        "XMP sidecar must serialize crs:CameraProfile"
    );
    let parsed_full = parse_xmp_sidecar(&xmp_xml).expect("parse_xmp_sidecar must succeed");
    assert_eq!(
        parsed_full.edits.as_ref().unwrap().camera_profile,
        CameraProfile::Monochrome
    );

    let crs_only_xmp = r#"<x:xmpmeta xmlns:x="adobe:ns:meta/">
        <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
            <rdf:Description rdf:about="" xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/" crs:CameraProfile="Camera Landscape" crs:Exposure2012="0.50" />
        </rdf:RDF>
    </x:xmpmeta>"#;
    let parsed_crs =
        parse_xmp_sidecar(crs_only_xmp).expect("CRS-only XMP fallback must parse CameraProfile");
    assert_eq!(
        parsed_crs.edits.as_ref().unwrap().camera_profile,
        CameraProfile::Landscape
    );

    // Export edited .CR3 to PNG and verify exact grayscale (R == G == B)
    let png_out = export_dir.path().join("DK_005_Atrium_R50_mono.png");
    let png_export = service
        .export_photo(
            &photo_id,
            ExportOptions {
                format: ExportFormat::Png,
                quality: 95,
                output_path: png_out.to_string_lossy().to_string(),
                max_edge: None,
                watermark: None,
                include_exif: true,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .expect("export_photo (PNG) must succeed for edited .CR3");
    assert_eq!(png_export.width, 320);
    assert_eq!(png_export.height, 213);
    assert!(png_export.file_size > 0);

    let exported_png = image::open(&png_export.output_path)
        .expect("exported PNG must be readable")
        .to_rgb8();
    for px in exported_png.pixels() {
        assert!(
            px[0] == px[1] && px[1] == px[2],
            "Monochrome .CR3 export must have R == G == B for every pixel, got {:?}",
            px
        );
    }

    // Export edited .CR3 to JPEG as well
    let jpg_out = export_dir.path().join("DK_005_Atrium_R50_web.jpg");
    let jpg_export = service
        .export_photo(
            &photo_id,
            ExportOptions {
                format: ExportFormat::Jpeg,
                quality: 92,
                output_path: jpg_out.to_string_lossy().to_string(),
                max_edge: None,
                watermark: None,
                include_exif: true,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .expect("export_photo (JPEG) must succeed for edited .CR3");
    assert_eq!(jpg_export.width, 320);
    assert_eq!(jpg_export.height, 213);
    assert!(jpg_export.file_size > 0);

    // Verify original .CR3 file SHA-256 hash is 100% immutable!
    assert_eq!(
        sha256_file(&cr3_path),
        cr3_hash_before,
        "Original Canon .CR3 file MUST remain 100% byte-for-byte immutable"
    );
}

#[test]
fn test_sprint10_ac10_1_super_resolution_ibp_sobel_onnx_and_immutability() {
    use image::imageops::FilterType;

    // --- (a) JSON camelCase wire contract for SuperResScale / SuperResolutionOptions / Result ---
    assert_eq!(serde_json::to_value(SuperResScale::X2).unwrap(), 2);
    assert_eq!(serde_json::to_value(SuperResScale::X4).unwrap(), 4);
    assert_eq!(
        serde_json::from_str::<SuperResScale>("2").unwrap(),
        SuperResScale::X2
    );
    assert_eq!(
        serde_json::from_str::<SuperResScale>("4").unwrap(),
        SuperResScale::X4
    );
    assert!(serde_json::from_str::<SuperResScale>("3").is_err());

    let default_opts: SuperResOptions = serde_json::from_str("{}").unwrap();
    assert_eq!(default_opts.scale, SuperResScale::X2);
    assert_eq!(default_opts.denoise_strength, 25.0);
    assert_eq!(default_opts.sharpen_strength, 55.0);
    assert_eq!(default_opts.onnx_model_path, None);

    let opts_json = serde_json::to_value(&default_opts).unwrap();
    assert_eq!(opts_json["scale"], 2);
    assert_eq!(opts_json["denoiseStrength"], 25.0);
    assert_eq!(opts_json["sharpenStrength"], 55.0);

    // --- (b) Pure-Rust ONNX ModelProto protobuf header validator ---
    let mut synthetic_onnx = Vec::new();
    // field 1 (ir_version, varint) = 8
    synthetic_onnx.extend_from_slice(&[0x08, 0x08]);
    // field 2 (producer_name, length-delimited) = "Real-ESRGAN"
    let producer = b"Real-ESRGAN";
    synthetic_onnx.push(0x12);
    synthetic_onnx.push(producer.len() as u8);
    synthetic_onnx.extend_from_slice(producer);
    // field 7 (graph, length-delimited) = 4 dummy bytes
    synthetic_onnx.extend_from_slice(&[0x3A, 0x04, 0x0A, 0x02, 0x67, 0x30]);

    let info: OnnxModelInfo = validate_onnx_bytes(&synthetic_onnx, synthetic_onnx.len() as u64)
        .expect("Valid synthetic ONNX ModelProto header must pass");
    assert!(info.valid);
    assert_eq!(info.ir_version, Some(8));
    assert_eq!(info.producer_name.as_deref(), Some("Real-ESRGAN"));
    assert_eq!(info.file_size, synthetic_onnx.len() as u64);

    assert!(validate_onnx_bytes(&[], 0).is_err());
    assert!(validate_onnx_bytes(b"not a valid onnx protobuf", 25).is_err());
    assert!(validate_onnx_bytes(&[0x08, 0x00], 2).is_err()); // ir_version == 0 invalid

    // --- (c) IBP + Sobel Edge-Guided Detail Synthesis sharpness vs plain bilinear without halos ---
    let mut edge_img = RgbImage::new(64, 48);
    for y in 0..48 {
        for x in 0..64 {
            let v = if x < 32 { 45u8 } else { 205u8 };
            edge_img.put_pixel(x, y, Rgb([v, v, v]));
        }
    }
    let dyn_edge = DynamicImage::ImageRgb8(edge_img.clone());
    let sr_2x = upscale_image_super_res(
        &dyn_edge,
        &SuperResolutionOptions {
            scale: SuperResScale::X2,
            denoise_strength: 0.0,
            sharpen_strength: 60.0,
            onnx_model_path: None,
        },
    )
    .expect("2x super resolution must succeed")
    .to_rgb8();
    assert_eq!(sr_2x.dimensions(), (128, 96));

    let bilinear_2x = dyn_edge
        .resize_exact(128, 96, FilterType::Triangle)
        .to_rgb8();
    let max_edge_grad = |img: &RgbImage| -> i32 {
        let mut best = 0i32;
        for x in 56..72 {
            let a = img.get_pixel(x, 24)[0] as i32;
            let b = img.get_pixel(x + 1, 24)[0] as i32;
            best = best.max((b - a).abs());
        }
        best
    };
    let sr_grad = max_edge_grad(&sr_2x);
    let bil_grad = max_edge_grad(&bilinear_2x);
    assert!(
        sr_grad > bil_grad,
        "IBP + Sobel SR edge gradient ({}) must exceed plain bilinear ({})",
        sr_grad,
        bil_grad
    );

    let (mut min_px, mut max_px) = (255u8, 0u8);
    for px in sr_2x.pixels() {
        min_px = min_px.min(px[0]);
        max_px = max_px.max(px[0]);
    }
    assert!(
        min_px >= 10 && max_px <= 245,
        "Halo-free overshoot clamp must prevent clipping halos on [45, 205] edge (got [{}, {}])",
        min_px,
        max_px
    );

    // --- (d) Full IPC service workflow: 2x & 4x enhance_photo_super_res + ONNX + SHA-256 immutability ---
    let media_dir = TempDir::new().unwrap();
    let src_path = media_dir.path().join("DK_Night_Edge.png");
    edge_img.save(&src_path).unwrap();
    let orig_hash = sha256_file(&src_path);

    let onnx_path = media_dir.path().join("realesrgan_x2.onnx");
    fs::write(&onnx_path, &synthetic_onnx).unwrap();
    let file_onnx = validate_onnx_header(&onnx_path).expect("ONNX file header must validate");
    assert!(file_onnx.valid);
    assert!(validate_onnx_header(&src_path).is_err());

    let (_svc_tmp, service) = setup_service();
    let imported = service
        .import_folder(media_dir.path().to_str().unwrap())
        .expect("import_folder must succeed");
    assert_eq!(imported.imported_count, 1);
    let photo_id = imported.photos[0].id.clone();

    service
        .update_photo_metadata(
            &photo_id,
            PhotoMetadataPatch {
                rating: Some(4),
                flag: Some(Flag::Pick),
                color_label: Some(ColorLabel::Blue),
            },
        )
        .unwrap();
    service
        .add_keywords(&photo_id, vec!["astro".to_string(), "night".to_string()])
        .unwrap();
    service
        .update_photo_edits(
            &photo_id,
            EditSettings {
                exposure: 0.65,
                nr_night_mode: true,
                nr_luminance: 65.0,
                nr_color: 80.0,
                nr_detail: 60.0,
                nr_smoothness: 75.0,
                ..Default::default()
            },
        )
        .unwrap();

    let res_2x: SuperResResult = service
        .enhance_photo_super_res(
            &photo_id,
            SuperResolutionOptions {
                scale: SuperResScale::X2,
                denoise_strength: 25.0,
                sharpen_strength: 55.0,
                onnx_model_path: Some(onnx_path.to_string_lossy().to_string()),
            },
        )
        .expect("2x enhance_photo_super_res must succeed");
    assert_eq!(res_2x.source_photo_id, photo_id);
    assert_eq!(res_2x.scale, SuperResScale::X2);
    assert_eq!(res_2x.engine_used, "edge-ibp");
    assert_eq!(res_2x.photo.width, 128);
    assert_eq!(res_2x.photo.height, 96);
    assert_eq!(res_2x.photo.file_name, "DK_Night_Edge_Enhanced-SR2x.png");
    assert_eq!(res_2x.photo.rating, 4);
    assert_eq!(res_2x.photo.flag, Flag::Pick);
    assert_eq!(res_2x.photo.color_label, ColorLabel::Blue);
    assert_eq!(res_2x.photo.edits.exposure, 0.65);
    assert!(res_2x.photo.edits.nr_night_mode);
    assert!(res_2x.photo.keywords.contains(&"astro".to_string()));
    assert!(res_2x.photo.keywords.contains(&"night".to_string()));

    let res_2x_json = serde_json::to_value(&res_2x).unwrap();
    assert_eq!(res_2x_json["sourcePhotoId"], photo_id);
    assert_eq!(res_2x_json["scale"], 2);
    assert_eq!(res_2x_json["engineUsed"], "edge-ibp");
    assert!(res_2x_json["durationMs"].is_u64());

    let disk_2x = image::open(&res_2x.photo.file_path).unwrap();
    assert_eq!((disk_2x.width(), disk_2x.height()), (128, 96));

    let res_4x: SuperResolutionResult = service
        .enhance_photo_super_res(
            &photo_id,
            SuperResolutionOptions {
                scale: SuperResScale::X4,
                denoise_strength: 10.0,
                sharpen_strength: 50.0,
                onnx_model_path: None,
            },
        )
        .expect("4x enhance_photo_super_res must succeed");
    assert_eq!(res_4x.scale, SuperResScale::X4);
    assert_eq!(res_4x.photo.width, 256);
    assert_eq!(res_4x.photo.height, 192);
    assert_eq!(res_4x.photo.file_name, "DK_Night_Edge_Enhanced-SR4x.png");
    let disk_4x = image::open(&res_4x.photo.file_path).unwrap();
    assert_eq!((disk_4x.width(), disk_4x.height()), (256, 192));

    assert_eq!(service.list_photos(None).unwrap().len(), 3);
    assert_eq!(
        sha256_file(&src_path),
        orig_hash,
        "Original source photo MUST remain 100% byte-for-byte immutable"
    );
}

#[test]
fn test_sprint10_ac10_2_night_denoise_backward_compat_variance_and_star_retention() {
    // --- (a) Legacy Sprint 1-9 EditSettings JSON deserializes with nrDetail=50, nrSmoothness=50, nrNightMode=false ---
    let legacy_json = r#"{"exposure": 0.25, "nrLuminance": 0.0, "nrColor": 0.0}"#;
    let legacy: EditSettings = serde_json::from_str(legacy_json).unwrap();
    assert_eq!(legacy.nr_detail, 50.0);
    assert_eq!(legacy.nr_smoothness, 50.0);
    assert!(!legacy.nr_night_mode);
    assert!(!legacy.has_denoise_edits());

    let empty_legacy: EditSettings = serde_json::from_str("{}").unwrap();
    assert_eq!(empty_legacy.nr_detail, 50.0);
    assert_eq!(empty_legacy.nr_smoothness, 50.0);
    assert!(!empty_legacy.nr_night_mode);
    assert!(empty_legacy.is_identity());

    let clamped_wild = EditSettings {
        nr_detail: 140.0,
        nr_smoothness: -12.0,
        nr_night_mode: true,
        ..Default::default()
    }
    .clamped();
    assert_eq!(clamped_wild.nr_detail, 100.0);
    assert_eq!(clamped_wild.nr_smoothness, 0.0);
    assert!(clamped_wild.nr_night_mode);
    assert!(clamped_wild.has_denoise_edits());
    assert!(clamped_wild.has_edits());

    let clamped_nan = EditSettings {
        nr_detail: f64::NAN,
        nr_smoothness: f64::INFINITY,
        ..Default::default()
    }
    .clamped();
    assert_eq!(clamped_nan.nr_detail, 50.0);
    assert_eq!(clamped_nan.nr_smoothness, 50.0);
    assert!(clamped_nan.is_identity());

    // --- (b) Synthetic high-ISO night sky with chroma blotches, luma noise, and a sharp bright star ---
    let (w, h) = (128usize, 96usize);
    let (star_x, star_y) = (64usize, 44usize);
    let mut noisy = vec![0u8; w * h * 3];

    let mut seed: u32 = 0x5A17_9C21;
    let mut next_signed = || -> i32 {
        seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        ((seed >> 24) as i32) - 128
    };

    for y in 0..h {
        for x in 0..w {
            let idx = (y * w + x) * 3;
            if x == star_x && y == star_y {
                noisy[idx] = 250;
                noisy[idx + 1] = 248;
                noisy[idx + 2] = 240;
            } else if y >= 76 {
                // Crisp bright architectural roofline
                noisy[idx] = 212;
                noisy[idx + 1] = 214;
                noisy[idx + 2] = 220;
            } else {
                // Dark night sky with 2x2 chroma blotches + per-pixel high-ISO luminance grain
                let bx = (x / 2) as u32;
                let by = (y / 2) as u32;
                let blotch_hash = bx
                    .wrapping_mul(374_761_393)
                    .wrapping_add(by.wrapping_mul(668_265_263))
                    .rotate_left(13);
                let chroma_r = ((blotch_hash & 0xFF) as i32 - 128) * 26 / 128;
                let chroma_b = (((blotch_hash >> 8) & 0xFF) as i32 - 128) * 28 / 128;
                let luma_n = next_signed() * 14 / 128;

                let r = (34 + luma_n + chroma_r).clamp(2, 240) as u8;
                let g = (36 + luma_n - (chroma_r + chroma_b) / 4).clamp(2, 240) as u8;
                let b = (44 + luma_n + chroma_b).clamp(2, 240) as u8;
                noisy[idx] = r;
                noisy[idx + 1] = g;
                noisy[idx + 2] = b;
            }
        }
    }

    let measure_sky_variances = |buf: &[u8]| -> (f64, f64) {
        let mut luma_vals = Vec::new();
        let mut chroma_vals = Vec::new();
        for y in 8..68 {
            for x in 8..(w - 8) {
                if (x as isize - star_x as isize).abs() <= 4
                    && (y as isize - star_y as isize).abs() <= 4
                {
                    continue;
                }
                let idx = (y * w + x) * 3;
                let (r, g, b) = (
                    buf[idx] as f32 / 255.0,
                    buf[idx + 1] as f32 / 255.0,
                    buf[idx + 2] as f32 / 255.0,
                );
                let (y_v, cb, cr) = rgb_to_ycbcr(r, g, b);
                luma_vals.push(y_v as f64);
                chroma_vals.push((cb as f64, cr as f64));
            }
        }
        let n = luma_vals.len() as f64;
        let mean_y = luma_vals.iter().sum::<f64>() / n;
        let var_y = luma_vals.iter().map(|v| (v - mean_y).powi(2)).sum::<f64>() / n;

        let mean_cb = chroma_vals.iter().map(|c| c.0).sum::<f64>() / n;
        let mean_cr = chroma_vals.iter().map(|c| c.1).sum::<f64>() / n;
        let var_c = chroma_vals
            .iter()
            .map(|c| (c.0 - mean_cb).powi(2) + (c.1 - mean_cr).powi(2))
            .sum::<f64>()
            / n;
        (var_y, var_c)
    };

    let (var_y_before, var_c_before) = measure_sky_variances(&noisy);
    let mut denoised = noisy.clone();
    apply_denoise_in_place_with_options(&mut denoised, w, h, 3, 65.0, 80.0, 60.0, 75.0, true);
    let (var_y_after, var_c_after) = measure_sky_variances(&denoised);

    let chroma_drop = 1.0 - (var_c_after / var_c_before);
    let luma_drop = 1.0 - (var_y_after / var_y_before);
    assert!(
        chroma_drop >= 0.60,
        "Night Denoise must cut blotchy chroma variance by >= 60% (got {:.1}%)",
        chroma_drop * 100.0
    );
    assert!(
        luma_drop >= 0.45,
        "Night Denoise must cut flat sky luminance variance by >= 45% (got {:.1}%)",
        luma_drop * 100.0
    );

    // Bright star must remain crisp & intact (not blurred into dark sky!)
    let star_idx = (star_y * w + star_x) * 3;
    let star_luma = 0.2126 * denoised[star_idx] as f32
        + 0.7152 * denoised[star_idx + 1] as f32
        + 0.0722 * denoised[star_idx + 2] as f32;
    assert!(
        star_luma >= 225.0,
        "Night Denoise must preserve bright star core intensity >= 225 (got {:.1})",
        star_luma
    );

    // Also verify pipeline integration via apply_edits_to_image
    let dyn_noisy = DynamicImage::ImageRgb8(RgbImage::from_raw(w as u32, h as u32, noisy).unwrap());
    let pipe_out = apply_edits_to_image(
        &dyn_noisy,
        &EditSettings {
            nr_night_mode: true,
            nr_luminance: 65.0,
            nr_color: 80.0,
            nr_detail: 60.0,
            nr_smoothness: 75.0,
            ..Default::default()
        },
    )
    .to_rgb8();
    assert_eq!(pipe_out.dimensions(), (w as u32, h as u32));
    assert!(pipe_out.get_pixel(star_x as u32, star_y as u32)[0] >= 225);
}

#[test]
fn test_deepening_d1_ac_d1_1_patch_nlm_night_denoise_iq() {
    let (w, h) = (160usize, 120usize);
    let stars_2x2 = [(32usize, 24usize), (78, 36), (124, 22), (54, 58), (110, 52)];
    let star_1x1 = (94usize, 18usize);

    let is_building = |x: usize, y: usize| -> bool {
        y >= 92
            || ((18..46).contains(&x) && y >= 76)
            || ((68..104).contains(&x) && y >= 70)
            || ((122..148).contains(&x) && y >= 80)
    };
    let is_star = |x: usize, y: usize| -> bool {
        (x == star_1x1.0 && y == star_1x1.1)
            || stars_2x2
                .iter()
                .any(|&(sx, sy)| (sx..=sx + 1).contains(&x) && (sy..=sy + 1).contains(&y))
    };

    // 1. Clean reference starry night scene: dark sky RGB(26, 30, 44), crisp building silhouette,
    //    five isolated 2x2 stars RGB(245, 242, 232), and one 1x1 star RGB(245, 242, 232).
    let mut clean = vec![0u8; w * h * 3];
    for y in 0..h {
        for x in 0..w {
            let idx = (y * w + x) * 3;
            let px = if is_star(x, y) {
                [245u8, 242, 232]
            } else if is_building(x, y) {
                [162u8, 168, 180]
            } else {
                [26u8, 30, 44]
            };
            clean[idx..idx + 3].copy_from_slice(&px);
        }
    }

    // 2. Add deterministic high-ISO luminance grain + 3x3 blotchy purple/green chroma noise
    let mut noisy = clean.clone();
    let mut seed: u32 = 0x5A17_9C21;
    let mut next_rand = || -> f32 {
        seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        ((seed >> 16) as f32 / 65_536.0) * 2.0 - 1.0
    };
    for y in 0..h {
        for x in 0..w {
            if is_star(x, y) {
                continue;
            }
            let idx = (y * w + x) * 3;
            let (bx, by) = ((x / 3) as u32, (y / 3) as u32);
            let bh = bx
                .wrapping_mul(374_761_393)
                .wrapping_add(by.wrapping_mul(668_265_263))
                .rotate_left(13);
            let blotch = (bh & 0xFF) as f32 / 128.0 - 1.0;
            let blotch2 = ((bh >> 8) & 0xFF) as f32 / 128.0 - 1.0;
            let luma_n = (next_rand() + next_rand()) * 0.5 * 24.0;
            let cr_r = blotch * 22.0;
            let cr_g = -blotch * 16.0 + blotch2 * 10.0;
            let cr_b = blotch * 24.0 - blotch2 * 12.0;

            noisy[idx] = (clean[idx] as f32 + luma_n + cr_r)
                .round()
                .clamp(0.0, 255.0) as u8;
            noisy[idx + 1] = (clean[idx + 1] as f32 + luma_n + cr_g)
                .round()
                .clamp(0.0, 255.0) as u8;
            noisy[idx + 2] = (clean[idx + 2] as f32 + luma_n + cr_b)
                .round()
                .clamp(0.0, 255.0) as u8;
        }
    }

    // 3. Apply Deepening Sprint D1 Patch-NLM Night Denoise
    let mut denoised = noisy.clone();
    apply_denoise_in_place_with_options(&mut denoised, w, h, 3, 75.0, 85.0, 65.0, 80.0, true);

    let measure_sky_variances = |buf: &[u8]| -> (f64, f64) {
        let mut ys = Vec::new();
        let mut cs = Vec::new();
        for y in 6..66 {
            for x in 6..(w - 6) {
                if is_building(x, y) {
                    continue;
                }
                let near_1x1 = (x as isize - star_1x1.0 as isize).abs() <= 4
                    && (y as isize - star_1x1.1 as isize).abs() <= 4;
                let near_2x2 = stars_2x2.iter().any(|&(sx, sy)| {
                    x >= sx.saturating_sub(4)
                        && x <= sx + 5
                        && y >= sy.saturating_sub(4)
                        && y <= sy + 5
                });
                if near_1x1 || near_2x2 {
                    continue;
                }
                let idx = (y * w + x) * 3;
                let (yv, cb, cr) = rgb_to_ycbcr(
                    buf[idx] as f32 / 255.0,
                    buf[idx + 1] as f32 / 255.0,
                    buf[idx + 2] as f32 / 255.0,
                );
                ys.push(yv as f64);
                cs.push((cb as f64, cr as f64));
            }
        }
        let n = ys.len() as f64;
        let my = ys.iter().sum::<f64>() / n;
        let vy = ys.iter().map(|v| (v - my).powi(2)).sum::<f64>() / n;
        let mcb = cs.iter().map(|c| c.0).sum::<f64>() / n;
        let mcr = cs.iter().map(|c| c.1).sum::<f64>() / n;
        let vc = cs
            .iter()
            .map(|c| (c.0 - mcb).powi(2) + (c.1 - mcr).powi(2))
            .sum::<f64>()
            / n;
        (vy, vc)
    };

    let compute_psnr = |reference: &[u8], test_buf: &[u8]| -> f64 {
        let mse: f64 = reference
            .iter()
            .zip(test_buf.iter())
            .map(|(&a, &b)| {
                let d = a as f64 - b as f64;
                d * d
            })
            .sum::<f64>()
            / (reference.len() as f64);
        10.0 * ((255.0_f64 * 255.0) / mse.max(1e-12)).log10()
    };

    // (a) Flat-sky luminance variance reduced >= 65%
    // (b) Flat-sky chroma variance reduced >= 75%
    let (var_y_noisy, var_c_noisy) = measure_sky_variances(&noisy);
    let (var_y_out, var_c_out) = measure_sky_variances(&denoised);
    let luma_drop = 1.0 - (var_y_out / var_y_noisy);
    let chroma_drop = 1.0 - (var_c_out / var_c_noisy);
    assert!(
        luma_drop >= 0.65,
        "AC-D1.1(a): Flat-sky luminance variance drop must be >= 65% (got {:.2}%)",
        luma_drop * 100.0
    );
    assert!(
        chroma_drop >= 0.75,
        "AC-D1.1(b): Flat-sky chroma variance drop must be >= 75% (got {:.2}%)",
        chroma_drop * 100.0
    );

    // (c) Isolated 2x2 star (and 1x1 star) peak brightness retained >= 85%
    let luma_u8 = |buf: &[u8], x: usize, y: usize| -> f64 {
        let idx = (y * w + x) * 3;
        0.2126 * buf[idx] as f64 + 0.7152 * buf[idx + 1] as f64 + 0.0722 * buf[idx + 2] as f64
    };
    let clean_star_luma = 0.2126 * 245.0 + 0.7152 * 242.0 + 0.0722 * 232.0;
    for &(sx, sy) in &stars_2x2 {
        let mut peak = 0.0_f64;
        for dy in 0..2 {
            for dx in 0..2 {
                peak = peak.max(luma_u8(&denoised, sx + dx, sy + dy));
            }
        }
        let retention = peak / clean_star_luma;
        assert!(
            retention >= 0.85,
            "AC-D1.1(c): 2x2 star at ({}, {}) peak brightness retention must be >= 85% (got {:.2}%)",
            sx,
            sy,
            retention * 100.0
        );
    }
    let star_1x1_ret = luma_u8(&denoised, star_1x1.0, star_1x1.1) / clean_star_luma;
    assert!(
        star_1x1_ret >= 0.85,
        "AC-D1.1(c): 1x1 star peak brightness retention must be >= 85% (got {:.2}%)",
        star_1x1_ret * 100.0
    );

    // (d) Overall PSNR improves >= +3.0 dB vs noisy input
    let psnr_noisy = compute_psnr(&clean, &noisy);
    let psnr_denoised = compute_psnr(&clean, &denoised);
    let psnr_gain = psnr_denoised - psnr_noisy;
    assert!(
        psnr_gain >= 3.0,
        "AC-D1.1(d): Overall PSNR gain must be >= +3.0 dB (noisy={:.2} dB, denoised={:.2} dB, gain={:+.2} dB)",
        psnr_noisy,
        psnr_denoised,
        psnr_gain
    );

    // Also verify crisp roofline silhouette contrast is preserved & alpha channel untouched on RGBA
    let sky_above_tower = luma_u8(&denoised, 85, 68);
    let tower_top = luma_u8(&denoised, 85, 71);
    assert!(
        tower_top - sky_above_tower >= 110.0,
        "Building roofline edge contrast must remain crisp (sky={:.1}, tower={:.1})",
        sky_above_tower,
        tower_top
    );

    let mut rgba = vec![0u8; w * h * 4];
    for p in 0..(w * h) {
        rgba[p * 4..p * 4 + 3].copy_from_slice(&noisy[p * 3..p * 3 + 3]);
        rgba[p * 4 + 3] = ((p * 17) % 251) as u8;
    }
    let alpha_before: Vec<u8> = rgba.iter().skip(3).step_by(4).copied().collect();
    apply_denoise_in_place_with_options(&mut rgba, w, h, 4, 75.0, 85.0, 65.0, 80.0, true);
    let alpha_after: Vec<u8> = rgba.iter().skip(3).step_by(4).copied().collect();
    assert_eq!(
        alpha_before, alpha_after,
        "Night Denoise must preserve RGBA alpha channel byte-for-byte"
    );

    // Non-night mode preserves Sprint 8 bilateral behavior identically
    let mut non_night_a = noisy.clone();
    let mut non_night_b = noisy.clone();
    apply_denoise_in_place_with_options(&mut non_night_a, w, h, 3, 55.0, 60.0, 65.0, 80.0, false);
    apply_denoise_in_place(&mut non_night_b, w, h, 3, 55.0, 60.0);
    assert_eq!(
        non_night_a, non_night_b,
        "nr_night_mode == false must match Sprint 8 apply_denoise_in_place verbatim"
    );
}

#[test]
fn test_deepening_d2_ac_d2_1_eos_r50_color_matrix_and_highlight_magenta_recovery() {
    // (a) Canon EOS R50 model matching + row-normalized Cam -> Linear sRGB matrix
    assert!(is_canon_eos_r50_model("Canon EOS R50"));
    assert!(is_canon_eos_r50_model("eos r50"));
    assert!(!is_canon_eos_r50_model("Canon EOS R5"));

    let mat = compute_canon_eos_r50_cam_to_srgb();
    assert_ne!(
        mat, IDENTITY_3X3,
        "EOS R50 ColorMatrix2 must produce a non-identity Camera->sRGB matrix"
    );

    // Neutral white (1, 1, 1) must map to (1, 1, 1) within <= 1e-4
    let neutral = apply_matrix_3x3(&mat, [1.0, 1.0, 1.0]);
    for (c, v) in neutral.iter().enumerate() {
        assert!(
            (*v - 1.0).abs() <= 1e-4,
            "AC-D2.1(a): EOS R50 neutral channel {} drifted from 1.0: got {:.6}",
            c,
            v
        );
    }

    // Saturated camera red & green primaries rotate meaningfully (non-diagonal response)
    let rot_r = apply_matrix_3x3(&mat, [0.8, 0.2, 0.2]);
    let rot_g = apply_matrix_3x3(&mat, [0.2, 0.8, 0.2]);
    assert!(rot_r[0] > rot_r[1] && rot_r[0] > 0.85);
    assert!(rot_g[1] > rot_g[0] && rot_g[1] > rot_g[2]);

    // (b) Pre-WB Highlight Magenta Recovery on G-clipped sunlit sky (G >= 0.99, R & B unclipped)
    let wb = normalize_wb_coeffs([2.1, 1.0, 1.6, 1.0]);
    let rec = recover_highlight_pixel([0.62, 0.99, 0.72], wb);
    assert!(
        (rec[0] - rec[1]).abs() <= 2.0 / 255.0 && (rec[2] - rec[1]).abs() <= 2.0 / 255.0,
        "AC-D2.1(b): G-clipped sky must reconstruct neutral white without magenta cast, got {:?}",
        rec
    );

    // Full 14-bit RGGB synthetic Bayer sky with G saturated at 0.992, R=0.60, B=0.70
    let (w, h) = (32usize, 32usize);
    let black = [512_u16; 4];
    let white = [16383_u16; 4];
    let span = (16383 - 512) as f32;
    let mut bayer = vec![0_u16; w * h];
    for y in 0..h {
        for x in 0..w {
            let norm = match (y & 1, x & 1) {
                (0, 0) => 0.60, // R unclipped
                (1, 1) => 0.70, // B unclipped
                _ => 0.992,     // G clipped >= 0.985
            };
            bayer[y * w + x] = (512.0 + norm * span).round() as u16;
        }
    }
    let sky_rgb = demosaic_u16_bayer_mhc(
        &bayer,
        w,
        h,
        "RGGB",
        black,
        white,
        [2.1, 1.0, 1.6, 1.0],
        mat,
    )
    .expect("EOS R50 MHC demosaic on G-clipped sky must succeed");
    let px = sky_rgb.get_pixel(16, 16).0;
    assert!(
        (px[0] as i32 - px[1] as i32).abs() <= 2 && (px[2] as i32 - px[1] as i32).abs() <= 2,
        "AC-D2.1(b): Demosaiced G-clipped Bayer sky must be neutral white (<= 2/255 delta), got {:?}",
        px
    );
    assert!(
        px[1] >= 245,
        "AC-D2.1(b): Recovered sky highlight must remain bright white, got {:?}",
        px
    );
}

#[test]
fn test_deepening_d2_ac_d2_2_mhc_5x5_zipper_suppression() {
    let (w, h) = (64usize, 64usize);
    let black = [512_u16; 4];
    let white = [16383_u16; 4];
    let span = (16383 - 512) as f32;
    let smoothstep_f32 = |e0: f32, e1: f32, x: f32| -> f32 {
        let t = ((x - e0) / (e1 - e0)).clamp(0.0, 1.0);
        t * t * (3.0 - 2.0 * t)
    };

    // Achromatic optically-sampled diagonal edge + slanted high-frequency grating (true R == G == B)
    let mut bayer = vec![0_u16; w * h];
    for y in 0..h {
        for x in 0..w {
            let v = if y < 32 {
                let d = (x as f32 * 0.7 + y as f32 * 0.7 - 44.0) / 1.8;
                0.12 + 0.76 * smoothstep_f32(-1.0, 1.0, d)
            } else {
                0.5 + 0.35 * (x as f32 * 0.75 + y as f32 * 0.35).sin()
            };
            bayer[y * w + x] = (512.0 + v.clamp(0.0, 1.0) * span).round() as u16;
        }
    }

    let wb = [1.0_f32, 1.0, 1.0, 1.0];
    let bil = demosaic_u16_bayer_bilinear(&bayer, w, h, "RGGB", black, white, wb)
        .expect("3x3 bilinear demosaic must succeed");
    let mhc = demosaic_u16_bayer_mhc(&bayer, w, h, "RGGB", black, white, wb, IDENTITY_3X3)
        .expect("5x5 MHC demosaic must succeed");

    let chroma_error = |img: &RgbImage| -> f64 {
        let mut total = 0.0_f64;
        for y in 4..(h as u32 - 4) {
            for x in 4..(w as u32 - 4) {
                let p = img.get_pixel(x, y).0;
                total += (p[0] as f64 - p[1] as f64).abs()
                    + (p[2] as f64 - p[1] as f64).abs()
                    + (p[0] as f64 - p[2] as f64).abs();
            }
        }
        total
    };

    let err_bil = chroma_error(&bil);
    let err_mhc = chroma_error(&mhc);
    let reduction = 1.0 - (err_mhc / err_bil.max(1e-9));
    assert!(
        reduction >= 0.30,
        "AC-D2.2: 5x5 MHC zipper chroma error reduction must be >= 30% vs 3x3 bilinear (got {:.1}%, bil={:.1}, mhc={:.1})",
        reduction * 100.0,
        err_bil,
        err_mhc
    );
}

#[test]
fn test_deepening_d2_ac_d2_5_structure_tensor_super_res_iq() {
    use image::imageops::FilterType;

    let (w, h) = (128u32, 128u32);
    let smoothstep_f32 = |e0: f32, e1: f32, x: f32| -> f32 {
        let t = ((x - e0) / (e1 - e0)).clamp(0.0, 1.0);
        t * t * (3.0 - 2.0 * t)
    };

    // High-res synthetic chart: 30-degree angled edge + Siemens star + fine texture
    let mut gt = RgbImage::new(w, h);
    for y in 0..h {
        for x in 0..w {
            let v = if x < w / 2 && y < h / 2 {
                let d = (x as f32 - w as f32 * 0.25) * 0.5 + (y as f32 - h as f32 * 0.25) * 0.866;
                0.2 + 0.6 * (d + 0.5).clamp(0.0, 1.0)
            } else if x >= w / 2 && y < h / 2 {
                let dx = x as f32 - w as f32 * 0.75;
                let dy = y as f32 - h as f32 * 0.25;
                let r = dx.hypot(dy);
                if r < 4.0 {
                    0.5
                } else {
                    0.5 + 0.35 * (12.0 * dy.atan2(dx)).sin() * smoothstep_f32(4.0, 12.0, r)
                }
            } else {
                0.5 + 0.25 * (x as f32 * 0.45).sin() * (y as f32 * 0.35).cos()
                    + 0.12 * ((x + y) as f32 * 0.25).sin()
            };
            let u = (v.clamp(0.1, 0.9) * 255.0).round() as u8;
            gt.put_pixel(x, y, Rgb([u, u, u]));
        }
    }

    let box_down = |src: &RgbImage, scale: u32| -> RgbImage {
        let (dw, dh) = (src.width() / scale, src.height() / scale);
        let mut out = RgbImage::new(dw, dh);
        let area = (scale * scale) as f32;
        for sy in 0..dh {
            for sx in 0..dw {
                let mut acc = [0.0_f32; 3];
                for dy in 0..scale {
                    for dx in 0..scale {
                        let p = src.get_pixel(sx * scale + dx, sy * scale + dy).0;
                        for c in 0..3 {
                            acc[c] += p[c] as f32;
                        }
                    }
                }
                out.put_pixel(
                    sx,
                    sy,
                    Rgb([
                        (acc[0] / area).round() as u8,
                        (acc[1] / area).round() as u8,
                        (acc[2] / area).round() as u8,
                    ]),
                );
            }
        }
        out
    };

    let compute_psnr_ssim = |a: &RgbImage, b: &RgbImage| -> (f64, f64) {
        let n = (a.as_raw().len()) as f64;
        let (mut mse, mut ma, mut mb) = (0.0_f64, 0.0_f64, 0.0_f64);
        for (&pa, &pb) in a.as_raw().iter().zip(b.as_raw().iter()) {
            let (fa, fb) = (pa as f64 / 255.0, pb as f64 / 255.0);
            let d = fa - fb;
            mse += d * d;
            ma += fa;
            mb += fb;
        }
        mse /= n;
        ma /= n;
        mb /= n;
        let (mut va, mut vb, mut cov) = (0.0_f64, 0.0_f64, 0.0_f64);
        for (&pa, &pb) in a.as_raw().iter().zip(b.as_raw().iter()) {
            let (da, db) = (pa as f64 / 255.0 - ma, pb as f64 / 255.0 - mb);
            va += da * da;
            vb += db * db;
            cov += da * db;
        }
        va /= n;
        vb /= n;
        cov /= n;
        let psnr = 10.0 * (1.0 / mse.max(1e-12)).log10();
        let (c1, c2) = (0.01 * 0.01, 0.03 * 0.03);
        let ssim =
            ((2.0 * ma * mb + c1) * (2.0 * cov + c2)) / ((ma * ma + mb * mb + c1) * (va + vb + c2));
        (psnr, ssim)
    };

    // 2x PSNR improvement >= +0.8 dB vs plain bilinear
    let lr2 = DynamicImage::ImageRgb8(box_down(&gt, 2));
    let bil2 = lr2.resize_exact(w, h, FilterType::Triangle).to_rgb8();
    let st2 = upscale_image_super_res(
        &lr2,
        &SuperResolutionOptions {
            scale: SuperResScale::X2,
            denoise_strength: 0.0,
            sharpen_strength: 60.0,
            onnx_model_path: None,
        },
    )
    .expect("2x Structure-Tensor SuperRes must succeed")
    .to_rgb8();
    let (psnr_bil2, ssim_bil2) = compute_psnr_ssim(&gt, &bil2);
    let (psnr_st2, ssim_st2) = compute_psnr_ssim(&gt, &st2);
    assert!(
        psnr_st2 - psnr_bil2 >= 0.8,
        "AC-D2.5: 2x PSNR gain must be >= +0.8 dB (bil={:.2}, st={:.2}, gain={:+.2} dB)",
        psnr_bil2,
        psnr_st2,
        psnr_st2 - psnr_bil2
    );
    assert!(ssim_st2 > ssim_bil2);

    // 4x PSNR >= +0.8 dB & SSIM >= +0.02 vs plain bilinear
    let lr4 = DynamicImage::ImageRgb8(box_down(&gt, 4));
    let bil4 = lr4.resize_exact(w, h, FilterType::Triangle).to_rgb8();
    let st4 = upscale_image_super_res(
        &lr4,
        &SuperResolutionOptions {
            scale: SuperResScale::X4,
            denoise_strength: 0.0,
            sharpen_strength: 60.0,
            onnx_model_path: None,
        },
    )
    .expect("4x Structure-Tensor SuperRes must succeed")
    .to_rgb8();
    let (psnr_bil4, ssim_bil4) = compute_psnr_ssim(&gt, &bil4);
    let (psnr_st4, ssim_st4) = compute_psnr_ssim(&gt, &st4);
    assert!(
        psnr_st4 - psnr_bil4 >= 0.8 && ssim_st4 - ssim_bil4 >= 0.02,
        "AC-D2.5: 4x Structure-Tensor must beat bilinear by >= +0.8 dB & +0.02 SSIM (dPSNR={:+.2}, dSSIM={:+.4})",
        psnr_st4 - psnr_bil4,
        ssim_st4 - ssim_bil4
    );

    // Zero-overshoot ringing (<= 2/255 beyond [51, 204] plateau) + >= 15% sharper edge transition
    let mut step = RgbImage::new(32, 32);
    for y in 0..32 {
        for x in 0..32 {
            let v = if x < 16 { 51u8 } else { 204u8 };
            step.put_pixel(x, y, Rgb([v, v, v]));
        }
    }
    let dyn_step = DynamicImage::ImageRgb8(step);
    let step_bil = dyn_step
        .resize_exact(64, 64, FilterType::Triangle)
        .to_rgb8();
    let step_st = upscale_image_super_res(
        &dyn_step,
        &SuperResolutionOptions {
            scale: SuperResScale::X2,
            denoise_strength: 0.0,
            sharpen_strength: 60.0,
            onnx_model_path: None,
        },
    )
    .unwrap()
    .to_rgb8();
    let (mut min_v, mut max_v, mut grad_st, mut grad_bil) = (255u8, 0u8, 0i32, 0i32);
    for x in 16..48 {
        let p = step_st.get_pixel(x, 32)[0];
        min_v = min_v.min(p);
        max_v = max_v.max(p);
        grad_st = grad_st.max((step_st.get_pixel(x + 1, 32)[0] as i32 - p as i32).abs());
        grad_bil = grad_bil.max(
            (step_bil.get_pixel(x + 1, 32)[0] as i32 - step_bil.get_pixel(x, 32)[0] as i32).abs(),
        );
    }
    assert!(
        min_v >= 49 && max_v <= 206,
        "AC-D2.5: Zero-ringing clamp must keep [51, 204] step within <= 2/255 overshoot (got [{}, {}])",
        min_v,
        max_v
    );
    assert!(
        (grad_st as f64) >= (grad_bil as f64) * 1.15,
        "AC-D2.5: Edge gradient ({}) must be >= 15% sharper than bilinear ({})",
        grad_st,
        grad_bil
    );
}

#[test]
fn test_deepening_d2_ac_d2_6_zero_seam_cosine_feathered_tiling() {
    let tiles = plan_tiles(400, 400, DEFAULT_TILE_SIZE, DEFAULT_TILE_OVERLAP);
    assert_eq!(
        tiles.len(),
        4,
        "400x400 image with 256/32 tiling must plan 2x2 = 4 tiles"
    );

    let mut img = RgbImage::new(400, 400);
    for y in 0..400u32 {
        for x in 0..400u32 {
            let grad = 0.15 + 0.30 * (x as f32 / 400.0) + 0.30 * (y as f32 / 400.0);
            let edge = if x as f32 * 0.65 + y as f32 * 0.76 > 340.0 {
                0.25
            } else {
                0.0
            };
            let r = ((grad + edge).clamp(0.0, 1.0) * 255.0).round() as u8;
            let g = ((grad * 0.9 + edge * 0.8).clamp(0.0, 1.0) * 255.0).round() as u8;
            let b = ((0.85 - grad * 0.5 + edge * 0.5).clamp(0.0, 1.0) * 255.0).round() as u8;
            img.put_pixel(x, y, Rgb([r, g, b]));
        }
    }
    let dyn_img = DynamicImage::ImageRgb8(img);
    let opts = SuperResolutionOptions {
        scale: SuperResScale::X2,
        denoise_strength: 0.0,
        sharpen_strength: 60.0,
        onnx_model_path: None,
    };

    let tiled = upscale_image_super_res(&dyn_img, &opts)
        .expect("Tiled 256x256/32px SuperRes must succeed")
        .to_rgb8();
    let untiled = upscale_image_super_res_with_tiling(&dyn_img, &opts, usize::MAX, 0)
        .expect("Untiled SuperRes reference must succeed")
        .to_rgb8();
    assert_eq!(tiled.dimensions(), (800, 800));
    assert_eq!(untiled.dimensions(), (800, 800));

    let max_delta = tiled
        .as_raw()
        .iter()
        .zip(untiled.as_raw().iter())
        .map(|(&a, &b)| (a as i32 - b as i32).abs())
        .max()
        .unwrap_or(0);
    assert!(
        max_delta <= 1,
        "AC-D2.6: Cosine-feathered 256x256/32px tiled execution max seam delta must be <= 1/255, got {}/255",
        max_delta
    );
}

fn parse_le_tiff_ifd0_tags(bytes: &[u8]) -> std::collections::HashMap<u16, (u16, u32, u32)> {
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

fn tiff_ifd0_tag_bytes<'a>(
    bytes: &'a [u8],
    tags: &std::collections::HashMap<u16, (u16, u32, u32)>,
    tag: u16,
) -> Option<&'a [u8]> {
    let &(_ty, cnt, off) = tags.get(&tag)?;
    let start = off as usize;
    let end = start.checked_add(cnt as usize)?;
    bytes.get(start..end)
}

#[test]
fn test_deepening_d4_ac_d4_1_tiff16_tonal_fidelity_icc_and_exif() {
    use image::ImageBuffer;
    use std::collections::HashSet;

    // Wire contract & filename formatting for ExportFormat::Tiff16
    assert_eq!(
        serde_json::to_value(ExportFormat::Tiff16).unwrap(),
        "tiff16"
    );
    assert_eq!(ExportFormat::Tiff16.as_str(), "tiff16");
    assert_eq!(ExportFormat::from_db_str("tiff16"), ExportFormat::Tiff16);
    assert_eq!(ExportFormat::from_db_str("tif"), ExportFormat::Tiff16);
    assert_eq!(
        format_export_filename(
            "{original}_master",
            "IMG_001.CR3",
            Some("2026-06-15T12:00:00Z"),
            "2026-06-15T12:00:00Z",
            1,
            ExportFormat::Tiff16
        ),
        "IMG_001_master.tif"
    );

    // 1. Direct f32 -> u16 pipeline test on a 14-bit smooth linear gradient (4096 x 4)
    let (w, h) = (4096u32, 4u32);
    let mut grad16 = Vec::with_capacity((w * h * 3) as usize);
    for _y in 0..h {
        for x in 0..w {
            let v = ((x * 65_535) / (w - 1)) as u16;
            grad16.extend_from_slice(&[v, v / 2, 65_535 - v]);
        }
    }
    let edits = EditSettings {
        exposure: 0.2,
        contrast: 8.0,
        shadows: 12.0,
        ..Default::default()
    };
    let edited16 = apply_edits_to_rgb16(&grad16, w, h, &edits);
    let direct_unique: HashSet<u16> = edited16.chunks_exact(3).map(|px| px[0]).collect();
    assert!(
        direct_unique.len() >= 4000,
        "AC-D4.1: apply_edits_to_rgb16 must preserve >= 4,000 unique u16 levels, got {}",
        direct_unique.len()
    );

    // 2. End-to-end 16-bit PNG source -> CatalogService::export_photo(ExportFormat::Tiff16)
    let media_dir = TempDir::new().unwrap();
    let export_dir = TempDir::new().unwrap();
    let src_path = media_dir.path().join("gradient_14bit.png");
    let src_img = ImageBuffer::<Rgb<u16>, Vec<u16>>::from_raw(w, h, grad16).unwrap();
    DynamicImage::ImageRgb16(src_img)
        .save(&src_path)
        .expect("16-bit PNG fixture must save");
    let src_hash_before = sha256_file(&src_path);

    let (_svc_tmp, service) = setup_service();
    let imported = service
        .import_folder(media_dir.path().to_str().unwrap())
        .expect("import_folder should import 16-bit PNG");
    let photo_id = imported.photos[0].id.clone();
    service
        .update_photo_edits(&photo_id, edits)
        .expect("update_photo_edits should persist");

    let tiff_out = export_dir.path().join("gradient_master.tif");
    let res = service
        .export_photo(
            &photo_id,
            ExportOptions {
                format: ExportFormat::Tiff16,
                quality: 100,
                output_path: tiff_out.to_string_lossy().to_string(),
                max_edge: None,
                watermark: None,
                include_exif: true,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .expect("ExportFormat::Tiff16 export must succeed");
    assert_eq!(res.format, ExportFormat::Tiff16);
    assert_eq!(res.width, w);
    assert_eq!(res.height, h);

    let tiff_bytes = fs::read(&tiff_out).unwrap();
    let tags = parse_le_tiff_ifd0_tags(&tiff_bytes);
    assert_eq!(tags.get(&256).map(|t| t.2), Some(w));
    assert_eq!(tags.get(&257).map(|t| t.2), Some(h));
    assert_eq!(tags.get(&258).map(|t| t.1), Some(3)); // BitsPerSample count = 3
    let bps_off = tags[&258].2 as usize;
    assert_eq!(&tiff_bytes[bps_off..bps_off + 6], &[16, 0, 16, 0, 16, 0]);
    assert!(
        tags.contains_key(&34_675),
        "TIFF16 MUST embed Tag 34675 sRGB ICC"
    );
    assert!(
        tags.contains_key(&34_665),
        "TIFF16 MUST embed Tag 34665 ExifIFD when include_exif=true"
    );

    let (_, icc_len, icc_off) = tags[&34_675];
    let icc_slice = &tiff_bytes[icc_off as usize..(icc_off + icc_len) as usize];
    assert_eq!(&icc_slice[36..40], b"acsp");

    // Verify >= 4,000 unique u16 tonal levels in the exported TIFF strip
    let strip_off = tags[&273].2 as usize;
    let strip_len = tags[&279].2 as usize;
    let strip = &tiff_bytes[strip_off..strip_off + strip_len];
    let exported_unique: HashSet<u16> = strip
        .chunks_exact(6)
        .map(|px| u16::from_le_bytes([px[0], px[1]]))
        .collect();
    assert!(
        exported_unique.len() >= 4000,
        "AC-D4.1: Exported 16-bit TIFF must contain >= 4,000 unique u16 tonal levels, got {}",
        exported_unique.len()
    );
    assert_eq!(sha256_file(&src_path), src_hash_before);
}

#[test]
fn test_deepening_d4_ac_d4_2_icc_exif_injection_and_strip_toggle() {
    // 1. Validate serde default include_exif == true when omitted in JSON
    let opts: ExportOptions =
        serde_json::from_str(r#"{"format":"tiff16","quality":90,"outputPath":"out.tif"}"#).unwrap();
    assert!(opts.include_exif);
    let batch_opts: BatchExportOptions = serde_json::from_str(
        r#"{"photoIds":["p1"],"outputDir":"out","format":"jpeg","quality":90}"#,
    )
    .unwrap();
    assert!(batch_opts.include_exif);

    // 2. Validate compact sRGB ICC profile header & zlib wrapper
    let icc = build_srgb_icc_profile();
    assert!(icc.len() <= 3584 && icc.len() >= 256);
    assert_eq!(
        u32::from_be_bytes(icc[0..4].try_into().unwrap()) as usize,
        icc.len()
    );
    assert_eq!(&icc[36..40], b"acsp");
    let z = zlib_store_compress(&icc);
    assert_eq!(&z[0..2], &[0x78, 0x01]);

    let exif = ExifData {
        camera_make: Some("Canon".to_string()),
        camera_model: Some("EOS R50".to_string()),
        lens: Some("RF-S 18-45mm".to_string()),
        iso: Some(800),
        shutter_speed: Some("1/250".to_string()),
        aperture: Some(4.0),
        focal_length: Some(35.0),
        as_shot_kelvin: None,
    };
    let captured_at = Some("2026-06-15T14:30:22Z");
    let exif_block = build_exif_tiff_block(&exif, captured_at);
    assert_eq!(&exif_block[0..4], b"II\x2A\x00");
    assert!(exif_block.windows(5).any(|w| w == b"Canon"));
    assert!(exif_block.windows(7).any(|w| w == b"EOS R50"));

    // 3. JPEG APP2 (ICC) + APP1 (EXIF) injection & include_exif=false strip
    let img = DynamicImage::ImageRgb8(RgbImage::from_pixel(16, 16, Rgb([120, 150, 200])));
    let mut raw_jpg = Vec::new();
    img.write_to(&mut Cursor::new(&mut raw_jpg), image::ImageFormat::Jpeg)
        .unwrap();

    let jpg_with = inject_jpeg_metadata(&raw_jpg, Some(&exif), captured_at, true);
    assert_eq!(&jpg_with[0..4], &[0xFF, 0xD8, 0xFF, 0xE2]);
    assert!(jpg_with.windows(12).any(|w| w == b"ICC_PROFILE\0"));
    assert!(jpg_with.windows(6).any(|w| w == b"Exif\0\0"));
    assert!(jpg_with.windows(7).any(|w| w == b"EOS R50"));

    // Re-running with include_exif=false strips APP1 Exif while retaining APP2 ICC!
    let jpg_stripped = inject_jpeg_metadata(&jpg_with, Some(&exif), captured_at, false);
    assert!(jpg_stripped.windows(12).any(|w| w == b"ICC_PROFILE\0"));
    assert!(!jpg_stripped.windows(6).any(|w| w == b"Exif\0\0"));

    // 4. PNG iCCP + eXIf injection with valid CRC32 & include_exif=false strip
    let mut raw_png = Vec::new();
    img.write_to(&mut Cursor::new(&mut raw_png), image::ImageFormat::Png)
        .unwrap();
    let parse_png_chunks = |bytes: &[u8]| -> Vec<([u8; 4], Vec<u8>)> {
        let mut chunks = Vec::new();
        let mut pos = 8usize;
        while pos + 12 <= bytes.len() {
            let len = u32::from_be_bytes(bytes[pos..pos + 4].try_into().unwrap()) as usize;
            let ty: [u8; 4] = bytes[pos + 4..pos + 8].try_into().unwrap();
            let data = bytes[pos + 8..pos + 8 + len].to_vec();
            let crc = u32::from_be_bytes(bytes[pos + 8 + len..pos + 12 + len].try_into().unwrap());
            assert_eq!(
                crc,
                crc32_ieee(&bytes[pos + 4..pos + 8 + len]),
                "CRC32 mismatch on {:?}",
                ty
            );
            chunks.push((ty, data));
            pos += 12 + len;
        }
        chunks
    };

    let png_with = inject_png_metadata(&raw_png, Some(&exif), captured_at, true);
    let chunks_with = parse_png_chunks(&png_with);
    assert_eq!(chunks_with[0].0, *b"IHDR");
    assert_eq!(chunks_with[1].0, *b"iCCP");
    assert!(chunks_with[1].1.starts_with(b"sRGB\0\x00\x78\x01"));
    assert_eq!(chunks_with[2].0, *b"eXIf");
    assert_eq!(&chunks_with[2].1[0..4], b"II\x2A\x00");

    let png_stripped = inject_png_metadata(&png_with, Some(&exif), captured_at, false);
    let chunks_stripped = parse_png_chunks(&png_stripped);
    assert!(chunks_stripped.iter().any(|(ty, _)| ty == b"iCCP"));
    assert!(!chunks_stripped.iter().any(|(ty, _)| ty == b"eXIf"));

    // 5. TIFF16 include_exif=false strips Tag 34665 while retaining Tag 34675
    let tiff_no_exif =
        encode_tiff16_bytes(&[1000u16; 12], 2, 2, Some(&exif), captured_at, false).unwrap();
    let tags_no_exif = parse_le_tiff_ifd0_tags(&tiff_no_exif);
    assert!(tags_no_exif.contains_key(&34_675));
    assert!(!tags_no_exif.contains_key(&34_665));
    assert!(!tags_no_exif.contains_key(&271));
}

#[test]
fn test_deepening_d4_ac_d4_4_sqlite_corruption_recovery_and_pragmas() {
    let tmp = TempDir::new().unwrap();
    let db_path = tmp.path().join("catalog.db");

    // 1. Create healthy DB, verify pragmas + optimize_catalog, seed a photo, snapshot .bak
    {
        let db = CatalogDb::open(&db_path).expect("clean CatalogDb::open must succeed");
        assert_eq!(db.busy_timeout_ms().unwrap(), 5000);
        db.optimize_catalog().expect("PRAGMA optimize must succeed");
        let photo = PhotoRecord {
            id: "d4-recovery-photo".to_string(),
            file_path: "C:/photos/d4_test.jpg".to_string(),
            file_name: "d4_test.jpg".to_string(),
            folder_path: "C:/photos".to_string(),
            width: 100,
            height: 100,
            file_size: 4096,
            format: "jpeg".to_string(),
            captured_at: None,
            imported_at: "2026-06-15T12:00:00Z".to_string(),
            rating: 5,
            flag: Flag::Pick,
            color_label: ColorLabel::Green,
            exif: ExifData::default(),
            edits: EditSettings::default(),
            is_virtual_copy: false,
            parent_photo_id: None,
            copy_name: None,
            keywords: Vec::new(),
            iptc: None,
            stack_id: None,
            stack_order: 0,
        };
        db.insert_photo_if_new(&photo)
            .expect("insert_photo_if_new must succeed");
    }

    // Create a valid .bak backup, then corrupt catalog.db + plant orphaned -wal/-shm files
    let bak_path = tmp.path().join("catalog.db.v4.bak");
    fs::copy(&db_path, &bak_path).unwrap();
    fs::write(
        &db_path,
        b"THIS_IS_CORRUPT_GARBAGE_NOT_SQLITE_BYTES_0123456789",
    )
    .unwrap();
    fs::write(tmp.path().join("catalog.db-wal"), b"corrupt wal").unwrap();
    fs::write(tmp.path().join("catalog.db-shm"), b"corrupt shm").unwrap();

    // 2. Opening corrupted DB must quarantine to *.corrupt.* and restore from .bak
    {
        let recovered =
            CatalogDb::open(&db_path).expect("CatalogDb::open must self-heal from .bak");
        assert_eq!(recovered.busy_timeout_ms().unwrap(), 5000);
        assert_eq!(recovered.schema_version().unwrap(), CURRENT_SCHEMA_VERSION);
        recovered
            .optimize_catalog()
            .expect("optimize_catalog must succeed");
        let restored = recovered
            .get_photo("d4-recovery-photo")
            .unwrap()
            .expect("Photo from .bak must be restored");
        assert_eq!(restored.rating, 5);
    }

    let quarantined: Vec<_> = fs::read_dir(tmp.path())
        .unwrap()
        .flatten()
        .filter(|e| {
            e.file_name()
                .to_str()
                .is_some_and(|n| n.starts_with("catalog.db.corrupt."))
        })
        .collect();
    assert!(
        !quarantined.is_empty(),
        "AC-D4.3/D4.4: Corrupt catalog.db must be quarantined to catalog.db.corrupt.*"
    );

    // 3. Corrupt again with NO .bak present -> must cleanly initialize fresh catalog without panic
    fs::remove_file(&bak_path).unwrap();
    fs::write(&db_path, b"SECOND_CORRUPTION_WITH_NO_BACKUP_AT_ALL").unwrap();
    let fresh = CatalogDb::open(&db_path)
        .expect("CatalogDb::open must cleanly re-initialize when no backup exists");
    assert_eq!(fresh.schema_version().unwrap(), CURRENT_SCHEMA_VERSION);
    assert_eq!(fresh.busy_timeout_ms().unwrap(), 5000);
    assert!(fresh
        .list_photos(Some(&ListPhotosFilter::default()))
        .unwrap()
        .is_empty());
    fresh
        .optimize_catalog()
        .expect("optimize_catalog must succeed");
}

fn count_orphaned_temp_files(dir: &Path) -> usize {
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

#[test]
fn test_deepening_d5_ac_d5_2_missing_source_file_resilience() {
    let (_tmp, service) = setup_service();
    let media_dir = TempDir::new().unwrap();
    let export_dir = TempDir::new().unwrap();

    let src_path = media_dir.path().join("vanishing_source.png");
    DynamicImage::ImageRgb8(create_colorful_rgb_image(64, 48))
        .save(&src_path)
        .unwrap();

    let photo = service
        .import_folder(media_dir.path().to_str().unwrap())
        .expect("import should succeed")
        .photos
        .remove(0);

    // Delete original file on disk to simulate offline volume / missing media
    fs::remove_file(&src_path).expect("remove source file");

    // 1. export_photo must return clean Err without panicking or leaving orphaned files
    let out_file = export_dir.path().join("should_not_exist.jpg");
    let export_err = service
        .export_photo(
            &photo.id,
            ExportOptions {
                format: ExportFormat::Jpeg,
                quality: 90,
                output_path: out_file.to_string_lossy().to_string(),
                max_edge: None,
                watermark: None,
                include_exif: true,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .expect_err("export_photo must return Err when source file is missing");
    assert!(
        !export_err.trim().is_empty(),
        "export_photo error should be descriptive"
    );
    assert!(
        !out_file.exists(),
        "failed export must not create target file"
    );
    assert_eq!(count_orphaned_temp_files(export_dir.path()), 0);

    // 2. enhance_photo_super_res must return clean Err without mutating catalog or leaving temp files
    let sr_err = service
        .enhance_photo_super_res(&photo.id, SuperResolutionOptions::default())
        .expect_err("enhance_photo_super_res must return Err when source file is missing");
    assert!(
        !sr_err.trim().is_empty(),
        "enhance_photo_super_res error should be descriptive"
    );
    assert_eq!(count_orphaned_temp_files(media_dir.path()), 0);
    assert_eq!(count_orphaned_temp_files(service.cache_dir()), 0);

    // 3. thumbnail and preview generation on uncached missing source must return clean Err
    assert!(service.get_photo_thumbnail(&photo.id).is_err());
    assert!(service.get_photo_preview(&photo.id).is_err());

    // 4. export_batch must record clean per-item failure without panicking or leaving temp files
    let batch = service
        .export_batch(BatchExportOptions {
            photo_ids: vec![photo.id.clone()],
            output_dir: export_dir.path().to_string_lossy().to_string(),
            format: ExportFormat::Png,
            quality: 90,
            max_edge: None,
            naming_template: "{original}_batch".to_string(),
            watermark: None,
            include_exif: true,
            output_sharpening: None,
            color_space: ExportColorSpace::Srgb,
            border: None,
        })
        .expect("export_batch should return structured per-item failure report");
    assert_eq!(batch.total_count, 1);
    assert_eq!(batch.succeeded_count, 0);
    assert_eq!(batch.failed_count, 1);
    assert!(!batch.items[0].success);
    assert!(batch.items[0].error.is_some());
    assert_eq!(count_orphaned_temp_files(export_dir.path()), 0);

    // 5. Catalog remains intact and queryable
    let photos = service
        .list_photos(None)
        .expect("catalog must stay healthy");
    assert_eq!(photos.len(), 1);
    assert_eq!(photos[0].id, photo.id);
}

#[test]
fn test_deepening_d5_ac_d5_2_unwritable_export_dest_leaves_zero_tmp_files() {
    let (_tmp, service) = setup_service();
    let media_dir = TempDir::new().unwrap();
    let export_root = TempDir::new().unwrap();

    let src_path = media_dir.path().join("export_target_guard.png");
    DynamicImage::ImageRgb8(create_colorful_rgb_image(48, 36))
        .save(&src_path)
        .unwrap();

    let photo = service
        .import_folder(media_dir.path().to_str().unwrap())
        .unwrap()
        .photos
        .remove(0);

    // 1. Blocked non-directory parent (regular file used as parent directory)
    let blocking_file = export_root.path().join("blocked_parent_file");
    fs::write(&blocking_file, b"not a directory").unwrap();
    let blocked_dest = blocking_file.join("nested").join("out.jpg");
    let blocked_err = service
        .export_photo(
            &photo.id,
            ExportOptions {
                format: ExportFormat::Jpeg,
                quality: 88,
                output_path: blocked_dest.to_string_lossy().to_string(),
                max_edge: None,
                watermark: None,
                include_exif: true,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .expect_err("export_photo into non-directory parent must return Err");
    assert!(!blocked_err.trim().is_empty());
    assert_eq!(count_orphaned_temp_files(export_root.path()), 0);

    // 2. Destination path is an existing directory -> atomic temp write created then rename fails & cleans up
    let dir_target = export_root.path().join("existing_dir_collision");
    fs::create_dir_all(&dir_target).unwrap();
    let rename_err = service
        .export_photo(
            &photo.id,
            ExportOptions {
                format: ExportFormat::Png,
                quality: 90,
                output_path: dir_target.to_string_lossy().to_string(),
                max_edge: None,
                watermark: None,
                include_exif: true,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .expect_err("export_photo onto an existing directory must return Err");
    assert!(!rename_err.trim().is_empty());
    assert_eq!(
        count_orphaned_temp_files(export_root.path()),
        0,
        "AC-D5.2: failed atomic rename must leave 0 orphaned .tmp/.part files"
    );

    // 3. Empty output_path & blocked batch output_dir both fail cleanly with 0 temp files
    assert!(service
        .export_photo(
            &photo.id,
            ExportOptions {
                format: ExportFormat::Jpeg,
                quality: 90,
                output_path: "   ".to_string(),
                max_edge: None,
                watermark: None,
                include_exif: true,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .is_err());

    assert!(service
        .export_batch(BatchExportOptions {
            photo_ids: vec![photo.id.clone()],
            output_dir: blocking_file.to_string_lossy().to_string(),
            format: ExportFormat::Jpeg,
            quality: 90,
            max_edge: None,
            naming_template: "{original}_out".to_string(),
            watermark: None,
            include_exif: true,
            output_sharpening: None,
            color_space: ExportColorSpace::Srgb,
            border: None,
        })
        .is_err());
    assert_eq!(count_orphaned_temp_files(export_root.path()), 0);
}

#[test]
fn test_deepening_d5_ac_d5_2_unknown_and_malformed_photo_ids() {
    let (_tmp, service) = setup_service();
    let export_dir = TempDir::new().unwrap();

    for bad_id in [
        "nonexistent-photo-id-0000",
        "../../etc/passwd; DROP TABLE photos;--",
    ] {
        assert!(
            service
                .update_photo_edits(bad_id, EditSettings::default())
                .is_err(),
            "update_photo_edits must Err for '{}'",
            bad_id
        );
        assert!(
            service.reset_photo_edits(bad_id).is_err(),
            "reset_photo_edits must Err for '{}'",
            bad_id
        );
        assert!(
            service
                .update_photo_metadata(
                    bad_id,
                    PhotoMetadataPatch {
                        rating: Some(4),
                        flag: Some(Flag::Pick),
                        color_label: Some(ColorLabel::Blue),
                    },
                )
                .is_err(),
            "update_photo_metadata must Err for '{}'",
            bad_id
        );
        assert!(
            service.get_photo_thumbnail(bad_id).is_err(),
            "get_photo_thumbnail must Err for '{}'",
            bad_id
        );
        assert!(
            service.get_photo_preview(bad_id).is_err(),
            "get_photo_preview must Err for '{}'",
            bad_id
        );
        assert!(
            service
                .export_photo(
                    bad_id,
                    ExportOptions {
                        format: ExportFormat::Jpeg,
                        quality: 90,
                        output_path: export_dir
                            .path()
                            .join("unknown.jpg")
                            .to_string_lossy()
                            .to_string(),
                        max_edge: None,
                        watermark: None,
                        include_exif: true,
                        output_sharpening: None,
                        color_space: ExportColorSpace::Srgb,
                        border: None,
                    },
                )
                .is_err(),
            "export_photo must Err for '{}'",
            bad_id
        );
        assert!(
            service
                .enhance_photo_super_res(bad_id, SuperResolutionOptions::default())
                .is_err(),
            "enhance_photo_super_res must Err for '{}'",
            bad_id
        );
        assert!(
            service.export_xmp_sidecar(bad_id).is_err(),
            "export_xmp_sidecar must Err for '{}'",
            bad_id
        );
        assert!(
            service.import_xmp_sidecar(bad_id, None).is_err(),
            "import_xmp_sidecar must Err for '{}'",
            bad_id
        );
        assert!(
            service
                .create_snapshot(CreateSnapshotInput {
                    photo_id: bad_id.to_string(),
                    name: "Orphan Snapshot".to_string(),
                    edits: EditSettings::default(),
                })
                .is_err(),
            "create_snapshot must Err for '{}'",
            bad_id
        );
        assert!(
            service.create_virtual_copy(bad_id, None).is_err(),
            "create_virtual_copy must Err for '{}'",
            bad_id
        );
        assert!(
            service
                .add_keywords(bad_id, vec!["landscape".to_string()])
                .is_err(),
            "add_keywords must Err for '{}'",
            bad_id
        );
        assert!(
            service.remove_keyword(bad_id, "landscape").is_err(),
            "remove_keyword must Err for '{}'",
            bad_id
        );
        assert!(
            service
                .add_to_collection(CollectionPhotosInput {
                    collection_id: "nonexistent-collection-id".to_string(),
                    photo_ids: vec![bad_id.to_string()],
                })
                .is_err(),
            "add_to_collection must Err for unknown collection"
        );
        assert!(
            service
                .remove_from_collection(CollectionPhotosInput {
                    collection_id: "nonexistent-collection-id".to_string(),
                    photo_ids: vec![bad_id.to_string()],
                })
                .is_err(),
            "remove_from_collection must Err for unknown collection"
        );
        assert!(!service
            .delete_photo_from_catalog(bad_id)
            .expect("delete_photo_from_catalog should return Ok(false) for missing ID"));
    }

    assert_eq!(count_orphaned_temp_files(export_dir.path()), 0);
    assert!(service.list_photos(None).unwrap().is_empty());
}

#[test]
fn test_deepening_d6_ac_d6_1_atomic_batch_develop_sync_100_photos() {
    use std::time::Instant;

    let tmp = TempDir::new().unwrap();
    let db_path = tmp.path().join("catalog_d6.db");
    let cache_dir = tmp.path().join("cache_d6");

    // 1. Verify exact camelCase JSON contract for BatchEditUpdateItem & BatchSyncEditsResult
    let sample_item = BatchEditUpdateItem {
        photo_id: "photo-001".to_string(),
        edits: EditSettings {
            exposure: 1.4,
            saturation: -50.0,
            ..Default::default()
        },
    };
    let item_json = serde_json::to_value(&sample_item).unwrap();
    let item_obj = item_json.as_object().unwrap();
    assert!(item_obj.contains_key("photoId"));
    assert!(item_obj.contains_key("edits"));
    let item_roundtrip: BatchEditUpdateItem = serde_json::from_value(item_json).unwrap();
    assert_eq!(item_roundtrip, sample_item);

    let empty_res = BatchSyncEditsResult {
        updated_count: 0,
        photos: Vec::new(),
    };
    let res_json = serde_json::to_value(&empty_res).unwrap();
    let res_obj = res_json.as_object().unwrap();
    assert!(res_obj.contains_key("updatedCount"));
    assert!(res_obj.contains_key("photos"));
    assert_eq!(res_obj["updatedCount"], 0);

    // 2. Seed 100 photos cleanly via single batch insert
    let db = CatalogDb::open(&db_path).unwrap();
    let seed_records: Vec<PhotoRecord> = (0..100)
        .map(|i| PhotoRecord {
            id: format!("d6-photo-{:03}", i),
            file_path: format!("C:\\Shoot\\IMG_{:04}.jpg", i),
            file_name: format!("IMG_{:04}.jpg", i),
            folder_path: "C:\\Shoot".to_string(),
            width: 6000,
            height: 4000,
            file_size: 8_400_000,
            format: "jpeg".to_string(),
            captured_at: Some(format!("2026-05-01T12:00:{:02}Z", i % 60)),
            imported_at: "2026-05-01T13:00:00Z".to_string(),
            rating: 3,
            flag: Flag::Pick,
            color_label: ColorLabel::None,
            exif: ExifData::default(),
            edits: EditSettings::default(),
            is_virtual_copy: false,
            parent_photo_id: None,
            copy_name: None,
            keywords: Vec::new(),
            iptc: None,
            stack_id: None,
            stack_order: 0,
        })
        .collect();
    let inserted = db.insert_photos_batch(&seed_records).unwrap();
    assert_eq!(inserted.len(), 100);
    drop(db);

    let service = CatalogService::new(db_path.clone(), cache_dir.clone()).unwrap();
    service
        .add_keywords("d6-photo-000", vec!["hero".to_string()])
        .unwrap();

    // 3. Empty batch returns cleanly with updated_count == 0
    let empty = service.sync_photo_edits_batch(Vec::new()).unwrap();
    assert_eq!(empty.updated_count, 0);
    assert!(empty.photos.is_empty());

    // 4. Sync 100 photos atomically + mix in unknown/malformed IDs + out-of-range values
    let mut batch_items: Vec<BatchEditUpdateItem> = (0..100)
        .map(|i| BatchEditUpdateItem {
            photo_id: format!("d6-photo-{:03}", i),
            edits: EditSettings {
                exposure: if i == 0 { 9.5 } else { 1.40 },
                saturation: if i == 0 { -250.0 } else { -50.0 },
                highlights: if i == 1 { -180.0 } else { -35.0 },
                clarity: if i == 1 { f64::NAN } else { 22.0 },
                temperature: 12.0,
                ..Default::default()
            },
        })
        .collect();
    // Inject unknown & SQL-injection-like IDs that MUST be skipped safely without aborting valid rows
    batch_items.push(BatchEditUpdateItem {
        photo_id: "nonexistent-photo-999".to_string(),
        edits: EditSettings {
            exposure: 2.0,
            ..Default::default()
        },
    });
    batch_items.push(BatchEditUpdateItem {
        photo_id: "'; DROP TABLE photos;--".to_string(),
        edits: EditSettings::default(),
    });

    let started = Instant::now();
    let sync_result = service.sync_photo_edits_batch(batch_items).unwrap();
    let elapsed_ms = started.elapsed().as_secs_f64() * 1000.0;

    assert_eq!(
        sync_result.updated_count, 100,
        "All 100 valid photos must update while 2 unknown IDs are safely skipped"
    );
    assert_eq!(sync_result.photos.len(), 100);
    let max_budget_ms = if cfg!(debug_assertions) { 100.0 } else { 20.0 };
    assert!(
        elapsed_ms < max_budget_ms,
        "AC-D6.1: 100-photo atomic SQLite batch sync must complete in < {:.0} ms (took {:.2} ms)",
        max_budget_ms,
        elapsed_ms
    );

    // 5. Verify clamping and keyword preservation on returned records
    let p0 = sync_result
        .photos
        .iter()
        .find(|p| p.id == "d6-photo-000")
        .unwrap();
    assert_eq!(p0.edits.exposure, 5.0, "exposure 9.5 must clamp to 5.0");
    assert_eq!(
        p0.edits.saturation, -100.0,
        "saturation -250.0 must clamp to -100.0"
    );
    assert_eq!(p0.keywords, vec!["hero".to_string()]);

    let p1 = sync_result
        .photos
        .iter()
        .find(|p| p.id == "d6-photo-001")
        .unwrap();
    assert_eq!(
        p1.edits.highlights, -100.0,
        "highlights -180.0 must clamp to -100.0"
    );
    assert_eq!(
        p1.edits.clarity, 0.0,
        "NaN clarity must clamp safely to 0.0"
    );

    let p99 = sync_result
        .photos
        .iter()
        .find(|p| p.id == "d6-photo-099")
        .unwrap();
    assert_eq!(p99.edits.exposure, 1.40);
    assert_eq!(p99.edits.saturation, -50.0);
    assert_eq!(p99.edits.highlights, -35.0);
    assert_eq!(p99.edits.temperature, 12.0);

    // 6. Re-open CatalogService from disk and verify durable persistence of all 100 photos
    drop(service);
    let reopened = CatalogService::new(db_path, cache_dir).unwrap();
    let persisted = reopened.list_photos(None).unwrap();
    assert_eq!(persisted.len(), 100);
    assert!(persisted.iter().all(|p| p.edits.temperature == 12.0));
}

#[test]
fn test_deepening_d6_ac_d6_2_pipeline_hdr16_extraction_precision() {
    use image::{ImageBuffer, Rgb as ImgRgb};

    // Build a 16-bit smooth tonal ramp (1024 x 8 = 8192 pixels covering 0..65535)
    let (w, h) = (1024u32, 8u32);
    let mut grad16 = Vec::with_capacity((w * h * 3) as usize);
    for y in 0..h {
        for x in 0..w {
            let idx = y * w + x;
            let v = ((idx as u64 * 65_535) / ((w * h - 1) as u64)) as u16;
            grad16.push(v);
            grad16.push(v);
            grad16.push(v);
        }
    }

    let edits = EditSettings {
        exposure: 0.35,
        contrast: 18.0,
        highlights: -20.0,
        shadows: 15.0,
        vignette: -15.0,
        ..Default::default()
    };

    // Verify all re-export paths resolve to the exact same extracted pipeline_hdr16 functions
    let out_direct =
        darkknight_lib::imaging::pipeline_hdr16::apply_edits_to_rgb16(&grad16, w, h, &edits);
    let out_imaging = apply_edits_to_rgb16(&grad16, w, h, &edits);
    let out_pipeline =
        darkknight_lib::imaging::pipeline::apply_edits_to_rgb16(&grad16, w, h, &edits);
    assert_eq!(out_direct, out_imaging);
    assert_eq!(out_direct, out_pipeline);

    let unique_levels: std::collections::HashSet<u16> =
        out_direct.iter().step_by(3).copied().collect();
    assert!(
        unique_levels.len() >= 4_000,
        "AC-D6.2: extracted pipeline_hdr16 must preserve full 16-bit precision (>= 4,000 unique levels), got {}",
        unique_levels.len()
    );

    // Verify apply_edits_to_dynamic_image_u16 preserves crop geometry & 16-bit precision
    let rgb16_buf = ImageBuffer::<ImgRgb<u16>, Vec<u16>>::from_raw(w, h, grad16).unwrap();
    let cropped_edits = EditSettings {
        exposure: 0.25,
        crop_x: 0.25,
        crop_y: 0.0,
        crop_w: 0.5,
        crop_h: 1.0,
        ..Default::default()
    };
    let (cropped16, cw, ch) =
        apply_edits_to_dynamic_image_u16(DynamicImage::ImageRgb16(rgb16_buf), &cropped_edits);
    assert_eq!(cw, 512);
    assert_eq!(ch, 8);
    assert_eq!(cropped16.len(), (cw * ch * 3) as usize);
    let cropped_unique: std::collections::HashSet<u16> =
        cropped16.iter().step_by(3).copied().collect();
    assert!(
        cropped_unique.len() >= 2_000,
        "AC-D6.2: cropped 16-bit DynamicImage pipeline must preserve >= 2,000 unique u16 levels, got {}",
        cropped_unique.len()
    );
}

#[test]
fn test_deepening_d7_ac_d7_5_exported_exif_roundtrip_and_canon_rfs_lens_fallback() {
    // 1. Dynamic EXIF Software tag must always match Cargo package version
    let expected_software = format!("DarkKnight {}", env!("CARGO_PKG_VERSION"));
    assert_eq!(SOFTWARE_TAG, expected_software);
    assert!(SOFTWARE_TAG.starts_with("DarkKnight "));

    // 2. Export a Canon EOS R50 photo to JPEG, PNG, and 16-bit TIFF with include_exif=true
    let tmp = TempDir::new().unwrap();
    let src_path = tmp.path().join("canon_eos_r50_source.png");
    DynamicImage::ImageRgb8(create_colorful_rgb_image(32, 24))
        .save(&src_path)
        .unwrap();

    let expected_exif = ExifData {
        camera_make: Some("Canon".to_string()),
        camera_model: Some("Canon EOS R50".to_string()),
        lens: Some("RF-S 18-45mm F4.5-6.3 IS STM".to_string()),
        iso: Some(400),
        shutter_speed: Some("1/250".to_string()),
        aperture: Some(5.6),
        focal_length: Some(35.0),
        as_shot_kelvin: None,
    };
    let captured_at = Some("2026-06-15T14:30:22Z".to_string());

    let photo = PhotoRecord {
        id: "d7-eos-r50-roundtrip".to_string(),
        file_path: src_path.to_string_lossy().to_string(),
        file_name: "canon_eos_r50_source.png".to_string(),
        folder_path: tmp.path().to_string_lossy().to_string(),
        width: 32,
        height: 24,
        file_size: fs::metadata(&src_path).unwrap().len(),
        format: "png".to_string(),
        captured_at: captured_at.clone(),
        imported_at: "2026-06-15T15:00:00Z".to_string(),
        rating: 5,
        flag: Flag::Pick,
        color_label: ColorLabel::None,
        exif: expected_exif.clone(),
        edits: EditSettings::default(),
        is_virtual_copy: false,
        parent_photo_id: None,
        copy_name: None,
        keywords: Vec::new(),
        iptc: None,
        stack_id: None,
        stack_order: 0,
    };

    let targets = [
        (ExportFormat::Jpeg, tmp.path().join("eos_r50_export.jpg")),
        (ExportFormat::Png, tmp.path().join("eos_r50_export.png")),
        (ExportFormat::Tiff16, tmp.path().join("eos_r50_export.tif")),
    ];

    for (format, out_path) in &targets {
        export_photo_file(
            &photo,
            &ExportOptions {
                format: *format,
                quality: 92,
                output_path: out_path.to_string_lossy().to_string(),
                max_edge: None,
                watermark: None,
                include_exif: true,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .unwrap_or_else(|e| panic!("Export {:?} failed: {}", format, e));

        // Re-parse exported file from disk via extract_exif + extract_exif_software
        let (parsed_exif, parsed_dt) = extract_exif(out_path);
        assert_eq!(
            parsed_exif.camera_make.as_deref(),
            Some("Canon"),
            "Make mismatch for {:?}",
            format
        );
        assert_eq!(
            parsed_exif.camera_model.as_deref(),
            Some("Canon EOS R50"),
            "Model mismatch for {:?}",
            format
        );
        assert_eq!(
            parsed_exif.lens.as_deref(),
            Some("RF-S 18-45mm F4.5-6.3 IS STM"),
            "LensModel mismatch for {:?}",
            format
        );
        assert_eq!(parsed_exif.iso, Some(400), "ISO mismatch for {:?}", format);
        assert_eq!(
            parsed_exif.shutter_speed.as_deref(),
            Some("1/250"),
            "ShutterSpeed mismatch for {:?}",
            format
        );
        assert_eq!(
            parsed_exif.aperture,
            Some(5.6),
            "Aperture mismatch for {:?}",
            format
        );
        assert_eq!(
            parsed_exif.focal_length,
            Some(35.0),
            "FocalLength mismatch for {:?}",
            format
        );
        assert_eq!(
            parsed_dt, captured_at,
            "captured_at mismatch for {:?}",
            format
        );
        assert_eq!(
            extract_exif_software(out_path).as_deref(),
            Some(expected_software.as_str()),
            "Dynamic Software tag mismatch for {:?}",
            format
        );

        // Verify in-memory byte parsers match disk round-trip
        let raw_bytes = fs::read(out_path).unwrap();
        let (bytes_exif, bytes_dt) = parse_exif_bytes(&raw_bytes);
        assert_eq!(bytes_exif, expected_exif);
        assert_eq!(bytes_dt, captured_at);
        assert_eq!(
            parse_exif_software_bytes(&raw_bytes).as_deref(),
            Some(expected_software.as_str())
        );

        if *format == ExportFormat::Png {
            let (png_exif, png_dt) = extract_exif_from_png_bytes(&raw_bytes);
            assert_eq!(png_exif, expected_exif);
            assert_eq!(png_dt, captured_at);
        } else if *format == ExportFormat::Tiff16 {
            let (tif_exif, tif_dt) = extract_exif_from_tiff_bytes(&raw_bytes);
            assert_eq!(tif_exif, expected_exif);
            assert_eq!(tif_dt, captured_at);
        }
    }

    // 3. Verify pure format_lens_specification helper for Canon RF-S / RF & generic lenses
    assert_eq!(
        format_lens_specification(18.0, 45.0, 4.5, 6.3, Some("Canon EOS R50")).as_deref(),
        Some("RF-S 18-45mm f/4.5-6.3")
    );
    assert_eq!(
        format_lens_specification(18.0, 45.0, 4.5, 6.3, None).as_deref(),
        Some("18-45mm f/4.5-6.3")
    );
    assert_eq!(
        format_lens_specification(18.0, 150.0, 3.5, 6.3, Some("Canon EOS R10")).as_deref(),
        Some("RF-S 18-150mm f/3.5-6.3")
    );
    assert_eq!(
        format_lens_specification(55.0, 210.0, 5.0, 7.1, Some("Canon EOS R7")).as_deref(),
        Some("RF-S 55-210mm f/5-7.1")
    );
    assert_eq!(
        format_lens_specification(50.0, 50.0, 1.8, 1.8, Some("Canon EOS R50")).as_deref(),
        Some("RF 50mm f/1.8")
    );
    assert_eq!(
        format_lens_specification(50.0, 50.0, 1.8, 1.8, None).as_deref(),
        Some("50mm f/1.8")
    );
    assert_eq!(
        format_lens_specification(0.0, 45.0, 4.5, 6.3, Some("Canon EOS R50")),
        None
    );

    // 4. Verify Canon MakerNote & LensType ID fallback lookup
    assert_eq!(
        resolve_canon_lens_fallback(Some(4154), None).as_deref(),
        Some("RF-S18-45mm F4.5-6.3 IS STM")
    );
    assert_eq!(
        resolve_canon_lens_fallback(Some(4145), None).as_deref(),
        Some("RF50mm F1.8 STM")
    );
    assert_eq!(
        resolve_canon_lens_fallback(None, Some(b"\x00\x95\x00RF-S18-45mm F4.5-6.3 IS STM\0\x00"))
            .as_deref(),
        Some("RF-S18-45mm F4.5-6.3 IS STM")
    );

    // 5. Synthetic TIFF EXIF with LensSpecification (0xA432) and NO LensModel (0xA434)
    let build_synthetic_canon_tiff =
        |exif_tag: u16, exif_ty: u16, exif_cnt: u32, exif_val: &[u8]| {
            let mut out = Vec::new();
            out.extend_from_slice(b"II\x2A\x00\x08\x00\x00\x00");
            // IFD0 at offset 8: 3 entries (Make=271, Model=272, ExifIFD=34665) -> 2 + 36 + 4 = 42 bytes (ends at 50)
            let make = b"Canon\0";
            let model = b"Canon EOS R50\0";
            let make_off = 50u32;
            let model_off = make_off + make.len() as u32;
            let exif_ifd_off = (model_off + model.len() as u32 + 1) & !1;
            let exif_val_off = exif_ifd_off + 2 + 12 + 4;

            out.extend_from_slice(&3u16.to_le_bytes());
            // Tag 271 Make
            out.extend_from_slice(&271u16.to_le_bytes());
            out.extend_from_slice(&2u16.to_le_bytes());
            out.extend_from_slice(&(make.len() as u32).to_le_bytes());
            out.extend_from_slice(&make_off.to_le_bytes());
            // Tag 272 Model
            out.extend_from_slice(&272u16.to_le_bytes());
            out.extend_from_slice(&2u16.to_le_bytes());
            out.extend_from_slice(&(model.len() as u32).to_le_bytes());
            out.extend_from_slice(&model_off.to_le_bytes());
            // Tag 34665 ExifIFDPointer
            out.extend_from_slice(&34_665u16.to_le_bytes());
            out.extend_from_slice(&4u16.to_le_bytes());
            out.extend_from_slice(&1u32.to_le_bytes());
            out.extend_from_slice(&exif_ifd_off.to_le_bytes());
            // Next IFD = 0
            out.extend_from_slice(&0u32.to_le_bytes());
            out.extend_from_slice(make);
            out.extend_from_slice(model);
            if out.len() % 2 != 0 {
                out.push(0);
            }
            // ExifIFD: 1 entry
            out.extend_from_slice(&1u16.to_le_bytes());
            out.extend_from_slice(&exif_tag.to_le_bytes());
            out.extend_from_slice(&exif_ty.to_le_bytes());
            out.extend_from_slice(&exif_cnt.to_le_bytes());
            out.extend_from_slice(&exif_val_off.to_le_bytes());
            out.extend_from_slice(&0u32.to_le_bytes());
            out.extend_from_slice(exif_val);
            out
        };

    let mut lens_spec_bytes = Vec::with_capacity(32);
    for (num, denom) in [(18u32, 1u32), (45, 1), (45, 10), (63, 10)] {
        lens_spec_bytes.extend_from_slice(&num.to_le_bytes());
        lens_spec_bytes.extend_from_slice(&denom.to_le_bytes());
    }
    let tiff_lens_spec = build_synthetic_canon_tiff(0xA432, 5, 4, &lens_spec_bytes);
    let (parsed_spec_exif, _) = parse_exif_bytes(&tiff_lens_spec);
    assert_eq!(parsed_spec_exif.camera_make.as_deref(), Some("Canon"));
    assert_eq!(
        parsed_spec_exif.camera_model.as_deref(),
        Some("Canon EOS R50")
    );
    assert_eq!(
        parsed_spec_exif.lens.as_deref(),
        Some("RF-S 18-45mm f/4.5-6.3"),
        "Missing LensModel must fall back cleanly to Canon RF-S LensSpecification"
    );

    let maker_note = b"\x00\x01\x00\x95RF-S18-150mm F3.5-6.3 IS STM\0\x00";
    let tiff_makernote = build_synthetic_canon_tiff(0x927C, 7, maker_note.len() as u32, maker_note);
    let (parsed_mn_exif, _) = extract_exif_from_tiff_bytes(&tiff_makernote);
    assert_eq!(
        parsed_mn_exif.lens.as_deref(),
        Some("RF-S18-150mm F3.5-6.3 IS STM"),
        "Missing LensModel with Canon MakerNote must resolve embedded RF-S lens string"
    );
}

#[test]
fn test_deepening_d8_ac_d8_1_color_range_mask_serde_selectivity_and_export() {
    // 1. Legacy Sprint 5-D7 MaskLayer JSON (missing Color Range fields) deserializes with defaults
    let legacy_mask_json = r#"{
        "id": "legacy-luma-1",
        "name": "Legacy Luma",
        "type": "luminance",
        "enabled": true,
        "inverted": false,
        "feather": 35.0,
        "lumaMin": 0.6,
        "lumaMax": 1.0,
        "adjustments": { "exposure": -1.0 }
    }"#;
    let legacy_mask: MaskLayer =
        serde_json::from_str(legacy_mask_json).expect("legacy MaskLayer JSON must deserialize");
    assert_eq!(legacy_mask.mask_type, MaskType::Luminance);
    assert_eq!(legacy_mask.color_hue, 210.0);
    assert_eq!(legacy_mask.color_sat_min, 0.15);
    assert_eq!(legacy_mask.color_range, 30.0);
    assert_eq!(legacy_mask.color_feather, 40.0);

    // 2. MaskType::ColorRange serializes as camelCase "colorRange" and round-trips cleanly
    let sky_mask = MaskLayer {
        id: "mask-color-sky".to_string(),
        name: "Blue Sky Range".to_string(),
        mask_type: MaskType::ColorRange,
        enabled: true,
        inverted: false,
        color_hue: 210.0,
        color_sat_min: 0.15,
        color_range: 30.0,
        color_feather: 40.0,
        brush_strokes: Vec::new(),
        intersect: MaskIntersectConfig::default(),
        adjustments: MaskAdjustments {
            exposure: -2.5,
            ..Default::default()
        },
        ..Default::default()
    };
    let sky_val = serde_json::to_value(&sky_mask).unwrap();
    assert_eq!(sky_val["type"], "colorRange");
    assert_eq!(sky_val["colorHue"], 210.0);
    assert_eq!(sky_val["colorSatMin"], 0.15);
    assert_eq!(sky_val["colorRange"], 30.0);
    assert_eq!(sky_val["colorFeather"], 40.0);
    let roundtrip: MaskLayer = serde_json::from_value(sky_val).unwrap();
    assert_eq!(roundtrip, sky_mask);

    // 3. Full-res export selectivity: Sky Blue (H=210) darkened, Red/Orange (H=15) & Gray untouched
    let (_tmp, service) = setup_service();
    let media_dir = TempDir::new().unwrap();
    let export_dir = TempDir::new().unwrap();

    // 3-band 180x60 test plate:
    //   x in 0..60    -> Sky Blue     RGB(51, 140, 230)  (H ≈ 210°, S ≈ 0.78)
    //   x in 60..120  -> Warm Orange  RGB(230, 89, 38)   (H ≈ 16°,  S ≈ 0.83)
    //   x in 120..180 -> Neutral Gray RGB(150, 150, 150) (S = 0.0)
    let plate_path = media_dir.path().join("color_range_plate.png");
    let mut plate = RgbImage::new(180, 60);
    for y in 0..60 {
        for x in 0..180 {
            let px = if x < 60 {
                Rgb([51, 140, 230])
            } else if x < 120 {
                Rgb([230, 89, 38])
            } else {
                Rgb([150, 150, 150])
            };
            plate.put_pixel(x, y, px);
        }
    }
    DynamicImage::ImageRgb8(plate.clone())
        .save(&plate_path)
        .unwrap();
    let hash_before = sha256_file(&plate_path);

    let base_blue_luma = region_mean_luma_255(&plate, 5, 5, 55, 55);
    let base_orange_luma = region_mean_luma_255(&plate, 65, 5, 115, 55);
    let base_gray_luma = region_mean_luma_255(&plate, 125, 5, 175, 55);

    let photo = service
        .import_folder(media_dir.path().to_str().unwrap())
        .unwrap()
        .photos
        .remove(0);

    let saved = service
        .update_photo_edits(
            &photo.id,
            EditSettings {
                masks: vec![sky_mask.clone()],
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(saved.edits.masks.len(), 1);
    assert_eq!(saved.edits.masks[0].mask_type, MaskType::ColorRange);

    let out_sky = export_dir.path().join("color_range_sky.png");
    service
        .export_photo(
            &photo.id,
            ExportOptions {
                format: ExportFormat::Png,
                quality: 95,
                output_path: out_sky.to_string_lossy().to_string(),
                max_edge: None,
                watermark: None,
                include_exif: true,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .unwrap();
    let dec_sky = image::open(&out_sky).unwrap().to_rgb8();
    let sky_blue_luma = region_mean_luma_255(&dec_sky, 5, 5, 55, 55);
    let sky_orange_luma = region_mean_luma_255(&dec_sky, 65, 5, 115, 55);
    let sky_gray_luma = region_mean_luma_255(&dec_sky, 125, 5, 175, 55);

    assert!(
        base_blue_luma - sky_blue_luma > 35.0,
        "ColorRange(210°) -2.5 EV must strongly darken blue sky (before={:.2}, after={:.2})",
        base_blue_luma,
        sky_blue_luma
    );
    assert!(
        (sky_orange_luma - base_orange_luma).abs() < 1.5,
        "ColorRange(210°) must leave warm red/orange untouched (before={:.2}, after={:.2})",
        base_orange_luma,
        sky_orange_luma
    );
    assert!(
        (sky_gray_luma - base_gray_luma).abs() < 1.5,
        "ColorRange(210°) saturation gate must leave neutral gray untouched (before={:.2}, after={:.2})",
        base_gray_luma,
        sky_gray_luma
    );

    // 4. Inverted ColorRange mask: Blue sky stays untouched while warm orange & gray darken
    let inverted_sky = MaskLayer {
        inverted: true,
        ..sky_mask
    };
    service
        .update_photo_edits(
            &photo.id,
            EditSettings {
                masks: vec![inverted_sky],
                ..Default::default()
            },
        )
        .unwrap();
    let out_inv = export_dir.path().join("color_range_inverted.png");
    service
        .export_photo(
            &photo.id,
            ExportOptions {
                format: ExportFormat::Png,
                quality: 95,
                output_path: out_inv.to_string_lossy().to_string(),
                max_edge: None,
                watermark: None,
                include_exif: true,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .unwrap();
    let dec_inv = image::open(&out_inv).unwrap().to_rgb8();
    let inv_blue_luma = region_mean_luma_255(&dec_inv, 5, 5, 55, 55);
    let inv_orange_luma = region_mean_luma_255(&dec_inv, 65, 5, 115, 55);
    let inv_gray_luma = region_mean_luma_255(&dec_inv, 125, 5, 175, 55);

    assert!(
        (inv_blue_luma - base_blue_luma).abs() < 1.5,
        "Inverted ColorRange(210°) must keep blue sky untouched (before={:.2}, after={:.2})",
        base_blue_luma,
        inv_blue_luma
    );
    assert!(
        base_orange_luma - inv_orange_luma > 35.0,
        "Inverted ColorRange(210°) must darken warm orange (before={:.2}, after={:.2})",
        base_orange_luma,
        inv_orange_luma
    );
    assert!(
        base_gray_luma - inv_gray_luma > 35.0,
        "Inverted ColorRange(210°) must darken neutral gray (before={:.2}, after={:.2})",
        base_gray_luma,
        inv_gray_luma
    );

    // 5. Original source file remains 100% non-destructively immutable
    assert_eq!(sha256_file(&plate_path), hash_before);
}

#[test]
fn test_deepening_d9_ac_d9_1_perspective_keystone_legacy_zero_black_corners_and_hdr16() {
    use darkknight_lib::imaging::geometry::{perspective_rgb16, warp_perspective_uv};
    use image::ImageBuffer;

    // 1. Legacy Sprint 1-D8 EditSettings JSON (without perspectiveVertical / perspectiveHorizontal)
    //    deserializes cleanly with both perspective fields == 0.0 and remains identity.
    let legacy_json = r#"{
        "temperature": 0.0,
        "exposure": 0.0,
        "straighten": 0.0,
        "lensDistortion": 0.0,
        "processVersion": 2
    }"#;
    let legacy: EditSettings =
        serde_json::from_str(legacy_json).expect("legacy Sprint 1-D8 EditSettings JSON must parse");
    assert_eq!(legacy.perspective_vertical, 0.0);
    assert_eq!(legacy.perspective_horizontal, 0.0);
    assert!(legacy.is_identity());
    assert!(!legacy.has_geometry_edits());

    // 2. Clamping (-100..=100 + NaN/Inf -> 0.0), identity/geometry flags, and camelCase JSON
    let wild = EditSettings {
        perspective_vertical: -250.0,
        perspective_horizontal: 175.0,
        ..Default::default()
    };
    let clamped_wild = wild.clamped();
    assert_eq!(clamped_wild.perspective_vertical, -100.0);
    assert_eq!(clamped_wild.perspective_horizontal, 100.0);
    assert!(!clamped_wild.is_identity());
    assert!(clamped_wild.has_geometry_edits());

    let non_finite = EditSettings {
        perspective_vertical: f64::NAN,
        perspective_horizontal: f64::INFINITY,
        ..Default::default()
    }
    .clamped();
    assert_eq!(non_finite.perspective_vertical, 0.0);
    assert_eq!(non_finite.perspective_horizontal, 0.0);
    assert!(non_finite.is_identity());

    let persp_edits = EditSettings {
        perspective_vertical: -80.0,
        perspective_horizontal: 60.0,
        ..Default::default()
    };
    let json_val = serde_json::to_value(&persp_edits).expect("serialize EditSettings");
    assert_eq!(json_val["perspectiveVertical"], -80.0);
    assert_eq!(json_val["perspectiveHorizontal"], 60.0);
    let roundtrip: EditSettings = serde_json::from_value(json_val).unwrap();
    assert_eq!(roundtrip, persp_edits);

    // 3. Auto-inscribed corner safety: uniform bright white (255, 255, 255) test image must have
    //    ZERO black corner pixels (min channel >= 250 across all 4 corners & entire buffer)
    //    in BOTH 8-bit pipeline.rs AND 16-bit pipeline_hdr16.rs at (-80, +60) and extreme corners.
    let (w, h) = (96_u32, 72_u32);
    let bright_rgb8 = RgbImage::from_pixel(w, h, Rgb([255, 255, 255]));
    let bright_rgb16 = vec![65_535_u16; (w * h * 3) as usize];

    for (pv, ph) in [(-80.0, 60.0), (-100.0, 0.0), (100.0, -100.0)] {
        let edits = EditSettings {
            perspective_vertical: pv,
            perspective_horizontal: ph,
            ..Default::default()
        };

        // 8-bit pipeline
        let out8 =
            apply_edits_to_image(&DynamicImage::ImageRgb8(bright_rgb8.clone()), &edits).into_rgb8();
        for (cx, cy) in [(0, 0), (w - 1, 0), (0, h - 1), (w - 1, h - 1)] {
            let p = out8.get_pixel(cx, cy).0;
            assert!(
                p[0] >= 250 && p[1] >= 250 && p[2] >= 250,
                "8-bit corner ({},{}) at ({},{}) must have no black wedge, got {:?}",
                cx,
                cy,
                pv,
                ph,
                p
            );
        }
        assert!(
            out8.as_raw().iter().all(|&c| c >= 250),
            "8-bit uniform bright image must have zero darkened pixels at ({},{})",
            pv,
            ph
        );

        // 16-bit pipeline via apply_edits_to_dynamic_image_u16
        let src16_buf =
            ImageBuffer::<Rgb<u16>, Vec<u16>>::from_raw(w, h, bright_rgb16.clone()).unwrap();
        let (out16_dyn, ow, oh) =
            apply_edits_to_dynamic_image_u16(DynamicImage::ImageRgb16(src16_buf), &edits);
        assert_eq!((ow, oh), (w, h));
        let min_u16 = (250_u32 * 257) as u16;
        for (cx, cy) in [(0, 0), (w - 1, 0), (0, h - 1), (w - 1, h - 1)] {
            let idx = ((cy * w + cx) * 3) as usize;
            assert!(
                out16_dyn[idx] >= min_u16
                    && out16_dyn[idx + 1] >= min_u16
                    && out16_dyn[idx + 2] >= min_u16,
                "16-bit DynamicImage corner ({},{}) at ({},{}) must have no black wedge",
                cx,
                cy,
                pv,
                ph
            );
        }

        // 16-bit pipeline via direct apply_edits_to_rgb16
        let out16_direct = apply_edits_to_rgb16(&bright_rgb16, w, h, &edits);
        assert_eq!(
            out16_direct, out16_dyn,
            "Direct apply_edits_to_rgb16 must match apply_edits_to_dynamic_image_u16 bit-for-bit"
        );
    }

    // 4. Non-trivial 2D gradient warp: identity (0,0) is bit-exact; vertical/horizontal keystone
    //    warps geometry symmetrically and preserves > 1,000 unique 16-bit tonal levels.
    let mut grad8 = RgbImage::new(w, h);
    let mut grad16 = Vec::with_capacity((w * h * 3) as usize);
    for y in 0..h {
        for x in 0..w {
            let r8 = ((x * 255) / (w - 1)) as u8;
            let g8 = ((y * 255) / (h - 1)) as u8;
            grad8.put_pixel(x, y, Rgb([r8, g8, 128]));
            let r16 = ((x * 65_535) / (w - 1)) as u16;
            let g16 = ((y * 65_535) / (h - 1)) as u16;
            grad16.push(r16);
            grad16.push(g16);
            grad16.push(32_768);
        }
    }

    // Identity (0, 0) is exact
    let id8 = apply_edits_to_image(
        &DynamicImage::ImageRgb8(grad8.clone()),
        &EditSettings::default(),
    )
    .into_rgb8();
    assert_eq!(id8.as_raw(), grad8.as_raw());
    let id16 = perspective_rgb16(&grad16, w, h, 0.0, 0.0);
    assert_eq!(id16, grad16);

    // Pure vertical keystone (-80, 0) vs (+80, 0) are exact vertical mirrors
    let v_neg = apply_edits_to_image(
        &DynamicImage::ImageRgb8(grad8.clone()),
        &EditSettings {
            perspective_vertical: -80.0,
            ..Default::default()
        },
    )
    .into_rgb8();
    let v_pos = apply_edits_to_image(
        &DynamicImage::ImageRgb8(grad8.clone()),
        &EditSettings {
            perspective_vertical: 80.0,
            ..Default::default()
        },
    )
    .into_rgb8();
    assert_ne!(
        v_neg.as_raw(),
        grad8.as_raw(),
        "Vertical perspective must noticeably warp gradient pixels"
    );
    for y in 0..h {
        for x in 0..w {
            let p_neg = v_neg.get_pixel(x, y).0;
            let p_pos_mirror = v_pos.get_pixel(x, h - 1 - y).0;
            assert!(
                (p_neg[0] as i32 - p_pos_mirror[0] as i32).abs() <= 1,
                "Vertical keystone R channel must be vertically mirror-symmetric at ({},{})",
                x,
                y
            );
            assert!(
                (p_neg[1] as i32 - (255 - p_pos_mirror[1] as i32)).abs() <= 1,
                "Vertical keystone G channel must invert symmetrically at ({},{})",
                x,
                y
            );
        }
    }

    // Pure horizontal keystone (0, +60) vs (0, -60) are exact horizontal mirrors
    let h_pos = apply_edits_to_image(
        &DynamicImage::ImageRgb8(grad8.clone()),
        &EditSettings {
            perspective_horizontal: 60.0,
            ..Default::default()
        },
    )
    .into_rgb8();
    let h_neg = apply_edits_to_image(
        &DynamicImage::ImageRgb8(grad8.clone()),
        &EditSettings {
            perspective_horizontal: -60.0,
            ..Default::default()
        },
    )
    .into_rgb8();
    assert_ne!(h_pos.as_raw(), grad8.as_raw());
    for y in 0..h {
        for x in 0..w {
            let p_pos = h_pos.get_pixel(x, y).0;
            let p_neg_mirror = h_neg.get_pixel(w - 1 - x, y).0;
            assert!(
                (p_pos[0] as i32 - (255 - p_neg_mirror[0] as i32)).abs() <= 1,
                "Horizontal keystone R channel must invert symmetrically at ({},{})",
                x,
                y
            );
            assert!(
                (p_pos[1] as i32 - p_neg_mirror[1] as i32).abs() <= 1,
                "Horizontal keystone G channel must be horizontally mirror-symmetric at ({},{})",
                x,
                y
            );
        }
    }

    // Center UV invariance
    let (cu, cv) = warp_perspective_uv(0.5, 0.5, -80.0, 60.0);
    assert!((cu - 0.5).abs() < 1e-12 && (cv - 0.5).abs() < 1e-12);

    // 16-bit tonal fidelity under perspective + exposure: no 8-bit truncation
    let mut wide_grad16 = Vec::with_capacity(512 * 32 * 3);
    for y in 0..32_u32 {
        for x in 0..512_u32 {
            let v = ((x * 65_535) / 511) as u16;
            let vy = ((y * 65_535) / 31) as u16;
            wide_grad16.push(v);
            wide_grad16.push(vy);
            wide_grad16.push(32_768);
        }
    }
    let combo_edits = EditSettings {
        perspective_vertical: -80.0,
        perspective_horizontal: 60.0,
        exposure: 0.25,
        ..Default::default()
    };
    let wide_buf =
        ImageBuffer::<Rgb<u16>, Vec<u16>>::from_raw(512, 32, wide_grad16.clone()).unwrap();
    let (dyn_out, _, _) =
        apply_edits_to_dynamic_image_u16(DynamicImage::ImageRgb16(wide_buf), &combo_edits);
    let direct_out = apply_edits_to_rgb16(&wide_grad16, 512, 32, &combo_edits);
    assert_eq!(dyn_out, direct_out);
    let unique_r: std::collections::HashSet<u16> =
        dyn_out.chunks_exact(3).map(|px| px[0]).collect();
    assert!(
        unique_r.len() > 1000,
        "16-bit perspective pipeline must preserve > 1,000 unique u16 levels, got {}",
        unique_r.len()
    );

    // 5. SQLite CatalogService roundtrip + non-destructive full-res PNG export
    let (_tmp, service) = setup_service();
    let media_dir = TempDir::new().unwrap();
    let export_dir = TempDir::new().unwrap();
    let src_path = media_dir.path().join("architecture.png");
    DynamicImage::ImageRgb8(bright_rgb8)
        .save(&src_path)
        .unwrap();
    let hash_before = sha256_file(&src_path);

    let photo = service
        .import_folder(media_dir.path().to_str().unwrap())
        .unwrap()
        .photos
        .remove(0);
    let saved = service
        .update_photo_edits(&photo.id, persp_edits.clone())
        .unwrap();
    assert_eq!(saved.edits.perspective_vertical, -80.0);
    assert_eq!(saved.edits.perspective_horizontal, 60.0);

    let out_png = export_dir.path().join("architecture_upright.png");
    service
        .export_photo(
            &photo.id,
            ExportOptions {
                format: ExportFormat::Png,
                quality: 95,
                output_path: out_png.to_string_lossy().to_string(),
                max_edge: None,
                watermark: None,
                include_exif: true,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .unwrap();
    let exported_img = image::open(&out_png).unwrap().to_rgb8();
    assert!(exported_img.as_raw().iter().all(|&c| c >= 250));
    assert_eq!(sha256_file(&src_path), hash_before);
}

#[test]
fn test_deepening_d10_ac_d10_1_3way_color_grading_models_clamping_and_export() {
    // 1. Default values & camelCase JSON serialization
    let defaults = EditSettings::default();
    assert_eq!(defaults.split_midtone_hue, 0.0);
    assert_eq!(defaults.split_midtone_sat, 0.0);
    assert_eq!(defaults.split_shadow_lum, 0.0);
    assert_eq!(defaults.split_midtone_lum, 0.0);
    assert_eq!(defaults.split_highlight_lum, 0.0);
    assert_eq!(defaults.split_blending, 50.0);
    assert!(!defaults.has_color_grading_edits());
    assert!(defaults.is_identity());

    let serialized = serde_json::to_value(&defaults).unwrap();
    for key in [
        "splitMidtoneHue",
        "splitMidtoneSat",
        "splitShadowLum",
        "splitMidtoneLum",
        "splitHighlightLum",
        "splitBlending",
    ] {
        assert!(
            serialized.get(key).is_some(),
            "Missing camelCase 3-Way Color Grading key '{}'",
            key
        );
    }
    assert_eq!(serialized["splitBlending"].as_f64(), Some(50.0));

    // 2. Legacy Sprint 1-D9 JSON deserializes cleanly with splitBlending == 50.0
    let legacy_json = r#"{"exposure":0.5,"splitShadowHue":215,"splitShadowSat":35}"#;
    let parsed: EditSettings = serde_json::from_str(legacy_json).unwrap();
    assert_eq!(parsed.split_blending, 50.0);
    assert_eq!(parsed.split_midtone_hue, 0.0);
    assert_eq!(parsed.split_midtone_sat, 0.0);
    assert_eq!(parsed.split_shadow_lum, 0.0);
    assert_eq!(parsed.split_midtone_lum, 0.0);
    assert_eq!(parsed.split_highlight_lum, 0.0);

    // 3. Finite-guarded clamping (split_blending NaN falls back to 50.0)
    let wild = EditSettings {
        split_midtone_hue: 480.0,
        split_midtone_sat: 150.0,
        split_shadow_lum: -250.0,
        split_midtone_lum: 250.0,
        split_highlight_lum: f64::NAN,
        split_blending: f64::INFINITY,
        ..Default::default()
    }
    .clamped();
    assert_eq!(wild.split_midtone_hue, 360.0);
    assert_eq!(wild.split_midtone_sat, 100.0);
    assert_eq!(wild.split_shadow_lum, -100.0);
    assert_eq!(wild.split_midtone_lum, 100.0);
    assert_eq!(wild.split_highlight_lum, 0.0);
    assert_eq!(wild.split_blending, 50.0);
    assert!(wild.has_color_grading_edits());
    assert!(wild.has_edits());

    // 4. SQLite persistence + non-destructive PNG export
    let (_tmp, service) = setup_service();
    let media_dir = TempDir::new().unwrap();
    let export_dir = TempDir::new().unwrap();
    let src_path = media_dir.path().join("midgray_3way.png");
    DynamicImage::ImageRgb8(RgbImage::from_pixel(64, 64, Rgb([128, 128, 128])))
        .save(&src_path)
        .unwrap();
    let hash_before = sha256_file(&src_path);

    let photo = service
        .import_folder(media_dir.path().to_str().unwrap())
        .unwrap()
        .photos
        .remove(0);

    let grading = EditSettings {
        split_midtone_hue: 120.0,
        split_midtone_sat: 85.0,
        split_midtone_lum: 40.0,
        split_blending: 75.0,
        ..Default::default()
    };
    let saved = service.update_photo_edits(&photo.id, grading).unwrap();
    assert_eq!(saved.edits.split_midtone_hue, 120.0);
    assert_eq!(saved.edits.split_midtone_sat, 85.0);
    assert_eq!(saved.edits.split_midtone_lum, 40.0);
    assert_eq!(saved.edits.split_blending, 75.0);

    let out_png = export_dir.path().join("midgray_3way_out.png");
    service
        .export_photo(
            &photo.id,
            ExportOptions {
                format: ExportFormat::Png,
                quality: 95,
                output_path: out_png.to_string_lossy().to_string(),
                max_edge: None,
                watermark: None,
                include_exif: true,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .unwrap();
    let exported = image::open(&out_png).unwrap().to_rgb8();
    let px = exported.get_pixel(32, 32).0;
    assert!(
        px[1] > px[0] + 20 && px[1] > px[2] + 20 && px[1] > 155,
        "Midtone green + positive midtone lum must brighten green channel on mid-gray, got {:?}",
        px
    );
    assert_eq!(sha256_file(&src_path), hash_before);
}

#[test]
fn test_deepening_d10_ac_d10_2_vacuum_backup_restore_and_batch_xmp_sidecars() {
    let tmp = TempDir::new().unwrap();
    let db_path = tmp.path().join("catalog.db");
    let cache_dir = tmp.path().join("cache");
    let media_dir = TempDir::new().unwrap();
    let backup_dir = TempDir::new().unwrap();

    // Seed 3 distinct source photos and record their original SHA-256 hashes
    let mut source_paths = Vec::new();
    let mut source_hashes = Vec::new();
    for i in 0..3_u32 {
        let p = media_dir.path().join(format!("shoot_{:02}.png", i + 1));
        DynamicImage::ImageRgb8(create_colorful_rgb_image(48 + i * 8, 48))
            .save(&p)
            .unwrap();
        source_hashes.push(sha256_file(&p));
        source_paths.push(p);
    }

    let service = CatalogService::new(db_path.clone(), cache_dir).unwrap();
    let imported = service
        .import_folder(media_dir.path().to_str().unwrap())
        .unwrap();
    assert_eq!(imported.imported_count, 3);
    let ids: Vec<String> = imported.photos.iter().map(|p| p.id.clone()).collect();

    // Apply ratings, keywords, and 3-Way Color Grading edits before backup
    service
        .update_photo_metadata(
            &ids[0],
            PhotoMetadataPatch {
                rating: Some(5),
                flag: Some(Flag::Pick),
                color_label: Some(ColorLabel::Green),
            },
        )
        .unwrap();
    service
        .add_keywords(&ids[0], vec!["sunset".to_string(), "keeper".to_string()])
        .unwrap();
    service
        .update_photo_edits(
            &ids[0],
            EditSettings {
                exposure: 0.75,
                split_midtone_hue: 35.0,
                split_midtone_sat: 45.0,
                split_highlight_lum: 25.0,
                split_blending: 70.0,
                ..Default::default()
            },
        )
        .unwrap();

    // (a) Backup via VACUUM INTO + PRAGMA quick_check(1) == "ok"
    assert!(
        service.backup_catalog(db_path.to_str().unwrap()).is_err(),
        "backup_catalog must refuse overwriting the live catalog DB path"
    );

    let backup_file = backup_dir.path().join("darkknight_snapshot.db");
    let backup_res: CatalogBackupResult = service
        .backup_catalog(backup_file.to_str().unwrap())
        .unwrap();
    assert!(backup_res.verified_ok);
    assert_eq!(backup_res.photo_count, 3);
    assert!(backup_res.file_size > 0);
    assert!(backup_file.is_file());

    // Independent SQLite verification of the backup file
    {
        let check_conn = rusqlite::Connection::open(&backup_file).unwrap();
        let qc: String = check_conn
            .query_row("PRAGMA quick_check(1);", [], |row| row.get(0))
            .unwrap();
        assert_eq!(qc.to_ascii_lowercase(), "ok");
        let cnt: i64 = check_conn
            .query_row("SELECT COUNT(*) FROM photos", [], |row| row.get(0))
            .unwrap();
        assert_eq!(cnt, 3);
    }

    // Mutate the live catalog so we can verify safe rejection + full restore
    service.delete_photo_from_catalog(&ids[2]).unwrap();
    service
        .update_photo_metadata(
            &ids[0],
            PhotoMetadataPatch {
                rating: Some(1),
                flag: Some(Flag::Reject),
                color_label: None,
            },
        )
        .unwrap();
    assert_eq!(service.list_photos(None).unwrap().len(), 2);

    // (b1) Corrupt / non-SQLite file must be rejected cleanly WITHOUT touching live DB
    let corrupt_file = backup_dir.path().join("corrupt_not_sqlite.db");
    fs::write(&corrupt_file, b"definitely not a sqlite database payload").unwrap();
    assert!(service
        .restore_catalog(corrupt_file.to_str().unwrap())
        .is_err());

    // (b2) Valid SQLite DB missing `photos` table must also be rejected cleanly
    let wrong_schema_file = backup_dir.path().join("wrong_schema.db");
    {
        let c = rusqlite::Connection::open(&wrong_schema_file).unwrap();
        c.execute_batch("CREATE TABLE unrelated (id INTEGER PRIMARY KEY);")
            .unwrap();
    }
    assert!(service
        .restore_catalog(wrong_schema_file.to_str().unwrap())
        .is_err());

    // Live DB must still be completely unaltered after both rejected restore attempts
    let live_after_reject = service.list_photos(None).unwrap();
    assert_eq!(live_after_reject.len(), 2);
    let p0_after_reject = live_after_reject.iter().find(|p| p.id == ids[0]).unwrap();
    assert_eq!(p0_after_reject.rating, 1);

    // (b3) Restore valid backup -> creates safety `.pre_restore.bak`, restores all 3 photos & edits
    let restore_res: CatalogRestoreResult = service
        .restore_catalog(backup_file.to_str().unwrap())
        .unwrap();
    assert_eq!(restore_res.photo_count, 3);
    assert!(restore_res.safety_backup_path.ends_with(".pre_restore.bak"));
    assert!(Path::new(&restore_res.safety_backup_path).is_file());

    let restored_photos = service.list_photos(None).unwrap();
    assert_eq!(restored_photos.len(), 3);
    let restored_p0 = restored_photos.iter().find(|p| p.id == ids[0]).unwrap();
    assert_eq!(restored_p0.rating, 5);
    assert_eq!(restored_p0.flag, Flag::Pick);
    assert_eq!(restored_p0.color_label, ColorLabel::Green);
    assert_eq!(restored_p0.edits.split_midtone_hue, 35.0);
    assert_eq!(restored_p0.edits.split_midtone_sat, 45.0);
    assert_eq!(restored_p0.edits.split_highlight_lum, 25.0);
    assert_eq!(restored_p0.edits.split_blending, 70.0);
    assert!(restored_p0.keywords.contains(&"sunset".to_string()));

    // (c) Batch XMP Sidecar Export writes valid `.xmp` sidecars & leaves source files immutable
    let mut batch_ids = ids.clone();
    batch_ids.push("missing-photo-id-404".to_string());
    let batch_res: BatchXmpExportResult = service.export_xmp_sidecars_batch(batch_ids).unwrap();
    assert_eq!(batch_res.total_count, 4);
    assert_eq!(batch_res.succeeded_count, 3);
    assert_eq!(batch_res.failed_count, 1);
    assert!(!batch_res.items[3].success);
    assert!(batch_res.items[3].error.is_some());

    for item in &batch_res.items[..3] {
        assert!(item.success);
        let xmp_path = item.xmp_path.as_ref().expect("xmp_path must be populated");
        assert!(Path::new(xmp_path).is_file());
        let xml = fs::read_to_string(xmp_path).unwrap();
        let parsed = parse_xmp_sidecar(&xml).unwrap();
        if item.photo_id == ids[0] {
            assert_eq!(parsed.rating, Some(5));
            let parsed_edits = parsed.edits.expect("XMP must include EditSettings");
            assert_eq!(parsed_edits.split_midtone_sat, 45.0);
            assert_eq!(parsed_edits.split_blending, 70.0);
            assert!(parsed.keywords.contains(&"sunset".to_string()));
        }
    }

    // Verify 100% non-destructive immutability of all original image files
    for (path, orig_hash) in source_paths.iter().zip(source_hashes.iter()) {
        assert_eq!(&sha256_file(path), orig_hash);
    }
}

#[test]
fn test_d11_ac1_texture_brush_mask_and_edge_gated_defringe() {
    // (a) Legacy JSON backward compatibility & clamping
    let legacy_edits: EditSettings = serde_json::from_str(r#"{"processVersion": 2}"#).unwrap();
    assert_eq!(legacy_edits.texture, 0.0);
    assert!(legacy_edits.is_identity());

    let legacy_mask: MaskLayer =
        serde_json::from_str(r#"{"id":"m1","name":"Legacy","type":"linear","enabled":true}"#)
            .unwrap();
    assert!(legacy_mask.brush_strokes.is_empty());

    let legacy_exif: ExifData =
        serde_json::from_str(r#"{"cameraMake":"Canon","cameraModel":"Canon EOS R50"}"#).unwrap();
    assert_eq!(legacy_exif.as_shot_kelvin, None);

    let brush_type_json = serde_json::to_string(&MaskType::Brush).unwrap();
    assert_eq!(brush_type_json, r#""brush""#);
    assert_eq!(
        serde_json::from_str::<MaskType>(r#""brush""#).unwrap(),
        MaskType::Brush
    );

    let over_strokes: Vec<BrushStrokeSegment> = (0..40)
        .map(|i| BrushStrokeSegment {
            x0: if i == 0 { -0.5 } else { 0.2 },
            y0: if i == 0 { f64::NAN } else { 0.5 },
            x1: 1.5,
            y1: 0.5,
            radius: if i == 0 { 0.0001 } else { 0.9 },
            feather: if i == 0 { -10.0 } else { 200.0 },
            flow: if i == 0 { 0.0 } else { 150.0 },
            erase: i % 2 == 1,
        })
        .collect();
    let wild_edits = EditSettings {
        texture: 250.0,
        masks: vec![MaskLayer {
            id: "brush-wild".to_string(),
            name: "Brush 1".to_string(),
            mask_type: MaskType::Brush,
            brush_strokes: over_strokes,
            ..Default::default()
        }],
        ..Default::default()
    }
    .clamped();
    assert_eq!(wild_edits.texture, 100.0);
    assert!(wild_edits.has_effects_edits());
    assert!(wild_edits.has_edits());
    assert_eq!(wild_edits.masks[0].brush_strokes.len(), MAX_BRUSH_STROKES);
    let s0 = wild_edits.masks[0].brush_strokes[0];
    assert_eq!(s0.x0, 0.0);
    assert_eq!(s0.y0, 0.5);
    assert_eq!(s0.x1, 1.0);
    assert!((s0.radius - 0.005).abs() < 1e-9);
    assert_eq!(s0.feather, 0.0);
    assert_eq!(s0.flow, 1.0);
    let s1 = wild_edits.masks[0].brush_strokes[1];
    assert!((s1.radius - 0.25).abs() < 1e-9);
    assert_eq!(s1.feather, 100.0);
    assert_eq!(s1.flow, 100.0);
    assert!(s1.erase);

    // (b) Band-Pass Edge-Stopped Texture (8-bit pipeline.rs & 16-bit pipeline_hdr16.rs)
    assert_eq!(texture_radii_px(64, 64), (1, 2));
    assert_eq!(texture_radii_px(1000, 800), (1, 4));
    assert_eq!(
        apply_texture_px(0.5, 0.4, 0.3, (0.5, 0.4, 0.3), (0.5, 0.4, 0.3), 80.0),
        (0.5, 0.4, 0.3)
    );

    // Build 64x64 image: top half = medium-frequency 4px bars (mid-gray +/- 0.10),
    // bottom half = hard step edge (0.05 -> 0.95) to test edge-stopping halo suppression.
    let (w, h) = (64usize, 64usize);
    let mut tex_rgb8 = RgbImage::new(w as u32, h as u32);
    let mut tex_rgb16 = vec![0u16; w * h * 3];
    for y in 0..h {
        for x in 0..w {
            let val = if y < 32 {
                if (x / 2) % 2 == 0 {
                    0.58_f32
                } else {
                    0.42_f32
                }
            } else if x < 32 {
                0.05_f32
            } else {
                0.95_f32
            };
            let v8 = (val * 255.0).round() as u8;
            let v16 = (val * 65_535.0).round() as u16;
            tex_rgb8.put_pixel(x as u32, y as u32, Rgb([v8, v8, v8]));
            let idx = (y * w + x) * 3;
            tex_rgb16[idx] = v16;
            tex_rgb16[idx + 1] = v16;
            tex_rgb16[idx + 2] = v16;
        }
    }

    let pos_tex = EditSettings {
        texture: 80.0,
        ..Default::default()
    };
    let neg_tex = EditSettings {
        texture: -80.0,
        ..Default::default()
    };
    let out8_pos =
        apply_edits_to_image(&DynamicImage::ImageRgb8(tex_rgb8.clone()), &pos_tex).into_rgb8();
    let out8_neg =
        apply_edits_to_image(&DynamicImage::ImageRgb8(tex_rgb8.clone()), &neg_tex).into_rgb8();
    let out16_pos = apply_edits_to_rgb16(&tex_rgb16, w as u32, h as u32, &pos_tex);
    let out16_neg = apply_edits_to_rgb16(&tex_rgb16, w as u32, h as u32, &neg_tex);

    let orig_bar_diff =
        (tex_rgb8.get_pixel(16, 16).0[0] as i32 - tex_rgb8.get_pixel(18, 16).0[0] as i32).abs();
    let pos8_bar_diff =
        (out8_pos.get_pixel(16, 16).0[0] as i32 - out8_pos.get_pixel(18, 16).0[0] as i32).abs();
    let neg8_bar_diff =
        (out8_neg.get_pixel(16, 16).0[0] as i32 - out8_neg.get_pixel(18, 16).0[0] as i32).abs();
    assert!(
        pos8_bar_diff > orig_bar_diff,
        "8-bit texture=+80 must boost medium-frequency detail ({} vs {})",
        pos8_bar_diff,
        orig_bar_diff
    );
    assert!(
        neg8_bar_diff < orig_bar_diff,
        "8-bit texture=-80 must soften medium-frequency detail ({} vs {})",
        neg8_bar_diff,
        orig_bar_diff
    );

    let idx_hi = (16 * w + 16) * 3;
    let idx_lo = (16 * w + 18) * 3;
    let orig16_diff = (tex_rgb16[idx_hi] as i32 - tex_rgb16[idx_lo] as i32).abs();
    let pos16_diff = (out16_pos[idx_hi] as i32 - out16_pos[idx_lo] as i32).abs();
    let neg16_diff = (out16_neg[idx_hi] as i32 - out16_neg[idx_lo] as i32).abs();
    assert!(
        pos16_diff > orig16_diff,
        "16-bit HDR texture=+80 must boost medium-frequency detail ({} vs {})",
        pos16_diff,
        orig16_diff
    );
    assert!(
        neg16_diff < orig16_diff,
        "16-bit HDR texture=-80 must soften medium-frequency detail ({} vs {})",
        neg16_diff,
        orig16_diff
    );

    // Hard step edge halo check: bright side right next to silhouette (x=32, y=48) stays nearly untouched
    let orig_edge8 = tex_rgb8.get_pixel(32, 48).0[0] as i32;
    let pos_edge8 = out8_pos.get_pixel(32, 48).0[0] as i32;
    assert!(
        (pos_edge8 - orig_edge8).abs() <= 12,
        "Edge-stopped texture must prevent hard-edge halos (delta {})",
        (pos_edge8 - orig_edge8).abs()
    );

    // (c) Capsule-SDF Brush Mask: paint & erase strokes
    let paint_stroke = BrushStrokeSegment {
        x0: 0.20,
        y0: 0.50,
        x1: 0.80,
        y1: 0.50,
        radius: 0.08,
        feather: 20.0,
        flow: 100.0,
        erase: false,
    };
    let erase_stroke = BrushStrokeSegment {
        x0: 0.50,
        y0: 0.50,
        x1: 0.50,
        y1: 0.50,
        radius: 0.08,
        feather: 0.0,
        flow: 100.0,
        erase: true,
    };
    let brush_mask = MaskLayer {
        id: "brush-1".to_string(),
        name: "Brush Dodge/Burn".to_string(),
        mask_type: MaskType::Brush,
        enabled: true,
        inverted: false,
        brush_strokes: vec![paint_stroke, erase_stroke],
        adjustments: MaskAdjustments {
            exposure: -2.0,
            ..Default::default()
        },
        ..Default::default()
    };

    // Inside painted arm (0.25, 0.50) -> alpha ~1.0; inside erased center (0.50, 0.50) -> alpha ~0.0;
    // outside stroke (0.25, 0.15) -> alpha == 0.0
    let a_painted = evaluate_mask_alpha(&brush_mask, 0.25, 0.50, 0.5, 0.5, 0.5);
    let a_erased = evaluate_mask_alpha(&brush_mask, 0.50, 0.50, 0.5, 0.5, 0.5);
    let a_outside = evaluate_mask_alpha(&brush_mask, 0.25, 0.15, 0.5, 0.5, 0.5);
    assert!(
        a_painted > 0.99,
        "Painted brush capsule must have alpha ~1.0, got {}",
        a_painted
    );
    assert!(
        a_erased < 0.01,
        "Erased center must have alpha ~0.0, got {}",
        a_erased
    );
    assert_eq!(
        a_outside, 0.0,
        "Pixel outside brush stroke must have alpha 0.0"
    );

    // Aspect-ratio check: on 2:1 frame, horizontal distance du=0.05 has aspect*du = 0.10 > radius=0.08
    let dot_mask = MaskLayer {
        mask_type: MaskType::Brush,
        brush_strokes: vec![BrushStrokeSegment {
            x0: 0.5,
            y0: 0.5,
            x1: 0.5,
            y1: 0.5,
            radius: 0.08,
            feather: 0.0,
            flow: 100.0,
            erase: false,
        }],
        ..Default::default()
    };
    assert!(evaluate_mask_alpha_with_aspect(&dot_mask, 0.55, 0.50, 0.5, 0.5, 0.5, 1.0) > 0.99);
    assert_eq!(
        evaluate_mask_alpha_with_aspect(&dot_mask, 0.55, 0.50, 0.5, 0.5, 0.5, 2.0),
        0.0
    );

    let brush_edits = EditSettings {
        masks: vec![brush_mask],
        ..Default::default()
    };
    let flat_gray = DynamicImage::ImageRgb8(RgbImage::from_pixel(100, 100, Rgb([150, 150, 150])));
    let brushed8 = apply_edits_to_image(&flat_gray, &brush_edits).into_rgb8();
    assert!(
        brushed8.get_pixel(25, 50).0[0] < 100,
        "Painted arm must be darkened"
    );
    assert_eq!(
        brushed8.get_pixel(50, 50).0[0],
        150,
        "Erased center must remain un-darkened"
    );
    assert_eq!(
        brushed8.get_pixel(25, 15).0[0],
        150,
        "Outside stroke must remain untouched"
    );

    // (d) Edge-Gated Purple & Green Axial Defringe (ARCH-049)
    assert_eq!(defringe_radius_px(64, 64), 1);
    assert_eq!(defringe_radius_px(1000, 800), 2);

    let chroma = |rgb: [u8; 3]| -> f32 {
        let r = rgb[0] as f32 / 255.0;
        let g = rgb[1] as f32 / 255.0;
        let b = rgb[2] as f32 / 255.0;
        r.max(g.max(b)) - r.min(g.min(b))
    };

    let defringe_v2 = EditSettings {
        process_version: 2,
        lens_defringe: 100.0,
        ..Default::default()
    };

    // Flat purple patch: retains >= 95% chroma
    let flat_purple = Rgb([215, 50, 215]);
    let flat_out = apply_edits_to_image(
        &DynamicImage::ImageRgb8(RgbImage::from_pixel(32, 32, flat_purple)),
        &defringe_v2,
    )
    .into_rgb8();
    let flat_retention = chroma(flat_out.get_pixel(16, 16).0) / chroma(flat_purple.0);
    assert!(
        flat_retention >= 0.95,
        "Edge-gated defringe must retain >= 95% chroma on flat purple patch, got {:.2}%",
        flat_retention * 100.0
    );

    // Backlit purple & green fringe edges: removes >= 80% chroma
    for (label, fringe_px) in [
        ("purple", Rgb([215, 50, 215])),
        ("green", Rgb([50, 215, 50])),
    ] {
        let mut img = RgbImage::new(32, 32);
        let mut raw16 = vec![0u16; 32 * 32 * 3];
        for y in 0..32usize {
            for x in 0..32usize {
                let px = match x.cmp(&16) {
                    std::cmp::Ordering::Less => Rgb([12, 12, 12]),
                    std::cmp::Ordering::Equal => fringe_px,
                    std::cmp::Ordering::Greater => Rgb([245, 245, 245]),
                };
                img.put_pixel(x as u32, y as u32, px);
                let idx = (y * 32 + x) * 3;
                raw16[idx] = (px.0[0] as u16) * 257;
                raw16[idx + 1] = (px.0[1] as u16) * 257;
                raw16[idx + 2] = (px.0[2] as u16) * 257;
            }
        }
        let out8 = apply_edits_to_image(&DynamicImage::ImageRgb8(img), &defringe_v2).into_rgb8();
        let removed8 = 1.0 - (chroma(out8.get_pixel(16, 16).0) / chroma(fringe_px.0));
        assert!(
            removed8 >= 0.80,
            "8-bit edge-gated defringe must remove >= 80% chroma on backlit {} edge, got {:.2}%",
            label,
            removed8 * 100.0
        );

        let out16 = apply_edits_to_rgb16(&raw16, 32, 32, &defringe_v2);
        let idx = (16 * 32 + 16) * 3;
        let out16_px = [
            (out16[idx] as f32 / 257.0).round() as u8,
            (out16[idx + 1] as f32 / 257.0).round() as u8,
            (out16[idx + 2] as f32 / 257.0).round() as u8,
        ];
        let removed16 = 1.0 - (chroma(out16_px) / chroma(fringe_px.0));
        assert!(
            removed16 >= 0.80,
            "16-bit HDR edge-gated defringe must remove >= 80% chroma on backlit {} edge, got {:.2}%",
            label,
            removed16 * 100.0
        );
    }

    // Helper sanity check on single-pixel v2 defringe
    let (fr, fg, fb) = apply_lens_defringe_v2_px(0.85, 0.20, 0.85, 100.0, 0.0);
    assert_eq!((fr, fg, fb), (0.85, 0.20, 0.85));
}

#[test]
fn test_d11_ac2_canon_eos_r50_mccamy_as_shot_kelvin() {
    let mat = CANON_EOS_R50_COLOR_MATRIX_2_F64;

    // Daylight WB multipliers (D55 & EOS R50 sunny daylight) -> 5000K..=6000K
    let k_daylight_d55 = compute_as_shot_kelvin([2.1176, 1.0, 1.4868], mat)
        .expect("daylight D55 must yield valid Kelvin");
    assert!(
        (5000..=6000).contains(&k_daylight_d55),
        "Daylight D55 must be in 5000K..=6000K, got {}K",
        k_daylight_d55
    );
    let k_daylight_r50 = compute_as_shot_kelvin([2.05, 1.0, 1.62], mat)
        .expect("EOS R50 daylight must yield valid Kelvin");
    assert!(
        (5000..=6000).contains(&k_daylight_r50),
        "EOS R50 daylight must be in 5000K..=6000K, got {}K",
        k_daylight_r50
    );

    // Tungsten WB multipliers (Illuminant A & 3200K indoor) -> 2800K..=3600K
    let k_tungsten_a = compute_as_shot_kelvin([1.2617, 1.0, 2.5840], mat)
        .expect("tungsten A must yield valid Kelvin");
    assert!(
        (2800..=3600).contains(&k_tungsten_a),
        "Tungsten A must be in 2800K..=3600K, got {}K",
        k_tungsten_a
    );
    let k_tungsten_3200 = compute_as_shot_kelvin([1.4317, 1.0, 2.2524], mat)
        .expect("tungsten 3200K must yield valid Kelvin");
    assert!(
        (2800..=3600).contains(&k_tungsten_3200),
        "Tungsten 3200K must be in 2800K..=3600K, got {}K",
        k_tungsten_3200
    );

    // Shade WB multipliers (D75 open shade) -> 6800K..=8200K
    let k_shade = compute_as_shot_kelvin([2.4081, 1.0, 1.2460], mat)
        .expect("shade D75 must yield valid Kelvin");
    assert!(
        (6800..=8200).contains(&k_shade),
        "Shade D75 must be in 6800K..=8200K, got {}K",
        k_shade
    );

    // Extreme warm / cool multipliers clamp safely within [2000, 12000]
    let k_extreme_warm = compute_as_shot_kelvin([0.60, 1.0, 8.0], mat).unwrap();
    assert_eq!(k_extreme_warm, 2000);
    let k_extreme_cool = compute_as_shot_kelvin([2.80, 1.0, 0.96], mat).unwrap();
    assert!((2000..=12000).contains(&k_extreme_cool));
    assert!(k_extreme_cool >= 11000);

    // Invalid inputs & singular matrices return None safely
    assert_eq!(compute_as_shot_kelvin([0.0, 1.0, 1.5], mat), None);
    assert_eq!(compute_as_shot_kelvin([2.0, -1.0, 1.5], mat), None);
    assert_eq!(compute_as_shot_kelvin([f32::NAN, 1.0, 1.5], mat), None);
    assert_eq!(compute_as_shot_kelvin([2.0, 1.0, 1.5], [[0.0; 3]; 3]), None);
}

#[test]
fn test_d12_ac1_spatial_dcp_dehaze_mist_v1_legacy_and_hdr16_parity() {
    // 1. Resolution-normalized radius clamps strictly to [2, 10]
    assert_eq!(dcp_dehaze_radius_px(64, 64), 2);
    assert_eq!(dcp_dehaze_radius_px(1000, 800), 4);
    assert_eq!(dcp_dehaze_radius_px(6000, 4000), 10);

    // 2. Build a 64x64 frame: left half hazy low-contrast patch (J_dark ~= 0.55),
    //    right half crisp dark shadow patch (J_dark ~= 0.08), identical initial 0.13 contrast spread.
    let (w, h) = (64usize, 64usize);
    let mut img8 = RgbImage::new(w as u32, h as u32);
    let mut raw16 = vec![0u16; w * h * 3];
    for y in 0..h {
        for x in 0..w {
            let bright_stripe = (y / 4) % 2 == 0;
            let rgb_f = if x < w / 2 {
                if bright_stripe {
                    [0.68_f32, 0.69, 0.71]
                } else {
                    [0.55_f32, 0.56, 0.58]
                }
            } else if bright_stripe {
                [0.21_f32, 0.22, 0.23]
            } else {
                [0.08_f32, 0.09, 0.10]
            };
            let px8 = [
                (rgb_f[0] * 255.0).round() as u8,
                (rgb_f[1] * 255.0).round() as u8,
                (rgb_f[2] * 255.0).round() as u8,
            ];
            img8.put_pixel(x as u32, y as u32, Rgb(px8));
            let idx = (y * w + x) * 3;
            raw16[idx] = (rgb_f[0] * 65_535.0).round() as u16;
            raw16[idx + 1] = (rgb_f[1] * 65_535.0).round() as u16;
            raw16[idx + 2] = (rgb_f[2] * 65_535.0).round() as u16;
        }
    }

    // (a) Process v2 Dehaze +80 clears hazy patch contrast significantly stronger than dark shadows
    let dcp_pos = EditSettings {
        process_version: 2,
        dehaze: 80.0,
        ..Default::default()
    };
    let out8_pos =
        apply_edits_to_image(&DynamicImage::ImageRgb8(img8.clone()), &dcp_pos).into_rgb8();
    let hazy_spread_after =
        (out8_pos.get_pixel(16, 16).0[0] as f32 - out8_pos.get_pixel(16, 20).0[0] as f32).abs()
            / 255.0;
    let dark_spread_after =
        (out8_pos.get_pixel(48, 16).0[0] as f32 - out8_pos.get_pixel(48, 20).0[0] as f32).abs()
            / 255.0;
    assert!(
        hazy_spread_after > 0.17 && hazy_spread_after > dark_spread_after * 1.30,
        "Spatial DCP +80 must clear hazy patch contrast ({:.4}) much stronger than dark shadows ({:.4})",
        hazy_spread_after,
        dark_spread_after
    );

    // (b) 8-bit and 16-bit HDR DCP Dehaze match within <= 2/255
    let out16_pos = apply_edits_to_rgb16(&raw16, w as u32, h as u32, &dcp_pos);
    for &(sx, sy) in &[(16usize, 16usize), (16, 20), (48, 16), (48, 20)] {
        let p8 = out8_pos.get_pixel(sx as u32, sy as u32).0;
        let idx = (sy * w + sx) * 3;
        for c in 0..3 {
            let v8 = p8[c] as f32 / 255.0;
            let v16 = out16_pos[idx + c] as f32 / 65_535.0;
            assert!(
                (v8 - v16).abs() <= 2.0 / 255.0,
                "DCP +80 8-bit vs 16-bit mismatch at ({},{}) ch {}: {:.4} vs {:.4}",
                sx,
                sy,
                c,
                v8,
                v16
            );
        }
    }

    // (c) Process v2 Dehaze -60 adds smooth soft atmospheric mist toward 0.94
    let dcp_mist = EditSettings {
        process_version: 2,
        dehaze: -60.0,
        ..Default::default()
    };
    let out8_mist =
        apply_edits_to_image(&DynamicImage::ImageRgb8(img8.clone()), &dcp_mist).into_rgb8();
    let dark_before = img8.get_pixel(48, 20).0[0] as f32 / 255.0;
    let dark_after_mist = out8_mist.get_pixel(48, 20).0[0] as f32 / 255.0;
    assert!(
        dark_after_mist > dark_before + 0.15 && dark_after_mist < 0.94,
        "DCP -60 must add soft atmospheric mist to shadows ({:.4} -> {:.4})",
        dark_before,
        dark_after_mist
    );

    // (d) Process v1 preserves legacy per-pixel Dehaze bit-for-bit (zero DCP double-apply)
    let legacy_v1 = EditSettings {
        process_version: 1,
        dehaze: 80.0,
        ..Default::default()
    };
    let expected_v1 = apply_dehaze(0.42, 0.50, 0.58, 80.0);
    let actual_v1 = apply_edits_to_rgb(0.42, 0.50, 0.58, &legacy_v1);
    assert!((actual_v1.0 - expected_v1.0).abs() <= 1e-6);
    assert!((actual_v1.1 - expected_v1.1).abs() <= 1e-6);
    assert!((actual_v1.2 - expected_v1.2).abs() <= 1e-6);

    // (e) Single-pixel v2 apply_edits_to_rgb matches apply_dcp_dehaze_px with j_dark = min(r,g,b)
    let expected_v2 = apply_dcp_dehaze_px(0.55, 0.60, 0.65, 0.55, 80.0);
    let actual_v2 = apply_edits_to_rgb(0.55, 0.60, 0.65, &dcp_pos);
    assert!((actual_v2.0 - expected_v2.0).abs() <= 1e-6);
    assert!((actual_v2.1 - expected_v2.1).abs() <= 1e-6);
    assert!((actual_v2.2 - expected_v2.2).abs() <= 1e-6);
}

#[test]
fn test_d12_ac2_smart_post_resize_output_sharpening_acutance_zero_halos_and_watermark() {
    // 1. Canonical gains & camelCase JSON serde roundtrip
    assert!(
        (output_sharpen_gain(OutputSharpenTarget::Screen, OutputSharpenAmount::Low) - 0.45).abs()
            < 1e-6
    );
    assert!(
        (output_sharpen_gain(OutputSharpenTarget::Screen, OutputSharpenAmount::Standard) - 0.75)
            .abs()
            < 1e-6
    );
    assert!(
        (output_sharpen_gain(OutputSharpenTarget::Screen, OutputSharpenAmount::High) - 1.10).abs()
            < 1e-6
    );
    assert!(
        (output_sharpen_gain(OutputSharpenTarget::Glossy, OutputSharpenAmount::Low) - 0.65).abs()
            < 1e-6
    );
    assert!(
        (output_sharpen_gain(OutputSharpenTarget::Glossy, OutputSharpenAmount::Standard) - 1.05)
            .abs()
            < 1e-6
    );
    assert!(
        (output_sharpen_gain(OutputSharpenTarget::Glossy, OutputSharpenAmount::High) - 1.45).abs()
            < 1e-6
    );
    assert!(
        (output_sharpen_gain(OutputSharpenTarget::Matte, OutputSharpenAmount::Low) - 0.80).abs()
            < 1e-6
    );
    assert!(
        (output_sharpen_gain(OutputSharpenTarget::Matte, OutputSharpenAmount::Standard) - 1.25)
            .abs()
            < 1e-6
    );
    assert!(
        (output_sharpen_gain(OutputSharpenTarget::Matte, OutputSharpenAmount::High) - 1.70).abs()
            < 1e-6
    );

    let opts = OutputSharpeningOptions {
        enabled: true,
        target: OutputSharpenTarget::Screen,
        amount: OutputSharpenAmount::Standard,
    };
    let json = serde_json::to_string(&opts).unwrap();
    assert!(json.contains("\"enabled\":true"));
    assert!(json.contains("\"target\":\"screen\""));
    assert!(json.contains("\"amount\":\"standard\""));
    let parsed: OutputSharpeningOptions = serde_json::from_str(&json).unwrap();
    assert_eq!(parsed, opts);

    // 2. 2x Lanczos-3 downscaled step edge (128x64 -> 64x32): >= 12% acutance recovery & <= 2/255 overshoot
    let mut step_hi = RgbImage::new(128, 64);
    for y in 0..64 {
        for x in 0..128 {
            let v = if x < 64 { 60u8 } else { 200u8 };
            step_hi.put_pixel(x, y, Rgb([v, v, v]));
        }
    }
    let down = DynamicImage::ImageRgb8(step_hi)
        .resize_exact(64, 32, image::imageops::FilterType::Lanczos3)
        .into_rgb8();
    let down_raw = down.as_raw().clone();
    let mut sharp_raw = down_raw.clone();
    apply_output_sharpening_rgb8(&mut sharp_raw, 64, 32, &opts);

    let row = 16usize;
    let max_grad = |buf: &[u8]| -> f32 {
        (1..64usize)
            .map(|x| {
                let a = buf[(row * 64 + x - 1) * 3] as f32 / 255.0;
                let b = buf[(row * 64 + x) * 3] as f32 / 255.0;
                (b - a).abs()
            })
            .fold(0.0_f32, f32::max)
    };
    let grad_before = max_grad(&down_raw);
    let grad_after = max_grad(&sharp_raw);
    let acutance_gain = (grad_after - grad_before) / grad_before;
    assert!(
        acutance_gain >= 0.12,
        "Screen/Standard output sharpening must recover >= 12% edge acutance, got {:.2}%",
        acutance_gain * 100.0
    );

    // Halo bound: every sharpened pixel stays within [local 3x3 min - 2/255, local 3x3 max + 2/255]
    for y in 0..32usize {
        for x in 0..64usize {
            let mut lo = 255u8;
            let mut hi = 0u8;
            for ny in y.saturating_sub(1)..=(y + 1).min(31) {
                for nx in x.saturating_sub(1)..=(x + 1).min(63) {
                    let v = down_raw[(ny * 64 + nx) * 3];
                    lo = lo.min(v);
                    hi = hi.max(v);
                }
            }
            let out_v = sharp_raw[(y * 64 + x) * 3];
            assert!(
                out_v >= lo.saturating_sub(2) && out_v <= hi.saturating_add(2),
                "Overshoot at ({},{}) exceeded 2/255: got {}, neighborhood [{}, {}]",
                x,
                y,
                out_v,
                lo,
                hi
            );
        }
    }

    // 3. 16-bit RGB16 output sharpening parity on the same downscaled edge (plus Matte 2-pass)
    let mut sharp16: Vec<u16> = down_raw.iter().map(|&b| (b as u16) * 257).collect();
    apply_output_sharpening_rgb16(&mut sharp16, 64, 32, &opts);
    for i in 0..sharp_raw.len() {
        let v8 = sharp_raw[i] as f32 / 255.0;
        let v16 = sharp16[i] as f32 / 65_535.0;
        assert!(
            (v8 - v16).abs() <= 2.0 / 255.0,
            "8-bit vs 16-bit output sharpening mismatch at {}: {:.4} vs {:.4}",
            i,
            v8,
            v16
        );
    }

    // 4. End-to-end batch export: Lanczos-3 downscale -> Output Sharpening -> Watermark (in order)
    let (_tmp, service) = setup_service();
    let media_dir = TempDir::new().unwrap();
    let export_dir = TempDir::new().unwrap();
    let src_path = media_dir.path().join("step_edge.png");
    let mut hi_img = RgbImage::new(256, 128);
    for y in 0..128 {
        for x in 0..256 {
            let v = if x < 128 { 60u8 } else { 200u8 };
            hi_img.put_pixel(x, y, Rgb([v, v, v]));
        }
    }
    hi_img.save(&src_path).unwrap();
    let imported = service
        .import_folder(&media_dir.path().to_string_lossy())
        .unwrap();
    let photo_id = imported.photos[0].id.clone();

    let wm = ExportWatermark {
        enabled: true,
        text: "DK".to_string(),
        opacity: 90.0,
        position: WatermarkPosition::TopLeft,
        font_size: 24.0,
    };
    let res_sharp = service
        .export_batch(BatchExportOptions {
            photo_ids: vec![photo_id.clone()],
            output_dir: export_dir
                .path()
                .join("sharp")
                .to_string_lossy()
                .to_string(),
            format: ExportFormat::Png,
            quality: 95,
            max_edge: Some(128),
            naming_template: "{original}_sharp".to_string(),
            watermark: Some(wm.clone()),
            include_exif: true,
            output_sharpening: Some(opts),
            color_space: ExportColorSpace::Srgb,
            border: None,
        })
        .unwrap();
    let res_plain = service
        .export_batch(BatchExportOptions {
            photo_ids: vec![photo_id],
            output_dir: export_dir
                .path()
                .join("plain")
                .to_string_lossy()
                .to_string(),
            format: ExportFormat::Png,
            quality: 95,
            max_edge: Some(128),
            naming_template: "{original}_plain".to_string(),
            watermark: Some(wm),
            include_exif: true,
            output_sharpening: None,
            color_space: ExportColorSpace::Srgb,
            border: None,
        })
        .unwrap();
    let img_sharp = image::open(&res_sharp.items[0].output_path)
        .unwrap()
        .into_rgb8();
    let img_plain = image::open(&res_plain.items[0].output_path)
        .unwrap()
        .into_rgb8();
    assert_eq!(img_sharp.dimensions(), (128, 64));
    assert_eq!(img_plain.dimensions(), (128, 64));
    // Watermark corner (uniform dark region) must remain crisp and identical between sharp & plain
    assert_eq!(
        img_sharp.get_pixel(8, 8).0,
        img_plain.get_pixel(8, 8).0,
        "Watermark stamped AFTER output sharpening must stay identical on flat background"
    );
}

#[test]
fn test_d13_ac1_legacy_serde_bw_mix_and_mask_intersection() {
    // 1. Legacy JSON without D13 fields deserializes with exact defaults
    let legacy_edits_json = r#"{
        "exposure": 0.5,
        "masks": [{
            "id": "legacy-lin-1",
            "name": "Legacy Sky Gradient",
            "type": "linear",
            "enabled": true,
            "inverted": false,
            "feather": 50.0,
            "startX": 0.5,
            "startY": 0.1,
            "endX": 0.5,
            "endY": 0.6,
            "adjustments": { "exposure": -1.0 }
        }]
    }"#;
    let parsed: EditSettings =
        serde_json::from_str(legacy_edits_json).expect("legacy EditSettings JSON must deserialize");
    assert!(
        !parsed.bw_enabled,
        "legacy bw_enabled must default to false"
    );
    assert_eq!(parsed.bw_mix, BwMixAdjustments::default());
    assert!(parsed.bw_mix.is_identity());
    assert_eq!(parsed.masks.len(), 1);
    let legacy_ic = parsed.masks[0].intersect;
    assert_eq!(legacy_ic.mode, MaskIntersectMode::None);
    assert_eq!(legacy_ic.luma_min, 0.50);
    assert_eq!(legacy_ic.luma_max, 1.00);
    assert_eq!(legacy_ic.color_hue, 210.0);
    assert_eq!(legacy_ic.color_range, 30.0);
    assert_eq!(legacy_ic.color_sat_min, 0.15);
    assert_eq!(legacy_ic.feather, 35.0);

    // 2. camelCase serialization round-trip, has_edits/is_identity, and clamping/wrapping
    assert!(EditSettings::default().is_identity());
    let bw_only = EditSettings {
        bw_enabled: true,
        ..Default::default()
    };
    assert!(bw_only.has_edits());
    assert!(!bw_only.is_identity());

    let wild_bw = EditSettings {
        bw_enabled: true,
        bw_mix: BwMixAdjustments {
            red: 250.0,
            orange: -180.0,
            yellow: f64::NAN,
            green: f64::INFINITY,
            aqua: -45.0,
            blue: -80.0,
            purple: 30.0,
            magenta: 120.0,
        },
        masks: vec![MaskLayer {
            id: "ic-wild".to_string(),
            intersect: MaskIntersectConfig {
                mode: MaskIntersectMode::ColorRange,
                luma_min: 0.75,
                luma_max: 0.25,
                color_hue: -30.0,
                color_range: 180.0,
                color_sat_min: -0.5,
                feather: f64::NAN,
            },
            ..Default::default()
        }],
        ..Default::default()
    };
    let clamped = wild_bw.clamped();
    assert_eq!(clamped.bw_mix.red, 100.0);
    assert_eq!(clamped.bw_mix.orange, -100.0);
    assert_eq!(clamped.bw_mix.yellow, 0.0);
    assert_eq!(clamped.bw_mix.green, 0.0);
    assert_eq!(clamped.bw_mix.aqua, -45.0);
    assert_eq!(clamped.bw_mix.blue, -80.0);
    assert_eq!(clamped.bw_mix.purple, 30.0);
    assert_eq!(clamped.bw_mix.magenta, 100.0);
    let ic = clamped.masks[0].intersect;
    assert_eq!(ic.mode, MaskIntersectMode::ColorRange);
    assert_eq!(ic.luma_min, 0.75);
    assert_eq!(ic.luma_max, 0.75);
    assert_eq!(ic.color_hue, 330.0);
    assert_eq!(ic.color_range, 90.0);
    assert_eq!(ic.color_sat_min, 0.0);
    assert_eq!(ic.feather, 35.0);

    let val = serde_json::to_value(&clamped).unwrap();
    assert_eq!(val["bwEnabled"], true);
    assert_eq!(val["bwMix"]["blue"], -80.0);
    assert_eq!(val["masks"][0]["intersect"]["mode"], "colorRange");
    assert_eq!(val["masks"][0]["intersect"]["colorHue"], 330.0);
    let roundtrip: EditSettings = serde_json::from_value(val).unwrap();
    assert_eq!(roundtrip, clamped);

    // 3. ARCH-054: bw_enabled + bw_mix.blue = -80 darkens blue sky while keeping neutral gray invariant,
    //    AND 3-Way Color Grading tints the B&W print cleanly in BOTH 8-bit and 16-bit HDR!
    let bw_blue_dark = EditSettings {
        bw_enabled: true,
        bw_mix: BwMixAdjustments {
            blue: -80.0,
            ..Default::default()
        },
        ..Default::default()
    };
    let (gr, gg, gb) = apply_edits_to_rgb(0.5, 0.5, 0.5, &bw_blue_dark);
    assert!((gr - 0.5).abs() <= 1.0 / 255.0);
    assert!((gg - 0.5).abs() <= 1.0 / 255.0);
    assert!((gb - 0.5).abs() <= 1.0 / 255.0);

    let (sr, sg, sb) = apply_edits_to_rgb(0.15, 0.35, 0.90, &bw_blue_dark);
    let base_sky_lum = 0.2126 * 0.15 + 0.7152 * 0.35 + 0.0722 * 0.90;
    assert!((sr - sg).abs() <= 1e-6 && (sg - sb).abs() <= 1e-6);
    assert!(
        sr < base_sky_lum - 0.20,
        "bw_mix.blue = -80 must dramatically darken saturated blue sky: base={:.4}, got={:.4}",
        base_sky_lum,
        sr
    );

    // 2x2 image: (0,0) blue sky, (1,0) neutral gray, (0,1) bright highlight gray, (1,1) dark shadow gray
    let mut bw_img = RgbImage::new(2, 2);
    bw_img.put_pixel(0, 0, Rgb([38, 89, 230]));
    bw_img.put_pixel(1, 0, Rgb([128, 128, 128]));
    bw_img.put_pixel(0, 1, Rgb([210, 210, 210]));
    bw_img.put_pixel(1, 1, Rgb([50, 50, 50]));
    let bw_raw16: Vec<u16> = bw_img.as_raw().iter().map(|&v| (v as u16) * 257).collect();

    let selenium_bw = EditSettings {
        bw_enabled: true,
        bw_mix: BwMixAdjustments {
            blue: -80.0,
            ..Default::default()
        },
        split_highlight_hue: 40.0,
        split_highlight_sat: 55.0,
        split_shadow_hue: 225.0,
        split_shadow_sat: 50.0,
        ..Default::default()
    };
    let out8 =
        apply_edits_to_image(&DynamicImage::ImageRgb8(bw_img.clone()), &selenium_bw).into_rgb8();
    let out16 = apply_edits_to_rgb16(&bw_raw16, 2, 2, &selenium_bw);

    // Warm highlight (0,1): R > B; Cool shadow (1,1): B > R in BOTH 8-bit and 16-bit HDR
    let hi8 = out8.get_pixel(0, 1).0;
    let sh8 = out8.get_pixel(1, 1).0;
    assert!(
        hi8[0] > hi8[2] + 8,
        "3-Way warm highlight must tint B&W highlights warm in 8-bit, got {:?}",
        hi8
    );
    assert!(
        sh8[2] > sh8[0] + 2,
        "3-Way cool shadow must tint B&W shadows cool in 8-bit, got {:?}",
        sh8
    );

    let hi16_idx = 6;
    let sh16_idx = 9;
    assert!(
        out16[hi16_idx] > out16[hi16_idx + 2] + 2000,
        "3-Way warm highlight must tint B&W highlights warm in 16-bit HDR"
    );
    assert!(
        out16[sh16_idx + 2] > out16[sh16_idx] + 500,
        "3-Way cool shadow must tint B&W shadows cool in 16-bit HDR"
    );
    for (idx, &raw_v16) in out16.iter().enumerate() {
        let v8 = out8.as_raw()[idx] as f32 / 255.0;
        let v16 = raw_v16 as f32 / 65_535.0;
        assert!(
            (v8 - v16).abs() <= 2.0 / 255.0,
            "Selenium B&W 8-bit vs 16-bit mismatch at {}: {:.4} vs {:.4}",
            idx,
            v8,
            v16
        );
    }

    // 4. ARCH-055: Linear Gradient intersected with Luminance Range AND Color Range
    //    4-quadrant 40x40 image:
    //    Top-left (x<20, y<20): Bright Blue Sky (40, 145, 240)  [lum ~0.55, hue ~209]
    //    Top-right (x>=20, y<20): Dark Mountain (35, 35, 40)    [lum ~0.14, low sat]
    //    Bottom-left (x<20, y>=20): Bright Blue Lake (40, 145, 240)
    //    Bottom-right (x>=20, y>=20): Warm Bright Sand (225, 175, 95) [lum ~0.72, hue ~37]
    let mut quad = RgbImage::new(40, 40);
    for y in 0..40 {
        for x in 0..40 {
            let px = match (x < 20, y < 20) {
                (true, true) => Rgb([40, 145, 240]),
                (false, true) => Rgb([35, 35, 40]),
                (true, false) => Rgb([40, 145, 240]),
                (false, false) => Rgb([225, 175, 95]),
            };
            quad.put_pixel(x, y, px);
        }
    }
    let quad16: Vec<u16> = quad.as_raw().iter().map(|&v| (v as u16) * 257).collect();

    // (a) Linear Top-Half + Luminance Range [0.45..1.0]: ONLY Top-Left bright sky shifts
    let luma_intersect_edits = EditSettings {
        masks: vec![MaskLayer {
            id: "lin-luma".to_string(),
            mask_type: MaskType::Linear,
            start_x: 0.5,
            start_y: 0.25,
            end_x: 0.5,
            end_y: 0.55,
            intersect: MaskIntersectConfig {
                mode: MaskIntersectMode::Luminance,
                luma_min: 0.45,
                luma_max: 1.0,
                feather: 10.0,
                ..Default::default()
            },
            adjustments: MaskAdjustments {
                exposure: -2.0,
                ..Default::default()
            },
            ..Default::default()
        }],
        ..Default::default()
    };
    let luma_out8 = apply_edits_to_image(
        &DynamicImage::ImageRgb8(quad.clone()),
        &luma_intersect_edits,
    )
    .into_rgb8();
    let luma_out16 = apply_edits_to_rgb16(&quad16, 40, 40, &luma_intersect_edits);
    assert!(
        luma_out8.get_pixel(8, 6).0[2] < 160,
        "Top-left bright sky must darken under Linear∩Luminance, got {:?}",
        luma_out8.get_pixel(8, 6).0
    );
    assert_eq!(
        luma_out8.get_pixel(30, 6).0,
        [35, 35, 40],
        "Top-right dark mountain must remain untouched by Luminance intersection"
    );
    assert_eq!(
        luma_out8.get_pixel(8, 34).0,
        [40, 145, 240],
        "Bottom-left blue lake outside Linear gradient must remain untouched"
    );
    let tl16 = luma_out16[(6 * 40 + 8) * 3 + 2] as f32 / 65_535.0;
    let tl8 = luma_out8.get_pixel(8, 6).0[2] as f32 / 255.0;
    assert!((tl16 - tl8).abs() <= 2.0 / 255.0);

    // (b) Linear Top-Half + Color Range (Blue H=210): ONLY Top-Left blue sky shifts even if top-right is warm orange
    let mut sky_vs_warm = quad.clone();
    for y in 0..20 {
        for x in 20..40 {
            sky_vs_warm.put_pixel(x, y, Rgb([230, 130, 40]));
        }
    }
    let color_intersect_edits = EditSettings {
        masks: vec![MaskLayer {
            id: "lin-color".to_string(),
            mask_type: MaskType::Linear,
            start_x: 0.5,
            start_y: 0.25,
            end_x: 0.5,
            end_y: 0.55,
            intersect: MaskIntersectConfig {
                mode: MaskIntersectMode::ColorRange,
                color_hue: 210.0,
                color_range: 30.0,
                color_sat_min: 0.15,
                feather: 25.0,
                ..Default::default()
            },
            adjustments: MaskAdjustments {
                exposure: -2.0,
                ..Default::default()
            },
            ..Default::default()
        }],
        ..Default::default()
    };
    let color_out8 = apply_edits_to_image(
        &DynamicImage::ImageRgb8(sky_vs_warm),
        &color_intersect_edits,
    )
    .into_rgb8();
    assert!(
        color_out8.get_pixel(8, 6).0[2] < 160,
        "Top-left blue sky must darken under Linear∩ColorRange, got {:?}",
        color_out8.get_pixel(8, 6).0
    );
    assert_eq!(
        color_out8.get_pixel(30, 6).0,
        [230, 130, 40],
        "Top-right warm peak must stay untouched by Blue ColorRange intersection"
    );
    assert_eq!(
        color_out8.get_pixel(8, 34).0,
        [40, 145, 240],
        "Bottom-left blue lake outside Linear gradient must stay untouched"
    );

    // Verify direct helpers match MaskIntersect multiplication identity
    let m = &color_intersect_edits.masks[0];
    let a_combined = evaluate_mask_alpha(m, 0.2, 0.15, 40.0 / 255.0, 145.0 / 255.0, 240.0 / 255.0);
    let a_color = evaluate_color_range_alpha(
        210.0,
        30.0,
        0.15,
        25.0,
        40.0 / 255.0,
        145.0 / 255.0,
        240.0 / 255.0,
    );
    assert!((a_combined - a_color).abs() <= 1e-5);
    let a_luma = evaluate_luminance_range_alpha(0.45, 1.0, 10.0, 0.14, 0.14, 0.15);
    assert!(a_luma <= 1e-4);

    // Verify direct apply_bw_mix helper returns exact Rec.709 gray when all channels are 0
    let (br, bg, bb) = apply_bw_mix(0.8, 0.4, 0.2, &BwMixAdjustments::default());
    let expected_y = 0.2126 * 0.8 + 0.7152 * 0.4 + 0.0722 * 0.2;
    assert!(
        (br - expected_y).abs() <= 1e-6
            && (bg - expected_y).abs() <= 1e-6
            && (bb - expected_y).abs() <= 1e-6
    );
}

#[test]
fn test_d14_ac1_wide_gamut_color_spaces_and_icc_v21_profiles() {
    // 1. Serde defaults & camelCase round-trip for ExportColorSpace
    let legacy_opt: ExportOptions =
        serde_json::from_str(r#"{"format":"jpeg","quality":92,"outputPath":"out.jpg"}"#)
            .expect("legacy ExportOptions JSON must default colorSpace to srgb");
    assert_eq!(legacy_opt.color_space, ExportColorSpace::Srgb);

    let p3_opt: ExportOptions = serde_json::from_str(
        r#"{"format":"png","quality":95,"outputPath":"out.png","colorSpace":"displayP3"}"#,
    )
    .expect("displayP3 ExportOptions must deserialize");
    assert_eq!(p3_opt.color_space, ExportColorSpace::DisplayP3);
    assert!(serde_json::to_string(&p3_opt)
        .unwrap()
        .contains(r#""colorSpace":"displayP3""#));

    let adobe_batch: BatchExportOptions = serde_json::from_str(
        r#"{"photoIds":["p1"],"outputDir":"out","format":"tiff16","quality":100,"colorSpace":"adobeRgb"}"#,
    )
    .expect("adobeRgb BatchExportOptions must deserialize");
    assert_eq!(adobe_batch.color_space, ExportColorSpace::AdobeRgb);

    // 2. D65 white invariance (<= 1e-5) and accurate primary remapping for Display P3 & Adobe RGB
    for cs in [
        ExportColorSpace::Srgb,
        ExportColorSpace::DisplayP3,
        ExportColorSpace::AdobeRgb,
    ] {
        let (wr, wg, wb) = convert_srgb_pixel_to_color_space(1.0, 1.0, 1.0, cs);
        assert!(
            (wr - 1.0).abs() <= 1e-5 && (wg - 1.0).abs() <= 1e-5 && (wb - 1.0).abs() <= 1e-5,
            "D65 white must stay (1,1,1) in {:?}, got ({},{},{})",
            cs,
            wr,
            wg,
            wb
        );
        let (kr, kg, kb) = convert_srgb_pixel_to_color_space(0.0, 0.0, 0.0, cs);
        assert!(kr.abs() <= 1e-6 && kg.abs() <= 1e-6 && kb.abs() <= 1e-6);
    }

    // Saturated sRGB red (1, 0, 0) in Display P3: R ≈ 0.917488, G ≈ 0.200286, B ≈ 0.138562
    let (p3_r, p3_g, p3_b) =
        convert_srgb_pixel_to_color_space(1.0, 0.0, 0.0, ExportColorSpace::DisplayP3);
    assert!((p3_r - 0.917488).abs() <= 1e-4);
    assert!((p3_g - 0.200286).abs() <= 1e-4);
    assert!((p3_b - 0.138562).abs() <= 1e-4);

    // Saturated sRGB green (0, 1, 0) in Adobe RGB (1998): R ≈ 0.564954, G = 1.0, B ≈ 0.234434
    let (ad_r, ad_g, ad_b) =
        convert_srgb_pixel_to_color_space(0.0, 1.0, 0.0, ExportColorSpace::AdobeRgb);
    assert!((ad_r - 0.564954).abs() <= 1e-4);
    assert!((ad_g - 1.0).abs() <= 1e-5);
    assert!((ad_b - 0.234434).abs() <= 1e-4);

    // Zero-op fast-skip for Srgb on 8-bit and 16-bit buffers
    let mut srgb_buf8 = vec![255u8, 0, 0, 0, 255, 0, 255, 255, 255];
    let orig_buf8 = srgb_buf8.clone();
    convert_rgb8_color_space(&mut srgb_buf8, ExportColorSpace::Srgb);
    assert_eq!(srgb_buf8, orig_buf8);

    let mut p3_buf8 = orig_buf8.clone();
    convert_rgb8_color_space(&mut p3_buf8, ExportColorSpace::DisplayP3);
    assert!((p3_buf8[0] as i32 - 234).abs() <= 1);
    assert!((p3_buf8[1] as i32 - 51).abs() <= 1);
    assert!((p3_buf8[2] as i32 - 35).abs() <= 1);
    assert_eq!(&p3_buf8[6..9], &[255, 255, 255]);

    let mut adobe_buf16 = vec![0u16, 65_535, 0, 65_535, 65_535, 65_535];
    convert_rgb16_color_space(&mut adobe_buf16, ExportColorSpace::AdobeRgb);
    assert!(((adobe_buf16[0] as f32 / 65_535.0) - ad_r).abs() <= 1e-4);
    assert_eq!(adobe_buf16[1], 65_535);
    assert_eq!(&adobe_buf16[3..6], &[65_535, 65_535, 65_535]);

    // 3. Genuine ICC v2.1 profiles for all 3 spaces: header, tags, D50 sums, descriptions
    let profiles = [
        (
            ExportColorSpace::Srgb,
            "sRGB IEC61966-2.1",
            b"sRGB\0\x00".as_slice(),
        ),
        (
            ExportColorSpace::DisplayP3,
            "Display P3",
            b"Display P3\0\x00".as_slice(),
        ),
        (
            ExportColorSpace::AdobeRgb,
            "Adobe RGB (1998)",
            b"Adobe RGB (1998)\0\x00".as_slice(),
        ),
    ];
    let mut seen_profiles = Vec::new();
    for (cs, desc_text, _png_prefix) in profiles {
        let icc = build_icc_profile(cs);
        assert!(icc.len() <= 3584 && icc.len() >= 256);
        assert_eq!(
            u32::from_be_bytes(icc[0..4].try_into().unwrap()) as usize,
            icc.len()
        );
        assert_eq!(&icc[8..12], &[0x02, 0x10, 0x00, 0x00]);
        assert_eq!(&icc[36..40], b"acsp");
        assert_eq!(u32::from_be_bytes(icc[128..132].try_into().unwrap()), 9);
        assert!(
            icc.windows(desc_text.len())
                .any(|w| w == desc_text.as_bytes()),
            "ICC profile for {:?} must contain description '{}'",
            cs,
            desc_text
        );
        seen_profiles.push(icc);
    }
    assert_ne!(seen_profiles[0], seen_profiles[1]);
    assert_ne!(seen_profiles[1], seen_profiles[2]);
    assert_ne!(seen_profiles[0], seen_profiles[2]);

    // 4. End-to-end JPEG (APP2), PNG (iCCP), and TIFF16 (Tag 34675) export per color space
    let (_tmp, service) = setup_service();
    let media_dir = TempDir::new().unwrap();
    let out_dir = TempDir::new().unwrap();
    let src_path = media_dir.path().join("red_swatch.png");
    RgbImage::from_pixel(16, 16, Rgb([255, 0, 0]))
        .save(&src_path)
        .unwrap();
    let imported = service
        .import_folder(&media_dir.path().to_string_lossy())
        .unwrap();
    let photo_id = imported.photos[0].id.clone();

    for (cs, desc_text, png_prefix) in profiles {
        let tag = format!("{:?}", cs).to_ascii_lowercase();
        let jpg_path = out_dir.path().join(format!("{}.jpg", tag));
        let png_path = out_dir.path().join(format!("{}.png", tag));
        let tif_path = out_dir.path().join(format!("{}.tif", tag));

        service
            .export_photo(
                &photo_id,
                ExportOptions {
                    format: ExportFormat::Jpeg,
                    quality: 96,
                    output_path: jpg_path.to_string_lossy().to_string(),
                    max_edge: None,
                    watermark: None,
                    include_exif: true,
                    output_sharpening: None,
                    color_space: cs,
                    border: None,
                },
            )
            .unwrap();
        let jpg_bytes = fs::read(&jpg_path).unwrap();
        assert_eq!(&jpg_bytes[0..4], &[0xFF, 0xD8, 0xFF, 0xE2]);
        assert!(jpg_bytes.windows(12).any(|w| w == b"ICC_PROFILE\0"));
        assert!(jpg_bytes
            .windows(desc_text.len())
            .any(|w| w == desc_text.as_bytes()));

        service
            .export_photo(
                &photo_id,
                ExportOptions {
                    format: ExportFormat::Png,
                    quality: 96,
                    output_path: png_path.to_string_lossy().to_string(),
                    max_edge: None,
                    watermark: None,
                    include_exif: true,
                    output_sharpening: None,
                    color_space: cs,
                    border: None,
                },
            )
            .unwrap();
        let png_bytes = fs::read(&png_path).unwrap();
        assert!(png_bytes.windows(4).any(|w| w == b"iCCP"));
        assert!(png_bytes.windows(png_prefix.len()).any(|w| w == png_prefix));
        assert!(png_bytes
            .windows(desc_text.len())
            .any(|w| w == desc_text.as_bytes()));

        service
            .export_photo(
                &photo_id,
                ExportOptions {
                    format: ExportFormat::Tiff16,
                    quality: 100,
                    output_path: tif_path.to_string_lossy().to_string(),
                    max_edge: None,
                    watermark: None,
                    include_exif: true,
                    output_sharpening: None,
                    color_space: cs,
                    border: None,
                },
            )
            .unwrap();
        let tif_bytes = fs::read(&tif_path).unwrap();
        let ifd0_tags = parse_le_tiff_ifd0_tags(&tif_bytes);
        let expected_icc = build_icc_profile(cs);
        assert_eq!(
            tiff_ifd0_tag_bytes(&tif_bytes, &ifd0_tags, 34_675),
            Some(expected_icc.as_slice())
        );
    }

    // Direct metadata_inject *_with_color_space helper sanity check
    let dummy_tif = encode_tiff16_bytes_with_color_space(
        &[65_535u16, 0, 0],
        1,
        1,
        None,
        None,
        false,
        ExportColorSpace::DisplayP3,
    )
    .unwrap();
    assert!(dummy_tif.windows(10).any(|w| w == b"Display P3"));
    let dummy_jpg = inject_jpeg_metadata_with_color_space(
        &[0xFF, 0xD8, 0xFF, 0xD9],
        None,
        None,
        false,
        ExportColorSpace::AdobeRgb,
    );
    assert!(dummy_jpg.windows(16).any(|w| w == b"Adobe RGB (1998)"));
    let mut minimal_png = Vec::new();
    DynamicImage::ImageRgb8(RgbImage::from_pixel(2, 2, Rgb([200, 100, 50])))
        .write_to(&mut Cursor::new(&mut minimal_png), image::ImageFormat::Png)
        .unwrap();
    let dummy_png = inject_png_metadata_with_color_space(
        &minimal_png,
        None,
        None,
        false,
        ExportColorSpace::DisplayP3,
    );
    assert!(dummy_png.windows(12).any(|w| w == b"Display P3\0\x00"));
}

#[test]
fn test_d14_ac1_sqlite_exif_facet_filters() {
    let tmp = TempDir::new().unwrap();
    let db = CatalogDb::open(&tmp.path().join("facets.db")).unwrap();

    let make_photo = |id: &str,
                      format: &str,
                      camera_model: Option<&str>,
                      lens: Option<&str>,
                      iso: Option<u32>| PhotoRecord {
        id: id.to_string(),
        file_path: format!("C:/shoots/{}.{}", id, format),
        file_name: format!("{}.{}", id, format),
        folder_path: "C:/shoots".to_string(),
        width: 4000,
        height: 3000,
        file_size: 1_000_000,
        format: format.to_string(),
        captured_at: Some("2026-06-15T12:00:00Z".to_string()),
        imported_at: "2026-06-15T12:05:00Z".to_string(),
        rating: 4,
        flag: Flag::Pick,
        color_label: ColorLabel::None,
        exif: ExifData {
            camera_make: None,
            camera_model: camera_model.map(str::to_string),
            lens: lens.map(str::to_string),
            iso,
            shutter_speed: Some("1/250".to_string()),
            aperture: Some(2.8),
            focal_length: Some(35.0),
            as_shot_kelvin: None,
        },
        edits: EditSettings::default(),
        is_virtual_copy: false,
        parent_photo_id: None,
        copy_name: None,
        keywords: Vec::new(),
        iptc: None,
        stack_id: None,
        stack_order: 0,
    };

    let seed = vec![
        make_photo(
            "p_r50_cr3",
            "cr3",
            Some("Canon EOS R50"),
            Some("RF-S18-45mm F4.5-6.3 IS STM"),
            Some(100),
        ),
        make_photo(
            "p_r50_jpg",
            "jpeg",
            Some("Canon EOS R50"),
            Some("RF 50mm F1.8 STM"),
            Some(200),
        ),
        make_photo(
            "p_a7iv_mid1",
            "jpeg",
            Some("Sony ILCE-7M4"),
            Some("FE 35mm F1.4 GM"),
            Some(201),
        ),
        make_photo(
            "p_a7iv_mid2",
            "png",
            Some("Sony ILCE-7M4"),
            Some("FE 35mm F1.4 GM"),
            Some(1600),
        ),
        make_photo(
            "p_xt5_hi",
            "png",
            Some("Fujifilm X-T5"),
            Some("XF 23mm F1.4 R LM WR"),
            Some(3200),
        ),
        make_photo("p_no_exif", "webp", None, None, None),
    ];
    db.insert_photos_batch(&seed).unwrap();

    // Camera model (case-insensitive exact match)
    let by_cam = db
        .list_photos(Some(&ListPhotosFilter {
            camera_model: Some("canon eos r50".to_string()),
            ..Default::default()
        }))
        .unwrap();
    assert_eq!(by_cam.len(), 2);

    // Lens (case-insensitive exact match)
    let by_lens = db
        .list_photos(Some(&ListPhotosFilter {
            lens: Some("fe 35mm f1.4 gm".to_string()),
            ..Default::default()
        }))
        .unwrap();
    assert_eq!(by_lens.len(), 2);

    // ISO buckets: low (<=200), mid (201..=1600), high (>1600); excludes null ISO
    let iso_low = db
        .list_photos(Some(&ListPhotosFilter {
            iso_range: Some("low".to_string()),
            ..Default::default()
        }))
        .unwrap();
    assert_eq!(iso_low.len(), 2);
    assert!(iso_low.iter().all(|p| p.exif.iso.unwrap_or(0) <= 200));

    let iso_mid = db
        .list_photos(Some(&ListPhotosFilter {
            iso_range: Some("mid".to_string()),
            ..Default::default()
        }))
        .unwrap();
    assert_eq!(iso_mid.len(), 2);
    assert!(iso_mid
        .iter()
        .all(|p| matches!(p.exif.iso, Some(201..=1600))));

    let iso_high = db
        .list_photos(Some(&ListPhotosFilter {
            iso_range: Some("high".to_string()),
            ..Default::default()
        }))
        .unwrap();
    assert_eq!(iso_high.len(), 1);
    assert_eq!(iso_high[0].id, "p_xt5_hi");

    // Format (case-insensitive + jpg alias -> jpeg)
    let cr3_only = db
        .list_photos(Some(&ListPhotosFilter {
            format: Some("CR3".to_string()),
            ..Default::default()
        }))
        .unwrap();
    assert_eq!(cr3_only.len(), 1);
    assert_eq!(cr3_only[0].id, "p_r50_cr3");

    let jpg_alias = db
        .list_photos(Some(&ListPhotosFilter {
            format: Some("jpg".to_string()),
            ..Default::default()
        }))
        .unwrap();
    assert_eq!(jpg_alias.len(), 2);

    // Combined multi-facet filter + JSON camelCase deserialization
    let parsed_filter: ListPhotosFilter = serde_json::from_str(
        r#"{"cameraModel":"Canon EOS R50","lens":"RF-S18-45mm F4.5-6.3 IS STM","isoRange":"low","format":"cr3"}"#,
    )
    .unwrap();
    let combined = db.list_photos(Some(&parsed_filter)).unwrap();
    assert_eq!(combined.len(), 1);
    assert_eq!(combined[0].id, "p_r50_cr3");
}

#[test]
fn test_d15_ac1_shared_12_lens_profile_db_and_focal_interpolation() {
    // 1. Parse all 12 canonical profiles from JSON and validate structure + sorted focal points.
    let parsed = parse_lens_profiles_json(BUILTIN_LENS_PROFILES_JSON).unwrap();
    assert_eq!(parsed.len(), 18);
    assert_eq!(parsed, builtin_lens_profiles());

    let expected_ids = [
        "canon-rfs-18-45",
        "canon-rfs-55-210",
        "canon-rfs-10-18",
        "canon-rfs-18-150",
        "canon-rf-50-18",
        "canon-rf-35-18",
        "canon-rf-24-70-28",
        "canon-rf-15-35-28",
        "sony-fe-24-70-gm2",
        "fuji-xf-33-14",
        "nikon-z-70-200-28",
        "leica-q3-28-17",
        "canon-rf-16-28",
        "canon-rf-28-28",
        "canon-rf-24-105-stm",
        "canon-rf-100-400",
        "sigma-rfs-18-50-28",
        "sony-fe-35-14-gm",
    ];
    for (entry, expected_id) in parsed.iter().zip(expected_ids.iter()) {
        assert_eq!(entry.id, *expected_id);
        assert!(!entry.display_name.trim().is_empty());
        assert!(!entry.mount.trim().is_empty());
        assert!(!entry.match_patterns.is_empty());
        assert!(!entry.focal_points.is_empty());
        for pair in entry.focal_points.windows(2) {
            assert!(pair[1].focal_mm > pair[0].focal_mm);
        }
    }

    // Reject malformed / invalid profiles (empty id, empty focalPoints, unsorted focalPoints).
    assert!(parse_lens_profiles_json(
        r#"{"version":"1.0.0","profiles":[{"id":"","mount":"M","displayName":"Bad","matchPatterns":["x"],"focalPoints":[{"focalMm":50,"distortion":0,"vignette":0,"chromaticAberration":0}]}]}"#
    )
    .is_err());
    assert!(parse_lens_profiles_json(
        r#"{"version":"1.0.0","profiles":[{"id":"empty-fp","mount":"M","displayName":"Bad","matchPatterns":["x"],"focalPoints":[]}]}"#
    )
    .is_err());
    assert!(parse_lens_profiles_json(
        r#"{"version":"1.0.0","profiles":[{"id":"unsorted","mount":"M","displayName":"Bad","matchPatterns":["x"],"focalPoints":[{"focalMm":50,"distortion":0,"vignette":0,"chromaticAberration":0},{"focalMm":24,"distortion":0,"vignette":0,"chromaticAberration":0}]}]}"#
    )
    .is_err());

    // 2. EOS R50 kit lens @ 35mm: exact piecewise-linear interpolation between 28mm and 45mm.
    //    t = (35 - 28) / (45 - 28) = 7/17:
    //    dist = round(-10 + 18 * 7/17) = -3, vig = round(20 - 2 * 7/17) = 19, ca = round(8 - 2 * 7/17) = 7
    let r50_35 = resolve_builtin_lens_profile("RF-S18-45mm F4.5-6.3 IS STM", Some(35.0)).unwrap();
    assert_eq!(r50_35.profile_id, "canon-rfs-18-45");
    assert_eq!(r50_35.display_name, "Canon RF-S 18-45mm F4.5-6.3 IS STM");
    assert_eq!(r50_35.mount, "Canon RF-S");
    assert_eq!(r50_35.focal_mm, 35.0);
    assert_eq!(r50_35.lens_distortion, -3.0);
    assert_eq!(r50_35.lens_vignette, 19.0);
    assert_eq!(r50_35.lens_chromatic_aberration, 7.0);

    // Exact knot points on RF-S 18-45mm: 18mm, 28mm, 45mm.
    let r50_18 = match_lens_profile(&parsed, "RF-S18-45mm F4.5-6.3 IS STM", Some(18.0)).unwrap();
    assert_eq!(
        (
            r50_18.lens_distortion,
            r50_18.lens_vignette,
            r50_18.lens_chromatic_aberration
        ),
        (-32.0, 32.0, 14.0)
    );
    let r50_28 = match_lens_profile(&parsed, "RF-S18-45mm F4.5-6.3 IS STM", Some(28.0)).unwrap();
    assert_eq!(
        (
            r50_28.lens_distortion,
            r50_28.lens_vignette,
            r50_28.lens_chromatic_aberration
        ),
        (-10.0, 20.0, 8.0)
    );
    let r50_45 = match_lens_profile(&parsed, "RF-S18-45mm F4.5-6.3 IS STM", Some(45.0)).unwrap();
    assert_eq!(
        (
            r50_45.lens_distortion,
            r50_45.lens_vignette,
            r50_45.lens_chromatic_aberration
        ),
        (8.0, 18.0, 6.0)
    );

    // 3. Clamping below min focal (12mm -> 18mm), above max focal (80mm -> 45mm), and None -> min.
    let clamped_low =
        resolve_builtin_lens_profile("RF-S18-45mm F4.5-6.3 IS STM", Some(12.0)).unwrap();
    assert_eq!(clamped_low.focal_mm, 18.0);
    assert_eq!(
        (
            clamped_low.lens_distortion,
            clamped_low.lens_vignette,
            clamped_low.lens_chromatic_aberration
        ),
        (-32.0, 32.0, 14.0)
    );

    let clamped_high =
        resolve_builtin_lens_profile("RF-S18-45mm F4.5-6.3 IS STM", Some(80.0)).unwrap();
    assert_eq!(clamped_high.focal_mm, 45.0);
    assert_eq!(
        (
            clamped_high.lens_distortion,
            clamped_high.lens_vignette,
            clamped_high.lens_chromatic_aberration
        ),
        (8.0, 18.0, 6.0)
    );

    let default_focal = resolve_builtin_lens_profile("RF-S18-45mm F4.5-6.3 IS STM", None).unwrap();
    assert_eq!(default_focal.focal_mm, 18.0);
    assert_eq!(default_focal.lens_distortion, -32.0);

    // 4. Whitespace and case tolerance.
    assert_eq!(normalize_lens_name("  rf-s  18-45MM  "), "rf-s 18-45mm");
    let fuzzy = resolve_builtin_lens_profile("  rf-s  18-45MM  ", Some(35.0)).unwrap();
    assert_eq!(fuzzy.profile_id, "canon-rfs-18-45");
    assert_eq!(fuzzy.lens_distortion, -3.0);
    assert_eq!(fuzzy.lens_vignette, 19.0);
    assert_eq!(fuzzy.lens_chromatic_aberration, 7.0);

    // 5. Prime lens ("RF 50mm f/1.8 STM" -> -6 / +26 / +10).
    let prime_50 = resolve_builtin_lens_profile("RF 50mm f/1.8 STM", Some(50.0)).unwrap();
    assert_eq!(prime_50.profile_id, "canon-rf-50-18");
    assert_eq!(prime_50.focal_mm, 50.0);
    assert_eq!(prime_50.lens_distortion, -6.0);
    assert_eq!(prime_50.lens_vignette, 26.0);
    assert_eq!(prime_50.lens_chromatic_aberration, 10.0);

    // 6. Unknown / empty lens strings return None cleanly.
    assert!(resolve_builtin_lens_profile("Unknown Plastic 999mm", Some(50.0)).is_none());
    assert!(resolve_builtin_lens_profile("   ", None).is_none());
}

#[test]
fn test_d16_ac1_3dlut_cube_parser_serializer_and_builtins() {
    // 1. Built-in 17³ LUTs round-trip cleanly through .cube with comments & DOMAIN_MIN/MAX.
    for id in BUILTIN_LUT_IDS {
        let cube = build_builtin_lut3d(id).unwrap();
        assert_eq!(cube.size, 17);
        assert_eq!(cube.data.len(), 17 * 17 * 17 * 3);
        let text = format!(
            "# DarkKnight test comment\n{}",
            serialize_cube_lut(&cube).unwrap()
        );
        let parsed = parse_cube_lut(&text).unwrap();
        assert_eq!(parsed.size, 17);
        assert_eq!(parsed.title, cube.title);
        let (r0, g0, b0) = sample_lut3d_trilinear(&cube, 0.5, 0.4, 0.3);
        let (r1, g1, b1) = sample_lut3d_trilinear(&parsed, 0.5, 0.4, 0.3);
        assert!((r0 - r1).abs() <= 1e-5 && (g0 - g1).abs() <= 1e-5 && (b0 - b1).abs() <= 1e-5);
        assert_eq!(
            apply_lut3d_pixel(0.5, 0.4, 0.3, &cube, 0.0),
            (0.5, 0.4, 0.3)
        );
    }

    // 2. Reject invalid sizes and 1D LUTs cleanly.
    assert!(parse_cube_lut("LUT_1D_SIZE 17\n0 0 0\n").is_err());
    assert!(parse_cube_lut("LUT_3D_SIZE 9\n0 0 0\n").is_err());
    assert!(parse_cube_lut("TITLE \"Missing Size\"\n0 0 0\n").is_err());

    // 3. EditSettings::clamped() sanitizes Lut3dSettings intensity.
    let wild = EditSettings {
        lut3d: Lut3dSettings {
            id: Some("  lut-kodak-2383  ".to_string()),
            name: Some("Kodak".to_string()),
            intensity: 250.0,
            size: None,
            cube_data: None,
        },
        ..Default::default()
    }
    .clamped();
    assert_eq!(wild.lut3d.id.as_deref(), Some("lut-kodak-2383"));
    assert_eq!(wild.lut3d.intensity, 100.0);
    assert!(wild.has_lut3d_edits());
    assert!(wild.has_edits());
}

#[test]
fn test_d16_ac2_iptc_batch_sqlite_v5_xmp_and_export_embedding() {
    const {
        assert!(CURRENT_SCHEMA_VERSION >= 5);
    }
    let (_tmp, service) = setup_service();
    let media_dir = TempDir::new().unwrap();
    let out_dir = TempDir::new().unwrap();

    let p1_path = media_dir.path().join("gallery_a.png");
    let p2_path = media_dir.path().join("gallery_b.png");
    RgbImage::from_pixel(24, 16, Rgb([120, 150, 180]))
        .save(&p1_path)
        .unwrap();
    RgbImage::from_pixel(24, 16, Rgb([180, 140, 100]))
        .save(&p2_path)
        .unwrap();
    let p1_hash = sha256_file(&p1_path);

    let imported = service
        .import_folder(&media_dir.path().to_string_lossy())
        .unwrap();
    assert_eq!(imported.photos.len(), 2);
    let ids: Vec<String> = imported.photos.iter().map(|p| p.id.clone()).collect();

    // 1. Atomic batch IPTC update persists & hydrates cleanly.
    let iptc = IptcMetadata {
        title: Some("Golden Hour Harbor".to_string()),
        caption: Some("Long exposure over calm water".to_string()),
        creator: Some("Jane Photographer".to_string()),
        copyright: Some("Copyright 2026 Studio DK".to_string()),
    };
    let updated = service
        .update_photo_iptc_batch(ids.clone(), iptc.clone())
        .unwrap();
    assert_eq!(updated.len(), 2);
    for rec in &updated {
        assert_eq!(rec.iptc.as_ref(), Some(&iptc));
    }

    // 2. XMP sidecar dc:title / dc:description / dc:creator / dc:rights round-trip.
    let xmp_res = service.export_xmp_sidecar(&ids[0]).unwrap();
    assert!(xmp_res.xml.contains("<dc:title>"));
    assert!(xmp_res.xml.contains("<dc:description>"));
    assert!(xmp_res.xml.contains("<dc:creator>"));
    assert!(xmp_res.xml.contains("<dc:rights>"));
    let parsed_xmp = darkknight_lib::xmp::parse_xmp_sidecar(&xmp_res.xml).unwrap();
    assert_eq!(parsed_xmp.iptc.as_ref(), Some(&iptc));

    // 3. Export embedding into JPEG (APP1 IFD0), PNG (tEXt), and TIFF16 (IFD0 270/315/33432).
    let jpg_path = out_dir.path().join("iptc_test.jpg");
    let png_path = out_dir.path().join("iptc_test.png");
    let tif_path = out_dir.path().join("iptc_test.tif");

    service
        .export_photo(
            &ids[0],
            ExportOptions {
                format: ExportFormat::Jpeg,
                quality: 92,
                output_path: jpg_path.to_string_lossy().to_string(),
                max_edge: None,
                watermark: None,
                include_exif: true,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .unwrap();
    let jpg_bytes = fs::read(&jpg_path).unwrap();
    assert!(jpg_bytes
        .windows(29)
        .any(|w| w == b"Long exposure over calm water"));
    assert!(jpg_bytes.windows(17).any(|w| w == b"Jane Photographer"));
    assert!(jpg_bytes
        .windows(24)
        .any(|w| w == b"Copyright 2026 Studio DK"));

    service
        .export_photo(
            &ids[0],
            ExportOptions {
                format: ExportFormat::Png,
                quality: 100,
                output_path: png_path.to_string_lossy().to_string(),
                max_edge: None,
                watermark: None,
                include_exif: true,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .unwrap();
    let png_bytes = fs::read(&png_path).unwrap();
    assert!(png_bytes.windows(4).any(|w| w == b"tEXt"));
    assert!(png_bytes
        .windows(24)
        .any(|w| w == b"Title\0Golden Hour Harbor"));
    assert!(png_bytes
        .windows(41)
        .any(|w| w == b"Description\0Long exposure over calm water"));
    assert!(png_bytes
        .windows(24)
        .any(|w| w == b"Author\0Jane Photographer"));
    assert!(png_bytes
        .windows(34)
        .any(|w| w == b"Copyright\0Copyright 2026 Studio DK"));

    service
        .export_photo(
            &ids[0],
            ExportOptions {
                format: ExportFormat::Tiff16,
                quality: 100,
                output_path: tif_path.to_string_lossy().to_string(),
                max_edge: None,
                watermark: None,
                include_exif: true,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .unwrap();
    let tif_bytes = fs::read(&tif_path).unwrap();
    let ifd0 = parse_le_tiff_ifd0_tags(&tif_bytes);
    assert_eq!(
        tiff_ifd0_tag_bytes(&tif_bytes, &ifd0, 270),
        Some(b"Long exposure over calm water\0".as_slice())
    );
    assert_eq!(
        tiff_ifd0_tag_bytes(&tif_bytes, &ifd0, 315),
        Some(b"Jane Photographer\0".as_slice())
    );
    assert_eq!(
        tiff_ifd0_tag_bytes(&tif_bytes, &ifd0, 33_432),
        Some(b"Copyright 2026 Studio DK\0".as_slice())
    );
    assert_eq!(sha256_file(&p1_path), p1_hash);
}

#[test]
fn test_d16_ac3_frame_border_8bit_16bit_and_exif_mat_export() {
    // 1. Direct 8-bit and 16-bit border math: exact +2*pad expansion, corner mat colors, weighted ExifMat bottom.
    let (w, h) = (100u32, 80u32);
    let src8: Vec<u8> = vec![40, 80, 120]
        .into_iter()
        .cycle()
        .take((w * h * 3) as usize)
        .collect();
    let src16: Vec<u16> = vec![10_000, 20_000, 30_000]
        .into_iter()
        .cycle()
        .take((w * h * 3) as usize)
        .collect();
    let exif = ExifData {
        camera_make: Some("Canon".to_string()),
        camera_model: Some("Canon EOS R50".to_string()),
        lens: Some("RF 50mm".to_string()),
        iso: Some(200),
        shutter_speed: Some("1/500".to_string()),
        aperture: Some(1.8),
        focal_length: Some(50.0),
        as_shot_kelvin: None,
    };
    assert!(format_exif_mat_caption(Some(&exif), None)
        .unwrap()
        .contains("Canon EOS R50"));

    for style in [
        ExportBorderStyle::GalleryWhite,
        ExportBorderStyle::DarkroomBlack,
        ExportBorderStyle::WarmRag,
        ExportBorderStyle::ExifMat,
    ] {
        let opts = ExportBorderOptions {
            style,
            width_pct: 10.0,
        };
        let (pad, bottom_pad) = compute_border_padding(w, h, &opts);
        assert_eq!(pad, 8);
        if style == ExportBorderStyle::ExifMat {
            assert_eq!(bottom_pad, 44);
        } else {
            assert_eq!(bottom_pad, 8);
        }

        let (out8, ow8, oh8) = apply_frame_border_u8(&src8, w, h, &opts, Some(&exif), None);
        assert_eq!((ow8, oh8), (w + 2 * pad, h + pad + bottom_pad));
        assert_eq!(&out8[0..3], &border_mat_rgb(style));
        let center_off = (((pad + h / 2) * ow8 + (pad + w / 2)) * 3) as usize;
        assert_eq!(&out8[center_off..center_off + 3], &[40, 80, 120]);

        let (out16, ow16, oh16) = apply_frame_border_u16(&src16, w, h, &opts, Some(&exif), None);
        assert_eq!((ow16, oh16), (ow8, oh8));
        let mat16 = border_mat_rgb(style).map(|c| (c as u16) * 257);
        assert_eq!(&out16[0..3], &mat16);
        assert_eq!(
            &out16[center_off..center_off + 3],
            &[10_000, 20_000, 30_000]
        );
    }

    // 2. End-to-end export_photo with ExifMat border expands exported PNG & keeps source immutable.
    let (_tmp, service) = setup_service();
    let media_dir = TempDir::new().unwrap();
    let out_dir = TempDir::new().unwrap();
    let src_path = media_dir.path().join("framed_src.png");
    RgbImage::from_pixel(100, 80, Rgb([60, 90, 140]))
        .save(&src_path)
        .unwrap();
    let src_hash = sha256_file(&src_path);
    let imported = service
        .import_folder(&media_dir.path().to_string_lossy())
        .unwrap();
    let out_png = out_dir.path().join("framed_exif_mat.png");
    let res = service
        .export_photo(
            &imported.photos[0].id,
            ExportOptions {
                format: ExportFormat::Png,
                quality: 100,
                output_path: out_png.to_string_lossy().to_string(),
                max_edge: None,
                watermark: None,
                include_exif: true,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: Some(ExportBorderOptions {
                    style: ExportBorderStyle::ExifMat,
                    width_pct: 10.0,
                }),
            },
        )
        .unwrap();
    assert_eq!((res.width, res.height), (116, 132));
    assert_eq!(sha256_file(&src_path), src_hash);
}

#[test]
fn sprint27_perceptual_hash_dhash_clustering_and_integrity() {
    // 1. Exact synthetic horizontal gradient: strictly increasing left->right yields 0xffffffffffffffff.
    let mut grad_lr = RgbImage::new(90, 80);
    let mut grad_rl = RgbImage::new(90, 80);
    for y in 0..80 {
        for x in 0..90 {
            let v = ((x * 255) / 89) as u8;
            grad_lr.put_pixel(x, y, Rgb([v, v, v]));
            grad_rl.put_pixel(x, y, Rgb([255 - v, 255 - v, 255 - v]));
        }
    }
    let h_lr = compute_dhash_rgb8(grad_lr.as_raw(), 90, 80);
    let h_rl = compute_dhash_rgb8(grad_rl.as_raw(), 90, 80);
    assert_eq!(h_lr, u64::MAX);
    assert_eq!(dhash_to_hex(h_lr), "ffffffffffffffff");
    assert_eq!(h_rl, 0u64);
    assert_eq!(dhash_to_hex(h_rl), "0000000000000000");
    assert_eq!(hamming_distance(h_lr, h_rl), 64);
    assert!(hamming_distance(h_lr, h_rl) >= 20);
    assert_eq!(similarity_pct_from_hamming(0), 100);
    assert_eq!(similarity_pct_from_hamming(DUPLICATE_HAMMING_THRESHOLD), 94);
    assert_eq!(similarity_pct_from_hamming(64), 0);

    // 2. Near-identical copy with tiny pixel perturbation stays Hamming <= 4.
    let mut grad_near = grad_lr.clone();
    grad_near.put_pixel(0, 0, Rgb([2, 2, 2]));
    grad_near.put_pixel(45, 40, Rgb([130, 128, 126]));
    let h_near = compute_dhash_image(&DynamicImage::ImageRgb8(grad_near));
    assert!(hamming_distance(h_lr, h_near) <= DUPLICATE_HAMMING_THRESHOLD);

    // 3. Union-Find clustering: Duplicate (<= 4), Burst (5..=10), Distinct (>= 20), best_photo_id priority.
    let make_photo = |id: &str, flag: Flag, rating: u8, w: u32, h: u32| PhotoRecord {
        id: id.to_string(),
        file_path: format!("/tmp/{id}.jpg"),
        file_name: format!("{id}.jpg"),
        folder_path: "/tmp".to_string(),
        width: w,
        height: h,
        file_size: 1024,
        format: "jpeg".to_string(),
        captured_at: None,
        imported_at: "2026-01-01T00:00:00Z".to_string(),
        rating,
        flag,
        color_label: ColorLabel::None,
        exif: ExifData::default(),
        edits: EditSettings::default(),
        is_virtual_copy: false,
        parent_photo_id: None,
        copy_name: None,
        keywords: Vec::new(),
        iptc: None,
        stack_id: None,
        stack_order: 0,
    };
    let p1 = make_photo("p1", Flag::None, 3, 2000, 1500);
    let p2 = make_photo("p2", Flag::Pick, 2, 1000, 800); // Pick beats higher rating & resolution
    let p3 = make_photo("p3", Flag::None, 5, 4000, 3000);
    let p4 = make_photo("p4", Flag::None, 4, 6000, 4000);
    let p5 = make_photo("p5", Flag::None, 0, 1000, 1000);
    let base_dup = 0xAAAA_AAAA_AAAA_AAAAu64;
    let base_burst = 0x0F0F_0F0F_0F0F_0F0Fu64;
    let entries = vec![
        (&p1, base_dup),
        (&p2, base_dup ^ 0b11), // Hamming 2 -> Duplicate
        (&p3, base_burst),
        (&p4, base_burst ^ 0b111_1111),  // Hamming 7 -> Burst
        (&p5, 0xF0F0_F0F0_F0F0_F0F0u64), // Distinct
    ];
    let groups: Vec<DuplicateGroup> = cluster_dhashes(&entries, DEFAULT_MAX_HAMMING);
    assert_eq!(groups.len(), 2);
    assert_eq!(groups[0].kind, DuplicateGroupKind::Duplicate);
    assert_eq!(groups[0].best_photo_id, "p2");
    assert_eq!(groups[0].max_hamming, 2);
    assert_eq!(groups[1].kind, DuplicateGroupKind::Burst);
    assert_eq!(groups[1].best_photo_id, "p3"); // 5-star beats 4-star
    assert_eq!(groups[1].max_hamming, 7);

    // 4. End-to-end CatalogService scan detects duplicates + missing/offline source file.
    let (_tmp, service) = setup_service();
    let media_dir = TempDir::new().unwrap();
    let f_a = media_dir.path().join("scene_a.png");
    let f_b = media_dir.path().join("scene_a_copy.png");
    let f_off = media_dir.path().join("offline_scene.png");
    grad_lr.save(&f_a).unwrap();
    grad_lr.save(&f_b).unwrap();
    grad_rl.save(&f_off).unwrap();
    let imported = service
        .import_folder(&media_dir.path().to_string_lossy())
        .unwrap();
    assert_eq!(imported.imported_count, 3);
    let offline_rec = imported
        .photos
        .iter()
        .find(|p| p.file_name == "offline_scene.png")
        .unwrap()
        .clone();
    fs::remove_file(&f_off).unwrap();

    let report: CatalogScanReport = service.scan_catalog_duplicates_and_integrity(None).unwrap();
    assert_eq!(report.scanned_count, 3);
    assert_eq!(report.offline_count, 1);
    assert_eq!(report.offline_photo_ids, vec![offline_rec.id]);
    assert_eq!(report.duplicate_group_count, 1);
    assert_eq!(report.burst_group_count, 0);
    assert_eq!(report.groups.len(), 1);
    assert_eq!(report.groups[0].photo_ids.len(), 2);
}

#[test]
fn sprint27_contact_sheet_render_export_and_icc() {
    let (_tmp, service) = setup_service();
    let media_dir = TempDir::new().unwrap();
    let out_dir = TempDir::new().unwrap();

    let colors = [
        Rgb([210, 60, 50]),
        Rgb([50, 175, 90]),
        Rgb([60, 110, 220]),
        Rgb([220, 170, 50]),
    ];
    let mut src_hashes = Vec::new();
    for (idx, col) in colors.iter().enumerate() {
        let path = media_dir.path().join(format!("frame_{idx}.png"));
        RgbImage::from_pixel(160, 120, *col).save(&path).unwrap();
        src_hashes.push((path.clone(), sha256_file(&path)));
    }
    let imported = service
        .import_folder(&media_dir.path().to_string_lossy())
        .unwrap();
    let photo_ids: Vec<String> = imported.photos.iter().map(|p| p.id.clone()).collect();

    // 1. Direct 2x2 Square Light render check (exact 2400x2400 + corner #f6f5f2 mat).
    let light_opts = ContactSheetOptions {
        photo_ids: photo_ids.clone(),
        output_path: out_dir
            .path()
            .join("proof_light.jpg")
            .to_string_lossy()
            .to_string(),
        grid: ContactSheetGrid::G2x2,
        paper: ContactSheetPaper::Square,
        theme: ContactSheetTheme::Light,
        title: Some("Client Proof Sheet".to_string()),
        show_filenames: true,
        show_ratings: true,
        format: ExportFormat::Jpeg,
        quality: 90,
    };
    let rendered_light = render_contact_sheet_rgb(&imported.photos, &light_opts).unwrap();
    assert_eq!(rendered_light.dimensions(), (2400, 2400));
    assert_eq!(rendered_light.get_pixel(0, 0).0, [0xF6, 0xF5, 0xF2]);
    assert_eq!(rendered_light.get_pixel(2399, 2399).0, [0xF6, 0xF5, 0xF2]);

    // 2. End-to-end JPEG export verifies file exists & embeds sRGB ICC_PROFILE APP2 marker.
    let jpeg_res: ContactSheetResult = service.export_contact_sheet(light_opts.clone()).unwrap();
    assert_eq!((jpeg_res.width, jpeg_res.height), (2400, 2400));
    assert_eq!(jpeg_res.photo_count, 4);
    assert!(jpeg_res.file_size > 1024);
    let jpeg_bytes = fs::read(&jpeg_res.output_path).unwrap();
    assert!(jpeg_bytes.windows(12).any(|w| w == b"ICC_PROFILE\0"));

    // 3. End-to-end 3x3 Letter Dark PNG export verifies 2550x3300, #181818 mat, & PNG iCCP chunk.
    let dark_png_path = out_dir.path().join("proof_dark.png");
    let dark_opts = ContactSheetOptions {
        photo_ids,
        output_path: dark_png_path.to_string_lossy().to_string(),
        grid: ContactSheetGrid::G3x3,
        paper: ContactSheetPaper::Letter,
        theme: ContactSheetTheme::Dark,
        title: Some("Studio Proofs 2026".to_string()),
        show_filenames: true,
        show_ratings: false,
        format: ExportFormat::Png,
        quality: 100,
    };
    let png_res = service.export_contact_sheet(dark_opts).unwrap();
    assert_eq!((png_res.width, png_res.height), (2550, 3300));
    let png_bytes = fs::read(&dark_png_path).unwrap();
    assert!(png_bytes.windows(4).any(|w| w == b"iCCP"));
    let decoded_png = image::load_from_memory(&png_bytes).unwrap().into_rgb8();
    assert_eq!(decoded_png.get_pixel(0, 0).0, [0x18, 0x18, 0x18]);

    // 4. All source originals remain 100% immutable.
    for (path, expected_hash) in src_hashes {
        assert_eq!(sha256_file(&path), expected_hash);
    }

    // 5. Verify ARCH-073 split re-exports stay intact and identical.
    let e = EditSettings {
        split_shadow_hue: 210.0,
        split_shadow_sat: 40.0,
        ..Default::default()
    };
    assert_eq!(
        apply_color_grading_3way(0.3, 0.3, 0.3, &e),
        apply_split_toning(0.3, 0.3, 0.3, &e)
    );
    assert!(
        (output_sharpen_gain(OutputSharpenTarget::Screen, OutputSharpenAmount::Standard) - 0.75)
            .abs()
            < 1e-6
    );
}

#[test]
fn test_d18_ac1_halation_zero_noop_warm_bloom_and_edit_persistence() {
    // 1. Default deserialization sets halation_amount=0, halation_threshold=82, halation_spread=50.
    let legacy: EditSettings = serde_json::from_str("{}").unwrap();
    assert_eq!(legacy.halation_amount, 0.0);
    assert_eq!(legacy.halation_threshold, 82.0);
    assert_eq!(legacy.halation_spread, 50.0);
    assert!(!legacy.has_halation_edits());
    assert!(!legacy.has_edits());

    // 2. Clamping sanitizes out-of-range and NaN halation sliders cleanly.
    let wild = EditSettings {
        halation_amount: 140.0,
        halation_threshold: 12.0,
        halation_spread: f64::NAN,
        ..Default::default()
    }
    .clamped();
    assert_eq!(wild.halation_amount, 100.0);
    assert_eq!(wild.halation_threshold, 50.0);
    assert_eq!(wild.halation_spread, 50.0);
    assert!(wild.has_halation_edits());
    assert!(wild.has_edits());

    // 3. Zero no-op at halation_amount == 0; warm red-orange bloom at 85 with zero shadow crush.
    let mut img = RgbImage::from_pixel(32, 32, Rgb([20, 20, 20]));
    for y in 14..18 {
        for x in 14..18 {
            img.put_pixel(x, y, Rgb([255, 255, 255]));
        }
    }
    let dyn_img = DynamicImage::ImageRgb8(img.clone());
    let zero_out = apply_edits_to_image(&dyn_img, &EditSettings::default()).into_rgb8();
    assert_eq!(zero_out.as_raw(), img.as_raw());

    let hal_edits = EditSettings {
        halation_amount: 85.0,
        halation_threshold: 82.0,
        halation_spread: 50.0,
        ..Default::default()
    };
    let bloom_out = apply_edits_to_image(&dyn_img, &hal_edits).into_rgb8();
    let halo_px = bloom_out.get_pixel(13, 15).0;
    assert!(
        halo_px[0] > 40 && halo_px[0] > halo_px[1] && halo_px[1] > halo_px[2],
        "Expected warm red-orange halation bloom around specular edge, got {:?}",
        halo_px
    );
    assert!(halo_px[2] >= 20, "Screen blend must never crush shadows");
    assert_eq!(
        bloom_out.get_pixel(0, 0).0,
        [20, 20, 20],
        "Far dark pixels must remain completely untouched"
    );

    // 4. Direct f32 & uniform helpers match 8-bit in-place path and persist via SQLite catalog.
    let mut raw = img.into_raw();
    let mut fbuf: Vec<f32> = raw.iter().map(|&v| v as f32 / 255.0).collect();
    apply_halation_in_place(&mut raw, 32, 32, 3, 85.0, 82.0, 50.0);
    apply_halation_f32(&mut fbuf, 32, 32, 85.0, 82.0, 50.0);
    let idx = (15 * 32 + 13) * 3;
    for c in 0..3 {
        assert!((raw[idx + c] as f32 / 255.0 - fbuf[idx + c]).abs() <= 1.0 / 255.0);
    }
    let (ur, ug, ub) = apply_halation_uniform_px(0.90, 0.88, 0.85, 85.0, 82.0);
    assert!(ur > ug && ug > ub);

    let (_tmp, service) = setup_service();
    let media_dir = TempDir::new().unwrap();
    let p_path = media_dir.path().join("neon_sign.png");
    RgbImage::from_pixel(16, 16, Rgb([240, 240, 240]))
        .save(&p_path)
        .unwrap();
    let imported = service
        .import_folder(&media_dir.path().to_string_lossy())
        .unwrap();
    let pid = &imported.photos[0].id;
    let updated = service.update_photo_edits(pid, hal_edits.clone()).unwrap();
    assert_eq!(updated.edits.halation_amount, 85.0);
    assert_eq!(updated.edits.halation_threshold, 82.0);
    assert_eq!(updated.edits.halation_spread, 50.0);
    let reloaded = service.list_photos(None).unwrap();
    assert_eq!(reloaded[0].edits.halation_amount, 85.0);
}

#[test]
fn test_d18_ac2_shift_capture_time_batch_leap_year_midnight_and_exif_export() {
    // 1. Pure Howard Hinnant civil-date calendar arithmetic: leap year, non-leap, midnight, EXIF format.
    assert_eq!(
        shift_timestamp_by_seconds("2024-02-28T23:30:00Z", 3600).as_deref(),
        Some("2024-02-29T00:30:00Z")
    );
    assert_eq!(
        shift_timestamp_by_seconds("2023-02-28T23:30:00Z", 3600).as_deref(),
        Some("2023-03-01T00:30:00Z")
    );
    assert_eq!(
        shift_timestamp_by_seconds("2024-03-01T00:15:00Z", -3600).as_deref(),
        Some("2024-02-29T23:15:00Z")
    );
    assert_eq!(
        shift_timestamp_by_seconds("2024:12:31 23:59:30", 60).as_deref(),
        Some("2025:01:01 00:00:30")
    );
    assert_eq!(
        parse_timestamp_epoch_seconds("2024-02-28T23:30:00+02:00"),
        parse_timestamp_epoch_seconds("2024-02-28T21:30:00Z")
    );

    // 2. Atomic DB batch shift + non-destructive EXIF DateTimeOriginal embedding on JPEG export.
    let tmp = TempDir::new().unwrap();
    let db_path = tmp.path().join("catalog.db");
    let cache_dir = tmp.path().join("cache");
    let media_dir = TempDir::new().unwrap();
    let out_dir = TempDir::new().unwrap();

    let p1_path = media_dir.path().join("leap_a.png");
    let p2_path = media_dir.path().join("leap_b.png");
    RgbImage::from_pixel(16, 16, Rgb([100, 120, 140]))
        .save(&p1_path)
        .unwrap();
    RgbImage::from_pixel(16, 16, Rgb([140, 120, 100]))
        .save(&p2_path)
        .unwrap();
    let p1_hash = sha256_file(&p1_path);

    let db = CatalogDb::open(&db_path).unwrap();
    let make_rec = |id: &str, path: &Path, name: &str, cap: &str| PhotoRecord {
        id: id.to_string(),
        file_path: path.to_string_lossy().to_string(),
        file_name: name.to_string(),
        folder_path: media_dir.path().to_string_lossy().to_string(),
        width: 16,
        height: 16,
        file_size: fs::metadata(path).unwrap().len(),
        format: "png".to_string(),
        captured_at: Some(cap.to_string()),
        imported_at: "2024-03-01T12:00:00Z".to_string(),
        rating: 0,
        flag: Flag::None,
        color_label: ColorLabel::None,
        exif: ExifData::default(),
        edits: EditSettings::default(),
        is_virtual_copy: false,
        parent_photo_id: None,
        copy_name: None,
        keywords: Vec::new(),
        iptc: None,
        stack_id: None,
        stack_order: 0,
    };
    db.insert_photos_batch(&[
        make_rec("dt-1", &p1_path, "leap_a.png", "2024-02-28T22:45:00Z"),
        make_rec("dt-2", &p2_path, "leap_b.png", "2024-02-28T23:15:00Z"),
    ])
    .unwrap();
    drop(db);

    let service = CatalogService::new(db_path, cache_dir).unwrap();
    let res: ShiftCaptureTimeResult = service
        .shift_capture_time_batch(ShiftCaptureTimeInput {
            photo_ids: vec!["dt-1".to_string(), "dt-2".to_string()],
            offset_seconds: 7200, // +2 hours crosses midnight into leap day 2024-02-29
        })
        .unwrap();
    assert_eq!(res.updated_count, 2);
    assert_eq!(
        res.photos[0].captured_at.as_deref(),
        Some("2024-02-29T00:45:00Z")
    );
    assert_eq!(
        res.photos[1].captured_at.as_deref(),
        Some("2024-02-29T01:15:00Z")
    );

    let export_jpg = out_dir.path().join("shifted_export.jpg");
    service
        .export_photo(
            "dt-1",
            ExportOptions {
                format: ExportFormat::Jpeg,
                quality: 90,
                output_path: export_jpg.to_string_lossy().to_string(),
                max_edge: None,
                watermark: None,
                include_exif: true,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .unwrap();
    let (_, exported_captured_at) = extract_exif(&export_jpg);
    assert_eq!(
        exported_captured_at.as_deref(),
        Some("2024-02-29T00:45:00Z")
    );
    assert_eq!(sha256_file(&p1_path), p1_hash);
}

#[test]
fn test_d18_ac3_photo_stacks_sqlite_v6_unstack_and_auto_stack_burst() {
    assert_eq!(CURRENT_SCHEMA_VERSION, 6);
    let tmp = TempDir::new().unwrap();
    let db_path = tmp.path().join("catalog.db");
    let cache_dir = tmp.path().join("cache");

    let db = CatalogDb::open(&db_path).unwrap();
    assert_eq!(db.schema_version().unwrap(), 6);

    let make_rec = |id: &str, cap: &str| PhotoRecord {
        id: id.to_string(),
        file_path: format!("C:/burst/{id}.jpg"),
        file_name: format!("{id}.jpg"),
        folder_path: "C:/burst".to_string(),
        width: 4000,
        height: 3000,
        file_size: 4_000_000,
        format: "jpeg".to_string(),
        captured_at: Some(cap.to_string()),
        imported_at: "2026-07-01T12:00:00Z".to_string(),
        rating: 0,
        flag: Flag::None,
        color_label: ColorLabel::None,
        exif: ExifData::default(),
        edits: EditSettings::default(),
        is_virtual_copy: false,
        parent_photo_id: None,
        copy_name: None,
        keywords: Vec::new(),
        iptc: None,
        stack_id: None,
        stack_order: 0,
    };
    db.insert_photos_batch(&[
        // Burst A: 3 frames within <= 3 s (00, 01, 04)
        make_rec("b-a1", "2026-07-01T10:00:00Z"),
        make_rec("b-a2", "2026-07-01T10:00:01Z"),
        make_rec("b-a3", "2026-07-01T10:00:04Z"),
        // Singleton: 20 s later
        make_rec("solo-1", "2026-07-01T10:00:24Z"),
        // Burst B: 2 frames within 2 s
        make_rec("b-b1", "2026-07-01T10:05:00Z"),
        make_rec("b-b2", "2026-07-01T10:05:02Z"),
    ])
    .unwrap();
    drop(db);

    let service = CatalogService::new(db_path.clone(), cache_dir.clone()).unwrap();

    // 1. Auto-stack by capture burst (default 3 s) creates 2 stacks totaling 5 photos, leaves solo-1 unstacked.
    let auto_res: AutoStackResult = service.auto_stack_by_capture_time(None).unwrap();
    assert_eq!(auto_res.stacks_created, 2);
    assert_eq!(auto_res.photos_stacked, 5);
    assert_eq!(auto_res.photos.len(), 5);

    let all_after_auto = service.list_photos(None).unwrap();
    let solo = all_after_auto.iter().find(|p| p.id == "solo-1").unwrap();
    assert_eq!(solo.stack_id, None);
    assert_eq!(solo.stack_order, 0);

    let ba1 = all_after_auto.iter().find(|p| p.id == "b-a1").unwrap();
    let ba2 = all_after_auto.iter().find(|p| p.id == "b-a2").unwrap();
    let ba3 = all_after_auto.iter().find(|p| p.id == "b-a3").unwrap();
    assert!(ba1.stack_id.is_some());
    assert_eq!(ba1.stack_id, ba2.stack_id);
    assert_eq!(ba2.stack_id, ba3.stack_id);
    assert_eq!(
        (ba1.stack_order, ba2.stack_order, ba3.stack_order),
        (0, 1, 2)
    );

    // 2. Promote b-a3 to hero (stack_order = 0) via stack_photos([b-a3, b-a1, b-a2]).
    let promoted: StackOperationResult = service
        .stack_photos(vec![
            "b-a3".to_string(),
            "b-a1".to_string(),
            "b-a2".to_string(),
        ])
        .unwrap();
    assert_eq!(promoted.count, 3);
    assert_eq!(promoted.photos[0].id, "b-a3");
    assert_eq!(promoted.photos[0].stack_order, 0);
    assert_eq!(promoted.photos[1].stack_order, 1);
    assert_eq!(promoted.photos[2].stack_order, 2);

    // 3. Unstack clears stack_id = None, stack_order = 0 and persists across CatalogService reopen.
    let unstacked = service.unstack_photos(&promoted.stack_id).unwrap();
    assert_eq!(unstacked.count, 3);
    assert!(unstacked
        .photos
        .iter()
        .all(|p| p.stack_id.is_none() && p.stack_order == 0));

    let reopened = CatalogService::new(db_path, cache_dir).unwrap();
    let persisted = reopened.list_photos(None).unwrap();
    for id in ["b-a1", "b-a2", "b-a3"] {
        let p = persisted.iter().find(|x| x.id == id).unwrap();
        assert_eq!(p.stack_id, None);
        assert_eq!(p.stack_order, 0);
    }
    let bb1 = persisted.iter().find(|x| x.id == "b-b1").unwrap();
    let bb2 = persisted.iter().find(|x| x.id == "b-b2").unwrap();
    assert!(bb1.stack_id.is_some() && bb1.stack_id == bb2.stack_id);
}

#[test]
fn test_v0281_desktop_asset_protocol_and_fast_cache_contract() {
    use darkknight_lib::imaging::normalize_path;

    let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));

    // 1. Cargo.toml must enable `protocol-asset` on `tauri` and match Cargo package version
    let cargo_toml =
        fs::read_to_string(manifest_dir.join("Cargo.toml")).expect("read src-tauri/Cargo.toml");
    let expected_version_line = format!("version = \"{}\"", env!("CARGO_PKG_VERSION"));
    assert!(
        cargo_toml.contains(&expected_version_line),
        "Cargo.toml package version must match {}",
        env!("CARGO_PKG_VERSION")
    );
    let tauri_dep_line = cargo_toml
        .lines()
        .find(|line| {
            let trimmed = line.trim();
            trimmed.starts_with("tauri ") || trimmed.starts_with("tauri=")
        })
        .expect("Cargo.toml must declare tauri dependency");
    assert!(
        tauri_dep_line.contains("protocol-asset"),
        "tauri dependency must enable 'protocol-asset' feature, got: {tauri_dep_line}"
    );

    // 2. tauri.conf.json must enable assetProtocol and allow Windows WebView2 http://asset.localhost in CSP
    let conf_raw = fs::read_to_string(manifest_dir.join("tauri.conf.json"))
        .expect("read src-tauri/tauri.conf.json");
    let conf: serde_json::Value =
        serde_json::from_str(&conf_raw).expect("parse src-tauri/tauri.conf.json");
    assert_eq!(conf["version"].as_str(), Some(env!("CARGO_PKG_VERSION")));
    assert_eq!(
        conf["app"]["security"]["assetProtocol"]["enable"].as_bool(),
        Some(true),
        "assetProtocol.enable must be true"
    );

    let csp = conf["app"]["security"]["csp"]
        .as_str()
        .expect("app.security.csp must be a string");
    let find_directive = |name: &str| -> String {
        csp.split(';')
            .map(str::trim)
            .find(|d| d.starts_with(name))
            .unwrap_or_else(|| panic!("CSP missing directive '{name}': {csp}"))
            .to_string()
    };
    let img_src = find_directive("img-src");
    for token in [
        "asset:",
        "http://asset.localhost",
        "https://asset.localhost",
    ] {
        assert!(
            img_src.split_whitespace().any(|t| t == token),
            "CSP img-src must allow '{token}', got: {img_src}"
        );
    }
    let connect_src = find_directive("connect-src");
    for token in ["http://asset.localhost", "https://asset.localhost"] {
        assert!(
            connect_src.split_whitespace().any(|t| t == token),
            "CSP connect-src must allow '{token}', got: {connect_src}"
        );
    }

    // 3. Exercise the actual desktop IPC fast paths (`get_photo_thumbnail_fast` & `get_photo_preview_fast`)
    let (_tmp, service) = setup_service();
    let media_dir = TempDir::new().unwrap();
    let src_path = media_dir.path().join("desktop_asset_fast.jpg");
    DynamicImage::ImageRgb8(create_colorful_rgb_image(1200, 800))
        .save(&src_path)
        .unwrap();

    let imported = service
        .import_folder(media_dir.path().to_str().unwrap())
        .expect("import_folder must succeed");
    assert_eq!(imported.photos.len(), 1);
    let photo_id = &imported.photos[0].id;
    let normalized_cache_dir = normalize_path(service.cache_dir());

    for (label, resp) in [
        (
            "thumbnail cold",
            service.get_photo_thumbnail_fast(photo_id).unwrap(),
        ),
        (
            "thumbnail warm",
            service.get_photo_thumbnail_fast(photo_id).unwrap(),
        ),
        (
            "preview cold",
            service.get_photo_preview_fast(photo_id).unwrap(),
        ),
        (
            "preview warm",
            service.get_photo_preview_fast(photo_id).unwrap(),
        ),
    ] {
        assert!(
            resp.data_url.is_empty(),
            "{label}: fast path should omit inline Base64 data_url when cache_path succeeds"
        );
        let cache_path_str = resp
            .cache_path
            .as_deref()
            .unwrap_or_else(|| panic!("{label}: cache_path must be Some(...)"));
        let cache_path = Path::new(cache_path_str);
        assert!(
            cache_path.starts_with(Path::new(&normalized_cache_dir)),
            "{label}: cache_path '{}' must reside inside cache_dir '{}'",
            cache_path_str,
            normalized_cache_dir
        );
        assert!(
            cache_path.is_file(),
            "{label}: cache_path '{}' must exist on disk",
            cache_path_str
        );
        let decoded = image::open(cache_path)
            .unwrap_or_else(|e| panic!("{label}: cached image must decode cleanly: {e}"));
        assert_eq!(decoded.width(), resp.width);
        assert_eq!(decoded.height(), resp.height);
    }
}

#[test]
fn test_v0281_cr3_prvw_8byte_header_extraction() {
    use darkknight_lib::imaging::{extract_cr3_preview_jpeg_from_path, CANON_PRVW_UUID};

    let wrap_box = |kind: &[u8; 4], payload: &[u8]| -> Vec<u8> {
        let mut out = Vec::with_capacity(8 + payload.len());
        out.extend_from_slice(&((8 + payload.len()) as u32).to_be_bytes());
        out.extend_from_slice(kind);
        out.extend_from_slice(payload);
        out
    };

    let preview_img = create_colorful_rgb_image(320, 200);
    let preview_jpeg = encode_test_jpeg(&preview_img, 88);
    let tmp = TempDir::new().unwrap();

    // Case 1 & 2: Real Canon EOS R50 `.CR3` 8-byte header inside `CANON_PRVW_UUID` before `PRVW` box
    // (including both `size32 == 1` extended-size trap and `size32 == 0` EOF-box trap),
    // plus decoy `0xFF 0xD8 0x00 0x01` in PRVW header and decoy trailing `0xFF 0xD9`.
    let canon_prefixes: [(&str, [u8; 8]); 2] = [
        ("r50_prefix_size1.CR3", [0, 0, 0, 1, 0, 0, 0, 0]),
        ("r50_prefix_size0.CR3", [0, 0, 0, 0, 0, 0, 0, 1]),
    ];

    for (file_name, prefix8) in canon_prefixes {
        let mut prvw_payload = Vec::with_capacity(16 + preview_jpeg.len() + 8);
        prvw_payload.extend_from_slice(&[
            0x00, 0x00, 0x00, 0x00, 0xFF, 0xD8, 0x00, 0x01, 0x01, 0x40, 0x00, 0xC8, 0x00, 0x00,
            0x00, 0x00,
        ]);
        prvw_payload.extend_from_slice(&preview_jpeg);
        prvw_payload.extend_from_slice(&[0x00, 0x11, 0x22, 0xFF, 0xD9, 0x33]);

        let mut uuid_payload = Vec::new();
        uuid_payload.extend_from_slice(&CANON_PRVW_UUID);
        uuid_payload.extend_from_slice(&prefix8);
        uuid_payload.extend_from_slice(&wrap_box(b"PRVW", &prvw_payload));

        let mut cr3 = wrap_box(b"ftyp", b"crx \x00\x00\x00\x01crx isom");
        cr3.extend_from_slice(&wrap_box(b"uuid", &uuid_payload));

        let cr3_path = tmp.path().join(file_name);
        fs::write(&cr3_path, &cr3).unwrap();

        let extracted = extract_cr3_preview_jpeg_from_path(&cr3_path)
            .unwrap_or_else(|| panic!("{file_name}: must extract PRVW JPEG with 8-byte prefix"));
        assert_eq!(
            extracted, preview_jpeg,
            "{file_name}: extracted JPEG bytes must match exact marker-delimited preview JPEG"
        );
        let decoded = image::load_from_memory(&extracted)
            .unwrap_or_else(|e| panic!("{file_name}: extracted JPEG must decode cleanly: {e}"));
        assert_eq!((decoded.width(), decoded.height()), (320, 200));
    }

    // Case 3: Fallback marker-aware `find_embedded_jpeg` directly inside `CANON_PRVW_UUID`
    // when neither offset +0 nor +8 yields a valid `PRVW` child box.
    let mut raw_uuid_payload = Vec::new();
    raw_uuid_payload.extend_from_slice(&CANON_PRVW_UUID);
    raw_uuid_payload.extend_from_slice(&[
        0xDE, 0xAD, 0xBE, 0xEF, 0xFF, 0xD8, 0x00, 0x02, 0x12, 0x34, 0x56, 0x78,
    ]);
    raw_uuid_payload.extend_from_slice(&preview_jpeg);
    raw_uuid_payload.extend_from_slice(&[0xAA, 0xBB, 0xFF, 0xD9, 0xCC]);

    let mut fallback_cr3 = wrap_box(b"ftyp", b"crx \x00\x00\x00\x01crx isom");
    fallback_cr3.extend_from_slice(&wrap_box(b"uuid", &raw_uuid_payload));
    let fallback_path = tmp.path().join("r50_fallback_raw_uuid.CR3");
    fs::write(&fallback_path, &fallback_cr3).unwrap();

    let fallback_extracted = extract_cr3_preview_jpeg_from_path(&fallback_path)
        .expect("fallback marker-aware scan must extract embedded JPEG from CANON_PRVW_UUID");
    assert_eq!(fallback_extracted, preview_jpeg);
}
