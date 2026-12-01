use std::path::Path;

use chrono::Utc;
use darkknight_lib::db::CatalogDb;
use darkknight_lib::models::{ColorLabel, EditSettings, ExifData, Flag, PhotoRecord};
use darkknight_lib::sdk::{Catalog, ExportConfig, SimilarityConfig};
use image::{ImageBuffer, Rgb, RgbImage};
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
