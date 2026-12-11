use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

use chrono::Utc;
use rayon::prelude::*;
use uuid::Uuid;
use walkdir::WalkDir;

use super::CatalogService;
use crate::imaging;
use crate::models::{
    AutoStackResult, CatalogScanReport, ColorLabel, EditSettings, Flag, FullResRegionResponse,
    ImageDataResponse, ImportFolderResult, IptcMetadata, ListPhotosFilter, PhotoMetadataPatch,
    PhotoRecord, ShiftCaptureTimeInput, ShiftCaptureTimeResult, StackOperationResult,
};

/// Auto-ingests an adjacent `.xmp` sidecar into `record` during import when present.
fn apply_xmp_sidecar_if_present(record: &mut PhotoRecord) {
    let xmp_path = crate::xmp::sidecar_path_for_photo(&record.file_path);
    if !xmp_path.is_file() {
        return;
    }
    if let Ok(parsed) = crate::xmp::read_and_parse_xmp_sidecar(record, None) {
        if let Some(r) = parsed.rating {
            record.rating = r;
        }
        if let Some(cl) = parsed.color_label {
            record.color_label = cl;
        }
        if let Some(ed) = parsed.edits {
            record.edits = ed;
        }
        if let Some(iptc) = parsed.iptc {
            record.iptc = Some(iptc);
        }
        if parsed.has_keywords_section {
            record.keywords = parsed.keywords;
        }
    }
}

impl CatalogService {
    pub fn import_folder(&self, folder_path: &str) -> Result<ImportFolderResult, String> {
        let root = Path::new(folder_path);
        if !root.exists() {
            return Err(format!("Folder does not exist: '{}'", folder_path));
        }
        if !root.is_dir() {
            return Err(format!("Path is not a directory: '{}'", folder_path));
        }

        let mut known_paths: HashSet<String> = self.db.list_master_file_paths()?;
        let normalized_root = imaging::normalize_path(root);
        let mut skipped_count: usize = 0;
        let mut candidate_files: Vec<(PathBuf, &'static str, String)> = Vec::new();

        let walker = WalkDir::new(root)
            .follow_links(false)
            .into_iter()
            .filter_entry(|e| {
                !(e.depth() > 0
                    && e.file_type().is_dir()
                    && e.file_name().to_str() == Some(".darkknight"))
            });
        for entry_res in walker {
            let entry = match entry_res {
                Ok(e) => e,
                Err(_) => {
                    skipped_count += 1;
                    continue;
                }
            };

            if !entry.file_type().is_file() {
                continue;
            }

            let path = entry.path();
            let format = match imaging::supported_format_for_path(path) {
                Some(fmt) => fmt,
                None => {
                    skipped_count += 1;
                    continue;
                }
            };

            let canonical_file_path = imaging::normalize_path(path);
            if !known_paths.insert(canonical_file_path.clone()) {
                skipped_count += 1;
                continue;
            }

            candidate_files.push((path.to_path_buf(), format, canonical_file_path));
        }

        let scanned: Vec<Option<PhotoRecord>> = candidate_files
            .into_par_iter()
            .map(|(path, format, canonical_file_path)| {
                let (width, height) = match imaging::read_image_dimensions(&path) {
                    Ok(dims) if dims.0 > 0 && dims.1 > 0 => dims,
                    _ => return None,
                };

                let file_size = match fs::metadata(&path) {
                    Ok(meta) => meta.len(),
                    Err(_) => return None,
                };

                let (exif, captured_at) = imaging::extract_exif(&path);

                let file_name = path
                    .file_name()
                    .map(|n| n.to_string_lossy().to_string())
                    .unwrap_or_else(|| canonical_file_path.clone());

                let parent_folder = path
                    .parent()
                    .map(imaging::normalize_path)
                    .unwrap_or_else(|| normalized_root.clone());

                let mut record = PhotoRecord {
                    id: Uuid::new_v4().to_string(),
                    file_path: canonical_file_path,
                    file_name,
                    folder_path: parent_folder,
                    width,
                    height,
                    file_size,
                    format: format.to_string(),
                    captured_at,
                    imported_at: Utc::now().to_rfc3339(),
                    rating: 0,
                    flag: Flag::None,
                    color_label: ColorLabel::None,
                    exif,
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
                // v0.58.0: Auto-ingest adjacent `.xmp` sidecar on folder import when present
                apply_xmp_sidecar_if_present(&mut record);
                Some(record)
            })
            .collect();

        let mut records_to_insert = Vec::with_capacity(scanned.len());
        for maybe_record in scanned {
            match maybe_record {
                Some(record) => records_to_insert.push(record),
                None => skipped_count += 1,
            }
        }
        // Order oldest-to-newest chronologically (missing capture timestamps last, filename tie-break)
        records_to_insert.sort_by(|a, b| {
            let ca = a.captured_at.as_deref().filter(|s| !s.is_empty());
            let cb = b.captured_at.as_deref().filter(|s| !s.is_empty());
            match (ca, cb) {
                (Some(ta), Some(tb)) => ta
                    .cmp(tb)
                    .then_with(|| a.file_name.to_lowercase().cmp(&b.file_name.to_lowercase())),
                (Some(_), None) => std::cmp::Ordering::Less,
                (None, Some(_)) => std::cmp::Ordering::Greater,
                (None, None) => a.file_name.to_lowercase().cmp(&b.file_name.to_lowercase()),
            }
        });

        let attempted = records_to_insert.len();
        let kw_by_id: std::collections::HashMap<String, Vec<String>> = records_to_insert
            .iter()
            .filter(|r| !r.keywords.is_empty())
            .map(|r| (r.id.clone(), r.keywords.clone()))
            .collect();
        let mut imported_photos = self.db.insert_photos_batch(&records_to_insert)?;
        for photo in &mut imported_photos {
            if let Some(kws) = kw_by_id.get(&photo.id) {
                if let Ok(updated) = self.db.replace_photo_keywords(&photo.id, kws) {
                    *photo = updated;
                }
            }
        }
        skipped_count += attempted.saturating_sub(imported_photos.len());

        imported_photos.sort_by(|a, b| {
            let a_key = a.captured_at.as_deref().unwrap_or(a.imported_at.as_str());
            let b_key = b.captured_at.as_deref().unwrap_or(b.imported_at.as_str());
            b_key
                .cmp(a_key)
                .then_with(|| b.imported_at.cmp(&a.imported_at))
                .then_with(|| a.file_name.cmp(&b.file_name))
        });

        if !imported_photos.is_empty() {
            imaging::perceptual_hash::preindex_photos_dhash_background(
                self.db.db_path().to_path_buf(),
                self.cache_dir.clone(),
                imported_photos.clone(),
            );
        }

        Ok(ImportFolderResult {
            imported_count: imported_photos.len(),
            skipped_count,
            photos: imported_photos,
        })
    }

    /// Imports a single local photo file (used by Google Photos Picker & `.CR3` Vault upgrade).
    /// Returns `Ok(None)` if the canonical path is already in the catalog.
    pub fn import_single_file(&self, path: &Path) -> Result<Option<PhotoRecord>, String> {
        if !path.is_file() {
            return Err(format!("File does not exist: '{}'", path.display()));
        }
        let format = imaging::supported_format_for_path(path)
            .ok_or_else(|| format!("Unsupported photo format: '{}'", path.display()))?;
        let canonical_file_path = imaging::normalize_path(path);
        let known_paths = self.db.list_master_file_paths()?;
        if known_paths.contains(&canonical_file_path) {
            return Ok(None);
        }
        let (width, height) = imaging::read_image_dimensions(path)?;
        if width == 0 || height == 0 {
            return Err("Image has zero dimensions".to_string());
        }
        let file_size = fs::metadata(path)
            .map(|m| m.len())
            .map_err(|e| format!("Failed reading file metadata: {}", e))?;
        let (exif, captured_at) = imaging::extract_exif(path);
        let file_name = path
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| canonical_file_path.clone());
        let parent_folder = path
            .parent()
            .map(imaging::normalize_path)
            .unwrap_or_default();

        let mut record = PhotoRecord {
            id: Uuid::new_v4().to_string(),
            file_path: canonical_file_path,
            file_name,
            folder_path: parent_folder,
            width,
            height,
            file_size,
            format: format.to_string(),
            captured_at,
            imported_at: Utc::now().to_rfc3339(),
            rating: 0,
            flag: Flag::None,
            color_label: ColorLabel::None,
            exif,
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
        apply_xmp_sidecar_if_present(&mut record);
        let kws = record.keywords.clone();
        let mut inserted = self.db.insert_photos_batch(&[record])?;
        let Some(mut photo) = inserted.pop() else {
            return Ok(None);
        };
        if !kws.is_empty() {
            if let Ok(updated) = self.db.replace_photo_keywords(&photo.id, &kws) {
                photo = updated;
            }
        }
        imaging::perceptual_hash::preindex_photos_dhash_background(
            self.db.db_path().to_path_buf(),
            self.cache_dir.clone(),
            vec![photo.clone()],
        );
        Ok(Some(photo))
    }

    pub fn list_photos(
        &self,
        filter: Option<ListPhotosFilter>,
    ) -> Result<Vec<PhotoRecord>, String> {
        self.db.list_photos(filter.as_ref())
    }

    pub fn get_photo_thumbnail(&self, photo_id: &str) -> Result<ImageDataResponse, String> {
        let photo = self.get_photo_or_err(photo_id)?;
        imaging::get_or_generate_thumbnail(&photo, &self.cache_dir)
    }

    pub fn get_photo_thumbnail_fast(&self, photo_id: &str) -> Result<ImageDataResponse, String> {
        let photo = self.get_photo_or_err(photo_id)?;
        imaging::get_or_generate_thumbnail_fast(&photo, &self.cache_dir)
    }

    pub fn get_photo_preview(&self, photo_id: &str) -> Result<ImageDataResponse, String> {
        let photo = self.get_photo_or_err(photo_id)?;
        #[cfg(any(target_os = "android", target_os = "ios"))]
        let fullres_cache = None;
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        let fullres_cache = Some(&self.fullres_cache);
        imaging::get_or_generate_preview_with_cache(
            &photo,
            &self.cache_dir,
            true,
            fullres_cache,
        )
    }

    pub fn get_photo_preview_fast(&self, photo_id: &str) -> Result<ImageDataResponse, String> {
        let photo = self.get_photo_or_err(photo_id)?;
        #[cfg(any(target_os = "android", target_os = "ios"))]
        let fullres_cache = None;
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        let fullres_cache = Some(&self.fullres_cache);
        imaging::get_or_generate_preview_with_cache(
            &photo,
            &self.cache_dir,
            false,
            fullres_cache,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn get_photo_fullres_region(
        &self,
        photo_id: &str,
        norm_x: f64,
        norm_y: f64,
        norm_w: f64,
        norm_h: f64,
        target_max_edge: u32,
    ) -> Result<FullResRegionResponse, String> {
        let photo = self.get_photo_or_err(photo_id)?;
        self.fullres_cache.render_fullres_region(
            &self.cache_dir,
            &photo.id,
            Path::new(&photo.file_path),
            norm_x,
            norm_y,
            norm_w,
            norm_h,
            target_max_edge,
        )
    }

    pub fn evict_fullres_decode_cache(&self) -> Result<(), String> {
        self.fullres_cache.evict_all();
        Ok(())
    }

    pub fn update_photo_metadata(
        &self,
        photo_id: &str,
        patch: PhotoMetadataPatch,
    ) -> Result<PhotoRecord, String> {
        self.db.update_photo_metadata(photo_id, &patch)
    }

    pub fn delete_photo_from_catalog(&self, photo_id: &str) -> Result<bool, String> {
        let deleted = self.db.delete_photo(photo_id)?;
        if deleted {
            imaging::cleanup_photo_cache(&self.cache_dir, photo_id);
        }
        Ok(deleted)
    }

    pub fn restore_photo_to_catalog(&self, photo_id: &str) -> Result<Option<PhotoRecord>, String> {
        self.db.restore_photo(photo_id)
    }

    pub fn create_virtual_copy(
        &self,
        photo_id: &str,
        copy_name: Option<String>,
    ) -> Result<PhotoRecord, String> {
        self.db.create_virtual_copy(photo_id, copy_name.as_deref())
    }

    pub fn update_photo_iptc_batch(
        &self,
        photo_ids: Vec<String>,
        iptc: IptcMetadata,
    ) -> Result<Vec<PhotoRecord>, String> {
        self.db.update_photo_iptc_batch(&photo_ids, &iptc)
    }

    pub fn scan_catalog_duplicates_and_integrity(
        &self,
        max_hamming_distance: Option<u32>,
    ) -> Result<CatalogScanReport, String> {
        let photos = self.db.list_photos(None)?;
        Ok(
            imaging::perceptual_hash::scan_catalog_duplicates_and_integrity_cached(
                &photos,
                &self.cache_dir,
                max_hamming_distance,
                Some(&self.db),
            ),
        )
    }

    pub fn shift_capture_time_batch(
        &self,
        input: ShiftCaptureTimeInput,
    ) -> Result<ShiftCaptureTimeResult, String> {
        self.db.shift_capture_time_batch(&input)
    }

    pub fn stack_photos(&self, photo_ids: Vec<String>) -> Result<StackOperationResult, String> {
        self.db.stack_photos(&photo_ids)
    }

    pub fn unstack_photos(&self, stack_id: &str) -> Result<StackOperationResult, String> {
        self.db.unstack_photos(stack_id)
    }

    pub fn auto_stack_by_capture_time(
        &self,
        threshold_seconds: Option<u32>,
    ) -> Result<AutoStackResult, String> {
        self.db.auto_stack_by_capture_time(threshold_seconds)
    }
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub fn get_background_cache_status() -> crate::imaging::cull_scan::BackgroundCacheStatus {
    crate::imaging::cull_scan::get_background_cache_status()
}

#[cfg(feature = "desktop")]
super::tauri_blocking_commands! {
    import_folder(folder_path: String) -> ImportFolderResult, "Import" => |s| s.import_folder(&folder_path);
    list_photos(filter: Option<ListPhotosFilter>) -> Vec<PhotoRecord>, "List photos" => |s| s.list_photos(filter);
    get_photo_thumbnail(photo_id: String) -> ImageDataResponse, "Thumbnail generation" => |s| s.get_photo_thumbnail_fast(&photo_id);
    get_photo_preview(photo_id: String) -> ImageDataResponse, "Preview generation" => |s| s.get_photo_preview_fast(&photo_id);
    get_photo_fullres_region(
        photo_id: String,
        norm_x: f64,
        norm_y: f64,
        norm_w: f64,
        norm_h: f64,
        target_max_edge: u32,
    ) -> FullResRegionResponse, "Full-res region render" => |s| s.get_photo_fullres_region(&photo_id, norm_x, norm_y, norm_w, norm_h, target_max_edge);
    evict_fullres_decode_cache() -> (), "Evict full-res decode cache" => |s| s.evict_fullres_decode_cache();
    update_photo_metadata(photo_id: String, patch: PhotoMetadataPatch) -> PhotoRecord, "Update metadata" => |s| s.update_photo_metadata(&photo_id, patch);
    delete_photo_from_catalog(photo_id: String) -> bool, "Delete photo" => |s| s.delete_photo_from_catalog(&photo_id);
    restore_photo_to_catalog(photo_id: String) -> Option<PhotoRecord>, "Restore photo" => |s| s.restore_photo_to_catalog(&photo_id);
    create_virtual_copy(photo_id: String, copy_name: Option<String>) -> PhotoRecord, "Create virtual copy" => |s| s.create_virtual_copy(&photo_id, copy_name);
    update_photo_iptc_batch(photo_ids: Vec<String>, iptc: IptcMetadata) -> Vec<PhotoRecord>, "Update IPTC batch" => |s| s.update_photo_iptc_batch(photo_ids, iptc);
    scan_catalog_duplicates_and_integrity(max_hamming_distance: Option<u32>) -> CatalogScanReport, "Scan catalog duplicates" => |s| s.scan_catalog_duplicates_and_integrity(max_hamming_distance);
    shift_capture_time_batch(input: ShiftCaptureTimeInput) -> ShiftCaptureTimeResult, "Shift capture time batch" => |s| s.shift_capture_time_batch(input);
    stack_photos(photo_ids: Vec<String>) -> StackOperationResult, "Stack photos" => |s| s.stack_photos(photo_ids);
    unstack_photos(stack_id: String) -> StackOperationResult, "Unstack photos" => |s| s.unstack_photos(&stack_id);
    auto_stack_by_capture_time(threshold_seconds: Option<u32>) -> AutoStackResult, "Auto-stack by capture time" => |s| s.auto_stack_by_capture_time(threshold_seconds);
}
