pub mod catalog;
pub mod catalog_tools;
pub mod edits;
pub mod edits_masks;

pub use catalog::*;
pub use edits::*;
pub use edits_masks::*;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum Flag {
    #[default]
    None,
    Pick,
    Reject,
}

impl Flag {
    pub fn as_str(&self) -> &'static str {
        match self {
            Flag::None => "none",
            Flag::Pick => "pick",
            Flag::Reject => "reject",
        }
    }

    pub fn from_db_str(s: &str) -> Self {
        match s {
            "pick" => Flag::Pick,
            "reject" => Flag::Reject,
            _ => Flag::None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum ColorLabel {
    #[default]
    None,
    Red,
    Yellow,
    Green,
    Blue,
    Purple,
}

impl ColorLabel {
    pub fn as_str(&self) -> &'static str {
        match self {
            ColorLabel::None => "none",
            ColorLabel::Red => "red",
            ColorLabel::Yellow => "yellow",
            ColorLabel::Green => "green",
            ColorLabel::Blue => "blue",
            ColorLabel::Purple => "purple",
        }
    }

    pub fn from_db_str(s: &str) -> Self {
        match s {
            "red" => ColorLabel::Red,
            "yellow" => ColorLabel::Yellow,
            "green" => ColorLabel::Green,
            "blue" => ColorLabel::Blue,
            "purple" => ColorLabel::Purple,
            _ => ColorLabel::None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum FlagFilter {
    All,
    None,
    Pick,
    Reject,
}

impl FlagFilter {
    pub fn as_flag(&self) -> Option<Flag> {
        match self {
            FlagFilter::All => None,
            FlagFilter::None => Some(Flag::None),
            FlagFilter::Pick => Some(Flag::Pick),
            FlagFilter::Reject => Some(Flag::Reject),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ColorLabelFilter {
    All,
    None,
    Red,
    Yellow,
    Green,
    Blue,
    Purple,
}

impl ColorLabelFilter {
    pub fn as_color_label(&self) -> Option<ColorLabel> {
        match self {
            ColorLabelFilter::All => None,
            ColorLabelFilter::None => Some(ColorLabel::None),
            ColorLabelFilter::Red => Some(ColorLabel::Red),
            ColorLabelFilter::Yellow => Some(ColorLabel::Yellow),
            ColorLabelFilter::Green => Some(ColorLabel::Green),
            ColorLabelFilter::Blue => Some(ColorLabel::Blue),
            ColorLabelFilter::Purple => Some(ColorLabel::Purple),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ExifData {
    pub camera_make: Option<String>,
    pub camera_model: Option<String>,
    pub lens: Option<String>,
    pub iso: Option<u32>,
    pub shutter_speed: Option<String>,
    pub aperture: Option<f64>,
    pub focal_length: Option<f64>,
    #[serde(default)]
    pub as_shot_kelvin: Option<u32>,
}

pub(crate) fn default_one() -> f64 {
    1.0
}

pub(crate) fn default_fifty() -> f64 {
    50.0
}

pub(crate) fn default_halation_threshold() -> f64 {
    82.0
}

pub(crate) fn default_sr_denoise() -> f64 {
    25.0
}

pub(crate) fn default_sr_sharpen() -> f64 {
    55.0
}

pub(crate) fn default_color_hue() -> f64 {
    210.0
}

pub(crate) fn default_color_sat_min() -> f64 {
    0.15
}

pub(crate) fn default_color_range() -> f64 {
    30.0
}

pub(crate) fn default_color_feather() -> f64 {
    40.0
}

pub(crate) fn default_naming_template() -> String {
    "{original}_edited".to_string()
}

pub(crate) fn clamp_finite(value: f64, min: f64, max: f64) -> f64 {
    clamp_finite_or(value, min, max, 0.0)
}

pub(crate) fn clamp_finite_or(value: f64, min: f64, max: f64, fallback: f64) -> f64 {
    if !value.is_finite() {
        fallback
    } else {
        value.clamp(min, max)
    }
}

pub(crate) fn normalize_rotation(rot: i32) -> i32 {
    let norm = rot.rem_euclid(360);
    (((norm + 45) / 90) * 90) % 360
}

pub const MAX_CURVE_POINTS: usize = 16;
pub const MAX_SPOTS: usize = 64;

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CurvePoint {
    pub x: f32,
    pub y: f32,
}

pub fn default_identity_curve() -> Vec<CurvePoint> {
    vec![CurvePoint { x: 0.0, y: 0.0 }, CurvePoint { x: 1.0, y: 1.0 }]
}

pub fn sanitize_curve_points(pts: &[CurvePoint]) -> Vec<CurvePoint> {
    if pts.len() < 2 {
        return default_identity_curve();
    }
    let mut cleaned: Vec<CurvePoint> = pts
        .iter()
        .map(|p| CurvePoint {
            x: if p.x.is_finite() {
                p.x.clamp(0.0, 1.0)
            } else {
                0.0
            },
            y: if p.y.is_finite() {
                p.y.clamp(0.0, 1.0)
            } else {
                0.0
            },
        })
        .collect();
    cleaned.sort_by(|a, b| a.x.total_cmp(&b.x));

    let mut merged: Vec<CurvePoint> = Vec::with_capacity(cleaned.len());
    for p in cleaned {
        if let Some(last) = merged.last_mut() {
            if (p.x - last.x) < 0.005 {
                if p.x >= 0.999 && last.x > 0.005 {
                    *last = p;
                }
                continue;
            }
        }
        merged.push(p);
    }

    if merged.len() > MAX_CURVE_POINTS {
        let last = *merged.last().unwrap();
        merged.truncate(MAX_CURVE_POINTS - 1);
        merged.push(last);
    }

    if merged.len() < 2 {
        return default_identity_curve();
    }
    merged
}

pub fn is_identity_curve(pts: &[CurvePoint]) -> bool {
    if pts.len() < 2 {
        return true;
    }
    pts.len() == 2
        && pts[0].x.is_finite()
        && pts[0].y.is_finite()
        && pts[1].x.is_finite()
        && pts[1].y.is_finite()
        && pts[0].x <= 0.001
        && pts[0].y <= 0.001
        && pts[1].x >= 0.999
        && pts[1].y >= 0.999
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum SpotMode {
    #[default]
    Heal,
    Clone,
    Remove,
    Redeye,
    Peteye,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SpotRemoval {
    pub id: String,
    pub mode: SpotMode,
    pub target_x: f64,
    pub target_y: f64,
    pub source_x: f64,
    pub source_y: f64,
    pub radius: f64,
    pub feather: f64,
    pub opacity: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub points: Option<Vec<[f64; 2]>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seed: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub eye_darken: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub eye_catchlight: Option<bool>,
}

impl Default for SpotRemoval {
    fn default() -> Self {
        Self {
            id: String::new(),
            mode: SpotMode::Heal,
            target_x: 0.5,
            target_y: 0.5,
            source_x: 0.57,
            source_y: 0.47,
            radius: 0.028,
            feather: 50.0,
            opacity: 100.0,
            points: None,
            seed: None,
            eye_darken: None,
            eye_catchlight: None,
        }
    }
}

impl SpotRemoval {
    pub fn clamped(&self) -> Self {
        let points = self.points.as_ref().map(|pts| {
            pts.iter()
                .take(64)
                .map(|p| {
                    [
                        clamp_finite_or(p[0], 0.0, 1.0, 0.5),
                        clamp_finite_or(p[1], 0.0, 1.0, 0.5),
                    ]
                })
                .collect()
        });
        Self {
            id: self.id.clone(),
            mode: self.mode,
            target_x: clamp_finite_or(self.target_x, 0.0, 1.0, 0.5),
            target_y: clamp_finite_or(self.target_y, 0.0, 1.0, 0.5),
            source_x: clamp_finite_or(self.source_x, 0.0, 1.0, 0.57),
            source_y: clamp_finite_or(self.source_y, 0.0, 1.0, 0.47),
            radius: clamp_finite_or(self.radius, 0.005, 0.15, 0.028),
            feather: clamp_finite_or(self.feather, 0.0, 100.0, 50.0),
            opacity: clamp_finite_or(self.opacity, 1.0, 100.0, 100.0),
            points,
            seed: self.seed,
            eye_darken: self
                .eye_darken
                .map(|v| clamp_finite_or(v, 0.0, 100.0, 55.0)),
            eye_catchlight: self.eye_catchlight,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Lut3dSettings {
    pub id: Option<String>,
    pub name: Option<String>,
    pub intensity: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cube_data: Option<Vec<f32>>,
}

impl Default for Lut3dSettings {
    fn default() -> Self {
        Self {
            id: None,
            name: None,
            intensity: 100.0,
            size: None,
            cube_data: None,
        }
    }
}

impl Lut3dSettings {
    pub fn clamped(&self) -> Self {
        let id = self
            .id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let name = self
            .name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let valid_size = self.size.filter(|&s| s == 17 || s == 33);
        let cube_data = match (valid_size, self.cube_data.as_ref()) {
            (Some(s), Some(data)) if data.len() == s * s * s * 3 => Some(
                data.iter()
                    .map(|&v| {
                        if v.is_finite() {
                            v.clamp(0.0, 1.0)
                        } else {
                            0.0
                        }
                    })
                    .collect(),
            ),
            _ => None,
        };
        Self {
            id,
            name,
            intensity: clamp_finite_or(self.intensity, 0.0, 100.0, 100.0),
            size: cube_data.as_ref().and(valid_size),
            cube_data,
        }
    }

    pub fn is_active(&self) -> bool {
        self.id
            .as_deref()
            .map(str::trim)
            .is_some_and(|s| !s.is_empty())
            && self.intensity.is_finite()
            && self.intensity > 0.0
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct IptcMetadata {
    pub title: Option<String>,
    pub caption: Option<String>,
    pub creator: Option<String>,
    pub copyright: Option<String>,
}

impl IptcMetadata {
    pub fn sanitized(&self) -> Self {
        let clean = |opt: &Option<String>| {
            opt.as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        };
        Self {
            title: clean(&self.title),
            caption: clean(&self.caption),
            creator: clean(&self.creator),
            copyright: clean(&self.copyright),
        }
    }

    pub fn is_empty(&self) -> bool {
        self.title.is_none()
            && self.caption.is_none()
            && self.creator.is_none()
            && self.copyright.is_none()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum ExportBorderStyle {
    #[default]
    None,
    GalleryWhite,
    DarkroomBlack,
    WarmRag,
    ExifMat,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ExportBorderOptions {
    pub style: ExportBorderStyle,
    pub width_pct: f64,
}

impl Default for ExportBorderOptions {
    fn default() -> Self {
        Self {
            style: ExportBorderStyle::None,
            width_pct: 5.0,
        }
    }
}

impl ExportBorderOptions {
    pub fn clamped(&self) -> Self {
        Self {
            style: self.style,
            width_pct: clamp_finite_or(self.width_pct, 1.0, 15.0, 5.0),
        }
    }

    pub fn is_active(&self) -> bool {
        self.style != ExportBorderStyle::None
    }
}
