//! True 3D LUT Engine (`ARCH-066`): Adobe `.cube` (`17³`/`33³`) parser & serializer,
//! 4 canonical deterministic `17³` filmic lattice generators, and exact 8-corner trilinear sampler.

use std::sync::OnceLock;

use crate::models::Lut3dSettings;

pub const BUILTIN_LUT_IDS: [&str; 4] = [
    "lut-kodak-2383",
    "lut-fuji-eterna",
    "lut-cine-teal-orange",
    "lut-silver-oxide",
];

#[derive(Debug, Clone, PartialEq)]
pub struct Lut3dCube {
    pub title: String,
    pub size: usize,
    pub domain_min: [f32; 3],
    pub domain_max: [f32; 3],
    /// Flat RGB floats (`size³ * 3`), Red-fastest: `(r + size * (g + size * b)) * 3`.
    pub data: Vec<f32>,
}

pub enum ResolvedLut3d {
    Borrowed(&'static Lut3dCube),
    Owned(Lut3dCube),
}

impl ResolvedLut3d {
    #[inline]
    pub fn as_cube(&self) -> &Lut3dCube {
        match self {
            ResolvedLut3d::Borrowed(c) => c,
            ResolvedLut3d::Owned(c) => c,
        }
    }
}

fn parse_triple<'a>(mut it: impl Iterator<Item = &'a str>, lbl: &str) -> Result<[f32; 3], String> {
    let mut out = [0.0_f32; 3];
    for slot in &mut out {
        let raw = it
            .next()
            .ok_or_else(|| format!("Expected 3 values in {lbl}"))?;
        let v: f32 = raw.parse().map_err(|_| format!("Invalid float '{raw}'"))?;
        if !v.is_finite() {
            return Err(format!("Non-finite float '{raw}'"));
        }
        *slot = v;
    }
    Ok(out)
}

/// Parses an Adobe `.cube` 3D LUT (`LUT_3D_SIZE` 17 or 33) with `TITLE`,
/// `DOMAIN_MIN`/`DOMAIN_MAX`, and `#` comments.
pub fn parse_cube_lut(input: &str) -> Result<Lut3dCube, String> {
    let mut title = String::from("Custom 3D LUT");
    let mut size: Option<usize> = None;
    let (mut domain_min, mut domain_max) = ([0.0_f32; 3], [1.0_f32; 3]);
    let mut data: Vec<f32> = Vec::new();

    for raw in input.lines() {
        let line = raw.split('#').next().unwrap_or("").trim();
        let mut tok = line.split_whitespace();
        let Some(head) = tok.next() else { continue };
        match head {
            "TITLE" => {
                let s = line[5..].trim().trim_matches('"').trim();
                if !s.is_empty() {
                    title = s.to_string();
                }
            }
            "LUT_1D_SIZE" => return Err("1D .cube LUTs unsupported; expected 3D LUT".into()),
            "LUT_3D_SIZE" => {
                let n: usize = tok
                    .next()
                    .and_then(|s| s.parse().ok())
                    .ok_or("Invalid LUT_3D_SIZE")?;
                if n != 17 && n != 33 {
                    return Err(format!("Unsupported LUT_3D_SIZE {n}: expected 17 or 33"));
                }
                size = Some(n);
                data.reserve(n * n * n * 3);
            }
            "DOMAIN_MIN" => domain_min = parse_triple(tok, "DOMAIN_MIN")?,
            "DOMAIN_MAX" => domain_max = parse_triple(tok, "DOMAIN_MAX")?,
            _ => {
                let rgb = parse_triple(std::iter::once(head).chain(tok.by_ref()), "LUT entry")?;
                if tok.next().is_some() {
                    return Err(format!("Unexpected tokens in .cube line: '{line}'"));
                }
                data.extend(rgb.map(|c| c.clamp(0.0, 1.0)));
            }
        }
    }

    let n = size.ok_or("Missing LUT_3D_SIZE directive in .cube file")?;
    if data.len() != n * n * n * 3 {
        return Err(format!(
            "Expected {} .cube triplets, got {}",
            n * n * n,
            data.len() / 3
        ));
    }
    Ok(Lut3dCube {
        title,
        size: n,
        domain_min,
        domain_max,
        data,
    })
}

/// Serializes a `Lut3dCube` (`size` 17 or 33) into a standards-compliant Adobe `.cube` string.
pub fn serialize_cube_lut(lut: &Lut3dCube) -> Result<String, String> {
    if lut.size != 17 && lut.size != 33 {
        return Err(format!("Unsupported LUT_3D_SIZE {}", lut.size));
    }
    let expected = lut.size * lut.size * lut.size * 3;
    if lut.data.len() != expected {
        return Err(format!("LUT data len {} != {expected}", lut.data.len()));
    }
    let title = lut.title.replace(['"', '\r', '\n'], " ");
    let ([mn0, mn1, mn2], [mx0, mx1, mx2]) = (lut.domain_min, lut.domain_max);
    let mut out = format!(
        "TITLE \"{}\"\nDOMAIN_MIN {mn0:.6} {mn1:.6} {mn2:.6}\n\
         DOMAIN_MAX {mx0:.6} {mx1:.6} {mx2:.6}\nLUT_3D_SIZE {}\n",
        title.trim(),
        lut.size
    );
    out.reserve(lut.size * lut.size * lut.size * 28);
    for px in lut.data.chunks_exact(3) {
        let [r, g, b] = [px[0], px[1], px[2]].map(|v| v.clamp(0.0, 1.0));
        out.push_str(&format!("{r:.6} {g:.6} {b:.6}\n"));
    }
    Ok(out)
}

fn eval_builtin_lattice(id: &str, r: f64, g: f64, b: f64) -> Option<[f32; 3]> {
    let cl = |x: f64| x.clamp(0.0, 1.0) as f32;
    match id {
        "lut-kodak-2383" => {
            let y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
            let sc = |c: f64| (c + 0.14 * c * (1.0 - c) * (2.0 * c - 1.0)).clamp(0.0, 1.0);
            let omy = 1.0 - y;
            let ro = sc(r) + 0.045 * y * omy * (2.0 * y - 0.6) - 0.03 * omy * omy;
            let go = sc(g) + 0.015 * y * omy;
            let bo = sc(b) - 0.045 * y * y + 0.04 * omy * omy;
            Some([cl(ro), cl(go), cl(bo)])
        }
        "lut-fuji-eterna" => {
            let lift = |c: f64| 0.04 + 0.92 * c;
            let ly = lift(0.2126 * r + 0.7152 * g + 0.0722 * b);
            let r0 = lift(r) + 0.03 * r * (1.0 - r);
            let g0 = lift(g) + 0.015 * g * (1.0 - g);
            let b0 = lift(b) - 0.025 * b * (1.0 - b);
            Some([
                cl(r0 + (ly - r0) * 0.15),
                cl(g0 + (ly - g0) * 0.15),
                cl(b0 + (ly - b0) * 0.15),
            ])
        }
        "lut-cine-teal-orange" => {
            let warm = r - b;
            let (p, n) = (warm.max(0.0), (-warm).max(0.0));
            Some([
                cl(r + 0.06 * p - 0.05 * n),
                cl(g + 0.025 * n - 0.01 * p),
                cl(b + 0.055 * n - 0.06 * p),
            ])
        }
        "lut-silver-oxide" => {
            let y = (0.28 * r + 0.60 * g + 0.12 * b).clamp(0.0, 1.0);
            let yc = (y + 0.22 * y * (1.0 - y) * (2.0 * y - 1.0)).clamp(0.0, 1.0);
            Some([
                cl(yc * 0.97),
                cl(yc * 0.99),
                cl(yc * 1.03 + 0.015 * (1.0 - yc)),
            ])
        }
        _ => None,
    }
}

/// Generates one of the 4 canonical deterministic `17³` built-in LUTs (Red-fastest order).
pub fn build_builtin_lut3d(id: &str) -> Option<Lut3dCube> {
    let title = match id {
        "lut-kodak-2383" => "Kodak 2383 Print",
        "lut-fuji-eterna" => "Fuji Eterna Warm",
        "lut-cine-teal-orange" => "Cine Teal & Orange",
        "lut-silver-oxide" => "Monochrome Silver Oxide",
        _ => return None,
    };
    let mut data = Vec::with_capacity(17 * 17 * 17 * 3);
    for bi in 0..17 {
        let bf = bi as f64 / 16.0;
        for gi in 0..17 {
            let gf = gi as f64 / 16.0;
            for ri in 0..17 {
                let rgb = eval_builtin_lattice(id, ri as f64 / 16.0, gf, bf)?;
                data.extend_from_slice(&rgb);
            }
        }
    }
    Some(Lut3dCube {
        title: title.into(),
        size: 17,
        domain_min: [0.0; 3],
        domain_max: [1.0; 3],
        data,
    })
}

/// Returns a zero-allocation cached reference to one of the 4 built-in `17³` LUTs.
pub fn builtin_lut3d(id: &str) -> Option<&'static Lut3dCube> {
    static CACHE: OnceLock<[Lut3dCube; 4]> = OnceLock::new();
    let idx = BUILTIN_LUT_IDS.iter().position(|&k| k == id)?;
    let all = CACHE.get_or_init(|| BUILTIN_LUT_IDS.map(|k| build_builtin_lut3d(k).unwrap()));
    Some(&all[idx])
}

/// Resolves active 3D LUT + intensity (`0..=100`). Returns `None` when inactive.
pub fn resolve_active_lut3d(settings: &Lut3dSettings) -> Option<(ResolvedLut3d, f32)> {
    let id = settings.id.as_deref()?.trim();
    if id.is_empty() || !settings.intensity.is_finite() || settings.intensity <= 0.0 {
        return None;
    }
    let intensity = settings.intensity.clamp(0.0, 100.0) as f32;
    if let Some(builtin) = builtin_lut3d(id) {
        return Some((ResolvedLut3d::Borrowed(builtin), intensity));
    }
    let size = settings.size.filter(|&s| s == 17 || s == 33)?;
    let data = settings
        .cube_data
        .as_ref()
        .filter(|d| d.len() == size * size * size * 3)?;
    let cube = Lut3dCube {
        title: settings.name.clone().unwrap_or_else(|| id.to_string()),
        size,
        domain_min: [0.0; 3],
        domain_max: [1.0; 3],
        data: data.clone(),
    };
    Some((ResolvedLut3d::Owned(cube), intensity))
}

#[inline]
fn lerp3(a: (f32, f32, f32), b: (f32, f32, f32), t: f32) -> (f32, f32, f32) {
    (
        a.0 + (b.0 - a.0) * t,
        a.1 + (b.1 - a.1) * t,
        a.2 + (b.2 - a.2) * t,
    )
}

/// Exact 8-corner trilinear interpolation matching WebGL2 `TEXTURE_3D` `GL_LINEAR` sampling.
#[inline]
pub fn sample_lut3d_trilinear(lut: &Lut3dCube, r: f32, g: f32, b: f32) -> (f32, f32, f32) {
    let n = lut.size;
    let max_i = (n - 1) as f32;
    let axis = |v: f32, c: usize| {
        let span = lut.domain_max[c] - lut.domain_min[c];
        let u = if span.abs() <= 1e-6 {
            0.0
        } else {
            ((v - lut.domain_min[c]) / span).clamp(0.0, 1.0)
        };
        let f = u * max_i;
        let i0 = (f.floor() as usize).min(n - 1);
        (i0, (i0 + 1).min(n - 1), f - i0 as f32)
    };
    let ((r0, r1, tr), (g0, g1, tg), (b0, b1, tb)) = (axis(r, 0), axis(g, 1), axis(b, 2));
    let d = &lut.data;
    let at = |ri: usize, gi: usize, bi: usize| {
        let i = (ri + n * (gi + n * bi)) * 3;
        (d[i], d[i + 1], d[i + 2])
    };
    let c00 = lerp3(at(r0, g0, b0), at(r1, g0, b0), tr);
    let c10 = lerp3(at(r0, g1, b0), at(r1, g1, b0), tr);
    let c01 = lerp3(at(r0, g0, b1), at(r1, g0, b1), tr);
    let c11 = lerp3(at(r0, g1, b1), at(r1, g1, b1), tr);
    let (ro, go, bo) = lerp3(lerp3(c00, c10, tg), lerp3(c01, c11, tg), tb);
    (ro.clamp(0.0, 1.0), go.clamp(0.0, 1.0), bo.clamp(0.0, 1.0))
}

/// Applies a 3D LUT to a `[0..1]` RGB pixel blended by `intensity_pct` (`0..=100`).
#[inline]
pub fn apply_lut3d_pixel(
    r: f32,
    g: f32,
    b: f32,
    lut: &Lut3dCube,
    intensity_pct: f32,
) -> (f32, f32, f32) {
    let t = (intensity_pct / 100.0).clamp(0.0, 1.0);
    if t <= 0.0 {
        return (r, g, b);
    }
    let (lr, lg, lb) = sample_lut3d_trilinear(lut, r, g, b);
    (
        (r + (lr - r) * t).clamp(0.0, 1.0),
        (g + (lg - g) * t).clamp(0.0, 1.0),
        (b + (lb - b) * t).clamp(0.0, 1.0),
    )
}
