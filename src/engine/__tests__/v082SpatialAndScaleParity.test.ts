import { describe, expect, it, vi } from "vitest";
import swText from "../../../public/sw.js?raw";
import detailLoupeSource from "../../components/DetailLoupePreview.tsx?raw";
import {
  DEFAULT_EDIT_SETTINGS,
  createDefaultEditSettings,
  normalizeEditSettings,
} from "../../types/darkknight";
import { applyFullPipelineToRgba } from "../colorPipeline";
import { getDcpDehazeRadiusV2 } from "../pipeline/dehazeDcp";
import { getHalationRadiusV2 } from "../pipeline/halation";
import {
  computeStarEdgeProtection,
  getClarityRadiusV2,
  getGrainGridFreq,
  getSharpnessRadiusV2,
  getTextureRadiiV2,
  sampleUvBilinearGrain,
} from "../pipeline/spatialFilters";
import { renderDetailLoupeCrop } from "../nightDenoise";
import {
  SPATIAL_DISPLAY_PASS_FRAGMENT_SHADER_SOURCE,
  buildSpatialDisplayPassFragmentShaderSource,
} from "../shaders/spatialDisplayPass.frag";
import { SPATIAL_PASS_HELPER_FUNCTIONS_GLSL } from "../shaders/spatialPassHelpers.glsl";
import {
  DevelopRenderer,
  computeTileHaloPx,
  needsDehazePingPong,
  needsDenoiseSharpPingPong,
} from "../webglRenderer";

function makePrng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function makeGaussian(rng: () => number): number {
  const u1 = Math.max(1e-7, rng());
  const u2 = rng();
  return Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * u2);
}

/**
 * Builds the canonical Critic #2 / #4 roofline + flat noisy sky scene:
 * - Left half (`x < w/2`): clean dark building `[28, 30, 36]` (bottom `y >= h/2`)
 *   against clean blue sky `[90, 155, 230]` (top `y < h/2`) for exact roofline halo measurement.
 * - Right half (`x >= w/2`): flat noisy blue sky `[90, 155, 230]` with Gaussian noise `sigma = 4.6 LSB`
 *   for exact flat-sky noise amplification measurement.
 */
function buildRooflineAndNoisySkyScene(w: number, h: number): Uint8ClampedArray {
  const rgba = new Uint8ClampedArray(w * h * 4);
  const rng = makePrng(20260820);
  const halfW = w >> 1;
  const halfH = h >> 1;

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) << 2;
      if (x < halfW) {
        if (y < halfH) {
          rgba[i] = 90;
          rgba[i + 1] = 155;
          rgba[i + 2] = 230;
        } else {
          rgba[i] = 28;
          rgba[i + 1] = 30;
          rgba[i + 2] = 36;
        }
      } else {
        const n = Math.round(makeGaussian(rng) * 4.6);
        rgba[i] = Math.max(0, Math.min(255, 90 + n));
        rgba[i + 1] = Math.max(0, Math.min(255, 155 + n));
        rgba[i + 2] = Math.max(0, Math.min(255, 230 + n));
      }
      rgba[i + 3] = 255;
    }
  }
  return rgba;
}

function luma8(rgba: Uint8ClampedArray, idx: number): number {
  return 0.2126 * rgba[idx] + 0.7152 * rgba[idx + 1] + 0.0722 * rgba[idx + 2];
}

function measureFlatSkyNoiseStd(rgba: Uint8ClampedArray, w: number, h: number): number {
  const x0 = (w >> 1) + 12;
  const x1 = w - 12;
  const y0 = 12;
  const y1 = h - 12;
  let sum = 0;
  let sq = 0;
  let count = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const l = luma8(rgba, (y * w + x) << 2);
      sum += l;
      sq += l * l;
      count++;
    }
  }
  const mean = sum / count;
  return Math.sqrt(Math.max(0, sq / count - mean * mean));
}

function measureRooflineHalo(
  rgba: Uint8ClampedArray,
  w: number,
  h: number,
  bandPx = 10
): {
  skyFarLuma: number;
  roofFarLuma: number;
  maxSkyHalo: number;
  maxRoofHalo: number;
  minRoofR: number;
} {
  const sampleX = w >> 2;
  const halfH = h >> 1;
  const skyFarLuma = luma8(rgba, (8 * w + sampleX) << 2);
  const roofFarLuma = luma8(rgba, ((h - 9) * w + sampleX) << 2);

  let maxSkyHalo = 0;
  let maxRoofHalo = 0;
  let minRoofR = 255;

  for (let d = 1; d <= bandPx; d++) {
    const skyY = halfH - d;
    if (skyY >= 0) {
      const l = luma8(rgba, (skyY * w + sampleX) << 2);
      maxSkyHalo = Math.max(maxSkyHalo, Math.abs(l - skyFarLuma));
    }
    const roofY = halfH + d - 1;
    if (roofY < h) {
      const idx = (roofY * w + sampleX) << 2;
      const l = luma8(rgba, idx);
      maxRoofHalo = Math.max(maxRoofHalo, Math.abs(l - roofFarLuma));
      minRoofR = Math.min(minRoofR, rgba[idx]);
    }
  }
  return { skyFarLuma, roofFarLuma, maxSkyHalo, maxRoofHalo, minRoofR };
}

function computeSsimAndCorr(a: Float32Array, b: Float32Array): {
  ssim: number;
  corr: number;
  stdA: number;
  stdB: number;
} {
  const n = a.length;
  let sumA = 0;
  let sumB = 0;
  for (let i = 0; i < n; i++) {
    sumA += a[i];
    sumB += b[i];
  }
  const meanA = sumA / n;
  const meanB = sumB / n;
  let varA = 0;
  let varB = 0;
  let cov = 0;
  for (let i = 0; i < n; i++) {
    const da = a[i] - meanA;
    const db = b[i] - meanB;
    varA += da * da;
    varB += db * db;
    cov += da * db;
  }
  varA /= n;
  varB /= n;
  cov /= n;
  const stdA = Math.sqrt(Math.max(0, varA));
  const stdB = Math.sqrt(Math.max(0, varB));
  const corr = stdA > 1e-9 && stdB > 1e-9 ? cov / (stdA * stdB) : 1.0;
  const c1 = 0.0001;
  const c2 = 0.0009;
  const ssim =
    ((2 * meanA * meanB + c1) * (2 * cov + c2)) /
    ((meanA * meanA + meanB * meanB + c1) * (varA + varB + c2));
  return { ssim, corr, stdA, stdB };
}

function makeMockWebgl2ForPingPong() {
  let idCounter = 1;
  const boundFbos: Array<unknown> = [];
  const boundPass1Textures: Array<{ program: unknown; tex: unknown }> = [];
  const dcpUniformValues: Array<{ program: unknown; val: number }> = [];
  const skipDenoiseUniformValues: Array<{ program: unknown; val: number }> = [];
  const sharpnessUniformValues: Array<{ program: unknown; val: number }> = [];
  let activeProgram: unknown = null;
  let activeTexUnit = 0x84c0;
  let tex0Bound: unknown = null;

  const gl = {
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    TEXTURE_2D: 0x0de1,
    TEXTURE0: 0x84c0,
    TEXTURE1: 0x84c1,
    TEXTURE2: 0x84c2,
    TEXTURE3: 0x84c3,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
    TEXTURE_MIN_FILTER: 0x2801,
    TEXTURE_MAG_FILTER: 0x2800,
    CLAMP_TO_EDGE: 0x812f,
    LINEAR: 0x2601,
    RGBA: 0x1908,
    RGBA8: 0x8058,
    UNSIGNED_BYTE: 0x1401,
    UNPACK_ALIGNMENT: 0x0cf5,
    FRAMEBUFFER: 0x8d40,
    COLOR_ATTACHMENT0: 0x8ce0,
    FRAMEBUFFER_COMPLETE: 0x8cd5,
    TRIANGLE_STRIP: 0x0005,
    isContextLost: () => false,
    createShader: () => ({ id: idCounter++ }),
    shaderSource: vi.fn(),
    compileShader: vi.fn(),
    getShaderParameter: () => true,
    getShaderInfoLog: () => "",
    deleteShader: vi.fn(),
    createProgram: () => ({ id: idCounter++ }),
    attachShader: vi.fn(),
    linkProgram: vi.fn(),
    getProgramParameter: () => true,
    getProgramInfoLog: () => "",
    deleteProgram: vi.fn(),
    createVertexArray: () => ({ id: idCounter++ }),
    bindVertexArray: vi.fn(),
    deleteVertexArray: vi.fn(),
    createTexture: () => ({ id: idCounter++ }),
    bindTexture: (_target: number, tex: unknown) => {
      if (activeTexUnit === 0x84c0) tex0Bound = tex;
    },
    texParameteri: vi.fn(),
    texImage2D: vi.fn(),
    deleteTexture: vi.fn(),
    createFramebuffer: () => ({ id: idCounter++ }),
    bindFramebuffer: (_target: number, fbo: unknown) => {
      boundFbos.push(fbo);
    },
    framebufferTexture2D: vi.fn(),
    checkFramebufferStatus: () => 0x8cd5,
    deleteFramebuffer: vi.fn(),
    getUniformLocation: (_p: unknown, name: string) => ({ name }),
    useProgram: (p: unknown) => {
      activeProgram = p;
    },
    activeTexture: (unit: number) => {
      activeTexUnit = unit;
    },
    pixelStorei: vi.fn(),
    viewport: vi.fn(),
    uniform1i: (loc: { name?: string } | null, val: number) => {
      if (loc?.name === "u_skipDenoise") {
        skipDenoiseUniformValues.push({ program: activeProgram, val });
      }
    },
    uniform1f: (loc: { name?: string } | null, val: number) => {
      if (loc?.name === "u_dcpDehaze") {
        dcpUniformValues.push({ program: activeProgram, val });
      } else if (loc?.name === "u_sharpness") {
        sharpnessUniformValues.push({ program: activeProgram, val });
      }
    },
    uniform1fv: vi.fn(),
    uniform2f: vi.fn(),
    uniform3f: vi.fn(),
    uniform3fv: vi.fn(),
    uniform4f: vi.fn(),
    uniform4fv: vi.fn(),
    uniformMatrix3fv: vi.fn(),
    drawArrays: vi.fn(() => {
      boundPass1Textures.push({ program: activeProgram, tex: tex0Bound });
    }),
    readPixels: vi.fn(),
    getExtension: () => null,
  };

  return {
    gl,
    boundFbos,
    boundPass1Textures,
    dcpUniformValues,
    skipDenoiseUniformValues,
    sharpnessUniformValues,
  };
}

describe("Sprint 2 (v0.82.0) — Spatial Multi-Scale Filters, Scale Invariance, Edge-Masked Sharpening, UV Grain & Night Denoise", () => {
  it("1. Eliminates roofline halos, detached Texture ghost rings, and flat-sky noise explosions across Clarity, Texture, Dehaze, Sharpen & Combined", () => {
    const w = 160;
    const h = 120;
    const src = buildRooflineAndNoisySkyScene(w, h);
    const baseSkyNoise = measureFlatSkyNoiseStd(src, w, h);
    expect(baseSkyNoise).toBeGreaterThan(3.5);
    expect(baseSkyNoise).toBeLessThan(6.0);

    const run = (patch: Partial<ReturnType<typeof createDefaultEditSettings>>) => {
      const dst = new Uint8ClampedArray(src.length);
      applyFullPipelineToRgba(
        src,
        w,
        h,
        dst,
        w,
        h,
        normalizeEditSettings({ ...createDefaultEditSettings(), processVersion: 2, ...patch }),
        { applyCrop: false }
      );
      return dst;
    };

    // 1a. Bilateral Clarity +70: sky halo <= 4 LSB, building halo <= 4 LSB, flat sky noise < 1.25x
    const clarityDst = run({ clarity: 70 });
    const clarityHalo = measureRooflineHalo(clarityDst, w, h, 8);
    const clarityNoiseRatio = measureFlatSkyNoiseStd(clarityDst, w, h) / baseSkyNoise;
    expect(clarityHalo.maxSkyHalo).toBeLessThanOrEqual(4.0);
    expect(clarityHalo.maxRoofHalo).toBeLessThanOrEqual(4.0);
    expect(clarityNoiseRatio).toBeLessThan(1.25);

    // 1b. Bilateral Texture +70: ZERO detached ghost ring (<= 2 LSB on sky side), flat sky noise < 1.35x
    const textureDst = run({ texture: 70 });
    const textureHalo = measureRooflineHalo(textureDst, w, h, 8);
    const textureNoiseRatio = measureFlatSkyNoiseStd(textureDst, w, h) / baseSkyNoise;
    expect(textureHalo.maxSkyHalo).toBeLessThanOrEqual(2.0);
    expect(textureHalo.maxRoofHalo).toBeLessThanOrEqual(2.0);
    expect(textureNoiseRatio).toBeLessThan(1.35);

    // 1c. Edge-Aware Guided DCP Dehaze +65: ZERO 5px +22 LSB hard box halo (<= 3 LSB!)
    const dehazeDst = run({ dehaze: 65 });
    const dehazeHalo = measureRooflineHalo(dehazeDst, w, h, 10);
    expect(dehazeHalo.maxSkyHalo).toBeLessThanOrEqual(3.0);
    expect(dehazeHalo.maxRoofHalo).toBeLessThanOrEqual(3.0);

    // 1d. Edge-Masked, Halo-Clamped Rec.709 Sharpen +80:
    //     flat sky noise ratio <= 1.25x (vs 2.02x), dark roofline never crushed to black (minRoofR >= 16!)
    const sharpDst = run({ sharpness: 80 });
    const sharpHalo = measureRooflineHalo(sharpDst, w, h, 6);
    const sharpNoiseRatio = measureFlatSkyNoiseStd(sharpDst, w, h) / baseSkyNoise;
    expect(sharpNoiseRatio).toBeLessThanOrEqual(1.25);
    expect(sharpHalo.minRoofR).toBeGreaterThanOrEqual(16);
    expect(sharpHalo.maxRoofHalo).toBeLessThanOrEqual(14.0);
    expect(sharpHalo.maxSkyHalo).toBeLessThanOrEqual(20.0);

    // 1e. Combined Clarity +70 + Texture +70 + Sharpen +80: flat-sky noise ratio < 1.35x!
    const detailCombinedDst = run({ clarity: 70, texture: 70, sharpness: 80 });
    const detailCombinedNoiseRatio = measureFlatSkyNoiseStd(detailCombinedDst, w, h) / baseSkyNoise;
    expect(detailCombinedNoiseRatio).toBeLessThan(1.35);

    // 1f. Combined ALL 4 (Dehaze +65 + Clarity +70 + Texture +70 + Sharpen +80):
    //     zero detached ghost ring, bounded roofline transition, and noise growth above Dehaze's 1/t stretch < 1.30x
    const dehazeSkyNoise = measureFlatSkyNoiseStd(dehazeDst, w, h);
    const combinedDst = run({ dehaze: 65, clarity: 70, texture: 70, sharpness: 80 });
    const combinedHalo = measureRooflineHalo(combinedDst, w, h, 10);
    const combinedSkyNoise = measureFlatSkyNoiseStd(combinedDst, w, h);
    expect(combinedHalo.maxSkyHalo).toBeLessThanOrEqual(22.0);
    expect(combinedHalo.maxRoofHalo).toBeLessThanOrEqual(16.0);
    expect(combinedSkyNoise / dehazeSkyNoise).toBeLessThan(1.30);
    expect(combinedSkyNoise / baseSkyNoise).toBeLessThan(1.60);
  });

  it("2. Enforces exact 4.000x scale-invariant continuous float radii from 1200px to 4800px (and smooth 9000px caps)", () => {
    // Clarity: 2.64px @ 1200px vs 10.56px @ 4800px (exact 4.000x!)
    const c1200 = getClarityRadiusV2(1200, 800);
    const c4800 = getClarityRadiusV2(4800, 3200);
    expect(c1200).toBeCloseTo(2.64, 5);
    expect(c4800).toBeCloseTo(10.56, 5);
    expect(c4800 / c1200).toBeCloseTo(4.0, 5);
    expect(getClarityRadiusV2(20000, 15000)).toBe(28.0);

    // Texture: r1 = 0.96 -> 3.84 (exact 4.000x!), r2 = 2.6 * r1
    const [t1_1200, t2_1200] = getTextureRadiiV2(1200, 800);
    const [t1_4800, t2_4800] = getTextureRadiiV2(4800, 3200);
    expect(t1_1200).toBeCloseTo(0.96, 5);
    expect(t1_4800).toBeCloseTo(3.84, 5);
    expect(t2_4800 / t2_1200).toBeCloseTo(4.0, 5);
    expect(t2_4800 / t1_4800).toBeCloseTo(2.6, 5);

    // DCP Dehaze: 4.2px @ 1200px vs 16.8px @ 4800px (exact 4.000x, no 10px clamp!)
    const d1200 = getDcpDehazeRadiusV2(1200, 800);
    const d4800 = getDcpDehazeRadiusV2(4800, 3200);
    expect(d1200).toBeCloseTo(4.2, 5);
    expect(d4800).toBeCloseTo(16.8, 5);
    expect(d4800 / d1200).toBeCloseTo(4.0, 5);
    expect(getDcpDehazeRadiusV2(9000, 6000)).toBeCloseTo(31.5, 5);
    expect(getDcpDehazeRadiusV2(12000, 8000)).toBe(32.0);

    // Halation: continuous float, exact 4.000x match, no 8px clamp!
    const h1200 = getHalationRadiusV2(1200, 800, 75);
    const h4800 = getHalationRadiusV2(4800, 3200, 75);
    expect(h4800 / h1200).toBeCloseTo(4.0, 5);
    expect(h4800).toBeGreaterThan(12.0);
    expect(getHalationRadiusV2(16000, 12000, 100)).toBe(32.0);

    // Sharpness: 1.02px @ 1200px vs 4.08px @ 4800px (exact 4.000x, no integer rounding jump!)
    const s1200 = getSharpnessRadiusV2(1200, 800);
    const s4800 = getSharpnessRadiusV2(4800, 3200);
    expect(s1200).toBeCloseTo(1.02, 5);
    expect(s4800).toBeCloseTo(4.08, 5);
    expect(s4800 / s1200).toBeCloseTo(4.0, 5);
  });

  it("3. Renders silky isotropic 25-tap Halation around a specular highlight with zero discrete polka-dot spikes", () => {
    const w = 96;
    const h = 96;
    const src = new Uint8ClampedArray(w * h * 4);
    // Paint a 5.5px-radius specular highlight centered at (48, 48)
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) << 2;
        const isLight = Math.hypot(x - 48, y - 48) <= 5.5;
        src[i] = isLight ? 255 : 16;
        src[i + 1] = isLight ? 255 : 18;
        src[i + 2] = isLight ? 255 : 22;
        src[i + 3] = 255;
      }
    }
    const dst = new Uint8ClampedArray(src.length);
    applyFullPipelineToRgba(
      src,
      w,
      h,
      dst,
      w,
      h,
      normalizeEditSettings({
        ...createDefaultEditSettings(),
        processVersion: 2,
        halationAmount: 95,
        halationThreshold: 78,
        halationSpread: 80,
      }),
      { applyCrop: false }
    );

    // Sample all pixels in the constant-radius annulus [5.6, 6.2] outside the specular rim: smooth isotropic warm red-orange halo
    const ringReds: number[] = [];
    for (let y = 38; y <= 58; y++) {
      for (let x = 38; x <= 58; x++) {
        const d = Math.hypot(x - 48, y - 48);
        if (d >= 5.6 && d <= 6.2) {
          const i = (y * w + x) << 2;
          ringReds.push(dst[i]);
          // Warm red-orange photographic halation bloom (dR > dG >= dB)
          expect(dst[i] - src[i]).toBeGreaterThan(dst[i + 1] - src[i + 1]);
        }
      }
    }
    const meanR = ringReds.reduce((acc, v) => acc + v, 0) / ringReds.length;
    const minR = Math.min(...ringReds);
    const maxR = Math.max(...ringReds);
    expect(ringReds.length).toBeGreaterThanOrEqual(20);
    expect(meanR).toBeGreaterThan(36);
    // Smooth isotropic glow: every angle in the rim annulus receives warm bloom with zero polka-dot dropouts
    expect(minR).toBeGreaterThan(24);
    expect(maxR - minR).toBeLessThan(meanR * 0.7);
  });

  it("4. Achieves UV-normalized Film Grain correlation > 0.90, SSIM > 0.90, and RMS strength ratio ~1.00x between 1200x800 and 4800x3200 (4x4 downsampled)", () => {
    for (const grainSize of [0, 25, 60]) {
      expect(getGrainGridFreq(grainSize)).toBeCloseTo(900 / (1 + grainSize / 25), 5);
      const cropW = 96;
      const cropH = 64;
      const preview = new Float32Array(cropW * cropH);
      const fullDown = new Float32Array(cropW * cropH);

      for (let y = 0; y < cropH; y++) {
        for (let x = 0; x < cropW; x++) {
          const idx = y * cropW + x;
          // 1200x800 preview sample at fragment center (x+0.5, y+0.5)
          const px = 200 + x;
          const py = 150 + y;
          const nPrev = sampleUvBilinearGrain((px + 0.5) / 1200, (py + 0.5) / 800, 1200, 800, grainSize);
          preview[idx] = 0.5 + nPrev * 0.14 * 0.5;

          // 4800x3200 full-res 4x4 block average mapped onto exact same normalized UV footprint
          let blockSum = 0;
          for (let dy = 0; dy < 4; dy++) {
            for (let dx = 0; dx < 4; dx++) {
              const fx = px * 4 + dx;
              const fy = py * 4 + dy;
              const nFull = sampleUvBilinearGrain(
                (fx + 0.5) / 4800,
                (fy + 0.5) / 3200,
                4800,
                3200,
                grainSize
              );
              blockSum += 0.5 + nFull * 0.14 * 0.5;
            }
          }
          fullDown[idx] = blockSum / 16.0;
        }
      }

      const { ssim, corr, stdA, stdB } = computeSsimAndCorr(preview, fullDown);
      const strengthRatio = stdB / Math.max(stdA, 1e-6);
      expect(corr, `grainSize=${grainSize} corr`).toBeGreaterThan(0.90);
      expect(ssim, `grainSize=${grainSize} ssim`).toBeGreaterThan(0.90);
      expect(strengthRatio, `grainSize=${grainSize} strengthRatio`).toBeGreaterThan(0.85);
      expect(strengthRatio, `grainSize=${grainSize} strengthRatio`).toBeLessThan(1.12);
    }
  });

  it("5. Guarantees computeTileHaloPx >= actual active spatial filter reach across all spatial edits and stays <= 128px", () => {
    const resolutions: Array<[number, number]> = [
      [1200, 800],
      [4800, 3200],
      [9000, 6000],
    ];
    for (const [w, h] of resolutions) {
      expect(computeTileHaloPx({ ...DEFAULT_EDIT_SETTINGS, clarity: 70 }, w, h)).toBeGreaterThanOrEqual(
        Math.ceil(getClarityRadiusV2(w, h))
      );
      expect(computeTileHaloPx({ ...DEFAULT_EDIT_SETTINGS, texture: 70 }, w, h)).toBeGreaterThanOrEqual(
        Math.ceil(getTextureRadiiV2(w, h)[1])
      );
      expect(computeTileHaloPx({ ...DEFAULT_EDIT_SETTINGS, dehaze: 65 }, w, h)).toBeGreaterThanOrEqual(
        Math.ceil(getDcpDehazeRadiusV2(w, h))
      );
      expect(
        computeTileHaloPx(
          { ...DEFAULT_EDIT_SETTINGS, halationAmount: 90, halationSpread: 100 },
          w,
          h
        )
      ).toBeGreaterThanOrEqual(Math.ceil(1.15 * getHalationRadiusV2(w, h, 100)));
      expect(computeTileHaloPx({ ...DEFAULT_EDIT_SETTINGS, sharpness: 80 }, w, h)).toBeGreaterThanOrEqual(
        Math.ceil(getSharpnessRadiusV2(w, h))
      );

      // Combined Dehaze + Clarity/Halation covers additive Pass 1.5 + Pass 2 footprint cleanly <= 128px
      const combinedHalo = computeTileHaloPx(
        {
          ...DEFAULT_EDIT_SETTINGS,
          dehaze: 65,
          clarity: 70,
          texture: 70,
          halationAmount: 85,
          halationSpread: 100,
          sharpness: 80,
        },
        w,
        h
      );
      const expectedCombinedReach =
        getDcpDehazeRadiusV2(w, h) +
        Math.max(
          getClarityRadiusV2(w, h),
          getTextureRadiiV2(w, h)[1],
          1.15 * getHalationRadiusV2(w, h, 100),
          getSharpnessRadiusV2(w, h)
        );
      expect(combinedHalo).toBeGreaterThanOrEqual(Math.min(128, Math.ceil(expectedCombinedReach)));
      expect(combinedHalo).toBeLessThanOrEqual(128);
    }
  });

  it("6. Routes Dehaze + Clarity through Pass 1.5 ping-pong FBO in WebGL2 so Pass 2 never subtracts pre-Dehaze blur", () => {
    const base = createDefaultEditSettings();
    expect(needsDehazePingPong({ ...base, dehaze: 65 }, false)).toBe(false);
    expect(needsDehazePingPong({ ...base, dehaze: 65, clarity: 50 }, false)).toBe(true);
    expect(needsDehazePingPong({ ...base, dehaze: 65, texture: 40 }, false)).toBe(true);
    expect(needsDehazePingPong({ ...base, dehaze: 65, sharpness: 50 }, false)).toBe(true);
    expect(needsDehazePingPong({ ...base, processVersion: 1, dehaze: 65, clarity: 50 }, false)).toBe(false);

    const { gl, dcpUniformValues } = makeMockWebgl2ForPingPong();
    const mockCanvas = {
      width: 64,
      height: 64,
      getContext: (t: string) => (t === "webgl2" ? gl : null),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as HTMLCanvasElement;
    const renderer = new DevelopRenderer(mockCanvas);
    renderer.setImage({ naturalWidth: 64, naturalHeight: 64 } as HTMLImageElement, 64, null);

    // Frame 1: Dehaze +65 + Clarity +70 -> Pass 1 + Pass 1.5 (u_dcpDehaze = 65) + Pass 2 (u_dcpDehaze = 0)
    renderer.render({ ...base, dehaze: 65, clarity: 70 });
    expect(renderer.hasCompiledDcpDehazeShader()).toBe(true);
    expect(renderer.getPass1RenderCount()).toBe(1);
    expect(renderer.getPass2RenderCount()).toBe(1);
    expect(dcpUniformValues.some((e) => e.val === 65)).toBe(true);
    expect(dcpUniformValues.some((e) => e.val === 0)).toBe(true);

    // Frame 2: Change Clarity only (+70 -> +40) -> Pass 1 & Pass 1.5 stay cached, only Pass 2 redraws!
    const drawCountBefore = gl.drawArrays.mock.calls.length;
    renderer.render({ ...base, dehaze: 65, clarity: 40 });
    expect(renderer.getPass1RenderCount()).toBe(1);
    expect(renderer.getPass2RenderCount()).toBe(2);
    expect(gl.drawArrays.mock.calls.length - drawCountBefore).toBe(1);
    renderer.dispose();
  });

  it("7. Unifies Night Denoise Chebyshev-ring SNR + PSF star gate (rejects hot pixels, protects 2x2 stars) & scales 1:1 Detail Loupe to full-image dimensions", () => {
    const w = 32;
    const h = 32;
    const lum = new Float32Array(w * h).fill(0.05);

    // Paint an isolated 1px hot pixel at (8, 8)
    lum[8 * w + 8] = 0.85;
    // Paint a real 2x2 optical point star at (20..21, 20..21)
    lum[20 * w + 20] = 0.80;
    lum[20 * w + 21] = 0.55;
    lum[21 * w + 20] = 0.50;
    lum[21 * w + 21] = 0.35;

    const hotPixelProtect = computeStarEdgeProtection(lum, 8, 8, w, h, 0, 1, 0.5);
    const realStarProtect = computeStarEdgeProtection(lum, 20, 20, w, h, 0, 1, 0.5);
    expect(hotPixelProtect).toBeLessThan(0.15);
    expect(realStarProtect).toBeGreaterThanOrEqual(0.85);

    // GLSL shader exposes Chebyshev SNR + PSF hot-pixel rejection & v0.82.0 helpers
    const fullPass2 = buildSpatialDisplayPassFragmentShaderSource({
      enableNightDenoise: true,
      enableDcpDehaze: true,
      enableHalation: true,
    });
    expect(fullPass2).toContain("neighborMedian");
    expect(fullPass2).toContain("psfSupport");
    expect(SPATIAL_DISPLAY_PASS_FRAGMENT_SHADER_SOURCE).toContain("sampleBilateral13(");
    expect(SPATIAL_DISPLAY_PASS_FRAGMENT_SHADER_SOURCE).toContain("sampleBilateral9(");
    expect(SPATIAL_DISPLAY_PASS_FRAGMENT_SHADER_SOURCE).toContain("sampleGaussian9Luma(");
    expect(SPATIAL_DISPLAY_PASS_FRAGMENT_SHADER_SOURCE).toContain("sampleUvBilinearGrain(");
    expect(SPATIAL_PASS_HELPER_FUNCTIONS_GLSL).toContain("0.058716");

    // 1:1 Detail Loupe scales sharpening/NR radii to optional fullImageWidth/Height
    const cropW = 48;
    const cropH = 48;
    const cropSrc = new Uint8ClampedArray(cropW * cropH * 4);
    for (let y = 0; y < cropH; y++) {
      for (let x = 0; x < cropW; x++) {
        const i = (y * cropW + x) << 2;
        const v = x < 24 ? 45 : 190;
        cropSrc[i] = v;
        cropSrc[i + 1] = v;
        cropSrc[i + 2] = v;
        cropSrc[i + 3] = 255;
      }
    }
    const edits = normalizeEditSettings({ ...createDefaultEditSettings(), sharpness: 75 });
    const loupeSmallRef = renderDetailLoupeCrop(cropSrc, cropW, cropH, edits);
    const loupeFullRef = renderDetailLoupeCrop(cropSrc, cropW, cropH, edits, {
      fullImageWidth: 4800,
      fullImageHeight: 3200,
    });
    // At 4800px reference, sharpRad=4.08px affects pixels 3px from the step edge, whereas at 48px ref sharpRad=0.75px does not
    const offEdgeIdx = (24 * cropW + 27) << 2;
    expect(loupeFullRef[offEdgeIdx]).toBeGreaterThan(loupeSmallRef[offEdgeIdx]);
  });

  it("8. Preserves DEFAULT_EDIT_SETTINGS 100% identity and bumps public/sw.js CACHE_VERSION to v0.82.0", () => {
    const w = 32;
    const h = 32;
    const src = buildRooflineAndNoisySkyScene(w, h);
    const dst = new Uint8ClampedArray(src.length);
    applyFullPipelineToRgba(src, w, h, dst, w, h, DEFAULT_EDIT_SETTINGS, { applyCrop: false });
    expect(Array.from(dst)).toEqual(Array.from(src));

    expect(swText).toMatch(/const CACHE_VERSION = "v0\.(8[2-9]|9\d)\.\d+";/);
  });

  it("9. Wires fullImageWidth/Height in DetailLoupePreview.tsx & routes WebGL2 Denoise -> Sharpness through post-Denoise ping-pong FBO", () => {
    // 9a. Blocker #3: DetailLoupePreview passes full image natural dimensions into renderDetailLoupeCrop
    expect(detailLoupeSource).toContain("loadedImg.naturalWidth");
    expect(detailLoupeSource).toContain("loadedImg.naturalHeight");
    expect(detailLoupeSource).toMatch(
      /renderDetailLoupeCrop\([\s\S]*?fullImageWidth[\s\S]*?fullImageHeight[\s\S]*?\)/
    );

    // 9b. Major Flaw #4: needsDenoiseSharpPingPong gate & shader contract
    const base = createDefaultEditSettings();
    expect(needsDenoiseSharpPingPong({ ...base, nrLuminance: 60 }, false)).toBe(false);
    expect(needsDenoiseSharpPingPong({ ...base, sharpness: 75 }, false)).toBe(false);
    expect(needsDenoiseSharpPingPong({ ...base, nrLuminance: 60, sharpness: 75 }, false)).toBe(true);
    expect(needsDenoiseSharpPingPong({ ...base, nrColor: 40, sharpness: 50 }, false)).toBe(true);
    expect(needsDenoiseSharpPingPong({ ...base, nrLuminance: 60, sharpness: 75 }, true)).toBe(false);

    expect(SPATIAL_DISPLAY_PASS_FRAGMENT_SHADER_SOURCE).toContain("uniform int u_skipDenoise;");
    expect(SPATIAL_DISPLAY_PASS_FRAGMENT_SHADER_SOURCE).toContain("u_skipDenoise == 0");

    // 9c. Mock WebGL2 ping-pong verification: Pass 2A runs Night Denoise (u_skipDenoise=0, u_sharpness=0),
    //     Pass 2B reads post-Denoise FBO (u_skipDenoise=1, u_sharpness=75), and dragging Sharpness reuses cached Pass 2A!
    const { gl, skipDenoiseUniformValues, sharpnessUniformValues, boundPass1Textures } =
      makeMockWebgl2ForPingPong();
    const mockCanvas = {
      width: 64,
      height: 64,
      getContext: (t: string) => (t === "webgl2" ? gl : null),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as HTMLCanvasElement;
    const renderer = new DevelopRenderer(mockCanvas);
    renderer.setImage({ naturalWidth: 64, naturalHeight: 64 } as HTMLImageElement, 64, null);

    renderer.render({ ...base, nrNightMode: true, nrLuminance: 60, nrColor: 45, sharpness: 75 });
    expect(renderer.hasCompiledNightDenoiseShader()).toBe(true);
    expect(renderer.getPass1RenderCount()).toBe(1);
    expect(renderer.getPass2RenderCount()).toBe(1);
    // Pass 1 + Pass 2A (denoise into denoiseFbo) + Pass 2B (sharpen from denoiseTex) = 3 draws
    expect(gl.drawArrays.mock.calls.length).toBe(3);
    // Pass 2A had u_skipDenoise=0 & u_sharpness=0; Pass 2B had u_skipDenoise=1 & u_sharpness=75
    expect(skipDenoiseUniformValues.map((e) => e.val)).toEqual([0, 1]);
    expect(sharpnessUniformValues.map((e) => e.val)).toEqual([0, 75]);
    // Pass 2B sampled a distinct texture from Pass 2A (denoiseTex vs pass1Tex)
    expect(boundPass1Textures[2].tex).not.toBe(boundPass1Textures[1].tex);

    // Dragging Sharpness only (75 -> 45): Pass 1 & Pass 2A stay cached; ONLY Pass 2B redraws!
    const drawsBefore = gl.drawArrays.mock.calls.length;
    renderer.render({ ...base, nrNightMode: true, nrLuminance: 60, nrColor: 45, sharpness: 45 });
    expect(gl.drawArrays.mock.calls.length - drawsBefore).toBe(1);
    expect(renderer.getPass1RenderCount()).toBe(1);
    expect(renderer.getPass2RenderCount()).toBe(2);

    // 9d. computeTileHaloPx covers additive Denoise + Sharpness (and Dehaze + Denoise + Sharpness) <= 128px
    const nrOnlyHalo = computeTileHaloPx(
      { ...base, nrNightMode: true, nrLuminance: 60, nrColor: 60, nrSmoothness: 50 },
      9000,
      6000
    );
    const nrPlusSharpHalo = computeTileHaloPx(
      { ...base, nrNightMode: true, nrLuminance: 60, nrColor: 60, nrSmoothness: 50, sharpness: 80 },
      9000,
      6000
    );
    expect(nrPlusSharpHalo).toBeGreaterThanOrEqual(
      nrOnlyHalo + Math.floor(getSharpnessRadiusV2(9000, 6000))
    );
    expect(nrPlusSharpHalo).toBeLessThanOrEqual(128);

    const tripleChainHalo = computeTileHaloPx(
      {
        ...base,
        dehaze: 65,
        nrNightMode: true,
        nrLuminance: 60,
        nrColor: 60,
        nrSmoothness: 100,
        sharpness: 80,
      },
      9000,
      6000
    );
    expect(tripleChainHalo).toBeLessThanOrEqual(128);
    expect(tripleChainHalo).toBeGreaterThan(nrPlusSharpHalo);
    renderer.dispose();
  });
});
