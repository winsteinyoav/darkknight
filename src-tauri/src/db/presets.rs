use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension, Row};
use uuid::Uuid;

use super::CatalogDb;
use crate::models::{
    CreateExportPresetInput, CreatePresetInput, CreateSnapshotInput, EditSettings,
    ExportColorSpace, ExportFormat, ExportPresetRecord, ExportWatermark, PresetRecord,
    SnapshotRecord,
};

/// Single source of truth for built-in Develop presets shared verbatim with TypeScript.
const BUILTIN_PRESETS_JSON: &str = include_str!("../../../shared/builtin_presets.json");

/// Parses the canonical built-in presets directly from `shared/builtin_presets.json`.
pub fn load_builtin_presets() -> Result<Vec<PresetRecord>, String> {
    let mut presets: Vec<PresetRecord> = serde_json::from_str(BUILTIN_PRESETS_JSON)
        .map_err(|e| format!("Failed to parse shared/builtin_presets.json: {}", e))?;
    for preset in &mut presets {
        preset.is_builtin = true;
        preset.edits = preset.edits.clamped();
    }
    Ok(presets)
}

pub(super) fn seed_builtin_presets(conn: &Connection) -> Result<(), String> {
    for preset in load_builtin_presets()? {
        let edits_json = serde_json::to_string(&preset.edits.clamped())
            .map_err(|e| format!("Failed to serialize built-in preset '{}': {}", preset.id, e))?;
        conn.execute(
            "INSERT OR IGNORE INTO presets (id, name, category, is_builtin, edits_json, created_at) \
             VALUES (?1, ?2, ?3, 1, ?4, ?5)",
            params![
                preset.id,
                preset.name,
                preset.category,
                edits_json,
                preset.created_at,
            ],
        )
        .map_err(|e| format!("Failed to seed built-in preset '{}': {}", preset.id, e))?;
    }
    Ok(())
}

impl CatalogDb {
    pub fn list_presets(&self) -> Result<Vec<PresetRecord>, String> {
        let conn = self.lock_conn()?;
        let mut stmt = conn
            .prepare(
                "SELECT id, name, category, is_builtin, edits_json, created_at \
                 FROM presets \
                 ORDER BY is_builtin DESC, category ASC, name ASC",
            )
            .map_err(|e| format!("Failed to prepare list_presets query: {}", e))?;

        let rows = stmt
            .query_map([], row_to_preset_record)
            .map_err(|e| format!("Failed to execute list_presets query: {}", e))?;

        let mut presets = Vec::new();
        for row in rows {
            presets.push(row.map_err(|e| format!("Failed to decode preset row: {}", e))?);
        }
        Ok(presets)
    }

    pub fn create_preset(&self, input: &CreatePresetInput) -> Result<PresetRecord, String> {
        let trimmed_name = input.name.trim();
        if trimmed_name.is_empty() {
            return Err("Preset name cannot be empty".to_string());
        }
        let name: String = trimmed_name.chars().take(64).collect();
        let category = match input.category.as_deref().map(str::trim) {
            Some(c) if !c.is_empty() => c.chars().take(32).collect::<String>(),
            _ => "User".to_string(),
        };

        let clamped_edits = input.edits.clamped();
        let edits_json = serde_json::to_string(&clamped_edits)
            .map_err(|e| format!("Failed to serialize preset edits: {}", e))?;

        let preset = PresetRecord {
            id: Uuid::new_v4().to_string(),
            name,
            category,
            is_builtin: false,
            edits: clamped_edits,
            created_at: Utc::now().to_rfc3339(),
        };

        let conn = self.lock_conn()?;
        conn.execute(
            "INSERT INTO presets (id, name, category, is_builtin, edits_json, created_at) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                preset.id,
                preset.name,
                preset.category,
                0_i64,
                edits_json,
                preset.created_at,
            ],
        )
        .map_err(|e| format!("Failed to create preset '{}': {}", preset.name, e))?;

        Ok(preset)
    }

    pub fn delete_preset(&self, preset_id: &str) -> Result<bool, String> {
        let conn = self.lock_conn()?;
        let is_builtin: Option<i64> = conn
            .query_row(
                "SELECT is_builtin FROM presets WHERE id = ?1",
                params![preset_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| format!("Failed to look up preset '{}': {}", preset_id, e))?;

        match is_builtin {
            None => Ok(false),
            Some(flag) if flag != 0 => Err("Cannot delete built-in preset".to_string()),
            Some(_) => {
                let deleted = conn
                    .execute(
                        "DELETE FROM presets WHERE id = ?1 AND is_builtin = 0",
                        params![preset_id],
                    )
                    .map_err(|e| format!("Failed to delete preset '{}': {}", preset_id, e))?;
                Ok(deleted > 0)
            }
        }
    }

    pub fn list_snapshots(&self, photo_id: &str) -> Result<Vec<SnapshotRecord>, String> {
        let conn = self.lock_conn()?;
        let mut stmt = conn
            .prepare(
                "SELECT s.id, s.photo_id, s.name, s.edits_json, s.created_at \
                 FROM snapshots s \
                 INNER JOIN photos p ON p.id = s.photo_id AND p.deleted_at IS NULL \
                 WHERE s.photo_id = ?1 \
                 ORDER BY s.created_at DESC, s.rowid DESC",
            )
            .map_err(|e| format!("Failed to prepare list_snapshots query: {}", e))?;

        let rows = stmt
            .query_map(params![photo_id], row_to_snapshot_record)
            .map_err(|e| format!("Failed to execute list_snapshots query: {}", e))?;

        let mut snapshots = Vec::new();
        for row in rows {
            snapshots.push(row.map_err(|e| format!("Failed to decode snapshot row: {}", e))?);
        }
        Ok(snapshots)
    }

    pub fn create_snapshot(&self, input: &CreateSnapshotInput) -> Result<SnapshotRecord, String> {
        let trimmed_name = input.name.trim();
        if trimmed_name.is_empty() {
            return Err("Snapshot name cannot be empty".to_string());
        }
        let name: String = trimmed_name.chars().take(64).collect();

        let clamped_edits = input.edits.clamped();
        let edits_json = serde_json::to_string(&clamped_edits)
            .map_err(|e| format!("Failed to serialize snapshot edits: {}", e))?;

        let conn = self.lock_conn()?;
        let photo_exists: Option<i64> = conn
            .query_row(
                "SELECT 1 FROM photos WHERE id = ?1 AND deleted_at IS NULL LIMIT 1",
                params![input.photo_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| format!("Failed to verify photo '{}': {}", input.photo_id, e))?;

        if photo_exists.is_none() {
            return Err(format!("Photo '{}' not found in catalog", input.photo_id));
        }

        let snapshot = SnapshotRecord {
            id: Uuid::new_v4().to_string(),
            photo_id: input.photo_id.clone(),
            name,
            edits: clamped_edits,
            created_at: Utc::now().to_rfc3339(),
        };

        conn.execute(
            "INSERT INTO snapshots (id, photo_id, name, edits_json, created_at) \
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![
                snapshot.id,
                snapshot.photo_id,
                snapshot.name,
                edits_json,
                snapshot.created_at,
            ],
        )
        .map_err(|e| format!("Failed to create snapshot '{}': {}", snapshot.name, e))?;

        Ok(snapshot)
    }

    pub fn delete_snapshot(&self, snapshot_id: &str) -> Result<bool, String> {
        let conn = self.lock_conn()?;
        let deleted = conn
            .execute("DELETE FROM snapshots WHERE id = ?1", params![snapshot_id])
            .map_err(|e| format!("Failed to delete snapshot '{}': {}", snapshot_id, e))?;
        Ok(deleted > 0)
    }

    pub fn list_export_presets(&self) -> Result<Vec<ExportPresetRecord>, String> {
        let conn = self.lock_conn()?;
        let mut stmt = conn
            .prepare(
                "SELECT id, name, is_builtin, format, quality, max_edge, naming_template, \
                 watermark_json, created_at \
                 FROM export_presets \
                 ORDER BY is_builtin DESC, name ASC",
            )
            .map_err(|e| format!("Failed to prepare list_export_presets query: {}", e))?;

        let rows = stmt
            .query_map([], row_to_export_preset_record)
            .map_err(|e| format!("Failed to execute list_export_presets query: {}", e))?;

        let mut presets = Vec::new();
        for row in rows {
            presets.push(row.map_err(|e| format!("Failed to decode export preset row: {}", e))?);
        }
        Ok(presets)
    }

    pub fn create_export_preset(
        &self,
        input: &CreateExportPresetInput,
    ) -> Result<ExportPresetRecord, String> {
        let trimmed_name = input.name.trim();
        if trimmed_name.is_empty() {
            return Err("Export preset name cannot be empty".to_string());
        }
        let name: String = trimmed_name.chars().take(64).collect();
        let quality = input.quality.clamp(1, 100);
        let max_edge = input.max_edge.filter(|&v| v > 0);
        let trimmed_template = input.naming_template.trim();
        let naming_template = if trimmed_template.is_empty() {
            "{original}_edited".to_string()
        } else {
            trimmed_template.chars().take(128).collect()
        };
        let watermark = input.watermark.as_ref().map(ExportWatermark::clamped);
        let watermark_json = match &watermark {
            Some(wm) => Some(
                serde_json::to_string(wm)
                    .map_err(|e| format!("Failed to serialize export preset watermark: {}", e))?,
            ),
            None => None,
        };

        let record = ExportPresetRecord {
            id: Uuid::new_v4().to_string(),
            name,
            is_builtin: false,
            format: input.format,
            quality,
            max_edge,
            naming_template,
            watermark,
            output_sharpening: None,
            color_space: ExportColorSpace::Srgb,
            created_at: Utc::now().to_rfc3339(),
        };

        let conn = self.lock_conn()?;
        conn.execute(
            "INSERT INTO export_presets \
             (id, name, is_builtin, format, quality, max_edge, naming_template, watermark_json, created_at) \
             VALUES (?1, ?2, 0, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                record.id,
                record.name,
                record.format.as_str(),
                record.quality as i64,
                record.max_edge.map(|v| v as i64),
                record.naming_template,
                watermark_json,
                record.created_at,
            ],
        )
        .map_err(|e| format!("Failed to create export preset '{}': {}", record.name, e))?;

        Ok(record)
    }

    pub fn delete_export_preset(&self, preset_id: &str) -> Result<bool, String> {
        let conn = self.lock_conn()?;
        let is_builtin: Option<i64> = conn
            .query_row(
                "SELECT is_builtin FROM export_presets WHERE id = ?1",
                params![preset_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| format!("Failed to look up export preset '{}': {}", preset_id, e))?;

        match is_builtin {
            None => Ok(false),
            Some(flag) if flag != 0 => Err("Cannot delete built-in export preset".to_string()),
            Some(_) => {
                let deleted = conn
                    .execute(
                        "DELETE FROM export_presets WHERE id = ?1 AND is_builtin = 0",
                        params![preset_id],
                    )
                    .map_err(|e| {
                        format!("Failed to delete export preset '{}': {}", preset_id, e)
                    })?;
                Ok(deleted > 0)
            }
        }
    }
}

fn row_to_preset_record(row: &Row<'_>) -> rusqlite::Result<PresetRecord> {
    let is_builtin_int: i64 = row.get(3)?;
    let edits_json: String = row.get(4)?;
    let edits = serde_json::from_str::<EditSettings>(&edits_json)
        .unwrap_or_default()
        .clamped();

    Ok(PresetRecord {
        id: row.get(0)?,
        name: row.get(1)?,
        category: row.get(2)?,
        is_builtin: is_builtin_int != 0,
        edits,
        created_at: row.get(5)?,
    })
}

fn row_to_snapshot_record(row: &Row<'_>) -> rusqlite::Result<SnapshotRecord> {
    let edits_json: String = row.get(3)?;
    let edits = serde_json::from_str::<EditSettings>(&edits_json)
        .unwrap_or_default()
        .clamped();

    Ok(SnapshotRecord {
        id: row.get(0)?,
        photo_id: row.get(1)?,
        name: row.get(2)?,
        edits,
        created_at: row.get(4)?,
    })
}

fn row_to_export_preset_record(row: &Row<'_>) -> rusqlite::Result<ExportPresetRecord> {
    let is_builtin_int: i64 = row.get(2)?;
    let format_str: String = row.get(3)?;
    let quality_raw: i64 = row.get(4)?;
    let max_edge_raw: Option<i64> = row.get(5)?;
    let watermark_json: Option<String> = row.get(7)?;
    let watermark = watermark_json
        .as_deref()
        .and_then(|s| serde_json::from_str::<ExportWatermark>(s).ok())
        .map(|w| w.clamped());

    Ok(ExportPresetRecord {
        id: row.get(0)?,
        name: row.get(1)?,
        is_builtin: is_builtin_int != 0,
        format: ExportFormat::from_db_str(&format_str),
        quality: quality_raw.clamp(1, 100) as u8,
        max_edge: max_edge_raw.filter(|&v| v > 0).map(|v| v as u32),
        naming_template: row.get(6)?,
        watermark,
        output_sharpening: None,
        color_space: ExportColorSpace::Srgb,
        created_at: row.get(8)?,
    })
}
