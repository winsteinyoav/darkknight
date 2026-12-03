//! Contrast-invariant, noise-compensated focus, micro-focus, bokeh, and 4-axis motion-blur analysis.

use serde::{Deserialize, Serialize};

pub use crate::imaging::exposure_analysis::{
    compute_exposure_analysis, ExposureAnalysis, ExposureVerdict,
};
use crate::imaging::focus_probes::{
    compute_4axis_motion_blur, detect_pinpoint_stars, gaussian5_separable, hist_pct, immerkaer_at,
    lap_at, median_f64, probe_native_patch, score_reblur_and_lap, sobel_g2, INV_255, MAD_TO_SIGMA,
};

const SHARPNESS_MAX_EDGE: u32 = 640;
const TILE_GRID: usize = 8;
const TILE_COUNT: usize = TILE_GRID * TILE_GRID;
const CHROMA_WT: f64 = 0.20;

/// Semantic focus classification separating sharp, soft, motion-blurred, and unscoreable frames.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "kebab-case")]
pub enum FocusVerdict {
    Sharp,
    Acceptable,
    Soft,
    Blurry,
    MotionBlurred,
    #[default]
    Unscoreable,
}

/// Spatial focus, micro-focus, bokeh, and 4-axis directional motion-blur diagnostics (`0..=100` unless noted).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FocusAnalysis {
    pub global_sharpness: f64,
    pub subject_sharpness: f64,
    pub native_patch_sharpness: f64,
    pub sharpness: f64,
    pub blurriness: f64,
    pub focus_confidence: f64,
    pub evaluable_tile_fraction: f64,
    pub motion_blur_score: f64,
    pub bokeh_fraction: f64,
    pub center_sharpness: f64,
    pub back_focus_suspect: bool,
    pub peak_tile: (u8, u8),
    pub verdict: FocusVerdict,
}

impl Default for FocusAnalysis {
    fn default() -> Self {
        Self {
            global_sharpness: 0.0,
            subject_sharpness: 0.0,
            native_patch_sharpness: 0.0,
            sharpness: 0.0,
            blurriness: 100.0,
            focus_confidence: 0.0,
            evaluable_tile_fraction: 0.0,
            motion_blur_score: 0.0,
            bokeh_fraction: 0.0,
            center_sharpness: 0.0,
            back_focus_suspect: false,
            peak_tile: (0, 0),
            verdict: FocusVerdict::Unscoreable,
        }
    }
}

struct YCbCrBuf {
    y: Vec<f64>,
    cb: Vec<f64>,
    cr: Vec<f64>,
    w: usize,
    h: usize,
    p50_luma: f64,
}

#[derive(Default, Clone, Copy)]
struct TileAccum {
    cnt: u64,
    g2_yo: f64,
    g2_co: f64,
    g2_yb: f64,
    g2_cb: f64,
    l1: f64,
    l2: f64,
    lc2: f64,
    y1: f64,
    y2: f64,
    cb1: f64,
    cb2: f64,
    cr1: f64,
    cr2: f64,
}

fn downscale_area_ycbcr(raw: &[u8], w: u32, h: u32) -> YCbCrBuf {
    let sc = (SHARPNESS_MAX_EDGE as f64 / w.max(h).max(1) as f64).min(1.0);
    let sw = ((w as f64 * sc).round() as usize).max(1);
    let sh = ((h as f64 * sc).round() as usize).max(1);
    let (wu, hu, n) = (w as usize, h as usize, sw * sh);
    let (mut y, mut cb, mut cr) = (
        Vec::with_capacity(n),
        Vec::with_capacity(n),
        Vec::with_capacity(n),
    );
    let mut hist = [0u32; 256];
    for dy in 0..sh {
        let y0 = dy * hu / sh;
        let y1 = ((dy + 1) * hu / sh).clamp(y0 + 1, hu);
        for dx in 0..sw {
            let x0 = dx * wu / sw;
            let x1 = ((dx + 1) * wu / sw).clamp(x0 + 1, wu);
            let (mut sr, mut sg, mut sb, mut cnt) = (0u64, 0u64, 0u64, 0u64);
            for sy in y0..y1 {
                for sx in x0..x1 {
                    let o = (sy * wu + sx) * 3;
                    sr += raw[o] as u64;
                    sg += raw[o + 1] as u64;
                    sb += raw[o + 2] as u64;
                    cnt += 1;
                }
            }
            let inv = INV_255 / cnt.max(1) as f64;
            let (rf, gf, bf) = (sr as f64 * inv, sg as f64 * inv, sb as f64 * inv);
            let yv = 0.2126 * rf + 0.7152 * gf + 0.0722 * bf;
            hist[(yv * 255.0 + 0.5).clamp(0.0, 255.0) as usize] += 1;
            y.push(yv);
            cb.push((bf - yv) * 0.5389);
            cr.push((rf - yv) * 0.6350);
        }
    }
    YCbCrBuf {
        y,
        cb,
        cr,
        w: sw,
        h: sh,
        p50_luma: hist_pct(&hist, n as u64, 0.50),
    }
}

fn estimate_unclipped_noise(buf: &YCbCrBuf, yb: &[f64]) -> (f64, f64) {
    let (w, h) = (buf.w, buf.h);
    let mut ty_vals: Vec<Vec<f64>> = (0..TILE_COUNT).map(|_| Vec::new()).collect();
    let mut tc_vals: Vec<Vec<f64>> = (0..TILE_COUNT).map(|_| Vec::new()).collect();
    for r in 1..(h - 1) {
        let ty = ((r * TILE_GRID) / h).min(TILE_GRID - 1);
        let (u, m, d) = ((r - 1) * w, r * w, (r + 1) * w);
        for x in 1..(w - 1) {
            let unclipped = [
                buf.y[m + x],
                buf.y[u + x],
                buf.y[d + x],
                buf.y[m + x - 1],
                buf.y[m + x + 1],
            ]
            .into_iter()
            .all(|v| (0.02..0.98).contains(&v));
            if !unclipped {
                continue;
            }
            let g_o =
                (buf.y[m + x + 1] - buf.y[m + x - 1]).abs() + (buf.y[d + x] - buf.y[u + x]).abs();
            let g_b = (yb[m + x + 1] - yb[m + x - 1]).abs() + (yb[d + x] - yb[u + x]).abs();
            if g_o >= 0.12 || g_b >= 0.08 {
                continue;
            }
            let ti = ty * TILE_GRID + ((x * TILE_GRID) / w).min(TILE_GRID - 1);
            ty_vals[ti].push(immerkaer_at(&buf.y, w, r, x));
            tc_vals[ti]
                .push(0.5 * (immerkaer_at(&buf.cb, w, r, x) + immerkaer_at(&buf.cr, w, r, x)));
        }
    }
    let (mut ym, mut cm) = (
        Vec::with_capacity(TILE_COUNT),
        Vec::with_capacity(TILE_COUNT),
    );
    for ti in 0..TILE_COUNT {
        if ty_vals[ti].len() >= 16 {
            ym.push(median_f64(&mut ty_vals[ti]) * MAD_TO_SIGMA);
            cm.push(median_f64(&mut tc_vals[ti]) * MAD_TO_SIGMA);
        }
    }
    if ym.is_empty() {
        return (0.0, 0.0);
    }
    ym.sort_by(|a, b| a.total_cmp(b));
    cm.sort_by(|a, b| a.total_cmp(b));
    let p15 = ((ym.len() - 1) * 15) / 100;
    (ym[p15], cm[p15])
}

fn verdict_from_scores(sharpness: f64, motion_blur: f64, confidence: f64) -> FocusVerdict {
    if confidence < 0.28 {
        FocusVerdict::Unscoreable
    } else if motion_blur >= 60.0 || (motion_blur >= 55.0 && sharpness < 78.0) {
        FocusVerdict::MotionBlurred
    } else if sharpness >= 68.0 {
        FocusVerdict::Sharp
    } else if sharpness >= 48.0 {
        FocusVerdict::Acceptable
    } else if sharpness >= 30.0 {
        FocusVerdict::Soft
    } else {
        FocusVerdict::Blurry
    }
}

pub(crate) fn compute_focus_analysis_with_tiles(
    raw: &[u8],
    w: u32,
    h: u32,
    _estimated_noise_raw: f64,
) -> (FocusAnalysis, [f64; TILE_COUNT]) {
    let (wu, hu) = (w as usize, h as usize);
    if wu == 0 || hu == 0 || raw.len() < wu.saturating_mul(hu) * 3 {
        return (FocusAnalysis::default(), [0.0; TILE_COUNT]);
    }
    let buf = downscale_area_ycbcr(raw, w, h);
    let (sw, sh) = (buf.w, buf.h);
    if sw < 3 || sh < 3 {
        return (FocusAnalysis::default(), [0.0; TILE_COUNT]);
    }
    let yb = gaussian5_separable(&buf.y, sw, sh);
    let cbb = gaussian5_separable(&buf.cb, sw, sh);
    let crb = gaussian5_separable(&buf.cr, sw, sh);
    let (est_ny, est_nc) = estimate_unclipped_noise(&buf, &yb);
    let (ny2, nc2) = (est_ny * est_ny, est_nc * est_nc);

    let mut tiles = [TileAccum::default(); TILE_COUNT];
    for r in 1..(sh - 1) {
        let ty = ((r * TILE_GRID) / sh).min(TILE_GRID - 1);
        for x in 1..(sw - 1) {
            let ti = ty * TILE_GRID + ((x * TILE_GRID) / sw).min(TILE_GRID - 1);
            let a = &mut tiles[ti];
            let (ly, lcb, lcr, i) = (
                lap_at(&buf.y, sw, r, x),
                lap_at(&buf.cb, sw, r, x),
                lap_at(&buf.cr, sw, r, x),
                r * sw + x,
            );
            a.cnt += 1;
            a.g2_yo += sobel_g2(&buf.y, sw, r, x);
            a.g2_yb += sobel_g2(&yb, sw, r, x);
            a.g2_co += sobel_g2(&buf.cb, sw, r, x) + sobel_g2(&buf.cr, sw, r, x);
            a.g2_cb += sobel_g2(&cbb, sw, r, x) + sobel_g2(&crb, sw, r, x);
            a.l1 += ly;
            a.l2 += ly * ly;
            a.lc2 += lcb * lcb + lcr * lcr;
            a.y1 += buf.y[i];
            a.y2 += buf.y[i] * buf.y[i];
            a.cb1 += buf.cb[i];
            a.cb2 += buf.cb[i] * buf.cb[i];
            a.cr1 += buf.cr[i];
            a.cr2 += buf.cr[i] * buf.cr[i];
        }
    }

    let eval_thresh = 0.008_f64.max(est_ny * 2.4);
    let bokeh_thresh = 0.0010_f64.max(est_ny * 1.5);
    let mut tile_sharp = [0.0_f64; TILE_COUNT];
    let mut eval_tiles: Vec<(f64, f64, u8, u8)> = Vec::with_capacity(TILE_COUNT);
    let (mut smooth_nonsky, mut active, mut max_coarse) = (0usize, 0usize, 0.0_f64);

    for (ti, a) in tiles.iter().enumerate() {
        if a.cnt == 0 {
            continue;
        }
        active += 1;
        let inv = 1.0 / a.cnt as f64;
        let rms_o = ((a.g2_yo * inv - 1.875 * ny2).max(0.0)
            + CHROMA_WT * (a.g2_co * inv - 3.75 * nc2).max(0.0))
        .sqrt();
        let rms_b = ((a.g2_yb * inv - 0.185 * ny2).max(0.0)
            + CHROMA_WT * (a.g2_cb * inv - 0.37 * nc2).max(0.0))
        .sqrt();
        max_coarse = max_coarse.max(rms_b);
        let (my, mcb, mcr) = (a.y1 * inv, a.cb1 * inv, a.cr1 * inv);
        if rms_b >= eval_thresh {
            let lap_var = ((a.l2 * inv - (a.l1 * inv).powi(2)) - 25.0 * ny2).max(0.0)
                + CHROMA_WT * (a.lc2 * inv - 50.0 * nc2).max(0.0);
            let y_var = ((a.y2 * inv - my * my) - ny2).max(0.0);
            let c_var =
                ((a.cb2 * inv - mcb * mcb) + (a.cr2 * inv - mcr * mcr) - 2.0 * nc2).max(0.0);
            let sc = score_reblur_and_lap(rms_o, rms_b, lap_var, y_var + CHROMA_WT * c_var);
            tile_sharp[ti] = sc;
            eval_tiles.push((sc, rms_b, (ti % TILE_GRID) as u8, (ti / TILE_GRID) as u8));
        } else if rms_b >= bokeh_thresh && !(my > 0.30 && mcb > 0.035 && mcr < 0.01) {
            smooth_nonsky += 1;
        }
    }

    let n_eval = eval_tiles.len();
    let eval_frac = (n_eval as f64 / active.max(1) as f64).clamp(0.0, 1.0);
    let motion_blur_score = compute_4axis_motion_blur(&buf.y, sw, sh, est_ny);

    if buf.p50_luma < 0.18 && eval_frac < 0.15 {
        if let Some((ss, scnt)) = detect_pinpoint_stars(raw, wu, hu) {
            let conf = (0.45 + 0.05 * scnt.min(10) as f64).clamp(0.45, 0.90);
            return (
                FocusAnalysis {
                    global_sharpness: ss,
                    subject_sharpness: ss,
                    native_patch_sharpness: ss,
                    sharpness: ss,
                    blurriness: (100.0 - ss).clamp(0.0, 100.0),
                    focus_confidence: conf,
                    evaluable_tile_fraction: eval_frac,
                    motion_blur_score,
                    bokeh_fraction: 0.0,
                    center_sharpness: ss,
                    back_focus_suspect: false,
                    peak_tile: (3, 3),
                    verdict: verdict_from_scores(ss, motion_blur_score, conf),
                },
                [ss; TILE_COUNT],
            );
        }
    }

    if eval_tiles.is_empty() {
        let (focus_confidence, verdict) = if est_ny >= 0.035 {
            (
                (0.35 + (est_ny - 0.035) * 4.0).clamp(0.35, 0.70),
                FocusVerdict::Blurry,
            )
        } else {
            (
                (max_coarse / 0.008).clamp(0.0, 1.0) * 0.20,
                FocusVerdict::Unscoreable,
            )
        };
        return (
            FocusAnalysis {
                focus_confidence,
                motion_blur_score,
                verdict,
                ..FocusAnalysis::default()
            },
            tile_sharp,
        );
    }

    eval_tiles.sort_by(|a, b| b.0.total_cmp(&a.0));
    let (peak_s, peak_tile) = (eval_tiles[0].0, (eval_tiles[0].2, eval_tiles[0].3));
    let global_sharpness =
        (eval_tiles.iter().map(|t| t.0).sum::<f64>() / n_eval as f64).clamp(0.0, 100.0);
    let top_k = ((n_eval as f64 * 0.25).ceil() as usize).clamp(1, 8);
    let subject_sharpness =
        (eval_tiles.iter().take(top_k).map(|t| t.0).sum::<f64>() / top_k as f64).clamp(0.0, 100.0);

    let (mut c_sum, mut c_cnt, mut outer) = (0.0, 0usize, Vec::new());
    for &(sc, _, tx, ty) in &eval_tiles {
        if (2..=5).contains(&tx) && (2..=5).contains(&ty) {
            c_sum += sc;
            c_cnt += 1;
        } else {
            outer.push(sc);
        }
    }
    let center_sharpness = if c_cnt > 0 {
        (c_sum / c_cnt as f64).clamp(0.0, 100.0)
    } else {
        0.0
    };
    let outer_top = if outer.is_empty() {
        0.0
    } else {
        outer.iter().take(4).sum::<f64>() / outer.len().min(4) as f64
    };
    let back_focus_suspect = c_cnt > 0 && center_sharpness < 38.0 && outer_top >= 65.0;

    let peak_gate = ((peak_s - 35.0) / 20.0).clamp(0.0, 1.0);
    let soft_eval = eval_tiles
        .iter()
        .filter(|t| t.0 < (peak_s * 0.35).min(30.0))
        .count();
    let bokeh_fraction =
        (((soft_eval + smooth_nonsky) as f64 / (n_eval + smooth_nonsky).max(1) as f64) * peak_gate)
            .clamp(0.0, 1.0);

    let mut centers: Vec<(usize, usize)> = eval_tiles
        .iter()
        .take(2)
        .map(|&(_, _, tx, ty)| {
            (
                ((tx as usize * 2 + 1) * wu) / 16,
                ((ty as usize * 2 + 1) * hu) / 16,
            )
        })
        .collect();
    let ic = (wu / 2, hu / 2);
    if !centers
        .iter()
        .any(|&(cx, cy)| cx.abs_diff(ic.0) < 64 && cy.abs_diff(ic.1) < 64)
    {
        centers.push(ic);
    }
    let mut p_scores: Vec<f64> = centers
        .into_iter()
        .filter_map(|(cx, cy)| probe_native_patch(raw, wu, hu, cx, cy))
        .collect();
    p_scores.sort_by(|a, b| b.total_cmp(a));
    let (native_patch_sharpness, native_valid) = p_scores
        .first()
        .copied()
        .map_or((subject_sharpness, false), |v| (v, true));

    let subj_w = 0.55 + 0.30 * (bokeh_fraction / 0.35).min(1.0);
    let stage1 = (subj_w * subject_sharpness + (1.0 - subj_w) * global_sharpness).clamp(0.0, 100.0);
    let sharpness = if w.max(h) >= 1600 && native_valid {
        (0.75 * stage1 + 0.25 * native_patch_sharpness).clamp(0.0, 100.0)
    } else {
        stage1
    };
    let mean_coarse = eval_tiles.iter().map(|t| t.1).sum::<f64>() / n_eval as f64;
    let snr_conf = ((mean_coarse / eval_thresh.max(1e-6)) - 0.8).clamp(0.0, 1.5) / 1.5;
    let focus_confidence =
        (0.25 + 0.55 * (n_eval as f64 / 4.0).min(1.0) + 0.20 * snr_conf).clamp(0.30, 1.0);

    (
        FocusAnalysis {
            global_sharpness,
            subject_sharpness,
            native_patch_sharpness,
            sharpness,
            blurriness: (100.0 - sharpness).clamp(0.0, 100.0),
            focus_confidence,
            evaluable_tile_fraction: eval_frac,
            motion_blur_score,
            bokeh_fraction,
            center_sharpness,
            back_focus_suspect,
            peak_tile,
            verdict: verdict_from_scores(sharpness, motion_blur_score, focus_confidence),
        },
        tile_sharp,
    )
}

/// Computes contrast-invariant, noise-compensated focus, micro-focus, bokeh, and motion-blur metrics.
pub fn compute_focus_analysis(
    raw: &[u8],
    w: u32,
    h: u32,
    estimated_noise_raw: f64,
) -> FocusAnalysis {
    compute_focus_analysis_with_tiles(raw, w, h, estimated_noise_raw).0
}
