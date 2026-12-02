use rayon::prelude::*;

use crate::imaging::color_math::{mix, smoothstep};
use crate::models::{
    sanitize_curve_points, CurvePoint, EditSettings, SpotMode, SpotRemoval, MAX_SPOTS,
};

const INV_255: f32 = 1.0 / 255.0;
pub const POINT_CURVE_LUT_LEN: usize = 256;

/// 8 evenly spaced rim direction unit vectors `θ_k = k * 45°` (`k = 0..7`) for
/// seamless directional Spot Heal (`ARCH-044`).
const RIM_DIRS: [(f32, f32); 8] = {
    let d = std::f32::consts::FRAC_1_SQRT_2;
    [
        (1.0, 0.0),
        (d, d),
        (0.0, 1.0),
        (-d, d),
        (-1.0, 0.0),
        (-d, -d),
        (0.0, -1.0),
        (d, -d),
    ]
};

#[inline]
fn to_u8(v: f32) -> u8 {
    (v.clamp(0.0, 1.0) * 255.0).round() as u8
}

/// Precomputed 1D Fritsch–Carlson monotonic cubic Hermite spline (zero overshoot).
#[derive(Debug, Clone)]
pub struct MonotonicSpline {
    pts: Vec<CurvePoint>,
    tangents: Vec<f32>,
}

impl MonotonicSpline {
    pub fn from_points(raw_pts: &[CurvePoint]) -> Self {
        let pts = sanitize_curve_points(raw_pts);
        let n = pts.len();
        let d: Vec<f32> = (0..n - 1)
            .map(|i| (pts[i + 1].y - pts[i].y) / (pts[i + 1].x - pts[i].x).max(1e-6))
            .collect();
        let mut m = vec![0.0_f32; n];
        (m[0], m[n - 1]) = (d[0], d[n - 2]);
        for i in 1..n - 1 {
            if d[i - 1] * d[i] > 0.0 {
                m[i] = 0.5 * (d[i - 1] + d[i]);
            }
        }
        for i in 0..n - 1 {
            if d[i].abs() < 1e-6 {
                (m[i], m[i + 1]) = (0.0, 0.0);
            } else {
                let (a, b) = (m[i] / d[i], m[i + 1] / d[i]);
                let hyp = a.hypot(b);
                if hyp > 3.0 {
                    let tau = 3.0 / hyp;
                    (m[i], m[i + 1]) = (tau * a * d[i], tau * b * d[i]);
                }
            }
        }
        Self { pts, tangents: m }
    }

    pub fn evaluate(&self, x: f32) -> f32 {
        let xc = x.clamp(0.0, 1.0);
        let last = self.pts.len() - 1;
        if xc <= self.pts[0].x {
            return self.pts[0].y.clamp(0.0, 1.0);
        }
        if xc >= self.pts[last].x {
            return self.pts[last].y.clamp(0.0, 1.0);
        }
        let seg = (0..last)
            .find(|&i| xc >= self.pts[i].x && xc <= self.pts[i + 1].x)
            .unwrap_or(last - 1);
        let h = (self.pts[seg + 1].x - self.pts[seg].x).max(1e-6);
        let t = ((xc - self.pts[seg].x) / h).clamp(0.0, 1.0);
        let (t2, t3) = (t * t, t * t * t);
        ((2.0 * t3 - 3.0 * t2 + 1.0) * self.pts[seg].y
            + (t3 - 2.0 * t2 + t) * h * self.tangents[seg]
            + (-2.0 * t3 + 3.0 * t2) * self.pts[seg + 1].y
            + (t3 - t2) * h * self.tangents[seg + 1])
            .clamp(0.0, 1.0)
    }
}

/// Evaluates a Fritsch–Carlson monotonic cubic Hermite spline at normalized `x ∈ [0, 1]`.
pub fn evaluate_monotonic_spline(points: &[CurvePoint], x: f32) -> f32 {
    MonotonicSpline::from_points(points).evaluate(x)
}

/// Precomputed 256-entry composed RGB/R/G/B Point Tone Curve LUT matching WebGL2 `u_pointCurveLut`.
#[derive(Debug, Clone, Copy)]
pub struct PointCurveLuts {
    pub r: [f32; POINT_CURVE_LUT_LEN],
    pub g: [f32; POINT_CURVE_LUT_LEN],
    pub b: [f32; POINT_CURVE_LUT_LEN],
}

impl PointCurveLuts {
    #[inline]
    fn sample(lut: &[f32; POINT_CURVE_LUT_LEN], x: f32) -> f32 {
        let pos = x.clamp(0.0, 1.0) * 255.0;
        let idx = pos as usize;
        if idx >= 255 {
            lut[255]
        } else {
            lut[idx] + (lut[idx + 1] - lut[idx]) * (pos - idx as f32)
        }
    }

    #[inline]
    pub fn apply(&self, r: f32, g: f32, b: f32) -> (f32, f32, f32) {
        let s = Self::sample;
        (s(&self.r, r), s(&self.g, g), s(&self.b, b))
    }
}

/// Builds the 256-entry composed RGB -> Red/Green/Blue point curve LUTs per Sprint 7 Section 4.3.
pub fn build_point_curve_luts(edits: &EditSettings) -> PointCurveLuts {
    let rgb = MonotonicSpline::from_points(&edits.point_curve_rgb);
    let red = MonotonicSpline::from_points(&edits.point_curve_red);
    let green = MonotonicSpline::from_points(&edits.point_curve_green);
    let blue = MonotonicSpline::from_points(&edits.point_curve_blue);
    let (mut r, mut g, mut b) = ([0.0_f32; 256], [0.0_f32; 256], [0.0_f32; 256]);
    for i in 0..POINT_CURVE_LUT_LEN {
        let mid = rgb.evaluate(i as f32 / 255.0);
        (r[i], g[i], b[i]) = (red.evaluate(mid), green.evaluate(mid), blue.evaluate(mid));
    }
    PointCurveLuts { r, g, b }
}

#[inline]
fn sat_col(c: [f32; 3], s: f32) -> [f32; 3] {
    let m = (c[0] + c[1] + c[2]) / 3.0;
    [m + (c[0] - m) * s, m + (c[1] - m) * s, m + (c[2] - m) * s]
}

/// Builds the row-normalized white-preserving 3×3 Camera Calibration matrix per Section 4.2.
/// Guarantees `M * (1, 1, 1) == (1, 1, 1)` so pure white and neutral grays stay unshifted.
pub fn build_calibration_matrix(edits: &EditSettings) -> [[f32; 3]; 3] {
    let rh = edits.cal_red_hue as f32 * 0.0035;
    let gh = edits.cal_green_hue as f32 * 0.0035;
    let bh = edits.cal_blue_hue as f32 * 0.0035;
    let rs = 1.0 + edits.cal_red_sat as f32 * 0.0065;
    let gs = 1.0 + edits.cal_green_sat as f32 * 0.0065;
    let bs = 1.0 + edits.cal_blue_sat as f32 * 0.0065;
    let pr = sat_col([1.0, rh.max(0.0), (-rh).max(0.0)], rs);
    let pg = sat_col([(-gh).max(0.0), 1.0, gh.max(0.0)], gs);
    let pb = sat_col([bh.max(0.0), (-bh).max(0.0), 1.0], bs);
    let mut m = [[0.0_f32; 3]; 3];
    for k in 0..3 {
        let sum = (pr[k] + pg[k] + pb[k]).max(1e-4);
        m[k] = [pr[k] / sum, pg[k] / sum, pb[k] / sum];
    }
    m
}

pub(crate) struct CalibrationPrecomp {
    pub(crate) active: bool,
    shadow_tint: f32,
    matrix: [[f32; 3]; 3],
}

impl CalibrationPrecomp {
    pub(crate) fn from_edits(e: &EditSettings) -> Self {
        let active = e.has_calibration_edits();
        let matrix = if active {
            build_calibration_matrix(e)
        } else {
            [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]]
        };
        let shadow_tint = e.cal_shadow_tint as f32;
        Self {
            active,
            shadow_tint,
            matrix,
        }
    }

    #[inline]
    pub(crate) fn apply(&self, r_in: f32, g_in: f32, b_in: f32) -> (f32, f32, f32) {
        let mut r = r_in.clamp(0.0, 1.0);
        let mut g = g_in.clamp(0.0, 1.0);
        let mut b = b_in.clamp(0.0, 1.0);
        if !self.active {
            return (r, g, b);
        }
        if self.shadow_tint != 0.0 {
            let lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
            let st = (self.shadow_tint / 100.0) * 0.20 * (1.0 - lum).powi(2);
            r = (r + st * 0.5).clamp(0.0, 1.0);
            g = (g - st).clamp(0.0, 1.0);
            b = (b + st * 0.5).clamp(0.0, 1.0);
        }
        let m = &self.matrix;
        (
            (m[0][0] * r + m[0][1] * g + m[0][2] * b).clamp(0.0, 1.0),
            (m[1][0] * r + m[1][1] * g + m[1][2] * b).clamp(0.0, 1.0),
            (m[2][0] * r + m[2][1] * g + m[2][2] * b).clamp(0.0, 1.0),
        )
    }
}

/// Applies Camera Color Calibration (Shadow Tint + 3×3 Primary Matrix) to normalized RGB `[0, 1]`.
pub fn apply_camera_calibration(r: f32, g: f32, b: f32, edits: &EditSettings) -> (f32, f32, f32) {
    CalibrationPrecomp::from_edits(&edits.clamped()).apply(r, g, b)
}

/// Precomputed 8-point rim color deltas (`target - source`) and their uniform mean for
/// directional Spot Heal (`ARCH-044`).
struct RimDeltas8 {
    rim: [(f32, f32, f32); 8],
    mean: (f32, f32, f32),
}

/// Bilinear view over a rectangular sub-buffer (`rect = [ox, oy, pw, ph]`, `full = [w, h, ch]`).
struct Patch<'a>(&'a [u8], [usize; 4], [usize; 3]);

impl Patch<'_> {
    #[inline]
    fn sample(&self, u: f32, v: f32) -> (f32, f32, f32) {
        let ([ox, oy, pw, ph], [fw, fh, ch]) = (self.1, self.2);
        let sx = (u * fw as f32 - 0.5).clamp(0.0, (fw - 1) as f32);
        let sy = (v * fh as f32 - 0.5).clamp(0.0, (fh - 1) as f32);
        let (fx, fy) = (sx - sx.floor(), sy - sy.floor());
        let (ix, iy) = (sx.floor() as usize, sy.floor() as usize);
        let lx0 = ix.saturating_sub(ox).min(pw - 1);
        let lx1 = (ix + 1).saturating_sub(ox).min(pw - 1);
        let ly0 = iy.saturating_sub(oy).min(ph - 1);
        let ly1 = (iy + 1).saturating_sub(oy).min(ph - 1);
        let stride = pw * ch;
        let (i00, i10) = (ly0 * stride + lx0 * ch, ly0 * stride + lx1 * ch);
        let (i01, i11) = (ly1 * stride + lx0 * ch, ly1 * stride + lx1 * ch);
        let c = |k: usize| {
            let top = mix(self.0[i00 + k] as f32, self.0[i10 + k] as f32, fx);
            let bot = mix(self.0[i01 + k] as f32, self.0[i11 + k] as f32, fx);
            mix(top, bot, fy) * INV_255
        };
        (c(0), c(1), c(2))
    }

    fn rim_deltas_8(
        &self,
        tx: f32,
        ty: f32,
        sx: f32,
        sy: f32,
        rim_ru: f32,
        rim_r: f32,
    ) -> RimDeltas8 {
        let mut rim = [(0.0_f32, 0.0_f32, 0.0_f32); 8];
        let (mut mr, mut mg, mut mb) = (0.0_f32, 0.0_f32, 0.0_f32);
        for (k, &(cos_k, sin_k)) in RIM_DIRS.iter().enumerate() {
            let (tr, tg, tb) = self.sample(
                (tx + cos_k * rim_ru).clamp(0.0, 1.0),
                (ty + sin_k * rim_r).clamp(0.0, 1.0),
            );
            let (sr, sg, sb) = self.sample(
                (sx + cos_k * rim_ru).clamp(0.0, 1.0),
                (sy + sin_k * rim_r).clamp(0.0, 1.0),
            );
            let d = (tr - sr, tg - sg, tb - sb);
            rim[k] = d;
            mr += d.0;
            mg += d.1;
            mb += d.2;
        }
        RimDeltas8 {
            rim,
            mean: (mr * 0.125, mg * 0.125, mb * 0.125),
        }
    }
}

#[inline]
fn uv_bounds(lo: f32, hi: f32, dim: usize) -> (usize, usize) {
    let a = (lo * dim as f32 - 0.5).clamp(0.0, (dim - 1) as f32).floor() as usize;
    let b = (hi * dim as f32 - 0.5).clamp(0.0, (dim - 1) as f32).floor() as usize;
    (a.saturating_sub(1), (b + 2).min(dim))
}

/// Applies up to `MAX_SPOTS` (32) Spot Removal Heal/Clone patches in-place via `rayon`
/// in post-crop normalized UV space per Sprint 7 Section 4.1.
pub fn apply_spots_in_place(raw: &mut [u8], w: usize, h: usize, ch: usize, spots: &[SpotRemoval]) {
    let total = match w.checked_mul(h).and_then(|n| n.checked_mul(ch)) {
        Some(n) if n > 0 => n,
        _ => return,
    };
    if ch < 3 || raw.len() < total || spots.is_empty() {
        return;
    }
    let buf = &mut raw[..total];
    let (stride, inv_w, inv_h) = (w * ch, 1.0 / (w as f32), 1.0 / (h as f32));
    let aspect = (w as f32) / (h.max(1) as f32);

    for spot in spots.iter().take(MAX_SPOTS).map(SpotRemoval::clamped) {
        let (tx, ty) = (spot.target_x as f32, spot.target_y as f32);
        let (sx, sy) = (spot.source_x as f32, spot.source_y as f32);
        let radius = spot.radius as f32;
        let ru = radius / aspect.max(1e-4);
        let inner = radius * (1.0 - spot.feather as f32 / 100.0).clamp(0.0, 0.999);
        let opacity = (spot.opacity as f32 / 100.0).clamp(0.01, 1.0);

        let tx0 = ((tx - ru) * w as f32).floor().max(0.0) as usize;
        let tx1 = (((tx + ru) * w as f32).ceil().max(0.0) as usize).min(w);
        let ty0 = ((ty - radius) * h as f32).floor().max(0.0) as usize;
        let ty1 = (((ty + radius) * h as f32).ceil().max(0.0) as usize).min(h);
        if tx0 >= tx1 || ty0 >= ty1 {
            continue;
        }

        let is_heal = spot.mode == SpotMode::Heal;
        let heal_rim = if is_heal {
            let full = Patch(buf, [0, 0, w, h], [w, h, ch]);
            full.rim_deltas_8(tx, ty, sx, sy, ru * 1.05, radius * 1.05)
        } else {
            RimDeltas8 {
                rim: [(0.0_f32, 0.0_f32, 0.0_f32); 8],
                mean: (0.0_f32, 0.0_f32, 0.0_f32),
            }
        };

        let su0 = (sx + ((tx0 as f32 + 0.5) * inv_w - tx)).clamp(0.0, 1.0);
        let su1 = (sx + (((tx1 - 1) as f32 + 0.5) * inv_w - tx)).clamp(0.0, 1.0);
        let sv0 = (sy + ((ty0 as f32 + 0.5) * inv_h - ty)).clamp(0.0, 1.0);
        let sv1 = (sy + (((ty1 - 1) as f32 + 0.5) * inv_h - ty)).clamp(0.0, 1.0);
        let (sx0, sx1) = uv_bounds(su0, su1, w);
        let (sy0, sy1) = uv_bounds(sv0, sv1, h);
        let (pw, ph) = (sx1 - sx0, sy1 - sy0);
        let mut src_data = Vec::with_capacity(pw * ph * ch);
        for py in sy0..sy1 {
            let start = py * stride + sx0 * ch;
            src_data.extend_from_slice(&buf[start..start + pw * ch]);
        }
        let patch = Patch(&src_data, [sx0, sy0, pw, ph], [w, h, ch]);

        buf[ty0 * stride..ty1 * stride]
            .par_chunks_mut(stride)
            .enumerate()
            .for_each(|(dy_row, row)| {
                let v = ((ty0 + dy_row) as f32 + 0.5) * inv_h;
                let dy = v - ty;
                for x in tx0..tx1 {
                    let u = (x as f32 + 0.5) * inv_w;
                    let dx = (u - tx) * aspect;
                    let dist = dx.hypot(dy);
                    if dist >= radius {
                        continue;
                    }
                    let alpha = (1.0 - smoothstep(inner, radius, dist)) * opacity;
                    if alpha <= 1e-4 {
                        continue;
                    }
                    let su = (sx + (u - tx)).clamp(0.0, 1.0);
                    let sv = (sy + (v - ty)).clamp(0.0, 1.0);
                    let (mut pr, mut pg, mut pb) = patch.sample(su, sv);
                    if is_heal {
                        let local_shift = if dist < 1e-4 {
                            heal_rim.mean
                        } else {
                            let inv_d = 1.0 / dist;
                            let (dir_x, dir_y) = (dx * inv_d, dy * inv_d);
                            let (mut sr, mut sg, mut sb, mut sw) =
                                (0.0_f32, 0.0_f32, 0.0_f32, 0.0_f32);
                            for (k, &(cos_k, sin_k)) in RIM_DIRS.iter().enumerate() {
                                let dot = (dir_x * cos_k + dir_y * sin_k).max(0.0);
                                let wk = (dot * 0.5 + 0.5).powi(2);
                                let dk = heal_rim.rim[k];
                                sr += wk * dk.0;
                                sg += wk * dk.1;
                                sb += wk * dk.2;
                                sw += wk;
                            }
                            let inv_sw = 1.0 / sw.max(1e-6);
                            (sr * inv_sw, sg * inv_sw, sb * inv_sw)
                        };
                        pr = (pr + local_shift.0 * 0.80).clamp(0.0, 1.0);
                        pg = (pg + local_shift.1 * 0.80).clamp(0.0, 1.0);
                        pb = (pb + local_shift.2 * 0.80).clamp(0.0, 1.0);
                    }
                    let i = x * ch;
                    row[i] = to_u8(mix(row[i] as f32 * INV_255, pr, alpha));
                    row[i + 1] = to_u8(mix(row[i + 1] as f32 * INV_255, pg, alpha));
                    row[i + 2] = to_u8(mix(row[i + 2] as f32 * INV_255, pb, alpha));
                }
            });
    }
}

struct PatchF32<'a>(&'a [f32], [usize; 4], [usize; 2]);

impl PatchF32<'_> {
    #[inline]
    fn sample(&self, u: f32, v: f32) -> (f32, f32, f32) {
        let ([ox, oy, pw, ph], [w, h]) = (self.1, self.2);
        let sx = (u.clamp(0.0, 1.0) * w as f32 - 0.5).clamp(0.0, (w - 1) as f32);
        let sy = (v.clamp(0.0, 1.0) * h as f32 - 0.5).clamp(0.0, (h - 1) as f32);
        let (fx, fy) = (sx - sx.floor(), sy - sy.floor());
        let (ix, iy) = (sx.floor() as usize, sy.floor() as usize);
        let lx0 = ix.saturating_sub(ox).min(pw - 1);
        let lx1 = (ix + 1).saturating_sub(ox).min(pw - 1);
        let ly0 = iy.saturating_sub(oy).min(ph - 1);
        let ly1 = (iy + 1).saturating_sub(oy).min(ph - 1);
        let stride = pw * 3;
        let (i00, i10) = (ly0 * stride + lx0 * 3, ly0 * stride + lx1 * 3);
        let (i01, i11) = (ly1 * stride + lx0 * 3, ly1 * stride + lx1 * 3);
        let c = |k: usize| {
            mix(
                mix(self.0[i00 + k], self.0[i10 + k], fx),
                mix(self.0[i01 + k], self.0[i11 + k], fx),
                fy,
            )
        };
        (c(0), c(1), c(2))
    }

    fn rim_deltas_8(
        &self,
        tx: f32,
        ty: f32,
        sx: f32,
        sy: f32,
        rim_ru: f32,
        rim_r: f32,
    ) -> RimDeltas8 {
        let mut rim = [(0.0_f32, 0.0_f32, 0.0_f32); 8];
        let (mut mr, mut mg, mut mb) = (0.0_f32, 0.0_f32, 0.0_f32);
        for (k, &(cos_k, sin_k)) in RIM_DIRS.iter().enumerate() {
            let (tr, tg, tb) = self.sample(
                (tx + cos_k * rim_ru).clamp(0.0, 1.0),
                (ty + sin_k * rim_r).clamp(0.0, 1.0),
            );
            let (sr, sg, sb) = self.sample(
                (sx + cos_k * rim_ru).clamp(0.0, 1.0),
                (sy + sin_k * rim_r).clamp(0.0, 1.0),
            );
            let d = (tr - sr, tg - sg, tb - sb);
            rim[k] = d;
            mr += d.0;
            mg += d.1;
            mb += d.2;
        }
        RimDeltas8 {
            rim,
            mean: (mr * 0.125, mg * 0.125, mb * 0.125),
        }
    }
}

/// Full-precision `f32` Spot Removal Heal/Clone pass for 16-bit/RAW HDR exports (`v0.49.0`).
/// Parity-matched to [`apply_spots_in_place`] with zero 8-bit quantization.
pub fn apply_spots_in_place_f32(buf: &mut [f32], w: usize, h: usize, spots: &[SpotRemoval]) {
    let total = match w.checked_mul(h).and_then(|n| n.checked_mul(3)) {
        Some(n) if n > 0 => n,
        _ => return,
    };
    if buf.len() < total || spots.is_empty() {
        return;
    }
    let buf = &mut buf[..total];
    let (stride, inv_w, inv_h) = (w * 3, 1.0 / (w as f32), 1.0 / (h as f32));
    let aspect = (w as f32) / (h.max(1) as f32);

    for spot in spots.iter().take(MAX_SPOTS).map(SpotRemoval::clamped) {
        let (tx, ty) = (spot.target_x as f32, spot.target_y as f32);
        let (sx, sy) = (spot.source_x as f32, spot.source_y as f32);
        let radius = spot.radius as f32;
        let ru = radius / aspect.max(1e-4);
        let inner = radius * (1.0 - spot.feather as f32 / 100.0).clamp(0.0, 0.999);
        let opacity = (spot.opacity as f32 / 100.0).clamp(0.01, 1.0);

        let tx0 = ((tx - ru) * w as f32).floor().max(0.0) as usize;
        let tx1 = (((tx + ru) * w as f32).ceil().max(0.0) as usize).min(w);
        let ty0 = ((ty - radius) * h as f32).floor().max(0.0) as usize;
        let ty1 = (((ty + radius) * h as f32).ceil().max(0.0) as usize).min(h);
        if tx0 >= tx1 || ty0 >= ty1 {
            continue;
        }

        let is_heal = spot.mode == SpotMode::Heal;
        let heal_rim = if is_heal {
            PatchF32(buf, [0, 0, w, h], [w, h]).rim_deltas_8(
                tx,
                ty,
                sx,
                sy,
                ru * 1.05,
                radius * 1.05,
            )
        } else {
            RimDeltas8 {
                rim: [(0.0_f32, 0.0_f32, 0.0_f32); 8],
                mean: (0.0_f32, 0.0_f32, 0.0_f32),
            }
        };

        let su0 = (sx + ((tx0 as f32 + 0.5) * inv_w - tx)).clamp(0.0, 1.0);
        let su1 = (sx + (((tx1 - 1) as f32 + 0.5) * inv_w - tx)).clamp(0.0, 1.0);
        let sv0 = (sy + ((ty0 as f32 + 0.5) * inv_h - ty)).clamp(0.0, 1.0);
        let sv1 = (sy + (((ty1 - 1) as f32 + 0.5) * inv_h - ty)).clamp(0.0, 1.0);
        let (sx0, sx1) = uv_bounds(su0, su1, w);
        let (sy0, sy1) = uv_bounds(sv0, sv1, h);
        let (pw, ph) = (sx1 - sx0, sy1 - sy0);
        let mut src_data = Vec::with_capacity(pw * ph * 3);
        for py in sy0..sy1 {
            let start = py * stride + sx0 * 3;
            src_data.extend_from_slice(&buf[start..start + pw * 3]);
        }
        let patch = PatchF32(&src_data, [sx0, sy0, pw, ph], [w, h]);

        buf[ty0 * stride..ty1 * stride]
            .par_chunks_mut(stride)
            .enumerate()
            .for_each(|(dy_row, row)| {
                let v = ((ty0 + dy_row) as f32 + 0.5) * inv_h;
                let dy = v - ty;
                for x in tx0..tx1 {
                    let u = (x as f32 + 0.5) * inv_w;
                    let dx = (u - tx) * aspect;
                    let dist = dx.hypot(dy);
                    if dist >= radius {
                        continue;
                    }
                    let alpha = (1.0 - smoothstep(inner, radius, dist)) * opacity;
                    if alpha <= 1e-4 {
                        continue;
                    }
                    let su = (sx + (u - tx)).clamp(0.0, 1.0);
                    let sv = (sy + (v - ty)).clamp(0.0, 1.0);
                    let (mut pr, mut pg, mut pb) = patch.sample(su, sv);
                    if is_heal {
                        let local_shift = if dist < 1e-4 {
                            heal_rim.mean
                        } else {
                            let inv_d = 1.0 / dist;
                            let (dir_x, dir_y) = (dx * inv_d, dy * inv_d);
                            let (mut sr, mut sg, mut sb, mut sw) =
                                (0.0_f32, 0.0_f32, 0.0_f32, 0.0_f32);
                            for (k, &(cos_k, sin_k)) in RIM_DIRS.iter().enumerate() {
                                let wk =
                                    ((dir_x * cos_k + dir_y * sin_k).max(0.0) * 0.5 + 0.5).powi(2);
                                let dk = heal_rim.rim[k];
                                sr += wk * dk.0;
                                sg += wk * dk.1;
                                sb += wk * dk.2;
                                sw += wk;
                            }
                            let inv_sw = 1.0 / sw.max(1e-6);
                            (sr * inv_sw, sg * inv_sw, sb * inv_sw)
                        };
                        pr = (pr + local_shift.0 * 0.80).clamp(0.0, 1.0);
                        pg = (pg + local_shift.1 * 0.80).clamp(0.0, 1.0);
                        pb = (pb + local_shift.2 * 0.80).clamp(0.0, 1.0);
                    }
                    let i = x * 3;
                    row[i] = mix(row[i], pr, alpha);
                    row[i + 1] = mix(row[i + 1], pg, alpha);
                    row[i + 2] = mix(row[i + 2], pb, alpha);
                }
            });
    }
}
