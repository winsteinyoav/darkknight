import { describe, expect, it, vi } from "vitest";
import swText from "../../../public/sw.js?raw";
import {
  DEFAULT_EDIT_SETTINGS,
  createDefaultEditSettings,
  normalizeEditSettings,
} from "../../types/darkknight";
import {
  POINT_CURVE_LUT_SIZE_F16,
  POINT_CURVE_LUT_SIZE_U8,
  applyBwMixToRgb,
  applyEditSettingsToRgb,
  applyFullPipelineToRgba,
  applyHslToRgb,
  applySplitToningToRgb,
  applyToneCurveChannel,
  applyV2StageBToneToRgb,
  buildBradfordWbMatrix,
  buildPointCurveLutRgbaFloat,
  computeNeutralizingWb,
  hasToneOrColorEditsForDither,
  linearToSrgb,
  precomputeBasicParams,
  srgbToLinear,
} from "../colorPipeline";
import { COLOR_PASS_FRAGMENT_SHADER_SOURCE } from "../shaders/colorPass.frag";
import { SPATIAL_DISPLAY_PASS_FRAGMENT_SHADER_SOURCE } from "../shaders/spatialDisplayPass.frag";
import { WebglFboManager } from "../webglFboManager";
import { shouldScheduleWasmRawUpgradeForPhoto } from "../../services/backend/browserCatalog";

/** Converts sRGB [0, 1] to CIE L*a*b* (D65) for perceptual hue angle & chroma measurement. */
function srgbToLab(r: number, g: number, b: number): [number, number, number] {
  const rl = srgbToLinear(r);
  const gl = srgbToLinear(g);
  const bl = srgbToLinear(b);
  const x = (0.4124564 * rl + 0.3575761 * gl + 0.1804375 * bl) / 0.95047;
  const y = 0.2126729 * rl + 0.7151522 * gl + 0.072175 * bl;
  const z = (0.0193339 * rl + 0.119192 * gl + 0.9503041 * bl) / 1.08883;
  const f = (t: number) =>
    t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16.0 / 116.0;
  const fx = f(x);
  const fy = f(y);
  const fz = f(z);
  return [116.0 * fy - 16.0, 500.0 * (fx - fy), 200.0 * (fy - fz)];
}

function labHueDeg(r: number, g: number, b: number): number {
  const [, a, bStar] = srgbToLab(r, g, b);
  return ((Math.atan2(bStar, a) * 180.0) / Math.PI + 360.0) % 360.0;
}

function labChroma(r: number, g: number, b: number): number {
  const [, a, bStar] = srgbToLab(r, g, b);
  return Math.hypot(a, bStar);
}

function angularDiffDeg(a: number, b: number): number {
  const d = Math.abs(a - b) % 360.0;
  return d > 180.0 ? 360.0 - d : d;
}

describe("Sprint 1 (v0.81.0) — Linear-Light Color Science, Tone-Mapping & RAW WYSIWYG Core", () => {
  it("1. Exact sRGB EOTF/OETF round-trip (including > 1.0 HDR) & bit-exact identity passthrough", () => {
    for (const v of [0, 0.01, 0.04045, 0.18, 0.5, 0.85, 1.0, 1.5, 3.2]) {
      const lin = srgbToLinear(v);
      const back = linearToSrgb(lin);
      expect(back).toBeCloseTo(v, 5);
    }
    expect(srgbToLinear(-0.1)).toBe(0);
    expect(linearToSrgb(-0.1)).toBe(0);

    // Untouched DEFAULT_EDIT_SETTINGS must be 100% bit-for-bit identity with 0 dither
    expect(hasToneOrColorEditsForDither(DEFAULT_EDIT_SETTINGS)).toBe(false);
    const src = new Uint8ClampedArray(256 * 4);
    for (let i = 0; i < 256; i++) {
      src[i * 4] = i;
      src[i * 4 + 1] = i;
      src[i * 4 + 2] = i;
      src[i * 4 + 3] = 255;
    }
    const dst = new Uint8ClampedArray(src.length);
    applyFullPipelineToRgba(src, 256, 1, dst, 256, 1, DEFAULT_EDIT_SETTINGS);
    let maxErr = 0;
    let maxChromaDrift = 0;
    for (let i = 0; i < 256; i++) {
      const o = i * 4;
      maxErr = Math.max(
        maxErr,
        Math.abs(dst[o] - src[o]),
        Math.abs(dst[o + 1] - src[o + 1]),
        Math.abs(dst[o + 2] - src[o + 2])
      );
      maxChromaDrift = Math.max(
        maxChromaDrift,
        Math.max(dst[o], dst[o + 1], dst[o + 2]) -
          Math.min(dst[o], dst[o + 1], dst[o + 2])
      );
    }
    expect(maxErr).toBe(0);
    expect(maxChromaDrift).toBe(0);
  });

  it("2. Bradford Chromatic Adaptation WB conserves 100% luminance (0% Tint drop) and computeNeutralizingWb neutralizes tungsten to < 2 LSB", () => {
    // 100.00% D65 neutral luminance conservation across extreme Tint & Temp
    const midLin = srgbToLinear(0.5);
    for (const [temp, tint] of [
      [0, 100],
      [0, -100],
      [80, 0],
      [-80, 0],
      [50, 60],
      [-60, -50],
    ] as const) {
      const m = buildBradfordWbMatrix(temp, tint);
      const r = m[0] * midLin + m[1] * midLin + m[2] * midLin;
      const g = m[3] * midLin + m[4] * midLin + m[5] * midLin;
      const b = m[6] * midLin + m[7] * midLin + m[8] * midLin;
      const lumOut = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      expect(lumOut / midLin).toBeCloseTo(1.0, 5);
    }

    // Direction check: Warm (+temp) raises R & lowers B; Cool (-temp) lowers R & raises B;
    // Magenta (+tint) lowers G; Green (-tint) raises G.
    const warm = applyEditSettingsToRgb(0.5, 0.5, 0.5, {
      ...createDefaultEditSettings(),
      temperature: 60,
    });
    expect(warm[0]).toBeGreaterThan(0.5);
    expect(warm[2]).toBeLessThan(0.5);

    const cool = applyEditSettingsToRgb(0.5, 0.5, 0.5, {
      ...createDefaultEditSettings(),
      temperature: -60,
    });
    expect(cool[0]).toBeLessThan(0.5);
    expect(cool[2]).toBeGreaterThan(0.5);

    const magenta = applyEditSettingsToRgb(0.5, 0.5, 0.5, {
      ...createDefaultEditSettings(),
      tint: 80,
    });
    expect(magenta[1]).toBeLessThan(0.5);

    const green = applyEditSettingsToRgb(0.5, 0.5, 0.5, {
      ...createDefaultEditSettings(),
      tint: -80,
    });
    expect(green[1]).toBeGreaterThan(0.5);

    // WB Eyedropper on warm tungsten [230, 185, 130] -> residual chroma < 2 LSB!
    const tungRgb: [number, number, number] = [230 / 255, 185 / 255, 130 / 255];
    const wb = computeNeutralizingWb(tungRgb[0], tungRgb[1], tungRgb[2]);
    expect(wb.temperature).toBeLessThan(-40);
    const [nr, ng, nb] = applyEditSettingsToRgb(tungRgb[0], tungRgb[1], tungRgb[2], {
      ...createDefaultEditSettings(),
      temperature: wb.temperature,
      tint: wb.tint,
    });
    const residualLsb = (Math.max(nr, ng, nb) - Math.min(nr, ng, nb)) * 255;
    expect(residualLsb).toBeLessThan(2.0);
  });

  it("3. White-point-anchored Highlights -100 (>= 220 white, top30Span >= 18), decoupled Whites -60, black-anchored Shadows & 0-deg skin Contrast", () => {
    const hiNeg100 = { ...createDefaultEditSettings(), highlights: -100 };
    const [w255] = applyEditSettingsToRgb(1.0, 1.0, 1.0, hiNeg100);
    const [w217] = applyEditSettingsToRgb(217 / 255, 217 / 255, 217 / 255, hiNeg100);
    expect(w255 * 255).toBeGreaterThanOrEqual(220);
    expect(w255 * 255).toBeLessThanOrEqual(240);
    expect((w255 - w217) * 255).toBeGreaterThanOrEqual(18);

    // Decoupled Whites -60 still responds cleanly even after Highlights -100
    const hiAndWh = { ...createDefaultEditSettings(), highlights: -100, whites: -60 };
    const [wDecoupled] = applyEditSettingsToRgb(1.0, 1.0, 1.0, hiAndWh);
    expect((w255 - wDecoupled) * 255).toBeGreaterThanOrEqual(25);

    // Black-anchored Shadows +100 keeps pure black at 0 while lifting dark shadows smoothly (cliff-free toe)
    const sh100 = { ...createDefaultEditSettings(), shadows: 100 };
    expect(applyEditSettingsToRgb(0, 0, 0, sh100)).toEqual([0, 0, 0]);
    const [lifted] = applyEditSettingsToRgb(0.1, 0.1, 0.1, sh100);
    expect(lifted).toBeGreaterThan(0.145);

    // Contrast -100 keeps pure black at 0 (zero milky blacks) and +80 has ~0 deg hue shift on dark skin
    expect(
      applyEditSettingsToRgb(0, 0, 0, { ...createDefaultEditSettings(), contrast: -100 })
    ).toEqual([0, 0, 0]);
    const darkSkin: [number, number, number] = [110 / 255, 70 / 255, 50 / 255];
    const darkSkinCon = applyEditSettingsToRgb(darkSkin[0], darkSkin[1], darkSkin[2], {
      ...createDefaultEditSettings(),
      contrast: 80,
    });
    expect(
      angularDiffDeg(labHueDeg(...darkSkin), labHueDeg(...darkSkinCon))
    ).toBeLessThan(1.0);
  });

  it("4. Ratio-preserving Filmic Highlight Rolloff keeps Exposure +1.0 Lab hue drift < 2 deg on skin & blue sky", () => {
    const exp1 = { ...createDefaultEditSettings(), exposure: 1.0 };

    const fairSkin: [number, number, number] = [225 / 255, 168 / 255, 138 / 255];
    const fairOut = applyEditSettingsToRgb(fairSkin[0], fairSkin[1], fairSkin[2], exp1);
    const skinHueDrift = angularDiffDeg(labHueDeg(...fairSkin), labHueDeg(...fairOut));
    expect(skinHueDrift).toBeLessThan(2.0);

    const blueSky: [number, number, number] = [60 / 255, 130 / 255, 220 / 255];
    const skyOut = applyEditSettingsToRgb(blueSky[0], blueSky[1], blueSky[2], exp1);
    const skyHueDrift = angularDiffDeg(labHueDeg(...blueSky), labHueDeg(...skyOut));
    expect(skyHueDrift).toBeLessThan(2.0);
  });

  it("5. Skin-tone protected Vibrance +55 increases Fair skin chroma < 0.5x of Saturation +40 while boosting blue sky", () => {
    const fairSkin: [number, number, number] = [225 / 255, 168 / 255, 138 / 255];
    const baseC = labChroma(...fairSkin);

    const vibOut = applyEditSettingsToRgb(fairSkin[0], fairSkin[1], fairSkin[2], {
      ...createDefaultEditSettings(),
      vibrance: 55,
    });
    const satOut = applyEditSettingsToRgb(fairSkin[0], fairSkin[1], fairSkin[2], {
      ...createDefaultEditSettings(),
      saturation: 40,
    });
    const vibDelta = labChroma(...vibOut) - baseC;
    const satDelta = labChroma(...satOut) - baseC;
    expect(satDelta).toBeGreaterThan(5.0);
    expect(vibDelta).toBeLessThan(satDelta * 0.5);

    // Non-skin blue sky still receives strong vibrance boost
    const sky: [number, number, number] = [95 / 255, 135 / 255, 190 / 255];
    const skyVib = applyEditSettingsToRgb(sky[0], sky[1], sky[2], {
      ...createDefaultEditSettings(),
      vibrance: 55,
    });
    expect(labChroma(...skyVib) - labChroma(...sky)).toBeGreaterThan(vibDelta * 1.5);
  });

  it("6. Smooth C1 HSL/B&W, strictly monotonic Parametric Curve, 1024x1 RGBA16F Point-Curve LUT, White-Preserving 3-Way Grading & TPDF Dither", () => {
    // 6a. Monotonic parametric curve under extreme opposite adjacent sliders (ZERO solarization)
    const extremeCurves: Array<[number, number, number, number]> = [
      [100, -100, 0, 0],
      [0, 100, -100, 0],
      [0, 0, 100, -100],
      [100, -100, 100, -100],
      [-100, 100, -100, 100],
    ];
    for (const [sh, dk, lt, hi] of extremeCurves) {
      let prev = applyToneCurveChannel(0, sh, dk, lt, hi, 2);
      for (let i = 1; i <= 255; i++) {
        const cur = applyToneCurveChannel(i / 255, sh, dk, lt, hi, 2);
        expect(cur).toBeGreaterThanOrEqual(prev - 1e-6);
        prev = cur;
      }
    }

    // 6b. C1 raised-cosine HSL & B&W Mix neutral saturation rolloff near s < 0.10
    const redBoost = createDefaultEditSettings().hsl;
    redBoost.red = { h: 0, s: 100, l: 50 };
    const [nr, ng, nb] = applyHslToRgb(0.505, 0.5, 0.5, redBoost, 2);
    // Near-neutral pixel (sat ~ 0.005) is smoothly rolled off instead of hard-boosted
    expect(Math.abs(nr - 0.505)).toBeLessThan(0.01);
    expect(Math.abs(ng - 0.5)).toBeLessThan(0.01);
    expect(Math.abs(nb - 0.5)).toBeLessThan(0.01);

    const bwMix = { ...createDefaultEditSettings().bwMix, red: 100 };
    const [bwNearGray] = applyBwMixToRgb(0.505, 0.5, 0.5, bwMix, 2);
    expect(Math.abs(bwNearGray - 0.501)).toBeLessThan(0.01);

    // 6c. 1024x1 RGBA16F Point-Curve LUT builder & WebglFboManager float probe + RGBA8 fallback
    const fLut = buildPointCurveLutRgbaFloat(
      [{ x: 0, y: 0 }, { x: 0.5, y: 0.65 }, { x: 1, y: 1 }],
      [{ x: 0, y: 0 }, { x: 1, y: 1 }],
      [{ x: 0, y: 0 }, { x: 1, y: 1 }],
      [{ x: 0, y: 0 }, { x: 1, y: 1 }]
    );
    expect(fLut.length).toBe(POINT_CURVE_LUT_SIZE_F16 * 4);
    expect(fLut[0]).toBe(0);
    expect(fLut[(POINT_CURVE_LUT_SIZE_F16 - 1) * 4]).toBe(1);
    expect(fLut[512 * 4]).toBeGreaterThan(0.6);

    const makeFboMockGl = (withFloat: boolean) => {
      let id = 1;
      return {
        TEXTURE_2D: 0x0de1,
        TEXTURE_WRAP_S: 0x2802,
        TEXTURE_WRAP_T: 0x2803,
        TEXTURE_MIN_FILTER: 0x2801,
        TEXTURE_MAG_FILTER: 0x2800,
        CLAMP_TO_EDGE: 0x812f,
        LINEAR: 0x2601,
        RGBA: 0x1908,
        RGBA8: 0x8058,
        ...(withFloat ? { RGBA16F: 0x881a, FLOAT: 0x1406, HALF_FLOAT: 0x140b } : {}),
        UNSIGNED_BYTE: 0x1401,
        UNPACK_ALIGNMENT: 0x0cf5,
        FRAMEBUFFER: 0x8d40,
        COLOR_ATTACHMENT0: 0x8ce0,
        FRAMEBUFFER_COMPLETE: 0x8cd5,
        createVertexArray: () => ({ id: id++ }),
        deleteVertexArray: vi.fn(),
        createTexture: () => ({ id: id++ }),
        bindTexture: vi.fn(),
        texParameteri: vi.fn(),
        pixelStorei: vi.fn(),
        texImage2D: vi.fn(),
        deleteTexture: vi.fn(),
        createFramebuffer: () => ({ id: id++ }),
        bindFramebuffer: vi.fn(),
        framebufferTexture2D: vi.fn(),
        checkFramebufferStatus: () => 0x8cd5,
        deleteFramebuffer: vi.fn(),
        getExtension: () => null,
        getError: () => 0,
      } as unknown as WebGL2RenderingContext;
    };

    const mgrFloat = new WebglFboManager();
    expect(mgrFloat.init(makeFboMockGl(true), new Uint8Array(256 * 4))).toBe(true);
    expect(mgrFloat.isPointCurveLutFloat()).toBe(true);
    expect(mgrFloat.getPointCurveLutSize()).toBe(POINT_CURVE_LUT_SIZE_F16);

    const mgrU8 = new WebglFboManager();
    expect(mgrU8.init(makeFboMockGl(false), new Uint8Array(256 * 4))).toBe(true);
    expect(mgrU8.isPointCurveLutFloat()).toBe(false);
    expect(mgrU8.getPointCurveLutSize()).toBe(POINT_CURVE_LUT_SIZE_U8);

    // 6d. White-preserving 3-Way Highlight Grading on pure white (1, 1, 1) & black-safe shadow lum
    const [whR, whG, whB] = applySplitToningToRgb(
      1, 1, 1,
      40, 85,
      220, 85,
      0,
      0, 0,
      0, 0, 0,
      50,
      2
    );
    expect(Math.max(whR, whG, whB)).toBeCloseTo(1.0, 5);
    expect(0.2126 * whR + 0.7152 * whG + 0.0722 * whB).toBeGreaterThan(0.92);

    const [blkR, blkG, blkB] = applySplitToningToRgb(
      0, 0, 0,
      40, 0,
      220, 0,
      0,
      0, 0,
      100, 0, 0,
      50,
      2
    );
    expect([blkR, blkG, blkB]).toEqual([0, 0, 0]);

    // 6e. TPDF 8-bit dithering reduces comb gaps on shadow-lifted smooth ramp & keeps 0/255 exact & neutral 0-cast
    const w = 128;
    const h = 16;
    const ramp = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const v = x === 0 ? 0 : x === w - 1 ? 255 : Math.min(64, Math.floor((x / (w - 2)) * 40) + 1);
        const o = (y * w + x) << 2;
        ramp[o] = ramp[o + 1] = ramp[o + 2] = v;
        ramp[o + 3] = 255;
      }
    }
    const liftEdits = normalizeEditSettings({ ...createDefaultEditSettings(), shadows: 100 });
    const dithered = new Uint8ClampedArray(ramp.length);
    applyFullPipelineToRgba(ramp, w, h, dithered, w, h, liftEdits);

    // Pure black x=0 and pure white x=w-1 stay exact 0 and 255!
    expect(dithered[0]).toBe(0);
    expect(dithered[(w - 1) * 4]).toBe(255);
    // Neutral ramp stays 100% achromatic (maxCast === 0)
    let maxCast = 0;
    const uniqueBins = new Set<number>();
    for (let i = 0; i < w * h; i++) {
      const o = i * 4;
      maxCast = Math.max(
        maxCast,
        Math.max(dithered[o], dithered[o + 1], dithered[o + 2]) -
          Math.min(dithered[o], dithered[o + 1], dithered[o + 2])
      );
      uniqueBins.add(dithered[o]);
    }
    expect(maxCast).toBe(0);
    // TPDF fills intermediate quantization steps (> 45 unique bins from 40 lifted shadow input levels)
    expect(uniqueBins.size).toBeGreaterThan(45);

    // Verify GLSL shaders expose Sprint 1 uniforms
    expect(COLOR_PASS_FRAGMENT_SHADER_SOURCE).toContain("uniform mat3 u_wbMatrix;");
    expect(COLOR_PASS_FRAGMENT_SHADER_SOURCE).toContain("uniform float u_pointCurveLutSize;");
    expect(SPATIAL_DISPLAY_PASS_FRAGMENT_SHADER_SOURCE).toContain("uniform int u_processVersion;");
    expect(SPATIAL_DISPLAY_PASS_FRAGMENT_SHADER_SOURCE).toContain("uniform int u_ditherEnabled;");
  });

  it("7. Web local .CR3 preview-vs-export WYSIWYG gate & v0.81.0 Service Worker bump", () => {
    // Valid .CR3 with embedded trak[0] JPEG must NOT be overwritten by WASM rawler
    expect(shouldScheduleWasmRawUpgradeForPhoto("cr3", "image/jpeg", true)).toBe(false);
    expect(shouldScheduleWasmRawUpgradeForPhoto("CR3", "image/jpeg", true)).toBe(false);
    // .CR3 without valid trak[0] or SVG placeholder DOES fall back to WASM rawler
    expect(shouldScheduleWasmRawUpgradeForPhoto("cr3", "image/jpeg", false)).toBe(true);
    expect(shouldScheduleWasmRawUpgradeForPhoto("cr3", "image/svg+xml", false)).toBe(true);
    // Non-CR3 RAW formats still upgrade via WASM rawler
    for (const ext of ["nef", "arw", "dng", "raf", "cr2", "orf", "rw2"]) {
      expect(shouldScheduleWasmRawUpgradeForPhoto(ext, "image/jpeg", false)).toBe(true);
    }

    // public/sw.js bumped to v0.81.0+ (currently v0.82.0)
    expect(swText).toMatch(/const CACHE_VERSION = "v0\.(8[1-9]|9\d)\.\d+";/);
  });

  it("8. Regression: Strict 1000-step monotonicity across Y in [0.0001..4.0] & sunset hue stability", () => {
    const cases: Array<{ name: string; patch: Partial<ReturnType<typeof createDefaultEditSettings>> }> = [
      { name: "Highlights -100", patch: { highlights: -100 } },
      { name: "Exposure +1.5 + Highlights -100", patch: { exposure: 1.5, highlights: -100 } },
      { name: "Shadows -100", patch: { shadows: -100 } },
      { name: "Whites -100", patch: { whites: -100 } },
      { name: "Contrast +100", patch: { contrast: 100 } },
      { name: "Exposure +2.0 + Contrast +100", patch: { exposure: 2.0, contrast: 100 } },
    ];

    for (const { name, patch } of cases) {
      const edits = { ...createDefaultEditSettings(), ...patch };
      const basic = precomputeBasicParams(edits);
      let prevOut = -1;
      for (let i = 0; i <= 1000; i++) {
        const yLin = 0.0001 + (3.9999 * i) / 1000;
        const cSrgb = linearToSrgb(yLin);
        const [ro, go, bo] = applyV2StageBToneToRgb(cSrgb, cSrgb, cSrgb, basic);
        const yOut = 0.2126 * ro + 0.7152 * go + 0.0722 * bo;
        expect(yOut, `${name} reversed at step ${i} (Y=${yLin.toFixed(4)})`).toBeGreaterThanOrEqual(
          prevOut - 1e-6
        );
        prevOut = yOut;
      }
    }

    // SDR Highlights -100 white anchor >= 220, top-30% span >= 30 LSB, Whites -60 delta >= 25 LSB
    const hNeg100 = { ...createDefaultEditSettings(), highlights: -100 };
    const [w100] = applyEditSettingsToRgb(1, 1, 1, hNeg100);
    const [w70] = applyEditSettingsToRgb(0.7, 0.7, 0.7, hNeg100);
    expect(w100 * 255).toBeGreaterThanOrEqual(220);
    expect((w100 - w70) * 255).toBeGreaterThanOrEqual(30);

    const [wDecoupled] = applyEditSettingsToRgb(1, 1, 1, {
      ...hNeg100,
      whites: -60,
    });
    expect((w100 - wDecoupled) * 255).toBeGreaterThanOrEqual(25);

    // Shield 2: tiny +0.01 EV exposure shift has zero dark ring / near-zero error on SDR white
    const [tinyEvWhite] = applyEditSettingsToRgb(1, 1, 1, {
      ...createDefaultEditSettings(),
      exposure: 0.01,
    });
    expect(tinyEvWhite * 255).toBeGreaterThanOrEqual(254.9);

    // Sunset ramp hue shift under Exposure +1.5, Highlights -100: mean < 3.0 deg Lab, bright sunset < 4.5 deg Lab
    const sunsetRamp: Array<[number, number, number]> = [
      [200 / 255, 110 / 255, 55 / 255],
      [215 / 255, 105 / 255, 48 / 255],
      [220 / 255, 120 / 255, 60 / 255],
      [230 / 255, 145 / 255, 75 / 255],
      [250 / 255, 165 / 255, 85 / 255],
    ];
    const sunsetEdits = { ...createDefaultEditSettings(), exposure: 1.5, highlights: -100 };
    let driftSum = 0;
    for (const [r, g, b] of sunsetRamp) {
      const [ro, go, bo] = applyEditSettingsToRgb(r, g, b, sunsetEdits);
      const drift = angularDiffDeg(labHueDeg(r, g, b), labHueDeg(ro, go, bo));
      expect(drift).toBeLessThan(4.5);
      driftSum += drift;
    }
    expect(driftSum / sunsetRamp.length).toBeLessThan(3.0);
  });

  it("9. Regression: Smooth perceptual-toe Shadows caps deep-shadow step jumps (0..64 sRGB)", () => {
    const extremeLift = {
      ...createDefaultEditSettings(),
      shadows: 100,
      exposure: 2.0,
      contrast: 30,
    };
    const shadowsOnly = { ...createDefaultEditSettings(), shadows: 100 };
    const shadowsNeg = { ...createDefaultEditSettings(), shadows: -100 };

    let maxJumpExtreme = 0;
    const extremeOuts: number[] = [applyEditSettingsToRgb(0, 0, 0, extremeLift)[0] * 255];
    let maxJumpSolo = 0;
    let prevSolo = applyEditSettingsToRgb(0, 0, 0, shadowsOnly)[0] * 255;
    let prevNeg = applyEditSettingsToRgb(0, 0, 0, shadowsNeg)[0] * 255;

    for (let code = 1; code <= 64; code++) {
      const c = code / 255;
      const curExtreme = applyEditSettingsToRgb(c, c, c, extremeLift)[0] * 255;
      const prevExtreme = extremeOuts[code - 1];
      maxJumpExtreme = Math.max(maxJumpExtreme, curExtreme - prevExtreme);
      expect(curExtreme).toBeGreaterThanOrEqual(prevExtreme - 1e-4);
      extremeOuts.push(curExtreme);

      const curSolo = applyEditSettingsToRgb(c, c, c, shadowsOnly)[0] * 255;
      maxJumpSolo = Math.max(maxJumpSolo, curSolo - prevSolo);
      expect(curSolo).toBeGreaterThanOrEqual(prevSolo - 1e-4);
      prevSolo = curSolo;

      const curNeg = applyEditSettingsToRgb(c, c, c, shadowsNeg)[0] * 255;
      expect(curNeg).toBeGreaterThanOrEqual(prevNeg - 1e-4);
      prevNeg = curNeg;
    }

    // 4-step band-averaged adjacent slope stays <= 4.5 LSB and single-code peak <= 4.6 LSB (down from 10.31 LSB!)
    let maxBandAvgJump = 0;
    for (let code = 4; code <= 64; code++) {
      maxBandAvgJump = Math.max(maxBandAvgJump, (extremeOuts[code] - extremeOuts[code - 4]) / 4);
    }
    expect(maxBandAvgJump).toBeLessThanOrEqual(4.5);
    expect(maxJumpExtreme).toBeLessThanOrEqual(4.6);
    expect(maxJumpSolo).toBeLessThanOrEqual(3.0);
  });

  it("10. Regression: Bradford WB full-range sensitivity sweep [-100..+95] (zero dead zone) & 2700K tungsten", () => {
    for (let temp = -100; temp <= 95; temp += 5) {
      const m0 = buildBradfordWbMatrix(temp, 0);
      const m1 = buildBradfordWbMatrix(temp + 5, 0);
      let frobSq = 0;
      for (let k = 0; k < 9; k++) {
        const d = m1[k] - m0[k];
        frobSq += d * d;
      }
      expect(
        Math.sqrt(frobSq),
        `Dead zone detected between temp=${temp} and temp=${temp + 5}`
      ).toBeGreaterThan(1e-3);
    }

    // 2700K warm incandescent swatch (linear illuminant ratio ~ [1.0, 0.56, 0.21] -> sRGB ~ [240, 187, 122])
    const s2700: [number, number, number] = [240 / 255, 187 / 255, 122 / 255];
    const solved2700 = computeNeutralizingWb(s2700[0], s2700[1], s2700[2]);
    expect(solved2700.temperature).toBeLessThan(-40);
    const [nr, ng, nb] = applyEditSettingsToRgb(s2700[0], s2700[1], s2700[2], {
      ...createDefaultEditSettings(),
      temperature: solved2700.temperature,
      tint: solved2700.tint,
    });
    const residLsb = (Math.max(nr, ng, nb) - Math.min(nr, ng, nb)) * 255;
    expect(residLsb).toBeLessThan(2.0);
  });
});
