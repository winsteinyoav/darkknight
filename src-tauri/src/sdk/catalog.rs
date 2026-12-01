//! High-level headless [`Catalog`] handle with parallel metrics, similarity clustering,
//! dry-run diff reporting, and atomic SQLite commit.

use std::collections::{HashMap, HashSet};
use std::env;
use std::fmt;
use std::fs;
use std::path::{Path, PathBuf};

use rayon::prelude::*;

use crate::commands::CatalogService;
use crate::db::parse_timestamp_epoch_seconds;
use crate::imaging::perceptual_hash::compute_fingerprint_image;
use crate::imaging::{
    export_batch_files, is_cache_entry_fresh, open_dynamic_image, preview_cache_paths,
    thumbnail_cache_path,
};
use crate::models::{
    BatchEditUpdateItem, BatchExportOptions, BatchExportResult, ExportBorderOptions,
    ExportColorSpace, ExportFormat, ExportWatermark, Flag, ImportFolderResult,
    OutputSharpeningOptions, PhotoRecord,
};
use crate::sdk::photo::Photo;
use crate::sdk::similarity::{
    build_similar_groups, SimilarPhotoGroup, SimilarityConfig, SimilarityEntry,
};

/// Configuration for [`Catalog::export_photos`] and [`Catalog::export_picked`].
#[derive(Debug, Clone, PartialEq)]
pub struct BatchExportConfig {
    pub format: ExportFormat,
    pub quality: u8,
    pub max_edge: Option<u32>,
    pub naming_template: String,
    pub include_exif: bool,
    pub color_space: ExportColorSpace,
    pub output_sharpening: Option<OutputSharpeningOptions>,
    pub watermark: Option<ExportWatermark>,
    pub border: Option<ExportBorderOptions>,
}

impl Default for BatchExportConfig {
    fn default() -> Self {
        Self {
            format: ExportFormat::Jpeg,
            quality: 92,
            max_edge: None,
            naming_template: "{name}".to_string(),
            include_exif: true,
            color_space: ExportColorSpace::Srgb,
            output_sharpening: None,
            watermark: None,
            border: None,
        }
    }
}

macro_rules! impl_batch_export_builders {
    (ctors: $([$n:ident, $fmt:expr]),*; opts: $([$on:ident, $of:ident, $ot:ty]),*; vals: $([$vn:ident, $vf:ident, $vt:ty]),*) => {
        $(pub fn $n() -> Self { Self { format: $fmt, ..Self::default() } })*
        $(pub fn $on(mut self, value: $ot) -> Self { self.$of = Some(value); self })*
        $(pub fn $vn(mut self, value: $vt) -> Self { self.$vf = value; self })*
    };
}

impl BatchExportConfig {
    impl_batch_export_builders!(
        ctors: [jpeg, ExportFormat::Jpeg], [png, ExportFormat::Png], [webp, ExportFormat::Webp], [tiff16, ExportFormat::Tiff16];
        opts: [with_output_sharpening, output_sharpening, OutputSharpeningOptions], [with_watermark, watermark, ExportWatermark], [with_border, border, ExportBorderOptions];
        vals: [with_color_space, color_space, ExportColorSpace], [with_include_exif, include_exif, bool]
    );
    pub fn with_quality(mut self, quality: u8) -> Self {
        self.quality = quality.clamp(1, 100);
        self
    }
    pub fn with_max_edge(mut self, max_edge: u32) -> Self {
        self.max_edge = (max_edge > 0).then(|| max_edge.max(16));
        self
    }
    pub fn with_naming_template(mut self, template: impl Into<String>) -> Self {
        self.naming_template = template.into();
        self
    }
}

/// Per-photo staged change description included in [`DryRunReport`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DryRunPhotoChange {
    pub photo_id: String,
    pub file_name: String,
    pub summary: String,
}

/// Summary of all staged in-memory catalog mutations prior to [`Catalog::commit`].
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct DryRunReport {
    pub total_photos: usize,
    pub picked_changes: usize,
    pub rejected_changes: usize,
    pub unflagged_changes: usize,
    pub rating_changes: usize,
    pub label_changes: usize,
    pub edit_changes: usize,
    pub tag_changes: usize,
    pub pending_stacks: usize,
    pub catalog_removals: usize,
    pub changes: Vec<DryRunPhotoChange>,
}

impl DryRunReport {
    pub fn has_changes(&self) -> bool {
        !self.changes.is_empty() || self.pending_stacks > 0
    }
}

impl fmt::Display for DryRunReport {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        writeln!(
            f,
            "DarkKnight Dry-Run Summary ({} photos total):\n  Flags: +{} picked, +{} rejected, +{} unflagged\n  Metadata & Edits: {} ratings, {} color labels, {} edited, {} tag updates\n  Catalog Ops: {} stacks to create, {} catalog removals",
            self.total_photos, self.picked_changes, self.rejected_changes, self.unflagged_changes,
            self.rating_changes, self.label_changes, self.edit_changes, self.tag_changes,
            self.pending_stacks, self.catalog_removals
        )?;
        if self.changes.is_empty() {
            return writeln!(f, "  Per-photo changes: none");
        }
        writeln!(f, "  Per-photo changes ({}):", self.changes.len())?;
        for item in &self.changes {
            writeln!(
                f,
                "    - {} ({}): {}",
                item.file_name, item.photo_id, item.summary
            )?;
        }
        Ok(())
    }
}

/// Result counts returned by [`Catalog::commit`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct CommitSummary {
    pub metadata_updated: usize,
    pub edits_updated: usize,
    pub keywords_added: usize,
    pub keywords_removed: usize,
    pub stacks_created: usize,
    pub photos_removed: usize,
}

/// Snapshot of current culling flags, edits, removals, and 0–5 star ratings across a [`Catalog`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct CullSummary {
    pub total: usize,
    pub active: usize,
    pub picked: usize,
    pub rejected: usize,
    pub unflagged: usize,
    pub edited: usize,
    pub removed: usize,
    pub rated_counts: [usize; 6],
}

impl fmt::Display for CullSummary {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "Cull Summary ({} total, {} active, {} removed): {} picked, {} rejected, {} unflagged, {} edited | Ratings: 0★={} 1★={} 2★={} 3★={} 4★={} 5★={}",
            self.total,
            self.active,
            self.removed,
            self.picked,
            self.rejected,
            self.unflagged,
            self.edited,
            self.rated_counts[0],
            self.rated_counts[1],
            self.rated_counts[2],
            self.rated_counts[3],
            self.rated_counts[4],
            self.rated_counts[5],
        )
    }
}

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
        let service = CatalogService::new(db_path, cache_dir)?;
        let cache = service.cache_dir().to_path_buf();
        let photos = service
            .list_photos(None)?
            .into_iter()
            .map(|r| Photo::from_record(r, cache.clone()))
            .collect();
        Ok(Self {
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
                            .or_else(|| open_dynamic_image(src).ok())?;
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
}
