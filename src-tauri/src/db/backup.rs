use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};

use chrono::Utc;
use rusqlite::{params, Connection, OpenFlags};
use uuid::Uuid;

use super::{open_verified_connection, remove_db_and_sidecars, CatalogDb};
use crate::models::{CatalogBackupResult, CatalogRestoreResult};

const SQLITE_HEADER_MAGIC: &[u8; 16] = b"SQLite format 3\0";

fn paths_match(a: &Path, b: &Path) -> bool {
    if a == b {
        return true;
    }
    matches!((fs::canonicalize(a), fs::canonicalize(b)), (Ok(ca), Ok(cb)) if ca == cb)
}

fn validate_sqlite_backup_file(path: &Path) -> Result<usize, String> {
    if !path.is_file() {
        return Err(format!("Backup file not found: '{}'", path.display()));
    }
    let mut header = [0u8; 16];
    let mut file = File::open(path)
        .map_err(|e| format!("Failed to read backup '{}': {}", path.display(), e))?;
    file.read_exact(&mut header)
        .map_err(|_| format!("Invalid or truncated SQLite backup '{}'", path.display()))?;
    drop(file);
    if &header != SQLITE_HEADER_MAGIC {
        return Err(format!(
            "'{}' is not a valid SQLite catalog",
            path.display()
        ));
    }

    let conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| format!("Failed to open SQLite backup '{}': {}", path.display(), e))?;

    let result = (|| -> Result<usize, String> {
        let check: String = conn
            .query_row("PRAGMA quick_check(1);", [], |row| row.get(0))
            .map_err(|e| format!("SQLite backup PRAGMA quick_check failed: {}", e))?;
        if !check.eq_ignore_ascii_case("ok") {
            return Err(format!("SQLite backup integrity check failed: {}", check));
        }
        let has_photos: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'photos'",
                [],
                |row| row.get(0),
            )
            .map_err(|e| format!("Failed to inspect SQLite backup schema: {}", e))?;
        if has_photos < 1 {
            return Err("SQLite backup does not contain a 'photos' table".to_string());
        }
        let has_deleted_at: bool = conn
            .prepare("PRAGMA table_info(photos)")
            .and_then(|mut s| {
                let names: Vec<String> = s
                    .query_map([], |r| r.get::<_, String>(1))?
                    .filter_map(Result::ok)
                    .collect();
                Ok(names.iter().any(|n| n == "deleted_at"))
            })
            .unwrap_or(false);
        let count_sql = if has_deleted_at {
            "SELECT COUNT(*) FROM photos WHERE deleted_at IS NULL"
        } else {
            "SELECT COUNT(*) FROM photos"
        };
        let count: i64 = conn
            .query_row(count_sql, [], |row| row.get(0))
            .map_err(|e| format!("Failed to count photos in SQLite backup: {}", e))?;
        Ok(count.max(0) as usize)
    })();

    // Close read-only handle before any Windows rename/copy step.
    drop(conn);
    result
}

fn sibling_name<'a>(path: &'a Path, fallback: &'a str) -> (&'a Path, &'a str) {
    let parent = path.parent().unwrap_or_else(|| Path::new("."));
    let base = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(fallback);
    (parent, base)
}

fn next_pre_restore_backup_path(db_path: &Path) -> PathBuf {
    let (parent, base) = sibling_name(db_path, "catalog.db");
    let stamp = Utc::now().format("%Y%m%d%H%M%S");
    let mut candidate = parent.join(format!("{}.{}.pre_restore.bak", base, stamp));
    let mut seq = 1u32;
    while candidate.exists() {
        candidate = parent.join(format!("{}.{}.{}.pre_restore.bak", base, stamp, seq));
        seq += 1;
    }
    candidate
}

impl CatalogDb {
    /// Creates an atomic SQLite snapshot via `VACUUM INTO ?1` and verifies `PRAGMA quick_check(1) == "ok"`.
    pub fn backup_catalog_to_path(&self, dest_path: &Path) -> Result<CatalogBackupResult, String> {
        if dest_path.as_os_str().is_empty() || dest_path.is_dir() {
            return Err(format!("Invalid backup path '{}'", dest_path.display()));
        }
        if paths_match(dest_path, &self.db_path) {
            return Err(
                "Backup destination cannot overwrite the live catalog database".to_string(),
            );
        }
        if let Some(parent) = dest_path.parent().filter(|p| !p.as_os_str().is_empty()) {
            fs::create_dir_all(parent).map_err(|e| {
                format!("Failed to create backup dir '{}': {}", parent.display(), e)
            })?;
        }

        let (parent, base) = sibling_name(dest_path, "catalog_backup.db");
        let tmp_path = parent.join(format!(".{}.{}.vacuum.tmp", base, Uuid::new_v4()));
        let tmp_str = tmp_path.to_string_lossy().to_string();
        {
            let conn = self.lock_conn()?;
            if let Err(err) = conn.execute("VACUUM INTO ?1", params![tmp_str]) {
                let _ = fs::remove_file(&tmp_path);
                return Err(format!("SQLite VACUUM INTO failed: {}", err));
            }
        }

        let photo_count = match validate_sqlite_backup_file(&tmp_path) {
            Ok(count) => count,
            Err(err) => {
                let _ = fs::remove_file(&tmp_path);
                return Err(err);
            }
        };

        if dest_path.exists() {
            remove_db_and_sidecars(dest_path);
        }
        if let Err(rename_err) = fs::rename(&tmp_path, dest_path) {
            fs::copy(&tmp_path, dest_path).map_err(|copy_err| {
                let _ = fs::remove_file(&tmp_path);
                format!(
                    "Failed to finalize backup (rename: {}; copy: {})",
                    rename_err, copy_err
                )
            })?;
            let _ = fs::remove_file(&tmp_path);
        }

        let file_size = fs::metadata(dest_path)
            .map_err(|e| format!("Failed to stat backup '{}': {}", dest_path.display(), e))?
            .len();

        Ok(CatalogBackupResult {
            backup_path: dest_path.to_string_lossy().to_string(),
            photo_count,
            file_size,
            verified_ok: true,
        })
    }

    /// Validates `source_path` (`quick_check(1) == "ok"` + `photos` table) before saving a
    /// `.pre_restore.bak` of the live DB, releasing the Windows handle, swapping, and reopening WAL.
    pub fn restore_catalog_from_path(
        &self,
        source_path: &Path,
    ) -> Result<CatalogRestoreResult, String> {
        if source_path.as_os_str().is_empty() {
            return Err("Restore source path cannot be empty".to_string());
        }
        if paths_match(source_path, &self.db_path) {
            return Err("Cannot restore the live catalog database onto itself".to_string());
        }

        // Reject corrupt / non-SQLite / schema-invalid backups BEFORE touching the live DB.
        validate_sqlite_backup_file(source_path)?;

        let mut conn_guard = self.lock_conn()?;
        let safety_backup_path = next_pre_restore_backup_path(&self.db_path);
        let safety_str = safety_backup_path.to_string_lossy().to_string();
        conn_guard
            .execute("VACUUM INTO ?1", params![safety_str])
            .map_err(|e| format!("Failed to create pre-restore safety backup: {}", e))?;
        let _ = conn_guard.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");

        // CRITICAL WINDOWS GUARDRAIL: drop live handle before replacing catalog.db/-wal/-shm.
        let placeholder = Connection::open_in_memory()
            .map_err(|e| format!("Failed to prepare catalog swap: {}", e))?;
        drop(std::mem::replace(&mut *conn_guard, placeholder));

        let swap_result = (|| -> Result<(Connection, usize), String> {
            remove_db_and_sidecars(&self.db_path);
            fs::copy(source_path, &self.db_path)
                .map_err(|e| format!("Failed to copy backup to live catalog: {}", e))?;
            let new_conn = open_verified_connection(&self.db_path)?;
            let count: i64 = new_conn
                .query_row(
                    "SELECT COUNT(*) FROM photos WHERE deleted_at IS NULL",
                    [],
                    |row| row.get(0),
                )
                .map_err(|e| format!("Failed to count restored catalog photos: {}", e))?;
            Ok((new_conn, count.max(0) as usize))
        })();

        match swap_result {
            Ok((new_conn, photo_count)) => {
                *conn_guard = new_conn;
                Ok(CatalogRestoreResult {
                    restored_from: source_path.to_string_lossy().to_string(),
                    safety_backup_path: safety_backup_path.to_string_lossy().to_string(),
                    photo_count,
                })
            }
            Err(err) => {
                remove_db_and_sidecars(&self.db_path);
                if fs::copy(&safety_backup_path, &self.db_path).is_ok() {
                    if let Ok(restored_conn) = open_verified_connection(&self.db_path) {
                        *conn_guard = restored_conn;
                    }
                }
                Err(err)
            }
        }
    }
}
