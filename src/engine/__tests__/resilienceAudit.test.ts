import { describe, expect, it } from "vitest";
import {
  EditSettings,
  HSL_COLOR_BANDS,
  MAX_MASK_LAYERS,
  MAX_SPOTS,
  clampEditSettings,
  createDefaultEditSettings,
  normalizeEditSettings,
} from "../../types/darkknight";
import {
  applyEditSettingsToRgb,
  applyFullPipelineToRgba,
  computeHistogramFromRgba,
} from "../pipeline";
import { parseDkPresetFile, scalePresetEdits } from "../pipeline/presetAmount";
import { analyzeSceneMetrics, computeDeepAutoEnhance } from "../sceneAutoEnhance";
import { applyPatchNlmNightDenoise, renderDetailLoupeCrop } from "../nightDenoise";
import { upscaleStructureTensorAutoRgba } from "../structureTensorSuperRes";
import { upscaleImageRgba, validateOnnxModelBuffer } from "../superResEngine";
import { parseCr3Buffer } from "../cr3Parser";
import { CANON_META_UUID, CANON_PREVIEW_UUID } from "../cr3SyntheticFixture";
import { parseXmpSidecar } from "../../services/backend/browserXmp";
import { NIGHT_DENOISE_PRESET } from "../../types/enhanceTypes";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeSampleRgba(w: number, h: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) << 2;
      out[i] = (x * 19 + y * 7 + 31) & 255;
      out[i + 1] = (x * 11 + y * 23 + 64) & 255;
      out[i + 2] = (x * 5 + y * 29 + 97) & 255;
      out[i + 3] = 255;
    }
  }
  return out;
}

function assertValidRgbaBytes(buf: Uint8ClampedArray, label: string): void {
  for (let i = 0; i < buf.length; i++) {
    const v = buf[i];
    expect(Number.isFinite(v), `${label}[${i}] must be finite`).toBe(true);
    expect(v, `${label}[${i}] must be >= 0`).toBeGreaterThanOrEqual(0);
    expect(v, `${label}[${i}] must be <= 255`).toBeLessThanOrEqual(255);
  }
}

function assertAllEditNumbersFinite(edits: EditSettings): void {
  const numericEntries = Object.entries(edits).filter(
    ([, v]) => typeof v === "number"
  ) as Array<[string, number]>;
  expect(numericEntries.length).toBeGreaterThanOrEqual(35);
  for (const [k, v] of numericEntries) {
    expect(Number.isFinite(v), `EditSettings.${k} must be finite, got ${v}`).toBe(true);
  }
  for (const band of HSL_COLOR_BANDS) {
    const b = edits.hsl[band];
    expect(Number.isFinite(b.h) && b.h >= -100 && b.h <= 100).toBe(true);
    expect(Number.isFinite(b.s) && b.s >= -100 && b.s <= 100).toBe(true);
    expect(Number.isFinite(b.l) && b.l >= -100 && b.l <= 100).toBe(true);
  }
  for (const curveKey of [
    "pointCurveRgb",
    "pointCurveRed",
    "pointCurveGreen",
    "pointCurveBlue",
  ] as const) {
    const pts = edits[curveKey];
    expect(pts.length).toBeGreaterThanOrEqual(2);
    for (const p of pts) {
      expect(Number.isFinite(p.x) && p.x >= 0 && p.x <= 1).toBe(true);
      expect(Number.isFinite(p.y) && p.y >= 0 && p.y <= 1).toBe(true);
    }
  }
  expect(edits.masks.length).toBeLessThanOrEqual(MAX_MASK_LAYERS);
  expect(edits.spots.length).toBeLessThanOrEqual(MAX_SPOTS);
  expect(edits.cropW).toBeGreaterThanOrEqual(0.05);
  expect(edits.cropW).toBeLessThanOrEqual(1.0);
  expect(edits.cropH).toBeGreaterThanOrEqual(0.05);
  expect(edits.cropH).toBeLessThanOrEqual(1.0);
  expect(edits.cropX).toBeGreaterThanOrEqual(0);
  expect(edits.cropY).toBeGreaterThanOrEqual(0);
  expect(edits.cropX + edits.cropW).toBeLessThanOrEqual(1.00001);
  expect(edits.cropY + edits.cropH).toBeLessThanOrEqual(1.00001);
}

function u32be(v: number): Uint8Array {
  return new Uint8Array([(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff]);
}

function u16le(v: number): Uint8Array {
  return new Uint8Array([v & 0xff, (v >>> 8) & 0xff]);
}

function u32le(v: number): Uint8Array {
  return new Uint8Array([v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff]);
}

function ascii(str: string): Uint8Array {
  const out = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i);
  return out;
}

function concat(...chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((s, c) => s + c.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

function makeBox(type: string, payload: Uint8Array): Uint8Array {
  return concat(u32be(8 + payload.length), ascii(type), payload);
}

function makeValidCr3Ftyp(): Uint8Array {
  return makeBox("ftyp", concat(ascii("crx "), u32be(0), ascii("crx isom")));
}

function deterministicNoise(length: number, seed: number): Uint8Array {
  const out = new Uint8Array(length);
  let state = seed >>> 0;
  for (let i = 0; i < length; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    out[i] = (state >>> 24) & 0xff;
  }
  return out;
}

// ---------------------------------------------------------------------------
// 1. NaN / ±Infinity / Type-Corruption Fuzzing Across ALL 60+ EditSettings Fields
// ---------------------------------------------------------------------------

describe("AC-D5.7 — EditSettings NaN / ±Infinity / Type-Corruption Fuzzing", () => {
  const baseline = createDefaultEditSettings();
  const topLevelKeys = Object.keys(baseline) as Array<keyof EditSettings>;

  function buildPoisonedEdits(poisonValue: unknown): Record<string, unknown> {
    const poisoned: Record<string, unknown> = {};
    for (const key of topLevelKeys) {
      if (key === "hsl") {
        const badHsl: Record<string, unknown> = {};
        for (const band of HSL_COLOR_BANDS) {
          badHsl[band] = { h: poisonValue, s: poisonValue, l: poisonValue };
        }
        poisoned.hsl = badHsl;
      } else if (
        key === "pointCurveRgb" ||
        key === "pointCurveRed" ||
        key === "pointCurveGreen" ||
        key === "pointCurveBlue"
      ) {
        poisoned[key] = [
          { x: poisonValue, y: poisonValue },
          { x: Number.NaN, y: Number.POSITIVE_INFINITY },
          { x: -999, y: 999 },
          null,
          "bad",
        ];
      } else if (key === "masks") {
        poisoned.masks = Array.from({ length: 100 }, (_, idx) => ({
          id: idx % 2 === 0 ? `mask-${idx}` : poisonValue,
          name: poisonValue,
          type: idx % 3 === 0 ? "radial" : idx % 3 === 1 ? "brush" : "invalid-type",
          enabled: true,
          inverted: poisonValue,
          feather: poisonValue,
          opacity: poisonValue,
          geometry: {
            cx: poisonValue,
            cy: poisonValue,
            rx: poisonValue,
            ry: poisonValue,
            x1: poisonValue,
            y1: poisonValue,
            x2: poisonValue,
            y2: poisonValue,
            brushSize: poisonValue,
            strokes: [{ x: poisonValue, y: poisonValue, radius: poisonValue }],
          },
          adjustments: {
            exposure: poisonValue,
            contrast: poisonValue,
            highlights: poisonValue,
            shadows: poisonValue,
            temperature: poisonValue,
            tint: poisonValue,
            saturation: poisonValue,
            clarity: poisonValue,
            dehaze: poisonValue,
            sharpness: poisonValue,
          },
        }));
      } else if (key === "spots") {
        poisoned.spots = Array.from({ length: 100 }, (_, idx) => ({
          id: `spot-${idx}`,
          mode: idx % 2 === 0 ? "heal" : "corrupt-mode",
          x: poisonValue,
          y: poisonValue,
          sourceX: poisonValue,
          sourceY: poisonValue,
          radius: poisonValue,
          feather: poisonValue,
          opacity: poisonValue,
        }));
      } else {
        poisoned[key] = poisonValue;
      }
    }
    poisoned.grainSize = poisonValue;
    return poisoned;
  }

  it("sanitizes NaN, ±Infinity, extreme numbers, null, and corrupt strings across all 60+ fields without throwing", () => {
    const poisons: Array<[string, unknown]> = [
      ["NaN", Number.NaN],
      ["+Infinity", Number.POSITIVE_INFINITY],
      ["-Infinity", Number.NEGATIVE_INFINITY],
      ["+99999", 99999],
      ["-99999", -99999],
      ["null", null],
      ["bad-string", "bad"],
      ["empty-object", {}],
    ];

    const src = makeSampleRgba(16, 16);

    for (const [label, poison] of poisons) {
      const raw = buildPoisonedEdits(poison) as unknown as EditSettings;
      const normalized = normalizeEditSettings(raw);
      const clamped = clampEditSettings(raw);

      assertAllEditNumbersFinite(normalized);
      assertAllEditNumbersFinite(clamped);
      expect(clampEditSettings(normalized)).toEqual(normalized);

      // Single-pixel RGB math with poisoned edits AND extreme/poisoned RGB inputs
      for (const [r, g, b] of [
        [0.5, 0.3, 0.8],
        [0, 0, 0],
        [1, 1, 1],
        [-10, 500, 0.5],
      ] as const) {
        const [or, og, ob] = applyEditSettingsToRgb(r, g, b, raw);
        expect(Number.isFinite(or) && or >= 0 && or <= 1, `${label} R`).toBe(true);
        expect(Number.isFinite(og) && og >= 0 && og <= 1, `${label} G`).toBe(true);
        expect(Number.isFinite(ob) && ob >= 0 && ob <= 1, `${label} B`).toBe(true);
      }

      // Full RGBA pipeline (masks + spots + point curves + lens + calibration + NR + crop + geometry)
      const dst = new Uint8ClampedArray(16 * 16 * 4);
      expect(() =>
        applyFullPipelineToRgba(src, 16, 16, dst, 16, 16, raw, {
          applyCrop: true,
          showShadowClipping: true,
          showHighlightClipping: true,
          showMaskOverlay: true,
        })
      ).not.toThrow();
      assertValidRgbaBytes(dst, `pipeline-${label}`);

      // Preset scaling with poisoned amount & edits
      const scaled = scalePresetEdits(raw, Number(poison));
      assertAllEditNumbersFinite(scaled);
    }
  });

  it("handles null, undefined, and empty/massive point curves & extreme combined edits in full pipeline", () => {
    expect(() => normalizeEditSettings(null)).not.toThrow();
    expect(() => normalizeEditSettings(undefined)).not.toThrow();
    expect(() => clampEditSettings(null)).not.toThrow();

    const extremeEdits = clampEditSettings({
      ...baseline,
      exposure: 99999,
      contrast: -99999,
      highlights: 99999,
      shadows: -99999,
      whites: 99999,
      blacks: -99999,
      temperature: 99999,
      tint: -99999,
      vibrance: 99999,
      saturation: 99999,
      clarity: 99999,
      dehaze: 99999,
      vignette: -99999,
      sharpness: 99999,
      grainAmount: 99999,
      grainSize: 99999,
      lensDistortion: 99999,
      lensChromaticAberration: -99999,
      lensDefringe: 99999,
      lensVignette: -99999,
      nrLuminance: 99999,
      nrColor: 99999,
      nrDetail: -99999,
      nrSmoothness: 99999,
      nrNightMode: true,
      calShadowTint: 99999,
      calRedHue: -99999,
      calRedSat: 99999,
      calGreenHue: 99999,
      calGreenSat: -99999,
      calBlueHue: -99999,
      calBlueSat: 99999,
      straighten: 99999,
      rotation: 270,
      flipH: true,
      flipV: true,
      cropX: 0.99,
      cropY: 0.99,
      cropW: 0.001,
      cropH: 0.001,
      pointCurveRgb: [],
      pointCurveRed: Array.from({ length: 120 }, (_, i) => ({
        x: (120 - i) / 100,
        y: (i % 7) * 0.4 - 0.5,
      })),
    });

    assertAllEditNumbersFinite(extremeEdits);
    const src = makeSampleRgba(16, 16);
    const dst = new Uint8ClampedArray(16 * 16 * 4);
    expect(() =>
      applyFullPipelineToRgba(src, 16, 16, dst, 16, 16, extremeEdits)
    ).not.toThrow();
    assertValidRgbaBytes(dst, "extreme-combined-pipeline");
  });
});

// ---------------------------------------------------------------------------
// 2. Degenerate Image Buffer Fuzzing (0×0, 1×1, 1×17, 17×1, 2×2, Truncated)
// ---------------------------------------------------------------------------

describe("AC-D5.7 — Degenerate Image Buffer Fuzzing (0×0, 1×1, 1×17, 17×1, 2×2, Truncated)", () => {
  const shapes: ReadonlyArray<{
    label: string;
    w: number;
    h: number;
    buf: Uint8ClampedArray;
    truncated?: boolean;
  }> = [
    { label: "0x0", w: 0, h: 0, buf: new Uint8ClampedArray(0) },
    { label: "1x1", w: 1, h: 1, buf: makeSampleRgba(1, 1) },
    { label: "1x17", w: 1, h: 17, buf: makeSampleRgba(1, 17) },
    { label: "17x1", w: 17, h: 1, buf: makeSampleRgba(17, 1) },
    { label: "2x2", w: 2, h: 2, buf: makeSampleRgba(2, 2) },
    { label: "truncated-10x10-12bytes", w: 10, h: 10, buf: new Uint8ClampedArray(12), truncated: true },
  ];

  const activeEdits = clampEditSettings({
    exposure: 0.85,
    contrast: 22,
    clarity: 30,
    dehaze: 18,
    sharpness: 65,
    grainAmount: 35,
    grainSize: 40,
    ...NIGHT_DENOISE_PRESET,
  });

  it("handles all degenerate dimensions across scene analysis, auto enhance, night denoise, detail loupe, super-res, pipeline, and histogram", () => {
    for (const { label, w, h, buf, truncated } of shapes) {
      // 1. analyzeSceneMetrics
      const metrics = analyzeSceneMetrics(buf, w, h);
      for (const [k, v] of Object.entries(metrics)) {
        expect(Number.isFinite(v), `metrics.${k} on ${label}`).toBe(true);
      }

      // 2. computeDeepAutoEnhance
      const auto = computeDeepAutoEnhance(buf, w, h);
      assertAllEditNumbersFinite(auto.edits);
      expect(auto.sceneLabel.length).toBeGreaterThan(0);

      // 3. applyPatchNlmNightDenoise
      const denoised = applyPatchNlmNightDenoise(buf, w, h, NIGHT_DENOISE_PRESET);
      expect(denoised.length).toBe(buf.length);
      assertValidRgbaBytes(denoised, `patchNlm-${label}`);

      // 4. renderDetailLoupeCrop (after + before, night mode on + off)
      const loupeNight = renderDetailLoupeCrop(buf, w, h, activeEdits, { showBefore: false });
      expect(loupeNight.length).toBe(buf.length);
      assertValidRgbaBytes(loupeNight, `loupeNight-${label}`);

      const loupeStd = renderDetailLoupeCrop(
        buf,
        w,
        h,
        { ...activeEdits, nrNightMode: false },
        { showBefore: false }
      );
      expect(loupeStd.length).toBe(buf.length);
      assertValidRgbaBytes(loupeStd, `loupeStd-${label}`);

      const loupeBefore = renderDetailLoupeCrop(buf, w, h, activeEdits, { showBefore: true });
      expect(loupeBefore).toEqual(buf);

      // 5. upscaleStructureTensorAutoRgba (2x & 4x)
      for (const scale of [2, 4] as const) {
        const outW = w * scale;
        const outH = h * scale;
        const stOut = upscaleStructureTensorAutoRgba(buf, w, h, outW, outH, scale, 55);
        expect(stOut.length).toBe(outW * outH * 4);
        assertValidRgbaBytes(stOut, `structureTensor-${scale}x-${label}`);
      }

      // 6. upscaleImageRgba (2x & 4x with denoise + sharpen)
      for (const scale of [2, 4] as const) {
        const sr = upscaleImageRgba(buf, w, h, {
          scale,
          denoiseStrength: 35,
          sharpenStrength: 60,
        });
        expect(sr.rgba.length).toBe(sr.width * sr.height * 4);
        assertValidRgbaBytes(sr.rgba, `upscaleImage-${scale}x-${label}`);
      }

      // 7. applyFullPipelineToRgba
      const dst = new Uint8ClampedArray(w * h * 4);
      expect(() =>
        applyFullPipelineToRgba(buf, w, h, dst, w, h, activeEdits, {
          applyCrop: false,
        })
      ).not.toThrow();
      assertValidRgbaBytes(dst, `fullPipeline-${label}`);

      // 8. computeHistogramFromRgba (various strides including degenerate stride 0 / -5)
      for (const stride of [1, 4, 0, -5]) {
        const hist = computeHistogramFromRgba(buf, stride);
        expect(hist.r.length).toBe(256);
        expect(hist.g.length).toBe(256);
        expect(hist.b.length).toBe(256);
        expect(hist.luma.length).toBe(256);
        expect(Number.isFinite(hist.maxCount) && hist.maxCount >= 1).toBe(true);
        expect(Number.isFinite(hist.pixelCount) && hist.pixelCount >= 0).toBe(true);
        if (!truncated && w * h === 0) {
          expect(hist.pixelCount).toBe(0);
          expect(hist.hasShadowClipping).toBe(false);
          expect(hist.hasHighlightClipping).toBe(false);
        }
      }
    }

    // Odd-byte truncated RGBA buffer for histogram (3 bytes, 7 bytes)
    for (const oddLen of [1, 2, 3, 7]) {
      const oddBuf = new Uint8ClampedArray(oddLen).fill(128);
      const hist = computeHistogramFromRgba(oddBuf, 1);
      expect(Number.isFinite(hist.maxCount)).toBe(true);
      expect(Number.isFinite(hist.pixelCount)).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Malicious / Truncated .CR3 ISOBMFF Container Fuzzing
// ---------------------------------------------------------------------------

describe("AC-D5.7 — Malicious & Truncated .CR3 ISOBMFF Container Fuzzing", () => {
  it("completes in < 50 ms with zero infinite loops and zero throws across all malformed .CR3 payloads", () => {
    const ftyp = makeValidCr3Ftyp();

    // Corrupt TIFF IFD: claims 65535 entries + out-of-bounds offset + zero-denominator rational
    const corruptTiff = concat(
      ascii("II"),
      u16le(42),
      u32le(8),
      u16le(0xffff), // 65535 claimed entries inside tiny box!
      // Tag 0x829A (shutter rational) with out-of-bounds value offset 0x7FFFFFFF
      u16le(0x829a),
      u16le(5),
      u32le(1),
      u32le(0x7fffffff),
      // Tag 0x829D (aperture rational) pointing to 0/0
      u16le(0x829d),
      u16le(5),
      u32le(1),
      u32le(36),
      u32le(0),
      u32le(0)
    );
    const cmt1Box = makeBox("CMT1", corruptTiff);
    const cmt2Box = makeBox("CMT2", corruptTiff);
    const metaUuid = makeBox("uuid", concat(CANON_META_UUID, cmt1Box, cmt2Box));
    const moovCorruptTiff = makeBox("moov", metaUuid);

    // Truncated JPEG inside PRVW (SOI + APP0 with absurd segment length 0xFFFF, no EOI)
    const truncJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xff, 0x4a, 0x46]);
    const brokenScanJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xda, 0x00, 0x04, 0x11, 0x22, 0xff, 0xff, 0xff]);
    const prvwTrunc = makeBox(
      "uuid",
      concat(CANON_PREVIEW_UUID, new Uint8Array(8), makeBox("PRVW", concat(new Uint8Array(16), truncJpeg)))
    );
    const prvwBrokenScan = makeBox(
      "uuid",
      concat(CANON_PREVIEW_UUID, new Uint8Array(8), makeBox("PRVW", concat(new Uint8Array(16), brokenScanJpeg)))
    );

    const payloads: ReadonlyArray<[string, Uint8Array]> = [
      ["empty-0-bytes", new Uint8Array(0)],
      ["4-byte-header", new Uint8Array([0x00, 0x00, 0x00, 0x18])],
      ["ftyp-plus-zero-size-box", concat(ftyp, u32be(0), ascii("moov"), u32be(0), ascii("uuid"))],
      ["ftyp-plus-sub-header-size-4", concat(ftyp, u32be(4), ascii("moov"), u32be(7), ascii("free"))],
      ["ftyp-plus-0xFFFFFFFF-size", concat(ftyp, u32be(0xffffffff), ascii("moov"), new Uint8Array(32))],
      [
        "ftyp-plus-huge-64bit-largesize",
        concat(ftyp, u32be(1), ascii("moov"), u32be(0xffffffff), u32be(0xffffffff), new Uint8Array(16)),
      ],
      ["ftyp-plus-truncated-largesize", concat(ftyp, u32be(1), ascii("moov"), new Uint8Array(4))],
      ["corrupt-tiff-65535-ifd", concat(ftyp, moovCorruptTiff)],
      ["truncated-prvw-jpeg", concat(ftyp, prvwTrunc)],
      ["broken-scan-prvw-jpeg", concat(ftyp, prvwBrokenScan)],
      ["random-noise-256B", deterministicNoise(256, 0x12345678)],
      ["ftyp-plus-random-noise-4KB", concat(ftyp, deterministicNoise(4096, 0xdeadbeef))],
    ];

    for (const [label, buf] of payloads) {
      const t0 = performance.now();
      const parsed = parseCr3Buffer(buf);
      const elapsed = performance.now() - t0;

      expect(elapsed, `parseCr3Buffer(${label}) must finish < 50 ms`).toBeLessThan(50);
      expect(typeof parsed.isCr3).toBe("boolean");
      expect(Number.isFinite(parsed.width) && parsed.width >= 0).toBe(true);
      expect(Number.isFinite(parsed.height) && parsed.height >= 0).toBe(true);
      expect(Number.isFinite(parsed.orientation)).toBe(true);
      expect(parsed.exif).toBeTruthy();
    }
  });
});

// ---------------------------------------------------------------------------
// 4. Corrupt .dkpreset JSON, Malformed XMP Sidecar & Corrupt ONNX Fuzzing
// ---------------------------------------------------------------------------

describe("AC-D5.7 — Corrupt .dkpreset, Malformed XMP Sidecar & Prototype-Pollution Fuzzing", () => {
  it("rejects malformed .dkpreset JSON cleanly and sanitizes poisoned/prototype-pollution payloads", () => {
    const invalidPayloads = [
      "",
      "{",
      '{"format":"darkknight-preset","version":1',
      "null",
      "[]",
      "42",
      JSON.stringify({ format: "wrong-format", version: 1, name: "Bad", edits: {} }),
      JSON.stringify({ format: "darkknight-preset", version: 99, name: "Bad", edits: {} }),
      JSON.stringify({ format: "darkknight-preset", version: 1, name: "   ", edits: {} }),
      JSON.stringify({ format: "darkknight-preset", version: 1, name: "Bad", edits: null }),
      JSON.stringify({ format: "darkknight-preset", version: 1, name: "Bad", edits: [] }),
    ];

    for (const raw of invalidPayloads) {
      expect(() => parseDkPresetFile(raw)).toThrow();
    }

    // Valid envelope with prototype pollution keys & extreme/corrupt edit fields
    const evilPresetJson =
      '{"format":"darkknight-preset","version":1,"name":"Fuzz Preset","__proto__":{"dkPolluted":true},' +
      '"constructor":{"prototype":{"dkPolluted":true}},' +
      '"edits":{"__proto__":{"dkPolluted":true},"exposure":9999,"contrast":-9999,"temperature":"bad",' +
      '"hsl":{"red":{"h":9999,"s":null,"l":"oops"}},"pointCurveRgb":[{"x":-5,"y":99}]}}';

    const parsed = parseDkPresetFile(evilPresetJson);
    expect(parsed.name).toBe("Fuzz Preset");
    assertAllEditNumbersFinite(parsed.edits);
    expect(parsed.edits.exposure).toBe(5);
    expect(parsed.edits.contrast).toBe(-100);
    expect(parsed.edits.temperature).toBe(0);
    expect(parsed.edits.hsl.red.h).toBe(100);
    expect(({} as Record<string, unknown>).dkPolluted).toBeUndefined();
    expect((Object.prototype as Record<string, unknown>).dkPolluted).toBeUndefined();
  });

  it("handles truncated/mismatched XMP XML, invalid dk:EditSettingsJson, and prototype-pollution keys safely", () => {
    // Completely empty / non-XMP must throw a clean validation Error
    for (const emptyOrNonXmp of ["", "   ", "<html><body>not xmp</body></html>", "plain text"]) {
      expect(() => parseXmpSidecar(emptyOrNonXmp)).toThrow();
    }

    // Truncated / mismatched XML with extreme rating & broken dk:EditSettingsJson falls back to crs:*
    const malformedXmp =
      `<x:xmpmeta><rdf:Description xmp:Rating="999" xmp:Label="UnknownColor" ` +
      `crs:Exposure2012="1.25" crs:Contrast2012="-99999" ` +
      `dk:EditSettingsJson="{broken json here"><dc:subject><rdf:Bag><rdf:li>Night</rdf:li>` +
      `<rdf:li>Unclosed</wrong></x:xmpmeta>`;

    const recovered = parseXmpSidecar(malformedXmp);
    expect(recovered.rating).toBe(5);
    expect(recovered.colorLabel).toBe("none");
    expect(recovered.edits).toBeDefined();
    assertAllEditNumbersFinite(recovered.edits!);
    expect(recovered.edits!.exposure).toBe(1.25);
    expect(recovered.edits!.contrast).toBe(-100);

    // Prototype pollution inside <dk:EditSettingsJson>
    const protoXmp =
      `<x:xmpmeta><rdf:Description xmp:Rating="-50">` +
      `<dk:EditSettingsJson>{"__proto__":{"xmpPolluted":true},"constructor":{"prototype":{"xmpPolluted":true}},` +
      `"exposure":2.5,"saturation":99999,"highlights":"bad"}</dk:EditSettingsJson>` +
      `</rdf:Description></x:xmpmeta>`;

    const protoParsed = parseXmpSidecar(protoXmp);
    expect(protoParsed.rating).toBe(0);
    expect(protoParsed.edits).toBeDefined();
    assertAllEditNumbersFinite(protoParsed.edits!);
    expect(protoParsed.edits!.exposure).toBe(2.5);
    expect(protoParsed.edits!.saturation).toBe(100);
    expect(protoParsed.edits!.highlights).toBe(0);
    expect(({} as Record<string, unknown>).xmpPolluted).toBeUndefined();
    expect((Object.prototype as Record<string, unknown>).xmpPolluted).toBeUndefined();
  });

  it("rejects malformed/truncated/random ONNX protobuf buffers cleanly in < 50 ms", () => {
    const onnxPayloads: ReadonlyArray<[string, Uint8Array]> = [
      ["empty.onnx", new Uint8Array(0)],
      ["tiny.onnx", new Uint8Array([0x08, 0x07])],
      ["png-disguised.onnx", new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
      ["jpeg-disguised.onnx", new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])],
      ["infinite-varint.onnx", new Uint8Array(128).fill(0xff)],
      ["random-noise.onnx", deterministicNoise(512, 0x99887766)],
      ["wrong-ext.bin", new Uint8Array([0x08, 0x08, 0x12, 0x04, 0x74, 0x65, 0x73, 0x74])],
    ];

    for (const [name, buf] of onnxPayloads) {
      const t0 = performance.now();
      const info = validateOnnxModelBuffer(buf, name);
      expect(performance.now() - t0).toBeLessThan(50);
      expect(info.valid).toBe(false);
      expect(info.error).toBeTruthy();
    }
  });
});
