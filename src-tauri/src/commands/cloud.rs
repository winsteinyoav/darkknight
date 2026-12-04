//! Sprint v0.63.0 — Tauri IPC & `CatalogService` Methods for Google Drive Negative Vault,
//! Google Photos `photoslibrary.appendonly` Publisher, and 3-Tier Smart Relink.

use std::collections::HashMap;
use std::path::Path;

#[cfg(feature = "desktop")]
use tauri::State;

use super::CatalogService;
#[cfg(feature = "desktop")]
use super::{run_blocking, AppState};
use crate::cloud::google_photos::publish_photos_to_google_photos as run_google_photos_publish;
use crate::cloud::oauth::{
    connect_google_photos as run_google_oauth_connect,
    disconnect_google_photos as run_google_oauth_disconnect,
    get_auth_status as get_google_oauth_status, store_client_secret,
};
use crate::cloud::relink::relink_exported_file_to_master;
use crate::cloud::{
    compute_edit_hash, open_google_url_in_browser, GooglePhotosAuthStatus,
    GooglePhotosPublishOptions, GooglePhotosPublishResult, PhotoPublishStatusItem,
    SmartRelinkResult,
};
use crate::db::{CloudVaultSettings, PhotoPublishRecord};
use crate::models::{ImportFolderResult, PhotoRecord};

impl CatalogService {
    pub fn get_photo(&self, photo_id: &str) -> Result<Option<PhotoRecord>, String> {
        self.db.get_photo(photo_id)
    }

    pub fn get_cloud_settings(&self) -> Result<CloudVaultSettings, String> {
        self.db.get_cloud_settings()
    }

    pub fn save_cloud_settings(
        &self,
        settings: CloudVaultSettings,
    ) -> Result<CloudVaultSettings, String> {
        self.db.save_cloud_settings(&settings)?;
        self.db.get_cloud_settings()
    }

    pub fn get_photo_publish_state(
        &self,
        photo_id: &str,
    ) -> Result<Option<PhotoPublishRecord>, String> {
        self.db.get_publish_state(photo_id)
    }

    pub fn save_photo_publish_state(&self, record: &PhotoPublishRecord) -> Result<(), String> {
        self.db.upsert_publish_state(record)
    }

    /// Returns publish receipts enriched with Rust-computed `is_modified` so UI badges stay
    /// 100% consistent with `compute_edit_hash(&photo.edits)`.
    pub fn list_photo_publish_states(&self) -> Result<Vec<PhotoPublishStatusItem>, String> {
        let records = self.db.list_publish_states()?;
        if records.is_empty() {
            return Ok(Vec::new());
        }
        let photos = self.db.list_photos(None)?;
        let hash_by_id: HashMap<String, String> = photos
            .into_iter()
            .map(|p| {
                let h = compute_edit_hash(&p.edits);
                (p.id, h)
            })
            .collect();

        let mut out = Vec::with_capacity(records.len());
        for rec in records {
            let Some(current_hash) = hash_by_id.get(&rec.photo_id) else {
                continue;
            };
            let is_modified = current_hash != &rec.edit_hash;
            out.push(PhotoPublishStatusItem {
                photo_id: rec.photo_id,
                provider: rec.provider,
                media_item_id: rec.media_item_id,
                product_url: rec.product_url,
                album_id: rec.album_id,
                album_title: rec.album_title,
                published_format: rec.published_format,
                edit_hash: rec.edit_hash,
                master_uid: rec.master_uid,
                published_at: rec.published_at,
                prev_product_url: rec.prev_product_url,
                is_modified,
            });
        }
        Ok(out)
    }

    pub fn get_google_photos_auth_status(&self) -> Result<GooglePhotosAuthStatus, String> {
        let cfg = self.db.get_cloud_settings()?;
        Ok(get_google_oauth_status(cfg.google_client_id.as_deref()))
    }

    pub fn save_google_photos_credentials(
        &self,
        client_id: &str,
        client_secret: Option<&str>,
    ) -> Result<GooglePhotosAuthStatus, String> {
        let mut cfg = self.db.get_cloud_settings()?;
        let cid = client_id.trim();
        let next_client_id = if cid.is_empty() {
            None
        } else {
            Some(cid.to_string())
        };
        if cfg.google_client_id != next_client_id {
            run_google_oauth_disconnect();
        }
        cfg.google_client_id = next_client_id;
        self.db.save_cloud_settings(&cfg)?;
        if let Some(sec) = client_secret {
            let trimmed = sec.trim();
            if !trimmed.is_empty() {
                store_client_secret(trimmed);
            }
        }
        Ok(get_google_oauth_status(cfg.google_client_id.as_deref()))
    }

    pub fn connect_google_photos(
        &self,
        client_id: &str,
        client_secret: Option<&str>,
    ) -> Result<GooglePhotosAuthStatus, String> {
        let cid = client_id.trim();
        if cid.is_empty() {
            return Err("Google OAuth Client ID is required".to_string());
        }
        let mut cfg = self.db.get_cloud_settings()?;
        cfg.google_client_id = Some(cid.to_string());
        self.db.save_cloud_settings(&cfg)?;
        run_google_oauth_connect(cid, client_secret)
    }

    pub fn disconnect_google_photos(&self) -> Result<GooglePhotosAuthStatus, String> {
        run_google_oauth_disconnect();
        let cfg = self.db.get_cloud_settings()?;
        Ok(get_google_oauth_status(cfg.google_client_id.as_deref()))
    }

    pub fn publish_photos_to_google_photos(
        &self,
        options: GooglePhotosPublishOptions,
    ) -> Result<GooglePhotosPublishResult, String> {
        run_google_photos_publish(self, options)
    }

    pub fn sync_drive_vault_folder(&self) -> Result<ImportFolderResult, String> {
        let cfg = self.db.get_cloud_settings()?;
        let folder = cfg
            .vault_folder
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "Google Drive Vault folder is not configured yet".to_string())?;
        self.import_folder(folder)
    }

    pub fn relink_exported_file(&self, file_path: &str) -> Result<SmartRelinkResult, String> {
        let photos = self.db.list_photos(None)?;
        relink_exported_file_to_master(&self.db, &photos, Path::new(file_path))
    }

    pub fn open_google_url(&self, url: &str) -> Result<(), String> {
        open_google_url_in_browser(url)
    }
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn get_cloud_settings(state: State<'_, AppState>) -> Result<CloudVaultSettings, String> {
    run_blocking(state, "Get cloud settings", |s| s.get_cloud_settings()).await
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn save_cloud_settings(
    settings: CloudVaultSettings,
    state: State<'_, AppState>,
) -> Result<CloudVaultSettings, String> {
    run_blocking(state, "Save cloud settings", move |s| {
        s.save_cloud_settings(settings)
    })
    .await
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn list_photo_publish_states(
    state: State<'_, AppState>,
) -> Result<Vec<PhotoPublishStatusItem>, String> {
    run_blocking(state, "List photo publish states", |s| {
        s.list_photo_publish_states()
    })
    .await
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn get_google_photos_auth_status(
    state: State<'_, AppState>,
) -> Result<GooglePhotosAuthStatus, String> {
    run_blocking(state, "Get Google Photos auth status", |s| {
        s.get_google_photos_auth_status()
    })
    .await
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn save_google_photos_credentials(
    client_id: String,
    client_secret: Option<String>,
    state: State<'_, AppState>,
) -> Result<GooglePhotosAuthStatus, String> {
    run_blocking(state, "Save Google Photos credentials", move |s| {
        s.save_google_photos_credentials(&client_id, client_secret.as_deref())
    })
    .await
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn connect_google_photos(
    client_id: String,
    client_secret: Option<String>,
    state: State<'_, AppState>,
) -> Result<GooglePhotosAuthStatus, String> {
    run_blocking(state, "Connect Google Photos", move |s| {
        s.connect_google_photos(&client_id, client_secret.as_deref())
    })
    .await
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn disconnect_google_photos(
    state: State<'_, AppState>,
) -> Result<GooglePhotosAuthStatus, String> {
    run_blocking(state, "Disconnect Google Photos", |s| {
        s.disconnect_google_photos()
    })
    .await
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn publish_photos_to_google_photos(
    options: GooglePhotosPublishOptions,
    state: State<'_, AppState>,
) -> Result<GooglePhotosPublishResult, String> {
    run_blocking(state, "Publish to Google Photos", move |s| {
        s.publish_photos_to_google_photos(options)
    })
    .await
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn sync_drive_vault_folder(
    state: State<'_, AppState>,
) -> Result<ImportFolderResult, String> {
    run_blocking(state, "Sync Drive Vault folder", |s| {
        s.sync_drive_vault_folder()
    })
    .await
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn relink_exported_file(
    file_path: String,
    state: State<'_, AppState>,
) -> Result<SmartRelinkResult, String> {
    run_blocking(state, "Smart Relink exported file", move |s| {
        s.relink_exported_file(&file_path)
    })
    .await
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn open_google_url(url: String, state: State<'_, AppState>) -> Result<(), String> {
    run_blocking(state, "Open Google URL", move |s| s.open_google_url(&url)).await
}
