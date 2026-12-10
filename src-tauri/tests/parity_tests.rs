use std::fs;
use std::path::Path;

use image::{DynamicImage, Rgb, RgbImage, Rgba, RgbaImage};
use serde::Deserialize;
use tempfile::TempDir;

use darkknight_lib::db::{load_builtin_presets, CatalogDb};
use darkknight_lib::imaging::color_math::{
    apply_bw_mix_v2, apply_color_grading_3way, apply_hsl_adjustments_v2, build_bradford_wb_matrix,
    linear_to_srgb, srgb_to_linear,
};
use darkknight_lib::imaging::dehaze_dcp::compute_adaptive_atmospheric_light;
use darkknight_lib::imaging::geometry::{
    apply_fused_geometry_and_lens_warp_f32, warp_perspective_uv,
};
use darkknight_lib::imaging::halation::{
    halation_radius_f32, HALATION_24_RING_TAPS, HALATION_CENTER_WEIGHT,
};
use darkknight_lib::imaging::pipeline::{apply_grain_uv_px, apply_texture_v2_px};
use darkknight_lib::imaging::pipeline_hdr16::{
    apply_edits_f32_linear, apply_edits_f32_linear_to_rgb16,
};
use darkknight_lib::imaging::retouch::apply_spots_in_place_f32;
use darkknight_lib::imaging::{
    apply_adaptive_c1_shoulder, apply_bw_mix, apply_dcp_dehaze_px, apply_dehaze,
    apply_denoise_in_place, apply_edits_to_dynamic_image_u16, apply_edits_to_image_owned,
    apply_edits_to_rgb, apply_edits_to_rgb16, apply_grain_px, apply_halation_blend,
    apply_halation_f32, apply_halation_in_place, apply_halation_uniform_px, apply_lens_color_px,
    apply_lens_defringe_v2_px, apply_lens_vignette_px, apply_local_mask_adjustments,
    apply_local_mask_adjustments_versioned, apply_lut3d_pixel, apply_split_toning,
    apply_spots_in_place, apply_texture_px,
    apply_vignette_px, build_builtin_lut3d, build_icc_profile, builtin_lut3d,
    convert_rgb16_color_space, convert_rgb8_color_space, convert_srgb_pixel_to_color_space,
    dcp_dehaze_radius_px, evaluate_color_range_alpha, evaluate_luminance_range_alpha,
    evaluate_mask_alpha, get_or_generate_preview, get_or_generate_preview_fast,
    get_or_generate_thumbnail, get_or_generate_thumbnail_fast, grain_cell_size_px,
    halation_radii_px, hsl_to_rgb, parse_cube_lut, resolve_active_lut3d, rgb_to_ycbcr,
    sample_lut3d_trilinear, serialize_cube_lut, sharpness_radius_px, spatial_radius_px,
    specular_excess, ycbcr_to_rgb, BUILTIN_LUT_IDS,
};
use darkknight_lib::models::{
    BrushStrokeSegment, BwMixAdjustments, ColorLabel, CurvePoint, EditSettings, ExifData,
    ExportColorSpace, Flag, ImageDataResponse, Lut3dSettings, MaskAdjustments, MaskIntersectConfig,
    MaskIntersectMode, MaskLayer, MaskSubComponent, MaskSubOp, MaskSubType, MaskType, PhotoRecord,
    SpotMode, SpotRemoval, MAX_MASK_LAYERS,
};
use darkknight_lib::{
    CloseFlushAction, CloseFlushState, CLOSE_FLUSH_TIMEOUT_MS, FLUSH_BEFORE_CLOSE_EVENT,
};

const GOLDEN_VECTORS_JSON: &str = include_str!("../../shared/pipeline_golden_vectors.json");

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GoldenVectorSpec {
    #[serde(default)]
    version: String,
    max_channel_delta: f32,
    vectors: Vec<GoldenVector>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GoldenVector {
    id: String,
    input_rgb: [f32; 3],
    #[serde(default)]
    edits: EditSettings,
    #[serde(default)]
    uv: Option<[f32; 2]>,
    #[serde(default)]
    pixel_coords: Option<[usize; 2]>,
    expected_rgb: [f32; 3],
}

fn load_golden_spec() -> GoldenVectorSpec {
    serde_json::from_str(GOLDEN_VECTORS_JSON)
        .expect("shared/pipeline_golden_vectors.json must parse cleanly")
}

fn eval_golden_vector_float(vec: &GoldenVector) -> [f32; 3] {
    let clamped = vec.edits.clamped();
    let [u, v] = vec.uv.unwrap_or([0.5, 0.5]);
    let (mut r, mut g, mut b) = (
        vec.input_rgb[0].clamp(0.0, 1.0),
        vec.input_rgb[1].clamp(0.0, 1.0),
        vec.input_rgb[2].clamp(0.0, 1.0),
    );

    // Stage 0 — Pre-crop Optical Lens color stages (Lens Vignette + Defringe),
    // evaluated at the inverse-perspective source UV when perspective keystone is active.
    let (src_u, src_v) = if clamped.has_perspective_edits() {
        let (su, sv) = warp_perspective_uv(
            u as f64,
            v as f64,
            clamped.perspective_vertical,
            clamped.perspective_horizontal,
        );
        (su as f32, sv as f32)
    } else {
        (u, v)
    };
    let lens_vig = if vec.uv.is_some() {
        clamped.lens_vignette as f32
    } else {
        0.0
    };
    if lens_vig != 0.0 || clamped.lens_defringe > 0.0 {
        if clamped.process_version <= 1 {
            (r, g, b) = apply_lens_color_px(
                r,
                g,
                b,
                src_u,
                src_v,
                lens_vig,
                clamped.lens_defringe as f32,
            );
        } else {
            if lens_vig != 0.0 {
                (r, g, b) = apply_lens_vignette_px(r, g, b, src_u, src_v, lens_vig);
            }
            if clamped.lens_defringe > 0.0 {
                (r, g, b) = apply_lens_defringe_v2_px(r, g, b, clamped.lens_defringe as f32, 0.0);
            }
        }
    }

    // Stages B -> Calibration -> C.1 Parametric Curve -> C.2 Point Curve -> D HSL -> E.1 Dehaze
    (r, g, b) = apply_edits_to_rgb(r, g, b, &clamped);

    // Stage F — Post-Crop Vignette (when UV is provided)
    if vec.uv.is_some() && clamped.vignette != 0.0 {
        (r, g, b) = apply_vignette_px(r, g, b, u, v, (clamped.vignette as f32) / 100.0);
    }

    // Stage F.2 — Color Grading (Split Toning)
    if clamped.has_split_toning_edits() {
        (r, g, b) = apply_split_toning(r, g, b, &clamped);
    }

    // Stage F.22 — True 3D LUT (ARCH-066)
    if let Some((lut, intensity)) = resolve_active_lut3d(&clamped.lut3d) {
        (r, g, b) = apply_lut3d_pixel(r, g, b, lut.as_cube(), intensity);
    }

    // Stage F.23 — Physical Film Halation (ARCH-074; uniform patch => all taps == center)
    if clamped.has_halation_edits() {
        (r, g, b) = apply_halation_uniform_px(
            r,
            g,
            b,
            clamped.halation_amount as f32,
            clamped.halation_threshold as f32,
        );
    }

    // Stage F.35 (Sprint 4 / v0.84.0, process_version >= 2): Pre-Grain Local Adjustment Masks
    if clamped.process_version >= 2 && clamped.has_active_masks() {
        for mask in clamped.masks.iter().take(MAX_MASK_LAYERS) {
            if !mask.enabled || mask.adjustments.is_identity() {
                continue;
            }
            let alpha = evaluate_mask_alpha(mask, u, v, r, g, b);
            if alpha <= 0.001 {
                continue;
            }
            let (ar, ag, ab) = apply_local_mask_adjustments_versioned(
                r,
                g,
                b,
                &mask.adjustments,
                None,
                clamped.process_version,
            );
            r += (ar - r) * alpha;
            g += (ag - g) * alpha;
            b += (ab - b) * alpha;
        }
    }

    // Stage F.4 — Deterministic Film Grain (v1 legacy quantized cellSize=1.0; v2 UV-normalized)
    if let Some([px, py]) = vec.pixel_coords {
        if clamped.grain_amount > 0.0 {
            let strength = (clamped.grain_amount as f32 / 100.0) * 0.14;
            if clamped.process_version <= 1 {
                (r, g, b) = apply_grain_px(r, g, b, px, py, strength, 1.0);
            } else {
                let gw = (px + 32).max(64);
                let gh = (py + 32).max(64);
                (r, g, b) = apply_grain_uv_px(
                    r,
                    g,
                    b,
                    px,
                    py,
                    gw,
                    gh,
                    strength,
                    clamped.grain_size as f32,
                );
            }
        }
    }

    // Stage F.5 (legacy process_version <= 1 ONLY) — Post-Grain Local Adjustment Masks
    if clamped.process_version <= 1 && clamped.has_active_masks() {
        for mask in clamped.masks.iter().take(MAX_MASK_LAYERS) {
            if !mask.enabled || mask.adjustments.is_identity() {
                continue;
            }
            let alpha = evaluate_mask_alpha(mask, u, v, r, g, b);
            if alpha <= 0.001 {
                continue;
            }
            let (ar, ag, ab) = apply_local_mask_adjustments_versioned(
                r,
                g,
                b,
                &mask.adjustments,
                None,
                clamped.process_version,
            );
            r += (ar - r) * alpha;
            g += (ag - g) * alpha;
            b += (ab - b) * alpha;
        }
    }

    [r.clamp(0.0, 1.0), g.clamp(0.0, 1.0), b.clamp(0.0, 1.0)]
}

#[test]
fn test_golden_vectors_exact_float_parity() {
    let spec = load_golden_spec();
    assert!(
        spec.vectors.len() >= 30,
        "Expected at least 30 canonical golden vectors, found {}",
        spec.vectors.len()
    );
    let max_allowed = spec.max_channel_delta.max(2.0 / 255.0);
    let v2_expected_current = spec.version != "0.28.0";
    let mut v1_count = 0usize;
    let mut v2_count = 0usize;

    for vec in &spec.vectors {
        let actual = eval_golden_vector_float(vec);
        let pv = vec.edits.clamped().process_version;
        if pv <= 1 {
            v1_count += 1;
        } else {
            v2_count += 1;
        }
        if pv <= 1 || v2_expected_current {
            for (ch_idx, ch_name) in ["R", "G", "B"].iter().enumerate() {
                let delta = (actual[ch_idx] - vec.expected_rgb[ch_idx]).abs();
                assert!(
                    delta <= max_allowed,
                    "Golden vector '{}' float parity {} mismatch: expected {:.6}, got {:.6}, delta {:.6} > {:.6}",
                    vec.id,
                    ch_name,
                    vec.expected_rgb[ch_idx],
                    actual[ch_idx],
                    delta,
                    max_allowed
                );
            }
        } else {
            // Pre-v0.81.0 v2 golden spec: verify every v2 vector produces finite in-range output
            for (ch_idx, ch_name) in ["R", "G", "B"].iter().enumerate() {
                assert!(
                    actual[ch_idx].is_finite() && (0.0..=1.0).contains(&actual[ch_idx]),
                    "Golden vector '{}' v2 float {} out of range: {}",
                    vec.id,
                    ch_name,
                    actual[ch_idx]
                );
            }
        }
    }
    assert!(
        v1_count >= 54,
        "Expected >= 54 legacy process_version==1 golden vectors verified, found {}",
        v1_count
    );
    assert!(
        v2_count >= 10,
        "Expected >= 10 process_version>=2 vectors evaluated, found {}",
        v2_count
    );
}

#[test]
fn test_golden_vectors_full_image_pipeline_parity() {
    let spec = load_golden_spec();
    let max_allowed = spec.max_channel_delta.max(2.0 / 255.0);
    let v2_expected_current = spec.version != "0.28.0";
    let mut v1_count = 0usize;

    for vec in &spec.vectors {
        let in_px = Rgb([
            (vec.input_rgb[0].clamp(0.0, 1.0) * 255.0).round() as u8,
            (vec.input_rgb[1].clamp(0.0, 1.0) * 255.0).round() as u8,
            (vec.input_rgb[2].clamp(0.0, 1.0) * 255.0).round() as u8,
        ]);

        let (w, h, sample_x, sample_y) = if let Some([px, py]) = vec.pixel_coords {
            let w = (px as u32 + 32).max(64);
            let h = (py as u32 + 32).max(64);
            (w, h, px as u32, py as u32)
        } else if let Some([u, v]) = vec.uv {
            // 201x201 grid keeps pixel-center UV error <= 0.5/201 (~0.0025) across [0..1]
            // and hits (0.5, 0.5) at exact integer pixel (100, 100).
            let w = 201_u32;
            let h = 201_u32;
            let sx = ((u.clamp(0.0, 1.0) * w as f32) - 0.5)
                .round()
                .clamp(0.0, (w - 1) as f32) as u32;
            let sy = ((v.clamp(0.0, 1.0) * h as f32) - 0.5)
                .round()
                .clamp(0.0, (h - 1) as f32) as u32;
            (w, h, sx, sy)
        } else {
            (1_u32, 1_u32, 0_u32, 0_u32)
        };

        let img = DynamicImage::ImageRgb8(RgbImage::from_pixel(w, h, in_px));
        let edited = apply_edits_to_image_owned(img, &vec.edits).into_rgb8();
        let out_px = edited.get_pixel(sample_x, sample_y).0;
        let actual = [
            out_px[0] as f32 / 255.0,
            out_px[1] as f32 / 255.0,
            out_px[2] as f32 / 255.0,
        ];

        let pv = vec.edits.clamped().process_version;
        if pv <= 1 {
            v1_count += 1;
        }
        if pv <= 1 || v2_expected_current {
            for (ch_idx, ch_name) in ["R", "G", "B"].iter().enumerate() {
                let delta = (actual[ch_idx] - vec.expected_rgb[ch_idx]).abs();
                assert!(
                    delta <= max_allowed,
                    "Golden vector '{}' full-pipeline {} mismatch (grid {}x{} @ {},{}): expected {:.6}, got {:.6}, delta {:.6} > {:.6}",
                    vec.id,
                    ch_name,
                    w,
                    h,
                    sample_x,
                    sample_y,
                    vec.expected_rgb[ch_idx],
                    actual[ch_idx],
                    delta,
                    max_allowed
                );
            }
        } else {
            // Pre-v0.81.0 v2 golden spec: lock exact internal 3-way Rust parity
            // (float eval vs 8-bit full pipeline vs 16-bit HDR pipeline <= 2/255).
            let float_ref = eval_golden_vector_float(vec);
            let rgb16: Vec<u16> = vec![
                (in_px[0] as u16) * 257,
                (in_px[1] as u16) * 257,
                (in_px[2] as u16) * 257,
            ]
            .into_iter()
            .cycle()
            .take((w as usize) * (h as usize) * 3)
            .collect();
            let edited16 = apply_edits_to_rgb16(&rgb16, w, h, &vec.edits);
            let idx16 = ((sample_y as usize) * (w as usize) + (sample_x as usize)) * 3;
            let actual16 = [
                edited16[idx16] as f32 / 65535.0,
                edited16[idx16 + 1] as f32 / 65535.0,
                edited16[idx16 + 2] as f32 / 65535.0,
            ];
            for (ch_idx, ch_name) in ["R", "G", "B"].iter().enumerate() {
                let d_8 = (actual[ch_idx] - float_ref[ch_idx]).abs();
                let d_16 = (actual16[ch_idx] - float_ref[ch_idx]).abs();
                assert!(
                    d_8 <= max_allowed && d_16 <= max_allowed,
                    "Golden vector '{}' v2 internal Rust parity {} drift: float={:.5}, u8={:.5} (d={:.5}), u16={:.5} (d={:.5})",
                    vec.id,
                    ch_name,
                    float_ref[ch_idx],
                    actual[ch_idx],
                    d_8,
                    actual16[ch_idx],
                    d_16
                );
            }
        }
    }
    assert!(
        v1_count >= 54,
        "Expected >= 54 legacy process_version==1 full-pipeline golden vectors verified, found {}",
        v1_count
    );
}

#[test]
fn test_s65_algebraic_exposure_sharpness_and_grain_alignment() {
    // 1. Algebraic exposure matches ((c^2.2) * 2^ev)^(1/2.2) across [-5, 5] EV (v1 legacy pipeline)
    for ev_i in -10..=10 {
        let ev = ev_i as f64 * 0.5;
        let edits = EditSettings {
            exposure: ev,
            process_version: 1,
            ..Default::default()
        };
        for c_i in (0..=255).step_by(17) {
            let c = c_i as f32 / 255.0;
            let (r, g, b) = apply_edits_to_rgb(c, c, c, &edits);
            let reference = if ev == 0.0 {
                c
            } else {
                (c.powf(2.2) * 2.0_f32.powf(ev as f32))
                    .powf(1.0 / 2.2)
                    .clamp(0.0, 1.0)
            };
            assert!(
                (r - reference).abs() <= 1e-5
                    && (g - reference).abs() <= 1e-5
                    && (b - reference).abs() <= 1e-5,
                "Algebraic exposure mismatch at c={:.4}, ev={:.2}: got ({:.6},{:.6},{:.6}) vs {:.6}",
                c,
                ev,
                r,
                g,
                b,
                reference
            );
        }
    }

    // 2. Resolution-normalized Sharpness radius vs Clarity radius
    assert_eq!(spatial_radius_px(500, 500), 1);
    assert_eq!(spatial_radius_px(1000, 800), 2);
    assert_eq!(spatial_radius_px(6000, 4000), 12);

    assert_eq!(sharpness_radius_px(500, 500), 1);
    assert_eq!(sharpness_radius_px(1000, 800), 1);
    assert_eq!(sharpness_radius_px(2000, 1500), 2);
    assert_eq!(sharpness_radius_px(6000, 4000), 6);

    // 3. Resolution-normalized Film Grain cell size (floor(px / cellSize))
    assert_eq!(grain_cell_size_px(500, 500), 1.0);
    assert_eq!(grain_cell_size_px(1000, 800), 1.0);
    assert_eq!(grain_cell_size_px(2000, 1500), 2.0);
    assert_eq!(grain_cell_size_px(6000, 4000), 6.0);

    // On a 2000x8 uniform mid-gray image, v1 legacy cellSize = 2.0 -> 2x2 pixel blocks share identical grain
    let uniform_2k = DynamicImage::ImageRgb8(RgbImage::from_pixel(2000, 8, Rgb([128, 128, 128])));
    let grained_2k = apply_edits_to_image_owned(
        uniform_2k,
        &EditSettings {
            process_version: 1,
            grain_amount: 90.0,
            ..Default::default()
        },
    )
    .into_rgb8();

    for cell_x in 0..10_u32 {
        let bx = cell_x * 2;
        let p00 = grained_2k.get_pixel(bx, 0).0;
        let p10 = grained_2k.get_pixel(bx + 1, 0).0;
        let p01 = grained_2k.get_pixel(bx, 1).0;
        let p11 = grained_2k.get_pixel(bx + 1, 1).0;
        assert_eq!(
            p00,
            p10,
            "Pixels ({},0) and ({},0) must share grain cell {}",
            bx,
            bx + 1,
            cell_x
        );
        assert_eq!(
            p00, p01,
            "Pixels ({},0) and ({},1) must share grain cell {}",
            bx, bx, cell_x
        );
        assert_eq!(
            p00,
            p11,
            "Pixels ({},0) and ({},1) must share grain cell {}",
            bx,
            bx + 1,
            cell_x
        );
    }

    // 4. Sharpness on a 2000x8 step edge (sharpness_radius_px = 2) boosts contrast at edge
    let mut step_img = RgbImage::new(2000, 8);
    for y in 0..8 {
        for x in 0..2000 {
            let v = if x < 1000 { 80 } else { 180 };
            step_img.put_pixel(x, y, Rgb([v, v, v]));
        }
    }
    let sharpened = apply_edits_to_image_owned(
        DynamicImage::ImageRgb8(step_img),
        &EditSettings {
            sharpness: 80.0,
            ..Default::default()
        },
    )
    .into_rgb8();
    assert!(
        sharpened.get_pixel(999, 4).0[0] < 80,
        "Dark side of step edge must darken under sharpness"
    );
    assert!(
        sharpened.get_pixel(1000, 4).0[0] > 180,
        "Bright side of step edge must brighten under sharpness"
    );
    assert_eq!(
        sharpened.get_pixel(100, 4).0[0],
        80,
        "Uniform region far from edge must stay unchanged"
    );
}

#[test]
fn test_s65_cache_path_asset_streaming_and_backward_compat() {
    let tmp = TempDir::new().expect("create tempdir");
    let cache_dir = tmp.path().join("cache");
    let rgb_path = tmp.path().join("landscape.png");
    let rgba_path = tmp.path().join("overlay_alpha.png");

    DynamicImage::ImageRgb8(RgbImage::from_pixel(600, 400, Rgb([90, 140, 210])))
        .save(&rgb_path)
        .unwrap();
    DynamicImage::ImageRgba8(RgbaImage::from_pixel(320, 240, Rgba([200, 80, 40, 180])))
        .save(&rgba_path)
        .unwrap();

    let rgb_photo = PhotoRecord {
        id: "stream-rgb-01".to_string(),
        file_path: rgb_path.to_string_lossy().to_string(),
        file_name: "landscape.png".to_string(),
        folder_path: tmp.path().to_string_lossy().to_string(),
        width: 600,
        height: 400,
        file_size: 2048,
        format: "png".to_string(),
        captured_at: None,
        imported_at: "2026-11-30T18:00:00Z".to_string(),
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

    // Cold thumbnail generation populates both cachePath and dataUrl
    let thumb_cold = get_or_generate_thumbnail(&rgb_photo, &cache_dir).unwrap();
    let thumb_cache_path = thumb_cold
        .cache_path
        .as_ref()
        .expect("thumbnail cold response must populate cache_path");
    assert!(
        !thumb_cache_path.starts_with(r"\\?\"),
        "cache_path must not contain Windows verbatim prefix: {}",
        thumb_cache_path
    );
    assert!(
        Path::new(thumb_cache_path).is_file(),
        "thumbnail cache_path must point to existing file: {}",
        thumb_cache_path
    );
    assert!(thumb_cold.data_url.starts_with("data:image/jpeg;base64,"));

    // Warm thumbnail cache hit also populates identical cachePath and dataUrl
    let thumb_warm = get_or_generate_thumbnail(&rgb_photo, &cache_dir).unwrap();
    assert_eq!(thumb_warm.cache_path, thumb_cold.cache_path);
    assert_eq!(thumb_warm.data_url, thumb_cold.data_url);

    // Cold + warm RGB JPEG preview
    let prev_cold = get_or_generate_preview(&rgb_photo, &cache_dir).unwrap();
    let prev_path = prev_cold
        .cache_path
        .as_ref()
        .expect("preview cold response must populate cache_path");
    assert!(Path::new(prev_path).is_file());
    assert!(prev_path.ends_with(".jpg"));
    assert!(prev_cold.data_url.starts_with("data:image/jpeg;base64,"));
    let prev_warm = get_or_generate_preview(&rgb_photo, &cache_dir).unwrap();
    assert_eq!(prev_warm.cache_path, prev_cold.cache_path);

    // Cold + warm RGBA PNG preview
    let mut rgba_photo = rgb_photo.clone();
    rgba_photo.id = "stream-rgba-02".to_string();
    rgba_photo.file_path = rgba_path.to_string_lossy().to_string();
    rgba_photo.file_name = "overlay_alpha.png".to_string();
    let png_cold = get_or_generate_preview(&rgba_photo, &cache_dir).unwrap();
    let png_path = png_cold
        .cache_path
        .as_ref()
        .expect("alpha preview must populate cache_path");
    assert!(Path::new(png_path).is_file());
    assert!(png_path.ends_with(".png"));
    assert!(png_cold.data_url.starts_with("data:image/png;base64,"));
    let png_warm = get_or_generate_preview(&rgba_photo, &cache_dir).unwrap();
    assert_eq!(png_warm.cache_path, png_cold.cache_path);

    // JSON serialization uses camelCase "cachePath" and omits when None
    let json_some = serde_json::to_value(&thumb_cold).unwrap();
    assert_eq!(
        json_some["cachePath"].as_str(),
        Some(thumb_cache_path.as_str())
    );
    let resp_none = ImageDataResponse {
        photo_id: "legacy".to_string(),
        width: 100,
        height: 100,
        mime_type: "image/jpeg".to_string(),
        data_url: "data:image/jpeg;base64,AA==".to_string(),
        cache_path: None,
    };
    let json_none = serde_json::to_value(&resp_none).unwrap();
    assert!(
        json_none.get("cachePath").is_none(),
        "cachePath must be omitted when None"
    );

    // Legacy JSON without cachePath deserializes cleanly to cache_path: None
    let parsed_legacy: ImageDataResponse = serde_json::from_value(json_none).unwrap();
    assert_eq!(parsed_legacy.cache_path, None);
}

#[test]
fn test_s65_close_flush_state_machine() {
    assert_eq!(FLUSH_BEFORE_CLOSE_EVENT, "dk://flush-before-close");
    assert_eq!(CLOSE_FLUSH_TIMEOUT_MS, 400);

    // 1. Frontend acknowledges flush before timeout
    let state = CloseFlushState::default();
    assert!(
        !state.acknowledge_flush(),
        "ack before CloseRequested must be ignored"
    );
    assert_eq!(state.begin_close_flush(), CloseFlushAction::StartFlush);
    assert_eq!(state.begin_close_flush(), CloseFlushAction::AlreadyFlushing);
    assert!(
        state.acknowledge_flush(),
        "first ack must authorize window close"
    );
    assert!(
        !state.acknowledge_flush(),
        "duplicate ack must not double-close"
    );
    assert!(
        !state.expire_timeout(),
        "late timeout after ack must not double-close"
    );
    assert_eq!(
        state.begin_close_flush(),
        CloseFlushAction::AllowImmediateClose
    );

    // 2. Safety 400ms timeout fires when WebView is unresponsive
    let timeout_state = CloseFlushState::default();
    assert_eq!(
        timeout_state.begin_close_flush(),
        CloseFlushAction::StartFlush
    );
    assert!(
        timeout_state.expire_timeout(),
        "timeout must force window close if unacknowledged"
    );
    assert!(
        !timeout_state.acknowledge_flush(),
        "late ack after timeout must be a no-op"
    );
    assert_eq!(
        timeout_state.begin_close_flush(),
        CloseFlushAction::AllowImmediateClose
    );

    // 3. Emit failure falls back to immediate close
    let fail_state = CloseFlushState::default();
    assert_eq!(fail_state.begin_close_flush(), CloseFlushAction::StartFlush);
    fail_state.force_allow_close();
    assert_eq!(
        fail_state.begin_close_flush(),
        CloseFlushAction::AllowImmediateClose
    );
}

#[test]
fn test_s85_sprint7_point_curves_calibration_and_spots_parity() {
    let tol = 2.0 / 255.0;

    // 1. Point Curves: lifted matte blacks, high-contrast S-curve, and blue-channel shadow lift
    let matte_edits = EditSettings {
        point_curve_rgb: vec![
            CurvePoint { x: 0.0, y: 0.18 },
            CurvePoint { x: 1.0, y: 1.0 },
        ],
        ..Default::default()
    };
    let (mr, mg, mb) = apply_edits_to_rgb(0.0, 0.0, 0.0, &matte_edits);
    assert!((mr - 0.18).abs() <= tol && (mg - 0.18).abs() <= tol && (mb - 0.18).abs() <= tol);

    let s_curve_edits = EditSettings {
        point_curve_rgb: vec![
            CurvePoint { x: 0.0, y: 0.0 },
            CurvePoint { x: 0.25, y: 0.15 },
            CurvePoint { x: 0.75, y: 0.85 },
            CurvePoint { x: 1.0, y: 1.0 },
        ],
        ..Default::default()
    };
    let (sr_lo, _, _) = apply_edits_to_rgb(0.25, 0.25, 0.25, &s_curve_edits);
    let (sr_hi, _, _) = apply_edits_to_rgb(0.75, 0.75, 0.75, &s_curve_edits);
    assert!((sr_lo - 0.15).abs() <= tol);
    assert!((sr_hi - 0.85).abs() <= tol);

    let blue_lift_edits = EditSettings {
        point_curve_blue: vec![
            CurvePoint { x: 0.0, y: 0.15 },
            CurvePoint { x: 0.5, y: 0.55 },
            CurvePoint { x: 1.0, y: 1.0 },
        ],
        ..Default::default()
    };
    let (br, bg, bb) = apply_edits_to_rgb(0.1, 0.1, 0.1, &blue_lift_edits);
    assert!((br - 0.1).abs() <= tol && (bg - 0.1).abs() <= tol);
    assert!(
        bb > 0.20,
        "Blue shadow lift must boost blue channel, got {}",
        bb
    );

    // 2. Camera Calibration: neutral gray/white invariance, primary shift, and shadow tint
    let cal_blue_edits = EditSettings {
        cal_blue_hue: -100.0,
        cal_blue_sat: 80.0,
        ..Default::default()
    };
    let (gr, gg, gb) = apply_edits_to_rgb(0.5, 0.5, 0.5, &cal_blue_edits);
    assert!((gr - 0.5).abs() <= 1e-4 && (gg - 0.5).abs() <= 1e-4 && (gb - 0.5).abs() <= 1e-4);
    let (wr, wg, wb) = apply_edits_to_rgb(1.0, 1.0, 1.0, &cal_blue_edits);
    assert!((wr - 1.0).abs() <= 1e-4 && (wg - 1.0).abs() <= 1e-4 && (wb - 1.0).abs() <= 1e-4);

    let (tr, tg, tb) = apply_edits_to_rgb(0.2, 0.4, 0.9, &cal_blue_edits);
    assert!(
        tg > 0.4,
        "Negative blue primary hue shifts blues toward teal/green, got g={}",
        tg
    );
    assert!(
        tr <= 0.25 && tb >= 0.7,
        "Expected teal shift, got ({:.3},{:.3},{:.3})",
        tr,
        tg,
        tb
    );

    let shadow_tint_edits = EditSettings {
        cal_shadow_tint: 80.0,
        ..Default::default()
    };
    let (str_r, str_g, str_b) = apply_edits_to_rgb(0.15, 0.15, 0.15, &shadow_tint_edits);
    assert!(
        str_r > 0.15 && str_b > 0.15 && str_g < 0.15,
        "Positive shadow tint adds magenta in shadows, got ({:.4},{:.4},{:.4})",
        str_r,
        str_g,
        str_b
    );

    // 3. Spot Removal: Clone copies bright patch onto dark target; Heal adapts luminance
    let mut spot_img = RgbImage::from_pixel(100, 100, Rgb([40, 40, 40]));
    for y in 15..35 {
        for x in 15..35 {
            spot_img.put_pixel(x, y, Rgb([210, 210, 210]));
        }
    }
    let clone_edits = EditSettings {
        spots: vec![SpotRemoval {
            id: "s-clone".to_string(),
            mode: SpotMode::Clone,
            target_x: 0.75,
            target_y: 0.75,
            source_x: 0.25,
            source_y: 0.25,
            radius: 0.08,
            feather: 0.0,
            opacity: 100.0,
            ..Default::default()
        }],
        ..Default::default()
    };
    let cloned =
        apply_edits_to_image_owned(DynamicImage::ImageRgb8(spot_img.clone()), &clone_edits)
            .into_rgb8();
    assert!(
        cloned.get_pixel(75, 75).0[0] >= 205,
        "Clone spot must copy bright source onto dark target, got {}",
        cloned.get_pixel(75, 75).0[0]
    );

    let heal_edits = EditSettings {
        spots: vec![SpotRemoval {
            id: "s-heal".to_string(),
            mode: SpotMode::Heal,
            target_x: 0.75,
            target_y: 0.75,
            source_x: 0.25,
            source_y: 0.25,
            radius: 0.06,
            feather: 20.0,
            opacity: 100.0,
            ..Default::default()
        }],
        ..Default::default()
    };
    let healed =
        apply_edits_to_image_owned(DynamicImage::ImageRgb8(spot_img), &heal_edits).into_rgb8();
    let healed_px = healed.get_pixel(75, 75).0[0];
    assert!(
        healed_px < cloned.get_pixel(75, 75).0[0],
        "Heal spot must adapt brightness toward darker target surround (healed={}, cloned={})",
        healed_px,
        cloned.get_pixel(75, 75).0[0]
    );
}

#[test]
fn test_s85_unify_5tap_rec709_denoise_and_single_scratch_parity() {
    // 1. Verify exact 5-tap cross + Rec.709 bilateral Luminance NR math:
    //    Place extreme bright diagonal corners (255, 255, 255) on a 3x3 image where the 5-tap
    //    cross taps are distinct from corners — a 9-tap kernel would be pulled upward by the
    //    4 bright corners, whereas the canonical 5-tap cross must match the exact 5-tap formula!
    let mut img = vec![
        // Row 0: (255,255,255), (120,140,100), (255,255,255)
        255, 255, 255, 120, 140, 100, 255, 255, 255,
        // Row 1: (130,110,140), (128,128,128), (110,130,150)
        130, 110, 140, 128, 128, 128, 110, 130, 150,
        // Row 2: (255,255,255), (135,125,115), (255,255,255)
        255, 255, 255, 135, 125, 115, 255, 255, 255,
    ];
    let nr_luma = 80.0_f32;
    let orig = img.clone();
    apply_denoise_in_place(&mut img, 3, 3, 3, nr_luma, 0.0);

    // Compute exact 5-tap Rec.709 bilateral reference for center pixel (1, 1)
    let to_f = |i: usize| -> (f32, f32, f32) {
        (
            orig[i] as f32 / 255.0,
            orig[i + 1] as f32 / 255.0,
            orig[i + 2] as f32 / 255.0,
        )
    };
    let luma = |c: (f32, f32, f32)| 0.2126 * c.0 + 0.7152 * c.1 + 0.0722 * c.2;
    let c0 = to_f(4 * 3);
    let neighbors = [to_f(3 * 3), to_f(5 * 3), to_f(3), to_f(7 * 3)];
    let sigma_r = 0.03 + (nr_luma / 100.0) * 0.18;
    let inv_s2 = 1.0 / (sigma_r * sigma_r);
    let blend_l = (nr_luma / 100.0) * 0.85;
    let lum0 = luma(c0);
    let (mut sr, mut sg, mut sb, mut sw) = (c0.0, c0.1, c0.2, 1.0_f32);
    for n in neighbors {
        let dl = luma(n) - lum0;
        let w = (-(dl * dl) * inv_s2).exp();
        sr += w * n.0;
        sg += w * n.1;
        sb += w * n.2;
        sw += w;
    }
    let exp_r = ((c0.0 + (sr / sw - c0.0) * blend_l).clamp(0.0, 1.0) * 255.0).round() as u8;
    let exp_g = ((c0.1 + (sg / sw - c0.1) * blend_l).clamp(0.0, 1.0) * 255.0).round() as u8;
    let exp_b = ((c0.2 + (sb / sw - c0.2) * blend_l).clamp(0.0, 1.0) * 255.0).round() as u8;

    assert_eq!(img[4 * 3], exp_r, "5-tap Rec.709 R mismatch");
    assert_eq!(img[4 * 3 + 1], exp_g, "5-tap Rec.709 G mismatch");
    assert_eq!(img[4 * 3 + 2], exp_b, "5-tap Rec.709 B mismatch");

    // 2. Verify single-scratch ping-pong combined (Color NR + Luminance NR) matches sequential passes
    let (w, h) = (32usize, 24usize);
    let mut base_rgba = Vec::with_capacity(w * h * 4);
    for y in 0..h {
        for x in 0..w {
            let cb = if (x + y) % 2 == 0 { 0.09 } else { -0.09 };
            let cr = if x % 2 == 0 { -0.08 } else { 0.08 };
            let y_val = if x < w / 2 {
                0.45 + ((x * 7 + y * 13) % 5) as f32 * 0.015
            } else {
                0.80
            };
            let (r, g, b) = ycbcr_to_rgb(y_val, cb, cr);
            base_rgba.push((r * 255.0).round() as u8);
            base_rgba.push((g * 255.0).round() as u8);
            base_rgba.push((b * 255.0).round() as u8);
            base_rgba.push(((x + y) % 251) as u8);
        }
    }

    let mut combined = base_rgba.clone();
    apply_denoise_in_place(&mut combined, w, h, 4, 72.0, 64.0);

    let mut sequential = base_rgba.clone();
    apply_denoise_in_place(&mut sequential, w, h, 4, 0.0, 64.0);
    apply_denoise_in_place(&mut sequential, w, h, 4, 72.0, 0.0);

    assert_eq!(
        combined, sequential,
        "Single-scratch ping-pong combined NR must be bit-identical to sequential Color -> Luma NR"
    );
    for (i, px) in combined.chunks_exact(4).enumerate() {
        assert_eq!(
            px[3],
            base_rgba[i * 4 + 3],
            "Alpha channel must be preserved verbatim at pixel {}",
            i
        );
    }

    // 3. Verify Color NR preserves Y while smoothing chroma
    let mut chroma_only = base_rgba.clone();
    apply_denoise_in_place(&mut chroma_only, w, h, 4, 0.0, 100.0);
    for y in 2..(h - 2) {
        for x in 2..(w / 2 - 2) {
            let idx = (y * w + x) * 4;
            let (y0, _, _) = rgb_to_ycbcr(
                base_rgba[idx] as f32 / 255.0,
                base_rgba[idx + 1] as f32 / 255.0,
                base_rgba[idx + 2] as f32 / 255.0,
            );
            let (y1, _, _) = rgb_to_ycbcr(
                chroma_only[idx] as f32 / 255.0,
                chroma_only[idx + 1] as f32 / 255.0,
                chroma_only[idx + 2] as f32 / 255.0,
            );
            assert!(
                (y1 - y0).abs() <= 2.0 / 255.0,
                "Color NR must preserve Y within <= 2/255, got diff {}",
                (y1 - y0).abs()
            );
        }
    }
}

#[test]
fn test_s85_desktop_asset_fast_path_omits_base64_and_reduces_payload() {
    let tmp = TempDir::new().expect("create tempdir");
    let cache_dir = tmp.path().join("cache");
    let rgb_path = tmp.path().join("studio_hero.png");
    let rgba_path = tmp.path().join("alpha_logo.png");

    // Non-uniform colorful 800x600 image so JPEG preview is realistically sized
    let mut hero = RgbImage::new(800, 600);
    for y in 0..600 {
        for x in 0..800 {
            hero.put_pixel(
                x,
                y,
                Rgb([
                    ((x * 3 + y) % 256) as u8,
                    ((x + y * 5) % 256) as u8,
                    ((x ^ y) % 256) as u8,
                ]),
            );
        }
    }
    DynamicImage::ImageRgb8(hero).save(&rgb_path).unwrap();
    DynamicImage::ImageRgba8(RgbaImage::from_pixel(320, 240, Rgba([40, 180, 220, 160])))
        .save(&rgba_path)
        .unwrap();

    let photo = PhotoRecord {
        id: "fast-rgb-01".to_string(),
        file_path: rgb_path.to_string_lossy().to_string(),
        file_name: "studio_hero.png".to_string(),
        folder_path: tmp.path().to_string_lossy().to_string(),
        width: 800,
        height: 600,
        file_size: 8192,
        format: "png".to_string(),
        captured_at: None,
        imported_at: "2026-11-30T19:00:00Z".to_string(),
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

    // 1. Cold & warm fast thumbnail omit Base64 when cache_path succeeds
    let fast_thumb_cold = get_or_generate_thumbnail_fast(&photo, &cache_dir).unwrap();
    assert!(fast_thumb_cold.cache_path.is_some());
    assert!(
        fast_thumb_cold.data_url.is_empty(),
        "Fast thumbnail must omit Base64 data_url when cache_path is populated"
    );
    assert!(Path::new(fast_thumb_cold.cache_path.as_ref().unwrap()).is_file());
    assert_eq!(fast_thumb_cold.width, 400);
    assert_eq!(fast_thumb_cold.height, 300);

    let fast_thumb_warm = get_or_generate_thumbnail_fast(&photo, &cache_dir).unwrap();
    assert_eq!(fast_thumb_warm.cache_path, fast_thumb_cold.cache_path);
    assert!(fast_thumb_warm.data_url.is_empty());
    assert_eq!(fast_thumb_warm.width, 400);
    assert_eq!(fast_thumb_warm.height, 300);

    // 2. Cold & warm fast preview omit Base64 and shrink JSON payload by > 95%
    let fast_prev_cold = get_or_generate_preview_fast(&photo, &cache_dir).unwrap();
    assert!(fast_prev_cold.cache_path.is_some());
    assert!(fast_prev_cold.data_url.is_empty());

    let fast_prev_warm = get_or_generate_preview_fast(&photo, &cache_dir).unwrap();
    assert_eq!(fast_prev_warm.cache_path, fast_prev_cold.cache_path);
    assert!(fast_prev_warm.data_url.is_empty());

    let legacy_prev = get_or_generate_preview(&photo, &cache_dir).unwrap();
    assert!(legacy_prev.data_url.starts_with("data:image/jpeg;base64,"));

    let fast_json_len = serde_json::to_string(&fast_prev_warm).unwrap().len();
    let legacy_json_len = serde_json::to_string(&legacy_prev).unwrap().len();
    let reduction = 1.0 - (fast_json_len as f64 / legacy_json_len as f64);
    assert!(
        reduction > 0.95,
        "Desktop asset fast path must reduce IPC payload by > 95%, got {:.2}% (fast={}B, legacy={}B)",
        reduction * 100.0,
        fast_json_len,
        legacy_json_len
    );

    // 3. RGBA PNG fast preview also works on cold & warm hits
    let mut alpha_photo = photo.clone();
    alpha_photo.id = "fast-rgba-02".to_string();
    alpha_photo.file_path = rgba_path.to_string_lossy().to_string();
    let fast_png_cold = get_or_generate_preview_fast(&alpha_photo, &cache_dir).unwrap();
    assert!(fast_png_cold.data_url.is_empty());
    assert!(fast_png_cold
        .cache_path
        .as_deref()
        .unwrap()
        .ends_with(".png"));
    let fast_png_warm = get_or_generate_preview_fast(&alpha_photo, &cache_dir).unwrap();
    assert!(fast_png_warm.data_url.is_empty());
    assert_eq!(fast_png_warm.width, 320);
    assert_eq!(fast_png_warm.height, 240);

    // 4. Fallback to inline Base64 when cache write fails (file blocks thumbs/ directory creation)
    let blocked_cache_dir = tmp.path().join("blocked_cache");
    fs::create_dir_all(&blocked_cache_dir).unwrap();
    fs::write(blocked_cache_dir.join("thumbs"), b"blocker").unwrap();
    let fallback_thumb = get_or_generate_thumbnail_fast(&photo, &blocked_cache_dir).unwrap();
    assert!(fallback_thumb.cache_path.is_none());
    assert!(
        fallback_thumb
            .data_url
            .starts_with("data:image/jpeg;base64,"),
        "Fast path must fall back to inline Base64 when cache_path write fails"
    );
}

#[test]
fn test_s85_builtin_presets_loaded_from_shared_json() {
    let shared_presets = load_builtin_presets().expect("shared/builtin_presets.json must parse");
    assert_eq!(shared_presets.len(), 8);
    assert!(shared_presets.iter().all(|p| p.is_builtin));

    let tmp = TempDir::new().expect("create tempdir");
    let db = CatalogDb::open(&tmp.path().join("catalog.db")).expect("open catalog db");
    let db_presets = db.list_presets().expect("list presets");
    assert_eq!(db_presets.len(), shared_presets.len());

    for expected in &shared_presets {
        let actual = db_presets
            .iter()
            .find(|p| p.id == expected.id)
            .unwrap_or_else(|| panic!("Missing seeded preset '{}'", expected.id));
        assert_eq!(actual.name, expected.name);
        assert_eq!(actual.category, expected.category);
        assert!(actual.is_builtin);
        assert_eq!(actual.edits, expected.edits.clamped());
    }
}

#[test]
fn test_deepening_d2_ac_d2_3_and_d2_4_hdr_v2_c1_shoulder_black_anchor_and_legacy_compat() {
    // 1. Guardrail #1: Legacy JSON lacking processVersion deserializes to process_version == 1;
    //    new EditSettings::default() uses process_version == 2; clamping keeps 1 or 2.
    let legacy: EditSettings = serde_json::from_str(r#"{"exposure": 2.0, "highlights": -80.0}"#)
        .expect("legacy JSON must parse cleanly");
    assert_eq!(
        legacy.process_version, 1,
        "Legacy JSON missing processVersion must default to process_version = 1"
    );
    let fresh = EditSettings::default();
    assert_eq!(
        fresh.process_version, 2,
        "New EditSettings::default() must use process_version = 2"
    );
    assert_eq!(
        EditSettings {
            process_version: 0,
            ..Default::default()
        }
        .clamped()
        .process_version,
        2
    );
    assert_eq!(
        EditSettings {
            process_version: 1,
            ..Default::default()
        }
        .clamped()
        .process_version,
        1
    );
    assert_eq!(
        EditSettings {
            process_version: 99,
            ..Default::default()
        }
        .clamped()
        .process_version,
        2
    );

    // 2. AC-D2.3: Exposure +2.0 EV + Highlights -80 on bright two-tone gradient (0.65 vs 0.85)
    //    preserves distinct, unclipped, strictly monotonic tonal separation >= 5/255 in v2 linear HDR
    //    pipeline (true linear +2.0 EV = 4.0x light gain with strictly monotonic log2 Highlights +
    //    fixed per-frame H_lin filmic rolloff).
    let hdr_recover = EditSettings {
        exposure: 2.0,
        highlights: -80.0,
        process_version: 2,
        ..Default::default()
    };
    let (lo_r, lo_g, lo_b) = apply_edits_to_rgb(0.65, 0.65, 0.65, &hdr_recover);
    let (hi_r, hi_g, hi_b) = apply_edits_to_rgb(0.85, 0.85, 0.85, &hdr_recover);
    let sep = hi_r - lo_r;
    assert!(
        sep >= 5.0 / 255.0 && hi_r < 0.995,
        "AC-D2.3: Exp +2.0 + Highlights -80 tonal separation must be >= 5/255 and unclipped, got {:.2}/255 (lo={:.4}, hi={:.4})",
        sep * 255.0,
        lo_r,
        hi_r
    );
    assert!((lo_r - lo_g).abs() < 1e-5 && (lo_g - lo_b).abs() < 1e-5);
    assert!((hi_r - hi_g).abs() < 1e-5 && (hi_g - hi_b).abs() < 1e-5);

    // 3. AC-D2.4: Adaptive C1 shoulder properties:
    //    - Exact identity on [0, 1] when H == 1.0 (zero Before/After pop)
    //    - C1 continuity at k = 0.78: f(k) == k, f'(k+) == 1.0, f(H) == 1.0
    for step in 0..=100 {
        let x = step as f32 / 100.0;
        assert!(
            (apply_adaptive_c1_shoulder(x, 1.0) - x).abs() < 1e-6,
            "Shoulder with H == 1.0 must be exact identity at x = {}",
            x
        );
    }
    let h = 2.0_f32;
    let eps = 1e-4_f32;
    assert!((apply_adaptive_c1_shoulder(0.78, h) - 0.78).abs() < 1e-6);
    let deriv_right = (apply_adaptive_c1_shoulder(0.78 + eps, h) - 0.78) / eps;
    assert!(
        (deriv_right - 1.0).abs() < 1e-2,
        "Right derivative at knee k=0.78 must be 1.0 (C1 continuous), got {:.5}",
        deriv_right
    );
    assert!(
        (apply_adaptive_c1_shoulder(h, h) - 1.0).abs() < 1e-5,
        "Shoulder must map headroom ceiling H={} to 1.0, got {:.6}",
        h,
        apply_adaptive_c1_shoulder(h, h)
    );
    // Extreme +4.0 EV overexposure genuinely clips to 1.0 (headroom capped at 2.0)
    let extreme_ev = EditSettings {
        exposure: 4.0,
        process_version: 2,
        ..Default::default()
    };
    let (er, eg, eb) = apply_edits_to_rgb(0.85, 0.85, 0.85, &extreme_ev);
    assert!(
        er >= 0.999 && eg >= 0.999 && eb >= 0.999,
        "Extreme +4.0 EV on 0.85 must genuinely clip to 1.0 with H capped at 2.0, got ({:.4},{:.4},{:.4})",
        er,
        eg,
        eb
    );

    // 4. AC-D2.4: Black-point anchoring at L = 0 under Shadows = +80
    let lift_shadows = EditSettings {
        shadows: 80.0,
        process_version: 2,
        ..Default::default()
    };
    let (br, bg, bb) = apply_edits_to_rgb(0.0, 0.0, 0.0, &lift_shadows);
    assert_eq!(
        (br, bg, bb),
        (0.0, 0.0, 0.0),
        "Pure black (0,0,0) must remain black-anchored under Shadows +80"
    );
    let (mr, _, _) = apply_edits_to_rgb(0.18, 0.18, 0.18, &lift_shadows);
    assert!(
        mr > 0.23,
        "Dark shadow (0.18) must still lift cleanly under Shadows +80, got {:.4}",
        mr
    );

    // 5. AC-D2.4: Chromatic convergence reduces bright highlight chroma skew toward white
    let blown_warm = EditSettings {
        exposure: 2.5,
        process_version: 2,
        ..Default::default()
    };
    let (cr, cg, cb) = apply_edits_to_rgb(0.95, 0.60, 0.25, &blown_warm);
    let in_chroma = 0.95 - 0.25;
    let out_chroma = cr.max(cg.max(cb)) - cr.min(cg.min(cb));
    assert!(
        out_chroma < in_chroma * 0.5,
        "Blown highlight chroma ({:.4}) must converge smoothly toward white vs input ({:.4})",
        out_chroma,
        in_chroma
    );
}

#[test]
fn test_deepening_d8_ac_d8_1_color_range_mask_spec_parity_and_rgb16() {
    let sky_mask = MaskLayer {
        id: "d8-sky".to_string(),
        name: "Sky Color Range".to_string(),
        mask_type: MaskType::ColorRange,
        enabled: true,
        inverted: false,
        color_hue: 210.0,
        color_sat_min: 0.15,
        color_range: 30.0,
        color_feather: 40.0,
        adjustments: MaskAdjustments {
            exposure: -2.0,
            ..Default::default()
        },
        ..Default::default()
    };

    // 1. Exact Spec Section 3.1 alpha checkpoints:
    // Sky blue (0.20, 0.55, 0.90) has H = 210°, S = 0.7778 -> hue_dist = 0 -> alpha = 1.0
    let a_blue = evaluate_mask_alpha(&sky_mask, 0.5, 0.5, 0.20, 0.55, 0.90);
    assert!(
        (a_blue - 1.0).abs() < 1e-5,
        "Exact target hue (210°) with high saturation must yield alpha=1.0, got {}",
        a_blue
    );

    // Warm orange (0.90, 0.35, 0.15) has H = 16°, hue_dist = 166° -> alpha = 0.0
    let a_orange = evaluate_mask_alpha(&sky_mask, 0.5, 0.5, 0.90, 0.35, 0.15);
    assert!(
        a_orange < 1e-5,
        "Warm orange (16°) must be rejected by 210° sky mask, got {}",
        a_orange
    );

    // Neutral gray (0.55, 0.55, 0.55) has S = 0.0 -> rejected by colorSatMin = 0.15
    let a_gray = evaluate_mask_alpha(&sky_mask, 0.5, 0.5, 0.55, 0.55, 0.55);
    assert!(
        a_gray < 1e-5,
        "Neutral gray must be rejected by saturation gate, got {}",
        a_gray
    );

    // Feathered midpoint: H = 240° (pure blue 0.20, 0.20, 0.90) has hue_dist = 30.0 == half_w.
    // With half_w = 30, f_deg = 12, smoothstep(24, 36, 30) == 0.5 -> hue_alpha = 0.5, sat_alpha = 1.0.
    let a_edge = evaluate_mask_alpha(&sky_mask, 0.5, 0.5, 0.20, 0.20, 0.90);
    assert!(
        (a_edge - 0.5).abs() < 1e-4,
        "Feathered midpoint hue_dist == colorRange (30°) must yield alpha=0.5, got {}",
        a_edge
    );

    // Circular wrap-around across 0°/360°: colorHue = 5°, pixel H = 355° -> hue_dist = 10° < inner (24°) -> alpha = 1.0
    let red_wrap_mask = MaskLayer {
        color_hue: 5.0,
        ..sky_mask.clone()
    };
    // R = 0.90, G = 0.10, B = 0.233333 -> H = ( (0.10 - 0.233333)/0.80 + 6 ) * 60 = 350° (hue_dist = 15° < 24°)
    let a_wrap = evaluate_mask_alpha(&red_wrap_mask, 0.5, 0.5, 0.90, 0.10, 0.233_333);
    assert!(
        (a_wrap - 1.0).abs() < 1e-5,
        "Circular hue distance across 0°/360° (H=350° vs target=5°) must yield alpha=1.0, got {}",
        a_wrap
    );

    // Inverted mask flips alpha cleanly
    let inv_mask = MaskLayer {
        inverted: true,
        ..sky_mask.clone()
    };
    assert!((evaluate_mask_alpha(&inv_mask, 0.5, 0.5, 0.20, 0.55, 0.90) - 0.0).abs() < 1e-5);
    assert!((evaluate_mask_alpha(&inv_mask, 0.5, 0.5, 0.90, 0.35, 0.15) - 1.0).abs() < 1e-5);
    assert!((evaluate_mask_alpha(&inv_mask, 0.5, 0.5, 0.55, 0.55, 0.55) - 1.0).abs() < 1e-5);

    // 2. Float GoldenVector evaluation, 8-bit image pipeline, and 16-bit HDR pipeline agree within <= 2/255
    let edits = EditSettings {
        masks: vec![sky_mask],
        ..Default::default()
    };
    let tol = 2.0 / 255.0;
    for rgb in [
        [0.20_f32, 0.55, 0.90],
        [0.20, 0.20, 0.90],
        [0.90, 0.35, 0.15],
        [0.55, 0.55, 0.55],
    ] {
        let gv = GoldenVector {
            id: "d8-color-range-check".to_string(),
            input_rgb: rgb,
            edits: edits.clone(),
            uv: Some([0.5, 0.5]),
            pixel_coords: None,
            expected_rgb: [0.0, 0.0, 0.0],
        };
        let float_out = eval_golden_vector_float(&gv);

        let px8 = Rgb([
            (rgb[0] * 255.0).round() as u8,
            (rgb[1] * 255.0).round() as u8,
            (rgb[2] * 255.0).round() as u8,
        ]);
        let img8 = apply_edits_to_image_owned(
            DynamicImage::ImageRgb8(RgbImage::from_pixel(1, 1, px8)),
            &edits,
        )
        .into_rgb8();
        let out8 = img8.get_pixel(0, 0).0;

        let px16 = [
            (rgb[0] * 65_535.0).round() as u16,
            (rgb[1] * 65_535.0).round() as u16,
            (rgb[2] * 65_535.0).round() as u16,
        ];
        let out16 = apply_edits_to_rgb16(&px16, 1, 1, &edits);

        for c in 0..3 {
            let v8 = out8[c] as f32 / 255.0;
            let v16 = out16[c] as f32 / 65_535.0;
            assert!(
                (v8 - float_out[c]).abs() <= tol,
                "8-bit ColorRange mismatch ch {}: float={:.5}, u8={:.5}",
                c,
                float_out[c],
                v8
            );
            assert!(
                (v16 - float_out[c]).abs() <= tol,
                "16-bit HDR ColorRange mismatch ch {}: float={:.5}, u16={:.5}",
                c,
                float_out[c],
                v16
            );
        }
    }
}

#[test]
fn test_deepening_d9_ac_d9_1_perspective_keystone_parity_and_rgb16() {
    use image::ImageBuffer;

    // 1. Exact closed-form auto-inscribed corner safety & spec formula checks
    //    at (-100, 0), (-80, +60), and (+100, -100) across all 4 unit-square corners.
    for (pv, ph) in [(-100.0_f64, 0.0_f64), (-80.0, 60.0), (100.0, -100.0)] {
        let kv = (pv / 100.0) * 0.45;
        let kh = (ph / 100.0) * 0.45;
        let s = 1.0 / (1.0 + 0.5 * (kv.abs() + kh.abs()));
        for (u, v) in [(0.0, 0.0), (1.0, 0.0), (0.0, 1.0), (1.0, 1.0), (0.5, 0.5)] {
            let px = (u - 0.5) * s;
            let py = (v - 0.5) * s;
            let denom = 1.0 + kv * py + kh * px;
            assert!(denom >= s - 1e-12, "denom must stay strictly positive");
            let exp_u = px / denom + 0.5;
            let exp_v = py / denom + 0.5;
            assert!(
                (-1e-12..=1.0 + 1e-12).contains(&exp_u) && (-1e-12..=1.0 + 1e-12).contains(&exp_v),
                "Auto-inscribed perspective UV must stay inside [0, 1]^2 without black wedges"
            );
            let (got_u, got_v) = warp_perspective_uv(u, v, pv, ph);
            assert!(
                (got_u - exp_u.clamp(0.0, 1.0)).abs() < 1e-12
                    && (got_v - exp_v.clamp(0.0, 1.0)).abs() < 1e-12
            );
        }
    }

    // 2. Verify golden vector float eval + 8-bit image pipeline + 16-bit HDR pipeline agree
    //    within <= 2/255 under perspective (-80, +60) combined with exposure & vignette.
    let edits = EditSettings {
        perspective_vertical: -80.0,
        perspective_horizontal: 60.0,
        exposure: 0.4,
        vignette: -30.0,
        process_version: 2,
        ..Default::default()
    };
    let tol = 2.0 / 255.0;
    let rgb = [0.65_f32, 0.55, 0.45];
    let gv = GoldenVector {
        id: "d9-perspective-parity-check".to_string(),
        input_rgb: rgb,
        edits: edits.clone(),
        uv: Some([0.5, 0.5]),
        pixel_coords: None,
        expected_rgb: [0.0, 0.0, 0.0],
    };
    let float_out = eval_golden_vector_float(&gv);

    let (w, h) = (65_u32, 65_u32);
    let px8 = Rgb([
        (rgb[0] * 255.0).round() as u8,
        (rgb[1] * 255.0).round() as u8,
        (rgb[2] * 255.0).round() as u8,
    ]);
    let img8 = apply_edits_to_image_owned(
        DynamicImage::ImageRgb8(RgbImage::from_pixel(w, h, px8)),
        &edits,
    )
    .into_rgb8();
    let out8 = img8.get_pixel(32, 32).0;

    let mut raw16 = Vec::with_capacity((w * h * 3) as usize);
    let r16 = (rgb[0] * 65_535.0).round() as u16;
    let g16 = (rgb[1] * 65_535.0).round() as u16;
    let b16 = (rgb[2] * 65_535.0).round() as u16;
    for _ in 0..(w * h) {
        raw16.push(r16);
        raw16.push(g16);
        raw16.push(b16);
    }
    let out16_direct = apply_edits_to_rgb16(&raw16, w, h, &edits);
    let buf16 = ImageBuffer::<Rgb<u16>, Vec<u16>>::from_raw(w, h, raw16).unwrap();
    let (out16_dyn, _, _) =
        apply_edits_to_dynamic_image_u16(DynamicImage::ImageRgb16(buf16), &edits);
    assert_eq!(out16_direct, out16_dyn);

    let center_idx = ((32 * w + 32) * 3) as usize;
    for c in 0..3 {
        let v8 = out8[c] as f32 / 255.0;
        let v16 = out16_dyn[center_idx + c] as f32 / 65_535.0;
        assert!(
            (v8 - float_out[c]).abs() <= tol,
            "8-bit perspective parity mismatch ch {}: float={:.5}, u8={:.5}",
            c,
            float_out[c],
            v8
        );
        assert!(
            (v16 - float_out[c]).abs() <= tol,
            "16-bit HDR perspective parity mismatch ch {}: float={:.5}, u16={:.5}",
            c,
            float_out[c],
            v16
        );
    }

    // 3. Gradient 8-bit vs 16-bit warp parity across the entire 65x65 frame (max delta <= 2/255)
    let mut grad8 = RgbImage::new(w, h);
    let mut grad16 = Vec::with_capacity((w * h * 3) as usize);
    for y in 0..h {
        for x in 0..w {
            let r = (x as f32 / (w - 1) as f32).clamp(0.0, 1.0);
            let g = (y as f32 / (h - 1) as f32).clamp(0.0, 1.0);
            let b = 0.5_f32;
            grad8.put_pixel(
                x,
                y,
                Rgb([
                    (r * 255.0).round() as u8,
                    (g * 255.0).round() as u8,
                    (b * 255.0).round() as u8,
                ]),
            );
            grad16.push((r * 65_535.0).round() as u16);
            grad16.push((g * 65_535.0).round() as u16);
            grad16.push((b * 65_535.0).round() as u16);
        }
    }
    let warp_only = EditSettings {
        perspective_vertical: -80.0,
        perspective_horizontal: 60.0,
        ..Default::default()
    };
    let warped8 =
        apply_edits_to_image_owned(DynamicImage::ImageRgb8(grad8), &warp_only).into_rgb8();
    let warped16 = apply_edits_to_rgb16(&grad16, w, h, &warp_only);
    for y in 0..h {
        for x in 0..w {
            let p8 = warped8.get_pixel(x, y).0;
            let idx = ((y * w + x) * 3) as usize;
            for c in 0..3 {
                let d = ((p8[c] as f32 / 255.0) - (warped16[idx + c] as f32 / 65_535.0)).abs();
                assert!(
                    d <= tol,
                    "8-bit vs 16-bit perspective gradient mismatch at ({},{}) ch {}: delta {:.5}",
                    x,
                    y,
                    c,
                    d
                );
            }
        }
    }
}

#[test]
fn test_deepening_d10_ac_d10_1_3way_color_grading_identity_and_hdr16_parity() {
    use image::ImageBuffer;

    // 1. Legacy Sprint 1-D9 EditSettings JSON without 3-Way fields must deserialize with
    //    split_blending == 50.0 and the 5 other 3-Way fields == 0.0.
    let legacy_json = r#"{
        "splitHighlightHue": 42.0,
        "splitHighlightSat": 60.0,
        "splitShadowHue": 220.0,
        "splitShadowSat": 55.0,
        "splitBalance": -20.0
    }"#;
    let parsed_legacy: EditSettings = serde_json::from_str(legacy_json).unwrap();
    assert_eq!(parsed_legacy.split_blending, 50.0);
    assert_eq!(parsed_legacy.split_midtone_hue, 0.0);
    assert_eq!(parsed_legacy.split_midtone_sat, 0.0);
    assert_eq!(parsed_legacy.split_shadow_lum, 0.0);
    assert_eq!(parsed_legacy.split_midtone_lum, 0.0);
    assert_eq!(parsed_legacy.split_highlight_lum, 0.0);

    // 2. Exact identity with legacy Sprint 4 Split Toning formula when midtoneSat=0, lum=0, blending=50.
    let smoothstep = |e0: f32, e1: f32, x: f32| -> f32 {
        let denom = e1 - e0;
        if denom.abs() < 1e-6 {
            return if x >= e1 { 1.0 } else { 0.0 };
        }
        let t = ((x - e0) / denom).clamp(0.0, 1.0);
        t * t * (3.0 - 2.0 * t)
    };
    let mix = |a: f32, b: f32, t: f32| a + (b - a) * t;
    for bal in [-100.0_f64, -35.0, 0.0, 45.0, 100.0] {
        let e = EditSettings {
            process_version: 1,
            split_shadow_hue: 220.0,
            split_shadow_sat: 70.0,
            split_highlight_hue: 40.0,
            split_highlight_sat: 65.0,
            split_balance: bal,
            split_blending: 50.0,
            ..Default::default()
        };
        let s_rgb = hsl_to_rgb(220.0, 1.0, 0.5);
        let h_rgb = hsl_to_rgb(40.0, 1.0, 0.5);
        let pivot = (0.5 - (bal as f32 / 100.0) * 0.35).clamp(0.15, 0.85);
        for lum_step in [0.0_f32, 0.15, 0.35, 0.50, 0.70, 0.90, 1.0] {
            let (r0, g0, b0) = (lum_step, lum_step * 0.85, (lum_step * 1.1).min(1.0));
            let lum = 0.2126 * r0 + 0.7152 * g0 + 0.0722 * b0;
            let sw = smoothstep(pivot + 0.25, (pivot - 0.25).max(0.0), lum);
            let hw = 1.0 - sw;
            let sm = 0.70 * 0.45 * sw;
            let mut lr = mix(r0, r0 * (0.65 + 0.70 * s_rgb.0), sm);
            let mut lg = mix(g0, g0 * (0.65 + 0.70 * s_rgb.1), sm);
            let mut lb = mix(b0, b0 * (0.65 + 0.70 * s_rgb.2), sm);
            let hm = 0.65 * 0.45 * hw;
            lr = mix(lr, mix(lr, h_rgb.0, 0.45), hm).clamp(0.0, 1.0);
            lg = mix(lg, mix(lg, h_rgb.1, 0.45), hm).clamp(0.0, 1.0);
            lb = mix(lb, mix(lb, h_rgb.2, 0.45), hm).clamp(0.0, 1.0);

            let (nr, ng, nb) = apply_color_grading_3way(r0, g0, b0, &e);
            assert_eq!((nr, ng, nb), apply_split_toning(r0, g0, b0, &e));
            assert!(
                (nr - lr).abs() < 1e-5 && (ng - lg).abs() < 1e-5 && (nb - lb).abs() < 1e-5,
                "Legacy Split Toning identity drift at bal={}, lum={}: got ({:.6},{:.6},{:.6}) vs ({:.6},{:.6},{:.6})",
                bal,
                lum_step,
                nr,
                ng,
                nb,
                lr,
                lg,
                lb
            );
        }
    }

    // 3. Midtone tint peaks at mid-gray and vanishes at pure black/white; Blending & Luminance work.
    let mid_edits = EditSettings {
        split_midtone_hue: 120.0,
        split_midtone_sat: 80.0,
        ..Default::default()
    };
    assert_eq!(
        apply_color_grading_3way(0.0, 0.0, 0.0, &mid_edits),
        (0.0, 0.0, 0.0)
    );
    assert_eq!(
        apply_color_grading_3way(1.0, 1.0, 1.0, &mid_edits),
        (1.0, 1.0, 1.0)
    );
    let (mr, mg, mb) = apply_color_grading_3way(0.5, 0.5, 0.5, &mid_edits);
    assert!(
        mg > 0.56 && mr < 0.44 && mb < 0.44,
        "Midtone green tint must boost G and lower R/B on mid-gray, got ({:.4},{:.4},{:.4})",
        mr,
        mg,
        mb
    );

    // 4. Float vs 8-bit full pipeline vs 16-bit HDR pipeline parity (<= 2/255) across 4 D10 presets.
    let cases = [
        (
            "midtone-green",
            [0.50_f32, 0.50, 0.50],
            EditSettings {
                split_midtone_hue: 120.0,
                split_midtone_sat: 80.0,
                split_blending: 50.0,
                ..Default::default()
            },
        ),
        (
            "blending-0-sharp",
            [0.38_f32, 0.38, 0.38],
            EditSettings {
                split_shadow_hue: 220.0,
                split_shadow_sat: 80.0,
                split_midtone_hue: 120.0,
                split_midtone_sat: 80.0,
                split_highlight_hue: 40.0,
                split_highlight_sat: 80.0,
                split_blending: 0.0,
                ..Default::default()
            },
        ),
        (
            "blending-100-wide",
            [0.38_f32, 0.38, 0.38],
            EditSettings {
                split_shadow_hue: 220.0,
                split_shadow_sat: 80.0,
                split_midtone_hue: 120.0,
                split_midtone_sat: 80.0,
                split_highlight_hue: 40.0,
                split_highlight_sat: 80.0,
                split_blending: 100.0,
                ..Default::default()
            },
        ),
        (
            "per-zone-luminance",
            [0.78_f32, 0.72, 0.68],
            EditSettings {
                split_shadow_lum: -60.0,
                split_midtone_lum: 35.0,
                split_highlight_lum: 80.0,
                split_blending: 65.0,
                ..Default::default()
            },
        ),
    ];

    let tol = 2.0 / 255.0;
    for (name, rgb, edits) in cases {
        let gv = GoldenVector {
            id: name.to_string(),
            input_rgb: rgb,
            edits: edits.clone(),
            uv: None,
            pixel_coords: None,
            expected_rgb: [0.0, 0.0, 0.0],
        };
        let float_out = eval_golden_vector_float(&gv);

        let px8 = Rgb([
            (rgb[0] * 255.0).round() as u8,
            (rgb[1] * 255.0).round() as u8,
            (rgb[2] * 255.0).round() as u8,
        ]);
        let img8 = apply_edits_to_image_owned(
            DynamicImage::ImageRgb8(RgbImage::from_pixel(4, 4, px8)),
            &edits,
        )
        .into_rgb8();
        let out8 = img8.get_pixel(2, 2).0;

        let raw16: Vec<u16> = (0..16)
            .flat_map(|_| {
                [
                    (rgb[0] * 65_535.0).round() as u16,
                    (rgb[1] * 65_535.0).round() as u16,
                    (rgb[2] * 65_535.0).round() as u16,
                ]
            })
            .collect();
        let out16_direct = apply_edits_to_rgb16(&raw16, 4, 4, &edits);
        let buf16 = ImageBuffer::<Rgb<u16>, Vec<u16>>::from_raw(4, 4, raw16).unwrap();
        let (out16_dyn, _, _) =
            apply_edits_to_dynamic_image_u16(DynamicImage::ImageRgb16(buf16), &edits);
        assert_eq!(out16_direct, out16_dyn);

        for c in 0..3 {
            let v8 = out8[c] as f32 / 255.0;
            let v16 = out16_dyn[c] as f32 / 65_535.0;
            assert!(
                (v8 - float_out[c]).abs() <= tol,
                "3-Way '{}' 8-bit mismatch ch {}: float={:.5}, u8={:.5}",
                name,
                c,
                float_out[c],
                v8
            );
            assert!(
                (v16 - float_out[c]).abs() <= tol,
                "3-Way '{}' 16-bit HDR mismatch ch {}: float={:.5}, u16={:.5}",
                name,
                c,
                float_out[c],
                v16
            );
        }
    }
}

#[test]
fn test_deepening_d10_ac_d10_4_8point_directional_spot_heal_reduces_rim_error() {
    // Synthetic 128x128 angled linear gradient on the right half (target) healed from a
    // uniform mid-gray source on the left half — tests directional rim adaptation cleanly.
    let (w, h) = (128usize, 128usize);
    let mut base = vec![0u8; w * h * 3];
    for y in 0..h {
        for x in 0..w {
            let u = (x as f32 + 0.5) / (w as f32);
            let v = (y as f32 + 0.5) / (h as f32);
            let val = if u < 0.45 {
                0.50_f32
            } else {
                (0.50 + 0.85 * ((u - 0.72) * 0.866 + (v - 0.52) * 0.50)).clamp(0.0, 1.0)
            };
            let px = (val * 255.0).round() as u8;
            let i = (y * w + x) * 3;
            base[i] = px;
            base[i + 1] = px;
            base[i + 2] = px;
        }
    }

    let (tx, ty) = (0.72_f32, 0.52_f32);
    let (sx, sy) = (0.22_f32, 0.52_f32);
    let radius = 0.14_f32;
    let spot = SpotRemoval {
        id: "d10-heal-grad".to_string(),
        mode: SpotMode::Heal,
        target_x: tx as f64,
        target_y: ty as f64,
        source_x: sx as f64,
        source_y: sy as f64,
        radius: radius as f64,
        feather: 0.0,
        opacity: 100.0,
        ..Default::default()
    };

    let mut healed_8pt = base.clone();
    apply_spots_in_place(&mut healed_8pt, w, h, 3, &[spot]);

    // Legacy 4-tap constant offset reference on the same image
    let sample_gray = |buf: &[u8], u: f32, v: f32| -> f32 {
        let px = ((u * w as f32 - 0.5).round().clamp(0.0, (w - 1) as f32)) as usize;
        let py = ((v * h as f32 - 0.5).round().clamp(0.0, (h - 1) as f32)) as usize;
        buf[(py * w + px) * 3] as f32 / 255.0
    };
    let mut tm = 0.0_f32;
    let mut sm = 0.0_f32;
    for (du, dv) in [(radius, 0.0), (-radius, 0.0), (0.0, radius), (0.0, -radius)] {
        tm += sample_gray(&base, tx + du, ty + dv) * 0.25;
        sm += sample_gray(&base, sx + du, sy + dv) * 0.25;
    }
    let flat_delta = (tm - sm) * 0.75;

    let mut mse_4tap = 0.0_f64;
    let mut mse_8pt = 0.0_f64;
    let mut mae_4tap = 0.0_f64;
    let mut mae_8pt = 0.0_f64;
    let mut rim_count = 0usize;

    for y in 0..h {
        for x in 0..w {
            let u = (x as f32 + 0.5) / (w as f32);
            let v = (y as f32 + 0.5) / (h as f32);
            let dist = (u - tx).hypot(v - ty);
            if dist >= radius * 0.85 && dist < radius {
                let idx = (y * w + x) * 3;
                let truth = base[idx] as f64 / 255.0;
                let p8 = healed_8pt[idx] as f64 / 255.0;
                let src = sample_gray(&base, sx + (u - tx), sy + (v - ty)) as f64;
                let p4 = (src + flat_delta as f64).clamp(0.0, 1.0);
                let d4 = (p4 - truth).abs();
                let d8 = (p8 - truth).abs();
                mae_4tap += d4;
                mae_8pt += d8;
                mse_4tap += d4 * d4;
                mse_8pt += d8 * d8;
                rim_count += 1;
            }
        }
    }

    assert!(
        rim_count > 100,
        "Expected >100 rim pixels, got {}",
        rim_count
    );
    let mse_reduction = 1.0 - (mse_8pt / mse_4tap);
    let mae_reduction = 1.0 - (mae_8pt / mae_4tap);
    assert!(
        mse_reduction >= 0.40,
        "8-point directional Spot Heal must reduce rim-boundary squared error by >= 40% vs 4-tap flat offset, got {:.2}%",
        mse_reduction * 100.0
    );
    assert!(
        mae_reduction >= 0.30,
        "8-point directional Spot Heal must reduce rim-boundary MAE by >= 30% vs 4-tap flat offset, got {:.2}%",
        mae_reduction * 100.0
    );
}

#[test]
fn test_d11_texture_brush_defringe_three_way_parity() {
    let tol = 2.0 / 255.0;

    // 1. Capsule-SDF Brush Mask: GoldenVector float vs 8-bit vs 16-bit HDR parity
    let brush_mask = MaskLayer {
        id: "d11-brush-parity".to_string(),
        name: "Brush Parity".to_string(),
        mask_type: MaskType::Brush,
        enabled: true,
        inverted: false,
        brush_strokes: vec![
            BrushStrokeSegment {
                x0: 0.25,
                y0: 0.50,
                x1: 0.75,
                y1: 0.50,
                radius: 0.10,
                feather: 30.0,
                flow: 90.0,
                erase: false,
            },
            BrushStrokeSegment {
                x0: 0.50,
                y0: 0.50,
                x1: 0.50,
                y1: 0.50,
                radius: 0.07,
                feather: 20.0,
                flow: 100.0,
                erase: true,
            },
        ],
        adjustments: MaskAdjustments {
            exposure: -1.8,
            temperature: 20.0,
            ..Default::default()
        },
        ..Default::default()
    };
    let brush_edits = EditSettings {
        masks: vec![brush_mask],
        ..Default::default()
    };
    let input_rgb = [0.60_f32, 0.52, 0.44];
    let in_px = Rgb([
        (input_rgb[0] * 255.0).round() as u8,
        (input_rgb[1] * 255.0).round() as u8,
        (input_rgb[2] * 255.0).round() as u8,
    ]);
    let w = 201usize;
    let h = 201usize;
    let img8 = apply_edits_to_image_owned(
        DynamicImage::ImageRgb8(RgbImage::from_pixel(w as u32, h as u32, in_px)),
        &brush_edits,
    )
    .into_rgb8();
    let mut raw16 = Vec::with_capacity(w * h * 3);
    for _ in 0..(w * h) {
        raw16.push((input_rgb[0] * 65_535.0).round() as u16);
        raw16.push((input_rgb[1] * 65_535.0).round() as u16);
        raw16.push((input_rgb[2] * 65_535.0).round() as u16);
    }
    let out16 = apply_edits_to_rgb16(&raw16, w as u32, h as u32, &brush_edits);

    for uv in [[0.30_f32, 0.50], [0.50, 0.50], [0.70, 0.50], [0.50, 0.15]] {
        let gv = GoldenVector {
            id: "d11-brush-check".to_string(),
            input_rgb,
            edits: brush_edits.clone(),
            uv: Some(uv),
            pixel_coords: None,
            expected_rgb: [0.0; 3],
        };
        let float_rgb = eval_golden_vector_float(&gv);
        let sx = ((uv[0] * w as f32) - 0.5)
            .round()
            .clamp(0.0, (w - 1) as f32) as usize;
        let sy = ((uv[1] * h as f32) - 0.5)
            .round()
            .clamp(0.0, (h - 1) as f32) as usize;
        let px8 = img8.get_pixel(sx as u32, sy as u32).0;
        let idx16 = (sy * w + sx) * 3;
        for c in 0..3 {
            let v8 = px8[c] as f32 / 255.0;
            let v16 = out16[idx16 + c] as f32 / 65_535.0;
            assert!(
                (float_rgb[c] - v8).abs() <= tol,
                "Brush mask float vs 8-bit mismatch at uv={:?} ch={}: {:.5} vs {:.5}",
                uv,
                c,
                float_rgb[c],
                v8
            );
            assert!(
                (float_rgb[c] - v16).abs() <= tol,
                "Brush mask float vs 16-bit mismatch at uv={:?} ch={}: {:.5} vs {:.5}",
                uv,
                c,
                float_rgb[c],
                v16
            );
        }
    }

    // 2. Process v2 flat-patch Defringe GoldenVector parity (edge_contrast = 0.0 preserves purple)
    let flat_defringe_vec = GoldenVector {
        id: "d11-defringe-v2-flat".to_string(),
        input_rgb: [0.85, 0.20, 0.85],
        edits: EditSettings {
            process_version: 2,
            lens_defringe: 100.0,
            ..Default::default()
        },
        uv: Some([0.5, 0.5]),
        pixel_coords: None,
        expected_rgb: [0.85, 0.20, 0.85],
    };
    let flat_res = eval_golden_vector_float(&flat_defringe_vec);
    for (actual, expected) in flat_res.iter().zip(flat_defringe_vec.expected_rgb.iter()) {
        assert!((actual - expected).abs() <= 1e-6);
    }

    // 3. Band-Pass Texture single-pixel formula & 8-bit vs 16-bit HDR parity
    let (tr, tg, tb) = apply_texture_px(
        0.50,
        0.50,
        0.50,
        (0.56, 0.56, 0.56),
        (0.50, 0.50, 0.50),
        80.0,
    );
    let expected_edge_stop = (-(0.06_f32 / 0.22).powi(2)).exp();
    let expected_val = (0.50 + 0.06 * 0.80 * 1.45 * expected_edge_stop).clamp(0.0, 1.0);
    assert!((tr - expected_val).abs() <= 1e-5);
    assert!((tg - expected_val).abs() <= 1e-5);
    assert!((tb - expected_val).abs() <= 1e-5);

    let (tw, th) = (48usize, 48usize);
    let mut t_img8 = RgbImage::new(tw as u32, th as u32);
    let mut t_raw16 = vec![0u16; tw * th * 3];
    for y in 0..th {
        for x in 0..tw {
            let v = if (x / 2 + y / 2) % 2 == 0 {
                0.57_f32
            } else {
                0.43_f32
            };
            let u8v = (v * 255.0).round() as u8;
            let u16v = (v * 65_535.0).round() as u16;
            t_img8.put_pixel(x as u32, y as u32, Rgb([u8v, u8v, u8v]));
            let idx = (y * tw + x) * 3;
            t_raw16[idx] = u16v;
            t_raw16[idx + 1] = u16v;
            t_raw16[idx + 2] = u16v;
        }
    }
    let tex_edits = EditSettings {
        texture: 80.0,
        ..Default::default()
    };
    let t_out8 =
        apply_edits_to_image_owned(DynamicImage::ImageRgb8(t_img8), &tex_edits).into_rgb8();
    let t_out16 = apply_edits_to_rgb16(&t_raw16, tw as u32, th as u32, &tex_edits);
    for y in 4..(th - 4) {
        for x in 4..(tw - 4) {
            let v8 = t_out8.get_pixel(x as u32, y as u32).0[0] as f32 / 255.0;
            let v16 = t_out16[(y * tw + x) * 3] as f32 / 65_535.0;
            assert!(
                (v8 - v16).abs() <= tol,
                "Texture 8-bit vs 16-bit parity mismatch at ({},{}): {:.5} vs {:.5}",
                x,
                y,
                v8,
                v16
            );
        }
    }
}

#[test]
fn test_d12_spatial_dcp_dehaze_float_8bit_hdr16_and_v1_legacy_parity() {
    let tol = 2.0 / 255.0;

    // 1. Radius helper matches clamp(round(0.004 * max(w, h)), 2, 10)
    assert_eq!(dcp_dehaze_radius_px(1, 1), 2);
    assert_eq!(dcp_dehaze_radius_px(1000, 1000), 4);
    assert_eq!(dcp_dehaze_radius_px(6000, 4000), 10);

    // 2. Uniform patch: single-pixel apply_edits_to_rgb (v2) == apply_dcp_dehaze_px == 8-bit == 16-bit HDR
    for &(in_rgb, dh) in &[
        ([0.55_f32, 0.58, 0.62], 80.0_f64),
        ([0.62_f32, 0.65, 0.70], 50.0_f64),
        ([0.25_f32, 0.30, 0.35], -60.0_f64),
        ([0.45_f32, 0.52, 0.60], -35.0_f64),
    ] {
        let edits = EditSettings {
            process_version: 2,
            dehaze: dh,
            ..Default::default()
        };
        let (fr, fg, fb) = apply_edits_to_rgb(in_rgb[0], in_rgb[1], in_rgb[2], &edits);
        let j_dark = in_rgb[0].min(in_rgb[1]).min(in_rgb[2]);
        let (pr, pg, pb) = apply_dcp_dehaze_px(in_rgb[0], in_rgb[1], in_rgb[2], j_dark, dh as f32);
        assert!((fr - pr).abs() <= 1e-6 && (fg - pg).abs() <= 1e-6 && (fb - pb).abs() <= 1e-6);

        let px8 = Rgb([
            (in_rgb[0] * 255.0).round() as u8,
            (in_rgb[1] * 255.0).round() as u8,
            (in_rgb[2] * 255.0).round() as u8,
        ]);
        let out8 = apply_edits_to_image_owned(
            DynamicImage::ImageRgb8(RgbImage::from_pixel(16, 16, px8)),
            &edits,
        )
        .into_rgb8();
        let p8 = out8.get_pixel(8, 8).0;

        let raw16: Vec<u16> = (0..(16 * 16))
            .flat_map(|_| {
                [
                    (in_rgb[0] * 65_535.0).round() as u16,
                    (in_rgb[1] * 65_535.0).round() as u16,
                    (in_rgb[2] * 65_535.0).round() as u16,
                ]
            })
            .collect();
        let out16 = apply_edits_to_rgb16(&raw16, 16, 16, &edits);
        let idx = (8 * 16 + 8) * 3;
        for (c, expected) in [fr, fg, fb].iter().enumerate() {
            let v8 = p8[c] as f32 / 255.0;
            let v16 = out16[idx + c] as f32 / 65_535.0;
            assert!(
                (v8 - expected).abs() <= tol && (v16 - expected).abs() <= tol,
                "DCP dehaze={} ch={} parity mismatch: ref={:.5}, u8={:.5}, u16={:.5}",
                dh,
                c,
                expected,
                v8,
                v16
            );
        }
    }

    // 3. Process v1 legacy dehaze stays bit-exact with apply_dehaze (untouched by DCP)
    let v1_edits = EditSettings {
        process_version: 1,
        dehaze: 80.0,
        ..Default::default()
    };
    let (lr, lg, lb) = apply_dehaze(0.42, 0.50, 0.58, 80.0);
    let (ar, ag, ab) = apply_edits_to_rgb(0.42, 0.50, 0.58, &v1_edits);
    assert!((ar - lr).abs() <= 1e-6 && (ag - lg).abs() <= 1e-6 && (ab - lb).abs() <= 1e-6);
}

#[test]
fn test_d13_bw_mix_and_mask_intersection_parity() {
    let tol = 2.0 / 255.0;

    // 1. 8-Channel B&W Mixer closed-form parity: float == 8-bit == 16-bit HDR (<= 2/255)
    let bw_cases: &[([f32; 3], EditSettings)] = &[
        // Neutral gray invariance under extreme channel weights
        (
            [0.50, 0.50, 0.50],
            EditSettings {
                bw_enabled: true,
                bw_mix: BwMixAdjustments {
                    red: 90.0,
                    blue: -100.0,
                    green: 75.0,
                    ..Default::default()
                },
                ..Default::default()
            },
        ),
        // Ansel Adams dark blue sky
        (
            [0.15, 0.40, 0.88],
            EditSettings {
                bw_enabled: true,
                bw_mix: BwMixAdjustments {
                    blue: -80.0,
                    aqua: -40.0,
                    ..Default::default()
                },
                ..Default::default()
            },
        ),
        // Warm skin/orange lift + red wrap-around interpolation (H ~345 deg)
        (
            [0.85, 0.20, 0.36],
            EditSettings {
                bw_enabled: true,
                bw_mix: BwMixAdjustments {
                    red: 60.0,
                    magenta: -20.0,
                    ..Default::default()
                },
                ..Default::default()
            },
        ),
        // Selenium split-toned B&W print (Stage D.5 B&W Mix -> Pass 2 3-Way Color Grading)
        (
            [0.20, 0.55, 0.85],
            EditSettings {
                bw_enabled: true,
                bw_mix: BwMixAdjustments {
                    blue: -50.0,
                    ..Default::default()
                },
                split_highlight_hue: 38.0,
                split_highlight_sat: 45.0,
                split_shadow_hue: 220.0,
                split_shadow_sat: 55.0,
                split_midtone_hue: 30.0,
                split_midtone_sat: 20.0,
                ..Default::default()
            },
        ),
    ];

    for (idx, (in_rgb, edits)) in bw_cases.iter().enumerate() {
        let gv = GoldenVector {
            id: format!("d13_bw_{}", idx),
            input_rgb: *in_rgb,
            edits: edits.clone(),
            uv: None,
            pixel_coords: None,
            expected_rgb: [0.0; 3],
        };
        let expected = eval_golden_vector_float(&gv);

        // Verify direct B&W mixer matches apply_edits_to_rgb when only B&W is active
        if !edits.has_split_toning_edits() {
            let (mr, mg, mb) = if edits.process_version >= 2 {
                apply_bw_mix_v2(in_rgb[0], in_rgb[1], in_rgb[2], &edits.bw_mix)
            } else {
                apply_bw_mix(in_rgb[0], in_rgb[1], in_rgb[2], &edits.bw_mix)
            };
            assert!(
                (mr - expected[0]).abs() <= 1e-6
                    && (mg - expected[1]).abs() <= 1e-6
                    && (mb - expected[2]).abs() <= 1e-6
            );
        }

        let px8 = Rgb([
            (in_rgb[0] * 255.0).round() as u8,
            (in_rgb[1] * 255.0).round() as u8,
            (in_rgb[2] * 255.0).round() as u8,
        ]);
        let out8 = apply_edits_to_image_owned(
            DynamicImage::ImageRgb8(RgbImage::from_pixel(4, 4, px8)),
            edits,
        )
        .into_rgb8();
        let p8 = out8.get_pixel(2, 2).0;

        let raw16: Vec<u16> = (0..16)
            .flat_map(|_| {
                [
                    (in_rgb[0] * 65_535.0).round() as u16,
                    (in_rgb[1] * 65_535.0).round() as u16,
                    (in_rgb[2] * 65_535.0).round() as u16,
                ]
            })
            .collect();
        let out16 = apply_edits_to_rgb16(&raw16, 4, 4, edits);
        let base = (2 * 4 + 2) * 3;
        for c in 0..3 {
            let v8 = p8[c] as f32 / 255.0;
            let v16 = out16[base + c] as f32 / 65_535.0;
            assert!(
                (v8 - expected[c]).abs() <= tol && (v16 - expected[c]).abs() <= tol,
                "D13 B&W case {} ch {} parity mismatch: float={:.5}, u8={:.5}, u16={:.5}",
                idx,
                c,
                expected[c],
                v8,
                v16
            );
        }
    }

    // 2. Mask Range Intersection parity: alpha == alpha_primary * alpha_intersect + 8-bit/16-bit parity
    let base_linear = MaskLayer {
        id: "d13-lin".to_string(),
        mask_type: MaskType::Linear,
        start_x: 0.5,
        start_y: 0.1,
        end_x: 0.5,
        end_y: 0.9,
        adjustments: MaskAdjustments {
            exposure: -1.8,
            saturation: 25.0,
            ..Default::default()
        },
        ..Default::default()
    };

    let luma_mask = MaskLayer {
        intersect: MaskIntersectConfig {
            mode: MaskIntersectMode::Luminance,
            luma_min: 0.45,
            luma_max: 0.95,
            feather: 35.0,
            ..Default::default()
        },
        ..base_linear.clone()
    };
    let color_mask = MaskLayer {
        intersect: MaskIntersectConfig {
            mode: MaskIntersectMode::ColorRange,
            color_hue: 210.0,
            color_range: 30.0,
            color_sat_min: 0.15,
            feather: 35.0,
            ..Default::default()
        },
        ..base_linear.clone()
    };

    for &(uv, rgb) in &[
        ([0.5_f32, 0.25], [0.20_f32, 0.50, 0.90]),
        ([0.5_f32, 0.25], [0.12_f32, 0.12, 0.14]),
        ([0.5_f32, 0.50], [0.85_f32, 0.30, 0.20]),
        ([0.5_f32, 0.80], [0.20_f32, 0.50, 0.90]),
    ] {
        let a_pri = evaluate_mask_alpha(&base_linear, uv[0], uv[1], rgb[0], rgb[1], rgb[2]);
        let a_luma = evaluate_luminance_range_alpha(0.45, 0.95, 35.0, rgb[0], rgb[1], rgb[2]);
        let a_col = evaluate_color_range_alpha(210.0, 30.0, 0.15, 35.0, rgb[0], rgb[1], rgb[2]);

        let got_luma = evaluate_mask_alpha(&luma_mask, uv[0], uv[1], rgb[0], rgb[1], rgb[2]);
        let got_col = evaluate_mask_alpha(&color_mask, uv[0], uv[1], rgb[0], rgb[1], rgb[2]);
        assert!((got_luma - (a_pri * a_luma)).abs() <= 1e-6);
        assert!((got_col - (a_pri * a_col)).abs() <= 1e-6);

        // Full 8-bit & 16-bit HDR pipeline parity at UV on 41x41 grid
        for (label, mask) in [("luminance", &luma_mask), ("colorRange", &color_mask)] {
            let edits = EditSettings {
                masks: vec![mask.clone()],
                ..Default::default()
            };
            let gv = GoldenVector {
                id: format!("d13_intersect_{}", label),
                input_rgb: rgb,
                edits: edits.clone(),
                uv: Some(uv),
                pixel_coords: None,
                expected_rgb: [0.0; 3],
            };
            let expected = eval_golden_vector_float(&gv);
            let (w, h) = (41_u32, 41_u32);
            let sx = ((uv[0] * w as f32) - 0.5)
                .round()
                .clamp(0.0, (w - 1) as f32) as u32;
            let sy = ((uv[1] * h as f32) - 0.5)
                .round()
                .clamp(0.0, (h - 1) as f32) as u32;
            let px8 = Rgb([
                (rgb[0] * 255.0).round() as u8,
                (rgb[1] * 255.0).round() as u8,
                (rgb[2] * 255.0).round() as u8,
            ]);
            let out8 = apply_edits_to_image_owned(
                DynamicImage::ImageRgb8(RgbImage::from_pixel(w, h, px8)),
                &edits,
            )
            .into_rgb8();
            let p8 = out8.get_pixel(sx, sy).0;
            let raw16: Vec<u16> = (0..(w * h))
                .flat_map(|_| {
                    [
                        (rgb[0] * 65_535.0).round() as u16,
                        (rgb[1] * 65_535.0).round() as u16,
                        (rgb[2] * 65_535.0).round() as u16,
                    ]
                })
                .collect();
            let out16 = apply_edits_to_rgb16(&raw16, w, h, &edits);
            let idx = (sy as usize * w as usize + sx as usize) * 3;
            for c in 0..3 {
                let v8 = p8[c] as f32 / 255.0;
                let v16 = out16[idx + c] as f32 / 65_535.0;
                assert!(
                    (v8 - expected[c]).abs() <= tol && (v16 - expected[c]).abs() <= tol,
                    "D13 Mask Intersect {} parity mismatch ch {}: float={:.5}, u8={:.5}, u16={:.5}",
                    label,
                    c,
                    expected[c],
                    v8,
                    v16
                );
            }
        }
    }
}

#[test]
fn test_d14_ac1_wide_gamut_color_space_parity() {
    let samples: [[f32; 3]; 6] = [
        [0.0, 0.0, 0.0],
        [1.0, 1.0, 1.0],
        [0.5, 0.5, 0.5],
        [1.0, 0.0, 0.0],
        [0.0, 1.0, 0.0],
        [0.0, 0.0, 1.0],
    ];

    for cs in [
        ExportColorSpace::Srgb,
        ExportColorSpace::DisplayP3,
        ExportColorSpace::AdobeRgb,
    ] {
        // 1. D65 white point invariance <= 1e-5
        let (wr, wg, wb) = convert_srgb_pixel_to_color_space(1.0, 1.0, 1.0, cs);
        assert!(
            (wr - 1.0).abs() <= 1e-5 && (wg - 1.0).abs() <= 1e-5 && (wb - 1.0).abs() <= 1e-5,
            "D65 white drift in {:?}: ({}, {}, {})",
            cs,
            wr,
            wg,
            wb
        );

        // 2. Float vs RGB8 vs RGB16 parity across all canonical color swatches
        for rgb in samples {
            let (er, eg, eb) = convert_srgb_pixel_to_color_space(rgb[0], rgb[1], rgb[2], cs);
            let mut b8 = [
                (rgb[0] * 255.0).round() as u8,
                (rgb[1] * 255.0).round() as u8,
                (rgb[2] * 255.0).round() as u8,
            ];
            let mut b16 = [
                (rgb[0] * 65_535.0).round() as u16,
                (rgb[1] * 65_535.0).round() as u16,
                (rgb[2] * 65_535.0).round() as u16,
            ];
            convert_rgb8_color_space(&mut b8, cs);
            convert_rgb16_color_space(&mut b16, cs);
            let expected = [er, eg, eb];
            for c in 0..3 {
                let v8 = b8[c] as f32 / 255.0;
                let v16 = b16[c] as f32 / 65_535.0;
                assert!(
                    (v8 - expected[c]).abs() <= 2.0 / 255.0,
                    "D14 {:?} RGB8 parity mismatch ch {}: got {:.5}, expected {:.5}",
                    cs,
                    c,
                    v8,
                    expected[c]
                );
                assert!(
                    (v16 - expected[c]).abs() <= 1e-4,
                    "D14 {:?} RGB16 parity mismatch ch {}: got {:.5}, expected {:.5}",
                    cs,
                    c,
                    v16,
                    expected[c]
                );
            }
        }

        // 3. Valid ICC v2.1 profile generated for each color space
        let icc = build_icc_profile(cs);
        assert!(icc.len() <= 3584 && icc.len() >= 256);
        assert_eq!(&icc[36..40], b"acsp");
    }
}

#[test]
fn test_d16_3dlut_cube_roundtrip_builtins_trilinear_and_hdr16_parity() {
    // 1. All 4 canonical 17³ built-ins serialize to valid .cube and round-trip cleanly.
    for id in BUILTIN_LUT_IDS {
        let cube = build_builtin_lut3d(id).expect("built-in 3D LUT must exist");
        assert_eq!(cube.size, 17);
        assert_eq!(cube.data.len(), 17 * 17 * 17 * 3);
        assert_eq!(builtin_lut3d(id), Some(&cube));

        let serialized = serialize_cube_lut(&cube).unwrap();
        assert!(serialized.contains("LUT_3D_SIZE 17"));
        let reparsed = parse_cube_lut(&serialized).unwrap();
        assert_eq!(reparsed.size, 17);
        assert_eq!(reparsed.title, cube.title);
        for (a, b) in cube.data.iter().zip(reparsed.data.iter()) {
            assert!((a - b).abs() <= 1e-5);
        }
    }

    // 2. Identity at intensity == 0.0 and when id is None.
    let kodak = builtin_lut3d("lut-kodak-2383").unwrap();
    let (ir, ig, ib) = apply_lut3d_pixel(0.62, 0.38, 0.24, kodak, 0.0);
    assert_eq!((ir, ig, ib), (0.62, 0.38, 0.24));
    assert!(resolve_active_lut3d(&Lut3dSettings::default()).is_none());
    assert!(resolve_active_lut3d(&Lut3dSettings {
        id: Some("lut-kodak-2383".to_string()),
        intensity: 0.0,
        ..Default::default()
    })
    .is_none());

    // 3. Exact trilinear interpolation matches linear blend at 50% and 100% intensity,
    //    and matches both 8-bit and 16-bit HDR pipelines within <= 2/255.
    let sample = [0.65_f32, 0.42_f32, 0.28_f32];
    for id in BUILTIN_LUT_IDS {
        let lut = builtin_lut3d(id).unwrap();
        let (tr, tg, tb) = sample_lut3d_trilinear(lut, sample[0], sample[1], sample[2]);
        let (h_r, h_g, h_b) = apply_lut3d_pixel(sample[0], sample[1], sample[2], lut, 50.0);
        assert!((h_r - (sample[0] + (tr - sample[0]) * 0.5)).abs() <= 1e-5);
        assert!((h_g - (sample[1] + (tg - sample[1]) * 0.5)).abs() <= 1e-5);
        assert!((h_b - (sample[2] + (tb - sample[2]) * 0.5)).abs() <= 1e-5);

        let edits = EditSettings {
            lut3d: Lut3dSettings {
                id: Some(id.to_string()),
                name: Some(lut.title.clone()),
                intensity: 100.0,
                size: None,
                cube_data: None,
            },
            ..Default::default()
        };
        let px8 = Rgb([
            (sample[0] * 255.0).round() as u8,
            (sample[1] * 255.0).round() as u8,
            (sample[2] * 255.0).round() as u8,
        ]);
        let out8 = apply_edits_to_image_owned(
            DynamicImage::ImageRgb8(RgbImage::from_pixel(4, 4, px8)),
            &edits,
        )
        .into_rgb8();
        let p8 = out8.get_pixel(2, 2).0;
        let in16 = [
            (sample[0] * 65_535.0).round() as u16,
            (sample[1] * 65_535.0).round() as u16,
            (sample[2] * 65_535.0).round() as u16,
        ];
        let out16 = apply_edits_to_rgb16(&in16, 1, 1, &edits);
        let expected = [tr, tg, tb];
        for c in 0..3 {
            assert!((p8[c] as f32 / 255.0 - expected[c]).abs() <= 2.0 / 255.0);
            assert!((out16[c] as f32 / 65_535.0 - expected[c]).abs() <= 1e-4);
        }
    }

    // 4. Silver Oxide produces monochrome-toned output (nearly neutral, cool silver shadow bias).
    let silver = builtin_lut3d("lut-silver-oxide").unwrap();
    let (sr, sg, sb) = sample_lut3d_trilinear(silver, 0.85, 0.25, 0.15);
    assert!(
        sb >= sg && sg >= sr,
        "Silver Oxide cool toning check failed"
    );
    assert!((sb - sr) < 0.08, "Silver Oxide must stay near-monochrome");
}

#[test]
fn test_d18_halation_parity_uniform_spatial_and_hdr16() {
    // 1. Radii calculation matches Spec §3.1: r1 = clamp(round(0.003 * spread * max(W, H)), 1, 8)
    assert_eq!(halation_radii_px(100, 100, 50.0), (1, 2, 1));
    assert_eq!(halation_radii_px(2000, 1500, 50.0), (3, 6, 4));
    assert_eq!(halation_radii_px(6000, 4000, 100.0), (8, 16, 11));

    // 2. Exact zero no-op at halation_amount == 0.0 and below threshold.
    assert_eq!(
        apply_halation_uniform_px(0.95, 0.90, 0.85, 0.0, 82.0),
        (0.95, 0.90, 0.85)
    );
    assert_eq!(specular_excess(0.40, 0.40, 0.40, 0.82), 0.0);
    assert_eq!(
        apply_halation_uniform_px(0.40, 0.40, 0.40, 85.0, 82.0),
        (0.40, 0.40, 0.40)
    );

    // 3. Uniform bright patch: 8-bit pipeline, 16-bit HDR pipeline, and single-pixel uniform formula agree <= 2/255.
    let edits = EditSettings {
        halation_amount: 85.0,
        halation_threshold: 75.0,
        halation_spread: 50.0,
        ..Default::default()
    };
    let sample = [0.88_f32, 0.84_f32, 0.80_f32];
    let (ur, ug, ub) = apply_halation_uniform_px(sample[0], sample[1], sample[2], 85.0, 75.0);
    assert!(ur > sample[0] && ug > sample[1] && ub > sample[2]);
    assert!(
        (ur - sample[0]) > (ug - sample[1]) && (ug - sample[1]) > (ub - sample[2]),
        "Halation must bloom warm red-orange (dR > dG > dB)"
    );

    let px8 = Rgb([
        (sample[0] * 255.0).round() as u8,
        (sample[1] * 255.0).round() as u8,
        (sample[2] * 255.0).round() as u8,
    ]);
    let out8 = apply_edits_to_image_owned(
        DynamicImage::ImageRgb8(RgbImage::from_pixel(16, 16, px8)),
        &edits,
    )
    .into_rgb8();
    let p8 = out8.get_pixel(8, 8).0;

    let in16: Vec<u16> = (0..16 * 16)
        .flat_map(|_| {
            [
                (sample[0] * 65_535.0).round() as u16,
                (sample[1] * 65_535.0).round() as u16,
                (sample[2] * 65_535.0).round() as u16,
            ]
        })
        .collect();
    let out16 = apply_edits_to_rgb16(&in16, 16, 16, &edits);
    let idx16 = (8 * 16 + 8) * 3;
    let expected = [ur, ug, ub];
    for c in 0..3 {
        assert!((p8[c] as f32 / 255.0 - expected[c]).abs() <= 2.0 / 255.0);
        assert!((out16[idx16 + c] as f32 / 65_535.0 - expected[c]).abs() <= 1e-4);
    }

    // 4. Spatial specular neon source on dark background: blooms warm red-orange halo around highlight,
    //    leaves distant dark pixels 100% uncrushed.
    let (w, h) = (32usize, 32usize);
    let mut raw = vec![18u8; w * h * 3];
    let mut fbuf = vec![18.0_f32 / 255.0; w * h * 3];
    for y in 14..18 {
        for x in 14..18 {
            let i = (y * w + x) * 3;
            raw[i] = 255;
            raw[i + 1] = 255;
            raw[i + 2] = 255;
            fbuf[i] = 1.0;
            fbuf[i + 1] = 1.0;
            fbuf[i + 2] = 1.0;
        }
    }
    apply_halation_in_place(&mut raw, w, h, 3, 85.0, 82.0, 50.0);
    apply_halation_f32(&mut fbuf, w, h, 85.0, 82.0, 50.0);

    // Adjacent halo pixel (13, 15): warm red-orange bloom
    let adj = (15 * w + 13) * 3;
    assert!(raw[adj] > 40, "Expected strong red halo, got {}", raw[adj]);
    assert!(
        raw[adj] > raw[adj + 1] && raw[adj + 1] > raw[adj + 2],
        "Expected warm red-orange halo (R > G > B), got {:?}",
        &raw[adj..adj + 3]
    );
    assert!(raw[adj + 2] >= 18, "Screen blend must never crush shadows");
    for c in 0..3 {
        assert!((raw[adj + c] as f32 / 255.0 - fbuf[adj + c]).abs() <= 1.0 / 255.0);
    }

    // Distant corner pixel (0, 0): zero change, zero shadow crush
    assert_eq!(&raw[0..3], &[18, 18, 18]);
    let (br, bg, bb) = apply_halation_blend(0.1, 0.1, 0.1, 0.0, 0.0, 0.85);
    assert_eq!((br, bg, bb), (0.1, 0.1, 0.1));
}

#[test]
fn test_v042_worldwide_lensfun_15brand_golden_parity() {
    use std::collections::HashSet;

    use darkknight_lib::imaging::{
        builtin_lens_profiles, match_lens_profile_with_options, normalize_lens_name,
        resolve_builtin_lens_profile_with_options, total_builtin_lens_profile_count,
        warp_lens_uv_optical,
    };

    #[derive(Debug, Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct LensfunParitySpec {
        version: String,
        vectors: Vec<LensfunParityVector>,
    }

    #[derive(Debug, Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct LensfunParityVector {
        id: String,
        exif_lens: String,
        focal_mm: f64,
        aperture: f64,
        expect_match: bool,
        #[serde(default)]
        expected_maker: Option<String>,
        #[serde(default)]
        forbid_makers: Vec<String>,
        #[serde(default)]
        expected_profile_id: Option<String>,
        #[serde(default)]
        expected_distortion: Option<f64>,
        #[serde(default)]
        expected_distortion_k2: Option<f64>,
        #[serde(default)]
        expected_vignette: Option<f64>,
        #[serde(default)]
        expected_chromatic_aberration: Option<f64>,
    }

    const LENSFUN_PARITY_VECTORS_JSON: &str =
        include_str!("../../shared/lensfun_parity_vectors.json");

    let forbidden = ["light", "room"].concat();
    assert!(
        !LENSFUN_PARITY_VECTORS_JSON
            .to_ascii_lowercase()
            .contains(&forbidden),
        "shared/lensfun_parity_vectors.json must not contain forbidden competitor brand strings"
    );

    let spec: LensfunParitySpec = serde_json::from_str(LENSFUN_PARITY_VECTORS_JSON)
        .expect("shared/lensfun_parity_vectors.json must parse cleanly");
    assert!(
        !spec.version.trim().is_empty(),
        "lensfun parity spec version must be non-empty"
    );
    assert!(
        spec.vectors.len() >= 24,
        "Expected at least 24 Lensfun parity vectors, found {}",
        spec.vectors.len()
    );
    assert!(
        total_builtin_lens_profile_count() >= 1400,
        "Expected >= 1,400 total built-in + worldwide Lensfun profiles"
    );

    let curated = builtin_lens_profiles();
    let curated_ids: HashSet<&str> = curated.iter().map(|p| p.id.as_str()).collect();
    let mut seen_ids: HashSet<&str> = HashSet::new();
    let mut makers_covered: HashSet<String> = HashSet::new();
    let mut positive_count = 0usize;
    let mut negative_count = 0usize;

    for v in &spec.vectors {
        assert!(
            seen_ids.insert(v.id.as_str()),
            "Duplicate Lensfun parity vector id '{}'",
            v.id
        );

        let resolved_opt = resolve_builtin_lens_profile_with_options(
            &v.exif_lens,
            Some(v.focal_mm),
            Some(v.aperture),
            Some(1.5),
        );

        if !v.expect_match {
            negative_count += 1;
            assert!(
                !v.forbid_makers.is_empty(),
                "Negative vector '{}' must declare forbidMakers",
                v.id
            );
            assert!(
                resolved_opt.is_none(),
                "Anti-collision vector '{}' ('{}') must NOT match any profile, got {:?}",
                v.id,
                v.exif_lens,
                resolved_opt.map(|r| r.profile_id)
            );
            assert!(
                match_lens_profile_with_options(
                    &curated,
                    &v.exif_lens,
                    Some(v.focal_mm),
                    Some(v.aperture),
                    Some(1.5),
                )
                .is_none(),
                "Anti-collision vector '{}' must also not match curated profiles",
                v.id
            );
            continue;
        }

        positive_count += 1;
        let resolved = resolved_opt.unwrap_or_else(|| {
            panic!(
                "Expected Lensfun parity vector '{}' ('{}') to resolve",
                v.id, v.exif_lens
            )
        });

        if let Some(expected_id) = &v.expected_profile_id {
            assert_eq!(
                &resolved.profile_id, expected_id,
                "Vector '{}' ('{}') profile ID mismatch",
                v.id, v.exif_lens
            );
        }

        if curated_ids.contains(resolved.profile_id.as_str()) {
            let curated_resolved = match_lens_profile_with_options(
                &curated,
                &v.exif_lens,
                Some(v.focal_mm),
                Some(v.aperture),
                Some(1.5),
            )
            .unwrap_or_else(|| {
                panic!(
                    "Curated vector '{}' ('{}') must also resolve via match_lens_profile_with_options",
                    v.id, v.exif_lens
                )
            });
            assert_eq!(
                curated_resolved, resolved,
                "Curated vs builtin resolution mismatch for '{}'",
                v.id
            );
        }

        let display_norm = normalize_lens_name(&resolved.display_name);
        if let Some(maker) = &v.expected_maker {
            let maker_norm = normalize_lens_name(maker);
            assert!(
                display_norm.contains(&maker_norm),
                "Vector '{}' expected maker '{}' in resolved display name '{}'",
                v.id,
                maker,
                resolved.display_name
            );
            makers_covered.insert(maker_norm);
        }

        for forbid in &v.forbid_makers {
            let forbid_norm = normalize_lens_name(forbid);
            assert!(
                !display_norm.contains(&forbid_norm),
                "Vector '{}' cross-brand collision: resolved '{}' matched forbidden maker '{}'",
                v.id,
                resolved.display_name,
                forbid
            );
        }

        assert!(
            (resolved.focal_mm - v.focal_mm).abs() <= 1e-6,
            "Vector '{}' focal_mm mismatch: expected {}, got {}",
            v.id,
            v.focal_mm,
            resolved.focal_mm
        );

        // Finite bounded optical parameters & exact cross-engine golden parity
        assert!(
            resolved.lens_distortion.is_finite()
                && (-100.0..=100.0).contains(&resolved.lens_distortion),
            "Vector '{}' distortion out of bounds: {}",
            v.id,
            resolved.lens_distortion
        );
        assert!(
            resolved.lens_distortion_k2.is_finite()
                && (-100.0..=100.0).contains(&resolved.lens_distortion_k2),
            "Vector '{}' distortion_k2 out of bounds: {}",
            v.id,
            resolved.lens_distortion_k2
        );
        assert!(
            resolved.lens_vignette.is_finite()
                && (-100.0..=100.0).contains(&resolved.lens_vignette),
            "Vector '{}' vignette out of bounds: {}",
            v.id,
            resolved.lens_vignette
        );
        assert!(
            resolved.lens_chromatic_aberration.is_finite()
                && (-100.0..=100.0).contains(&resolved.lens_chromatic_aberration),
            "Vector '{}' chromatic aberration out of bounds: {}",
            v.id,
            resolved.lens_chromatic_aberration
        );
        assert!(
            resolved.framing_scale.is_finite() && (0.5..=2.0).contains(&resolved.framing_scale),
            "Vector '{}' framing_scale out of bounds: {}",
            v.id,
            resolved.framing_scale
        );

        if let Some(exp_d) = v.expected_distortion {
            assert!(
                (resolved.lens_distortion - exp_d).abs() <= 1e-6,
                "Vector '{}' expectedDistortion mismatch: expected {}, got {}",
                v.id,
                exp_d,
                resolved.lens_distortion
            );
        }
        if let Some(exp_k2) = v.expected_distortion_k2 {
            assert!(
                (resolved.lens_distortion_k2 - exp_k2).abs() <= 1e-6,
                "Vector '{}' expectedDistortionK2 mismatch: expected {}, got {}",
                v.id,
                exp_k2,
                resolved.lens_distortion_k2
            );
        }
        if let Some(exp_v) = v.expected_vignette {
            assert!(
                (resolved.lens_vignette - exp_v).abs() <= 1e-6,
                "Vector '{}' expectedVignette mismatch: expected {}, got {}",
                v.id,
                exp_v,
                resolved.lens_vignette
            );
        }
        if let Some(exp_ca) = v.expected_chromatic_aberration {
            assert!(
                (resolved.lens_chromatic_aberration - exp_ca).abs() <= 1e-6,
                "Vector '{}' expectedChromaticAberration mismatch: expected {}, got {}",
                v.id,
                exp_ca,
                resolved.lens_chromatic_aberration
            );
        }

        // Verify strictly monotonic radial optical distortion mapping across r in [0, 1]
        let mut prev_u = -1.0_f32;
        for step in 0..=10 {
            let u = 0.5 + step as f32 * 0.05;
            let (uw, vw) = warp_lens_uv_optical(
                u,
                0.5,
                1.5,
                resolved.lens_distortion as f32,
                resolved.lens_distortion_k2 as f32,
                true,
            );
            assert!(
                uw.is_finite() && vw.is_finite(),
                "Vector '{}' produced non-finite warped UV at u={}",
                v.id,
                u
            );
            assert!(
                uw > prev_u,
                "Vector '{}' radial distortion warp non-monotonic at u={}: {} <= {}",
                v.id,
                u,
                uw,
                prev_u
            );
            prev_u = uw;
        }
    }

    assert!(
        makers_covered.len() >= 15,
        "Expected >= 15 brands covered, found {}",
        makers_covered.len()
    );
    assert!(
        positive_count >= 20,
        "Expected >= 20 positive parity vectors"
    );
    assert!(
        negative_count >= 4,
        "Expected >= 4 negative anti-collision vectors"
    );
}

/// Converts display sRGB `[0, 1]` to CIE Lab hue angle in degrees `[0, 360)`.
fn srgb_to_lab_hue_deg(r: f32, g: f32, b: f32) -> f32 {
    let lr = srgb_to_linear(r) as f64;
    let lg = srgb_to_linear(g) as f64;
    let lb = srgb_to_linear(b) as f64;
    let x = 0.412_456_4 * lr + 0.357_576_1 * lg + 0.180_437_5 * lb;
    let y = 0.212_672_9 * lr + 0.715_152_2 * lg + 0.072_175_0 * lb;
    let z = 0.019_333_9 * lr + 0.119_192_0 * lg + 0.950_304_1 * lb;
    let f = |t: f64| -> f64 {
        if t > 0.008_856_451_679_035_631 {
            t.cbrt()
        } else {
            7.787_037_037_037_037 * t + 16.0 / 116.0
        }
    };
    let fx = f(x / 0.950_47);
    let fy = f(y / 1.000_00);
    let fz = f(z / 1.088_83);
    let a = 500.0 * (fx - fy);
    let b_star = 200.0 * (fy - fz);
    b_star.atan2(a).to_degrees().rem_euclid(360.0) as f32
}

fn angular_diff_deg(a: f32, b: f32) -> f32 {
    let d = (a - b).abs() % 360.0;
    if d > 180.0 {
        360.0 - d
    } else {
        d
    }
}

#[test]
fn test_v081_sprint1_linear_color_science_parity_and_invariants() {
    // 1. Linear Bradford WB: identity, warm/cool sign, tungsten neutralization, 0% Tint luminance loss
    let m_id = build_bradford_wb_matrix(0.0, 0.0);
    for i in 0..3 {
        for j in 0..3 {
            let expected = if i == j { 1.0 } else { 0.0 };
            assert!(
                (m_id[i][j] - expected).abs() < 1e-6,
                "Bradford WB (0,0) must be exact identity"
            );
        }
    }
    let apply_m = |m: [[f32; 3]; 3], v: [f32; 3]| -> [f32; 3] {
        [
            m[0][0] * v[0] + m[0][1] * v[1] + m[0][2] * v[2],
            m[1][0] * v[0] + m[1][1] * v[1] + m[1][2] * v[2],
            m[2][0] * v[0] + m[2][1] * v[1] + m[2][2] * v[2],
        ]
    };
    let warm = apply_m(build_bradford_wb_matrix(40.0, 0.0), [0.5, 0.5, 0.5]);
    assert!(
        warm[0] > warm[1] && warm[1] > warm[2],
        "Positive temperature must warm (R > G > B), got {:?}",
        warm
    );
    let cool = apply_m(build_bradford_wb_matrix(-40.0, 0.0), [0.5, 0.5, 0.5]);
    assert!(
        cool[2] > cool[1] && cool[1] > cool[0],
        "Negative temperature must cool (B > G > R), got {:?}",
        cool
    );
    // 3200K tungsten cast neutralization: true 3200K Planckian illuminant white in Linear sRGB
    // is [1.0, 0.51556, 0.19374] (R/B = 5.16x warm cast); with exponential mired mapping
    // (`mired = 153.7515 * 3^(-temp/100)`), temp = -64.5 hits 3202K and collapses R/B to < 1.02x!
    let tungsten_card = [1.0_f32, 0.51556, 0.19374];
    let m_cool = build_bradford_wb_matrix(-64.5, 0.0);
    let neut = apply_m(m_cool, tungsten_card);
    let neut_max = neut[0].max(neut[1]).max(neut[2]);
    let neut_min = neut[0].min(neut[1]).min(neut[2]);
    assert!(
        ((neut[0] - neut[2]).abs() / neut_max) < 0.02
            && ((neut_max - neut_min) / neut_max) < 0.07,
        "Bradford WB must neutralize 3200K tungsten cast cleanly, got {:?}",
        neut
    );

    // 2700K incandescent neutralization (temp = -80.0 hits 2701K; slider floor reaches 2168K!)
    // Exact Planckian 2700K white (x=0.45986, y=0.41060) in Linear sRGB normalized to max=1:
    // [1.0, 0.41533, 0.09915] (R/B = 10.09x extreme warm cast).
    let incandescent_2700k = [1.0_f32, 0.41533, 0.09915];
    let m_2700 = build_bradford_wb_matrix(-80.0, 0.0);
    let neut_2700 = apply_m(m_2700, incandescent_2700k);
    let n27_max = neut_2700[0].max(neut_2700[1]).max(neut_2700[2]);
    let n27_min = neut_2700[0].min(neut_2700[1]).min(neut_2700[2]);
    assert!(
        ((neut_2700[0] - neut_2700[2]).abs() / n27_max) < 0.02
            && ((n27_max - n27_min) / n27_max) < 0.07,
        "Bradford WB must neutralize 2700K incandescent cast cleanly, got {:?}",
        neut_2700
    );

    // Bradford WB sensitivity sweep across ALL [-100..+95] -> zero dead zone (especially +80..+100!)
    let mut prev_rb = 0.0_f32;
    for t_step in (-100..=100).step_by(5) {
        let out = apply_m(build_bradford_wb_matrix(t_step as f32, 0.0), [0.5, 0.5, 0.5]);
        let rb = out[0] / out[2].max(1e-6);
        if t_step > -100 {
            assert!(
                rb > prev_rb * 1.01,
                "Bradford WB must remain strictly monotonic with zero dead zone at temp={} (prev R/B={:.5}, cur R/B={:.5})",
                t_step,
                prev_rb,
                rb
            );
        }
        prev_rb = rb;
    }
    // Tint +100 and -100 MUST conserve Rec.709 neutral luminance 100.00% (0% brightness drop!)
    for tint in [-100.0_f32, -50.0, 50.0, 100.0] {
        let m_t = build_bradford_wb_matrix(0.0, tint);
        let out = apply_m(m_t, [1.0, 1.0, 1.0]);
        let lum = 0.2126 * out[0] + 0.7152 * out[1] + 0.0722 * out[2];
        assert!(
            (lum - 1.0).abs() < 1e-5,
            "Tint {} must conserve neutral Rec.709 luminance (0% drop), got {:.6}",
            tint,
            lum
        );
        if tint > 0.0 {
            assert!(
                out[1] < out[0] && out[1] < out[2],
                "Tint +{} must shift Magenta (reduce G), got {:?}",
                tint,
                out
            );
        } else {
            assert!(
                out[1] > out[0] && out[1] > out[2],
                "Tint {} must shift Green (boost G), got {:?}",
                tint,
                out
            );
        }
    }

    // 2. Zero skin-tone yellowing: < 1.0 deg CIE Lab hue shift on Exposure +1.0 and Contrast +45
    let skin_swatches = [
        ("light_skin", (0.76_f32, 0.56_f32, 0.45_f32)),
        ("medium_skin", (0.62_f32, 0.41_f32, 0.31_f32)),
        ("deep_skin", (0.38_f32, 0.24_f32, 0.18_f32)),
    ];
    let exp_edits = EditSettings {
        process_version: 2,
        exposure: 1.0,
        ..Default::default()
    };
    let contrast_edits = EditSettings {
        process_version: 2,
        contrast: 45.0,
        ..Default::default()
    };
    for (name, (r, g, b)) in skin_swatches {
        let base_h = srgb_to_lab_hue_deg(r, g, b);
        let (er, eg, eb) = apply_edits_to_rgb(r, g, b, &exp_edits);
        let exp_dh = angular_diff_deg(base_h, srgb_to_lab_hue_deg(er, eg, eb));
        assert!(
            exp_dh < 1.0,
            "{} under Exposure +1.0 drifted {:.3} deg in CIE Lab hue (>= 1.0 deg yellowing!)",
            name,
            exp_dh
        );
        let (cr, cg, cb) = apply_edits_to_rgb(r, g, b, &contrast_edits);
        let con_dh = angular_diff_deg(base_h, srgb_to_lab_hue_deg(cr, cg, cb));
        assert!(
            con_dh < 1.0,
            "{} under Contrast +45 drifted {:.3} deg in CIE Lab hue (>= 1.0 deg yellowing!)",
            name,
            con_dh
        );
    }

    // 3. Highlights -100 white anchor: pure white stays >= 220/255 while bright gray pulls strongly
    let hl_edits = EditSettings {
        process_version: 2,
        highlights: -100.0,
        ..Default::default()
    };
    let (wr, wg, wb) = apply_edits_to_rgb(1.0, 1.0, 1.0, &hl_edits);
    assert!(
        wr * 255.0 >= 220.0 && (wr - wg).abs() < 1e-5 && (wg - wb).abs() < 1e-5,
        "Highlights -100 must keep pure white anchored >= 220/255, got {:.2}/255",
        wr * 255.0
    );
    let (hr, _, _) = apply_edits_to_rgb(0.85, 0.85, 0.85, &hl_edits);
    assert!(
        hr * 255.0 < 190.0 && hr < wr - 0.12,
        "Highlights -100 must recover upper mid/highlight tones while preserving white anchor (0.85->{:.2}/255, 1.0->{:.2}/255)",
        hr * 255.0,
        wr * 255.0
    );

    // 4. Vibrance skin protection: blue swatch receives >= 2.0x larger chroma boost than skin tone
    let vib_edits = EditSettings {
        process_version: 2,
        vibrance: 80.0,
        ..Default::default()
    };
    let skin = (0.72_f32, 0.54_f32, 0.44_f32); // H ~ 21 deg (skin center 24 deg)
    let blue = (0.44_f32, 0.56_f32, 0.72_f32); // H ~ 214 deg, matched chroma = 0.28
    let chroma = |(r, g, b): (f32, f32, f32)| r.max(g).max(b) - r.min(g).min(b);
    let skin_boost = chroma(apply_edits_to_rgb(skin.0, skin.1, skin.2, &vib_edits)) - chroma(skin);
    let blue_boost = chroma(apply_edits_to_rgb(blue.0, blue.1, blue.2, &vib_edits)) - chroma(blue);
    assert!(
        blue_boost >= skin_boost * 2.0 && skin_boost > 0.0,
        "Vibrance +80 must protect skin tones (blue_boost={:.4} vs skin_boost={:.4})",
        blue_boost,
        skin_boost
    );

    // 5. White-preserving 3-Way Highlight Grading (v2): pure white peak stays 1.0, pure black stays 0.0
    let grade_edits = EditSettings {
        process_version: 2,
        split_highlight_hue: 40.0,
        split_highlight_sat: 80.0,
        split_shadow_hue: 220.0,
        split_shadow_sat: 80.0,
        split_shadow_lum: -40.0,
        ..Default::default()
    };
    let (gr_w, gg_w, gb_w) = apply_color_grading_3way(1.0, 1.0, 1.0, &grade_edits);
    assert!(
        gr_w.max(gg_w).max(gb_w) >= 0.999,
        "3-Way Highlight Grading v2 must keep peak white at 1.0 (never muddy gray), got ({:.4},{:.4},{:.4})",
        gr_w,
        gg_w,
        gb_w
    );
    let (gr_k, gg_k, gb_k) = apply_color_grading_3way(0.0, 0.0, 0.0, &grade_edits);
    assert!(
        gr_k == 0.0 && gg_k == 0.0 && gb_k == 0.0,
        "3-Way Shadow Grading v2 must keep pure black at 0.0, got ({:.4},{:.4},{:.4})",
        gr_k,
        gg_k,
        gb_k
    );

    // 6. Smooth C1 HSL neutral rolloff + Monotonic Parametric 4-Zone Tone Curve
    let mut hsl = darkknight_lib::models::HslAdjustments::default();
    hsl.red.s = 100.0;
    hsl.red.h = 50.0;
    let (nr, ng, nb) = apply_hsl_adjustments_v2(0.502, 0.500, 0.500, &hsl);
    assert!(
        (nr - 0.502).abs() < 0.005 && (ng - 0.500).abs() < 0.005 && (nb - 0.500).abs() < 0.005,
        "C1 HSL v2 must suppress noise amplification on near-neutral pixels, got ({:.4},{:.4},{:.4})",
        nr,
        ng,
        nb
    );
    let extreme_curve = EditSettings {
        process_version: 2,
        curve_highlights: 100.0,
        curve_lights: -100.0,
        curve_darks: 100.0,
        curve_shadows: -100.0,
        ..Default::default()
    };
    let mut prev_y = -1.0_f32;
    for i in 0..=255 {
        let x = i as f32 / 255.0;
        let (y, _, _) = apply_edits_to_rgb(x, x, x, &extreme_curve);
        assert!(
            y >= prev_y - 1e-5,
            "v2 Parametric Tone Curve must be strictly monotonic even under opposing extremes at step {}: {:.5} < {:.5}",
            i,
            y,
            prev_y
        );
        prev_y = y;
    }

    // 7. Single-conversion f32 pipeline + deterministic TPDF dithering + unclamped linear headroom
    let mut grad = RgbImage::new(64, 16);
    for y in 0..16 {
        for x in 0..64 {
            let v = ((x * 4).min(255)) as u8;
            grad.put_pixel(x, y, Rgb([v, v, v]));
        }
    }
    let id_edits = EditSettings {
        process_version: 2,
        ..Default::default()
    };
    let id_out = apply_edits_to_image_owned(DynamicImage::ImageRgb8(grad.clone()), &id_edits)
        .into_rgb8();
    assert_eq!(
        id_out.as_raw(),
        grad.as_raw(),
        "Identity edits must apply exact zero TPDF dither (bit-exact passthrough)"
    );

    let tone_edits = EditSettings {
        process_version: 2,
        exposure: 0.35,
        contrast: 25.0,
        ..Default::default()
    };
    let out_a = apply_edits_to_image_owned(DynamicImage::ImageRgb8(grad.clone()), &tone_edits)
        .into_rgb8();
    let out_b =
        apply_edits_to_image_owned(DynamicImage::ImageRgb8(grad.clone()), &tone_edits).into_rgb8();
    assert_eq!(
        out_a.as_raw(),
        out_b.as_raw(),
        "TPDF dithering must be 100% deterministic across runs"
    );
    // Grayscale neutrality preserved (equal TPDF offset applied to R, G, B)
    for px in out_a.pixels() {
        assert!(
            px[0] == px[1] && px[1] == px[2],
            "Neutral grayscale TPDF dithering must keep R == G == B, got {:?}",
            px
        );
    }
    // Exact 0 and 255 endpoints preserved without spurious TPDF noise
    assert_eq!(out_a.get_pixel(0, 0).0, [0, 0, 0]);
    let sat_edits = EditSettings {
        process_version: 2,
        vibrance: 30.0,
        saturation: 20.0,
        ..Default::default()
    };
    let white_img = DynamicImage::ImageRgb8(RgbImage::from_pixel(4, 4, Rgb([255, 255, 255])));
    let white_out = apply_edits_to_image_owned(white_img, &sat_edits).into_rgb8();
    assert_eq!(white_out.get_pixel(0, 0).0, [255, 255, 255]);

    // Unclamped f32 linear RAW headroom (> 1.0) recovers distinct sensor stops above 1.0
    let linear_raw = vec![
        1.2_f32, 1.2, 1.2, // +0.26 stops above SDR white
        2.8_f32, 2.8, 2.8, // +1.48 stops above SDR white
    ];
    let recover = EditSettings {
        process_version: 2,
        exposure: -2.0,
        ..Default::default()
    };
    let rec_buf = apply_edits_f32_linear(&linear_raw, 2, 1, &recover);
    assert_eq!(rec_buf.len(), 6);
    assert!(
        (rec_buf[0] - linear_to_srgb(0.30)).abs() < 1e-4
            && (rec_buf[3] - linear_to_srgb(0.70)).abs() < 1e-4,
        "apply_edits_f32_linear must preserve true >1.0 RAW headroom (got {:.4} and {:.4})",
        rec_buf[0],
        rec_buf[3]
    );

    // 8. Strict Monotonicity Sweep across Y in [0.0001..4.0] (linear RAW) and [0..1] (sRGB)
    //    for Highlights -100, Exp +1.5 + H -100, Shadows -100, and Contrast +100:
    //    ZERO solarization, ZERO dark ring, ZERO deep-shadow cliff!
    let mono_cases: &[(&str, EditSettings)] = &[
        (
            "highlights_-100",
            EditSettings {
                process_version: 2,
                highlights: -100.0,
                ..Default::default()
            },
        ),
        (
            "exp_+1.5_highlights_-100",
            EditSettings {
                process_version: 2,
                exposure: 1.5,
                highlights: -100.0,
                ..Default::default()
            },
        ),
        (
            "shadows_-100",
            EditSettings {
                process_version: 2,
                shadows: -100.0,
                ..Default::default()
            },
        ),
        (
            "contrast_+100",
            EditSettings {
                process_version: 2,
                contrast: 100.0,
                ..Default::default()
            },
        ),
    ];

    // Log-spaced + dense linear sweep across [0.0001..4.0] (256 samples)
    let n_samples = 256usize;
    let mut ramp_lin = Vec::with_capacity(n_samples * 3);
    for i in 0..n_samples {
        let t = i as f32 / (n_samples - 1) as f32;
        let y = 0.0001_f32 * (40_000.0_f32).powf(t);
        ramp_lin.push(y);
        ramp_lin.push(y);
        ramp_lin.push(y);
    }
    for (name, edits) in mono_cases {
        // (a) Unclamped linear sweep Y in [0.0001..4.0]
        let out_lin = apply_edits_f32_linear(&ramp_lin, n_samples as u32, 1, edits);
        let mut prev = -1.0_f32;
        for i in 0..n_samples {
            let cur = out_lin[i * 3];
            assert!(
                cur >= prev - 1e-6,
                "Linear monotonicity violation for '{}' at idx {} (Y_in={:.5}): {:.6} < {:.6}",
                name,
                i,
                ramp_lin[i * 3],
                cur,
                prev
            );
            prev = cur;
        }
        // (b) Display sRGB sweep [0..1]
        let mut prev_s = -1.0_f32;
        for i in 0..=255 {
            let x = i as f32 / 255.0;
            let (cur_s, _, _) = apply_edits_to_rgb(x, x, x, edits);
            assert!(
                cur_s >= prev_s - 1e-6,
                "sRGB monotonicity violation for '{}' at step {}/255: {:.6} < {:.6}",
                name,
                i,
                cur_s,
                prev_s
            );
            prev_s = cur_s;
        }
    }
}

#[test]
fn test_v082_grain_size_serde_backward_compat_and_uv_resolution_invariance() {
    // 1. Legacy JSON without `grainSize` deserializes cleanly to 25.0 and stays is_identity() == true
    let legacy: EditSettings = serde_json::from_str("{}").expect("legacy empty JSON");
    assert_eq!(legacy.grain_size, 25.0);
    assert!(legacy.is_identity());
    assert!(!legacy.has_detail_edits());

    // Changing grain_size alone with grain_amount == 0.0 must keep is_identity() == true
    let size_only = EditSettings {
        grain_size: 80.0,
        grain_amount: 0.0,
        ..Default::default()
    };
    assert!(size_only.is_identity());
    assert!(!size_only.has_detail_edits());

    // Clamping handles out-of-range and NaN cleanly
    let wild = EditSettings {
        grain_amount: 140.0,
        grain_size: -15.0,
        ..Default::default()
    }
    .clamped();
    assert_eq!(wild.grain_amount, 100.0);
    assert_eq!(wild.grain_size, 0.0);
    assert!(!wild.is_identity());
    let nan_size = EditSettings {
        grain_size: f64::NAN,
        ..Default::default()
    }
    .clamped();
    assert_eq!(nan_size.grain_size, 25.0);

    // 2. Continuous UV-normalized grain parity across 1200px vs 2400px exports
    let grain_edits = EditSettings {
        process_version: 2,
        grain_amount: 65.0,
        grain_size: 25.0,
        ..Default::default()
    };
    let img_1200 = DynamicImage::ImageRgb8(RgbImage::from_pixel(1200, 96, Rgb([128, 128, 128])));
    let img_2400 = DynamicImage::ImageRgb8(RgbImage::from_pixel(2400, 192, Rgb([128, 128, 128])));
    let out_1200 = apply_edits_to_image_owned(img_1200, &grain_edits).into_rgb8();
    let out_2400 = apply_edits_to_image_owned(img_2400, &grain_edits).into_rgb8();

    let channel_std = |im: &RgbImage| -> f64 {
        let vals: Vec<f64> = im.pixels().map(|p| p.0[0] as f64).collect();
        let mean = vals.iter().sum::<f64>() / vals.len() as f64;
        (vals.iter().map(|v| (v - mean).powi(2)).sum::<f64>() / vals.len() as f64).sqrt()
    };
    let std_1200 = channel_std(&out_1200);
    let std_2400 = channel_std(&out_2400);
    let rms_ratio = std_2400 / std_1200.max(1e-6);
    assert!(
        std_1200 > 8.0 && (0.92..=1.08).contains(&rms_ratio),
        "UV-normalized grain RMS must stay invariant across 1200px ({std_1200:.2}) vs 2400px ({std_2400:.2}), ratio={rms_ratio:.3}"
    );

    // Larger grain_size must yield smoother (higher lag-1 autocorrelation) larger grain clumping
    let fine_out = apply_edits_to_image_owned(
        DynamicImage::ImageRgb8(RgbImage::from_pixel(1200, 64, Rgb([128, 128, 128]))),
        &EditSettings {
            grain_amount: 75.0,
            grain_size: 0.0,
            ..Default::default()
        },
    )
    .into_rgb8();
    let coarse_out = apply_edits_to_image_owned(
        DynamicImage::ImageRgb8(RgbImage::from_pixel(1200, 64, Rgb([128, 128, 128]))),
        &EditSettings {
            grain_amount: 75.0,
            grain_size: 90.0,
            ..Default::default()
        },
    )
    .into_rgb8();
    let lag1_corr = |im: &RgbImage| -> f64 {
        let mut num = 0.0_f64;
        let mut den = 0.0_f64;
        for y in 0..im.height() {
            for x in 0..(im.width() - 1) {
                let a = im.get_pixel(x, y).0[0] as f64 - 128.0;
                let b = im.get_pixel(x + 1, y).0[0] as f64 - 128.0;
                num += a * b;
                den += a * a;
            }
        }
        num / den.max(1e-6)
    };
    assert!(
        lag1_corr(&coarse_out) > lag1_corr(&fine_out) + 0.20,
        "Coarse grain_size=90 ({:.3}) must have higher spatial correlation than fine grain_size=0 ({:.3})",
        lag1_corr(&coarse_out),
        lag1_corr(&fine_out)
    );
}

#[test]
fn test_v082_roofline_halo_suppression_smooth_halation_and_flat_sky_sharpening_cap() {
    // 1. High-contrast roofline edge (bright sky 0.85 above dark roof 0.10):
    //    Bilateral Clarity, Bilateral Texture, and Guided DCP Dehaze must produce ZERO roofline halos.
    let (w, h) = (160u32, 160u32);
    let mut roof = RgbImage::new(w, h);
    for y in 0..h {
        let px = if y < h / 2 {
            Rgb([217, 222, 232]) // bright hazy sky ~0.85
        } else {
            Rgb([26, 26, 28]) // dark silhouette roof ~0.10
        };
        for x in 0..w {
            roof.put_pixel(x, y, px);
        }
    }
    let dyn_roof = DynamicImage::ImageRgb8(roof);

    for (label, edits) in [
        (
            "clarity+80",
            EditSettings {
                clarity: 80.0,
                ..Default::default()
            },
        ),
        (
            "texture+80",
            EditSettings {
                texture: 80.0,
                ..Default::default()
            },
        ),
        (
            "dehaze+80",
            EditSettings {
                dehaze: 80.0,
                ..Default::default()
            },
        ),
    ] {
        let out = apply_edits_to_image_owned(dyn_roof.clone(), &edits).into_rgb8();
        let far_sky = out.get_pixel(80, 12).0[0] as i32;
        let max_sky_halo = (74..80)
            .map(|y| (out.get_pixel(80, y).0[0] as i32 - far_sky).abs())
            .max()
            .unwrap_or(0);
        assert!(
            max_sky_halo <= 6,
            "{label} produced excessive roofline sky halo: max_delta={max_sky_halo} LSB (far_sky={far_sky})"
        );
    }

    // 2. Smooth 25-tap Halation scales continuously above 8px up to 32px with smooth radial falloff
    assert!(halation_radius_f32(6000, 4000, 100.0) > 15.0);
    assert!(halation_radius_f32(12000, 8000, 100.0) <= 32.0);
    let (hw, hh) = (128usize, 128usize);
    let mut hbuf = vec![0.06_f32; hw * hh * 3];
    for y in 62..66 {
        for x in 62..66 {
            let i = (y * hw + x) * 3;
            hbuf[i] = 1.0;
            hbuf[i + 1] = 1.0;
            hbuf[i + 2] = 1.0;
        }
    }
    apply_halation_f32(&mut hbuf, hw, hh, 85.0, 80.0, 70.0);
    // On 128x128, r1 = 1.5px (outer ring = 2.475px): decays smoothly from x=66 (1px) -> x=67 (2px) -> x=10 (far)
    let r_near = hbuf[(64 * hw + 66) * 3];
    let r_mid = hbuf[(64 * hw + 67) * 3];
    let r_far = hbuf[(64 * hw + 10) * 3];
    assert!(
        r_near > r_mid && r_mid > r_far && (r_far - 0.06).abs() < 1e-5,
        "25-tap Halation must decay smoothly from specular core (near={r_near:.4}, mid={r_mid:.4}, far={r_far:.4})"
    );

    // 3. Flat noisy sky sharpening noise cap (< 1.35x vs old 2.02x boost!)
    let (sw, sh) = (192u32, 192u32);
    let mut sky = RgbImage::new(sw, sh);
    let mut state = 0x1234_5678_u32;
    let mut next_noise = || -> i32 {
        state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        let u1 = ((state >> 16) & 0xFF) as f32 / 255.0;
        state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        let u2 = ((state >> 16) & 0xFF) as f32 / 255.0;
        ((u1 - u2) * 3.5).round() as i32
    };
    for y in 0..sh {
        for x in 0..sw {
            let n = next_noise();
            sky.put_pixel(
                x,
                y,
                Rgb([
                    (115 + n).clamp(0, 255) as u8,
                    (158 + n).clamp(0, 255) as u8,
                    (214 + n).clamp(0, 255) as u8,
                ]),
            );
        }
    }
    let sky_std = |im: &RgbImage| -> f64 {
        let mut vals = Vec::new();
        for y in 8..(sh - 8) {
            for x in 8..(sw - 8) {
                let p = im.get_pixel(x, y).0;
                vals.push(0.2126 * p[0] as f64 + 0.7152 * p[1] as f64 + 0.0722 * p[2] as f64);
            }
        }
        let mean = vals.iter().sum::<f64>() / vals.len() as f64;
        (vals.iter().map(|v| (v - mean).powi(2)).sum::<f64>() / vals.len() as f64).sqrt()
    };
    let before_std = sky_std(&sky);
    let sharp_sky = apply_edits_to_image_owned(
        DynamicImage::ImageRgb8(sky),
        &EditSettings {
            sharpness: 80.0,
            ..Default::default()
        },
    )
    .into_rgb8();
    let after_std = sky_std(&sharp_sky);
    let noise_ratio = after_std / before_std.max(1e-6);
    assert!(
        noise_ratio < 1.35,
        "Edge-masked sharpening must cap flat-sky noise boost < 1.35x (before={before_std:.3}, after={after_std:.3}, ratio={noise_ratio:.3})"
    );
}

#[test]
fn test_v082_fused_single_pass_bicubic_mtf_and_unclamped_linear_raw_headroom() {
    // 1. 2px alternating vertical bar chart (period 4px = half-Nyquist) under combined
    //    Straighten +3.5° + Lens +10 + Perspective +10 must retain sharp 2px MTF >= 85%!
    let (w, h) = (256u32, 256u32);
    let mut chart = RgbImage::new(w, h);
    for y in 0..h {
        for x in 0..w {
            let v = if (x / 2) % 2 == 0 { 220u8 } else { 36u8 };
            chart.put_pixel(x, y, Rgb([v, v, v]));
        }
    }
    let combo = EditSettings {
        straighten: 3.5,
        lens_distortion: 10.0,
        perspective_vertical: 10.0,
        ..Default::default()
    };
    let warped = apply_edits_to_image_owned(DynamicImage::ImageRgb8(chart), &combo).into_rgb8();
    let mut row_contrasts = Vec::new();
    for y in 96..160 {
        let mut mn = 255u8;
        let mut mx = 0u8;
        for x in 96..160 {
            let v = warped.get_pixel(x, y).0[0];
            mn = mn.min(v);
            mx = mx.max(v);
        }
        row_contrasts.push((mx - mn) as f64 / (220.0 - 36.0));
    }
    let mean_mtf = row_contrasts.iter().sum::<f64>() / row_contrasts.len() as f64;
    assert!(
        mean_mtf >= 0.85,
        "Fused single-pass Catmull-Rom bicubic Straighten+3.5 + Lens+10 + Persp+10 must retain >= 85% 2px MTF, got {:.1}%",
        mean_mtf * 100.0
    );

    // 2. Unclamped > 1.0 linear RAW headroom survives fused geometry + lens warp intact!
    let (lw, lh) = (64u32, 64u32);
    let mut linear_raw = vec![0.35_f32; (lw * lh * 3) as usize];
    for y in 20..44 {
        for x in 20..44 {
            let i = ((y * lw + x) * 3) as usize;
            linear_raw[i] = 2.4;
            linear_raw[i + 1] = 2.2;
            linear_raw[i + 2] = 1.9;
        }
    }
    let (warped_lin, ow, oh) =
        apply_fused_geometry_and_lens_warp_f32(linear_raw.clone(), lw, lh, &combo, true);
    assert_eq!((ow, oh), (lw, lh));
    let peak_r = warped_lin
        .chunks_exact(3)
        .map(|p| p[0])
        .fold(0.0_f32, f32::max);
    assert!(
        peak_r > 2.2,
        "Fused warp with input_is_linear=true must preserve > 1.0 RAW highlight headroom, got peak_r={peak_r:.3}"
    );

    // Pull -1.5 EV through full RAW export pipeline and confirm highlight separation above 1.0!
    let mut raw_pull = combo.clone();
    raw_pull.exposure = -1.5;
    let (out16, _, _) = apply_edits_f32_linear_to_rgb16(linear_raw, lw, lh, &raw_pull);
    let center16 = out16[((lh / 2) * lw + (lw / 2)) as usize * 3];
    let corner16 = out16[0];
    assert!(
        center16 > corner16 + 15_000 && center16 < 65_000,
        "Linear RAW highlight headroom recovered at -1.5 EV must stay unclipped and bright (center={center16}, corner={corner16})"
    );

    // 3. Fast direct copy path: discrete rotate90 + flip_h + crop is 100% bit-exact (zero blur)
    let mut src_f = vec![0.0_f32; 8 * 8 * 3];
    for y in 0..8usize {
        for x in 0..8usize {
            let i = (y * 8 + x) * 3;
            src_f[i] = (x * 8 + y) as f32 / 64.0;
            src_f[i + 1] = 0.5;
            src_f[i + 2] = 0.25;
        }
    }
    let discrete = EditSettings {
        rotation: 90,
        flip_h: true,
        crop_x: 0.25,
        crop_y: 0.25,
        crop_w: 0.5,
        crop_h: 0.5,
        ..Default::default()
    };
    let (dc, dw, dh) = apply_fused_geometry_and_lens_warp_f32(src_f, 8, 8, &discrete, true);
    assert_eq!((dw, dh), (4, 4));
    assert!(dc.chunks_exact(3).all(|p| (p[1] - 0.5).abs() < 1e-7));
}

#[test]
fn test_v082_retouch_poisson_heal_remove_gradient_mae_and_polyline_strokes() {
    let (w, h) = (128usize, 128usize);
    let diag_grad = |u: f32, v: f32| -> [f32; 3] {
        let base = 0.20 + 0.55 * (0.6 * u + 0.4 * v);
        [base, (base * 0.96).clamp(0.0, 1.0), (base * 0.90).clamp(0.0, 1.0)]
    };

    let make_gradient_with_blemish = |cx: f32, cy: f32, blemish_r: f32| -> (Vec<f32>, Vec<f32>) {
        let mut clean = vec![0.0_f32; w * h * 3];
        let mut dirty = vec![0.0_f32; w * h * 3];
        for y in 0..h {
            let v = (y as f32 + 0.5) / h as f32;
            for x in 0..w {
                let u = (x as f32 + 0.5) / w as f32;
                let rgb = diag_grad(u, v);
                let i = (y * w + x) * 3;
                clean[i..i + 3].copy_from_slice(&rgb);
                if (u - cx).hypot(v - cy) < blemish_r {
                    dirty[i] = 0.02;
                    dirty[i + 1] = 0.02;
                    dirty[i + 2] = 0.02;
                } else {
                    dirty[i..i + 3].copy_from_slice(&rgb);
                }
            }
        }
        (clean, dirty)
    };

    // 1. Diagonal-gradient circular Heal (16-tap analytic Poisson-kernel disk solver): MAE < 2.0 LSB!
    let (clean_h, mut buf_h) = make_gradient_with_blemish(0.50, 0.50, 0.06);
    let heal_spot = SpotRemoval {
        id: "heal-diag".to_string(),
        mode: SpotMode::Heal,
        target_x: 0.50,
        target_y: 0.50,
        source_x: 0.74,
        source_y: 0.72,
        radius: 0.08,
        feather: 25.0,
        opacity: 100.0,
        ..Default::default()
    };
    apply_spots_in_place_f32(&mut buf_h, w, h, &[heal_spot]);
    let mut heal_err_sum = 0.0_f64;
    let mut heal_cnt = 0usize;
    for y in 0..h {
        let v = (y as f32 + 0.5) / h as f32;
        for x in 0..w {
            let u = (x as f32 + 0.5) / w as f32;
            if (u - 0.50).hypot(v - 0.50) < 0.06 {
                let i = (y * w + x) * 3;
                for c in 0..3 {
                    heal_err_sum += (buf_h[i + c] - clean_h[i + c]).abs() as f64 * 255.0;
                    heal_cnt += 1;
                }
            }
        }
    }
    let heal_mae_lsb = heal_err_sum / heal_cnt.max(1) as f64;
    assert!(
        heal_mae_lsb < 2.0,
        "Diagonal-gradient 16-tap Poisson Heal MAE must be < 2.0 LSB, got {heal_mae_lsb:.3} LSB"
    );

    // 2. Diagonal-gradient Content-Aware Remove: MAE < 2.5 LSB & ZERO dark smudge!
    let (clean_r, mut buf_r) = make_gradient_with_blemish(0.50, 0.50, 0.065);
    let remove_spot = SpotRemoval {
        id: "remove-diag".to_string(),
        mode: SpotMode::Remove,
        target_x: 0.50,
        target_y: 0.50,
        radius: 0.09,
        feather: 20.0,
        opacity: 100.0,
        seed: Some(42),
        ..Default::default()
    };
    apply_spots_in_place_f32(&mut buf_r, w, h, &[remove_spot]);
    let mut rem_err_sum = 0.0_f64;
    let mut rem_max_dark_err = 0.0_f64;
    let mut rem_cnt = 0usize;
    for y in 0..h {
        let v = (y as f32 + 0.5) / h as f32;
        for x in 0..w {
            let u = (x as f32 + 0.5) / w as f32;
            if (u - 0.50).hypot(v - 0.50) < 0.065 {
                let i = (y * w + x) * 3;
                for c in 0..3 {
                    let diff_lsb = (clean_r[i + c] - buf_r[i + c]) as f64 * 255.0;
                    rem_err_sum += diff_lsb.abs();
                    rem_max_dark_err = rem_max_dark_err.max(diff_lsb);
                    rem_cnt += 1;
                }
            }
        }
    }
    let rem_mae_lsb = rem_err_sum / rem_cnt.max(1) as f64;
    assert!(
        rem_mae_lsb < 2.5 && rem_max_dark_err < 10.0,
        "Diagonal-gradient Remove MAE must be < 2.5 LSB with zero dark smudge (MAE={rem_mae_lsb:.3}, max_dark_err={rem_max_dark_err:.2})"
    );

    // 3. Freeform polyline brushstroke Heal (spot.points.len() >= 2) across diagonal gradient
    let (clean_p, mut buf_p) = make_gradient_with_blemish(0.45, 0.45, 0.035);
    // Add second blemish along the stroke path at (0.55, 0.52)
    for y in 0..h {
        let v = (y as f32 + 0.5) / h as f32;
        for x in 0..w {
            let u = (x as f32 + 0.5) / w as f32;
            if (u - 0.55).hypot(v - 0.52) < 0.035 {
                let i = (y * w + x) * 3;
                buf_p[i] = 0.02;
                buf_p[i + 1] = 0.02;
                buf_p[i + 2] = 0.02;
            }
        }
    }
    let poly_heal = SpotRemoval {
        id: "poly-heal".to_string(),
        mode: SpotMode::Heal,
        target_x: 0.45,
        target_y: 0.45,
        source_x: 0.72,
        source_y: 0.70,
        radius: 0.055,
        feather: 20.0,
        opacity: 100.0,
        points: Some(vec![[0.43, 0.44], [0.50, 0.48], [0.57, 0.53]]),
        ..Default::default()
    };
    apply_spots_in_place_f32(&mut buf_p, w, h, &[poly_heal]);
    let mut poly_err = 0.0_f64;
    let mut poly_cnt = 0usize;
    for &(bx, by) in &[(0.45_f32, 0.45_f32), (0.55, 0.52)] {
        let ix = (bx * w as f32) as usize;
        let iy = (by * h as f32) as usize;
        let i = (iy * w + ix) * 3;
        for c in 0..3 {
            poly_err += (buf_p[i + c] - clean_p[i + c]).abs() as f64 * 255.0;
            poly_cnt += 1;
        }
    }
    let poly_mae = poly_err / poly_cnt as f64;
    assert!(
        poly_mae < 2.5,
        "Freeform polyline Heal MAE must be < 2.5 LSB along stroke blemishes, got {poly_mae:.3}"
    );

    // 4. Freeform polyline brushstroke Clone copies bright donor along entire multi-segment path
    let mut buf_c = vec![0.15_f32; w * h * 3];
    for y in 0..h {
        for x in (w / 2)..w {
            let i = (y * w + x) * 3;
            buf_c[i] = 0.85;
            buf_c[i + 1] = 0.85;
            buf_c[i + 2] = 0.85;
        }
    }
    let poly_clone = SpotRemoval {
        id: "poly-clone".to_string(),
        mode: SpotMode::Clone,
        target_x: 0.20,
        target_y: 0.25,
        source_x: 0.70,
        source_y: 0.25,
        radius: 0.04,
        feather: 10.0,
        opacity: 100.0,
        points: Some(vec![[0.20, 0.25], [0.20, 0.65], [0.35, 0.65]]),
        ..Default::default()
    };
    apply_spots_in_place_f32(&mut buf_c, w, h, &[poly_clone]);
    let p_seg1 = buf_c[((0.45 * h as f32) as usize * w + (0.20 * w as f32) as usize) * 3];
    let p_seg2 = buf_c[((0.65 * h as f32) as usize * w + (0.30 * w as f32) as usize) * 3];
    let p_outside = buf_c[(8 * w + 8) * 3];
    assert!(
        p_seg1 > 0.80 && p_seg2 > 0.80 && (p_outside - 0.15).abs() < 1e-5,
        "Freeform polyline Clone must transfer donor along all segments (seg1={p_seg1:.3}, seg2={p_seg2:.3}, outside={p_outside:.3})"
    );
}

#[test]
fn test_v082_exact_3way_spatial_filter_parameter_parity_with_webgl2_and_ts() {
    // 1. Halation v2: 25-tap weights sum strictly to 1.0000 and outer ring terminates at 1.15 * r
    let total_w: f32 = HALATION_CENTER_WEIGHT
        + HALATION_24_RING_TAPS.iter().map(|t| t.2).sum::<f32>();
    assert!(
        (total_w - 1.0).abs() < 1e-4,
        "Halation 25-tap weights must sum to 1.0000, got {total_w:.6}"
    );
    let max_ring_r = HALATION_24_RING_TAPS
        .iter()
        .map(|t| t.0.hypot(t.1))
        .fold(0.0_f32, f32::max);
    assert!(
        (max_ring_r - 1.15).abs() < 1e-4,
        "Halation outer ring radius must match exact WebGL2/TS 1.15*r, got {max_ring_r:.5}"
    );
    // On a 2000px-wide strip with spread=100%, r1 = 2000 * 0.0032 = 6.4px, outer ring = 7.36px.
    // A pixel 10px away from a bright block must receive ZERO bloom (confirming no 1.65*r over-bloom!).
    let (hw, hh) = (2000usize, 32usize);
    let r1 = halation_radius_f32(hw, hh, 100.0);
    assert!((r1 - 6.4).abs() < 1e-4);
    let mut hbuf = vec![0.08_f32; hw * hh * 3];
    for y in 14..18 {
        for x in 1000..1004 {
            let i = (y * hw + x) * 3;
            hbuf[i] = 1.0;
            hbuf[i + 1] = 1.0;
            hbuf[i + 2] = 1.0;
        }
    }
    apply_halation_f32(&mut hbuf, hw, hh, 90.0, 82.0, 100.0);
    let inside_outer = hbuf[(16 * hw + 1009) * 3]; // 6px from x=1003 (< 7.36px)
    let past_outer = hbuf[(16 * hw + 1013) * 3]; // 10px from x=1003 (> 7.36px, < old 10.56px!)
    assert!(
        inside_outer > 0.085 && (past_outer - 0.08).abs() < 1e-6,
        "Halation must bloom inside 1.15*r (6px={inside_outer:.4}) and stop cleanly past 1.15*r (10px={past_outer:.4})"
    );

    // 2. Clarity v2: negative Clarity smoothly softens subtle skin/micro-contrast (ungated!)
    //    while positive Clarity gates micro-noise below 0.012.
    let (cw, ch) = (64usize, 64usize);
    let mut subtle_skin = RgbImage::new(cw as u32, ch as u32);
    for y in 0..ch {
        for x in 0..cw {
            // Subtle +/- 3 LSB (~0.0118) 2px skin texture around mid-tone 132
            let v = if ((x / 2) + (y / 2)) % 2 == 0 {
                135u8
            } else {
                129u8
            };
            subtle_skin.put_pixel(x as u32, y as u32, Rgb([v, v, v]));
        }
    }
    let orig_spread =
        (subtle_skin.get_pixel(32, 32).0[0] as i32 - subtle_skin.get_pixel(34, 32).0[0] as i32)
            .abs();
    let neg_cl = apply_edits_to_image_owned(
        DynamicImage::ImageRgb8(subtle_skin.clone()),
        &EditSettings {
            process_version: 2,
            clarity: -100.0,
            ..Default::default()
        },
    )
    .into_rgb8();
    let neg_spread =
        (neg_cl.get_pixel(32, 32).0[0] as i32 - neg_cl.get_pixel(34, 32).0[0] as i32).abs();
    assert!(
        neg_spread < orig_spread,
        "Negative Clarity v2 must smoothly soften subtle skin detail without noise-gate blocking (orig={orig_spread}, after={neg_spread})"
    );
    let pos_cl = apply_edits_to_image_owned(
        DynamicImage::ImageRgb8(subtle_skin),
        &EditSettings {
            process_version: 2,
            clarity: 100.0,
            ..Default::default()
        },
    )
    .into_rgb8();
    let pos_spread =
        (pos_cl.get_pixel(32, 32).0[0] as i32 - pos_cl.get_pixel(34, 32).0[0] as i32).abs();
    assert!(
        pos_spread <= orig_spread + 1,
        "Positive Clarity v2 must gate sub-floor micro-noise (orig={orig_spread}, pos={pos_spread})"
    );

    // 3. Texture v2: exact 1.60 gain + positive-only micro-noise gate smoothstep(0.008, 0.022, dl)
    let (v2_pos_noise, _, _) =
        apply_texture_v2_px(0.5, 0.5, 0.5, (0.505, 0.505, 0.505), (0.5, 0.5, 0.5), 100.0);
    assert!(
        (v2_pos_noise - 0.5).abs() < 1e-6,
        "Texture v2 > 0 must gate dl=0.005 < 0.008 to zero, got {v2_pos_noise:.6}"
    );
    let (v2_neg_smooth, _, _) =
        apply_texture_v2_px(0.5, 0.5, 0.5, (0.505, 0.505, 0.505), (0.5, 0.5, 0.5), -100.0);
    assert!(
        v2_neg_smooth < 0.495,
        "Texture v2 < 0 must stay ungated for subtle skin smoothing, got {v2_neg_smooth:.6}"
    );
    let (v1_tex, _, _) =
        apply_texture_px(0.5, 0.5, 0.5, (0.54, 0.54, 0.54), (0.50, 0.50, 0.50), 100.0);
    let (v2_tex, _, _) =
        apply_texture_v2_px(0.5, 0.5, 0.5, (0.54, 0.54, 0.54), (0.50, 0.50, 0.50), 100.0);
    let expected_v2_delta = 0.04 * 1.60 * (-(0.04_f32 / 0.22).powi(2)).exp();
    assert!(
        (v2_tex - (0.5 + expected_v2_delta)).abs() < 1e-5 && v2_tex > v1_tex,
        "Texture v2 must apply exact 1.60 gain (got {v2_tex:.6}, expected {:.6}, v1={v1_tex:.6})",
        0.5 + expected_v2_delta
    );

    // 4. Sharpness v2: asymmetric tone-tapered halo clamps + safe_delta channel-clipping guard
    let (sw, sh) = (64usize, 64usize);
    let mut edge_img = RgbImage::new(sw as u32, sh as u32);
    for y in 0..sh {
        for x in 0..sw {
            // Sharp step from dark shadow (20) to bright near-clipping warm highlight (248, 120, 90)
            let px = if x < 32 {
                Rgb([20, 20, 20])
            } else {
                Rgb([248, 120, 90])
            };
            edge_img.put_pixel(x as u32, y as u32, px);
        }
    }
    let sharp_out = apply_edits_to_image_owned(
        DynamicImage::ImageRgb8(edge_img),
        &EditSettings {
            process_version: 2,
            sharpness: 100.0,
            ..Default::default()
        },
    )
    .into_rgb8();
    let dark_edge = sharp_out.get_pixel(31, 32).0;
    let bright_edge = sharp_out.get_pixel(32, 32).0;
    // Shadow side (20/255 = 0.078): neg_limit ~ 0.039 * 255 = 10 LSB, and safe_delta caps near black!
    let dark_drop = 20_i32 - dark_edge[0] as i32;
    assert!(
        dark_drop > 0 && dark_drop <= 12,
        "Sharpness v2 shadow-tapered neg_limit must bound dark halo <= 12 LSB, got drop={dark_drop}"
    );
    // Bright near-clipping side (R=248 -> 1-maxC = 7/255): safe_delta must prevent huge green/blue jump!
    let green_jump = bright_edge[1] as i32 - 120;
    assert!(
        green_jump > 0 && green_jump <= 11,
        "Sharpness v2 safe_delta channel-clipping guard must cap bright halo near maxC=248 (green_jump={green_jump})"
    );

    // 5. DCP Dehaze v2: exact compute_adaptive_atmospheric_light blend matching WebGL2 & TS
    assert!((compute_adaptive_atmospheric_light(0.50) - 0.9215).abs() < 1e-6);
    assert!((compute_adaptive_atmospheric_light(0.96) - 0.96).abs() < 1e-6);
    assert!((compute_adaptive_atmospheric_light(1.00) - 0.967).abs() < 1e-6);
    let dh_edits = EditSettings {
        process_version: 2,
        dehaze: 70.0,
        ..Default::default()
    };
    let patch_rgb = [0.48_f32, 0.54, 0.62];
    let (pr, pg, pb) = apply_dcp_dehaze_px(patch_rgb[0], patch_rgb[1], patch_rgb[2], 0.48, 70.0);
    let p8_in = Rgb([
        (patch_rgb[0] * 255.0).round() as u8,
        (patch_rgb[1] * 255.0).round() as u8,
        (patch_rgb[2] * 255.0).round() as u8,
    ]);
    let p8_out = apply_edits_to_image_owned(
        DynamicImage::ImageRgb8(RgbImage::from_pixel(32, 32, p8_in)),
        &dh_edits,
    )
    .into_rgb8();
    let c8 = p8_out.get_pixel(16, 16).0;
    for (ch, exp) in [pr, pg, pb].iter().enumerate() {
        assert!(
            (c8[ch] as f32 / 255.0 - exp).abs() <= 2.0 / 255.0,
            "DCP Dehaze v2 exact atm_a parity mismatch ch={ch}: expected {exp:.5}, got {:.5}",
            c8[ch] as f32 / 255.0
        );
    }
}

#[test]
fn test_sprint4_pre_grain_local_masks_7_adjustments_sub_masks_and_legacy_json() {
    // 1. Pre-Grain Local Mask Ordering: local Exposure +2 EV + Film Grain must NEVER amplify grain!
    let (w, h) = (96u32, 96u32);
    let dark_plate = RgbImage::from_pixel(w, h, Rgb([72, 72, 72]));
    let exp_mask = MaskLayer {
        id: "pre-grain-exp".to_string(),
        name: "Left +2 EV".to_string(),
        mask_type: MaskType::Linear,
        enabled: true,
        start_x: 0.48,
        start_y: 0.5,
        end_x: 0.52,
        end_y: 0.5,
        adjustments: MaskAdjustments {
            exposure: 2.0,
            ..Default::default()
        },
        ..Default::default()
    };

    let v2_out = apply_edits_to_image_owned(
        DynamicImage::ImageRgb8(dark_plate.clone()),
        &EditSettings {
            process_version: 2,
            grain_amount: 85.0,
            grain_size: 25.0,
            masks: vec![exp_mask.clone()],
            ..Default::default()
        },
    )
    .into_rgb8();

    let v1_out = apply_edits_to_image_owned(
        DynamicImage::ImageRgb8(dark_plate),
        &EditSettings {
            process_version: 1,
            grain_amount: 85.0,
            grain_size: 25.0,
            masks: vec![exp_mask],
            ..Default::default()
        },
    )
    .into_rgb8();

    let region_luma_var = |img: &RgbImage, x0: u32, x1: u32, y0: u32, y1: u32| -> (f64, f64) {
        let mut vals = Vec::new();
        for y in y0..y1 {
            for x in x0..x1 {
                let p = img.get_pixel(x, y).0;
                let l = 0.2126 * p[0] as f64 + 0.7152 * p[1] as f64 + 0.0722 * p[2] as f64;
                vals.push(l);
            }
        }
        let mean = vals.iter().sum::<f64>() / vals.len() as f64;
        let var = vals.iter().map(|v| (v - mean).powi(2)).sum::<f64>() / vals.len() as f64;
        (mean, var)
    };

    let (v2_mean_in, v2_var_in) = region_luma_var(&v2_out, 8, 40, 8, 88);
    let (_, v1_var_in) = region_luma_var(&v1_out, 8, 40, 8, 88);
    // Natural unmasked grain reference at the exact post-mask lifted luminance level
    let lifted_u8 = v2_mean_in.round().clamp(0.0, 255.0) as u8;
    let natural_grain_ref = apply_edits_to_image_owned(
        DynamicImage::ImageRgb8(RgbImage::from_pixel(w, h, Rgb([lifted_u8, lifted_u8, lifted_u8]))),
        &EditSettings {
            process_version: 2,
            grain_amount: 85.0,
            grain_size: 25.0,
            ..Default::default()
        },
    )
    .into_rgb8();
    let (_, natural_var) = region_luma_var(&natural_grain_ref, 8, 40, 8, 88);

    assert!(
        v2_mean_in > 125.0,
        "Local +2 EV linear mask must lift RGB(72) well above 125, got {v2_mean_in:.2}"
    );
    assert!(
        (v2_var_in - natural_var).abs() <= natural_var * 0.15 + 4.0,
        "Pre-grain local +2 EV must match natural grain variance (v2={v2_var_in:.2}, ref={natural_var:.2})"
    );
    assert!(
        v2_var_in < v1_var_in * 0.75,
        "Pre-grain v2 variance ({v2_var_in:.2}) must be strictly lower than post-grain amplified v1 variance ({v1_var_in:.2})"
    );

    // 2. Sprint 1 Linear-Light Local Exposure, White-Anchored Log2 Highlights, Perceptual-Toe Shadows
    let (er, eg, eb) = apply_local_mask_adjustments(
        0.5,
        0.5,
        0.5,
        &MaskAdjustments {
            exposure: 1.0,
            ..Default::default()
        },
        None,
    );
    let expected_ev1 = linear_to_srgb(srgb_to_linear(0.5) * 2.0);
    assert!(
        (er - expected_ev1).abs() < 0.01 && (eg - expected_ev1).abs() < 0.01 && (eb - expected_ev1).abs() < 0.01,
        "Local v2 +1 EV exposure must match linear-light 2^EV: expected {expected_ev1:.5}, got ({er:.5},{eg:.5},{eb:.5})"
    );

    let (hw, _, _) = apply_local_mask_adjustments(
        1.0,
        1.0,
        1.0,
        &MaskAdjustments {
            highlights: -100.0,
            ..Default::default()
        },
        None,
    );
    let (hmid, _, _) = apply_local_mask_adjustments(
        0.82,
        0.82,
        0.82,
        &MaskAdjustments {
            highlights: -100.0,
            ..Default::default()
        },
        None,
    );
    assert!(
        hw > 0.78 && hmid < 0.78 && hw > hmid,
        "White-anchored log2 local Highlights -100 must keep pure white anchored ({hw:.4}) above pulled mid-highlights ({hmid:.4})"
    );

    let (sb_black, _, _) = apply_local_mask_adjustments(
        0.0,
        0.0,
        0.0,
        &MaskAdjustments {
            shadows: 100.0,
            ..Default::default()
        },
        None,
    );
    let (sb_dark, _, _) = apply_local_mask_adjustments(
        0.20,
        0.20,
        0.20,
        &MaskAdjustments {
            shadows: 100.0,
            ..Default::default()
        },
        None,
    );
    assert_eq!(sb_black, 0.0, "Perceptual-toe local Shadows must keep pure black anchored at 0.0");
    assert!(sb_dark > 0.28, "Local Shadows +100 must lift 0.20 shadows significantly, got {sb_dark:.4}");

    // 3. All 7 Expanded MaskAdjustments: whites, blacks, dehaze, vibrance, hue_shift, texture, denoise
    let (w_hi, _, _) = apply_local_mask_adjustments(
        0.75,
        0.75,
        0.75,
        &MaskAdjustments {
            whites: 60.0,
            ..Default::default()
        },
        None,
    );
    let (w_lo, _, _) = apply_local_mask_adjustments(
        0.15,
        0.15,
        0.15,
        &MaskAdjustments {
            whites: 60.0,
            ..Default::default()
        },
        None,
    );
    assert!(w_hi > 0.84 && (w_lo - 0.15).abs() < 0.01, "Local whites must lift brights ({w_hi:.4}) without shifting shadows ({w_lo:.4})");

    let (bk_lo, _, _) = apply_local_mask_adjustments(
        0.15,
        0.15,
        0.15,
        &MaskAdjustments {
            blacks: -80.0,
            ..Default::default()
        },
        None,
    );
    let (bk_hi, _, _) = apply_local_mask_adjustments(
        0.85,
        0.85,
        0.85,
        &MaskAdjustments {
            blacks: -80.0,
            ..Default::default()
        },
        None,
    );
    assert!(bk_lo < 0.10 && (bk_hi - 0.85).abs() < 0.005, "Local blacks must deepen shadows ({bk_lo:.4}) without shifting highlights ({bk_hi:.4})");

    let (dh_r, dh_g, dh_b) = apply_local_mask_adjustments(
        0.62,
        0.65,
        0.70,
        &MaskAdjustments {
            dehaze: 80.0,
            ..Default::default()
        },
        None,
    );
    let base_chroma = 0.70 - 0.62;
    let dh_chroma = dh_r.max(dh_g).max(dh_b) - dh_r.min(dh_g).min(dh_b);
    assert!(dh_chroma > base_chroma, "Local dehaze must boost hazy chroma ({dh_chroma:.4} vs {base_chroma:.4})");

    let (vb_r, _vb_g, vb_b) = apply_local_mask_adjustments(
        0.35,
        0.45,
        0.60,
        &MaskAdjustments {
            vibrance: 80.0,
            ..Default::default()
        },
        None,
    );
    let (vs_r, _vs_g, vs_b) = apply_local_mask_adjustments(
        0.72,
        0.52,
        0.42,
        &MaskAdjustments {
            vibrance: 80.0,
            ..Default::default()
        },
        None,
    );
    let blue_boost = (vb_b - vb_r) - (0.60 - 0.35);
    let skin_boost = (vs_r - vs_b) - (0.72 - 0.42);
    assert!(
        blue_boost > 0.08 && blue_boost > skin_boost * 1.5,
        "Local skin-protected vibrance must boost muted blue ({blue_boost:.4}) much more than skin ({skin_boost:.4})"
    );

    let (hr, hg, hb) = apply_local_mask_adjustments(
        0.85,
        0.15,
        0.15,
        &MaskAdjustments {
            hue_shift: 120.0,
            ..Default::default()
        },
        None,
    );
    assert!(hg > 0.80 && hr < 0.20 && hb < 0.20, "Local hue_shift +120 deg must rotate red to green, got ({hr:.3},{hg:.3},{hb:.3})");

    // Local spatial Texture (+80) and Denoise (90) via full pipeline
    let mut bar_noise_img = RgbImage::new(64, 64);
    for y in 0..64 {
        for x in 0..64 {
            let v = if y < 32 {
                // 4px cosine bars for local Texture
                let f = 0.50 + 0.08 * (x as f32 * std::f32::consts::FRAC_PI_2).cos();
                (f * 255.0).round() as u8
            } else {
                // 1px checkerboard noise for local Denoise
                if (x + y) % 2 == 0 { 112 } else { 144 }
            };
            bar_noise_img.put_pixel(x, y, Rgb([v, v, v]));
        }
    }
    let tex_mask = MaskLayer {
        id: "loc-tex".to_string(),
        mask_type: MaskType::Linear,
        start_x: 0.48,
        start_y: 0.5,
        end_x: 0.52,
        end_y: 0.5,
        adjustments: MaskAdjustments {
            texture: 85.0,
            ..Default::default()
        },
        ..Default::default()
    };
    let tex_out = apply_edits_to_image_owned(
        DynamicImage::ImageRgb8(bar_noise_img.clone()),
        &EditSettings {
            masks: vec![tex_mask],
            ..Default::default()
        },
    )
    .into_rgb8();
    let orig_bar = (bar_noise_img.get_pixel(16, 16).0[0] as i32 - bar_noise_img.get_pixel(18, 16).0[0] as i32).abs();
    let masked_bar = (tex_out.get_pixel(16, 16).0[0] as i32 - tex_out.get_pixel(18, 16).0[0] as i32).abs();
    let unmasked_bar = (tex_out.get_pixel(48, 16).0[0] as i32 - tex_out.get_pixel(50, 16).0[0] as i32).abs();
    assert!(masked_bar > orig_bar, "Local texture=+85 must boost bar contrast inside mask ({masked_bar} vs {orig_bar})");
    assert_eq!(unmasked_bar, orig_bar, "Unmasked side must stay untouched");

    let dn_mask = MaskLayer {
        id: "loc-dn".to_string(),
        mask_type: MaskType::Linear,
        start_x: 0.48,
        start_y: 0.5,
        end_x: 0.52,
        end_y: 0.5,
        adjustments: MaskAdjustments {
            denoise: 95.0,
            ..Default::default()
        },
        ..Default::default()
    };
    let dn_out = apply_edits_to_image_owned(
        DynamicImage::ImageRgb8(bar_noise_img),
        &EditSettings {
            masks: vec![dn_mask],
            ..Default::default()
        },
    )
    .into_rgb8();
    let (_, dn_var_in) = region_luma_var(&dn_out, 6, 26, 38, 58);
    let (_, dn_var_out) = region_luma_var(&dn_out, 38, 58, 38, 58);
    assert!(
        dn_var_in < dn_var_out * 0.25,
        "Local denoise=95 must sharply suppress noise inside mask ({dn_var_in:.2}) vs unmasked ({dn_var_out:.2})"
    );

    // 4. Composable Sub-Masks: Add (Brush) + Subtract (Radial hole) + Intersect (Linear top half)
    let composed = MaskLayer {
        id: "composed-1".to_string(),
        name: "Donut Top Half + Brush Tab".to_string(),
        mask_type: MaskType::Radial,
        center_x: 0.50,
        center_y: 0.50,
        radius_x: 0.30,
        radius_y: 0.30,
        feather: 0.0,
        sub_masks: vec![
            MaskSubComponent {
                id: "sub-add".to_string(),
                op: MaskSubOp::Add,
                mask_type: MaskSubType::Brush,
                brush_strokes: vec![BrushStrokeSegment {
                    x0: 0.12,
                    y0: 0.25,
                    x1: 0.12,
                    y1: 0.25,
                    radius: 0.08,
                    feather: 0.0,
                    flow: 100.0,
                    erase: false,
                }],
                ..Default::default()
            },
            MaskSubComponent {
                id: "sub-sub".to_string(),
                op: MaskSubOp::Subtract,
                mask_type: MaskSubType::Radial,
                center_x: 0.50,
                center_y: 0.50,
                radius_x: 0.12,
                radius_y: 0.12,
                feather: 0.0,
                ..Default::default()
            },
            MaskSubComponent {
                id: "sub-int".to_string(),
                op: MaskSubOp::Intersect,
                mask_type: MaskSubType::Linear,
                start_x: 0.50,
                start_y: 0.45,
                end_x: 0.50,
                end_y: 0.55,
                ..Default::default()
            },
        ],
        adjustments: MaskAdjustments {
            exposure: 1.5,
            ..Default::default()
        },
        ..Default::default()
    };
    assert!(evaluate_mask_alpha(&composed, 0.12, 0.25, 0.5, 0.5, 0.5) > 0.99, "Add Brush sub-mask must cover (0.12, 0.25)");
    assert!(evaluate_mask_alpha(&composed, 0.50, 0.50, 0.5, 0.5, 0.5) < 0.01, "Subtract Radial sub-mask must carve hole at center");
    assert!(evaluate_mask_alpha(&composed, 0.50, 0.30, 0.5, 0.5, 0.5) > 0.99, "Top ring inside Intersect Linear must stay active");
    assert!(evaluate_mask_alpha(&composed, 0.50, 0.70, 0.5, 0.5, 0.5) < 0.01, "Bottom ring outside Intersect Linear must be zeroed");

    // 5. Legacy JSON backward-compatibility + camelCase roundtrip for all Sprint 4 fields
    let legacy_json = r#"{
        "exposure": 0.25,
        "masks": [{
            "id": "m-old",
            "name": "Old Mask",
            "type": "radial",
            "enabled": true,
            "adjustments": { "exposure": 0.5, "clarity": 10.0 }
        }]
    }"#;
    let parsed_legacy: EditSettings = serde_json::from_str(legacy_json).expect("legacy JSON must parse");
    assert_eq!(parsed_legacy.lens_ca_blue, 0.0);
    assert_eq!(parsed_legacy.lens_defringe_green, 0.0);
    assert!(parsed_legacy.masks[0].sub_masks.is_empty());
    let la = parsed_legacy.masks[0].adjustments;
    assert_eq!(la.whites, 0.0);
    assert_eq!(la.blacks, 0.0);
    assert_eq!(la.texture, 0.0);
    assert_eq!(la.dehaze, 0.0);
    assert_eq!(la.vibrance, 0.0);
    assert_eq!(la.denoise, 0.0);
    assert_eq!(la.hue_shift, 0.0);
    assert!(EditSettings::default().is_identity());

    let rt_json = serde_json::to_value(&composed).unwrap();
    assert_eq!(rt_json["subMasks"][0]["op"], "add");
    assert_eq!(rt_json["subMasks"][1]["op"], "subtract");
    assert_eq!(rt_json["subMasks"][2]["op"], "intersect");
    assert!(rt_json["adjustments"].as_object().unwrap().contains_key("hueShift"));
    let rt_back: MaskLayer = serde_json::from_value(rt_json).unwrap();
    assert_eq!(rt_back, composed);

    // 6. Exact 3-way Local Mask WB (linear luminance-conserving), Koschmieder DCP Dehaze & Scaled Local Denoise
    let (wb_r, wb_g, wb_b) = apply_local_mask_adjustments(
        0.5,
        0.5,
        0.5,
        &MaskAdjustments {
            temperature: 60.0,
            tint: 50.0,
            ..Default::default()
        },
        None,
    );
    let wb_lin_y = 0.2126 * srgb_to_linear(wb_r)
        + 0.7152 * srgb_to_linear(wb_g)
        + 0.0722 * srgb_to_linear(wb_b);
    let base_lin_y = srgb_to_linear(0.5);
    assert!(
        (wb_lin_y - base_lin_y).abs() < 0.002 && wb_r > wb_b && wb_g < wb_r,
        "Local v2 linear WB must conserve luminance on neutral gray (got Y={wb_lin_y:.5} vs {base_lin_y:.5}) while warming + adding magenta"
    );

    // Koschmieder DCP Dehaze: positive removes haze (darkens hazy gray toward deep contrast), negative adds milky haze
    let (dh_pos_r, dh_pos_g, dh_pos_b) = apply_local_mask_adjustments(
        0.65,
        0.68,
        0.72,
        &MaskAdjustments {
            dehaze: 80.0,
            ..Default::default()
        },
        None,
    );
    let (dh_neg_r, dh_neg_g, dh_neg_b) = apply_local_mask_adjustments(
        0.40,
        0.42,
        0.45,
        &MaskAdjustments {
            dehaze: -80.0,
            ..Default::default()
        },
        None,
    );
    let expected_t = (1.0_f32 - 0.72 * 0.80 * (0.65 / 0.96)).clamp(0.24, 1.0);
    let exp_rr = ((0.65 - 0.96) / expected_t + 0.96).clamp(0.0, 1.0);
    let exp_rg = ((0.68 - 0.96) / expected_t + 0.96).clamp(0.0, 1.0);
    let exp_rb = ((0.72 - 0.96) / expected_t + 0.96).clamp(0.0, 1.0);
    let exp_lum = 0.2126 * exp_rr + 0.7152 * exp_rg + 0.0722 * exp_rb;
    let exp_r = (exp_lum + (exp_rr - exp_lum) * (1.0 + 0.80 * 0.16)).clamp(0.0, 1.0);
    assert!(
        (dh_pos_r - exp_r).abs() < 1e-4 && dh_pos_r < 0.65 && dh_pos_b > dh_pos_r,
        "Local Koschmieder DCP Dehaze +80 must match WebGL2 formula exactly: got ({dh_pos_r:.5},{dh_pos_g:.5},{dh_pos_b:.5}), expected R={exp_r:.5}"
    );
    assert!(
        dh_neg_r > 0.55 && dh_neg_g > 0.55 && dh_neg_b > 0.55,
        "Local Koschmieder DCP Dehaze -80 must lift shadows toward milky atmospheric haze, got ({dh_neg_r:.4},{dh_neg_g:.4},{dh_neg_b:.4})"
    );
}
