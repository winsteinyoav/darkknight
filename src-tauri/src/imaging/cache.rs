use std::fs::{self, File, OpenOptions};
use std::io::{Cursor, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::SystemTime;

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine;
use image::imageops::FilterType;
use image::{DynamicImage, ImageReader};
use uuid::Uuid;

use crate::imaging::{
    cr3, encode_jpeg_bytes, encode_png_bytes, normalize_path, open_dynamic_image,
    resize_down_only_owned,
};
use crate::models::{ImageDataResponse, PhotoRecord};
use crate::raw;

pub const THUMBNAIL_MAX_EDGE: u32 = 400;
pub const THUMBNAIL_JPEG_QUALITY: u8 = 82;
pub const PREVIEW_MAX_EDGE: u32 = 2048;
pub const PREVIEW_JPEG_QUALITY: u8 = 92;

/// Minimum longest-edge pixel dimension required to accept an embedded worldwide RAW JPEG
/// directly for Develop preview generation; smaller icon thumbnails fall back to `open_dynamic_image`.
pub const MIN_EMBEDDED_PREVIEW_MAX_EDGE: u32 = 160;

/// Default maximum size of the on-disk thumbnail + preview cache (2 GB).
pub const DEFAULT_DISK_CACHE_MAX_BYTES: u64 = 2 * 1024 * 1024 * 1024;

static CACHE_WRITE_COUNTER: AtomicUsize = AtomicUsize::new(0);
const EVICTION_SWEEP_INTERVAL: usize = 32;

fn read_bytes_dimensions(bytes: &[u8]) -> Result<(u32, u32), String> {
    ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|e| format!("Failed to detect cached image format: {}", e))?
        .into_dimensions()
        .map_err(|e| format!("Failed to read cached image dimensions: {}", e))
}

fn read_file_dimensions(path: &Path) -> Result<(u32, u32), String> {
    ImageReader::open(path)
        .map_err(|e| format!("Failed to open cached image '{}': {}", path.display(), e))?
        .with_guessed_format()
        .map_err(|e| format!("Failed to detect cached image format: {}", e))?
        .into_dimensions()
        .map_err(|e| format!("Failed to read cached image dimensions: {}", e))
}

pub fn write_bytes_atomically(dest: &Path, data: &[u8]) -> Result<(), String> {
    let parent = dest
        .parent()
        .ok_or_else(|| format!("Invalid destination path '{}'", dest.display()))?;
    if !parent.as_os_str().is_empty() {
        fs::create_dir_all(parent).map_err(|e| {
            format!(
                "Failed to create destination directory '{}': {}",
                parent.display(),
                e
            )
        })?;
    }

    let tmp_name = format!(".darkknight_tmp_{}.part", Uuid::new_v4());
    let tmp_path = parent.join(tmp_name);

    let write_res = (|| -> Result<(), String> {
        let mut file = File::create(&tmp_path).map_err(|e| {
            format!(
                "Failed to create temporary file '{}': {}",
                tmp_path.display(),
                e
            )
        })?;
        file.write_all(data)
            .map_err(|e| format!("Failed to write file data: {}", e))?;
        file.flush()
            .map_err(|e| format!("Failed to flush file data: {}", e))?;
        file.sync_all()
            .map_err(|e| format!("Failed to sync file data: {}", e))?;
        Ok(())
    })();

    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }

    if let Err(err) = fs::rename(&tmp_path, dest) {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!(
            "Failed to finalize atomic write to '{}': {}",
            dest.display(),
            err
        ));
    }

    Ok(())
}

pub fn thumbnail_cache_path(cache_dir: &Path, photo_id: &str) -> PathBuf {
    cache_dir.join("thumbs").join(format!("{}.jpg", photo_id))
}

pub fn preview_cache_paths(cache_dir: &Path, photo_id: &str) -> (PathBuf, PathBuf) {
    let dir = cache_dir.join("previews");
    (
        dir.join(format!("{}.jpg", photo_id)),
        dir.join(format!("{}.png", photo_id)),
    )
}

/// Returns `true` if `cache_path` exists and its modification time is at least as new as
/// `source_path`'s modification time (or if `source_path` is temporarily unavailable).
/// If the original file on disk was modified after the cache entry was written, returns `false`
/// so the thumbnail or preview automatically regenerates.
pub fn is_cache_entry_fresh(cache_path: &Path, source_path: &Path) -> bool {
    let Ok(cache_meta) = fs::metadata(cache_path) else {
        return false;
    };
    if !cache_meta.is_file() {
        return false;
    }
    let Ok(cache_mtime) = cache_meta.modified() else {
        return false;
    };
    match fs::metadata(source_path).and_then(|m| m.modified()) {
        Ok(source_mtime) => cache_mtime >= source_mtime,
        Err(_) => true,
    }
}

/// Best-effort LRU touch on cache hits so recently accessed entries stay hot during eviction.
fn touch_cache_mtime(cache_path: &Path) {
    if let Ok(file) = OpenOptions::new().write(true).open(cache_path) {
        let _ = file.set_modified(SystemTime::now());
    }
}

/// Computes total disk usage in bytes across `thumbs/` and `previews/` subdirectories.
pub fn compute_disk_cache_bytes(cache_dir: &Path) -> u64 {
    let mut total: u64 = 0;
    for sub in ["thumbs", "previews"] {
        let dir = cache_dir.join(sub);
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) == Some("part") {
                continue;
            }
            if let Ok(meta) = entry.metadata() {
                if meta.is_file() {
                    total = total.saturating_add(meta.len());
                }
            }
        }
    }
    total
}

/// Enforces a bounded LRU disk cache limit across `thumbs/` and `previews/`, evicting the
/// oldest files (by modification time) until total cache usage is `<= max_bytes`.
/// Returns the number of evicted cache files.
pub fn enforce_disk_cache_limit(cache_dir: &Path, max_bytes: u64) -> Result<usize, String> {
    let mut entries: Vec<(PathBuf, u64, SystemTime)> = Vec::new();
    let mut total_bytes: u64 = 0;

    for sub in ["thumbs", "previews"] {
        let dir = cache_dir.join(sub);
        if !dir.is_dir() {
            continue;
        }
        let read_dir = fs::read_dir(&dir)
            .map_err(|e| format!("Failed to scan cache directory '{}': {}", dir.display(), e))?;
        for entry_res in read_dir {
            let Ok(entry) = entry_res else {
                continue;
            };
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) == Some("part") {
                continue;
            }
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            if !meta.is_file() {
                continue;
            }
            let size = meta.len();
            let mtime = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
            total_bytes = total_bytes.saturating_add(size);
            entries.push((path, size, mtime));
        }
    }

    if total_bytes <= max_bytes {
        return Ok(0);
    }

    // Oldest modification time first (LRU eviction order)
    entries.sort_by(|a, b| a.2.cmp(&b.2).then_with(|| a.0.cmp(&b.0)));

    let mut evicted = 0usize;
    for (path, size, _) in entries {
        if total_bytes <= max_bytes {
            break;
        }
        if fs::remove_file(&path).is_ok() {
            total_bytes = total_bytes.saturating_sub(size);
            evicted += 1;
        }
    }

    Ok(evicted)
}

fn maybe_sweep_disk_cache(cache_dir: &Path) {
    let writes = CACHE_WRITE_COUNTER.fetch_add(1, Ordering::Relaxed) + 1;
    if writes % EVICTION_SWEEP_INTERVAL == 0 {
        let _ = enforce_disk_cache_limit(cache_dir, DEFAULT_DISK_CACHE_MAX_BYTES);
    }
}

fn try_serve_cached_file(
    photo_id: &str,
    cache_path: &Path,
    source_path: &Path,
    mime_type: &str,
    include_data_url: bool,
) -> Option<ImageDataResponse> {
    if !is_cache_entry_fresh(cache_path, source_path) {
        return None;
    }

    if !include_data_url {
        let (w, h) = read_file_dimensions(cache_path).ok()?;
        touch_cache_mtime(cache_path);
        return Some(build_image_response(
            photo_id,
            w,
            h,
            mime_type,
            None,
            Some(normalize_path(cache_path)),
            false,
        ));
    }

    let bytes = fs::read(cache_path).ok()?;
    let (w, h) = read_bytes_dimensions(&bytes).ok()?;
    touch_cache_mtime(cache_path);
    Some(build_image_response(
        photo_id,
        w,
        h,
        mime_type,
        Some(&bytes),
        Some(normalize_path(cache_path)),
        true,
    ))
}

fn open_thumbnail_source_image(source_path: &Path) -> Result<DynamicImage, String> {
    // Fast path for Canon `.CR3`: extract embedded `THMB` (falling back to `PRVW`) JPEG in O(1)
    // via streaming `Seek` without demosaicing the full 24MP CRX sensor buffer.
    if raw::raw_format_for_path(source_path) == Some("cr3") {
        if let Some(embedded) = cr3::extract_cr3_thumbnail_jpeg_from_path(source_path)
            .and_then(|jpeg| image::load_from_memory(&jpeg).ok())
        {
            let ori = cr3::parse_cr3_metadata_from_path(source_path).orientation;
            return Ok(raw::apply_exif_orientation(embedded, ori));
        }
        return open_dynamic_image(source_path);
    }
    // Fast path for worldwide RAWs (`.RAF`, `.ARW`, `.NEF`, `.CR2`, `.DNG`, `.ORF`, `.RW2`,
    // `.PEF`, `.SRW`): decode upright, orientation-corrected embedded JPEG preview in O(1).
    if let Some(embedded) = raw::decode_worldwide_raw_preview_image(source_path) {
        return Ok(embedded);
    }
    if crate::imaging::heif_native::is_heif_path(source_path) {
        return crate::imaging::heif_native::decode_heif_thumbnail_native(
            source_path,
            THUMBNAIL_MAX_EDGE,
        );
    }
    open_dynamic_image(source_path)
}

fn open_preview_source_image(source_path: &Path) -> Result<DynamicImage, String> {
    // Sprint 1 (v0.81.0) WYSIWYG RAW Develop Preview:
    // Keep fast embedded JPEGs strictly for Grid thumbnails (`open_thumbnail_source_image`),
    // while Develop previews decode RAW files through the EXACT SAME `raw::decode_raw_image`
    // MHC demosaic + fixed color matrix used on Export. Fall back to embedded camera JPEG ONLY
    // if `rawler` returns unsupported/error for an exotic or synthetic RAW variant.
    if raw::is_raw_path(source_path) {
        if let Ok(decoded) = raw::decode_raw_image(source_path) {
            return Ok(decoded);
        }
        if raw::raw_format_for_path(source_path) == Some("cr3") {
            if let Some(embedded) = raw::decode_cr3_preview_image(source_path) {
                if embedded.width().max(embedded.height()) >= MIN_EMBEDDED_PREVIEW_MAX_EDGE {
                    return Ok(embedded);
                }
            }
        }
        if let Some(embedded) = raw::decode_worldwide_raw_preview_image(source_path) {
            if embedded.width().max(embedded.height()) >= MIN_EMBEDDED_PREVIEW_MAX_EDGE {
                return Ok(embedded);
            }
        }
        return raw::decode_raw_image(source_path);
    }
    if crate::imaging::heif_native::is_heif_path(source_path) {
        return crate::imaging::heif_native::decode_heif_thumbnail_native(
            source_path,
            PREVIEW_MAX_EDGE,
        );
    }
    open_dynamic_image(source_path)
}

/// Generates (or loads from disk cache) a fast JPEG thumbnail (max 400px longest edge, q82),
/// optionally omitting Base64 `data_url` when `include_data_url == false` and `cache_path` succeeds.
pub fn get_or_generate_thumbnail_with_options(
    photo: &PhotoRecord,
    cache_dir: &Path,
    include_data_url: bool,
) -> Result<ImageDataResponse, String> {
    let source_path = Path::new(&photo.file_path);
    let cache_path = thumbnail_cache_path(cache_dir, &photo.id);

    if let Some(hit) = try_serve_cached_file(
        &photo.id,
        &cache_path,
        source_path,
        "image/jpeg",
        include_data_url,
    ) {
        return Ok(hit);
    }

    let img = open_thumbnail_source_image(source_path)?;
    let resized = resize_down_only_owned(img, THUMBNAIL_MAX_EDGE, FilterType::Triangle);
    let width = resized.width();
    let height = resized.height();
    let bytes = encode_jpeg_bytes(&resized, THUMBNAIL_JPEG_QUALITY)?;
    let resolved_cache_path = if write_bytes_atomically(&cache_path, &bytes).is_ok() {
        maybe_sweep_disk_cache(cache_dir);
        Some(normalize_path(&cache_path))
    } else {
        None
    };

    Ok(build_image_response(
        &photo.id,
        width,
        height,
        "image/jpeg",
        Some(&bytes),
        resolved_cache_path,
        include_data_url,
    ))
}

/// Generates (or loads from disk cache) a fast JPEG thumbnail (max 400px longest edge, q82)
/// with inline Base64 `data_url` populated for backward compatibility.
pub fn get_or_generate_thumbnail(
    photo: &PhotoRecord,
    cache_dir: &Path,
) -> Result<ImageDataResponse, String> {
    get_or_generate_thumbnail_with_options(photo, cache_dir, true)
}

/// Desktop zero-Base64 `asset://` fast path for thumbnails: omits Base64 `data_url` whenever
/// `cache_path` is cleanly populated on disk, automatically falling back to Base64 on write failure.
pub fn get_or_generate_thumbnail_fast(
    photo: &PhotoRecord,
    cache_dir: &Path,
) -> Result<ImageDataResponse, String> {
    get_or_generate_thumbnail_with_options(photo, cache_dir, false)
}

/// Generates (or loads from disk cache) a high-quality develop preview (max 2048px longest edge,
/// JPEG q92 or PNG if source has alpha), optionally omitting Base64 `data_url` when
/// `include_data_url == false` and `cache_path` succeeds.
pub fn get_or_generate_preview_with_options(
    photo: &PhotoRecord,
    cache_dir: &Path,
    include_data_url: bool,
) -> Result<ImageDataResponse, String> {
    let source_path = Path::new(&photo.file_path);
    let (jpg_path, png_path) = preview_cache_paths(cache_dir, &photo.id);

    if let Some(hit) = try_serve_cached_file(
        &photo.id,
        &png_path,
        source_path,
        "image/png",
        include_data_url,
    ) {
        return Ok(hit);
    }
    if let Some(hit) = try_serve_cached_file(
        &photo.id,
        &jpg_path,
        source_path,
        "image/jpeg",
        include_data_url,
    ) {
        return Ok(hit);
    }

    let img = open_preview_source_image(source_path)?;
    let resized = resize_down_only_owned(img, PREVIEW_MAX_EDGE, FilterType::CatmullRom);
    let width = resized.width();
    let height = resized.height();

    if resized.color().has_alpha() {
        let bytes = encode_png_bytes(&resized)?;
        let resolved_cache_path = if write_bytes_atomically(&png_path, &bytes).is_ok() {
            let _ = fs::remove_file(&jpg_path);
            maybe_sweep_disk_cache(cache_dir);
            Some(normalize_path(&png_path))
        } else {
            None
        };
        Ok(build_image_response(
            &photo.id,
            width,
            height,
            "image/png",
            Some(&bytes),
            resolved_cache_path,
            include_data_url,
        ))
    } else {
        let bytes = encode_jpeg_bytes(&resized, PREVIEW_JPEG_QUALITY)?;
        let resolved_cache_path = if write_bytes_atomically(&jpg_path, &bytes).is_ok() {
            let _ = fs::remove_file(&png_path);
            maybe_sweep_disk_cache(cache_dir);
            Some(normalize_path(&jpg_path))
        } else {
            None
        };
        Ok(build_image_response(
            &photo.id,
            width,
            height,
            "image/jpeg",
            Some(&bytes),
            resolved_cache_path,
            include_data_url,
        ))
    }
}

/// Generates (or loads from disk cache) a high-quality develop preview with inline Base64
/// `data_url` populated for backward compatibility.
pub fn get_or_generate_preview(
    photo: &PhotoRecord,
    cache_dir: &Path,
) -> Result<ImageDataResponse, String> {
    get_or_generate_preview_with_options(photo, cache_dir, true)
}

/// Desktop zero-Base64 `asset://` fast path for previews: omits Base64 `data_url` whenever
/// `cache_path` is cleanly populated on disk, automatically falling back to Base64 on write failure.
pub fn get_or_generate_preview_fast(
    photo: &PhotoRecord,
    cache_dir: &Path,
) -> Result<ImageDataResponse, String> {
    get_or_generate_preview_with_options(photo, cache_dir, false)
}

pub fn cleanup_photo_cache(cache_dir: &Path, photo_id: &str) {
    let thumb = thumbnail_cache_path(cache_dir, photo_id);
    let (prev_jpg, prev_png) = preview_cache_paths(cache_dir, photo_id);
    for path in [thumb, prev_jpg, prev_png] {
        let _ = fs::remove_file(path);
    }
}

fn build_image_response(
    photo_id: &str,
    width: u32,
    height: u32,
    mime_type: &str,
    bytes: Option<&[u8]>,
    cache_path: Option<String>,
    include_data_url: bool,
) -> ImageDataResponse {
    let data_url = if include_data_url || cache_path.is_none() {
        match bytes {
            Some(raw) => {
                let b64 = BASE64_STANDARD.encode(raw);
                format!("data:{};base64,{}", mime_type, b64)
            }
            None => String::new(),
        }
    } else {
        String::new()
    };
    ImageDataResponse {
        photo_id: photo_id.to_string(),
        width,
        height,
        mime_type: mime_type.to_string(),
        data_url,
        cache_path,
    }
}
