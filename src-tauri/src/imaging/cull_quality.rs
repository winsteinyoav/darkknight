//! Sprint v0.62.0 — Trust-First Quality Culling, 14-Bit Sensor Fusion & Within-Group Relative Ranking.
//!
//! Precision >> Recall:
//! - Clean daylight photos get ZERO false defect tags (noise requires high smooth-patch confidence,
//!   opponent chroma or 14-bit `G1-G2` Bayer sensor corroboration, and EXIF ISO sanity gating).
//! - Within each duplicate/burst group, siblings share the same scene/lens/lighting, so relative
//!   sharpness & cleanliness ranking cancels out bokeh/foliage scene bias cleanly.

use std::path::Path;

use image::DynamicImage;

pub use crate::imaging::cull_group_rank::sort_and_annotate_group;
use crate::imaging::exposure_analysis::ExposureVerdict;
use crate::imaging::focus_analysis::FocusVerdict;
use crate::imaging::photo_metrics::{analyze_dynamic_image_metrics, PhotoMetrics, SceneClass};
use crate::imaging::raw_sensor_metrics::RawSensorMetrics;
use crate::models::catalog_tools::{DuplicatePhotoAssessment, PhotoQualityTag, QualityTagSeverity};
use crate::models::PhotoRecord;
use crate::raw::is_raw_extension;

fn exposure_health_score(
    m: &PhotoMetrics,
    raw_blown_override: Option<f64>,
    raw_crushed_override: Option<f64>,
) -> f64 {
    let exp = &m.exposure;
    let blown = raw_blown_override.unwrap_or(exp.blown_highlights_pct);
    let crushed = raw_crushed_override.unwrap_or(exp.crushed_shadows_pct);
    let subj_blown = if let Some(rb) = raw_blown_override {
        exp.subject_blown_pct.min(rb * 2.0)
    } else {
        exp.subject_blown_pct
    };
    let (base, penalty) = match exp.verdict {
        ExposureVerdict::WellExposed => (100.0, subj_blown * 0.8 + blown * 0.35 + crushed * 0.35),
        ExposureVerdict::IntentionalHighKey | ExposureVerdict::BlownBackgroundOnly => {
            (88.0, subj_blown * 0.9 + crushed * 0.25)
        }
        ExposureVerdict::IntentionalLowKey | ExposureVerdict::Silhouette => {
            (88.0, subj_blown * 0.8 + blown * 0.3)
        }
        ExposureVerdict::UnderexposedSubject => (56.0, subj_blown * 0.5 + crushed * 0.3),
        ExposureVerdict::Overexposed => {
            if raw_blown_override.map(|rb| rb < 3.0).unwrap_or(false) {
                (82.0, blown * 0.6)
            } else {
                (30.0, blown * 0.28 + subj_blown * 0.2)
            }
        }
        ExposureVerdict::Underexposed => (30.0, crushed * 0.28),
    };
    (base - penalty).clamp(0.0, 100.0)
}

fn focus_verdict_score(v: FocusVerdict) -> f64 {
    match v {
        FocusVerdict::Sharp => 100.0,
        FocusVerdict::Acceptable => 82.0,
        FocusVerdict::Unscoreable => 68.0,
        FocusVerdict::Soft => 48.0,
        FocusVerdict::Blurry => 16.0,
        FocusVerdict::MotionBlurred => 12.0,
    }
}

fn focus_verdict_label(v: FocusVerdict) -> &'static str {
    match v {
        FocusVerdict::Sharp => "sharp",
        FocusVerdict::Acceptable => "acceptable",
        FocusVerdict::Soft => "soft",
        FocusVerdict::Blurry => "blurry",
        FocusVerdict::MotionBlurred => "motionBlurred",
        FocusVerdict::Unscoreable => "unscoreable",
    }
}

fn exposure_verdict_label(v: ExposureVerdict) -> &'static str {
    match v {
        ExposureVerdict::WellExposed => "wellExposed",
        ExposureVerdict::IntentionalHighKey => "intentionalHighKey",
        ExposureVerdict::IntentionalLowKey => "intentionalLowKey",
        ExposureVerdict::Silhouette => "silhouette",
        ExposureVerdict::BlownBackgroundOnly => "blownBackgroundOnly",
        ExposureVerdict::UnderexposedSubject => "underexposedSubject",
        ExposureVerdict::Overexposed => "overexposed",
        ExposureVerdict::Underexposed => "underexposed",
    }
}

fn iso_cleanliness(iso: u32) -> f64 {
    if iso <= 800 {
        100.0
    } else if iso <= 1600 {
        94.0
    } else if iso <= 3200 {
        86.0
    } else if iso <= 6400 {
        70.0
    } else if iso <= 12800 {
        46.0
    } else {
        24.0
    }
}

/// Parses EXIF shutter strings (`"1/250"`, `"1/15s"`, `"0.5"`, `"2s"`) into seconds.
pub fn parse_shutter_seconds(raw: &str) -> Option<f64> {
    let s = raw.trim().trim_end_matches(['s', 'S']).trim();
    if s.is_empty() {
        return None;
    }
    if let Some((num, den)) = s.split_once('/') {
        let n = num.trim().parse::<f64>().ok()?;
        let d = den.trim().parse::<f64>().ok()?;
        if n > 0.0 && d > 0.0 {
            return Some(n / d);
        }
        return None;
    }
    let val = s.parse::<f64>().ok()?;
    (val.is_finite() && val > 0.0).then_some(val)
}

fn is_photo_raw(photo: &PhotoRecord) -> bool {
    if is_raw_extension(&photo.format) {
        return true;
    }
    Path::new(&photo.file_name)
        .extension()
        .and_then(|e| e.to_str())
        .map(is_raw_extension)
        .unwrap_or(false)
}

fn format_fidelity_score(photo: &PhotoRecord, is_raw: bool) -> f64 {
    if is_raw {
        return 100.0;
    }
    match photo.format.to_ascii_lowercase().as_str() {
        "tiff" | "tif" => 85.0,
        "png" => 75.0,
        _ => 65.0,
    }
}

fn push_tag(
    tags: &mut Vec<PhotoQualityTag>,
    id: &str,
    label: impl Into<String>,
    severity: QualityTagSeverity,
    detail: Option<String>,
) {
    tags.push(PhotoQualityTag {
        id: id.to_string(),
        label: label.into(),
        severity,
        detail,
    });
}

/// Computes a high-trust `0..=100` quality assessment and silence-first defect tags,
/// optionally fused with direct 14-bit Bayer sensor metrics (`raw_sensor`).
pub fn assess_photo_quality_with_sensor(
    photo: &PhotoRecord,
    img: &DynamicImage,
    raw_sensor: Option<&RawSensorMetrics>,
) -> DuplicatePhotoAssessment {
    let m = analyze_dynamic_image_metrics(img);
    let is_raw = is_photo_raw(photo);
    let sensor_verified = raw_sensor.is_some();
    let iso_opt = photo.exif.iso.filter(|&v| v > 0);
    let iso_val = iso_opt.unwrap_or(0);

    // 1. Focus & Sharpness (blend 14-bit raw half-res green plane when available!)
    let effective_sharpness = match raw_sensor {
        Some(rs) => (0.55 * rs.raw_sharpness + 0.45 * m.focus.sharpness).clamp(0.0, 100.0),
        None => m.focus.sharpness.clamp(0.0, 100.0),
    };
    let shutter_secs = photo
        .exif
        .shutter_speed
        .as_deref()
        .and_then(parse_shutter_seconds);
    let fast_shutter = shutter_secs.map(|s| s <= 1.0 / 500.0).unwrap_or(false);
    let motion_blur_confirmed = m.focus.verdict == FocusVerdict::MotionBlurred
        && (!fast_shutter || (m.focus.motion_blur_score >= 78.0 && effective_sharpness < 55.0));

    let effective_focus_verdict =
        if m.focus.verdict == FocusVerdict::MotionBlurred && !motion_blur_confirmed {
            if effective_sharpness >= 65.0 {
                FocusVerdict::Sharp
            } else {
                FocusVerdict::Acceptable
            }
        } else if m.focus.verdict == FocusVerdict::Blurry
            && raw_sensor
                .map(|rs| rs.raw_sharpness >= 58.0)
                .unwrap_or(false)
        {
            FocusVerdict::Acceptable
        } else {
            m.focus.verdict
        };
    let sharpness_comp =
        0.72 * effective_sharpness + 0.28 * focus_verdict_score(effective_focus_verdict);

    // 2. Exposure Health (use true 14-bit RAW sensor clipping when available)
    let raw_blown_override = raw_sensor.map(|rs| rs.raw_blown_pct);
    let raw_crushed_override = raw_sensor.map(|rs| rs.raw_crushed_pct);
    let effective_blown_pct = raw_blown_override.unwrap_or(m.exposure.blown_highlights_pct);
    let effective_crushed_pct = raw_crushed_override.unwrap_or(m.exposure.crushed_shadows_pct);
    let exposure_comp = exposure_health_score(&m, raw_blown_override, raw_crushed_override);

    // 3. Corroborated Sensor Noise (14-bit G1-G2 sensor MAD OR native 1:1 smooth-patch Y + Cb/Cr MAD)
    let (noise_sig, noise_conf, chroma_sig) = match raw_sensor {
        Some(rs) => (
            rs.sensor_noise_sigma,
            rs.sensor_noise_confidence,
            rs.sensor_noise_sigma,
        ),
        None => (
            0.55 * m.estimated_noise_raw + 0.45 * (m.estimated_chroma_noise * 1.8),
            m.noise_confidence,
            m.estimated_chroma_noise,
        ),
    };
    let pixel_noise_0_100 = (100.0 * (1.0 - (-noise_sig / 0.055).exp())).clamp(0.0, 100.0);
    let clean_img = if noise_conf >= 0.45 {
        100.0 - pixel_noise_0_100
    } else {
        // Wall-to-wall foliage/texture with too few flat patches: never falsely penalize!
        92.0
    };
    let noise_comp = match iso_opt {
        Some(iso) => 0.55 * clean_img + 0.45 * iso_cleanliness(iso),
        None => clean_img,
    };
    let fidelity_comp = format_fidelity_score(photo, is_raw);

    let mut score =
        0.52 * sharpness_comp + 0.28 * exposure_comp + 0.14 * noise_comp + 0.06 * fidelity_comp;

    // Hard caps ONLY for unambiguous severe technical defects
    if motion_blur_confirmed {
        score = score.min(54.0);
    } else if effective_focus_verdict == FocusVerdict::Blurry && m.focus.focus_confidence >= 0.28 {
        score = score.min(50.0);
    }
    if m.exposure.verdict == ExposureVerdict::Overexposed
        && effective_blown_pct >= (if sensor_verified { 12.0 } else { 32.0 })
    {
        score = score.min(64.0);
    }

    // 4. Silence-first high-confidence defect tags (ZERO clutter on clean photos!)
    let mut tags = Vec::new();
    let is_mono = m.scene == SceneClass::Monochrome;
    let is_heavy_noise = if sensor_verified {
        noise_conf >= 0.50
            && noise_sig >= 0.045
            && (iso_opt.is_none() || iso_val >= 3200 || noise_sig >= 0.065)
    } else if is_mono {
        noise_conf >= 0.55
            && m.estimated_noise_raw >= 0.042
            && (iso_opt.is_none() || iso_val >= 3200 || m.estimated_noise_raw >= 0.065)
    } else {
        noise_conf >= 0.50
            && noise_sig >= 0.032
            && chroma_sig >= 0.012
            && (iso_opt.is_none() || iso_val >= 3200 || (noise_sig >= 0.050 && chroma_sig >= 0.025))
    };
    let is_noisy = !is_heavy_noise
        && if sensor_verified {
            noise_conf >= 0.50
                && noise_sig >= 0.028
                && (iso_opt.is_none() || iso_val >= 1600 || noise_sig >= 0.045)
        } else if is_mono {
            noise_conf >= 0.55
                && m.estimated_noise_raw >= 0.028
                && (iso_opt.is_none() || iso_val >= 1600 || m.estimated_noise_raw >= 0.048)
        } else {
            noise_conf >= 0.50
                && noise_sig >= 0.020
                && chroma_sig >= 0.008
                && (iso_opt.is_none()
                    || iso_val >= 1600
                    || (noise_sig >= 0.036 && chroma_sig >= 0.018))
        };

    if motion_blur_confirmed {
        push_tag(
            &mut tags,
            "motion_blur",
            "Motion Blur",
            QualityTagSeverity::Danger,
            Some(format!(
                "Directional motion smear ({:.0}/100)",
                m.focus.motion_blur_score
            )),
        );
    } else if effective_focus_verdict == FocusVerdict::Blurry && m.focus.focus_confidence >= 0.28 {
        push_tag(
            &mut tags,
            "blurry",
            "Out of Focus",
            QualityTagSeverity::Danger,
            Some(format!(
                "Low subject sharpness ({:.0}/100)",
                effective_sharpness
            )),
        );
    }

    let bg_or_highkey = matches!(
        m.exposure.verdict,
        ExposureVerdict::BlownBackgroundOnly | ExposureVerdict::IntentionalHighKey
    );
    let blown_trigger = if sensor_verified {
        effective_blown_pct >= 6.0 && (!bg_or_highkey || m.exposure.subject_blown_pct >= 5.0)
    } else {
        m.exposure.verdict == ExposureVerdict::Overexposed
            || m.exposure.subject_blown_pct >= 6.0
            || (!bg_or_highkey && effective_blown_pct >= if is_raw { 28.0 } else { 18.0 })
    };
    if blown_trigger {
        push_tag(
            &mut tags,
            "blown_highlights",
            "Clipped Highlights",
            QualityTagSeverity::Danger,
            Some(if sensor_verified {
                format!(
                    "Unrecoverable 14-bit sensor clip: {:.1}%",
                    effective_blown_pct
                )
            } else {
                format!(
                    "Clipped highlights: {:.1}% (subject {:.1}%)",
                    effective_blown_pct, m.exposure.subject_blown_pct
                )
            }),
        );
    }

    if is_heavy_noise {
        push_tag(
            &mut tags,
            "noisy",
            "Heavy Noise",
            QualityTagSeverity::Danger,
            Some(if sensor_verified {
                format!("14-bit sensor G1-G2 noise sigma: {:.3}", noise_sig)
            } else {
                format!(
                    "Smooth-patch luma/chroma noise: {:.0}/100",
                    pixel_noise_0_100
                )
            }),
        );
    } else if is_noisy {
        push_tag(
            &mut tags,
            "noisy",
            "Noisy",
            QualityTagSeverity::Warn,
            Some(if sensor_verified {
                format!("14-bit sensor G1-G2 noise sigma: {:.3}", noise_sig)
            } else {
                format!(
                    "Smooth-patch luma/chroma noise: {:.0}/100",
                    pixel_noise_0_100
                )
            }),
        );
    } else if iso_val >= 6400 {
        push_tag(
            &mut tags,
            "high_iso",
            format!("ISO {}", iso_val),
            if iso_val >= 12800 {
                QualityTagSeverity::Danger
            } else {
                QualityTagSeverity::Warn
            },
            Some(format!("High sensitivity capture (ISO {})", iso_val)),
        );
    }

    DuplicatePhotoAssessment {
        photo_id: photo.id.clone(),
        quality_score: score.round().clamp(0.0, 100.0) as u8,
        sharpness_score: effective_sharpness.round().clamp(0.0, 100.0) as u8,
        exposure_score: exposure_comp.round().clamp(0.0, 100.0) as u8,
        noise_score: noise_comp.round().clamp(0.0, 100.0) as u8,
        motion_blur_score: m.focus.motion_blur_score.round().clamp(0.0, 100.0) as u8,
        blown_highlights_pct: (effective_blown_pct * 10.0).round() as f32 / 10.0,
        crushed_shadows_pct: (effective_crushed_pct * 10.0).round() as f32 / 10.0,
        focus_verdict: focus_verdict_label(effective_focus_verdict).to_string(),
        exposure_verdict: exposure_verdict_label(m.exposure.verdict).to_string(),
        is_raw,
        sensor_verified,
        relative_note: None,
        tags,
    }
}

pub fn assess_photo_quality(photo: &PhotoRecord, img: &DynamicImage) -> DuplicatePhotoAssessment {
    assess_photo_quality_with_sensor(photo, img, None)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{ColorLabel, EditSettings, ExifData, Flag};
    use image::{Rgb, RgbImage};

    fn dummy_photo(id: &str, format: &str, iso: Option<u32>) -> PhotoRecord {
        PhotoRecord {
            id: id.to_string(),
            file_path: format!("/tmp/{}.{}", id, format),
            file_name: format!("{}.{}", id, format),
            folder_path: "/tmp".to_string(),
            file_size: 1024,
            format: format.to_string(),
            width: 1620,
            height: 1080,
            rating: 0,
            flag: Flag::None,
            color_label: ColorLabel::None,
            captured_at: None,
            imported_at: "2026-01-01T00:00:00Z".to_string(),
            exif: ExifData {
                iso,
                ..Default::default()
            },
            iptc: None,
            edits: EditSettings::default(),
            is_virtual_copy: false,
            parent_photo_id: None,
            copy_name: None,
            keywords: Vec::new(),
            stack_id: None,
            stack_order: 0,
            source_uid: None,
            content_hash: None,
            remote_folder_name: None,
            paired_source_uids_json: None,
        }
    }

    /// Simulates a crisp 1620×1080 sunlit ISO 100 outdoor photo with fine grass/foliage texture
    /// AND smooth sky patches — previously triggered false "Heavy Noise" from 10px-strided aliasing!
    fn crisp_foliage_iso100_img() -> DynamicImage {
        let (w, h) = (1620u32, 1080u32);
        let mut img = RgbImage::new(w, h);
        for y in 0..h {
            for x in 0..w {
                if y < 320 {
                    // Clean smooth blue sky gradient
                    let b = (210u32 + (y / 12)).min(240) as u8;
                    img.put_pixel(x, y, Rgb([120, 165, b]));
                } else {
                    // Fine high-frequency sinusoidal foliage/grass texture
                    let f = ((x as f32 * 0.7).sin() * (y as f32 * 0.9).cos() * 48.0) as i32;
                    let r = (70 + f).clamp(20, 220) as u8;
                    let g = (125 + f).clamp(30, 235) as u8;
                    let b = (55 + f / 2).clamp(15, 200) as u8;
                    img.put_pixel(x, y, Rgb([r, g, b]));
                }
            }
        }
        DynamicImage::ImageRgb8(img)
    }

    fn blown_white_img() -> DynamicImage {
        DynamicImage::ImageRgb8(RgbImage::from_pixel(320, 240, Rgb([255, 255, 255])))
    }

    #[test]
    fn test_crisp_textured_iso100_never_gets_false_heavy_noise() {
        let p = dummy_photo("foliage", "cr3", Some(100));
        let a = assess_photo_quality(&p, &crisp_foliage_iso100_img());
        assert!(
            !a.tags.iter().any(|t| t.id == "noisy"),
            "ISO 100 crisp foliage must NEVER trigger Noisy/Heavy Noise, got tags: {:?}",
            a.tags
        );
        assert!(
            a.noise_score >= 85,
            "ISO 100 crisp foliage should have high cleanliness, got {}",
            a.noise_score
        );
    }

    #[test]
    fn test_sharp_raw_beats_high_iso_and_blown_highlights() {
        let sharp_raw = dummy_photo("p1", "cr3", Some(100));
        let sharp_jpg = dummy_photo("p2", "jpeg", Some(100));
        let high_iso_jpg = dummy_photo("p3", "jpeg", Some(12800));
        let blown_jpg = dummy_photo("p4", "jpeg", Some(200));

        let img = crisp_foliage_iso100_img();
        let a_raw = assess_photo_quality(&sharp_raw, &img);
        let a_jpg = assess_photo_quality(&sharp_jpg, &img);
        let a_iso = assess_photo_quality(&high_iso_jpg, &img);
        let a_blown = assess_photo_quality(&blown_jpg, &blown_white_img());

        assert!(a_raw.quality_score >= a_jpg.quality_score);
        assert!(a_jpg.quality_score > a_iso.quality_score);
        assert!(a_raw.quality_score > a_blown.quality_score);
        assert!(a_iso.tags.iter().any(|t| t.id == "high_iso"));
        assert!(a_blown.tags.iter().any(|t| t.id == "blown_highlights"));
    }

    #[test]
    fn test_parse_shutter_seconds() {
        assert!((parse_shutter_seconds("1/250").unwrap() - 0.004).abs() < 1e-6);
        assert!((parse_shutter_seconds("1/15s").unwrap() - (1.0 / 15.0)).abs() < 1e-6);
        assert!((parse_shutter_seconds("0.5s").unwrap() - 0.5).abs() < 1e-6);
        assert!(parse_shutter_seconds("").is_none());
    }
}
