//! Bokeh-aware, noise-compensated focus analysis and specular-tolerant exposure analysis.

use serde::{Deserialize, Serialize};

const INV_255: f64 = 1.0 / 255.0;
const SHARPNESS_MAX_EDGE: u32 = 640;
const TILE_GRID: usize = 8;
const TILE_COUNT: usize = TILE_GRID * TILE_GRID;
const NOISE_LAP_MULT: f64 = 4.65;
const NOISE_GRAD_MULT: f64 = 1.45;

/// Spatial focus, bokeh, and directional motion-blur diagnostics (`0..=100` scales unless noted).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FocusAnalysis {
    /// Center-weighted whole-frame sharpness (`0..=100`).
    pub global_sharpness: f64,
    /// Top-salient tile peak sharpness (`0..=100`) so shallow-DOF portraits score sharp.
    pub subject_sharpness: f64,
    /// Noise-compensated combined focus score (`0..=100`).
    pub sharpness: f64,
    /// Complement of combined sharpness (`(100.0 - sharpness).clamp(0.0, 100.0)`).
    pub blurriness: f64,
    /// Directional Sobel `gx²` vs `gy²` anisotropy on textured tiles (`0..=100`).
    pub motion_blur_score: f64,
    /// Fraction (`0..=1`) of 8×8 tiles that are smoothly soft while peak tiles are crisp.
    pub bokeh_fraction: f64,
    /// `(col, row)` in `0..8` of the sharpest spatial tile.
    pub peak_tile: (u8, u8),
}

impl Default for FocusAnalysis {
    fn default() -> Self {
        Self {
            global_sharpness: 0.0,
            subject_sharpness: 0.0,
            sharpness: 0.0,
            blurriness: 100.0,
            motion_blur_score: 0.0,
            bokeh_fraction: 0.0,
            peak_tile: (0, 0),
        }
    }
}

/// Specular-tolerant highlight/shadow clipping and dynamic range diagnostics.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ExposureAnalysis {
    /// Contiguous blown highlights (`0..=100%`), excluding isolated 1-2px specular glints.
    pub blown_highlights_pct: f64,
    /// Any single RGB channel `>= 252` (`0..=100%`).
    pub channel_clipped_highlights_pct: f64,
    /// Isolated 1-2px bright specular glints excluded from `blown_highlights_pct` (`0..=100%`).
    pub specular_glint_pct: f64,
    /// Deep crushed shadows where luma `<= 5` and max channel `<= 8` (`0..=100%`).
    pub crushed_shadows_pct: f64,
    /// Any single RGB channel `<= 3` (`0..=100%`).
    pub channel_clipped_shadows_pct: f64,
    /// Estimated usable EV span `log2((p98 + 0.004) / (p02 + 0.004))`.
    pub dynamic_range_stops: f64,
    /// Estimated highlight headroom `log2(1.0 / p98.max(0.01))`.
    pub highlight_headroom_stops: f64,
}

#[derive(Default, Clone, Copy)]
struct TileAccum {
    cnt: u64,
    gx2: f64,
    gy2: f64,
    gxy: f64,
    g2: f64,
    lap_sum: f64,
    lap2_sum: f64,
}

#[inline]
fn luma_u8(r: u8, g: u8, b: u8) -> f64 {
    (0.2126 * r as f64 + 0.7152 * g as f64 + 0.0722 * b as f64) * INV_255
}

#[inline]
fn luma_10k(r: u8, g: u8, b: u8) -> u32 {
    2126 * r as u32 + 7152 * g as u32 + 722 * b as u32
}

#[inline]
fn is_blown_rgb(r: u8, g: u8, b: u8) -> bool {
    (r >= 251 && g >= 251 && b >= 251) || luma_10k(r, g, b) >= 2_500_000
}

fn downscale_luma(raw: &[u8], w: u32, h: u32) -> (Vec<f64>, usize, usize, f64) {
    let sc = (SHARPNESS_MAX_EDGE as f64 / w.max(h).max(1) as f64).min(1.0);
    let sw = (w as f64 * sc).round() as usize;
    let sh = (h as f64 * sc).round() as usize;
    if sw < 3 || sh < 3 {
        return (Vec::new(), sw, sh, 1.0);
    }
    let (wu, hu) = (w as usize, h as usize);
    let mut luma = Vec::with_capacity(sw * sh);
    let mut total_samples = 0u64;
    let span = |i: usize, s: usize, d: usize| {
        let a = i * s / d;
        let b = ((i + 1) * s / d).clamp(a + 1, s);
        (a..b).step_by(((b - a) / 4).max(1))
    };
    for dy in 0..sh {
        for dx in 0..sw {
            let (mut sum, mut cnt) = (0.0, 0u32);
            for y in span(dy, hu, sh) {
                for x in span(dx, wu, sw) {
                    let o = (y * wu + x) * 3;
                    sum += luma_u8(raw[o], raw[o + 1], raw[o + 2]);
                    cnt += 1;
                }
            }
            total_samples += cnt as u64;
            luma.push(sum / cnt.max(1) as f64);
        }
    }
    let avg_samples = (total_samples as f64 / (sw * sh) as f64).max(1.0);
    (luma, sw, sh, avg_samples)
}

/// Computes bokeh-aware, noise-compensated focus, sharpness, and directional motion-blur metrics.
pub fn compute_focus_analysis(
    raw: &[u8],
    w: u32,
    h: u32,
    estimated_noise_raw: f64,
) -> FocusAnalysis {
    let px_cnt = (w as usize).saturating_mul(h as usize);
    if px_cnt == 0 || raw.len() < px_cnt * 3 {
        return FocusAnalysis::default();
    }
    let (luma, sw, sh, avg_samples) = downscale_luma(raw, w, h);
    if sw < 3 || sh < 3 {
        return FocusAnalysis::default();
    }

    let noise_clean = if estimated_noise_raw.is_finite() {
        estimated_noise_raw.max(0.0)
    } else {
        0.0
    };
    let eff_noise = noise_clean / avg_samples.powf(0.35);
    let noise_lap_floor = (eff_noise * NOISE_LAP_MULT).powi(2);
    let noise_grad_floor = eff_noise * NOISE_GRAD_MULT;
    let noise_g2_axis = 0.5 * noise_grad_floor * noise_grad_floor;

    let mut tiles = [TileAccum::default(); TILE_COUNT];
    for y in 1..(sh - 1) {
        let ty = ((y * TILE_GRID) / sh).min(TILE_GRID - 1);
        let p = &luma[(y - 1) * sw..];
        let (u, m, d) = (p, &p[sw..], &p[2 * sw..]);
        for x in 1..(sw - 1) {
            let tx = ((x * TILE_GRID) / sw).min(TILE_GRID - 1);
            let (xl, xr) = (x - 1, x + 1);
            let gx = (u[xr] - u[xl] + 2.0 * (m[xr] - m[xl]) + d[xr] - d[xl]) * 0.25;
            let gy = (d[xl] + 2.0 * d[x] + d[xr] - u[xl] - 2.0 * u[x] - u[xr]) * 0.25;
            let lap = u[x] + d[x] + m[xl] + m[xr] - 4.0 * m[x];
            let acc = &mut tiles[ty * TILE_GRID + tx];
            acc.cnt += 1;
            acc.gx2 += gx * gx;
            acc.gy2 += gy * gy;
            acc.gxy += gx * gy;
            acc.g2 += gx * gx + gy * gy;
            acc.lap_sum += lap;
            acc.lap2_sum += lap * lap;
        }
    }

    let mut tile_scores: Vec<(f64, f64, u8, u8)> = Vec::with_capacity(TILE_COUNT);
    let (mut gw_sum, mut gw_wt) = (0.0, 0.0);
    let (mut dir_a, mut dir_b, mut dir_c) = (0.0, 0.0, 0.0);

    for (idx, acc) in tiles.iter().enumerate() {
        if acc.cnt == 0 {
            continue;
        }
        let inv_n = 1.0 / acc.cnt as f64;
        let t_rms = ((acc.g2 * inv_n).sqrt() - noise_grad_floor).max(0.0);
        let lap_mean = acc.lap_sum * inv_n;
        let lap_var = ((acc.lap2_sum * inv_n - lap_mean * lap_mean) - noise_lap_floor).max(0.0);
        let score =
            (100.0 * (1.0 - (-(0.20 * t_rms + 2.2 * lap_var) / 0.065).exp())).clamp(0.0, 100.0);

        let (tx, ty) = ((idx % TILE_GRID) as u8, (idx / TILE_GRID) as u8);
        let in_center = (2..=5).contains(&tx) && (2..=5).contains(&ty);
        let center_wt = if in_center { 1.35 } else { 1.0 };
        tile_scores.push((score, score * center_wt, tx, ty));
        gw_sum += score * center_wt;
        gw_wt += center_wt;

        if t_rms >= 0.008 {
            dir_a += (acc.gx2 * inv_n - noise_g2_axis).max(0.0);
            dir_b += (acc.gy2 * inv_n - noise_g2_axis).max(0.0);
            dir_c += acc.gxy * inv_n;
        }
    }

    if tile_scores.is_empty() {
        return FocusAnalysis::default();
    }

    let global_sharpness = (gw_sum / gw_wt.max(1e-9)).clamp(0.0, 100.0);
    let peak = tile_scores
        .iter()
        .copied()
        .max_by(|a, b| a.0.total_cmp(&b.0).then_with(|| a.1.total_cmp(&b.1)))
        .unwrap_or((0.0, 0.0, 0, 0));
    let (peak_sharpness, peak_tile) = (peak.0, (peak.2, peak.3));

    tile_scores.sort_by(|a, b| b.1.total_cmp(&a.1));
    let top_k = ((tile_scores.len() as f64 * 0.20).ceil() as usize).clamp(1, 12);
    let subject_sharpness =
        (tile_scores.iter().take(top_k).map(|t| t.0).sum::<f64>() / top_k as f64).clamp(0.0, 100.0);

    let bokeh_fraction = if peak_sharpness >= 40.0 {
        let soft_thresh = (peak_sharpness * 0.35).min(30.0);
        let soft_cnt = tile_scores.iter().filter(|t| t.0 < soft_thresh).count();
        (soft_cnt as f64 / tile_scores.len() as f64).clamp(0.0, 1.0)
    } else {
        0.0
    };

    let subj_weight = 0.50 + 0.28 * (bokeh_fraction / 0.35).min(1.0);
    let sharpness = (subj_weight * subject_sharpness + (1.0 - subj_weight) * global_sharpness)
        .clamp(0.0, 100.0);
    let blurriness = (100.0 - sharpness).clamp(0.0, 100.0);

    let dir_trace = dir_a + dir_b;
    let motion_blur_score = if dir_trace > 1e-8 {
        let coherence = ((dir_a - dir_b).hypot(2.0 * dir_c) / dir_trace).clamp(0.0, 1.0);
        (coherence * 100.0).clamp(0.0, 100.0)
    } else {
        0.0
    };

    FocusAnalysis {
        global_sharpness,
        subject_sharpness,
        sharpness,
        blurriness,
        motion_blur_score,
        bokeh_fraction,
        peak_tile,
    }
}

/// Computes specular-tolerant blown highlights, crushed shadows, and usable EV dynamic range.
pub fn compute_exposure_analysis(
    raw: &[u8],
    w: u32,
    h: u32,
    p02: f64,
    p98: f64,
) -> ExposureAnalysis {
    let (wu, hu) = (w as usize, h as usize);
    let px_cnt = wu.saturating_mul(hu);
    if px_cnt == 0 || raw.len() < px_cnt * 3 {
        return ExposureAnalysis::default();
    }

    let (mut blown_contig, mut specular_glints, mut ch_hi) = (0u64, 0u64, 0u64);
    let (mut crushed, mut ch_lo) = (0u64, 0u64);

    for y in 0..hu {
        let row_off = y * wu;
        let y_lo = y.saturating_sub(1);
        let y_hi = (y + 1).min(hu - 1);
        for x in 0..wu {
            let o = (row_off + x) * 3;
            let (r, g, b) = (raw[o], raw[o + 1], raw[o + 2]);
            let mx = r.max(g).max(b);
            let mn = r.min(g).min(b);
            ch_hi += u64::from(mx >= 252);
            ch_lo += u64::from(mn <= 3);

            if mx <= 8 && luma_10k(r, g, b) <= 50_000 {
                crushed += 1;
            }

            if is_blown_rgb(r, g, b) {
                let x_lo = x.saturating_sub(1);
                let x_hi = (x + 1).min(wu - 1);
                let mut nbr_blown = 0u8;
                'nbr: for ny in y_lo..=y_hi {
                    let nrow = ny * wu;
                    for nx in x_lo..=x_hi {
                        if nx == x && ny == y {
                            continue;
                        }
                        let no = (nrow + nx) * 3;
                        if is_blown_rgb(raw[no], raw[no + 1], raw[no + 2]) {
                            nbr_blown += 1;
                            if nbr_blown >= 2 {
                                break 'nbr;
                            }
                        }
                    }
                }
                if nbr_blown >= 2 {
                    blown_contig += 1;
                } else {
                    specular_glints += 1;
                }
            }
        }
    }

    let inv_px = 100.0 / px_cnt as f64;
    let p02_c = p02.clamp(0.0, 1.0);
    let p98_c = p98.clamp(0.0, 1.0);
    let dynamic_range_stops = ((p98_c + 0.004) / (p02_c + 0.004)).log2().max(0.0);
    let highlight_headroom_stops = (1.0 / p98_c.max(0.01)).log2().max(0.0);

    ExposureAnalysis {
        blown_highlights_pct: (blown_contig as f64 * inv_px).clamp(0.0, 100.0),
        channel_clipped_highlights_pct: (ch_hi as f64 * inv_px).clamp(0.0, 100.0),
        specular_glint_pct: (specular_glints as f64 * inv_px).clamp(0.0, 100.0),
        crushed_shadows_pct: (crushed as f64 * inv_px).clamp(0.0, 100.0),
        channel_clipped_shadows_pct: (ch_lo as f64 * inv_px).clamp(0.0, 100.0),
        dynamic_range_stops,
        highlight_headroom_stops,
    }
}
