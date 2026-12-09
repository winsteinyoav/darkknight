use std::fs;

use image::{DynamicImage, Rgb, RgbImage};
use tempfile::TempDir;

use darkknight_lib::imaging::{
    apply_color_grading_3way, apply_edits_to_image, apply_frame_border_u16, apply_frame_border_u8,
    apply_lens_color_px, apply_output_sharpening_rgb16, apply_output_sharpening_rgb8,
    apply_split_toning, apply_watermark_in_place, border_mat_rgb, compute_border_padding,
    format_exif_mat_caption, format_export_filename, output_sharpen_gain, render_contact_sheet_rgb,
    warp_lens_uv,
};
use darkknight_lib::models::{
    BatchExportOptions, ContactSheetGrid, ContactSheetOptions, ContactSheetPaper,
    ContactSheetResult, ContactSheetTheme, EditSettings, ExifData, ExportBorderOptions,
    ExportBorderStyle, ExportColorSpace, ExportFormat, ExportOptions, ExportWatermark,
    OutputSharpenAmount, OutputSharpenTarget, OutputSharpeningOptions, WatermarkPosition,
};

use crate::common::{average_luminance, create_colorful_rgb_image, setup_service, sha256_file};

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

    // Fixture 2: flat magenta fabric (x < 77), dark silhouette (77..=78), 1px backlit magenta
    // fringe (x == 79), bright sky (80..=81), and clean green foliage (x >= 82).
    let mut fringe_img = RgbImage::new(160, 160);
    for y in 0..160 {
        for x in 0..160 {
            let px = if x < 77 {
                Rgb([220, 40, 220])
            } else if x < 79 {
                Rgb([15, 15, 15])
            } else if x == 79 {
                Rgb([220, 40, 220])
            } else if x < 82 {
                Rgb([245, 245, 245])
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
fn test_v048_zero_8bit_quantization_16bit_raw_and_dithered_export() {
    use base64::Engine as _;
    use darkknight_lib::imaging::{apply_edits_to_dynamic_image_u16, rgb16_to_rgb8_dithered};
    use darkknight_lib::models::{MaskAdjustments, MaskAlphaMap, MaskLayer, MaskType};
    use darkknight_lib::raw::demosaic::demosaic_bayer_with_matrix_rgb16;
    use std::collections::HashSet;

    // 1. 16-bit Bayer RAW demosaic preserves > 500 distinct 16-bit tonal levels (zero 8-bit truncation)
    let (bw, bh) = (512usize, 16usize);
    let mut bayer = vec![0.0f32; bw * bh];
    for y in 0..bh {
        for x in 0..bw {
            // Smooth 14-bit ramp from black level (256) to near-white (14000)
            let t = x as f32 / (bw - 1) as f32;
            bayer[y * bw + x] = 256.0 + t * 13_744.0;
        }
    }
    let identity_mat = [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]];
    let demosaiced = demosaic_bayer_with_matrix_rgb16(
        &bayer,
        bw,
        bh,
        None,
        [256.0; 4],
        [16383.0; 4],
        [1.0; 4],
        identity_mat,
    )
    .expect("16-bit Bayer demosaic must succeed");
    let mut unique_bayer_u16 = HashSet::new();
    for x in 4..(bw - 4) {
        unique_bayer_u16.insert(demosaiced.get_pixel(x as u32, 8).0[1]);
    }
    assert!(
        unique_bayer_u16.len() > 400,
        "16-bit RAW demosaic must preserve > 400 distinct u16 tonal levels (got {})",
        unique_bayer_u16.len()
    );

    // 2. End-to-end 16-bit PNG -> HDR16 edit (with AlphaMap mask + stable pre-mask alpha) -> TIFF16 + PNG/JPEG
    let (_tmp, service) = setup_service();
    let media_dir = TempDir::new().unwrap();
    let out_dir = TempDir::new().unwrap();

    let mut ramp16 = image::ImageBuffer::<Rgb<u16>, Vec<u16>>::new(512, 32);
    for y in 0..32u32 {
        for x in 0..512u32 {
            // Narrow midtone ramp spanning ~1/8 of the tonal range (would have only ~32 levels in 8-bit!)
            let v = (16_384u32 + x * 16) as u16;
            ramp16.put_pixel(x, y, Rgb([v, v, v]));
        }
    }
    let src_16 = media_dir.path().join("ramp16.png");
    DynamicImage::ImageRgb16(ramp16.clone())
        .save(&src_16)
        .unwrap();
    let src_hash = sha256_file(&src_16);

    let photo = service
        .import_folder(media_dir.path().to_str().unwrap())
        .unwrap()
        .photos
        .remove(0);

    // Build a left-half AlphaMap mask (16x8) + exposure boost
    let mut alpha_bytes = vec![0u8; 16 * 8];
    for y in 0..8 {
        for x in 0..8 {
            alpha_bytes[y * 16 + x] = 255;
        }
    }
    let alpha_b64 = base64::engine::general_purpose::STANDARD.encode(&alpha_bytes);
    let mask = MaskLayer {
        id: "m-hdr16".to_string(),
        name: "Auto Subject".to_string(),
        mask_type: MaskType::AlphaMap,
        enabled: true,
        inverted: false,
        alpha_map: Some(MaskAlphaMap {
            width: 16,
            height: 8,
            data: alpha_b64,
        }),
        adjustments: MaskAdjustments {
            exposure: 0.75,
            ..Default::default()
        },
        ..Default::default()
    };

    let edits = EditSettings {
        exposure: 0.25,
        masks: vec![mask],
        ..Default::default()
    };
    service
        .update_photo_edits(&photo.id, edits.clone())
        .unwrap();

    // Direct HDR16 check: left half boosted by AlphaMap mask relative to unmasked baseline,
    // and right half matches unmasked baseline exactly
    let base_edits = EditSettings {
        exposure: 0.25,
        ..Default::default()
    };
    let (base_buf, _, _) =
        apply_edits_to_dynamic_image_u16(DynamicImage::ImageRgb16(ramp16.clone()), &base_edits);
    let (hdr_buf, hw, hh) =
        apply_edits_to_dynamic_image_u16(DynamicImage::ImageRgb16(ramp16), &edits);
    assert_eq!((hw, hh), (512, 32));
    let left_base = base_buf[(16 * 512 + 32) * 3];
    let left_masked = hdr_buf[(16 * 512 + 32) * 3];
    let right_base = base_buf[(16 * 512 + 480) * 3];
    let right_masked = hdr_buf[(16 * 512 + 480) * 3];
    assert!(
        left_masked > left_base + 3000,
        "Left-half AlphaMap +0.75 EV boost ({left_masked}) must strongly exceed unmasked baseline ({left_base})"
    );
    assert_eq!(
        right_masked, right_base,
        "Unmasked right half ({right_masked}) must equal baseline ({right_base}) exactly"
    );

    // Export TIFF16 and confirm > 256 unique u16 values survive end-to-end
    let tiff_out = out_dir.path().join("ramp16_out.tiff");
    service
        .export_photo(
            &photo.id,
            ExportOptions {
                format: ExportFormat::Tiff16,
                quality: 100,
                output_path: tiff_out.to_string_lossy().to_string(),
                max_edge: None,
                watermark: None,
                include_exif: false,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .expect("TIFF16 export must succeed");
    let decoded_tiff16 = image::open(&tiff_out).unwrap().to_rgb16();
    let mut unique_tiff16 = HashSet::new();
    for x in 0..512u32 {
        unique_tiff16.insert(decoded_tiff16.get_pixel(x, 16).0[0]);
    }
    assert!(
        unique_tiff16.len() > 260,
        "16-bit TIFF export must preserve > 260 distinct u16 tonal levels (got {})",
        unique_tiff16.len()
    );

    // Export JPEG & PNG from the 16-bit source (routed via HDR16 -> TPDF dither at final encode)
    let jpg_out = out_dir.path().join("ramp16_dithered.jpg");
    let jpg_res = service
        .export_photo(
            &photo.id,
            ExportOptions {
                format: ExportFormat::Jpeg,
                quality: 95,
                output_path: jpg_out.to_string_lossy().to_string(),
                max_edge: None,
                watermark: None,
                include_exif: false,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .expect("16-bit source JPEG export must succeed");
    assert_eq!((jpg_res.width, jpg_res.height), (512, 32));
    assert_eq!(sha256_file(&src_16), src_hash);

    // 3. TPDF dither exact endpoint & sub-LSB accuracy verification
    let mut dither_in = vec![0u16; 64 * 64 * 3];
    // Pixel (0,0) = exact black 0, Pixel (1,0) = exact white 65535, rest = 128.5 LSB (33024)
    let half_lsb: u16 = ((128.5f32 / 255.0) * 65535.0).round() as u16;
    for px in dither_in.chunks_exact_mut(3) {
        px.copy_from_slice(&[half_lsb, half_lsb, half_lsb]);
    }
    dither_in[0..3].copy_from_slice(&[0, 0, 0]);
    dither_in[3..6].copy_from_slice(&[65535, 65535, 65535]);

    let dithered = rgb16_to_rgb8_dithered(&dither_in, 64, 64);
    assert_eq!(
        dithered.get_pixel(0, 0).0,
        [0, 0, 0],
        "Exact black preserved"
    );
    assert_eq!(
        dithered.get_pixel(1, 0).0,
        [255, 255, 255],
        "Exact white preserved"
    );
    let mut c128 = 0usize;
    let mut c129 = 0usize;
    for y in 1..64u32 {
        for x in 0..64u32 {
            let v = dithered.get_pixel(x, y).0[0];
            assert!(
                v == 128 || v == 129,
                "TPDF dither around 128.5 LSB must stay within [128, 129], got {v}"
            );
            if v == 128 {
                c128 += 1;
            } else {
                c129 += 1;
            }
        }
    }
    let total = (c128 + c129) as f32;
    let mean = (c128 as f32 * 128.0 + c129 as f32 * 129.0) / total;
    assert!(
        (mean - 128.5).abs() < 0.08,
        "TPDF dithered mean ({mean:.3}) must accurately reproduce 128.5 sub-LSB tone"
    );
}

#[test]
fn test_v049_hdr16_spot_removal_parity_and_avif_export() {
    use darkknight_lib::imaging::apply_edits_to_dynamic_image_u16;
    use darkknight_lib::models::{SpotMode, SpotRemoval};

    let (_tmp, service) = setup_service();
    let media_dir = TempDir::new().unwrap();
    let out_dir = TempDir::new().unwrap();

    // Create a 16-bit uniform sky (rgb16 = 45000) with a dark sensor dust blotch at center (0.5, 0.5)
    let mut img16 = image::ImageBuffer::<Rgb<u16>, Vec<u16>>::from_pixel(
        128,
        128,
        Rgb([45_000, 46_000, 48_000]),
    );
    for y in 58..70u32 {
        for x in 58..70u32 {
            img16.put_pixel(x, y, Rgb([4_000, 4_000, 4_000]));
        }
    }
    let src_path = media_dir.path().join("sensor_dust_16bit.png");
    DynamicImage::ImageRgb16(img16.clone())
        .save(&src_path)
        .unwrap();
    let src_hash = sha256_file(&src_path);

    let photo = service
        .import_folder(media_dir.path().to_str().unwrap())
        .unwrap()
        .photos
        .remove(0);

    let spot = SpotRemoval {
        id: "dust-1".to_string(),
        mode: SpotMode::Heal,
        target_x: 0.5,
        target_y: 0.5,
        source_x: 0.2,
        source_y: 0.2,
        radius: 0.08,
        feather: 25.0,
        opacity: 100.0,
        ..Default::default()
    };
    let edits = EditSettings {
        spots: vec![spot],
        ..Default::default()
    };
    service
        .update_photo_edits(&photo.id, edits.clone())
        .unwrap();

    // 1. Direct HDR16 pipeline removes the dust blotch completely
    let (hdr_out, w, h) = apply_edits_to_dynamic_image_u16(DynamicImage::ImageRgb16(img16), &edits);
    assert_eq!((w, h), (128, 128));
    let center_r = hdr_out[(64 * 128 + 64) * 3];
    assert!(
        center_r > 40_000,
        "HDR16 Spot Heal must remove dark dust blotch (expected > 40000, got {center_r})"
    );

    // 2. TIFF16 export preserves the spot heal
    let tiff_out = out_dir.path().join("healed_16bit.tif");
    service
        .export_photo(
            &photo.id,
            ExportOptions {
                format: ExportFormat::Tiff16,
                quality: 100,
                output_path: tiff_out.to_string_lossy().to_string(),
                max_edge: None,
                watermark: None,
                include_exif: false,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .expect("TIFF16 spot export must succeed");
    let decoded_tif = image::open(&tiff_out).unwrap().to_rgb16();
    assert!(
        decoded_tif.get_pixel(64, 64).0[0] > 40_000,
        "Exported TIFF16 must reflect healed spot"
    );

    // 3. Pure-Rust AVIF export from 16-bit source emits valid ISO BMFF ftyp/avif container
    let avif_out = out_dir.path().join("healed.avif");
    let avif_res = service
        .export_photo(
            &photo.id,
            ExportOptions {
                format: ExportFormat::Avif,
                quality: 80,
                output_path: avif_out.to_string_lossy().to_string(),
                max_edge: None,
                watermark: None,
                include_exif: false,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .expect("AVIF export must succeed");
    assert_eq!(avif_res.format, ExportFormat::Avif);
    assert_eq!((avif_res.width, avif_res.height), (128, 128));
    assert!(avif_res.file_size > 100);
    let avif_bytes = fs::read(&avif_out).unwrap();
    assert_eq!(
        &avif_bytes[4..8],
        b"ftyp",
        "AVIF must start with ISO BMFF ftyp box"
    );
    assert!(
        avif_bytes[8..32].windows(4).any(|w| w == b"avif"),
        "AVIF ftyp box must declare avif brand"
    );
    assert_eq!(sha256_file(&src_path), src_hash);
}

#[test]
fn test_v051_patchmatch_remove_redeye_peteye_and_heif_ispe() {
    use darkknight_lib::imaging::heif_native::{is_heif_extension, parse_heif_ispe_dimensions};
    use darkknight_lib::imaging::is_supported_extension;
    use darkknight_lib::imaging::retouch::{
        apply_content_aware_fill_f32, apply_peteye_f32, apply_redeye_f32,
    };
    use darkknight_lib::models::{SpotMode, SpotRemoval};

    // 1. Deterministic PatchMatch Content-Aware Fill in f32 removes dark blotch cleanly
    let (w, h) = (96usize, 96usize);
    let mut buf = vec![0.0_f32; w * h * 3];
    for y in 0..h {
        for x in 0..w {
            let o = (y * w + x) * 3;
            buf[o] = 0.70;
            buf[o + 1] = 0.78;
            buf[o + 2] = 0.88;
        }
    }
    for y in 42..=54 {
        for x in 42..=54 {
            let o = (y * w + x) * 3;
            buf[o] = 0.04;
            buf[o + 1] = 0.04;
            buf[o + 2] = 0.05;
        }
    }
    let rm_spot = SpotRemoval {
        id: "rm".to_string(),
        mode: SpotMode::Remove,
        target_x: 0.5,
        target_y: 0.5,
        radius: 0.10,
        feather: 20.0,
        opacity: 100.0,
        seed: Some(42),
        ..Default::default()
    };
    let mut run2 = buf.clone();
    apply_content_aware_fill_f32(&mut buf, w, h, &rm_spot);
    apply_content_aware_fill_f32(&mut run2, w, h, &rm_spot);
    assert_eq!(
        buf, run2,
        "PatchMatch fill must be deterministic for same seed"
    );
    assert!(
        buf[(48 * w + 48) * 3] > 0.58,
        "PatchMatch fill must replace dark center with surrounding sky"
    );

    // 2. Red-Eye preserves white catchlight while neutralizing red pupil
    let mut eye = vec![0.0_f32; 64 * 64 * 3];
    for px in eye.chunks_exact_mut(3) {
        px.copy_from_slice(&[0.88, 0.14, 0.12]);
    }
    let catch = (30 * 64 + 30) * 3;
    eye[catch..catch + 3].copy_from_slice(&[0.97, 0.97, 0.97]);
    apply_redeye_f32(
        &mut eye,
        64,
        64,
        &SpotRemoval {
            mode: SpotMode::Redeye,
            target_x: 0.5,
            target_y: 0.5,
            radius: 0.12,
            feather: 10.0,
            opacity: 100.0,
            ..Default::default()
        },
    );
    assert!(eye[(32 * 64 + 32) * 3] < 0.25);
    assert!((eye[catch] - 0.97).abs() < 1e-5);

    // 3. Pet-Eye suppresses bright tapetum glare
    let mut pet = vec![0.0_f32; 64 * 64 * 3];
    for px in pet.chunks_exact_mut(3) {
        px.copy_from_slice(&[0.70, 0.95, 0.35]);
    }
    apply_peteye_f32(
        &mut pet,
        64,
        64,
        &SpotRemoval {
            mode: SpotMode::Peteye,
            target_x: 0.5,
            target_y: 0.5,
            radius: 0.14,
            feather: 15.0,
            opacity: 100.0,
            eye_catchlight: Some(true),
            ..Default::default()
        },
    );
    assert!(pet[(32 * 64 + 32) * 3 + 1] < 0.20);

    // 4. HEIC / HEIF / .HIF extensions & pure-Rust ISOBMFF `ispe` dimension parser
    assert!(
        is_heif_extension("heic") && is_heif_extension("HIF") && is_supported_extension("heic")
    );
    let mut synth_heif = Vec::new();
    synth_heif.extend_from_slice(&24u32.to_be_bytes());
    synth_heif.extend_from_slice(b"ftypheic");
    synth_heif.extend_from_slice(&[0u8; 12]);
    synth_heif.extend_from_slice(&20u32.to_be_bytes());
    synth_heif.extend_from_slice(b"ispe");
    synth_heif.extend_from_slice(&0u32.to_be_bytes());
    synth_heif.extend_from_slice(&6000u32.to_be_bytes());
    synth_heif.extend_from_slice(&4000u32.to_be_bytes());
    assert_eq!(parse_heif_ispe_dimensions(&synth_heif), Some((6000, 4000)));
}

#[test]
fn test_v052_linear_rec2020_tiff32f_ultrahdr_and_hdr_avif_10bit() {
    use darkknight_lib::imaging::hdr_export::{
        linear_rec2020_to_srgb, linear_srgb_to_rec2020, linear_to_pq, render_linear_rec2020_hdr_f32,
    };

    // 1. Linear sRGB <-> Rec.2020 matrix round-trip identity within 1e-5
    let rec = linear_srgb_to_rec2020(0.85, 0.42, 0.19);
    let back = linear_rec2020_to_srgb(rec[0], rec[1], rec[2]);
    assert!((back[0] - 0.85).abs() < 1e-4);
    assert!((back[1] - 0.42).abs() < 1e-4);
    assert!((back[2] - 0.19).abs() < 1e-4);

    // 2. SMPTE ST 2084 PQ monotonicity: 0 -> 0, 1.0 (203 nits) ~ 0.58, 4.0 (812 nits) > 0.70
    assert_eq!(linear_to_pq(0.0), 0.0);
    let pq_sdr_white = linear_to_pq(1.0);
    let pq_hdr_peak = linear_to_pq(4.0);
    assert!(
        pq_sdr_white > 0.54 && pq_sdr_white < 0.62,
        "PQ(203 nits)={pq_sdr_white}"
    );
    assert!(
        pq_hdr_peak > pq_sdr_white + 0.10,
        "PQ(812 nits)={pq_hdr_peak}"
    );

    // 3. End-to-end exports for TIFF 32-bit Float, Ultra HDR Gain-Map JPEG, and 10-bit HDR AVIF
    let (_tmp, service) = setup_service();
    let media_dir = TempDir::new().unwrap();
    let out_dir = TempDir::new().unwrap();

    let mut hdr_src = image::ImageBuffer::<Rgb<u16>, Vec<u16>>::new(64, 48);
    for y in 0..48u32 {
        for x in 0..64u32 {
            // Left half midtone, right half bright specular highlight
            let v = if x < 32 { 22_000u16 } else { 64_000u16 };
            hdr_src.put_pixel(
                x,
                y,
                Rgb([v, (v as f32 * 0.96) as u16, (v as f32 * 0.90) as u16]),
            );
        }
    }
    let src_path = media_dir.path().join("hdr_sunset_16bit.png");
    DynamicImage::ImageRgb16(hdr_src.clone())
        .save(&src_path)
        .unwrap();
    let src_hash = sha256_file(&src_path);

    let photo = service
        .import_folder(media_dir.path().to_str().unwrap())
        .unwrap()
        .photos
        .remove(0);

    let edits = EditSettings {
        process_version: 3,
        exposure: 1.0,
        whites: 35.0,
        ..Default::default()
    };
    service
        .update_photo_edits(&photo.id, edits.clone())
        .unwrap();

    // Verify unclamped > 1.0 Linear Rec.2020 headroom on highlights
    let (hdr_f32, _, _, _) =
        render_linear_rec2020_hdr_f32(DynamicImage::ImageRgb16(hdr_src), &edits);
    let peak_val = hdr_f32.iter().copied().fold(0.0_f32, f32::max);
    assert!(
        peak_val > 1.4,
        "Linear Rec.2020 v3 HDR render must preserve > 1.0 highlight headroom (got {peak_val})"
    );

    // (a) 32-bit Float TIFF export
    let tif32_out = out_dir.path().join("out_32f.tif");
    let tif32_res = service
        .export_photo(
            &photo.id,
            ExportOptions {
                format: ExportFormat::Tiff32f,
                quality: 100,
                output_path: tif32_out.to_string_lossy().to_string(),
                max_edge: None,
                watermark: None,
                include_exif: false,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .expect("TIFF 32-bit float export must succeed");
    assert_eq!(tif32_res.format, ExportFormat::Tiff32f);
    let tif32_bytes = fs::read(&tif32_out).unwrap();
    assert_eq!(&tif32_bytes[0..4], &[b'I', b'I', 42, 0]);
    assert!(tif32_bytes.len() > 64 * 48 * 12);

    // (b) Ultra HDR Gain-Map JPEG (ISO 21496-1 / hdrgm + MPF APP2 + 2nd JPEG SOI)
    let uhdr_out = out_dir.path().join("out_ultrahdr.jpg");
    let uhdr_res = service
        .export_photo(
            &photo.id,
            ExportOptions {
                format: ExportFormat::UltraHdrJpeg,
                quality: 90,
                output_path: uhdr_out.to_string_lossy().to_string(),
                max_edge: None,
                watermark: None,
                include_exif: false,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .expect("Ultra HDR JPEG export must succeed");
    assert_eq!(uhdr_res.format, ExportFormat::UltraHdrJpeg);
    let uhdr_bytes = fs::read(&uhdr_out).unwrap();
    assert_eq!(&uhdr_bytes[0..2], &[0xFF, 0xD8]);
    assert!(uhdr_bytes.windows(5).any(|w| w == b"hdrgm"));
    assert!(uhdr_bytes.windows(4).any(|w| w == b"MPF\0"));
    assert!(
        uhdr_bytes[16..].windows(2).any(|w| w == [0xFF, 0xD8]),
        "Ultra HDR JPEG must contain appended secondary gain-map JPEG"
    );

    // (c) 10-bit BT.2020 PQ HDR AVIF export
    let hdr_avif_out = out_dir.path().join("out_hdr10.avif");
    let hdr_avif_res = service
        .export_photo(
            &photo.id,
            ExportOptions {
                format: ExportFormat::HdrAvif,
                quality: 82,
                output_path: hdr_avif_out.to_string_lossy().to_string(),
                max_edge: None,
                watermark: None,
                include_exif: false,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .expect("10-bit HDR AVIF export must succeed");
    assert_eq!(hdr_avif_res.format, ExportFormat::HdrAvif);
    let hdr_avif_bytes = fs::read(&hdr_avif_out).unwrap();
    assert_eq!(&hdr_avif_bytes[4..8], b"ftyp");
    assert!(hdr_avif_bytes[8..32].windows(4).any(|w| w == b"avif"));
    assert_eq!(sha256_file(&src_path), src_hash);
}

#[test]
fn test_v053_stabilization_fuzz_hdr_retouch_and_heif_degenerate_inputs() {
    use darkknight_lib::imaging::hdr_export::{
        encode_hdr_avif_10bit_bytes, encode_tiff32f_bytes, encode_ultrahdr_jpeg_bytes,
    };
    use darkknight_lib::imaging::heif_native::parse_heif_ispe_dimensions;
    use darkknight_lib::imaging::retouch::{
        apply_content_aware_fill_f32, apply_peteye_f32, apply_redeye_f32, apply_spots_in_place_f32,
    };
    use darkknight_lib::models::{SpotMode, SpotRemoval};

    // 1. Degenerate HDR encode calls fail gracefully with Err (never panic)
    assert!(encode_tiff32f_bytes(&[], 0, 0).is_err());
    assert!(encode_tiff32f_bytes(&[0.5; 3], 4, 4).is_err());
    let empty_rgb = RgbImage::new(0, 0);
    assert!(encode_ultrahdr_jpeg_bytes(&[], &empty_rgb, 0, 0, 90).is_err());
    assert!(encode_hdr_avif_10bit_bytes(&[], 0, 0, 80).is_err());

    // 2. Corrupt/truncated HEIF headers return None safely
    assert_eq!(parse_heif_ispe_dimensions(&[]), None);
    assert_eq!(parse_heif_ispe_dimensions(b"not-a-heif-file-at-all"), None);
    assert_eq!(parse_heif_ispe_dimensions(b"\0\0\0\x10ftypheic\0\0"), None);

    // 3. NaN/Inf/degenerate SpotRemoval params across all 5 modes never panic or emit NaN
    let wild_spots: Vec<SpotRemoval> = [
        SpotMode::Heal,
        SpotMode::Clone,
        SpotMode::Remove,
        SpotMode::Redeye,
        SpotMode::Peteye,
    ]
    .into_iter()
    .map(|mode| SpotRemoval {
        id: "wild".to_string(),
        mode,
        target_x: f64::NAN,
        target_y: f64::INFINITY,
        source_x: f64::NEG_INFINITY,
        source_y: 99.0,
        radius: -1.0,
        feather: f64::NAN,
        opacity: f64::INFINITY,
        points: Some(vec![[f64::NAN, 0.5], [2.0, -3.0]]),
        seed: Some(0),
        eye_darken: Some(f64::NAN),
        eye_catchlight: Some(true),
    })
    .collect();

    for &(w, h) in &[(0usize, 0usize), (1, 1), (4, 4), (16, 16)] {
        let mut buf = vec![0.5_f32; w * h * 3];
        apply_spots_in_place_f32(&mut buf, w, h, &wild_spots);
        for s in &wild_spots {
            let clamped = s.clamped();
            apply_content_aware_fill_f32(&mut buf, w, h, &clamped);
            apply_redeye_f32(&mut buf, w, h, &clamped);
            apply_peteye_f32(&mut buf, w, h, &clamped);
        }
        assert!(
            buf.iter().all(|v| v.is_finite()),
            "Degenerate ({w}x{h}) retouch output must never contain NaN/Inf"
        );
    }
}

#[test]
fn test_v055_heif_irot_ultrahdr_crop_exif_and_soft_delete_isolation() {
    use darkknight_lib::commands::CatalogService;
    use darkknight_lib::imaging::heif_native::parse_heif_ispe_dimensions;
    use darkknight_lib::models::{CollectionPhotosInput, CreateCollectionInput, ExportColorSpace};

    // 1. ISOBMFF `irot` 90°/270° rotation swaps width & height for portrait iPhone/Canon HEIF
    let mut heif = Vec::new();
    heif.extend_from_slice(&[0, 0, 0, 16]);
    heif.extend_from_slice(b"ftypheic\0\0\0\0");
    heif.extend_from_slice(&[0, 0, 0, 20]);
    heif.extend_from_slice(b"ispe");
    heif.extend_from_slice(&[0, 0, 0, 0]);
    heif.extend_from_slice(&4032u32.to_be_bytes());
    heif.extend_from_slice(&3024u32.to_be_bytes());
    // Without irot -> 4032 x 3024
    assert_eq!(parse_heif_ispe_dimensions(&heif), Some((4032, 3024)));
    // Add `irot` box (size 9, angle = 1 => 90° CCW) -> portrait 3024 x 4032
    heif.extend_from_slice(&9u32.to_be_bytes());
    heif.extend_from_slice(b"irot");
    heif.push(1);
    assert_eq!(parse_heif_ispe_dimensions(&heif), Some((3024, 4032)));

    // 2. Ultra HDR JPEG applies crop BEFORE max_edge and preserves EXIF APP1 + MPF gain map
    let tmp = TempDir::new().unwrap();
    let src_dir = tmp.path().join("src");
    fs::create_dir_all(&src_dir).unwrap();
    let src_path = src_dir.join("hdr_crop_exif.png");
    let img = RgbImage::from_fn(200, 100, |x, y| {
        Rgb([
            (x as u8).saturating_add(40),
            (y as u8).saturating_mul(2),
            180,
        ])
    });
    img.save(&src_path).unwrap();

    let svc = CatalogService::new(tmp.path().join("cat.db"), tmp.path().join("cache")).unwrap();
    let imp = svc.import_folder(&src_dir.to_string_lossy()).unwrap();
    let mut photo = imp.photos[0].clone();
    photo.edits.crop_x = 0.0;
    photo.edits.crop_y = 0.0;
    photo.edits.crop_w = 0.5;
    photo.edits.crop_h = 1.0;
    photo.edits.exposure = 1.0;
    svc.update_photo_edits(&photo.id, photo.edits.clone())
        .unwrap();

    let out_uhdr = tmp.path().join("out_uhdr.jpg");
    let res = svc
        .export_photo(
            &photo.id,
            ExportOptions {
                format: ExportFormat::UltraHdrJpeg,
                quality: 90,
                max_edge: None,
                output_path: out_uhdr.to_string_lossy().to_string(),
                watermark: None,
                output_sharpening: None,
                include_exif: true,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .unwrap();
    assert_eq!((res.width, res.height), (100, 100));
    let uhdr_bytes = fs::read(&out_uhdr).unwrap();
    assert!(uhdr_bytes.windows(4).any(|w| w == b"Exif"));
    assert!(uhdr_bytes.windows(4).any(|w| w == b"MPF\0"));
    assert!(uhdr_bytes.windows(5).any(|w| w == b"hdrgm"));

    // 3. Soft-deleted photos cannot leak into collections, auto-stacks, or backup counts
    let src_path2 = src_dir.join("second.png");
    img.save(&src_path2).unwrap();
    let imp2 = svc.import_folder(&src_dir.to_string_lossy()).unwrap();
    assert_eq!(imp2.imported_count, 1);
    let p2_id = imp2.photos[0].id.clone();

    let col = svc
        .create_collection(CreateCollectionInput {
            name: "Active Only".to_string(),
        })
        .unwrap();
    svc.delete_photo_from_catalog(&p2_id).unwrap();
    let updated_col = svc
        .add_to_collection(CollectionPhotosInput {
            collection_id: col.id.clone(),
            photo_ids: vec![photo.id.clone(), p2_id.clone()],
        })
        .unwrap();
    assert_eq!(updated_col.photo_count, 1);

    let bak_path = tmp.path().join("backup.dkcat");
    let bak = svc.backup_catalog(&bak_path.to_string_lossy()).unwrap();
    assert_eq!(bak.photo_count, 1);
}

#[test]
fn test_v058_portable_mode_and_auto_xmp_sidecar_import() {
    use darkknight_lib::commands::CatalogService;
    use darkknight_lib::models::ColorLabel;
    use darkknight_lib::resolve_catalog_data_dir;

    // 1. True Portable Mode detects adjacent `portable.flag`
    let tmp = TempDir::new().unwrap();
    let app_dir = tmp.path().join("portable_app");
    fs::create_dir_all(&app_dir).unwrap();
    let fake_exe = app_dir.join("DarkKnight.exe");
    let default_dir = tmp.path().join("default_appdata");
    assert_eq!(
        resolve_catalog_data_dir(Some(&fake_exe), default_dir.clone()),
        default_dir
    );
    fs::write(app_dir.join("portable.flag"), b"portable").unwrap();
    assert_eq!(
        resolve_catalog_data_dir(Some(&fake_exe), default_dir),
        app_dir.join("darkknight-data")
    );

    // 2. Auto-XMP sidecar ingest on import_folder preserves rating, color label, edits & keywords
    let src_dir = tmp.path().join("shoot");
    fs::create_dir_all(&src_dir).unwrap();
    let img_path = src_dir.join("frame_01.jpg");
    let img = RgbImage::from_fn(32, 24, |x, y| Rgb([(x * 6) as u8, (y * 8) as u8, 120]));
    img.save(&img_path).unwrap();

    // First import into catalog A, set rating/edits/keywords, export `.xmp` sidecar
    let svc_a = CatalogService::new(tmp.path().join("a.db"), tmp.path().join("ca")).unwrap();
    let imp_a = svc_a.import_folder(&src_dir.to_string_lossy()).unwrap();
    let pid = imp_a.photos[0].id.clone();
    svc_a
        .update_photo_metadata(
            &pid,
            darkknight_lib::models::PhotoMetadataPatch {
                rating: Some(5),
                flag: None,
                color_label: Some(ColorLabel::Green),
            },
        )
        .unwrap();
    let mut ed = imp_a.photos[0].edits.clone();
    ed.exposure = 1.25;
    svc_a.update_photo_edits(&pid, ed).unwrap();
    svc_a
        .add_keywords(
            &pid,
            vec!["landscape".to_string(), "golden-hour".to_string()],
        )
        .unwrap();
    svc_a.export_xmp_sidecar(&pid).unwrap();

    // Fresh catalog B imports the same folder -> automatically ingests `.xmp` sidecar!
    let svc_b = CatalogService::new(tmp.path().join("b.db"), tmp.path().join("cb")).unwrap();
    let imp_b = svc_b.import_folder(&src_dir.to_string_lossy()).unwrap();
    assert_eq!(imp_b.imported_count, 1);
    let imported = &imp_b.photos[0];
    assert_eq!(imported.rating, 5);
    assert_eq!(imported.color_label, ColorLabel::Green);
    assert!((imported.edits.exposure - 1.25).abs() < 0.05);
    assert!(imported.keywords.iter().any(|k| k == "landscape"));
}

#[test]
fn test_v0804_q6_unedited_jpeg_passthrough_and_full_metadata_preservation() {
    use darkknight_lib::imaging::{
        build_icc_profile, extract_exif, extract_original_metadata_packet,
        splice_preserved_metadata_into_jpeg, ColorSpacePolicy, OriginalMetadataPacket,
        SpliceMetadataOptions,
    };
    use darkknight_lib::models::{IptcMetadata, ShiftCaptureTimeInput};

    use crate::common::{encode_test_jpeg, parse_le_tiff_ifd0_tags, tiff_ifd0_tag_bytes};

    // Helper: slice JPEG from SOS (`FF DA`) to end (`EOI`)
    fn find_sos_tail(jpg: &[u8]) -> &[u8] {
        let mut pos = 2usize;
        while pos + 1 < jpg.len() {
            if jpg[pos] != 0xFF {
                pos += 1;
                continue;
            }
            let start = pos;
            while pos < jpg.len() && jpg[pos] == 0xFF {
                pos += 1;
            }
            if pos >= jpg.len() {
                break;
            }
            let marker = jpg[pos];
            pos += 1;
            if marker == 0xDA {
                return &jpg[start..];
            }
            if matches!(marker, 0x00 | 0x01 | 0xD0..=0xD9) {
                continue;
            }
            let len = u16::from_be_bytes([jpg[pos], jpg[pos + 1]]) as usize;
            pos += len;
        }
        panic!("SOS marker not found in JPEG");
    }

    // Build a rich camera JPEG with EXIF (ISO 102400, OffsetTime, SubSec, Lens, MakerNote) + GPS + XMP + P3 ICC + IPTC 8BIM
    let asc = |t: u16, s: &str| {
        let mut b = s.as_bytes().to_vec();
        b.push(0);
        (t, 2u16, b.len() as u32, b)
    };
    let rat = |t: u16, n: u32, d: u32| (t, 5u16, 1u32, [n.to_le_bytes(), d.to_le_bytes()].concat());
    let build_tiff = |ifd0_in: Vec<(u16, u16, u32, Vec<u8>)>,
                      exif_in: Vec<(u16, u16, u32, Vec<u8>)>,
                      gps_in: Vec<(u16, u16, u32, Vec<u8>)>|
     -> Vec<u8> {
        let mut ifd0 = ifd0_in;
        ifd0.push((0x8769, 4, 1, vec![0; 4]));
        ifd0.push((0x8825, 4, 1, vec![0; 4]));
        ifd0.sort_by_key(|e| e.0);
        let mut ex = exif_in;
        ex.sort_by_key(|e| e.0);
        let mut gp = gps_in;
        gp.sort_by_key(|e| e.0);

        let mut out = b"II\x2A\x00\x08\x00\x00\x00".to_vec();
        let write_ifd = |buf: &mut Vec<u8>, entries: &[(u16, u16, u32, Vec<u8>)]| -> usize {
            buf.resize((buf.len() + 1) & !1, 0);
            let s = buf.len();
            buf.extend_from_slice(&(entries.len() as u16).to_le_bytes());
            buf.resize(s + 2 + entries.len() * 12 + 4, 0);
            for (i, (tag, ty, cnt, val)) in entries.iter().enumerate() {
                let p = s + 2 + i * 12;
                buf[p..p + 2].copy_from_slice(&tag.to_le_bytes());
                buf[p + 2..p + 4].copy_from_slice(&ty.to_le_bytes());
                buf[p + 4..p + 8].copy_from_slice(&cnt.to_le_bytes());
                if val.len() <= 4 {
                    buf[p + 8..p + 8 + val.len()].copy_from_slice(val);
                } else {
                    buf.resize((buf.len() + 1) & !1, 0);
                    let off = buf.len() as u32;
                    buf.extend_from_slice(val);
                    buf[p + 8..p + 12].copy_from_slice(&off.to_le_bytes());
                }
            }
            s
        };
        let i0 = write_ifd(&mut out, &ifd0);
        let ex_off = write_ifd(&mut out, &ex) as u32;
        let gp_off = write_ifd(&mut out, &gp) as u32;
        let ex_idx = ifd0.iter().position(|e| e.0 == 0x8769).unwrap();
        let gp_idx = ifd0.iter().position(|e| e.0 == 0x8825).unwrap();
        out[i0 + 2 + ex_idx * 12 + 8..i0 + 2 + ex_idx * 12 + 12]
            .copy_from_slice(&ex_off.to_le_bytes());
        out[i0 + 2 + gp_idx * 12 + 8..i0 + 2 + gp_idx * 12 + 12]
            .copy_from_slice(&gp_off.to_le_bytes());
        out
    };

    let rich_tiff = build_tiff(
        vec![
            asc(0x010F, "Canon"),
            asc(0x0110, "Canon EOS R5"),
            (0x0112, 3, 1, 1u16.to_le_bytes().to_vec()),
            asc(0x0132, "2026:06:15 14:30:22"),
        ],
        vec![
            rat(0x829A, 1, 500),
            rat(0x829D, 28, 10),
            (0x8827, 3, 1, 65_535u16.to_le_bytes().to_vec()),
            (0x8832, 4, 1, 102_400u32.to_le_bytes().to_vec()),
            (0x9000, 7, 4, b"0232".to_vec()),
            asc(0x9003, "2026:06:15 14:30:22"),
            asc(0x9004, "2026:06:15 14:30:22"),
            asc(0x9011, "+02:00"),
            (0x927C, 7, 64, vec![0xDE; 64]), // MakerNote (must be stripped on normalized exports!)
            asc(0x9291, "456"),
            rat(0x920A, 50, 1),
            asc(0xA433, "Canon"),
            asc(0xA434, "RF 50mm F1.2 L USM"),
        ],
        vec![
            (0x0000, 1, 4, vec![2, 3, 0, 0]),
            asc(0x0001, "S"),
            asc(0x0003, "W"),
            (0x0005, 1, 1, vec![1]),
            rat(0x0006, 4305, 10),
        ],
    );
    let src_xmp = r#"<x:xmpmeta xmlns:x="adobe:ns:meta/">Q6-SOURCE-XMP</x:xmpmeta>"#;
    let src_iptc_8bim = [b"8BIM\x04\x04\x00\x00\x00\x00\x00\x06".as_slice(), b"DKIPTC"].concat();
    let src_icc = build_icc_profile(ExportColorSpace::DisplayP3);

    let base_img = create_colorful_rgb_image(64, 48);
    let raw_jpg = encode_test_jpeg(&base_img, 95);
    let rich_jpg = splice_preserved_metadata_into_jpeg(
        &raw_jpg,
        Some(&OriginalMetadataPacket {
            exif_tiff: Some(rich_tiff),
            xmp_xml: Some(src_xmp.to_string()),
            icc_profile: Some(src_icc.clone()),
            iptc_block: Some(src_iptc_8bim.clone()),
        }),
        &SpliceMetadataOptions {
            include_exif: true,
            include_xmp: true,
            force_orientation_1: false,
            color_space_policy: ColorSpacePolicy::PreserveSource,
            ..Default::default()
        },
    );

    let (_tmp, service) = setup_service();
    let media_dir = TempDir::new().unwrap();
    let out_dir = TempDir::new().unwrap();
    let src_path = media_dir.path().join("rich_eos_r5.jpg");
    fs::write(&src_path, &rich_jpg).unwrap();
    let src_sha = sha256_file(&src_path);
    let src_sos = find_sos_tail(&rich_jpg);

    let imported = service
        .import_folder(&media_dir.path().to_string_lossy())
        .unwrap();
    let photo_id = imported.photos[0].id.clone();
    assert_eq!(imported.photos[0].exif.iso, Some(102_400));
    assert_eq!(
        imported.photos[0].captured_at.as_deref(),
        Some("2026-06-15T14:30:22+02:00")
    );

    // --- 1. Unedited JPEG Path A: 100% Byte-for-Byte SHA-256 Passthrough! ---
    let path_a_out = out_dir.path().join("path_a_passthrough.jpg");
    let res_a = service
        .export_photo(
            &photo_id,
            ExportOptions {
                format: ExportFormat::Jpeg,
                quality: 80,
                output_path: path_a_out.to_string_lossy().to_string(),
                max_edge: None,
                watermark: None,
                include_exif: true,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .unwrap();
    assert_eq!((res_a.width, res_a.height), (64, 48));
    assert_eq!(
        sha256_file(&path_a_out),
        src_sha,
        "Path A unedited JPEG export MUST be 100% byte-for-byte identical (SHA-256) to source!"
    );

    // --- 2. Unedited JPEG Path B (Privacy Strip): exact SOS..EOI preserved, EXIF/XMP/IPTC stripped, ICC kept! ---
    let path_b_strip = out_dir.path().join("path_b_privacy.jpg");
    service
        .export_photo(
            &photo_id,
            ExportOptions {
                format: ExportFormat::Jpeg,
                quality: 80,
                output_path: path_b_strip.to_string_lossy().to_string(),
                max_edge: None,
                watermark: None,
                include_exif: false,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .unwrap();
    let strip_bytes = fs::read(&path_b_strip).unwrap();
    assert_eq!(
        find_sos_tail(&strip_bytes),
        src_sos,
        "Path B privacy strip MUST preserve original JPEG SOS..EOI entropy scan byte-for-byte"
    );
    let strip_pkt = extract_original_metadata_packet(&strip_bytes);
    assert!(strip_pkt.exif_tiff.is_none());
    assert!(strip_pkt.xmp_xml.is_none());
    assert!(strip_pkt.iptc_block.is_none());
    assert_eq!(strip_pkt.icc_profile.as_deref(), Some(src_icc.as_slice()));

    // --- 3. Unedited JPEG Path B (Shifted captured_at): exact SOS..EOI preserved + new timestamp + GPS intact! ---
    service
        .shift_capture_time_batch(ShiftCaptureTimeInput {
            photo_ids: vec![photo_id.clone()],
            offset_seconds: 3600,
        })
        .unwrap();
    let path_b_shift = out_dir.path().join("path_b_shifted.jpg");
    service
        .export_photo(
            &photo_id,
            ExportOptions {
                format: ExportFormat::Jpeg,
                quality: 80,
                output_path: path_b_shift.to_string_lossy().to_string(),
                max_edge: None,
                watermark: None,
                include_exif: true,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .unwrap();
    let shift_bytes = fs::read(&path_b_shift).unwrap();
    assert_eq!(
        find_sos_tail(&shift_bytes),
        src_sos,
        "Path B shifted-timestamp splice MUST preserve original JPEG SOS..EOI entropy scan byte-for-byte"
    );
    let (shift_exif, shift_dt) = extract_exif(&path_b_shift);
    assert_eq!(shift_dt.as_deref(), Some("2026-06-15T15:30:22+02:00"));
    assert_eq!(shift_exif.iso, Some(102_400));
    let shift_pkt = extract_original_metadata_packet(&shift_bytes);
    assert_eq!(shift_pkt.xmp_xml.as_deref(), Some(src_xmp));
    assert_eq!(shift_pkt.iptc_block.as_deref(), Some(src_iptc_8bim.as_slice()));

    // --- 4. Passthrough Bypass checks (resize / watermark / DisplayP3 / edits) ---
    let resize_out = out_dir.path().join("bypass_resize.jpg");
    let res_rz = service
        .export_photo(
            &photo_id,
            ExportOptions {
                format: ExportFormat::Jpeg,
                quality: 92,
                output_path: resize_out.to_string_lossy().to_string(),
                max_edge: Some(32),
                watermark: None,
                include_exif: true,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .unwrap();
    assert_eq!(res_rz.width, 32);
    assert_ne!(find_sos_tail(&fs::read(&resize_out).unwrap()), src_sos);

    let wm_out = out_dir.path().join("bypass_wm.jpg");
    service
        .export_photo(
            &photo_id,
            ExportOptions {
                format: ExportFormat::Jpeg,
                quality: 92,
                output_path: wm_out.to_string_lossy().to_string(),
                max_edge: None,
                watermark: Some(ExportWatermark {
                    enabled: true,
                    text: "DK Studio".to_string(),
                    ..Default::default()
                }),
                include_exif: true,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .unwrap();
    assert_ne!(find_sos_tail(&fs::read(&wm_out).unwrap()), src_sos);

    let p3_out = out_dir.path().join("bypass_p3.jpg");
    service
        .export_photo(
            &photo_id,
            ExportOptions {
                format: ExportFormat::Jpeg,
                quality: 92,
                output_path: p3_out.to_string_lossy().to_string(),
                max_edge: None,
                watermark: None,
                include_exif: true,
                output_sharpening: None,
                color_space: ExportColorSpace::DisplayP3,
                border: None,
            },
        )
        .unwrap();
    assert_ne!(find_sos_tail(&fs::read(&p3_out).unwrap()), src_sos);

    // --- 5. Edited exports across JPEG, PNG, TIFF16, and UltraHDR JPEG preserve GPS + XMP + 8BIM + ISO 102400 ---
    service
        .update_photo_edits(
            &photo_id,
            EditSettings {
                exposure: 0.35,
                ..Default::default()
            },
        )
        .unwrap();
    service
        .update_photo_iptc_batch(
            vec![photo_id.clone()],
            IptcMetadata {
                title: Some("Night City".to_string()),
                caption: None,
                creator: Some("Alice".to_string()),
                copyright: Some("2026 Alice".to_string()),
            },
        )
        .unwrap();

    // 5a. Edited JPEG
    let ed_jpg = out_dir.path().join("edited_full.jpg");
    service
        .export_photo(
            &photo_id,
            ExportOptions {
                format: ExportFormat::Jpeg,
                quality: 95,
                output_path: ed_jpg.to_string_lossy().to_string(),
                max_edge: None,
                watermark: None,
                include_exif: true,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .unwrap();
    let ed_jpg_bytes = fs::read(&ed_jpg).unwrap();
    assert_ne!(find_sos_tail(&ed_jpg_bytes), src_sos);
    let ed_jpg_pkt = extract_original_metadata_packet(&ed_jpg_bytes);
    assert_eq!(ed_jpg_pkt.xmp_xml.as_deref(), Some(src_xmp));
    assert_eq!(ed_jpg_pkt.iptc_block.as_deref(), Some(src_iptc_8bim.as_slice()));
    let (ed_exif, ed_dt) = extract_exif(&ed_jpg);
    assert_eq!(ed_exif.iso, Some(102_400));
    assert_eq!(ed_exif.lens.as_deref(), Some("RF 50mm F1.2 L USM"));
    assert_eq!(ed_dt.as_deref(), Some("2026-06-15T15:30:22+02:00"));
    assert!(ed_jpg_bytes.windows(10).any(|w| w == b"2026 Alice"));

    // 5b. Edited PNG (eXIf + iTXt XMP + iCCP + tEXt)
    let ed_png = out_dir.path().join("edited_full.png");
    service
        .export_photo(
            &photo_id,
            ExportOptions {
                format: ExportFormat::Png,
                quality: 100,
                output_path: ed_png.to_string_lossy().to_string(),
                max_edge: None,
                watermark: None,
                include_exif: true,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .unwrap();
    let ed_png_bytes = fs::read(&ed_png).unwrap();
    let ed_png_pkt = extract_original_metadata_packet(&ed_png_bytes);
    assert_eq!(ed_png_pkt.xmp_xml.as_deref(), Some(src_xmp));
    assert!(ed_png_pkt.exif_tiff.is_some());
    assert!(ed_png_pkt.icc_profile.is_some());

    // 5c. Edited TIFF16 (IFD0 + ExifIFD 34665 + GPSInfoIFD 34853 + XMP 700 + 8BIM 34377)
    let ed_tif = out_dir.path().join("edited_full.tif");
    service
        .export_photo(
            &photo_id,
            ExportOptions {
                format: ExportFormat::Tiff16,
                quality: 100,
                output_path: ed_tif.to_string_lossy().to_string(),
                max_edge: None,
                watermark: None,
                include_exif: true,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .unwrap();
    let ed_tif_bytes = fs::read(&ed_tif).unwrap();
    let tif_tags = parse_le_tiff_ifd0_tags(&ed_tif_bytes);
    assert!(tif_tags.contains_key(&34_665), "TIFF16 must embed ExifIFD 34665");
    assert!(tif_tags.contains_key(&34_853), "TIFF16 must embed GPSInfoIFD 34853");
    assert_eq!(
        tiff_ifd0_tag_bytes(&ed_tif_bytes, &tif_tags, 700),
        Some(src_xmp.as_bytes())
    );
    assert_eq!(
        tiff_ifd0_tag_bytes(&ed_tif_bytes, &tif_tags, 34_377),
        Some(src_iptc_8bim.as_slice())
    );

    // 5d. Edited UltraHDR JPEG (preserves EXIF/GPS without duplicating XMP!)
    let ed_uhdr = out_dir.path().join("edited_uhdr.jpg");
    service
        .export_photo(
            &photo_id,
            ExportOptions {
                format: ExportFormat::UltraHdrJpeg,
                quality: 92,
                output_path: ed_uhdr.to_string_lossy().to_string(),
                max_edge: None,
                watermark: None,
                include_exif: true,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .unwrap();
    let uhdr_bytes = fs::read(&ed_uhdr).unwrap();
    assert!(uhdr_bytes.windows(5).any(|w| w == b"hdrgm"));
    assert!(
        !uhdr_bytes.windows(13).any(|w| w == b"Q6-SOURCE-XMP"),
        "UltraHDR base JPEG must NOT duplicate source XMP alongside hdrgm XMP"
    );
    let (uhdr_exif, _) = extract_exif(&ed_uhdr);
    assert_eq!(uhdr_exif.iso, Some(102_400));
    assert_eq!(uhdr_exif.lens.as_deref(), Some("RF 50mm F1.2 L USM"));

    // Source file remains 100% untouched!
    assert_eq!(sha256_file(&src_path), src_sha);
}
