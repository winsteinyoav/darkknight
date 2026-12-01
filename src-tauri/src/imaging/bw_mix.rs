use crate::models::BwMixAdjustments;

#[inline]
fn clamp_band(v: f64) -> f32 {
    if v.is_finite() {
        (v as f32).clamp(-100.0, 100.0)
    } else {
        0.0
    }
}

/// Stage D.5 (`ARCH-054`) — Pro 8-Channel Black & White Luminance Mixer.
/// Runs immediately after Stage D (HSL) and BEFORE Stage E.1 / Pass 2 (Vignette & 3-Way Color
/// Grading), so Shadows/Midtones/Highlights wheels cleanly tint monochrome prints.
///
/// Exact locked formula (96/96 WebGL2 / TS / Rust parity):
/// 1. `lum = 0.2126 * r + 0.7152 * g + 0.0722 * b`
/// 2. HSV `(H in [0, 360), S = maxC > 1e-5 ? (maxC - minC) / maxC : 0.0)`
/// 3. Piecewise-linear circular interpolation across canonical 8-band centers:
///    `[0:red, 30:orange, 60:yellow, 120:green, 180:aqua, 240:blue, 275:purple, 315:magenta, 360:red]`
///    `mix_norm = mix(bw_mix[k], bw_mix[k+1], t) / 100.0`
/// 4. `delta_l = mix_norm * 0.45 * S.clamp(0.0, 1.0).powf(0.75)`
/// 5. `bw_y = (lum + delta_l).clamp(0.0, 1.0)`
/// 6. Return `(bw_y, bw_y, bw_y)`
#[inline]
pub fn apply_bw_mix(r_in: f32, g_in: f32, b_in: f32, bw_mix: &BwMixAdjustments) -> (f32, f32, f32) {
    let r = r_in.clamp(0.0, 1.0);
    let g = g_in.clamp(0.0, 1.0);
    let b = b_in.clamp(0.0, 1.0);

    let lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    let max_c = r.max(g.max(b));
    let min_c = r.min(g.min(b));
    let delta = max_c - min_c;
    let s = if max_c > 1e-5 { delta / max_c } else { 0.0 };
    if delta <= 1e-5 || s <= 1e-5 {
        let bw_y = lum.clamp(0.0, 1.0);
        return (bw_y, bw_y, bw_y);
    }

    let h_raw = if max_c == r {
        ((g - b) / delta) + if g < b { 6.0 } else { 0.0 }
    } else if max_c == g {
        ((b - r) / delta) + 2.0
    } else {
        ((r - g) / delta) + 4.0
    };
    let h = (h_raw * 60.0).rem_euclid(360.0);

    const CENTERS: [f32; 9] = [0.0, 30.0, 60.0, 120.0, 180.0, 240.0, 275.0, 315.0, 360.0];
    let red = clamp_band(bw_mix.red);
    let bands = [
        red,
        clamp_band(bw_mix.orange),
        clamp_band(bw_mix.yellow),
        clamp_band(bw_mix.green),
        clamp_band(bw_mix.aqua),
        clamp_band(bw_mix.blue),
        clamp_band(bw_mix.purple),
        clamp_band(bw_mix.magenta),
        red,
    ];

    let mut idx = 7usize;
    for k in 0..8 {
        if h >= CENTERS[k] && h < CENTERS[k + 1] {
            idx = k;
            break;
        }
    }
    let t = ((h - CENTERS[idx]) / (CENTERS[idx + 1] - CENTERS[idx])).clamp(0.0, 1.0);
    let mix_norm = (bands[idx] + (bands[idx + 1] - bands[idx]) * t) / 100.0;
    let delta_l = mix_norm * 0.45 * s.clamp(0.0, 1.0).powf(0.75);
    let bw_y = (lum + delta_l).clamp(0.0, 1.0);
    (bw_y, bw_y, bw_y)
}
