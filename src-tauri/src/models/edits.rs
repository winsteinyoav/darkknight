use serde::{Deserialize, Serialize};

pub use super::Lut3dSettings;
use super::{
    clamp_finite, clamp_finite_or, default_fifty, default_halation_threshold,
    default_identity_curve, default_one, is_identity_curve, normalize_rotation,
    sanitize_curve_points, CurvePoint, MaskLayer, SpotRemoval, MAX_MASK_LAYERS, MAX_SPOTS,
};

/// Legacy serde default for persisted JSON / SQLite rows / v1 golden vectors that predate
/// Deepening Sprint D2 (`processVersion` field absent → `1`, preserving 100% bit-exact legacy
/// Sprint 1–10 rendering). New edits created via `EditSettings::default()` use `process_version = 2`.
pub fn default_legacy_process_version_v1() -> u8 {
    1
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct HslBandValues {
    #[serde(alias = "hue")]
    pub h: f64,
    #[serde(alias = "saturation")]
    pub s: f64,
    #[serde(alias = "luminance")]
    pub l: f64,
}

impl HslBandValues {
    pub fn clamped(&self) -> Self {
        Self {
            h: clamp_finite(self.h, -100.0, 100.0),
            s: clamp_finite(self.s, -100.0, 100.0),
            l: clamp_finite(self.l, -100.0, 100.0),
        }
    }

    pub fn is_identity(&self) -> bool {
        self.h == 0.0 && self.s == 0.0 && self.l == 0.0
    }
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

impl HslAdjustments {
    pub fn clamped(&self) -> Self {
        Self {
            red: self.red.clamped(),
            orange: self.orange.clamped(),
            yellow: self.yellow.clamped(),
            green: self.green.clamped(),
            aqua: self.aqua.clamped(),
            blue: self.blue.clamped(),
            purple: self.purple.clamped(),
            magenta: self.magenta.clamped(),
        }
    }

    pub fn is_identity(&self) -> bool {
        self.red.is_identity()
            && self.orange.is_identity()
            && self.yellow.is_identity()
            && self.green.is_identity()
            && self.aqua.is_identity()
            && self.blue.is_identity()
            && self.purple.is_identity()
            && self.magenta.is_identity()
    }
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

impl BwMixAdjustments {
    pub fn clamped(&self) -> Self {
        Self {
            red: clamp_finite(self.red, -100.0, 100.0),
            orange: clamp_finite(self.orange, -100.0, 100.0),
            yellow: clamp_finite(self.yellow, -100.0, 100.0),
            green: clamp_finite(self.green, -100.0, 100.0),
            aqua: clamp_finite(self.aqua, -100.0, 100.0),
            blue: clamp_finite(self.blue, -100.0, 100.0),
            purple: clamp_finite(self.purple, -100.0, 100.0),
            magenta: clamp_finite(self.magenta, -100.0, 100.0),
        }
    }

    pub fn is_identity(&self) -> bool {
        self.red == 0.0
            && self.orange == 0.0
            && self.yellow == 0.0
            && self.green == 0.0
            && self.aqua == 0.0
            && self.blue == 0.0
            && self.purple == 0.0
            && self.magenta == 0.0
    }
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
    #[serde(default = "default_one")]
    pub crop_w: f64,
    #[serde(default = "default_one")]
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

    // --- Sprint 5 Local Adjustments & Selective Masking ---
    #[serde(default)]
    pub masks: Vec<MaskLayer>,

    // --- Sprint 6 Optical Lens Corrections ---
    #[serde(default)]
    pub lens_distortion: f64,
    #[serde(default)]
    pub lens_chromatic_aberration: f64,
    #[serde(default)]
    pub lens_defringe: f64,
    #[serde(default)]
    pub lens_vignette: f64,

    // --- Sprint 7 Pro Darkroom Mastery ---
    #[serde(default = "default_identity_curve")]
    pub point_curve_rgb: Vec<CurvePoint>,
    #[serde(default = "default_identity_curve")]
    pub point_curve_red: Vec<CurvePoint>,
    #[serde(default = "default_identity_curve")]
    pub point_curve_green: Vec<CurvePoint>,
    #[serde(default = "default_identity_curve")]
    pub point_curve_blue: Vec<CurvePoint>,
    #[serde(default)]
    pub spots: Vec<SpotRemoval>,
    #[serde(default)]
    pub cal_shadow_tint: f64,
    #[serde(default)]
    pub cal_red_hue: f64,
    #[serde(default)]
    pub cal_red_sat: f64,
    #[serde(default)]
    pub cal_green_hue: f64,
    #[serde(default)]
    pub cal_green_sat: f64,
    #[serde(default)]
    pub cal_blue_hue: f64,
    #[serde(default)]
    pub cal_blue_sat: f64,

    // --- Sprint 8 Edge-Preserving Noise Reduction ---
    #[serde(default)]
    pub nr_luminance: f64,
    #[serde(default)]
    pub nr_color: f64,

    // --- Sprint 9 Camera Color Profile ---
    #[serde(default)]
    pub camera_profile: CameraProfile,

    // --- Sprint 10 Multi-Scale Night Denoise ---
    #[serde(default = "default_fifty")]
    pub nr_detail: f64,
    #[serde(default = "default_fifty")]
    pub nr_smoothness: f64,
    #[serde(default)]
    pub nr_night_mode: bool,

    // --- Deepening Sprint D2 Process Version (1 = Legacy Sprint 1-10, 2 = Extended HDR & C1 Filmic) ---
    #[serde(default = "default_legacy_process_version_v1")]
    pub process_version: u8,

    // --- Deepening Sprint D9 Optical Perspective / Upright Keystone (-100.0..=100.0) ---
    #[serde(default)]
    pub perspective_vertical: f64,
    #[serde(default)]
    pub perspective_horizontal: f64,

    // --- Deepening Sprint D10 True 3-Way Color Grading ---
    #[serde(default)]
    pub split_midtone_hue: f64,
    #[serde(default)]
    pub split_midtone_sat: f64,
    #[serde(default)]
    pub split_shadow_lum: f64,
    #[serde(default)]
    pub split_midtone_lum: f64,
    #[serde(default)]
    pub split_highlight_lum: f64,
    #[serde(default = "default_fifty")]
    pub split_blending: f64,

    // --- Deepening Sprint D11 Band-Pass Micro-Contrast Texture (-100.0..=100.0) ---
    #[serde(default)]
    pub texture: f64,

    // --- Deepening Sprint D13 8-Channel B&W Luminance Mixer (ARCH-054) ---
    #[serde(default)]
    pub bw_enabled: bool,
    #[serde(default)]
    pub bw_mix: BwMixAdjustments,

    // --- Deepening Sprint D16 True 3D LUT (ARCH-066) ---
    #[serde(default)]
    pub lut3d: Lut3dSettings,

    // --- Deepening Sprint D18 Physical Film Halation (ARCH-074) ---
    #[serde(default)]
    pub halation_amount: f64,
    #[serde(default = "default_halation_threshold")]
    pub halation_threshold: f64,
    #[serde(default = "default_fifty")]
    pub halation_spread: f64,
}

impl Default for EditSettings {
    fn default() -> Self {
        Self {
            temperature: 0.0,
            tint: 0.0,
            exposure: 0.0,
            contrast: 0.0,
            highlights: 0.0,
            shadows: 0.0,
            whites: 0.0,
            blacks: 0.0,
            vibrance: 0.0,
            saturation: 0.0,
            crop_x: 0.0,
            crop_y: 0.0,
            crop_w: 1.0,
            crop_h: 1.0,
            straighten: 0.0,
            rotation: 0,
            flip_h: false,
            flip_v: false,
            clarity: 0.0,
            dehaze: 0.0,
            vignette: 0.0,
            curve_highlights: 0.0,
            curve_lights: 0.0,
            curve_darks: 0.0,
            curve_shadows: 0.0,
            hsl: HslAdjustments::default(),
            split_highlight_hue: 0.0,
            split_highlight_sat: 0.0,
            split_shadow_hue: 0.0,
            split_shadow_sat: 0.0,
            split_balance: 0.0,
            sharpness: 0.0,
            grain_amount: 0.0,
            masks: Vec::new(),
            lens_distortion: 0.0,
            lens_chromatic_aberration: 0.0,
            lens_defringe: 0.0,
            lens_vignette: 0.0,
            point_curve_rgb: default_identity_curve(),
            point_curve_red: default_identity_curve(),
            point_curve_green: default_identity_curve(),
            point_curve_blue: default_identity_curve(),
            spots: Vec::new(),
            cal_shadow_tint: 0.0,
            cal_red_hue: 0.0,
            cal_red_sat: 0.0,
            cal_green_hue: 0.0,
            cal_green_sat: 0.0,
            cal_blue_hue: 0.0,
            cal_blue_sat: 0.0,
            nr_luminance: 0.0,
            nr_color: 0.0,
            camera_profile: CameraProfile::Standard,
            nr_detail: 50.0,
            nr_smoothness: 50.0,
            nr_night_mode: false,
            process_version: 2,
            perspective_vertical: 0.0,
            perspective_horizontal: 0.0,
            split_midtone_hue: 0.0,
            split_midtone_sat: 0.0,
            split_shadow_lum: 0.0,
            split_midtone_lum: 0.0,
            split_highlight_lum: 0.0,
            split_blending: 50.0,
            texture: 0.0,
            bw_enabled: false,
            bw_mix: BwMixAdjustments::default(),
            lut3d: Lut3dSettings::default(),
            halation_amount: 0.0,
            halation_threshold: 82.0,
            halation_spread: 50.0,
        }
    }
}

impl EditSettings {
    pub fn clamped(&self) -> Self {
        let crop_w = clamp_finite_or(self.crop_w, 0.05, 1.0, 1.0);
        let crop_h = clamp_finite_or(self.crop_h, 0.05, 1.0, 1.0);
        let crop_x = clamp_finite_or(self.crop_x, 0.0, (1.0 - crop_w).max(0.0), 0.0);
        let crop_y = clamp_finite_or(self.crop_y, 0.0, (1.0 - crop_h).max(0.0), 0.0);

        Self {
            temperature: clamp_finite(self.temperature, -100.0, 100.0),
            tint: clamp_finite(self.tint, -100.0, 100.0),
            exposure: clamp_finite(self.exposure, -5.0, 5.0),
            contrast: clamp_finite(self.contrast, -100.0, 100.0),
            highlights: clamp_finite(self.highlights, -100.0, 100.0),
            shadows: clamp_finite(self.shadows, -100.0, 100.0),
            whites: clamp_finite(self.whites, -100.0, 100.0),
            blacks: clamp_finite(self.blacks, -100.0, 100.0),
            vibrance: clamp_finite(self.vibrance, -100.0, 100.0),
            saturation: clamp_finite(self.saturation, -100.0, 100.0),
            crop_x,
            crop_y,
            crop_w,
            crop_h,
            straighten: clamp_finite(self.straighten, -45.0, 45.0),
            rotation: normalize_rotation(self.rotation),
            flip_h: self.flip_h,
            flip_v: self.flip_v,
            clarity: clamp_finite(self.clarity, -100.0, 100.0),
            dehaze: clamp_finite(self.dehaze, -100.0, 100.0),
            vignette: clamp_finite(self.vignette, -100.0, 100.0),
            curve_highlights: clamp_finite(self.curve_highlights, -100.0, 100.0),
            curve_lights: clamp_finite(self.curve_lights, -100.0, 100.0),
            curve_darks: clamp_finite(self.curve_darks, -100.0, 100.0),
            curve_shadows: clamp_finite(self.curve_shadows, -100.0, 100.0),
            hsl: self.hsl.clamped(),
            split_highlight_hue: clamp_finite(self.split_highlight_hue, 0.0, 360.0),
            split_highlight_sat: clamp_finite(self.split_highlight_sat, 0.0, 100.0),
            split_shadow_hue: clamp_finite(self.split_shadow_hue, 0.0, 360.0),
            split_shadow_sat: clamp_finite(self.split_shadow_sat, 0.0, 100.0),
            split_balance: clamp_finite(self.split_balance, -100.0, 100.0),
            sharpness: clamp_finite(self.sharpness, 0.0, 100.0),
            grain_amount: clamp_finite(self.grain_amount, 0.0, 100.0),
            masks: self
                .masks
                .iter()
                .take(MAX_MASK_LAYERS)
                .map(MaskLayer::clamped)
                .collect(),
            lens_distortion: clamp_finite(self.lens_distortion, -100.0, 100.0),
            lens_chromatic_aberration: clamp_finite(self.lens_chromatic_aberration, -100.0, 100.0),
            lens_defringe: clamp_finite(self.lens_defringe, 0.0, 100.0),
            lens_vignette: clamp_finite(self.lens_vignette, -100.0, 100.0),
            point_curve_rgb: sanitize_curve_points(&self.point_curve_rgb),
            point_curve_red: sanitize_curve_points(&self.point_curve_red),
            point_curve_green: sanitize_curve_points(&self.point_curve_green),
            point_curve_blue: sanitize_curve_points(&self.point_curve_blue),
            spots: self
                .spots
                .iter()
                .take(MAX_SPOTS)
                .map(SpotRemoval::clamped)
                .collect(),
            cal_shadow_tint: clamp_finite(self.cal_shadow_tint, -100.0, 100.0),
            cal_red_hue: clamp_finite(self.cal_red_hue, -100.0, 100.0),
            cal_red_sat: clamp_finite(self.cal_red_sat, -100.0, 100.0),
            cal_green_hue: clamp_finite(self.cal_green_hue, -100.0, 100.0),
            cal_green_sat: clamp_finite(self.cal_green_sat, -100.0, 100.0),
            cal_blue_hue: clamp_finite(self.cal_blue_hue, -100.0, 100.0),
            cal_blue_sat: clamp_finite(self.cal_blue_sat, -100.0, 100.0),
            nr_luminance: clamp_finite(self.nr_luminance, 0.0, 100.0),
            nr_color: clamp_finite(self.nr_color, 0.0, 100.0),
            camera_profile: self.camera_profile,
            nr_detail: clamp_finite_or(self.nr_detail, 0.0, 100.0, 50.0),
            nr_smoothness: clamp_finite_or(self.nr_smoothness, 0.0, 100.0, 50.0),
            nr_night_mode: self.nr_night_mode,
            process_version: if self.process_version == 1 { 1 } else { 2 },
            perspective_vertical: clamp_finite(self.perspective_vertical, -100.0, 100.0),
            perspective_horizontal: clamp_finite(self.perspective_horizontal, -100.0, 100.0),
            split_midtone_hue: clamp_finite(self.split_midtone_hue, 0.0, 360.0),
            split_midtone_sat: clamp_finite(self.split_midtone_sat, 0.0, 100.0),
            split_shadow_lum: clamp_finite(self.split_shadow_lum, -100.0, 100.0),
            split_midtone_lum: clamp_finite(self.split_midtone_lum, -100.0, 100.0),
            split_highlight_lum: clamp_finite(self.split_highlight_lum, -100.0, 100.0),
            split_blending: clamp_finite_or(self.split_blending, 0.0, 100.0, 50.0),
            texture: clamp_finite(self.texture, -100.0, 100.0),
            bw_enabled: self.bw_enabled,
            bw_mix: self.bw_mix.clamped(),
            lut3d: self.lut3d.clamped(),
            halation_amount: clamp_finite(self.halation_amount, 0.0, 100.0),
            halation_threshold: clamp_finite_or(self.halation_threshold, 50.0, 98.0, 82.0),
            halation_spread: clamp_finite_or(self.halation_spread, 10.0, 100.0, 50.0),
        }
    }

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

    pub fn has_lens_edits(&self) -> bool {
        self.lens_distortion != 0.0
            || self.lens_chromatic_aberration != 0.0
            || self.lens_defringe != 0.0
            || self.lens_vignette != 0.0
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
