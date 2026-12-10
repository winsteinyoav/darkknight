use image::{ImageBuffer, Rgb, RgbImage};
use rawler::CFA;
use rayon::prelude::*;

pub use super::color_matrix::{linear_to_srgb, IDENTITY_3X3};
pub use super::highlight_recovery::normalize_wb_coeffs;

use super::color_matrix::{
    apply_matrix_3x3, apply_matrix_3x3_unclamped, linear_to_srgb_u16, linear_to_srgb_u8,
    srgb16_lut, srgb_lut, SRGB16_LUT_LEN,
};
use super::highlight_recovery::recover_highlight_pixel;

/// Raw sensor sample abstraction (`u16` or `f32`) enabling zero-copy streaming Bayer demosaic.
pub trait RawSample: Copy + Sync {
    fn to_f32(self) -> f32;
}
impl RawSample for u16 {
    #[inline(always)]
    fn to_f32(self) -> f32 {
        self as f32
    }
}
impl RawSample for f32 {
    #[inline(always)]
    fn to_f32(self) -> f32 {
        if self.is_finite() {
            self
        } else {
            0.0
        }
    }
}

/// Active-area crop rectangle fused directly into streaming Bayer demosaicing.
#[derive(Clone, Copy, Debug)]
pub struct CropRect {
    pub x: usize,
    pub y: usize,
    pub w: usize,
    pub h: usize,
}

#[inline(always)]
fn cfa_rgb(c: usize) -> usize {
    match c {
        0 => 0,
        2 => 2,
        _ => 1,
    }
}

#[inline(always)]
fn mirror(i: isize, len: usize) -> usize {
    if len <= 1 {
        return 0;
    }
    let m = (len - 1) as isize;
    if i < 0 {
        (-i).min(m) as usize
    } else if i > m {
        (2 * m - i).clamp(0, m) as usize
    } else {
        i as usize
    }
}

fn bayer_2x2(cfa: &CFA) -> Option<[[usize; 2]; 2]> {
    if cfa.width != 2 || cfa.height != 2 {
        return None;
    }
    let p = [
        [cfa_rgb(cfa.color_at(0, 0)), cfa_rgb(cfa.color_at(0, 1))],
        [cfa_rgb(cfa.color_at(1, 0)), cfa_rgb(cfa.color_at(1, 1))],
    ];
    let mut cnt = [0u8; 3];
    for c in p.into_iter().flatten() {
        cnt[c] += 1;
    }
    (cnt == [1, 2, 1]).then_some(p)
}

fn xtrans_6x6(cfa: &CFA) -> Option<[[usize; 6]; 6]> {
    if cfa.width != 6 || cfa.height != 6 {
        return None;
    }
    let mut pat = [[1usize; 6]; 6];
    let mut cnt = [0u8; 3];
    for y in 0..6 {
        for x in 0..6 {
            let c = cfa_rgb(cfa.color_at(y, x));
            pat[y][x] = c;
            cnt[c] += 1;
        }
    }
    (cnt[0] > 0 && cnt[1] > 0 && cnt[2] > 0).then_some(pat)
}

/// 2-pass directional edge-aware Fuji X-Trans 6×6 demosaic returning linear WB-balanced camera RGB:
/// - **Pass 1 (Green plane)**: At every non-Green pixel `(x, y)`, evaluates Horizontal (`H`),
///   Vertical (`V`), Main-Diagonal (`D1`), and Anti-Diagonal (`D2`) directional gradients across
///   neighboring Green samples and interpolates `G` strictly along the minimum-gradient edge
///   direction (eliminating zippering & blur along sharp edges and fine gratings).
/// - **Pass 2 (Color-Difference `R - G`, `B - G` planes)**: Interpolates smooth chrominance
///   differences across the local 5×5 neighborhood with spatial + Green edge-similarity weights,
///   reconstructing `R = G + (R - G)` and `B = G + (B - G)` with zero false-color zippering.
fn demosaic_xtrans_6x6_planes(
    mosaic: &[f32],
    w: usize,
    h: usize,
    pat: &[[usize; 6]; 6],
    wb: [f32; 4],
    clamp_unit: bool,
) -> Vec<[f32; 3]> {
    let wb_rgb = [wb[0], wb[1], wb[2]];
    let mut norm = vec![0.0_f32; w * h];
    norm.par_chunks_mut(w).enumerate().for_each(|(y, row)| {
        let src = &mosaic[y * w..(y + 1) * w];
        let p_row = &pat[y % 6];
        for x in 0..w {
            let c = p_row[x % 6];
            let v = (src[x] * wb_rgb[c]).max(0.0);
            row[x] = if clamp_unit { v.min(1.0) } else { v };
        }
    });

    // Pass 1: Directional edge-aware Green plane reconstruction across H, V, D1, D2
    const DIRS: [(isize, isize); 4] = [(1, 0), (0, 1), (1, 1), (1, -1)];
    let mut g_plane = vec![0.0_f32; w * h];
    g_plane.par_chunks_mut(w).enumerate().for_each(|(y, row)| {
        let yi = y as isize;
        let p_row = &pat[y % 6];
        for (x, slot) in row.iter_mut().enumerate() {
            let own = p_row[x % 6];
            let c0 = norm[y * w + x];
            if own == 1 {
                *slot = c0;
                continue;
            }
            let xi = x as isize;
            let mut ests = [0.0_f32; 4];
            let mut grads = [f32::INFINITY; 4];
            let mut min_grad = f32::INFINITY;

            for (di, &(dx, dy)) in DIRS.iter().enumerate() {
                let mut neg: Option<(f32, f32)> = None;
                for k in 1isize..=3 {
                    let nx = mirror(xi - dx * k, w);
                    let ny = mirror(yi - dy * k, h);
                    if pat[ny % 6][nx % 6] == 1 {
                        neg = Some((norm[ny * w + nx], k as f32));
                        break;
                    }
                }
                let mut pos: Option<(f32, f32)> = None;
                for k in 1isize..=3 {
                    let nx = mirror(xi + dx * k, w);
                    let ny = mirror(yi + dy * k, h);
                    if pat[ny % 6][nx % 6] == 1 {
                        pos = Some((norm[ny * w + nx], k as f32));
                        break;
                    }
                }
                if let (Some((gn, kn)), Some((gp, kp))) = (neg, pos) {
                    let g_dir = (kp * gn + kn * gp) / (kn + kp);
                    let grad = (gp - gn).abs() + 0.5 * (c0 - g_dir).abs();
                    ests[di] = g_dir;
                    grads[di] = grad;
                    if grad < min_grad {
                        min_grad = grad;
                    }
                }
            }

            if min_grad.is_finite() {
                let thresh = min_grad * 1.15 + 1e-4;
                let (mut sum, mut cnt) = (0.0_f32, 0.0_f32);
                for di in 0..4 {
                    if grads[di] <= thresh {
                        sum += ests[di];
                        cnt += 1.0;
                    }
                }
                let g_val = if cnt > 0.0 { sum / cnt } else { c0 };
                *slot = if clamp_unit {
                    g_val.clamp(0.0, 1.0)
                } else {
                    g_val.max(0.0)
                };
            } else {
                *slot = c0;
            }
        }
    });

    // Pass 2: Smooth 5×5 edge-aware Color-Difference (R - G, B - G) interpolation
    let mut rgb = vec![[0.0_f32; 3]; w * h];
    rgb.par_chunks_mut(w).enumerate().for_each(|(y, out_row)| {
        let yi = y as isize;
        let p_row = &pat[y % 6];
        let mut ys = [0usize; 5];
        for (k, d) in (-2isize..=2).enumerate() {
            ys[k] = mirror(yi + d, h);
        }
        for (x, dst) in out_row.iter_mut().enumerate() {
            let xi = x as isize;
            let idx = y * w + x;
            let own = p_row[x % 6];
            let g = g_plane[idx];
            let need_r = own != 0;
            let need_b = own != 2;

            let mut xs = [0usize; 5];
            for (k, d) in (-2isize..=2).enumerate() {
                xs[k] = mirror(xi + d, w);
            }

            let (mut sr, mut wr) = (0.0_f32, 0.0_f32);
            let (mut sb, mut wb_s) = (0.0_f32, 0.0_f32);
            for (ky, &ny) in ys.iter().enumerate() {
                let dy = ky as isize - 2;
                let dy2 = (dy * dy) as f32;
                let nb_row = ny * w;
                let nb_pat = &pat[ny % 6];
                for (kx, &nx) in xs.iter().enumerate() {
                    let dx = kx as isize - 2;
                    if dx == 0 && dy == 0 {
                        continue;
                    }
                    let c = nb_pat[nx % 6];
                    if (c == 0 && need_r) || (c == 2 && need_b) {
                        let nb_idx = nb_row + nx;
                        let g_nb = g_plane[nb_idx];
                        let dist2 = (dx * dx) as f32 + dy2;
                        let wt = (1.0 / dist2) / (1.0 + 16.0 * (g_nb - g).abs());
                        let diff = norm[nb_idx] - g_nb;
                        if c == 0 {
                            sr += wt * diff;
                            wr += wt;
                        } else {
                            sb += wt * diff;
                            wb_s += wt;
                        }
                    }
                }
            }

            let r = if !need_r {
                norm[idx]
            } else if wr > 0.0 {
                (g + sr / wr).max(0.0)
            } else {
                g
            };
            let b = if !need_b {
                norm[idx]
            } else if wb_s > 0.0 {
                (g + sb / wb_s).max(0.0)
            } else {
                g
            };
            *dst = if clamp_unit {
                [r.clamp(0.0, 1.0), g.clamp(0.0, 1.0), b.clamp(0.0, 1.0)]
            } else {
                [r, g, b]
            };
        }
    });

    rgb
}

/// 2-pass directional edge-aware Fuji X-Trans 6×6 demosaicing returning 16-bit sRGB `ImageBuffer`.
#[allow(clippy::too_many_arguments)]
pub fn demosaic_xtrans(
    samples: &[f32],
    w: usize,
    h: usize,
    cfa: &CFA,
    bl: [f32; 4],
    wl: [f32; 4],
    wb_coeffs: [f32; 4],
    cam_to_srgb: [[f32; 3]; 3],
) -> Result<ImageBuffer<Rgb<u16>, Vec<u16>>, String> {
    let pat = xtrans_6x6(cfa).ok_or("Directional X-Trans demosaic requires a 6x6 X-Trans CFA")?;
    let mosaic = normalize_mosaic(samples, w, h, Some(cfa), bl, wl)?;
    let (wb, lut16, use_mat) = (
        normalize_wb_coeffs(wb_coeffs),
        srgb16_lut(),
        cam_to_srgb != IDENTITY_3X3,
    );
    let planes = demosaic_xtrans_6x6_planes(&mosaic, w, h, &pat, wb, true);
    render_rgb16(w, h, |y, out| {
        let row = &planes[y * w..(y + 1) * w];
        for (x, &lin) in row.iter().enumerate() {
            write_srgb16(out, x, lin, &cam_to_srgb, use_mat, lut16);
        }
    })
}

/// 2-pass directional edge-aware Fuji X-Trans 6×6 demosaicing returning unclamped linear `f32` RGB.
#[allow(clippy::too_many_arguments)]
pub fn demosaic_xtrans_f32_linear(
    samples: &[f32],
    w: usize,
    h: usize,
    cfa: &CFA,
    bl: [f32; 4],
    wl: [f32; 4],
    wb_coeffs: [f32; 4],
    cam_to_srgb: [[f32; 3]; 3],
) -> Result<Vec<f32>, String> {
    let pat = xtrans_6x6(cfa).ok_or("Directional X-Trans demosaic requires a 6x6 X-Trans CFA")?;
    let mosaic = normalize_mosaic(samples, w, h, Some(cfa), bl, wl)?;
    let (wb, use_mat) = (normalize_wb_coeffs(wb_coeffs), cam_to_srgb != IDENTITY_3X3);
    let planes = demosaic_xtrans_6x6_planes(&mosaic, w, h, &pat, wb, false);
    let mut out = vec![0.0_f32; w * h * 3];
    out.par_chunks_mut(w * 3).enumerate().for_each(|(y, dst)| {
        let row = &planes[y * w..(y + 1) * w];
        for (x, &cam_lin) in row.iter().enumerate() {
            let lin = if use_mat {
                apply_matrix_3x3_unclamped(&cam_to_srgb, cam_lin)
            } else {
                cam_lin
            };
            let o = x * 3;
            dst[o] = lin[0];
            dst[o + 1] = lin[1];
            dst[o + 2] = lin[2];
        }
    });
    Ok(out)
}

#[inline(always)]
fn mhc_kernel(own: usize, r_row: bool, s: [f32; 6]) -> [f32; 3] {
    let [c, ns, ew, n2s2, e2w2, diag] = s;
    match own {
        0 => [
            c,
            ((4.0 * c + 2.0 * (ns + ew) - (n2s2 + e2w2)) * 0.125).max(0.0),
            ((6.0 * c + 2.0 * diag - 1.5 * (n2s2 + e2w2)) * 0.125).max(0.0),
        ],
        2 => [
            ((6.0 * c + 2.0 * diag - 1.5 * (n2s2 + e2w2)) * 0.125).max(0.0),
            ((4.0 * c + 2.0 * (ns + ew) - (n2s2 + e2w2)) * 0.125).max(0.0),
            c,
        ],
        _ => {
            let h = ((5.0 * c + 4.0 * ew - diag - e2w2 + 0.5 * n2s2) * 0.125).max(0.0);
            let v = ((5.0 * c + 4.0 * ns - diag - n2s2 + 0.5 * e2w2) * 0.125).max(0.0);
            if r_row {
                [h, c, v]
            } else {
                [v, c, h]
            }
        }
    }
}

#[inline(always)]
fn mhc_from_rows(
    rows: [&[f32]; 5],
    xs: [usize; 5],
    pat: &[[usize; 2]; 2],
    x: usize,
    y: usize,
) -> [f32; 3] {
    let [rm2, rm1, r0, rp1, rp2] = rows;
    let [xm2, xm1, x0, xp1, xp2] = xs;
    let sums = [
        r0[x0],
        rm1[x0] + rp1[x0],
        r0[xp1] + r0[xm1],
        rm2[x0] + rp2[x0],
        r0[xp2] + r0[xm2],
        rm1[xm1] + rm1[xp1] + rp1[xm1] + rp1[xp1],
    ];
    mhc_kernel(pat[y & 1][x & 1], pat[y & 1][(x ^ 1) & 1] == 0, sums)
}

#[inline(always)]
fn mhc_border_px(
    rows: [&[f32]; 5],
    w: usize,
    pat: &[[usize; 2]; 2],
    x: usize,
    y: usize,
) -> [f32; 3] {
    let xs = [-2, -1, 0, 1, 2].map(|d| mirror(x as isize + d, w));
    mhc_from_rows(rows, xs, pat, x, y)
}

#[inline(always)]
fn mhc_row<F: FnMut(usize, [f32; 3])>(
    m: &[f32],
    w: usize,
    h: usize,
    pat: &[[usize; 2]; 2],
    y: usize,
    mut emit: F,
) {
    let yi = y as isize;
    let rows = [-2, -1, 0, 1, 2].map(|d| {
        let ry = mirror(yi + d, h) * w;
        &m[ry..ry + w]
    });
    if w >= 5 {
        emit(0, mhc_border_px(rows, w, pat, 0, y));
        emit(1, mhc_border_px(rows, w, pat, 1, y));
        for x in 2..(w - 2) {
            emit(
                x,
                mhc_from_rows(rows, [x - 2, x - 1, x, x + 1, x + 2], pat, x, y),
            );
        }
        emit(w - 2, mhc_border_px(rows, w, pat, w - 2, y));
        emit(w - 1, mhc_border_px(rows, w, pat, w - 1, y));
    } else {
        for x in 0..w {
            emit(x, mhc_border_px(rows, w, pat, x, y));
        }
    }
}

fn normalize_mosaic(
    samples: &[f32],
    w: usize,
    h: usize,
    cfa: Option<&CFA>,
    bl: [f32; 4],
    wl: [f32; 4],
) -> Result<Vec<f32>, String> {
    if w == 0 || h == 0 {
        return Err("RAW image has zero width or height".to_string());
    }
    let expected = w.checked_mul(h).ok_or("RAW image dimensions overflow")?;
    if samples.len() < expected {
        return Err(format!(
            "RAW CFA buffer too short: expected {} ({}x{}), got {}",
            expected,
            w,
            h,
            samples.len()
        ));
    }
    let inv = [0, 1, 2, 3].map(|c| {
        let span = wl[c] - bl[c];
        if span.is_finite() && span > 1e-6 {
            1.0 / span
        } else {
            0.0
        }
    });
    let active = cfa.filter(|c| c.width > 0 && c.height > 0);
    let is_bayer_2x2 = active.is_some_and(|c| c.width == 2 && c.height == 2);
    let mut mosaic = vec![0.0_f32; expected];
    mosaic.par_chunks_mut(w).enumerate().for_each(|(y, dst)| {
        let src = &samples[y * w..(y + 1) * w];
        if is_bayer_2x2 {
            // `rawler::BlackLevel::as_bayer_array()` & `WhiteLevel::as_bayer_array()` are in
            // 2×2 spatial Bayer order `((y & 1) << 1) | (x & 1)` (row-major `[0,1,2,3]`).
            let row_base = (y & 1) << 1;
            for (x, slot) in dst.iter_mut().enumerate() {
                let cell = row_base | (x & 1);
                *slot = if src[x].is_finite() {
                    ((src[x] - bl[cell]) * inv[cell]).max(0.0)
                } else {
                    0.0
                };
            }
        } else {
            for (x, slot) in dst.iter_mut().enumerate() {
                let c = active.map_or(1, |cf| cf.color_at(y, x).min(3));
                *slot = if src[x].is_finite() {
                    ((src[x] - bl[c]) * inv[c]).max(0.0)
                } else {
                    0.0
                };
            }
        }
    });
    Ok(mosaic)
}

fn write_srgb(
    out: &mut [u8],
    x: usize,
    mut lin: [f32; 3],
    mat: &[[f32; 3]; 3],
    use_mat: bool,
    lut: &[u8; 4096],
) {
    if use_mat {
        lin = apply_matrix_3x3(mat, lin);
    }
    let o = x * 3;
    out[o..o + 3].copy_from_slice(&[
        linear_to_srgb_u8(lut, lin[0]),
        linear_to_srgb_u8(lut, lin[1]),
        linear_to_srgb_u8(lut, lin[2]),
    ]);
}

pub(crate) fn parse_cfa(pattern: &str) -> Result<CFA, String> {
    match pattern.len() {
        0 | 4 | 16 | 36 | 144 => Ok(CFA::new(pattern)),
        _ => Err(format!("Unsupported CFA pattern '{}'", pattern)),
    }
}

fn render_rgb8<F: Fn(usize, &mut [u8]) + Sync>(
    w: usize,
    h: usize,
    row_fn: F,
) -> Result<RgbImage, String> {
    let mut bytes = vec![0u8; w * h * 3];
    bytes
        .par_chunks_mut(w * 3)
        .enumerate()
        .for_each(|(y, out)| row_fn(y, out));
    RgbImage::from_raw(w as u32, h as u32, bytes)
        .ok_or_else(|| "Demosaiced RAW buffer error".to_string())
}

#[inline(always)]
fn write_srgb16(
    out: &mut [u16],
    x: usize,
    mut lin: [f32; 3],
    mat: &[[f32; 3]; 3],
    use_mat: bool,
    lut16: &[f32; SRGB16_LUT_LEN + 1],
) {
    if use_mat {
        lin = apply_matrix_3x3(mat, lin);
    }
    let o = x * 3;
    out[o] = linear_to_srgb_u16(lut16, lin[0]);
    out[o + 1] = linear_to_srgb_u16(lut16, lin[1]);
    out[o + 2] = linear_to_srgb_u16(lut16, lin[2]);
}

/// Streaming 5-row ring-buffer MHC Bayer demosaicing with fused active-area crop.
/// Eliminates both the 100 MB `Vec<f32>` sensor copy and the 100 MB normalized mosaic buffer,
/// producing bit-identical RGB output to `demosaic_bayer_with_matrix` + `crop_imm`.
#[allow(clippy::too_many_arguments)]
pub fn demosaic_bayer_streaming_rows<S: RawSample, F: FnMut(usize, usize, [f32; 3])>(
    samples: &[S],
    sensor_w: usize,
    sensor_h: usize,
    crop: CropRect,
    cfa: &CFA,
    bl: [f32; 4],
    wl: [f32; 4],
    wb_coeffs: [f32; 4],
    cam_to_srgb: [[f32; 3]; 3],
    mut emit: F,
) -> Result<(), String> {
    let expected = sensor_w
        .checked_mul(sensor_h)
        .ok_or("RAW image dimensions overflow")?;
    if sensor_w == 0 || sensor_h == 0 || samples.len() < expected {
        return Err("RAW CFA buffer too short or empty".to_string());
    }
    if crop.w == 0
        || crop.h == 0
        || crop.x.saturating_add(crop.w) > sensor_w
        || crop.y.saturating_add(crop.h) > sensor_h
    {
        return Err("RAW crop rectangle out of sensor bounds".to_string());
    }
    let pat = bayer_2x2(cfa).ok_or("Streaming MHC requires a 2x2 Bayer CFA")?;
    let inv = [0, 1, 2, 3].map(|c| {
        let span = wl[c] - bl[c];
        if span.is_finite() && span > 1e-6 {
            1.0 / span
        } else {
            0.0
        }
    });
    let (wb, use_mat) = (normalize_wb_coeffs(wb_coeffs), cam_to_srgb != IDENTITY_3X3);

    // 5-row sliding ring buffer (~124 KB for 6192px sensor width)
    let mut ring = vec![0.0_f32; 5 * sensor_w];
    let mut cached_sy = [usize::MAX; 5];
    let fill_row = |sy: usize, dst: &mut [f32]| {
        let src = &samples[sy * sensor_w..(sy + 1) * sensor_w];
        // 2×2 spatial Bayer cell index matching `rawler::BlackLevel::as_bayer_array()`
        let row_base = (sy & 1) << 1;
        for (x, slot) in dst.iter_mut().enumerate() {
            let cell = row_base | (x & 1);
            *slot = ((src[x].to_f32() - bl[cell]) * inv[cell]).max(0.0);
        }
    };

    for out_y in 0..crop.h {
        let sy = crop.y + out_y;
        let yi = sy as isize;
        let mut slot_idx = [0usize; 5];
        for (k, d) in [-2isize, -1, 0, 1, 2].into_iter().enumerate() {
            let rsy = mirror(yi + d, sensor_h);
            let slot = rsy % 5;
            if cached_sy[slot] != rsy {
                fill_row(rsy, &mut ring[slot * sensor_w..(slot + 1) * sensor_w]);
                cached_sy[slot] = rsy;
            }
            slot_idx[k] = slot;
        }
        let rows = slot_idx.map(|s| &ring[s * sensor_w..(s + 1) * sensor_w]);
        for out_x in 0..crop.w {
            let sx = crop.x + out_x;
            let cam_rgb = if sensor_w >= 5 && sx >= 2 && sx + 2 < sensor_w {
                mhc_from_rows(rows, [sx - 2, sx - 1, sx, sx + 1, sx + 2], &pat, sx, sy)
            } else {
                mhc_border_px(rows, sensor_w, &pat, sx, sy)
            };
            let mut lin = recover_highlight_pixel(cam_rgb, wb);
            if use_mat {
                lin = apply_matrix_3x3(&cam_to_srgb, lin);
            }
            emit(out_x, out_y, lin);
        }
    }
    Ok(())
}

fn render_rgb16<F: Fn(usize, &mut [u16]) + Sync>(
    w: usize,
    h: usize,
    row_fn: F,
) -> Result<ImageBuffer<Rgb<u16>, Vec<u16>>, String> {
    let mut buf = vec![0u16; w * h * 3];
    buf.par_chunks_mut(w * 3)
        .enumerate()
        .for_each(|(y, out)| row_fn(y, out));
    ImageBuffer::<Rgb<u16>, Vec<u16>>::from_raw(w as u32, h as u32, buf)
        .ok_or_else(|| "Demosaiced 16-bit RAW buffer error".to_string())
}

/// Full 16-bit RAW Bayer pipeline (v0.48.0): fused `rayon`-parallel 5×5 MHC demosaic +
/// Pre-WB Highlight Magenta Recovery + 3×3 Color Matrix + exact linear-to-sRGB `u16` (ZERO 8-bit truncation!).
#[allow(clippy::too_many_arguments)]
pub fn demosaic_bayer_with_matrix_rgb16(
    samples: &[f32],
    w: usize,
    h: usize,
    cfa: Option<&CFA>,
    bl: [f32; 4],
    wl: [f32; 4],
    wb_coeffs: [f32; 4],
    cam_to_srgb: [[f32; 3]; 3],
) -> Result<ImageBuffer<Rgb<u16>, Vec<u16>>, String> {
    let active = cfa.filter(|c| c.width > 0 && c.height > 0);
    let mosaic = normalize_mosaic(samples, w, h, active, bl, wl)?;
    let (wb, lut16, use_mat) = (
        normalize_wb_coeffs(wb_coeffs),
        srgb16_lut(),
        cam_to_srgb != IDENTITY_3X3,
    );
    let Some(cfa) = active else {
        return render_rgb16(w, h, |y, out| {
            for x in 0..w {
                let v = linear_to_srgb_u16(lut16, mosaic[y * w + x]);
                out[x * 3..x * 3 + 3].copy_from_slice(&[v, v, v]);
            }
        });
    };
    let Some(pat) = bayer_2x2(cfa) else {
        if let Some(xpat) = xtrans_6x6(cfa) {
            let planes = demosaic_xtrans_6x6_planes(&mosaic, w, h, &xpat, wb, true);
            return render_rgb16(w, h, |y, out| {
                let row = &planes[y * w..(y + 1) * w];
                for (x, &lin) in row.iter().enumerate() {
                    write_srgb16(out, x, lin, &cam_to_srgb, use_mat, lut16);
                }
            });
        }
        let mut norm = mosaic.to_vec();
        norm.par_chunks_mut(w).enumerate().for_each(|(y, row)| {
            for (x, v) in row.iter_mut().enumerate() {
                *v = (*v * wb[cfa.color_at(y, x).min(3)]).clamp(0.0, 1.0);
            }
        });
        let (w_max, h_max) = (w - 1, h - 1);
        return render_rgb16(w, h, |y, out| {
            for x in 0..w {
                let (own, own_val) = (cfa_rgb(cfa.color_at(y, x)), norm[y * w + x]);
                let (mut sums, mut cnts) = ([0.0_f32; 3], [0_u32; 3]);
                for ny in y.saturating_sub(1)..=(y + 1).min(h_max) {
                    for nx in x.saturating_sub(1)..=(x + 1).min(w_max) {
                        let c = cfa_rgb(cfa.color_at(ny, nx));
                        sums[c] += norm[ny * w + nx];
                        cnts[c] += 1;
                    }
                }
                let lin = [0, 1, 2].map(|c| {
                    if c == own {
                        own_val
                    } else if cnts[c] > 0 {
                        sums[c] / cnts[c] as f32
                    } else {
                        own_val
                    }
                });
                write_srgb16(out, x, lin, &cam_to_srgb, use_mat, lut16);
            }
        });
    };
    render_rgb16(w, h, |y, out| {
        mhc_row(&mosaic, w, h, &pat, y, |x, cam_rgb| {
            write_srgb16(
                out,
                x,
                recover_highlight_pixel(cam_rgb, wb),
                &cam_to_srgb,
                use_mat,
                lut16,
            );
        });
    })
}

/// Unclamped linear `f32` RAW Bayer pipeline (v0.81.0): fused `rayon`-parallel 5×5 MHC demosaic +
/// Pre-WB Highlight Magenta Recovery + unclamped 3×3 `Camera RGB -> Linear sRGB` matrix.
/// Preserves true linear sensor highlight headroom (`> 1.0`) with ZERO `[0, 1]` clipping and ZERO
/// sRGB gamma baking so `pipeline_hdr16` / `apply_edits_f32_linear` can genuinely recover highlights.
#[allow(clippy::too_many_arguments)]
pub fn demosaic_bayer_with_matrix_f32_linear(
    samples: &[f32],
    w: usize,
    h: usize,
    cfa: Option<&CFA>,
    bl: [f32; 4],
    wl: [f32; 4],
    wb_coeffs: [f32; 4],
    cam_to_srgb: [[f32; 3]; 3],
) -> Result<Vec<f32>, String> {
    let active = cfa.filter(|c| c.width > 0 && c.height > 0);
    let mosaic = normalize_mosaic(samples, w, h, active, bl, wl)?;
    let (wb, use_mat) = (normalize_wb_coeffs(wb_coeffs), cam_to_srgb != IDENTITY_3X3);
    let mut out = vec![0.0_f32; w * h * 3];

    let Some(cfa) = active else {
        out.par_chunks_mut(w * 3).enumerate().for_each(|(y, row)| {
            for x in 0..w {
                let v = mosaic[y * w + x].max(0.0);
                let o = x * 3;
                row[o] = v;
                row[o + 1] = v;
                row[o + 2] = v;
            }
        });
        return Ok(out);
    };

    let Some(pat) = bayer_2x2(cfa) else {
        if let Some(xpat) = xtrans_6x6(cfa) {
            let planes = demosaic_xtrans_6x6_planes(&mosaic, w, h, &xpat, wb, false);
            out.par_chunks_mut(w * 3).enumerate().for_each(|(y, dst)| {
                let row = &planes[y * w..(y + 1) * w];
                for (x, &cam_lin) in row.iter().enumerate() {
                    let lin = if use_mat {
                        apply_matrix_3x3_unclamped(&cam_to_srgb, cam_lin)
                    } else {
                        cam_lin
                    };
                    let o = x * 3;
                    dst[o] = lin[0];
                    dst[o + 1] = lin[1];
                    dst[o + 2] = lin[2];
                }
            });
            return Ok(out);
        }
        let mut norm = mosaic;
        norm.par_chunks_mut(w).enumerate().for_each(|(y, row)| {
            for (x, v) in row.iter_mut().enumerate() {
                *v = (*v * wb[cfa.color_at(y, x).min(3)]).max(0.0);
            }
        });
        let (w_max, h_max) = (w - 1, h - 1);
        out.par_chunks_mut(w * 3).enumerate().for_each(|(y, row)| {
            for x in 0..w {
                let (own, own_val) = (cfa_rgb(cfa.color_at(y, x)), norm[y * w + x]);
                let (mut sums, mut cnts) = ([0.0_f32; 3], [0_u32; 3]);
                for ny in y.saturating_sub(1)..=(y + 1).min(h_max) {
                    for nx in x.saturating_sub(1)..=(x + 1).min(w_max) {
                        let c = cfa_rgb(cfa.color_at(ny, nx));
                        sums[c] += norm[ny * w + nx];
                        cnts[c] += 1;
                    }
                }
                let mut lin = [0, 1, 2].map(|c| {
                    if c == own {
                        own_val
                    } else if cnts[c] > 0 {
                        sums[c] / cnts[c] as f32
                    } else {
                        own_val
                    }
                });
                if use_mat {
                    lin = apply_matrix_3x3_unclamped(&cam_to_srgb, lin);
                }
                let o = x * 3;
                row[o] = lin[0];
                row[o + 1] = lin[1];
                row[o + 2] = lin[2];
            }
        });
        return Ok(out);
    };

    out.par_chunks_mut(w * 3).enumerate().for_each(|(y, row)| {
        mhc_row(&mosaic, w, h, &pat, y, |x, cam_rgb| {
            let mut lin = recover_highlight_pixel(cam_rgb, wb);
            if use_mat {
                lin = apply_matrix_3x3_unclamped(&cam_to_srgb, lin);
            }
            let o = x * 3;
            row[o] = lin[0];
            row[o + 1] = lin[1];
            row[o + 2] = lin[2];
        });
    });
    Ok(out)
}

/// `rayon`-parallel 5×5 Malvar–He–Cutler (MHC) Bayer demosaicing returning unclamped linear camera RGB.
pub fn demosaic_bayer_mhc_linear(
    samples: &[f32],
    width: usize,
    height: usize,
    cfa: &CFA,
    bl: [f32; 4],
    wl: [f32; 4],
) -> Result<Vec<[f32; 3]>, String> {
    let pat = bayer_2x2(cfa).ok_or("5x5 MHC demosaic requires a 2x2 Bayer CFA pattern")?;
    let mosaic = normalize_mosaic(samples, width, height, Some(cfa), bl, wl)?;
    let mut out = vec![[0.0_f32; 3]; width * height];
    out.par_chunks_mut(width).enumerate().for_each(|(y, row)| {
        mhc_row(&mosaic, width, height, &pat, y, |x, px| row[x] = px);
    });
    Ok(out)
}

/// Primary RAW Bayer pipeline entry point: fused `rayon`-parallel 5×5 MHC demosaic +
/// Pre-WB Highlight Magenta Recovery + 3×3 Color Matrix + 4096-entry sRGB LUT.
#[allow(clippy::too_many_arguments)]
pub fn demosaic_bayer_with_matrix(
    samples: &[f32],
    w: usize,
    h: usize,
    cfa: Option<&CFA>,
    bl: [f32; 4],
    wl: [f32; 4],
    wb_coeffs: [f32; 4],
    cam_to_srgb: [[f32; 3]; 3],
) -> Result<RgbImage, String> {
    let active = cfa.filter(|c| c.width > 0 && c.height > 0);
    let mosaic = normalize_mosaic(samples, w, h, active, bl, wl)?;
    let (wb, lut, use_mat) = (
        normalize_wb_coeffs(wb_coeffs),
        srgb_lut(),
        cam_to_srgb != IDENTITY_3X3,
    );
    let Some(cfa) = active else {
        return render_rgb8(w, h, |y, out| {
            for x in 0..w {
                let v = linear_to_srgb_u8(lut, mosaic[y * w + x]);
                out[x * 3..x * 3 + 3].copy_from_slice(&[v, v, v]);
            }
        });
    };
    let Some(pat) = bayer_2x2(cfa) else {
        if let Some(xpat) = xtrans_6x6(cfa) {
            let planes = demosaic_xtrans_6x6_planes(&mosaic, w, h, &xpat, wb, true);
            return render_rgb8(w, h, |y, out| {
                let row = &planes[y * w..(y + 1) * w];
                for (x, &lin) in row.iter().enumerate() {
                    write_srgb(out, x, lin, &cam_to_srgb, use_mat, lut);
                }
            });
        }
        return bilinear_from_mosaic(&mosaic, w, h, cfa, wb, cam_to_srgb);
    };
    render_rgb8(w, h, |y, out| {
        mhc_row(&mosaic, w, h, &pat, y, |x, cam_rgb| {
            write_srgb(
                out,
                x,
                recover_highlight_pixel(cam_rgb, wb),
                &cam_to_srgb,
                use_mat,
                lut,
            );
        });
    })
}

fn bilinear_from_mosaic(
    mosaic: &[f32],
    w: usize,
    h: usize,
    cfa: &CFA,
    wb: [f32; 4],
    cam_to_srgb: [[f32; 3]; 3],
) -> Result<RgbImage, String> {
    let (lut, use_mat) = (srgb_lut(), cam_to_srgb != IDENTITY_3X3);
    let mut norm = mosaic.to_vec();
    norm.par_chunks_mut(w).enumerate().for_each(|(y, row)| {
        for (x, v) in row.iter_mut().enumerate() {
            *v = (*v * wb[cfa.color_at(y, x).min(3)]).clamp(0.0, 1.0);
        }
    });
    let (w_max, h_max) = (w - 1, h - 1);
    render_rgb8(w, h, |y, out| {
        for x in 0..w {
            let (own, own_val) = (cfa_rgb(cfa.color_at(y, x)), norm[y * w + x]);
            let (mut sums, mut cnts) = ([0.0_f32; 3], [0_u32; 3]);
            for ny in y.saturating_sub(1)..=(y + 1).min(h_max) {
                for nx in x.saturating_sub(1)..=(x + 1).min(w_max) {
                    let c = cfa_rgb(cfa.color_at(ny, nx));
                    sums[c] += norm[ny * w + nx];
                    cnts[c] += 1;
                }
            }
            let lin = [0, 1, 2].map(|c| {
                if c == own {
                    own_val
                } else if cnts[c] > 0 {
                    sums[c] / cnts[c] as f32
                } else {
                    own_val
                }
            });
            write_srgb(out, x, lin, &cam_to_srgb, use_mat, lut);
        }
    })
}

/// Legacy 3×3 bilinear Bayer demosaicing on a floating-point CFA buffer.
pub fn demosaic_bayer_bilinear(
    samples: &[f32],
    w: usize,
    h: usize,
    cfa: &CFA,
    bl: [f32; 4],
    wl: [f32; 4],
    wb: [f32; 4],
) -> Result<RgbImage, String> {
    let mosaic = normalize_mosaic(samples, w, h, Some(cfa), bl, wl)?;
    bilinear_from_mosaic(&mosaic, w, h, cfa, normalize_wb_coeffs(wb), IDENTITY_3X3)
}

/// Legacy 3×3 bilinear helper for 12/14/16-bit Bayer CFA buffers.
pub fn demosaic_u16_bayer_bilinear(
    raw: &[u16],
    w: usize,
    h: usize,
    cfa_pattern: &str,
    bl: [u16; 4],
    wl: [u16; 4],
    wb: [f32; 4],
) -> Result<RgbImage, String> {
    let cfa = parse_cfa(cfa_pattern)?;
    let samples: Vec<f32> = raw.iter().map(|&v| v as f32).collect();
    demosaic_bayer_bilinear(
        &samples,
        w,
        h,
        &cfa,
        bl.map(|v| v as f32),
        wl.map(|v| v as f32),
        wb,
    )
}

#[cfg(test)]
mod xtrans_tests {
    use super::*;

    const FUJI_XTRANS_6X6: &str = "GBGGRGRGRBGBGBGGRGGRGGBGBGBRGRGRGGBG";

    fn naive_bilinear_xtrans_linear(
        mosaic: &[f32],
        w: usize,
        h: usize,
        cfa: &CFA,
    ) -> Vec<[f32; 3]> {
        let (w_max, h_max) = (w - 1, h - 1);
        let mut out = vec![[0.0_f32; 3]; w * h];
        for y in 0..h {
            for x in 0..w {
                let (own, own_val) = (cfa_rgb(cfa.color_at(y, x)), mosaic[y * w + x]);
                let (mut sums, mut cnts) = ([0.0_f32; 3], [0u32; 3]);
                for ny in y.saturating_sub(1)..=(y + 1).min(h_max) {
                    for nx in x.saturating_sub(1)..=(x + 1).min(w_max) {
                        let c = cfa_rgb(cfa.color_at(ny, nx));
                        sums[c] += mosaic[ny * w + nx];
                        cnts[c] += 1;
                    }
                }
                out[y * w + x] = [0, 1, 2].map(|c| {
                    if c == own {
                        own_val
                    } else if cnts[c] > 0 {
                        sums[c] / cnts[c] as f32
                    } else {
                        own_val
                    }
                });
            }
        }
        out
    }

    #[test]
    fn test_sprint4_fuji_xtrans_6x6_directional_edge_aware_beats_bilinear() {
        let cfa = parse_cfa(FUJI_XTRANS_6X6).expect("valid 6x6 X-Trans CFA");
        assert_eq!((cfa.width, cfa.height), (6, 6));
        let (w, h) = (60usize, 60usize);

        // 1. Sharp vertical achromatic step edge (x < 30 => 0.10, x >= 30 => 0.90)
        let mut step_samples = vec![0.0_f32; w * h];
        for y in 0..h {
            for x in 0..w {
                step_samples[y * w + x] = if x < 30 { 0.10 } else { 0.90 };
            }
        }

        let dir_lin = demosaic_xtrans_f32_linear(
            &step_samples,
            w,
            h,
            &cfa,
            [0.0; 4],
            [1.0; 4],
            [1.0; 4],
            IDENTITY_3X3,
        )
        .expect("X-Trans directional f32_linear");
        let dir_u16 = demosaic_xtrans(
            &step_samples,
            w,
            h,
            &cfa,
            [0.0; 4],
            [1.0; 4],
            [1.0; 4],
            IDENTITY_3X3,
        )
        .expect("X-Trans directional rgb16");
        let auto_u16 = demosaic_bayer_with_matrix_rgb16(
            &step_samples,
            w,
            h,
            Some(&cfa),
            [0.0; 4],
            [1.0; 4],
            [1.0; 4],
            IDENTITY_3X3,
        )
        .expect("auto-dispatch X-Trans rgb16");
        assert_eq!(
            dir_u16.as_raw(),
            auto_u16.as_raw(),
            "demosaic_bayer_with_matrix_rgb16 must dispatch 6x6 X-Trans to directional demosaic"
        );

        let bil = naive_bilinear_xtrans_linear(&step_samples, w, h, &cfa);

        let mut dir_edge_step = 0.0_f32;
        let mut bil_edge_step = 0.0_f32;
        let mut dir_zipper = 0.0_f32;
        let mut bil_zipper = 0.0_f32;
        let mut count = 0.0_f32;
        for y in 6..(h - 6) {
            let l_dir = (y * w + 29) * 3;
            let r_dir = (y * w + 30) * 3;
            let lum_l_dir = (dir_lin[l_dir] + dir_lin[l_dir + 1] + dir_lin[l_dir + 2]) / 3.0;
            let lum_r_dir = (dir_lin[r_dir] + dir_lin[r_dir + 1] + dir_lin[r_dir + 2]) / 3.0;
            dir_edge_step += (lum_r_dir - lum_l_dir).abs();

            let bl = bil[y * w + 29];
            let br = bil[y * w + 30];
            let lum_l_bil = (bl[0] + bl[1] + bl[2]) / 3.0;
            let lum_r_bil = (br[0] + br[1] + br[2]) / 3.0;
            bil_edge_step += (lum_r_bil - lum_l_bil).abs();

            for x in 28..=31 {
                let o = (y * w + x) * 3;
                let fc_dir = (dir_lin[o] - dir_lin[o + 1])
                    .abs()
                    .max((dir_lin[o + 2] - dir_lin[o + 1]).abs());
                let bp = bil[y * w + x];
                let fc_bil = (bp[0] - bp[1]).abs().max((bp[2] - bp[1]).abs());
                dir_zipper += fc_dir;
                bil_zipper += fc_bil;
            }
            count += 1.0;
        }
        let dir_sharp = dir_edge_step / count;
        let bil_sharp = bil_edge_step / count;
        let dir_false_color = dir_zipper / (count * 4.0);
        let bil_false_color = bil_zipper / (count * 4.0);

        assert!(
            dir_sharp > bil_sharp + 0.15 && dir_sharp > 0.72,
            "Directional X-Trans step edge must be markedly sharper than bilinear (dir={dir_sharp:.4} vs bil={bil_sharp:.4})"
        );
        assert!(
            dir_false_color < 0.01 && dir_false_color < bil_false_color * 0.1,
            "Directional X-Trans false-color zippering ({dir_false_color:.5}) must be < 10x lower than bilinear ({bil_false_color:.5})"
        );

        // 2. Fine 2px vertical grating ((x/2) % 2 == 0 => 0.10, else 0.90)
        let mut grating = vec![0.0_f32; w * h];
        for y in 0..h {
            for x in 0..w {
                grating[y * w + x] = if (x / 2) % 2 == 0 { 0.10 } else { 0.90 };
            }
        }
        let g_dir = demosaic_bayer_with_matrix_f32_linear(
            &grating,
            w,
            h,
            Some(&cfa),
            [0.0; 4],
            [1.0; 4],
            [1.0; 4],
            IDENTITY_3X3,
        )
        .expect("X-Trans grating f32_linear");
        let g_bil = naive_bilinear_xtrans_linear(&grating, w, h, &cfa);

        let mut dir_g_contrast = 0.0_f32;
        let mut bil_g_contrast = 0.0_f32;
        let mut dir_g_zipper = 0.0_f32;
        let mut bil_g_zipper = 0.0_f32;
        let mut g_cnt = 0.0_f32;
        for y in 6..(h - 6) {
            for x in 6..(w - 6) {
                let o = (y * w + x) * 3;
                let dir_l = (g_dir[o] + g_dir[o + 1] + g_dir[o + 2]) / 3.0;
                let bil_p = g_bil[y * w + x];
                let bil_l = (bil_p[0] + bil_p[1] + bil_p[2]) / 3.0;
                dir_g_contrast += (dir_l - 0.50).abs();
                bil_g_contrast += (bil_l - 0.50).abs();
                dir_g_zipper += (g_dir[o] - g_dir[o + 1])
                    .abs()
                    .max((g_dir[o + 2] - g_dir[o + 1]).abs());
                bil_g_zipper += (bil_p[0] - bil_p[1]).abs().max((bil_p[2] - bil_p[1]).abs());
                g_cnt += 1.0;
            }
        }
        dir_g_contrast /= g_cnt;
        bil_g_contrast /= g_cnt;
        dir_g_zipper /= g_cnt;
        bil_g_zipper /= g_cnt;

        assert!(
            dir_g_contrast > bil_g_contrast * 1.4 && dir_g_contrast > 0.35,
            "Directional X-Trans grating contrast ({dir_g_contrast:.4}) must markedly beat bilinear ({bil_g_contrast:.4})"
        );
        assert!(
            dir_g_zipper < 0.01 && dir_g_zipper < bil_g_zipper * 0.1,
            "Directional X-Trans grating false-color ({dir_g_zipper:.5}) must beat bilinear ({bil_g_zipper:.5}) by >10x"
        );

        // 3. Unclamped linear HDR highlight headroom (> 1.0) preserved in f32_linear path
        let hdr_samples = vec![1.75_f32; w * h];
        let hdr_out = demosaic_xtrans_f32_linear(
            &hdr_samples,
            w,
            h,
            &cfa,
            [0.0; 4],
            [1.0; 4],
            [1.0; 4],
            IDENTITY_3X3,
        )
        .expect("HDR X-Trans linear");
        let mid = (30 * w + 30) * 3;
        assert!(
            (hdr_out[mid] - 1.75).abs() < 1e-4
                && (hdr_out[mid + 1] - 1.75).abs() < 1e-4
                && (hdr_out[mid + 2] - 1.75).abs() < 1e-4,
            "X-Trans f32_linear must preserve unclamped >1.0 HDR headroom, got ({:.4},{:.4},{:.4})",
            hdr_out[mid],
            hdr_out[mid + 1],
            hdr_out[mid + 2]
        );
    }

    #[test]
    fn test_bayer_2x2_spatial_black_white_indexing_all_four_cells() {
        // Distinct black and white levels for every single 2×2 Bayer cell:
        // cell 0 = (0,0) R, cell 1 = (0,1) Gr, cell 2 = (1,0) Gb, cell 3 = (1,1) B
        // Previously, `cfa.color_at(y, x)` mapped B to index 2 and NEVER read index 3!
        let cfa = parse_cfa("RGGB").expect("RGGB");
        let (w, h) = (16usize, 16usize);
        let bl = [100.0_f32, 300.0, 700.0, 1500.0];
        let wl = [10100.0_f32, 10300.0, 10700.0, 11500.0]; // span = 10000 for every cell

        // Populate every photosite so that `(sample - bl[cell]) / (wl[cell] - bl[cell]) == 0.50`
        // for all 4 spatial cells (0, 1, 2, 3).
        let mut samples = vec![0.0_f32; w * h];
        for y in 0..h {
            for x in 0..w {
                let cell = ((y & 1) << 1) | (x & 1);
                samples[y * w + x] = bl[cell] + 0.50 * (wl[cell] - bl[cell]);
            }
        }

        // 1. normalize_mosaic must yield exact 0.50 at every cell including cell 2 (Gb) & cell 3 (B)
        let mosaic = normalize_mosaic(&samples, w, h, Some(&cfa), bl, wl).expect("normalize_mosaic");
        for y in 0..h {
            for x in 0..w {
                let v = mosaic[y * w + x];
                assert!(
                    (v - 0.50).abs() < 1e-5,
                    "Cell ({},{}) [idx {}] must normalize to 0.50, got {}",
                    x,
                    y,
                    ((y & 1) << 1) | (x & 1),
                    v
                );
            }
        }

        // 2. demosaic_bayer_mhc_linear must produce neutral [0.50, 0.50, 0.50] at interior pixels
        let mhc = demosaic_bayer_mhc_linear(&samples, w, h, &cfa, bl, wl).expect("mhc");
        let mid_px = mhc[8 * w + 8];
        for c in 0..3 {
            assert!(
                (mid_px[c] - 0.50).abs() < 1e-4,
                "MHC channel {} must be 0.50 with 2x2 spatial bl/wl, got {:?}",
                c,
                mid_px
            );
        }

        // 3. demosaic_bayer_streaming_rows must match bit-identically with 2x2 spatial bl/wl
        let crop = CropRect {
            x: 2,
            y: 2,
            w: w - 4,
            h: h - 4,
        };
        let mut streamed = vec![[0.0_f32; 3]; crop.w * crop.h];
        demosaic_bayer_streaming_rows(
            &samples,
            w,
            h,
            crop,
            &cfa,
            bl,
            wl,
            [1.0; 4],
            IDENTITY_3X3,
            |ox, oy, lin| {
                streamed[oy * crop.w + ox] = lin;
            },
        )
        .expect("streaming MHC must succeed");
        for (i, px) in streamed.iter().enumerate() {
            for c in 0..3 {
                assert!(
                    (px[c] - 0.50).abs() < 1e-4,
                    "Streaming MHC pixel {} ch {} must be 0.50 with 2x2 spatial bl/wl, got {:?}",
                    i,
                    c,
                    px
                );
            }
        }
    }
}
