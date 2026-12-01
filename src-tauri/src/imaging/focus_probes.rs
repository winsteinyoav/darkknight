//! Helper signal-processing probes for focus analysis: 4-axis motion blur, native 1:1 patch, and star FWHM.

use std::f64::consts::PI;

pub(crate) const INV_255: f64 = 1.0 / 255.0;
pub(crate) const MAD_TO_SIGMA: f64 = 0.247_100_37; // 1 / (6 * 0.67448975)
pub(crate) const PATCH_SIZE: usize = 128;

#[inline]
pub(crate) fn luma_u8(r: u8, g: u8, b: u8) -> f64 {
    (0.2126 * r as f64 + 0.7152 * g as f64 + 0.0722 * b as f64) * INV_255
}

#[inline]
pub(crate) fn immerkaer_at(b: &[f64], w: usize, r: usize, x: usize) -> f64 {
    let (u, m, d) = ((r - 1) * w, r * w, (r + 1) * w);
    (4.0 * b[m + x] - 2.0 * (b[u + x] + b[d + x] + b[m + x - 1] + b[m + x + 1])
        + (b[u + x - 1] + b[u + x + 1] + b[d + x - 1] + b[d + x + 1]))
        .abs()
}

#[inline]
pub(crate) fn sobel_g2(b: &[f64], w: usize, r: usize, x: usize) -> f64 {
    let (u, m, d) = ((r - 1) * w, r * w, (r + 1) * w);
    let gx = (b[u + x + 1] - b[u + x - 1] + 2.0 * (b[m + x + 1] - b[m + x - 1]) + b[d + x + 1]
        - b[d + x - 1])
        * 0.25;
    let gy = (b[d + x - 1] + 2.0 * b[d + x] + b[d + x + 1]
        - b[u + x - 1]
        - 2.0 * b[u + x]
        - b[u + x + 1])
        * 0.25;
    gx * gx + gy * gy
}

#[inline]
pub(crate) fn lap_at(b: &[f64], w: usize, r: usize, x: usize) -> f64 {
    let (u, m, d) = ((r - 1) * w, r * w, (r + 1) * w);
    b[u + x] + b[d + x] + b[m + x - 1] + b[m + x + 1] - 4.0 * b[m + x]
}

pub(crate) fn median_f64(vals: &mut [f64]) -> f64 {
    if vals.is_empty() {
        return 0.0;
    }
    let mid = vals.len() / 2;
    vals.select_nth_unstable_by(mid, |a, b| a.total_cmp(b));
    vals[mid]
}

pub(crate) fn hist_pct(hist: &[u32; 256], total: u64, frac: f64) -> f64 {
    let (target, mut acc) = (((total as f64 * frac).ceil().max(1.0)) as u64, 0u64);
    for (i, &c) in hist.iter().enumerate() {
        acc += c as u64;
        if acc >= target {
            return i as f64 * INV_255;
        }
    }
    1.0
}

pub(crate) fn gaussian5_separable(src: &[f64], w: usize, h: usize) -> Vec<f64> {
    let (mut tmp, mut dst, wm1, hm1) = (vec![0.0; w * h], vec![0.0; w * h], w - 1, h - 1);
    for y in 0..h {
        let r = y * w;
        for x in 0..w {
            tmp[r + x] = (src[r + x.saturating_sub(2)]
                + 4.0 * src[r + x.saturating_sub(1)]
                + 6.0 * src[r + x]
                + 4.0 * src[r + (x + 1).min(wm1)]
                + src[r + (x + 2).min(wm1)])
                * 0.0625;
        }
    }
    for y in 0..h {
        let (ym2, ym1, y0) = (y.saturating_sub(2) * w, y.saturating_sub(1) * w, y * w);
        let (yp1, yp2) = ((y + 1).min(hm1) * w, (y + 2).min(hm1) * w);
        for x in 0..w {
            dst[y0 + x] = (tmp[ym2 + x]
                + 4.0 * tmp[ym1 + x]
                + 6.0 * tmp[y0 + x]
                + 4.0 * tmp[yp1 + x]
                + tmp[yp2 + x])
                * 0.0625;
        }
    }
    dst
}

pub(crate) fn score_reblur_and_lap(
    rms_orig: f64,
    rms_blur: f64,
    lap_var: f64,
    tile_var: f64,
) -> f64 {
    let r = (rms_orig - rms_blur).max(0.0) / (rms_orig + 1e-6);
    let ac = lap_var.max(0.0).sqrt() / (rms_orig + 1e-6);
    let ac_gate = ((ac - 0.32) / 0.62).clamp(0.0, 1.0);
    let var_gate = tile_var / (tile_var + 0.0022);
    let s_reblur = 100.0 * (1.0 - (-(r * ac_gate * var_gate) / 0.135).exp());
    let s_lap = 100.0 * (1.0 - (-(lap_var / (tile_var + 0.0025)) / 0.55).exp());
    (0.70 * s_reblur + 0.30 * s_lap).clamp(0.0, 100.0)
}

/// 4-axis 1D directional re-blur asymmetry (`0°, 45°, 90°, 135°`) gated on tonal-range-normalized coarse energy.
pub(crate) fn compute_4axis_motion_blur(y: &[f64], w: usize, h: usize, est_noise: f64) -> f64 {
    if w < 7 || h < 7 || y.len() < w * h {
        return 0.0;
    }
    let mut hist = [0u32; 256];
    for &v in y.iter().take(w * h) {
        hist[(v * 255.0 + 0.5).clamp(0.0, 255.0) as usize] += 1;
    }
    let n_px = (w * h) as u64;
    let luma_range = (hist_pct(&hist, n_px, 0.95) - hist_pct(&hist, n_px, 0.05)).max(0.0);
    let contrast_scale = luma_range.clamp(0.18, 1.0);
    let dirs: [(isize, isize); 4] = [(1, 0), (1, 1), (0, 1), (-1, 1)];
    let (mut s_ax, mut e_ax, n2) = ([0.0; 4], [0.0; 4], est_noise * est_noise);
    for (di, &(dx, dy)) in dirs.iter().enumerate() {
        let (mut d2_o, mut d2_b, mut cnt) = (0.0, 0.0, 0u64);
        for row in 3..(h - 3) {
            for col in 3..(w - 3) {
                let at = |k: isize| {
                    y[((row as isize + k * dy) as usize) * w + (col as isize + k * dx) as usize]
                };
                let d0 = at(1) - at(0);
                let b0 = (at(-2) + 4.0 * at(-1) + 6.0 * at(0) + 4.0 * at(1) + at(2)) * 0.0625;
                let b1 = (at(-1) + 4.0 * at(0) + 6.0 * at(1) + 4.0 * at(2) + at(3)) * 0.0625;
                d2_o += d0 * d0;
                d2_b += (b1 - b0) * (b1 - b0);
                cnt += 1;
            }
        }
        let inv = 1.0 / cnt.max(1) as f64;
        let orig_d = (d2_o * inv - 2.4 * n2).max(0.0).sqrt();
        let blur_d = (d2_b * inv - 0.132 * n2).max(0.0).sqrt();
        s_ax[di] = (orig_d - blur_d).max(0.0) / (orig_d + 1e-6);
        e_ax[di] = blur_d;
    }
    let e_par = (0.0025 * contrast_scale).max(est_noise * 1.2);
    let e_perp = (0.008 * contrast_scale).max(est_noise * 2.0);
    let mut best = 0.0_f64;
    for &(a, b) in &[(0, 2), (1, 3)] {
        let ((s_hi, e_hi), (s_lo, e_lo)) = if s_ax[a] >= s_ax[b] {
            ((s_ax[a], e_ax[a]), (s_ax[b], e_ax[b]))
        } else {
            ((s_ax[b], e_ax[b]), (s_ax[a], e_ax[a]))
        };
        if e_hi >= e_perp && e_lo >= e_par && s_hi >= 0.20 {
            let asym = (s_hi - s_lo).max(0.0);
            let gate = ((0.41 - s_lo) / 0.14).clamp(0.0, 1.0);
            let ratio = asym / s_hi.max(1e-6);
            let sc = 100.0 * (asym / 0.18).min(1.0) * (0.60 + 0.40 * ratio) * gate;
            best = best.max(sc.clamp(0.0, 100.0));
        }
    }
    best
}

/// Stage 2 native 1:1 `128×128` micro-focus re-blur probe centered on `(cx, cy)`.
pub(crate) fn probe_native_patch(
    raw: &[u8],
    w: usize,
    h: usize,
    cx: usize,
    cy: usize,
) -> Option<f64> {
    let (pw, ph) = (w.min(PATCH_SIZE), h.min(PATCH_SIZE));
    if pw < 16 || ph < 16 {
        return None;
    }
    let x0 = cx.saturating_sub(pw / 2).min(w - pw);
    let y0 = cy.saturating_sub(ph / 2).min(h - ph);
    let mut y = Vec::with_capacity(pw * ph);
    for py in 0..ph {
        for px in 0..pw {
            let o = ((y0 + py) * w + x0 + px) * 3;
            y.push(luma_u8(raw[o], raw[o + 1], raw[o + 2]));
        }
    }
    let yb = gaussian5_separable(&y, pw, ph);
    let mut n_vals = Vec::with_capacity(pw * ph / 2);
    let (mut g2_o, mut g2_b, mut l1, mut l2, mut y1, mut y2, mut cnt) =
        (0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0u64);
    for r in 1..(ph - 1) {
        let (u, m, d) = ((r - 1) * pw, r * pw, (r + 1) * pw);
        for x in 1..(pw - 1) {
            if (0.02..0.98).contains(&y[m + x])
                && !((y[m + x + 1] - y[m + x - 1]).abs() + (y[d + x] - y[u + x]).abs() >= 0.12
                    && (yb[m + x + 1] - yb[m + x - 1]).abs() + (yb[d + x] - yb[u + x]).abs()
                        >= 0.08)
            {
                n_vals.push(immerkaer_at(&y, pw, r, x));
            }
            let lap = lap_at(&y, pw, r, x);
            g2_o += sobel_g2(&y, pw, r, x);
            g2_b += sobel_g2(&yb, pw, r, x);
            l1 += lap;
            l2 += lap * lap;
            y1 += y[m + x];
            y2 += y[m + x] * y[m + x];
            cnt += 1;
        }
    }
    let noise = if n_vals.len() >= 16 {
        median_f64(&mut n_vals) * MAD_TO_SIGMA
    } else {
        0.0
    };
    let (n2, inv) = (noise * noise, 1.0 / cnt.max(1) as f64);
    let rms_b = (g2_b * inv - 0.185 * n2).max(0.0).sqrt();
    if rms_b < 0.006_f64.max(noise * 2.2) {
        return None;
    }
    let rms_o = (g2_o * inv - 1.875 * n2).max(0.0).sqrt();
    let lap_var = ((l2 * inv - (l1 * inv).powi(2)) - 25.0 * n2).max(0.0);
    let y_var = ((y2 * inv - (y1 * inv).powi(2)) - n2).max(0.0);
    Some(score_reblur_and_lap(rms_o, rms_b, lap_var, y_var))
}

/// Pinpoint star FWHM focus detector for dark astro night frames.
pub(crate) fn detect_pinpoint_stars(raw: &[u8], w: usize, h: usize) -> Option<(f64, usize)> {
    let (cw, ch) = (w.min(1024), h.min(1024));
    if cw < 24 || ch < 24 {
        return None;
    }
    let (x0, y0) = ((w - cw) / 2, (h - ch) / 2);
    let (mut luma, mut hist) = (Vec::with_capacity(cw * ch), [0u32; 256]);
    for py in 0..ch {
        for px in 0..cw {
            let o = ((y0 + py) * w + x0 + px) * 3;
            let lv = luma_u8(raw[o], raw[o + 1], raw[o + 2]);
            hist[(lv * 255.0 + 0.5).clamp(0.0, 255.0) as usize] += 1;
            luma.push(lv);
        }
    }
    let total = (cw * ch) as u64;
    let bg_med = hist_pct(&hist, total, 0.50);
    let bg_sigma = (bg_med - hist_pct(&hist, total, 0.16)).max(INV_255);
    let thresh = (bg_med + 6.0 * bg_sigma).max(bg_med + 0.12);

    let mut peaks = Vec::new();
    for y in 7..(ch - 7) {
        for x in 7..(cw - 7) {
            let v = luma[y * cw + x];
            if v > thresh
                && (-1isize..=1).all(|dy| {
                    (-1isize..=1).all(|dx| {
                        (dx == 0 && dy == 0) || {
                            let nv = luma
                                [((y as isize + dy) as usize) * cw + (x as isize + dx) as usize];
                            nv < v || (nv == v && (dy > 0 || (dy == 0 && dx > 0)))
                        }
                    })
                })
            {
                peaks.push((v, x, y));
            }
        }
    }
    peaks.sort_by(|a, b| b.0.total_cmp(&a.0));

    let (mut accepted, mut fwhms) = (Vec::<(usize, usize)>::new(), Vec::new());
    for (pv, px, py) in peaks {
        if accepted.len() >= 48 {
            break;
        }
        if accepted
            .iter()
            .any(|&(ax, ay)| ax.abs_diff(px) < 7 && ay.abs_diff(py) < 7)
        {
            continue;
        }
        let half_v = bg_med + 0.5 * (pv - bg_med);
        let (mut n_half, mut b_hi, mut b_tot) = (0usize, 0usize, 0usize);
        for dy in -7isize..=7 {
            for dx in -7isize..=7 {
                let lv = luma[((py as isize + dy) as usize) * cw + (px as isize + dx) as usize];
                let hi = usize::from(lv >= half_v);
                n_half += hi;
                if dx.abs() == 7 || dy.abs() == 7 {
                    b_tot += 1;
                    b_hi += hi;
                }
            }
        }
        if (1..=90).contains(&n_half) && b_hi * 4 < b_tot {
            accepted.push((px, py));
            fwhms.push(2.0 * (n_half as f64 / PI).sqrt());
        }
    }
    if fwhms.len() < 3 {
        return None;
    }
    let med = median_f64(&mut fwhms);
    let score = (100.0 * (1.0 - ((med - 1.2).max(0.0) / 4.2).powf(1.35))).clamp(5.0, 96.0);
    Some((score, accepted.len()))
}
