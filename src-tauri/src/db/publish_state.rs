//! Sprint v0.63.0 — SQLite Persistence for Google Photos Publish State & Drive Vault Config.
//!
//! Stores non-secret publish receipts (`photo_publish_state`) and non-secret vault settings
//! (`cloud_settings`) in SQLite. OAuth refresh tokens & client secrets are NEVER stored here
//! (they live exclusively in the OS credential vault via `keyring`).

use std::collections::HashMap;

use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};

use super::CatalogDb;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PhotoPublishRecord {
    pub photo_id: String,
    pub provider: String,
    pub media_item_id: String,
    pub product_url: String,
    pub album_id: Option<String>,
    pub album_title: Option<String>,
    pub published_format: String,
    pub edit_hash: String,
    pub master_uid: String,
    pub published_at: String,
    pub prev_product_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CloudVaultSettings {
    pub vault_folder: Option<String>,
    pub auto_sync_vault_on_startup: bool,
    pub auto_write_xmp_on_publish: bool,
    pub google_client_id: Option<String>,
    pub default_album_title: Option<String>,
    pub default_publish_format: String,
}

impl Default for CloudVaultSettings {
    fn default() -> Self {
        Self {
            vault_folder: None,
            auto_sync_vault_on_startup: true,
            auto_write_xmp_on_publish: true,
            google_client_id: None,
            default_album_title: Some("DarkKnight".to_string()),
            default_publish_format: "ultraHdrJpeg".to_string(),
        }
    }
}

impl CatalogDb {
    pub fn list_publish_states(&self) -> Result<Vec<PhotoPublishRecord>, String> {
        let conn = self.lock_conn()?;
        let mut stmt = conn
            .prepare(
                "SELECT photo_id, provider, media_item_id, product_url, album_id, album_title, \
                        published_format, edit_hash, master_uid, published_at, prev_product_url \
                 FROM photo_publish_state",
            )
            .map_err(|e| format!("Failed to prepare publish state query: {}", e))?;
        let rows = stmt
            .query_map([], |row| {
                Ok(PhotoPublishRecord {
                    photo_id: row.get(0)?,
                    provider: row.get(1)?,
                    media_item_id: row.get(2)?,
                    product_url: row.get(3)?,
                    album_id: row.get(4)?,
                    album_title: row.get(5)?,
                    published_format: row.get(6)?,
                    edit_hash: row.get(7)?,
                    master_uid: row.get(8)?,
                    published_at: row.get(9)?,
                    prev_product_url: row.get(10)?,
                })
            })
            .map_err(|e| format!("Failed to query publish states: {}", e))?;

        let mut out = Vec::new();
        for r in rows.flatten() {
            out.push(r);
        }
        Ok(out)
    }

    pub fn get_publish_state(&self, photo_id: &str) -> Result<Option<PhotoPublishRecord>, String> {
        let conn = self.lock_conn()?;
        conn.query_row(
            "SELECT photo_id, provider, media_item_id, product_url, album_id, album_title, \
                    published_format, edit_hash, master_uid, published_at, prev_product_url \
             FROM photo_publish_state WHERE photo_id = ?1",
            params![photo_id],
            |row| {
                Ok(PhotoPublishRecord {
                    photo_id: row.get(0)?,
                    provider: row.get(1)?,
                    media_item_id: row.get(2)?,
                    product_url: row.get(3)?,
                    album_id: row.get(4)?,
                    album_title: row.get(5)?,
                    published_format: row.get(6)?,
                    edit_hash: row.get(7)?,
                    master_uid: row.get(8)?,
                    published_at: row.get(9)?,
                    prev_product_url: row.get(10)?,
                })
            },
        )
        .optional()
        .map_err(|e| format!("Failed to read publish state for '{}': {}", photo_id, e))
    }

    pub fn upsert_publish_state(&self, rec: &PhotoPublishRecord) -> Result<(), String> {
        let conn = self.lock_conn()?;
        conn.execute(
            "INSERT INTO photo_publish_state \
                (photo_id, provider, media_item_id, product_url, album_id, album_title, \
                 published_format, edit_hash, master_uid, published_at, prev_product_url) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11) \
             ON CONFLICT(photo_id) DO UPDATE SET \
                provider = excluded.provider, \
                media_item_id = excluded.media_item_id, \
                prev_product_url = CASE \
                    WHEN photo_publish_state.product_url != excluded.product_url \
                    THEN photo_publish_state.product_url \
                    ELSE photo_publish_state.prev_product_url END, \
                product_url = excluded.product_url, \
                album_id = excluded.album_id, \
                album_title = excluded.album_title, \
                published_format = excluded.published_format, \
                edit_hash = excluded.edit_hash, \
                master_uid = excluded.master_uid, \
                published_at = excluded.published_at",
            params![
                rec.photo_id,
                rec.provider,
                rec.media_item_id,
                rec.product_url,
                rec.album_id,
                rec.album_title,
                rec.published_format,
                rec.edit_hash,
                rec.master_uid,
                rec.published_at,
                rec.prev_product_url,
            ],
        )
        .map_err(|e| format!("Failed to upsert publish state: {}", e))?;
        Ok(())
    }

    pub fn find_photo_id_by_master_uid(&self, master_uid: &str) -> Result<Option<String>, String> {
        let conn = self.lock_conn()?;
        conn.query_row(
            "SELECT pps.photo_id FROM photo_publish_state pps \
             JOIN photos p ON p.id = pps.photo_id \
             WHERE pps.master_uid = ?1 AND p.deleted_at IS NULL \
             LIMIT 1",
            params![master_uid],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .map_err(|e| format!("Failed to look up master UID '{}': {}", master_uid, e))
    }

    pub fn get_cloud_settings(&self) -> Result<CloudVaultSettings, String> {
        let conn = self.lock_conn()?;
        let mut stmt = conn
            .prepare("SELECT key, value FROM cloud_settings")
            .map_err(|e| format!("Failed to read cloud settings: {}", e))?;
        let mut map = HashMap::new();
        let rows = stmt
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(|e| format!("Failed to map cloud settings: {}", e))?;
        for (k, v) in rows.flatten() {
            map.insert(k, v);
        }

        let mut cfg = CloudVaultSettings::default();
        if let Some(v) = map.get("vault_folder").filter(|s| !s.trim().is_empty()) {
            cfg.vault_folder = Some(v.clone());
        }
        if let Some(v) = map.get("auto_sync_vault_on_startup") {
            cfg.auto_sync_vault_on_startup = v == "true" || v == "1";
        }
        if let Some(v) = map.get("auto_write_xmp_on_publish") {
            cfg.auto_write_xmp_on_publish = v == "true" || v == "1";
        }
        if let Some(v) = map.get("google_client_id").filter(|s| !s.trim().is_empty()) {
            cfg.google_client_id = Some(v.clone());
        }
        if let Some(v) = map.get("default_album_title") {
            cfg.default_album_title = if v.trim().is_empty() {
                None
            } else {
                Some(v.clone())
            };
        }
        if let Some(v) = map
            .get("default_publish_format")
            .filter(|s| !s.trim().is_empty())
        {
            cfg.default_publish_format = v.clone();
        }
        Ok(cfg)
    }

    pub fn save_cloud_settings(&self, cfg: &CloudVaultSettings) -> Result<(), String> {
        let mut conn = self.lock_conn()?;
        let tx = conn
            .transaction()
            .map_err(|e| format!("Failed to start cloud_settings transaction: {}", e))?;
        let pairs: [(&str, String); 6] = [
            ("vault_folder", cfg.vault_folder.clone().unwrap_or_default()),
            (
                "auto_sync_vault_on_startup",
                if cfg.auto_sync_vault_on_startup {
                    "true".to_string()
                } else {
                    "false".to_string()
                },
            ),
            (
                "auto_write_xmp_on_publish",
                if cfg.auto_write_xmp_on_publish {
                    "true".to_string()
                } else {
                    "false".to_string()
                },
            ),
            (
                "google_client_id",
                cfg.google_client_id.clone().unwrap_or_default(),
            ),
            (
                "default_album_title",
                cfg.default_album_title.clone().unwrap_or_default(),
            ),
            ("default_publish_format", cfg.default_publish_format.clone()),
        ];
        {
            let mut stmt = tx
                .prepare(
                    "INSERT INTO cloud_settings (key, value) VALUES (?1, ?2) \
                     ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                )
                .map_err(|e| format!("Failed to prepare cloud_settings upsert: {}", e))?;
            for (k, v) in &pairs {
                stmt.execute(params![k, v])
                    .map_err(|e| format!("Failed to save cloud setting '{}': {}", k, e))?;
            }
        }
        tx.commit()
            .map_err(|e| format!("Failed to commit cloud_settings: {}", e))
    }
}
