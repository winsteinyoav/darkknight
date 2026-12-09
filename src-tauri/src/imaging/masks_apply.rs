use rayon::prelude::*;

use crate::imaging::color_math::mix;
use crate::imaging::masks::{
    apply_local_mask_adjustments_full, evaluate_mask_alpha_cached, mask_reads_pixel_rgb,
    DecodedAlphaMap, LocalMaskPrecomp, LocalMaskSpatialSamples,
};
use crate::imaging::pipeline::{
    sample_cross_blur, sharpness_radius_px, spatial_radius_px, texture_radii_px,
};
use crate::models::{MaskLayer, MaskType, MAX_MASK_LAYERS};

const INV_255: f32 = 1.0 / 255.0;
const ALPHA_EPSILON: f32 = 0.001;

#[inline]
fn to_u8(v: f32) -> u8 {
    (v.clamp(0.0, 1.0) * 255.0).round() as u8
}

#[inline]
fn sample_cross_blur_f32(
    src: &[f32],
    row: usize,
    row_up: usize,
    row_dn: usize,
    i: usize,
    il: usize,
    ir: usize,
) -> (f32, f32, f32) {
    let br = 0.25 * (src[row + il] + src[row + ir] + src[row_up + i] + src[row_dn + i]);
    let bg =
        0.25 * (src[row + il + 1] + src[row + ir + 1] + src[row_up + i + 1] + src[row_dn + i + 1]);
    let bb =
        0.25 * (src[row + il + 2] + src[row + ir + 2] + src[row_up + i + 2] + src[row_dn + i + 2]);
    (br, bg, bb)
}

#[inline]
#[allow(clippy::too_many_arguments)]
fn sample_center_cross_blur_f32(
    src: &[f32],
    c0: (f32, f32, f32),
    row: usize,
    row_up: usize,
    row_dn: usize,
    i: usize,
    il: usize,
    ir: usize,
) -> (f32, f32, f32) {
    const INV_6: f32 = 1.0 / 6.0;
    (
        (2.0 * c0.0 + src[row + il] + src[row + ir] + src[row_up + i] + src[row_dn + i]) * INV_6,
        (2.0 * c0.1
            + src[row + il + 1]
            + src[row + ir + 1]
            + src[row_up + i + 1]
            + src[row_dn + i + 1])
            * INV_6,
        (2.0 * c0.2
            + src[row + il + 2]
            + src[row + ir + 2]
            + src[row_up + i + 2]
            + src[row_dn + i + 2])
            * INV_6,
    )
}

#[inline]
#[allow(clippy::too_many_arguments)]
fn sample_center_cross_blur_u8(
    src: &[u8],
    c0: (f32, f32, f32),
    row: usize,
    row_up: usize,
    row_dn: usize,
    i: usize,
    il: usize,
    ir: usize,
) -> (f32, f32, f32) {
    const INV_6: f32 = 1.0 / 6.0;
    let (cr, cg, cb) = sample_cross_blur(src, row, row_up, row_dn, i, il, ir);
    (
        (2.0 * c0.0 + 4.0 * cr) * INV_6,
        (2.0 * c0.1 + 4.0 * cg) * INV_6,
        (2.0 * c0.2 + 4.0 * cb) * INV_6,
    )
}

/// Resolution-scaled local mask bilateral denoise tap radius matching WebGL2 `u_nrRadius`
/// (`clamp(long_edge * 0.0015, 1.0, 14.0)`).
#[inline]
pub(crate) fn local_denoise_radius_px(w: usize, h: usize) -> usize {
    ((w.max(h) as f32) * 0.0015).clamp(1.0, 14.0).round() as usize
}

/// Resolution-scaled 5-tap cardinal edge-preserving bilateral smooth for local mask `denoise`
/// matching WebGL2 `spatialPassHelpers.glsl.ts:537-555` (`sigma_r = 0.035 + 0.18 * strength`).
#[inline]
#[allow(clippy::too_many_arguments)]
fn sample_local_bilateral_f32(
    src: &[f32],
    w: usize,
    h: usize,
    x: usize,
    y: usize,
    c0: (f32, f32, f32),
    denoise_strength: f32,
    nr_rad: usize,
) -> (f32, f32, f32) {
    let stride = w * 3;
    let (w_max, h_max) = (w - 1, h - 1);
    let lum0 = 0.2126 * c0.0 + 0.7152 * c0.1 + 0.0722 * c0.2;
    let sigma_r = 0.035 + (denoise_strength / 100.0).clamp(0.0, 1.0) * 0.18;
    let inv_sig_sq = 1.0 / (sigma_r * sigma_r);

    let row = y * stride;
    let row_u = y.saturating_sub(nr_rad) * stride;
    let row_d = (y + nr_rad).min(h_max) * stride;
    let i = x * 3;
    let il = x.saturating_sub(nr_rad) * 3;
    let ir = (x + nr_rad).min(w_max) * 3;

    let taps = [
        (src[row + il], src[row + il + 1], src[row + il + 2]),
        (src[row + ir], src[row + ir + 1], src[row + ir + 2]),
        (src[row_u + i], src[row_u + i + 1], src[row_u + i + 2]),
        (src[row_d + i], src[row_d + i + 1], src[row_d + i + 2]),
    ];

    let (mut sw, mut sr, mut sg, mut sb) = (1.0_f32, c0.0, c0.1, c0.2);
    for (nr, ng, nb) in taps {
        let dl = (0.2126 * nr + 0.7152 * ng + 0.0722 * nb) - lum0;
        let wt = (-(dl * dl) * inv_sig_sq).exp();
        sw += wt;
        sr += wt * nr;
        sg += wt * ng;
        sb += wt * nb;
    }
    let inv = 1.0 / sw.max(1e-6);
    (sr * inv, sg * inv, sb * inv)
}

/// Resolution-scaled 5-tap cardinal edge-preserving bilateral smooth for local mask `denoise` on `u8`.
#[inline]
#[allow(clippy::too_many_arguments)]
fn sample_local_bilateral_u8(
    src: &[u8],
    w: usize,
    h: usize,
    ch: usize,
    x: usize,
    y: usize,
    c0: (f32, f32, f32),
    denoise_strength: f32,
    nr_rad: usize,
) -> (f32, f32, f32) {
    let stride = w * ch;
    let (w_max, h_max) = (w - 1, h - 1);
    let lum0 = 0.2126 * c0.0 + 0.7152 * c0.1 + 0.0722 * c0.2;
    let sigma_r = 0.035 + (denoise_strength / 100.0).clamp(0.0, 1.0) * 0.18;
    let inv_sig_sq = 1.0 / (sigma_r * sigma_r);

    let row = y * stride;
    let row_u = y.saturating_sub(nr_rad) * stride;
    let row_d = (y + nr_rad).min(h_max) * stride;
    let i = x * ch;
    let il = x.saturating_sub(nr_rad) * ch;
    let ir = (x + nr_rad).min(w_max) * ch;

    let read_px = |idx: usize| -> (f32, f32, f32) {
        (
            src[idx] as f32 * INV_255,
            src[idx + 1] as f32 * INV_255,
            src[idx + 2] as f32 * INV_255,
        )
    };
    let taps = [
        read_px(row + il),
        read_px(row + ir),
        read_px(row_u + i),
        read_px(row_d + i),
    ];

    let (mut sw, mut sr, mut sg, mut sb) = (1.0_f32, c0.0, c0.1, c0.2);
    for (nr, ng, nb) in taps {
        let dl = (0.2126 * nr + 0.7152 * ng + 0.0722 * nb) - lum0;
        let wt = (-(dl * dl) * inv_sig_sq).exp();
        sw += wt;
        sr += wt * nr;
        sg += wt * ng;
        sb += wt * nb;
    }
    let inv = 1.0 / sw.max(1e-6);
    (sr * inv, sg * inv, sb * inv)
}

fn apply_point_mask_batch(
    raw: &mut [u8],
    base_rgb_src: Option<&[u8]>,
    w: usize,
    h: usize,
    ch: usize,
    batch: &[(MaskLayer, Option<DecodedAlphaMap>, Option<LocalMaskPrecomp>)],
    process_version: u8,
) {
    let stride = w * ch;
    let inv_w = 1.0 / (w as f32);
    let inv_h = 1.0 / (h as f32);
    let aspect = (w as f32) / (h as f32).max(1.0);

    raw.par_chunks_mut(stride).enumerate().for_each(|(y, row)| {
        let v = (y as f32 + 0.5) * inv_h;
        let base_row = base_rgb_src.map(|s| &s[y * stride..(y + 1) * stride]);
        for x in 0..w {
            let u = (x as f32 + 0.5) * inv_w;
            let i = x * ch;
            let mut r = row[i] as f32 * INV_255;
            let mut g = row[i + 1] as f32 * INV_255;
            let mut b = row[i + 2] as f32 * INV_255;
            let (base_r, base_g, base_b) = match base_row {
                Some(br) => (
                    br[i] as f32 * INV_255,
                    br[i + 1] as f32 * INV_255,
                    br[i + 2] as f32 * INV_255,
                ),
                None => (r, g, b),
            };
            let mut touched = false;

            for (mask, decoded, pre) in batch {
                let alpha = evaluate_mask_alpha_cached(
                    mask,
                    decoded.as_ref(),
                    u,
                    v,
                    (base_r, base_g, base_b),
                    aspect,
                );
                if alpha <= ALPHA_EPSILON {
                    continue;
                }
                let (ar, ag, ab) = apply_local_mask_adjustments_full(
                    r,
                    g,
                    b,
                    &mask.adjustments,
                    pre.as_ref(),
                    LocalMaskSpatialSamples::default(),
                    process_version,
                );
                r = mix(r, ar, alpha);
                g = mix(g, ag, alpha);
                b = mix(b, ab, alpha);
                touched = true;
            }

            if touched {
                row[i] = to_u8(r);
                row[i + 1] = to_u8(g);
                row[i + 2] = to_u8(b);
            }
        }
    });
}

#[allow(clippy::too_many_arguments)]
fn apply_spatial_mask(
    raw: &mut [u8],
    base_rgb_src: Option<&[u8]>,
    w: usize,
    h: usize,
    ch: usize,
    mask: &MaskLayer,
    decoded: Option<&DecodedAlphaMap>,
    pre: Option<&LocalMaskPrecomp>,
    process_version: u8,
) {
    let stride = w * ch;
    let inv_w = 1.0 / (w as f32);
    let inv_h = 1.0 / (h as f32);
    let aspect = (w as f32) / (h as f32).max(1.0);
    let clarity_radius = spatial_radius_px(w, h);
    let sharp_radius = sharpness_radius_px(w, h);
    let (tex_r1, tex_r2) = texture_radii_px(w, h);
    let nr_rad = local_denoise_radius_px(w, h);
    let has_clarity = mask.adjustments.clarity.abs() >= 1e-6;
    let has_sharpness = mask.adjustments.sharpness > 0.0;
    let has_texture = process_version >= 2 && mask.adjustments.texture.abs() >= 1e-6;
    let has_denoise = process_version >= 2 && mask.adjustments.denoise > 0.0;
    let has_dehaze = process_version >= 2 && mask.adjustments.dehaze.abs() >= 1e-6;
    let (w_max, h_max) = (w - 1, h - 1);
    let src = raw.to_vec();

    raw.par_chunks_mut(stride)
        .enumerate()
        .for_each(|(y, dst_row)| {
            let v = (y as f32 + 0.5) * inv_h;
            let row = y * stride;
            let cl_row_up = y.saturating_sub(clarity_radius) * stride;
            let cl_row_dn = (y + clarity_radius).min(h_max) * stride;
            let sh_row_up = y.saturating_sub(sharp_radius) * stride;
            let sh_row_dn = (y + sharp_radius).min(h_max) * stride;
            let t1_up = y.saturating_sub(tex_r1) * stride;
            let t1_dn = (y + tex_r1).min(h_max) * stride;
            let t2_up = y.saturating_sub(tex_r2) * stride;
            let t2_dn = (y + tex_r2).min(h_max) * stride;

            for x in 0..w {
                let i = x * ch;
                let r = src[row + i] as f32 * INV_255;
                let g = src[row + i + 1] as f32 * INV_255;
                let b = src[row + i + 2] as f32 * INV_255;
                let (base_r, base_g, base_b) = match base_rgb_src {
                    Some(br) => (
                        br[row + i] as f32 * INV_255,
                        br[row + i + 1] as f32 * INV_255,
                        br[row + i + 2] as f32 * INV_255,
                    ),
                    None => (r, g, b),
                };
                let u = (x as f32 + 0.5) * inv_w;

                let alpha = evaluate_mask_alpha_cached(
                    mask,
                    decoded,
                    u,
                    v,
                    (base_r, base_g, base_b),
                    aspect,
                );
                if alpha <= ALPHA_EPSILON {
                    continue;
                }

                let clarity_blur = if has_clarity || has_dehaze {
                    let il = x.saturating_sub(clarity_radius) * ch;
                    let ir = (x + clarity_radius).min(w_max) * ch;
                    Some(sample_cross_blur(
                        &src, row, cl_row_up, cl_row_dn, i, il, ir,
                    ))
                } else {
                    None
                };
                let clarity_hp = if has_clarity {
                    clarity_blur.map(|(br, bg, bb)| (r - br, g - bg, b - bb))
                } else {
                    None
                };
                let dehaze_blur = if has_dehaze { clarity_blur } else { None };

                let sharpness_hp = if has_sharpness {
                    if sharp_radius == clarity_radius && clarity_hp.is_some() {
                        clarity_hp
                    } else {
                        let il = x.saturating_sub(sharp_radius) * ch;
                        let ir = (x + sharp_radius).min(w_max) * ch;
                        let (br, bg, bb) =
                            sample_cross_blur(&src, row, sh_row_up, sh_row_dn, i, il, ir);
                        Some((r - br, g - bg, b - bb))
                    }
                } else {
                    None
                };

                let texture_blurs = if has_texture {
                    let il1 = x.saturating_sub(tex_r1) * ch;
                    let ir1 = (x + tex_r1).min(w_max) * ch;
                    let il2 = x.saturating_sub(tex_r2) * ch;
                    let ir2 = (x + tex_r2).min(w_max) * ch;
                    let b1 = sample_center_cross_blur_u8(
                        &src,
                        (r, g, b),
                        row,
                        t1_up,
                        t1_dn,
                        i,
                        il1,
                        ir1,
                    );
                    let b2 = sample_center_cross_blur_u8(
                        &src,
                        (r, g, b),
                        row,
                        t2_up,
                        t2_dn,
                        i,
                        il2,
                        ir2,
                    );
                    Some((b1, b2))
                } else {
                    None
                };

                let denoise_rgb = if has_denoise {
                    Some(sample_local_bilateral_u8(
                        &src,
                        w,
                        h,
                        ch,
                        x,
                        y,
                        (r, g, b),
                        mask.adjustments.denoise as f32,
                        nr_rad,
                    ))
                } else {
                    None
                };

                let (ar, ag, ab) = apply_local_mask_adjustments_full(
                    r,
                    g,
                    b,
                    &mask.adjustments,
                    pre,
                    LocalMaskSpatialSamples {
                        clarity_hp,
                        sharpness_hp,
                        texture_blurs,
                        denoise_rgb,
                        dehaze_blur,
                    },
                    process_version,
                );

                dst_row[i] = to_u8(mix(r, ar, alpha));
                dst_row[i + 1] = to_u8(mix(g, ag, alpha));
                dst_row[i + 2] = to_u8(mix(b, ab, alpha));
            }
        });
}

/// Applies up to `MAX_MASK_LAYERS` (8) enabled local adjustment masks sequentially in-place
/// via `rayon` using the current v2 (Sprint 4) local adjustment math.
pub fn apply_masks_in_place(raw: &mut [u8], w: usize, h: usize, ch: usize, masks: &[MaskLayer]) {
    apply_masks_in_place_with_version(raw, w, h, ch, masks, 2);
}

/// Version-aware variant of [`apply_masks_in_place`] (`process_version == 1` preserves legacy
/// Sprint 5 mask math; `process_version >= 2` uses Sprint 1 linear-light tone + 16 adjustments).
pub fn apply_masks_in_place_with_version(
    raw: &mut [u8],
    w: usize,
    h: usize,
    ch: usize,
    masks: &[MaskLayer],
    process_version: u8,
) {
    let total = match w.checked_mul(h).and_then(|n| n.checked_mul(ch)) {
        Some(n) if n > 0 => n,
        _ => return,
    };
    if ch < 3 || raw.len() < total || masks.is_empty() {
        return;
    }
    let buf = &mut raw[..total];

    let active: Vec<(MaskLayer, Option<DecodedAlphaMap>, Option<LocalMaskPrecomp>)> = masks
        .iter()
        .take(MAX_MASK_LAYERS)
        .filter(|m| m.enabled)
        .map(MaskLayer::clamped)
        .filter(|m| !m.adjustments.is_identity())
        .map(|m| {
            let dec = if m.mask_type == MaskType::AlphaMap {
                m.alpha_map.as_ref().and_then(DecodedAlphaMap::decode)
            } else {
                None
            };
            let pre =
                (process_version >= 2).then(|| LocalMaskPrecomp::from_adjustments(&m.adjustments));
            (m, dec, pre)
        })
        .collect();

    if active.is_empty() {
        return;
    }

    let needs_stable_snapshot =
        active.len() > 1 && active.iter().skip(1).any(|(m, _, _)| mask_reads_pixel_rgb(m));
    let base_snapshot = if needs_stable_snapshot {
        Some(buf.to_vec())
    } else {
        None
    };

    let mut idx = 0;
    while idx < active.len() {
        if active[idx].0.adjustments.has_spatial_edits() {
            apply_spatial_mask(
                buf,
                base_snapshot.as_deref(),
                w,
                h,
                ch,
                &active[idx].0,
                active[idx].1.as_ref(),
                active[idx].2.as_ref(),
                process_version,
            );
            idx += 1;
        } else {
            let start = idx;
            while idx < active.len() && !active[idx].0.adjustments.has_spatial_edits() {
                idx += 1;
            }
            apply_point_mask_batch(
                buf,
                base_snapshot.as_deref(),
                w,
                h,
                ch,
                &active[start..idx],
                process_version,
            );
        }
    }
}

/// Applies local adjustment masks in full `f32` precision using the current v2 (Sprint 4)
/// local adjustment math.
pub fn apply_masks_f32_in_place(buf: &mut [f32], w: usize, h: usize, masks: &[MaskLayer]) {
    apply_masks_f32_in_place_with_version(buf, w, h, masks, 2);
}

/// Version-aware full `f32` local mask applicator (`process_version == 1` preserves legacy Sprint 5
/// golden vector math; `process_version >= 2` runs linear-light Exposure/Highlights/Shadows + all
/// 16 local adjustments including local Texture & local Denoise).
pub fn apply_masks_f32_in_place_with_version(
    buf: &mut [f32],
    w: usize,
    h: usize,
    masks: &[MaskLayer],
    process_version: u8,
) {
    if w == 0 || h == 0 || buf.len() < w * h * 3 || masks.is_empty() {
        return;
    }
    let active_masks: Vec<(&MaskLayer, Option<DecodedAlphaMap>, Option<LocalMaskPrecomp>)> = masks
        .iter()
        .take(MAX_MASK_LAYERS)
        .filter(|m| m.enabled && !m.adjustments.is_identity())
        .map(|m| {
            let dec = if m.mask_type == MaskType::AlphaMap {
                m.alpha_map.as_ref().and_then(DecodedAlphaMap::decode)
            } else {
                None
            };
            let pre =
                (process_version >= 2).then(|| LocalMaskPrecomp::from_adjustments(&m.adjustments));
            (m, dec, pre)
        })
        .collect();
    if active_masks.is_empty() {
        return;
    }

    let (stride, w_max, h_max) = (w * 3, w - 1, h - 1);
    let (inv_w, inv_h) = (1.0 / (w as f32), 1.0 / (h as f32));
    let aspect = (w as f32) / (h as f32).max(1.0);
    let needs_stable_base = active_masks.len() > 1
        && active_masks
            .iter()
            .skip(1)
            .any(|(m, _, _)| mask_reads_pixel_rgb(m));
    let base_snap = needs_stable_base.then(|| buf.to_vec());
    let clarity_rad = spatial_radius_px(w, h);
    let sharp_rad = sharpness_radius_px(w, h);
    let (tex_r1, tex_r2) = texture_radii_px(w, h);
    let nr_rad = local_denoise_radius_px(w, h);

    for (mask, decoded, pre) in &active_masks {
        let has_clarity = mask.adjustments.clarity.abs() >= 1e-6;
        let has_sharpness = mask.adjustments.sharpness > 0.0;
        let has_texture = process_version >= 2 && mask.adjustments.texture.abs() >= 1e-6;
        let has_denoise = process_version >= 2 && mask.adjustments.denoise > 0.0;
        let has_dehaze = process_version >= 2 && mask.adjustments.dehaze.abs() >= 1e-6;
        let snap = (has_clarity || has_sharpness || has_texture || has_denoise || has_dehaze)
            .then(|| buf.to_vec());
        let base_ref = base_snap.as_deref();
        buf.par_chunks_mut(stride).enumerate().for_each(|(y, row)| {
            let v = (y as f32 + 0.5) * inv_h;
            let row_off = y * stride;
            let cl_up = y.saturating_sub(clarity_rad) * stride;
            let cl_dn = (y + clarity_rad).min(h_max) * stride;
            let sh_up = y.saturating_sub(sharp_rad) * stride;
            let sh_dn = (y + sharp_rad).min(h_max) * stride;
            let t1_up = y.saturating_sub(tex_r1) * stride;
            let t1_dn = (y + tex_r1).min(h_max) * stride;
            let t2_up = y.saturating_sub(tex_r2) * stride;
            let t2_dn = (y + tex_r2).min(h_max) * stride;
            for x in 0..w {
                let i = x * 3;
                let (r0, g0, b0) = (row[i], row[i + 1], row[i + 2]);
                let base_rgb = match base_ref {
                    Some(bs) => (bs[row_off + i], bs[row_off + i + 1], bs[row_off + i + 2]),
                    None => (r0, g0, b0),
                };
                let alpha = evaluate_mask_alpha_cached(
                    mask,
                    decoded.as_ref(),
                    (x as f32 + 0.5) * inv_w,
                    v,
                    base_rgb,
                    aspect,
                );
                if alpha <= ALPHA_EPSILON {
                    continue;
                }
                let clarity_blur = if has_clarity || has_dehaze {
                    snap.as_deref().map(|src| {
                        let il = x.saturating_sub(clarity_rad) * 3;
                        let ir = (x + clarity_rad).min(w_max) * 3;
                        sample_cross_blur_f32(src, row_off, cl_up, cl_dn, i, il, ir)
                    })
                } else {
                    None
                };
                let clarity_hp = if has_clarity {
                    clarity_blur.map(|(br, bg, bb)| (r0 - br, g0 - bg, b0 - bb))
                } else {
                    None
                };
                let dehaze_blur = if has_dehaze { clarity_blur } else { None };
                let sharpness_hp = if has_sharpness {
                    if sharp_rad == clarity_rad && clarity_hp.is_some() {
                        clarity_hp
                    } else {
                        snap.as_deref().map(|src| {
                            let il = x.saturating_sub(sharp_rad) * 3;
                            let ir = (x + sharp_rad).min(w_max) * 3;
                            let (br, bg, bb) =
                                sample_cross_blur_f32(src, row_off, sh_up, sh_dn, i, il, ir);
                            (r0 - br, g0 - bg, b0 - bb)
                        })
                    }
                } else {
                    None
                };
                let texture_blurs = if has_texture {
                    snap.as_deref().map(|src| {
                        let il1 = x.saturating_sub(tex_r1) * 3;
                        let ir1 = (x + tex_r1).min(w_max) * 3;
                        let il2 = x.saturating_sub(tex_r2) * 3;
                        let ir2 = (x + tex_r2).min(w_max) * 3;
                        let b1 = sample_center_cross_blur_f32(
                            src,
                            (r0, g0, b0),
                            row_off,
                            t1_up,
                            t1_dn,
                            i,
                            il1,
                            ir1,
                        );
                        let b2 = sample_center_cross_blur_f32(
                            src,
                            (r0, g0, b0),
                            row_off,
                            t2_up,
                            t2_dn,
                            i,
                            il2,
                            ir2,
                        );
                        (b1, b2)
                    })
                } else {
                    None
                };
                let denoise_rgb = if has_denoise {
                    snap.as_deref().map(|src| {
                        sample_local_bilateral_f32(
                            src,
                            w,
                            h,
                            x,
                            y,
                            (r0, g0, b0),
                            mask.adjustments.denoise as f32,
                            nr_rad,
                        )
                    })
                } else {
                    None
                };
                let (ar, ag, ab) = apply_local_mask_adjustments_full(
                    r0,
                    g0,
                    b0,
                    &mask.adjustments,
                    pre.as_ref(),
                    LocalMaskSpatialSamples {
                        clarity_hp,
                        sharpness_hp,
                        texture_blurs,
                        denoise_rgb,
                        dehaze_blur,
                    },
                    process_version,
                );
                row[i] = mix(r0, ar, alpha).clamp(0.0, 1.0);
                row[i + 1] = mix(g0, ag, alpha).clamp(0.0, 1.0);
                row[i + 2] = mix(b0, ab, alpha).clamp(0.0, 1.0);
            }
        });
    }
}
