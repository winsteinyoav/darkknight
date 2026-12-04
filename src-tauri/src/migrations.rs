use std::fs;
use std::path::{Path, PathBuf};

use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension};

/// Current SQLite catalog schema version tracked via `PRAGMA user_version`.
/// - v1: Sprint 1-3 baseline (`photos`, `presets`, `snapshots`)
/// - v2: Sprint 4+ Virtual Copies, Collections, and S4.5 composite/folder indexes
/// - v3: Sprint 6 Keywords (`keywords`, `photo_keywords`) & Smart Collections (`smart_collections`)
/// - v4: Sprint 8 Saved Export Presets (`export_presets` + 4 canonical built-in presets)
/// - v5: Deepening Sprint D16 IPTC Metadata (`photos.iptc_json TEXT`)
/// - v6: Deepening Sprint D18 Smart Photo Stacks (`photos.stack_id TEXT`, `photos.stack_order INTEGER NOT NULL DEFAULT 0` + index)
/// - v7: Sprint v0.50.0 Soft-Delete for Global Undo (`photos.deleted_at TEXT`)
/// - v8: Sprint v0.62.0 Persistent SQLite Analysis Cache (`photo_analysis_cache` for dHash & sensor quality)
/// - v9: Sprint v0.63.0 Google Drive Vault settings (`cloud_settings`) & Google Photos publish state (`photo_publish_state`)
pub const CURRENT_SCHEMA_VERSION: i32 = 9;

/// Reads the current `PRAGMA user_version` from the SQLite connection.
pub fn get_schema_version(conn: &Connection) -> Result<i32, String> {
    conn.query_row("PRAGMA user_version;", [], |row| row.get::<_, i32>(0))
        .map_err(|e| format!("Failed to read SQLite PRAGMA user_version: {}", e))
}

fn set_schema_version(conn: &Connection, version: i32) -> Result<(), String> {
    conn.execute_batch(&format!("PRAGMA user_version = {};", version))
        .map_err(|e| {
            format!(
                "Failed to set SQLite PRAGMA user_version to {}: {}",
                version, e
            )
        })
}

fn table_exists(conn: &Connection, table: &str) -> Result<bool, String> {
    let found: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1 LIMIT 1",
            params![table],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| format!("Failed to inspect sqlite_master for '{}': {}", table, e))?;
    Ok(found.is_some())
}

fn photos_has_column(conn: &Connection, col_name: &str) -> Result<bool, String> {
    let mut stmt = conn
        .prepare("PRAGMA table_info(photos)")
        .map_err(|e| format!("Failed to inspect photos table schema: {}", e))?;
    let cols: Vec<String> = stmt
        .query_map([], |row| row.get::<_, String>(1))
        .map_err(|e| format!("Failed to read photos table columns: {}", e))?
        .filter_map(Result::ok)
        .collect();
    Ok(cols.iter().any(|c| c == col_name))
}

fn ensure_iptc_column_v5(conn: &Connection) -> Result<(), String> {
    if !photos_has_column(conn, "iptc_json")? {
        conn.execute_batch("ALTER TABLE photos ADD COLUMN iptc_json TEXT;")
            .map_err(|e| format!("Failed to add iptc_json column in v5 migration: {}", e))?;
    }
    Ok(())
}

fn ensure_stack_columns_v6(conn: &Connection) -> Result<(), String> {
    if !photos_has_column(conn, "stack_id")? {
        conn.execute_batch("ALTER TABLE photos ADD COLUMN stack_id TEXT;")
            .map_err(|e| format!("Failed to add stack_id column in v6 migration: {}", e))?;
    }
    if !photos_has_column(conn, "stack_order")? {
        conn.execute_batch("ALTER TABLE photos ADD COLUMN stack_order INTEGER NOT NULL DEFAULT 0;")
            .map_err(|e| format!("Failed to add stack_order column in v6 migration: {}", e))?;
    }
    Ok(())
}

fn ensure_deleted_at_column_v7(conn: &Connection) -> Result<(), String> {
    if !photos_has_column(conn, "deleted_at")? {
        conn.execute_batch("ALTER TABLE photos ADD COLUMN deleted_at TEXT;")
            .map_err(|e| format!("Failed to add deleted_at column in v7 migration: {}", e))?;
    }
    Ok(())
}

/// Creates a pre-migration `.bak` copy of an existing non-empty SQLite database file
/// (after checkpointing any pending WAL pages) before running schema upgrades.
pub fn create_pre_migration_backup(
    conn: &Connection,
    db_path: &Path,
    from_version: i32,
) -> Result<Option<PathBuf>, String> {
    let Ok(meta) = fs::metadata(db_path) else {
        return Ok(None);
    };
    if !meta.is_file() || meta.len() == 0 {
        return Ok(None);
    }

    // Best-effort flush of WAL pages into the primary catalog file before copying.
    let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");

    let parent = db_path.parent().unwrap_or_else(|| Path::new("."));
    let base_name = db_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("catalog.db");

    let primary_candidate = parent.join(format!("{}.v{}.bak", base_name, from_version));
    let backup_path = if primary_candidate.exists() {
        let stamp = Utc::now().format("%Y%m%d%H%M%S");
        parent.join(format!("{}.v{}.{}.bak", base_name, from_version, stamp))
    } else {
        primary_candidate
    };

    fs::copy(db_path, &backup_path).map_err(|e| {
        format!(
            "Failed to create pre-migration backup '{}' from '{}': {}",
            backup_path.display(),
            db_path.display(),
            e
        )
    })?;

    Ok(Some(backup_path))
}

fn create_full_v2_tables(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        "
        CREATE TABLE IF NOT EXISTS photos (
            id TEXT PRIMARY KEY NOT NULL,
            file_path TEXT NOT NULL,
            file_name TEXT NOT NULL,
            folder_path TEXT NOT NULL,
            width INTEGER NOT NULL,
            height INTEGER NOT NULL,
            file_size INTEGER NOT NULL,
            format TEXT NOT NULL,
            captured_at TEXT,
            imported_at TEXT NOT NULL,
            rating INTEGER NOT NULL DEFAULT 0,
            flag TEXT NOT NULL DEFAULT 'none',
            color_label TEXT NOT NULL DEFAULT 'none',
            exif_json TEXT NOT NULL,
            edits_json TEXT NOT NULL,
            is_virtual_copy INTEGER NOT NULL DEFAULT 0,
            parent_photo_id TEXT,
            copy_name TEXT,
            iptc_json TEXT,
            stack_id TEXT,
            stack_order INTEGER NOT NULL DEFAULT 0,
            deleted_at TEXT
        );
        ",
    )
    .map_err(|e| format!("Failed to create photos table: {}", e))?;
    ensure_auxiliary_tables(conn)
}

fn ensure_auxiliary_tables(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        "
        CREATE TABLE IF NOT EXISTS presets (
            id TEXT PRIMARY KEY NOT NULL,
            name TEXT NOT NULL,
            category TEXT NOT NULL DEFAULT 'User',
            is_builtin INTEGER NOT NULL DEFAULT 0,
            edits_json TEXT NOT NULL,
            created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS snapshots (
            id TEXT PRIMARY KEY NOT NULL,
            photo_id TEXT NOT NULL,
            name TEXT NOT NULL,
            edits_json TEXT NOT NULL,
            created_at TEXT NOT NULL,
            FOREIGN KEY(photo_id) REFERENCES photos(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS collections (
            id TEXT PRIMARY KEY NOT NULL,
            name TEXT NOT NULL,
            created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS collection_photos (
            collection_id TEXT NOT NULL,
            photo_id TEXT NOT NULL,
            added_at TEXT NOT NULL,
            PRIMARY KEY (collection_id, photo_id),
            FOREIGN KEY (collection_id) REFERENCES collections(id) ON DELETE CASCADE,
            FOREIGN KEY (photo_id) REFERENCES photos(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS keywords (
            id TEXT PRIMARY KEY NOT NULL,
            name TEXT NOT NULL UNIQUE COLLATE NOCASE,
            created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS photo_keywords (
            photo_id TEXT NOT NULL,
            keyword_id TEXT NOT NULL,
            added_at TEXT NOT NULL,
            PRIMARY KEY (photo_id, keyword_id),
            FOREIGN KEY (photo_id) REFERENCES photos(id) ON DELETE CASCADE,
            FOREIGN KEY (keyword_id) REFERENCES keywords(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS smart_collections (
            id TEXT PRIMARY KEY NOT NULL,
            name TEXT NOT NULL,
            match_mode TEXT NOT NULL DEFAULT 'all',
            rules_json TEXT NOT NULL,
            is_builtin INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS export_presets (
            id TEXT PRIMARY KEY NOT NULL,
            name TEXT NOT NULL,
            is_builtin INTEGER NOT NULL DEFAULT 0,
            format TEXT NOT NULL DEFAULT 'jpeg',
            quality INTEGER NOT NULL DEFAULT 90,
            max_edge INTEGER,
            naming_template TEXT NOT NULL DEFAULT '{original}_edited',
            watermark_json TEXT,
            created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS photo_analysis_cache (
            photo_id TEXT PRIMARY KEY NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
            file_mtime INTEGER NOT NULL,
            file_size INTEGER NOT NULL,
            analyzer_version INTEGER NOT NULL,
            dhash TEXT,
            assessment_json TEXT,
            updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS photo_publish_state (
            photo_id TEXT PRIMARY KEY NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
            provider TEXT NOT NULL DEFAULT 'google_photos',
            media_item_id TEXT NOT NULL,
            product_url TEXT NOT NULL,
            album_id TEXT,
            album_title TEXT,
            published_format TEXT NOT NULL,
            edit_hash TEXT NOT NULL,
            master_uid TEXT NOT NULL,
            published_at TEXT NOT NULL,
            prev_product_url TEXT
        );

        CREATE TABLE IF NOT EXISTS cloud_settings (
            key TEXT PRIMARY KEY NOT NULL,
            value TEXT NOT NULL
        );
        ",
    )
    .map_err(|e| format!("Failed to ensure auxiliary catalog tables: {}", e))
}

fn ensure_v2_indexes(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        "
        DROP INDEX IF EXISTS idx_photos_file_path;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_photos_master_file_path
            ON photos(file_path) WHERE is_virtual_copy = 0;
        CREATE INDEX IF NOT EXISTS idx_photos_parent_photo_id ON photos(parent_photo_id);
        CREATE INDEX IF NOT EXISTS idx_photos_folder_path ON photos(folder_path);
        CREATE INDEX IF NOT EXISTS idx_photos_sort_order
            ON photos(COALESCE(captured_at, imported_at) DESC, imported_at DESC, file_name ASC);
        CREATE INDEX IF NOT EXISTS idx_photos_captured_at ON photos(captured_at);
        CREATE INDEX IF NOT EXISTS idx_photos_rating ON photos(rating);
        CREATE INDEX IF NOT EXISTS idx_photos_flag ON photos(flag);
        CREATE INDEX IF NOT EXISTS idx_photos_color_label ON photos(color_label);
        CREATE INDEX IF NOT EXISTS idx_photos_stack_id ON photos(stack_id);
        CREATE INDEX IF NOT EXISTS idx_presets_builtin_name
            ON presets(is_builtin DESC, category ASC, name ASC);
        CREATE INDEX IF NOT EXISTS idx_snapshots_photo_id_created
            ON snapshots(photo_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_collection_photos_photo_id
            ON collection_photos(photo_id);
        CREATE INDEX IF NOT EXISTS idx_photo_keywords_photo_id
            ON photo_keywords(photo_id);
        CREATE INDEX IF NOT EXISTS idx_photo_keywords_keyword_id
            ON photo_keywords(keyword_id);
        CREATE INDEX IF NOT EXISTS idx_smart_collections_builtin_name
            ON smart_collections(is_builtin DESC, name ASC);
        CREATE INDEX IF NOT EXISTS idx_export_presets_order
            ON export_presets(is_builtin DESC, name ASC);
        ",
    )
    .map_err(|e| format!("Failed to ensure catalog indexes: {}", e))
}

fn seed_builtin_smart_collections(conn: &Connection) -> Result<(), String> {
    const BUILTIN_CREATED_AT: &str = "2026-01-01T00:00:00Z";
    let builtins: [(&str, &str, &str, &str); 3] = [
        (
            "smart-5-star-picks",
            "5-Star Picks",
            "all",
            r#"[{"field":"rating","op":"gte","value":"5"},{"field":"flag","op":"eq","value":"pick"}]"#,
        ),
        (
            "smart-edited-keepers",
            "Edited Keepers",
            "all",
            r#"[{"field":"hasEdits","op":"eq","value":"true"},{"field":"flag","op":"neq","value":"reject"}]"#,
        ),
        (
            "smart-unedited-raws",
            "Unedited RAWs",
            "all",
            r#"[{"field":"hasEdits","op":"eq","value":"false"},{"field":"format","op":"eq","value":"raw"}]"#,
        ),
    ];

    for (id, name, match_mode, rules_json) in builtins {
        conn.execute(
            "INSERT OR IGNORE INTO smart_collections \
             (id, name, match_mode, rules_json, is_builtin, created_at) \
             VALUES (?1, ?2, ?3, ?4, 1, ?5)",
            params![id, name, match_mode, rules_json, BUILTIN_CREATED_AT],
        )
        .map_err(|e| format!("Failed to seed built-in smart collection '{}': {}", id, e))?;
    }
    Ok(())
}

fn seed_builtin_export_presets(conn: &Connection) -> Result<(), String> {
    const BUILTIN_CREATED_AT: &str = "2026-01-01T00:00:00Z";
    const CLIENT_PROOF_WATERMARK_JSON: &str = r#"{"enabled":true,"text":"© Proof — Do Not Print","opacity":55,"position":"bottom-right","fontSize":28}"#;

    type BuiltinExportPresetSeed<'a> = (
        &'a str,
        &'a str,
        &'a str,
        i64,
        Option<i64>,
        &'a str,
        Option<&'a str>,
    );

    let builtins: [BuiltinExportPresetSeed<'_>; 4] = [
        (
            "export-web-2048-jpeg",
            "Web 2048px JPEG",
            "jpeg",
            85,
            Some(2048),
            "{original}_web",
            None,
        ),
        (
            "export-print-full-png",
            "Print Full-Res PNG",
            "png",
            100,
            None,
            "{original}_print",
            None,
        ),
        (
            "export-instagram-webp",
            "Social 1080px WebP",
            "webp",
            82,
            Some(1080),
            "{date}_{seq}_{original}",
            None,
        ),
        (
            "export-client-proof",
            "Client Proof Watermarked",
            "jpeg",
            78,
            Some(1600),
            "{original}_proof",
            Some(CLIENT_PROOF_WATERMARK_JSON),
        ),
    ];

    for (id, name, format, quality, max_edge, naming_template, watermark_json) in builtins {
        conn.execute(
            "INSERT OR IGNORE INTO export_presets \
             (id, name, is_builtin, format, quality, max_edge, naming_template, watermark_json, created_at) \
             VALUES (?1, ?2, 1, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                id,
                name,
                format,
                quality,
                max_edge,
                naming_template,
                watermark_json,
                BUILTIN_CREATED_AT
            ],
        )
        .map_err(|e| format!("Failed to seed built-in export preset '{}': {}", id, e))?;
    }
    Ok(())
}

fn rebuild_photos_table_v2(conn: &Connection) -> Result<(), String> {
    // Legacy Sprint 1-3 table detected (has inline UNIQUE on file_path and lacks virtual copy columns).
    // Swap tables inside an IMMEDIATE transaction with foreign_keys paused so snapshots stay intact.
    conn.execute_batch("PRAGMA foreign_keys = OFF;")
        .map_err(|e| format!("Failed to pause foreign_keys for v2 migration: {}", e))?;

    let migration_res = conn.execute_batch(
        "
        BEGIN IMMEDIATE;
        DROP INDEX IF EXISTS idx_photos_file_path;
        CREATE TABLE photos_v2 (
            id TEXT PRIMARY KEY NOT NULL,
            file_path TEXT NOT NULL,
            file_name TEXT NOT NULL,
            folder_path TEXT NOT NULL,
            width INTEGER NOT NULL,
            height INTEGER NOT NULL,
            file_size INTEGER NOT NULL,
            format TEXT NOT NULL,
            captured_at TEXT,
            imported_at TEXT NOT NULL,
            rating INTEGER NOT NULL DEFAULT 0,
            flag TEXT NOT NULL DEFAULT 'none',
            color_label TEXT NOT NULL DEFAULT 'none',
            exif_json TEXT NOT NULL,
            edits_json TEXT NOT NULL,
            is_virtual_copy INTEGER NOT NULL DEFAULT 0,
            parent_photo_id TEXT,
            copy_name TEXT,
            iptc_json TEXT,
            stack_id TEXT,
            stack_order INTEGER NOT NULL DEFAULT 0,
            deleted_at TEXT
        );
        INSERT INTO photos_v2 (
            id, file_path, file_name, folder_path,
            width, height, file_size, format,
            captured_at, imported_at,
            rating, flag, color_label,
            exif_json, edits_json,
            is_virtual_copy, parent_photo_id, copy_name
        )
        SELECT
            id, file_path, file_name, folder_path,
            width, height, file_size, format,
            captured_at, imported_at,
            rating, flag, color_label,
            exif_json, edits_json,
            0, NULL, NULL
        FROM photos;
        DROP TABLE photos;
        ALTER TABLE photos_v2 RENAME TO photos;
        COMMIT;
        ",
    );

    if let Err(err) = migration_res {
        let _ = conn.execute_batch("ROLLBACK;");
        let _ = conn.execute_batch("PRAGMA foreign_keys = ON;");
        return Err(format!(
            "Failed to migrate photos table to v2 schema: {}",
            err
        ));
    }

    conn.execute_batch("PRAGMA foreign_keys = ON;")
        .map_err(|e| format!("Failed to re-enable foreign_keys after v2 migration: {}", e))
}

/// Runs `PRAGMA user_version`-driven idempotent SQLite migrations.
/// Automatically creates a pre-migration `.bak` backup file before upgrading any existing
/// non-empty catalog database from an older schema version.
pub fn run_migrations(conn: &Connection, db_path: &Path) -> Result<i32, String> {
    conn.execute_batch(
        "
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA foreign_keys = ON;
        PRAGMA busy_timeout = 5000;
        ",
    )
    .map_err(|e| format!("Failed to configure SQLite pragmas: {}", e))?;

    let current_version = get_schema_version(conn)?;
    let has_photos_table = table_exists(conn, "photos")?;

    if current_version >= CURRENT_SCHEMA_VERSION && has_photos_table {
        ensure_auxiliary_tables(conn)?;
        ensure_iptc_column_v5(conn)?;
        ensure_stack_columns_v6(conn)?;
        ensure_deleted_at_column_v7(conn)?;
        ensure_v2_indexes(conn)?;
        seed_builtin_smart_collections(conn)?;
        seed_builtin_export_presets(conn)?;
        return Ok(current_version);
    }

    if has_photos_table {
        // Existing non-empty catalog upgrading from pre-versioned or older schema -> back up first.
        create_pre_migration_backup(conn, db_path, current_version)?;
        ensure_auxiliary_tables(conn)?;
        if !photos_has_column(conn, "is_virtual_copy")? {
            rebuild_photos_table_v2(conn)?;
        }
        ensure_iptc_column_v5(conn)?;
        ensure_stack_columns_v6(conn)?;
        ensure_deleted_at_column_v7(conn)?;
    } else {
        create_full_v2_tables(conn)?;
    }

    ensure_v2_indexes(conn)?;
    seed_builtin_smart_collections(conn)?;
    seed_builtin_export_presets(conn)?;
    set_schema_version(conn, CURRENT_SCHEMA_VERSION)?;
    Ok(CURRENT_SCHEMA_VERSION)
}
