use serde::{Deserialize, Serialize};

pub use super::catalog_tools::{
    AutoStackResult, CatalogScanReport, ContactSheetGrid, ContactSheetOptions, ContactSheetPaper,
    ContactSheetResult, ContactSheetTheme, DuplicateGroup, DuplicateGroupKind,
    ShiftCaptureTimeInput, ShiftCaptureTimeResult, StackOperationResult,
};
use super::{
    clamp_finite_or, default_naming_template, default_sr_denoise, default_sr_sharpen, ColorLabel,
    ColorLabelFilter, EditSettings, ExifData, Flag, FlagFilter,
};
pub use super::{ExportBorderOptions, ExportBorderStyle, IptcMetadata};

macro_rules! camel_structs {
    ($(pub struct $name:ident { $($(#[$meta:meta])* pub $f:ident : $t:ty),* $(,)? })*) => {
        $(
            #[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
            #[serde(rename_all = "camelCase")]
            pub struct $name {
                $($(#[$meta])* pub $f: $t,)*
            }
        )*
    };
}

macro_rules! camel_eq_structs {
    ($(pub struct $name:ident { $($(#[$meta:meta])* pub $f:ident : $t:ty),* $(,)? })*) => {
        $(
            #[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
            #[serde(rename_all = "camelCase")]
            pub struct $name {
                $($(#[$meta])* pub $f: $t,)*
            }
        )*
    };
}

fn default_true() -> bool {
    true
}

camel_structs! {
    pub struct PhotoRecord {
        pub id: String,
        pub file_path: String,
        pub file_name: String,
        pub folder_path: String,
        pub width: u32,
        pub height: u32,
        pub file_size: u64,
        pub format: String,
        pub captured_at: Option<String>,
        pub imported_at: String,
        pub rating: u8,
        pub flag: Flag,
        pub color_label: ColorLabel,
        pub exif: ExifData,
        pub edits: EditSettings,
        #[serde(default)] pub is_virtual_copy: bool,
        #[serde(default)] pub parent_photo_id: Option<String>,
        #[serde(default)] pub copy_name: Option<String>,
        #[serde(default)] pub keywords: Vec<String>,
        #[serde(default)] pub iptc: Option<IptcMetadata>,
        #[serde(default)] pub stack_id: Option<String>,
        #[serde(default)] pub stack_order: i32,
        #[serde(default)] pub source_uid: Option<String>,
        #[serde(default)] pub content_hash: Option<String>,
        #[serde(default)] pub remote_folder_name: Option<String>,
        #[serde(default)] pub paired_source_uids_json: Option<String>,
    }
    pub struct ImportFolderResult {
        pub imported_count: usize,
        pub skipped_count: usize,
        pub photos: Vec<PhotoRecord>,
    }
    pub struct BatchEditUpdateItem {
        pub photo_id: String,
        pub edits: EditSettings,
    }
    pub struct BatchSyncEditsResult {
        pub updated_count: usize,
        pub photos: Vec<PhotoRecord>,
    }
    pub struct ImageDataResponse {
        pub photo_id: String,
        pub width: u32,
        pub height: u32,
        pub mime_type: String,
        pub data_url: String,
        #[serde(default, skip_serializing_if = "Option::is_none")] pub cache_path: Option<String>,
    }
    pub struct FullResRegionResponse {
        pub photo_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")] pub cache_path: Option<String>,
        pub data_url: String,
        pub mime_type: String,
        pub region_width: u32,
        pub region_height: u32,
        pub crop_x: u32,
        pub crop_y: u32,
        pub crop_w: u32,
        pub crop_h: u32,
        pub full_width: u32,
        pub full_height: u32,
    }
    pub struct ExportOptions {
        pub format: ExportFormat,
        pub quality: u8,
        pub output_path: String,
        #[serde(default)] pub max_edge: Option<u32>,
        #[serde(default)] pub watermark: Option<ExportWatermark>,
        #[serde(default = "default_true")] pub include_exif: bool,
        #[serde(default)] pub output_sharpening: Option<OutputSharpeningOptions>,
        #[serde(default)] pub color_space: ExportColorSpace,
        #[serde(default)] pub border: Option<ExportBorderOptions>,
    }
    pub struct ExportResult {
        pub photo_id: String,
        pub output_path: String,
        pub width: u32,
        pub height: u32,
        pub file_size: u64,
        pub format: ExportFormat,
    }
    pub struct CollectionRecord {
        pub id: String,
        pub name: String,
        pub photo_count: usize,
        pub created_at: String,
    }
    pub struct CreateCollectionInput {
        pub name: String,
    }
    pub struct CollectionPhotosInput {
        pub collection_id: String,
        pub photo_ids: Vec<String>,
    }
    pub struct BatchExportOptions {
        pub photo_ids: Vec<String>,
        pub output_dir: String,
        pub format: ExportFormat,
        pub quality: u8,
        #[serde(default)] pub max_edge: Option<u32>,
        #[serde(default = "default_naming_template")] pub naming_template: String,
        #[serde(default)] pub watermark: Option<ExportWatermark>,
        #[serde(default = "default_true")] pub include_exif: bool,
        #[serde(default)] pub output_sharpening: Option<OutputSharpeningOptions>,
        #[serde(default)] pub color_space: ExportColorSpace,
        #[serde(default)] pub border: Option<ExportBorderOptions>,
    }
    pub struct BatchExportItemResult {
        pub photo_id: String,
        pub file_name: String,
        pub output_path: String,
        pub width: u32,
        pub height: u32,
        pub file_size: u64,
        pub success: bool,
        pub error: Option<String>,
    }
    pub struct BatchExportResult {
        pub total_count: usize,
        pub succeeded_count: usize,
        pub failed_count: usize,
        pub output_dir: String,
        pub items: Vec<BatchExportItemResult>,
    }
    pub struct PresetRecord {
        pub id: String,
        pub name: String,
        pub category: String,
        pub is_builtin: bool,
        pub edits: EditSettings,
        pub created_at: String,
    }
    pub struct CreatePresetInput {
        pub name: String,
        #[serde(default)] pub category: Option<String>,
        pub edits: EditSettings,
    }
    pub struct SnapshotRecord {
        pub id: String,
        pub photo_id: String,
        pub name: String,
        pub edits: EditSettings,
        pub created_at: String,
    }
    pub struct CreateSnapshotInput {
        pub photo_id: String,
        pub name: String,
        pub edits: EditSettings,
    }
    pub struct KeywordRecord {
        pub id: String,
        pub name: String,
        pub photo_count: usize,
    }
    pub struct SmartCollectionRule {
        pub field: SmartRuleField,
        pub op: SmartRuleOp,
        pub value: String,
    }
    pub struct SmartCollectionRecord {
        pub id: String,
        pub name: String,
        pub match_mode: SmartMatchMode,
        pub rules: Vec<SmartCollectionRule>,
        pub is_builtin: bool,
        pub photo_count: usize,
        pub created_at: String,
    }
    pub struct CreateSmartCollectionInput {
        pub name: String,
        pub match_mode: SmartMatchMode,
        pub rules: Vec<SmartCollectionRule>,
    }
    pub struct XmpSidecarResult {
        pub photo_id: String,
        pub xmp_path: String,
        pub xml: String,
    }
    pub struct ExportPresetRecord {
        pub id: String,
        pub name: String,
        pub is_builtin: bool,
        pub format: ExportFormat,
        pub quality: u8,
        pub max_edge: Option<u32>,
        pub naming_template: String,
        pub watermark: Option<ExportWatermark>,
        #[serde(default)] pub output_sharpening: Option<OutputSharpeningOptions>,
        #[serde(default)] pub color_space: ExportColorSpace,
        pub created_at: String,
    }
    pub struct CreateExportPresetInput {
        pub name: String,
        pub format: ExportFormat,
        pub quality: u8,
        #[serde(default)] pub max_edge: Option<u32>,
        #[serde(default = "default_naming_template")] pub naming_template: String,
        #[serde(default)] pub watermark: Option<ExportWatermark>,
    }
    pub struct SuperResolutionResult {
        pub photo: PhotoRecord,
        pub source_photo_id: String,
        pub scale: SuperResScale,
        pub engine_used: String,
        pub duration_ms: u64,
    }
}

camel_eq_structs! {
    pub struct OnnxModelInfo {
        pub valid: bool,
        pub ir_version: Option<u64>,
        pub producer_name: Option<String>,
        pub file_size: u64,
        pub message: String,
    }
    pub struct CatalogBackupResult {
        pub backup_path: String,
        pub photo_count: usize,
        pub file_size: u64,
        pub verified_ok: bool,
    }
    pub struct CatalogRestoreResult {
        pub restored_from: String,
        pub safety_backup_path: String,
        pub photo_count: usize,
    }
    pub struct BatchXmpExportItem {
        pub photo_id: String,
        pub xmp_path: Option<String>,
        pub success: bool,
        pub error: Option<String>,
    }
    pub struct BatchXmpExportResult {
        pub total_count: usize,
        pub succeeded_count: usize,
        pub failed_count: usize,
        pub items: Vec<BatchXmpExportItem>,
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct ListPhotosFilter {
    pub min_rating: Option<i32>,
    pub flag: Option<FlagFilter>,
    pub color_label: Option<ColorLabelFilter>,
    pub search_query: Option<String>,
    pub folder_path: Option<String>,
    pub collection_id: Option<String>,
    pub keyword: Option<String>,
    pub smart_collection_id: Option<String>,
    pub camera_model: Option<String>,
    pub lens: Option<String>,
    pub iso_range: Option<String>,
    pub format: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct PhotoMetadataPatch {
    pub rating: Option<i32>,
    pub flag: Option<Flag>,
    pub color_label: Option<ColorLabel>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ExportFormat {
    Jpeg,
    Png,
    Webp,
    Avif,
    Tiff16,
    Tiff32f,
    UltraHdrJpeg,
    HdrAvif,
}

impl ExportFormat {
    pub fn as_str(&self) -> &'static str {
        match self {
            ExportFormat::Jpeg => "jpeg",
            ExportFormat::Png => "png",
            ExportFormat::Webp => "webp",
            ExportFormat::Avif => "avif",
            ExportFormat::Tiff16 => "tiff16",
            ExportFormat::Tiff32f => "tiff32f",
            ExportFormat::UltraHdrJpeg => "ultraHdrJpeg",
            ExportFormat::HdrAvif => "hdrAvif",
        }
    }

    pub fn from_db_str(s: &str) -> Self {
        match s.to_ascii_lowercase().as_str() {
            "png" => ExportFormat::Png,
            "webp" => ExportFormat::Webp,
            "avif" => ExportFormat::Avif,
            "tiff16" | "tiff" | "tif" => ExportFormat::Tiff16,
            "tiff32f" | "tiff32" => ExportFormat::Tiff32f,
            "ultrahdrjpeg" | "ultrahdr" => ExportFormat::UltraHdrJpeg,
            "hdravif" => ExportFormat::HdrAvif,
            _ => ExportFormat::Jpeg,
        }
    }
}

pub type BatchExportFormat = ExportFormat;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum ExportColorSpace {
    #[default]
    Srgb,
    DisplayP3,
    AdobeRgb,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "kebab-case")]
pub enum WatermarkPosition {
    TopLeft,
    TopCenter,
    TopRight,
    MiddleLeft,
    Center,
    MiddleRight,
    BottomLeft,
    BottomCenter,
    #[default]
    BottomRight,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ExportWatermark {
    pub enabled: bool,
    pub text: String,
    pub opacity: f64,
    pub position: WatermarkPosition,
    pub font_size: f64,
}

impl Default for ExportWatermark {
    fn default() -> Self {
        Self {
            enabled: false,
            text: String::new(),
            opacity: 65.0,
            position: WatermarkPosition::BottomRight,
            font_size: 28.0,
        }
    }
}

impl ExportWatermark {
    pub fn clamped(&self) -> Self {
        Self {
            enabled: self.enabled,
            text: self.text.clone(),
            opacity: clamp_finite_or(self.opacity, 10.0, 100.0, 65.0),
            position: self.position,
            font_size: clamp_finite_or(self.font_size, 12.0, 96.0, 28.0),
        }
    }
}

pub type WatermarkOptions = ExportWatermark;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum OutputSharpenTarget {
    #[default]
    Screen,
    Matte,
    Glossy,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum OutputSharpenAmount {
    Low,
    #[default]
    Standard,
    High,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct OutputSharpeningOptions {
    pub enabled: bool,
    pub target: OutputSharpenTarget,
    pub amount: OutputSharpenAmount,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SmartRuleField {
    Rating,
    Flag,
    ColorLabel,
    Format,
    HasEdits,
    Keyword,
    CameraModel,
    FileName,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SmartRuleOp {
    Eq,
    Neq,
    Gte,
    Lte,
    Contains,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum SmartMatchMode {
    #[default]
    All,
    Any,
}

impl SmartMatchMode {
    pub fn as_str(&self) -> &'static str {
        match self {
            SmartMatchMode::All => "all",
            SmartMatchMode::Any => "any",
        }
    }

    pub fn from_db_str(s: &str) -> Self {
        match s {
            "any" => SmartMatchMode::Any,
            _ => SmartMatchMode::All,
        }
    }
}

/// Super Resolution integer scale factor matching `export type SuperResScale = 2 | 4;`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum SuperResScale {
    #[default]
    X2 = 2,
    X4 = 4,
}

impl SuperResScale {
    pub const fn factor(self) -> u32 {
        match self {
            SuperResScale::X2 => 2,
            SuperResScale::X4 => 4,
        }
    }

    pub fn from_u32(value: u32) -> Result<Self, String> {
        match value {
            2 => Ok(SuperResScale::X2),
            4 => Ok(SuperResScale::X4),
            other => Err(format!(
                "Unsupported super-resolution scale {}: expected 2 or 4",
                other
            )),
        }
    }
}

impl Serialize for SuperResScale {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_u32(self.factor())
    }
}

impl<'de> Deserialize<'de> for SuperResScale {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = u32::deserialize(deserializer)?;
        SuperResScale::from_u32(value).map_err(serde::de::Error::custom)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SuperResolutionOptions {
    pub scale: SuperResScale,
    #[serde(default = "default_sr_denoise")]
    pub denoise_strength: f64,
    #[serde(default = "default_sr_sharpen")]
    pub sharpen_strength: f64,
    pub onnx_model_path: Option<String>,
}

impl Default for SuperResolutionOptions {
    fn default() -> Self {
        Self {
            scale: SuperResScale::X2,
            denoise_strength: 25.0,
            sharpen_strength: 55.0,
            onnx_model_path: None,
        }
    }
}

impl SuperResolutionOptions {
    pub fn clamped(&self) -> Self {
        Self {
            scale: self.scale,
            denoise_strength: clamp_finite_or(self.denoise_strength, 0.0, 100.0, 25.0),
            sharpen_strength: clamp_finite_or(self.sharpen_strength, 0.0, 100.0, 55.0),
            onnx_model_path: self
                .onnx_model_path
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string),
        }
    }
}

pub type SuperResOptions = SuperResolutionOptions;
pub type SuperResResult = SuperResolutionResult;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrashPhotoFailure {
    pub photo_id: String,
    pub file_name: String,
    pub error: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrashPhotosResult {
    pub trashed_ids: Vec<String>,
    pub failed: Vec<TrashPhotoFailure>,
    pub freed_bytes: u64,
}
