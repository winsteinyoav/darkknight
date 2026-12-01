import { describe, expect, it } from "vitest";
import { createDefaultEditSettings } from "../../src/types/darkknight";
import {
  applyFullPipelineToRgba,
  computeHistogramFromRgba,
} from "../../src/engine/colorPipeline";
import { computeAutoEnhance } from "../../src/engine/autoTone";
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
