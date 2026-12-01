//! Headless Rust Photo & Catalog SDK for DarkKnight (`darkknight_lib::sdk`).
//!
//! Compile without Tauri or WebView2 dependencies using `default-features = false` in `Cargo.toml`.
//! All catalog mutations stay staged in memory until [`Catalog::commit`] persists them atomically
//! to DarkKnight's SQLite database; original RAW/raster files on disk are never modified.
//!
//! # Quick Example
//!
//! ```no_run
//! use darkknight_lib::sdk::{Catalog, SceneClass, SimilarityConfig};
//!
//! fn main() -> Result<(), String> {
//!     let mut catalog = Catalog::from_folder("./shoot")?;
//!     catalog.precompute_metrics();
//!
//!     for photo in catalog.unflagged_mut() {
//!         if photo.blurriness()? > 68.0 || photo.is_overexposed(12.0)? {
//!             photo.reject();
//!         }
//!     }
//!
//!     for mut group in catalog.similar_photo_iteration(SimilarityConfig::default())? {
//!         let winner_id = group.sharpest()?.id().to_string();
//!         group.keep_only(&winner_id);
//!     }
//!
//!     for photo in catalog.picked_mut() {
//!         photo.auto_lens_profile();
//!         let scene = photo.auto_adjust(0.85)?;
//!         if scene == SceneClass::Night {
//!             photo.set_night_denoise(true);
//!         }
//!     }
//!
//!     println!("{}", catalog.dry_run_summary());
//!     catalog.commit()?;
//!     Ok(())
//! }
//! ```

pub mod auto_straighten;
pub mod brackets;
pub mod catalog;
pub mod photo;
pub mod reports;
pub mod similarity;

pub use auto_straighten::detect_auto_straighten_angle;
pub use brackets::{BracketConfig, BracketFrame, ExposureBracketGroup};
pub use catalog::Catalog;
pub use photo::{ExportConfig, Photo};
pub use reports::{
    AutoStraightenResult, BatchExportConfig, CommitSummary, CullSummary, DryRunPhotoChange,
    DryRunReport, RankedPhoto,
};
pub use similarity::{SimilarGroupKind, SimilarPhotoGroup, SimilarityConfig};

pub use crate::imaging::auto_adjust::AutoStyle;
pub use crate::imaging::exposure_analysis::{ExposureAnalysis, ExposureVerdict};
pub use crate::imaging::exposure_fusion::{fuse_exposure_bracket, ExposureFusionConfig};
pub use crate::imaging::focus_analysis::{FocusAnalysis, FocusVerdict};
pub use crate::imaging::lens_profiles::{
    total_builtin_lens_profile_count, LensProfileEntry, ResolvedLensCorrection,
};
pub use crate::imaging::lensfun::{lensfun_profile_count, parse_lensfun_xml};
pub use crate::imaging::perceptual_hash::PerceptualFingerprint;
pub use crate::imaging::photo_metrics::{PhotoHistogram, PhotoMetrics, SceneClass};
pub use crate::models::{
    BatchExportItemResult, BatchExportResult, ColorLabel, EditSettings, ExifData,
    ExportBorderOptions, ExportColorSpace, ExportFormat, ExportResult, ExportWatermark, Flag,
    ImportFolderResult, IptcMetadata, ListPhotosFilter, OutputSharpeningOptions,
};
