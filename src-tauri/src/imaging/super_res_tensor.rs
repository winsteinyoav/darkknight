use rayon::prelude::*;

use crate::imaging::color_math::{mix, smoothstep};

const IBP_ITERATIONS: usize = 2;
const IBP_GAIN: f32 = 0.55;
const HALO_EPS: f32 = 0.006;

#[inline]
fn catmull_rom_weight(x: f32) -> f32 {
    let ax = x.abs();
    if ax < 1.0 {
        (1.5 * ax - 2.5) * ax * ax + 1.0
    } else if ax < 2.0 {
        ((-0.5 * ax + 2.5) * ax - 4.0) * ax + 2.0
    } else {
        0.0
    }
}

fn build_taps(src_len: usize, dst_len: usize) -> Vec<([usize; 4], [f32; 4])> {
    let (ratio, max_idx) = (src_len as f32 / dst_len as f32, (src_len - 1) as isize);
    (0..dst_len)
        .map(|dst_i| {
            let src_pos = (dst_i as f32 + 0.5) * ratio - 0.5;
            let base = src_pos.floor() as isize;
            let frac = src_pos - base as f32;
            let (mut idxs, mut weights, mut sum) = ([0usize; 4], [0.0f32; 4], 0.0f32);
            for (k, &off) in [-1_isize, 0, 1, 2].iter().enumerate() {
                idxs[k] = (base + off).clamp(0, max_idx) as usize;
                weights[k] = catmull_rom_weight(frac - off as f32);
                sum += weights[k];
            }
            if sum.abs() > 1e-6 {
                weights.iter_mut().for_each(|w| *w /= sum);
            }
            (idxs, weights)
        })
        .collect()
}

/// Separable `rayon`-parallel Catmull-Rom bicubic resampler for `ch`-channel interleaved `f32`.
pub(crate) fn catmull_rom_resample(
    src: &[f32],
    (src_w, src_h): (usize, usize),
    (dst_w, dst_h): (usize, usize),
    ch: usize,
    clamp_unit: bool,
) -> Vec<f32> {
    let (x_taps, y_taps) = (build_taps(src_w, dst_w), build_taps(src_h, dst_h));
    let (src_stride, dst_stride) = (src_w * ch, dst_w * ch);
    let mut horiz = vec![0.0f32; dst_stride * src_h];
    horiz
        .par_chunks_mut(dst_stride)
        .enumerate()
        .for_each(|(y, out_row)| {
            let in_row = &src[y * src_stride..(y + 1) * src_stride];
            for (x, &(idxs, w)) in x_taps.iter().enumerate() {
                let out_i = x * ch;
                for c in 0..ch {
                    let p0 = in_row[idxs[0] * ch + c];
                    let p1 = in_row[idxs[1] * ch + c];
                    let p2 = in_row[idxs[2] * ch + c];
                    let p3 = in_row[idxs[3] * ch + c];
                    let v = p0 * w[0] + p1 * w[1] + p2 * w[2] + p3 * w[3];
                    out_row[out_i + c] = if clamp_unit {
                        v.clamp(p1.min(p2), p1.max(p2))
                    } else {
                        v
                    };
                }
            }
        });
    let mut dst = vec![0.0f32; dst_stride * dst_h];
    dst.par_chunks_mut(dst_stride)
        .enumerate()
        .for_each(|(y, out_row)| {
            let (idxs, w) = y_taps[y];
            let rows = idxs.map(|r| &horiz[r * dst_stride..(r + 1) * dst_stride]);
            for (i, dst_slot) in out_row.iter_mut().enumerate().take(dst_stride) {
                let (r1, r2) = (rows[1][i], rows[2][i]);
                let v = rows[0][i] * w[0] + r1 * w[1] + r2 * w[2] + rows[3][i] * w[3];
                *dst_slot = if clamp_unit {
                    v.clamp(r1.min(r2), r1.max(r2)).clamp(0.0, 1.0)
                } else {
                    v
                };
            }
        });
    dst
}

fn box_downsample_rgb(src: &[f32], in_w: usize, in_h: usize, scale: usize) -> Vec<f32> {
    let (out_stride, in_stride, inv_area) =
        (in_w * scale * 3, in_w * 3, 1.0 / (scale * scale) as f32);
    let mut down = vec![0.0f32; in_stride * in_h];
    down.par_chunks_mut(in_stride)
        .enumerate()
        .for_each(|(sy, dst_row)| {
            for sx in 0..in_w {
                let mut acc = [0.0f32; 3];
                for dy in 0..scale {
                    let row_off = (sy * scale + dy) * out_stride;
                    for dx in 0..scale {
                        let idx = row_off + (sx * scale + dx) * 3;
                        for c in 0..3 {
                            acc[c] += src[idx + c];
                        }
                    }
                }
                for c in 0..3 {
                    dst_row[sx * 3 + c] = acc[c] * inv_area;
                }
            }
        });
    down
}

#[inline]
fn sample_bilinear_rgb(buf: &[f32], w: usize, h: usize, fx: f32, fy: f32) -> [f32; 3] {
    let (x, y) = (fx.clamp(0.0, (w - 1) as f32), fy.clamp(0.0, (h - 1) as f32));
    let (x0, y0) = (x.floor() as usize, y.floor() as usize);
    let (x1, y1) = ((x0 + 1).min(w - 1), (y0 + 1).min(h - 1));
    let (tx, ty) = (x - x0 as f32, y - y0 as f32);
    let (i00, i10, i01, i11) = (
        (y0 * w + x0) * 3,
        (y0 * w + x1) * 3,
        (y1 * w + x0) * 3,
        (y1 * w + x1) * 3,
    );
    [0, 1, 2].map(|c| {
        let top = buf[i00 + c] * (1.0 - tx) + buf[i10 + c] * tx;
        let bot = buf[i01 + c] * (1.0 - tx) + buf[i11 + c] * tx;
        top * (1.0 - ty) + bot * ty
    })
}

/// Computes Scharr 3×3 + 3×3 Gaussian-smoothed structure tensor per pixel: `[lambda1, coherence, nx, ny]`.
fn compute_structure_tensor(buf: &[f32], w: usize, h: usize) -> Vec<[f32; 4]> {
    let n = w * h;
    let luma: Vec<f32> = (0..n)
        .into_par_iter()
        .map(|i| 0.2126 * buf[i * 3] + 0.7152 * buf[i * 3 + 1] + 0.0722 * buf[i * 3 + 2])
        .collect();
    let (w_max, h_max) = (w - 1, h - 1);
    let mut grad = vec![[0.0f32; 3]; n];
    grad.par_chunks_mut(w).enumerate().for_each(|(y, row)| {
        let (ym, y0, yp) = (y.saturating_sub(1) * w, y * w, (y + 1).min(h_max) * w);
        for (x, slot) in row.iter_mut().enumerate() {
            let (xm, xp) = (x.saturating_sub(1), (x + 1).min(w_max));
            let gx = (-3.0 * luma[ym + xm] + 3.0 * luma[ym + xp] - 10.0 * luma[y0 + xm]
                + 10.0 * luma[y0 + xp]
                - 3.0 * luma[yp + xm]
                + 3.0 * luma[yp + xp])
                / 32.0;
            let gy = (-3.0 * luma[ym + xm] - 10.0 * luma[ym + x] - 3.0 * luma[ym + xp]
                + 3.0 * luma[yp + xm]
                + 10.0 * luma[yp + x]
                + 3.0 * luma[yp + xp])
                / 32.0;
            *slot = [gx * gx, gx * gy, gy * gy];
        }
    });
    let mut tensor = vec![[0.0f32; 4]; n];
    tensor.par_chunks_mut(w).enumerate().for_each(|(y, row)| {
        let (ym, y0, yp) = (y.saturating_sub(1) * w, y * w, (y + 1).min(h_max) * w);
        for (x, slot) in row.iter_mut().enumerate() {
            let (xm, xp) = (x.saturating_sub(1), (x + 1).min(w_max));
            let g3 = |k: usize| {
                (grad[ym + xm][k]
                    + 2.0 * grad[ym + x][k]
                    + grad[ym + xp][k]
                    + 2.0 * grad[y0 + xm][k]
                    + 4.0 * grad[y0 + x][k]
                    + 2.0 * grad[y0 + xp][k]
                    + grad[yp + xm][k]
                    + 2.0 * grad[yp + x][k]
                    + grad[yp + xp][k])
                    / 16.0
            };
            let (jxx, jxy, jyy) = (g3(0), g3(1), g3(2));
            let (tr, df) = (jxx + jyy, jxx - jyy);
            let disc = (df * df + 4.0 * jxy * jxy).sqrt();
            let (l1, l2) = (0.5 * (tr + disc), 0.5 * (tr - disc));
            let coh = (l1 - l2) / (l1 + l2 + 1e-6);
            let phi = 0.5 * (2.0 * jxy).atan2(df);
            *slot = [l1, coh, phi.cos(), phi.sin()];
        }
    });
    tensor
}

fn compute_local_3x3_extrema(buf: &[f32], w: usize, h: usize) -> (Vec<f32>, Vec<f32>) {
    let (w_max, h_max, stride) = (w - 1, h - 1, w * 3);
    let (mut lo, mut hi) = (vec![1.0f32; buf.len()], vec![0.0f32; buf.len()]);
    lo.par_chunks_mut(stride)
        .zip(hi.par_chunks_mut(stride))
        .enumerate()
        .for_each(|(y, (lo_r, hi_r))| {
            for x in 0..w {
                let (mut mn, mut mx) = ([1.0f32; 3], [0.0f32; 3]);
                for dy in y.saturating_sub(1)..=(y + 1).min(h_max) {
                    for dx in x.saturating_sub(1)..=(x + 1).min(w_max) {
                        let ni = (dy * w + dx) * 3;
                        for c in 0..3 {
                            mn[c] = mn[c].min(buf[ni + c]);
                            mx[c] = mx[c].max(buf[ni + c]);
                        }
                    }
                }
                lo_r[x * 3..x * 3 + 3].copy_from_slice(&mn);
                hi_r[x * 3..x * 3 + 3].copy_from_slice(&mx);
            }
        });
    (lo, hi)
}

/// Fast edge-rejected Immerkaer 3×3 Laplacian-MAD luminance noise estimator (`sigma_hat` in `[0, 0.5]`).
pub(crate) fn estimate_luma_noise_sigma(rgb: &[f32], w: usize, h: usize) -> f32 {
    if w < 3 || h < 3 {
        return 0.0;
    }
    let lum = |x: usize, y: usize| -> f32 {
        let i = (y * w + x) * 3;
        0.2126 * rgb[i] + 0.7152 * rgb[i + 1] + 0.0722 * rgb[i + 2]
    };
    let interior = (w - 2) * (h - 2);
    let step = ((interior / 4096) as f32).sqrt().floor().max(1.0) as usize;
    let mut responses = Vec::with_capacity((interior / (step * step)).min(8192) + 16);
    for y in (1..(h - 1)).step_by(step) {
        for x in (1..(w - 1)).step_by(step) {
            let (tl, tc, tr) = (lum(x - 1, y - 1), lum(x, y - 1), lum(x + 1, y - 1));
            let (ml, mc, mr) = (lum(x - 1, y), lum(x, y), lum(x + 1, y));
            let (bl, bc, br) = (lum(x - 1, y + 1), lum(x, y + 1), lum(x + 1, y + 1));
            let mn = tl
                .min(tc)
                .min(tr)
                .min(ml)
                .min(mc)
                .min(mr)
                .min(bl)
                .min(bc)
                .min(br);
            let mx = tl
                .max(tc)
                .max(tr)
                .max(ml)
                .max(mc)
                .max(mr)
                .max(bl)
                .max(bc)
                .max(br);
            if mx - mn >= 0.45 {
                continue;
            }
            let lap = tl - 2.0 * tc + tr - 2.0 * ml + 4.0 * mc - 2.0 * mr + bl - 2.0 * bc + br;
            responses.push(lap.abs());
        }
    }
    if responses.len() < 8 {
        return 0.0;
    }
    let mid = responses.len() / 2;
    let (_, median, _) = responses.select_nth_unstable_by(mid, f32::total_cmp);
    // Immerkaer 3x3 kernel L2 norm = 6.0; MAD-to-sigma factor = 1 / (6 * 0.67449) = 1 / 4.04694
    (*median / 4.046_94).clamp(0.0, 0.5)
}

/// Structure-Tensor Anisotropic Edge-Directed `scale×` upscaler + 2-iter IBP + halo-clamped sharpening.
pub(crate) fn upscale_tile_structure_tensor(
    orig: &[f32],
    in_w: usize,
    in_h: usize,
    scale: usize,
    sharpen_strength: f32,
) -> Vec<f32> {
    let sigma_hat = estimate_luma_noise_sigma(orig, in_w, in_h);
    upscale_tile_structure_tensor_with_noise(orig, in_w, in_h, scale, sharpen_strength, sigma_hat)
}

#[inline]
fn luma709(r: f32, g: f32, b: f32) -> f32 {
    0.2126 * r + 0.7152 * g + 0.0722 * b
}

/// Structure-Tensor upscaler using a precomputed image-wide `sigma_hat` noise floor
/// (ensures seamless tiled-vs-untiled parity across sky/texture boundaries).
pub(crate) fn upscale_tile_structure_tensor_with_noise(
    orig: &[f32],
    in_w: usize,
    in_h: usize,
    scale: usize,
    sharpen_strength: f32,
    sigma_hat: f32,
) -> Vec<f32> {
    let (out_w, out_h) = (in_w * scale, in_h * scale);
    let (orig_lo, orig_hi) = compute_local_3x3_extrema(orig, in_w, in_h);
    let sig2 = sigma_hat * sigma_hat;
    let aa_lo = 0.0008_f32.max(2.5 * sig2);
    let aa_hi = 0.012_f32.max(12.0 * sig2);
    let l1_lo = 0.001_f32.max(2.5 * sig2);
    let l1_hi = 0.018_f32.max(12.0 * sig2);
    let ibp_gate = 1.4 * sigma_hat;

    let mut hr = catmull_rom_resample(orig, (in_w, in_h), (out_w, out_h), 3, true);

    // 1. Coherence-weighted along-edge anti-aliasing (noise-gated to prevent high-ISO worms)
    let t1 = compute_structure_tensor(&hr, out_w, out_h);
    let mut aa = vec![0.0f32; hr.len()];
    aa.par_chunks_mut(out_w * 3)
        .enumerate()
        .for_each(|(y, dst_row)| {
            for x in 0..out_w {
                let [l1, coh, nx, ny] = t1[y * out_w + x];
                let (tx, ty) = (-ny, nx);
                let w_aa = 0.32 * coh * smoothstep(aa_lo, aa_hi, l1);
                let p1 = sample_bilinear_rgb(&hr, out_w, out_h, x as f32 + tx, y as f32 + ty);
                let p2 = sample_bilinear_rgb(&hr, out_w, out_h, x as f32 - tx, y as f32 - ty);
                let src_i = (y * out_w + x) * 3;
                for c in 0..3 {
                    dst_row[x * 3 + c] = mix(hr[src_i + c], 0.5 * (p1[c] + p2[c]), w_aa);
                }
            }
        });
    hr = aa;

    // 2. 2-iteration Iterative Back-Projection (IBP) with noise soft-gating & [orig_lo, orig_hi] clamping
    for _ in 0..IBP_ITERATIONS {
        let down = box_downsample_rgb(&hr, in_w, in_h, scale);
        let residual: Vec<f32> = orig
            .par_iter()
            .zip(down.par_iter())
            .map(|(&o, &d)| {
                let r = o - d;
                if ibp_gate > 1e-4 {
                    r * smoothstep(0.0, ibp_gate, r.abs())
                } else {
                    r
                }
            })
            .collect();
        let up_res = catmull_rom_resample(&residual, (in_w, in_h), (out_w, out_h), 3, false);
        hr.par_chunks_mut(out_w * 3)
            .zip(up_res.par_chunks(out_w * 3))
            .enumerate()
            .for_each(|(y, (hr_row, res_row))| {
                let sy = (y / scale).min(in_h - 1);
                for x in 0..out_w {
                    let sx = (x / scale).min(in_w - 1);
                    let (xi, oi) = (x * 3, (sy * in_w + sx) * 3);
                    for c in 0..3 {
                        let lo = orig_lo[oi + c].clamp(0.0, 1.0);
                        let hi = orig_hi[oi + c].clamp(lo, 1.0);
                        hr_row[xi + c] =
                            (hr_row[xi + c] + IBP_GAIN * res_row[xi + c]).clamp(lo, hi);
                    }
                }
            });
    }

    // 3. Luminance-domain across-edge sharpening (zero diagonal RGB color fringing, 0/255 overshoot)
    let gain_base = (sharpen_strength / 100.0) * 1.45;
    if gain_base <= 0.0 {
        return hr;
    }
    let t2 = compute_structure_tensor(&hr, out_w, out_h);
    let (hr_lo, hr_hi) = compute_local_3x3_extrema(&hr, out_w, out_h);
    let mut out = vec![0.0f32; hr.len()];
    out.par_chunks_mut(out_w * 3)
        .enumerate()
        .for_each(|(y, dst_row)| {
            let sy = (y / scale).min(in_h - 1);
            for x in 0..out_w {
                let sx = (x / scale).min(in_w - 1);
                let [l1, coh, nx, ny] = t2[y * out_w + x];
                let mask = smoothstep(l1_lo, l1_hi, l1) * (0.4 + 0.6 * coh);
                let (i, oi) = ((y * out_w + x) * 3, (sy * in_w + sx) * 3);
                if mask <= 1e-5 {
                    dst_row[x * 3..x * 3 + 3].copy_from_slice(&hr[i..i + 3]);
                    continue;
                }
                let p1 = sample_bilinear_rgb(&hr, out_w, out_h, x as f32 + nx, y as f32 + ny);
                let p2 = sample_bilinear_rgb(&hr, out_w, out_h, x as f32 - nx, y as f32 - ny);
                let y_c = luma709(hr[i], hr[i + 1], hr[i + 2]);
                let y_pos = luma709(p1[0], p1[1], p1[2]);
                let y_neg = luma709(p2[0], p2[1], p2[2]);
                let dy = (y_c - 0.5 * (y_pos + y_neg)) * gain_base * mask;
                for c in 0..3 {
                    let v = hr[i + c] + dy;
                    let raw_lo = orig_lo[oi + c].max(hr_lo[i + c] - HALO_EPS);
                    let raw_hi = orig_hi[oi + c].min(hr_hi[i + c] + HALO_EPS);
                    let (lo, hi) = if raw_lo > raw_hi {
                        (orig_lo[oi + c].max(0.0), orig_hi[oi + c].min(1.0))
                    } else {
                        (raw_lo.max(0.0), raw_hi.min(1.0))
                    };
                    dst_row[x * 3 + c] = v.clamp(lo, hi.max(lo));
                }
            }
        });
    out
}
