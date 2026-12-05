//! URL validation, filename sanitization, and Drive Vault `.CR3` indexing helpers for Picker.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use url::Url;
use walkdir::WalkDir;

use crate::raw::is_raw_extension;

const ALLOWED_PICKER_EXTS: &[&str] = &[
    "jpg", "jpeg", "png", "webp", "heic", "heif", "hif", "cr3", "cr2", "dng", "nef", "arw", "raf",
    "orf", "rw2",
];

const WINDOWS_RESERVED_STEMS: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

pub fn is_valid_session_id(id: &str) -> bool {
    let s = id.trim();
    !s.is_empty()
        && s.len() <= 160
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// Strict SSRF guard: Picker media downloads may ONLY hit `https://*.googleusercontent.com/`.
pub fn is_allowed_picker_download_url(raw_url: &str) -> bool {
    let Ok(parsed) = Url::parse(raw_url.trim()) else {
        return false;
    };
    if parsed.scheme() != "https"
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.port().is_some()
    {
        return false;
    }
    let Some(host) = parsed.host_str() else {
        return false;
    };
    let lower = host.to_ascii_lowercase();
    lower == "googleusercontent.com" || lower.ends_with(".googleusercontent.com")
}

pub fn build_picker_download_url(base_url: &str) -> Result<String, String> {
    if !is_allowed_picker_download_url(base_url) {
        return Err("Refused non-Google Photos media download URL".to_string());
    }
    let mut parsed = Url::parse(base_url.trim())
        .map_err(|_| "Malformed Google Photos media download URL".to_string())?;
    let path = parsed.path().to_string();
    if !path.ends_with("=d") {
        parsed.set_path(&format!("{}=d", path));
    }
    let final_url = parsed.to_string();
    if !is_allowed_picker_download_url(&final_url) {
        return Err("Refused non-Google Photos media download URL".to_string());
    }
    Ok(final_url)
}

fn is_windows_reserved_stem(stem: &str) -> bool {
    let upper = stem.trim().to_ascii_uppercase();
    WINDOWS_RESERVED_STEMS.contains(&upper.as_str())
}

/// Sanitizes an untrusted remote filename so it can never traverse directories, use Windows
/// reserved device names, or write non-image extensions (e.g. `.html`/`.svg`) into cache.
pub fn sanitize_picker_filename(raw_name: &str, fallback_id: &str) -> String {
    let base = Path::new(raw_name)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .trim();
    let cleaned: String = base
        .chars()
        .filter(|c| {
            !c.is_control() && !matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|')
        })
        .take(120)
        .collect();
    let trimmed = cleaned.trim_matches('.').trim();
    let short_id: String = fallback_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .take(16)
        .collect();
    let fallback_stem = format!(
        "gphotos_{}",
        if short_id.is_empty() {
            "item"
        } else {
            &short_id
        }
    );
    if trimmed.is_empty() {
        return format!("{}.jpg", fallback_stem);
    }
    let path = Path::new(trimmed);
    let raw_stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .trim_matches('.');
    let first_segment = raw_stem.split('.').next().unwrap_or("");
    let safe_stem = if raw_stem.is_empty()
        || is_windows_reserved_stem(raw_stem)
        || is_windows_reserved_stem(first_segment)
    {
        fallback_stem.as_str()
    } else {
        raw_stem
    };
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .filter(|e| ALLOWED_PICKER_EXTS.contains(&e.as_str()))
        .unwrap_or_else(|| "jpg".to_string());
    format!("{}.{}", safe_stem, ext)
}

pub fn normalized_stem(file_name: &str) -> String {
    let stem = Path::new(file_name)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or(file_name)
        .trim()
        .to_ascii_lowercase();
    stem.trim_end_matches("_edited")
        .trim_end_matches("_uhdr")
        .trim_end_matches("_hdr")
        .trim_end_matches("-effects")
        .trim_end_matches("~2")
        .to_string()
}

/// Indexes all RAW files inside the user's configured Google Drive Vault (`image.canon`) by
/// lowercase stem, always preferring `.CR3` over other RAW formats when duplicates exist.
pub fn index_vault_raws(vault_folder: &Path) -> HashMap<String, PathBuf> {
    let mut map: HashMap<String, PathBuf> = HashMap::new();
    if !vault_folder.is_dir() {
        return map;
    }
    for entry in WalkDir::new(vault_folder)
        .max_depth(6)
        .follow_links(false)
        .into_iter()
        .flatten()
    {
        if !entry.file_type().is_file() {
            continue;
        }
        let path = entry.path();
        let Some(ext) = path.extension().and_then(|e| e.to_str()) else {
            continue;
        };
        if !is_raw_extension(ext) {
            continue;
        }
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        let stem = normalized_stem(name);
        if stem.is_empty() {
            continue;
        }
        let is_cr3 = ext.eq_ignore_ascii_case("cr3");
        match map.get(&stem) {
            None => {
                map.insert(stem, path.to_path_buf());
            }
            Some(existing) => {
                let existing_cr3 = existing
                    .extension()
                    .and_then(|e| e.to_str())
                    .map(|e| e.eq_ignore_ascii_case("cr3"))
                    .unwrap_or(false);
                if is_cr3 && !existing_cr3 {
                    map.insert(stem, path.to_path_buf());
                }
            }
        }
    }
    map
}

pub fn match_picker_item_to_vault_raw<'a>(
    vault_index: &'a HashMap<String, PathBuf>,
    filename: &str,
) -> Option<&'a PathBuf> {
    let stem = normalized_stem(filename);
    if stem.is_empty() {
        return None;
    }
    vault_index.get(&stem)
}
