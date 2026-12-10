import { BW_MIX_UNIFORMS_GLSL } from "./bwMixGlsl";
import { COLOR_PASS_HELPERS_GLSL } from "./colorPassHelpers.glsl";

/**
 * Pass 1 Fragment Shader (ARCH-001 2-Pass FBO Pipeline)
 *
 * Executes strictly ONCE per output pixel into the offscreen Pass 1 FBO:
 *   Stage A: Geometry (Crop, Straighten, Flip, Discrete 90deg Rotation)
 *   Stage B: Basic 7-step (WB, Exposure, Contrast, Tone Regions, Vibrance, Saturation)
 *   Stage C: Parametric 4-Zone Tone Curve
 *   Stage D: 8-Channel HSL / Color Mixer
 *   Stage E.1: Dehaze
 *
 * Eliminates the 5x-9x redundant `processColorStages` overdraw caused by
 * single-pass Clarity & Sharpness taps.
 */
export const COLOR_PASS_FRAGMENT_SHADER_SOURCE = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;

#ifdef ENABLE_SPOTS
#define MAX_SPOTS 64
#endif

in vec2 v_texCoord;
out vec4 fragColor;

uniform highp sampler2D u_image;
uniform highp sampler2D u_pointCurveLut;

// Stage B.0: Sprint 9 Camera Color Profile (0=standard, 1=portrait, 2=landscape, 3=neutral, 4=monochrome)
uniform int u_cameraProfile;

// Deepening Sprint D2: Process Version (1 = legacy Sprint 1-10, 2 = HDR C1 Filmic Shoulder)
uniform int u_processVersion;

// Stage B: Basic
uniform float u_temperature;
uniform float u_tint;
uniform mat3 u_wbMatrix; // Sprint 1 (v0.81.0): Linear-light Bradford chromatic adaptation matrix
uniform float u_exposure;
uniform float u_contrast;
uniform float u_highlights;
uniform float u_shadows;
uniform float u_whites;
uniform float u_blacks;
uniform float u_vibrance;
uniform float u_saturation;

// Before early-exit (Split curtain runs strictly in Pass 2 for ARCH-056 Pass-1 cache)
uniform int u_showBefore;

// Stage A: Geometry
uniform vec4 u_cropRect;        // x, y, w, h
uniform int u_applyCrop;        // 1 = render cropped, 0 = full frame (Crop Mode)
uniform float u_perspectiveVertical;   // -100..100 (ARCH-040)
uniform float u_perspectiveHorizontal; // -100..100 (ARCH-040)
uniform float u_straightenRad;  // radians
uniform float u_straightenScale;// inscribed zoom factor >= 1.0
uniform float u_rotAspect;      // rotW / rotH
uniform int u_rotation;         // 0, 90, 180, 270
uniform int u_flipH;            // 0 or 1
uniform int u_flipV;            // 0 or 1

// Stage C: Parametric 4-zone tone curve (shadows, darks, lights, highlights)
uniform vec4 u_curve;

// Stage D: 8-channel HSL
uniform int u_hasHsl;
uniform vec3 u_hsl[8];
${BW_MIX_UNIFORMS_GLSL}

// Stage E.1: Dehaze
uniform float u_dehaze;

// Stage A.2: Sprint 6, v0.30 & v0.84 Full Lensfun Optical Lens Corrections (pre-crop)
uniform float u_lensDistortion;
uniform float u_lensDistortionK2;
uniform int u_lensConstrainCrop;
uniform float u_imageAspect;
uniform float u_lensChromaticAberration;
uniform vec3 u_lensTcaRed;
uniform vec3 u_lensTcaBlue;
uniform float u_lensDefringe;
uniform float u_lensDefringeGreen;
uniform float u_lensVignette;
uniform vec3 u_lensVignettePoly;

#ifdef ENABLE_SPOTS
// Stage A.3: Sprint 7 Spot Removal (Heal & Clone, up to 32 spots)
uniform int u_spotCount;
uniform float u_outputAspect;
uniform vec4 u_spotTargetSource[MAX_SPOTS]; // (targetX, targetY, sourceX, sourceY)
uniform vec4 u_spotParams[MAX_SPOTS];       // (radius, feather, opacity, mode: 0=heal 1=clone)
#endif

// Stage B.7: Sprint 7 Camera Color Calibration
uniform int u_hasCalibration;
uniform float u_calShadowTint;
uniform mat3 u_calMatrix;

// Stage C.2: Sprint 7 & v0.81.0 Composed RGB / R / G / B Point Curve LUT (1024x1 RGBA16F or 256x1 RGBA8)
uniform int u_hasPointCurve;
uniform float u_pointCurveLutSize;

${COLOR_PASS_HELPERS_GLSL}

void main() {
  vec2 srcUv = mapOutputToSourceUv(v_texCoord);

  if (u_showBefore == 1) {
    vec3 beforeRgb = clamp(texture(u_image, toSourceTexUv(srcUv)).rgb, 0.0, 1.0);
    fragColor = vec4(beforeRgb, 1.0);
    return;
  }

  // Stage A.2 — Optical Lens Corrections (fast-skipped when all distortion/CA/defringe/vignette uniforms are 0)
  bool hasLensTcaPoly = (
    (u_lensTcaRed.x > 0.5 && (abs(u_lensTcaRed.x - 1.0) + abs(u_lensTcaRed.y) + abs(u_lensTcaRed.z)) > 0.00001) ||
    (u_lensTcaBlue.x > 0.5 && (abs(u_lensTcaBlue.x - 1.0) + abs(u_lensTcaBlue.y) + abs(u_lensTcaBlue.z)) > 0.00001)
  );
  bool hasLensVigPoly = (abs(u_lensVignettePoly.x) + abs(u_lensVignettePoly.y) + abs(u_lensVignettePoly.z)) > 0.00001;
  bool hasLens = (
    abs(u_lensDistortion) +
    abs(u_lensDistortionK2) +
    abs(u_lensChromaticAberration) +
    abs(u_lensDefringe) +
    abs(u_lensDefringeGreen) +
    abs(u_lensVignette)
  ) > 0.0001 || hasLensTcaPoly || hasLensVigPoly;

  vec3 rgb = sampleStageAForOutUv(v_texCoord, hasLens);

#ifdef ENABLE_SPOTS
  // Stage A.3 — Spot Removal (Heal & Clone, fast-skipped when u_spotCount == 0)
  if (u_spotCount > 0) {
    vec2 postCropUv = (u_applyCrop == 1)
      ? v_texCoord
      : (v_texCoord - u_cropRect.xy) / max(u_cropRect.zw, vec2(0.0001));
    float aspect = max(u_outputAspect, 0.0001);
    for (int i = 0; i < MAX_SPOTS; i++) {
      if (i >= u_spotCount) break;
      vec4 ts = u_spotTargetSource[i];
      vec4 sp = u_spotParams[i];
      float radius = sp.x;
      vec2 deltaUv = postCropUv - ts.xy;
      float dx = deltaUv.x * aspect;
      float dy = deltaUv.y;
      float dist = sqrt(dx * dx + dy * dy);
      if (dist >= radius) continue;

      float inner = radius * clamp(1.0 - sp.y / 100.0, 0.0, 0.999);
      float outer = max(radius, inner + 1e-5);
      float alpha = (1.0 - smoothstep(inner, outer, dist)) * (sp.z / 100.0);
      if (alpha <= 0.0001) continue;

      int sMode = int(sp.w + 0.5);
      if (sMode < 0 || sMode >= 5) {
        // Pre-baked freeform polyline Heal/Clone (solved in local-ROI retouch cache)
        continue;
      }
      if (sMode == 3) {
        // Human Red-Eye correction: desaturate red excess while preserving white catchlight
        float minC = min(rgb.r, min(rgb.g, rgb.b));
        if (minC <= 0.78) {
          float gbMax = max(max(rgb.g, rgb.b), 0.0001);
          float redMask = smoothstep(1.18, 1.65, rgb.r / gbMax)
                        * smoothstep(0.04, 0.14, max(0.0, rgb.r - gbMax));
          float a = clamp(alpha * redMask, 0.0, 1.0);
          float darkGain = mix(0.85, 0.25, clamp(ts.z, 0.0, 1.0));
          vec3 fixedEye = vec3(
            (0.55 * rgb.g + 0.45 * rgb.b) * darkGain,
            rgb.g * mix(1.0, darkGain, 0.55),
            rgb.b * mix(1.0, darkGain, 0.55)
          );
          rgb = mix(rgb, fixedEye, a);
        }
        continue;
      }
      if (sMode == 4) {
        // Pet-Eye tapetum glare suppression with configurable darken & optional catchlight
        float luma = dot(rgb, vec3(0.2126, 0.7152, 0.0722));
        float a = clamp(alpha * smoothstep(0.18, 0.36, luma), 0.0, 1.0);
        float pVal = mix(0.14, 0.035, clamp(ts.z, 0.0, 1.0));
        vec3 pupil = vec3(pVal, pVal, min(1.0, pVal * 1.08));
        if (ts.w > 0.5) {
          float cDist = length(vec2((postCropUv.x - (ts.x - (radius * 0.24) / aspect)) * aspect,
                                    postCropUv.y - (ts.y - radius * 0.24)));
          float catchR = max(radius * 0.16, 0.0001);
          if (cDist < catchR) {
            float catchInner = catchR * 0.2;
            pupil = mix(pupil, vec3(0.92, 0.93, 0.96), 1.0 - smoothstep(catchInner, max(catchR, catchInner + 1e-5), cDist));
          }
        }
        rgb = mix(rgb, pupil, a);
        continue;
      }

      // 16 evenly spaced unit-circle boundary directions for exact 2D analytic Poisson kernel
      const vec2 rimDirs16[16] = vec2[16](
        vec2( 1.0000000,  0.0000000), vec2( 0.9238795,  0.3826834),
        vec2( 0.7071068,  0.7071068), vec2( 0.3826834,  0.9238795),
        vec2( 0.0000000,  1.0000000), vec2(-0.3826834,  0.9238795),
        vec2(-0.7071068,  0.7071068), vec2(-0.9238795,  0.3826834),
        vec2(-1.0000000,  0.0000000), vec2(-0.9238795, -0.3826834),
        vec2(-0.7071068, -0.7071068), vec2(-0.3826834, -0.9238795),
        vec2( 0.0000000, -1.0000000), vec2( 0.3826834, -0.9238795),
        vec2( 0.7071068, -0.7071068), vec2( 0.9238795, -0.3826834)
      );

      if (sMode == 2) {
        // Content-Aware Remove GPU fallback: 16-tap analytic Poisson harmonic surround synthesis
        float rimR = radius * 1.08;
        float rimRx = rimR / aspect;
        float rimRy = rimR;
        vec2 z = vec2(dx, dy) / max(rimR, 1e-5);
        float zLen = length(z);
        if (zLen > 0.96) z *= (0.96 / zLen);
        float oneMinusR2 = max(0.01, 1.0 - dot(z, z));
        vec3 acc = vec3(0.0);
        float sw = 0.0;
        for (int k = 0; k < 16; k++) {
          vec2 uK = rimDirs16[k];
          vec2 uvOut = clamp(ts.xy + vec2(uK.x * rimRx, uK.y * rimRy), 0.0, 1.0);
          vec2 diff = z - uK;
          float wK = oneMinusR2 / max(1e-4, dot(diff, diff));
          acc += wK * samplePostCropRim(uvOut, hasLens);
          sw += wK;
        }
        rgb = mix(rgb, acc / max(sw, 1e-6), alpha);
        continue;
      }

      vec2 srcPc = clamp(ts.zw + deltaUv, 0.0, 1.0);
      vec3 srcRgb = samplePostCrop(srcPc, hasLens);
      vec3 patchRgb = srcRgb;
      if (sMode == 0) {
        // Sprint 2 (v0.82.0): Exact 16-tap 2D Analytic Poisson Kernel Heal (FULL 1.00 seamless match).
        // Solves Laplace's equation nabla^2(Delta) = 0 on the disk of radius 1.04 * R in a single pass,
        // preserving 100% donor high-frequency texture with 0% stamped-disc residual on any linear gradient.
        float rimR = radius * 1.04;
        float rimRx = rimR / aspect;
        float rimRy = rimR;
        vec2 z = vec2(dx, dy) / max(rimR, 1e-5);
        float zLen = length(z);
        if (zLen > 0.96) z *= (0.96 / zLen);
        float oneMinusR2 = max(0.01, 1.0 - dot(z, z));
        vec3 sumDelta = vec3(0.0);
        float sumW = 0.0;
        for (int k = 0; k < 16; k++) {
          vec2 uK = rimDirs16[k];
          vec2 dOff = vec2(uK.x * rimRx, uK.y * rimRy);
          vec3 deltaK = samplePostCropRim(ts.xy + dOff, hasLens)
                      - samplePostCropRim(ts.zw + dOff, hasLens);
          vec2 diff = z - uK;
          float wK = oneMinusR2 / max(1e-4, dot(diff, diff));
          sumDelta += wK * deltaK;
          sumW += wK;
        }
        patchRgb = clamp(srcRgb + sumDelta / max(sumW, 1e-6), 0.0, 1.0);
      }
      rgb = mix(rgb, patchRgb, alpha);
    }
  }
#endif

  // Stage B.0 — Camera Color Profile (exact identity fast-skip when u_cameraProfile == 0)
  if (u_cameraProfile > 0) {
    rgb = applyCameraProfile(rgb, u_cameraProfile);
  }

  // Stage B.1 - B.4: Basic Tone Pipeline (v1 legacy vs v2 Linear-Light Color Science & Filmic Core)
  if (u_processVersion == 1) {
    // Legacy Sprint 1-10 Stage B (exact 54-vector v1 compatibility)
    float t = u_temperature / 100.0;
    float gShift = u_tint / 100.0;
    float rWb = 1.0 + t * 0.25 + gShift * 0.05;
    float gWb = 1.0 - gShift * 0.20;
    float bWb = 1.0 - t * 0.25 + gShift * 0.05;

    rgb.r *= rWb;
    rgb.g *= gWb;
    rgb.b *= bWb;

    if (abs(u_exposure) > 0.0001) {
      float expGain = pow(2.0, u_exposure / 2.2);
      rgb = clamp(max(rgb, vec3(0.0)) * expGain, 0.0, 1.0);
    } else {
      rgb = clamp(rgb, 0.0, 1.0);
    }

    if (abs(u_contrast) > 0.0001) {
      float factor = (u_contrast / 100.0) * 0.5;
      rgb = clamp((rgb - 0.5) * (1.0 + factor) + 0.5, 0.0, 1.0);
    }

    if (abs(u_shadows) + abs(u_highlights) + abs(u_blacks) + abs(u_whites) > 0.0001) {
      float lum = 0.2126 * rgb.r + 0.7152 * rgb.g + 0.0722 * rgb.b;
      float oneMinusLum = 1.0 - lum;
      float shadowMask = oneMinusLum * oneMinusLum;
      float highlightMask = lum * lum;
      float blackBase = clamp(1.0 - lum * 2.0, 0.0, 1.0);
      float blackMask = blackBase * blackBase;
      float whiteBase = clamp((lum - 0.5) * 2.0, 0.0, 1.0);
      float whiteMask = whiteBase * whiteBase;

      float delta = (u_shadows / 100.0) * 0.45 * shadowMask
                  + (u_highlights / 100.0) * 0.45 * highlightMask
                  + (u_blacks / 100.0) * 0.35 * blackMask
                  + (u_whites / 100.0) * 0.35 * whiteMask;
      rgb = clamp(rgb + vec3(delta), 0.0, 1.0);
    }
  } else {
    // processVersion >= 2: Sprint 1 (v0.81.0) Linear-Light Bradford WB, Filmic Tone & Ratio-Preserving Rolloff
    bool hasStageBTone = (
      abs(u_temperature) + abs(u_tint) + abs(u_exposure) +
      abs(u_highlights) + abs(u_shadows) + abs(u_whites) +
      abs(u_blacks) + abs(u_contrast)
    ) > 0.0001;

    if (hasStageBTone) {
      const vec3 REC709 = vec3(0.2126, 0.7152, 0.0722);
      rgb = srgbToLinear3(rgb);

      // 1. Linear-Light Bradford Chromatic Adaptation WB (100% luminance-conserving)
      if (abs(u_temperature) > 0.0001 || abs(u_tint) > 0.0001) {
        rgb = max(vec3(0.0), u_wbMatrix * rgb);
      }

      // 2. True Linear EV Stops Exposure
      if (abs(u_exposure) > 0.0001) {
        rgb = max(vec3(0.0), rgb * exp2(u_exposure));
      }

      // 3. Strictly Monotonic Log2-Luminance Highlights & Smooth Perceptual-Toe Shadows
      if (abs(u_highlights) + abs(u_shadows) > 0.0001) {
        float Y = max(1e-6, dot(rgb, REC709));
        float gainH = 1.0;
        if (u_highlights < -0.0001) {
          float ev = log2(max(Y, 1e-6));
          float wH_sdr = smoothstep(-2.8, -0.35, ev) * (1.0 - 0.62 * smoothstep(-0.38, 0.08, ev));
          float wH_hdr = smoothstep(-0.35, 2.20, ev);
          float wH = max(wH_sdr, wH_hdr);
          gainH = exp2((u_highlights / 100.0) * 1.05 * wH);
        } else if (u_highlights > 0.0001) {
          float ev = log2(max(Y, 1e-6));
          float wH = smoothstep(-2.8, 0.0, ev);
          gainH = exp2((u_highlights / 100.0) * 0.90 * wH);
        }
        float gainS = 1.0;
        if (abs(u_shadows) > 0.0001) {
          float pL = linearToSrgb1(min(Y, 1.0));
          float wS = (1.0 - smoothstep(0.0, 0.56, pL)) * smoothstep(0.0, 0.14, pL);
          gainS = exp2((u_shadows / 100.0) * 1.35 * wS);
        }
        rgb *= (gainH * gainS);
      }

      // 4. Decoupled Whites & Blacks
      if (abs(u_whites) + abs(u_blacks) > 0.0001) {
        float Y2 = max(1e-6, dot(rgb, REC709));
        float whiteMask = smoothstep(0.15, 0.65, Y2);
        float gainW = (abs(u_whites) > 0.0001) ? exp2((u_whites / 100.0) * 1.10 * whiteMask) : 1.0;
        float blackBase = clamp(1.0 - Y2 / 0.18, 0.0, 1.0);
        float blackMask = blackBase * blackBase;
        rgb = max(vec3(0.0), rgb * gainW + vec3((u_blacks / 100.0) * 0.045 * blackMask));
      }

      // 5. Luminance-Preserving Filmic Log S-Curve Contrast pivoted at 18% middle gray (0.18 linear)
      if (abs(u_contrast) > 0.0001) {
        float Y_c = dot(rgb, REC709);
        if (Y_c > 1e-6) {
          float p = (u_contrast >= 0.0)
            ? (1.0 + (u_contrast / 100.0) * 0.65)
            : (1.0 / (1.0 + (-u_contrast / 100.0) * 0.55));
          float Y_out = 0.18 * pow(Y_c / 0.18, p);
          rgb *= (Y_out / Y_c);
        }
      }

      // 6. Ratio-Preserving Filmic Highlight Rolloff (fixed per-frame H_lin, strictly monotonic)
      float peak = max(rgb.r, max(rgb.g, rgb.b));
      float expPos = exp2(max(0.0, u_exposure));
      float whitePos = exp2((max(0.0, u_whites) / 100.0) * 1.10);
      float pPos = (u_contrast > 0.0) ? (1.0 + (u_contrast / 100.0) * 0.65) : 1.0;
      float contrastPos = (u_contrast > 0.0) ? (0.18 * pow(1.0 / 0.18, pPos)) : 1.0;
      vec3 wbWhite = u_wbMatrix * vec3(1.0);
      float wbMax = max(1.0, max(wbWhite.r, max(wbWhite.g, wbWhite.b)));
      float H_lin = clamp(wbMax * expPos * whitePos * contrastPos, 1.0, 4.0);
      if (H_lin > 1.0001 && peak > 0.72) {
        float k_lin = 0.72;
        float m_lin = 0.28;
        float W = max(H_lin - k_lin, m_lin);
        float a = 1.0 - m_lin / W;
        float u = peak - k_lin;
        float peakOut = min(1.0, k_lin + (m_lin * u) / (m_lin + a * u));
        rgb *= (peakOut / peak);
        if (peak > 1.0) {
          float d = smoothstep(1.0, 3.5, peak) * 0.55;
          rgb = mix(rgb, vec3(peakOut), d);
        }
      }

      rgb = clamp(linearToSrgb3(max(rgb, vec3(0.0))), 0.0, 1.0);
    } else {
      rgb = clamp(rgb, 0.0, 1.0);
    }
  }

  // Stage B.5 — Vibrance (skin-tone protected on processVersion >= 2)
  if (abs(u_vibrance) > 0.0001) {
    float maxC = max(rgb.r, max(rgb.g, rgb.b));
    float minC = min(rgb.r, min(rgb.g, rgb.b));
    float sat = maxC - minC;
    float vibAmt;
    if (u_processVersion == 1) {
      vibAmt = (u_vibrance / 100.0) * (1.0 - sat);
    } else if (u_vibrance > 0.0) {
      float skinProtect = 0.0;
      if (sat > 1e-6) {
        float hDeg = 0.0;
        if (maxC == rgb.r) {
          hDeg = ((rgb.g - rgb.b) / sat + (rgb.g < rgb.b ? 6.0 : 0.0)) * 60.0;
        } else if (maxC == rgb.g) {
          hDeg = ((rgb.b - rgb.r) / sat + 2.0) * 60.0;
        } else {
          hDeg = ((rgb.r - rgb.g) / sat + 4.0) * 60.0;
        }
        hDeg = mod(hDeg + 360.0, 360.0);
        float dSkin = min(abs(hDeg - 24.0), 360.0 - abs(hDeg - 24.0));
        skinProtect = 1.0 - smoothstep(14.0, 34.0, dSkin);
      }
      vibAmt = (u_vibrance / 100.0) * (1.0 - sat) * (1.0 - 0.72 * skinProtect);
    } else {
      vibAmt = (u_vibrance / 100.0) * (1.0 - sat * 0.5);
    }
    float lum2 = 0.2126 * rgb.r + 0.7152 * rgb.g + 0.0722 * rgb.b;
    rgb = mix(vec3(lum2), rgb, 1.0 + vibAmt);
    if (u_processVersion >= 2) {
      rgb = clamp(rgb, 0.0, 1.0);
    }
  }

  // Stage B.6 — Saturation
  if (abs(u_saturation) > 0.0001) {
    float lum3 = 0.2126 * rgb.r + 0.7152 * rgb.g + 0.0722 * rgb.b;
    rgb = clamp(mix(vec3(lum3), rgb, 1.0 + u_saturation / 100.0), 0.0, 1.0);
  } else {
    rgb = clamp(rgb, 0.0, 1.0);
  }

  // Stage B.7 — Camera Color Calibration (fast-skipped when all 7 cal* fields are 0)
  if (u_hasCalibration == 1) {
    if (abs(u_calShadowTint) > 0.0001) {
      float lumCal = 0.2126 * rgb.r + 0.7152 * rgb.g + 0.0722 * rgb.b;
      float omlCal = 1.0 - lumCal;
      float st = (u_calShadowTint / 100.0) * 0.20 * omlCal * omlCal;
      rgb = clamp(vec3(rgb.r + st * 0.5, rgb.g - st, rgb.b + st * 0.5), 0.0, 1.0);
    }
    rgb = clamp(u_calMatrix * rgb, 0.0, 1.0);
  }

  // Stage C — Parametric 4-Zone Tone Curve
  if (abs(u_curve.x) + abs(u_curve.y) + abs(u_curve.z) + abs(u_curve.w) > 0.0001) {
    rgb = vec3(
      evalCurveChannel(rgb.r),
      evalCurveChannel(rgb.g),
      evalCurveChannel(rgb.b)
    );
  }

  // Stage C.2 — Composed RGB / R / G / B Point Curve LUT (1024x1 RGBA16F or 256x1 RGBA8)
  if (u_hasPointCurve == 1) {
    float lutN = max(u_pointCurveLutSize, 2.0);
    float lutMax = lutN - 1.0;
    float ur = (clamp(rgb.r, 0.0, 1.0) * lutMax + 0.5) / lutN;
    float ug = (clamp(rgb.g, 0.0, 1.0) * lutMax + 0.5) / lutN;
    float ub = (clamp(rgb.b, 0.0, 1.0) * lutMax + 0.5) / lutN;
    rgb = vec3(
      texture(u_pointCurveLut, vec2(ur, 0.5)).r,
      texture(u_pointCurveLut, vec2(ug, 0.5)).g,
      texture(u_pointCurveLut, vec2(ub, 0.5)).b
    );
  }

  // Stage D — 8-Channel HSL
  if (u_hasHsl == 1) {
    rgb = applyHsl(rgb);
  }
  if (u_bwEnabled == 1) {
    rgb = applyBwMix(rgb);
  }

  // Stage E.1 — Legacy Per-Pixel Dehaze (processVersion <= 1 ONLY; v2+ runs Spatial DCP in Pass 2!)
  if (u_processVersion <= 1 && abs(u_dehaze) > 0.0001) {
    float dh = u_dehaze / 100.0;
    float minD = min(rgb.r, min(rgb.g, rgb.b));
    rgb = clamp((rgb - dh * 0.14 * (1.0 - minD)) * (1.0 + dh * 0.28) + dh * 0.04, 0.0, 1.0);
    float lumD = 0.2126 * rgb.r + 0.7152 * rgb.g + 0.0722 * rgb.b;
    rgb = clamp(mix(vec3(lumD), rgb, 1.0 + dh * 0.22), 0.0, 1.0);
  }

  fragColor = vec4(clamp(rgb, 0.0, 1.0), 1.0);
}
`;

/**
 * ARCH-019 Shader Variant Specialization:
 * Builds the lean base Pass 1 fragment shader (without the 32-spot loop) when
 * `enableSpots === false`, or injects `#define ENABLE_SPOTS 1` right after
 * `#version 300 es` when spot removal pins are active.
 */
export function buildColorPassFragmentShaderSource(enableSpots: boolean): string {
  if (!enableSpots) {
    return COLOR_PASS_FRAGMENT_SHADER_SOURCE;
  }
  return COLOR_PASS_FRAGMENT_SHADER_SOURCE.replace(
    /^#version 300 es\r?\n/,
    "#version 300 es\n#define ENABLE_SPOTS 1\n"
  );
}
