use std::fs;

use image::{DynamicImage, Rgb, RgbImage};
use tempfile::TempDir;

use darkknight_lib::imaging::{
    apply_denoise_in_place, apply_denoise_in_place_with_options, apply_edits_to_image,
    denoise_radius_px, plan_tiles, rgb_to_ycbcr, upscale_image_super_res,
    upscale_image_super_res_with_tiling, validate_onnx_bytes, validate_onnx_header, ycbcr_to_rgb,
    DEFAULT_TILE_OVERLAP, DEFAULT_TILE_SIZE,
};
use darkknight_lib::models::{
    ColorLabel, EditSettings, ExportColorSpace, ExportFormat, ExportOptions, Flag, OnnxModelInfo,
    PhotoMetadataPatch, SuperResOptions, SuperResResult, SuperResScale, SuperResolutionOptions,
    SuperResolutionResult,
};

use crate::common::{setup_service, sha256_file};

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
