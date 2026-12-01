import { describe, expect, it } from "vitest";
import {
  applyOutputSharpeningRgba,
  resolveOutputSharpenParams,
} from "../outputSharpen";
import * as masteryMath from "../masteryMath";
import * as spotHealMath from "../spotHealMath";
import * as dkPresetCodec from "../dkPresetCodec";
import {
  OutputSharpenAmount,
  OutputSharpenTarget,
} from "../../types/darkknight";

function lanczos3(x: number): number {
  const ax = Math.abs(x);
  if (ax < 1e-8) return 1;
  if (ax >= 3) return 0;
  const px = Math.PI * ax;
  return (Math.sin(px) / px) * (Math.sin(px / 3) / (px / 3));
}

function buildDownscaledStepEdge(
  outW: number,
  outH: number,
  lowVal = 48,
  highVal = 208
): Uint8ClampedArray {
  // 2x source sharp step edge at center, downscaled 2x with a 1D Lanczos-3 filter
  const srcW = outW * 2;
  const srcRow = new Float32Array(srcW);
  for (let x = 0; x < srcW; x++) {
    srcRow[x] = x < srcW / 2 ? lowVal : highVal;
  }

  const dstRow = new Uint8Array(outW);
  for (let x = 0; x < outW; x++) {
    const center = (x + 0.5) * 2 - 0.5;
    let sum = 0;
    let wSum = 0;
    for (let sx = Math.floor(center) - 6; sx <= Math.ceil(center) + 6; sx++) {
      const clamped = Math.max(0, Math.min(srcW - 1, sx));
      const w = lanczos3((sx - center) / 2);
      sum += srcRow[clamped] * w;
      wSum += w;
    }
    dstRow[x] = Math.max(0, Math.min(255, Math.round(sum / wSum)));
  }

  const rgba = new Uint8ClampedArray(outW * outH * 4);
  for (let y = 0; y < outH; y++) {
    for (let x = 0; x < outW; x++) {
      const idx = (y * outW + x) * 4;
      const v = dstRow[x];
      rgba[idx] = v;
      rgba[idx + 1] = v;
      rgba[idx + 2] = v;
      rgba[idx + 3] = 255;
    }
  }
  return rgba;
}

function maxHorizontalEdgeGradient(
  rgba: Uint8ClampedArray,
  w: number,
  h: number
): number {
  const row = Math.floor(h / 2);
  let maxGrad = 0;
  for (let x = 1; x < w - 1; x++) {
    const a = rgba[(row * w + x - 1) * 4];
    const b = rgba[(row * w + x) * 4];
    maxGrad = Math.max(maxGrad, Math.abs(b - a));
  }
  return maxGrad;
}

function maxHaloOvershoot(
  before: Uint8ClampedArray,
  after: Uint8ClampedArray,
  w: number,
  h: number
): number {
  let maxOver = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let localMin = 255;
      let localMax = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const cy = Math.max(0, Math.min(h - 1, y + dy));
        for (let dx = -1; dx <= 1; dx++) {
          const cx = Math.max(0, Math.min(w - 1, x + dx));
          const v = before[(cy * w + cx) * 4];
          if (v < localMin) localMin = v;
          if (v > localMax) localMax = v;
        }
      }
      const outV = after[(y * w + x) * 4];
      if (outV > localMax) maxOver = Math.max(maxOver, outV - localMax);
      if (outV < localMin) maxOver = Math.max(maxOver, localMin - outV);
    }
  }
  return maxOver;
}

describe("ARCH-052: Smart Post-Resize Output Sharpening (AC-D12.2)", () => {
  it("recovers >= 12% perpendicular edge acutance on a 2x downscaled step edge with <= 2/255 halo overshoot", () => {
    const w = 32;
    const h = 16;
    const base = buildDownscaledStepEdge(w, h, 48, 208);
    // Slightly soften transition by 1 Gaussian blur to simulate realistic multi-tap resize roll-off
    const soft = new Uint8ClampedArray(base);
    for (let y = 0; y < h; y++) {
      for (let x = 1; x < w - 1; x++) {
        const i = (y * w + x) * 4;
        const v = Math.round(
          (base[i - 4] + base[i] * 2 + base[i + 4]) / 4
        );
        soft[i] = v;
        soft[i + 1] = v;
        soft[i + 2] = v;
      }
    }
    const snapshot = new Uint8ClampedArray(soft);

    const sharpened = applyOutputSharpeningRgba(soft, w, h, {
      enabled: true,
      target: "screen",
      amount: "standard",
    });

    // Source buffer must never be mutated
    expect(soft).toEqual(snapshot);

    const beforeGrad = maxHorizontalEdgeGradient(soft, w, h);
    const afterGrad = maxHorizontalEdgeGradient(sharpened, w, h);
    const recoveryRatio = (afterGrad - beforeGrad) / beforeGrad;

    expect(recoveryRatio).toBeGreaterThanOrEqual(0.12);
    expect(maxHaloOvershoot(soft, sharpened, w, h)).toBeLessThanOrEqual(2);
  });

  it("returns an exact unmodified copy when disabled, null, or smaller than 3x3", () => {
    const src = buildDownscaledStepEdge(16, 12, 40, 210);
    const off = applyOutputSharpeningRgba(src, 16, 12, {
      enabled: false,
      target: "matte",
      amount: "high",
    });
    expect(off).not.toBe(src);
    expect(Array.from(off)).toEqual(Array.from(src));

    const omitted = applyOutputSharpeningRgba(src, 16, 12, null);
    expect(Array.from(omitted)).toEqual(Array.from(src));

    const tiny = new Uint8ClampedArray(2 * 2 * 4).fill(128);
    const tinyOut = applyOutputSharpeningRgba(tiny, 2, 2, {
      enabled: true,
      target: "screen",
      amount: "high",
    });
    expect(Array.from(tinyOut)).toEqual(Array.from(tiny));
  });

  it("keeps all 9 target x amount combinations halo-bounded (<= 2/255) and preserves alpha", () => {
    const w = 24;
    const h = 16;
    const src = buildDownscaledStepEdge(w, h, 45, 210);
    for (let i = 3; i < src.length; i += 4) src[i] = 200;

    const targets: OutputSharpenTarget[] = ["screen", "glossy", "matte"];
    const amounts: OutputSharpenAmount[] = ["low", "standard", "high"];

    for (const target of targets) {
      let prevGain = 0;
      for (const amount of amounts) {
        const params = resolveOutputSharpenParams({ enabled: true, target, amount });
        expect(params.gain).toBeGreaterThan(prevGain);
        expect(params.blurPasses).toBe(target === "matte" ? 2 : 1);
        prevGain = params.gain;

        const out = applyOutputSharpeningRgba(src, w, h, {
          enabled: true,
          target,
          amount,
        });
        expect(out.length).toBe(src.length);
        expect(maxHaloOvershoot(src, out, w, h)).toBeLessThanOrEqual(2);
        for (let i = 3; i < out.length; i += 4) {
          expect(out[i]).toBe(200);
        }
      }
    }
  });
});

describe("ARCH-053: masteryMath.ts Split & Re-Export Integrity", () => {
  it("preserves 100% symbol re-exports from spotHealMath.ts and dkPresetCodec.ts", () => {
    expect(masteryMath.computeAutoSpotSource).toBe(spotHealMath.computeAutoSpotSource);
    expect(masteryMath.computeSpotFeatherAlpha).toBe(spotHealMath.computeSpotFeatherAlpha);
    expect(masteryMath.blendSpotPixel).toBe(spotHealMath.blendSpotPixel);
    expect(masteryMath.applySpotsToImageBuffer).toBe(spotHealMath.applySpotsToImageBuffer);
    expect(masteryMath.validateDkPresetJson).toBe(dkPresetCodec.validateDkPresetJson);
    expect(masteryMath.serializeDkPreset).toBe(dkPresetCodec.serializeDkPreset);
  });

  it("runs spot heal buffer processing and .dkpreset roundtrip identically through masteryMath", () => {
    const w = 32;
    const h = 32;
    const buf = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      buf[i * 4] = 180;
      buf[i * 4 + 1] = 180;
      buf[i * 4 + 2] = 180;
      buf[i * 4 + 3] = 255;
    }
    // Paint a dark blemish at center (16, 16)
    const centerIdx = (16 * w + 16) * 4;
    buf[centerIdx] = 20;
    buf[centerIdx + 1] = 20;
    buf[centerIdx + 2] = 20;

    const autoSrc = masteryMath.computeAutoSpotSource(0.5, 0.5, 0.04);
    const healed = masteryMath.applySpotsToImageBuffer(buf, w, h, [
      {
        id: "spot-1",
        targetX: 0.5,
        targetY: 0.5,
        sourceX: autoSrc.sourceX,
        sourceY: autoSrc.sourceY,
        radius: 0.04,
        feather: 40,
        opacity: 100,
        mode: "heal",
      },
    ]);
    expect(healed[centerIdx]).toBeGreaterThan(150);

    const json = masteryMath.serializeDkPreset("Studio Matte", "User", {
      exposure: 0.35,
      contrast: 12,
    });
    const parsed = masteryMath.validateDkPresetJson(json);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.preset.name).toBe("Studio Matte");
      expect(parsed.preset.edits).toEqual({ exposure: 0.35, contrast: 12 });
    }
    expect(masteryMath.validateDkPresetJson("{bad json").ok).toBe(false);
  });
});
