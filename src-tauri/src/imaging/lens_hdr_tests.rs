use std::collections::HashSet;

use super::*;

fn smooth_ramp_f32(w: usize, h: usize) -> Vec<f32> {
    let mut buf = Vec::with_capacity(w * h * 3);
    for y in 0..h {
        let fy = y as f32 / (h.saturating_sub(1).max(1) as f32);
        for x in 0..w {
            let fx = x as f32 / (w.saturating_sub(1).max(1) as f32);
            buf.push(fx);
            buf.push(0.5 * fx + 0.5 * fy);
            buf.push(1.0 - fy);
        }
    }
    buf
}

#[test]
fn identity_settings_preserve_f32_gradient_within_1e6() {
    let (w, h) = (64, 48);
    let original = smooth_ramp_f32(w, h);
    let mut buf = original.clone();
    let edits = EditSettings::default();

    apply_lens_warp_f32(&mut buf, w, h, &edits);

    for (i, (&a, &b)) in original.iter().zip(buf.iter()).enumerate() {
        assert!(
            (a - b).abs() < 1e-6,
            "identity mismatch at sample {i}: expected {a}, got {b}"
        );
    }
}

#[test]
fn barrel_distortion_and_vignette_preserve_16bit_tonal_levels() {
    let (w, h) = (1024, 16);
    let mut buf = Vec::with_capacity(w * h * 3);
    for _y in 0..h {
        for x in 0..w {
            let t = x as f32 / (w - 1) as f32;
            buf.push(t);
            buf.push(t);
            buf.push(t);
        }
    }
    let edits = EditSettings {
        lens_distortion: -28.0,
        lens_distortion_k2: 12.0,
        lens_vignette: 45.0,
        ..Default::default()
    };

    apply_lens_corrections_f32(&mut buf, w, h, &edits);

    assert!(buf.iter().all(|v| v.is_finite() && (0.0..=1.0).contains(v)));
    let unique_r: HashSet<u16> = buf
        .chunks_exact(3)
        .map(|px| (px[0].clamp(0.0, 1.0) * 65_535.0).round() as u16)
        .collect();
    assert!(
        unique_r.len() > 256,
        "barrel distortion + vignette must preserve > 256 unique u16 levels, got {}",
        unique_r.len()
    );
}

#[test]
fn chromatic_aberration_shifts_red_blue_symmetrically_without_nan() {
    let (w, h) = (65, 65);
    let mut buf = vec![0.0_f32; w * h * 3];
    // Symmetric radial Gaussian dot centered at (32, 32)
    for y in 0..h {
        let dy = (y as f32 - 32.0) / 10.0;
        for x in 0..w {
            let dx = (x as f32 - 32.0) / 10.0;
            let v = (-(dx * dx + dy * dy)).exp();
            let o = (y * w + x) * 3;
            buf[o] = v;
            buf[o + 1] = v;
            buf[o + 2] = v;
        }
    }
    let edits = EditSettings {
        lens_chromatic_aberration: 80.0,
        ..Default::default()
    };

    apply_lens_warp_f32(&mut buf, w, h, &edits);

    assert!(buf.iter().all(|v| v.is_finite() && (0.0..=1.0).contains(v)));

    // Left/right and top/bottom symmetry around center (32, 32)
    for offset in 1..28 {
        let left = (32 * w + (32 - offset)) * 3;
        let right = (32 * w + (32 + offset)) * 3;
        for c in 0..3 {
            assert!(
                (buf[left + c] - buf[right + c]).abs() < 1e-5,
                "CA horizontal asymmetry at offset {offset} ch {c}: {} vs {}",
                buf[left + c],
                buf[right + c]
            );
        }
    }

    // Positive CA scales R outward (samples further out -> dimmer on falling slope) and B inward (brighter)
    let probe = (32 * w + 44) * 3;
    assert!(
        buf[probe + 2] > buf[probe + 1] && buf[probe + 1] > buf[probe],
        "expected B > G > R on falling radial slope under positive CA, got R={} G={} B={}",
        buf[probe],
        buf[probe + 1],
        buf[probe + 2]
    );
}

#[test]
fn unconstrained_distortion_returns_black_for_out_of_bounds_corners() {
    let (w, h) = (32, 32);
    let mut buf = vec![0.8_f32; w * h * 3];
    let edits = EditSettings {
        lens_distortion: 100.0,
        lens_constrain_crop: false,
        ..Default::default()
    };

    apply_lens_warp_f32(&mut buf, w, h, &edits);

    assert_eq!(buf[0], 0.0);
    assert_eq!(buf[1], 0.0);
    assert_eq!(buf[2], 0.0);
    let center = ((h / 2) * w + (w / 2)) * 3;
    assert!((buf[center] - 0.8).abs() < 1e-5);
}

#[test]
fn independent_red_blue_tca_channels_scale_independently() {
    let (w, h) = (65, 65);
    let mut base = vec![0.0_f32; w * h * 3];
    for y in 0..h {
        let dy = (y as f32 - 32.0) / 10.0;
        for x in 0..w {
            let dx = (x as f32 - 32.0) / 10.0;
            let v = (-(dx * dx + dy * dy)).exp();
            let o = (y * w + x) * 3;
            base[o] = v;
            base[o + 1] = v;
            base[o + 2] = v;
        }
    }

    // 1. Blue-only TCA (lens_chromatic_aberration = 0, lens_ca_blue = +80): R == G, B shifts outward (< G on falling slope)
    let mut blue_only = base.clone();
    let blue_edits = EditSettings {
        lens_chromatic_aberration: 0.0,
        lens_ca_blue: 80.0,
        ..Default::default()
    };
    assert!(blue_edits.has_lens_edits());
    apply_lens_warp_f32(&mut blue_only, w, h, &blue_edits);
    let probe = (32 * w + 44) * 3;
    assert!(
        (blue_only[probe] - blue_only[probe + 1]).abs() < 1e-5,
        "Blue-only TCA must keep Red aligned with Green: R={} G={}",
        blue_only[probe],
        blue_only[probe + 1]
    );
    assert!(
        blue_only[probe + 2] < blue_only[probe + 1] - 0.002,
        "Positive lens_ca_blue must shift Blue outward (dimmer on falling slope): B={} G={}",
        blue_only[probe + 2],
        blue_only[probe + 1]
    );

    // 2. Same-sign independent R & B TCA (+70, +70): BOTH R and B shift outward together!
    let mut both_pos = base;
    apply_lens_warp_f32(
        &mut both_pos,
        w,
        h,
        &EditSettings {
            lens_chromatic_aberration: 70.0,
            lens_ca_blue: 70.0,
            ..Default::default()
        },
    );
    assert!(
        both_pos[probe] < both_pos[probe + 1] - 0.002
            && both_pos[probe + 2] < both_pos[probe + 1] - 0.002
            && (both_pos[probe] - both_pos[probe + 2]).abs() < 1e-5,
        "Equal same-sign R/B TCA must shift R and B identically outward: R={} G={} B={}",
        both_pos[probe],
        both_pos[probe + 1],
        both_pos[probe + 2]
    );
}

#[test]
fn split_purple_green_defringe_isolates_channels_and_spares_foliage_and_fabric() {
    let chroma = |r: f32, g: f32, b: f32| r.max(g.max(b)) - r.min(g.min(b));

    let make_edge = |fringe: [f32; 3]| -> Vec<f32> {
        let mut buf = vec![0.0_f32; 32 * 32 * 3];
        for y in 0..32 {
            for x in 0..32 {
                let px = if x < 16 {
                    [0.05, 0.05, 0.05]
                } else if x == 16 {
                    fringe
                } else {
                    [0.96, 0.96, 0.96]
                };
                let o = (y * 32 + x) * 3;
                buf[o] = px[0];
                buf[o + 1] = px[1];
                buf[o + 2] = px[2];
            }
        }
        buf
    };

    let purple_fringe = [0.85_f32, 0.20, 0.85];
    let green_fringe = [0.20_f32, 0.85, 0.20];
    let idx = (16 * 32 + 16) * 3;

    // Purple slider ONLY removes purple fringe and spares green fringe!
    let mut p_on_purple = make_edge(purple_fringe);
    let mut p_on_green = make_edge(green_fringe);
    let purple_only = EditSettings {
        process_version: 2,
        lens_defringe: 100.0,
        lens_defringe_green: 0.0,
        ..Default::default()
    };
    apply_lens_corrections_f32(&mut p_on_purple, 32, 32, &purple_only);
    apply_lens_corrections_f32(&mut p_on_green, 32, 32, &purple_only);
    assert!(
        chroma(p_on_purple[idx], p_on_purple[idx + 1], p_on_purple[idx + 2]) < 0.10,
        "Purple defringe must neutralize backlit purple fringe"
    );
    assert!(
        chroma(p_on_green[idx], p_on_green[idx + 1], p_on_green[idx + 2]) > 0.64,
        "Purple defringe alone must spare backlit green fringe"
    );

    // Green slider ONLY removes green fringe and spares purple fringe!
    let mut g_on_green = make_edge(green_fringe);
    let mut g_on_purple = make_edge(purple_fringe);
    let green_only = EditSettings {
        process_version: 2,
        lens_defringe: 0.0,
        lens_defringe_green: 100.0,
        ..Default::default()
    };
    apply_lens_corrections_f32(&mut g_on_green, 32, 32, &green_only);
    apply_lens_corrections_f32(&mut g_on_purple, 32, 32, &green_only);
    assert!(
        chroma(g_on_green[idx], g_on_green[idx + 1], g_on_green[idx + 2]) < 0.10,
        "Green defringe must neutralize backlit green fringe"
    );
    assert!(
        chroma(g_on_purple[idx], g_on_purple[idx + 1], g_on_purple[idx + 2]) > 0.64,
        "Green defringe alone must spare backlit purple fringe"
    );

    // Flat green foliage & real purple fabric remain 100% spared even with BOTH sliders at 100!
    let both_max = EditSettings {
        process_version: 2,
        lens_defringe: 100.0,
        lens_defringe_green: 100.0,
        ..Default::default()
    };
    for (name, swatch) in [
        ("flat green foliage", [0.22_f32, 0.68, 0.24]),
        ("real purple fabric", [0.76_f32, 0.20, 0.78]),
    ] {
        let mut flat: Vec<f32> = swatch.into_iter().cycle().take(32 * 32 * 3).collect();
        apply_lens_corrections_f32(&mut flat, 32, 32, &both_max);
        let retain = chroma(flat[idx], flat[idx + 1], flat[idx + 2])
            / chroma(swatch[0], swatch[1], swatch[2]);
        assert!(
            retain >= 0.99,
            "{name} must retain >= 99% chroma under max split defringe, got {:.2}%",
            retain * 100.0
        );
    }
}

#[test]
fn sunlit_solid_green_leaf_edge_against_bright_sky_preserves_foliage_chroma() {
    let chroma = |r: f32, g: f32, b: f32| r.max(g.max(b)) - r.min(g.min(b));
    let leaf = [0.22_f32, 0.70, 0.25];
    let sky = [0.96_f32, 0.96, 0.98];

    // Left half (x < 16): sunlit solid green leaf; Right half (x >= 16): bright sky
    let mut leaf_vs_sky = vec![0.0_f32; 32 * 32 * 3];
    for y in 0..32 {
        for x in 0..32 {
            let px = if x < 16 { leaf } else { sky };
            let o = (y * 32 + x) * 3;
            leaf_vs_sky[o] = px[0];
            leaf_vs_sky[o + 1] = px[1];
            leaf_vs_sky[o + 2] = px[2];
        }
    }

    let green_80 = EditSettings {
        process_version: 2,
        lens_defringe_green: 80.0,
        ..Default::default()
    };
    apply_lens_corrections_f32(&mut leaf_vs_sky, 32, 32, &green_80);

    // Boundary leaf pixel at x = 15 (immediately adjacent to bright sky!) must retain >= 98% chroma
    // because x = 13 (w2) is also solid green leaf -> g_iso_x == 0.0!
    let edge_idx = (16 * 32 + 15) * 3;
    let retain = chroma(
        leaf_vs_sky[edge_idx],
        leaf_vs_sky[edge_idx + 1],
        leaf_vs_sky[edge_idx + 2],
    ) / chroma(leaf[0], leaf[1], leaf[2]);
    assert!(
        retain >= 0.98,
        "Sunlit solid green leaf edge against bright sky must retain >= 98% chroma under lens_defringe_green=80, got {:.2}%",
        retain * 100.0
    );

    // Contrast with a real isolated 1px green fringe between dark branch and bright sky: must be suppressed!
    let mut isolated_fringe = vec![0.0_f32; 32 * 32 * 3];
    for y in 0..32 {
        for x in 0..32 {
            let px = if x < 16 {
                [0.05, 0.05, 0.05]
            } else if x == 16 {
                [0.18, 0.84, 0.20]
            } else {
                sky
            };
            let o = (y * 32 + x) * 3;
            isolated_fringe[o] = px[0];
            isolated_fringe[o + 1] = px[1];
            isolated_fringe[o + 2] = px[2];
        }
    }
    apply_lens_corrections_f32(&mut isolated_fringe, 32, 32, &green_80);
    let f_idx = (16 * 32 + 16) * 3;
    let remaining = chroma(
        isolated_fringe[f_idx],
        isolated_fringe[f_idx + 1],
        isolated_fringe[f_idx + 2],
    ) / chroma(0.18, 0.84, 0.20);
    assert!(
        remaining < 0.25,
        "Isolated 1px green backlit fringe must be strongly suppressed (< 25% chroma remaining), got {:.2}%",
        remaining * 100.0
    );
}

#[test]
fn cubic_tca_and_multi_aperture_vignette_polys_serde_and_geometry_hdr_parity() {
    // 1. Legacy JSON backward compat -> all 3 polynomial fields default to [0,0,0] and is_identity() == true
    let legacy: EditSettings = serde_json::from_str(r#"{"processVersion": 2}"#).unwrap();
    assert_eq!(legacy.lens_tca_red, [0.0, 0.0, 0.0]);
    assert_eq!(legacy.lens_tca_blue, [0.0, 0.0, 0.0]);
    assert_eq!(legacy.lens_vignette_poly, [0.0, 0.0, 0.0]);
    assert!(legacy.is_identity());

    // 2. Populated camelCase JSON roundtrip
    let poly_edits = EditSettings {
        process_version: 2,
        lens_tca_red: [1.004, 0.002, 0.0],
        lens_tca_blue: [0.996, -0.001, 0.001],
        lens_vignette_poly: [-0.40, 0.10, 0.0],
        ..Default::default()
    };
    assert!(poly_edits.has_lens_edits());
    assert!(poly_edits.has_lens_tca_poly());
    assert!(poly_edits.has_lens_vignette_poly());
    let val = serde_json::to_value(&poly_edits).unwrap();
    assert_eq!(val["lensTcaRed"], serde_json::json!([1.004, 0.002, 0.0]));
    assert_eq!(val["lensTcaBlue"], serde_json::json!([0.996, -0.001, 0.001]));
    assert_eq!(val["lensVignettePoly"], serde_json::json!([-0.40, 0.10, 0.0]));
    let rt: EditSettings = serde_json::from_value(val).unwrap();
    assert_eq!(rt, poly_edits);

    // 3. Apply cubic TCA + multi-aperture vignette polynomial through BOTH lens_hdr.rs and geometry.rs
    let (w, h) = (65usize, 65usize);
    let mut dot = vec![0.0_f32; w * h * 3];
    for y in 0..h {
        let dy = (y as f32 - 32.0) / 12.0;
        for x in 0..w {
            let dx = (x as f32 - 32.0) / 12.0;
            let v = 0.25 + 0.55 * (-(dx * dx + dy * dy)).exp();
            let o = (y * w + x) * 3;
            dot[o] = v;
            dot[o + 1] = v;
            dot[o + 2] = v;
        }
    }

    let mut hdr_buf = dot.clone();
    apply_lens_corrections_f32(&mut hdr_buf, w, h, &poly_edits);
    let (geo_buf, gw, gh) = crate::imaging::geometry::apply_fused_geometry_and_lens_warp_f32(
        dot.clone(),
        w as u32,
        h as u32,
        &poly_edits,
        false,
    );
    assert_eq!((gw as usize, gh as usize), (w, h));

    // Exact 1:1 parity between lens_hdr.rs and fused geometry.rs across all pixels
    for (i, (&a, &b)) in hdr_buf.iter().zip(geo_buf.iter()).enumerate() {
        assert!(
            (a - b).abs() < 1e-5,
            "lens_hdr vs geometry cubic TCA+vignette_poly mismatch at {i}: {a} vs {b}"
        );
    }

    // Verify cubic TCA shifted R outward (< G) and B inward (> G) on falling slope, and vignette_poly brightened corner!
    let probe = (32 * w + 44) * 3;
    assert!(
        hdr_buf[probe + 2] > hdr_buf[probe + 1] && hdr_buf[probe + 1] > hdr_buf[probe],
        "Cubic TCA must shift B inward (> G) and R outward (< G) on falling slope: R={} G={} B={}",
        hdr_buf[probe],
        hdr_buf[probe + 1],
        hdr_buf[probe + 2]
    );
    let corner_before = dot[0];
    let corner_after = hdr_buf[1]; // G channel at corner (0, 0)
    assert!(
        corner_after > corner_before + 0.06,
        "Multi-aperture vignette_poly [-0.40, 0.10, 0.0] must brighten corner: before={corner_before:.4}, after={corner_after:.4}"
    );
}
