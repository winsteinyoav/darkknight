use serde::{Deserialize, Serialize};

use super::{
    clamp_finite, clamp_finite_or, default_color_feather, default_color_hue, default_color_range,
    default_color_sat_min,
};

pub const MAX_MASK_LAYERS: usize = 8;
pub const MAX_BRUSH_STROKES: usize = 32;
pub const MAX_SUB_MASKS: usize = 8;
pub const MAX_ALPHA_MAP_DIM: u32 = 512;

fn default_hundred() -> f64 {
    100.0
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MaskAlphaMap {
    pub width: u32,
    pub height: u32,
    pub data: String,
}

impl MaskAlphaMap {
    pub fn clamped(&self) -> Option<Self> {
        let trimmed = self.data.trim();
        if self.width < 2
            || self.height < 2
            || self.width > MAX_ALPHA_MAP_DIM
            || self.height > MAX_ALPHA_MAP_DIM
            || trimmed.is_empty()
        {
            return None;
        }
        Some(Self {
            width: self.width,
            height: self.height,
            data: trimmed.to_string(),
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct BrushStrokeSegment {
    pub x0: f64,
    pub y0: f64,
    pub x1: f64,
    pub y1: f64,
    pub radius: f64,
    pub feather: f64,
    pub flow: f64,
    #[serde(default)]
    pub erase: bool,
}

impl Default for BrushStrokeSegment {
    fn default() -> Self {
        Self {
            x0: 0.5,
            y0: 0.5,
            x1: 0.5,
            y1: 0.5,
            radius: 0.04,
            feather: 50.0,
            flow: 100.0,
            erase: false,
        }
    }
}

impl BrushStrokeSegment {
    pub fn clamped(&self) -> Self {
        Self {
            x0: clamp_finite_or(self.x0, 0.0, 1.0, 0.5),
            y0: clamp_finite_or(self.y0, 0.0, 1.0, 0.5),
            x1: clamp_finite_or(self.x1, 0.0, 1.0, 0.5),
            y1: clamp_finite_or(self.y1, 0.0, 1.0, 0.5),
            radius: clamp_finite_or(self.radius, 0.005, 0.25, 0.04),
            feather: clamp_finite_or(self.feather, 0.0, 100.0, 50.0),
            flow: clamp_finite_or(self.flow, 1.0, 100.0, 100.0),
            erase: self.erase,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum MaskType {
    #[default]
    Linear,
    Radial,
    Luminance,
    ColorRange,
    Brush,
    AlphaMap,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum MaskIntersectMode {
    #[default]
    None,
    Luminance,
    ColorRange,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MaskIntersectConfig {
    pub mode: MaskIntersectMode,
    pub luma_min: f64,
    pub luma_max: f64,
    pub color_hue: f64,
    pub color_range: f64,
    pub color_sat_min: f64,
    pub feather: f64,
}

impl Default for MaskIntersectConfig {
    fn default() -> Self {
        Self {
            mode: MaskIntersectMode::None,
            luma_min: 0.50,
            luma_max: 1.00,
            color_hue: 210.0,
            color_range: 30.0,
            color_sat_min: 0.15,
            feather: 35.0,
        }
    }
}

impl MaskIntersectConfig {
    pub fn clamped(&self) -> Self {
        let luma_min = clamp_finite_or(self.luma_min, 0.0, 1.0, 0.50);
        let luma_max = clamp_finite_or(self.luma_max, luma_min, 1.0, 1.00).max(luma_min);
        let color_hue = if self.color_hue.is_finite() {
            self.color_hue.rem_euclid(360.0)
        } else {
            210.0
        };
        Self {
            mode: self.mode,
            luma_min,
            luma_max,
            color_hue,
            color_range: clamp_finite_or(self.color_range, 5.0, 90.0, 30.0),
            color_sat_min: clamp_finite_or(self.color_sat_min, 0.0, 1.0, 0.15),
            feather: clamp_finite_or(self.feather, 0.0, 100.0, 35.0),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum MaskSubOp {
    #[default]
    Add,
    Subtract,
    Intersect,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum MaskSubType {
    #[default]
    Brush,
    Radial,
    Linear,
    Luminance,
    ColorRange,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MaskSubComponent {
    pub id: String,
    pub op: MaskSubOp,
    #[serde(rename = "type")]
    pub mask_type: MaskSubType,
    #[serde(default = "default_true")]
    pub enabled: bool,
    pub inverted: bool,
    pub feather: f64,

    // Linear Gradient geometry (normalized post-crop UV 0.0..1.0)
    pub start_x: f64,
    pub start_y: f64,
    pub end_x: f64,
    pub end_y: f64,

    // Radial Gradient geometry (normalized post-crop UV)
    pub center_x: f64,
    pub center_y: f64,
    pub radius_x: f64,
    pub radius_y: f64,

    // Luminance Range geometry
    pub luma_min: f64,
    pub luma_max: f64,

    // Color Range geometry
    #[serde(default = "default_color_hue")]
    pub color_hue: f64,
    #[serde(default = "default_color_sat_min")]
    pub color_sat_min: f64,
    #[serde(default = "default_color_range")]
    pub color_range: f64,
    #[serde(default = "default_color_feather")]
    pub color_feather: f64,

    // Freehand Brush geometry
    #[serde(default)]
    pub brush_strokes: Vec<BrushStrokeSegment>,
}

impl Default for MaskSubComponent {
    fn default() -> Self {
        Self {
            id: String::new(),
            op: MaskSubOp::Add,
            mask_type: MaskSubType::Brush,
            enabled: true,
            inverted: false,
            feather: 50.0,
            start_x: 0.50,
            start_y: 0.15,
            end_x: 0.50,
            end_y: 0.65,
            center_x: 0.50,
            center_y: 0.50,
            radius_x: 0.30,
            radius_y: 0.30,
            luma_min: 0.55,
            luma_max: 1.00,
            color_hue: default_color_hue(),
            color_sat_min: default_color_sat_min(),
            color_range: default_color_range(),
            color_feather: default_color_feather(),
            brush_strokes: Vec::new(),
        }
    }
}

impl MaskSubComponent {
    pub fn clamped(&self) -> Self {
        let luma_min = clamp_finite_or(self.luma_min, 0.0, 1.0, 0.55);
        let luma_max = clamp_finite_or(self.luma_max, luma_min, 1.0, 1.00).max(luma_min);
        Self {
            id: self.id.clone(),
            op: self.op,
            mask_type: self.mask_type,
            enabled: self.enabled,
            inverted: self.inverted,
            feather: clamp_finite_or(self.feather, 0.0, 100.0, 50.0),
            start_x: clamp_finite_or(self.start_x, 0.0, 1.0, 0.50),
            start_y: clamp_finite_or(self.start_y, 0.0, 1.0, 0.15),
            end_x: clamp_finite_or(self.end_x, 0.0, 1.0, 0.50),
            end_y: clamp_finite_or(self.end_y, 0.0, 1.0, 0.65),
            center_x: clamp_finite_or(self.center_x, 0.0, 1.0, 0.50),
            center_y: clamp_finite_or(self.center_y, 0.0, 1.0, 0.50),
            radius_x: clamp_finite_or(self.radius_x, 0.02, 1.5, 0.30),
            radius_y: clamp_finite_or(self.radius_y, 0.02, 1.5, 0.30),
            luma_min,
            luma_max,
            color_hue: clamp_finite_or(self.color_hue, 0.0, 360.0, 210.0),
            color_sat_min: clamp_finite_or(self.color_sat_min, 0.0, 1.0, 0.15),
            color_range: clamp_finite_or(self.color_range, 5.0, 90.0, 30.0),
            color_feather: clamp_finite_or(self.color_feather, 0.0, 100.0, 40.0),
            brush_strokes: self
                .brush_strokes
                .iter()
                .take(MAX_BRUSH_STROKES)
                .map(BrushStrokeSegment::clamped)
                .collect(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct MaskAdjustments {
    pub exposure: f64,
    pub contrast: f64,
    pub highlights: f64,
    pub shadows: f64,
    pub temperature: f64,
    pub tint: f64,
    pub saturation: f64,
    pub clarity: f64,
    pub sharpness: f64,
    #[serde(default)]
    pub whites: f64,
    #[serde(default)]
    pub blacks: f64,
    #[serde(default)]
    pub texture: f64,
    #[serde(default)]
    pub dehaze: f64,
    #[serde(default)]
    pub vibrance: f64,
    #[serde(default)]
    pub denoise: f64,
    #[serde(default)]
    pub hue_shift: f64,
}

impl MaskAdjustments {
    pub fn clamped(&self) -> Self {
        Self {
            exposure: clamp_finite(self.exposure, -4.0, 4.0),
            contrast: clamp_finite(self.contrast, -100.0, 100.0),
            highlights: clamp_finite(self.highlights, -100.0, 100.0),
            shadows: clamp_finite(self.shadows, -100.0, 100.0),
            temperature: clamp_finite(self.temperature, -100.0, 100.0),
            tint: clamp_finite(self.tint, -100.0, 100.0),
            saturation: clamp_finite(self.saturation, -100.0, 100.0),
            clarity: clamp_finite(self.clarity, -100.0, 100.0),
            sharpness: clamp_finite(self.sharpness, 0.0, 100.0),
            whites: clamp_finite(self.whites, -100.0, 100.0),
            blacks: clamp_finite(self.blacks, -100.0, 100.0),
            texture: clamp_finite(self.texture, -100.0, 100.0),
            dehaze: clamp_finite(self.dehaze, -100.0, 100.0),
            vibrance: clamp_finite(self.vibrance, -100.0, 100.0),
            denoise: clamp_finite(self.denoise, 0.0, 100.0),
            hue_shift: clamp_finite(self.hue_shift, -180.0, 180.0),
        }
    }

    pub fn is_identity(&self) -> bool {
        self.exposure == 0.0
            && self.contrast == 0.0
            && self.highlights == 0.0
            && self.shadows == 0.0
            && self.temperature == 0.0
            && self.tint == 0.0
            && self.saturation == 0.0
            && self.clarity == 0.0
            && self.sharpness == 0.0
            && self.whites == 0.0
            && self.blacks == 0.0
            && self.texture == 0.0
            && self.dehaze == 0.0
            && self.vibrance == 0.0
            && self.denoise == 0.0
            && self.hue_shift == 0.0
    }

    pub fn has_spatial_edits(&self) -> bool {
        self.clarity != 0.0
            || self.sharpness > 0.0
            || self.texture != 0.0
            || self.denoise > 0.0
            || self.dehaze != 0.0
    }
}

pub type LocalMask = MaskLayer;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MaskLayer {
    pub id: String,
    pub name: String,
    #[serde(rename = "type")]
    pub mask_type: MaskType,
    pub enabled: bool,
    pub inverted: bool,
    pub feather: f64,

    // Linear Gradient geometry (normalized post-crop UV 0.0..1.0)
    pub start_x: f64,
    pub start_y: f64,
    pub end_x: f64,
    pub end_y: f64,

    // Radial Gradient geometry (normalized post-crop UV)
    pub center_x: f64,
    pub center_y: f64,
    pub radius_x: f64,
    pub radius_y: f64,

    // Luminance Range geometry (normalized Rec.709 luminance 0.0..1.0)
    pub luma_min: f64,
    pub luma_max: f64,

    // Color Range geometry (Sprint D8 / ARCH-036: circular HSV hue + saturation gate)
    #[serde(default = "default_color_hue")]
    pub color_hue: f64,
    #[serde(default = "default_color_sat_min")]
    pub color_sat_min: f64,
    #[serde(default = "default_color_range")]
    pub color_range: f64,
    #[serde(default = "default_color_feather")]
    pub color_feather: f64,

    // Freehand Brush geometry (Sprint D11 / ARCH-047: capsule-SDF strokes, capped at 32)
    #[serde(default)]
    pub brush_strokes: Vec<BrushStrokeSegment>,

    // 2D R8 Soft-Alpha Matte (v0.46.0+: pixel-accurate Auto Sky / Auto Subject mattes)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alpha_map: Option<MaskAlphaMap>,

    // Overall mask strength multiplier (0..100, default 100)
    #[serde(default = "default_hundred")]
    pub density: f64,

    // Soft-edge contract/expand gamma shift (-100..100, default 0)
    #[serde(default)]
    pub refine_edge: f64,

    // Range Intersection (Sprint D13 / ARCH-055: intersect primary mask with Luminance or Color Range)
    #[serde(default)]
    pub intersect: MaskIntersectConfig,

    // Composable Sub-Masks (Sprint 4 / v0.84.0: add | subtract | intersect sub-components)
    #[serde(default)]
    pub sub_masks: Vec<MaskSubComponent>,

    pub adjustments: MaskAdjustments,
}

impl Default for MaskLayer {
    fn default() -> Self {
        Self {
            id: String::new(),
            name: "Mask".to_string(),
            mask_type: MaskType::Linear,
            enabled: true,
            inverted: false,
            feather: 50.0,
            start_x: 0.50,
            start_y: 0.15,
            end_x: 0.50,
            end_y: 0.65,
            center_x: 0.50,
            center_y: 0.50,
            radius_x: 0.30,
            radius_y: 0.30,
            luma_min: 0.55,
            luma_max: 1.00,
            color_hue: default_color_hue(),
            color_sat_min: default_color_sat_min(),
            color_range: default_color_range(),
            color_feather: default_color_feather(),
            brush_strokes: Vec::new(),
            alpha_map: None,
            density: 100.0,
            refine_edge: 0.0,
            intersect: MaskIntersectConfig::default(),
            sub_masks: Vec::new(),
            adjustments: MaskAdjustments::default(),
        }
    }
}

impl MaskLayer {
    pub fn clamped(&self) -> Self {
        let luma_min = clamp_finite_or(self.luma_min, 0.0, 1.0, 0.55);
        let luma_max = clamp_finite_or(self.luma_max, luma_min, 1.0, 1.00).max(luma_min);

        Self {
            id: self.id.clone(),
            name: self.name.clone(),
            mask_type: self.mask_type,
            enabled: self.enabled,
            inverted: self.inverted,
            feather: clamp_finite_or(self.feather, 0.0, 100.0, 50.0),
            start_x: clamp_finite_or(self.start_x, 0.0, 1.0, 0.50),
            start_y: clamp_finite_or(self.start_y, 0.0, 1.0, 0.15),
            end_x: clamp_finite_or(self.end_x, 0.0, 1.0, 0.50),
            end_y: clamp_finite_or(self.end_y, 0.0, 1.0, 0.65),
            center_x: clamp_finite_or(self.center_x, 0.0, 1.0, 0.50),
            center_y: clamp_finite_or(self.center_y, 0.0, 1.0, 0.50),
            radius_x: clamp_finite_or(self.radius_x, 0.02, 1.5, 0.30),
            radius_y: clamp_finite_or(self.radius_y, 0.02, 1.5, 0.30),
            luma_min,
            luma_max,
            color_hue: clamp_finite_or(self.color_hue, 0.0, 360.0, 210.0),
            color_sat_min: clamp_finite_or(self.color_sat_min, 0.0, 1.0, 0.15),
            color_range: clamp_finite_or(self.color_range, 5.0, 90.0, 30.0),
            color_feather: clamp_finite_or(self.color_feather, 0.0, 100.0, 40.0),
            brush_strokes: self
                .brush_strokes
                .iter()
                .take(MAX_BRUSH_STROKES)
                .map(BrushStrokeSegment::clamped)
                .collect(),
            alpha_map: self.alpha_map.as_ref().and_then(MaskAlphaMap::clamped),
            density: clamp_finite_or(self.density, 0.0, 100.0, 100.0),
            refine_edge: clamp_finite_or(self.refine_edge, -100.0, 100.0, 0.0),
            intersect: self.intersect.clamped(),
            sub_masks: self
                .sub_masks
                .iter()
                .take(MAX_SUB_MASKS)
                .map(MaskSubComponent::clamped)
                .collect(),
            adjustments: self.adjustments.clamped(),
        }
    }
}
