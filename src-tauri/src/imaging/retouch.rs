//! Non-generative Content-Aware Fill (2-level coarse-to-fine Barnes et al. PatchMatch +
//! weighted multi-patch voting + boundary-only IDW/SOR harmonic initialization +
//! post-PatchMatch Poisson/SOR illumination correction), Red-Eye & Pet-Eye (`v0.82.0`).
//!
//! 100% pure Rust, zero external AI weights, zero `unsafe`, deterministic via `spot.seed`.

use rayon::prelude::*;

use crate::imaging::color_math::mix;
pub use crate::imaging::retouch_eyes::{
    apply_peteye_f32, apply_redeye_f32, apply_spots_in_place_f32,
};
use crate::models::SpotRemoval;

const MAX_ROI_DIM: usize = 384;
const HALF_P: usize = 2;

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
pub(crate) fn spot_distance_uv(u: f32, v: f32, spot: &SpotRemoval, aspect: f32) -> f32 {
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

/// Strictly boundary-only IDW + SOR harmonic hole fill: exterior pixels (`mask == 0`) are
/// Dirichlet constraints and masked pixels (`mask != 0`) are NEVER read from the original
/// blemish buffer — guarantees ZERO dark-blemish leakage!
pub(crate) fn harmonic_fill_boundary_only(roi: &[f32], mask: &[u8], w: usize, h: usize) -> Vec<f32> {
    let mut work = roi.to_vec();
    let mut boundary: Vec<(usize, usize, [f32; 3])> = Vec::new();
    let mut masked_pixels: Vec<(usize, usize)> = Vec::new();

    for y in 0..h {
        for x in 0..w {
            let idx = y * w + x;
            if mask[idx] != 0 {
                masked_pixels.push((x, y));
                continue;
            }
            let touches_mask = (x > 0 && mask[idx - 1] != 0)
                || (x + 1 < w && mask[idx + 1] != 0)
                || (y > 0 && mask[idx - w] != 0)
                || (y + 1 < h && mask[idx + w] != 0);
            if touches_mask {
                let o = idx * 3;
                boundary.push((x, y, [roi[o], roi[o + 1], roi[o + 2]]));
            }
        }
    }

    if masked_pixels.is_empty() || boundary.is_empty() {
        return work;
    }

    // Subsample boundary anchors to <= 64 evenly distributed points for fast O(N) IDW seed
    let anchors: Vec<(f32, f32, [f32; 3])> = if boundary.len() > 64 {
        let step = boundary.len() as f32 / 64.0;
        (0..64)
            .map(|k| {
                let (bx, by, rgb) = boundary[((k as f32 * step) as usize).min(boundary.len() - 1)];
                (bx as f32, by as f32, rgb)
            })
            .collect()
    } else {
        boundary
            .iter()
            .map(|&(bx, by, rgb)| (bx as f32, by as f32, rgb))
            .collect()
    };

    // Overwrite EVERY masked pixel strictly from exterior boundary IDW (zero blemish leakage!)
    for &(x, y) in &masked_pixels {
        let (fx, fy) = (x as f32, y as f32);
        let (mut sr, mut sg, mut sb, mut sw) = (0.0_f32, 0.0_f32, 0.0_f32, 0.0_f32);
        for &(bx, by, rgb) in &anchors {
            let d2 = (fx - bx) * (fx - bx) + (fy - by) * (fy - by) + 1.0;
            let wt = 1.0 / d2;
            sr += wt * rgb[0];
            sg += wt * rgb[1];
            sb += wt * rgb[2];
            sw += wt;
        }
        let inv = 1.0 / sw.max(1e-6);
        let o = (y * w + x) * 3;
        work[o] = sr * inv;
        work[o + 1] = sg * inv;
        work[o + 2] = sb * inv;
    }

    // In-place SOR harmonic relaxation (∇² u = 0) with Neumann image-border handling
    const OMEGA: f32 = 1.72;
    for _ in 0..100 {
        let mut max_delta = 0.0_f32;
        for &(x, y) in &masked_pixels {
            let idx = y * w + x;
            let o = idx * 3;
            let mut deg = 0.0_f32;
            let mut sum = [0.0_f32; 3];
            if x > 0 {
                let n = (idx - 1) * 3;
                sum[0] += work[n];
                sum[1] += work[n + 1];
                sum[2] += work[n + 2];
                deg += 1.0;
            }
            if x + 1 < w {
                let n = (idx + 1) * 3;
                sum[0] += work[n];
                sum[1] += work[n + 1];
                sum[2] += work[n + 2];
                deg += 1.0;
            }
            if y > 0 {
                let n = (idx - w) * 3;
                sum[0] += work[n];
                sum[1] += work[n + 1];
                sum[2] += work[n + 2];
                deg += 1.0;
            }
            if y + 1 < h {
                let n = (idx + w) * 3;
                sum[0] += work[n];
                sum[1] += work[n + 1];
                sum[2] += work[n + 2];
                deg += 1.0;
            }
            if deg <= 0.0 {
                continue;
            }
            let inv_deg = 1.0 / deg;
            for c in 0..3 {
                let cur = work[o + c];
                let avg = sum[c] * inv_deg;
                let upd = cur + OMEGA * (avg - cur);
                max_delta = max_delta.max((upd - cur).abs());
                work[o + c] = upd;
            }
        }
        if max_delta < 5e-5 {
            break;
        }
    }

    work
}

#[inline]
#[allow(clippy::too_many_arguments)]
fn patch_ssd(
    work_buf: &[f32],
    src_buf: &[f32],
    mask: &[u8],
    w: usize,
    x: usize,
    y: usize,
    dx: usize,
    dy: usize,
) -> f32 {
    let mut sum = 0.0_f32;
    for py in 0..=2 * HALF_P {
        let wy = y + py - HALF_P;
        let sy = dy + py - HALF_P;
        let inner_y = (1..=3).contains(&py);
        for px in 0..=2 * HALF_P {
            let wx = x + px - HALF_P;
            let sx = dx + px - HALF_P;
            let wi = (wy * w + wx) * 3;
            let si = (sy * w + sx) * 3;
            let dr = work_buf[wi] - src_buf[si];
            let dg = work_buf[wi + 1] - src_buf[si + 1];
            let db = work_buf[wi + 2] - src_buf[si + 2];
            let spatial = if inner_y && (1..=3).contains(&px) {
                1.0
            } else {
                0.55
            };
            let wt = if mask[wy * w + wx] == 0 {
                3.0 * spatial
            } else {
                spatial
            };
            sum += wt * (dr * dr + dg * dg + db * db);
        }
    }
    sum
}

/// Runs Barnes et al. PatchMatch propagation + exponentially shrinking local/global random search
/// + Wexler weighted multi-patch voting at a single pyramid level.
#[allow(clippy::too_many_arguments)]
fn run_patchmatch_level(
    work: &mut [f32],
    roi: &[f32],
    mask: &[u8],
    w: usize,
    h: usize,
    seed: u32,
    iters: usize,
    coarse_nnf: Option<(&[usize], &[usize], usize, usize)>,
) -> Option<(Vec<usize>, Vec<usize>, Vec<bool>)> {
    if w <= 2 * HALF_P || h <= 2 * HALF_P {
        return None;
    }

    let mut valid_donors: Vec<(usize, usize)> = Vec::new();
    let mut donor_grid = vec![false; w * h];
    for y in HALF_P..(h - HALF_P) {
        for x in HALF_P..(w - HALF_P) {
            let mut clean = true;
            'patch_chk: for dy in 0..=2 * HALF_P {
                let row = (y + dy - HALF_P) * w;
                for dx in 0..=2 * HALF_P {
                    if mask[row + x + dx - HALF_P] != 0 {
                        clean = false;
                        break 'patch_chk;
                    }
                }
            }
            if clean {
                valid_donors.push((x, y));
                donor_grid[y * w + x] = true;
            }
        }
    }
    if valid_donors.is_empty() {
        return None;
    }

    let mut rng = seed ^ ((w as u32) << 16) ^ (h as u32);
    let mut nnf_x = vec![0usize; w * h];
    let mut nnf_y = vec![0usize; w * h];
    let mut nnf_cost = vec![f32::INFINITY; w * h];
    let mut nnf_valid = vec![false; w * h];

    let max_x = w - HALF_P - 1;
    let max_y = h - HALF_P - 1;

    // Initialize NNF from coarse pyramid warm-start (if available) + random valid donor probes
    for y in HALF_P..(h - HALF_P) {
        for x in HALF_P..(w - HALF_P) {
            let idx = y * w + x;
            if mask[idx] == 0 {
                continue;
            }
            let (mut bx, mut by) =
                valid_donors[(xorshift32(&mut rng) as usize) % valid_donors.len()];
            let mut best = patch_ssd(work, roi, mask, w, x, y, bx, by);

            if let Some((cnx, cny, cw, ch)) = coarse_nnf {
                let cx = (x >> 1).min(cw - 1);
                let cy = (y >> 1).min(ch - 1);
                let cidx = cy * cw + cx;
                let gx = (cnx[cidx] * 2 + (x & 1)).clamp(HALF_P, max_x);
                let gy = (cny[cidx] * 2 + (y & 1)).clamp(HALF_P, max_y);
                if donor_grid[gy * w + gx] {
                    let c = patch_ssd(work, roi, mask, w, x, y, gx, gy);
                    if c < best {
                        best = c;
                        bx = gx;
                        by = gy;
                    }
                }
            }

            // Second random probe to avoid bad initial local minima
            let (rx, ry) = valid_donors[(xorshift32(&mut rng) as usize) % valid_donors.len()];
            let rc = patch_ssd(work, roi, mask, w, x, y, rx, ry);
            if rc < best {
                best = rc;
                bx = rx;
                by = ry;
            }

            nnf_x[idx] = bx;
            nnf_y[idx] = by;
            nnf_cost[idx] = best;
            nnf_valid[idx] = true;
        }
    }

    let mut voted = work.to_vec();
    let search_init = (w.max(h) / 2).max(4) as isize;

    for iter in 0..iters {
        let rev = iter % 2 == 1;
        let ys: Vec<usize> = if rev {
            (HALF_P..(h - HALF_P)).rev().collect()
        } else {
            (HALF_P..(h - HALF_P)).collect()
        };
        let xs: Vec<usize> = if rev {
            (HALF_P..(w - HALF_P)).rev().collect()
        } else {
            (HALF_P..(w - HALF_P)).collect()
        };

        for &y in &ys {
            for &x in &xs {
                let idx = y * w + x;
                if !nnf_valid[idx] {
                    continue;
                }
                let mut bx = nnf_x[idx];
                let mut by = nnf_y[idx];
                let mut best = patch_ssd(work, roi, mask, w, x, y, bx, by);

                // Coherence propagation from horizontal & vertical neighbors
                let nx = if rev { x + 1 } else { x - 1 };
                let ny = if rev { y + 1 } else { y - 1 };
                let n_horiz = y * w + nx;
                let n_vert = ny * w + x;
                let mut cands = [(0usize, 0usize, false); 2];
                if nnf_valid[n_horiz] {
                    let cx = if rev {
                        nnf_x[n_horiz].saturating_sub(1)
                    } else {
                        nnf_x[n_horiz] + 1
                    };
                    cands[0] = (cx, nnf_y[n_horiz], true);
                }
                if nnf_valid[n_vert] {
                    let cy = if rev {
                        nnf_y[n_vert].saturating_sub(1)
                    } else {
                        nnf_y[n_vert] + 1
                    };
                    cands[1] = (nnf_x[n_vert], cy, true);
                }
                for (cand_x, cand_y, active) in cands {
                    if active
                        && cand_x >= HALF_P
                        && cand_x <= max_x
                        && cand_y >= HALF_P
                        && cand_y <= max_y
                        && donor_grid[cand_y * w + cand_x]
                    {
                        let c = patch_ssd(work, roi, mask, w, x, y, cand_x, cand_y);
                        if c < best {
                            best = c;
                            bx = cand_x;
                            by = cand_y;
                        }
                    }
                }

                // Exponentially shrinking local window search around current best donor
                let mut rad = search_init;
                while rad >= 4 {
                    let span = (2 * rad + 1) as u32;
                    let ox = (xorshift32(&mut rng) % span) as isize - rad;
                    let oy = (xorshift32(&mut rng) % span) as isize - rad;
                    let cand_x = (bx as isize + ox).clamp(HALF_P as isize, max_x as isize) as usize;
                    let cand_y = (by as isize + oy).clamp(HALF_P as isize, max_y as isize) as usize;
                    if donor_grid[cand_y * w + cand_x] {
                        let c = patch_ssd(work, roi, mask, w, x, y, cand_x, cand_y);
                        if c < best {
                            best = c;
                            bx = cand_x;
                            by = cand_y;
                        }
                    }
                    rad >>= 1;
                }

                // Global valid-donor jumps to escape distant texture minima
                for _ in 0..2 {
                    let (rx, ry) =
                        valid_donors[(xorshift32(&mut rng) as usize) % valid_donors.len()];
                    let c = patch_ssd(work, roi, mask, w, x, y, rx, ry);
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

        // Weighted multi-patch voting across overlapping 5x5 donor patches
        for y in 0..h {
            for x in 0..w {
                let idx = y * w + x;
                if mask[idx] == 0 {
                    continue;
                }
                let qy0 = y.saturating_sub(HALF_P).max(HALF_P);
                let qy1 = (y + HALF_P).min(max_y);
                let qx0 = x.saturating_sub(HALF_P).max(HALF_P);
                let qx1 = (x + HALF_P).min(max_x);
                let (mut sr, mut sg, mut sb, mut sw) = (0.0_f32, 0.0_f32, 0.0_f32, 0.0_f32);
                if qy0 <= qy1 && qx0 <= qx1 {
                    for qy in qy0..=qy1 {
                        for qx in qx0..=qx1 {
                            let qidx = qy * w + qx;
                            if !nnf_valid[qidx] {
                                continue;
                            }
                            let sx = nnf_x[qidx] + x - qx;
                            let sy = nnf_y[qidx] + y - qy;
                            let si = (sy * w + sx) * 3;
                            let wt = 1.0 / (nnf_cost[qidx] + 0.002);
                            sr += wt * roi[si];
                            sg += wt * roi[si + 1];
                            sb += wt * roi[si + 2];
                            sw += wt;
                        }
                    }
                }
                if sw > 1e-6 {
                    let inv = 1.0 / sw;
                    let wi = idx * 3;
                    voted[wi] = sr * inv;
                    voted[wi + 1] = sg * inv;
                    voted[wi + 2] = sb * inv;
                }
            }
        }
        work.copy_from_slice(&voted);
    }

    Some((nnf_x, nnf_y, nnf_valid))
}

/// Post-PatchMatch discrete Poisson / SOR harmonic illumination correction:
/// preserves crisp PatchMatch texture Laplacian while matching target exterior boundary `1.00`.
#[allow(clippy::too_many_arguments)]
fn poisson_illumination_correct(
    synth: &[f32],
    harmonic_init: &[f32],
    roi: &[f32],
    mask: &[u8],
    nnf_x: &[usize],
    nnf_y: &[usize],
    nnf_valid: &[bool],
    w: usize,
    h: usize,
) -> Vec<f32> {
    let mut masked_pixels: Vec<(usize, usize)> = Vec::new();
    let mut rhs = vec![0.0_f32; w * h * 3];

    for y in 0..h {
        for x in 0..w {
            let idx = y * w + x;
            if mask[idx] == 0 {
                continue;
            }
            masked_pixels.push((x, y));
            let o = idx * 3;
            let has_donor = nnf_valid[idx];
            let (dx, dy) = (nnf_x[idx], nnf_y[idx]);

            let neighbors: [(isize, isize); 4] = [(-1, 0), (1, 0), (0, -1), (0, 1)];
            for &(ox, oy) in &neighbors {
                let nx_i = x as isize + ox;
                let ny_i = y as isize + oy;
                if nx_i < 0 || nx_i >= w as isize || ny_i < 0 || ny_i >= h as isize {
                    continue;
                }
                let (nx, ny) = (nx_i as usize, ny_i as usize);
                let nidx = ny * w + nx;
                if mask[nidx] != 0 {
                    let no = nidx * 3;
                    for c in 0..3 {
                        rhs[o + c] += synth[o + c] - synth[no + c];
                    }
                } else if has_donor {
                    let sx = (dx as isize + ox).clamp(0, (w - 1) as isize) as usize;
                    let sy = (dy as isize + oy).clamp(0, (h - 1) as isize) as usize;
                    let so = (sy * w + sx) * 3;
                    let sc = (dy * w + dx) * 3;
                    for c in 0..3 {
                        rhs[o + c] += roi[sc + c] - roi[so + c];
                    }
                }
            }
        }
    }

    if masked_pixels.is_empty() {
        return synth.to_vec();
    }

    let mut solved = harmonic_init.to_vec();
    const OMEGA: f32 = 1.72;
    for _ in 0..100 {
        let mut max_delta = 0.0_f32;
        for &(x, y) in &masked_pixels {
            let idx = y * w + x;
            let o = idx * 3;
            let mut deg = 0.0_f32;
            let mut sum = [0.0_f32; 3];
            if x > 0 {
                let n = (idx - 1) * 3;
                sum[0] += solved[n];
                sum[1] += solved[n + 1];
                sum[2] += solved[n + 2];
                deg += 1.0;
            }
            if x + 1 < w {
                let n = (idx + 1) * 3;
                sum[0] += solved[n];
                sum[1] += solved[n + 1];
                sum[2] += solved[n + 2];
                deg += 1.0;
            }
            if y > 0 {
                let n = (idx - w) * 3;
                sum[0] += solved[n];
                sum[1] += solved[n + 1];
                sum[2] += solved[n + 2];
                deg += 1.0;
            }
            if y + 1 < h {
                let n = (idx + w) * 3;
                sum[0] += solved[n];
                sum[1] += solved[n + 1];
                sum[2] += solved[n + 2];
                deg += 1.0;
            }
            if deg <= 0.0 {
                continue;
            }
            let inv_deg = 1.0 / deg;
            for c in 0..3 {
                let cur = solved[o + c];
                let target = (sum[c] + rhs[o + c]) * inv_deg;
                let upd = cur + OMEGA * (target - cur);
                max_delta = max_delta.max((upd - cur).abs());
                solved[o + c] = upd;
            }
        }
        if max_delta < 5e-5 {
            break;
        }
    }

    for &(x, y) in &masked_pixels {
        let o = (y * w + x) * 3;
        solved[o] = solved[o].clamp(0.0, 1.0);
        solved[o + 1] = solved[o + 1].clamp(0.0, 1.0);
        solved[o + 2] = solved[o + 2].clamp(0.0, 1.0);
    }
    solved
}

/// Non-generative Content-Aware Fill (`SpotMode::Remove`) using boundary-only IDW/SOR harmonic
/// initialization, 2-level coarse-to-fine deterministic Barnes et al. PatchMatch with weighted
/// multi-patch voting, and post-PatchMatch Poisson/SOR harmonic illumination correction (`v0.82.0`).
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

    // Solve at <= 384px working ROI resolution (raised from 160px for high-res detail retention!)
    let max_dim = rw.max(rh);
    let scale = if max_dim > MAX_ROI_DIM {
        MAX_ROI_DIM as f32 / max_dim as f32
    } else {
        1.0
    };
    let sw = ((rw as f32 * scale).round() as usize).clamp(6, rw);
    let sh = ((rh as f32 * scale).round() as usize).clamp(6, rh);

    let mut roi = vec![0.0_f32; sw * sh * 3];
    let mut mask = vec![0u8; sw * sh];
    let (inv_w, inv_h) = (1.0 / w as f32, 1.0 / h as f32);
    let mut masked_count = 0usize;

    for sy in 0..sh {
        let fy = (sy as f32 + 0.5) * rh as f32 / sh as f32 - 0.5;
        let gy0 = ry0 + (fy.floor().max(0.0) as usize).min(rh - 1);
        let gy1 = ry0 + ((fy.floor().max(0.0) as usize + 1).min(rh - 1));
        let ty = (fy - fy.floor()).clamp(0.0, 1.0);
        let gy_center = ry0 as f32 + (sy as f32 + 0.5) * rh as f32 / sh as f32;
        let v = gy_center * inv_h;
        for sx in 0..sw {
            let fx = (sx as f32 + 0.5) * rw as f32 / sw as f32 - 0.5;
            let gx0 = rx0 + (fx.floor().max(0.0) as usize).min(rw - 1);
            let gx1 = rx0 + ((fx.floor().max(0.0) as usize + 1).min(rw - 1));
            let tx = (fx - fx.floor()).clamp(0.0, 1.0);
            let gx_center = rx0 as f32 + (sx as f32 + 0.5) * rw as f32 / sw as f32;
            let u = gx_center * inv_w;

            let si = (sy * sw + sx) * 3;
            if sw == rw && sh == rh {
                let gi = ((ry0 + sy) * w + (rx0 + sx)) * 3;
                roi[si] = buf[gi];
                roi[si + 1] = buf[gi + 1];
                roi[si + 2] = buf[gi + 2];
            } else {
                let i00 = (gy0 * w + gx0) * 3;
                let i10 = (gy0 * w + gx1) * 3;
                let i01 = (gy1 * w + gx0) * 3;
                let i11 = (gy1 * w + gx1) * 3;
                for c in 0..3 {
                    let top = mix(buf[i00 + c], buf[i10 + c], tx);
                    let bot = mix(buf[i01 + c], buf[i11 + c], tx);
                    roi[si + c] = mix(top, bot, ty);
                }
            }

            let d = spot_distance_uv(u, v, spot, aspect);
            if d < radius && (1.0 - smoothstep(inner, radius, d)) > 0.05 {
                mask[sy * sw + sx] = 1;
                masked_count += 1;
            }
        }
    }
    if masked_count == 0 || masked_count == sw * sh {
        return;
    }

    // Step 1: Strictly boundary-only IDW + SOR harmonic initialization (ZERO dark-blemish leakage!)
    let harmonic_init = harmonic_fill_boundary_only(&roi, &mask, sw, sh);
    let mut work = harmonic_init.clone();
    let seed = spot.seed.unwrap_or(0x51A7_BEEF);

    // Step 2: 2-level coarse-to-fine PatchMatch pyramid + weighted multi-patch voting
    let fine_nnf = if sw.max(sh) >= 48 {
        let cw = (sw + 1) >> 1;
        let ch = (sh + 1) >> 1;
        let mut roi_c = vec![0.0_f32; cw * ch * 3];
        let mut work_c = vec![0.0_f32; cw * ch * 3];
        let mut mask_c = vec![0u8; cw * ch];
        for cy in 0..ch {
            let y0 = cy << 1;
            let y1 = (y0 + 1).min(sh - 1);
            for cx in 0..cw {
                let x0 = cx << 1;
                let x1 = (x0 + 1).min(sw - 1);
                let idx00 = y0 * sw + x0;
                let idx10 = y0 * sw + x1;
                let idx01 = y1 * sw + x0;
                let idx11 = y1 * sw + x1;
                let any_m =
                    mask[idx00] != 0 || mask[idx10] != 0 || mask[idx01] != 0 || mask[idx11] != 0;
                mask_c[cy * cw + cx] = u8::from(any_m);
                let co = (cy * cw + cx) * 3;
                for c in 0..3 {
                    roi_c[co + c] = 0.25
                        * (roi[idx00 * 3 + c]
                            + roi[idx10 * 3 + c]
                            + roi[idx01 * 3 + c]
                            + roi[idx11 * 3 + c]);
                    work_c[co + c] = 0.25
                        * (harmonic_init[idx00 * 3 + c]
                            + harmonic_init[idx10 * 3 + c]
                            + harmonic_init[idx01 * 3 + c]
                            + harmonic_init[idx11 * 3 + c]);
                }
            }
        }

        if let Some((cnx, cny, _)) =
            run_patchmatch_level(&mut work_c, &roi_c, &mask_c, cw, ch, seed ^ 0xA5A5_1234, 5, None)
        {
            // Warm-start fine interior with upsampled coarse synthesis blended with harmonic prior
            for y in 0..sh {
                let fy = ((y as f32 + 0.5) * ch as f32 / sh as f32 - 0.5)
                    .clamp(0.0, (ch - 1) as f32);
                let iy0 = fy.floor() as usize;
                let iy1 = (iy0 + 1).min(ch - 1);
                let ty = fy - iy0 as f32;
                for x in 0..sw {
                    let idx = y * sw + x;
                    if mask[idx] == 0 {
                        continue;
                    }
                    let fx = ((x as f32 + 0.5) * cw as f32 / sw as f32 - 0.5)
                        .clamp(0.0, (cw - 1) as f32);
                    let ix0 = fx.floor() as usize;
                    let ix1 = (ix0 + 1).min(cw - 1);
                    let tx = fx - ix0 as f32;
                    let c00 = (iy0 * cw + ix0) * 3;
                    let c10 = (iy0 * cw + ix1) * 3;
                    let c01 = (iy1 * cw + ix0) * 3;
                    let c11 = (iy1 * cw + ix1) * 3;
                    let o = idx * 3;
                    for c in 0..3 {
                        let up = mix(
                            mix(work_c[c00 + c], work_c[c10 + c], tx),
                            mix(work_c[c01 + c], work_c[c11 + c], tx),
                            ty,
                        );
                        work[o + c] = mix(harmonic_init[o + c], up, 0.5);
                    }
                }
            }
            run_patchmatch_level(
                &mut work,
                &roi,
                &mask,
                sw,
                sh,
                seed,
                4,
                Some((&cnx, &cny, cw, ch)),
            )
        } else {
            run_patchmatch_level(&mut work, &roi, &mask, sw, sh, seed, 5, None)
        }
    } else {
        run_patchmatch_level(&mut work, &roi, &mask, sw, sh, seed, 5, None)
    };

    // Step 3: Post-PatchMatch Poisson / SOR harmonic illumination correction
    let final_roi = if let Some((nnf_x, nnf_y, nnf_valid)) = fine_nnf {
        poisson_illumination_correct(
            &work,
            &harmonic_init,
            &roi,
            &mask,
            &nnf_x,
            &nnf_y,
            &nnf_valid,
            sw,
            sh,
        )
    } else {
        harmonic_init
    };

    // Step 4: Composite solved ROI back onto the full-resolution image buffer
    let stride = w * 3;
    let exact_1to1 = sw == rw && sh == rh;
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
                let o = gx * 3;
                if exact_1to1 {
                    let si = (dy_row * sw + (gx - rx0)) * 3;
                    for c in 0..3 {
                        row[o + c] = mix(row[o + c], final_roi[si + c], alpha).clamp(0.0, 1.0);
                    }
                } else {
                    let fx = (((gx - rx0) as f32 + 0.5) * sw as f32 / rw as f32 - 0.5)
                        .clamp(0.0, (sw - 1) as f32);
                    let ix0 = fx.floor() as usize;
                    let ix1 = (ix0 + 1).min(sw - 1);
                    let tx = fx - ix0 as f32;
                    let i00 = (iy0 * sw + ix0) * 3;
                    let i10 = (iy0 * sw + ix1) * 3;
                    let i01 = (iy1 * sw + ix0) * 3;
                    let i11 = (iy1 * sw + ix1) * 3;
                    for c in 0..3 {
                        let top = mix(final_roi[i00 + c], final_roi[i10 + c], tx);
                        let bot = mix(final_roi[i01 + c], final_roi[i11 + c], tx);
                        let filled = mix(top, bot, ty);
                        row[o + c] = mix(row[o + c], filled, alpha).clamp(0.0, 1.0);
                    }
                }
            }
        });
}
