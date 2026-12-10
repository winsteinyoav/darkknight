use std::path::Path;

use chrono::Utc;
use darkknight_lib::db::CatalogDb;
use darkknight_lib::imaging::bracket_align::{
    align_bracket_planes, compute_mtb_and_exclusion, estimate_mtb_shift, shift_rgb_plane_clamped,
};
use darkknight_lib::imaging::cr3::build_synthetic_cr3_fixture;
use darkknight_lib::imaging::lens::warp_lens_uv_optical;
use darkknight_lib::imaging::lens_profiles::resolve_builtin_lens_profile;
use darkknight_lib::imaging::perceptual_hash::{
    compute_fingerprint_image, fingerprint_chroma_distance, fingerprint_hamming_distance,
};
use darkknight_lib::imaging::{
    apply_edits_to_dynamic_image_u16, apply_edits_to_image_owned, encode_image_for_format,
    upscale_image_super_res,
};
use darkknight_lib::models::{
    ColorLabel, EditSettings, ExifData, ExportFormat, Flag, PhotoRecord, SuperResScale,
    SuperResolutionOptions,
};
use darkknight_lib::sdk::{
    fuse_exposure_bracket, lensfun_profile_count, parse_lensfun_xml,
    total_builtin_lens_profile_count, AutoStraightenResult, BatchExportConfig, BracketConfig,
    Catalog, CullSummary, ExportConfig, ExposureBracketGroup, ExposureFusionConfig,
    ExposureVerdict, FocusVerdict, RankedPhoto, SimilarGroupKind, SimilarityConfig,
};
use image::{DynamicImage, ImageBuffer, Rgb, RgbImage};
use tempfile::TempDir;

fn write_png(path: &Path, img: &RgbImage) {
    img.save(path).expect("save synthetic PNG fixture");
}

fn make_checkerboard(w: u32, h: u32, cell: u32) -> RgbImage {
    ImageBuffer::from_fn(w, h, |x, y| {
        if ((x / cell) + (y / cell)) % 2 == 0 {
            Rgb([235, 235, 235])
        } else {
            Rgb([20, 20, 20])
        }
    })
}

fn box_blur_rgb(img: &RgbImage, radius: i32) -> RgbImage {
    let (w, h) = img.dimensions();
    ImageBuffer::from_fn(w, h, |x, y| {
        let (mut r, mut g, mut b, mut n) = (0u32, 0u32, 0u32, 0u32);
        for dy in -radius..=radius {
            let sy = (y as i32 + dy).clamp(0, h as i32 - 1) as u32;
            for dx in -radius..=radius {
                let sx = (x as i32 + dx).clamp(0, w as i32 - 1) as u32;
                let p = img.get_pixel(sx, sy);
                r += p[0] as u32;
                g += p[1] as u32;
                b += p[2] as u32;
                n += 1;
            }
        }
        Rgb([(r / n) as u8, (g / n) as u8, (b / n) as u8])
    })
}

fn make_gradient_frame(w: u32, h: u32, offset: i16) -> RgbImage {
    ImageBuffer::from_fn(w, h, |x, y| {
        let base_r = ((x * 220) / w.max(1)) as i16 + offset;
        let base_g = ((y * 200) / h.max(1)) as i16 + offset;
        let base_b = ((((x + y) * 140) / (w + h).max(1)) as i16) + offset;
        Rgb([
            base_r.clamp(0, 255) as u8,
            base_g.clamp(0, 255) as u8,
            base_b.clamp(0, 255) as u8,
        ])
    })
}

#[test]
fn sdk_sharpness_and_blurriness_distinguish_sharp_vs_blurred() {
    let dir = TempDir::new().expect("tempdir");
    let sharp = make_checkerboard(96, 96, 4);
    let blurred = box_blur_rgb(&sharp, 4);

    write_png(&dir.path().join("01_sharp.png"), &sharp);
    write_png(&dir.path().join("02_blurred.png"), &blurred);

    let mut catalog = Catalog::from_folder(dir.path()).expect("open folder catalog");
    assert_eq!(catalog.len(), 2);
    assert_eq!(catalog.precompute_metrics(), 2);

    let sharp_photo = catalog
        .photos_mut()
        .iter_mut()
        .find(|p| p.file_name() == "01_sharp.png")
        .expect("sharp photo");
    let sharp_score = sharp_photo.sharpness().expect("sharpness");
    let sharp_blur = sharp_photo.blurriness().expect("blurriness");

    let blur_photo = catalog
        .photos_mut()
        .iter_mut()
        .find(|p| p.file_name() == "02_blurred.png")
        .expect("blurred photo");
    let blur_score = blur_photo.sharpness().expect("sharpness");
    let blur_blur = blur_photo.blurriness().expect("blurriness");

    assert!(
        sharp_score > blur_score + 10.0,
        "expected sharp ({sharp_score}) > blurred ({blur_score})"
    );
    assert!(
        blur_blur > sharp_blur + 10.0,
        "expected blurred blurriness ({blur_blur}) > sharp blurriness ({sharp_blur})"
    );
}

#[test]
fn sdk_overexposed_and_underexposed_detect_clipped_frames() {
    let dir = TempDir::new().expect("tempdir");
    let bright = ImageBuffer::from_pixel(64, 64, Rgb([255, 255, 255]));
    let dark = ImageBuffer::from_pixel(64, 64, Rgb([0, 0, 0]));
    let mid = ImageBuffer::from_pixel(64, 64, Rgb([128, 128, 128]));

    write_png(&dir.path().join("bright.png"), &bright);
    write_png(&dir.path().join("dark.png"), &dark);
    write_png(&dir.path().join("mid.png"), &mid);

    let mut catalog = Catalog::from_folder(dir.path()).expect("from_folder");
    assert_eq!(catalog.len(), 3);

    for photo in catalog.photos_mut() {
        match photo.file_name() {
            "bright.png" => {
                assert!(photo.overexposed().expect("overexposed") > 90.0);
                assert!(photo.is_overexposed(50.0).expect("is_overexposed"));
                assert!(!photo.is_underexposed(10.0).expect("not underexposed"));
            }
            "dark.png" => {
                assert!(photo.underexposed().expect("underexposed") > 90.0);
                assert!(photo.is_underexposed(50.0).expect("is_underexposed"));
                assert!(!photo.is_overexposed(10.0).expect("not overexposed"));
            }
            "mid.png" => {
                assert!(!photo.is_overexposed(5.0).expect("mid not over"));
                assert!(!photo.is_underexposed(5.0).expect("mid not under"));
            }
            other => panic!("unexpected fixture {other}"),
        }
    }
}

#[test]
fn sdk_similar_photo_iteration_clusters_and_keeps_sharpest() {
    let dir = TempDir::new().expect("tempdir");
    let sharp = make_gradient_frame(96, 96, 0);
    // Add crisp detail to one frame while keeping the same coarse gradient for dHash similarity.
    let mut sharp_with_edges = sharp.clone();
    for y in (12..84).step_by(6) {
        for x in (12..84).step_by(6) {
            let p = sharp_with_edges.get_pixel(x, y);
            sharp_with_edges.put_pixel(
                x,
                y,
                Rgb([
                    p[0].saturating_add(40),
                    p[1].saturating_add(40),
                    p[2].saturating_add(40),
                ]),
            );
        }
    }
    let soft_copy = box_blur_rgb(&sharp, 3);
    // Visually distinct opposite gradient so it does not cluster with the pair.
    let distinct = ImageBuffer::from_fn(96, 96, |x, y| {
        Rgb([
            255u8.saturating_sub(((x * 255) / 96) as u8),
            255u8.saturating_sub(((y * 255) / 96) as u8),
            ((x * 255) / 96) as u8,
        ])
    });

    write_png(&dir.path().join("burst_sharp.png"), &sharp_with_edges);
    write_png(&dir.path().join("burst_soft.png"), &soft_copy);
    write_png(&dir.path().join("other_scene.png"), &distinct);

    let mut catalog = Catalog::from_folder(dir.path()).expect("from_folder");
    let mut groups = catalog
        .similar_photo_iteration(SimilarityConfig::default())
        .expect("similar_photo_iteration");
    assert_eq!(groups.len(), 1, "expected exactly 1 similar burst group");

    let group = &mut groups[0];
    assert_eq!(group.len(), 2);
    let best_id = group.sharpest().expect("sharpest").id().to_string();
    let best_name = group
        .photos()
        .iter()
        .find(|p| p.id() == best_id)
        .expect("best in group")
        .file_name()
        .to_string();
    assert_eq!(best_name, "burst_sharp.png");
    assert!(group.keep_only(&best_id));

    drop(groups);
    assert_eq!(catalog.picked().count(), 1);
    assert_eq!(catalog.rejected().count(), 1);
    assert_eq!(catalog.by_id(&best_id).expect("winner").flag(), Flag::Pick);
}

#[test]
fn sdk_auto_adjust_lens_profile_dry_run_commit_and_reopen_persist() {
    let dir = TempDir::new().expect("tempdir");
    let db_path = dir.path().join("catalog.db");
    let cache_dir = dir.path().join("cache");
    let img_path = dir.path().join("canon_sample.png");
    let frame = make_gradient_frame(80, 64, -30);
    write_png(&img_path, &frame);

    // Seed a catalog record with known Canon RF 24-70mm EXIF so auto_lens_profile() resolves.
    {
        let db = CatalogDb::open(&db_path).expect("open db");
        let rec = PhotoRecord {
            id: "photo-lens-1".to_string(),
            file_path: img_path.to_string_lossy().to_string(),
            file_name: "canon_sample.png".to_string(),
            folder_path: dir.path().to_string_lossy().to_string(),
            width: 80,
            height: 64,
            file_size: std::fs::metadata(&img_path).expect("meta").len(),
            format: "png".to_string(),
            captured_at: Some("2026-05-01T18:30:00Z".to_string()),
            imported_at: Utc::now().to_rfc3339(),
            rating: 0,
            flag: Flag::None,
            color_label: ColorLabel::None,
            exif: ExifData {
                camera_make: Some("Canon".to_string()),
                camera_model: Some("Canon EOS R5".to_string()),
                lens: Some("RF24-70mm F2.8 L IS USM".to_string()),
                iso: Some(800),
                shutter_speed: Some("1/250".to_string()),
                aperture: Some(2.8),
                focal_length: Some(24.0),
                as_shot_kelvin: Some(5400),
            },
            edits: EditSettings::default(),
            is_virtual_copy: false,
            parent_photo_id: None,
            copy_name: None,
            keywords: Vec::new(),
            iptc: None,
            stack_id: None,
            stack_order: 0,
            source_uid: None,
            content_hash: None,
            remote_folder_name: None,
            paired_source_uids_json: None,
        };
        assert!(db.insert_photo_if_new(&rec).expect("insert seeded photo"));
    }

    let mut catalog = Catalog::open(&db_path, &cache_dir).expect("open catalog");
    let photo = catalog.by_id_mut("photo-lens-1").expect("seeded photo");

    let _scene = photo.auto_adjust(1.0).expect("auto_adjust");
    let lens_match = photo
        .auto_lens_profile()
        .expect("Canon RF 24-70mm must match builtin lens profile");
    assert_eq!(photo.edits().lens_distortion, lens_match.lens_distortion);

    photo
        .pick()
        .rate(4)
        .set_color_label(ColorLabel::Green)
        .tag("keeper")
        .set_exposure(0.35)
        .set_night_denoise(true)
        .set_halation_amount(15.0);

    let report = catalog.dry_run_summary();
    assert!(report.has_changes());
    assert_eq!(report.picked_changes, 1);
    assert_eq!(report.rating_changes, 1);
    assert_eq!(report.label_changes, 1);
    assert_eq!(report.edit_changes, 1);
    assert_eq!(report.tag_changes, 1);
    assert!(report.to_string().contains("canon_sample.png"));

    let summary = catalog.commit().expect("commit");
    assert_eq!(summary.metadata_updated, 1);
    assert_eq!(summary.edits_updated, 1);
    assert_eq!(summary.keywords_added, 1);
    assert!(!catalog.dry_run_summary().has_changes());

    // Reopen from SQLite and verify every change persisted cleanly.
    let reopened = Catalog::open(&db_path, &cache_dir).expect("reopen catalog");
    let persisted = reopened.by_id("photo-lens-1").expect("persisted photo");
    assert_eq!(persisted.flag(), Flag::Pick);
    assert_eq!(persisted.rating(), 4);
    assert_eq!(persisted.color_label(), ColorLabel::Green);
    assert!(persisted.keywords().iter().any(|k| k == "keeper"));
    assert!((persisted.exposure() - 0.35).abs() < 1e-6);
    assert!(persisted.night_denoise());
    assert!((persisted.halation_amount() - 15.0).abs() < 1e-6);
    assert_eq!(
        persisted.edits().lens_distortion,
        lens_match.lens_distortion
    );

    // Export edited photo to verify ExportConfig path end-to-end.
    let export_path = dir.path().join("exported.jpg");
    let export_res = persisted
        .export(ExportConfig::jpeg(&export_path).with_quality(85))
        .expect("export");
    assert!(export_path.exists());
    assert!(export_res.file_size > 0);
}

#[test]
fn sdk_preview_jpeg_bytes_returns_valid_jpeg() {
    let dir = TempDir::new().expect("tempdir");
    let frame = make_gradient_frame(640, 480, 10);
    write_png(&dir.path().join("wide.png"), &frame);

    let catalog = Catalog::from_folder(dir.path()).expect("from_folder");
    let photo = &catalog.photos()[0];
    let bytes = photo
        .preview_jpeg_bytes(320, 80)
        .expect("preview_jpeg_bytes");

    assert!(bytes.len() > 128, "JPEG output should be non-trivial");
    assert_eq!(&bytes[0..2], &[0xFF, 0xD8], "must start with JPEG SOI");
    assert_eq!(
        &bytes[bytes.len() - 2..],
        &[0xFF, 0xD9],
        "must end with JPEG EOI"
    );
}

#[test]
fn sdk_shallow_dof_bokeh_portrait_beats_globally_blurred() {
    let dir = TempDir::new().expect("tempdir");
    // Sharp center subject (inner 40%) surrounded by smooth creamy bokeh gradient.
    let portrait = ImageBuffer::from_fn(160, 160, |x, y| {
        if (48..112).contains(&x) && (48..112).contains(&y) {
            if ((x / 4) + (y / 4)) % 2 == 0 {
                Rgb([230, 225, 220])
            } else {
                Rgb([25, 25, 30])
            }
        } else {
            let v = (80 + ((x * 50) / 160) + ((y * 30) / 160)) as u8;
            Rgb([v, v.saturating_sub(10), v.saturating_sub(18)])
        }
    });
    let blurred_portrait = box_blur_rgb(&portrait, 5);

    write_png(&dir.path().join("bokeh_sharp.png"), &portrait);
    write_png(&dir.path().join("bokeh_blurred.png"), &blurred_portrait);

    let mut catalog = Catalog::from_folder(dir.path()).expect("from_folder");
    assert_eq!(catalog.precompute_metrics(), 2);

    for photo in catalog.photos_mut() {
        match photo.file_name() {
            "bokeh_sharp.png" => {
                let focus = photo.focus_analysis().expect("focus_analysis");
                assert!(
                    focus.subject_sharpness >= 70.0,
                    "expected sharp bokeh subject >= 70, got {}",
                    focus.subject_sharpness
                );
                assert!(
                    focus.sharpness >= 70.0,
                    "expected combined shallow-DOF sharpness >= 70, got {}",
                    focus.sharpness
                );
                assert!(
                    focus.bokeh_fraction >= 0.35,
                    "expected bokeh_fraction >= 0.35, got {}",
                    focus.bokeh_fraction
                );
                assert!(photo.has_shallow_dof().expect("has_shallow_dof"));
                assert!(!photo.is_blurry(68.0).expect("not blurry"));
            }
            "bokeh_blurred.png" => {
                let focus = photo.focus_analysis().expect("focus_analysis");
                assert!(
                    focus.sharpness < 25.0,
                    "expected globally blurred sharpness < 25, got {}",
                    focus.sharpness
                );
                assert!(photo.is_blurry(68.0).expect("is blurry"));
                assert!(!photo.has_shallow_dof().expect("not shallow dof"));
            }
            other => panic!("unexpected fixture {other}"),
        }
    }
}

#[test]
fn sdk_noise_compensated_sharpness_rejects_noisy_blurry_night_frame() {
    let dir = TempDir::new().expect("tempdir");
    let mut seed: u64 = 0x5EED_CAFE_1234_5678;
    let mut next_noise = || -> i16 {
        // Approximate zero-mean Gaussian noise via sum of 4 uniforms (sigma ~ 15).
        let mut acc = 0i32;
        for _ in 0..4 {
            seed = seed
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            acc += ((seed >> 33) as i32) % 27 - 13;
        }
        acc as i16
    };

    let noisy_blur_night = ImageBuffer::from_fn(160, 160, |x, _y| {
        let base = 42i16 + ((x * 20) / 160) as i16;
        let v = (base + next_noise()).clamp(0, 255) as u8;
        Rgb([v, v, v])
    });
    let clean_sharp = make_checkerboard(160, 160, 6);

    write_png(&dir.path().join("noisy_night_blur.png"), &noisy_blur_night);
    write_png(&dir.path().join("clean_sharp.png"), &clean_sharp);

    let mut catalog = Catalog::from_folder(dir.path()).expect("from_folder");
    for photo in catalog.photos_mut() {
        match photo.file_name() {
            "noisy_night_blur.png" => {
                let s = photo.sharpness().expect("sharpness");
                assert!(
                    s < 25.0,
                    "noisy blurry night frame must not fake sharpness (got {s})"
                );
                assert!(photo.is_blurry(68.0).expect("is_blurry"));
            }
            "clean_sharp.png" => {
                let s = photo.sharpness().expect("sharpness");
                assert!(s >= 80.0, "clean sharp frame must score >= 80 (got {s})");
                assert!(!photo.is_blurry(68.0).expect("not blurry"));
            }
            other => panic!("unexpected fixture {other}"),
        }
    }
}

#[test]
fn sdk_motion_blur_detects_directional_smear() {
    let dir = TempDir::new().expect("tempdir");
    let sharp = make_checkerboard(160, 160, 8);
    // Apply 1D horizontal motion blur (radius 8 along X only).
    let smeared = ImageBuffer::from_fn(160, 160, |x, y| {
        let (mut r, mut g, mut b, mut n) = (0u32, 0u32, 0u32, 0u32);
        for dx in -8..=8 {
            let sx = (x as i32 + dx).clamp(0, 159) as u32;
            let p = sharp.get_pixel(sx, y);
            r += p[0] as u32;
            g += p[1] as u32;
            b += p[2] as u32;
            n += 1;
        }
        Rgb([(r / n) as u8, (g / n) as u8, (b / n) as u8])
    });

    write_png(&dir.path().join("iso_sharp.png"), &sharp);
    write_png(&dir.path().join("horiz_motion.png"), &smeared);

    let mut catalog = Catalog::from_folder(dir.path()).expect("from_folder");
    let mut iso_mb = 0.0;
    let mut horiz_mb = 0.0;
    for photo in catalog.photos_mut() {
        match photo.file_name() {
            "iso_sharp.png" => iso_mb = photo.motion_blur().expect("motion_blur"),
            "horiz_motion.png" => horiz_mb = photo.motion_blur().expect("motion_blur"),
            other => panic!("unexpected fixture {other}"),
        }
    }
    assert!(
        horiz_mb >= 55.0 && horiz_mb > iso_mb + 40.0,
        "expected directional smear ({horiz_mb}) >> isotropic ({iso_mb})"
    );
}

#[test]
fn sdk_specular_glints_ignored_vs_blown_sky_and_crushed_shadows() {
    let dir = TempDir::new().expect("tempdir");
    // Isolated 1px specular glints on a well-exposed midtone background.
    let mut glints = ImageBuffer::from_pixel(100, 100, Rgb([110, 110, 110]));
    for gy in (10..90).step_by(20) {
        for gx in (10..90).step_by(20) {
            glints.put_pixel(gx, gy, Rgb([255, 255, 255]));
        }
    }
    // Contiguous blown-out white sky across the top 35% of the frame.
    let blown_sky = ImageBuffer::from_fn(100, 100, |_x, y| {
        if y < 35 {
            Rgb([255, 255, 255])
        } else {
            Rgb([85, 115, 135])
        }
    });
    // Saturated red has B=0, G=0 (channel clipped), but is NOT crushed shadows.
    let saturated_red = ImageBuffer::from_pixel(64, 64, Rgb([195, 0, 0]));
    // Full-range gradient for dynamic range stops check.
    let full_dr = make_gradient_frame(100, 100, 0);

    write_png(&dir.path().join("glints.png"), &glints);
    write_png(&dir.path().join("blown_sky.png"), &blown_sky);
    write_png(&dir.path().join("rich_red.png"), &saturated_red);
    write_png(&dir.path().join("full_dr.png"), &full_dr);

    let mut catalog = Catalog::from_folder(dir.path()).expect("from_folder");
    for photo in catalog.photos_mut() {
        match photo.file_name() {
            "glints.png" => {
                let exp = photo.exposure_analysis().expect("exposure_analysis");
                assert!(
                    exp.blown_highlights_pct < 0.05,
                    "isolated specular glints must not count as blown highlights (got {})",
                    exp.blown_highlights_pct
                );
                assert!(
                    exp.specular_glint_pct > 0.1,
                    "expected specular_glint_pct > 0.1, got {}",
                    exp.specular_glint_pct
                );
                assert!(photo.blown_highlights().expect("blown_highlights") < 0.05);
            }
            "blown_sky.png" => {
                assert!(photo.blown_highlights().expect("blown") > 30.0);
                assert!(photo.overexposed().expect("overexposed") > 30.0);
            }
            "rich_red.png" => {
                let exp = photo.exposure_analysis().expect("exposure_analysis");
                assert_eq!(exp.crushed_shadows_pct, 0.0);
                assert!(exp.channel_clipped_shadows_pct > 95.0);
                assert_eq!(photo.crushed_shadows().expect("crushed_shadows"), 0.0);
            }
            "full_dr.png" => {
                assert!(
                    photo.dynamic_range_stops().expect("dr") > 3.5,
                    "full gradient should have > 3.5 EV dynamic range"
                );
            }
            other => panic!("unexpected fixture {other}"),
        }
    }
}

#[test]
fn sdk_export_config_with_max_edge_and_catalog_export_picked() {
    let dir = TempDir::new().expect("tempdir");
    let frame = make_gradient_frame(96, 64, 5);
    write_png(&dir.path().join("keep_a.png"), &frame);
    write_png(&dir.path().join("keep_b.png"), &frame);
    write_png(&dir.path().join("drop_c.png"), &frame);

    let mut catalog = Catalog::from_folder(dir.path()).expect("from_folder");
    for photo in catalog.photos_mut() {
        if photo.file_name().starts_with("keep_") {
            photo.pick();
        } else {
            photo.reject();
        }
    }

    // Single-photo export with max_edge downscaling (never upscaling).
    let single_out = dir.path().join("single_48.png");
    let single_noscale = dir.path().join("single_200.png");
    let first_picked = catalog.picked().next().expect("first picked");
    let res_small = first_picked
        .export(ExportConfig::png(&single_out).with_max_edge(48))
        .expect("single resized export");
    assert_eq!((res_small.width, res_small.height), (48, 32));
    assert!(single_out.exists());

    let res_no_up = first_picked
        .export(ExportConfig::png(&single_noscale).with_max_edge(200))
        .expect("single non-upscaling export");
    assert_eq!((res_no_up.width, res_no_up.height), (96, 64));

    // Batch export picked photos in parallel with naming template & max_edge.
    let batch_dir = dir.path().join("exports_picked");
    let batch_res = catalog
        .export_picked(
            &batch_dir,
            BatchExportConfig::jpeg()
                .with_quality(88)
                .with_max_edge(48)
                .with_naming_template("{name}_web"),
        )
        .expect("export_picked");
    assert_eq!(batch_res.total_count, 2);
    assert_eq!(batch_res.succeeded_count, 2);
    assert_eq!(batch_res.failed_count, 0);
    for item in &batch_res.items {
        assert!(item.success);
        assert_eq!((item.width, item.height), (48, 32));
        assert!(item.file_name.ends_with("_web.jpg"));
        assert!(Path::new(&item.output_path).exists());
    }

    // Batch export with duplicate photo IDs verifies deduplicated filenames.
    let dup_dir = dir.path().join("exports_dup");
    let first_id = catalog.picked().next().expect("picked").id().to_string();
    let dup_res = catalog
        .export_photos(
            &[first_id.as_str(), first_id.as_str()],
            &dup_dir,
            BatchExportConfig::png().with_naming_template("{name}"),
        )
        .expect("export_photos duplicate ids");
    assert_eq!(dup_res.succeeded_count, 2);
    assert_ne!(dup_res.items[0].file_name, dup_res.items[1].file_name);
}

fn seed_photo_record(
    db: &CatalogDb,
    id: &str,
    path: &Path,
    width: u32,
    height: u32,
    format: &str,
    captured_at: Option<&str>,
) {
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("photo.png")
        .to_string();
    let folder_path = path
        .parent()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_default();
    let rec = PhotoRecord {
        id: id.to_string(),
        file_path: path.to_string_lossy().to_string(),
        file_name,
        folder_path,
        width,
        height,
        file_size: std::fs::metadata(path).map(|m| m.len()).unwrap_or(0),
        format: format.to_string(),
        captured_at: captured_at.map(str::to_string),
        imported_at: Utc::now().to_rfc3339(),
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
        source_uid: None,
        content_hash: None,
        remote_folder_name: None,
        paired_source_uids_json: None,
    };
    assert!(db.insert_photo_if_new(&rec).expect("insert seeded photo"));
}

#[test]
fn sdk_v31_low_entropy_night_and_sky_frames_do_not_collide() {
    let dir = TempDir::new().expect("tempdir");

    // Two unrelated dark night frames with tiny noise + stars in completely different spots.
    let mut night_a = ImageBuffer::from_pixel(96, 96, Rgb([10, 12, 18]));
    night_a.put_pixel(15, 20, Rgb([220, 220, 230]));
    night_a.put_pixel(70, 60, Rgb([200, 200, 210]));

    let mut night_b = ImageBuffer::from_pixel(96, 96, Rgb([11, 13, 19]));
    night_b.put_pixel(80, 12, Rgb([230, 225, 220]));
    night_b.put_pixel(22, 82, Rgb([210, 210, 220]));

    // Two unrelated clear blue sky frames.
    let sky_a = ImageBuffer::from_fn(96, 96, |_x, y| {
        let g = (155 + (y / 16)) as u8;
        Rgb([112, g, 220])
    });
    let sky_b = ImageBuffer::from_fn(96, 96, |x, _y| {
        let g = (158 + (x / 16)) as u8;
        Rgb([115, g, 222])
    });

    assert!(compute_fingerprint_image(&DynamicImage::ImageRgb8(night_a.clone())).is_low_entropy());
    assert!(compute_fingerprint_image(&DynamicImage::ImageRgb8(night_b.clone())).is_low_entropy());
    assert!(compute_fingerprint_image(&DynamicImage::ImageRgb8(sky_a.clone())).is_low_entropy());
    assert!(compute_fingerprint_image(&DynamicImage::ImageRgb8(sky_b.clone())).is_low_entropy());

    write_png(&dir.path().join("night_a.png"), &night_a);
    write_png(&dir.path().join("night_b.png"), &night_b);
    write_png(&dir.path().join("sky_a.png"), &sky_a);
    write_png(&dir.path().join("sky_b.png"), &sky_b);

    let mut catalog = Catalog::from_folder(dir.path()).expect("from_folder");
    let groups = catalog
        .similar_photo_iteration(SimilarityConfig::default())
        .expect("similar_photo_iteration");
    assert!(
        groups.is_empty(),
        "low-entropy dark night & clear sky frames must never collide (got {} groups)",
        groups.len()
    );
}

#[test]
fn sdk_v31_timelapse_complete_linkage_prevents_chaining() {
    let dir = TempDir::new().expect("tempdir");
    let db_path = dir.path().join("catalog.db");
    let cache_dir = dir.path().join("cache");

    // 8 timelapse frames taken 2s apart: a bright sun drifts diagonally from top-left to bottom-right.
    // Every consecutive pair is within Hamming <= 4 (chaining under naive Union-Find),
    // while endpoints tl-0 and tl-7 are Hamming 59 >> max_diameter_hamming (12).
    let make_timelapse_frame = |step: usize| -> RgbImage {
        let cx = 12.0 + (step as f32) * 10.0;
        let cy = 10.0 + (step as f32) * 6.5;
        ImageBuffer::from_fn(96, 64, |x, y| {
            let d = ((x as f32 - cx).powi(2) + (y as f32 - cy).powi(2)).sqrt();
            let sun = (1.0 - (d / 80.0).min(1.0)) * 230.0;
            let v = (15.0 + sun).clamp(0.0, 255.0);
            Rgb([v as u8, (v * 0.92) as u8, (v * 0.80) as u8])
        })
    };

    let mut fps = Vec::new();
    {
        let db = CatalogDb::open(&db_path).expect("open db");
        for step in 0..8usize {
            let img = make_timelapse_frame(step);
            fps.push(compute_fingerprint_image(&DynamicImage::ImageRgb8(
                img.clone(),
            )));
            let p = dir.path().join(format!("tl_{step:02}.png"));
            write_png(&p, &img);
            let ts = format!("2026-05-01T12:00:{:02}Z", step * 2);
            seed_photo_record(&db, &format!("tl-{step}"), &p, 96, 64, "png", Some(&ts));
        }
    }

    // Confirm first and last frames are far apart while consecutive frames are close enough to chain under naive Union-Find.
    assert!(
        fingerprint_hamming_distance(&fps[0], &fps[7]) > 12,
        "first and last timelapse frames must exceed diameter"
    );

    let cfg = SimilarityConfig {
        max_hamming: 12,
        max_diameter_hamming: 12,
        ..SimilarityConfig::default()
    };
    let mut catalog = Catalog::open(&db_path, &cache_dir).expect("open catalog");
    let groups = catalog
        .similar_photo_iteration(cfg)
        .expect("similar_photo_iteration");

    for group in &groups {
        assert!(
            group.max_hamming() <= cfg.max_diameter_hamming,
            "complete-linkage violated: group {} has max_hamming {} > {}",
            group.id(),
            group.max_hamming(),
            cfg.max_diameter_hamming
        );
        let ids = group.photo_ids();
        assert!(
            !(ids.contains(&"tl-0".to_string()) && ids.contains(&"tl-7".to_string())),
            "timelapse endpoints tl-0 and tl-7 must never chain into the same cluster: {:?}",
            ids
        );
    }
}

#[test]
fn sdk_v31_golden_hour_vs_blue_hour_chroma_veto() {
    let dir = TempDir::new().expect("tempdir");
    let db_path = dir.path().join("catalog.db");
    let cache_dir = dir.path().join("cache");

    // Identical luminance geometry (bright top-right fading to dark bottom-left) in warm orange vs cool blue.
    let make_colored = |warm: bool| -> RgbImage {
        ImageBuffer::from_fn(96, 64, |x, y| {
            let l = ((x as f32 / 95.0) * 0.55 + ((63 - y) as f32 / 63.0) * 0.45).clamp(0.1, 0.9);
            let (r, g, b) = if warm {
                // Warm Golden Hour orange with matched luminance
                (l * 1.45, l * 0.95, l * 0.35)
            } else {
                // Cool Blue Hour twilight with matched luminance
                (l * 0.40, l * 0.92, l * 1.60)
            };
            Rgb([
                (r.clamp(0.0, 1.0) * 255.0).round() as u8,
                (g.clamp(0.0, 1.0) * 255.0).round() as u8,
                (b.clamp(0.0, 1.0) * 255.0).round() as u8,
            ])
        })
    };

    let golden = make_colored(true);
    let blue = make_colored(false);
    let fp_gold = compute_fingerprint_image(&DynamicImage::ImageRgb8(golden.clone()));
    let fp_blue = compute_fingerprint_image(&DynamicImage::ImageRgb8(blue.clone()));
    assert!(
        fingerprint_chroma_distance(&fp_gold, &fp_blue) > 0.14,
        "golden vs blue hour chroma distance must exceed 0.14"
    );

    let p_gold = dir.path().join("golden.png");
    let p_blue = dir.path().join("blue.png");
    write_png(&p_gold, &golden);
    write_png(&p_blue, &blue);

    {
        let db = CatalogDb::open(&db_path).expect("open db");
        seed_photo_record(
            &db,
            "gold",
            &p_gold,
            96,
            64,
            "png",
            Some("2026-05-01T19:00:00Z"),
        );
        seed_photo_record(
            &db,
            "blue",
            &p_blue,
            96,
            64,
            "png",
            Some("2026-05-01T19:00:05Z"),
        );
    }

    let mut catalog = Catalog::open(&db_path, &cache_dir).expect("open catalog");
    let groups_color_on = catalog
        .similar_photo_iteration(SimilarityConfig::default())
        .expect("color-sensitive clustering");
    assert!(
        groups_color_on.is_empty(),
        "Golden Hour and Blue Hour must be vetoed when color_sensitive=true"
    );

    let groups_color_off = catalog
        .similar_photo_iteration(SimilarityConfig {
            color_sensitive: false,
            ..SimilarityConfig::default()
        })
        .expect("color-insensitive clustering");
    assert_eq!(
        groups_color_off.len(),
        1,
        "disabling color_sensitive should allow identical-luma frames to match"
    );
}

#[test]
fn sdk_v31_cross_year_burst_safety_vs_exact_duplicate_detection() {
    let dir = TempDir::new().expect("tempdir");
    let db_path = dir.path().join("catalog.db");
    let cache_dir = dir.path().join("cache");

    // 1. Exact duplicates captured 1 year apart (must STILL cluster under default config!).
    let dup_scene = make_gradient_frame(96, 64, 10);
    let p_dup_25 = dir.path().join("dup_2025.png");
    let p_dup_26 = dir.path().join("dup_2026.png");
    write_png(&p_dup_25, &dup_scene);
    write_png(&p_dup_26, &dup_scene);

    // 2. Moderately similar burst pair (Hamming == 8) captured 1 year apart (must NOT cluster!).
    let make_shifted = |cx: f32| -> RgbImage {
        ImageBuffer::from_fn(96, 64, |x, y| {
            let base = 35.0 + (y as f32 / 63.0) * 110.0 + (x as f32 / 95.0) * 40.0;
            let d = ((x as f32 - cx).powi(2) + (y as f32 - 30.0).powi(2)).sqrt();
            let blob = (1.0 - (d / 24.0).min(1.0)) * 150.0;
            let v = (base + blob).clamp(0.0, 255.0) as u8;
            Rgb([v, v.saturating_sub(10), v.saturating_sub(20)])
        })
    };
    let burst_a = make_shifted(36.0);
    let burst_b = make_shifted(48.0);
    let dist = fingerprint_hamming_distance(
        &compute_fingerprint_image(&DynamicImage::ImageRgb8(burst_a.clone())),
        &compute_fingerprint_image(&DynamicImage::ImageRgb8(burst_b.clone())),
    );
    assert!(
        (4..=10).contains(&dist),
        "expected burst pair Hamming in 4..=10, got {dist}"
    );
    let p_b25 = dir.path().join("burst_2025.png");
    let p_b26 = dir.path().join("burst_2026.png");
    write_png(&p_b25, &burst_a);
    write_png(&p_b26, &burst_b);

    {
        let db = CatalogDb::open(&db_path).expect("open db");
        seed_photo_record(
            &db,
            "dup-25",
            &p_dup_25,
            96,
            64,
            "png",
            Some("2025-05-01T10:00:00Z"),
        );
        seed_photo_record(
            &db,
            "dup-26",
            &p_dup_26,
            96,
            64,
            "png",
            Some("2026-05-01T10:00:00Z"),
        );
        seed_photo_record(
            &db,
            "burst-25",
            &p_b25,
            96,
            64,
            "png",
            Some("2025-06-01T10:00:00Z"),
        );
        seed_photo_record(
            &db,
            "burst-26",
            &p_b26,
            96,
            64,
            "png",
            Some("2026-06-01T10:00:00Z"),
        );
    }

    let mut catalog = Catalog::open(&db_path, &cache_dir).expect("open catalog");
    let groups = catalog
        .similar_photo_iteration(SimilarityConfig::default())
        .expect("default similarity");
    assert_eq!(
        groups.len(),
        1,
        "only cross-year exact duplicate should group; cross-year burst must be blocked"
    );
    assert_eq!(groups[0].kind(), SimilarGroupKind::Duplicate);
    let mut ids = groups[0].photo_ids();
    ids.sort();
    assert_eq!(ids, vec!["dup-25".to_string(), "dup-26".to_string()]);
    drop(groups);

    let dup_only = catalog
        .similar_photo_iteration(SimilarityConfig::duplicates_only())
        .expect("duplicates_only");
    assert_eq!(dup_only.len(), 1);
    assert_eq!(dup_only[0].kind(), SimilarGroupKind::Duplicate);
}

#[test]
fn sdk_v31_best_overall_prefers_cr3_raw_and_keep_only_safe_preserves_5_star() {
    let dir = TempDir::new().expect("tempdir");
    let mut scene = make_gradient_frame(96, 96, 0);
    for y in (12..84).step_by(6) {
        for x in (12..84).step_by(6) {
            let p = scene.get_pixel(x, y);
            scene.put_pixel(
                x,
                y,
                Rgb([
                    p[0].saturating_add(45),
                    p[1].saturating_add(45),
                    p[2].saturating_add(45),
                ]),
            );
        }
    }
    let dyn_scene = DynamicImage::ImageRgb8(scene.clone());
    let jpeg_bytes = encode_image_for_format(&dyn_scene, ExportFormat::Jpeg, 95).expect("jpeg");
    let cr3_bytes = build_synthetic_cr3_fixture(false, &jpeg_bytes, &jpeg_bytes, 96, 96);

    std::fs::write(dir.path().join("IMG_0001.CR3"), &cr3_bytes).expect("write cr3");
    std::fs::write(dir.path().join("IMG_0001.JPG"), &jpeg_bytes).expect("write jpg");
    write_png(&dir.path().join("IMG_0001_5star.png"), &scene);
    write_png(
        &dir.path().join("IMG_0001_soft.png"),
        &box_blur_rgb(&scene, 3),
    );

    let mut catalog = Catalog::from_folder(dir.path()).expect("from_folder");
    assert_eq!(catalog.len(), 4);

    // Rate one copy 5 stars before culling.
    catalog
        .photos_mut()
        .iter_mut()
        .find(|p| p.file_name() == "IMG_0001_5star.png")
        .expect("5star photo")
        .rate(5);

    let mut groups = catalog
        .similar_photo_iteration(SimilarityConfig::default())
        .expect("similar_photo_iteration");
    assert_eq!(groups.len(), 1, "all 4 copies of the scene should cluster");
    assert_eq!(groups[0].len(), 4);

    let winner_id = groups[0]
        .best_overall()
        .expect("best_overall")
        .id()
        .to_string();
    let winner_name = groups[0]
        .photos()
        .iter()
        .find(|p| p.id() == winner_id)
        .expect("winner")
        .file_name()
        .to_string();
    assert_eq!(
        winner_name, "IMG_0001.CR3",
        "best_overall() must prefer Canon CR3 RAW over JPEG/PNG of equal scene quality"
    );

    assert!(groups[0].keep_only_safe(&winner_id, 4));
    drop(groups);

    for photo in catalog.photos() {
        match photo.file_name() {
            "IMG_0001.CR3" => assert_eq!(photo.flag(), Flag::Pick),
            "IMG_0001_5star.png" => assert_ne!(
                photo.flag(),
                Flag::Reject,
                "keep_only_safe must NEVER reject 5-star photos"
            ),
            "IMG_0001.JPG" | "IMG_0001_soft.png" => assert_eq!(photo.flag(), Flag::Reject),
            other => panic!("unexpected photo {other}"),
        }
    }
}

#[test]
fn sdk_v31_optics_monotonicity_patterns_hdr16_and_super_res() {
    // 1. Lens monotonicity at extreme (-100, -100): warped radius must strictly increase from center to corner.
    let mut prev_u = 0.5_f32;
    for step in 1..=20 {
        let u = 0.5 + 0.5 * (step as f32 / 20.0);
        let (uw, _) = warp_lens_uv_optical(u, u, 1.5, -100.0, -100.0, false);
        assert!(
            uw > prev_u,
            "corner folding detected at step {step}: uw={uw} <= prev_u={prev_u}"
        );
        prev_u = uw;
    }

    // 2. Tightened lens profile patterns prevent cross-lens collisions.
    assert!(resolve_builtin_lens_profile("RF 24-105mm F4 L IS USM", Some(50.0)).is_none());
    assert!(resolve_builtin_lens_profile("EF-S 10-18mm f/4.5-5.6 IS STM", Some(10.0)).is_none());
    assert!(resolve_builtin_lens_profile("EF-M 18-150mm f/3.5-6.3 IS STM", Some(18.0)).is_none());
    assert!(resolve_builtin_lens_profile("XF 18-50mm f/2.8", Some(24.0)).is_none());
    assert_eq!(
        resolve_builtin_lens_profile("RF24-105mm F4-7.1 IS STM", Some(50.0))
            .expect("RF 24-105 STM")
            .profile_id,
        "canon-rf-24-105-stm"
    );
    assert_eq!(
        resolve_builtin_lens_profile("RF-S 10-18mm F4.5-6.3 IS STM", Some(10.0))
            .expect("RF-S 10-18")
            .profile_id,
        "canon-rfs-10-18"
    );

    // 3. HDR16 must NOT double-apply lens_vignette when lens_distortion is also active, and MUST run denoise.
    let flat = RgbImage::from_pixel(48, 48, Rgb([128, 128, 128]));
    let lens_edits = EditSettings {
        lens_distortion: -24.0,
        lens_vignette: 60.0,
        ..Default::default()
    };
    let out8 =
        apply_edits_to_image_owned(DynamicImage::ImageRgb8(flat.clone()), &lens_edits).into_rgb8();
    let (out16, w16, h16) =
        apply_edits_to_dynamic_image_u16(DynamicImage::ImageRgb8(flat), &lens_edits);
    assert_eq!((w16, h16), (48, 48));
    let corner8 = out8.get_pixel(1, 1)[0] as f32 / 255.0;
    let corner16 = out16[(48 + 1) * 3] as f32 / 65_535.0;
    assert!(
        (corner8 - corner16).abs() <= 2.0 / 255.0,
        "HDR16 double-vignette regression: 8-bit corner={corner8:.4}, 16-bit corner={corner16:.4}"
    );

    // Verify HDR16 denoise actively smooths high-frequency noise.
    let noisy = ImageBuffer::from_fn(32, 32, |x, y| {
        let n = if (x + y) % 2 == 0 { 142u8 } else { 114u8 };
        Rgb([n, 128, 255 - n])
    });
    let nr_edits = EditSettings {
        nr_luminance: 75.0,
        nr_color: 80.0,
        ..Default::default()
    };
    let (denoised16, _, _) =
        apply_edits_to_dynamic_image_u16(DynamicImage::ImageRgb8(noisy), &nr_edits);
    let c0 = denoised16[(16 * 32 + 16) * 3] as f32 / 65_535.0;
    let c1 = denoised16[(16 * 32 + 17) * 3] as f32 / 65_535.0;
    assert!(
        (c0 - c1).abs() < (28.0 / 255.0) * 0.6,
        "HDR16 denoise must attenuate checkerboard noise (delta={:.4})",
        (c0 - c1).abs()
    );

    // 4. Super-Res monotonic Catmull-Rom + IBP clamp: zero overshoot on hard step edge.
    let step = ImageBuffer::from_fn(32, 32, |x, _y| {
        let v = if x < 16 { 51u8 } else { 204u8 };
        Rgb([v, v, v])
    });
    let sr = upscale_image_super_res(
        &DynamicImage::ImageRgb8(step),
        &SuperResolutionOptions {
            scale: SuperResScale::X2,
            denoise_strength: 0.0,
            sharpen_strength: 60.0,
            onnx_model_path: None,
        },
    )
    .expect("super_res")
    .to_rgb8();
    let (mut mn, mut mx) = (255u8, 0u8);
    for x in 0..64 {
        let v = sr.get_pixel(x, 32)[0];
        mn = mn.min(v);
        mx = mx.max(v);
    }
    assert!(
        mn >= 50 && mx <= 205,
        "Super-Res step edge must stay halo-free in [50, 205], got [{mn}, {mx}]"
    );
}

#[test]
fn sdk_v34_fingerprint_cache_reuse_and_similarity_to_chroma_veto() {
    let dir = TempDir::new().expect("tempdir");
    let make_tinted = |warm: bool| -> RgbImage {
        ImageBuffer::from_fn(96, 64, |x, y| {
            let l = ((x as f32 / 95.0) * 0.55 + ((63 - y) as f32 / 63.0) * 0.45).clamp(0.15, 0.90);
            let (r, g, b) = if warm {
                (l * 1.60, l * 0.85, l * 0.15)
            } else {
                (l * 0.15, l * 0.85, l * 1.65)
            };
            Rgb([
                (r.clamp(0.0, 1.0) * 255.0).round() as u8,
                (g.clamp(0.0, 1.0) * 255.0).round() as u8,
                (b.clamp(0.0, 1.0) * 255.0).round() as u8,
            ])
        })
    };

    let warm_a = make_tinted(true);
    let warm_b = box_blur_rgb(&warm_a, 1);
    let cool_c = make_tinted(false);
    let p_a = dir.path().join("01_warm_a.png");
    let p_b = dir.path().join("02_warm_b.png");
    let p_c = dir.path().join("03_cool_c.png");
    write_png(&p_a, &warm_a);
    write_png(&p_b, &warm_b);
    write_png(&p_c, &cool_c);

    // 1. precompute_metrics() warms cached_fingerprint in a single decode; deleting files proves zero re-decode.
    let mut catalog = Catalog::from_folder(dir.path()).expect("from_folder");
    assert_eq!(catalog.precompute_metrics(), 3);
    std::fs::remove_file(&p_a).expect("remove a");
    std::fs::remove_file(&p_b).expect("remove b");
    std::fs::remove_file(&p_c).expect("remove c");

    let groups = catalog
        .similar_photo_iteration(SimilarityConfig::default())
        .expect("cached similar_photo_iteration");
    assert_eq!(groups.len(), 1);
    assert_eq!(groups[0].len(), 2);
    drop(groups);

    let photos = catalog.photos_mut();
    photos.sort_by(|a, b| a.file_name().cmp(b.file_name()));
    let fp_a = photos[0].fingerprint().expect("cached fp a");
    assert_eq!(photos[0].dhash().expect("dhash"), fp_a.h_hash);

    let (first, rest) = photos.split_at_mut(1);
    let (second, third) = rest.split_at_mut(1);
    let sim_ab = first[0]
        .similarity_to(&mut second[0])
        .expect("similarity warm pair");
    assert!(
        sim_ab >= 90,
        "near-identical warm pair should have >= 90 similarity, got {sim_ab}"
    );
    let sim_ac = first[0]
        .similarity_to(&mut third[0])
        .expect("similarity chroma-vetoed pair");
    assert_eq!(
        sim_ac, 0,
        "warm vs cool chroma distance > 0.22 must trigger chroma veto (got {sim_ac})"
    );

    // 2. Lazy similar_photo_iteration() without precompute_metrics() also populates cached_fingerprint.
    let dir2 = TempDir::new().expect("tempdir2");
    let q_a = dir2.path().join("dup_a.png");
    let q_b = dir2.path().join("dup_b.png");
    write_png(&q_a, &warm_a);
    write_png(&q_b, &warm_a);
    let mut cat2 = Catalog::from_folder(dir2.path()).expect("from_folder2");
    assert_eq!(
        cat2.similar_photo_iteration(SimilarityConfig::default())
            .expect("first pass")
            .len(),
        1
    );
    std::fs::remove_file(&q_a).expect("remove q_a");
    std::fs::remove_file(&q_b).expect("remove q_b");
    assert_eq!(
        cat2.similar_photo_iteration(SimilarityConfig::duplicates_only())
            .expect("second cached pass")
            .len(),
        1
    );
}

#[test]
fn sdk_v34_exif_accessors_and_cull_summary_display() {
    let dir = TempDir::new().expect("tempdir");
    let db_path = dir.path().join("catalog.db");
    let cache_dir = dir.path().join("cache");
    let img_path = dir.path().join("exif_sample.png");
    write_png(&img_path, &make_gradient_frame(64, 64, 0));

    {
        let db = CatalogDb::open(&db_path).expect("open db");
        let rec = PhotoRecord {
            id: "exif-1".to_string(),
            file_path: img_path.to_string_lossy().to_string(),
            file_name: "exif_sample.png".to_string(),
            folder_path: dir.path().to_string_lossy().to_string(),
            width: 64,
            height: 64,
            file_size: std::fs::metadata(&img_path).expect("meta").len(),
            format: "png".to_string(),
            captured_at: Some("2026-06-01T10:00:00Z".to_string()),
            imported_at: Utc::now().to_rfc3339(),
            rating: 0,
            flag: Flag::None,
            color_label: ColorLabel::None,
            exif: ExifData {
                camera_make: Some("Sony".to_string()),
                camera_model: Some("ILCE-7M4".to_string()),
                lens: Some("FE 35mm F1.4 GM".to_string()),
                iso: Some(1600),
                shutter_speed: Some("1/500".to_string()),
                aperture: Some(1.4),
                focal_length: Some(35.0),
                as_shot_kelvin: Some(5200),
            },
            edits: EditSettings::default(),
            is_virtual_copy: false,
            parent_photo_id: None,
            copy_name: None,
            keywords: Vec::new(),
            iptc: None,
            stack_id: None,
            stack_order: 0,
            source_uid: None,
            content_hash: None,
            remote_folder_name: None,
            paired_source_uids_json: None,
        };
        assert!(db.insert_photo_if_new(&rec).expect("insert exif-1"));
        let p2_path = dir.path().join("p2.png");
        let p3_path = dir.path().join("p3.png");
        let p4_path = dir.path().join("p4.png");
        seed_photo_record(&db, "p-2", &p2_path, 64, 64, "png", None);
        seed_photo_record(&db, "p-3", &p3_path, 64, 64, "png", None);
        seed_photo_record(&db, "p-4", &p4_path, 64, 64, "png", None);
    }

    let mut catalog = Catalog::open(&db_path, &cache_dir).expect("open catalog");
    let p1 = catalog.by_id("exif-1").expect("exif-1");
    assert_eq!(p1.camera_make(), Some("Sony"));
    assert_eq!(p1.camera_model(), Some("ILCE-7M4"));
    assert_eq!(p1.lens_model(), Some("FE 35mm F1.4 GM"));
    assert_eq!(p1.focal_length_mm(), Some(35.0));
    assert_eq!(p1.aperture(), Some(1.4));
    assert_eq!(p1.iso(), Some(1600));
    assert_eq!(p1.shutter_speed(), Some("1/500"));

    catalog
        .by_id_mut("exif-1")
        .expect("exif-1")
        .pick()
        .rate(5)
        .set_exposure(0.4);
    catalog.by_id_mut("p-2").expect("p-2").reject().rate(1);
    catalog.by_id_mut("p-3").expect("p-3").rate(3);
    catalog
        .by_id_mut("p-4")
        .expect("p-4")
        .pick()
        .rate(4)
        .remove_from_catalog();

    let summary = catalog.cull_summary();
    assert_eq!(
        summary,
        CullSummary {
            total: 4,
            active: 3,
            picked: 1,
            rejected: 1,
            unflagged: 1,
            edited: 1,
            removed: 1,
            rated_counts: [0, 1, 0, 1, 0, 1],
        }
    );
    let rendered = summary.to_string();
    assert!(rendered.contains("4 total, 3 active, 1 removed"));
    assert!(rendered.contains("1 picked, 1 rejected, 1 unflagged, 1 edited"));
    assert!(rendered.contains("5★=1"));
}

fn seed_exif_photo(db: &CatalogDb, id: &str, path: &Path, exif: ExifData) {
    let unique_path = path.with_file_name(format!("{id}.png"));
    if !unique_path.exists() && path.exists() {
        let _ = std::fs::copy(path, &unique_path);
    }
    let file_name = unique_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("photo.png")
        .to_string();
    let folder_path = unique_path
        .parent()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_default();
    let rec = PhotoRecord {
        id: id.to_string(),
        file_path: unique_path.to_string_lossy().to_string(),
        file_name,
        folder_path,
        width: 96,
        height: 64,
        file_size: std::fs::metadata(&unique_path)
            .map(|m| m.len())
            .unwrap_or(0),
        format: "png".to_string(),
        captured_at: Some("2026-07-01T12:00:00Z".to_string()),
        imported_at: Utc::now().to_rfc3339(),
        rating: 0,
        flag: Flag::None,
        color_label: ColorLabel::None,
        exif,
        edits: EditSettings::default(),
        is_virtual_copy: false,
        parent_photo_id: None,
        copy_name: None,
        keywords: Vec::new(),
        iptc: None,
        stack_id: None,
        stack_order: 0,
        source_uid: None,
        content_hash: None,
        remote_folder_name: None,
        paired_source_uids_json: None,
    };
    assert!(db.insert_photo_if_new(&rec).expect("insert exif photo"));
}

#[test]
fn sdk_v36_worldwide_lensfun_db_and_auto_lens_profile_multi_brand() {
    assert!(
        total_builtin_lens_profile_count() >= 1400,
        "expected >= 1400 total built-in lens profiles, got {}",
        total_builtin_lens_profile_count()
    );
    assert!(
        lensfun_profile_count() >= 1400,
        "expected >= 1400 bundled worldwide Lensfun profiles, got {}",
        lensfun_profile_count()
    );

    let dir = TempDir::new().expect("tempdir");
    let db_path = dir.path().join("catalog.db");
    let cache_dir = dir.path().join("cache");
    let img_path = dir.path().join("worldwide.png");
    write_png(&img_path, &make_gradient_frame(96, 64, 0));

    let fixtures: [(&str, &str, &str, &str, f64, f64); 8] = [
        (
            "canon",
            "Canon",
            "Canon EOS R5",
            "RF24-70mm F2.8 L IS USM",
            24.0,
            2.8,
        ),
        (
            "sony",
            "Sony",
            "ILCE-7M4",
            "Sony FE 24-70mm f/4 ZA OSS",
            24.0,
            4.0,
        ),
        (
            "nikon",
            "Nikon",
            "NIKON Z 8",
            "Nikon Nikkor Z 24-70mm f/2.8 S",
            24.0,
            2.8,
        ),
        (
            "fuji",
            "FUJIFILM",
            "X-T5",
            "Fujifilm XF23mmF1.4 R",
            23.0,
            1.4,
        ),
        (
            "sigma",
            "Nikon",
            "NIKON D850",
            "Sigma 35mm f/1.4 DG HSM | A",
            35.0,
            1.4,
        ),
        (
            "olympus",
            "OM Digital Solutions",
            "OM-1",
            "Olympus M.Zuiko Digital ED 12-40mm f/2.8 Pro",
            12.0,
            2.8,
        ),
        (
            "leica",
            "Leica Camera AG",
            "Leica SL2",
            "Leica Camera AG Summilux-TL 1:1.4/35 Asph.",
            35.0,
            1.4,
        ),
        (
            "pentax",
            "RICOH IMAGING",
            "PENTAX K-3 III",
            "Pentax smc Pentax-DA 12-24mm f/4 ED AL IF",
            12.0,
            4.0,
        ),
    ];

    {
        let db = CatalogDb::open(&db_path).expect("open db");
        for (id, make, model, lens, focal, aperture) in fixtures {
            seed_exif_photo(
                &db,
                id,
                &img_path,
                ExifData {
                    camera_make: Some(make.to_string()),
                    camera_model: Some(model.to_string()),
                    lens: Some(lens.to_string()),
                    focal_length: Some(focal),
                    aperture: Some(aperture),
                    iso: Some(400),
                    shutter_speed: Some("1/250".to_string()),
                    as_shot_kelvin: Some(5500),
                },
            );
        }
    }

    let mut catalog = Catalog::open(&db_path, &cache_dir).expect("open catalog");
    for (id, _, _, lens, _, _) in fixtures {
        let photo = catalog.by_id_mut(id).expect("seeded photo");
        let resolved = photo
            .auto_lens_profile()
            .unwrap_or_else(|| panic!("expected built-in profile match for {lens}"));
        assert_eq!(photo.lens_distortion(), resolved.lens_distortion);
        assert_eq!(photo.lens_distortion_k2(), resolved.lens_distortion_k2);
        assert_eq!(photo.edits().lens_vignette, resolved.lens_vignette);
        assert_eq!(
            photo.edits().lens_chromatic_aberration,
            resolved.lens_chromatic_aberration
        );
        assert!(photo.lens_constrain_crop());
    }
}

#[test]
fn sdk_v36_apply_lensfun_xml_custom_calibration_and_aperture_attenuation() {
    let custom_xml = r#"
    <lensdatabase version="2">
      <lens>
        <maker>Voigtlander</maker>
        <model>Nokton 40mm f/1.2 Aspherical</model>
        <mount>Sony E</mount>
        <cropfactor>1.0</cropfactor>
        <calibration>
          <distortion model="ptlens" focal="40" a="0.012" b="-0.032" c="0.004" />
          <vignetting model="pa" focal="40" aperture="1.2" distance="1000" k1="-0.40" k2="0.10" k3="0.0" />
          <tca model="linear" focal="40" kr="1.0012" kb="0.9988" />
        </calibration>
      </lens>
    </lensdatabase>
    "#;

    let parsed = parse_lensfun_xml(custom_xml).expect("parse custom lensfun xml");
    assert_eq!(parsed.len(), 1);
    assert_eq!(parsed[0].mount, "Sony E");

    let dir = TempDir::new().expect("tempdir");
    let db_path = dir.path().join("catalog.db");
    let cache_dir = dir.path().join("cache");
    let img_path = dir.path().join("nokton.png");
    write_png(&img_path, &make_gradient_frame(96, 64, 0));

    {
        let db = CatalogDb::open(&db_path).expect("open db");
        seed_exif_photo(
            &db,
            "wide-open",
            &img_path,
            ExifData {
                camera_make: Some("Sony".to_string()),
                camera_model: Some("ILCE-7M4".to_string()),
                lens: Some("Voigtlander Nokton 40mm f/1.2 Aspherical".to_string()),
                focal_length: Some(40.0),
                aperture: Some(1.4),
                iso: Some(200),
                ..ExifData::default()
            },
        );
        seed_exif_photo(
            &db,
            "stopped-down",
            &img_path,
            ExifData {
                camera_make: Some("Sony".to_string()),
                camera_model: Some("ILCE-7M4".to_string()),
                lens: Some("Voigtlander Nokton 40mm f/1.2 Aspherical".to_string()),
                focal_length: Some(40.0),
                aperture: Some(5.6),
                iso: Some(200),
                ..ExifData::default()
            },
        );
        seed_exif_photo(
            &db,
            "other-lens",
            &img_path,
            ExifData {
                lens: Some("Unrelated Vintage 58mm f/2".to_string()),
                focal_length: Some(58.0),
                aperture: Some(2.0),
                ..ExifData::default()
            },
        );
    }

    let mut catalog = Catalog::open(&db_path, &cache_dir).expect("open catalog");

    let wide = catalog.by_id_mut("wide-open").expect("wide-open");
    wide.set_lens_constrain_crop(false);
    let r_wide = wide
        .apply_lensfun_xml(custom_xml)
        .expect("valid xml")
        .expect("wide-open match");
    assert_eq!(r_wide.lens_distortion, -20.0);
    assert_eq!(r_wide.lens_distortion_k2, 25.0);
    assert_eq!(r_wide.lens_vignette, 66.0);
    assert_eq!(r_wide.lens_chromatic_aberration, 20.0);
    assert_eq!(wide.lens_distortion(), -20.0);
    assert_eq!(wide.lens_distortion_k2(), 25.0);
    assert_eq!(wide.edits().lens_vignette, 66.0);
    assert_eq!(wide.edits().lens_chromatic_aberration, 20.0);
    assert!(wide.lens_constrain_crop());

    let stopped = catalog.by_id_mut("stopped-down").expect("stopped-down");
    let r_stopped = stopped
        .apply_lensfun_xml(custom_xml)
        .expect("valid xml")
        .expect("stopped-down match");
    assert_eq!(r_stopped.lens_distortion, -20.0);
    assert_eq!(r_stopped.lens_distortion_k2, 25.0);
    assert_eq!(r_stopped.lens_vignette, 43.0);
    assert_eq!(r_stopped.lens_chromatic_aberration, 20.0);
    assert!(
        r_stopped.lens_vignette < r_wide.lens_vignette,
        "f/5.6 aperture must attenuate vignette vs f/1.4"
    );

    let other = catalog.by_id_mut("other-lens").expect("other-lens");
    assert!(other
        .apply_lensfun_xml(custom_xml)
        .expect("valid xml")
        .is_none());
    assert!(other
        .apply_lensfun_xml("<lensdatabase></lensdatabase>")
        .is_err());
    assert!(other.apply_lensfun_xml("not xml").is_err());
}

#[test]
fn sdk_v36_catalog_filters_and_apply_auto_lens_profiles() {
    let dir = TempDir::new().expect("tempdir");
    let db_path = dir.path().join("catalog.db");
    let cache_dir = dir.path().join("cache");
    let img_path = dir.path().join("multi.png");
    write_png(&img_path, &make_gradient_frame(96, 64, 0));

    {
        let db = CatalogDb::open(&db_path).expect("open db");
        seed_exif_photo(
            &db,
            "p-canon",
            &img_path,
            ExifData {
                camera_make: Some("Canon".to_string()),
                camera_model: Some("EOS R5".to_string()),
                lens: Some("RF24-70mm F2.8 L IS USM".to_string()),
                focal_length: Some(35.0),
                aperture: Some(2.8),
                iso: Some(100),
                ..ExifData::default()
            },
        );
        seed_exif_photo(
            &db,
            "p-sony",
            &img_path,
            ExifData {
                camera_make: Some("Sony".to_string()),
                camera_model: Some("ILCE-7M4".to_string()),
                lens: Some("Sony FE 24-70mm f/4 ZA OSS".to_string()),
                focal_length: Some(50.0),
                aperture: Some(4.0),
                iso: Some(3200),
                ..ExifData::default()
            },
        );
        seed_exif_photo(
            &db,
            "p-nikon",
            &img_path,
            ExifData {
                camera_make: Some("Nikon".to_string()),
                camera_model: Some("NIKON Z 8".to_string()),
                lens: Some("Nikon Nikkor Z 24-70mm f/2.8 S".to_string()),
                focal_length: Some(70.0),
                aperture: Some(2.8),
                iso: Some(6400),
                ..ExifData::default()
            },
        );
        seed_exif_photo(
            &db,
            "p-unknown",
            &img_path,
            ExifData {
                camera_make: Some("CustomLab".to_string()),
                camera_model: Some("Pinhole 01".to_string()),
                lens: Some("Custom Uncalibrated 50mm".to_string()),
                focal_length: Some(50.0),
                aperture: Some(8.0),
                iso: Some(800),
                ..ExifData::default()
            },
        );
        seed_exif_photo(
            &db,
            "p-removed",
            &img_path,
            ExifData {
                camera_make: Some("Sony".to_string()),
                camera_model: Some("ILCE-7M4".to_string()),
                lens: Some("Sony FE 24-70mm f/4 ZA OSS".to_string()),
                focal_length: Some(24.0),
                aperture: Some(4.0),
                iso: Some(3200),
                ..ExifData::default()
            },
        );
    }

    let mut catalog = Catalog::open(&db_path, &cache_dir).expect("open catalog");
    catalog
        .by_id_mut("p-removed")
        .expect("p-removed")
        .remove_from_catalog();

    let by_lens: Vec<&str> = catalog
        .filter_by_lens("24-70MM")
        .into_iter()
        .map(|p| p.id())
        .collect();
    assert_eq!(by_lens.len(), 3);
    assert!(by_lens.contains(&"p-canon"));
    assert!(by_lens.contains(&"p-sony"));
    assert!(by_lens.contains(&"p-nikon"));
    assert!(!by_lens.contains(&"p-removed"));
    assert!(catalog.filter_by_lens("   ").is_empty());

    let by_camera_make: Vec<&str> = catalog
        .filter_by_camera("sony")
        .into_iter()
        .map(|p| p.id())
        .collect();
    assert_eq!(by_camera_make, vec!["p-sony"]);

    let by_camera_combined: Vec<&str> = catalog
        .filter_by_camera("canon eos r5")
        .into_iter()
        .map(|p| p.id())
        .collect();
    assert_eq!(by_camera_combined, vec!["p-canon"]);

    let high_iso: Vec<&str> = catalog
        .filter_by_iso_range(800, 3200)
        .into_iter()
        .map(|p| p.id())
        .collect();
    assert_eq!(high_iso.len(), 2);
    assert!(high_iso.contains(&"p-sony"));
    assert!(high_iso.contains(&"p-unknown"));
    assert!(!high_iso.contains(&"p-removed"));
    assert!(catalog.filter_by_iso_range(6401, 12800).is_empty());

    let matched = catalog.apply_auto_lens_profiles();
    assert_eq!(
        matched, 3,
        "only the 3 active photos with known Canon/Sony/Nikon profiles should match"
    );
    assert!(catalog.by_id("p-canon").expect("canon").is_edited());
    assert!(catalog.by_id("p-sony").expect("sony").is_edited());
    assert!(catalog.by_id("p-nikon").expect("nikon").is_edited());
    assert!(!catalog.by_id("p-unknown").expect("unknown").is_edited());
}

#[test]
fn sdk_v40_auto_straighten_detects_tilted_horizon_and_leaves_level_untouched() {
    let dir = TempDir::new().expect("tempdir");

    let make_horizon = |tilt_deg: f64| -> RgbImage {
        let rad = tilt_deg.to_radians();
        let (cos_a, sin_a) = (rad.cos(), rad.sin());
        let (w, h) = (320u32, 240u32);
        let (cx, cy) = (f64::from(w) * 0.5, f64::from(h) * 0.5);
        ImageBuffer::from_fn(w, h, |x, y| {
            // Signed perpendicular distance below a horizon tilted clockwise by +tilt_deg.
            let d = (f64::from(y) - cy) * cos_a - (f64::from(x) - cx) * sin_a;
            let t = ((d + 1.5) / 3.0).clamp(0.0, 1.0);
            Rgb([
                (220.0 * (1.0 - t) + 36.0 * t).round() as u8,
                (230.0 * (1.0 - t) + 48.0 * t).round() as u8,
                (242.0 * (1.0 - t) + 42.0 * t).round() as u8,
            ])
        })
    };

    write_png(&dir.path().join("tilted_horizon.png"), &make_horizon(4.5));
    write_png(&dir.path().join("level_horizon.png"), &make_horizon(0.0));
    write_png(
        &dir.path().join("blank_flat.png"),
        &ImageBuffer::from_pixel(160, 120, Rgb([128, 128, 128])),
    );

    let mut catalog = Catalog::from_folder(dir.path()).expect("from_folder");
    assert_eq!(catalog.len(), 3);

    // 1. Dry run (apply=false) detects ~ -4.5° correction without staging edit changes.
    let dry: AutoStraightenResult = {
        let tilted = catalog
            .photos_mut()
            .iter_mut()
            .find(|p| p.file_name() == "tilted_horizon.png")
            .expect("tilted photo");
        let res = tilted.auto_straighten(false).expect("dry auto_straighten");
        assert!(
            (res.angle_deg + 4.5).abs() <= 1.2,
            "expected corrective angle within ±1.2° of -4.5°, got {}",
            res.angle_deg
        );
        assert!(
            res.confidence > 0.2,
            "expected confidence > 0.2, got {}",
            res.confidence
        );
        assert!(
            res.strong_edge_count > 50,
            "expected > 50 strong edges, got {}",
            res.strong_edge_count
        );
        assert!(!res.applied, "apply=false must report applied == false");
        assert_eq!(tilted.edits().straighten, 0.0);
        res
    };
    assert!(
        !catalog.dry_run_summary().has_changes(),
        "apply=false must not stage any catalog changes"
    );

    // 2. Apply (apply=true) stages straighten angle on tilted image, leaves level & blank untouched.
    let (tilted_id, applied_angle) = {
        let tilted = catalog
            .photos_mut()
            .iter_mut()
            .find(|p| p.file_name() == "tilted_horizon.png")
            .expect("tilted photo");
        let res = tilted.auto_straighten(true).expect("apply auto_straighten");
        assert!(res.applied);
        assert!((res.angle_deg - dry.angle_deg).abs() < 1e-4);
        assert!((tilted.straighten() as f32 - res.angle_deg).abs() < 1e-4);
        (tilted.id().to_string(), res.angle_deg)
    };

    for name in ["level_horizon.png", "blank_flat.png"] {
        let photo = catalog
            .photos_mut()
            .iter_mut()
            .find(|p| p.file_name() == name)
            .expect("untouched photo");
        let res = photo
            .auto_straighten(true)
            .expect("auto_straighten level/blank");
        assert_eq!(
            res.angle_deg, 0.0,
            "{name} must never be tilted (got {})",
            res.angle_deg
        );
        assert!(!res.applied, "{name} must have applied == false");
        assert_eq!(photo.edits().straighten, 0.0);
        if name == "blank_flat.png" {
            assert_eq!(res.strong_edge_count, 0);
            assert_eq!(res.confidence, 0.0);
        }
    }

    // 3. Commit and reopen from SQLite to verify straighten persists cleanly across sessions.
    let summary = catalog.commit().expect("commit");
    assert_eq!(summary.edits_updated, 1);

    let dk_dir = dir.path().join(".darkknight");
    let reopened = Catalog::open(dk_dir.join("catalog.db"), dk_dir.join("cache")).expect("reopen");
    let persisted = reopened.by_id(&tilted_id).expect("persisted tilted photo");
    assert!(
        (persisted.edits().straighten as f32 - applied_angle).abs() < 1e-4,
        "expected persisted straighten {} to match applied {}",
        persisted.edits().straighten,
        applied_angle
    );
    for photo in reopened.photos() {
        if photo.id() != tilted_id {
            assert_eq!(photo.edits().straighten, 0.0);
        }
    }
}

#[test]
fn sdk_v40_catalog_best_photos_ranks_sharp_well_exposed_above_blurry_and_clipped_and_dedups_burst()
{
    let dir = TempDir::new().expect("tempdir");

    // 1. Sharp well-exposed keeper with zero-mean 4x4 checkerboard texture over coarse gradient.
    let base = make_gradient_frame(128, 128, 0);
    let sharp_keeper = ImageBuffer::from_fn(128, 128, |x, y| {
        let p = base.get_pixel(x, y);
        let delta: i16 = if ((x / 4) + (y / 4)) % 2 == 0 {
            32
        } else {
            -32
        };
        Rgb([
            (i16::from(p[0]) + delta).clamp(12, 240) as u8,
            (i16::from(p[1]) + delta).clamp(12, 240) as u8,
            (i16::from(p[2]) + delta).clamp(12, 240) as u8,
        ])
    });
    // 2. Near-duplicate slightly softer burst shot sharing the same coarse gradient structure.
    let burst_soft = box_blur_rgb(&sharp_keeper, 3);
    // 3. Distinct visually different scene that is globally blurred.
    let distinct_scene = ImageBuffer::from_fn(128, 128, |x, y| {
        let r = (220 - (x * 190) / 128) as i16;
        let g = (200 - (y * 170) / 128) as i16;
        let b = (40 + (x * 160) / 128) as i16;
        let delta: i16 = if ((x / 6) + (y / 6)) % 2 == 0 {
            28
        } else {
            -28
        };
        Rgb([
            (r + delta).clamp(18, 235) as u8,
            (g + delta).clamp(18, 235) as u8,
            (b + delta).clamp(18, 235) as u8,
        ])
    });
    let globally_blurred = box_blur_rgb(&distinct_scene, 6);
    // 4. Severely overexposed whiteout frame.
    let overexposed_whiteout = ImageBuffer::from_pixel(128, 128, Rgb([255, 255, 255]));
    // 5. Sharp distinct frame that will be flagged Reject to verify exclusion.
    let rejected_sharp = make_checkerboard(128, 128, 8);

    write_png(&dir.path().join("01_sharp_keeper.png"), &sharp_keeper);
    write_png(&dir.path().join("02_burst_soft.png"), &burst_soft);
    write_png(
        &dir.path().join("03_globally_blurred.png"),
        &globally_blurred,
    );
    write_png(
        &dir.path().join("04_overexposed_whiteout.png"),
        &overexposed_whiteout,
    );
    write_png(&dir.path().join("05_rejected_sharp.png"), &rejected_sharp);

    let mut catalog = Catalog::from_folder(dir.path()).expect("from_folder");
    catalog
        .photos_mut()
        .iter_mut()
        .find(|p| p.file_name() == "05_rejected_sharp.png")
        .expect("rejected fixture")
        .reject();

    assert!(catalog.best_photos(0).expect("limit 0").is_empty());

    let top2: Vec<RankedPhoto> = catalog.best_photos(2).expect("best_photos(2)");
    assert_eq!(top2.len(), 2);
    assert_eq!(top2[0].file_name, "01_sharp_keeper.png");
    assert_eq!(top2[0].focus_verdict, FocusVerdict::Sharp);
    assert_eq!(top2[0].exposure_verdict, ExposureVerdict::WellExposed);
    assert!(
        top2[0].quality_score > top2[1].quality_score,
        "expected #1 ({}) > #2 ({})",
        top2[0].quality_score,
        top2[1].quality_score
    );
    assert!(
        top2.iter().all(|r| r.file_name != "02_burst_soft.png"),
        "near-duplicate burst clone must be deduplicated out of best_photos"
    );
    assert!(
        top2.iter().all(|r| r.file_name != "05_rejected_sharp.png"),
        "Flag::Reject photo must be excluded from best_photos"
    );

    let all_ranked = catalog.best_photos(10).expect("best_photos(10)");
    assert_eq!(
        all_ranked.len(),
        3,
        "expected 3 unique non-rejected keepers (burst clone deduplicated, rejected excluded)"
    );
    assert_eq!(all_ranked[0].file_name, "01_sharp_keeper.png");
    assert!(all_ranked[0].sharpness > all_ranked[1].sharpness);
    assert_eq!(
        all_ranked.last().expect("last").file_name,
        "04_overexposed_whiteout.png"
    );
    assert_eq!(
        all_ranked.last().expect("last").exposure_verdict,
        ExposureVerdict::Overexposed
    );
    assert!(all_ranked
        .windows(2)
        .all(|w| w[0].quality_score >= w[1].quality_score));
    assert!(all_ranked
        .iter()
        .all(|r| (0.0..=100.0).contains(&r.quality_score)
            && (0.0..=100.0).contains(&r.exposure_score)));
}

fn linear_to_srgb_u8(lin: f64) -> u8 {
    let c = lin.clamp(0.0, 1.0);
    let s = if c <= 0.003_130_8 {
        c * 12.92
    } else {
        1.055 * c.powf(1.0 / 2.4) - 0.055
    };
    (s * 255.0).round().clamp(0.0, 255.0) as u8
}

fn make_aeb_landscape(w: u32, h: u32, exposure_scale: f64) -> RgbImage {
    let wf = w.saturating_sub(1).max(1) as f64;
    let hf = h.saturating_sub(1).max(1) as f64;
    ImageBuffer::from_fn(w, h, |x, y| {
        let u = x as f64 / wf;
        let v = y as f64 / hf;
        let ridge = 0.42 + 0.16 * (u * 5.0).sin() + 0.08 * (u * 11.0).cos();
        let (lr, lg, lb) = if v < ridge {
            let sky = 0.16 + 0.24 * u + 0.10 * (1.0 - v);
            (sky * 0.90, sky * 0.98, sky * 1.15)
        } else {
            let slope = 0.04
                + 0.14 * (1.0 - u)
                + 0.09 * (v - ridge)
                + 0.05 * ((u * 8.0 + v * 4.0).sin() * 0.5 + 0.5);
            (slope * 0.95, slope * 1.05, slope * 0.72)
        };
        Rgb([
            linear_to_srgb_u8(lr * exposure_scale),
            linear_to_srgb_u8(lg * exposure_scale),
            linear_to_srgb_u8(lb * exposure_scale),
        ])
    })
}

#[test]
fn sdk_v41_detect_exposure_brackets_groups_aeb_3shot_and_excludes_normal_burst_and_unrelated() {
    let dir = TempDir::new().expect("tempdir");
    let db_path = dir.path().join("catalog.db");
    let cache_dir = dir.path().join("cache");

    // 1. 3-shot AEB bracket of the same high-contrast landscape: 0.25x (~-2 EV), 1.0x (0 EV), 2.4x (~+1.3+ EV).
    let aeb_dark = make_aeb_landscape(128, 96, 0.25);
    let aeb_mid = make_aeb_landscape(128, 96, 1.0);
    let aeb_bright = make_aeb_landscape(128, 96, 2.4);

    // 2. 2-shot same-exposure burst of a different composition (ev_spread < 0.2).
    let make_burst_scene = |scale: f64| -> RgbImage {
        ImageBuffer::from_fn(128, 96, |x, y| {
            let u = x as f64 / 127.0;
            let v = y as f64 / 95.0;
            let base = 0.06 + 0.26 * (1.0 - u) + 0.18 * v;
            let stripe = if (x / 16) % 2 == 0 { 0.08 } else { 0.0 };
            let l = (base + stripe) * scale;
            Rgb([
                linear_to_srgb_u8(l * 1.15),
                linear_to_srgb_u8(l * 0.85),
                linear_to_srgb_u8(l * 0.70),
            ])
        })
    };
    let burst_1 = make_burst_scene(1.0);
    let burst_2 = make_burst_scene(1.04);

    // 3. Unrelated radial composition.
    let unrelated = ImageBuffer::from_fn(128, 96, |x, y| {
        let dx = (x as f64 - 64.0) / 64.0;
        let dy = (y as f64 - 48.0) / 48.0;
        let r = (dx * dx + dy * dy).sqrt().min(1.0);
        let l = 0.03 + 0.45 * (1.0 - r).powi(2);
        Rgb([
            linear_to_srgb_u8(l * 0.8),
            linear_to_srgb_u8(l * 1.0),
            linear_to_srgb_u8(l * 1.2),
        ])
    });

    let fixtures = [
        (
            "aeb-bright",
            "aeb_bright.png",
            &aeb_bright,
            "2026-06-01T10:00:02Z",
        ),
        (
            "aeb-dark",
            "aeb_dark.png",
            &aeb_dark,
            "2026-06-01T10:00:00Z",
        ),
        ("aeb-mid", "aeb_mid.png", &aeb_mid, "2026-06-01T10:00:01Z"),
        ("burst-1", "burst_1.png", &burst_1, "2026-06-01T10:00:03Z"),
        ("burst-2", "burst_2.png", &burst_2, "2026-06-01T10:00:04Z"),
        (
            "unrelated-1",
            "unrelated.png",
            &unrelated,
            "2026-06-01T10:00:05Z",
        ),
    ];

    {
        let db = CatalogDb::open(&db_path).expect("open db");
        for (id, name, img, ts) in fixtures {
            let p = dir.path().join(name);
            write_png(&p, img);
            seed_photo_record(&db, id, &p, 128, 96, "png", Some(ts));
        }
    }

    let mut catalog = Catalog::open(&db_path, &cache_dir).expect("open catalog");
    let groups: Vec<ExposureBracketGroup> = catalog
        .detect_exposure_brackets(BracketConfig::default())
        .expect("detect_exposure_brackets");

    assert_eq!(
        groups.len(),
        1,
        "expected exactly 1 AEB group (burst & unrelated must be excluded), got {groups:?}"
    );
    let group = &groups[0];
    assert_eq!(group.frames.len(), 3);
    assert_eq!(group.base_photo_id, "aeb-mid");
    assert!(
        group.ev_spread >= 1.2,
        "expected ev_spread >= 1.2 stops, got {}",
        group.ev_spread
    );
    assert!(
        group.max_internal_hamming <= BracketConfig::default().max_hamming_distance,
        "expected compact internal hamming <= {}, got {}",
        BracketConfig::default().max_hamming_distance,
        group.max_internal_hamming
    );

    // Frames must be ordered strictly dark-to-bright with only the middle frame marked as base.
    assert_eq!(group.frames[0].photo_id, "aeb-dark");
    assert_eq!(group.frames[1].photo_id, "aeb-mid");
    assert_eq!(group.frames[2].photo_id, "aeb-bright");
    assert!(!group.frames[0].is_base_frame);
    assert!(group.frames[1].is_base_frame);
    assert!(!group.frames[2].is_base_frame);
    assert!(group.frames[0].global_exposure_ev < group.frames[1].global_exposure_ev);
    assert!(group.frames[1].global_exposure_ev < group.frames[2].global_exposure_ev);
    assert!(group.frames[0].ev_offset_from_base < -1.0);
    assert!(group.frames[1].ev_offset_from_base.abs() < 1e-6);
    assert!(group.frames[2].ev_offset_from_base > 0.8);
}

#[test]
fn sdk_v41_detect_exposure_brackets_respects_timestamps_reject_flag_and_min_frame_count() {
    let dir = TempDir::new().expect("tempdir");
    let db_path = dir.path().join("catalog.db");
    let cache_dir = dir.path().join("cache");

    let dark = make_aeb_landscape(128, 96, 0.25);
    let bright = make_aeb_landscape(128, 96, 2.2);

    // Two separate 2-shot AEB brackets of the same scene captured 60 seconds apart (> max_gap_secs=15).
    {
        let db = CatalogDb::open(&db_path).expect("open db");
        let seeded = [
            (
                "b2-dark",
                "b2_dark.png",
                &dark,
                Some("2026-06-01T10:01:00Z"),
            ),
            (
                "b2-bright",
                "b2_bright.png",
                &bright,
                Some("2026-06-01T10:01:01Z"),
            ),
            (
                "b1-dark",
                "b1_dark.png",
                &dark,
                Some("2026-06-01T10:00:00Z"),
            ),
            (
                "b1-bright",
                "b1_bright.png",
                &bright,
                Some("2026-06-01T10:00:01Z"),
            ),
        ];
        for (id, name, img, ts) in seeded {
            let p = dir.path().join(name);
            write_png(&p, img);
            seed_photo_record(&db, id, &p, 128, 96, "png", ts);
        }
    }

    let mut catalog = Catalog::open(&db_path, &cache_dir).expect("open catalog");
    let two_groups = catalog
        .detect_exposure_brackets(BracketConfig::default())
        .expect("detect two temporal groups");
    assert_eq!(
        two_groups.len(),
        2,
        "60s gap must separate two 2-shot brackets"
    );
    assert!(
        two_groups[0].base_photo_id < two_groups[1].base_photo_id,
        "groups must be sorted deterministically by base_photo_id"
    );

    // min_frame_count = 3 filters out 2-shot brackets.
    let min3 = catalog
        .detect_exposure_brackets(BracketConfig {
            min_frame_count: 3,
            ..BracketConfig::default()
        })
        .expect("min_frame_count 3");
    assert!(min3.is_empty());

    // Flag::Reject excludes rejected frames before clustering.
    catalog.by_id_mut("b1-dark").expect("b1-dark").reject();
    let after_reject = catalog
        .detect_exposure_brackets(BracketConfig::default())
        .expect("after reject");
    assert_eq!(after_reject.len(), 1);
    assert!(after_reject[0]
        .frames
        .iter()
        .all(|f| f.photo_id.starts_with("b2-")));

    // Timestamp-less frames group when require_timestamps == false, excluded when true.
    let dir_nots = TempDir::new().expect("tempdir no-ts");
    let db_nots = dir_nots.path().join("catalog.db");
    let cache_nots = dir_nots.path().join("cache");
    {
        let db = CatalogDb::open(&db_nots).expect("open db no-ts");
        for (id, name, img) in [
            ("nots-dark", "nots_dark.png", &dark),
            ("nots-bright", "nots_bright.png", &bright),
        ] {
            let p = dir_nots.path().join(name);
            write_png(&p, img);
            seed_photo_record(&db, id, &p, 128, 96, "png", None);
        }
    }
    let mut cat_nots = Catalog::open(&db_nots, &cache_nots).expect("open cat no-ts");
    assert_eq!(
        cat_nots
            .detect_exposure_brackets(BracketConfig::default())
            .expect("require_timestamps false")
            .len(),
        1
    );
    assert!(cat_nots
        .detect_exposure_brackets(BracketConfig {
            require_timestamps: true,
            ..BracketConfig::default()
        })
        .expect("require_timestamps true")
        .is_empty());
}

fn make_hdr_bracket_frame(w: u32, h: u32, exposure_scale: f32) -> RgbImage {
    let split_y = h / 2;
    ImageBuffer::from_fn(w, h, |x, y| {
        let pattern = ((x / 6) + (y / 4)) % 2 == 0;
        let (r, g, b) = if y < split_y {
            // Bright sky with alternating cloud bands: well-exposed at -2 EV, clipped at +2 EV.
            if pattern {
                (1.60f32, 1.80f32, 2.20f32)
            } else {
                (0.90f32, 1.00f32, 1.20f32)
            }
        } else {
            // Dark foreground with alternating foliage/stone texture: crushed at -2 EV, well-exposed at +2 EV.
            if pattern {
                (0.15f32, 0.135f32, 0.11f32)
            } else {
                (0.07f32, 0.08f32, 0.05f32)
            }
        };
        let quant = |c: f32| -> u8 {
            let v = (c * exposure_scale - 0.04).clamp(0.0, 1.0);
            (v * 255.0).round() as u8
        };
        Rgb([quant(r), quant(g), quant(b)])
    })
}

fn region_luma_stats(img: &DynamicImage, y_start: u32, y_end: u32) -> (f64, f64) {
    let rgb16 = img.to_rgb16();
    let w = rgb16.width();
    let mut lumas = Vec::with_capacity((w * (y_end - y_start)) as usize);
    for y in y_start..y_end {
        for x in 0..w {
            let p = rgb16.get_pixel(x, y);
            let r = f64::from(p[0]) / 65535.0;
            let g = f64::from(p[1]) / 65535.0;
            let b = f64::from(p[2]) / 65535.0;
            lumas.push(0.2126 * r + 0.7152 * g + 0.0722 * b);
        }
    }
    let n = lumas.len().max(1) as f64;
    let mean = lumas.iter().sum::<f64>() / n;
    let var = lumas.iter().map(|&v| (v - mean).powi(2)).sum::<f64>() / n;
    (mean, var.sqrt())
}

#[test]
fn sdk_v42_mertens_exposure_fusion_recovers_clipped_sky_and_crushed_shadows() {
    let dir = TempDir::new().expect("tempdir");

    // 3-shot synthetic HDR bracket (96x64): -2 EV (0.25x), 0 EV (1.0x), +2 EV (4.0x).
    let dark_rgb = make_hdr_bracket_frame(96, 64, 0.25);
    let mid_rgb = make_hdr_bracket_frame(96, 64, 1.0);
    let bright_rgb = make_hdr_bracket_frame(96, 64, 4.0);

    let dark_dyn = DynamicImage::ImageRgb8(dark_rgb.clone());
    let mid_dyn = DynamicImage::ImageRgb8(mid_rgb.clone());
    let bright_dyn = DynamicImage::ImageRgb8(bright_rgb.clone());

    // Sanity-check input extremes: -2 EV crushes foreground, +2 EV clips sky to pure white.
    let (dark_sky_mean, dark_sky_std) = region_luma_stats(&dark_dyn, 0, 32);
    let (dark_fg_mean, dark_fg_std) = region_luma_stats(&dark_dyn, 32, 64);
    let (mid_sky_mean, mid_sky_std) = region_luma_stats(&mid_dyn, 0, 32);
    let (mid_fg_mean, mid_fg_std) = region_luma_stats(&mid_dyn, 32, 64);
    let (bright_sky_mean, bright_sky_std) = region_luma_stats(&bright_dyn, 0, 32);
    let (bright_fg_mean, bright_fg_std) = region_luma_stats(&bright_dyn, 32, 64);

    assert!(dark_sky_std > 0.08 && dark_sky_mean < 0.70);
    assert!(dark_fg_mean < 0.01 && dark_fg_std < 0.005);
    assert!(bright_sky_mean > 0.99 && bright_sky_std < 0.005);
    assert!(bright_fg_std > 0.08 && bright_fg_mean > 0.20);
    assert!(mid_sky_mean > 0.90 && mid_fg_mean < 0.12);

    // 1. Run standalone pure-Rust Mertens Laplacian pyramid exposure fusion.
    let fused = fuse_exposure_bracket(
        &[&dark_dyn, &mid_dyn, &bright_dyn],
        ExposureFusionConfig::default(),
    )
    .expect("fuse_exposure_bracket");

    assert!(
        matches!(fused, DynamicImage::ImageRgb16(_)),
        "exposure fusion must return lossless 16-bit RGB (ImageRgb16)"
    );
    assert_eq!((fused.width(), fused.height()), (96, 64));

    let (fused_sky_mean, fused_sky_std) = region_luma_stats(&fused, 0, 32);
    let (fused_fg_mean, fused_fg_std) = region_luma_stats(&fused, 32, 64);

    // Sky retains cloud contrast (NOT clipped white) AND foreground retains shadow detail (NOT crushed black).
    assert!(
        fused_sky_mean > 0.15 && fused_sky_mean < 0.80 && fused_sky_std > 0.06,
        "fused sky must retain midtone cloud detail (mean={fused_sky_mean:.3}, std={fused_sky_std:.3})"
    );
    assert!(
        fused_fg_mean > 0.15 && fused_fg_mean < 0.80 && fused_fg_std > 0.06,
        "fused foreground must retain shadow detail (mean={fused_fg_mean:.3}, std={fused_fg_std:.3})"
    );

    let fused_combined = fused_sky_std + fused_fg_std;
    let fused_worst_half = fused_sky_std.min(fused_fg_std);
    for (label, sky_s, fg_s) in [
        ("-2 EV", dark_sky_std, dark_fg_std),
        ("0 EV", mid_sky_std, mid_fg_std),
        ("+2 EV", bright_sky_std, bright_fg_std),
    ] {
        assert!(
            fused_combined > sky_s + fg_s + 0.04,
            "fused combined detail ({fused_combined:.3}) must strictly beat {label} ({:.3})",
            sky_s + fg_s
        );
        assert!(
            fused_worst_half > sky_s.min(fg_s) + 0.03,
            "fused worst-half detail ({fused_worst_half:.3}) must strictly beat {label} ({:.3})",
            sky_s.min(fg_s)
        );
    }

    // 2. End-to-end Catalog::merge_hdr_bracket -> .png and .tif + SQLite persistence across reopen.
    write_png(&dir.path().join("hdr_01_dark.png"), &dark_rgb);
    write_png(&dir.path().join("hdr_02_mid.png"), &mid_rgb);
    write_png(&dir.path().join("hdr_03_bright.png"), &bright_rgb);

    let mut catalog = Catalog::from_folder(dir.path()).expect("from_folder");
    assert_eq!(catalog.len(), 3);
    let ids: Vec<String> = catalog
        .photos()
        .iter()
        .map(|p| p.id().to_string())
        .collect();
    let id_refs: Vec<&str> = ids.iter().map(String::as_str).collect();

    let out_png = dir.path().join("merged_hdr.png");
    let merged_png = catalog
        .merge_hdr_bracket(&id_refs, &out_png, ExposureFusionConfig::default())
        .expect("merge_hdr_bracket png");
    assert!(out_png.exists(), "merged .png must exist on disk");
    assert_eq!((merged_png.width(), merged_png.height()), (96, 64));
    assert_eq!(merged_png.format(), "png");
    assert!(catalog.by_id(merged_png.id()).is_some());
    assert_eq!(catalog.len(), 4);
    let decoded_png = image::open(&out_png).expect("decode merged 16-bit PNG");
    assert!(matches!(decoded_png, DynamicImage::ImageRgb16(_)));
    assert_eq!((decoded_png.width(), decoded_png.height()), (96, 64));

    let out_tif = dir.path().join("merged_hdr.tif");
    let merged_tif = catalog
        .merge_hdr_bracket(&id_refs, &out_tif, ExposureFusionConfig::default())
        .expect("merge_hdr_bracket tif");
    assert!(out_tif.exists(), "merged .tif must exist on disk");
    assert_eq!((merged_tif.width(), merged_tif.height()), (96, 64));
    assert_eq!(merged_tif.format(), "tiff");
    assert!(catalog.by_id(merged_tif.id()).is_some());
    assert_eq!(catalog.len(), 5);
    let decoded_tif = image::open(&out_tif).expect("decode merged 16-bit TIFF");
    assert!(matches!(decoded_tif, DynamicImage::ImageRgb16(_)));
    assert_eq!((decoded_tif.width(), decoded_tif.height()), (96, 64));

    let dk_dir = dir.path().join(".darkknight");
    let reopened = Catalog::open(dk_dir.join("catalog.db"), dk_dir.join("cache"))
        .expect("reopen catalog after HDR merge");
    assert_eq!(reopened.len(), 5);
    assert_eq!(
        reopened
            .by_id(merged_png.id())
            .expect("merged PNG persisted")
            .file_name(),
        "merged_hdr.png"
    );
    assert_eq!(
        reopened
            .by_id(merged_tif.id())
            .expect("merged TIFF persisted")
            .file_name(),
        "merged_hdr.tif"
    );
}

#[test]
fn sdk_v42_exposure_fusion_handles_odd_dimensions_identical_frames_and_errors() {
    let dir = TempDir::new().expect("tempdir");

    // Odd dimensions (65x47): identical-frame fusion must reconstruct input accurately.
    let odd_rgb = ImageBuffer::from_fn(65, 47, |x, y| {
        let r = ((x * 3 + y * 2) % 220 + 18) as u8;
        let g = ((x * 2 + y * 4) % 200 + 25) as u8;
        let b = ((x + y * 5) % 210 + 20) as u8;
        Rgb([r, g, b])
    });
    let odd_dyn = DynamicImage::ImageRgb8(odd_rgb.clone());
    let fused_odd = fuse_exposure_bracket(&[&odd_dyn, &odd_dyn], ExposureFusionConfig::default())
        .expect("odd-dimension identical fusion");
    let DynamicImage::ImageRgb16(fused_buf) = fused_odd else {
        panic!("expected ImageRgb16");
    };
    assert_eq!(fused_buf.dimensions(), (65, 47));
    let mut max_err = 0.0f32;
    for y in 0..47 {
        for x in 0..65 {
            let src = odd_rgb.get_pixel(x, y);
            let dst = fused_buf.get_pixel(x, y);
            for ch in 0..3 {
                let err = (f32::from(src[ch]) / 255.0 - f32::from(dst[ch]) / 65535.0).abs();
                max_err = max_err.max(err);
            }
        }
    }
    assert!(
        max_err < 1e-3,
        "identical-frame odd-size pyramid fusion must preserve pixels (max_err={max_err:.6})"
    );

    // Validation errors: < 2 frames & mismatched dimensions.
    assert!(fuse_exposure_bracket(&[&odd_dyn], ExposureFusionConfig::default()).is_err());
    let wrong_dim = DynamicImage::ImageRgb8(ImageBuffer::from_pixel(64, 47, Rgb([128, 128, 128])));
    assert!(
        fuse_exposure_bracket(&[&odd_dyn, &wrong_dim], ExposureFusionConfig::default()).is_err()
    );

    // JPEG output path + catalog validation errors.
    write_png(&dir.path().join("odd_a.png"), &odd_rgb);
    write_png(&dir.path().join("odd_b.png"), &odd_rgb);
    let mut catalog = Catalog::from_folder(dir.path()).expect("from_folder");
    let ids: Vec<String> = catalog
        .photos()
        .iter()
        .map(|p| p.id().to_string())
        .collect();
    let out_jpg = dir.path().join("merged_hdr.jpg");
    assert!(catalog
        .merge_hdr_bracket(
            &[ids[0].as_str()],
            &out_jpg,
            ExposureFusionConfig::default()
        )
        .is_err());
    assert!(catalog
        .merge_hdr_bracket(
            &[ids[0].as_str(), "nonexistent-id"],
            &out_jpg,
            ExposureFusionConfig::default()
        )
        .is_err());
    let merged_jpg = catalog
        .merge_hdr_bracket(
            &[ids[0].as_str(), ids[1].as_str()],
            &out_jpg,
            ExposureFusionConfig::default(),
        )
        .expect("merge_hdr_bracket jpg");
    assert!(out_jpg.exists());
    assert_eq!(merged_jpg.format(), "jpeg");
    assert_eq!((merged_jpg.width(), merged_jpg.height()), (65, 47));
}

fn handheld_hdr_radiance(x: i32, y: i32) -> [f32; 3] {
    let h1 = (30 - (x - 40).abs()).max(0);
    let h2 = (22 - ((x - 122).abs() * 2) / 3).max(0);
    let sky_y = 56 - h1 - h2;
    let fg_y = 78 + ((x - 80) / 10).clamp(-8, 8);
    let in_tower = (74..88).contains(&x) && (18..74).contains(&y);
    let in_house = (26..52).contains(&x) && (72..98).contains(&y);

    if in_tower {
        // Dark vertical lighthouse spire contrasting sharply against the bright sky.
        [0.050, 0.055, 0.065]
    } else if y < sky_y {
        // Bright HDR sky with sun disc & cloud band (rich at -2 EV, clipped white at +2 EV).
        let sun_d2 = (x - 24) * (x - 24) + (y - 16) * (y - 16);
        if sun_d2 <= 100 {
            [2.30, 2.20, 1.90]
        } else if (104..148).contains(&x) && (12..24).contains(&y) {
            [1.95, 2.00, 2.15]
        } else {
            [1.10, 1.35, 1.75]
        }
    } else if y < fg_y || in_house {
        // Mid-tone sunlit cliff & stone house where the 50th-percentile median sits across -2..+2 EV.
        let t = (x.clamp(0, 159) as f32 / 160.0) * 0.04 + (y.clamp(0, 119) as f32 / 120.0) * 0.02;
        [0.21 + t, 0.19 + t, 0.15 + t]
    } else if (102..136).contains(&x) && (88..110).contains(&y) {
        // Textured dark stone block (crushed at -2 EV, detailed at +2 EV).
        if ((x - 102) / 4 + (y - 88) / 4) % 2 == 0 {
            [0.080, 0.072, 0.055]
        } else {
            [0.026, 0.030, 0.022]
        }
    } else {
        // Shadowed foreground terrain.
        [0.045, 0.055, 0.035]
    }
}

fn render_handheld_hdr_frame(
    w: u32,
    h: u32,
    exposure_scale: f32,
    shift_x: i32,
    shift_y: i32,
) -> DynamicImage {
    let buf = ImageBuffer::from_fn(w, h, |x, y| {
        // Shifting frame content by (+shift_x, +shift_y) samples scene(x - shift_x, y - shift_y).
        let rad = handheld_hdr_radiance(x as i32 - shift_x, y as i32 - shift_y);
        let q = |c: f32| -> u8 { ((c * exposure_scale).clamp(0.0, 1.0) * 255.0).round() as u8 };
        Rgb([q(rad[0]), q(rad[1]), q(rad[2])])
    });
    DynamicImage::ImageRgb8(buf)
}

fn interior_rgb16_mse(a: &DynamicImage, b: &DynamicImage, margin: u32) -> f64 {
    let (a16, b16) = (a.to_rgb16(), b.to_rgb16());
    assert_eq!(a16.dimensions(), b16.dimensions());
    let (w, h) = a16.dimensions();
    let mut sum_sq = 0.0f64;
    let mut count = 0u64;
    for y in margin..(h - margin) {
        for x in margin..(w - margin) {
            let (pa, pb) = (a16.get_pixel(x, y), b16.get_pixel(x, y));
            for ch in 0..3 {
                let d = (f64::from(pa[ch]) - f64::from(pb[ch])) / 65535.0;
                sum_sq += d * d;
                count += 1;
            }
        }
    }
    sum_sq / count.max(1) as f64
}

#[test]
fn sdk_v43_ward_mtb_aligns_handheld_shifted_exposure_bracket_without_ghosting() {
    // 1. Unit sanity on compute_mtb_and_exclusion + shift_rgb_plane_clamped + legacy serde defaults.
    let sample_luma = [10u8, 48, 50, 52, 200];
    let (mtb, excl) = compute_mtb_and_exclusion(&sample_luma, 4);
    assert_eq!(mtb, vec![0, 0, 0, 1, 1]);
    assert_eq!(excl, vec![1, 0, 0, 0, 1]);

    let legacy_json = r#"{"contrast_weight":1.0,"saturation_weight":1.0,"well_exposedness_weight":1.0,"exposure_sigma":0.2,"pyramid_levels":0}"#;
    let deserialized: ExposureFusionConfig =
        serde_json::from_str(legacy_json).expect("backward-compatible serde default");
    assert!(deserialized.align_frames);
    assert_eq!(deserialized.max_align_shift_px, 32);

    // 2. Build 160x120 3-shot HDR landscape at -2 EV (0.25x), 0 EV (1.0x), and +2 EV (4.0x).
    let (w, h) = (160u32, 120u32);
    let dark_gt = render_handheld_hdr_frame(w, h, 0.25, 0, 0);
    let mid = render_handheld_hdr_frame(w, h, 1.0, 0, 0);
    let bright_gt = render_handheld_hdr_frame(w, h, 4.0, 0, 0);

    // Simulate handheld camera shake: -2 EV shifted (+7, -5) px, +2 EV shifted (-6, +4) px.
    let dark_shifted = render_handheld_hdr_frame(w, h, 0.25, 7, -5);
    let bright_shifted = render_handheld_hdr_frame(w, h, 4.0, -6, 4);

    // 3. Ward MTB must recover the exact inverse alignment shifts within <= 1 px across ±2 EV.
    let (dark_dx, dark_dy) = estimate_mtb_shift(&mid, &dark_shifted, 32);
    assert!(
        (dark_dx - (-7)).abs() <= 1 && (dark_dy - 5).abs() <= 1,
        "expected dark alignment shift near (-7, +5), got ({dark_dx}, {dark_dy})"
    );
    let (bright_dx, bright_dy) = estimate_mtb_shift(&mid, &bright_shifted, 32);
    assert!(
        (bright_dx - 6).abs() <= 1 && (bright_dy - (-4)).abs() <= 1,
        "expected bright alignment shift near (+6, -4), got ({bright_dx}, {bright_dy})"
    );

    // Verify align_bracket_planes selects the middle-median (0 EV) anchor regardless of order
    // and shift_rgb_plane_clamped produces zero black borders.
    let to_plane = |img: &DynamicImage| -> Vec<[f32; 3]> {
        img.to_rgb8()
            .as_raw()
            .chunks_exact(3)
            .map(|c| {
                [
                    c[0] as f32 / 255.0,
                    c[1] as f32 / 255.0,
                    c[2] as f32 / 255.0,
                ]
            })
            .collect()
    };
    let planes = vec![
        to_plane(&dark_shifted),
        to_plane(&bright_shifted),
        to_plane(&mid),
    ];
    let (aligned_planes, shifts) = align_bracket_planes(&planes, w as usize, h as usize, 32);
    assert_eq!(shifts[2], (0, 0), "0 EV middle-median frame must be anchor");
    assert!(
        (shifts[0].0 + 7).abs() <= 1 && (shifts[0].1 - 5).abs() <= 1,
        "unexpected dark plane shift: {:?}",
        shifts[0]
    );
    assert!(
        (shifts[1].0 - 6).abs() <= 1 && (shifts[1].1 + 4).abs() <= 1,
        "unexpected bright plane shift: {:?}",
        shifts[1]
    );
    let clamped =
        shift_rgb_plane_clamped(&planes[0], w as usize, h as usize, shifts[0].0, shifts[0].1);
    assert_eq!(clamped.len(), (w * h) as usize);
    assert_eq!(clamped[0], aligned_planes[0][0]);
    // Top-right sky border must be edge-clamped sky, never black [0, 0, 0].
    let top_right = clamped[(w as usize) - 1];
    assert!(
        top_right[0] > 0.15 && top_right[2] > 0.25,
        "edge-clamped shift must not introduce black border pixels (got {top_right:?})"
    );

    // 4. Compare Mertens fusion with align_frames: true vs false against unshifted ground truth.
    let ground_truth = fuse_exposure_bracket(
        &[&dark_gt, &mid, &bright_gt],
        ExposureFusionConfig {
            align_frames: false,
            ..ExposureFusionConfig::default()
        },
    )
    .expect("ground-truth unshifted fusion");

    let fused_unaligned = fuse_exposure_bracket(
        &[&dark_shifted, &mid, &bright_shifted],
        ExposureFusionConfig {
            align_frames: false,
            ..ExposureFusionConfig::default()
        },
    )
    .expect("unaligned shifted fusion");

    let fused_aligned = fuse_exposure_bracket(
        &[&dark_shifted, &mid, &bright_shifted],
        ExposureFusionConfig {
            align_frames: true,
            max_align_shift_px: 32,
            ..ExposureFusionConfig::default()
        },
    )
    .expect("Ward-MTB aligned fusion");

    let mse_unaligned = interior_rgb16_mse(&ground_truth, &fused_unaligned, 12);
    let mse_aligned = interior_rgb16_mse(&ground_truth, &fused_aligned, 12);
    assert!(
        mse_unaligned > 0.002,
        "unaligned handheld bracket should show significant ghosting MSE (got {mse_unaligned:.6})"
    );
    assert!(
        mse_aligned * 10.0 < mse_unaligned && mse_aligned < 0.0005,
        "Ward MTB aligned fusion must dramatically suppress ghosting (aligned={mse_aligned:.6}, unaligned={mse_unaligned:.6})"
    );
}

#[test]
fn sdk_v44_ward_mtb_edge_cases_small_odd_and_two_shot_brackets() {
    // 1. Small frames (16x16) with align_frames: true fuse cleanly without panic (shift == (0, 0)).
    let small_dark = DynamicImage::ImageRgb8(make_hdr_bracket_frame(16, 16, 0.25));
    let small_mid = DynamicImage::ImageRgb8(make_hdr_bracket_frame(16, 16, 1.0));
    assert_eq!(
        estimate_mtb_shift(&small_mid, &small_dark, 32),
        (0, 0),
        "unshifted 16x16 bracket must report (0, 0) shift"
    );
    let small_fused_aligned = fuse_exposure_bracket(
        &[&small_dark, &small_mid],
        ExposureFusionConfig {
            align_frames: true,
            max_align_shift_px: 32,
            ..ExposureFusionConfig::default()
        },
    )
    .expect("16x16 bracket with align_frames: true must fuse without panic");
    let small_fused_unaligned = fuse_exposure_bracket(
        &[&small_dark, &small_mid],
        ExposureFusionConfig {
            align_frames: false,
            ..ExposureFusionConfig::default()
        },
    )
    .expect("16x16 bracket with align_frames: false must fuse cleanly");
    assert!(matches!(small_fused_aligned, DynamicImage::ImageRgb16(_)));
    assert_eq!(
        (small_fused_aligned.width(), small_fused_aligned.height()),
        (16, 16)
    );
    assert_eq!(
        small_fused_aligned.to_rgb16().as_raw(),
        small_fused_unaligned.to_rgb16().as_raw(),
        "16x16 frames skip alignment (shift == (0, 0)) and fuse identically"
    );

    // 2. Odd-dimension (97x73) 2-shot handheld bracket shifted by (+4, -3) px aligns within <= 1 px
    //    and fuses cleanly to ImageRgb16 (97x73).
    let render_scaled_hdr =
        |w: u32, h: u32, exposure_scale: f32, shift_x: i32, shift_y: i32| -> DynamicImage {
            let buf = ImageBuffer::from_fn(w, h, |x, y| {
                let sx = ((x as i32 - shift_x) * 160).div_euclid(w as i32);
                let sy = ((y as i32 - shift_y) * 120).div_euclid(h as i32);
                let rad = handheld_hdr_radiance(sx, sy);
                let q =
                    |c: f32| -> u8 { ((c * exposure_scale).clamp(0.0, 1.0) * 255.0).round() as u8 };
                Rgb([q(rad[0]), q(rad[1]), q(rad[2])])
            });
            DynamicImage::ImageRgb8(buf)
        };

    let (odd_w, odd_h) = (97u32, 73u32);
    let mid_odd = render_scaled_hdr(odd_w, odd_h, 1.0, 0, 0);
    let dark_odd_gt = render_scaled_hdr(odd_w, odd_h, 0.25, 0, 0);
    let dark_odd_shifted = render_scaled_hdr(odd_w, odd_h, 0.25, 4, -3);

    let (odd_dx, odd_dy) = estimate_mtb_shift(&mid_odd, &dark_odd_shifted, 32);
    assert!(
        (odd_dx - (-4)).abs() <= 1 && (odd_dy - 3).abs() <= 1,
        "expected odd-dimension 97x73 alignment shift near (-4, +3), got ({odd_dx}, {odd_dy})"
    );

    let to_plane = |img: &DynamicImage| -> Vec<[f32; 3]> {
        img.to_rgb8()
            .as_raw()
            .chunks_exact(3)
            .map(|c| {
                [
                    f32::from(c[0]) / 255.0,
                    f32::from(c[1]) / 255.0,
                    f32::from(c[2]) / 255.0,
                ]
            })
            .collect()
    };
    let two_shot_planes = [to_plane(&mid_odd), to_plane(&dark_odd_shifted)];
    let (aligned_two_shot, two_shot_shifts) =
        align_bracket_planes(&two_shot_planes, odd_w as usize, odd_h as usize, 32);
    assert_eq!(aligned_two_shot.len(), 2);
    assert_eq!(
        two_shot_shifts[0],
        (0, 0),
        "0 EV frame closer to luma 128 must anchor 2-shot bracket"
    );
    assert!(
        (two_shot_shifts[1].0 + 4).abs() <= 1 && (two_shot_shifts[1].1 - 3).abs() <= 1,
        "unexpected 2-shot odd-dimension plane shift: {:?}",
        two_shot_shifts[1]
    );

    // 3. align_frames: false leaves shifted frames unaligned while align_frames: true aligns them.
    let odd_gt = fuse_exposure_bracket(
        &[&mid_odd, &dark_odd_gt],
        ExposureFusionConfig {
            align_frames: false,
            ..ExposureFusionConfig::default()
        },
    )
    .expect("odd-dimension ground truth fusion");
    let odd_unaligned = fuse_exposure_bracket(
        &[&mid_odd, &dark_odd_shifted],
        ExposureFusionConfig {
            align_frames: false,
            ..ExposureFusionConfig::default()
        },
    )
    .expect("odd-dimension unaligned fusion");
    let odd_aligned = fuse_exposure_bracket(
        &[&mid_odd, &dark_odd_shifted],
        ExposureFusionConfig {
            align_frames: true,
            max_align_shift_px: 32,
            ..ExposureFusionConfig::default()
        },
    )
    .expect("odd-dimension aligned fusion");

    assert!(matches!(odd_aligned, DynamicImage::ImageRgb16(_)));
    assert_eq!((odd_aligned.width(), odd_aligned.height()), (odd_w, odd_h));
    assert!(matches!(odd_unaligned, DynamicImage::ImageRgb16(_)));
    assert_eq!(
        (odd_unaligned.width(), odd_unaligned.height()),
        (odd_w, odd_h)
    );

    let odd_mse_unaligned = interior_rgb16_mse(&odd_gt, &odd_unaligned, 8);
    let odd_mse_aligned = interior_rgb16_mse(&odd_gt, &odd_aligned, 8);
    let odd_false_vs_true_mse = interior_rgb16_mse(&odd_unaligned, &odd_aligned, 8);
    assert!(
        odd_mse_unaligned > 0.001 && odd_false_vs_true_mse > 0.001,
        "align_frames: false must leave shifted 97x73 frames unaligned (mse_unaligned={odd_mse_unaligned:.6}, diff={odd_false_vs_true_mse:.6})"
    );
    assert!(
        odd_mse_aligned * 5.0 < odd_mse_unaligned && odd_mse_aligned < 0.0005,
        "align_frames: true must align shifted 97x73 2-shot bracket (aligned={odd_mse_aligned:.6}, unaligned={odd_mse_unaligned:.6})"
    );

    // 4. Flat solid-color frames (zero exclusion pixels) return (0, 0) safely with zero NaN/div-by-zero.
    let flat_luma = [128u8; 64 * 64];
    let (flat_mtb, flat_excl) = compute_mtb_and_exclusion(&flat_luma, 4);
    assert!(
        flat_mtb.iter().all(|&b| b == 0) && flat_excl.iter().all(|&e| e == 0),
        "flat solid-color luma must produce zero exclusion pixels"
    );

    let flat_dark = DynamicImage::ImageRgb8(ImageBuffer::from_pixel(64, 64, Rgb([40, 40, 40])));
    let flat_mid = DynamicImage::ImageRgb8(ImageBuffer::from_pixel(64, 64, Rgb([128, 128, 128])));
    let flat_bright =
        DynamicImage::ImageRgb8(ImageBuffer::from_pixel(64, 64, Rgb([235, 235, 235])));
    assert_eq!(estimate_mtb_shift(&flat_mid, &flat_dark, 32), (0, 0));
    assert_eq!(estimate_mtb_shift(&flat_mid, &flat_bright, 32), (0, 0));

    let flat_planes = [
        vec![[40.0 / 255.0; 3]; 64 * 64],
        vec![[128.0 / 255.0; 3]; 64 * 64],
        vec![[235.0 / 255.0; 3]; 64 * 64],
    ];
    let (flat_aligned_planes, flat_shifts) = align_bracket_planes(&flat_planes, 64, 64, 32);
    assert_eq!(flat_shifts, [(0, 0), (0, 0), (0, 0)]);
    assert!(
        flat_aligned_planes
            .iter()
            .flatten()
            .all(|px| px[0].is_finite() && px[1].is_finite() && px[2].is_finite()),
        "aligned flat planes must contain only finite RGB values"
    );

    let fused_flat = fuse_exposure_bracket(
        &[&flat_dark, &flat_mid, &flat_bright],
        ExposureFusionConfig {
            align_frames: true,
            max_align_shift_px: 32,
            ..ExposureFusionConfig::default()
        },
    )
    .expect("fusing flat solid-color frames must succeed cleanly without NaN");
    let DynamicImage::ImageRgb16(flat_rgb16) = fused_flat else {
        panic!("expected ImageRgb16 for fused flat solid-color frames");
    };
    assert_eq!(flat_rgb16.dimensions(), (64, 64));
    let center_px = flat_rgb16.get_pixel(32, 32).0;
    assert!(
        (20_000..=46_000).contains(&center_px[0])
            && (20_000..=46_000).contains(&center_px[1])
            && (20_000..=46_000).contains(&center_px[2]),
        "fused flat solid bracket should remain well-exposed near mid-gray, got {center_px:?}"
    );
}
