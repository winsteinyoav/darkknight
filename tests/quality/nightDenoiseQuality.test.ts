import { describe, expect, it } from "vitest";
import {
  applyPatchNlmNightDenoise,
  renderDetailLoupeCrop,
} from "../../src/engine/nightDenoise";
import {
  DEFAULT_EDIT_SETTINGS,
  type EditSettings,
} from "../../src/types/darkknight";

interface StarCoord {
  x: number;
  y: number;
  size: 1 | 2;
}

interface StarryNightFixture {
  width: number;
  height: number;
  cleanRgba: Uint8ClampedArray;
  noisyRgba: Uint8ClampedArray;
  stars2x2: StarCoord[];
  star1x1: StarCoord;
  roofY: number;
}

function clamp01(v: number): number {
  return v >= 1 ? 1 : v > 0 ? v : 0;
}

function rgbToYCbCr(r: number, g: number, b: number): [number, number, number] {
  return [
    0.299 * r + 0.587 * g + 0.114 * b,
    -0.168736 * r - 0.331264 * g + 0.5 * b,
    0.5 * r - 0.418688 * g - 0.081312 * b,
  ];
}

function yCbCrToRgb(y: number, cb: number, cr: number): [number, number, number] {
  return [
    clamp01(y + 1.402 * cr),
    clamp01(y - 0.344136 * cb - 0.714136 * cr),
    clamp01(y + 1.772 * cb),
  ];
}

/** Deterministic PRNG (Mulberry32) + Box-Muller Gaussian sampler. */
function createSeededGaussian(seed: number): () => number {
  let s = seed >>> 0;
  const nextU = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return () => {
    const u1 = Math.max(1e-7, nextU());
    const u2 = nextU();
    return Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * u2);
  };
}

/**
 * Generates a realistic 128×96 synthetic high-ISO starry night photo:
 *  - Dark night sky (y < 64) with high-ISO luminance noise + blotchy purple/green chroma mottling
 *  - Crisp architectural roofline silhouette (y >= 64, ΔY ≈ 0.41)
 *  - Three isolated 2×2 bright stars + one 1×1 pinpoint star
 */
function createStarryNightFixture(): StarryNightFixture {
  const width = 128;
  const height = 96;
  const roofY = 64;
  const total = width * height;
  const cleanRgba = new Uint8ClampedArray(total * 4);
  const noisyRgba = new Uint8ClampedArray(total * 4);

  const stars2x2: StarCoord[] = [
    { x: 24, y: 18, size: 2 },
    { x: 60, y: 24, size: 2 },
    { x: 104, y: 16, size: 2 },
  ];
  const star1x1: StarCoord = { x: 42, y: 36, size: 1 };

  const isStarPixel = (x: number, y: number): boolean => {
    for (const s of [...stars2x2, star1x1]) {
      if (x >= s.x && x < s.x + s.size && y >= s.y && y < s.y + s.size) {
        return true;
      }
    }
    return false;
  };

  // Paint clean ground truth
  for (let y = 0; y < height; y++) {
    const isBuilding = y >= roofY;
    for (let x = 0; x < width; x++) {
      const i4 = (y * width + x) << 2;
      let r = isBuilding ? 148 : 42;
      let g = isBuilding ? 152 : 46;
      let b = isBuilding ? 160 : 58;
      if (isStarPixel(x, y)) {
        r = 238;
        g = 236;
        b = 228;
      }
      cleanRgba[i4] = r;
      cleanRgba[i4 + 1] = g;
      cleanRgba[i4 + 2] = b;
      cleanRgba[i4 + 3] = 255;
    }
  }

  // Generate low-frequency purple/green chroma blotch field (4×4 grid upsampled bilinearly)
  const randn = createSeededGaussian(0x57a2_2026);
  const gridW = Math.ceil(width / 4) + 2;
  const gridH = Math.ceil(height / 4) + 2;
  const blotchCb = new Float32Array(gridW * gridH);
  const blotchCr = new Float32Array(gridW * gridH);
  for (let i = 0; i < gridW * gridH; i++) {
    blotchCb[i] = randn() * 0.065;
    blotchCr[i] = randn() * 0.065;
  }

  const sampleBlotch = (grid: Float32Array, x: number, y: number): number => {
    const gx = x / 4;
    const gy = y / 4;
    const x0 = Math.floor(gx);
    const y0 = Math.floor(gy);
    const fx = gx - x0;
    const fy = gy - y0;
    const a = grid[y0 * gridW + x0];
    const b = grid[y0 * gridW + x0 + 1];
    const c = grid[(y0 + 1) * gridW + x0];
    const d = grid[(y0 + 1) * gridW + x0 + 1];
    return (a * (1 - fx) + b * fx) * (1 - fy) + (c * (1 - fx) + d * fx) * fy;
  };

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i4 = (y * width + x) << 2;
      const r0 = cleanRgba[i4] / 255;
      const g0 = cleanRgba[i4 + 1] / 255;
      const b0 = cleanRgba[i4 + 2] / 255;
      const [yC, cbC, crC] = rgbToYCbCr(r0, g0, b0);

      if (isStarPixel(x, y)) {
        const yN = clamp01(yC + randn() * 0.012);
        const [rN, gN, bN] = yCbCrToRgb(yN, cbC, crC);
        noisyRgba[i4] = Math.round(rN * 255);
        noisyRgba[i4 + 1] = Math.round(gN * 255);
        noisyRgba[i4 + 2] = Math.round(bN * 255);
        noisyRgba[i4 + 3] = 255;
        continue;
      }

      // High-ISO luminance noise + purple/green blotchy chroma noise + shot chroma noise
      const nY = randn() * 0.072;
      const nCb = sampleBlotch(blotchCb, x, y) + randn() * 0.052;
      const nCr = sampleBlotch(blotchCr, x, y) + randn() * 0.052;
      const [rN, gN, bN] = yCbCrToRgb(clamp01(yC + nY), cbC + nCb, crC + nCr);
      noisyRgba[i4] = Math.round(rN * 255);
      noisyRgba[i4 + 1] = Math.round(gN * 255);
      noisyRgba[i4 + 2] = Math.round(bN * 255);
      noisyRgba[i4 + 3] = 255;
    }
  }

  return { width, height, cleanRgba, noisyRgba, stars2x2, star1x1, roofY };
}

function variance(values: number[]): number {
  const n = values.length;
  if (n === 0) return 0;
  let mean = 0;
  for (let i = 0; i < n; i++) mean += values[i];
  mean /= n;
  let acc = 0;
  for (let i = 0; i < n; i++) {
    const d = values[i] - mean;
    acc += d * d;
  }
  return acc / n;
}

function measureSkyYCbCrVariance(
  rgba: Uint8ClampedArray,
  fixture: StarryNightFixture
): { varY: number; varCb: number; varCr: number; varChroma: number } {
  const { width, stars2x2, star1x1, roofY } = fixture;
  const allStars = [...stars2x2, star1x1];
  const ys: number[] = [];
  const cbs: number[] = [];
  const crs: number[] = [];

  for (let y = 6; y < roofY - 8; y++) {
    for (let x = 6; x < width - 6; x++) {
      let nearStar = false;
      for (const s of allStars) {
        if (x >= s.x - 5 && x <= s.x + s.size + 4 && y >= s.y - 5 && y <= s.y + s.size + 4) {
          nearStar = true;
          break;
        }
      }
      if (nearStar) continue;
      const i4 = (y * width + x) << 2;
      const [yv, cbv, crv] = rgbToYCbCr(
        rgba[i4] / 255,
        rgba[i4 + 1] / 255,
        rgba[i4 + 2] / 255
      );
      ys.push(yv);
      cbs.push(cbv);
      crs.push(crv);
    }
  }

  const varY = variance(ys);
  const varCb = variance(cbs);
  const varCr = variance(crs);
  return { varY, varCb, varCr, varChroma: varCb + varCr };
}

function measureStarPeakY(
  rgba: Uint8ClampedArray,
  width: number,
  star: StarCoord
): number {
  let peak = 0;
  for (let dy = 0; dy < star.size; dy++) {
    for (let dx = 0; dx < star.size; dx++) {
      const i4 = ((star.y + dy) * width + (star.x + dx)) << 2;
      const [yv] = rgbToYCbCr(rgba[i4] / 255, rgba[i4 + 1] / 255, rgba[i4 + 2] / 255);
      if (yv > peak) peak = yv;
    }
  }
  return peak;
}

function measureRooflineContrast(
  rgba: Uint8ClampedArray,
  width: number,
  roofY: number
): number {
  let sumAbove = 0;
  let sumBelow = 0;
  let count = 0;
  for (let x = 10; x < width - 10; x++) {
    const above4 = ((roofY - 1) * width + x) << 2;
    const below4 = (roofY * width + x) << 2;
    const [yAbove] = rgbToYCbCr(rgba[above4] / 255, rgba[above4 + 1] / 255, rgba[above4 + 2] / 255);
    const [yBelow] = rgbToYCbCr(rgba[below4] / 255, rgba[below4 + 1] / 255, rgba[below4 + 2] / 255);
    sumAbove += yAbove;
    sumBelow += yBelow;
    count++;
  }
  return Math.abs(sumBelow / count - sumAbove / count);
}

function computePsnrDb(a: Uint8ClampedArray, b: Uint8ClampedArray): number {
  let mse = 0;
  const pixels = a.length / 4;
  for (let i = 0; i < a.length; i += 4) {
    const dr = a[i] - b[i];
    const dg = a[i + 1] - b[i + 1];
    const db = a[i + 2] - b[i + 2];
    mse += dr * dr + dg * dg + db * db;
  }
  mse /= pixels * 3;
  if (mse <= 1e-9) return 99;
  return 10 * Math.log10((255 * 255) / mse);
}

describe("Deepening Sprint D1 — Night Denoise Patch-NLM Quantitative Image Quality", () => {
  const fixture = createStarryNightFixture();
  const nightOpts = {
    nrNightMode: true,
    nrLuminance: 75,
    nrColor: 85,
    nrDetail: 65,
    nrSmoothness: 80,
  };

  it("achieves all AC-D1.1 / AC-D1.5 starry-night IQ targets (luma -65%, chroma -75%, 2x2 stars >= 85%, roofline >= 85%, PSNR >= +3.0 dB)", () => {
    const denoised = applyPatchNlmNightDenoise(
      fixture.noisyRgba,
      fixture.width,
      fixture.height,
      nightOpts
    );

    // 1. Flat-sky luminance & chroma variance reductions
    const noisyStats = measureSkyYCbCrVariance(fixture.noisyRgba, fixture);
    const outStats = measureSkyYCbCrVariance(denoised, fixture);
    const lumaDropPct = ((noisyStats.varY - outStats.varY) / noisyStats.varY) * 100;
    const chromaDropPct =
      ((noisyStats.varChroma - outStats.varChroma) / noisyStats.varChroma) * 100;

    // 2. 2×2 and 1×1 isolated star peak brightness retention
    const star2x2Retentions = fixture.stars2x2.map((star) => {
      const peakIn = measureStarPeakY(fixture.noisyRgba, fixture.width, star);
      const peakOut = measureStarPeakY(denoised, fixture.width, star);
      return (peakOut / peakIn) * 100;
    });
    const minStar2x2RetentionPct = Math.min(...star2x2Retentions);
    const star1x1RetentionPct =
      (measureStarPeakY(denoised, fixture.width, fixture.star1x1) /
        measureStarPeakY(fixture.noisyRgba, fixture.width, fixture.star1x1)) *
      100;

    // 3. Sharp roofline silhouette edge contrast retention
    const cleanContrast = measureRooflineContrast(
      fixture.cleanRgba,
      fixture.width,
      fixture.roofY
    );
    const outContrast = measureRooflineContrast(
      denoised,
      fixture.width,
      fixture.roofY
    );
    const rooflineRetentionPct = (outContrast / cleanContrast) * 100;

    // 4. Overall PSNR improvement vs noisy input
    const psnrNoisy = computePsnrDb(fixture.cleanRgba, fixture.noisyRgba);
    const psnrOut = computePsnrDb(fixture.cleanRgba, denoised);
    const psnrGainDb = psnrOut - psnrNoisy;

    console.info(
      `[NightDenoise IQ] skyLumaDrop=${lumaDropPct.toFixed(1)}% | skyChromaDrop=${chromaDropPct.toFixed(1)}% | min2x2Star=${minStar2x2RetentionPct.toFixed(1)}% | star1x1=${star1x1RetentionPct.toFixed(1)}% | roofline=${rooflineRetentionPct.toFixed(1)}% | PSNR=${psnrNoisy.toFixed(2)}->${psnrOut.toFixed(2)} dB (+${psnrGainDb.toFixed(2)} dB)`
    );

    expect(lumaDropPct).toBeGreaterThanOrEqual(65);
    expect(chromaDropPct).toBeGreaterThanOrEqual(75);
    expect(minStar2x2RetentionPct).toBeGreaterThanOrEqual(85);
    expect(star1x1RetentionPct).toBeGreaterThanOrEqual(85);
    expect(rooflineRetentionPct).toBeGreaterThanOrEqual(85);
    expect(psnrGainDb).toBeGreaterThanOrEqual(3.0);
  });

  it("preserves alpha channel untouched and never mutates the source buffer", () => {
    const srcCopy = new Uint8ClampedArray(fixture.noisyRgba);
    for (let i = 3; i < srcCopy.length; i += 4) {
      srcCopy[i] = (i * 7) & 0xff;
    }
    const beforeSnapshot = new Uint8ClampedArray(srcCopy);
    const out = applyPatchNlmNightDenoise(
      srcCopy,
      fixture.width,
      fixture.height,
      nightOpts
    );

    expect(out).not.toBe(srcCopy);
    expect(srcCopy).toEqual(beforeSnapshot);
    let invalidChannels = 0;
    let alphaMismatches = 0;
    for (let i = 0; i < out.length; i += 4) {
      for (let c = 0; c < 3; c++) {
        const v = out[i + c];
        if (!Number.isFinite(v) || v < 0 || v > 255) invalidChannels++;
      }
      if (out[i + 3] !== srcCopy[i + 3]) alphaMismatches++;
    }
    expect(invalidChannels).toBe(0);
    expect(alphaMismatches).toBe(0);
  });

  it("preserves faint magnitude 4–6 (Y=0.22) 2x2 Milky Way stars >= 82% peak contrast above noisy sky (Critic #5 D-P0-3)", () => {
    const width = 128;
    const height = 96;
    const noisy = new Uint8ClampedArray(width * height * 4);
    const faintStars: StarCoord[] = [
      { x: 28, y: 24, size: 2 },
      { x: 64, y: 48, size: 2 },
      { x: 98, y: 32, size: 2 },
    ];
    const isFaintStar = (x: number, y: number): boolean =>
      faintStars.some((s) => x >= s.x && x < s.x + s.size && y >= s.y && y < s.y + s.size);

    const randn = createSeededGaussian(0xfa1a_4060);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i4 = (y * width + x) << 2;
        if (isFaintStar(x, y)) {
          const yS = clamp01(0.22 + randn() * 0.008);
          const v = Math.round(yS * 255);
          noisy[i4] = v;
          noisy[i4 + 1] = v;
          noisy[i4 + 2] = v;
          noisy[i4 + 3] = 255;
        } else {
          const yN = clamp01(0.04 + randn() * 0.035);
          const cbN = randn() * 0.018;
          const crN = randn() * 0.018;
          const [r, g, b] = yCbCrToRgb(yN, cbN, crN);
          noisy[i4] = Math.round(r * 255);
          noisy[i4 + 1] = Math.round(g * 255);
          noisy[i4 + 2] = Math.round(b * 255);
          noisy[i4 + 3] = 255;
        }
      }
    }

    const denoised = applyPatchNlmNightDenoise(noisy, width, height, nightOpts);

    const measureSkyStats = (buf: Uint8ClampedArray) => {
      const ys: number[] = [];
      let sum = 0;
      for (let y = 6; y < height - 6; y++) {
        for (let x = 6; x < width - 6; x++) {
          const near = faintStars.some(
            (s) => x >= s.x - 5 && x <= s.x + s.size + 4 && y >= s.y - 5 && y <= s.y + s.size + 4
          );
          if (near) continue;
          const i4 = (y * width + x) << 2;
          const [yv] = rgbToYCbCr(buf[i4] / 255, buf[i4 + 1] / 255, buf[i4 + 2] / 255);
          ys.push(yv);
          sum += yv;
        }
      }
      return { mean: sum / ys.length, varY: variance(ys) };
    };

    const skyIn = measureSkyStats(noisy);
    const skyOut = measureSkyStats(denoised);
    const skyLumaDropPct = ((skyIn.varY - skyOut.varY) / skyIn.varY) * 100;

    const retentions = faintStars.map((star) => {
      const contrastIn = measureStarPeakY(noisy, width, star) - skyIn.mean;
      const contrastOut = measureStarPeakY(denoised, width, star) - skyOut.mean;
      return (contrastOut / contrastIn) * 100;
    });
    const minFaintStarRetentionPct = Math.min(...retentions);

    console.info(
      `[NightDenoise FaintStars] minFaint2x2Contrast=${minFaintStarRetentionPct.toFixed(1)}% | skyLumaDrop=${skyLumaDropPct.toFixed(1)}%`
    );

    expect(minFaintStarRetentionPct).toBeGreaterThanOrEqual(82);
    expect(skyLumaDropPct).toBeGreaterThanOrEqual(60);
  });

  it("crushes 20px APS-C purple/green shadow blotches >= 75% while preserving adjacent red object chroma >= 85% without cross-edge bleed", () => {
    const width = 128;
    const height = 96;
    const splitX = 80;
    const noisy = new Uint8ClampedArray(width * height * 4);
    const randn = createSeededGaussian(0x24b1_07c4);

    // Clean red object (right side, x >= splitX)
    const [redY, redCb, redCr] = rgbToYCbCr(0.72, 0.09, 0.09);

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i4 = (y * width + x) << 2;
        if (x < splitX) {
          // Dark shadow (Y = 0.08) with 20px-wavelength magenta/green chroma blotches
          const blotchCb =
            0.032 * Math.sin((2 * Math.PI * x) / 20) * Math.cos((2 * Math.PI * y) / 20) +
            0.018 * Math.cos((2 * Math.PI * (x + y)) / 24);
          const blotchCr =
            0.036 * Math.cos((2 * Math.PI * x) / 20) * Math.sin((2 * Math.PI * y) / 20) -
            0.020 * Math.sin((2 * Math.PI * (x - y)) / 24);
          const yVal = clamp01(0.08 + randn() * 0.022);
          const cbVal = blotchCb + randn() * 0.012;
          const crVal = blotchCr + randn() * 0.012;
          const [r, g, b] = yCbCrToRgb(yVal, cbVal, crVal);
          noisy[i4] = Math.round(r * 255);
          noisy[i4 + 1] = Math.round(g * 255);
          noisy[i4 + 2] = Math.round(b * 255);
          noisy[i4 + 3] = 255;
        } else {
          const yVal = clamp01(redY + randn() * 0.012);
          const [r, g, b] = yCbCrToRgb(yVal, redCb, redCr);
          noisy[i4] = Math.round(r * 255);
          noisy[i4 + 1] = Math.round(g * 255);
          noisy[i4 + 2] = Math.round(b * 255);
          noisy[i4 + 3] = 255;
        }
      }
    }

    const denoised = applyPatchNlmNightDenoise(noisy, width, height, nightOpts);

    const measureShadowChromaVar = (buf: Uint8ClampedArray) => {
      const cbs: number[] = [];
      const crs: number[] = [];
      for (let y = 8; y < height - 8; y++) {
        for (let x = 8; x < splitX - 8; x++) {
          const i4 = (y * width + x) << 2;
          const [, cb, cr] = rgbToYCbCr(buf[i4] / 255, buf[i4 + 1] / 255, buf[i4 + 2] / 255);
          cbs.push(cb);
          crs.push(cr);
        }
      }
      return variance(cbs) + variance(crs);
    };

    const measureMeanCr = (buf: Uint8ClampedArray, x0: number, x1: number) => {
      let sum = 0;
      let count = 0;
      for (let y = 8; y < height - 8; y++) {
        for (let x = x0; x < x1; x++) {
          const i4 = (y * width + x) << 2;
          const [, , cr] = rgbToYCbCr(buf[i4] / 255, buf[i4 + 1] / 255, buf[i4 + 2] / 255);
          sum += cr;
          count++;
        }
      }
      return sum / count;
    };

    const shadowVarIn = measureShadowChromaVar(noisy);
    const shadowVarOut = measureShadowChromaVar(denoised);
    const blotchDropPct = ((shadowVarIn - shadowVarOut) / shadowVarIn) * 100;

    const redCrIn = measureMeanCr(noisy, splitX, width - 6);
    const redCrOut = measureMeanCr(denoised, splitX, width - 6);
    const redEdgeCrOut = measureMeanCr(denoised, splitX, splitX + 4);
    const shadowEdgeCrOut = Math.abs(measureMeanCr(denoised, splitX - 4, splitX));

    const redRetentionPct = (redCrOut / redCrIn) * 100;
    const redEdgeRetentionPct = (redEdgeCrOut / redCrIn) * 100;

    console.info(
      `[NightDenoise ChromaPyramid] blotch20pxDrop=${blotchDropPct.toFixed(1)}% | redRetention=${redRetentionPct.toFixed(1)}% | redEdgeRetention=${redEdgeRetentionPct.toFixed(1)}% | shadowEdgeBleedCr=${shadowEdgeCrOut.toFixed(4)}`
    );

    expect(blotchDropPct).toBeGreaterThanOrEqual(75);
    expect(redRetentionPct).toBeGreaterThanOrEqual(85);
    expect(redEdgeRetentionPct).toBeGreaterThanOrEqual(85);
    expect(shadowEdgeCrOut).toBeLessThan(0.03);
  });
});

describe("Deepening Sprint D1 — renderDetailLoupeCrop (Before/After, NR, Sharpness, Grain)", () => {
  const fixture = createStarryNightFixture();

  const makeEdits = (patch: Partial<EditSettings>): EditSettings => ({
    ...DEFAULT_EDIT_SETTINGS,
    ...patch,
  });

  it("returns an exact unmodified copy when showBefore is true and differs when Night Denoise is active", () => {
    const edits = makeEdits({
      nrNightMode: true,
      nrLuminance: 75,
      nrColor: 85,
      nrDetail: 65,
      nrSmoothness: 80,
    });

    const before = renderDetailLoupeCrop(
      fixture.noisyRgba,
      fixture.width,
      fixture.height,
      edits,
      { showBefore: true }
    );
    const after = renderDetailLoupeCrop(
      fixture.noisyRgba,
      fixture.width,
      fixture.height,
      edits,
      { showBefore: false }
    );

    expect(before).not.toBe(fixture.noisyRgba);
    expect(before).toEqual(fixture.noisyRgba);

    let changedPixels = 0;
    for (let i = 0; i < after.length; i += 4) {
      if (
        after[i] !== before[i] ||
        after[i + 1] !== before[i + 1] ||
        after[i + 2] !== before[i + 2]
      ) {
        changedPixels++;
      }
    }
    expect(changedPixels).toBeGreaterThan((fixture.width * fixture.height) * 0.5);
  });

  it("applies standard 5-tap bilateral NR cleanly when nrNightMode is false", () => {
    const stdEdits = makeEdits({
      nrNightMode: false,
      nrLuminance: 70,
      nrColor: 75,
    });
    const out = renderDetailLoupeCrop(
      fixture.noisyRgba,
      fixture.width,
      fixture.height,
      stdEdits
    );
    const noisyStats = measureSkyYCbCrVariance(fixture.noisyRgba, fixture);
    const outStats = measureSkyYCbCrVariance(out, fixture);
    expect(outStats.varY).toBeLessThan(noisyStats.varY);
    expect(outStats.varChroma).toBeLessThan(noisyStats.varChroma);
  });

  it("increases local roofline edge contrast when sharpness > 0", () => {
    const base = renderDetailLoupeCrop(
      fixture.cleanRgba,
      fixture.width,
      fixture.height,
      makeEdits({ sharpness: 0 })
    );
    const sharp = renderDetailLoupeCrop(
      fixture.cleanRgba,
      fixture.width,
      fixture.height,
      makeEdits({ sharpness: 80 })
    );

    const baseContrast = measureRooflineContrast(base, fixture.width, fixture.roofY);
    const sharpContrast = measureRooflineContrast(sharp, fixture.width, fixture.roofY);
    expect(sharpContrast).toBeGreaterThan(baseContrast);
  });

  it("adds deterministic luminance grain when grainAmount > 0 and handles degenerate buffers safely", () => {
    const flatW = 32;
    const flatH = 32;
    const flat = new Uint8ClampedArray(flatW * flatH * 4);
    for (let i = 0; i < flat.length; i += 4) {
      flat[i] = 128;
      flat[i + 1] = 128;
      flat[i + 2] = 128;
      flat[i + 3] = 200;
    }

    const grainEdits = makeEdits({ grainAmount: 65, grainSize: 20 });
    const g1 = renderDetailLoupeCrop(flat, flatW, flatH, grainEdits);
    const g2 = renderDetailLoupeCrop(flat, flatW, flatH, grainEdits);

    expect(g1).toEqual(g2);
    const lumVals: number[] = [];
    for (let i = 0; i < g1.length; i += 4) {
      expect(g1[i + 3]).toBe(200);
      lumVals.push(g1[i] / 255);
    }
    expect(variance(lumVals)).toBeGreaterThan(0.0005);

    // Degenerate 0×0 and 1×1 inputs never throw or produce NaN
    const emptyOut = renderDetailLoupeCrop(new Uint8ClampedArray(0), 0, 0, grainEdits);
    expect(emptyOut.length).toBe(0);
    const single = new Uint8ClampedArray([64, 96, 128, 180]);
    const singleOut = applyPatchNlmNightDenoise(single, 1, 1, {
      nrLuminance: 80,
      nrColor: 80,
      nrDetail: 60,
      nrSmoothness: 75,
      nrNightMode: true,
    });
    expect(singleOut.length).toBe(4);
    expect(singleOut[3]).toBe(180);
  });
});
