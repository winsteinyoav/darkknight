//! Sprint v0.63.0 — Google Drive Negative Vault & 1-Click Publish to Google Photos.
//!
//! Architecture:
//! - Negatives (14-bit `.CR3` + `.xmp` sidecars) stay lossless in Google Drive (mounted locally
//!   via Google Drive for Desktop, auto-fed by `image.canon` or manual vault folder sync).
//! - Finished keepers publish 1-click as Ultra HDR JPEGs / JPEGs / 10-bit HDR AVIFs to Google
//!   Photos via `photoslibrary.appendonly`, tracking `Published` / `Modified` state + `productUrl`
//!   in SQLite v9 (`photo_publish_state`) and keeping OAuth secrets strictly in OS Keychain.

pub mod drive;
pub mod drive_trash;
pub mod google_photos;
pub mod oauth;
pub mod picker;
pub mod picker_helpers;
pub mod relink;

pub use drive::{
    sweep_orphaned_drive_parts, DriveCacheEvictResult, DriveCacheStats, DriveSyncOptions,
    DriveSyncProgressEvent, DriveSyncResult, DEFAULT_DRIVE_CACHE_MAX_BYTES,
    DRIVE_SYNC_PROGRESS_EVENT,
};
pub use drive_trash::DriveTrashResult;
pub use oauth::OAuthClientJsonImportResult;

use std::ops::Deref;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use std::process::Command;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::db::PhotoPublishRecord;
use crate::models::{EditSettings, ExportFormat, PhotoRecord};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GooglePhotosAuthStatus {
    pub connected: bool,
    pub has_client_config: bool,
    pub client_id: Option<String>,
    pub scopes: Vec<String>,
    pub token_storage: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GooglePhotosPublishOptions {
    pub photo_ids: Vec<String>,
    pub format: Option<ExportFormat>,
    pub quality: Option<u8>,
    pub album_title: Option<String>,
    pub write_xmp_sidecars: Option<bool>,
    pub skip_unchanged: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GooglePhotosPublishItemResult {
    pub photo_id: String,
    pub file_name: String,
    pub ok: bool,
    pub skipped: bool,
    pub media_item_id: Option<String>,
    pub product_url: Option<String>,
    pub prev_product_url: Option<String>,
    pub xmp_written: bool,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GooglePhotosPublishResult {
    pub total_count: usize,
    pub published_count: usize,
    pub skipped_count: usize,
    pub failed_count: usize,
    pub album_id: Option<String>,
    pub album_title: Option<String>,
    pub album_url: Option<String>,
    pub items: Vec<GooglePhotosPublishItemResult>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhotoPublishStatusItem {
    #[serde(flatten)]
    pub record: PhotoPublishRecord,
    pub is_modified: bool,
}

impl Deref for PhotoPublishStatusItem {
    type Target = PhotoPublishRecord;
    fn deref(&self) -> &Self::Target {
        &self.record
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SmartRelinkResult {
    pub matched: bool,
    pub matched_photo_id: Option<String>,
    pub matched_file_name: Option<String>,
    pub matched_is_raw: bool,
    pub match_tier: String,
    pub detail: String,
}

/// Deterministic SHA-256 hash of a photo's normalized `EditSettings` so DarkKnight detects
/// cleanly whether a published photo is up-to-date (`published`) or edited since publish (`modified`).
pub fn compute_edit_hash(edits: &EditSettings) -> String {
    let serialized = serde_json::to_string(&edits.clamped()).unwrap_or_default();
    let digest = Sha256::digest(serialized.as_bytes());
    hex_prefix(&digest, 16)
}

/// Stable provenance identifier (`dk:<16-hex>`) derived from the master photo ID + filename,
/// embedded in exported JPEGs for Tier-1 instant Smart Relinking back to the 14-bit RAW master.
pub fn compute_master_uid(photo: &PhotoRecord) -> String {
    let mut h = Sha256::new();
    h.update(photo.id.as_bytes());
    h.update(b":");
    h.update(photo.file_name.as_bytes());
    format!("dk:{}", hex_prefix(&h.finalize(), 16))
}

pub(crate) fn hex_prefix(bytes: &[u8], hex_chars: usize) -> String {
    let mut s = String::with_capacity(hex_chars);
    for &b in bytes.iter().take(hex_chars.div_ceil(2)) {
        use std::fmt::Write as _;
        let _ = write!(&mut s, "{:02x}", b);
    }
    s.truncate(hex_chars);
    s
}

/// Validates that a URL belongs strictly to Google's official OAuth or Photos domains before
/// launching the system browser (prevents arbitrary command/URL injection).
pub fn is_allowed_external_google_url(url: &str) -> bool {
    let trimmed = url.trim();
    (trimmed.starts_with("https://accounts.google.com/")
        || trimmed.starts_with("https://photos.google.com/")
        || trimmed.starts_with("https://photospicker.google.com/"))
        && !trimmed
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || c == '"' || c == '\'')
}

/// Opens a validated Google OAuth or Google Photos `productUrl` in the user's default browser.
pub fn open_google_url_in_browser(url: &str) -> Result<(), String> {
    let clean = url.trim();
    if !is_allowed_external_google_url(clean) {
        return Err("Refused to open non-Google external URL".to_string());
    }
    #[cfg(target_os = "windows")]
    {
        Command::new("rundll32")
            .args(["url.dll,FileProtocolHandler", clean])
            .spawn()
            .map_err(|e| format!("Failed to open browser on Windows: {}", e))?;
        Ok(())
    }
    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .arg(clean)
            .spawn()
            .map_err(|e| format!("Failed to open browser on macOS: {}", e))?;
        Ok(())
    }
    #[cfg(all(unix, not(target_os = "macos"), not(target_os = "android"), not(target_os = "ios")))]
    {
        Command::new("xdg-open")
            .arg(clean)
            .spawn()
            .map_err(|e| format!("Failed to open browser on Linux: {}", e))?;
        Ok(())
    }
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = clean;
        Err("External browser launch on mobile is handled by the system WebView / Intent".to_string())
    }
}
