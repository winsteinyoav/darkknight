//! Half-resolution 2×2 Bayer super-pixel debayer directly from sensor samples into RGBA8.
//! Designed for iPhone / low-RAM mobile browsers (~130 MB peak WASM heap on 25 MP CR3).

use rawler::rawimage::RawPhotometricInterpretation;
use rawler::RawImage;

use crate::raw::color_matrix::{apply_matrix_3x3, linear_to_srgb_u8, srgb_lut, IDENTITY_3X3};
use crate::raw::demosaic::{CropRect, RawSample};
use crate::raw::highlight_recovery::{normalize_wb_coeffs, recover_highlight_pixel};

pub fn half_res_superpixel_rgba8<S: RawSample>(
    raw: &RawImage,
    samples: &[S],
    crop: CropRect,
    bl: [f32; 4],
    wl: [f32; 4],
    wb: [f32; 4],
    cam_to_srgb: [[f32; 3]; 3],
) -> Option<(Vec<u8>, u32, u32)> {
    let RawPhotometricInterpretation::Cfa(cfg) = &raw.photometric else {
        return None;
    };
    let cfa = &cfg.cfa;
    if raw.cpp != 1 || cfa.width != 2 || cfa.height != 2 {
        return None;
    }
    let (w, h) = (raw.width, raw.height);
    if samples.len() < w.saturating_mul(h) || crop.w < 2 || crop.h < 2 {
        return None;
    }
    let (ox, oy) = (crop.x & !1, crop.y & !1);
    let (hw, hh) = (crop.w / 2, crop.h / 2);
    if hw == 0 || hh == 0 {
        return None;
    }
    let cfa_idx = [
        [cfa.color_at(0, 0).min(3), cfa.color_at(0, 1).min(3)],
        [cfa.color_at(1, 0).min(3), cfa.color_at(1, 1).min(3)],
    ];
    let inv = [0, 1, 2, 3].map(|c| 1.0 / (wl[c] - bl[c]).max(1.0));
    let wbn = normalize_wb_coeffs(wb);
    let lut = srgb_lut();
    let use_mat = cam_to_srgb != IDENTITY_3X3;

    let mut out = vec![255u8; hw * hh * 4];
    for y in 0..hh {
        let sy = oy + y * 2;
        if sy + 1 >= h {
            break;
        }
        let row0 = &samples[sy * w..(sy + 1) * w];
        let row1 = &samples[(sy + 1) * w..(sy + 2) * w];
        let c0 = cfa_idx[sy & 1];
        let c1 = cfa_idx[(sy + 1) & 1];

        for x in 0..hw {
            let sx = ox + x * 2;
            if sx + 1 >= w {
                break;
            }
            let mut rgb = [0.0_f32; 3];
            let mut g_n = 0.0_f32;
            let quad = [
                (c0[sx & 1], row0[sx].to_f32()),
                (c0[(sx + 1) & 1], row0[sx + 1].to_f32()),
                (c1[sx & 1], row1[sx].to_f32()),
                (c1[(sx + 1) & 1], row1[sx + 1].to_f32()),
            ];
            for (c, v) in quad {
                let n = ((v - bl[c]) * inv[c]).max(0.0);
                let ch = match c {
                    0 => 0,
                    2 => 2,
                    _ => 1,
                };
                if ch == 1 {
                    g_n += 1.0;
                }
                rgb[ch] += n;
            }
            if g_n > 0.0 {
                rgb[1] /= g_n;
            }
            let mut lin = recover_highlight_pixel(rgb, wbn);
            if use_mat {
                lin = apply_matrix_3x3(&cam_to_srgb, lin);
            }
            let o = (y * hw + x) * 4;
            out[o] = linear_to_srgb_u8(lut, lin[0]);
            out[o + 1] = linear_to_srgb_u8(lut, lin[1]);
            out[o + 2] = linear_to_srgb_u8(lut, lin[2]);
            out[o + 3] = 255;
        }
    }
    Some((out, hw as u32, hh as u32))
}

