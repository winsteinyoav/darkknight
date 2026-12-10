use serde::{Deserialize, Serialize};

pub use super::Lut3dSettings;
use super::{is_identity_curve, CurvePoint, MaskLayer, SpotRemoval, MAX_MASK_LAYERS};

#[path = "edits_defaults.rs"]
mod defaults;

pub use defaults::{default_grain_size, default_legacy_process_version_v1};

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct HslBandValues {
    pub h: f64,
    pub s: f64,
    pub l: f64,
}

pub type HslChannel = HslBandValues;

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct HslAdjustments {
    pub red: HslBandValues,
    pub orange: HslBandValues,
    pub yellow: HslBandValues,
    pub green: HslBandValues,
    pub aqua: HslBandValues,
    pub blue: HslBandValues,
    pub purple: HslBandValues,
    pub magenta: HslBandValues,
}

pub type HslSettings = HslAdjustments;

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct BwMixAdjustments {
    pub red: f64,
    pub orange: f64,
    pub yellow: f64,
    pub green: f64,
    pub aqua: f64,
    pub blue: f64,
    pub purple: f64,
    pub magenta: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum CameraProfile {
    #[default]
    Standard,
    Portrait,
    Landscape,
    Neutral,
    Monochrome,
}

impl CameraProfile {
    pub fn as_str(&self) -> &'static str {
        match self {
            CameraProfile::Standard => "standard",
            CameraProfile::Portrait => "portrait",
            CameraProfile::Landscape => "landscape",
            CameraProfile::Neutral => "neutral",
            CameraProfile::Monochrome => "monochrome",
        }
    }

    pub fn as_xmp_name(&self) -> &'static str {
        match self {
            CameraProfile::Standard => "Camera Standard",
            CameraProfile::Portrait => "Camera Portrait",
            CameraProfile::Landscape => "Camera Landscape",
            CameraProfile::Neutral => "Camera Neutral",
            CameraProfile::Monochrome => "Camera Monochrome",
        }
    }

    pub fn from_xmp_str(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "standard" | "camera standard" | "adobe standard" => Some(CameraProfile::Standard),
            "portrait" | "camera portrait" => Some(CameraProfile::Portrait),
            "landscape" | "camera landscape" => Some(CameraProfile::Landscape),
            "neutral" | "camera neutral" => Some(CameraProfile::Neutral),
            "monochrome" | "camera monochrome" | "adobe monochrome" => {
                Some(CameraProfile::Monochrome)
            }
            _ => None,
        }
    }

    pub fn is_standard(&self) -> bool {
        matches!(self, CameraProfile::Standard)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct EditSettings {
    // --- Sprint 1 Basic (unchanged) ---
    pub temperature: f64,
    pub tint: f64,
    pub exposure: f64,
    pub contrast: f64,
    pub highlights: f64,
    pub shadows: f64,
    pub whites: f64,
    pub blacks: f64,
    pub vibrance: f64,
    pub saturation: f64,

    // --- Sprint 3 Crop & Geometry ---
    pub crop_x: f64,
    pub crop_y: f64,
    pub crop_w: f64,
    pub crop_h: f64,
    pub straighten: f64,
    pub rotation: i32,
    pub flip_h: bool,
    pub flip_v: bool,

    // --- Sprint 3 Presence & Effects ---
    pub clarity: f64,
    pub dehaze: f64,
    pub vignette: f64,

    // --- Sprint 3 Parametric Tone Curve ---
    pub curve_highlights: f64,
    pub curve_lights: f64,
    pub curve_darks: f64,
    pub curve_shadows: f64,

    // --- Sprint 3 8-Channel HSL / Color Mixer ---
    pub hsl: HslAdjustments,

    // --- Sprint 4 Color Grading (Split Toning) & Detail/Grain ---
    pub split_highlight_hue: f64,
    pub split_highlight_sat: f64,
    pub split_shadow_hue: f64,
    pub split_shadow_sat: f64,
    pub split_balance: f64,
    pub sharpness: f64,
    pub grain_amount: f64,
    #[serde(default = "default_grain_size")]
    pub grain_size: f64,

    // --- Sprint 5 Local Adjustments & Selective Masking ---
    pub masks: Vec<MaskLayer>,

    // --- Sprint 6 & v0.30 / v0.84 Optical Lens Corrections ---
    pub lens_distortion: f64,
    pub lens_distortion_k2: f64,
    pub lens_constrain_crop: bool,
    pub lens_chromatic_aberration: f64,
    #[serde(default)]
    pub lens_ca_blue: f64,
    #[serde(default, skip_serializing_if = "defaults::is_inactive_tca_poly")]
    pub lens_tca_red: [f64; 3],
    #[serde(default, skip_serializing_if = "defaults::is_inactive_tca_poly")]
    pub lens_tca_blue: [f64; 3],
    pub lens_defringe: f64,
    #[serde(default)]
    pub lens_defringe_green: f64,
    pub lens_vignette: f64,
    #[serde(default, skip_serializing_if = "defaults::is_inactive_vignette_poly")]
    pub lens_vignette_poly: [f64; 3],

    // --- Sprint 7 Pro Darkroom Mastery ---
    pub point_curve_rgb: Vec<CurvePoint>,
    pub point_curve_red: Vec<CurvePoint>,
    pub point_curve_green: Vec<CurvePoint>,
    pub point_curve_blue: Vec<CurvePoint>,
    pub spots: Vec<SpotRemoval>,
    pub cal_shadow_tint: f64,
    pub cal_red_hue: f64,
    pub cal_red_sat: f64,
    pub cal_green_hue: f64,
    pub cal_green_sat: f64,
    pub cal_blue_hue: f64,
    pub cal_blue_sat: f64,

    // --- Sprint 8 Edge-Preserving Noise Reduction ---
    pub nr_luminance: f64,
    pub nr_color: f64,

    // --- Sprint 9 Camera Color Profile ---
    pub camera_profile: CameraProfile,

    // --- Sprint 10 Multi-Scale Night Denoise ---
    pub nr_detail: f64,
    pub nr_smoothness: f64,
    pub nr_night_mode: bool,

    // --- Deepening Sprint D2 Process Version (1 = Legacy Sprint 1-10, 2 = Extended HDR & C1 Filmic) ---
    #[serde(default = "default_legacy_process_version_v1")]
    pub process_version: u8,

    // --- Deepening Sprint D9 Optical Perspective / Upright Keystone (-100.0..=100.0) ---
    pub perspective_vertical: f64,
    pub perspective_horizontal: f64,

    // --- Deepening Sprint D10 True 3-Way Color Grading ---
    pub split_midtone_hue: f64,
    pub split_midtone_sat: f64,
    pub split_shadow_lum: f64,
    pub split_midtone_lum: f64,
    pub split_highlight_lum: f64,
    pub split_blending: f64,

    // --- Deepening Sprint D11 Band-Pass Micro-Contrast Texture (-100.0..=100.0) ---
    pub texture: f64,

    // --- Deepening Sprint D13 8-Channel B&W Luminance Mixer (ARCH-054) ---
    pub bw_enabled: bool,
    pub bw_mix: BwMixAdjustments,

    // --- Deepening Sprint D16 True 3D LUT (ARCH-066) ---
    pub lut3d: Lut3dSettings,

    // --- Deepening Sprint D18 Physical Film Halation (ARCH-074) ---
    pub halation_amount: f64,
    pub halation_threshold: f64,
    pub halation_spread: f64,
}

impl EditSettings {
    pub fn has_basic_edits(&self) -> bool {
        self.temperature != 0.0
            || self.tint != 0.0
            || self.exposure != 0.0
            || self.contrast != 0.0
            || self.highlights != 0.0
            || self.shadows != 0.0
            || self.whites != 0.0
            || self.blacks != 0.0
            || self.vibrance != 0.0
            || self.saturation != 0.0
    }

    pub fn has_perspective_edits(&self) -> bool {
        self.perspective_vertical != 0.0 || self.perspective_horizontal != 0.0
    }

    pub fn has_geometry_edits(&self) -> bool {
        self.crop_x != 0.0
            || self.crop_y != 0.0
            || self.crop_w != 1.0
            || self.crop_h != 1.0
            || self.straighten != 0.0
            || self.rotation != 0
            || self.flip_h
            || self.flip_v
            || self.has_perspective_edits()
    }

    pub fn has_curve_edits(&self) -> bool {
        self.curve_highlights != 0.0
            || self.curve_lights != 0.0
            || self.curve_darks != 0.0
            || self.curve_shadows != 0.0
    }

    pub fn has_hsl_edits(&self) -> bool {
        !self.hsl.is_identity()
    }

    pub fn has_bw_edits(&self) -> bool {
        self.bw_enabled
    }

    pub fn has_effects_edits(&self) -> bool {
        self.texture != 0.0 || self.clarity != 0.0 || self.dehaze != 0.0 || self.vignette != 0.0
    }

    pub fn has_split_toning_edits(&self) -> bool {
        self.split_highlight_sat > 0.0001
            || self.split_shadow_sat > 0.0001
            || self.split_midtone_sat > 0.0001
            || self.split_shadow_lum.abs() > 0.0001
            || self.split_midtone_lum.abs() > 0.0001
            || self.split_highlight_lum.abs() > 0.0001
    }

    pub fn has_color_grading_edits(&self) -> bool {
        self.has_split_toning_edits()
    }

    pub fn has_detail_edits(&self) -> bool {
        self.sharpness != 0.0 || self.grain_amount != 0.0
    }

    pub fn has_mask_edits(&self) -> bool {
        !self.masks.is_empty()
    }

    pub fn has_active_masks(&self) -> bool {
        self.masks
            .iter()
            .take(MAX_MASK_LAYERS)
            .any(|m| m.enabled && !m.adjustments.is_identity())
    }

    pub fn has_lens_tca_poly(&self) -> bool {
        let active = |p: [f64; 3]| {
            p[0].is_finite()
                && p[1].is_finite()
                && p[2].is_finite()
                && p[0] > 0.5
                && ((p[0] - 1.0).abs() + p[1].abs() + p[2].abs()) > 1e-5
        };
        active(self.lens_tca_red) || active(self.lens_tca_blue)
    }

    pub fn has_lens_vignette_poly(&self) -> bool {
        self.lens_vignette_poly.iter().all(|v| v.is_finite())
            && (self.lens_vignette_poly[0].abs()
                + self.lens_vignette_poly[1].abs()
                + self.lens_vignette_poly[2].abs())
                > 1e-5
    }

    pub fn has_lens_edits(&self) -> bool {
        self.lens_distortion != 0.0
            || self.lens_distortion_k2 != 0.0
            || self.lens_chromatic_aberration != 0.0
            || self.lens_ca_blue != 0.0
            || self.has_lens_tca_poly()
            || self.lens_defringe != 0.0
            || self.lens_defringe_green != 0.0
            || self.lens_vignette != 0.0
            || self.has_lens_vignette_poly()
    }

    pub fn has_point_curve_edits(&self) -> bool {
        !is_identity_curve(&self.point_curve_rgb)
            || !is_identity_curve(&self.point_curve_red)
            || !is_identity_curve(&self.point_curve_green)
            || !is_identity_curve(&self.point_curve_blue)
    }

    pub fn has_spot_edits(&self) -> bool {
        !self.spots.is_empty()
    }

    pub fn has_calibration_edits(&self) -> bool {
        self.cal_shadow_tint != 0.0
            || self.cal_red_hue != 0.0
            || self.cal_red_sat != 0.0
            || self.cal_green_hue != 0.0
            || self.cal_green_sat != 0.0
            || self.cal_blue_hue != 0.0
            || self.cal_blue_sat != 0.0
    }

    pub fn has_active_denoise(&self) -> bool {
        self.nr_luminance > 0.0 || self.nr_color > 0.0
    }

    pub fn has_denoise_edits(&self) -> bool {
        self.nr_luminance > 0.0
            || self.nr_color > 0.0
            || self.nr_night_mode
            || (self.nr_detail - 50.0).abs() > f64::EPSILON
            || (self.nr_smoothness - 50.0).abs() > f64::EPSILON
    }

    pub fn has_camera_profile_edit(&self) -> bool {
        self.camera_profile != CameraProfile::Standard
    }

    pub fn has_lut3d_edits(&self) -> bool {
        self.lut3d.is_active()
    }

    pub fn has_halation_edits(&self) -> bool {
        self.halation_amount > 0.0
    }

    pub fn has_edits(&self) -> bool {
        self.has_camera_profile_edit()
            || self.has_basic_edits()
            || self.has_geometry_edits()
            || self.has_curve_edits()
            || self.has_point_curve_edits()
            || self.has_hsl_edits()
            || self.has_bw_edits()
            || self.has_effects_edits()
            || self.has_split_toning_edits()
            || self.has_lut3d_edits()
            || self.has_halation_edits()
            || self.has_detail_edits()
            || self.has_denoise_edits()
            || self.has_mask_edits()
            || self.has_lens_edits()
            || self.has_spot_edits()
            || self.has_calibration_edits()
    }

    pub fn is_identity(&self) -> bool {
        !self.has_edits()
    }
}
