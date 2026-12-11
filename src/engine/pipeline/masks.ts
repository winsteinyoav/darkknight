import {
  EditSettings,
  MAX_BRUSH_STROKES,
  MaskAdjustments,
  MaskLayer,
} from "../../types/darkknight";
import { applyV2VibranceToRgb } from "./basic";
import {
  applyTpdfDitherChannel,
  computeTpdfDitherOffset,
  linearToSrgb,
  srgbToLinear,
} from "./colorScience";
import { getDenoiseRadius } from "./denoise";
import { clamp01, smoothstep } from "./luts";
import { getClarityRadius, getSharpnessRadius, getTextureRadii } from "./spatial";
import {
  applyComposableSubMasks,
  applyMaskEdgeAndDensity,
  decodeMaskAlphaMap,
  sampleDecodedAlphaMapBilinear,
} from "../maskAtlasCache";

// ============================================================================
// Stage F.5 — Local Mask Alpha Evaluation, Adjustments & Display-Only Overlay
// ============================================================================

function evalLuminanceRangePixel(
  r: number, g: number, b: number,
  lumaMin: number, lumaMax: number, feather: number
): number {
  const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const f = Math.max(0.01, (Math.min(100.0, Math.max(0.0, feather)) / 100.0) * 0.35);
  const lowRamp = lumaMin <= 0.001 ? 1.0 : smoothstep(lumaMin - f, lumaMin + f * 0.25, lum);
  const highRamp = lumaMax >= 0.999 ? 1.0 : 1.0 - smoothstep(lumaMax - f * 0.25, lumaMax + f, lum);
  return clamp01(lowRamp * highRamp);
}

function evalColorRangePixel(
  r: number, g: number, b: number,
  colorHue: number, colorSatMin: number, colorRange: number, colorFeather: number
): number {
  const cr = clamp01(r), cg = clamp01(g), cb = clamp01(b);
  const maxC = cr > cg ? (cr > cb ? cr : cb) : cg > cb ? cg : cb;
  const minC = cr < cg ? (cr < cb ? cr : cb) : cg < cb ? cg : cb;
  const delta = maxC - minC;
  const s = maxC > 1e-5 ? delta / maxC : 0.0;
  let h = 0.0;
  if (delta > 1e-5) {
    if (maxC === cr) h = 60.0 * ((cg - cb) / delta + (cg < cb ? 6.0 : 0.0));
    else if (maxC === cg) h = 60.0 * ((cb - cr) / delta + 2.0);
    else h = 60.0 * ((cr - cg) / delta + 4.0);
    h = ((h % 360.0) + 360.0) % 360.0;
  }
  const targetHue = ((colorHue % 360.0) + 360.0) % 360.0;
  const rawDiff = Math.abs(h - targetHue);
  const hueDist = Math.min(rawDiff, 360.0 - rawDiff);
  const halfW = Math.min(90.0, Math.max(5.0, colorRange));
  const fDeg = Math.max(1.0, (Math.min(100.0, Math.max(0.0, colorFeather)) / 100.0) * halfW);
  const hueAlpha = 1.0 - smoothstep(Math.max(0.0, halfW - fDeg * 0.5), halfW + fDeg * 0.5, hueDist);
  const satMin = clamp01(colorSatMin);
  const satRamp = Math.max(0.02, satMin * 0.4 + 0.03);
  const satAlpha = satMin <= 0.001 ? 1.0 : smoothstep(Math.max(0.0, satMin - satRamp), satMin + satRamp * 0.5, s);
  return clamp01(hueAlpha * satAlpha);
}

/**
 * Evaluates a single MaskLayer's coverage alpha in `[0.0, 1.0]` at post-crop UV `(u, v)`
 * and normalized sRGB pixel `(r, g, b)`. Matches Sprint 5 Section 4.1 & D13 Section 3.2 verbatim across
 * WebGL2, Canvas2D CPU fallback, and Rust export.
 */
export function evaluateMaskAlphaPixel(
  mask: MaskLayer,
  u: number,
  v: number,
  r: number,
  g: number,
  b: number,
  aspect = 1.0
): number {
  if (!mask.enabled) return 0.0;

  let rawAlpha = 0.0;
  if (mask.type === "linear") {
    const dx = mask.endX - mask.startX;
    const dy = mask.endY - mask.startY;
    const lenSq = Math.max(dx * dx + dy * dy, 1e-6);
    const t = clamp01(((u - mask.startX) * dx + (v - mask.startY) * dy) / lenSq);
    rawAlpha = 1.0 - smoothstep(0.0, 1.0, t);
  } else if (mask.type === "radial") {
    const rx = Math.max(mask.radiusX, 0.02);
    const ry = Math.max(mask.radiusY, 0.02);
    const nx = (u - mask.centerX) / rx;
    const ny = (v - mask.centerY) / ry;
    const dist = Math.sqrt(nx * nx + ny * ny);
    const inner = Math.min(0.999, Math.max(0.0, 1.0 - mask.feather / 100.0));
    rawAlpha = 1.0 - smoothstep(inner, 1.0, dist);
  } else if (mask.type === "luminance") {
    rawAlpha = evalLuminanceRangePixel(r, g, b, mask.lumaMin, mask.lumaMax, mask.feather);
  } else if (mask.type === "brush" || mask.type === "alphaMap") {
    let acc = 0.0;
    if (mask.type === "alphaMap") {
      const decoded = decodeMaskAlphaMap(mask.alphaMap);
      acc = sampleDecodedAlphaMapBilinear(decoded, u, v);
      acc = applyMaskEdgeAndDensity(acc, mask.refineEdge ?? 0, 100);
    }
    // Capsule-SDF Brush mask (or brush refinement strokes on top of alphaMap)
    const strokes = mask.brushStrokes;
    if (Array.isArray(strokes) && strokes.length > 0) {
      const safeAspect = Number.isFinite(aspect) && aspect > 1e-4 ? aspect : 1.0;
      const px = u * safeAspect;
      const py = v;
      const n = Math.min(strokes.length, MAX_BRUSH_STROKES);
      for (let i = 0; i < n; i++) {
        const s = strokes[i];
        const ax = s.x0 * safeAspect;
        const ay = s.y0;
        const bx = s.x1 * safeAspect;
        const by = s.y1;
        const pax = px - ax;
        const pay = py - ay;
        const bax = bx - ax;
        const bay = by - ay;
        const h = clamp01((pax * bax + pay * bay) / Math.max(bax * bax + bay * bay, 1e-6));
        const dx = pax - bax * h;
        const dy = pay - bay * h;
        const dist = Math.sqrt(dx * dx + dy * dy);
        const rad = Math.min(0.25, Math.max(0.005, s.radius));
        const feather = Math.min(100.0, Math.max(0.0, s.feather));
        const flow = Math.min(100.0, Math.max(1.0, s.flow));
        const inner = rad * Math.min(0.999, Math.max(0.0, 1.0 - feather / 100.0));
        const sa = (1.0 - smoothstep(inner, Math.max(rad, inner + 1e-4), dist)) * (flow / 100.0);
        acc = !s.erase ? clamp01(acc + (1.0 - acc) * sa) : clamp01(acc * (1.0 - sa));
      }
    }
    rawAlpha = acc;
  } else {
    // Color Range mask (ARCH-036 Spec §3.1 verbatim)
    rawAlpha = evalColorRangePixel(r, g, b, mask.colorHue, mask.colorSatMin, mask.colorRange, mask.colorFeather);
  }

  // Apply primary mask inversion FIRST, then composable boolean Add / Subtract / Intersect
  // sub-masks AFTER (matches Desktop Rust & pro darkroom "Auto Sky -> Invert -> Subtract Brush" workflow!)
  let alpha = mask.inverted ? 1.0 - rawAlpha : rawAlpha;
  if (Array.isArray(mask.subMasks) && mask.subMasks.length > 0) {
    alpha = applyComposableSubMasks(alpha, mask.subMasks, u, v, aspect);
  }
  const inter = mask.intersect;
  if (inter && alpha > 0.001) {
    if (inter.mode === "luminance") {
      alpha *= evalLuminanceRangePixel(r, g, b, inter.lumaMin, inter.lumaMax, inter.feather);
    } else if (inter.mode === "colorRange") {
      alpha *= evalColorRangePixel(r, g, b, inter.colorHue, inter.colorSatMin, inter.colorRange, inter.feather);
    }
  }
  const density = mask.density ?? 100;
  if (density < 99.999) {
    alpha *= clamp01(density / 100.0);
  }
  return clamp01(alpha);
}

export interface LocalMaskSpatialSamples {
  blurClarity?: readonly [number, number, number];
  blurSharp?: readonly [number, number, number];
  blurTexInner?: readonly [number, number, number];
  blurTexOuter?: readonly [number, number, number];
  blurDenoise?: readonly [number, number, number];
  baseRgb?: readonly [number, number, number];
}

function rotateHueSrgb(r: number, g: number, b: number, hueShiftDeg: number): [number, number, number] {
  const maxC = r > g ? (r > b ? r : b) : g > b ? g : b;
  const minC = r < g ? (r < b ? r : b) : g < b ? g : b;
  const delta = maxC - minC;
  if (delta <= 1e-5 || maxC <= 1e-5) return [r, g, b];
  const s = delta / maxC;
  const v = maxC;
  let h: number;
  if (maxC === r) h = 60.0 * ((g - b) / delta + (g < b ? 6.0 : 0.0));
  else if (maxC === g) h = 60.0 * ((b - r) / delta + 2.0);
  else h = 60.0 * ((r - g) / delta + 4.0);
  h = (((h + hueShiftDeg) % 360.0) + 360.0) % 360.0;
  const c = v * s;
  const sector = h / 60.0;
  const x = c * (1.0 - Math.abs((sector % 2.0) - 1.0));
  const m = v - c;
  let nr = 0, ng = 0, nb = 0;
  if (sector < 1.0) { nr = c; ng = x; }
  else if (sector < 2.0) { nr = x; ng = c; }
  else if (sector < 3.0) { ng = c; nb = x; }
  else if (sector < 4.0) { ng = x; nb = c; }
  else if (sector < 5.0) { nr = x; nb = c; }
  else { nr = c; nb = x; }
  return [clamp01(nr + m), clamp01(ng + m), clamp01(nb + m)];
}

/**
 * Applies a single mask's local adjustments (including v0.84.0 linear-light tone science
 * and all 16 pro sliders) to `(inR, inG, inB)`.
 */
export function applyLocalMaskAdjustmentsPixel(
  inR: number,
  inG: number,
  inB: number,
  adj: Partial<MaskAdjustments>,
  blurClarity?: readonly [number, number, number],
  blurSharp?: readonly [number, number, number],
  processVersion = 2,
  spatial?: LocalMaskSpatialSamples
): [number, number, number] {
  let r = clamp01(inR);
  let g = clamp01(inG);
  let b = clamp01(inB);

  const exposure = adj.exposure ?? 0;
  const contrast = adj.contrast ?? 0;
  const highlights = adj.highlights ?? 0;
  const shadows = adj.shadows ?? 0;
  const whites = adj.whites ?? 0;
  const blacks = adj.blacks ?? 0;
  const temperature = adj.temperature ?? 0;
  const tint = adj.tint ?? 0;
  const hueShift = adj.hueShift ?? 0;
  const vibrance = adj.vibrance ?? 0;
  const saturation = adj.saturation ?? 0;
  const texture = adj.texture ?? 0;
  const clarity = adj.clarity ?? 0;
  const dehaze = adj.dehaze ?? 0;
  const sharpness = adj.sharpness ?? 0;
  const denoise = adj.denoise ?? 0;

  const baseR = spatial?.baseRgb ? spatial.baseRgb[0] : inR;
  const baseG = spatial?.baseRgb ? spatial.baseRgb[1] : inG;
  const baseB = spatial?.baseRgb ? spatial.baseRgb[2] : inB;
  const effBlurClarity = spatial?.blurClarity ?? blurClarity;
  const effBlurSharp = spatial?.blurSharp ?? blurSharp;

  // 0. Local Bilateral Denoise (runs FIRST so local Exposure/Clarity never amplify noise)
  if (denoise > 1e-4 && spatial?.blurDenoise) {
    const nrBlend = (denoise / 100.0) * 0.88;
    r = clamp01(r + (spatial.blurDenoise[0] - baseR) * nrBlend);
    g = clamp01(g + (spatial.blurDenoise[1] - baseG) * nrBlend);
    b = clamp01(b + (spatial.blurDenoise[2] - baseB) * nrBlend);
  }

  // 1-2. Tone & WB Core:
  //   v2: Linear-Light Luminance-Conserving WB -> Linear EV Exposure -> White-Point-Anchored Log2 Highlights +
  //       Perceptual-Toe Shadows -> Decoupled Whites/Blacks -> 18%-Gray Log S-Curve Contrast -> Filmic Rolloff
  //   v1: Legacy sRGB WB -> gamma-2.2 Exposure -> Contrast -> Highlights/Shadows/Whites/Blacks
  const hasWb = Math.abs(temperature) > 1e-4 || Math.abs(tint) > 1e-4;
  const hasTone =
    hasWb ||
    Math.abs(exposure) > 1e-4 ||
    Math.abs(highlights) > 1e-4 ||
    Math.abs(shadows) > 1e-4 ||
    Math.abs(whites) > 1e-4 ||
    Math.abs(blacks) > 1e-4 ||
    Math.abs(contrast) > 1e-4;

  if (hasTone) {
    if (processVersion >= 2) {
      let lr = srgbToLinear(r);
      let lg = srgbToLinear(g);
      let lb = srgbToLinear(b);

      let wbMaxGain = 1.0;
      if (hasWb) {
        const mt = temperature / 100.0;
        const mg = tint / 100.0;
        const gR = Math.pow(2.0, mt * 0.42 + mg * 0.08);
        const gG = Math.pow(2.0, -mg * 0.32);
        const gB = Math.pow(2.0, -mt * 0.42 + mg * 0.08);
        const wbNorm = 1.0 / Math.max(1e-5, 0.2126 * gR + 0.7152 * gG + 0.0722 * gB);
        const nr = gR * wbNorm;
        const ng = gG * wbNorm;
        const nb = gB * wbNorm;
        wbMaxGain = nr > ng ? (nr > nb ? nr : nb) : ng > nb ? ng : nb;
        lr = lr * nr; if (lr < 0.0) lr = 0.0;
        lg = lg * ng; if (lg < 0.0) lg = 0.0;
        lb = lb * nb; if (lb < 0.0) lb = 0.0;
      }

      if (Math.abs(exposure) > 1e-4) {
        const expLin = Math.pow(2.0, exposure);
        lr *= expLin;
        lg *= expLin;
        lb *= expLin;
      }

      if (Math.abs(highlights) > 1e-4 || Math.abs(shadows) > 1e-4) {
        const yRaw = 0.2126 * lr + 0.7152 * lg + 0.0722 * lb;
        const Y = yRaw > 1e-6 ? yRaw : 1e-6;
        let gainH = 1.0;
        if (highlights < -1e-4) {
          const ev = Math.log2(Y);
          const wHSdr = smoothstep(-2.8, -0.35, ev) * (1.0 - 0.62 * smoothstep(-0.38, 0.08, ev));
          const wHHdr = smoothstep(-0.35, 2.2, ev);
          const wH = wHSdr > wHHdr ? wHSdr : wHHdr;
          gainH = Math.pow(2.0, (highlights / 100.0) * 1.05 * wH);
        } else if (highlights > 1e-4) {
          const ev = Math.log2(Y);
          const wH = smoothstep(-2.8, 0.0, ev);
          gainH = Math.pow(2.0, (highlights / 100.0) * 0.9 * wH);
        }
        let gainS = 1.0;
        if (Math.abs(shadows) > 1e-4) {
          const pL = linearToSrgb(Y < 1.0 ? Y : 1.0);
          const wS = (1.0 - smoothstep(0.0, 0.56, pL)) * smoothstep(0.0, 0.14, pL);
          gainS = Math.pow(2.0, (shadows / 100.0) * 1.35 * wS);
        }
        const gainHS = gainH * gainS;
        lr *= gainHS;
        lg *= gainHS;
        lb *= gainHS;
      }

      if (Math.abs(whites) > 1e-4 || Math.abs(blacks) > 1e-4) {
        const y2Raw = 0.2126 * lr + 0.7152 * lg + 0.0722 * lb;
        const Y2 = y2Raw > 1e-6 ? y2Raw : 1e-6;
        const whiteMask = smoothstep(0.15, 0.65, Y2);
        const gainW = Math.abs(whites) > 1e-4 ? Math.pow(2.0, (whites / 100.0) * 1.1 * whiteMask) : 1.0;
        const blackBase = clamp01(1.0 - Y2 / 0.18);
        const blackOff = (blacks / 100.0) * 0.045 * blackBase * blackBase;
        lr = lr * gainW + blackOff; if (lr < 0.0) lr = 0.0;
        lg = lg * gainW + blackOff; if (lg < 0.0) lg = 0.0;
        lb = lb * gainW + blackOff; if (lb < 0.0) lb = 0.0;
      }

      if (Math.abs(contrast) > 1e-4) {
        const ycRaw = 0.2126 * lr + 0.7152 * lg + 0.0722 * lb;
        if (ycRaw > 1e-6) {
          const contrastPow =
            contrast >= 0.0
              ? 1.0 + (contrast / 100.0) * 0.65
              : 1.0 / (1.0 + (-contrast / 100.0) * 0.55);
          const yOut = 0.18 * Math.pow(ycRaw / 0.18, contrastPow);
          const sc = yOut / ycRaw;
          lr *= sc;
          lg *= sc;
          lb *= sc;
        }
      }

      // Ratio-preserving filmic highlight rolloff when lifting WB / exposure / whites / contrast
      const expPos = exposure > 0 ? Math.pow(2.0, exposure) : 1.0;
      const whitePos = whites > 0 ? Math.pow(2.0, (whites / 100.0) * 1.1) : 1.0;
      const contrastPos = contrast > 0 ? 0.18 * Math.pow(1.0 / 0.18, 1.0 + (contrast / 100.0) * 0.65) : 1.0;
      const rawH = wbMaxGain * expPos * whitePos * contrastPos;
      const hdrHeadroom = rawH < 1.0 ? 1.0 : rawH > 4.0 ? 4.0 : rawH;
      const peak = lr > lg ? (lr > lb ? lr : lb) : lg > lb ? lg : lb;
      if (hdrHeadroom > 1.0001 && peak > 0.72) {
        const kLin = 0.72;
        const mLin = 0.28;
        const wSpan = Math.max(hdrHeadroom - kLin, mLin);
        const a = 1.0 - mLin / wSpan;
        const u = peak - kLin;
        const rawPeakOut = kLin + (mLin * u) / (mLin + a * u);
        const peakOut = rawPeakOut < 1.0 ? rawPeakOut : 1.0;
        const sc = peakOut / peak;
        lr *= sc;
        lg *= sc;
        lb *= sc;
        if (peak > 1.0) {
          const d = smoothstep(1.0, 3.5, peak) * 0.55;
          lr += (peakOut - lr) * d;
          lg += (peakOut - lg) * d;
          lb += (peakOut - lb) * d;
        }
      }

      r = clamp01(linearToSrgb(lr > 0.0 ? lr : 0.0));
      g = clamp01(linearToSrgb(lg > 0.0 ? lg : 0.0));
      b = clamp01(linearToSrgb(lb > 0.0 ? lb : 0.0));
    } else {
      // Legacy v1 sRGB WB & gamma-2.2 local tone math
      if (hasWb) {
        const t = temperature / 100.0;
        const gShift = tint / 100.0;
        r *= 1.0 + t * 0.25 + gShift * 0.05;
        g *= 1.0 - gShift * 0.2;
        b *= 1.0 - t * 0.25 + gShift * 0.05;
      }
      if (Math.abs(exposure) > 1e-4) {
        const expGain = Math.pow(2.0, exposure / 2.2);
        r = clamp01((r > 0 ? r : 0) * expGain);
        g = clamp01((g > 0 ? g : 0) * expGain);
        b = clamp01((b > 0 ? b : 0) * expGain);
      } else {
        r = clamp01(r);
        g = clamp01(g);
        b = clamp01(b);
      }
      if (Math.abs(contrast) > 1e-4) {
        const slope = 1.0 + contrast / 200.0;
        r = clamp01((r - 0.5) * slope + 0.5);
        g = clamp01((g - 0.5) * slope + 0.5);
        b = clamp01((b - 0.5) * slope + 0.5);
      }
      if (Math.abs(highlights) > 1e-4 || Math.abs(shadows) > 1e-4 || Math.abs(whites) > 1e-4 || Math.abs(blacks) > 1e-4) {
        const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        const shadowMask = (1.0 - lum) * (1.0 - lum);
        const highlightMask = lum * lum;
        const blackBase = clamp01(1.0 - lum * 2.0);
        const whiteBase = clamp01((lum - 0.5) * 2.0);
        const delta =
          (shadows / 100.0) * 0.45 * shadowMask +
          (highlights / 100.0) * 0.45 * highlightMask +
          (blacks / 100.0) * 0.35 * blackBase * blackBase +
          (whites / 100.0) * 0.35 * whiteBase * whiteBase;
        r = clamp01(r + delta);
        g = clamp01(g + delta);
        b = clamp01(b + delta);
      }
    }
  }

  // 3. Local Atmospheric Dehaze
  if (Math.abs(dehaze) > 1e-4) {
    const dh = dehaze / 100.0;
    const minC = r < g ? (r < b ? r : b) : g < b ? g : b;
    let jDark = minC;
    if (effBlurClarity) {
      const minB = effBlurClarity[0] < effBlurClarity[1]
        ? (effBlurClarity[0] < effBlurClarity[2] ? effBlurClarity[0] : effBlurClarity[2])
        : (effBlurClarity[1] < effBlurClarity[2] ? effBlurClarity[1] : effBlurClarity[2]);
      jDark = minC * 0.65 + minB * 0.35;
    }
    if (dh > 0.0) {
      const atmA = 0.96;
      const t = Math.max(0.24, Math.min(1.0, 1.0 - 0.72 * dh * (jDark / atmA)));
      const recR = clamp01((r - atmA) / t + atmA);
      const recG = clamp01((g - atmA) / t + atmA);
      const recB = clamp01((b - atmA) / t + atmA);
      const lumRec = 0.2126 * recR + 0.7152 * recG + 0.0722 * recB;
      const satBoost = 1.0 + dh * 0.16;
      r = clamp01(lumRec + (recR - lumRec) * satBoost);
      g = clamp01(lumRec + (recG - lumRec) * satBoost);
      b = clamp01(lumRec + (recB - lumRec) * satBoost);
    } else {
      const mist = Math.max(0.0, Math.min(0.72, -dh * 0.65 * (0.45 + 0.55 * (1.0 - jDark))));
      r = clamp01(r + (0.94 - r) * mist);
      g = clamp01(g + (0.94 - g) * mist);
      b = clamp01(b + (0.94 - b) * mist);
    }
  }

  // 4. Smooth Local Hue Shift (-180..180 deg)
  if (Math.abs(hueShift) > 1e-4) {
    [r, g, b] = rotateHueSrgb(r, g, b, hueShift);
  }

  // 5. Skin-Tone Protected Local Vibrance
  if (Math.abs(vibrance) > 1e-4) {
    [r, g, b] = applyV2VibranceToRgb(r, g, b, vibrance / 100.0);
  }

  // 6. Saturation
  if (Math.abs(saturation) > 1e-4) {
    const lumSat = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const satScale = 1.0 + saturation / 100.0;
    r = clamp01(lumSat + (r - lumSat) * satScale);
    g = clamp01(lumSat + (g - lumSat) * satScale);
    b = clamp01(lumSat + (b - lumSat) * satScale);
  }

  // 7. Local Texture (medium-frequency band-pass detail from post-denoise buffer)
  if (Math.abs(texture) > 1e-4 && spatial?.blurTexInner && spatial?.blurTexOuter) {
    const bpR = Math.max(-0.18, Math.min(0.18, spatial.blurTexInner[0] - spatial.blurTexOuter[0]));
    const bpG = Math.max(-0.18, Math.min(0.18, spatial.blurTexInner[1] - spatial.blurTexOuter[1]));
    const bpB = Math.max(-0.18, Math.min(0.18, spatial.blurTexInner[2] - spatial.blurTexOuter[2]));
    const dL = Math.abs(0.2126 * bpR + 0.7152 * bpG + 0.0722 * bpB);
    const edgeStop = Math.exp(-((dL / 0.22) * (dL / 0.22)));
    const tScale = (texture / 100.0) * 1.60 * edgeStop;
    r = clamp01(r + bpR * tScale);
    g = clamp01(g + bpG * tScale);
    b = clamp01(b + bpB * tScale);
  }

  // 8. Local Clarity (post-denoise high-pass detail)
  if (effBlurClarity && Math.abs(clarity) > 1e-4) {
    const lumC = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const midMask = 4.0 * lumC * (1.0 - lumC);
    const gain = (clarity / 100.0) * 0.85 * midMask;
    r = clamp01(r + (baseR - effBlurClarity[0]) * gain);
    g = clamp01(g + (baseG - effBlurClarity[1]) * gain);
    b = clamp01(b + (baseB - effBlurClarity[2]) * gain);
  }

  // 9. Local Sharpness (post-denoise unsharp detail)
  if (effBlurSharp && sharpness > 1e-4) {
    const gain = (sharpness / 100.0) * 1.2;
    r = clamp01(r + (baseR - effBlurSharp[0]) * gain);
    g = clamp01(g + (baseG - effBlurSharp[1]) * gain);
    b = clamp01(b + (baseB - effBlurSharp[2]) * gain);
  }

  return [clamp01(r), clamp01(g), clamp01(b)];
}

/**
 * Display-only Ruby-Red Mask Overlay (`#e62e2e` @ 55% alpha, Section 4.3).
 * Preview ONLY — never baked into export or histogram!
 */
export function applyMaskOverlayPixel(
  r: number,
  g: number,
  b: number,
  overlayAlpha: number
): [number, number, number] {
  const blend = clamp01(0.55 * clamp01(overlayAlpha));
  if (blend <= 1e-4) return [clamp01(r), clamp01(g), clamp01(b)];
  return [
    clamp01(r + (0.9 - r) * blend),
    clamp01(g + (0.18 - g) * blend),
    clamp01(b + (0.18 - b) * blend),
  ];
}

// ============================================================================
// Full-Frame Multi-Mask Post-Pass (Stage F.5 + G.1 Ruby Overlay + G.2 Clipping)
// ============================================================================

export interface MaskPassContext {
  outW: number;
  outH: number;
  invOutW: number;
  invOutH: number;
  startX: number;
  applyCrop: boolean;
  edits: EditSettings;
  activeMasks: readonly MaskLayer[];
  activeMaskIndex: number;
  showMaskOverlay: boolean;
  checkClipping: boolean;
  showShadowClipping: boolean;
  showHighlightClipping: boolean;
  dst: Uint8ClampedArray;
  unclippedDst: Uint8ClampedArray | null;
  /** Optional Float32 RGB destination when Sharpness/Grain run AFTER Local Masks (v0.84.0). */
  dstRgb?: Float32Array | null;
  /** Optional Float32 overlay-alpha output buffer for display-only Ruby-Red overlay after Grain. */
  overlayAlphaOut?: Float32Array | null;
  ditherEnabled?: boolean;
}

function sampleCrossBlurRgb(
  buf: Float32Array,
  rowOff: number,
  rowUpOff: number,
  rowDnOff: number,
  x: number,
  rad: number,
  startX: number,
  maxX: number
): [number, number, number] {
  const xLt = x - rad >= startX ? x - rad : startX;
  const xRt = x + rad < maxX ? x + rad : maxX;
  const lIdx = (rowOff + xLt) * 3;
  const rIdx = (rowOff + xRt) * 3;
  const uIdx = (rowUpOff + x) * 3;
  const dIdx = (rowDnOff + x) * 3;
  return [
    0.25 * (buf[lIdx] + buf[rIdx] + buf[uIdx] + buf[dIdx]),
    0.25 * (buf[lIdx + 1] + buf[rIdx + 1] + buf[uIdx + 1] + buf[dIdx + 1]),
    0.25 * (buf[lIdx + 2] + buf[rIdx + 2] + buf[uIdx + 2] + buf[dIdx + 2]),
  ];
}

function sampleBilateral5Rgb(
  buf: Float32Array,
  cIdx: number,
  rowOff: number,
  rowUpOff: number,
  rowDnOff: number,
  x: number,
  rad: number,
  startX: number,
  maxX: number,
  sigmaR: number
): [number, number, number] {
  const cR = buf[cIdx];
  const cG = buf[cIdx + 1];
  const cB = buf[cIdx + 2];
  const lum0 = 0.2126 * cR + 0.7152 * cG + 0.0722 * cB;
  const invSigSq = 1.0 / (sigmaR * sigmaR);
  const xLt = x - rad >= startX ? x - rad : startX;
  const xRt = x + rad < maxX ? x + rad : maxX;
  const nIdx0 = (rowOff + xLt) * 3;
  const nIdx1 = (rowOff + xRt) * 3;
  const nIdx2 = (rowUpOff + x) * 3;
  const nIdx3 = (rowDnOff + x) * 3;
  let sumR = cR, sumG = cG, sumB = cB, sumW = 1.0;
  const taps = [nIdx0, nIdx1, nIdx2, nIdx3];
  for (let k = 0; k < 4; k++) {
    const ti = taps[k];
    const tr = buf[ti], tg = buf[ti + 1], tb = buf[ti + 2];
    const dL = 0.2126 * tr + 0.7152 * tg + 0.0722 * tb - lum0;
    const w = Math.exp(-(dL * dL) * invSigSq);
    sumR += tr * w; sumG += tg * w; sumB += tb * w; sumW += w;
  }
  const invW = 1.0 / sumW;
  return [sumR * invW, sumG * invW, sumB * invW];
}

/**
 * Applies the display-only Ruby-Red mask overlay onto `dst` AFTER Sharpness, Film Grain,
 * and TPDF Dithering (preview only; never touches `unclippedDst` or export buffers).
 */
export function applyMaskOverlayToRgba(
  dst: Uint8ClampedArray,
  overlayAlphaBuf: Float32Array,
  outW: number,
  outH: number,
  startX: number,
  showShadowClipping: boolean,
  showHighlightClipping: boolean
): void {
  const checkClip = showShadowClipping || showHighlightClipping;
  for (let y = 0; y < outH; y++) {
    const rowOff = y * outW;
    for (let x = startX; x < outW; x++) {
      const pxIdx = rowOff + x;
      const alpha = overlayAlphaBuf[pxIdx];
      if (alpha <= 0.001) continue;
      const d4 = pxIdx << 2;
      if (
        checkClip &&
        ((showHighlightClipping && dst[d4] === 255 && dst[d4 + 1] === 36 && dst[d4 + 2] === 36) ||
          (showShadowClipping && dst[d4] === 36 && dst[d4 + 1] === 110 && dst[d4 + 2] === 255))
      ) {
        continue;
      }
      const blend = 0.55 * clamp01(alpha);
      const r = dst[d4] / 255.0;
      const g = dst[d4 + 1] / 255.0;
      const b = dst[d4 + 2] / 255.0;
      dst[d4] = (clamp01(r + (0.9 - r) * blend) * 255.0 + 0.5) | 0;
      dst[d4 + 1] = (clamp01(g + (0.18 - g) * blend) * 255.0 + 0.5) | 0;
      dst[d4 + 2] = (clamp01(b + (0.18 - b) * blend) * 255.0 + 0.5) | 0;
    }
  }
}

export function runMaskPostPass(
  maskRgb: Float32Array,
  ctx: MaskPassContext
): void {
  const {
    outW,
    outH,
    invOutW,
    invOutH,
    startX,
    applyCrop,
    edits,
    activeMasks,
    activeMaskIndex,
    showMaskOverlay,
    checkClipping,
    showShadowClipping,
    showHighlightClipping,
    dst,
    unclippedDst,
    dstRgb = null,
    overlayAlphaOut = null,
    ditherEnabled = false,
  } = ctx;

  const maskCount = activeMasks.length;
  const pv = edits.processVersion === 1 ? 1 : 2;
  const anyMaskNeedsClarity = activeMasks.some(
    (m) => m.enabled && (Math.abs(m.adjustments.clarity) > 1e-4 || Math.abs(m.adjustments.dehaze ?? 0) > 1e-4)
  );
  const anyMaskNeedsSharp = activeMasks.some(
    (m) => m.enabled && m.adjustments.sharpness > 1e-4
  );
  const anyMaskNeedsTexture = activeMasks.some(
    (m) => m.enabled && Math.abs(m.adjustments.texture ?? 0) > 1e-4
  );
  const anyMaskNeedsDenoise = activeMasks.some(
    (m) => m.enabled && (m.adjustments.denoise ?? 0) > 1e-4
  );
  const clarityRad = getClarityRadius(outW, outH);
  const sharpRad = getSharpnessRadius(outW, outH);
  const [texR1, texR2] = getTextureRadii(outW, outH);
  const nrRad = getDenoiseRadius(outW, outH);
  const maxX = outW - 1;
  const maxY = outH - 1;
  const cropX = edits.cropX;
  const cropY = edits.cropY;
  const invCropW = 1.0 / Math.max(edits.cropW, 1e-4);
  const invCropH = 1.0 / Math.max(edits.cropH, 1e-4);
  const postCropAspect = applyCrop
    ? outW / Math.max(outH, 1)
    : (outW * Math.max(edits.cropW, 1e-4)) / Math.max(outH * Math.max(edits.cropH, 1e-4), 1);
  const hiClipThresh = 254.0 / 255.0 - 1e-6;
  const shClipThresh = 1.0 / 255.0 + 1e-6;

  for (let y = 0; y < outH; y++) {
    const vOut = outH > 1 ? y * invOutH : 0.5;
    const maskV = applyCrop ? vOut : clamp01((vOut - cropY) * invCropH);
    const rowOff = y * outW;

    if (dstRgb && startX > 0) {
      for (let x = 0; x < startX; x++) {
        const pxIdx = rowOff + x;
        const c3 = pxIdx * 3;
        dstRgb[c3] = maskRgb[c3];
        dstRgb[c3 + 1] = maskRgb[c3 + 1];
        dstRgb[c3 + 2] = maskRgb[c3 + 2];
        if (overlayAlphaOut) overlayAlphaOut[pxIdx] = 0;
      }
    }

    const rowUpCOff = anyMaskNeedsClarity ? (y > clarityRad ? y - clarityRad : 0) * outW : 0;
    const rowDnCOff = anyMaskNeedsClarity ? (y + clarityRad < maxY ? y + clarityRad : maxY) * outW : 0;
    const rowUpSOff = anyMaskNeedsSharp ? (y > sharpRad ? y - sharpRad : 0) * outW : 0;
    const rowDnSOff = anyMaskNeedsSharp ? (y + sharpRad < maxY ? y + sharpRad : maxY) * outW : 0;
    const rowUpT1Off = anyMaskNeedsTexture ? (y > texR1 ? y - texR1 : 0) * outW : 0;
    const rowDnT1Off = anyMaskNeedsTexture ? (y + texR1 < maxY ? y + texR1 : maxY) * outW : 0;
    const rowUpT2Off = anyMaskNeedsTexture ? (y > texR2 ? y - texR2 : 0) * outW : 0;
    const rowDnT2Off = anyMaskNeedsTexture ? (y + texR2 < maxY ? y + texR2 : maxY) * outW : 0;
    const rowUpNrOff = anyMaskNeedsDenoise ? (y > nrRad ? y - nrRad : 0) * outW : 0;
    const rowDnNrOff = anyMaskNeedsDenoise ? (y + nrRad < maxY ? y + nrRad : maxY) * outW : 0;

    for (let x = startX; x < outW; x++) {
      const pxIdx = rowOff + x;
      const cIdx = pxIdx * 3;
      const dstIdx = pxIdx << 2;

      const baseR = maskRgb[cIdx];
      const baseG = maskRgb[cIdx + 1];
      const baseB = maskRgb[cIdx + 2];
      let r = baseR;
      let g = baseG;
      let b = baseB;

      const uOut = outW > 1 ? x * invOutW : 0.5;
      const maskU = applyCrop ? uOut : clamp01((uOut - cropX) * invCropW);

      let blurClarity: [number, number, number] | undefined;
      let blurSharp: [number, number, number] | undefined;
      let blurTexInner: [number, number, number] | undefined;
      let blurTexOuter: [number, number, number] | undefined;
      let overlayAlpha = 0.0;

      for (let m = 0; m < maskCount; m++) {
        const mask = activeMasks[m];
        const alpha = evaluateMaskAlphaPixel(mask, maskU, maskV, baseR, baseG, baseB, postCropAspect);
        if (m === activeMaskIndex) {
          overlayAlpha = alpha;
        }
        if (alpha <= 0.001) continue;

        const adj = mask.adjustments;
        if (
          anyMaskNeedsClarity &&
          (Math.abs(adj.clarity) > 1e-4 || Math.abs(adj.dehaze ?? 0) > 1e-4) &&
          !blurClarity
        ) {
          blurClarity = sampleCrossBlurRgb(maskRgb, rowOff, rowUpCOff, rowDnCOff, x, clarityRad, startX, maxX);
        }
        if (anyMaskNeedsSharp && adj.sharpness > 1e-4 && !blurSharp) {
          blurSharp = sampleCrossBlurRgb(maskRgb, rowOff, rowUpSOff, rowDnSOff, x, sharpRad, startX, maxX);
        }
        if (anyMaskNeedsTexture && Math.abs(adj.texture ?? 0) > 1e-4 && !blurTexInner) {
          const c1 = sampleCrossBlurRgb(maskRgb, rowOff, rowUpT1Off, rowDnT1Off, x, texR1, startX, maxX);
          const c2 = sampleCrossBlurRgb(maskRgb, rowOff, rowUpT2Off, rowDnT2Off, x, texR2, startX, maxX);
          blurTexInner = [
            (2.0 * baseR + 4.0 * c1[0]) / 6.0,
            (2.0 * baseG + 4.0 * c1[1]) / 6.0,
            (2.0 * baseB + 4.0 * c1[2]) / 6.0,
          ];
          blurTexOuter = [
            (2.0 * baseR + 4.0 * c2[0]) / 6.0,
            (2.0 * baseG + 4.0 * c2[1]) / 6.0,
            (2.0 * baseB + 4.0 * c2[2]) / 6.0,
          ];
        }
        let blurDenoise: [number, number, number] | undefined;
        if (anyMaskNeedsDenoise && (adj.denoise ?? 0) > 1e-4) {
          const sigmaR = 0.035 + ((adj.denoise ?? 0) / 100.0) * 0.18;
          blurDenoise = sampleBilateral5Rgb(
            maskRgb, cIdx, rowOff, rowUpNrOff, rowDnNrOff, x, nrRad, startX, maxX, sigmaR
          );
        }

        const [ar, ag, ab] = applyLocalMaskAdjustmentsPixel(
          r,
          g,
          b,
          adj,
          blurClarity,
          blurSharp,
          pv,
          {
            blurClarity,
            blurSharp,
            blurTexInner,
            blurTexOuter,
            blurDenoise,
            baseRgb: [baseR, baseG, baseB],
          }
        );
        r = r + (ar - r) * alpha;
        g = g + (ag - g) * alpha;
        b = b + (ab - b) * alpha;
      }

      if (dstRgb) {
        dstRgb[cIdx] = clamp01(r);
        dstRgb[cIdx + 1] = clamp01(g);
        dstRgb[cIdx + 2] = clamp01(b);
        if (overlayAlphaOut) overlayAlphaOut[pxIdx] = overlayAlpha;
        continue;
      }

      const preR = clamp01(r);
      const preG = clamp01(g);
      const preB = clamp01(b);
      if (ditherEnabled) {
        const tpdf = computeTpdfDitherOffset(x, y);
        r = applyTpdfDitherChannel(preR, tpdf);
        g = applyTpdfDitherChannel(preG, tpdf);
        b = applyTpdfDitherChannel(preB, tpdf);
      } else {
        r = preR;
        g = preG;
        b = preB;
      }

      const ditheredR8 = (clamp01(r) * 255 + 0.5) | 0;
      const ditheredG8 = (clamp01(g) * 255 + 0.5) | 0;
      const ditheredB8 = (clamp01(b) * 255 + 0.5) | 0;
      if (unclippedDst) {
        unclippedDst[dstIdx] = ditheredR8;
        unclippedDst[dstIdx + 1] = ditheredG8;
        unclippedDst[dstIdx + 2] = ditheredB8;
      }

      if (showMaskOverlay && overlayAlpha > 0.001) {
        const blend = 0.55 * overlayAlpha;
        r = r + (0.9 - r) * blend;
        g = g + (0.18 - g) * blend;
        b = b + (0.18 - b) * blend;
      }

      if (
        checkClipping &&
        showHighlightClipping &&
        preR >= hiClipThresh && preG >= hiClipThresh && preB >= hiClipThresh
      ) {
        dst[dstIdx] = 255;
        dst[dstIdx + 1] = 36;
        dst[dstIdx + 2] = 36;
      } else if (
        checkClipping &&
        showShadowClipping &&
        preR <= shClipThresh && preG <= shClipThresh && preB <= shClipThresh
      ) {
        dst[dstIdx] = 36;
        dst[dstIdx + 1] = 110;
        dst[dstIdx + 2] = 255;
      } else if (showMaskOverlay && overlayAlpha > 0.001) {
        dst[dstIdx] = (clamp01(r) * 255 + 0.5) | 0;
        dst[dstIdx + 1] = (clamp01(g) * 255 + 0.5) | 0;
        dst[dstIdx + 2] = (clamp01(b) * 255 + 0.5) | 0;
      } else {
        dst[dstIdx] = ditheredR8;
        dst[dstIdx + 1] = ditheredG8;
        dst[dstIdx + 2] = ditheredB8;
      }
    }
  }
}
