use base64::{engine::general_purpose::STANDARD as BASE64_STD, Engine as _};
use rayon::prelude::*;

use crate::imaging::color_math::{mix, smoothstep};
use crate::imaging::pipeline::{sample_cross_blur, sharpness_radius_px, spatial_radius_px};
use crate::models::{
    MaskAdjustments, MaskAlphaMap, MaskIntersectMode, MaskLayer, MaskType, MAX_ALPHA_MAP_DIM,
    MAX_BRUSH_STROKES, MAX_MASK_LAYERS,
};

const INV_255: f32 = 1.0 / 255.0;
const ALPHA_EPSILON: f32 = 0.001;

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
        if w < 2
            || h < 2
            || w > MAX_ALPHA_MAP_DIM as usize
            || h > MAX_ALPHA_MAP_DIM as usize
        {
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

#[inline]
fn to_u8(v: f32) -> u8 {
    (v.clamp(0.0, 1.0) * 255.0).round() as u8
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
fn evaluate_mask_alpha_cached(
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

    let alpha_primary = (if mask.inverted {
        1.0 - raw_alpha
    } else {
        raw_alpha
    })
    .clamp(0.0, 1.0);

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
    (alpha_primary * alpha_intersect * density).clamp(0.0, 1.0)
}

/// Applies the 9 local mask adjustments to a normalized RGB triple in `[0.0, 1.0]`.
/// Matches Sprint 5 Section 4.2 and Sprint 1/3/4/S6.5 global adjustment math.
#[inline]
pub fn apply_local_mask_adjustments(
    r_in: f32,
    g_in: f32,
    b_in: f32,
    adj: &MaskAdjustments,
    high_pass: Option<(f32, f32, f32)>,
) -> (f32, f32, f32) {
    apply_local_mask_adjustments_split(r_in, g_in, b_in, adj, high_pass, high_pass)
}

#[inline]
fn apply_local_mask_adjustments_split(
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

fn apply_point_mask_batch(
    raw: &mut [u8],
    base_rgb_src: Option<&[u8]>,
    w: usize,
    h: usize,
    ch: usize,
    batch: &[(MaskLayer, Option<DecodedAlphaMap>)],
) {
    let stride = w * ch;
    let inv_w = 1.0 / (w as f32);
    let inv_h = 1.0 / (h as f32);
    let aspect = (w as f32) / (h as f32).max(1.0);

    raw.par_chunks_mut(stride).enumerate().for_each(|(y, row)| {
        let v = (y as f32 + 0.5) * inv_h;
        let base_row = base_rgb_src.map(|s| &s[y * stride..(y + 1) * stride]);
        for x in 0..w {
            let u = (x as f32 + 0.5) * inv_w;
            let i = x * ch;
            let mut r = row[i] as f32 * INV_255;
            let mut g = row[i + 1] as f32 * INV_255;
            let mut b = row[i + 2] as f32 * INV_255;
            let (base_r, base_g, base_b) = match base_row {
                Some(br) => (
                    br[i] as f32 * INV_255,
                    br[i + 1] as f32 * INV_255,
                    br[i + 2] as f32 * INV_255,
                ),
                None => (r, g, b),
            };
            let mut touched = false;

            for (mask, decoded) in batch {
                let alpha = evaluate_mask_alpha_cached(
                    mask,
                    decoded.as_ref(),
                    u,
                    v,
                    (base_r, base_g, base_b),
                    aspect,
                );
                if alpha <= ALPHA_EPSILON {
                    continue;
                }
                let (ar, ag, ab) = apply_local_mask_adjustments(r, g, b, &mask.adjustments, None);
                r = mix(r, ar, alpha);
                g = mix(g, ag, alpha);
                b = mix(b, ab, alpha);
                touched = true;
            }

            if touched {
                row[i] = to_u8(r);
                row[i + 1] = to_u8(g);
                row[i + 2] = to_u8(b);
            }
        }
    });
}

fn apply_spatial_mask(
    raw: &mut [u8],
    base_rgb_src: Option<&[u8]>,
    w: usize,
    h: usize,
    ch: usize,
    mask: &MaskLayer,
    decoded: Option<&DecodedAlphaMap>,
) {
    let stride = w * ch;
    let inv_w = 1.0 / (w as f32);
    let inv_h = 1.0 / (h as f32);
    let aspect = (w as f32) / (h as f32).max(1.0);
    let clarity_radius = spatial_radius_px(w, h);
    let sharp_radius = sharpness_radius_px(w, h);
    let has_clarity = mask.adjustments.clarity.abs() >= 1e-6;
    let has_sharpness = mask.adjustments.sharpness > 0.0;
    let (w_max, h_max) = (w - 1, h - 1);
    let src = raw.to_vec();

    raw.par_chunks_mut(stride)
        .enumerate()
        .for_each(|(y, dst_row)| {
            let v = (y as f32 + 0.5) * inv_h;
            let row = y * stride;
            let cl_row_up = y.saturating_sub(clarity_radius) * stride;
            let cl_row_dn = (y + clarity_radius).min(h_max) * stride;
            let sh_row_up = y.saturating_sub(sharp_radius) * stride;
            let sh_row_dn = (y + sharp_radius).min(h_max) * stride;

            for x in 0..w {
                let i = x * ch;
                let r = src[row + i] as f32 * INV_255;
                let g = src[row + i + 1] as f32 * INV_255;
                let b = src[row + i + 2] as f32 * INV_255;
                let (base_r, base_g, base_b) = match base_rgb_src {
                    Some(br) => (
                        br[row + i] as f32 * INV_255,
                        br[row + i + 1] as f32 * INV_255,
                        br[row + i + 2] as f32 * INV_255,
                    ),
                    None => (r, g, b),
                };
                let u = (x as f32 + 0.5) * inv_w;

                let alpha = evaluate_mask_alpha_cached(
                    mask,
                    decoded,
                    u,
                    v,
                    (base_r, base_g, base_b),
                    aspect,
                );
                if alpha <= ALPHA_EPSILON {
                    continue;
                }

                let clarity_hp = if has_clarity {
                    let il = x.saturating_sub(clarity_radius) * ch;
                    let ir = (x + clarity_radius).min(w_max) * ch;
                    let (br, bg, bb) =
                        sample_cross_blur(&src, row, cl_row_up, cl_row_dn, i, il, ir);
                    Some((r - br, g - bg, b - bb))
                } else {
                    None
                };

                let sharpness_hp = if has_sharpness {
                    if sharp_radius == clarity_radius && clarity_hp.is_some() {
                        clarity_hp
                    } else {
                        let il = x.saturating_sub(sharp_radius) * ch;
                        let ir = (x + sharp_radius).min(w_max) * ch;
                        let (br, bg, bb) =
                            sample_cross_blur(&src, row, sh_row_up, sh_row_dn, i, il, ir);
                        Some((r - br, g - bg, b - bb))
                    }
                } else {
                    None
                };

                let (ar, ag, ab) = apply_local_mask_adjustments_split(
                    r,
                    g,
                    b,
                    &mask.adjustments,
                    clarity_hp,
                    sharpness_hp,
                );

                dst_row[i] = to_u8(mix(r, ar, alpha));
                dst_row[i + 1] = to_u8(mix(g, ag, alpha));
                dst_row[i + 2] = to_u8(mix(b, ab, alpha));
            }
        });
}

fn mask_reads_pixel_rgb(m: &MaskLayer) -> bool {
    matches!(m.mask_type, MaskType::Luminance | MaskType::ColorRange)
        || m.intersect.mode != MaskIntersectMode::None
}

/// Applies up to `MAX_MASK_LAYERS` (8) enabled local adjustment masks sequentially in-place
/// via `rayon`, operating in post-crop normalized UV coordinates. Never renders display-only
/// overlays (such as the Ruby-Red mask preview overlay).
pub fn apply_masks_in_place(raw: &mut [u8], w: usize, h: usize, ch: usize, masks: &[MaskLayer]) {
    let total = match w.checked_mul(h).and_then(|n| n.checked_mul(ch)) {
        Some(n) if n > 0 => n,
        _ => return,
    };
    if ch < 3 || raw.len() < total || masks.is_empty() {
        return;
    }
    let buf = &mut raw[..total];

    let active: Vec<(MaskLayer, Option<DecodedAlphaMap>)> = masks
        .iter()
        .take(MAX_MASK_LAYERS)
        .filter(|m| m.enabled)
        .map(MaskLayer::clamped)
        .filter(|m| !m.adjustments.is_identity())
        .map(|m| {
            let dec = if m.mask_type == MaskType::AlphaMap {
                m.alpha_map.as_ref().and_then(DecodedAlphaMap::decode)
            } else {
                None
            };
            (m, dec)
        })
        .collect();

    if active.is_empty() {
        return;
    }

    // Preserve pre-mask RGB snapshot when multiple passes exist and any later mask reads RGB
    let needs_stable_snapshot =
        active.len() > 1 && active.iter().skip(1).any(|(m, _)| mask_reads_pixel_rgb(m));
    let base_snapshot = if needs_stable_snapshot {
        Some(buf.to_vec())
    } else {
        None
    };

    let mut idx = 0;
    while idx < active.len() {
        if active[idx].0.adjustments.has_spatial_edits() {
            apply_spatial_mask(
                buf,
                base_snapshot.as_deref(),
                w,
                h,
                ch,
                &active[idx].0,
                active[idx].1.as_ref(),
            );
            idx += 1;
        } else {
            let start = idx;
            while idx < active.len() && !active[idx].0.adjustments.has_spatial_edits() {
                idx += 1;
            }
            apply_point_mask_batch(buf, base_snapshot.as_deref(), w, h, ch, &active[start..idx]);
        }
    }
}
