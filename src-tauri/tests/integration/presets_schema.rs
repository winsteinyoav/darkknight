use image::DynamicImage;
use tempfile::TempDir;

use darkknight_lib::commands::CatalogService;
use darkknight_lib::db::CatalogDb;
use darkknight_lib::migrations::CURRENT_SCHEMA_VERSION;
use darkknight_lib::models::{
    default_identity_curve, is_identity_curve, sanitize_curve_points, BatchEditUpdateItem,
    BatchSyncEditsResult, ColorLabel, CreateExportPresetInput, CreatePresetInput,
    CreateSnapshotInput, CurvePoint, EditSettings, ExifData, ExportFormat, ExportPresetRecord,
    ExportWatermark, Flag, HslAdjustments, HslBandValues, PhotoRecord, PresetRecord,
    SnapshotRecord, SpotMode, SpotRemoval, WatermarkPosition, MAX_CURVE_POINTS, MAX_SPOTS,
};

use crate::common::{create_colorful_rgb_image, setup_service};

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
                ..Default::default()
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
                ..Default::default()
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
    for i in 0..70 {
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
            ..Default::default()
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
