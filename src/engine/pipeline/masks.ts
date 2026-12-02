import {
  EditSettings,
  MAX_BRUSH_STROKES,
  MaskAdjustments,
  MaskLayer,
} from "../../types/darkknight";
import { clamp01, smoothstep } from "./luts";
import { getClarityRadius, getSharpnessRadius } from "./spatial";
import {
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

  let alpha = mask.inverted ? 1.0 - rawAlpha : rawAlpha;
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

/**
 * Applies a single mask's local adjustments (Section 4.2) to `(r, g, b)`.
 */
export function applyLocalMaskAdjustmentsPixel(
  inR: number,
  inG: number,
  inB: number,
  adj: MaskAdjustments,
  blurClarity?: readonly [number, number, number],
  blurSharp?: readonly [number, number, number]
): [number, number, number] {
  let r = clamp01(inR);
  let g = clamp01(inG);
  let b = clamp01(inB);

  // White Balance (temperature, tint)
  if (Math.abs(adj.temperature) > 1e-4 || Math.abs(adj.tint) > 1e-4) {
    const t = adj.temperature / 100.0;
    const gShift = adj.tint / 100.0;
    r *= 1.0 + t * 0.25 + gShift * 0.05;
    g *= 1.0 - gShift * 0.2;
    b *= 1.0 - t * 0.25 + gShift * 0.05;
  }

  // Exposure in gamma 2.2 space: ((c^2.2) * 2^ev)^(1/2.2) === c * 2^(ev/2.2)
  if (Math.abs(adj.exposure) > 1e-4) {
    const expGain = Math.pow(2.0, adj.exposure / 2.2);
    r = clamp01((r > 0 ? r : 0) * expGain);
    g = clamp01((g > 0 ? g : 0) * expGain);
    b = clamp01((b > 0 ? b : 0) * expGain);
  } else {
    r = clamp01(r);
    g = clamp01(g);
    b = clamp01(b);
  }

  // Contrast
  if (Math.abs(adj.contrast) > 1e-4) {
    const slope = 1.0 + adj.contrast / 200.0;
    r = clamp01((r - 0.5) * slope + 0.5);
    g = clamp01((g - 0.5) * slope + 0.5);
    b = clamp01((b - 0.5) * slope + 0.5);
  }

  // Highlights & Shadows
  if (Math.abs(adj.highlights) > 1e-4 || Math.abs(adj.shadows) > 1e-4) {
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const shadowMask = (1.0 - lum) * (1.0 - lum);
    const highlightMask = lum * lum;
    const delta =
      (adj.shadows / 100.0) * 0.45 * shadowMask +
      (adj.highlights / 100.0) * 0.45 * highlightMask;
    r = clamp01(r + delta);
    g = clamp01(g + delta);
    b = clamp01(b + delta);
  }

  // Saturation
  if (Math.abs(adj.saturation) > 1e-4) {
    const lumSat = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const satScale = 1.0 + adj.saturation / 100.0;
    r = clamp01(lumSat + (r - lumSat) * satScale);
    g = clamp01(lumSat + (g - lumSat) * satScale);
    b = clamp01(lumSat + (b - lumSat) * satScale);
  }

  // Local Clarity
  if (blurClarity && Math.abs(adj.clarity) > 1e-4) {
    const lumC = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const midMask = 4.0 * lumC * (1.0 - lumC);
    const gain = (adj.clarity / 100.0) * 0.85 * midMask;
    r = clamp01(r + (inR - blurClarity[0]) * gain);
    g = clamp01(g + (inG - blurClarity[1]) * gain);
    b = clamp01(b + (inB - blurClarity[2]) * gain);
  }

  // Local Sharpness
  if (blurSharp && adj.sharpness > 1e-4) {
    const gain = (adj.sharpness / 100.0) * 1.2;
    r = clamp01(r + (inR - blurSharp[0]) * gain);
    g = clamp01(g + (inG - blurSharp[1]) * gain);
    b = clamp01(b + (inB - blurSharp[2]) * gain);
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
  } = ctx;

  const maskCount = activeMasks.length;
  const anyMaskNeedsClarity = activeMasks.some(
    (m) => m.enabled && Math.abs(m.adjustments.clarity) > 1e-4
  );
  const anyMaskNeedsSharp = activeMasks.some(
    (m) => m.enabled && m.adjustments.sharpness > 1e-4
  );
  const clarityRad = getClarityRadius(outW, outH);
  const sharpRad = getSharpnessRadius(outW, outH);
  const maxX = outW - 1;
  const maxY = outH - 1;
  const cropX = edits.cropX;
  const cropY = edits.cropY;
  const invCropW = 1.0 / Math.max(edits.cropW, 1e-4);
  const invCropH = 1.0 / Math.max(edits.cropH, 1e-4);
  const postCropAspect = applyCrop
    ? outW / Math.max(outH, 1)
    : (outW * Math.max(edits.cropW, 1e-4)) / Math.max(outH * Math.max(edits.cropH, 1e-4), 1);
  const hiClipThresh = 254.0 / 255.0;
  const shClipThresh = 1.0 / 255.0;

  for (let y = 0; y < outH; y++) {
    const vOut = outH > 1 ? y * invOutH : 0.5;
    const maskV = applyCrop ? vOut : clamp01((vOut - cropY) * invCropH);
    const rowOff = y * outW;

    const yUpC = anyMaskNeedsClarity ? (y > clarityRad ? y - clarityRad : 0) : 0;
    const yDnC = anyMaskNeedsClarity
      ? y + clarityRad < maxY
        ? y + clarityRad
        : maxY
      : 0;
    const rowUpCOff = yUpC * outW;
    const rowDnCOff = yDnC * outW;

    const yUpS = anyMaskNeedsSharp ? (y > sharpRad ? y - sharpRad : 0) : 0;
    const yDnS = anyMaskNeedsSharp
      ? y + sharpRad < maxY
        ? y + sharpRad
        : maxY
      : 0;
    const rowUpSOff = yUpS * outW;
    const rowDnSOff = yDnS * outW;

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
      let overlayAlpha = 0.0;

      for (let m = 0; m < maskCount; m++) {
        const mask = activeMasks[m];
        const alpha = evaluateMaskAlphaPixel(mask, maskU, maskV, baseR, baseG, baseB, postCropAspect);
        if (m === activeMaskIndex) {
          overlayAlpha = alpha;
        }
        if (alpha <= 0.001) continue;

        const adj = mask.adjustments;
        if (anyMaskNeedsClarity && Math.abs(adj.clarity) > 1e-4 && !blurClarity) {
          const xLt = x > clarityRad ? x - clarityRad : 0;
          const xRt = x + clarityRad < maxX ? x + clarityRad : maxX;
          const lIdx = (rowOff + xLt) * 3;
          const rIdx = (rowOff + xRt) * 3;
          const uIdx = (rowUpCOff + x) * 3;
          const dIdx = (rowDnCOff + x) * 3;
          blurClarity = [
            0.25 * (maskRgb[lIdx] + maskRgb[rIdx] + maskRgb[uIdx] + maskRgb[dIdx]),
            0.25 *
              (maskRgb[lIdx + 1] +
                maskRgb[rIdx + 1] +
                maskRgb[uIdx + 1] +
                maskRgb[dIdx + 1]),
            0.25 *
              (maskRgb[lIdx + 2] +
                maskRgb[rIdx + 2] +
                maskRgb[uIdx + 2] +
                maskRgb[dIdx + 2]),
          ];
        }
        if (anyMaskNeedsSharp && adj.sharpness > 1e-4 && !blurSharp) {
          const xLt = x > sharpRad ? x - sharpRad : 0;
          const xRt = x + sharpRad < maxX ? x + sharpRad : maxX;
          const lIdx = (rowOff + xLt) * 3;
          const rIdx = (rowOff + xRt) * 3;
          const uIdx = (rowUpSOff + x) * 3;
          const dIdx = (rowDnSOff + x) * 3;
          blurSharp = [
            0.25 * (maskRgb[lIdx] + maskRgb[rIdx] + maskRgb[uIdx] + maskRgb[dIdx]),
            0.25 *
              (maskRgb[lIdx + 1] +
                maskRgb[rIdx + 1] +
                maskRgb[uIdx + 1] +
                maskRgb[dIdx + 1]),
            0.25 *
              (maskRgb[lIdx + 2] +
                maskRgb[rIdx + 2] +
                maskRgb[uIdx + 2] +
                maskRgb[dIdx + 2]),
          ];
        }

        const [ar, ag, ab] = applyLocalMaskAdjustmentsPixel(
          r,
          g,
          b,
          adj,
          blurClarity,
          blurSharp
        );
        r = r + (ar - r) * alpha;
        g = g + (ag - g) * alpha;
        b = b + (ab - b) * alpha;
      }

      const unclippedR8 = (clamp01(r) * 255 + 0.5) | 0;
      const unclippedG8 = (clamp01(g) * 255 + 0.5) | 0;
      const unclippedB8 = (clamp01(b) * 255 + 0.5) | 0;
      if (unclippedDst) {
        unclippedDst[dstIdx] = unclippedR8;
        unclippedDst[dstIdx + 1] = unclippedG8;
        unclippedDst[dstIdx + 2] = unclippedB8;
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
        (r >= hiClipThresh || g >= hiClipThresh || b >= hiClipThresh)
      ) {
        dst[dstIdx] = 255;
        dst[dstIdx + 1] = 36;
        dst[dstIdx + 2] = 36;
      } else if (
        checkClipping &&
        showShadowClipping &&
        (r <= shClipThresh || g <= shClipThresh || b <= shClipThresh)
      ) {
        dst[dstIdx] = 36;
        dst[dstIdx + 1] = 110;
        dst[dstIdx + 2] = 255;
      } else if (showMaskOverlay && overlayAlpha > 0.001) {
        dst[dstIdx] = (clamp01(r) * 255 + 0.5) | 0;
        dst[dstIdx + 1] = (clamp01(g) * 255 + 0.5) | 0;
        dst[dstIdx + 2] = (clamp01(b) * 255 + 0.5) | 0;
      } else {
        dst[dstIdx] = unclippedR8;
        dst[dstIdx + 1] = unclippedG8;
        dst[dstIdx + 2] = unclippedB8;
      }
    }
  }
}
