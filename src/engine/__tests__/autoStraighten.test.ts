import { describe, expect, it } from "vitest";
import {
  computeHorizonRulerAngle,
  detectHorizonAngle,
  detectVerticalKeystone,
  normalizeMod90Deg,
} from "../autoStraighten";

/**
 * Generates an anti-aliased synthetic landscape image with a horizon tilted by
 * `tiltDeg` clockwise in screen coordinates (positive slopes down-right).
 */
function makeTiltedHorizonRgba(
  width: number,
  height: number,
  tiltDeg: number
): Uint8ClampedArray {
  const rgba = new Uint8ClampedArray(width * height * 4);
  const rad = (tiltDeg * Math.PI) / 180;
  const sinA = Math.sin(rad);
  const cosA = Math.cos(rad);
  const cx = (width - 1) * 0.5;
  const cy = (height - 1) * 0.5;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      // Signed perpendicular distance from tilted horizon line
      const dist = -(x - cx) * sinA + (y - cy) * cosA;
      // Smooth 1.2px anti-aliased transition between bright sky and dark sea/ground
      const t = Math.max(0, Math.min(1, 0.5 + dist / 1.2));
      const r = Math.round(115 * (1 - t) + 32 * t);
      const g = Math.round(170 * (1 - t) + 52 * t);
      const b = Math.round(230 * (1 - t) + 46 * t);
      const idx = (y * width + x) * 4;
      rgba[idx] = r;
      rgba[idx + 1] = g;
      rgba[idx + 2] = b;
      rgba[idx + 3] = 255;
    }
  }
  return rgba;
}

/**
 * Generates a synthetic architectural facade with vertical pillars tilted by `tiltDeg`.
 */
function makeTiltedVerticalRgba(
  width: number,
  height: number,
  tiltDeg: number
): Uint8ClampedArray {
  const rgba = new Uint8ClampedArray(width * height * 4);
  const rad = (tiltDeg * Math.PI) / 180;
  const sinA = Math.sin(rad);
  const cosA = Math.cos(rad);
  const cx = (width - 1) * 0.5;
  const cy = (height - 1) * 0.5;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      // Lines rx = const tilt clockwise by +tiltDeg from vertical
      const rx = (x - cx) * cosA + (y - cy) * sinA;
      // Smooth 1.2px anti-aliased transition at pillar edge rx = 0
      const t = Math.max(0, Math.min(1, 0.5 + rx / 1.2));
      const band = Math.round(205 * (1 - t) + 48 * t);
      const idx = (y * width + x) * 4;
      rgba[idx] = band;
      rgba[idx + 1] = band;
      rgba[idx + 2] = band;
      rgba[idx + 3] = 255;
    }
  }
  return rgba;
}

describe("ARCH-034: detectHorizonAngle & Horizon Level Ruler", () => {
  const W = 160;
  const H = 120;

  it("recovers +5°, -7.5°, and 0° tilted horizons within ±0.5° in < 4 ms", () => {
    const cases: Array<{ tilt: number; expectedCorrection: number }> = [
      { tilt: 5.0, expectedCorrection: -5.0 },
      { tilt: -7.5, expectedCorrection: 7.5 },
      { tilt: 0.0, expectedCorrection: 0.0 },
    ];

    // Warm up JIT before timing assertion
    const warmBuf = makeTiltedHorizonRgba(W, H, 5.0);
    for (let i = 0; i < 3; i++) detectHorizonAngle(warmBuf, W, H);

    for (const c of cases) {
      const buf = makeTiltedHorizonRgba(W, H, c.tilt);
      const samples: number[] = [];
      let res = detectHorizonAngle(buf, W, H);
      for (let run = 0; run < 5; run++) {
        const t0 = performance.now();
        res = detectHorizonAngle(buf, W, H);
        samples.push(performance.now() - t0);
      }
      samples.sort((a, b) => a - b);
      const medianMs = samples[2];

      expect(res.confidence).toBeGreaterThanOrEqual(0.15);
      expect(Math.abs(res.angleDeg - c.expectedCorrection)).toBeLessThanOrEqual(
        0.5
      );
      expect(medianMs).toBeLessThan(4.0);
    }
  });

  it("recovers tilted vertical architectural lines modulo 90° within ±0.5°", () => {
    const buf = makeTiltedVerticalRgba(W, H, 4.0);
    const res = detectHorizonAngle(buf, W, H);
    expect(res.confidence).toBeGreaterThanOrEqual(0.15);
    expect(Math.abs(res.angleDeg - -4.0)).toBeLessThanOrEqual(0.5);
  });

  it("returns 0° on uniform, featureless, or invalid images", () => {
    const uniform = new Uint8ClampedArray(W * H * 4);
    for (let i = 0; i < uniform.length; i += 4) {
      uniform[i] = 128;
      uniform[i + 1] = 128;
      uniform[i + 2] = 128;
      uniform[i + 3] = 255;
    }
    const resUniform = detectHorizonAngle(uniform, W, H);
    expect(resUniform.angleDeg).toBe(0);
    expect(resUniform.confidence).toBe(0);

    const resEmpty = detectHorizonAngle(new Uint8ClampedArray(0), 0, 0);
    expect(resEmpty.angleDeg).toBe(0);
    expect(resEmpty.confidence).toBe(0);
  });

  it("computes Horizon Level Ruler drag angles modulo 90° and clamps to [-45°, +45°]", () => {
    expect(normalizeMod90Deg(95)).toBeCloseTo(5, 6);
    expect(normalizeMod90Deg(-175)).toBeCloseTo(5, 6);

    // Drag along +5° horizon -> corrective -5°
    const dx5 = 100 * Math.cos((5 * Math.PI) / 180);
    const dy5 = 100 * Math.sin((5 * Math.PI) / 180);
    expect(computeHorizonRulerAngle(dx5, dy5)).toBe(-5);
    // Dragging right-to-left along the same horizon produces identical correction
    expect(computeHorizonRulerAngle(-dx5, -dy5)).toBe(-5);

    // Drag along -7.5° horizon -> corrective +7.5°
    const dxN = 100 * Math.cos((-7.5 * Math.PI) / 180);
    const dyN = 100 * Math.sin((-7.5 * Math.PI) / 180);
    expect(computeHorizonRulerAngle(dxN, dyN)).toBe(7.5);

    // Level horizontal drag -> 0°
    expect(computeHorizonRulerAngle(120, 0)).toBe(0);
    // Tiny micro-click -> 0°
    expect(computeHorizonRulerAngle(1, 1)).toBe(0);
  });
});

/**
 * Generates an anti-aliased synthetic architectural facade with left/right vertical
 * edges tilted by `leftTiltDeg` and `rightTiltDeg` (measured downward from vertical).
 * Top-converging building: leftTiltDeg < 0 (e.g. -10°), rightTiltDeg > 0 (e.g. +10°).
 */
function makeConvergingBuildingRgba(
  width: number,
  height: number,
  leftTiltDeg: number,
  rightTiltDeg: number
): Uint8ClampedArray {
  const rgba = new Uint8ClampedArray(width * height * 4);
  const tanL = Math.tan((leftTiltDeg * Math.PI) / 180);
  const tanR = Math.tan((rightTiltDeg * Math.PI) / 180);
  const cy = (height - 1) * 0.5;
  const xLeftCenter = width * 0.26;
  const xRightCenter = width * 0.74;

  for (let y = 0; y < height; y++) {
    const xL = xLeftCenter + (y - cy) * tanL;
    const xR = xRightCenter + (y - cy) * tanR;
    for (let x = 0; x < width; x++) {
      // Smooth 1.2px anti-aliased facade boundaries on left and right sides
      const insideL = Math.max(0, Math.min(1, 0.5 + (x - xL) / 1.2));
      const insideR = Math.max(0, Math.min(1, 0.5 + (xR - x) / 1.2));
      const inside = Math.min(insideL, insideR);
      const r = Math.round(135 * (1 - inside) + 46 * inside);
      const g = Math.round(178 * (1 - inside) + 54 * inside);
      const b = Math.round(225 * (1 - inside) + 64 * inside);
      const i = (y * width + x) * 4;
      rgba[i] = r;
      rgba[i + 1] = g;
      rgba[i + 2] = b;
      rgba[i + 3] = 255;
    }
  }
  return rgba;
}

describe("ARCH-044: detectVerticalKeystone (1-Click Auto Upright)", () => {
  const W = 160;
  const H = 120;

  it("recovers synthetic converging building verticals (±10° top-converging & ±8° bottom-converging) in < 4 ms", () => {
    const topConv = makeConvergingBuildingRgba(W, H, -10, 10);
    // Warm up JIT before median timing measurement
    for (let i = 0; i < 3; i++) detectVerticalKeystone(topConv, W, H);

    const samples: number[] = [];
    let resTop = detectVerticalKeystone(topConv, W, H);
    for (let run = 0; run < 5; run++) {
      const t0 = performance.now();
      resTop = detectVerticalKeystone(topConv, W, H);
      samples.push(performance.now() - t0);
    }
    samples.sort((a, b) => a - b);
    expect(samples[2]).toBeLessThan(4.0);

    // Top-converging (-10° left, +10° right) -> negative perspectiveVertical (clamped at -65)
    expect(resTop.confidence).toBeGreaterThanOrEqual(0.5);
    expect(Math.abs(resTop.leftTiltDeg - -10)).toBeLessThanOrEqual(1.0);
    expect(Math.abs(resTop.rightTiltDeg - 10)).toBeLessThanOrEqual(1.0);
    expect(resTop.perspectiveVertical).toBe(-65);
    expect(resTop.edgeCount).toBeGreaterThan(100);

    // Moderate top-converging (-5° left, +5° right) -> ~-45
    const modConv = makeConvergingBuildingRgba(W, H, -5, 5);
    const resMod = detectVerticalKeystone(modConv, W, H);
    expect(resMod.confidence).toBeGreaterThanOrEqual(0.5);
    expect(resMod.perspectiveVertical).toBeLessThan(-35);
    expect(resMod.perspectiveVertical).toBeGreaterThan(-55);

    // Bottom-converging (+8° left, -8° right) -> positive perspectiveVertical
    const botConv = makeConvergingBuildingRgba(W, H, 8, -8);
    const resBot = detectVerticalKeystone(botConv, W, H);
    expect(resBot.confidence).toBeGreaterThanOrEqual(0.5);
    expect(resBot.perspectiveVertical).toBe(65);
  });

  it("returns 0 on parallel verticals, pure camera roll, uniform flat, or empty images", () => {
    // True vertical building (0° left, 0° right)
    const level = makeConvergingBuildingRgba(W, H, 0, 0);
    expect(detectVerticalKeystone(level, W, H).perspectiveVertical).toBe(0);

    // Pure roll (+6° left, +6° right -> leftTilt - rightTilt == 0)
    const pureRoll = makeConvergingBuildingRgba(W, H, 6, 6);
    expect(Math.abs(detectVerticalKeystone(pureRoll, W, H).perspectiveVertical)).toBeLessThanOrEqual(2);

    // Flat uniform image -> 0
    const flat = new Uint8ClampedArray(W * H * 4);
    flat.fill(128);
    const resFlat = detectVerticalKeystone(flat, W, H);
    expect(resFlat.perspectiveVertical).toBe(0);
    expect(resFlat.confidence).toBe(0);

    // Empty buffer -> 0
    const resEmpty = detectVerticalKeystone(new Uint8ClampedArray(0), 0, 0);
    expect(resEmpty.perspectiveVertical).toBe(0);
    expect(resEmpty.edgeCount).toBe(0);
  });
});
