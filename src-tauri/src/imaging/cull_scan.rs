//! Cached Duplicate/Burst Scanner & Serialized Post-Import Background Pre-Hasher (`v0.62.0`).
//!
//! Uses SQLite `photo_analysis_cache` (v8 schema) to make repeated duplicate scans instantaneous
//! (~5–20 ms), uses a single serialized background worker with lightweight `CatalogDb::open_worker`
//! (never running startup quarantine on transient locks), and exposes atomic live `X / Y` progress
//! for BOTH background post-import caching AND manual catalog duplicate scans.

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use image::DynamicImage;
use rayon::prelude::*;
use serde::{Deserialize, Serialize};

use crate::imaging::cache::{is_cache_entry_fresh, thumbnail_cache_path};
use crate::imaging::open_dynamic_image;
use crate::imaging::perceptual_hash::{compute_dhash_image, DEFAULT_MAX_HAMMING};
use crate::imaging::rotation_hash::{
    cluster_rotation_fingerprints, compute_rotation_fingerprint_image, encode_cached_dhash_v3,
    parse_capture_timestamp_ms, RotationBankFingerprint,
};
use crate::models::catalog_tools::DuplicatePhotoAssessment;
use crate::models::{CatalogScanReport, DuplicateGroupKind, PhotoRecord};

type ScannedFingerprintRow = (usize, bool, Option<(u64, RotationBankFingerprint, i64, i64, bool)>);
type AssessedPhotoRow = (String, DuplicatePhotoAssessment, Option<(i64, i64)>);

#[derive(Debug, Clone, Default)]
struct CacheProgressState {
    active: bool,
    completed: usize,
    total: usize,
    label: String,
}

#[derive(Debug, Default)]
struct BgWorkerQueue {
    running: bool,
    jobs: VecDeque<(u64, PathBuf, PathBuf, Vec<PhotoRecord>)>,
}

static BG_PROGRESS: OnceLock<Mutex<CacheProgressState>> = OnceLock::new();
static BG_QUEUE: OnceLock<Mutex<BgWorkerQueue>> = OnceLock::new();
static BG_SHUTDOWN: AtomicBool = AtomicBool::new(false);
static BG_CANCEL_GEN: AtomicU64 = AtomicU64::new(0);

fn progress_lock() -> &'static Mutex<CacheProgressState> {
    BG_PROGRESS.get_or_init(|| Mutex::new(CacheProgressState::default()))
}

fn queue_lock() -> &'static Mutex<BgWorkerQueue> {
    BG_QUEUE.get_or_init(|| Mutex::new(BgWorkerQueue::default()))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackgroundCacheStatus {
    pub active: bool,
    pub completed: usize,
    pub total: usize,
    pub label: String,
}

/// Signals the background pre-hash worker to stop permanently during application shutdown.
pub fn cancel_background_cache_worker() {
    BG_SHUTDOWN.store(true, Ordering::Release);
    BG_CANCEL_GEN.fetch_add(1, Ordering::AcqRel);
}

/// Aborts any currently queued or in-flight background pre-hash jobs (e.g. before moving
/// files to OS Trash so Windows file handles are released) WITHOUT disabling future imports.
pub fn abort_active_background_cache_jobs() {
    BG_CANCEL_GEN.fetch_add(1, Ordering::AcqRel);
    if let Ok(mut q) = queue_lock().lock() {
        q.jobs.clear();
    }
}

fn is_job_aborted(job_gen: u64) -> bool {
    BG_SHUTDOWN.load(Ordering::Acquire) || BG_CANCEL_GEN.load(Ordering::Acquire) != job_gen
}

/// Returns an atomically consistent snapshot of background caching / scan progress (`X / Y`).
pub fn get_background_cache_status() -> BackgroundCacheStatus {
    let st = progress_lock()
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();
    BackgroundCacheStatus {
        active: st.active,
        completed: st.completed.min(st.total),
        total: st.total,
        label: if st.label.is_empty() {
            if st.active {
                "Caching catalog".to_string()
            } else {
                "Cached".to_string()
            }
        } else {
            st.label
        },
    }
}

fn set_scan_progress(active: bool, completed: usize, total: usize, label: &str) {
    if let Ok(mut st) = progress_lock().lock() {
        st.active = active;
        st.completed = completed.min(total);
        st.total = total;
        st.label = label.to_string();
    }
}

/// Public progress hook so cloud publish / vault sync operations drive the same calm bottom pill.
pub fn set_background_progress(active: bool, completed: usize, total: usize, label: &str) {
    set_scan_progress(active, completed, total, label);
}

fn open_cull_analysis_image(src: &Path, cache_dir: &Path, photo_id: &str) -> Option<DynamicImage> {
    let (prev_jpg, prev_png) = crate::imaging::cache::preview_cache_paths(cache_dir, photo_id);
    if is_cache_entry_fresh(&prev_jpg, src) {
        if let Ok(img) = open_dynamic_image(&prev_jpg) {
            return Some(img);
        }
    }
    if is_cache_entry_fresh(&prev_png, src) {
        if let Ok(img) = open_dynamic_image(&prev_png) {
            return Some(img);
        }
    }
    // High-resolution HEIF analysis (1600px, never 512px) for burst resolution parity!
    if crate::imaging::heif_native::is_heif_path(src) {
        if let Ok(img) = crate::imaging::heif_native::decode_heif_thumbnail_native(src, 1600) {
            return Some(img);
        }
    }
    crate::imaging::open_analysis_image(src).ok()
}

/// Scans catalog photos with SQLite `photo_analysis_cache` persistence (`v0.62.0`) and live
/// `X / Y` progress reporting via `get_background_cache_status()`.
pub fn scan_catalog_duplicates_and_integrity_cached(
    photos: &[PhotoRecord],
    cache_dir: &Path,
    max_hamming_distance: Option<u32>,
    db: Option<&crate::db::CatalogDb>,
) -> CatalogScanReport {
    let started = Instant::now();
    let max_hamming = max_hamming_distance.unwrap_or(DEFAULT_MAX_HAMMING).min(64);
    let cached_map = db
        .and_then(|d| d.load_analysis_cache().ok())
        .unwrap_or_default();

    let report_progress = db.is_some() && !photos.is_empty();
    let phase1_done = AtomicUsize::new(0);
    if report_progress {
        set_scan_progress(true, 0, photos.len(), "Caching catalog");
    }

    // Phase 1: Parallel offline check + cached-or-computed rotation-tolerant perceptual fingerprint
    let scanned: Vec<ScannedFingerprintRow> = photos
        .par_iter()
        .enumerate()
        .map(|(idx, photo)| {
            let src = Path::new(&photo.file_path);
            let res = match crate::db::file_mtime_and_size(src) {
                None => (idx, false, None),
                Some((mtime, size)) => {
                    let hit = cached_map
                        .get(&photo.id)
                        .filter(|c| c.file_mtime == mtime && c.file_size == size)
                        .and_then(|c| Some((c.dhash?, c.rotation_fp?)));
                    match hit {
                        Some((h, fp)) => (idx, true, Some((h, fp, mtime, size, false))),
                        None => compute_fingerprint_row(idx, photo, src, cache_dir, mtime, size),
                    }
                }
            };
            if report_progress {
                let done = phase1_done.fetch_add(1, Ordering::AcqRel) + 1;
                if done % 8 == 0 || done == photos.len() {
                    set_scan_progress(true, done, photos.len(), "Caching catalog");
                }
            }
            res
        })
        .collect();

    let mut offline_photo_ids = Vec::new();
    let mut fp_entries: Vec<(&PhotoRecord, RotationBankFingerprint, Option<i64>)> =
        Vec::with_capacity(photos.len());
    let mut new_fingerprints: Vec<(String, i64, i64, String)> = Vec::new();
    let mut file_meta_by_id: HashMap<&str, (i64, i64)> = HashMap::with_capacity(photos.len());

    for (idx, exists, maybe_row) in scanned {
        if !exists {
            offline_photo_ids.push(photos[idx].id.clone());
        } else if let Some((hash, fp, mtime, size, dirty)) = maybe_row {
            file_meta_by_id.insert(photos[idx].id.as_str(), (mtime, size));
            let captured_ms = parse_capture_timestamp_ms(photos[idx].captured_at.as_deref());
            fp_entries.push((&photos[idx], fp, captured_ms));
            if dirty {
                new_fingerprints.push((
                    photos[idx].id.clone(),
                    mtime,
                    size,
                    encode_cached_dhash_v3(hash, &fp),
                ));
            }
        }
    }
    if let Some(d) = db {
        let _ = d.upsert_analysis_fingerprints(&new_fingerprints);
    }

    let mut groups = cluster_rotation_fingerprints(&fp_entries, max_hamming);

    // Phase 2: Native 1:1 + 14-bit Raw Bayer sensor quality analysis ONLY on grouped photos
    if !groups.is_empty() {
        let photo_by_id: HashMap<&str, &PhotoRecord> =
            photos.iter().map(|p| (p.id.as_str(), p)).collect();
        let mut unique_ids: Vec<&str> = Vec::new();
        let mut seen: HashSet<&str> = HashSet::new();
        for g in &groups {
            for pid in &g.photo_ids {
                if seen.insert(pid.as_str()) {
                    unique_ids.push(pid.as_str());
                }
            }
        }

        let phase2_total = unique_ids.len();
        let phase2_done = AtomicUsize::new(0);
        if report_progress && phase2_total > 0 {
            set_scan_progress(true, 0, phase2_total, "Analyzing bursts");
        }

        let results: Vec<AssessedPhotoRow> = unique_ids
            .par_iter()
            .filter_map(|&pid| {
                let photo = *photo_by_id.get(pid)?;
                let (mtime, size) = file_meta_by_id.get(pid).copied()?;
                let out = cached_map
                    .get(pid)
                    .filter(|c| {
                        c.file_mtime == mtime
                            && c.file_size == size
                            && c.analyzer_version == crate::db::CULL_ANALYZER_VERSION
                    })
                    .and_then(|c| c.assessment_json.as_deref())
                    .and_then(|json| serde_json::from_str(json).ok())
                    .map(|parsed| (photo.id.clone(), parsed, None))
                    .or_else(|| {
                    let src = Path::new(&photo.file_path);
                    let img = open_cull_analysis_image(src, cache_dir, &photo.id)?;
                    let raw_sensor =
                        crate::imaging::raw_sensor_metrics::analyze_raw_sensor_direct(src);
                    let assessment = crate::imaging::cull_quality::assess_photo_quality_with_sensor(
                        photo,
                        &img,
                        raw_sensor.as_ref(),
                    );
                    Some((photo.id.clone(), assessment, Some((mtime, size))))
                });
                if report_progress {
                    let done = phase2_done.fetch_add(1, Ordering::AcqRel) + 1;
                    if done % 2 == 0 || done == phase2_total {
                        set_scan_progress(true, done, phase2_total, "Analyzing bursts");
                    }
                }
                out
            })
            .collect();

        let mut assessed: HashMap<String, DuplicatePhotoAssessment> =
            HashMap::with_capacity(results.len());
        let mut new_assessments: Vec<(String, i64, i64, String)> = Vec::new();
        for (pid, a, dirty_meta) in results {
            if let Some((mtime, size)) = dirty_meta {
                if let Ok(json) = serde_json::to_string(&a) {
                    new_assessments.push((pid.clone(), mtime, size, json));
                }
            }
            assessed.insert(pid, a);
        }
        if let Some(d) = db {
            let _ = d.upsert_analysis_assessments(&new_assessments);
        }

        for g in &mut groups {
            crate::imaging::cull_quality::sort_and_annotate_group(g, &photo_by_id, &assessed);
        }
    }

    if report_progress {
        set_scan_progress(false, photos.len(), photos.len(), "Cached");
    }

    let dup_cnt = groups
        .iter()
        .filter(|g| g.kind == DuplicateGroupKind::Duplicate)
        .count();
    CatalogScanReport {
        scanned_count: photos.len(),
        duplicate_group_count: dup_cnt,
        burst_group_count: groups.len() - dup_cnt,
        offline_count: offline_photo_ids.len(),
        offline_photo_ids,
        groups,
        duration_ms: started.elapsed().as_millis() as u64,
    }
}

fn compute_photo_fingerprints(
    photo_id: &str,
    src: &Path,
    cache_dir: &Path,
) -> Option<(u64, RotationBankFingerprint)> {
    let thumb = thumbnail_cache_path(cache_dir, photo_id);
    let img = if is_cache_entry_fresh(&thumb, src) {
        open_dynamic_image(&thumb).or_else(|_| crate::imaging::open_analysis_image(src))
    } else {
        crate::imaging::open_analysis_image(src)
    };
    img.ok().map(|d| {
        let legacy = compute_dhash_image(&d);
        let fp = compute_rotation_fingerprint_image(&d);
        (legacy, fp)
    })
}

fn compute_fingerprint_row(
    idx: usize,
    photo: &PhotoRecord,
    src: &Path,
    cache_dir: &Path,
    mtime: i64,
    size: i64,
) -> ScannedFingerprintRow {
    let computed = compute_photo_fingerprints(&photo.id, src, cache_dir)
        .map(|(legacy, fp)| (legacy, fp, mtime, size, true));
    (idx, true, computed)
}

/// Enqueues freshly imported photos onto a single serialized quiet background worker (`v0.62.0`).
/// Uses lightweight `CatalogDb::open_worker` (never runs quarantine or startup migrations) so
/// overlapping imports queue cleanly without clobbering progress or contending on SQLite writes.
pub fn preindex_photos_dhash_background(
    db_path: PathBuf,
    cache_dir: PathBuf,
    photos: Vec<PhotoRecord>,
) {
    if photos.is_empty()
        || BG_SHUTDOWN.load(Ordering::Acquire)
        || std::env::var_os("DK_DISABLE_BG_PREINDEX").is_some()
    {
        return;
    }

    let should_spawn = {
        let Ok(mut q) = queue_lock().lock() else {
            return;
        };
        let added = photos.len();
        let gen = BG_CANCEL_GEN.load(Ordering::Acquire);
        q.jobs.push_back((gen, db_path, cache_dir, photos));
        if let Ok(mut st) = progress_lock().lock() {
            if st.active {
                st.total += added;
            } else {
                st.active = true;
                st.completed = 0;
                st.total = added;
                st.label = "Caching catalog".to_string();
            }
        }
        if q.running {
            false
        } else {
            q.running = true;
            true
        }
    };

    if !should_spawn {
        return;
    }

    let spawned = std::thread::Builder::new()
        .name("dk-prehash".to_string())
        .spawn(move || {
            loop {
                if BG_SHUTDOWN.load(Ordering::Acquire) {
                    break;
                }
                let next_job = queue_lock().lock().ok().and_then(|mut q| {
                    let job = q.jobs.pop_front();
                    if job.is_none() {
                        q.running = false;
                    }
                    job
                });
                let Some((job_gen, db_path, cache_dir, job_photos)) = next_job else {
                    break;
                };
                if is_job_aborted(job_gen) {
                    continue;
                }

                let Ok(db) = crate::db::CatalogDb::open_worker(&db_path) else {
                    continue;
                };
                let existing = db.load_analysis_dhash_meta().unwrap_or_default();

                for chunk in job_photos.chunks(16) {
                    if is_job_aborted(job_gen) {
                        break;
                    }
                    let mut batch: Vec<(String, i64, i64, String)> = Vec::new();
                    for photo in chunk {
                        if is_job_aborted(job_gen) {
                            break;
                        }
                        let src = Path::new(&photo.file_path);
                        let Some((mtime, size)) = crate::db::file_mtime_and_size(src) else {
                            bump_completed();
                            continue;
                        };
                        if let Some(&(cm, cs, has_v3)) = existing.get(&photo.id) {
                            if cm == mtime && cs == size && has_v3 {
                                bump_completed();
                                continue;
                            }
                        }
                        if let Some((legacy, fp)) =
                            compute_photo_fingerprints(&photo.id, src, &cache_dir)
                        {
                            batch.push((
                                photo.id.clone(),
                                mtime,
                                size,
                                encode_cached_dhash_v3(legacy, &fp),
                            ));
                        }
                        bump_completed();
                    }
                    if !batch.is_empty() {
                        let _ = db.upsert_analysis_fingerprints(&batch);
                    }
                    std::thread::sleep(Duration::from_millis(20));
                }
            }
            if let Ok(mut q) = queue_lock().lock() {
                q.running = false;
            }
            if let Ok(mut st) = progress_lock().lock() {
                st.active = false;
                st.label = "Cached".to_string();
            }
        });

    if spawned.is_err() {
        if let Ok(mut q) = queue_lock().lock() {
            q.running = false;
            q.jobs.clear();
        }
        if let Ok(mut st) = progress_lock().lock() {
            st.active = false;
        }
    }
}

fn bump_completed() {
    if let Ok(mut st) = progress_lock().lock() {
        st.completed = st.completed.saturating_add(1).min(st.total);
    }
}
