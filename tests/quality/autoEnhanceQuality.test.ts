import { describe, expect, it } from "vitest";
import { createDefaultEditSettings } from "../../src/types/darkknight";
import {
  applyFullPipelineToRgba,
  computeHistogramFromRgba,
} from "../../src/engine/colorPipeline";
import { computeAutoEnhance, computeAutoTone } from "../../src/engine/autoTone";
import {
  AUTO_STYLES,
  AUTO_STYLE_LABELS,
  AutoStyle,
  analyzeSceneMetrics,
  computeDeepAutoEnhance,
} from "../../src/engine/sceneAutoEnhance";
import { interpolateAutoEnhanceEdits } from "../../src/store/developBatchSyncActions";
import {
  SPATIAL_DISPLAY_PASS_FRAGMENT_SHADER_SOURCE,
  buildSpatialDisplayPassFragmentShaderSource,
} from "../../src/engine/shaders/spatialDisplayPass.frag";
import {
  clearSourceAnalysisProvider,
  getSourceAnalysisBuffer,
  registerSourceAnalysisProvider,
} from "../../src/services/sourceAnalysisChannel";

const W = 160;
const H = 120;

function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function clampU8(v: number): number {
  return Math.max(0, Math.min(255, Math.round(v * 255)));
}

function buildScene(
  fn: (x: number, y: number, rng: () => number) => [number, number, number],
  seed = 101
): Uint8ClampedArray {
  const buf = new Uint8ClampedArray(W * H * 4);
  const rng = makeRng(seed);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const [r, g, b] = fn(x, y, rng);
      const o = (y * W + x) << 2;
      buf[o] = clampU8(r);
      buf[o + 1] = clampU8(g);
      buf[o + 2] = clampU8(b);
      buf[o + 3] = 255;
    }
  }
  return buf;
}

function renderAndMeasure(src: Uint8ClampedArray, edits = createDefaultEditSettings()) {
  const dst = new Uint8ClampedArray(src.length);
  applyFullPipelineToRgba(src, W, H, dst, W, H, edits);
  return { dst, metrics: analyzeSceneMetrics(dst, W, H) };
}

// --- Synthetic Photographic Scene Generators ---

function makeUnderexposedDaylight(): Uint8ClampedArray {
  return buildScene((x, y) => {
    const u = x / (W - 1);
    const v = y / (H - 1);
    if (v < 0.5) {
      // Dim cool sky
      return [0.22 + u * 0.14, 0.28 + u * 0.16, 0.38 + u * 0.18];
    }
    // Dark foreground meadow with natural midtone spread
    return [0.10 + u * 0.18, 0.18 + u * 0.22, 0.11 + u * 0.14];
  }, 11);
}

function makeBacklitOverexposed(): Uint8ClampedArray {
  return buildScene((x, y) => {
    const u = x / (W - 1);
    const v = y / (H - 1);
    if (v < 0.42) {
      // Bright backlit sky approaching clipping
      const sunDist = Math.hypot(u - 0.5, v - 0.2);
      const boost = Math.max(0, 0.12 - sunDist * 0.3);
      return [0.88 + boost, 0.90 + boost, 0.94 + boost];
    }
    // Deep shadowed foreground subject (p25 < 0.24)
    return [0.06 + u * 0.12, 0.07 + u * 0.12, 0.08 + u * 0.12];
  }, 22);
}

function makeGoldenSunset(): Uint8ClampedArray {
  return buildScene((x, y) => {
    const u = x / (W - 1);
    const v = y / (H - 1);
    if (v < 0.6) {
      // Warm amber-gold sky gradient (hue ~25-42 deg, high warmFraction)
      const g = 0.42 + (1 - v) * 0.22;
      return [0.88 - v * 0.12, g, 0.16 + u * 0.08];
    }
    // Warm sunlit horizon reflection & foreground
    return [0.48 + u * 0.18, 0.28 + u * 0.10, 0.11 + u * 0.05];
  }, 33);
}

function makeGreenCastIndoorPortrait(): Uint8ClampedArray {
  return buildScene((x, y) => {
    const u = x / (W - 1);
    const v = y / (H - 1);
    const dx = (u - 0.5) / 0.24;
    const dy = (v - 0.46) / 0.30;
    if (dx * dx + dy * dy <= 1.0) {
      // Portrait face skin under fluorescent green tint
      return [0.68, 0.57, 0.36];
    }
    // Neutral indoor wall polluted by strong fluorescent green cast
    const grad = 0.38 + v * 0.24;
    return [grad * 0.84, grad * 1.16, grad * 0.85];
  }, 44);
}

function makeHighIsoStarryNight(): Uint8ClampedArray {
  const buf = buildScene((x, y, rng) => {
    const v = y / (H - 1);
    const base = v < 0.72 ? 0.11 : 0.07;
    const nY = (rng() - 0.5) * 0.22;
    const nCb = (rng() - 0.5) * 0.06;
    const nCr = (rng() - 0.5) * 0.06;
    return [base + nY + nCr, base + nY, base + nY + 0.04 + nCb];
  }, 55);
  // Add crisp isolated 2x2 pinpoint stars (< 1% of image area)
  const stars = [
    [25, 22], [60, 18], [95, 30], [130, 15], [45, 50], [112, 46],
  ];
  for (const [sx, sy] of stars) {
    for (let dy = 0; dy <= 1; dy++) {
      for (let dx = 0; dx <= 1; dx++) {
        const o = ((sy + dy) * W + (sx + dx)) << 2;
        buf[o] = 248;
        buf[o + 1] = 246;
        buf[o + 2] = 238;
      }
    }
  }
  return buf;
}

function makeFlatOvercast(): Uint8ClampedArray {
  return buildScene((x, y) => {
    const u = x / (W - 1);
    const v = y / (H - 1);
    // Compressed midtone dynamic range (p95 - p05 < 0.35) with muted overcast sky & olive hills
    if (v < 0.5) {
      const lum = 0.48 + u * 0.10;
      return [lum * 0.88, lum * 0.96, lum * 1.12];
    }
    const lum = 0.34 + u * 0.10;
    return [lum * 0.92, lum * 1.08, lum * 0.84];
  }, 66);
}

function makeMonochrome(): Uint8ClampedArray {
  return buildScene((x, y) => {
    const u = x / (W - 1);
    const v = y / (H - 1);
    const g = 0.08 + 0.78 * (0.6 * u + 0.4 * v);
    return [g, g, g];
  }, 77);
}

function makeWellExposedBalanced(): Uint8ClampedArray {
  return buildScene((x, y) => {
    const u = x / (W - 1);
    const v = y / (H - 1);
    // Balanced natural daylight landscape: p05 ~ 0.10, p50 ~ 0.47, p95 ~ 0.84, realistic sat ~ 0.22
    const base = 0.04 + 0.86 * (0.88 * u + 0.12 * (1 - v));
    if (v < 0.45) {
      return [
        Math.min(0.93, base * 0.88),
        Math.min(0.93, base * 0.98),
        Math.min(0.94, base * 1.12),
      ];
    }
    return [
      Math.min(0.92, base * 0.96),
      Math.min(0.93, base * 1.06),
      Math.min(0.90, base * 0.86),
    ];
  }, 88);
}

function makeAlreadyVividScene(): Uint8ClampedArray {
  return buildScene((x, y) => {
    const u = x / (W - 1);
    const v = y / (H - 1);
    // High-saturation floral garden (meanSat >= 0.55)
    if (v < 0.5) return [0.16, 0.52 + u * 0.28, 0.88];
    return [0.85 - u * 0.20, 0.22 + v * 0.12, 0.20];
  }, 99);
}

describe("Deepening Sprint D1 — 2D Scene-Adaptive Auto Enhance IQ Suite (AC-D1.2, AC-D1.3, AC-D1.8)", () => {
  it("accurately classifies all 6 photographic scenes + monochrome and produces friendly labels (AC-D1.2)", () => {
    const cases: Array<{
      name: string;
      buf: Uint8ClampedArray;
      expectedScene: string;
      expectedLabel: string;
    }> = [
      { name: "golden sunset", buf: makeGoldenSunset(), expectedScene: "sunset", expectedLabel: "Golden Hour" },
      { name: "high-ISO starry night", buf: makeHighIsoStarryNight(), expectedScene: "night", expectedLabel: "Night Scene" },
      { name: "backlit / high-contrast", buf: makeBacklitOverexposed(), expectedScene: "backlit", expectedLabel: "Backlit" },
      { name: "flat / overcast", buf: makeFlatOvercast(), expectedScene: "flat", expectedLabel: "Overcast" },
      { name: "monochrome", buf: makeMonochrome(), expectedScene: "monochrome", expectedLabel: "Monochrome" },
      { name: "well-exposed", buf: makeWellExposedBalanced(), expectedScene: "well-exposed", expectedLabel: "Balanced" },
    ];

    for (const c of cases) {
      const res = computeDeepAutoEnhance(c.buf, W, H);
      expect(res.scene, `${c.name} scene mismatch`).toBe(c.expectedScene);
      expect(res.sceneLabel, `${c.name} label mismatch`).toBe(c.expectedLabel);
    }
  });

  it("preserves Golden Hour sunset warmth (temperature >= -6) and neutralizes indoor green cast (tint >= +8) (AC-D1.2)", () => {
    const sunsetRes = computeDeepAutoEnhance(makeGoldenSunset(), W, H);
    expect(sunsetRes.scene).toBe("sunset");
    expect(sunsetRes.edits.temperature).toBeGreaterThanOrEqual(-6);

    const portraitRes = computeDeepAutoEnhance(makeGreenCastIndoorPortrait(), W, H);
    expect(portraitRes.edits.tint).toBeGreaterThanOrEqual(8);

    const monoRes = computeDeepAutoEnhance(makeMonochrome(), W, H);
    expect(monoRes.edits.temperature).toBe(0);
    expect(monoRes.edits.tint).toBe(0);
    expect(monoRes.edits.vibrance).toBe(0);
  });

  it("is strictly idempotent across repeated calls on every scene (AC-D1.2)", () => {
    const scenes = [
      makeUnderexposedDaylight(),
      makeBacklitOverexposed(),
      makeGoldenSunset(),
      makeGreenCastIndoorPortrait(),
      makeHighIsoStarryNight(),
      makeFlatOvercast(),
      makeMonochrome(),
      makeWellExposedBalanced(),
    ];

    for (const buf of scenes) {
      const base = { ...createDefaultEditSettings(), cameraProfile: "landscape" as const, cropW: 0.9 };
      const first = computeDeepAutoEnhance(buf, W, H, base);
      const second = computeDeepAutoEnhance(buf, W, H, first.edits);
      expect(second.edits).toEqual(first.edits);
      expect(second.scene).toBe(first.scene);
      expect(first.edits.cameraProfile).toBe("landscape");
      expect(first.edits.cropW).toBeCloseTo(0.9, 4);
    }
  });

  it("enforces zero highlight blowouts (clipHighRatio <= 0.015), noise-gated clarity/dehaze on night, mood preservation, inverse-sat vibrance & well-exposed restraint (AC-D1.3)", () => {
    const allScenes: Array<[string, Uint8ClampedArray]> = [
      ["underexposed", makeUnderexposedDaylight()],
      ["backlit", makeBacklitOverexposed()],
      ["sunset", makeGoldenSunset()],
      ["portrait", makeGreenCastIndoorPortrait()],
      ["night", makeHighIsoStarryNight()],
      ["flat", makeFlatOvercast()],
      ["monochrome", makeMonochrome()],
      ["well-exposed", makeWellExposedBalanced()],
    ];

    for (const [name, buf] of allScenes) {
      const res = computeDeepAutoEnhance(buf, W, H);
      const { metrics: outMetrics } = renderAndMeasure(buf, res.edits);
      expect(
        outMetrics.clipHighRatio,
        `${name} blew out highlights (clipHighRatio=${outMetrics.clipHighRatio.toFixed(4)})`
      ).toBeLessThanOrEqual(0.015);
    }

    // Underexposed scene lifts exposure cleanly
    const underRes = computeDeepAutoEnhance(makeUnderexposedDaylight(), W, H);
    expect(underRes.edits.exposure).toBeGreaterThan(0.2);

    // Backlit scene strongly recovers highlights and opens shadows
    const backlitRes = computeDeepAutoEnhance(makeBacklitOverexposed(), W, H);
    expect(backlitRes.edits.highlights).toBeLessThanOrEqual(-35);
    expect(backlitRes.edits.shadows).toBeGreaterThanOrEqual(28);

    // Noisy starry night: high noise detected, zero clarity/dehaze, moody output p50 < 0.36
    const nightBuf = makeHighIsoStarryNight();
    const nightRes = computeDeepAutoEnhance(nightBuf, W, H);
    expect(nightRes.metrics.estimatedNoise).toBeGreaterThan(0.030);
    expect(nightRes.edits.clarity).toBe(0);
    expect(nightRes.edits.dehaze).toBe(0);
    const { metrics: nightOut } = renderAndMeasure(nightBuf, nightRes.edits);
    expect(nightOut.p50).toBeLessThan(0.36);

    // Flat / overcast boosts contrast & micro-depth
    const flatRes = computeDeepAutoEnhance(makeFlatOvercast(), W, H);
    expect(flatRes.edits.contrast).toBeGreaterThanOrEqual(16);
    expect(flatRes.edits.clarity).toBeGreaterThan(0);

    // Already vivid image receives 0 extra vibrance
    const vividBuf = makeAlreadyVividScene();
    const vividRes = computeDeepAutoEnhance(vividBuf, W, H);
    expect(vividRes.metrics.meanSat).toBeGreaterThanOrEqual(0.44);
    expect(vividRes.edits.vibrance).toBe(0);

    // Already well-exposed photo receives restrained micro-adjustments ONLY
    const balancedRes = computeDeepAutoEnhance(makeWellExposedBalanced(), W, H);
    expect(Math.abs(balancedRes.edits.exposure)).toBeLessThanOrEqual(0.20);
    expect(Math.abs(balancedRes.edits.contrast)).toBeLessThanOrEqual(8);
  });

  it("delegates computeAutoEnhance to computeDeepAutoEnhance when sourceRgba is provided", () => {
    const sunset = makeGoldenSunset();
    const hist = computeHistogramFromRgba(sunset, 1);
    const deep = computeDeepAutoEnhance(sunset, W, H);
    const viaWrapper = computeAutoEnhance(hist, createDefaultEditSettings(), null, {
      data: sunset,
      width: W,
      height: H,
    });
    expect(viaWrapper).toEqual(deep.edits);
    expect(viaWrapper.temperature).toBeGreaterThanOrEqual(-6);
  });

  it("specializes Pass 2 Night Denoise shader lazily behind #ifdef ENABLE_NIGHT_DENOISE", () => {
    const leanSrc = buildSpatialDisplayPassFragmentShaderSource(false);
    const nightSrc = buildSpatialDisplayPassFragmentShaderSource(true);

    expect(leanSrc).toBe(SPATIAL_DISPLAY_PASS_FRAGMENT_SHADER_SOURCE);
    expect(leanSrc.startsWith("#version 300 es")).toBe(true);
    expect(leanSrc).toContain("#ifdef ENABLE_NIGHT_DENOISE");
    expect(leanSrc).not.toContain("#define ENABLE_NIGHT_DENOISE 1");

    expect(
      nightSrc.startsWith("#version 300 es\n#define ENABLE_NIGHT_DENOISE 1\n")
    ).toBe(true);
    expect(nightSrc).toContain("computeStarEdgeProtect");
    expect(nightSrc).toContain("nlmOffsets[8]");
  });

  it("routes 2D source analysis buffers cleanly through sourceAnalysisChannel scoped by photoId", () => {
    const sunset = makeGoldenSunset();
    clearSourceAnalysisProvider();
    expect(getSourceAnalysisBuffer("photo-1")).toBeNull();

    registerSourceAnalysisProvider("photo-1", () => ({
      data: sunset,
      width: W,
      height: H,
    }));
    expect(getSourceAnalysisBuffer("photo-1")?.width).toBe(W);
    expect(getSourceAnalysisBuffer("photo-2")).toBeNull();

    clearSourceAnalysisProvider();
    expect(getSourceAnalysisBuffer("photo-1")).toBeNull();
  });

  it("executes analyzeSceneMetrics + computeDeepAutoEnhance within <= 10 ms median at 160x120 (AC-D1.8)", () => {
    const nightBuf = makeHighIsoStarryNight();
    // Warm up V8 JIT
    for (let i = 0; i < 5; i++) {
      analyzeSceneMetrics(nightBuf, W, H);
      computeDeepAutoEnhance(nightBuf, W, H);
    }

    const analyzeTimings: number[] = [];
    const fullTimings: number[] = [];
    for (let i = 0; i < 25; i++) {
      const tA = performance.now();
      analyzeSceneMetrics(nightBuf, W, H);
      analyzeTimings.push(performance.now() - tA);

      const tF = performance.now();
      computeDeepAutoEnhance(nightBuf, W, H);
      fullTimings.push(performance.now() - tF);
    }
    analyzeTimings.sort((a, b) => a - b);
    fullTimings.sort((a, b) => a - b);
    const analyzeMedianMs = analyzeTimings[Math.floor(analyzeTimings.length / 2)];
    const fullMedianMs = fullTimings[Math.floor(fullTimings.length / 2)];
    expect(analyzeMedianMs).toBeLessThanOrEqual(10);
    expect(fullMedianMs).toBeLessThanOrEqual(10);
  });
});

// --- v0.30.0 Deep Auto Styles & Optical Guards Quantitative IQ Suite ---

function makeNaturalPortraitFrame(): Uint8ClampedArray {
  return buildScene((x, y) => {
    const u = x / (W - 1), v = y / (H - 1);
    const dx = (u - 0.5) / 0.28, dy = (v - 0.48) / 0.34;
    if (dx * dx + dy * dy <= 1.0) {
      const shade = 0.92 + 0.08 * (1 - Math.hypot(dx, dy));
      return [0.76 * shade, 0.56 * shade, 0.42 * shade];
    }
    const bg = 0.26 + 0.28 * v;
    return [bg * 0.94, bg * 0.98, bg * 1.08];
  }, 130);
}

function makeBrightBlueSkyLandscape(): Uint8ClampedArray {
  return buildScene((x, y) => {
    const u = x / (W - 1), v = y / (H - 1);
    if (v < 0.55) {
      const grad = 1 - v / 0.55;
      return [0.34 + 0.14 * grad, 0.56 + 0.16 * grad, 0.84 + 0.11 * grad];
    }
    return [0.16 + 0.18 * u, 0.24 + 0.22 * u, 0.12 + 0.10 * u];
  }, 131);
}

function makeDuskFrame(noisy: boolean): Uint8ClampedArray {
  return buildScene((x, y, rng) => {
    const u = x / (W - 1), v = y / (H - 1);
    let r = v < 0.45 ? 0.34 + 0.34 * (v / 0.45) : 0.06 + 0.16 * u;
    let g = v < 0.45 ? 0.36 + 0.28 * (v / 0.45) : 0.07 + 0.18 * u;
    let b = v < 0.45 ? 0.54 + 0.18 * (v / 0.45) : 0.09 + 0.18 * u;
    if (noisy) {
      const nY = (rng() - 0.5) * 0.18, nC = (rng() - 0.5) * 0.05;
      r += nY + nC; g += nY; b += nY - nC;
    }
    return [r, g, b];
  }, 132);
}

function measureRegionMeanHueDeg(
  buf: Uint8ClampedArray, x0F: number, x1F: number, y0F: number, y1F: number
): number {
  let sumR = 0, sumG = 0, sumB = 0, count = 0;
  for (let y = Math.floor(H * y0F); y < Math.ceil(H * y1F); y++) {
    for (let x = Math.floor(W * x0F); x < Math.ceil(W * x1F); x++) {
      const o = (y * W + x) << 2;
      sumR += buf[o] / 255; sumG += buf[o + 1] / 255; sumB += buf[o + 2] / 255; count++;
    }
  }
  const r = sumR / count, g = sumG / count, b = sumB / count;
  const maxC = Math.max(r, g, b), minC = Math.min(r, g, b), d = maxC - minC;
  if (d < 1e-6) return 0;
  if (maxC === r) return (((g - b) / d + (g < b ? 6 : 0)) * 60) % 360;
  return maxC === g ? ((b - r) / d + 2) * 60 : ((r - g) / d + 4) * 60;
}

describe("v0.30.0 — Opinionated Auto Styles & Photographic Optical Guards IQ Suite", () => {
  it("protects portrait skin tones in Portrait, Balanced, and Vivid (clarity <= 3, dehaze === 0, natural hue)", () => {
    const portrait = makeNaturalPortraitFrame();
    const srcHue = measureRegionMeanHueDeg(portrait, 0.40, 0.60, 0.36, 0.60);
    const balanced = computeDeepAutoEnhance(portrait, W, H, undefined, "balanced");
    const portraitStyle = computeDeepAutoEnhance(portrait, W, H, undefined, "portrait");
    const vivid = computeDeepAutoEnhance(portrait, W, H, undefined, "vivid");

    expect(balanced.metrics.skinFraction).toBeGreaterThan(0.14);
    expect(balanced.edits.clarity).toBeLessThanOrEqual(3);
    expect(balanced.edits.dehaze).toBe(0);
    expect(portraitStyle.edits.clarity).toBeLessThanOrEqual(2);
    expect(portraitStyle.edits.dehaze).toBe(0);
    expect(portraitStyle.edits.temperature).toBeGreaterThanOrEqual(-6);
    expect(portraitStyle.edits.temperature).toBeLessThanOrEqual(14);
    expect(portraitStyle.edits.tint).toBeGreaterThanOrEqual(-10);
    expect(portraitStyle.edits.tint).toBeLessThanOrEqual(12);
    expect(vivid.edits.clarity).toBeLessThanOrEqual(3);
    expect(vivid.edits.dehaze).toBe(0);

    for (const res of [balanced, portraitStyle]) {
      const { dst, metrics } = renderAndMeasure(portrait, res.edits);
      const outHue = measureRegionMeanHueDeg(dst, 0.40, 0.60, 0.36, 0.60);
      expect(outHue).toBeGreaterThanOrEqual(14);
      expect(outHue).toBeLessThanOrEqual(46);
      expect(Math.abs(outHue - srcHue)).toBeLessThanOrEqual(10);
      expect(metrics.clipHighRatio).toBeLessThanOrEqual(0.015);
    }
  });

  it("protects bright blue-sky landscapes in Vivid & Balanced (clip <= 1.5%, dehaze <= 8, no blue blowout)", () => {
    const skyBuf = makeBrightBlueSkyLandscape();
    const balanced = computeDeepAutoEnhance(skyBuf, W, H, undefined, "balanced");
    const vivid = computeDeepAutoEnhance(skyBuf, W, H, undefined, "vivid");

    expect(balanced.edits.dehaze).toBeLessThanOrEqual(8);
    expect(vivid.edits.dehaze).toBeLessThanOrEqual(8);
    expect(vivid.edits.vibrance).toBeLessThanOrEqual(26);

    for (const [label, res] of [["balanced", balanced], ["vivid", vivid]] as const) {
      const { dst, metrics } = renderAndMeasure(skyBuf, res.edits);
      expect(metrics.clipHighRatio, `${label} sky clipHighRatio`).toBeLessThanOrEqual(0.015);
      let skyPixels = 0, blueClipped = 0, satSum = 0;
      for (let y = 0; y < Math.floor(H * 0.5); y++) {
        for (let x = 0; x < W; x++) {
          const o = (y * W + x) << 2;
          const r = dst[o] / 255, g = dst[o + 1] / 255, b = dst[o + 2] / 255;
          const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn, l = 0.5 * (mx + mn);
          satSum += d > 1e-6 ? d / Math.max(1 - Math.abs(2 * l - 1), 1e-6) : 0;
          if (b >= 0.99) blueClipped++;
          skyPixels++;
        }
      }
      expect(blueClipped / skyPixels, `${label} blue-channel clip`).toBeLessThanOrEqual(0.02);
      expect(satSum / skyPixels, `${label} mean sky sat`).toBeLessThan(0.85);
    }
  });

  it("reduces shadow lift via universal noise-gated recovery on high-ISO noisy dusk vs clean dusk", () => {
    const cleanDusk = makeDuskFrame(false), noisyDusk = makeDuskFrame(true);
    const cleanRes = computeDeepAutoEnhance(cleanDusk, W, H, undefined, "balanced");
    const noisyRes = computeDeepAutoEnhance(noisyDusk, W, H, undefined, "balanced");

    expect(cleanRes.scene).not.toBe("night");
    expect(noisyRes.scene).not.toBe("night");
    expect(cleanRes.metrics.estimatedNoise).toBeLessThan(0.015);
    expect(noisyRes.metrics.estimatedNoise).toBeGreaterThan(0.030);
    expect(cleanRes.edits.shadows).toBeGreaterThan(noisyRes.edits.shadows);
    expect(noisyRes.edits.clarity).toBe(0);
    expect(noisyRes.edits.dehaze).toBe(0);

    const cleanPortrait = computeDeepAutoEnhance(cleanDusk, W, H, undefined, "portrait");
    const noisyPortrait = computeDeepAutoEnhance(noisyDusk, W, H, undefined, "portrait");
    expect(cleanPortrait.edits.shadows).toBeGreaterThan(noisyPortrait.edits.shadows);
  });

  it("produces 5 distinct, bounded AutoStyle presets on the same scene and exact 0 edits at strength 0", () => {
    const scene = makeUnderexposedDaylight(), defaults = createDefaultEditSettings();
    const hist = computeHistogramFromRgba(scene, 1);
    const byStyle = new Map<AutoStyle, ReturnType<typeof computeDeepAutoEnhance>>();

    for (const style of AUTO_STYLES) {
      expect(AUTO_STYLE_LABELS[style].length).toBeGreaterThan(0);
      const res = computeDeepAutoEnhance(scene, W, H, defaults, style);
      expect(res.style).toBe(style);
      byStyle.set(style, res);

      const viaWrapper = computeAutoEnhance(hist, defaults, null, { data: scene, width: W, height: H }, style);
      expect(viaWrapper).toEqual(res.edits);

      const { metrics } = renderAndMeasure(scene, res.edits);
      expect(metrics.clipHighRatio, `${style} clipHighRatio`).toBeLessThanOrEqual(0.015);
      expect(computeDeepAutoEnhance(scene, W, H, defaults, style, 0).edits).toEqual(defaults);
      expect(interpolateAutoEnhanceEdits(defaults, res.edits, 0)).toEqual(defaults);
    }

    const signatures = new Set(AUTO_STYLES.map((s) => JSON.stringify(byStyle.get(s)!.edits)));
    expect(signatures.size).toBe(5);
    const bal = byStyle.get("balanced")!.edits, nat = byStyle.get("natural")!.edits;
    const viv = byStyle.get("vivid")!.edits, flm = byStyle.get("filmic")!.edits;
    const por = byStyle.get("portrait")!.edits;

    expect(nat.clarity).toBe(0);
    expect(nat.dehaze).toBe(0);
    expect(viv.contrast).toBeGreaterThanOrEqual(bal.contrast);
    expect(viv.vibrance).toBeGreaterThanOrEqual(bal.vibrance);
    expect(flm.highlights).toBeLessThanOrEqual(bal.highlights);
    expect(flm.dehaze).toBe(0);
    expect(por.clarity).toBeLessThanOrEqual(2);
    expect(por.dehaze).toBe(0);
  });
});

// --- v0.31.0 Critic #3 Auto Mode & Taste Adversarial IQ Suite ---

function makeAlpineSnowScene(): Uint8ClampedArray {
  return buildScene((x, y) => {
    const u = x / (W - 1), v = y / (H - 1);
    if (v < 0.72) {
      // Bright snow slope with gentle sunlit/shade modulation (lum 0.78..0.93, neutral cool white)
      const lum = 0.78 + 0.14 * u;
      return [lum * 0.96, lum * 0.98, Math.min(0.96, lum * 1.04)];
    }
    // Dark alpine evergreens / rocks along bottom edge
    return [0.16 + 0.08 * u, 0.22 + 0.10 * u, 0.18 + 0.08 * u];
  }, 301);
}

function makeNightCityStreetlamps(): Uint8ClampedArray {
  return buildScene((x, y) => {
    const u = x / (W - 1), v = y / (H - 1);
    // 8% bright sodium/LED streetlamps & storefront windows (p95 >= 0.90)
    const d1 = Math.hypot(u - 0.25, v - 0.30);
    const d2 = Math.hypot(u - 0.75, v - 0.35);
    if (d1 < 0.12 || d2 < 0.12) return [0.95, 0.93, 0.86];
    // 20% dim illuminated street / buildings (lum ~ 0.16..0.28)
    if (v > 0.74) return [0.22 + 0.06 * u, 0.20 + 0.06 * u, 0.24 + 0.05 * u];
    // 72% dark night sky & unlit shadows (lum ~ 0.04..0.11 -> p50 ~ 0.10, p75 ~ 0.24)
    return [0.05 + 0.05 * v, 0.06 + 0.05 * v, 0.09 + 0.06 * v];
  }, 302);
}

function makeDramaticSilhouette(): Uint8ClampedArray {
  return buildScene((x, y) => {
    const u = x / (W - 1), v = y / (H - 1);
    if (v < 0.48) {
      return [0.84 + 0.08 * u, 0.86 + 0.06 * u, 0.92 + 0.04 * u];
    }
    // Jet-black silhouette foreground (< 0.06 lum, sparse midtones)
    return [0.02 + 0.03 * u, 0.02 + 0.03 * u, 0.03 + 0.03 * u];
  }, 303);
}

function makeDimCandlelight(): Uint8ClampedArray {
  return buildScene((x, y) => {
    const u = x / (W - 1), v = y / (H - 1);
    const dist = Math.hypot(u - 0.5, v - 0.5);
    const glow = Math.max(0.06, 0.32 - dist * 0.42);
    return [Math.min(0.85, glow * 1.65), glow * 0.88, glow * 0.30];
  }, 304);
}

function makeClearBlueSky(): Uint8ClampedArray {
  return buildScene((x, y) => {
    const u = x / (W - 1), v = y / (H - 1);
    if (v < 0.78) {
      return [0.22 + 0.10 * v, 0.52 + 0.12 * v, 0.88 + 0.06 * (1 - v)];
    }
    return [0.36 + 0.08 * u, 0.35 + 0.08 * u, 0.34 + 0.08 * u];
  }, 305);
}

function makeDeepCobaltZenithSky(): Uint8ClampedArray {
  return buildScene((x, y) => {
    const u = x / (W - 1), v = y / (H - 1);
    if (v < 0.65) {
      // Deep cobalt zenith sky: lum = 0.2126*0.14 + 0.7152*0.30 + 0.0722*0.85 = 0.3057 (~0.306)
      return [0.14, 0.30, 0.85];
    }
    return [0.28 + 0.14 * u, 0.30 + 0.14 * u, 0.29 + 0.14 * u];
  }, 306);
}

function makeDenseGreenForestPortrait(): Uint8ClampedArray {
  return buildScene((x, y) => {
    const u = x / (W - 1), v = y / (H - 1);
    const dx = (u - 0.5) / 0.22, dy = (v - 0.5) / 0.28;
    if (dx * dx + dy * dy <= 1.0) {
      return [0.72, 0.52, 0.39];
    }
    // Dense vibrant forest foliage (> 75% area, high green chroma, no neutral green cast)
    return [0.14 + 0.06 * u, 0.44 + 0.12 * v, 0.12 + 0.05 * u];
  }, 307);
}

function makeSkinTonePortrait(r8: number, g8: number, b8: number): Uint8ClampedArray {
  const sr = r8 / 255, sg = g8 / 255, sb = b8 / 255;
  return buildScene((x, y) => {
    const u = x / (W - 1), v = y / (H - 1);
    const dx = (u - 0.5) / 0.28, dy = (v - 0.48) / 0.34;
    if (dx * dx + dy * dy <= 1.0) {
      const shade = 0.94 + 0.06 * (1 - Math.hypot(dx, dy));
      return [sr * shade, sg * shade, sb * shade];
    }
    const bg = 0.32 + 0.24 * v;
    return [bg * 0.98, bg, bg * 1.03];
  }, 308);
}

function makeBalancedPhoneHdrJpeg(): Uint8ClampedArray {
  return buildScene((x, y) => {
    const u = x / (W - 1), v = y / (H - 1);
    // Crisp phone HDR: p05 ~ 0.06, p50 ~ 0.48, p95 ~ 0.90, p98 ~ 0.94, vivid colors
    const base = 0.03 + 0.91 * u;
    if (v < 0.42) {
      return [Math.min(0.95, base * 0.86), Math.min(0.95, base * 0.96), Math.min(0.96, base * 1.12)];
    }
    return [Math.min(0.95, base * 1.08), Math.min(0.95, base * 1.02), Math.min(0.92, base * 0.82)];
  }, 309);
}

function makePreClippedSpecularScene(): Uint8ClampedArray {
  return buildScene((x, y) => {
    const u = x / (W - 1), v = y / (H - 1);
    // ~3% pre-existing blown specular sun / chrome reflections
    if (Math.hypot(u - 0.5, v - 0.25) < 0.10) return [1.0, 1.0, 1.0];
    // Normal slightly underexposed midtone body so auto wants positive lift
    const base = 0.14 + 0.44 * u;
    return [base * 0.96, base * 1.02, base * 1.04];
  }, 310);
}

function makeWarmTungstenPortrait(): Uint8ClampedArray {
  return buildScene((x, y) => {
    const u = x / (W - 1), v = y / (H - 1);
    const dx = (u - 0.5) / 0.25, dy = (v - 0.48) / 0.30;
    if (dx * dx + dy * dy <= 1.0) {
      return [0.76, 0.56, 0.40];
    }
    // Neutral beige wall under warm tungsten bulb (strong orange cast in neutral subset)
    const g = 0.40 + 0.16 * v;
    return [g * 1.15, g * 0.98, g * 0.78];
  }, 311);
}

describe("v0.31.0 — Critic #3 Auto Mode & Taste Adversarial IQ Suite (P0 & P1)", () => {
  it("protects alpine snow / high-key white from gray exposure drag, dehaze, and yellowing (P0-1)", () => {
    const snow = makeAlpineSnowScene();
    for (const style of AUTO_STYLES) {
      const res = computeDeepAutoEnhance(snow, W, H, undefined, style);
      expect(res.scene, `${style} must not classify snow as flat`).not.toBe("flat");
      expect(res.edits.exposure, `${style} snow exp`).toBeGreaterThanOrEqual(-0.20);
      expect(res.edits.highlights, `${style} snow hi`).toBeGreaterThanOrEqual(-18);
      expect(res.edits.blacks, `${style} snow bl`).toBeGreaterThanOrEqual(-10);
      expect(res.edits.dehaze, `${style} snow dh`).toBe(0);
      expect(res.edits.temperature, `${style} snow temp`).toBeLessThanOrEqual(8);
    }
    const bal = computeDeepAutoEnhance(snow, W, H);
    const { metrics: outM } = renderAndMeasure(snow, bal.edits);
    expect(outM.p50).toBeGreaterThan(0.70);
  });

  it("classifies night cityscapes with bright streetlamps as Night and preserves dark mood + silhouettes (P0-2)", () => {
    const nightCity = makeNightCityStreetlamps();
    const res = computeDeepAutoEnhance(nightCity, W, H);
    expect(res.metrics.p95).toBeGreaterThanOrEqual(0.85);
    expect(res.metrics.p50).toBeLessThan(0.16);
    expect(res.metrics.p75).toBeLessThan(0.36);
    expect(res.scene).toBe("night");
    expect(res.edits.exposure).toBeLessThanOrEqual(0.25);
    expect(res.edits.shadows).toBeLessThanOrEqual(20);
    expect(res.edits.blacks).toBeLessThanOrEqual(0);
    expect(res.edits.clarity).toBe(0);
    expect(res.edits.dehaze).toBe(0);

    const silhouette = makeDramaticSilhouette();
    const silRes = computeDeepAutoEnhance(silhouette, W, H);
    expect(silRes.edits.shadows).toBeLessThanOrEqual(20);
  });

  it("resists chromatic WB attractors on clear blue sky, deep cobalt zenith sky, green forest, and preserves dim candlelight warmth (P0-3, P1-8)", () => {
    const blueSky = makeClearBlueSky();
    const skyRes = computeDeepAutoEnhance(blueSky, W, H);
    expect(skyRes.edits.temperature).toBeLessThanOrEqual(10);
    expect(skyRes.edits.dehaze).toBeLessThanOrEqual(8);

    const cobaltSky = makeDeepCobaltZenithSky();
    const cobaltBal = computeDeepAutoEnhance(cobaltSky, W, H, undefined, "balanced");
    const cobaltViv = computeDeepAutoEnhance(cobaltSky, W, H, undefined, "vivid");
    expect(cobaltBal.edits.temperature).toBeLessThanOrEqual(10);
    expect(cobaltBal.edits.dehaze).toBeLessThanOrEqual(8);
    expect(cobaltViv.edits.dehaze).toBeLessThanOrEqual(8);

    const forestPortrait = makeDenseGreenForestPortrait();
    const forestRes = computeDeepAutoEnhance(forestPortrait, W, H);
    expect(forestRes.edits.tint).toBeLessThanOrEqual(10);

    const candle = makeDimCandlelight();
    const candleRes = computeDeepAutoEnhance(candle, W, H);
    expect(candleRes.metrics.p50).toBeLessThan(0.18);
    expect(candleRes.edits.temperature).toBeGreaterThanOrEqual(-15);
  });

  it("detects and protects diverse Fitzpatrick VI (58,36,26) and Fitzpatrick I (230,178,165) skin tones (P0-4)", () => {
    const cases: Array<[string, [number, number, number]]> = [
      ["Fitzpatrick VI", [58, 36, 26]],
      ["Fitzpatrick I", [230, 178, 165]],
    ];
    for (const [label, [r8, g8, b8]] of cases) {
      const buf = makeSkinTonePortrait(r8, g8, b8);
      const bal = computeDeepAutoEnhance(buf, W, H, undefined, "balanced");
      const viv = computeDeepAutoEnhance(buf, W, H, undefined, "vivid");
      expect(bal.metrics.skinFraction, `${label} skinFraction`).toBeGreaterThan(0.14);
      expect(bal.edits.clarity, `${label} bal clarity`).toBeLessThanOrEqual(3);
      expect(bal.edits.dehaze, `${label} bal dehaze`).toBe(0);
      expect(viv.edits.clarity, `${label} viv clarity`).toBeLessThanOrEqual(3);
      expect(viv.edits.dehaze, `${label} viv dehaze`).toBe(0);
    }
  });

  it("keeps already-balanced phone HDR JPEGs subtle and refines Natural, Filmic, Vivid, and Portrait styles (P1-7, P1-11)", () => {
    const hdr = makeBalancedPhoneHdrJpeg();
    const bal = computeDeepAutoEnhance(hdr, W, H, undefined, "balanced");
    expect(Math.abs(bal.edits.exposure)).toBeLessThanOrEqual(0.15);
    expect(bal.edits.clarity).toBeLessThanOrEqual(3);
    expect(bal.edits.dehaze).toBe(0);

    const under = makeUnderexposedDaylight();
    const uBal = computeDeepAutoEnhance(under, W, H, undefined, "balanced");
    const uNat = computeDeepAutoEnhance(under, W, H, undefined, "natural");
    const uFlm = computeDeepAutoEnhance(under, W, H, undefined, "filmic");
    expect(Math.abs(uNat.edits.exposure)).toBeLessThanOrEqual(Math.abs(uBal.edits.exposure));
    expect(uFlm.edits.blacks).toBeGreaterThanOrEqual(-14);
    expect(uFlm.edits.blacks).toBeGreaterThanOrEqual(uBal.edits.blacks);

    const tungsten = makeWarmTungstenPortrait();
    const porRes = computeDeepAutoEnhance(tungsten, W, H, undefined, "portrait");
    expect(porRes.edits.temperature).toBeLessThan(-6);
    expect(porRes.edits.temperature).toBeGreaterThanOrEqual(-18);
  });

  it("honors relative specular clipping budget even at strength = 1.5 with 3% pre-clipped source speculars (P0-5, P1-10)", () => {
    const spec = makePreClippedSpecularScene();
    const srcMetrics = analyzeSceneMetrics(spec, W, H);
    expect(srcMetrics.clipHighRatio).toBeGreaterThan(0.02);
    expect(srcMetrics.clipHighRatio).toBeLessThan(0.05);

    const res = computeDeepAutoEnhance(spec, W, H, createDefaultEditSettings(), "balanced", 1.5);
    expect(res.edits.whites).toBeGreaterThanOrEqual(-25);

    const { metrics: outMetrics } = renderAndMeasure(spec, res.edits);
    const newClip = outMetrics.clipHighRatio - srcMetrics.clipHighRatio;
    expect(newClip).toBeLessThanOrEqual(0.015);
  });

  it("computeAutoTone preserves all non-Basic edits and protects snow & dark-night histograms (P0-6)", () => {
    const snow = makeAlpineSnowScene();
    const snowHist = computeHistogramFromRgba(snow, 1);
    const customEdits = {
      ...createDefaultEditSettings(),
      processVersion: 2 as const,
      cropX: 0.1,
      cropY: 0.12,
      cropW: 0.78,
      cropH: 0.76,
      clarity: 15,
      dehaze: 8,
      curveHighlights: -12,
      lensDistortion: -18,
      masks: [
        {
          id: "m-1",
          name: "Sky",
          type: "linear" as const,
          enabled: true,
          inverted: false,
          opacity: 85,
          x: 0.5,
          y: 0.25,
          radiusX: 0.4,
          radiusY: 0.2,
          feather: 50,
          angle: 0,
          exposure: -0.4,
          contrast: 0,
          highlights: 0,
          shadows: 0,
          temperature: 0,
          tint: 0,
          saturation: 0,
          clarity: 0,
          sharpness: 0,
          dehaze: 0,
        },
      ],
    };

    const tonedSnow = computeAutoTone(snowHist, customEdits);
    expect(tonedSnow.cropX).toBeCloseTo(0.1, 4);
    expect(tonedSnow.cropW).toBeCloseTo(0.78, 4);
    expect(tonedSnow.clarity).toBe(15);
    expect(tonedSnow.dehaze).toBe(8);
    expect(tonedSnow.curveHighlights).toBe(-12);
    expect(tonedSnow.lensDistortion).toBe(-18);
    expect(tonedSnow.processVersion).toBe(2);
    expect(tonedSnow.masks).toHaveLength(1);
    expect(tonedSnow.masks[0].id).toBe("m-1");
    expect(tonedSnow.exposure).toBeGreaterThanOrEqual(-0.20);

    const nightCity = makeNightCityStreetlamps();
    const nightHist = computeHistogramFromRgba(nightCity, 1);
    const tonedNight = computeAutoTone(nightHist, customEdits);
    expect(tonedNight.exposure).toBeLessThanOrEqual(0.25);
    expect(tonedNight.shadows).toBeLessThanOrEqual(20);
    expect(tonedNight.blacks).toBeLessThanOrEqual(0);
    expect(tonedNight.masks).toHaveLength(1);
  });
});

// --- v0.32.0 Real-Photo Critic Calibration Suite ---

function makeDaytimeShadedCanopyTemple(): Uint8ClampedArray {
  return buildScene((x, y) => {
    const u = x / (W - 1), v = y / (H - 1);
    // 12% sunlit blue sky opening (b > 0.72, g > 0.55, r > 0.40, b >= r * 1.05, lum ~ 0.84)
    if (v < 0.12) return [0.66 + 0.08 * u, 0.84 + 0.06 * u, 0.96];
    // 10% sunlit midtone limestone temple facade (lum ~ 0.48..0.53)
    if (v < 0.22) return [0.54 + 0.06 * u, 0.48 + 0.05 * u, 0.38 + 0.04 * u];
    // 18% sunlit green grass (g > 0.25, g > r * 1.12, g > b * 1.15, lum ~ 0.29..0.33)
    if (v < 0.40) return [0.18 + 0.04 * u, 0.34 + 0.04 * u, 0.14 + 0.03 * u];
    // 60% dark shaded canopy branches/leaves (lum ~ 0.06..0.11 -> p50 < 0.22, p75 < 0.36)
    return [0.04 + 0.04 * u, 0.07 + 0.05 * u, 0.04 + 0.03 * u];
  }, 321);
}

function makeShadedCanopySunlitFoliageOnly(): Uint8ClampedArray {
  return buildScene((x, y) => {
    const u = x / (W - 1), v = y / (H - 1);
    // 10% bright neutral sunlit clearing (p95 >= 0.80, no blue sky)
    if (v < 0.10) return [0.85 + 0.05 * u, 0.85 + 0.05 * u, 0.82 + 0.05 * u];
    // 25% sunlit green foliage (g > 0.25, g > r * 1.12, g > b * 1.15, lum ~ 0.29..0.34)
    if (v < 0.35) return [0.18 + 0.04 * u, 0.34 + 0.05 * u, 0.14 + 0.03 * u];
    // 65% deep shaded tree canopy (p50 < 0.22, p75 < 0.36)
    return [0.04 + 0.04 * u, 0.07 + 0.04 * u, 0.04 + 0.03 * u];
  }, 322);
}

describe("v0.32.0 — Real-Photo Critic Calibration Suite", () => {
  it("classifies a Daytime Shaded-Canopy Backlit temple scene as backlit (not night), lifting shadows >= +18 and recovering highlights <= -30", () => {
    const canopy = makeDaytimeShadedCanopyTemple();
    const res = computeDeepAutoEnhance(canopy, W, H);
    expect(res.metrics.p50).toBeLessThan(0.22);
    expect(res.metrics.p75).toBeLessThan(0.36);
    expect(res.metrics.p95).toBeGreaterThanOrEqual(0.80);
    expect(res.scene).toBe("backlit");
    expect(res.edits.shadows).toBeGreaterThanOrEqual(18);
    expect(res.edits.highlights).toBeLessThanOrEqual(-30);

    const { metrics: outMetrics } = renderAndMeasure(canopy, res.edits);
    expect(outMetrics.clipHighRatio).toBeLessThanOrEqual(0.015);
  });

  it("classifies sunlit-foliage shaded canopy as backlit while keeping true warm-streetlight night cityscapes as night", () => {
    const foliageCanopy = makeShadedCanopySunlitFoliageOnly();
    const folRes = computeDeepAutoEnhance(foliageCanopy, W, H);
    expect(folRes.metrics.p50).toBeLessThan(0.22);
    expect(folRes.metrics.p75).toBeLessThan(0.36);
    expect(folRes.scene).toBe("backlit");
    expect(folRes.edits.shadows).toBeGreaterThanOrEqual(18);
    expect(folRes.edits.highlights).toBeLessThanOrEqual(-30);

    const nightCity = makeNightCityStreetlamps();
    const nightRes = computeDeepAutoEnhance(nightCity, W, H);
    expect(nightRes.scene).toBe("night");
    expect(nightRes.edits.shadows).toBeLessThanOrEqual(20);
  });
});
