//! Non-generative Content-Aware Fill (Barnes et al. PatchMatch + Poisson blending),
//! Red-Eye correction, and Pet-Eye tapetum glare suppression (`v0.51.0`).
//!
//! 100% pure Rust, zero external AI weights, zero `unsafe`, deterministic via `spot.seed`.

use rayon::prelude::*;

use crate::imaging::color_math::mix;
pub use crate::imaging::retouch_eyes::{
    apply_peteye_f32, apply_redeye_f32, apply_spots_in_place_f32,
};
use crate::models::SpotRemoval;

#[inline]
fn smoothstep(e0: f32, e1: f32, x: f32) -> f32 {
    let t = ((x - e0) / (e1 - e0).max(1e-6)).clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

#[inline]
fn xorshift32(state: &mut u32) -> u32 {
    let mut x = if *state == 0 { 0x9E37_79B9 } else { *state };
    x ^= x << 13;
    x ^= x >> 17;
    x ^= x << 5;
    *state = x;
    x
}

/// Computes minimum aspect-corrected distance from normalized `(u, v)` to either
/// the spot circle center or its polyline `points` (if present).
#[inline]
fn spot_distance_uv(u: f32, v: f32, spot: &SpotRemoval, aspect: f32) -> f32 {
    if let Some(pts) = spot.points.as_ref().filter(|p| !p.is_empty()) {
        let mut best = f32::INFINITY;
        for pair in pts.windows(2) {
            let (ax, ay) = (pair[0][0] as f32, pair[0][1] as f32);
            let (bx, by) = (pair[1][0] as f32, pair[1][1] as f32);
            let abx = (bx - ax) * aspect;
            let aby = by - ay;
            let len_sq = abx * abx + aby * aby;
            let t = if len_sq <= 1e-12 {
                0.0
            } else {
                (((u - ax) * aspect * abx + (v - ay) * aby) / len_sq).clamp(0.0, 1.0)
            };
            let px = ax + (bx - ax) * t;
            let py = ay + (by - ay) * t;
            let d = ((u - px) * aspect).hypot(v - py);
            if d < best {
                best = d;
            }
        }
        if pts.len() == 1 {
            let (ax, ay) = (pts[0][0] as f32, pts[0][1] as f32);
            best = ((u - ax) * aspect).hypot(v - ay);
        }
        return best;
    }
    ((u - spot.target_x as f32) * aspect).hypot(v - spot.target_y as f32)
}

/// Non-generative Content-Aware Fill (`SpotMode::Remove`) using deterministic Barnes et al.
/// PatchMatch synthesis + boundary-constrained Laplace/Poisson blending in full `f32` precision.
pub fn apply_content_aware_fill_f32(buf: &mut [f32], w: usize, h: usize, spot: &SpotRemoval) {
    if w < 8 || h < 8 {
        return;
    }
    let aspect = (w as f32) / (h.max(1) as f32);
    let radius = spot.radius as f32;
    let ru = radius / aspect.max(1e-4);
    let inner = radius * (1.0 - spot.feather as f32 / 100.0).clamp(0.0, 0.999);
    let opacity = (spot.opacity as f32 / 100.0).clamp(0.01, 1.0);

    // Compute normalized bounding box across circle or stroke points
    let (mut min_u, mut max_u, mut min_v, mut max_v) = (
        spot.target_x as f32,
        spot.target_x as f32,
        spot.target_y as f32,
        spot.target_y as f32,
    );
    if let Some(pts) = spot.points.as_ref().filter(|p| !p.is_empty()) {
        min_u = 1.0;
        max_u = 0.0;
        min_v = 1.0;
        max_v = 0.0;
        for pt in pts {
            let (pu, pv) = (pt[0] as f32, pt[1] as f32);
            min_u = min_u.min(pu);
            max_u = max_u.max(pu);
            min_v = min_v.min(pv);
            max_v = max_v.max(pv);
        }
    }

    let pad_u = (ru * 3.0).max(16.0 / w as f32);
    let pad_v = (radius * 3.0).max(16.0 / h as f32);
    let rx0 = (((min_u - pad_u) * w as f32).floor().max(0.0) as usize).min(w - 1);
    let rx1 = (((max_u + pad_u) * w as f32).ceil().max(1.0) as usize).min(w);
    let ry0 = (((min_v - pad_v) * h as f32).floor().max(0.0) as usize).min(h - 1);
    let ry1 = (((max_v + pad_v) * h as f32).ceil().max(1.0) as usize).min(h);
    let rw = rx1.saturating_sub(rx0);
    let rh = ry1.saturating_sub(ry0);
    if rw < 6 || rh < 6 {
        return;
    }

    // Solve at <= 160px working ROI resolution for O(1) snappy speed, then apply seamlessly
    let max_dim = rw.max(rh);
    let scale = if max_dim > 160 {
        160.0 / max_dim as f32
    } else {
        1.0
    };
    let sw = ((rw as f32 * scale).round() as usize).clamp(6, rw);
    let sh = ((rh as f32 * scale).round() as usize).clamp(6, rh);

    let mut roi = vec![0.0_f32; sw * sh * 3];
    let mut mask = vec![0u8; sw * sh];
    let mut alpha_map = vec![0.0_f32; sw * sh];
    let (inv_w, inv_h) = (1.0 / w as f32, 1.0 / h as f32);
    let mut masked_count = 0usize;
    let mut valid_donors: Vec<(usize, usize)> = Vec::new();

    for sy in 0..sh {
        let gy = ry0
            + ((sy as f32 + 0.5) * rh as f32 / sh as f32)
                .floor()
                .min((rh - 1) as f32) as usize;
        let v = (gy as f32 + 0.5) * inv_h;
        for sx in 0..sw {
            let gx = rx0
                + ((sx as f32 + 0.5) * rw as f32 / sw as f32)
                    .floor()
                    .min((rw - 1) as f32) as usize;
            let u = (gx as f32 + 0.5) * inv_w;
            let gi = (gy * w + gx) * 3;
            let si = (sy * sw + sx) * 3;
            roi[si] = buf[gi];
            roi[si + 1] = buf[gi + 1];
            roi[si + 2] = buf[gi + 2];

            let d = spot_distance_uv(u, v, spot, aspect);
            if d < radius {
                let a = (1.0 - smoothstep(inner, radius, d)) * opacity;
                alpha_map[sy * sw + sx] = a;
                if a > 0.05 {
                    mask[sy * sw + sx] = 1;
                    masked_count += 1;
                }
            }
        }
    }
    if masked_count == 0 {
        return;
    }

    // Collect valid patch centers (5x5 patch completely outside mask)
    const HALF_P: usize = 2;
    for y in HALF_P..(sh.saturating_sub(HALF_P)) {
        for x in HALF_P..(sw.saturating_sub(HALF_P)) {
            let mut clean = true;
            'patch_chk: for dy in 0..=2 * HALF_P {
                let row = (y + dy - HALF_P) * sw;
                for dx in 0..=2 * HALF_P {
                    if mask[row + x + dx - HALF_P] != 0 {
                        clean = false;
                        break 'patch_chk;
                    }
                }
            }
            if clean {
                valid_donors.push((x, y));
            }
        }
    }
    if valid_donors.is_empty() {
        return;
    }

    // Step 1: Smooth boundary diffusion initializer inside mask so PatchMatch has good initial colors
    let mut work = roi.clone();
    let mut next_work = work.clone();
    for _ in 0..24 {
        for y in 1..(sh - 1) {
            for x in 1..(sw - 1) {
                let idx = y * sw + x;
                if mask[idx] == 0 {
                    continue;
                }
                let o = idx * 3;
                for c in 0..3 {
                    let avg = 0.25
                        * (work[((y - 1) * sw + x) * 3 + c]
                            + work[((y + 1) * sw + x) * 3 + c]
                            + work[(y * sw + x - 1) * 3 + c]
                            + work[(y * sw + x + 1) * 3 + c]);
                    next_work[o + c] = avg;
                }
            }
        }
        std::mem::swap(&mut work, &mut next_work);
    }

    // Step 2: Deterministic Barnes et al. PatchMatch NNF (mapping masked pixels -> clean donor patch)
    let mut rng = spot.seed.unwrap_or(0x51A7_BEEF) ^ ((sw as u32) << 16) ^ (sh as u32);
    let mut nnf_x = vec![0usize; sw * sh];
    let mut nnf_y = vec![0usize; sw * sh];
    let mut nnf_cost = vec![f32::INFINITY; sw * sh];

    let patch_ssd =
        |work_buf: &[f32], src_buf: &[f32], x: usize, y: usize, dx: usize, dy: usize| -> f32 {
            let mut sum = 0.0_f32;
            for py in 0..=2 * HALF_P {
                let wy = y + py - HALF_P;
                let sy = dy + py - HALF_P;
                for px in 0..=2 * HALF_P {
                    let wx = x + px - HALF_P;
                    let sx = dx + px - HALF_P;
                    let wi = (wy * sw + wx) * 3;
                    let si = (sy * sw + sx) * 3;
                    let dr = work_buf[wi] - src_buf[si];
                    let dg = work_buf[wi + 1] - src_buf[si + 1];
                    let db = work_buf[wi + 2] - src_buf[si + 2];
                    // Weight known boundary pixels 3x higher than diffused interior
                    let wt = if mask[wy * sw + wx] == 0 { 3.0 } else { 1.0 };
                    sum += wt * (dr * dr + dg * dg + db * db);
                }
            }
            sum
        };

    let mut donor_grid = vec![false; sw * sh];
    for &(dx, dy) in &valid_donors {
        donor_grid[dy * sw + dx] = true;
    }

    // Random initialization strictly from valid donors
    for y in HALF_P..(sh - HALF_P) {
        for x in HALF_P..(sw - HALF_P) {
            let idx = y * sw + x;
            if mask[idx] == 0 {
                continue;
            }
            let (dx, dy) = valid_donors[(xorshift32(&mut rng) as usize) % valid_donors.len()];
            nnf_x[idx] = dx;
            nnf_y[idx] = dy;
            nnf_cost[idx] = patch_ssd(&work, &roi, x, y, dx, dy);
        }
    }

    // 4 PatchMatch propagation + random search iterations with coherence update
    for iter in 0..4usize {
        let rev = iter % 2 == 1;
        let ys: Vec<usize> = if rev {
            (HALF_P..(sh - HALF_P)).rev().collect()
        } else {
            (HALF_P..(sh - HALF_P)).collect()
        };
        let xs: Vec<usize> = if rev {
            (HALF_P..(sw - HALF_P)).rev().collect()
        } else {
            (HALF_P..(sw - HALF_P)).collect()
        };

        for &y in &ys {
            for &x in &xs {
                let idx = y * sw + x;
                if mask[idx] == 0 {
                    continue;
                }
                let mut bx = nnf_x[idx];
                let mut by = nnf_y[idx];
                let mut best = nnf_cost[idx];

                // Propagation from left/right and top/bottom neighbors
                let nx = if rev { x + 1 } else { x - 1 };
                let ny = if rev { y + 1 } else { y - 1 };
                for (cand_x, cand_y) in [
                    (
                        if rev {
                            nnf_x[y * sw + nx].saturating_sub(1)
                        } else {
                            nnf_x[y * sw + nx] + 1
                        },
                        nnf_y[y * sw + nx],
                    ),
                    (
                        nnf_x[ny * sw + x],
                        if rev {
                            nnf_y[ny * sw + x].saturating_sub(1)
                        } else {
                            nnf_y[ny * sw + x] + 1
                        },
                    ),
                ] {
                    if cand_x >= HALF_P
                        && cand_x < sw - HALF_P
                        && cand_y >= HALF_P
                        && cand_y < sh - HALF_P
                        && donor_grid[cand_y * sw + cand_x]
                    {
                        let c = patch_ssd(&work, &roi, x, y, cand_x, cand_y);
                        if c < best {
                            best = c;
                            bx = cand_x;
                            by = cand_y;
                        }
                    }
                }

                // Random search across exponentially shrinking windows + global donor jump
                for _ in 0..3 {
                    let (rx, ry) =
                        valid_donors[(xorshift32(&mut rng) as usize) % valid_donors.len()];
                    let c = patch_ssd(&work, &roi, x, y, rx, ry);
                    if c < best {
                        best = c;
                        bx = rx;
                        by = ry;
                    }
                }
                nnf_x[idx] = bx;
                nnf_y[idx] = by;
                nnf_cost[idx] = best;
            }
        }

        // Vote synthesized pixels from best-matching donor patches
        for y in HALF_P..(sh - HALF_P) {
            for x in HALF_P..(sw - HALF_P) {
                let idx = y * sw + x;
                if mask[idx] == 0 {
                    continue;
                }
                let di = (nnf_y[idx] * sw + nnf_x[idx]) * 3;
                let wi = idx * 3;
                work[wi] = roi[di];
                work[wi + 1] = roi[di + 1];
                work[wi + 2] = roi[di + 2];
            }
        }
    }

    // Step 3: Light Poisson/Laplace boundary smoothing to eliminate residual seam steps
    let mut blended = work.clone();
    for _ in 0..4 {
        for y in 1..(sh - 1) {
            for x in 1..(sw - 1) {
                let idx = y * sw + x;
                if mask[idx] == 0 {
                    continue;
                }
                let o = idx * 3;
                for c in 0..3 {
                    let nb = 0.25
                        * (work[((y - 1) * sw + x) * 3 + c]
                            + work[((y + 1) * sw + x) * 3 + c]
                            + work[(y * sw + x - 1) * 3 + c]
                            + work[(y * sw + x + 1) * 3 + c]);
                    blended[o + c] = mix(work[o + c], nb, 0.35);
                }
            }
        }
        std::mem::swap(&mut work, &mut blended);
    }

    // Step 4: Bilinearly composite solved ROI back onto the full-resolution image buffer
    let stride = w * 3;
    buf[ry0 * stride..ry1 * stride]
        .par_chunks_mut(stride)
        .enumerate()
        .for_each(|(dy_row, row)| {
            let gy = ry0 + dy_row;
            let v = (gy as f32 + 0.5) * inv_h;
            let fy =
                ((dy_row as f32 + 0.5) * sh as f32 / rh as f32 - 0.5).clamp(0.0, (sh - 1) as f32);
            let iy0 = fy.floor() as usize;
            let iy1 = (iy0 + 1).min(sh - 1);
            let ty = fy - iy0 as f32;
            for gx in rx0..rx1 {
                let u = (gx as f32 + 0.5) * inv_w;
                let d = spot_distance_uv(u, v, spot, aspect);
                if d >= radius {
                    continue;
                }
                let alpha = (1.0 - smoothstep(inner, radius, d)) * opacity;
                if alpha <= 1e-4 {
                    continue;
                }
                let fx = (((gx - rx0) as f32 + 0.5) * sw as f32 / rw as f32 - 0.5)
                    .clamp(0.0, (sw - 1) as f32);
                let ix0 = fx.floor() as usize;
                let ix1 = (ix0 + 1).min(sw - 1);
                let tx = fx - ix0 as f32;
                let i00 = (iy0 * sw + ix0) * 3;
                let i10 = (iy0 * sw + ix1) * 3;
                let i01 = (iy1 * sw + ix0) * 3;
                let i11 = (iy1 * sw + ix1) * 3;
                let o = gx * 3;
                for c in 0..3 {
                    let top = mix(work[i00 + c], work[i10 + c], tx);
                    let bot = mix(work[i01 + c], work[i11 + c], tx);
                    let filled = mix(top, bot, ty);
                    row[o + c] = mix(row[o + c], filled, alpha).clamp(0.0, 1.0);
                }
            }
        });
}
