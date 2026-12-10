import type { SplitOrientation } from "../../types/darkknight";
import { LUT3D_APPLY_GLSL, LUT3D_UNIFORMS_GLSL } from "./lut3dSnippet.glsl";
import { MASK_INTERSECT_UNIFORMS_GLSL } from "./maskIntersectGlsl";
import {
  SPATIAL_PASS_DENOISE_STAGE_GLSL,
  SPATIAL_PASS_HELPER_FUNCTIONS_GLSL,
  SPATIAL_PASS_MASK_OVERLAY_GLSL,
  SPATIAL_PASS_MASK_STAGE_GLSL,
} from "./spatialPassHelpers.glsl";
import { SPLIT_BEFORE_UNIFORMS_GLSL } from "./splitBeforeGlsl";

/**
 * Pass 2 Fragment Shader (ARCH-001 2-Pass FBO Pipeline + Sprint 5 Local Masking)
 *
 * Samples the Pass 1 FBO texture directly onto the screen canvas OR the
 * dedicated 160x120 unclipped Histogram FBO:
 *   Stage E.2: Spatial Clarity (4-tap cross on Pass 1 FBO — zero color-stage overdraw!)
 *   Stage F:   Post-Crop Vignette
 *   Stage F.2: Color Grading / Split Toning (with CPU-precomputed tint RGB uniforms)
 *   Stage F.3: Spatial Sharpness (4-tap 1px unsharp mask on Pass 1 FBO)
 *   Stage F.4: Deterministic Film Grain
 *   Stage F.5: Multi-Mask Local Adjustments (up to 8 Linear / Radial / Luminance layers)
 *   Stage G.1: Display-Only Ruby-Red Mask Overlay (0 during Histogram FBO & export)
 *   Stage G.2: Display-Only Shadow/Highlight Clipping Overlays (0 during Histogram FBO & export)
 */
const SPATIAL_DISPLAY_PASS_BASE_SHADER_SOURCE = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;

#define MAX_MASKS 8

in vec2 v_fboUv;
in vec2 v_outUv;
out vec4 fragColor;

uniform sampler2D u_pass1Tex;
// Optional tiled export UV remaps (default 0,0,0,0 -> exact full-frame identity)
uniform vec4 u_tileFboRect;
uniform vec4 u_tileOutRect;

// Before / Split / Process Version / Output Dither
uniform int u_processVersion;
uniform int u_ditherEnabled;
uniform int u_showBefore;
uniform float u_splitX;
${SPLIT_BEFORE_UNIFORMS_GLSL}

// Crop metadata (for post-crop Vignette & Masks during Crop Mode)
uniform vec4 u_cropRect;
uniform int u_applyCrop;

// Spatial tap dimensions in Pass 1 FBO UV space
uniform vec2 u_fboTexelSize;
uniform float u_texture;
uniform float u_textureR1;
uniform float u_textureR2;
uniform float u_clarity;
uniform float u_clarityRadius;
uniform float u_vignette;
#ifdef ENABLE_DCP_DEHAZE
uniform float u_dcpDehaze;
uniform float u_dcpRadius;
#endif

// 3-Way Color Grading (CPU-precomputed tint RGB uniforms -> zero per-pixel hslToRgb!)
uniform vec3 u_splitHighlightTint;
uniform float u_splitHighlightSat;
uniform vec3 u_splitMidtoneTint;
uniform float u_splitMidtoneSat;
uniform vec3 u_splitShadowTint;
uniform float u_splitShadowSat;
uniform float u_splitBalance;
uniform float u_splitShadowLum;
uniform float u_splitMidtoneLum;
uniform float u_splitHighlightLum;
uniform float u_splitBlending;
${LUT3D_UNIFORMS_GLSL}
#ifdef ENABLE_HALATION
uniform float u_halationAmount;
uniform float u_halationThreshold;
uniform float u_halationSpread;
#endif

// Noise Reduction (Stage F.25: Color NR, Bilateral Luminance NR & Sprint 10 Night Denoise)
uniform float u_nrLuminance;
uniform float u_nrColor;
uniform float u_nrRadius;
uniform float u_nrDetail;
uniform float u_nrSmoothness;
uniform int u_nrNightMode;
uniform int u_skipDenoise;

// Sharpness & Film Grain
uniform float u_sharpness;
uniform float u_grainAmount;
uniform float u_grainSize;
uniform vec2 u_outputSize;

#ifdef ENABLE_MASKS
// Stage F.5: Multi-Mask Local Adjustments (up to 8 layers)
uniform int u_maskCount;
uniform int u_showMaskOverlay;
uniform int u_activeMaskIndex;
uniform vec4 u_maskMeta[MAX_MASKS];      // (type: 0=lin 1=rad 2=lum 3=colorRange 4=atlas(brush/alphaMap), enabled, inverted, feather)
uniform vec4 u_maskGeom[MAX_MASKS];      // lin/rad/lum/col or atlas:(slotIdx,0,0,0)
uniform vec4 u_maskAdj0[MAX_MASKS];      // (exposure, contrast, highlights, shadows)
uniform vec4 u_maskAdj1[MAX_MASKS];      // (temperature, tint, saturation, clarity)
uniform vec4 u_maskAdj2[MAX_MASKS];      // (whites, blacks, texture, dehaze)
uniform vec4 u_maskAdj3[MAX_MASKS];      // (vibrance, denoise, hueShift, 0)
uniform float u_maskSharpness[MAX_MASKS];
${MASK_INTERSECT_UNIFORMS_GLSL}
#ifdef ENABLE_BRUSH_MASK
// 2x4 tiled high-res R8 GPU Mask Atlas (8x 1024x1024 tiles, 512x512 fallback) for O(1) Brush, AI AlphaMap & Composable Sub-Masks
uniform sampler2D u_maskAtlasTex;
#endif
#endif

// Stage G: Display-Only Clipping Overlays & Sprint 10 Alt-Drag Threshold Mask
uniform int u_showShadowClipping;
uniform int u_showHighlightClipping;
uniform int u_clippingThresholdMode; // 0 = off, 1 = highlights (Alt-drag), 2 = shadows (Alt-drag)
#ifdef ENABLE_SOFT_PROOF
uniform int u_softProofMode;
#endif

${SPATIAL_PASS_HELPER_FUNCTIONS_GLSL}

void main() {
  vec2 fboUv = (u_tileFboRect.z > 0.0) ? (u_tileFboRect.xy + v_fboUv * u_tileFboRect.zw) : v_fboUv;
  vec2 outUv = (u_tileOutRect.z > 0.0) ? (u_tileOutRect.xy + v_outUv * u_tileOutRect.zw) : v_outUv;
  if (u_showBefore == 1) {
    fragColor = vec4(clamp(texture(u_pass1Tex, fboUv).rgb, 0.0, 1.0), 1.0);
    return;
  }
  if (u_splitX >= 0.0) {
    bool isBeforeSide = (u_splitOrientation == 1) ? (outUv.y < u_splitX) : (outUv.x < u_splitX);
    if (isBeforeSide) {
      fragColor = vec4(clamp(texture(u_sourceTex, mapSplitBeforeUv(outUv)).rgb, 0.0, 1.0), 1.0);
      return;
    }
  }
  vec3 pass1Rgb = texture(u_pass1Tex, fboUv).rgb;
  vec3 rgb = pass1Rgb;
  float minTapX = 0.0;
  bool hasBlurClarity = false;
  vec3 blurClarity = pass1Rgb;
  bool hasBlur1px = false;
  vec3 blur1px = pass1Rgb;

#ifdef ENABLE_DCP_DEHAZE
  // Stage E.1 (v2 / v0.82.0) — Edge-Preserving Guided 13-Tap Soft-Min DCP Atmospheric Dehaze
  if (abs(u_dcpDehaze) > 0.0001) {
    const vec3 dcpDisc[12] = vec3[12](
      vec3(-0.5, 0.0, 0.77880078), vec3(0.5, 0.0, 0.77880078),
      vec3(0.0, -0.5, 0.77880078), vec3(0.0, 0.5, 0.77880078),
      vec3(-0.5, -0.5, 0.60653066), vec3(0.5, -0.5, 0.60653066),
      vec3(-0.5, 0.5, 0.60653066), vec3(0.5, 0.5, 0.60653066),
      vec3(-1.0, 0.0, 0.36787944), vec3(1.0, 0.0, 0.36787944),
      vec3(0.0, -1.0, 0.36787944), vec3(0.0, 1.0, 0.36787944)
    );
    vec2 dStep = u_dcpRadius * u_fboTexelSize;
    float lumD = dot(rgb, vec3(0.2126, 0.7152, 0.0722));
    float mc = min(rgb.r, min(rgb.g, rgb.b));
    float maxC = max(rgb.r, max(rgb.g, rgb.b));
    float sumW = 1.0, sumM = mc, sumSoftW = 1.0, sumSoftM = mc, sumHiW = 1.0, sumHi = maxC;
    for (int k = 0; k < 12; k++) {
      vec2 qUv = vec2(clamp(fboUv.x + dcpDisc[k].x * dStep.x, minTapX, 1.0), clamp(fboUv.y + dcpDisc[k].y * dStep.y, 0.0, 1.0));
      vec3 q = texture(u_pass1Tex, qUv).rgb;
      float dL = dot(q, vec3(0.2126, 0.7152, 0.0722)) - lumD;
      float w = dcpDisc[k].z * exp(-(dL * dL) / (0.12 * 0.12));
      float mq = min(q.r, min(q.g, q.b));
      float maxQ = max(q.r, max(q.g, q.b));
      sumW += w; sumM += w * mq;
      float wSoft = w * exp(-8.0 * (mq - mc));
      sumSoftW += wSoft; sumSoftM += wSoft * mq;
      float wHi = w * exp(6.0 * (maxQ - maxC));
      sumHiW += wHi; sumHi += wHi * maxQ;
    }
    float jDark = mix(sumSoftM / sumSoftW, sumM / sumW, 0.35), dh = u_dcpDehaze / 100.0;
    if (dh > 0.0) {
      float atmA = mix(0.96, clamp(sumHi / sumHiW, 0.85, 0.98), 0.35);
      float t = clamp(1.0 - 0.78 * dh * (jDark / atmA), 0.22, 1.0);
      vec3 rec = clamp((rgb - atmA) / t + atmA, 0.0, 1.0);
      rgb = clamp(mix(vec3(dot(rec, vec3(0.2126, 0.7152, 0.0722))), rec, 1.0 + dh * 0.16), 0.0, 1.0);
    } else {
      rgb = clamp(mix(rgb, vec3(0.94), clamp(-dh * 0.65 * (0.45 + 0.55 * (1.0 - jDark)), 0.0, 0.72)), 0.0, 1.0);
    }
  }
#endif

  // Stage E.2 — Clarity (v2: 13-tap bilateral Gaussian disc + noise floor; v1: legacy 4-tap cross)
  if (abs(u_clarity) > 0.0001) {
    float cl = u_clarity / 100.0;
    float lumC = 0.2126 * rgb.r + 0.7152 * rgb.g + 0.0722 * rgb.b;
    if (u_processVersion >= 2) {
      blurClarity = sampleBilateral13(fboUv, u_clarityRadius, 0.175, minTapX);
      hasBlurClarity = true;
      vec3 detail = rgb - blurClarity;
      float detailL = dot(detail, vec3(0.2126, 0.7152, 0.0722));
      float noiseGate = (cl > 0.0) ? smoothstep(0.012, 0.04, abs(detailL)) : 1.0;
      rgb = clamp(rgb + detail * cl * 0.85 * (4.0 * lumC * (1.0 - lumC)) * noiseGate, 0.0, 1.0);
    } else {
      blurClarity = sampleCrossBlur(fboUv, u_clarityRadius * u_fboTexelSize, minTapX);
      hasBlurClarity = true;
      rgb = clamp(rgb + (rgb - blurClarity) * cl * 0.85 * (4.0 * lumC * (1.0 - lumC)), 0.0, 1.0);
    }
  }

  // Stage E.25 — Band-Pass Edge-Aware Texture (v2: bilateral 9-tap minus 13-tap; v1: legacy 5-tap DoG)
  if (abs(u_texture) > 0.0001) {
    vec3 b1, b2;
    if (u_processVersion >= 2) {
      b1 = sampleBilateral9(fboUv, u_textureR1, 0.12, minTapX);
      b2 = sampleBilateral13(fboUv, u_textureR2, 0.12, minTapX);
    } else {
      b1 = (2.0 * pass1Rgb + 4.0 * sampleCrossBlur(fboUv, u_textureR1 * u_fboTexelSize, minTapX)) / 6.0;
      b2 = (2.0 * pass1Rgb + 4.0 * sampleCrossBlur(fboUv, u_textureR2 * u_fboTexelSize, minTapX)) / 6.0;
    }
    float dL = abs(dot(b1 - b2, vec3(0.2126, 0.7152, 0.0722)));
    float edgeStop = exp(-(dL / 0.22) * (dL / 0.22));
    float texNoiseGate = (u_processVersion >= 2 && u_texture > 0.0) ? smoothstep(0.008, 0.022, dL) : 1.0;
    float texGain = (u_processVersion >= 2) ? 1.60 : 1.45;
    vec3 bandPass = clamp(b1 - b2, vec3(-0.18), vec3(0.18));
    rgb = clamp(rgb + bandPass * (u_texture / 100.0) * texGain * edgeStop * texNoiseGate, 0.0, 1.0);
  }

  vec2 postCropUv = (u_applyCrop == 1)
    ? outUv
    : clamp((outUv - u_cropRect.xy) / max(u_cropRect.zw, vec2(0.0001)), 0.0, 1.0);

  // Stage F — Post-Crop Vignette
  if (abs(u_vignette) > 0.0001) {
    float vig = u_vignette / 100.0;
    float dx = (postCropUv.x - 0.5) * 2.0;
    float dy = (postCropUv.y - 0.5) * 2.0;
    float dist = sqrt(dx * dx + dy * dy);
    float vigMask = smoothstep(0.45, 1.42, dist);
    if (vig < 0.0) {
      rgb = clamp(rgb * (1.0 + vig * 0.85 * vigMask), 0.0, 1.0);
    } else {
      rgb = clamp(mix(rgb, vec3(1.0), vig * 0.65 * vigMask), 0.0, 1.0);
    }
  }

  // Stage F.2 — True 3-Way Color Grading (Shadows / Midtones / Highlights + Blending & Luminance)
  if (
    u_splitHighlightSat > 0.0001 || u_splitShadowSat > 0.0001 || u_splitMidtoneSat > 0.0001
    || abs(u_splitShadowLum) > 0.0001 || abs(u_splitMidtoneLum) > 0.0001 || abs(u_splitHighlightLum) > 0.0001
  ) {
    float lumS = 0.2126 * rgb.r + 0.7152 * rgb.g + 0.0722 * rgb.b;
    float pivot = clamp(0.5 - (u_splitBalance / 100.0) * 0.35, 0.15, 0.85);
    float halfSpan = 0.05 + (u_splitBlending / 100.0) * 0.40;
    float lo = max(0.0, pivot - halfSpan);
    float hi = max(pivot + halfSpan, lo + 1e-5);
    float shadowWeight = 1.0 - smoothstep(lo, hi, lumS);
    float highlightWeight = 1.0 - shadowWeight;
    float midtoneWeight = clamp(4.0 * shadowWeight * highlightWeight, 0.0, 1.0);
    if (u_splitShadowSat > 0.0001) {
      float sMix = (u_splitShadowSat / 100.0) * 0.45 * shadowWeight;
      rgb = mix(rgb, rgb * (0.65 + 0.70 * u_splitShadowTint), sMix);
    }
    if (u_splitHighlightSat > 0.0001) {
      float hMix = (u_splitHighlightSat / 100.0) * 0.45 * highlightWeight;
      if (u_processVersion >= 2) {
        vec3 tintNorm = u_splitHighlightTint / max(0.01, max(u_splitHighlightTint.r, max(u_splitHighlightTint.g, u_splitHighlightTint.b)));
        rgb *= mix(vec3(1.0), tintNorm, hMix * 0.45);
      } else {
        rgb = mix(rgb, mix(rgb, u_splitHighlightTint, 0.45), hMix);
      }
    }
    if (u_splitMidtoneSat > 0.0001) {
      float mMix = (u_splitMidtoneSat / 100.0) * 0.45 * midtoneWeight;
      rgb = mix(rgb, mix(rgb, u_splitMidtoneTint, 0.40), mMix);
    }
    if (abs(u_splitShadowLum) > 0.0001 || abs(u_splitMidtoneLum) > 0.0001 || abs(u_splitHighlightLum) > 0.0001) {
      if (u_processVersion >= 2) {
        float lumExp = ((u_splitShadowLum / 100.0) * shadowWeight
                      + (u_splitMidtoneLum / 100.0) * midtoneWeight
                      + (u_splitHighlightLum / 100.0) * highlightWeight) * 0.45;
        rgb = clamp(rgb * exp2(lumExp), 0.0, 1.0);
      } else {
        float lumDelta = (u_splitShadowLum / 100.0) * 0.22 * shadowWeight
                       + (u_splitMidtoneLum / 100.0) * 0.22 * midtoneWeight
                       + (u_splitHighlightLum / 100.0) * 0.22 * highlightWeight;
        rgb = clamp(rgb + vec3(lumDelta), 0.0, 1.0);
      }
    } else {
      rgb = clamp(rgb, 0.0, 1.0);
    }
  }
${LUT3D_APPLY_GLSL}
#ifdef ENABLE_HALATION
  // Stage F.23 — Physical 35mm Film Halation & Highlight Bloom (ARCH-074)
  rgb = applyHalationStage(rgb, fboUv, u_fboTexelSize, minTapX, u_halationAmount, u_halationThreshold, u_halationSpread);
#endif

${SPATIAL_PASS_DENOISE_STAGE_GLSL.replace(/\bv_fboUv\b/g, "fboUv")}

  float longEdgeOut = max(1.0, max(u_outputSize.x, u_outputSize.y));
  float sharpRadius = (u_processVersion >= 2)
    ? clamp(longEdgeOut * 0.00085, 0.75, 10.0)
    : max(1.0, floor(0.001 * longEdgeOut + 0.5));

${SPATIAL_PASS_MASK_STAGE_GLSL.replace(/\bv_fboUv\b/g, "fboUv")}

  // Stage F.3 — Sharpness (v2: Edge-masked halo-clamped 9-tap Gaussian Rec.709 luma; v1: legacy 4-tap)
  if (u_sharpness > 0.0001) {
    float sharpAmt = clamp(u_sharpness / 100.0, 0.0, 1.0);
    float sharpGain = sharpAmt * 1.2;
    if (u_processVersion >= 2) {
      float lumP1 = dot(pass1Rgb, vec3(0.2126, 0.7152, 0.0722));
      float lumBlur = sampleGaussian9Luma(fboUv, sharpRadius, minTapX);
      float lumaDiff = lumP1 - lumBlur;
      float edgeMask = smoothstep(0.024, 0.068, abs(lumaDiff));
      if (u_nrLuminance > 0.001) {
        float nrFloor = (u_nrLuminance / 100.0) * 0.065;
        float nrLo = nrFloor * 0.6;
        edgeMask *= smoothstep(nrLo, max(nrFloor * 2.2, nrLo + 1e-5), abs(lumaDiff));
      }
      float rawDelta = lumaDiff * sharpGain * edgeMask;
      float lumCur = dot(rgb, vec3(0.2126, 0.7152, 0.0722));
      float negLimit = 0.065 * sharpAmt * mix(0.55, 1.0, smoothstep(0.05, 0.25, lumCur));
      float posLimit = 0.085 * sharpAmt * mix(1.0, 0.55, smoothstep(0.75, 0.96, lumCur));
      float clampedDelta = clamp(rawDelta, -negLimit, posLimit);
      float maxC = max(rgb.r, max(rgb.g, rgb.b));
      float minC = min(rgb.r, min(rgb.g, rgb.b));
      float safeDelta = (clampedDelta >= 0.0)
        ? min(clampedDelta, max(0.0, 1.0 - maxC) * 0.85 + clampedDelta * 0.15)
        : max(clampedDelta, -minC * 0.85 + clampedDelta * 0.15);
      rgb = clamp(rgb + vec3(safeDelta), 0.0, 1.0);
    } else {
      blur1px = sampleCrossBlur(fboUv, sharpRadius * u_fboTexelSize, minTapX);
      hasBlur1px = true;
      vec3 detailRgb = pass1Rgb - blur1px;
      if (u_nrLuminance <= 0.001 && u_nrColor <= 0.001) {
        rgb = clamp(rgb + detailRgb * sharpGain, 0.0, 1.0);
      } else {
        float detailLum = dot(detailRgb, vec3(0.2126, 0.7152, 0.0722));
        float edgeGate = 1.0;
        if (u_nrLuminance > 0.001) {
          float detailMag = length(detailRgb);
          float nrFloor = (u_nrLuminance / 100.0) * 0.085;
          float nrLo = nrFloor * 0.6;
          edgeGate = smoothstep(nrLo, max(nrFloor * 2.2, nrLo + 1e-5), detailMag);
        }
        rgb = clamp(rgb + vec3(detailLum * sharpGain * edgeGate), 0.0, 1.0);
      }
    }
  }

  // Stage F.4 — Deterministic Film Grain (v2: UV-normalized bilinear; v1: legacy pixel-cell)
  if (u_grainAmount > 0.0001) {
    float n;
    if (u_processVersion >= 2) {
      n = sampleUvBilinearGrain(outUv, u_outputSize, u_grainSize);
    } else {
      vec2 pxCoord = floor(outUv * u_outputSize);
      float resGrainCell = max(1.0, floor(longEdgeOut / 1000.0 + 0.5));
      float cell = resGrainCell * ((u_grainSize > 0.0001) ? (1.0 + u_grainSize / 25.0) : 1.0);
      if (cell > 1.0001) {
        pxCoord = floor(pxCoord / cell);
      }
      highp uint gx = uint(max(0.0, pxCoord.x));
      highp uint gy = uint(max(0.0, pxCoord.y));
      n = hashGrainCoord(gx, gy);
    }
    float lumG = 0.2126 * rgb.r + 0.7152 * rgb.g + 0.0722 * rgb.b;
    float lumMask = 0.35 + 0.65 * (4.0 * lumG * (1.0 - lumG));
    rgb = clamp(rgb + vec3(n * (u_grainAmount / 100.0) * 0.14 * lumMask), 0.0, 1.0);
  }

  // Stage F.6 — Deterministic Achromatic TPDF 8-Bit Output Dithering (processVersion >= 2 active edits ONLY)
  if (u_ditherEnabled == 1 && u_clippingThresholdMode == 0) {
    vec2 dPx = floor(outUv * u_outputSize);
    highp uint dx = uint(max(0.0, dPx.x));
    highp uint dy = uint(max(0.0, dPx.y));
    highp uint h1 = dx * 374761393u + dy * 668265263u + 1442695041u;
    h1 = (h1 ^ (h1 >> 13u)) * 1274126177u;
    h1 = h1 ^ (h1 >> 16u);
    highp uint h2 = dx * 374761393u + dy * 668265263u + 2885390082u;
    h2 = (h2 ^ (h2 >> 13u)) * 1274126177u;
    h2 = h2 ^ (h2 >> 16u);
    float tpdf = (float(h1 & 0x00FFFFFFu) - float(h2 & 0x00FFFFFFu)) / (16777216.0 * 255.0);
    if (rgb.r > 0.002 && rgb.r < 0.998) rgb.r = clamp(rgb.r + tpdf, 0.0, 1.0);
    if (rgb.g > 0.002 && rgb.g < 0.998) rgb.g = clamp(rgb.g + tpdf, 0.0, 1.0);
    if (rgb.b > 0.002 && rgb.b < 0.998) rgb.b = clamp(rgb.b + tpdf, 0.0, 1.0);
  }

${SPATIAL_PASS_MASK_OVERLAY_GLSL}

#ifdef ENABLE_SOFT_PROOF
  // Stage G.15 — Display-Only Print-CMYK Gamut Warning (Preview ONLY; lazy-compiled, 0 during Histogram FBO & export)
  if (u_softProofMode == 1 && u_clippingThresholdMode == 0) {
    float maxC = max(rgb.r, max(rgb.g, rgb.b));
    float minC = min(rgb.r, min(rgb.g, rgb.b));
    float chroma = maxC - minC;
    bool oobBlueCyan = (rgb.b > 0.72 && chroma > 0.58 && (rgb.b - rgb.r) > 0.45);
    bool oobNeonGreen = (rgb.g > 0.70 && chroma > 0.55 && (rgb.g - rgb.r) > 0.38 && (rgb.g - rgb.b) > 0.28);
    bool oobHighChroma = (chroma > 0.76 && maxC > 0.85);
    if (oobBlueCyan || oobNeonGreen || oobHighChroma) {
      rgb = mix(rgb, vec3(0.92, 0.16, 0.78), 0.72);
    }
  }
#endif

  // Stage G.2 — Display-Only Clipping Overlays & Alt-Drag Threshold Mask (Preview ONLY; 0 during Histogram FBO & export)
  if (u_clippingThresholdMode == 1) {
    rgb = step(254.0 / 255.0, rgb);
  } else if (u_clippingThresholdMode == 2) {
    rgb = step(1.5 / 255.0, rgb);
  } else if (u_showHighlightClipping == 2) {
    // Camera-style Review blinkies: detect blown highlights in BOTH the original captured photo
    // (even if Auto-Polish pulled highlights down) AND post-edit pixels, flashing high-contrast black.
    vec3 srcClipRgb = texture(u_sourceTex, mapSplitBeforeUv(outUv)).rgb;
    float srcMin = min(srcClipRgb.r, min(srcClipRgb.g, srcClipRgb.b));
    float srcLuma = dot(srcClipRgb, vec3(0.2126, 0.7152, 0.0722));
    float postMax = max(rgb.r, max(rgb.g, rgb.b));
    if (srcMin >= (248.0 / 255.0) || srcLuma >= (248.0 / 255.0) || postMax >= (253.0 / 255.0)) {
      rgb = vec3(0.05, 0.05, 0.07);
    }
  } else if (u_showHighlightClipping == 1 && max(rgb.r, max(rgb.g, rgb.b)) >= (254.0 / 255.0)) {
    rgb = vec3(1.0, 36.0 / 255.0, 36.0 / 255.0);
  } else if (u_showShadowClipping == 1 && min(rgb.r, min(rgb.g, rgb.b)) <= (1.0 / 255.0)) {
    rgb = vec3(36.0 / 255.0, 110.0 / 255.0, 1.0);
  }

  fragColor = vec4(clamp(rgb, 0.0, 1.0), 1.0);
}
`;

export interface SpatialDisplayPassShaderOptions {
  enableNightDenoise?: boolean;
  enableMasks?: boolean;
  enableSoftProof?: boolean;
  enableBrushMask?: boolean;
  enableDcpDehaze?: boolean;
  enable3dLut?: boolean;
  enableHalation?: boolean;
}

export function buildSpatialDisplayPassFragmentShaderSource(
  options: boolean | SpatialDisplayPassShaderOptions = false
): string {
  const enableNightDenoise = typeof options === "boolean" ? options : Boolean(options.enableNightDenoise);
  const enableMasks = typeof options === "boolean" ? false : Boolean(options.enableMasks);
  const enableSoftProof = typeof options === "boolean" ? false : Boolean(options.enableSoftProof);
  const enableBrushMask = typeof options === "boolean" ? false : Boolean(options.enableMasks && options.enableBrushMask);
  const enableDcpDehaze = typeof options === "boolean" ? false : Boolean(options.enableDcpDehaze);
  const enable3dLut = typeof options === "boolean" ? false : Boolean(options.enable3dLut);
  const enableHalation = typeof options === "boolean" ? false : Boolean(options.enableHalation);
  if (!enableNightDenoise && !enableMasks && !enableSoftProof && !enableDcpDehaze && !enable3dLut && !enableHalation) {
    return SPATIAL_DISPLAY_PASS_BASE_SHADER_SOURCE;
  }
  const defines: string[] = [];
  if (enableNightDenoise) defines.push("#define ENABLE_NIGHT_DENOISE 1");
  if (enableMasks) defines.push("#define ENABLE_MASKS 1");
  if (enableBrushMask) defines.push("#define ENABLE_BRUSH_MASK 1");
  if (enableSoftProof) defines.push("#define ENABLE_SOFT_PROOF 1");
  if (enableDcpDehaze) defines.push("#define ENABLE_DCP_DEHAZE 1");
  if (enable3dLut) defines.push("#define ENABLE_3D_LUT 1");
  if (enableHalation) defines.push("#define ENABLE_HALATION 1");
  return SPATIAL_DISPLAY_PASS_BASE_SHADER_SOURCE.replace(
    /^#version 300 es\r?\n/,
    `#version 300 es\n${defines.join("\n")}\n`
  );
}

export const SPATIAL_DISPLAY_PASS_FRAGMENT_SHADER_SOURCE =
  buildSpatialDisplayPassFragmentShaderSource(false);

export function applySoftProofOverlay2d(
  data: Uint8ClampedArray, unclipped: Uint8ClampedArray,
  width: number, height: number, splitX: number,
  showShadowClipping: boolean, showHighlightClipping: boolean,
  splitOrientation: SplitOrientation = "vertical"
): void {
  const startX = splitX >= 0 && splitOrientation === "vertical" ? Math.max(0, Math.floor(splitX * width)) : 0;
  const startY = splitX >= 0 && splitOrientation === "horizontal" ? Math.max(0, Math.floor(splitX * height)) : 0;
  for (let y = startY; y < height; y++) {
    const row = y * width;
    for (let x = startX; x < width; x++) {
      const i = (row + x) << 2;
      if (
        (showHighlightClipping && Math.max(unclipped[i], unclipped[i + 1], unclipped[i + 2]) >= 254) ||
        (showShadowClipping && Math.min(unclipped[i], unclipped[i + 1], unclipped[i + 2]) <= 1)
      ) continue;
      const r = data[i] / 255, g = data[i + 1] / 255, b = data[i + 2] / 255;
      const maxC = Math.max(r, g, b), chroma = maxC - Math.min(r, g, b);
      const oobBlueCyan = b > 0.72 && chroma > 0.58 && b - r > 0.45;
      const oobNeonGreen = g > 0.7 && chroma > 0.55 && g - r > 0.38 && g - b > 0.28;
      if (oobBlueCyan || oobNeonGreen || (chroma > 0.76 && maxC > 0.85)) {
        data[i] = Math.round((r * 0.28 + 0.92 * 0.72) * 255);
        data[i + 1] = Math.round((g * 0.28 + 0.16 * 0.72) * 255);
        data[i + 2] = Math.round((b * 0.28 + 0.78 * 0.72) * 255);
      }
    }
  }
}
