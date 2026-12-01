use rayon::prelude::*;

const INV_255: f32 = 1.0 / 255.0;
const INV_9: f32 = 1.0 / 9.0;

#[inline]
fn to_u8(v: f32) -> u8 {
    (v.clamp(0.0, 1.0) * 255.0).round() as u8
}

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

#[inline]
fn tap_min_u8(src: &[u8], off: usize) -> f32 {
    src[off].min(src[off + 1]).min(src[off + 2]) as f32 * INV_255
}

#[inline]
fn tap_min_f32(src: &[f32], off: usize) -> f32 {
    src[off].min(src[off + 1]).min(src[off + 2])
}

/// Applies 9-tap Spatial Dark Channel Prior Atmospheric Dehaze in-place on an interleaved
/// 8-bit RGB/RGBA buffer (`ch == 3` or `ch == 4`), preserving alpha unchanged.
pub fn apply_dcp_dehaze_u8(raw: &mut Vec<u8>, w: usize, h: usize, ch: usize, dehaze: f32) {
    if w == 0 || h == 0 || ch < 3 || dehaze == 0.0 || raw.len() < w * h * ch {
        return;
    }
    let stride = w * ch;
    let rad = dcp_dehaze_radius_px(w, h);
    let (w_max, h_max) = (w - 1, h - 1);
    let src: &[u8] = raw;
    let mut dst = vec![0u8; raw.len()];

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
                    tap_min_u8(src, row + i),
                    tap_min_u8(src, row + il),
                    tap_min_u8(src, row + ir),
                    tap_min_u8(src, row_up + i),
                    tap_min_u8(src, row_dn + i),
                    tap_min_u8(src, row_up + il),
                    tap_min_u8(src, row_up + ir),
                    tap_min_u8(src, row_dn + il),
                    tap_min_u8(src, row_dn + ir),
                ]);
                let (r, g, b) = apply_dcp_dehaze_px(
                    src[row + i] as f32 * INV_255,
                    src[row + i + 1] as f32 * INV_255,
                    src[row + i + 2] as f32 * INV_255,
                    j_dark,
                    dehaze,
                );
                dst_row[i] = to_u8(r);
                dst_row[i + 1] = to_u8(g);
                dst_row[i + 2] = to_u8(b);
                if ch == 4 {
                    dst_row[i + 3] = src[row + i + 3];
                }
            }
        });

    *raw = dst;
}

/// Applies 9-tap Spatial Dark Channel Prior Atmospheric Dehaze in-place on a packed
/// normalized RGB `f32` buffer (`ch == 3`, 16-bit HDR pipeline).
pub fn apply_dcp_dehaze_f32(buf: &mut Vec<f32>, w: usize, h: usize, dehaze: f32) {
    if w == 0 || h == 0 || dehaze == 0.0 || buf.len() < w * h * 3 {
        return;
    }
    let stride = w * 3;
    let rad = dcp_dehaze_radius_px(w, h);
    let (w_max, h_max) = (w - 1, h - 1);
    let src: &[f32] = buf;
    let mut dst = vec![0.0_f32; buf.len()];

    dst.par_chunks_mut(stride)
        .enumerate()
        .for_each(|(y, dst_row)| {
            let row = y * stride;
            let row_up = y.saturating_sub(rad) * stride;
            let row_dn = (y + rad).min(h_max) * stride;
            for x in 0..w {
                let i = x * 3;
                let il = x.saturating_sub(rad) * 3;
                let ir = (x + rad).min(w_max) * 3;
                let j_dark = soft_dark_channel_9([
                    tap_min_f32(src, row + i),
                    tap_min_f32(src, row + il),
                    tap_min_f32(src, row + ir),
                    tap_min_f32(src, row_up + i),
                    tap_min_f32(src, row_dn + i),
                    tap_min_f32(src, row_up + il),
                    tap_min_f32(src, row_up + ir),
                    tap_min_f32(src, row_dn + il),
                    tap_min_f32(src, row_dn + ir),
                ]);
                let (r, g, b) = apply_dcp_dehaze_px(
                    src[row + i],
                    src[row + i + 1],
                    src[row + i + 2],
                    j_dark,
                    dehaze,
                );
                dst_row[i] = r;
                dst_row[i + 1] = g;
                dst_row[i + 2] = b;
            }
        });

    *buf = dst;
}
