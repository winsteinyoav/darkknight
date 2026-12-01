import { describe, expect, it } from "vitest";
import {
  COLOR_GRADING_GLSL_SNIPPET,
  applyDeterministicGrain,
  applySplitToning,
  applyUnsharpMaskBuffer,
  applyUnsharpMaskChannel,
  applyUnsharpMaskRgb,
  deterministicGrainNoise,
  formatExportFilename,
  hueToTintRgb,
} from "../colorGradingMath";
import {
  DEFAULT_COLOR_GRADING_SLICE,
  DEFAULT_GRAIN_SIZE,
  DEFAULT_SPLIT_TONING,
  clampBalance,
  clampColorGradingSlice,
  clampGrainSize,
  clampHue,
  clampMaxEdge,
  clampPercent,
  clampQuality,
  formatDateStamp,
  hasColorGradingEdits,
  hasDetailEdits,
  hasSplitToningEdits,
} from "../../types/studioExport";

describe("formatExportFilename & formatDateStamp", () => {
  it("substitutes {original}, {date}, and 3-digit zero-padded {seq} with correct extensions", () => {
    expect(
      formatExportFilename(
        "{original}_edited",
        "DSC04210.ARW",
        1,
        "2026-11-30T14:22:00Z",
        "jpeg"
      )
    ).toBe("DSC04210_edited.jpg");

    expect(
      formatExportFilename(
        "{date}_{seq}_{original}",
        "golden_hour.jpg",
        1,
        "2026-11-30T14:22:00Z",
        "webp"
      )
    ).toBe("20261130_001_golden_hour.webp");

    expect(
      formatExportFilename(
        "DarkKnight_{seq}",
        "portrait.dng",
        42,
        "20261130",
        "png"
      )
    ).toBe("DarkKnight_042.png");
  });

  it("handles large sequence numbers, path prefixes, empty templates, and duplicate extensions", () => {
    expect(
      formatExportFilename(
        "{date}_{seq}_{original}",
        "C:\\Shoots\\Paris\\Eiffel_01.CR2",
        1024,
        "2026-07-04",
        "jpeg"
      )
    ).toBe("20260704_1024_Eiffel_01.jpg");

    expect(
      formatExportFilename("   ", "sunset.png", 1, "2026-11-30", "webp")
    ).toBe("sunset_edited.webp");

    expect(
      formatExportFilename(
        "{original}_web.webp",
        "studio.nef",
        1,
        "2026-11-30",
        "webp"
      )
    ).toBe("studio_web.webp");
  });

  it("sanitizes unsafe filesystem characters and falls back to today's UTC date when dateStr is missing", () => {
    const out = formatExportFilename(
      "{date}:{seq}/{original}*",
      "shot 1.jpg",
      3,
      null,
      "png"
    );
    expect(out).toMatch(/^\d{8}_003_shot_1_\.png$/);
    expect(formatDateStamp("2026-01-09T23:59:59Z")).toBe("20260109");
    expect(formatDateStamp("20260109")).toBe("20260109");
    expect(formatDateStamp(undefined)).toMatch(/^\d{8}$/);
  });
});

describe("applySplitToning (Color Grading)", () => {
  it("is an exact identity when both highlight and shadow saturation are 0", () => {
    const [r, g, b] = applySplitToning(0.42, 0.58, 0.73, {
      splitHighlightHue: 40,
      splitHighlightSat: 0,
      splitShadowHue: 220,
      splitShadowSat: 0,
      splitBalance: 65,
    });
    expect(r).toBeCloseTo(0.42, 6);
    expect(g).toBeCloseTo(0.58, 6);
    expect(b).toBeCloseTo(0.73, 6);
  });

  it("shifts bright pixels warmer and dark pixels cooler for AC-4.9 split toning settings", () => {
    const ac49Grading = {
      splitHighlightHue: 40,
      splitHighlightSat: 85,
      splitShadowHue: 220,
      splitShadowSat: 85,
      splitBalance: 0,
    };

    // Bright neutral pixel -> shifted warm (R > G > B)
    const [hr, hg, hb] = applySplitToning(0.85, 0.85, 0.85, ac49Grading);
    expect(hr).toBeGreaterThan(hb);
    expect(hr).toBeGreaterThan(0.85);
    expect(hb).toBeLessThan(0.85);
    expect(hg).toBeGreaterThan(hb);

    // Dark neutral pixel -> shifted cool (B > G > R)
    const [sr, sg, sb] = applySplitToning(0.2, 0.2, 0.2, ac49Grading);
    expect(sb).toBeGreaterThan(sr);
    expect(sb).toBeGreaterThan(0.2);
    expect(sr).toBeLessThan(0.2);
    expect(sb).toBeGreaterThan(sg);
  });

  it("shifts midtone tint weighting cleanly when splitBalance moves from -100 to +100", () => {
    const base = {
      splitHighlightHue: 40, // warm amber
      splitHighlightSat: 90,
      splitShadowHue: 220, // cool blue
      splitShadowSat: 90,
    };

    const [negR, , negB] = applySplitToning(0.5, 0.5, 0.5, {
      ...base,
      splitBalance: -100,
    });
    const [zeroR, , zeroB] = applySplitToning(0.5, 0.5, 0.5, {
      ...base,
      splitBalance: 0,
    });
    const [posR, , posB] = applySplitToning(0.5, 0.5, 0.5, {
      ...base,
      splitBalance: 100,
    });

    // Balance -100 favors Shadows (cool blue: B > R)
    expect(negB).toBeGreaterThan(negR);
    // Balance +100 favors Highlights (warm amber: R > B)
    expect(posR).toBeGreaterThan(posB);
    // Warmth (R - B) increases monotonically with balance
    expect(posR - posB).toBeGreaterThan(zeroR - zeroB);
    expect(zeroR - zeroB).toBeGreaterThan(negR - negB);
  });

  it("clamps outputs strictly to [0, 1] and maps primary hues accurately", () => {
    expect(hueToTintRgb(0)).toEqual([1, 0, 0]);
    expect(hueToTintRgb(120)).toEqual([0, 1, 0]);
    expect(hueToTintRgb(240)).toEqual([0, 0, 1]);
    expect(hueToTintRgb(360)).toEqual([1, 0, 0]);

    const out = applySplitToning(1.5, -0.2, 0.99, {
      ...DEFAULT_SPLIT_TONING,
      splitHighlightHue: 60,
      splitHighlightSat: 100,
      splitShadowHue: 240,
      splitShadowSat: 100,
    });
    for (const c of out) {
      expect(c).toBeGreaterThanOrEqual(0);
      expect(c).toBeLessThanOrEqual(1);
    }
  });
});

describe("applyDeterministicGrain (Film Grain)", () => {
  it("is an exact zero-identity when amount is 0", () => {
    const out = applyDeterministicGrain(0.33, 0.55, 0.77, 12, 34, 0, 25);
    expect(out).toEqual([0.33, 0.55, 0.77]);
  });

  it("is 100% deterministic and reproducible for identical coordinates and parameters", () => {
    const first = applyDeterministicGrain(0.5, 0.5, 0.5, 103, 217, 90, 1);
    const second = applyDeterministicGrain(0.5, 0.5, 0.5, 103, 217, 90, 1);
    expect(first).toEqual(second);

    const coarseA = applyDeterministicGrain(0.5, 0.5, 0.5, 40, 80, 75, 60);
    const coarseB = applyDeterministicGrain(0.5, 0.5, 0.5, 40, 80, 75, 60);
    expect(coarseA).toEqual(coarseB);
  });

  it("varies spatially across pixel coordinates and weights midtones more strongly than extremes", () => {
    const samples = new Set<string>();
    let maxMidDelta = 0;
    let maxShadowDelta = 0;

    for (let y = 0; y < 12; y++) {
      for (let x = 0; x < 12; x++) {
        const [mr] = applyDeterministicGrain(0.5, 0.5, 0.5, x, y, 100, 1);
        const [sr] = applyDeterministicGrain(0.05, 0.05, 0.05, x, y, 100, 1);
        samples.add(mr.toFixed(6));
        maxMidDelta = Math.max(maxMidDelta, Math.abs(mr - 0.5));
        maxShadowDelta = Math.max(maxShadowDelta, Math.abs(sr - 0.05));
      }
    }

    expect(samples.size).toBeGreaterThan(50);
    expect(maxMidDelta).toBeGreaterThan(maxShadowDelta);
    expect(maxMidDelta).toBeLessThanOrEqual(0.140001);
  });

  it("groups adjacent pixels into coarser grain cells when size increases", () => {
    // At size = 100, cellSize = 4px, so (0, 0) and (2, 2) fall in cell (0, 0)
    const p00 = applyDeterministicGrain(0.5, 0.5, 0.5, 0, 0, 85, 100);
    const p22 = applyDeterministicGrain(0.5, 0.5, 0.5, 2, 2, 85, 100);
    expect(p00).toEqual(p22);

    // At size = 1, cellSize = 1px, so (0, 0) and (2, 2) have distinct noise
    expect(deterministicGrainNoise(0, 0)).not.toBeCloseTo(
      deterministicGrainNoise(2, 2),
      4
    );
  });

  it("clamps output strictly to [0, 1]", () => {
    for (let i = 0; i < 30; i++) {
      const dark = applyDeterministicGrain(0.0, 0.0, 0.0, i, i * 3, 100, 1);
      const bright = applyDeterministicGrain(1.0, 1.0, 1.0, i, i * 5, 100, 1);
      for (const c of [...dark, ...bright]) {
        expect(c).toBeGreaterThanOrEqual(0);
        expect(c).toBeLessThanOrEqual(1);
      }
    }
  });
});

describe("applyUnsharpMaskChannel & applyUnsharpMaskBuffer (Sharpness)", () => {
  it("is an exact identity when sharpness is 0 or when center equals local blur", () => {
    expect(applyUnsharpMaskChannel(0.6, 0.4, 0)).toBeCloseTo(0.6, 6);
    expect(applyUnsharpMaskChannel(0.5, 0.5, 100)).toBeCloseTo(0.5, 6);
    expect(applyUnsharpMaskRgb(0.4, 0.5, 0.6, 0.4, 0.5, 0.6, 80)).toEqual([
      0.4, 0.5, 0.6,
    ]);
  });

  it("boosts bright edges upward, pushes dark edges downward, and clamps to [0, 1]", () => {
    // center = 0.6, blur = 0.4, sharpness = 100 -> 0.6 + 0.2 * 1.2 = 0.84
    expect(applyUnsharpMaskChannel(0.6, 0.4, 100)).toBeCloseTo(0.84, 6);
    // center = 0.3, blur = 0.5, sharpness = 50 -> 0.3 + (-0.2) * 0.6 = 0.18
    expect(applyUnsharpMaskChannel(0.3, 0.5, 50)).toBeCloseTo(0.18, 6);
    // Clamping extremes
    expect(applyUnsharpMaskChannel(0.95, 0.1, 100)).toBe(1);
    expect(applyUnsharpMaskChannel(0.05, 0.9, 100)).toBe(0);
  });

  it("enhances edge contrast in a 3x3 RGBA buffer while preserving alpha and flat pixels", () => {
    // 3x3 image: dark 60 everywhere except bright 180 in center (1, 1)
    const src = new Uint8ClampedArray(3 * 3 * 4);
    for (let i = 0; i < 9; i++) {
      const val = i === 4 ? 180 : 60;
      src[i * 4] = val;
      src[i * 4 + 1] = val;
      src[i * 4 + 2] = val;
      src[i * 4 + 3] = 255;
    }

    const identity = applyUnsharpMaskBuffer(src, 3, 3, 0);
    expect(Array.from(identity)).toEqual(Array.from(src));

    const sharpened = applyUnsharpMaskBuffer(src, 3, 3, 80);
    // Center pixel (1,1) should become brighter than 180
    expect(sharpened[4 * 4]).toBeGreaterThan(180);
    // Corner pixel (0,0) has neighbors all 60 -> remains 60
    expect(sharpened[0]).toBe(60);
    // Alpha preserved
    expect(sharpened[4 * 4 + 3]).toBe(255);
  });
});

describe("Clamping, edit detection & GLSL snippet helpers", () => {
  it("clamps all slider ranges and sanitizes NaN, Infinity, and -0", () => {
    expect(clampHue(-25)).toBe(0);
    expect(clampHue(450)).toBe(360);
    expect(clampHue(Number.NaN)).toBe(0);
    expect(Object.is(clampHue(-0), 0)).toBe(true);

    expect(clampPercent(-10)).toBe(0);
    expect(clampPercent(150)).toBe(100);
    expect(clampPercent(Number.POSITIVE_INFINITY)).toBe(0);

    expect(clampBalance(-200)).toBe(-100);
    expect(clampBalance(200)).toBe(100);
    expect(clampBalance(undefined)).toBe(0);

    expect(clampGrainSize(0)).toBe(1);
    expect(clampGrainSize(200)).toBe(100);
    expect(clampGrainSize(Number.NaN)).toBe(DEFAULT_GRAIN_SIZE);

    expect(clampQuality(0)).toBe(1);
    expect(clampQuality(120)).toBe(100);
    expect(clampQuality(undefined)).toBe(90);

    expect(clampMaxEdge(null)).toBeNull();
    expect(clampMaxEdge(0)).toBeNull();
    expect(clampMaxEdge(32)).toBe(64);
    expect(clampMaxEdge(1920.4)).toBe(1920);
    expect(clampMaxEdge(99999)).toBe(16384);
  });

  it("clamps full ColorGradingSlice and accurately detects active edits", () => {
    expect(hasColorGradingEdits(DEFAULT_COLOR_GRADING_SLICE)).toBe(false);
    expect(hasSplitToningEdits(DEFAULT_SPLIT_TONING)).toBe(false);
    expect(hasDetailEdits({ sharpness: 0, grainAmount: 0 })).toBe(false);

    const clamped = clampColorGradingSlice({
      splitHighlightHue: 400,
      splitHighlightSat: 120,
      splitShadowHue: -30,
      splitShadowSat: 55,
      splitBalance: -180,
      sharpness: 80,
      grainAmount: 90,
      grainSize: 0,
    });

    expect(clamped).toEqual({
      splitHighlightHue: 360,
      splitHighlightSat: 100,
      splitShadowHue: 0,
      splitShadowSat: 55,
      splitBalance: -100,
      sharpness: 80,
      grainAmount: 90,
      grainSize: 1,
    });

    expect(hasSplitToningEdits(clamped)).toBe(true);
    expect(hasDetailEdits(clamped)).toBe(true);
    expect(hasColorGradingEdits(clamped)).toBe(true);
  });

  it("exports a WebGL2 GLSL snippet with all 7 Sprint 4 uniforms and stage helpers", () => {
    expect(COLOR_GRADING_GLSL_SNIPPET).toContain("u_splitHighlightHue");
    expect(COLOR_GRADING_GLSL_SNIPPET).toContain("u_splitHighlightSat");
    expect(COLOR_GRADING_GLSL_SNIPPET).toContain("u_splitShadowHue");
    expect(COLOR_GRADING_GLSL_SNIPPET).toContain("u_splitShadowSat");
    expect(COLOR_GRADING_GLSL_SNIPPET).toContain("u_splitBalance");
    expect(COLOR_GRADING_GLSL_SNIPPET).toContain("u_sharpness");
    expect(COLOR_GRADING_GLSL_SNIPPET).toContain("u_grainAmount");
    expect(COLOR_GRADING_GLSL_SNIPPET).toContain("applySplitToningStage");
    expect(COLOR_GRADING_GLSL_SNIPPET).toContain("applySharpnessStage");
    expect(COLOR_GRADING_GLSL_SNIPPET).toContain("applyFilmGrainStage");
  });
});
