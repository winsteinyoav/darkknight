//! Pure math, anti-ringing Catmull-Rom bicubic resampling, and index helpers for `lens_hdr` & `geometry`.

#[inline]
pub(crate) fn finite_or(v: f32, default: f32) -> f32 {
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
pub(crate) fn clamp_monotonic_k2(k1: f32, k2: f32) -> f32 {
    let min_k2 = (0.15 - 1.0 - 3.0 * k1) / 5.0;
    k2.max(min_k2)
}

/// 1D Catmull-Rom cubic basis weights for fractional offset `t ∈ [0, 1]`.
/// Weights sum identically to `1.0` so uniform fields reproduce bit-exact.
#[inline(always)]
pub(crate) fn catmull_rom_weights(t: f32) -> [f32; 4] {
    let t2 = t * t;
    let t3 = t2 * t;
    [
        0.5 * (-t + 2.0 * t2 - t3),
        0.5 * (2.0 - 5.0 * t2 + 3.0 * t3),
        0.5 * (t + 4.0 * t2 - 3.0 * t3),
        0.5 * (-t2 + t3),
    ]
}

#[inline(always)]
pub(crate) fn bicubic_taps_px(coord_px: f32, len: usize, scale: usize) -> ([usize; 4], f32) {
    let s = coord_px.clamp(0.0, (len - 1) as f32);
    let i = s.floor() as isize;
    let m = (len - 1) as isize;
    let tap = |d: isize| (i + d).clamp(0, m) as usize * scale;
    ([tap(-1), tap(0), tap(1), tap(2)], s - i as f32)
}

#[inline(always)]
pub(crate) fn bicubic_taps(coord: f32, len: usize, scale: usize) -> ([usize; 4], f32) {
    bicubic_taps_px(coord * len as f32 - 0.5, len, scale)
}

/// Gentle anti-ringing 2D Catmull-Rom bicubic clamp margin (`[min2x2 - 0.04, max2x2 + 0.04]`).
pub(crate) const BICUBIC_RINGING_MARGIN: f32 = 0.04;

pub(crate) struct SrcViewF32<'a> {
    pub(crate) src: &'a [f32],
    pub(crate) w: usize,
    pub(crate) h: usize,
    pub(crate) stride: usize,
}

impl SrcViewF32<'_> {
    #[inline]
    fn sample_plane(
        &self,
        xo: [usize; 4],
        yo: [usize; 4],
        wx: [f32; 4],
        wy: [f32; 4],
        c: usize,
        unclamped_high: bool,
    ) -> f32 {
        let mut sum = 0.0_f32;
        let mut min2x2 = f32::INFINITY;
        let mut max2x2 = f32::NEG_INFINITY;
        for r in 0..4 {
            let ro = yo[r] + c;
            let p0 = self.src[ro + xo[0]];
            let p1 = self.src[ro + xo[1]];
            let p2 = self.src[ro + xo[2]];
            let p3 = self.src[ro + xo[3]];
            if r == 1 || r == 2 {
                min2x2 = min2x2.min(p1).min(p2);
                max2x2 = max2x2.max(p1).max(p2);
            }
            sum += wy[r] * (wx[0] * p0 + wx[1] * p1 + wx[2] * p2 + wx[3] * p3);
        }
        let lo = (min2x2 - BICUBIC_RINGING_MARGIN).max(0.0);
        let hi = if unclamped_high || max2x2 > 1.0 {
            max2x2 + BICUBIC_RINGING_MARGIN
        } else {
            (max2x2 + BICUBIC_RINGING_MARGIN).min(1.0)
        };
        sum.clamp(lo, hi)
    }

    #[inline]
    pub(crate) fn sample_channel_mode(
        &self,
        u: f32,
        v: f32,
        c: usize,
        unclamped_high: bool,
    ) -> f32 {
        let (xo, fx) = bicubic_taps(u, self.w, 3);
        let (yo, fy) = bicubic_taps(v, self.h, self.stride);
        self.sample_plane(
            xo,
            yo,
            catmull_rom_weights(fx),
            catmull_rom_weights(fy),
            c,
            unclamped_high,
        )
    }

    #[inline]
    pub(crate) fn sample_channel(&self, u: f32, v: f32, c: usize) -> f32 {
        self.sample_channel_mode(u, v, c, false)
    }

    #[inline]
    pub(crate) fn sample_channel_clamped_mode(
        &self,
        u: f32,
        v: f32,
        c: usize,
        constrain_crop: bool,
        unclamped_high: bool,
    ) -> f32 {
        if !constrain_crop && (!(0.0..=1.0).contains(&u) || !(0.0..=1.0).contains(&v)) {
            return 0.0;
        }
        self.sample_channel_mode(u.clamp(0.0, 1.0), v.clamp(0.0, 1.0), c, unclamped_high)
    }

    #[inline]
    pub(crate) fn sample_channel_clamped(
        &self,
        u: f32,
        v: f32,
        c: usize,
        constrain_crop: bool,
    ) -> f32 {
        self.sample_channel_clamped_mode(u, v, c, constrain_crop, false)
    }

    #[inline]
    pub(crate) fn sample_rgb_mode(
        &self,
        u: f32,
        v: f32,
        unclamped_high: bool,
    ) -> (f32, f32, f32) {
        let (xo, fx) = bicubic_taps(u, self.w, 3);
        let (yo, fy) = bicubic_taps(v, self.h, self.stride);
        let wx = catmull_rom_weights(fx);
        let wy = catmull_rom_weights(fy);
        (
            self.sample_plane(xo, yo, wx, wy, 0, unclamped_high),
            self.sample_plane(xo, yo, wx, wy, 1, unclamped_high),
            self.sample_plane(xo, yo, wx, wy, 2, unclamped_high),
        )
    }

    #[inline]
    pub(crate) fn sample_rgb(&self, u: f32, v: f32) -> (f32, f32, f32) {
        self.sample_rgb_mode(u, v, false)
    }
}

#[inline]
pub(crate) fn validated_len(buf_len: usize, w: usize, h: usize) -> Option<usize> {
    let expected = w.checked_mul(h)?.checked_mul(3)?;
    (expected > 0 && buf_len == expected).then_some(expected)
}
