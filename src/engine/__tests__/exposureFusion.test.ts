import { describe, expect, it } from "vitest";
import {
  alignBracketFramesRgba,
  computeMtbAndExclusion,
  estimateMtbShiftRgba,
  shiftRgbaClamped,
} from "../bracketAlign";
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

function handheldHdrRadiance(x: number, y: number): [number, number, number] {
  const h1 = Math.max(0, 30 - Math.abs(x - 40));
  const h2 = Math.max(0, 22 - Math.trunc((Math.abs(x - 122) * 2) / 3));
  const skyY = 56 - h1 - h2;
  const fgY = 78 + Math.max(-8, Math.min(8, Math.trunc((x - 80) / 10)));
  const inTower = x >= 74 && x < 88 && y >= 18 && y < 74;
  const inHouse = x >= 26 && x < 52 && y >= 72 && y < 98;

  if (inTower) {
    return [0.05, 0.055, 0.065];
  }
  if (y < skyY) {
    const sunD2 = (x - 24) * (x - 24) + (y - 16) * (y - 16);
    if (sunD2 <= 100) return [2.3, 2.2, 1.9];
    if (x >= 104 && x < 148 && y >= 12 && y < 24) return [1.95, 2.0, 2.15];
    return [1.1, 1.35, 1.75];
  }
  if (y < fgY || inHouse) {
    const cx = Math.max(0, Math.min(159, x));
    const cy = Math.max(0, Math.min(119, y));
    const t = (cx / 160) * 0.04 + (cy / 120) * 0.02;
    return [0.21 + t, 0.19 + t, 0.15 + t];
  }
  if (x >= 102 && x < 136 && y >= 88 && y < 110) {
    const checker = (Math.floor((x - 102) / 4) + Math.floor((y - 88) / 4)) % 2;
    return checker === 0 ? [0.08, 0.072, 0.055] : [0.026, 0.03, 0.022];
  }
  return [0.045, 0.055, 0.035];
}

function renderHandheldHdrFrame(
  width: number,
  height: number,
  exposureScale: number,
  shiftX: number,
  shiftY: number
): Uint8ClampedArray {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [rRad, gRad, bRad] = handheldHdrRadiance(x - shiftX, y - shiftY);
      const idx = (y * width + x) * 4;
      rgba[idx] = Math.round(Math.min(1, Math.max(0, rRad * exposureScale)) * 255);
      rgba[idx + 1] = Math.round(Math.min(1, Math.max(0, gRad * exposureScale)) * 255);
      rgba[idx + 2] = Math.round(Math.min(1, Math.max(0, bRad * exposureScale)) * 255);
      rgba[idx + 3] = 255;
    }
  }
  return rgba;
}

function interiorRgbaMse(
  a: Uint8ClampedArray,
  b: Uint8ClampedArray,
  width: number,
  height: number,
  margin: number
): number {
  let sumSq = 0;
  let count = 0;
  for (let y = margin; y < height - margin; y++) {
    for (let x = margin; x < width - margin; x++) {
      const idx = (y * width + x) * 4;
      for (let c = 0; c < 3; c++) {
        const d = (a[idx + c] - b[idx + c]) / 255;
        sumSq += d * d;
        count += 1;
      }
    }
  }
  return sumSq / Math.max(1, count);
}

describe("Pure-TS Ward MTB Handheld Alignment", () => {
  it("computes exact 256-bin histogram median, MTB, and near-median exclusion mask", () => {
    const odd = computeMtbAndExclusion(new Uint8Array([10, 48, 50, 52, 200]), 4);
    expect(odd.median).toBe(50);
    expect(Array.from(odd.mtb)).toEqual([0, 0, 0, 1, 1]);
    expect(Array.from(odd.excl)).toEqual([1, 0, 0, 0, 1]);

    const even = computeMtbAndExclusion(new Uint8Array([10, 40, 60, 200]), 4);
    expect(even.median).toBe(50);
    expect(Array.from(even.mtb)).toEqual([0, 0, 1, 1]);
    expect(Array.from(even.excl)).toEqual([1, 1, 1, 1]);
  });

  it("recovers (+7, -5) and (-6, +4) handheld shifts on a 160x120 -2/0/+2 EV bracket within <= 1 px and cuts fusion MSE > 5x", () => {
    const width = 160;
    const height = 120;
    const darkGt = renderHandheldHdrFrame(width, height, 0.25, 0, 0);
    const mid = renderHandheldHdrFrame(width, height, 1.0, 0, 0);
    const brightGt = renderHandheldHdrFrame(width, height, 4.0, 0, 0);

    const darkShifted = renderHandheldHdrFrame(width, height, 0.25, 7, -5);
    const brightShifted = renderHandheldHdrFrame(width, height, 4.0, -6, 4);

    const darkShift = estimateMtbShiftRgba(mid, darkShifted, width, height, 32);
    expect(Math.abs(darkShift.dx - -7)).toBeLessThanOrEqual(1);
    expect(Math.abs(darkShift.dy - 5)).toBeLessThanOrEqual(1);

    const brightShift = estimateMtbShiftRgba(mid, brightShifted, width, height, 32);
    expect(Math.abs(brightShift.dx - 6)).toBeLessThanOrEqual(1);
    expect(Math.abs(brightShift.dy - -4)).toBeLessThanOrEqual(1);

    const { aligned, shifts } = alignBracketFramesRgba(
      [darkShifted, brightShifted, mid],
      width,
      height,
      32
    );
    expect(shifts[2]).toEqual({ dx: 0, dy: 0 });
    expect(Math.abs(shifts[0].dx - -7)).toBeLessThanOrEqual(1);
    expect(Math.abs(shifts[0].dy - 5)).toBeLessThanOrEqual(1);
    expect(Math.abs(shifts[1].dx - 6)).toBeLessThanOrEqual(1);
    expect(Math.abs(shifts[1].dy - -4)).toBeLessThanOrEqual(1);

    // Edge-clamped shifting introduces zero black borders on shifted sky corners
    const clampedDark = shiftRgbaClamped(
      darkShifted,
      width,
      height,
      shifts[0].dx,
      shifts[0].dy
    );
    expect(clampedDark.length).toBe(darkShifted.length);
    const topRightOff = (width - 1) * 4;
    expect(clampedDark[topRightOff]).toBe(aligned[0][topRightOff]);
    expect(clampedDark[topRightOff]).toBeGreaterThan(40);
    expect(clampedDark[topRightOff + 2]).toBeGreaterThan(70);
    expect(clampedDark[topRightOff + 3]).toBe(255);

    const groundTruth = fuseExposureBracketRgba([darkGt, mid, brightGt], width, height, {
      alignFrames: false,
    });
    const fusedUnaligned = fuseExposureBracketRgba(
      [darkShifted, mid, brightShifted],
      width,
      height,
      { alignFrames: false }
    );
    const fusedAligned = fuseExposureBracketRgba(
      [darkShifted, mid, brightShifted],
      width,
      height,
      { alignFrames: true, maxAlignShiftPx: 32 }
    );

    const mseUnaligned = interiorRgbaMse(groundTruth, fusedUnaligned, width, height, 12);
    const mseAligned = interiorRgbaMse(groundTruth, fusedAligned, width, height, 12);
    expect(mseUnaligned).toBeGreaterThan(0.002);
    expect(mseAligned * 5).toBeLessThan(mseUnaligned);
    expect(mseAligned).toBeLessThan(0.0005);
  });

  it("handles small (16x16) and odd-dimension (65x47) frames safely with alignFrames: true", () => {
    const smallDark = renderSyntheticHdrFrame(16, 16, -1);
    const smallBright = renderSyntheticHdrFrame(16, 16, +1);
    const smallFused = fuseExposureBracketRgba([smallDark, smallBright], 16, 16, {
      alignFrames: true,
    });
    expect(smallFused.length).toBe(16 * 16 * 4);
    for (let i = 3; i < smallFused.length; i += 4) {
      expect(smallFused[i]).toBe(255);
    }
    const smallAlign = alignBracketFramesRgba([smallDark, smallBright], 16, 16, 8);
    expect(smallAlign.aligned.length).toBe(2);
    expect(smallAlign.aligned[0].length).toBe(16 * 16 * 4);

    const oddDark = renderHandheldHdrFrame(65, 47, 0.35, 3, -2);
    const oddMid = renderHandheldHdrFrame(65, 47, 1.0, 0, 0);
    const oddBright = renderHandheldHdrFrame(65, 47, 2.5, -2, 2);
    const oddFused = fuseExposureBracketRgba([oddDark, oddMid, oddBright], 65, 47, {
      alignFrames: true,
      maxAlignShiftPx: 16,
    });
    expect(oddFused.length).toBe(65 * 47 * 4);
    for (let i = 3; i < oddFused.length; i += 4) {
      expect(oddFused[i]).toBe(255);
    }
  });
});
