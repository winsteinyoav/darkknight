use rayon::prelude::*;

use crate::imaging::color_math::{mix, smoothstep};
use crate::imaging::denoise::{denoise_radius_px, rgb_to_ycbcr, ycbcr_to_rgb};
use crate::imaging::lens::{
    apply_edge_gated_defringe_f32, apply_lens_color_px, apply_lens_vignette_optical_px,
    compute_lens_auto_scale,
};
use crate::models::EditSettings;

#[path = "lens_hdr_math.rs"]
mod math;

use math::{clamp_i, clamp_monotonic_k2, finite_or, tri_idx, validated_len, SrcViewF32};

const INV_65535: f32 = 1.0 / 65_535.0;

fn warp_lens_f32_inner(buf: &mut [f32], w: usize, h: usize, e: &EditSettings, apply_color: bool) {
    let Some(expected) = validated_len(buf.len(), w, h) else {
        return;
    };

    let dist = finite_or(e.lens_distortion as f32, 0.0).clamp(-100.0, 100.0);
    let dist_k2 = finite_or(e.lens_distortion_k2 as f32, 0.0).clamp(-100.0, 100.0);
    let constrain_crop = e.lens_constrain_crop;
    let has_dist = dist.abs() > 1e-4 || dist_k2.abs() > 1e-4;
    let ca_raw = finite_or(e.lens_chromatic_aberration as f32, 0.0).clamp(-100.0, 100.0);
    let ca = (ca_raw / 100.0) * 0.006;
    let has_ca = ca.abs() > 1e-7;

    let vig = finite_or(e.lens_vignette as f32, 0.0).clamp(-100.0, 100.0);
    let defringe = finite_or(e.lens_defringe as f32, 0.0).clamp(0.0, 100.0);
    let is_v2 = e.process_version >= 2;
    let inline_defringe = if is_v2 { 0.0 } else { defringe };

    let stride = w * 3;
    let inv_w = 1.0 / (w as f32);
    let inv_h = 1.0 / (h as f32);
    let aspect = (w as f32 / (h as f32).max(1.0)).max(0.01);

    if !has_dist && !has_ca {
        if apply_color && (vig.abs() > 1e-4 || inline_defringe > 0.0) {
            buf.par_chunks_mut(stride).enumerate().for_each(|(y, row)| {
                let v = (y as f32 + 0.5) * inv_h;
                for x in 0..w {
                    let i = x * 3;
                    let u = (x as f32 + 0.5) * inv_w;
                    (row[i], row[i + 1], row[i + 2]) = if is_v2 {
                        apply_lens_vignette_optical_px(
                            row[i],
                            row[i + 1],
                            row[i + 2],
                            u,
                            v,
                            aspect,
                            vig,
                        )
                    } else {
                        apply_lens_color_px(
                            row[i],
                            row[i + 1],
                            row[i + 2],
                            u,
                            v,
                            vig,
                            inline_defringe,
                        )
                    };
                }
            });
        }
        return;
    }

    let inv_diag = 1.0 / (aspect * aspect + 1.0).sqrt();
    let (ax, ay) = (aspect * inv_diag, inv_diag);
    let k1 = (dist / 100.0) * 0.30;
    let k2 = clamp_monotonic_k2(k1, (dist_k2 / 100.0) * 0.14);
    let auto_scale = if has_dist && constrain_crop {
        compute_lens_auto_scale(aspect, dist, dist_k2)
    } else {
        1.0
    };

    let view = SrcViewF32 {
        src: buf,
        w,
        h,
        stride,
    };
    let mut dst = vec![0.0_f32; expected];
    dst.par_chunks_mut(stride)
        .enumerate()
        .for_each(|(y, dst_row)| {
            let v = (y as f32 + 0.5) * inv_h;
            let py = (v - 0.5) * 2.0 * ay;
            let py2 = py * py;
            for x in 0..w {
                let u = (x as f32 + 0.5) * inv_w;
                let (uw_raw, vw_raw) = if has_dist {
                    let px = (u - 0.5) * 2.0 * ax;
                    let r2 = px * px + py2;
                    let factor = (1.0 + k1 * r2 + k2 * r2 * r2) * auto_scale;
                    ((u - 0.5) * factor + 0.5, (v - 0.5) * factor + 0.5)
                } else {
                    (u, v)
                };

                let out_i = x * 3;
                if !constrain_crop
                    && (!(0.0..=1.0).contains(&uw_raw) || !(0.0..=1.0).contains(&vw_raw))
                {
                    (dst_row[out_i], dst_row[out_i + 1], dst_row[out_i + 2]) = (0.0, 0.0, 0.0);
                    continue;
                }

                let (uw, vw) = (uw_raw.clamp(0.0, 1.0), vw_raw.clamp(0.0, 1.0));
                let (r, g, b) = if has_ca {
                    let (du, dv) = (uw - 0.5, vw - 0.5);
                    (
                        view.sample_channel_clamped(
                            du * (1.0 + ca) + 0.5,
                            dv * (1.0 + ca) + 0.5,
                            0,
                            constrain_crop,
                        ),
                        view.sample_channel(uw, vw, 1),
                        view.sample_channel_clamped(
                            du * (1.0 - ca) + 0.5,
                            dv * (1.0 - ca) + 0.5,
                            2,
                            constrain_crop,
                        ),
                    )
                } else {
                    view.sample_rgb(uw, vw)
                };

                (dst_row[out_i], dst_row[out_i + 1], dst_row[out_i + 2]) = if apply_color {
                    if is_v2 {
                        apply_lens_vignette_optical_px(r, g, b, uw, vw, aspect, vig)
                    } else {
                        apply_lens_color_px(r, g, b, uw, vw, vig, inline_defringe)
                    }
                } else {
                    (r.clamp(0.0, 1.0), g.clamp(0.0, 1.0), b.clamp(0.0, 1.0))
                };
            }
        });

    buf.copy_from_slice(&dst);
}

/// Applies native full-precision `f32` optical lens distortion (aspect-normalized Brown-Conrady
/// `1 + k1*r^2 + k2*r^4` with inscribed auto-scale) and radial chromatic aberration shift using
/// 16-tap monotonic-clamped Catmull-Rom bicubic resampling (`rayon`-parallel, zero 8-bit quantization).
///
/// Out-of-bounds samples when `lens_constrain_crop == false` evaluate to black `(0.0, 0.0, 0.0)`.
pub fn apply_lens_warp_f32(buf: &mut [f32], w: usize, h: usize, e: &EditSettings) {
    warp_lens_f32_inner(buf, w, h, e, false);
}

/// Applies the full pre-crop optical lens stage (distortion + CA warp, optical/legacy vignette at
/// warped sensor UV, and edge-gated axial defringe) end-to-end in `f32` precision.
pub(crate) fn apply_lens_corrections_f32(buf: &mut Vec<f32>, w: usize, h: usize, e: &EditSettings) {
    if validated_len(buf.len(), w, h).is_none() || !e.has_lens_edits() {
        return;
    }
    warp_lens_f32_inner(buf, w, h, e, true);
    let defringe = finite_or(e.lens_defringe as f32, 0.0).clamp(0.0, 100.0);
    if e.process_version >= 2 && defringe > 0.0 {
        apply_edge_gated_defringe_f32(buf, w, h, defringe);
    }
}

/// Applies full-precision `f32` pre-crop optical lens corrections directly on an interleaved
/// `RGB16` slice (`u16 -> f32 -> u16`), eliminating any 8-bit truncation prior to geometry stages.
pub(crate) fn apply_lens_corrections_rgb16(
    src_rgb16: &[u16],
    w: usize,
    h: usize,
    e: &EditSettings,
) -> Vec<u16> {
    if validated_len(src_rgb16.len(), w, h).is_none() || !e.has_lens_edits() {
        return src_rgb16.to_vec();
    }
    let mut buf: Vec<f32> = src_rgb16
        .par_iter()
        .map(|&v| v as f32 * INV_65535)
        .collect();
    apply_lens_corrections_f32(&mut buf, w, h, e);
    buf.into_par_iter()
        .map(|v| (v.clamp(0.0, 1.0) * 65_535.0).round() as u16)
        .collect()
}

/// Night Mode full-precision `f32` denoise for HDR16: faint-star & micro-edge protection
/// (`Y > 0.12`, scaled Chebyshev ring `clamp(round(0.0008 * max_dim), 2, 5)`), shadow-adaptive
/// 3x3 Patch-NLM luminance denoising, and luminance-guided 9-tap YCbCr chroma smoothing.
pub(crate) fn apply_night_denoise_f32(buf: &mut [f32], w: usize, h: usize, e: &EditSettings) {
    if validated_len(buf.len(), w, h).is_none() {
        return;
    }
    let (c_str, l_str) = (
        (e.nr_color as f32).clamp(0.0, 100.0),
        (e.nr_luminance as f32).clamp(0.0, 100.0),
    );
    let det = (e.nr_detail as f32).clamp(0.0, 100.0) / 100.0;
    let sm = (e.nr_smoothness as f32).clamp(0.0, 100.0) / 100.0;
    let (npix, wm, hm, rad) = (
        w * h,
        (w - 1) as isize,
        (h - 1) as isize,
        denoise_radius_px(w, h),
    );
    let (mut y_buf, mut cb_buf, mut cr_buf) = (
        vec![0.0_f32; npix],
        vec![0.0_f32; npix],
        vec![0.0_f32; npix],
    );
    for i in 0..npix {
        let o = i * 3;
        (y_buf[i], cb_buf[i], cr_buf[i]) = rgb_to_ycbcr(buf[o], buf[o + 1], buf[o + 2]);
    }

    let y_opt = (l_str > 0.0).then(|| {
        let mut y_sm = vec![0.0_f32; npix];
        y_sm.par_chunks_mut(w).enumerate().for_each(|(y, out_row)| {
            let rs = tri_idx(y as isize, 1, hm, w);
            for (x, out_px) in out_row.iter_mut().enumerate() {
                let xs = tri_idx(x as isize, 1, wm, 1);
                let s: f32 = rs
                    .iter()
                    .map(|&r| y_buf[r + xs[0]] + y_buf[r + xs[1]] + y_buf[r + xs[2]])
                    .sum();
                *out_px = s * (1.0 / 9.0);
            }
        });
        let ring_r = (0.0008 * w.max(h) as f32).round().clamp(2.0, 5.0) as usize;
        let (ring_i, inv_ring) = (ring_r as isize, 1.0 / (8 * ring_r) as f32);
        let (e0, e1, edge_gain) = (0.18 - 0.10 * det, 0.42 - 0.15 * det, 0.45 + 0.55 * det);
        let mut protect = vec![0.0_f32; npix];
        protect
            .par_chunks_mut(w)
            .enumerate()
            .for_each(|(y, out_row)| {
                let yi = y as isize;
                let [yu, ym, yd] = tri_idx(yi, 1, hm, w);
                let (yt, yb) = (clamp_i(yi - ring_i, hm) * w, clamp_i(yi + ring_i, hm) * w);
                for (x, out_px) in out_row.iter_mut().enumerate() {
                    let (xi, yp) = (x as isize, y_buf[ym + x]);
                    let [xl, _, xr] = tri_idx(xi, 1, wm, 1);
                    let mut star = 0.0_f32;
                    if yp > 0.12 {
                        let (xl_r, xr_r) = (clamp_i(xi - ring_i, wm), clamp_i(xi + ring_i, wm));
                        let (mut r_sum, mut r_sq) = (0.0_f32, 0.0_f32);
                        for dx in -ring_i..=ring_i {
                            let rx = clamp_i(xi + dx, wm);
                            let (vt, vb) = (y_buf[yt + rx], y_buf[yb + rx]);
                            r_sum += vt + vb;
                            r_sq += vt * vt + vb * vb;
                        }
                        for dy in -(ring_i - 1)..=(ring_i - 1) {
                            let ry = clamp_i(yi + dy, hm) * w;
                            let (vl, vr) = (y_buf[ry + xl_r], y_buf[ry + xr_r]);
                            r_sum += vl + vr;
                            r_sq += vl * vl + vr * vr;
                        }
                        let ring_mean = r_sum * inv_ring;
                        let peak_excess = yp - ring_mean;
                        if peak_excess > 0.06 {
                            if yp > 0.35 && peak_excess > 0.15 {
                                star = smoothstep(0.15, 0.35, peak_excess);
                            }
                            let max_4 = y_buf[yu + x]
                                .max(y_buf[yd + x])
                                .max(y_buf[ym + xl])
                                .max(y_buf[ym + xr]);
                            if max_4 > ring_mean + 0.25 * peak_excess {
                                let r_std =
                                    (r_sq * inv_ring - ring_mean * ring_mean).max(0.0).sqrt();
                                let snr = peak_excess / r_std.max(0.015);
                                star = star.max(
                                    smoothstep(0.06, 0.18, peak_excess) * smoothstep(2.6, 4.0, snr),
                                );
                            }
                        }
                    }
                    let gx = (-y_sm[yu + xl] + y_sm[yu + xr])
                        + 2.0 * (-y_sm[ym + xl] + y_sm[ym + xr])
                        + (-y_sm[yd + xl] + y_sm[yd + xr]);
                    let gy = (-y_sm[yu + xl] - 2.0 * y_sm[yu + x] - y_sm[yu + xr])
                        + (y_sm[yd + xl] + 2.0 * y_sm[yd + x] + y_sm[yd + xr]);
                    let edge = smoothstep(e0, e1, (gx * gx + gy * gy).sqrt() * 0.25);
                    *out_px = star.max(edge * edge_gain).clamp(0.0, 1.0);
                }
            });

        let h_base = (0.03 + (l_str / 100.0) * 0.16) * (1.30 - det * 0.70);
        let (base_blend, r_i) = ((l_str / 100.0) * 0.94, rad as isize);
        let mut y_out = vec![0.0_f32; npix];
        y_out
            .par_chunks_mut(w)
            .enumerate()
            .for_each(|(y, out_row)| {
                let (yi, p_rows) = (y as isize, tri_idx(y as isize, 1, hm, w));
                for (x, out_px) in out_row.iter_mut().enumerate() {
                    let (xi, p_xs) = (x as isize, tri_idx(x as isize, 1, wm, 1));
                    let idx = p_rows[1] + x;
                    let lum_c = y_buf[idx];
                    let h_eff = h_base * (1.0 + 0.45 * smoothstep(0.35, 0.05, lum_c));
                    let inv_9h2 = 1.0 / (9.0 * (h_eff * h_eff).max(1e-5));
                    let (mut sw, mut sy) = (1.0_f32, lum_c);
                    for dy in -2_isize..=2 {
                        let q_rows = tri_idx(clamp_i(yi + dy * r_i, hm) as isize, 1, hm, w);
                        for dx in -2_isize..=2 {
                            if dx == 0 && dy == 0 {
                                continue;
                            }
                            let q_xs = tri_idx(clamp_i(xi + dx * r_i, wm) as isize, 1, wm, 1);
                            let mut ssd = 0.0_f32;
                            for py in 0..3 {
                                for px in 0..3 {
                                    let d =
                                        y_buf[p_rows[py] + p_xs[px]] - y_buf[q_rows[py] + q_xs[px]];
                                    ssd += d * d;
                                }
                            }
                            let wq = (-ssd * inv_9h2).exp();
                            sw += wq;
                            sy += wq * y_buf[q_rows[1] + q_xs[1]];
                        }
                    }
                    *out_px = mix(
                        lum_c,
                        sy / sw.max(1e-6),
                        base_blend * (1.0 - 0.90 * protect[idx]),
                    );
                }
            });
        y_out
    });
    let y_final = y_opt.as_deref().unwrap_or(&y_buf);

    if c_str > 0.0 {
        let blend_c = ((c_str / 100.0) * (0.85 + 0.14 * sm)).clamp(0.0, 0.99);
        let r_i = rad as isize;
        let (mut cb_dst, mut cr_dst) = (vec![0.0_f32; npix], vec![0.0_f32; npix]);
        cb_dst
            .par_chunks_mut(w)
            .zip(cr_dst.par_chunks_mut(w))
            .enumerate()
            .for_each(|(y, (cb_r, cr_r))| {
                let qys = tri_idx(y as isize, r_i, hm, w);
                for x in 0..w {
                    let (qxs, y0) = (tri_idx(x as isize, r_i, wm, 1), y_final[y * w + x]);
                    let sig = 0.03 + 0.085 * y0.max(0.0).sqrt();
                    let inv_2s2 = 1.0 / (2.0 * sig * sig);
                    let (mut sw, mut scb, mut scr) = (0.0_f32, 0.0_f32, 0.0_f32);
                    for &qr in &qys {
                        for &qx in &qxs {
                            let qi = qr + qx;
                            let dy = y_final[qi] - y0;
                            let wq = (-(dy * dy) * inv_2s2).exp();
                            sw += wq;
                            scb += wq * cb_buf[qi];
                            scr += wq * cr_buf[qi];
                        }
                    }
                    let inv_w = 1.0 / sw.max(1e-6);
                    cb_r[x] = mix(cb_buf[y * w + x], scb * inv_w, blend_c);
                    cr_r[x] = mix(cr_buf[y * w + x], scr * inv_w, blend_c);
                }
            });
        (cb_buf, cr_buf) = (cb_dst, cr_dst);
    }

    buf.par_chunks_mut(w * 3).enumerate().for_each(|(y, row)| {
        for x in 0..w {
            let (p, i) = (y * w + x, x * 3);
            (row[i], row[i + 1], row[i + 2]) = ycbcr_to_rgb(y_final[p], cb_buf[p], cr_buf[p]);
        }
    });
}

#[cfg(test)]
#[path = "lens_hdr_tests.rs"]
mod tests;
