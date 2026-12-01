//! Batch export configuration and catalog audit/summary report types.

use std::fmt;

use crate::models::{
    ExportBorderOptions, ExportColorSpace, ExportFormat, ExportWatermark, OutputSharpeningOptions,
};

/// Configuration for [`crate::sdk::Catalog::export_photos`] and [`crate::sdk::Catalog::export_picked`].
#[derive(Debug, Clone, PartialEq)]
pub struct BatchExportConfig {
    pub format: ExportFormat,
    pub quality: u8,
    pub max_edge: Option<u32>,
    pub naming_template: String,
    pub include_exif: bool,
    pub color_space: ExportColorSpace,
    pub output_sharpening: Option<OutputSharpeningOptions>,
    pub watermark: Option<ExportWatermark>,
    pub border: Option<ExportBorderOptions>,
}

impl Default for BatchExportConfig {
    fn default() -> Self {
        Self {
            format: ExportFormat::Jpeg,
            quality: 92,
            max_edge: None,
            naming_template: "{name}".to_string(),
            include_exif: true,
            color_space: ExportColorSpace::Srgb,
            output_sharpening: None,
            watermark: None,
            border: None,
        }
    }
}

macro_rules! impl_batch_export_builders {
    (ctors: $([$n:ident, $fmt:expr]),*; opts: $([$on:ident, $of:ident, $ot:ty]),*; vals: $([$vn:ident, $vf:ident, $vt:ty]),*) => {
        $(pub fn $n() -> Self { Self { format: $fmt, ..Self::default() } })*
        $(pub fn $on(mut self, value: $ot) -> Self { self.$of = Some(value); self })*
        $(pub fn $vn(mut self, value: $vt) -> Self { self.$vf = value; self })*
    };
}

impl BatchExportConfig {
    impl_batch_export_builders!(
        ctors: [jpeg, ExportFormat::Jpeg], [png, ExportFormat::Png], [webp, ExportFormat::Webp], [tiff16, ExportFormat::Tiff16];
        opts: [with_output_sharpening, output_sharpening, OutputSharpeningOptions], [with_watermark, watermark, ExportWatermark], [with_border, border, ExportBorderOptions];
        vals: [with_color_space, color_space, ExportColorSpace], [with_include_exif, include_exif, bool]
    );
    pub fn with_quality(mut self, quality: u8) -> Self {
        self.quality = quality.clamp(1, 100);
        self
    }
    pub fn with_max_edge(mut self, max_edge: u32) -> Self {
        self.max_edge = (max_edge > 0).then(|| max_edge.max(16));
        self
    }
    pub fn with_naming_template(mut self, template: impl Into<String>) -> Self {
        self.naming_template = template.into();
        self
    }
}

/// Per-photo staged change description included in [`DryRunReport`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DryRunPhotoChange {
    pub photo_id: String,
    pub file_name: String,
    pub summary: String,
}

/// Summary of all staged in-memory catalog mutations prior to [`crate::sdk::Catalog::commit`].
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct DryRunReport {
    pub total_photos: usize,
    pub picked_changes: usize,
    pub rejected_changes: usize,
    pub unflagged_changes: usize,
    pub rating_changes: usize,
    pub label_changes: usize,
    pub edit_changes: usize,
    pub tag_changes: usize,
    pub pending_stacks: usize,
    pub catalog_removals: usize,
    pub changes: Vec<DryRunPhotoChange>,
}

impl DryRunReport {
    pub fn has_changes(&self) -> bool {
        !self.changes.is_empty() || self.pending_stacks > 0
    }
}

impl fmt::Display for DryRunReport {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        writeln!(
            f,
            "DarkKnight Dry-Run Summary ({} photos total):\n  Flags: +{} picked, +{} rejected, +{} unflagged\n  Metadata & Edits: {} ratings, {} color labels, {} edited, {} tag updates\n  Catalog Ops: {} stacks to create, {} catalog removals",
            self.total_photos, self.picked_changes, self.rejected_changes, self.unflagged_changes,
            self.rating_changes, self.label_changes, self.edit_changes, self.tag_changes,
            self.pending_stacks, self.catalog_removals
        )?;
        if self.changes.is_empty() {
            return writeln!(f, "  Per-photo changes: none");
        }
        writeln!(f, "  Per-photo changes ({}):", self.changes.len())?;
        for item in &self.changes {
            writeln!(
                f,
                "    - {} ({}): {}",
                item.file_name, item.photo_id, item.summary
            )?;
        }
        Ok(())
    }
}

/// Result counts returned by [`crate::sdk::Catalog::commit`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct CommitSummary {
    pub metadata_updated: usize,
    pub edits_updated: usize,
    pub keywords_added: usize,
    pub keywords_removed: usize,
    pub stacks_created: usize,
    pub photos_removed: usize,
}

/// Snapshot of current culling flags, edits, removals, and 0–5 star ratings across a [`crate::sdk::Catalog`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct CullSummary {
    pub total: usize,
    pub active: usize,
    pub picked: usize,
    pub rejected: usize,
    pub unflagged: usize,
    pub edited: usize,
    pub removed: usize,
    pub rated_counts: [usize; 6],
}

impl fmt::Display for CullSummary {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "Cull Summary ({} total, {} active, {} removed): {} picked, {} rejected, {} unflagged, {} edited | Ratings: 0★={} 1★={} 2★={} 3★={} 4★={} 5★={}",
            self.total,
            self.active,
            self.removed,
            self.picked,
            self.rejected,
            self.unflagged,
            self.edited,
            self.rated_counts[0],
            self.rated_counts[1],
            self.rated_counts[2],
            self.rated_counts[3],
            self.rated_counts[4],
            self.rated_counts[5],
        )
    }
}
