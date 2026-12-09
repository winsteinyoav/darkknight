//! Physical 35mm CineStill 800T Film Halation & Highlight Bloom (`ARCH-074` + `v0.82.0`).
//! Smooth 25-tap concentric multi-ring Gaussian specular scatter (1 center + 8 @ 0.38*r +
//! 8 @ 0.72*r + 8 @ 1.15*r with golden-ratio octant phase offsets 0.0 / 0.30 / 0.60 rad,
//! continuous radius up to 32px), Screen blend — 100% parity with WebGL2 & TS CPU.

use rayon::prelude::*;

const INV_255: f32 = 1.0 / 255.0;

/// Center tap weight matching WebGL2/TS `HALATION_CENTER_WEIGHT` (total 25-tap sum == 1.0000).
pub const HALATION_CENTER_WEIGHT: f32 = 0.058_716;

/// 24 non-center concentric ring taps `[dx, dy, weight]` (8 @ 0.38*r phase 0.0,
/// 8 @ 0.72*r phase 0.30 rad, 8 @ 1.15*r phase 0.60 rad; Gaussian sigma = 0.85*r).
/// Exact 3-way parity with `HALATION_25_RING_TAPS` in `src/engine/pipeline/halation.ts` & GLSL.
pub const HALATION_24_RING_TAPS: [(f32, f32, f32); 24] = [
    // Ring 0: r = 0.38, phase = 0.0, w = 0.053132
    (0.380_000_0, 0.000_000_0, 0.053_132),
    (0.268_700_6, 0.268_700_6, 0.053_132),
    (0.000_000_0, 0.380_000_0, 0.053_132),
    (-0.268_700_6, 0.268_700_6, 0.053_132),
    (-0.380_000_0, 0.000_000_0, 0.053_132),
    (-0.268_700_6, -0.268_700_6, 0.053_132),
    (0.000_000_0, -0.380_000_0, 0.053_132),
    (0.268_700_6, -0.268_700_6, 0.053_132),
    // Ring 1: r = 0.72, phase = 0.30 rad, w = 0.041016
    (0.687_842_3, 0.212_774_6, 0.041_016),
    (0.335_923_6, 0.636_832_3, 0.041_016),
    (-0.212_774_6, 0.687_842_3, 0.041_016),
    (-0.636_832_3, 0.335_923_6, 0.041_016),
    (-0.687_842_3, -0.212_774_6, 0.041_016),
    (-0.335_923_6, -0.636_832_3, 0.041_016),
    (0.212_774_6, -0.687_842_3, 0.041_016),
    (0.636_832_3, -0.335_923_6, 0.041_016),
    // Ring 2: r = 1.15, phase = 0.60 rad, w = 0.023511
    (0.949_135_6, 0.649_339_4, 0.023_511),
    (0.211_987_0, 1.130_292_7, 0.023_511),
    (-0.649_339_4, 0.949_135_6, 0.023_511),
    (-1.130_292_7, 0.211_987_0, 0.023_511),
    (-0.949_135_6, -0.649_339_4, 0.023_511),
    (-0.211_987_0, -1.130_292_7, 0.023_511),
    (0.649_339_4, -0.949_135_6, 0.023_511),
    (1.130_292_7, -0.211_987_0, 0.023_511),
];

/// Legacy resolution-normalized integer halation tap radii `(r1, r2, diag2)` in pixels:
/// `r1 = clamp(round(0.003 * spread * max(W, H)), 1, 8)`, `r2 = 2 * r1`, `diag2 = round(0.707 * r2)`.
#[inline]
pub fn halation_radii_px(width: usize, height: usize, spread_pct: f32) -> (isize, isize, isize) {
    let spread = if spread_pct.is_finite() {
        (spread_pct / 100.0).clamp(0.10, 1.0)
    } else {
        0.50
    };
    let r1 = (0.003 * spread * width.max(height) as f32)
        .round()
        .clamp(1.0, 8.0);
    let r2 = 2.0 * r1;
    (r1 as isize, r2 as isize, (0.707 * r2).round() as isize)
}

/// Scale-invariant continuous halation base radius (`v0.82.0`), exact match to WebGL2/TS:
/// `r1 = clamp(long_edge * (0.0012 + clamp(spread/100, 0.10, 1.0) * 0.0020), 1.5, 32.0)`.
/// Outer ring reaches `1.15 * r1`.
#[inline]
pub fn halation_radius_f32(width: usize, height: usize, spread_pct: f32) -> f32 {
    let spread = if spread_pct.is_finite() {
        (spread_pct / 100.0).clamp(0.10, 1.0)
    } else {
        0.50
    };
    let long_edge = width.max(height).max(1) as f32;
    (long_edge * (0.0012 + spread * 0.0020)).clamp(1.5, 32.0)
}

/// Specular excess `E(q) = max(0, dot(q, Rec709) - thresh) / max(1 - thresh, 0.05)`.
#[inline]
pub fn specular_excess(r: f32, g: f32, b: f32, thresh: f32) -> f32 {
    let lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    (lum - thresh).max(0.0) / (1.0 - thresh).max(0.05)
}

/// CineStill 800T warm red-orange emulsion bloom + Screen blend onto `(r, g, b)`.
#[inline]
pub fn apply_halation_blend(
    r: f32,
    g: f32,
    b: f32,
    glow: f32,
    core: f32,
    amt: f32,
) -> (f32, f32, f32) {
    if glow <= 0.0 && core <= 0.0 {
        return (r, g, b);
    }
    let (gw, cw) = (glow * (amt * 0.85), core * (amt * 0.20));
    let hr = (gw + cw).clamp(0.0, 1.0);
    let hg = (gw * 0.34 + cw * 0.82).clamp(0.0, 1.0);
    let hb = (gw * 0.08 + cw * 0.60).clamp(0.0, 1.0);
    (
        (1.0 - (1.0 - r) * (1.0 - hr)).clamp(0.0, 1.0),
        (1.0 - (1.0 - g) * (1.0 - hg)).clamp(0.0, 1.0),
        (1.0 - (1.0 - b) * (1.0 - hb)).clamp(0.0, 1.0),
    )
}

/// Uniform-patch halation evaluation (all 25 ring taps == center => `glow = core = E(center)`).
#[inline]
pub fn apply_halation_uniform_px(
    r: f32,
    g: f32,
    b: f32,
    amount_pct: f32,
    threshold_pct: f32,
) -> (f32, f32, f32) {
    let Some((amt, thresh)) = resolve_params(amount_pct, threshold_pct) else {
        return (r, g, b);
    };
    let e = specular_excess(r, g, b, thresh);
    apply_halation_blend(r, g, b, e, e, amt)
}

#[inline]
fn resolve_params(amount_pct: f32, threshold_pct: f32) -> Option<(f32, f32)> {
    if !amount_pct.is_finite() || amount_pct <= 0.0 {
        return None;
    }
    let amt = (amount_pct / 100.0).clamp(0.0, 1.0);
    let thresh = if threshold_pct.is_finite() {
        (threshold_pct / 100.0).clamp(0.50, 0.98)
    } else {
        0.82
    };
    Some((amt, thresh))
}

#[inline(always)]
fn sample_excess_bilinear(excess: &[f32], w: usize, h: usize, fx: f32, fy: f32) -> f32 {
    let cx = fx.clamp(0.0, (w - 1) as f32);
    let cy = fy.clamp(0.0, (h - 1) as f32);
    let x0 = cx as usize;
    let y0 = cy as usize;
    let x1 = (x0 + 1).min(w - 1);
    let y1 = (y0 + 1).min(h - 1);
    let tx = cx - x0 as f32;
    let ty = cy - y0 as f32;
    let ix = 1.0 - tx;
    let iy = 1.0 - ty;
    let r0 = y0 * w;
    let r1 = y1 * w;
    excess[r0 + x0] * (ix * iy)
        + excess[r0 + x1] * (tx * iy)
        + excess[r1 + x0] * (ix * ty)
        + excess[r1 + x1] * (tx * ty)
}

#[inline]
fn sample_glow_25tap(excess: &[f32], w: usize, h: usize, x: usize, y: usize, r1: f32) -> f32 {
    let fx = x as f32;
    let fy = y as f32;
    let mut sum = HALATION_CENTER_WEIGHT * excess[y * w + x];
    for &(ox, oy, wt) in &HALATION_24_RING_TAPS {
        sum += wt * sample_excess_bilinear(excess, w, h, fx + ox * r1, fy + oy * r1);
    }
    sum
}

fn run_halation<T: Copy + Send + Sync>(
    buf: &mut [T],
    dims: (usize, usize, usize),
    params: (f32, f32, f32),
    to_f32: impl Fn(T) -> f32 + Sync,
    from_f32: impl Fn(f32) -> T + Sync,
) {
    let (w, h, ch) = dims;
    let Some((amt, thresh)) = resolve_params(params.0, params.1) else {
        return;
    };
    if w == 0 || h == 0 || ch < 3 || buf.len() < w * h * ch {
        return;
    }
    let stride = w * ch;
    let r1 = halation_radius_f32(w, h, params.2);
    let mut excess = vec![0.0_f32; w * h];
    excess
        .par_chunks_mut(w)
        .enumerate()
        .for_each(|(y, ex_row)| {
            let row = &buf[y * stride..(y + 1) * stride];
            for (x, slot) in ex_row.iter_mut().enumerate() {
                let i = x * ch;
                *slot = specular_excess(
                    to_f32(row[i]),
                    to_f32(row[i + 1]),
                    to_f32(row[i + 2]),
                    thresh,
                );
            }
        });
    buf.par_chunks_mut(stride).enumerate().for_each(|(y, row)| {
        let row_off = y * w;
        for x in 0..w {
            let glow = sample_glow_25tap(&excess, w, h, x, y, r1);
            let core = excess[row_off + x];
            if glow <= 0.0 && core <= 0.0 {
                continue;
            }
            let i = x * ch;
            let (r, g, b) = apply_halation_blend(
                to_f32(row[i]),
                to_f32(row[i + 1]),
                to_f32(row[i + 2]),
                glow,
                core,
                amt,
            );
            row[i] = from_f32(r);
            row[i + 1] = from_f32(g);
            row[i + 2] = from_f32(b);
        }
    });
}

/// Applies smooth 25-tap concentric Physical Film Halation in-place on an 8-bit RGB or RGBA buffer.
pub fn apply_halation_in_place(
    raw: &mut [u8],
    w: usize,
    h: usize,
    ch: usize,
    amount_pct: f32,
    threshold_pct: f32,
    spread_pct: f32,
) {
    run_halation(
        raw,
        (w, h, ch),
        (amount_pct, threshold_pct, spread_pct),
        |v| v as f32 * INV_255,
        |v| (v * 255.0).round() as u8,
    );
}

/// Applies smooth 25-tap concentric Physical Film Halation in-place on a full-precision `f32` RGB buffer.
pub fn apply_halation_f32(
    buf: &mut [f32],
    w: usize,
    h: usize,
    amount_pct: f32,
    threshold_pct: f32,
    spread_pct: f32,
) {
    run_halation(
        buf,
        (w, h, 3),
        (amount_pct, threshold_pct, spread_pct),
        |v| v,
        |v| v,
    );
}
