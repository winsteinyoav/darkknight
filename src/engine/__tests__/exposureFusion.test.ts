import { describe, expect, it } from "vitest";
import { fuseExposureBracketRgba } from "../exposureFusion";

function renderSyntheticHdrFrame(
  width: number,
  height: number,
  evStops: number
): Uint8ClampedArray {
  const gain = Math.pow(2, evStops);
  const rgba = new Uint8ClampedArray(width * height * 4);
  const halfH = Math.floor(height / 2);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      let rRad: number;
      let gRad: number;
      let bRad: number;

      if (y < halfH) {
        // Bright high-radiance sky with textured cloud waves:
        // clean at -2 EV, partially clipped at 0 EV, fully blown white at +2 EV
        const wave = 0.5 + 0.5 * Math.sin(x * 0.45) * Math.cos(y * 0.35);
        rRad = 1.45 + 0.65 * wave;
        gRad = 2.05 + 0.55 * wave;
        bRad = 2.75 + 0.45 * wave;
      } else {
        // Dark textured foliage / stone foreground:
        // crushed at -2 EV, dim at 0 EV, cleanly exposed at +2 EV
        const checker = ((x >> 2) + (y >> 2)) & 1;
        const detail = 0.5 + 0.5 * Math.sin(x * 0.6 + y * 0.4);
        rRad = 0.09 + 0.045 * checker + 0.025 * detail;
        gRad = 0.12 + 0.055 * detail;
        bRad = 0.07 + 0.035 * checker;
      }

      const r = Math.min(1, Math.max(0, rRad * gain));
      const g = Math.min(1, Math.max(0, gRad * gain));
      const b = Math.min(1, Math.max(0, bRad * gain));

      rgba[idx] = Math.round(r * 255);
      rgba[idx + 1] = Math.round(g * 255);
      rgba[idx + 2] = Math.round(b * 255);
      rgba[idx + 3] = 255;
    }
  }
  return rgba;
}

function regionStats(
  rgba: Uint8ClampedArray,
  width: number,
  yStart: number,
  yEnd: number
): { meanLuma: number; lumaStd: number; wellExposedFrac: number } {
  const lumas: number[] = [];
  let wellExposedCount = 0;

  for (let y = yStart; y < yEnd; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      const r = rgba[idx] / 255;
      const g = rgba[idx + 1] / 255;
      const b = rgba[idx + 2] / 255;
      const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      lumas.push(luma);
      if (luma >= 0.18 && luma <= 0.85) {
        wellExposedCount += 1;
      }
    }
  }

  const meanLuma = lumas.reduce((acc, v) => acc + v, 0) / lumas.length;
  const variance =
    lumas.reduce((acc, v) => acc + (v - meanLuma) * (v - meanLuma), 0) /
    lumas.length;
  return {
    meanLuma,
    lumaStd: Math.sqrt(variance),
    wellExposedFrac: wellExposedCount / lumas.length,
  };
}

describe("Pure-TS Mertens Multi-Scale Exposure Fusion", () => {
  it("fuses a 3-shot (-2/0/+2 EV) HDR bracket recovering both sky and foreground strictly better than any single frame", () => {
    const width = 64;
    const height = 64;
    const halfH = height / 2;

    const dark = renderSyntheticHdrFrame(width, height, -2);
    const mid = renderSyntheticHdrFrame(width, height, 0);
    const bright = renderSyntheticHdrFrame(width, height, +2);

    const fused = fuseExposureBracketRgba([dark, mid, bright], width, height);
    expect(fused.length).toBe(width * height * 4);
    for (let i = 3; i < fused.length; i += 4) {
      expect(fused[i]).toBe(255);
    }

    // Ignore narrow 4px seam around horizon when evaluating each half cleanly
    const scoreFrame = (buf: Uint8ClampedArray) => {
      const sky = regionStats(buf, width, 0, halfH - 4);
      const fg = regionStats(buf, width, halfH + 4, height);
      const minHalfExposed = Math.min(sky.wellExposedFrac, fg.wellExposedFrac);
      const combinedExposed = 0.5 * (sky.wellExposedFrac + fg.wellExposedFrac);
      return { sky, fg, minHalfExposed, combinedExposed };
    };

    const sDark = scoreFrame(dark);
    const sMid = scoreFrame(mid);
    const sBright = scoreFrame(bright);
    const sFused = scoreFrame(fused);

    // Sanity on synthetic inputs: -2 EV crushes foreground, +2 EV blows out sky
    expect(sDark.fg.meanLuma).toBeLessThan(0.1);
    expect(sBright.sky.meanLuma).toBeGreaterThan(0.98);
    expect(sBright.sky.lumaStd).toBeLessThan(0.01);

    // Fused composite recovers both sky AND foreground simultaneously
    expect(sFused.sky.meanLuma).toBeGreaterThan(0.35);
    expect(sFused.sky.meanLuma).toBeLessThan(0.85);
    expect(sFused.sky.lumaStd).toBeGreaterThan(0.02);
    expect(sFused.fg.meanLuma).toBeGreaterThan(0.25);
    expect(sFused.fg.meanLuma).toBeLessThan(0.75);
    expect(sFused.fg.lumaStd).toBeGreaterThan(0.02);

    // Strictly beats every single input frame on simultaneous dual-half well-exposedness
    const bestInputCombined = Math.max(
      sDark.combinedExposed,
      sMid.combinedExposed,
      sBright.combinedExposed
    );
    const bestInputMinHalf = Math.max(
      sDark.minHalfExposed,
      sMid.minHalfExposed,
      sBright.minHalfExposed
    );
    expect(sFused.combinedExposed).toBeGreaterThan(bestInputCombined);
    expect(sFused.minHalfExposed).toBeGreaterThan(bestInputMinHalf);
    expect(sFused.minHalfExposed).toBeGreaterThan(0.85);
  });

  it("reconstructs odd-dimension (65x47) identical frames within maxDelta <= 2/255", () => {
    const width = 65;
    const height = 47;
    const src = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const idx = (y * width + x) * 4;
        const checker = ((x >> 2) + (y >> 2)) & 1 ? 28 : 0;
        src[idx] = Math.min(255, Math.round((x / (width - 1)) * 180) + 30 + checker);
        src[idx + 1] = Math.min(255, Math.round((y / (height - 1)) * 170) + 40);
        src[idx + 2] = Math.min(255, Math.round(((x + y) / (width + height)) * 160) + 50);
        src[idx + 3] = 255;
      }
    }

    const fused = fuseExposureBracketRgba([src, src, src], width, height);
    expect(fused.length).toBe(src.length);

    let maxDelta = 0;
    for (let i = 0; i < src.length; i += 4) {
      for (let c = 0; c < 3; c++) {
        const delta = Math.abs(fused[i + c] - src[i + c]);
        if (delta > maxDelta) maxDelta = delta;
      }
      expect(fused[i + 3]).toBe(255);
    }
    expect(maxDelta).toBeLessThanOrEqual(2);
  });

  it("validates error cases (< 2 frames, mismatched lengths, invalid dimensions) and supports custom options", () => {
    const valid2x2 = new Uint8ClampedArray(2 * 2 * 4).fill(128);
    expect(() => fuseExposureBracketRgba([], 2, 2)).toThrow(/at least 2 frames/i);
    expect(() => fuseExposureBracketRgba([valid2x2], 2, 2)).toThrow(/at least 2 frames/i);
    expect(() =>
      fuseExposureBracketRgba([valid2x2, new Uint8ClampedArray(8)], 2, 2)
    ).toThrow(/buffer length/i);
    expect(() => fuseExposureBracketRgba([valid2x2, valid2x2], 0, 2)).toThrow(
      /positive integer dimensions/i
    );
    expect(() => fuseExposureBracketRgba([valid2x2, valid2x2], 2, -4)).toThrow(
      /positive integer dimensions/i
    );

    const custom = fuseExposureBracketRgba([valid2x2, valid2x2], 2, 2, {
      contrastWeight: 0.5,
      saturationWeight: 1.5,
      wellExposednessWeight: 1.2,
      exposureSigma: 0.25,
      pyramidLevels: 2,
    });
    expect(custom.length).toBe(16);
    expect(custom[0]).toBe(128);
    expect(custom[3]).toBe(255);
  });
});
