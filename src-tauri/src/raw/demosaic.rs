use image::{ImageBuffer, Rgb, RgbImage};
use rawler::CFA;
use rayon::prelude::*;

pub use super::color_matrix::{linear_to_srgb, IDENTITY_3X3};
pub use super::highlight_recovery::normalize_wb_coeffs;

use super::color_matrix::{apply_matrix_3x3, linear_to_srgb_u8, srgb_lut};
use super::highlight_recovery::recover_highlight_pixel;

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
    let inv = [0, 1, 2, 3].map(|c| 1.0 / (wl[c] - bl[c]).max(1.0));
    let active = cfa.filter(|c| c.width > 0 && c.height > 0);
    let bayer = active.filter(|c| c.width == 2 && c.height == 2).map(|b| {
        [
            [b.color_at(0, 0).min(3), b.color_at(0, 1).min(3)],
            [b.color_at(1, 0).min(3), b.color_at(1, 1).min(3)],
        ]
    });
    let mut mosaic = vec![0.0_f32; expected];
    mosaic.par_chunks_mut(w).enumerate().for_each(|(y, dst)| {
        let src = &samples[y * w..(y + 1) * w];
        for (x, slot) in dst.iter_mut().enumerate() {
            let c = match bayer {
                Some(m) => m[y & 1][x & 1],
                None => active.map_or(1, |cf| cf.color_at(y, x).min(3)),
            };
            *slot = if src[x].is_finite() {
                ((src[x] - bl[c]) * inv[c]).max(0.0)
            } else {
                0.0
            };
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
fn linear_to_srgb_u16(v: f32) -> u16 {
    (linear_to_srgb(v).clamp(0.0, 1.0) * 65_535.0 + 0.5) as u16
}

#[inline(always)]
fn write_srgb16(out: &mut [u16], x: usize, mut lin: [f32; 3], mat: &[[f32; 3]; 3], use_mat: bool) {
    if use_mat {
        lin = apply_matrix_3x3(mat, lin);
    }
    let o = x * 3;
    out[o] = linear_to_srgb_u16(lin[0]);
    out[o + 1] = linear_to_srgb_u16(lin[1]);
    out[o + 2] = linear_to_srgb_u16(lin[2]);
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
    let (wb, use_mat) = (normalize_wb_coeffs(wb_coeffs), cam_to_srgb != IDENTITY_3X3);
    let Some(cfa) = active else {
        return render_rgb16(w, h, |y, out| {
            for x in 0..w {
                let v = linear_to_srgb_u16(mosaic[y * w + x]);
                out[x * 3..x * 3 + 3].copy_from_slice(&[v, v, v]);
            }
        });
    };
    let Some(pat) = bayer_2x2(cfa) else {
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
                write_srgb16(out, x, lin, &cam_to_srgb, use_mat);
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
            );
        });
    })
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
