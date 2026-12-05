//! Sprint v0.68.0 — Google Photos Picker API (`photospicker.mediaitems.readonly`)
//! with automatic `.CR3` / RAW upgrade from configured Google Drive Vault (`image.canon`).

use std::collections::HashSet;
use std::fs;
use std::io::Read;
use std::path::Path;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use url::Url;

use super::oauth::{get_valid_access_token, sanitize_http_err};
use super::open_google_url_in_browser;
pub use super::picker_helpers::{
    build_picker_download_url, index_vault_raws, is_allowed_picker_download_url,
    is_valid_session_id, match_picker_item_to_vault_raw, sanitize_picker_filename,
};
use crate::commands::CatalogService;
use crate::models::PhotoRecord;

const PICKER_API_BASE: &str = "https://photospicker.googleapis.com/v1";
const MAX_PICKER_DOWNLOAD_BYTES: u64 = 100 * 1024 * 1024;
const MAX_PICKER_PAGES: usize = 10;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GooglePhotosPickerSession {
    pub session_id: String,
    pub picker_uri: String,
    pub media_items_set: bool,
    pub poll_interval_ms: u64,
    pub expire_time: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GooglePhotosPickerItem {
    pub id: String,
    pub filename: String,
    pub mime_type: String,
    pub base_url: String,
    pub create_time: Option<String>,
    pub width: Option<u32>,
    pub height: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GooglePhotosPickerImportResult {
    pub total_picked: usize,
    pub imported_count: usize,
    pub upgraded_to_raw_count: usize,
    pub skipped_count: usize,
    pub failed_count: usize,
    pub photos: Vec<PhotoRecord>,
    pub errors: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawPollingConfig {
    poll_interval: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawPickerSession {
    id: String,
    picker_uri: String,
    #[serde(default)]
    media_items_set: bool,
    polling_config: Option<RawPollingConfig>,
    expire_time: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawPickedMediaFile {
    base_url: Option<String>,
    mime_type: Option<String>,
    filename: Option<String>,
    media_file_metadata: Option<RawPickedMetadata>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawPickedMetadata {
    width: Option<u32>,
    height: Option<u32>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawPickedMediaItem {
    id: String,
    create_time: Option<String>,
    #[serde(rename = "type")]
    item_type: Option<String>,
    media_file: Option<RawPickedMediaFile>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawMediaItemsPage {
    #[serde(default)]
    media_items: Vec<RawPickedMediaItem>,
    next_page_token: Option<String>,
}

fn parse_poll_interval_ms(raw: Option<&str>) -> u64 {
    let Some(s) = raw.map(str::trim) else {
        return 3000;
    };
    let secs = s.trim_end_matches('s').parse::<f64>().unwrap_or(3.0);
    (secs * 1000.0).round().clamp(1500.0, 15000.0) as u64
}

fn to_session(raw: RawPickerSession) -> GooglePhotosPickerSession {
    let picker_uri = match Url::parse(raw.picker_uri.trim()) {
        Ok(mut parsed) => {
            let path = parsed.path().to_string();
            if !path.ends_with("/autoclose") {
                parsed.set_path(&format!("{}/autoclose", path.trim_end_matches('/')));
            }
            parsed.to_string()
        }
        Err(_) => raw.picker_uri,
    };
    GooglePhotosPickerSession {
        session_id: raw.id,
        picker_uri,
        media_items_set: raw.media_items_set,
        poll_interval_ms: parse_poll_interval_ms(
            raw.polling_config
                .as_ref()
                .and_then(|p| p.poll_interval.as_deref()),
        ),
        expire_time: raw.expire_time,
    }
}

pub fn create_picker_session(
    service: &CatalogService,
    open_browser: bool,
) -> Result<GooglePhotosPickerSession, String> {
    let cfg = service.get_cloud_settings()?;
    let token = get_valid_access_token(cfg.google_client_id.as_deref())?;
    let resp = ureq::post(&format!("{}/sessions", PICKER_API_BASE))
        .set("Authorization", &format!("Bearer {}", token))
        .set("Content-Type", "application/json")
        .timeout(Duration::from_secs(20))
        .send_string("{}")
        .map_err(|e| {
            format!(
                "Failed to create Google Photos Picker session: {}",
                sanitize_http_err(&e)
            )
        })?;
    let raw: RawPickerSession = resp
        .into_json()
        .map_err(|e| format!("Invalid Google Photos Picker session response: {}", e))?;
    let session = to_session(raw);
    if open_browser {
        open_google_url_in_browser(&session.picker_uri)?;
    }
    Ok(session)
}

pub fn poll_picker_session(
    service: &CatalogService,
    session_id: &str,
) -> Result<GooglePhotosPickerSession, String> {
    let sid = session_id.trim();
    if !is_valid_session_id(sid) {
        return Err("Invalid Google Photos Picker session ID".to_string());
    }
    let cfg = service.get_cloud_settings()?;
    let token = get_valid_access_token(cfg.google_client_id.as_deref())?;
    let resp = ureq::get(&format!("{}/sessions/{}", PICKER_API_BASE, sid))
        .set("Authorization", &format!("Bearer {}", token))
        .timeout(Duration::from_secs(15))
        .call()
        .map_err(|e| {
            format!(
                "Failed to poll Google Photos Picker session: {}",
                sanitize_http_err(&e)
            )
        })?;
    let raw: RawPickerSession = resp
        .into_json()
        .map_err(|e| format!("Invalid Google Photos Picker poll response: {}", e))?;
    Ok(to_session(raw))
}

fn list_picked_photo_items(
    token: &str,
    session_id: &str,
) -> Result<Vec<GooglePhotosPickerItem>, String> {
    let mut items = Vec::new();
    let mut page_token: Option<String> = None;

    for _ in 0..MAX_PICKER_PAGES {
        let mut req = ureq::get(&format!("{}/mediaItems", PICKER_API_BASE))
            .set("Authorization", &format!("Bearer {}", token))
            .query("sessionId", session_id)
            .query("pageSize", "100")
            .timeout(Duration::from_secs(20));
        if let Some(ref pt) = page_token {
            req = req.query("pageToken", pt);
        }
        let resp = req.call().map_err(|e| {
            format!(
                "Failed to list picked Google Photos items: {}",
                sanitize_http_err(&e)
            )
        })?;
        let page: RawMediaItemsPage = resp
            .into_json()
            .map_err(|e| format!("Invalid Google Photos Picker items response: {}", e))?;
        for raw in page.media_items {
            if let Some(ref kind) = raw.item_type {
                if !kind.eq_ignore_ascii_case("PHOTO") {
                    continue;
                }
            }
            let Some(file) = raw.media_file else {
                continue;
            };
            let Some(base_url) = file.base_url.filter(|u| !u.trim().is_empty()) else {
                continue;
            };
            let mime = file.mime_type.unwrap_or_else(|| "image/jpeg".to_string());
            if !mime.to_ascii_lowercase().starts_with("image/") {
                continue;
            }
            let filename =
                sanitize_picker_filename(file.filename.as_deref().unwrap_or(""), &raw.id);
            items.push(GooglePhotosPickerItem {
                id: raw.id,
                filename,
                mime_type: mime,
                base_url,
                create_time: raw.create_time,
                width: file.media_file_metadata.as_ref().and_then(|m| m.width),
                height: file.media_file_metadata.as_ref().and_then(|m| m.height),
            });
        }
        match page.next_page_token.filter(|t| !t.trim().is_empty()) {
            Some(next) => page_token = Some(next),
            None => break,
        }
    }
    Ok(items)
}

fn download_picker_image(base_url: &str, token: &str, dest_path: &Path) -> Result<(), String> {
    let mut current_url = build_picker_download_url(base_url)?;
    // Disable automatic redirects so every 3xx hop is strictly validated against *.googleusercontent.com
    let agent = ureq::AgentBuilder::new()
        .redirects(0)
        .timeout(Duration::from_secs(60))
        .build();

    let mut resp = None;
    for _hop in 0..=3 {
        if !is_allowed_picker_download_url(&current_url) {
            return Err("Refused redirect to non-Google Photos host".to_string());
        }
        let r = agent
            .get(&current_url)
            .set("Authorization", &format!("Bearer {}", token))
            .call()
            .map_err(|e| format!("Download failed: {}", sanitize_http_err(&e)))?;
        if matches!(r.status(), 301 | 302 | 303 | 307 | 308) {
            let loc = r
                .header("Location")
                .ok_or_else(|| "Redirect missing Location header".to_string())?;
            let base =
                Url::parse(&current_url).map_err(|_| "Malformed redirect base URL".to_string())?;
            let next = base
                .join(loc.trim())
                .map_err(|_| "Malformed redirect Location URL".to_string())?;
            current_url = next.to_string();
            continue;
        }
        resp = Some(r);
        break;
    }
    let resp =
        resp.ok_or_else(|| "Too many redirects downloading Google Photos image".to_string())?;

    let mut reader = resp.into_reader().take(MAX_PICKER_DOWNLOAD_BYTES + 1);
    let mut bytes = Vec::new();
    reader
        .read_to_end(&mut bytes)
        .map_err(|e| format!("Failed reading downloaded bytes: {}", e))?;
    if bytes.is_empty() {
        return Err("Downloaded image was empty".to_string());
    }
    if bytes.len() as u64 > MAX_PICKER_DOWNLOAD_BYTES {
        return Err("Downloaded image exceeded 100 MB safety limit".to_string());
    }
    fs::write(dest_path, &bytes)
        .map_err(|e| format!("Failed writing '{}': {}", dest_path.display(), e))?;
    Ok(())
}

/// Imports all photos selected in a completed Google Photos Picker session.
/// Whenever a matching 14-bit `.CR3` / RAW exists in the configured Google Drive Vault
/// (`image.canon`), imports that lossless `.CR3` RAW directly instead of the JPEG!
pub fn import_picker_session_items(
    service: &CatalogService,
    session_id: &str,
) -> Result<GooglePhotosPickerImportResult, String> {
    let sid = session_id.trim();
    if !is_valid_session_id(sid) {
        return Err("Invalid Google Photos Picker session ID".to_string());
    }
    let cfg = service.get_cloud_settings()?;
    let token = get_valid_access_token(cfg.google_client_id.as_deref())?;
    let picked = list_picked_photo_items(&token, sid)?;

    let vault_index = cfg
        .vault_folder
        .as_deref()
        .map(Path::new)
        .map(index_vault_raws)
        .unwrap_or_default();

    let import_dir = service.cache_dir().join("google-photos-imports").join(sid);
    let mut import_dir_created = false;

    let mut photos = Vec::new();
    let mut errors = Vec::new();
    let mut used_names: HashSet<String> = HashSet::new();
    let mut imported_count = 0usize;
    let mut upgraded_to_raw_count = 0usize;
    let mut skipped_count = 0usize;
    let mut failed_count = 0usize;

    for item in &picked {
        if let Some(raw_path) = match_picker_item_to_vault_raw(&vault_index, &item.filename) {
            match service.import_single_file(raw_path) {
                Ok(Some(rec)) => {
                    imported_count += 1;
                    upgraded_to_raw_count += 1;
                    photos.push(rec);
                }
                Ok(None) => skipped_count += 1,
                Err(err) => {
                    failed_count += 1;
                    errors.push(format!("{}: {}", item.filename, err));
                }
            }
            continue;
        }

        if !import_dir_created {
            fs::create_dir_all(&import_dir).map_err(|e| {
                format!(
                    "Failed to create import folder '{}': {}",
                    import_dir.display(),
                    e
                )
            })?;
            import_dir_created = true;
        }
        let mut final_name = item.filename.clone();
        if !used_names.insert(final_name.to_ascii_lowercase()) {
            let stem = Path::new(&item.filename)
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("photo");
            let ext = Path::new(&item.filename)
                .extension()
                .and_then(|e| e.to_str())
                .unwrap_or("jpg");
            let id_tag: String = item
                .id
                .chars()
                .filter(|c| c.is_ascii_alphanumeric())
                .take(8)
                .collect();
            final_name = format!("{}_{}.{}", stem, id_tag, ext);
            used_names.insert(final_name.to_ascii_lowercase());
        }
        let dest = import_dir.join(&final_name);

        let already_on_disk = dest.is_file();
        if !already_on_disk {
            if let Err(err) = download_picker_image(&item.base_url, &token, &dest) {
                failed_count += 1;
                errors.push(format!("{}: {}", item.filename, err));
                continue;
            }
        }
        match service.import_single_file(&dest) {
            Ok(Some(rec)) => {
                imported_count += 1;
                photos.push(rec);
            }
            Ok(None) => skipped_count += 1,
            Err(err) => {
                if !already_on_disk {
                    let _ = fs::remove_file(&dest);
                }
                failed_count += 1;
                errors.push(format!("{}: {}", item.filename, err));
            }
        }
    }

    Ok(GooglePhotosPickerImportResult {
        total_picked: picked.len(),
        imported_count,
        upgraded_to_raw_count,
        skipped_count,
        failed_count,
        photos,
        errors,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_picker_ssrf_and_filename_sanitization() {
        assert!(is_allowed_picker_download_url(
            "https://lh3.googleusercontent.com/lr/AFBm1_test"
        ));
        assert!(!is_allowed_picker_download_url(
            "http://lh3.googleusercontent.com/x"
        ));
        assert!(!is_allowed_picker_download_url(
            "https://evil.com/lh3.googleusercontent.com"
        ));
        assert!(!is_allowed_picker_download_url(
            "https://user@lh3.googleusercontent.com/x"
        ));
        assert!(!is_allowed_picker_download_url("https://127.0.0.1/secret"));

        assert_eq!(
            sanitize_picker_filename("../../etc/passwd", "id1"),
            "passwd.jpg"
        );
        assert_eq!(sanitize_picker_filename("evil.html", "id3"), "evil.jpg");
        assert_eq!(
            sanitize_picker_filename("CON.jpg", "id4"),
            "gphotos_id4.jpg"
        );
        assert_eq!(
            sanitize_picker_filename("IMG_4021.JPG", "id2"),
            "IMG_4021.jpg"
        );
        assert!(sanitize_picker_filename("   ", "abc123").starts_with("gphotos_abc123"));
        assert!(is_valid_session_id("sess_abc-123"));
        assert!(!is_valid_session_id("../escape"));
        assert_eq!(
            build_picker_download_url("https://lh3.googleusercontent.com/lr/abc?foo=1").unwrap(),
            "https://lh3.googleusercontent.com/lr/abc=d?foo=1"
        );
    }

    #[test]
    fn test_vault_index_prefers_cr3_over_other_raws() {
        let dir = std::env::temp_dir().join(format!("dk_vault_test_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let dng = dir.join("IMG_8899.DNG");
        let cr3 = dir.join("IMG_8899.CR3");
        let jpg = dir.join("IMG_8899.JPG");
        fs::write(&dng, b"dng").unwrap();
        fs::write(&cr3, b"cr3").unwrap();
        fs::write(&jpg, b"jpg").unwrap();

        let index = index_vault_raws(&dir);
        let matched = match_picker_item_to_vault_raw(&index, "IMG_8899_edited.JPG")
            .expect("should match IMG_8899");
        assert_eq!(
            matched
                .extension()
                .and_then(|e| e.to_str())
                .unwrap()
                .to_ascii_lowercase(),
            "cr3"
        );
        let _ = fs::remove_dir_all(&dir);
    }
}
