//! Sprint v0.62.0 — Persistent SQLite Analysis Cache (`photo_analysis_cache`, schema v8).
//!
//! Stores 64-bit `dHash` fingerprints and native 1:1 / 14-bit raw Bayer sensor quality
//! assessments keyed by `(photo_id, file_mtime, file_size, analyzer_version)` so post-import
//! background pre-indexing and repeat Duplicate/Burst scans resolve in milliseconds.

use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::time::UNIX_EPOCH;

use chrono::Utc;
use rusqlite::params;

use super::CatalogDb;
use crate::imaging::rotation_hash::{decode_cached_dhash_v2, RotationBankFingerprint};

/// Bump whenever the noise/focus/sensor scoring algorithm changes to auto-invalidate stale rows.
pub const CULL_ANALYZER_VERSION: i32 = 2;

#[derive(Debug, Clone)]
pub struct CachedPhotoAnalysis {
    pub file_mtime: i64,
    pub file_size: i64,
    pub analyzer_version: i32,
    pub dhash: Option<u64>,
    pub rotation_fp: Option<RotationBankFingerprint>,
    pub assessment_json: Option<String>,
}

/// Fast O(1) filesystem metadata key `(mtime_unix_secs, byte_len)` for cache freshness & offline checks.
pub fn file_mtime_and_size(path: &Path) -> Option<(i64, i64)> {
    let meta = fs::metadata(path).ok()?;
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    Some((mtime, meta.len() as i64))
}

impl CatalogDb {
    pub fn load_analysis_cache(&self) -> Result<HashMap<String, CachedPhotoAnalysis>, String> {
        let conn = self.lock_conn()?;
        let mut stmt = conn
            .prepare(
                "SELECT photo_id, file_mtime, file_size, analyzer_version, dhash, assessment_json \
                 FROM photo_analysis_cache",
            )
            .map_err(|e| format!("Failed to prepare analysis cache query: {}", e))?;
        let rows = stmt
            .query_map([], |row| {
                let id: String = row.get(0)?;
                let file_mtime: i64 = row.get(1)?;
                let file_size: i64 = row.get(2)?;
                let analyzer_version: i32 = row.get(3)?;
                let dhash_hex: Option<String> = row.get(4)?;
                let assessment_json: Option<String> = row.get(5)?;
                let (dhash, rotation_fp) = dhash_hex
                    .as_deref()
                    .map(decode_cached_dhash_v2)
                    .unwrap_or((None, None));
                Ok((
                    id,
                    CachedPhotoAnalysis {
                        file_mtime,
                        file_size,
                        analyzer_version,
                        dhash,
                        rotation_fp,
                        assessment_json,
                    },
                ))
            })
            .map_err(|e| format!("Failed to query analysis cache: {}", e))?;

        let mut map = HashMap::new();
        for row in rows.flatten() {
            map.insert(row.0, row.1);
        }
        Ok(map)
    }

    /// Lightweight metadata-only scan for background pre-hasher (skips `assessment_json` blobs).
    /// Checks for `;v2;` suffix so legacy 0°-only rows automatically upgrade to rotation banks.
    pub fn load_analysis_dhash_meta(&self) -> Result<HashMap<String, (i64, i64, bool)>, String> {
        let conn = self.lock_conn()?;
        let mut stmt = conn
            .prepare(
                "SELECT photo_id, file_mtime, file_size, dhash LIKE '%;v2;%' \
                 FROM photo_analysis_cache",
            )
            .map_err(|e| format!("Failed to prepare dhash meta query: {}", e))?;
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    (
                        row.get::<_, i64>(1)?,
                        row.get::<_, i64>(2)?,
                        row.get::<_, bool>(3)?,
                    ),
                ))
            })
            .map_err(|e| format!("Failed to query dhash meta: {}", e))?;
        let mut map = HashMap::new();
        for row in rows.flatten() {
            map.insert(row.0, row.1);
        }
        Ok(map)
    }

    pub fn upsert_analysis_dhashes(
        &self,
        entries: &[(String, i64, i64, u64)],
    ) -> Result<(), String> {
        let encoded: Vec<(String, i64, i64, String)> = entries
            .iter()
            .map(|(id, m, s, h)| (id.clone(), *m, *s, format!("{:016x}", h)))
            .collect();
        self.upsert_analysis_fingerprints(&encoded)
    }

    pub fn upsert_analysis_fingerprints(
        &self,
        entries: &[(String, i64, i64, String)],
    ) -> Result<(), String> {
        if entries.is_empty() {
            return Ok(());
        }
        let mut conn = self.lock_conn()?;
        let tx = conn
            .transaction()
            .map_err(|e| format!("Failed to begin dhash cache tx: {}", e))?;
        let now = Utc::now().to_rfc3339();
        {
            let mut stmt = tx
                .prepare(
                    "INSERT INTO photo_analysis_cache \
                     (photo_id, file_mtime, file_size, analyzer_version, dhash, assessment_json, updated_at) \
                     VALUES (?1, ?2, ?3, ?4, ?5, NULL, ?6) \
                     ON CONFLICT(photo_id) DO UPDATE SET \
                       dhash = excluded.dhash, \
                       assessment_json = CASE \
                         WHEN photo_analysis_cache.file_mtime = excluded.file_mtime \
                          AND photo_analysis_cache.file_size = excluded.file_size \
                          AND photo_analysis_cache.analyzer_version = excluded.analyzer_version \
                         THEN photo_analysis_cache.assessment_json \
                         ELSE NULL \
                       END, \
                       file_mtime = excluded.file_mtime, \
                       file_size = excluded.file_size, \
                       analyzer_version = excluded.analyzer_version, \
                       updated_at = excluded.updated_at",
                )
                .map_err(|e| format!("Failed to prepare dhash upsert: {}", e))?;
            for (photo_id, mtime, size, encoded_fp) in entries {
                let _ = stmt.execute(params![
                    photo_id,
                    mtime,
                    size,
                    CULL_ANALYZER_VERSION,
                    encoded_fp,
                    now
                ]);
            }
        }
        tx.commit()
            .map_err(|e| format!("Failed to commit dhash cache tx: {}", e))
    }

    pub fn upsert_analysis_assessments(
        &self,
        entries: &[(String, i64, i64, String)],
    ) -> Result<(), String> {
        if entries.is_empty() {
            return Ok(());
        }
        let mut conn = self.lock_conn()?;
        let tx = conn
            .transaction()
            .map_err(|e| format!("Failed to begin assessment cache tx: {}", e))?;
        let now = Utc::now().to_rfc3339();
        {
            let mut stmt = tx
                .prepare(
                    "INSERT INTO photo_analysis_cache \
                     (photo_id, file_mtime, file_size, analyzer_version, dhash, assessment_json, updated_at) \
                     VALUES (?1, ?2, ?3, ?4, NULL, ?5, ?6) \
                     ON CONFLICT(photo_id) DO UPDATE SET \
                       assessment_json = excluded.assessment_json, \
                       dhash = CASE \
                         WHEN photo_analysis_cache.file_mtime = excluded.file_mtime \
                          AND photo_analysis_cache.file_size = excluded.file_size \
                         THEN photo_analysis_cache.dhash \
                         ELSE NULL \
                       END, \
                       file_mtime = excluded.file_mtime, \
                       file_size = excluded.file_size, \
                       analyzer_version = excluded.analyzer_version, \
                       updated_at = excluded.updated_at",
                )
                .map_err(|e| format!("Failed to prepare assessment upsert: {}", e))?;
            for (photo_id, mtime, size, json) in entries {
                let _ = stmt.execute(params![
                    photo_id,
                    mtime,
                    size,
                    CULL_ANALYZER_VERSION,
                    json,
                    now
                ]);
            }
        }
        tx.commit()
            .map_err(|e| format!("Failed to commit assessment cache tx: {}", e))
    }
}
