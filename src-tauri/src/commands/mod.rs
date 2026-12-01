pub mod catalog;
pub mod develop;
pub mod export;
pub mod studio;

use std::fs;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use tauri::State;

use crate::db::CatalogDb;
use crate::models::PhotoRecord;

pub use catalog::*;
pub use develop::*;
pub use export::*;
pub use studio::*;

pub struct CatalogService {
    db: CatalogDb,
    cache_dir: PathBuf,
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
        let db = CatalogDb::open(&db_path)?;
        Ok(Self { db, cache_dir })
    }

    pub fn cache_dir(&self) -> &Path {
        &self.cache_dir
    }

    fn get_photo_or_err(&self, photo_id: &str) -> Result<PhotoRecord, String> {
        self.db
            .get_photo(photo_id)?
            .ok_or_else(|| format!("Photo '{}' not found in catalog", photo_id))
    }
}

pub struct AppState(pub Arc<CatalogService>);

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
