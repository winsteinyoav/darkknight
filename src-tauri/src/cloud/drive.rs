//! Native Full-RAW Google Drive v3 Sync Engine & Local Cache Manager (`v0.86.0`).
//!
//! Architecture & Guarantees:
//! - Always downloads the **complete, full-detail original `.CR3` / RAW / JPEG** (never partial
//!   Range previews) so local sharpness/exposure/burst quality scoring and 14-bit editing operate
//!   at 100% fidelity.
//! - Uses a shared `ureq::Agent` with connect/read/write timeouts ONLY — NEVER a total request
//!   timeout so large 50MB+ `.CR3` files succeed reliably over mobile Wi-Fi.
//! - Uses a dedicated 3-worker bounded OS thread pool (`std::thread::scope`) — NEVER Rayon's
//!   global pool — and streams directly via a 256 KiB `BufWriter` -> `.part` -> `sync_all()` ->
//!   atomic `fs::rename()` for constant-RAM operation on Android & Desktop.

use std::collections::{HashMap, HashSet, VecDeque};
use std::fs::{self, File};
use std::io::{self, BufWriter, Write as _};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::Mutex;
use std::time::{Duration, SystemTime};

use serde::{Deserialize, Serialize};
use walkdir::WalkDir;

use super::oauth::{get_valid_access_token, sanitize_http_err};
use crate::commands::CatalogService;
use crate::db::{CatalogDb, DriveCachePhotoState};
use crate::imaging;

pub const DEFAULT_DRIVE_API_BASE: &str = "https://www.googleapis.com";
pub const DEFAULT_DRIVE_FOLDER_NAME: &str = "image.canon";
pub const DRIVE_SYNC_SUBDIR: &str = "drive-sync";
pub const DRIVE_SYNC_PROGRESS_EVENT: &str = "dk://drive-sync-progress";
pub const DEFAULT_DRIVE_CACHE_MAX_BYTES: u64 = 4 * 1024 * 1024 * 1024; // 4 GiB

const MAX_BFS_DEPTH: usize = 4;
const BFS_PARENT_BATCH_SIZE: usize = 20;
const DOWNLOAD_WORKER_COUNT: usize = 3;
const STREAM_BUFFER_BYTES: usize = 256 * 1024;
const MAX_HTTP_RETRIES: usize = 3;
const MAX_PAGES_PER_QUERY: usize = 50;

const SUPPORTED_EXTENSIONS: &[&str] = &[
    "cr3", "cr2", "dng", "nef", "arw", "raf", "orf", "rw2", "jpg", "jpeg", "heic", "heif", "png",
    "webp", "tif", "tiff",
];

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DriveSyncOptions {
    pub folder_name: Option<String>,
    pub access_token: Option<String>,
    pub max_cache_bytes: Option<u64>,
    pub max_files: Option<usize>,
    pub since_rfc3339: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DriveSyncProgressEvent {
    pub stage: String,
    pub folder_name: String,
    pub current: usize,
    pub total: usize,
    pub current_file_name: Option<String>,
    pub bytes_downloaded: u64,
    pub imported_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DriveSyncResult {
    pub folder_id: String,
    pub folder_name: String,
    pub subfolders_scanned: usize,
    pub remote_files_seen: usize,
    pub downloaded_count: usize,
    pub skipped_duplicate_count: usize,
    pub failed_count: usize,
    pub bytes_downloaded: u64,
    pub cache_bytes_total: u64,
    pub imported_photo_ids: Vec<String>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DriveCacheStats {
    pub total_bytes: u64,
    pub file_count: usize,
    pub evictable_bytes: u64,
    pub evictable_count: usize,
    pub max_cache_bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DriveCacheEvictResult {
    pub evicted_files: usize,
    pub freed_bytes: u64,
    pub remaining_bytes: u64,
    pub remaining_files: usize,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DriveFilesListResponse {
    #[serde(default)]
    files: Vec<RawDriveFile>,
    next_page_token: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawDriveFile {
    id: String,
    name: String,
    #[serde(default)]
    mime_type: Option<String>,
    #[serde(default)]
    size: Option<String>,
    #[serde(default)]
    md5_checksum: Option<String>,
    #[serde(default)]
    modified_time: Option<String>,
    #[serde(default)]
    created_time: Option<String>,
    #[serde(default)]
    parents: Vec<String>,
}

#[derive(Debug, Clone)]
pub(crate) struct RemoteDriveFile {
    pub id: String,
    pub name: String,
    pub size: u64,
    pub md5_checksum: Option<String>,
    pub modified_time: Option<String>,
    pub created_time: Option<String>,
    pub remote_folder_name: String,
}

#[derive(Debug, Clone)]
pub(crate) struct DownloadCandidate {
    pub file: RemoteDriveFile,
    pub source_uid: String,
    pub content_hash: Option<String>,
    pub paired_source_uids: Vec<String>,
}

/// Builds the shared Google Drive HTTP agent with connect/read/write timeouts ONLY.
/// Intentionally omits any total `.timeout()` so full-RAW `.CR3` downloads never abort mid-stream.
pub(crate) fn build_drive_http_agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(15))
        .timeout_read(Duration::from_secs(30))
        .timeout_write(Duration::from_secs(30))
        .build()
}

pub(crate) fn drive_sync_root(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join(DRIVE_SYNC_SUBDIR)
}

fn normalize_api_base(api_base_url: Option<&str>) -> &str {
    api_base_url
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_DRIVE_API_BASE)
        .trim_end_matches('/')
}

fn escape_drive_query_literal(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '\'' => out.push_str("\\'"),
            _ => out.push(ch),
        }
    }
    out
}

fn is_supported_drive_filename(name: &str) -> bool {
    let Some(ext) = Path::new(name)
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
    else {
        return false;
    };
    SUPPORTED_EXTENSIONS.contains(&ext.as_str())
}

fn format_priority_rank(name: &str) -> u8 {
    let ext = Path::new(name)
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "cr3" => 30,
        "cr2" | "dng" | "nef" | "arw" | "raf" | "orf" | "rw2" => 20,
        "tif" | "tiff" | "png" => 12,
        "jpg" | "jpeg" | "heic" | "heif" | "webp" => 10,
        _ => 0,
    }
}

fn lowercase_stem(name: &str) -> String {
    Path::new(name)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or(name)
        .trim()
        .to_ascii_lowercase()
}

fn is_windows_reserved_stem(stem: &str) -> bool {
    let upper = stem.to_ascii_uppercase();
    matches!(
        upper.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

pub(crate) fn sanitize_drive_id(drive_id: &str) -> String {
    let clean: String = drive_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .take(128)
        .collect();
    if clean.is_empty() {
        "drive_file".to_string()
    } else {
        clean
    }
}

pub(crate) fn sanitize_drive_filename(raw_name: &str, drive_id: &str) -> String {
    let leaf = raw_name
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(raw_name)
        .trim();
    let ext = Path::new(leaf)
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .filter(|e| SUPPORTED_EXTENSIONS.contains(&e.as_str()))
        .unwrap_or_else(|| "jpg".to_string());
    let raw_stem = Path::new(leaf)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("");
    let cleaned_stem: String = raw_stem
        .chars()
        .map(|c| {
            if c.is_control() || matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') {
                '_'
            } else {
                c
            }
        })
        .collect::<String>()
        .trim_matches([' ', '.'])
        .chars()
        .take(120)
        .collect();

    let safe_stem = if cleaned_stem.is_empty() || is_windows_reserved_stem(&cleaned_stem) {
        format!("drive_{}", sanitize_drive_id(drive_id))
    } else {
        cleaned_stem
    };
    format!("{}.{}", safe_stem, ext)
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

fn drive_files_list_page(
    agent: &ureq::Agent,
    api_base: &str,
    access_token: &str,
    query: &str,
    fields: &str,
    page_size: usize,
    page_token: Option<&str>,
    order_by: Option<&str>,
) -> Result<DriveFilesListResponse, String> {
    let url = format!("{}/drive/v3/files", api_base);
    let page_size_str = page_size.to_string();

    for attempt in 0..=MAX_HTTP_RETRIES {
        let mut req = agent
            .get(&url)
            .set("Authorization", &format!("Bearer {}", access_token))
            .query("q", query)
            .query("fields", fields)
            .query("pageSize", &page_size_str)
            .query("supportsAllDrives", "true")
            .query("includeItemsFromAllDrives", "true");
        if let Some(pt) = page_token {
            req = req.query("pageToken", pt);
        }
        if let Some(ob) = order_by {
            req = req.query("orderBy", ob);
        }

        match req.call() {
            Ok(resp) => {
                return resp
                    .into_json::<DriveFilesListResponse>()
                    .map_err(|e| format!("Invalid Google Drive files.list JSON: {}", e));
            }
            Err(ureq::Error::Status(code, resp)) if is_retryable_status(code) && attempt < MAX_HTTP_RETRIES => {
                let wait_ms = resp
                    .header("Retry-After")
                    .and_then(|v| v.trim().parse::<u64>().ok())
                    .map(|s| s.min(5) * 1000)
                    .unwrap_or_else(|| retry_backoff_ms(attempt));
                std::thread::sleep(Duration::from_millis(wait_ms));
            }
            Err(ureq::Error::Transport(_)) if attempt < MAX_HTTP_RETRIES => {
                std::thread::sleep(Duration::from_millis(retry_backoff_ms(attempt)));
            }
            Err(e) => {
                return Err(format!(
                    "Google Drive files.list failed: {}",
                    sanitize_http_err(&e)
                ));
            }
        }
    }
    Err("Google Drive files.list exhausted retries".to_string())
}

/// Discovers the root folder by exact name and traverses subfolders breadth-first up to depth 4,
/// batching up to 20 parent IDs per Drive `files.list` query (never filtering folders by `modifiedTime`).
pub(crate) fn discover_drive_folders_bfs(
    agent: &ureq::Agent,
    api_base: &str,
    access_token: &str,
    root_folder_name: &str,
) -> Result<(String, String, Vec<(String, String)>), String> {
    let trimmed = root_folder_name.trim();
    if trimmed.is_empty() {
        return Err("Google Drive folder name cannot be empty".to_string());
    }
    let escaped_root = escape_drive_query_literal(trimmed);
    let root_query = format!(
        "name = '{}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false",
        escaped_root
    );

    let root_page = drive_files_list_page(
        agent,
        api_base,
        access_token,
        &root_query,
        "nextPageToken, files(id, name)",
        50,
        None,
        Some("modifiedTime desc"),
    )?;
    let root_folder = root_page
        .files
        .into_iter()
        .next()
        .ok_or_else(|| format!("Google Drive folder '{}' not found", trimmed))?;

    let root_id = root_folder.id.clone();
    let resolved_root_name = root_folder.name.clone();
    let mut discovered: Vec<(String, String)> = vec![(root_id.clone(), resolved_root_name.clone())];
    let mut visited: HashSet<String> = HashSet::new();
    visited.insert(root_id.clone());

    let mut frontier: Vec<(String, String)> = vec![(root_id.clone(), resolved_root_name.clone())];

    for _depth in 0..MAX_BFS_DEPTH {
        if frontier.is_empty() {
            break;
        }
        let mut next_frontier: Vec<(String, String)> = Vec::new();
        for chunk in frontier.chunks(BFS_PARENT_BATCH_SIZE) {
            let parent_path_map: HashMap<&str, &str> = chunk
                .iter()
                .map(|(id, path)| (id.as_str(), path.as_str()))
                .collect();
            let parent_clauses: Vec<String> = chunk
                .iter()
                .map(|(id, _)| format!("'{}' in parents", escape_drive_query_literal(id)))
                .collect();
            let query = format!(
                "({}) and mimeType = 'application/vnd.google-apps.folder' and trashed = false",
                parent_clauses.join(" or ")
            );

            let mut page_token: Option<String> = None;
            for _page in 0..MAX_PAGES_PER_QUERY {
                let page = drive_files_list_page(
                    agent,
                    api_base,
                    access_token,
                    &query,
                    "nextPageToken, files(id, name, parents)",
                    1000,
                    page_token.as_deref(),
                    None,
                )?;
                for sub in page.files {
                    if !visited.insert(sub.id.clone()) {
                        continue;
                    }
                    let parent_path = sub
                        .parents
                        .iter()
                        .find_map(|pid| parent_path_map.get(pid.as_str()).copied())
                        .unwrap_or(resolved_root_name.as_str());
                    let display_path = format!("{}/{}", parent_path, sub.name.trim());
                    discovered.push((sub.id.clone(), display_path.clone()));
                    next_frontier.push((sub.id, display_path));
                }
                match page.next_page_token.filter(|t| !t.trim().is_empty()) {
                    Some(tok) => page_token = Some(tok),
                    None => break,
                }
            }
        }
        frontier = next_frontier;
    }

    Ok((root_id, resolved_root_name, discovered))
}

/// Lists all supported RAW/image files across discovered Drive folder IDs (batched by 20 parents).
pub(crate) fn list_drive_media_files(
    agent: &ureq::Agent,
    api_base: &str,
    access_token: &str,
    folders: &[(String, String)],
    since_rfc3339: Option<&str>,
) -> Result<Vec<RemoteDriveFile>, String> {
    let folder_name_map: HashMap<&str, &str> = folders
        .iter()
        .map(|(id, path)| (id.as_str(), path.as_str()))
        .collect();
    let default_folder = folders
        .first()
        .map(|(_, path)| path.as_str())
        .unwrap_or(DEFAULT_DRIVE_FOLDER_NAME);

    let since_clause = since_rfc3339
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|ts| format!(" and modifiedTime > '{}'", escape_drive_query_literal(ts)))
        .unwrap_or_default();

    let mut seen_file_ids: HashSet<String> = HashSet::new();
    let mut results: Vec<RemoteDriveFile> = Vec::new();

    for chunk in folders.chunks(BFS_PARENT_BATCH_SIZE) {
        let parent_clauses: Vec<String> = chunk
            .iter()
            .map(|(id, _)| format!("'{}' in parents", escape_drive_query_literal(id)))
            .collect();
        let query = format!(
            "({}) and mimeType != 'application/vnd.google-apps.folder' and trashed = false{}",
            parent_clauses.join(" or "),
            since_clause
        );

        let mut page_token: Option<String> = None;
        for _page in 0..MAX_PAGES_PER_QUERY {
            let page = drive_files_list_page(
                agent,
                api_base,
                access_token,
                &query,
                "nextPageToken, files(id, name, mimeType, size, md5Checksum, modifiedTime, createdTime, parents)",
                1000,
                page_token.as_deref(),
                None,
            )?;

            for raw in page.files {
                if raw
                    .mime_type
                    .as_deref()
                    .is_some_and(|m| m == "application/vnd.google-apps.folder")
                {
                    continue;
                }
                if !is_supported_drive_filename(&raw.name) {
                    continue;
                }
                if !seen_file_ids.insert(raw.id.clone()) {
                    continue;
                }
                let remote_folder_name = raw
                    .parents
                    .iter()
                    .find_map(|pid| folder_name_map.get(pid.as_str()).copied())
                    .unwrap_or(default_folder)
                    .to_string();
                let size = raw
                    .size
                    .as_deref()
                    .and_then(|s| s.parse::<u64>().ok())
                    .unwrap_or(0);
                let md5_checksum = raw
                    .md5_checksum
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(|s| s.to_ascii_lowercase());

                results.push(RemoteDriveFile {
                    id: raw.id,
                    name: raw.name,
                    size,
                    md5_checksum,
                    modified_time: raw.modified_time,
                    created_time: raw.created_time,
                    remote_folder_name,
                });
            }

            match page.next_page_token.filter(|t| !t.trim().is_empty()) {
                Some(tok) => page_token = Some(tok),
                None => break,
            }
        }
    }

    Ok(results)
}

/// Executes the 3-stage pre-download dedupe pipeline:
/// - Stage 1: Skip files already in DB by `gdrive:<id>` (`source_uid` or paired twins) or `md5:<md5>`.
/// - Stage 2: Collapse byte-identical `md5Checksum` duplicates within the batch.
/// - Stage 3: Group by `(remote_folder_name, lowercase_stem)`, prefer `.CR3 > other RAW > JPEG/HEIC`,
///   and record shadowed sibling Drive IDs in `paired_source_uids` (`["gdrive:<twinId>"]`).
pub(crate) fn dedupe_and_pair_remote_files(
    remote_files: Vec<RemoteDriveFile>,
    existing_source_uids: &HashSet<String>,
    existing_content_hashes: &HashSet<String>,
) -> (Vec<DownloadCandidate>, usize) {
    let mut skipped_duplicates: usize = 0;

    // Stage 1: Skip items already imported in SQLite catalog
    let mut after_stage1: Vec<(RemoteDriveFile, String, Option<String>)> =
        Vec::with_capacity(remote_files.len());
    for file in remote_files {
        let source_uid = format!("gdrive:{}", file.id);
        let content_hash = file
            .md5_checksum
            .as_deref()
            .map(|m| format!("md5:{}", m.to_ascii_lowercase()));
        if existing_source_uids.contains(&source_uid)
            || content_hash
                .as_ref()
                .is_some_and(|h| existing_content_hashes.contains(h))
        {
            skipped_duplicates += 1;
            continue;
        }
        after_stage1.push((file, source_uid, content_hash));
    }

    // Stage 2: Collapse byte-identical md5Checksum duplicates within the batch.
    // Prefer higher format rank, larger size, earlier original timestamp, shorter name, then ID.
    after_stage1.sort_by(|a, b| {
        let ta = a
            .0
            .created_time
            .as_deref()
            .or(a.0.modified_time.as_deref())
            .unwrap_or("9999");
        let tb = b
            .0
            .created_time
            .as_deref()
            .or(b.0.modified_time.as_deref())
            .unwrap_or("9999");
        format_priority_rank(&b.0.name)
            .cmp(&format_priority_rank(&a.0.name))
            .then_with(|| b.0.size.cmp(&a.0.size))
            .then_with(|| ta.cmp(tb))
            .then_with(|| a.0.name.len().cmp(&b.0.name.len()))
            .then_with(|| a.0.id.cmp(&b.0.id))
    });
    let mut seen_batch_hashes: HashSet<String> = HashSet::new();
    let mut after_stage2: Vec<(RemoteDriveFile, String, Option<String>)> =
        Vec::with_capacity(after_stage1.len());
    for item in after_stage1 {
        if let Some(ref hash) = item.2 {
            if !seen_batch_hashes.insert(hash.clone()) {
                skipped_duplicates += 1;
                continue;
            }
        }
        after_stage2.push(item);
    }

    // Stage 3: Group by (remote_folder_name, lowercase_stem) — prefer CR3 > other RAW > JPEG/HEIC
    let mut groups: HashMap<(String, String), Vec<(RemoteDriveFile, String, Option<String>)>> =
        HashMap::new();
    for item in after_stage2 {
        let key = (
            item.0.remote_folder_name.to_ascii_lowercase(),
            lowercase_stem(&item.0.name),
        );
        groups.entry(key).or_default().push(item);
    }

    let mut candidates: Vec<DownloadCandidate> = Vec::with_capacity(groups.len());
    for (_key, mut group) in groups {
        group.sort_by(|a, b| {
            format_priority_rank(&b.0.name)
                .cmp(&format_priority_rank(&a.0.name))
                .then_with(|| b.0.size.cmp(&a.0.size))
                .then_with(|| a.0.id.cmp(&b.0.id))
        });
        let mut iter = group.into_iter();
        let Some((winner_file, winner_uid, winner_hash)) = iter.next() else {
            continue;
        };
        let mut paired_source_uids = Vec::new();
        for (_shadowed_file, shadowed_uid, _shadowed_hash) in iter {
            skipped_duplicates += 1;
            paired_source_uids.push(shadowed_uid);
        }
        paired_source_uids.sort();
        paired_source_uids.dedup();
        candidates.push(DownloadCandidate {
            file: winner_file,
            source_uid: winner_uid,
            content_hash: winner_hash,
            paired_source_uids,
        });
    }

    // Sort newest-first so latest camera captures land first
    candidates.sort_by(|a, b| {
        let ta = a
            .file
            .modified_time
            .as_deref()
            .or(a.file.created_time.as_deref())
            .unwrap_or("");
        let tb = b
            .file
            .modified_time
            .as_deref()
            .or(b.file.created_time.as_deref())
            .unwrap_or("");
        tb.cmp(ta).then_with(|| a.file.name.cmp(&b.file.name))
    });

    (candidates, skipped_duplicates)
}

/// Streams a complete full-resolution file from Google Drive directly to `<dest>.part` using a
/// 256 KiB `BufWriter`, calls `sync_all()`, and atomically renames to `<dest>`.
fn stream_download_drive_file(
    agent: &ureq::Agent,
    api_base: &str,
    access_token: &str,
    drive_id: &str,
    dest_path: &Path,
) -> Result<u64, String> {
    let parent = dest_path
        .parent()
        .ok_or_else(|| "Download destination has no parent directory".to_string())?;
    fs::create_dir_all(parent)
        .map_err(|e| format!("Failed to create drive-sync directory '{}': {}", parent.display(), e))?;

    let mut part_os = dest_path.as_os_str().to_os_string();
    part_os.push(".part");
    let part_path = PathBuf::from(part_os);

    let url = format!(
        "{}/drive/v3/files/{}?alt=media&supportsAllDrives=true",
        api_base, drive_id
    );

    let mut last_err = String::new();
    for attempt in 0..=MAX_HTTP_RETRIES {
        let call_res = agent
            .get(&url)
            .set("Authorization", &format!("Bearer {}", access_token))
            .call();

        match call_res {
            Ok(resp) => {
                let write_res: Result<u64, String> = (|| {
                    let mut reader = resp.into_reader();
                    let file = File::create(&part_path).map_err(|e| {
                        format!("Failed creating part file '{}': {}", part_path.display(), e)
                    })?;
                    let mut writer = BufWriter::with_capacity(STREAM_BUFFER_BYTES, file);
                    let written = io::copy(&mut reader, &mut writer)
                        .map_err(|e| format!("Streaming download interrupted: {}", e))?;
                    writer
                        .flush()
                        .map_err(|e| format!("Failed flushing download buffer: {}", e))?;
                    let file = writer
                        .into_inner()
                        .map_err(|e| format!("Failed finalizing download writer: {}", e))?;
                    file.sync_all()
                        .map_err(|e| format!("Failed syncing downloaded file to disk: {}", e))?;
                    drop(file);
                    if written == 0 {
                        return Err("Google Drive returned 0 bytes for media file".to_string());
                    }
                    fs::rename(&part_path, dest_path).map_err(|e| {
                        format!(
                            "Failed atomic rename '{}' -> '{}': {}",
                            part_path.display(),
                            dest_path.display(),
                            e
                        )
                    })?;
                    Ok(written)
                })();

                match write_res {
                    Ok(bytes) => return Ok(bytes),
                    Err(err) => {
                        let _ = fs::remove_file(&part_path);
                        last_err = err;
                        if attempt < MAX_HTTP_RETRIES {
                            std::thread::sleep(Duration::from_millis(retry_backoff_ms(attempt)));
                            continue;
                        }
                        return Err(last_err);
                    }
                }
            }
            Err(ureq::Error::Status(code, resp))
                if is_retryable_status(code) && attempt < MAX_HTTP_RETRIES =>
            {
                let wait_ms = resp
                    .header("Retry-After")
                    .and_then(|v| v.trim().parse::<u64>().ok())
                    .map(|s| s.min(5) * 1000)
                    .unwrap_or_else(|| retry_backoff_ms(attempt));
                last_err = format!("HTTP {}", code);
                std::thread::sleep(Duration::from_millis(wait_ms));
            }
            Err(ureq::Error::Transport(t)) if attempt < MAX_HTTP_RETRIES => {
                last_err = format!("Network error: {}", t.kind());
                std::thread::sleep(Duration::from_millis(retry_backoff_ms(attempt)));
            }
            Err(e) => {
                let _ = fs::remove_file(&part_path);
                return Err(format!(
                    "Google Drive media download failed: {}",
                    sanitize_http_err(&e)
                ));
            }
        }
    }

    let _ = fs::remove_file(&part_path);
    Err(if last_err.is_empty() {
        "Google Drive media download failed after retries".to_string()
    } else {
        last_err
    })
}

/// Runs the full Google Drive v3 sync pipeline using an explicit `options.access_token` if
/// supplied, or otherwise the active OAuth token / Android session token.
pub fn sync_google_drive_source<F>(
    service: &CatalogService,
    options: DriveSyncOptions,
    on_progress: F,
) -> Result<DriveSyncResult, String>
where
    F: Fn(DriveSyncProgressEvent) + Send + Sync,
{
    let access_token = match options
        .access_token
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(tok) => tok.to_string(),
        None => {
            let cfg = service.get_cloud_settings()?;
            get_valid_access_token(cfg.google_client_id.as_deref())?
        }
    };
    let app_data_dir = service.data_dir();
    sync_google_drive_source_with_base(
        service,
        &app_data_dir,
        &access_token,
        options,
        None,
        on_progress,
    )
}

/// Testable core entrypoint accepting an explicit `access_token` and optional `api_base_url`
/// (defaults to `https://www.googleapis.com`).
pub fn sync_google_drive_source_with_base<F>(
    service: &CatalogService,
    app_data_dir: &Path,
    access_token: &str,
    options: DriveSyncOptions,
    api_base_url: Option<&str>,
    on_progress: F,
) -> Result<DriveSyncResult, String>
where
    F: Fn(DriveSyncProgressEvent) + Send + Sync,
{
    let folder_name = options
        .folder_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_DRIVE_FOLDER_NAME)
        .to_string();
    let api_base = normalize_api_base(api_base_url);
    let agent = build_drive_http_agent();

    let sync_root = drive_sync_root(app_data_dir);
    fs::create_dir_all(&sync_root)
        .map_err(|e| format!("Failed to create drive-sync folder '{}': {}", sync_root.display(), e))?;

    on_progress(DriveSyncProgressEvent {
        stage: "discovering".to_string(),
        folder_name: folder_name.clone(),
        current: 0,
        total: 0,
        current_file_name: None,
        bytes_downloaded: 0,
        imported_count: 0,
    });

    let (folder_id, resolved_folder_name, discovered_folders) =
        discover_drive_folders_bfs(&agent, api_base, access_token, &folder_name)?;
    let subfolders_scanned = discovered_folders.len().saturating_sub(1);

    on_progress(DriveSyncProgressEvent {
        stage: "listing".to_string(),
        folder_name: resolved_folder_name.clone(),
        current: 0,
        total: 0,
        current_file_name: None,
        bytes_downloaded: 0,
        imported_count: 0,
    });

    let remote_files = list_drive_media_files(
        &agent,
        api_base,
        access_token,
        &discovered_folders,
        options.since_rfc3339.as_deref(),
    )?;
    let remote_files_seen = remote_files.len();

    let (existing_uids, existing_hashes) = service.db().list_existing_source_uids_and_hashes()?;
    let (mut candidates, skipped_duplicate_count) =
        dedupe_and_pair_remote_files(remote_files, &existing_uids, &existing_hashes);

    if let Some(max_files) = options.max_files.filter(|&n| n > 0) {
        candidates.truncate(max_files);
    }

    let total_to_download = candidates.len();
    let queue = Mutex::new(VecDeque::from(candidates));
    let completed_count = AtomicUsize::new(0);
    let failed_count = AtomicUsize::new(0);
    let bytes_downloaded = AtomicU64::new(0);
    let imported_photo_ids: Mutex<Vec<String>> = Mutex::new(Vec::new());
    let warnings: Mutex<Vec<String>> = Mutex::new(Vec::new());

    let worker_count = DOWNLOAD_WORKER_COUNT.min(total_to_download.max(1));
    if total_to_download > 0 {
        std::thread::scope(|scope| {
            for _ in 0..worker_count {
                let agent_ref = &agent;
                let sync_root_ref = &sync_root;
                let queue_ref = &queue;
                let completed_ref = &completed_count;
                let failed_ref = &failed_count;
                let bytes_ref = &bytes_downloaded;
                let imported_ref = &imported_photo_ids;
                let warnings_ref = &warnings;
                let progress_ref = &on_progress;
                let folder_label = &resolved_folder_name;

                scope.spawn(move || loop {
                    let candidate = {
                        let Ok(mut q) = queue_ref.lock() else {
                            break;
                        };
                        q.pop_front()
                    };
                    let Some(job) = candidate else {
                        break;
                    };

                    let safe_dir = sync_root_ref.join(sanitize_drive_id(&job.file.id));
                    let safe_name = sanitize_drive_filename(&job.file.name, &job.file.id);
                    let dest_path = safe_dir.join(&safe_name);

                    let download_res = if dest_path.is_file() {
                        fs::metadata(&dest_path)
                            .map(|m| m.len())
                            .map_err(|e| format!("Failed reading cached file metadata: {}", e))
                    } else {
                        stream_download_drive_file(
                            agent_ref,
                            api_base,
                            access_token,
                            &job.file.id,
                            &dest_path,
                        )
                    };

                    match download_res {
                        Ok(written) => {
                            let paired_json = if job.paired_source_uids.is_empty() {
                                None
                            } else {
                                serde_json::to_string(&job.paired_source_uids).ok()
                            };

                            match service.import_single_file(&dest_path) {
                                Ok(Some(photo)) => {
                                    if let Err(meta_err) = service.db().update_photo_cloud_metadata(
                                        &photo.id,
                                        Some(&job.source_uid),
                                        job.content_hash.as_deref(),
                                        Some(&job.file.remote_folder_name),
                                        paired_json.as_deref(),
                                    ) {
                                        if let Ok(mut w) = warnings_ref.lock() {
                                            w.push(format!("{}: {}", job.file.name, meta_err));
                                        }
                                    }
                                    if let Ok(mut ids) = imported_ref.lock() {
                                        ids.push(photo.id.clone());
                                    }
                                    let done = completed_ref.fetch_add(1, Ordering::AcqRel) + 1;
                                    let total_b =
                                        bytes_ref.fetch_add(written, Ordering::AcqRel) + written;
                                    let processed = done + failed_ref.load(Ordering::Acquire);
                                    progress_ref(DriveSyncProgressEvent {
                                        stage: "downloading".to_string(),
                                        folder_name: folder_label.clone(),
                                        current: processed,
                                        total: total_to_download,
                                        current_file_name: Some(job.file.name.clone()),
                                        bytes_downloaded: total_b,
                                        imported_count: done,
                                    });
                                }
                                Ok(None) => {
                                    // Already present in catalog by canonical path
                                    let done = completed_ref.fetch_add(1, Ordering::AcqRel) + 1;
                                    let processed = done + failed_ref.load(Ordering::Acquire);
                                    progress_ref(DriveSyncProgressEvent {
                                        stage: "downloading".to_string(),
                                        folder_name: folder_label.clone(),
                                        current: processed,
                                        total: total_to_download,
                                        current_file_name: Some(job.file.name.clone()),
                                        bytes_downloaded: bytes_ref.load(Ordering::Acquire),
                                        imported_count: done,
                                    });
                                }
                                Err(ingest_err) => {
                                    let _ = fs::remove_file(&dest_path);
                                    let _ = fs::remove_dir(&safe_dir);
                                    let f_cnt = failed_ref.fetch_add(1, Ordering::AcqRel) + 1;
                                    if let Ok(mut w) = warnings_ref.lock() {
                                        w.push(format!("{}: {}", job.file.name, ingest_err));
                                    }
                                    let done = completed_ref.load(Ordering::Acquire);
                                    progress_ref(DriveSyncProgressEvent {
                                        stage: "downloading".to_string(),
                                        folder_name: folder_label.clone(),
                                        current: done + f_cnt,
                                        total: total_to_download,
                                        current_file_name: Some(job.file.name.clone()),
                                        bytes_downloaded: bytes_ref.load(Ordering::Acquire),
                                        imported_count: done,
                                    });
                                }
                            }
                        }
                        Err(dl_err) => {
                            let f_cnt = failed_ref.fetch_add(1, Ordering::AcqRel) + 1;
                            if let Ok(mut w) = warnings_ref.lock() {
                                w.push(format!("{}: {}", job.file.name, dl_err));
                            }
                            let done = completed_ref.load(Ordering::Acquire);
                            progress_ref(DriveSyncProgressEvent {
                                stage: "downloading".to_string(),
                                folder_name: folder_label.clone(),
                                current: done + f_cnt,
                                total: total_to_download,
                                current_file_name: Some(job.file.name.clone()),
                                bytes_downloaded: bytes_ref.load(Ordering::Acquire),
                                imported_count: done,
                            });
                        }
                    }
                });
            }
        });
    }

    let final_downloaded = completed_count.load(Ordering::Acquire);
    let final_failed = failed_count.load(Ordering::Acquire);
    let final_bytes = bytes_downloaded.load(Ordering::Acquire);
    let final_imported_ids = imported_photo_ids.into_inner().unwrap_or_default();
    let final_warnings = warnings.into_inner().unwrap_or_default();

    let max_cache = options
        .max_cache_bytes
        .unwrap_or(DEFAULT_DRIVE_CACHE_MAX_BYTES);
    let stats = get_drive_cache_stats(service.db(), app_data_dir, max_cache)?;

    on_progress(DriveSyncProgressEvent {
        stage: "complete".to_string(),
        folder_name: resolved_folder_name.clone(),
        current: total_to_download,
        total: total_to_download,
        current_file_name: None,
        bytes_downloaded: final_bytes,
        imported_count: final_downloaded,
    });

    Ok(DriveSyncResult {
        folder_id,
        folder_name: resolved_folder_name,
        subfolders_scanned,
        remote_files_seen,
        downloaded_count: final_downloaded,
        skipped_duplicate_count,
        failed_count: final_failed,
        bytes_downloaded: final_bytes,
        cache_bytes_total: stats.total_bytes,
        imported_photo_ids: final_imported_ids,
        warnings: final_warnings,
    })
}

/// Startup hygiene: deletes any orphaned `*.part` partial downloads left behind by an interrupted
/// sync inside `<app_data_dir>/drive-sync/`, and prunes empty `<fileId>/` subdirectories.
pub fn sweep_orphaned_drive_parts(app_data_dir: &Path) -> usize {
    let sync_root = drive_sync_root(app_data_dir);
    if !sync_root.is_dir() {
        return 0;
    }
    let mut removed = 0usize;
    for entry in WalkDir::new(&sync_root).min_depth(1).max_depth(3).into_iter().flatten() {
        if entry.file_type().is_file() {
            let is_part = entry
                .path()
                .extension()
                .and_then(|e| e.to_str())
                .is_some_and(|e| e.eq_ignore_ascii_case("part"));
            if is_part && fs::remove_file(entry.path()).is_ok() {
                removed += 1;
            }
        }
    }
    prune_empty_drive_subdirs(&sync_root);
    removed
}

pub(crate) fn prune_empty_drive_subdirs(sync_root: &Path) {
    let Ok(entries) = fs::read_dir(sync_root) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            // `fs::remove_dir` only succeeds when the directory is strictly empty.
            let _ = fs::remove_dir(&path);
        }
    }
}

#[derive(Debug, Clone)]
struct LocalDriveCacheEntry {
    path: PathBuf,
    size: u64,
    mtime: SystemTime,
    eviction_tier: EvictionTier,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum EvictionTier {
    /// Rejected, soft-deleted, or orphaned local file — safest to evict first.
    RejectedOrOrphan,
    /// Published / delivered keeper — safe to LRU-evict local RAW while keeping SQLite record.
    DeliveredKeeper,
    /// Unreviewed / active inbox RAW — NEVER evicted automatically.
    ProtectedInbox,
}

fn scan_drive_cache_entries(
    db: &CatalogDb,
    app_data_dir: &Path,
) -> Result<Vec<LocalDriveCacheEntry>, String> {
    let sync_root = drive_sync_root(app_data_dir);
    if !sync_root.is_dir() {
        return Ok(Vec::new());
    }

    let states = db.list_drive_cache_photo_states()?;
    let mut by_path: HashMap<String, Vec<DriveCachePhotoState>> = HashMap::new();
    for st in states {
        let norm = imaging::normalize_path(Path::new(&st.file_path));
        by_path.entry(norm).or_default().push(st);
    }

    let mut entries = Vec::new();
    for entry in WalkDir::new(&sync_root)
        .min_depth(1)
        .max_depth(3)
        .into_iter()
        .flatten()
    {
        if !entry.file_type().is_file() {
            continue;
        }
        let path = entry.path().to_path_buf();
        if path
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("part"))
        {
            continue;
        }
        let Ok(meta) = fs::metadata(&path) else {
            continue;
        };
        let norm_path = imaging::normalize_path(&path);
        let tier = match by_path.get(&norm_path) {
            None => EvictionTier::RejectedOrOrphan,
            Some(rows) => {
                // Only evict as RejectedOrOrphan if EVERY referencing row is rejected or soft-deleted.
                let active_rows: Vec<&DriveCachePhotoState> =
                    rows.iter().filter(|r| !r.is_soft_deleted).collect();
                if active_rows.is_empty() || active_rows.iter().all(|r| r.is_rejected) {
                    EvictionTier::RejectedOrOrphan
                } else if active_rows
                    .iter()
                    .all(|r| r.is_rejected || r.is_delivered)
                {
                    EvictionTier::DeliveredKeeper
                } else {
                    EvictionTier::ProtectedInbox
                }
            }
        };

        entries.push(LocalDriveCacheEntry {
            path,
            size: meta.len(),
            mtime: meta.modified().unwrap_or(SystemTime::UNIX_EPOCH),
            eviction_tier: tier,
        });
    }
    Ok(entries)
}

/// Computes local `<app_data_dir>/drive-sync/` cache usage and safely evictable byte totals.
pub fn get_drive_cache_stats(
    db: &CatalogDb,
    app_data_dir: &Path,
    max_cache_bytes: u64,
) -> Result<DriveCacheStats, String> {
    let entries = scan_drive_cache_entries(db, app_data_dir)?;
    let mut total_bytes = 0u64;
    let mut evictable_bytes = 0u64;
    let mut evictable_count = 0usize;

    for e in &entries {
        total_bytes = total_bytes.saturating_add(e.size);
        if e.eviction_tier != EvictionTier::ProtectedInbox {
            evictable_bytes = evictable_bytes.saturating_add(e.size);
            evictable_count += 1;
        }
    }

    Ok(DriveCacheStats {
        total_bytes,
        file_count: entries.len(),
        evictable_bytes,
        evictable_count,
        max_cache_bytes,
    })
}

/// Safely evicts local `<app_data_dir>/drive-sync/` files:
/// 1. Always removes local copies for already-rejected, soft-deleted, or orphaned photos first.
/// 2. If still above `target_max_bytes`, LRU-evicts local RAW copies whose photo already has a
///    published/delivered record (NEVER deletes SQLite catalog rows for delivered keepers!).
/// 3. Leaves unreviewed/undelivered inbox RAWs strictly untouched and prunes empty `<fileId>/` dirs.
pub fn evict_drive_cache(
    db: &CatalogDb,
    app_data_dir: &Path,
    target_max_bytes: u64,
) -> Result<DriveCacheEvictResult, String> {
    let sync_root = drive_sync_root(app_data_dir);
    let _ = sweep_orphaned_drive_parts(app_data_dir);

    let entries = scan_drive_cache_entries(db, app_data_dir)?;
    let mut remaining_bytes: u64 = entries.iter().map(|e| e.size).sum();
    let mut remaining_files: usize = entries.len();
    let mut evicted_files: usize = 0;
    let mut freed_bytes: u64 = 0;

    let mut tier1: Vec<LocalDriveCacheEntry> = entries
        .iter()
        .filter(|e| e.eviction_tier == EvictionTier::RejectedOrOrphan)
        .cloned()
        .collect();
    let mut tier2: Vec<LocalDriveCacheEntry> = entries
        .iter()
        .filter(|e| e.eviction_tier == EvictionTier::DeliveredKeeper)
        .cloned()
        .collect();

    // Oldest-modified first (LRU)
    tier1.sort_by(|a, b| a.mtime.cmp(&b.mtime).then_with(|| a.path.cmp(&b.path)));
    tier2.sort_by(|a, b| a.mtime.cmp(&b.mtime).then_with(|| a.path.cmp(&b.path)));

    // Phase 1: Always clear rejected/trashed/orphaned local copies first
    for item in tier1 {
        if fs::remove_file(&item.path).is_ok() {
            evicted_files += 1;
            freed_bytes = freed_bytes.saturating_add(item.size);
            remaining_bytes = remaining_bytes.saturating_sub(item.size);
            remaining_files = remaining_files.saturating_sub(1);
        }
    }

    // Phase 2: If still over target_max_bytes, LRU-evict delivered/published local RAWs
    for item in tier2 {
        if remaining_bytes <= target_max_bytes {
            break;
        }
        if fs::remove_file(&item.path).is_ok() {
            evicted_files += 1;
            freed_bytes = freed_bytes.saturating_add(item.size);
            remaining_bytes = remaining_bytes.saturating_sub(item.size);
            remaining_files = remaining_files.saturating_sub(1);
        }
    }

    if sync_root.is_dir() {
        prune_empty_drive_subdirs(&sync_root);
    }

    Ok(DriveCacheEvictResult {
        evicted_files,
        freed_bytes,
        remaining_bytes,
        remaining_files,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read as _;
    use std::net::TcpListener;
    use std::sync::Arc;
    use image::{ImageBuffer, Rgb};
    use tempfile::tempdir;
    use url::Url;

    use crate::db::PhotoPublishRecord;
    use crate::models::{Flag, PhotoMetadataPatch};

    fn encode_tiny_jpeg() -> Vec<u8> {
        let img = ImageBuffer::from_pixel(32, 24, Rgb([60u8, 120u8, 200u8]));
        let mut out = Vec::new();
        let mut enc = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 85);
        enc.encode_image(&img).expect("encode jpeg");
        out
    }

    fn build_tiny_cr3() -> Vec<u8> {
        let jpg = encode_tiny_jpeg();
        crate::imaging::build_synthetic_cr3_fixture(false, &jpg, &jpg, 32, 24)
    }

    fn spawn_mock_drive_server(
        cr3_bytes: Arc<Vec<u8>>,
        jpg_bytes: Arc<Vec<u8>>,
        extra_subfolders: usize,
    ) -> (String, std::thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock drive server");
        let addr = listener.local_addr().unwrap();
        let base_url = format!("http://{}", addr);

        let handle = std::thread::spawn(move || {
            listener
                .set_nonblocking(false)
                .expect("blocking mock listener");
            let deadline = std::time::Instant::now() + Duration::from_secs(15);
            let _ = listener.set_nonblocking(true);

            while std::time::Instant::now() < deadline {
                let Ok((mut stream, _)) = listener.accept() else {
                    std::thread::sleep(Duration::from_millis(10));
                    continue;
                };
                let _ = stream.set_nonblocking(false);
                let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                let mut buf = [0u8; 8192];
                let n = stream.read(&mut buf).unwrap_or(0);
                if n == 0 {
                    continue;
                }
                let req_str = String::from_utf8_lossy(&buf[..n]);
                let first_line = req_str.lines().next().unwrap_or("");
                let target = first_line.split_whitespace().nth(1).unwrap_or("/");
                if target == "/__shutdown" {
                    let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok");
                    break;
                }

                let parsed = Url::parse(&format!("http://localhost{}", target)).unwrap();
                let path = parsed.path();
                let query_map: HashMap<String, String> = parsed
                    .query_pairs()
                    .map(|(k, v)| (k.into_owned(), v.into_owned()))
                    .collect();

                if path == "/drive/v3/files" {
                    let q = query_map.get("q").map(String::as_str).unwrap_or("");
                    let body = if q.contains("name = 'image.canon'") {
                        serde_json::json!({
                            "files": [{ "id": "root_ic", "name": "image.canon" }]
                        })
                        .to_string()
                    } else if q.contains("mimeType = 'application/vnd.google-apps.folder'") {
                        if q.contains("'root_ic' in parents") {
                            let mut subs = vec![
                                serde_json::json!({"id": "sub_day1", "name": "2026-12-09", "parents": ["root_ic"]}),
                                serde_json::json!({"id": "sub_day2", "name": "2026-12-10", "parents": ["root_ic"]}),
                            ];
                            for i in 0..extra_subfolders {
                                subs.push(serde_json::json!({
                                    "id": format!("sub_extra_{}", i),
                                    "name": format!("2026-11-{:02}", (i % 28) + 1),
                                    "parents": ["root_ic"]
                                }));
                            }
                            serde_json::json!({ "files": subs }).to_string()
                        } else if q.contains("'sub_day2' in parents") {
                            serde_json::json!({
                                "files": [{ "id": "sub_nested", "name": "bursts", "parents": ["sub_day2"] }]
                            })
                            .to_string()
                        } else {
                            serde_json::json!({ "files": [] }).to_string()
                        }
                    } else {
                        // Media listing query
                        let mut files = Vec::new();
                        if q.contains("'sub_day1' in parents") {
                            files.push(serde_json::json!({
                                "id": "file_cr3_1",
                                "name": "IMG_1001.CR3",
                                "mimeType": "image/x-canon-cr3",
                                "size": cr3_bytes.len().to_string(),
                                "md5Checksum": "aaaa1111bbbb2222cccc3333dddd4444",
                                "modifiedTime": "2026-12-09T10:00:00Z",
                                "parents": ["sub_day1"]
                            }));
                            // Shadowed JPEG twin in the same folder
                            files.push(serde_json::json!({
                                "id": "file_jpg_twin_1",
                                "name": "IMG_1001.JPG",
                                "mimeType": "image/jpeg",
                                "size": jpg_bytes.len().to_string(),
                                "md5Checksum": "eeee1111ffff2222aaaa3333bbbb4444",
                                "modifiedTime": "2026-12-09T10:00:01Z",
                                "parents": ["sub_day1"]
                            }));
                            // Byte-identical duplicate CR3 copy
                            files.push(serde_json::json!({
                                "id": "file_cr3_dup",
                                "name": "IMG_1001_copy.CR3",
                                "mimeType": "image/x-canon-cr3",
                                "size": cr3_bytes.len().to_string(),
                                "md5Checksum": "aaaa1111bbbb2222cccc3333dddd4444",
                                "modifiedTime": "2026-12-09T10:00:02Z",
                                "parents": ["sub_day1"]
                            }));
                        }
                        if q.contains("'sub_nested' in parents") {
                            files.push(serde_json::json!({
                                "id": "file_jpg_2",
                                "name": "IMG_2002.JPG",
                                "mimeType": "image/jpeg",
                                "size": jpg_bytes.len().to_string(),
                                "md5Checksum": "99991111888822227777333366664444",
                                "modifiedTime": "2026-12-10T12:00:00Z",
                                "parents": ["sub_nested"]
                            }));
                        }
                        serde_json::json!({ "files": files }).to_string()
                    };
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = stream.write_all(resp.as_bytes());
                } else if path.starts_with("/drive/v3/files/") {
                    let fid = path.trim_start_matches("/drive/v3/files/");
                    let payload: &[u8] = if fid == "file_cr3_1" {
                        &cr3_bytes
                    } else if fid == "file_jpg_2" {
                        &jpg_bytes
                    } else {
                        &[]
                    };
                    if payload.is_empty() {
                        let _ = stream.write_all(
                            b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                        );
                    } else {
                        let header = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            payload.len()
                        );
                        let _ = stream.write_all(header.as_bytes());
                        let _ = stream.write_all(payload);
                    }
                } else {
                    let _ = stream.write_all(
                        b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                    );
                }
            }
        });

        (base_url, handle)
    }

    #[test]
    fn test_three_stage_dedupe_and_shadowed_twin_pairing() {
        let mut existing_uids = HashSet::new();
        existing_uids.insert("gdrive:already_in_db".to_string());
        let mut existing_hashes = HashSet::new();
        existing_hashes.insert("md5:deadbeef".to_string());

        let files = vec![
            RemoteDriveFile {
                id: "already_in_db".into(),
                name: "OLD.CR3".into(),
                size: 1000,
                md5_checksum: Some("1111".into()),
                modified_time: None,
                created_time: None,
                remote_folder_name: "image.canon/2026-12-01".into(),
            },
            RemoteDriveFile {
                id: "same_md5_as_db".into(),
                name: "OLD_RENAMED.CR3".into(),
                size: 1000,
                md5_checksum: Some("DEADBEEF".into()),
                modified_time: None,
                created_time: None,
                remote_folder_name: "image.canon/2026-12-01".into(),
            },
            RemoteDriveFile {
                id: "cr3_win".into(),
                name: "IMG_5555.CR3".into(),
                size: 30_000_000,
                md5_checksum: Some("abc1".into()),
                modified_time: Some("2026-12-10T10:00:00Z".into()),
                created_time: None,
                remote_folder_name: "image.canon/2026-12-10".into(),
            },
            RemoteDriveFile {
                id: "dng_twin".into(),
                name: "IMG_5555.DNG".into(),
                size: 25_000_000,
                md5_checksum: Some("abc2".into()),
                modified_time: Some("2026-12-10T10:00:00Z".into()),
                created_time: None,
                remote_folder_name: "image.canon/2026-12-10".into(),
            },
            RemoteDriveFile {
                id: "jpg_twin".into(),
                name: "img_5555.jpg".into(),
                size: 5_000_000,
                md5_checksum: Some("abc3".into()),
                modified_time: Some("2026-12-10T10:00:00Z".into()),
                created_time: None,
                remote_folder_name: "image.canon/2026-12-10".into(),
            },
            RemoteDriveFile {
                id: "batch_dup_md5".into(),
                name: "IMG_9999.CR3".into(),
                size: 30_000_000,
                md5_checksum: Some("abc1".into()),
                modified_time: Some("2026-12-10T10:01:00Z".into()),
                created_time: None,
                remote_folder_name: "image.canon/2026-12-10".into(),
            },
        ];

        let (candidates, skipped) =
            dedupe_and_pair_remote_files(files, &existing_uids, &existing_hashes);
        assert_eq!(candidates.len(), 1);
        assert_eq!(skipped, 5);
        assert_eq!(candidates[0].file.id, "cr3_win");
        assert_eq!(candidates[0].source_uid, "gdrive:cr3_win");
        assert_eq!(candidates[0].content_hash.as_deref(), Some("md5:abc1"));
        assert_eq!(
            candidates[0].paired_source_uids,
            vec!["gdrive:dng_twin".to_string(), "gdrive:jpg_twin".to_string()]
        );
    }

    #[test]
    fn test_mock_drive_bfs_streaming_download_ingest_and_cache_eviction() {
        let dir = tempdir().expect("tempdir");
        let svc = CatalogService::new(dir.path().join("catalog.db"), dir.path().join("cache"))
            .expect("service");
        let cr3 = Arc::new(build_tiny_cr3());
        let jpg = Arc::new(encode_tiny_jpeg());

        // Create 23 extra subfolders (>20 batch boundary) to verify batched BFS!
        let (base_url, server_handle) = spawn_mock_drive_server(Arc::clone(&cr3), Arc::clone(&jpg), 23);

        let progress_events = Mutex::new(Vec::<DriveSyncProgressEvent>::new());
        let res1 = sync_google_drive_source_with_base(
            &svc,
            dir.path(),
            "test-token",
            DriveSyncOptions {
                folder_name: Some("image.canon".to_string()),
                ..Default::default()
            },
            Some(&base_url),
            |evt| {
                progress_events.lock().unwrap().push(evt);
            },
        )
        .expect("first drive sync");

        assert_eq!(res1.folder_id, "root_ic");
        assert_eq!(res1.folder_name, "image.canon");
        assert_eq!(res1.subfolders_scanned, 26); // 2 + 23 + 1 nested
        assert_eq!(res1.remote_files_seen, 4);
        assert_eq!(res1.downloaded_count, 2); // file_cr3_1 + file_jpg_2
        assert_eq!(res1.skipped_duplicate_count, 2); // file_jpg_twin_1 + file_cr3_dup
        assert_eq!(res1.failed_count, 0);
        assert_eq!(res1.bytes_downloaded, (cr3.len() + jpg.len()) as u64);
        assert_eq!(res1.imported_photo_ids.len(), 2);
        assert!(progress_events.lock().unwrap().iter().any(|e| e.stage == "complete"));

        // Verify v11 metadata persisted cleanly in SQLite
        let photos = svc.list_photos(None).unwrap();
        assert_eq!(photos.len(), 2);
        let cr3_photo = photos
            .iter()
            .find(|p| p.source_uid.as_deref() == Some("gdrive:file_cr3_1"))
            .expect("cr3 photo imported");
        assert_eq!(
            cr3_photo.content_hash.as_deref(),
            Some("md5:aaaa1111bbbb2222cccc3333dddd4444")
        );
        assert_eq!(
            cr3_photo.remote_folder_name.as_deref(),
            Some("image.canon/2026-12-09")
        );
        assert_eq!(
            cr3_photo.paired_source_uids_json.as_deref(),
            Some(r#"["gdrive:file_jpg_twin_1"]"#)
        );
        assert!(Path::new(&cr3_photo.file_path).is_file());

        let jpg_photo = photos
            .iter()
            .find(|p| p.source_uid.as_deref() == Some("gdrive:file_jpg_2"))
            .expect("jpg photo imported");
        assert_eq!(
            jpg_photo.remote_folder_name.as_deref(),
            Some("image.canon/2026-12-10/bursts")
        );

        // Second sync MUST skip all 4 remote files (including shadowed twin JPG!)
        let res2 = sync_google_drive_source_with_base(
            &svc,
            dir.path(),
            "test-token",
            DriveSyncOptions::default(),
            Some(&base_url),
            |_| {},
        )
        .expect("second drive sync");
        assert_eq!(res2.downloaded_count, 0);
        assert_eq!(res2.skipped_duplicate_count, 4);

        // Shut down mock server cleanly
        let _ = ureq::get(&format!("{}/__shutdown", base_url)).call();
        let _ = server_handle.join();

        // Test orphaned .part sweeper
        let stale_part = drive_sync_root(dir.path()).join("orphan_dir").join("stale.cr3.part");
        fs::create_dir_all(stale_part.parent().unwrap()).unwrap();
        fs::write(&stale_part, b"partial").unwrap();
        assert_eq!(sweep_orphaned_drive_parts(dir.path()), 1);
        assert!(!stale_part.exists());
        assert!(!stale_part.parent().unwrap().exists());

        // Test cache stats & safe eviction:
        // Mark jpg_photo as Rejected, mark cr3_photo as Published (DeliveredKeeper)
        svc.update_photo_metadata(
            &jpg_photo.id,
            PhotoMetadataPatch {
                flag: Some(Flag::Reject),
                ..Default::default()
            },
        )
        .unwrap();
        svc.save_photo_publish_state(&PhotoPublishRecord {
            photo_id: cr3_photo.id.clone(),
            provider: "google_photos".into(),
            media_item_id: "gp1".into(),
            product_url: "https://photos.google.com/lr/1".into(),
            album_id: None,
            album_title: None,
            published_format: "ultraHdrJpeg".into(),
            edit_hash: "abc".into(),
            master_uid: "dk:1".into(),
            published_at: "2026-12-10T12:00:00Z".into(),
            prev_product_url: None,
        })
        .unwrap();

        let stats = get_drive_cache_stats(svc.db(), dir.path(), 1024 * 1024).unwrap();
        assert_eq!(stats.file_count, 2);
        assert_eq!(stats.evictable_count, 2);
        assert_eq!(stats.total_bytes, (cr3.len() + jpg.len()) as u64);

        // Evict down to cr3.len() -> should evict ONLY rejected jpg_photo, keeping cr3_photo!
        let ev1 = evict_drive_cache(svc.db(), dir.path(), cr3.len() as u64).unwrap();
        assert_eq!(ev1.evicted_files, 1);
        assert_eq!(ev1.freed_bytes, jpg.len() as u64);
        assert_eq!(ev1.remaining_files, 1);
        assert!(!Path::new(&jpg_photo.file_path).exists());
        assert!(Path::new(&cr3_photo.file_path).exists());

        // Evict down to 0 -> should LRU-evict delivered cr3_photo local file, while keeping its SQLite row!
        let ev2 = evict_drive_cache(svc.db(), dir.path(), 0).unwrap();
        assert_eq!(ev2.evicted_files, 1);
        assert_eq!(ev2.remaining_files, 0);
        assert!(!Path::new(&cr3_photo.file_path).exists());
        assert!(
            svc.get_photo(&cr3_photo.id).unwrap().is_some(),
            "Delivered keeper SQLite row MUST remain intact after local RAW cache eviction"
        );
    }
}
