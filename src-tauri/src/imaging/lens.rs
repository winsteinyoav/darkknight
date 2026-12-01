use image::{DynamicImage, RgbImage, RgbaImage};
use rayon::prelude::*;

use crate::imaging::color_math::smoothstep;
use crate::models::EditSettings;

const INV_255: f32 = 1.0 / 255.0;

#[inline]
fn to_u8(v: f32) -> u8 {
    (v.clamp(0.0, 1.0) * 255.0).round() as u8
}

#[inline]
fn finite_or(v: f32, default: f32) -> f32 {
    if v.is_finite() {
        v
    } else {
        default
    }
}

/// Computes radial lens-distorted UV coordinates per Section 4.1.
/// Uses auto-scale compensation when `k < 0` so corners never expose black borders.
#[inline]
pub fn warp_lens_uv(u: f32, v: f32, lens_distortion: f32) -> (f32, f32) {
    if lens_distortion == 0.0 {
        return (u, v);
    }
    let px = (u - 0.5) * 2.0;
    let py = (v - 0.5) * 2.0;
    let r2 = px * px + py * py;
    let k = (lens_distortion / 100.0) * 0.25;
    let scale = if k < 0.0 { 1.0 / (1.0 + k * 2.0) } else { 1.0 };
    let factor = (1.0 + k * r2) * scale;
    let uw = (px * factor * 0.5 + 0.5).clamp(0.0, 1.0);
    let vw = (py * factor * 0.5 + 0.5).clamp(0.0, 1.0);
    (uw, vw)
}

/// Clamps `k2` so the radial derivative `f'(r) = 1 + 3*k1*r^2 + 5*k2*r^4 >= 0.15`
/// across `r ∈ [0, 1]`, guaranteeing strictly monotonic optical mapping with zero
/// corner folding even at extreme `(-100, -100)` slider settings.
#[inline]
fn clamp_monotonic_k2(k1: f32, k2: f32) -> f32 {
    let min_k2 = (0.15 - 1.0 - 3.0 * k1) / 5.0;
    k2.max(min_k2)
}

/// Computes the exact closed-form inscribed-rectangle auto-scale factor for
/// aspect-normalized Brown-Conrady `1 + k1*r^2 + k2*r^4` optical distortion so
/// zero out-of-bounds borders occur for barrel, pincushion, or mustache profiles.
#[inline]
pub fn compute_lens_auto_scale(aspect: f32, lens_distortion: f32, lens_distortion_k2: f32) -> f32 {
    let d1 = finite_or(lens_distortion, 0.0).clamp(-100.0, 100.0);
    let d2 = finite_or(lens_distortion_k2, 0.0).clamp(-100.0, 100.0);
    if d1.abs() <= 1e-4 && d2.abs() <= 1e-4 {
        return 1.0;
    }
    let a = finite_or(aspect, 1.0).max(0.01);
    let inv_diag_sq = 1.0 / (a * a + 1.0);
    let ax2 = a * a * inv_diag_sq;
    let ay2 = inv_diag_sq;
    let r2_min = ax2.min(ay2);

    let k1 = (d1 / 100.0) * 0.30;
    let k2 = clamp_monotonic_k2(k1, (d2 / 100.0) * 0.14);
    let poly = |r2: f32| 1.0 + k1 * r2 + k2 * r2 * r2;

    let mut max_poly = poly(r2_min).max(poly(1.0)).max(poly(ax2.max(ay2)));
    for t2 in [0.0625_f32, 0.25, 0.5625] {
        max_poly = max_poly.max(poly(ay2 + t2 * ax2)).max(poly(ax2 + t2 * ay2));
    }
    if k2.abs() > 1e-6 {
        let r2_crit = (-k1 / (2.0 * k2)).clamp(r2_min, 1.0);
        max_poly = max_poly.max(poly(r2_crit));
    }
    1.0 / max_poly.max(0.25)
}

/// Computes aspect-normalized Brown-Conrady `1 + k1*r^2 + k2*r^4` optical UV warp
/// (`r = 1.0` at all 4 image corners, circularly symmetric in physical sensor space)
/// with optional exact inscribed-rectangle auto-scale (`constrain_crop`).
#[inline]
pub fn warp_lens_uv_optical(
    u: f32,
    v: f32,
    aspect: f32,
    lens_distortion: f32,
    lens_distortion_k2: f32,
    constrain_crop: bool,
) -> (f32, f32) {
    let su = finite_or(u, 0.5);
    let sv = finite_or(v, 0.5);
    let d1 = finite_or(lens_distortion, 0.0).clamp(-100.0, 100.0);
    let d2 = finite_or(lens_distortion_k2, 0.0).clamp(-100.0, 100.0);
    if d1.abs() <= 1e-4 && d2.abs() <= 1e-4 {
        return (su.clamp(0.0, 1.0), sv.clamp(0.0, 1.0));
    }
    let a = finite_or(aspect, 1.0).max(0.01);
    let inv_diag = 1.0 / (a * a + 1.0).sqrt();
    let ax = a * inv_diag;
    let ay = inv_diag;
    let px = (su - 0.5) * 2.0 * ax;
    let py = (sv - 0.5) * 2.0 * ay;
    let r2 = px * px + py * py;
    let k1 = (d1 / 100.0) * 0.30;
    let k2 = clamp_monotonic_k2(k1, (d2 / 100.0) * 0.14);
    let scale = if constrain_crop {
        compute_lens_auto_scale(a, d1, d2)
    } else {
        1.0
    };
    let factor = (1.0 + k1 * r2 + k2 * r2 * r2) * scale;
    let uw = ((su - 0.5) * factor + 0.5).clamp(0.0, 1.0);
    let vw = ((sv - 0.5) * factor + 0.5).clamp(0.0, 1.0);
    (uw, vw)
}

/// Resolution-normalized Edge-Gated Defringe neighbor tap radius (`ARCH-049`):
/// `rad = max(1, round(0.0015 * max(width, height)))`.
#[inline]
pub fn defringe_radius_px(width: usize, height: usize) -> usize {
    (0.0015 * width.max(height) as f32).round().max(1.0) as usize
}

/// Applies pre-crop optical Lens Vignette to an RGB pixel `[0..1]` (legacy `process_version <= 1`).
#[inline]
pub fn apply_lens_vignette_px(
    mut r: f32,
    mut g: f32,
    mut b: f32,
    u: f32,
    v: f32,
    lens_vignette: f32,
) -> (f32, f32, f32) {
    if lens_vignette != 0.0 {
        let px = (u - 0.5) * 2.0;
        let py = (v - 0.5) * 2.0;
        let r2 = px * px + py * py;
        let gain = (1.0 + (lens_vignette / 100.0) * 0.65 * (r2 * 0.5).clamp(0.0, 1.0)).max(0.1);
        r = (r * gain).clamp(0.0, 1.0);
        g = (g * gain).clamp(0.0, 1.0);
        b = (b * gain).clamp(0.0, 1.0);
    }
    (r, g, b)
}

/// Applies circular corner-normalized optical lens vignette with highlight-preserving rolloff.
/// Normalizes physical sensor radius so `r^2 = 1.0` at corners and `0.308` at top/bottom
/// mid-edges on 3:2 frames, preventing top-sky over-brightening and highlight corner clipping.
#[inline]
pub fn apply_lens_vignette_optical_px(
    r: f32,
    g: f32,
    b: f32,
    uw: f32,
    vw: f32,
    aspect: f32,
    lens_vignette: f32,
) -> (f32, f32, f32) {
    let (cr, cg, cb) = (r.clamp(0.0, 1.0), g.clamp(0.0, 1.0), b.clamp(0.0, 1.0));
    let vig = finite_or(lens_vignette, 0.0).clamp(-100.0, 100.0);
    if vig.abs() <= 1e-4 {
        return (cr, cg, cb);
    }
    let su = finite_or(uw, 0.5);
    let sv = finite_or(vw, 0.5);
    let a = finite_or(aspect, 1.0).max(0.01);
    let inv_diag = 1.0 / (a * a + 1.0).sqrt();
    let (px, py) = ((su - 0.5) * 2.0 * a * inv_diag, (sv - 0.5) * 2.0 * inv_diag);
    let r2 = (px * px + py * py).clamp(0.0, 1.0);
    let falloff = 0.35 * r2 + 0.65 * r2 * r2;
    let peak = cr.max(cg).max(cb);
    let rolloff = if vig > 0.0 {
        1.0 - 0.65 * smoothstep(0.75, 0.98, peak)
    } else {
        1.0
    };
    let mut gain = (1.0 + (vig / 100.0) * 0.65 * falloff * rolloff).max(0.1);
    if vig > 0.0 && peak > 1e-6 {
        let boosted = peak * gain;
        if boosted > 0.85 {
            let start = peak.max(0.85);
            let m = (1.0 - start).max(0.0);
            let safe_peak = if m > 1e-6 {
                start + (m * (boosted - start)) / (m + (boosted - start))
            } else {
                start
            };
            gain = safe_peak / peak;
        }
    }
    (
        (cr * gain).clamp(0.0, 1.0),
        (cg * gain).clamp(0.0, 1.0),
        (cb * gain).clamp(0.0, 1.0),
    )
}

/// Deepening Sprint D11 (`ARCH-049`): Edge-Gated Purple & Green Axial Optical Defringe (`process_version >= 2`).
/// Preserves flat purple/green subjects (`edge_contrast <= 0.08` -> `edge_gate == 0.0`) while selectively
/// desaturating backlit purple and green axial chromatic fringes along high-contrast edges.
#[inline]
pub fn apply_lens_defringe_v2_px(
    r: f32,
    g: f32,
    b: f32,
    lens_defringe: f32,
    edge_contrast: f32,
) -> (f32, f32, f32) {
    if lens_defringe <= 0.0 {
        return (r, g, b);
    }
    let edge_gate = smoothstep(0.08, 0.28, edge_contrast);
    if edge_gate <= 0.0 {
        return (r, g, b);
    }
    let purple_fringe = (r.min(b) - g).clamp(0.0, 1.0);
    let green_fringe = (g - r.max(b)).clamp(0.0, 1.0);
    let fringe = purple_fringe.max(green_fringe * 0.85);
    if fringe <= 0.0 {
        return (r, g, b);
    }
    let lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    let desat_amt = (fringe * 4.0 * (lens_defringe / 100.0) * edge_gate).clamp(0.0, 1.0);
    (
        (r + (lum - r) * desat_amt).clamp(0.0, 1.0),
        (g + (lum - g) * desat_amt).clamp(0.0, 1.0),
        (b + (lum - b) * desat_amt).clamp(0.0, 1.0),
    )
}

/// Applies pre-crop optical Lens Vignette and legacy Sprint 6 (`process_version <= 1`) global
/// Purple/Magenta Defringe to an RGB pixel `[0..1]`.
#[inline]
pub fn apply_lens_color_px(
    r: f32,
    g: f32,
    b: f32,
    u: f32,
    v: f32,
    lens_vignette: f32,
    lens_defringe: f32,
) -> (f32, f32, f32) {
    let (mut r, mut g, mut b) = apply_lens_vignette_px(r, g, b, u, v, lens_vignette);

    if lens_defringe > 0.0 {
        let fringe = (r.min(b) - g).clamp(0.0, 1.0);
        if fringe > 0.0 {
            let lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
            let desat = (fringe * 3.5 * (lens_defringe / 100.0)).clamp(0.0, 1.0);
            r = (r + (lum - r) * desat).clamp(0.0, 1.0);
            g = (g + (lum - g) * desat).clamp(0.0, 1.0);
            b = (b + (lum - b) * desat).clamp(0.0, 1.0);
        }
    }

    (r, g, b)
}

/// Applies spatial Edge-Gated Purple & Green Axial Defringe (`ARCH-049`) across an 8-bit RGB/RGBA buffer.
pub fn apply_edge_gated_defringe_u8(
    raw: &mut Vec<u8>,
    w: usize,
    h: usize,
    ch: usize,
    lens_defringe: f32,
) {
    if w == 0 || h == 0 || ch < 3 || lens_defringe <= 0.0 {
        return;
    }
    let stride = w * ch;
    let rad = defringe_radius_px(w, h);
    let (w_max, h_max) = (w - 1, h - 1);
    let src: &[u8] = raw;
    let mut dst = vec![0u8; raw.len()];

    let lum_u8 = |idx: usize| -> f32 {
        (0.2126 * src[idx] as f32 + 0.7152 * src[idx + 1] as f32 + 0.0722 * src[idx + 2] as f32)
            * INV_255
    };

    dst.par_chunks_mut(stride)
        .enumerate()
        .for_each(|(y, dst_row)| {
            let row = y * stride;
            let row_n = y.saturating_sub(rad) * stride;
            let row_s = (y + rad).min(h_max) * stride;
            for x in 0..w {
                let i = x * ch;
                let iw = x.saturating_sub(rad) * ch;
                let ie = (x + rad).min(w_max) * ch;
                let edge_contrast = (lum_u8(row + ie) - lum_u8(row + iw))
                    .abs()
                    .max((lum_u8(row_n + i) - lum_u8(row_s + i)).abs());
                let (r, g, b) = apply_lens_defringe_v2_px(
                    src[row + i] as f32 * INV_255,
                    src[row + i + 1] as f32 * INV_255,
                    src[row + i + 2] as f32 * INV_255,
                    lens_defringe,
                    edge_contrast,
                );
                dst_row[i] = to_u8(r);
                dst_row[i + 1] = to_u8(g);
                dst_row[i + 2] = to_u8(b);
                if ch == 4 {
                    dst_row[i + 3] = src[row + i + 3];
                }
            }
        });
    *raw = dst;
}

/// Applies spatial Edge-Gated Purple & Green Axial Defringe (`ARCH-049`) across a 3-channel `f32` HDR buffer.
pub fn apply_edge_gated_defringe_f32(buf: &mut Vec<f32>, w: usize, h: usize, lens_defringe: f32) {
    if w == 0 || h == 0 || lens_defringe <= 0.0 {
        return;
    }
    let stride = w * 3;
    let rad = defringe_radius_px(w, h);
    let (w_max, h_max) = (w - 1, h - 1);
    let src: &[f32] = buf;
    let mut dst = vec![0.0_f32; buf.len()];

    let lum_f32 =
        |idx: usize| -> f32 { 0.2126 * src[idx] + 0.7152 * src[idx + 1] + 0.0722 * src[idx + 2] };

    dst.par_chunks_mut(stride)
        .enumerate()
        .for_each(|(y, dst_row)| {
            let row = y * stride;
            let row_n = y.saturating_sub(rad) * stride;
            let row_s = (y + rad).min(h_max) * stride;
            for x in 0..w {
                let i = x * 3;
                let iw = x.saturating_sub(rad) * 3;
                let ie = (x + rad).min(w_max) * 3;
                let edge_contrast = (lum_f32(row + ie) - lum_f32(row + iw))
                    .abs()
                    .max((lum_f32(row_n + i) - lum_f32(row_s + i)).abs());
                let (r, g, b) = apply_lens_defringe_v2_px(
                    src[row + i],
                    src[row + i + 1],
                    src[row + i + 2],
                    lens_defringe,
                    edge_contrast,
                );
                dst_row[i] = r;
                dst_row[i + 1] = g;
                dst_row[i + 2] = b;
            }
        });
    *buf = dst;
}

/// Monotonic-clamped 1D Catmull-Rom cubic interpolation (`[min(p1,p2), max(p1,p2)]`)
/// preserving ~90% half-Nyquist MTF with zero ringing overshoot.
#[inline]
fn catmull_rom_monotonic(p0: f32, p1: f32, p2: f32, p3: f32, t: f32) -> f32 {
    let t2 = t * t;
    let t3 = t2 * t;
    let v = 0.5
        * ((2.0 * p1)
            + (-p0 + p2) * t
            + (2.0 * p0 - 5.0 * p1 + 4.0 * p2 - p3) * t2
            + (-p0 + 3.0 * p1 - 3.0 * p2 + p3) * t3);
    v.clamp(p1.min(p2), p1.max(p2))
}

#[inline]
fn bicubic_taps(coord: f32, len: usize, scale: usize) -> ([usize; 4], f32) {
    let s = (coord * len as f32 - 0.5).clamp(0.0, (len - 1) as f32);
    let i = s.floor() as isize;
    let m = (len - 1) as isize;
    let tap = |d: isize| (i + d).clamp(0, m) as usize * scale;
    ([tap(-1), tap(0), tap(1), tap(2)], s - i as f32)
}

struct SrcView<'a> {
    src: &'a [u8],
    w: usize,
    h: usize,
    ch: usize,
    stride: usize,
}

impl SrcView<'_> {
    #[inline]
    fn sample_plane(&self, xo: [usize; 4], yo: [usize; 4], fx: f32, fy: f32, c: usize) -> f32 {
        let mut col = [0.0_f32; 4];
        for r in 0..4 {
            let ro = yo[r] + c;
            col[r] = catmull_rom_monotonic(
                self.src[ro + xo[0]] as f32,
                self.src[ro + xo[1]] as f32,
                self.src[ro + xo[2]] as f32,
                self.src[ro + xo[3]] as f32,
                fx,
            );
        }
        catmull_rom_monotonic(col[0], col[1], col[2], col[3], fy)
    }

    #[inline]
    fn sample_bicubic_channel(&self, u: f32, v: f32, c: usize) -> f32 {
        let (xo, fx) = bicubic_taps(u, self.w, self.ch);
        let (yo, fy) = bicubic_taps(v, self.h, self.stride);
        self.sample_plane(xo, yo, fx, fy, c) * INV_255
    }

    #[inline]
    fn sample_bicubic_rgb(&self, u: f32, v: f32) -> (f32, f32, f32, u8) {
        let (xo, fx) = bicubic_taps(u, self.w, self.ch);
        let (yo, fy) = bicubic_taps(v, self.h, self.stride);
        let r = self.sample_plane(xo, yo, fx, fy, 0) * INV_255;
        let g = self.sample_plane(xo, yo, fx, fy, 1) * INV_255;
        let b = self.sample_plane(xo, yo, fx, fy, 2) * INV_255;
        let a = if self.ch == 4 {
            self.sample_plane(xo, yo, fx, fy, 3)
                .round()
                .clamp(0.0, 255.0) as u8
        } else {
            255
        };
        (r, g, b, a)
    }
}

fn process_lens_buffer(raw: &mut Vec<u8>, w: usize, h: usize, ch: usize, e: &EditSettings) {
    if w == 0 || h == 0 || !e.has_lens_edits() {
        return;
    }

    let stride = w * ch;
    let inv_w = 1.0 / (w as f32);
    let inv_h = 1.0 / (h as f32);
    let aspect = (w as f32 / (h as f32).max(1.0)).max(0.01);
    let dist = e.lens_distortion as f32;
    let dist_k2 = e.lens_distortion_k2 as f32;
    let constrain_crop = e.lens_constrain_crop;
    let has_dist = dist.abs() > 1e-4 || dist_k2.abs() > 1e-4;
    let ca = (e.lens_chromatic_aberration as f32 / 100.0) * 0.006;
    let vig = e.lens_vignette as f32;
    let defringe = e.lens_defringe as f32;
    let is_v2 = e.process_version >= 2;
    let use_v2_defringe = is_v2 && defringe > 0.0;
    let inline_defringe = if use_v2_defringe { 0.0 } else { defringe };

    if !has_dist && ca == 0.0 {
        if vig != 0.0 || inline_defringe > 0.0 {
            raw.par_chunks_mut(stride).enumerate().for_each(|(y, row)| {
                let v = (y as f32 + 0.5) * inv_h;
                for x in 0..w {
                    let i = x * ch;
                    let u = (x as f32 + 0.5) * inv_w;
                    let (r0, g0, b0) = (
                        row[i] as f32 * INV_255,
                        row[i + 1] as f32 * INV_255,
                        row[i + 2] as f32 * INV_255,
                    );
                    let (r, g, b) = if is_v2 {
                        apply_lens_vignette_optical_px(r0, g0, b0, u, v, aspect, vig)
                    } else {
                        apply_lens_color_px(r0, g0, b0, u, v, vig, inline_defringe)
                    };
                    row[i] = to_u8(r);
                    row[i + 1] = to_u8(g);
                    row[i + 2] = to_u8(b);
                }
            });
        }
        if use_v2_defringe {
            apply_edge_gated_defringe_u8(raw, w, h, ch, defringe);
        }
        return;
    }

    let inv_diag = 1.0 / (aspect * aspect + 1.0).sqrt();
    let (ax, ay) = (aspect * inv_diag, inv_diag);
    let k1 = (dist.clamp(-100.0, 100.0) / 100.0) * 0.30;
    let k2 = clamp_monotonic_k2(k1, (dist_k2.clamp(-100.0, 100.0) / 100.0) * 0.14);
    let auto_scale = if has_dist && constrain_crop {
        compute_lens_auto_scale(aspect, dist, dist_k2)
    } else {
        1.0
    };

    let view = SrcView {
        src: raw,
        w,
        h,
        ch,
        stride,
    };
    let mut dst = vec![0u8; raw.len()];
    dst.par_chunks_mut(stride)
        .enumerate()
        .for_each(|(y, dst_row)| {
            let v = (y as f32 + 0.5) * inv_h;
            let py = (v - 0.5) * 2.0 * ay;
            let py2 = py * py;
            for x in 0..w {
                let u = (x as f32 + 0.5) * inv_w;
                let (uw, vw) = if has_dist {
                    let px = (u - 0.5) * 2.0 * ax;
                    let r2 = px * px + py2;
                    let factor = (1.0 + k1 * r2 + k2 * r2 * r2) * auto_scale;
                    (
                        ((u - 0.5) * factor + 0.5).clamp(0.0, 1.0),
                        ((v - 0.5) * factor + 0.5).clamp(0.0, 1.0),
                    )
                } else {
                    (u, v)
                };

                let (r, g, b, a) = if ca != 0.0 {
                    let ur = ((uw - 0.5) * (1.0 + ca) + 0.5).clamp(0.0, 1.0);
                    let vr = ((vw - 0.5) * (1.0 + ca) + 0.5).clamp(0.0, 1.0);
                    let ub = ((uw - 0.5) * (1.0 - ca) + 0.5).clamp(0.0, 1.0);
                    let vb = ((vw - 0.5) * (1.0 - ca) + 0.5).clamp(0.0, 1.0);
                    let r = view.sample_bicubic_channel(ur, vr, 0);
                    let g = view.sample_bicubic_channel(uw, vw, 1);
                    let b = view.sample_bicubic_channel(ub, vb, 2);
                    let a = if ch == 4 {
                        to_u8(view.sample_bicubic_channel(uw, vw, 3))
                    } else {
                        255
                    };
                    (r, g, b, a)
                } else {
                    view.sample_bicubic_rgb(uw, vw)
                };

                let (r, g, b) = if is_v2 {
                    apply_lens_vignette_optical_px(r, g, b, uw, vw, aspect, vig)
                } else {
                    apply_lens_color_px(r, g, b, uw, vw, vig, inline_defringe)
                };
                let out_i = x * ch;
                dst_row[out_i] = to_u8(r);
                dst_row[out_i + 1] = to_u8(g);
                dst_row[out_i + 2] = to_u8(b);
                if ch == 4 {
                    dst_row[out_i + 3] = a;
                }
            }
        });

    *raw = dst;
    if use_v2_defringe {
        apply_edge_gated_defringe_u8(raw, w, h, ch, defringe);
    }
}

/// Applies pre-crop Optical Lens Corrections (Distortion, Chromatic Aberration,
/// Optical Vignette, and Purple/Magenta Defringe) to an owned `DynamicImage`.
pub(crate) fn apply_lens_corrections_owned(img: DynamicImage, e: &EditSettings) -> DynamicImage {
    let clamped = e.clamped();
    if !clamped.has_lens_edits() || img.width() == 0 || img.height() == 0 {
        return img;
    }

    if img.color().has_alpha() {
        let buf = img.into_rgba8();
        let (w, h) = buf.dimensions();
        let mut raw = buf.into_raw();
        process_lens_buffer(&mut raw, w as usize, h as usize, 4, &clamped);
        DynamicImage::ImageRgba8(
            RgbaImage::from_raw(w, h, raw).expect("lens RGBA buffer size mismatch"),
        )
    } else {
        let buf = img.into_rgb8();
        let (w, h) = buf.dimensions();
        let mut raw = buf.into_raw();
        process_lens_buffer(&mut raw, w as usize, h as usize, 3, &clamped);
        DynamicImage::ImageRgb8(
            RgbImage::from_raw(w, h, raw).expect("lens RGB buffer size mismatch"),
        )
    }
}

/// Borrowed convenience wrapper for applying pre-crop Optical Lens Corrections.
pub fn apply_lens_corrections(img: &DynamicImage, e: &EditSettings) -> DynamicImage {
    apply_lens_corrections_owned(img.clone(), e)
}
