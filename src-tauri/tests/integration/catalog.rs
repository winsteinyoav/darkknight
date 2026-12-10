use std::fs;
use std::path::Path;

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine;
use image::{DynamicImage, Rgb, RgbImage};
use tempfile::TempDir;

use darkknight_lib::commands::CatalogService;
use darkknight_lib::db::{parse_timestamp_epoch_seconds, shift_timestamp_by_seconds, CatalogDb};
use darkknight_lib::imaging::{
    cluster_dhashes, compute_dhash_image, compute_dhash_rgb8, dhash_to_hex, extract_exif,
    get_or_generate_preview, get_or_generate_thumbnail, hamming_distance, preview_cache_paths,
    similarity_pct_from_hamming, thumbnail_cache_path, DEFAULT_MAX_HAMMING,
    DUPLICATE_HAMMING_THRESHOLD,
};
use darkknight_lib::migrations::CURRENT_SCHEMA_VERSION;
use darkknight_lib::models::{
    AutoStackResult, CatalogScanReport, CollectionPhotosInput, CollectionRecord, ColorLabel,
    ColorLabelFilter, CreateCollectionInput, CreateSmartCollectionInput, DuplicateGroup,
    DuplicateGroupKind, EditSettings, ExifData, ExportColorSpace, ExportFormat, ExportOptions,
    Flag, FlagFilter, IptcMetadata, ListPhotosFilter, PhotoMetadataPatch, PhotoRecord,
    ShiftCaptureTimeInput, ShiftCaptureTimeResult, SmartCollectionRule, SmartMatchMode,
    SmartRuleField, SmartRuleOp, StackOperationResult,
};

use crate::common::{
    create_alpha_rgba_image, create_colorful_rgb_image, encode_test_jpeg, setup_service,
    sha256_file,
};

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
fn test_thumbnails_and_previews_dimensions_and_caching() {
    let (_tmp, service) = setup_service();
    let media_dir = TempDir::new().unwrap();

    // Large RGB landscape photo (2400x1600) to test downscaling for both thumb (400px) and preview (2048px)
    let large_path = media_dir.path().join("large_landscape.jpg");
    DynamicImage::ImageRgb8(create_colorful_rgb_image(3600, 2400))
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

    // Large preview: max edge PREVIEW_MAX_EDGE (3072)
    let preview = service.get_photo_preview(&large.id).unwrap();
    assert_eq!(preview.mime_type, "image/jpeg");
    assert!(preview.data_url.starts_with("data:image/jpeg;base64,"));
    assert_eq!(
        preview.width.max(preview.height),
        darkknight_lib::imaging::PREVIEW_MAX_EDGE
    );

    // Small alpha photo: no upscaling, preview uses PNG
    let alpha_thumb = service.get_photo_thumbnail(&alpha.id).unwrap();
    assert_eq!(alpha_thumb.width, 160);
    assert_eq!(alpha_thumb.height, 120);

    let alpha_preview = service.get_photo_preview(&alpha.id).unwrap();
    assert_eq!(alpha_preview.width, 160);
    assert_eq!(alpha_preview.height, 120);
    assert_eq!(alpha_preview.mime_type, "image/png");
    assert!(alpha_preview.data_url.starts_with("data:image/png;base64,"));

    // v0.87.0: Full-res region zoom via CatalogService + camelCase JSON contract + explicit evict
    let region = service
        .get_photo_fullres_region(&large.id, 0.25, 0.25, 0.25, 0.25, 1024)
        .expect("get_photo_fullres_region must succeed");
    assert_eq!(region.photo_id, large.id);
    assert_eq!(region.mime_type, "image/png");
    assert!(region.data_url.is_empty());
    assert!(region
        .cache_path
        .as_deref()
        .is_some_and(|p| Path::new(p).is_file()));
    assert_eq!(region.full_width, 3600);
    assert_eq!(region.full_height, 2400);
    assert_eq!(region.crop_x, 900);
    assert_eq!(region.crop_y, 600);
    assert_eq!(region.crop_w, 900);
    assert_eq!(region.crop_h, 600);
    assert_eq!(region.region_width, 900);
    assert_eq!(region.region_height, 600);

    let json = serde_json::to_value(&region).unwrap();
    assert_eq!(json["photoId"].as_str(), Some(large.id.as_str()));
    assert_eq!(json["mimeType"].as_str(), Some("image/png"));
    assert_eq!(json["regionWidth"].as_u64(), Some(900));
    assert_eq!(json["regionHeight"].as_u64(), Some(600));
    assert_eq!(json["cropX"].as_u64(), Some(900));
    assert_eq!(json["cropY"].as_u64(), Some(600));
    assert_eq!(json["cropW"].as_u64(), Some(900));
    assert_eq!(json["cropH"].as_u64(), Some(600));
    assert_eq!(json["fullWidth"].as_u64(), Some(3600));
    assert_eq!(json["fullHeight"].as_u64(), Some(2400));
    assert!(json["cachePath"].as_str().is_some());

    service.evict_fullres_decode_cache().unwrap();
    assert!(service.fullres_cache.is_empty());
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

    // 1. Seed a fresh current-schema SQLite database with one master photo + snapshot.
    let norm_master_path = darkknight_lib::imaging::normalize_path(&master_path);
    let norm_folder_path = darkknight_lib::imaging::normalize_path(media_dir.path());
    {
        let _init = CatalogService::new(db_path.clone(), cache_dir.clone())
            .expect("fresh DB init should succeed");
        let conn = rusqlite::Connection::open(&db_path).unwrap();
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

    // Re-open DB via CatalogService twice to verify idempotency
    {
        let _svc_first = CatalogService::new(db_path.clone(), cache_dir.clone())
            .expect("first reopen should succeed cleanly");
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
fn test_sprint6_ac6_1_v3_migration_keywords_and_smart_collections() {
    // --- (a) Verify fresh DB schema version & 3 built-in smart collections ---
    let mig_tmp = TempDir::new().unwrap();
    let fresh_db_path = mig_tmp.path().join("fresh_smart.db");
    let migrated_db = CatalogDb::open(&fresh_db_path).expect("fresh open should succeed");
    assert_eq!(
        migrated_db.schema_version().unwrap(),
        CURRENT_SCHEMA_VERSION
    );
    const {
        assert!(CURRENT_SCHEMA_VERSION >= 3);
    }
    {
        let conn = rusqlite::Connection::open(&fresh_db_path).unwrap();
        conn.execute(
            "INSERT INTO photos (
                id, file_path, file_name, folder_path,
                width, height, file_size, format,
                captured_at, imported_at,
                rating, flag, color_label, exif_json, edits_json
            ) VALUES (
                'smart-photo-1', 'C:\\Photos\\hero.jpg', 'hero.jpg', 'C:\\Photos',
                1000, 800, 12345, 'jpeg', NULL, '2026-01-01T00:00:00Z',
                5, 'pick', 'none', '{}', '{}'
            )",
            [],
        )
        .unwrap();
    }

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
        source_uid: None,
        content_hash: None,
        remote_folder_name: None,
        paired_source_uids_json: None,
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
        source_uid: None,
        content_hash: None,
        remote_folder_name: None,
        paired_source_uids_json: None,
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
        source_uid: None,
        content_hash: None,
        remote_folder_name: None,
        paired_source_uids_json: None,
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
    const { assert!(CURRENT_SCHEMA_VERSION >= 6) };
    let tmp = TempDir::new().unwrap();
    let db_path = tmp.path().join("catalog.db");
    let cache_dir = tmp.path().join("cache");

    let db = CatalogDb::open(&db_path).unwrap();
    assert_eq!(db.schema_version().unwrap(), CURRENT_SCHEMA_VERSION);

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
        source_uid: None,
        content_hash: None,
        remote_folder_name: None,
        paired_source_uids_json: None,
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
fn test_v041_desktop_cache_worldwide_raw_fast_path_thumbnails_and_previews() {
    // 1. Landscape 480x240 four-quadrant color bar source:
    //    TL=Red, TR=Green, BL=Blue, BR=Yellow.
    //    After EXIF Orientation=6 (90° CW), upright 240x480 must have:
    //    TL=Blue, TR=Red, BL=Yellow, BR=Green.
    let make_quadrant_bars = |width: u32, height: u32| -> RgbImage {
        let mut img = RgbImage::new(width, height);
        for y in 0..height {
            for x in 0..width {
                let px = match (x < width / 2, y < height / 2) {
                    (true, true) => Rgb([230, 30, 30]),    // TL: Red
                    (false, true) => Rgb([30, 220, 40]),   // TR: Green
                    (true, false) => Rgb([30, 60, 230]),   // BL: Blue
                    (false, false) => Rgb([235, 220, 30]), // BR: Yellow
                };
                img.put_pixel(x, y, px);
            }
        }
        img
    };

    let inject_app1_orientation_le = |jpeg: &[u8], orientation: u16| -> Vec<u8> {
        assert!(jpeg.len() >= 2 && jpeg[0] == 0xFF && jpeg[1] == 0xD8);
        let mut tiff = Vec::with_capacity(26);
        tiff.extend_from_slice(b"II");
        tiff.extend_from_slice(&42u16.to_le_bytes());
        tiff.extend_from_slice(&8u32.to_le_bytes());
        tiff.extend_from_slice(&1u16.to_le_bytes()); // 1 IFD0 entry
        tiff.extend_from_slice(&0x0112u16.to_le_bytes()); // Orientation
        tiff.extend_from_slice(&3u16.to_le_bytes()); // SHORT
        tiff.extend_from_slice(&1u32.to_le_bytes());
        tiff.extend_from_slice(&orientation.to_le_bytes());
        tiff.extend_from_slice(&[0, 0]);
        tiff.extend_from_slice(&0u32.to_le_bytes()); // next IFD = 0

        let seg_len = (2 + 6 + tiff.len()) as u16;
        let mut out = Vec::with_capacity(jpeg.len() + seg_len as usize + 2);
        out.extend_from_slice(&jpeg[..2]);
        out.extend_from_slice(&[0xFF, 0xE1]);
        out.extend_from_slice(&seg_len.to_be_bytes());
        out.extend_from_slice(b"Exif\0\0");
        out.extend_from_slice(&tiff);
        out.extend_from_slice(&jpeg[2..]);
        out
    };

    let build_synthetic_raf = |jpeg: &[u8], trailing_sensor_bytes: usize| -> Vec<u8> {
        let jpeg_offset: u32 = 160;
        let mut out = vec![0u8; jpeg_offset as usize + jpeg.len() + trailing_sensor_bytes];
        out[0..16].copy_from_slice(b"FUJIFILMCCD-RAW ");
        out[84..88].copy_from_slice(&jpeg_offset.to_be_bytes());
        out[88..92].copy_from_slice(&(jpeg.len() as u32).to_be_bytes());
        let start = jpeg_offset as usize;
        out[start..start + jpeg.len()].copy_from_slice(jpeg);
        out
    };

    let build_synthetic_le_arw_subifd = |orientation: u16,
                                         small_thumb_jpeg: &[u8],
                                         large_preview_jpeg: &[u8],
                                         sensor_gap_bytes: usize|
     -> Vec<u8> {
        let ifd0_off: u32 = 8;
        let ifd1_off: u32 = 40;
        let subifd_off: u32 = 72;
        let small_off: u32 = 104;
        let large_off: u32 = small_off + small_thumb_jpeg.len() as u32 + sensor_gap_bytes as u32;

        let mut out = vec![0u8; large_off as usize + large_preview_jpeg.len()];
        out[0..2].copy_from_slice(b"II");
        out[2..4].copy_from_slice(&42u16.to_le_bytes());
        out[4..8].copy_from_slice(&ifd0_off.to_le_bytes());

        let write_entry = |buf: &mut [u8], pos: usize, tag: u16, ty: u16, cnt: u32, val: u32| {
            buf[pos..pos + 2].copy_from_slice(&tag.to_le_bytes());
            buf[pos + 2..pos + 4].copy_from_slice(&ty.to_le_bytes());
            buf[pos + 4..pos + 8].copy_from_slice(&cnt.to_le_bytes());
            buf[pos + 8..pos + 12].copy_from_slice(&val.to_le_bytes());
        };

        // IFD0: Orientation (0x0112) + SubIFDs (0x014A) -> next IFD1
        let p0 = ifd0_off as usize;
        out[p0..p0 + 2].copy_from_slice(&2u16.to_le_bytes());
        write_entry(&mut out, p0 + 2, 0x0112, 3, 1, u32::from(orientation));
        write_entry(&mut out, p0 + 14, 0x014A, 4, 1, subifd_off);
        out[p0 + 26..p0 + 30].copy_from_slice(&ifd1_off.to_le_bytes());

        // IFD1: tiny thumbnail JPEG
        let p1 = ifd1_off as usize;
        out[p1..p1 + 2].copy_from_slice(&2u16.to_le_bytes());
        write_entry(&mut out, p1 + 2, 0x0201, 4, 1, small_off);
        write_entry(
            &mut out,
            p1 + 14,
            0x0202,
            4,
            1,
            small_thumb_jpeg.len() as u32,
        );
        out[p1 + 26..p1 + 30].copy_from_slice(&0u32.to_le_bytes());

        // SubIFD: full preview JPEG (must be selected over smaller IFD1 thumbnail)
        let ps = subifd_off as usize;
        out[ps..ps + 2].copy_from_slice(&2u16.to_le_bytes());
        write_entry(&mut out, ps + 2, 0x0201, 4, 1, large_off);
        write_entry(
            &mut out,
            ps + 14,
            0x0202,
            4,
            1,
            large_preview_jpeg.len() as u32,
        );
        out[ps + 26..ps + 30].copy_from_slice(&0u32.to_le_bytes());

        out[small_off as usize..small_off as usize + small_thumb_jpeg.len()]
            .copy_from_slice(small_thumb_jpeg);
        out[large_off as usize..large_off as usize + large_preview_jpeg.len()]
            .copy_from_slice(large_preview_jpeg);
        out
    };

    let assert_upright_rotated_quadrants = |img: &RgbImage, label: &str| {
        let (w, h) = img.dimensions();
        assert!(
            h > w,
            "{label}: expected upright portrait dimensions (height > width), got {w}x{h}"
        );
        let tl = img.get_pixel(w / 4, h / 4).0;
        let tr = img.get_pixel(3 * w / 4, h / 4).0;
        let bl = img.get_pixel(w / 4, 3 * h / 4).0;
        let br = img.get_pixel(3 * w / 4, 3 * h / 4).0;

        assert!(
            tl[2] > 180 && tl[0] < 80 && tl[1] < 100,
            "{label}: upright TL quadrant must be blue (rotated from BL), got {tl:?}"
        );
        assert!(
            tr[0] > 180 && tr[1] < 80 && tr[2] < 80,
            "{label}: upright TR quadrant must be red (rotated from TL), got {tr:?}"
        );
        assert!(
            bl[0] > 180 && bl[1] > 170 && bl[2] < 80,
            "{label}: upright BL quadrant must be yellow (rotated from BR), got {bl:?}"
        );
        assert!(
            br[1] > 170 && br[0] < 80 && br[2] < 90,
            "{label}: upright BR quadrant must be green (rotated from TR), got {br:?}"
        );
    };

    let large_jpeg = encode_test_jpeg(&make_quadrant_bars(480, 240), 95);
    let small_thumb_jpeg = encode_test_jpeg(&create_colorful_rgb_image(16, 12), 70);
    assert!(
        large_jpeg.len() > small_thumb_jpeg.len() && small_thumb_jpeg.len() >= 128,
        "Synthetic preview JPEG must exceed thumbnail JPEG and 128-byte minimum"
    );

    let media_dir = TempDir::new().unwrap();
    let cache_dir = TempDir::new().unwrap();

    // Write synthetic Fujifilm `.RAF` (APP1 Orientation=6) and Sony `.ARW` (LE TIFF SubIFDs + Orientation=6)
    let raf_path = media_dir.path().join("XT5_Portrait.RAF");
    let raf_jpeg = inject_app1_orientation_le(&large_jpeg, 6);
    fs::write(&raf_path, build_synthetic_raf(&raf_jpeg, 256 * 1024)).unwrap();

    let arw_path = media_dir.path().join("A7IV_Portrait.ARW");
    fs::write(
        &arw_path,
        build_synthetic_le_arw_subifd(6, &small_thumb_jpeg, &large_jpeg, 256 * 1024),
    )
    .unwrap();

    let make_raw_record = |id: &str, path: &Path, name: &str, format: &str| PhotoRecord {
        id: id.to_string(),
        file_path: path.to_string_lossy().to_string(),
        file_name: name.to_string(),
        folder_path: media_dir.path().to_string_lossy().to_string(),
        width: 480,
        height: 240,
        file_size: fs::metadata(path).unwrap().len(),
        format: format.to_string(),
        captured_at: None,
        imported_at: "2026-12-01T12:00:00Z".to_string(),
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

    let cases = [
        (
            "raf",
            make_raw_record("v041-raf-1", &raf_path, "XT5_Portrait.RAF", "raf"),
        ),
        (
            "arw",
            make_raw_record("v041-arw-1", &arw_path, "A7IV_Portrait.ARW", "arw"),
        ),
    ];

    for (label, photo) in &cases {
        // Library thumbnail (max edge 400 -> upright 200x400)
        let thumb = get_or_generate_thumbnail(photo, cache_dir.path())
            .unwrap_or_else(|e| panic!("{label}: get_or_generate_thumbnail must succeed: {e}"));
        assert_eq!(thumb.photo_id, photo.id);
        assert_eq!(thumb.mime_type, "image/jpeg");
        assert!(thumb.data_url.starts_with("data:image/jpeg;base64,"));
        assert!(thumb.cache_path.is_some());
        assert_eq!((thumb.width, thumb.height), (200, 400));

        let thumb_disk_path = thumbnail_cache_path(cache_dir.path(), &photo.id);
        assert!(
            thumb_disk_path.is_file(),
            "{label}: thumbnail JPEG must be written on disk"
        );
        let thumb_disk_img = image::open(&thumb_disk_path)
            .unwrap_or_else(|e| panic!("{label}: cached thumbnail JPEG must decode cleanly: {e}"))
            .to_rgb8();
        assert_eq!(thumb_disk_img.dimensions(), (200, 400));
        assert_upright_rotated_quadrants(&thumb_disk_img, &format!("{label} thumbnail disk"));

        let thumb_b64 = thumb
            .data_url
            .strip_prefix("data:image/jpeg;base64,")
            .unwrap();
        let thumb_data_img = image::load_from_memory(&BASE64_STANDARD.decode(thumb_b64).unwrap())
            .unwrap()
            .to_rgb8();
        assert_eq!(thumb_data_img.dimensions(), (200, 400));

        // Develop preview (max edge 2048 -> upright 240x480)
        let preview = get_or_generate_preview(photo, cache_dir.path())
            .unwrap_or_else(|e| panic!("{label}: get_or_generate_preview must succeed: {e}"));
        assert_eq!(preview.photo_id, photo.id);
        assert_eq!(preview.mime_type, "image/jpeg");
        assert!(preview.data_url.starts_with("data:image/jpeg;base64,"));
        assert!(preview.cache_path.is_some());
        assert_eq!((preview.width, preview.height), (240, 480));

        let (prev_jpg_path, prev_png_path) = preview_cache_paths(cache_dir.path(), &photo.id);
        assert!(
            prev_jpg_path.is_file(),
            "{label}: preview JPEG must be written on disk"
        );
        assert!(!prev_png_path.exists());
        let prev_disk_img = image::open(&prev_jpg_path)
            .unwrap_or_else(|e| panic!("{label}: cached preview JPEG must decode cleanly: {e}"))
            .to_rgb8();
        assert_eq!(prev_disk_img.dimensions(), (240, 480));
        assert_upright_rotated_quadrants(&prev_disk_img, &format!("{label} preview disk"));

        let prev_b64 = preview
            .data_url
            .strip_prefix("data:image/jpeg;base64,")
            .unwrap();
        let prev_data_img = image::load_from_memory(&BASE64_STANDARD.decode(prev_b64).unwrap())
            .unwrap()
            .to_rgb8();
        assert_eq!(prev_data_img.dimensions(), (240, 480));
    }

    // 2. Tiny icon (< 160px max edge) still generates an upright Library thumbnail, while
    //    Develop preview rejects the tiny icon and falls back cleanly to `open_dynamic_image`.
    let tiny_jpeg =
        inject_app1_orientation_le(&encode_test_jpeg(&make_quadrant_bars(64, 32), 95), 6);
    let tiny_raf_path = media_dir.path().join("XT5_TinyIcon.RAF");
    fs::write(&tiny_raf_path, build_synthetic_raf(&tiny_jpeg, 16 * 1024)).unwrap();
    let tiny_photo = make_raw_record("v041-raf-tiny", &tiny_raf_path, "XT5_TinyIcon.RAF", "raf");

    let tiny_thumb = get_or_generate_thumbnail(&tiny_photo, cache_dir.path())
        .expect("tiny embedded .RAF preview must still produce upright thumbnail");
    assert_eq!((tiny_thumb.width, tiny_thumb.height), (32, 64));
    assert!(
        get_or_generate_preview(&tiny_photo, cache_dir.path()).is_err(),
        "Develop preview must reject <160px icon previews and fall back to open_dynamic_image"
    );
}

#[test]
fn test_v044_catalog_service_merge_hdr_bracket_end_to_end() {
    let (_tmp, svc) = setup_service();
    let media_dir = TempDir::new().expect("create media dir");

    let render_bracket =
        |w: u32, h: u32, exposure_scale: f32, shift_x: i32, shift_y: i32| -> RgbImage {
            RgbImage::from_fn(w, h, |px, py| {
                let x = px as i32 - shift_x;
                let y = py as i32 - shift_y;
                let h1 = (30 - (x - 40).abs()).max(0);
                let h2 = (22 - ((x - 122).abs() * 2) / 3).max(0);
                let sky_y = 56 - h1 - h2;
                let fg_y = 78 + ((x - 80) / 10).clamp(-8, 8);
                let in_tower = (74..88).contains(&x) && (18..74).contains(&y);
                let in_house = (26..52).contains(&x) && (72..98).contains(&y);

                let rad = if in_tower {
                    [0.050f32, 0.055, 0.065]
                } else if y < sky_y {
                    let sun_d2 = (x - 24) * (x - 24) + (y - 16) * (y - 16);
                    if sun_d2 <= 100 {
                        [2.30, 2.20, 1.90]
                    } else if (104..148).contains(&x) && (12..24).contains(&y) {
                        [1.95, 2.00, 2.15]
                    } else {
                        [1.10, 1.35, 1.75]
                    }
                } else if y < fg_y || in_house {
                    let t = (x.clamp(0, 159) as f32 / 160.0) * 0.04
                        + (y.clamp(0, 119) as f32 / 120.0) * 0.02;
                    [0.21 + t, 0.19 + t, 0.15 + t]
                } else if (102..136).contains(&x) && (88..110).contains(&y) {
                    if ((x - 102) / 4 + (y - 88) / 4) % 2 == 0 {
                        [0.080, 0.072, 0.055]
                    } else {
                        [0.026, 0.030, 0.022]
                    }
                } else {
                    [0.045, 0.055, 0.035]
                };

                let q =
                    |c: f32| -> u8 { ((c * exposure_scale).clamp(0.0, 1.0) * 255.0).round() as u8 };
                Rgb([q(rad[0]), q(rad[1]), q(rad[2])])
            })
        };

    let (w, h) = (160u32, 120u32);
    DynamicImage::ImageRgb8(render_bracket(w, h, 0.25, 5, -3))
        .save(media_dir.path().join("bracket_01_dark.png"))
        .expect("save -2 EV shifted PNG");
    DynamicImage::ImageRgb8(render_bracket(w, h, 1.0, 0, 0))
        .save(media_dir.path().join("bracket_02_mid.png"))
        .expect("save 0 EV PNG");
    DynamicImage::ImageRgb8(render_bracket(w, h, 4.0, -4, 3))
        .save(media_dir.path().join("bracket_03_bright.png"))
        .expect("save +2 EV shifted PNG");

    let imported = svc
        .import_folder(media_dir.path().to_str().expect("valid UTF-8 path"))
        .expect("import bracket folder");
    assert_eq!(imported.imported_count, 3);

    let find_id = |name: &str| -> String {
        imported
            .photos
            .iter()
            .find(|p| p.file_name == name)
            .unwrap_or_else(|| panic!("expected imported photo '{name}'"))
            .id
            .clone()
    };
    let id0 = find_id("bracket_01_dark.png");
    let id1 = find_id("bracket_02_mid.png");
    let id2 = find_id("bracket_03_bright.png");

    svc.add_keywords(&id0, vec!["landscape".to_string(), "hdr".to_string()])
        .expect("add keywords to first photo");
    let expected_iptc = IptcMetadata {
        title: Some("Alpine Dawn HDR".to_string()),
        caption: None,
        creator: None,
        copyright: Some("© 2026 DarkKnight Studio".to_string()),
    };
    svc.update_photo_iptc_batch(vec![id0.clone()], expected_iptc.clone())
        .expect("update IPTC metadata on first photo");

    // Fewer than 2 photos must return a clear error.
    let too_few_err = svc
        .merge_hdr_bracket(std::slice::from_ref(&id0), Some(true))
        .expect_err("merge_hdr_bracket with < 2 photos must return Err");
    assert!(
        too_few_err.contains("at least 2"),
        "expected clear '< 2 photos' error message, got: {too_few_err}"
    );

    // End-to-end aligned HDR merge via CatalogService.
    let merged = svc
        .merge_hdr_bracket(&[id0, id1, id2], Some(true))
        .expect("CatalogService::merge_hdr_bracket should succeed");

    assert!(
        merged.file_name.contains("_HDR_"),
        "merged file_name must contain '_HDR_', got '{}'",
        merged.file_name
    );
    assert!(merged.file_name.starts_with("bracket_01_dark_HDR_"));
    assert!(merged.file_name.ends_with(".png"));
    assert_eq!(merged.format, "png");
    assert_eq!((merged.width, merged.height), (w, h));
    assert!(merged.file_size > 0);
    assert_eq!(merged.keywords.len(), 2);
    assert!(merged.keywords.iter().any(|k| k == "landscape"));
    assert!(merged.keywords.iter().any(|k| k == "hdr"));
    assert_eq!(merged.iptc, Some(expected_iptc.clone()));

    let merged_path = Path::new(&merged.file_path);
    assert!(
        merged_path.is_file(),
        "merged HDR PNG '{}' must exist on disk",
        merged.file_path
    );
    let decoded = image::open(merged_path).expect("merged HDR PNG must decode cleanly");
    assert!(
        matches!(decoded, DynamicImage::ImageRgb16(_)),
        "merged HDR PNG must decode as lossless 16-bit DynamicImage::ImageRgb16"
    );
    assert_eq!((decoded.width(), decoded.height()), (w, h));

    let all_photos = svc.list_photos(None).expect("list_photos after HDR merge");
    assert_eq!(all_photos.len(), 4);
    let persisted = all_photos
        .iter()
        .find(|p| p.id == merged.id)
        .expect("list_photos must include the new merged HDR photo");
    assert_eq!(persisted.file_name, merged.file_name);
    assert_eq!(persisted.format, "png");
    assert_eq!((persisted.width, persisted.height), (w, h));
    assert_eq!(persisted.keywords, merged.keywords);
    assert_eq!(persisted.iptc, Some(expected_iptc));

    let thumb = get_or_generate_thumbnail(&merged, svc.cache_dir())
        .expect("get_or_generate_thumbnail must succeed on merged 16-bit HDR photo");
    assert_eq!(thumb.photo_id, merged.id);
    assert_eq!(thumb.mime_type, "image/jpeg");
    assert!(thumb.data_url.starts_with("data:image/jpeg;base64,"));
    assert_eq!((thumb.width, thumb.height), (w, h));
    assert!(thumbnail_cache_path(svc.cache_dir(), &merged.id).is_file());
}

#[test]
fn test_v050_soft_delete_and_restore_preserves_collections_keywords_and_snapshots() {
    let (_tmp, service) = setup_service();
    let media_dir = TempDir::new().unwrap();
    let img_path = media_dir.path().join("undo_me.png");
    DynamicImage::ImageRgb8(create_colorful_rgb_image(120, 80))
        .save(&img_path)
        .unwrap();

    let photo = service
        .import_folder(media_dir.path().to_str().unwrap())
        .unwrap()
        .photos
        .remove(0);

    // Attach edits, snapshot, keyword, and collection membership
    service
        .update_photo_edits(
            &photo.id,
            EditSettings {
                exposure: 1.25,
                ..Default::default()
            },
        )
        .unwrap();
    service
        .create_snapshot(darkknight_lib::models::CreateSnapshotInput {
            photo_id: photo.id.clone(),
            name: "Before Undo".to_string(),
            edits: EditSettings {
                exposure: 1.25,
                ..Default::default()
            },
        })
        .unwrap();
    service
        .add_keywords(&photo.id, vec!["keeper".to_string()])
        .unwrap();
    let col = service
        .create_collection(CreateCollectionInput {
            name: "Selects".to_string(),
        })
        .unwrap();
    service
        .add_to_collection(CollectionPhotosInput {
            collection_id: col.id.clone(),
            photo_ids: vec![photo.id.clone()],
        })
        .unwrap();

    // Soft-delete removes photo from active lists, collections, and keywords
    assert!(service.delete_photo_from_catalog(&photo.id).unwrap());
    assert!(!service.delete_photo_from_catalog(&photo.id).unwrap());
    assert!(service.list_photos(None).unwrap().is_empty());
    assert_eq!(service.list_collections().unwrap()[0].photo_count, 0);
    assert!(service.list_keywords().unwrap().is_empty());

    // Restore brings back photo with edits, snapshot, keyword, and collection membership intact!
    let restored = service
        .restore_photo_to_catalog(&photo.id)
        .unwrap()
        .expect("soft-deleted photo must restore cleanly");
    assert_eq!(restored.id, photo.id);
    assert!((restored.edits.exposure - 1.25).abs() < 1e-6);
    assert_eq!(restored.keywords, vec!["keeper".to_string()]);
    assert_eq!(service.list_photos(None).unwrap().len(), 1);
    assert_eq!(service.list_snapshots(&photo.id).unwrap().len(), 1);
    assert_eq!(service.list_collections().unwrap()[0].photo_count, 1);
    assert_eq!(service.list_keywords().unwrap()[0].photo_count, 1);
}
