import { describe, expect, it } from "vitest";
import {
  DEFAULT_COLOR_TOOLS_SLICE,
  DEFAULT_CURVE_SETTINGS,
  DEFAULT_EFFECTS_SETTINGS,
  DEFAULT_HSL_SETTINGS,
  HSL_BANDS,
  clampColorToolsSlice,
  clampCurveSettings,
  clampEffectsSettings,
  clampHslSettings,
  clampSigned100,
  cloneHslWithValue,
  createDefaultCurveSettings,
  createDefaultHslSettings,
  formatSignedInt,
  hasColorToolsEdits,
  hasCurveEdits,
  hasEffectsEdits,
  hasHslEdits,
} from "../../types/colorTools";
import {
  applyClarity,
  applyDehaze,
  applyHslMixer,
  applyParametricCurveToRgb,
  applyVignette,
  buildToneCurveSvgPath,
  evaluateParametricCurve,
  hslToRgb,
  rgbToHsl,
  sampleToneCurvePoints,
} from "../colorToolsMath";

describe("colorTools types & clamping", () => {
  it("provides clean defaults and detects edits accurately", () => {
    expect(HSL_BANDS).toHaveLength(8);
    expect(hasCurveEdits(DEFAULT_CURVE_SETTINGS)).toBe(false);
    expect(hasHslEdits(DEFAULT_HSL_SETTINGS)).toBe(false);
    expect(hasEffectsEdits(DEFAULT_EFFECTS_SETTINGS)).toBe(false);
    expect(hasColorToolsEdits(DEFAULT_COLOR_TOOLS_SLICE)).toBe(false);

    expect(
      hasCurveEdits({ ...DEFAULT_CURVE_SETTINGS, curveLights: 15 })
    ).toBe(true);
    expect(
      hasHslEdits(cloneHslWithValue(createDefaultHslSettings(), "blue", "s", -50))
    ).toBe(true);
    expect(
      hasEffectsEdits({ ...DEFAULT_EFFECTS_SETTINGS, vignette: -40 })
    ).toBe(true);
  });

  it("clamps out-of-range values, NaN, Infinity, and -0 cleanly", () => {
    expect(clampSigned100(250)).toBe(100);
    expect(clampSigned100(-180)).toBe(-100);
    expect(clampSigned100(Number.NaN)).toBe(0);
    expect(clampSigned100(Number.POSITIVE_INFINITY)).toBe(0);
    expect(Object.is(clampSigned100(-0), 0)).toBe(true);

    const curve = clampCurveSettings({
      curveHighlights: 500,
      curveShadows: -999,
      curveLights: Number.NaN,
    });
    expect(curve).toEqual({
      curveHighlights: 100,
      curveLights: 0,
      curveDarks: 0,
      curveShadows: -100,
    });

    const hsl = clampHslSettings({
      red: { h: 140, s: -220, l: Number.NaN },
      blue: { s: -100 },
    });
    expect(hsl.red).toEqual({ h: 100, s: -100, l: 0 });
    expect(hsl.blue).toEqual({ h: 0, s: -100, l: 0 });
    expect(hsl.magenta).toEqual({ h: 0, s: 0, l: 0 });

    const effects = clampEffectsSettings({
      clarity: 120,
      dehaze: -130,
      vignette: 42,
    });
    expect(effects).toEqual({ clarity: 100, dehaze: -100, vignette: 42 });

    const slice = clampColorToolsSlice({
      curveLights: 50,
      vignette: -75,
      hsl: { ...createDefaultHslSettings(), aqua: { h: 10, s: 20, l: 30 } },
    });
    expect(hasColorToolsEdits(slice)).toBe(true);
    expect(slice.hsl.aqua).toEqual({ h: 10, s: 20, l: 30 });

    expect(formatSignedInt(0)).toBe("0");
    expect(formatSignedInt(-0)).toBe("0");
    expect(formatSignedInt(42)).toBe("+42");
    expect(formatSignedInt(-18)).toBe("-18");
  });
});

describe("Parametric 4-Zone Tone Curve (Stage C)", () => {
  it("acts as an exact identity across [0, 1] when all 4 sliders are 0", () => {
    for (let i = 0; i <= 20; i++) {
      const x = i / 20;
      expect(evaluateParametricCurve(x, DEFAULT_CURVE_SETTINGS)).toBeCloseTo(
        x,
        6
      );
    }
  });

  it("strictly anchors black (0 -> 0) and white (1 -> 1) endpoints even at extreme slider values", () => {
    const extremeMax = {
      curveHighlights: 100,
      curveLights: 100,
      curveDarks: 100,
      curveShadows: 100,
    };
    const extremeMin = {
      curveHighlights: -100,
      curveLights: -100,
      curveDarks: -100,
      curveShadows: -100,
    };

    expect(evaluateParametricCurve(0, extremeMax)).toBe(0);
    expect(evaluateParametricCurve(1, extremeMax)).toBe(1);
    expect(evaluateParametricCurve(0, extremeMin)).toBe(0);
    expect(evaluateParametricCurve(1, extremeMin)).toBe(1);
  });

  it("selectively lifts/drops Shadows, Darks, Lights, and Highlights zones", () => {
    const shadowsUp = { ...createDefaultCurveSettings(), curveShadows: 100 };
    const darksDown = { ...createDefaultCurveSettings(), curveDarks: -80 };
    const lightsUp = { ...createDefaultCurveSettings(), curveLights: 80 };
    const highlightsDown = {
      ...createDefaultCurveSettings(),
      curveHighlights: -100,
    };

    // Shadows (+100) lifts 0.15 far more than 0.85
    const shadowLiftAt15 = evaluateParametricCurve(0.15, shadowsUp) - 0.15;
    const shadowLiftAt85 = evaluateParametricCurve(0.85, shadowsUp) - 0.85;
    expect(shadowLiftAt15).toBeGreaterThan(0.08);
    expect(shadowLiftAt15).toBeGreaterThan(shadowLiftAt85 * 10);

    // Darks (-80) drops 0.38 clearly
    expect(evaluateParametricCurve(0.38, darksDown)).toBeLessThan(0.38 - 0.1);

    // Lights (+80) lifts 0.62 clearly
    expect(evaluateParametricCurve(0.62, lightsUp)).toBeGreaterThan(0.62 + 0.1);

    // Highlights (-100) drops 0.85 far more than 0.15
    const hiDropAt85 = 0.85 - evaluateParametricCurve(0.85, highlightsDown);
    const hiDropAt15 = 0.15 - evaluateParametricCurve(0.15, highlightsDown);
    expect(hiDropAt85).toBeGreaterThan(0.08);
    expect(hiDropAt85).toBeGreaterThan(hiDropAt15 * 10);
  });

  it("increases midtone contrast with an S-curve (Lights +80, Darks -60)", () => {
    const sCurve = {
      ...createDefaultCurveSettings(),
      curveLights: 80,
      curveDarks: -60,
    };

    const lo = evaluateParametricCurve(0.35, sCurve);
    const hi = evaluateParametricCurve(0.65, sCurve);
    expect(lo).toBeLessThan(0.35);
    expect(hi).toBeGreaterThan(0.65);
    expect(hi - lo).toBeGreaterThan(0.65 - 0.35 + 0.18);

    const [r, g, b] = applyParametricCurveToRgb(0.35, 0.5, 0.65, sCurve);
    expect(r).toBeCloseTo(lo, 6);
    expect(b).toBeCloseTo(hi, 6);
    expect(g).toBeGreaterThanOrEqual(0);
    expect(g).toBeLessThanOrEqual(1);
  });

  it("samples 65 ordered points and updates SVG path geometry when curve changes", () => {
    const ptsDefault = sampleToneCurvePoints(DEFAULT_CURVE_SETTINGS, 64);
    expect(ptsDefault).toHaveLength(65);
    expect(ptsDefault[0]).toEqual({ x: 0, y: 0 });
    expect(ptsDefault[64]).toEqual({ x: 1, y: 1 });

    const defaultPath = buildToneCurveSvgPath(DEFAULT_CURVE_SETTINGS);
    const editedPath = buildToneCurveSvgPath({
      ...createDefaultCurveSettings(),
      curveLights: 80,
      curveDarks: -60,
    });
    expect(defaultPath.startsWith("M")).toBe(true);
    expect(editedPath).not.toBe(defaultPath);
  });
});

describe("RGB <-> HSL Conversion & 8-Channel HSL Mixer (Stage D)", () => {
  it("round-trips RGB -> HSL -> RGB across primaries, secondaries, and grays", () => {
    const samples: Array<[number, number, number]> = [
      [0, 0, 0],
      [1, 1, 1],
      [0.5, 0.5, 0.5],
      [0.9, 0.1, 0.1],
      [0.1, 0.85, 0.2],
      [0.15, 0.25, 0.92],
      [0.85, 0.75, 0.12],
      [0.72, 0.22, 0.81],
    ];

    for (const [r, g, b] of samples) {
      const [h, s, l] = rgbToHsl(r, g, b);
      const [rr, gg, bb] = hslToRgb(h, s, l);
      expect(rr).toBeCloseTo(r, 5);
      expect(gg).toBeCloseTo(g, 5);
      expect(bb).toBeCloseTo(b, 5);
    }

    expect(rgbToHsl(1, 0, 0)[0]).toBeCloseTo(0, 4);
    expect(rgbToHsl(1, 1, 0)[0]).toBeCloseTo(60, 4);
    expect(rgbToHsl(0, 1, 0)[0]).toBeCloseTo(120, 4);
    expect(rgbToHsl(0, 1, 1)[0]).toBeCloseTo(180, 4);
    expect(rgbToHsl(0, 0, 1)[0]).toBeCloseTo(240, 4);
    expect(rgbToHsl(1, 0, 1)[0]).toBeCloseTo(300, 4);
  });

  it("acts as an exact identity when all 24 HSL values are 0", () => {
    const [r, g, b] = applyHslMixer(0.73, 0.42, 0.19, DEFAULT_HSL_SETTINGS);
    expect(r).toBeCloseTo(0.73, 6);
    expect(g).toBeCloseTo(0.42, 6);
    expect(b).toBeCloseTo(0.19, 6);
  });

  it("leaves neutral grays completely untouched even under extreme HSL shifts", () => {
    const maxed = createDefaultHslSettings();
    for (const band of HSL_BANDS) {
      maxed[band.key] = { h: 100, s: 100, l: 100 };
    }
    const [r, g, b] = applyHslMixer(0.5, 0.5, 0.5, maxed);
    expect(r).toBeCloseTo(0.5, 6);
    expect(g).toBeCloseTo(0.5, 6);
    expect(b).toBeCloseTo(0.5, 6);
  });

  it("shifts Red hue selectively without touching Blue pixels", () => {
    const hsl = cloneHslWithValue(createDefaultHslSettings(), "red", "h", 100);

    // Pure red (H = 0) should shift toward orange (H = 30 -> G increases)
    const [rOut, gOut, bOut] = applyHslMixer(0.9, 0.1, 0.1, hsl);
    const [shiftedH] = rgbToHsl(rOut, gOut, bOut);
    expect(shiftedH).toBeCloseTo(30, 1);
    expect(gOut).toBeGreaterThan(0.4);
    expect(bOut).toBeCloseTo(0.1, 4);

    // Pure blue (H = 240) must remain completely unaffected
    const [br, bg, bb] = applyHslMixer(0.1, 0.1, 0.9, hsl);
    expect(br).toBeCloseTo(0.1, 5);
    expect(bg).toBeCloseTo(0.1, 5);
    expect(bb).toBeCloseTo(0.9, 5);
  });

  it("desaturates Blue selectively at blue.s = -100 while leaving Red vibrant", () => {
    const hsl = cloneHslWithValue(
      createDefaultHslSettings(),
      "blue",
      "s",
      -100
    );

    // Blue pixel becomes neutral gray (R == G == B)
    const [br, bg, bb] = applyHslMixer(0.1, 0.1, 0.9, hsl);
    expect(br).toBeCloseTo(bg, 5);
    expect(bg).toBeCloseTo(bb, 5);

    // Red pixel remains untouched and vibrant
    const [rr, rg, rb] = applyHslMixer(0.9, 0.1, 0.1, hsl);
    expect(rr).toBeCloseTo(0.9, 5);
    expect(rg).toBeCloseTo(0.1, 5);
    expect(rb).toBeCloseTo(0.1, 5);
  });

  it("handles circular red hue wrap-around near 350° smoothly", () => {
    const hsl = cloneHslWithValue(
      createDefaultHslSettings(),
      "red",
      "s",
      -100
    );
    const [r, g, b] = hslToRgb(350, 0.85, 0.5);
    const [rOut, gOut, bOut] = applyHslMixer(r, g, b, hsl);
    const [, sOrig] = rgbToHsl(r, g, b);
    const [, sOut] = rgbToHsl(rOut, gOut, bOut);
    // 350° is between magenta (315°) and red (360°), t = 35/45 ≈ 0.778
    expect(sOut).toBeLessThan(sOrig * 0.3);
  });

  it("adjusts band Luminance selectively for saturated greens", () => {
    const brightGreen = cloneHslWithValue(
      createDefaultHslSettings(),
      "green",
      "l",
      100
    );
    const darkGreen = cloneHslWithValue(
      createDefaultHslSettings(),
      "green",
      "l",
      -100
    );

    const [gr1, gg1, gb1] = applyHslMixer(0.1, 0.7, 0.1, brightGreen);
    const [gr2, gg2, gb2] = applyHslMixer(0.1, 0.7, 0.1, darkGreen);

    const [, , lOrig] = rgbToHsl(0.1, 0.7, 0.1);
    const [, , lBright] = rgbToHsl(gr1, gg1, gb1);
    const [, , lDark] = rgbToHsl(gr2, gg2, gb2);

    expect(lBright).toBeGreaterThan(lOrig + 0.15);
    expect(lDark).toBeLessThan(lOrig - 0.15);
  });
});

describe("Dehaze, Clarity & Post-Crop Vignette (Stages E & F)", () => {
  it("applies Dehaze with identity at 0, punch at positive, and veil at negative", () => {
    expect(applyDehaze(0.45, 0.55, 0.65, 0)).toEqual([0.45, 0.55, 0.65]);

    // Hazy low-contrast pixel
    const hazy: [number, number, number] = [0.42, 0.5, 0.62];
    const dehazed = applyDehaze(hazy[0], hazy[1], hazy[2], 80);
    const rehazed = applyDehaze(hazy[0], hazy[1], hazy[2], -80);

    // Positive dehaze boosts chroma separation (B - R grows)
    const origSpread = hazy[2] - hazy[0];
    const dehazedSpread = dehazed[2] - dehazed[0];
    const rehazedSpread = rehazed[2] - rehazed[0];

    expect(dehazedSpread).toBeGreaterThan(origSpread);
    expect(rehazedSpread).toBeLessThan(origSpread);

    // All channels stay clamped to [0, 1]
    for (const c of [...dehazed, ...rehazed]) {
      expect(c).toBeGreaterThanOrEqual(0);
      expect(c).toBeLessThanOrEqual(1);
    }
  });

  it("applies Clarity as midtone-weighted local contrast", () => {
    expect(applyClarity(0.6, 0.5, 0.4, 0.45, 0.45, 0.45, 0)).toEqual([
      0.6, 0.5, 0.4,
    ]);

    // Flat area (pixel === blur) is unaffected
    const flat = applyClarity(0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 100);
    expect(flat[0]).toBeCloseTo(0.5, 6);

    // Midtone edge (pixel brighter than blur) gets pushed brighter with +clarity and softer with -clarity
    const [cPos] = applyClarity(0.6, 0.6, 0.6, 0.45, 0.45, 0.45, 100);
    const [cNeg] = applyClarity(0.6, 0.6, 0.6, 0.45, 0.45, 0.45, -100);
    expect(cPos).toBeGreaterThan(0.6 + 0.08);
    expect(cNeg).toBeLessThan(0.6 - 0.08);

    // Extreme black/white endpoints have midMask = 0 so clarity doesn't clip them
    expect(applyClarity(0, 0, 0, 0.2, 0.2, 0.2, 100)).toEqual([0, 0, 0]);
    expect(applyClarity(1, 1, 1, 0.8, 0.8, 0.8, 100)).toEqual([1, 1, 1]);
  });

  it("applies Post-Crop Vignette symmetrically at corners while preserving center", () => {
    expect(applyVignette(0.6, 0.5, 0.4, 0, 0, 0)).toEqual([0.6, 0.5, 0.4]);

    // Center (0.5, 0.5) is completely untouched for both -100 and +100
    const centerDark = applyVignette(0.6, 0.5, 0.4, 0.5, 0.5, -100);
    const centerBright = applyVignette(0.6, 0.5, 0.4, 0.5, 0.5, 100);
    expect(centerDark).toEqual([0.6, 0.5, 0.4]);
    expect(centerBright).toEqual([0.6, 0.5, 0.4]);

    // Corner (0, 0) darkens significantly at -100
    const cornerTL = applyVignette(0.6, 0.5, 0.4, 0, 0, -100);
    const cornerBR = applyVignette(0.6, 0.5, 0.4, 1, 1, -100);
    expect(cornerTL[0]).toBeLessThan(0.15);
    expect(cornerTL[1]).toBeLessThan(0.12);
    expect(cornerTL[2]).toBeLessThan(0.1);
    // Radial symmetry across corners
    expect(cornerBR[0]).toBeCloseTo(cornerTL[0], 6);
    expect(cornerBR[1]).toBeCloseTo(cornerTL[1], 6);
    expect(cornerBR[2]).toBeCloseTo(cornerTL[2], 6);

    // Corner (1, 0) brightens toward white at +100
    const cornerLight = applyVignette(0.6, 0.5, 0.4, 1, 0, 100);
    expect(cornerLight[0]).toBeGreaterThan(0.8);
    expect(cornerLight[1]).toBeGreaterThan(0.78);
    expect(cornerLight[2]).toBeGreaterThan(0.75);
  });
});
