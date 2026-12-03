use serde::{Deserialize, Serialize};

use super::{ExportFormat, PhotoRecord};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DuplicateGroupKind {
    Duplicate,
    Burst,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum QualityTagSeverity {
    Positive,
    Neutral,
    Warn,
    Danger,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhotoQualityTag {
    pub id: String,
    pub label: String,
    pub severity: QualityTagSeverity,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DuplicatePhotoAssessment {
    pub photo_id: String,
    pub quality_score: u8,
    pub sharpness_score: u8,
    pub exposure_score: u8,
    pub noise_score: u8,
    pub motion_blur_score: u8,
    pub blown_highlights_pct: f32,
    pub crushed_shadows_pct: f32,
    pub focus_verdict: String,
    pub exposure_verdict: String,
    pub is_raw: bool,
    #[serde(default)]
    pub sensor_verified: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relative_note: Option<String>,
    pub tags: Vec<PhotoQualityTag>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DuplicateGroup {
    pub id: String,
    pub kind: DuplicateGroupKind,
    pub photo_ids: Vec<String>,
    pub best_photo_id: String,
    pub similarity_pct: u8,
    pub max_hamming: u32,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub assessments: Vec<DuplicatePhotoAssessment>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogScanReport {
    pub scanned_count: usize,
    pub duplicate_group_count: usize,
    pub burst_group_count: usize,
    pub offline_count: usize,
    pub offline_photo_ids: Vec<String>,
    pub groups: Vec<DuplicateGroup>,
    pub duration_ms: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
pub enum ContactSheetGrid {
    #[serde(rename = "2x2")]
    G2x2,
    #[default]
    #[serde(rename = "3x3")]
    G3x3,
    #[serde(rename = "4x4")]
    G4x4,
    #[serde(rename = "5x5")]
    G5x5,
}

impl ContactSheetGrid {
    pub const fn dimensions(self) -> (u32, u32) {
        match self {
            ContactSheetGrid::G2x2 => (2, 2),
            ContactSheetGrid::G3x3 => (3, 3),
            ContactSheetGrid::G4x4 => (4, 4),
            ContactSheetGrid::G5x5 => (5, 5),
        }
    }

    pub const fn capacity(self) -> usize {
        let (c, r) = self.dimensions();
        (c * r) as usize
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum ContactSheetPaper {
    #[default]
    Letter,
    A4,
    Square,
    Uhd4k,
}

impl ContactSheetPaper {
    pub const fn dimensions(self) -> (u32, u32) {
        match self {
            ContactSheetPaper::Letter => (2550, 3300),
            ContactSheetPaper::A4 => (2480, 3508),
            ContactSheetPaper::Square => (2400, 2400),
            ContactSheetPaper::Uhd4k => (3840, 2160),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum ContactSheetTheme {
    #[default]
    Light,
    Dark,
}

impl ContactSheetTheme {
    pub const fn mat_rgb(self) -> [u8; 3] {
        match self {
            ContactSheetTheme::Light => [0xF6, 0xF5, 0xF2],
            ContactSheetTheme::Dark => [0x18, 0x18, 0x18],
        }
    }

    pub const fn text_rgb(self) -> [u8; 3] {
        match self {
            ContactSheetTheme::Light => [0x22, 0x22, 0x22],
            ContactSheetTheme::Dark => [0xE6, 0xE6, 0xE6],
        }
    }

    pub const fn border_rgb(self) -> [u8; 3] {
        match self {
            ContactSheetTheme::Light => [0xD8, 0xD5, 0xCE],
            ContactSheetTheme::Dark => [0x33, 0x33, 0x33],
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ContactSheetOptions {
    pub photo_ids: Vec<String>,
    pub output_path: String,
    pub grid: ContactSheetGrid,
    pub paper: ContactSheetPaper,
    pub theme: ContactSheetTheme,
    pub title: Option<String>,
    pub show_filenames: bool,
    pub show_ratings: bool,
    pub format: ExportFormat,
    pub quality: u8,
}

impl Default for ContactSheetOptions {
    fn default() -> Self {
        Self {
            photo_ids: Vec::new(),
            output_path: String::new(),
            grid: ContactSheetGrid::G3x3,
            paper: ContactSheetPaper::Letter,
            theme: ContactSheetTheme::Light,
            title: None,
            show_filenames: true,
            show_ratings: true,
            format: ExportFormat::Jpeg,
            quality: 92,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContactSheetResult {
    pub output_path: String,
    pub width: u32,
    pub height: u32,
    pub photo_count: usize,
    pub file_size: u64,
    pub format: ExportFormat,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShiftCaptureTimeInput {
    pub photo_ids: Vec<String>,
    pub offset_seconds: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShiftCaptureTimeResult {
    pub updated_count: usize,
    pub photos: Vec<PhotoRecord>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StackOperationResult {
    pub stack_id: String,
    pub count: usize,
    pub photos: Vec<PhotoRecord>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoStackResult {
    pub stacks_created: usize,
    pub photos_stacked: usize,
    pub photos: Vec<PhotoRecord>,
}
