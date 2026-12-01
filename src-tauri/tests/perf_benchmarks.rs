use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime};

/// Serializes heavy 24MP Rayon benchmarks so parallel `cargo test` threads
/// never starve each other for CPU cores / memory bandwidth.
static RAYON_BENCH_LOCK: Mutex<()> = Mutex::new(());

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine;
use image::{DynamicImage, Rgb, RgbImage};
use rayon::prelude::*;
use rusqlite::{params, Connection};
use tempfile::TempDir;

use darkknight_lib::db::CatalogDb;
use darkknight_lib::imaging::{
    apply_edits_to_image_owned, apply_edits_to_rgb, compute_disk_cache_bytes,
    enforce_disk_cache_limit, get_or_generate_thumbnail, is_cache_entry_fresh, spatial_radius_px,
    thumbnail_cache_path,
};
use darkknight_lib::migrations::CURRENT_SCHEMA_VERSION;
use darkknight_lib::models::{
    ColorLabel, EditSettings, ExifData, Flag, FlagFilter, HslAdjustments, ListPhotosFilter,
    PhotoRecord,
};
use darkknight_lib::raw::{compute_canon_eos_r50_cam_to_srgb, demosaic_bayer_with_matrix};

fn build_synthetic_rgb(width: u32, height: u32) -> DynamicImage {
    let w = width as usize;
    let h = height as usize;
    let mut raw = vec![0u8; w * h * 3];
    raw.par_chunks_mut(w * 3).enumerate().for_each(|(y, row)| {
        let g_val = (40 + ((y * 140) / h.max(1))) as u8;
        for x in 0..w {
            let r_val = (50 + ((x * 150) / w.max(1))) as u8;
            let b_val = (180 - (((x + y) * 100) / (w + h).max(1))) as u8;
            let i = x * 3;
            row[i] = r_val;
            row[i + 1] = g_val;
            row[i + 2] = b_val;
        }
    });
    DynamicImage::ImageRgb8(RgbImage::from_raw(width, height, raw).expect("valid RGB buffer"))
}

#[test]
fn bench_24mp_full_pipeline_rayon_export() {
    let _guard = RAYON_BENCH_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    assert_eq!(spatial_radius_px(6000, 4000), 12);
    #[cfg(debug_assertions)]
    let (width, height) = (1200_u32, 800_u32);
    #[cfg(not(debug_assertions))]
    let (width, height) = (6000_u32, 4000_u32);

    let img = build_synthetic_rgb(width, height);
    let mut hsl = HslAdjustments::default();
    hsl.blue.s = 25.0;
    hsl.orange.l = 12.0;

    let edits = EditSettings {
        temperature: 14.0,
        tint: -4.0,
        exposure: 0.35,
        contrast: 18.0,
        highlights: -25.0,
        shadows: 20.0,
        whites: 8.0,
        blacks: -10.0,
        vibrance: 22.0,
        saturation: 6.0,
        clarity: 35.0,
        dehaze: 15.0,
        vignette: -30.0,
        curve_highlights: -12.0,
        curve_lights: 8.0,
        curve_darks: -6.0,
        curve_shadows: 10.0,
        hsl,
        split_highlight_hue: 42.0,
        split_highlight_sat: 28.0,
        split_shadow_hue: 215.0,
        split_shadow_sat: 32.0,
        split_balance: 5.0,
        sharpness: 30.0,
        grain_amount: 18.0,
        ..Default::default()
    };

    let start = Instant::now();
    let edited = apply_edits_to_image_owned(img, &edits);
    let elapsed_ms = start.elapsed().as_secs_f64() * 1000.0;

    println!(
        "{{\"benchmark\":\"24mp_full_pipeline\",\"width\":{},\"height\":{},\"elapsed_ms\":{:.2},\"budget_ms\":1000}}",
        width, height, elapsed_ms
    );

    assert_eq!(edited.width(), width);
    assert_eq!(edited.height(), height);
    let rgb = edited.to_rgb8();
    assert_ne!(
        rgb.get_pixel(0, 0).0,
        rgb.get_pixel(width / 2, height / 2).0,
        "24MP processed image must retain tonal variation"
    );

    #[cfg(not(debug_assertions))]
    assert!(
        elapsed_ms <= 1000.0,
        "24MP full-pipeline Rayon export exceeded 1000 ms budget: {:.2} ms",
        elapsed_ms
    );
}

#[test]
fn test_exposure_zero_fast_path_parity() {
    let mut hsl = HslAdjustments::default();
    hsl.red.h = 15.0;
    hsl.green.s = -20.0;

    let fast_edits = EditSettings {
        temperature: 18.0,
        tint: -6.0,
        exposure: 0.0,
        contrast: 22.0,
        highlights: -15.0,
        shadows: 25.0,
        whites: 10.0,
        blacks: -8.0,
        vibrance: 16.0,
        saturation: -12.0,
        dehaze: 20.0,
        curve_lights: 15.0,
        curve_darks: -10.0,
        hsl,
        ..Default::default()
    };

    // Tiny non-zero exposure just above 1e-6 threshold forces the powf(2.2)/powf(1/2.2) branch.
    let mut gamma_edits = fast_edits.clone();
    gamma_edits.exposure = 1e-5;

    let mut max_delta: f32 = 0.0;
    for r_i in (0..=255).step_by(17) {
        for g_i in (0..=255).step_by(17) {
            for b_i in (0..=255).step_by(17) {
                let r = r_i as f32 / 255.0;
                let g = g_i as f32 / 255.0;
                let b = b_i as f32 / 255.0;
                let (fr, fg, fb) = apply_edits_to_rgb(r, g, b, &fast_edits);
                let (gr, gg, gb) = apply_edits_to_rgb(r, g, b, &gamma_edits);
                max_delta = max_delta
                    .max((fr - gr).abs())
                    .max((fg - gg).abs())
                    .max((fb - gb).abs());
            }
        }
    }

    assert!(
        max_delta < 5e-4,
        "Exposure == 0.0 fast-path drifted from gamma path by {:.6}",
        max_delta
    );

    // Pure identity preserves exact input channels without powf rounding error.
    let identity = EditSettings::default();
    let (ir, ig, ib) = apply_edits_to_rgb(0.25, 0.5, 0.75, &identity);
    assert_eq!((ir, ig, ib), (0.25, 0.5, 0.75));
}

#[test]
fn bench_1000_photo_batched_sqlite_import_and_query() {
    let tmp = TempDir::new().expect("failed to create temp dir");
    let db_path = tmp.path().join("bench_catalog.db");
    let db = CatalogDb::open(&db_path).expect("failed to open CatalogDb");

    let mut records = Vec::with_capacity(1000);
    for i in 0..1000usize {
        let folder_idx = i % 5;
        let rating = (i % 6) as u8;
        let flag = match i % 3 {
            0 => Flag::Pick,
            1 => Flag::None,
            _ => Flag::Reject,
        };
        let color_label = match i % 6 {
            0 => ColorLabel::Red,
            1 => ColorLabel::Yellow,
            2 => ColorLabel::Green,
            3 => ColorLabel::Blue,
            4 => ColorLabel::Purple,
            _ => ColorLabel::None,
        };
        records.push(PhotoRecord {
            id: format!("bench-photo-{:04}", i),
            file_path: format!("C:\\Shoots\\Set{}\\IMG_{:04}.jpg", folder_idx, i),
            file_name: format!("IMG_{:04}.jpg", i),
            folder_path: format!("C:\\Shoots\\Set{}", folder_idx),
            width: 6000,
            height: 4000,
            file_size: 8_500_000,
            format: "jpeg".to_string(),
            captured_at: Some(format!(
                "2026-05-{:02}T{:02}:{:02}:00Z",
                (i % 28) + 1,
                (i / 60) % 24,
                i % 60
            )),
            imported_at: "2026-06-01T12:00:00Z".to_string(),
            rating,
            flag,
            color_label,
            exif: ExifData::default(),
            edits: EditSettings::default(),
            is_virtual_copy: false,
            parent_photo_id: None,
            copy_name: None,
            keywords: Vec::new(),
            iptc: None,
            stack_id: None,
            stack_order: 0,
        });
    }

    let import_start = Instant::now();
    let inserted = db
        .insert_photos_batch(&records)
        .expect("batched insert of 1000 photos failed");
    let import_ms = import_start.elapsed().as_secs_f64() * 1000.0;
    assert_eq!(inserted.len(), 1000);

    // Re-inserting same batch must deduplicate cleanly with 0 new rows.
    let dupes = db
        .insert_photos_batch(&records)
        .expect("duplicate batch insert failed");
    assert_eq!(dupes.len(), 0);

    let filter = ListPhotosFilter {
        min_rating: Some(3),
        flag: Some(FlagFilter::Pick),
        color_label: None,
        search_query: Some("IMG_".to_string()),
        folder_path: Some("C:\\Shoots\\Set0".to_string()),
        collection_id: None,
        keyword: None,
        smart_collection_id: None,
        ..Default::default()
    };

    let query_start = Instant::now();
    let matched = db
        .list_photos(Some(&filter))
        .expect("filtered list_photos failed");
    let query_ms = query_start.elapsed().as_secs_f64() * 1000.0;
    assert!(!matched.is_empty());
    assert!(matched
        .iter()
        .all(|p| p.rating >= 3 && p.flag == Flag::Pick && p.folder_path == "C:\\Shoots\\Set0"));

    // Verify S4.5 indexes exist in SQLite schema.
    let conn = Connection::open(&db_path).expect("failed to reopen db");
    let has_folder_idx: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = 'idx_photos_folder_path'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    let has_sort_idx: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = 'idx_photos_sort_order'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(has_folder_idx, 1, "idx_photos_folder_path must exist");
    assert_eq!(has_sort_idx, 1, "idx_photos_sort_order must exist");

    println!(
        "{{\"benchmark\":\"sqlite_1000_photos\",\"import_ms\":{:.2},\"import_budget_ms\":1500,\"query_ms\":{:.2},\"query_budget_ms\":15,\"matched\":{}}}",
        import_ms,
        query_ms,
        matched.len()
    );

    #[cfg(not(debug_assertions))]
    {
        assert!(
            import_ms <= 1500.0,
            "1,000-photo batched SQLite import exceeded 1500 ms budget: {:.2} ms",
            import_ms
        );
        assert!(
            query_ms <= 15.0,
            "1,000-photo filtered list_photos exceeded 15 ms budget: {:.2} ms",
            query_ms
        );
    }
}

#[test]
fn test_disk_cache_lru_eviction_and_mtime_invalidation() {
    let tmp = TempDir::new().expect("failed to create temp dir");
    let cache_dir = tmp.path().join("cache");
    let thumbs_dir = cache_dir.join("thumbs");
    let previews_dir = cache_dir.join("previews");
    fs::create_dir_all(&thumbs_dir).unwrap();
    fs::create_dir_all(&previews_dir).unwrap();

    let base_time = SystemTime::now() - Duration::from_secs(600);
    let payload = vec![0xAB_u8; 4096];

    // Write 6 cache files (24 KB total) with strictly increasing modification times.
    let mut paths = Vec::new();
    for i in 0..6u64 {
        let p = if i % 2 == 0 {
            thumbs_dir.join(format!("item_{}.jpg", i))
        } else {
            previews_dir.join(format!("item_{}.jpg", i))
        };
        let mut f = File::create(&p).unwrap();
        f.write_all(&payload).unwrap();
        f.flush().unwrap();
        f.set_modified(base_time + Duration::from_secs(i * 30))
            .unwrap();
        paths.push(p);
    }

    assert_eq!(compute_disk_cache_bytes(&cache_dir), 6 * 4096);

    // Enforce 10 KB cap -> must evict the 4 oldest files, leaving the 2 newest (8 KB <= 10 KB).
    let evicted = enforce_disk_cache_limit(&cache_dir, 10_000).expect("LRU eviction failed");
    assert_eq!(evicted, 4);
    assert!(compute_disk_cache_bytes(&cache_dir) <= 10_000);
    for (idx, p) in paths.iter().enumerate() {
        if idx < 4 {
            assert!(!p.exists(), "Older cache entry {} should be evicted", idx);
        } else {
            assert!(p.exists(), "Newer cache entry {} should be retained", idx);
        }
    }

    // Verify source mtime-based invalidation regenerates stale thumbnails automatically.
    let media_dir = TempDir::new().unwrap();
    let img_path = media_dir.path().join("mutable_photo.png");
    DynamicImage::ImageRgb8(RgbImage::from_pixel(64, 64, Rgb([230, 30, 30])))
        .save(&img_path)
        .unwrap();

    let photo = PhotoRecord {
        id: "mtime-test-photo".to_string(),
        file_path: img_path.to_string_lossy().to_string(),
        file_name: "mutable_photo.png".to_string(),
        folder_path: media_dir.path().to_string_lossy().to_string(),
        width: 64,
        height: 64,
        file_size: 1024,
        format: "png".to_string(),
        captured_at: None,
        imported_at: "2026-06-01T12:00:00Z".to_string(),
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

    let first_resp = get_or_generate_thumbnail(&photo, &cache_dir).unwrap();
    let thumb_path = thumbnail_cache_path(&cache_dir, &photo.id);
    assert!(is_cache_entry_fresh(&thumb_path, &img_path));

    let first_b64 = first_resp
        .data_url
        .strip_prefix("data:image/jpeg;base64,")
        .unwrap();
    let first_img = image::load_from_memory(&BASE64_STANDARD.decode(first_b64).unwrap())
        .unwrap()
        .to_rgb8();
    let first_px = first_img.get_pixel(32, 32).0;
    assert!(
        first_px[0] > 180 && first_px[2] < 80,
        "Initial thumb should be red"
    );

    // Overwrite source file with solid blue and push its mtime into the future.
    DynamicImage::ImageRgb8(RgbImage::from_pixel(64, 64, Rgb([25, 40, 235])))
        .save(&img_path)
        .unwrap();
    let future_mtime = SystemTime::now() + Duration::from_secs(10);
    OpenOptions::new()
        .write(true)
        .open(&img_path)
        .unwrap()
        .set_modified(future_mtime)
        .unwrap();

    assert!(
        !is_cache_entry_fresh(&thumb_path, &img_path),
        "Cache entry must be marked stale after source file mtime advances"
    );

    let second_resp = get_or_generate_thumbnail(&photo, &cache_dir).unwrap();
    let second_b64 = second_resp
        .data_url
        .strip_prefix("data:image/jpeg;base64,")
        .unwrap();
    let second_img = image::load_from_memory(&BASE64_STANDARD.decode(second_b64).unwrap())
        .unwrap()
        .to_rgb8();
    let second_px = second_img.get_pixel(32, 32).0;
    assert!(
        second_px[2] > 180 && second_px[0] < 80,
        "Regenerated thumb must reflect updated blue source pixels, got {:?}",
        second_px
    );
}

#[test]
fn test_pragma_user_version_migrations_and_backup_idempotency() {
    // 1. Fresh DB sets PRAGMA user_version == CURRENT_SCHEMA_VERSION without creating a .bak file.
    let fresh_tmp = TempDir::new().unwrap();
    let fresh_db_path = fresh_tmp.path().join("fresh.db");
    let fresh_db = CatalogDb::open(&fresh_db_path).expect("fresh open failed");
    assert_eq!(fresh_db.schema_version().unwrap(), CURRENT_SCHEMA_VERSION);
    let fresh_baks: Vec<_> = fs::read_dir(fresh_tmp.path())
        .unwrap()
        .flatten()
        .filter(|e| e.file_name().to_string_lossy().ends_with(".bak"))
        .collect();
    assert!(fresh_baks.is_empty(), "Fresh DB must not create .bak files");
    drop(fresh_db);

    // 2. Legacy Sprint 1-3 DB (user_version == 0, no is_virtual_copy) upgrades cleanly + creates .bak.
    let legacy_tmp = TempDir::new().unwrap();
    let legacy_db_path = legacy_tmp.path().join("catalog.db");
    {
        let conn = Connection::open(&legacy_db_path).unwrap();
        conn.execute_batch(
            "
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
            ) VALUES (?1, ?2, 'old.jpg', 'C:\\Old', 1000, 800, 4096, 'jpeg',
                      '2025-01-01T00:00:00Z', '2025-01-02T00:00:00Z',
                      4, 'pick', 'green', '{}', '{\"contrast\": 15}')",
            params!["legacy-1", "C:\\Old\\old.jpg"],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO snapshots (id, photo_id, name, edits_json, created_at)
             VALUES ('snap-1', 'legacy-1', 'V1 Look', '{\"contrast\": 15}', '2025-01-02T00:01:00Z')",
            [],
        )
        .unwrap();
    }

    let migrated = CatalogDb::open(&legacy_db_path).expect("legacy migration failed");
    assert_eq!(migrated.schema_version().unwrap(), CURRENT_SCHEMA_VERSION);

    let baks_after_first: Vec<_> = fs::read_dir(legacy_tmp.path())
        .unwrap()
        .flatten()
        .filter(|e| e.file_name().to_string_lossy().ends_with(".bak"))
        .collect();
    assert_eq!(
        baks_after_first.len(),
        1,
        "Upgrading existing non-empty DB must create exactly one pre-migration .bak backup"
    );
    assert!(
        baks_after_first[0].metadata().unwrap().len() > 0,
        "Pre-migration .bak backup must be non-empty"
    );

    let photos = migrated.list_photos(None).unwrap();
    assert_eq!(photos.len(), 1);
    assert_eq!(photos[0].id, "legacy-1");
    assert_eq!(photos[0].edits.contrast, 15.0);
    assert_eq!(migrated.list_snapshots("legacy-1").unwrap().len(), 1);
    let vc = migrated.create_virtual_copy("legacy-1", None).unwrap();
    assert!(vc.is_virtual_copy);
    drop(migrated);

    // 3. Re-opening migrated DB must be 100% idempotent (no second .bak created).
    let reopened = CatalogDb::open(&legacy_db_path).expect("second open failed");
    assert_eq!(reopened.schema_version().unwrap(), CURRENT_SCHEMA_VERSION);
    let baks_after_second: Vec<_> = fs::read_dir(legacy_tmp.path())
        .unwrap()
        .flatten()
        .filter(|e| e.file_name().to_string_lossy().ends_with(".bak"))
        .collect();
    assert_eq!(
        baks_after_second.len(),
        1,
        "Idempotent re-open must not create additional .bak files"
    );
    assert_eq!(reopened.list_photos(None).unwrap().len(), 2);
}

#[test]
fn bench_24mp_eos_r50_raw_mhc_color_matrix_lut() {
    let _guard = RAYON_BENCH_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    #[cfg(debug_assertions)]
    let (width, height) = (1200usize, 800usize);
    #[cfg(not(debug_assertions))]
    let (width, height) = (6000usize, 4000usize);
    let cfa = rawler::CFA::new("RGGB");
    let black = [512.0_f32; 4];
    let white = [16383.0_f32; 4];
    let wb = [2.15_f32, 1.0, 1.62, 1.0];
    let r50_mat = compute_canon_eos_r50_cam_to_srgb();

    // Synthesize a 24MP 14-bit Bayer sensor mosaic in parallel
    let mut samples = vec![0.0_f32; width * height];
    samples
        .par_chunks_mut(width)
        .enumerate()
        .for_each(|(y, row)| {
            let gy = (y as f32) / (height as f32);
            for (x, slot) in row.iter_mut().enumerate() {
                let gx = (x as f32) / (width as f32);
                let norm = (0.15 + 0.65 * gx * 0.5 + 0.65 * gy * 0.5).clamp(0.0, 1.0);
                *slot = 512.0 + norm * (16383.0 - 512.0);
            }
        });

    let start = Instant::now();
    let rgb = demosaic_bayer_with_matrix(
        &samples,
        width,
        height,
        Some(&cfa),
        black,
        white,
        wb,
        r50_mat,
    )
    .expect("24MP 5x5 MHC + EOS R50 ColorMatrix2 decode must succeed");
    let elapsed_ms = start.elapsed().as_secs_f64() * 1000.0;

    println!(
        "{{\"benchmark\":\"24mp_raw_mhc_r50\",\"width\":{},\"height\":{},\"elapsed_ms\":{:.2},\"budget_ms\":180}}",
        width, height, elapsed_ms
    );

    assert_eq!(rgb.dimensions(), (width as u32, height as u32));
    assert_ne!(
        rgb.get_pixel(width as u32 / 10, height as u32 / 10).0,
        rgb.get_pixel((width as u32 * 9) / 10, (height as u32 * 9) / 10)
            .0
    );

    #[cfg(not(debug_assertions))]
    assert!(
        elapsed_ms < 180.0,
        "AC-D2.2: 24MP 5x5 MHC + Highlight Recovery + EOS R50 ColorMatrix2 + 4096 LUT exceeded 180 ms budget: {:.2} ms",
        elapsed_ms
    );
}
