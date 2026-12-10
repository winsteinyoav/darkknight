//! Safe OS Recycle Bin / Trash execution for catalog photos (`v0.75.0`).
//!
//! Security & Safety invariants:
//! - Accepts ONLY catalog `photo_ids` (never arbitrary file paths from IPC).
//! - NEVER calls `std::fs::remove_file` (permanent deletion is forbidden).
//! - Rejects non-local schemes, UNC network shares, directories, symlinks, and files
//!   still referenced by active virtual copies outside the batch.
//! - Hard-deletes the SQLite row & disk cache ONLY AFTER OS Trash succeeds.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::PathBuf;

use super::CatalogService;
use crate::imaging;
use crate::models::{PhotoRecord, TrashPhotoFailure, TrashPhotosResult};

const MAX_TRASH_BATCH_SIZE: usize = 5000;

fn dedup_and_cap_photo_ids(photo_ids: Vec<String>) -> Vec<String> {
    let mut unique_ids = Vec::new();
    let mut seen = HashSet::new();
    for id in photo_ids {
        let trimmed = id.trim();
        if !trimmed.is_empty() && seen.insert(trimmed.to_string()) {
            unique_ids.push(trimmed.to_string());
            if unique_ids.len() >= MAX_TRASH_BATCH_SIZE {
                break;
            }
        }
    }
    unique_ids
}

fn trash_failure(photo_id: String, file_name: String, error: impl Into<String>) -> TrashPhotoFailure {
    TrashPhotoFailure {
        photo_id,
        file_name,
        error: error.into(),
    }
}

fn is_non_local_path(fp: &str) -> bool {
    fp.is_empty()
        || fp.starts_with("demo://")
        || fp.starts_with("browser://")
        || fp.starts_with("http://")
        || fp.starts_with("https://")
}

/// Moves unique physical disk paths to the OS Recycle Bin / Trash on a fresh STA-clean
/// thread so Win32 COM never collides with Tokio/WebView2.
fn move_paths_to_os_trash(
    unique_paths: Vec<PathBuf>,
) -> Result<HashMap<PathBuf, Result<(), String>>, String> {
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
    .map_err(|_| "OS Trash worker thread panicked".to_string())
}

impl CatalogService {
    fn validate_photo_for_trash(
        &self,
        id: &str,
        id_set: &HashSet<String>,
    ) -> Result<Result<(PhotoRecord, PathBuf, u64), TrashPhotoFailure>, String> {
        let Some(photo) = self.db.get_photo(id)? else {
            return Ok(Err(trash_failure(
                id.to_string(),
                id.to_string(),
                "Photo not found in catalog",
            )));
        };

        let fp = photo.file_path.trim();
        if is_non_local_path(fp) {
            return Ok(Err(trash_failure(
                photo.id,
                photo.file_name,
                "Non-local photo cannot be moved to OS Trash",
            )));
        }

        #[cfg(windows)]
        if fp.starts_with(r"\\") || fp.starts_with("//") {
            return Ok(Err(trash_failure(
                photo.id,
                photo.file_name,
                "Cannot move network share files to Recycle Bin; original file was not deleted",
            )));
        }

        // Virtual copy & shared backing-file protection
        let other_refs = self.db.find_other_active_refs_for_path(
            &photo.id,
            &photo.file_path,
            photo.parent_photo_id.as_deref(),
        )?;
        if other_refs.iter().any(|r| !id_set.contains(r)) {
            return Ok(Err(trash_failure(
                photo.id,
                photo.file_name,
                "Photo has active virtual copies; remove or include all copies before trashing the original file",
            )));
        }

        let path = PathBuf::from(&photo.file_path);
        let meta = match fs::symlink_metadata(&path) {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                return Ok(Err(trash_failure(
                    photo.id,
                    photo.file_name,
                    "Source file not found on disk",
                )));
            }
            Err(e) => {
                return Ok(Err(trash_failure(
                    photo.id,
                    photo.file_name,
                    format!("Cannot inspect file: {}", e),
                )));
            }
        };
        if !meta.file_type().is_file() {
            return Ok(Err(trash_failure(
                photo.id,
                photo.file_name,
                "Refusing to trash symlink or directory",
            )));
        }

        let bytes = if meta.len() > 0 { meta.len() } else { photo.file_size };
        Ok(Ok((photo, path, bytes)))
    }

    /// Safely moves confirmed catalog photos to the OS Recycle Bin / Trash (`trash` crate).
    pub fn trash_photos_from_disk(
        &self,
        photo_ids: Vec<String>,
    ) -> Result<TrashPhotosResult, String> {
        let unique_ids = dedup_and_cap_photo_ids(photo_ids);
        if unique_ids.is_empty() {
            return Ok(TrashPhotosResult {
                trashed_ids: Vec::new(),
                failed: Vec::new(),
                freed_bytes: 0,
            });
        }

        // Abort active background pre-indexer jobs so Windows file handles are not held open,
        // without permanently disabling background pre-indexing for future imports.
        crate::imaging::cull_scan::abort_active_background_cache_jobs();

        let id_set: HashSet<String> = unique_ids.iter().cloned().collect();
        let mut trashed_ids = Vec::new();
        let mut failed = Vec::new();
        let mut freed_bytes: u64 = 0;

        let mut validated: Vec<(PhotoRecord, PathBuf, u64)> = Vec::new();
        for id in &unique_ids {
            match self.validate_photo_for_trash(id, &id_set)? {
                Ok(entry) => validated.push(entry),
                Err(failure) => failed.push(failure),
            }
        }

        if validated.is_empty() {
            return Ok(TrashPhotosResult {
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

        let path_results = move_paths_to_os_trash(unique_paths)?;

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
                    failed.push(trash_failure(photo.id, photo.file_name, err.clone()));
                }
                None => {
                    failed.push(trash_failure(
                        photo.id,
                        photo.file_name,
                        "Trash operation did not complete for file",
                    ));
                }
            }
        }

        Ok(TrashPhotosResult {
            trashed_ids,
            failed,
            freed_bytes,
        })
    }

    /// Removes catalog rows and cached thumbnails for photos that were ALREADY confirmed
    /// trashed by an external OS Trash sheet (e.g. Android 11+ `MediaStore.createTrashRequest()`).
    pub fn finalize_external_trash(
        &self,
        photo_ids: Vec<String>,
    ) -> Result<TrashPhotosResult, String> {
        let unique_ids = dedup_and_cap_photo_ids(photo_ids);
        let mut trashed_ids = Vec::new();
        let mut failed = Vec::new();
        let mut freed_bytes: u64 = 0;

        for id in unique_ids {
            match self.db.get_photo(&id)? {
                Some(photo) => {
                    let _ = self.db.hard_delete_photo(&photo.id);
                    imaging::cleanup_photo_cache(&self.cache_dir, &photo.id);
                    freed_bytes = freed_bytes.saturating_add(photo.file_size);
                    trashed_ids.push(photo.id);
                }
                None => {
                    failed.push(trash_failure(id.clone(), id, "Photo not found in catalog"));
                }
            }
        }

        Ok(TrashPhotosResult {
            trashed_ids,
            failed,
            freed_bytes,
        })
    }
}

#[cfg(feature = "desktop")]
super::tauri_blocking_commands! {
    trash_photos_from_disk(photo_ids: Vec<String>) -> TrashPhotosResult, "Trash photos" => |s| s.trash_photos_from_disk(photo_ids);
    finalize_external_trash(photo_ids: Vec<String>) -> TrashPhotosResult, "Finalize external trash" => |s| s.finalize_external_trash(photo_ids);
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
