use std::fs;

use image::DynamicImage;
use tempfile::TempDir;

use darkknight_lib::db::CatalogDb;
use darkknight_lib::migrations::CURRENT_SCHEMA_VERSION;
use darkknight_lib::models::{
    BatchExportOptions, CollectionPhotosInput, ColorLabel, CreateSnapshotInput, EditSettings,
    ExifData, ExportColorSpace, ExportFormat, ExportOptions, Flag, ListPhotosFilter,
    PhotoMetadataPatch, PhotoRecord, SuperResolutionOptions,
};

use crate::common::{count_orphaned_temp_files, create_colorful_rgb_image, setup_service};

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
            source_uid: None,
            content_hash: None,
            remote_folder_name: None,
            paired_source_uids_json: None,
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
