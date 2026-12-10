/**
 * ARCH-055: Mask Range Intersection GLSL Helpers (Pass 2, inside #ifdef ENABLE_MASKS)
 *
 * Shared Luminance Range & Color Range evaluators reused by both primary range masks
 * and `MaskLayer.intersect` (`alpha = alpha_primary * alpha_intersect`).
 * Exact closed-form match with TypeScript (`maskMath.ts` / `pipeline/masks.ts`) and Rust (`masks.rs`).
 */
export const MASK_INTERSECT_UNIFORMS_GLSL = `uniform vec4 u_maskIntersectA[MAX_MASKS]; // (mode: 0=none 1=luma 2=color, lumaMinOrHue, lumaMaxOrRange, feather)
uniform vec4 u_maskIntersectB[MAX_MASKS]; // (colorSatMin, 0, 0, 0)`;

export const MASK_INTERSECT_FUNCTIONS_GLSL = `float evalLuminanceRangeAlpha(float lumaMin, float lumaMax, float feather, vec3 rgb) {
  float lum = 0.2126 * rgb.r + 0.7152 * rgb.g + 0.0722 * rgb.b;
  float f = max(0.01, (clamp(feather, 0.0, 100.0) / 100.0) * 0.35);
  float lowE0 = lumaMin - f;
  float lowE1 = max(lumaMin + f * 0.25, lowE0 + 1e-5);
  float lowRamp = (lumaMin <= 0.001)
    ? 1.0
    : smoothstep(lowE0, lowE1, lum);
  float highE0 = lumaMax - f * 0.25;
  float highE1 = max(lumaMax + f, highE0 + 1e-5);
  float highRamp = (lumaMax >= 0.999)
    ? 1.0
    : (1.0 - smoothstep(highE0, highE1, lum));
  return clamp(lowRamp * highRamp, 0.0, 1.0);
}

float evalColorRangeAlpha(float colorHue, float colorRange, float colorSatMin, float colorFeather, vec3 rgb) {
  vec3 c = clamp(rgb, 0.0, 1.0);
  float maxC = max(c.r, max(c.g, c.b)), minC = min(c.r, min(c.g, c.b));
  float delta = maxC - minC, S = (maxC > 1e-5) ? (delta / maxC) : 0.0, H = 0.0;
  if (delta > 1e-5) {
    if (maxC == c.r) H = 60.0 * (((c.g - c.b) / delta) + ((c.g < c.b) ? 6.0 : 0.0));
    else if (maxC == c.g) H = 60.0 * (((c.b - c.r) / delta) + 2.0);
    else H = 60.0 * (((c.r - c.g) / delta) + 4.0);
    H = mod(H + 360.0, 360.0);
  }
  float rawDiff = abs(H - mod(colorHue + 360.0, 360.0));
  float hueDist = min(rawDiff, 360.0 - rawDiff);
  float halfW = clamp(colorRange, 5.0, 90.0);
  float fDeg = max(1.0, (clamp(colorFeather, 0.0, 100.0) / 100.0) * halfW);
  float hueE0 = max(0.0, halfW - fDeg * 0.5);
  float hueE1 = max(halfW + fDeg * 0.5, hueE0 + 1e-5);
  float hueAlpha = 1.0 - smoothstep(hueE0, hueE1, hueDist);
  float satMin = clamp(colorSatMin, 0.0, 1.0), satRamp = max(0.02, satMin * 0.4 + 0.03);
  float satE0 = max(0.0, satMin - satRamp);
  float satE1 = max(satMin + satRamp * 0.5, satE0 + 1e-5);
  float satAlpha = (satMin <= 0.001) ? 1.0 : smoothstep(satE0, satE1, S);
  return clamp(hueAlpha * satAlpha, 0.0, 1.0);
}

float evalMaskIntersectAlpha(vec4 interA, vec4 interB, vec3 rgb) {
  if (interA.x < 0.5) return 1.0;
  if (interA.x < 1.5) return evalLuminanceRangeAlpha(interA.y, interA.z, interA.w, rgb);
  return evalColorRangeAlpha(interA.y, interA.z, interB.x, interA.w, rgb);
}`;
