use rayon::prelude::*;

const INV_9: f32 = 1.0 / 9.0;

/// Resolution-normalized Dark Channel Prior (DCP) spatial stencil radius (`ARCH-050`):
/// `rad = clamp(round(0.004 * max(w, h)), 2, 10)`.
#[inline]
pub fn dcp_dehaze_radius_px(width: usize, height: usize) -> usize {
    ((0.004 * width.max(height) as f32).round() as usize).clamp(2, 10)
}

/// Closed-form Spatial Dark Channel Prior Atmospheric Dehaze (`dehaze > 0`) and
/// Soft Atmospheric Mist (`dehaze < 0`) per-pixel recovery (`ARCH-050`, `process_version >= 2`).
#[inline]
pub fn apply_dcp_dehaze_px(r: f32, g: f32, b: f32, j_dark: f32, dehaze: f32) -> (f32, f32, f32) {
    let dh = dehaze / 100.0;
    if dh > 0.0 {
        let a = 0.96_f32;
        let omega = 0.78_f32;
        let t = (1.0 - omega * dh * (j_dark / a)).clamp(0.22, 1.0);
        let rr = ((r - a) / t + a).clamp(0.0, 1.0);
        let rg = ((g - a) / t + a).clamp(0.0, 1.0);
        let rb = ((b - a) / t + a).clamp(0.0, 1.0);
        let lum = 0.2126 * rr + 0.7152 * rg + 0.0722 * rb;
        let sat = 1.0 + dh * 0.16;
        (
            (lum + (rr - lum) * sat).clamp(0.0, 1.0),
            (lum + (rg - lum) * sat).clamp(0.0, 1.0),
            (lum + (rb - lum) * sat).clamp(0.0, 1.0),
        )
    } else if dh < 0.0 {
        let mist = (-dh * 0.65 * (0.45 + 0.55 * (1.0 - j_dark))).clamp(0.0, 0.72);
        (
            (r + (0.94 - r) * mist).clamp(0.0, 1.0),
            (g + (0.94 - g) * mist).clamp(0.0, 1.0),
            (b + (0.94 - b) * mist).clamp(0.0, 1.0),
        )
    } else {
        (r, g, b)
    }
}

#[inline]
fn soft_dark_channel_9(taps: [f32; 9]) -> f32 {
    let mut min_m = taps[0];
    let mut sum_m = taps[0];
    for &m in &taps[1..] {
        min_m = min_m.min(m);
        sum_m += m;
    }
    let mean_m = sum_m * INV_9;
    min_m + (mean_m - min_m) * 0.35
}

use crate::imaging::color_math::PixelSample;

#[inline]
fn tap_min<T: PixelSample>(src: &[T], off: usize) -> f32 {
    src[off]
        .to_unit()
        .min(src[off + 1].to_unit())
        .min(src[off + 2].to_unit())
}

fn apply_dcp_dehaze_generic<T: PixelSample>(
    buf: &mut Vec<T>,
    w: usize,
    h: usize,
    ch: usize,
    dehaze: f32,
) {
    if w == 0 || h == 0 || ch < 3 || dehaze == 0.0 || buf.len() < w * h * ch {
        return;
    }
    let stride = w * ch;
    let rad = dcp_dehaze_radius_px(w, h);
    let (w_max, h_max) = (w - 1, h - 1);
    let src: &[T] = buf;
    let mut dst = vec![T::default(); buf.len()];

    dst.par_chunks_mut(stride)
        .enumerate()
        .for_each(|(y, dst_row)| {
            let row = y * stride;
            let row_up = y.saturating_sub(rad) * stride;
            let row_dn = (y + rad).min(h_max) * stride;
            for x in 0..w {
                let i = x * ch;
                let il = x.saturating_sub(rad) * ch;
                let ir = (x + rad).min(w_max) * ch;
                let j_dark = soft_dark_channel_9([
                    tap_min(src, row + i),
                    tap_min(src, row + il),
                    tap_min(src, row + ir),
                    tap_min(src, row_up + i),
                    tap_min(src, row_dn + i),
                    tap_min(src, row_up + il),
                    tap_min(src, row_up + ir),
                    tap_min(src, row_dn + il),
                    tap_min(src, row_dn + ir),
                ]);
                let (r, g, b) = apply_dcp_dehaze_px(
                    src[row + i].to_unit(),
                    src[row + i + 1].to_unit(),
                    src[row + i + 2].to_unit(),
                    j_dark,
                    dehaze,
                );
                dst_row[i] = T::from_unit(r);
                dst_row[i + 1] = T::from_unit(g);
                dst_row[i + 2] = T::from_unit(b);
                if ch == 4 {
                    dst_row[i + 3] = src[row + i + 3];
                }
            }
        });

    *buf = dst;
}

/// Applies 9-tap Spatial Dark Channel Prior Atmospheric Dehaze in-place on an interleaved
/// 8-bit RGB/RGBA buffer (`ch == 3` or `ch == 4`), preserving alpha unchanged.
pub fn apply_dcp_dehaze_u8(raw: &mut Vec<u8>, w: usize, h: usize, ch: usize, dehaze: f32) {
    apply_dcp_dehaze_generic(raw, w, h, ch, dehaze);
}

/// Applies 9-tap Spatial Dark Channel Prior Atmospheric Dehaze in-place on a packed
/// normalized RGB `f32` buffer (`ch == 3`, 16-bit HDR pipeline).
pub fn apply_dcp_dehaze_f32(buf: &mut Vec<f32>, w: usize, h: usize, dehaze: f32) {
    apply_dcp_dehaze_generic(buf, w, h, 3, dehaze);
}
