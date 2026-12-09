//! HSL Conversions, 8-Channel HSL Adjustments & 3-Way Color Grading / Split Toning (`ARCH-073`).

use crate::imaging::color_math::{mix, smoothstep};
use crate::models::{EditSettings, HslAdjustments};

/// Converts normalized sRGB `(r, g, b)` in `[0.0, 1.0]` to `(H, S, L)` with
/// `H ∈ [0.0, 360.0)`, `S ∈ [0.0, 1.0]`, `L ∈ [0.0, 1.0]`.
pub fn rgb_to_hsl(r: f32, g: f32, b: f32) -> (f32, f32, f32) {
    let max_c = r.max(g.max(b));
    let min_c = r.min(g.min(b));
    let l = 0.5 * (max_c + min_c);
    let d = max_c - min_c;
    if d <= 1e-6 {
        return (0.0, 0.0, l.clamp(0.0, 1.0));
    }
    let s = if l > 0.5 {
        d / (2.0 - max_c - min_c).max(1e-6)
    } else {
        d / (max_c + min_c).max(1e-6)
    };
    let h_raw = if max_c == r {
        ((g - b) / d) + if g < b { 6.0 } else { 0.0 }
    } else if max_c == g {
        ((b - r) / d) + 2.0
    } else {
        ((r - g) / d) + 4.0
    };
    (
        (h_raw * 60.0).rem_euclid(360.0),
        s.clamp(0.0, 1.0),
        l.clamp(0.0, 1.0),
    )
}

fn hue_to_rgb(p: f32, q: f32, mut t: f32) -> f32 {
    if t < 0.0 {
        t += 1.0;
    }
    if t > 1.0 {
        t -= 1.0;
    }
    if t < 1.0 / 6.0 {
        p + (q - p) * 6.0 * t
    } else if t < 0.5 {
        q
    } else if t < 2.0 / 3.0 {
        p + (q - p) * (2.0 / 3.0 - t) * 6.0
    } else {
        p
    }
}

/// Converts `(H, S, L)` (`H ∈ [0, 360)`, `S, L ∈ [0, 1]`) back to sRGB in `[0.0, 1.0]`.
pub fn hsl_to_rgb(h: f32, s: f32, l: f32) -> (f32, f32, f32) {
    if s <= 1e-6 {
        let v = l.clamp(0.0, 1.0);
        return (v, v, v);
    }
    let q = if l < 0.5 {
        l * (1.0 + s)
    } else {
        l + s - l * s
    };
    let p = 2.0 * l - q;
    let hk = h.rem_euclid(360.0) / 360.0;
    (
        hue_to_rgb(p, q, hk + 1.0 / 3.0).clamp(0.0, 1.0),
        hue_to_rgb(p, q, hk).clamp(0.0, 1.0),
        hue_to_rgb(p, q, hk - 1.0 / 3.0).clamp(0.0, 1.0),
    )
}

/// Stage D (v1 legacy) — 8-Channel piecewise-linear circular HSL adjustment.
pub fn apply_hsl_adjustments(r: f32, g: f32, b: f32, hsl: &HslAdjustments) -> (f32, f32, f32) {
    if hsl.is_identity() {
        return (r, g, b);
    }
    let (h, s, l) = rgb_to_hsl(r, g, b);
    if s <= 1e-6 {
        return (r, g, b);
    }
    const CENTERS: [f32; 9] = [0.0, 30.0, 60.0, 120.0, 180.0, 240.0, 275.0, 315.0, 360.0];
    let bands = [
        hsl.red,
        hsl.orange,
        hsl.yellow,
        hsl.green,
        hsl.aqua,
        hsl.blue,
        hsl.purple,
        hsl.magenta,
        hsl.red,
    ];
    let mut idx = 7usize;
    for k in 0..8 {
        if h >= CENTERS[k] && h < CENTERS[k + 1] {
            idx = k;
            break;
        }
    }
    let t = ((h - CENTERS[idx]) / (CENTERS[idx + 1] - CENTERS[idx])).clamp(0.0, 1.0);
    let (b0, b1) = (bands[idx], bands[idx + 1]);
    let dh_norm = (b0.h as f32 + (b1.h as f32 - b0.h as f32) * t) / 100.0;
    let ds_norm = (b0.s as f32 + (b1.s as f32 - b0.s as f32) * t) / 100.0;
    let dl_norm = (b0.l as f32 + (b1.l as f32 - b0.l as f32) * t) / 100.0;
    hsl_to_rgb(
        (h + dh_norm * 30.0).rem_euclid(360.0),
        (s * (1.0 + ds_norm)).clamp(0.0, 1.0),
        (l + dl_norm * 0.35 * s).clamp(0.0, 1.0),
    )
}

/// Stage D (`process_version >= 2`) — Smooth C¹ raised-cosine 8-Channel HSL adjustment
/// (`w0 = 0.5 * (1 + cos(PI * d / span))`, `w1 = 1 - w0`) with smooth low-saturation neutral
/// rolloff `smoothstep(0.0, 0.10, sat)` eliminating derivative kinks and neutral noise.
pub fn apply_hsl_adjustments_v2(r: f32, g: f32, b: f32, hsl: &HslAdjustments) -> (f32, f32, f32) {
    if hsl.is_identity() {
        return (r, g, b);
    }
    let (h, s, l) = rgb_to_hsl(r, g, b);
    if s <= 1e-6 {
        return (r, g, b);
    }
    let sat_gate = smoothstep(0.0, 0.10, s);
    if sat_gate <= 1e-6 {
        return (r, g, b);
    }
    const CENTERS: [f32; 9] = [0.0, 30.0, 60.0, 120.0, 180.0, 240.0, 275.0, 315.0, 360.0];
    let bands = [
        hsl.red,
        hsl.orange,
        hsl.yellow,
        hsl.green,
        hsl.aqua,
        hsl.blue,
        hsl.purple,
        hsl.magenta,
        hsl.red,
    ];
    let mut idx = 7usize;
    for k in 0..8 {
        if h >= CENTERS[k] && h < CENTERS[k + 1] {
            idx = k;
            break;
        }
    }
    let span = CENTERS[idx + 1] - CENTERS[idx];
    let d = (h - CENTERS[idx]).clamp(0.0, span);
    let w0 = 0.5 * (1.0 + (std::f32::consts::PI * d / span).cos());
    let w1 = 1.0 - w0;
    let (b0, b1) = (bands[idx], bands[idx + 1]);
    let dh_norm = ((b0.h as f32 * w0 + b1.h as f32 * w1) / 100.0) * sat_gate;
    let ds_norm = ((b0.s as f32 * w0 + b1.s as f32 * w1) / 100.0) * sat_gate;
    let dl_norm = ((b0.l as f32 * w0 + b1.l as f32 * w1) / 100.0) * sat_gate;
    hsl_to_rgb(
        (h + dh_norm * 30.0).rem_euclid(360.0),
        (s * (1.0 + ds_norm)).clamp(0.0, 1.0),
        (l + dl_norm * 0.35 * s).clamp(0.0, 1.0),
    )
}

#[inline]
fn clamp_f32_or(v: f64, lo: f32, hi: f32, fallback: f32) -> f32 {
    if v.is_finite() {
        (v as f32).clamp(lo, hi)
    } else {
        fallback
    }
}

pub(crate) struct SplitTonePrecomp {
    pub(crate) active: bool,
    is_v2: bool,
    lo: f32,
    hi: f32,
    sat: [f32; 3], // [shadow, midtone, highlight]
    lum: [f32; 3], // [shadow, midtone, highlight]
    has_lum: bool,
    rgb: [(f32, f32, f32); 3], // [shadow, midtone, highlight]
    hi_norm: (f32, f32, f32),  // peak-normalized highlight tint for v2 Gain
}

impl SplitTonePrecomp {
    pub(crate) fn from_edits(e: &EditSettings) -> Self {
        let sat_raw = [
            clamp_f32_or(e.split_shadow_sat, 0.0, 100.0, 0.0),
            clamp_f32_or(e.split_midtone_sat, 0.0, 100.0, 0.0),
            clamp_f32_or(e.split_highlight_sat, 0.0, 100.0, 0.0),
        ];
        let lum_raw = [
            clamp_f32_or(e.split_shadow_lum, -100.0, 100.0, 0.0),
            clamp_f32_or(e.split_midtone_lum, -100.0, 100.0, 0.0),
            clamp_f32_or(e.split_highlight_lum, -100.0, 100.0, 0.0),
        ];
        let has_lum = lum_raw.iter().any(|v| v.abs() > 0.0001);
        let active = sat_raw.iter().any(|&v| v > 0.0001) || has_lum;
        let balance = clamp_f32_or(e.split_balance, -100.0, 100.0, 0.0);
        let blending = clamp_f32_or(e.split_blending, 0.0, 100.0, 50.0);
        let pivot = (0.5 - (balance / 100.0) * 0.35).clamp(0.15, 0.85);
        let half_span = 0.05 + (blending / 100.0) * 0.40;
        let tint = |sat: f32, hue: f64| {
            if sat > 0.0001 {
                hsl_to_rgb(clamp_f32_or(hue, 0.0, 360.0, 0.0), 1.0, 0.5)
            } else {
                (0.0, 0.0, 0.0)
            }
        };
        let rgb = [
            tint(sat_raw[0], e.split_shadow_hue),
            tint(sat_raw[1], e.split_midtone_hue),
            tint(sat_raw[2], e.split_highlight_hue),
        ];
        let (hr, hg, hb) = rgb[2];
        let max_t = hr.max(hg).max(hb).max(0.01);
        Self {
            active,
            is_v2: e.process_version >= 2,
            lo: (pivot - half_span).max(0.0),
            hi: pivot + half_span,
            sat: sat_raw.map(|s| if s > 0.0001 { s / 100.0 } else { 0.0 }),
            lum: lum_raw.map(|l| l / 100.0),
            has_lum,
            rgb,
            hi_norm: (hr / max_t, hg / max_t, hb / max_t),
        }
    }

    #[inline]
    pub(crate) fn apply(&self, r_in: f32, g_in: f32, b_in: f32) -> (f32, f32, f32) {
        let (mut r, mut g, mut b) = (
            r_in.clamp(0.0, 1.0),
            g_in.clamp(0.0, 1.0),
            b_in.clamp(0.0, 1.0),
        );
        if !self.active {
            return (r, g, b);
        }
        let lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        let shadow_w = 1.0 - smoothstep(self.lo, self.hi, lum);
        let highlight_w = 1.0 - shadow_w;
        let midtone_w = (4.0 * shadow_w * highlight_w).clamp(0.0, 1.0);

        // Shadows (black-preserving multiplicative Lift)
        if self.sat[0] > 0.0 {
            let s_mix = self.sat[0] * 0.45 * shadow_w;
            let (sr, sg, sb) = self.rgb[0];
            r = mix(r, r * (0.65 + 0.70 * sr), s_mix);
            g = mix(g, g * (0.65 + 0.70 * sg), s_mix);
            b = mix(b, b * (0.65 + 0.70 * sb), s_mix);
        }
        // Highlights (v2: peak-white-preserving multiplicative Gain; v1: legacy mix)
        if self.sat[2] > 0.0 {
            let h_mix = self.sat[2] * 0.45 * highlight_w;
            if self.is_v2 {
                let (tr, tg, tb) = self.hi_norm;
                let amt = h_mix * 0.45;
                r *= 1.0 + (tr - 1.0) * amt;
                g *= 1.0 + (tg - 1.0) * amt;
                b *= 1.0 + (tb - 1.0) * amt;
            } else {
                let (hr, hg, hb) = self.rgb[2];
                r = mix(r, mix(r, hr, 0.45), h_mix);
                g = mix(g, mix(g, hg, 0.45), h_mix);
                b = mix(b, mix(b, hb, 0.45), h_mix);
            }
        }
        // Midtones (black- & white-anchored)
        if self.sat[1] > 0.0 {
            let m_mix = self.sat[1] * 0.45 * midtone_w;
            let (mr, mg, mb) = self.rgb[1];
            r = mix(r, mix(r, mr, 0.40), m_mix);
            g = mix(g, mix(g, mg, 0.40), m_mix);
            b = mix(b, mix(b, mb, 0.40), m_mix);
        }
        // Per-zone luminance (v2: multiplicative exposure stops; v1: legacy additive)
        if self.has_lum {
            if self.is_v2 {
                let lum_exp = (self.lum[0] * shadow_w
                    + self.lum[1] * midtone_w
                    + self.lum[2] * highlight_w)
                    * 0.45;
                let lum_gain = 2.0_f32.powf(lum_exp);
                r = (r * lum_gain).clamp(0.0, 1.0);
                g = (g * lum_gain).clamp(0.0, 1.0);
                b = (b * lum_gain).clamp(0.0, 1.0);
            } else {
                let lum_delta = self.lum[0] * 0.22 * shadow_w
                    + self.lum[1] * 0.22 * midtone_w
                    + self.lum[2] * 0.22 * highlight_w;
                r = (r + lum_delta).clamp(0.0, 1.0);
                g = (g + lum_delta).clamp(0.0, 1.0);
                b = (b + lum_delta).clamp(0.0, 1.0);
            }
        }
        (r.clamp(0.0, 1.0), g.clamp(0.0, 1.0), b.clamp(0.0, 1.0))
    }
}

/// Stage F.2 — True 3-Way Color Grading (Shadows / Midtones / Highlights + Blending + Luminance).
/// Exact bit-for-bit identity with legacy Sprint 4 Split Toning at default `midtoneSat = 0, lum = 0, blending = 50`.
pub fn apply_color_grading_3way(
    r_in: f32,
    g_in: f32,
    b_in: f32,
    e: &EditSettings,
) -> (f32, f32, f32) {
    SplitTonePrecomp::from_edits(e).apply(r_in, g_in, b_in)
}

/// Backward-compatible alias for Stage F.2 3-Way Color Grading (Split Toning).
pub fn apply_split_toning(r_in: f32, g_in: f32, b_in: f32, e: &EditSettings) -> (f32, f32, f32) {
    apply_color_grading_3way(r_in, g_in, b_in, e)
}
