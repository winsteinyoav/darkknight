use std::fs::File;
use std::io::{BufReader, Cursor};
use std::path::Path;

use exif::{In, Reader as ExifReader, Tag, Value as ExifValue};

use crate::models::ExifData;

const PNG_SIG: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];

/// Extracts EXIF metadata and optional ISO-8601 `captured_at` timestamp from a file path.
/// Routes Canon `.CR3` files to the streaming ISOBMFF `CMT1`/`CMT2` parser.
/// Handles JPEG, PNG (`eXIf`), TIFF / 16-bit TIFF, WebP, and HEIF via `kamadak-exif`.
/// Never fails on missing or malformed EXIF — returns default `ExifData` and `None`.
pub fn extract_exif(path: &Path) -> (ExifData, Option<String>) {
    if crate::raw::raw_format_for_path(path) == Some("cr3") {
        let (mut cr3_exif, cr3_captured_at) = crate::imaging::cr3::extract_cr3_exif_from_path(path);
        if cr3_exif.as_shot_kelvin.is_none() {
            cr3_exif.as_shot_kelvin = crate::raw::read_raw_as_shot_kelvin(path);
        }
        if cr3_exif != ExifData::default() || cr3_captured_at.is_some() {
            return (cr3_exif, cr3_captured_at);
        }
    }

    let file = match File::open(path) {
        Ok(f) => f,
        Err(_) => return (ExifData::default(), None),
    };
    let mut reader = BufReader::new(file);
    let exif_data = match ExifReader::new().read_from_container(&mut reader) {
        Ok(exif) => exif,
        Err(_) => {
            // Fallback for CR3 files renamed to `.jpeg` (e.g. iOS Photos export quirk)
            let (mut cr3_exif, cr3_captured_at) =
                crate::imaging::cr3::extract_cr3_exif_from_path(path);
            if cr3_exif != ExifData::default() || cr3_captured_at.is_some() {
                if cr3_exif.as_shot_kelvin.is_none() {
                    cr3_exif.as_shot_kelvin = crate::raw::read_raw_as_shot_kelvin(path);
                }
                return (cr3_exif, cr3_captured_at);
            }
            return (ExifData::default(), None);
        }
    };

    let (mut parsed_exif, captured_at) = parse_exif_fields(&exif_data);
    if parsed_exif.as_shot_kelvin.is_none() && crate::raw::is_raw_path(path) {
        parsed_exif.as_shot_kelvin = crate::raw::read_raw_as_shot_kelvin(path);
    }
    (parsed_exif, captured_at)
}

/// Parses EXIF metadata and optional ISO-8601 `captured_at` timestamp from in-memory bytes
/// (JPEG `APP1`, PNG `eXIf`, TIFF / 16-bit TIFF, WebP, HEIF, Canon `.CR3`, or raw TIFF EXIF).
pub fn parse_exif_bytes(bytes: &[u8]) -> (ExifData, Option<String>) {
    if crate::imaging::cr3::is_cr3_bytes(bytes) {
        let (mut cr3_exif, cr3_captured_at) = crate::imaging::cr3::extract_cr3_exif(bytes);
        if cr3_exif.as_shot_kelvin.is_none() {
            cr3_exif.as_shot_kelvin = crate::raw::read_raw_as_shot_kelvin_bytes(bytes);
        }
        if cr3_exif != ExifData::default() || cr3_captured_at.is_some() {
            return (cr3_exif, cr3_captured_at);
        }
    }

    let mut cursor = Cursor::new(bytes);
    if let Ok(exif_data) = ExifReader::new().read_from_container(&mut cursor) {
        return parse_exif_fields(&exif_data);
    }

    if is_tiff_header(bytes) {
        if let Ok(exif_data) = ExifReader::new().read_raw(bytes.to_vec()) {
            return parse_exif_fields(&exif_data);
        }
    }

    (ExifData::default(), None)
}

/// Parses EXIF metadata from PNG bytes containing an `eXIf` chunk.
pub fn extract_exif_from_png_bytes(bytes: &[u8]) -> (ExifData, Option<String>) {
    if !bytes.starts_with(&PNG_SIG) {
        return (ExifData::default(), None);
    }
    let mut cursor = Cursor::new(bytes);
    match ExifReader::new().read_from_container(&mut cursor) {
        Ok(exif_data) => parse_exif_fields(&exif_data),
        Err(_) => (ExifData::default(), None),
    }
}

/// Parses EXIF metadata from TIFF / 16-bit TIFF or raw EXIF TIFF block bytes.
pub fn extract_exif_from_tiff_bytes(bytes: &[u8]) -> (ExifData, Option<String>) {
    if !is_tiff_header(bytes) {
        return (ExifData::default(), None);
    }
    match ExifReader::new().read_raw(bytes.to_vec()) {
        Ok(exif_data) => parse_exif_fields(&exif_data),
        Err(_) => (ExifData::default(), None),
    }
}

/// Extracts the EXIF `Software` (`0x0131`) ASCII tag from an image file on disk.
pub fn extract_exif_software(path: &Path) -> Option<String> {
    let file = File::open(path).ok()?;
    let mut reader = BufReader::new(file);
    let exif_data = ExifReader::new().read_from_container(&mut reader).ok()?;
    extract_exif_ascii(&exif_data, Tag::Software)
}

/// Extracts the EXIF `Software` (`0x0131`) ASCII tag from in-memory image or raw TIFF EXIF bytes.
pub fn parse_exif_software_bytes(bytes: &[u8]) -> Option<String> {
    let mut cursor = Cursor::new(bytes);
    if let Ok(exif_data) = ExifReader::new().read_from_container(&mut cursor) {
        return extract_exif_ascii(&exif_data, Tag::Software);
    }
    if is_tiff_header(bytes) {
        let exif_data = ExifReader::new().read_raw(bytes.to_vec()).ok()?;
        return extract_exif_ascii(&exif_data, Tag::Software);
    }
    None
}

fn is_tiff_header(bytes: &[u8]) -> bool {
    bytes.starts_with(b"II\x2A\x00") || bytes.starts_with(b"MM\x00\x2A")
}

fn parse_exif_fields(exif_data: &exif::Exif) -> (ExifData, Option<String>) {
    let camera_make = extract_exif_ascii(exif_data, Tag::Make);
    let camera_model = extract_exif_ascii(exif_data, Tag::Model);
    let is_canon = is_canon_camera(camera_make.as_deref(), camera_model.as_deref());

    let lens = extract_exif_ascii(exif_data, Tag::LensModel)
        .or_else(|| {
            if is_canon {
                extract_canon_makernote_lens(exif_data)
            } else {
                None
            }
        })
        .or_else(|| extract_lens_specification(exif_data, camera_model.as_deref()));

    let ps_iso = exif_data
        .get_field(Tag::PhotographicSensitivity, In::PRIMARY)
        .and_then(|f| match &f.value {
            ExifValue::Short(v) => v.first().map(|&n| n as u32),
            ExifValue::Long(v) => v.first().copied(),
            _ => None,
        });
    let rei_iso = exif_data
        .get_field(Tag::RecommendedExposureIndex, In::PRIMARY)
        .and_then(|f| match &f.value {
            ExifValue::Short(v) => v.first().map(|&n| n as u32),
            ExifValue::Long(v) => v.first().copied(),
            _ => None,
        });
    let iso = match (ps_iso, rei_iso) {
        (Some(65_535), Some(rei)) if rei > 0 => Some(rei),
        (None, Some(rei)) if rei > 0 => Some(rei),
        (Some(v), _) if v > 0 => Some(v),
        _ => None,
    };

    let shutter_speed = exif_data
        .get_field(Tag::ExposureTime, In::PRIMARY)
        .and_then(|f| match &f.value {
            ExifValue::Rational(v) => v.first().and_then(|r| format_shutter_speed(r.num, r.denom)),
            _ => None,
        });

    let aperture = exif_data
        .get_field(Tag::FNumber, In::PRIMARY)
        .and_then(|f| match &f.value {
            ExifValue::Rational(v) => v.first().and_then(|r| {
                if r.denom == 0 {
                    None
                } else {
                    let val = r.num as f64 / r.denom as f64;
                    Some((val * 100.0).round() / 100.0)
                }
            }),
            _ => None,
        });

    let focal_length = exif_data
        .get_field(Tag::FocalLength, In::PRIMARY)
        .and_then(|f| match &f.value {
            ExifValue::Rational(v) => v.first().and_then(|r| {
                if r.denom == 0 {
                    None
                } else {
                    let val = r.num as f64 / r.denom as f64;
                    Some((val * 10.0).round() / 10.0)
                }
            }),
            _ => None,
        });

    let offset_str = extract_exif_ascii(exif_data, Tag::OffsetTimeOriginal);
    let raw_dt = extract_exif_ascii(exif_data, Tag::DateTimeOriginal)
        .or_else(|| extract_exif_ascii(exif_data, Tag::DateTimeDigitized))
        .or_else(|| extract_exif_ascii(exif_data, Tag::DateTime));
    let captured_at =
        raw_dt.and_then(|dt| parse_exif_datetime_to_iso8601(&dt, offset_str.as_deref()));

    (
        ExifData {
            camera_make,
            camera_model,
            lens,
            iso,
            shutter_speed,
            aperture,
            focal_length,
            as_shot_kelvin: None,
        },
        captured_at,
    )
}

fn is_canon_camera(camera_make: Option<&str>, camera_model: Option<&str>) -> bool {
    camera_make.is_some_and(|m| m.to_ascii_lowercase().contains("canon"))
        || camera_model.is_some_and(|m| {
            let lower = m.to_ascii_lowercase();
            lower.contains("canon") || lower.contains("eos")
        })
}

fn is_canon_rf_aps_c_model(model: &str) -> bool {
    let lower = model.to_ascii_lowercase();
    ["eos r50", "eos r100", "eos r10", "eos r7"]
        .iter()
        .any(|needle| lower.contains(needle))
}

fn is_canon_rf_model(model: &str) -> bool {
    if is_canon_rf_aps_c_model(model) {
        return true;
    }
    let lower = model.to_ascii_lowercase();
    ["eos rp", "eos r1", "eos r3", "eos r5", "eos r6", "eos r8"]
        .iter()
        .any(|needle| lower.contains(needle))
        || lower.ends_with("eos r")
        || lower.contains("eos r ")
}

fn extract_canon_makernote_lens(exif_data: &exif::Exif) -> Option<String> {
    let field = exif_data.get_field(Tag::MakerNote, In::PRIMARY)?;
    match &field.value {
        ExifValue::Undefined(bytes, _) => resolve_canon_lens_fallback(None, Some(bytes)),
        ExifValue::Byte(bytes) => resolve_canon_lens_fallback(None, Some(bytes)),
        _ => None,
    }
}

fn extract_lens_specification(
    exif_data: &exif::Exif,
    camera_model: Option<&str>,
) -> Option<String> {
    let field = exif_data.get_field(Tag::LensSpecification, In::PRIMARY)?;
    let ExifValue::Rational(rationals) = &field.value else {
        return None;
    };
    if rationals.len() < 4 || rationals[0].denom == 0 || rationals[1].denom == 0 {
        return None;
    }
    let min_fl = rationals[0].num as f64 / rationals[0].denom as f64;
    let max_fl = rationals[1].num as f64 / rationals[1].denom as f64;
    let min_f = if rationals[2].denom == 0 {
        0.0
    } else {
        rationals[2].num as f64 / rationals[2].denom as f64
    };
    let max_f = if rationals[3].denom == 0 {
        0.0
    } else {
        rationals[3].num as f64 / rationals[3].denom as f64
    };
    format_lens_specification(min_fl, max_fl, min_f, max_f, camera_model)
}

/// Resolves popular Canon RF-S / RF lenses from a Canon MakerNote `LensType` ID
/// or an embedded printable ASCII lens model string inside raw MakerNote bytes.
pub fn resolve_canon_lens_fallback(
    lens_type_id: Option<u16>,
    maker_note: Option<&[u8]>,
) -> Option<String> {
    if let Some(id) = lens_type_id {
        let known = match id {
            4154 | 61_493 => Some("RF-S18-45mm F4.5-6.3 IS STM"),
            4155 | 61_494 => Some("RF-S18-150mm F3.5-6.3 IS STM"),
            4156 | 61_495 => Some("RF-S55-210mm F5-7.1 IS STM"),
            4145 | 61_484 => Some("RF50mm F1.8 STM"),
            4144 | 61_483 => Some("RF35mm F1.8 MACRO IS STM"),
            4146 | 61_485 => Some("RF24-70mm F2.8 L IS USM"),
            _ => None,
        };
        if let Some(name) = known {
            return Some(name.to_string());
        }
    }

    let bytes = maker_note?;
    extract_canon_rf_ascii_from_makernote(bytes)
}

fn extract_canon_rf_ascii_from_makernote(bytes: &[u8]) -> Option<String> {
    for start in 0..bytes.len() {
        let rest = &bytes[start..];
        let is_rfs = rest.starts_with(b"RF-S")
            && rest
                .get(4)
                .is_some_and(|&b| b.is_ascii_digit() || b == b' ');
        let is_rf = rest.starts_with(b"RF")
            && rest
                .get(2)
                .is_some_and(|&b| b.is_ascii_digit() || b == b' ');
        if !is_rfs && !is_rf {
            continue;
        }
        let end = rest
            .iter()
            .take(64)
            .position(|&b| !(0x20..=0x7E).contains(&b))
            .unwrap_or_else(|| rest.len().min(64));
        if end < 6 {
            continue;
        }
        if let Ok(candidate) = std::str::from_utf8(&rest[..end]) {
            let trimmed = candidate.trim();
            if trimmed.contains("mm") {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

fn fmt_lens_number(v: f64) -> String {
    let rounded = (v * 10.0).round() / 10.0;
    if (rounded - rounded.round()).abs() < 1e-6 {
        format!("{}", rounded.round() as i64)
    } else {
        format!("{:.1}", rounded)
    }
}

fn approx_eq(a: f64, b: f64) -> bool {
    (a - b).abs() <= 0.15
}

const CANON_RFS_SPECS: [(f64, f64, f64, f64); 4] = [
    (18.0, 45.0, 4.5, 6.3),
    (18.0, 150.0, 3.5, 6.3),
    (55.0, 210.0, 5.0, 7.1),
    (10.0, 18.0, 4.5, 6.3),
];

const CANON_RF_SPECS: [(f64, f64, f64, f64); 5] = [
    (50.0, 50.0, 1.8, 1.8),
    (35.0, 35.0, 1.8, 1.8),
    (24.0, 70.0, 2.8, 2.8),
    (24.0, 105.0, 4.0, 4.0),
    (24.0, 105.0, 4.0, 7.1),
];

fn matches_lens_spec(
    specs: &[(f64, f64, f64, f64)],
    min_fl: f64,
    max_fl: f64,
    min_f: f64,
    max_f: f64,
) -> bool {
    specs.iter().any(|&(fl0, fl1, f0, f1)| {
        approx_eq(min_fl, fl0)
            && approx_eq(max_fl, fl1)
            && approx_eq(min_f, f0)
            && approx_eq(max_f, f1)
    })
}

/// Formats an EXIF `Tag::LensSpecification` (`[min_fl, max_fl, min_f, max_f]`) into a
/// clean human-readable label, recognizing Canon EOS R50 / R10 / R7 RF-S and RF lenses
/// when `camera_model` identifies a Canon EOS R-series body.
pub fn format_lens_specification(
    min_fl: f64,
    max_fl: f64,
    min_f: f64,
    max_f: f64,
    camera_model: Option<&str>,
) -> Option<String> {
    if !min_fl.is_finite()
        || !max_fl.is_finite()
        || min_fl <= 0.0
        || max_fl <= 0.0
        || max_fl < min_fl
    {
        return None;
    }

    let is_prime = (max_fl - min_fl).abs() < 0.05;
    let focal_part = if is_prime {
        format!("{}mm", fmt_lens_number(min_fl))
    } else {
        format!("{}-{}mm", fmt_lens_number(min_fl), fmt_lens_number(max_fl))
    };

    let has_min_f = min_f.is_finite() && min_f > 0.0;
    let has_max_f = max_f.is_finite() && max_f > 0.0;
    let aperture_part = has_min_f.then(|| {
        if has_max_f && (max_f - min_f).abs() >= 0.05 {
            format!("f/{}-{}", fmt_lens_number(min_f), fmt_lens_number(max_f))
        } else {
            format!("f/{}", fmt_lens_number(min_f))
        }
    });

    let base_label = match aperture_part {
        Some(ap) => format!("{} {}", focal_part, ap),
        None => focal_part,
    };

    if let Some(model) = camera_model {
        let eff_max_f = if has_max_f { max_f } else { min_f };
        if is_canon_rf_aps_c_model(model)
            && has_min_f
            && matches_lens_spec(&CANON_RFS_SPECS, min_fl, max_fl, min_f, eff_max_f)
        {
            return Some(format!("RF-S {}", base_label));
        }
        if is_canon_rf_model(model)
            && has_min_f
            && matches_lens_spec(&CANON_RF_SPECS, min_fl, max_fl, min_f, eff_max_f)
        {
            return Some(format!("RF {}", base_label));
        }
    }

    Some(base_label)
}

fn extract_exif_ascii(exif_data: &exif::Exif, tag: Tag) -> Option<String> {
    let field = exif_data.get_field(tag, In::PRIMARY)?;
    match &field.value {
        ExifValue::Ascii(slices) => {
            let joined = slices
                .iter()
                .filter_map(|s| std::str::from_utf8(s).ok())
                .map(|s| s.trim_matches(|c: char| c == '\0' || c.is_whitespace()))
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join(" ");
            if joined.is_empty() {
                None
            } else {
                Some(joined)
            }
        }
        _ => {
            let text = field
                .display_value()
                .to_string()
                .trim_matches(|c: char| c == '"' || c == '\0' || c.is_whitespace())
                .to_string();
            if text.is_empty() {
                None
            } else {
                Some(text)
            }
        }
    }
}

pub fn format_shutter_speed(num: u32, denom: u32) -> Option<String> {
    if num == 0 || denom == 0 {
        return None;
    }
    if num >= denom {
        if num % denom == 0 {
            Some(format!("{}s", num / denom))
        } else {
            let secs = num as f64 / denom as f64;
            let formatted = format!("{:.1}", secs);
            let trimmed = formatted.trim_end_matches('0').trim_end_matches('.');
            Some(format!("{}s", trimmed))
        }
    } else {
        let inv = (denom as f64 / num as f64).round().max(1.0) as u64;
        Some(format!("1/{}", inv))
    }
}

pub fn parse_exif_datetime_to_iso8601(raw: &str, offset: Option<&str>) -> Option<String> {
    // Standard EXIF format: "YYYY:MM:DD HH:MM:SS"
    let trimmed = raw.trim();
    let mut parts = trimmed.split_whitespace();
    let date_part = parts.next()?;
    let time_part = parts.next()?;

    let date_segments: Vec<&str> = date_part.split(':').collect();
    let time_segments: Vec<&str> = time_part.split(':').collect();
    if date_segments.len() != 3 || time_segments.len() != 3 {
        return None;
    }

    let year: u32 = date_segments[0].parse().ok()?;
    let month: u32 = date_segments[1].parse().ok()?;
    let day: u32 = date_segments[2].parse().ok()?;
    let hour: u32 = time_segments[0].parse().ok()?;
    let minute: u32 = time_segments[1].parse().ok()?;
    let second: u32 = time_segments[2].parse().ok()?;

    if year == 0
        || !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || hour > 23
        || minute > 59
        || second > 59
    {
        return None;
    }

    let tz = match offset {
        Some(off) if is_valid_iso_offset(off.trim()) => off.trim().to_string(),
        _ => "Z".to_string(),
    };

    Some(format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}{}",
        year, month, day, hour, minute, second, tz
    ))
}

fn is_valid_iso_offset(s: &str) -> bool {
    if s == "Z" {
        return true;
    }
    let bytes = s.as_bytes();
    bytes.len() == 6
        && (bytes[0] == b'+' || bytes[0] == b'-')
        && bytes[1].is_ascii_digit()
        && bytes[2].is_ascii_digit()
        && bytes[3] == b':'
        && bytes[4].is_ascii_digit()
        && bytes[5].is_ascii_digit()
}
