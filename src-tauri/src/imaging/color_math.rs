pub use crate::imaging::bw_mix::apply_bw_mix;
use crate::imaging::mastery::{
    apply_camera_calibration, build_point_curve_luts, CalibrationPrecomp, PointCurveLuts,
};
pub(crate) use crate::imaging::split_toning::SplitTonePrecomp;
pub use crate::imaging::split_toning::{
    apply_color_grading_3way, apply_hsl_adjustments, apply_split_toning, hsl_to_rgb, rgb_to_hsl,
};
use crate::models::{CameraProfile, EditSettings};

pub(crate) const CURVE_LUT_LEN: usize = 4096;

/// Zero-cost monomorphized sample conversion shared across 8-bit (`u8`), 16-bit (`u16`),
/// and normalized linear/sRGB `f32` imaging pipelines.
pub(crate) trait PixelSample: Copy + Default + Send + Sync {
    fn to_unit(self) -> f32;
    fn from_unit(v: f32) -> Self;
}

impl PixelSample for u8 {
    #[inline(always)]
    fn to_unit(self) -> f32 {
        (self as f32) * (1.0 / 255.0)
    }
    #[inline(always)]
    fn from_unit(v: f32) -> Self {
        (v.clamp(0.0, 1.0) * 255.0).round() as u8
    }
}

impl PixelSample for u16 {
    #[inline(always)]
    fn to_unit(self) -> f32 {
        (self as f32) * (1.0 / 65_535.0)
    }
    #[inline(always)]
    fn from_unit(v: f32) -> Self {
        (v.clamp(0.0, 1.0) * 65_535.0).round() as u16
    }
}

impl PixelSample for f32 {
    #[inline(always)]
    fn to_unit(self) -> f32 {
        self
    }
    #[inline(always)]
    fn from_unit(v: f32) -> Self {
        v
    }
}

#[inline]
pub(crate) fn smoothstep(edge0: f32, edge1: f32, x: f32) -> f32 {
    let denom = edge1 - edge0;
    if denom.abs() < 1e-6 {
        return if x >= edge1 { 1.0 } else { 0.0 };
    }
    let t = ((x - edge0) / denom).clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

#[inline]
pub(crate) fn mix(a: f32, b: f32, t: f32) -> f32 {
    a + (b - a) * t
}

/// Stage C — Parametric 4-zone tone curve anchored at `(0, 0)` and `(1, 1)` via `sin(PI * x)`.
pub fn apply_tone_curve_channel(x: f32, e: &EditSettings) -> f32 {
    if !e.has_curve_edits() {
        return x.clamp(0.0, 1.0);
    }
    let xc = x.clamp(0.0, 1.0);
    if xc <= 0.0 {
        return 0.0;
    }
    if xc >= 1.0 {
        return 1.0;
    }
    let sin_env = (std::f32::consts::PI * xc).sin().max(0.0);
    let w_shadows = (-((xc - 0.15) / 0.16).powi(2)).exp() * sin_env;
    let w_darks = (-((xc - 0.38) / 0.18).powi(2)).exp() * sin_env;
    let w_lights = (-((xc - 0.62) / 0.18).powi(2)).exp() * sin_env;
    let w_highlights = (-((xc - 0.85) / 0.16).powi(2)).exp() * sin_env;
    let delta = 0.25
        * (((e.curve_shadows as f32) / 100.0) * w_shadows
            + ((e.curve_darks as f32) / 100.0) * w_darks
            + ((e.curve_lights as f32) / 100.0) * w_lights
            + ((e.curve_highlights as f32) / 100.0) * w_highlights);
    (xc + delta).clamp(0.0, 1.0)
}

/// Stage E.1 — Dehaze per-pixel transform.
pub fn apply_dehaze(r_in: f32, g_in: f32, b_in: f32, dehaze: f32) -> (f32, f32, f32) {
    if dehaze == 0.0 {
        return (r_in, g_in, b_in);
    }
    let dh = dehaze / 100.0;
    let sub = dh * 0.14 * (1.0 - r_in.min(g_in.min(b_in)));
    let scale = 1.0 + dh * 0.28;
    let offset = dh * 0.04;
    let r = ((r_in - sub) * scale + offset).clamp(0.0, 1.0);
    let g = ((g_in - sub) * scale + offset).clamp(0.0, 1.0);
    let b = ((b_in - sub) * scale + offset).clamp(0.0, 1.0);
    let lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    let sat_mix = 1.0 + dh * 0.22;
    (
        (lum + (r - lum) * sat_mix).clamp(0.0, 1.0),
        (lum + (g - lum) * sat_mix).clamp(0.0, 1.0),
        (lum + (b - lum) * sat_mix).clamp(0.0, 1.0),
    )
}

#[inline]
fn lookup_curve_lut(lut: &[f32; CURVE_LUT_LEN], x: f32) -> f32 {
    let pos = x.clamp(0.0, 1.0) * ((CURVE_LUT_LEN - 1) as f32);
    let idx = pos as usize;
    if idx >= CURVE_LUT_LEN - 1 {
        lut[CURVE_LUT_LEN - 1]
    } else {
        let frac = pos - idx as f32;
        lut[idx] + (lut[idx + 1] - lut[idx]) * frac
    }
}

/// Stage A.5 (Sprint 9) — Camera Color Profile applied immediately before Stage B Basic.
/// `CameraProfile::Standard` is an exact mathematical identity fast-skip.
#[inline]
pub fn apply_camera_profile(
    r_in: f32,
    g_in: f32,
    b_in: f32,
    profile: CameraProfile,
) -> (f32, f32, f32) {
    let (temp, tint, contrast, highlights, shadows, vibrance, saturation): (
        f32,
        f32,
        f32,
        f32,
        f32,
        f32,
        f32,
    ) = match profile {
        CameraProfile::Standard => return (r_in, g_in, b_in),
        CameraProfile::Portrait => (5.0, 3.0, -8.0, -6.0, 8.0, 4.0, -6.0),
        CameraProfile::Landscape => (0.0, 0.0, 12.0, -8.0, 6.0, 18.0, 8.0),
        CameraProfile::Neutral => (0.0, 0.0, -18.0, -10.0, 10.0, -4.0, -12.0),
        CameraProfile::Monochrome => (0.0, 0.0, 18.0, 0.0, 0.0, 0.0, -100.0),
    };

    let (mut r, mut g, mut b) = (r_in, g_in, b_in);

    if temp != 0.0 || tint != 0.0 {
        let t = temp / 100.0;
        let g_shift = tint / 100.0;
        r *= 1.0 + t * 0.25 + g_shift * 0.05;
        g *= 1.0 - g_shift * 0.20;
        b *= 1.0 - t * 0.25 + g_shift * 0.05;
    }
    r = r.clamp(0.0, 1.0);
    g = g.clamp(0.0, 1.0);
    b = b.clamp(0.0, 1.0);

    if contrast != 0.0 {
        let factor = (contrast / 100.0) * 0.5;
        r = ((r - 0.5) * (1.0 + factor) + 0.5).clamp(0.0, 1.0);
        g = ((g - 0.5) * (1.0 + factor) + 0.5).clamp(0.0, 1.0);
        b = ((b - 0.5) * (1.0 + factor) + 0.5).clamp(0.0, 1.0);
    }

    if shadows != 0.0 || highlights != 0.0 {
        let lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        let delta = (shadows / 100.0) * 0.45 * (1.0 - lum).powi(2)
            + (highlights / 100.0) * 0.45 * lum.powi(2);
        r = (r + delta).clamp(0.0, 1.0);
        g = (g + delta).clamp(0.0, 1.0);
        b = (b + delta).clamp(0.0, 1.0);
    }

    if vibrance != 0.0 {
        let sat = r.max(g.max(b)) - r.min(g.min(b));
        let vib_scale = 1.0 + (vibrance / 100.0) * (1.0 - sat);
        let lum2 = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        r = lum2 + (r - lum2) * vib_scale;
        g = lum2 + (g - lum2) * vib_scale;
        b = lum2 + (b - lum2) * vib_scale;
    }

    if saturation != 0.0 {
        let lum3 = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        let sat_scale = 1.0 + (saturation / 100.0);
        r = (lum3 + (r - lum3) * sat_scale).clamp(0.0, 1.0);
        g = (lum3 + (g - lum3) * sat_scale).clamp(0.0, 1.0);
        b = (lum3 + (b - lum3) * sat_scale).clamp(0.0, 1.0);
    } else {
        r = r.clamp(0.0, 1.0);
        g = g.clamp(0.0, 1.0);
        b = b.clamp(0.0, 1.0);
    }

    (r, g, b)
}

/// Adaptive C¹-continuous hyperbolic filmic highlight shoulder (`k = 0.78`, `m = 0.22`).
///
/// - When `headroom <= 1.0001`: exact algebraic identity `f(x) = x` on `[0, 1]` (`1.0 -> 1.0`,
///   zero Before/After pop on untouched photos).
/// - When `headroom > 1.0`: `f(k) = k`, `f'(k) = 1.0`, `f(H) = 1.0`, smoothly compressing
///   extended HDR highlights `[0.78, H]` into `[0.78, 1.0]`.
#[inline]
pub fn apply_adaptive_c1_shoulder(x: f32, headroom: f32) -> f32 {
    const KNEE: f32 = 0.78;
    const M: f32 = 0.22;
    if x <= KNEE || headroom <= 1.0001 {
        return x;
    }
    let w = (headroom - KNEE).max(M);
    let a = 1.0 - M / w;
    let u = x - KNEE;
    KNEE + (M * u) / (M + a * u)
}

#[inline]
fn apply_stage_b_v1(mut r: f32, mut g: f32, mut b: f32, e: &EditSettings) -> (f32, f32, f32) {
    let t = (e.temperature as f32) / 100.0;
    let g_shift = (e.tint as f32) / 100.0;
    r *= 1.0 + t * 0.25 + g_shift * 0.05;
    g *= 1.0 - g_shift * 0.20;
    b *= 1.0 - t * 0.25 + g_shift * 0.05;

    if e.exposure.abs() >= 1e-6 {
        let exp_gain = 2.0_f32.powf((e.exposure as f32) / 2.2);
        r = (r.max(0.0) * exp_gain).clamp(0.0, 1.0);
        g = (g.max(0.0) * exp_gain).clamp(0.0, 1.0);
        b = (b.max(0.0) * exp_gain).clamp(0.0, 1.0);
    } else {
        r = r.clamp(0.0, 1.0);
        g = g.clamp(0.0, 1.0);
        b = b.clamp(0.0, 1.0);
    }

    let factor = ((e.contrast as f32) / 100.0) * 0.5;
    r = ((r - 0.5) * (1.0 + factor) + 0.5).clamp(0.0, 1.0);
    g = ((g - 0.5) * (1.0 + factor) + 0.5).clamp(0.0, 1.0);
    b = ((b - 0.5) * (1.0 + factor) + 0.5).clamp(0.0, 1.0);

    let lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    let delta = ((e.shadows as f32) / 100.0) * 0.45 * (1.0 - lum).powi(2)
        + ((e.highlights as f32) / 100.0) * 0.45 * lum.powi(2)
        + ((e.blacks as f32) / 100.0) * 0.35 * (1.0 - lum * 2.0).clamp(0.0, 1.0).powi(2)
        + ((e.whites as f32) / 100.0) * 0.35 * ((lum - 0.5) * 2.0).clamp(0.0, 1.0).powi(2);
    r = (r + delta).clamp(0.0, 1.0);
    g = (g + delta).clamp(0.0, 1.0);
    b = (b + delta).clamp(0.0, 1.0);
    (r, g, b)
}

#[inline]
fn apply_stage_b_v2_hdr(mut r: f32, mut g: f32, mut b: f32, e: &EditSettings) -> (f32, f32, f32) {
    // 1. White Balance (unclamped above 1.0, HDR ceiling 8.0)
    let t = (e.temperature as f32) / 100.0;
    let g_shift = (e.tint as f32) / 100.0;
    let r_wb = 1.0 + t * 0.25 + g_shift * 0.05;
    let g_wb = 1.0 - g_shift * 0.20;
    let b_wb = 1.0 - t * 0.25 + g_shift * 0.05;
    r = (r * r_wb).clamp(0.0, 8.0);
    g = (g * g_wb).clamp(0.0, 8.0);
    b = (b * b_wb).clamp(0.0, 8.0);

    // 2. Exposure (unclamped above 1.0, HDR ceiling 8.0)
    if e.exposure.abs() >= 1e-6 {
        let exp_gain = 2.0_f32.powf((e.exposure as f32) / 2.2);
        r = (r * exp_gain).clamp(0.0, 8.0);
        g = (g * exp_gain).clamp(0.0, 8.0);
        b = (b * exp_gain).clamp(0.0, 8.0);
    }

    // 3a. Multiplicative Highlights & Black-Anchored Shadows
    if e.highlights != 0.0 || e.shadows != 0.0 {
        let lum = (0.2126 * r + 0.7152 * g + 0.0722 * b).max(1e-5);
        let h_norm = (e.highlights as f32) / 100.0;
        let s_norm = (e.shadows as f32) / 100.0;
        let w_h = smoothstep(0.38, 1.15, lum);
        let gain_h = 2.0_f32.powf(h_norm * 0.85 * w_h);
        let w_s = (1.0 - smoothstep(0.0, 0.52, lum)) * smoothstep(0.0, 0.015, lum);
        let gain_s = 2.0_f32.powf(s_norm * 1.15 * w_s);
        let gain = gain_h * gain_s;
        r = (r * gain).clamp(0.0, 8.0);
        g = (g * gain).clamp(0.0, 8.0);
        b = (b * gain).clamp(0.0, 8.0);
    }

    // 3b. Whites & Blacks
    if e.whites != 0.0 || e.blacks != 0.0 {
        let lum2 = (0.2126 * r + 0.7152 * g + 0.0722 * b).max(1e-5);
        let white_mask = smoothstep(0.50, 1.20, lum2);
        let black_mask = (1.0 - lum2 * 2.0).clamp(0.0, 1.0).powi(2);
        let w_gain = 2.0_f32.powf(((e.whites as f32) / 100.0) * 0.55 * white_mask);
        let b_off = ((e.blacks as f32) / 100.0) * 0.22 * black_mask;
        r = (r * w_gain + b_off).clamp(0.0, 8.0);
        g = (g * w_gain + b_off).clamp(0.0, 8.0);
        b = (b * w_gain + b_off).clamp(0.0, 8.0);
    }

    // 4. Contrast (pivot 0.5, preserving extended highlights)
    if e.contrast != 0.0 {
        let slope = 1.0 + ((e.contrast as f32) / 100.0) * 0.5;
        r = ((r - 0.5) * slope + 0.5).clamp(0.0, 8.0);
        g = ((g - 0.5) * slope + 0.5).clamp(0.0, 8.0);
        b = ((b - 0.5) * slope + 0.5).clamp(0.0, 8.0);
    }

    // 5. Adaptive Headroom C1 Hyperbolic Filmic Shoulder + Chromatic Convergence
    //    Cap H at 2.0 so extreme +4.0 EV overexposure genuinely clips past 1.0 (triggering
    //    clipping warnings accurately) while Exp +2.0 / Highlights -80 retains full 1.88x headroom.
    let max_wb = r_wb.max(g_wb).max(b_wb).max(1.0);
    let exp_gain_pos = 2.0_f32.powf((e.exposure.max(0.0) as f32) / 2.2);
    let white_gain_pos = 2.0_f32.powf(((e.whites.max(0.0) as f32) / 100.0) * 0.55);
    let contrast_pos = 1.0 + ((e.contrast.max(0.0) as f32) / 100.0) * 0.5;
    let headroom = (max_wb * exp_gain_pos * white_gain_pos * contrast_pos).clamp(1.0, 2.0);

    if headroom > 1.0001 {
        let peak = r.max(g.max(b));
        if peak > 0.82 {
            let lum3 = 0.2126 * r + 0.7152 * g + 0.0722 * b;
            let desat = ((peak - 0.82) / 1.8).clamp(0.0, 0.85);
            let desat2 = desat * desat;
            r = mix(r, lum3, desat2);
            g = mix(g, lum3, desat2);
            b = mix(b, lum3, desat2);
        }
        r = apply_adaptive_c1_shoulder(r, headroom);
        g = apply_adaptive_c1_shoulder(g, headroom);
        b = apply_adaptive_c1_shoulder(b, headroom);
    }

    (r.clamp(0.0, 1.0), g.clamp(0.0, 1.0), b.clamp(0.0, 1.0))
}

/// Applies per-pixel color stages (Camera Profile -> B Basic -> Calibration -> C.1 Parametric Curve ->
/// C.2 Point Curve -> D HSL -> E.1 Dehaze) using clamped edits.
/// Dispatches Stage B on `e.process_version`:
/// - `process_version == 1`: Sprint 1–10 legacy Stage B (100% v1 golden-vector parity).
/// - `process_version >= 2`: Extended-headroom HDR Stage B + Adaptive C¹ filmic shoulder.
pub(crate) fn apply_color_stages_clamped(
    r_in: f32,
    g_in: f32,
    b_in: f32,
    e: &EditSettings,
    curve_lut: Option<&[f32; CURVE_LUT_LEN]>,
    cal: Option<&CalibrationPrecomp>,
    point_lut: Option<&PointCurveLuts>,
) -> (f32, f32, f32) {
    let (mut r, mut g, mut b) = if e.has_camera_profile_edit() {
        apply_camera_profile(r_in, g_in, b_in, e.camera_profile)
    } else {
        (r_in, g_in, b_in)
    };

    if e.has_basic_edits() {
        (r, g, b) = if e.process_version == 1 {
            apply_stage_b_v1(r, g, b, e)
        } else {
            apply_stage_b_v2_hdr(r, g, b, e)
        };

        let sat = r.max(g.max(b)) - r.min(g.min(b));
        let vib_scale = 1.0 + ((e.vibrance as f32) / 100.0) * (1.0 - sat);
        let lum2 = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        r = lum2 + (r - lum2) * vib_scale;
        g = lum2 + (g - lum2) * vib_scale;
        b = lum2 + (b - lum2) * vib_scale;

        let lum3 = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        let sat_scale = 1.0 + ((e.saturation as f32) / 100.0);
        r = (lum3 + (r - lum3) * sat_scale).clamp(0.0, 1.0);
        g = (lum3 + (g - lum3) * sat_scale).clamp(0.0, 1.0);
        b = (lum3 + (b - lum3) * sat_scale).clamp(0.0, 1.0);
    } else {
        r = r.clamp(0.0, 1.0);
        g = g.clamp(0.0, 1.0);
        b = b.clamp(0.0, 1.0);
    }

    if let Some(cal_precomp) = cal {
        if cal_precomp.active {
            (r, g, b) = cal_precomp.apply(r, g, b);
        }
    } else if e.has_calibration_edits() {
        (r, g, b) = apply_camera_calibration(r, g, b, e);
    }

    if let Some(lut) = curve_lut {
        r = lookup_curve_lut(lut, r);
        g = lookup_curve_lut(lut, g);
        b = lookup_curve_lut(lut, b);
    } else if e.has_curve_edits() {
        r = apply_tone_curve_channel(r, e);
        g = apply_tone_curve_channel(g, e);
        b = apply_tone_curve_channel(b, e);
    }

    if let Some(plut) = point_lut {
        (r, g, b) = plut.apply(r, g, b);
    } else if e.has_point_curve_edits() {
        (r, g, b) = build_point_curve_luts(e).apply(r, g, b);
    }

    if e.has_hsl_edits() {
        (r, g, b) = apply_hsl_adjustments(r, g, b, &e.hsl);
    }
    if e.bw_enabled {
        (r, g, b) = apply_bw_mix(r, g, b, &e.bw_mix);
    }
    if e.dehaze != 0.0 && e.process_version <= 1 {
        (r, g, b) = apply_dehaze(r, g, b, e.dehaze as f32);
    }
    (r.clamp(0.0, 1.0), g.clamp(0.0, 1.0), b.clamp(0.0, 1.0))
}

/// Exact non-destructive per-pixel pipeline (Basic -> Calibration -> Parametric/Point Curve -> HSL -> Dehaze).
pub fn apply_edits_to_rgb(
    r_in: f32,
    g_in: f32,
    b_in: f32,
    edits: &EditSettings,
) -> (f32, f32, f32) {
    let clamped = edits.clamped();
    let (r, g, b) = apply_color_stages_clamped(r_in, g_in, b_in, &clamped, None, None, None);
    if clamped.process_version >= 2 && clamped.dehaze != 0.0 {
        let j_dark = r.min(g).min(b);
        return crate::imaging::dehaze_dcp::apply_dcp_dehaze_px(
            r,
            g,
            b,
            j_dark,
            clamped.dehaze as f32,
        );
    }
    (r, g, b)
}
