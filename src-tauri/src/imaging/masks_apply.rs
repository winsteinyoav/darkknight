use rayon::prelude::*;

use crate::imaging::color_math::mix;
use crate::imaging::masks::{
    apply_local_mask_adjustments, apply_local_mask_adjustments_split, evaluate_mask_alpha_cached,
    mask_reads_pixel_rgb, DecodedAlphaMap,
};
use crate::imaging::pipeline::{sample_cross_blur, sharpness_radius_px, spatial_radius_px};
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

fn apply_point_mask_batch(
    raw: &mut [u8],
    base_rgb_src: Option<&[u8]>,
    w: usize,
    h: usize,
    ch: usize,
    batch: &[(MaskLayer, Option<DecodedAlphaMap>)],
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

            for (mask, decoded) in batch {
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
                let (ar, ag, ab) = apply_local_mask_adjustments(r, g, b, &mask.adjustments, None);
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

fn apply_spatial_mask(
    raw: &mut [u8],
    base_rgb_src: Option<&[u8]>,
    w: usize,
    h: usize,
    ch: usize,
    mask: &MaskLayer,
    decoded: Option<&DecodedAlphaMap>,
) {
    let stride = w * ch;
    let inv_w = 1.0 / (w as f32);
    let inv_h = 1.0 / (h as f32);
    let aspect = (w as f32) / (h as f32).max(1.0);
    let clarity_radius = spatial_radius_px(w, h);
    let sharp_radius = sharpness_radius_px(w, h);
    let has_clarity = mask.adjustments.clarity.abs() >= 1e-6;
    let has_sharpness = mask.adjustments.sharpness > 0.0;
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

                let clarity_hp = if has_clarity {
                    let il = x.saturating_sub(clarity_radius) * ch;
                    let ir = (x + clarity_radius).min(w_max) * ch;
                    let (br, bg, bb) =
                        sample_cross_blur(&src, row, cl_row_up, cl_row_dn, i, il, ir);
                    Some((r - br, g - bg, b - bb))
                } else {
                    None
                };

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

                let (ar, ag, ab) = apply_local_mask_adjustments_split(
                    r,
                    g,
                    b,
                    &mask.adjustments,
                    clarity_hp,
                    sharpness_hp,
                );

                dst_row[i] = to_u8(mix(r, ar, alpha));
                dst_row[i + 1] = to_u8(mix(g, ag, alpha));
                dst_row[i + 2] = to_u8(mix(b, ab, alpha));
            }
        });
}

/// Applies up to `MAX_MASK_LAYERS` (8) enabled local adjustment masks sequentially in-place
/// via `rayon`, operating in post-crop normalized UV coordinates. Never renders display-only
/// overlays (such as the Ruby-Red mask preview overlay).
pub fn apply_masks_in_place(raw: &mut [u8], w: usize, h: usize, ch: usize, masks: &[MaskLayer]) {
    let total = match w.checked_mul(h).and_then(|n| n.checked_mul(ch)) {
        Some(n) if n > 0 => n,
        _ => return,
    };
    if ch < 3 || raw.len() < total || masks.is_empty() {
        return;
    }
    let buf = &mut raw[..total];

    let active: Vec<(MaskLayer, Option<DecodedAlphaMap>)> = masks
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
            (m, dec)
        })
        .collect();

    if active.is_empty() {
        return;
    }

    let needs_stable_snapshot =
        active.len() > 1 && active.iter().skip(1).any(|(m, _)| mask_reads_pixel_rgb(m));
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
            );
            idx += 1;
        } else {
            let start = idx;
            while idx < active.len() && !active[idx].0.adjustments.has_spatial_edits() {
                idx += 1;
            }
            apply_point_mask_batch(buf, base_snapshot.as_deref(), w, h, ch, &active[start..idx]);
        }
    }
}

/// Applies local adjustment masks in full `f32` precision with separate clarity (`spatial_radius_px`)
/// and sharpness (`sharpness_radius_px`) radii matching 8-bit Rust and WebGL2 shaders.
pub fn apply_masks_f32_in_place(buf: &mut [f32], w: usize, h: usize, masks: &[MaskLayer]) {
    if w == 0 || h == 0 || buf.len() < w * h * 3 || masks.is_empty() {
        return;
    }
    let active_masks: Vec<(&MaskLayer, Option<DecodedAlphaMap>)> = masks
        .iter()
        .take(MAX_MASK_LAYERS)
        .filter(|m| m.enabled && !m.adjustments.is_identity())
        .map(|m| {
            let dec = if m.mask_type == MaskType::AlphaMap {
                m.alpha_map.as_ref().and_then(DecodedAlphaMap::decode)
            } else {
                None
            };
            (m, dec)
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
            .any(|(m, _)| mask_reads_pixel_rgb(m));
    let base_snap = needs_stable_base.then(|| buf.to_vec());
    let clarity_rad = spatial_radius_px(w, h);
    let sharp_rad = sharpness_radius_px(w, h);

    for (mask, decoded) in &active_masks {
        let has_clarity = mask.adjustments.clarity.abs() >= 1e-6;
        let has_sharpness = mask.adjustments.sharpness > 0.0;
        let snap = (has_clarity || has_sharpness).then(|| buf.to_vec());
        let base_ref = base_snap.as_deref();
        buf.par_chunks_mut(stride).enumerate().for_each(|(y, row)| {
            let v = (y as f32 + 0.5) * inv_h;
            let row_off = y * stride;
            let cl_up = y.saturating_sub(clarity_rad) * stride;
            let cl_dn = (y + clarity_rad).min(h_max) * stride;
            let sh_up = y.saturating_sub(sharp_rad) * stride;
            let sh_dn = (y + sharp_rad).min(h_max) * stride;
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
                let clarity_hp = if has_clarity {
                    snap.as_deref().map(|src| {
                        let il = x.saturating_sub(clarity_rad) * 3;
                        let ir = (x + clarity_rad).min(w_max) * 3;
                        let (br, bg, bb) =
                            sample_cross_blur_f32(src, row_off, cl_up, cl_dn, i, il, ir);
                        (r0 - br, g0 - bg, b0 - bb)
                    })
                } else {
                    None
                };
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
                let (ar, ag, ab) = apply_local_mask_adjustments_split(
                    r0,
                    g0,
                    b0,
                    &mask.adjustments,
                    clarity_hp,
                    sharpness_hp,
                );
                row[i] = mix(r0, ar, alpha).clamp(0.0, 1.0);
                row[i + 1] = mix(g0, ag, alpha).clamp(0.0, 1.0);
                row[i + 2] = mix(b0, ab, alpha).clamp(0.0, 1.0);
            }
        });
    }
}
