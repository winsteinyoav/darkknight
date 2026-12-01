use rayon::prelude::*;

use crate::imaging::color_math::{mix, smoothstep};

const INV_255: f32 = 1.0 / 255.0;

fn to_u8(v: f32) -> u8 {
    (v.clamp(0.0, 1.0) * 255.0).round() as u8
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

fn read_rgb(src: &[u8], idx: usize) -> (f32, f32, f32) {
    (
        src[idx] as f32 * INV_255,
        src[idx + 1] as f32 * INV_255,
        src[idx + 2] as f32 * INV_255,
    )
}

fn validated_total(raw_len: usize, w: usize, h: usize, ch: usize) -> Option<usize> {
    let total = w.checked_mul(h)?.checked_mul(ch)?;
    (total > 0 && ch >= 3 && raw_len >= total).then_some(total)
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
fn run_5tap_pass<F>(src: &[u8], dst: &mut [u8], dims: (usize, usize, usize), op: F)
where
    F: Fn((f32, f32, f32), [(f32, f32, f32); 4]) -> (f32, f32, f32) + Sync,
{
    let (w, h, ch) = dims;
    let (rad, stride, w_max, h_max) = (denoise_radius_px(w, h), w * ch, w - 1, h - 1);
    dst.par_chunks_mut(stride)
        .enumerate()
        .for_each(|(y, dst_row)| {
            let row = y * stride;
            let (row_up, row_dn) = (
                y.saturating_sub(rad) * stride,
                (y + rad).min(h_max) * stride,
            );
            for x in 0..w {
                let (i, il, ir) = (
                    x * ch,
                    x.saturating_sub(rad) * ch,
                    (x + rad).min(w_max) * ch,
                );
                let p0 = read_rgb(src, row + i);
                let nb = [
                    read_rgb(src, row + il),
                    read_rgb(src, row + ir),
                    read_rgb(src, row_up + i),
                    read_rgb(src, row_dn + i),
                ];
                let (or, og, ob) = op(p0, nb);
                dst_row[i] = to_u8(or);
                dst_row[i + 1] = to_u8(og);
                dst_row[i + 2] = to_u8(ob);
                if ch == 4 {
                    dst_row[i + 3] = src[row + i + 3];
                }
            }
        });
}

/// Pass A (Sprint 8): BT.601 YCbCr 5-tap cross chrominance smoothing preserving center luminance `Y`.
fn apply_color_nr_pass(src: &[u8], dst: &mut [u8], dims: (usize, usize, usize), nr_color: f32) {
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
fn apply_luminance_nr_pass(src: &[u8], dst: &mut [u8], dims: (usize, usize, usize), nr_luma: f32) {
    let (blend_l, sigma_r) = ((nr_luma / 100.0) * 0.85, 0.03 + (nr_luma / 100.0) * 0.18);
    let inv_sig2 = 1.0 / (sigma_r * sigma_r);
    let luma = |p: (f32, f32, f32)| 0.2126 * p.0 + 0.7152 * p.1 + 0.0722 * p.2;
    run_5tap_pass(src, dst, dims, |p0, nb| {
        let lum0 = luma(p0);
        let (mut sw, mut sr, mut sg, mut sb) = (1.0_f32, p0.0, p0.1, p0.2);
        for q in nb {
            let d = luma(q) - lum0;
            let wq = (-(d * d) * inv_sig2).exp();
            sw += wq;
            sr += wq * q.0;
            sg += wq * q.1;
            sb += wq * q.2;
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
    dims: (usize, usize),
    rad: usize,
) -> (Vec<f32>, Vec<f32>) {
    let ((w, h), r_i) = (dims, rad as isize);
    let (w_max, h_max, inv_sig2) = (
        (w - 1) as isize,
        (h - 1) as isize,
        1.0 / (0.11_f32 * 0.11_f32),
    );
    let (mut cb_dst, mut cr_dst) = (vec![0.0_f32; w * h], vec![0.0_f32; w * h]);
    cb_dst
        .par_chunks_mut(w)
        .zip(cr_dst.par_chunks_mut(w))
        .enumerate()
        .for_each(|(y, (cb_r, cr_r))| {
            let qys = tri(y as isize, r_i, h_max, w);
            for x in 0..w {
                let (qxs, y0) = (tri(x as isize, r_i, w_max, 1), y_buf[y * w + x]);
                let (mut sw, mut scb, mut scr) = (0.0_f32, 0.0_f32, 0.0_f32);
                for &qr in &qys {
                    for &qx in &qxs {
                        let qi = qr + qx;
                        let dy = y_buf[qi] - y0;
                        let wq = (-(dy * dy) * inv_sig2).exp();
                        sw += wq;
                        scb += wq * cb_src[qi];
                        scr += wq * cr_src[qi];
                    }
                }
                let inv_w = 1.0 / sw.max(1e-6);
                cb_r[x] = scb * inv_w;
                cr_r[x] = scr * inv_w;
            }
        });
    (cb_dst, cr_dst)
}

/// Computes the Deepening Sprint D1 Point-Star & Micro-Edge protection mask (`[0, 1]`):
/// - Outer `r = 2` Chebyshev ring mean (16 pixels) so 2x2 stars never inflate their own ring mean.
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
    let mut protect = vec![0.0_f32; w * h];
    protect
        .par_chunks_mut(w)
        .enumerate()
        .for_each(|(y, out_row)| {
            let yi = y as isize;
            let [yu, ym, yd] = tri(yi, 1, h_max, w);
            let (yt2, yb2) = (clamp_i(yi - 2, h_max) * w, clamp_i(yi + 2, h_max) * w);
            for x in 0..w {
                let (xi, yp) = (x as isize, y_buf[ym + x]);
                let mut star_mask = 0.0_f32;
                if yp > 0.30 {
                    let (xl2, xr2) = (clamp_i(xi - 2, w_max), clamp_i(xi + 2, w_max));
                    let mut ring = [yu, ym, yd]
                        .iter()
                        .map(|&r| y_buf[r + xl2] + y_buf[r + xr2])
                        .sum::<f32>();
                    for dx in -2_isize..=2 {
                        let rx = clamp_i(xi + dx, w_max);
                        ring += y_buf[yt2 + rx] + y_buf[yb2 + rx];
                    }
                    let peak = (yp - ring * (1.0 / 16.0)).max(0.0);
                    if peak > 0.15 {
                        star_mask = smoothstep(0.15, 0.35, peak);
                    }
                }
                let [xl, _, xr] = tri(xi, 1, w_max, 1);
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

/// `rayon`-parallel 3x3 Patch-Based Non-Local Means (NLM) luminance denoise modulated by `protect`.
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
    let h_bw = (0.03 + (l_str / 100.0) * 0.16) * (1.30 - detail * 0.70);
    let (inv_h2, base_blend) = (1.0 / (h_bw * h_bw).max(1e-5), (l_str / 100.0) * 0.94);
    let mut y_out = vec![0.0_f32; w * h];

    y_out
        .par_chunks_mut(w)
        .enumerate()
        .for_each(|(y, out_row)| {
            let yi = y as isize;
            let p_rows = tri(yi, 1, h_max, w);
            for (x, out_px) in out_row.iter_mut().enumerate() {
                let (xi, p_xs) = (x as isize, tri(x as isize, 1, w_max, 1));
                let (mut sw, mut sy) = (0.0_f32, 0.0_f32);
                for dy in -2_isize..=2 {
                    let q_rows = tri(clamp_i(yi + dy * r1_i, h_max) as isize, 1, h_max, w);
                    for dx in -2_isize..=2 {
                        let q_xs = tri(clamp_i(xi + dx * r1_i, w_max) as isize, 1, w_max, 1);
                        let mut ssd = 0.0_f32;
                        for py in 0..3 {
                            for px in 0..3 {
                                let d = y_buf[p_rows[py] + p_xs[px]] - y_buf[q_rows[py] + q_xs[px]];
                                ssd += d * d;
                            }
                        }
                        let wq = (-(ssd * (1.0 / 9.0)) * inv_h2).exp();
                        sw += wq;
                        sy += wq * y_buf[q_rows[1] + q_xs[1]];
                    }
                }
                let idx = p_rows[1] + x;
                *out_px = mix(
                    y_buf[idx],
                    sy / sw.max(1e-6),
                    base_blend * (1.0 - 0.90 * protect[idx]),
                );
            }
        });
    y_out
}

/// Applies Sprint 8 Noise Reduction (`nr_night_mode == false`) or Deepening Sprint D1
/// Studio-Grade Patch-NLM Night Denoise (`nr_night_mode == true`) in-place via `rayon`.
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
    if !nr_night_mode {
        apply_denoise_in_place(raw, w, h, ch, nr_luminance, nr_color);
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
    let r2 = ((r1 as f32) * (2.2 + smoothness / 28.0)).round().max(3.0) as usize;
    let (buf, npix, stride) = (&mut raw[..total], w * h, w * ch);

    let (mut y_buf, mut cb_buf, mut cr_buf) = (vec![0.0; npix], vec![0.0; npix], vec![0.0; npix]);
    for i in 0..npix {
        let (r, g, b) = read_rgb(buf, i * ch);
        (y_buf[i], cb_buf[i], cr_buf[i]) = rgb_to_ycbcr(r, g, b);
    }

    if c_str > 0.0 {
        let blend_c = ((c_str / 100.0) * (0.85 + 0.14 * (smoothness / 100.0))).clamp(0.0, 0.99);
        let (cb1, cr1) = guided_chroma_9tap(&y_buf, &cb_buf, &cr_buf, (w, h), r1);
        let (cb2, cr2) = guided_chroma_9tap(&y_buf, &cb1, &cr1, (w, h), r2);
        for i in 0..npix {
            cb_buf[i] = mix(cb_buf[i], cb2[i], blend_c);
            cr_buf[i] = mix(cr_buf[i], cr2[i], blend_c);
        }
    }

    let y_opt = (l_str > 0.0).then(|| {
        let protect = compute_star_edge_mask(&y_buf, w, h, detail);
        apply_patch_nlm_luminance(&y_buf, &protect, (w, h), r1, l_str, detail)
    });
    let y_final = y_opt.as_deref().unwrap_or(&y_buf);

    buf.par_chunks_mut(stride).enumerate().for_each(|(y, row)| {
        for x in 0..w {
            let (p, i) = (y * w + x, x * ch);
            let (r, g, b) = ycbcr_to_rgb(y_final[p], cb_buf[p], cr_buf[p]);
            (row[i], row[i + 1], row[i + 2]) = (to_u8(r), to_u8(g), to_u8(b));
        }
    });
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
    let Some(total) = validated_total(raw.len(), w, h, ch) else {
        return;
    };
    let (c_str, l_str) = (sanitize(nr_color, 0.0), sanitize(nr_luminance, 0.0));
    if c_str <= 0.0 && l_str <= 0.0 {
        return;
    }
    let (buf, dims) = (&mut raw[..total], (w, h, ch));
    if c_str > 0.0 && l_str > 0.0 {
        let mut scratch = vec![0u8; total];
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
