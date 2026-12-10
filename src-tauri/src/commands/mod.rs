#[cfg(feature = "desktop")]
macro_rules! tauri_blocking_commands {
    ($(
        $name:ident ( $($arg:ident : $ty:ty),* $(,)? ) -> $ret:ty, $label:expr => |$svc:ident| $body:expr;
    )*) => {
        $(
            #[tauri::command]
            pub async fn $name(
                state: tauri::State<'_, crate::commands::AppState>,
                $($arg: $ty),*
            ) -> Result<$ret, String> {
                crate::commands::run_blocking(state, $label, move |$svc| $body).await
            }
        )*
    };
}

#[cfg(feature = "desktop")]
pub(super) use tauri_blocking_commands;

pub mod catalog;
pub mod cloud;
pub mod develop;
pub mod export;
pub mod studio;
pub mod trash;

use std::fs;
#[cfg(feature = "desktop")]
use std::future::Future;
use std::path::{Path, PathBuf};
#[cfg(feature = "desktop")]
use std::sync::Arc;

#[cfg(feature = "desktop")]
use tauri::State;

use crate::db::CatalogDb;
use crate::imaging::FullResDecodeCache;
use crate::models::PhotoRecord;

#[cfg(feature = "desktop")]
pub use catalog::*;
#[cfg(feature = "desktop")]
pub use cloud::*;
#[cfg(feature = "desktop")]
pub use develop::*;
#[cfg(feature = "desktop")]
pub use export::*;
#[cfg(feature = "desktop")]
pub use studio::*;
#[cfg(feature = "desktop")]
pub use trash::*;

pub struct CatalogService {
    db: CatalogDb,
    cache_dir: PathBuf,
    pub fullres_cache: FullResDecodeCache,
}

impl CatalogService {
    pub fn new(db_path: PathBuf, cache_dir: PathBuf) -> Result<Self, String> {
        fs::create_dir_all(&cache_dir).map_err(|e| {
            format!(
                "Failed to create cache directory '{}': {}",
                cache_dir.display(),
                e
            )
        })?;
        let _ = crate::imaging::cache::ensure_preview_cache_version(&cache_dir);
        let _ = crate::imaging::cleanup_stale_region_files(&cache_dir);
        let db = CatalogDb::open(&db_path)?;
        Ok(Self {
            db,
            cache_dir,
            fullres_cache: FullResDecodeCache::new(),
        })
    }

    pub fn cache_dir(&self) -> &Path {
        &self.cache_dir
    }

    pub fn db(&self) -> &CatalogDb {
        &self.db
    }

    pub fn data_dir(&self) -> PathBuf {
        self.db
            .db_path()
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .map(Path::to_path_buf)
            .or_else(|| self.cache_dir.parent().map(Path::to_path_buf))
            .unwrap_or_else(|| self.cache_dir.clone())
    }

    fn get_photo_or_err(&self, photo_id: &str) -> Result<PhotoRecord, String> {
        self.db
            .get_photo(photo_id)?
            .ok_or_else(|| format!("Photo '{}' not found in catalog", photo_id))
    }
}

#[cfg(feature = "desktop")]
pub struct AppState(pub Arc<CatalogService>);

#[cfg(feature = "desktop")]
fn run_blocking<F, T>(
    state: State<'_, AppState>,
    task_name: &'static str,
    f: F,
) -> impl Future<Output = Result<T, String>> + Send + 'static
where
    F: FnOnce(&CatalogService) -> Result<T, String> + Send + 'static,
    T: Send + 'static,
{
    let service = Arc::clone(&state.0);
    async move {
        tauri::async_runtime::spawn_blocking(move || f(&service))
            .await
            .map_err(|e| format!("{} task failed: {}", task_name, e))?
    }
}
