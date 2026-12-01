//! Physical 35mm CineStill 800T Film Halation & Highlight Bloom (`ARCH-074`).
//! 2-ring 12-tap Gaussian specular scatter (inner `w1 = 0.14`, outer `w2 = 0.055`), Screen blend.

use rayon::prelude::*;

const INV_255: f32 = 1.0 / 255.0;
const W_INNER: f32 = 0.14;
const W_OUTER: f32 = 0.055;

/// Resolution-normalized halation tap radii `(r1, r2, diag2)` in pixels:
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

/// Uniform-patch halation evaluation (all 12 ring taps == center => `glow = core = E(center)`).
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

#[inline]
fn sample_glow(
    excess: &[f32],
    w: usize,
    h: usize,
    x: isize,
    y: isize,
    radii: (isize, isize, isize),
) -> f32 {
    let (r1, r2, d2) = radii;
    let (w_max, h_max) = ((w - 1) as isize, (h - 1) as isize);
    let at = |tx: isize, ty: isize| {
        excess[ty.clamp(0, h_max) as usize * w + tx.clamp(0, w_max) as usize]
    };
    let inner = at(x - r1, y) + at(x + r1, y) + at(x, y - r1) + at(x, y + r1);
    let outer = at(x - r2, y)
        + at(x + r2, y)
        + at(x, y - r2)
        + at(x, y + r2)
        + at(x - d2, y - d2)
        + at(x + d2, y - d2)
        + at(x - d2, y + d2)
        + at(x + d2, y + d2);
    W_INNER * inner + W_OUTER * outer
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
    let (stride, radii) = (w * ch, halation_radii_px(w, h, params.2));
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
        let (yi, row_off) = (y as isize, y * w);
        for x in 0..w {
            let glow = sample_glow(&excess, w, h, x as isize, yi, radii);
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

/// Applies 2-ring 12-tap Physical Film Halation in-place on an 8-bit RGB or RGBA buffer.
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

/// Applies 2-ring 12-tap Physical Film Halation in-place on a full-precision `f32` RGB buffer.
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
