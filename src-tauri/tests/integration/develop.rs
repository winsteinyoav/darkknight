use image::{DynamicImage, Rgb, RgbImage};
use tempfile::TempDir;

use darkknight_lib::imaging::{
    apply_camera_calibration, apply_dcp_dehaze_px, apply_dehaze, apply_edits_to_dynamic_image_u16,
    apply_edits_to_image, apply_edits_to_rgb, apply_edits_to_rgb16, apply_halation_f32,
    apply_halation_in_place, apply_halation_uniform_px, apply_hsl_adjustments,
    apply_spots_in_place, apply_tone_curve_channel, build_calibration_matrix,
    build_point_curve_luts, dcp_dehaze_radius_px, evaluate_monotonic_spline, hsl_to_rgb,
    rgb_to_hsl,
};
use darkknight_lib::models::{
    CurvePoint, EditSettings, ExportColorSpace, ExportFormat, ExportOptions, HslAdjustments,
    SpotMode, SpotRemoval,
};

use crate::common::{setup_service, sha256_file};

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
            let v = if x < 20 { 90 } else { 170 };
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
        (light_edge as i32 - dark_edge as i32) > (170 - 90),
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
                    ..Default::default()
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
                    ..Default::default()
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
    // v0.82.0 16-tap analytic Poisson-kernel disk solver matches surround luminance 1.00 (~140)
    assert!(
        (healed_center[0] as i32 - 140).abs() <= 4,
        "Heal spot must seamlessly match target ring luminance (~140), got {:?}",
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
                (p_pos[0] as i32 - (255 - p_neg_mirror[0] as i32)).abs() <= 2,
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
        hazy_spread_after > 0.16 && hazy_spread_after > dark_spread_after * 1.30,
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
