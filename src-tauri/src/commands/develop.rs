#[cfg(feature = "desktop")]
use tauri::State;

use super::CatalogService;
#[cfg(feature = "desktop")]
use super::{run_blocking, AppState};
use crate::models::{
    BatchEditUpdateItem, BatchSyncEditsResult, CreatePresetInput, CreateSnapshotInput,
    EditSettings, PhotoRecord, PresetRecord, SnapshotRecord,
};

impl CatalogService {
    pub fn update_photo_edits(
        &self,
        photo_id: &str,
        edits: EditSettings,
    ) -> Result<PhotoRecord, String> {
        self.db.update_photo_edits(photo_id, &edits)
    }

    pub fn sync_photo_edits_batch(
        &self,
        items: Vec<BatchEditUpdateItem>,
    ) -> Result<BatchSyncEditsResult, String> {
        self.db.update_photo_edits_batch(&items)
    }

    pub fn reset_photo_edits(&self, photo_id: &str) -> Result<PhotoRecord, String> {
        self.db.reset_photo_edits(photo_id)
    }

    pub fn list_presets(&self) -> Result<Vec<PresetRecord>, String> {
        self.db.list_presets()
    }

    pub fn create_preset(&self, input: CreatePresetInput) -> Result<PresetRecord, String> {
        self.db.create_preset(&input)
    }

    pub fn delete_preset(&self, preset_id: &str) -> Result<bool, String> {
        self.db.delete_preset(preset_id)
    }

    pub fn list_snapshots(&self, photo_id: &str) -> Result<Vec<SnapshotRecord>, String> {
        self.db.list_snapshots(photo_id)
    }

    pub fn create_snapshot(&self, input: CreateSnapshotInput) -> Result<SnapshotRecord, String> {
        self.db.create_snapshot(&input)
    }

    pub fn delete_snapshot(&self, snapshot_id: &str) -> Result<bool, String> {
        self.db.delete_snapshot(snapshot_id)
    }
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn update_photo_edits(
    state: State<'_, AppState>,
    photo_id: String,
    edits: EditSettings,
) -> Result<PhotoRecord, String> {
    run_blocking(state, "Update edits", move |svc| {
        svc.update_photo_edits(&photo_id, edits)
    })
    .await
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn sync_photo_edits_batch(
    state: State<'_, AppState>,
    items: Vec<BatchEditUpdateItem>,
) -> Result<BatchSyncEditsResult, String> {
    run_blocking(state, "Batch sync edits", move |svc| {
        svc.sync_photo_edits_batch(items)
    })
    .await
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn reset_photo_edits(
    state: State<'_, AppState>,
    photo_id: String,
) -> Result<PhotoRecord, String> {
    run_blocking(state, "Reset edits", move |svc| {
        svc.reset_photo_edits(&photo_id)
    })
    .await
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn list_presets(state: State<'_, AppState>) -> Result<Vec<PresetRecord>, String> {
    run_blocking(state, "List presets", |svc| svc.list_presets()).await
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn create_preset(
    state: State<'_, AppState>,
    input: CreatePresetInput,
) -> Result<PresetRecord, String> {
    run_blocking(state, "Create preset", move |svc| svc.create_preset(input)).await
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn delete_preset(state: State<'_, AppState>, preset_id: String) -> Result<bool, String> {
    run_blocking(state, "Delete preset", move |svc| {
        svc.delete_preset(&preset_id)
    })
    .await
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn list_snapshots(
    state: State<'_, AppState>,
    photo_id: String,
) -> Result<Vec<SnapshotRecord>, String> {
    run_blocking(state, "List snapshots", move |svc| {
        svc.list_snapshots(&photo_id)
    })
    .await
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn create_snapshot(
    state: State<'_, AppState>,
    input: CreateSnapshotInput,
) -> Result<SnapshotRecord, String> {
    run_blocking(state, "Create snapshot", move |svc| {
        svc.create_snapshot(input)
    })
    .await
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn delete_snapshot(
    state: State<'_, AppState>,
    snapshot_id: String,
) -> Result<bool, String> {
    run_blocking(state, "Delete snapshot", move |svc| {
        svc.delete_snapshot(&snapshot_id)
    })
    .await
}
