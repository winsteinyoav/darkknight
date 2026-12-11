use std::fs::{self, File, OpenOptions};
use std::io::{Cursor, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::SystemTime;

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine;
use image::imageops::FilterType;
use image::{DynamicImage, GenericImageView, ImageReader};
use uuid::Uuid;

use crate::imaging::fullres_cache::FullResDecodeCache;
use crate::imaging::{
    cr3, encode_jpeg_bytes, encode_png_bytes, normalize_path, open_dynamic_image,
    resize_down_only_owned,
};
use crate::models::{ImageDataResponse, PhotoRecord};
use crate::raw;

pub const THUMBNAIL_MAX_EDGE: u32 = 400;
pub const THUMBNAIL_JPEG_QUALITY: u8 = 82;

#[cfg(any(target_os = "android", target_os = "ios"))]
pub const PREVIEW_MAX_EDGE: u32 = 1600;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub const PREVIEW_MAX_EDGE: u32 = 3072;

#[cfg(any(target_os = "android", target_os = "ios"))]
pub const PREVIEW_JPEG_QUALITY: u8 = 86;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub const PREVIEW_JPEG_QUALITY: u8 = 95;

#[cfg(any(target_os = "android", target_os = "ios"))]
const PREVIEW_RESIZE_FILTER: FilterType = FilterType::Triangle;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
const PREVIEW_RESIZE_FILTER: FilterType = FilterType::CatmullRom;

/// Preview cache format version. Bumping this invalidates stale `<cache_dir>/previews/*`
/// entries once on upgrade while leaving `thumbs/`, `drive-sync/`, and user originals untouched.
#[cfg(any(target_os = "android", target_os = "ios"))]
pub const PREVIEW_CACHE_VERSION: &str = "4-mobile";
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub const PREVIEW_CACHE_VERSION: &str = "3";
const PREVIEW_CACHE_VERSION_FILE: &str = ".cache_version";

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

fn write_bytes_atomically_impl(dest: &Path, data: &[u8], sync: bool) -> Result<(), String> {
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
        if sync {
            file.sync_all()
                .map_err(|e| format!("Failed to sync file data: {}", e))?;
        }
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

/// Durable atomic write with `sync_all()` (`fsync`) for user exports, sidecars, and backups.
pub fn write_bytes_atomically(dest: &Path, data: &[u8]) -> Result<(), String> {
    write_bytes_atomically_impl(dest, data, true)
}

/// Fast atomic write (`.part` write + flush + `fs::rename`, NO `sync_all()`) for ephemeral
/// regeneratable cache files (`thumbs/`, `previews/`, `regions/`).
pub(crate) fn write_bytes_atomically_no_sync(path: &Path, bytes: &[u8]) -> Result<(), String> {
    write_bytes_atomically_impl(path, bytes, false)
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

/// Ensures `<cache_dir>/previews/.cache_version` matches `PREVIEW_CACHE_VERSION`.
/// If missing or mismatched (e.g., upgrading from v0.86.2 where stale `.CR3` preview JPEGs
/// may exist), deletes stale `*.jpg` files in `<cache_dir>/previews/` ONLY (never touching
/// `thumbs/`, `drive-sync/`, or user originals) and writes `PREVIEW_CACHE_VERSION`.
/// Returns the number of stale preview JPEGs purged.
pub fn ensure_preview_cache_version(cache_dir: &Path) -> Result<usize, String> {
    let previews_dir = cache_dir.join("previews");
    let version_file = previews_dir.join(PREVIEW_CACHE_VERSION_FILE);

    if let Ok(existing) = fs::read_to_string(&version_file) {
        if existing.trim() == PREVIEW_CACHE_VERSION {
            return Ok(0);
        }
    }

    let mut purged = 0usize;
    if previews_dir.is_dir() {
        if let Ok(entries) = fs::read_dir(&previews_dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                let is_preview_image = path
                    .extension()
                    .and_then(|e| e.to_str())
                    .is_some_and(|e| {
                        e.eq_ignore_ascii_case("jpg") || e.eq_ignore_ascii_case("png")
                    });
                if is_preview_image && entry.metadata().map(|m| m.is_file()).unwrap_or(false) {
                    if fs::remove_file(&path).is_ok() {
                        purged += 1;
                    }
                }
            }
        }
    } else {
        fs::create_dir_all(&previews_dir).map_err(|e| {
            format!(
                "Failed to create preview cache directory '{}': {}",
                previews_dir.display(),
                e
            )
        })?;
    }

    write_bytes_atomically_no_sync(&version_file, PREVIEW_CACHE_VERSION.as_bytes())?;
    Ok(purged)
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
            if path.extension().and_then(|e| e.to_str()) == Some("part")
                || path.file_name().and_then(|n| n.to_str()) == Some(PREVIEW_CACHE_VERSION_FILE)
            {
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
            if path.extension().and_then(|e| e.to_str()) == Some("part")
                || path.file_name().and_then(|n| n.to_str()) == Some(PREVIEW_CACHE_VERSION_FILE)
            {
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

#[inline]
fn sample_rgb8_at(img: &DynamicImage, x: u32, y: u32) -> [u8; 3] {
    match img {
        DynamicImage::ImageRgb8(buf) => buf.get_pixel(x, y).0,
        DynamicImage::ImageRgba8(buf) => {
            let p = buf.get_pixel(x, y).0;
            [p[0], p[1], p[2]]
        }
        DynamicImage::ImageRgb16(buf) => {
            let p = buf.get_pixel(x, y).0;
            [(p[0] >> 8) as u8, (p[1] >> 8) as u8, (p[2] >> 8) as u8]
        }
        DynamicImage::ImageRgba16(buf) => {
            let p = buf.get_pixel(x, y).0;
            [(p[0] >> 8) as u8, (p[1] >> 8) as u8, (p[2] >> 8) as u8]
        }
        DynamicImage::ImageLuma8(buf) => {
            let v = buf.get_pixel(x, y).0[0];
            [v, v, v]
        }
        DynamicImage::ImageLuma16(buf) => {
            let v = (buf.get_pixel(x, y).0[0] >> 8) as u8;
            [v, v, v]
        }
        other => {
            let p = other.get_pixel(x, y).0;
            [p[0], p[1], p[2]]
        }
    }
}

/// Fast strided pixel sanity guard for decoded RAW previews (`<= 64×64` sample grid).
/// Rejects catastrophic RAW decode corruption such as:
/// - "Starry Night" black/white-level blowout (>60% pitch-black `(0,0,0)` AND >10% hard-clipped
///   saturated RGB primary spikes, or >60% `(0,0,0)` + >10% clipped with <5% midtones),
/// - Near-uniform all-black decode failure (>99% pixels `<= 3`),
/// while allowing normal dark/night-sky photography with natural shadows, sky glow, and stars.
pub fn is_decoded_preview_sane(img: &DynamicImage) -> bool {
    let (w, h) = img.dimensions();
    if w == 0 || h == 0 {
        return false;
    }
    let step_x = (w / 64).max(1);
    let step_y = (h / 64).max(1);

    let mut total = 0usize;
    let mut exact_black = 0usize;
    let mut near_black = 0usize;
    let mut saturated_spike = 0usize;
    let mut any_clipped = 0usize;
    let mut midtone = 0usize;

    let mut y = 0u32;
    while y < h {
        let mut x = 0u32;
        while x < w {
            let [r, g, b] = sample_rgb8_at(img, x, y);
            total += 1;
            if r == 0 && g == 0 && b == 0 {
                exact_black += 1;
            }
            if r <= 3 && g <= 3 && b <= 3 {
                near_black += 1;
            }
            let max_c = r.max(g).max(b);
            let min_c = r.min(g).min(b);
            if max_c >= 250 {
                any_clipped += 1;
                if min_c <= 10 {
                    saturated_spike += 1;
                }
            }
            if (10..=244).contains(&max_c) {
                midtone += 1;
            }
            x = x.saturating_add(step_x);
        }
        y = y.saturating_add(step_y);
    }

    if total == 0 {
        return false;
    }

    let inv = 1.0 / total as f64;
    let exact_black_ratio = exact_black as f64 * inv;
    let near_black_ratio = near_black as f64 * inv;
    let saturated_spike_ratio = saturated_spike as f64 * inv;
    let any_clipped_ratio = any_clipped as f64 * inv;
    let midtone_ratio = midtone as f64 * inv;

    if exact_black_ratio > 0.60 && saturated_spike_ratio > 0.10 {
        return false;
    }
    if exact_black_ratio > 0.60 && any_clipped_ratio > 0.10 && midtone_ratio < 0.05 {
        return false;
    }
    if near_black_ratio > 0.99 {
        return false;
    }

    true
}

fn load_embedded_raw_preview(source_path: &Path) -> Option<DynamicImage> {
    if raw::raw_format_for_path(source_path) == Some("cr3") {
        if let Some(embedded) = raw::decode_cr3_preview_image(source_path) {
            if embedded.width().max(embedded.height()) >= MIN_EMBEDDED_PREVIEW_MAX_EDGE {
                return Some(embedded);
            }
        }
    }
    if let Some(embedded) = raw::decode_worldwide_raw_preview_image(source_path) {
        if embedded.width().max(embedded.height()) >= MIN_EMBEDDED_PREVIEW_MAX_EDGE {
            return Some(embedded);
        }
    }
    None
}

/// Shared upright full-resolution source image loader used by both Tier-1 Develop previews
/// (`3072px` Fit view) and Tier-2 native 1:1 full-resolution zoom regions so both share the
/// exact same RAW demosaic + sanity fallback + native HEIF + EXIF orientation pipeline with
/// 0% color, white-balance, or orientation shift.
pub(crate) fn open_fullres_source_image(source_path: &Path) -> Result<DynamicImage, String> {
    // Sprint 1 (v0.81.0) WYSIWYG RAW Develop Preview:
    // Keep fast embedded JPEGs strictly for Grid thumbnails (`open_thumbnail_source_image`),
    // while Develop previews & 1:1 zoom decode RAW files through the EXACT SAME
    // `raw::decode_raw_image` MHC demosaic + fixed color matrix used on Export. Fall back to
    // embedded camera JPEG ONLY if `rawler` returns unsupported/error OR fails the decoded
    // preview sanity guard.
    if raw::is_raw_path(source_path) {
        match raw::decode_raw_image(source_path) {
            Ok(decoded) => {
                if is_decoded_preview_sane(&decoded) {
                    return Ok(decoded);
                }
                if let Some(embedded) = load_embedded_raw_preview(source_path) {
                    if is_decoded_preview_sane(&embedded) {
                        eprintln!(
                            "Warning: RAW preview sanity check failed for '{}'; falling back to embedded camera preview JPEG",
                            source_path.display()
                        );
                        return Ok(embedded);
                    }
                }
                return Ok(decoded);
            }
            Err(err) => {
                if let Some(embedded) = load_embedded_raw_preview(source_path) {
                    return Ok(embedded);
                }
                return Err(err);
            }
        }
    }
    if crate::imaging::heif_native::is_heif_path(source_path) {
        return crate::imaging::heif_native::decode_heif_native(source_path);
    }
    open_dynamic_image(source_path)
}

fn open_preview_source_image(source_path: &Path) -> Result<DynamicImage, String> {
    if crate::imaging::heif_native::is_heif_path(source_path) {
        return crate::imaging::heif_native::decode_heif_thumbnail_native(
            source_path,
            PREVIEW_MAX_EDGE,
        );
    }
    // 2-Speed Mobile RAW Browsing: extract camera-baked embedded `PRVW` / worldwide RAW preview
    // JPEG FIRST (~15 ms, ~12 MB RAM) for instant Tier-1 swiping, falling back to full 14-bit
    // `raw::decode_raw_image` ONLY if no usable embedded preview exists.
    // Tier-2 1:1 zoom (`get_photo_fullres_region`) and Export still call `open_fullres_source_image`
    // directly for full 14-bit native sensor pixels.
    #[cfg(any(target_os = "android", target_os = "ios"))]
    if raw::is_raw_path(source_path) {
        if let Some(embedded) = load_embedded_raw_preview(source_path) {
            return Ok(embedded);
        }
        return open_fullres_source_image(source_path);
    }
    open_fullres_source_image(source_path)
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
    let resolved_cache_path = if write_bytes_atomically_no_sync(&cache_path, &bytes).is_ok() {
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

/// Generates (or loads from disk cache) a high-quality develop preview (max 3072px longest edge,
/// JPEG q95 or PNG if source has alpha), optionally seeding `fullres_cache` on preview cache miss
/// so immediate 1:1 zoom hits RAM without re-demosaicing camera RAWs.
pub fn get_or_generate_preview_with_cache(
    photo: &PhotoRecord,
    cache_dir: &Path,
    include_data_url: bool,
    fullres_cache: Option<&FullResDecodeCache>,
) -> Result<ImageDataResponse, String> {
    let _ = ensure_preview_cache_version(cache_dir);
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

    let resized_owned: DynamicImage;
    let cached_arc;
    let target: &DynamicImage = match fullres_cache {
        Some(cache) if !crate::imaging::heif_native::is_heif_path(source_path) => {
            cached_arc = cache.get_or_decode(source_path)?;
            if cached_arc.width().max(cached_arc.height()) <= PREVIEW_MAX_EDGE {
                cached_arc.as_ref()
            } else {
                resized_owned = cached_arc.resize(
                    PREVIEW_MAX_EDGE,
                    PREVIEW_MAX_EDGE,
                    PREVIEW_RESIZE_FILTER,
                );
                &resized_owned
            }
        }
        _ => {
            let img = open_preview_source_image(source_path)?;
            resized_owned =
                resize_down_only_owned(img, PREVIEW_MAX_EDGE, PREVIEW_RESIZE_FILTER);
            &resized_owned
        }
    };
    let width = target.width();
    let height = target.height();

    if target.color().has_alpha() {
        let bytes = encode_png_bytes(target)?;
        let resolved_cache_path = if write_bytes_atomically_no_sync(&png_path, &bytes).is_ok() {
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
        let bytes = encode_jpeg_bytes(target, PREVIEW_JPEG_QUALITY)?;
        let resolved_cache_path = if write_bytes_atomically_no_sync(&jpg_path, &bytes).is_ok() {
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

/// Generates (or loads from disk cache) a high-quality develop preview (max 3072px longest edge,
/// JPEG q95 or PNG if source has alpha), optionally omitting Base64 `data_url` when
/// `include_data_url == false` and `cache_path` succeeds.
pub fn get_or_generate_preview_with_options(
    photo: &PhotoRecord,
    cache_dir: &Path,
    include_data_url: bool,
) -> Result<ImageDataResponse, String> {
    get_or_generate_preview_with_cache(photo, cache_dir, include_data_url, None)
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

#[cfg(test)]
mod tests {
    use super::*;
    use image::{Rgb, RgbImage};
    use tempfile::TempDir;

    #[test]
    fn test_is_decoded_preview_sane_catches_starry_night_and_allows_night_sky() {
        // 1. Synthetic "Starry Night" corruption: 75% pitch-black (0,0,0) + 25% hard-clipped RGB dots
        let mut starry = RgbImage::from_pixel(64, 64, Rgb([0, 0, 0]));
        for y in 0..64u32 {
            for x in 0..64u32 {
                if (x + y * 3) % 4 == 0 {
                    let color = match (x + y) % 3 {
                        0 => Rgb([255, 0, 0]),
                        1 => Rgb([0, 255, 0]),
                        _ => Rgb([0, 0, 255]),
                    };
                    starry.put_pixel(x, y, color);
                }
            }
        }
        assert!(
            !is_decoded_preview_sane(&DynamicImage::ImageRgb8(starry)),
            "Starry-night black + clipped RGB primary spikes must fail sanity guard"
        );

        // 2. Near-uniform all-black decode failure must fail sanity guard
        let all_black = RgbImage::from_pixel(64, 64, Rgb([0, 0, 0]));
        assert!(
            !is_decoded_preview_sane(&DynamicImage::ImageRgb8(all_black)),
            "All-black decoded preview must fail sanity guard"
        );

        // 3. Normal dark night-sky photo (deep blue-black sky + horizon glow + ~2% white/warm stars)
        let mut night_sky = RgbImage::new(64, 64);
        for y in 0..64u32 {
            for x in 0..64u32 {
                let px = if y >= 50 {
                    Rgb([0, 0, 0]) // dark foreground silhouette
                } else if (x * 17 + y * 31) % 53 == 0 {
                    Rgb([252, 250, 240]) // natural star pinpoint (~1.9% of pixels)
                } else {
                    let glow = ((y as f32 / 50.0) * 18.0) as u8;
                    Rgb([5 + glow / 3, 8 + glow / 2, 16 + glow])
                };
                night_sky.put_pixel(x, y, px);
            }
        }
        assert!(
            is_decoded_preview_sane(&DynamicImage::ImageRgb8(night_sky)),
            "Normal dark night-sky photograph must pass sanity guard"
        );

        // 4. High-contrast silhouette photo (>65% pure black shadows + 2% white stars + 33% dim midtones)
        let mut dark_silhouette = RgbImage::from_pixel(64, 64, Rgb([0, 0, 0]));
        for y in 0..64u32 {
            for x in 0..64u32 {
                if y < 20 {
                    dark_silhouette.put_pixel(x, y, Rgb([28, 34, 48]));
                } else if (x * 13 + y * 29) % 71 == 0 {
                    dark_silhouette.put_pixel(x, y, Rgb([255, 255, 255]));
                }
            }
        }
        assert!(
            is_decoded_preview_sane(&DynamicImage::ImageRgb8(dark_silhouette)),
            "Dark silhouette photo with natural stars must pass sanity guard"
        );
    }

    #[test]
    fn test_ensure_preview_cache_version_purges_stale_once_and_preserves_v2_and_other_dirs() {
        let tmp = TempDir::new().unwrap();
        let cache_dir = tmp.path();
        let previews_dir = cache_dir.join("previews");
        let thumbs_dir = cache_dir.join("thumbs");
        let drive_dir = cache_dir.join("drive-sync");
        fs::create_dir_all(&previews_dir).unwrap();
        fs::create_dir_all(&thumbs_dir).unwrap();
        fs::create_dir_all(&drive_dir).unwrap();

        // Populate unversioned (v1) stale preview JPEGs + unrelated dirs that must NEVER be touched
        let stale_a = previews_dir.join("photo-a.jpg");
        let stale_b = previews_dir.join("photo-b.jpg");
        let thumb_a = thumbs_dir.join("photo-a.jpg");
        let drive_file = drive_dir.join("synced.cr3");
        fs::write(&stale_a, b"stale-v1-a").unwrap();
        fs::write(&stale_b, b"stale-v1-b").unwrap();
        fs::write(&thumb_a, b"thumb-ok").unwrap();
        fs::write(&drive_file, b"drive-ok").unwrap();

        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        {
            assert_eq!(PREVIEW_CACHE_VERSION, "3");
            assert_eq!(PREVIEW_MAX_EDGE, 3072);
            assert_eq!(PREVIEW_JPEG_QUALITY, 95);
        }
        #[cfg(any(target_os = "android", target_os = "ios"))]
        {
            assert_eq!(PREVIEW_CACHE_VERSION, "4-mobile");
            assert_eq!(PREVIEW_MAX_EDGE, 1600);
            assert_eq!(PREVIEW_JPEG_QUALITY, 86);
        }

        // First call purges stale unversioned preview JPEGs and writes version "3"
        let purged = ensure_preview_cache_version(cache_dir).expect("version migration");
        assert_eq!(purged, 2);
        assert!(!stale_a.exists());
        assert!(!stale_b.exists());
        assert!(thumb_a.exists(), "thumbs/ must never be touched");
        assert!(drive_file.exists(), "drive-sync/ must never be touched");
        assert_eq!(
            fs::read_to_string(previews_dir.join(PREVIEW_CACHE_VERSION_FILE))
                .unwrap()
                .trim(),
            PREVIEW_CACHE_VERSION
        );

        // Write a fresh v3 preview JPEG; subsequent calls must preserve it cleanly
        let fresh_v3 = previews_dir.join("photo-fresh.jpg");
        fs::write(&fresh_v3, b"fresh-v3-preview").unwrap();
        let purged_again = ensure_preview_cache_version(cache_dir).expect("idempotent check");
        assert_eq!(purged_again, 0);
        assert!(
            fresh_v3.exists(),
            "v3 preview cache file must be preserved on subsequent calls"
        );

        // Explicit v2 version file (stale 2048px previews) triggers clean purge once on v3 upgrade
        let stale_v2_png = previews_dir.join("photo-alpha.png");
        fs::write(&stale_v2_png, b"stale-v2-png").unwrap();
        fs::write(previews_dir.join(PREVIEW_CACHE_VERSION_FILE), "2").unwrap();
        let purged_v2 = ensure_preview_cache_version(cache_dir).expect("v2 -> v3 purge");
        assert_eq!(purged_v2, 2);
        assert!(!fresh_v3.exists());
        assert!(!stale_v2_png.exists());
        assert!(thumb_a.exists());
        assert!(drive_file.exists());
        assert_eq!(
            fs::read_to_string(previews_dir.join(PREVIEW_CACHE_VERSION_FILE))
                .unwrap()
                .trim(),
            PREVIEW_CACHE_VERSION
        );
    }

    #[test]
    fn test_write_bytes_atomically_no_sync_creates_overwrites_and_cleans_part_files() {
        let tmp = TempDir::new().unwrap();
        let target = tmp.path().join("nested").join("cache_entry.jpg");

        write_bytes_atomically_no_sync(&target, b"first-payload").expect("initial no-sync write");
        assert_eq!(fs::read(&target).unwrap(), b"first-payload");

        write_bytes_atomically_no_sync(&target, b"updated-payload")
            .expect("overwrite no-sync write");
        assert_eq!(fs::read(&target).unwrap(), b"updated-payload");

        let leftover_parts: Vec<_> = fs::read_dir(target.parent().unwrap())
            .unwrap()
            .flatten()
            .filter(|e| e.path().extension().and_then(|s| s.to_str()) == Some("part"))
            .collect();
        assert!(
            leftover_parts.is_empty(),
            "no .part temporary files should remain after atomic rename"
        );
    }

    #[test]
    fn test_load_embedded_raw_preview_extracts_cr3_prvw_jpeg() {
        let tmp = TempDir::new().unwrap();
        let cr3_path = tmp.path().join("fast_browse.cr3");

        let prvw_img = DynamicImage::ImageRgb8(RgbImage::from_pixel(320, 200, Rgb([42, 120, 210])));
        let prvw_jpeg = encode_jpeg_bytes(&prvw_img, 86).expect("encode PRVW JPEG");
        let thmb_img = DynamicImage::ImageRgb8(RgbImage::from_pixel(160, 120, Rgb([10, 20, 30])));
        let thmb_jpeg = encode_jpeg_bytes(&thmb_img, 80).expect("encode THMB JPEG");
        let cr3_bytes = cr3::build_synthetic_cr3_fixture(true, &prvw_jpeg, &thmb_jpeg, 6000, 4000);
        fs::write(&cr3_path, &cr3_bytes).unwrap();

        let extracted = load_embedded_raw_preview(&cr3_path)
            .expect("embedded CR3 PRVW JPEG must be extracted without full demosaic");
        assert_eq!(extracted.dimensions(), (320, 200));
    }
}
