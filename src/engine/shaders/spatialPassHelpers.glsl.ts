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

float evalMaskAlpha(vec4 meta, vec4 geom, vec2 uv, vec3 rgb) {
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
    rawAlpha = 1.0 - smoothstep(inner, 1.0, dist);
  } else if (maskType < 2.5) {
    // Luminance Range: normalized Rec.709 luminance
    rawAlpha = evalLuminanceRangeAlpha(geom.x, geom.y, feather, rgb);
  } else if (maskType < 3.5) {
    // Color Range (type == 3): exact Spec §3.1 HSV circular hue + saturation-gated smoothstep
    rawAlpha = evalColorRangeAlpha(geom.x * 360.0, geom.z * 90.0, geom.y, geom.w * 100.0, rgb);
  }
#ifdef ENABLE_BRUSH_MASK
  else {
    // Freehand Capsule-SDF Brush Mask (type == 4, ARCH-047 Spec §3.2)
    int startIdx = int(geom.x + 0.5);
    int endIdx = min(startIdx + int(geom.y + 0.5), min(u_brushStrokeCount, MAX_BRUSH_STROKES));
    float aspect = max(u_brushAspect, 0.0001);
    vec2 p = vec2(uv.x * aspect, uv.y);
    float acc = 0.0;
    for (int s = 0; s < MAX_BRUSH_STROKES; s++) {
      if (s < startIdx) continue;
      if (s >= endIdx) break;
      vec4 g = u_brushGeom[s], st = u_brushStyle[s];
      vec2 a = vec2(g.x * aspect, g.y), b = vec2(g.z * aspect, g.w);
      vec2 pa = p - a, ba = b - a;
      float h = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-6), 0.0, 1.0);
      float dist = length(pa - ba * h);
      float inner = st.x * clamp(1.0 - st.y / 100.0, 0.0, 0.999);
      float sa = (1.0 - smoothstep(inner, max(st.x, inner + 1e-4), dist)) * (st.z / 100.0);
      acc = (st.w < 0.5) ? clamp(acc + (1.0 - acc) * sa, 0.0, 1.0) : clamp(acc * (1.0 - sa), 0.0, 1.0);
    }
    rawAlpha = acc;
  }
#endif

  return (meta.z > 0.5) ? (1.0 - rawAlpha) : rawAlpha;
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
  vec2 fboSize = vec2(1.0) / max(u_fboTexelSize, vec2(1e-6));
  float starRingPx = clamp(floor(0.0008 * max(fboSize.x, fboSize.y) + 0.5), 2.0, 5.0);
  vec2 starRing = starRingPx * u_fboTexelSize;
  // Resolution-scaled outer ring (8 taps, r=2..5px) for Faint & Bright Point-Star protection
  float rL = samplePass1Lum(uv + vec2(-starRing.x, 0.0), minTapX), rR = samplePass1Lum(uv + vec2(starRing.x, 0.0), minTapX);
  float rU = samplePass1Lum(uv + vec2(0.0, starRing.y), minTapX), rD = samplePass1Lum(uv + vec2(0.0, -starRing.y), minTapX);
  float rTL = samplePass1Lum(uv + vec2(-starRing.x, starRing.y), minTapX), rTR = samplePass1Lum(uv + vec2(starRing.x, starRing.y), minTapX);
  float rBL = samplePass1Lum(uv + vec2(-starRing.x, -starRing.y), minTapX), rBR = samplePass1Lum(uv + vec2(starRing.x, -starRing.y), minTapX);
  float ringMean = 0.125 * (rL + rR + rU + rD + rTL + rTR + rBL + rBR);
  float peakExcess = max(0.0, lumC - ringMean);
  float starMask = (lumC > 0.12 && peakExcess > 0.06) ? smoothstep(0.06, 0.18, peakExcess) : 0.0;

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

// Bit-exact 32-bit integer hash matching TypeScript (Math.imul) and Rust (u32::wrapping_mul)
float hashGrainCoord(uint gx, uint gy) {
  uint h = gx * 374761393u + gy * 668265263u;
  h = (h ^ (h >> 13u)) * 1274126177u;
  h = h ^ (h >> 16u);
  return (float(h & 0x00FFFFFFu) / 16777216.0) * 2.0 - 1.0;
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
  vec2 fboSize = vec2(1.0) / max(texelSize, vec2(1e-6));
  float r1 = clamp(floor(0.003 * spread * max(fboSize.x, fboSize.y) + 0.5), 1.0, 8.0);
  float r2 = 2.0 * r1;
  float d2 = 0.707 * r2;
  vec2 s1 = r1 * texelSize, s2 = r2 * texelSize, sd = d2 * texelSize;
  float glow = 0.14 * (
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
  float core = halationExcess(rgb, thresh);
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
  if (u_nrColor > 0.0001 || u_nrLuminance > 0.0001) {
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
  // Stage F.5 — Multi-Mask Local Adjustments (fast-skip when u_maskCount == 0)
  float overlayAlpha = 0.0;
  if (u_maskCount > 0) {
    for (int i = 0; i < MAX_MASKS; i++) {
      if (i >= u_maskCount) break;

      vec4 meta = u_maskMeta[i];
      float alpha = evalMaskAlpha(meta, u_maskGeom[i], postCropUv, rgb);
      if (alpha > 0.001) {
        alpha *= evalMaskIntersectAlpha(u_maskIntersectA[i], u_maskIntersectB[i], rgb);
      }

      if (u_showMaskOverlay == 1 && i == u_activeMaskIndex) {
        overlayAlpha = alpha;
      }

      if (alpha <= 0.001) continue;

      vec4 adj0 = u_maskAdj0[i]; // (exposure, contrast, highlights, shadows)
      vec4 adj1 = u_maskAdj1[i]; // (temperature, tint, saturation, clarity)
      float mSharp = u_maskSharpness[i];

      vec3 adj = rgb;

      // White Balance (temperature, tint)
      if (abs(adj1.x) > 0.0001 || abs(adj1.y) > 0.0001) {
        float t = adj1.x / 100.0, gShift = adj1.y / 100.0;
        adj *= vec3(1.0 + t * 0.25 + gShift * 0.05, 1.0 - gShift * 0.20, 1.0 - t * 0.25 + gShift * 0.05);
      }
      // Exposure in gamma 2.2 space & Contrast
      if (abs(adj0.x) > 0.0001) adj = max(adj, vec3(0.0)) * exp2(adj0.x / 2.2);
      adj = clamp(adj, 0.0, 1.0);
      if (abs(adj0.y) > 0.0001) adj = clamp((adj - 0.5) * (1.0 + adj0.y / 200.0) + 0.5, 0.0, 1.0);
      // Highlights & Shadows
      if (abs(adj0.z) > 0.0001 || abs(adj0.w) > 0.0001) {
        float lumM = 0.2126 * adj.r + 0.7152 * adj.g + 0.0722 * adj.b;
        float omlM = 1.0 - lumM;
        adj = clamp(adj + vec3((adj0.w / 100.0) * 0.45 * omlM * omlM + (adj0.z / 100.0) * 0.45 * lumM * lumM), 0.0, 1.0);
      }
      // Saturation
      if (abs(adj1.z) > 0.0001) {
        float lumSat = 0.2126 * adj.r + 0.7152 * adj.g + 0.0722 * adj.b;
        adj = clamp(mix(vec3(lumSat), adj, 1.0 + adj1.z / 100.0), 0.0, 1.0);
      }
      // Local Clarity
      if (abs(adj1.w) > 0.0001) {
        if (!hasBlurClarity) { blurClarity = sampleCrossBlur(v_fboUv, u_clarityRadius * u_fboTexelSize, minTapX); hasBlurClarity = true; }
        float lumMC = 0.2126 * adj.r + 0.7152 * adj.g + 0.0722 * adj.b;
        adj = clamp(adj + (pass1Rgb - blurClarity) * (adj1.w / 100.0) * 0.85 * (4.0 * lumMC * (1.0 - lumMC)), 0.0, 1.0);
      }
      // Local Sharpness
      if (mSharp > 0.0001) {
        if (!hasBlur1px) { blur1px = sampleCrossBlur(v_fboUv, sharpRadius * u_fboTexelSize, minTapX); hasBlur1px = true; }
        adj = clamp(adj + (pass1Rgb - blur1px) * (mSharp / 100.0) * 1.2, 0.0, 1.0);
      }
      rgb = mix(rgb, clamp(adj, 0.0, 1.0), alpha);
    }
  }

  // Stage G.1 — Display-Only Ruby-Red Mask Overlay (Preview ONLY; always 0 during Histogram FBO & export)
  if (u_showMaskOverlay == 1 && overlayAlpha > 0.001) {
    rgb = mix(rgb, vec3(0.90, 0.18, 0.18), 0.55 * overlayAlpha);
  }
#endif`;
