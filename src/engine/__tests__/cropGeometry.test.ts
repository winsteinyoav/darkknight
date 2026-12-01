import { describe, expect, it } from "vitest";
import {
  DEFAULT_EDIT_SETTINGS,
  HSL_COLOR_BANDS,
  areEditsEqual,
  clampEditSettings,
  createDefaultEditSettings,
  hasCropEdits,
  hasEdits,
  normalizeEditSettings,
  normalizeRotation,
} from "../../types/darkknight";
import {
  applyEditSettingsToRgb,
  applyFullPipelineToRgba,
  applyToneCurveChannel,
  computeAspectCropRect,
  computeHistogramFromRgba,
  getOutputDimensions,
  getStraightenScale,
} from "../colorPipeline";
import { resizeCropRectFromHandle } from "../../components/CropOverlay";

describe("Sprint 3 EditSettings normalization, clamping & backward compatibility", () => {
  it("upgrades legacy 10-field Sprint 1/2 EditSettings cleanly with cropW=1, cropH=1", () => {
    const legacy = {
      temperature: 14,
      tint: -6,
      exposure: 0.75,
      contrast: 22,
      highlights: -30,
      shadows: 25,
      whites: 10,
      blacks: -12,
      vibrance: 18,
      saturation: -5,
    };

    const upgraded = normalizeEditSettings(legacy);
    expect(upgraded.temperature).toBe(14);
    expect(upgraded.exposure).toBe(0.75);
    expect(upgraded.cropX).toBe(0);
    expect(upgraded.cropY).toBe(0);
    expect(upgraded.cropW).toBe(1);
    expect(upgraded.cropH).toBe(1);
    expect(upgraded.straighten).toBe(0);
    expect(upgraded.rotation).toBe(0);
    expect(upgraded.flipH).toBe(false);
    expect(upgraded.flipV).toBe(false);
    expect(upgraded.clarity).toBe(0);
    expect(upgraded.dehaze).toBe(0);
    expect(upgraded.vignette).toBe(0);
    expect(upgraded.curveHighlights).toBe(0);
    expect(upgraded.curveLights).toBe(0);
    expect(upgraded.curveDarks).toBe(0);
    expect(upgraded.curveShadows).toBe(0);
    for (const band of HSL_COLOR_BANDS) {
      expect(upgraded.hsl[band]).toEqual({ h: 0, s: 0, l: 0 });
    }
    expect(hasCropEdits(upgraded)).toBe(false);
    expect(hasEdits(upgraded)).toBe(true);
  });

  it("clamps crop, straighten, rotation, effects, tone curve, and HSL bounds safely", () => {
    const clamped = clampEditSettings({
      cropW: 0.01,
      cropH: 5.0,
      cropX: 0.99,
      cropY: -0.5,
      straighten: 90,
      rotation: -90 as unknown as 0,
      flipH: true,
      clarity: 250,
      dehaze: -180,
      vignette: Number.NaN,
      curveLights: Number.POSITIVE_INFINITY,
      curveShadows: -150,
      hsl: {
        ...createDefaultEditSettings().hsl,
        blue: { h: 140, s: -200, l: Number.NaN },
      },
    });

    expect(clamped.cropW).toBe(0.05);
    expect(clamped.cropH).toBe(1);
    expect(clamped.cropX).toBeCloseTo(0.95, 5);
    expect(clamped.cropY).toBe(0);
    expect(clamped.straighten).toBe(45);
    expect(clamped.rotation).toBe(270);
    expect(clamped.flipH).toBe(true);
    expect(clamped.flipV).toBe(false);
    expect(clamped.clarity).toBe(100);
    expect(clamped.dehaze).toBe(-100);
    expect(clamped.vignette).toBe(0);
    expect(clamped.curveLights).toBe(0);
    expect(clamped.curveShadows).toBe(-100);
    expect(clamped.hsl.blue).toEqual({ h: 100, s: -100, l: 0 });
  });

  it("normalizes arbitrary rotation values and handles NaN cropW/cropH as 1.0", () => {
    expect(normalizeRotation(0)).toBe(0);
    expect(normalizeRotation(90)).toBe(90);
    expect(normalizeRotation(360)).toBe(0);
    expect(normalizeRotation(450)).toBe(90);
    expect(normalizeRotation(-90)).toBe(270);
    expect(normalizeRotation(-180)).toBe(180);

    const nanCrop = normalizeEditSettings({
      cropW: Number.NaN,
      cropH: Number.POSITIVE_INFINITY,
    });
    expect(nanCrop.cropW).toBe(1);
    expect(nanCrop.cropH).toBe(1);
  });

  it("detects Sprint 3 edits accurately in hasEdits and areEditsEqual", () => {
    const def = createDefaultEditSettings();
    expect(hasEdits(def)).toBe(false);
    expect(hasEdits(DEFAULT_EDIT_SETTINGS)).toBe(false);

    const cropped = { ...def, cropW: 0.8 };
    const rotated = { ...def, rotation: 90 as const };
    const flipped = { ...def, flipH: true };
    const curved = { ...def, curveHighlights: -30 };
    const hslEd = {
      ...def,
      hsl: { ...def.hsl, red: { h: 25, s: 0, l: 0 } },
    };
    const vig = { ...def, vignette: -40 };

    for (const candidate of [cropped, rotated, flipped, curved, hslEd, vig]) {
      expect(hasEdits(candidate)).toBe(true);
      expect(areEditsEqual(def, candidate)).toBe(false);
    }
    expect(areEditsEqual(def, createDefaultEditSettings())).toBe(true);
  });
});

describe("Sprint 3 Crop Aspect Ratio & Handle Resize Geometry", () => {
  it("computes centered pixel-square 1:1 and 16:9 crop rects on 3:2 landscape frames", () => {
    const sq = computeAspectCropRect("1:1", 1200, 800);
    expect(sq.cropH).toBeCloseTo(1, 5);
    expect(sq.cropW).toBeCloseTo(800 / 1200, 5);
    expect(sq.cropX).toBeCloseTo((1 - 800 / 1200) / 2, 5);
    expect(sq.cropY).toBe(0);
    // Resulting pixel width and height are equal
    expect(Math.round(sq.cropW * 1200)).toBe(Math.round(sq.cropH * 800));

    const wide = computeAspectCropRect("16:9", 1200, 800);
    expect(wide.cropW).toBeCloseTo(1, 5);
    expect(wide.cropH).toBeCloseTo((1200 / (16 / 9)) / 800, 4);
    expect(wide.cropX).toBe(0);
    expect(wide.cropY).toBeGreaterThan(0);
  });

  it("resizes crop box cleanly from corner handles in free and locked aspect modes", () => {
    const start = { cropX: 0.1, cropY: 0.1, cropW: 0.8, cropH: 0.8 };

    // Free drag SE inward
    const freeSe = resizeCropRectFromHandle(start, "se", -0.2, -0.3, null);
    expect(freeSe.cropX).toBeCloseTo(0.1, 5);
    expect(freeSe.cropY).toBeCloseTo(0.1, 5);
    expect(freeSe.cropW).toBeCloseTo(0.6, 5);
    expect(freeSe.cropH).toBeCloseTo(0.5, 5);

    // Locked square aspect (normRatio = 1 on square frame) from NW keeps SE anchored
    const lockedNw = resizeCropRectFromHandle(start, "nw", 0.2, 0.1, 1.0);
    expect(lockedNw.cropX + lockedNw.cropW).toBeCloseTo(0.9, 5);
    expect(lockedNw.cropY + lockedNw.cropH).toBeCloseTo(0.9, 5);
    expect(lockedNw.cropW).toBeCloseTo(lockedNw.cropH, 4);
  });
});

describe("Sprint 3 Full Geometry & Color Pipeline (Section 4 Parity)", () => {
  // Build a 4x4 synthetic test image:
  // Top-left (2x2): vivid red (240, 20, 20)
  // Top-right (2x2): vivid green (20, 240, 20)
  // Bottom-left (2x2): vivid blue (20, 20, 240)
  // Bottom-right (2x2): mid yellow (220, 220, 40)
  function makeQuadrantImage(): Uint8ClampedArray {
    const buf = new Uint8ClampedArray(4 * 4 * 4);
    for (let y = 0; y < 4; y++) {
      for (let x = 0; x < 4; x++) {
        const i = (y * 4 + x) * 4;
        if (y < 2 && x < 2) {
          buf[i] = 240;
          buf[i + 1] = 20;
          buf[i + 2] = 20;
        } else if (y < 2 && x >= 2) {
          buf[i] = 20;
          buf[i + 1] = 240;
          buf[i + 2] = 20;
        } else if (y >= 2 && x < 2) {
          buf[i] = 20;
          buf[i + 1] = 20;
          buf[i + 2] = 240;
        } else {
          buf[i] = 220;
          buf[i + 1] = 220;
          buf[i + 2] = 40;
        }
        buf[i + 3] = 255;
      }
    }
    return buf;
  }

  it("applies crop, 90° CW rotation, Flip H, Flip V, and inscribed Straighten accurately", () => {
    const src = makeQuadrantImage();

    // 1. Crop top-left 50% x 50% -> pure red 2x2
    const cropEdits = { ...createDefaultEditSettings(), cropW: 0.5, cropH: 0.5 };
    const cropDims = getOutputDimensions(4, 4, cropEdits, true);
    expect(cropDims.width).toBe(2);
    expect(cropDims.height).toBe(2);
    const cropDst = new Uint8ClampedArray(2 * 2 * 4);
    applyFullPipelineToRgba(src, 4, 4, cropDst, 2, 2, cropEdits);
    expect(cropDst[0]).toBeGreaterThan(200); // R
    expect(cropDst[1]).toBeLessThan(50); // G

    // 2. Rotate 90° CW: top-left RED moves to top-right (x=3, y=0)
    const rotEdits = { ...createDefaultEditSettings(), rotation: 90 as const };
    expect(getOutputDimensions(1200, 800, rotEdits, true)).toMatchObject({
      width: 800,
      height: 1200,
    });
    const rotDst = new Uint8ClampedArray(4 * 4 * 4);
    applyFullPipelineToRgba(src, 4, 4, rotDst, 4, 4, rotEdits);
    const topRightIdx = (0 * 4 + 3) * 4;
    expect(rotDst[topRightIdx]).toBeGreaterThan(200);
    expect(rotDst[topRightIdx + 1]).toBeLessThan(50);

    // 3. Flip H: top-left RED swaps with top-right GREEN
    const flipHEdits = { ...createDefaultEditSettings(), flipH: true };
    const flipHDst = new Uint8ClampedArray(4 * 4 * 4);
    applyFullPipelineToRgba(src, 4, 4, flipHDst, 4, 4, flipHEdits);
    expect(flipHDst[0]).toBeLessThan(50);
    expect(flipHDst[1]).toBeGreaterThan(200); // Top-left is now green!

    // 4. Flip V: top-left RED swaps with bottom-left BLUE
    const flipVEdits = { ...createDefaultEditSettings(), flipV: true };
    const flipVDst = new Uint8ClampedArray(4 * 4 * 4);
    applyFullPipelineToRgba(src, 4, 4, flipVDst, 4, 4, flipVEdits);
    expect(flipVDst[0]).toBeLessThan(50);
    expect(flipVDst[2]).toBeGreaterThan(200); // Top-left is now blue!

    // 5. Straighten +15° uses inscribed zoom > 1.0 and produces no black corner wedges
    expect(getStraightenScale(15, 1200, 800)).toBeGreaterThan(1.2);
    const strEdits = { ...createDefaultEditSettings(), straighten: 15 };
    const strDst = new Uint8ClampedArray(4 * 4 * 4);
    applyFullPipelineToRgba(src, 4, 4, strDst, 4, 4, strEdits);
    // Corner pixel (0,0) has real image color (not black 0,0,0)
    expect(strDst[0] + strDst[1] + strDst[2]).toBeGreaterThan(100);
  });

  it("evaluates Parametric 4-Zone Tone Curve with anchored endpoints and contrast shaping", () => {
    // Endpoints stay strictly anchored at 0 and 1
    expect(applyToneCurveChannel(0, 100, 100, -100, -100)).toBeCloseTo(0, 6);
    expect(applyToneCurveChannel(1, 100, 100, -100, -100)).toBeCloseTo(1, 6);

    // Zero sliders = exact identity
    expect(applyToneCurveChannel(0.42, 0, 0, 0, 0)).toBeCloseTo(0.42, 6);

    // S-curve: lights +80 raises 0.65, darks -60 lowers 0.35
    const hiOut = applyToneCurveChannel(0.65, 0, -60, 80, 0);
    const loOut = applyToneCurveChannel(0.35, 0, -60, 80, 0);
    expect(hiOut).toBeGreaterThan(0.7);
    expect(loOut).toBeLessThan(0.3);
  });

  it("applies 8-channel HSL selectively (blue desaturation leaves red untouched)", () => {
    const edits = createDefaultEditSettings();
    edits.hsl.blue.s = -100;

    // Pure 240° blue becomes exact grayscale (R == G == B)
    const [br, bg, bb] = applyEditSettingsToRgb(0.1, 0.1, 0.9, edits);
    expect(br).toBeCloseTo(bg, 4);
    expect(bg).toBeCloseTo(bb, 4);

    // Pure red stays vibrant red
    const [rr, rg, rb] = applyEditSettingsToRgb(0.9, 0.15, 0.15, edits);
    expect(rr).toBeCloseTo(0.9, 4);
    expect(rg).toBeCloseTo(0.15, 4);
    expect(rb).toBeCloseTo(0.15, 4);
  });

  it("applies Dehaze, Clarity, and Post-Crop Vignette accurately", () => {
    // Vignette -100 darkens corners relative to center
    const vigEdits = { ...createDefaultEditSettings(), vignette: -100 };
    const [cR, cG, cB] = applyEditSettingsToRgb(0.6, 0.6, 0.6, vigEdits, [
      0.5, 0.5,
    ]);
    const [eR, eG, eB] = applyEditSettingsToRgb(0.6, 0.6, 0.6, vigEdits, [
      0.0, 0.0,
    ]);
    expect(cR).toBeCloseTo(0.6, 4);
    expect(cG).toBeCloseTo(0.6, 4);
    expect(cB).toBeCloseTo(0.6, 4);
    expect(eR).toBeLessThan(0.2);
    expect(eG).toBeLessThan(0.2);
    expect(eB).toBeLessThan(0.2);

    // Dehaze +80 increases local contrast & saturation on hazy midtone
    const dhEdits = { ...createDefaultEditSettings(), dehaze: 80 };
    const [dhR, , dhB] = applyEditSettingsToRgb(0.65, 0.55, 0.5, dhEdits);
    expect(dhR - dhB).toBeGreaterThan(0.15);

    // Clarity +100 enhances midtone edge contrast
    const edgeSrc = new Uint8ClampedArray(6 * 6 * 4);
    for (let y = 0; y < 6; y++) {
      for (let x = 0; x < 6; x++) {
        const i = (y * 6 + x) * 4;
        const v = x < 3 ? 90 : 160;
        edgeSrc[i] = v;
        edgeSrc[i + 1] = v;
        edgeSrc[i + 2] = v;
        edgeSrc[i + 3] = 255;
      }
    }
    const clarityDst = new Uint8ClampedArray(edgeSrc.length);
    applyFullPipelineToRgba(edgeSrc, 6, 6, clarityDst, 6, 6, {
      ...createDefaultEditSettings(),
      clarity: 100,
    });
    // Left side of edge darkens slightly, right side brightens slightly
    expect(clarityDst[(3 * 6 + 2) * 4]).toBeLessThan(90);
    expect(clarityDst[(3 * 6 + 3) * 4]).toBeGreaterThan(160);
  });

  it("detects shadow/highlight clipping in histogram and renders display-only warning overlays", () => {
    // Pure midgray -> no clipping
    const midBuf = new Uint8ClampedArray([
      120, 125, 130, 255, 140, 135, 128, 255,
    ]);
    const midHist = computeHistogramFromRgba(midBuf);
    expect(midHist.hasShadowClipping).toBe(false);
    expect(midHist.hasHighlightClipping).toBe(false);

    // Image with crushed shadow (0,0,0) and blown highlight (255,255,255)
    const clipSrc = new Uint8ClampedArray([
      0, 0, 0, 255,
      128, 128, 128, 255,
      255, 255, 255, 255,
      128, 128, 128, 255,
    ]);
    const clipHist = computeHistogramFromRgba(clipSrc);
    expect(clipHist.hasShadowClipping).toBe(true);
    expect(clipHist.hasHighlightClipping).toBe(true);

    // Apply display-only clipping overlays -> shadow becomes #246eff, highlight becomes #ff2424
    const clipDst = new Uint8ClampedArray(clipSrc.length);
    const unclippedDst = new Uint8ClampedArray(clipSrc.length);
    applyFullPipelineToRgba(
      clipSrc,
      2,
      2,
      clipDst,
      2,
      2,
      createDefaultEditSettings(),
      {
        showShadowClipping: true,
        showHighlightClipping: true,
        unclippedDst,
      }
    );

    // Pixel 0 (shadow): vivid blue (36, 110, 255)
    expect(clipDst[0]).toBe(36);
    expect(clipDst[1]).toBe(110);
    expect(clipDst[2]).toBe(255);

    // Pixel 1 (midgray): untouched
    expect(clipDst[4]).toBe(128);
    expect(clipDst[5]).toBe(128);
    expect(clipDst[6]).toBe(128);

    // Pixel 2 (highlight): vivid red (255, 36, 36)
    expect(clipDst[8]).toBe(255);
    expect(clipDst[9]).toBe(36);
    expect(clipDst[10]).toBe(36);

    // Unclipped readback buffer retains true image values for accurate histogram
    expect(unclippedDst[0]).toBe(0);
    expect(unclippedDst[8]).toBe(255);
  });
});
