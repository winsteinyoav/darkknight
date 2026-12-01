import { describe, expect, it } from "vitest";
import { createDefaultHslAdjustments } from "../../types/darkknight";
import {
  applyCurveTatDelta,
  applyHslTatDelta,
  computeCurveTatWeights,
  computeHslTatWeights,
  computeTatDragDelta,
  formatCurveTatHudLabel,
  formatHslTatHudLabel,
} from "../tatMath";

describe("ARCH-051: Targeted Adjustment Tool (TAT) Math — HSL & Parametric Tone Curve", () => {
  it("computes exact single-band and 2-band bracketing linear weights across the 8 HSL hue stops", () => {
    // Pure blue (240 deg) -> single band Blue (weight 1)
    const pureBlue = computeHslTatWeights(0.1, 0.1, 0.9);
    expect(pureBlue.hue).toBeCloseTo(240, 2);
    expect(pureBlue.weights).toHaveLength(1);
    expect(pureBlue.weights[0]).toMatchObject({ band: "blue", label: "Blues", weight: 1 });

    // Sky cyan-blue (225 deg = 75% Blue, 25% Aqua)
    // HSV (H=225, S=1, V=1) -> R=0, G=0.25, B=1.0
    const skyBlue = computeHslTatWeights(0, 0.25, 1.0);
    expect(skyBlue.hue).toBeCloseTo(225, 2);
    expect(skyBlue.weights).toHaveLength(2);
    expect(skyBlue.weights[0].band).toBe("blue");
    expect(skyBlue.weights[0].weight).toBeCloseTo(0.75, 4);
    expect(skyBlue.weights[1].band).toBe("aqua");
    expect(skyBlue.weights[1].weight).toBeCloseTo(0.25, 4);

    // Wrap-around Magenta (315 deg) -> Red (360 deg): H=337.5 -> R=1, G=0, B=0.375
    const rose = computeHslTatWeights(1, 0, 0.375);
    expect(rose.hue).toBeCloseTo(337.5, 2);
    expect(rose.weights).toHaveLength(2);
    expect(rose.weights[0].weight + rose.weights[1].weight).toBeCloseTo(1.0, 6);
    expect(rose.weights.map((w) => w.band).sort()).toEqual(["magenta", "red"]);

    // 0..255 auto-scaling & neutral gray safety (zero NaN)
    const green255 = computeHslTatWeights(20, 220, 20);
    expect(green255.weights[0].band).toBe("green");
    const gray = computeHslTatWeights(0.5, 0.5, 0.5);
    expect(Number.isFinite(gray.hue)).toBe(true);
    expect(gray.weights).toHaveLength(1);
  });

  it("applies proportional HSL TAT deltas immutably with [-100, 100] clamping and studio HUD formatting", () => {
    const base = createDefaultHslAdjustments();
    const sky = computeHslTatWeights(0, 0.25, 1.0); // 75% Blue, 25% Aqua
    const next = applyHslTatDelta(base, sky.weights, "s", 32);

    expect(base.blue.s).toBe(0); // immutable
    expect(next.blue.s).toBe(24);
    expect(next.aqua.s).toBe(8);
    expect(next.red.s).toBe(0);
    expect(formatHslTatHudLabel(sky.weights, next, "s")).toBe("Blues +24 • Aquas +8");

    // Clamps cleanly at +100 / -100
    const clamped = applyHslTatDelta(base, sky.weights, "l", 400);
    expect(clamped.blue.l).toBe(100);
    expect(clamped.aqua.l).toBe(100);
  });

  it("computes normalized 4-zone Parametric Tone Curve weights matching evalCurveChannel Gaussian centers", () => {
    const zones = [
      { lum: 0.15, expectedPeak: "shadows" as const },
      { lum: 0.38, expectedPeak: "darks" as const },
      { lum: 0.62, expectedPeak: "lights" as const },
      { lum: 0.85, expectedPeak: "highlights" as const },
    ];

    for (const z of zones) {
      const w = computeCurveTatWeights(z.lum, z.lum, z.lum);
      expect(w.luminance).toBeCloseTo(z.lum, 4);
      expect(w.shadows + w.darks + w.lights + w.highlights).toBeCloseTo(1.0, 6);
      const peak = Math.max(w.shadows, w.darks, w.lights, w.highlights);
      expect(w[z.expectedPeak]).toBe(peak);
    }

    const baseCurve = { curveShadows: 0, curveDarks: 0, curveLights: 0, curveHighlights: 0 };
    const brightWeights = computeCurveTatWeights(0.7, 0.7, 0.7);
    const nextCurve = applyCurveTatDelta(baseCurve, brightWeights, 40);
    expect(nextCurve.curveLights).toBeGreaterThan(0);
    expect(nextCurve.curveHighlights).toBeGreaterThan(0);
    expect(nextCurve.curveLights + nextCurve.curveHighlights).toBeGreaterThan(30);

    const hud = formatCurveTatHudLabel(brightWeights, nextCurve);
    expect(hud).toContain("Lights +");
    expect(hud).toContain("Highlights +");
  });

  it("scales drag sensitivity by 0.5 normal and 0.125 (0.25x) when Shift is held", () => {
    expect(computeTatDragDelta(200, 140, false)).toBeCloseTo(30, 6);
    expect(computeTatDragDelta(200, 140, true)).toBeCloseTo(7.5, 6);
    expect(computeTatDragDelta(200, 240, false)).toBeCloseTo(-20, 6);
  });
});
