import { describe, expect, it } from "vitest";
import {
  DEFAULT_NIGHT_DENOISE_SLICE,
  DEFAULT_SUPER_RES_OPTIONS,
  NIGHT_DENOISE_PRESET,
  clampNightDenoiseSlice,
  clampSuperResolutionOptions,
  computeSuperResOutputDimensions,
  formatSuperResDimensions,
} from "../../types/enhanceTypes";
import {
  applyMultiScaleNightDenoise,
  runSuperResolution,
  upscaleImageRgba,
  validateOnnxModelBuffer,
} from "../superResEngine";

/** Deterministic PRNG (Mulberry32) so tests are 100% reproducible. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Reference plain bilinear upscaler for IBP & sharpness benchmarking. */
function bilinearUpscaleRgba(
  src: Uint8ClampedArray,
  inW: number,
  inH: number,
  scale: number
): Uint8ClampedArray {
  const outW = inW * scale;
  const outH = inH * scale;
  const out = new Uint8ClampedArray(outW * outH * 4);
  for (let y = 0; y < outH; y++) {
    const gy = (y + 0.5) / scale - 0.5;
    const y0 = Math.max(0, Math.min(inH - 1, Math.floor(gy)));
    const y1 = Math.max(0, Math.min(inH - 1, y0 + 1));
    const ty = Math.max(0, Math.min(1, gy - y0));
    for (let x = 0; x < outW; x++) {
      const gx = (x + 0.5) / scale - 0.5;
      const x0 = Math.max(0, Math.min(inW - 1, Math.floor(gx)));
      const x1 = Math.max(0, Math.min(inW - 1, x0 + 1));
      const tx = Math.max(0, Math.min(1, gx - x0));
      const i00 = (y0 * inW + x0) << 2;
      const i10 = (y0 * inW + x1) << 2;
      const i01 = (y1 * inW + x0) << 2;
      const i11 = (y1 * inW + x1) << 2;
      const dst = (y * outW + x) << 2;
      for (let c = 0; c < 4; c++) {
        const top = src[i00 + c] + (src[i10 + c] - src[i00 + c]) * tx;
        const bot = src[i01 + c] + (src[i11 + c] - src[i01 + c]) * tx;
        out[dst + c] = Math.round(top + (bot - top) * ty);
      }
    }
  }
  return out;
}

/** Area-average downsample for computing IBP reconstruction MSE against source. */
function areaDownsampleMse(
  hi: Uint8ClampedArray,
  src: Uint8ClampedArray,
  srcW: number,
  srcH: number,
  scale: number
): number {
  const outW = srcW * scale;
  let sse = 0;
  let count = 0;
  for (let y = 0; y < srcH; y++) {
    for (let x = 0; x < srcW; x++) {
      for (let c = 0; c < 3; c++) {
        let sum = 0;
        for (let dy = 0; dy < scale; dy++) {
          for (let dx = 0; dx < scale; dx++) {
            const idx = ((y * scale + dy) * outW + (x * scale + dx)) << 2;
            sum += hi[idx + c];
          }
        }
        const avg = sum / (scale * scale);
        const orig = src[((y * srcW + x) << 2) + c];
        const diff = avg - orig;
        sse += diff * diff;
        count++;
      }
    }
  }
  return sse / count;
}

/** Protobuf varint encoder for building valid ONNX ModelProto fixtures. */
function encodeVarint(value: number): number[] {
  const out: number[] = [];
  let v = value >>> 0;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v);
  return out;
}

function encodeStringField(fieldNum: number, str: string): number[] {
  const bytes = Array.from(new TextEncoder().encode(str));
  return [...encodeVarint((fieldNum << 3) | 2), ...encodeVarint(bytes.length), ...bytes];
}

function buildValidOnnxModelBytes(opts?: {
  irVersion?: number;
  producerName?: string;
  producerVersion?: string;
  domain?: string;
  graphName?: string;
  declaredGraphLen?: number;
}): Uint8Array {
  const ir = opts?.irVersion ?? 8;
  const bytes: number[] = [];
  // Field 1: ir_version (varint)
  bytes.push((1 << 3) | 0, ...encodeVarint(ir));
  if (opts?.producerName !== undefined) {
    bytes.push(...encodeStringField(2, opts.producerName));
  }
  if (opts?.producerVersion !== undefined) {
    bytes.push(...encodeStringField(3, opts.producerVersion));
  }
  if (opts?.domain !== undefined) {
    bytes.push(...encodeStringField(4, opts.domain));
  }
  // Field 7: GraphProto containing field 2 (name)
  const graphBody = encodeStringField(2, opts?.graphName ?? "RealESRGAN_x4plus");
  bytes.push(
    (7 << 3) | 2,
    ...encodeVarint(opts?.declaredGraphLen ?? graphBody.length),
    ...graphBody
  );
  return new Uint8Array(bytes);
}

describe("enhanceTypes defaults, clamping & resolution readouts", () => {
  it("exports frozen Section 3 & 4.3 defaults and Night Denoise preset", () => {
    expect(DEFAULT_SUPER_RES_OPTIONS).toEqual({
      scale: 2,
      denoiseStrength: 25,
      sharpenStrength: 55,
      onnxModelPath: null,
    });
    expect(DEFAULT_NIGHT_DENOISE_SLICE).toEqual({
      nrLuminance: 0,
      nrColor: 0,
      nrDetail: 50,
      nrSmoothness: 50,
      nrNightMode: false,
    });
    expect(NIGHT_DENOISE_PRESET).toEqual({
      nrNightMode: true,
      nrLuminance: 65,
      nrColor: 80,
      nrDetail: 60,
      nrSmoothness: 75,
    });
  });

  it("clamps invalid SuperResolutionOptions and NightDenoiseSlice inputs cleanly", () => {
    expect(
      clampSuperResolutionOptions({
        scale: 3 as unknown as 2,
        denoiseStrength: -40,
        sharpenStrength: 180,
        onnxModelPath: "   ",
      })
    ).toEqual({
      scale: 2,
      denoiseStrength: 0,
      sharpenStrength: 100,
      onnxModelPath: null,
    });

    expect(
      clampNightDenoiseSlice({
        nrLuminance: Number.NaN,
        nrColor: 120,
        nrDetail: undefined,
        nrSmoothness: -5,
        nrNightMode: true,
      })
    ).toEqual({
      nrLuminance: 0,
      nrColor: 100,
      nrDetail: 50,
      nrSmoothness: 0,
      nrNightMode: true,
    });
  });

  it("computes exact 2× and 4× output dimensions and MP formatting", () => {
    const d2 = computeSuperResOutputDimensions(1200, 800, 2);
    expect(d2.outWidth).toBe(2400);
    expect(d2.outHeight).toBe(1600);
    expect(d2.capped).toBe(false);
    expect(formatSuperResDimensions(1200, 800, 2)).toBe(
      "1200 × 800 → 2400 × 1600 px (3.8 MP)"
    );

    const d4 = computeSuperResOutputDimensions(1200, 800, 4);
    expect(d4.outWidth).toBe(4800);
    expect(d4.outHeight).toBe(3200);
    expect(formatSuperResDimensions(1200, 800, 4)).toBe(
      "1200 × 800 → 4800 × 3200 px (15.4 MP)"
    );

    const capped = computeSuperResOutputDimensions(2000, 1000, 4, 3200);
    expect(capped.outWidth).toBe(3200);
    expect(capped.outHeight).toBe(1600);
    expect(capped.capped).toBe(true);
  });
});

describe("superResEngine — 2× & 4× Catmull-Rom + IBP + Sobel Detail Synthesis", () => {
  it("produces exact 2× dimensions and preserves alpha without mutating source", () => {
    const w = 32;
    const h = 24;
    const src = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      src[i * 4] = 80;
      src[i * 4 + 1] = 120;
      src[i * 4 + 2] = 160;
      src[i * 4 + 3] = 200;
    }
    const snapshot = new Uint8ClampedArray(src);

    const res = upscaleImageRgba(src, w, h, {
      scale: 2,
      denoiseStrength: 0,
      sharpenStrength: 55,
    });

    expect(res.width).toBe(64);
    expect(res.height).toBe(48);
    expect(res.rgba.length).toBe(64 * 48 * 4);
    expect(res.scale).toBe(2);
    expect(res.engineUsed).toBe("edge-ibp");
    expect(src).toEqual(snapshot);
    expect(res.rgba[3]).toBe(200);
    expect(res.rgba[res.rgba.length - 1]).toBe(200);
  });

  it("produces exact 4× dimensions via runSuperResolution alias", () => {
    const w = 20;
    const h = 16;
    const src = new Uint8ClampedArray(w * h * 4).fill(128);
    const res = runSuperResolution(src, w, h, {
      scale: 4,
      denoiseStrength: 0,
      sharpenStrength: 40,
    });
    expect(res.width).toBe(80);
    expect(res.height).toBe(64);
    expect(res.rgba.length).toBe(80 * 64 * 4);
    expect(res.scale).toBe(4);
  });

  it("keeps a perfectly flat uniform region artifact-free with zero DC drift", () => {
    const w = 24;
    const h = 24;
    const src = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      src[i * 4] = 96;
      src[i * 4 + 1] = 112;
      src[i * 4 + 2] = 144;
      src[i * 4 + 3] = 255;
    }
    const res = upscaleImageRgba(src, w, h, {
      scale: 2,
      denoiseStrength: 25,
      sharpenStrength: 80,
    });
    for (let i = 0; i < res.width * res.height; i++) {
      expect(Math.abs(res.rgba[i * 4] - 96)).toBeLessThanOrEqual(1);
      expect(Math.abs(res.rgba[i * 4 + 1] - 112)).toBeLessThanOrEqual(1);
      expect(Math.abs(res.rgba[i * 4 + 2] - 144)).toBeLessThanOrEqual(1);
    }
  });

  it("IBP achieves substantially lower downsampled reconstruction MSE than plain bilinear", () => {
    const w = 32;
    const h = 32;
    const src = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = (y * w + x) << 2;
        // High-frequency architectural stripe & checkerboard detail
        const stripe = ((x >> 1) + (y >> 1)) % 2 === 0 ? 210 : 42;
        const diag = Math.abs(x - y) < 3 ? 235 : stripe;
        src[idx] = diag;
        src[idx + 1] = Math.round(diag * 0.9);
        src[idx + 2] = Math.round(diag * 0.8);
        src[idx + 3] = 255;
      }
    }

    const bilinear = bilinearUpscaleRgba(src, w, h, 2);
    const ibp = upscaleImageRgba(src, w, h, {
      scale: 2,
      denoiseStrength: 0,
      sharpenStrength: 0,
    });

    const mseBilinear = areaDownsampleMse(bilinear, src, w, h, 2);
    const mseIbp = areaDownsampleMse(ibp.rgba, src, w, h, 2);

    expect(mseIbp).toBeLessThan(mseBilinear * 0.45);
  });

  it("Sobel edge-guided synthesis sharpens a step edge over bilinear without clipping halos", () => {
    const w = 24;
    const h = 24;
    const src = new Uint8ClampedArray(w * h * 4);
    const lowVal = 40;
    const highVal = 215;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = (y * w + x) << 2;
        const v = x < w / 2 ? lowVal : highVal;
        src[idx] = v;
        src[idx + 1] = v;
        src[idx + 2] = v;
        src[idx + 3] = 255;
      }
    }

    const bilinear = bilinearUpscaleRgba(src, w, h, 2);
    const enhanced = upscaleImageRgba(src, w, h, {
      scale: 2,
      denoiseStrength: 0,
      sharpenStrength: 70,
    });

    // Measure peak horizontal gradient across the central step edge
    const midY = enhanced.height >> 1;
    let maxGradBilinear = 0;
    let maxGradEnhanced = 0;
    let minValEnhanced = 255;
    let maxValEnhanced = 0;

    for (let x = 1; x < enhanced.width - 1; x++) {
      const iL = (midY * enhanced.width + (x - 1)) << 2;
      const iC = (midY * enhanced.width + x) << 2;
      const iR = (midY * enhanced.width + (x + 1)) << 2;
      maxGradBilinear = Math.max(
        maxGradBilinear,
        Math.abs(bilinear[iR] - bilinear[iL])
      );
      maxGradEnhanced = Math.max(
        maxGradEnhanced,
        Math.abs(enhanced.rgba[iR] - enhanced.rgba[iL])
      );
      minValEnhanced = Math.min(minValEnhanced, enhanced.rgba[iC]);
      maxValEnhanced = Math.max(maxValEnhanced, enhanced.rgba[iC]);
    }

    // Sharper edge transition than bilinear
    expect(maxGradEnhanced).toBeGreaterThan(maxGradBilinear);
    // Halo-free: bounded overshoot well inside [lowVal - 18, highVal + 18]
    expect(minValEnhanced).toBeGreaterThanOrEqual(lowVal - 18);
    expect(maxValEnhanced).toBeLessThanOrEqual(highVal + 18);
  });

  it("does not amplify tiny flat-region micro-noise during Sobel detail synthesis", () => {
    const w = 24;
    const h = 24;
    const rng = mulberry32(42);
    const src = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      const jitter = Math.round((rng() - 0.5) * 4); // ±2 levels (below 0.03 gradient threshold)
      const v = 100 + jitter;
      src[i * 4] = v;
      src[i * 4 + 1] = v;
      src[i * 4 + 2] = v;
      src[i * 4 + 3] = 255;
    }

    const noSharpen = upscaleImageRgba(src, w, h, {
      scale: 2,
      denoiseStrength: 0,
      sharpenStrength: 0,
    });
    const highSharpen = upscaleImageRgba(src, w, h, {
      scale: 2,
      denoiseStrength: 0,
      sharpenStrength: 100,
    });

    let maxDiff = 0;
    for (let i = 0; i < noSharpen.rgba.length; i += 4) {
      maxDiff = Math.max(maxDiff, Math.abs(highSharpen.rgba[i] - noSharpen.rgba[i]));
    }
    expect(maxDiff).toBeLessThanOrEqual(1);
  });

  it("pre-upscale denoise suppresses chroma speckle before upscaling and surfaces ONNX notice", () => {
    const w = 24;
    const h = 24;
    const rng = mulberry32(77);
    const src = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      const base = 52;
      src[i * 4] = Math.max(0, Math.min(255, base + Math.round((rng() - 0.5) * 60)));
      src[i * 4 + 1] = base;
      src[i * 4 + 2] = Math.max(0, Math.min(255, base + Math.round((rng() - 0.5) * 60)));
      src[i * 4 + 3] = 255;
    }

    const rawUp = upscaleImageRgba(src, w, h, {
      scale: 2,
      denoiseStrength: 0,
      sharpenStrength: 20,
    });
    const cleanUp = upscaleImageRgba(src, w, h, {
      scale: 2,
      denoiseStrength: 80,
      sharpenStrength: 20,
      onnxModelPath: "RealESRGAN_x2plus.onnx",
    });

    const rbSpread = (buf: Uint8ClampedArray) => {
      let sum = 0;
      const n = buf.length / 4;
      for (let i = 0; i < buf.length; i += 4) {
        sum += Math.abs(buf[i] - buf[i + 2]);
      }
      return sum / n;
    };

    expect(rbSpread(cleanUp.rgba)).toBeLessThan(rbSpread(rawUp.rgba) * 0.65);
    expect(cleanUp.onnxNotice).toBe("ONNX validated — using built-in Edge-IBP runtime");
  });
});

describe("validateOnnxModelBuffer — ONNX ModelProto protobuf header validation", () => {
  it("validates a well-formed ONNX ModelProto header and extracts metadata", () => {
    const bytes = buildValidOnnxModelBytes({
      irVersion: 8,
      producerName: "pytorch",
      producerVersion: "2.4.0",
      domain: "ai.onnx",
      graphName: "RealESRGAN_x4plus",
    });

    const info = validateOnnxModelBuffer(bytes, "RealESRGAN_x4plus.onnx");
    expect(info.valid).toBe(true);
    expect(info.irVersion).toBe(8);
    expect(info.producerName).toBe("pytorch");
    expect(info.producerVersion).toBe("2.4.0");
    expect(info.domain).toBe("ai.onnx");
    expect(info.graphName).toBe("RealESRGAN_x4plus");
    expect(info.error).toBeNull();
    expect(info.notice).toContain("ONNX validated");
  });

  it("validates a header slice of a large ONNX file whose GraphProto exceeds the slice", () => {
    const bytes = buildValidOnnxModelBytes({
      irVersion: 9,
      producerName: "onnx.exporter",
      graphName: "SwinIR_Large_x4",
      declaredGraphLen: 64_000_000, // 64 MB weight graph truncated to header slice
    });

    const info = validateOnnxModelBuffer(bytes.buffer, "SwinIR_x4.onnx");
    expect(info.valid).toBe(true);
    expect(info.irVersion).toBe(9);
    expect(info.graphName).toBe("SwinIR_Large_x4");
  });

  it("rejects non-.onnx filenames and empty buffers cleanly", () => {
    const validBytes = buildValidOnnxModelBytes();
    const wrongExt = validateOnnxModelBuffer(validBytes, "model.pt");
    expect(wrongExt.valid).toBe(false);
    expect(wrongExt.error).toMatch(/\.onnx/i);

    const empty = validateOnnxModelBuffer(new Uint8Array(2), "empty.onnx");
    expect(empty.valid).toBe(false);
    expect(empty.error).toMatch(/empty|truncated/i);
  });

  it("rejects PNG, JPEG, ZIP, and JSON files masquerading as .onnx", () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const jpg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    const zip = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]);
    const json = new TextEncoder().encode('{"fake": true}');

    expect(validateOnnxModelBuffer(png, "fake_png.onnx").valid).toBe(false);
    expect(validateOnnxModelBuffer(jpg, "fake_jpg.onnx").valid).toBe(false);
    expect(validateOnnxModelBuffer(zip, "fake_zip.onnx").valid).toBe(false);
    expect(validateOnnxModelBuffer(json, "fake_json.onnx").valid).toBe(false);
  });

  it("rejects malformed protobuf wire types and unsupported IR versions", () => {
    const badWire = new Uint8Array([0x0f, 0x01, 0x02, 0x03]); // wire type 7 (invalid)
    expect(validateOnnxModelBuffer(badWire, "corrupt.onnx").valid).toBe(false);

    const badIr = buildValidOnnxModelBytes({ irVersion: 99, producerName: "unknown" });
    const res = validateOnnxModelBuffer(badIr, "future.onnx");
    expect(res.valid).toBe(false);
    expect(res.error).toMatch(/IR version/i);
  });
});

describe("applyMultiScaleNightDenoise — High-ISO Chroma Blotches & Star Preservation", () => {
  it("returns an exact non-mutated copy when nrNightMode is false or strengths are 0", () => {
    const w = 16;
    const h = 16;
    const src = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < src.length; i++) src[i] = (i * 19) & 255;
    const copy = new Uint8ClampedArray(src);

    const offMode = applyMultiScaleNightDenoise(src, w, h, {
      ...NIGHT_DENOISE_PRESET,
      nrNightMode: false,
    });
    expect(offMode).toEqual(copy);
    expect(offMode).not.toBe(src);

    const zeroStrength = applyMultiScaleNightDenoise(src, w, h, {
      nrNightMode: true,
      nrLuminance: 0,
      nrColor: 0,
      nrDetail: 60,
      nrSmoothness: 75,
    });
    expect(zeroStrength).toEqual(copy);
  });

  it("suppresses synthetic high-ISO blotchy chroma variance by >= 60%", () => {
    const w = 48;
    const h = 48;
    const rng = mulberry32(1337);
    const src = new Uint8ClampedArray(w * h * 4);

    // Dark night sky with strong magenta/cyan/green chroma blotches
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = (y * w + x) << 2;
        const base = 34;
        const crNoise = Math.round((rng() - 0.5) * 58);
        const cbNoise = Math.round((rng() - 0.5) * 58);
        src[idx] = Math.max(0, Math.min(255, base + crNoise));
        src[idx + 1] = Math.max(0, Math.min(255, base - Math.round((crNoise + cbNoise) * 0.35)));
        src[idx + 2] = Math.max(0, Math.min(255, base + cbNoise));
        src[idx + 3] = 255;
      }
    }

    const denoised = applyMultiScaleNightDenoise(src, w, h, NIGHT_DENOISE_PRESET);

    const chromaVariance = (buf: Uint8ClampedArray) => {
      const cbVals: number[] = [];
      const crVals: number[] = [];
      for (let y = 4; y < h - 4; y++) {
        for (let x = 4; x < w - 4; x++) {
          const i = (y * w + x) << 2;
          const r = buf[i] / 255;
          const g = buf[i + 1] / 255;
          const b = buf[i + 2] / 255;
          cbVals.push(-0.168736 * r - 0.331264 * g + 0.5 * b);
          crVals.push(0.5 * r - 0.418688 * g - 0.081312 * b);
        }
      }
      const variance = (arr: number[]) => {
        const mean = arr.reduce((a, b) => a + b, 0) / arr.length;
        return arr.reduce((acc, v) => acc + (v - mean) ** 2, 0) / arr.length;
      };
      return variance(cbVals) + variance(crVals);
    };

    const varBefore = chromaVariance(src);
    const varAfter = chromaVariance(denoised);
    const reduction = 1 - varAfter / varBefore;

    expect(reduction).toBeGreaterThanOrEqual(0.6);
  });

  it("smooths flat night sky luminance variance by >= 45% while keeping bright point stars razor-sharp", () => {
    const w = 48;
    const h = 48;
    const rng = mulberry32(2026);
    const src = new Uint8ClampedArray(w * h * 4);

    // Noisy dark sky (mean ~30, std ~14)
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = (y * w + x) << 2;
        const n = Math.round((rng() - 0.5) * 34);
        const v = Math.max(4, Math.min(255, 30 + n));
        src[idx] = v;
        src[idx + 1] = v;
        src[idx + 2] = v;
        src[idx + 3] = 255;
      }
    }

    // Plant 3 razor-sharp point stars in the night sky
    const stars: readonly [number, number][] = [
      [12, 14],
      [24, 24],
      [36, 30],
    ];
    for (const [sx, sy] of stars) {
      const idx = (sy * w + sx) << 2;
      src[idx] = 248;
      src[idx + 1] = 246;
      src[idx + 2] = 240;
      src[idx + 3] = 255;
    }

    const denoised = applyMultiScaleNightDenoise(src, w, h, NIGHT_DENOISE_PRESET);

    // Measure luminance variance on star-free sky patch (y: 4..10, x: 4..44)
    const patchLumaVariance = (buf: Uint8ClampedArray) => {
      const vals: number[] = [];
      for (let y = 4; y < 10; y++) {
        for (let x = 4; x < 44; x++) {
          const i = (y * w + x) << 2;
          vals.push(0.2126 * buf[i] + 0.7152 * buf[i + 1] + 0.0722 * buf[i + 2]);
        }
      }
      const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
      return vals.reduce((acc, v) => acc + (v - mean) ** 2, 0) / vals.length;
    };

    const skyVarBefore = patchLumaVariance(src);
    const skyVarAfter = patchLumaVariance(denoised);
    expect(1 - skyVarAfter / skyVarBefore).toBeGreaterThanOrEqual(0.45);

    // Every point star remains bright and un-smeared!
    for (const [sx, sy] of stars) {
      const idx = (sy * w + sx) << 2;
      expect(denoised[idx]).toBeGreaterThanOrEqual(238);
      expect(denoised[idx + 1]).toBeGreaterThanOrEqual(236);
      expect(denoised[idx + 2]).toBeGreaterThanOrEqual(230);
    }
  });

  it("higher nrDetail preserves moderate contrast edges more tightly than low nrDetail", () => {
    const w = 32;
    const h = 32;
    const src = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = (y * w + x) << 2;
        const v = x < 16 ? 48 : 88; // subtle 40-level night architectural roofline
        src[idx] = v;
        src[idx + 1] = v;
        src[idx + 2] = v;
        src[idx + 3] = 255;
      }
    }

    const lowDetail = applyMultiScaleNightDenoise(src, w, h, {
      nrNightMode: true,
      nrLuminance: 85,
      nrColor: 0,
      nrDetail: 5,
      nrSmoothness: 50,
    });
    const highDetail = applyMultiScaleNightDenoise(src, w, h, {
      nrNightMode: true,
      nrLuminance: 85,
      nrColor: 0,
      nrDetail: 95,
      nrSmoothness: 50,
    });

    const iL = (16 * w + 15) << 2;
    const iR = (16 * w + 16) << 2;
    const contrastLow = Math.abs(lowDetail[iR] - lowDetail[iL]);
    const contrastHigh = Math.abs(highDetail[iR] - highDetail[iL]);

    expect(contrastHigh).toBeGreaterThan(contrastLow);
  });
});
