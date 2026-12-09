use base64::{engine::general_purpose::STANDARD as BASE64_STD, Engine as _};

use crate::imaging::color_math::{
    hsl_to_rgb, linear_to_srgb, mix, rgb_to_hsl, smoothstep, srgb_to_linear,
};
pub use crate::imaging::masks_apply::{
    apply_masks_f32_in_place, apply_masks_f32_in_place_with_version, apply_masks_in_place,
    apply_masks_in_place_with_version,
};
use crate::imaging::pipeline::apply_texture_v2_px;
use crate::models::{
    MaskAdjustments, MaskAlphaMap, MaskIntersectMode, MaskLayer, MaskSubComponent, MaskSubOp,
    MaskSubType, MaskType, MAX_ALPHA_MAP_DIM, MAX_BRUSH_STROKES, MAX_SUB_MASKS,
};

const INV_255: f32 = 1.0 / 255.0;

#[derive(Debug, Clone)]
pub struct DecodedAlphaMap {
    pub width: usize,
    pub height: usize,
    pub pixels: Vec<u8>,
}

impl DecodedAlphaMap {
    pub fn decode(map: &MaskAlphaMap) -> Option<Self> {
        let w = map.width as usize;
        let h = map.height as usize;
        if w < 2 || h < 2 || w > MAX_ALPHA_MAP_DIM as usize || h > MAX_ALPHA_MAP_DIM as usize {
            return None;
        }
        let expected = w.checked_mul(h)?;
        let mut raw = BASE64_STD.decode(map.data.trim()).ok()?;
        if raw.len() < expected {
            return None;
        }
        raw.truncate(expected);
        Some(Self {
            width: w,
            height: h,
            pixels: raw,
        })
    }

    #[inline]
    pub fn sample_bilinear(&self, u: f32, v: f32) -> f32 {
        let w = self.width;
        let h = self.height;
        let fx = u.clamp(0.0, 1.0) * ((w - 1) as f32);
        let fy = v.clamp(0.0, 1.0) * ((h - 1) as f32);
        let x0 = (fx.floor() as usize).min(w - 1);
        let y0 = (fy.floor() as usize).min(h - 1);
        let x1 = (x0 + 1).min(w - 1);
        let y1 = (y0 + 1).min(h - 1);
        let tx = fx - x0 as f32;
        let ty = fy - y0 as f32;
        let r0 = y0 * w;
        let r1 = y1 * w;
        let p00 = self.pixels[r0 + x0] as f32;
        let p10 = self.pixels[r0 + x1] as f32;
        let p01 = self.pixels[r1 + x0] as f32;
        let p11 = self.pixels[r1 + x1] as f32;
        let top = p00 + (p10 - p00) * tx;
        let bot = p01 + (p11 - p01) * tx;
        ((top + (bot - top) * ty) * INV_255).clamp(0.0, 1.0)
    }
}

#[inline]
fn eval_brush_strokes_on_acc(
    mut acc: f32,
    strokes: &[crate::models::BrushStrokeSegment],
    u: f32,
    v: f32,
    safe_aspect: f32,
) -> f32 {
    if strokes.is_empty() {
        return acc;
    }
    let px = u * safe_aspect;
    let py = v;
    for s in strokes.iter().take(MAX_BRUSH_STROKES) {
        let ax = s.x0 as f32 * safe_aspect;
        let ay = s.y0 as f32;
        let bx = s.x1 as f32 * safe_aspect;
        let by = s.y1 as f32;
        let pax = px - ax;
        let pay = py - ay;
        let bax = bx - ax;
        let bay = by - ay;
        let h = ((pax * bax + pay * bay) / (bax * bax + bay * bay).max(1e-6)).clamp(0.0, 1.0);
        let dx = pax - bax * h;
        let dy = pay - bay * h;
        let dist = (dx * dx + dy * dy).sqrt();
        let radius = (s.radius as f32).clamp(0.005, 0.25);
        let feather = (s.feather as f32).clamp(0.0, 100.0);
        let flow = (s.flow as f32).clamp(1.0, 100.0);
        let inner = radius * (1.0 - feather / 100.0).clamp(0.0, 0.999);
        let sa = (1.0 - smoothstep(inner, radius.max(inner + 1e-4), dist)) * (flow / 100.0);
        if !s.erase {
            acc = (acc + (1.0 - acc) * sa).clamp(0.0, 1.0);
        } else {
            acc = (acc * (1.0 - sa)).clamp(0.0, 1.0);
        }
    }
    acc
}

/// Shared Luminance Range smoothstep helper used by both primary `MaskType::Luminance`
/// and `MaskIntersectMode::Luminance` (`ARCH-055`).
#[inline]
pub fn evaluate_luminance_range_alpha(
    luma_min: f64,
    luma_max: f64,
    feather: f64,
    r: f32,
    g: f32,
    b: f32,
) -> f32 {
    let lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    let f = (((feather as f32).clamp(0.0, 100.0) / 100.0) * 0.35).max(0.01);
    let lo = (luma_min as f32).clamp(0.0, 1.0);
    let hi = (luma_max as f32).clamp(0.0, 1.0).max(lo);
    let low_ramp = if lo <= 0.001 {
        1.0
    } else {
        smoothstep(lo - f, lo + f * 0.25, lum)
    };
    let high_ramp = if hi >= 0.999 {
        1.0
    } else {
        1.0 - smoothstep(hi - f * 0.25, hi + f, lum)
    };
    (low_ramp * high_ramp).clamp(0.0, 1.0)
}

/// Shared Color Range smoothstep helper used by both primary `MaskType::ColorRange`
/// and `MaskIntersectMode::ColorRange` (`ARCH-055`).
#[inline]
pub fn evaluate_color_range_alpha(
    color_hue: f64,
    color_range: f64,
    color_sat_min: f64,
    color_feather: f64,
    r: f32,
    g: f32,
    b: f32,
) -> f32 {
    let max_c = r.max(g.max(b));
    let min_c = r.min(g.min(b));
    let delta = max_c - min_c;
    let s = if max_c > 1e-5 { delta / max_c } else { 0.0 };
    let h = if delta <= 1e-5 {
        0.0
    } else {
        let h_raw = if max_c == r {
            ((g - b) / delta) + if g < b { 6.0 } else { 0.0 }
        } else if max_c == g {
            ((b - r) / delta) + 2.0
        } else {
            ((r - g) / delta) + 4.0
        };
        (h_raw * 60.0).rem_euclid(360.0)
    };

    let target_hue = (color_hue as f32).rem_euclid(360.0);
    let raw_diff = (h - target_hue).abs();
    let hue_dist = raw_diff.min(360.0 - raw_diff);

    let half_w = (color_range as f32).clamp(5.0, 90.0);
    let feather = (color_feather as f32).clamp(0.0, 100.0);
    let f_deg = ((feather / 100.0) * half_w).max(1.0);
    let hue_alpha = 1.0
        - smoothstep(
            (half_w - f_deg * 0.5).max(0.0),
            half_w + f_deg * 0.5,
            hue_dist,
        );

    let sat_min = (color_sat_min as f32).clamp(0.0, 1.0);
    let sat_ramp = (sat_min * 0.4 + 0.03).max(0.02);
    let sat_alpha = if sat_min <= 0.001 {
        1.0
    } else {
        smoothstep((sat_min - sat_ramp).max(0.0), sat_min + sat_ramp * 0.5, s)
    };
    (hue_alpha * sat_alpha).clamp(0.0, 1.0)
}

/// Evaluates normalized post-crop UV mask coverage alpha in `[0.0, 1.0]` using `aspect = 1.0`.
/// Matches Sprint 5 Section 4.1, Sprint D8 Section 3.1, and Sprint D11 Section 3.2 (WebGL2, TS, Rust parity).
#[inline]
pub fn evaluate_mask_alpha(mask: &MaskLayer, u: f32, v: f32, r: f32, g: f32, b: f32) -> f32 {
    evaluate_mask_alpha_with_aspect(mask, u, v, r, g, b, 1.0)
}

/// Evaluates normalized post-crop UV mask coverage alpha in `[0.0, 1.0]` with explicit image aspect
/// ratio `aspect = width / max(height, 1.0)` for aspect-true circular Brush SDF capsules (`ARCH-047`).
#[inline]
pub fn evaluate_mask_alpha_with_aspect(
    mask: &MaskLayer,
    u: f32,
    v: f32,
    r: f32,
    g: f32,
    b: f32,
    aspect: f32,
) -> f32 {
    let decoded = if mask.mask_type == MaskType::AlphaMap {
        mask.alpha_map.as_ref().and_then(DecodedAlphaMap::decode)
    } else {
        None
    };
    evaluate_mask_alpha_cached(mask, decoded.as_ref(), u, v, (r, g, b), aspect)
}

#[inline]
fn eval_sub_mask_alpha(
    sub: &MaskSubComponent,
    u: f32,
    v: f32,
    rgb: (f32, f32, f32),
    safe_aspect: f32,
) -> f32 {
    let (r, g, b) = rgb;
    let raw = match sub.mask_type {
        MaskSubType::Linear => {
            let start_x = sub.start_x as f32;
            let start_y = sub.start_y as f32;
            let dx = sub.end_x as f32 - start_x;
            let dy = sub.end_y as f32 - start_y;
            let len_sq = (dx * dx + dy * dy).max(1e-6);
            let t = (((u - start_x) * dx + (v - start_y) * dy) / len_sq).clamp(0.0, 1.0);
            1.0 - smoothstep(0.0, 1.0, t)
        }
        MaskSubType::Radial => {
            let nx = (u - sub.center_x as f32) / (sub.radius_x as f32).max(0.02);
            let ny = (v - sub.center_y as f32) / (sub.radius_y as f32).max(0.02);
            let dist = (nx * nx + ny * ny).sqrt();
            let inner = (1.0 - (sub.feather as f32) / 100.0).clamp(0.0, 0.999);
            1.0 - smoothstep(inner, 1.0, dist)
        }
        MaskSubType::Brush => {
            eval_brush_strokes_on_acc(0.0, &sub.brush_strokes, u, v, safe_aspect)
        }
        MaskSubType::Luminance => {
            evaluate_luminance_range_alpha(sub.luma_min, sub.luma_max, sub.feather, r, g, b)
        }
        MaskSubType::ColorRange => evaluate_color_range_alpha(
            sub.color_hue,
            sub.color_range,
            sub.color_sat_min,
            sub.color_feather,
            r,
            g,
            b,
        ),
    };
    (if sub.inverted { 1.0 - raw } else { raw }).clamp(0.0, 1.0)
}

#[inline]
pub(crate) fn evaluate_mask_alpha_cached(
    mask: &MaskLayer,
    decoded_alpha: Option<&DecodedAlphaMap>,
    u: f32,
    v: f32,
    rgb: (f32, f32, f32),
    aspect: f32,
) -> f32 {
    if !mask.enabled {
        return 0.0;
    }
    let (r, g, b) = rgb;

    let safe_aspect = if aspect.is_finite() && aspect > 0.0 {
        aspect
    } else {
        1.0
    };

    let raw_alpha = match mask.mask_type {
        MaskType::Linear => {
            let start_x = mask.start_x as f32;
            let start_y = mask.start_y as f32;
            let dx = mask.end_x as f32 - start_x;
            let dy = mask.end_y as f32 - start_y;
            let len_sq = (dx * dx + dy * dy).max(1e-6);
            let t = (((u - start_x) * dx + (v - start_y) * dy) / len_sq).clamp(0.0, 1.0);
            1.0 - smoothstep(0.0, 1.0, t)
        }
        MaskType::Radial => {
            let nx = (u - mask.center_x as f32) / (mask.radius_x as f32).max(0.02);
            let ny = (v - mask.center_y as f32) / (mask.radius_y as f32).max(0.02);
            let dist = (nx * nx + ny * ny).sqrt();
            let inner = (1.0 - (mask.feather as f32) / 100.0).clamp(0.0, 0.999);
            1.0 - smoothstep(inner, 1.0, dist)
        }
        MaskType::Luminance => {
            evaluate_luminance_range_alpha(mask.luma_min, mask.luma_max, mask.feather, r, g, b)
        }
        MaskType::ColorRange => evaluate_color_range_alpha(
            mask.color_hue,
            mask.color_range,
            mask.color_sat_min,
            mask.color_feather,
            r,
            g,
            b,
        ),
        MaskType::Brush => eval_brush_strokes_on_acc(0.0, &mask.brush_strokes, u, v, safe_aspect),
        MaskType::AlphaMap => {
            let mut a = decoded_alpha
                .map(|m| m.sample_bilinear(u, v))
                .unwrap_or(0.0);
            let re = mask.refine_edge as f32;
            if re.abs() > 1e-4 && a > 1e-5 && a < 1.0 - 1e-5 {
                let gamma = 2.0_f32.powf(-re / 50.0);
                a = a.powf(gamma);
            }
            eval_brush_strokes_on_acc(a, &mask.brush_strokes, u, v, safe_aspect)
        }
    };

    let mut acc = (if mask.inverted {
        1.0 - raw_alpha
    } else {
        raw_alpha
    })
    .clamp(0.0, 1.0);

    // Sprint 4 (v0.84.0): Composable sub-masks ("add" | "subtract" | "intersect")
    for sub in mask.sub_masks.iter().take(MAX_SUB_MASKS) {
        if !sub.enabled {
            continue;
        }
        let sa = eval_sub_mask_alpha(sub, u, v, rgb, safe_aspect);
        acc = match sub.op {
            MaskSubOp::Add => (acc + sa - acc * sa).clamp(0.0, 1.0),
            MaskSubOp::Subtract => (acc * (1.0 - sa)).clamp(0.0, 1.0),
            MaskSubOp::Intersect => (acc * sa).clamp(0.0, 1.0),
        };
    }

    let alpha_intersect = match mask.intersect.mode {
        MaskIntersectMode::None => 1.0,
        MaskIntersectMode::Luminance => evaluate_luminance_range_alpha(
            mask.intersect.luma_min,
            mask.intersect.luma_max,
            mask.intersect.feather,
            r,
            g,
            b,
        ),
        MaskIntersectMode::ColorRange => evaluate_color_range_alpha(
            mask.intersect.color_hue,
            mask.intersect.color_range,
            mask.intersect.color_sat_min,
            mask.intersect.feather,
            r,
            g,
            b,
        ),
    };
    let density = ((mask.density as f32) / 100.0).clamp(0.0, 1.0);
    (acc * alpha_intersect * density).clamp(0.0, 1.0)
}

#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct LocalMaskSpatialSamples {
    pub clarity_hp: Option<(f32, f32, f32)>,
    pub sharpness_hp: Option<(f32, f32, f32)>,
    pub texture_blurs: Option<((f32, f32, f32), (f32, f32, f32))>,
    pub denoise_rgb: Option<(f32, f32, f32)>,
    pub dehaze_blur: Option<(f32, f32, f32)>,
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct LocalMaskPrecomp {
    pub has_linear_tone: bool,
    pub has_wb: bool,
    pub wb_scale: [f32; 3],
    pub exp_gain: f32,
    pub h_lin: f32,
}

impl LocalMaskPrecomp {
    #[inline]
    pub(crate) fn from_adjustments(adj: &MaskAdjustments) -> Self {
        let has_wb = adj.temperature.abs() > 1e-6 || adj.tint.abs() > 1e-6;
        let has_linear_tone = has_wb
            || adj.exposure.abs() >= 1e-6
            || adj.highlights.abs() >= 1e-6
            || adj.shadows.abs() >= 1e-6
            || adj.whites.abs() >= 1e-6
            || adj.blacks.abs() >= 1e-6
            || adj.contrast.abs() >= 1e-6;
        // Exact 3-way linear-light luminance-conserving local WB matching WebGL2 & TS
        let wb_scale = if has_wb {
            let mt = (adj.temperature as f32) / 100.0;
            let mg = (adj.tint as f32) / 100.0;
            let wb_r = 2.0_f32.powf(mt * 0.42 + mg * 0.08);
            let wb_g = 2.0_f32.powf(-mg * 0.32);
            let wb_b = 2.0_f32.powf(-mt * 0.42 + mg * 0.08);
            let wb_norm = 1.0 / (0.2126 * wb_r + 0.7152 * wb_g + 0.0722 * wb_b).max(1e-5);
            [wb_r * wb_norm, wb_g * wb_norm, wb_b * wb_norm]
        } else {
            [1.0, 1.0, 1.0]
        };
        let wb_max = wb_scale[0].max(wb_scale[1]).max(wb_scale[2]).max(1.0);
        let exp_gain = if adj.exposure.abs() >= 1e-6 {
            2.0_f32.powf(adj.exposure as f32)
        } else {
            1.0
        };
        let exp_pos = 2.0_f32.powf(adj.exposure.max(0.0) as f32);
        let white_pos = 2.0_f32.powf(((adj.whites.max(0.0) as f32) / 100.0) * 1.10);
        let contrast_pos = if adj.contrast > 0.0 {
            let p = 1.0 + (adj.contrast as f32 / 100.0) * 0.65;
            0.18 * (1.0_f32 / 0.18).powf(p)
        } else {
            1.0
        };
        let h_lin = (wb_max * exp_pos * white_pos * contrast_pos).clamp(1.0, 4.0);
        Self {
            has_linear_tone,
            has_wb,
            wb_scale,
            exp_gain,
            h_lin,
        }
    }
}

#[inline]
fn angular_dist_deg(a: f32, b: f32) -> f32 {
    let mut d = (a - b).abs() % 360.0;
    if d > 180.0 {
        d = 360.0 - d;
    }
    d
}

/// Applies local mask adjustments to a normalized RGB triple in `[0.0, 1.0]` using the
/// current v2 (Sprint 4 / v0.84.0) linear-light EV Exposure, white-anchored log2 Highlights,
/// perceptual-toe Shadows, and all 16 local mask adjustments.
#[inline]
pub fn apply_local_mask_adjustments(
    r_in: f32,
    g_in: f32,
    b_in: f32,
    adj: &MaskAdjustments,
    high_pass: Option<(f32, f32, f32)>,
) -> (f32, f32, f32) {
    apply_local_mask_adjustments_versioned(r_in, g_in, b_in, adj, high_pass, 2)
}

/// Version-aware local mask adjustment evaluator (`process_version == 1` preserves legacy Sprint 5
/// golden vector math bit-exactly; `process_version >= 2` uses Sprint 1 linear-light EV Exposure +
/// white-anchored log2 Highlights + perceptual-toe Shadows + all 16 adjustments).
#[inline]
pub fn apply_local_mask_adjustments_versioned(
    r_in: f32,
    g_in: f32,
    b_in: f32,
    adj: &MaskAdjustments,
    high_pass: Option<(f32, f32, f32)>,
    process_version: u8,
) -> (f32, f32, f32) {
    let pre = (process_version >= 2).then(|| LocalMaskPrecomp::from_adjustments(adj));
    apply_local_mask_adjustments_full(
        r_in,
        g_in,
        b_in,
        adj,
        pre.as_ref(),
        LocalMaskSpatialSamples {
            clarity_hp: high_pass,
            sharpness_hp: high_pass,
            texture_blurs: None,
            denoise_rgb: None,
            dehaze_blur: None,
        },
        process_version,
    )
}

#[inline]
pub(crate) fn apply_local_mask_adjustments_full(
    r_in: f32,
    g_in: f32,
    b_in: f32,
    adj: &MaskAdjustments,
    pre: Option<&LocalMaskPrecomp>,
    spatial: LocalMaskSpatialSamples,
    process_version: u8,
) -> (f32, f32, f32) {
    if process_version <= 1 {
        return apply_local_mask_adjustments_v1(
            r_in,
            g_in,
            b_in,
            adj,
            spatial.clarity_hp,
            spatial.sharpness_hp,
        );
    }

    // 0. Local Edge-Preserving Denoise (0.88 max blend matching WebGL2 spatialPassHelpers.glsl.ts:554;
    //    runs BEFORE local tone/detail so local boosts never amplify sensor noise)
    let (mut r, mut g, mut b) = if adj.denoise > 0.0 {
        if let Some((dr, dg, db)) = spatial.denoise_rgb {
            let amt = ((adj.denoise as f32) / 100.0).clamp(0.0, 1.0) * 0.88;
            (
                mix(r_in, dr, amt).clamp(0.0, 1.0),
                mix(g_in, dg, amt).clamp(0.0, 1.0),
                mix(b_in, db, amt).clamp(0.0, 1.0),
            )
        } else {
            (r_in, g_in, b_in)
        }
    } else {
        (r_in, g_in, b_in)
    };

    let computed;
    let p = match pre {
        Some(existing) => existing,
        None => {
            computed = LocalMaskPrecomp::from_adjustments(adj);
            &computed
        }
    };

    // 1. Sprint 1 Linear-Light Local WB + EV Exposure + White-Anchored Log2 Highlights +
    //    Perceptual-Toe Shadows + Whites/Blacks + Filmic 18%-Gray Log Contrast + Filmic Rolloff
    if p.has_linear_tone {
        let mut lr = srgb_to_linear(r);
        let mut lg = srgb_to_linear(g);
        let mut lb = srgb_to_linear(b);

        if p.has_wb {
            lr = (lr * p.wb_scale[0]).max(0.0);
            lg = (lg * p.wb_scale[1]).max(0.0);
            lb = (lb * p.wb_scale[2]).max(0.0);
        }

        if adj.exposure.abs() >= 1e-6 {
            lr *= p.exp_gain;
            lg *= p.exp_gain;
            lb *= p.exp_gain;
        }

        if adj.highlights.abs() >= 1e-6 || adj.shadows.abs() >= 1e-6 {
            let y = (0.2126 * lr + 0.7152 * lg + 0.0722 * lb).max(1e-6);
            let gain_h = if adj.highlights < 0.0 {
                let ev = y.log2();
                let w_h_sdr =
                    smoothstep(-2.8, -0.35, ev) * (1.0 - 0.62 * smoothstep(-0.38, 0.08, ev));
                let w_h_hdr = smoothstep(-0.35, 2.20, ev);
                let w_h = w_h_sdr.max(w_h_hdr);
                2.0_f32.powf((adj.highlights as f32 / 100.0) * 1.05 * w_h)
            } else if adj.highlights > 0.0 {
                let ev = y.log2();
                let w_h = smoothstep(-2.8, 0.0, ev);
                2.0_f32.powf((adj.highlights as f32 / 100.0) * 0.90 * w_h)
            } else {
                1.0
            };
            let gain_s = if adj.shadows.abs() >= 1e-6 {
                let p_l = linear_to_srgb(y.min(1.0));
                let w_s = (1.0 - smoothstep(0.0, 0.56, p_l)) * smoothstep(0.0, 0.14, p_l);
                2.0_f32.powf((adj.shadows as f32 / 100.0) * 1.35 * w_s)
            } else {
                1.0
            };
            let gain = gain_h * gain_s;
            lr *= gain;
            lg *= gain;
            lb *= gain;
        }

        if adj.whites.abs() >= 1e-6 || adj.blacks.abs() >= 1e-6 {
            let y2 = (0.2126 * lr + 0.7152 * lg + 0.0722 * lb).max(1e-6);
            let white_mask = smoothstep(0.15, 0.65, y2);
            let gain_w = if adj.whites.abs() >= 1e-6 {
                2.0_f32.powf((adj.whites as f32 / 100.0) * 1.10 * white_mask)
            } else {
                1.0
            };
            let b_off = if adj.blacks.abs() >= 1e-6 {
                let black_mask = (1.0 - (y2 / 0.18).clamp(0.0, 1.0)).powi(2);
                (adj.blacks as f32 / 100.0) * 0.045 * black_mask
            } else {
                0.0
            };
            lr = (lr * gain_w + b_off).max(0.0);
            lg = (lg * gain_w + b_off).max(0.0);
            lb = (lb * gain_w + b_off).max(0.0);
        }

        if adj.contrast.abs() >= 1e-6 {
            let y_c = (0.2126 * lr + 0.7152 * lg + 0.0722 * lb).max(1e-6);
            let c_norm = adj.contrast as f32 / 100.0;
            let pow_c = if c_norm >= 0.0 {
                1.0 + c_norm * 0.65
            } else {
                1.0 / (1.0 + (-c_norm) * 0.55)
            };
            let y_out = 0.18 * (y_c / 0.18).powf(pow_c);
            let scale = y_out / y_c;
            lr *= scale;
            lg *= scale;
            lb *= scale;
        }

        let peak = lr.max(lg).max(lb);
        if p.h_lin > 1.0001 && peak > 0.72 {
            const K_LIN: f32 = 0.72;
            const M_LIN: f32 = 0.28;
            let w = (p.h_lin - K_LIN).max(M_LIN);
            let a = 1.0 - M_LIN / w;
            let u = peak - K_LIN;
            let peak_out = (K_LIN + (M_LIN * u) / (M_LIN + a * u)).min(1.0);
            let ratio = peak_out / peak;
            lr *= ratio;
            lg *= ratio;
            lb *= ratio;
            if peak > 1.0 {
                let d = smoothstep(1.0, 3.5, peak) * 0.55;
                lr += (peak_out - lr) * d;
                lg += (peak_out - lg) * d;
                lb += (peak_out - lb) * d;
            }
        }

        r = linear_to_srgb(lr.max(0.0));
        g = linear_to_srgb(lg.max(0.0));
        b = linear_to_srgb(lb.max(0.0));
    } else {
        r = r.clamp(0.0, 1.0);
        g = g.clamp(0.0, 1.0);
        b = b.clamp(0.0, 1.0);
    }

    // 2. Local Atmospheric Koschmieder DCP Dehaze (1:1 parity with WebGL2 spatialPassHelpers.glsl.ts:641-656)
    if adj.dehaze.abs() >= 1e-6 {
        let dh = (adj.dehaze as f32) / 100.0;
        let min_c = r.min(g.min(b));
        let min_b = match spatial.dehaze_blur {
            Some((br, bg, bb)) => br.min(bg.min(bb)),
            None => min_c,
        };
        let j_dark = mix(min_c, min_b, 0.35);
        if dh > 0.0 {
            const ATM_A: f32 = 0.96;
            let t = (1.0 - 0.72 * dh * (j_dark / ATM_A)).clamp(0.24, 1.0);
            let rr = ((r - ATM_A) / t + ATM_A).clamp(0.0, 1.0);
            let rg = ((g - ATM_A) / t + ATM_A).clamp(0.0, 1.0);
            let rb = ((b - ATM_A) / t + ATM_A).clamp(0.0, 1.0);
            let lum = 0.2126 * rr + 0.7152 * rg + 0.0722 * rb;
            let sat = 1.0 + dh * 0.16;
            r = (lum + (rr - lum) * sat).clamp(0.0, 1.0);
            g = (lum + (rg - lum) * sat).clamp(0.0, 1.0);
            b = (lum + (rb - lum) * sat).clamp(0.0, 1.0);
        } else {
            let haze_amt = (-dh * 0.65 * (0.45 + 0.55 * (1.0 - j_dark))).clamp(0.0, 0.72);
            r = mix(r, 0.94, haze_amt).clamp(0.0, 1.0);
            g = mix(g, 0.94, haze_amt).clamp(0.0, 1.0);
            b = mix(b, 0.94, haze_amt).clamp(0.0, 1.0);
        }
    }

    // 3. Local Hue Shift (-180..=180 deg)
    if adj.hue_shift.abs() >= 1e-6 {
        let (h, s, l) = rgb_to_hsl(r, g, b);
        if s > 1e-5 {
            let h_new = (h + adj.hue_shift as f32).rem_euclid(360.0);
            (r, g, b) = hsl_to_rgb(h_new, s, l);
        }
    }

    // 4. Local Vibrance (skin-protected v2)
    if adj.vibrance.abs() >= 1e-6 {
        let sat = r.max(g.max(b)) - r.min(g.min(b));
        let vib_norm = (adj.vibrance as f32) / 100.0;
        let vib_amt = if vib_norm > 0.0 {
            let skin_protect = if sat > 1e-6 {
                let (h_deg, _, _) = rgb_to_hsl(r, g, b);
                let d_skin = angular_dist_deg(h_deg, 24.0);
                1.0 - smoothstep(14.0, 34.0, d_skin)
            } else {
                0.0
            };
            vib_norm * (1.0 - sat) * (1.0 - 0.72 * skin_protect)
        } else {
            vib_norm * (1.0 - sat * 0.5)
        };
        let vib_scale = 1.0 + vib_amt;
        let lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        r = (lum + (r - lum) * vib_scale).clamp(0.0, 1.0);
        g = (lum + (g - lum) * vib_scale).clamp(0.0, 1.0);
        b = (lum + (b - lum) * vib_scale).clamp(0.0, 1.0);
    }

    // 5. Local Saturation
    if adj.saturation.abs() >= 1e-6 {
        let lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        let sat_scale = 1.0 + ((adj.saturation as f32) / 100.0);
        r = (lum + (r - lum) * sat_scale).clamp(0.0, 1.0);
        g = (lum + (g - lum) * sat_scale).clamp(0.0, 1.0);
        b = (lum + (b - lum) * sat_scale).clamp(0.0, 1.0);
    }

    // 6. Local Clarity
    if let Some((hp_r, hp_g, hp_b)) = spatial.clarity_hp {
        if adj.clarity.abs() >= 1e-6 {
            let lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
            let gain = ((adj.clarity as f32) / 100.0) * 0.85 * (4.0 * lum * (1.0 - lum));
            r = (r + hp_r * gain).clamp(0.0, 1.0);
            g = (g + hp_g * gain).clamp(0.0, 1.0);
            b = (b + hp_b * gain).clamp(0.0, 1.0);
        }
    }

    // 7. Local Band-Pass Edge-Aware Texture
    if let Some((blur1, blur2)) = spatial.texture_blurs {
        if adj.texture.abs() >= 1e-6 {
            (r, g, b) = apply_texture_v2_px(r, g, b, blur1, blur2, adj.texture as f32);
        }
    }

    // 8. Local Sharpness
    if let Some((hp_r, hp_g, hp_b)) = spatial.sharpness_hp {
        if adj.sharpness > 0.0 {
            let gain = ((adj.sharpness as f32) / 100.0) * 1.2;
            r = (r + hp_r * gain).clamp(0.0, 1.0);
            g = (g + hp_g * gain).clamp(0.0, 1.0);
            b = (b + hp_b * gain).clamp(0.0, 1.0);
        }
    }

    (r.clamp(0.0, 1.0), g.clamp(0.0, 1.0), b.clamp(0.0, 1.0))
}

#[inline]
fn apply_local_mask_adjustments_v1(
    r_in: f32,
    g_in: f32,
    b_in: f32,
    adj: &MaskAdjustments,
    clarity_hp: Option<(f32, f32, f32)>,
    sharpness_hp: Option<(f32, f32, f32)>,
) -> (f32, f32, f32) {
    let t = (adj.temperature as f32) / 100.0;
    let g_shift = (adj.tint as f32) / 100.0;
    let mut r = r_in * (1.0 + t * 0.25 + g_shift * 0.05);
    let mut g = g_in * (1.0 - g_shift * 0.20);
    let mut b = b_in * (1.0 - t * 0.25 + g_shift * 0.05);

    if adj.exposure.abs() >= 1e-6 {
        let exp_gain = 2.0_f32.powf((adj.exposure as f32) / 2.2);
        r = (r.max(0.0) * exp_gain).clamp(0.0, 1.0);
        g = (g.max(0.0) * exp_gain).clamp(0.0, 1.0);
        b = (b.max(0.0) * exp_gain).clamp(0.0, 1.0);
    } else {
        r = r.clamp(0.0, 1.0);
        g = g.clamp(0.0, 1.0);
        b = b.clamp(0.0, 1.0);
    }

    if adj.contrast.abs() >= 1e-6 {
        let factor = ((adj.contrast as f32) / 100.0) * 0.5;
        r = ((r - 0.5) * (1.0 + factor) + 0.5).clamp(0.0, 1.0);
        g = ((g - 0.5) * (1.0 + factor) + 0.5).clamp(0.0, 1.0);
        b = ((b - 0.5) * (1.0 + factor) + 0.5).clamp(0.0, 1.0);
    }

    if adj.highlights.abs() >= 1e-6 || adj.shadows.abs() >= 1e-6 {
        let lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        let delta = ((adj.shadows as f32) / 100.0) * 0.45 * (1.0 - lum).powi(2)
            + ((adj.highlights as f32) / 100.0) * 0.45 * lum.powi(2);
        r = (r + delta).clamp(0.0, 1.0);
        g = (g + delta).clamp(0.0, 1.0);
        b = (b + delta).clamp(0.0, 1.0);
    }

    if adj.saturation.abs() >= 1e-6 {
        let lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        let sat_scale = 1.0 + ((adj.saturation as f32) / 100.0);
        r = (lum + (r - lum) * sat_scale).clamp(0.0, 1.0);
        g = (lum + (g - lum) * sat_scale).clamp(0.0, 1.0);
        b = (lum + (b - lum) * sat_scale).clamp(0.0, 1.0);
    }

    if let Some((hp_r, hp_g, hp_b)) = clarity_hp {
        if adj.clarity.abs() >= 1e-6 {
            let lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
            let gain = ((adj.clarity as f32) / 100.0) * 0.85 * (4.0 * lum * (1.0 - lum));
            r = (r + hp_r * gain).clamp(0.0, 1.0);
            g = (g + hp_g * gain).clamp(0.0, 1.0);
            b = (b + hp_b * gain).clamp(0.0, 1.0);
        }
    }

    if let Some((hp_r, hp_g, hp_b)) = sharpness_hp {
        if adj.sharpness > 0.0 {
            let gain = ((adj.sharpness as f32) / 100.0) * 1.2;
            r = (r + hp_r * gain).clamp(0.0, 1.0);
            g = (g + hp_g * gain).clamp(0.0, 1.0);
            b = (b + hp_b * gain).clamp(0.0, 1.0);
        }
    }

    (r.clamp(0.0, 1.0), g.clamp(0.0, 1.0), b.clamp(0.0, 1.0))
}

pub(crate) fn mask_reads_pixel_rgb(m: &MaskLayer) -> bool {
    matches!(m.mask_type, MaskType::Luminance | MaskType::ColorRange)
        || m.intersect.mode != MaskIntersectMode::None
        || m.sub_masks
            .iter()
            .take(MAX_SUB_MASKS)
            .any(|s| matches!(s.mask_type, MaskSubType::Luminance | MaskSubType::ColorRange))
}
