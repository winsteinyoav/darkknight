//! Parallel Safe Google Drive Trash Engine (`v0.86.0`).
//!
//! Safety invariants:
//! - ONLY uses `PATCH /drive/v3/files/{id}?supportsAllDrives=true` with `{"trashed":true}`
//!   (30-day recoverable Google Drive Trash) — ZERO permanent deletion endpoints exist here.
//! - Expands each catalog photo to its primary `gdrive:<id>` plus all shadowed twins recorded in
//!   `paired_source_uids_json` (e.g. paired `.JPG` beside `.CR3`).
//! - Virtual-copy guard checks `count_photos_by_file_path` & active references so shared backing
//!   files are NEVER trashed remotely or deleted locally while a surviving virtual copy exists.
//! - 1–4 Drive IDs run in parallel across a bounded 4-worker thread pool (`PATCH`);
//!   5+ Drive IDs use `POST /batch/drive/v3` (`multipart/mixed`, max 50 sub-requests/chunk) with
//!   exponential backoff and automatic per-ID `PATCH` fallback on transient `429`/`5xx` failures.
//! - Local `drive-sync/` file & SQLite catalog row are removed ONLY after Google Drive confirms
//!   trash (`2xx` or idempotent `404`).

use std::collections::{HashMap, HashSet, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::drive::{
    build_drive_http_agent, drive_sync_root, prune_empty_drive_subdirs, DEFAULT_DRIVE_API_BASE,
};
use super::oauth::{get_valid_access_token, sanitize_http_err};
use crate::commands::CatalogService;
use crate::imaging;
use crate::models::PhotoRecord;

const TRASH_PATCH_WORKERS: usize = 4;
const BATCH_CHUNK_MAX: usize = 50;
const BATCH_THRESHOLD: usize = 5;
const MAX_HTTP_RETRIES: usize = 3;
const TRASH_PATCH_BODY: &str = r#"{"trashed":true}"#;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DriveTrashResult {
    pub requested_count: usize,
    pub trashed_count: usize,
    pub trashed_twin_count: usize,
    pub failed_count: usize,
    pub freed_bytes: u64,
    pub trashed_photo_ids: Vec<String>,
    pub failed_photo_ids: Vec<String>,
    pub errors: Vec<String>,
}

#[derive(Debug, Clone)]
struct ValidatedDriveTrashItem {
    photo: PhotoRecord,
    primary_drive_id: String,
    twin_drive_ids: Vec<String>,
}

#[derive(Debug, Clone)]
enum RemoteTrashOutcome {
    Confirmed,
    TransientFailure,
    PermanentFailure(String),
}

fn normalize_api_base(api_base_url: Option<&str>) -> &str {
    api_base_url
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_DRIVE_API_BASE)
        .trim_end_matches('/')
}

fn extract_gdrive_id(uid: &str) -> Option<String> {
    let id = uid.trim().strip_prefix("gdrive:")?.trim();
    if id.is_empty()
        || !id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        return None;
    }
    Some(id.to_string())
}

fn parse_twin_drive_ids(paired_json: Option<&str>, primary_id: &str) -> Vec<String> {
    let Some(raw) = paired_json.map(str::trim).filter(|s| !s.is_empty()) else {
        return Vec::new();
    };
    let Ok(list) = serde_json::from_str::<Vec<String>>(raw) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    seen.insert(primary_id.to_string());
    for entry in list {
        if let Some(did) = extract_gdrive_id(&entry) {
            if seen.insert(did.clone()) {
                out.push(did);
            }
        }
    }
    out
}

fn retry_backoff_ms(attempt: usize) -> u64 {
    match attempt {
        0 => 200,
        1 => 600,
        _ => 1400,
    }
}

fn is_retryable_status(code: u16) -> bool {
    code == 429 || (500..=599).contains(&code)
}

/// Sends a single recoverable Drive Trash request:
/// `PATCH /drive/v3/files/{id}?supportsAllDrives=true` with `{"trashed":true}`.
/// Treats HTTP `2xx` and `404` (already deleted/trashed) as idempotent success.
fn patch_trash_single_drive_id(
    agent: &ureq::Agent,
    api_base: &str,
    access_token: &str,
    drive_id: &str,
) -> Result<(), String> {
    let url = format!(
        "{}/drive/v3/files/{}?supportsAllDrives=true",
        api_base, drive_id
    );

    let mut last_err = String::new();
    for attempt in 0..=MAX_HTTP_RETRIES {
        let res = agent
            .request("PATCH", &url)
            .set("Authorization", &format!("Bearer {}", access_token))
            .set("Content-Type", "application/json; charset=UTF-8")
            .send_string(TRASH_PATCH_BODY);

        match res {
            Ok(_) => return Ok(()),
            Err(ureq::Error::Status(404, _)) => {
                // Idempotent success: remote file is already trashed/gone.
                return Ok(());
            }
            Err(ureq::Error::Status(code, resp))
                if is_retryable_status(code) && attempt < MAX_HTTP_RETRIES =>
            {
                let wait_ms = resp
                    .header("Retry-After")
                    .and_then(|v| v.trim().parse::<u64>().ok())
                    .map(|s| s.min(5) * 1000)
                    .unwrap_or_else(|| retry_backoff_ms(attempt));
                last_err = format!("HTTP {} {}", code, resp.status_text());
                std::thread::sleep(Duration::from_millis(wait_ms));
            }
            Err(ureq::Error::Transport(t)) if attempt < MAX_HTTP_RETRIES => {
                last_err = format!("Network error: {}", t.kind());
                std::thread::sleep(Duration::from_millis(retry_backoff_ms(attempt)));
            }
            Err(e) => {
                return Err(format!(
                    "Drive trash PATCH failed for '{}': {}",
                    drive_id,
                    sanitize_http_err(&e)
                ));
            }
        }
    }

    Err(format!(
        "Drive trash PATCH failed for '{}' after retries: {}",
        drive_id, last_err
    ))
}

fn patch_trash_ids_parallel(
    agent: &ureq::Agent,
    api_base: &str,
    access_token: &str,
    drive_ids: &[String],
) -> HashMap<String, Result<(), String>> {
    let results: Mutex<HashMap<String, Result<(), String>>> =
        Mutex::new(HashMap::with_capacity(drive_ids.len()));
    if drive_ids.is_empty() {
        return results.into_inner().unwrap_or_default();
    }

    let queue: Mutex<VecDeque<String>> = Mutex::new(drive_ids.iter().cloned().collect());
    let workers = TRASH_PATCH_WORKERS.min(drive_ids.len());

    std::thread::scope(|scope| {
        for _ in 0..workers {
            let queue_ref = &queue;
            let results_ref = &results;
            scope.spawn(move || loop {
                let next_id = {
                    let Ok(mut q) = queue_ref.lock() else {
                        break;
                    };
                    q.pop_front()
                };
                let Some(drive_id) = next_id else {
                    break;
                };
                let outcome = patch_trash_single_drive_id(agent, api_base, access_token, &drive_id);
                if let Ok(mut map) = results_ref.lock() {
                    map.insert(drive_id, outcome);
                }
            });
        }
    });

    results.into_inner().unwrap_or_default()
}

fn build_batch_trash_multipart_body(boundary: &str, drive_ids: &[String]) -> String {
    let mut body = String::with_capacity(drive_ids.len() * 220);
    for (idx, drive_id) in drive_ids.iter().enumerate() {
        body.push_str("--");
        body.push_str(boundary);
        body.push_str("\r\n");
        body.push_str("Content-Type: application/http\r\n");
        body.push_str(&format!("Content-ID: <item-{}>\r\n\r\n", idx));
        body.push_str(&format!(
            "PATCH /drive/v3/files/{}?supportsAllDrives=true HTTP/1.1\r\n",
            drive_id
        ));
        body.push_str("Content-Type: application/json; charset=UTF-8\r\n");
        body.push_str(&format!("Content-Length: {}\r\n\r\n", TRASH_PATCH_BODY.len()));
        body.push_str(TRASH_PATCH_BODY);
        body.push_str("\r\n");
    }
    body.push_str("--");
    body.push_str(boundary);
    body.push_str("--\r\n");
    body
}

fn extract_multipart_boundary(content_type: &str) -> Option<String> {
    for part in content_type.split(';') {
        let trimmed = part.trim();
        if let Some(rest) = trimmed
            .strip_prefix("boundary=")
            .or_else(|| trimmed.strip_prefix("BOUNDARY="))
        {
            let b = rest.trim().trim_matches('"');
            if !b.is_empty() {
                return Some(b.to_string());
            }
        }
    }
    None
}

fn split_headers_and_body(raw: &str) -> Option<(&str, &str)> {
    if let Some(pos) = raw.find("\r\n\r\n") {
        Some((&raw[..pos], &raw[pos + 4..]))
    } else if let Some(pos) = raw.find("\n\n") {
        Some((&raw[..pos], &raw[pos + 2..]))
    } else {
        None
    }
}

fn parse_content_id_index(headers: &str) -> Option<usize> {
    for line in headers.lines() {
        let lower = line.to_ascii_lowercase();
        if let Some(val) = lower.strip_prefix("content-id:") {
            let clean = val.trim().trim_matches(|c| c == '<' || c == '>');
            if let Some(num_str) = clean
                .strip_prefix("response-item-")
                .or_else(|| clean.strip_prefix("item-"))
            {
                if let Ok(idx) = num_str.trim().parse::<usize>() {
                    return Some(idx);
                }
            }
        }
    }
    None
}

fn parse_http_status_code(embedded_http: &str) -> Option<u16> {
    let first_line = embedded_http
        .lines()
        .find(|l| !l.trim().is_empty())?
        .trim();
    if !first_line.starts_with("HTTP/") {
        return None;
    }
    first_line.split_whitespace().nth(1)?.parse::<u16>().ok()
}

fn parse_batch_multipart_response(
    response_content_type: &str,
    response_body: &str,
    chunk_drive_ids: &[String],
) -> HashMap<String, RemoteTrashOutcome> {
    let mut outcomes: HashMap<String, RemoteTrashOutcome> =
        HashMap::with_capacity(chunk_drive_ids.len());

    let Some(boundary) = extract_multipart_boundary(response_content_type) else {
        for id in chunk_drive_ids {
            outcomes.insert(id.clone(), RemoteTrashOutcome::TransientFailure);
        }
        return outcomes;
    };

    let delimiter = format!("--{}", boundary);
    let mut positional_idx = 0usize;

    for raw_part in response_body.split(&delimiter).skip(1) {
        let trimmed = raw_part.trim_start_matches(['\r', '\n']);
        if trimmed.is_empty() || trimmed.starts_with("--") {
            continue;
        }
        let Some((outer_headers, inner_http)) = split_headers_and_body(trimmed) else {
            continue;
        };
        let target_idx = parse_content_id_index(outer_headers).unwrap_or(positional_idx);
        positional_idx += 1;

        let Some(drive_id) = chunk_drive_ids.get(target_idx) else {
            continue;
        };

        let outcome = match parse_http_status_code(inner_http) {
            Some(code) if (200..=299).contains(&code) || code == 404 => {
                RemoteTrashOutcome::Confirmed
            }
            Some(code) if is_retryable_status(code) => RemoteTrashOutcome::TransientFailure,
            Some(code) => RemoteTrashOutcome::PermanentFailure(format!(
                "Drive batch trash failed for '{}' (HTTP {})",
                drive_id, code
            )),
            None => RemoteTrashOutcome::TransientFailure,
        };
        outcomes.insert(drive_id.clone(), outcome);
    }

    // Any ID not accounted for in the multipart body is treated as transient so per-ID PATCH retries it.
    for id in chunk_drive_ids {
        outcomes
            .entry(id.clone())
            .or_insert(RemoteTrashOutcome::TransientFailure);
    }

    outcomes
}

fn post_batch_trash_chunk(
    agent: &ureq::Agent,
    api_base: &str,
    access_token: &str,
    chunk_drive_ids: &[String],
) -> Result<HashMap<String, RemoteTrashOutcome>, String> {
    let url = format!("{}/batch/drive/v3", api_base);
    let boundary = format!("dk_batch_{}", Uuid::new_v4().simple());
    let body = build_batch_trash_multipart_body(&boundary, chunk_drive_ids);
    let content_type = format!("multipart/mixed; boundary={}", boundary);

    let mut last_err = String::new();
    for attempt in 0..=MAX_HTTP_RETRIES {
        let res = agent
            .post(&url)
            .set("Authorization", &format!("Bearer {}", access_token))
            .set("Content-Type", &content_type)
            .send_string(&body);

        match res {
            Ok(resp) => {
                let resp_ct = resp
                    .header("Content-Type")
                    .unwrap_or("multipart/mixed")
                    .to_string();
                let resp_body = resp
                    .into_string()
                    .map_err(|e| format!("Failed reading Drive batch response body: {}", e))?;
                return Ok(parse_batch_multipart_response(
                    &resp_ct,
                    &resp_body,
                    chunk_drive_ids,
                ));
            }
            Err(ureq::Error::Status(code, resp))
                if is_retryable_status(code) && attempt < MAX_HTTP_RETRIES =>
            {
                let wait_ms = resp
                    .header("Retry-After")
                    .and_then(|v| v.trim().parse::<u64>().ok())
                    .map(|s| s.min(5) * 1000)
                    .unwrap_or_else(|| retry_backoff_ms(attempt));
                last_err = format!("HTTP {} {}", code, resp.status_text());
                std::thread::sleep(Duration::from_millis(wait_ms));
            }
            Err(ureq::Error::Transport(t)) if attempt < MAX_HTTP_RETRIES => {
                last_err = format!("Network error: {}", t.kind());
                std::thread::sleep(Duration::from_millis(retry_backoff_ms(attempt)));
            }
            Err(e) => {
                return Err(format!(
                    "Drive batch trash request failed: {}",
                    sanitize_http_err(&e)
                ));
            }
        }
    }

    Err(format!(
        "Drive batch trash request failed after retries: {}",
        last_err
    ))
}

fn execute_remote_drive_trash(
    agent: &ureq::Agent,
    api_base: &str,
    access_token: &str,
    unique_drive_ids: &[String],
) -> HashMap<String, Result<(), String>> {
    if unique_drive_ids.len() < BATCH_THRESHOLD {
        return patch_trash_ids_parallel(agent, api_base, access_token, unique_drive_ids);
    }

    let mut final_results: HashMap<String, Result<(), String>> =
        HashMap::with_capacity(unique_drive_ids.len());
    let mut fallback_ids: Vec<String> = Vec::new();

    for chunk in unique_drive_ids.chunks(BATCH_CHUNK_MAX) {
        match post_batch_trash_chunk(agent, api_base, access_token, chunk) {
            Ok(chunk_outcomes) => {
                for id in chunk {
                    match chunk_outcomes.get(id) {
                        Some(RemoteTrashOutcome::Confirmed) => {
                            final_results.insert(id.clone(), Ok(()));
                        }
                        Some(RemoteTrashOutcome::PermanentFailure(err)) => {
                            final_results.insert(id.clone(), Err(err.clone()));
                        }
                        Some(RemoteTrashOutcome::TransientFailure) | None => {
                            fallback_ids.push(id.clone());
                        }
                    }
                }
            }
            Err(_) => {
                // Entire batch request failed -> automatically fall back to per-ID PATCH
                fallback_ids.extend(chunk.iter().cloned());
            }
        }
    }

    if !fallback_ids.is_empty() {
        let fallback_results =
            patch_trash_ids_parallel(agent, api_base, access_token, &fallback_ids);
        for (id, res) in fallback_results {
            final_results.insert(id, res);
        }
    }

    final_results
}

fn is_path_inside_dir(path: &Path, dir: &Path) -> bool {
    let norm_path = imaging::normalize_path(path);
    let norm_dir = imaging::normalize_path(dir);
    let p_lower = norm_path.to_ascii_lowercase();
    let mut d_lower = norm_dir.to_ascii_lowercase();
    if !d_lower.ends_with('/') && !d_lower.ends_with('\\') {
        d_lower.push(std::path::MAIN_SEPARATOR);
    }
    let alt_d_lower = d_lower.replace('\\', "/");
    let alt_p_lower = p_lower.replace('\\', "/");
    alt_p_lower.starts_with(&alt_d_lower)
}

/// Safely moves confirmed Google Drive catalog photos (plus any paired RAW/JPEG twins) into
/// Google Drive's 30-day recoverable Trash using `PATCH {"trashed": true}` ONLY, then removes
/// the local `drive-sync/` copy and SQLite catalog row.
/// Uses an explicit `access_token_override` if non-empty, otherwise falls back to the stored
/// OAuth token / Android session token.
pub fn trash_google_drive_photos(
    service: &CatalogService,
    photo_ids: Vec<String>,
    access_token_override: Option<&str>,
) -> Result<DriveTrashResult, String> {
    let access_token = match access_token_override.map(str::trim).filter(|s| !s.is_empty()) {
        Some(tok) => tok.to_string(),
        None => {
            let cfg = service.get_cloud_settings()?;
            get_valid_access_token(cfg.google_client_id.as_deref())?
        }
    };
    let app_data_dir = service.data_dir();
    trash_google_drive_photos_with_base(service, &app_data_dir, &access_token, photo_ids, None)
}

/// Testable core entrypoint accepting an explicit `access_token` and optional `api_base_url`.
pub fn trash_google_drive_photos_with_base(
    service: &CatalogService,
    app_data_dir: &Path,
    access_token: &str,
    photo_ids: Vec<String>,
    api_base_url: Option<&str>,
) -> Result<DriveTrashResult, String> {
    let mut unique_photo_ids: Vec<String> = Vec::new();
    let mut seen_photo_ids: HashSet<String> = HashSet::new();
    for raw_id in photo_ids {
        let trimmed = raw_id.trim();
        if !trimmed.is_empty() && seen_photo_ids.insert(trimmed.to_string()) {
            unique_photo_ids.push(trimmed.to_string());
        }
    }

    let requested_count = unique_photo_ids.len();
    if requested_count == 0 {
        return Ok(DriveTrashResult {
            requested_count: 0,
            trashed_count: 0,
            trashed_twin_count: 0,
            failed_count: 0,
            freed_bytes: 0,
            trashed_photo_ids: Vec::new(),
            failed_photo_ids: Vec::new(),
            errors: Vec::new(),
        });
    }

    // Abort active background cache pre-indexing so Windows file handles are not held open
    crate::imaging::cull_scan::abort_active_background_cache_jobs();

    let fetched = service.db().get_photos_by_ids(&unique_photo_ids)?;
    let by_id: HashMap<String, PhotoRecord> = fetched
        .into_iter()
        .map(|p| (p.id.clone(), p))
        .collect();

    // Count how many photos in THIS batch share each file_path (e.g., master + virtual copy both selected)
    let mut batch_count_by_path: HashMap<String, usize> = HashMap::new();
    for p in by_id.values() {
        *batch_count_by_path.entry(p.file_path.clone()).or_insert(0) += 1;
    }

    let mut validated: Vec<ValidatedDriveTrashItem> = Vec::new();
    let mut failed_photo_ids: Vec<String> = Vec::new();
    let mut errors: Vec<String> = Vec::new();

    for id in &unique_photo_ids {
        let Some(photo) = by_id.get(id) else {
            failed_photo_ids.push(id.clone());
            errors.push(format!("Photo '{}' not found in catalog", id));
            continue;
        };

        // Virtual-copy guard: refuse remote trash & local deletion if any surviving entry shares this file
        let total_path_refs = service.db().count_photos_by_file_path(&photo.file_path)?;
        let batch_refs = batch_count_by_path
            .get(&photo.file_path)
            .copied()
            .unwrap_or(1);
        let other_refs = service.db().find_other_active_refs_for_path(
            &photo.id,
            &photo.file_path,
            photo.parent_photo_id.as_deref(),
        )?;
        if total_path_refs > batch_refs || other_refs.iter().any(|r| !seen_photo_ids.contains(r)) {
            failed_photo_ids.push(photo.id.clone());
            errors.push(format!(
                "{}: Photo has active virtual copies sharing this file; remove or include all copies before trashing from Google Drive",
                photo.file_name
            ));
            continue;
        }

        let Some(primary_drive_id) = photo.source_uid.as_deref().and_then(extract_gdrive_id) else {
            failed_photo_ids.push(photo.id.clone());
            errors.push(format!(
                "{}: Photo is not linked to a Google Drive source ID",
                photo.file_name
            ));
            continue;
        };

        let twin_drive_ids =
            parse_twin_drive_ids(photo.paired_source_uids_json.as_deref(), &primary_drive_id);

        validated.push(ValidatedDriveTrashItem {
            photo: photo.clone(),
            primary_drive_id,
            twin_drive_ids,
        });
    }

    if validated.is_empty() {
        let failed_count = failed_photo_ids.len();
        return Ok(DriveTrashResult {
            requested_count,
            trashed_count: 0,
            trashed_twin_count: 0,
            failed_count,
            freed_bytes: 0,
            trashed_photo_ids: Vec::new(),
            failed_photo_ids,
            errors,
        });
    }

    let mut all_drive_ids: Vec<String> = Vec::new();
    let mut seen_drive_ids: HashSet<String> = HashSet::new();
    for item in &validated {
        if seen_drive_ids.insert(item.primary_drive_id.clone()) {
            all_drive_ids.push(item.primary_drive_id.clone());
        }
        for twin in &item.twin_drive_ids {
            if seen_drive_ids.insert(twin.clone()) {
                all_drive_ids.push(twin.clone());
            }
        }
    }

    let api_base = normalize_api_base(api_base_url);
    let agent = build_drive_http_agent();
    let remote_results = execute_remote_drive_trash(&agent, api_base, access_token, &all_drive_ids);

    let sync_root = drive_sync_root(app_data_dir);
    let mut trashed_photo_ids: Vec<String> = Vec::new();
    let mut trashed_twin_count: usize = 0;
    let mut freed_bytes: u64 = 0;
    let mut removed_paths: HashSet<String> = HashSet::new();

    for item in validated {
        let primary_res = remote_results
            .get(&item.primary_drive_id)
            .cloned()
            .unwrap_or_else(|| Err("No response received for primary Drive file".to_string()));

        let mut twin_errors: Vec<String> = Vec::new();
        let mut confirmed_twins_for_photo = 0usize;
        for twin_id in &item.twin_drive_ids {
            match remote_results.get(twin_id) {
                Some(Ok(())) => confirmed_twins_for_photo += 1,
                Some(Err(err)) => twin_errors.push(err.clone()),
                None => twin_errors.push(format!("No response for paired Drive file '{}'", twin_id)),
            }
        }

        if let Err(err) = primary_res {
            failed_photo_ids.push(item.photo.id);
            errors.push(format!("{}: {}", item.photo.file_name, err));
            continue;
        }
        if !twin_errors.is_empty() {
            failed_photo_ids.push(item.photo.id);
            errors.push(format!(
                "{}: Paired twin trash failed: {}",
                item.photo.file_name,
                twin_errors.join("; ")
            ));
            continue;
        }

        // Drive confirmed trash for primary + all paired twins -> safe to remove local drive-sync copy & SQLite row
        let local_path = PathBuf::from(&item.photo.file_path);
        let mut bytes_freed_here = 0u64;
        if removed_paths.insert(item.photo.file_path.clone())
            && is_path_inside_dir(&local_path, &sync_root)
            && local_path.is_file()
        {
            let disk_len = fs::metadata(&local_path)
                .map(|m| m.len())
                .unwrap_or(item.photo.file_size);
            if fs::remove_file(&local_path).is_ok() {
                bytes_freed_here = disk_len;
                if let Some(parent) = local_path.parent() {
                    if parent != sync_root {
                        let _ = fs::remove_dir(parent);
                    }
                }
            }
        }

        let _ = service.db().delete_photo_record_by_id(&item.photo.id);
        imaging::cleanup_photo_cache(service.cache_dir(), &item.photo.id);

        trashed_twin_count += confirmed_twins_for_photo;
        freed_bytes = freed_bytes.saturating_add(bytes_freed_here);
        trashed_photo_ids.push(item.photo.id);
    }

    if sync_root.is_dir() {
        prune_empty_drive_subdirs(&sync_root);
    }

    let trashed_count = trashed_photo_ids.len();
    let failed_count = failed_photo_ids.len();
    Ok(DriveTrashResult {
        requested_count,
        trashed_count,
        trashed_twin_count,
        failed_count,
        freed_bytes,
        trashed_photo_ids,
        failed_photo_ids,
        errors,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read as _, Write as _};
    use std::net::TcpListener;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;
    use image::{ImageBuffer, Rgb};
    use tempfile::tempdir;

    fn seed_drive_photo(
        svc: &CatalogService,
        app_data_dir: &Path,
        drive_id: &str,
        file_name: &str,
        paired_twins: &[&str],
    ) -> PhotoRecord {
        let dir = drive_sync_root(app_data_dir).join(drive_id);
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join(file_name);
        let img = ImageBuffer::from_pixel(16, 16, Rgb([90u8, 140u8, 210u8]));
        img.save(&path).unwrap();

        let photo = svc
            .import_single_file(&path)
            .expect("import")
            .expect("new photo");
        let paired_json = if paired_twins.is_empty() {
            None
        } else {
            let uids: Vec<String> = paired_twins.iter().map(|t| format!("gdrive:{}", t)).collect();
            Some(serde_json::to_string(&uids).unwrap())
        };
        svc.db()
            .update_photo_cloud_metadata(
                &photo.id,
                Some(&format!("gdrive:{}", drive_id)),
                Some(&format!("md5:hash_{}", drive_id)),
                Some("image.canon/2026-12-10"),
                paired_json.as_deref(),
            )
            .unwrap();
        svc.get_photo(&photo.id).unwrap().unwrap()
    }

    fn read_http_request(stream: &mut std::net::TcpStream) -> (String, String, String) {
        let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
        let mut raw = Vec::new();
        let mut buf = [0u8; 4096];
        let mut header_end: Option<usize> = None;
        let mut content_length: usize = 0;

        loop {
            let n = stream.read(&mut buf).unwrap_or(0);
            if n == 0 {
                break;
            }
            raw.extend_from_slice(&buf[..n]);
            if header_end.is_none() {
                if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                    header_end = Some(pos + 4);
                    let hdr_str = String::from_utf8_lossy(&raw[..pos]);
                    for line in hdr_str.lines() {
                        if let Some(v) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                            content_length = v.trim().parse::<usize>().unwrap_or(0);
                        }
                    }
                }
            }
            if let Some(end) = header_end {
                if raw.len() >= end + content_length {
                    break;
                }
            }
        }

        let text = String::from_utf8_lossy(&raw).to_string();
        let (headers, body) = split_headers_and_body(&text).unwrap_or((&text, ""));
        let first_line = headers.lines().next().unwrap_or("");
        let mut parts = first_line.split_whitespace();
        let method = parts.next().unwrap_or("").to_string();
        let target = parts.next().unwrap_or("").to_string();
        (method, target, body.to_string())
    }

    #[test]
    fn test_patch_trash_twin_expansion_404_idempotency_and_virtual_copy_guard() {
        let dir = tempdir().unwrap();
        let svc = CatalogService::new(dir.path().join("catalog.db"), dir.path().join("cache"))
            .unwrap();

        let p1 = seed_drive_photo(&svc, dir.path(), "id_raw_1", "IMG_01.png", &["id_jpg_twin_1"]);
        let p2 = seed_drive_photo(&svc, dir.path(), "id_already_gone", "IMG_02.png", &[]);
        let p3 = seed_drive_photo(&svc, dir.path(), "id_vc_master", "IMG_03.png", &[]);
        let _vc = svc.create_virtual_copy(&p3.id, Some("B&W".into())).unwrap();

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base_url = format!("http://{}", listener.local_addr().unwrap());
        let saw_forbidden_delete = Arc::new(AtomicBool::new(false));
        let patched_ids = Arc::new(Mutex::new(Vec::<String>::new()));

        let saw_del_srv = Arc::clone(&saw_forbidden_delete);
        let patched_srv = Arc::clone(&patched_ids);
        let handle = std::thread::spawn(move || {
            let _ = listener.set_nonblocking(true);
            let deadline = std::time::Instant::now() + Duration::from_secs(10);
            while std::time::Instant::now() < deadline {
                let Ok((mut stream, _)) = listener.accept() else {
                    std::thread::sleep(Duration::from_millis(10));
                    continue;
                };
                let _ = stream.set_nonblocking(false);
                let (method, target, body) = read_http_request(&mut stream);
                if target == "/__shutdown" {
                    let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok");
                    break;
                }
                if method.eq_ignore_ascii_case("DELETE") {
                    saw_del_srv.store(true, Ordering::Release);
                }
                assert_eq!(method, "PATCH", "ONLY PATCH is allowed for Drive trash");
                assert_eq!(body.trim(), r#"{"trashed":true}"#);
                let path_only = target.split('?').next().unwrap_or("");
                let fid = path_only.trim_start_matches("/drive/v3/files/").to_string();
                patched_srv.lock().unwrap().push(fid.clone());

                if fid == "id_already_gone" {
                    let _ = stream.write_all(
                        b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                    );
                } else {
                    let resp_body = format!(r#"{{"id":"{}","trashed":true}}"#, fid);
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        resp_body.len(),
                        resp_body
                    );
                    let _ = stream.write_all(resp.as_bytes());
                }
            }
        });

        let res = trash_google_drive_photos_with_base(
            &svc,
            dir.path(),
            "test-token",
            vec![p1.id.clone(), p2.id.clone(), p3.id.clone()],
            Some(&base_url),
        )
        .expect("drive trash");

        let _ = ureq::get(&format!("{}/__shutdown", base_url)).call();
        let _ = handle.join();

        assert!(!saw_forbidden_delete.load(Ordering::Acquire));
        assert_eq!(res.requested_count, 3);
        assert_eq!(res.trashed_count, 2);
        assert_eq!(res.trashed_twin_count, 1);
        assert_eq!(res.failed_count, 1);
        assert_eq!(res.failed_photo_ids, vec![p3.id.clone()]);
        assert!(res.freed_bytes > 0);

        let patched = patched_ids.lock().unwrap().clone();
        assert!(patched.contains(&"id_raw_1".to_string()));
        assert!(patched.contains(&"id_jpg_twin_1".to_string()));
        assert!(patched.contains(&"id_already_gone".to_string()));
        assert!(
            !patched.contains(&"id_vc_master".to_string()),
            "Virtual copy guard MUST block remote Drive trash"
        );

        assert!(!Path::new(&p1.file_path).exists());
        assert!(!Path::new(&p2.file_path).exists());
        assert!(Path::new(&p3.file_path).exists());
        assert!(svc.get_photo(&p1.id).unwrap().is_none());
        assert!(svc.get_photo(&p2.id).unwrap().is_none());
        assert!(svc.get_photo(&p3.id).unwrap().is_some());
    }

    #[test]
    fn test_batch_drive_trash_multipart_with_transient_429_patch_fallback() {
        let dir = tempdir().unwrap();
        let svc = CatalogService::new(dir.path().join("catalog.db"), dir.path().join("cache"))
            .unwrap();

        let mut photos = Vec::new();
        for i in 0..6 {
            photos.push(seed_drive_photo(
                &svc,
                dir.path(),
                &format!("batch_id_{}", i),
                &format!("B_{}.png", i),
                &[],
            ));
        }

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base_url = format!("http://{}", listener.local_addr().unwrap());
        let saw_batch = Arc::new(AtomicBool::new(false));
        let fallback_patches = Arc::new(Mutex::new(Vec::<String>::new()));

        let saw_batch_srv = Arc::clone(&saw_batch);
        let fallback_srv = Arc::clone(&fallback_patches);
        let handle = std::thread::spawn(move || {
            let _ = listener.set_nonblocking(true);
            let deadline = std::time::Instant::now() + Duration::from_secs(10);
            while std::time::Instant::now() < deadline {
                let Ok((mut stream, _)) = listener.accept() else {
                    std::thread::sleep(Duration::from_millis(10));
                    continue;
                };
                let _ = stream.set_nonblocking(false);
                let (method, target, _body) = read_http_request(&mut stream);
                if target == "/__shutdown" {
                    let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok");
                    break;
                }
                if method == "POST" && target == "/batch/drive/v3" {
                    saw_batch_srv.store(true, Ordering::Release);
                    let rb = "batch_resp_bound";
                    let mut mp = String::new();
                    for idx in 0..6 {
                        let status_line = if idx == 3 {
                            "HTTP/1.1 429 Too Many Requests"
                        } else {
                            "HTTP/1.1 200 OK"
                        };
                        mp.push_str(&format!(
                            "--{}\r\nContent-Type: application/http\r\nContent-ID: <response-item-{}>\r\n\r\n{}\r\nContent-Type: application/json\r\n\r\n{{\"trashed\":true}}\r\n",
                            rb, idx, status_line
                        ));
                    }
                    mp.push_str(&format!("--{}--\r\n", rb));
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: multipart/mixed; boundary={}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        rb,
                        mp.len(),
                        mp
                    );
                    let _ = stream.write_all(resp.as_bytes());
                } else if method == "PATCH" {
                    let path_only = target.split('?').next().unwrap_or("");
                    let fid = path_only.trim_start_matches("/drive/v3/files/").to_string();
                    fallback_srv.lock().unwrap().push(fid);
                    let resp = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 16\r\nConnection: close\r\n\r\n{\"trashed\":true}";
                    let _ = stream.write_all(resp.as_bytes());
                }
            }
        });

        let ids: Vec<String> = photos.iter().map(|p| p.id.clone()).collect();
        let res = trash_google_drive_photos_with_base(
            &svc,
            dir.path(),
            "test-token",
            ids,
            Some(&base_url),
        )
        .expect("batch drive trash");

        let _ = ureq::get(&format!("{}/__shutdown", base_url)).call();
        let _ = handle.join();

        assert!(saw_batch.load(Ordering::Acquire), "5+ IDs MUST use /batch/drive/v3");
        assert_eq!(
            fallback_patches.lock().unwrap().as_slice(),
            &["batch_id_3".to_string()],
            "Transient 429 sub-request MUST automatically fall back to per-ID PATCH"
        );
        assert_eq!(res.trashed_count, 6);
        assert_eq!(res.failed_count, 0);
        for p in &photos {
            assert!(!Path::new(&p.file_path).exists());
            assert!(svc.get_photo(&p.id).unwrap().is_none());
        }
    }
}
