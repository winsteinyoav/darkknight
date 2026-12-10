use rusqlite::{params, Connection};

/// Current SQLite catalog schema version tracked via `PRAGMA user_version`.
pub const CURRENT_SCHEMA_VERSION: i32 = 11;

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

const PHOTOS_TABLE_COLUMNS_DDL: &str = "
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
    deleted_at TEXT,
    source_uid TEXT,
    content_hash TEXT,
    remote_folder_name TEXT,
    paired_source_uids_json TEXT
";

fn create_tables(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(&format!(
        "CREATE TABLE IF NOT EXISTS photos ({});",
        PHOTOS_TABLE_COLUMNS_DDL
    ))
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

        CREATE TABLE IF NOT EXISTS pipeline_outbox (
            id TEXT PRIMARY KEY NOT NULL,
            photo_id TEXT NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
            file_name TEXT NOT NULL,
            destination_kind TEXT NOT NULL,
            edit_hash TEXT NOT NULL,
            status TEXT NOT NULL,
            attempts INTEGER NOT NULL DEFAULT 0,
            last_error TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            delivered_at TEXT,
            remote_media_id TEXT,
            remote_url TEXT,
            exported_path TEXT
        );

        CREATE TABLE IF NOT EXISTS processed_photo_ledger (
            ledger_key TEXT PRIMARY KEY NOT NULL,
            name_size_key TEXT,
            stem_day_key TEXT,
            disposition TEXT NOT NULL,
            destination_kind TEXT,
            edit_hash TEXT,
            processed_at TEXT NOT NULL
        );
        ",
    )
    .map_err(|e| format!("Failed to ensure auxiliary catalog tables: {}", e))
}

fn ensure_indexes(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        "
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
        CREATE INDEX IF NOT EXISTS idx_pipeline_outbox_photo_id
            ON pipeline_outbox(photo_id);
        CREATE INDEX IF NOT EXISTS idx_processed_ledger_name_size
            ON processed_photo_ledger(name_size_key);
        CREATE INDEX IF NOT EXISTS idx_processed_ledger_stem_day
            ON processed_photo_ledger(stem_day_key);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_photos_source_uid
            ON photos(source_uid) WHERE source_uid IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_photos_content_hash
            ON photos(content_hash) WHERE content_hash IS NOT NULL;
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

/// Idempotently adds SQLite v11 cloud-sync columns to an existing `photos` table.
pub fn migrate_photos_v11_columns(conn: &Connection) -> Result<(), String> {
    let mut stmt = conn
        .prepare("PRAGMA table_info(photos);")
        .map_err(|e| format!("Failed to inspect photos table schema: {}", e))?;
    let existing_cols: std::collections::HashSet<String> = stmt
        .query_map([], |row| row.get::<_, String>(1))
        .map_err(|e| format!("Failed to query photos table columns: {}", e))?
        .filter_map(Result::ok)
        .collect();

    const V11_COLUMNS: [(&str, &str); 4] = [
        ("source_uid", "TEXT"),
        ("content_hash", "TEXT"),
        ("remote_folder_name", "TEXT"),
        ("paired_source_uids_json", "TEXT"),
    ];

    for (col_name, col_type) in V11_COLUMNS {
        if !existing_cols.contains(col_name) {
            conn.execute_batch(&format!(
                "ALTER TABLE photos ADD COLUMN {} {};",
                col_name, col_type
            ))
            .map_err(|e| format!("Failed to add photos.{} column in v11 migration: {}", col_name, e))?;
        }
    }

    conn.execute_batch(
        "
        CREATE UNIQUE INDEX IF NOT EXISTS idx_photos_source_uid
            ON photos(source_uid) WHERE source_uid IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_photos_content_hash
            ON photos(content_hash) WHERE content_hash IS NOT NULL;
        ",
    )
    .map_err(|e| format!("Failed to create v11 cloud-sync indexes: {}", e))?;

    Ok(())
}

/// Runs all incremental schema migrations idempotently before index creation.
pub fn run_migrations(conn: &Connection) -> Result<(), String> {
    migrate_photos_v11_columns(conn)?;
    Ok(())
}

/// Initializes the SQLite catalog schema idempotently (`CREATE TABLE/INDEX IF NOT EXISTS`),
/// runs incremental migrations, seeds built-in smart collections & export presets,
/// and stamps `PRAGMA user_version`.
pub fn initialize_schema(conn: &Connection) -> Result<i32, String> {
    conn.execute_batch(
        "
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA foreign_keys = ON;
        PRAGMA busy_timeout = 5000;
        ",
    )
    .map_err(|e| format!("Failed to configure SQLite pragmas: {}", e))?;

    create_tables(conn)?;
    run_migrations(conn)?;
    ensure_indexes(conn)?;
    seed_builtin_smart_collections(conn)?;
    seed_builtin_export_presets(conn)?;
    set_schema_version(conn, CURRENT_SCHEMA_VERSION)?;
    Ok(CURRENT_SCHEMA_VERSION)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_v10_to_v11_migration_is_idempotent_and_preserves_rows() {
        let conn = Connection::open_in_memory().expect("in-memory sqlite");
        conn.execute_batch(
            "
            CREATE TABLE photos (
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
            INSERT INTO photos (
                id, file_path, file_name, folder_path, width, height, file_size, format,
                imported_at, exif_json, edits_json
            ) VALUES (
                'legacy-1', '/tmp/IMG_0001.CR3', 'IMG_0001.CR3', '/tmp', 6000, 4000, 28000000, 'raw',
                '2026-01-01T00:00:00Z', '{}', '{}'
            );
            PRAGMA user_version = 10;
            ",
        )
        .expect("seed v10 db");

        assert_eq!(get_schema_version(&conn).unwrap(), 10);

        // First migration pass v10 -> v11
        let ver1 = initialize_schema(&conn).expect("migrate v10 -> v11");
        assert_eq!(ver1, 11);
        assert_eq!(get_schema_version(&conn).unwrap(), 11);

        // Second migration pass must be 100% idempotent
        let ver2 = initialize_schema(&conn).expect("re-run initialize_schema idempotently");
        assert_eq!(ver2, 11);

        // Existing row preserved with NULL v11 columns
        let (id, source_uid, content_hash, remote_folder, paired): (
            String,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
        ) = conn
            .query_row(
                "SELECT id, source_uid, content_hash, remote_folder_name, paired_source_uids_json FROM photos WHERE id = 'legacy-1'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?)),
            )
            .expect("query migrated legacy row");
        assert_eq!(id, "legacy-1");
        assert_eq!(source_uid, None);
        assert_eq!(content_hash, None);
        assert_eq!(remote_folder, None);
        assert_eq!(paired, None);

        // Partial unique index on source_uid enforces uniqueness for non-NULL values while allowing multiple NULLs
        conn.execute(
            "INSERT INTO photos (id, file_path, file_name, folder_path, width, height, file_size, format, imported_at, exif_json, edits_json, source_uid) \
             VALUES ('legacy-2', '/tmp/IMG_0002.CR3', 'IMG_0002.CR3', '/tmp', 6000, 4000, 28000000, 'raw', '2026-01-01T00:00:00Z', '{}', '{}', NULL)",
            [],
        )
        .expect("multiple NULL source_uid values allowed");

        conn.execute(
            "INSERT INTO photos (id, file_path, file_name, folder_path, width, height, file_size, format, imported_at, exif_json, edits_json, source_uid) \
             VALUES ('drive-1', '/tmp/IMG_0003.CR3', 'IMG_0003.CR3', '/tmp', 6000, 4000, 28000000, 'raw', '2026-01-01T00:00:00Z', '{}', '{}', 'gdrive:abc')",
            [],
        )
        .expect("insert first gdrive:abc");

        let dup_err = conn.execute(
            "INSERT INTO photos (id, file_path, file_name, folder_path, width, height, file_size, format, imported_at, exif_json, edits_json, source_uid) \
             VALUES ('drive-2', '/tmp/IMG_0004.CR3', 'IMG_0004.CR3', '/tmp', 6000, 4000, 28000000, 'raw', '2026-01-01T00:00:00Z', '{}', '{}', 'gdrive:abc')",
            [],
        );
        assert!(dup_err.is_err(), "duplicate non-NULL source_uid must violate unique index");
    }
}
