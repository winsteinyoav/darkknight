import { describe, expect, it } from "vitest";
import { HistogramData } from "../colorPipeline";
import { computeAutoTone } from "../autoTone";
import { createDefaultEditSettings } from "../../types/darkknight";

function makeHistogram(distribution: Array<[number, number]>): HistogramData {
  const r = new Uint32Array(256);
  const g = new Uint32Array(256);
  const b = new Uint32Array(256);
  const luma = new Uint32Array(256);
  let pixelCount = 0;
  let maxCount = 1;
  for (const [bin, count] of distribution) {
    const idx = Math.max(0, Math.min(255, Math.round(bin)));
    r[idx] += count;
    g[idx] += count;
    b[idx] += count;
    luma[idx] += count;
    pixelCount += count;
    if (luma[idx] > maxCount) maxCount = luma[idx];
  }
  return { r, g, b, luma, maxCount, pixelCount };
}

describe("computeAutoTone (Sprint 02 Section 4.2)", () => {
  it("lifts exposure and opens shadows on an underexposed dark histogram", () => {
    const darkHist = makeHistogram([
      [15, 200],
      [35, 500],
      [55, 250],
      [90, 50],
    ]);

    const res = computeAutoTone(darkHist, createDefaultEditSettings());
    expect(res.exposure).toBeGreaterThan(0.4);
    expect(res.shadows).toBeGreaterThan(0);
    expect(res.whites).toBeGreaterThan(0);
  });

  it("lowers exposure and recovers highlights on an overexposed bright histogram", () => {
    const brightHist = makeHistogram([
      [165, 100],
      [205, 450],
      [230, 350],
      [248, 100],
    ]);

    const res = computeAutoTone(brightHist, createDefaultEditSettings());
    expect(res.exposure).toBeLessThan(-0.5);
    expect(res.highlights).toBeLessThan(0);
    expect(res.blacks).toBeLessThan(0);
  });

  it("boosts contrast on a flat low-contrast midtone histogram", () => {
    const flatHist = makeHistogram([
      [115, 300],
      [124, 400],
      [133, 300],
    ]);

    const res = computeAutoTone(flatHist, createDefaultEditSettings());
    expect(res.contrast).toBeGreaterThan(20);
  });

  it("is strictly idempotent and preserves WB & color sliders", () => {
    const hist = makeHistogram([
      [20, 100],
      [80, 400],
      [140, 350],
      [220, 150],
    ]);

    const initial = {
      ...createDefaultEditSettings(),
      temperature: 28,
      tint: -12,
      vibrance: 18,
      saturation: -40,
    };

    const first = computeAutoTone(hist, initial);
    const second = computeAutoTone(hist, first);

    expect(second).toEqual(first);
    expect(first.temperature).toBe(28);
    expect(first.tint).toBe(-12);
    expect(first.vibrance).toBe(18);
    expect(first.saturation).toBe(-40);
  });

  it("returns current edits safely when histogram is empty", () => {
    const empty = makeHistogram([]);
    const current = { ...createDefaultEditSettings(), exposure: 0.75 };
    expect(computeAutoTone(empty, current)).toEqual(current);
  });
});
