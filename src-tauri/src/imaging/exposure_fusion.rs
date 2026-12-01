//! Pure-Rust Mertens–Kautz–Van Reeth (2007) Multi-Scale Laplacian Pyramid Exposure Fusion.
//!
//! Combines 2+ registered exposure-bracketed frames directly in image space without camera
//! response calibration or global tone mapping, returning a lossless 16-bit RGB composite
//! (`DynamicImage::ImageRgb16`).

use crate::imaging::bracket_align;
use image::{DynamicImage, ImageBuffer, Rgb};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};

const KERNEL_5: [f32; 5] = [1.0 / 16.0, 4.0 / 16.0, 6.0 / 16.0, 4.0 / 16.0, 1.0 / 16.0];
/// Small floor on contrast and saturation so smooth or neutral-gray regions still defer
/// cleanly to well-exposedness instead of tying at `WEIGHT_EPS`.
const METRIC_FLOOR: f32 = 1e-3;
const WEIGHT_EPS: f32 = 1e-12;
const MAX_PYRAMID_LEVELS: usize = 8;

fn default_align_frames() -> bool {
    true
}

fn default_max_align_shift_px() -> i32 {
    32
}

/// Configuration for [`fuse_exposure_bracket`] (Mertens et al., 2007).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct ExposureFusionConfig {
    /// Exponent controlling local Laplacian contrast preference (default `1.0`).
    pub contrast_weight: f32,
    /// Exponent controlling RGB channel saturation preference (default `1.0`).
    pub saturation_weight: f32,
    /// Exponent controlling mid-tone Gaussian well-exposedness preference (default `1.0`).
    pub well_exposedness_weight: f32,
    /// Standard deviation of the Gaussian well-exposedness curve centered at `0.5` (default `0.2`).
    pub exposure_sigma: f32,
    /// Number of pyramid levels (`0` = automatic `floor(log2(min(w, h))) - 2`, clamped to `1..=8`).
    pub pyramid_levels: usize,
    /// Enable Ward MTB (2003) exposure-invariant handheld translation alignment (default `true`).
    #[serde(default = "default_align_frames")]
    pub align_frames: bool,
    /// Maximum per-axis translation search range in pixels for Ward MTB alignment (default `32`).
    #[serde(default = "default_max_align_shift_px")]
    pub max_align_shift_px: i32,
}

impl Default for ExposureFusionConfig {
    fn default() -> Self {
        Self {
            contrast_weight: 1.0,
            saturation_weight: 1.0,
            well_exposedness_weight: 1.0,
            exposure_sigma: 0.2,
            pyramid_levels: 0,
            align_frames: default_align_frames(),
            max_align_shift_px: default_max_align_shift_px(),
        }
    }
}

struct Plane<T> {
    w: usize,
    h: usize,
    data: Vec<T>,
}

type RgbPlane = Plane<[f32; 3]>;
type ScalarPlane = Plane<f32>;

trait SampleOps: Copy + Send + Sync {
    const ZERO: Self;
    fn madd(self, weight: f32, sample: Self) -> Self;
}

impl SampleOps for f32 {
    const ZERO: Self = 0.0;
    #[inline]
    fn madd(self, weight: f32, sample: Self) -> Self {
        self + weight * sample
    }
}

impl SampleOps for [f32; 3] {
    const ZERO: Self = [0.0; 3];
    #[inline]
    fn madd(self, weight: f32, s: Self) -> Self {
        [
            self[0] + weight * s[0],
            self[1] + weight * s[1],
            self[2] + weight * s[2],
        ]
    }
}

#[inline]
fn sanitize_unit_f32(v: f32) -> f32 {
    if v.is_finite() {
        v.clamp(0.0, 1.0)
    } else {
        0.0
    }
}

#[inline]
fn sanitize_non_neg(v: f32, fallback: f32) -> f32 {
    if v.is_finite() {
        v.max(0.0)
    } else {
        fallback
    }
}

#[inline]
fn pow_weight(val: f32, power: f32) -> f32 {
    if power <= 0.0 {
        1.0
    } else if (power - 1.0).abs() < 1e-6 {
        val
    } else {
        val.powf(power)
    }
}

#[inline]
fn reflect_idx(i: isize, len: usize) -> usize {
    if len <= 1 {
        return 0;
    }
    let (mut idx, max) = (i, (len - 1) as isize);
    while idx < 0 || idx > max {
        if idx < 0 {
            idx = -idx;
        }
        if idx > max {
            idx = 2 * max - idx;
        }
    }
    idx as usize
}

#[inline]
fn blend2_rgb(a: [f32; 3], b: [f32; 3]) -> [f32; 3] {
    [
        0.5 * (a[0] + b[0]),
        0.5 * (a[1] + b[1]),
        0.5 * (a[2] + b[2]),
    ]
}

#[inline]
fn blend3_rgb(a: [f32; 3], b: [f32; 3], c: [f32; 3]) -> [f32; 3] {
    [
        0.125 * a[0] + 0.75 * b[0] + 0.125 * c[0],
        0.125 * a[1] + 0.75 * b[1] + 0.125 * c[1],
        0.125 * a[2] + 0.75 * b[2] + 0.125 * c[2],
    ]
}

fn resolve_pyramid_levels(w: usize, h: usize, requested: usize) -> usize {
    let min_dim = w.min(h).max(1);
    let floor_log2 = (usize::BITS - 1 - min_dim.leading_zeros()) as usize;
    if requested == 0 {
        floor_log2.saturating_sub(2).clamp(1, MAX_PYRAMID_LEVELS)
    } else {
        requested.clamp(1, MAX_PYRAMID_LEVELS)
    }
}

fn to_rgb_data(img: &DynamicImage) -> Vec<[f32; 3]> {
    const INV_255: f32 = 1.0 / 255.0;
    const INV_65535: f32 = 1.0 / 65535.0;
    let map_u8 = |raw: &[u8], s: usize| -> Vec<[f32; 3]> {
        raw.par_chunks_exact(s)
            .map(|c| {
                [
                    c[0] as f32 * INV_255,
                    c[1] as f32 * INV_255,
                    c[2] as f32 * INV_255,
                ]
            })
            .collect()
    };
    let map_u16 = |raw: &[u16], s: usize| -> Vec<[f32; 3]> {
        raw.par_chunks_exact(s)
            .map(|c| {
                [
                    c[0] as f32 * INV_65535,
                    c[1] as f32 * INV_65535,
                    c[2] as f32 * INV_65535,
                ]
            })
            .collect()
    };
    let map_f32 = |raw: &[f32], s: usize| -> Vec<[f32; 3]> {
        raw.par_chunks_exact(s)
            .map(|c| {
                [
                    sanitize_unit_f32(c[0]),
                    sanitize_unit_f32(c[1]),
                    sanitize_unit_f32(c[2]),
                ]
            })
            .collect()
    };
    match img {
        DynamicImage::ImageRgb8(buf) => map_u8(buf.as_raw(), 3),
        DynamicImage::ImageRgba8(buf) => map_u8(buf.as_raw(), 4),
        DynamicImage::ImageRgb16(buf) => map_u16(buf.as_raw(), 3),
        DynamicImage::ImageRgba16(buf) => map_u16(buf.as_raw(), 4),
        DynamicImage::ImageRgb32F(buf) => map_f32(buf.as_raw(), 3),
        DynamicImage::ImageRgba32F(buf) => map_f32(buf.as_raw(), 4),
        other => map_u16(other.to_rgb16().as_raw(), 3),
    }
}

fn compute_weight_map(
    plane: &RgbPlane,
    wc: f32,
    ws: f32,
    we: f32,
    inv_2sigma2: f32,
) -> ScalarPlane {
    let (w, h) = (plane.w, plane.h);
    let luma: Vec<f32> = plane
        .data
        .par_iter()
        .map(|&[r, g, b]| 0.2126 * r + 0.7152 * g + 0.0722 * b)
        .collect();

    let mut weights = vec![0.0f32; w * h];
    weights
        .par_chunks_mut(w)
        .enumerate()
        .for_each(|(y, out_row)| {
            let (ym, y0, yp) = (y.saturating_sub(1) * w, y * w, (y + 1).min(h - 1) * w);
            for (x, out) in out_row.iter_mut().enumerate() {
                let (xm, xp) = (x.saturating_sub(1), (x + 1).min(w - 1));
                let lap = (luma[ym + x] + luma[yp + x] + luma[y0 + xm] + luma[y0 + xp]
                    - 4.0 * luma[y0 + x])
                    .abs();

                let [r, g, b] = plane.data[y0 + x];
                let mean = (r + g + b) * (1.0 / 3.0);
                let (dr, dg, db) = (r - mean, g - mean, b - mean);
                let sat = ((dr * dr + dg * dg + db * db) * (1.0 / 3.0)).sqrt();

                let (er, eg, eb) = (r - 0.5, g - 0.5, b - 0.5);
                let exp_w = (-(er * er + eg * eg + eb * eb) * inv_2sigma2).exp();

                *out = pow_weight(lap + METRIC_FLOOR, wc)
                    * pow_weight(sat + METRIC_FLOOR, ws)
                    * pow_weight(exp_w, we)
                    + WEIGHT_EPS;
            }
        });
    Plane {
        w,
        h,
        data: weights,
    }
}

fn normalize_weights(weights: &mut [ScalarPlane]) {
    let inv_k = 1.0 / (weights.len() as f32);
    let mut sums = weights[0].data.clone();
    for plane in &weights[1..] {
        for (sum, &val) in sums.iter_mut().zip(plane.data.iter()) {
            *sum += val;
        }
    }
    weights.par_iter_mut().for_each(|plane| {
        for (val, &sum) in plane.data.iter_mut().zip(sums.iter()) {
            *val = if sum > 0.0 { *val / sum } else { inv_k };
        }
    });
}

fn pyr_down<T: SampleOps>(src: &Plane<T>) -> Plane<T> {
    let (dw, dh) = (src.w.div_ceil(2), src.h.div_ceil(2));
    let mut tmp = vec![T::ZERO; dw * src.h];
    tmp.par_chunks_mut(dw).enumerate().for_each(|(y, tmp_row)| {
        let src_row = &src.data[y * src.w..(y + 1) * src.w];
        for (x, out) in tmp_row.iter_mut().enumerate() {
            let cx = (x * 2) as isize;
            let mut acc = T::ZERO;
            for (t, &k) in KERNEL_5.iter().enumerate() {
                acc = acc.madd(k, src_row[reflect_idx(cx + t as isize - 2, src.w)]);
            }
            *out = acc;
        }
    });

    let mut dst = vec![T::ZERO; dw * dh];
    dst.par_chunks_mut(dw).enumerate().for_each(|(y, dst_row)| {
        let cy = (y * 2) as isize;
        let rows = [0isize, 1, 2, 3, 4].map(|t| reflect_idx(cy + t - 2, src.h) * dw);
        for (x, out) in dst_row.iter_mut().enumerate() {
            let mut acc = T::ZERO;
            for (t, &k) in KERNEL_5.iter().enumerate() {
                acc = acc.madd(k, tmp[rows[t] + x]);
            }
            *out = acc;
        }
    });
    Plane {
        w: dw,
        h: dh,
        data: dst,
    }
}

fn pyr_up_rgb(src: &RgbPlane, dst_w: usize, dst_h: usize) -> RgbPlane {
    let mut tmp = vec![[0.0f32; 3]; dst_w * src.h];
    tmp.par_chunks_mut(dst_w)
        .enumerate()
        .for_each(|(y, tmp_row)| {
            let src_row = &src.data[y * src.w..(y + 1) * src.w];
            for (x, out) in tmp_row.iter_mut().enumerate() {
                let i = (x / 2) as isize;
                *out = if x % 2 == 0 {
                    blend3_rgb(
                        src_row[reflect_idx(i - 1, src.w)],
                        src_row[reflect_idx(i, src.w)],
                        src_row[reflect_idx(i + 1, src.w)],
                    )
                } else {
                    blend2_rgb(
                        src_row[reflect_idx(i, src.w)],
                        src_row[reflect_idx(i + 1, src.w)],
                    )
                };
            }
        });

    let mut dst = vec![[0.0f32; 3]; dst_w * dst_h];
    dst.par_chunks_mut(dst_w)
        .enumerate()
        .for_each(|(y, dst_row)| {
            let j = (y / 2) as isize;
            if y % 2 == 0 {
                let r0 = reflect_idx(j - 1, src.h) * dst_w;
                let r1 = reflect_idx(j, src.h) * dst_w;
                let r2 = reflect_idx(j + 1, src.h) * dst_w;
                for (x, out) in dst_row.iter_mut().enumerate() {
                    *out = blend3_rgb(tmp[r0 + x], tmp[r1 + x], tmp[r2 + x]);
                }
            } else {
                let r0 = reflect_idx(j, src.h) * dst_w;
                let r1 = reflect_idx(j + 1, src.h) * dst_w;
                for (x, out) in dst_row.iter_mut().enumerate() {
                    *out = blend2_rgb(tmp[r0 + x], tmp[r1 + x]);
                }
            }
        });
    Plane {
        w: dst_w,
        h: dst_h,
        data: dst,
    }
}

/// Fuses 2 or more exposure-bracketed frames of matching dimensions into a lossless 16-bit RGB
/// HDR composite (`DynamicImage::ImageRgb16`) using Mertens–Kautz–Van Reeth multi-scale
/// Laplacian pyramid blending.
pub fn fuse_exposure_bracket(
    frames: &[&DynamicImage],
    config: ExposureFusionConfig,
) -> Result<DynamicImage, String> {
    if frames.len() < 2 {
        return Err(format!(
            "Exposure fusion requires at least 2 frames, got {}",
            frames.len()
        ));
    }

    let (width, height) = (frames[0].width(), frames[0].height());
    if width == 0 || height == 0 {
        return Err("Exposure fusion frames must have non-zero dimensions".to_string());
    }
    for (idx, frame) in frames.iter().enumerate().skip(1) {
        if frame.width() != width || frame.height() != height {
            return Err(format!(
                "Frame {} dimensions ({}x{}) do not match frame 0 ({}x{})",
                idx,
                frame.width(),
                frame.height(),
                width,
                height
            ));
        }
    }

    let wc = sanitize_non_neg(config.contrast_weight, 1.0);
    let ws = sanitize_non_neg(config.saturation_weight, 1.0);
    let we = sanitize_non_neg(config.well_exposedness_weight, 1.0);
    let sigma = if config.exposure_sigma.is_finite() && config.exposure_sigma > 1e-4 {
        config.exposure_sigma
    } else {
        0.2
    };
    let inv_2sigma2 = 0.5 / (sigma * sigma);

    let (w_usize, h_usize) = (width as usize, height as usize);
    let raw_planes: Vec<Vec<[f32; 3]>> = frames.iter().copied().map(to_rgb_data).collect();
    let aligned_planes = if config.align_frames && w_usize >= 32 && h_usize >= 32 {
        bracket_align::align_bracket_planes(
            &raw_planes,
            w_usize,
            h_usize,
            config.max_align_shift_px,
        )
        .0
    } else {
        raw_planes
    };
    let planes: Vec<RgbPlane> = aligned_planes
        .into_iter()
        .map(|data| Plane {
            w: w_usize,
            h: h_usize,
            data,
        })
        .collect();
    let mut weights: Vec<ScalarPlane> = planes
        .iter()
        .map(|plane| compute_weight_map(plane, wc, ws, we, inv_2sigma2))
        .collect();
    normalize_weights(&mut weights);

    let levels = resolve_pyramid_levels(w_usize, h_usize, config.pyramid_levels);
    let mut fused_pyr: Vec<RgbPlane> = Vec::with_capacity(levels);
    let (mut lw, mut lh) = (w_usize, h_usize);
    for _ in 0..levels {
        fused_pyr.push(Plane {
            w: lw,
            h: lh,
            data: vec![[0.0; 3]; lw * lh],
        });
        lw = lw.div_ceil(2);
        lh = lh.div_ceil(2);
    }

    for (mut img_cur, mut w_cur) in planes.into_iter().zip(weights) {
        for fused_band in fused_pyr.iter_mut().take(levels - 1) {
            let img_next = pyr_down(&img_cur);
            let w_next = pyr_down(&w_cur);
            let img_up = pyr_up_rgb(&img_next, img_cur.w, img_cur.h);
            fused_band
                .data
                .par_iter_mut()
                .enumerate()
                .for_each(|(i, acc)| {
                    let (w, c, u) = (w_cur.data[i], img_cur.data[i], img_up.data[i]);
                    acc[0] += w * (c[0] - u[0]);
                    acc[1] += w * (c[1] - u[1]);
                    acc[2] += w * (c[2] - u[2]);
                });
            img_cur = img_next;
            w_cur = w_next;
        }
        if let Some(base_band) = fused_pyr.last_mut() {
            base_band
                .data
                .par_iter_mut()
                .enumerate()
                .for_each(|(i, acc)| {
                    let (w, c) = (w_cur.data[i], img_cur.data[i]);
                    acc[0] += w * c[0];
                    acc[1] += w * c[1];
                    acc[2] += w * c[2];
                });
        }
    }

    let mut cur = fused_pyr
        .pop()
        .ok_or_else(|| "Exposure fusion pyramid is empty".to_string())?;
    while let Some(band) = fused_pyr.pop() {
        let mut up = pyr_up_rgb(&cur, band.w, band.h);
        up.data
            .par_iter_mut()
            .zip(band.data.par_iter())
            .for_each(|(u, b)| {
                u[0] += b[0];
                u[1] += b[1];
                u[2] += b[2];
            });
        cur = up;
    }

    let mut raw16 = vec![0u16; cur.data.len() * 3];
    raw16
        .par_chunks_exact_mut(3)
        .zip(cur.data.par_iter())
        .for_each(|(dst, &[r, g, b])| {
            dst[0] = (r.clamp(0.0, 1.0) * 65535.0).round() as u16;
            dst[1] = (g.clamp(0.0, 1.0) * 65535.0).round() as u16;
            dst[2] = (b.clamp(0.0, 1.0) * 65535.0).round() as u16;
        });

    let img16 = ImageBuffer::<Rgb<u16>, Vec<u16>>::from_raw(width, height, raw16)
        .ok_or_else(|| "Failed to construct 16-bit RGB exposure-fused image".to_string())?;
    Ok(DynamicImage::ImageRgb16(img16))
}
