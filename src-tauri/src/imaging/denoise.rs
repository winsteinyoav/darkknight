use rayon::prelude::*;

use crate::imaging::color_math::{mix, smoothstep, PixelSample};

const SP5_1D: [f32; 5] = [0.606_530_66, 0.882_496_9, 1.0, 0.882_496_9, 0.606_530_66];

fn star_ring_radius_px(w: usize, h: usize) -> usize {
    (0.0008 * w.max(h) as f32).round().clamp(2.0, 5.0) as usize
}
fn chroma_guide_sigma_y(y_val: f32) -> f32 {
    0.03 + 0.085 * y_val.max(0.0).sqrt()
}
fn sanitize(v: f32, fallback: f32) -> f32 {
    if v.is_finite() {
        v.clamp(0.0, 100.0)
    } else {
        fallback
    }
}
fn clamp_i(v: isize, max_i: isize) -> usize {
    v.clamp(0, max_i) as usize
}
fn tri(c: isize, step: isize, max_i: isize, scale: usize) -> [usize; 3] {
    [
        clamp_i(c - step, max_i) * scale,
        clamp_i(c, max_i) * scale,
        clamp_i(c + step, max_i) * scale,
    ]
}
fn bilerp_coord(p: usize, scale: f32, max_i: usize) -> (usize, usize, f32) {
    let g = (p as f32 + 0.5) * scale - 0.5;
    let c0 = clamp_i(g.floor() as isize, max_i as isize);
    (c0, (c0 + 1).min(max_i), (g - c0 as f32).clamp(0.0, 1.0))
}
#[inline(always)]
fn read_rgb<T: PixelSample>(src: &[T], idx: usize) -> (f32, f32, f32) {
    (
        src[idx].to_unit(),
        src[idx + 1].to_unit(),
        src[idx + 2].to_unit(),
    )
}
fn validated_total(raw_len: usize, w: usize, h: usize, ch: usize) -> Option<usize> {
    let total = w.checked_mul(h)?.checked_mul(ch)?;
    (total > 0 && ch >= 3 && raw_len >= total).then_some(total)
}
fn par_chroma<F: Fn(usize, &mut [f32], &mut [f32]) + Sync>(
    cb: &mut [f32],
    cr: &mut [f32],
    w: usize,
    op: F,
) {
    cb.par_chunks_mut(w)
        .zip(cr.par_chunks_mut(w))
        .enumerate()
        .for_each(|(y, (a, b))| op(y, a, b));
}

/// Resolution-normalized Noise Reduction neighbor radius matching WebGL2 & TypeScript:
/// `rad = max(1, round(0.0015 * max(w, h)))`.
#[inline]
pub fn denoise_radius_px(width: usize, height: usize) -> usize {
    (0.0015 * width.max(height) as f32).round().max(1.0) as usize
}

/// Converts normalized RGB `[0, 1]` to BT.601 YCbCr (with centered chroma `Cb, Cr ∈ [-0.5, 0.5]`).
#[inline]
pub fn rgb_to_ycbcr(r: f32, g: f32, b: f32) -> (f32, f32, f32) {
    (
        0.299 * r + 0.587 * g + 0.114 * b,
        -0.168_736 * r - 0.331_264 * g + 0.5 * b,
        0.5 * r - 0.418_688 * g - 0.081_312 * b,
    )
}

/// Converts BT.601 YCbCr back to clamped normalized RGB `[0, 1]`.
#[inline]
pub fn ycbcr_to_rgb(y: f32, cb: f32, cr: f32) -> (f32, f32, f32) {
    (
        (y + 1.402 * cr).clamp(0.0, 1.0),
        (y - 0.344_136 * cb - 0.714_136 * cr).clamp(0.0, 1.0),
        (y + 1.772 * cb).clamp(0.0, 1.0),
    )
}

/// Shared Sprint 8 parallel 5-tap cross-stencil pass preserving alpha when `ch == 4`.
fn run_5tap_pass<T: PixelSample, F>(src: &[T], dst: &mut [T], dims: (usize, usize, usize), op: F)
where
    F: Fn((f32, f32, f32), [(f32, f32, f32); 4]) -> (f32, f32, f32) + Sync,
{
    let (w, h, ch) = dims;
    let (rad, stride, w_max, h_max) = (denoise_radius_px(w, h), w * ch, w - 1, h - 1);
    dst.par_chunks_mut(stride)
        .enumerate()
        .for_each(|(y, dst_row)| {
            let (row, row_up, row_dn) = (
                y * stride,
                y.saturating_sub(rad) * stride,
                (y + rad).min(h_max) * stride,
            );
            for x in 0..w {
                let (i, il, ir) = (
                    x * ch,
                    x.saturating_sub(rad) * ch,
                    (x + rad).min(w_max) * ch,
                );
                let nb = [
                    read_rgb(src, row + il),
                    read_rgb(src, row + ir),
                    read_rgb(src, row_up + i),
                    read_rgb(src, row_dn + i),
                ];
                let (or, og, ob) = op(read_rgb(src, row + i), nb);
                (dst_row[i], dst_row[i + 1], dst_row[i + 2]) =
                    (T::from_unit(or), T::from_unit(og), T::from_unit(ob));
                if ch == 4 {
                    dst_row[i + 3] = src[row + i + 3];
                }
            }
        });
}

/// Pass A (Sprint 8): BT.601 YCbCr 5-tap cross chrominance smoothing preserving center luminance `Y`.
fn apply_color_nr_pass<T: PixelSample>(
    src: &[T],
    dst: &mut [T],
    dims: (usize, usize, usize),
    nr_color: f32,
) {
    let blend_c = (nr_color / 100.0) * 0.85;
    run_5tap_pass(src, dst, dims, |p0, nb| {
        let (y0, cb0, cr0) = rgb_to_ycbcr(p0.0, p0.1, p0.2);
        let (mut scb, mut scr) = (cb0, cr0);
        for p in nb {
            let (_, cb, cr) = rgb_to_ycbcr(p.0, p.1, p.2);
            scb += cb;
            scr += cr;
        }
        ycbcr_to_rgb(
            y0,
            mix(cb0, 0.2 * scb, blend_c),
            mix(cr0, 0.2 * scr, blend_c),
        )
    });
}

/// Pass B (Sprint 8): Edge-preserving 5-tap cross Rec.709 bilateral luminance denoising.
fn apply_luminance_nr_pass<T: PixelSample>(
    src: &[T],
    dst: &mut [T],
    dims: (usize, usize, usize),
    nr_luma: f32,
) {
    let (blend_l, sigma_r) = ((nr_luma / 100.0) * 0.85, 0.03 + (nr_luma / 100.0) * 0.18);
    let inv_sig2 = 1.0 / (sigma_r * sigma_r);
    let luma = |p: (f32, f32, f32)| 0.2126 * p.0 + 0.7152 * p.1 + 0.0722 * p.2;
    run_5tap_pass(src, dst, dims, |p0, nb| {
        let (lum0, mut sw, mut sr, mut sg, mut sb) = (luma(p0), 1.0_f32, p0.0, p0.1, p0.2);
        for q in nb {
            let d = luma(q) - lum0;
            let wq = (-(d * d) * inv_sig2).exp();
            (sw, sr, sg, sb) = (sw + wq, sr + wq * q.0, sg + wq * q.1, sb + wq * q.2);
        }
        let inv_w = 1.0 / sw.max(1e-6);
        (
            mix(p0.0, sr * inv_w, blend_l),
            mix(p0.1, sg * inv_w, blend_l),
            mix(p0.2, sb * inv_w, blend_l),
        )
    });
}

/// 9-tap (3x3 strided by `rad`) luminance-guided (`sigma_y = 0.11`) YCbCr chroma pass.
fn guided_chroma_9tap(
    y_buf: &[f32],
    cb_src: &[f32],
    cr_src: &[f32],
    (w, h): (usize, usize),
    rad: usize,
) -> (Vec<f32>, Vec<f32>) {
    let (r_i, wm, hm, inv_sig2) = (
        rad as isize,
        (w - 1) as isize,
        (h - 1) as isize,
        1.0 / 0.0121,
    );
    let (mut cb_dst, mut cr_dst) = (vec![0.0; w * h], vec![0.0; w * h]);
    par_chroma(&mut cb_dst, &mut cr_dst, w, |y, cb_r, cr_r| {
        let qys = tri(y as isize, r_i, hm, w);
        for x in 0..w {
            let (qxs, y0) = (tri(x as isize, r_i, wm, 1), y_buf[y * w + x]);
            let (mut sw, mut scb, mut scr) = (0.0_f32, 0.0_f32, 0.0_f32);
            for &qr in &qys {
                for &qx in &qxs {
                    let qi = qr + qx;
                    let dy = y_buf[qi] - y0;
                    let wq = (-(dy * dy) * inv_sig2).exp();
                    (sw, scb, scr) = (sw + wq, scb + wq * cb_src[qi], scr + wq * cr_src[qi]);
                }
            }
            let inv_w = 1.0 / sw.max(1e-6);
            (cb_r[x], cr_r[x]) = (scb * inv_w, scr * inv_w);
        }
    });
    (cb_dst, cr_dst)
}

/// 2x box downsample of one float plane.
fn box_down2(src: &[f32], (w, h): (usize, usize)) -> Vec<f32> {
    let (w2, h2, wm, hm) = ((w + 1) >> 1, (h + 1) >> 1, w - 1, h - 1);
    let mut dst = vec![0.0_f32; w2 * h2];
    dst.par_chunks_mut(w2).enumerate().for_each(|(y, out)| {
        let (r0, r1) = ((y << 1) * w, ((y << 1) + 1).min(hm) * w);
        for (x, px) in out.iter_mut().enumerate() {
            let (x0, x1) = (x << 1, ((x << 1) + 1).min(wm));
            *px = 0.25 * (src[r0 + x0] + src[r0 + x1] + src[r1 + x0] + src[r1 + x1]);
        }
    });
    dst
}

/// Dense 5x5 luminance-guided chroma bilateral pass at quarter-res using `sigma_y(Y)`.
fn guided_chroma_5x5_dense(
    y_buf: &[f32],
    cb_in: &[f32],
    cr_in: &[f32],
    (w, h): (usize, usize),
) -> (Vec<f32>, Vec<f32>) {
    let (wm, hm) = ((w - 1) as isize, (h - 1) as isize);
    let (mut cb_dst, mut cr_dst) = (vec![0.0; w * h], vec![0.0; w * h]);
    par_chroma(&mut cb_dst, &mut cr_dst, w, |y, cb_r, cr_r| {
        let yi = y as isize;
        for x in 0..w {
            let (xi, y0) = (x as isize, y_buf[y * w + x]);
            let sig = chroma_guide_sigma_y(y0);
            let inv_2s2 = 1.0 / (2.0 * sig * sig);
            let (mut sw, mut scb, mut scr) = (0.0_f32, 0.0_f32, 0.0_f32);
            for (ky, &spy) in SP5_1D.iter().enumerate() {
                let qr = clamp_i(yi + ky as isize - 2, hm) * w;
                for (kx, &spx) in SP5_1D.iter().enumerate() {
                    let qi = qr + clamp_i(xi + kx as isize - 2, wm);
                    let dy = y_buf[qi] - y0;
                    let wt = spy * spx * (-(dy * dy) * inv_2s2).exp();
                    (sw, scb, scr) = (sw + wt, scb + wt * cb_in[qi], scr + wt * cr_in[qi]);
                }
            }
            let inv_w = 1.0 / sw.max(1e-6);
            (cb_r[x], cr_r[x]) = (scb * inv_w, scr * inv_w);
        }
    });
    (cb_dst, cr_dst)
}

/// Fine 9-tap + dense 2-level luminance-guided chroma pyramid with edge-gated JBU upsampling.
fn apply_guided_chroma_pyramid(
    y_guide: &[f32],
    cb_buf: &mut [f32],
    cr_buf: &mut [f32],
    (w, h): (usize, usize),
    r1: usize,
    (c_str, smoothness): (f32, f32),
) {
    let (cb1, cr1) = guided_chroma_9tap(y_guide, cb_buf, cr_buf, (w, h), r1);
    let (d2, d4) = (((w + 1) >> 1, (h + 1) >> 1), ((w + 3) >> 2, (h + 3) >> 2));
    let (y4, cb4a, cr4a) = (
        box_down2(&box_down2(y_guide, (w, h)), d2),
        box_down2(&box_down2(&cb1, (w, h)), d2),
        box_down2(&box_down2(&cr1, (w, h)), d2),
    );
    let (cb4b, cr4b) = guided_chroma_5x5_dense(&y4, &cb4a, &cr4a, d4);
    let (cb4f, cr4f) = guided_chroma_5x5_dense(&y4, &cb4b, &cr4b, d4);

    let (w4, h4) = d4;
    let smooth_w = 0.35 + 0.55 * (smoothness / 100.0);
    let blend_c = ((c_str / 100.0) * (0.88 + 0.11 * (smoothness / 100.0))).clamp(0.0, 0.99);
    let (sx, sy, mx4, my4) = (w4 as f32 / w as f32, h4 as f32 / h as f32, w4 - 1, h4 - 1);

    par_chroma(cb_buf, cr_buf, w, |y, cb_r, cr_r| {
        let (cy0, cy1, fy) = bilerp_coord(y, sy, my4);
        let (iy, r0, r1c, row) = (1.0 - fy, cy0 * w4, cy1 * w4, y * w);
        for x in 0..w {
            let (idx, y_full) = (row + x, y_guide[row + x]);
            let sig = chroma_guide_sigma_y(y_full);
            let inv_2s2 = 1.0 / (2.0 * sig * sig);
            let (cx0, cx1, fx) = bilerp_coord(x, sx, mx4);
            let ix = 1.0 - fx;
            let qs = [r0 + cx0, r0 + cx1, r1c + cx0, r1c + cx1];
            let sp = [ix * iy, fx * iy, ix * fy, fx * fy];
            let (mut sw, mut scb, mut scr) = (0.0_f32, 0.0_f32, 0.0_f32);
            for k in 0..4 {
                let d = y_full - y4[qs[k]];
                let wk = sp[k] * (-(d * d) * inv_2s2).exp();
                (sw, scb, scr) = (sw + wk, scb + wk * cb4f[qs[k]], scr + wk * cr4f[qs[k]]);
            }
            let (mut cb_m, mut cr_m) = (cb1[idx], cr1[idx]);
            if sw > 1e-5 {
                let (inv_w, wc) = (1.0 / sw, smooth_w * sw.min(1.0));
                (cb_m, cr_m) = (mix(cb_m, scb * inv_w, wc), mix(cr_m, scr * inv_w, wc));
            }
            (cb_r[x], cr_r[x]) = (mix(cb_r[x], cb_m, blend_c), mix(cr_r[x], cr_m, blend_c));
        }
    });
}

/// Computes the Point-Star (faint mag 4-6 & bright) & Micro-Edge protection mask (`[0, 1]`):
/// - Scaled Chebyshev ring `ring_r ∈ [2, 5]` (`8 * ring_r` pixels) with ring-std SNR gate.
/// - 3x3 box-smoothed luminance pre-pass before 3x3 Sobel so high-ISO sky noise never triggers false edges.
fn compute_star_edge_mask(y_buf: &[f32], w: usize, h: usize, detail: f32) -> Vec<f32> {
    let (w_max, h_max) = ((w - 1) as isize, (h - 1) as isize);
    let mut y_sm = vec![0.0_f32; w * h];
    y_sm.par_chunks_mut(w).enumerate().for_each(|(y, out_row)| {
        let rs = tri(y as isize, 1, h_max, w);
        for (x, out_px) in out_row.iter_mut().enumerate() {
            let xs = tri(x as isize, 1, w_max, 1);
            let s: f32 = rs
                .iter()
                .map(|&r| y_buf[r + xs[0]] + y_buf[r + xs[1]] + y_buf[r + xs[2]])
                .sum();
            *out_px = s * (1.0 / 9.0);
        }
    });

    let (e0, e1, edge_gain) = (
        0.18 - 0.10 * detail,
        0.42 - 0.15 * detail,
        0.45 + 0.55 * detail,
    );
    let ring_r = star_ring_radius_px(w, h);
    let (ring_i, inv_ring) = (ring_r as isize, 1.0 / (8 * ring_r) as f32);
    let mut protect = vec![0.0_f32; w * h];
    protect
        .par_chunks_mut(w)
        .enumerate()
        .for_each(|(y, out_row)| {
            let yi = y as isize;
            let [yu, ym, yd] = tri(yi, 1, h_max, w);
            let (yt, yb) = (
                clamp_i(yi - ring_i, h_max) * w,
                clamp_i(yi + ring_i, h_max) * w,
            );
            for x in 0..w {
                let (xi, yp) = (x as isize, y_buf[ym + x]);
                let [xl, _, xr] = tri(xi, 1, w_max, 1);
                let mut star_mask = 0.0_f32;
                if yp > 0.12 {
                    let (xl_r, xr_r) = (clamp_i(xi - ring_i, w_max), clamp_i(xi + ring_i, w_max));
                    let (mut r_sum, mut r_sq) = (0.0_f32, 0.0_f32);
                    for dx in -ring_i..=ring_i {
                        let rx = clamp_i(xi + dx, w_max);
                        let (vt, vb) = (y_buf[yt + rx], y_buf[yb + rx]);
                        r_sum += vt + vb;
                        r_sq += vt * vt + vb * vb;
                    }
                    for dy in -(ring_i - 1)..=(ring_i - 1) {
                        let ry = clamp_i(yi + dy, h_max) * w;
                        let (vl, vr) = (y_buf[ry + xl_r], y_buf[ry + xr_r]);
                        r_sum += vl + vr;
                        r_sq += vl * vl + vr * vr;
                    }
                    let ring_mean = r_sum * inv_ring;
                    let peak = yp - ring_mean;
                    if peak > 0.08 {
                        if yp > 0.35 && peak > 0.15 {
                            star_mask = smoothstep(0.15, 0.35, peak);
                        }
                        let max_4nbr = y_buf[yu + x]
                            .max(y_buf[yd + x])
                            .max(y_buf[ym + xl])
                            .max(y_buf[ym + xr]);
                        if max_4nbr > ring_mean + 0.25 * peak {
                            let ring_std =
                                (r_sq * inv_ring - ring_mean * ring_mean).max(0.0).sqrt();
                            let snr = peak / ring_std.max(0.015);
                            let faint = smoothstep(0.08, 0.16, peak) * smoothstep(2.6, 4.0, snr);
                            star_mask = star_mask.max(faint);
                        }
                    }
                }
                let gx = (-y_sm[yu + xl] + y_sm[yu + xr])
                    + 2.0 * (-y_sm[ym + xl] + y_sm[ym + xr])
                    + (-y_sm[yd + xl] + y_sm[yd + xr]);
                let gy = (-y_sm[yu + xl] - 2.0 * y_sm[yu + x] - y_sm[yu + xr])
                    + (y_sm[yd + xl] + 2.0 * y_sm[yd + x] + y_sm[yd + xr]);
                let edge_mask = smoothstep(e0, e1, (gx * gx + gy * gy).sqrt() * 0.25);
                out_row[x] = star_mask.max(edge_mask * edge_gain).clamp(0.0, 1.0);
            }
        });
    protect
}

/// `rayon`-parallel shadow-adaptive 3x3 Patch-Based NLM luminance denoise modulated by `protect`.
fn apply_patch_nlm_luminance(
    y_buf: &[f32],
    protect: &[f32],
    dims: (usize, usize),
    r1: usize,
    l_str: f32,
    detail: f32,
) -> Vec<f32> {
    let ((w, h), r1_i) = (dims, r1 as isize);
    let (w_max, h_max) = ((w - 1) as isize, (h - 1) as isize);
    let h_base = (0.03 + (l_str / 100.0) * 0.16) * (1.30 - detail * 0.70);
    let base_blend = (l_str / 100.0) * 0.94;
    let mut y_out = vec![0.0_f32; w * h];

    y_out
        .par_chunks_mut(w)
        .enumerate()
        .for_each(|(y, out_row)| {
            let yi = y as isize;
            let p_rows = tri(yi, 1, h_max, w);
            for (x, out_px) in out_row.iter_mut().enumerate() {
                let (xi, p_xs) = (x as isize, tri(x as isize, 1, w_max, 1));
                let idx = p_rows[1] + x;
                let yp = y_buf[idx];
                let h_eff = h_base * (1.18 - 0.38 * smoothstep(0.08, 0.65, yp));
                let inv_9h2 = 1.0 / (9.0 * (h_eff * h_eff).max(1e-5));
                let (mut sw, mut sy) = (1.0_f32, yp);
                for dy in -2_isize..=2 {
                    let q_rows = tri(clamp_i(yi + dy * r1_i, h_max) as isize, 1, h_max, w);
                    for dx in -2_isize..=2 {
                        if dx == 0 && dy == 0 {
                            continue;
                        }
                        let q_xs = tri(clamp_i(xi + dx * r1_i, w_max) as isize, 1, w_max, 1);
                        let mut ssd = 0.0_f32;
                        for py in 0..3 {
                            for px in 0..3 {
                                let d = y_buf[p_rows[py] + p_xs[px]] - y_buf[q_rows[py] + q_xs[px]];
                                ssd += d * d;
                            }
                        }
                        let wq = (-ssd * inv_9h2).exp();
                        sw += wq;
                        sy += wq * y_buf[q_rows[1] + q_xs[1]];
                    }
                }
                *out_px = mix(
                    yp,
                    sy / sw.max(1e-6),
                    base_blend * (1.0 - 0.90 * protect[idx]),
                );
            }
        });
    y_out
}

#[allow(clippy::too_many_arguments)]
fn apply_denoise_generic_with_options<T: PixelSample>(
    raw: &mut [T],
    w: usize,
    h: usize,
    ch: usize,
    nr_luminance: f32,
    nr_color: f32,
    nr_detail: f32,
    nr_smoothness: f32,
    nr_night_mode: bool,
) {
    if !nr_night_mode {
        apply_denoise_generic(raw, w, h, ch, nr_luminance, nr_color);
        return;
    }
    let Some(total) = validated_total(raw.len(), w, h, ch) else {
        return;
    };
    let (c_str, l_str) = (sanitize(nr_color, 0.0), sanitize(nr_luminance, 0.0));
    if c_str <= 0.0 && l_str <= 0.0 {
        return;
    }

    let detail = sanitize(nr_detail, 50.0) / 100.0;
    let smoothness = sanitize(nr_smoothness, 50.0);
    let r1 = denoise_radius_px(w, h);
    let (buf, npix, stride) = (&mut raw[..total], w * h, w * ch);

    let (mut y_buf, mut cb_buf, mut cr_buf) = (vec![0.0; npix], vec![0.0; npix], vec![0.0; npix]);
    for i in 0..npix {
        let (r, g, b) = read_rgb(buf, i * ch);
        (y_buf[i], cb_buf[i], cr_buf[i]) = rgb_to_ycbcr(r, g, b);
    }

    let y_opt = (l_str > 0.0).then(|| {
        let protect = compute_star_edge_mask(&y_buf, w, h, detail);
        apply_patch_nlm_luminance(&y_buf, &protect, (w, h), r1, l_str, detail)
    });
    let y_final = y_opt.as_deref().unwrap_or(&y_buf);

    if c_str > 0.0 {
        apply_guided_chroma_pyramid(
            y_final,
            &mut cb_buf,
            &mut cr_buf,
            (w, h),
            r1,
            (c_str, smoothness),
        );
    }

    buf.par_chunks_mut(stride).enumerate().for_each(|(y, row)| {
        for x in 0..w {
            let (p, i) = (y * w + x, x * ch);
            let (r, g, b) = ycbcr_to_rgb(y_final[p], cb_buf[p], cr_buf[p]);
            (row[i], row[i + 1], row[i + 2]) = (T::from_unit(r), T::from_unit(g), T::from_unit(b));
        }
    });
}

fn apply_denoise_generic<T: PixelSample>(
    raw: &mut [T],
    w: usize,
    h: usize,
    ch: usize,
    nr_luminance: f32,
    nr_color: f32,
) {
    let Some(total) = validated_total(raw.len(), w, h, ch) else {
        return;
    };
    let (c_str, l_str) = (sanitize(nr_color, 0.0), sanitize(nr_luminance, 0.0));
    if c_str <= 0.0 && l_str <= 0.0 {
        return;
    }
    let (buf, dims) = (&mut raw[..total], (w, h, ch));
    if c_str > 0.0 && l_str > 0.0 {
        let mut scratch = vec![T::default(); total];
        apply_color_nr_pass(buf, &mut scratch, dims, c_str);
        apply_luminance_nr_pass(&scratch, buf, dims, l_str);
    } else if c_str > 0.0 {
        let scratch = buf.to_vec();
        apply_color_nr_pass(&scratch, buf, dims, c_str);
    } else {
        let scratch = buf.to_vec();
        apply_luminance_nr_pass(&scratch, buf, dims, l_str);
    }
}

/// Applies Sprint 8 Noise Reduction (`nr_night_mode == false`) or v0.33.0
/// Multi-Scale Chroma Pyramid + Shadow-Adaptive Patch-NLM Night Denoise (`nr_night_mode == true`).
#[allow(clippy::too_many_arguments)]
pub fn apply_denoise_in_place_with_options(
    raw: &mut [u8],
    w: usize,
    h: usize,
    ch: usize,
    nr_luminance: f32,
    nr_color: f32,
    nr_detail: f32,
    nr_smoothness: f32,
    nr_night_mode: bool,
) {
    apply_denoise_generic_with_options(
        raw,
        w,
        h,
        ch,
        nr_luminance,
        nr_color,
        nr_detail,
        nr_smoothness,
        nr_night_mode,
    );
}

/// Full-precision `f32` Noise Reduction (standard 5-tap + 2-level Night Mode pyramid) for 16-bit HDR.
pub(crate) fn apply_denoise_f32_with_settings(
    buf: &mut [f32],
    w: usize,
    h: usize,
    e: &crate::models::EditSettings,
) {
    apply_denoise_generic_with_options(
        buf,
        w,
        h,
        3,
        e.nr_luminance as f32,
        e.nr_color as f32,
        e.nr_detail as f32,
        e.nr_smoothness as f32,
        e.nr_night_mode,
    );
}

/// Applies Sprint 8 Noise Reduction in-place via `rayon` (preserving alpha when `ch == 4`).
pub fn apply_denoise_in_place(
    raw: &mut [u8],
    w: usize,
    h: usize,
    ch: usize,
    nr_luminance: f32,
    nr_color: f32,
) {
    apply_denoise_generic(raw, w, h, ch, nr_luminance, nr_color);
}

/// Alias matching Section 2 naming (`denoise::apply_noise_reduction`).
pub fn apply_noise_reduction(
    raw: &mut [u8],
    w: usize,
    h: usize,
    ch: usize,
    nr_luminance: f32,
    nr_color: f32,
) {
    apply_denoise_in_place(raw, w, h, ch, nr_luminance, nr_color);
}
