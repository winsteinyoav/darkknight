import { describe, expect, it } from "vitest";
import { HSL_COLOR_BANDS, createDefaultBwMix } from "../../types/darkknight";
import { computeAutoBwMix } from "../autoBwMix";

describe("ARCH-054: computeAutoBwMix (8-Channel Auto B&W Luminance Analyzer)", () => {
  it("returns all-zero defaults for empty or invalid buffers", () => {
    expect(computeAutoBwMix(new Uint8ClampedArray(0), 0, 0)).toEqual(createDefaultBwMix());
    expect(computeAutoBwMix(new Uint8ClampedArray(16), 0, 4)).toEqual(createDefaultBwMix());
  });

  it("keeps all 8 channels at 0 for neutral monochrome/grayscale images", () => {
    const w = 40;
    const h = 30;
    const rgba = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        const gray = Math.round(((x + y) / (w + h)) * 255);
        rgba[i] = gray;
        rgba[i + 1] = gray;
        rgba[i + 2] = gray;
        rgba[i + 3] = 255;
      }
    }
    expect(computeAutoBwMix(rgba, w, h)).toEqual(createDefaultBwMix());
  });

  it("darkens bright blue skies while lifting warm skin/foliage tones within integer [-45, +45]", () => {
    const w = 160;
    const h = 120;
    const rgba = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        if (y < 60) {
          // Bright blue sky (H ~ 215, high luma)
          rgba[i] = 72;
          rgba[i + 1] = 152;
          rgba[i + 2] = 235;
        } else if (x < 80) {
          // Warm skin / sunset orange (H ~ 25)
          rgba[i] = 185;
          rgba[i + 1] = 112;
          rgba[i + 2] = 74;
        } else {
          // Foliage green (H ~ 120)
          rgba[i] = 64;
          rgba[i + 1] = 132;
          rgba[i + 2] = 68;
        }
        rgba[i + 3] = 255;
      }
    }

    const mix = computeAutoBwMix(rgba, w, h);
    expect(mix.blue).toBeLessThan(-15);
    expect(mix.orange).toBeGreaterThan(5);
    expect(mix.green).toBeGreaterThan(0);

    for (const band of HSL_COLOR_BANDS) {
      expect(Number.isInteger(mix[band])).toBe(true);
      expect(mix[band]).toBeGreaterThanOrEqual(-45);
      expect(mix[band]).toBeLessThanOrEqual(45);
    }
    // Absent magenta/purple bands stay strictly 0
    expect(mix.magenta).toBe(0);
    expect(mix.purple).toBe(0);
  });

  it("is deterministic across repeated calls on identical input", () => {
    const w = 32;
    const h = 24;
    const rgba = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      rgba[i * 4] = (i * 19) % 256;
      rgba[i * 4 + 1] = (i * 37) % 256;
      rgba[i * 4 + 2] = (i * 73) % 256;
      rgba[i * 4 + 3] = 255;
    }
    expect(computeAutoBwMix(rgba, w, h)).toEqual(computeAutoBwMix(rgba, w, h));
  });
});
