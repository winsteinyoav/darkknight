mod analysis_cache;
mod backup;
mod collections;
mod datetime;
mod photos;
mod photos_batch;
mod presets;
mod publish_state;
mod studio;

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use std::time::SystemTime;

use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension, Row};

use crate::migrations;
use crate::models::{ColorLabel, EditSettings, ExifData, Flag, IptcMetadata, PhotoRecord};

pub use analysis_cache::{file_mtime_and_size, CachedPhotoAnalysis, CULL_ANALYZER_VERSION};
pub use datetime::{parse_timestamp_epoch_seconds, shift_timestamp_by_seconds};
pub use photos::DriveCachePhotoState;
pub use presets::load_builtin_presets;
pub use publish_state::{CloudVaultSettings, PhotoPublishRecord};

pub(super) const PHOTO_SELECT_COLS: &str =
    "id, file_path, file_name, folder_path, width, height, file_size, format, \
     captured_at, imported_at, rating, flag, color_label, exif_json, edits_json, \
     is_virtual_copy, parent_photo_id, copy_name, iptc_json, stack_id, stack_order, \
     source_uid, content_hash, remote_folder_name, paired_source_uids_json";

fn sidecar_path(db_path: &Path, suffix: &str) -> PathBuf {
    let mut os = db_path.as_os_str().to_os_string();
    os.push(suffix);
    PathBuf::from(os)
}

pub(super) fn remove_db_and_sidecars(db_path: &Path) {
    let _ = fs::remove_file(db_path);
    for ext in ["-wal", "-shm"] {
        let _ = fs::remove_file(sidecar_path(db_path, ext));
    }
}

pub(super) fn open_verified_connection(db_path: &Path) -> Result<Connection, String> {
    let conn = Connection::open(db_path).map_err(|e| {
        format!(
            "Failed to open SQLite catalog '{}': {}",
            db_path.display(),
            e
        )
    })?;

    let verify_res = (|| -> Result<(), String> {
        conn.execute_batch(
            "
            PRAGMA busy_timeout = 5000;
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = NORMAL;
            PRAGMA foreign_keys = ON;
            ",
        )
        .map_err(|e| format!("Failed to configure SQLite pragmas: {}", e))?;

        let check: String = conn
            .query_row("PRAGMA quick_check(1);", [], |row| row.get(0))
            .map_err(|e| format!("SQLite PRAGMA quick_check failed: {}", e))?;
        if !check.eq_ignore_ascii_case("ok") {
            return Err(format!("SQLite PRAGMA quick_check failed: {}", check));
        }

        migrations::initialize_schema(&conn)?;
        presets::seed_builtin_presets(&conn)?;
        Ok(())
    })();

    if let Err(err) = verify_res {
        // CRITICAL WINDOWS GUARDRAIL: explicitly drop the SQLite connection handle before
        // any fs::rename / fs::remove_file quarantine step to prevent ERROR_SHARING_VIOLATION.
        drop(conn);
        return Err(err);
    }

    Ok(conn)
}

fn quarantine_corrupt_db(db_path: &Path) -> Result<PathBuf, String> {
    let parent = db_path.parent().unwrap_or_else(|| Path::new("."));
    let base_name = db_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("catalog.db");
    let stamp = Utc::now().format("%Y%m%d%H%M%S");

    let mut quarantine_path = parent.join(format!("{}.corrupt.{}", base_name, stamp));
    let mut seq = 1u32;
    while quarantine_path.exists() {
        quarantine_path = parent.join(format!("{}.corrupt.{}.{}", base_name, stamp, seq));
        seq += 1;
    }

    if db_path.exists() {
        if let Err(rename_err) = fs::rename(db_path, &quarantine_path) {
            fs::copy(db_path, &quarantine_path).map_err(|copy_err| {
                format!(
                    "Failed to quarantine corrupt catalog '{}' (rename: {}; copy: {})",
                    db_path.display(),
                    rename_err,
                    copy_err
                )
            })?;
            let _ = fs::remove_file(db_path);
        }
    }

    // Quarantine or remove orphaned -wal and -shm sidecar files so SQLite never replays
    // corrupt WAL frames onto a restored .bak or freshly initialized database.
    for ext in ["-wal", "-shm"] {
        let sc = sidecar_path(db_path, ext);
        if sc.exists() {
            let sc_dst = sidecar_path(&quarantine_path, ext);
            if fs::rename(&sc, &sc_dst).is_err() {
                let _ = fs::remove_file(&sc);
            }
        }
    }

    Ok(quarantine_path)
}

fn find_backup_candidates(db_path: &Path) -> Vec<PathBuf> {
    let parent = db_path.parent().unwrap_or_else(|| Path::new("."));
    let base_name = db_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("catalog.db");
    let prefix = format!("{}.", base_name);

    let Ok(entries) = fs::read_dir(parent) else {
        return Vec::new();
    };
    let mut candidates: Vec<(SystemTime, String, PathBuf)> = entries
        .flatten()
        .filter_map(|entry| {
            let path = entry.path();
            if !path.is_file() {
                return None;
            }
            let name = entry.file_name().to_str()?.to_string();
            if name.starts_with(&prefix) && name.ends_with(".bak") {
                let modified = entry
                    .metadata()
                    .and_then(|m| m.modified())
                    .unwrap_or(SystemTime::UNIX_EPOCH);
                Some((modified, name, path))
            } else {
                None
            }
        })
        .collect();

    candidates.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));
    candidates.into_iter().map(|(_, _, path)| path).collect()
}

pub struct CatalogDb {
    db_path: PathBuf,
    conn: Mutex<Connection>,
}

impl CatalogDb {
    pub fn open(db_path: &Path) -> Result<Self, String> {
        if let Some(parent) = db_path.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent).map_err(|e| {
                    format!(
                        "Failed to create catalog directory '{}': {}",
                        parent.display(),
                        e
                    )
                })?;
            }
        }

        let stored_path = db_path.to_path_buf();
        match open_verified_connection(db_path) {
            Ok(conn) => {
                // Purge expired soft-delete tombstones (> 30 days old) and refresh query planner stats
                let cutoff = (chrono::Utc::now() - chrono::Duration::days(30)).to_rfc3339();
                let _ = conn.execute(
                    "DELETE FROM photos WHERE deleted_at IS NOT NULL AND deleted_at < ?1",
                    params![cutoff],
                );
                let _ = conn.execute_batch("PRAGMA optimize;");
                Ok(Self {
                    db_path: stored_path,
                    conn: Mutex::new(conn),
                })
            }
            Err(initial_err) => {
                if !db_path.exists() {
                    return Err(initial_err);
                }

                let quarantined = quarantine_corrupt_db(db_path)?;
                eprintln!(
                    "Warning: SQLite catalog '{}' failed integrity check ({}); quarantined to '{}'",
                    db_path.display(),
                    initial_err,
                    quarantined.display()
                );

                // Attempt automatic recovery from the newest valid `.bak` snapshot.
                for bak_path in find_backup_candidates(db_path) {
                    remove_db_and_sidecars(db_path);
                    if fs::copy(&bak_path, db_path).is_err() {
                        continue;
                    }
                    match open_verified_connection(db_path) {
                        Ok(conn) => {
                            eprintln!(
                                "Info: Recovered SQLite catalog '{}' from backup '{}'",
                                db_path.display(),
                                bak_path.display()
                            );
                            return Ok(Self {
                                db_path: stored_path,
                                conn: Mutex::new(conn),
                            });
                        }
                        Err(_) => {
                            remove_db_and_sidecars(db_path);
                        }
                    }
                }

                // No valid backup available — initialize a clean empty catalog so startup never crashes.
                remove_db_and_sidecars(db_path);
                let fresh_conn = open_verified_connection(db_path)?;
                Ok(Self {
                    db_path: stored_path,
                    conn: Mutex::new(fresh_conn),
                })
            }
        }
    }

    pub fn db_path(&self) -> &Path {
        &self.db_path
    }

    /// Lightweight secondary connection for background workers (`v0.62.0`).
    /// Sets `busy_timeout = 5000` first and NEVER runs startup recovery, quarantine,
    /// migrations, or preset seeding so transient `SQLITE_BUSY` can never touch the live DB file.
    pub fn open_worker(db_path: &Path) -> Result<Self, String> {
        if !db_path.exists() {
            return Err(format!("Catalog DB does not exist: {}", db_path.display()));
        }
        let conn = Connection::open(db_path)
            .map_err(|e| format!("Failed to open worker SQLite connection: {}", e))?;
        conn.execute_batch(
            "
            PRAGMA busy_timeout = 5000;
            PRAGMA synchronous = NORMAL;
            PRAGMA foreign_keys = ON;
            ",
        )
        .map_err(|e| format!("Failed to configure worker SQLite pragmas: {}", e))?;
        Ok(Self {
            db_path: db_path.to_path_buf(),
            conn: Mutex::new(conn),
        })
    }

    pub fn schema_version(&self) -> Result<i32, String> {
        let conn = self.lock_conn()?;
        migrations::get_schema_version(&conn)
    }

    /// Runs `PRAGMA optimize;` to keep SQLite query planner index statistics fresh.
    pub fn optimize_catalog(&self) -> Result<(), String> {
        let conn = self.lock_conn()?;
        conn.execute_batch("PRAGMA optimize;")
            .map_err(|e| format!("Failed to optimize SQLite catalog: {}", e))
    }

    /// Returns the active `PRAGMA busy_timeout` (ms) on this catalog connection.
    pub fn busy_timeout_ms(&self) -> Result<i64, String> {
        let conn = self.lock_conn()?;
        conn.query_row("PRAGMA busy_timeout;", [], |row| row.get(0))
            .map_err(|e| format!("Failed to read SQLite busy_timeout: {}", e))
    }

    pub(super) fn lock_conn(&self) -> Result<MutexGuard<'_, Connection>, String> {
        self.conn
            .lock()
            .map_err(|_| "Catalog database mutex poisoned".to_string())
    }

    pub(super) fn with_immediate_tx<T>(
        &self,
        op: &str,
        f: impl FnOnce(&rusqlite::Transaction<'_>) -> Result<T, String>,
    ) -> Result<T, String> {
        let mut conn = self.lock_conn()?;
        let tx = conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(|e| format!("Failed to begin {} transaction: {}", op, e))?;
        let res = f(&tx)?;
        tx.commit()
            .map_err(|e| format!("Failed to commit {} transaction: {}", op, e))?;
        Ok(res)
    }

    pub(super) fn delete_user_row(
        &self,
        table: &str,
        entity: &str,
        id: &str,
    ) -> Result<bool, String> {
        let conn = self.lock_conn()?;
        let is_builtin: Option<i64> = conn
            .query_row(
                &format!("SELECT is_builtin FROM {} WHERE id = ?1", table),
                params![id],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| format!("Failed to look up {} '{}': {}", entity, id, e))?;
        match is_builtin {
            None => Ok(false),
            Some(flag) if flag != 0 => Err(format!("Cannot delete built-in {}", entity)),
            Some(_) => {
                let deleted = conn
                    .execute(
                        &format!("DELETE FROM {} WHERE id = ?1 AND is_builtin = 0", table),
                        params![id],
                    )
                    .map_err(|e| format!("Failed to delete {} '{}': {}", entity, id, e))?;
                Ok(deleted > 0)
            }
        }
    }

    pub(super) fn get_photo_with_conn(
        conn: &Connection,
        photo_id: &str,
    ) -> Result<Option<PhotoRecord>, String> {
        let sql = format!(
            "SELECT {} FROM photos WHERE id = ?1 AND deleted_at IS NULL",
            PHOTO_SELECT_COLS
        );
        let maybe_photo = conn
            .query_row(&sql, params![photo_id], row_to_photo_record)
            .optional()
            .map_err(|e| format!("Failed to fetch photo '{}': {}", photo_id, e))?;

        match maybe_photo {
            Some(mut photo) => {
                photo.keywords = studio::load_keywords_for_photo(conn, &photo.id)?;
                Ok(Some(photo))
            }
            None => Ok(None),
        }
    }

    pub(super) fn load_all_photos_with_conn(conn: &Connection) -> Result<Vec<PhotoRecord>, String> {
        let sql = format!(
            "SELECT {} FROM photos WHERE deleted_at IS NULL",
            PHOTO_SELECT_COLS
        );
        let mut stmt = conn
            .prepare(&sql)
            .map_err(|e| format!("Failed to prepare full photo scan: {}", e))?;
        let rows = stmt
            .query_map([], row_to_photo_record)
            .map_err(|e| format!("Failed to execute full photo scan: {}", e))?;
        let mut photos = Vec::new();
        for row in rows {
            photos.push(row.map_err(|e| format!("Failed to decode photo row: {}", e))?);
        }
        studio::attach_keywords_batch(conn, &mut photos)?;
        Ok(photos)
    }
}

pub(super) fn escape_like_pattern(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '\\' | '%' | '_' => {
                out.push('\\');
                out.push(ch);
            }
            other => out.push(other),
        }
    }
    out
}

pub(super) fn row_to_photo_record(row: &Row<'_>) -> rusqlite::Result<PhotoRecord> {
    let flag_str: String = row.get(11)?;
    let color_str: String = row.get(12)?;
    let exif_json: String = row.get(13)?;
    let edits_json: String = row.get(14)?;

    let exif: ExifData = serde_json::from_str(&exif_json).unwrap_or_default();
    let edits: EditSettings = serde_json::from_str::<EditSettings>(&edits_json)
        .unwrap_or_default()
        .clamped();

    let rating_raw: i64 = row.get(10)?;
    let is_vc_raw: i64 = row.get(15)?;
    let parent_photo_id: Option<String> = row.get(16)?;
    let copy_name: Option<String> = row.get(17)?;
    let iptc_json: Option<String> = row.get(18)?;
    let iptc = iptc_json
        .and_then(|raw| serde_json::from_str::<IptcMetadata>(&raw).ok())
        .map(|m| m.sanitized())
        .filter(|m| !m.is_empty());
    let stack_id = row
        .get::<_, Option<String>>(19)?
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let stack_order = row.get::<_, i64>(20)?.max(0) as i32;
    let source_uid = row
        .get::<_, Option<String>>(21)?
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let content_hash = row
        .get::<_, Option<String>>(22)?
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let remote_folder_name = row
        .get::<_, Option<String>>(23)?
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let paired_source_uids_json = row
        .get::<_, Option<String>>(24)?
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    Ok(PhotoRecord {
        id: row.get(0)?,
        file_path: row.get(1)?,
        file_name: row.get(2)?,
        folder_path: row.get(3)?,
        width: row.get::<_, i64>(4)?.max(0) as u32,
        height: row.get::<_, i64>(5)?.max(0) as u32,
        file_size: row.get::<_, i64>(6)?.max(0) as u64,
        format: row.get(7)?,
        captured_at: row.get(8)?,
        imported_at: row.get(9)?,
        rating: rating_raw.clamp(0, 5) as u8,
        flag: Flag::from_db_str(&flag_str),
        color_label: ColorLabel::from_db_str(&color_str),
        exif,
        edits,
        is_virtual_copy: is_vc_raw != 0,
        parent_photo_id,
        copy_name,
        keywords: Vec::new(),
        iptc,
        stack_id,
        stack_order,
        source_uid,
        content_hash,
        remote_folder_name,
        paired_source_uids_json,
    })
}
