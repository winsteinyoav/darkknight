use super::CatalogService;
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
super::tauri_blocking_commands! {
    update_photo_edits(photo_id: String, edits: EditSettings) -> PhotoRecord, "Update edits" => |s| s.update_photo_edits(&photo_id, edits);
    sync_photo_edits_batch(items: Vec<BatchEditUpdateItem>) -> BatchSyncEditsResult, "Batch sync edits" => |s| s.sync_photo_edits_batch(items);
    reset_photo_edits(photo_id: String) -> PhotoRecord, "Reset edits" => |s| s.reset_photo_edits(&photo_id);
    list_presets() -> Vec<PresetRecord>, "List presets" => |s| s.list_presets();
    create_preset(input: CreatePresetInput) -> PresetRecord, "Create preset" => |s| s.create_preset(input);
    delete_preset(preset_id: String) -> bool, "Delete preset" => |s| s.delete_preset(&preset_id);
    list_snapshots(photo_id: String) -> Vec<SnapshotRecord>, "List snapshots" => |s| s.list_snapshots(&photo_id);
    create_snapshot(input: CreateSnapshotInput) -> SnapshotRecord, "Create snapshot" => |s| s.create_snapshot(input);
    delete_snapshot(snapshot_id: String) -> bool, "Delete snapshot" => |s| s.delete_snapshot(&snapshot_id);
}
