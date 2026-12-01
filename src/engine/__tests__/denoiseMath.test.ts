import { describe, expect, it } from "vitest";
import {
  applyColorDenoiseBuffer,
  applyLuminanceDenoiseBuffer,
  applyNoiseReductionBuffer,
  computeNeutralizingWb,
  getDenoiseRadius,
  rgbToYCbCr,
  yCbCrToRgb,
} from "../denoiseMath";
import {
  applyPatchNlmNightDenoise,
  renderDetailLoupeCrop,
} from "../nightDenoise";
import {
  acquireFloat32Scratch,
  acquireUint8ClampedScratch,
  getScratchPoolStats,
  resetScratchPool,
} from "../scratchBufferPool";
import { createDefaultEditSettings } from "../../types/darkknight";
import {
  BUILTIN_EXPORT_PRESETS,
  BUILT_IN_EXPORT_PRESETS,
  DEFAULT_NOISE_REDUCTION,
  NR_SLIDER_SPECS,
  clampExportPresetMaxEdge,
  clampExportPresetQuality,
  clampExportPresetRecord,
  clampNoiseReduction,
  clampNrValue,
  createDefaultNoiseReduction,
  formatNrValue,
  hasNoiseReductionEdits,
  isBuiltinExportPresetId,
  isExportFormat,
  sanitizeCreateExportPresetInput,
  sanitizeExportPresetName,
  sortExportPresets,
} from "../../types/denoiseExportPresets";

/** Deterministic mulberry32 PRNG for reproducible synthetic noise tests. */
function makeRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Deterministic Box-Muller standard normal sample. */
function nextGaussian(rng: () => number): number {
  const u1 = Math.max(1e-7, rng());
  const u2 = rng();
  return Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * u2);
}

function computeVariance(values: number[]): number {
  const n = values.length;
  if (n === 0) return 0;
  const mean = values.reduce((acc, v) => acc + v, 0) / n;
  return values.reduce((acc, v) => acc + (v - mean) * (v - mean), 0) / n;
}

describe("BT.601 YCbCr conversions (rgbToYCbCr / yCbCrToRgb)", () => {
  it("round-trips RGB -> YCbCr -> RGB accurately across primaries, grays, and midtones", () => {
    const samples: [number, number, number][] = [
      [0, 0, 0],
      [1, 1, 1],
      [0.5, 0.5, 0.5],
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
      [0.82, 0.44, 0.19],
      [0.18, 0.65, 0.77],
      [0.62, 0.28, 0.71],
    ];

    for (const [r, g, b] of samples) {
      const [y, cb, cr] = rgbToYCbCr(r, g, b);
      const [rr, gg, bb] = yCbCrToRgb(y, cb, cr);
      expect(rr).toBeCloseTo(r, 4);
      expect(gg).toBeCloseTo(g, 4);
      expect(bb).toBeCloseTo(b, 4);
    }
  });

  it("maps neutral grays to Cb = 0, Cr = 0, and Y = v", () => {
    for (const v of [0, 0.25, 0.5, 0.75, 1.0]) {
      const [y, cb, cr] = rgbToYCbCr(v, v, v);
      expect(y).toBeCloseTo(v, 5);
      expect(cb).toBeCloseTo(0, 5);
      expect(cr).toBeCloseTo(0, 5);
    }
  });
});

describe("getDenoiseRadius", () => {
  it("returns at least 1px for small images and scales proportionally with max dimension", () => {
    expect(getDenoiseRadius(64, 64)).toBe(1);
    expect(getDenoiseRadius(400, 300)).toBe(1);
    expect(getDenoiseRadius(1000, 800)).toBe(2);
    expect(getDenoiseRadius(2000, 1333)).toBe(3);
    expect(getDenoiseRadius(4000, 3000)).toBe(6);
  });
});

describe("Noise Reduction zero-identity at 0 / 0", () => {
  it("returns exact byte-for-byte identical buffers at 0 without mutating source", () => {
    const w = 16;
    const h = 16;
    const src = new Uint8ClampedArray(w * h * 4);
    const rng = makeRng(1337);
    for (let i = 0; i < src.length; i += 4) {
      src[i] = Math.floor(rng() * 256);
      src[i + 1] = Math.floor(rng() * 256);
      src[i + 2] = Math.floor(rng() * 256);
      src[i + 3] = 200;
    }
    const snapshot = new Uint8ClampedArray(src);

    const outLum = applyLuminanceDenoiseBuffer(src, w, h, 0);
    const outCol = applyColorDenoiseBuffer(src, w, h, 0);
    const outBoth = applyNoiseReductionBuffer(src, w, h, 0, 0);

    expect(outLum).not.toBe(src);
    expect(outCol).not.toBe(src);
    expect(outBoth).not.toBe(src);
    expect(Array.from(outLum)).toEqual(Array.from(snapshot));
    expect(Array.from(outCol)).toEqual(Array.from(snapshot));
    expect(Array.from(outBoth)).toEqual(Array.from(snapshot));
    expect(Array.from(src)).toEqual(Array.from(snapshot));
  });

  it("handles negative, NaN, and empty buffer edge cases gracefully", () => {
    const px = new Uint8ClampedArray([120, 80, 200, 255]);
    expect(Array.from(applyLuminanceDenoiseBuffer(px, 1, 1, -25))).toEqual([
      120, 80, 200, 255,
    ]);
    expect(Array.from(applyColorDenoiseBuffer(px, 1, 1, Number.NaN))).toEqual([
      120, 80, 200, 255,
    ]);
    expect(
      Array.from(applyNoiseReductionBuffer(new Uint8ClampedArray(0), 0, 0, 80, 80))
    ).toEqual([]);
  });
});

describe("applyLuminanceDenoiseBuffer (Edge-Preserving Bilateral Luminance NR)", () => {
  it("reduces flat-region Gaussian noise variance by >= 30% at nrLuminance = 100", () => {
    const w = 64;
    const h = 64;
    const src = new Uint8ClampedArray(w * h * 4);
    const rng = makeRng(42);

    for (let i = 0; i < w * h; i++) {
      const n = nextGaussian(rng) * 14.0;
      const v = Math.max(0, Math.min(255, Math.round(128 + n)));
      src[i * 4] = v;
      src[i * 4 + 1] = v;
      src[i * 4 + 2] = v;
      src[i * 4 + 3] = 255;
    }

    const out30 = applyLuminanceDenoiseBuffer(src, w, h, 30);
    const out100 = applyLuminanceDenoiseBuffer(src, w, h, 100);

    const interiorSrc: number[] = [];
    const interiorOut30: number[] = [];
    const interiorOut100: number[] = [];

    for (let y = 2; y < h - 2; y++) {
      for (let x = 2; x < w - 2; x++) {
        const idx = (y * w + x) * 4;
        interiorSrc.push(src[idx]);
        interiorOut30.push(out30[idx]);
        interiorOut100.push(out100[idx]);
      }
    }

    const varSrc = computeVariance(interiorSrc);
    const var30 = computeVariance(interiorOut30);
    const var100 = computeVariance(interiorOut100);

    // AC-8.1 / AC-8.8: >= 30% variance reduction at nrLuminance = 100
    expect(var100).toBeLessThan(varSrc * 0.7);
    // Stronger NR produces stronger smoothing monotonically
    expect(var100).toBeLessThan(var30);
    expect(var30).toBeLessThan(varSrc);
  });

  it("preserves a sharp high-contrast vertical step edge without cross-edge bleeding", () => {
    const w = 40;
    const h = 40;
    const half = w / 2;
    const src = new Uint8ClampedArray(w * h * 4);
    const dark = 28;
    const bright = 228;

    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = (y * w + x) * 4;
        const val = x < half ? dark : bright;
        src[idx] = val;
        src[idx + 1] = val;
        src[idx + 2] = val;
        src[idx + 3] = 230;
      }
    }

    const out = applyLuminanceDenoiseBuffer(src, w, h, 100);

    // Check pixels immediately adjacent to both sides of the step boundary
    for (let y = 2; y < h - 2; y++) {
      const leftEdgeIdx = (y * w + (half - 1)) * 4;
      const rightEdgeIdx = (y * w + half) * 4;

      expect(Math.abs(out[leftEdgeIdx] - dark)).toBeLessThanOrEqual(1);
      expect(Math.abs(out[rightEdgeIdx] - bright)).toBeLessThanOrEqual(1);
      // Edge contrast remains sharp (> 198 / 255)
      expect(out[rightEdgeIdx] - out[leftEdgeIdx]).toBeGreaterThanOrEqual(198);
      // Alpha channel preserved untouched
      expect(out[leftEdgeIdx + 3]).toBe(230);
      expect(out[rightEdgeIdx + 3]).toBe(230);
    }
  });
});

describe("applyColorDenoiseBuffer (BT.601 YCbCr Color NR)", () => {
  it("reduces chroma speckle variance by >= 40% while preserving luminance Y within <= 2/255", () => {
    const w = 48;
    const h = 48;
    const src = new Uint8ClampedArray(w * h * 4);
    const rng = makeRng(2026);
    const targetY = 0.5;

    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = (y * w + x) * 4;
        // Inject strong alternating/random chroma speckle at constant luminance Y = 0.5
        const cbNoise = (rng() - 0.5) * 0.28;
        const crNoise = (rng() - 0.5) * 0.28;
        const [r, g, b] = yCbCrToRgb(targetY, cbNoise, crNoise);
        src[idx] = Math.round(r * 255);
        src[idx + 1] = Math.round(g * 255);
        src[idx + 2] = Math.round(b * 255);
        src[idx + 3] = 245;
      }
    }

    const out = applyColorDenoiseBuffer(src, w, h, 100);

    const srcCb: number[] = [];
    const srcCr: number[] = [];
    const outCb: number[] = [];
    const outCr: number[] = [];
    let maxLumDelta = 0;

    for (let y = 2; y < h - 2; y++) {
      for (let x = 2; x < w - 2; x++) {
        const idx = (y * w + x) * 4;
        const [yS, cbS, crS] = rgbToYCbCr(
          src[idx] / 255,
          src[idx + 1] / 255,
          src[idx + 2] / 255
        );
        const [yO, cbO, crO] = rgbToYCbCr(
          out[idx] / 255,
          out[idx + 1] / 255,
          out[idx + 2] / 255
        );

        srcCb.push(cbS);
        srcCr.push(crS);
        outCb.push(cbO);
        outCr.push(crO);

        maxLumDelta = Math.max(maxLumDelta, Math.abs(yO - yS));
        expect(out[idx + 3]).toBe(245);
      }
    }

    const varCbSrc = computeVariance(srcCb);
    const varCrSrc = computeVariance(srcCr);
    const varCbOut = computeVariance(outCb);
    const varCrOut = computeVariance(outCr);

    // AC-8.1 / AC-8.8: >= 40% reduction in both Cb and Cr speckle variance
    expect(varCbOut).toBeLessThan(varCbSrc * 0.6);
    expect(varCrOut).toBeLessThan(varCrSrc * 0.6);
    // Luminance Y preserved within <= 2/255
    expect(maxLumDelta).toBeLessThanOrEqual(2.0 / 255.0);
  });

  it("keeps luminance detail sharp across a high-contrast monochrome edge even at nrColor = 100", () => {
    const w = 24;
    const h = 24;
    const src = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = (y * w + x) * 4;
        const v = (x + y) % 2 === 0 ? 40 : 210;
        src[idx] = v;
        src[idx + 1] = v;
        src[idx + 2] = v;
        src[idx + 3] = 255;
      }
    }

    const out = applyColorDenoiseBuffer(src, w, h, 100);
    for (let i = 0; i < src.length; i += 4) {
      expect(Math.abs(out[i] - src[i])).toBeLessThanOrEqual(1);
      expect(Math.abs(out[i + 1] - src[i + 1])).toBeLessThanOrEqual(1);
      expect(Math.abs(out[i + 2] - src[i + 2])).toBeLessThanOrEqual(1);
    }
  });
});

describe("applyNoiseReductionBuffer (combined pipeline order)", () => {
  it("applies Color NR followed by Luminance NR and matches sequential calls", () => {
    const w = 24;
    const h = 24;
    const src = new Uint8ClampedArray(w * h * 4);
    const rng = makeRng(77);
    for (let i = 0; i < src.length; i += 4) {
      src[i] = Math.floor(rng() * 256);
      src[i + 1] = Math.floor(rng() * 256);
      src[i + 2] = Math.floor(rng() * 256);
      src[i + 3] = 255;
    }

    const combined = applyNoiseReductionBuffer(src, w, h, 65, 75);
    const step1 = applyColorDenoiseBuffer(src, w, h, 75);
    const step2 = applyLuminanceDenoiseBuffer(step1, w, h, 65);

    expect(Array.from(combined)).toEqual(Array.from(step2));
  });
});

describe("computeNeutralizingWb (White Balance Eyedropper)", () => {
  it("returns exact (0, 0) for neutral grays, pure black, and pure white", () => {
    expect(computeNeutralizingWb(0.5, 0.5, 0.5)).toEqual({
      temperature: 0,
      tint: 0,
    });
    expect(computeNeutralizingWb(0, 0, 0)).toEqual({
      temperature: 0,
      tint: 0,
    });
    expect(computeNeutralizingWb(1, 1, 1)).toEqual({
      temperature: 0,
      tint: 0,
    });
  });

  it("warms temperature (> 0) for a cool blue cast", () => {
    const res = computeNeutralizingWb(0.3, 0.4, 0.7);
    expect(res.temperature).toBe(56);
    expect(res.temperature).toBeGreaterThan(0);
  });

  it("cools temperature (< 0) for a warm orange cast", () => {
    const res = computeNeutralizingWb(0.8, 0.5, 0.3);
    expect(res.temperature).toBe(-64);
    expect(res.temperature).toBeLessThan(0);
  });

  it("shifts tint toward magenta (> 0) for a green cast and green (< 0) for a magenta cast", () => {
    const greenCast = computeNeutralizingWb(0.4, 0.7, 0.4);
    expect(greenCast.temperature).toBe(0);
    expect(greenCast.tint).toBe(41);
    expect(greenCast.tint).toBeGreaterThan(0);

    const magentaCast = computeNeutralizingWb(0.7, 0.35, 0.7);
    expect(magentaCast.temperature).toBe(0);
    expect(magentaCast.tint).toBeLessThan(0);
  });

  it("clamps extreme color casts strictly to [-100, 100] and sanitizes non-finite inputs", () => {
    const pureRed = computeNeutralizingWb(1, 0, 0);
    expect(pureRed.temperature).toBe(-100);
    expect(pureRed.tint).toBeGreaterThanOrEqual(-100);
    expect(pureRed.tint).toBeLessThanOrEqual(100);

    const pureBlue = computeNeutralizingWb(0, 0, 1);
    expect(pureBlue.temperature).toBe(100);

    const pureGreen = computeNeutralizingWb(0, 1, 0);
    expect(pureGreen.tint).toBe(100);

    const nanRes = computeNeutralizingWb(
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY
    );
    expect(Number.isFinite(nanRes.temperature)).toBe(true);
    expect(Number.isFinite(nanRes.tint)).toBe(true);
    expect(nanRes).toEqual({ temperature: 0, tint: 0 });
  });
});

describe("Noise Reduction & Export Preset Types, Defaults & Clamping", () => {
  it("provides exact canonical defaults and slider specs for Noise Reduction", () => {
    expect(DEFAULT_NOISE_REDUCTION).toEqual({ nrLuminance: 0, nrColor: 0 });
    expect(createDefaultNoiseReduction()).toEqual({ nrLuminance: 0, nrColor: 0 });
    expect(NR_SLIDER_SPECS.map((s) => s.key)).toEqual([
      "nrLuminance",
      "nrColor",
    ]);

    expect(clampNrValue(-15)).toBe(0);
    expect(clampNrValue(140)).toBe(100);
    expect(clampNrValue(Number.NaN)).toBe(0);
    expect(clampNrValue(42.5)).toBe(42.5);
    expect(formatNrValue(89.6)).toBe("90");
    expect(formatNrValue(-0)).toBe("0");

    expect(clampNoiseReduction({ nrLuminance: 120, nrColor: -5 })).toEqual({
      nrLuminance: 100,
      nrColor: 0,
    });
    expect(hasNoiseReductionEdits({ nrLuminance: 0, nrColor: 0 })).toBe(false);
    expect(hasNoiseReductionEdits({ nrLuminance: 15, nrColor: 0 })).toBe(true);
    expect(hasNoiseReductionEdits({ nrLuminance: 0, nrColor: 20 })).toBe(true);
  });

  it("matches the 4 canonical built-in Export Presets from Section 3.2 verbatim", () => {
    expect(BUILTIN_EXPORT_PRESETS).toBe(BUILT_IN_EXPORT_PRESETS);
    expect(BUILTIN_EXPORT_PRESETS).toHaveLength(4);

    const byId = new Map(BUILTIN_EXPORT_PRESETS.map((p) => [p.id, p]));

    expect(byId.get("export-web-2048-jpeg")).toMatchObject({
      name: "Web 2048px JPEG",
      isBuiltin: true,
      format: "jpeg",
      quality: 85,
      maxEdge: 2048,
      namingTemplate: "{original}_web",
      watermark: null,
    });

    expect(byId.get("export-print-full-png")).toMatchObject({
      name: "Print Full-Res PNG",
      isBuiltin: true,
      format: "png",
      quality: 100,
      maxEdge: null,
      namingTemplate: "{original}_print",
      watermark: null,
    });

    expect(byId.get("export-instagram-webp")).toMatchObject({
      name: "Social 1080px WebP",
      isBuiltin: true,
      format: "webp",
      quality: 82,
      maxEdge: 1080,
      namingTemplate: "{date}_{seq}_{original}",
      watermark: null,
    });

    expect(byId.get("export-client-proof")).toMatchObject({
      name: "Client Proof Watermarked",
      isBuiltin: true,
      format: "jpeg",
      quality: 78,
      maxEdge: 1600,
      namingTemplate: "{original}_proof",
      watermark: {
        enabled: true,
        text: "© Proof — Do Not Print",
        opacity: 55,
        position: "bottom-right",
        fontSize: 28,
      },
    });

    expect(isBuiltinExportPresetId("export-client-proof")).toBe(true);
    expect(isBuiltinExportPresetId("custom-uuid-1234")).toBe(false);
  });

  it("clamps and sanitizes custom Export Preset inputs, records, and sort order", () => {
    expect(isExportFormat("jpeg")).toBe(true);
    expect(isExportFormat("png")).toBe(true);
    expect(isExportFormat("webp")).toBe(true);
    expect(isExportFormat("tiff")).toBe(false);

    expect(sanitizeExportPresetName("   My 4K WebP   ")).toBe("My 4K WebP");
    expect(sanitizeExportPresetName("a".repeat(100))).toHaveLength(64);
    expect(sanitizeExportPresetName(null)).toBe("");

    expect(clampExportPresetQuality(0)).toBe(1);
    expect(clampExportPresetQuality(150)).toBe(100);
    expect(clampExportPresetQuality(Number.NaN)).toBe(90);
    expect(clampExportPresetQuality(82.4)).toBe(82);

    expect(clampExportPresetMaxEdge(null)).toBeNull();
    expect(clampExportPresetMaxEdge(0)).toBeNull();
    expect(clampExportPresetMaxEdge(-500)).toBeNull();
    expect(clampExportPresetMaxEdge(12)).toBe(64);
    expect(clampExportPresetMaxEdge(50000)).toBe(16384);
    expect(clampExportPresetMaxEdge(3840)).toBe(3840);

    const sanitized = sanitizeCreateExportPresetInput({
      name: "  My 4K WebP  ",
      format: "webp",
      quality: 120,
      maxEdge: 3840,
      namingTemplate: "   ",
      watermark: {
        enabled: true,
        text: "© Studio",
        opacity: 5,
        position: "bottom-right",
        fontSize: 200,
      },
    });

    expect(sanitized).toEqual({
      name: "My 4K WebP",
      format: "webp",
      quality: 100,
      maxEdge: 3840,
      namingTemplate: "{original}_edited",
      watermark: {
        enabled: true,
        text: "© Studio",
        opacity: 10,
        position: "bottom-right",
        fontSize: 96,
      },
    });

    const record = clampExportPresetRecord({
      id: "export-web-2048-jpeg",
      name: "   ",
      isBuiltin: false,
      format: "jpeg",
      quality: -10,
      maxEdge: 20,
      namingTemplate: "{original}_web",
      watermark: null,
      createdAt: "2026-01-01T00:00:00Z",
    });
    expect(record.isBuiltin).toBe(true);
    expect(record.name).toBe("Untitled Preset");
    expect(record.quality).toBe(1);
    expect(record.maxEdge).toBe(64);

    const sorted = sortExportPresets([
      {
        id: "user-z",
        name: "Zebra Proof",
        isBuiltin: false,
        format: "jpeg",
        quality: 80,
        maxEdge: 1200,
        namingTemplate: "{original}",
        watermark: null,
        createdAt: "2026-02-01T00:00:00Z",
      },
      {
        id: "user-a",
        name: "Alpha 4K",
        isBuiltin: false,
        format: "webp",
        quality: 90,
        maxEdge: 3840,
        namingTemplate: "{original}",
        watermark: null,
        createdAt: "2026-02-01T00:00:00Z",
      },
      ...BUILTIN_EXPORT_PRESETS,
    ]);

    // Built-ins come first alphabetically, followed by user presets alphabetically
    expect(sorted.slice(0, 4).every((p) => p.isBuiltin)).toBe(true);
    expect(sorted[4].name).toBe("Alpha 4K");
    expect(sorted[5].name).toBe("Zebra Proof");
  });
});

describe("ARCH-045: Zero-GC Pooled Scratch Buffers (AC-D10.5)", () => {
  it("performs 0 new buffer allocations after warmup across 20 consecutive frames of applyPatchNlmNightDenoise & renderDetailLoupeCrop", () => {
    resetScratchPool();
    const w = 64;
    const h = 48;
    const src = new Uint8ClampedArray(w * h * 4);
    const rng = makeRng(9001);
    for (let i = 0; i < src.length; i += 4) {
      src[i] = Math.floor(rng() * 256);
      src[i + 1] = Math.floor(rng() * 256);
      src[i + 2] = Math.floor(rng() * 256);
      src[i + 3] = 255;
    }

    const nightEdits = {
      ...createDefaultEditSettings(),
      nrNightMode: true,
      nrLuminance: 65,
      nrColor: 75,
      nrDetail: 55,
      nrSmoothness: 60,
      sharpness: 35,
      grainAmount: 15,
    };

    const pooledDst = acquireUint8ClampedScratch("test.nlmOut", src.length);

    // Warmup frame populates all scratch pool slots
    applyPatchNlmNightDenoise(src, w, h, nightEdits, pooledDst);
    renderDetailLoupeCrop(src, w, h, nightEdits, { usePooledOutput: true });

    const statsAfterWarmup = getScratchPoolStats();
    expect(statsAfterWarmup.allocations).toBeGreaterThan(0);
    expect(statsAfterWarmup.entryCount).toBeGreaterThan(0);

    // 20 consecutive frames of both functions must incur ZERO new allocations!
    for (let frame = 0; frame < 20; frame++) {
      const nlmOut = applyPatchNlmNightDenoise(src, w, h, nightEdits, pooledDst);
      const loupeOut = renderDetailLoupeCrop(src, w, h, nightEdits, {
        usePooledOutput: true,
      });
      expect(nlmOut.length).toBe(src.length);
      expect(loupeOut.length).toBe(src.length);
    }

    const statsAfter = getScratchPoolStats();
    expect(statsAfter.allocations).toBe(statsAfterWarmup.allocations);
    expect(statsAfter.hits).toBeGreaterThan(statsAfterWarmup.hits + 100);
    expect(statsAfter.totalBytes).toBeLessThanOrEqual(statsAfter.maxBytes);

    // Verify subarray reuse & reset cleanly
    const f1 = acquireFloat32Scratch("test.f32", 256);
    const f2 = acquireFloat32Scratch("test.f32", 128);
    expect(f1.length).toBe(256);
    expect(f2.length).toBe(128);
    expect(f2.buffer).toBe(f1.buffer);

    resetScratchPool();
    const cleared = getScratchPoolStats();
    expect(cleared.allocations).toBe(0);
    expect(cleared.hits).toBe(0);
    expect(cleared.entryCount).toBe(0);
    expect(cleared.totalBytes).toBe(0);
  });
});
