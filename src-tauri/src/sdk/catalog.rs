//! High-level headless [`Catalog`] handle with parallel metrics, similarity clustering,
//! dry-run diff reporting, and atomic SQLite commit.

use std::collections::{HashMap, HashSet};
use std::env;
use std::fs;
use std::path::{Path, PathBuf};

use rayon::prelude::*;

use crate::commands::CatalogService;
use crate::imaging::export_batch_files;
use crate::imaging::exposure_fusion::ExposureFusionConfig;
use crate::models::{
    BatchEditUpdateItem, BatchExportOptions, BatchExportResult, ImportFolderResult, PhotoRecord,
};
use crate::sdk::brackets::merge_hdr_bracket_to_db;
use crate::sdk::photo::Photo;
pub use crate::sdk::reports::{
    BatchExportConfig, CommitSummary, CullSummary, DryRunPhotoChange, DryRunReport, RankedPhoto,
};

#[path = "catalog_queries.rs"]
mod queries;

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
