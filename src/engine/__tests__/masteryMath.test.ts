import { describe, expect, it } from "vitest";
import {
  applyCalibrationPixel,
  applySpotsToImageBuffer,
  blendSpotPixel,
  buildComposedPointCurveLutRGBA8,
  buildPointCurveLut256,
  buildPointCurveSvgPath,
  computeAutoSpotSource,
  computeCalibrationMatrix,
  computeSpotFeatherAlpha,
  evaluateFritschCarlsonSpline,
  serializeDkPreset,
  validateDkPresetJson,
} from "../masteryMath";
import {
  CALIBRATION_SLIDER_SPECS,
  CurvePoint,
  DEFAULT_CALIBRATION,
  DEFAULT_SPOT_RADIUS,
  MAX_CURVE_POINTS,
  SpotRemoval,
  clampCalibration,
  clampSpotFeather,
  clampSpotOpacity,
  clampSpotRadius,
  createDefaultPointCurves,
  createIdentityCurve,
  formatCalibrationValue,
  hasCalibrationEdits,
  hasPointCurveEdits,
  isIdentityCurve,
  sanitizeCurvePoints,
} from "../../types/masteryTools";

// ============================================================================
// 1. Curve Sanitization & Identity Helpers
// ============================================================================

describe("Point Curve Sanitization & Identity Helpers", () => {
  it("detects identity curves and non-identity curves accurately", () => {
    expect(isIdentityCurve(createIdentityCurve())).toBe(true);
    expect(isIdentityCurve([{ x: 0.0005, y: 0.0005 }, { x: 0.9995, y: 0.9995 }])).toBe(
      true
    );
    expect(
      isIdentityCurve([
        { x: 0, y: 0.2 },
        { x: 1, y: 1 },
      ])
    ).toBe(false);
    expect(
      isIdentityCurve([
        { x: 0, y: 0 },
        { x: 0.5, y: 0.5 },
        { x: 1, y: 1 },
      ])
    ).toBe(false);

    const defCurves = createDefaultPointCurves();
    expect(hasPointCurveEdits(defCurves)).toBe(false);
    expect(
      hasPointCurveEdits({
        ...defCurves,
        pointCurveBlue: [
          { x: 0, y: 0.15 },
          { x: 1, y: 1 },
        ],
      })
    ).toBe(true);
  });

  it("sorts unsorted control points, clamps to [0,1], merges close x values, and caps at 16", () => {
    const messy: CurvePoint[] = [
      { x: 1.4, y: 1.2 },
      { x: 0.5, y: 0.6 },
      { x: -0.2, y: -0.1 },
      { x: 0.502, y: 0.65 }, // within 0.005 of 0.5 -> merged
    ];
    const clean = sanitizeCurvePoints(messy);
    expect(clean.length).toBe(3);
    expect(clean[0]).toEqual({ x: 0, y: 0 });
    expect(clean[1]).toEqual({ x: 0.502, y: 0.65 });
    expect(clean[2]).toEqual({ x: 1, y: 1 });

    // Falls back to identity when < 2 valid points
    expect(sanitizeCurvePoints([])).toEqual(createIdentityCurve());
    expect(sanitizeCurvePoints([{ x: 0.5, y: 0.5 }])).toEqual(
      createIdentityCurve()
    );

    // Caps at MAX_CURVE_POINTS (16) while preserving first and last anchors
    const dense: CurvePoint[] = Array.from({ length: 30 }, (_, i) => ({
      x: i / 29,
      y: i / 29,
    }));
    const capped = sanitizeCurvePoints(dense);
    expect(capped.length).toBe(MAX_CURVE_POINTS);
    expect(capped[0]).toEqual({ x: 0, y: 0 });
    expect(capped[capped.length - 1]).toEqual({ x: 1, y: 1 });
  });
});

// ============================================================================
// 2. Fritsch–Carlson Monotonic Cubic Hermite Spline & LUTs
// ============================================================================

describe("evaluateFritschCarlsonSpline & Point Curve LUTs", () => {
  it("evaluates identity curve exactly across [0, 1]", () => {
    const id = createIdentityCurve();
    for (let i = 0; i <= 20; i++) {
      const x = i / 20;
      expect(evaluateFritschCarlsonSpline(id, x)).toBeCloseTo(x, 6);
    }
  });

  it("passes exactly through every control point anchor", () => {
    const sCurve: CurvePoint[] = [
      { x: 0, y: 0.05 },
      { x: 0.25, y: 0.16 },
      { x: 0.5, y: 0.5 },
      { x: 0.75, y: 0.84 },
      { x: 1, y: 0.96 },
    ];
    for (const pt of sCurve) {
      expect(evaluateFritschCarlsonSpline(sCurve, pt.x)).toBeCloseTo(pt.y, 6);
    }
  });

  it("strictly preserves monotonicity with ZERO overshoot on steep step + flat plateau curves", () => {
    // Classic overshoot stress test: flat plateau -> steep jump -> flat plateau
    const stepPlateau: CurvePoint[] = [
      { x: 0.0, y: 0.1 },
      { x: 0.3, y: 0.1 },
      { x: 0.35, y: 0.9 },
      { x: 1.0, y: 0.9 },
    ];

    let prev = evaluateFritschCarlsonSpline(stepPlateau, 0);
    for (let i = 1; i <= 400; i++) {
      const x = i / 400;
      const y = evaluateFritschCarlsonSpline(stepPlateau, x);
      // Must NEVER dip below 0.1 or overshoot above 0.9, and must be non-decreasing
      expect(y).toBeGreaterThanOrEqual(0.1 - 1e-6);
      expect(y).toBeLessThanOrEqual(0.9 + 1e-6);
      expect(y).toBeGreaterThanOrEqual(prev - 1e-6);
      prev = y;
    }
  });

  it("handles lifted matte blacks (0, 0.2) and muted whites (1, 0.85) plus flat endpoint clamping", () => {
    const matte: CurvePoint[] = [
      { x: 0.0, y: 0.2 },
      { x: 1.0, y: 0.85 },
    ];
    expect(evaluateFritschCarlsonSpline(matte, 0)).toBeCloseTo(0.2, 6);
    expect(evaluateFritschCarlsonSpline(matte, 1)).toBeCloseTo(0.85, 6);
    expect(evaluateFritschCarlsonSpline(matte, 0.5)).toBeCloseTo(0.525, 6);

    // Shifted endpoint x anchors clamp flat outside [pts[0].x, pts[n-1].x]
    const insetEndpoints: CurvePoint[] = [
      { x: 0.15, y: 0.1 },
      { x: 0.85, y: 0.9 },
    ];
    expect(evaluateFritschCarlsonSpline(insetEndpoints, 0.0)).toBeCloseTo(
      0.1,
      6
    );
    expect(evaluateFritschCarlsonSpline(insetEndpoints, 0.1)).toBeCloseTo(
      0.1,
      6
    );
    expect(evaluateFritschCarlsonSpline(insetEndpoints, 0.95)).toBeCloseTo(
      0.9,
      6
    );
  });

  it("builds accurate 256-entry Float32 LUT and composed RGBA8 LUT (AC-7.2 & AC-7.6)", () => {
    const lutId = buildPointCurveLut256(createIdentityCurve());
    expect(lutId.length).toBe(256);
    expect(lutId[0]).toBeCloseTo(0, 6);
    expect(lutId[128]).toBeCloseTo(128 / 255, 6);
    expect(lutId[255]).toBeCloseTo(1, 6);

    // Lifting pointCurveRgb[0].y = 0.2 raises black pixels (i=0) to ~51/255
    const liftedCurves = {
      ...createDefaultPointCurves(),
      pointCurveRgb: [
        { x: 0, y: 0.2 },
        { x: 1, y: 1 },
      ],
    };
    const composed = buildComposedPointCurveLutRGBA8(liftedCurves);
    expect(composed.length).toBe(256 * 4);
    expect(composed[0]).toBe(51); // R at black
    expect(composed[1]).toBe(51); // G at black
    expect(composed[2]).toBe(51); // B at black
    expect(composed[3]).toBe(255); // Alpha

    // Lifting Blue channel shadows shifts dark pixels visibly bluer while keeping R/G neutral
    const blueShadowCurves = {
      ...createDefaultPointCurves(),
      pointCurveBlue: [
        { x: 0, y: 0.3 },
        { x: 0.5, y: 0.55 },
        { x: 1, y: 1 },
      ],
    };
    const composedBlue = buildComposedPointCurveLutRGBA8(blueShadowCurves);
    expect(composedBlue[0]).toBe(0);
    expect(composedBlue[1]).toBe(0);
    expect(composedBlue[2]).toBeGreaterThanOrEqual(75);
  });

  it("generates a valid SVG path string spanning the padded plot area", () => {
    const d = buildPointCurveSvgPath(createIdentityCurve(), 220, 160, 10, 10, 32);
    expect(d.startsWith("M10.00,150.00")).toBe(true);
    expect(d.endsWith("L210.00,10.00")).toBe(true);
    expect(d.includes("NaN")).toBe(false);
  });
});

// ============================================================================
// 3. Camera Color Calibration — Exact White Preservation & Primary Shifts
// ============================================================================

describe("Camera Color Calibration (computeCalibrationMatrix & applyCalibrationPixel)", () => {
  it("defines all 7 calibration sliders and clamps/formats cleanly", () => {
    expect(CALIBRATION_SLIDER_SPECS.length).toBe(7);
    expect(hasCalibrationEdits(DEFAULT_CALIBRATION)).toBe(false);
    expect(formatCalibrationValue(42)).toBe("+42");
    expect(formatCalibrationValue(-18)).toBe("-18");
    expect(formatCalibrationValue(0)).toBe("0");

    const clamped = clampCalibration({ calBlueHue: -250, calRedSat: 180 });
    expect(clamped.calBlueHue).toBe(-100);
    expect(clamped.calRedSat).toBe(100);
    expect(hasCalibrationEdits(clamped)).toBe(true);
  });

  it("returns an exact 3x3 identity matrix when all 7 calibration sliders are 0", () => {
    const m = computeCalibrationMatrix(DEFAULT_CALIBRATION);
    expect(m[0]).toBeCloseTo(1, 6);
    expect(m[1]).toBeCloseTo(0, 6);
    expect(m[2]).toBeCloseTo(0, 6);
    expect(m[3]).toBeCloseTo(0, 6);
    expect(m[4]).toBeCloseTo(1, 6);
    expect(m[5]).toBeCloseTo(0, 6);
    expect(m[6]).toBeCloseTo(0, 6);
    expect(m[7]).toBeCloseTo(0, 6);
    expect(m[8]).toBeCloseTo(1, 6);
  });

  it("strictly preserves pure white (1,1,1) -> (1,1,1) and neutral grays across extreme primary adjustments", () => {
    const extremeConfigs = [
      { calBlueHue: -100, calBlueSat: 80 },
      { calRedHue: 100, calRedSat: 100, calGreenHue: -100, calGreenSat: -80 },
      {
        calRedHue: -75,
        calRedSat: 90,
        calGreenHue: 60,
        calGreenSat: 50,
        calBlueHue: -100,
        calBlueSat: 100,
      },
      { calRedSat: -100, calGreenSat: -100, calBlueSat: -100 },
    ];

    for (const cfg of extremeConfigs) {
      const m = computeCalibrationMatrix(cfg);
      // Every row of M must sum to 1.0
      expect(m[0] + m[1] + m[2]).toBeCloseTo(1, 5);
      expect(m[3] + m[4] + m[5]).toBeCloseTo(1, 5);
      expect(m[6] + m[7] + m[8]).toBeCloseTo(1, 5);

      // Pure white -> exact pure white
      const [wr, wg, wb] = applyCalibrationPixel(1, 1, 1, cfg);
      expect(wr).toBeCloseTo(1, 5);
      expect(wg).toBeCloseTo(1, 5);
      expect(wb).toBeCloseTo(1, 5);

      // Neutral mid-gray (0.5, 0.5, 0.5) -> exact neutral mid-gray
      const [gr, gg, gb] = applyCalibrationPixel(0.5, 0.5, 0.5, cfg);
      expect(gr).toBeCloseTo(0.5, 5);
      expect(gg).toBeCloseTo(0.5, 5);
      expect(gb).toBeCloseTo(0.5, 5);
    }
  });

  it("shifts blue pixels toward cyan under calBlueHue = -100, calBlueSat = +80 (AC-7.2 & AC-7.7)", () => {
    const [r, g, b] = applyCalibrationPixel(0.1, 0.2, 0.9, {
      calBlueHue: -100,
      calBlueSat: 80,
    });
    // Green channel rises substantially (blue primary shifted toward cyan)
    expect(g).toBeGreaterThan(0.32);
    expect(b).toBeGreaterThan(0.75);
    // Red stays low
    expect(r).toBeLessThan(0.15);
  });

  it("applies calShadowTint exclusively to shadows while leaving pure white (1,1,1) untouched", () => {
    // Positive shadow tint = magenta shadows (r+, g-, b+)
    const [sr, sg, sb] = applyCalibrationPixel(0.2, 0.2, 0.2, {
      calShadowTint: 80,
    });
    expect(sr).toBeGreaterThan(0.2);
    expect(sb).toBeGreaterThan(0.2);
    expect(sg).toBeLessThan(0.2);

    // Pure white has lum = 1.0 -> (1 - lum)^2 = 0 -> untouched
    const [wr, wg, wb] = applyCalibrationPixel(1, 1, 1, {
      calShadowTint: 100,
    });
    expect(wr).toBeCloseTo(1, 6);
    expect(wg).toBeCloseTo(1, 6);
    expect(wb).toBeCloseTo(1, 6);
  });
});

// ============================================================================
// 4. Spot Removal — Auto Source Clamping & Heal/Clone Blending
// ============================================================================

describe("Spot Removal Math (computeAutoSpotSource, Heal & Clone)", () => {
  it("computes Section 5.1 default offset (+0.07, -0.03) for interior clicks", () => {
    const src = computeAutoSpotSource(0.5, 0.5, DEFAULT_SPOT_RADIUS);
    expect(src.sourceX).toBeCloseTo(0.57, 4);
    expect(src.sourceY).toBeCloseTo(0.47, 4);
  });

  it("clamps auto source strictly within [0.05, 0.95] and flips cleanly near edges", () => {
    const corners: [number, number, number][] = [
      [0.98, 0.02, 0.028],
      [0.01, 0.99, 0.028],
      [0.95, 0.95, 0.12],
      [0.02, 0.02, 0.15],
    ];

    for (const [tx, ty, radius] of corners) {
      const { sourceX, sourceY } = computeAutoSpotSource(tx, ty, radius);
      expect(sourceX).toBeGreaterThanOrEqual(0.05);
      expect(sourceX).toBeLessThanOrEqual(0.95);
      expect(sourceY).toBeGreaterThanOrEqual(0.05);
      expect(sourceY).toBeLessThanOrEqual(0.95);
      // Must not collapse directly onto the target point
      const dist = Math.hypot(sourceX - tx, sourceY - ty);
      expect(dist).toBeGreaterThan(0.05);
    }

    expect(clampSpotRadius(0.0001)).toBe(0.005);
    expect(clampSpotRadius(0.5)).toBe(0.15);
    expect(clampSpotFeather(150)).toBe(100);
    expect(clampSpotOpacity(0)).toBe(1);
  });

  it("computes smooth radial feather alpha (1 at center, 0 outside radius, scaled by opacity)", () => {
    const spot: SpotRemoval = {
      id: "s1",
      mode: "clone",
      targetX: 0.5,
      targetY: 0.5,
      sourceX: 0.7,
      sourceY: 0.5,
      radius: 0.1,
      feather: 50,
      opacity: 80,
    };
    expect(computeSpotFeatherAlpha(0.5, 0.5, spot, 1.0)).toBeCloseTo(0.8, 5);
    expect(computeSpotFeatherAlpha(0.575, 0.5, spot, 1.0)).toBeGreaterThan(0);
    expect(computeSpotFeatherAlpha(0.575, 0.5, spot, 1.0)).toBeLessThan(0.8);
    expect(computeSpotFeatherAlpha(0.61, 0.5, spot, 1.0)).toBe(0);
  });

  it("copies exact source pixels in Clone mode and matches target ring mean in Heal mode", () => {
    // Clone mode: direct copy at alpha = 1
    const cloned = blendSpotPixel([0.1, 0.1, 0.1], [0.8, 0.2, 0.4], 1.0, "clone");
    expect(cloned[0]).toBeCloseTo(0.8, 6);
    expect(cloned[1]).toBeCloseTo(0.2, 6);
    expect(cloned[2]).toBeCloseTo(0.4, 6);

    // Heal mode: FULL 1.00 seamless illumination match: src + 1.00 * (tgtMean - srcMean)
    // srcRgb = (0.3, 0.3, 0.3), srcMean = (0.2, 0.2, 0.2) (texture delta +0.1),
    // tgtMean = (0.6, 0.6, 0.6) -> expected = 0.3 + (0.6 - 0.2) * 1.0 = 0.7
    const healed = blendSpotPixel(
      [0.1, 0.1, 0.1],
      [0.3, 0.3, 0.3],
      1.0,
      "heal",
      [0.6, 0.6, 0.6],
      [0.2, 0.2, 0.2]
    );
    expect(healed[0]).toBeCloseTo(0.7, 5);
    expect(healed[1]).toBeCloseTo(0.7, 5);
    expect(healed[2]).toBeCloseTo(0.7, 5);
  });

  it("applies Clone spot cleanly on an RGBA image buffer while keeping distant pixels and source immutable", () => {
    const w = 32;
    const h = 32;
    const src = new Uint8ClampedArray(w * h * 4);
    // Left half dark red (60, 20, 20), right half bright cyan (40, 220, 240)
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = (y * w + x) * 4;
        if (x < w / 2) {
          src[idx] = 60;
          src[idx + 1] = 20;
          src[idx + 2] = 20;
        } else {
          src[idx] = 40;
          src[idx + 1] = 220;
          src[idx + 2] = 240;
        }
        src[idx + 3] = 255;
      }
    }
    const origCopy = new Uint8ClampedArray(src);

    const spot: SpotRemoval = {
      id: "clone-test",
      mode: "clone",
      targetX: 0.25,
      targetY: 0.5,
      sourceX: 0.75,
      sourceY: 0.5,
      radius: 0.12,
      feather: 20,
      opacity: 100,
    };

    const result = applySpotsToImageBuffer(src, w, h, [spot]);

    // Original buffer untouched
    expect(src).toEqual(origCopy);

    // Center of target (x=8, y=16) now matches bright cyan source
    const tgtIdx = (16 * w + 8) * 4;
    expect(result[tgtIdx]).toBe(40);
    expect(result[tgtIdx + 1]).toBe(220);
    expect(result[tgtIdx + 2]).toBe(240);

    // Distant corner (0, 0) remains dark red
    expect(result[0]).toBe(60);
    expect(result[1]).toBe(20);
    expect(result[2]).toBe(20);
  });
});

// ============================================================================
// 5. `.dkpreset` JSON Validator & Serializer
// ============================================================================

describe(".dkpreset JSON Validator & Serializer", () => {
  it("round-trips a valid .dkpreset v1 JSON payload", () => {
    const json = serializeDkPreset("Teal & Orange Cinema", "Cinematic", {
      exposure: 0.35,
      calBlueHue: -65,
      calBlueSat: 40,
    });
    const res = validateDkPresetJson(json);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.preset.format).toBe("darkknight-preset");
      expect(res.preset.version).toBe(1);
      expect(res.preset.name).toBe("Teal & Orange Cinema");
      expect(res.preset.category).toBe("Cinematic");
      expect(res.preset.edits.calBlueHue).toBe(-65);
    }
  });

  it("rejects malformed JSON, unsupported format/version, or missing fields", () => {
    expect(validateDkPresetJson("{not valid json").ok).toBe(false);
    expect(validateDkPresetJson(null).ok).toBe(false);
    expect(validateDkPresetJson([]).ok).toBe(false);
    expect(
      validateDkPresetJson({
        format: "wrong-format",
        version: 1,
        name: "Test",
        category: "User",
        edits: {},
      }).ok
    ).toBe(false);
    expect(
      validateDkPresetJson({
        format: "darkknight-preset",
        version: 2,
        name: "Test",
        category: "User",
        edits: {},
      }).ok
    ).toBe(false);
    expect(
      validateDkPresetJson({
        format: "darkknight-preset",
        version: 1,
        name: "   ",
        category: "User",
        edits: {},
      }).ok
    ).toBe(false);
    expect(
      validateDkPresetJson({
        format: "darkknight-preset",
        version: 1,
        name: "Valid",
        category: "User",
        edits: null,
      }).ok
    ).toBe(false);
  });
});
