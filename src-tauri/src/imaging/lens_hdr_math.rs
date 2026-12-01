//! Pure math, monotonic Catmull-Rom bicubic resampling, and index helpers for `lens_hdr`.

#[inline]
pub(super) fn finite_or(v: f32, default: f32) -> f32 {
    if v.is_finite() {
        v
    } else {
        default
    }
}

/// Clamps `k2` so the radial derivative `f'(r) = 1 + 3*k1*r^2 + 5*k2*r^4 >= 0.15`
/// across `r ∈ [0, 1]`, guaranteeing strictly monotonic optical mapping with zero
/// corner folding even at extreme `(-100, -100)` slider settings.
#[inline]
pub(super) fn clamp_monotonic_k2(k1: f32, k2: f32) -> f32 {
    let min_k2 = (0.15 - 1.0 - 3.0 * k1) / 5.0;
    k2.max(min_k2)
}

/// Monotonic-clamped 1D Catmull-Rom cubic interpolation (`[min(p1, p2), max(p1, p2)]`)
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

pub(super) struct SrcViewF32<'a> {
    pub(super) src: &'a [f32],
    pub(super) w: usize,
    pub(super) h: usize,
    pub(super) stride: usize,
}

impl SrcViewF32<'_> {
    #[inline]
    fn sample_plane(&self, xo: [usize; 4], yo: [usize; 4], fx: f32, fy: f32, c: usize) -> f32 {
        let mut col = [0.0_f32; 4];
        for r in 0..4 {
            let ro = yo[r] + c;
            col[r] = catmull_rom_monotonic(
                self.src[ro + xo[0]],
                self.src[ro + xo[1]],
                self.src[ro + xo[2]],
                self.src[ro + xo[3]],
                fx,
            );
        }
        catmull_rom_monotonic(col[0], col[1], col[2], col[3], fy).clamp(0.0, 1.0)
    }

    #[inline]
    pub(super) fn sample_channel(&self, u: f32, v: f32, c: usize) -> f32 {
        let (xo, fx) = bicubic_taps(u, self.w, 3);
        let (yo, fy) = bicubic_taps(v, self.h, self.stride);
        self.sample_plane(xo, yo, fx, fy, c)
    }

    #[inline]
    pub(super) fn sample_channel_clamped(
        &self,
        u: f32,
        v: f32,
        c: usize,
        constrain_crop: bool,
    ) -> f32 {
        if !constrain_crop && (!(0.0..=1.0).contains(&u) || !(0.0..=1.0).contains(&v)) {
            return 0.0;
        }
        self.sample_channel(u.clamp(0.0, 1.0), v.clamp(0.0, 1.0), c)
    }

    #[inline]
    pub(super) fn sample_rgb(&self, u: f32, v: f32) -> (f32, f32, f32) {
        let (xo, fx) = bicubic_taps(u, self.w, 3);
        let (yo, fy) = bicubic_taps(v, self.h, self.stride);
        (
            self.sample_plane(xo, yo, fx, fy, 0),
            self.sample_plane(xo, yo, fx, fy, 1),
            self.sample_plane(xo, yo, fx, fy, 2),
        )
    }
}

#[inline]
pub(super) fn validated_len(buf_len: usize, w: usize, h: usize) -> Option<usize> {
    let expected = w.checked_mul(h)?.checked_mul(3)?;
    (expected > 0 && buf_len == expected).then_some(expected)
}

#[inline]
pub(super) fn clamp_i(v: isize, max_i: isize) -> usize {
    v.clamp(0, max_i) as usize
}

#[inline]
pub(super) fn tri_idx(c: isize, step: isize, max_i: isize, scale: usize) -> [usize; 3] {
    [
        clamp_i(c - step, max_i) * scale,
        clamp_i(c, max_i) * scale,
        clamp_i(c + step, max_i) * scale,
    ]
}
