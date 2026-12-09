use rayon::prelude::*;

use crate::imaging::lens::{
    apply_edge_gated_defringe_f32, apply_lens_color_px, apply_lens_vignette_optical_px,
    compute_lens_auto_scale,
};
use crate::models::EditSettings;

#[path = "lens_hdr_math.rs"]
pub(crate) mod math;

use math::{clamp_monotonic_k2, finite_or, validated_len, SrcViewF32};

#[cfg(test)]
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
                    (r.max(0.0), g.max(0.0), b.max(0.0))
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

/// Applies sRGB-defined optical lens vignette and edge-gated axial defringe AFTER Stage B OETF
/// (used by the unclamped linear RAW path so `> 1.0` sensor headroom is never clipped before Stage B!).
pub(crate) fn apply_lens_color_only_f32(buf: &mut Vec<f32>, w: usize, h: usize, e: &EditSettings) {
    if validated_len(buf.len(), w, h).is_none() {
        return;
    }
    let vig = finite_or(e.lens_vignette as f32, 0.0).clamp(-100.0, 100.0);
    let defringe = finite_or(e.lens_defringe as f32, 0.0).clamp(0.0, 100.0);
    let is_v2 = e.process_version >= 2;
    let inline_defringe = if is_v2 { 0.0 } else { defringe };
    if vig.abs() > 1e-4 || inline_defringe > 0.0 {
        let stride = w * 3;
        let inv_w = 1.0 / (w as f32);
        let inv_h = 1.0 / (h as f32);
        let aspect = (w as f32 / (h as f32).max(1.0)).max(0.01);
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
    if is_v2 && defringe > 0.0 {
        apply_edge_gated_defringe_f32(buf, w, h, defringe);
    }
}

/// Applies the full pre-crop optical lens stage (distortion + CA warp, optical/legacy vignette at
/// warped sensor UV, and edge-gated axial defringe) end-to-end in `f32` precision.
#[cfg(test)]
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
#[cfg(test)]
#[allow(dead_code)]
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

#[cfg(test)]
#[path = "lens_hdr_tests.rs"]
mod tests;
