use rayon::prelude::*;

use crate::imaging::color_math::PixelSample;

const ATMOSPHERIC_LIGHT_BASE: f32 = 0.96;
const DCP_GUIDE_INV_SIGMA_SQ: f32 = 1.0 / (0.12 * 0.12);

/// Exact 12 non-center offsets `[dx, dy, spatialWeight]` of the 13-tap Gaussian disc
/// (`4 inner axial @ 0.5*r` + `4 diagonal @ 0.707*r` + `4 outer axial @ 1.0*r`),
/// matching `BILATERAL_13_TAPS` in WebGL2 & TS (`spatialFilters.ts` / `dehazeDcp.ts`).
pub(crate) const BILATERAL_13_TAPS: [(f32, f32, f32); 12] = [
    (-0.5, 0.0, 0.778_800_8),
    (0.5, 0.0, 0.778_800_8),
    (0.0, -0.5, 0.778_800_8),
    (0.0, 0.5, 0.778_800_8),
    (-0.5, -0.5, 0.606_530_66),
    (0.5, -0.5, 0.606_530_66),
    (-0.5, 0.5, 0.606_530_66),
    (0.5, 0.5, 0.606_530_66),
    (-1.0, 0.0, 0.367_879_45),
    (1.0, 0.0, 0.367_879_45),
    (0.0, -1.0, 0.367_879_45),
    (0.0, 1.0, 0.367_879_45),
];

/// Legacy integer Dark Channel Prior (DCP) spatial stencil radius (`ARCH-050`):
/// `rad = clamp(round(0.004 * max(w, h)), 2, 10)`.
#[inline]
pub fn dcp_dehaze_radius_px(width: usize, height: usize) -> usize {
    ((0.004 * width.max(height) as f32).round() as usize).clamp(2, 10)
}

/// Scale-invariant continuous Dark Channel Prior (DCP) radius (`v0.82.0`):
/// `rad = clamp(0.0035 * max(w, h), 2.0, 32.0)`.
#[inline]
pub fn dcp_dehaze_radius_f32(width: usize, height: usize) -> f32 {
    (width.max(height).max(1) as f32 * 0.0035).clamp(2.0, 32.0)
}

/// Softly blends atmospheric light `A` toward edge-guided upper-quartile local sky brightness
/// (clamped safely to `[0.85, 0.98]`), exact 3-way parity with WebGL2 & TS `computeAdaptiveAtmosphericLight`.
#[inline]
pub fn compute_adaptive_atmospheric_light(local_sky_upper: f32) -> f32 {
    let sky_ref = local_sky_upper.clamp(0.85, 0.98);
    ATMOSPHERIC_LIGHT_BASE + (sky_ref - ATMOSPHERIC_LIGHT_BASE) * 0.35
}

/// Closed-form Spatial Dark Channel Prior Atmospheric Dehaze (`dehaze > 0`) and
/// Soft Atmospheric Mist (`dehaze < 0`) per-pixel recovery (`ARCH-050` + `v0.82.0`),
/// matching WebGL2 & TS `applyDcpDehazePixel`.
#[inline]
pub fn apply_dcp_dehaze_px(r: f32, g: f32, b: f32, j_dark: f32, dehaze: f32) -> (f32, f32, f32) {
    let max_c = r.max(g).max(b);
    apply_dcp_dehaze_px_with_sky(r, g, b, j_dark, dehaze, max_c)
}

#[inline]
pub fn apply_dcp_dehaze_px_with_sky(
    r: f32,
    g: f32,
    b: f32,
    j_dark: f32,
    dehaze: f32,
    local_sky_upper: f32,
) -> (f32, f32, f32) {
    let dh = dehaze / 100.0;
    if dh > 0.0 {
        let atm_a = compute_adaptive_atmospheric_light(local_sky_upper);
        let omega = 0.78_f32;
        let t = (1.0 - omega * dh * (j_dark / atm_a)).clamp(0.22, 1.0);
        let rr = ((r - atm_a) / t + atm_a).clamp(0.0, 1.0);
        let rg = ((g - atm_a) / t + atm_a).clamp(0.0, 1.0);
        let rb = ((b - atm_a) / t + atm_a).clamp(0.0, 1.0);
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

#[inline(always)]
fn sample_bilinear_unit<T: PixelSample>(
    src: &[T],
    w: usize,
    h: usize,
    ch: usize,
    stride: usize,
    fx: f32,
    fy: f32,
) -> (f32, f32, f32) {
    let cx = fx.clamp(0.0, (w - 1) as f32);
    let cy = fy.clamp(0.0, (h - 1) as f32);
    let x0 = cx as usize;
    let y0 = cy as usize;
    let x1 = (x0 + 1).min(w - 1);
    let y1 = (y0 + 1).min(h - 1);
    let tx = cx - x0 as f32;
    let ty = cy - y0 as f32;
    let ix = 1.0 - tx;
    let iy = 1.0 - ty;
    let w00 = ix * iy;
    let w10 = tx * iy;
    let w01 = ix * ty;
    let w11 = tx * ty;
    let r0 = y0 * stride;
    let r1 = y1 * stride;
    let i00 = r0 + x0 * ch;
    let i10 = r0 + x1 * ch;
    let i01 = r1 + x0 * ch;
    let i11 = r1 + x1 * ch;
    (
        src[i00].to_unit() * w00
            + src[i10].to_unit() * w10
            + src[i01].to_unit() * w01
            + src[i11].to_unit() * w11,
        src[i00 + 1].to_unit() * w00
            + src[i10 + 1].to_unit() * w10
            + src[i01 + 1].to_unit() * w01
            + src[i11 + 1].to_unit() * w11,
        src[i00 + 2].to_unit() * w00
            + src[i10 + 2].to_unit() * w10
            + src[i01 + 2].to_unit() * w01
            + src[i11 + 2].to_unit() * w11,
    )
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
    let rad = dcp_dehaze_radius_f32(w, h);
    let src: &[T] = buf;
    let mut dst = vec![T::default(); buf.len()];

    dst.par_chunks_mut(stride)
        .enumerate()
        .for_each(|(y, dst_row)| {
            let row = y * stride;
            let fy = y as f32;
            for x in 0..w {
                let i = x * ch;
                let fx = x as f32;
                let r0 = src[row + i].to_unit();
                let g0 = src[row + i + 1].to_unit();
                let b0 = src[row + i + 2].to_unit();
                let lum0 = 0.2126 * r0 + 0.7152 * g0 + 0.0722 * b0;
                let mc = r0.min(g0).min(b0);
                let max_c = r0.max(g0).max(b0);

                // Edge-preserving guided 13-tap soft-min DCP + upper-quartile local sky brightness
                // Exact 3-way parity with WebGL2 (`spatialDisplayPass.frag.ts`) & TS (`dehazeDcp.ts`).
                let mut sum_w = 1.0_f32;
                let mut sum_m = mc;
                let mut sum_soft_w = 1.0_f32;
                let mut sum_soft_m = mc;
                let mut sum_hi_w = 1.0_f32;
                let mut sum_hi = max_c;

                for &(ox, oy, ws) in &BILATERAL_13_TAPS {
                    let (qr, qg, qb) =
                        sample_bilinear_unit(src, w, h, ch, stride, fx + ox * rad, fy + oy * rad);
                    let dl = (0.2126 * qr + 0.7152 * qg + 0.0722 * qb) - lum0;
                    let w_k = ws * (-(dl * dl) * DCP_GUIDE_INV_SIGMA_SQ).exp();
                    let mq = qr.min(qg).min(qb);
                    let max_q = qr.max(qg).max(qb);

                    sum_w += w_k;
                    sum_m += w_k * mq;

                    let w_soft = w_k * (-8.0 * (mq - mc)).exp();
                    sum_soft_w += w_soft;
                    sum_soft_m += w_soft * mq;

                    let w_hi = w_k * (6.0 * (max_q - max_c)).exp();
                    sum_hi_w += w_hi;
                    sum_hi += w_hi * max_q;
                }

                let guided_mean = sum_m / sum_w.max(1e-6);
                let guided_soft_min = sum_soft_m / sum_soft_w.max(1e-6);
                let j_dark = guided_soft_min + (guided_mean - guided_soft_min) * 0.35;
                let local_sky_upper = sum_hi / sum_hi_w.max(1e-6);

                let (r, g, b) =
                    apply_dcp_dehaze_px_with_sky(r0, g0, b0, j_dark, dehaze, local_sky_upper);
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

/// Applies Edge-Aware Guided 13-Tap Spatial Dark Channel Prior Atmospheric Dehaze in-place on an
/// interleaved 8-bit RGB/RGBA buffer (`ch == 3` or `ch == 4`), preserving alpha unchanged.
pub fn apply_dcp_dehaze_u8(raw: &mut Vec<u8>, w: usize, h: usize, ch: usize, dehaze: f32) {
    apply_dcp_dehaze_generic(raw, w, h, ch, dehaze);
}

/// Applies Edge-Aware Guided 13-Tap Spatial Dark Channel Prior Atmospheric Dehaze in-place on a
/// packed normalized RGB `f32` buffer (`ch == 3`, full-precision `f32` / 16-bit HDR pipeline).
pub fn apply_dcp_dehaze_f32(buf: &mut Vec<f32>, w: usize, h: usize, dehaze: f32) {
    apply_dcp_dehaze_generic(buf, w, h, 3, dehaze);
}
