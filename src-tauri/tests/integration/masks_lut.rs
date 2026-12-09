use image::{DynamicImage, Rgb, RgbImage, Rgba, RgbaImage};
use tempfile::TempDir;

use darkknight_lib::imaging::{
    apply_bw_mix, apply_edits_to_image, apply_edits_to_rgb, apply_edits_to_rgb16,
    apply_lens_defringe_v2_px, apply_local_mask_adjustments, apply_lut3d_pixel, apply_texture_px,
    build_builtin_lut3d, defringe_radius_px, evaluate_color_range_alpha,
    evaluate_luminance_range_alpha, evaluate_mask_alpha, evaluate_mask_alpha_with_aspect,
    parse_cube_lut, sample_lut3d_trilinear, serialize_cube_lut, texture_radii_px, BUILTIN_LUT_IDS,
};
use darkknight_lib::models::{
    BrushStrokeSegment, BwMixAdjustments, EditSettings, ExifData, ExportColorSpace, ExportFormat,
    ExportOptions, Lut3dSettings, MaskAdjustments, MaskIntersectConfig, MaskIntersectMode,
    MaskLayer, MaskType, MAX_BRUSH_STROKES, MAX_MASK_LAYERS,
};

use crate::common::{create_colorful_rgb_image, region_mean_luma_255, setup_service, sha256_file};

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
            ..Default::default()
        },
        ..Default::default()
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
            ..Default::default()
        },
        ..Default::default()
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
                0.50_f32 + 0.08_f32 * (x as f32 * std::f32::consts::FRAC_PI_2).cos()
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

    // Backlit purple & green fringe edges: split Purple (lens_defringe) & Green (lens_defringe_green)
    // each remove >= 80% chroma on their respective backlit chromatic fringe.
    let defringe_green_v2 = EditSettings {
        process_version: 2,
        lens_defringe_green: 100.0,
        ..Default::default()
    };
    for (label, fringe_px, settings) in [
        ("purple", Rgb([215, 50, 215]), &defringe_v2),
        ("green", Rgb([50, 215, 50]), &defringe_green_v2),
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
        let out8 = apply_edits_to_image(&DynamicImage::ImageRgb8(img), settings).into_rgb8();
        let removed8 = 1.0 - (chroma(out8.get_pixel(16, 16).0) / chroma(fringe_px.0));
        assert!(
            removed8 >= 0.80,
            "8-bit edge-gated defringe must remove >= 80% chroma on backlit {} edge, got {:.2}%",
            label,
            removed8 * 100.0
        );

        let out16 = apply_edits_to_rgb16(&raw16, 32, 32, settings);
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
fn test_v046_alpha_map_mask_and_stable_premask_alpha() {
    use base64::{engine::general_purpose::STANDARD as BASE64_STD, Engine as _};
    use darkknight_lib::imaging::masks::apply_masks_in_place;
    use darkknight_lib::models::MaskAlphaMap;

    // 1. AlphaMap serde, bilinear sampling, refine_edge & density
    // 4x2 map: left half = 255, right half = 0
    let alpha_bytes: Vec<u8> = vec![255, 255, 0, 0, 255, 255, 0, 0];
    let alpha_mask = MaskLayer {
        id: "ai-alpha-1".to_string(),
        name: "Auto Sky".to_string(),
        mask_type: MaskType::AlphaMap,
        enabled: true,
        alpha_map: Some(MaskAlphaMap {
            width: 4,
            height: 2,
            data: BASE64_STD.encode(&alpha_bytes),
        }),
        density: 100.0,
        refine_edge: 0.0,
        adjustments: MaskAdjustments {
            exposure: -2.0,
            ..Default::default()
        },
        ..Default::default()
    };
    let val = serde_json::to_value(&alpha_mask).unwrap();
    assert_eq!(val["type"], "alphaMap");
    let rt: MaskLayer = serde_json::from_value(val).unwrap();
    assert_eq!(rt, alpha_mask);

    assert!(evaluate_mask_alpha(&alpha_mask, 0.05, 0.5, 0.5, 0.5, 0.5) > 0.99);
    assert!(evaluate_mask_alpha(&alpha_mask, 0.95, 0.5, 0.5, 0.5, 0.5) < 0.01);

    let mut half_density = alpha_mask.clone();
    half_density.density = 50.0;
    assert!((evaluate_mask_alpha(&half_density, 0.05, 0.5, 0.5, 0.5, 0.5) - 0.5).abs() < 0.02);

    // 2. Stable pre-mask alpha: Layer 1 boosting mid-gray (90) to bright MUST NOT trigger Layer 2 highlight mask
    let layer1 = MaskLayer {
        id: "m-l1".to_string(),
        mask_type: MaskType::Linear,
        enabled: true,
        start_x: 0.5,
        start_y: 0.0,
        end_x: 0.5,
        end_y: 1.0,
        adjustments: MaskAdjustments {
            exposure: 3.0,
            ..Default::default()
        },
        ..Default::default()
    };
    let layer2 = MaskLayer {
        id: "m-l2".to_string(),
        mask_type: MaskType::Luminance,
        enabled: true,
        luma_min: 0.75,
        luma_max: 1.0,
        feather: 10.0,
        adjustments: MaskAdjustments {
            exposure: -3.0,
            ..Default::default()
        },
        ..Default::default()
    };
    let mut img_one = vec![90u8; 8 * 8 * 3];
    let mut img_both = vec![90u8; 8 * 8 * 3];
    apply_masks_in_place(&mut img_one, 8, 8, 3, std::slice::from_ref(&layer1));
    apply_masks_in_place(&mut img_both, 8, 8, 3, &[layer1, layer2]);
    assert_eq!(
        img_both[0], img_one[0],
        "Layer 2 Luminance mask must evaluate pre-mask RGB (90/255), not Layer 1 boosted RGB"
    );
}
