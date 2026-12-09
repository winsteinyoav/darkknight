import { describe, expect, it } from "vitest";
import {
  applyLocalMaskAdjustments,
  applyMaskLayersToPixel,
  applyMaskOverlayTint,
  clampMaskAdjustments,
  clampMaskLayer,
  computeBrushMaskAlpha,
  computeLinearMaskAlpha,
  computeLuminanceMaskAlpha,
  computeMaskAlpha,
  computeRadialMaskAlpha,
  evaluateMaskAlpha,
  rec709Luminance,
  smoothstep,
} from "../maskMath";
import {
  appendBrushStrokeSegments,
  measurePolylineSimplificationError,
  simplifyBrushPolyline,
} from "../brushStrokeSimplify";
import { evaluateMaskAlphaPixel } from "../colorPipeline";
import {
  MASK_ADJUSTMENT_SPECS,
  MAX_BRUSH_STROKES,
  MAX_MASK_LAYERS,
  createDefaultMaskAdjustments,
  createDefaultMaskLayer,
  formatMaskAdjustmentValue,
  hasMaskAdjustments,
} from "../../types/maskTypes";
import { isCopyGroupModified } from "../../components/CopySettingsModal";
import { areEditsEqual, createDefaultEditSettings, normalizeEditSettings } from "../../types/darkknight";

describe("Sprint 05 — Mask Alpha Geometry & Math", () => {
  describe("smoothstep & Rec.709 luminance", () => {
    it("evaluates standard cubic Hermite smoothstep bounds and midpoint", () => {
      expect(smoothstep(0, 1, -0.5)).toBe(0);
      expect(smoothstep(0, 1, 0)).toBe(0);
      expect(smoothstep(0, 1, 0.5)).toBeCloseTo(0.5, 6);
      expect(smoothstep(0, 1, 1)).toBe(1);
      expect(smoothstep(0, 1, 1.5)).toBe(1);
      expect(smoothstep(0.5, 0.5, 0.4)).toBe(0);
      expect(smoothstep(0.5, 0.5, 0.6)).toBe(1);
    });

    it("computes Rec.709 luminance with exact channel weights", () => {
      expect(rec709Luminance(1, 0, 0)).toBeCloseTo(0.2126, 6);
      expect(rec709Luminance(0, 1, 0)).toBeCloseTo(0.7152, 6);
      expect(rec709Luminance(0, 0, 1)).toBeCloseTo(0.0722, 6);
      expect(rec709Luminance(0.5, 0.5, 0.5)).toBeCloseTo(0.5, 6);
    });
  });

  describe("computeLinearMaskAlpha", () => {
    it("returns 1.0 at/behind start, 0.5 at midpoint, and 0.0 at/past end", () => {
      // Vertical top-down sky filter: start (0.5, 0.15) -> end (0.5, 0.65)
      expect(computeLinearMaskAlpha(0.5, 0.0, 0.5, 0.15, 0.5, 0.65)).toBeCloseTo(1.0, 6);
      expect(computeLinearMaskAlpha(0.5, 0.15, 0.5, 0.15, 0.5, 0.65)).toBeCloseTo(1.0, 6);
      expect(computeLinearMaskAlpha(0.5, 0.4, 0.5, 0.15, 0.5, 0.65)).toBeCloseTo(0.5, 6);
      expect(computeLinearMaskAlpha(0.5, 0.65, 0.5, 0.15, 0.5, 0.65)).toBeCloseTo(0.0, 6);
      expect(computeLinearMaskAlpha(0.5, 0.9, 0.5, 0.15, 0.5, 0.65)).toBeCloseTo(0.0, 6);
    });

    it("decays monotonically along the gradient axis and is invariant perpendicular to it", () => {
      const a1 = computeLinearMaskAlpha(0.1, 0.25, 0.5, 0.15, 0.5, 0.65);
      const a2 = computeLinearMaskAlpha(0.9, 0.25, 0.5, 0.15, 0.5, 0.65);
      const a3 = computeLinearMaskAlpha(0.5, 0.4, 0.5, 0.15, 0.5, 0.65);
      const a4 = computeLinearMaskAlpha(0.5, 0.55, 0.5, 0.15, 0.5, 0.65);

      expect(a1).toBeCloseTo(a2, 6);
      expect(a1).toBeGreaterThan(a3);
      expect(a3).toBeGreaterThan(a4);
      expect(a4).toBeGreaterThan(0);
    });

    it("supports diagonal gradients and handles degenerate zero-length pins safely", () => {
      expect(computeLinearMaskAlpha(0.0, 0.0, 0.2, 0.2, 0.8, 0.8)).toBeCloseTo(1.0, 6);
      expect(computeLinearMaskAlpha(0.5, 0.5, 0.2, 0.2, 0.8, 0.8)).toBeCloseTo(0.5, 6);
      expect(computeLinearMaskAlpha(1.0, 1.0, 0.2, 0.2, 0.8, 0.8)).toBeCloseTo(0.0, 6);

      const deg = computeLinearMaskAlpha(0.5, 0.5, 0.5, 0.5, 0.5, 0.5);
      expect(Number.isFinite(deg)).toBe(true);
      expect(deg).toBeGreaterThanOrEqual(0);
      expect(deg).toBeLessThanOrEqual(1);
    });
  });

  describe("computeRadialMaskAlpha", () => {
    it("returns 1.0 at center and 0.0 at/beyond ellipse boundary", () => {
      expect(computeRadialMaskAlpha(0.5, 0.5, 0.5, 0.5, 0.3, 0.3, 50)).toBeCloseTo(1.0, 6);
      expect(computeRadialMaskAlpha(0.8, 0.5, 0.5, 0.5, 0.3, 0.3, 50)).toBeCloseTo(0.0, 6);
      expect(computeRadialMaskAlpha(0.95, 0.95, 0.5, 0.5, 0.3, 0.3, 50)).toBeCloseTo(0.0, 6);
    });

    it("respects feather width from hard edge (0) to full smooth falloff (100)", () => {
      // Sample at dist = 0.75 (0.5 + 0.75 * 0.4 = 0.8)
      const hard = computeRadialMaskAlpha(0.8, 0.5, 0.5, 0.5, 0.4, 0.4, 0);
      const medium = computeRadialMaskAlpha(0.8, 0.5, 0.5, 0.5, 0.4, 0.4, 50);
      const soft = computeRadialMaskAlpha(0.8, 0.5, 0.5, 0.5, 0.4, 0.4, 100);

      expect(hard).toBeCloseTo(1.0, 6); // inner = 0.999 > 0.75
      expect(medium).toBeCloseTo(0.5, 5); // inner = 0.5, midpoint of [0.5, 1.0] is 0.75
      expect(soft).toBeGreaterThan(0);
      expect(soft).toBeLessThan(medium);
    });

    it("supports elliptical aspect ratios and clamps tiny radii safely", () => {
      // Wide ellipse: radiusX = 0.4, radiusY = 0.1
      // Point (0.7, 0.5): nx = 0.5, ny = 0 -> inside (dist 0.5)
      // Point (0.5, 0.7): nx = 0, ny = 2.0 -> outside (dist 2.0)
      const alongX = computeRadialMaskAlpha(0.7, 0.5, 0.5, 0.5, 0.4, 0.1, 50);
      const alongY = computeRadialMaskAlpha(0.5, 0.7, 0.5, 0.5, 0.4, 0.1, 50);
      expect(alongX).toBeCloseTo(1.0, 6);
      expect(alongY).toBeCloseTo(0.0, 6);

      const tiny = computeRadialMaskAlpha(0.5, 0.5, 0.5, 0.5, 0.0, -0.5, 50);
      expect(tiny).toBeCloseTo(1.0, 6);
    });
  });

  describe("computeLuminanceMaskAlpha (AC-5.6)", () => {
    it("selects bright highlights and excludes deep shadows for lumaMin=0.60, lumaMax=1.00", () => {
      const bright = computeLuminanceMaskAlpha(0.85, 0.85, 0.85, 0.6, 1.0, 30);
      const mid = computeLuminanceMaskAlpha(0.58, 0.58, 0.58, 0.6, 1.0, 30);
      const shadow = computeLuminanceMaskAlpha(0.1, 0.1, 0.1, 0.6, 1.0, 30);

      expect(bright).toBeCloseTo(1.0, 5);
      expect(mid).toBeGreaterThan(0.05);
      expect(mid).toBeLessThan(0.95);
      expect(shadow).toBeCloseTo(0.0, 5);
    });

    it("selects deep shadows when targeting 0.00..0.35", () => {
      const shadow = computeLuminanceMaskAlpha(0.12, 0.12, 0.12, 0.0, 0.35, 25);
      const highlight = computeLuminanceMaskAlpha(0.85, 0.85, 0.85, 0.0, 0.35, 25);

      expect(shadow).toBeCloseTo(1.0, 5);
      expect(highlight).toBeCloseTo(0.0, 5);
    });

    it("selects midtone band 0.35..0.65 while rejecting pure black and pure white", () => {
      const black = computeLuminanceMaskAlpha(0.0, 0.0, 0.0, 0.35, 0.65, 20);
      const mid = computeLuminanceMaskAlpha(0.5, 0.5, 0.5, 0.35, 0.65, 20);
      const white = computeLuminanceMaskAlpha(1.0, 1.0, 1.0, 0.35, 0.65, 20);

      expect(black).toBeCloseTo(0.0, 5);
      expect(mid).toBeCloseTo(1.0, 5);
      expect(white).toBeCloseTo(0.0, 5);
    });

    it("weights pure green higher in luminance than pure blue", () => {
      const greenAlpha = computeLuminanceMaskAlpha(0, 1, 0, 0.55, 1.0, 20);
      const blueAlpha = computeLuminanceMaskAlpha(0, 0, 1, 0.55, 1.0, 20);
      expect(greenAlpha).toBeCloseTo(1.0, 5);
      expect(blueAlpha).toBeCloseTo(0.0, 5);
    });
  });

  describe("computeMaskAlpha & evaluateMaskAlpha (enabled & inverted)", () => {
    it("returns 0.0 when mask is disabled, even if inverted", () => {
      const linear = createDefaultMaskLayer("linear", 1, "m-1");
      linear.enabled = false;
      linear.inverted = true;
      expect(computeMaskAlpha(linear, 0.5, 0.1, [0.5, 0.5, 0.5])).toBe(0);
      expect(evaluateMaskAlpha(linear, 0.5, 0.9, [0.5, 0.5, 0.5])).toBe(0);
    });

    it("inverts alpha cleanly across all three mask types", () => {
      const radial = createDefaultMaskLayer("radial", 1, "m-rad");
      radial.centerX = 0.5;
      radial.centerY = 0.5;
      radial.radiusX = 0.25;
      radial.radiusY = 0.25;
      radial.feather = 50;

      const centerNormal = computeMaskAlpha(radial, 0.5, 0.5, [0.5, 0.5, 0.5]);
      const cornerNormal = computeMaskAlpha(radial, 0.05, 0.05, [0.5, 0.5, 0.5]);

      radial.inverted = true;
      const centerInverted = computeMaskAlpha(radial, 0.5, 0.5, [0.5, 0.5, 0.5]);
      const cornerInverted = computeMaskAlpha(radial, 0.05, 0.05, [0.5, 0.5, 0.5]);

      expect(centerNormal).toBeCloseTo(1.0, 5);
      expect(cornerNormal).toBeCloseTo(0.0, 5);
      expect(centerInverted).toBeCloseTo(0.0, 5);
      expect(cornerInverted).toBeCloseTo(1.0, 5);
    });
  });

  describe("Clamping & Defaults (Section 3.2)", () => {
    it("clamps out-of-range geometry and adjustment values safely", () => {
      expect(MASK_ADJUSTMENT_SPECS).toHaveLength(16);

      const clampedAdj = clampMaskAdjustments({
        exposure: 9.5,
        contrast: -250,
        highlights: 500,
        shadows: Number.NaN,
        temperature: Infinity,
        tint: -120,
        saturation: 120,
        clarity: -999,
        sharpness: -40,
      });

      expect(clampedAdj.exposure).toBe(4);
      expect(clampedAdj.contrast).toBe(-100);
      expect(clampedAdj.highlights).toBe(100);
      expect(clampedAdj.shadows).toBe(0);
      expect(clampedAdj.temperature).toBe(0);
      expect(clampedAdj.tint).toBe(-100);
      expect(clampedAdj.saturation).toBe(100);
      expect(clampedAdj.clarity).toBe(-100);
      expect(clampedAdj.sharpness).toBe(0);

      const clampedLayer = clampMaskLayer({
        type: "luminance",
        feather: 180,
        startX: -0.5,
        endY: 2.0,
        radiusX: 0.001,
        radiusY: 4.0,
        lumaMin: 0.8,
        lumaMax: 0.3, // below lumaMin -> must clamp to >= lumaMin
      });

      expect(clampedLayer.feather).toBe(100);
      expect(clampedLayer.startX).toBe(0);
      expect(clampedLayer.endY).toBe(1);
      expect(clampedLayer.radiusX).toBe(0.02);
      expect(clampedLayer.radiusY).toBe(1.5);
      expect(clampedLayer.lumaMin).toBe(0.8);
      expect(clampedLayer.lumaMax).toBe(0.8);
    });

    it("tracks modification status and formats local slider values cleanly", () => {
      const def = createDefaultMaskAdjustments();
      expect(hasMaskAdjustments(def)).toBe(false);
      expect(hasMaskAdjustments({ ...def, exposure: -0.5 })).toBe(true);

      expect(formatMaskAdjustmentValue("exposure", 1.25)).toBe("+1.25");
      expect(formatMaskAdjustmentValue("exposure", -0.5)).toBe("-0.50");
      expect(formatMaskAdjustmentValue("exposure", 0)).toBe("0.00");
      expect(formatMaskAdjustmentValue("temperature", 25)).toBe("+25");
      expect(formatMaskAdjustmentValue("contrast", -12)).toBe("-12");
      expect(formatMaskAdjustmentValue("sharpness", 40)).toBe("40");
    });
  });

  describe("applyLocalMaskAdjustments & applyMaskLayersToPixel", () => {
    it("acts as an identity function when all mask adjustments are zero", () => {
      const src: [number, number, number] = [0.42, 0.58, 0.71];
      const out = applyLocalMaskAdjustments(src, createDefaultMaskAdjustments());
      expect(out[0]).toBeCloseTo(src[0], 6);
      expect(out[1]).toBeCloseTo(src[1], 6);
      expect(out[2]).toBeCloseTo(src[2], 6);
    });

    it("applies exposure, white balance, contrast, highlights/shadows, saturation, clarity & sharpness accurately", () => {
      // Exposure -2.2 EV: legacy v1 gamma-2.2 halves channel brightness; v2 uses exact linear-light EV
      const [er1, eg1, eb1] = applyLocalMaskAdjustments([0.6, 0.4, 0.8], {
        exposure: -2.2,
      }, undefined, 1);
      expect(er1).toBeCloseTo(0.3, 5);
      expect(eg1).toBeCloseTo(0.2, 5);
      expect(eb1).toBeCloseTo(0.4, 5);

      const [er2, eg2, eb2] = applyLocalMaskAdjustments([0.6, 0.4, 0.8], {
        exposure: -2.2,
      });
      expect(er2).toBeLessThan(0.32);
      expect(er2).toBeGreaterThan(0.25);
      expect(eg2).toBeLessThan(0.22);
      expect(eb2).toBeLessThan(0.42);

      // Temperature +100 warms (raises R, lowers B)
      const [wr, wg, wb] = applyLocalMaskAdjustments([0.5, 0.5, 0.5], {
        temperature: 100,
      });
      expect(wr).toBeGreaterThan(wg);
      expect(wb).toBeLessThan(wg);

      // Saturation -100 desaturates to Rec.709 gray
      const [sr, sg, sb] = applyLocalMaskAdjustments([0.8, 0.2, 0.4], {
        saturation: -100,
      });
      expect(sr).toBeCloseTo(sg, 5);
      expect(sg).toBeCloseTo(sb, 5);

      // Clarity & Sharpness enhance high-pass detail when blurRgb differs from center
      const [cr] = applyLocalMaskAdjustments(
        [0.6, 0.6, 0.6],
        { clarity: 80 },
        [0.4, 0.4, 0.4]
      );
      expect(cr).toBeGreaterThan(0.6);

      const [shr] = applyLocalMaskAdjustments(
        [0.6, 0.6, 0.6],
        { sharpness: 100 },
        [0.4, 0.4, 0.4]
      );
      expect(shr).toBeGreaterThan(0.6);
    });

    it("AC-5.6: Luminance mask 0.60..1.00 with exposure -2.5 darkens bright pixels while preserving shadows", () => {
      const lumaMask = createDefaultMaskLayer("luminance", 1, "luma-1");
      lumaMask.lumaMin = 0.6;
      lumaMask.lumaMax = 1.0;
      lumaMask.feather = 30;
      lumaMask.adjustments.exposure = -2.5;

      const brightIn: [number, number, number] = [0.85, 0.85, 0.85];
      const shadowIn: [number, number, number] = [0.15, 0.15, 0.15];

      const brightOut = applyMaskLayersToPixel(brightIn, 0.5, 0.5, [lumaMask]);
      const shadowOut = applyMaskLayersToPixel(shadowIn, 0.5, 0.5, [lumaMask]);

      // Bright pixel darkened substantially
      expect(brightIn[0] - brightOut[0]).toBeGreaterThan(0.35);
      // Deep shadow pixel virtually untouched
      expect(Math.abs(shadowIn[0] - shadowOut[0])).toBeLessThan(0.005);
    });

    it("AC-5.7: Multi-mask stack isolates toggled layer and caps evaluation at MAX_MASK_LAYERS (8)", () => {
      const topDarken = createDefaultMaskLayer("linear", 1, "lin-1");
      topDarken.startY = 0.15;
      topDarken.endY = 0.65;
      topDarken.adjustments.exposure = -2.5;

      const centerBrighten = createDefaultMaskLayer("radial", 2, "rad-2");
      centerBrighten.centerX = 0.5;
      centerBrighten.centerY = 0.85;
      centerBrighten.radiusX = 0.2;
      centerBrighten.radiusY = 0.2;
      centerBrighten.adjustments.exposure = 2.0;

      const midGray: [number, number, number] = [0.5, 0.5, 0.5];

      const topBoth = applyMaskLayersToPixel(midGray, 0.5, 0.1, [
        topDarken,
        centerBrighten,
      ]);
      const bottomBoth = applyMaskLayersToPixel(midGray, 0.5, 0.85, [
        topDarken,
        centerBrighten,
      ]);

      expect(topBoth[0]).toBeLessThan(0.3);
      expect(bottomBoth[0]).toBeGreaterThan(0.75);

      // Disable only the Linear mask -> top returns to baseline while bottom stays brightened
      const topDisabled = applyMaskLayersToPixel(midGray, 0.5, 0.1, [
        { ...topDarken, enabled: false },
        centerBrighten,
      ]);
      const bottomDisabled = applyMaskLayersToPixel(midGray, 0.5, 0.85, [
        { ...topDarken, enabled: false },
        centerBrighten,
      ]);

      expect(topDisabled[0]).toBeCloseTo(0.5, 5);
      expect(bottomDisabled[0]).toBeCloseTo(bottomBoth[0], 5);

      // 9th mask beyond MAX_MASK_LAYERS = 8 is ignored
      const nineMasks = Array.from({ length: MAX_MASK_LAYERS + 1 }, (_, i) => {
        const m = createDefaultMaskLayer("linear", i + 1, `m-${i}`);
        m.startY = 0.9;
        m.endY = 1.0;
        if (i === MAX_MASK_LAYERS) {
          m.adjustments.exposure = 3.0; // 9th mask should NOT apply
        }
        return m;
      });
      const cappedOut = applyMaskLayersToPixel(midGray, 0.5, 0.1, nineMasks);
      expect(cappedOut[0]).toBeCloseTo(0.5, 5);
    });

    it("AC-5.5: Ruby-red overlay tints masked pixels strongly red and leaves unmasked pixels neutral", () => {
      const linear = createDefaultMaskLayer("linear", 1, "lin-ov");
      linear.startY = 0.15;
      linear.endY = 0.65;

      const neutral: [number, number, number] = [0.5, 0.5, 0.5];
      const maskedTint = applyMaskOverlayTint(neutral, linear, 0.5, 0.1);
      const unmaskedTint = applyMaskOverlayTint(neutral, linear, 0.5, 0.9);

      // In masked region: R - G rises substantially (> 0.35 normalized, ~90 in 8-bit!)
      expect(maskedTint[0] - maskedTint[1]).toBeGreaterThan(0.35);
      // Outside masked region: stays completely neutral
      expect(unmaskedTint[0]).toBeCloseTo(0.5, 5);
      expect(unmaskedTint[1]).toBeCloseTo(0.5, 5);
      expect(unmaskedTint[2]).toBeCloseTo(0.5, 5);
    });
  });

  describe("ARCH-010 CopySettingsModal group modification detection", () => {
    it("detects modified Sprint 3–5 groups accurately", () => {
      const base = createDefaultEditSettings();
      expect(isCopyGroupModified(base, "toneCurve")).toBe(false);
      expect(isCopyGroupModified(base, "hsl")).toBe(false);
      expect(isCopyGroupModified(base, "effects")).toBe(false);
      expect(isCopyGroupModified(base, "colorGrading")).toBe(false);
      expect(isCopyGroupModified(base, "detail")).toBe(false);
      expect(isCopyGroupModified(base, "cropTransform")).toBe(false);
      expect(isCopyGroupModified(base, "masks")).toBe(false);

      expect(isCopyGroupModified({ ...base, curveHighlights: 20 }, "toneCurve")).toBe(true);
      expect(
        isCopyGroupModified(
          { ...base, hsl: { ...base.hsl, red: { h: 15, s: 0, l: 0 } } },
          "hsl"
        )
      ).toBe(true);
      expect(isCopyGroupModified({ ...base, vignette: -35 }, "effects")).toBe(true);
      expect(isCopyGroupModified({ ...base, splitHighlightSat: 25 }, "colorGrading")).toBe(true);
      expect(isCopyGroupModified({ ...base, sharpness: 40 }, "detail")).toBe(true);
      expect(isCopyGroupModified({ ...base, rotation: 90 }, "cropTransform")).toBe(true);

      const withMasks = {
        ...base,
        masks: [createDefaultMaskLayer("radial", 1, "m-copy")],
      };
      expect(isCopyGroupModified(withMasks, "masks")).toBe(true);
    });
  });

  describe("ARCH-047 (D11) — Capsule-SDF Brush Mask & Douglas-Peucker Simplifier (AC-D11.4)", () => {
    it("AC-D11.4: simplifies a 400-point freehand drag into <= 32 segments, < 1.5 KB JSON, and <= 0.005 UV error", () => {
      const densePoints = Array.from({ length: 400 }, (_, i) => {
        const t = i / 399;
        return {
          x: 0.1 + 0.8 * t,
          y: 0.5 + 0.18 * Math.sin(t * Math.PI * 2),
        };
      });

      const segments = simplifyBrushPolyline(densePoints, {
        radius: 0.06,
        feather: 50,
        flow: 100,
        erase: false,
      });

      expect(segments.length).toBeGreaterThan(0);
      expect(segments.length).toBeLessThanOrEqual(MAX_BRUSH_STROKES);
      const serializedBytes = new TextEncoder().encode(JSON.stringify(segments)).length;
      expect(serializedBytes).toBeLessThan(1536);

      const maxUvError = measurePolylineSimplificationError(densePoints, segments);
      expect(maxUvError).toBeLessThanOrEqual(0.005);

      // Single tap produces 1 zero-length dot segment; appendBrushStrokeSegments caps at 32
      const dot = simplifyBrushPolyline([{ x: 0.4, y: 0.6 }], { radius: 0.05, feather: 40, flow: 90, erase: false });
      expect(dot).toHaveLength(1);
      expect(dot[0].x0).toBe(0.4);
      expect(dot[0].x1).toBe(0.4);

      const thirty = Array.from({ length: 30 }, (_, i) => ({
        x0: i * 0.02, y0: 0.2, x1: i * 0.02 + 0.01, y1: 0.2,
        radius: 0.04, feather: 50, flow: 100, erase: false,
      }));
      const appended = appendBrushStrokeSegments(thirty, segments, MAX_BRUSH_STROKES);
      expect(appended).toHaveLength(MAX_BRUSH_STROKES);
      expect(appended[appended.length - 1]).toEqual(segments[segments.length - 1]);
    });

    it("evaluates Capsule-SDF paint, erase cutout, feather, aspect ratio, inversion & history equality cleanly", () => {
      const brush = createDefaultMaskLayer("brush", 1, "b-1");
      brush.brushStrokes = [
        { x0: 0.2, y0: 0.5, x1: 0.8, y1: 0.5, radius: 0.12, feather: 50, flow: 100, erase: false },
        { x0: 0.5, y0: 0.35, x1: 0.5, y1: 0.65, radius: 0.08, feather: 20, flow: 100, erase: true },
      ];

      // Painted left side = 1.0, erased center = 0.0, far corner = 0.0
      expect(computeBrushMaskAlpha(0.3, 0.5, brush.brushStrokes, 1.0)).toBeCloseTo(1.0, 5);
      expect(computeBrushMaskAlpha(0.5, 0.5, brush.brushStrokes, 1.0)).toBeCloseTo(0.0, 5);
      expect(computeBrushMaskAlpha(0.95, 0.95, brush.brushStrokes, 1.0)).toBeCloseTo(0.0, 5);

      // Exact parity between maskMath and pipeline/masks across aspect ratios
      for (const aspect of [1.0, 1.5, 16 / 9]) {
        const a1 = computeMaskAlpha(brush, 0.3, 0.58, [0.5, 0.5, 0.5], { aspect });
        const a2 = evaluateMaskAlphaPixel(brush, 0.3, 0.58, 0.5, 0.5, 0.5, aspect);
        expect(a1).toBeCloseTo(a2, 6);
      }

      // Inversion flips painted vs background
      const invBrush = { ...brush, inverted: true };
      expect(computeMaskAlpha(invBrush, 0.3, 0.5, [0.5, 0.5, 0.5])).toBeCloseTo(0.0, 5);
      expect(computeMaskAlpha(invBrush, 0.95, 0.95, [0.5, 0.5, 0.5])).toBeCloseTo(1.0, 5);

      // areEditsEqual detects brushStroke changes so History & Ctrl+Z always commit
      const e1 = normalizeEditSettings({ ...createDefaultEditSettings(), masks: [brush] });
      const e2 = normalizeEditSettings({
        ...createDefaultEditSettings(),
        masks: [{ ...brush, brushStrokes: [brush.brushStrokes[0]] }],
      });
      expect(areEditsEqual(e1, e2)).toBe(false);
      expect(areEditsEqual(e1, normalizeEditSettings(e1))).toBe(true);
    });
  });
});
