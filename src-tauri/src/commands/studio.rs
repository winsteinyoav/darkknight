use std::collections::HashSet;
use std::fs;
use std::path::Path;

use chrono::Utc;
use rayon::prelude::*;
#[cfg(feature = "desktop")]
use tauri::State;
use uuid::Uuid;

use super::CatalogService;
#[cfg(feature = "desktop")]
use super::{run_blocking, AppState};
use crate::imaging;
use crate::imaging::exposure_fusion::{fuse_exposure_bracket, ExposureFusionConfig};
use crate::models::{
    BatchXmpExportItem, BatchXmpExportResult, CatalogBackupResult, CatalogRestoreResult,
    CollectionPhotosInput, CollectionRecord, CreateCollectionInput, CreateSmartCollectionInput,
    EditSettings, KeywordRecord, PhotoMetadataPatch, PhotoRecord, SmartCollectionRecord,
    XmpSidecarResult,
};
use crate::xmp;

impl CatalogService {
    pub fn list_collections(&self) -> Result<Vec<CollectionRecord>, String> {
        self.db.list_collections()
    }

    pub fn create_collection(
        &self,
        input: CreateCollectionInput,
    ) -> Result<CollectionRecord, String> {
        self.db.create_collection(&input)
    }

    pub fn delete_collection(&self, collection_id: &str) -> Result<bool, String> {
        self.db.delete_collection(collection_id)
    }

    pub fn add_to_collection(
        &self,
        input: CollectionPhotosInput,
    ) -> Result<CollectionRecord, String> {
        self.db.add_to_collection(&input)
    }

    pub fn remove_from_collection(
        &self,
        input: CollectionPhotosInput,
    ) -> Result<CollectionRecord, String> {
        self.db.remove_from_collection(&input)
    }

    pub fn list_keywords(&self) -> Result<Vec<KeywordRecord>, String> {
        self.db.list_keywords()
    }

    pub fn add_keywords(
        &self,
        photo_id: &str,
        keywords: Vec<String>,
    ) -> Result<PhotoRecord, String> {
        self.db.add_keywords(photo_id, &keywords)
    }

    pub fn remove_keyword(&self, photo_id: &str, keyword: &str) -> Result<PhotoRecord, String> {
        self.db.remove_keyword(photo_id, keyword)
    }

    pub fn list_smart_collections(&self) -> Result<Vec<SmartCollectionRecord>, String> {
        self.db.list_smart_collections()
    }

    pub fn create_smart_collection(
        &self,
        input: CreateSmartCollectionInput,
    ) -> Result<SmartCollectionRecord, String> {
        self.db.create_smart_collection(&input)
    }

    pub fn delete_smart_collection(&self, smart_collection_id: &str) -> Result<bool, String> {
        self.db.delete_smart_collection(smart_collection_id)
    }

    pub fn export_xmp_sidecar(&self, photo_id: &str) -> Result<XmpSidecarResult, String> {
        let photo = self.get_photo_or_err(photo_id)?;
        xmp::export_xmp_sidecar(&photo)
    }

    pub fn import_xmp_sidecar(
        &self,
        photo_id: &str,
        xmp_xml: Option<String>,
    ) -> Result<PhotoRecord, String> {
        let photo = self.get_photo_or_err(photo_id)?;
        let parsed = xmp::read_and_parse_xmp_sidecar(&photo, xmp_xml.as_deref())?;

        if parsed.rating.is_some() || parsed.color_label.is_some() {
            let patch = PhotoMetadataPatch {
                rating: parsed.rating.map(|r| r as i32),
                flag: None,
                color_label: parsed.color_label,
            };
            self.db.update_photo_metadata(photo_id, &patch)?;
        }

        if let Some(ref edits) = parsed.edits {
            self.db.update_photo_edits(photo_id, edits)?;
        }

        if let Some(ref iptc) = parsed.iptc {
            self.db
                .update_photo_iptc_batch(&[photo_id.to_string()], iptc)?;
        }

        if parsed.has_keywords_section {
            return self.db.replace_photo_keywords(photo_id, &parsed.keywords);
        }

        self.db
            .get_photo(photo_id)?
            .ok_or_else(|| format!("Photo '{}' not found after XMP import", photo_id))
    }

    pub fn backup_catalog(&self, dest_path: &str) -> Result<CatalogBackupResult, String> {
        let trimmed = dest_path.trim();
        if trimmed.is_empty() {
            return Err("Backup destination path cannot be empty".to_string());
        }
        self.db.backup_catalog_to_path(Path::new(trimmed))
    }

    pub fn restore_catalog(&self, source_path: &str) -> Result<CatalogRestoreResult, String> {
        let trimmed = source_path.trim();
        if trimmed.is_empty() {
            return Err("Restore source path cannot be empty".to_string());
        }
        self.db.restore_catalog_from_path(Path::new(trimmed))
    }

    pub fn export_xmp_sidecars_batch(
        &self,
        photo_ids: Vec<String>,
    ) -> Result<BatchXmpExportResult, String> {
        let resolved: Vec<(String, Result<PhotoRecord, String>)> = photo_ids
            .into_iter()
            .map(|id| {
                let res = self.get_photo_or_err(&id);
                (id, res)
            })
            .collect();

        // Check whether all target XMP paths are distinct so parallel writes never race
        // on the same sidecar file (e.g. when a master and virtual copy are both selected).
        let mut seen_paths = HashSet::with_capacity(resolved.len());
        let mut has_duplicate_target = false;
        for (_, photo_res) in &resolved {
            if let Ok(photo) = photo_res {
                let target = xmp::sidecar_path_for_photo(&photo.file_path)
                    .to_string_lossy()
                    .to_ascii_lowercase();
                if !seen_paths.insert(target) {
                    has_duplicate_target = true;
                    break;
                }
            }
        }

        let write_one =
            |(photo_id, photo_res): (String, Result<PhotoRecord, String>)| -> BatchXmpExportItem {
                match photo_res {
                    Ok(photo) => match xmp::export_xmp_sidecar(&photo) {
                        Ok(sidecar) => BatchXmpExportItem {
                            photo_id,
                            xmp_path: Some(sidecar.xmp_path),
                            success: true,
                            error: None,
                        },
                        Err(err) => BatchXmpExportItem {
                            photo_id,
                            xmp_path: None,
                            success: false,
                            error: Some(err),
                        },
                    },
                    Err(err) => BatchXmpExportItem {
                        photo_id,
                        xmp_path: None,
                        success: false,
                        error: Some(err),
                    },
                }
            };

        let items: Vec<BatchXmpExportItem> = if has_duplicate_target {
            resolved.into_iter().map(write_one).collect()
        } else {
            resolved.into_par_iter().map(write_one).collect()
        };

        let total_count = items.len();
        let succeeded_count = items.iter().filter(|item| item.success).count();
        let failed_count = total_count.saturating_sub(succeeded_count);

        Ok(BatchXmpExportResult {
            total_count,
            succeeded_count,
            failed_count,
            items,
        })
    }

    pub fn merge_hdr_bracket(
        &self,
        photo_ids: &[String],
        align: Option<bool>,
    ) -> Result<PhotoRecord, String> {
        if photo_ids.len() < 2 {
            return Err(format!(
                "Merge HDR requires at least 2 photos, got {}",
                photo_ids.len()
            ));
        }

        let mut sources = Vec::with_capacity(photo_ids.len());
        for photo_id in photo_ids {
            sources.push(self.get_photo_or_err(photo_id)?);
        }
        let first = &sources[0];

        let decoded: Vec<image::DynamicImage> = sources
            .par_iter()
            .map(|photo| imaging::open_dynamic_image(Path::new(&photo.file_path)))
            .collect::<Result<Vec<_>, String>>()?;
        let refs: Vec<&image::DynamicImage> = decoded.iter().collect();

        let config = ExposureFusionConfig {
            align_frames: align.unwrap_or(true),
            ..ExposureFusionConfig::default()
        };
        let fused = fuse_exposure_bracket(&refs, config)?;
        drop(decoded);

        let out_w = fused.width();
        let out_h = fused.height();
        let png_bytes = imaging::encode_png_bytes(&fused)?;
        drop(fused);

        let first_path = Path::new(&first.file_path);
        let stem = first_path
            .file_stem()
            .and_then(|s| s.to_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("photo");
        let new_id = Uuid::new_v4().to_string();
        let short_uuid: String = new_id.chars().take(8).collect();
        let file_name = format!("{}_HDR_{}.png", stem, short_uuid);

        let primary_dir = first_path
            .parent()
            .filter(|p| !p.as_os_str().is_empty() && p.exists())
            .map(Path::to_path_buf)
            .unwrap_or_else(|| std::env::temp_dir().join("darkknight_hdr"));
        let primary_dest = primary_dir.join(&file_name);

        let dest_path = if fs::create_dir_all(&primary_dir).is_ok()
            && imaging::write_bytes_atomically(&primary_dest, &png_bytes).is_ok()
        {
            primary_dest
        } else {
            let fallback_dir = std::env::temp_dir().join("darkknight_hdr");
            fs::create_dir_all(&fallback_dir).map_err(|e| {
                format!(
                    "Failed to create fallback HDR directory '{}': {}",
                    fallback_dir.display(),
                    e
                )
            })?;
            let fallback_dest = fallback_dir.join(&file_name);
            imaging::write_bytes_atomically(&fallback_dest, &png_bytes)?;
            fallback_dest
        };

        let file_size = fs::metadata(&dest_path)
            .map(|m| m.len())
            .unwrap_or(png_bytes.len() as u64);
        let canonical_dest = imaging::normalize_path(&dest_path);
        let resolved_name = dest_path
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or(file_name);
        let folder_path = dest_path
            .parent()
            .map(imaging::normalize_path)
            .unwrap_or_else(|| first.folder_path.clone());

        let record = PhotoRecord {
            id: new_id,
            file_path: canonical_dest,
            file_name: resolved_name,
            folder_path,
            width: out_w,
            height: out_h,
            file_size,
            format: "png".to_string(),
            captured_at: first.captured_at.clone(),
            imported_at: Utc::now().to_rfc3339(),
            rating: first.rating,
            flag: first.flag,
            color_label: first.color_label,
            exif: first.exif.clone(),
            edits: EditSettings::default(),
            is_virtual_copy: false,
            parent_photo_id: None,
            copy_name: None,
            keywords: Vec::new(),
            iptc: first.iptc.clone(),
            stack_id: None,
            stack_order: 0,
        };

        let inserted = self.db.insert_photo_if_new(&record)?;
        if !inserted {
            return Err("Merged HDR photo path already exists in catalog".to_string());
        }

        if !first.keywords.is_empty() {
            self.db.add_keywords(&record.id, &first.keywords)
        } else {
            Ok(record)
        }
    }
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn list_collections(state: State<'_, AppState>) -> Result<Vec<CollectionRecord>, String> {
    run_blocking(state, "List collections", |svc| svc.list_collections()).await
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn create_collection(
    state: State<'_, AppState>,
    input: CreateCollectionInput,
) -> Result<CollectionRecord, String> {
    run_blocking(state, "Create collection", move |svc| {
        svc.create_collection(input)
    })
    .await
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn delete_collection(
    state: State<'_, AppState>,
    collection_id: String,
) -> Result<bool, String> {
    run_blocking(state, "Delete collection", move |svc| {
        svc.delete_collection(&collection_id)
    })
    .await
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn add_to_collection(
    state: State<'_, AppState>,
    input: CollectionPhotosInput,
) -> Result<CollectionRecord, String> {
    run_blocking(state, "Add to collection", move |svc| {
        svc.add_to_collection(input)
    })
    .await
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn remove_from_collection(
    state: State<'_, AppState>,
    input: CollectionPhotosInput,
) -> Result<CollectionRecord, String> {
    run_blocking(state, "Remove from collection", move |svc| {
        svc.remove_from_collection(input)
    })
    .await
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn list_keywords(state: State<'_, AppState>) -> Result<Vec<KeywordRecord>, String> {
    run_blocking(state, "List keywords", |svc| svc.list_keywords()).await
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn add_keywords(
    state: State<'_, AppState>,
    photo_id: String,
    keywords: Vec<String>,
) -> Result<PhotoRecord, String> {
    run_blocking(state, "Add keywords", move |svc| {
        svc.add_keywords(&photo_id, keywords)
    })
    .await
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn remove_keyword(
    state: State<'_, AppState>,
    photo_id: String,
    keyword: String,
) -> Result<PhotoRecord, String> {
    run_blocking(state, "Remove keyword", move |svc| {
        svc.remove_keyword(&photo_id, &keyword)
    })
    .await
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn list_smart_collections(
    state: State<'_, AppState>,
) -> Result<Vec<SmartCollectionRecord>, String> {
    run_blocking(state, "List smart collections", |svc| {
        svc.list_smart_collections()
    })
    .await
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn create_smart_collection(
    state: State<'_, AppState>,
    input: CreateSmartCollectionInput,
) -> Result<SmartCollectionRecord, String> {
    run_blocking(state, "Create smart collection", move |svc| {
        svc.create_smart_collection(input)
    })
    .await
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn delete_smart_collection(
    state: State<'_, AppState>,
    smart_collection_id: String,
) -> Result<bool, String> {
    run_blocking(state, "Delete smart collection", move |svc| {
        svc.delete_smart_collection(&smart_collection_id)
    })
    .await
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn export_xmp_sidecar(
    state: State<'_, AppState>,
    photo_id: String,
) -> Result<XmpSidecarResult, String> {
    run_blocking(state, "Export XMP sidecar", move |svc| {
        svc.export_xmp_sidecar(&photo_id)
    })
    .await
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn import_xmp_sidecar(
    state: State<'_, AppState>,
    photo_id: String,
    xmp_xml: Option<String>,
) -> Result<PhotoRecord, String> {
    run_blocking(state, "Import XMP sidecar", move |svc| {
        svc.import_xmp_sidecar(&photo_id, xmp_xml)
    })
    .await
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn backup_catalog(
    state: State<'_, AppState>,
    dest_path: String,
) -> Result<CatalogBackupResult, String> {
    run_blocking(state, "Backup catalog", move |svc| {
        svc.backup_catalog(&dest_path)
    })
    .await
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn restore_catalog(
    state: State<'_, AppState>,
    source_path: String,
) -> Result<CatalogRestoreResult, String> {
    run_blocking(state, "Restore catalog", move |svc| {
        svc.restore_catalog(&source_path)
    })
    .await
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn export_xmp_sidecars_batch(
    state: State<'_, AppState>,
    photo_ids: Vec<String>,
) -> Result<BatchXmpExportResult, String> {
    run_blocking(state, "Export XMP sidecars batch", move |svc| {
        svc.export_xmp_sidecars_batch(photo_ids)
    })
    .await
}
