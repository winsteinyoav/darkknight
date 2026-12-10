//! Serde default helpers, [`Default`] construction, and clamping/identity methods
//! for [`EditSettings`] and its color-mixer sub-structures.

use super::{
    BwMixAdjustments, CameraProfile, EditSettings, HslAdjustments, HslBandValues, Lut3dSettings,
};
use crate::models::{
    clamp_finite, clamp_finite_or, default_identity_curve, normalize_rotation,
    sanitize_curve_points, MaskLayer, SpotRemoval, MAX_MASK_LAYERS, MAX_SPOTS,
};

/// Legacy serde default for persisted JSON / SQLite rows / v1 golden vectors that predate
/// Deepening Sprint D2 (`processVersion` field absent → `1`, preserving 100% bit-exact legacy
/// Sprint 1–10 rendering). New edits created via `EditSettings::default()` use `process_version = 2`.
pub fn default_legacy_process_version_v1() -> u8 {
    1
}

/// Default film grain size (`0.0..=100.0`, default `25.0`) matching WebGL2/TS `grainSize`.
pub fn default_grain_size() -> f64 {
    25.0
}

/// Returns `true` when a 3-term Lensfun lateral TCA polynomial `[v, c, b]` is inactive
/// (default `[0.0, 0.0, 0.0]` sentinel, non-finite, or identity `[1.0, 0.0, 0.0]`).
/// Used both by serde `skip_serializing_if` (so inactive sentinels are omitted from JSON/SQLite)
/// and by `clamp_tca_poly`.
#[inline]
pub fn is_inactive_tca_poly(poly: &[f64; 3]) -> bool {
    !poly[0].is_finite()
        || !poly[1].is_finite()
        || !poly[2].is_finite()
        || poly[0] <= 0.5
        || ((poly[0] - 1.0).abs() + poly[1].abs() + poly[2].abs()) <= 1e-5
}

/// Returns `true` when a 3-term Lensfun vignette polynomial `[k1, k2, k3]` is inactive (`[0, 0, 0]`).
#[inline]
pub fn is_inactive_vignette_poly(poly: &[f64; 3]) -> bool {
    !poly[0].is_finite()
        || !poly[1].is_finite()
        || !poly[2].is_finite()
        || (poly[0].abs() + poly[1].abs() + poly[2].abs()) <= 1e-5
}

#[inline]
fn clamp_tca_poly(poly: [f64; 3]) -> [f64; 3] {
    if !is_inactive_tca_poly(&poly) {
        [
            clamp_finite_or(poly[0], 0.95, 1.05, 1.0),
            clamp_finite(poly[1], -0.05, 0.05),
            clamp_finite(poly[2], -0.05, 0.05),
        ]
    } else {
        [0.0, 0.0, 0.0]
    }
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
        *self == Self::default()
    }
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
        *self == Self::default()
    }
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
        *self == Self::default()
    }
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
            grain_size: default_grain_size(),
            masks: Vec::new(),
            lens_distortion: 0.0,
            lens_distortion_k2: 0.0,
            lens_constrain_crop: true,
            lens_chromatic_aberration: 0.0,
            lens_ca_blue: 0.0,
            lens_tca_red: [0.0, 0.0, 0.0],
            lens_tca_blue: [0.0, 0.0, 0.0],
            lens_defringe: 0.0,
            lens_defringe_green: 0.0,
            lens_vignette: 0.0,
            lens_vignette_poly: [0.0, 0.0, 0.0],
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
            grain_size: clamp_finite_or(self.grain_size, 0.0, 100.0, default_grain_size()),
            masks: self
                .masks
                .iter()
                .take(MAX_MASK_LAYERS)
                .map(MaskLayer::clamped)
                .collect(),
            lens_distortion: clamp_finite(self.lens_distortion, -100.0, 100.0),
            lens_distortion_k2: clamp_finite(self.lens_distortion_k2, -100.0, 100.0),
            lens_constrain_crop: self.lens_constrain_crop,
            lens_chromatic_aberration: clamp_finite(self.lens_chromatic_aberration, -100.0, 100.0),
            lens_ca_blue: clamp_finite(self.lens_ca_blue, -100.0, 100.0),
            lens_tca_red: clamp_tca_poly(self.lens_tca_red),
            lens_tca_blue: clamp_tca_poly(self.lens_tca_blue),
            lens_defringe: clamp_finite(self.lens_defringe, 0.0, 100.0),
            lens_defringe_green: clamp_finite(self.lens_defringe_green, 0.0, 100.0),
            lens_vignette: clamp_finite(self.lens_vignette, -100.0, 100.0),
            lens_vignette_poly: [
                clamp_finite(self.lens_vignette_poly[0], -2.0, 2.0),
                clamp_finite(self.lens_vignette_poly[1], -2.0, 2.0),
                clamp_finite(self.lens_vignette_poly[2], -2.0, 2.0),
            ],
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
            process_version: match self.process_version {
                1 => 1,
                3 => 3,
                _ => 2,
            },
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
}
