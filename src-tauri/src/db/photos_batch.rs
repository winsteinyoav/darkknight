//! Atomic batch photo mutations (`ARCH-075`, `ARCH-076`, `ARCH-077`):
//! batch inserts/edits/IPTC, capture time shift, manual stacking/unstacking, and burst auto-stack.

use std::collections::HashSet;

use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use uuid::Uuid;

use super::datetime::{parse_timestamp_epoch_seconds, shift_timestamp_by_seconds};
use super::photos::{execute_photo_insert, serialize_iptc_opt, PHOTO_INSERT_OR_IGNORE_SQL};
use super::{row_to_photo_record, studio, CatalogDb, PHOTO_SELECT_COLS};
use crate::models::{
    AutoStackResult, BatchEditUpdateItem, BatchSyncEditsResult, IptcMetadata, PhotoRecord,
    ShiftCaptureTimeInput, ShiftCaptureTimeResult, StackOperationResult,
};

fn shift_exif_json_datetime(exif_json: &str, offset_seconds: i64) -> Option<String> {
    if !exif_json.contains("dateTimeOriginal") && !exif_json.contains("date_time_original") {
        return None;
    }
    let mut val: serde_json::Value = serde_json::from_str(exif_json).ok()?;
    let obj = val.as_object_mut()?;
    let mut changed = false;
    for key in ["dateTimeOriginal", "date_time_original"] {
        if let Some(raw) = obj.get(key).and_then(|v| v.as_str()) {
            if let Some(shifted) = shift_timestamp_by_seconds(raw, offset_seconds) {
                obj.insert(key.to_string(), serde_json::Value::String(shifted));
                changed = true;
            }
        }
    }
    changed.then(|| serde_json::to_string(&val).ok()).flatten()
}

fn read_back_photos_in_tx(conn: &Connection, ids: &[String]) -> Result<Vec<PhotoRecord>, String> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let mut photos = Vec::with_capacity(ids.len());
    {
        let sql = format!(
            "SELECT {} FROM photos WHERE id = ?1 AND deleted_at IS NULL",
            PHOTO_SELECT_COLS
        );
        let mut stmt = conn
            .prepare_cached(&sql)
            .map_err(|e| format!("Failed to prepare batch photo readback: {}", e))?;
        for photo_id in ids {
            if let Some(photo) = stmt
                .query_row(params![photo_id], row_to_photo_record)
                .optional()
                .map_err(|e| format!("Failed to read back photo '{}': {}", photo_id, e))?
            {
                photos.push(photo);
            }
        }
    }
    studio::attach_keywords_batch(conn, &mut photos)?;
    Ok(photos)
}

impl CatalogDb {
    /// Inserts a batch of photo records inside a single `BEGIN IMMEDIATE ... COMMIT` transaction.
    pub fn insert_photos_batch(&self, photos: &[PhotoRecord]) -> Result<Vec<PhotoRecord>, String> {
        if photos.is_empty() {
            return Ok(Vec::new());
        }
        let mut conn = self.lock_conn()?;
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| format!("Failed to begin batch insert transaction: {}", e))?;
        let mut inserted = Vec::with_capacity(photos.len());
        {
            let mut purge_stmt = tx
                .prepare_cached(
                    "DELETE FROM photos WHERE file_path = ?1 AND is_virtual_copy = 0 AND deleted_at IS NOT NULL",
                )
                .map_err(|e| format!("Failed to prepare soft-delete purge: {}", e))?;
            let mut stmt = tx
                .prepare_cached(PHOTO_INSERT_OR_IGNORE_SQL)
                .map_err(|e| format!("Failed to prepare batch photo insert: {}", e))?;
            for photo in photos {
                if !photo.is_virtual_copy {
                    let _ = purge_stmt.execute(params![photo.file_path]);
                }
                if execute_photo_insert(&mut stmt, photo)? > 0 {
                    inserted.push(photo.clone());
                }
            }
        }
        tx.commit()
            .map_err(|e| format!("Failed to commit batch insert transaction: {}", e))?;
        Ok(inserted)
    }

    /// Updates edit settings for multiple photos atomically in one SQLite transaction.
    pub fn update_photo_edits_batch(
        &self,
        items: &[BatchEditUpdateItem],
    ) -> Result<BatchSyncEditsResult, String> {
        if items.is_empty() {
            return Ok(BatchSyncEditsResult {
                updated_count: 0,
                photos: Vec::new(),
            });
        }
        let mut conn = self.lock_conn()?;
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| format!("Failed to begin batch edit sync transaction: {}", e))?;
        let mut updated_ids: Vec<String> = Vec::with_capacity(items.len());
        let mut seen: HashSet<String> = HashSet::with_capacity(items.len());
        {
            let mut stmt = tx
                .prepare_cached("UPDATE photos SET edits_json = ?1 WHERE id = ?2")
                .map_err(|e| format!("Failed to prepare batch edit update: {}", e))?;
            for item in items {
                let edits_json = serde_json::to_string(&item.edits.clamped())
                    .map_err(|e| format!("Failed to serialize edit settings: {}", e))?;
                let changed = stmt
                    .execute(params![edits_json, item.photo_id])
                    .map_err(|e| {
                        format!("Failed to update edits for '{}': {}", item.photo_id, e)
                    })?;
                if changed > 0 && seen.insert(item.photo_id.clone()) {
                    updated_ids.push(item.photo_id.clone());
                }
            }
        }
        let photos = read_back_photos_in_tx(&tx, &updated_ids)?;
        tx.commit()
            .map_err(|e| format!("Failed to commit batch edit sync transaction: {}", e))?;
        Ok(BatchSyncEditsResult {
            updated_count: photos.len(),
            photos,
        })
    }

    /// Updates IPTC metadata for multiple photos inside a single atomic SQLite transaction.
    pub fn update_photo_iptc_batch(
        &self,
        photo_ids: &[String],
        iptc: &IptcMetadata,
    ) -> Result<Vec<PhotoRecord>, String> {
        if photo_ids.is_empty() {
            return Ok(Vec::new());
        }
        let iptc_json = serialize_iptc_opt(Some(iptc))?;
        let mut conn = self.lock_conn()?;
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| format!("Failed to begin batch IPTC transaction: {}", e))?;
        let mut updated_ids: Vec<String> = Vec::with_capacity(photo_ids.len());
        let mut seen: HashSet<&str> = HashSet::with_capacity(photo_ids.len());
        {
            let mut stmt = tx
                .prepare_cached("UPDATE photos SET iptc_json = ?1 WHERE id = ?2")
                .map_err(|e| format!("Failed to prepare batch IPTC update: {}", e))?;
            for photo_id in photo_ids {
                let changed = stmt
                    .execute(params![iptc_json, photo_id])
                    .map_err(|e| format!("Failed to update IPTC for '{}': {}", photo_id, e))?;
                if changed > 0 && seen.insert(photo_id.as_str()) {
                    updated_ids.push(photo_id.clone());
                }
            }
        }
        let photos = read_back_photos_in_tx(&tx, &updated_ids)?;
        tx.commit()
            .map_err(|e| format!("Failed to commit batch IPTC transaction: {}", e))?;
        Ok(photos)
    }

    /// Atomically shifts `captured_at` (and any EXIF `date_time_original`) by `offset_seconds`
    /// across all specified photos inside a single `BEGIN IMMEDIATE ... COMMIT` transaction.
    pub fn shift_capture_time_batch(
        &self,
        input: &ShiftCaptureTimeInput,
    ) -> Result<ShiftCaptureTimeResult, String> {
        if input.photo_ids.is_empty() {
            return Ok(ShiftCaptureTimeResult {
                updated_count: 0,
                photos: Vec::new(),
            });
        }
        let mut conn = self.lock_conn()?;
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| format!("Failed to begin capture time shift transaction: {}", e))?;
        let mut updated_ids: Vec<String> = Vec::with_capacity(input.photo_ids.len());
        let mut seen: HashSet<&str> = HashSet::with_capacity(input.photo_ids.len());
        {
            let mut sel = tx
                .prepare_cached(
                    "SELECT captured_at, imported_at, exif_json FROM photos WHERE id = ?1 AND deleted_at IS NULL",
                )
                .map_err(|e| format!("Failed to prepare capture time lookup: {}", e))?;
            let mut upd_cap = tx
                .prepare_cached("UPDATE photos SET captured_at = ?1 WHERE id = ?2")
                .map_err(|e| format!("Failed to prepare capture time update: {}", e))?;
            let mut upd_both = tx
                .prepare_cached("UPDATE photos SET captured_at = ?1, exif_json = ?2 WHERE id = ?3")
                .map_err(|e| format!("Failed to prepare capture+exif time update: {}", e))?;

            for photo_id in &input.photo_ids {
                if !seen.insert(photo_id.as_str()) {
                    continue;
                }
                let row: Option<(Option<String>, String, String)> = sel
                    .query_row(params![photo_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
                    .optional()
                    .map_err(|e| format!("Failed to fetch timestamps for '{}': {}", photo_id, e))?;
                let Some((cap, imp, exif_json)) = row else {
                    continue;
                };
                let base_ts = cap.as_deref().unwrap_or(imp.as_str());
                let Some(shifted_cap) = shift_timestamp_by_seconds(base_ts, input.offset_seconds)
                else {
                    continue;
                };
                if let Some(shifted_exif) =
                    shift_exif_json_datetime(&exif_json, input.offset_seconds)
                {
                    upd_both
                        .execute(params![shifted_cap, shifted_exif, photo_id])
                        .map_err(|e| format!("Failed to shift time for '{}': {}", photo_id, e))?;
                } else {
                    upd_cap
                        .execute(params![shifted_cap, photo_id])
                        .map_err(|e| format!("Failed to shift time for '{}': {}", photo_id, e))?;
                }
                updated_ids.push(photo_id.clone());
            }
        }
        let photos = read_back_photos_in_tx(&tx, &updated_ids)?;
        tx.commit()
            .map_err(|e| format!("Failed to commit capture time shift transaction: {}", e))?;
        Ok(ShiftCaptureTimeResult {
            updated_count: photos.len(),
            photos,
        })
    }

    /// Groups 2+ photos into an atomic stack where `photo_ids[0]` becomes the hero (`stack_order = 0`).
    pub fn stack_photos(&self, photo_ids: &[String]) -> Result<StackOperationResult, String> {
        let mut unique_ids: Vec<String> = Vec::with_capacity(photo_ids.len());
        let mut seen: HashSet<&str> = HashSet::with_capacity(photo_ids.len());
        for raw in photo_ids {
            let trimmed = raw.trim();
            if !trimmed.is_empty() && seen.insert(trimmed) {
                unique_ids.push(trimmed.to_string());
            }
        }
        if unique_ids.len() < 2 {
            return Err("At least 2 distinct photos are required to create a stack".to_string());
        }

        let mut conn = self.lock_conn()?;
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| format!("Failed to begin stack_photos transaction: {}", e))?;

        let mut existing: Vec<(String, Option<String>)> = Vec::with_capacity(unique_ids.len());
        {
            let mut sel = tx
                .prepare_cached("SELECT stack_id FROM photos WHERE id = ?1 AND deleted_at IS NULL")
                .map_err(|e| format!("Failed to prepare stack lookup: {}", e))?;
            for id in &unique_ids {
                if let Some(prev_sid) = sel
                    .query_row(params![id], |r| r.get::<_, Option<String>>(0))
                    .optional()
                    .map_err(|e| format!("Failed to check photo '{}': {}", id, e))?
                {
                    existing.push((id.clone(), prev_sid.filter(|s| !s.trim().is_empty())));
                }
            }
        }
        if existing.len() < 2 {
            return Err("At least 2 existing catalog photos are required to create a stack".into());
        }

        let shared_existing = existing[0]
            .1
            .as_ref()
            .filter(|sid| existing.iter().all(|(_, s)| s.as_ref() == Some(*sid)))
            .cloned();
        let stack_id = shared_existing.unwrap_or_else(|| format!("stack-{}", Uuid::new_v4()));

        let mut old_stacks: HashSet<String> = HashSet::new();
        {
            let mut upd = tx
                .prepare_cached("UPDATE photos SET stack_id = ?1, stack_order = ?2 WHERE id = ?3")
                .map_err(|e| format!("Failed to prepare stack update: {}", e))?;
            for (order, (id, prev_sid)) in existing.iter().enumerate() {
                if let Some(old) = prev_sid {
                    if old != &stack_id {
                        old_stacks.insert(old.clone());
                    }
                }
                upd.execute(params![stack_id, order as i64, id])
                    .map_err(|e| format!("Failed to assign stack for '{}': {}", id, e))?;
            }
            for old_sid in old_stacks {
                let remaining: i64 = tx
                    .query_row(
                        "SELECT COUNT(*) FROM photos WHERE stack_id = ?1 AND deleted_at IS NULL",
                        params![old_sid],
                        |r| r.get(0),
                    )
                    .unwrap_or(0);
                if remaining < 2 {
                    tx.execute(
                        "UPDATE photos SET stack_id = NULL, stack_order = 0 WHERE stack_id = ?1",
                        params![old_sid],
                    )
                    .map_err(|e| format!("Failed to prune singleton stack '{}': {}", old_sid, e))?;
                }
            }
        }

        let ids: Vec<String> = existing.into_iter().map(|(id, _)| id).collect();
        let photos = read_back_photos_in_tx(&tx, &ids)?;
        tx.commit()
            .map_err(|e| format!("Failed to commit stack_photos transaction: {}", e))?;
        Ok(StackOperationResult {
            stack_id,
            count: photos.len(),
            photos,
        })
    }

    /// Atomically clears `stack_id = NULL, stack_order = 0` for all photos in `stack_id`.
    pub fn unstack_photos(&self, stack_id: &str) -> Result<StackOperationResult, String> {
        let trimmed = stack_id.trim();
        if trimmed.is_empty() {
            return Ok(StackOperationResult {
                stack_id: String::new(),
                count: 0,
                photos: Vec::new(),
            });
        }
        let mut conn = self.lock_conn()?;
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| format!("Failed to begin unstack_photos transaction: {}", e))?;
        let member_ids: Vec<String> = {
            let mut stmt = tx
                .prepare(
                    "SELECT id FROM photos WHERE stack_id = ?1 AND deleted_at IS NULL ORDER BY stack_order ASC, id ASC",
                )
                .map_err(|e| format!("Failed to query stack members: {}", e))?;
            let rows = stmt
                .query_map(params![trimmed], |r| r.get::<_, String>(0))
                .map_err(|e| format!("Failed to iterate stack members: {}", e))?;
            rows.collect::<Result<Vec<_>, _>>()
                .map_err(|e| format!("Failed to read stack member id: {}", e))?
        };
        if !member_ids.is_empty() {
            tx.execute(
                "UPDATE photos SET stack_id = NULL, stack_order = 0 WHERE stack_id = ?1",
                params![trimmed],
            )
            .map_err(|e| format!("Failed to unstack '{}': {}", trimmed, e))?;
        }
        let photos = read_back_photos_in_tx(&tx, &member_ids)?;
        tx.commit()
            .map_err(|e| format!("Failed to commit unstack_photos transaction: {}", e))?;
        Ok(StackOperationResult {
            stack_id: trimmed.to_string(),
            count: photos.len(),
            photos,
        })
    }

    /// Groups unstacked photos whose parsed capture timestamps fall within contiguous bursts of
    /// `<= threshold_seconds` (default `3` s) and size `>= 2` into stacks atomically.
    pub fn auto_stack_by_capture_time(
        &self,
        threshold_seconds: Option<u32>,
    ) -> Result<AutoStackResult, String> {
        let threshold = threshold_seconds.unwrap_or(3) as i64;
        let mut conn = self.lock_conn()?;
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| format!("Failed to begin auto_stack transaction: {}", e))?;

        let mut candidates: Vec<(i64, String)> = {
            let mut stmt = tx
                .prepare(
                    "SELECT id, captured_at FROM photos \
                     WHERE deleted_at IS NULL AND (stack_id IS NULL OR TRIM(stack_id) = '') AND captured_at IS NOT NULL",
                )
                .map_err(|e| format!("Failed to scan unstacked photos: {}", e))?;
            let rows = stmt
                .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
                .map_err(|e| format!("Failed to execute unstacked photo scan: {}", e))?;
            let mut out = Vec::new();
            for row in rows {
                let (id, cap) =
                    row.map_err(|e| format!("Failed to decode unstacked photo row: {}", e))?;
                if let Some(epoch) = parse_timestamp_epoch_seconds(&cap) {
                    out.push((epoch, id));
                }
            }
            out
        };
        candidates.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));

        let mut stacks_created: usize = 0;
        let mut updated_ids: Vec<String> = Vec::new();
        {
            let mut upd = tx
                .prepare_cached("UPDATE photos SET stack_id = ?1, stack_order = ?2 WHERE id = ?3")
                .map_err(|e| format!("Failed to prepare auto-stack update: {}", e))?;

            let mut idx = 0;
            while idx < candidates.len() {
                let mut end = idx + 1;
                while end < candidates.len()
                    && (candidates[end].0 - candidates[end - 1].0) <= threshold
                {
                    end += 1;
                }
                if end - idx >= 2 {
                    let sid = format!("stack-{}", Uuid::new_v4());
                    for (order, (_, id)) in candidates[idx..end].iter().enumerate() {
                        upd.execute(params![sid, order as i64, id])
                            .map_err(|e| format!("Failed to auto-stack '{}': {}", id, e))?;
                        updated_ids.push(id.clone());
                    }
                    stacks_created += 1;
                }
                idx = end;
            }
        }

        let photos = read_back_photos_in_tx(&tx, &updated_ids)?;
        tx.commit()
            .map_err(|e| format!("Failed to commit auto_stack transaction: {}", e))?;
        Ok(AutoStackResult {
            stacks_created,
            photos_stacked: photos.len(),
            photos,
        })
    }
}
