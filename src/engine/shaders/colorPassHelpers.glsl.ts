import { BW_MIX_FUNCTIONS_GLSL } from "./bwMixGlsl";

/**
 * Pass 1 Fragment Shader GLSL Helpers (ARCH-073 Modularization)
 *
 * Pure GLSL helper routines shared by `colorPass.frag.ts`:
 *   - Stage A geometry inverse mapping (`mapOutputToSourceUv`, `sampleStageAForOutUv`, `samplePostCrop`)
 *   - Stage B.0 camera color profiles (`applyCameraProfile`)
 *   - Stage C parametric 4-zone curve (`evalCurveChannel`)
 *   - Stage D RGB<->HSL conversions, 8-channel HSL mixer (`applyHsl`), and B&W mix (`BW_MIX_FUNCTIONS_GLSL`)
 */
export const COLOR_PASS_HELPERS_GLSL = `const float PI = 3.141592653589793;

// Sprint 1 (v0.81.0): Exact IEC 61966-2-1 sRGB EOTF / OETF (smoothly extended for > 1.0 HDR)
float srgbToLinear1(float c) {
  if (c <= 0.0) return 0.0;
  return (c <= 0.04045) ? (c / 12.92) : pow((c + 0.055) / 1.055, 2.4);
}
vec3 srgbToLinear3(vec3 c) {
  return vec3(srgbToLinear1(c.r), srgbToLinear1(c.g), srgbToLinear1(c.b));
}
float linearToSrgb1(float c) {
  if (c <= 0.0) return 0.0;
  return (c <= 0.0031308) ? (12.92 * c) : (1.055 * pow(c, 1.0 / 2.4) - 0.055);
}
vec3 linearToSrgb3(vec3 c) {
  return vec3(linearToSrgb1(c.r), linearToSrgb1(c.g), linearToSrgb1(c.b));
}

// Sprint Q5 (v0.80.3): Pass 1 Tiled Export & Generalized Source-Rect Slicing Uniforms.
// Default to (0, 0, 0, 0) in full-frame render() so full-frame behavior stays 100% identical.
uniform vec4 u_p1TileRect;    // (p1NormX, p1NormY, p1NormW, p1NormH) in full post-crop [0..1]
uniform vec4 u_fullCropRect;  // full-image (cropX, cropY, cropW, cropH) when u_p1TileRect.z > 0.0
uniform vec4 u_srcRect;       // (sx/srcW, sy/srcH, sw/srcW, sh/srcH) in full source [0..1]
uniform vec2 u_srcFullSize;   // (srcW, srcH) full source dimensions in px when sliced

vec2 toSourceTexUv(vec2 fullSrcUv) {
  if (u_srcRect.z > 0.0 && u_srcRect.w > 0.0) {
    return clamp((fullSrcUv - u_srcRect.xy) / u_srcRect.zw, 0.0, 1.0);
  }
  return fullSrcUv;
}

vec2 mapPreCropToSourceUv(vec2 uv) {
  // Optical Perspective / Upright Keystone Homography (ARCH-040)
  if (abs(u_perspectiveVertical) > 0.0001 || abs(u_perspectiveHorizontal) > 0.0001) {
    float kv = (u_perspectiveVertical / 100.0) * 0.45;
    float kh = (u_perspectiveHorizontal / 100.0) * 0.45;
    float s  = 1.0 / (1.0 + 0.5 * (abs(kv) + abs(kh)));
    float px = (uv.x - 0.5) * s;
    float py = (uv.y - 0.5) * s;
    float denom = 1.0 + kv * py + kh * px;
    uv = clamp(vec2(px / denom + 0.5, py / denom + 0.5), 0.0, 1.0);
  }

  // Inverse Straighten around (0.5, 0.5)
  if (abs(u_straightenRad) > 0.00001) {
    float c = cos(u_straightenRad);
    float s = sin(u_straightenRad);
    vec2 d = vec2((uv.x - 0.5) * u_rotAspect, uv.y - 0.5);
    vec2 r = vec2(d.x * c + d.y * s, -d.x * s + d.y * c) / u_straightenScale;
    uv = vec2(r.x / u_rotAspect + 0.5, r.y + 0.5);
  }

  // Inverse Flip
  if (u_flipH == 1) uv.x = 1.0 - uv.x;
  if (u_flipV == 1) uv.y = 1.0 - uv.y;

  // Inverse Discrete 90 deg CW Rotation
  vec2 srcUv = uv;
  if (u_rotation == 90) {
    srcUv = vec2(uv.y, 1.0 - uv.x);
  } else if (u_rotation == 180) {
    srcUv = vec2(1.0 - uv.x, 1.0 - uv.y);
  } else if (u_rotation == 270) {
    srcUv = vec2(1.0 - uv.y, uv.x);
  }

  return clamp(srcUv, 0.0, 1.0);
}

vec2 mapOutputToSourceUv(vec2 outUv) {
  vec2 uv;
  if (u_p1TileRect.z > 0.0 && u_p1TileRect.w > 0.0) {
    vec2 fullPostCropUv = u_p1TileRect.xy + outUv * u_p1TileRect.zw;
    uv = u_fullCropRect.xy + fullPostCropUv * u_fullCropRect.zw;
  } else {
    uv = (u_applyCrop == 1)
      ? (u_cropRect.xy + outUv * u_cropRect.zw)
      : outUv;
  }
  return mapPreCropToSourceUv(uv);
}

float evalRawCurveKnot(float xk) {
  float sinEnv = sin(PI * xk);
  float dSh = (xk - 0.15) / 0.16;
  float dDk = (xk - 0.38) / 0.18;
  float dLt = (xk - 0.62) / 0.18;
  float dHi = (xk - 0.85) / 0.16;
  float delta = 0.25 * (
    (u_curve.x / 100.0) * exp(-(dSh * dSh)) +
    (u_curve.y / 100.0) * exp(-(dDk * dDk)) +
    (u_curve.z / 100.0) * exp(-(dLt * dLt)) +
    (u_curve.w / 100.0) * exp(-(dHi * dHi))
  ) * sinEnv;
  return clamp(xk + delta, 0.0, 1.0);
}

vec2 clampMonoTangents(float dk, float ma, float mb) {
  if (dk < 1e-6) return vec2(0.0);
  float a = ma / dk;
  float b = mb / dk;
  float hyp = sqrt(a * a + b * b);
  if (hyp > 3.0) {
    float tau = 3.0 / hyp;
    return vec2(tau * a * dk, tau * b * dk);
  }
  return vec2(ma, mb);
}

float evalCurveChannel(float x) {
  float xc = clamp(x, 0.0, 1.0);
  if (u_processVersion <= 1) {
    float sinEnv = sin(PI * xc);
    float dSh = (xc - 0.15) / 0.16;
    float dDk = (xc - 0.38) / 0.18;
    float dLt = (xc - 0.62) / 0.18;
    float dHi = (xc - 0.85) / 0.16;

    float wSh = exp(-(dSh * dSh)) * sinEnv;
    float wDk = exp(-(dDk * dDk)) * sinEnv;
    float wLt = exp(-(dLt * dLt)) * sinEnv;
    float wHi = exp(-(dHi * dHi)) * sinEnv;

    float delta = 0.25 * (
      (u_curve.x / 100.0) * wSh +
      (u_curve.y / 100.0) * wDk +
      (u_curve.z / 100.0) * wLt +
      (u_curve.w / 100.0) * wHi
    );
    return clamp(xc + delta, 0.0, 1.0);
  }

  if (xc <= 0.0) return 0.0;
  if (xc >= 1.0) return 1.0;

  float y1 = evalRawCurveKnot(0.15);
  float y2 = evalRawCurveKnot(0.38);
  float y3 = evalRawCurveKnot(0.62);
  float y4 = evalRawCurveKnot(0.85);
  for (int pass = 0; pass < 4; pass++) {
    if (y2 < y1) { float m = 0.5 * (y1 + y2); y1 = m; y2 = m; }
    if (y3 < y2) { float m = 0.5 * (y2 + y3); y2 = m; y3 = m; }
    if (y4 < y3) { float m = 0.5 * (y3 + y4); y3 = m; y4 = m; }
  }

  float d0 = y1 / 0.15;
  float d1 = (y2 - y1) / 0.23;
  float d2 = (y3 - y2) / 0.24;
  float d3 = (y4 - y3) / 0.23;
  float d4 = (1.0 - y4) / 0.15;

  float m0 = d0;
  float m1 = (d0 * d1 <= 0.0) ? 0.0 : 0.5 * (d0 + d1);
  float m2 = (d1 * d2 <= 0.0) ? 0.0 : 0.5 * (d1 + d2);
  float m3 = (d2 * d3 <= 0.0) ? 0.0 : 0.5 * (d2 + d3);
  float m4 = (d3 * d4 <= 0.0) ? 0.0 : 0.5 * (d3 + d4);
  float m5 = d4;

  vec2 c0 = clampMonoTangents(d0, m0, m1); m0 = c0.x; m1 = c0.y;
  vec2 c1 = clampMonoTangents(d1, m1, m2); m1 = c1.x; m2 = c1.y;
  vec2 c2 = clampMonoTangents(d2, m2, m3); m2 = c2.x; m3 = c2.y;
  vec2 c3 = clampMonoTangents(d3, m3, m4); m3 = c3.x; m4 = c3.y;
  vec2 c4 = clampMonoTangents(d4, m4, m5); m4 = c4.x; m5 = c4.y;

  float xa; float h; float ya; float yb; float ma; float mb;
  if (xc <= 0.15) {
    xa = 0.0; h = 0.15; ya = 0.0; yb = y1; ma = m0; mb = m1;
  } else if (xc <= 0.38) {
    xa = 0.15; h = 0.23; ya = y1; yb = y2; ma = m1; mb = m2;
  } else if (xc <= 0.62) {
    xa = 0.38; h = 0.24; ya = y2; yb = y3; ma = m2; mb = m3;
  } else if (xc <= 0.85) {
    xa = 0.62; h = 0.23; ya = y3; yb = y4; ma = m3; mb = m4;
  } else {
    xa = 0.85; h = 0.15; ya = y4; yb = 1.0; ma = m4; mb = m5;
  }
  float t = (xc - xa) / h;
  float t2 = t * t;
  float t3 = t2 * t;
  return clamp(
    (2.0 * t3 - 3.0 * t2 + 1.0) * ya +
    (t3 - 2.0 * t2 + t) * h * ma +
    (-2.0 * t3 + 3.0 * t2) * yb +
    (t3 - t2) * h * mb,
    0.0,
    1.0
  );
}

vec3 rgbToHsl(vec3 c) {
  float maxC = max(c.r, max(c.g, c.b));
  float minC = min(c.r, min(c.g, c.b));
  float d = maxC - minC;
  float l = (maxC + minC) * 0.5;
  if (d < 0.000001) {
    return vec3(0.0, 0.0, l);
  }
  float s = (l > 0.5) ? (d / (2.0 - maxC - minC)) : (d / (maxC + minC));
  float h = 0.0;
  if (maxC == c.r) {
    h = ((c.g - c.b) / d + (c.g < c.b ? 6.0 : 0.0)) * 60.0;
  } else if (maxC == c.g) {
    h = ((c.b - c.r) / d + 2.0) * 60.0;
  } else {
    h = ((c.r - c.g) / d + 4.0) * 60.0;
  }
  h = mod(h + 360.0, 360.0);
  return vec3(h, clamp(s, 0.0, 1.0), clamp(l, 0.0, 1.0));
}

vec3 hslToRgb(vec3 hsl) {
  float h = mod(hsl.x + 360.0, 360.0);
  float s = clamp(hsl.y, 0.0, 1.0);
  float l = clamp(hsl.z, 0.0, 1.0);
  if (s < 0.000001) {
    return vec3(l);
  }
  float c = (1.0 - abs(2.0 * l - 1.0)) * s;
  float h6 = h / 60.0;
  float x = c * (1.0 - abs(mod(h6, 2.0) - 1.0));
  float m = l - c * 0.5;
  vec3 rgb1;
  if (h6 < 1.0) rgb1 = vec3(c, x, 0.0);
  else if (h6 < 2.0) rgb1 = vec3(x, c, 0.0);
  else if (h6 < 3.0) rgb1 = vec3(0.0, c, x);
  else if (h6 < 4.0) rgb1 = vec3(0.0, x, c);
  else if (h6 < 5.0) rgb1 = vec3(x, 0.0, c);
  else rgb1 = vec3(c, 0.0, x);
  return clamp(rgb1 + vec3(m), 0.0, 1.0);
}

vec3 applyHsl(vec3 rgb) {
  vec3 hsl = rgbToHsl(rgb);
  if (hsl.y < 0.000001) {
    return rgb;
  }
  float h = hsl.x;
  vec3 b0;
  vec3 b1;
  float t;

  if (h < 30.0) {
    b0 = u_hsl[0]; b1 = u_hsl[1]; t = h / 30.0;
  } else if (h < 60.0) {
    b0 = u_hsl[1]; b1 = u_hsl[2]; t = (h - 30.0) / 30.0;
  } else if (h < 120.0) {
    b0 = u_hsl[2]; b1 = u_hsl[3]; t = (h - 60.0) / 60.0;
  } else if (h < 180.0) {
    b0 = u_hsl[3]; b1 = u_hsl[4]; t = (h - 120.0) / 60.0;
  } else if (h < 240.0) {
    b0 = u_hsl[4]; b1 = u_hsl[5]; t = (h - 180.0) / 60.0;
  } else if (h < 275.0) {
    b0 = u_hsl[5]; b1 = u_hsl[6]; t = (h - 240.0) / 35.0;
  } else if (h < 315.0) {
    b0 = u_hsl[6]; b1 = u_hsl[7]; t = (h - 275.0) / 40.0;
  } else {
    b0 = u_hsl[7]; b1 = u_hsl[0]; t = (h - 315.0) / 45.0;
  }

  float w1 = (u_processVersion >= 2) ? (0.5 * (1.0 - cos(3.14159265 * t))) : t;
  float satGate = (u_processVersion >= 2) ? smoothstep(0.0, 0.10, hsl.y) : 1.0;
  vec3 adj = (mix(b0, b1, w1) / 100.0) * satGate;
  float hPrime = mod(h + adj.x * 30.0 + 360.0, 360.0);
  float sPrime = clamp(hsl.y * (1.0 + adj.y), 0.0, 1.0);
  float lPrime = clamp(hsl.z + adj.z * 0.35 * hsl.y, 0.0, 1.0);
  return hslToRgb(vec3(hPrime, sPrime, lPrime));
}
${BW_MIX_FUNCTIONS_GLSL}

float evalLensPoly(float r2, float k1, float k2) {
  return 1.0 + k1 * r2 + k2 * r2 * r2;
}

float computeLensAutoScaleGlsl(float aspect, float k1, float k2) {
  float a = max(aspect, 0.01);
  float invDiagSq = 1.0 / (a * a + 1.0);
  float ax2 = a * a * invDiagSq;
  float ay2 = invDiagSq;
  float r2Min = min(ax2, ay2);
  float maxPoly = max(
    evalLensPoly(r2Min, k1, k2),
    max(evalLensPoly(1.0, k1, k2), evalLensPoly(max(ax2, ay2), k1, k2))
  );
  maxPoly = max(maxPoly, max(evalLensPoly(ay2 + 0.0625 * ax2, k1, k2), evalLensPoly(ax2 + 0.0625 * ay2, k1, k2)));
  maxPoly = max(maxPoly, max(evalLensPoly(ay2 + 0.25 * ax2, k1, k2), evalLensPoly(ax2 + 0.25 * ay2, k1, k2)));
  maxPoly = max(maxPoly, max(evalLensPoly(ay2 + 0.5625 * ax2, k1, k2), evalLensPoly(ax2 + 0.5625 * ay2, k1, k2)));
  if (abs(k2) > 0.000001) {
    float r2Crit = clamp(-k1 / (2.0 * k2), r2Min, 1.0);
    maxPoly = max(maxPoly, evalLensPoly(r2Crit, k1, k2));
  }
  return 1.0 / max(maxPoly, 0.25);
}

vec3 applyLensVignetteOptical(vec3 rgb, vec2 uv, float aspect, float lensVignette) {
  vec3 c = clamp(rgb, 0.0, 1.0);
  float vig = clamp(lensVignette, -100.0, 100.0);
  if (abs(vig) <= 0.0001) return c;
  float a = max(aspect, 0.01);
  float invDiag = inversesqrt(a * a + 1.0);
  vec2 p = (uv - 0.5) * 2.0 * vec2(a * invDiag, invDiag);
  float r2 = clamp(dot(p, p), 0.0, 1.0);
  float falloff = 0.35 * r2 + 0.65 * r2 * r2;
  float peak = max(c.r, max(c.g, c.b));
  float rolloff = (vig > 0.0) ? (1.0 - 0.65 * smoothstep(0.75, 0.98, peak)) : 1.0;
  float gain = max(0.1, 1.0 + (vig / 100.0) * 0.65 * falloff * rolloff);
  if (vig > 0.0 && peak > 0.000001) {
    float boosted = peak * gain;
    if (boosted > 0.85) {
      float start = max(peak, 0.85);
      float m = max(0.0, 1.0 - start);
      float u = boosted - start;
      gain = ((m > 0.000001) ? (start + (m * u) / (m + u)) : start) / peak;
    }
  }
  return clamp(c * gain, 0.0, 1.0);
}

float evalLateralTcaScale(float v, float c, float b, float radius) {
  float r = max(0.0, radius);
  return clamp(v + c * r + b * r * r, 0.95, 1.05);
}

vec3 applyLensVignettePoly(vec3 rgb, vec2 uv, float aspect, vec3 poly) {
  vec3 c = clamp(rgb, 0.0, 1.0);
  if (abs(poly.x) + abs(poly.y) + abs(poly.z) <= 0.00001) return c;
  float a = max(aspect, 0.01);
  float invDiag = inversesqrt(a * a + 1.0);
  vec2 p = (uv - 0.5) * 2.0 * vec2(a * invDiag, invDiag);
  float r2 = clamp(dot(p, p), 0.0, 1.0);
  float r4 = r2 * r2;
  float r6 = r4 * r2;
  float t = clamp(1.0 + poly.x * r2 + poly.y * r4 + poly.z * r6, 0.25, 1.5);
  float deltaGain = (1.0 / t) - 1.0;
  float peak = max(c.r, max(c.g, c.b));
  float rolloff = (deltaGain > 0.0) ? (1.0 - 0.65 * smoothstep(0.75, 0.98, peak)) : 1.0;
  float gain = max(0.1, 1.0 + deltaGain * rolloff);
  if (deltaGain > 0.0 && peak > 0.000001) {
    float boosted = peak * gain;
    if (boosted > 0.85) {
      float start = max(peak, 0.85);
      float m = max(0.0, 1.0 - start);
      float u = boosted - start;
      gain = ((m > 0.000001) ? (start + (m * u) / (m + u)) : start) / peak;
    }
  }
  return clamp(c * gain, 0.0, 1.0);
}

float purpleFringeExcessGlsl(vec3 c) {
  return clamp(min(c.r, c.b) - c.g, 0.0, 1.0);
}

float greenFringeExcessGlsl(vec3 c) {
  return clamp(c.g - max(c.r, c.b * 0.88), 0.0, 1.0);
}

vec4 catmullRomWeights(float t) {
  float t2 = t * t;
  float t3 = t2 * t;
  return vec4(
    -0.5 * t3 + t2 - 0.5 * t,
     1.5 * t3 - 2.5 * t2 + 1.0,
    -1.5 * t3 + 2.0 * t2 + 0.5 * t,
     0.5 * t3 - 0.5 * t2
  );
}

bool hasContinuousWarp() {
  bool hasTcaPoly = (
    (u_lensTcaRed.x > 0.5 && (abs(u_lensTcaRed.x - 1.0) + abs(u_lensTcaRed.y) + abs(u_lensTcaRed.z)) > 0.00001) ||
    (u_lensTcaBlue.x > 0.5 && (abs(u_lensTcaBlue.x - 1.0) + abs(u_lensTcaBlue.y) + abs(u_lensTcaBlue.z)) > 0.00001)
  );
  return (
    abs(u_straightenRad) > 0.00001 ||
    abs(u_perspectiveVertical) > 0.0001 ||
    abs(u_perspectiveHorizontal) > 0.0001 ||
    abs(u_lensDistortion) > 0.0001 ||
    abs(u_lensDistortionK2) > 0.0001 ||
    abs(u_lensChromaticAberration) > 0.0001 ||
    hasTcaPoly
  );
}

// Sprint 2 (v0.82.0): Single-Pass 16-Tap Catmull-Rom Bicubic Resampling (B=0, C=0.5)
// with gentle anti-ringing 2x2 neighborhood overshoot clamp (+/- 0.04).
// Uses textureSize(u_image, 0) so sliced 54 MP tile textures (u_srcRect) stay exact.
vec3 sampleImageCatmullRom(vec2 texUv) {
  ivec2 iSize = textureSize(u_image, 0);
  ivec2 maxIdx = max(iSize - ivec2(1), ivec2(0));
  vec2 coord = clamp(texUv, 0.0, 1.0) * vec2(iSize) - 0.5;
  vec2 f = fract(coord);
  ivec2 base = ivec2(floor(coord));

  vec4 wx = catmullRomWeights(f.x);
  vec4 wy = catmullRomWeights(f.y);

  int ix0 = clamp(base.x - 1, 0, maxIdx.x);
  int ix1 = clamp(base.x,     0, maxIdx.x);
  int ix2 = clamp(base.x + 1, 0, maxIdx.x);
  int ix3 = clamp(base.x + 2, 0, maxIdx.x);

  int iy0 = clamp(base.y - 1, 0, maxIdx.y);
  int iy1 = clamp(base.y,     0, maxIdx.y);
  int iy2 = clamp(base.y + 1, 0, maxIdx.y);
  int iy3 = clamp(base.y + 2, 0, maxIdx.y);

  vec3 c00 = texelFetch(u_image, ivec2(ix0, iy0), 0).rgb;
  vec3 c10 = texelFetch(u_image, ivec2(ix1, iy0), 0).rgb;
  vec3 c20 = texelFetch(u_image, ivec2(ix2, iy0), 0).rgb;
  vec3 c30 = texelFetch(u_image, ivec2(ix3, iy0), 0).rgb;
  vec3 r0 = c00 * wx.x + c10 * wx.y + c20 * wx.z + c30 * wx.w;

  vec3 c01 = texelFetch(u_image, ivec2(ix0, iy1), 0).rgb;
  vec3 c11 = texelFetch(u_image, ivec2(ix1, iy1), 0).rgb;
  vec3 c21 = texelFetch(u_image, ivec2(ix2, iy1), 0).rgb;
  vec3 c31 = texelFetch(u_image, ivec2(ix3, iy1), 0).rgb;
  vec3 r1 = c01 * wx.x + c11 * wx.y + c21 * wx.z + c31 * wx.w;

  vec3 c02 = texelFetch(u_image, ivec2(ix0, iy2), 0).rgb;
  vec3 c12 = texelFetch(u_image, ivec2(ix1, iy2), 0).rgb;
  vec3 c22 = texelFetch(u_image, ivec2(ix2, iy2), 0).rgb;
  vec3 c32 = texelFetch(u_image, ivec2(ix3, iy2), 0).rgb;
  vec3 r2 = c02 * wx.x + c12 * wx.y + c22 * wx.z + c32 * wx.w;

  vec3 c03 = texelFetch(u_image, ivec2(ix0, iy3), 0).rgb;
  vec3 c13 = texelFetch(u_image, ivec2(ix1, iy3), 0).rgb;
  vec3 c23 = texelFetch(u_image, ivec2(ix2, iy3), 0).rgb;
  vec3 c33 = texelFetch(u_image, ivec2(ix3, iy3), 0).rgb;
  vec3 r3 = c03 * wx.x + c13 * wx.y + c23 * wx.z + c33 * wx.w;

  vec3 cubic = r0 * wy.x + r1 * wy.y + r2 * wy.z + r3 * wy.w;
  vec3 min2x2 = min(min(c11, c21), min(c12, c22));
  vec3 max2x2 = max(max(c11, c21), max(c12, c22));
  return clamp(cubic, max(vec3(0.0), min2x2 - 0.04), min(vec3(1.0), max2x2 + 0.04));
}

vec3 sampleStageAForSourceUv(vec2 sUv, bool hasLens) {
  bool useBicubic = hasContinuousWarp();
  if (!hasLens) {
    if (useBicubic) {
      return sampleImageCatmullRom(toSourceTexUv(sUv));
    }
    return clamp(texture(u_image, toSourceTexUv(sUv)).rgb, 0.0, 1.0);
  }
  vec2 uvWarped = sUv;
  if (abs(u_lensDistortion) > 0.0001 || abs(u_lensDistortionK2) > 0.0001) {
    float a = max(u_imageAspect, 0.01);
    float invDiag = inversesqrt(a * a + 1.0);
    vec2 p = (sUv - 0.5) * 2.0 * vec2(a * invDiag, invDiag);
    float r2 = dot(p, p);
    float k1 = (clamp(u_lensDistortion, -100.0, 100.0) / 100.0) * 0.30;
    float k2 = (clamp(u_lensDistortionK2, -100.0, 100.0) / 100.0) * 0.14;
    float scale = (u_lensConstrainCrop == 1) ? computeLensAutoScaleGlsl(a, k1, k2) : 1.0;
    float factor = evalLensPoly(r2, k1, k2) * scale;
    uvWarped = clamp((sUv - 0.5) * factor + 0.5, 0.0, 1.0);
  }
  vec3 c;
  bool hasTcaPolyBound = (u_lensTcaRed.x > 0.5 || u_lensTcaBlue.x > 0.5);
  float tcaScaleR = 1.0;
  float tcaScaleB = 1.0;
  if (hasTcaPolyBound) {
    float aTca = max(u_imageAspect, 0.01);
    float invDiagTca = inversesqrt(aTca * aTca + 1.0);
    vec2 pTca = (uvWarped - 0.5) * 2.0 * vec2(aTca * invDiagTca, invDiagTca);
    float rTca = length(pTca);
    tcaScaleR = (u_lensTcaRed.x > 0.5)
      ? evalLateralTcaScale(u_lensTcaRed.x, u_lensTcaRed.y, u_lensTcaRed.z, rTca)
      : 1.0;
    tcaScaleB = (u_lensTcaBlue.x > 0.5)
      ? evalLateralTcaScale(u_lensTcaBlue.x, u_lensTcaBlue.y, u_lensTcaBlue.z, rTca)
      : 1.0;
  } else if (abs(u_lensChromaticAberration) > 0.0001) {
    float ca = (u_lensChromaticAberration / 100.0) * 0.006;
    tcaScaleR = 1.0 + ca;
    tcaScaleB = 1.0 - ca;
  }

  if (abs(tcaScaleR - 1.0) > 0.00001 || abs(tcaScaleB - 1.0) > 0.00001) {
    vec2 uvR = clamp((uvWarped - 0.5) * tcaScaleR + 0.5, 0.0, 1.0);
    vec2 uvB = clamp((uvWarped - 0.5) * tcaScaleB + 0.5, 0.0, 1.0);
    c = vec3(
      sampleImageCatmullRom(toSourceTexUv(uvR)).r,
      sampleImageCatmullRom(toSourceTexUv(uvWarped)).g,
      sampleImageCatmullRom(toSourceTexUv(uvB)).b
    );
  } else if (useBicubic) {
    c = sampleImageCatmullRom(toSourceTexUv(uvWarped));
  } else {
    c = texture(u_image, toSourceTexUv(uvWarped)).rgb;
  }
  c = clamp(c, 0.0, 1.0);

  bool hasVigPoly = (abs(u_lensVignettePoly.x) + abs(u_lensVignettePoly.y) + abs(u_lensVignettePoly.z)) > 0.00001;
  if (hasVigPoly && u_processVersion >= 2) {
    c = applyLensVignettePoly(c, uvWarped, u_imageAspect, u_lensVignettePoly);
  } else if (abs(u_lensVignette) > 0.0001) {
    if (u_processVersion <= 1) {
      vec2 lp = (sUv - 0.5) * 2.0;
      float lr2 = dot(lp, lp);
      float gain = max(
        0.1,
        1.0 + (u_lensVignette / 100.0) * 0.65 * clamp(lr2 * 0.5, 0.0, 1.0)
      );
      c = clamp(c * gain, 0.0, 1.0);
    } else {
      c = applyLensVignetteOptical(c, uvWarped, u_imageAspect, u_lensVignette);
    }
  }

  if (u_lensDefringe > 0.0001 || u_lensDefringeGreen > 0.0001) {
    const vec3 LUMA_W = vec3(0.2126, 0.7152, 0.0722);
    if (u_processVersion <= 1) {
      if (u_lensDefringe > 0.0001) {
        float fringe = clamp(min(c.r, c.b) - c.g, 0.0, 1.0);
        if (fringe > 0.0001) {
          float desatAmt = clamp(fringe * 3.5 * (u_lensDefringe / 100.0), 0.0, 1.0);
          c = mix(c, vec3(dot(c, LUMA_W)), desatAmt);
        }
      }
    } else {
      // v0.84.0: Compact +/-1..2px multi-pixel chromatic-gradient split Purple & Green defringe
      vec2 texSz = (u_srcFullSize.x > 0.0 && u_srcFullSize.y > 0.0)
        ? u_srcFullSize
        : vec2(textureSize(u_image, 0));
      vec2 px1 = vec2(1.0) / max(texSz, vec2(1.0));
      vec2 px2 = px1 * 2.0;

      vec3 cE1 = texture(u_image, toSourceTexUv(clamp(uvWarped + vec2(px1.x, 0.0), 0.0, 1.0))).rgb;
      vec3 cW1 = texture(u_image, toSourceTexUv(clamp(uvWarped - vec2(px1.x, 0.0), 0.0, 1.0))).rgb;
      vec3 cN1 = texture(u_image, toSourceTexUv(clamp(uvWarped + vec2(0.0, px1.y), 0.0, 1.0))).rgb;
      vec3 cS1 = texture(u_image, toSourceTexUv(clamp(uvWarped - vec2(0.0, px1.y), 0.0, 1.0))).rgb;

      vec3 cE2 = texture(u_image, toSourceTexUv(clamp(uvWarped + vec2(px2.x, 0.0), 0.0, 1.0))).rgb;
      vec3 cW2 = texture(u_image, toSourceTexUv(clamp(uvWarped - vec2(px2.x, 0.0), 0.0, 1.0))).rgb;
      vec3 cN2 = texture(u_image, toSourceTexUv(clamp(uvWarped + vec2(0.0, px2.y), 0.0, 1.0))).rgb;
      vec3 cS2 = texture(u_image, toSourceTexUv(clamp(uvWarped - vec2(0.0, px2.y), 0.0, 1.0))).rgb;

      float lE1 = dot(cE1, LUMA_W); float lW1 = dot(cW1, LUMA_W);
      float lN1 = dot(cN1, LUMA_W); float lS1 = dot(cS1, LUMA_W);
      float lE2 = dot(cE2, LUMA_W); float lW2 = dot(cW2, LUMA_W);
      float lN2 = dot(cN2, LUMA_W); float lS2 = dot(cS2, LUMA_W);

      float dLumX = max(abs(lE1 - lW1), abs(lE2 - lW2));
      float dLumY = max(abs(lN1 - lS1), abs(lN2 - lS2));
      float maxLocalLum = max(max(max(lE1, lW1), max(lN1, lS1)), max(max(lE2, lW2), max(lN2, lS2)));
      float brightGate = smoothstep(0.32, 0.58, maxLocalLum);
      float edgeX = smoothstep(0.10, 0.30, dLumX);
      float edgeY = smoothstep(0.10, 0.30, dLumY);

      float purpleAmt = clamp(u_lensDefringe, 0.0, 100.0) / 100.0;
      float greenAmt = clamp(u_lensDefringeGreen, 0.0, 100.0) / 100.0;

      float pC = purpleFringeExcessGlsl(c);
      float gC = greenFringeExcessGlsl(c);
      float desatAmt = 0.0;

      if (purpleAmt > 0.0001 && pC > 0.0001) {
        float pIsoX = clamp((pC - max(purpleFringeExcessGlsl(cW2), purpleFringeExcessGlsl(cE2))) / max(pC, 0.0001), 0.0, 1.0);
        float pIsoY = clamp((pC - max(purpleFringeExcessGlsl(cN2), purpleFringeExcessGlsl(cS2))) / max(pC, 0.0001), 0.0, 1.0);
        float pGate = max(edgeX * smoothstep(0.25, 0.65, pIsoX), edgeY * smoothstep(0.25, 0.65, pIsoY)) * brightGate;
        desatAmt = max(desatAmt, pC * 4.0 * purpleAmt * pGate);
      }
      if (greenAmt > 0.0001 && gC > 0.0001) {
        float gIsoX = clamp((gC - max(greenFringeExcessGlsl(cW2), greenFringeExcessGlsl(cE2))) / max(gC, 0.0001), 0.0, 1.0);
        float gIsoY = clamp((gC - max(greenFringeExcessGlsl(cN2), greenFringeExcessGlsl(cS2))) / max(gC, 0.0001), 0.0, 1.0);
        float gGate = max(edgeX * smoothstep(0.25, 0.65, gIsoX), edgeY * smoothstep(0.25, 0.65, gIsoY)) * brightGate;
        desatAmt = max(desatAmt, gC * 4.0 * greenAmt * gGate);
      }
      if (desatAmt > 0.0001) {
        c = mix(c, vec3(dot(c, LUMA_W)), clamp(desatAmt, 0.0, 1.0));
      }
    }
  }
  return c;
}

vec3 sampleStageAForOutUv(vec2 outUv, bool hasLens) {
  return sampleStageAForSourceUv(mapOutputToSourceUv(outUv), hasLens);
}

#ifdef ENABLE_SPOTS
vec3 samplePostCrop(vec2 pcUv, bool hasLens) {
  vec2 clampedPc = clamp(pcUv, 0.0, 1.0);
  if (u_p1TileRect.z > 0.0 && u_p1TileRect.w > 0.0) {
    vec2 preCropUv = u_fullCropRect.xy + clampedPc * u_fullCropRect.zw;
    return sampleStageAForSourceUv(mapPreCropToSourceUv(preCropUv), hasLens);
  }
  vec2 outUv = (u_applyCrop == 1)
    ? clampedPc
    : (u_cropRect.xy + clampedPc * u_cropRect.zw);
  return sampleStageAForOutUv(outUv, hasLens);
}

// Lean rim sampler for 16-tap Poisson Heal / Remove boundary illumination deltas:
// skips inlining 8-tap Defringe & 3x16-tap Catmull-Rom 48x inside ENABLE_SPOTS loops.
vec3 samplePostCropRim(vec2 pcUv, bool hasLens) {
  vec2 clampedPc = clamp(pcUv, 0.0, 1.0);
  vec2 sUv;
  if (u_p1TileRect.z > 0.0 && u_p1TileRect.w > 0.0) {
    vec2 preCropUv = u_fullCropRect.xy + clampedPc * u_fullCropRect.zw;
    sUv = mapPreCropToSourceUv(preCropUv);
  } else {
    vec2 outUv = (u_applyCrop == 1)
      ? clampedPc
      : (u_cropRect.xy + clampedPc * u_cropRect.zw);
    sUv = mapOutputToSourceUv(outUv);
  }
  vec2 uvWarped = sUv;
  if (hasLens && (abs(u_lensDistortion) > 0.0001 || abs(u_lensDistortionK2) > 0.0001)) {
    float a = max(u_imageAspect, 0.01);
    float invDiag = inversesqrt(a * a + 1.0);
    vec2 p = (sUv - 0.5) * 2.0 * vec2(a * invDiag, invDiag);
    float r2 = dot(p, p);
    float k1 = (clamp(u_lensDistortion, -100.0, 100.0) / 100.0) * 0.30;
    float k2 = (clamp(u_lensDistortionK2, -100.0, 100.0) / 100.0) * 0.14;
    float scale = (u_lensConstrainCrop == 1) ? computeLensAutoScaleGlsl(a, k1, k2) : 1.0;
    uvWarped = clamp((sUv - 0.5) * (evalLensPoly(r2, k1, k2) * scale) + 0.5, 0.0, 1.0);
  }
  return clamp(texture(u_image, toSourceTexUv(uvWarped)).rgb, 0.0, 1.0);
}
#endif

vec3 applyCameraProfile(vec3 rgb, int profile) {
  float pTemp = 0.0;
  float pTint = 0.0;
  float pContrast = 0.0;
  float pHighlights = 0.0;
  float pShadows = 0.0;
  float pVibrance = 0.0;
  float pSaturation = 0.0;

  if (profile == 1) {
    // Camera Portrait
    pTemp = 5.0; pTint = 3.0; pContrast = -8.0; pHighlights = -6.0; pShadows = 8.0; pVibrance = 4.0; pSaturation = -6.0;
  } else if (profile == 2) {
    // Camera Landscape
    pContrast = 12.0; pHighlights = -8.0; pShadows = 6.0; pVibrance = 18.0; pSaturation = 8.0;
  } else if (profile == 3) {
    // Camera Neutral
    pContrast = -18.0; pHighlights = -10.0; pShadows = 10.0; pVibrance = -4.0; pSaturation = -12.0;
  } else if (profile == 4) {
    // Camera Monochrome
    pContrast = 18.0; pSaturation = -100.0;
  } else {
    return rgb;
  }

  if (abs(pTemp) + abs(pTint) > 0.0001) {
    float pt = pTemp / 100.0;
    float pg = pTint / 100.0;
    rgb.r *= 1.0 + pt * 0.25 + pg * 0.05;
    rgb.g *= 1.0 - pg * 0.20;
    rgb.b *= 1.0 - pt * 0.25 + pg * 0.05;
    rgb = clamp(rgb, 0.0, 1.0);
  }
  if (abs(pContrast) > 0.0001) {
    float slope = 1.0 + (pContrast / 100.0) * 0.5;
    rgb = clamp((rgb - 0.5) * slope + 0.5, 0.0, 1.0);
  }
  if (abs(pShadows) + abs(pHighlights) > 0.0001) {
    float lum = 0.2126 * rgb.r + 0.7152 * rgb.g + 0.0722 * rgb.b;
    float oml = 1.0 - lum;
    float delta = (pShadows / 100.0) * 0.45 * oml * oml
                + (pHighlights / 100.0) * 0.45 * lum * lum;
    rgb = clamp(rgb + vec3(delta), 0.0, 1.0);
  }
  if (abs(pVibrance) > 0.0001) {
    float maxC = max(rgb.r, max(rgb.g, rgb.b));
    float minC = min(rgb.r, min(rgb.g, rgb.b));
    float vibAmt = (pVibrance / 100.0) * (1.0 - (maxC - minC));
    float lum2 = 0.2126 * rgb.r + 0.7152 * rgb.g + 0.0722 * rgb.b;
    rgb = mix(vec3(lum2), rgb, 1.0 + vibAmt);
  }
  if (abs(pSaturation) > 0.0001) {
    float lum3 = 0.2126 * rgb.r + 0.7152 * rgb.g + 0.0722 * rgb.b;
    rgb = clamp(mix(vec3(lum3), rgb, 1.0 + pSaturation / 100.0), 0.0, 1.0);
  } else {
    rgb = clamp(rgb, 0.0, 1.0);
  }
  return rgb;
}`;
