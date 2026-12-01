use image::{DynamicImage, RgbImage};

use crate::imaging::photo_metrics::{
    analyze_rgb_with_samples, PhotoMetrics, RgbSamples, SceneClass,
};
use crate::models::EditSettings;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum AutoStyle {
    #[default]
    Balanced,
    Natural,
    Vivid,
    Filmic,
    Portrait,
}

impl AutoStyle {
    pub fn label(self) -> &'static str {
        ["Balanced", "Natural", "Vivid", "Filmic", "Portrait"][self as usize]
    }
    pub fn as_str(self) -> &'static str {
        ["balanced", "natural", "vivid", "filmic", "portrait"][self as usize]
    }
}

#[derive(Debug, Clone)]
pub struct AutoAdjustOutput {
    pub edits: EditSettings,
    pub scene: SceneClass,
    pub style: AutoStyle,
    pub metrics: PhotoMetrics,
}

/// Packed sliders: `[temp, tint, exp, con, hi, sh, wh, bl, vib, clarity, dh]`.
type Tone = [f64; 11];

/// `[clip_hi, bright_neu, sky, foliage, skin, dark_m, bright_m, mid_m, p90_sat, p98, neu_frac, day_sky, sun_fol]`.
#[derive(Debug, Clone, Copy, Default)]
struct Sf {
    r: [f64; 13],
    neu_rgb: [f64; 3],
    illum_lin: [f64; 3],
    illum: [f64; 3],
}

fn lerp(a: f64, b: f64, t: f64) -> f64 {
    a + (b - a) * t
}
fn rs(v: f64) -> f64 {
    (v / 0.05).round() * 0.05 + 0.0
}
fn rc(v: f64, lo: f64, hi: f64) -> f64 {
    v.round().clamp(lo, hi) + 0.0
}
fn luma(c: [f64; 3]) -> f64 {
    0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
}
fn pick(c: bool, a: f64, b: f64) -> f64 {
    if c {
        a
    } else {
        b
    }
}
fn ss(e0: f64, e1: f64, x: f64) -> f64 {
    let t = ((x - e0) / (e1 - e0)).clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

fn bin_pct(bins: &[u32; 256], total: usize, frac: f64) -> f64 {
    let (target, mut acc) = ((total as f64 * frac).ceil().max(1.0) as u64, 0u64);
    for (i, &c) in bins.iter().enumerate() {
        acc += c as u64;
        if acc >= target {
            return i as f64 / 255.0;
        }
    }
    1.0
}

fn norm3(v: [f64; 3], den: f64) -> ([f64; 3], f64) {
    let a = v.map(|x| x / den);
    let m = (a[0] + a[1] + a[2]) / 3.0;
    (if m > 1e-6 { a.map(|x| x / m) } else { [1.0; 3] }, m)
}

fn analyze_samples(samples: &RgbSamples) -> Sf {
    let n = samples.len();
    if n == 0 {
        return Sf {
            neu_rgb: [0.5; 3],
            illum_lin: [1.0; 3],
            illum: [1.0; 3],
            ..Default::default()
        };
    }
    let (mut sat_b, mut lum_b, mut cnt) = ([0u32; 256], [0u32; 256], [0usize; 12]);
    let (mut cln, mut all, mut n_lin, mut n_s) = ([0.0; 3], [0.0; 3], [0.0; 3], [0.0; 3]);
    for rgb in samples {
        let c = [rgb[0] as f64, rgb[1] as f64, rgb[2] as f64];
        let (r, g, b, lum) = (c[0], c[1], c[2], luma(c));
        let (mx, mn) = (r.max(g).max(b), r.min(g).min(b));
        let d = mx - mn;
        let sat = pick(d > 1e-6, d / (1.0 - (mx + mn - 1.0).abs()).max(1e-6), 0.0);
        lum_b[(lum * 255.0 + 0.5).floor().clamp(0.0, 255.0) as usize] += 1;
        sat_b[(sat * 255.0 + 0.5).floor().clamp(0.0, 255.0) as usize] += 1;
        let sky = mx > 0.38 && b > r * 1.18 && b > g * 1.04;
        let fol = g > r * 1.12 && g > b * 1.12 && mx > 0.15;
        let y6 = 0.299 * r + 0.587 * g + 0.114 * b;
        let cb = 128.0 - 43.027_68 * r - 84.472_32 * g + 127.5 * b;
        let cr = 128.0 + 127.5 * r - 106.765_44 * g - 20.734_56 * b;
        let sk = (0.08..=0.92).contains(&y6)
            && (77.0..=127.0).contains(&cb)
            && (133.0..=173.0).contains(&cr);
        let ic = usize::from(!sky && !fol && lum > 0.04 && lum < 0.94);
        let inu = usize::from(d < 0.16 && sat < 0.28 && lum > 0.08 && lum < 0.90);
        let (ds, sfol) = (
            usize::from(b > 0.72 && g > 0.55 && r > 0.40 && b >= r * 1.05),
            usize::from(g > 0.25 && g > r * 1.12 && g > b * 1.15),
        );
        cnt[0] += usize::from(mx >= 0.99);
        cnt[1] += usize::from(lum > 0.72 && d < 0.18);
        cnt[2] += usize::from(sky);
        cnt[3] += usize::from(fol);
        cnt[4] += usize::from(sk);
        cnt[5] += usize::from(lum < 0.08);
        cnt[6] += usize::from(lum > 0.75);
        cnt[7] += usize::from((0.18..=0.68).contains(&lum));
        cnt[8] += ic;
        cnt[9] += inu;
        cnt[10] += ds;
        cnt[11] += sfol;
        let (lin, fc, fn_) = (c.map(|v| v.powf(2.2)), ic as f64, inu as f64);
        for k in 0..3 {
            (all[k], cln[k]) = (all[k] + lin[k], cln[k] + lin[k] * fc);
            (n_lin[k], n_s[k]) = (n_lin[k] + lin[k] * fn_, n_s[k] + c[k] * fn_);
        }
    }
    let inv = 1.0 / n as f64;
    let uc = cnt[8] >= 8.max(n / 20);
    let (src, dn) = if uc { (cln, cnt[8]) } else { (all, n) };
    let (b_lin, _) = norm3(src, dn as f64);
    let (neu_frac, mut illum_lin, mut neu_rgb) = (cnt[9] as f64 * inv, b_lin, [0.5; 3]);
    if cnt[9] > 0 {
        let nf = cnt[9] as f64;
        neu_rgb = n_s.map(|v| v / nf);
        let (nl, nm) = norm3(n_lin, nf);
        let w = pick(nm > 1e-6, 0.65 * ss(0.03, 0.18, neu_frac), 0.0);
        illum_lin = [0, 1, 2].map(|k| lerp(b_lin[k], nl[k], w));
    }
    let mut r = [0.0; 13];
    for i in 0..8 {
        r[i] = cnt[i] as f64 * inv;
    }
    (r[8], r[9], r[10]) = (bin_pct(&sat_b, n, 0.90), bin_pct(&lum_b, n, 0.98), neu_frac);
    (r[11], r[12]) = (cnt[10] as f64 * inv, cnt[11] as f64 * inv);
    Sf {
        r,
        neu_rgb,
        illum_lin,
        illum: illum_lin.map(|v| v.max(1e-6).powf(1.0 / 2.2)),
    }
}

fn classify_scene(m: &PhotoMetrics, sf: &Sf, hk: f64) -> SceneClass {
    let (sp, p05, p50, p95) = (m.p95 - m.p05, m.p05, m.p50, m.p95);
    let day_canopy = sf.r[11] >= 0.05 || (sf.r[12] >= 0.08 && p95 >= 0.80);
    let dark_frame = p50 < 0.22 && (p95 < 0.72 || m.p75 < 0.36);
    let wf = m.warm_fraction > 0.22 && m.warm_fraction > sf.r[4] + 0.12;
    let sun = wf && sf.illum[0] > sf.illum[2] * 1.15 && p50 >= 0.18;
    let well = (0.36..=0.60).contains(&p50) && (0.04..=0.18).contains(&p05);
    match () {
        _ if sf.r[8] < 0.06 => SceneClass::Monochrome,
        _ if dark_frame && !day_canopy => SceneClass::Night,
        _ if dark_frame && day_canopy && (p95 >= 0.80 || sf.r[0] > 0.02) => SceneClass::Backlit,
        _ if sun => SceneClass::Sunset,
        _ if sp > 0.76 && m.p25 < 0.24 && (p95 > 0.86 || sf.r[0] > 0.025) => SceneClass::Backlit,
        _ if sp < 0.48 && hk <= 0.35 => SceneClass::Flat,
        _ if well && (0.76..=0.94).contains(&p95) && sf.r[0] < 0.02 => SceneClass::WellExposed,
        _ => SceneClass::General,
    }
}

fn eval_clip(samples: &RgbSamples, p: &Tone, is_v2: bool) -> (f64, f64) {
    if samples.is_empty() {
        return (0.0, 0.0);
    }
    let [tmp, tnt, exp, con, hi, sh, wh, bl, vib, _, dh_v] = *p;
    let (t, gs) = (tmp * 0.01, tnt * 0.01);
    let (eg, sl) = (2.0_f64.powf(exp / 2.2), 1.0 + con * 0.005);
    let (rw, gw, bw) = (
        1.0 + t * 0.25 + gs * 0.05,
        1.0 - gs * 0.2,
        1.0 - t * 0.25 + gs * 0.05,
    );
    let wb = [rw, gw, bw];
    let (hs, shs, ws, bs) = (hi * 0.0085, sh * 0.0115, wh * 0.0055, bl * 0.0022);
    let mwb = 1.0_f64.max(wb[0]).max(wb[1]).max(wb[2]);
    let pos_g = 2.0_f64.powf(exp.max(0.0) / 2.2 + ws.max(0.0)) * (1.0 + con.max(0.0) * 0.005);
    let hh = (mwb * pos_g).clamp(1.0, 2.0);
    let sha = 1.0 - 0.22 / (hh - 0.78).max(0.22);
    let (vb, dh, mut c_any, mut c_lum) = (vib * 0.01, dh_v * 0.01, 0usize, 0usize);
    for rgb in samples {
        let mut c = [rgb[0] as f64, rgb[1] as f64, rgb[2] as f64];
        if !is_v2 {
            let v1 =
                |k: usize| (((c[k] * wb[k] * eg).clamp(0.0, 1.0) - 0.5) * sl + 0.5).clamp(0.0, 1.0);
            c = [v1(0), v1(1), v1(2)];
            let l = luma(c);
            let (oml, bb, wb_) = (
                1.0 - l,
                (1.0 - l * 2.0).max(0.0),
                ((l - 0.5) * 2.0).max(0.0),
            );
            let d =
                (sh * oml * oml + hi * l * l) * 0.0045 + (bl * bb * bb + wh * wb_ * wb_) * 0.0035;
            c = c.map(|v| (v + d).clamp(0.0, 1.0));
        } else {
            c = [0, 1, 2].map(|k| (c[k] * wb[k] * eg).max(0.0));
            let l = luma(c).max(1e-5);
            let e = hs * ss(0.38, 1.15, l) + shs * (1.0 - ss(0.0, 0.52, l)) * ss(0.0, 0.015, l);
            let ghs = 2.0_f64.powf(e);
            c = c.map(|v| v * ghs);
            let l2 = luma(c).max(1e-5);
            let wg = 2.0_f64.powf(ws * ss(0.50, 1.20, l2));
            let bo = bs * (1.0 - l2 * 2.0).clamp(0.0, 1.0).powi(2);
            c = c.map(|v| (((v * wg + bo).max(0.0) - 0.5) * sl + 0.5).max(0.0));
            let pk = c[0].max(c[1]).max(c[2]);
            if hh > 1.0001 && pk > 0.82 {
                let (l3, d2) = (luma(c), ((pk - 0.82) / 1.8).min(0.85).powi(2));
                c = c.map(|v| v + (l3 - v) * d2);
            }
            c = c.map(|v| {
                let u = v - 0.78;
                pick(v > 0.78, 0.78 + 0.22 * u / (0.22 + sha * u), v).clamp(0.0, 1.0)
            });
        }
        let (mx, mn, l2) = (c[0].max(c[1]).max(c[2]), c[0].min(c[1]).min(c[2]), luma(c));
        let vs = 1.0 + vb * (1.0 - (mx - mn));
        c = c.map(|v| (l2 + (v - l2) * vs).clamp(0.0, 1.0));
        let sub = dh * 0.14 * (1.0 - c[0].min(c[1]).min(c[2]));
        c = c.map(|v| ((v - sub) * (1.0 + dh * 0.28) + dh * 0.04).clamp(0.0, 1.0));
        let ld = luma(c);
        c = c.map(|v| (ld + (v - ld) * (1.0 + dh * 0.22)).clamp(0.0, 1.0));
        c_any += usize::from(c[0] >= 0.99 || c[1] >= 0.99 || c[2] >= 0.99);
        c_lum += usize::from(luma(c) >= 0.99);
    }
    let inv = 1.0 / samples.len() as f64;
    (c_any as f64 * inv, c_lum as f64 * inv)
}

#[rustfmt::skip]
const SCENE_K: [[f64; 23]; 5] = [
    [0.40, 1.1, -0.35, 0.45, 0.0, 0.84, 40.0, -10.0, 8.0, 0.82, 170.0, -65.0, 0.24, 120.0, 52.0, 0.92, 90.0, -25.0, 10.0, 0.03, 120.0, -15.0, 12.0],
    [0.46, 1.8, -0.80, 0.90, 16.0, 0.48, 45.0, 16.0, 28.0, 0.80, 150.0, -30.0, 0.18, 120.0, 24.0, 0.92, 90.0, -15.0, 32.0, 0.04, 150.0, -35.0, 15.0],
    [0.48, 0.65, -0.15, 0.15, 0.0, 0.76, 28.0, -8.0, 8.0, 0.86, 100.0, -12.0, 0.10, 120.0, 12.0, 0.94, 50.0, -8.0, 10.0, 0.03, 80.0, -10.0, 8.0],
    [0.44, 1.4, -0.60, 0.65, 0.0, 0.72, 45.0, -10.0, 22.0, 0.78, 200.0, -55.0, 0.16, 190.0, 38.0, 0.93, 100.0, -20.0, 25.0, 0.03, 140.0, -25.0, 15.0],
    [0.48, 1.9, -1.35, 1.35, 0.0, 0.72, 55.0, -15.0, 28.0, 0.78, 220.0, -65.0, 0.16, 220.0, 50.0, 0.93, 110.0, -25.0, 35.0, 0.04, 160.0, -40.0, 20.0],
];

fn solve_params(m: &PhotoMetrics, sf: &Sf, scene: SceneClass, hk: f64, style: AutoStyle) -> Tone {
    let mut p: Tone = [0.0; 11];
    let (p01, p05, p25, p50, p95, p99) = (m.p01, m.p05, m.p25, m.p50, m.p95, m.p99);
    let (mono, sp, ns) = (
        scene == SceneClass::Monochrome,
        p95 - p05,
        m.estimated_noise_raw,
    );
    let adapt = 0.65 * (0.30 + 0.70 * ss(0.02, 0.18, sf.r[10]));
    let [rl, gl, bl_] = sf.illum_lin;
    let nt = (bl_ - rl) / (rl + bl_).max(0.05) * 125.0 * adapt;
    let rbl = 0.5 * (rl + bl_);
    let ng = (gl - rbl) / (gl + rbl).max(0.05) * 135.0 * adapt;
    let (raw_t, raw_g, sk_c) = (
        rc(nt, -45.0, 45.0),
        rc(ng, -35.0, 35.0),
        ss(0.03, 0.15, sf.r[4]),
    );
    let neu_g = sf.r[10] >= 0.08 && sf.neu_rgb[1] > 0.5 * (sf.neu_rgb[0] + sf.neu_rgb[2]) * 1.05;
    if !mono {
        (p[0], p[1]) = (raw_t, raw_g);
        let wf = m.warm_fraction > 0.22 && m.warm_fraction > sf.r[4] + 0.12;
        if scene == SceneClass::Sunset || (wf && sf.illum[0] > sf.illum[2] * 1.15 && p50 >= 0.18) {
            p[0] = pick(p[0] < 0.0, (p[0] * 0.15).round().max(-6.0), p[0]);
            p[1] = p[1].clamp(-12.0, 12.0);
        }
        p[0] = pick(sf.illum[0] > sf.illum[2] * 1.30, p[0].max(-15.0), p[0]);
        let s_lim = pick(style == AutoStyle::Portrait, -18.0, -12.0);
        let (slo, shi) = (
            lerp(-45.0, s_lim, sk_c).round(),
            lerp(45.0, 10.0, ss(0.15, 0.25, sf.r[2])).round(),
        );
        let thi = lerp(35.0, pick(raw_g > 18.0 && neu_g, 24.0, 14.0), sk_c).round();
        let f_hi = lerp(35.0, 8.0, ss(0.15, 0.25, sf.r[3])).round();
        p[0] = p[0].max(slo).min(shi);
        p[1] = p[1].clamp(lerp(-35.0, -14.0, sk_c).round(), thi);
        p[1] = pick(neu_g, p[1], p[1].min(f_hi));
    }
    if scene == SceneClass::Night {
        let dt = ss(0.10, 0.20, p50);
        p[2] = rs(((lerp(0.18, 0.26, dt) - p50) * 1.5).clamp(-0.25, lerp(0.25, 0.45, dt)));
        p[3] = rc((0.50 - sp) * 20.0, -5.0, 10.0);
        p[4] = pick(p95 > 0.65, rc(-((p95 - 0.60) * 90.0), -35.0, -15.0), 0.0);
        p[5] = rc(lerp(16.0, 24.0, dt), 0.0, 24.0);
        let wl = rc((0.80 - p99).max(0.0) * 30.0, 0.0, 10.0);
        p[6] = pick(p95 > 0.75, rc((0.92 - p99) * 40.0, -15.0, 5.0), wl);
        p[7] = rc(-((p01 - 0.05).max(0.0) * 80.0), -12.0, 0.0);
    } else {
        let idx = match scene {
            SceneClass::Backlit => 0,
            SceneClass::Flat => 1,
            SceneClass::WellExposed => 2,
            SceneClass::Sunset => 3,
            _ => 4,
        };
        let k = SCENE_K[idx];
        let c_in = pick(idx == 1, (k[5] - sp).max(0.0), k[5] - sp);
        p[2] = rs(((k[0] - p50) * k[1]).clamp(k[2], k[3]));
        p[3] = rc(k[4] + c_in * k[6], k[7], k[8]);
        p[4] = rc(-((p95 - k[9]).max(0.0) * k[10]), k[11], 0.0);
        p[5] = rc((k[12] - p05).max(0.0) * k[13], 0.0, k[14]);
        p[6] = rc((k[15] - p99) * k[16], k[17], k[18]);
        p[7] = rc(-((p01 - k[19]) * k[20]), k[21], k[22]);
        if idx == 0 {
            let s1 = ss(0.20, 0.42, sf.r[5]) * ss(0.22, 0.45, sf.r[6]);
            let sil = s1 * (1.0 - ss(0.12, 0.28, sf.r[7]));
            let sr = rc(28.0 + (0.24 - p25).max(0.0) * 120.0, 28.0, 52.0);
            p[4] = rc(-(35.0 + (p95 - 0.82).max(0.0) * 170.0), -65.0, -35.0);
            p[5] = rc(lerp(sr, sr.min(18.0), sil), 0.0, 52.0);
        } else if idx == 4 {
            let (h2, s2) = (
                rc((0.62 - p95).max(0.0) * 65.0, 0.0, 20.0),
                rc(-((p05 - 0.32).max(0.0) * 90.0), -20.0, 0.0),
            );
            (p[4], p[5]) = (pick(p95 > 0.78, p[4], h2), pick(p05 < 0.16, p[5], s2));
        }
        p[10] = match idx {
            0 if ns < 0.028 => 4.0,
            1 if ns < 0.028 => rc(8.0 + (0.48 - sp).max(0.0) * 22.0, 8.0, 14.0),
            3 if ns < 0.028 && sp < 0.65 => 4.0,
            4 if ns < 0.028 && sp < 0.65 => 5.0,
            _ => 0.0,
        };
    }
    let vb = rc((0.44 - m.mean_saturation * 0.01) * 55.0, 0.0, 26.0);
    p[8] = pick(mono, 0.0, (vb * lerp(1.0, 0.55, sk_c)).round() + 0.0);
    let cl_ok = scene != SceneClass::Night && ns <= 0.030;
    let cl_v = rc(
        (1.0 - ns * 28.0) * pick(scene == SceneClass::Flat, 14.0, 8.0),
        0.0,
        14.0,
    );
    (p[9], p[10]) = (pick(cl_ok, cl_v, 0.0), pick(cl_ok, p[10], 0.0));
    if hk > 0.35 {
        p[2] = rs(((lerp(0.48, 0.76, hk) - p50) * 1.1).clamp(-0.20, 0.35));
        (p[3], p[4], p[7]) = (p[3].clamp(-8.0, 12.0), p[4].max(-18.0), p[7].max(-10.0));
        (p[10], p[0]) = (0.0, p[0].min(8.0));
    }
    let ok = !matches!(
        scene,
        SceneClass::Night | SceneClass::Backlit | SceneClass::Sunset
    ) && hk <= 0.35;
    let w1 = ss(0.28, 0.36, p50) * (1.0 - ss(0.60, 0.68, p50)) * ss(0.62, 0.72, sp);
    let w2 = (1.0 - ss(0.92, 0.98, sp)) * (1.0 - ss(0.975, 0.995, sf.r[9]));
    let wbs = pick(ok, w1 * w2, 0.0);
    let (dt, dw, dp) = (
        lerp(1.0, 0.35, wbs),
        lerp(1.0, 0.40, wbs),
        lerp(1.0, 0.25, wbs),
    );
    let (lim, d_dh) = (pick(wbs > 0.5, 0.15, 1.35), pick(wbs > 0.3, 0.0, 1.0));
    p[2] = rs((p[2] * dt).clamp(-lim, lim));
    let sc = [dw, dw, 1.0, dt, dt, dt, dt, dt, dw, dp, d_dh];
    for i in [0, 1, 3, 4, 5, 6, 7, 8, 9, 10] {
        p[i] = (p[i] * sc[i]).round() + 0.0;
    }
    p
}

#[rustfmt::skip]
const NAT_K: [f64; 11] = [0.65, 0.65, 0.65, 0.70, 0.70, 0.80, 0.70, 0.65, 0.60, 0.0, 0.0];
#[rustfmt::skip]
const NAT_LO: [f64; 11] = [-45.0, -35.0, -5.0, -15.0, -75.0, -20.0, -30.0, -40.0, 0.0, 0.0, 0.0];
#[rustfmt::skip]
const NAT_HI: [f64; 11] = [45.0, 35.0, 5.0, 28.0, 25.0, 52.0, 35.0, 20.0, 26.0, 0.0, 0.0];

fn apply_style(p: &mut Tone, ns: f64, sf: &Sf, sc: SceneClass, st: AutoStyle, hk: f64) {
    let mono = sc == SceneClass::Monochrome;
    match st {
        AutoStyle::Balanced => {}
        AutoStyle::Natural => {
            p[2] = rs(p[2] * 0.65);
            for i in [0, 1, 3, 4, 5, 6, 7, 8, 9, 10] {
                p[i] = rc(p[i] * NAT_K[i], NAT_LO[i], NAT_HI[i]);
            }
        }
        AutoStyle::Vivid => {
            let hr = (0.78 - sf.r[8]).max(0.0);
            let vv = rc(p[8] * (1.0 + hr * 0.75) + (hr * 22.0).min(10.0), 0.0, 32.0);
            (p[3], p[8]) = (rc(p[3] + 6.0, -15.0, 34.0), pick(mono, 0.0, vv));
            let (c_ok, d_ok) = (
                sc != SceneClass::Night && ns <= 0.030,
                sc != SceneClass::Night && ns < 0.028,
            );
            p[9] = pick(c_ok, rc(p[9] + 4.0, 0.0, 18.0), p[9]);
            p[10] = pick(d_ok, rc(p[10] + 4.0, 0.0, 16.0), p[10]);
        }
        AutoStyle::Filmic => {
            p[4] = rc(p[4] - 8.0, -75.0, 10.0);
            p[7] = rc(p[7].max(-14.0) + 4.0, -14.0, 14.0);
            p[3] = rc(p[3] + 2.0, -12.0, 24.0);
            p[0] = pick(mono, p[0], rc(p[0] + 4.0, -40.0, 45.0));
            p[8] = pick(mono, 0.0, rc(p[8] * 0.78, 0.0, 18.0));
            (p[9], p[10]) = (rc(p[9] * 0.45, 0.0, 4.0), 0.0);
        }
        AutoStyle::Portrait => {
            p[0] = pick(mono, p[0], p[0].clamp(-18.0, 14.0) + 0.0);
            p[1] = pick(mono, p[1], p[1].clamp(-10.0, 12.0) + 0.0);
            p[8] = pick(mono, 0.0, rc(p[8] * 0.65, 0.0, 16.0));
            (p[9], p[10], p[3]) = (p[9].min(2.0), 0.0, rc(p[3] * 0.78, -12.0, 16.0));
            (p[5], p[4]) = (rc(p[5] + 6.0, 0.0, 42.0), rc(p[4] - 6.0, -65.0, 0.0));
        }
    }
    let (sky_g, fol_g) = (ss(0.08, 0.30, sf.r[2]), ss(0.12, 0.32, sf.r[3]));
    let sk_c = ss(0.03, 0.15, sf.r[4]);
    p[10] = (p[10].min(lerp(16.0, 8.0, sky_g).round()) * (1.0 - sk_c)).round() + 0.0;
    p[8] = (p[8] * lerp(1.0, 0.72, sky_g)).round() + 0.0;
    p[8] = ((p[8] * lerp(1.0, 0.75, fol_g)).round() + 0.0).min(lerp(34.0, 18.0, sk_c).round());
    p[9] = p[9].min(lerp(18.0, 3.0, sk_c).round());
    if hk > 0.35 {
        (p[2], p[4], p[7]) = (p[2].max(-0.20), p[4].max(-18.0), p[7].max(-10.0));
        (p[10], p[0]) = (0.0, p[0].min(8.0));
    }
    let nd = 1.0 - ((ns - 0.015) * 14.0).clamp(0.0, 0.72);
    p[5] = pick(p[5] > 0.0, (p[5] * nd).round() + 0.0, p[5]);
}

/// Computes styled, scene-aware non-destructive auto adjustments scaled by `strength` (`0.0..=1.5`).
/// Preserves existing non-tonal edits on `base_edits` (crop, masks, spots, lens corrections, etc.).
pub fn compute_auto_adjust_styled(
    img: &RgbImage,
    base_edits: &EditSettings,
    strength: f64,
    style: AutoStyle,
) -> AutoAdjustOutput {
    let base = base_edits.clamped();
    let (mut metrics, samples) = analyze_rgb_with_samples(img);
    let sf = analyze_samples(&samples);
    let hk =
        ss(0.28, 0.55, sf.r[1]) * ss(0.60, 0.74, metrics.p50) * (1.0 - ss(0.14, 0.28, sf.r[0]));
    let scene = classify_scene(&metrics, &sf, hk);
    (metrics.scene, metrics.skin_fraction) = (scene, sf.r[4]);
    let s = pick(strength.is_finite(), strength.clamp(0.0, 1.5), 0.0);
    let mut out = base;
    if s > 0.0 && metrics.histogram.pixel_count > 0 {
        let mut p = solve_params(&metrics, &sf, scene, hk, style);
        apply_style(&mut p, metrics.estimated_noise_raw, &sf, scene, style, hk);
        p[2] = rs(p[2] * s).clamp(-5.0, 5.0);
        for i in [0, 1, 3, 4, 5, 6, 7, 8, 9, 10] {
            p[i] = rc(p[i] * s, -100.0, 100.0);
        }
        let (is_v2, budget) = (out.process_version != 1, (sf.r[0] + 0.012).min(0.99));
        for _ in 0..40 {
            let (c_any, c_lum) = eval_clip(&samples, &p, is_v2);
            match () {
                _ if c_any <= budget => break,
                _ if c_any > c_lum + 0.003 && p[10] > 0.0 => p[10] = (p[10] - 3.0).max(0.0),
                _ if c_any > c_lum + 0.003 && p[8] > 0.0 => p[8] = (p[8] - 5.0).max(0.0),
                _ if p[6] > -60.0 => p[6] = (p[6] - 5.0).max(-60.0),
                _ if p[4] > -90.0 => p[4] = (p[4] - 6.0).max(-90.0),
                _ if p[2] > -2.0 => p[2] = rs(p[2] - 0.05),
                _ => break,
            }
        }
        (out.temperature, out.tint, out.exposure) = (p[0], p[1], p[2]);
        (out.contrast, out.highlights, out.shadows, out.whites) = (p[3], p[4], p[5], p[6]);
        (out.blacks, out.vibrance, out.clarity, out.dehaze) = (p[7], p[8], p[9], p[10]);
        out = out.clamped();
    }
    AutoAdjustOutput {
        edits: out,
        scene,
        style,
        metrics,
    }
}

pub fn compute_auto_adjust(img: &RgbImage, base: &EditSettings, s: f64) -> AutoAdjustOutput {
    compute_auto_adjust_styled(img, base, s, AutoStyle::Balanced)
}

pub fn compute_auto_adjust_styled_dynamic(
    img: &DynamicImage,
    base: &EditSettings,
    s: f64,
    style: AutoStyle,
) -> AutoAdjustOutput {
    match img {
        DynamicImage::ImageRgb8(rgb) => compute_auto_adjust_styled(rgb, base, s, style),
        _ => compute_auto_adjust_styled(&img.to_rgb8(), base, s, style),
    }
}

pub fn compute_auto_adjust_dynamic(
    img: &DynamicImage,
    base: &EditSettings,
    s: f64,
) -> AutoAdjustOutput {
    compute_auto_adjust_styled_dynamic(img, base, s, AutoStyle::Balanced)
}

/// Fast histogram-based auto tone (exposure, contrast, highlights, shadows, whites, blacks).
pub fn compute_auto_tone(m: &PhotoMetrics, base_edits: &EditSettings) -> EditSettings {
    let mut out = base_edits.clamped();
    if m.histogram.pixel_count == 0 {
        return out;
    }
    let (p01, p05, p50, p95, p99) = (m.p01, m.p05, m.p50, m.p95, m.p99);
    out.exposure = rs(((0.48 - p50) * 2.2).clamp(-1.5, 1.5));
    let h1 = rc(-((p95 - 0.78) * 220.0), -60.0, 0.0);
    let h2 = rc((0.65 - p95).max(0.0) * 80.0, 0.0, 25.0);
    let s1 = rc((0.16 - p05) * 240.0, 0.0, 55.0);
    let s2 = rc(-((p05 - 0.30).max(0.0) * 100.0), -25.0, 0.0);
    (out.highlights, out.shadows) = (pick(p95 > 0.78, h1, h2), pick(p05 < 0.16, s1, s2));
    out.whites = rc((0.94 - p99) * 140.0, -25.0, 45.0);
    out.blacks = rc(-((p01 - 0.04) * 180.0), -45.0, 25.0);
    out.contrast = rc((0.72 - (p95 - p05)) * 65.0, -20.0, 35.0);
    if p50 > 0.68 && p05 < 0.45 && p95 < 0.96 {
        out.exposure = rs(((0.74 - p50) * 1.1).clamp(-0.20, 0.30));
        out.highlights = out.highlights.clamp(-18.0, 0.0);
        out.blacks = out.blacks.clamp(-10.0, 15.0);
        out.contrast = out.contrast.clamp(-8.0, 12.0);
    } else if p50 < 0.16 && (p01 <= 0.04 || p95 >= 0.50) {
        out.exposure = rs(((0.20 - p50) * 1.4).clamp(-0.20, pick(p50 < 0.12, 0.25, 0.40)));
        (out.shadows, out.blacks) = (rc(out.shadows * 0.40, 0.0, 20.0), out.blacks.min(0.0));
    }
    out.clamped()
}
