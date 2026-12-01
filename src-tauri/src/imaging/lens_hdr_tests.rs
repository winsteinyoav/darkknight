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
