pub use crate::imaging::bw_mix::apply_bw_mix;
use crate::imaging::mastery::{
    apply_camera_calibration, build_point_curve_luts, CalibrationPrecomp, MonotonicSpline,
    PointCurveLuts,
};
pub(crate) use crate::imaging::split_toning::SplitTonePrecomp;
pub use crate::imaging::split_toning::{
    apply_color_grading_3way, apply_hsl_adjustments, apply_hsl_adjustments_v2, apply_split_toning,
    hsl_to_rgb, rgb_to_hsl,
};
use crate::models::{CameraProfile, CurvePoint, EditSettings};

pub(crate) const CURVE_LUT_LEN: usize = 4096;

/// Standard CIE XYZ (D65) -> Linear sRGB matrix (IEC 61966-2-1).
const XYZ_D65_TO_SRGB: [[f64; 3]; 3] = [
    [3.240_454_2, -1.537_138_5, -0.498_531_4],
    [-0.969_266_0, 1.876_010_8, 0.041_556_0],
    [0.055_643_4, -0.204_025_9, 1.057_225_2],
];

/// Standard Linear sRGB -> CIE XYZ (D65) matrix (IEC 61966-2-1).
const SRGB_TO_XYZ_D65_F64: [[f64; 3]; 3] = [
    [0.412_456_4, 0.357_576_1, 0.180_437_5],
    [0.212_672_9, 0.715_152_2, 0.072_175_0],
    [0.019_333_9, 0.119_192_0, 0.950_304_1],
];

/// Standard Bradford chromatic adaptation cone-response matrix `M_BFD`.
const BRADFORD_M: [[f64; 3]; 3] = [
    [0.8951, 0.2664, -0.1614],
    [-0.7502, 1.7135, 0.0367],
    [0.0389, -0.0685, 1.0296],
];

/// Inverse Bradford cone-response matrix `M_BFD^-1`.
const BRADFORD_M_INV: [[f64; 3]; 3] = [
    [0.986_992_9, -0.147_054_3, 0.159_962_7],
    [0.432_305_3, 0.518_360_3, 0.049_291_2],
    [-0.008_528_7, 0.040_042_8, 0.968_486_7],
];

/// IEC 61966-2-1 sRGB EOTF converting display sRGB to linear light (`>= 0.0`, unclamped above 1.0).
#[inline]
pub fn srgb_to_linear(c: f32) -> f32 {
    let x = if c.is_finite() { c.max(0.0) } else { 0.0 };
    if x <= 0.040_45 {
        x / 12.92
    } else {
        ((x + 0.055) / 1.055).powf(2.4)
    }
}

/// IEC 61966-2-1 sRGB OETF converting linear light to display sRGB `[0.0, 1.0]`.
#[inline]
pub fn linear_to_srgb(c: f32) -> f32 {
    let x = if c.is_finite() { c.max(0.0) } else { 0.0 };
    if x <= 0.003_130_8 {
        (12.92 * x).clamp(0.0, 1.0)
    } else {
        (1.055 * x.powf(1.0 / 2.4) - 0.055).clamp(0.0, 1.0)
    }
}

#[inline]
fn matmul3_f64(a: [[f64; 3]; 3], b: [[f64; 3]; 3]) -> [[f64; 3]; 3] {
    let mut out = [[0.0_f64; 3]; 3];
    for i in 0..3 {
        for j in 0..3 {
            out[i][j] = a[i][0] * b[0][j] + a[i][1] * b[1][j] + a[i][2] * b[2][j];
        }
    }
    out
}

#[inline]
fn matvec3_f64(m: [[f64; 3]; 3], v: [f64; 3]) -> [f64; 3] {
    [
        m[0][0] * v[0] + m[0][1] * v[1] + m[0][2] * v[2],
        m[1][0] * v[0] + m[1][1] * v[1] + m[1][2] * v[2],
        m[2][0] * v[0] + m[2][1] * v[1] + m[2][2] * v[2],
    ]
}

/// Planckian locus chromaticity `(x, y)` from correlated color temperature `t_k` (Kang et al. 2002).
#[inline]
fn planckian_xy(t_k: f64) -> (f64, f64) {
    let t = t_k.clamp(1667.0, 50_000.0);
    let inv_t = 1.0 / t;
    let inv_t2 = inv_t * inv_t;
    let inv_t3 = inv_t2 * inv_t;
    let x = if t <= 4000.0 {
        -0.266_123_9e9 * inv_t3 - 0.234_358_9e6 * inv_t2 + 0.877_695_6e3 * inv_t + 0.179_910
    } else {
        -3.025_846_9e9 * inv_t3 + 2.107_037_9e6 * inv_t2 + 0.222_634_7e3 * inv_t + 0.240_390
    };
    let x2 = x * x;
    let x3 = x2 * x;
    let y = if t <= 2222.0 {
        -1.106_381_4 * x3 - 1.348_110_20 * x2 + 2.185_558_32 * x - 0.202_196_83
    } else if t <= 4000.0 {
        -0.954_947_6 * x3 - 1.374_185_93 * x2 + 2.091_370_15 * x - 0.167_488_67
    } else {
        3.081_758_0 * x3 - 5.873_386_70 * x2 + 3.751_129_97 * x - 0.370_014_83
    };
    (x, y.max(1e-4))
}

// CIE 1960 UCS (u, v) — canonical ANSI/CIE space for perpendicular Duv tint shifts
// (bit-exact parity with TS `xyToUv60` / `uv60ToXy` and WebGL2).
#[inline]
fn xy_to_uv60(x: f64, y: f64) -> (f64, f64) {
    let d = (-2.0 * x + 12.0 * y + 3.0).max(1e-6);
    (4.0 * x / d, 6.0 * y / d)
}

#[inline]
fn uv60_to_xy(u: f64, v: f64) -> (f64, f64) {
    let d = (2.0 * u - 8.0 * v + 4.0).max(1e-6);
    (3.0 * u / d, (2.0 * v / d).max(0.05))
}

#[inline]
fn cct_duv_to_xyz(kelvin: f64, duv: f64) -> [f64; 3] {
    let (x0, y0) = planckian_xy(kelvin);
    if duv.abs() <= 1e-9 {
        return [x0 / y0, 1.0, (1.0 - x0 - y0) / y0];
    }
    let (u0, v0) = xy_to_uv60(x0, y0);
    let t2 = (kelvin * 0.98).max(1667.0);
    let (x1, y1) = planckian_xy(t2);
    let (u1, v1) = xy_to_uv60(x1, y1);
    let mut tu = u1 - u0;
    let mut tv = v1 - v0;
    let len = tu.hypot(tv);
    if len > 1e-12 {
        tu /= len;
        tv /= len;
    }
    // Normal pointing greenward (+v, -u): (-tv, +tu).
    // duv > 0 models a green-cast source illuminant; adapting to D65 shifts output Magenta.
    let (x, y) = uv60_to_xy(u0 - tv * duv, v0 + tu * duv);
    [x / y, 1.0, (1.0 - x - y) / y]
}

/// Builds the Sprint 1 (`process_version >= 2`) Linear Bradford White Balance 3×3 matrix
/// in Linear sRGB space from `(temperature, tint)` in `[-100, +100]`:
/// - Exponential mired shift centered at D65: `mired = 153.7515 * 3^(-temp / 100)`, `K = 1e6 / mired`
///   spanning `2,168 K` (`-100`) to `19,512 K` (`+100`) with zero dead zone!
///   (`temp > 0` warms = increases R / decreases B; `temp < 0` cools = decreases R / increases B)
/// - Perpendicular CIE 1960 UCS `(u, v)` tint offset `duv = (tint / 100) * 0.032`
///   (`tint > 0` = Magenta / reduces G; `tint < 0` = Green / increases G)
/// - Bradford `M_BFD` chromatic adaptation from `(K, duv)` to D65 anchor (`6504K, duv=0`)
/// - Normalized by `1.0 / dot(M_wb * [1, 1, 1], [0.2126, 0.7152, 0.0722])` so neutral
///   luminance is 100% conserved (`0%` drop at `Tint +100`!).
pub fn build_bradford_wb_matrix(temperature: f32, tint: f32) -> [[f32; 3]; 3] {
    let temp = if temperature.is_finite() {
        temperature.clamp(-100.0, 100.0) as f64
    } else {
        0.0
    };
    let tint_v = if tint.is_finite() {
        tint.clamp(-100.0, 100.0) as f64
    } else {
        0.0
    };
    if temp.abs() <= 1e-4 && tint_v.abs() <= 1e-4 {
        return [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]];
    }

    let mired = 153.7515 * 3.0_f64.powf(-temp / 100.0);
    let kelvin = 1_000_000.0 / mired;
    let duv = (tint_v / 100.0) * 0.032;

    let src_xyz = cct_duv_to_xyz(kelvin, duv);
    let dst_xyz = cct_duv_to_xyz(6504.0, 0.0);

    let cone_src = matvec3_f64(BRADFORD_M, src_xyz);
    let cone_dst = matvec3_f64(BRADFORD_M, dst_xyz);
    let diag = [
        [cone_dst[0] / cone_src[0].max(1e-5), 0.0, 0.0],
        [0.0, cone_dst[1] / cone_src[1].max(1e-5), 0.0],
        [0.0, 0.0, cone_dst[2] / cone_src[2].max(1e-5)],
    ];
    let m_adapt = matmul3_f64(BRADFORD_M_INV, matmul3_f64(diag, BRADFORD_M));
    let m_wb_raw = matmul3_f64(
        XYZ_D65_TO_SRGB,
        matmul3_f64(m_adapt, SRGB_TO_XYZ_D65_F64),
    );
    let white = matvec3_f64(m_wb_raw, [1.0, 1.0, 1.0]);
    let lum_w = (0.2126 * white[0] + 0.7152 * white[1] + 0.0722 * white[2]).max(1e-5);
    let inv_lum = 1.0 / lum_w;
    [
        [
            (m_wb_raw[0][0] * inv_lum) as f32,
            (m_wb_raw[0][1] * inv_lum) as f32,
            (m_wb_raw[0][2] * inv_lum) as f32,
        ],
        [
            (m_wb_raw[1][0] * inv_lum) as f32,
            (m_wb_raw[1][1] * inv_lum) as f32,
            (m_wb_raw[1][2] * inv_lum) as f32,
        ],
        [
            (m_wb_raw[2][0] * inv_lum) as f32,
            (m_wb_raw[2][1] * inv_lum) as f32,
            (m_wb_raw[2][2] * inv_lum) as f32,
        ],
    ]
}

/// Precomputed Stage B v2 linear parameters (computed ONCE per frame/image).
#[derive(Clone, Copy, Debug)]
pub(crate) struct StageBV2Precomp {
    pub(crate) wb: [[f32; 3]; 3],
    pub(crate) has_wb: bool,
    pub(crate) exp_gain: f32,
    pub(crate) h_lin: f32,
}

impl StageBV2Precomp {
    pub(crate) fn from_edits(e: &EditSettings) -> Self {
        Self::from_edits_with_linear_headroom(e, false)
    }

    pub(crate) fn from_edits_with_linear_headroom(
        e: &EditSettings,
        input_is_linear: bool,
    ) -> Self {
        let has_wb = e.temperature.abs() > 1e-6 || e.tint.abs() > 1e-6;
        let wb = if has_wb {
            build_bradford_wb_matrix(e.temperature as f32, e.tint as f32)
        } else {
            [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]]
        };
        let wb_r = wb[0][0] + wb[0][1] + wb[0][2];
        let wb_g = wb[1][0] + wb[1][1] + wb[1][2];
        let wb_b = wb[2][0] + wb[2][1] + wb[2][2];
        let wb_max = wb_r.max(wb_g).max(wb_b).max(1.0);
        let exp_gain = if e.exposure.abs() >= 1e-6 {
            2.0_f32.powf(e.exposure as f32)
        } else {
            1.0
        };
        let exp_pos = 2.0_f32.powf(e.exposure.max(0.0) as f32);
        let white_pos = 2.0_f32.powf(((e.whites.max(0.0) as f32) / 100.0) * 1.10);
        let contrast_pos = if e.contrast > 0.0 {
            let p = 1.0 + (e.contrast as f32 / 100.0) * 0.65;
            0.18 * (1.0_f32 / 0.18).powf(p)
        } else {
            1.0
        };
        // Fixed per-frame RAW scene headroom (2.0 = +1 stop) ONLY for unclamped linear RAW inputs
        // so `Highlights -100` smoothly rolls off residual > 1.0 stops with strict monotonicity.
        let raw_scene_headroom = if input_is_linear { 2.0_f32 } else { 1.0_f32 };
        let h_lin = (wb_max * exp_pos * white_pos * contrast_pos * raw_scene_headroom)
            .clamp(1.0, 4.0);
        Self {
            wb,
            has_wb,
            exp_gain,
            h_lin,
        }
    }
}

#[inline]
fn angular_dist_deg(a: f32, b: f32) -> f32 {
    let mut d = (a - b).abs() % 360.0;
    if d > 180.0 {
        d = 360.0 - d;
    }
    d
}

/// Zero-cost monomorphized sample conversion shared across 8-bit (`u8`), 16-bit (`u16`),
/// and normalized linear/sRGB `f32` imaging pipelines.
pub(crate) trait PixelSample: Copy + Default + Send + Sync {
    fn to_unit(self) -> f32;
    fn from_unit(v: f32) -> Self;
}

impl PixelSample for u8 {
    #[inline(always)]
    fn to_unit(self) -> f32 {
        (self as f32) * (1.0 / 255.0)
    }
    #[inline(always)]
    fn from_unit(v: f32) -> Self {
        (v.clamp(0.0, 1.0) * 255.0).round() as u8
    }
}

impl PixelSample for u16 {
    #[inline(always)]
    fn to_unit(self) -> f32 {
        (self as f32) * (1.0 / 65_535.0)
    }
    #[inline(always)]
    fn from_unit(v: f32) -> Self {
        (v.clamp(0.0, 1.0) * 65_535.0).round() as u16
    }
}

impl PixelSample for f32 {
    #[inline(always)]
    fn to_unit(self) -> f32 {
        self
    }
    #[inline(always)]
    fn from_unit(v: f32) -> Self {
        v
    }
}

#[inline]
pub(crate) fn smoothstep(edge0: f32, edge1: f32, x: f32) -> f32 {
    let denom = edge1 - edge0;
    if denom.abs() < 1e-6 {
        return if x >= edge1 { 1.0 } else { 0.0 };
    }
    let t = ((x - edge0) / denom).clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

#[inline]
pub(crate) fn mix(a: f32, b: f32, t: f32) -> f32 {
    a + (b - a) * t
}

/// Evaluates the raw 4-zone Gaussian knot height at `xk` matching TS/WebGL2 `evalRawParametricKnot`.
#[inline]
fn eval_raw_parametric_knot(xk: f32, sh: f32, dk: f32, lt: f32, hi: f32) -> f32 {
    let sin_env = (std::f32::consts::PI * xk).sin().max(0.0);
    let d_sh = (xk - 0.15) / 0.16;
    let d_dk = (xk - 0.38) / 0.18;
    let d_lt = (xk - 0.62) / 0.18;
    let d_hi = (xk - 0.85) / 0.16;
    let delta = 0.25
        * ((sh / 100.0) * (-(d_sh * d_sh)).exp()
            + (dk / 100.0) * (-(d_dk * d_dk)).exp()
            + (lt / 100.0) * (-(d_lt * d_lt)).exp()
            + (hi / 100.0) * (-(d_hi * d_hi)).exp())
        * sin_env;
    (xk + delta).clamp(0.0, 1.0)
}

/// Builds a strictly monotonic 6-knot Fritsch–Carlson spline for the `process_version >= 2`
/// parametric 4-zone tone curve anchored at `(0, 0)` and `(1, 1)` (zero tonal inversion!).
/// Exact 3-way parity with TS `evalParametricCurveMonotonic` and WebGL2 GLSL.
fn build_parametric_curve_spline_v2(e: &EditSettings) -> MonotonicSpline {
    let (sh, dk, lt, hi) = (
        e.curve_shadows as f32,
        e.curve_darks as f32,
        e.curve_lights as f32,
        e.curve_highlights as f32,
    );
    let mut y1 = eval_raw_parametric_knot(0.15, sh, dk, lt, hi);
    let mut y2 = eval_raw_parametric_knot(0.38, sh, dk, lt, hi);
    let mut y3 = eval_raw_parametric_knot(0.62, sh, dk, lt, hi);
    let mut y4 = eval_raw_parametric_knot(0.85, sh, dk, lt, hi);
    for _ in 0..4 {
        if y2 < y1 {
            let m = 0.5 * (y1 + y2);
            y1 = m;
            y2 = m;
        }
        if y3 < y2 {
            let m = 0.5 * (y2 + y3);
            y2 = m;
            y3 = m;
        }
        if y4 < y3 {
            let m = 0.5 * (y3 + y4);
            y3 = m;
            y4 = m;
        }
    }
    MonotonicSpline::from_points(&[
        CurvePoint { x: 0.0, y: 0.0 },
        CurvePoint { x: 0.15, y: y1 },
        CurvePoint { x: 0.38, y: y2 },
        CurvePoint { x: 0.62, y: y3 },
        CurvePoint { x: 0.85, y: y4 },
        CurvePoint { x: 1.0, y: 1.0 },
    ])
}

/// Builds the 4096-entry Stage C parametric tone curve LUT (legacy Gaussian for v1,
/// guaranteed-monotonic Fritsch–Carlson spline for `process_version >= 2`).
pub(crate) fn build_parametric_curve_lut(e: &EditSettings) -> [f32; CURVE_LUT_LEN] {
    let mut lut = [0.0_f32; CURVE_LUT_LEN];
    let denom = (CURVE_LUT_LEN - 1) as f32;
    if e.process_version >= 2 {
        let spline = build_parametric_curve_spline_v2(e);
        for (i, slot) in lut.iter_mut().enumerate() {
            *slot = spline.evaluate(i as f32 / denom);
        }
    } else {
        for (i, slot) in lut.iter_mut().enumerate() {
            *slot = apply_tone_curve_channel(i as f32 / denom, e);
        }
    }
    lut
}

/// Stage C — Parametric 4-zone tone curve anchored at `(0, 0)` and `(1, 1)`.
/// - `process_version == 1`: Legacy Gaussian + `sin(PI * x)` envelope (100% v1 golden parity).
/// - `process_version >= 2`: Strictly monotonic Fritsch–Carlson cubic Hermite spline (zero inversion).
pub fn apply_tone_curve_channel(x: f32, e: &EditSettings) -> f32 {
    if !e.has_curve_edits() {
        return x.clamp(0.0, 1.0);
    }
    let xc = x.clamp(0.0, 1.0);
    if xc <= 0.0 {
        return 0.0;
    }
    if xc >= 1.0 {
        return 1.0;
    }
    if e.process_version >= 2 {
        return build_parametric_curve_spline_v2(e).evaluate(xc);
    }
    let sin_env = (std::f32::consts::PI * xc).sin().max(0.0);
    let w_shadows = (-((xc - 0.15) / 0.16).powi(2)).exp() * sin_env;
    let w_darks = (-((xc - 0.38) / 0.18).powi(2)).exp() * sin_env;
    let w_lights = (-((xc - 0.62) / 0.18).powi(2)).exp() * sin_env;
    let w_highlights = (-((xc - 0.85) / 0.16).powi(2)).exp() * sin_env;
    let delta = 0.25
        * (((e.curve_shadows as f32) / 100.0) * w_shadows
            + ((e.curve_darks as f32) / 100.0) * w_darks
            + ((e.curve_lights as f32) / 100.0) * w_lights
            + ((e.curve_highlights as f32) / 100.0) * w_highlights);
    (xc + delta).clamp(0.0, 1.0)
}

/// Stage E.1 — Dehaze per-pixel transform.
pub fn apply_dehaze(r_in: f32, g_in: f32, b_in: f32, dehaze: f32) -> (f32, f32, f32) {
    if dehaze == 0.0 {
        return (r_in, g_in, b_in);
    }
    let dh = dehaze / 100.0;
    let sub = dh * 0.14 * (1.0 - r_in.min(g_in.min(b_in)));
    let scale = 1.0 + dh * 0.28;
    let offset = dh * 0.04;
    let r = ((r_in - sub) * scale + offset).clamp(0.0, 1.0);
    let g = ((g_in - sub) * scale + offset).clamp(0.0, 1.0);
    let b = ((b_in - sub) * scale + offset).clamp(0.0, 1.0);
    let lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    let sat_mix = 1.0 + dh * 0.22;
    (
        (lum + (r - lum) * sat_mix).clamp(0.0, 1.0),
        (lum + (g - lum) * sat_mix).clamp(0.0, 1.0),
        (lum + (b - lum) * sat_mix).clamp(0.0, 1.0),
    )
}

#[inline]
fn lookup_curve_lut(lut: &[f32; CURVE_LUT_LEN], x: f32) -> f32 {
    let pos = x.clamp(0.0, 1.0) * ((CURVE_LUT_LEN - 1) as f32);
    let idx = pos as usize;
    if idx >= CURVE_LUT_LEN - 1 {
        lut[CURVE_LUT_LEN - 1]
    } else {
        let frac = pos - idx as f32;
        lut[idx] + (lut[idx + 1] - lut[idx]) * frac
    }
}

/// Stage A.5 (Sprint 9) — Camera Color Profile applied immediately before Stage B Basic.
/// `CameraProfile::Standard` is an exact mathematical identity fast-skip.
#[inline]
pub fn apply_camera_profile(
    r_in: f32,
    g_in: f32,
    b_in: f32,
    profile: CameraProfile,
) -> (f32, f32, f32) {
    let (temp, tint, contrast, highlights, shadows, vibrance, saturation): (
        f32,
        f32,
        f32,
        f32,
        f32,
        f32,
        f32,
    ) = match profile {
        CameraProfile::Standard => return (r_in, g_in, b_in),
        CameraProfile::Portrait => (5.0, 3.0, -8.0, -6.0, 8.0, 4.0, -6.0),
        CameraProfile::Landscape => (0.0, 0.0, 12.0, -8.0, 6.0, 18.0, 8.0),
        CameraProfile::Neutral => (0.0, 0.0, -18.0, -10.0, 10.0, -4.0, -12.0),
        CameraProfile::Monochrome => (0.0, 0.0, 18.0, 0.0, 0.0, 0.0, -100.0),
    };

    let (mut r, mut g, mut b) = (r_in, g_in, b_in);

    if temp != 0.0 || tint != 0.0 {
        let t = temp / 100.0;
        let g_shift = tint / 100.0;
        r *= 1.0 + t * 0.25 + g_shift * 0.05;
        g *= 1.0 - g_shift * 0.20;
        b *= 1.0 - t * 0.25 + g_shift * 0.05;
    }
    r = r.clamp(0.0, 1.0);
    g = g.clamp(0.0, 1.0);
    b = b.clamp(0.0, 1.0);

    if contrast != 0.0 {
        let factor = (contrast / 100.0) * 0.5;
        r = ((r - 0.5) * (1.0 + factor) + 0.5).clamp(0.0, 1.0);
        g = ((g - 0.5) * (1.0 + factor) + 0.5).clamp(0.0, 1.0);
        b = ((b - 0.5) * (1.0 + factor) + 0.5).clamp(0.0, 1.0);
    }

    if shadows != 0.0 || highlights != 0.0 {
        let lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        let delta = (shadows / 100.0) * 0.45 * (1.0 - lum).powi(2)
            + (highlights / 100.0) * 0.45 * lum.powi(2);
        r = (r + delta).clamp(0.0, 1.0);
        g = (g + delta).clamp(0.0, 1.0);
        b = (b + delta).clamp(0.0, 1.0);
    }

    if vibrance != 0.0 {
        let sat = r.max(g.max(b)) - r.min(g.min(b));
        let vib_scale = 1.0 + (vibrance / 100.0) * (1.0 - sat);
        let lum2 = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        r = lum2 + (r - lum2) * vib_scale;
        g = lum2 + (g - lum2) * vib_scale;
        b = lum2 + (b - lum2) * vib_scale;
    }

    if saturation != 0.0 {
        let lum3 = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        let sat_scale = 1.0 + (saturation / 100.0);
        r = (lum3 + (r - lum3) * sat_scale).clamp(0.0, 1.0);
        g = (lum3 + (g - lum3) * sat_scale).clamp(0.0, 1.0);
        b = (lum3 + (b - lum3) * sat_scale).clamp(0.0, 1.0);
    } else {
        r = r.clamp(0.0, 1.0);
        g = g.clamp(0.0, 1.0);
        b = b.clamp(0.0, 1.0);
    }

    (r, g, b)
}

/// Adaptive C¹-continuous hyperbolic filmic highlight shoulder (`k = 0.78`, `m = 0.22`).
///
/// - When `headroom <= 1.0001`: exact algebraic identity `f(x) = x` on `[0, 1]` (`1.0 -> 1.0`,
///   zero Before/After pop on untouched photos).
/// - When `headroom > 1.0`: `f(k) = k`, `f'(k) = 1.0`, `f(H) = 1.0`, smoothly compressing
///   extended HDR highlights `[0.78, H]` into `[0.78, 1.0]`.
#[inline]
pub fn apply_adaptive_c1_shoulder(x: f32, headroom: f32) -> f32 {
    const KNEE: f32 = 0.78;
    const M: f32 = 0.22;
    if x <= KNEE || headroom <= 1.0001 {
        return x;
    }
    let w = (headroom - KNEE).max(M);
    let a = 1.0 - M / w;
    let u = x - KNEE;
    KNEE + (M * u) / (M + a * u)
}

#[inline]
fn apply_stage_b_v1(mut r: f32, mut g: f32, mut b: f32, e: &EditSettings) -> (f32, f32, f32) {
    let t = (e.temperature as f32) / 100.0;
    let g_shift = (e.tint as f32) / 100.0;
    r *= 1.0 + t * 0.25 + g_shift * 0.05;
    g *= 1.0 - g_shift * 0.20;
    b *= 1.0 - t * 0.25 + g_shift * 0.05;

    if e.exposure.abs() >= 1e-6 {
        let exp_gain = 2.0_f32.powf((e.exposure as f32) / 2.2);
        r = (r.max(0.0) * exp_gain).clamp(0.0, 1.0);
        g = (g.max(0.0) * exp_gain).clamp(0.0, 1.0);
        b = (b.max(0.0) * exp_gain).clamp(0.0, 1.0);
    } else {
        r = r.clamp(0.0, 1.0);
        g = g.clamp(0.0, 1.0);
        b = b.clamp(0.0, 1.0);
    }

    let factor = ((e.contrast as f32) / 100.0) * 0.5;
    r = ((r - 0.5) * (1.0 + factor) + 0.5).clamp(0.0, 1.0);
    g = ((g - 0.5) * (1.0 + factor) + 0.5).clamp(0.0, 1.0);
    b = ((b - 0.5) * (1.0 + factor) + 0.5).clamp(0.0, 1.0);

    let lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    let delta = ((e.shadows as f32) / 100.0) * 0.45 * (1.0 - lum).powi(2)
        + ((e.highlights as f32) / 100.0) * 0.45 * lum.powi(2)
        + ((e.blacks as f32) / 100.0) * 0.35 * (1.0 - lum * 2.0).clamp(0.0, 1.0).powi(2)
        + ((e.whites as f32) / 100.0) * 0.35 * ((lum - 0.5) * 2.0).clamp(0.0, 1.0).powi(2);
    r = (r + delta).clamp(0.0, 1.0);
    g = (g + delta).clamp(0.0, 1.0);
    b = (b + delta).clamp(0.0, 1.0);
    (r, g, b)
}

/// Sprint 1 (`process_version >= 2`) Stage B in true linear light (accepts unclamped linear
/// sRGB `>= 0.0`, including `> 1.0` 14-bit RAW highlight headroom!) and returns display sRGB `[0, 1]`.
#[inline]
pub(crate) fn apply_stage_b_v2_linear(
    mut r: f32,
    mut g: f32,
    mut b: f32,
    e: &EditSettings,
    pre: &StageBV2Precomp,
) -> (f32, f32, f32) {
    r = r.max(0.0);
    g = g.max(0.0);
    b = b.max(0.0);

    // 1. Linear Bradford White Balance (luminance-conserving 3×3 matrix, unclamped > 1.0)
    if pre.has_wb {
        let m = &pre.wb;
        let nr = (m[0][0] * r + m[0][1] * g + m[0][2] * b).max(0.0);
        let ng = (m[1][0] * r + m[1][1] * g + m[1][2] * b).max(0.0);
        let nb = (m[2][0] * r + m[2][1] * g + m[2][2] * b).max(0.0);
        r = nr;
        g = ng;
        b = nb;
    }

    // 2. Linear Exposure (`rgb * 2^exposure`, unclamped > 1.0)
    if e.exposure.abs() >= 1e-6 {
        r *= pre.exp_gain;
        g *= pre.exp_gain;
        b *= pre.exp_gain;
    }

    // 3a. Strictly Monotonic Log2-Luminance Highlights & Smooth Perceptual-Toe Shadows
    if e.highlights != 0.0 || e.shadows != 0.0 {
        let y = (0.2126 * r + 0.7152 * g + 0.0722 * b).max(1e-6);
        let gain_h = if e.highlights < 0.0 {
            let ev = y.log2();
            let w_h_sdr =
                smoothstep(-2.8, -0.35, ev) * (1.0 - 0.62 * smoothstep(-0.38, 0.08, ev));
            let w_h_hdr = smoothstep(-0.35, 2.20, ev);
            let w_h = w_h_sdr.max(w_h_hdr);
            2.0_f32.powf((e.highlights as f32 / 100.0) * 1.05 * w_h)
        } else if e.highlights > 0.0 {
            let ev = y.log2();
            let w_h = smoothstep(-2.8, 0.0, ev);
            2.0_f32.powf((e.highlights as f32 / 100.0) * 0.90 * w_h)
        } else {
            1.0
        };
        let gain_s = if e.shadows != 0.0 {
            let p_l = linear_to_srgb(y.min(1.0));
            let w_s = (1.0 - smoothstep(0.0, 0.56, p_l)) * smoothstep(0.0, 0.14, p_l);
            2.0_f32.powf((e.shadows as f32 / 100.0) * 1.35 * w_s)
        } else {
            1.0
        };
        let gain = gain_h * gain_s;
        r *= gain;
        g *= gain;
        b *= gain;
    }

    // 3b. Decoupled Whites & Blacks (linear light)
    if e.whites != 0.0 || e.blacks != 0.0 {
        let y2 = (0.2126 * r + 0.7152 * g + 0.0722 * b).max(1e-6);
        let white_mask = smoothstep(0.15, 0.65, y2);
        let gain_w = if e.whites != 0.0 {
            2.0_f32.powf((e.whites as f32 / 100.0) * 1.10 * white_mask)
        } else {
            1.0
        };
        let b_off = if e.blacks != 0.0 {
            let black_mask = (1.0 - (y2 / 0.18).clamp(0.0, 1.0)).powi(2);
            (e.blacks as f32 / 100.0) * 0.045 * black_mask
        } else {
            0.0
        };
        r = (r * gain_w + b_off).max(0.0);
        g = (g * gain_w + b_off).max(0.0);
        b = (b * gain_w + b_off).max(0.0);
    }

    // 4. Luminance-Preserving Filmic Log S-Curve Contrast pivoted at 18% gray (`0.18` linear)
    if e.contrast != 0.0 {
        let y_c = (0.2126 * r + 0.7152 * g + 0.0722 * b).max(1e-6);
        let c_norm = e.contrast as f32 / 100.0;
        let p = if c_norm >= 0.0 {
            1.0 + c_norm * 0.65
        } else {
            1.0 / (1.0 + (-c_norm) * 0.55)
        };
        let y_out = 0.18 * (y_c / 0.18).powf(p);
        let scale = y_out / y_c;
        r *= scale;
        g *= scale;
        b *= scale;
    }

    // 5. Ratio-Preserving Filmic Highlight Rolloff (fixed per-frame H_lin -> strictly monotonic!)
    let peak = r.max(g).max(b);
    if pre.h_lin > 1.0001 && peak > 0.72 {
        const K_LIN: f32 = 0.72;
        const M_LIN: f32 = 0.28;
        let w = (pre.h_lin - K_LIN).max(M_LIN);
        let a = 1.0 - M_LIN / w;
        let u = peak - K_LIN;
        let peak_out = (K_LIN + (M_LIN * u) / (M_LIN + a * u)).min(1.0);
        let ratio = peak_out / peak;
        r *= ratio;
        g *= ratio;
        b *= ratio;
        if peak > 1.0 {
            let d = smoothstep(1.0, 3.5, peak) * 0.55;
            r += (peak_out - r) * d;
            g += (peak_out - g) * d;
            b += (peak_out - b) * d;
        }
    }

    // 6. Exit linear Stage B -> display sRGB `[0, 1]`
    (
        linear_to_srgb(r.max(0.0)),
        linear_to_srgb(g.max(0.0)),
        linear_to_srgb(b.max(0.0)),
    )
}

#[inline]
fn apply_stage_b_v2_srgb(
    r: f32,
    g: f32,
    b: f32,
    e: &EditSettings,
    pre: &StageBV2Precomp,
) -> (f32, f32, f32) {
    apply_stage_b_v2_linear(srgb_to_linear(r), srgb_to_linear(g), srgb_to_linear(b), e, pre)
}

#[inline]
fn apply_vibrance_and_saturation(
    mut r: f32,
    mut g: f32,
    mut b: f32,
    e: &EditSettings,
) -> (f32, f32, f32) {
    if e.vibrance != 0.0 {
        let sat = r.max(g.max(b)) - r.min(g.min(b));
        let vib_norm = (e.vibrance as f32) / 100.0;
        let vib_amt = if e.process_version == 1 {
            vib_norm * (1.0 - sat)
        } else if vib_norm > 0.0 {
            let skin_protect = if sat > 1e-6 {
                let (h_deg, _, _) = rgb_to_hsl(r, g, b);
                let d_skin = angular_dist_deg(h_deg, 24.0);
                1.0 - smoothstep(14.0, 34.0, d_skin)
            } else {
                0.0
            };
            vib_norm * (1.0 - sat) * (1.0 - 0.72 * skin_protect)
        } else {
            vib_norm * (1.0 - sat * 0.5)
        };
        let vib_scale = 1.0 + vib_amt;
        let lum2 = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        r = lum2 + (r - lum2) * vib_scale;
        g = lum2 + (g - lum2) * vib_scale;
        b = lum2 + (b - lum2) * vib_scale;
        if e.process_version >= 2 {
            r = r.clamp(0.0, 1.0);
            g = g.clamp(0.0, 1.0);
            b = b.clamp(0.0, 1.0);
        }
    }

    if e.saturation != 0.0 {
        let lum3 = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        let sat_scale = 1.0 + ((e.saturation as f32) / 100.0);
        r = (lum3 + (r - lum3) * sat_scale).clamp(0.0, 1.0);
        g = (lum3 + (g - lum3) * sat_scale).clamp(0.0, 1.0);
        b = (lum3 + (b - lum3) * sat_scale).clamp(0.0, 1.0);
    } else {
        r = r.clamp(0.0, 1.0);
        g = g.clamp(0.0, 1.0);
        b = b.clamp(0.0, 1.0);
    }
    (r, g, b)
}

/// Stage D.5 (`process_version >= 2`) — Smooth C¹ raised-cosine 8-Channel B&W Luminance Mixer
/// matching TS `applyBwMixToRgb(..., 2)` and WebGL2 GLSL.
#[inline]
pub fn apply_bw_mix_v2(
    r: f32,
    g: f32,
    b: f32,
    bw: &crate::models::BwMixAdjustments,
) -> (f32, f32, f32) {
    let (cr, cg, cb) = (r.clamp(0.0, 1.0), g.clamp(0.0, 1.0), b.clamp(0.0, 1.0));
    let y = 0.2126 * cr + 0.7152 * cg + 0.0722 * cb;
    let max_c = cr.max(cg).max(cb);
    let min_c = cr.min(cg).min(cb);
    let delta = max_c - min_c;
    let sat = if max_c > 1e-5 { delta / max_c } else { 0.0 };
    if sat <= 1e-5 {
        let out = y.clamp(0.0, 1.0);
        return (out, out, out);
    }
    let mut hue = if max_c == cr {
        60.0 * ((cg - cb) / delta + if cg < cb { 6.0 } else { 0.0 })
    } else if max_c == cg {
        60.0 * ((cb - cr) / delta + 2.0)
    } else {
        60.0 * ((cr - cg) / delta + 4.0)
    };
    hue = hue.rem_euclid(360.0);

    let (w0, w1, t) = if hue < 30.0 {
        (bw.red as f32, bw.orange as f32, hue / 30.0)
    } else if hue < 60.0 {
        (bw.orange as f32, bw.yellow as f32, (hue - 30.0) / 30.0)
    } else if hue < 120.0 {
        (bw.yellow as f32, bw.green as f32, (hue - 60.0) / 60.0)
    } else if hue < 180.0 {
        (bw.green as f32, bw.aqua as f32, (hue - 120.0) / 60.0)
    } else if hue < 240.0 {
        (bw.aqua as f32, bw.blue as f32, (hue - 180.0) / 60.0)
    } else if hue < 275.0 {
        (bw.blue as f32, bw.purple as f32, (hue - 240.0) / 35.0)
    } else if hue < 315.0 {
        (bw.purple as f32, bw.magenta as f32, (hue - 275.0) / 40.0)
    } else {
        (bw.magenta as f32, bw.red as f32, (hue - 315.0) / 45.0)
    };
    let weight1 = 0.5 * (1.0 - (std::f32::consts::PI * t).cos());
    let sat_gate = smoothstep(0.0, 0.10, sat);
    let mix_norm = (w0 + (w1 - w0) * weight1) / 100.0;
    let delta_l = mix_norm * 0.45 * sat.clamp(0.0, 1.0).powf(0.75) * sat_gate;
    let bw_y = (y + delta_l).clamp(0.0, 1.0);
    (bw_y, bw_y, bw_y)
}

#[inline]
fn apply_post_stage_b_srgb(
    mut r: f32,
    mut g: f32,
    mut b: f32,
    e: &EditSettings,
    curve_lut: Option<&[f32; CURVE_LUT_LEN]>,
    cal: Option<&CalibrationPrecomp>,
    point_lut: Option<&PointCurveLuts>,
) -> (f32, f32, f32) {
    if let Some(cal_precomp) = cal {
        if cal_precomp.active {
            (r, g, b) = cal_precomp.apply(r, g, b);
        }
    } else if e.has_calibration_edits() {
        (r, g, b) = apply_camera_calibration(r, g, b, e);
    }

    if let Some(lut) = curve_lut {
        r = lookup_curve_lut(lut, r);
        g = lookup_curve_lut(lut, g);
        b = lookup_curve_lut(lut, b);
    } else if e.has_curve_edits() {
        r = apply_tone_curve_channel(r, e);
        g = apply_tone_curve_channel(g, e);
        b = apply_tone_curve_channel(b, e);
    }

    if let Some(plut) = point_lut {
        (r, g, b) = plut.apply(r, g, b);
    } else if e.has_point_curve_edits() {
        (r, g, b) = build_point_curve_luts(e).apply(r, g, b);
    }

    if e.has_hsl_edits() {
        (r, g, b) = if e.process_version >= 2 {
            apply_hsl_adjustments_v2(r, g, b, &e.hsl)
        } else {
            apply_hsl_adjustments(r, g, b, &e.hsl)
        };
    }
    if e.bw_enabled {
        (r, g, b) = if e.process_version >= 2 {
            apply_bw_mix_v2(r, g, b, &e.bw_mix)
        } else {
            apply_bw_mix(r, g, b, &e.bw_mix)
        };
    }
    if e.dehaze != 0.0 && e.process_version <= 1 {
        (r, g, b) = apply_dehaze(r, g, b, e.dehaze as f32);
    }
    (r.clamp(0.0, 1.0), g.clamp(0.0, 1.0), b.clamp(0.0, 1.0))
}

#[inline]
fn has_stage_b_tone_edits(e: &EditSettings) -> bool {
    e.temperature != 0.0
        || e.tint != 0.0
        || e.exposure != 0.0
        || e.contrast != 0.0
        || e.highlights != 0.0
        || e.shadows != 0.0
        || e.whites != 0.0
        || e.blacks != 0.0
}

/// Applies per-pixel color stages on display sRGB input `[0, 1]` using clamped edits
/// (Camera Profile -> B Basic -> Calibration -> C.1 Parametric Curve -> C.2 Point Curve ->
/// D HSL -> D.5 B&W Mix -> E.1 Legacy Dehaze).
/// Dispatches Stage B on `e.process_version`:
/// - `process_version == 1`: Sprint 1–10 legacy Stage B (100% v1 golden-vector parity).
/// - `process_version >= 2`: True Linear-Light Bradford WB, Exposure, Highlights/Shadows,
///   Whites/Blacks, Log S-Curve Contrast, Hue-Preserving Filmic Highlight Rolloff,
///   Skin-Protected Vibrance, Monotonic Parametric Curve & Smooth C¹ HSL.
#[allow(clippy::too_many_arguments)]
pub(crate) fn apply_color_stages_clamped(
    r_in: f32,
    g_in: f32,
    b_in: f32,
    e: &EditSettings,
    stage_b_v2: Option<&StageBV2Precomp>,
    curve_lut: Option<&[f32; CURVE_LUT_LEN]>,
    cal: Option<&CalibrationPrecomp>,
    point_lut: Option<&PointCurveLuts>,
) -> (f32, f32, f32) {
    let (mut r, mut g, mut b) = if e.has_camera_profile_edit() {
        apply_camera_profile(r_in, g_in, b_in, e.camera_profile)
    } else {
        (r_in, g_in, b_in)
    };

    if e.has_basic_edits() {
        if e.process_version == 1 {
            (r, g, b) = apply_stage_b_v1(r, g, b, e);
        } else if has_stage_b_tone_edits(e) {
            let owned_pre;
            let pre = match stage_b_v2 {
                Some(p) => p,
                None => {
                    owned_pre = StageBV2Precomp::from_edits(e);
                    &owned_pre
                }
            };
            (r, g, b) = apply_stage_b_v2_srgb(r, g, b, e, pre);
        }
        (r, g, b) = apply_vibrance_and_saturation(r, g, b, e);
    } else {
        r = r.clamp(0.0, 1.0);
        g = g.clamp(0.0, 1.0);
        b = b.clamp(0.0, 1.0);
    }

    apply_post_stage_b_srgb(r, g, b, e, curve_lut, cal, point_lut)
}

/// Stage B linear-light entry + sRGB OETF ONLY (preserving `> 1.0` 14-bit RAW headroom
/// prior to sRGB-defined optical vignette, defringe, spots, and camera profiles).
#[inline]
pub(crate) fn apply_linear_stage_b_to_srgb(
    r_lin_in: f32,
    g_lin_in: f32,
    b_lin_in: f32,
    e: &EditSettings,
    stage_b_v2: Option<&StageBV2Precomp>,
) -> (f32, f32, f32) {
    if e.process_version >= 2 && has_stage_b_tone_edits(e) {
        let owned_pre;
        let pre = match stage_b_v2 {
            Some(p) => p,
            None => {
                owned_pre = StageBV2Precomp::from_edits_with_linear_headroom(e, true);
                &owned_pre
            }
        };
        apply_stage_b_v2_linear(r_lin_in, g_lin_in, b_lin_in, e, pre)
    } else {
        (
            linear_to_srgb(r_lin_in.clamp(0.0, 1.0)),
            linear_to_srgb(g_lin_in.clamp(0.0, 1.0)),
            linear_to_srgb(b_lin_in.clamp(0.0, 1.0)),
        )
    }
}

/// Post-OETF sRGB color stages for unclamped linear RAW inputs (Camera Profile -> Vibrance/Sat ->
/// Calibration -> Parametric & Point Curves -> HSL -> B&W Mix -> Legacy Dehaze).
#[allow(clippy::too_many_arguments)]
#[inline]
pub(crate) fn apply_post_linear_srgb_stages(
    mut r: f32,
    mut g: f32,
    mut b: f32,
    e: &EditSettings,
    curve_lut: Option<&[f32; CURVE_LUT_LEN]>,
    cal: Option<&CalibrationPrecomp>,
    point_lut: Option<&PointCurveLuts>,
) -> (f32, f32, f32) {
    if e.has_camera_profile_edit() {
        (r, g, b) = apply_camera_profile(r, g, b, e.camera_profile);
    }
    if e.vibrance != 0.0 || e.saturation != 0.0 {
        (r, g, b) = apply_vibrance_and_saturation(r, g, b, e);
    }
    apply_post_stage_b_srgb(r, g, b, e, curve_lut, cal, point_lut)
}

/// Applies per-pixel color stages directly on **unclamped linear sRGB `f32`** input (preserving
/// genuine `> 1.0` 14-bit RAW sensor highlight headroom straight into Linear Stage B before OETF,
/// even when a non-Standard Camera Profile is active!).
#[allow(clippy::too_many_arguments)]
pub(crate) fn apply_color_stages_linear_clamped(
    r_lin_in: f32,
    g_lin_in: f32,
    b_lin_in: f32,
    e: &EditSettings,
    stage_b_v2: Option<&StageBV2Precomp>,
    curve_lut: Option<&[f32; CURVE_LUT_LEN]>,
    cal: Option<&CalibrationPrecomp>,
    point_lut: Option<&PointCurveLuts>,
) -> (f32, f32, f32) {
    // Legacy v1 converts to sRGB first to preserve 100% legacy v1 behavior.
    if e.process_version == 1 {
        let (sr, sg, sb) = (
            linear_to_srgb(r_lin_in.clamp(0.0, 1.0)),
            linear_to_srgb(g_lin_in.clamp(0.0, 1.0)),
            linear_to_srgb(b_lin_in.clamp(0.0, 1.0)),
        );
        return apply_color_stages_clamped(sr, sg, sb, e, stage_b_v2, curve_lut, cal, point_lut);
    }

    // Run Linear Stage B FIRST on unclamped > 1.0 linear RGB before sRGB Camera Profile look!
    let (r, g, b) = apply_linear_stage_b_to_srgb(r_lin_in, g_lin_in, b_lin_in, e, stage_b_v2);
    apply_post_linear_srgb_stages(r, g, b, e, curve_lut, cal, point_lut)
}

/// Exact non-destructive per-pixel pipeline (Basic -> Calibration -> Parametric/Point Curve -> HSL -> Dehaze).
pub fn apply_edits_to_rgb(
    r_in: f32,
    g_in: f32,
    b_in: f32,
    edits: &EditSettings,
) -> (f32, f32, f32) {
    let clamped = edits.clamped();
    let (r, g, b) = apply_color_stages_clamped(r_in, g_in, b_in, &clamped, None, None, None, None);
    if clamped.process_version >= 2 && clamped.dehaze != 0.0 {
        let j_dark = r.min(g).min(b);
        return crate::imaging::dehaze_dcp::apply_dcp_dehaze_px(
            r,
            g,
            b,
            j_dark,
            clamped.dehaze as f32,
        );
    }
    (r, g, b)
}
