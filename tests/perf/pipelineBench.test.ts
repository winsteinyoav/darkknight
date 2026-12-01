import { describe, it, expect, afterAll } from "vitest";
import { performance } from "node:perf_hooks";
import {
  applyEditSettingsToRgba,
  computeHistogramFromRgba,
} from "../../src/engine/colorPipeline";
import { computeAutoTone } from "../../src/engine/autoTone";
import { createBrowserBackend } from "../../src/services/backend";
import {
  ColorLabel,
  EditSettings,
  Flag,
  PhotoRecord,
  clampEditSettings,
  createDefaultEditSettings,
  normalizeEditSettings,
} from "../../src/types/darkknight";

interface BenchStats {
  name: string;
  runs: number;
  medianMs: number;
  p95Ms: number;
  meanMs: number;
  minMs: number;
  maxMs: number;
  budgetMedianMs: number;
  unit: string;
}

const results: BenchStats[] = [];

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)
  );
  return sorted[idx];
}

function measureSync(
  name: string,
  fn: () => void,
  options: { warmup: number; runs: number; budgetMedianMs: number; unit?: string }
): BenchStats {
  for (let i = 0; i < options.warmup; i++) fn();
  const samples: number[] = [];
  for (let i = 0; i < options.runs; i++) {
    const t0 = performance.now();
    fn();
    samples.push(performance.now() - t0);
  }
  const sorted = samples.slice().sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const stats: BenchStats = {
    name,
    runs: options.runs,
    medianMs: Number(percentile(sorted, 50).toFixed(3)),
    p95Ms: Number(percentile(sorted, 95).toFixed(3)),
    meanMs: Number((sum / sorted.length).toFixed(3)),
    minMs: Number(sorted[0].toFixed(3)),
    maxMs: Number(sorted[sorted.length - 1].toFixed(3)),
    budgetMedianMs: options.budgetMedianMs,
    unit: options.unit ?? "ms",
  };
  results.push(stats);
  return stats;
}

async function measureAsync(
  name: string,
  fn: () => Promise<void>,
  options: { warmup: number; runs: number; budgetMedianMs: number; unit?: string }
): Promise<BenchStats> {
  for (let i = 0; i < options.warmup; i++) await fn();
  const samples: number[] = [];
  for (let i = 0; i < options.runs; i++) {
    const t0 = performance.now();
    await fn();
    samples.push(performance.now() - t0);
  }
  const sorted = samples.slice().sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const stats: BenchStats = {
    name,
    runs: options.runs,
    medianMs: Number(percentile(sorted, 50).toFixed(3)),
    p95Ms: Number(percentile(sorted, 95).toFixed(3)),
    meanMs: Number((sum / sorted.length).toFixed(3)),
    minMs: Number(sorted[0].toFixed(3)),
    maxMs: Number(sorted[sorted.length - 1].toFixed(3)),
    budgetMedianMs: options.budgetMedianMs,
    unit: options.unit ?? "ms",
  };
  results.push(stats);
  return stats;
}

function createSyntheticImageRgba(width: number, height: number): Uint8ClampedArray {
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

function createFullSprint3Edits(): EditSettings {
  const base = createDefaultEditSettings();
  return {
    ...base,
    // Basic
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
    // Tone Curve
    curveHighlights: -20,
    curveLights: 25,
    curveDarks: -18,
    curveShadows: 15,
    // 8-Band HSL (all 8 bands active)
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
    // Effects
    clarity: 45,
    dehaze: 30,
    vignette: -40,
  };
}

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
  };
}

function buildSyntheticCatalog(count: number): PhotoRecord[] {
  const flags: Flag[] = ["none", "pick", "reject"];
  const colors: ColorLabel[] = ["none", "red", "yellow", "green", "blue", "purple"];
  const folders = ["/shoots/alps", "/shoots/tokyo", "/shoots/coast", "/shoots/studio"];
  const baseTs = Date.UTC(2026, 0, 1, 8, 0, 0);
  const defaultEdits = createDefaultEditSettings();

  const records: PhotoRecord[] = [];
  for (let i = 0; i < count; i++) {
    const ts = new Date(baseTs + i * 60_000).toISOString();
    records.push({
      id: `bench-photo-${String(i).padStart(4, "0")}`,
      filePath: `${folders[i % folders.length]}/DK_${String(i).padStart(4, "0")}.jpg`,
      fileName: `DK_${String(i).padStart(4, "0")}_${i % 5 === 0 ? "Sunset" : "Street"}.jpg`,
      folderPath: folders[i % folders.length],
      width: 6000,
      height: 4000,
      fileSize: 8_400_000 + (i % 500) * 1024,
      format: "jpeg",
      capturedAt: i % 7 === 0 ? null : ts,
      importedAt: ts,
      rating: i % 6,
      flag: flags[i % flags.length],
      colorLabel: colors[i % colors.length],
      exif: {
        cameraMake: "Sony",
        cameraModel: "ILCE-7M4",
        lens: "FE 35mm F1.4 GM",
        iso: 100 * (1 + (i % 8)),
        shutterSpeed: "1/250",
        aperture: 2.8,
        focalLength: 35,
      },
      edits: { ...defaultEdits },
    });
  }
  return records;
}

describe("DarkKnight v0.3.0 — CPU Pipeline Micro-Benchmarks", () => {
  afterAll(() => {
    console.log("\n=== CPU MICRO-BENCHMARK SUMMARY (v0.3.0 Baseline) ===");
    console.log("| Benchmark | Runs | Median (ms) | P95 (ms) | Mean (ms) | Min (ms) | Max (ms) | Budget (ms) |");
    console.log("| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
    for (const r of results) {
      console.log(
        `| ${r.name} | ${r.runs} | ${r.medianMs.toFixed(3)} | ${r.p95Ms.toFixed(3)} | ${r.meanMs.toFixed(3)} | ${r.minMs.toFixed(3)} | ${r.maxMs.toFixed(3)} | ${r.budgetMedianMs} |`
      );
    }
    console.log("PERF_CPU_JSON=" + JSON.stringify(results));
  });

  it("1. Full Sprint 3 CPU pixel pipeline (1MP 1000x1000, Basic+Curve+8-HSL+Clarity+Dehaze+Vignette)", () => {
    const W = 1000;
    const H = 1000;
    const src = createSyntheticImageRgba(W, H);
    const dst = new Uint8ClampedArray(W * H * 4);
    const edits = createFullSprint3Edits();

    const stats = measureSync(
      "Full S3 CPU Pipeline (1MP 1000x1000, all stages)",
      () => {
        applyEditSettingsToRgba(src, dst, edits, false, -1, W);
      },
      { warmup: 2, runs: 7, budgetMedianMs: 2500 }
    );

    expect(dst[0] + dst[1] + dst[2]).toBeGreaterThan(0);
    expect(stats.medianMs).toBeLessThan(stats.budgetMedianMs);
  });

  it("2. computeHistogramFromRgba on 1200x800 RGBA image (stride=1 & stride=4)", () => {
    const rgba = createSyntheticImageRgba(1200, 800);
    let lastCount = 0;

    const statsStride1 = measureSync(
      "computeHistogramFromRgba (1200x800, stride=1)",
      () => {
        const h = computeHistogramFromRgba(rgba, 1);
        lastCount = h.pixelCount;
      },
      { warmup: 3, runs: 15, budgetMedianMs: 250 }
    );

    const statsStride4 = measureSync(
      "computeHistogramFromRgba (1200x800, stride=4)",
      () => {
        const h = computeHistogramFromRgba(rgba, 4);
        lastCount = h.pixelCount;
      },
      { warmup: 3, runs: 25, budgetMedianMs: 100 }
    );

    expect(lastCount).toBeGreaterThan(0);
    expect(statsStride1.medianMs).toBeLessThan(statsStride1.budgetMedianMs);
    expect(statsStride4.medianMs).toBeLessThan(statsStride4.budgetMedianMs);
  });

  it("3. computeAutoTone on 256-bin histogram (x1,000 iterations for stable precision)", () => {
    const rgba = createSyntheticImageRgba(600, 400);
    const hist = computeHistogramFromRgba(rgba, 1);
    const current = createDefaultEditSettings();
    let outExposure = 0;

    const stats = measureSync(
      "computeAutoTone (256-bin histogram, x1000 ops)",
      () => {
        for (let i = 0; i < 1000; i++) {
          outExposure = computeAutoTone(hist, current).exposure;
        }
      },
      { warmup: 3, runs: 15, budgetMedianMs: 150 }
    );

    expect(Number.isFinite(outExposure)).toBe(true);
    expect(stats.medianMs).toBeLessThan(stats.budgetMedianMs);
  });

  it("4. normalizeEditSettings & clampEditSettings x 10,000 iterations", () => {
    const dirtyInput: Partial<EditSettings> = {
      temperature: 120,
      exposure: 1.75,
      cropX: 0.2,
      cropY: 0.15,
      cropW: 0.7,
      cropH: 0.7,
      straighten: 12.5,
      rotation: 90,
      clarity: 50,
      vignette: -35,
      hsl: {
        red: { h: 10, s: -20, l: 5 },
        orange: { h: 0, s: 0, l: 0 },
        yellow: { h: 0, s: 0, l: 0 },
        green: { h: 0, s: 0, l: 0 },
        aqua: { h: 0, s: 0, l: 0 },
        blue: { h: -15, s: -80, l: 10 },
        purple: { h: 0, s: 0, l: 0 },
        magenta: { h: 0, s: 0, l: 0 },
      },
    };
    let checksum = 0;

    const normStats = measureSync(
      "normalizeEditSettings (x10,000 calls)",
      () => {
        for (let i = 0; i < 10_000; i++) {
          checksum += normalizeEditSettings(dirtyInput).exposure;
        }
      },
      { warmup: 2, runs: 15, budgetMedianMs: 500 }
    );

    const clampStats = measureSync(
      "clampEditSettings (x10,000 calls)",
      () => {
        for (let i = 0; i < 10_000; i++) {
          checksum += clampEditSettings(dirtyInput).temperature;
        }
      },
      { warmup: 2, runs: 15, budgetMedianMs: 500 }
    );

    expect(checksum).toBeGreaterThan(0);
    expect(normStats.medianMs).toBeLessThan(normStats.budgetMedianMs);
    expect(clampStats.medianMs).toBeLessThan(clampStats.budgetMedianMs);
  });

  it("5. Browser backend listPhotos filtering & sorting across 500-photo catalog", async () => {
    const storage = createMemoryStorage();
    const synthetic500 = buildSyntheticCatalog(500);
    storage.setItem("darkknight_catalog_v1", JSON.stringify(synthetic500));
    storage.setItem("darkknight_seeded_v1", "true");

    const backend = createBrowserBackend({ storage, autoSeed: false });
    // Trigger initial storage load outside hot benchmark
    const all = await backend.listPhotos();
    expect(all.length).toBe(500);

    let filteredCount = 0;
    const statsAll = await measureAsync(
      "BrowserBackend.listPhotos (500 photos, unfiltered sort + clone)",
      async () => {
        const res = await backend.listPhotos();
        filteredCount = res.length;
      },
      { warmup: 3, runs: 20, budgetMedianMs: 150 }
    );

    const statsFiltered = await measureAsync(
      "BrowserBackend.listPhotos (500 photos, combined flag+rating+color+search)",
      async () => {
        const res = await backend.listPhotos({
          flag: "pick",
          minRating: 3,
          colorLabel: "red",
          searchQuery: "sunset",
        });
        filteredCount = res.length;
      },
      { warmup: 3, runs: 20, budgetMedianMs: 100 }
    );

    expect(filteredCount).toBeGreaterThanOrEqual(0);
    expect(statsAll.medianMs).toBeLessThan(statsAll.budgetMedianMs);
    expect(statsFiltered.medianMs).toBeLessThan(statsFiltered.budgetMedianMs);
  });
});
