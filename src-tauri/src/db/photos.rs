use std::collections::HashSet;

use chrono::Utc;
use rusqlite::types::Value;
use rusqlite::{params, params_from_iter, OptionalExtension, Statement};
use uuid::Uuid;

use super::{escape_like_pattern, row_to_photo_record, studio, CatalogDb, PHOTO_SELECT_COLS};
use crate::models::{
    EditSettings, IptcMetadata, ListPhotosFilter, PhotoMetadataPatch, PhotoRecord,
};
use crate::smart_collections::photo_matches_smart_collection;

pub(super) const PHOTO_INSERT_OR_IGNORE_SQL: &str = "
    INSERT OR IGNORE INTO photos (
        id, file_path, file_name, folder_path,
        width, height, file_size, format,
        captured_at, imported_at,
        rating, flag, color_label,
        exif_json, edits_json,
        is_virtual_copy, parent_photo_id, copy_name, iptc_json,
        stack_id, stack_order,
        source_uid, content_hash, remote_folder_name, paired_source_uids_json
    ) VALUES (
        ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10,
        ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21,
        ?22, ?23, ?24, ?25
    )
";

#[derive(Debug, Clone)]
pub struct DriveCachePhotoState {
    pub photo_id: String,
    pub file_path: String,
    pub is_rejected: bool,
    pub is_soft_deleted: bool,
    pub is_delivered: bool,
    pub imported_at: String,
}

pub(super) fn serialize_iptc_opt(iptc: Option<&IptcMetadata>) -> Result<Option<String>, String> {
    let Some(meta) = iptc else {
        return Ok(None);
    };
    let clean = meta.sanitized();
    if clean.is_empty() {
        return Ok(None);
    }
    serde_json::to_string(&clean)
        .map(Some)
        .map_err(|e| format!("Failed to serialize IPTC metadata: {}", e))
}

pub(super) fn execute_photo_insert(
    stmt: &mut Statement<'_>,
    photo: &PhotoRecord,
) -> Result<usize, String> {
    let exif_json = serde_json::to_string(&photo.exif)
        .map_err(|e| format!("Failed to serialize EXIF data: {}", e))?;
    let clamped_edits = photo.edits.clamped();
    let edits_json = serde_json::to_string(&clamped_edits)
        .map_err(|e| format!("Failed to serialize edit settings: {}", e))?;
    let iptc_json = serialize_iptc_opt(photo.iptc.as_ref())?;
    let clamped_rating = photo.rating.min(5);
    let is_vc: i64 = if photo.is_virtual_copy { 1 } else { 0 };
    let stack_id = photo
        .stack_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let source_uid = non_empty_trimmed(photo.source_uid.as_deref());
    let content_hash = non_empty_trimmed(photo.content_hash.as_deref());
    let remote_folder_name = non_empty_trimmed(photo.remote_folder_name.as_deref());
    let paired_source_uids_json = non_empty_trimmed(photo.paired_source_uids_json.as_deref());

    stmt.execute(params![
        photo.id,
        photo.file_path,
        photo.file_name,
        photo.folder_path,
        photo.width as i64,
        photo.height as i64,
        photo.file_size as i64,
        photo.format,
        photo.captured_at,
        photo.imported_at,
        clamped_rating as i64,
        photo.flag.as_str(),
        photo.color_label.as_str(),
        exif_json,
        edits_json,
        is_vc,
        photo.parent_photo_id,
        photo.copy_name,
        iptc_json,
        stack_id,
        photo.stack_order.max(0) as i64,
        source_uid,
        content_hash,
        remote_folder_name,
        paired_source_uids_json,
    ])
    .map_err(|e| format!("Failed to insert photo '{}': {}", photo.file_path, e))
}

fn non_empty_trimmed(opt: Option<&str>) -> Option<&str> {
    opt.map(str::trim).filter(|s| !s.is_empty())
}

impl CatalogDb {
    pub fn list_master_file_paths(&self) -> Result<HashSet<String>, String> {
        let conn = self.lock_conn()?;
        let mut stmt = conn
            .prepare(
                "SELECT file_path FROM photos WHERE is_virtual_copy = 0 AND deleted_at IS NULL",
            )
            .map_err(|e| format!("Failed to prepare master file_path scan: {}", e))?;
        let rows = stmt
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(|e| format!("Failed to execute master file_path scan: {}", e))?;
        let mut set = HashSet::new();
        for row in rows {
            set.insert(row.map_err(|e| format!("Failed to read master file_path: {}", e))?);
        }
        Ok(set)
    }

    pub fn exists_by_file_path(&self, file_path: &str) -> Result<bool, String> {
        let conn = self.lock_conn()?;
        let exists: Option<i64> = conn
            .query_row(
                "SELECT 1 FROM photos WHERE file_path = ?1 AND is_virtual_copy = 0 AND deleted_at IS NULL LIMIT 1",
                params![file_path],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| format!("Failed to query file_path existence: {}", e))?;
        Ok(exists.is_some())
    }

    /// Inserts a photo record if its `file_path` is not already in the catalog (for masters).
    /// Returns `Ok(true)` if inserted, `Ok(false)` if skipped as duplicate.
    pub fn insert_photo_if_new(&self, photo: &PhotoRecord) -> Result<bool, String> {
        let conn = self.lock_conn()?;
        if !photo.is_virtual_copy {
            let _ = conn.execute(
                "DELETE FROM photos WHERE file_path = ?1 AND is_virtual_copy = 0 AND deleted_at IS NOT NULL",
                params![photo.file_path],
            );
        }
        let mut stmt = conn
            .prepare_cached(PHOTO_INSERT_OR_IGNORE_SQL)
            .map_err(|e| format!("Failed to prepare photo insert: {}", e))?;
        Ok(execute_photo_insert(&mut stmt, photo)? > 0)
    }

    pub fn get_photo(&self, photo_id: &str) -> Result<Option<PhotoRecord>, String> {
        let conn = self.lock_conn()?;
        Self::get_photo_with_conn(&conn, photo_id)
    }

    pub fn list_photos(
        &self,
        filter: Option<&ListPhotosFilter>,
    ) -> Result<Vec<PhotoRecord>, String> {
        let conn = self.lock_conn()?;
        let mut sql = format!("SELECT {} FROM photos", PHOTO_SELECT_COLS);
        let mut conditions: Vec<String> = vec!["deleted_at IS NULL".to_string()];
        let mut bound_values: Vec<Value> = Vec::new();

        if let Some(f) = filter {
            if let Some(min_rating) = f.min_rating {
                let clamped = min_rating.clamp(0, 5) as i64;
                if clamped > 0 {
                    conditions.push(format!("rating >= ?{}", bound_values.len() + 1));
                    bound_values.push(Value::Integer(clamped));
                }
            }
            if let Some(flag) = f.flag.and_then(|fl| fl.as_flag()) {
                conditions.push(format!("flag = ?{}", bound_values.len() + 1));
                bound_values.push(Value::Text(flag.as_str().to_string()));
            }
            if let Some(color) = f.color_label.and_then(|cl| cl.as_color_label()) {
                conditions.push(format!("color_label = ?{}", bound_values.len() + 1));
                bound_values.push(Value::Text(color.as_str().to_string()));
            }
            if let Some(trimmed) = non_empty_trimmed(f.search_query.as_deref()) {
                let escaped = escape_like_pattern(trimmed);
                conditions.push(format!(
                    "LOWER(file_name) LIKE LOWER(?{}) ESCAPE '\\'",
                    bound_values.len() + 1
                ));
                bound_values.push(Value::Text(format!("%{}%", escaped)));
            }
            if let Some(trimmed) = non_empty_trimmed(f.folder_path.as_deref()) {
                conditions.push(format!("folder_path = ?{}", bound_values.len() + 1));
                bound_values.push(Value::Text(trimmed.to_string()));
            }
            if let Some(trimmed) = non_empty_trimmed(f.collection_id.as_deref()) {
                conditions.push(format!(
                    "EXISTS (SELECT 1 FROM collection_photos cp WHERE cp.photo_id = photos.id AND cp.collection_id = ?{})",
                    bound_values.len() + 1
                ));
                bound_values.push(Value::Text(trimmed.to_string()));
            }
            if let Some(trimmed) = non_empty_trimmed(f.keyword.as_deref()) {
                conditions.push(format!(
                    "EXISTS (SELECT 1 FROM photo_keywords pk INNER JOIN keywords k ON k.id = pk.keyword_id WHERE pk.photo_id = photos.id AND LOWER(k.name) = LOWER(?{}))",
                    bound_values.len() + 1
                ));
                bound_values.push(Value::Text(trimmed.to_string()));
            }
            if let Some(trimmed) = non_empty_trimmed(f.camera_model.as_deref()) {
                conditions.push(format!(
                    "LOWER(TRIM(COALESCE(json_extract(exif_json, '$.cameraModel'), ''))) = LOWER(?{})",
                    bound_values.len() + 1
                ));
                bound_values.push(Value::Text(trimmed.to_string()));
            }
            if let Some(trimmed) = non_empty_trimmed(f.lens.as_deref()) {
                conditions.push(format!(
                    "LOWER(TRIM(COALESCE(json_extract(exif_json, '$.lens'), ''))) = LOWER(?{})",
                    bound_values.len() + 1
                ));
                bound_values.push(Value::Text(trimmed.to_string()));
            }
            if let Some(trimmed) = non_empty_trimmed(f.iso_range.as_deref()) {
                match trimmed.to_ascii_lowercase().as_str() {
                    "low" => conditions.push(
                        "CAST(json_extract(exif_json, '$.iso') AS INTEGER) > 0 \
                         AND CAST(json_extract(exif_json, '$.iso') AS INTEGER) <= 200"
                            .to_string(),
                    ),
                    "mid" => conditions.push(
                        "CAST(json_extract(exif_json, '$.iso') AS INTEGER) > 200 \
                         AND CAST(json_extract(exif_json, '$.iso') AS INTEGER) <= 1600"
                            .to_string(),
                    ),
                    "high" => conditions.push(
                        "CAST(json_extract(exif_json, '$.iso') AS INTEGER) > 1600".to_string(),
                    ),
                    _ => {}
                }
            }
            if let Some(trimmed) = non_empty_trimmed(f.format.as_deref()) {
                let normalized = match trimmed.to_ascii_lowercase().as_str() {
                    "jpg" => "jpeg",
                    "tif" => "tiff",
                    _ => trimmed,
                };
                conditions.push(format!(
                    "LOWER(format) = LOWER(?{})",
                    bound_values.len() + 1
                ));
                bound_values.push(Value::Text(normalized.to_string()));
            }
        }

        if !conditions.is_empty() {
            sql.push_str(" WHERE ");
            sql.push_str(&conditions.join(" AND "));
        }
        sql.push_str(
            " ORDER BY COALESCE(captured_at, imported_at) DESC, imported_at DESC, file_name ASC",
        );

        let mut stmt = conn
            .prepare(&sql)
            .map_err(|e| format!("Failed to prepare list_photos query: {}", e))?;
        let rows = stmt
            .query_map(params_from_iter(bound_values.iter()), row_to_photo_record)
            .map_err(|e| format!("Failed to execute list_photos query: {}", e))?;

        let mut result = Vec::new();
        for row in rows {
            result.push(row.map_err(|e| format!("Failed to decode photo row: {}", e))?);
        }
        studio::attach_keywords_batch(&conn, &mut result)?;

        if let Some(sc_id) =
            filter.and_then(|f| non_empty_trimmed(f.smart_collection_id.as_deref()))
        {
            match Self::get_smart_collection_spec(&conn, sc_id)? {
                Some((match_mode, rules)) => {
                    result
                        .retain(|photo| photo_matches_smart_collection(photo, match_mode, &rules));
                }
                None => result.clear(),
            }
        }

        Ok(result)
    }

    pub fn update_photo_metadata(
        &self,
        photo_id: &str,
        patch: &PhotoMetadataPatch,
    ) -> Result<PhotoRecord, String> {
        let conn = self.lock_conn()?;
        let mut photo = Self::get_photo_with_conn(&conn, photo_id)?
            .ok_or_else(|| format!("Photo '{}' not found in catalog", photo_id))?;

        if let Some(rating) = patch.rating {
            photo.rating = rating.clamp(0, 5) as u8;
        }
        if let Some(flag) = patch.flag {
            photo.flag = flag;
        }
        if let Some(color_label) = patch.color_label {
            photo.color_label = color_label;
        }

        conn.execute(
            "UPDATE photos SET rating = ?1, flag = ?2, color_label = ?3 WHERE id = ?4",
            params![
                photo.rating as i64,
                photo.flag.as_str(),
                photo.color_label.as_str(),
                photo_id
            ],
        )
        .map_err(|e| format!("Failed to update metadata for photo '{}': {}", photo_id, e))?;

        Ok(photo)
    }

    pub fn update_photo_edits(
        &self,
        photo_id: &str,
        edits: &EditSettings,
    ) -> Result<PhotoRecord, String> {
        let conn = self.lock_conn()?;
        let mut photo = Self::get_photo_with_conn(&conn, photo_id)?
            .ok_or_else(|| format!("Photo '{}' not found in catalog", photo_id))?;

        let clamped = edits.clamped();
        let edits_json = serde_json::to_string(&clamped)
            .map_err(|e| format!("Failed to serialize edit settings: {}", e))?;

        conn.execute(
            "UPDATE photos SET edits_json = ?1 WHERE id = ?2",
            params![edits_json, photo_id],
        )
        .map_err(|e| format!("Failed to update edits for photo '{}': {}", photo_id, e))?;

        photo.edits = clamped;
        Ok(photo)
    }

    pub fn reset_photo_edits(&self, photo_id: &str) -> Result<PhotoRecord, String> {
        self.update_photo_edits(photo_id, &EditSettings::default())
    }

    /// Soft-deletes a photo from the active catalog so Global Undo (`Ctrl/Cmd+Z`) can restore
    /// the photo with all snapshots, collection memberships, keywords, and edits intact.
    pub fn delete_photo(&self, photo_id: &str) -> Result<bool, String> {
        let conn = self.lock_conn()?;
        let now = Utc::now().to_rfc3339();
        let updated = conn
            .execute(
                "UPDATE photos SET deleted_at = ?1 WHERE id = ?2 AND deleted_at IS NULL",
                params![now, photo_id],
            )
            .map_err(|e| format!("Failed to delete photo '{}': {}", photo_id, e))?;
        Ok(updated > 0)
    }

    /// Restores a previously soft-deleted photo back into the active catalog.
    pub fn restore_photo(&self, photo_id: &str) -> Result<Option<PhotoRecord>, String> {
        let conn = self.lock_conn()?;
        let restored = conn
            .execute(
                "UPDATE photos SET deleted_at = NULL WHERE id = ?1 AND deleted_at IS NOT NULL",
                params![photo_id],
            )
            .map_err(|e| format!("Failed to restore photo '{}': {}", photo_id, e))?;
        if restored == 0 {
            return Ok(None);
        }
        Self::get_photo_with_conn(&conn, photo_id)
    }

    pub fn create_virtual_copy(
        &self,
        photo_id: &str,
        copy_name: Option<&str>,
    ) -> Result<PhotoRecord, String> {
        let conn = self.lock_conn()?;
        let source = Self::get_photo_with_conn(&conn, photo_id)?
            .ok_or_else(|| format!("Photo '{}' not found in catalog", photo_id))?;

        let master_id = if source.is_virtual_copy {
            source
                .parent_photo_id
                .clone()
                .unwrap_or_else(|| source.id.clone())
        } else {
            source.id.clone()
        };

        let resolved_copy_name = match copy_name.map(str::trim) {
            Some(name) if !name.is_empty() => name.chars().take(64).collect::<String>(),
            _ => {
                let mut stmt = conn
                    .prepare(
                        "SELECT copy_name FROM photos \
                         WHERE parent_photo_id = ?1 AND is_virtual_copy = 1 AND deleted_at IS NULL",
                    )
                    .map_err(|e| format!("Failed to query existing virtual copies: {}", e))?;
                let existing_names = stmt
                    .query_map(params![master_id], |row| row.get::<_, Option<String>>(0))
                    .map_err(|e| format!("Failed to read existing virtual copy names: {}", e))?;

                let mut count: usize = 0;
                let mut max_num: usize = 0;
                for name_res in existing_names {
                    count += 1;
                    if let Ok(Some(existing)) = name_res {
                        if let Some(rest) = existing.trim().strip_prefix("Copy ") {
                            if let Ok(n) = rest.trim().parse::<usize>() {
                                max_num = max_num.max(n);
                            }
                        }
                    }
                }
                format!("Copy {}", max_num.max(count) + 1)
            }
        };

        let clamped_edits = source.edits.clamped();
        let copy = PhotoRecord {
            id: Uuid::new_v4().to_string(),
            file_path: source.file_path,
            file_name: source.file_name,
            folder_path: source.folder_path,
            width: source.width,
            height: source.height,
            file_size: source.file_size,
            format: source.format,
            captured_at: source.captured_at,
            imported_at: Utc::now().to_rfc3339(),
            rating: source.rating.min(5),
            flag: source.flag,
            color_label: source.color_label,
            exif: source.exif,
            edits: clamped_edits,
            is_virtual_copy: true,
            parent_photo_id: Some(master_id),
            copy_name: Some(resolved_copy_name),
            keywords: source.keywords.clone(),
            iptc: source.iptc.clone(),
            stack_id: None,
            stack_order: 0,
            source_uid: None,
            content_hash: source.content_hash,
            remote_folder_name: source.remote_folder_name,
            paired_source_uids_json: None,
        };

        let mut stmt = conn
            .prepare_cached(PHOTO_INSERT_OR_IGNORE_SQL)
            .map_err(|e| format!("Failed to prepare virtual copy insert: {}", e))?;
        execute_photo_insert(&mut stmt, &copy)?;

        if !source.keywords.is_empty() {
            let now = Utc::now().to_rfc3339();
            conn.execute(
                "INSERT OR IGNORE INTO photo_keywords (photo_id, keyword_id, added_at) \
                 SELECT ?1, keyword_id, ?3 FROM photo_keywords WHERE photo_id = ?2",
                params![copy.id, photo_id, now],
            )
            .map_err(|e| format!("Failed to copy keywords to virtual copy: {}", e))?;
        }

        Ok(copy)
    }

    /// Returns active catalog photo IDs (other than `photo_id`) that share the same
    /// backing `file_path` or are virtual copies of `photo_id`, preventing disk deletion
    /// of a file still referenced by surviving catalog entries.
    pub fn find_other_active_refs_for_path(
        &self,
        photo_id: &str,
        file_path: &str,
        parent_photo_id: Option<&str>,
    ) -> Result<Vec<String>, String> {
        let conn = self.lock_conn()?;
        let mut stmt = conn
            .prepare(
                "SELECT id FROM photos \
                 WHERE deleted_at IS NULL \
                   AND id != ?1 \
                   AND (file_path = ?2 OR parent_photo_id = ?1 OR (?3 IS NOT NULL AND (id = ?3 OR parent_photo_id = ?3)))",
            )
            .map_err(|e| format!("Failed to prepare shared-path reference query: {}", e))?;
        let rows = stmt
            .query_map(params![photo_id, file_path, parent_photo_id], |row| {
                row.get::<_, String>(0)
            })
            .map_err(|e| format!("Failed to query shared-path references: {}", e))?;
        let mut ids = Vec::new();
        for row in rows.flatten() {
            ids.push(row);
        }
        Ok(ids)
    }

    /// Permanently removes a photo row from SQLite (cascading all 6 child tables via
    /// `ON DELETE CASCADE`) after its backing file has been safely moved to OS Trash.
    /// Also unstacks any remaining singleton stack left with `< 2` photos.
    pub fn hard_delete_photo(&self, photo_id: &str) -> Result<bool, String> {
        let conn = self.lock_conn()?;
        let prev_stack: Option<String> = conn
            .query_row(
                "SELECT stack_id FROM photos WHERE id = ?1",
                params![photo_id],
                |row| row.get(0),
            )
            .ok()
            .flatten();

        let affected = conn
            .execute("DELETE FROM photos WHERE id = ?1", params![photo_id])
            .map_err(|e| format!("Failed to hard-delete trashed photo '{}': {}", photo_id, e))?;

        if affected > 0 {
            if let Some(sid) = prev_stack {
                let remaining: i64 = conn
                    .query_row(
                        "SELECT COUNT(*) FROM photos WHERE deleted_at IS NULL AND stack_id = ?1",
                        params![sid],
                        |row| row.get(0),
                    )
                    .unwrap_or(0);
                if remaining < 2 {
                    let _ = conn.execute(
                        "UPDATE photos SET stack_id = NULL, stack_order = 0 WHERE stack_id = ?1",
                        params![sid],
                    );
                }
            }
        }
        Ok(affected > 0)
    }

    /// Returns `(existing_source_uids, existing_content_hashes)` for all active catalog photos,
    /// including shadowed twin Drive UIDs stored in `paired_source_uids_json` so subsequent syncs
    /// skip both the imported RAW master and its paired JPEG twin.
    pub fn list_existing_source_uids_and_hashes(
        &self,
    ) -> Result<(HashSet<String>, HashSet<String>), String> {
        let conn = self.lock_conn()?;
        let mut stmt = conn
            .prepare(
                "SELECT source_uid, content_hash, paired_source_uids_json \
                 FROM photos \
                 WHERE deleted_at IS NULL \
                   AND (source_uid IS NOT NULL OR content_hash IS NOT NULL OR paired_source_uids_json IS NOT NULL)",
            )
            .map_err(|e| format!("Failed to prepare cloud dedupe index query: {}", e))?;
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, Option<String>>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, Option<String>>(2)?,
                ))
            })
            .map_err(|e| format!("Failed to execute cloud dedupe index query: {}", e))?;

        let mut uids = HashSet::new();
        let mut hashes = HashSet::new();
        for row_res in rows {
            let (uid_opt, hash_opt, paired_opt) =
                row_res.map_err(|e| format!("Failed to decode cloud dedupe row: {}", e))?;
            if let Some(uid) = uid_opt.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                uids.insert(uid.to_string());
            }
            if let Some(hash) = hash_opt.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                hashes.insert(hash.to_ascii_lowercase());
            }
            if let Some(paired_json) = paired_opt
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                if let Ok(paired_list) = serde_json::from_str::<Vec<String>>(paired_json) {
                    for p in paired_list {
                        let trimmed = p.trim();
                        if !trimmed.is_empty() {
                            uids.insert(trimmed.to_string());
                        }
                    }
                }
            }
        }
        Ok((uids, hashes))
    }

    /// Fetches active catalog photos matching `ids`, preserving the requested order.
    pub fn get_photos_by_ids(&self, ids: &[String]) -> Result<Vec<PhotoRecord>, String> {
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        let conn = self.lock_conn()?;
        let mut out = Vec::with_capacity(ids.len());
        for id in ids {
            if let Some(photo) = Self::get_photo_with_conn(&conn, id)? {
                out.push(photo);
            }
        }
        Ok(out)
    }

    /// Permanently removes a photo record from SQLite (with child cascade and singleton stack cleanup).
    pub fn delete_photo_record_by_id(&self, id: &str) -> Result<bool, String> {
        self.hard_delete_photo(id)
    }

    /// Counts active catalog entries referencing `file_path` (virtual-copy safety guard).
    pub fn count_photos_by_file_path(&self, file_path: &str) -> Result<usize, String> {
        let conn = self.lock_conn()?;
        let count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM photos WHERE file_path = ?1 AND deleted_at IS NULL",
                params![file_path],
                |row| row.get(0),
            )
            .map_err(|e| format!("Failed to count photos for file_path: {}", e))?;
        Ok(count.max(0) as usize)
    }

    /// Updates v11 cloud sync provenance metadata on an existing catalog photo.
    pub fn update_photo_cloud_metadata(
        &self,
        photo_id: &str,
        source_uid: Option<&str>,
        content_hash: Option<&str>,
        remote_folder_name: Option<&str>,
        paired_source_uids_json: Option<&str>,
    ) -> Result<(), String> {
        let conn = self.lock_conn()?;
        let uid = non_empty_trimmed(source_uid);
        let hash = non_empty_trimmed(content_hash);
        let folder = non_empty_trimmed(remote_folder_name);
        let paired = non_empty_trimmed(paired_source_uids_json);
        let updated = conn
            .execute(
                "UPDATE photos \
                 SET source_uid = ?1, content_hash = ?2, remote_folder_name = ?3, paired_source_uids_json = ?4 \
                 WHERE id = ?5",
                params![uid, hash, folder, paired, photo_id],
            )
            .map_err(|e| {
                format!(
                    "Failed to update cloud metadata for photo '{}': {}",
                    photo_id, e
                )
            })?;
        if updated == 0 {
            return Err(format!("Photo '{}' not found in catalog", photo_id));
        }
        Ok(())
    }

    /// Lists photo eviction states (rejected / soft-deleted / delivered) for Drive local cache management.
    pub fn list_drive_cache_photo_states(&self) -> Result<Vec<DriveCachePhotoState>, String> {
        let conn = self.lock_conn()?;
        let mut stmt = conn
            .prepare(
                "SELECT p.id, p.file_path, p.flag, p.deleted_at, p.imported_at, \
                        (EXISTS (SELECT 1 FROM photo_publish_state pps WHERE pps.photo_id = p.id) \
                         OR EXISTS (SELECT 1 FROM pipeline_outbox po WHERE po.photo_id = p.id AND po.status = 'delivered')) \
                 FROM photos p",
            )
            .map_err(|e| format!("Failed to prepare drive cache photo state query: {}", e))?;
        let rows = stmt
            .query_map([], |row| {
                let flag: String = row.get(2)?;
                let deleted_at: Option<String> = row.get(3)?;
                let delivered_raw: i64 = row.get(5)?;
                Ok(DriveCachePhotoState {
                    photo_id: row.get(0)?,
                    file_path: row.get(1)?,
                    is_rejected: flag.eq_ignore_ascii_case("reject"),
                    is_soft_deleted: deleted_at.is_some(),
                    is_delivered: delivered_raw != 0,
                    imported_at: row.get(4)?,
                })
            })
            .map_err(|e| format!("Failed to execute drive cache photo state query: {}", e))?;
        let mut out = Vec::new();
        for row_res in rows {
            out.push(row_res.map_err(|e| format!("Failed to decode cache state row: {}", e))?);
        }
        Ok(out)
    }
}
