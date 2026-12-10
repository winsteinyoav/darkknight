pub mod cloud;
pub mod commands;
pub mod db;
pub mod imaging;
pub mod migrations;
pub mod models;
pub mod raw;
pub mod sdk;
pub mod smart_collections;
pub mod xmp;

use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(feature = "desktop")]
use std::sync::Arc;
#[cfg(all(feature = "desktop", not(any(target_os = "android", target_os = "ios"))))]
use std::time::Duration;

#[cfg(all(feature = "desktop", not(any(target_os = "android", target_os = "ios"))))]
use tauri::{Emitter, Manager, RunEvent, WindowEvent};
#[cfg(all(feature = "desktop", any(target_os = "android", target_os = "ios")))]
use tauri::Manager;

#[cfg(feature = "desktop")]
use crate::commands::{AppState, CatalogService};

/// Tauri event emitted on the first `CloseRequested` event so the frontend can
/// flush any pending debounced Develop edits to SQLite before the window exits.
pub const FLUSH_BEFORE_CLOSE_EVENT: &str = "dk://flush-before-close";

/// Safety timeout (ms) before forcing window close if the WebView does not
/// acknowledge `confirm_close_ready`, ensuring the app can never hang on quit.
pub const CLOSE_FLUSH_TIMEOUT_MS: u64 = 400;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloseFlushAction {
    AllowImmediateClose,
    StartFlush,
    AlreadyFlushing,
}

/// Lock-free state machine coordinating the one-shot `CloseRequested` ->
/// `"dk://flush-before-close"` -> `confirm_close_ready` (or 400ms timeout) handshake.
#[derive(Debug, Default)]
pub struct CloseFlushState {
    flush_requested: AtomicBool,
    allow_close: AtomicBool,
}

impl CloseFlushState {
    pub fn begin_close_flush(&self) -> CloseFlushAction {
        if self.allow_close.load(Ordering::Acquire) {
            return CloseFlushAction::AllowImmediateClose;
        }
        if !self.flush_requested.swap(true, Ordering::AcqRel) {
            CloseFlushAction::StartFlush
        } else {
            CloseFlushAction::AlreadyFlushing
        }
    }

    /// Marks the flush acknowledged by the frontend. Returns `true` iff this call
    /// transitioned `allow_close` from `false` -> `true` and should trigger `window.close()`.
    pub fn acknowledge_flush(&self) -> bool {
        if !self.flush_requested.load(Ordering::Acquire) {
            return false;
        }
        !self.allow_close.swap(true, Ordering::AcqRel)
    }

    /// Marks the safety timeout expired. Returns `true` iff the frontend has not
    /// already acknowledged and the caller should trigger `window.close()`.
    pub fn expire_timeout(&self) -> bool {
        !self.allow_close.swap(true, Ordering::AcqRel)
    }

    /// Marks close allowed immediately (e.g., if emitting the flush event failed).
    pub fn force_allow_close(&self) {
        self.allow_close.store(true, Ordering::Release);
    }
}

#[cfg(all(feature = "desktop", not(any(target_os = "android", target_os = "ios"))))]
#[tauri::command]
fn confirm_close_ready(window: tauri::Window, state: tauri::State<'_, CloseFlushState>) {
    if state.acknowledge_flush() {
        let _ = window.close();
    }
}

#[cfg(all(feature = "desktop", any(target_os = "android", target_os = "ios")))]
#[tauri::command]
fn confirm_close_ready(state: tauri::State<'_, CloseFlushState>) {
    let _ = state.acknowledge_flush();
}

#[cfg(all(feature = "desktop", not(any(target_os = "android", target_os = "ios"))))]
fn handle_close_flush<FPrevent, FFinish>(
    app_handle: tauri::AppHandle,
    emit_window: &impl Emitter<tauri::Wry>,
    prevent: FPrevent,
    finish: FFinish,
) where
    FPrevent: FnOnce(),
    FFinish: Fn() + Send + 'static,
{
    let flush_state = app_handle.state::<CloseFlushState>();
    match flush_state.begin_close_flush() {
        CloseFlushAction::AllowImmediateClose => {}
        CloseFlushAction::AlreadyFlushing => prevent(),
        CloseFlushAction::StartFlush => {
            prevent();
            if emit_window.emit(FLUSH_BEFORE_CLOSE_EVENT, ()).is_err() {
                flush_state.force_allow_close();
                finish();
                return;
            }
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(CLOSE_FLUSH_TIMEOUT_MS));
                if app_handle.state::<CloseFlushState>().expire_timeout() {
                    finish();
                }
            });
        }
    }
}

#[cfg(all(feature = "desktop", target_os = "macos"))]
fn install_macos_menu(app: &tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    use tauri::menu::{MenuBuilder, PredefinedMenuItem, SubmenuBuilder};
    // Keep standard App + Cut/Copy/Paste Edit menu items while intentionally omitting
    // Undo/Redo/SelectAll predefined accelerators so Cmd+Z / Cmd+Shift+Z / Cmd+A reach
    // DarkKnight's WKWebView shortcut handler cleanly.
    let app_menu = SubmenuBuilder::new(app, "DarkKnight")
        .item(&PredefinedMenuItem::about(app, None, None)?)
        .separator()
        .item(&PredefinedMenuItem::hide(app, None)?)
        .item(&PredefinedMenuItem::hide_others(app, None)?)
        .item(&PredefinedMenuItem::show_all(app, None)?)
        .separator()
        .item(&PredefinedMenuItem::quit(app, None)?)
        .build()?;
    let edit_menu = SubmenuBuilder::new(app, "Edit")
        .item(&PredefinedMenuItem::cut(app, None)?)
        .item(&PredefinedMenuItem::copy(app, None)?)
        .item(&PredefinedMenuItem::paste(app, None)?)
        .build()?;
    let window_menu = SubmenuBuilder::new(app, "Window")
        .item(&PredefinedMenuItem::minimize(app, None)?)
        .item(&PredefinedMenuItem::close_window(app, None)?)
        .build()?;
    let menu = MenuBuilder::new(app)
        .item(&app_menu)
        .item(&edit_menu)
        .item(&window_menu)
        .build()?;
    app.set_menu(menu)?;
    Ok(())
}

/// Resolves the catalog data directory with True Portable Mode support (`v0.58.0`):
/// 1. `DARKKNIGHT_DATA_DIR` env var if set and non-empty.
/// 2. `<exe_dir>/darkknight-data` if an adjacent `portable.flag` file or `darkknight-data/` dir exists.
/// 3. Fallback to the OS standard application local data directory.
pub fn resolve_catalog_data_dir(
    exe_path: Option<&std::path::Path>,
    default_dir: std::path::PathBuf,
) -> std::path::PathBuf {
    if let Ok(env_dir) = std::env::var("DARKKNIGHT_DATA_DIR") {
        let trimmed = env_dir.trim();
        if !trimmed.is_empty() {
            return std::path::PathBuf::from(trimmed);
        }
    }
    if let Some(exe_dir) = exe_path.and_then(|p| p.parent()) {
        let portable_flag = exe_dir.join("portable.flag");
        let portable_dir = exe_dir.join("darkknight-data");
        if portable_flag.exists() || portable_dir.is_dir() {
            return portable_dir;
        }
    }
    default_dir
}

#[cfg(feature = "desktop")]
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let default_dir = app
                .path()
                .app_local_data_dir()
                .unwrap_or_else(|_| std::env::temp_dir().join("darkknight"));
            let exe_path = std::env::current_exe().ok();
            let data_dir = resolve_catalog_data_dir(exe_path.as_deref(), default_dir);
            let db_path = data_dir.join("catalog.db");
            let cache_dir = data_dir.join("cache");
            let _ = std::fs::create_dir_all(&cache_dir);
            let _ = app.asset_protocol_scope().allow_directory(&cache_dir, true);
            let android_imports_dir = data_dir.join("android-imports");
            let _ = std::fs::create_dir_all(&android_imports_dir);
            let _ = app.asset_protocol_scope().allow_directory(&android_imports_dir, true);
            let drive_sync_dir = data_dir.join(crate::cloud::drive::DRIVE_SYNC_SUBDIR);
            let _ = std::fs::create_dir_all(&drive_sync_dir);
            let _ = app.asset_protocol_scope().allow_directory(&drive_sync_dir, true);
            let _ = crate::cloud::drive::sweep_orphaned_drive_parts(&data_dir);

            let service =
                Arc::new(CatalogService::new(db_path, cache_dir).map_err(std::io::Error::other)?);

            // OS "Open With" launch-argument support: import passed folder(s) or parent folder(s) asynchronously
            let launch_folders: Vec<String> = std::env::args()
                .skip(1)
                .filter_map(|arg| {
                    let p = std::path::PathBuf::from(arg);
                    if p.is_dir() {
                        Some(p.to_string_lossy().to_string())
                    } else if p.is_file() {
                        p.parent().map(|par| par.to_string_lossy().to_string())
                    } else {
                        None
                    }
                })
                .collect();
            if !launch_folders.is_empty() {
                let svc_bg = Arc::clone(&service);
                std::thread::spawn(move || {
                    for folder in launch_folders {
                        let _ = svc_bg.import_folder(&folder);
                    }
                });
            }

            app.manage(AppState(service));
            app.manage(CloseFlushState::default());

            #[cfg(target_os = "macos")]
            install_macos_menu(app)?;

            Ok(())
        });

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    let builder = builder.on_window_event(|window, event| {
        if let WindowEvent::CloseRequested { api, .. } = event {
            let win_clone = window.clone();
            handle_close_flush(
                window.app_handle().clone(),
                window,
                || api.prevent_close(),
                move || {
                    let _ = win_clone.close();
                },
            );
        }
    });

    let app = builder
        .invoke_handler(tauri::generate_handler![
            confirm_close_ready,
            commands::import_folder,
            commands::list_photos,
            commands::get_photo_thumbnail,
            commands::get_photo_preview,
            commands::get_photo_fullres_region,
            commands::evict_fullres_decode_cache,
            commands::update_photo_metadata,
            commands::update_photo_edits,
            commands::reset_photo_edits,
            commands::export_photo,
            commands::export_photo_to_temp,
            commands::delete_photo_from_catalog,
            commands::restore_photo_to_catalog,
            commands::trash_photos_from_disk,
            commands::finalize_external_trash,
            commands::list_presets,
            commands::create_preset,
            commands::delete_preset,
            commands::list_snapshots,
            commands::create_snapshot,
            commands::delete_snapshot,
            commands::create_virtual_copy,
            commands::export_batch,
            commands::list_collections,
            commands::create_collection,
            commands::delete_collection,
            commands::add_to_collection,
            commands::remove_from_collection,
            commands::list_keywords,
            commands::add_keywords,
            commands::remove_keyword,
            commands::list_smart_collections,
            commands::create_smart_collection,
            commands::delete_smart_collection,
            commands::export_xmp_sidecar,
            commands::import_xmp_sidecar,
            commands::list_export_presets,
            commands::create_export_preset,
            commands::delete_export_preset,
            commands::enhance_photo_super_res,
            commands::sync_photo_edits_batch,
            commands::backup_catalog,
            commands::restore_catalog,
            commands::export_xmp_sidecars_batch,
            commands::update_photo_iptc_batch,
            commands::scan_catalog_duplicates_and_integrity,
            commands::get_background_cache_status,
            commands::export_contact_sheet,
            commands::shift_capture_time_batch,
            commands::stack_photos,
            commands::unstack_photos,
            commands::auto_stack_by_capture_time,
            commands::get_cloud_settings,
            commands::save_cloud_settings,
            commands::list_photo_publish_states,
            commands::get_google_photos_auth_status,
            commands::save_google_photos_credentials,
            commands::connect_google_photos,
            commands::disconnect_google_photos,
            commands::publish_photos_to_google_photos,
            commands::sync_drive_vault_folder,
            commands::relink_exported_file,
            commands::open_google_url,
            commands::create_google_photos_picker_session,
            commands::poll_google_photos_picker_session,
            commands::import_google_photos_picker_session,
            commands::set_google_session_token,
            commands::import_google_oauth_client_json,
            commands::sync_google_drive_source,
            commands::trash_google_drive_photos,
            commands::get_drive_cache_stats,
            commands::evict_drive_cache,
            commands::merge_hdr_bracket,
        ])
        .build(tauri::generate_context!())
        .expect("error while building DarkKnight Tauri application");

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    app.run(|app_handle, event| {
        if let RunEvent::ExitRequested { api, .. } = event {
            crate::imaging::cull_scan::cancel_background_cache_worker();
            if let Some(window) = app_handle.get_webview_window("main") {
                let exit_handle = app_handle.clone();
                handle_close_flush(
                    app_handle.clone(),
                    &window,
                    || api.prevent_exit(),
                    move || exit_handle.exit(0),
                );
            }
        }
    });

    #[cfg(any(target_os = "android", target_os = "ios"))]
    app.run(|_app_handle, _event| {});
}
