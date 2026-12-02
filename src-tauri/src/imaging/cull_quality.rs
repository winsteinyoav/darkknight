//! Sprint v0.61.0 — Assisted Quality Culling & Technical Defect Tagger.
//!
//! Scores grouped duplicate/burst photos (`0..=100%`) using DarkKnight's pure-Rust
//! focus, directional motion blur, linear-light exposure, and Immerkaer sensor noise
//! analyzers plus EXIF telemetry, emitting concise photographer-facing defect/strength
//! tags (`Sharp`, `Motion Blur`, `Blurry`, `Soft Focus`, `Blown Highlights`,
//! `Crushed Shadows`, `High ISO`, `Noisy`, `Slow Shutter`, `RAW`, `Top Pick`).

use std::collections::HashMap;
use std::path::Path;

use image::DynamicImage;

use crate::imaging::exposure_analysis::ExposureVerdict;
use crate::imaging::focus_analysis::FocusVerdict;
use crate::imaging::photo_metrics::{analyze_dynamic_image_metrics, PhotoMetrics};
use crate::models::catalog_tools::{
    DuplicateGroup, DuplicatePhotoAssessment, PhotoQualityTag, QualityTagSeverity,
};
use crate::models::{Flag, PhotoRecord};
use crate::raw::is_raw_extension;

fn exposure_health_score(m: &PhotoMetrics) -> f64 {
    let exp = &m.exposure;
    let (base, penalty) = match exp.verdict {
        ExposureVerdict::WellExposed => (
            100.0,
            exp.subject_blown_pct * 0.8
                + exp.blown_highlights_pct * 0.35
                + exp.crushed_shadows_pct * 0.35,
        ),
        ExposureVerdict::IntentionalHighKey | ExposureVerdict::BlownBackgroundOnly => (
            86.0,
            exp.subject_blown_pct * 0.9 + exp.crushed_shadows_pct * 0.25,
        ),
        ExposureVerdict::IntentionalLowKey | ExposureVerdict::Silhouette => (
            86.0,
            exp.subject_blown_pct * 0.8 + exp.blown_highlights_pct * 0.3,
        ),
        ExposureVerdict::UnderexposedSubject => (
            54.0,
            exp.subject_blown_pct * 0.5 + exp.crushed_shadows_pct * 0.3,
        ),
        ExposureVerdict::Overexposed => (
            28.0,
            exp.blown_highlights_pct * 0.28 + exp.subject_blown_pct * 0.2,
        ),
        ExposureVerdict::Underexposed => (28.0, exp.crushed_shadows_pct * 0.28),
    };
    (base - penalty).clamp(0.0, 100.0)
}

fn focus_verdict_score(v: FocusVerdict) -> f64 {
    match v {
        FocusVerdict::Sharp => 100.0,
        FocusVerdict::Acceptable => 80.0,
        FocusVerdict::Unscoreable => 62.0,
        FocusVerdict::Soft => 45.0,
        FocusVerdict::Blurry => 15.0,
        FocusVerdict::MotionBlurred => 10.0,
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
    if iso <= 400 {
        100.0
    } else if iso <= 800 {
        92.0
    } else if iso <= 1600 {
        82.0
    } else if iso <= 3200 {
        68.0
    } else if iso <= 6400 {
        48.0
    } else if iso <= 12800 {
        28.0
    } else {
        12.0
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
        "tiff" | "tif" => 80.0,
        "png" => 65.0,
        _ => 50.0,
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

/// Computes a transparent `0..=100` quality score and technical defect/strength tags for a photo.
pub fn assess_photo_quality(photo: &PhotoRecord, img: &DynamicImage) -> DuplicatePhotoAssessment {
    let m = analyze_dynamic_image_metrics(img);
    let is_raw = is_photo_raw(photo);

    let sharpness_comp =
        0.70 * m.focus.sharpness.clamp(0.0, 100.0) + 0.30 * focus_verdict_score(m.focus.verdict);
    let exposure_comp = exposure_health_score(&m);
    let clean_img = (100.0 - m.noise_level).clamp(0.0, 100.0);
    let noise_comp = match photo.exif.iso.filter(|&v| v > 0) {
        Some(iso) => 0.60 * clean_img + 0.40 * iso_cleanliness(iso),
        None => clean_img,
    };
    let fidelity_comp = format_fidelity_score(photo, is_raw);

    let mut score =
        0.46 * sharpness_comp + 0.28 * exposure_comp + 0.18 * noise_comp + 0.08 * fidelity_comp;

    // Hard defect caps prevent a blurry, blown-out, or heavily noisy RAW from scoring as top Keep.
    if m.focus.verdict == FocusVerdict::MotionBlurred {
        score = score.min(58.0);
    } else if m.focus.verdict == FocusVerdict::Blurry {
        score = score.min(52.0);
    }
    if m.exposure.verdict == ExposureVerdict::Overexposed
        && (m.exposure.subject_blown_pct >= 12.0 || m.exposure.blown_highlights_pct >= 35.0)
    {
        score = score.min(64.0);
    }
    let iso_val = photo.exif.iso.unwrap_or(0);
    if m.noise_level >= 34.0 || iso_val >= 6400 {
        score = score.min(76.0);
    }

    let mut tags = Vec::new();
    // 1. Focus & sharpness tags (suppress clean "Sharp" pill when heavy sensor noise mimics edges)
    match m.focus.verdict {
        FocusVerdict::MotionBlurred => push_tag(
            &mut tags,
            "motion_blur",
            "Motion Blur",
            QualityTagSeverity::Danger,
            Some(format!(
                "Directional motion blur score: {:.0}/100",
                m.focus.motion_blur_score
            )),
        ),
        FocusVerdict::Blurry => push_tag(
            &mut tags,
            "blurry",
            "Blurry",
            QualityTagSeverity::Danger,
            Some(format!("Focus sharpness: {:.0}/100", m.focus.sharpness)),
        ),
        FocusVerdict::Soft => push_tag(
            &mut tags,
            "soft_focus",
            "Soft Focus",
            QualityTagSeverity::Warn,
            Some(format!("Focus sharpness: {:.0}/100", m.focus.sharpness)),
        ),
        FocusVerdict::Sharp
            if m.focus.focus_confidence >= 0.30 && m.noise_level < 26.0 && iso_val < 3200 =>
        {
            push_tag(
                &mut tags,
                "sharp",
                "Sharp",
                QualityTagSeverity::Positive,
                Some(format!("Crisp focus ({:.0}/100)", m.focus.sharpness)),
            )
        }
        _ => {
            if m.focus.back_focus_suspect {
                push_tag(
                    &mut tags,
                    "soft_focus",
                    "Soft Focus",
                    QualityTagSeverity::Warn,
                    Some("Subject center softer than background (possible back-focus)".to_string()),
                );
            }
        }
    }

    // 2. Exposure tags (highlight clipping & crushed shadows)
    if m.exposure.verdict == ExposureVerdict::Overexposed
        || m.exposure.subject_blown_pct >= 5.0
        || m.exposure.blown_highlights_pct >= 12.0
    {
        push_tag(
            &mut tags,
            "blown_highlights",
            "Blown Highlights",
            QualityTagSeverity::Danger,
            Some(format!(
                "Clipped highlights: {:.1}% (subject {:.1}%)",
                m.exposure.blown_highlights_pct, m.exposure.subject_blown_pct
            )),
        );
    }
    let artistic_dark = matches!(
        m.exposure.verdict,
        ExposureVerdict::IntentionalLowKey | ExposureVerdict::Silhouette
    );
    if matches!(
        m.exposure.verdict,
        ExposureVerdict::Underexposed | ExposureVerdict::UnderexposedSubject
    ) || (!artistic_dark && m.exposure.crushed_shadows_pct >= 25.0)
    {
        push_tag(
            &mut tags,
            "crushed_shadows",
            "Crushed Shadows",
            QualityTagSeverity::Warn,
            Some(format!(
                "Crushed shadows: {:.1}%",
                m.exposure.crushed_shadows_pct
            )),
        );
    }

    // 3. ISO / Sensor Noise & Slow Shutter tags (calibrated for APS-C & full-frame grain)
    if let Some(iso) = photo.exif.iso {
        if iso >= 1600 {
            let sev = if iso >= 3200 {
                QualityTagSeverity::Danger
            } else {
                QualityTagSeverity::Warn
            };
            push_tag(
                &mut tags,
                "high_iso",
                format!("High ISO {}", iso),
                sev,
                Some(format!("Captured at ISO {}", iso)),
            );
        }
    }
    if m.noise_level >= 22.0 {
        let is_heavy = m.noise_level >= 34.0;
        push_tag(
            &mut tags,
            "noisy",
            if is_heavy { "Heavy Noise" } else { "Noisy" },
            if is_heavy {
                QualityTagSeverity::Danger
            } else {
                QualityTagSeverity::Warn
            },
            Some(format!("Measured sensor noise: {:.0}/100", m.noise_level)),
        );
    }
    if let Some(shutter_str) = photo.exif.shutter_speed.as_deref() {
        if let Some(secs) = parse_shutter_seconds(shutter_str) {
            if secs >= (1.0 / 30.0) - 1e-4 && m.focus.motion_blur_score >= 35.0 {
                push_tag(
                    &mut tags,
                    "slow_shutter",
                    format!("Slow Shutter ({})", shutter_str),
                    QualityTagSeverity::Warn,
                    Some("Handheld shake risk at slow shutter speed".to_string()),
                );
            }
        }
    }

    // 4. RAW badge
    if is_raw {
        push_tag(
            &mut tags,
            "raw",
            photo.format.to_ascii_uppercase(),
            QualityTagSeverity::Neutral,
            Some("Uncompressed camera RAW master".to_string()),
        );
    }

    DuplicatePhotoAssessment {
        photo_id: photo.id.clone(),
        quality_score: score.round().clamp(0.0, 100.0) as u8,
        sharpness_score: m.focus.sharpness.round().clamp(0.0, 100.0) as u8,
        exposure_score: exposure_comp.round().clamp(0.0, 100.0) as u8,
        noise_score: noise_comp.round().clamp(0.0, 100.0) as u8,
        motion_blur_score: m.focus.motion_blur_score.round().clamp(0.0, 100.0) as u8,
        blown_highlights_pct: (m.exposure.blown_highlights_pct * 10.0).round() as f32 / 10.0,
        crushed_shadows_pct: (m.exposure.crushed_shadows_pct * 10.0).round() as f32 / 10.0,
        focus_verdict: focus_verdict_label(m.focus.verdict).to_string(),
        exposure_verdict: exposure_verdict_label(m.exposure.verdict).to_string(),
        is_raw,
        tags,
    }
}

/// Sorts a duplicate/burst group highest → lowest quality score, sets `best_photo_id`,
/// attaches aligned `assessments`, and marks rank #1 with a `"Top Pick"` badge.
pub fn sort_and_annotate_group(
    group: &mut DuplicateGroup,
    photo_by_id: &HashMap<&str, &PhotoRecord>,
    assessed: &HashMap<String, DuplicatePhotoAssessment>,
) {
    if group.photo_ids.is_empty() {
        return;
    }
    let flag_rank = |f: Flag| -> u8 {
        match f {
            Flag::Pick => 2,
            Flag::None => 1,
            Flag::Reject => 0,
        }
    };
    group.photo_ids.sort_by(|a, b| {
        let aa = assessed.get(a);
        let ab = assessed.get(b);
        let pa = photo_by_id.get(a.as_str()).copied();
        let pb = photo_by_id.get(b.as_str()).copied();

        let qa = aa.map(|x| x.quality_score).unwrap_or(0);
        let qb = ab.map(|x| x.quality_score).unwrap_or(0);
        let sa = aa.map(|x| x.sharpness_score).unwrap_or(0);
        let sb = ab.map(|x| x.sharpness_score).unwrap_or(0);
        let ra = aa.map(|x| u8::from(x.is_raw)).unwrap_or(0);
        let rb = ab.map(|x| u8::from(x.is_raw)).unwrap_or(0);
        let mpa = pa
            .map(|p| (p.width as u64) * (p.height as u64))
            .unwrap_or(0);
        let mpb = pb
            .map(|p| (p.width as u64) * (p.height as u64))
            .unwrap_or(0);
        let fa = pa.map(|p| flag_rank(p.flag)).unwrap_or(1);
        let fb = pb.map(|p| flag_rank(p.flag)).unwrap_or(1);
        let rata = pa.map(|p| p.rating).unwrap_or(0);
        let ratb = pb.map(|p| p.rating).unwrap_or(0);

        let vca = pa.map(|p| u8::from(p.is_virtual_copy)).unwrap_or(0);
        let vcb = pb.map(|p| u8::from(p.is_virtual_copy)).unwrap_or(0);

        qb.cmp(&qa)
            .then_with(|| sb.cmp(&sa))
            .then_with(|| rb.cmp(&ra))
            .then_with(|| vca.cmp(&vcb))
            .then_with(|| mpb.cmp(&mpa))
            .then_with(|| fb.cmp(&fa))
            .then_with(|| ratb.cmp(&rata))
            .then_with(|| a.cmp(b))
    });

    group.best_photo_id = group.photo_ids[0].clone();
    let mut ordered_assessments = Vec::with_capacity(group.photo_ids.len());
    for (idx, pid) in group.photo_ids.iter().enumerate() {
        if let Some(mut item) = assessed.get(pid).cloned() {
            if idx == 0 {
                item.tags.insert(
                    0,
                    PhotoQualityTag {
                        id: "top_pick".to_string(),
                        label: "Top Pick".to_string(),
                        severity: QualityTagSeverity::Positive,
                        detail: Some("Highest technical quality in this group".to_string()),
                    },
                );
            }
            ordered_assessments.push(item);
        }
    }
    group.assessments = ordered_assessments;
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{ColorLabel, EditSettings, ExifData};
    use image::{Rgb, RgbImage};

    fn dummy_photo(id: &str, format: &str, iso: Option<u32>) -> PhotoRecord {
        PhotoRecord {
            id: id.to_string(),
            file_path: format!("/tmp/{}.{}", id, format),
            file_name: format!("{}.{}", id, format),
            folder_path: "/tmp".to_string(),
            file_size: 1024,
            format: format.to_string(),
            width: 320,
            height: 240,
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
        }
    }

    fn sharp_checker_img() -> DynamicImage {
        let mut img = RgbImage::new(320, 240);
        for y in 0..240u32 {
            for x in 0..320u32 {
                let v = if ((x / 8) + (y / 8)) % 2 == 0 {
                    205u8
                } else {
                    45u8
                };
                img.put_pixel(x, y, Rgb([v, v, v]));
            }
        }
        DynamicImage::ImageRgb8(img)
    }

    fn blown_white_img() -> DynamicImage {
        DynamicImage::ImageRgb8(RgbImage::from_pixel(320, 240, Rgb([255, 255, 255])))
    }

    #[test]
    fn test_sharp_raw_beats_high_iso_and_blown_highlights() {
        let sharp_raw = dummy_photo("p1", "cr3", Some(100));
        let sharp_jpg = dummy_photo("p2", "jpeg", Some(100));
        let high_iso_jpg = dummy_photo("p3", "jpeg", Some(12800));
        let blown_jpg = dummy_photo("p4", "jpeg", Some(200));

        let sharp_img = sharp_checker_img();
        let a_raw = assess_photo_quality(&sharp_raw, &sharp_img);
        let a_jpg = assess_photo_quality(&sharp_jpg, &sharp_img);
        let a_iso = assess_photo_quality(&high_iso_jpg, &sharp_img);
        let a_blown = assess_photo_quality(&blown_jpg, &blown_white_img());

        assert!(a_raw.quality_score > a_jpg.quality_score);
        assert!(a_jpg.quality_score > a_iso.quality_score);
        assert!(a_raw.quality_score > a_blown.quality_score);
        assert!(a_iso.tags.iter().any(|t| t.id == "high_iso"));
        assert!(!a_iso.tags.iter().any(|t| t.id == "sharp"));
        assert!(a_blown.tags.iter().any(|t| t.id == "blown_highlights"));
        assert!(a_raw.tags.iter().any(|t| t.id == "raw"));
    }

    #[test]
    fn test_parse_shutter_seconds() {
        assert!((parse_shutter_seconds("1/250").unwrap() - 0.004).abs() < 1e-6);
        assert!((parse_shutter_seconds("1/15s").unwrap() - (1.0 / 15.0)).abs() < 1e-6);
        assert!((parse_shutter_seconds("0.5s").unwrap() - 0.5).abs() < 1e-6);
        assert!(parse_shutter_seconds("").is_none());
    }
}
