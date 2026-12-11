//! Bounded in-memory full-resolution decode cache & native-pixel region cropper (`v0.87.0`).
//!
//! Enables true 1:1 native sensor-pixel zoom on Android (1-slot bounded RAM budget) and Desktop
//! (2-slot bounded RAM budget) without ever exceeding WebView texture limits or re-demosaicing
//! camera RAWs on every pan/zoom gesture.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine;
use image::codecs::png::{CompressionType, FilterType as PngFilterType, PngEncoder};
use image::imageops::FilterType;
use image::DynamicImage;

use crate::imaging::cache::{open_fullres_source_image, write_bytes_atomically_no_sync};
use crate::imaging::normalize_path;
use crate::models::FullResRegionResponse;

#[cfg(any(target_os = "android", target_os = "ios"))]
pub const DEFAULT_FULLRES_CACHE_CAPACITY: usize = 1;

#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub const DEFAULT_FULLRES_CACHE_CAPACITY: usize = 2;

pub const FULLRES_REGIONS_SUBDIR: &str = "regions";
pub const FULLRES_REGION_RING_MAX_FILES: usize = 4;
pub const FULLRES_REGION_MIN_EDGE: u32 = 64;
pub const FULLRES_REGION_MAX_EDGE: u32 = 4096;

/// Composite identity key for a decoded full-resolution master image.
/// Virtual copies share the same canonical file path, while external edits automatically
/// invalidate stale entries via `(file_size, mtime_ms)`.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct FullResCacheKey {
    pub canonical_path: PathBuf,
    pub file_size: u64,
    pub mtime_ms: u128,
}

impl FullResCacheKey {
    pub fn from_path(source_path: &Path) -> Result<Self, String> {
        let meta = fs::metadata(source_path).map_err(|e| {
            format!(
                "Failed to read source image metadata '{}': {}",
                source_path.display(),
                e
            )
        })?;
        let file_size = meta.len();
        let mtime_ms = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis())
            .unwrap_or(0);
        let canonical_path = PathBuf::from(normalize_path(source_path));
        Ok(Self {
            canonical_path,
            file_size,
            mtime_ms,
        })
    }
}

struct CacheEntry {
    key: FullResCacheKey,
    image: Arc<DynamicImage>,
}

/// Bounded LRU cache of full-resolution upright `Rgb8`/`Rgba8` master images with per-path
/// in-flight decode coalescing and a rolling 4-file lossless PNG region output buffer.
pub struct FullResDecodeCache {
    capacity: usize,
    /// Ordered oldest (front, index 0) -> most-recently-used (back).
    entries: Mutex<Vec<CacheEntry>>,
    /// Per-canonical-path mutexes coalescing concurrent decodes of the same photo.
    in_flight: Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>,
    /// Total number of full-resolution source decodes performed (for diagnostics & tests).
    decode_count: AtomicUsize,
    /// Monotonic sequence ID for `<cache_dir>/regions/r_<seq>.png` cache-busting filenames.
    region_seq: AtomicU64,
    /// Serializes rolling ring-buffer pruning in `<cache_dir>/regions/`.
    region_dir_lock: Mutex<()>,
}

impl Default for FullResDecodeCache {
    fn default() -> Self {
        Self::new()
    }
}

impl FullResDecodeCache {
    pub fn new() -> Self {
        Self::with_capacity(DEFAULT_FULLRES_CACHE_CAPACITY)
    }

    pub fn with_capacity(capacity: usize) -> Self {
        Self {
            capacity,
            entries: Mutex::new(Vec::with_capacity(capacity)),
            in_flight: Mutex::new(HashMap::new()),
            decode_count: AtomicUsize::new(0),
            region_seq: AtomicU64::new(0),
            region_dir_lock: Mutex::new(()),
        }
    }

    pub fn capacity(&self) -> usize {
        self.capacity
    }

    pub fn len(&self) -> usize {
        self.entries.lock().unwrap_or_else(|e| e.into_inner()).len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    pub fn decode_count(&self) -> usize {
        self.decode_count.load(Ordering::Relaxed)
    }

    /// Immediately releases all cached full-resolution images to reclaim RAM on demand.
    pub fn evict_all(&self) {
        let mut entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        entries.clear();
    }

    fn lookup_and_touch(&self, key: &FullResCacheKey) -> Option<Arc<DynamicImage>> {
        let mut entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        let pos = entries.iter().position(|e| &e.key == key)?;
        let last = entries.len().saturating_sub(1);
        if pos != last {
            let item = entries.remove(pos);
            entries.push(item);
        }
        entries.last().map(|e| Arc::clone(&e.image))
    }

    fn insert(&self, key: FullResCacheKey, image: Arc<DynamicImage>) {
        if self.capacity == 0 {
            return;
        }
        let mut entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        // Remove any previous version of the same file path (e.g., stale mtime/size)
        entries.retain(|e| e.key.canonical_path != key.canonical_path);
        while entries.len() >= self.capacity {
            entries.remove(0);
        }
        entries.push(CacheEntry { key, image });
    }

    /// Returns the cached upright full-resolution `Arc<DynamicImage>` (`Rgb8` or `Rgba8`),
    /// decoding from disk on miss with per-path in-flight coalescing so concurrent requests
    /// for the same photo never decode it twice in parallel.
    pub fn get_or_decode(&self, source_path: &Path) -> Result<Arc<DynamicImage>, String> {
        let key = FullResCacheKey::from_path(source_path)?;
        if let Some(hit) = self.lookup_and_touch(&key) {
            return Ok(hit);
        }

        let path_lock = {
            let mut map = self.in_flight.lock().unwrap_or_else(|e| e.into_inner());
            Arc::clone(
                map.entry(key.canonical_path.clone())
                    .or_insert_with(|| Arc::new(Mutex::new(()))),
            )
        };

        let result = {
            let _decode_guard = path_lock.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(hit) = self.lookup_and_touch(&key) {
                Ok(hit)
            } else {
                match open_fullres_source_image(source_path) {
                    Ok(decoded) => {
                        let normalized = normalize_fullres_image(decoded);
                        self.decode_count.fetch_add(1, Ordering::Relaxed);
                        self.insert(key.clone(), Arc::clone(&normalized));
                        Ok(normalized)
                    }
                    Err(err) => Err(err),
                }
            }
        };

        // Release our local Arc before checking whether the in-flight map entry is unshared.
        drop(path_lock);
        if let Ok(mut map) = self.in_flight.lock() {
            if map
                .get(&key.canonical_path)
                .is_some_and(|arc| Arc::strong_count(arc) == 1)
            {
                map.remove(&key.canonical_path);
            }
        }

        result
    }

    /// Crops a normalized viewport region from the cached full-resolution upright master,
    /// preserving native 1:1 sensor pixels whenever `crop_w.max(crop_h) <= target_max_edge`
    /// and encoding as mathematically lossless Fast-PNG into a rolling 4-file ring buffer.
    #[allow(clippy::too_many_arguments)]
    pub fn render_fullres_region(
        &self,
        cache_dir: &Path,
        photo_id: &str,
        source_path: &Path,
        norm_x: f64,
        norm_y: f64,
        norm_w: f64,
        norm_h: f64,
        target_max_edge: u32,
    ) -> Result<FullResRegionResponse, String> {
        // Decode/lookup releases per-path decode lock BEFORE cropping & PNG encoding.
        let full_img = self.get_or_decode(source_path)?;
        let full_width = full_img.width();
        let full_height = full_img.height();
        if full_width == 0 || full_height == 0 {
            return Err(format!(
                "Decoded full-resolution image '{}' has zero dimensions",
                source_path.display()
            ));
        }

        let raw_x = if norm_x.is_finite() { norm_x } else { 0.0 };
        let raw_y = if norm_y.is_finite() { norm_y } else { 0.0 };
        let raw_w = if norm_w.is_finite() {
            norm_w.max(0.0)
        } else {
            1.0
        };
        let raw_h = if norm_h.is_finite() {
            norm_h.max(0.0)
        } else {
            1.0
        };

        let crop_x = ((raw_x.clamp(0.0, 1.0) * full_width as f64).floor() as u32)
            .min(full_width.saturating_sub(1));
        let crop_y = ((raw_y.clamp(0.0, 1.0) * full_height as f64).floor() as u32)
            .min(full_height.saturating_sub(1));
        let crop_x2 = (((raw_x + raw_w).clamp(0.0, 1.0) * full_width as f64).ceil() as u32)
            .clamp(crop_x + 1, full_width);
        let crop_y2 = (((raw_y + raw_h).clamp(0.0, 1.0) * full_height as f64).ceil() as u32)
            .clamp(crop_y + 1, full_height);
        let crop_w = crop_x2 - crop_x;
        let crop_h = crop_y2 - crop_y;

        let cropped = full_img.crop_imm(crop_x, crop_y, crop_w, crop_h);
        let preserve_alpha = full_img.color().has_alpha();
        let clamped_target = target_max_edge.clamp(FULLRES_REGION_MIN_EDGE, FULLRES_REGION_MAX_EDGE);

        // ZERO downscaling at >= 1:1 zoom: keep cropped pixels 100% untouched.
        let output_img = if crop_w.max(crop_h) <= clamped_target {
            cropped
        } else {
            cropped.resize(clamped_target, clamped_target, FilterType::CatmullRom)
        };
        let region_width = output_img.width();
        let region_height = output_img.height();

        let png_bytes = encode_fast_png_bytes(&output_img, preserve_alpha)?;

        let seq = self.region_seq.fetch_add(1, Ordering::Relaxed) + 1;
        let regions_dir = cache_dir.join(FULLRES_REGIONS_SUBDIR);
        let dest_path = regions_dir.join(format!("r_{}.png", seq));

        let (cache_path, data_url) = if write_bytes_atomically_no_sync(&dest_path, &png_bytes).is_ok() {
            let _guard = self.region_dir_lock.lock().unwrap_or_else(|e| e.into_inner());
            prune_region_ring_buffer(&regions_dir, &dest_path, FULLRES_REGION_RING_MAX_FILES);
            (Some(normalize_path(&dest_path)), String::new())
        } else {
            let b64 = BASE64_STANDARD.encode(&png_bytes);
            (None, format!("data:image/png;base64,{}", b64))
        };

        Ok(FullResRegionResponse {
            photo_id: photo_id.to_string(),
            cache_path,
            data_url,
            mime_type: "image/png".to_string(),
            region_width,
            region_height,
            crop_x,
            crop_y,
            crop_w,
            crop_h,
            full_width,
            full_height,
        })
    }
}

/// Normalizes a decoded image into 8-bit `Rgb8` (or `Rgba8` when alpha is present) to keep
/// mobile/desktop full-resolution cache memory tightly bounded (`~72 MB` for 24 MP).
fn normalize_fullres_image(img: DynamicImage) -> Arc<DynamicImage> {
    let normalized = match img {
        DynamicImage::ImageRgb8(_) | DynamicImage::ImageRgba8(_) => img,
        other if other.color().has_alpha() => DynamicImage::ImageRgba8(other.to_rgba8()),
        other => DynamicImage::ImageRgb8(other.to_rgb8()),
    };
    Arc::new(normalized)
}

fn encode_fast_png_bytes(img: &DynamicImage, preserve_alpha: bool) -> Result<Vec<u8>, String> {
    let mut buf = Vec::new();
    let encoder =
        PngEncoder::new_with_quality(&mut buf, CompressionType::Fast, PngFilterType::NoFilter);
    if preserve_alpha {
        match img {
            DynamicImage::ImageRgba8(rgba) => rgba
                .write_with_encoder(encoder)
                .map_err(|e| format!("Failed to encode lossless RGBA PNG region: {}", e))?,
            other => other
                .to_rgba8()
                .write_with_encoder(encoder)
                .map_err(|e| format!("Failed to encode lossless RGBA PNG region: {}", e))?,
        }
    } else {
        match img {
            DynamicImage::ImageRgb8(rgb) => rgb
                .write_with_encoder(encoder)
                .map_err(|e| format!("Failed to encode lossless RGB PNG region: {}", e))?,
            other => other
                .to_rgb8()
                .write_with_encoder(encoder)
                .map_err(|e| format!("Failed to encode lossless RGB PNG region: {}", e))?,
        }
    }
    Ok(buf)
}

fn parse_region_seq(path: &Path) -> u64 {
    let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
        return 0;
    };
    stem.strip_prefix("r_")
        .and_then(|num| num.parse::<u64>().ok())
        .unwrap_or(0)
}

fn prune_region_ring_buffer(regions_dir: &Path, keep_path: &Path, max_files: usize) {
    let Ok(read_dir) = fs::read_dir(regions_dir) else {
        return;
    };
    let mut files: Vec<(u64, SystemTime, PathBuf)> = Vec::new();
    for entry in read_dir.flatten() {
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
        let seq = parse_region_seq(&path);
        let mtime = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
        files.push((seq, mtime, path));
    }

    if files.len() <= max_files {
        return;
    }

    // Oldest sequence / modification time first.
    files.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)).then_with(|| a.2.cmp(&b.2)));
    let mut remaining = files.len();
    for (_, _, path) in files {
        if remaining <= max_files {
            break;
        }
        if path == keep_path {
            continue;
        }
        if fs::remove_file(&path).is_ok() {
            remaining -= 1;
        }
    }
}

/// Removes stale region PNG/temp files from `<cache_dir>/regions/` at app startup.
/// Never touches `thumbs/`, `previews/`, `drive-sync/`, or user originals.
pub fn cleanup_stale_region_files(cache_dir: &Path) -> Result<usize, String> {
    let regions_dir = cache_dir.join(FULLRES_REGIONS_SUBDIR);
    if !regions_dir.is_dir() {
        return Ok(0);
    }
    let mut removed = 0usize;
    let read_dir = fs::read_dir(&regions_dir).map_err(|e| {
        format!(
            "Failed to read regions cache directory '{}': {}",
            regions_dir.display(),
            e
        )
    })?;
    for entry in read_dir.flatten() {
        let path = entry.path();
        if entry.metadata().map(|m| m.is_file()).unwrap_or(false) && fs::remove_file(&path).is_ok()
        {
            removed += 1;
        }
    }
    Ok(removed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::OpenOptions;
    use std::sync::Barrier;
    use std::thread;
    use std::time::Duration;

    use image::{Rgb, RgbImage};
    use tempfile::TempDir;

    use crate::imaging::cache::get_or_generate_preview_with_cache;
    use crate::models::{ColorLabel, EditSettings, ExifData, Flag, PhotoRecord};

    fn write_test_png(path: &Path, img: &RgbImage) {
        let mut buf = Vec::new();
        let encoder =
            PngEncoder::new_with_quality(&mut buf, CompressionType::Fast, PngFilterType::Sub);
        img.write_with_encoder(encoder)
            .expect("encode test fixture PNG");
        fs::write(path, buf).expect("write test fixture PNG");
    }

    #[test]
    fn test_fullres_region_1px_nyquist_checkerboard_and_hairline_lossless_mtf() {
        let tmp = TempDir::new().unwrap();
        let cache_dir = tmp.path().join("cache");
        let src_path = tmp.path().join("mtf_4096x3072.png");

        // Synthesize a 4096×3072 image with mid-gray background, a 1-pixel Nyquist
        // checkerboard (255 vs 0) and a 1-pixel white/red hairline centered at (2000, 1500).
        let (full_w, full_h) = (4096u32, 3072u32);
        let mut src = RgbImage::from_pixel(full_w, full_h, Rgb([96, 112, 128]));

        // 1px Nyquist checkerboard across [2000..2064, 1500..1564]
        for y in 1500..1564u32 {
            for x in 2000..2064u32 {
                let v = if (x + y) % 2 == 0 { 255 } else { 0 };
                src.put_pixel(x, y, Rgb([v, v, v]));
            }
        }
        // 1px vertical & horizontal hairlines at x=2100 and y=1600
        for y in 1500..1700u32 {
            src.put_pixel(2100, y, Rgb([255, 0, 255]));
        }
        for x in 2000..2200u32 {
            src.put_pixel(x, 1600, Rgb([0, 255, 255]));
        }

        write_test_png(&src_path, &src);

        let cache = FullResDecodeCache::with_capacity(1);
        let crop_x_expect = 1950u32;
        let crop_y_expect = 1450u32;
        let crop_w_expect = 512u32;
        let crop_h_expect = 512u32;

        let norm_x = crop_x_expect as f64 / full_w as f64;
        let norm_y = crop_y_expect as f64 / full_h as f64;
        let norm_w = crop_w_expect as f64 / full_w as f64;
        let norm_h = crop_h_expect as f64 / full_h as f64;

        let resp = cache
            .render_fullres_region(
                &cache_dir,
                "photo-mtf",
                &src_path,
                norm_x,
                norm_y,
                norm_w,
                norm_h,
                1024,
            )
            .expect("render_fullres_region must succeed");

        assert_eq!(resp.photo_id, "photo-mtf");
        assert_eq!(resp.mime_type, "image/png");
        assert!(resp.data_url.is_empty(), "disk write succeeds -> empty data_url");
        assert_eq!(resp.full_width, full_w);
        assert_eq!(resp.full_height, full_h);
        assert_eq!(resp.crop_x, crop_x_expect);
        assert_eq!(resp.crop_y, crop_y_expect);
        assert_eq!(resp.crop_w, crop_w_expect);
        assert_eq!(resp.crop_h, crop_h_expect);
        // Zero downscaling because 512 <= 1024
        assert_eq!(resp.region_width, crop_w_expect);
        assert_eq!(resp.region_height, crop_h_expect);

        let png_path = resp.cache_path.as_deref().expect("cache_path populated");
        let decoded = image::open(png_path)
            .expect("decode lossless PNG region")
            .to_rgb8();
        assert_eq!(decoded.dimensions(), (crop_w_expect, crop_h_expect));

        // Verify 100% mathematically lossless native pixel fidelity (max_diff == 0)
        let mut max_diff = 0u8;
        for y in 0..crop_h_expect {
            for x in 0..crop_w_expect {
                let expected = src.get_pixel(crop_x_expect + x, crop_y_expect + y).0;
                let actual = decoded.get_pixel(x, y).0;
                for c in 0..3 {
                    max_diff = max_diff.max(expected[c].abs_diff(actual[c]));
                }
            }
        }
        assert_eq!(
            max_diff, 0,
            "1:1 full-res zoom region MUST preserve exact 0-diff native sensor pixels"
        );

        // Spot-check exact 255 vs 0 Nyquist contrast at (2000, 1500) and (2001, 1500)
        let p0 = decoded.get_pixel(2000 - crop_x_expect, 1500 - crop_y_expect).0;
        let p1 = decoded.get_pixel(2001 - crop_x_expect, 1500 - crop_y_expect).0;
        assert_eq!(p0, [255, 255, 255]);
        assert_eq!(p1, [0, 0, 0]);
        // Spot-check 1px hairline exact pixels
        assert_eq!(
            decoded.get_pixel(2100 - crop_x_expect, 1520 - crop_y_expect).0,
            [255, 0, 255]
        );
        assert_eq!(
            decoded.get_pixel(2050 - crop_x_expect, 1600 - crop_y_expect).0,
            [0, 255, 255]
        );

        // Also verify clean downscaling when crop_w > target_max_edge
        let downscaled = cache
            .render_fullres_region(&cache_dir, "photo-mtf", &src_path, 0.0, 0.0, 1.0, 1.0, 512)
            .expect("downscaled region must succeed");
        assert_eq!(downscaled.crop_w, full_w);
        assert_eq!(downscaled.crop_h, full_h);
        assert_eq!(downscaled.region_width, 512);
        assert_eq!(downscaled.region_height, 384);
        assert_eq!(cache.decode_count(), 1, "still reusing cached master");
    }

    #[test]
    fn test_fullres_cache_1_slot_lru_eviction_hits_and_mtime_invalidation() {
        let tmp = TempDir::new().unwrap();
        let cache_dir = tmp.path().join("cache");
        let photo_a = tmp.path().join("photo_a.png");
        let photo_b = tmp.path().join("photo_b.png");

        write_test_png(&photo_a, &RgbImage::from_pixel(640, 480, Rgb([40, 80, 120])));
        write_test_png(&photo_b, &RgbImage::from_pixel(640, 480, Rgb([200, 100, 50])));

        // Mobile 1-slot capacity
        let cache = FullResDecodeCache::with_capacity(1);
        assert_eq!(cache.capacity(), 1);
        assert_eq!(cache.decode_count(), 0);

        // 3 different pan crops on photo A -> single decode!
        for (nx, ny) in [(0.0, 0.0), (0.25, 0.25), (0.5, 0.5)] {
            cache
                .render_fullres_region(&cache_dir, "a", &photo_a, nx, ny, 0.4, 0.4, 512)
                .unwrap();
        }
        assert_eq!(
            cache.decode_count(),
            1,
            "3 pan crops of same photo must reuse cached full-res image"
        );
        assert_eq!(cache.len(), 1);

        // Switch to photo B -> increments decode_count to 2 and evicts photo A
        cache
            .render_fullres_region(&cache_dir, "b", &photo_b, 0.1, 0.1, 0.5, 0.5, 512)
            .unwrap();
        assert_eq!(cache.decode_count(), 2);
        assert_eq!(cache.len(), 1);

        // Second crop on photo B hits cache (still 2)
        cache
            .render_fullres_region(&cache_dir, "b", &photo_b, 0.3, 0.3, 0.5, 0.5, 512)
            .unwrap();
        assert_eq!(cache.decode_count(), 2);

        // Modify photo B's mtime -> auto-invalidates cache key and re-decodes (count -> 3)
        let future_mtime = SystemTime::now() + Duration::from_secs(10);
        OpenOptions::new()
            .write(true)
            .open(&photo_b)
            .unwrap()
            .set_modified(future_mtime)
            .unwrap();
        cache
            .render_fullres_region(&cache_dir, "b", &photo_b, 0.1, 0.1, 0.5, 0.5, 512)
            .unwrap();
        assert_eq!(
            cache.decode_count(),
            3,
            "mtime change must invalidate cached full-res entry"
        );

        // Switching back to evicted photo A must re-decode (count -> 4)
        cache
            .render_fullres_region(&cache_dir, "a", &photo_a, 0.0, 0.0, 0.5, 0.5, 512)
            .unwrap();
        assert_eq!(cache.decode_count(), 4);

        // Explicit evict_all empties cache
        cache.evict_all();
        assert!(cache.is_empty());
    }

    #[test]
    fn test_fullres_region_ring_buffer_caps_at_4_files_and_startup_cleanup() {
        let tmp = TempDir::new().unwrap();
        let cache_dir = tmp.path().join("cache");
        let src_path = tmp.path().join("ring_test.png");
        write_test_png(&src_path, &RgbImage::from_pixel(512, 512, Rgb([10, 20, 30])));

        let cache = FullResDecodeCache::with_capacity(1);
        let mut paths = Vec::new();
        for i in 0..8 {
            let offset = (i as f64) * 0.05;
            let resp = cache
                .render_fullres_region(&cache_dir, "ring", &src_path, offset, offset, 0.3, 0.3, 512)
                .unwrap();
            let p = resp.cache_path.expect("cache_path populated");
            assert!(Path::new(&p).is_file());
            paths.push(p);
        }

        let regions_dir = cache_dir.join(FULLRES_REGIONS_SUBDIR);
        let remaining: Vec<PathBuf> = fs::read_dir(&regions_dir)
            .unwrap()
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.is_file())
            .collect();
        assert!(
            remaining.len() <= FULLRES_REGION_RING_MAX_FILES,
            "regions/ ring buffer must stay <= {}, found {}",
            FULLRES_REGION_RING_MAX_FILES,
            remaining.len()
        );
        assert_eq!(remaining.len(), 4);

        // Oldest 4 files (r_1..r_4) evicted; newest 4 files (r_5..r_8) retained
        for old_path in &paths[0..4] {
            assert!(!Path::new(old_path).exists(), "oldest region {} must be pruned", old_path);
        }
        for fresh_path in &paths[4..8] {
            assert!(Path::new(fresh_path).exists(), "recent region {} must remain", fresh_path);
        }

        // Startup cleanup purges stale regions/ without touching thumbs/ or previews/
        let thumbs_file = cache_dir.join("thumbs").join("keep.jpg");
        fs::create_dir_all(thumbs_file.parent().unwrap()).unwrap();
        fs::write(&thumbs_file, b"keep-thumb").unwrap();

        let removed = cleanup_stale_region_files(&cache_dir).unwrap();
        assert_eq!(removed, 4);
        assert!(thumbs_file.exists());
    }

    #[test]
    fn test_fullres_in_flight_coalescing_and_preview_seeding() {
        let tmp = TempDir::new().unwrap();
        let cache_dir = tmp.path().join("cache");
        let src_path = tmp.path().join("coalesce.png");
        write_test_png(&src_path, &RgbImage::from_pixel(1024, 768, Rgb([77, 88, 99])));

        // 1. Concurrent requests for the same path coalesce into 1 decode
        let cache = Arc::new(FullResDecodeCache::with_capacity(2));
        let barrier = Arc::new(Barrier::new(4));
        let mut handles = Vec::new();
        for _ in 0..4 {
            let c = Arc::clone(&cache);
            let b = Arc::clone(&barrier);
            let p = src_path.clone();
            handles.push(thread::spawn(move || {
                b.wait();
                c.get_or_decode(&p).unwrap()
            }));
        }
        for h in handles {
            let img = h.join().unwrap();
            assert_eq!((img.width(), img.height()), (1024, 768));
        }
        assert_eq!(
            cache.decode_count(),
            1,
            "4 concurrent decodes of same path must coalesce into 1 decode"
        );

        // 2. Preview cache miss seeds FullResDecodeCache so immediate zoom does 0 re-decodes
        let seeded_cache = FullResDecodeCache::with_capacity(1);
        let photo = PhotoRecord {
            id: "seed-test".to_string(),
            file_path: src_path.to_string_lossy().to_string(),
            file_name: "coalesce.png".to_string(),
            folder_path: tmp.path().to_string_lossy().to_string(),
            width: 1024,
            height: 768,
            file_size: fs::metadata(&src_path).unwrap().len(),
            format: "png".to_string(),
            captured_at: None,
            imported_at: "2026-01-01T00:00:00Z".to_string(),
            rating: 0,
            flag: Flag::None,
            color_label: ColorLabel::None,
            exif: ExifData::default(),
            edits: EditSettings::default(),
            is_virtual_copy: false,
            parent_photo_id: None,
            copy_name: None,
            keywords: Vec::new(),
            iptc: None,
            stack_id: None,
            stack_order: 0,
            source_uid: None,
            content_hash: None,
            remote_folder_name: None,
            paired_source_uids_json: None,
        };
        let _preview = get_or_generate_preview_with_cache(&photo, &cache_dir, false, Some(&seeded_cache))
            .expect("preview generation must succeed");
        assert_eq!(seeded_cache.decode_count(), 1);
        assert_eq!(seeded_cache.len(), 1);

        let _region = seeded_cache
            .render_fullres_region(&cache_dir, &photo.id, &src_path, 0.25, 0.25, 0.5, 0.5, 1024)
            .expect("immediate region zoom must hit seeded cache");
        assert_eq!(
            seeded_cache.decode_count(),
            1,
            "immediate zoom after preview generation must NOT re-decode source"
        );
    }
}
