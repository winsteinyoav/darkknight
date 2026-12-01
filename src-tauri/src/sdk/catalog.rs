//! High-level headless [`Catalog`] handle with parallel metrics, similarity clustering,
//! dry-run diff reporting, and atomic SQLite commit.

use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::env;
use std::fs;
use std::path::{Path, PathBuf};

use rayon::prelude::*;

use crate::commands::CatalogService;
use crate::db::parse_timestamp_epoch_seconds;
use crate::imaging::exposure_fusion::ExposureFusionConfig;
use crate::imaging::perceptual_hash::compute_fingerprint_image;
use crate::imaging::{
    export_batch_files, is_cache_entry_fresh, open_analysis_image, open_dynamic_image,
    preview_cache_paths, thumbnail_cache_path,
};
use crate::models::{
    BatchEditUpdateItem, BatchExportOptions, BatchExportResult, Flag, ImportFolderResult,
    PhotoRecord,
};
use crate::sdk::brackets::{
    detect_brackets_from_entries, merge_hdr_bracket_to_db, BracketConfig, BracketEntry,
    ExposureBracketGroup,
};
use crate::sdk::photo::Photo;
pub use crate::sdk::reports::{
    BatchExportConfig, CommitSummary, CullSummary, DryRunPhotoChange, DryRunReport, RankedPhoto,
};
use crate::sdk::similarity::{
    build_similar_groups, SimilarPhotoGroup, SimilarityConfig, SimilarityEntry,
};

fn default_app_data_dir() -> Result<PathBuf, String> {
    #[cfg(target_os = "windows")]
    {
        env::var_os("LOCALAPPDATA")
            .map(|b| PathBuf::from(b).join("com.darkknight.app"))
            .ok_or_else(|| "LOCALAPPDATA environment variable is not set".to_string())
    }
    #[cfg(target_os = "macos")]
    {
        env::var_os("HOME")
            .map(|h| PathBuf::from(h).join("Library/Application Support/com.darkknight.app"))
            .ok_or_else(|| "HOME environment variable is not set".to_string())
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        if let Some(xdg) = env::var_os("XDG_DATA_HOME").filter(|v| !v.is_empty()) {
            return Ok(PathBuf::from(xdg).join("com.darkknight.app"));
        }
        env::var_os("HOME")
            .map(|h| PathBuf::from(h).join(".local/share/com.darkknight.app"))
            .ok_or_else(|| "HOME environment variable is not set".to_string())
    }
}

/// Non-destructive photo catalog session backed by DarkKnight's SQLite database.
pub struct Catalog {
    db_path: PathBuf,
    service: CatalogService,
    photos: Vec<Photo>,
    pending_stacks: Vec<Vec<String>>,
}

impl Catalog {
    /// Opens (or initializes) a DarkKnight SQLite catalog at `db_path` with cache at `cache_dir`.
    pub fn open(db_path: impl AsRef<Path>, cache_dir: impl AsRef<Path>) -> Result<Self, String> {
        let (db_path, cache_dir) = (
            db_path.as_ref().to_path_buf(),
            cache_dir.as_ref().to_path_buf(),
        );
        if let Some(parent) = db_path.parent().filter(|p| !p.as_os_str().is_empty()) {
            fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create catalog dir '{}': {e}", parent.display()))?;
        }
        let service = CatalogService::new(db_path.clone(), cache_dir)?;
        let cache = service.cache_dir().to_path_buf();
        let photos = service
            .list_photos(None)?
            .into_iter()
            .map(|r| Photo::from_record(r, cache.clone()))
            .collect();
        Ok(Self {
            db_path,
            service,
            photos,
            pending_stacks: Vec::new(),
        })
    }

    /// Opens the default DarkKnight desktop SQLite catalog (`com.darkknight.app`).
    pub fn open_default() -> Result<Self, String> {
        let data_dir = default_app_data_dir()?;
        Self::open(data_dir.join("catalog.db"), data_dir.join("cache"))
    }

    /// Opens or creates a folder-scoped catalog under `<folder>/.darkknight/` and imports images.
    pub fn from_folder(folder_path: impl AsRef<Path>) -> Result<Self, String> {
        let folder = folder_path.as_ref();
        if !folder.exists() {
            return Err(format!("Folder does not exist: '{}'", folder.display()));
        }
        if !folder.is_dir() {
            return Err(format!("Path is not a directory: '{}'", folder.display()));
        }
        let dk_dir = folder.join(".darkknight");
        let mut catalog = Self::open(dk_dir.join("catalog.db"), dk_dir.join("cache"))?;
        catalog.import_folder(folder)?;
        Ok(catalog)
    }

    /// Scans `folder_path` recursively and imports any newly discovered supported photos.
    pub fn import_folder(
        &mut self,
        folder_path: impl AsRef<Path>,
    ) -> Result<ImportFolderResult, String> {
        let result = self
            .service
            .import_folder(&folder_path.as_ref().to_string_lossy())?;
        let cache = self.service.cache_dir().to_path_buf();
        let existing: HashSet<String> = self.photos.iter().map(|p| p.id().to_string()).collect();
        for rec in &result.photos {
            if !existing.contains(&rec.id) {
                self.photos
                    .push(Photo::from_record(rec.clone(), cache.clone()));
            }
        }
        Ok(result)
    }

    /// Precomputes quality metrics + perceptual fingerprints across all active photos in parallel (`rayon`).
    pub fn precompute_metrics(&mut self) -> usize {
        self.photos
            .par_iter_mut()
            .map(|photo| usize::from(!photo.is_removed() && photo.precompute_analysis()))
            .sum()
    }

    /// Returns a snapshot of current culling flags, edits, removals, and 0–5 star rating counts.
    pub fn cull_summary(&self) -> CullSummary {
        let mut s = CullSummary {
            total: self.photos.len(),
            ..CullSummary::default()
        };
        for photo in &self.photos {
            if photo.is_removed() {
                s.removed += 1;
                continue;
            }
            s.active += 1;
            match photo.flag() {
                Flag::Pick => s.picked += 1,
                Flag::Reject => s.rejected += 1,
                Flag::None => s.unflagged += 1,
            }
            s.edited += usize::from(photo.is_edited());
            s.rated_counts[usize::from(photo.rating().min(5))] += 1;
        }
        s
    }

    pub fn len(&self) -> usize {
        self.photos.len()
    }
    pub fn is_empty(&self) -> bool {
        self.photos.is_empty()
    }
    pub fn photos(&self) -> &[Photo] {
        &self.photos
    }
    pub fn photos_mut(&mut self) -> &mut [Photo] {
        &mut self.photos
    }
    pub fn picked(&self) -> impl Iterator<Item = &Photo> {
        self.photos
            .iter()
            .filter(|p| !p.is_removed() && p.flag() == Flag::Pick)
    }
    pub fn picked_mut(&mut self) -> impl Iterator<Item = &mut Photo> {
        self.photos
            .iter_mut()
            .filter(|p| !p.is_removed() && p.flag() == Flag::Pick)
    }
    pub fn rejected(&self) -> impl Iterator<Item = &Photo> {
        self.photos
            .iter()
            .filter(|p| !p.is_removed() && p.flag() == Flag::Reject)
    }
    pub fn unflagged_mut(&mut self) -> impl Iterator<Item = &mut Photo> {
        self.photos
            .iter_mut()
            .filter(|p| !p.is_removed() && p.flag() == Flag::None)
    }
    pub fn by_id(&self, id: &str) -> Option<&Photo> {
        self.photos.iter().find(|p| p.id() == id)
    }
    pub fn by_id_mut(&mut self, id: &str) -> Option<&mut Photo> {
        self.photos.iter_mut().find(|p| p.id() == id)
    }

    /// Returns active photos whose EXIF lens model contains `query` (case-insensitive).
    pub fn filter_by_lens(&self, query: &str) -> Vec<&Photo> {
        let needle = query.trim().to_lowercase();
        if needle.is_empty() {
            return Vec::new();
        }
        self.photos
            .iter()
            .filter(|p| {
                !p.is_removed()
                    && p.lens_model()
                        .is_some_and(|lens| lens.to_lowercase().contains(&needle))
            })
            .collect()
    }

    /// Returns active photos whose EXIF camera make or model contains `query` (case-insensitive).
    pub fn filter_by_camera(&self, query: &str) -> Vec<&Photo> {
        let needle = query.trim().to_lowercase();
        if needle.is_empty() {
            return Vec::new();
        }
        self.photos
            .iter()
            .filter(|p| {
                if p.is_removed() {
                    return false;
                }
                let make = p.camera_make().unwrap_or_default().to_lowercase();
                let model = p.camera_model().unwrap_or_default().to_lowercase();
                if make.is_empty() && model.is_empty() {
                    return false;
                }
                make.contains(&needle)
                    || model.contains(&needle)
                    || format!("{make} {model}").contains(&needle)
            })
            .collect()
    }

    /// Returns active photos whose EXIF ISO falls within the inclusive `[min_iso, max_iso]` range.
    pub fn filter_by_iso_range(&self, min_iso: u32, max_iso: u32) -> Vec<&Photo> {
        self.photos
            .iter()
            .filter(|p| {
                !p.is_removed() && p.iso().is_some_and(|iso| iso >= min_iso && iso <= max_iso)
            })
            .collect()
    }

    /// Matches and applies built-in curated + worldwide Lensfun profiles across all active photos,
    /// returning the count of matched photos.
    pub fn apply_auto_lens_profiles(&mut self) -> usize {
        self.photos
            .iter_mut()
            .map(|p| usize::from(!p.is_removed() && p.auto_lens_profile().is_some()))
            .sum()
    }

    /// Reuses cached perceptual fingerprints (or computes & caches them via `rayon`), clusters
    /// duplicates & bursts via Bounded-Diameter Complete-Linkage Clustering, and returns disjoint
    /// mutable [`SimilarPhotoGroup`] handles.
    pub fn similar_photo_iteration(
        &mut self,
        config: SimilarityConfig,
    ) -> Result<Vec<SimilarPhotoGroup<'_>>, String> {
        let include_rejected = config.include_rejected;
        let cache_dir = self.service.cache_dir().to_path_buf();
        let entries: Vec<SimilarityEntry> = self
            .photos
            .par_iter_mut()
            .enumerate()
            .filter_map(|(idx, photo)| {
                if photo.is_removed() || (!include_rejected && photo.flag() == Flag::Reject) {
                    return None;
                }
                let fingerprint = match photo.cached_fingerprint() {
                    Some(fp) => fp,
                    None => {
                        let src = Path::new(photo.file_path());
                        let thumb = thumbnail_cache_path(&cache_dir, photo.id());
                        let (jpg_prev, png_prev) = preview_cache_paths(&cache_dir, photo.id());
                        let img = [thumb, jpg_prev, png_prev]
                            .iter()
                            .find(|p| is_cache_entry_fresh(p, src))
                            .and_then(|p| open_dynamic_image(p).ok())
                            .or_else(|| open_analysis_image(src).ok())?;
                        let fp = compute_fingerprint_image(&img);
                        photo.set_cached_fingerprint(fp);
                        fp
                    }
                };
                Some(SimilarityEntry {
                    photo_index: idx,
                    fingerprint,
                    capture_epoch_secs: photo.captured_at().and_then(parse_timestamp_epoch_seconds),
                })
            })
            .collect();
        Ok(build_similar_groups(&mut self.photos, &entries, config))
    }

    /// Stages a collapsible DarkKnight photo stack (first ID becomes the stack cover on commit).
    pub fn stack_group(&mut self, photo_ids: &[&str]) {
        let mut seen = HashSet::with_capacity(photo_ids.len());
        let unique: Vec<String> = photo_ids
            .iter()
            .map(|s| s.trim())
            .filter(|s| !s.is_empty() && seen.insert(*s))
            .map(str::to_string)
            .collect();
        if unique.len() >= 2 {
            self.pending_stacks.push(unique);
        }
    }

    /// Builds a read-only audit report of all staged changes without modifying SQLite.
    pub fn dry_run_summary(&self) -> DryRunReport {
        let mut report = DryRunReport {
            total_photos: self.photos.len(),
            pending_stacks: self.pending_stacks.len(),
            ..DryRunReport::default()
        };
        for photo in &self.photos {
            if photo.is_removed() {
                report.catalog_removals += 1;
            } else {
                if let Some(patch) = photo.metadata_patch() {
                    match patch.flag {
                        Some(Flag::Pick) => report.picked_changes += 1,
                        Some(Flag::Reject) => report.rejected_changes += 1,
                        Some(Flag::None) => report.unflagged_changes += 1,
                        None => {}
                    }
                    report.rating_changes += usize::from(patch.rating.is_some());
                    report.label_changes += usize::from(patch.color_label.is_some());
                }
                report.edit_changes += usize::from(photo.has_edit_changes());
                let tags_dirty =
                    !photo.added_keywords().is_empty() || !photo.removed_keywords().is_empty();
                report.tag_changes += usize::from(tags_dirty);
            }
            if let Some(summary) = photo.diff_summary() {
                report.changes.push(DryRunPhotoChange {
                    photo_id: photo.id().to_string(),
                    file_name: photo.file_name().to_string(),
                    summary,
                });
            }
        }
        report
    }

    /// Persists all staged metadata, edits, keyword tags, stacks, and catalog removals to SQLite.
    pub fn commit(&mut self) -> Result<CommitSummary, String> {
        let mut summary = CommitSummary::default();

        let removal_ids: Vec<String> = self
            .photos
            .iter()
            .filter(|p| p.is_removed())
            .map(|p| p.id().to_string())
            .collect();
        for id in &removal_ids {
            summary.photos_removed += usize::from(self.service.delete_photo_from_catalog(id)?);
        }
        if !removal_ids.is_empty() {
            let removed: HashSet<&str> = removal_ids.iter().map(String::as_str).collect();
            self.photos.retain(|p| !removed.contains(p.id()));
        }

        let mut edit_batch = Vec::new();
        for photo in &self.photos {
            if let Some(patch) = photo.metadata_patch() {
                self.service.update_photo_metadata(photo.id(), patch)?;
                summary.metadata_updated += 1;
            }
            if photo.has_edit_changes() {
                edit_batch.push(BatchEditUpdateItem {
                    photo_id: photo.id().to_string(),
                    edits: photo.edits().clamped(),
                });
            }
            let added = photo.added_keywords();
            if !added.is_empty() {
                summary.keywords_added += added.len();
                self.service.add_keywords(photo.id(), added)?;
            }
            for kw in photo.removed_keywords() {
                self.service.remove_keyword(photo.id(), &kw)?;
                summary.keywords_removed += 1;
            }
        }
        if !edit_batch.is_empty() {
            summary.edits_updated = self
                .service
                .sync_photo_edits_batch(edit_batch)?
                .updated_count;
        }

        let active_ids: HashSet<&str> = self.photos.iter().map(Photo::id).collect();
        let mut stacked_records: HashMap<String, PhotoRecord> = HashMap::new();
        for group in &self.pending_stacks {
            let valid_ids: Vec<String> = group
                .iter()
                .filter(|id| active_ids.contains(id.as_str()))
                .cloned()
                .collect();
            if valid_ids.len() < 2 {
                continue;
            }
            let res = self.service.stack_photos(valid_ids)?;
            summary.stacks_created += 1;
            for rec in res.photos {
                stacked_records.insert(rec.id.clone(), rec);
            }
        }
        self.pending_stacks.clear();

        for photo in &mut self.photos {
            if let Some(updated) = stacked_records.remove(photo.id()) {
                photo.sync_from_persisted(updated);
            } else {
                photo.mark_baseline_clean();
            }
        }
        Ok(summary)
    }

    /// Exports selected catalog photos in parallel (`rayon`) with deduplicated filenames.
    pub fn export_photos(
        &self,
        photo_ids: &[&str],
        output_dir: impl AsRef<Path>,
        config: BatchExportConfig,
    ) -> Result<BatchExportResult, String> {
        let active: HashMap<&str, &PhotoRecord> = self
            .photos
            .iter()
            .filter(|p| !p.is_removed())
            .map(|p| (p.id(), p.record()))
            .collect();
        let resolved: Vec<(String, Option<PhotoRecord>)> = photo_ids
            .iter()
            .map(|&id| (id.to_string(), active.get(id).map(|rec| (*rec).clone())))
            .collect();
        let options = BatchExportOptions {
            photo_ids: photo_ids.iter().map(|id| (*id).to_string()).collect(),
            output_dir: output_dir.as_ref().to_string_lossy().to_string(),
            format: config.format,
            quality: config.quality.clamp(1, 100),
            max_edge: config.max_edge,
            naming_template: config.naming_template.replace("{name}", "{original}"),
            watermark: config.watermark,
            include_exif: config.include_exif,
            output_sharpening: config.output_sharpening,
            color_space: config.color_space,
            border: config.border,
        };
        export_batch_files(&resolved, &options)
    }

    /// Exports all active `Flag::Pick` photos in parallel (`rayon`) into `output_dir`.
    pub fn export_picked(
        &self,
        output_dir: impl AsRef<Path>,
        config: BatchExportConfig,
    ) -> Result<BatchExportResult, String> {
        let picked_ids: Vec<&str> = self.picked().map(Photo::id).collect();
        if picked_ids.is_empty() {
            return Ok(BatchExportResult {
                total_count: 0,
                succeeded_count: 0,
                failed_count: 0,
                output_dir: output_dir.as_ref().to_string_lossy().to_string(),
                items: Vec::new(),
            });
        }
        self.export_photos(&picked_ids, output_dir, config)
    }

    /// Exports `.xmp` sidecar files alongside all active catalog photos in parallel (`rayon`).
    pub fn export_xmp_sidecars(&self) -> Result<usize, String> {
        let ids: Vec<String> = self
            .photos
            .iter()
            .filter(|p| !p.is_removed())
            .map(|p| p.id().to_string())
            .collect();
        if ids.is_empty() {
            return Ok(0);
        }
        let result = self.service.export_xmp_sidecars_batch(ids)?;
        if result.succeeded_count == 0 && result.failed_count > 0 {
            let first_err = result
                .items
                .into_iter()
                .find_map(|item| item.error)
                .unwrap_or_else(|| "XMP sidecar export failed".to_string());
            return Err(first_err);
        }
        Ok(result.succeeded_count)
    }

    /// Ranks up to `limit` distinct keeper photos using single-decode cached focus, exposure,
    /// and noise metrics while deduplicating near-duplicate burst clusters.
    pub fn best_photos(&mut self, limit: usize) -> Result<Vec<RankedPhoto>, String> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        self.precompute_metrics();
        let grouped_ids: Vec<Vec<String>> = {
            let groups = self.similar_photo_iteration(SimilarityConfig::default())?;
            groups.iter().map(SimilarPhotoGroup::photo_ids).collect()
        };

        let mut scored: HashMap<String, RankedPhoto> = HashMap::with_capacity(self.photos.len());
        for photo in &mut self.photos {
            if photo.is_removed() || photo.flag() == Flag::Reject {
                continue;
            }
            let id = photo.id().to_string();
            let file_name = photo.file_name().to_string();
            let metrics = photo.metrics()?;
            scored.insert(
                id.clone(),
                RankedPhoto::from_metrics(id, file_name, metrics),
            );
        }

        let mut winners: Vec<RankedPhoto> = Vec::with_capacity(scored.len());
        for member_ids in grouped_ids {
            let mut best: Option<RankedPhoto> = None;
            for id in member_ids {
                if let Some(candidate) = scored.remove(&id) {
                    if best
                        .as_ref()
                        .is_none_or(|cur| candidate.cmp_desc(cur) == Ordering::Less)
                    {
                        best = Some(candidate);
                    }
                }
            }
            if let Some(winner) = best {
                winners.push(winner);
            }
        }
        winners.extend(scored.into_values());
        winners.sort_by(RankedPhoto::cmp_desc);
        winners.truncate(limit);
        Ok(winners)
    }

    /// Detects Auto-Exposure-Bracketing (AEB) photo sequences using single-decode cached
    /// perceptual fingerprints and linear-light `global_exposure_ev` metrics.
    ///
    /// Excludes removed and `Flag::Reject` photos.
    pub fn detect_exposure_brackets(
        &mut self,
        config: BracketConfig,
    ) -> Result<Vec<ExposureBracketGroup>, String> {
        self.precompute_metrics();
        let mut entries = Vec::with_capacity(self.photos.len());
        for photo in &mut self.photos {
            if photo.is_removed() || photo.flag() == Flag::Reject {
                continue;
            }
            let global_exposure_ev = photo.metrics()?.exposure.global_exposure_ev as f32;
            let fingerprint = photo.fingerprint()?;
            entries.push(BracketEntry {
                photo_id: photo.id().to_string(),
                file_name: photo.file_name().to_string(),
                fingerprint,
                global_exposure_ev,
                capture_epoch_secs: photo.captured_at().and_then(parse_timestamp_epoch_seconds),
            });
        }
        Ok(detect_brackets_from_entries(&entries, config))
    }

    /// Merges 2+ bracketed catalog photos into a 16-bit exposure-fused HDR composite using
    /// Mertens' multi-scale Laplacian pyramid algorithm, saves `output_path`, imports the merged
    /// file into the SQLite catalog, and returns the cataloged [`Photo`].
    pub fn merge_hdr_bracket(
        &mut self,
        photo_ids: &[&str],
        output_path: &Path,
        config: ExposureFusionConfig,
    ) -> Result<Photo, String> {
        let merged = merge_hdr_bracket_to_db(
            &self.db_path,
            self.service.cache_dir(),
            &self.photos,
            photo_ids,
            output_path,
            config,
        )?;
        if let Some(pos) = self.photos.iter().position(|p| p.id() == merged.id()) {
            self.photos[pos] = merged.clone();
        } else {
            self.photos.push(merged.clone());
        }
        Ok(merged)
    }
}
