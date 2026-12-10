use std::fs;
use std::io::{self, Cursor, Read, Seek, SeekFrom};
use std::path::Path;

use image::{DynamicImage, RgbImage};
use tempfile::TempDir;

use darkknight_lib::imaging::pipeline_hdr16::{
    apply_edits_f32_linear, apply_edits_f32_linear_to_rgb16,
};
use darkknight_lib::imaging::{
    apply_camera_profile, build_synthetic_cr3_fixture, build_synthetic_cr3_fixture_with_mdat,
    builtin_lens_profiles, export_photo_file, extract_cr3_preview_jpeg, extract_cr3_thumbnail_jpeg,
    extract_exif, extract_exif_from_png_bytes, extract_exif_from_tiff_bytes, extract_exif_software,
    format_lens_specification, is_cr3_bytes, is_supported_extension, match_lens_profile,
    normalize_lens_name, open_analysis_image, parse_cr3_metadata_reader, parse_exif_bytes,
    parse_exif_software_bytes, parse_lens_profiles_json, resolve_builtin_lens_profile,
    resolve_canon_lens_fallback, supported_format_for_path, BUILTIN_LENS_PROFILES_JSON,
    SOFTWARE_TAG,
};
use darkknight_lib::models::{
    CameraProfile, ColorLabel, EditSettings, ExifData, ExportColorSpace, ExportFormat,
    ExportOptions, Flag, PhotoRecord,
};
use darkknight_lib::raw::{
    apply_matrix_3x3, compute_as_shot_kelvin, compute_cam_to_srgb_from_xyz_d65_to_cam,
    compute_cam_to_srgb_from_xyz_to_cam, compute_cam_to_srgb_from_xyz_to_cam_with_illuminant,
    compute_canon_eos_r50_cam_to_srgb, decode_raw_image, decode_worldwide_raw_preview_image,
    demosaic_bayer_with_matrix_f32_linear, demosaic_u16_bayer_bilinear, demosaic_u16_bayer_mhc,
    extract_raw_preview_jpeg_with_orientation_from_path,
    extract_raw_preview_jpeg_with_orientation_from_reader, invert_3x3, is_canon_eos_r50_model,
    is_raw_extension, is_raw_path, linear_to_srgb, matmul_3x3, normalize_wb_coeffs,
    raw_format_for_path, read_raw_dimensions, recover_highlight_pixel, row_normalize_3x3,
    CANON_EOS_R50_COLOR_MATRIX_2_F64, IDENTITY_3X3, XYZ_D65_TO_LINEAR_SRGB,
};
use darkknight_lib::xmp::{parse_xmp_sidecar, serialize_xmp_sidecar};

use crate::common::{create_colorful_rgb_image, encode_test_jpeg, setup_service, sha256_file};

#[test]
fn test_sprint4_ac41_raw_extensions_bayer_demosaic_and_error_handling() {
    // 1. Supported RAW extensions (case-insensitive)
    for (file, expected_fmt) in [
        ("IMG_001.dng", "dng"),
        ("IMG_002.DNG", "dng"),
        ("DSC_100.cr2", "cr2"),
        ("DSC_101.NEF", "nef"),
        ("A7M4_01.arw", "arw"),
        ("XT5_001.RAF", "raf"),
        ("OM1_001.orf", "orf"),
        ("S5II_01.rw2", "rw2"),
    ] {
        let p = Path::new(file);
        assert!(is_raw_path(p), "Expected '{}' to be detected as RAW", file);
        assert_eq!(supported_format_for_path(p), Some(expected_fmt));
    }
    assert!(!is_raw_path(Path::new("photo.jpg")));
    assert!(!is_raw_path(Path::new("notes.txt")));

    // 2. sRGB transfer curve & WB normalization math
    assert_eq!(linear_to_srgb(0.0), 0.0);
    assert!((linear_to_srgb(0.002) - 12.92 * 0.002).abs() < 1e-6);
    assert!((linear_to_srgb(0.18) - 0.461356).abs() < 0.002);
    assert!((linear_to_srgb(1.0) - 1.0).abs() < 1e-6);
    assert_eq!(linear_to_srgb(-0.5), 0.0);
    assert_eq!(linear_to_srgb(f32::NAN), 0.0);

    let wb = normalize_wb_coeffs([2.0, 1.0, 1.5, 1.0]);
    assert!((wb[0] - 2.0).abs() < 1e-6);
    assert!((wb[1] - 1.0).abs() < 1e-6);
    assert!((wb[2] - 1.5).abs() < 1e-6);
    assert_eq!(
        normalize_wb_coeffs([0.0, 0.0, 0.0, 0.0]),
        [1.0, 1.0, 1.0, 1.0]
    );

    // 3. Synthetic 14-bit RGGB Bayer CFA demosaicing (uniform mid-gray scene)
    let w = 16usize;
    let h = 16usize;
    let black = [512_u16; 4];
    let white = [16383_u16; 4];
    // Raw level corresponding to ~0.25 linear (sRGB ~0.537 -> ~137/255)
    let mid_raw = 512 + ((16383 - 512) / 4);
    let gray_cfa = vec![mid_raw; w * h];
    let gray_rgb =
        demosaic_u16_bayer_bilinear(&gray_cfa, w, h, "RGGB", black, white, [1.0, 1.0, 1.0, 1.0])
            .expect("uniform gray RGGB demosaic should succeed");
    assert_eq!(gray_rgb.width(), w as u32);
    assert_eq!(gray_rgb.height(), h as u32);
    let center = gray_rgb.get_pixel(8, 8).0;
    assert!(
        (center[0] as i32 - 137).abs() <= 2
            && (center[1] as i32 - 137).abs() <= 2
            && (center[2] as i32 - 137).abs() <= 2,
        "Expected sRGB ~137 neutral gray after linear_to_srgb(0.25), got {:?}",
        center
    );

    // 4. Synthetic RGGB pure-red scene (only R sites illuminated)
    let mut red_cfa = vec![512_u16; w * h];
    for y in 0..h {
        for x in 0..w {
            if y % 2 == 0 && x % 2 == 0 {
                red_cfa[y * w + x] = 16383; // R site at full saturation
            }
        }
    }
    let red_rgb =
        demosaic_u16_bayer_bilinear(&red_cfa, w, h, "RGGB", black, white, [1.0, 1.0, 1.0, 1.0])
            .expect("pure red RGGB demosaic should succeed");
    for y in 2..(h - 2) {
        for x in 2..(w - 2) {
            let px = red_rgb.get_pixel(x as u32, y as u32).0;
            assert!(
                px[0] >= 250 && px[1] <= 5 && px[2] <= 5,
                "Expected pure red at ({}, {}), got {:?}",
                x,
                y,
                px
            );
        }
    }

    // 5. Synthetic BGGR pure-blue scene (only B sites at even,even illuminated)
    let mut blue_cfa = vec![512_u16; w * h];
    for y in 0..h {
        for x in 0..w {
            if y % 2 == 0 && x % 2 == 0 {
                blue_cfa[y * w + x] = 16383; // B site in BGGR
            }
        }
    }
    let blue_rgb =
        demosaic_u16_bayer_bilinear(&blue_cfa, w, h, "BGGR", black, white, [1.0, 1.0, 1.0, 1.0])
            .expect("pure blue BGGR demosaic should succeed");
    let b_px = blue_rgb.get_pixel(7, 7).0;
    assert!(
        b_px[2] >= 250 && b_px[0] <= 5 && b_px[1] <= 5,
        "Expected pure blue in BGGR demosaic, got {:?}",
        b_px
    );

    // 6. Graceful error handling on corrupted / malformed RAW files (zero panics!)
    let tmp_dir = TempDir::new().unwrap();
    let corrupt_dng = tmp_dir.path().join("corrupted.dng");
    fs::write(&corrupt_dng, b"NOT A VALID DNG OR TIFF HEADER 0123456789").unwrap();
    assert!(decode_raw_image(&corrupt_dng).is_err());
    assert!(read_raw_dimensions(&corrupt_dng).is_err());

    let truncated_cr2 = tmp_dir.path().join("truncated.cr2");
    fs::write(&truncated_cr2, b"II*\x00\x08\x00\x00\x00").unwrap();
    assert!(decode_raw_image(&truncated_cr2).is_err());

    // Importing a folder with corrupted RAW files + a valid PNG must succeed and skip bad RAWs cleanly
    let valid_png = tmp_dir.path().join("valid_frame.png");
    DynamicImage::ImageRgb8(create_colorful_rgb_image(120, 90))
        .save(&valid_png)
        .unwrap();

    let (_svc_tmp, service) = setup_service();
    let imported = service
        .import_folder(tmp_dir.path().to_str().unwrap())
        .expect("import_folder must skip corrupted RAWs without panicking");
    assert_eq!(imported.imported_count, 1);
    assert_eq!(imported.skipped_count, 2);
    assert_eq!(imported.photos[0].file_name, "valid_frame.png");
}

#[test]
fn test_sprint9_ac91_cr3_extension_registration_and_color_matrix() {
    // 1. Canon .CR3 extension registration (case-insensitive)
    for (file, ext) in [("IMG_0001.CR3", "CR3"), ("r50_shot.cr3", ".cr3")] {
        let p = Path::new(file);
        assert!(
            is_raw_extension(ext),
            "is_raw_extension must accept '{}'",
            ext
        );
        assert!(
            is_supported_extension(ext),
            "is_supported_extension must accept '{}'",
            ext
        );
        assert!(is_raw_path(p), "is_raw_path must accept '{}'", file);
        assert_eq!(raw_format_for_path(p), Some("cr3"));
        assert_eq!(supported_format_for_path(p), Some("cr3"));
    }
    assert!(is_supported_extension("jpeg"));
    assert!(!is_supported_extension("txt"));
    assert!(!is_raw_extension("jpg"));

    // 2. Canon EOS R50 D65 color matrix -> white-preserving Camera RGB -> linear sRGB 3x3
    let r50_xyz_to_cam = [
        [0.9269_f32, -0.2012, -0.1107],
        [-0.3990, 1.1762, 0.2527],
        [-0.0569, 0.2093, 0.4913],
    ];
    let cam_to_srgb = compute_cam_to_srgb_from_xyz_to_cam(r50_xyz_to_cam);
    assert_ne!(
        cam_to_srgb, IDENTITY_3X3,
        "EOS R50 color matrix must produce a non-identity Camera->sRGB transform"
    );
    for (row_idx, row) in cam_to_srgb.iter().enumerate() {
        let row_sum = row[0] + row[1] + row[2];
        assert!(
            (row_sum - 1.0).abs() < 1e-4,
            "Row {} of cam_to_srgb must preserve D65 white (sum == 1.0), got {}",
            row_idx,
            row_sum
        );
    }

    // Singular / zero matrix falls back safely to IDENTITY_3X3
    assert_eq!(
        compute_cam_to_srgb_from_xyz_to_cam([[0.0; 3]; 3]),
        IDENTITY_3X3
    );
}

struct CountingSeekReader<R> {
    inner: R,
    bytes_read: usize,
}

impl<R: Read> Read for CountingSeekReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let n = self.inner.read(buf)?;
        self.bytes_read += n;
        Ok(n)
    }
}

impl<R: Seek> Seek for CountingSeekReader<R> {
    fn seek(&mut self, pos: SeekFrom) -> io::Result<u64> {
        self.inner.seek(pos)
    }
}

#[test]
fn test_sprint9_ac92_cr3_isobmff_exif_streaming_mdat_skip_and_fast_thumbnail() {
    let preview_img = create_colorful_rgb_image(320, 213);
    let thumb_img = create_colorful_rgb_image(160, 106);
    let preview_jpeg = encode_test_jpeg(&preview_img, 90);
    let thumb_jpeg = encode_test_jpeg(&thumb_img, 80);

    // 1. Verify BOTH Little-Endian (II) and Big-Endian (MM) CR3 fixtures with a 2 MiB `mdat` box
    //    skipped in O(1) via streaming `Seek`.
    let mdat_bytes = 2 * 1024 * 1024;
    for be in [false, true] {
        let fixture = build_synthetic_cr3_fixture_with_mdat(
            be,
            &preview_jpeg,
            &thumb_jpeg,
            320,
            213,
            mdat_bytes,
        );
        assert!(is_cr3_bytes(&fixture));

        let mut reader = CountingSeekReader {
            inner: Cursor::new(&fixture),
            bytes_read: 0,
        };
        let meta = parse_cr3_metadata_reader(&mut reader);
        assert!(meta.is_cr3);
        assert_eq!(meta.width, 320);
        assert_eq!(meta.height, 213);
        assert_eq!(meta.exif.camera_make.as_deref(), Some("Canon"));
        assert_eq!(meta.exif.camera_model.as_deref(), Some("Canon EOS R50"));
        assert_eq!(
            meta.exif.lens.as_deref(),
            Some("RF-S18-45mm F4.5-6.3 IS STM")
        );
        assert_eq!(meta.exif.iso, Some(200));
        assert_eq!(meta.exif.shutter_speed.as_deref(), Some("1/500"));
        assert_eq!(meta.exif.aperture, Some(5.6));
        assert_eq!(meta.exif.focal_length, Some(35.0));
        assert_eq!(meta.captured_at.as_deref(), Some("2026-05-14T16:42:10Z"));
        assert!(
            reader.bytes_read < 8192,
            "Streaming CR3 box walker must skip 2 MiB mdat in O(1) (be={}), but read {} bytes",
            be,
            reader.bytes_read
        );

        let extracted_prvw =
            extract_cr3_preview_jpeg(&fixture).expect("PRVW JPEG must be extracted");
        assert_eq!(extracted_prvw, preview_jpeg);
        let extracted_thmb =
            extract_cr3_thumbnail_jpeg(&fixture).expect("THMB JPEG must be extracted");
        assert_eq!(extracted_thmb, thumb_jpeg);
    }

    // 2. Import synthetic Canon EOS R50 .CR3 file through CatalogService + verify Smart Collection
    //    and fast embedded thumbnailing.
    let media_dir = TempDir::new().unwrap();
    let cr3_path = media_dir.path().join("EOS_R50_0042.CR3");
    let cr3_bytes = build_synthetic_cr3_fixture_with_mdat(
        false,
        &preview_jpeg,
        &thumb_jpeg,
        320,
        213,
        512 * 1024,
    );
    fs::write(&cr3_path, &cr3_bytes).unwrap();
    let cr3_hash = sha256_file(&cr3_path);

    let (_svc_tmp, service) = setup_service();
    let imported = service
        .import_folder(media_dir.path().to_str().unwrap())
        .expect("import_folder must import Canon EOS R50 .CR3 cleanly");
    assert_eq!(imported.imported_count, 1);
    assert_eq!(imported.skipped_count, 0);

    let photo = &imported.photos[0];
    assert_eq!(photo.format, "cr3");
    assert_eq!(photo.width, 320);
    assert_eq!(photo.height, 213);
    assert_eq!(photo.exif.camera_make.as_deref(), Some("Canon"));
    assert_eq!(photo.exif.camera_model.as_deref(), Some("Canon EOS R50"));
    assert_eq!(
        photo.exif.lens.as_deref(),
        Some("RF-S18-45mm F4.5-6.3 IS STM")
    );
    assert_eq!(photo.exif.iso, Some(200));
    assert_eq!(photo.exif.shutter_speed.as_deref(), Some("1/500"));
    assert_eq!(photo.exif.aperture, Some(5.6));
    assert_eq!(photo.exif.focal_length, Some(35.0));
    assert_eq!(photo.captured_at.as_deref(), Some("2026-05-14T16:42:10Z"));

    // Built-in "Unedited RAWs" Smart Collection must match the newly imported .CR3
    let smart_collections = service
        .list_smart_collections()
        .expect("list_smart_collections must succeed");
    let unedited_raws = smart_collections
        .iter()
        .find(|sc| sc.id == "smart-unedited-raws")
        .expect("Built-in 'Unedited RAWs' smart collection must exist");
    assert_eq!(
        unedited_raws.photo_count, 1,
        "Unedited Canon .CR3 must appear in 'Unedited RAWs' smart collection"
    );

    // Fast CR3 thumbnail extraction (THMB/PRVW path)
    let thumb = service
        .get_photo_thumbnail(&photo.id)
        .expect("get_photo_thumbnail must succeed for .CR3");
    assert_eq!(thumb.mime_type, "image/jpeg");
    assert!(thumb.width > 0 && thumb.width <= 400);
    assert!(thumb.height > 0 && thumb.height <= 400);
    assert!(thumb.data_url.starts_with("data:image/jpeg;base64,"));
    assert!(thumb.cache_path.is_some());

    // Corrupt / non-CR3 input fails gracefully without panicking
    let corrupt_cr3 = media_dir.path().join("corrupt.cr3");
    fs::write(&corrupt_cr3, b"NOT A VALID ISOBMFF CR3 FILE").unwrap();
    assert!(!is_cr3_bytes(b"NOT A VALID ISOBMFF CR3 FILE"));
    assert!(extract_cr3_preview_jpeg(b"NOT A VALID ISOBMFF CR3 FILE").is_none());
    assert!(decode_raw_image(&corrupt_cr3).is_err());
    assert!(read_raw_dimensions(&corrupt_cr3).is_err());

    // Source .CR3 remains 100% immutable
    assert_eq!(sha256_file(&cr3_path), cr3_hash);
}

#[test]
fn test_sprint9_ac93_camera_profile_legacy_json_xmp_and_cr3_export_immutability() {
    // 1. Legacy Sprint 1-8 EditSettings JSON without `cameraProfile` deserializes to Standard
    let legacy_json = r#"{"temperature":0.0,"tint":0.0,"exposure":0.0,"contrast":0.0}"#;
    let legacy_edits: EditSettings =
        serde_json::from_str(legacy_json).expect("Legacy EditSettings JSON must deserialize");
    assert_eq!(legacy_edits.camera_profile, CameraProfile::Standard);
    assert!(!legacy_edits.has_camera_profile_edit());
    assert!(legacy_edits.is_identity());

    // 2. CameraProfile::Standard is an exact identity fast-skip
    for (r, g, b) in [(0.2_f32, 0.5, 0.8), (0.75, 0.3, 0.15), (0.0, 1.0, 0.5)] {
        assert_eq!(
            apply_camera_profile(r, g, b, CameraProfile::Standard),
            (r, g, b),
            "CameraProfile::Standard must be an exact mathematical identity"
        );
    }

    // 3. CameraProfile::Monochrome produces exact grayscale (R == G == B) and Landscape boosts chroma
    let mono_px = apply_camera_profile(0.75, 0.42, 0.20, CameraProfile::Monochrome);
    assert!(
        (mono_px.0 - mono_px.1).abs() < 1e-6 && (mono_px.1 - mono_px.2).abs() < 1e-6,
        "Monochrome profile must produce R == G == B, got {:?}",
        mono_px
    );
    let std_chroma = 0.75_f32 - 0.20_f32;
    let land_px = apply_camera_profile(0.75, 0.42, 0.20, CameraProfile::Landscape);
    let land_chroma =
        land_px.0.max(land_px.1.max(land_px.2)) - land_px.0.min(land_px.1.min(land_px.2));
    assert!(
        land_chroma > std_chroma,
        "Landscape profile must visibly increase color chroma ({} > {})",
        land_chroma,
        std_chroma
    );

    // 4. End-to-end Canon EOS R50 .CR3 import -> CameraProfile::Monochrome edit -> XMP -> Export
    let preview_img = create_colorful_rgb_image(320, 213);
    let thumb_img = create_colorful_rgb_image(160, 106);
    let cr3_bytes = build_synthetic_cr3_fixture(
        false,
        &encode_test_jpeg(&preview_img, 92),
        &encode_test_jpeg(&thumb_img, 80),
        320,
        213,
    );

    let media_dir = TempDir::new().unwrap();
    let export_dir = TempDir::new().unwrap();
    let cr3_path = media_dir.path().join("DK_005_Atrium_R50.CR3");
    fs::write(&cr3_path, &cr3_bytes).unwrap();
    let cr3_hash_before = sha256_file(&cr3_path);

    let (_svc_tmp, service) = setup_service();
    let imported = service
        .import_folder(media_dir.path().to_str().unwrap())
        .expect("import_folder must import .CR3");
    let photo_id = imported.photos[0].id.clone();

    // Apply CameraProfile::Monochrome edit
    let mono_edits = EditSettings {
        camera_profile: CameraProfile::Monochrome,
        ..Default::default()
    };
    assert!(mono_edits.has_camera_profile_edit());
    assert!(mono_edits.has_edits());

    let updated = service
        .update_photo_edits(&photo_id, mono_edits)
        .expect("update_photo_edits must persist CameraProfile::Monochrome");
    assert_eq!(updated.edits.camera_profile, CameraProfile::Monochrome);

    // Once edited, photo leaves "Unedited RAWs" Smart Collection
    let smart_after = service.list_smart_collections().unwrap();
    let unedited_raws = smart_after
        .iter()
        .find(|sc| sc.id == "smart-unedited-raws")
        .unwrap();
    assert_eq!(
        unedited_raws.photo_count, 0,
        "Edited .CR3 with Monochrome CameraProfile must leave 'Unedited RAWs'"
    );

    // XMP sidecar serialization & CRS fallback parsing for CameraProfile
    let xmp_xml = serialize_xmp_sidecar(&updated).expect("serialize_xmp_sidecar must succeed");
    assert!(
        xmp_xml.contains("crs:CameraProfile=\"Camera Monochrome\""),
        "XMP sidecar must serialize crs:CameraProfile"
    );
    let parsed_full = parse_xmp_sidecar(&xmp_xml).expect("parse_xmp_sidecar must succeed");
    assert_eq!(
        parsed_full.edits.as_ref().unwrap().camera_profile,
        CameraProfile::Monochrome
    );

    let crs_only_xmp = r#"<x:xmpmeta xmlns:x="adobe:ns:meta/">
        <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
            <rdf:Description rdf:about="" xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/" crs:CameraProfile="Camera Landscape" crs:Exposure2012="0.50" />
        </rdf:RDF>
    </x:xmpmeta>"#;
    let parsed_crs =
        parse_xmp_sidecar(crs_only_xmp).expect("CRS-only XMP fallback must parse CameraProfile");
    assert_eq!(
        parsed_crs.edits.as_ref().unwrap().camera_profile,
        CameraProfile::Landscape
    );

    // Export edited .CR3 to PNG and verify exact grayscale (R == G == B)
    let png_out = export_dir.path().join("DK_005_Atrium_R50_mono.png");
    let png_export = service
        .export_photo(
            &photo_id,
            ExportOptions {
                format: ExportFormat::Png,
                quality: 95,
                output_path: png_out.to_string_lossy().to_string(),
                max_edge: None,
                watermark: None,
                include_exif: true,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .expect("export_photo (PNG) must succeed for edited .CR3");
    assert_eq!(png_export.width, 320);
    assert_eq!(png_export.height, 213);
    assert!(png_export.file_size > 0);

    let exported_png = image::open(&png_export.output_path)
        .expect("exported PNG must be readable")
        .to_rgb8();
    for px in exported_png.pixels() {
        assert!(
            px[0] == px[1] && px[1] == px[2],
            "Monochrome .CR3 export must have R == G == B for every pixel, got {:?}",
            px
        );
    }

    // Export edited .CR3 to JPEG as well
    let jpg_out = export_dir.path().join("DK_005_Atrium_R50_web.jpg");
    let jpg_export = service
        .export_photo(
            &photo_id,
            ExportOptions {
                format: ExportFormat::Jpeg,
                quality: 92,
                output_path: jpg_out.to_string_lossy().to_string(),
                max_edge: None,
                watermark: None,
                include_exif: true,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .expect("export_photo (JPEG) must succeed for edited .CR3");
    assert_eq!(jpg_export.width, 320);
    assert_eq!(jpg_export.height, 213);
    assert!(jpg_export.file_size > 0);

    // Verify original .CR3 file SHA-256 hash is 100% immutable!
    assert_eq!(
        sha256_file(&cr3_path),
        cr3_hash_before,
        "Original Canon .CR3 file MUST remain 100% byte-for-byte immutable"
    );
}

#[test]
fn test_deepening_d2_ac_d2_1_eos_r50_color_matrix_and_highlight_magenta_recovery() {
    // (a) Canon EOS R50 model matching + row-normalized Cam -> Linear sRGB matrix
    assert!(is_canon_eos_r50_model("Canon EOS R50"));
    assert!(is_canon_eos_r50_model("eos r50"));
    assert!(!is_canon_eos_r50_model("Canon EOS R5"));

    let mat = compute_canon_eos_r50_cam_to_srgb();
    assert_ne!(
        mat, IDENTITY_3X3,
        "EOS R50 ColorMatrix2 must produce a non-identity Camera->sRGB matrix"
    );

    // Neutral white (1, 1, 1) must map to (1, 1, 1) within <= 1e-4
    let neutral = apply_matrix_3x3(&mat, [1.0, 1.0, 1.0]);
    for (c, v) in neutral.iter().enumerate() {
        assert!(
            (*v - 1.0).abs() <= 1e-4,
            "AC-D2.1(a): EOS R50 neutral channel {} drifted from 1.0: got {:.6}",
            c,
            v
        );
    }

    // Saturated camera red & green primaries rotate meaningfully (non-diagonal response)
    let rot_r = apply_matrix_3x3(&mat, [0.8, 0.2, 0.2]);
    let rot_g = apply_matrix_3x3(&mat, [0.2, 0.8, 0.2]);
    assert!(rot_r[0] > rot_r[1] && rot_r[0] > 0.85);
    assert!(rot_g[1] > rot_g[0] && rot_g[1] > rot_g[2]);

    // (b) Pre-WB Highlight Magenta Recovery on G-clipped sunlit sky (G >= 0.99, R & B unclipped)
    let wb = normalize_wb_coeffs([2.1, 1.0, 1.6, 1.0]);
    let rec = recover_highlight_pixel([0.62, 0.99, 0.72], wb);
    assert!(
        (rec[0] - rec[1]).abs() <= 2.0 / 255.0 && (rec[2] - rec[1]).abs() <= 2.0 / 255.0,
        "AC-D2.1(b): G-clipped sky must reconstruct neutral white without magenta cast, got {:?}",
        rec
    );

    // Full 14-bit RGGB synthetic Bayer sky with G saturated at 0.992, R=0.60, B=0.70
    let (w, h) = (32usize, 32usize);
    let black = [512_u16; 4];
    let white = [16383_u16; 4];
    let span = (16383 - 512) as f32;
    let mut bayer = vec![0_u16; w * h];
    for y in 0..h {
        for x in 0..w {
            let norm = match (y & 1, x & 1) {
                (0, 0) => 0.60, // R unclipped
                (1, 1) => 0.70, // B unclipped
                _ => 0.992,     // G clipped >= 0.985
            };
            bayer[y * w + x] = (512.0 + norm * span).round() as u16;
        }
    }
    let sky_rgb = demosaic_u16_bayer_mhc(
        &bayer,
        w,
        h,
        "RGGB",
        black,
        white,
        [2.1, 1.0, 1.6, 1.0],
        mat,
    )
    .expect("EOS R50 MHC demosaic on G-clipped sky must succeed");
    let px = sky_rgb.get_pixel(16, 16).0;
    assert!(
        (px[0] as i32 - px[1] as i32).abs() <= 2 && (px[2] as i32 - px[1] as i32).abs() <= 2,
        "AC-D2.1(b): Demosaiced G-clipped Bayer sky must be neutral white (<= 2/255 delta), got {:?}",
        px
    );
    assert!(
        px[1] >= 245,
        "AC-D2.1(b): Recovered sky highlight must remain bright white, got {:?}",
        px
    );
}

#[test]
fn test_deepening_d2_ac_d2_2_mhc_5x5_zipper_suppression() {
    let (w, h) = (64usize, 64usize);
    let black = [512_u16; 4];
    let white = [16383_u16; 4];
    let span = (16383 - 512) as f32;
    let smoothstep_f32 = |e0: f32, e1: f32, x: f32| -> f32 {
        let t = ((x - e0) / (e1 - e0)).clamp(0.0, 1.0);
        t * t * (3.0 - 2.0 * t)
    };

    // Achromatic optically-sampled diagonal edge + slanted high-frequency grating (true R == G == B)
    let mut bayer = vec![0_u16; w * h];
    for y in 0..h {
        for x in 0..w {
            let v = if y < 32 {
                let d = (x as f32 * 0.7 + y as f32 * 0.7 - 44.0) / 1.8;
                0.12 + 0.76 * smoothstep_f32(-1.0, 1.0, d)
            } else {
                0.5 + 0.35 * (x as f32 * 0.75 + y as f32 * 0.35).sin()
            };
            bayer[y * w + x] = (512.0 + v.clamp(0.0, 1.0) * span).round() as u16;
        }
    }

    let wb = [1.0_f32, 1.0, 1.0, 1.0];
    let bil = demosaic_u16_bayer_bilinear(&bayer, w, h, "RGGB", black, white, wb)
        .expect("3x3 bilinear demosaic must succeed");
    let mhc = demosaic_u16_bayer_mhc(&bayer, w, h, "RGGB", black, white, wb, IDENTITY_3X3)
        .expect("5x5 MHC demosaic must succeed");

    let chroma_error = |img: &RgbImage| -> f64 {
        let mut total = 0.0_f64;
        for y in 4..(h as u32 - 4) {
            for x in 4..(w as u32 - 4) {
                let p = img.get_pixel(x, y).0;
                total += (p[0] as f64 - p[1] as f64).abs()
                    + (p[2] as f64 - p[1] as f64).abs()
                    + (p[0] as f64 - p[2] as f64).abs();
            }
        }
        total
    };

    let err_bil = chroma_error(&bil);
    let err_mhc = chroma_error(&mhc);
    let reduction = 1.0 - (err_mhc / err_bil.max(1e-9));
    assert!(
        reduction >= 0.30,
        "AC-D2.2: 5x5 MHC zipper chroma error reduction must be >= 30% vs 3x3 bilinear (got {:.1}%, bil={:.1}, mhc={:.1})",
        reduction * 100.0,
        err_bil,
        err_mhc
    );
}

#[test]
fn test_deepening_d7_ac_d7_5_exported_exif_roundtrip_and_canon_rfs_lens_fallback() {
    // 1. Dynamic EXIF Software tag must always match Cargo package version
    let expected_software = format!("DarkKnight {}", env!("CARGO_PKG_VERSION"));
    assert_eq!(SOFTWARE_TAG, expected_software);
    assert!(SOFTWARE_TAG.starts_with("DarkKnight "));

    // 2. Export a Canon EOS R50 photo to JPEG, PNG, and 16-bit TIFF with include_exif=true
    let tmp = TempDir::new().unwrap();
    let src_path = tmp.path().join("canon_eos_r50_source.png");
    DynamicImage::ImageRgb8(create_colorful_rgb_image(32, 24))
        .save(&src_path)
        .unwrap();

    let expected_exif = ExifData {
        camera_make: Some("Canon".to_string()),
        camera_model: Some("Canon EOS R50".to_string()),
        lens: Some("RF-S 18-45mm F4.5-6.3 IS STM".to_string()),
        iso: Some(400),
        shutter_speed: Some("1/250".to_string()),
        aperture: Some(5.6),
        focal_length: Some(35.0),
        as_shot_kelvin: None,
    };
    let captured_at = Some("2026-06-15T14:30:22Z".to_string());

    let photo = PhotoRecord {
        id: "d7-eos-r50-roundtrip".to_string(),
        file_path: src_path.to_string_lossy().to_string(),
        file_name: "canon_eos_r50_source.png".to_string(),
        folder_path: tmp.path().to_string_lossy().to_string(),
        width: 32,
        height: 24,
        file_size: fs::metadata(&src_path).unwrap().len(),
        format: "png".to_string(),
        captured_at: captured_at.clone(),
        imported_at: "2026-06-15T15:00:00Z".to_string(),
        rating: 5,
        flag: Flag::Pick,
        color_label: ColorLabel::None,
        exif: expected_exif.clone(),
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

    let targets = [
        (ExportFormat::Jpeg, tmp.path().join("eos_r50_export.jpg")),
        (ExportFormat::Png, tmp.path().join("eos_r50_export.png")),
        (ExportFormat::Tiff16, tmp.path().join("eos_r50_export.tif")),
    ];

    for (format, out_path) in &targets {
        export_photo_file(
            &photo,
            &ExportOptions {
                format: *format,
                quality: 92,
                output_path: out_path.to_string_lossy().to_string(),
                max_edge: None,
                watermark: None,
                include_exif: true,
                output_sharpening: None,
                color_space: ExportColorSpace::Srgb,
                border: None,
            },
        )
        .unwrap_or_else(|e| panic!("Export {:?} failed: {}", format, e));

        // Re-parse exported file from disk via extract_exif + extract_exif_software
        let (parsed_exif, parsed_dt) = extract_exif(out_path);
        assert_eq!(
            parsed_exif.camera_make.as_deref(),
            Some("Canon"),
            "Make mismatch for {:?}",
            format
        );
        assert_eq!(
            parsed_exif.camera_model.as_deref(),
            Some("Canon EOS R50"),
            "Model mismatch for {:?}",
            format
        );
        assert_eq!(
            parsed_exif.lens.as_deref(),
            Some("RF-S 18-45mm F4.5-6.3 IS STM"),
            "LensModel mismatch for {:?}",
            format
        );
        assert_eq!(parsed_exif.iso, Some(400), "ISO mismatch for {:?}", format);
        assert_eq!(
            parsed_exif.shutter_speed.as_deref(),
            Some("1/250"),
            "ShutterSpeed mismatch for {:?}",
            format
        );
        assert_eq!(
            parsed_exif.aperture,
            Some(5.6),
            "Aperture mismatch for {:?}",
            format
        );
        assert_eq!(
            parsed_exif.focal_length,
            Some(35.0),
            "FocalLength mismatch for {:?}",
            format
        );
        assert_eq!(
            parsed_dt, captured_at,
            "captured_at mismatch for {:?}",
            format
        );
        assert_eq!(
            extract_exif_software(out_path).as_deref(),
            Some(expected_software.as_str()),
            "Dynamic Software tag mismatch for {:?}",
            format
        );

        // Verify in-memory byte parsers match disk round-trip
        let raw_bytes = fs::read(out_path).unwrap();
        let (bytes_exif, bytes_dt) = parse_exif_bytes(&raw_bytes);
        assert_eq!(bytes_exif, expected_exif);
        assert_eq!(bytes_dt, captured_at);
        assert_eq!(
            parse_exif_software_bytes(&raw_bytes).as_deref(),
            Some(expected_software.as_str())
        );

        if *format == ExportFormat::Png {
            let (png_exif, png_dt) = extract_exif_from_png_bytes(&raw_bytes);
            assert_eq!(png_exif, expected_exif);
            assert_eq!(png_dt, captured_at);
        } else if *format == ExportFormat::Tiff16 {
            let (tif_exif, tif_dt) = extract_exif_from_tiff_bytes(&raw_bytes);
            assert_eq!(tif_exif, expected_exif);
            assert_eq!(tif_dt, captured_at);
        }
    }

    // 3. Verify pure format_lens_specification helper for Canon RF-S / RF & generic lenses
    assert_eq!(
        format_lens_specification(18.0, 45.0, 4.5, 6.3, Some("Canon EOS R50")).as_deref(),
        Some("RF-S 18-45mm f/4.5-6.3")
    );
    assert_eq!(
        format_lens_specification(18.0, 45.0, 4.5, 6.3, None).as_deref(),
        Some("18-45mm f/4.5-6.3")
    );
    assert_eq!(
        format_lens_specification(18.0, 150.0, 3.5, 6.3, Some("Canon EOS R10")).as_deref(),
        Some("RF-S 18-150mm f/3.5-6.3")
    );
    assert_eq!(
        format_lens_specification(55.0, 210.0, 5.0, 7.1, Some("Canon EOS R7")).as_deref(),
        Some("RF-S 55-210mm f/5-7.1")
    );
    assert_eq!(
        format_lens_specification(50.0, 50.0, 1.8, 1.8, Some("Canon EOS R50")).as_deref(),
        Some("RF 50mm f/1.8")
    );
    assert_eq!(
        format_lens_specification(50.0, 50.0, 1.8, 1.8, None).as_deref(),
        Some("50mm f/1.8")
    );
    assert_eq!(
        format_lens_specification(0.0, 45.0, 4.5, 6.3, Some("Canon EOS R50")),
        None
    );

    // 4. Verify Canon MakerNote & LensType ID fallback lookup
    assert_eq!(
        resolve_canon_lens_fallback(Some(4154), None).as_deref(),
        Some("RF-S18-45mm F4.5-6.3 IS STM")
    );
    assert_eq!(
        resolve_canon_lens_fallback(Some(4145), None).as_deref(),
        Some("RF50mm F1.8 STM")
    );
    assert_eq!(
        resolve_canon_lens_fallback(None, Some(b"\x00\x95\x00RF-S18-45mm F4.5-6.3 IS STM\0\x00"))
            .as_deref(),
        Some("RF-S18-45mm F4.5-6.3 IS STM")
    );

    // 5. Synthetic TIFF EXIF with LensSpecification (0xA432) and NO LensModel (0xA434)
    let build_synthetic_canon_tiff =
        |exif_tag: u16, exif_ty: u16, exif_cnt: u32, exif_val: &[u8]| {
            let mut out = Vec::new();
            out.extend_from_slice(b"II\x2A\x00\x08\x00\x00\x00");
            // IFD0 at offset 8: 3 entries (Make=271, Model=272, ExifIFD=34665) -> 2 + 36 + 4 = 42 bytes (ends at 50)
            let make = b"Canon\0";
            let model = b"Canon EOS R50\0";
            let make_off = 50u32;
            let model_off = make_off + make.len() as u32;
            let exif_ifd_off = (model_off + model.len() as u32 + 1) & !1;
            let exif_val_off = exif_ifd_off + 2 + 12 + 4;

            out.extend_from_slice(&3u16.to_le_bytes());
            // Tag 271 Make
            out.extend_from_slice(&271u16.to_le_bytes());
            out.extend_from_slice(&2u16.to_le_bytes());
            out.extend_from_slice(&(make.len() as u32).to_le_bytes());
            out.extend_from_slice(&make_off.to_le_bytes());
            // Tag 272 Model
            out.extend_from_slice(&272u16.to_le_bytes());
            out.extend_from_slice(&2u16.to_le_bytes());
            out.extend_from_slice(&(model.len() as u32).to_le_bytes());
            out.extend_from_slice(&model_off.to_le_bytes());
            // Tag 34665 ExifIFDPointer
            out.extend_from_slice(&34_665u16.to_le_bytes());
            out.extend_from_slice(&4u16.to_le_bytes());
            out.extend_from_slice(&1u32.to_le_bytes());
            out.extend_from_slice(&exif_ifd_off.to_le_bytes());
            // Next IFD = 0
            out.extend_from_slice(&0u32.to_le_bytes());
            out.extend_from_slice(make);
            out.extend_from_slice(model);
            if out.len() % 2 != 0 {
                out.push(0);
            }
            // ExifIFD: 1 entry
            out.extend_from_slice(&1u16.to_le_bytes());
            out.extend_from_slice(&exif_tag.to_le_bytes());
            out.extend_from_slice(&exif_ty.to_le_bytes());
            out.extend_from_slice(&exif_cnt.to_le_bytes());
            out.extend_from_slice(&exif_val_off.to_le_bytes());
            out.extend_from_slice(&0u32.to_le_bytes());
            out.extend_from_slice(exif_val);
            out
        };

    let mut lens_spec_bytes = Vec::with_capacity(32);
    for (num, denom) in [(18u32, 1u32), (45, 1), (45, 10), (63, 10)] {
        lens_spec_bytes.extend_from_slice(&num.to_le_bytes());
        lens_spec_bytes.extend_from_slice(&denom.to_le_bytes());
    }
    let tiff_lens_spec = build_synthetic_canon_tiff(0xA432, 5, 4, &lens_spec_bytes);
    let (parsed_spec_exif, _) = parse_exif_bytes(&tiff_lens_spec);
    assert_eq!(parsed_spec_exif.camera_make.as_deref(), Some("Canon"));
    assert_eq!(
        parsed_spec_exif.camera_model.as_deref(),
        Some("Canon EOS R50")
    );
    assert_eq!(
        parsed_spec_exif.lens.as_deref(),
        Some("RF-S 18-45mm f/4.5-6.3"),
        "Missing LensModel must fall back cleanly to Canon RF-S LensSpecification"
    );

    let maker_note = b"\x00\x01\x00\x95RF-S18-150mm F3.5-6.3 IS STM\0\x00";
    let tiff_makernote = build_synthetic_canon_tiff(0x927C, 7, maker_note.len() as u32, maker_note);
    let (parsed_mn_exif, _) = extract_exif_from_tiff_bytes(&tiff_makernote);
    assert_eq!(
        parsed_mn_exif.lens.as_deref(),
        Some("RF-S18-150mm F3.5-6.3 IS STM"),
        "Missing LensModel with Canon MakerNote must resolve embedded RF-S lens string"
    );
}

#[test]
fn test_d11_ac2_canon_eos_r50_mccamy_as_shot_kelvin() {
    let mat = CANON_EOS_R50_COLOR_MATRIX_2_F64;

    // Daylight WB multipliers (D55 & EOS R50 sunny daylight) -> 5000K..=6000K
    let k_daylight_d55 = compute_as_shot_kelvin([2.1176, 1.0, 1.4868], mat)
        .expect("daylight D55 must yield valid Kelvin");
    assert!(
        (5000..=6000).contains(&k_daylight_d55),
        "Daylight D55 must be in 5000K..=6000K, got {}K",
        k_daylight_d55
    );
    let k_daylight_r50 = compute_as_shot_kelvin([2.05, 1.0, 1.62], mat)
        .expect("EOS R50 daylight must yield valid Kelvin");
    assert!(
        (5000..=6000).contains(&k_daylight_r50),
        "EOS R50 daylight must be in 5000K..=6000K, got {}K",
        k_daylight_r50
    );

    // Tungsten WB multipliers (Illuminant A & 3200K indoor) -> 2800K..=3600K
    let k_tungsten_a = compute_as_shot_kelvin([1.2617, 1.0, 2.5840], mat)
        .expect("tungsten A must yield valid Kelvin");
    assert!(
        (2800..=3600).contains(&k_tungsten_a),
        "Tungsten A must be in 2800K..=3600K, got {}K",
        k_tungsten_a
    );
    let k_tungsten_3200 = compute_as_shot_kelvin([1.4317, 1.0, 2.2524], mat)
        .expect("tungsten 3200K must yield valid Kelvin");
    assert!(
        (2800..=3600).contains(&k_tungsten_3200),
        "Tungsten 3200K must be in 2800K..=3600K, got {}K",
        k_tungsten_3200
    );

    // Shade WB multipliers (D75 open shade) -> 6800K..=8200K
    let k_shade = compute_as_shot_kelvin([2.4081, 1.0, 1.2460], mat)
        .expect("shade D75 must yield valid Kelvin");
    assert!(
        (6800..=8200).contains(&k_shade),
        "Shade D75 must be in 6800K..=8200K, got {}K",
        k_shade
    );

    // Extreme warm / cool multipliers clamp safely within [2000, 12000]
    let k_extreme_warm = compute_as_shot_kelvin([0.60, 1.0, 8.0], mat).unwrap();
    assert_eq!(k_extreme_warm, 2000);
    let k_extreme_cool = compute_as_shot_kelvin([2.80, 1.0, 0.96], mat).unwrap();
    assert!((2000..=12000).contains(&k_extreme_cool));
    assert!(k_extreme_cool >= 11000);

    // Invalid inputs & singular matrices return None safely
    assert_eq!(compute_as_shot_kelvin([0.0, 1.0, 1.5], mat), None);
    assert_eq!(compute_as_shot_kelvin([2.0, -1.0, 1.5], mat), None);
    assert_eq!(compute_as_shot_kelvin([f32::NAN, 1.0, 1.5], mat), None);
    assert_eq!(compute_as_shot_kelvin([2.0, 1.0, 1.5], [[0.0; 3]; 3]), None);
}

#[test]
fn test_d15_ac1_shared_12_lens_profile_db_and_focal_interpolation() {
    // 1. Parse all 12 canonical profiles from JSON and validate structure + sorted focal points.
    let parsed = parse_lens_profiles_json(BUILTIN_LENS_PROFILES_JSON).unwrap();
    assert_eq!(parsed.len(), 19);
    assert_eq!(parsed, builtin_lens_profiles());

    let expected_ids = [
        "canon-rfs-18-45",
        "canon-rfs-55-210",
        "canon-rfs-10-18",
        "canon-rfs-18-150",
        "canon-rf-50-18",
        "canon-rf-35-18",
        "canon-rf-24-70-28",
        "canon-rf-15-35-28",
        "sony-fe-24-70-gm2",
        "fuji-xf-33-14",
        "nikon-z-70-200-28",
        "leica-q3-28-17",
        "canon-rf-16-28",
        "canon-rf-28-28",
        "canon-rf-24-105-stm",
        "canon-rf-100-400",
        "sigma-rfs-18-50-28",
        "sony-fe-35-14-gm",
        "sigma-dg-dn-28-105-28-art",
    ];
    let sigma_art = match_lens_profile(&parsed, "SIGMA 28-105mm F2.8 DG DN | Art 024", Some(28.0))
        .expect("SIGMA 28-105mm F2.8 DG DN | Art must match");
    assert_eq!(sigma_art.profile_id, "sigma-dg-dn-28-105-28-art");
    assert_eq!(sigma_art.lens_distortion, -36.0);
    let sigma_art_105 = match_lens_profile(&parsed, "28-105mm F2.8 DG DN", Some(105.0))
        .expect("28-105mm F2.8 DG DN must match at 105mm");
    assert_eq!(sigma_art_105.profile_id, "sigma-dg-dn-28-105-28-art");
    assert_eq!(sigma_art_105.lens_distortion, 16.0);
    for (entry, expected_id) in parsed.iter().zip(expected_ids.iter()) {
        assert_eq!(entry.id, *expected_id);
        assert!(!entry.display_name.trim().is_empty());
        assert!(!entry.mount.trim().is_empty());
        assert!(!entry.match_patterns.is_empty());
        assert!(!entry.focal_points.is_empty());
        for pair in entry.focal_points.windows(2) {
            assert!(pair[1].focal_mm > pair[0].focal_mm);
        }
    }

    // Reject malformed / invalid profiles (empty id, empty focalPoints, unsorted focalPoints).
    assert!(parse_lens_profiles_json(
        r#"{"version":"1.0.0","profiles":[{"id":"","mount":"M","displayName":"Bad","matchPatterns":["x"],"focalPoints":[{"focalMm":50,"distortion":0,"vignette":0,"chromaticAberration":0}]}]}"#
    )
    .is_err());
    assert!(parse_lens_profiles_json(
        r#"{"version":"1.0.0","profiles":[{"id":"empty-fp","mount":"M","displayName":"Bad","matchPatterns":["x"],"focalPoints":[]}]}"#
    )
    .is_err());
    assert!(parse_lens_profiles_json(
        r#"{"version":"1.0.0","profiles":[{"id":"unsorted","mount":"M","displayName":"Bad","matchPatterns":["x"],"focalPoints":[{"focalMm":50,"distortion":0,"vignette":0,"chromaticAberration":0},{"focalMm":24,"distortion":0,"vignette":0,"chromaticAberration":0}]}]}"#
    )
    .is_err());

    // 2. EOS R50 kit lens @ 35mm: exact piecewise-linear interpolation between 28mm and 45mm.
    //    t = (35 - 28) / (45 - 28) = 7/17:
    //    dist = round(-10 + 18 * 7/17) = -3, vig = round(20 - 2 * 7/17) = 19, ca = round(8 - 2 * 7/17) = 7
    let r50_35 = resolve_builtin_lens_profile("RF-S18-45mm F4.5-6.3 IS STM", Some(35.0)).unwrap();
    assert_eq!(r50_35.profile_id, "canon-rfs-18-45");
    assert_eq!(r50_35.display_name, "Canon RF-S 18-45mm F4.5-6.3 IS STM");
    assert_eq!(r50_35.mount, "Canon RF-S");
    assert_eq!(r50_35.focal_mm, 35.0);
    assert_eq!(r50_35.lens_distortion, -3.0);
    assert_eq!(r50_35.lens_vignette, 19.0);
    assert_eq!(r50_35.lens_chromatic_aberration, 7.0);

    // Exact knot points on RF-S 18-45mm: 18mm, 28mm, 45mm.
    let r50_18 = match_lens_profile(&parsed, "RF-S18-45mm F4.5-6.3 IS STM", Some(18.0)).unwrap();
    assert_eq!(
        (
            r50_18.lens_distortion,
            r50_18.lens_vignette,
            r50_18.lens_chromatic_aberration
        ),
        (-32.0, 32.0, 14.0)
    );
    let r50_28 = match_lens_profile(&parsed, "RF-S18-45mm F4.5-6.3 IS STM", Some(28.0)).unwrap();
    assert_eq!(
        (
            r50_28.lens_distortion,
            r50_28.lens_vignette,
            r50_28.lens_chromatic_aberration
        ),
        (-10.0, 20.0, 8.0)
    );
    let r50_45 = match_lens_profile(&parsed, "RF-S18-45mm F4.5-6.3 IS STM", Some(45.0)).unwrap();
    assert_eq!(
        (
            r50_45.lens_distortion,
            r50_45.lens_vignette,
            r50_45.lens_chromatic_aberration
        ),
        (8.0, 18.0, 6.0)
    );

    // 3. Clamping below min focal (12mm -> 18mm), above max focal (80mm -> 45mm), and None -> min.
    let clamped_low =
        resolve_builtin_lens_profile("RF-S18-45mm F4.5-6.3 IS STM", Some(12.0)).unwrap();
    assert_eq!(clamped_low.focal_mm, 18.0);
    assert_eq!(
        (
            clamped_low.lens_distortion,
            clamped_low.lens_vignette,
            clamped_low.lens_chromatic_aberration
        ),
        (-32.0, 32.0, 14.0)
    );

    let clamped_high =
        resolve_builtin_lens_profile("RF-S18-45mm F4.5-6.3 IS STM", Some(80.0)).unwrap();
    assert_eq!(clamped_high.focal_mm, 45.0);
    assert_eq!(
        (
            clamped_high.lens_distortion,
            clamped_high.lens_vignette,
            clamped_high.lens_chromatic_aberration
        ),
        (8.0, 18.0, 6.0)
    );

    let default_focal = resolve_builtin_lens_profile("RF-S18-45mm F4.5-6.3 IS STM", None).unwrap();
    assert_eq!(default_focal.focal_mm, 18.0);
    assert_eq!(default_focal.lens_distortion, -32.0);

    // 4. Whitespace and case tolerance.
    assert_eq!(normalize_lens_name("  rf-s  18-45MM  "), "rf-s 18-45mm");
    let fuzzy = resolve_builtin_lens_profile("  rf-s  18-45MM  ", Some(35.0)).unwrap();
    assert_eq!(fuzzy.profile_id, "canon-rfs-18-45");
    assert_eq!(fuzzy.lens_distortion, -3.0);
    assert_eq!(fuzzy.lens_vignette, 19.0);
    assert_eq!(fuzzy.lens_chromatic_aberration, 7.0);

    // 5. Prime lens ("RF 50mm f/1.8 STM" -> -6 / +26 / +10).
    let prime_50 = resolve_builtin_lens_profile("RF 50mm f/1.8 STM", Some(50.0)).unwrap();
    assert_eq!(prime_50.profile_id, "canon-rf-50-18");
    assert_eq!(prime_50.focal_mm, 50.0);
    assert_eq!(prime_50.lens_distortion, -6.0);
    assert_eq!(prime_50.lens_vignette, 26.0);
    assert_eq!(prime_50.lens_chromatic_aberration, 10.0);

    // 6. Unknown / empty lens strings return None cleanly.
    assert!(resolve_builtin_lens_profile("Unknown Plastic 999mm", Some(50.0)).is_none());
    assert!(resolve_builtin_lens_profile("   ", None).is_none());
}

#[test]
fn test_v0281_cr3_prvw_8byte_header_extraction() {
    use darkknight_lib::imaging::{extract_cr3_preview_jpeg_from_path, CANON_PRVW_UUID};

    let wrap_box = |kind: &[u8; 4], payload: &[u8]| -> Vec<u8> {
        let mut out = Vec::with_capacity(8 + payload.len());
        out.extend_from_slice(&((8 + payload.len()) as u32).to_be_bytes());
        out.extend_from_slice(kind);
        out.extend_from_slice(payload);
        out
    };

    let preview_img = create_colorful_rgb_image(320, 200);
    let preview_jpeg = encode_test_jpeg(&preview_img, 88);
    let tmp = TempDir::new().unwrap();

    // Case 1 & 2: Real Canon EOS R50 `.CR3` 8-byte header inside `CANON_PRVW_UUID` before `PRVW` box
    // (including both `size32 == 1` extended-size trap and `size32 == 0` EOF-box trap),
    // plus decoy `0xFF 0xD8 0x00 0x01` in PRVW header and decoy trailing `0xFF 0xD9`.
    let canon_prefixes: [(&str, [u8; 8]); 2] = [
        ("r50_prefix_size1.CR3", [0, 0, 0, 1, 0, 0, 0, 0]),
        ("r50_prefix_size0.CR3", [0, 0, 0, 0, 0, 0, 0, 1]),
    ];

    for (file_name, prefix8) in canon_prefixes {
        let mut prvw_payload = Vec::with_capacity(16 + preview_jpeg.len() + 8);
        prvw_payload.extend_from_slice(&[
            0x00, 0x00, 0x00, 0x00, 0xFF, 0xD8, 0x00, 0x01, 0x01, 0x40, 0x00, 0xC8, 0x00, 0x00,
            0x00, 0x00,
        ]);
        prvw_payload.extend_from_slice(&preview_jpeg);
        prvw_payload.extend_from_slice(&[0x00, 0x11, 0x22, 0xFF, 0xD9, 0x33]);

        let mut uuid_payload = Vec::new();
        uuid_payload.extend_from_slice(&CANON_PRVW_UUID);
        uuid_payload.extend_from_slice(&prefix8);
        uuid_payload.extend_from_slice(&wrap_box(b"PRVW", &prvw_payload));

        let mut cr3 = wrap_box(b"ftyp", b"crx \x00\x00\x00\x01crx isom");
        cr3.extend_from_slice(&wrap_box(b"uuid", &uuid_payload));

        let cr3_path = tmp.path().join(file_name);
        fs::write(&cr3_path, &cr3).unwrap();

        let extracted = extract_cr3_preview_jpeg_from_path(&cr3_path)
            .unwrap_or_else(|| panic!("{file_name}: must extract PRVW JPEG with 8-byte prefix"));
        assert_eq!(
            extracted, preview_jpeg,
            "{file_name}: extracted JPEG bytes must match exact marker-delimited preview JPEG"
        );
        let decoded = image::load_from_memory(&extracted)
            .unwrap_or_else(|e| panic!("{file_name}: extracted JPEG must decode cleanly: {e}"));
        assert_eq!((decoded.width(), decoded.height()), (320, 200));
    }

    // Case 3: Fallback marker-aware `find_embedded_jpeg` directly inside `CANON_PRVW_UUID`
    // when neither offset +0 nor +8 yields a valid `PRVW` child box.
    let mut raw_uuid_payload = Vec::new();
    raw_uuid_payload.extend_from_slice(&CANON_PRVW_UUID);
    raw_uuid_payload.extend_from_slice(&[
        0xDE, 0xAD, 0xBE, 0xEF, 0xFF, 0xD8, 0x00, 0x02, 0x12, 0x34, 0x56, 0x78,
    ]);
    raw_uuid_payload.extend_from_slice(&preview_jpeg);
    raw_uuid_payload.extend_from_slice(&[0xAA, 0xBB, 0xFF, 0xD9, 0xCC]);

    let mut fallback_cr3 = wrap_box(b"ftyp", b"crx \x00\x00\x00\x01crx isom");
    fallback_cr3.extend_from_slice(&wrap_box(b"uuid", &raw_uuid_payload));
    let fallback_path = tmp.path().join("r50_fallback_raw_uuid.CR3");
    fs::write(&fallback_path, &fallback_cr3).unwrap();

    let fallback_extracted = extract_cr3_preview_jpeg_from_path(&fallback_path)
        .expect("fallback marker-aware scan must extract embedded JPEG from CANON_PRVW_UUID");
    assert_eq!(fallback_extracted, preview_jpeg);
}

fn create_directional_top_red_bottom_blue_image(width: u32, height: u32) -> RgbImage {
    let mut img = RgbImage::new(width, height);
    for y in 0..height {
        let color = if y < height / 2 {
            image::Rgb([230, 30, 30])
        } else {
            image::Rgb([30, 60, 230])
        };
        for x in 0..width {
            img.put_pixel(x, y, color);
        }
    }
    img
}

fn inject_app1_orientation_into_jpeg(jpeg: &[u8], orientation: u16, be: bool) -> Vec<u8> {
    assert!(jpeg.len() >= 2 && jpeg[0] == 0xFF && jpeg[1] == 0xD8);
    let e16 = |v: u16| if be { v.to_be_bytes() } else { v.to_le_bytes() };
    let e32 = |v: u32| if be { v.to_be_bytes() } else { v.to_le_bytes() };

    let mut tiff = Vec::with_capacity(26);
    tiff.extend_from_slice(if be { b"MM" } else { b"II" });
    tiff.extend_from_slice(&e16(42));
    tiff.extend_from_slice(&e32(8));
    tiff.extend_from_slice(&e16(1)); // 1 IFD0 entry
    tiff.extend_from_slice(&e16(0x0112)); // Orientation
    tiff.extend_from_slice(&e16(3)); // SHORT
    tiff.extend_from_slice(&e32(1));
    tiff.extend_from_slice(&e16(orientation));
    tiff.extend_from_slice(&[0, 0]);
    tiff.extend_from_slice(&e32(0)); // next IFD = 0

    let seg_len = (2 + 6 + tiff.len()) as u16;
    let mut out = Vec::with_capacity(jpeg.len() + seg_len as usize + 2);
    out.extend_from_slice(&jpeg[..2]);
    out.extend_from_slice(&[0xFF, 0xE1]);
    out.extend_from_slice(&seg_len.to_be_bytes());
    out.extend_from_slice(b"Exif\0\0");
    out.extend_from_slice(&tiff);
    out.extend_from_slice(&jpeg[2..]);
    out
}

fn build_synthetic_raf(jpeg: &[u8], trailing_sensor_bytes: usize) -> Vec<u8> {
    let jpeg_offset: u32 = 160;
    let mut out = vec![0u8; jpeg_offset as usize + jpeg.len() + trailing_sensor_bytes];
    out[0..16].copy_from_slice(b"FUJIFILMCCD-RAW ");
    out[84..88].copy_from_slice(&jpeg_offset.to_be_bytes());
    out[88..92].copy_from_slice(&(jpeg.len() as u32).to_be_bytes());
    let start = jpeg_offset as usize;
    out[start..start + jpeg.len()].copy_from_slice(jpeg);
    out
}

fn build_synthetic_le_tiff_subifd_raw(
    orientation: u16,
    small_thumb_jpeg: &[u8],
    large_preview_jpeg: &[u8],
    sensor_gap_bytes: usize,
) -> Vec<u8> {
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

    // IFD0: Orientation + SubIFDs -> next IFD1
    let p0 = ifd0_off as usize;
    out[p0..p0 + 2].copy_from_slice(&2u16.to_le_bytes());
    write_entry(&mut out, p0 + 2, 0x0112, 3, 1, u32::from(orientation));
    write_entry(&mut out, p0 + 14, 0x014A, 4, 1, subifd_off);
    out[p0 + 26..p0 + 30].copy_from_slice(&ifd1_off.to_le_bytes());

    // IFD1: small thumbnail JPEG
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

    // SubIFD: large preview JPEG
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
}

fn build_synthetic_be_tiff_chained_raw(
    orientation: u16,
    preview_jpeg: &[u8],
    use_strip_tags: bool,
) -> Vec<u8> {
    let ifd0_off: u32 = 8;
    let ifd1_off: u32 = 32;
    let jpeg_off: u32 = if use_strip_tags { 80 } else { 68 };

    let mut out = vec![0u8; jpeg_off as usize + preview_jpeg.len()];
    out[0..2].copy_from_slice(b"MM");
    out[2..4].copy_from_slice(&42u16.to_be_bytes());
    out[4..8].copy_from_slice(&ifd0_off.to_be_bytes());

    let write_short = |buf: &mut [u8], pos: usize, tag: u16, val: u16| {
        buf[pos..pos + 2].copy_from_slice(&tag.to_be_bytes());
        buf[pos + 2..pos + 4].copy_from_slice(&3u16.to_be_bytes());
        buf[pos + 4..pos + 8].copy_from_slice(&1u32.to_be_bytes());
        buf[pos + 8..pos + 10].copy_from_slice(&val.to_be_bytes());
    };
    let write_long = |buf: &mut [u8], pos: usize, tag: u16, val: u32| {
        buf[pos..pos + 2].copy_from_slice(&tag.to_be_bytes());
        buf[pos + 2..pos + 4].copy_from_slice(&4u16.to_be_bytes());
        buf[pos + 4..pos + 8].copy_from_slice(&1u32.to_be_bytes());
        buf[pos + 8..pos + 12].copy_from_slice(&val.to_be_bytes());
    };

    // IFD0: Orientation -> next IFD1
    let p0 = ifd0_off as usize;
    out[p0..p0 + 2].copy_from_slice(&1u16.to_be_bytes());
    write_short(&mut out, p0 + 2, 0x0112, orientation);
    out[p0 + 14..p0 + 18].copy_from_slice(&ifd1_off.to_be_bytes());

    // IFD1: chained preview JPEG (either 0x0201/0x0202 or Compression=7 + 0x0111/0x0117)
    let p1 = ifd1_off as usize;
    if use_strip_tags {
        out[p1..p1 + 2].copy_from_slice(&3u16.to_be_bytes());
        write_short(&mut out, p1 + 2, 0x0103, 7);
        write_long(&mut out, p1 + 14, 0x0111, jpeg_off);
        write_long(&mut out, p1 + 26, 0x0117, preview_jpeg.len() as u32);
        out[p1 + 38..p1 + 42].copy_from_slice(&0u32.to_be_bytes());
    } else {
        out[p1..p1 + 2].copy_from_slice(&2u16.to_be_bytes());
        write_long(&mut out, p1 + 2, 0x0201, jpeg_off);
        write_long(&mut out, p1 + 14, 0x0202, preview_jpeg.len() as u32);
        out[p1 + 26..p1 + 30].copy_from_slice(&0u32.to_be_bytes());
    }

    out[jpeg_off as usize..jpeg_off as usize + preview_jpeg.len()].copy_from_slice(preview_jpeg);
    out
}

#[test]
fn test_v040_worldwide_raw_o1_embedded_preview_and_exif_orientation_fast_path() {
    let dir_img = create_directional_top_red_bottom_blue_image(64, 32);
    let plain_jpeg = encode_test_jpeg(&dir_img, 95);
    let small_thumb_jpeg = encode_test_jpeg(&create_colorful_rgb_image(16, 12), 70);
    assert!(
        plain_jpeg.len() > small_thumb_jpeg.len() && small_thumb_jpeg.len() >= 128,
        "Test JPEGs must be >= 128 bytes with preview larger than thumbnail"
    );

    let tmp = TempDir::new().unwrap();

    // 1. Synthetic Fujifilm `.RAF` with rotated APP1 EXIF Orientation=6 (90° CW) + 2 MiB sensor tail
    let raf_jpeg = inject_app1_orientation_into_jpeg(&plain_jpeg, 6, false);
    let raf_bytes = build_synthetic_raf(&raf_jpeg, 2 * 1024 * 1024);
    let mut raf_reader = CountingSeekReader {
        inner: Cursor::new(&raf_bytes),
        bytes_read: 0,
    };
    let (extracted_raf, raf_ori) =
        extract_raw_preview_jpeg_with_orientation_from_reader(&mut raf_reader)
            .expect("Synthetic .RAF preview extraction must succeed");
    assert_eq!(raf_ori, 6);
    assert_eq!(extracted_raf, raf_jpeg);
    assert!(
        raf_reader.bytes_read < raf_jpeg.len() + 1024,
        "O(1) .RAF seek reader must skip 2 MiB sensor tail, read {} bytes",
        raf_reader.bytes_read
    );

    let raf_path = tmp.path().join("XT5_Portrait.RAF");
    fs::write(&raf_path, &raf_bytes).unwrap();
    let raf_decoded = decode_worldwide_raw_preview_image(&raf_path)
        .expect("decode_worldwide_raw_preview_image must decode .RAF upright");
    assert_eq!((raf_decoded.width(), raf_decoded.height()), (32, 64));
    let raf_rgb = raf_decoded.to_rgb8();
    let right_px = raf_rgb.get_pixel(24, 32).0;
    let left_px = raf_rgb.get_pixel(8, 32).0;
    assert!(
        right_px[0] > 180 && right_px[2] < 80,
        "Orientation=6 must rotate top red half onto right side, got {:?}",
        right_px
    );
    assert!(
        left_px[2] > 180 && left_px[0] < 80,
        "Orientation=6 must rotate bottom blue half onto left side, got {:?}",
        left_px
    );

    // 2. Synthetic Little-Endian `.ARW` & `.DNG` (IFD0 Orientation=6, SubIFD 0x014A -> 0x0201/0x0202)
    //    with a 2 MiB sensor gap skipped in O(1); `open_analysis_image` decodes upright without `rawler`.
    let arw_bytes =
        build_synthetic_le_tiff_subifd_raw(6, &small_thumb_jpeg, &plain_jpeg, 2 * 1024 * 1024);
    let mut arw_reader = CountingSeekReader {
        inner: Cursor::new(&arw_bytes),
        bytes_read: 0,
    };
    let (extracted_arw, arw_ori) =
        extract_raw_preview_jpeg_with_orientation_from_reader(&mut arw_reader)
            .expect("Synthetic LE .ARW SubIFD extraction must succeed");
    assert_eq!(arw_ori, 6);
    assert_eq!(extracted_arw, plain_jpeg);
    assert!(
        arw_reader.bytes_read < plain_jpeg.len() + 4096,
        "O(1) TIFF seek reader must skip 2 MiB sensor payload, read {} bytes",
        arw_reader.bytes_read
    );

    for name in ["A7IV_Portrait.ARW", "LeicaQ3_Portrait.DNG"] {
        let p = tmp.path().join(name);
        fs::write(&p, &arw_bytes).unwrap();
        let img = open_analysis_image(&p).unwrap_or_else(|e| {
            panic!("{name}: open_analysis_image must succeed without rawler: {e}")
        });
        assert_eq!((img.width(), img.height()), (32, 64), "{name} upright dims");
        let rgb = img.to_rgb8();
        let r_px = rgb.get_pixel(24, 32).0;
        let l_px = rgb.get_pixel(8, 32).0;
        assert!(
            r_px[0] > 180 && r_px[2] < 80,
            "{name}: right half must be red, got {:?}",
            r_px
        );
        assert!(
            l_px[2] > 180 && l_px[0] < 80,
            "{name}: left half must be blue, got {:?}",
            l_px
        );
    }

    // 3. Synthetic Big-Endian `.NEF` (`MM\x00\x2A`) with chained IFD1 JPEG preview & Orientation=3 (180°)
    for (name, use_strips) in [("Z8_Chained.NEF", false), ("Z8_StripJpeg.NEF", true)] {
        let nef_bytes = build_synthetic_be_tiff_chained_raw(3, &plain_jpeg, use_strips);
        let nef_path = tmp.path().join(name);
        fs::write(&nef_path, &nef_bytes).unwrap();
        let (ext_jpeg, nef_ori) = extract_raw_preview_jpeg_with_orientation_from_path(&nef_path)
            .unwrap_or_else(|| panic!("{name}: BE NEF preview extraction must succeed"));
        assert_eq!(nef_ori, 3);
        assert_eq!(ext_jpeg, plain_jpeg);
        let nef_img = open_analysis_image(&nef_path)
            .unwrap_or_else(|e| panic!("{name}: open_analysis_image must succeed: {e}"));
        assert_eq!((nef_img.width(), nef_img.height()), (64, 32));
        let rgb = nef_img.to_rgb8();
        let top_px = rgb.get_pixel(32, 8).0;
        let bot_px = rgb.get_pixel(32, 24).0;
        assert!(
            top_px[2] > 180 && top_px[0] < 80,
            "{name}: 180° flip puts blue on top, got {:?}",
            top_px
        );
        assert!(
            bot_px[0] > 180 && bot_px[2] < 80,
            "{name}: 180° flip puts red on bottom, got {:?}",
            bot_px
        );
    }

    // 4. Truncated, corrupt, cyclic, and non-RAW `.tif` inputs return None safely (zero panics)
    let corrupt_cases: [(&str, Vec<u8>); 7] = [
        ("empty.raf", Vec::new()),
        ("truncated_hdr.raf", b"FUJIFILMCCD-RAW ".to_vec()),
        ("oob_offset.raf", {
            let mut b = vec![0u8; 160];
            b[0..16].copy_from_slice(b"FUJIFILMCCD-RAW ");
            b[84..88].copy_from_slice(&9999u32.to_be_bytes());
            b[88..92].copy_from_slice(&512u32.to_be_bytes());
            b
        }),
        (
            "non_jpeg_payload.raf",
            build_synthetic_raf(&[0x11u8; 256], 0),
        ),
        (
            "corrupt.arw",
            b"NOT A VALID TIFF CONTAINER 0123456789".to_vec(),
        ),
        ("truncated.arw", b"II\x2A\x00\x08\x00\x00\x00".to_vec()),
        ("cyclic_ifd.arw", {
            let mut b = vec![0u8; 64];
            b[0..2].copy_from_slice(b"II");
            b[2..4].copy_from_slice(&42u16.to_le_bytes());
            b[4..8].copy_from_slice(&8u32.to_le_bytes());
            b[8..10].copy_from_slice(&1u16.to_le_bytes());
            b[10..12].copy_from_slice(&0x0112u16.to_le_bytes());
            b[12..14].copy_from_slice(&3u16.to_le_bytes());
            b[14..18].copy_from_slice(&1u32.to_le_bytes());
            b[18..20].copy_from_slice(&1u16.to_le_bytes());
            b[22..26].copy_from_slice(&8u32.to_le_bytes()); // cycle back to IFD0
            b
        }),
    ];
    for (name, bytes) in corrupt_cases {
        let p = tmp.path().join(name);
        fs::write(&p, &bytes).unwrap();
        assert!(
            extract_raw_preview_jpeg_with_orientation_from_path(&p).is_none(),
            "{name} must return None cleanly"
        );
        assert!(
            decode_worldwide_raw_preview_image(&p).is_none(),
            "{name} decode must return None cleanly"
        );
    }

    // Standard `.tif` must NOT be intercepted by worldwide RAW preview extractor
    let std_tif = tmp.path().join("standard.tif");
    fs::write(&std_tif, &arw_bytes).unwrap();
    assert!(extract_raw_preview_jpeg_with_orientation_from_path(&std_tif).is_none());

    // `.pef` and `.srw` extension registration
    for (file, expected) in [("K3III_01.PEF", "pef"), ("NX1_01.srw", "srw")] {
        let p = Path::new(file);
        assert!(is_raw_path(p));
        assert_eq!(raw_format_for_path(p), Some(expected));
        assert_eq!(supported_format_for_path(p), Some(expected));
    }
}

#[test]
fn test_desktop_jpeg_exif_orientation_and_cr3_portrait_thumbnail_orientation() {
    let tmp = TempDir::new().unwrap();

    // 1. Synthetic 64x32 JPEG with EXIF Orientation=6 (Rotate 90° CW -> upright 32x64)
    let raw_img = image::DynamicImage::ImageRgb8(image::RgbImage::from_fn(64, 32, |x, y| {
        image::Rgb([x as u8 * 3, y as u8 * 6, 128])
    }));
    let mut jpg_bytes = Vec::new();
    raw_img
        .write_to(
            &mut std::io::Cursor::new(&mut jpg_bytes),
            image::ImageFormat::Jpeg,
        )
        .unwrap();
    // Inject minimal APP1 Exif\0\0 TIFF IFD0 with Orientation = 6 (Rotate90)
    let mut app1: Vec<u8> = Vec::new();
    app1.extend_from_slice(b"Exif\0\0II");
    app1.extend_from_slice(&42u16.to_le_bytes());
    app1.extend_from_slice(&8u32.to_le_bytes());
    app1.extend_from_slice(&1u16.to_le_bytes()); // 1 IFD entry
    app1.extend_from_slice(&0x0112u16.to_le_bytes()); // Orientation
    app1.extend_from_slice(&3u16.to_le_bytes()); // SHORT
    app1.extend_from_slice(&1u32.to_le_bytes()); // count = 1
    app1.extend_from_slice(&6u16.to_le_bytes()); // value = 6
    app1.extend_from_slice(&0u16.to_le_bytes());
    app1.extend_from_slice(&0u32.to_le_bytes()); // next IFD = 0
    let seg_len = (app1.len() + 2) as u16;
    let mut oriented_jpg = Vec::with_capacity(jpg_bytes.len() + app1.len() + 4);
    oriented_jpg.extend_from_slice(&jpg_bytes[0..2]); // SOI
    oriented_jpg.extend_from_slice(&[0xFF, 0xE1]);
    oriented_jpg.extend_from_slice(&seg_len.to_be_bytes());
    oriented_jpg.extend_from_slice(&app1);
    oriented_jpg.extend_from_slice(&jpg_bytes[2..]);

    let jpg_path = tmp.path().join("portrait_exif6.jpg");
    fs::write(&jpg_path, &oriented_jpg).unwrap();

    let dims = darkknight_lib::imaging::read_image_dimensions(&jpg_path).unwrap();
    assert_eq!(
        dims,
        (32, 64),
        "read_image_dimensions must return upright (32, 64) for EXIF orientation 6"
    );

    let decoded = darkknight_lib::imaging::open_dynamic_image_hdr(&jpg_path).unwrap();
    assert_eq!(
        (decoded.width(), decoded.height()),
        (32, 64),
        "open_dynamic_image must apply EXIF orientation 6 so portrait JPEGs are upright"
    );

    // 2. Synthetic portrait CR3 (Orientation=8, sensor 64x32 THMB -> upright 32x64 thumbnail)
    let mut cr3_bytes =
        darkknight_lib::imaging::build_synthetic_cr3_fixture(false, &jpg_bytes, &jpg_bytes, 64, 32);
    // Patch CMT1 TIFF IFD entry for Orientation (0x0112, SHORT, count=1, value=1 -> 8)
    let needle = [0x12u8, 0x01, 0x03, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x00];
    let pos = cr3_bytes
        .windows(needle.len())
        .position(|w| w == needle)
        .expect("synthetic CR3 must contain CMT1 orientation tag");
    cr3_bytes[pos + 8] = 8;
    let cr3_path = tmp.path().join("portrait_thumb_ori8.cr3");
    fs::write(&cr3_path, &cr3_bytes).unwrap();
    let cache_dir = tmp.path().join("cache");
    let rec = PhotoRecord {
        id: "cr3-ori8-thumb-test".to_string(),
        file_path: cr3_path.to_string_lossy().to_string(),
        file_name: "portrait_thumb_ori8.cr3".to_string(),
        folder_path: tmp.path().to_string_lossy().to_string(),
        width: 32,
        height: 64,
        file_size: cr3_bytes.len() as u64,
        format: "cr3".to_string(),
        captured_at: None,
        imported_at: "2025-04-01T10:00:00Z".to_string(),
        rating: 0,
        flag: darkknight_lib::models::Flag::None,
        color_label: darkknight_lib::models::ColorLabel::None,
        exif: Default::default(),
        iptc: Default::default(),
        edits: EditSettings::default(),
        is_virtual_copy: false,
        parent_photo_id: None,
        copy_name: None,
        keywords: vec![],
        stack_id: None,
        stack_order: 0,
        source_uid: None,
        content_hash: None,
        remote_folder_name: None,
        paired_source_uids_json: None,
    };
    let thumb = darkknight_lib::imaging::get_or_generate_thumbnail(&rec, &cache_dir).unwrap();
    assert!(
        thumb.height > thumb.width,
        "Portrait CR3 thumbnail (orientation=8) must be upright (height > width), got {}x{}",
        thumb.width,
        thumb.height
    );
}

#[test]
fn test_v081_d65_raw_matrix_no_double_adaptation_and_unclamped_linear_headroom() {
    // 1. D65 camera matrix MUST NOT be double-adapted by Bradford D50 -> D65!
    //    For an ideal D65 sRGB camera whose `XYZ_D65 -> Cam` matrix is `XYZ_D65_TO_LINEAR_SRGB`,
    //    the calibrated `Cam -> Linear sRGB` matrix MUST be exact IDENTITY_3X3!
    let ideal_d65 = compute_cam_to_srgb_from_xyz_d65_to_cam(XYZ_D65_TO_LINEAR_SRGB);
    let ideal_d65_flag =
        compute_cam_to_srgb_from_xyz_to_cam_with_illuminant(XYZ_D65_TO_LINEAR_SRGB, true);
    assert_eq!(ideal_d65, ideal_d65_flag);
    for r in 0..3 {
        for c in 0..3 {
            let expected = if r == c { 1.0 } else { 0.0 };
            assert!(
                (ideal_d65[r][c] - expected).abs() < 1e-4,
                "D65 camera matrix must NOT double-adapt D50->D65: entry ({r},{c}) got {:.6}, expected {:.6}",
                ideal_d65[r][c],
                expected
            );
        }
    }

    // In contrast, passing `illuminant_is_d65 = false` (D50 matrix path) DOES apply Bradford D50->D65,
    // which shifts non-D50 matrices cool/blue (proving the two paths are strictly distinguished).
    let d50_adapted = compute_cam_to_srgb_from_xyz_to_cam(XYZ_D65_TO_LINEAR_SRGB);
    let blue_shift = (d50_adapted[2][2] - ideal_d65[2][2]).abs()
        + (d50_adapted[0][0] - ideal_d65[0][0]).abs()
        + (d50_adapted[0][2] - ideal_d65[0][2]).abs();
    assert!(
        blue_shift > 0.05,
        "D50 path must apply Bradford D50->D65 while D65 path skips it (diff={:.4})",
        blue_shift
    );

    // Real non-R50 D65 camera matrix (Sony A7 IV style XYZ_D65 -> Cam): exact row-normalized
    // `XYZ_D65_TO_LINEAR_SRGB * inv(xyz_to_cam)` with zero D50->D65 double-shift.
    let sony_d65_xyz_to_cam = [
        [0.8492_f32, -0.2588, -0.0736],
        [-0.4810, 1.2584, 0.2448],
        [-0.0894, 0.1942, 0.6512],
    ];
    let cam_to_srgb_d65 = compute_cam_to_srgb_from_xyz_d65_to_cam(sony_d65_xyz_to_cam);
    let direct_ref = row_normalize_3x3(matmul_3x3(
        XYZ_D65_TO_LINEAR_SRGB,
        invert_3x3(sony_d65_xyz_to_cam).unwrap(),
    ))
    .unwrap();
    for r in 0..3 {
        for c in 0..3 {
            assert!(
                (cam_to_srgb_d65[r][c] - direct_ref[r][c]).abs() < 1e-5,
                "D65 matrix mismatch at ({r},{c}): got {:.6} vs direct {:.6}",
                cam_to_srgb_d65[r][c],
                direct_ref[r][c]
            );
        }
    }

    // 2. Unclamped linear f32 14-bit RAW headroom (> 1.0) recovers highlight detail under
    //    `Exposure -2.0` and `Highlights -100` instead of flat-clipping at 1.0!
    let (w, h) = (32usize, 16usize);
    let black = [512.0_f32; 4];
    let white = [16_383.0_f32; 4];
    let span = 16_383.0_f32 - 512.0;
    let wb = [2.1_f32, 1.0, 1.6, 1.0];
    let cfa = rawler::CFA::new("RGGB");

    // Left half: raw sensor level 0.56 (after WB R=1.176 > 1.0)
    // Right half: raw sensor level 0.84 (after WB R=1.764 > 1.0, B=1.344 > 1.0)
    let mut samples = vec![0.0_f32; w * h];
    for y in 0..h {
        for x in 0..w {
            let level = if x < w / 2 { 0.56 } else { 0.84 };
            samples[y * w + x] = 512.0 + level * span;
        }
    }

    let lin_rgb = demosaic_bayer_with_matrix_f32_linear(
        &samples,
        w,
        h,
        Some(&cfa),
        black,
        white,
        wb,
        IDENTITY_3X3,
    )
    .expect("unclamped linear f32 Bayer demosaic must succeed");

    let left_idx = (8 * w + 6) * 3;
    let right_idx = (8 * w + 24) * 3;
    assert!(
        lin_rgb[left_idx] > 1.12 && lin_rgb[right_idx] > 1.70,
        "Linear f32 RAW demosaic MUST preserve > 1.0 highlight headroom (left R={:.3}, right R={:.3})",
        lin_rgb[left_idx],
        lin_rgb[right_idx]
    );
    assert!(
        lin_rgb[right_idx] > lin_rgb[left_idx] + 0.50,
        "Right highlight must remain cleanly separated above left highlight in linear f32"
    );

    // (a) Exposure -2.0 on unclamped linear RAW recovers crisp, distinct detail between both halves
    let exp_neg2 = EditSettings {
        exposure: -2.0,
        process_version: 2,
        ..Default::default()
    };
    let recovered_exp = apply_edits_f32_linear(&lin_rgb, w as u32, h as u32, &exp_neg2);
    let left_r = recovered_exp[left_idx];
    let right_r = recovered_exp[right_idx];
    assert!(
        right_r > left_r + 0.08 && right_r < 0.90,
        "Exposure -2.0 on unclamped linear RAW must recover real sensor highlight separation (left={:.4}, right={:.4})",
        left_r,
        right_r
    );

    // (b) Highlights -100 on unclamped linear RAW + 16-bit export preserves highlight gradation
    let hl_neg100 = EditSettings {
        highlights: -100.0,
        process_version: 2,
        ..Default::default()
    };
    let (rgb16_hl, out_w, out_h) =
        apply_edits_f32_linear_to_rgb16(lin_rgb.clone(), w as u32, h as u32, &hl_neg100);
    assert_eq!((out_w, out_h), (w as u32, h as u32));
    let left_u16 = rgb16_hl[left_idx];
    let right_u16 = rgb16_hl[right_idx];
    assert!(
        right_u16 > left_u16 + 2000 && right_u16 < 65_500,
        "Highlights -100 on unclamped linear RAW must preserve unclipped 16-bit gradation (left={left_u16}, right={right_u16})"
    );

    // (c) Geometry (rotation 90° + crop) preserves unclamped > 1.0 linear headroom before Stage B
    let geom_exp = EditSettings {
        rotation: 90,
        exposure: -2.0,
        process_version: 2,
        ..Default::default()
    };
    let (rgb16_rot, rw, rh) =
        apply_edits_f32_linear_to_rgb16(lin_rgb, w as u32, h as u32, &geom_exp);
    assert_eq!((rw, rh), (h as u32, w as u32));
    // After 90° CW rotation, original left half (x<16) is top half (y<16), right half is bottom (y>=16)
    let top_u16 = rgb16_rot[(6 * rw as usize + 8) * 3];
    let bot_u16 = rgb16_rot[(24 * rw as usize + 8) * 3];
    assert!(
        bot_u16 > top_u16 + 5000,
        "Rotated RAW must preserve > 1.0 headroom into Exposure -2.0 (top={top_u16}, bot={bot_u16})"
    );
}

#[test]
fn test_v081_recover_highlight_pixel_continuity_and_linear_headroom_survival() {
    // 1. `recover_highlight_pixel` Continuity Sweep across cam_rgb = [v, v, v] for v in [0.90..1.00]
    //    with WB [2.2, 1.0, 1.6, 1.0]: strictly monotonic Y_out, max step < 0.05, zero cliff-drop!
    let wb = [2.2_f32, 1.0, 1.6, 1.0];
    let mut prev_y = -1.0_f32;
    let mut max_step = 0.0_f32;
    for step in 0..=100 {
        let v = 0.90 + (step as f32) * 0.001;
        let out = recover_highlight_pixel([v, v, v], wb);
        let y_out = 0.2126 * out[0] + 0.7152 * out[1] + 0.0722 * out[2];
        if step > 0 {
            assert!(
                y_out >= prev_y - 1e-6,
                "recover_highlight_pixel cliff/non-monotonicity at v={:.3}: Y {:.5} < prev {:.5} (rgb={:?})",
                v,
                y_out,
                prev_y,
                out
            );
            let dy = (y_out - prev_y).abs();
            if dy > max_step {
                max_step = dy;
            }
        }
        if v >= 0.985 {
            assert!(
                (out[0] - out[1]).abs() < 1e-5 && (out[2] - out[1]).abs() < 1e-5,
                "Clipped highlight at v={:.3} must be strictly neutral (zero magenta), got {:?}",
                v,
                out
            );
        }
        prev_y = y_out;
    }
    assert!(
        max_step < 0.05,
        "recover_highlight_pixel max luminance step across [0.90..1.00] must be < 0.05, got {:.5}",
        max_step
    );

    // 2. Linear RAW Headroom Survival Test:
    //    A 2.0 linear RAW pixel exported with Exposure = -1.5 must recover ~2.0 * 2^-1.5 = 0.7071
    //    (sRGB ~ 0.858) and NEVER clip prematurely to 1.0 * 2^-1.5 = 0.3536 (sRGB ~ 0.629),
    //    even with CameraProfile::Portrait, lens_distortion = 10 + lens_vignette = 20, or Spots!
    let (w, h) = (16usize, 16usize);
    let linear_2 = vec![2.0_f32; w * h * 3];
    let center_idx = ((h / 2) * w + (w / 2)) * 3;
    let clipped_srgb_ref = darkknight_lib::imaging::color_math::linear_to_srgb(
        1.0_f32 * 2.0_f32.powf(-1.5),
    ); // ~0.629

    // (a) Exposure -1.5 + CameraProfile::Portrait
    let edits_portrait = EditSettings {
        process_version: 2,
        exposure: -1.5,
        camera_profile: CameraProfile::Portrait,
        ..Default::default()
    };
    let out_portrait = apply_edits_f32_linear(&linear_2, w as u32, h as u32, &edits_portrait);
    let portrait_lum = 0.2126 * out_portrait[center_idx]
        + 0.7152 * out_portrait[center_idx + 1]
        + 0.0722 * out_portrait[center_idx + 2];
    assert!(
        portrait_lum > clipped_srgb_ref + 0.15,
        "CameraProfile::Portrait must NOT clip >1.0 RAW headroom before Exposure -1.5 (got lum={:.4}, clipped_ref={:.4})",
        portrait_lum,
        clipped_srgb_ref
    );

    // (b) Exposure -1.5 + lens_distortion = 10.0 + lens_vignette = 20.0
    let edits_lens = EditSettings {
        process_version: 2,
        exposure: -1.5,
        lens_distortion: 10.0,
        lens_vignette: 20.0,
        ..Default::default()
    };
    let (rgb16_lens, lw, lh) =
        apply_edits_f32_linear_to_rgb16(linear_2.clone(), w as u32, h as u32, &edits_lens);
    assert_eq!((lw, lh), (w as u32, h as u32));
    let lens_center_r = rgb16_lens[center_idx] as f32 / 65_535.0;
    assert!(
        lens_center_r > clipped_srgb_ref + 0.18,
        "lens_distortion=10 + lens_vignette=20 must NOT clip >1.0 RAW headroom before Exposure -1.5 (got {:.4}, clipped_ref={:.4})",
        lens_center_r,
        clipped_srgb_ref
    );

    // (c) Exposure -1.5 + active Spot Removal
    let edits_spot = EditSettings {
        process_version: 2,
        exposure: -1.5,
        spots: vec![darkknight_lib::models::SpotRemoval {
            id: "s1".to_string(),
            mode: darkknight_lib::models::SpotMode::Heal,
            target_x: 0.25,
            target_y: 0.25,
            source_x: 0.75,
            source_y: 0.75,
            radius: 0.06,
            feather: 0.5,
            opacity: 100.0,
            points: None,
            seed: None,
            eye_darken: None,
            eye_catchlight: None,
        }],
        ..Default::default()
    };
    let out_spot = apply_edits_f32_linear(&linear_2, w as u32, h as u32, &edits_spot);
    assert!(
        out_spot[center_idx] > clipped_srgb_ref + 0.18,
        "Active Spot Removal must NOT clip >1.0 RAW headroom before Exposure -1.5 (got {:.4}, clipped_ref={:.4})",
        out_spot[center_idx],
        clipped_srgb_ref
    );
}
