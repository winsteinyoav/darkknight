use std::fs;
use std::path::{Path, PathBuf};
use std::time::Instant;

use chrono::Utc;
#[cfg(feature = "desktop")]
use tauri::State;
use uuid::Uuid;

use super::CatalogService;
#[cfg(feature = "desktop")]
use super::{run_blocking, AppState};
use crate::imaging;
use crate::models::{
    BatchExportOptions, BatchExportResult, ContactSheetOptions, ContactSheetResult,
    CreateExportPresetInput, ExportOptions, ExportPresetRecord, ExportResult, PhotoRecord,
    SuperResolutionOptions, SuperResolutionResult,
};

impl CatalogService {
    pub fn export_photo(
        &self,
        photo_id: &str,
        options: ExportOptions,
    ) -> Result<ExportResult, String> {
        let photo = self.get_photo_or_err(photo_id)?;
        imaging::export_photo_file(&photo, &options)
    }

    pub fn export_batch(&self, options: BatchExportOptions) -> Result<BatchExportResult, String> {
        if options.photo_ids.is_empty() {
            return Err("Batch export requires at least one photoId".to_string());
        }
        let mut resolved = Vec::with_capacity(options.photo_ids.len());
        for photo_id in &options.photo_ids {
            let photo = self.db.get_photo(photo_id)?;
            resolved.push((photo_id.clone(), photo));
        }
        imaging::export_batch_files(&resolved, &options)
    }

    pub fn export_contact_sheet(
        &self,
        options: ContactSheetOptions,
    ) -> Result<ContactSheetResult, String> {
        if options.photo_ids.is_empty() {
            return Err("Contact sheet export requires at least one photoId".to_string());
        }
        let mut photos = Vec::with_capacity(options.photo_ids.len());
        for photo_id in &options.photo_ids {
            photos.push(self.get_photo_or_err(photo_id)?);
        }
        imaging::export_contact_sheet_to_file(&photos, &options)
    }

    pub fn list_export_presets(&self) -> Result<Vec<ExportPresetRecord>, String> {
        self.db.list_export_presets()
    }

    pub fn create_export_preset(
        &self,
        input: CreateExportPresetInput,
    ) -> Result<ExportPresetRecord, String> {
        self.db.create_export_preset(&input)
    }

    pub fn delete_export_preset(&self, preset_id: &str) -> Result<bool, String> {
        self.db.delete_export_preset(preset_id)
    }

    pub fn enhance_photo_super_res(
        &self,
        photo_id: &str,
        options: SuperResolutionOptions,
    ) -> Result<SuperResolutionResult, String> {
        let started = Instant::now();
        let source = self.get_photo_or_err(photo_id)?;
        let clamped = options.clamped();
        let scale_factor = clamped.scale.factor();

        // Validate optional local .onnx header cleanly, falling back to Edge-IBP without crashing.
        if let Some(ref onnx_path) = clamped.onnx_model_path {
            let _ = imaging::super_res::validate_onnx_header(Path::new(onnx_path));
        }

        let source_path = Path::new(&source.file_path);
        let original = imaging::open_dynamic_image(source_path)?;
        let enhanced = imaging::super_res::upscale_image_super_res(&original, &clamped)?;
        let out_w = enhanced.width();
        let out_h = enhanced.height();
        let png_bytes = imaging::encode_png_bytes(&enhanced)?;
        drop(enhanced);

        let stem = source_path
            .file_stem()
            .and_then(|s| s.to_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("photo");
        let norm_src = imaging::normalize_path(source_path);

        let resolve_dest = |dir: &Path| -> Result<PathBuf, String> {
            for idx in 1usize..=9999 {
                let name = if idx == 1 {
                    format!("{}_Enhanced-SR{}x.png", stem, scale_factor)
                } else {
                    format!("{}_Enhanced-SR{}x_{}.png", stem, scale_factor, idx)
                };
                let candidate = dir.join(name);
                let norm_cand = imaging::normalize_path(&candidate);
                if norm_cand.eq_ignore_ascii_case(&norm_src) {
                    continue;
                }
                if !candidate.exists() && !self.db.exists_by_file_path(&norm_cand)? {
                    return Ok(candidate);
                }
            }
            Err(
                "Unable to allocate unique filename for enhanced super-resolution photo"
                    .to_string(),
            )
        };

        let primary_dir = source_path
            .parent()
            .filter(|p| p.exists())
            .map(Path::to_path_buf)
            .unwrap_or_else(|| self.cache_dir.join("enhanced"));
        fs::create_dir_all(&primary_dir).map_err(|e| {
            format!(
                "Failed to prepare enhanced output directory '{}': {}",
                primary_dir.display(),
                e
            )
        })?;

        let dest_path = match resolve_dest(&primary_dir)
            .and_then(|p| imaging::write_bytes_atomically(&p, &png_bytes).map(|()| p))
        {
            Ok(p) => p,
            Err(_) => {
                let fallback_dir = self.cache_dir.join("enhanced");
                fs::create_dir_all(&fallback_dir).map_err(|e| {
                    format!(
                        "Failed to create fallback enhanced directory '{}': {}",
                        fallback_dir.display(),
                        e
                    )
                })?;
                let p = resolve_dest(&fallback_dir)?;
                imaging::write_bytes_atomically(&p, &png_bytes)?;
                p
            }
        };

        let file_size = fs::metadata(&dest_path)
            .map(|m| m.len())
            .unwrap_or(png_bytes.len() as u64);
        let canonical_dest = imaging::normalize_path(&dest_path);
        let file_name = dest_path
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| format!("{}_Enhanced-SR{}x.png", stem, scale_factor));
        let folder_path = dest_path
            .parent()
            .map(imaging::normalize_path)
            .unwrap_or_else(|| source.folder_path.clone());

        let new_record = PhotoRecord {
            id: Uuid::new_v4().to_string(),
            file_path: canonical_dest,
            file_name,
            folder_path,
            width: out_w,
            height: out_h,
            file_size,
            format: "png".to_string(),
            captured_at: source.captured_at.clone(),
            imported_at: Utc::now().to_rfc3339(),
            rating: source.rating,
            flag: source.flag,
            color_label: source.color_label,
            exif: source.exif.clone(),
            edits: source.edits.clamped(),
            is_virtual_copy: false,
            parent_photo_id: None,
            copy_name: None,
            keywords: Vec::new(),
            iptc: source.iptc.clone(),
            stack_id: None,
            stack_order: 0,
        };

        let inserted = self.db.insert_photo_if_new(&new_record)?;
        if !inserted {
            return Err(
                "Enhanced super-resolution photo path already exists in catalog".to_string(),
            );
        }

        let persisted = if !source.keywords.is_empty() {
            self.db.add_keywords(&new_record.id, &source.keywords)?
        } else {
            new_record
        };

        Ok(SuperResolutionResult {
            photo: persisted,
            source_photo_id: source.id,
            scale: clamped.scale,
            engine_used: "edge-ibp".to_string(),
            duration_ms: started.elapsed().as_millis() as u64,
        })
    }
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn export_photo(
    state: State<'_, AppState>,
    photo_id: String,
    options: ExportOptions,
) -> Result<ExportResult, String> {
    run_blocking(state, "Export photo", move |svc| {
        svc.export_photo(&photo_id, options)
    })
    .await
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn export_batch(
    state: State<'_, AppState>,
    options: BatchExportOptions,
) -> Result<BatchExportResult, String> {
    run_blocking(state, "Batch export", move |svc| svc.export_batch(options)).await
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn list_export_presets(
    state: State<'_, AppState>,
) -> Result<Vec<ExportPresetRecord>, String> {
    run_blocking(state, "List export presets", |svc| {
        svc.list_export_presets()
    })
    .await
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn create_export_preset(
    state: State<'_, AppState>,
    input: CreateExportPresetInput,
) -> Result<ExportPresetRecord, String> {
    run_blocking(state, "Create export preset", move |svc| {
        svc.create_export_preset(input)
    })
    .await
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn delete_export_preset(
    state: State<'_, AppState>,
    preset_id: String,
) -> Result<bool, String> {
    run_blocking(state, "Delete export preset", move |svc| {
        svc.delete_export_preset(&preset_id)
    })
    .await
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn enhance_photo_super_res(
    state: State<'_, AppState>,
    photo_id: String,
    options: SuperResolutionOptions,
) -> Result<SuperResolutionResult, String> {
    run_blocking(state, "Super resolution", move |svc| {
        svc.enhance_photo_super_res(&photo_id, options)
    })
    .await
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn export_contact_sheet(
    state: State<'_, AppState>,
    options: ContactSheetOptions,
) -> Result<ContactSheetResult, String> {
    run_blocking(state, "Export contact sheet", move |svc| {
        svc.export_contact_sheet(options)
    })
    .await
}
