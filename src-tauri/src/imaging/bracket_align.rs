//! Pure-Rust Ward (2003) Median Threshold Bitmap (MTB) exposure-invariant bracket alignment.
//!
//! Aligns handheld multi-exposure brackets (e.g. `-2 EV / 0 EV / +2 EV`) via coarse-to-fine
//! translation search over binary median-threshold bitmaps with a near-median noise exclusion
//! mask, then applies edge-clamped integer shifts so merged HDR outputs have zero black borders.

use image::DynamicImage;
use rayon::prelude::*;

/// Default exclusion half-band around the median luma (`|Y - median| <= 4` ignored as noise).
pub const DEFAULT_MTB_TOLERANCE: u8 = 4;
const MIN_PYRAMID_DIM: usize = 12;
const TIE_EPS: f64 = 1e-12;

struct MtbLevel {
    w: usize,
    h: usize,
    mtb: Vec<u8>,
    excl: Vec<u8>,
}

#[inline]
fn rgb_u8_to_luma(r: u8, g: u8, b: u8) -> u8 {
    ((54 * u32::from(r) + 183 * u32::from(g) + 19 * u32::from(b)) >> 8) as u8
}

#[inline]
fn unit_f32_to_u8(v: f32) -> u8 {
    if v.is_finite() {
        (v.clamp(0.0, 1.0) * 255.0).round() as u8
    } else {
        0
    }
}

#[inline]
fn rgb_f32_to_luma(rgb: [f32; 3]) -> u8 {
    rgb_u8_to_luma(
        unit_f32_to_u8(rgb[0]),
        unit_f32_to_u8(rgb[1]),
        unit_f32_to_u8(rgb[2]),
    )
}

fn plane_f32_to_luma_u8(plane: &[[f32; 3]]) -> Vec<u8> {
    if plane.len() >= 65_536 {
        plane.par_iter().map(|&rgb| rgb_f32_to_luma(rgb)).collect()
    } else {
        plane.iter().map(|&rgb| rgb_f32_to_luma(rgb)).collect()
    }
}

fn dynamic_image_to_luma_u8(img: &DynamicImage) -> Vec<u8> {
    let map_u8 = |raw: &[u8], s: usize| -> Vec<u8> {
        raw.chunks_exact(s)
            .map(|c| rgb_u8_to_luma(c[0], c[1], c[2]))
            .collect()
    };
    let map_u16 = |raw: &[u16], s: usize| -> Vec<u8> {
        raw.chunks_exact(s)
            .map(|c| rgb_u8_to_luma((c[0] >> 8) as u8, (c[1] >> 8) as u8, (c[2] >> 8) as u8))
            .collect()
    };
    let map_f32 = |raw: &[f32], s: usize| -> Vec<u8> {
        raw.chunks_exact(s)
            .map(|c| rgb_f32_to_luma([c[0], c[1], c[2]]))
            .collect()
    };
    match img {
        DynamicImage::ImageRgb8(b) => map_u8(b.as_raw(), 3),
        DynamicImage::ImageRgba8(b) => map_u8(b.as_raw(), 4),
        DynamicImage::ImageRgb16(b) => map_u16(b.as_raw(), 3),
        DynamicImage::ImageRgba16(b) => map_u16(b.as_raw(), 4),
        DynamicImage::ImageRgb32F(b) => map_f32(b.as_raw(), 3),
        DynamicImage::ImageRgba32F(b) => map_f32(b.as_raw(), 4),
        DynamicImage::ImageLuma8(b) => b.as_raw().to_vec(),
        DynamicImage::ImageLuma16(b) => b.as_raw().iter().map(|&v| (v >> 8) as u8).collect(),
        other => map_u8(other.to_rgb8().as_raw(), 3),
    }
}

/// Exact `O(N)` 256-bin histogram median (averaging the two middle order statistics for even `N`).
fn histogram_median(luma: &[u8]) -> u8 {
    if luma.is_empty() {
        return 0;
    }
    let mut hist = [0usize; 256];
    for &y in luma {
        hist[usize::from(y)] += 1;
    }
    let (low_target, high_target) = ((luma.len() - 1) / 2, luma.len() / 2);
    let (mut acc, mut low, mut high, mut found_low) = (0usize, 0u16, 0u16, false);
    for (bin, &count) in hist.iter().enumerate() {
        acc += count;
        if !found_low && acc > low_target {
            low = bin as u16;
            found_low = true;
        }
        if acc > high_target {
            high = bin as u16;
            break;
        }
    }
    ((low + high) / 2) as u8
}

/// Computes Ward's (2003) Median Threshold Bitmap (`mtb`) and near-median exclusion mask (`excl`)
/// from an 8-bit grayscale luma buffer using an exact `O(N)` 256-bin histogram median.
///
/// - `mtb[i] = u8::from(luma[i] > median)`
/// - `excl[i] = u8::from(luma[i].abs_diff(median) > tolerance)`
pub fn compute_mtb_and_exclusion(luma: &[u8], tolerance: u8) -> (Vec<u8>, Vec<u8>) {
    let median = histogram_median(luma);
    let mut mtb = Vec::with_capacity(luma.len());
    let mut excl = Vec::with_capacity(luma.len());
    for &y in luma {
        mtb.push(u8::from(y > median));
        excl.push(u8::from(y.abs_diff(median) > tolerance));
    }
    (mtb, excl)
}

fn downsample_luma_2x(src: &[u8], w: usize, h: usize) -> (usize, usize, Vec<u8>) {
    let (dw, dh) = (w / 2, h / 2);
    let mut data = vec![0u8; dw * dh];
    for (y, out_row) in data.chunks_exact_mut(dw).enumerate() {
        let (r0, r1) = ((2 * y) * w, (2 * y + 1) * w);
        for (x, out) in out_row.iter_mut().enumerate() {
            let x0 = 2 * x;
            let sum = u16::from(src[r0 + x0])
                + u16::from(src[r0 + x0 + 1])
                + u16::from(src[r1 + x0])
                + u16::from(src[r1 + x0 + 1]);
            *out = ((sum + 2) >> 2) as u8;
        }
    }
    (dw, dh, data)
}

fn build_coarse_pyramid(
    base: &[u8],
    w: usize,
    h: usize,
    max_bits: usize,
) -> Vec<(usize, usize, Vec<u8>)> {
    let mut levels: Vec<(usize, usize, Vec<u8>)> = Vec::with_capacity(max_bits);
    for _ in 0..max_bits {
        let (pw, ph, src) = levels
            .last()
            .map_or((w, h, base), |l| (l.0, l.1, l.2.as_slice()));
        if pw / 2 < MIN_PYRAMID_DIM || ph / 2 < MIN_PYRAMID_DIM {
            break;
        }
        levels.push(downsample_luma_2x(src, pw, ph));
    }
    levels
}

fn compute_max_bits(max_shift_px: i32) -> usize {
    if max_shift_px <= 1 {
        0
    } else {
        (1..=10)
            .find(|&b| (1i32 << b) >= max_shift_px)
            .unwrap_or(10)
    }
}

/// Evaluates normalized MTB XOR error when shifting `target` by `(dx, dy)` onto `reference`.
///
/// Compares `reference(x, y)` against `target(x - dx, y - dy)` over the in-bounds overlap where
/// both exclusion masks are `1`, returning `diff_count / valid_count`.
fn mtb_shift_error(reference: &MtbLevel, target: &MtbLevel, dx: i32, dy: i32) -> Option<f64> {
    let (w, h) = (reference.w, reference.h);
    let (w_i32, h_i32) = (w as i32, h as i32);
    let x_start = dx.max(0) as usize;
    let x_end = (w_i32 + dx).clamp(0, w_i32) as usize;
    let y_start = dy.max(0) as usize;
    let y_end = (h_i32 + dy).clamp(0, h_i32) as usize;
    if x_start >= x_end || y_start >= y_end {
        return None;
    }
    let span = x_end - x_start;
    let tgt_x_start = (x_start as i32 - dx) as usize;

    let row_err = |y: usize| -> (u64, u64) {
        let r0 = y * w + x_start;
        let t0 = ((y as i32 - dy) as usize) * w + tgt_x_start;
        let (rm, re) = (
            &reference.mtb[r0..r0 + span],
            &reference.excl[r0..r0 + span],
        );
        let (tm, te) = (&target.mtb[t0..t0 + span], &target.excl[t0..t0 + span]);
        let (mut diff, mut valid) = (0u64, 0u64);
        for ((&rm_v, &re_v), (&tm_v, &te_v)) in rm.iter().zip(re).zip(tm.iter().zip(te)) {
            let mask = re_v & te_v;
            valid += u64::from(mask);
            diff += u64::from((rm_v ^ tm_v) & mask);
        }
        (diff, valid)
    };

    let (diff_count, valid_count) = if (y_end - y_start) * span >= 65_536 {
        (y_start..y_end)
            .into_par_iter()
            .map(row_err)
            .reduce(|| (0, 0), |a, b| (a.0 + b.0, a.1 + b.1))
    } else {
        (y_start..y_end)
            .map(row_err)
            .fold((0, 0), |a, b| (a.0 + b.0, a.1 + b.1))
    };
    (valid_count > 0).then(|| diff_count as f64 / valid_count as f64)
}

fn estimate_mtb_shift_luma(
    ref_luma: &[u8],
    tgt_luma: &[u8],
    width: usize,
    height: usize,
    max_shift_px: i32,
) -> (i32, i32) {
    let expected = width.saturating_mul(height);
    if width < 8 || height < 8 || max_shift_px <= 0 {
        return (0, 0);
    }
    if ref_luma.len() != expected || tgt_luma.len() != expected {
        return (0, 0);
    }
    let effective_max = max_shift_px.min((width.min(height) as i32) / 3);
    if effective_max <= 0 {
        return (0, 0);
    }

    let max_bits = compute_max_bits(effective_max);
    let ref_coarse = build_coarse_pyramid(ref_luma, width, height, max_bits);
    let tgt_coarse = build_coarse_pyramid(tgt_luma, width, height, max_bits);
    let coarsest = ref_coarse.len();
    let (mut shift_x, mut shift_y) = (0i32, 0i32);

    for level in (0..=coarsest).rev() {
        let (lw, lh, rdata, tdata) = if level == 0 {
            (width, height, ref_luma, tgt_luma)
        } else {
            let (r, t) = (&ref_coarse[level - 1], &tgt_coarse[level - 1]);
            (r.0, r.1, r.2.as_slice(), t.2.as_slice())
        };
        let (ref_mtb, ref_excl) = compute_mtb_and_exclusion(rdata, DEFAULT_MTB_TOLERANCE);
        let (tgt_mtb, tgt_excl) = compute_mtb_and_exclusion(tdata, DEFAULT_MTB_TOLERANCE);
        let ref_lvl = MtbLevel {
            w: lw,
            h: lh,
            mtb: ref_mtb,
            excl: ref_excl,
        };
        let tgt_lvl = MtbLevel {
            w: lw,
            h: lh,
            mtb: tgt_mtb,
            excl: tgt_excl,
        };

        let (base_x, base_y, radius, level_max) = if level == coarsest {
            let max_r = ((lw.min(lh) as i32) / 3).max(1);
            let r = (effective_max / (1i32 << coarsest)).clamp(1, max_r);
            (0, 0, r, r)
        } else {
            (
                shift_x * 2,
                shift_y * 2,
                1,
                (effective_max + (1i32 << level) - 1) >> level,
            )
        };

        let mut best_dx = base_x.clamp(-level_max, level_max);
        let mut best_dy = base_y.clamp(-level_max, level_max);
        let (mut best_err, mut best_dist2) = (f64::INFINITY, i32::MAX);

        for oy in -radius..=radius {
            let cand_dy = base_y + oy;
            if cand_dy.abs() > level_max {
                continue;
            }
            for ox in -radius..=radius {
                let cand_dx = base_x + ox;
                if cand_dx.abs() > level_max {
                    continue;
                }
                if let Some(err) = mtb_shift_error(&ref_lvl, &tgt_lvl, cand_dx, cand_dy) {
                    let dist2 = cand_dx * cand_dx + cand_dy * cand_dy;
                    if err + TIE_EPS < best_err
                        || ((err - best_err).abs() <= TIE_EPS && dist2 < best_dist2)
                    {
                        best_err = err;
                        best_dx = cand_dx;
                        best_dy = cand_dy;
                        best_dist2 = dist2;
                    }
                }
            }
        }

        if level == 0 && (best_dx != 0 || best_dy != 0) {
            if let Some(zero_err) = mtb_shift_error(&ref_lvl, &tgt_lvl, 0, 0) {
                if zero_err <= best_err + TIE_EPS {
                    return (0, 0);
                }
            }
        }
        shift_x = best_dx;
        shift_y = best_dy;
    }

    (shift_x, shift_y)
}

/// Estimates the integer `(dx, dy)` translation to shift `target` so it aligns onto `reference`
/// using Ward's (2003) coarse-to-fine Median Threshold Bitmap algorithm.
///
/// Positive `dx` shifts `target` right and positive `dy` shifts `target` down (sampling
/// `target(x - dx, y - dy)` to match `reference(x, y)`). Returns `(0, 0)` on dimension mismatch.
pub fn estimate_mtb_shift(
    reference: &DynamicImage,
    target: &DynamicImage,
    max_shift_px: i32,
) -> (i32, i32) {
    if reference.width() != target.width() || reference.height() != target.height() {
        return (0, 0);
    }
    let (w, h) = (reference.width() as usize, reference.height() as usize);
    let ref_luma = dynamic_image_to_luma_u8(reference);
    let tgt_luma = dynamic_image_to_luma_u8(target);
    estimate_mtb_shift_luma(&ref_luma, &tgt_luma, w, h, max_shift_px)
}

/// Translates an interleaved `[f32; 3]` RGB plane by `(dx, dy)` pixels using edge-clamped
/// coordinates so zero black border artifacts appear on the aligned output.
pub fn shift_rgb_plane_clamped(
    plane: &[[f32; 3]],
    width: usize,
    height: usize,
    dx: i32,
    dy: i32,
) -> Vec<[f32; 3]> {
    if width == 0 || height == 0 || (dx == 0 && dy == 0) {
        return plane.to_vec();
    }
    if plane.len() != width.saturating_mul(height) {
        return plane.to_vec();
    }
    let (max_x, max_y) = ((width - 1) as i32, (height - 1) as i32);
    let mut out = vec![[0.0f32; 3]; width * height];
    out.par_chunks_mut(width).enumerate().for_each(|(y, row)| {
        let sy = (y as i32 - dy).clamp(0, max_y) as usize;
        let src_row = &plane[sy * width..(sy + 1) * width];
        for (x, dst) in row.iter_mut().enumerate() {
            let sx = (x as i32 - dx).clamp(0, max_x) as usize;
            *dst = src_row[sx];
        }
    });
    out
}

pub type RgbF32Plane = Vec<[f32; 3]>;
pub type AlignedBracketPlanes = (Vec<RgbF32Plane>, Vec<(i32, i32)>);

/// Selects the middle-median-brightness frame as the reference anchor, estimates Ward MTB
/// `(dx, dy)` translations for all other frames, and returns `(aligned_planes, shifts)`.
pub fn align_bracket_planes(
    planes: &[RgbF32Plane],
    width: usize,
    height: usize,
    max_shift_px: i32,
) -> AlignedBracketPlanes {
    if planes.len() <= 1 || width == 0 || height == 0 || max_shift_px <= 0 {
        return (planes.to_vec(), vec![(0, 0); planes.len()]);
    }
    let lumas: Vec<Vec<u8>> = planes.iter().map(|p| plane_f32_to_luma_u8(p)).collect();
    let medians: Vec<u8> = lumas.iter().map(|l| histogram_median(l)).collect();
    let ref_idx = if planes.len() == 2 {
        usize::from(medians[1].abs_diff(128) < medians[0].abs_diff(128))
    } else {
        let mut order: Vec<usize> = (0..planes.len()).collect();
        order.sort_by_key(|&i| (medians[i], i));
        order[order.len() / 2]
    };

    let ref_luma = &lumas[ref_idx];
    let results: Vec<(RgbF32Plane, (i32, i32))> = planes
        .par_iter()
        .enumerate()
        .map(|(i, plane)| {
            if i == ref_idx {
                return (plane.clone(), (0, 0));
            }
            let (dx, dy) =
                estimate_mtb_shift_luma(ref_luma, &lumas[i], width, height, max_shift_px);
            (
                shift_rgb_plane_clamped(plane, width, height, dx, dy),
                (dx, dy),
            )
        })
        .collect();
    results.into_iter().unzip()
}
