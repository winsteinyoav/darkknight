//! Linear-light, subject-aware, resolution-invariant exposure and clipping analysis.

use std::collections::VecDeque;

use serde::{Deserialize, Serialize};

const INV_255: f64 = 1.0 / 255.0;
const LINEAR_FLOOR: f64 = 0.0005;
const MIDDLE_GRAY_LIN: f64 = 0.18;
const GRID_MAX_EDGE: u32 = 320;
const TILE_GRID: usize = 8;
const TILE_COUNT: usize = TILE_GRID * TILE_GRID;
const BLOWN_COMPONENT_MIN_FRAC: f64 = 0.004;

/// High-level semantic exposure classification distinguishing intentional key from exposure flaws.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "kebab-case")]
pub enum ExposureVerdict {
    #[default]
    WellExposed,
    IntentionalHighKey,
    IntentionalLowKey,
    Silhouette,
    BlownBackgroundOnly,
    UnderexposedSubject,
    Overexposed,
    Underexposed,
}

/// Specular-tolerant, linear-light highlight/shadow clipping and subject exposure diagnostics.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ExposureAnalysis {
    pub blown_highlights_pct: f64,
    pub channel_clipped_highlights_pct: f64,
    pub specular_glint_pct: f64,
    pub crushed_shadows_pct: f64,
    pub channel_clipped_shadows_pct: f64,
    pub dynamic_range_stops: f64,
    pub highlight_headroom_stops: f64,
    pub saturated_channel_clip_pct: f64,
    pub highlight_wall_ratio: f64,
    pub global_exposure_ev: f64,
    pub subject_exposure_ev: f64,
    pub subject_vs_bg_ev: f64,
    pub subject_blown_pct: f64,
    pub upper_sky_blown_pct: f64,
    pub verdict: ExposureVerdict,
    pub verdict_confidence: f64,
}

pub(crate) struct ExposureContext<'a> {
    pub luma_hist: &'a [u32; 256],
    pub tile_sharpness: &'a [f64; TILE_COUNT],
    pub p02: f64,
    pub p25: f64,
    pub p50: f64,
    pub p75: f64,
    pub p90: f64,
    pub p95: f64,
    pub p98: f64,
    pub p99: f64,
}

#[inline]
fn srgb_f64_to_linear(c: f64) -> f64 {
    let x = c.clamp(0.0, 1.0);
    if x <= 0.04045 {
        x / 12.92
    } else {
        ((x + 0.055) / 1.055).powf(2.4)
    }
}

fn build_srgb_linear_lut() -> [f64; 256] {
    let mut lut = [0.0_f64; 256];
    for (i, slot) in lut.iter_mut().enumerate() {
        *slot = srgb_f64_to_linear(i as f64 * INV_255);
    }
    lut
}

#[inline]
fn luma_10k(r: u8, g: u8, b: u8) -> u32 {
    2126 * r as u32 + 7152 * g as u32 + 722 * b as u32
}

#[inline]
fn is_blown_rgb(r: u8, g: u8, b: u8) -> bool {
    r >= 254 && g >= 254 && b >= 254
}

#[inline]
fn is_skin_pixel(r: u8, g: u8, b: u8, lum: f64) -> bool {
    if !(0.22..=0.82).contains(&lum) || r <= g || g <= b {
        return false;
    }
    let (rf, gf, bf) = (r as f64 * INV_255, g as f64 * INV_255, b as f64 * INV_255);
    let d = rf - bf;
    if d <= 1e-6 {
        return false;
    }
    let sat = d / (1.0 - (rf + bf - 1.0).abs()).max(1e-6);
    (0.15..=0.65).contains(&sat) && (15.0..=45.0).contains(&(60.0 * ((gf - bf) / d)))
}

fn find_hist_percentile(bins: &[u32; 256], total: u64, frac: f64) -> f64 {
    let (target, mut acc) = (((total as f64 * frac).ceil().max(1.0)) as u64, 0u64);
    for (i, &c) in bins.iter().enumerate() {
        acc += c as u64;
        if acc >= target {
            return i as f64 * INV_255;
        }
    }
    f64::from(u8::from(total > 0))
}

#[inline]
fn tile_center_weight(tx: usize, ty: usize) -> f64 {
    if (2..=5).contains(&tx) && (2..=5).contains(&ty) {
        1.0
    } else if (1..=6).contains(&tx) && (1..=6).contains(&ty) {
        0.45
    } else {
        0.15
    }
}

struct BlownPartition {
    blown_contig: u64,
    specular_glints: u64,
    tile_blown: [u64; TILE_COUNT],
    upper_blown: u64,
}

fn partition_blown_components(
    cell_blown: &[u32],
    cell_total: &[u32],
    gw: usize,
    gh: usize,
    px_cnt: u64,
) -> BlownPartition {
    let (n, mut visited) = (gw * gh, vec![false; gw * gh]);
    let (mut queue, mut comp_cells) = (VecDeque::new(), Vec::new());
    let mut out = BlownPartition {
        blown_contig: 0,
        specular_glints: 0,
        tile_blown: [0u64; TILE_COUNT],
        upper_blown: 0,
    };
    for idx in 0..n {
        let cb = cell_blown[idx];
        if cb == 0 {
            continue;
        }
        if cb.saturating_mul(4) < cell_total[idx].max(1) {
            out.specular_glints += cb as u64;
            visited[idx] = true;
            continue;
        }
        if visited[idx] {
            continue;
        }
        visited[idx] = true;
        queue.clear();
        comp_cells.clear();
        queue.push_back(idx);
        let mut comp_px = 0u64;
        while let Some(cur) = queue.pop_front() {
            comp_cells.push(cur);
            comp_px += cell_blown[cur] as u64;
            let (cx, cy) = (cur % gw, cur / gw);
            for ny in cy.saturating_sub(1)..=(cy + 1).min(gh - 1) {
                for nx in cx.saturating_sub(1)..=(cx + 1).min(gw - 1) {
                    let ni = ny * gw + nx;
                    if !visited[ni]
                        && cell_blown[ni] > 0
                        && cell_blown[ni].saturating_mul(4) >= cell_total[ni].max(1)
                    {
                        visited[ni] = true;
                        queue.push_back(ni);
                    }
                }
            }
        }
        if (comp_px as f64 / px_cnt.max(1) as f64) >= BLOWN_COMPONENT_MIN_FRAC {
            out.blown_contig += comp_px;
            for &ci in &comp_cells {
                let (cx, cy, cnt) = (ci % gw, ci / gw, cell_blown[ci] as u64);
                let ti = ((cy * TILE_GRID) / gh).min(TILE_GRID - 1) * TILE_GRID
                    + ((cx * TILE_GRID) / gw).min(TILE_GRID - 1);
                out.tile_blown[ti] += cnt;
                if cy * 2 < gh {
                    out.upper_blown += cnt;
                }
            }
        } else {
            out.specular_glints += comp_px;
        }
    }
    out
}

#[allow(clippy::too_many_arguments)]
fn classify_exposure_verdict(
    ctx: &ExposureContext<'_>,
    blown_pct: f64,
    crushed_pct: f64,
    dr_stops: f64,
    wall_ratio: f64,
    subj_ev: f64,
    subj_vs_bg_ev: f64,
    subj_blown_pct: f64,
) -> (ExposureVerdict, f64) {
    if crushed_pct > 90.0 && ctx.p99 < 0.25 {
        return (
            ExposureVerdict::Underexposed,
            (0.85 + 0.13 * ((crushed_pct - 90.0) / 10.0).min(1.0)).clamp(0.5, 0.98),
        );
    }
    if subj_blown_pct >= 12.0 {
        return (
            ExposureVerdict::Overexposed,
            (0.75 + 0.23 * ((subj_blown_pct - 12.0) / 30.0).min(1.0)).clamp(0.5, 0.98),
        );
    }
    if (10.0..35.0).contains(&blown_pct) && subj_blown_pct < 4.0 && (-1.0..=1.2).contains(&subj_ev)
    {
        return (
            ExposureVerdict::BlownBackgroundOnly,
            (0.68 + 0.22 * ((4.0 - subj_blown_pct) / 4.0).clamp(0.0, 1.0)).clamp(0.5, 0.92),
        );
    }
    if blown_pct >= 35.0 || (blown_pct >= 15.0 && wall_ratio >= 0.40 && subj_blown_pct >= 4.0) {
        return (
            ExposureVerdict::Overexposed,
            (0.72 + 0.25 * ((blown_pct - 15.0) / 35.0).min(1.0)).clamp(0.5, 0.98),
        );
    }
    if ctx.p95 >= 0.78 && (ctx.p90 - ctx.p25) > 0.55 && crushed_pct > 20.0 {
        return (
            ExposureVerdict::Silhouette,
            (0.68 + 0.25 * ((ctx.p90 - ctx.p25 - 0.55) / 0.30).min(1.0)).clamp(0.5, 0.94),
        );
    }
    if ctx.p50 > 0.65
        && wall_ratio < 0.35
        && blown_pct < 12.0
        && crushed_pct < 15.0
        && subj_ev >= -1.0
    {
        return (
            ExposureVerdict::IntentionalHighKey,
            (0.70 + 0.25 * (1.0 - wall_ratio / 0.35)).clamp(0.5, 0.96),
        );
    }
    if crushed_pct > 25.0 && (subj_ev >= -1.2 || (ctx.p99 >= 0.55 && dr_stops >= 5.5)) {
        return (
            ExposureVerdict::IntentionalLowKey,
            (0.68 + 0.25 * ((subj_ev + 1.2) / 2.0).clamp(0.0, 1.0)).clamp(0.5, 0.95),
        );
    }
    if (ctx.p98 < 0.35 && ctx.p50 < 0.18 && subj_ev < -1.5)
        || (crushed_pct > 45.0 && ctx.p99 < 0.40)
    {
        return (
            ExposureVerdict::Underexposed,
            (0.72 + 0.24 * ((0.35 - ctx.p98).max(0.0) / 0.25).min(1.0)).clamp(0.5, 0.97),
        );
    }
    if subj_ev < -1.6 && subj_vs_bg_ev < -1.5 {
        return (
            ExposureVerdict::UnderexposedSubject,
            (0.68 + 0.25 * ((-1.5 - subj_vs_bg_ev) / 2.5).min(1.0)).clamp(0.5, 0.95),
        );
    }
    (
        ExposureVerdict::WellExposed,
        (0.90 - (subj_ev.abs() / 2.0).min(0.35)).clamp(0.55, 0.95),
    )
}

pub(crate) fn compute_exposure_analysis_with_context(
    raw: &[u8],
    w: u32,
    h: u32,
    ctx: &ExposureContext<'_>,
) -> ExposureAnalysis {
    let (wu, hu) = (w as usize, h as usize);
    let px_cnt = wu.saturating_mul(hu);
    if px_cnt == 0 || raw.len() < px_cnt * 3 {
        return ExposureAnalysis::default();
    }
    let lin_lut = build_srgb_linear_lut();
    let sc = (GRID_MAX_EDGE as f64 / w.max(h).max(1) as f64).min(1.0);
    let (gw, gh) = (
        ((w as f64 * sc).round() as usize).clamp(1, wu),
        ((h as f64 * sc).round() as usize).clamp(1, hu),
    );
    let (mut cell_blown, mut cell_total) = (vec![0u32; gw * gh], vec![0u32; gw * gh]);
    let (mut tile_lin_sum, mut tile_px, mut tile_skin) = (
        [0.0_f64; TILE_COUNT],
        [0u64; TILE_COUNT],
        [0u64; TILE_COUNT],
    );
    let (mut ch_hi, mut ch_lo, mut crushed, mut sat_clip, mut g_lin_sum, mut upper_px) =
        (0u64, 0u64, 0u64, 0u64, 0.0, 0u64);

    for y in 0..hu {
        let (row_off, gy, ty) = (
            y * wu,
            (y * gh) / hu,
            ((y * TILE_GRID) / hu).min(TILE_GRID - 1),
        );
        let in_upper = gy * 2 < gh;
        for x in 0..wu {
            let o = (row_off + x) * 3;
            let (r, g, b) = (raw[o], raw[o + 1], raw[o + 2]);
            let (mx, mn) = (r.max(g).max(b), r.min(g).min(b));
            ch_hi += u64::from(mx >= 252);
            ch_lo += u64::from(mn <= 3);
            sat_clip += u64::from(mx >= 254 && mn < 230);
            let l10k = luma_10k(r, g, b);
            crushed += u64::from(mx <= 8 && l10k <= 50_000);
            let lin_y = 0.2126 * lin_lut[r as usize]
                + 0.7152 * lin_lut[g as usize]
                + 0.0722 * lin_lut[b as usize];
            g_lin_sum += lin_y;
            upper_px += u64::from(in_upper);
            let gi = gy * gw + (x * gw) / wu;
            cell_total[gi] += 1;
            cell_blown[gi] += u32::from(is_blown_rgb(r, g, b));
            let ti = ty * TILE_GRID + ((x * TILE_GRID) / wu).min(TILE_GRID - 1);
            tile_lin_sum[ti] += lin_y;
            tile_px[ti] += 1;
            tile_skin[ti] += u64::from(is_skin_pixel(r, g, b, l10k as f64 / 2_550_000.0));
        }
    }

    let part = partition_blown_components(&cell_blown, &cell_total, gw, gh, px_cnt as u64);
    let inv_px = 100.0 / px_cnt as f64;
    let blown_highlights_pct = (part.blown_contig as f64 * inv_px).clamp(0.0, 100.0);
    let crushed_shadows_pct = (crushed as f64 * inv_px).clamp(0.0, 100.0);
    let bright_zone: u64 = ctx.luma_hist[230..=255].iter().map(|&c| c as u64).sum();
    let highlight_wall_ratio = if bright_zone > 0 {
        (((ctx.luma_hist[254] as u64 + ctx.luma_hist[255] as u64) as f64) / bright_zone as f64)
            .clamp(0.0, 1.0)
    } else {
        0.0
    };
    let (y02_lin, y98_lin) = (srgb_f64_to_linear(ctx.p02), srgb_f64_to_linear(ctx.p98));
    let dynamic_range_stops = ((y98_lin + LINEAR_FLOOR) / (y02_lin + LINEAR_FLOOR))
        .log2()
        .max(0.0);
    let highlight_headroom_stops = (1.0 / y98_lin.max(LINEAR_FLOOR)).log2().max(0.0);
    let global_exposure_ev =
        ((g_lin_sum / px_cnt as f64).max(LINEAR_FLOOR) / MIDDLE_GRAY_LIN).log2();

    let is_low_key_bg = crushed_shadows_pct > 25.0 && ctx.p75 < 0.45;
    let mut tile_info: Vec<(f64, f64, f64)> = Vec::with_capacity(TILE_COUNT);
    for ti in 0..TILE_COUNT {
        let cnt = tile_px[ti];
        if cnt == 0 {
            continue;
        }
        let cw = tile_center_weight(ti % TILE_GRID, ti / TILE_GRID);
        let (tl, ts, tb) = (
            tile_lin_sum[ti] / cnt as f64,
            tile_skin[ti] as f64 / cnt as f64,
            part.tile_blown[ti] as f64 / cnt as f64,
        );
        let lit = if is_low_key_bg && tl > 0.03 {
            1.0 + 6.0 * (tl / MIDDLE_GRAY_LIN).min(1.5)
        } else {
            1.0
        };
        let sharp_eff = (ctx.tile_sharpness[ti] / 100.0).clamp(0.0, 1.0) * (1.0 - tb);
        let sw = cw * (0.25 + 1.75 * sharp_eff) * (1.0 + 3.0 * ts) * lit * (1.0 - 0.75 * tb);
        tile_info.push((sw, tl, tb));
    }
    tile_info.sort_by(|a, b| b.0.total_cmp(&a.0));
    let n_subj = tile_info.len().clamp(1, 16);
    let (mut sl_w, mut sb_w, mut sw_s) = (0.0, 0.0, 0.0);
    for &(sw, tl, tb) in tile_info.iter().take(n_subj) {
        let w_eff = sw.max(1e-6);
        sl_w += w_eff * tl;
        sb_w += w_eff * tb;
        sw_s += w_eff;
    }
    let bg_slice = if tile_info.len() > n_subj {
        &tile_info[n_subj..]
    } else {
        &tile_info[..]
    };
    let bg_lin = bg_slice.iter().map(|t| t.1).sum::<f64>() / bg_slice.len().max(1) as f64;
    let subject_exposure_ev = ((sl_w / sw_s.max(1e-9)).max(LINEAR_FLOOR) / MIDDLE_GRAY_LIN).log2();
    let subject_vs_bg_ev =
        subject_exposure_ev - (bg_lin.max(LINEAR_FLOOR) / MIDDLE_GRAY_LIN).log2();
    let subject_blown_pct = ((sb_w / sw_s.max(1e-9)) * 100.0).clamp(0.0, 100.0);
    let (verdict, verdict_confidence) = classify_exposure_verdict(
        ctx,
        blown_highlights_pct,
        crushed_shadows_pct,
        dynamic_range_stops,
        highlight_wall_ratio,
        subject_exposure_ev,
        subject_vs_bg_ev,
        subject_blown_pct,
    );

    ExposureAnalysis {
        blown_highlights_pct,
        channel_clipped_highlights_pct: (ch_hi as f64 * inv_px).clamp(0.0, 100.0),
        specular_glint_pct: (part.specular_glints as f64 * inv_px).clamp(0.0, 100.0),
        crushed_shadows_pct,
        channel_clipped_shadows_pct: (ch_lo as f64 * inv_px).clamp(0.0, 100.0),
        dynamic_range_stops,
        highlight_headroom_stops,
        saturated_channel_clip_pct: (sat_clip as f64 * inv_px).clamp(0.0, 100.0),
        highlight_wall_ratio,
        global_exposure_ev,
        subject_exposure_ev,
        subject_vs_bg_ev,
        subject_blown_pct,
        upper_sky_blown_pct: (part.upper_blown as f64 * 100.0 / upper_px.max(1) as f64)
            .clamp(0.0, 100.0),
        verdict,
        verdict_confidence,
    }
}

/// Computes specular-tolerant, linear-light highlight/shadow clipping and exposure verdict.
pub fn compute_exposure_analysis(
    raw: &[u8],
    w: u32,
    h: u32,
    p02: f64,
    p98: f64,
) -> ExposureAnalysis {
    let px_cnt = (w as usize).saturating_mul(h as usize);
    if px_cnt == 0 || raw.len() < px_cnt * 3 {
        return ExposureAnalysis::default();
    }
    let mut luma_hist = [0u32; 256];
    for px in raw.chunks_exact(3).take(px_cnt) {
        luma_hist[((luma_10k(px[0], px[1], px[2]) + 5_000) / 10_000).min(255) as usize] += 1;
    }
    let pct = |f| find_hist_percentile(&luma_hist, px_cnt as u64, f);
    let ctx = ExposureContext {
        luma_hist: &luma_hist,
        tile_sharpness: &[50.0; TILE_COUNT],
        p02,
        p25: pct(0.25),
        p50: pct(0.50),
        p75: pct(0.75),
        p90: pct(0.90),
        p95: pct(0.95),
        p98,
        p99: pct(0.99),
    };
    compute_exposure_analysis_with_context(raw, w, h, &ctx)
}
