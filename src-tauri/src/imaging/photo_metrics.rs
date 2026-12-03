use image::{DynamicImage, RgbImage};
use serde::{Deserialize, Serialize};

use crate::imaging::exposure_analysis::{
    compute_exposure_analysis_with_context, ExposureAnalysis, ExposureContext,
};
use crate::imaging::focus_analysis::{compute_focus_analysis_with_tiles, FocusAnalysis};

const INV_255: f64 = 1.0 / 255.0;

mod serde_u32_256 {
    use serde::{de::Error, Deserialize, Deserializer, Serializer};
    pub fn serialize<S: Serializer>(arr: &[u32; 256], s: S) -> Result<S::Ok, S::Error> {
        s.collect_seq(arr.iter())
    }
    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<[u32; 256], D::Error> {
        let v = Vec::<u32>::deserialize(d)?;
        v.try_into()
            .map_err(|v: Vec<u32>| Error::invalid_length(v.len(), &"256"))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SceneClass {
    Monochrome,
    Night,
    Sunset,
    Backlit,
    Flat,
    WellExposed,
    General,
}

impl SceneClass {
    pub fn label(self) -> &'static str {
        match self {
            SceneClass::Monochrome => "Monochrome",
            SceneClass::Night => "Night Scene",
            SceneClass::Sunset => "Golden Hour",
            SceneClass::Backlit => "Backlit",
            SceneClass::Flat => "Overcast",
            SceneClass::WellExposed => "Balanced",
            SceneClass::General => "Auto Enhanced",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhotoHistogram {
    #[serde(with = "serde_u32_256")]
    pub r: [u32; 256],
    #[serde(with = "serde_u32_256")]
    pub g: [u32; 256],
    #[serde(with = "serde_u32_256")]
    pub b: [u32; 256],
    #[serde(with = "serde_u32_256")]
    pub luma: [u32; 256],
    pub pixel_count: u64,
    pub clipped_highlights_pct: f64,
    pub clipped_shadows_pct: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhotoMetrics {
    pub sharpness: f64,
    pub blurriness: f64,
    pub overexposed_pct: f64,
    pub underexposed_pct: f64,
    pub brightness: f64,
    pub contrast_score: f64,
    pub noise_level: f64,
    pub mean_saturation: f64,
    pub p01: f64,
    pub p05: f64,
    pub p25: f64,
    pub p50: f64,
    pub p75: f64,
    pub p95: f64,
    pub p99: f64,
    pub estimated_noise_raw: f64,
    #[serde(default)]
    pub estimated_chroma_noise: f64,
    #[serde(default)]
    pub noise_confidence: f64,
    pub warm_fraction: f64,
    pub skin_fraction: f64,
    pub sky_fraction: f64,
    pub illuminant_rgb: [f64; 3],
    pub scene: SceneClass,
    pub focus: FocusAnalysis,
    pub exposure: ExposureAnalysis,
    pub histogram: PhotoHistogram,
}

pub(crate) type RgbSamples = Vec<[f32; 3]>;

#[inline]
fn luma_u8(r: u8, g: u8, b: u8) -> f64 {
    (0.2126 * r as f64 + 0.7152 * g as f64 + 0.0722 * b as f64) * INV_255
}

fn find_bin_percentile(bins: &[u32; 256], total: u64, frac: f64) -> f64 {
    let (target, mut acc) = ((total as f64 * frac).ceil().max(1.0) as u64, 0u64);
    for (i, &c) in bins.iter().enumerate() {
        acc += c as u64;
        if acc >= target {
            return i as f64 * INV_255;
        }
    }
    f64::from(u8::from(total > 0))
}

/// Native 1:1 multi-tile smooth-patch `(Y + 2px-stride Cb/Cr)` MAD noise estimator (`v0.62.0`).
/// Samples up to 64 native `32×32` tiles directly from full-res `raw` RGB (zero decimation aliasing!),
/// rejects textured pixels with a strict `||` flat-gradient gate, and takes the 20th-percentile
/// smoothest tile so sharp foliage, grass, and fur at ISO 100 never masquerade as sensor noise.
fn estimate_native_smooth_patch_noise(raw: &[u8], w: usize, h: usize) -> (f64, f64, f64) {
    const MAD_TO_SIGMA: f64 = 1.4826 / 6.0;
    const TILE_GRID: usize = 8;
    const TILE_SZ: usize = 32;

    if w < 6 || h < 6 || raw.len() < w * h * 3 {
        return (0.0, 0.0, 0.0);
    }

    let tw = TILE_SZ.min(w);
    let th = TILE_SZ.min(h);
    let gx_cnt = if w >= TILE_SZ * 2 {
        TILE_GRID.min(w / TILE_SZ)
    } else {
        1
    };
    let gy_cnt = if h >= TILE_SZ * 2 {
        TILE_GRID.min(h / TILE_SZ)
    } else {
        1
    };

    let mut tile_y = vec![0.0_f32; tw * th];
    let mut tile_cb = vec![0.0_f32; tw * th];
    let mut tile_cr = vec![0.0_f32; tw * th];
    let mut tile_yb = vec![0.0_f32; tw * th];
    let mut ry_vals = Vec::with_capacity(tw * th);
    let mut rc_vals = Vec::with_capacity(tw * th);
    let mut valid_tiles: Vec<(f64, f64)> = Vec::with_capacity(gx_cnt * gy_cnt);

    for gy in 0..gy_cnt {
        let y0 = if gy_cnt == 1 {
            0
        } else {
            ((gy * (h - th)) / (gy_cnt - 1)).min(h - th)
        };
        for gx in 0..gx_cnt {
            let x0 = if gx_cnt == 1 {
                0
            } else {
                ((gx * (w - tw)) / (gx_cnt - 1)).min(w - tw)
            };

            for dy in 0..th {
                let row_src = (y0 + dy) * w + x0;
                let row_dst = dy * tw;
                for dx in 0..tw {
                    let o = (row_src + dx) * 3;
                    let r = raw[o] as f32 * (INV_255 as f32);
                    let g = raw[o + 1] as f32 * (INV_255 as f32);
                    let b = raw[o + 2] as f32 * (INV_255 as f32);
                    let y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
                    tile_y[row_dst + dx] = y;
                    tile_cb[row_dst + dx] = (b - y) * 0.5389;
                    tile_cr[row_dst + dx] = (r - y) * 0.6350;
                }
            }

            // 3x3 box-smoothed luma for rejecting structured micro-texture
            for dy in 1..th.saturating_sub(1) {
                let (u, m, d) = ((dy - 1) * tw, dy * tw, (dy + 1) * tw);
                for dx in 1..tw.saturating_sub(1) {
                    let s = tile_y[u + dx - 1]
                        + tile_y[u + dx]
                        + tile_y[u + dx + 1]
                        + tile_y[m + dx - 1]
                        + tile_y[m + dx]
                        + tile_y[m + dx + 1]
                        + tile_y[d + dx - 1]
                        + tile_y[d + dx]
                        + tile_y[d + dx + 1];
                    tile_yb[m + dx] = s * (1.0 / 9.0);
                }
            }

            ry_vals.clear();
            rc_vals.clear();
            for dy in 2..th.saturating_sub(2) {
                let (u2, u1, m, d1, d2) = (
                    (dy - 2) * tw,
                    (dy - 1) * tw,
                    dy * tw,
                    (dy + 1) * tw,
                    (dy + 2) * tw,
                );
                for dx in 2..tw.saturating_sub(2) {
                    let yc = tile_y[m + dx];
                    if yc <= 0.03 || yc >= 0.97 {
                        continue;
                    }
                    let y_l = tile_y[m + dx - 1];
                    let y_r = tile_y[m + dx + 1];
                    let y_u = tile_y[u1 + dx];
                    let y_d = tile_y[d1 + dx];
                    if y_l <= 0.03
                        || y_l >= 0.97
                        || y_r <= 0.03
                        || y_r >= 0.97
                        || y_u <= 0.03
                        || y_u >= 0.97
                        || y_d <= 0.03
                        || y_d >= 0.97
                    {
                        continue;
                    }
                    // Strict `||` flatness gate: reject BOTH sharp 1-px edges AND micro-texture
                    let g_o = (y_r - y_l).abs() + (y_d - y_u).abs();
                    let g_b = (tile_yb[m + dx + 1] - tile_yb[m + dx - 1]).abs()
                        + (tile_yb[d1 + dx] - tile_yb[u1 + dx]).abs();
                    if g_o >= 0.08 || g_b >= 0.035 {
                        continue;
                    }

                    // 1-px Immerkaer luma residual
                    let c_y = tile_y[u1 + dx - 1]
                        + tile_y[u1 + dx + 1]
                        + tile_y[d1 + dx - 1]
                        + tile_y[d1 + dx + 1];
                    let e_y = y_u + y_d + y_l + y_r;
                    let ry = (4.0 * yc - 2.0 * e_y + c_y).abs() as f64;
                    ry_vals.push(ry);

                    // 2-px stride Immerkaer chroma residual (crosses JPEG 4:2:0/4:2:2 chroma blocks!)
                    let cb_c = tile_cb[m + dx];
                    let cb_e = tile_cb[u2 + dx]
                        + tile_cb[d2 + dx]
                        + tile_cb[m + dx - 2]
                        + tile_cb[m + dx + 2];
                    let cb_k = tile_cb[u2 + dx - 2]
                        + tile_cb[u2 + dx + 2]
                        + tile_cb[d2 + dx - 2]
                        + tile_cb[d2 + dx + 2];
                    let cr_c = tile_cr[m + dx];
                    let cr_e = tile_cr[u2 + dx]
                        + tile_cr[d2 + dx]
                        + tile_cr[m + dx - 2]
                        + tile_cr[m + dx + 2];
                    let cr_k = tile_cr[u2 + dx - 2]
                        + tile_cr[u2 + dx + 2]
                        + tile_cr[d2 + dx - 2]
                        + tile_cr[d2 + dx + 2];
                    let rc = 0.5
                        * ((4.0 * cb_c - 2.0 * cb_e + cb_k).abs() as f64
                            + (4.0 * cr_c - 2.0 * cr_e + cr_k).abs() as f64);
                    rc_vals.push(rc);
                }
            }

            let min_flat = if tw >= 24 && th >= 24 { 40 } else { 8 };
            if ry_vals.len() >= min_flat {
                ry_vals.sort_by(|a, b| a.total_cmp(b));
                rc_vals.sort_by(|a, b| a.total_cmp(b));
                let sy = ry_vals[ry_vals.len() / 2] * MAD_TO_SIGMA;
                let sc = rc_vals[rc_vals.len() / 2] * MAD_TO_SIGMA;
                valid_tiles.push((sy, sc));
            }
        }
    }

    if valid_tiles.is_empty() {
        return (0.0, 0.0, 0.0);
    }
    let mut y_tiles: Vec<f64> = valid_tiles.iter().map(|t| t.0).collect();
    let mut c_tiles: Vec<f64> = valid_tiles.iter().map(|t| t.1).collect();
    y_tiles.sort_by(|a, b| a.total_cmp(b));
    c_tiles.sort_by(|a, b| a.total_cmp(b));
    let p20 = ((y_tiles.len() - 1) * 20) / 100;
    let sigma_y = y_tiles[p20];
    let sigma_c = c_tiles[p20];
    let expected_min_smooth = ((gx_cnt * gy_cnt) as f64 * 0.125).clamp(1.0, 8.0);
    let conf = (valid_tiles.len() as f64 / expected_min_smooth).clamp(0.0, 1.0);
    (sigma_y, sigma_c, conf)
}

fn classify_scene(
    m: &PhotoMetrics,
    p90_sat: f64,
    clip_hi: f64,
    daylight_sky_ratio: f64,
    sunlit_foliage_ratio: f64,
) -> SceneClass {
    let (sp, p05, p50, p95) = (m.p95 - m.p05, m.p05, m.p50, m.p95);
    let daylight_canopy =
        daylight_sky_ratio >= 0.05 || (sunlit_foliage_ratio >= 0.08 && p95 >= 0.80);
    let dark_frame = p50 < 0.22 && m.p75 < 0.36;
    let sun =
        m.warm_fraction > 0.22 && m.illuminant_rgb[0] > m.illuminant_rgb[2] * 1.15 && p50 >= 0.18;
    let well = (0.36..=0.60).contains(&p50)
        && (0.04..=0.18).contains(&p05)
        && (0.76..=0.94).contains(&p95);
    match () {
        _ if p90_sat < 0.06 => SceneClass::Monochrome,
        _ if dark_frame && !daylight_canopy => SceneClass::Night,
        _ if dark_frame && daylight_canopy && (p95 >= 0.80 || clip_hi > 0.02) => {
            SceneClass::Backlit
        }
        _ if sun => SceneClass::Sunset,
        _ if sp > 0.76 && m.p25 < 0.24 && m.p75 > 0.42 && (p95 > 0.86 || clip_hi > 0.025) => {
            SceneClass::Backlit
        }
        _ if sp < 0.48 => SceneClass::Flat,
        _ if well && clip_hi < 0.02 => SceneClass::WellExposed,
        _ => SceneClass::General,
    }
}

pub(crate) fn analyze_rgb_with_samples(img: &RgbImage) -> (PhotoMetrics, RgbSamples) {
    let ((w, h), raw) = (img.dimensions(), img.as_raw());
    let px_cnt = (w as u64) * (h as u64);
    let mut m = PhotoMetrics {
        sharpness: 0.0,
        blurriness: 100.0,
        overexposed_pct: 0.0,
        underexposed_pct: 0.0,
        brightness: 50.0,
        contrast_score: 0.0,
        noise_level: 0.0,
        mean_saturation: 0.0,
        p01: 0.0,
        p05: 0.0,
        p25: 0.25,
        p50: 0.5,
        p75: 0.75,
        p95: 0.95,
        p99: 1.0,
        estimated_noise_raw: 0.0,
        estimated_chroma_noise: 0.0,
        noise_confidence: 0.0,
        warm_fraction: 0.0,
        skin_fraction: 0.0,
        sky_fraction: 0.0,
        illuminant_rgb: [0.5; 3],
        scene: SceneClass::General,
        focus: FocusAnalysis::default(),
        exposure: ExposureAnalysis::default(),
        histogram: PhotoHistogram {
            r: [0; 256],
            g: [0; 256],
            b: [0; 256],
            luma: [0; 256],
            pixel_count: 0,
            clipped_highlights_pct: 0.0,
            clipped_shadows_pct: 0.0,
        },
    };
    if px_cnt == 0 || (raw.len() as u64) < px_cnt * 3 {
        return (m, Vec::new());
    }

    let mut sum_lum = 0.0_f64;
    for px in raw.chunks_exact(3).take(px_cnt as usize) {
        m.histogram.r[px[0] as usize] += 1;
        m.histogram.g[px[1] as usize] += 1;
        m.histogram.b[px[2] as usize] += 1;
        let lum = luma_u8(px[0], px[1], px[2]);
        sum_lum += lum;
        m.histogram.luma[(lum * 255.0 + 0.5).floor().clamp(0.0, 255.0) as usize] += 1;
    }

    let (wu, hu) = (w as usize, h as usize);
    let (sx, sy) = (wu.div_ceil(160).max(1), hu.div_ceil(120).max(1));
    let (aw, ah) = (wu.div_ceil(sx).max(1), hu.div_ceil(sy).max(1));
    let (total, stride) = (aw * ah, if aw * ah > 4800 { 4 } else { 1 });
    let mut samples = Vec::with_capacity(total.div_ceil(stride));
    let mut sat_bins = [0u32; 256];
    let (mut sum_sat, mut hi_g, mut warm_c, mut skin_c) = (0.0, 0u64, 0u64, 0u64);
    let (mut sky_c, mut upper_c, mut day_sky_c, mut sun_fol_c) = (0u64, 0u64, 0u64, 0u64);
    let (mut sum6, mut all6, mut neu) = ([0.0; 3], [0.0; 3], [0.0; 3]);
    let (mut idx, mut sog_c, mut neu_c) = (0usize, 0usize, 0usize);

    for ay in 0..ah {
        let in_upper = ay * 2 < ah;
        let row = (ay * sy).min(hu - 1) * wu;
        for ax in 0..aw {
            upper_c += u64::from(in_upper);
            let o = (row + (ax * sx).min(wu - 1)) * 3;
            let [r, g, b] = [raw[o], raw[o + 1], raw[o + 2]].map(|v| v as f64 * INV_255);
            let lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
            if idx % stride == 0 {
                samples.push([r as f32, g as f32, b as f32]);
            }
            idx += 1;
            day_sky_c += u64::from(b > 0.72 && g > 0.55 && r > 0.40 && b >= r * 1.05);
            sun_fol_c += u64::from(g > 0.25 && g > r * 1.12 && g > b * 1.15);
            let (mx, mn) = (r.max(g).max(b), r.min(g).min(b));
            hi_g += u64::from(mx >= 0.99);
            let d = mx - mn;
            let sat = if d > 1e-6 {
                let s = d / (1.0 - (mx + mn - 1.0).abs()).max(1e-6);
                let h = 60.0
                    * match () {
                        _ if r >= g && r >= b => (g - b) / d + if g < b { 6.0 } else { 0.0 },
                        _ if g >= b => (b - r) / d + 2.0,
                        _ => (r - g) / d + 4.0,
                    };
                warm_c += u64::from((10.0..=55.0).contains(&h) && s > 0.25);
                let sk = (15.0..=45.0).contains(&h) && (0.15..=0.65).contains(&s);
                skin_c += u64::from(sk && (0.22..=0.82).contains(&lum));
                sky_c +=
                    u64::from(in_upper && (190.0..=255.0).contains(&h) && s > 0.18 && lum > 0.35);
                s
            } else {
                0.0
            };
            sum_sat += sat;
            sat_bins[(sat * 255.0 + 0.5).floor().clamp(0.0, 255.0) as usize] += 1;
            let (in_sog, in_neu) = (
                lum > 0.04 && lum < 0.94,
                sat < 0.28 && lum > 0.06 && lum < 0.92,
            );
            for (c, v) in [r, g, b].into_iter().enumerate() {
                let v6 = (v * v).powi(3);
                all6[c] += v6;
                sum6[c] += if in_sog { v6 } else { 0.0 };
                neu[c] += if in_neu { v } else { 0.0 };
            }
            (sog_c, neu_c) = (sog_c + usize::from(in_sog), neu_c + usize::from(in_neu));
        }
    }

    let (sigma_y, sigma_c, noise_conf) = estimate_native_smooth_patch_noise(raw, wu, hu);
    m.estimated_noise_raw = sigma_y;
    m.estimated_chroma_noise = sigma_c;
    m.noise_confidence = noise_conf;
    let combined_noise = 0.55 * sigma_y + 0.45 * (sigma_c * 1.8);
    m.noise_level = (100.0 * (1.0 - (-combined_noise / 0.05).exp())).clamp(0.0, 100.0);
    let denom = if sog_c > 0 { sog_c } else { total } as f64;
    let use_neu = (neu_c as f64 / total as f64) >= 0.05;
    for c in 0..3 {
        let sog = ((if sog_c > 0 { sum6[c] } else { all6[c] }) / denom).powf(1.0 / 6.0);
        let nm = neu[c] / neu_c.max(1) as f64;
        m.illuminant_rgb[c] = if use_neu { 0.60 * sog + 0.40 * nm } else { sog };
    }

    let (focus, tile_sharpness) =
        compute_focus_analysis_with_tiles(raw, w, h, m.estimated_noise_raw);
    m.focus = focus;
    m.sharpness = m.focus.sharpness;
    m.blurriness = m.focus.blurriness;

    let pct = |f| find_bin_percentile(&m.histogram.luma, px_cnt, f);
    let (p02, p90, p98) = (pct(0.02), pct(0.90), pct(0.98));
    (m.p01, m.p05, m.p25, m.p50) = (pct(0.01), pct(0.05), pct(0.25), pct(0.50));
    (m.p75, m.p95, m.p99) = (pct(0.75), pct(0.95), pct(0.99));

    let exp_ctx = ExposureContext {
        luma_hist: &m.histogram.luma,
        tile_sharpness: &tile_sharpness,
        p02,
        p25: m.p25,
        p50: m.p50,
        p75: m.p75,
        p90,
        p95: m.p95,
        p98,
        p99: m.p99,
    };
    m.exposure = compute_exposure_analysis_with_context(raw, w, h, &exp_ctx);
    let (inv_px, tot_f) = (100.0 / px_cnt as f64, total as f64);
    m.overexposed_pct = m.exposure.blown_highlights_pct.clamp(0.0, 100.0);
    m.underexposed_pct = m.exposure.crushed_shadows_pct.clamp(0.0, 100.0);
    m.brightness = (sum_lum * inv_px).clamp(0.0, 100.0);
    m.mean_saturation = (sum_sat / tot_f * 100.0).clamp(0.0, 100.0);
    (m.warm_fraction, m.skin_fraction) = (warm_c as f64 / tot_f, skin_c as f64 / tot_f);
    m.sky_fraction = (sky_c as f64 / upper_c.max(1) as f64).clamp(0.0, 1.0);
    m.contrast_score = ((m.p95 - m.p05) * 100.0).clamp(0.0, 100.0);
    m.histogram.pixel_count = px_cnt;
    m.histogram.clipped_highlights_pct = m.overexposed_pct;
    m.histogram.clipped_shadows_pct = m.underexposed_pct;
    let p90_sat = find_bin_percentile(&sat_bins, total as u64, 0.90);
    m.scene = classify_scene(
        &m,
        p90_sat,
        hi_g as f64 / tot_f,
        day_sky_c as f64 / tot_f,
        sun_fol_c as f64 / tot_f,
    );
    (m, samples)
}

pub fn analyze_rgb_metrics(img: &RgbImage) -> PhotoMetrics {
    analyze_rgb_with_samples(img).0
}

pub fn analyze_dynamic_image_metrics(img: &DynamicImage) -> PhotoMetrics {
    match img {
        DynamicImage::ImageRgb8(rgb) => analyze_rgb_metrics(rgb),
        _ => analyze_rgb_metrics(&img.to_rgb8()),
    }
}
