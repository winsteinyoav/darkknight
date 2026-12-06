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
    AutoStackResult, CatalogScanReport, ColorLabel, EditSettings, Flag, ImageDataResponse,
    ImportFolderResult, IptcMetadata, ListPhotosFilter, PhotoMetadataPatch, PhotoRecord,
    ShiftCaptureTimeInput, ShiftCaptureTimeResult, StackOperationResult,
};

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
                };
                // v0.58.0: Auto-ingest adjacent `.xmp` sidecar on folder import when present
                let xmp_path = crate::xmp::sidecar_path_for_photo(&record.file_path);
                if xmp_path.is_file() {
                    if let Ok(parsed) = crate::xmp::read_and_parse_xmp_sidecar(&record, None) {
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
        };
        let xmp_path = crate::xmp::sidecar_path_for_photo(&record.file_path);
        if xmp_path.is_file() {
            if let Ok(parsed) = crate::xmp::read_and_parse_xmp_sidecar(&record, None) {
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
        imaging::get_or_generate_preview(&photo, &self.cache_dir)
    }

    pub fn get_photo_preview_fast(&self, photo_id: &str) -> Result<ImageDataResponse, String> {
        let photo = self.get_photo_or_err(photo_id)?;
        imaging::get_or_generate_preview_fast(&photo, &self.cache_dir)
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

    /// Safely moves confirmed catalog photos to the OS Recycle Bin / Trash (`trash` crate).
    ///
    /// Security & Safety invariants:
    /// - Accepts ONLY catalog `photo_ids` (never arbitrary file paths from IPC).
    /// - NEVER calls `std::fs::remove_file` (permanent deletion is forbidden).
    /// - Rejects non-local schemes, UNC network shares, directories, symlinks, and files
    ///   still referenced by active virtual copies outside the batch.
    /// - Hard-deletes the SQLite row & disk cache ONLY AFTER OS Trash succeeds.
    pub fn trash_photos_from_disk(
        &self,
        photo_ids: Vec<String>,
    ) -> Result<crate::models::TrashPhotosResult, String> {
        use std::collections::{HashMap, HashSet};
        use std::fs;
        use std::path::PathBuf;

        let mut unique_ids = Vec::new();
        let mut seen = HashSet::new();
        for id in photo_ids {
            let trimmed = id.trim();
            if !trimmed.is_empty() && seen.insert(trimmed.to_string()) {
                unique_ids.push(trimmed.to_string());
                if unique_ids.len() >= 5000 {
                    break;
                }
            }
        }
        if unique_ids.is_empty() {
            return Ok(crate::models::TrashPhotosResult {
                trashed_ids: Vec::new(),
                failed: Vec::new(),
                freed_bytes: 0,
            });
        }

        // Stop background dHash pre-indexer so Windows file handles are not held open
        crate::imaging::cull_scan::cancel_background_cache_worker();

        let id_set: HashSet<String> = unique_ids.iter().cloned().collect();
        let mut trashed_ids = Vec::new();
        let mut failed = Vec::new();
        let mut freed_bytes: u64 = 0;

        // Pre-validate each photo strictly via SQLite lookup & filesystem safety checks
        let mut validated: Vec<(PhotoRecord, PathBuf, u64)> = Vec::new();
        for id in &unique_ids {
            let photo = match self.db.get_photo(id)? {
                Some(p) => p,
                None => {
                    failed.push(crate::models::TrashPhotoFailure {
                        photo_id: id.clone(),
                        file_name: id.clone(),
                        error: "Photo not found in catalog".to_string(),
                    });
                    continue;
                }
            };

            let fp = photo.file_path.trim();
            if fp.is_empty()
                || fp.starts_with("demo://")
                || fp.starts_with("browser://")
                || fp.starts_with("http://")
                || fp.starts_with("https://")
            {
                failed.push(crate::models::TrashPhotoFailure {
                    photo_id: photo.id.clone(),
                    file_name: photo.file_name.clone(),
                    error: "Non-local photo cannot be moved to OS Trash".to_string(),
                });
                continue;
            }

            #[cfg(windows)]
            if fp.starts_with(r"\\") || fp.starts_with("//") {
                failed.push(crate::models::TrashPhotoFailure {
                    photo_id: photo.id.clone(),
                    file_name: photo.file_name.clone(),
                    error: "Cannot move network share files to Recycle Bin; original file was not deleted".to_string(),
                });
                continue;
            }

            // Virtual copy & shared backing-file protection
            let other_refs = self.db.find_other_active_refs_for_path(
                &photo.id,
                &photo.file_path,
                photo.parent_photo_id.as_deref(),
            )?;
            if other_refs.iter().any(|r| !id_set.contains(r)) {
                failed.push(crate::models::TrashPhotoFailure {
                    photo_id: photo.id.clone(),
                    file_name: photo.file_name.clone(),
                    error: "Photo has active virtual copies; remove or include all copies before trashing the original file".to_string(),
                });
                continue;
            }

            let path = PathBuf::from(&photo.file_path);
            let meta = match fs::symlink_metadata(&path) {
                Ok(m) => m,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    failed.push(crate::models::TrashPhotoFailure {
                        photo_id: photo.id.clone(),
                        file_name: photo.file_name.clone(),
                        error: "Source file not found on disk".to_string(),
                    });
                    continue;
                }
                Err(e) => {
                    failed.push(crate::models::TrashPhotoFailure {
                        photo_id: photo.id.clone(),
                        file_name: photo.file_name.clone(),
                        error: format!("Cannot inspect file: {}", e),
                    });
                    continue;
                }
            };
            if !meta.file_type().is_file() {
                failed.push(crate::models::TrashPhotoFailure {
                    photo_id: photo.id.clone(),
                    file_name: photo.file_name.clone(),
                    error: "Refusing to trash symlink or directory".to_string(),
                });
                continue;
            }

            let bytes = if meta.len() > 0 { meta.len() } else { photo.file_size };
            validated.push((photo, path, bytes));
        }

        if validated.is_empty() {
            return Ok(crate::models::TrashPhotosResult {
                trashed_ids,
                failed,
                freed_bytes,
            });
        }

        // Deduplicate physical disk paths (e.g. master + virtual copy both in same batch)
        let mut unique_paths: Vec<PathBuf> = Vec::new();
        let mut seen_paths: HashSet<String> = HashSet::new();
        for (photo, path, _) in &validated {
            if seen_paths.insert(photo.file_path.clone()) {
                unique_paths.push(path.clone());
            }
        }

        // Execute OS Trash on a fresh STA-clean thread so Win32 COM never collides with Tokio/WebView2
        let path_results: HashMap<PathBuf, Result<(), String>> =
            std::thread::spawn(move || -> HashMap<PathBuf, Result<(), String>> {
                let mut out = HashMap::with_capacity(unique_paths.len());
                #[cfg(not(any(target_os = "android", target_os = "ios")))]
                {
                    #[allow(unused_mut)]
                    let mut ctx = trash::TrashContext::new();
                    #[cfg(target_os = "macos")]
                    {
                        use trash::macos::{DeleteMethod, TrashContextExtMacos};
                        ctx.set_delete_method(DeleteMethod::NsFileManager);
                    }
                    for p in unique_paths {
                        let res = ctx.delete(&p).map_err(|e| {
                            format!(
                                "Could not move to Recycle Bin / Trash (removable, network, or locked drive — original file was NOT deleted): {}",
                                e
                            )
                        });
                        if res.is_ok() {
                            // Best-effort trash adjacent .xmp sidecar if regular file
                            let sidecar = crate::xmp::sidecar_path_for_photo(&p.to_string_lossy());
                            if let Ok(sm) = fs::symlink_metadata(&sidecar) {
                                if sm.file_type().is_file() {
                                    let _ = ctx.delete(&sidecar);
                                }
                            }
                        }
                        out.insert(p, res);
                    }
                }
                #[cfg(any(target_os = "android", target_os = "ios"))]
                {
                    for p in unique_paths {
                        out.insert(p, Err("OS Trash is unavailable on mobile".to_string()));
                    }
                }
                out
            })
            .join()
            .map_err(|_| "OS Trash worker thread panicked".to_string())?;

        let mut counted_paths: HashSet<String> = HashSet::new();
        for (photo, path, bytes) in validated {
            match path_results.get(&path) {
                Some(Ok(())) => {
                    let _ = self.db.hard_delete_photo(&photo.id);
                    imaging::cleanup_photo_cache(&self.cache_dir, &photo.id);
                    trashed_ids.push(photo.id);
                    if counted_paths.insert(photo.file_path) {
                        freed_bytes = freed_bytes.saturating_add(bytes);
                    }
                }
                Some(Err(err)) => {
                    failed.push(crate::models::TrashPhotoFailure {
                        photo_id: photo.id,
                        file_name: photo.file_name,
                        error: err.clone(),
                    });
                }
                None => {
                    failed.push(crate::models::TrashPhotoFailure {
                        photo_id: photo.id,
                        file_name: photo.file_name,
                        error: "Trash operation did not complete for file".to_string(),
                    });
                }
            }
        }

        Ok(crate::models::TrashPhotosResult {
            trashed_ids,
            failed,
            freed_bytes,
        })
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
    update_photo_metadata(photo_id: String, patch: PhotoMetadataPatch) -> PhotoRecord, "Update metadata" => |s| s.update_photo_metadata(&photo_id, patch);
    delete_photo_from_catalog(photo_id: String) -> bool, "Delete photo" => |s| s.delete_photo_from_catalog(&photo_id);
    restore_photo_to_catalog(photo_id: String) -> Option<PhotoRecord>, "Restore photo" => |s| s.restore_photo_to_catalog(&photo_id);
    trash_photos_from_disk(photo_ids: Vec<String>) -> crate::models::TrashPhotosResult, "Trash photos" => |s| s.trash_photos_from_disk(photo_ids);
    create_virtual_copy(photo_id: String, copy_name: Option<String>) -> PhotoRecord, "Create virtual copy" => |s| s.create_virtual_copy(&photo_id, copy_name);
    update_photo_iptc_batch(photo_ids: Vec<String>, iptc: IptcMetadata) -> Vec<PhotoRecord>, "Update IPTC batch" => |s| s.update_photo_iptc_batch(photo_ids, iptc);
    scan_catalog_duplicates_and_integrity(max_hamming_distance: Option<u32>) -> CatalogScanReport, "Scan catalog duplicates" => |s| s.scan_catalog_duplicates_and_integrity(max_hamming_distance);
    shift_capture_time_batch(input: ShiftCaptureTimeInput) -> ShiftCaptureTimeResult, "Shift capture time batch" => |s| s.shift_capture_time_batch(input);
    stack_photos(photo_ids: Vec<String>) -> StackOperationResult, "Stack photos" => |s| s.stack_photos(photo_ids);
    unstack_photos(stack_id: String) -> StackOperationResult, "Unstack photos" => |s| s.unstack_photos(&stack_id);
    auto_stack_by_capture_time(threshold_seconds: Option<u32>) -> AutoStackResult, "Auto-stack by capture time" => |s| s.auto_stack_by_capture_time(threshold_seconds);
}

#[cfg(test)]
mod trash_safety_tests {
    use super::super::CatalogService;
    use image::{ImageBuffer, Rgb};
    use tempfile::tempdir;

    fn write_tiny_png(path: &std::path::Path) {
        let img = ImageBuffer::from_pixel(8, 8, Rgb([120u8, 160u8, 200u8]));
        img.save(path).expect("save png");
    }

    #[test]
    fn trash_refuses_unknown_ids_missing_files_and_protects_virtual_copies() {
        let dir = tempdir().expect("tempdir");
        let photos_dir = dir.path().join("photos");
        std::fs::create_dir_all(&photos_dir).unwrap();
        let img_a = photos_dir.join("a.png");
        let img_b = photos_dir.join("b.png");
        write_tiny_png(&img_a);
        write_tiny_png(&img_b);

        let svc = CatalogService::new(dir.path().join("cat.db"), dir.path().join("cache"))
            .expect("svc");
        let imported = svc.import_folder(photos_dir.to_str().unwrap()).expect("import");
        assert_eq!(imported.imported_count, 2);

        let photo_a = imported.photos.iter().find(|p| p.file_name == "a.png").unwrap().clone();
        let photo_b = imported.photos.iter().find(|p| p.file_name == "b.png").unwrap().clone();

        // Create a virtual copy of photo_a -> trashing photo_a alone MUST be refused!
        let _vc = svc.create_virtual_copy(&photo_a.id, Some("Edit 1".into())).expect("vc");
        let res_vc = svc.trash_photos_from_disk(vec![photo_a.id.clone()]).expect("trash vc");
        assert!(res_vc.trashed_ids.is_empty());
        assert_eq!(res_vc.failed.len(), 1);
        assert!(res_vc.failed[0].error.contains("virtual copies"));
        assert!(img_a.exists(), "Master file MUST remain untouched when virtual copy exists");

        // Unknown / path-traversal ID MUST be refused safely
        let res_bad = svc
            .trash_photos_from_disk(vec!["../../../etc/passwd".to_string()])
            .expect("trash bad");
        assert!(res_bad.trashed_ids.is_empty());
        assert_eq!(res_bad.failed.len(), 1);

        // Missing file on disk MUST be reported as failed, never silently faked
        std::fs::remove_file(&img_b).unwrap();
        let res_missing = svc.trash_photos_from_disk(vec![photo_b.id.clone()]).expect("trash missing");
        assert!(res_missing.trashed_ids.is_empty());
        assert_eq!(res_missing.failed.len(), 1);
        assert!(res_missing.failed[0].error.contains("not found on disk"));
    }
}
