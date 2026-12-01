import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_EDIT_SETTINGS,
  areEditsEqual,
  createDefaultEditSettings,
  formatEditValue,
  hasEdits,
  hasNoiseReductionEdits,
  normalizeEditSettings,
} from "../../types/darkknight";
import {
  HistogramData,
  applyClippingThresholdMaskToRgba,
  applyFullPipelineToRgba,
  applyNoiseReductionToRgba,
} from "../colorPipeline";
import { computeAutoEnhance } from "../autoTone";
import {
  COLOR_PASS_FRAGMENT_SHADER_SOURCE,
  buildColorPassFragmentShaderSource,
} from "../shaders/colorPass.frag";
import { SPATIAL_DISPLAY_PASS_FRAGMENT_SHADER_SOURCE } from "../shaders/spatialDisplayPass.frag";
import { rgbToYCbCr, yCbCrToRgb } from "../denoiseMath";
import {
  createBrowserBackend,
  getRegisteredSuperResRunner,
  registerSuperResRunner,
} from "../../services/backend";

function makeRgbHistogram(
  rDist: Array<[number, number]>,
  gDist: Array<[number, number]>,
  bDist: Array<[number, number]>,
  lumaDist?: Array<[number, number]>
): HistogramData {
  const r = new Uint32Array(256);
  const g = new Uint32Array(256);
  const b = new Uint32Array(256);
  const luma = new Uint32Array(256);
  let pixelCount = 0;
  let maxCount = 1;

  for (const [bin, count] of rDist) r[Math.max(0, Math.min(255, bin))] += count;
  for (const [bin, count] of gDist) g[Math.max(0, Math.min(255, bin))] += count;
  for (const [bin, count] of bDist) b[Math.max(0, Math.min(255, bin))] += count;

  const lSrc = lumaDist ?? gDist;
  for (const [bin, count] of lSrc) {
    const idx = Math.max(0, Math.min(255, bin));
    luma[idx] += count;
    pixelCount += count;
    if (luma[idx] > maxCount) maxCount = luma[idx];
  }

  return { r, g, b, luma, maxCount, pixelCount };
}

function makeRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function computeVariance(values: number[]): number {
  if (values.length === 0) return 0;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  return values.reduce((a, v) => a + (v - mean) * (v - mean), 0) / values.length;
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
      map.set(key, String(value));
    },
  };
}

describe("Sprint 10 — EditSettings Night Denoise Schema & Backward Compatibility", () => {
  it("upgrades legacy Sprint 1-9 EditSettings cleanly with nrDetail=50, nrSmoothness=50, nrNightMode=false", () => {
    const legacy = { exposure: 0.5, nrLuminance: 20, nrColor: 10 };
    const upgraded = normalizeEditSettings(legacy);

    expect(upgraded.nrDetail).toBe(50);
    expect(upgraded.nrSmoothness).toBe(50);
    expect(upgraded.nrNightMode).toBe(false);
    expect(DEFAULT_EDIT_SETTINGS.nrDetail).toBe(50);
    expect(DEFAULT_EDIT_SETTINGS.nrSmoothness).toBe(50);
    expect(DEFAULT_EDIT_SETTINGS.nrNightMode).toBe(false);
  });

  it("clamps nrDetail/nrSmoothness and tracks them in hasNoiseReductionEdits, hasEdits, and areEditsEqual", () => {
    const base = createDefaultEditSettings();
    expect(hasNoiseReductionEdits(base)).toBe(false);
    expect(hasEdits(base)).toBe(false);

    const nightOn = normalizeEditSettings({ ...base, nrNightMode: true });
    expect(hasNoiseReductionEdits(nightOn)).toBe(true);
    expect(hasEdits(nightOn)).toBe(true);
    expect(areEditsEqual(base, nightOn)).toBe(false);

    const detailChanged = normalizeEditSettings({ ...base, nrDetail: 75 });
    expect(hasNoiseReductionEdits(detailChanged)).toBe(true);
    expect(areEditsEqual(base, detailChanged)).toBe(false);

    const clamped = normalizeEditSettings({ nrDetail: 250, nrSmoothness: -20 });
    expect(clamped.nrDetail).toBe(100);
    expect(clamped.nrSmoothness).toBe(0);
    expect(formatEditValue("nrDetail", 60)).toBe("60");
    expect(formatEditValue("nrSmoothness", 75)).toBe("75");
  });
});

describe("Sprint 10 — 1-Click Auto Enhance (computeAutoEnhance)", () => {
  it("warms cool blue casts, cools warm orange casts, and adds Presence polish deterministically", () => {
    const coolHist = makeRgbHistogram(
      [[75, 1000]],
      [[105, 1000]],
      [[165, 1000]],
      [[105, 1000]]
    );
    const initial = {
      ...createDefaultEditSettings(),
      cameraProfile: "landscape" as const,
      cropW: 0.85,
    };

    const enhanced = computeAutoEnhance(coolHist, initial);
    expect(enhanced.temperature).toBeGreaterThan(15);
    expect(enhanced.temperature).toBeLessThanOrEqual(35);
    expect(enhanced.vibrance).toBe(18);
    expect(enhanced.clarity).toBe(12);
    expect(enhanced.dehaze).toBe(6);
    // Preserves non-Basic fields
    expect(enhanced.cameraProfile).toBe("landscape");
    expect(enhanced.cropW).toBeCloseTo(0.85, 4);

    // Strictly idempotent when clicked a second time
    const second = computeAutoEnhance(coolHist, enhanced);
    expect(second).toEqual(enhanced);

    const warmHist = makeRgbHistogram(
      [[180, 1000]],
      [[125, 1000]],
      [[70, 1000]],
      [[125, 1000]]
    );
    const cooled = computeAutoEnhance(warmHist, createDefaultEditSettings());
    expect(cooled.temperature).toBeLessThan(-15);
    expect(cooled.temperature).toBeGreaterThanOrEqual(-35);
  });

  it("ignores clipped highlight/shadow bins outside 12..244 and neutralizes green/magenta tint", () => {
    const greenCastHist = makeRgbHistogram(
      [
        [2, 5000],
        [95, 1000],
        [254, 5000],
      ],
      [[145, 1000]],
      [[95, 1000]],
      [[115, 1000]]
    );

    const res = computeAutoEnhance(greenCastHist, createDefaultEditSettings());
    expect(res.temperature).toBe(0);
    expect(res.tint).toBeGreaterThan(10);
    expect(res.tint).toBeLessThanOrEqual(25);
  });

  it("supports optional sourceRgbStats override", () => {
    const neutralHist = makeRgbHistogram([[128, 1000]], [[128, 1000]], [[128, 1000]]);
    const res = computeAutoEnhance(neutralHist, createDefaultEditSettings(), {
      meanR: 0.3,
      meanG: 0.45,
      meanB: 0.7,
    });
    expect(res.temperature).toBeGreaterThan(20);
    expect(res.vibrance).toBe(18);
    expect(res.clarity).toBe(12);
    expect(res.dehaze).toBe(6);
  });
});

describe("Sprint 10 — Alt-Drag Threshold Clipping Mask (Highlights & Shadows)", () => {
  it("renders pure black safe pixels and channel-coded blown pixels in highlights mode without polluting unclippedDst", () => {
    // 4x1 test strip: [safe midtone, blown Red, blown R+G (Yellow), blown White]
    const src = new Uint8ClampedArray([
      120, 120, 120, 255,
      255, 100, 80, 255,
      254, 255, 40, 255,
      255, 255, 255, 255,
    ]);
    const dst = new Uint8ClampedArray(src.length);
    const unclipped = new Uint8ClampedArray(src.length);

    applyFullPipelineToRgba(src, 4, 1, dst, 4, 1, createDefaultEditSettings(), {
      clippingThresholdMode: "highlights",
      unclippedDst: unclipped,
    });

    // Safe pixel -> pure black #000000
    expect([dst[0], dst[1], dst[2]]).toEqual([0, 0, 0]);
    // Blown R -> pure red #ff0000
    expect([dst[4], dst[5], dst[6]]).toEqual([255, 0, 0]);
    // Blown R+G -> yellow #ffff00
    expect([dst[8], dst[9], dst[10]]).toEqual([255, 255, 0]);
    // Blown RGB -> pure white #ffffff
    expect([dst[12], dst[13], dst[14]]).toEqual([255, 255, 255]);

    // Histogram unclipped buffer remains strictly untouched!
    expect([unclipped[0], unclipped[1], unclipped[2]]).toEqual([120, 120, 120]);
    expect([unclipped[4], unclipped[5], unclipped[6]]).toEqual([255, 100, 80]);
  });

  it("renders pure white safe pixels and dark/channel-coded crushed pixels in shadows mode", () => {
    // 3x1 test strip: [safe midtone, crushed R only, crushed all RGB]
    const src = new Uint8ClampedArray([
      128, 128, 128, 255,
      0, 100, 120, 255,
      1, 0, 0, 255,
    ]);
    const dst = new Uint8ClampedArray(src.length);
    const unclipped = new Uint8ClampedArray(src.length);

    // Also exercise multi-pass spatial branch (clarity != 0)
    const edits = normalizeEditSettings({ clarity: 10 });
    applyFullPipelineToRgba(src, 3, 1, dst, 3, 1, edits, {
      clippingThresholdMode: "shadows",
      unclippedDst: unclipped,
    });

    // Safe pixel -> pure white #ffffff
    expect([dst[0], dst[1], dst[2]]).toEqual([255, 255, 255]);
    // Crushed all channels -> pure black #000000
    expect([dst[8], dst[9], dst[10]]).toEqual([0, 0, 0]);
    // Histogram buffer retains actual unmasked pixel values
    expect(unclipped[0]).toBeGreaterThan(100);
    expect(unclipped[0]).toBeLessThan(160);

    // Direct helper check for single crushed Red channel -> Cyan (0, 255, 255)
    const single = new Uint8ClampedArray([0, 100, 120, 255]);
    applyClippingThresholdMaskToRgba(single, 1, 1, 0, "shadows");
    expect([single[0], single[1], single[2]]).toEqual([0, 255, 255]);
  });

  it("exposes u_clippingThresholdMode and threshold math in spatialDisplayPass.frag.ts", () => {
    expect(SPATIAL_DISPLAY_PASS_FRAGMENT_SHADER_SOURCE).toContain(
      "uniform int u_clippingThresholdMode;"
    );
    expect(SPATIAL_DISPLAY_PASS_FRAGMENT_SHADER_SOURCE).toContain(
      "step(254.0 / 255.0"
    );
    expect(SPATIAL_DISPLAY_PASS_FRAGMENT_SHADER_SOURCE).toContain(
      "step(1.5 / 255.0"
    );
  });
});

describe("Sprint 10 — ARCH-019 #ifdef ENABLE_SPOTS Shader Specialization", () => {
  it("builds lean base shader without ENABLE_SPOTS and specialized spot variant with #define ENABLE_SPOTS 1", () => {
    const baseSrc = buildColorPassFragmentShaderSource(false);
    const spotSrc = buildColorPassFragmentShaderSource(true);

    expect(baseSrc).toBe(COLOR_PASS_FRAGMENT_SHADER_SOURCE);
    expect(baseSrc.startsWith("#version 300 es")).toBe(true);
    expect(baseSrc).toContain("#ifdef ENABLE_SPOTS");
    expect(baseSrc).not.toContain("#define ENABLE_SPOTS 1");

    // GLSL ES 3.00 requires #version 300 es to remain strictly on line 1
    expect(spotSrc.startsWith("#version 300 es\n#define ENABLE_SPOTS 1\n")).toBe(
      true
    );
    expect(spotSrc).toContain("u_spotTargetSource[MAX_SPOTS]");
  });
});

describe("Sprint 10 — Multi-Scale Night Denoise (nrNightMode, nrDetail, nrSmoothness)", () => {
  it("cuts high-ISO night blotchy chroma & sky luminance variance while preserving a bright star", () => {
    const w = 48;
    const h = 48;
    const src = new Uint8ClampedArray(w * h * 4);
    const rng = makeRng(202610);

    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = (y * w + x) << 2;
        const yBase = 0.14 + (rng() - 0.5) * 0.10;
        const cbNoise = (rng() - 0.5) * 0.24;
        const crNoise = (rng() - 0.5) * 0.24;
        const [r, g, b] = yCbCrToRgb(yBase, cbNoise, crNoise);
        src[idx] = Math.round(r * 255);
        src[idx + 1] = Math.round(g * 255);
        src[idx + 2] = Math.round(b * 255);
        src[idx + 3] = 255;
      }
    }

    // Plant a bright sharp star in the center of the night sky
    const starX = 24;
    const starY = 24;
    const starIdx = (starY * w + starX) << 2;
    src[starIdx] = 250;
    src[starIdx + 1] = 248;
    src[starIdx + 2] = 240;

    const outNight = applyNoiseReductionToRgba(src, w, h, 65, 80, 60, 75, true);

    const srcLum: number[] = [];
    const outLum: number[] = [];
    const srcCb: number[] = [];
    const outCb: number[] = [];
    const srcCr: number[] = [];
    const outCr: number[] = [];

    for (let y = 5; y < h - 5; y++) {
      for (let x = 5; x < w - 5; x++) {
        if (Math.abs(x - starX) <= 3 && Math.abs(y - starY) <= 3) continue;
        const idx = (y * w + x) << 2;
        const [yS, cbS, crS] = rgbToYCbCr(
          src[idx] / 255,
          src[idx + 1] / 255,
          src[idx + 2] / 255
        );
        const [yO, cbO, crO] = rgbToYCbCr(
          outNight[idx] / 255,
          outNight[idx + 1] / 255,
          outNight[idx + 2] / 255
        );
        srcLum.push(yS);
        outLum.push(yO);
        srcCb.push(cbS);
        outCb.push(cbO);
        srcCr.push(crS);
        outCr.push(crO);
      }
    }

    // Significant chroma & sky luminance variance reduction
    expect(computeVariance(outCb)).toBeLessThan(computeVariance(srcCb) * 0.45);
    expect(computeVariance(outCr)).toBeLessThan(computeVariance(srcCr) * 0.45);
    expect(computeVariance(outLum)).toBeLessThan(computeVariance(srcLum) * 0.55);

    // Bright pinpoint star remains crisp and bright (not smeared into sky)
    expect(outNight[starIdx]).toBeGreaterThan(220);
    expect(outNight[starIdx + 1]).toBeGreaterThan(220);
    expect(outNight[starIdx + 2]).toBeGreaterThan(215);

    // Shader exposes Night Denoise uniforms
    expect(SPATIAL_DISPLAY_PASS_FRAGMENT_SHADER_SOURCE).toContain(
      "uniform float u_nrDetail;"
    );
    expect(SPATIAL_DISPLAY_PASS_FRAGMENT_SHADER_SOURCE).toContain(
      "uniform float u_nrSmoothness;"
    );
    expect(SPATIAL_DISPLAY_PASS_FRAGMENT_SHADER_SOURCE).toContain(
      "uniform int u_nrNightMode;"
    );
  });
});

describe("Sprint 10 — Super Resolution Backend (2x / 4x Non-Destructive Catalog)", () => {
  afterEach(() => {
    registerSuperResRunner(null);
  });

  it("creates non-destructive 2x and 4x enhanced catalog photos preserving Canon EOS R50 EXIF and persistence", async () => {
    const storage = createMemoryStorage();
    const backend = createBrowserBackend({ storage, autoSeed: true });
    const initial = await backend.listPhotos();
    const r50 = initial.find((p) => p.fileName === "DK_005_Atrium_R50.CR3");
    expect(r50).toBeDefined();

    // Apply edits & metadata to source first
    await backend.updatePhotoMetadata(r50!.id, { rating: 5, flag: "pick" });
    await backend.addKeywords(r50!.id, ["night", "architecture"]);
    await backend.updatePhotoEdits(
      r50!.id,
      normalizeEditSettings({ nrNightMode: true, nrLuminance: 65, nrColor: 80 })
    );

    const res2x = await backend.enhancePhotoSuperRes(r50!.id, {
      scale: 2,
      denoiseStrength: 25,
      sharpenStrength: 55,
    });

    expect(res2x.sourcePhotoId).toBe(r50!.id);
    expect(res2x.scale).toBe(2);
    expect(res2x.engineUsed).toBe("edge-ibp");
    expect(res2x.photo.id).not.toBe(r50!.id);
    expect(res2x.photo.fileName).toBe("DK_005_Atrium_R50_Enhanced-SR2x.png");
    expect(res2x.photo.format).toBe("png");
    expect(res2x.photo.isVirtualCopy).toBe(false);
    expect(res2x.photo.width).toBe(r50!.width * 2);
    expect(res2x.photo.height).toBe(r50!.height * 2);
    expect(res2x.photo.exif.cameraModel).toBe("Canon EOS R50");
    expect(res2x.photo.rating).toBe(5);
    expect(res2x.photo.flag).toBe("pick");
    expect(res2x.photo.keywords).toEqual(["night", "architecture"]);
    expect(res2x.photo.edits.nrNightMode).toBe(true);

    const res4x = await backend.enhancePhotoSuperRes(r50!.id, {
      scale: 4,
      denoiseStrength: 10,
      sharpenStrength: 40,
    });
    expect(res4x.scale).toBe(4);
    expect(res4x.photo.fileName).toBe("DK_005_Atrium_R50_Enhanced-SR4x.png");
    expect(res4x.photo.width).toBe(r50!.width * 4);
    expect(res4x.photo.height).toBe(r50!.height * 4);

    // Original photo dimensions & filename remain untouched
    const afterList = await backend.listPhotos();
    expect(afterList.length).toBe(initial.length + 2);
    const originalAfter = afterList.find((p) => p.id === r50!.id)!;
    expect(originalAfter.width).toBe(r50!.width);
    expect(originalAfter.height).toBe(r50!.height);
    expect(originalAfter.fileName).toBe("DK_005_Atrium_R50.CR3");

    // Persists cleanly across reload (new backend instance backed by same storage)
    const reloaded = createBrowserBackend({ storage, autoSeed: false });
    const reloadedList = await reloaded.listPhotos();
    expect(reloadedList.some((p) => p.id === res2x.photo.id)).toBe(true);
    expect(reloadedList.some((p) => p.id === res4x.photo.id)).toBe(true);
  });

  it("supports registering and unregistering a custom SuperRes runner hook", () => {
    expect(getRegisteredSuperResRunner()).toBeNull();
    const runner = (
      srcRgba: Uint8ClampedArray,
      w: number,
      h: number
    ) => ({
      rgba: srcRgba,
      width: w * 2,
      height: h * 2,
      engineUsed: "edge-ibp" as const,
    });
    registerSuperResRunner(runner);
    expect(getRegisteredSuperResRunner()).toBe(runner);
    registerSuperResRunner(null);
    expect(getRegisteredSuperResRunner()).toBeNull();
  });
});
