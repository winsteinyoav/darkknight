use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension, Row};
use uuid::Uuid;

use super::CatalogDb;
use crate::models::{
    CollectionPhotosInput, CollectionRecord, CreateCollectionInput, CreateSmartCollectionInput,
    SmartCollectionRecord, SmartCollectionRule, SmartMatchMode,
};
use crate::smart_collections::photo_matches_smart_collection;

impl CatalogDb {
    pub fn list_collections(&self) -> Result<Vec<CollectionRecord>, String> {
        let conn = self.lock_conn()?;
        let mut stmt = conn
            .prepare(
                "SELECT c.id, c.name, COUNT(p.id) AS photo_count, c.created_at \
                 FROM collections c \
                 LEFT JOIN collection_photos cp ON c.id = cp.collection_id \
                 LEFT JOIN photos p ON p.id = cp.photo_id AND p.deleted_at IS NULL \
                 GROUP BY c.id, c.name, c.created_at \
                 ORDER BY c.name ASC",
            )
            .map_err(|e| format!("Failed to prepare list_collections query: {}", e))?;

        let rows = stmt
            .query_map([], row_to_collection_record)
            .map_err(|e| format!("Failed to execute list_collections query: {}", e))?;

        let mut collections = Vec::new();
        for row in rows {
            collections.push(row.map_err(|e| format!("Failed to decode collection row: {}", e))?);
        }
        Ok(collections)
    }

    pub fn create_collection(
        &self,
        input: &CreateCollectionInput,
    ) -> Result<CollectionRecord, String> {
        let trimmed_name = input.name.trim();
        if trimmed_name.is_empty() {
            return Err("Collection name cannot be empty".to_string());
        }
        let name: String = trimmed_name.chars().take(64).collect();

        let collection = CollectionRecord {
            id: Uuid::new_v4().to_string(),
            name,
            photo_count: 0,
            created_at: Utc::now().to_rfc3339(),
        };

        let conn = self.lock_conn()?;
        conn.execute(
            "INSERT INTO collections (id, name, created_at) VALUES (?1, ?2, ?3)",
            params![collection.id, collection.name, collection.created_at],
        )
        .map_err(|e| format!("Failed to create collection '{}': {}", collection.name, e))?;

        Ok(collection)
    }

    pub fn delete_collection(&self, collection_id: &str) -> Result<bool, String> {
        let conn = self.lock_conn()?;
        let deleted = conn
            .execute(
                "DELETE FROM collections WHERE id = ?1",
                params![collection_id],
            )
            .map_err(|e| format!("Failed to delete collection '{}': {}", collection_id, e))?;
        Ok(deleted > 0)
    }

    pub fn add_to_collection(
        &self,
        input: &CollectionPhotosInput,
    ) -> Result<CollectionRecord, String> {
        let conn = self.lock_conn()?;
        Self::get_collection_with_conn(&conn, &input.collection_id)?
            .ok_or_else(|| format!("Collection '{}' not found in catalog", input.collection_id))?;

        let now = Utc::now().to_rfc3339();
        for photo_id in &input.photo_ids {
            conn.execute(
                "INSERT OR IGNORE INTO collection_photos (collection_id, photo_id, added_at) \
                 SELECT ?1, id, ?3 FROM photos WHERE id = ?2 AND deleted_at IS NULL",
                params![input.collection_id, photo_id, now],
            )
            .map_err(|e| {
                format!(
                    "Failed to add photo '{}' to collection '{}': {}",
                    photo_id, input.collection_id, e
                )
            })?;
        }

        Self::get_collection_with_conn(&conn, &input.collection_id)?.ok_or_else(|| {
            format!(
                "Collection '{}' not found after update",
                input.collection_id
            )
        })
    }

    pub fn remove_from_collection(
        &self,
        input: &CollectionPhotosInput,
    ) -> Result<CollectionRecord, String> {
        let conn = self.lock_conn()?;
        Self::get_collection_with_conn(&conn, &input.collection_id)?
            .ok_or_else(|| format!("Collection '{}' not found in catalog", input.collection_id))?;

        for photo_id in &input.photo_ids {
            conn.execute(
                "DELETE FROM collection_photos WHERE collection_id = ?1 AND photo_id = ?2",
                params![input.collection_id, photo_id],
            )
            .map_err(|e| {
                format!(
                    "Failed to remove photo '{}' from collection '{}': {}",
                    photo_id, input.collection_id, e
                )
            })?;
        }

        Self::get_collection_with_conn(&conn, &input.collection_id)?.ok_or_else(|| {
            format!(
                "Collection '{}' not found after update",
                input.collection_id
            )
        })
    }

    pub fn list_smart_collections(&self) -> Result<Vec<SmartCollectionRecord>, String> {
        let conn = self.lock_conn()?;
        let all_photos = Self::load_all_photos_with_conn(&conn)?;

        let mut stmt = conn
            .prepare(
                "SELECT id, name, match_mode, rules_json, is_builtin, created_at \
                 FROM smart_collections \
                 ORDER BY is_builtin DESC, name ASC",
            )
            .map_err(|e| format!("Failed to prepare list_smart_collections query: {}", e))?;

        let rows = stmt
            .query_map([], |row| {
                let mode_str: String = row.get(2)?;
                let rules_json: String = row.get(3)?;
                let is_builtin_int: i64 = row.get(4)?;
                let rules: Vec<SmartCollectionRule> =
                    serde_json::from_str(&rules_json).unwrap_or_default();
                Ok(SmartCollectionRecord {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    match_mode: SmartMatchMode::from_db_str(&mode_str),
                    rules,
                    is_builtin: is_builtin_int != 0,
                    photo_count: 0,
                    created_at: row.get(5)?,
                })
            })
            .map_err(|e| format!("Failed to execute list_smart_collections query: {}", e))?;

        let mut collections = Vec::new();
        for row in rows {
            let mut rec =
                row.map_err(|e| format!("Failed to decode smart collection row: {}", e))?;
            rec.photo_count = all_photos
                .iter()
                .filter(|p| photo_matches_smart_collection(p, rec.match_mode, &rec.rules))
                .count();
            collections.push(rec);
        }
        Ok(collections)
    }

    pub fn create_smart_collection(
        &self,
        input: &CreateSmartCollectionInput,
    ) -> Result<SmartCollectionRecord, String> {
        let trimmed_name = input.name.trim();
        if trimmed_name.is_empty() {
            return Err("Smart collection name cannot be empty".to_string());
        }
        if input.rules.is_empty() {
            return Err("Smart collection requires at least one rule".to_string());
        }
        let name: String = trimmed_name.chars().take(64).collect();
        let rules_json = serde_json::to_string(&input.rules)
            .map_err(|e| format!("Failed to serialize smart collection rules: {}", e))?;

        let conn = self.lock_conn()?;
        let id = Uuid::new_v4().to_string();
        let created_at = Utc::now().to_rfc3339();

        conn.execute(
            "INSERT INTO smart_collections \
             (id, name, match_mode, rules_json, is_builtin, created_at) \
             VALUES (?1, ?2, ?3, ?4, 0, ?5)",
            params![id, name, input.match_mode.as_str(), rules_json, created_at],
        )
        .map_err(|e| format!("Failed to create smart collection '{}': {}", name, e))?;

        let all_photos = Self::load_all_photos_with_conn(&conn)?;
        let photo_count = all_photos
            .iter()
            .filter(|p| photo_matches_smart_collection(p, input.match_mode, &input.rules))
            .count();

        Ok(SmartCollectionRecord {
            id,
            name,
            match_mode: input.match_mode,
            rules: input.rules.clone(),
            is_builtin: false,
            photo_count,
            created_at,
        })
    }

    pub fn delete_smart_collection(&self, smart_collection_id: &str) -> Result<bool, String> {
        let conn = self.lock_conn()?;
        let is_builtin: Option<i64> = conn
            .query_row(
                "SELECT is_builtin FROM smart_collections WHERE id = ?1",
                params![smart_collection_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| {
                format!(
                    "Failed to look up smart collection '{}': {}",
                    smart_collection_id, e
                )
            })?;

        match is_builtin {
            None => Ok(false),
            Some(flag) if flag != 0 => Err("Cannot delete built-in smart collection".to_string()),
            Some(_) => {
                let deleted = conn
                    .execute(
                        "DELETE FROM smart_collections WHERE id = ?1 AND is_builtin = 0",
                        params![smart_collection_id],
                    )
                    .map_err(|e| {
                        format!(
                            "Failed to delete smart collection '{}': {}",
                            smart_collection_id, e
                        )
                    })?;
                Ok(deleted > 0)
            }
        }
    }

    pub(super) fn get_smart_collection_spec(
        conn: &Connection,
        smart_collection_id: &str,
    ) -> Result<Option<(SmartMatchMode, Vec<SmartCollectionRule>)>, String> {
        let row: Option<(String, String)> = conn
            .query_row(
                "SELECT match_mode, rules_json FROM smart_collections WHERE id = ?1",
                params![smart_collection_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(|e| {
                format!(
                    "Failed to load smart collection '{}': {}",
                    smart_collection_id, e
                )
            })?;

        Ok(row.map(|(mode_str, rules_json)| {
            let rules: Vec<SmartCollectionRule> =
                serde_json::from_str(&rules_json).unwrap_or_default();
            (SmartMatchMode::from_db_str(&mode_str), rules)
        }))
    }

    fn get_collection_with_conn(
        conn: &Connection,
        collection_id: &str,
    ) -> Result<Option<CollectionRecord>, String> {
        conn.query_row(
            "SELECT c.id, c.name, COUNT(p.id) AS photo_count, c.created_at \
             FROM collections c \
             LEFT JOIN collection_photos cp ON c.id = cp.collection_id \
             LEFT JOIN photos p ON p.id = cp.photo_id AND p.deleted_at IS NULL \
             WHERE c.id = ?1 \
             GROUP BY c.id, c.name, c.created_at",
            params![collection_id],
            row_to_collection_record,
        )
        .optional()
        .map_err(|e| format!("Failed to fetch collection '{}': {}", collection_id, e))
    }
}

fn row_to_collection_record(row: &Row<'_>) -> rusqlite::Result<CollectionRecord> {
    let count_raw: i64 = row.get(2)?;
    Ok(CollectionRecord {
        id: row.get(0)?,
        name: row.get(1)?,
        photo_count: count_raw.max(0) as usize,
        created_at: row.get(3)?,
    })
}
