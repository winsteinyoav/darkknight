use std::fs;
use std::io::Cursor;
use std::path::Path;

use image::{DynamicImage, Rgb, RgbImage};
use tempfile::TempDir;

use darkknight_lib::commands::CatalogService;
use darkknight_lib::imaging::{
    apply_edits_to_rgb16, build_exif_tiff_block, build_icc_profile, build_srgb_icc_profile,
    convert_rgb16_color_space, convert_rgb8_color_space, convert_srgb_pixel_to_color_space,
    crc32_ieee, encode_tiff16_bytes, encode_tiff16_bytes_with_color_space, format_export_filename,
    format_shutter_speed, inject_jpeg_metadata, inject_jpeg_metadata_with_color_space,
    inject_png_metadata, inject_png_metadata_with_color_space, parse_exif_datetime_to_iso8601,
    zlib_store_compress,
};
use darkknight_lib::migrations::CURRENT_SCHEMA_VERSION;
use darkknight_lib::models::{
    BatchExportOptions, BatchXmpExportResult, CatalogBackupResult, CatalogRestoreResult,
    ColorLabel, EditSettings, ExifData, ExportColorSpace, ExportFormat, ExportOptions, Flag,
    IptcMetadata, PhotoMetadataPatch,
};
use darkknight_lib::xmp::{parse_xmp_sidecar, serialize_xmp_sidecar};

use crate::common::{
    create_colorful_rgb_image, parse_le_tiff_ifd0_tags, setup_service, sha256_file,
    tiff_ifd0_tag_bytes,
};

#[test]
fn test_exif_helper_formatting() {
    assert_eq!(format_shutter_speed(1, 250), Some("1/250".to_string()));
    assert_eq!(format_shutter_speed(10, 2500), Some("1/250".to_string()));
    assert_eq!(format_shutter_speed(2, 1), Some("2s".to_string()));
    assert_eq!(format_shutter_speed(5, 2), Some("2.5s".to_string()));
    assert_eq!(format_shutter_speed(0, 100), None);
    assert_eq!(format_shutter_speed(1, 0), None);

    assert_eq!(
        parse_exif_datetime_to_iso8601("2025:06:15 14:30:22", None),
        Some("2025-06-15T14:30:22Z".to_string())
    );
    assert_eq!(
        parse_exif_datetime_to_iso8601("2025:06:15 14:30:22", Some("+02:00")),
        Some("2025-06-15T14:30:22+02:00".to_string())
    );
    assert_eq!(parse_exif_datetime_to_iso8601("invalid", None), None);
}

#[test]
fn test_sprint6_ac6_2_xmp_sidecar_roundtrip_and_crs_fallback() {
    let (_tmp, service) = setup_service();
    let media_dir = TempDir::new().unwrap();
    let src_path = media_dir.path().join("xmp_roundtrip.png");
    DynamicImage::ImageRgb8(create_colorful_rgb_image(160, 120))
        .save(&src_path)
        .unwrap();
    let src_hash_before = sha256_file(&src_path);

    let photo = service
        .import_folder(media_dir.path().to_str().unwrap())
        .unwrap()
        .photos
        .remove(0);

    service
        .update_photo_metadata(
            &photo.id,
            PhotoMetadataPatch {
                rating: Some(5),
                flag: Some(Flag::Pick),
                color_label: Some(ColorLabel::Purple),
            },
        )
        .unwrap();
    service
        .add_keywords(
            &photo.id,
            vec![
                "client & studio".to_string(),
                "golden-hour".to_string(),
                "hero <1>".to_string(),
            ],
        )
        .unwrap();
    let rich_edits = EditSettings {
        exposure: 1.25,
        contrast: 24.0,
        temperature: 14.0,
        saturation: -12.0,
        lens_distortion: -35.0,
        lens_chromatic_aberration: 18.0,
        lens_defringe: 60.0,
        lens_vignette: 40.0,
        ..Default::default()
    };
    service
        .update_photo_edits(&photo.id, rich_edits.clone())
        .unwrap();

    let exported = service
        .export_xmp_sidecar(&photo.id)
        .expect("export_xmp_sidecar should succeed");
    assert!(exported.xmp_path.ends_with("xmp_roundtrip.xmp"));
    assert!(Path::new(&exported.xmp_path).exists());
    assert!(exported.xml.contains("<x:xmpmeta"));
    assert!(exported.xml.contains("xmp:Rating=\"5\""));
    assert!(exported.xml.contains("xmp:Label=\"purple\""));
    assert!(exported.xml.contains("client &amp; studio"));
    assert!(exported.xml.contains("hero &lt;1&gt;"));
    assert!(exported.xml.contains("<dk:EditSettingsJson>"));

    // Source image must remain 100% untouched
    assert_eq!(
        sha256_file(&src_path),
        src_hash_before,
        "Exporting XMP sidecar must NEVER modify the original image"
    );

    // Reset rating, label, edits, and remove keywords
    service.reset_photo_edits(&photo.id).unwrap();
    service
        .update_photo_metadata(
            &photo.id,
            PhotoMetadataPatch {
                rating: Some(0),
                flag: None,
                color_label: Some(ColorLabel::None),
            },
        )
        .unwrap();
    for kw in ["client & studio", "golden-hour", "hero <1>"] {
        service.remove_keyword(&photo.id, kw).unwrap();
    }

    // Import back from disk (<stem>.xmp)
    let restored = service
        .import_xmp_sidecar(&photo.id, None)
        .expect("import_xmp_sidecar from disk should succeed");
    assert_eq!(restored.rating, 5);
    assert_eq!(restored.color_label, ColorLabel::Purple);
    assert_eq!(
        restored.keywords,
        vec![
            "client & studio".to_string(),
            "golden-hour".to_string(),
            "hero <1>".to_string()
        ]
    );
    assert_eq!(restored.edits, rich_edits.clamped());

    // Direct serialize/parse sanity check + standard XMP crs:* fallback without dk:EditSettingsJson
    let direct_xml = serialize_xmp_sidecar(&restored).unwrap();
    let parsed_direct = parse_xmp_sidecar(&direct_xml).unwrap();
    assert_eq!(parsed_direct.rating, Some(5));
    assert_eq!(parsed_direct.color_label, Some(ColorLabel::Purple));

    let adobe_crs_xml = r#"
    <x:xmpmeta xmlns:x="adobe:ns:meta/">
      <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
        <rdf:Description rdf:about=""
          xmlns:xmp="http://ns.adobe.com/xap/1.0/"
          xmlns:dc="http://purl.org/dc/elements/1.1/"
          xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/"
          xmp:Rating="4"
          xmp:Label="Green"
          crs:Exposure2012="0.85"
          crs:Contrast2012="15"
          crs:LensManualDistortionAmount="-20"
          crs:DefringePurpleAmount="45"
          crs:VignetteAmount="30">
          <dc:subject><rdf:Bag><rdf:li>landscape</rdf:li></rdf:Bag></dc:subject>
        </rdf:Description>
      </rdf:RDF>
    </x:xmpmeta>
    "#;
    let imported_crs = service
        .import_xmp_sidecar(&photo.id, Some(adobe_crs_xml.to_string()))
        .expect("import_xmp_sidecar crs fallback should succeed");
    assert_eq!(imported_crs.rating, 4);
    assert_eq!(imported_crs.color_label, ColorLabel::Green);
    assert_eq!(imported_crs.keywords, vec!["landscape".to_string()]);
    assert!((imported_crs.edits.exposure - 0.85).abs() < 1e-6);
    assert!((imported_crs.edits.contrast - 15.0).abs() < 1e-6);
    assert!((imported_crs.edits.lens_distortion + 20.0).abs() < 1e-6);
    assert!((imported_crs.edits.lens_defringe - 45.0).abs() < 1e-6);
    assert!((imported_crs.edits.lens_vignette - 30.0).abs() < 1e-6);

    assert!(service
        .import_xmp_sidecar(&photo.id, Some("<not-xmp/>".to_string()))
        .is_err());
}

#[test]
fn test_deepening_d4_ac_d4_1_tiff16_tonal_fidelity_icc_and_exif() {
    use image::ImageBuffer;
    use std::collections::HashSet;

    // Wire contract & filename formatting for ExportFormat::Tiff16
    assert_eq!(
        serde_json::to_value(ExportFormat::Tiff16).unwrap(),
        "tiff16"
    );
    assert_eq!(ExportFormat::Tiff16.as_str(), "tiff16");
    assert_eq!(ExportFormat::from_db_str("tiff16"), ExportFormat::Tiff16);
    assert_eq!(ExportFormat::from_db_str("tif"), ExportFormat::Tiff16);
    assert_eq!(
        format_export_filename(
            "{original}_master",
            "IMG_001.CR3",
            Some("2026-06-15T12:00:00Z"),
            "2026-06-15T12:00:00Z",
            1,
            ExportFormat::Tiff16
        ),
        "IMG_001_master.tif"
    );

    // 1. Direct f32 -> u16 pipeline test on a 14-bit smooth linear gradient (4096 x 4)
    let (w, h) = (4096u32, 4u32);
    let mut grad16 = Vec::with_capacity((w * h * 3) as usize);
    for _y in 0..h {
        for x in 0..w {
            let v = ((x * 65_535) / (w - 1)) as u16;
            grad16.extend_from_slice(&[v, v / 2, 65_535 - v]);
        }
    }
    let edits = EditSettings {
        exposure: 0.2,
        contrast: 8.0,
        shadows: 12.0,
        ..Default::default()
    };
    let edited16 = apply_edits_to_rgb16(&grad16, w, h, &edits);
    let direct_unique: HashSet<u16> = edited16.chunks_exact(3).map(|px| px[0]).collect();
    assert!(
        direct_unique.len() >= 4000,
        "AC-D4.1: apply_edits_to_rgb16 must preserve >= 4,000 unique u16 levels, got {}",
        direct_unique.len()
    );

    // 2. End-to-end 16-bit PNG source -> CatalogService::export_photo(ExportFormat::Tiff16)
    let media_dir = TempDir::new().unwrap();
    let export_dir = TempDir::new().unwrap();
    let src_path = media_dir.path().join("gradient_14bit.png");
    let src_img = ImageBuffer::<Rgb<u16>, Vec<u16>>::from_raw(w, h, grad16).unwrap();
    DynamicImage::ImageRgb16(src_img)
        .save(&src_path)
        .expect("16-bit PNG fixture must save");
    let src_hash_before = sha256_file(&src_path);

    let (_svc_tmp, service) = setup_service();
    let imported = service
        .import_folder(media_dir.path().to_str().unwrap())
        .expect("import_folder should import 16-bit PNG");
    let photo_id = imported.photos[0].id.clone();
    service
        .update_photo_edits(&photo_id, edits)
        .expect("update_photo_edits should persist");

    let tiff_out = export_dir.path().join("gradient_master.tif");
    let res = service
        .export_photo(
            &photo_id,
            ExportOptions {
                format: ExportFormat::Tiff16,
                quality: 100,
                output_path: tiff_out.to_string_lossy().to_string(),
                max_edge: None,
                watermark: None,
                include_exif: true,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .expect("ExportFormat::Tiff16 export must succeed");
    assert_eq!(res.format, ExportFormat::Tiff16);
    assert_eq!(res.width, w);
    assert_eq!(res.height, h);

    let tiff_bytes = fs::read(&tiff_out).unwrap();
    let tags = parse_le_tiff_ifd0_tags(&tiff_bytes);
    assert_eq!(tags.get(&256).map(|t| t.2), Some(w));
    assert_eq!(tags.get(&257).map(|t| t.2), Some(h));
    assert_eq!(tags.get(&258).map(|t| t.1), Some(3)); // BitsPerSample count = 3
    let bps_off = tags[&258].2 as usize;
    assert_eq!(&tiff_bytes[bps_off..bps_off + 6], &[16, 0, 16, 0, 16, 0]);
    assert!(
        tags.contains_key(&34_675),
        "TIFF16 MUST embed Tag 34675 sRGB ICC"
    );
    assert!(
        tags.contains_key(&34_665),
        "TIFF16 MUST embed Tag 34665 ExifIFD when include_exif=true"
    );

    let (_, icc_len, icc_off) = tags[&34_675];
    let icc_slice = &tiff_bytes[icc_off as usize..(icc_off + icc_len) as usize];
    assert_eq!(&icc_slice[36..40], b"acsp");

    // Verify >= 4,000 unique u16 tonal levels in the exported TIFF strip
    let strip_off = tags[&273].2 as usize;
    let strip_len = tags[&279].2 as usize;
    let strip = &tiff_bytes[strip_off..strip_off + strip_len];
    let exported_unique: HashSet<u16> = strip
        .chunks_exact(6)
        .map(|px| u16::from_le_bytes([px[0], px[1]]))
        .collect();
    assert!(
        exported_unique.len() >= 4000,
        "AC-D4.1: Exported 16-bit TIFF must contain >= 4,000 unique u16 tonal levels, got {}",
        exported_unique.len()
    );
    assert_eq!(sha256_file(&src_path), src_hash_before);
}

#[test]
fn test_deepening_d4_ac_d4_2_icc_exif_injection_and_strip_toggle() {
    // 1. Validate serde default include_exif == true when omitted in JSON
    let opts: ExportOptions =
        serde_json::from_str(r#"{"format":"tiff16","quality":90,"outputPath":"out.tif"}"#).unwrap();
    assert!(opts.include_exif);
    let batch_opts: BatchExportOptions = serde_json::from_str(
        r#"{"photoIds":["p1"],"outputDir":"out","format":"jpeg","quality":90}"#,
    )
    .unwrap();
    assert!(batch_opts.include_exif);

    // 2. Validate compact sRGB ICC profile header & zlib wrapper
    let icc = build_srgb_icc_profile();
    assert!(icc.len() <= 3584 && icc.len() >= 256);
    assert_eq!(
        u32::from_be_bytes(icc[0..4].try_into().unwrap()) as usize,
        icc.len()
    );
    assert_eq!(&icc[36..40], b"acsp");
    let z = zlib_store_compress(&icc);
    assert_eq!(&z[0..2], &[0x78, 0x01]);

    let exif = ExifData {
        camera_make: Some("Canon".to_string()),
        camera_model: Some("EOS R50".to_string()),
        lens: Some("RF-S 18-45mm".to_string()),
        iso: Some(800),
        shutter_speed: Some("1/250".to_string()),
        aperture: Some(4.0),
        focal_length: Some(35.0),
        as_shot_kelvin: None,
    };
    let captured_at = Some("2026-06-15T14:30:22Z");
    let exif_block = build_exif_tiff_block(&exif, captured_at);
    assert_eq!(&exif_block[0..4], b"II\x2A\x00");
    assert!(exif_block.windows(5).any(|w| w == b"Canon"));
    assert!(exif_block.windows(7).any(|w| w == b"EOS R50"));

    // 3. JPEG APP2 (ICC) + APP1 (EXIF) injection & include_exif=false strip
    let img = DynamicImage::ImageRgb8(RgbImage::from_pixel(16, 16, Rgb([120, 150, 200])));
    let mut raw_jpg = Vec::new();
    img.write_to(&mut Cursor::new(&mut raw_jpg), image::ImageFormat::Jpeg)
        .unwrap();

    let jpg_with = inject_jpeg_metadata(&raw_jpg, Some(&exif), captured_at, true);
    assert_eq!(&jpg_with[0..4], &[0xFF, 0xD8, 0xFF, 0xE2]);
    assert!(jpg_with.windows(12).any(|w| w == b"ICC_PROFILE\0"));
    assert!(jpg_with.windows(6).any(|w| w == b"Exif\0\0"));
    assert!(jpg_with.windows(7).any(|w| w == b"EOS R50"));

    // Re-running with include_exif=false strips APP1 Exif while retaining APP2 ICC!
    let jpg_stripped = inject_jpeg_metadata(&jpg_with, Some(&exif), captured_at, false);
    assert!(jpg_stripped.windows(12).any(|w| w == b"ICC_PROFILE\0"));
    assert!(!jpg_stripped.windows(6).any(|w| w == b"Exif\0\0"));

    // 4. PNG iCCP + eXIf injection with valid CRC32 & include_exif=false strip
    let mut raw_png = Vec::new();
    img.write_to(&mut Cursor::new(&mut raw_png), image::ImageFormat::Png)
        .unwrap();
    let parse_png_chunks = |bytes: &[u8]| -> Vec<([u8; 4], Vec<u8>)> {
        let mut chunks = Vec::new();
        let mut pos = 8usize;
        while pos + 12 <= bytes.len() {
            let len = u32::from_be_bytes(bytes[pos..pos + 4].try_into().unwrap()) as usize;
            let ty: [u8; 4] = bytes[pos + 4..pos + 8].try_into().unwrap();
            let data = bytes[pos + 8..pos + 8 + len].to_vec();
            let crc = u32::from_be_bytes(bytes[pos + 8 + len..pos + 12 + len].try_into().unwrap());
            assert_eq!(
                crc,
                crc32_ieee(&bytes[pos + 4..pos + 8 + len]),
                "CRC32 mismatch on {:?}",
                ty
            );
            chunks.push((ty, data));
            pos += 12 + len;
        }
        chunks
    };

    let png_with = inject_png_metadata(&raw_png, Some(&exif), captured_at, true);
    let chunks_with = parse_png_chunks(&png_with);
    assert_eq!(chunks_with[0].0, *b"IHDR");
    assert_eq!(chunks_with[1].0, *b"iCCP");
    assert!(chunks_with[1].1.starts_with(b"sRGB\0\x00\x78\x01"));
    assert_eq!(chunks_with[2].0, *b"eXIf");
    assert_eq!(&chunks_with[2].1[0..4], b"II\x2A\x00");

    let png_stripped = inject_png_metadata(&png_with, Some(&exif), captured_at, false);
    let chunks_stripped = parse_png_chunks(&png_stripped);
    assert!(chunks_stripped.iter().any(|(ty, _)| ty == b"iCCP"));
    assert!(!chunks_stripped.iter().any(|(ty, _)| ty == b"eXIf"));

    // 5. TIFF16 include_exif=false strips Tag 34665 while retaining Tag 34675
    let tiff_no_exif =
        encode_tiff16_bytes(&[1000u16; 12], 2, 2, Some(&exif), captured_at, false).unwrap();
    let tags_no_exif = parse_le_tiff_ifd0_tags(&tiff_no_exif);
    assert!(tags_no_exif.contains_key(&34_675));
    assert!(!tags_no_exif.contains_key(&34_665));
    assert!(!tags_no_exif.contains_key(&271));
}

#[test]
fn test_deepening_d10_ac_d10_2_vacuum_backup_restore_and_batch_xmp_sidecars() {
    let tmp = TempDir::new().unwrap();
    let db_path = tmp.path().join("catalog.db");
    let cache_dir = tmp.path().join("cache");
    let media_dir = TempDir::new().unwrap();
    let backup_dir = TempDir::new().unwrap();

    // Seed 3 distinct source photos and record their original SHA-256 hashes
    let mut source_paths = Vec::new();
    let mut source_hashes = Vec::new();
    for i in 0..3_u32 {
        let p = media_dir.path().join(format!("shoot_{:02}.png", i + 1));
        DynamicImage::ImageRgb8(create_colorful_rgb_image(48 + i * 8, 48))
            .save(&p)
            .unwrap();
        source_hashes.push(sha256_file(&p));
        source_paths.push(p);
    }

    let service = CatalogService::new(db_path.clone(), cache_dir).unwrap();
    let imported = service
        .import_folder(media_dir.path().to_str().unwrap())
        .unwrap();
    assert_eq!(imported.imported_count, 3);
    let ids: Vec<String> = imported.photos.iter().map(|p| p.id.clone()).collect();

    // Apply ratings, keywords, and 3-Way Color Grading edits before backup
    service
        .update_photo_metadata(
            &ids[0],
            PhotoMetadataPatch {
                rating: Some(5),
                flag: Some(Flag::Pick),
                color_label: Some(ColorLabel::Green),
            },
        )
        .unwrap();
    service
        .add_keywords(&ids[0], vec!["sunset".to_string(), "keeper".to_string()])
        .unwrap();
    service
        .update_photo_edits(
            &ids[0],
            EditSettings {
                exposure: 0.75,
                split_midtone_hue: 35.0,
                split_midtone_sat: 45.0,
                split_highlight_lum: 25.0,
                split_blending: 70.0,
                ..Default::default()
            },
        )
        .unwrap();

    // (a) Backup via VACUUM INTO + PRAGMA quick_check(1) == "ok"
    assert!(
        service.backup_catalog(db_path.to_str().unwrap()).is_err(),
        "backup_catalog must refuse overwriting the live catalog DB path"
    );

    let backup_file = backup_dir.path().join("darkknight_snapshot.db");
    let backup_res: CatalogBackupResult = service
        .backup_catalog(backup_file.to_str().unwrap())
        .unwrap();
    assert!(backup_res.verified_ok);
    assert_eq!(backup_res.photo_count, 3);
    assert!(backup_res.file_size > 0);
    assert!(backup_file.is_file());

    // Independent SQLite verification of the backup file
    {
        let check_conn = rusqlite::Connection::open(&backup_file).unwrap();
        let qc: String = check_conn
            .query_row("PRAGMA quick_check(1);", [], |row| row.get(0))
            .unwrap();
        assert_eq!(qc.to_ascii_lowercase(), "ok");
        let cnt: i64 = check_conn
            .query_row("SELECT COUNT(*) FROM photos", [], |row| row.get(0))
            .unwrap();
        assert_eq!(cnt, 3);
    }

    // Mutate the live catalog so we can verify safe rejection + full restore
    service.delete_photo_from_catalog(&ids[2]).unwrap();
    service
        .update_photo_metadata(
            &ids[0],
            PhotoMetadataPatch {
                rating: Some(1),
                flag: Some(Flag::Reject),
                color_label: None,
            },
        )
        .unwrap();
    assert_eq!(service.list_photos(None).unwrap().len(), 2);

    // (b1) Corrupt / non-SQLite file must be rejected cleanly WITHOUT touching live DB
    let corrupt_file = backup_dir.path().join("corrupt_not_sqlite.db");
    fs::write(&corrupt_file, b"definitely not a sqlite database payload").unwrap();
    assert!(service
        .restore_catalog(corrupt_file.to_str().unwrap())
        .is_err());

    // (b2) Valid SQLite DB missing `photos` table must also be rejected cleanly
    let wrong_schema_file = backup_dir.path().join("wrong_schema.db");
    {
        let c = rusqlite::Connection::open(&wrong_schema_file).unwrap();
        c.execute_batch("CREATE TABLE unrelated (id INTEGER PRIMARY KEY);")
            .unwrap();
    }
    assert!(service
        .restore_catalog(wrong_schema_file.to_str().unwrap())
        .is_err());

    // Live DB must still be completely unaltered after both rejected restore attempts
    let live_after_reject = service.list_photos(None).unwrap();
    assert_eq!(live_after_reject.len(), 2);
    let p0_after_reject = live_after_reject.iter().find(|p| p.id == ids[0]).unwrap();
    assert_eq!(p0_after_reject.rating, 1);

    // (b3) Restore valid backup -> creates safety `.pre_restore.bak`, restores all 3 photos & edits
    let restore_res: CatalogRestoreResult = service
        .restore_catalog(backup_file.to_str().unwrap())
        .unwrap();
    assert_eq!(restore_res.photo_count, 3);
    assert!(restore_res.safety_backup_path.ends_with(".pre_restore.bak"));
    assert!(Path::new(&restore_res.safety_backup_path).is_file());

    let restored_photos = service.list_photos(None).unwrap();
    assert_eq!(restored_photos.len(), 3);
    let restored_p0 = restored_photos.iter().find(|p| p.id == ids[0]).unwrap();
    assert_eq!(restored_p0.rating, 5);
    assert_eq!(restored_p0.flag, Flag::Pick);
    assert_eq!(restored_p0.color_label, ColorLabel::Green);
    assert_eq!(restored_p0.edits.split_midtone_hue, 35.0);
    assert_eq!(restored_p0.edits.split_midtone_sat, 45.0);
    assert_eq!(restored_p0.edits.split_highlight_lum, 25.0);
    assert_eq!(restored_p0.edits.split_blending, 70.0);
    assert!(restored_p0.keywords.contains(&"sunset".to_string()));

    // (c) Batch XMP Sidecar Export writes valid `.xmp` sidecars & leaves source files immutable
    let mut batch_ids = ids.clone();
    batch_ids.push("missing-photo-id-404".to_string());
    let batch_res: BatchXmpExportResult = service.export_xmp_sidecars_batch(batch_ids).unwrap();
    assert_eq!(batch_res.total_count, 4);
    assert_eq!(batch_res.succeeded_count, 3);
    assert_eq!(batch_res.failed_count, 1);
    assert!(!batch_res.items[3].success);
    assert!(batch_res.items[3].error.is_some());

    for item in &batch_res.items[..3] {
        assert!(item.success);
        let xmp_path = item.xmp_path.as_ref().expect("xmp_path must be populated");
        assert!(Path::new(xmp_path).is_file());
        let xml = fs::read_to_string(xmp_path).unwrap();
        let parsed = parse_xmp_sidecar(&xml).unwrap();
        if item.photo_id == ids[0] {
            assert_eq!(parsed.rating, Some(5));
            let parsed_edits = parsed.edits.expect("XMP must include EditSettings");
            assert_eq!(parsed_edits.split_midtone_sat, 45.0);
            assert_eq!(parsed_edits.split_blending, 70.0);
            assert!(parsed.keywords.contains(&"sunset".to_string()));
        }
    }

    // Verify 100% non-destructive immutability of all original image files
    for (path, orig_hash) in source_paths.iter().zip(source_hashes.iter()) {
        assert_eq!(&sha256_file(path), orig_hash);
    }
}

#[test]
fn test_d14_ac1_wide_gamut_color_spaces_and_icc_v21_profiles() {
    // 1. Serde defaults & camelCase round-trip for ExportColorSpace
    let legacy_opt: ExportOptions =
        serde_json::from_str(r#"{"format":"jpeg","quality":92,"outputPath":"out.jpg"}"#)
            .expect("legacy ExportOptions JSON must default colorSpace to srgb");
    assert_eq!(legacy_opt.color_space, ExportColorSpace::Srgb);

    let p3_opt: ExportOptions = serde_json::from_str(
        r#"{"format":"png","quality":95,"outputPath":"out.png","colorSpace":"displayP3"}"#,
    )
    .expect("displayP3 ExportOptions must deserialize");
    assert_eq!(p3_opt.color_space, ExportColorSpace::DisplayP3);
    assert!(serde_json::to_string(&p3_opt)
        .unwrap()
        .contains(r#""colorSpace":"displayP3""#));

    let adobe_batch: BatchExportOptions = serde_json::from_str(
        r#"{"photoIds":["p1"],"outputDir":"out","format":"tiff16","quality":100,"colorSpace":"adobeRgb"}"#,
    )
    .expect("adobeRgb BatchExportOptions must deserialize");
    assert_eq!(adobe_batch.color_space, ExportColorSpace::AdobeRgb);

    // 2. D65 white invariance (<= 1e-5) and accurate primary remapping for Display P3 & Adobe RGB
    for cs in [
        ExportColorSpace::Srgb,
        ExportColorSpace::DisplayP3,
        ExportColorSpace::AdobeRgb,
    ] {
        let (wr, wg, wb) = convert_srgb_pixel_to_color_space(1.0, 1.0, 1.0, cs);
        assert!(
            (wr - 1.0).abs() <= 1e-5 && (wg - 1.0).abs() <= 1e-5 && (wb - 1.0).abs() <= 1e-5,
            "D65 white must stay (1,1,1) in {:?}, got ({},{},{})",
            cs,
            wr,
            wg,
            wb
        );
        let (kr, kg, kb) = convert_srgb_pixel_to_color_space(0.0, 0.0, 0.0, cs);
        assert!(kr.abs() <= 1e-6 && kg.abs() <= 1e-6 && kb.abs() <= 1e-6);
    }

    // Saturated sRGB red (1, 0, 0) in Display P3: R ≈ 0.917488, G ≈ 0.200286, B ≈ 0.138562
    let (p3_r, p3_g, p3_b) =
        convert_srgb_pixel_to_color_space(1.0, 0.0, 0.0, ExportColorSpace::DisplayP3);
    assert!((p3_r - 0.917488).abs() <= 1e-4);
    assert!((p3_g - 0.200286).abs() <= 1e-4);
    assert!((p3_b - 0.138562).abs() <= 1e-4);

    // Saturated sRGB green (0, 1, 0) in Adobe RGB (1998): R ≈ 0.564954, G = 1.0, B ≈ 0.234434
    let (ad_r, ad_g, ad_b) =
        convert_srgb_pixel_to_color_space(0.0, 1.0, 0.0, ExportColorSpace::AdobeRgb);
    assert!((ad_r - 0.564954).abs() <= 1e-4);
    assert!((ad_g - 1.0).abs() <= 1e-5);
    assert!((ad_b - 0.234434).abs() <= 1e-4);

    // Zero-op fast-skip for Srgb on 8-bit and 16-bit buffers
    let mut srgb_buf8 = vec![255u8, 0, 0, 0, 255, 0, 255, 255, 255];
    let orig_buf8 = srgb_buf8.clone();
    convert_rgb8_color_space(&mut srgb_buf8, ExportColorSpace::Srgb);
    assert_eq!(srgb_buf8, orig_buf8);

    let mut p3_buf8 = orig_buf8.clone();
    convert_rgb8_color_space(&mut p3_buf8, ExportColorSpace::DisplayP3);
    assert!((p3_buf8[0] as i32 - 234).abs() <= 1);
    assert!((p3_buf8[1] as i32 - 51).abs() <= 1);
    assert!((p3_buf8[2] as i32 - 35).abs() <= 1);
    assert_eq!(&p3_buf8[6..9], &[255, 255, 255]);

    let mut adobe_buf16 = vec![0u16, 65_535, 0, 65_535, 65_535, 65_535];
    convert_rgb16_color_space(&mut adobe_buf16, ExportColorSpace::AdobeRgb);
    assert!(((adobe_buf16[0] as f32 / 65_535.0) - ad_r).abs() <= 1e-4);
    assert_eq!(adobe_buf16[1], 65_535);
    assert_eq!(&adobe_buf16[3..6], &[65_535, 65_535, 65_535]);

    // 3. Genuine ICC v2.1 profiles for all 3 spaces: header, tags, D50 sums, descriptions
    let profiles = [
        (
            ExportColorSpace::Srgb,
            "sRGB IEC61966-2.1",
            b"sRGB\0\x00".as_slice(),
        ),
        (
            ExportColorSpace::DisplayP3,
            "Display P3",
            b"Display P3\0\x00".as_slice(),
        ),
        (
            ExportColorSpace::AdobeRgb,
            "Adobe RGB (1998)",
            b"Adobe RGB (1998)\0\x00".as_slice(),
        ),
    ];
    let mut seen_profiles = Vec::new();
    for (cs, desc_text, _png_prefix) in profiles {
        let icc = build_icc_profile(cs);
        assert!(icc.len() <= 3584 && icc.len() >= 256);
        assert_eq!(
            u32::from_be_bytes(icc[0..4].try_into().unwrap()) as usize,
            icc.len()
        );
        assert_eq!(&icc[8..12], &[0x02, 0x10, 0x00, 0x00]);
        assert_eq!(&icc[36..40], b"acsp");
        assert_eq!(u32::from_be_bytes(icc[128..132].try_into().unwrap()), 9);
        assert!(
            icc.windows(desc_text.len())
                .any(|w| w == desc_text.as_bytes()),
            "ICC profile for {:?} must contain description '{}'",
            cs,
            desc_text
        );
        seen_profiles.push(icc);
    }
    assert_ne!(seen_profiles[0], seen_profiles[1]);
    assert_ne!(seen_profiles[1], seen_profiles[2]);
    assert_ne!(seen_profiles[0], seen_profiles[2]);

    // 4. End-to-end JPEG (APP2), PNG (iCCP), and TIFF16 (Tag 34675) export per color space
    let (_tmp, service) = setup_service();
    let media_dir = TempDir::new().unwrap();
    let out_dir = TempDir::new().unwrap();
    let src_path = media_dir.path().join("red_swatch.png");
    RgbImage::from_pixel(16, 16, Rgb([255, 0, 0]))
        .save(&src_path)
        .unwrap();
    let imported = service
        .import_folder(&media_dir.path().to_string_lossy())
        .unwrap();
    let photo_id = imported.photos[0].id.clone();

    for (cs, desc_text, png_prefix) in profiles {
        let tag = format!("{:?}", cs).to_ascii_lowercase();
        let jpg_path = out_dir.path().join(format!("{}.jpg", tag));
        let png_path = out_dir.path().join(format!("{}.png", tag));
        let tif_path = out_dir.path().join(format!("{}.tif", tag));

        service
            .export_photo(
                &photo_id,
                ExportOptions {
                    format: ExportFormat::Jpeg,
                    quality: 96,
                    output_path: jpg_path.to_string_lossy().to_string(),
                    max_edge: None,
                    watermark: None,
                    include_exif: true,
                    output_sharpening: None,
                    color_space: cs,
                    border: None,
                },
            )
            .unwrap();
        let jpg_bytes = fs::read(&jpg_path).unwrap();
        assert_eq!(&jpg_bytes[0..2], &[0xFF, 0xD8]);
        assert!(jpg_bytes
            .windows(16)
            .any(|w| w[0..2] == [0xFF, 0xE2] && &w[4..16] == b"ICC_PROFILE\0"));
        assert!(jpg_bytes
            .windows(desc_text.len())
            .any(|w| w == desc_text.as_bytes()));

        service
            .export_photo(
                &photo_id,
                ExportOptions {
                    format: ExportFormat::Png,
                    quality: 96,
                    output_path: png_path.to_string_lossy().to_string(),
                    max_edge: None,
                    watermark: None,
                    include_exif: true,
                    output_sharpening: None,
                    color_space: cs,
                    border: None,
                },
            )
            .unwrap();
        let png_bytes = fs::read(&png_path).unwrap();
        assert!(png_bytes.windows(4).any(|w| w == b"iCCP"));
        assert!(png_bytes.windows(png_prefix.len()).any(|w| w == png_prefix));
        assert!(png_bytes
            .windows(desc_text.len())
            .any(|w| w == desc_text.as_bytes()));

        service
            .export_photo(
                &photo_id,
                ExportOptions {
                    format: ExportFormat::Tiff16,
                    quality: 100,
                    output_path: tif_path.to_string_lossy().to_string(),
                    max_edge: None,
                    watermark: None,
                    include_exif: true,
                    output_sharpening: None,
                    color_space: cs,
                    border: None,
                },
            )
            .unwrap();
        let tif_bytes = fs::read(&tif_path).unwrap();
        let ifd0_tags = parse_le_tiff_ifd0_tags(&tif_bytes);
        let expected_icc = build_icc_profile(cs);
        assert_eq!(
            tiff_ifd0_tag_bytes(&tif_bytes, &ifd0_tags, 34_675),
            Some(expected_icc.as_slice())
        );
    }

    // Direct metadata_inject *_with_color_space helper sanity check
    let dummy_tif = encode_tiff16_bytes_with_color_space(
        &[65_535u16, 0, 0],
        1,
        1,
        None,
        None,
        false,
        ExportColorSpace::DisplayP3,
    )
    .unwrap();
    assert!(dummy_tif.windows(10).any(|w| w == b"Display P3"));
    let dummy_jpg = inject_jpeg_metadata_with_color_space(
        &[0xFF, 0xD8, 0xFF, 0xD9],
        None,
        None,
        false,
        ExportColorSpace::AdobeRgb,
    );
    assert!(dummy_jpg.windows(16).any(|w| w == b"Adobe RGB (1998)"));
    let mut minimal_png = Vec::new();
    DynamicImage::ImageRgb8(RgbImage::from_pixel(2, 2, Rgb([200, 100, 50])))
        .write_to(&mut Cursor::new(&mut minimal_png), image::ImageFormat::Png)
        .unwrap();
    let dummy_png = inject_png_metadata_with_color_space(
        &minimal_png,
        None,
        None,
        false,
        ExportColorSpace::DisplayP3,
    );
    assert!(dummy_png.windows(12).any(|w| w == b"Display P3\0\x00"));
}

#[test]
fn test_d16_ac2_iptc_batch_sqlite_v5_xmp_and_export_embedding() {
    const {
        assert!(CURRENT_SCHEMA_VERSION >= 5);
    }
    let (_tmp, service) = setup_service();
    let media_dir = TempDir::new().unwrap();
    let out_dir = TempDir::new().unwrap();

    let p1_path = media_dir.path().join("gallery_a.png");
    let p2_path = media_dir.path().join("gallery_b.png");
    RgbImage::from_pixel(24, 16, Rgb([120, 150, 180]))
        .save(&p1_path)
        .unwrap();
    RgbImage::from_pixel(24, 16, Rgb([180, 140, 100]))
        .save(&p2_path)
        .unwrap();
    let p1_hash = sha256_file(&p1_path);

    let imported = service
        .import_folder(&media_dir.path().to_string_lossy())
        .unwrap();
    assert_eq!(imported.photos.len(), 2);
    let ids: Vec<String> = imported.photos.iter().map(|p| p.id.clone()).collect();

    // 1. Atomic batch IPTC update persists & hydrates cleanly.
    let iptc = IptcMetadata {
        title: Some("Golden Hour Harbor".to_string()),
        caption: Some("Long exposure over calm water".to_string()),
        creator: Some("Jane Photographer".to_string()),
        copyright: Some("Copyright 2026 Studio DK".to_string()),
    };
    let updated = service
        .update_photo_iptc_batch(ids.clone(), iptc.clone())
        .unwrap();
    assert_eq!(updated.len(), 2);
    for rec in &updated {
        assert_eq!(rec.iptc.as_ref(), Some(&iptc));
    }

    // 2. XMP sidecar dc:title / dc:description / dc:creator / dc:rights round-trip.
    let xmp_res = service.export_xmp_sidecar(&ids[0]).unwrap();
    assert!(xmp_res.xml.contains("<dc:title>"));
    assert!(xmp_res.xml.contains("<dc:description>"));
    assert!(xmp_res.xml.contains("<dc:creator>"));
    assert!(xmp_res.xml.contains("<dc:rights>"));
    let parsed_xmp = darkknight_lib::xmp::parse_xmp_sidecar(&xmp_res.xml).unwrap();
    assert_eq!(parsed_xmp.iptc.as_ref(), Some(&iptc));

    // 3. Export embedding into JPEG (APP1 IFD0), PNG (tEXt), and TIFF16 (IFD0 270/315/33432).
    let jpg_path = out_dir.path().join("iptc_test.jpg");
    let png_path = out_dir.path().join("iptc_test.png");
    let tif_path = out_dir.path().join("iptc_test.tif");

    service
        .export_photo(
            &ids[0],
            ExportOptions {
                format: ExportFormat::Jpeg,
                quality: 92,
                output_path: jpg_path.to_string_lossy().to_string(),
                max_edge: None,
                watermark: None,
                include_exif: true,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .unwrap();
    let jpg_bytes = fs::read(&jpg_path).unwrap();
    assert!(jpg_bytes
        .windows(29)
        .any(|w| w == b"Long exposure over calm water"));
    assert!(jpg_bytes.windows(17).any(|w| w == b"Jane Photographer"));
    assert!(jpg_bytes
        .windows(24)
        .any(|w| w == b"Copyright 2026 Studio DK"));

    service
        .export_photo(
            &ids[0],
            ExportOptions {
                format: ExportFormat::Png,
                quality: 100,
                output_path: png_path.to_string_lossy().to_string(),
                max_edge: None,
                watermark: None,
                include_exif: true,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .unwrap();
    let png_bytes = fs::read(&png_path).unwrap();
    assert!(png_bytes.windows(4).any(|w| w == b"tEXt"));
    assert!(png_bytes
        .windows(24)
        .any(|w| w == b"Title\0Golden Hour Harbor"));
    assert!(png_bytes
        .windows(41)
        .any(|w| w == b"Description\0Long exposure over calm water"));
    assert!(png_bytes
        .windows(24)
        .any(|w| w == b"Author\0Jane Photographer"));
    assert!(png_bytes
        .windows(34)
        .any(|w| w == b"Copyright\0Copyright 2026 Studio DK"));

    service
        .export_photo(
            &ids[0],
            ExportOptions {
                format: ExportFormat::Tiff16,
                quality: 100,
                output_path: tif_path.to_string_lossy().to_string(),
                max_edge: None,
                watermark: None,
                include_exif: true,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .unwrap();
    let tif_bytes = fs::read(&tif_path).unwrap();
    let ifd0 = parse_le_tiff_ifd0_tags(&tif_bytes);
    assert_eq!(
        tiff_ifd0_tag_bytes(&tif_bytes, &ifd0, 270),
        Some(b"Long exposure over calm water\0".as_slice())
    );
    assert_eq!(
        tiff_ifd0_tag_bytes(&tif_bytes, &ifd0, 315),
        Some(b"Jane Photographer\0".as_slice())
    );
    assert_eq!(
        tiff_ifd0_tag_bytes(&tif_bytes, &ifd0, 33_432),
        Some(b"Copyright 2026 Studio DK\0".as_slice())
    );
    assert_eq!(sha256_file(&p1_path), p1_hash);
}
