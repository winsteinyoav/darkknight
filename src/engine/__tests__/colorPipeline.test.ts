import { describe, expect, it } from "vitest";
import {
  DEFAULT_EDIT_SETTINGS,
  clampEditSettings,
  createDefaultEditSettings,
  hasEdits,
} from "../../types/darkknight";
import {
  applyEditSettingsToRgb,
  applyEditSettingsToRgba,
  computeHistogramFromRgba,
} from "../colorPipeline";

describe("colorPipeline (7-step Section 4 math)", () => {
  it("acts as an exact identity when all 10 settings are 0", () => {
    const samples: Array<[number, number, number]> = [
      [0, 0, 0],
      [1, 1, 1],
      [0.5, 0.5, 0.5],
      [0.82, 0.41, 0.19],
      [0.12, 0.67, 0.93],
    ];

    for (const [r, g, b] of samples) {
      const [outR, outG, outB] = applyEditSettingsToRgb(
        r,
        g,
        b,
        DEFAULT_EDIT_SETTINGS
      );
      expect(outR).toBeCloseTo(r, 5);
      expect(outG).toBeCloseTo(g, 5);
      expect(outB).toBeCloseTo(b, 5);
    }
  });

  it("clamps out-of-range edit settings and detects hasEdits accurately", () => {
    expect(hasEdits(DEFAULT_EDIT_SETTINGS)).toBe(false);

    const clamped = clampEditSettings({
      temperature: 250,
      tint: -999,
      exposure: 12.5,
      contrast: -150,
      saturation: 180,
    });

    expect(clamped.temperature).toBe(100);
    expect(clamped.tint).toBe(-100);
    expect(clamped.exposure).toBe(5);
    expect(clamped.contrast).toBe(-100);
    expect(clamped.saturation).toBe(100);
    expect(hasEdits(clamped)).toBe(true);
  });

  it("increases brightness on positive exposure and decreases on negative exposure", () => {
    const base: [number, number, number] = [0.35, 0.4, 0.3];

    const brighter = applyEditSettingsToRgb(base[0], base[1], base[2], {
      ...createDefaultEditSettings(),
      exposure: 2.0,
    });
    const darker = applyEditSettingsToRgb(base[0], base[1], base[2], {
      ...createDefaultEditSettings(),
      exposure: -2.0,
    });

    expect(brighter[0]).toBeGreaterThan(base[0] + 0.2);
    expect(brighter[1]).toBeGreaterThan(base[1] + 0.2);
    expect(brighter[2]).toBeGreaterThan(base[2] + 0.2);

    expect(darker[0]).toBeLessThan(base[0] - 0.1);
    expect(darker[1]).toBeLessThan(base[1] - 0.1);
    expect(darker[2]).toBeLessThan(base[2] - 0.1);
  });

  it("produces pure grayscale (R == G == B) at saturation = -100", () => {
    const [r, g, b] = applyEditSettingsToRgb(0.85, 0.32, 0.18, {
      ...createDefaultEditSettings(),
      saturation: -100,
    });

    const expectedLum = 0.2126 * 0.85 + 0.7152 * 0.32 + 0.0722 * 0.18;
    expect(r).toBeCloseTo(expectedLum, 5);
    expect(g).toBeCloseTo(expectedLum, 5);
    expect(b).toBeCloseTo(expectedLum, 5);
    expect(r).toBeCloseTo(g, 6);
    expect(g).toBeCloseTo(b, 6);
  });

  it("shifts warm/cool on temperature and green/magenta on tint", () => {
    const [warmR, , warmB] = applyEditSettingsToRgb(0.5, 0.5, 0.5, {
      ...createDefaultEditSettings(),
      temperature: 80,
    });
    expect(warmR).toBeGreaterThan(0.5);
    expect(warmB).toBeLessThan(0.5);

    const [coolR, , coolB] = applyEditSettingsToRgb(0.5, 0.5, 0.5, {
      ...createDefaultEditSettings(),
      temperature: -80,
    });
    expect(coolR).toBeLessThan(0.5);
    expect(coolB).toBeGreaterThan(0.5);

    const [, magG] = applyEditSettingsToRgb(0.5, 0.5, 0.5, {
      ...createDefaultEditSettings(),
      tint: 80,
    });
    const [, greenG] = applyEditSettingsToRgb(0.5, 0.5, 0.5, {
      ...createDefaultEditSettings(),
      tint: -80,
    });
    expect(magG).toBeLessThan(0.5);
    expect(greenG).toBeGreaterThan(0.5);
  });

  it("adjusts contrast around 18% middle gray (v2) / 0.5 (v1) and targets shadows vs highlights", () => {
    // v2 linear-light log S-curve pivots cleanly at 18% linear middle gray (sRGB ~0.461356)
    const mid18Srgb = 1.055 * Math.pow(0.18, 1 / 2.4) - 0.055;
    const [midR] = applyEditSettingsToRgb(mid18Srgb, mid18Srgb, mid18Srgb, {
      ...createDefaultEditSettings(),
      contrast: 100,
    });
    expect(midR).toBeCloseTo(mid18Srgb, 4);

    // v1 legacy pivots cleanly at 0.5 sRGB
    const [v1MidR] = applyEditSettingsToRgb(0.5, 0.5, 0.5, {
      ...createDefaultEditSettings(),
      processVersion: 1,
      contrast: 100,
    });
    expect(v1MidR).toBeCloseTo(0.5, 5);

    const [hiC] = applyEditSettingsToRgb(0.75, 0.75, 0.75, {
      ...createDefaultEditSettings(),
      contrast: 100,
    });
    const [loC] = applyEditSettingsToRgb(0.25, 0.25, 0.25, {
      ...createDefaultEditSettings(),
      contrast: 100,
    });
    expect(hiC).toBeGreaterThan(0.75);
    expect(loC).toBeLessThan(0.25);

    const [liftedDark] = applyEditSettingsToRgb(0.15, 0.15, 0.15, {
      ...createDefaultEditSettings(),
      shadows: 100,
    });
    const [liftedBright] = applyEditSettingsToRgb(0.85, 0.85, 0.85, {
      ...createDefaultEditSettings(),
      shadows: 100,
    });
    // Shadows mask affects darks far more strongly than brights
    expect(liftedDark - 0.15).toBeGreaterThan(liftedBright - 0.85);
  });

  it("preserves exact original pixels when showBefore = true and shifts histogram on exposure change", () => {
    const src = new Uint8ClampedArray([
      80, 90, 100, 255,
      110, 120, 130, 255,
      60, 70, 80, 255,
      100, 110, 120, 255,
    ]);
    const dstBefore = new Uint8ClampedArray(src.length);
    const dstBright = new Uint8ClampedArray(src.length);

    const brightEdits = { ...createDefaultEditSettings(), exposure: 2.0 };
    applyEditSettingsToRgba(src, dstBefore, brightEdits, true);
    applyEditSettingsToRgba(src, dstBright, brightEdits, false);

    expect(Array.from(dstBefore)).toEqual(Array.from(src));

    const histOrig = computeHistogramFromRgba(dstBefore);
    const histBright = computeHistogramFromRgba(dstBright);

    const meanLuma = (h: ReturnType<typeof computeHistogramFromRgba>) => {
      let sum = 0;
      for (let i = 0; i < 256; i++) sum += i * h.luma[i];
      return sum / h.pixelCount;
    };

    expect(meanLuma(histBright)).toBeGreaterThan(meanLuma(histOrig) + 40);
  });

  it("renders left half unmodified and right half edited in horizontal split mode", () => {
    // 4x1 row of vivid red-orange pixels
    const src = new Uint8ClampedArray([
      220, 60, 40, 255,
      220, 60, 40, 255,
      220, 60, 40, 255,
      220, 60, 40, 255,
    ]);
    const dst = new Uint8ClampedArray(src.length);
    const monoEdits = { ...createDefaultEditSettings(), saturation: -100 };

    applyEditSettingsToRgba(src, dst, monoEdits, false, 0.5, 4);

    // Pixels 0 and 1 (left half) stay original color (R > G)
    expect(dst[0]).toBe(220);
    expect(dst[1]).toBe(60);
    expect(dst[4]).toBe(220);
    expect(dst[5]).toBe(60);

    // Pixels 2 and 3 (right half) become grayscale (R == G == B)
    expect(dst[8]).toBe(dst[9]);
    expect(dst[9]).toBe(dst[10]);
    expect(dst[12]).toBe(dst[13]);
    expect(dst[13]).toBe(dst[14]);
  });
});
