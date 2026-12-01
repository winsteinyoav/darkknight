use image::{DynamicImage, RgbImage};
use serde::{Deserialize, Serialize};

const IMMERKAER_SCALE: f64 = 0.208_885_689_552_583_37; // sqrt(pi / 2) / 6
const INV_255: f64 = 1.0 / 255.0;
const SHARPNESS_MAX_EDGE: u32 = 640;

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
    pub warm_fraction: f64,
    pub skin_fraction: f64,
    pub illuminant_rgb: [f64; 3],
    pub scene: SceneClass,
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

fn compute_sharpness(raw: &[u8], w: u32, h: u32) -> (f64, f64) {
    let sc = (SHARPNESS_MAX_EDGE as f64 / w.max(h).max(1) as f64).min(1.0);
    let sw = (w as f64 * sc).round() as usize;
    let sh = (h as f64 * sc).round() as usize;
    if sw < 3 || sh < 3 {
        return (0.0, 100.0);
    }
    let (wu, hu, mut luma) = (w as usize, h as usize, Vec::with_capacity(sw * sh));
    let span = |i: usize, s: usize, d: usize| {
        let a = i * s / d;
        let b = ((i + 1) * s / d).clamp(a + 1, s);
        (a..b).step_by(((b - a) / 4).max(1))
    };
    for dy in 0..sh {
        for dx in 0..sw {
            let (mut sum, mut cnt) = (0.0, 0u32);
            for y in span(dy, hu, sh) {
                for x in span(dx, wu, sw) {
                    let o = (y * wu + x) * 3;
                    sum += luma_u8(raw[o], raw[o + 1], raw[o + 2]);
                    cnt += 1;
                }
            }
            luma.push(sum / cnt as f64);
        }
    }
    let in_c = |v: usize, n: usize| (v as f64) >= 0.2 * n as f64 && (v as f64) < 0.8 * n as f64;
    let (mut ws, mut g2, mut ls, mut l2) = (0.0, 0.0, 0.0, 0.0);
    for y in 1..(sh - 1) {
        let (cy, p) = (in_c(y, sh), &luma[(y - 1) * sw..]);
        let (u, m, d) = (p, &p[sw..], &p[2 * sw..]);
        for x in 1..(sw - 1) {
            let (wt, xl, xr) = (if cy && in_c(x, sw) { 1.5 } else { 1.0 }, x - 1, x + 1);
            let gx = (u[xr] - u[xl] + 2.0 * (m[xr] - m[xl]) + d[xr] - d[xl]) * 0.25;
            let gy = (d[xl] + 2.0 * d[x] + d[xr] - u[xl] - 2.0 * u[x] - u[xr]) * 0.25;
            let lap = u[x] + d[x] + m[xl] + m[xr] - 4.0 * m[x];
            ws += wt;
            g2 += wt * (gx * gx + gy * gy);
            ls += wt * lap;
            l2 += wt * lap * lap;
        }
    }
    let (t_rms, lm) = ((g2 / ws).sqrt(), ls / ws);
    let lap_var = (l2 / ws - lm * lm).max(0.0);
    let sharp = (100.0 * (1.0 - (-(0.20 * t_rms + 2.2 * lap_var) / 0.065).exp())).clamp(0.0, 100.0);
    (sharp, (100.0 - sharp).clamp(0.0, 100.0))
}

fn estimate_noise_immerkaer(g: &[f32], aw: usize, ah: usize) -> f64 {
    let (mut acc, mut cnt) = ([0.0_f64; 3], [0usize; 3]);
    for y in 1..ah.saturating_sub(1) {
        let p = &g[(y - 1) * aw..];
        let (u, r, d) = (p, &p[aw..], &p[2 * aw..]);
        for x in 1..aw.saturating_sub(1) {
            let grad = (r[x + 1] - r[x - 1]).abs() + (d[x] - u[x]).abs();
            let c = u[x - 1] + u[x + 1] + d[x - 1] + d[x + 1];
            let e = u[x] + d[x] + r[x - 1] + r[x + 1];
            let b = usize::from(grad >= 0.10) + usize::from(grad >= 0.25);
            acc[b] += (4.0 * r[x] - 2.0 * e + c).abs() as f64;
            cnt[b] += 1;
        }
    }
    let all_n = cnt[0] + cnt[1] + cnt[2];
    let mean = match () {
        _ if (cnt[0] as f64) >= (all_n as f64 * 0.04).max(8.0) => acc[0] / cnt[0] as f64,
        _ if cnt[0] + cnt[1] > 0 => (acc[0] + acc[1]) / (cnt[0] + cnt[1]) as f64,
        _ => (acc[0] + acc[1] + acc[2]) / all_n.max(1) as f64,
    };
    IMMERKAER_SCALE * mean
}

fn classify_scene(m: &PhotoMetrics, p90_sat: f64, clip_hi: f64) -> SceneClass {
    let (sp, p05, p50, p95) = (m.p95 - m.p05, m.p05, m.p50, m.p95);
    let sun =
        m.warm_fraction > 0.22 && m.illuminant_rgb[0] > m.illuminant_rgb[2] * 1.15 && p50 >= 0.18;
    let well = (0.36..=0.60).contains(&p50)
        && (0.04..=0.18).contains(&p05)
        && (0.76..=0.94).contains(&p95);
    match () {
        _ if p90_sat < 0.06 => SceneClass::Monochrome,
        _ if p50 < 0.22 && p95 < 0.72 => SceneClass::Night,
        _ if sun => SceneClass::Sunset,
        _ if sp > 0.76 && m.p25 < 0.24 && (p95 > 0.86 || clip_hi > 0.025) => SceneClass::Backlit,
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
        warm_fraction: 0.0,
        skin_fraction: 0.0,
        illuminant_rgb: [0.5; 3],
        scene: SceneClass::General,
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

    let (mut over, mut under, mut sum_lum) = (0u64, 0u64, 0.0_f64);
    for px in raw.chunks_exact(3).take(px_cnt as usize) {
        m.histogram.r[px[0] as usize] += 1;
        m.histogram.g[px[1] as usize] += 1;
        m.histogram.b[px[2] as usize] += 1;
        let lum = luma_u8(px[0], px[1], px[2]);
        sum_lum += lum;
        m.histogram.luma[(lum * 255.0 + 0.5).floor().clamp(0.0, 255.0) as usize] += 1;
        over += u64::from(px[0].max(px[1]).max(px[2]) >= 252);
        under += u64::from(px[0].min(px[1]).min(px[2]) <= 3);
    }

    let (wu, hu) = (w as usize, h as usize);
    let (sx, sy) = (wu.div_ceil(160).max(1), hu.div_ceil(120).max(1));
    let (aw, ah) = (wu.div_ceil(sx).max(1), hu.div_ceil(sy).max(1));
    let (total, stride) = (aw * ah, if aw * ah > 4800 { 4 } else { 1 });
    let mut samples = Vec::with_capacity(total.div_ceil(stride));
    let (mut grid, mut sat_bins) = (vec![0.0_f32; total], [0u32; 256]);
    let (mut sum_sat, mut hi_g, mut warm_c, mut skin_c) = (0.0, 0u64, 0u64, 0u64);
    let (mut sum6, mut all6, mut neu) = ([0.0; 3], [0.0; 3], [0.0; 3]);
    let (mut idx, mut sog_c, mut neu_c) = (0usize, 0usize, 0usize);

    for ay in 0..ah {
        let row = (ay * sy).min(hu - 1) * wu;
        for ax in 0..aw {
            let o = (row + (ax * sx).min(wu - 1)) * 3;
            let [r, g, b] = [raw[o], raw[o + 1], raw[o + 2]].map(|v| v as f64 * INV_255);
            let lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
            grid[idx] = lum as f32;
            if idx % stride == 0 {
                samples.push([r as f32, g as f32, b as f32]);
            }
            idx += 1;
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

    m.estimated_noise_raw = estimate_noise_immerkaer(&grid, aw, ah);
    m.noise_level = (100.0 * (1.0 - (-m.estimated_noise_raw / 0.05).exp())).clamp(0.0, 100.0);
    let denom = if sog_c > 0 { sog_c } else { total } as f64;
    let use_neu = (neu_c as f64 / total as f64) >= 0.05;
    for c in 0..3 {
        let sog = ((if sog_c > 0 { sum6[c] } else { all6[c] }) / denom).powf(1.0 / 6.0);
        let nm = neu[c] / neu_c.max(1) as f64;
        m.illuminant_rgb[c] = if use_neu { 0.60 * sog + 0.40 * nm } else { sog };
    }
    (m.sharpness, m.blurriness) = compute_sharpness(raw, w, h);
    let (inv_px, tot_f) = (100.0 / px_cnt as f64, total as f64);
    m.overexposed_pct = (over as f64 * inv_px).clamp(0.0, 100.0);
    m.underexposed_pct = (under as f64 * inv_px).clamp(0.0, 100.0);
    m.brightness = (sum_lum * inv_px).clamp(0.0, 100.0);
    m.mean_saturation = (sum_sat / tot_f * 100.0).clamp(0.0, 100.0);
    (m.warm_fraction, m.skin_fraction) = (warm_c as f64 / tot_f, skin_c as f64 / tot_f);
    let pct = |f| find_bin_percentile(&m.histogram.luma, px_cnt, f);
    (m.p01, m.p05, m.p25, m.p50) = (pct(0.01), pct(0.05), pct(0.25), pct(0.50));
    (m.p75, m.p95, m.p99) = (pct(0.75), pct(0.95), pct(0.99));
    m.contrast_score = ((m.p95 - m.p05) * 100.0).clamp(0.0, 100.0);
    m.histogram.pixel_count = px_cnt;
    m.histogram.clipped_highlights_pct = m.overexposed_pct;
    m.histogram.clipped_shadows_pct = m.underexposed_pct;
    let p90_sat = find_bin_percentile(&sat_bins, total as u64, 0.90);
    m.scene = classify_scene(&m, p90_sat, hi_g as f64 / tot_f);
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
