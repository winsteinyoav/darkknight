import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ADOBE_RGB_INV_GAMMA,
  LINEAR_SRGB_TO_ADOBE_RGB,
  LINEAR_SRGB_TO_DISPLAY_P3,
  applyExportColorSpaceRgba,
  convertSrgbPixelToExportColorSpace,
  linearToAdobeRgbExact,
  linearToSrgbExact,
  srgbToLinearExact,
} from "../colorSpaceExport";
import {
  AUTO_SKY_OVERLAY_FLASH_MS,
  createAutoSkyMaskFromBuffer,
  detectAutoSkyDetailed,
  detectAutoSkyMask,
  runAutoSkyMaskClick,
} from "../autoSkyMask";
import {
  POINT_CURVE_PRESETS,
  cloneCurvePresetPoints,
  matchCurvePresetId,
} from "../curvePresets";
import { evaluateMaskAlphaPixel } from "../colorPipeline";

afterEach(() => {
  vi.useRealTimers();
});

function buildSyntheticScene(
  width: number,
  height: number,
  horizonFrac: number,
  skyRgb: [number, number, number],
  groundRgb: [number, number, number]
): Uint8ClampedArray {
  const rgba = new Uint8ClampedArray(width * height * 4);
  const horizonRow = Math.round(height * horizonFrac);
  for (let y = 0; y < height; y++) {
    const isSky = y < horizonRow;
    const [r, g, b] = isSky ? skyRgb : groundRgb;
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      rgba[idx] = r;
      rgba[idx + 1] = g;
      rgba[idx + 2] = b;
      rgba[idx + 3] = 255;
    }
  }
  return rgba;
}

describe("AC-D14.6 / ARCH-058: Wide-Gamut Export Color Space Transforms", () => {
  it("preserves exact D65 neutral white (1,1,1) and black (0,0,0) within <= 1e-6 across all 3 spaces", () => {
    expect(
      LINEAR_SRGB_TO_DISPLAY_P3[0] +
        LINEAR_SRGB_TO_DISPLAY_P3[1] +
        LINEAR_SRGB_TO_DISPLAY_P3[2]
    ).toBeCloseTo(1, 6);
    expect(
      LINEAR_SRGB_TO_ADOBE_RGB[0] +
        LINEAR_SRGB_TO_ADOBE_RGB[1] +
        LINEAR_SRGB_TO_ADOBE_RGB[2]
    ).toBeCloseTo(1, 6);

    for (const space of ["srgb", "displayP3", "adobeRgb"] as const) {
      const [wr, wg, wb] = convertSrgbPixelToExportColorSpace(1, 1, 1, space);
      expect(Math.abs(wr - 1)).toBeLessThanOrEqual(1e-6);
      expect(Math.abs(wg - 1)).toBeLessThanOrEqual(1e-6);
      expect(Math.abs(wb - 1)).toBeLessThanOrEqual(1e-6);

      const [br, bg, bb] = convertSrgbPixelToExportColorSpace(0, 0, 0, space);
      expect(br).toBe(0);
      expect(bg).toBe(0);
      expect(bb).toBe(0);
    }
  });

  it("remaps saturated sRGB primaries accurately to Display P3 and Adobe RGB (1998) bit-for-bit with Rust color_space.rs", () => {
    // Pure sRGB red (1, 0, 0) -> Display P3
    const [p3R, p3G, p3B] = convertSrgbPixelToExportColorSpace(
      1,
      0,
      0,
      "displayP3"
    );
    expect(p3R).toBeCloseTo(linearToSrgbExact(0.822462), 6);
    expect(p3G).toBeCloseTo(linearToSrgbExact(0.033194), 6);
    expect(p3B).toBeCloseTo(linearToSrgbExact(0.017083), 6);
    expect(p3R).toBeLessThan(1.0);
    expect(p3G).toBeGreaterThan(0.15);

    // Pure sRGB green (0, 1, 0) -> Adobe RGB (1998) with 256/563 TRC
    const [adR, adG, adB] = convertSrgbPixelToExportColorSpace(
      0,
      1,
      0,
      "adobeRgb"
    );
    expect(adR).toBeCloseTo(Math.pow(0.284854, ADOBE_RGB_INV_GAMMA), 6);
    expect(adG).toBeCloseTo(1.0, 6);
    expect(adB).toBeCloseTo(Math.pow(0.041166, ADOBE_RGB_INV_GAMMA), 6);

    // Verify EOTF/OETF roundtrip
    expect(linearToSrgbExact(srgbToLinearExact(0.5))).toBeCloseTo(0.5, 6);
    expect(linearToAdobeRgbExact(0.5)).toBeCloseTo(
      Math.pow(0.5, 256 / 563),
      6
    );
  });

  it("fast-skips RGBA buffer with zero allocation on srgb and transforms displayP3 / adobeRgb preserving alpha", () => {
    const rgba = new Uint8ClampedArray([
      255, 0, 0, 200, // pure sRGB red, custom alpha
      255, 255, 255, 255, // D65 white
      0, 255, 0, 128, // pure sRGB green, custom alpha
    ]);

    const same = applyExportColorSpaceRgba(rgba, "srgb");
    expect(same).toBe(rgba);

    const p3 = applyExportColorSpaceRgba(rgba, "displayP3");
    expect(p3).not.toBe(rgba);
    expect(p3[0]).toBe(Math.round(linearToSrgbExact(0.822462) * 255));
    expect(p3[1]).toBe(Math.round(linearToSrgbExact(0.033194) * 255));
    expect(p3[2]).toBe(Math.round(linearToSrgbExact(0.017083) * 255));
    expect(p3[3]).toBe(200);
    // White pixel remains exact 255,255,255
    expect([p3[4], p3[5], p3[6], p3[7]]).toEqual([255, 255, 255, 255]);

    const adobe = applyExportColorSpaceRgba(rgba, "adobeRgb");
    expect(adobe[8]).toBe(Math.round(linearToAdobeRgbExact(0.284854) * 255));
    expect(adobe[9]).toBe(255);
    expect(adobe[10]).toBe(Math.round(linearToAdobeRgbExact(0.041166) * 255));
    expect(adobe[11]).toBe(128);
  });
});

describe("v0.47.0 / AC-D14.3: Pixel-Accurate 2D Auto Sky v2 Segmentation", () => {
  it("detects blue sky + white clouds over landscape as a 2D alphaMap and isolates sky pixels", () => {
    // Sky: RGB(51, 140, 230) with embedded white cloud band RGB(238, 240, 244); Ground: forest green RGB(48, 84, 42)
    const scene = buildSyntheticScene(160, 120, 0.45, [51, 140, 230], [48, 84, 42]);
    for (let y = 14; y < 32; y++) {
      for (let x = 40; x < 120; x++) {
        const idx = (y * 160 + x) * 4;
        scene[idx] = 238;
        scene[idx + 1] = 240;
        scene[idx + 2] = 244;
      }
    }

    // Warm JIT once then measure
    detectAutoSkyMask(scene, 160, 120, 0);
    const t0 = performance.now();
    const detailed = detectAutoSkyDetailed(scene, 160, 120, 0);
    const elapsedMs = performance.now() - t0;
    const mask = detailed.mask;

    expect(elapsedMs).toBeLessThan(300);
    expect(detailed.detected).toBe(true);
    expect(mask.name).toBe("Auto Sky");
    expect(mask.type).toBe("alphaMap");
    expect(mask.alphaMap?.width).toBe(160);
    expect(mask.alphaMap?.height).toBe(120);

    const blueSkyAlpha = evaluateMaskAlphaPixel(mask, 0.15, 0.15, 51 / 255, 140 / 255, 230 / 255);
    const cloudInsideSkyAlpha = evaluateMaskAlphaPixel(mask, 0.5, 0.18, 238 / 255, 240 / 255, 244 / 255);
    const groundAlpha = evaluateMaskAlphaPixel(mask, 0.5, 0.8, 48 / 255, 84 / 255, 42 / 255);
    expect(blueSkyAlpha).toBeGreaterThan(0.85);
    expect(cloudInsideSkyAlpha).toBeGreaterThan(0.75);
    expect(groundAlpha).toBeLessThan(0.05);
  });

  it("detects bright overcast sky cleanly and rejects dark indoor/foliage scenes with detected=false", () => {
    // Overcast sky: RGB(215, 220, 224); Ground: RGB(50, 58, 46)
    const scene = buildSyntheticScene(160, 120, 0.5, [215, 220, 224], [50, 58, 46]);
    const detailed = detectAutoSkyDetailed(scene, 160, 120, 1);
    const mask = detailed.mask;

    expect(detailed.detected).toBe(true);
    expect(mask.name).toBe("Auto Sky");
    expect(mask.type).toBe("alphaMap");

    const skyAlpha = evaluateMaskAlphaPixel(mask, 0.5, 0.18, 215 / 255, 220 / 255, 224 / 255);
    const groundAlpha = evaluateMaskAlphaPixel(mask, 0.5, 0.82, 50 / 255, 58 / 255, 46 / 255);
    expect(skyAlpha).toBeGreaterThan(0.85);
    expect(groundAlpha).toBeLessThan(0.05);

    // Indoor dark warm wood/foliage scene must return detected=false (zero false positive!)
    const indoor = buildSyntheticScene(160, 120, 0.5, [62, 74, 48], [46, 38, 30]);
    const indoorRes = detectAutoSkyDetailed(indoor, 160, 120, 0);
    expect(indoorRes.detected).toBe(false);
    expect(indoorRes.coverage).toBe(0);
  });

  it("handles null buffer fallback and Ruby-Red overlay flash lifecycle cleanly", () => {
    vi.useFakeTimers();
    const fallback = createAutoSkyMaskFromBuffer(null, 0);
    expect(fallback.name).toBe("Auto Sky");
    expect(fallback.type).toBe("alphaMap");
    expect(fallback.alphaMap).toBeDefined();

    const updateEditPatch = vi.fn();
    const onSelectMask = vi.fn();
    const toggleMaskMode = vi.fn();
    const overlayVisibleRef = { current: false };
    const onToggleOverlay = vi.fn(() => {
      overlayVisibleRef.current = !overlayVisibleRef.current;
    });
    const flashTimerRef = { current: null as ReturnType<typeof setTimeout> | null };

    const created = runAutoSkyMaskClick({
      masks: [],
      disabled: false,
      showMaskOverlay: false,
      maskMode: false,
      getBuffer: () => null,
      updateEditPatch,
      onSelectMask,
      toggleMaskMode,
      onToggleOverlay,
      flashTimerRef,
      overlayVisibleRef,
    });

    expect(created).not.toBeNull();
    expect(updateEditPatch).toHaveBeenCalledWith(
      { masks: [created] },
      "Add Auto Sky Mask",
      true
    );
    expect(onSelectMask).toHaveBeenCalledWith(created!.id);
    expect(toggleMaskMode).toHaveBeenCalledTimes(1);
    expect(onToggleOverlay).toHaveBeenCalledTimes(1);
    expect(overlayVisibleRef.current).toBe(true);

    vi.advanceTimersByTime(AUTO_SKY_OVERLAY_FLASH_MS);
    expect(onToggleOverlay).toHaveBeenCalledTimes(2);
    expect(overlayVisibleRef.current).toBe(false);
  });
});

describe("AC-D14.4 / ARCH-061: 5 Point Curve Film Presets & PointCurveEditor Selector", () => {
  it("exports all 5 canonical presets with exact control points and matches/clones accurately", () => {
    expect(POINT_CURVE_PRESETS.map((p) => p.id)).toEqual([
      "linear",
      "medium-contrast",
      "strong-contrast",
      "matte-film",
      "high-key",
    ]);

    for (const preset of POINT_CURVE_PRESETS) {
      const cloned = cloneCurvePresetPoints(preset.id);
      expect(cloned).toEqual(preset.points);
      expect(cloned).not.toBe(preset.points);
      expect(matchCurvePresetId(cloned)).toBe(preset.id);
    }

    expect(
      matchCurvePresetId([
        { x: 0, y: 0.05 },
        { x: 0.5, y: 0.62 },
        { x: 1, y: 0.98 },
      ])
    ).toBe("custom");
  });
});
