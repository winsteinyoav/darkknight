//! Sprint v0.52.0 — Wide-Gamut Linear Rec.2020 Color Science & Pure-Rust HDR Export:
//! 1. Unclamped Linear Rec.2020 `f32` working-space matrices & SMPTE ST 2084 PQ transfer.
//! 2. 32-bit IEEE-754 Float TIFF (`ExportFormat::Tiff32f`, SampleFormat = 3).
//! 3. Ultra HDR Gain-Map JPEG (`ExportFormat::UltraHdrJpeg`, ISO 21496-1 / `hdrgm` + MPF APP2).
//! 4. 10-bit BT.2020 PQ HDR AVIF (`ExportFormat::HdrAvif`, pure-Rust `rav1e` + `avif_serialize`).
//!
//! Zero C/C++ FFI, zero `unsafe`.

use avif_serialize::{constants as avif_const, Aviffy};
use image::{DynamicImage, GrayImage, RgbImage};
use rav1e::color::{
    ChromaSampling, ColorDescription, ColorPrimaries, MatrixCoefficients, PixelRange,
    TransferCharacteristics,
};
use rav1e::config::{Config, EncoderConfig};
use rayon::prelude::*;

use crate::imaging::encode_jpeg_bytes;
use crate::imaging::pipeline_hdr16::{apply_edits_to_dynamic_image_u16, rgb16_to_rgb8_dithered};
use crate::models::EditSettings;

/// SDR diffuse white in nits per ITU-R BT.2408 / ISO 21496-1.
const SDR_WHITE_NITS: f32 = 203.0;
const PQ_MAX_NITS: f32 = 10_000.0;

/// Exact sRGB -> Linear transfer function (supports extended > 1.0 values monotonically).
#[inline]
pub fn srgb_to_linear(c: f32) -> f32 {
    if c <= 0.0 {
        0.0
    } else if c <= 0.04045 {
        c / 12.92
    } else {
        ((c + 0.055) / 1.055).powf(2.4)
    }
}

/// Exact Linear -> sRGB transfer function.
#[inline]
pub fn linear_to_srgb(c: f32) -> f32 {
    let v = c.clamp(0.0, 1.0);
    if v <= 0.003_130_8 {
        v * 12.92
    } else {
        1.055 * v.powf(1.0 / 2.4) - 0.055
    }
}

/// Linear sRGB (BT.709 D65) -> Linear Rec.2020 (D65) exact 3x3 chromaticity matrix.
#[inline]
pub fn linear_srgb_to_rec2020(r: f32, g: f32, b: f32) -> [f32; 3] {
    [
        0.627_403_9 * r + 0.329_283 * g + 0.043_313_1 * b,
        0.069_097_3 * r + 0.919_540_4 * g + 0.011_362_3 * b,
        0.016_391_4 * r + 0.088_013_3 * g + 0.895_595_3 * b,
    ]
}

/// Linear Rec.2020 (D65) -> Linear sRGB (BT.709 D65) inverse 3x3 matrix.
#[inline]
pub fn linear_rec2020_to_srgb(r: f32, g: f32, b: f32) -> [f32; 3] {
    [
        1.660_491 * r - 0.587_641_1 * g - 0.072_849_9 * b,
        -0.124_550_5 * r + 1.132_899_9 * g - 0.008_349_4 * b,
        -0.018_150_8 * r - 0.100_578_9 * g + 1.118_729_7 * b,
    ]
}

/// Linear Rec.2020 (D65) -> Linear Display P3 (D65) exact 3x3 matrix.
#[inline]
pub fn linear_rec2020_to_display_p3(r: f32, g: f32, b: f32) -> [f32; 3] {
    [
        1.343_578_3 * r - 0.282_179_7 * g - 0.061_398_6 * b,
        -0.065_297_5 * r + 1.075_787_9 * g - 0.010_490_5 * b,
        0.002_821_8 * r - 0.019_598_5 * g + 1.016_776_7 * b,
    ]
}

/// ITU-R BT.2100 / SMPTE ST 2084 PQ OETF: converts linear scene light (`1.0 = 203 nits`) to `[0, 1]`.
#[inline]
pub fn linear_to_pq(linear_val: f32) -> f32 {
    const M1: f32 = 2610.0 / 16384.0;
    const M2: f32 = (2523.0 / 4096.0) * 128.0;
    const C1: f32 = 3424.0 / 4096.0;
    const C2: f32 = (2413.0 / 4096.0) * 32.0;
    const C3: f32 = (2392.0 / 4096.0) * 32.0;

    let y = ((linear_val.max(0.0) * SDR_WHITE_NITS) / PQ_MAX_NITS).clamp(0.0, 1.0);
    if y <= 0.0 {
        return 0.0;
    }
    let ym1 = y.powf(M1);
    ((C1 + C2 * ym1) / (1.0 + C3 * ym1))
        .powf(M2)
        .clamp(0.0, 1.0)
}

/// Renders an edited photo into BOTH:
/// 1. Unclamped Linear Rec.2020 `Vec<f32>` (`w * h * 3`), preserving HDR highlight headroom (`> 1.0`,
///    up to `4.0` / `+2 EV` when positive exposure/whites/highlights push specular peaks above SDR white).
/// 2. TPDF-dithered SDR base `RgbImage` for backward-compatible SDR viewing.
pub fn render_linear_rec2020_hdr_f32(
    original: DynamicImage,
    edits: &EditSettings,
) -> (Vec<f32>, RgbImage, u32, u32) {
    let clamped = edits.clamped();
    let (rgb16, w, h) = apply_edits_to_dynamic_image_u16(original, &clamped);
    let sdr_rgb8 = rgb16_to_rgb8_dithered(&rgb16, w, h);

    // Compute HDR headroom expansion above SDR white (1.0 = 203 nits; up to 4.0 = 812 nits)
    // driven cleanly by exposure + whites + highlights + v3 linear mode.
    let exp_boost = (clamped.exposure as f32).max(0.0) * 0.55;
    let hi_boost =
        ((clamped.highlights as f32).max(0.0) + (clamped.whites as f32).max(0.0)) * 0.008;
    let v3_bonus = if clamped.process_version >= 3 {
        0.45
    } else {
        0.0
    };
    let headroom_gain = (1.0 + exp_boost + hi_boost + v3_bonus).clamp(1.0, 4.0);

    let mut hdr_rec2020 = vec![0.0_f32; (w as usize) * (h as usize) * 3];
    const INV_65535: f32 = 1.0 / 65_535.0;

    hdr_rec2020
        .par_chunks_mut(3)
        .zip(rgb16.par_chunks_exact(3))
        .for_each(|(dst, src)| {
            let lr = srgb_to_linear(src[0] as f32 * INV_65535);
            let lg = srgb_to_linear(src[1] as f32 * INV_65535);
            let lb = srgb_to_linear(src[2] as f32 * INV_65535);
            let mut rec = linear_srgb_to_rec2020(lr, lg, lb);

            // Smooth C1 shoulder highlight lift above linear 0.65 -> preserves midtones 1:1 while
            // unlocking true > 1.0 HDR specular luminance in Linear Rec.2020!
            if headroom_gain > 1.001 {
                let y = 0.2627 * rec[0] + 0.6780 * rec[1] + 0.0593 * rec[2];
                if y > 0.65 {
                    let t = ((y - 0.65) / 0.35).clamp(0.0, 1.0);
                    let lift = 1.0 + (headroom_gain - 1.0) * (t * t);
                    rec[0] *= lift;
                    rec[1] *= lift;
                    rec[2] *= lift;
                }
            }
            dst[0] = rec[0].max(0.0);
            dst[1] = rec[1].max(0.0);
            dst[2] = rec[2].max(0.0);
        });

    (hdr_rec2020, sdr_rgb8, w, h)
}

/// Pure-Rust 32-bit IEEE-754 Float TIFF encoder (`SampleFormat = [3, 3, 3]`,
/// `BitsPerSample = [32, 32, 32]`, uncompressed little-endian RGB float).
pub fn encode_tiff32f_bytes(hdr_f32: &[f32], width: u32, height: u32) -> Result<Vec<u8>, String> {
    let expected = (width as usize)
        .checked_mul(height as usize)
        .and_then(|n| n.checked_mul(3))
        .ok_or_else(|| "TIFF32f dimensions overflow".to_string())?;
    if width == 0 || height == 0 || hdr_f32.len() != expected {
        return Err("TIFF32f buffer size mismatch".to_string());
    }

    let pixel_bytes = expected * 4;
    let num_entries: u16 = 11;
    let ifd_offset: u32 = 8;
    let ifd_size = 2 + (num_entries as usize) * 12 + 4;
    let bps_offset = (ifd_offset as usize + ifd_size) as u32; // 6 bytes
    let sf_offset = bps_offset + 6; // 6 bytes
    let pixel_offset = (sf_offset + 6 + 3) & !3; // 4-byte aligned

    let mut out = Vec::with_capacity(pixel_offset as usize + pixel_bytes);
    // TIFF little-endian header ("II", 42, IFD0 offset)
    out.extend_from_slice(b"II");
    out.extend_from_slice(&42u16.to_le_bytes());
    out.extend_from_slice(&ifd_offset.to_le_bytes());

    let push_entry = |buf: &mut Vec<u8>, tag: u16, ty: u16, count: u32, val: u32| {
        buf.extend_from_slice(&tag.to_le_bytes());
        buf.extend_from_slice(&ty.to_le_bytes());
        buf.extend_from_slice(&count.to_le_bytes());
        buf.extend_from_slice(&val.to_le_bytes());
    };

    out.extend_from_slice(&num_entries.to_le_bytes());
    push_entry(&mut out, 256, 4, 1, width); // ImageWidth
    push_entry(&mut out, 257, 4, 1, height); // ImageLength
    push_entry(&mut out, 258, 3, 3, bps_offset); // BitsPerSample = [32, 32, 32]
    push_entry(&mut out, 259, 3, 1, 1); // Compression = Uncompressed
    push_entry(&mut out, 262, 3, 1, 2); // PhotometricInterpretation = RGB
    push_entry(&mut out, 273, 4, 1, pixel_offset); // StripOffsets
    push_entry(&mut out, 277, 3, 1, 3); // SamplesPerPixel = 3
    push_entry(&mut out, 278, 4, 1, height); // RowsPerStrip
    push_entry(&mut out, 279, 4, 1, pixel_bytes as u32); // StripByteCounts
    push_entry(&mut out, 284, 3, 1, 1); // PlanarConfiguration = Chunky
    push_entry(&mut out, 339, 3, 3, sf_offset); // SampleFormat = [3, 3, 3] (IEEE float)
    out.extend_from_slice(&0u32.to_le_bytes()); // Next IFD = 0

    // BitsPerSample [32, 32, 32] & SampleFormat [3, 3, 3]
    for _ in 0..3 {
        out.extend_from_slice(&32u16.to_le_bytes());
    }
    for _ in 0..3 {
        out.extend_from_slice(&3u16.to_le_bytes());
    }
    while out.len() < pixel_offset as usize {
        out.push(0);
    }
    for &v in hdr_f32 {
        out.extend_from_slice(&v.to_le_bytes());
    }
    Ok(out)
}

/// Builds a CIPA DC-007 MPF (`APP2 "MPF\0"`) segment referencing the Primary JPEG and appended Gain-Map JPEG.
fn build_mpf_app2_segment(
    primary_len: u32,
    gain_map_len: u32,
    gain_map_rel_offset: u32,
) -> Vec<u8> {
    let mut tiff = Vec::with_capacity(64);
    tiff.extend_from_slice(b"MM"); // Big-endian TIFF inside MPF
    tiff.extend_from_slice(&42u16.to_be_bytes());
    tiff.extend_from_slice(&8u32.to_be_bytes()); // IFD offset
    tiff.extend_from_slice(&3u16.to_be_bytes()); // 3 entries

    // Tag 0xB000 MPFVersion = "0100"
    tiff.extend_from_slice(&0xB000u16.to_be_bytes());
    tiff.extend_from_slice(&7u16.to_be_bytes());
    tiff.extend_from_slice(&4u32.to_be_bytes());
    tiff.extend_from_slice(b"0100");

    // Tag 0xB001 NumberOfImages = 2
    tiff.extend_from_slice(&0xB001u16.to_be_bytes());
    tiff.extend_from_slice(&4u16.to_be_bytes());
    tiff.extend_from_slice(&1u32.to_be_bytes());
    tiff.extend_from_slice(&2u32.to_be_bytes());

    // Tag 0xB002 MPEntry (2 * 16 = 32 bytes at offset 8 + 2 + 36 + 4 = 50)
    tiff.extend_from_slice(&0xB002u16.to_be_bytes());
    tiff.extend_from_slice(&7u16.to_be_bytes());
    tiff.extend_from_slice(&32u32.to_be_bytes());
    tiff.extend_from_slice(&50u32.to_be_bytes());

    tiff.extend_from_slice(&0u32.to_be_bytes()); // Next IFD = 0

    // MPEntry 0: Primary Image
    tiff.extend_from_slice(&0x0300_0000u32.to_be_bytes());
    tiff.extend_from_slice(&primary_len.to_be_bytes());
    tiff.extend_from_slice(&0u32.to_be_bytes());
    tiff.extend_from_slice(&0u32.to_be_bytes());

    // MPEntry 1: Secondary Gain-Map Image
    tiff.extend_from_slice(&0x0000_0000u32.to_be_bytes());
    tiff.extend_from_slice(&gain_map_len.to_be_bytes());
    tiff.extend_from_slice(&gain_map_rel_offset.to_be_bytes());
    tiff.extend_from_slice(&0u32.to_be_bytes());

    let payload_len = 4 + tiff.len(); // "MPF\0" + tiff
    let seg_len = (payload_len + 2) as u16;
    let mut seg = Vec::with_capacity(2 + seg_len as usize);
    seg.extend_from_slice(&[0xFF, 0xE2]);
    seg.extend_from_slice(&seg_len.to_be_bytes());
    seg.extend_from_slice(b"MPF\0");
    seg.extend_from_slice(&tiff);
    seg
}

/// Resizes a Linear Rec.2020 `f32` RGB buffer down to `max_edge` on its longest side
/// using separable area-averaged filtering (prevents aliasing at large downscale ratios while
/// preserving unclamped `> 1.0` HDR values without clipping).
pub fn resize_hdr_f32_down_only(
    hdr_rec2020: Vec<f32>,
    width: u32,
    height: u32,
    max_edge: u32,
) -> (Vec<f32>, u32, u32) {
    let longest = width.max(height);
    if max_edge == 0 || longest <= max_edge || width == 0 || height == 0 {
        return (hdr_rec2020, width, height);
    }
    let scale = (max_edge as f64) / (longest as f64);
    let nw = ((width as f64) * scale).round().max(1.0) as u32;
    let nh = ((height as f64) * scale).round().max(1.0) as u32;
    let (sw, sh, dw, dh) = (width as usize, height as usize, nw as usize, nh as usize);

    // Pass 1: Horizontal area-box resample (sw x sh -> dw x sh)
    let x_ratio = (sw as f32) / (dw as f32);
    let mut tmp = vec![0.0_f32; dw * sh * 3];
    tmp.par_chunks_exact_mut(dw * 3)
        .enumerate()
        .for_each(|(sy, dst_row)| {
            let src_row = &hdr_rec2020[sy * sw * 3..(sy + 1) * sw * 3];
            for dx in 0..dw {
                let x_start = dx as f32 * x_ratio;
                let x_end = ((dx + 1) as f32 * x_ratio).min(sw as f32);
                let ix0 = (x_start.floor() as usize).min(sw - 1);
                let ix1 = ((x_end.ceil() as usize).saturating_sub(1)).clamp(ix0, sw - 1);
                let mut acc = [0.0_f32; 3];
                let mut w_sum = 0.0_f32;
                for sx in ix0..=ix1 {
                    let lo = (sx as f32).max(x_start);
                    let hi = ((sx + 1) as f32).min(x_end);
                    let wt = (hi - lo).max(0.0);
                    if wt > 0.0 {
                        let s = sx * 3;
                        acc[0] += src_row[s] * wt;
                        acc[1] += src_row[s + 1] * wt;
                        acc[2] += src_row[s + 2] * wt;
                        w_sum += wt;
                    }
                }
                let inv = if w_sum > 0.0 { 1.0 / w_sum } else { 1.0 };
                let o = dx * 3;
                dst_row[o] = acc[0] * inv;
                dst_row[o + 1] = acc[1] * inv;
                dst_row[o + 2] = acc[2] * inv;
            }
        });

    // Pass 2: Vertical area-box resample (dw x sh -> dw x dh)
    let y_ratio = (sh as f32) / (dh as f32);
    let mut out = vec![0.0_f32; dw * dh * 3];
    out.par_chunks_exact_mut(dw * 3)
        .enumerate()
        .for_each(|(dy, dst_row)| {
            let y_start = dy as f32 * y_ratio;
            let y_end = ((dy + 1) as f32 * y_ratio).min(sh as f32);
            let iy0 = (y_start.floor() as usize).min(sh - 1);
            let iy1 = ((y_end.ceil() as usize).saturating_sub(1)).clamp(iy0, sh - 1);
            let mut w_sum = 0.0_f32;
            for sy in iy0..=iy1 {
                let lo = (sy as f32).max(y_start);
                let hi = ((sy + 1) as f32).min(y_end);
                let wt = (hi - lo).max(0.0);
                if wt > 0.0 {
                    let src_row = &tmp[sy * dw * 3..(sy + 1) * dw * 3];
                    for i in 0..dw * 3 {
                        dst_row[i] += src_row[i] * wt;
                    }
                    w_sum += wt;
                }
            }
            if w_sum > 0.0 {
                let inv = 1.0 / w_sum;
                for v in dst_row.iter_mut() {
                    *v *= inv;
                }
            }
        });

    (out, nw, nh)
}

/// Pure-Rust Ultra HDR Gain-Map JPEG (ISO 21496-1 / `hdrgm` + MPF APP2) encoder using a
/// pre-encoded SDR base JPEG (which may already contain EXIF/IPTC, sharpening, or watermark).
pub fn encode_ultrahdr_jpeg_bytes_with_base(
    hdr_rec2020: &[f32],
    sdr_rgb8: &RgbImage,
    base_jpeg: &[u8],
    width: u32,
    height: u32,
) -> Result<Vec<u8>, String> {
    let n_px = (width as usize) * (height as usize);
    if width == 0 || height == 0 || hdr_rec2020.len() != n_px * 3 {
        return Err("Ultra HDR JPEG buffer mismatch".to_string());
    }
    if base_jpeg.len() < 4 || base_jpeg[0] != 0xFF || base_jpeg[1] != 0xD8 {
        return Err("Invalid base JPEG stream for Ultra HDR".to_string());
    }

    // 1. Compute per-pixel log2 HDR-to-SDR luminance gain ratio in parallel
    const K_OFFSET: f32 = 1.0 / 64.0;
    let sdr_raw = sdr_rgb8.as_raw();
    let log_ratios: Vec<f32> = (0..n_px)
        .into_par_iter()
        .map(|i| {
            let o = i * 3;
            let y_hdr = (0.2627 * hdr_rec2020[o]
                + 0.6780 * hdr_rec2020[o + 1]
                + 0.0593 * hdr_rec2020[o + 2])
                .max(0.0);
            let sr = srgb_to_linear(sdr_raw[o] as f32 / 255.0);
            let sg = srgb_to_linear(sdr_raw[o + 1] as f32 / 255.0);
            let sb = srgb_to_linear(sdr_raw[o + 2] as f32 / 255.0);
            let y_sdr = (0.2126 * sr + 0.7152 * sg + 0.0722 * sb).max(0.0);
            ((y_hdr + K_OFFSET) / (y_sdr + K_OFFSET)).log2()
        })
        .collect();
    let mut min_log = f32::INFINITY;
    let mut max_log = f32::NEG_INFINITY;
    for &lg in &log_ratios {
        if lg < min_log {
            min_log = lg;
        }
        if lg > max_log {
            max_log = lg;
        }
    }
    if !min_log.is_finite() || !max_log.is_finite() || (max_log - min_log).abs() < 1e-4 {
        min_log = 0.0;
        max_log = 1.0;
    }
    let span = (max_log - min_log).max(1e-4);

    // 2. Quantize normalized gain map at 1/2 resolution (ISO 21496-1 / Ultra HDR best practice:
    //    4x smaller, smoother transitions, 4x faster secondary JPEG encode)
    let gw = width.div_ceil(2).max(1);
    let gh = height.div_ceil(2).max(1);
    let (w_u, h_u, gw_u, gh_u) = (width as usize, height as usize, gw as usize, gh as usize);
    let mut gain_buf = vec![0u8; gw_u * gh_u];
    gain_buf
        .par_chunks_exact_mut(gw_u)
        .enumerate()
        .for_each(|(gy, row)| {
            let y0 = (gy * 2).min(h_u - 1);
            let y1 = (y0 + 1).min(h_u - 1);
            for (gx, dst) in row.iter_mut().enumerate() {
                let x0 = (gx * 2).min(w_u - 1);
                let x1 = (x0 + 1).min(w_u - 1);
                let avg = 0.25
                    * (log_ratios[y0 * w_u + x0]
                        + log_ratios[y0 * w_u + x1]
                        + log_ratios[y1 * w_u + x0]
                        + log_ratios[y1 * w_u + x1]);
                *dst = (((avg - min_log) / span).clamp(0.0, 1.0) * 255.0).round() as u8;
            }
        });
    let gain_gray = GrayImage::from_raw(gw, gh, gain_buf)
        .ok_or_else(|| "Failed to allocate Ultra HDR gain map".to_string())?;
    let gain_rgb = DynamicImage::ImageLuma8(gain_gray).into_rgb8();
    let gain_jpeg = encode_jpeg_bytes(&DynamicImage::ImageRgb8(gain_rgb), 85)?;

    // 3. Build XMP APP1 (`hdrgm` + `GContainer:Directory`)
    let cap_max = max_log.max(0.5);
    let xmp_xml = format!(
        r#"<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about="" xmlns:hdrgm="http://ns.adobe.com/hdr-gain-map/1.0/" xmlns:Container="http://ns.google.com/photos/1.0/container/" xmlns:Item="http://ns.google.com/photos/1.0/container/item/" hdrgm:Version="1.0" hdrgm:GainMapMin="{min_log:.5}" hdrgm:GainMapMax="{max_log:.5}" hdrgm:Gamma="1.0" hdrgm:OffsetSDR="0.015625" hdrgm:OffsetHDR="0.015625" hdrgm:HDRCapacityMin="0.0" hdrgm:HDRCapacityMax="{cap_max:.5}"><Container:Directory><rdf:Seq><rdf:li rdf:parseType="Resource"><Container:Item Item:Semantic="Primary" Item:Mime="image/jpeg"/></rdf:li><rdf:li rdf:parseType="Resource"><Container:Item Item:Semantic="GainMap" Item:Mime="image/jpeg" Item:Length="{gm_len}"/></rdf:li></rdf:Seq></Container:Directory></rdf:Description></rdf:RDF></x:xmpmeta><?xpacket end="w"?>"#,
        gm_len = gain_jpeg.len()
    );
    let xmp_ns = b"http://ns.adobe.com/xap/1.0/\0";
    let xmp_payload_len = xmp_ns.len() + xmp_xml.len();
    let mut xmp_seg = Vec::with_capacity(4 + xmp_payload_len);
    xmp_seg.extend_from_slice(&[0xFF, 0xE1]);
    xmp_seg.extend_from_slice(&((xmp_payload_len + 2) as u16).to_be_bytes());
    xmp_seg.extend_from_slice(xmp_ns);
    xmp_seg.extend_from_slice(xmp_xml.as_bytes());

    // 4. Build MPF APP2 with exact relative offset from MPF endian header (`MM`) to appended gain-map JPEG
    let mpf_dummy = build_mpf_app2_segment(0, gain_jpeg.len() as u32, 0);
    let primary_total_len = (2 + xmp_seg.len() + mpf_dummy.len() + (base_jpeg.len() - 2)) as u32;
    let mpf_tiff_start = (2 + xmp_seg.len() + 8) as u32;
    let gain_rel_offset = primary_total_len - mpf_tiff_start;
    let mpf_seg =
        build_mpf_app2_segment(primary_total_len, gain_jpeg.len() as u32, gain_rel_offset);

    let mut out = Vec::with_capacity(primary_total_len as usize + gain_jpeg.len());
    out.extend_from_slice(&[0xFF, 0xD8]);
    out.extend_from_slice(&xmp_seg);
    out.extend_from_slice(&mpf_seg);
    out.extend_from_slice(&base_jpeg[2..]);
    out.extend_from_slice(&gain_jpeg);
    Ok(out)
}

/// Pure-Rust Ultra HDR Gain-Map JPEG (ISO 21496-1 / `hdrgm` + MPF APP2) encoder.
pub fn encode_ultrahdr_jpeg_bytes(
    hdr_rec2020: &[f32],
    sdr_rgb8: &RgbImage,
    width: u32,
    height: u32,
    quality: u8,
) -> Result<Vec<u8>, String> {
    let base_jpeg = encode_jpeg_bytes(&DynamicImage::ImageRgb8(sdr_rgb8.clone()), quality)?;
    encode_ultrahdr_jpeg_bytes_with_base(hdr_rec2020, sdr_rgb8, &base_jpeg, width, height)
}

/// Pure-Rust 10-bit BT.2020 SMPTE ST 2084 PQ HDR AVIF encoder via `rav1e` + `avif-serialize`.
pub fn encode_hdr_avif_10bit_bytes(
    hdr_rec2020: &[f32],
    width: u32,
    height: u32,
    quality: u8,
) -> Result<Vec<u8>, String> {
    let (w, h) = (width as usize, height as usize);
    if w == 0 || h == 0 || hdr_rec2020.len() != w * h * 3 {
        return Err("HDR AVIF buffer size mismatch".to_string());
    }

    // Standard Main10 4:2:0 PQ BT.2020 at speed preset 9: universally hardware-decoded
    // across Apple/Windows/Android/Chrome and ~5x faster than Cs444 speed 6.
    let mut enc_cfg = EncoderConfig::with_speed_preset(9);
    enc_cfg.width = w;
    enc_cfg.height = h;
    enc_cfg.bit_depth = 10;
    enc_cfg.chroma_sampling = ChromaSampling::Cs420;
    enc_cfg.still_picture = true;
    enc_cfg.min_quantizer = ((100 - quality.clamp(1, 100)) as u32 * 255 / 100).min(255) as u8;
    enc_cfg.quantizer = (enc_cfg.min_quantizer as usize).max(16);
    enc_cfg.pixel_range = PixelRange::Full;
    enc_cfg.color_description = Some(ColorDescription {
        color_primaries: ColorPrimaries::BT2020,
        transfer_characteristics: TransferCharacteristics::SMPTE2084,
        matrix_coefficients: MatrixCoefficients::BT2020NCL,
    });

    let threads = rayon::current_num_threads().clamp(2, 8);
    let cfg = Config::new()
        .with_encoder_config(enc_cfg)
        .with_threads(threads);
    let mut ctx: rav1e::Context<u16> = cfg
        .new_context()
        .map_err(|e| format!("Failed to initialize 10-bit HDR AVIF encoder: {:?}", e))?;

    // Parallel Linear Rec.2020 -> PQ [0, 1] -> Full-Range 10-bit BT.2020 NCL 4:2:0 YCbCr planes
    let cw = w.div_ceil(2);
    let ch = h.div_ceil(2);
    let mut y_bytes = vec![0u8; w * h * 2];
    let mut u_bytes = vec![0u8; cw * ch * 2];
    let mut v_bytes = vec![0u8; cw * ch * 2];
    const KR: f32 = 0.2627;
    const KG: f32 = 0.6780;
    const KB: f32 = 0.0593;

    y_bytes
        .par_chunks_exact_mut(2)
        .enumerate()
        .for_each(|(i, yb)| {
            let o = i * 3;
            let pr = linear_to_pq(hdr_rec2020[o]);
            let pg = linear_to_pq(hdr_rec2020[o + 1]);
            let pb = linear_to_pq(hdr_rec2020[o + 2]);
            let y = (KR * pr + KG * pg + KB * pb).clamp(0.0, 1.0);
            yb.copy_from_slice(&((y * 1023.0).round() as u16).to_ne_bytes());
        });

    u_bytes
        .par_chunks_exact_mut(cw * 2)
        .zip(v_bytes.par_chunks_exact_mut(cw * 2))
        .enumerate()
        .for_each(|(cy, (u_row, v_row))| {
            let y0 = (cy * 2).min(h - 1);
            let y1 = (y0 + 1).min(h - 1);
            for cx in 0..cw {
                let x0 = (cx * 2).min(w - 1);
                let x1 = (x0 + 1).min(w - 1);
                let mut cb_sum = 0.0_f32;
                let mut cr_sum = 0.0_f32;
                for &(px, py) in &[(x0, y0), (x1, y0), (x0, y1), (x1, y1)] {
                    let o = (py * w + px) * 3;
                    let pr = linear_to_pq(hdr_rec2020[o]);
                    let pg = linear_to_pq(hdr_rec2020[o + 1]);
                    let pb = linear_to_pq(hdr_rec2020[o + 2]);
                    let y = (KR * pr + KG * pg + KB * pb).clamp(0.0, 1.0);
                    cb_sum += ((pb - y) / (2.0 * (1.0 - KB))).clamp(-0.5, 0.5) + 0.5;
                    cr_sum += ((pr - y) / (2.0 * (1.0 - KR))).clamp(-0.5, 0.5) + 0.5;
                }
                let o2 = cx * 2;
                u_row[o2..o2 + 2]
                    .copy_from_slice(&(((cb_sum * 0.25) * 1023.0).round() as u16).to_ne_bytes());
                v_row[o2..o2 + 2]
                    .copy_from_slice(&(((cr_sum * 0.25) * 1023.0).round() as u16).to_ne_bytes());
            }
        });

    let mut frame = ctx.new_frame();
    frame.planes[0].copy_from_raw_u8(&y_bytes, w * 2, 2);
    frame.planes[1].copy_from_raw_u8(&u_bytes, cw * 2, 2);
    frame.planes[2].copy_from_raw_u8(&v_bytes, cw * 2, 2);

    ctx.send_frame(frame)
        .map_err(|e| format!("Failed to send frame to HDR AVIF encoder: {:?}", e))?;
    ctx.flush();

    let packet = loop {
        match ctx.receive_packet() {
            Ok(pkt) => break pkt,
            Err(rav1e::data::EncoderStatus::Encoded)
            | Err(rav1e::data::EncoderStatus::NeedMoreData) => continue,
            Err(e) => return Err(format!("HDR AVIF encode failed: {:?}", e)),
        }
    };

    let mut aviffy = Aviffy::new();
    aviffy
        .set_color_primaries(avif_const::ColorPrimaries::Bt2020)
        .set_transfer_characteristics(avif_const::TransferCharacteristics::Smpte2084)
        .set_matrix_coefficients(avif_const::MatrixCoefficients::Bt2020Ncl)
        .set_full_color_range(true)
        .set_chroma_subsampling((true, true))
        .set_seq_profile(0);

    Ok(aviffy.to_vec(&packet.data, None, width, height, 10))
}
