//! Sprint v0.62.0 — Direct 14-Bit Raw Bayer Sensor Quality & Noise Analyzer.
//!
//! Reads the literal 2×2 Bayer CFA sensor array zero-copy (skipping expensive 5×5 MHC demosaic
//! and avoiding 100+ MB per-thread buffer clones!) so duplicate/burst culling measures:
//! - True physical sensor noise via diagonally adjacent `G1 - G2` green photosites
//!   in flat unclipped sensor tiles (zero in-camera JPEG NR, sharpening, or aliasing!)
//! - True half-resolution (`W/2 × H/2`, e.g. 3000×2000) raw linear green micro-focus
//! - True 14-bit unrecoverable RAW sensor highlight clipping (`>= 99.2%` of white level).
//!
//! Strictly rejects non-2×2 CFAs (Fujifilm X-Trans 6×6, Quad-Bayer, Monochrome/LinearRaw) so
//! those fall back cleanly to our native 1:1 smooth-patch RGB analyzer without false noise.

use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::Path;

use rawler::rawimage::RawPhotometricInterpretation;
use rawler::RawImageData;

use crate::raw::{is_raw_path, resolve_crop_rect};

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct RawSensorMetrics {
    /// Physical `G1 - G2` green-photosite sensor noise sigma in `[0, 1]` perceptual sqrt scale.
    pub sensor_noise_sigma: f64,
    /// Confidence in `[0, 1]` based on count of flat unclipped sensor tiles.
    pub sensor_noise_confidence: f64,
    /// Raw half-res linear green sharpness (`0..=100`, unaffected by JPEG sharpening).
    pub raw_sharpness: f64,
    /// Percentage of Bayer quads with true unrecoverable 14-bit highlight saturation (`0..=100`).
    pub raw_blown_pct: f64,
    /// Percentage of Bayer quads crushed near sensor black floor (`0..=100`).
    pub raw_crushed_pct: f64,
}

/// Zero-copy view over rawler's integer or float sensor plane (eliminates 100+ MB `Vec<f32>` clones).
#[derive(Clone, Copy)]
enum RawSamplePlane<'a> {
    U16(&'a [u16]),
    F32(&'a [f32]),
}

impl<'a> RawSamplePlane<'a> {
    #[inline]
    fn len(self) -> usize {
        match self {
            Self::U16(v) => v.len(),
            Self::F32(v) => v.len(),
        }
    }

    #[inline]
    fn get_finite(self, idx: usize) -> f32 {
        match self {
            Self::U16(v) => v[idx] as f32,
            Self::F32(v) => {
                let x = v[idx];
                if x.is_finite() {
                    x
                } else {
                    0.0
                }
            }
        }
    }
}

/// Strict 2×2 standard RGB Bayer validator (`[1 R, 2 G, 1 B]`). Rejects X-Trans 6×6 & Quad-Bayer!
fn find_strict_bayer_2x2_green_offsets(cfa: &rawler::CFA) -> Option<[(usize, usize); 2]> {
    if cfa.width != 2 || cfa.height != 2 {
        return None;
    }
    let mut counts = [0u8; 3];
    let mut greens = Vec::with_capacity(2);
    for dy in 0..2 {
        for dx in 0..2 {
            let c = cfa.color_at(dy, dx);
            if c > 2 {
                return None;
            }
            counts[c] += 1;
            if c == 1 {
                greens.push((dx, dy));
            }
        }
    }
    if counts == [1, 2, 1] && greens.len() == 2 {
        Some([greens[0], greens[1]])
    } else {
        None
    }
}

#[allow(clippy::too_many_arguments)]
fn analyze_bayer_samples_zero_copy(
    plane: RawSamplePlane<'_>,
    w: usize,
    h: usize,
    crop: (usize, usize, usize, usize),
    bl: [f32; 4],
    wl: [f32; 4],
    g_offsets: [(usize, usize); 2],
) -> Option<RawSensorMetrics> {
    let required = w.checked_mul(h)?;
    if plane.len() < required {
        return None;
    }
    if !bl.iter().all(|v| v.is_finite()) || !wl.iter().all(|v| v.is_finite()) {
        return None;
    }

    let (cx, cy, cw, ch) = crop;
    let x_start = cx + (cx & 1);
    let y_start = cy + (cy & 1);
    let qw = (cw.saturating_sub(cx & 1)) / 2;
    let qh = (ch.saturating_sub(cy & 1)) / 2;
    if qw < 16 || qh < 16 || x_start + qw * 2 > w || y_start + qh * 2 > h {
        return None;
    }

    // Exact per-photosite black/white level indexing (handles RGGB, BGGR, GRBG, GBRG!)
    let [(g1x, g1y), (g2x, g2y)] = g_offsets;
    let g1_idx = g1y * 2 + g1x;
    let g2_idx = g2y * 2 + g2x;
    let g1_bl = bl[g1_idx];
    let g2_bl = bl[g2_idx];
    let g1_span = wl[g1_idx] - g1_bl;
    let g2_span = wl[g2_idx] - g2_bl;
    if g1_span <= 1e-6 || g2_span <= 1e-6 {
        return None;
    }
    let inv_g1 = 1.0 / g1_span;
    let inv_g2 = 1.0 / g2_span;

    let min_wl = wl.iter().copied().fold(f32::INFINITY, f32::min);
    let max_bl = bl.iter().copied().fold(f32::NEG_INFINITY, f32::max);
    if min_wl <= max_bl + 1e-6 {
        return None;
    }
    let clip_hi_thresh = max_bl + (min_wl - max_bl) * 0.992;
    let crush_lo_thresh = max_bl + (min_wl - max_bl) * 0.004;

    // 1. Subsampled quad clipping stats
    let mut blown_q = 0u64;
    let mut crushed_q = 0u64;
    let mut total_q = 0u64;
    let q_step = (qw.max(qh) / 300).max(1);
    let mut qy = 0usize;
    while qy < qh {
        let sy = y_start + qy * 2;
        let row0 = sy * w;
        let row1 = (sy + 1) * w;
        let mut qx = 0usize;
        while qx < qw {
            let sx = x_start + qx * 2;
            let s00 = plane.get_finite(row0 + sx);
            let s10 = plane.get_finite(row0 + sx + 1);
            let s01 = plane.get_finite(row1 + sx);
            let s11 = plane.get_finite(row1 + sx + 1);
            if s00 >= clip_hi_thresh
                && s10 >= clip_hi_thresh
                && s01 >= clip_hi_thresh
                && s11 >= clip_hi_thresh
            {
                blown_q += 1;
            }
            if s00 <= crush_lo_thresh
                && s10 <= crush_lo_thresh
                && s01 <= crush_lo_thresh
                && s11 <= crush_lo_thresh
            {
                crushed_q += 1;
            }
            total_q += 1;
            qx += q_step;
        }
        qy += q_step;
    }

    // 2. 8×8 native Bayer tiles (16×16 quads = 32×32 photosites per tile)
    const TILE_GRID: usize = 8;
    const Q_TILE: usize = 16;
    let gx_cnt = TILE_GRID.min(qw / Q_TILE).max(1);
    let gy_cnt = TILE_GRID.min(qh / Q_TILE).max(1);

    let mut tile_g = vec![0.0_f32; Q_TILE * Q_TILE];
    let mut tile_diff = vec![0.0_f32; Q_TILE * Q_TILE];
    let mut flat_diffs = Vec::with_capacity(Q_TILE * Q_TILE);
    let mut noise_tiles = Vec::with_capacity(gx_cnt * gy_cnt);
    let mut raw_lap_tiles: Vec<(f64, f64)> = Vec::with_capacity(gx_cnt * gy_cnt);

    const MAD_DIFF_TO_SIGMA: f64 = 1.4826 / std::f64::consts::SQRT_2;

    for gy in 0..gy_cnt {
        let qy0 = if gy_cnt == 1 {
            0
        } else {
            (gy * (qh - Q_TILE)) / (gy_cnt - 1)
        };
        for gx in 0..gx_cnt {
            let qx0 = if gx_cnt == 1 {
                0
            } else {
                (gx * (qw - Q_TILE)) / (gx_cnt - 1)
            };

            for dy in 0..Q_TILE {
                let sy = y_start + (qy0 + dy) * 2;
                let row_g1 = (sy + g1y) * w;
                let row_g2 = (sy + g2y) * w;
                let dst = dy * Q_TILE;
                for dx in 0..Q_TILE {
                    let sx = x_start + (qx0 + dx) * 2;
                    let g1_lin =
                        ((plane.get_finite(row_g1 + sx + g1x) - g1_bl) * inv_g1).clamp(0.0, 1.0);
                    let g2_lin =
                        ((plane.get_finite(row_g2 + sx + g2x) - g2_bl) * inv_g2).clamp(0.0, 1.0);
                    let g1_p = g1_lin.sqrt();
                    let g2_p = g2_lin.sqrt();
                    tile_g[dst + dx] = 0.5 * (g1_p + g2_p);
                    tile_diff[dst + dx] = (g1_p - g2_p).abs();
                }
            }

            flat_diffs.clear();
            let mut lap_energy = 0.0_f64;
            let mut lap_cnt = 0usize;
            for dy in 1..(Q_TILE - 1) {
                let (u, m, d) = ((dy - 1) * Q_TILE, dy * Q_TILE, (dy + 1) * Q_TILE);
                for dx in 1..(Q_TILE - 1) {
                    let c = tile_g[m + dx];
                    let g_grad = (tile_g[m + dx + 1] - tile_g[m + dx - 1]).abs()
                        + (tile_g[d + dx] - tile_g[u + dx]).abs();
                    if c > 0.06 && c < 0.94 && g_grad < 0.06 {
                        flat_diffs.push(tile_diff[m + dx] as f64);
                    }
                    let lap = (4.0 * c
                        - tile_g[m + dx - 1]
                        - tile_g[m + dx + 1]
                        - tile_g[u + dx]
                        - tile_g[d + dx])
                        .abs() as f64;
                    lap_energy += lap;
                    lap_cnt += 1;
                }
            }

            let tile_sigma = if flat_diffs.len() >= 24 {
                flat_diffs.sort_by(|a, b| a.total_cmp(b));
                let med = flat_diffs[flat_diffs.len() / 2];
                let s = med * MAD_DIFF_TO_SIGMA;
                noise_tiles.push(s);
                s
            } else {
                0.0
            };

            if lap_cnt > 0 {
                raw_lap_tiles.push((lap_energy / lap_cnt as f64, tile_sigma));
            }
        }
    }

    // Compute global sensor_noise_sigma FIRST so high-ISO tiles with < 24 flat pixels
    // still subtract the global sensor noise floor (prevents grain from inflating sharpness!).
    let (sensor_noise_sigma, sensor_noise_confidence) = if noise_tiles.is_empty() {
        (0.0, 0.0)
    } else {
        noise_tiles.sort_by(|a, b| a.total_cmp(b));
        let p20 = ((noise_tiles.len() - 1) * 20) / 100;
        let conf = (noise_tiles.len() as f64 / 8.0).clamp(0.0, 1.0);
        (noise_tiles[p20], conf)
    };

    let mut sharp_tiles: Vec<f64> = raw_lap_tiles
        .into_iter()
        .map(|(raw_lap, tile_sigma)| {
            let floor = tile_sigma.max(sensor_noise_sigma);
            (raw_lap - floor * 1.4).max(0.0)
        })
        .collect();

    let raw_sharpness = if sharp_tiles.is_empty() {
        50.0
    } else {
        sharp_tiles.sort_by(|a, b| b.total_cmp(a));
        let top_k = (sharp_tiles.len() / 5).max(1);
        let mean_top = sharp_tiles[..top_k].iter().sum::<f64>() / top_k as f64;
        (100.0 * (1.0 - (-mean_top / 0.055).exp())).clamp(0.0, 100.0)
    };

    let denom = total_q.max(1) as f64;
    Some(RawSensorMetrics {
        sensor_noise_sigma,
        sensor_noise_confidence,
        raw_sharpness,
        raw_blown_pct: (blown_q as f64 / denom) * 100.0,
        raw_crushed_pct: (crushed_q as f64 / denom) * 100.0,
    })
}

/// Pure-math entry point for `&[f32]` unit tests.
#[allow(clippy::too_many_arguments)]
pub fn analyze_bayer_plane_direct(
    samples: &[f32],
    w: usize,
    h: usize,
    crop: (usize, usize, usize, usize),
    bl: [f32; 4],
    wl: [f32; 4],
    g_offsets: [(usize, usize); 2],
) -> Option<RawSensorMetrics> {
    analyze_bayer_samples_zero_copy(RawSamplePlane::F32(samples), w, h, crop, bl, wl, g_offsets)
}

/// Decodes a camera RAW file directly into 14-bit sensor metrics zero-copy without demosaicing.
pub fn analyze_raw_sensor_direct(path: &Path) -> Option<RawSensorMetrics> {
    if !is_raw_path(path) {
        return None;
    }
    let path_buf = path.to_path_buf();
    let raw = catch_unwind(AssertUnwindSafe(move || rawler::decode_file(&path_buf)))
        .ok()?
        .ok()?;
    if raw.cpp != 1 || raw.width < 32 || raw.height < 32 {
        return None;
    }
    // Strictly require 2×2 Bayer CFA (rejects Fujifilm X-Trans 6×6, Quad-Bayer, LinearRaw!)
    let cfa = match &raw.photometric {
        RawPhotometricInterpretation::Cfa(cfg) => &cfg.cfa,
        _ => return None,
    };
    let g_offsets = find_strict_bayer_2x2_green_offsets(cfa)?;
    let raw_bl = raw.blacklevel.as_bayer_array();
    let raw_wl = raw.whitelevel.as_bayer_array();
    let (plane, bl, wl) = match &raw.data {
        RawImageData::Integer(v) => (RawSamplePlane::U16(v.as_slice()), raw_bl, raw_wl),
        RawImageData::Float(v) => {
            // Handle normalized [0.0, 1.0] float DNGs cleanly (mirrors src-tauri/src/raw/mod.rs)
            let sample_step = (v.len() / 2048).max(1);
            let max_sample = v
                .iter()
                .step_by(sample_step)
                .copied()
                .filter(|x| x.is_finite())
                .fold(0.0_f32, f32::max);
            let is_norm = max_sample <= 2.0 && raw_wl.iter().any(|&w| w > 2.0);
            if is_norm {
                (RawSamplePlane::F32(v.as_slice()), [0.0; 4], [1.0; 4])
            } else {
                (RawSamplePlane::F32(v.as_slice()), raw_bl, raw_wl)
            }
        }
    };
    let crop = resolve_crop_rect(&raw)
        .map(|(x, y, cw, ch)| (x as usize, y as usize, cw as usize, ch as usize))
        .unwrap_or((0, 0, raw.width, raw.height));
    analyze_bayer_samples_zero_copy(plane, raw.width, raw.height, crop, bl, wl, g_offsets)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_bayer_g1_g2_separates_clean_textured_from_noisy_sensor() {
        let (w, h) = (256usize, 256usize);
        let bl = [512.0; 4];
        let wl = [16383.0; 4];
        let g_off = [(1, 0), (0, 1)]; // RGGB

        let mut clean = vec![4500.0_f32; w * h];
        for y in 0..h {
            for x in 0..w {
                if (x / 16) % 2 == 0 && y < 64 {
                    clean[y * w + x] = 9500.0;
                }
            }
        }
        let m_clean =
            analyze_bayer_plane_direct(&clean, w, h, (0, 0, w, h), bl, wl, g_off).unwrap();
        assert!(m_clean.sensor_noise_sigma < 0.003);
        assert!(m_clean.sensor_noise_confidence >= 0.8);

        let mut noisy = vec![4500.0_f32; w * h];
        for y in 0..h {
            for x in 0..w {
                let hash = ((x.wrapping_mul(374761393) ^ y.wrapping_mul(668265263)) & 255) as f32;
                let jitter = (hash / 255.0 - 0.5) * 2600.0;
                noisy[y * w + x] = (4500.0 + jitter).clamp(512.0, 16383.0);
            }
        }
        let m_noisy =
            analyze_bayer_plane_direct(&noisy, w, h, (0, 0, w, h), bl, wl, g_off).unwrap();
        assert!(m_noisy.sensor_noise_sigma > 0.035);

        // Truncated buffer & inverted bl/wl must cleanly return None (never panic)
        assert!(
            analyze_bayer_plane_direct(&clean[..100], w, h, (0, 0, w, h), bl, wl, g_off).is_none()
        );
        assert!(analyze_bayer_plane_direct(&clean, w, h, (0, 0, w, h), wl, bl, g_off).is_none());
    }
}
