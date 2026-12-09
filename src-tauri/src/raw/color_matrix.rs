use std::sync::OnceLock;

/// Length of the precomputed linear-to-sRGB 8-bit display LUT (12-bit precision).
pub const SRGB_LUT_LEN: usize = 4096;
static SRGB_LUT: OnceLock<[u8; SRGB_LUT_LEN]> = OnceLock::new();

/// Sqrt-indexed 16-bit linear-to-sRGB LUT (2048 intervals, 8.2 KB L1d-resident, max error <= 1/65535).
pub const SRGB16_LUT_LEN: usize = 2048;
static SRGB16_LUT: OnceLock<[f32; SRGB16_LUT_LEN + 1]> = OnceLock::new();

/// Identity 3×3 color matrix fallback.
pub const IDENTITY_3X3: [[f32; 3]; 3] = [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]];

/// Canonical Canon EOS R50 DNG `ColorMatrix2` (`XYZ_D50 -> Camera RGB`, calibrated for D65).
pub const CANON_EOS_R50_COLOR_MATRIX_2: [[f32; 3]; 3] = [
    [0.9429, -0.3554, -0.0685],
    [-0.4596, 1.2499, 0.2323],
    [-0.0882, 0.1932, 0.6295],
];

/// Double-precision Canon EOS R50 DNG `ColorMatrix2` (`XYZ_D50 -> Camera RGB`) for McCamy CCT (`ARCH-049`).
pub const CANON_EOS_R50_COLOR_MATRIX_2_F64: [[f64; 3]; 3] = [
    [0.9429, -0.3554, -0.0685],
    [-0.4596, 1.2499, 0.2323],
    [-0.0882, 0.1932, 0.6295],
];

/// Standard Bradford chromatic adaptation matrix (`CIE XYZ D50 -> CIE XYZ D65`).
pub const BRADFORD_D50_TO_D65: [[f32; 3]; 3] = [
    [0.955_576_6, -0.023_039_3, 0.063_163_6],
    [-0.028_289_5, 1.009_941_6, 0.021_007_7],
    [0.012_298_2, -0.020_483, 1.329_909_8],
];

/// Standard IEC 61966-2-1 `CIE XYZ (D65) -> Linear sRGB` primary transformation matrix.
pub const XYZ_D65_TO_LINEAR_SRGB: [[f32; 3]; 3] = [
    [3.240_454_2, -1.537_138_5, -0.498_531_4],
    [-0.969_266, 1.876_010_8, 0.041_556],
    [0.055_643_4, -0.204_025_9, 1.057_225_2],
];

/// IEC 61966-2-1 sRGB transfer curve converting linear `[0.0, 1.0]` to display sRGB `[0.0, 1.0]`.
#[inline]
pub fn linear_to_srgb(c: f32) -> f32 {
    let clamped = if c.is_finite() {
        c.clamp(0.0, 1.0)
    } else {
        0.0
    };
    if clamped <= 0.003_130_8 {
        12.92 * clamped
    } else {
        (1.055 * clamped.powf(1.0 / 2.4) - 0.055).clamp(0.0, 1.0)
    }
}

/// Returns the cached 4096-entry linear-to-sRGB `u8` lookup table.
pub fn srgb_lut() -> &'static [u8; SRGB_LUT_LEN] {
    SRGB_LUT.get_or_init(|| {
        let mut lut = [0u8; SRGB_LUT_LEN];
        let denom = (SRGB_LUT_LEN - 1) as f32;
        for (i, slot) in lut.iter_mut().enumerate() {
            *slot = (linear_to_srgb(i as f32 / denom) * 255.0).round() as u8;
        }
        lut
    })
}

/// Converts a linear `[0.0, 1.0]` channel to 8-bit sRGB via the 4096-entry LUT.
#[inline]
pub fn linear_to_srgb_u8(lut: &[u8; SRGB_LUT_LEN], c: f32) -> u8 {
    if !c.is_finite() || c <= 0.0 {
        return 0;
    }
    let idx = (c.min(1.0) * ((SRGB_LUT_LEN - 1) as f32)).round() as usize;
    lut[idx.min(SRGB_LUT_LEN - 1)]
}

/// Returns the cached sqrt-indexed 16-bit linear-to-sRGB lookup table (`[0.0, 65535.0]`).
pub fn srgb16_lut() -> &'static [f32; SRGB16_LUT_LEN + 1] {
    SRGB16_LUT.get_or_init(|| {
        let mut lut = [0.0_f32; SRGB16_LUT_LEN + 1];
        let inv = 1.0 / SRGB16_LUT_LEN as f32;
        for (i, slot) in lut.iter_mut().enumerate() {
            let t = i as f32 * inv;
            *slot = linear_to_srgb(t * t) * 65_535.0;
        }
        lut
    })
}

/// Fast 16-bit linear-to-sRGB conversion via sqrt-indexed linear interpolation (no `powf`, <= 1 LSB error).
#[inline]
pub fn linear_to_srgb_u16(lut: &[f32; SRGB16_LUT_LEN + 1], c: f32) -> u16 {
    if !c.is_finite() || c <= 0.0 {
        return 0;
    }
    if c >= 1.0 {
        return 65_535;
    }
    if c <= 0.003_130_8 {
        return (12.92 * c * 65_535.0 + 0.5) as u16;
    }
    let pos = c.sqrt() * SRGB16_LUT_LEN as f32;
    let idx = (pos as usize).min(SRGB16_LUT_LEN - 1);
    let frac = pos - idx as f32;
    let val = lut[idx] + frac * (lut[idx + 1] - lut[idx]);
    (val + 0.5) as u16
}

/// Multiplies two 3×3 matrices (`A * B`).
#[inline]
pub fn matmul_3x3(a: [[f32; 3]; 3], b: [[f32; 3]; 3]) -> [[f32; 3]; 3] {
    let mut out = [[0.0_f32; 3]; 3];
    for i in 0..3 {
        for j in 0..3 {
            out[i][j] = a[i][0] * b[0][j] + a[i][1] * b[1][j] + a[i][2] * b[2][j];
        }
    }
    out
}

/// Exact cofactor inversion of a 3×3 matrix. Returns `None` if singular or non-finite.
pub fn invert_3x3(m: [[f32; 3]; 3]) -> Option<[[f32; 3]; 3]> {
    let c00 = m[1][1] * m[2][2] - m[1][2] * m[2][1];
    let c01 = -(m[1][0] * m[2][2] - m[1][2] * m[2][0]);
    let c02 = m[1][0] * m[2][1] - m[1][1] * m[2][0];
    let c10 = -(m[0][1] * m[2][2] - m[0][2] * m[2][1]);
    let c11 = m[0][0] * m[2][2] - m[0][2] * m[2][0];
    let c12 = -(m[0][0] * m[2][1] - m[0][1] * m[2][0]);
    let c20 = m[0][1] * m[1][2] - m[0][2] * m[1][1];
    let c21 = -(m[0][0] * m[1][2] - m[0][2] * m[1][0]);
    let c22 = m[0][0] * m[1][1] - m[0][1] * m[1][0];

    let det = m[0][0] * c00 + m[0][1] * c01 + m[0][2] * c02;
    if !det.is_finite() || det.abs() < 1e-6 {
        return None;
    }
    let inv_det = 1.0 / det;
    let out = [
        [c00 * inv_det, c10 * inv_det, c20 * inv_det],
        [c01 * inv_det, c11 * inv_det, c21 * inv_det],
        [c02 * inv_det, c12 * inv_det, c22 * inv_det],
    ];
    if out.iter().flatten().all(|v| v.is_finite()) {
        Some(out)
    } else {
        None
    }
}

/// Row-normalizes a 3×3 matrix so neutral white `(1.0, 1.0, 1.0)` maps strictly to `(1.0, 1.0, 1.0)`.
pub fn row_normalize_3x3(m: [[f32; 3]; 3]) -> Option<[[f32; 3]; 3]> {
    let mut out = m;
    for row in &mut out {
        let sum = row[0] + row[1] + row[2];
        if !sum.is_finite() || sum.abs() < 1e-6 {
            return None;
        }
        row[0] /= sum;
        row[1] /= sum;
        row[2] /= sum;
    }
    if out.iter().flatten().all(|v| v.is_finite()) {
        Some(out)
    } else {
        None
    }
}

/// Applies a 3×3 color matrix to an RGB triplet, clamping output to `[0.0, 1.0]`.
#[inline]
pub fn apply_matrix_3x3(m: &[[f32; 3]; 3], rgb: [f32; 3]) -> [f32; 3] {
    [
        (m[0][0] * rgb[0] + m[0][1] * rgb[1] + m[0][2] * rgb[2]).clamp(0.0, 1.0),
        (m[1][0] * rgb[0] + m[1][1] * rgb[1] + m[1][2] * rgb[2]).clamp(0.0, 1.0),
        (m[2][0] * rgb[0] + m[2][1] * rgb[1] + m[2][2] * rgb[2]).clamp(0.0, 1.0),
    ]
}

/// Applies a 3×3 color matrix to an RGB triplet without upper clamping (for extended HDR linear pipelines).
#[inline]
pub fn apply_matrix_3x3_unclamped(m: &[[f32; 3]; 3], rgb: [f32; 3]) -> [f32; 3] {
    [
        (m[0][0] * rgb[0] + m[0][1] * rgb[1] + m[0][2] * rgb[2]).max(0.0),
        (m[1][0] * rgb[0] + m[1][1] * rgb[1] + m[1][2] * rgb[2]).max(0.0),
        (m[2][0] * rgb[0] + m[2][1] * rgb[1] + m[2][2] * rgb[2]).max(0.0),
    ]
}

/// Returns `true` if a camera model string identifies a Canon EOS R50 body (case-insensitive).
pub fn is_canon_eos_r50_model(model: &str) -> bool {
    model.to_ascii_lowercase().contains("eos r50")
}

/// Computes a row-normalized `Camera RGB -> Linear sRGB` 3×3 matrix from an `XYZ -> Cam`
/// matrix using exact matrix inversion, optional Bradford `D50 -> D65` chromatic adaptation
/// (applied ONLY when `!illuminant_is_d65`, never double-adapting an already-D65 matrix!),
/// and IEC 61966-2-1 `XYZ_D65 -> Linear sRGB`.
///
/// Guarantees neutral camera white `(1.0, 1.0, 1.0)` maps to `(1.0, 1.0, 1.0)` within `<= 1e-4`.
/// Falls back to `IDENTITY_3X3` if the matrix is singular or non-finite.
pub fn compute_cam_to_srgb_from_xyz_to_cam_with_illuminant(
    xyz_to_cam: [[f32; 3]; 3],
    illuminant_is_d65: bool,
) -> [[f32; 3]; 3] {
    let Some(cam_to_xyz) = invert_3x3(xyz_to_cam) else {
        return IDENTITY_3X3;
    };
    let cam_to_xyz_d65 = if illuminant_is_d65 {
        cam_to_xyz
    } else {
        matmul_3x3(BRADFORD_D50_TO_D65, cam_to_xyz)
    };
    let cam_to_srgb_raw = matmul_3x3(XYZ_D65_TO_LINEAR_SRGB, cam_to_xyz_d65);
    row_normalize_3x3(cam_to_srgb_raw).unwrap_or(IDENTITY_3X3)
}

/// Computes a row-normalized `Camera RGB -> Linear sRGB` 3×3 matrix from a DNG `XYZ_D50 -> Cam`
/// matrix using exact matrix inversion, Bradford `D50 -> D65` chromatic adaptation, and IEC
/// 61966-2-1 `XYZ_D65 -> Linear sRGB`.
///
/// Guarantees neutral camera white `(1.0, 1.0, 1.0)` maps to `(1.0, 1.0, 1.0)` within `<= 1e-4`.
/// Falls back to `IDENTITY_3X3` if the matrix is singular or non-finite.
pub fn compute_cam_to_srgb_from_xyz_to_cam(xyz_to_cam_d50: [[f32; 3]; 3]) -> [[f32; 3]; 3] {
    compute_cam_to_srgb_from_xyz_to_cam_with_illuminant(xyz_to_cam_d50, false)
}

/// Computes a row-normalized `Camera RGB -> Linear sRGB` 3×3 matrix from an already-D65
/// `XYZ_D65 -> Cam` matrix WITHOUT applying Bradford `D50 -> D65` double-adaptation.
pub fn compute_cam_to_srgb_from_xyz_d65_to_cam(xyz_to_cam_d65: [[f32; 3]; 3]) -> [[f32; 3]; 3] {
    compute_cam_to_srgb_from_xyz_to_cam_with_illuminant(xyz_to_cam_d65, true)
}

/// Computes the canonical row-normalized `Camera RGB -> Linear sRGB` matrix for Canon EOS R50.
pub fn compute_canon_eos_r50_cam_to_srgb() -> [[f32; 3]; 3] {
    compute_cam_to_srgb_from_xyz_to_cam(CANON_EOS_R50_COLOR_MATRIX_2)
}

/// Exact cofactor inversion of a double-precision 3×3 matrix. Returns `None` if singular or non-finite.
pub fn invert_3x3_f64(m: [[f64; 3]; 3]) -> Option<[[f64; 3]; 3]> {
    let c00 = m[1][1] * m[2][2] - m[1][2] * m[2][1];
    let c01 = -(m[1][0] * m[2][2] - m[1][2] * m[2][0]);
    let c02 = m[1][0] * m[2][1] - m[1][1] * m[2][0];
    let c10 = -(m[0][1] * m[2][2] - m[0][2] * m[2][1]);
    let c11 = m[0][0] * m[2][2] - m[0][2] * m[2][0];
    let c12 = -(m[0][0] * m[2][1] - m[0][1] * m[2][0]);
    let c20 = m[0][1] * m[1][2] - m[0][2] * m[1][1];
    let c21 = -(m[0][0] * m[1][2] - m[0][2] * m[1][0]);
    let c22 = m[0][0] * m[1][1] - m[0][1] * m[1][0];

    let det = m[0][0] * c00 + m[0][1] * c01 + m[0][2] * c02;
    if !det.is_finite() || det.abs() < 1e-12 {
        return None;
    }
    let inv_det = 1.0 / det;
    let out = [
        [c00 * inv_det, c10 * inv_det, c20 * inv_det],
        [c01 * inv_det, c11 * inv_det, c21 * inv_det],
        [c02 * inv_det, c12 * inv_det, c22 * inv_det],
    ];
    if out.iter().flatten().all(|v| v.is_finite()) {
        Some(out)
    } else {
        None
    }
}

/// Deepening Sprint D11 (`ARCH-049`): Computes true camera As-Shot correlated color temperature
/// (Kelvin, clamped to `[2000, 12000]`) from camera white-balance multipliers `[wb_r, wb_g, wb_b]`
/// and a `XYZ_D50 -> Camera RGB` color matrix (such as DNG `ColorMatrix2`) via McCamy's CCT equation.
pub fn compute_as_shot_kelvin(
    wb_coeffs: [f32; 3],
    color_matrix_xyz_to_cam: [[f64; 3]; 3],
) -> Option<u32> {
    let [wb_r, wb_g, wb_b] = wb_coeffs;
    if !wb_r.is_finite()
        || !wb_g.is_finite()
        || !wb_b.is_finite()
        || wb_r <= 0.0
        || wb_g <= 0.0
        || wb_b <= 0.0
    {
        return None;
    }

    let cam_illum = [
        wb_g as f64 / wb_r as f64,
        1.0_f64,
        wb_g as f64 / wb_b as f64,
    ];
    let cam_to_xyz = invert_3x3_f64(color_matrix_xyz_to_cam)?;
    let big_x = cam_to_xyz[0][0] * cam_illum[0]
        + cam_to_xyz[0][1] * cam_illum[1]
        + cam_to_xyz[0][2] * cam_illum[2];
    let big_y = cam_to_xyz[1][0] * cam_illum[0]
        + cam_to_xyz[1][1] * cam_illum[1]
        + cam_to_xyz[1][2] * cam_illum[2];
    let big_z = cam_to_xyz[2][0] * cam_illum[0]
        + cam_to_xyz[2][1] * cam_illum[1]
        + cam_to_xyz[2][2] * cam_illum[2];

    let xyz_sum = big_x + big_y + big_z;
    if !xyz_sum.is_finite() || xyz_sum <= 1e-6 {
        return None;
    }

    let x = big_x / xyz_sum;
    let y = big_y / xyz_sum;
    let denom = 0.1858 - y;
    if !denom.is_finite() || denom.abs() < 1e-6 {
        return None;
    }

    let n = (x - 0.3320) / denom;
    let cct = 449.0 * n.powi(3) + 3525.0 * n.powi(2) + 6823.3 * n + 5520.33;
    if !cct.is_finite() {
        return None;
    }
    Some(cct.clamp(2000.0, 12000.0).round() as u32)
}
