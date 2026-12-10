import { describe, expect, it } from "vitest";
import { createDefaultEditSettings } from "../../types/darkknight";
import { applyFullPipelineToRgba } from "../../engine/colorPipeline";
import {
  AutoStyle,
  analyzeSceneMetrics,
  computeDeepAutoEnhance,
  computeIsoNoiseFloor,
} from "../../engine/sceneAutoEnhance";
import {
  INBOX_AUTO_LOOKS,
  InboxAutoLook,
  shapeInboxLookEdits,
} from "../triageAutoEnhance";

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
  width: number,
  height: number,
  fn: (x: number, y: number, rng: () => number) => [number, number, number],
  seed = 802
): Uint8ClampedArray {
  const buf = new Uint8ClampedArray(width * height * 4);
  const rng = makeRng(seed);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b] = fn(x, y, rng);
      const o = (y * width + x) << 2;
      buf[o] = clampU8(r);
      buf[o + 1] = clampU8(g);
      buf[o + 2] = clampU8(b);
      buf[o + 3] = 255;
    }
  }
  return buf;
}

function boxDownscale(
  src: Uint8ClampedArray,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number
): Uint8ClampedArray {
  const dst = new Uint8ClampedArray(dstW * dstH * 4);
  const scaleX = srcW / dstW;
  const scaleY = srcH / dstH;
  for (let dy = 0; dy < dstH; dy++) {
    const y0 = Math.floor(dy * scaleY);
    const y1 = Math.max(y0 + 1, Math.min(srcH, Math.floor((dy + 1) * scaleY)));
    for (let dx = 0; dx < dstW; dx++) {
      const x0 = Math.floor(dx * scaleX);
      const x1 = Math.max(x0 + 1, Math.min(srcW, Math.floor((dx + 1) * scaleX)));
      let sr = 0;
      let sg = 0;
      let sb = 0;
      let count = 0;
      for (let sy = y0; sy < y1; sy++) {
        for (let sx = x0; sx < x1; sx++) {
          const o = (sy * srcW + sx) << 2;
          sr += src[o];
          sg += src[o + 1];
          sb += src[o + 2];
          count++;
        }
      }
      const doff = (dy * dstW + dx) << 2;
      dst[doff] = Math.round(sr / count);
      dst[doff + 1] = Math.round(sg / count);
      dst[doff + 2] = Math.round(sb / count);
      dst[doff + 3] = 255;
    }
  }
  return dst;
}

function measureClipAndCrush(buf: Uint8ClampedArray) {
  const px = buf.length >> 2;
  let blackChan = 0;
  let blackAny = 0;
  let blackLuma = 0;
  let whiteChan = 0;
  let whiteAny = 0;
  let whiteLuma = 0;
  for (let i = 0; i < buf.length; i += 4) {
    const r = buf[i];
    const g = buf[i + 1];
    const b = buf[i + 2];
    if (r <= 2) blackChan++;
    if (g <= 2) blackChan++;
    if (b <= 2) blackChan++;
    if (r <= 2 || g <= 2 || b <= 2) blackAny++;
    if (r >= 254) whiteChan++;
    if (g >= 254) whiteChan++;
    if (b >= 254) whiteChan++;
    if (r >= 254 || g >= 254 || b >= 254) whiteAny++;
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    if (lum <= 2.0) blackLuma++;
    if (lum >= 254.0) whiteLuma++;
  }
  return {
    blackChan: blackChan / (px * 3),
    blackAny: blackAny / px,
    blackLuma: blackLuma / px,
    whiteChan: whiteChan / (px * 3),
    whiteAny: whiteAny / px,
    whiteLuma: whiteLuma / px,
  };
}

function runAutoPolishLook(
  src: Uint8ClampedArray,
  width: number,
  height: number,
  look: InboxAutoLook,
  exifIso?: number | null
) {
  const baseStyle: AutoStyle = look === "bw" ? "balanced" : look;
  const deep = computeDeepAutoEnhance(
    src,
    width,
    height,
    createDefaultEditSettings(),
    baseStyle,
    1.0,
    { exifIso }
  );
  const edits = shapeInboxLookEdits(deep, look, src, width, height, exifIso);
  const dst = new Uint8ClampedArray(src.length);
  applyFullPipelineToRgba(src, width, height, dst, width, height, edits);
  return { deep, edits, dst };
}

function measureSkinHueAndChroma(
  buf: Uint8ClampedArray,
  width: number,
  height: number
): { hueDeg: number; chroma: number } {
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let count = 0;
  for (let y = Math.floor(height * 0.34); y < Math.ceil(height * 0.60); y++) {
    for (let x = Math.floor(width * 0.38); x < Math.ceil(width * 0.62); x++) {
      const o = (y * width + x) << 2;
      sumR += buf[o] / 255;
      sumG += buf[o + 1] / 255;
      sumB += buf[o + 2] / 255;
      count++;
    }
  }
  const r = sumR / count;
  const g = sumG / count;
  const b = sumB / count;
  const maxC = Math.max(r, g, b);
  const minC = Math.min(r, g, b);
  const d = maxC - minC;
  let hueDeg = 0;
  if (d > 1e-6) {
    if (maxC === r) hueDeg = (((g - b) / d + (g < b ? 6 : 0)) * 60) % 360;
    else if (maxC === g) hueDeg = ((b - r) / d + 2) * 60;
    else hueDeg = ((r - g) / d + 4) * 60;
  }
  // Euclidean RGB chroma (distance from neutral axis)
  const mean = (r + g + b) / 3;
  const chroma = Math.hypot(r - mean, g - mean, b - mean);
  return { hueDeg, chroma };
}

function measureRegionLumaNoiseStd(
  buf: Uint8ClampedArray,
  width: number,
  height: number,
  y0F: number,
  y1F: number
): number {
  const y0 = Math.floor(height * y0F);
  const y1 = Math.ceil(height * y1F);
  let sumSq = 0;
  let n = 0;
  for (let y = y0 + 1; y < y1 - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const lumAt = (px: number, py: number) => {
        const o = (py * width + px) << 2;
        return 0.2126 * buf[o] + 0.7152 * buf[o + 1] + 0.0722 * buf[o + 2];
      };
      // Local residual against 4-neighbor average isolates high-frequency sensor noise
      const c = lumAt(x, y);
      const nb = 0.25 * (lumAt(x - 1, y) + lumAt(x + 1, y) + lumAt(x, y - 1) + lumAt(x, y + 1));
      const diff = c - nb;
      sumSq += diff * diff;
      n++;
    }
  }
  return Math.sqrt(sumSq / Math.max(1, n));
}

// --- 6 Critical Archetype Generators ---

function makeLowKeyStarryNight(): Uint8ClampedArray {
  const buf = buildScene(
    W,
    H,
    (x, y) => {
      const u = x / (W - 1);
      const v = y / (H - 1);
      if (v < 0.74) {
        // Deep starry night sky: low channels (R ~ 10..18, G ~ 14..24, B ~ 24..40), zero pre-crushed blacks
        const glow = 0.025 * (1 - Math.abs(u - 0.5)) * v;
        return [0.042 + glow, 0.058 + glow * 1.1, 0.105 + glow * 1.4];
      }
      // Dark silhouetted hillside (lum ~ 0.04..0.065)
      return [0.036 + 0.014 * u, 0.042 + 0.015 * u, 0.054 + 0.016 * u];
    },
    801
  );
  // Crisp pinpoint stars
  const stars = [
    [18, 16], [42, 24], [75, 14], [110, 28], [140, 19],
    [30, 52], [88, 44], [126, 56], [56, 68], [102, 34],
  ];
  for (const [sx, sy] of stars) {
    const o = (sy * W + sx) << 2;
    buf[o] = 246;
    buf[o + 1] = 244;
    buf[o + 2] = 236;
  }
  return buf;
}

function makeWarmPortraitSkin(): Uint8ClampedArray {
  return buildScene(
    W,
    H,
    (x, y) => {
      const u = x / (W - 1);
      const v = y / (H - 1);
      const dx = (u - 0.5) / 0.28;
      const dy = (v - 0.47) / 0.34;
      if (dx * dx + dy * dy <= 1.0) {
        const shade = 0.90 + 0.10 * (1 - Math.hypot(dx, dy));
        return [0.82 * shade, 0.59 * shade, 0.46 * shade];
      }
      // Soft neutral-warm studio backdrop
      const bg = 0.24 + 0.30 * v;
      return [bg * 1.02, bg * 0.99, bg * 0.95];
    },
    802
  );
}

function makeAlreadyVividSunset(): Uint8ClampedArray {
  return buildScene(
    W,
    H,
    (x, y) => {
      const u = x / (W - 1);
      const v = y / (H - 1);
      if (v < 0.58) {
        // Vivid golden-orange sunset sky with low blue channel near horizon
        const sun = Math.max(0, 1 - Math.hypot(u - 0.5, v - 0.46) * 2.2);
        return [
          Math.min(0.95, 0.80 + 0.14 * sun),
          0.32 + 0.26 * (1 - v / 0.58) + 0.12 * sun,
          0.06 + 0.08 * (1 - v / 0.58),
        ];
      }
      // Deeply shadowed warm foreground ridge & reflection (B ~ 0.03..0.07)
      return [0.18 + 0.14 * u, 0.085 + 0.06 * u, 0.032 + 0.025 * u];
    },
    803
  );
}

function makeHighIso12800DimInterior(width = 640, height = 480): Uint8ClampedArray {
  return buildScene(
    width,
    height,
    (x, y, rng) => {
      const u = x / (width - 1);
      const v = y / (height - 1);
      // Dim interior (p50 ~ 0.29 so NOT classified as night) with warm window & deep noisy shadows
      let r: number;
      let g: number;
      let b: number;
      if (v < 0.32 && u > 0.35 && u < 0.65) {
        // Soft dim window light
        r = 0.66;
        g = 0.64;
        b = 0.60;
      } else if (v < 0.55) {
        // Dim midtone wall
        r = 0.28 + 0.08 * u;
        g = 0.27 + 0.07 * u;
        b = 0.26 + 0.06 * u;
      } else {
        // Dim shadowed interior furniture / floor (lum ~ 0.12..0.18)
        r = 0.13 + 0.05 * u;
        g = 0.13 + 0.05 * u;
        b = 0.14 + 0.05 * u;
      }
      // Realistic ISO 12800 Gaussian-like sensor noise (sum of 3 uniforms)
      const nY = (rng() + rng() + rng() - 1.5) * 0.095;
      const nCr = (rng() - 0.5) * 0.045;
      const nCb = (rng() - 0.5) * 0.045;
      return [r + nY + nCr, g + nY, b + nY + nCb];
    },
    804
  );
}

function makeHighKeySnowClouds(): Uint8ClampedArray {
  return buildScene(
    W,
    H,
    (x, y) => {
      const u = x / (W - 1);
      const v = y / (H - 1);
      if (v < 0.78) {
        // Bright high-key snow & sunlit clouds (0.78..0.95, zero pre-clipped highlights)
        const lum = 0.78 + 0.15 * (0.6 * u + 0.4 * (1 - v));
        return [lum * 0.97, lum * 0.99, Math.min(0.96, lum * 1.02)];
      }
      // Pale sunlit snowdrift shadow along bottom edge
      const lum = 0.54 + 0.14 * u;
      return [lum * 0.95, lum * 0.98, lum * 1.04];
    },
    805
  );
}

function makeNeutralStudioGrayChart(): Uint8ClampedArray {
  return buildScene(
    W,
    H,
    (x) => {
      const patch = Math.min(15, Math.floor((x / W) * 16));
      const g = (24 + patch * 13.5) / 255;
      return [g, g, g];
    },
    806
  );
}

function makeNearMonochromeJpegWithChromaNoise(): Uint8ClampedArray {
  return buildScene(
    W,
    H,
    (x, y, rng) => {
      const u = x / (W - 1);
      const v = y / (H - 1);
      const g = 0.12 + 0.74 * (0.65 * u + 0.35 * v);
      // Tiny +/-2 LSB YCbCr chroma quantization noise typical of JPEG B&W
      const c1 = (rng() - 0.5) * (4 / 255);
      const c2 = (rng() - 0.5) * (4 / 255);
      return [g + c1, g, g + c2];
    },
    807
  );
}

describe("v0.80.2 — Zero Auto-Polish Image Damage (Black-Crush Guard, High-ISO Floor & Skin Protection)", () => {
  it("1. Low-key starry night (balanced & vivid): newly crushed blacks <= 1.5% and dark-scene bounds hold", () => {
    const night = makeLowKeyStarryNight();
    const baseStats = measureClipAndCrush(night);
    expect(baseStats.blackAny).toBe(0);

    for (const look of ["balanced", "vivid"] as const) {
      const { deep, edits, dst } = runAutoPolishLook(night, W, H, look);
      expect(deep.scene).toBe("night");

      const outStats = measureClipAndCrush(dst);
      const newBlackChan = outStats.blackChan - baseStats.blackChan;
      const newBlackAny = outStats.blackAny - baseStats.blackAny;
      const newBlackLuma = outStats.blackLuma - baseStats.blackLuma;
      const newWhiteAny = outStats.whiteAny - baseStats.whiteAny;

      expect(newBlackChan, `${look} starry night crushed channels`).toBeLessThanOrEqual(0.015);
      expect(newBlackAny, `${look} starry night crushed any-channel`).toBeLessThanOrEqual(0.015);
      expect(newBlackLuma, `${look} starry night crushed luma`).toBeLessThanOrEqual(0.015);
      expect(newWhiteAny, `${look} starry night blown highlights`).toBeLessThanOrEqual(0.010);

      // Even without rgba projection, dark-scene shaping never forces negative blacks or aggressive contrast
      const noRgbaEdits = shapeInboxLookEdits(deep, look);
      expect(noRgbaEdits.blacks).toBeGreaterThanOrEqual(0);
      expect(noRgbaEdits.curveDarks).toBe(0);
      expect(noRgbaEdits.contrast).toBeLessThanOrEqual(look === "balanced" ? 14 : 18);
      expect(edits.blacks).toBeGreaterThanOrEqual(0);
    }
  });

  it("2. Warm portrait skin (balanced & vivid): hue shift < 3.0 deg and chroma boost < 18%", () => {
    const portrait = makeWarmPortraitSkin();
    const srcSkin = measureSkinHueAndChroma(portrait, W, H);

    for (const look of ["balanced", "vivid"] as const) {
      const { deep, edits, dst } = runAutoPolishLook(portrait, W, H, look);
      expect(deep.metrics.skinFraction).toBeGreaterThan(0.14);

      // Verify skin-tone parameter caps (v2 Vibrance provides 72% native skin-hue protection)
      if (look === "balanced") {
        expect(edits.contrast).toBeLessThanOrEqual(22);
        expect(edits.blacks).toBeGreaterThanOrEqual(-15);
        expect(edits.vibrance).toBeLessThanOrEqual(22);
        expect(edits.saturation).toBeLessThanOrEqual(0);
      } else {
        expect(edits.contrast).toBeLessThanOrEqual(28);
        expect(edits.blacks).toBeGreaterThanOrEqual(-20);
        expect(edits.vibrance).toBeLessThanOrEqual(26);
        expect(edits.saturation).toBeLessThanOrEqual(2);
      }
      expect(edits.dehaze).toBe(0);
      expect(edits.clarity).toBeLessThanOrEqual(3);

      const outSkin = measureSkinHueAndChroma(dst, W, H);
      const hueShiftDeg = Math.abs(outSkin.hueDeg - srcSkin.hueDeg);
      const chromaBoostFrac = (outSkin.chroma - srcSkin.chroma) / Math.max(1e-6, srcSkin.chroma);

      expect(hueShiftDeg, `${look} skin hue shift (${hueShiftDeg.toFixed(2)}°)`).toBeLessThan(3.0);
      expect(
        chromaBoostFrac,
        `${look} skin chroma shift (${(chromaBoostFrac * 100).toFixed(1)}%)`
      ).toBeLessThan(0.18);
    }
  });

  it("3. Already-vivid sunset (balanced & vivid): newly crushed blacks <= 2.0% and blown highlights <= 1.0%", () => {
    const sunset = makeAlreadyVividSunset();
    const baseStats = measureClipAndCrush(sunset);

    for (const look of ["balanced", "vivid"] as const) {
      const { deep, dst } = runAutoPolishLook(sunset, W, H, look);
      expect(deep.scene).toBe("sunset");

      const outStats = measureClipAndCrush(dst);
      const newBlackChan = outStats.blackChan - baseStats.blackChan;
      const newBlackAny = outStats.blackAny - baseStats.blackAny;
      const newBlackLuma = outStats.blackLuma - baseStats.blackLuma;
      const newWhiteAny = outStats.whiteAny - baseStats.whiteAny;

      expect(newBlackChan, `${look} sunset crushed channels`).toBeLessThanOrEqual(0.02);
      expect(newBlackAny, `${look} sunset crushed any-channel`).toBeLessThanOrEqual(0.02);
      expect(newBlackLuma, `${look} sunset crushed luma`).toBeLessThanOrEqual(0.02);
      expect(newWhiteAny, `${look} sunset blown highlights`).toBeLessThanOrEqual(0.01);
    }
  });

  it("4. High-ISO 12800 dim interior downscaled to 160px (balanced & vivid): EXIF noise floor caps full-res shadow noise amplification <= 1.18x", () => {
    const fullW = 640;
    const fullH = 480;
    const fullRes = makeHighIso12800DimInterior(fullW, fullH);
    const downscaled160 = boxDownscale(fullRes, fullW, fullH, W, H);

    // Confirm downscale hides sensor noise (the exact root cause we are fixing!)
    const rawSmallMetrics = analyzeSceneMetrics(downscaled160, W, H);
    expect(rawSmallMetrics.estimatedNoise).toBeLessThan(0.025);
    expect(computeIsoNoiseFloor(12800)).toBeGreaterThanOrEqual(0.052);
    expect(computeIsoNoiseFloor(6400)).toBeGreaterThanOrEqual(0.052);
    expect(computeIsoNoiseFloor(3200)).toBeGreaterThanOrEqual(0.038);
    expect(computeIsoNoiseFloor(1600)).toBeGreaterThanOrEqual(0.028);
    expect(computeIsoNoiseFloor(400)).toBe(0);

    const srcShadowNoise = measureRegionLumaNoiseStd(fullRes, fullW, fullH, 0.58, 0.96);
    expect(srcShadowNoise).toBeGreaterThan(4.0);

    for (const look of ["balanced", "vivid"] as const) {
      const baseStyle: AutoStyle = look;
      const deep = computeDeepAutoEnhance(
        downscaled160,
        W,
        H,
        createDefaultEditSettings(),
        baseStyle,
        1.0,
        { exifIso: 12800 }
      );
      expect(deep.scene).not.toBe("night");
      expect(deep.metrics.estimatedNoise).toBeGreaterThanOrEqual(0.052);

      const edits = shapeInboxLookEdits(deep, look, downscaled160, W, H, 12800);
      expect(edits.clarity).toBe(0);
      expect(edits.dehaze).toBe(0);
      expect(edits.blacks).toBeGreaterThanOrEqual(0);

      // Apply the 160px-derived edits to the FULL-RES 640x480 noisy frame
      const renderedFull = new Uint8ClampedArray(fullRes.length);
      applyFullPipelineToRgba(fullRes, fullW, fullH, renderedFull, fullW, fullH, edits);
      const outShadowNoise = measureRegionLumaNoiseStd(renderedFull, fullW, fullH, 0.58, 0.96);
      const amplification = outShadowNoise / srcShadowNoise;

      expect(
        amplification,
        `${look} ISO 12800 shadow noise amplification (${amplification.toFixed(3)}x)`
      ).toBeLessThanOrEqual(1.18);
    }
  });

  it("5. High-key snow / clouds (balanced & vivid): 0% newly blown highlights", () => {
    const snow = makeHighKeySnowClouds();
    const baseStats = measureClipAndCrush(snow);
    expect(baseStats.whiteAny).toBe(0);

    for (const look of ["balanced", "vivid"] as const) {
      const { dst } = runAutoPolishLook(snow, W, H, look);
      const outStats = measureClipAndCrush(dst);
      expect(outStats.whiteAny - baseStats.whiteAny, `${look} snow blown any-channel`).toBe(0);
      expect(outStats.whiteChan - baseStats.whiteChan, `${look} snow blown channels`).toBe(0);
      expect(outStats.whiteLuma - baseStats.whiteLuma, `${look} snow blown luma`).toBe(0);
    }
  });

  it("6. Neutral studio gray chart & near-monochrome JPEG B&W: 0 color cast added and clarity <= 4", () => {
    const grayChart = makeNeutralStudioGrayChart();
    for (const { key: look } of INBOX_AUTO_LOOKS) {
      const { deep, edits, dst } = runAutoPolishLook(grayChart, W, H, look);
      expect(deep.scene).toBe("monochrome");
      expect(edits.temperature, `${look} temp`).toBe(0);
      expect(edits.tint, `${look} tint`).toBe(0);
      expect(edits.vibrance, `${look} vib`).toBe(0);
      expect(edits.saturation, `${look} sat`).toBe(0);
      expect(edits.clarity, `${look} clarity`).toBeLessThanOrEqual(4);

      let maxCast = 0;
      for (let i = 0; i < dst.length; i += 4) {
        const spread =
          Math.max(dst[i], dst[i + 1], dst[i + 2]) - Math.min(dst[i], dst[i + 1], dst[i + 2]);
        if (spread > maxCast) maxCast = spread;
      }
      expect(maxCast, `${look} gray chart color cast`).toBe(0);
    }

    // Near-monochrome JPEG with +/-2 LSB YCbCr chroma noise
    const jpegBw = makeNearMonochromeJpegWithChromaNoise();
    let srcMaxSpread = 0;
    let srcSpreadSum = 0;
    const px = jpegBw.length >> 2;
    for (let i = 0; i < jpegBw.length; i += 4) {
      const s =
        Math.max(jpegBw[i], jpegBw[i + 1], jpegBw[i + 2]) -
        Math.min(jpegBw[i], jpegBw[i + 1], jpegBw[i + 2]);
      if (s > srcMaxSpread) srcMaxSpread = s;
      srcSpreadSum += s;
    }
    const srcMeanSpread = srcSpreadSum / px;

    for (const look of ["balanced", "vivid", "natural", "filmic"] as const) {
      const { deep, edits, dst } = runAutoPolishLook(jpegBw, W, H, look);
      expect(deep.scene, `${look} near-mono scene`).toBe("monochrome");
      expect(edits.temperature).toBe(0);
      expect(edits.tint).toBe(0);
      expect(edits.vibrance).toBe(0);
      expect(edits.saturation).toBe(0);
      expect(edits.clarity).toBeLessThanOrEqual(4);

      let outMaxSpread = 0;
      let outSpreadSum = 0;
      for (let i = 0; i < dst.length; i += 4) {
        const s =
          Math.max(dst[i], dst[i + 1], dst[i + 2]) - Math.min(dst[i], dst[i + 1], dst[i + 2]);
        if (s > outMaxSpread) outMaxSpread = s;
        outSpreadSum += s;
      }
      const outMeanSpread = outSpreadSum / px;
      expect(outMeanSpread, `${look} near-mono JPEG mean chroma spread`).toBeLessThanOrEqual(
        srcMeanSpread * 1.28
      );
      expect(outMaxSpread, `${look} near-mono JPEG max chroma spread`).toBeLessThanOrEqual(
        srcMaxSpread + 2
      );
    }
  });
});
