use image::{DynamicImage, RgbImage};

use crate::imaging::photo_metrics::{
    analyze_rgb_with_samples, PhotoMetrics, RgbSamples, SceneClass,
};
use crate::models::EditSettings;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum AutoStyle {
    #[default]
    Balanced,
    Natural,
    Vivid,
    Filmic,
    Portrait,
}

impl AutoStyle {
    pub fn label(self) -> &'static str {
        match self {
            AutoStyle::Balanced => "Balanced",
            AutoStyle::Natural => "Natural",
            AutoStyle::Vivid => "Vivid",
            AutoStyle::Filmic => "Filmic",
            AutoStyle::Portrait => "Portrait",
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            AutoStyle::Balanced => "balanced",
            AutoStyle::Natural => "natural",
            AutoStyle::Vivid => "vivid",
            AutoStyle::Filmic => "filmic",
            AutoStyle::Portrait => "portrait",
        }
    }
}

#[derive(Debug, Clone)]
pub struct AutoAdjustOutput {
    pub edits: EditSettings,
    pub scene: SceneClass,
    pub style: AutoStyle,
    pub metrics: PhotoMetrics,
}

#[derive(Debug, Clone, Copy)]
struct ToneParams {
    temp: f64,
    tint: f64,
    exp: f64,
    con: f64,
    hi: f64,
    sh: f64,
    wh: f64,
    bl: f64,
    vib: f64,
    clarity: f64,
    dh: f64,
}

#[inline]
fn round_step(v: f64, step: f64) -> f64 {
    (v / step).round() * step
}

#[inline]
fn rc(v: f64, lo: f64, hi: f64) -> f64 {
    v.round().clamp(lo, hi) + 0.0
}

fn project_stage_b_scalar(x: f64, wb_gain: f64, p: &ToneParams) -> f64 {
    let mut c = (x * wb_gain * 2.0_f64.powf(p.exp / 2.2)).clamp(0.0, 1.0);
    if p.con != 0.0 {
        c = ((c - 0.5) * (1.0 + p.con / 200.0) + 0.5).clamp(0.0, 1.0);
    }
    let (oml, bb, wb) = (
        1.0 - c,
        (1.0 - c * 2.0).max(0.0),
        ((c - 0.5) * 2.0).max(0.0),
    );
    let d = p.sh * 0.0045 * oml * oml
        + p.hi * 0.0045 * c * c
        + p.bl * 0.0035 * bb * bb
        + p.wh * 0.0035 * wb * wb;
    c = (c + d).clamp(0.0, 1.0);
    if p.dh != 0.0 {
        let dh = p.dh * 0.01;
        c = ((c - dh * 0.14 * (1.0 - c)) * (1.0 + dh * 0.28) + dh * 0.04).clamp(0.0, 1.0);
    }
    c
}

fn evaluate_projected_clip_high_ratio(samples: &RgbSamples, p: &ToneParams) -> f64 {
    if samples.is_empty() {
        return 0.0;
    }
    let (t, g_s) = (p.temp * 0.01, p.tint * 0.01);
    let wb_g = [
        1.0 + t * 0.25 + g_s * 0.05,
        1.0 - g_s * 0.2,
        1.0 - t * 0.25 + g_s * 0.05,
    ];
    let (exp_g, slope) = (2.0_f64.powf(p.exp / 2.2), 1.0 + p.con / 200.0);
    let (sh_a, hi_a, bl_a, wh_a) = (p.sh * 0.0045, p.hi * 0.0045, p.bl * 0.0035, p.wh * 0.0035);
    let (vib_b, dh) = (p.vib * 0.01, p.dh * 0.01);
    let (dh14, dh_g, dh_l, dh_s) = (dh * 0.14, 1.0 + dh * 0.28, dh * 0.04, 1.0 + dh * 0.22);
    let mut clipped = 0usize;

    for rgb in samples {
        let mut c = [0, 1, 2].map(|k| {
            let v = (rgb[k] as f64 * wb_g[k] * exp_g).clamp(0.0, 1.0);
            if p.con != 0.0 {
                ((v - 0.5) * slope + 0.5).clamp(0.0, 1.0)
            } else {
                v
            }
        });
        let lum = 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
        let (oml, bb, wb) = (
            1.0 - lum,
            (1.0 - lum * 2.0).max(0.0),
            ((lum - 0.5) * 2.0).max(0.0),
        );
        let d = sh_a * oml * oml + hi_a * lum * lum + bl_a * bb * bb + wh_a * wb * wb;
        c = c.map(|v| (v + d).clamp(0.0, 1.0));
        if p.vib != 0.0 {
            let (mx, mn) = (c[0].max(c[1]).max(c[2]), c[0].min(c[1]).min(c[2]));
            let (vs, l2) = (
                1.0 + vib_b * (1.0 - (mx - mn)),
                0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2],
            );
            c = c.map(|v| (l2 + (v - l2) * vs).clamp(0.0, 1.0));
        }
        if p.dh != 0.0 {
            let sub = dh14 * (1.0 - c[0].min(c[1]).min(c[2]));
            c = c.map(|v| ((v - sub) * dh_g + dh_l).clamp(0.0, 1.0));
            let ld = 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
            c = c.map(|v| (ld + (v - ld) * dh_s).clamp(0.0, 1.0));
        }
        clipped += usize::from(c[0] >= 0.99 || c[1] >= 0.99 || c[2] >= 0.99);
    }
    clipped as f64 / samples.len() as f64
}

fn solve_scene_params(m: &PhotoMetrics) -> ToneParams {
    let [ir, ig, ib] = m.illuminant_rgb;
    let raw_temp = rc((ib - ir) / (ir + ib).max(0.05) * 125.0, -45.0, 45.0);
    let rb = 0.5 * (ir + ib);
    let raw_tint = rc((ig - rb) / (ig + rb).max(0.05) * 135.0, -35.0, 35.0);
    let (mut temp, mut tint) = if m.scene == SceneClass::Monochrome {
        (0.0, 0.0)
    } else {
        (raw_temp, raw_tint)
    };
    if m.scene != SceneClass::Monochrome {
        if m.scene == SceneClass::Sunset
            || (m.warm_fraction > 0.22 && ir > ib * 1.15 && m.p50 >= 0.18)
        {
            if temp < 0.0 {
                temp = (temp * 0.15).round().max(-6.0);
            }
            tint = tint.clamp(-12.0, 12.0);
        }
        if m.skin_fraction > 0.12 {
            temp = temp.max(-12.0);
            tint = if raw_tint > 18.0 {
                raw_tint.clamp(-14.0, 24.0)
            } else {
                tint.clamp(-14.0, 14.0)
            };
        }
    }

    let (sp, ns) = (m.p95 - m.p05, m.estimated_noise_raw);
    let (exp, con, hi, sh, wh, bl, mut dh) = match m.scene {
        SceneClass::Night => (
            round_step(((0.25 - m.p50) * 1.6).clamp(-0.30, 0.65), 0.05),
            rc((0.50 - sp) * 20.0, -5.0, 10.0),
            if m.p95 > 0.65 { -20.0 } else { 0.0 },
            rc(26.0 * (1.0 - (ns * 12.0).clamp(0.0, 0.75)), 5.0, 28.0),
            rc((0.80 - m.p99).max(0.0) * 30.0, 0.0, 10.0),
            rc(-((m.p01 - 0.05).max(0.0) * 80.0), -12.0, 0.0),
            0.0,
        ),
        SceneClass::Backlit => (
            round_step(((0.40 - m.p50) * 1.1).clamp(-0.35, 0.45), 0.05),
            rc((0.84 - sp) * 40.0, -10.0, 8.0),
            rc(-(35.0 + (m.p95 - 0.82).max(0.0) * 170.0), -65.0, -35.0),
            rc(28.0 + (0.24 - m.p25).max(0.0) * 120.0, 28.0, 52.0),
            rc((0.92 - m.p99) * 90.0, -25.0, 10.0),
            rc(-((m.p01 - 0.03) * 120.0), -15.0, 12.0),
            if ns < 0.028 { 4.0 } else { 0.0 },
        ),
        SceneClass::Flat => (
            round_step(((0.46 - m.p50) * 1.8).clamp(-0.80, 0.90), 0.05),
            rc(16.0 + (0.48 - sp).max(0.0) * 45.0, 16.0, 28.0),
            rc(-((m.p95 - 0.80).max(0.0) * 150.0), -30.0, 0.0),
            rc((0.18 - m.p05).max(0.0) * 120.0, 0.0, 24.0),
            rc((0.92 - m.p99) * 90.0, -15.0, 32.0),
            rc(-((m.p01 - 0.04) * 150.0), -35.0, 15.0),
            if ns < 0.028 {
                rc(8.0 + (0.48 - sp).max(0.0) * 22.0, 8.0, 14.0)
            } else {
                0.0
            },
        ),
        SceneClass::WellExposed => (
            round_step(((0.48 - m.p50) * 0.65).clamp(-0.15, 0.15), 0.05),
            rc((0.76 - sp) * 28.0, -8.0, 8.0),
            rc(-((m.p95 - 0.86).max(0.0) * 100.0), -12.0, 0.0),
            rc((0.10 - m.p05).max(0.0) * 120.0, 0.0, 12.0),
            rc((0.94 - m.p99) * 50.0, -8.0, 10.0),
            rc(-((m.p01 - 0.03) * 80.0), -10.0, 8.0),
            0.0,
        ),
        SceneClass::Sunset => (
            round_step(((0.44 - m.p50) * 1.4).clamp(-0.60, 0.65), 0.05),
            rc((0.72 - sp) * 45.0, -10.0, 22.0),
            rc(-((m.p95 - 0.78).max(0.0) * 200.0), -55.0, 0.0),
            rc((0.16 - m.p05).max(0.0) * 190.0, 0.0, 38.0),
            rc((0.93 - m.p99) * 100.0, -20.0, 25.0),
            rc(-((m.p01 - 0.03) * 140.0), -25.0, 15.0),
            if ns < 0.028 && sp < 0.65 { 4.0 } else { 0.0 },
        ),
        SceneClass::Monochrome | SceneClass::General => (
            round_step(((0.48 - m.p50) * 1.9).clamp(-1.35, 1.35), 0.05),
            rc((0.72 - sp) * 55.0, -15.0, 28.0),
            if m.p95 > 0.78 {
                rc(-((m.p95 - 0.78) * 220.0), -65.0, 0.0)
            } else {
                rc((0.62 - m.p95).max(0.0) * 65.0, 0.0, 20.0)
            },
            if m.p05 < 0.16 {
                rc((0.16 - m.p05) * 220.0, 0.0, 50.0)
            } else {
                rc(-((m.p05 - 0.32).max(0.0) * 90.0), -20.0, 0.0)
            },
            rc((0.93 - m.p99) * 110.0, -25.0, 35.0),
            rc(-((m.p01 - 0.04) * 160.0), -40.0, 20.0),
            if ns < 0.028 && sp < 0.65 { 5.0 } else { 0.0 },
        ),
    };

    let mut vib = if m.scene == SceneClass::Monochrome {
        0.0
    } else {
        rc((0.44 - m.mean_saturation * 0.01) * 55.0, 0.0, 26.0)
    };
    if m.skin_fraction > 0.15 {
        vib = (vib * 0.55).round();
    }
    let clarity = if m.scene == SceneClass::Night || ns > 0.030 {
        dh = 0.0;
        0.0
    } else {
        rc(
            (1.0 - ns * 28.0)
                * if m.scene == SceneClass::Flat {
                    14.0
                } else {
                    8.0
                },
            0.0,
            14.0,
        )
    };
    ToneParams {
        temp: temp + 0.0,
        tint: tint + 0.0,
        exp,
        con,
        hi,
        sh,
        wh,
        bl,
        vib,
        clarity,
        dh,
    }
}

fn estimate_blue_sky_ratio(samples: &RgbSamples) -> f64 {
    if samples.is_empty() {
        return 0.0;
    }
    let mut sky = 0usize;
    for rgb in samples {
        let (r, g, b) = (rgb[0] as f64, rgb[1] as f64, rgb[2] as f64);
        let lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        if b > r * 1.18 && b > g * 1.04 && lum > 0.35 {
            sky += 1;
        }
    }
    sky as f64 / samples.len() as f64
}

fn apply_style_shaping(p: &mut ToneParams, m: &PhotoMetrics, style: AutoStyle) {
    let mono = m.scene == SceneClass::Monochrome;
    let ns = m.estimated_noise_raw;
    match style {
        AutoStyle::Balanced => {}
        AutoStyle::Natural => {
            p.temp = rc(p.temp * 0.65, -45.0, 45.0);
            p.tint = rc(p.tint * 0.65, -35.0, 35.0);
            p.con = rc(p.con * 0.72, -15.0, 28.0);
            p.vib = rc(p.vib * 0.65, 0.0, 26.0);
            p.clarity = 0.0;
            p.dh = 0.0;
            p.sh = rc(p.sh * 0.85, -20.0, 52.0);
        }
        AutoStyle::Vivid => {
            p.con = rc(p.con + 6.0, -15.0, 34.0);
            p.vib = if mono {
                0.0
            } else {
                rc(p.vib * 1.35 + 6.0, 0.0, 34.0)
            };
            if m.skin_fraction > 0.15 {
                p.vib = p.vib.min(18.0);
            }
            if m.scene != SceneClass::Night && ns <= 0.030 {
                p.clarity = rc(p.clarity + 4.0, 0.0, 18.0);
            }
            if m.scene != SceneClass::Night && ns < 0.028 && m.skin_fraction <= 0.14 {
                p.dh = rc(p.dh + 4.0, 0.0, 16.0);
            }
        }
        AutoStyle::Filmic => {
            p.hi = rc(p.hi - 8.0, -75.0, 10.0);
            p.bl = rc(p.bl - 6.0, -40.0, 12.0);
            if !mono {
                p.temp = rc(p.temp + 5.0, -40.0, 45.0);
            }
            p.con = rc(p.con + 4.0, -12.0, 26.0);
            p.vib = if mono {
                0.0
            } else {
                rc(p.vib * 0.80, 0.0, 20.0)
            };
            p.clarity = rc(p.clarity * 0.5, 0.0, 6.0);
            p.dh = 0.0;
        }
        AutoStyle::Portrait => {
            if !mono {
                p.temp = p.temp.clamp(-6.0, 14.0) + 0.0;
                p.tint = p.tint.clamp(-10.0, 12.0) + 0.0;
            }
            p.clarity = p.clarity.min(2.0);
            p.dh = 0.0;
            p.con = rc(p.con * 0.78, -12.0, 16.0);
            p.sh = rc(p.sh + 6.0, 0.0, 42.0);
            p.hi = rc(p.hi - 6.0, -65.0, 0.0);
            p.vib = if mono {
                0.0
            } else {
                rc(p.vib * 0.65, 0.0, 16.0)
            };
        }
    }
}

fn apply_optical_guards(p: &mut ToneParams, m: &PhotoMetrics, sky_ratio: f64) {
    if sky_ratio > 0.16 {
        p.dh = p.dh.min(8.0);
        if p.vib > 0.0 {
            p.vib = (p.vib * 0.75).round() + 0.0;
        }
    }
    if m.skin_fraction > 0.14 {
        p.clarity = p.clarity.min(3.0);
        p.dh = 0.0;
    }
    if p.sh > 0.0 {
        let damp = ((m.estimated_noise_raw - 0.015) * 14.0).clamp(0.0, 0.72);
        p.sh = (p.sh * (1.0 - damp)).round() + 0.0;
    }
}

/// Computes styled, scene-aware non-destructive auto adjustments scaled by `strength` (`0.0..=1.5`).
/// Preserves existing non-tonal edits on `base_edits` (crop, masks, spots, lens corrections, etc.).
pub fn compute_auto_adjust_styled(
    img: &RgbImage,
    base_edits: &EditSettings,
    strength: f64,
    style: AutoStyle,
) -> AutoAdjustOutput {
    let base = base_edits.clamped();
    let (metrics, samples) = analyze_rgb_with_samples(img);
    let scene = metrics.scene;
    let s = if strength.is_finite() {
        strength.clamp(0.0, 1.5)
    } else {
        0.0
    };
    if s <= 0.0 || metrics.histogram.pixel_count == 0 {
        return AutoAdjustOutput {
            edits: base,
            scene,
            style,
            metrics,
        };
    }

    let sky_ratio = estimate_blue_sky_ratio(&samples);
    let mut p = solve_scene_params(&metrics);
    apply_style_shaping(&mut p, &metrics, style);
    apply_optical_guards(&mut p, &metrics, sky_ratio);
    let (t_n, g_n) = (p.temp * 0.01, p.tint * 0.01);
    let max_wb = (1.0 + t_n * 0.25 + g_n * 0.05)
        .max(1.0 - g_n * 0.2)
        .max(1.0 - t_n * 0.25 + g_n * 0.05);

    for _ in 0..40 {
        let p99_out = project_stage_b_scalar(metrics.p99, max_wb, &p);
        let clip_out = if p99_out <= 0.98 {
            evaluate_projected_clip_high_ratio(&samples, &p)
        } else {
            1.0
        };
        if p99_out <= 0.98 && clip_out <= 0.015 {
            break;
        }
        if p.wh > -60.0 {
            p.wh = (p.wh - 5.0).max(-60.0);
        } else if p.hi > -90.0 {
            p.hi = (p.hi - 6.0).max(-90.0);
        } else if p.exp > -2.0 {
            p.exp = round_step(p.exp - 0.05, 0.05);
        } else {
            break;
        }
    }

    let mut out = base;
    let sc = |v: f64| (v * s).round() + 0.0;
    (out.temperature, out.tint, out.exposure) =
        (sc(p.temp), sc(p.tint), round_step(p.exp * s, 0.05) + 0.0);
    (out.contrast, out.highlights, out.shadows) = (sc(p.con), sc(p.hi), sc(p.sh));
    (out.whites, out.blacks, out.vibrance) = (sc(p.wh), sc(p.bl), sc(p.vib));
    (out.clarity, out.dehaze) = (sc(p.clarity), sc(p.dh));
    AutoAdjustOutput {
        edits: out.clamped(),
        scene,
        style,
        metrics,
    }
}

/// Computes scene-aware non-destructive auto adjustments scaled by `strength` (`0.0..=1.5`, default `1.0`).
/// Preserves existing non-tonal edits on `base_edits` (crop, masks, spots, lens corrections, etc.).
pub fn compute_auto_adjust(
    img: &RgbImage,
    base_edits: &EditSettings,
    strength: f64,
) -> AutoAdjustOutput {
    compute_auto_adjust_styled(img, base_edits, strength, AutoStyle::Balanced)
}

pub fn compute_auto_adjust_styled_dynamic(
    img: &DynamicImage,
    base_edits: &EditSettings,
    strength: f64,
    style: AutoStyle,
) -> AutoAdjustOutput {
    match img {
        DynamicImage::ImageRgb8(rgb) => {
            compute_auto_adjust_styled(rgb, base_edits, strength, style)
        }
        _ => compute_auto_adjust_styled(&img.to_rgb8(), base_edits, strength, style),
    }
}

pub fn compute_auto_adjust_dynamic(
    img: &DynamicImage,
    base_edits: &EditSettings,
    strength: f64,
) -> AutoAdjustOutput {
    compute_auto_adjust_styled_dynamic(img, base_edits, strength, AutoStyle::Balanced)
}

/// Fast histogram-based auto tone (exposure, contrast, highlights, shadows, whites, blacks).
pub fn compute_auto_tone(metrics: &PhotoMetrics, base_edits: &EditSettings) -> EditSettings {
    let mut out = base_edits.clamped();
    if metrics.histogram.pixel_count == 0 {
        return out;
    }
    let (p01, p05, p50, p95, p99) = (
        metrics.p01,
        metrics.p05,
        metrics.p50,
        metrics.p95,
        metrics.p99,
    );
    out.exposure = round_step(((0.48 - p50) * 2.2).clamp(-1.5, 1.5), 0.05) + 0.0;
    out.highlights = if p95 > 0.78 {
        rc(-((p95 - 0.78) * 220.0), -60.0, 0.0)
    } else {
        rc((0.65 - p95).max(0.0) * 80.0, 0.0, 25.0)
    };
    out.shadows = if p05 < 0.16 {
        rc((0.16 - p05) * 240.0, 0.0, 55.0)
    } else {
        rc(-((p05 - 0.30).max(0.0) * 100.0), -25.0, 0.0)
    };
    out.whites = rc((0.94 - p99) * 140.0, -25.0, 45.0);
    out.blacks = rc(-((p01 - 0.04) * 180.0), -45.0, 25.0);
    out.contrast = rc((0.72 - (p95 - p05)) * 65.0, -20.0, 35.0);
    out.clamped()
}
