use std::collections::HashMap;

use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension};
use uuid::Uuid;

use super::CatalogDb;
use crate::models::{KeywordRecord, PhotoRecord};

impl CatalogDb {
    pub fn list_keywords(&self) -> Result<Vec<KeywordRecord>, String> {
        let conn = self.lock_conn()?;
        let mut stmt = conn
            .prepare(
                "SELECT k.id, k.name, COUNT(pk.photo_id) AS photo_count \
                 FROM keywords k \
                 INNER JOIN photo_keywords pk ON k.id = pk.keyword_id \
                 INNER JOIN photos p ON p.id = pk.photo_id AND p.deleted_at IS NULL \
                 GROUP BY k.id, k.name \
                 HAVING COUNT(pk.photo_id) > 0 \
                 ORDER BY photo_count DESC, k.name ASC",
            )
            .map_err(|e| format!("Failed to prepare list_keywords query: {}", e))?;

        let rows = stmt
            .query_map([], |row| {
                let count_raw: i64 = row.get(2)?;
                Ok(KeywordRecord {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    photo_count: count_raw.max(0) as usize,
                })
            })
            .map_err(|e| format!("Failed to execute list_keywords query: {}", e))?;

        let mut keywords = Vec::new();
        for row in rows {
            keywords.push(row.map_err(|e| format!("Failed to decode keyword row: {}", e))?);
        }
        Ok(keywords)
    }

    pub fn add_keywords(&self, photo_id: &str, keywords: &[String]) -> Result<PhotoRecord, String> {
        let conn = self.lock_conn()?;
        Self::get_photo_with_conn(&conn, photo_id)?
            .ok_or_else(|| format!("Photo '{}' not found in catalog", photo_id))?;

        let now = Utc::now().to_rfc3339();
        for raw_tag in keywords {
            let normalized = normalize_keyword(raw_tag);
            if normalized.is_empty() {
                continue;
            }
            let kw_id = upsert_keyword(&conn, &normalized, &now)?;
            conn.execute(
                "INSERT OR IGNORE INTO photo_keywords (photo_id, keyword_id, added_at) \
                 VALUES (?1, ?2, ?3)",
                params![photo_id, kw_id, now],
            )
            .map_err(|e| {
                format!(
                    "Failed to attach keyword '{}' to photo '{}': {}",
                    normalized, photo_id, e
                )
            })?;
        }

        Self::get_photo_with_conn(&conn, photo_id)?
            .ok_or_else(|| format!("Photo '{}' not found after keyword update", photo_id))
    }

    pub fn remove_keyword(&self, photo_id: &str, keyword: &str) -> Result<PhotoRecord, String> {
        let conn = self.lock_conn()?;
        Self::get_photo_with_conn(&conn, photo_id)?
            .ok_or_else(|| format!("Photo '{}' not found in catalog", photo_id))?;

        let trimmed = keyword.trim();
        if !trimmed.is_empty() {
            let kw_id: Option<String> = conn
                .query_row(
                    "SELECT id FROM keywords WHERE LOWER(name) = LOWER(?1) LIMIT 1",
                    params![trimmed],
                    |row| row.get(0),
                )
                .optional()
                .map_err(|e| format!("Failed to look up keyword '{}': {}", trimmed, e))?;

            if let Some(id) = kw_id {
                conn.execute(
                    "DELETE FROM photo_keywords WHERE photo_id = ?1 AND keyword_id = ?2",
                    params![photo_id, id],
                )
                .map_err(|e| {
                    format!(
                        "Failed to remove keyword '{}' from photo '{}': {}",
                        trimmed, photo_id, e
                    )
                })?;
                prune_orphan_keywords(&conn)?;
            }
        }

        Self::get_photo_with_conn(&conn, photo_id)?
            .ok_or_else(|| format!("Photo '{}' not found after keyword removal", photo_id))
    }

    pub fn replace_photo_keywords(
        &self,
        photo_id: &str,
        keywords: &[String],
    ) -> Result<PhotoRecord, String> {
        let conn = self.lock_conn()?;
        Self::get_photo_with_conn(&conn, photo_id)?
            .ok_or_else(|| format!("Photo '{}' not found in catalog", photo_id))?;

        conn.execute(
            "DELETE FROM photo_keywords WHERE photo_id = ?1",
            params![photo_id],
        )
        .map_err(|e| format!("Failed to clear keywords for photo '{}': {}", photo_id, e))?;

        let now = Utc::now().to_rfc3339();
        for raw_tag in keywords {
            let normalized = normalize_keyword(raw_tag);
            if normalized.is_empty() {
                continue;
            }
            let kw_id = upsert_keyword(&conn, &normalized, &now)?;
            conn.execute(
                "INSERT OR IGNORE INTO photo_keywords (photo_id, keyword_id, added_at) \
                 VALUES (?1, ?2, ?3)",
                params![photo_id, kw_id, now],
            )
            .map_err(|e| {
                format!(
                    "Failed to attach keyword '{}' to photo '{}': {}",
                    normalized, photo_id, e
                )
            })?;
        }
        prune_orphan_keywords(&conn)?;

        Self::get_photo_with_conn(&conn, photo_id)?
            .ok_or_else(|| format!("Photo '{}' not found after replacing keywords", photo_id))
    }
}

fn normalize_keyword(raw: &str) -> String {
    raw.trim().to_lowercase().chars().take(64).collect()
}

fn upsert_keyword(conn: &Connection, name: &str, now: &str) -> Result<String, String> {
    if let Some(existing_id) = conn
        .query_row(
            "SELECT id FROM keywords WHERE LOWER(name) = LOWER(?1) LIMIT 1",
            params![name],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .map_err(|e| format!("Failed to query keyword '{}': {}", name, e))?
    {
        return Ok(existing_id);
    }

    let id = Uuid::new_v4().to_string();
    conn.execute(
        "INSERT INTO keywords (id, name, created_at) VALUES (?1, ?2, ?3)",
        params![id, name, now],
    )
    .map_err(|e| format!("Failed to insert keyword '{}': {}", name, e))?;
    Ok(id)
}

pub(super) fn prune_orphan_keywords(conn: &Connection) -> Result<(), String> {
    conn.execute(
        "DELETE FROM keywords WHERE NOT EXISTS \
         (SELECT 1 FROM photo_keywords pk WHERE pk.keyword_id = keywords.id)",
        [],
    )
    .map_err(|e| format!("Failed to prune orphaned keywords: {}", e))?;
    Ok(())
}

pub(super) fn load_keywords_for_photo(
    conn: &Connection,
    photo_id: &str,
) -> Result<Vec<String>, String> {
    let mut stmt = conn
        .prepare_cached(
            "SELECT k.name FROM photo_keywords pk \
             INNER JOIN keywords k ON k.id = pk.keyword_id \
             WHERE pk.photo_id = ?1 \
             ORDER BY k.name ASC",
        )
        .map_err(|e| format!("Failed to prepare photo keywords query: {}", e))?;
    let rows = stmt
        .query_map(params![photo_id], |row| row.get::<_, String>(0))
        .map_err(|e| format!("Failed to load keywords for photo '{}': {}", photo_id, e))?;
    let mut tags = Vec::new();
    for row in rows {
        tags.push(row.map_err(|e| format!("Failed to decode keyword name: {}", e))?);
    }
    Ok(tags)
}

pub(super) fn attach_keywords_batch(
    conn: &Connection,
    photos: &mut [PhotoRecord],
) -> Result<(), String> {
    if photos.is_empty() {
        return Ok(());
    }
    let mut stmt = conn
        .prepare_cached(
            "SELECT pk.photo_id, k.name FROM photo_keywords pk \
             INNER JOIN keywords k ON k.id = pk.keyword_id \
             INNER JOIN photos p ON p.id = pk.photo_id AND p.deleted_at IS NULL \
             ORDER BY k.name ASC",
        )
        .map_err(|e| format!("Failed to prepare batch keywords query: {}", e))?;
    let rows = stmt
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(|e| format!("Failed to execute batch keywords query: {}", e))?;

    let mut map: HashMap<String, Vec<String>> = HashMap::new();
    for row in rows {
        let (pid, name) = row.map_err(|e| format!("Failed to decode keyword link: {}", e))?;
        map.entry(pid).or_default().push(name);
    }

    if !map.is_empty() {
        for photo in photos.iter_mut() {
            if let Some(tags) = map.remove(&photo.id) {
                photo.keywords = tags;
            }
        }
    }
    Ok(())
}
