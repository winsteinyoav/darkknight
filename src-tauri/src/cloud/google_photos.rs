//! Google Photos `photoslibrary.appendonly` Publisher (`v0.63.0`).
//!
//! Renders selected keepers via DarkKnight's native Rust export pipeline (default: ISO 21496-1
//! Ultra HDR JPEG with full EXIF), stamps lightweight `dk:MasterUid` provenance for Smart Relink,
//! optionally updates adjacent `.xmp` sidecars inside Google Drive Vault, uploads bytes to Google
//! Photos, attaches to an optional app-created album, and records `productUrl` + `editHash` in SQLite.

use std::fs;
use std::path::Path;
use std::time::Duration;

use chrono::Utc;
use serde::Deserialize;

use crate::commands::CatalogService;
use crate::db::PhotoPublishRecord;
use crate::imaging::cull_scan::set_background_progress;
use crate::models::{ExportColorSpace, ExportFormat, ExportOptions};

use super::oauth::{get_valid_access_token, sanitize_http_err};
use super::relink::stamp_jpeg_master_uid;
use super::{
    compute_edit_hash, compute_master_uid, GooglePhotosPublishItemResult,
    GooglePhotosPublishOptions, GooglePhotosPublishResult,
};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AlbumsListResponse {
    albums: Option<Vec<GoogleAlbum>>,
    next_page_token: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GoogleAlbum {
    id: String,
    title: Option<String>,
    product_url: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BatchCreateResponse {
    new_media_item_results: Option<Vec<NewMediaItemResult>>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct NewMediaItemResult {
    upload_token: Option<String>,
    status: Option<RpcStatus>,
    media_item: Option<CreatedMediaItem>,
}

#[derive(Debug, Deserialize)]
struct RpcStatus {
    code: Option<i32>,
    message: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreatedMediaItem {
    id: String,
    product_url: Option<String>,
}

fn format_ext_and_mime(fmt: ExportFormat) -> (&'static str, &'static str) {
    match fmt {
        ExportFormat::UltraHdrJpeg | ExportFormat::Jpeg => ("jpg", "image/jpeg"),
        ExportFormat::HdrAvif | ExportFormat::Avif => ("avif", "image/avif"),
        ExportFormat::Png => ("png", "image/png"),
        ExportFormat::Webp => ("webp", "image/webp"),
        ExportFormat::Tiff16 | ExportFormat::Tiff32f => ("tif", "image/tiff"),
    }
}

fn format_name(fmt: ExportFormat) -> &'static str {
    match fmt {
        ExportFormat::UltraHdrJpeg => "ultraHdrJpeg",
        ExportFormat::Jpeg => "jpeg",
        ExportFormat::HdrAvif => "hdrAvif",
        ExportFormat::Avif => "avif",
        ExportFormat::Png => "png",
        ExportFormat::Webp => "webp",
        ExportFormat::Tiff16 => "tiff16",
        ExportFormat::Tiff32f => "tiff32f",
    }
}

fn find_or_create_album(
    access_token: &str,
    title: &str,
) -> Result<(String, Option<String>), String> {
    let clean = title.trim();
    let mut page_token: Option<String> = None;
    for _ in 0..20 {
        let mut req = ureq::get("https://photoslibrary.googleapis.com/v1/albums")
            .query("pageSize", "50")
            .set("Authorization", &format!("Bearer {}", access_token))
            .timeout(Duration::from_secs(15));
        if let Some(ref tok) = page_token {
            req = req.query("pageToken", tok);
        }
        let resp = req.call().map_err(|e| {
            format!(
                "Failed to list Google Photos albums before creating '{}': {}",
                clean,
                sanitize_http_err(&e)
            )
        })?;
        let list: AlbumsListResponse = resp
            .into_json()
            .map_err(|e| format!("Invalid Google Photos albums list JSON: {}", e))?;
        if let Some(found) = list
            .albums
            .unwrap_or_default()
            .into_iter()
            .find(|a| a.title.as_deref().map(str::trim) == Some(clean))
        {
            return Ok((found.id, found.product_url));
        }
        match list.next_page_token.filter(|t| !t.trim().is_empty()) {
            Some(next) => page_token = Some(next),
            None => break,
        }
    }

    let body = serde_json::json!({ "album": { "title": clean } });
    let resp = ureq::post("https://photoslibrary.googleapis.com/v1/albums")
        .set("Authorization", &format!("Bearer {}", access_token))
        .timeout(Duration::from_secs(15))
        .send_json(body)
        .map_err(|e| {
            format!(
                "Failed to create Google Photos album '{}': {}",
                clean,
                sanitize_http_err(&e)
            )
        })?;
    let album: GoogleAlbum = resp
        .into_json()
        .map_err(|e| format!("Invalid Google Photos album response: {}", e))?;
    Ok((album.id, album.product_url))
}

fn upload_raw_bytes(
    access_token: &str,
    bytes: &[u8],
    file_name: &str,
    mime_type: &str,
) -> Result<String, String> {
    let safe_name: String = file_name
        .chars()
        .filter(|c| c.is_ascii() && !c.is_control() && !matches!(c, '"' | '\\' | '/' | '\r' | '\n'))
        .collect();
    let resp = ureq::post("https://photoslibrary.googleapis.com/v1/uploads")
        .set("Authorization", &format!("Bearer {}", access_token))
        .set("Content-type", "application/octet-stream")
        .set("X-Goog-Upload-Content-Type", mime_type)
        .set("X-Goog-Upload-Protocol", "raw")
        .set(
            "X-Goog-Upload-File-Name",
            if safe_name.is_empty() {
                "photo.jpg"
            } else {
                &safe_name
            },
        )
        .timeout(Duration::from_secs(90))
        .send_bytes(bytes)
        .map_err(|e| format!("Google Photos upload failed: {}", sanitize_http_err(&e)))?;
    resp.into_string()
        .map(|s| s.trim().to_string())
        .map_err(|e| format!("Failed to read upload token: {}", e))
}

fn create_media_item(
    access_token: &str,
    upload_token: &str,
    file_name: &str,
    album_id: Option<&str>,
) -> Result<(String, String), String> {
    let mut payload = serde_json::json!({
        "newMediaItems": [{
            "description": format!("Published by DarkKnight ({})", file_name),
            "simpleMediaItem": {
                "fileName": file_name,
                "uploadToken": upload_token
            }
        }]
    });
    if let Some(aid) = album_id {
        payload["albumId"] = serde_json::Value::String(aid.to_string());
    }
    let resp = ureq::post("https://photoslibrary.googleapis.com/v1/mediaItems:batchCreate")
        .set("Authorization", &format!("Bearer {}", access_token))
        .timeout(Duration::from_secs(30))
        .send_json(payload)
        .map_err(|e| {
            format!(
                "Google Photos batchCreate failed: {}",
                sanitize_http_err(&e)
            )
        })?;
    let parsed: BatchCreateResponse = resp
        .into_json()
        .map_err(|e| format!("Invalid Google Photos batchCreate JSON: {}", e))?;
    let first = parsed
        .new_media_item_results
        .unwrap_or_default()
        .into_iter()
        .next()
        .ok_or_else(|| "Google Photos returned empty batchCreate result".to_string())?;
    let _ = first.upload_token;
    if let Some(ref st) = first.status {
        if st.code.unwrap_or(0) != 0 {
            return Err(st.message.clone().unwrap_or_else(|| {
                format!("Google Photos status error {}", st.code.unwrap_or(-1))
            }));
        }
    }
    let item = first
        .media_item
        .ok_or_else(|| "Google Photos did not return created mediaItem".to_string())?;
    let url = item
        .product_url
        .unwrap_or_else(|| "https://photos.google.com/".to_string());
    Ok((item.id, url))
}

struct ProgressResetGuard {
    total: usize,
    finished: bool,
}

impl Drop for ProgressResetGuard {
    fn drop(&mut self) {
        if !self.finished {
            set_background_progress(false, 0, self.total, "Idle");
        }
    }
}

/// Publishes one or more catalog photos directly to Google Photos via `photoslibrary.appendonly`.
pub fn publish_photos_to_google_photos(
    svc: &CatalogService,
    options: GooglePhotosPublishOptions,
) -> Result<GooglePhotosPublishResult, String> {
    if options.photo_ids.is_empty() {
        return Err("Select at least one photo to publish".to_string());
    }
    let total = options.photo_ids.len();
    set_background_progress(true, 0, total, "Publishing");
    let mut progress_guard = ProgressResetGuard {
        total,
        finished: false,
    };

    let cfg = svc.get_cloud_settings()?;
    // Verify OAuth credentials/token upfront before rendering
    let _ = get_valid_access_token(cfg.google_client_id.as_deref())?;
    let fmt = options.format.unwrap_or(ExportFormat::UltraHdrJpeg);
    let fmt_str = format_name(fmt);
    let quality = options.quality.unwrap_or(92).clamp(60, 100);
    let write_xmp = options
        .write_xmp_sidecars
        .unwrap_or(cfg.auto_write_xmp_on_publish);
    let skip_unchanged = options.skip_unchanged.unwrap_or(true);
    let album_title = options
        .album_title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let mut album_id: Option<String> = None;
    let mut album_url: Option<String> = None;
    let mut album_resolved = album_title.is_none();

    let tmp_dir = svc.cache_dir().join("publish_tmp");
    let _ = fs::create_dir_all(&tmp_dir);
    let (ext, mime) = format_ext_and_mime(fmt);

    let mut items = Vec::with_capacity(total);
    let mut published_count = 0usize;
    let mut skipped_count = 0usize;
    let mut failed_count = 0usize;

    for (idx, photo_id) in options.photo_ids.iter().enumerate() {
        let photo = match svc.get_photo(photo_id) {
            Ok(Some(p)) => p,
            Ok(None) => {
                failed_count += 1;
                items.push(GooglePhotosPublishItemResult {
                    photo_id: photo_id.clone(),
                    file_name: photo_id.clone(),
                    ok: false,
                    skipped: false,
                    media_item_id: None,
                    product_url: None,
                    prev_product_url: None,
                    xmp_written: false,
                    error: Some("Photo not found in catalog".to_string()),
                });
                set_background_progress(true, idx + 1, total, "Publishing");
                continue;
            }
            Err(e) => {
                failed_count += 1;
                items.push(GooglePhotosPublishItemResult {
                    photo_id: photo_id.clone(),
                    file_name: photo_id.clone(),
                    ok: false,
                    skipped: false,
                    media_item_id: None,
                    product_url: None,
                    prev_product_url: None,
                    xmp_written: false,
                    error: Some(e),
                });
                set_background_progress(true, idx + 1, total, "Publishing");
                continue;
            }
        };

        let edit_hash = compute_edit_hash(&photo.edits);
        let prev_state = svc.get_photo_publish_state(&photo.id).ok().flatten();
        if skip_unchanged {
            if let Some(ref prev) = prev_state {
                let same_format = prev.published_format == fmt_str;
                let same_album = prev.album_title.as_deref().map(str::trim)
                    == album_title.as_deref().map(str::trim);
                if prev.edit_hash == edit_hash && same_format && same_album {
                    skipped_count += 1;
                    items.push(GooglePhotosPublishItemResult {
                        photo_id: photo.id.clone(),
                        file_name: photo.file_name.clone(),
                        ok: true,
                        skipped: true,
                        media_item_id: Some(prev.media_item_id.clone()),
                        product_url: Some(prev.product_url.clone()),
                        prev_product_url: prev.prev_product_url.clone(),
                        xmp_written: false,
                        error: None,
                    });
                    set_background_progress(true, idx + 1, total, "Publishing");
                    continue;
                }
            }
        }

        // Refresh access token per photo (in-memory cache hit when still valid) so long batches never 401
        let access_token = get_valid_access_token(cfg.google_client_id.as_deref())?;
        if !album_resolved {
            if let Some(ref title) = album_title {
                let (id, url) = find_or_create_album(&access_token, title)?;
                album_id = Some(id);
                album_url = url;
            }
            album_resolved = true;
        }

        let xmp_written = if write_xmp {
            svc.export_xmp_sidecar(&photo.id).is_ok()
        } else {
            false
        };

        let stem = Path::new(&photo.file_name)
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("photo");
        let upload_name = format!("{}.{}", stem, ext);
        let tmp_path = tmp_dir.join(format!("{}_{}.{}", photo.id, idx, ext));
        let export_opts = ExportOptions {
            format: fmt,
            quality,
            output_path: tmp_path.to_string_lossy().to_string(),
            max_edge: None,
            watermark: None,
            include_exif: true,
            color_space: ExportColorSpace::Srgb,
            output_sharpening: None,
            border: None,
        };

        let master_uid = prev_state
            .as_ref()
            .map(|p| p.master_uid.clone())
            .unwrap_or_else(|| compute_master_uid(&photo));

        let step_res: Result<(String, String), String> = (|| {
            svc.export_photo(&photo.id, export_opts)?;
            let raw_bytes = fs::read(&tmp_path)
                .map_err(|e| format!("Failed to read rendered publish file: {}", e))?;
            let final_bytes = if matches!(fmt, ExportFormat::Jpeg | ExportFormat::UltraHdrJpeg) {
                stamp_jpeg_master_uid(&raw_bytes, &master_uid, &photo.file_name)
            } else {
                raw_bytes
            };
            let upload_tok = upload_raw_bytes(&access_token, &final_bytes, &upload_name, mime)?;
            create_media_item(
                &access_token,
                &upload_tok,
                &upload_name,
                album_id.as_deref(),
            )
        })();
        let _ = fs::remove_file(&tmp_path);

        match step_res {
            Ok((media_id, product_url)) => {
                let prev_url = prev_state.as_ref().map(|p| p.product_url.clone());
                let rec = PhotoPublishRecord {
                    photo_id: photo.id.clone(),
                    provider: "google_photos".to_string(),
                    media_item_id: media_id.clone(),
                    product_url: product_url.clone(),
                    album_id: album_id.clone(),
                    album_title: album_title.clone(),
                    published_format: fmt_str.to_string(),
                    edit_hash,
                    master_uid,
                    published_at: Utc::now().to_rfc3339(),
                    prev_product_url: prev_url.clone(),
                };
                let db_err = svc.save_photo_publish_state(&rec).err();
                published_count += 1;
                items.push(GooglePhotosPublishItemResult {
                    photo_id: photo.id,
                    file_name: photo.file_name,
                    ok: true,
                    skipped: false,
                    media_item_id: Some(media_id),
                    product_url: Some(product_url),
                    prev_product_url: prev_url,
                    xmp_written,
                    error: db_err.map(|e| format!("Uploaded, but receipt save failed: {}", e)),
                });
            }
            Err(err) => {
                failed_count += 1;
                items.push(GooglePhotosPublishItemResult {
                    photo_id: photo.id,
                    file_name: photo.file_name,
                    ok: false,
                    skipped: false,
                    media_item_id: None,
                    product_url: None,
                    prev_product_url: None,
                    xmp_written,
                    error: Some(err),
                });
            }
        }
        set_background_progress(true, idx + 1, total, "Publishing");
    }

    progress_guard.finished = true;
    set_background_progress(false, total, total, "Published");
    Ok(GooglePhotosPublishResult {
        total_count: total,
        published_count,
        skipped_count,
        failed_count,
        album_id,
        album_title,
        album_url,
        items,
    })
}
