//! Human Red-Eye, Pet-Eye tapetum glare suppression, and full-precision `f32` spot dispatch (`v0.51.0`).

use rayon::prelude::*;

use crate::imaging::color_math::mix;
use crate::imaging::mastery::uv_bounds;
use crate::imaging::retouch::apply_content_aware_fill_f32;
use crate::models::{SpotMode, SpotRemoval, MAX_SPOTS};

const RIM_DIRS: [(f32, f32); 8] = [
    (1.0, 0.0),
    (0.707_106_77, 0.707_106_77),
    (0.0, 1.0),
    (-0.707_106_77, 0.707_106_77),
    (-1.0, 0.0),
    (-0.707_106_77, -0.707_106_77),
    (0.0, -1.0),
    (0.707_106_77, -0.707_106_77),
];

#[inline]
fn smoothstep(e0: f32, e1: f32, x: f32) -> f32 {
    let t = ((x - e0) / (e1 - e0).max(1e-6)).clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

/// Human Red-Eye removal in `f32` RGB: desaturates crimson flash reflection inside the pupil
/// while preserving white specular catchlights and natural iris color.
pub fn apply_redeye_f32(buf: &mut [f32], w: usize, h: usize, spot: &SpotRemoval) {
    let aspect = (w as f32) / (h.max(1) as f32);
    let (tx, ty) = (spot.target_x as f32, spot.target_y as f32);
    let radius = spot.radius as f32;
    let ru = radius / aspect.max(1e-4);
    let inner = radius * (1.0 - spot.feather as f32 / 100.0).clamp(0.0, 0.999);
    let opacity = (spot.opacity as f32 / 100.0).clamp(0.01, 1.0);
    let darken = (spot.eye_darken.unwrap_or(55.0) as f32 / 100.0).clamp(0.0, 1.0);
    let dark_gain = mix(0.85, 0.25, darken);

    let tx0 = ((tx - ru) * w as f32).floor().max(0.0) as usize;
    let tx1 = (((tx + ru) * w as f32).ceil().max(0.0) as usize).min(w);
    let ty0 = ((ty - radius) * h as f32).floor().max(0.0) as usize;
    let ty1 = (((ty + radius) * h as f32).ceil().max(0.0) as usize).min(h);
    if tx0 >= tx1 || ty0 >= ty1 {
        return;
    }

    let stride = w * 3;
    let (inv_w, inv_h) = (1.0 / w as f32, 1.0 / h as f32);
    buf[ty0 * stride..ty1 * stride]
        .par_chunks_mut(stride)
        .enumerate()
        .for_each(|(dy_row, row)| {
            let v = ((ty0 + dy_row) as f32 + 0.5) * inv_h;
            let dy = v - ty;
            for x in tx0..tx1 {
                let u = (x as f32 + 0.5) * inv_w;
                let dist = ((u - tx) * aspect).hypot(dy);
                if dist >= radius {
                    continue;
                }
                let radial = (1.0 - smoothstep(inner, radius, dist)) * opacity;
                let i = x * 3;
                let (r, g, b) = (row[i], row[i + 1], row[i + 2]);
                let min_c = r.min(g).min(b);
                if min_c > 0.78 {
                    continue;
                }
                let gb_max = g.max(b).max(1e-4);
                let red_ratio = r / gb_max;
                let red_excess = (r - gb_max).max(0.0);
                let red_mask =
                    smoothstep(1.18, 1.65, red_ratio) * smoothstep(0.04, 0.14, red_excess);
                let alpha = (radial * red_mask).clamp(0.0, 1.0);
                if alpha <= 1e-4 {
                    continue;
                }
                let neutral = (0.55 * g + 0.45 * b) * dark_gain;
                row[i] = mix(r, neutral, alpha);
                row[i + 1] = mix(g, g * mix(1.0, dark_gain, 0.55), alpha);
                row[i + 2] = mix(b, b * mix(1.0, dark_gain, 0.55), alpha);
            }
        });
}

/// Pet-Eye tapetum glare suppression in `f32` RGB: replaces bright green/yellow/blue/white
/// animal flash reflection with a natural dark pupil and optional subtle specular catchlight.
pub fn apply_peteye_f32(buf: &mut [f32], w: usize, h: usize, spot: &SpotRemoval) {
    let aspect = (w as f32) / (h.max(1) as f32);
    let (tx, ty) = (spot.target_x as f32, spot.target_y as f32);
    let radius = spot.radius as f32;
    let ru = radius / aspect.max(1e-4);
    let inner = radius * (1.0 - spot.feather as f32 / 100.0).clamp(0.0, 0.999);
    let opacity = (spot.opacity as f32 / 100.0).clamp(0.01, 1.0);
    let darken = (spot.eye_darken.unwrap_or(75.0) as f32 / 100.0).clamp(0.0, 1.0);
    let pupil_val = mix(0.14, 0.035, darken);
    let add_catchlight = spot.eye_catchlight.unwrap_or(true);

    let tx0 = ((tx - ru) * w as f32).floor().max(0.0) as usize;
    let tx1 = (((tx + ru) * w as f32).ceil().max(0.0) as usize).min(w);
    let ty0 = ((ty - radius) * h as f32).floor().max(0.0) as usize;
    let ty1 = (((ty + radius) * h as f32).ceil().max(0.0) as usize).min(h);
    if tx0 >= tx1 || ty0 >= ty1 {
        return;
    }

    let stride = w * 3;
    let (inv_w, inv_h) = (1.0 / w as f32, 1.0 / h as f32);
    let catch_x = tx - ru * 0.24;
    let catch_y = ty - radius * 0.24;
    let catch_r = (radius * 0.16).max(1e-4);

    buf[ty0 * stride..ty1 * stride]
        .par_chunks_mut(stride)
        .enumerate()
        .for_each(|(dy_row, row)| {
            let v = ((ty0 + dy_row) as f32 + 0.5) * inv_h;
            let dy = v - ty;
            for x in tx0..tx1 {
                let u = (x as f32 + 0.5) * inv_w;
                let dist = ((u - tx) * aspect).hypot(dy);
                if dist >= radius {
                    continue;
                }
                let radial = (1.0 - smoothstep(inner, radius, dist)) * opacity;
                let i = x * 3;
                let (r, g, b) = (row[i], row[i + 1], row[i + 2]);
                let luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
                let glare_mask = smoothstep(0.18, 0.36, luma);
                let alpha = (radial * glare_mask).clamp(0.0, 1.0);
                if alpha <= 1e-4 {
                    continue;
                }
                let mut pr = pupil_val;
                let mut pg = pupil_val;
                let mut pb = (pupil_val * 1.08).min(1.0);
                if add_catchlight {
                    let cd = ((u - catch_x) * aspect).hypot(v - catch_y);
                    if cd < catch_r {
                        let cw = 1.0 - smoothstep(catch_r * 0.2, catch_r, cd);
                        pr = mix(pr, 0.92, cw);
                        pg = mix(pg, 0.93, cw);
                        pb = mix(pb, 0.96, cw);
                    }
                }
                row[i] = mix(r, pr, alpha);
                row[i + 1] = mix(g, pg, alpha);
                row[i + 2] = mix(b, pb, alpha);
            }
        });
}

struct PatchF32<'a>(&'a [f32], [usize; 4], [usize; 2]);

impl PatchF32<'_> {
    #[inline]
    fn sample(&self, u: f32, v: f32) -> (f32, f32, f32) {
        let ([ox, oy, pw, ph], [w, h]) = (self.1, self.2);
        let sx = (u.clamp(0.0, 1.0) * w as f32 - 0.5).clamp(0.0, (w - 1) as f32);
        let sy = (v.clamp(0.0, 1.0) * h as f32 - 0.5).clamp(0.0, (h - 1) as f32);
        let (fx, fy) = (sx - sx.floor(), sy - sy.floor());
        let (ix, iy) = (sx.floor() as usize, sy.floor() as usize);
        let lx0 = ix.saturating_sub(ox).min(pw - 1);
        let lx1 = (ix + 1).saturating_sub(ox).min(pw - 1);
        let ly0 = iy.saturating_sub(oy).min(ph - 1);
        let ly1 = (iy + 1).saturating_sub(oy).min(ph - 1);
        let stride = pw * 3;
        let (i00, i10) = (ly0 * stride + lx0 * 3, ly0 * stride + lx1 * 3);
        let (i01, i11) = (ly1 * stride + lx0 * 3, ly1 * stride + lx1 * 3);
        let c = |k: usize| {
            mix(
                mix(self.0[i00 + k], self.0[i10 + k], fx),
                mix(self.0[i01 + k], self.0[i11 + k], fx),
                fy,
            )
        };
        (c(0), c(1), c(2))
    }
}

/// Full-precision `f32` Spot Removal & Retouch pass (Heal, Clone, Remove/PatchMatch, Red-Eye, Pet-Eye)
/// for 16-bit/RAW HDR exports (`v0.49.0` + `v0.51.0`).
pub fn apply_spots_in_place_f32(buf: &mut [f32], w: usize, h: usize, spots: &[SpotRemoval]) {
    let total = match w.checked_mul(h).and_then(|n| n.checked_mul(3)) {
        Some(n) if n > 0 => n,
        _ => return,
    };
    if buf.len() < total || spots.is_empty() {
        return;
    }
    let buf = &mut buf[..total];
    let (stride, inv_w, inv_h) = (w * 3, 1.0 / (w as f32), 1.0 / (h as f32));
    let aspect = (w as f32) / (h.max(1) as f32);

    for spot in spots.iter().take(MAX_SPOTS).map(SpotRemoval::clamped) {
        match spot.mode {
            SpotMode::Remove => {
                apply_content_aware_fill_f32(buf, w, h, &spot);
                continue;
            }
            SpotMode::Redeye => {
                apply_redeye_f32(buf, w, h, &spot);
                continue;
            }
            SpotMode::Peteye => {
                apply_peteye_f32(buf, w, h, &spot);
                continue;
            }
            SpotMode::Heal | SpotMode::Clone => {}
        }
        let (tx, ty) = (spot.target_x as f32, spot.target_y as f32);
        let (sx, sy) = (spot.source_x as f32, spot.source_y as f32);
        let radius = spot.radius as f32;
        let ru = radius / aspect.max(1e-4);
        let inner = radius * (1.0 - spot.feather as f32 / 100.0).clamp(0.0, 0.999);
        let opacity = (spot.opacity as f32 / 100.0).clamp(0.01, 1.0);

        let tx0 = ((tx - ru) * w as f32).floor().max(0.0) as usize;
        let tx1 = (((tx + ru) * w as f32).ceil().max(0.0) as usize).min(w);
        let ty0 = ((ty - radius) * h as f32).floor().max(0.0) as usize;
        let ty1 = (((ty + radius) * h as f32).ceil().max(0.0) as usize).min(h);
        if tx0 >= tx1 || ty0 >= ty1 {
            continue;
        }

        let is_heal = spot.mode == SpotMode::Heal;
        let mut rim = [(0.0_f32, 0.0_f32, 0.0_f32); 8];
        let mut rim_mean = (0.0_f32, 0.0_f32, 0.0_f32);
        if is_heal {
            let full = PatchF32(buf, [0, 0, w, h], [w, h]);
            for (k, &(cos_k, sin_k)) in RIM_DIRS.iter().enumerate() {
                let t = full.sample(
                    (tx + cos_k * ru * 1.05).clamp(0.0, 1.0),
                    (ty + sin_k * radius * 1.05).clamp(0.0, 1.0),
                );
                let s = full.sample(
                    (sx + cos_k * ru * 1.05).clamp(0.0, 1.0),
                    (sy + sin_k * radius * 1.05).clamp(0.0, 1.0),
                );
                rim[k] = (t.0 - s.0, t.1 - s.1, t.2 - s.2);
                rim_mean.0 += rim[k].0 * 0.125;
                rim_mean.1 += rim[k].1 * 0.125;
                rim_mean.2 += rim[k].2 * 0.125;
            }
        }

        let su0 = (sx + ((tx0 as f32 + 0.5) * inv_w - tx)).clamp(0.0, 1.0);
        let su1 = (sx + (((tx1 - 1) as f32 + 0.5) * inv_w - tx)).clamp(0.0, 1.0);
        let sv0 = (sy + ((ty0 as f32 + 0.5) * inv_h - ty)).clamp(0.0, 1.0);
        let sv1 = (sy + (((ty1 - 1) as f32 + 0.5) * inv_h - ty)).clamp(0.0, 1.0);
        let (sx0, sx1) = uv_bounds(su0, su1, w);
        let (sy0, sy1) = uv_bounds(sv0, sv1, h);
        let (pw, ph) = (sx1 - sx0, sy1 - sy0);
        let mut src_data = Vec::with_capacity(pw * ph * 3);
        for py in sy0..sy1 {
            let start = py * stride + sx0 * 3;
            src_data.extend_from_slice(&buf[start..start + pw * 3]);
        }
        let patch = PatchF32(&src_data, [sx0, sy0, pw, ph], [w, h]);

        buf[ty0 * stride..ty1 * stride]
            .par_chunks_mut(stride)
            .enumerate()
            .for_each(|(dy_row, row)| {
                let v = ((ty0 + dy_row) as f32 + 0.5) * inv_h;
                let dy = v - ty;
                for x in tx0..tx1 {
                    let u = (x as f32 + 0.5) * inv_w;
                    let dx = (u - tx) * aspect;
                    let dist = dx.hypot(dy);
                    if dist >= radius {
                        continue;
                    }
                    let alpha = (1.0 - smoothstep(inner, radius, dist)) * opacity;
                    if alpha <= 1e-4 {
                        continue;
                    }
                    let su = (sx + (u - tx)).clamp(0.0, 1.0);
                    let sv = (sy + (v - ty)).clamp(0.0, 1.0);
                    let (mut pr, mut pg, mut pb) = patch.sample(su, sv);
                    if is_heal {
                        let shift = if dist < 1e-4 {
                            rim_mean
                        } else {
                            let inv_d = 1.0 / dist;
                            let (dir_x, dir_y) = (dx * inv_d, dy * inv_d);
                            let (mut sr, mut sg, mut sb, mut sw) =
                                (0.0_f32, 0.0_f32, 0.0_f32, 0.0_f32);
                            for (k, &(cos_k, sin_k)) in RIM_DIRS.iter().enumerate() {
                                let wk =
                                    ((dir_x * cos_k + dir_y * sin_k).max(0.0) * 0.5 + 0.5).powi(2);
                                sr += wk * rim[k].0;
                                sg += wk * rim[k].1;
                                sb += wk * rim[k].2;
                                sw += wk;
                            }
                            let inv_sw = 1.0 / sw.max(1e-6);
                            (sr * inv_sw, sg * inv_sw, sb * inv_sw)
                        };
                        pr = (pr + shift.0 * 0.80).clamp(0.0, 1.0);
                        pg = (pg + shift.1 * 0.80).clamp(0.0, 1.0);
                        pb = (pb + shift.2 * 0.80).clamp(0.0, 1.0);
                    }
                    let i = x * 3;
                    row[i] = mix(row[i], pr, alpha);
                    row[i + 1] = mix(row[i + 1], pg, alpha);
                    row[i + 2] = mix(row[i + 2], pb, alpha);
                }
            });
    }
}
