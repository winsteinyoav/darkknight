import { describe, it, expect, afterAll } from "vitest";
import { performance } from "node:perf_hooks";
import {
  applyFullPipelineToRgba,
  computeHistogramFromRgba,
} from "../../src/engine/colorPipeline";
import {
  DECODED_IMAGE_CACHE_MAX_ENTRIES,
  DecodedImageLruCache,
  HISTOGRAM_FBO_HEIGHT,
  HISTOGRAM_FBO_WIDTH,
} from "../../src/engine/webglRenderer";
import {
  EditSettings,
  createDefaultEditSettings,
} from "../../src/types/darkknight";

interface EngineBenchRow {
  name: string;
  runs: number;
  medianMs: number;
  p95Ms: number;
  minMs: number;
  budgetMs: number;
}

const rows: EngineBenchRow[] = [];

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)
  );
  return sorted[idx];
}

function measure(
  name: string,
  fn: () => void,
  warmup: number,
  runs: number,
  budgetMs: number
): EngineBenchRow {
  for (let i = 0; i < warmup; i++) fn();
  const samples: number[] = [];
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    fn();
    samples.push(performance.now() - t0);
  }
  samples.sort((a, b) => a - b);
  const row: EngineBenchRow = {
    name,
    runs,
    medianMs: Number(percentile(samples, 50).toFixed(3)),
    p95Ms: Number(percentile(samples, 95).toFixed(3)),
    minMs: Number(samples[0].toFixed(3)),
    budgetMs,
  };
  rows.push(row);
  return row;
}

function createSyntheticRgba(width: number, height: number): Uint8ClampedArray {
  const buf = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    const yf = y / Math.max(1, height - 1);
    for (let x = 0; x < width; x++) {
      const xf = x / Math.max(1, width - 1);
      const idx = (y * width + x) * 4;
      buf[idx] = Math.round(30 + xf * 195);
      buf[idx + 1] = Math.round(25 + yf * 185);
      buf[idx + 2] = Math.round(215 - (xf * 0.5 + yf * 0.5) * 180);
      buf[idx + 3] = 255;
    }
  }
  return buf;
}

function createFullS4Edits(): EditSettings {
  const base = createDefaultEditSettings();
  return {
    ...base,
    temperature: 22,
    tint: -6,
    exposure: 0.65,
    contrast: 18,
    highlights: -28,
    shadows: 32,
    whites: 12,
    blacks: -14,
    vibrance: 24,
    saturation: 8,
    curveHighlights: -20,
    curveLights: 25,
    curveDarks: -18,
    curveShadows: 15,
    hsl: {
      red: { h: 12, s: 18, l: -8 },
      orange: { h: -6, s: 14, l: 6 },
      yellow: { h: 8, s: -10, l: 4 },
      green: { h: -15, s: 22, l: -12 },
      aqua: { h: 10, s: 16, l: 8 },
      blue: { h: -18, s: -35, l: -15 },
      purple: { h: 14, s: 12, l: 5 },
      magenta: { h: -10, s: 20, l: -6 },
    },
    clarity: 45,
    dehaze: 30,
    vignette: -40,
    splitHighlightHue: 40,
    splitHighlightSat: 45,
    splitShadowHue: 220,
    splitShadowSat: 45,
    splitBalance: 10,
    sharpness: 35,
    grainAmount: 20,
  };
}

describe("DarkKnight v0.4.5 — Engine Performance Budgets (ARCH-001 & ARCH-003)", () => {
  afterAll(() => {
    console.log("\n=== ENGINE BENCHMARK SUMMARY (v0.4.5 S4.5) ===");
    console.log("| Benchmark | Runs | Median (ms) | P95 (ms) | Min (ms) | Budget (ms) |");
    console.log("| :--- | ---: | ---: | ---: | ---: | ---: |");
    for (const r of rows) {
      console.log(
        `| ${r.name} | ${r.runs} | ${r.medianMs.toFixed(3)} | ${r.p95Ms.toFixed(3)} | ${r.minMs.toFixed(3)} | ${r.budgetMs} |`
      );
    }
    console.log("PERF_ENGINE_JSON=" + JSON.stringify(rows));
  });

  it("1. Full S3+S4 1MP CPU pipeline (Basic+Curve+8-HSL+Dehaze+Clarity+Vignette+SplitToning+Sharpness+Grain)", () => {
    const W = 1000;
    const H = 1000;
    const src = createSyntheticRgba(W, H);
    const dst = new Uint8ClampedArray(W * H * 4);
    const edits = createFullS4Edits();

    const stats = measure(
      "Full S3+S4 CPU Pipeline (1MP 1000x1000, all stages)",
      () => {
        applyFullPipelineToRgba(src, W, H, dst, W, H, edits, {
          applyCrop: false,
        });
      },
      2,
      7,
      300
    );

    expect(dst[0] + dst[1] + dst[2]).toBeGreaterThan(0);
    expect(stats.medianMs).toBeLessThan(stats.budgetMs);
  });

  it("2. Exposure === 0 fast-skip 1MP CPU pipeline (Basic+Curve+Dehaze v1 single-pass)", () => {
    const W = 1000;
    const H = 1000;
    const src = createSyntheticRgba(W, H);
    const dst = new Uint8ClampedArray(W * H * 4);
    const edits: EditSettings = {
      ...createDefaultEditSettings(),
      processVersion: 1,
      exposure: 0,
      contrast: 20,
      shadows: 25,
      highlights: -25,
      curveLights: 20,
      curveDarks: -15,
      dehaze: 25,
    };

    const stats = measure(
      "Exposure=0 Fast-Skip CPU Pipeline (1MP, Basic+Curve+Dehaze)",
      () => {
        applyFullPipelineToRgba(src, W, H, dst, W, H, edits, {
          applyCrop: false,
        });
      },
      2,
      9,
      100
    );

    expect(stats.medianMs).toBeLessThan(stats.budgetMs);
  });

  it("2b. ARCH-050 Spatial 9-Tap DCP Atmospheric Dehaze 1MP CPU pipeline (v2)", () => {
    const W = 1000;
    const H = 1000;
    const src = createSyntheticRgba(W, H);
    const dst = new Uint8ClampedArray(W * H * 4);
    const edits: EditSettings = {
      ...createDefaultEditSettings(),
      processVersion: 2,
      exposure: 0,
      contrast: 20,
      shadows: 25,
      highlights: -25,
      curveLights: 20,
      curveDarks: -15,
      dehaze: 45,
    };

    const stats = measure(
      "Spatial 9-Tap DCP Dehaze CPU Pipeline (1MP, v2)",
      () => {
        applyFullPipelineToRgba(src, W, H, dst, W, H, edits, {
          applyCrop: false,
        });
      },
      2,
      7,
      125
    );

    expect(stats.medianMs).toBeLessThan(stats.budgetMs);
  });

  it("3. Dedicated 160x120 Histogram FBO computation (<= 2 ms budget vs 1200x800 full-res)", () => {
    const histFboBuf = createSyntheticRgba(
      HISTOGRAM_FBO_WIDTH,
      HISTOGRAM_FBO_HEIGHT
    );
    let count = 0;

    const stats = measure(
      `Histogram FBO (${HISTOGRAM_FBO_WIDTH}x${HISTOGRAM_FBO_HEIGHT}, 76.8 KB, stride=1)`,
      () => {
        const h = computeHistogramFromRgba(histFboBuf, 1);
        count = h.pixelCount;
      },
      5,
      30,
      2.0
    );

    expect(count).toBe(HISTOGRAM_FBO_WIDTH * HISTOGRAM_FBO_HEIGHT);
    expect(stats.medianMs).toBeLessThan(stats.budgetMs);
  });

  it("4. DecodedImageLruCache hit/eviction throughput (x10,000 lookups, bounded <= 8)", () => {
    const cache = new DecodedImageLruCache(DECODED_IMAGE_CACHE_MAX_ENTRIES);
    const fakeImg = { naturalWidth: 1600, naturalHeight: 1067 } as HTMLImageElement;
    const keys = Array.from(
      { length: 8 },
      (_, i) => `data:image/jpeg;base64,${"X".repeat(256)}_${i}`
    );
    for (const k of keys) {
      cache.set(k, { img: fakeImg, sourceHistogram: null });
    }

    let hitCount = 0;
    const stats = measure(
      "DecodedImageLruCache (x10,000 warm hits)",
      () => {
        for (let i = 0; i < 10_000; i++) {
          if (cache.get(keys[i & 7])) hitCount++;
        }
      },
      2,
      15,
      50
    );

    expect(hitCount).toBeGreaterThan(0);
    expect(cache.size).toBeLessThanOrEqual(DECODED_IMAGE_CACHE_MAX_ENTRIES);
    expect(stats.medianMs).toBeLessThan(stats.budgetMs);
  });
});
