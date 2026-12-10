//! Sprint v0.63.0 — Tauri IPC & `CatalogService` Methods for Google Drive Negative Vault,
//! Google Photos `photoslibrary.appendonly` Publisher, and 3-Tier Smart Relink.

use std::collections::HashMap;
use std::path::Path;

use super::CatalogService;
use crate::cloud::drive::{
    evict_drive_cache as run_evict_drive_cache, get_drive_cache_stats as run_get_drive_cache_stats,
    sync_google_drive_source as run_sync_google_drive_source, DEFAULT_DRIVE_CACHE_MAX_BYTES,
    DRIVE_SYNC_PROGRESS_EVENT,
};
use crate::cloud::drive_trash::trash_google_drive_photos as run_trash_google_drive_photos;
use crate::cloud::google_photos::publish_photos_to_google_photos as run_google_photos_publish;
use crate::cloud::oauth::{
    connect_google_photos as run_google_oauth_connect,
    disconnect_google_photos as run_google_oauth_disconnect,
    get_auth_status as get_google_oauth_status,
    import_google_oauth_client_json as run_import_google_oauth_client_json,
    set_session_access_token, store_client_secret,
};
use crate::cloud::picker::{
    create_picker_session as run_create_picker_session,
    import_picker_session_items as run_import_picker_session,
    poll_picker_session as run_poll_picker_session, GooglePhotosPickerImportResult,
    GooglePhotosPickerSession,
};
use crate::cloud::relink::relink_exported_file_to_master;
use crate::cloud::{
    compute_edit_hash, open_google_url_in_browser, DriveCacheEvictResult, DriveCacheStats,
    DriveSyncOptions, DriveSyncProgressEvent, DriveSyncResult, DriveTrashResult,
    GooglePhotosAuthStatus, GooglePhotosPublishOptions, GooglePhotosPublishResult,
    OAuthClientJsonImportResult, PhotoPublishStatusItem, SmartRelinkResult,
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
        for record in records {
            let Some(current_hash) = hash_by_id.get(&record.photo_id) else {
                continue;
            };
            let is_modified = current_hash != &record.edit_hash;
            out.push(PhotoPublishStatusItem {
                record,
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

    pub fn create_google_photos_picker_session(
        &self,
        open_browser: bool,
    ) -> Result<GooglePhotosPickerSession, String> {
        run_create_picker_session(self, open_browser)
    }

    pub fn poll_google_photos_picker_session(
        &self,
        session_id: &str,
    ) -> Result<GooglePhotosPickerSession, String> {
        run_poll_picker_session(self, session_id)
    }

    pub fn import_google_photos_picker_session(
        &self,
        session_id: &str,
    ) -> Result<GooglePhotosPickerImportResult, String> {
        run_import_picker_session(self, session_id)
    }

    pub fn set_google_session_token(
        &self,
        token: String,
        expires_in_sec: Option<u64>,
    ) -> Result<GooglePhotosAuthStatus, String> {
        set_session_access_token(token, expires_in_sec);
        let cfg = self.db.get_cloud_settings()?;
        Ok(get_google_oauth_status(cfg.google_client_id.as_deref()))
    }

    pub fn import_google_oauth_client_json(
        &self,
        json_content: &str,
    ) -> Result<OAuthClientJsonImportResult, String> {
        let imported = run_import_google_oauth_client_json(json_content)?;
        let mut cfg = self.db.get_cloud_settings()?;
        if cfg.google_client_id.as_deref() != Some(imported.client_id.as_str()) {
            run_google_oauth_disconnect();
        }
        cfg.google_client_id = Some(imported.client_id.clone());
        self.db.save_cloud_settings(&cfg)?;
        Ok(imported)
    }

    pub fn sync_google_drive_source_with_progress<F>(
        &self,
        options: DriveSyncOptions,
        on_progress: F,
    ) -> Result<DriveSyncResult, String>
    where
        F: Fn(DriveSyncProgressEvent) + Send + Sync,
    {
        run_sync_google_drive_source(self, options, on_progress)
    }

    pub fn sync_google_drive_source(
        &self,
        options: DriveSyncOptions,
    ) -> Result<DriveSyncResult, String> {
        run_sync_google_drive_source(self, options, |_| {})
    }

    pub fn trash_google_drive_photos(
        &self,
        photo_ids: Vec<String>,
        access_token: Option<String>,
    ) -> Result<DriveTrashResult, String> {
        run_trash_google_drive_photos(self, photo_ids, access_token.as_deref())
    }

    pub fn get_drive_cache_stats(
        &self,
        max_cache_bytes: Option<u64>,
    ) -> Result<DriveCacheStats, String> {
        let data_dir = self.data_dir();
        let limit = max_cache_bytes.unwrap_or(DEFAULT_DRIVE_CACHE_MAX_BYTES);
        run_get_drive_cache_stats(&self.db, &data_dir, limit)
    }

    pub fn evict_drive_cache(
        &self,
        target_max_bytes: Option<u64>,
    ) -> Result<DriveCacheEvictResult, String> {
        let data_dir = self.data_dir();
        let limit = target_max_bytes.unwrap_or(DEFAULT_DRIVE_CACHE_MAX_BYTES);
        run_evict_drive_cache(&self.db, &data_dir, limit)
    }
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn sync_google_drive_source(
    app: tauri::AppHandle,
    state: tauri::State<'_, crate::commands::AppState>,
    folder_name: Option<String>,
    access_token: Option<String>,
    max_cache_bytes: Option<u64>,
    max_files: Option<usize>,
    options: Option<DriveSyncOptions>,
) -> Result<DriveSyncResult, String> {
    use tauri::Emitter as _;

    let mut merged = options.unwrap_or_default();
    if folder_name.is_some() {
        merged.folder_name = folder_name;
    }
    if access_token.is_some() {
        merged.access_token = access_token;
    }
    if max_cache_bytes.is_some() {
        merged.max_cache_bytes = max_cache_bytes;
    }
    if max_files.is_some() {
        merged.max_files = max_files;
    }

    crate::commands::run_blocking(state, "Sync Google Drive source", move |svc| {
        svc.sync_google_drive_source_with_progress(merged, move |evt| {
            let _ = app.emit(DRIVE_SYNC_PROGRESS_EVENT, &evt);
        })
    })
    .await
}

#[cfg(feature = "desktop")]
super::tauri_blocking_commands! {
    get_cloud_settings() -> CloudVaultSettings, "Get cloud settings" => |s| s.get_cloud_settings();
    save_cloud_settings(settings: CloudVaultSettings) -> CloudVaultSettings, "Save cloud settings" => |s| s.save_cloud_settings(settings);
    list_photo_publish_states() -> Vec<PhotoPublishStatusItem>, "List photo publish states" => |s| s.list_photo_publish_states();
    get_google_photos_auth_status() -> GooglePhotosAuthStatus, "Get Google Photos auth status" => |s| s.get_google_photos_auth_status();
    save_google_photos_credentials(client_id: String, client_secret: Option<String>) -> GooglePhotosAuthStatus, "Save Google Photos credentials" => |s| s.save_google_photos_credentials(&client_id, client_secret.as_deref());
    connect_google_photos(client_id: String, client_secret: Option<String>) -> GooglePhotosAuthStatus, "Connect Google Photos" => |s| s.connect_google_photos(&client_id, client_secret.as_deref());
    disconnect_google_photos() -> GooglePhotosAuthStatus, "Disconnect Google Photos" => |s| s.disconnect_google_photos();
    publish_photos_to_google_photos(options: GooglePhotosPublishOptions) -> GooglePhotosPublishResult, "Publish to Google Photos" => |s| s.publish_photos_to_google_photos(options);
    sync_drive_vault_folder() -> ImportFolderResult, "Sync Drive Vault folder" => |s| s.sync_drive_vault_folder();
    relink_exported_file(file_path: String) -> SmartRelinkResult, "Smart Relink exported file" => |s| s.relink_exported_file(&file_path);
    open_google_url(url: String) -> (), "Open Google URL" => |s| s.open_google_url(&url);
    create_google_photos_picker_session(open_browser: bool) -> GooglePhotosPickerSession, "Create Google Photos Picker session" => |s| s.create_google_photos_picker_session(open_browser);
    poll_google_photos_picker_session(session_id: String) -> GooglePhotosPickerSession, "Poll Google Photos Picker session" => |s| s.poll_google_photos_picker_session(&session_id);
    import_google_photos_picker_session(session_id: String) -> GooglePhotosPickerImportResult, "Import Google Photos Picker session" => |s| s.import_google_photos_picker_session(&session_id);
    set_google_session_token(token: Option<String>, access_token: Option<String>, expires_in_sec: Option<u64>) -> GooglePhotosAuthStatus, "Set Google session token" => |s| s.set_google_session_token(token.or(access_token).unwrap_or_default(), expires_in_sec);
    import_google_oauth_client_json(json_content: String) -> OAuthClientJsonImportResult, "Import Google OAuth client JSON" => |s| s.import_google_oauth_client_json(&json_content);
    trash_google_drive_photos(photo_ids: Vec<String>, access_token: Option<String>) -> DriveTrashResult, "Trash Google Drive photos" => |s| s.trash_google_drive_photos(photo_ids, access_token);
    get_drive_cache_stats(max_cache_bytes: Option<u64>) -> DriveCacheStats, "Get Drive cache stats" => |s| s.get_drive_cache_stats(max_cache_bytes);
    evict_drive_cache(target_max_bytes: Option<u64>) -> DriveCacheEvictResult, "Evict Drive cache" => |s| s.evict_drive_cache(target_max_bytes);
}
