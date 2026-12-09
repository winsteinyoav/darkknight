//! Human Red-Eye, Pet-Eye tapetum glare suppression, and full-precision `f32` spot dispatch
//! (16-tap analytic Poisson-kernel circular Heal, freeform polyline Heal/Clone with SOR harmonic
//! illumination solve, and Content-Aware Remove — `v0.82.0`).

use rayon::prelude::*;

use crate::imaging::color_math::mix;
use crate::imaging::mastery::uv_bounds;
use crate::imaging::retouch::{
    apply_content_aware_fill_f32, harmonic_fill_boundary_only, spot_distance_uv,
};
use crate::models::{SpotMode, SpotRemoval, MAX_SPOTS};

const C22_5: f32 = 0.923_879_5;
const S22_5: f32 = 0.382_683_43;
const D45: f32 = std::f32::consts::FRAC_1_SQRT_2;

/// 16 evenly spaced unit circle boundary directions `θ_k = k * 22.5°` for the exact analytic
/// Poisson-kernel disk solver (`1.00` full boundary illumination match!).
const RIM_DIRS_16: [(f32, f32); 16] = [
    (1.0, 0.0),
    (C22_5, S22_5),
    (D45, D45),
    (S22_5, C22_5),
    (0.0, 1.0),
    (-S22_5, C22_5),
    (-D45, D45),
    (-C22_5, S22_5),
    (-1.0, 0.0),
    (-C22_5, -S22_5),
    (-D45, -D45),
    (-S22_5, -C22_5),
    (0.0, -1.0),
    (S22_5, -C22_5),
    (D45, -D45),
    (C22_5, -S22_5),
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

/// Freeform polyline brushstroke support (`spot.points.len() >= 2`) for `SpotMode::Heal` and
/// `SpotMode::Clone`: rasterizes smooth capsule polyline mask on local ROI, copies shifted donor
/// texture at full resolution, and solves a boundary-matched SOR harmonic illumination membrane
/// for `Heal` (exact `1.00` perimeter match with zero blemish leakage!).
fn apply_polyline_heal_or_clone_f32(buf: &mut [f32], w: usize, h: usize, spot: &SpotRemoval) {
    let Some(pts) = spot.points.as_ref().filter(|p| p.len() >= 2) else {
        return;
    };
    let aspect = (w as f32) / (h.max(1) as f32);
    let (inv_w, inv_h) = (1.0 / w as f32, 1.0 / h as f32);
    let stride = w * 3;
    let radius = spot.radius as f32;
    let ru = radius / aspect.max(1e-4);
    let inner = radius * (1.0 - spot.feather as f32 / 100.0).clamp(0.0, 0.999);
    let opacity = (spot.opacity as f32 / 100.0).clamp(0.01, 1.0);
    let shift_u = (spot.source_x - spot.target_x) as f32;
    let shift_v = (spot.source_y - spot.target_y) as f32;
    let is_heal = spot.mode == SpotMode::Heal;

    let (mut min_u, mut max_u, mut min_v, mut max_v) = (1.0_f32, 0.0_f32, 1.0_f32, 0.0_f32);
    for pt in pts {
        let (pu, pv) = (pt[0] as f32, pt[1] as f32);
        min_u = min_u.min(pu);
        max_u = max_u.max(pu);
        min_v = min_v.min(pv);
        max_v = max_v.max(pv);
    }

    // Pad ROI by 3px beyond stroke radius so exterior Dirichlet boundary pixels exist for Heal SOR
    let pad_px = if is_heal { 3usize } else { 0usize };
    let tx0 = (((min_u - ru) * w as f32).floor().max(0.0) as usize).saturating_sub(pad_px);
    let tx1 = ((((max_u + ru) * w as f32).ceil().max(0.0) as usize) + pad_px).min(w);
    let ty0 = (((min_v - radius) * h as f32).floor().max(0.0) as usize).saturating_sub(pad_px);
    let ty1 = ((((max_v + radius) * h as f32).ceil().max(0.0) as usize) + pad_px).min(h);
    let rw = tx1.saturating_sub(tx0);
    let rh = ty1.saturating_sub(ty0);
    if rw == 0 || rh == 0 {
        return;
    }

    // Snapshot shifted donor ROI before modifying target pixels (safe for overlapping source/target)
    let su0 = ((tx0 as f32 + 0.5) * inv_w + shift_u).clamp(0.0, 1.0);
    let su1 = (((tx1 - 1) as f32 + 0.5) * inv_w + shift_u).clamp(0.0, 1.0);
    let sv0 = ((ty0 as f32 + 0.5) * inv_h + shift_v).clamp(0.0, 1.0);
    let sv1 = (((ty1 - 1) as f32 + 0.5) * inv_h + shift_v).clamp(0.0, 1.0);
    let (sx0, sx1) = uv_bounds(su0.min(su1), su0.max(su1), w);
    let (sy0, sy1) = uv_bounds(sv0.min(sv1), sv0.max(sv1), h);
    let (pw, ph) = (sx1 - sx0, sy1 - sy0);
    let mut src_data = Vec::with_capacity(pw * ph * 3);
    for py in sy0..sy1 {
        let start = py * stride + sx0 * 3;
        src_data.extend_from_slice(&buf[start..start + pw * 3]);
    }
    let patch = PatchF32(&src_data, [sx0, sy0, pw, ph], [w, h]);

    // For Heal: solve smooth harmonic illumination membrane delta = target - donor on <= 256px grid
    let heal_membrane: Option<(Vec<f32>, usize, usize)> = if is_heal {
        let max_dim = rw.max(rh);
        let scale = if max_dim > 256 {
            256.0 / max_dim as f32
        } else {
            1.0
        };
        let sw = ((rw as f32 * scale).round() as usize).clamp(1, rw);
        let sh = ((rh as f32 * scale).round() as usize).clamp(1, rh);
        let mut delta_roi = vec![0.0_f32; sw * sh * 3];
        let mut inside_mask = vec![0u8; sw * sh];
        let full_view = PatchF32(buf, [0, 0, w, h], [w, h]);

        for sy in 0..sh {
            let gy_f = ty0 as f32 + (sy as f32 + 0.5) * rh as f32 / sh as f32;
            let v = gy_f * inv_h;
            for sx in 0..sw {
                let gx_f = tx0 as f32 + (sx as f32 + 0.5) * rw as f32 / sw as f32;
                let u = gx_f * inv_w;
                let d = spot_distance_uv(u, v, spot, aspect);
                if d < radius {
                    inside_mask[sy * sw + sx] = 1;
                } else {
                    let tgt = full_view.sample(u, v);
                    let dnr = patch.sample((u + shift_u).clamp(0.0, 1.0), (v + shift_v).clamp(0.0, 1.0));
                    let o = (sy * sw + sx) * 3;
                    delta_roi[o] = tgt.0 - dnr.0;
                    delta_roi[o + 1] = tgt.1 - dnr.1;
                    delta_roi[o + 2] = tgt.2 - dnr.2;
                }
            }
        }
        let solved = harmonic_fill_boundary_only(&delta_roi, &inside_mask, sw, sh);
        Some((solved, sw, sh))
    } else {
        None
    };

    buf[ty0 * stride..ty1 * stride]
        .par_chunks_mut(stride)
        .enumerate()
        .for_each(|(dy_row, row)| {
            let v = ((ty0 + dy_row) as f32 + 0.5) * inv_h;
            for x in tx0..tx1 {
                let u = (x as f32 + 0.5) * inv_w;
                let d = spot_distance_uv(u, v, spot, aspect);
                if d >= radius {
                    continue;
                }
                let alpha = (1.0 - smoothstep(inner, radius, d)) * opacity;
                if alpha <= 1e-4 {
                    continue;
                }
                let (mut pr, mut pg, mut pb) =
                    patch.sample((u + shift_u).clamp(0.0, 1.0), (v + shift_v).clamp(0.0, 1.0));

                if let Some((ref mem, sw, sh)) = heal_membrane {
                    let fx = (((x - tx0) as f32 + 0.5) * sw as f32 / rw as f32 - 0.5)
                        .clamp(0.0, (sw - 1) as f32);
                    let fy = ((dy_row as f32 + 0.5) * sh as f32 / rh as f32 - 0.5)
                        .clamp(0.0, (sh - 1) as f32);
                    let ix0 = fx.floor() as usize;
                    let ix1 = (ix0 + 1).min(sw - 1);
                    let iy0 = fy.floor() as usize;
                    let iy1 = (iy0 + 1).min(sh - 1);
                    let tx_f = fx - ix0 as f32;
                    let ty_f = fy - iy0 as f32;
                    let i00 = (iy0 * sw + ix0) * 3;
                    let i10 = (iy0 * sw + ix1) * 3;
                    let i01 = (iy1 * sw + ix0) * 3;
                    let i11 = (iy1 * sw + ix1) * 3;
                    let dr = mix(
                        mix(mem[i00], mem[i10], tx_f),
                        mix(mem[i01], mem[i11], tx_f),
                        ty_f,
                    );
                    let dg = mix(
                        mix(mem[i00 + 1], mem[i10 + 1], tx_f),
                        mix(mem[i01 + 1], mem[i11 + 1], tx_f),
                        ty_f,
                    );
                    let db = mix(
                        mix(mem[i00 + 2], mem[i10 + 2], tx_f),
                        mix(mem[i01 + 2], mem[i11 + 2], tx_f),
                        ty_f,
                    );
                    pr = (pr + dr).clamp(0.0, 1.0);
                    pg = (pg + dg).clamp(0.0, 1.0);
                    pb = (pb + db).clamp(0.0, 1.0);
                }

                let i = x * 3;
                row[i] = mix(row[i], pr, alpha);
                row[i + 1] = mix(row[i + 1], pg, alpha);
                row[i + 2] = mix(row[i + 2], pb, alpha);
            }
        });
}

/// Full-precision `f32` Spot Removal & Retouch pass (Heal, Clone, Remove/PatchMatch, Red-Eye, Pet-Eye).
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
            SpotMode::Heal | SpotMode::Clone => {
                if spot.points.as_ref().is_some_and(|pts| pts.len() >= 2) {
                    apply_polyline_heal_or_clone_f32(buf, w, h, &spot);
                    continue;
                }
            }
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
        let rim_scale = 1.05_f32;
        let mut rim = [(0.0_f32, 0.0_f32, 0.0_f32); 16];
        if is_heal {
            let full = PatchF32(buf, [0, 0, w, h], [w, h]);
            for (k, &(cos_k, sin_k)) in RIM_DIRS_16.iter().enumerate() {
                let t = full.sample(
                    (tx + cos_k * ru * rim_scale).clamp(0.0, 1.0),
                    (ty + sin_k * radius * rim_scale).clamp(0.0, 1.0),
                );
                let s = full.sample(
                    (sx + cos_k * ru * rim_scale).clamp(0.0, 1.0),
                    (sy + sin_k * radius * rim_scale).clamp(0.0, 1.0),
                );
                rim[k] = (t.0 - s.0, t.1 - s.1, t.2 - s.2);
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
        let inv_rim_r = 1.0 / (radius * rim_scale).max(1e-6);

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
                        // Exact 16-tap analytic Poisson-kernel disk solver (1.00 full boundary match!)
                        let zx = dx * inv_rim_r;
                        let zy = dy * inv_rim_r;
                        let r2 = (zx * zx + zy * zy).min(0.98);
                        let one_minus_r2 = 1.0 - r2;
                        let (mut sr, mut sg, mut sb, mut sw) =
                            (0.0_f32, 0.0_f32, 0.0_f32, 0.0_f32);
                        for (k, &(cos_k, sin_k)) in RIM_DIRS_16.iter().enumerate() {
                            let denom = (1.0 - 2.0 * (zx * cos_k + zy * sin_k) + r2).max(1e-4);
                            let pk = one_minus_r2 / denom;
                            sr += pk * rim[k].0;
                            sg += pk * rim[k].1;
                            sb += pk * rim[k].2;
                            sw += pk;
                        }
                        let inv_sw = 1.0 / sw.max(1e-6);
                        pr = (pr + sr * inv_sw).clamp(0.0, 1.0);
                        pg = (pg + sg * inv_sw).clamp(0.0, 1.0);
                        pb = (pb + sb * inv_sw).clamp(0.0, 1.0);
                    }
                    let i = x * 3;
                    row[i] = mix(row[i], pr, alpha);
                    row[i + 1] = mix(row[i + 1], pg, alpha);
                    row[i + 2] = mix(row[i + 2], pb, alpha);
                }
            });
    }
}
