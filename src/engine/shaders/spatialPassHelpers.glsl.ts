import { MASK_INTERSECT_FUNCTIONS_GLSL } from "./maskIntersectGlsl";
import { SPLIT_BEFORE_FUNCTIONS_GLSL } from "./splitBeforeGlsl";

/**
 * Pass 2 Fragment Shader GLSL Helpers & Extracted Stages (ARCH-073 Modularization)
 *
 * Keeps `spatialDisplayPass.frag.ts` and this companion strictly `< 420` non-blank SLOC
 * while assembling the exact bit-identical Pass 2 GLSL ES 3.00 fragment shader.
 */
export const SPATIAL_PASS_HELPER_FUNCTIONS_GLSL = `#ifdef ENABLE_MASKS
${MASK_INTERSECT_FUNCTIONS_GLSL}

float maskSrgbToLinearCh(float c) {
  float cl = clamp(c, 0.0, 1.0);
  return (cl <= 0.04045) ? (cl / 12.92) : pow((cl + 0.055) / 1.055, 2.4);
}
vec3 maskSrgbToLinear(vec3 c) {
  return vec3(maskSrgbToLinearCh(c.r), maskSrgbToLinearCh(c.g), maskSrgbToLinearCh(c.b));
}
float maskLinearToSrgbCh(float c) {
  float cl = max(c, 0.0);
  return (cl <= 0.0031308) ? (12.92 * cl) : (1.055 * pow(cl, 1.0 / 2.4) - 0.055);
}
vec3 maskLinearToSrgb(vec3 c) {
  return clamp(vec3(maskLinearToSrgbCh(c.r), maskLinearToSrgbCh(c.g), maskLinearToSrgbCh(c.b)), 0.0, 1.0);
}

vec3 maskRotateHueSrgb(vec3 c, float hueShiftDeg) {
  float maxC = max(c.r, max(c.g, c.b));
  float minC = min(c.r, min(c.g, c.b));
  float delta = maxC - minC;
  if (delta <= 1e-5 || maxC <= 1e-5) return c;
  float s = delta / maxC;
  float v = maxC;
  float h = 0.0;
  if (maxC == c.r) h = 60.0 * (((c.g - c.b) / delta) + ((c.g < c.b) ? 6.0 : 0.0));
  else if (maxC == c.g) h = 60.0 * (((c.b - c.r) / delta) + 2.0);
  else h = 60.0 * (((c.r - c.g) / delta) + 4.0);
  h = mod(h + hueShiftDeg + 720.0, 360.0);
  float ch = v * s;
  float sector = h / 60.0;
  float x = ch * (1.0 - abs(mod(sector, 2.0) - 1.0));
  float m = v - ch;
  vec3 outC = vec3(0.0);
  if (sector < 1.0) outC = vec3(ch, x, 0.0);
  else if (sector < 2.0) outC = vec3(x, ch, 0.0);
  else if (sector < 3.0) outC = vec3(0.0, ch, x);
  else if (sector < 4.0) outC = vec3(0.0, x, ch);
  else if (sector < 5.0) outC = vec3(x, 0.0, ch);
  else outC = vec3(ch, 0.0, x);
  return clamp(outC + vec3(m), 0.0, 1.0);
}

vec3 maskApplyVibrance(vec3 c, float vibBase) {
  float maxC = max(c.r, max(c.g, c.b));
  float minC = min(c.r, min(c.g, c.b));
  float sat = maxC - minC;
  float vibAmt = 0.0;
  if (vibBase > 0.0) {
    float skinProtect = 0.0;
    if (sat > 1e-6) {
      float hDeg = 0.0;
      if (maxC == c.r) hDeg = ((c.g - c.b) / sat + ((c.g < c.b) ? 6.0 : 0.0)) * 60.0;
      else if (maxC == c.g) hDeg = ((c.b - c.r) / sat + 2.0) * 60.0;
      else hDeg = ((c.r - c.g) / sat + 4.0) * 60.0;
      hDeg = mod(hDeg + 360.0, 360.0);
      float diff = abs(hDeg - 24.0);
      float dSkin = min(diff, 360.0 - diff);
      skinProtect = 1.0 - smoothstep(14.0, 34.0, dSkin);
    }
    vibAmt = vibBase * (1.0 - sat) * (1.0 - 0.72 * skinProtect);
  } else {
    vibAmt = vibBase * (1.0 - sat * 0.5);
  }
  float lum = dot(c, vec3(0.2126, 0.7152, 0.0722));
  return clamp(mix(vec3(lum), c, 1.0 + vibAmt), 0.0, 1.0);
}

#ifdef ENABLE_BRUSH_MASK
float sampleMaskAtlasSlot(int slot, vec2 uv) {
  int safeSlot = clamp(slot, 0, MAX_MASKS - 1);
  float col = float(safeSlot & 1);
  float row = float(safeSlot >> 1);
  vec2 atlasSize = max(vec2(textureSize(u_maskAtlasTex, 0)), vec2(2.0, 4.0));
  vec2 inset = (vec2(0.5) / atlasSize) * vec2(2.0, 4.0);
  vec2 tileUv = clamp(uv, inset, vec2(1.0) - inset);
  vec2 atlasUv = vec2((col + tileUv.x) * 0.5, (row + tileUv.y) * 0.25);
  return texture(u_maskAtlasTex, atlasUv).r;
}
#endif

float evalMaskAlpha(vec4 meta, vec4 geom, vec2 uv, vec3 rgb, float subOp, int slotIdx) {
  if (meta.y < 0.5) {
    return 0.0;
  }

  float maskType = meta.x;
  float feather = meta.w;
  float rawAlpha = 0.0;

  if (maskType < 0.5) {
    // Linear Gradient: full strength 1.0 at/behind start, fades smoothly to 0.0 at/past end
    float dx = geom.z - geom.x;
    float dy = geom.w - geom.y;
    float lenSq = max(dx * dx + dy * dy, 1e-6);
    float t = clamp(((uv.x - geom.x) * dx + (uv.y - geom.y) * dy) / lenSq, 0.0, 1.0);
    rawAlpha = 1.0 - smoothstep(0.0, 1.0, t);
  } else if (maskType < 1.5) {
    // Radial Gradient: full strength 1.0 inside core ellipse, fades smoothly to 0.0 at dist = 1.0
    float nx = (uv.x - geom.x) / max(geom.z, 0.02);
    float ny = (uv.y - geom.y) / max(geom.w, 0.02);
    float dist = sqrt(nx * nx + ny * ny);
    float inner = clamp(1.0 - feather / 100.0, 0.0, 0.999);
    float outer = max(1.0, inner + 1e-5);
    rawAlpha = 1.0 - smoothstep(inner, outer, dist);
  } else if (maskType < 2.5) {
    // Luminance Range: normalized Rec.709 luminance
    rawAlpha = evalLuminanceRangeAlpha(geom.x, geom.y, feather, rgb);
  } else if (maskType < 3.5) {
    // Color Range (type == 3): exact Spec §3.1 HSV circular hue + saturation-gated smoothstep
    rawAlpha = evalColorRangeAlpha(geom.x * 360.0, geom.z * 90.0, geom.y, geom.w * 100.0, rgb);
  }
#ifdef ENABLE_BRUSH_MASK
  else {
    // O(1) Hardware-Bilinear 2x4 Tiled Mask Atlas lookup (primary inversion + composable sub-masks baked in!)
    return sampleMaskAtlasSlot(int(geom.x + 0.5), uv);
  }
#endif

  // Apply primary mask inversion FIRST, then composable boolean sub-masks AFTER (matches TS & Rust!)
  float alpha = (meta.z > 0.5) ? (1.0 - rawAlpha) : rawAlpha;
#ifdef ENABLE_BRUSH_MASK
  if (subOp > 0.5 && maskType >= 1.5 && maskType < 3.5) {
    float sa = sampleMaskAtlasSlot(slotIdx, uv);
    if (subOp < 1.5) alpha = clamp(alpha + (1.0 - alpha) * sa, 0.0, 1.0);
    else if (subOp < 2.5) alpha = clamp(alpha * (1.0 - sa), 0.0, 1.0);
    else alpha = clamp(alpha * sa, 0.0, 1.0);
  }
#endif
  return alpha;
}
#endif

#ifdef ENABLE_NIGHT_DENOISE
vec2 clampNrUv(vec2 uv, float minTapX) {
  return vec2(clamp(uv.x, minTapX, 1.0), clamp(uv.y, 0.0, 1.0));
}

float samplePass1Lum(vec2 uv, float minTapX) {
  vec3 c = texture(u_pass1Tex, clampNrUv(uv, minTapX)).rgb;
  return 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
}

float computeStarEdgeProtect(vec2 uv, float lumC, vec2 step1, float detailN, float minTapX) {
  float starRingPx = clamp(floor(0.0008 * max(u_outputSize.x, u_outputSize.y) + 0.5), 2.0, 5.0);
  vec2 starRing = starRingPx * u_fboTexelSize;
  // Resolution-scaled Chebyshev outer ring (8 taps, r=2..5px) with SNR & PSF hot-pixel rejection
  float rL = samplePass1Lum(uv + vec2(-starRing.x, 0.0), minTapX), rR = samplePass1Lum(uv + vec2(starRing.x, 0.0), minTapX);
  float rU = samplePass1Lum(uv + vec2(0.0, starRing.y), minTapX), rD = samplePass1Lum(uv + vec2(0.0, -starRing.y), minTapX);
  float rTL = samplePass1Lum(uv + vec2(-starRing.x, starRing.y), minTapX), rTR = samplePass1Lum(uv + vec2(starRing.x, starRing.y), minTapX);
  float rBL = samplePass1Lum(uv + vec2(-starRing.x, -starRing.y), minTapX), rBR = samplePass1Lum(uv + vec2(starRing.x, -starRing.y), minTapX);
  float ringSum = rL + rR + rU + rD + rTL + rTR + rBL + rBR;
  float ringMean = 0.125 * ringSum;
  float ringSq = 0.125 * (rL * rL + rR * rR + rU * rU + rD * rD + rTL * rTL + rTR * rTR + rBL * rBL + rBR * rBR);
  float ringStd = sqrt(max(0.0, ringSq - ringMean * ringMean));
  float ringMin = min(min(min(rL, rR), min(rU, rD)), min(min(rTL, rTR), min(rBL, rBR)));
  float ringMax = max(max(max(rL, rR), max(rU, rD)), max(max(rTL, rTR), max(rBL, rBR)));
  float neighborMedian = (ringSum - ringMin - ringMax) / 6.0;
  float localNoiseFloor = max(ringStd, 0.015);
  float peakExcess = max(0.0, lumC - neighborMedian);
  float starMask = 0.0;
  if (lumC > 0.12 && peakExcess > 0.06) {
    float snr = peakExcess / localNoiseFloor;
    float n1L = samplePass1Lum(uv + vec2(-u_fboTexelSize.x, 0.0), minTapX);
    float n1R = samplePass1Lum(uv + vec2(u_fboTexelSize.x, 0.0), minTapX);
    float n1U = samplePass1Lum(uv + vec2(0.0, u_fboTexelSize.y), minTapX);
    float n1D = samplePass1Lum(uv + vec2(0.0, -u_fboTexelSize.y), minTapX);
    float max4Nbr = max(max(n1L, n1R), max(n1U, n1D));
    float psfSupport = smoothstep(0.15, 0.30, (max4Nbr - neighborMedian) / max(peakExcess, 0.001));
    starMask = smoothstep(0.06, 0.16, peakExcess) * smoothstep(2.8, 4.2, snr) * psfSupport;
  }

  // Pre-smoothed 3x3 Sobel luminance gradient
  float sL = 0.5 * (samplePass1Lum(uv + vec2(-step1.x, 0.0), minTapX) + rL), sR = 0.5 * (samplePass1Lum(uv + vec2(step1.x, 0.0), minTapX) + rR);
  float sU = 0.5 * (samplePass1Lum(uv + vec2(0.0, step1.y), minTapX) + rU), sD = 0.5 * (samplePass1Lum(uv + vec2(0.0, -step1.y), minTapX) + rD);
  float sTL = 0.5 * (samplePass1Lum(uv + vec2(-step1.x, step1.y), minTapX) + rTL), sTR = 0.5 * (samplePass1Lum(uv + vec2(step1.x, step1.y), minTapX) + rTR);
  float sBL = 0.5 * (samplePass1Lum(uv + vec2(-step1.x, -step1.y), minTapX) + rBL), sBR = 0.5 * (samplePass1Lum(uv + vec2(step1.x, -step1.y), minTapX) + rBR);

  float gx = (-sTL - 2.0 * sL - sBL) + (sTR + 2.0 * sR + sBR);
  float gy = (-sTL - 2.0 * sU - sTR) + (sBL + 2.0 * sD + sBR);
  float grad = 0.25 * sqrt(gx * gx + gy * gy);
  float edgeLo = 0.18 - 0.10 * detailN;
  float edgeHi = 0.42 - 0.15 * detailN;
  float edgeMask = smoothstep(edgeLo, edgeHi, grad);

  return clamp(max(starMask, edgeMask * (0.45 + 0.55 * detailN)), 0.0, 1.0);
}
#endif

vec2 rgbToCbCr(vec3 c) {
  return vec2(
    -0.168736 * c.r - 0.331264 * c.g + 0.5 * c.b,
    0.5 * c.r - 0.418688 * c.g - 0.081312 * c.b
  );
}

vec3 sampleCrossBlur(vec2 uv, vec2 stepXY, float minTapX) {
  vec3 cL = texture(u_pass1Tex, vec2(max(minTapX, uv.x - stepXY.x), uv.y)).rgb;
  vec3 cR = texture(u_pass1Tex, vec2(min(1.0, uv.x + stepXY.x), uv.y)).rgb;
  vec3 cU = texture(u_pass1Tex, vec2(uv.x, min(1.0, uv.y + stepXY.y))).rgb;
  vec3 cD = texture(u_pass1Tex, vec2(uv.x, max(0.0, uv.y - stepXY.y))).rgb;
  return 0.25 * (cL + cR + cU + cD);
}

// v0.82.0: 13-tap edge-preserving bilateral Gaussian disc (Clarity & Texture outer)
// Overload accepts already-sampled centerRgb to avoid redundant center texture fetches.
vec3 sampleBilateral13(vec2 uv, vec3 centerRgb, float radiusPx, float sigmaR, float minTapX) {
  const vec3 disc12[12] = vec3[12](
    vec3(-0.5, 0.0, 0.77880078), vec3(0.5, 0.0, 0.77880078),
    vec3(0.0, -0.5, 0.77880078), vec3(0.0, 0.5, 0.77880078),
    vec3(-0.5, -0.5, 0.60653066), vec3(0.5, -0.5, 0.60653066),
    vec3(-0.5, 0.5, 0.60653066), vec3(0.5, 0.5, 0.60653066),
    vec3(-1.0, 0.0, 0.36787944), vec3(1.0, 0.0, 0.36787944),
    vec3(0.0, -1.0, 0.36787944), vec3(0.0, 1.0, 0.36787944)
  );
  float lumC = dot(centerRgb, vec3(0.2126, 0.7152, 0.0722));
  float invSigSq = 1.0 / (sigmaR * sigmaR);
  vec2 stepXY = radiusPx * u_fboTexelSize;
  vec3 sumC = centerRgb;
  float sumW = 1.0;
  for (int k = 0; k < 12; k++) {
    vec2 qUv = vec2(clamp(uv.x + disc12[k].x * stepXY.x, minTapX, 1.0), clamp(uv.y + disc12[k].y * stepXY.y, 0.0, 1.0));
    vec3 q = texture(u_pass1Tex, qUv).rgb;
    float dL = dot(q, vec3(0.2126, 0.7152, 0.0722)) - lumC;
    float w = disc12[k].z * exp(-(dL * dL) * invSigSq);
    sumC += q * w;
    sumW += w;
  }
  return sumC / sumW;
}

vec3 sampleBilateral13(vec2 uv, float radiusPx, float sigmaR, float minTapX) {
  return sampleBilateral13(uv, texture(u_pass1Tex, uv).rgb, radiusPx, sigmaR, minTapX);
}

// v0.82.0: 9-tap (3x3) bilateral inner Gaussian (Texture inner)
// Overload accepts already-sampled centerRgb to avoid redundant center texture fetches.
vec3 sampleBilateral9(vec2 uv, vec3 centerRgb, float radiusPx, float sigmaR, float minTapX) {
  const vec3 k8[8] = vec3[8](
    vec3(-1.0, 0.0, 0.5), vec3(1.0, 0.0, 0.5), vec3(0.0, -1.0, 0.5), vec3(0.0, 1.0, 0.5),
    vec3(-1.0, -1.0, 0.25), vec3(1.0, -1.0, 0.25), vec3(-1.0, 1.0, 0.25), vec3(1.0, 1.0, 0.25)
  );
  float lumC = dot(centerRgb, vec3(0.2126, 0.7152, 0.0722));
  float invSigSq = 1.0 / (sigmaR * sigmaR);
  vec2 stepXY = radiusPx * u_fboTexelSize;
  vec3 sumC = centerRgb;
  float sumW = 1.0;
  for (int k = 0; k < 8; k++) {
    vec2 qUv = vec2(clamp(uv.x + k8[k].x * stepXY.x, minTapX, 1.0), clamp(uv.y + k8[k].y * stepXY.y, 0.0, 1.0));
    vec3 q = texture(u_pass1Tex, qUv).rgb;
    float dL = dot(q, vec3(0.2126, 0.7152, 0.0722)) - lumC;
    float w = k8[k].z * exp(-(dL * dL) * invSigSq);
    sumC += q * w;
    sumW += w;
  }
  return sumC / sumW;
}

vec3 sampleBilateral9(vec2 uv, float radiusPx, float sigmaR, float minTapX) {
  return sampleBilateral9(uv, texture(u_pass1Tex, uv).rgb, radiusPx, sigmaR, minTapX);
}

// v0.82.0: 9-tap (3x3 Gaussian) Rec.709 luminance blur for edge-masked sharpening
// Overload accepts already-computed centerLum to avoid redundant center texture fetches.
float sampleGaussian9Luma(vec2 uv, float centerLum, float radiusPx, float minTapX) {
  const vec3 k8[8] = vec3[8](
    vec3(-1.0, 0.0, 0.125), vec3(1.0, 0.0, 0.125), vec3(0.0, -1.0, 0.125), vec3(0.0, 1.0, 0.125),
    vec3(-1.0, -1.0, 0.0625), vec3(1.0, -1.0, 0.0625), vec3(-1.0, 1.0, 0.0625), vec3(1.0, 1.0, 0.0625)
  );
  vec2 stepXY = radiusPx * u_fboTexelSize;
  float sum = 0.25 * centerLum;
  for (int k = 0; k < 8; k++) {
    vec2 qUv = vec2(clamp(uv.x + k8[k].x * stepXY.x, minTapX, 1.0), clamp(uv.y + k8[k].y * stepXY.y, 0.0, 1.0));
    sum += k8[k].z * dot(texture(u_pass1Tex, qUv).rgb, vec3(0.2126, 0.7152, 0.0722));
  }
  return sum;
}

float sampleGaussian9Luma(vec2 uv, float radiusPx, float minTapX) {
  return sampleGaussian9Luma(uv, dot(texture(u_pass1Tex, uv).rgb, vec3(0.2126, 0.7152, 0.0722)), radiusPx, minTapX);
}

// Bit-exact 32-bit integer hash matching TypeScript (Math.imul) and Rust (u32::wrapping_mul)
float hashGrainCoord(highp uint gx, highp uint gy) {
  highp uint h = gx * 374761393u + gy * 668265263u;
  h = (h ^ (h >> 13u)) * 1274126177u;
  h = h ^ (h >> 16u);
  return (float(h & 0x00FFFFFFu) / 16777216.0) * 2.0 - 1.0;
}

// v0.82.0: Resolution-independent UV-normalized bilinear film grain (0 tile seams, 1200px == 4800px)
float sampleUvBilinearGrain(vec2 outUv, vec2 outputSize, float grainSize) {
  float longEdge = max(1.0, max(outputSize.x, outputSize.y));
  float gridFreq = 900.0 / (1.0 + max(0.0, grainSize) / 25.0);
  vec2 gPos = outUv * (outputSize / longEdge) * gridFreq;
  vec2 gBase = floor(gPos);
  vec2 gFrac = gPos - gBase;
  highp uint gx0 = uint(max(0.0, gBase.x));
  highp uint gy0 = uint(max(0.0, gBase.y));
  float n00 = hashGrainCoord(gx0, gy0);
  float n10 = hashGrainCoord(gx0 + 1u, gy0);
  float n01 = hashGrainCoord(gx0, gy0 + 1u);
  float n11 = hashGrainCoord(gx0 + 1u, gy0 + 1u);
  return clamp(mix(mix(n00, n10, gFrac.x), mix(n01, n11, gFrac.x), gFrac.y) * 1.5, -1.0, 1.0);
}
#ifdef ENABLE_HALATION
float halationExcess(vec3 c, float thresh) {
  float lum = 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
  return max(0.0, lum - thresh) / max(1.0 - thresh, 0.05);
}
vec3 applyHalationStage(vec3 rgb, vec2 uv, vec2 texelSize, float minTapX, float amount, float threshold, float spreadVal) {
  if (amount <= 0.0001) return rgb;
  float amt = clamp(amount / 100.0, 0.0, 1.0);
  float thresh = clamp(threshold / 100.0, 0.50, 0.98);
  float spread = clamp(spreadVal / 100.0, 0.10, 1.0);
  float longEdge = max(1.0, max(u_outputSize.x, u_outputSize.y));
  float core = halationExcess(rgb, thresh);
  float glow = 0.0;
  if (u_processVersion >= 2) {
    // v0.82.0: 25-tap 3-ring concentric golden-angle Gaussian glow (continuous 1.5..32.0 px)
    float r1 = clamp(longEdge * (0.0012 + spread * 0.0020), 1.5, 32.0);
    vec2 stepXY = r1 * texelSize;
    const vec2 octDirs[8] = vec2[8](
      vec2(1.0, 0.0), vec2(0.70710678, 0.70710678), vec2(0.0, 1.0), vec2(-0.70710678, 0.70710678),
      vec2(-1.0, 0.0), vec2(-0.70710678, -0.70710678), vec2(0.0, -1.0), vec2(0.70710678, -0.70710678)
    );
    const mat2 rot2 = mat2(0.9553365, 0.2955202, -0.2955202, 0.9553365);
    const mat2 rot3 = mat2(0.8253356, 0.5646425, -0.5646425, 0.8253356);
    glow = 0.058716 * core;
    for (int k = 0; k < 8; k++) {
      vec2 d1 = octDirs[k] * 0.38;
      vec2 d2 = (rot2 * octDirs[k]) * 0.72;
      vec2 d3 = (rot3 * octDirs[k]) * 1.15;
      glow += 0.053132 * halationExcess(texture(u_pass1Tex, vec2(clamp(uv.x + d1.x * stepXY.x, minTapX, 1.0), clamp(uv.y + d1.y * stepXY.y, 0.0, 1.0))).rgb, thresh);
      glow += 0.041016 * halationExcess(texture(u_pass1Tex, vec2(clamp(uv.x + d2.x * stepXY.x, minTapX, 1.0), clamp(uv.y + d2.y * stepXY.y, 0.0, 1.0))).rgb, thresh);
      glow += 0.023511 * halationExcess(texture(u_pass1Tex, vec2(clamp(uv.x + d3.x * stepXY.x, minTapX, 1.0), clamp(uv.y + d3.y * stepXY.y, 0.0, 1.0))).rgb, thresh);
    }
  } else {
    float r1 = clamp(floor(0.003 * spread * longEdge + 0.5), 1.0, 8.0);
    float r2 = 2.0 * r1;
    float d2 = 0.707 * r2;
    vec2 s1 = r1 * texelSize, s2 = r2 * texelSize, sd = d2 * texelSize;
    glow = 0.14 * (
      halationExcess(texture(u_pass1Tex, vec2(clamp(uv.x - s1.x, minTapX, 1.0), uv.y)).rgb, thresh) +
      halationExcess(texture(u_pass1Tex, vec2(clamp(uv.x + s1.x, minTapX, 1.0), uv.y)).rgb, thresh) +
      halationExcess(texture(u_pass1Tex, vec2(uv.x, clamp(uv.y - s1.y, 0.0, 1.0))).rgb, thresh) +
      halationExcess(texture(u_pass1Tex, vec2(uv.x, clamp(uv.y + s1.y, 0.0, 1.0))).rgb, thresh)
    ) + 0.055 * (
      halationExcess(texture(u_pass1Tex, vec2(clamp(uv.x - s2.x, minTapX, 1.0), uv.y)).rgb, thresh) +
      halationExcess(texture(u_pass1Tex, vec2(clamp(uv.x + s2.x, minTapX, 1.0), uv.y)).rgb, thresh) +
      halationExcess(texture(u_pass1Tex, vec2(uv.x, clamp(uv.y - s2.y, 0.0, 1.0))).rgb, thresh) +
      halationExcess(texture(u_pass1Tex, vec2(uv.x, clamp(uv.y + s2.y, 0.0, 1.0))).rgb, thresh) +
      halationExcess(texture(u_pass1Tex, vec2(clamp(uv.x - sd.x, minTapX, 1.0), clamp(uv.y - sd.y, 0.0, 1.0))).rgb, thresh) +
      halationExcess(texture(u_pass1Tex, vec2(clamp(uv.x + sd.x, minTapX, 1.0), clamp(uv.y - sd.y, 0.0, 1.0))).rgb, thresh) +
      halationExcess(texture(u_pass1Tex, vec2(clamp(uv.x - sd.x, minTapX, 1.0), clamp(uv.y + sd.y, 0.0, 1.0))).rgb, thresh) +
      halationExcess(texture(u_pass1Tex, vec2(clamp(uv.x + sd.x, minTapX, 1.0), clamp(uv.y + sd.y, 0.0, 1.0))).rgb, thresh)
    );
  }
  vec3 haloRgb = clamp(
    glow * vec3(1.0, 0.34, 0.08) * (amt * 0.85) +
    core * vec3(1.0, 0.82, 0.60) * (amt * 0.20),
    0.0, 1.0
  );
  return clamp(vec3(1.0) - (vec3(1.0) - rgb) * (vec3(1.0) - haloRgb), 0.0, 1.0);
}
#endif
${SPLIT_BEFORE_FUNCTIONS_GLSL}`;

export const SPATIAL_PASS_DENOISE_STAGE_GLSL = `  // Stage F.25 — Noise Reduction (BT.601 YCbCr Color NR + Rec.709 Bilateral / Lazy D1 Patch-NLM Night NR)
  if (u_skipDenoise == 0 && (u_nrColor > 0.0001 || u_nrLuminance > 0.0001)) {
    vec2 nrStepX = vec2(u_nrRadius * u_fboTexelSize.x, 0.0);
    vec2 nrStepY = vec2(0.0, u_nrRadius * u_fboTexelSize.y);
    vec3 nrL = texture(u_pass1Tex, vec2(max(minTapX, v_fboUv.x - nrStepX.x), v_fboUv.y)).rgb;
    vec3 nrR = texture(u_pass1Tex, vec2(min(1.0, v_fboUv.x + nrStepX.x), v_fboUv.y)).rgb;
    vec3 nrU = texture(u_pass1Tex, vec2(v_fboUv.x, min(1.0, v_fboUv.y + nrStepY.y))).rgb;
    vec3 nrD = texture(u_pass1Tex, vec2(v_fboUv.x, max(0.0, v_fboUv.y - nrStepY.y))).rgb;

#ifdef ENABLE_NIGHT_DENOISE
    if (u_nrNightMode == 1) {
      // v0.34.0 Parity — Star/Edge-Protected 3-Scale Adaptive YCbCr Chroma + Shadow-Adaptive Patch-NLM Night Denoise
      vec2 step1 = vec2(nrStepX.x, nrStepY.y);
      float detailN = clamp(u_nrDetail / 100.0, 0.0, 1.0);
      float smoothN = clamp(u_nrSmoothness / 100.0, 0.0, 1.0);

      if (u_nrColor > 0.0001) {
        float r2 = max(3.0, floor(u_nrRadius * (2.2 + u_nrSmoothness / 28.0) + 0.5));
        float r3 = clamp(floor(max(r2 + 4.0, 14.0 + 8.0 * smoothN) + 0.5), 14.0, 22.0);
        vec2 step2C = r2 * u_fboTexelSize;
        vec2 step3C = r3 * u_fboTexelSize;

        float y0 = 0.299 * rgb.r + 0.587 * rgb.g + 0.114 * rgb.b;
        vec2 ccCur = rgbToCbCr(rgb), cc0 = rgbToCbCr(pass1Rgb);
        float yP = 0.299 * pass1Rgb.r + 0.587 * pass1Rgb.g + 0.114 * pass1Rgb.b;
        float sigmaY = 0.03 + 0.085 * sqrt(max(yP, 0.0));
        float invChromaLumSq = 1.0 / (sigmaY * sigmaY);
        float wSp1Scale = 0.70 - 0.35 * smoothN;
        float wSp2Scale = 0.60 + 0.30 * smoothN;
        float wSp3Scale = 0.45 + 0.75 * smoothN;
        float sumCb = cc0.x, sumCr = cc0.y, sumW = 1.0;

        const vec2 chromaDirs[8] = vec2[8](
          vec2(-1.0,  0.0), vec2( 1.0,  0.0), vec2( 0.0,  1.0), vec2( 0.0, -1.0),
          vec2(-1.0,  1.0), vec2( 1.0,  1.0), vec2(-1.0, -1.0), vec2( 1.0, -1.0)
        );
        for (int k = 0; k < 8; k++) {
          float dirDistSq = dot(chromaDirs[k], chromaDirs[k]);
          float g1 = wSp1Scale * exp(-0.125 * dirDistSq);
          float g2 = wSp2Scale * exp(-0.20 * dirDistSq);
          float g3 = wSp3Scale * exp(-0.25 * dirDistSq);

          vec3 q1 = texture(u_pass1Tex, clampNrUv(v_fboUv + chromaDirs[k] * step1, minTapX)).rgb;
          float dy1 = (0.299 * q1.r + 0.587 * q1.g + 0.114 * q1.b) - yP;
          float w1 = g1 * exp(-(dy1 * dy1) * invChromaLumSq);
          vec2 cc1 = rgbToCbCr(q1); sumCb += w1 * cc1.x; sumCr += w1 * cc1.y; sumW += w1;

          vec3 q2 = texture(u_pass1Tex, clampNrUv(v_fboUv + chromaDirs[k] * step2C, minTapX)).rgb;
          float dy2 = (0.299 * q2.r + 0.587 * q2.g + 0.114 * q2.b) - yP;
          float w2 = g2 * exp(-(dy2 * dy2) * invChromaLumSq);
          vec2 cc2 = rgbToCbCr(q2); sumCb += w2 * cc2.x; sumCr += w2 * cc2.y; sumW += w2;

          vec3 q3 = texture(u_pass1Tex, clampNrUv(v_fboUv + chromaDirs[k] * step3C, minTapX)).rgb;
          float dy3 = (0.299 * q3.r + 0.587 * q3.g + 0.114 * q3.b) - yP;
          float w3 = g3 * exp(-(dy3 * dy3) * invChromaLumSq);
          vec2 cc3 = rgbToCbCr(q3); sumCb += w3 * cc3.x; sumCr += w3 * cc3.y; sumW += w3;
        }
        float blendC = clamp((u_nrColor / 100.0) * (0.88 + 0.11 * smoothN), 0.0, 0.99);
        vec2 nextCc = ccCur + (vec2(sumCb, sumCr) / sumW - cc0) * blendC;
        rgb = clamp(vec3(y0 + 1.402 * nextCc.y, y0 - 0.344136 * nextCc.x - 0.714136 * nextCc.y, y0 + 1.772 * nextCc.x), 0.0, 1.0);
      }

      if (u_nrLuminance > 0.0001) {
        float lumC = 0.2126 * pass1Rgb.r + 0.7152 * pass1Rgb.g + 0.0722 * pass1Rgb.b;
        float protect = computeStarEdgeProtect(v_fboUv, lumC, step1, detailN, minTapX);

        // Center 5-tap cross-patch luminances
        float cL = 0.2126 * nrL.r + 0.7152 * nrL.g + 0.0722 * nrL.b;
        float cR = 0.2126 * nrR.r + 0.7152 * nrR.g + 0.0722 * nrR.b;
        float cU = 0.2126 * nrU.r + 0.7152 * nrU.g + 0.0722 * nrU.b;
        float cD = 0.2126 * nrD.r + 0.7152 * nrD.g + 0.0722 * nrD.b;

        float h = (0.03 + (u_nrLuminance / 100.0) * 0.16) * (1.30 - detailN * 0.70);
        // Monotonic smoothstep (edge0 < edge1 per GLSL ES 3.00 spec) for deep-shadow bandwidth boost
        float shadowBoost = 1.0 + 0.45 * (1.0 - smoothstep(0.05, 0.35, lumC));
        h *= shadowBoost;
        float invH2 = 1.0 / max(h * h, 0.00001);

        // 8 radial candidate offsets x 5-tap cross-patch (40 taps) Patch-NLM
        const vec2 nlmOffsets[8] = vec2[8](
          vec2(-1.0,  1.0), vec2( 1.0,  1.0), vec2(-1.0, -1.0), vec2( 1.0, -1.0),
          vec2(-2.0,  0.0), vec2( 2.0,  0.0), vec2( 0.0,  2.0), vec2( 0.0, -2.0)
        );
        float sumY = lumC;
        float sumWL = 1.0;

        for (int k = 0; k < 8; k++) {
          vec2 qUv = v_fboUv + nlmOffsets[k] * step1;
          float q0 = samplePass1Lum(qUv, minTapX);
          float qL = samplePass1Lum(qUv - nrStepX, minTapX);
          float qR = samplePass1Lum(qUv + nrStepX, minTapX);
          float qU = samplePass1Lum(qUv + nrStepY, minTapX);
          float qD = samplePass1Lum(qUv - nrStepY, minTapX);

          float d0 = lumC - q0;
          float dL = cL - qL;
          float dR = cR - qR;
          float dU = cU - qU;
          float dD = cD - qD;
          float patchDist2 = 0.2 * (d0 * d0 + dL * dL + dR * dR + dU * dU + dD * dD);
          float wQ = exp(-patchDist2 * invH2);
          sumY += wQ * q0;
          sumWL += wQ;
        }

        float yNlm = sumY / sumWL;
        float effectiveBlend = clamp((u_nrLuminance / 100.0) * 0.94 * (1.0 - 0.90 * protect), 0.0, 0.95);
        float dY = (yNlm - lumC) * effectiveBlend;
        rgb = clamp(rgb + vec3(dY), 0.0, 1.0);
      }
    } else
#endif
    {
      if (u_nrColor > 0.0001) {
        float y0 = 0.299 * rgb.r + 0.587 * rgb.g + 0.114 * rgb.b;
        vec2 ccCur = rgbToCbCr(rgb);
        vec2 cc0 = rgbToCbCr(pass1Rgb);
        vec2 avgCc = 0.2 * (cc0 + rgbToCbCr(nrL) + rgbToCbCr(nrR) + rgbToCbCr(nrU) + rgbToCbCr(nrD));
        vec2 nextCc = ccCur + (avgCc - cc0) * ((u_nrColor / 100.0) * 0.85);
        rgb = clamp(vec3(
          y0 + 1.402 * nextCc.y,
          y0 - 0.344136 * nextCc.x - 0.714136 * nextCc.y,
          y0 + 1.772 * nextCc.x
        ), 0.0, 1.0);
      }

      if (u_nrLuminance > 0.0001) {
        float sigmaR = 0.03 + (u_nrLuminance / 100.0) * 0.18;
        float invSigmaRSq = 1.0 / (sigmaR * sigmaR);
        float lum0 = 0.2126 * pass1Rgb.r + 0.7152 * pass1Rgb.g + 0.0722 * pass1Rgb.b;
        float dL = (0.2126 * nrL.r + 0.7152 * nrL.g + 0.0722 * nrL.b) - lum0;
        float dR = (0.2126 * nrR.r + 0.7152 * nrR.g + 0.0722 * nrR.b) - lum0;
        float dU = (0.2126 * nrU.r + 0.7152 * nrU.g + 0.0722 * nrU.b) - lum0;
        float dD = (0.2126 * nrD.r + 0.7152 * nrD.g + 0.0722 * nrD.b) - lum0;
        float wL = exp(-(dL * dL) * invSigmaRSq), wR = exp(-(dR * dR) * invSigmaRSq);
        float wU = exp(-(dU * dU) * invSigmaRSq), wD = exp(-(dD * dD) * invSigmaRSq);
        vec3 bilateralRgb = (pass1Rgb + wL * nrL + wR * nrR + wU * nrU + wD * nrD) / (1.0 + wL + wR + wU + wD);
        rgb = clamp(rgb + (bilateralRgb - pass1Rgb) * ((u_nrLuminance / 100.0) * 0.85), 0.0, 1.0);
      }
    }
  }`;

export const SPATIAL_PASS_MASK_STAGE_GLSL = `#ifdef ENABLE_MASKS
  // Stage F.28 (v0.84.0) — Multi-Mask Local Adjustments BEFORE Sharpness & Film Grain!
  // Evaluates mask alpha against stable post-denoise preMaskRgb and uses linear-light tone math.
  float overlayAlpha = 0.0;
  if (u_maskCount > 0) {
    vec3 preMaskRgb = rgb;
    bool hasMaskTexBlurs = false;
    vec3 maskTexB1 = pass1Rgb;
    vec3 maskTexB2 = pass1Rgb;
    for (int i = 0; i < MAX_MASKS; i++) {
      if (i >= u_maskCount) break;

      vec4 meta = u_maskMeta[i];
      float alpha = evalMaskAlpha(meta, u_maskGeom[i], postCropUv, preMaskRgb, u_maskIntersectB[i].z, i);
      if (alpha > 0.001) {
        alpha *= evalMaskIntersectAlpha(u_maskIntersectA[i], u_maskIntersectB[i], preMaskRgb);
      }
      alpha *= clamp(u_maskIntersectB[i].y, 0.0, 1.0);

      if (u_showMaskOverlay == 1 && i == u_activeMaskIndex) {
        overlayAlpha = alpha;
      }

      if (alpha <= 0.001) continue;

      vec4 adj0 = u_maskAdj0[i]; // (exposure, contrast, highlights, shadows)
      vec4 adj1 = u_maskAdj1[i]; // (temperature, tint, saturation, clarity)
      vec4 adj2 = u_maskAdj2[i]; // (whites, blacks, texture, dehaze)
      vec4 adj3 = u_maskAdj3[i]; // (vibrance, denoise, hueShift, 0)
      float mSharp = u_maskSharpness[i];

      vec3 adj = rgb;

      // 0. Local Bilateral Denoise (runs first so local Exposure/Clarity never amplify sensor noise)
      if (adj3.y > 0.0001) {
        float sigmaR = 0.035 + (adj3.y / 100.0) * 0.18;
        float invSigSq = 1.0 / (sigmaR * sigmaR);
        vec2 nrStepX = vec2(u_nrRadius * u_fboTexelSize.x, 0.0);
        vec2 nrStepY = vec2(0.0, u_nrRadius * u_fboTexelSize.y);
        vec3 nL = texture(u_pass1Tex, vec2(max(minTapX, v_fboUv.x - nrStepX.x), v_fboUv.y)).rgb;
        vec3 nR = texture(u_pass1Tex, vec2(min(1.0, v_fboUv.x + nrStepX.x), v_fboUv.y)).rgb;
        vec3 nU = texture(u_pass1Tex, vec2(v_fboUv.x, min(1.0, v_fboUv.y + nrStepY.y))).rgb;
        vec3 nD = texture(u_pass1Tex, vec2(v_fboUv.x, max(0.0, v_fboUv.y - nrStepY.y))).rgb;
        float lum0 = dot(pass1Rgb, vec3(0.2126, 0.7152, 0.0722));
        float dL = dot(nL, vec3(0.2126, 0.7152, 0.0722)) - lum0;
        float dR = dot(nR, vec3(0.2126, 0.7152, 0.0722)) - lum0;
        float dU = dot(nU, vec3(0.2126, 0.7152, 0.0722)) - lum0;
        float dD = dot(nD, vec3(0.2126, 0.7152, 0.0722)) - lum0;
        float wL = exp(-(dL * dL) * invSigSq), wR = exp(-(dR * dR) * invSigSq);
        float wU = exp(-(dU * dU) * invSigSq), wD = exp(-(dD * dD) * invSigSq);
        vec3 bilatRgb = (pass1Rgb + wL * nL + wR * nR + wU * nU + wD * nD) / (1.0 + wL + wR + wU + wD);
        adj = clamp(adj + (bilatRgb - pass1Rgb) * ((adj3.y / 100.0) * 0.88), 0.0, 1.0);
      }

      // 1-2. Tone & WB Core:
      //   v2: Linear-Light Luminance-Conserving WB -> Linear EV Exposure -> White-Point-Anchored Log2 Highlights +
      //       Perceptual-Toe Shadows -> Decoupled Whites/Blacks -> 18%-Gray Log S-Curve Contrast -> Filmic Rolloff
      //   v1: Legacy sRGB WB -> gamma-2.2 Exposure -> Contrast -> Highlights/Shadows/Whites/Blacks
      bool hasWb = abs(adj1.x) > 0.0001 || abs(adj1.y) > 0.0001;
      bool hasTone = hasWb || abs(adj0.x) > 0.0001 || abs(adj0.y) > 0.0001 || abs(adj0.z) > 0.0001
        || abs(adj0.w) > 0.0001 || abs(adj2.x) > 0.0001 || abs(adj2.y) > 0.0001;
      if (hasTone) {
        if (u_processVersion >= 2) {
          vec3 lin = maskSrgbToLinear(adj);
          float wbMaxGain = 1.0;
          if (hasWb) {
            float mt = adj1.x / 100.0;
            float mg = adj1.y / 100.0;
            vec3 wbG = vec3(exp2(mt * 0.42 + mg * 0.08), exp2(-mg * 0.32), exp2(-mt * 0.42 + mg * 0.08));
            float wbNorm = 1.0 / max(1e-5, dot(wbG, vec3(0.2126, 0.7152, 0.0722)));
            vec3 wbScaled = wbG * wbNorm;
            wbMaxGain = max(wbScaled.r, max(wbScaled.g, wbScaled.b));
            lin = max(vec3(0.0), lin * wbScaled);
          }
          if (abs(adj0.x) > 0.0001) lin *= exp2(adj0.x);
          if (abs(adj0.z) > 0.0001 || abs(adj0.w) > 0.0001) {
            float Y = max(dot(lin, vec3(0.2126, 0.7152, 0.0722)), 1e-6);
            float gainH = 1.0;
            if (adj0.z < -0.0001) {
              float ev = log2(Y);
              float wHSdr = smoothstep(-2.8, -0.35, ev) * (1.0 - 0.62 * smoothstep(-0.38, 0.08, ev));
              float wHHdr = smoothstep(-0.35, 2.2, ev);
              gainH = exp2((adj0.z / 100.0) * 1.05 * max(wHSdr, wHHdr));
            } else if (adj0.z > 0.0001) {
              gainH = exp2((adj0.z / 100.0) * 0.90 * smoothstep(-2.8, 0.0, log2(Y)));
            }
            float gainS = 1.0;
            if (abs(adj0.w) > 0.0001) {
              float pL = maskLinearToSrgbCh(min(Y, 1.0));
              float wS = (1.0 - smoothstep(0.0, 0.56, pL)) * smoothstep(0.0, 0.14, pL);
              gainS = exp2((adj0.w / 100.0) * 1.35 * wS);
            }
            lin *= gainH * gainS;
          }
          if (abs(adj2.x) > 0.0001 || abs(adj2.y) > 0.0001) {
            float Y2 = max(dot(lin, vec3(0.2126, 0.7152, 0.0722)), 1e-6);
            float whiteMask = smoothstep(0.15, 0.65, Y2);
            float gainW = (abs(adj2.x) > 0.0001) ? exp2((adj2.x / 100.0) * 1.1 * whiteMask) : 1.0;
            float blackBase = clamp(1.0 - Y2 / 0.18, 0.0, 1.0);
            float blackOff = (adj2.y / 100.0) * 0.045 * blackBase * blackBase;
            lin = max(lin * gainW + vec3(blackOff), vec3(0.0));
          }
          if (abs(adj0.y) > 0.0001) {
            float yc = dot(lin, vec3(0.2126, 0.7152, 0.0722));
            if (yc > 1e-6) {
              float cPow = (adj0.y >= 0.0) ? (1.0 + (adj0.y / 100.0) * 0.65) : (1.0 / (1.0 + (-adj0.y / 100.0) * 0.55));
              float yOut = 0.18 * pow(yc / 0.18, cPow);
              lin *= yOut / yc;
            }
          }
          float expPos = (adj0.x > 0.0) ? exp2(adj0.x) : 1.0;
          float whitePos = (adj2.x > 0.0) ? exp2((adj2.x / 100.0) * 1.1) : 1.0;
          float contrastPos = (adj0.y > 0.0) ? (0.18 * pow(1.0 / 0.18, 1.0 + (adj0.y / 100.0) * 0.65)) : 1.0;
          float hdrHeadroom = clamp(wbMaxGain * expPos * whitePos * contrastPos, 1.0, 4.0);
          float peak = max(lin.r, max(lin.g, lin.b));
          if (hdrHeadroom > 1.0001 && peak > 0.72) {
            float wSpan = max(hdrHeadroom - 0.72, 0.28);
            float aCoef = 1.0 - 0.28 / wSpan;
            float u = peak - 0.72;
            float peakOut = min(1.0, 0.72 + (0.28 * u) / (0.28 + aCoef * u));
            lin *= peakOut / peak;
            if (peak > 1.0) {
              lin = mix(lin, vec3(peakOut), smoothstep(1.0, 3.5, peak) * 0.55);
            }
          }
          adj = maskLinearToSrgb(lin);
        } else {
          if (hasWb) {
            float t = adj1.x / 100.0, gShift = adj1.y / 100.0;
            adj *= vec3(1.0 + t * 0.25 + gShift * 0.05, 1.0 - gShift * 0.20, 1.0 - t * 0.25 + gShift * 0.05);
          }
          if (abs(adj0.x) > 0.0001) adj = max(adj, vec3(0.0)) * exp2(adj0.x / 2.2);
          adj = clamp(adj, 0.0, 1.0);
          if (abs(adj0.y) > 0.0001) adj = clamp((adj - 0.5) * (1.0 + adj0.y / 200.0) + 0.5, 0.0, 1.0);
          if (abs(adj0.z) > 0.0001 || abs(adj0.w) > 0.0001 || abs(adj2.x) > 0.0001 || abs(adj2.y) > 0.0001) {
            float lumM = dot(adj, vec3(0.2126, 0.7152, 0.0722));
            float omlM = 1.0 - lumM;
            float bb = clamp(1.0 - lumM * 2.0, 0.0, 1.0);
            float wb = clamp((lumM - 0.5) * 2.0, 0.0, 1.0);
            adj = clamp(adj + vec3(
              (adj0.w / 100.0) * 0.45 * omlM * omlM +
              (adj0.z / 100.0) * 0.45 * lumM * lumM +
              (adj2.y / 100.0) * 0.35 * bb * bb +
              (adj2.x / 100.0) * 0.35 * wb * wb
            ), 0.0, 1.0);
          }
        }
      }

      // 3. Local Atmospheric Dehaze
      if (abs(adj2.w) > 0.0001) {
        if (!hasBlurClarity) { blurClarity = sampleCrossBlur(v_fboUv, u_clarityRadius * u_fboTexelSize, minTapX); hasBlurClarity = true; }
        float dh = adj2.w / 100.0;
        float minC = min(adj.r, min(adj.g, adj.b));
        float minB = min(blurClarity.r, min(blurClarity.g, blurClarity.b));
        float jDark = mix(minC, minB, 0.35);
        if (dh > 0.0) {
          float atmA = 0.96;
          float t = clamp(1.0 - 0.72 * dh * (jDark / atmA), 0.24, 1.0);
          vec3 rec = clamp((adj - atmA) / t + atmA, 0.0, 1.0);
          adj = clamp(mix(vec3(dot(rec, vec3(0.2126, 0.7152, 0.0722))), rec, 1.0 + dh * 0.16), 0.0, 1.0);
        } else {
          adj = clamp(mix(adj, vec3(0.94), clamp(-dh * 0.65 * (0.45 + 0.55 * (1.0 - jDark)), 0.0, 0.72)), 0.0, 1.0);
        }
      }

      // 4. Smooth Local Hue Shift (-180..180 deg)
      if (abs(adj3.z) > 0.0001) {
        adj = maskRotateHueSrgb(adj, adj3.z);
      }

      // 5. Skin-Tone Protected Local Vibrance
      if (abs(adj3.x) > 0.0001) {
        adj = maskApplyVibrance(adj, adj3.x / 100.0);
      }

      // 6. Saturation
      if (abs(adj1.z) > 0.0001) {
        float lumSat = dot(adj, vec3(0.2126, 0.7152, 0.0722));
        adj = clamp(mix(vec3(lumSat), adj, 1.0 + adj1.z / 100.0), 0.0, 1.0);
      }

      // 7. Local Texture (medium-frequency band-pass on post-denoise u_pass1Tex)
      if (abs(adj2.z) > 0.0001) {
        if (!hasMaskTexBlurs) {
          maskTexB1 = (2.0 * pass1Rgb + 4.0 * sampleCrossBlur(v_fboUv, u_textureR1 * u_fboTexelSize, minTapX)) / 6.0;
          maskTexB2 = (2.0 * pass1Rgb + 4.0 * sampleCrossBlur(v_fboUv, u_textureR2 * u_fboTexelSize, minTapX)) / 6.0;
          hasMaskTexBlurs = true;
        }
        vec3 bandPass = clamp(maskTexB1 - maskTexB2, vec3(-0.18), vec3(0.18));
        float dL = abs(dot(bandPass, vec3(0.2126, 0.7152, 0.0722)));
        float edgeStop = exp(-(dL / 0.22) * (dL / 0.22));
        adj = clamp(adj + bandPass * (adj2.z / 100.0) * 1.60 * edgeStop, 0.0, 1.0);
      }

      // 8. Local Clarity (post-denoise u_pass1Tex)
      if (abs(adj1.w) > 0.0001) {
        if (!hasBlurClarity) { blurClarity = sampleCrossBlur(v_fboUv, u_clarityRadius * u_fboTexelSize, minTapX); hasBlurClarity = true; }
        float lumMC = dot(adj, vec3(0.2126, 0.7152, 0.0722));
        adj = clamp(adj + (pass1Rgb - blurClarity) * (adj1.w / 100.0) * 0.85 * (4.0 * lumMC * (1.0 - lumMC)), 0.0, 1.0);
      }

      // 9. Local Sharpness (post-denoise u_pass1Tex)
      if (mSharp > 0.0001) {
        if (!hasBlur1px) { blur1px = sampleCrossBlur(v_fboUv, sharpRadius * u_fboTexelSize, minTapX); hasBlur1px = true; }
        adj = clamp(adj + (pass1Rgb - blur1px) * (mSharp / 100.0) * 1.2, 0.0, 1.0);
      }
      rgb = mix(rgb, clamp(adj, 0.0, 1.0), alpha);
    }
  }
#endif`;

export const SPATIAL_PASS_MASK_OVERLAY_GLSL = `#ifdef ENABLE_MASKS
  // Stage G.1 — Display-Only Ruby-Red Mask Overlay (Preview ONLY; always 0 during Histogram FBO & export)
  if (u_showMaskOverlay == 1 && overlayAlpha > 0.001) {
    rgb = mix(rgb, vec3(0.90, 0.18, 0.18), 0.55 * overlayAlpha);
  }
#endif`;
