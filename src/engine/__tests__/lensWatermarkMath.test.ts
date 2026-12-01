import { describe, expect, it, vi } from "vitest";
import {
  LENS_CORRECTIONS_GLSL_SNIPPET,
  applyDefringePixel,
  applyLensVignettePixel,
  computeChromaticAberrationUvs,
  computeLensVignetteGain,
  computeRadialDistortionUv,
  computeWatermarkAnchor,
  computeWatermarkMargin,
  computeWatermarkScaledFontSize,
  drawWatermarkOverlay,
  renderWatermarkToCanvas,
} from "../lensWatermarkMath";
import {
  DEFAULT_LENS_CORRECTIONS,
  DEFAULT_WATERMARK_OPTIONS,
  LENS_SLIDER_SPECS,
  WATERMARK_POSITIONS,
  WatermarkPosition,
  clampLensCorrections,
  clampLensSigned100,
  clampLensUnsigned100,
  clampWatermarkFontSize,
  clampWatermarkOpacity,
  clampWatermarkOptions,
  formatLensValue,
  hasLensCorrectionsEdits,
  isWatermarkActive,
  isWatermarkPosition,
} from "../../types/lensWatermark";

describe("computeRadialDistortionUv (Radial Lens Distortion)", () => {
  it("is an exact identity when lensDistortion is 0 across center, edges, and corners", () => {
    const samples: [number, number][] = [
      [0.5, 0.5],
      [0.25, 0.75],
      [0.8, 0.2],
      [0, 0],
      [1, 1],
    ];
    for (const [u, v] of samples) {
      const [wu, wv] = computeRadialDistortionUv(u, v, 0);
      expect(wu).toBeCloseTo(u, 6);
      expect(wv).toBeCloseTo(v, 6);
    }
  });

  it("keeps the optical center (0.5, 0.5) invariant for any distortion value", () => {
    for (const d of [-100, -50, 0, 50, 80, 100]) {
      const [wu, wv] = computeRadialDistortionUv(0.5, 0.5, d);
      expect(wu).toBeCloseTo(0.5, 6);
      expect(wv).toBeCloseTo(0.5, 6);
    }
  });

  it("warps mid-frame pixels outward radially for positive barrel distortion (+80)", () => {
    const [uPos, vPos] = computeRadialDistortionUv(0.75, 0.75, 80);
    // p = (0.5, 0.5), r2 = 0.5, k = 0.2 -> factor = 1.1 -> pWarped = (0.55, 0.55) -> uv = (0.775, 0.775)
    expect(uPos).toBeCloseTo(0.775, 6);
    expect(vPos).toBeCloseTo(0.775, 6);
    expect(uPos).toBeGreaterThan(0.75);
    expect(vPos).toBeGreaterThan(0.75);
  });

  it("applies auto-scale corner protection for negative pincushion distortion so corners never reveal black border", () => {
    // At corner (1, 1): p = (1, 1), r2 = 2, factor = (1 + 2k) / (1 + 2k) = 1.0 -> exact corner (1, 1)
    for (const d of [-100, -80, -40]) {
      const [cu, cv] = computeRadialDistortionUv(1, 1, d);
      expect(cu).toBeCloseTo(1.0, 6);
      expect(cv).toBeCloseTo(1.0, 6);

      const [c0u, c0v] = computeRadialDistortionUv(0, 0, d);
      expect(c0u).toBeCloseTo(0.0, 6);
      expect(c0v).toBeCloseTo(0.0, 6);
    }

    // Mid-frame differs clearly between negative and positive distortion
    const [negU] = computeRadialDistortionUv(0.7, 0.5, -80);
    const [posU] = computeRadialDistortionUv(0.7, 0.5, 80);
    expect(negU).not.toBeCloseTo(posU, 3);
  });

  it("clamps all warped coordinates strictly to [0, 1]", () => {
    const extremes: [number, number, number][] = [
      [1, 1, 100],
      [0, 0, 100],
      [1, 0.5, -100],
      [-0.5, 1.5, 50],
    ];
    for (const [u, v, d] of extremes) {
      const [wu, wv] = computeRadialDistortionUv(u, v, d);
      expect(wu).toBeGreaterThanOrEqual(0);
      expect(wu).toBeLessThanOrEqual(1);
      expect(wv).toBeGreaterThanOrEqual(0);
      expect(wv).toBeLessThanOrEqual(1);
    }
  });
});

describe("computeChromaticAberrationUvs (Radial CA)", () => {
  it("returns identical R/G/B UVs when lensChromaticAberration is 0", () => {
    const uvs = computeChromaticAberrationUvs(0.8, 0.3, 0);
    expect(uvs.r).toEqual([0.8, 0.3]);
    expect(uvs.g).toEqual([0.8, 0.3]);
    expect(uvs.b).toEqual([0.8, 0.3]);
  });

  it("leaves the optical center (0.5, 0.5) unshifted for all CA settings", () => {
    const uvs = computeChromaticAberrationUvs(0.5, 0.5, 100);
    expect(uvs.r).toEqual([0.5, 0.5]);
    expect(uvs.g).toEqual([0.5, 0.5]);
    expect(uvs.b).toEqual([0.5, 0.5]);
  });

  it("shifts Red and Blue radially in opposite directions relative to Green", () => {
    // At u = 0.9, v = 0.5 with CA = +100 -> ca = 0.006
    // uvR.x = 0.5 + 0.4 * 1.006 = 0.9024, uvB.x = 0.5 + 0.4 * 0.994 = 0.8976
    const pos = computeChromaticAberrationUvs(0.9, 0.5, 100);
    expect(pos.r[0]).toBeCloseTo(0.9024, 6);
    expect(pos.g[0]).toBeCloseTo(0.9, 6);
    expect(pos.b[0]).toBeCloseTo(0.8976, 6);
    expect(pos.r[0]).toBeGreaterThan(pos.g[0]);
    expect(pos.g[0]).toBeGreaterThan(pos.b[0]);

    // Reversed sign flips direction
    const neg = computeChromaticAberrationUvs(0.9, 0.5, -100);
    expect(neg.b[0]).toBeGreaterThan(neg.g[0]);
    expect(neg.g[0]).toBeGreaterThan(neg.r[0]);
  });

  it("clamps shifted corner UVs strictly to [0, 1]", () => {
    const corner = computeChromaticAberrationUvs(1, 0, 100);
    for (const ch of [corner.r, corner.g, corner.b]) {
      expect(ch[0]).toBeGreaterThanOrEqual(0);
      expect(ch[0]).toBeLessThanOrEqual(1);
      expect(ch[1]).toBeGreaterThanOrEqual(0);
      expect(ch[1]).toBeLessThanOrEqual(1);
    }
  });
});

describe("applyDefringePixel (Selective Purple/Magenta Defringe)", () => {
  it("is an exact identity when lensDefringe is 0", () => {
    const [r, g, b] = applyDefringePixel(220 / 255, 40 / 255, 220 / 255, 0);
    expect(r).toBeCloseTo(220 / 255, 6);
    expect(g).toBeCloseTo(40 / 255, 6);
    expect(b).toBeCloseTo(220 / 255, 6);
  });

  it("strongly suppresses saturated magenta (220, 40, 220) fringe toward luminance (AC-6.3)", () => {
    const rIn = 220 / 255;
    const gIn = 40 / 255;
    const bIn = 220 / 255;
    const expectedLum = 0.2126 * rIn + 0.7152 * gIn + 0.0722 * bIn;

    const [rOut, gOut, bOut] = applyDefringePixel(rIn, gIn, bIn, 100);
    const inChroma = Math.min(rIn, bIn) - gIn;
    const outChroma = Math.min(rOut, bOut) - gOut;

    expect(outChroma).toBeLessThan(inChroma * 0.1);
    expect(rOut).toBeCloseTo(expectedLum, 5);
    expect(gOut).toBeCloseTo(expectedLum, 5);
    expect(bOut).toBeCloseTo(expectedLum, 5);
  });

  it("leaves green, neutral gray, pure red, pure blue, and yellow completely unshifted", () => {
    const nonMagentaSamples: [number, number, number][] = [
      [0.1, 0.85, 0.1], // vivid green
      [0.5, 0.5, 0.5], // neutral mid gray
      [0.0, 0.0, 0.0], // black
      [1.0, 1.0, 1.0], // white
      [0.9, 0.15, 0.1], // warm red (min(r, b) <= g)
      [0.1, 0.2, 0.9], // sky blue (min(r, b) <= g)
      [0.9, 0.9, 0.1], // yellow
      [0.1, 0.8, 0.8], // cyan
    ];

    for (const [r, g, b] of nonMagentaSamples) {
      const out = applyDefringePixel(r, g, b, 100);
      expect(out[0]).toBeCloseTo(r, 6);
      expect(out[1]).toBeCloseTo(g, 6);
      expect(out[2]).toBeCloseTo(b, 6);
    }
  });

  it("scales desaturation monotonically from 0 -> 25 -> 100 on subtle purple fringe", () => {
    const sample: [number, number, number] = [0.65, 0.45, 0.72]; // fringe = 0.20
    const [, g0] = applyDefringePixel(...sample, 0);
    const [, g25] = applyDefringePixel(...sample, 25);
    const [, g100] = applyDefringePixel(...sample, 100);

    // Pulling toward luminance raises the depressed green channel monotonically
    expect(g25).toBeGreaterThan(g0);
    expect(g100).toBeGreaterThan(g25);
  });
});

describe("computeLensVignetteGain & applyLensVignettePixel (Pre-Crop Optical Vignette)", () => {
  it("returns 1.0 everywhere when lensVignette is 0 and at frame center for all values", () => {
    expect(computeLensVignetteGain(0, 0, 0)).toBeCloseTo(1.0, 6);
    expect(computeLensVignetteGain(1, 1, 0)).toBeCloseTo(1.0, 6);

    for (const v of [-100, -50, 0, 50, 100]) {
      expect(computeLensVignetteGain(0.5, 0.5, v)).toBeCloseTo(1.0, 6);
    }
  });

  it("brightens corners for +100 and darkens corners for -100 symmetrically (AC-6.3 / AC-6.8)", () => {
    // At corner (0, 0) or (1, 1): r2 = 2.0, clamp(r2 * 0.5, 0, 1) = 1.0
    expect(computeLensVignetteGain(0, 0, 100)).toBeCloseTo(1.65, 6);
    expect(computeLensVignetteGain(1, 1, 100)).toBeCloseTo(1.65, 6);
    expect(computeLensVignetteGain(0, 1, -100)).toBeCloseTo(0.35, 6);
    expect(computeLensVignetteGain(1, 0, -100)).toBeCloseTo(0.35, 6);

    // Mid-edge (1, 0.5): r2 = 1.0, radialWeight = 0.5 -> gain = 1 + 0.65 * 0.5 = 1.325
    expect(computeLensVignetteGain(1, 0.5, 100)).toBeCloseTo(1.325, 6);

    // Corner pixel brightened relative to center
    const [cornerR] = applyLensVignettePixel(0.4, 0.4, 0.4, 0, 0, 100);
    const [centerR] = applyLensVignettePixel(0.4, 0.4, 0.4, 0.5, 0.5, 100);
    expect(cornerR).toBeCloseTo(0.4 * 1.65, 5);
    expect(centerR).toBeCloseTo(0.4, 5);
    expect(cornerR).toBeGreaterThan(centerR);

    // Pixel clamping at bright corner
    expect(applyLensVignettePixel(0.9, 0.9, 0.9, 1, 1, 100)).toEqual([1, 1, 1]);
  });
});

describe("Watermark 9-Grid Anchor Math & Canvas2D Stamping", () => {
  it("computes margin inset with 12px floor and 3.5% short-edge scaling", () => {
    expect(computeWatermarkMargin(200, 100)).toBe(12); // 3.5 -> floored to 12
    expect(computeWatermarkMargin(1920, 1080)).toBe(38); // round(1080 * 0.035) = 38
    expect(computeWatermarkMargin(3000, 2000)).toBe(70); // round(2000 * 0.035) = 70
  });

  it("scales watermark font size proportionally to 1920px long edge with 10px floor", () => {
    expect(computeWatermarkScaledFontSize(28, 1920, 1080)).toBe(28);
    expect(computeWatermarkScaledFontSize(28, 3840, 2160)).toBe(56);
    expect(computeWatermarkScaledFontSize(28, 960, 540)).toBe(14);
    expect(computeWatermarkScaledFontSize(12, 320, 240)).toBe(10); // floored to 10
  });

  it("computes accurate, monotonic coordinates for all 9 anchor positions", () => {
    const w = 1000;
    const h = 800;
    const textW = 160;
    const fontPx = 24;
    const pad = 32;

    const anchors = Object.fromEntries(
      WATERMARK_POSITIONS.map((pos) => [
        pos,
        computeWatermarkAnchor(pos, w, h, textW, fontPx, pad),
      ])
    ) as Record<WatermarkPosition, ReturnType<typeof computeWatermarkAnchor>>;

    // Alignment metadata checks
    expect(anchors["top-left"]).toMatchObject({
      x: 32,
      y: 32,
      left: 32,
      top: 32,
      textAlign: "left",
      textBaseline: "top",
    });
    expect(anchors["center"]).toMatchObject({
      x: 500,
      y: 400,
      left: 420,
      top: 388,
      textAlign: "center",
      textBaseline: "middle",
    });
    expect(anchors["bottom-right"]).toMatchObject({
      x: 968,
      y: 768,
      left: 808,
      top: 744,
      textAlign: "right",
      textBaseline: "bottom",
    });

    // Strict horizontal ordering across every row
    const rows: [WatermarkPosition, WatermarkPosition, WatermarkPosition][] = [
      ["top-left", "top-center", "top-right"],
      ["middle-left", "center", "middle-right"],
      ["bottom-left", "bottom-center", "bottom-right"],
    ];
    for (const [l, c, r] of rows) {
      expect(anchors[l].left).toBeLessThan(anchors[c].left);
      expect(anchors[c].left).toBeLessThan(anchors[r].left);
      expect(anchors[l].y).toBe(anchors[c].y);
      expect(anchors[c].y).toBe(anchors[r].y);
    }

    // Strict vertical ordering across every column
    const cols: [WatermarkPosition, WatermarkPosition, WatermarkPosition][] = [
      ["top-left", "middle-left", "bottom-left"],
      ["top-center", "center", "bottom-center"],
      ["top-right", "middle-right", "bottom-right"],
    ];
    for (const [t, m, b] of cols) {
      expect(anchors[t].top).toBeLessThan(anchors[m].top);
      expect(anchors[m].top).toBeLessThan(anchors[b].top);
      expect(anchors[t].x).toBe(anchors[m].x);
      expect(anchors[m].x).toBe(anchors[b].x);
    }
  });

  it("skips Canvas2D stamping when watermark is disabled or blank, and stamps shadow + white text at all 9 anchors", () => {
    const makeMockCtx = () => {
      const fillCalls: {
        text: string;
        x: number;
        y: number;
        fillStyle: string;
        textAlign: string;
        textBaseline: string;
      }[] = [];
      const mock = {
        font: "",
        fillStyle: "",
        textAlign: "start",
        textBaseline: "alphabetic",
        save: vi.fn(),
        restore: vi.fn(),
        measureText: vi.fn(() => ({ width: 180 })),
        fillText: vi.fn(function (
          this: {
            fillStyle: string;
            textAlign: string;
            textBaseline: string;
          },
          text: string,
          x: number,
          y: number
        ) {
          fillCalls.push({
            text,
            x,
            y,
            fillStyle: this.fillStyle,
            textAlign: this.textAlign,
            textBaseline: this.textBaseline,
          });
        }),
      };
      return { ctx: mock as unknown as CanvasRenderingContext2D, mock, fillCalls };
    };

    // Disabled -> no-op
    const disabledMock = makeMockCtx();
    expect(
      renderWatermarkToCanvas(disabledMock.ctx, 1920, 1080, {
        ...DEFAULT_WATERMARK_OPTIONS,
        enabled: false,
      })
    ).toBe(false);
    expect(disabledMock.mock.fillText).not.toHaveBeenCalled();

    // Whitespace-only -> no-op
    const blankMock = makeMockCtx();
    expect(
      drawWatermarkOverlay(blankMock.ctx, 1920, 1080, {
        ...DEFAULT_WATERMARK_OPTIONS,
        enabled: true,
        text: "   ",
      })
    ).toBe(false);
    expect(blankMock.mock.fillText).not.toHaveBeenCalled();

    // Enabled across all 9 anchor positions
    for (const pos of WATERMARK_POSITIONS) {
      const { ctx, mock, fillCalls } = makeMockCtx();
      const stamped = drawWatermarkOverlay(ctx, 1920, 1080, {
        enabled: true,
        text: "© Studio Test",
        opacity: 80,
        position: pos,
        fontSize: 32,
      });

      expect(stamped).toBe(true);
      expect(mock.save).toHaveBeenCalledTimes(1);
      expect(mock.restore).toHaveBeenCalledTimes(1);
      expect(fillCalls).toHaveLength(2);

      const [shadowPass, fgPass] = fillCalls;
      expect(shadowPass.text).toBe("© Studio Test");
      expect(fgPass.text).toBe("© Studio Test");
      expect(shadowPass.x).toBe(fgPass.x + 1);
      expect(shadowPass.y).toBe(fgPass.y + 1);
      expect(shadowPass.fillStyle).toBe("rgba(0, 0, 0, 0.36)");
      expect(fgPass.fillStyle).toBe("rgba(255, 255, 255, 0.8)");
    }
  });
});

describe("Clamping, edit detection, formatting & GLSL snippet helpers", () => {
  it("clamps lens values and detects lens edits accurately", () => {
    expect(LENS_SLIDER_SPECS).toHaveLength(4);
    expect(hasLensCorrectionsEdits(DEFAULT_LENS_CORRECTIONS)).toBe(false);

    expect(clampLensSigned100(-250)).toBe(-100);
    expect(clampLensSigned100(250)).toBe(100);
    expect(clampLensSigned100(Number.NaN)).toBe(0);
    expect(Object.is(clampLensSigned100(-0), 0)).toBe(true);

    expect(clampLensUnsigned100(-25)).toBe(0);
    expect(clampLensUnsigned100(180)).toBe(100);
    expect(clampLensUnsigned100(Number.POSITIVE_INFINITY)).toBe(0);

    const clamped = clampLensCorrections({
      lensDistortion: 140,
      lensChromaticAberration: -150,
      lensDefringe: -10,
      lensVignette: 75,
    });
    expect(clamped).toEqual({
      lensDistortion: 100,
      lensChromaticAberration: -100,
      lensDefringe: 0,
      lensVignette: 75,
    });
    expect(hasLensCorrectionsEdits(clamped)).toBe(true);

    expect(formatLensValue("lensDistortion", 42)).toBe("+42");
    expect(formatLensValue("lensDistortion", -18)).toBe("-18");
    expect(formatLensValue("lensDistortion", 0)).toBe("0");
    expect(formatLensValue("lensDefringe", 55)).toBe("55");
  });

  it("clamps WatermarkOptions and validates positions", () => {
    expect(isWatermarkPosition("top-left")).toBe(true);
    expect(isWatermarkPosition("center")).toBe(true);
    expect(isWatermarkPosition("bottom-right")).toBe(true);
    expect(isWatermarkPosition("invalid-pos")).toBe(false);

    expect(clampWatermarkOpacity(0)).toBe(10);
    expect(clampWatermarkOpacity(150)).toBe(100);
    expect(clampWatermarkOpacity(Number.NaN)).toBe(65);

    expect(clampWatermarkFontSize(4)).toBe(12);
    expect(clampWatermarkFontSize(200)).toBe(96);
    expect(clampWatermarkFontSize(undefined)).toBe(28);

    const clamped = clampWatermarkOptions({
      enabled: true,
      text: "© Acme",
      opacity: 2,
      fontSize: 180,
      position: "not-real" as WatermarkPosition,
    });
    expect(clamped).toEqual({
      enabled: true,
      text: "© Acme",
      opacity: 10,
      fontSize: 96,
      position: "bottom-right",
    });
    expect(isWatermarkActive(clamped)).toBe(true);
    expect(isWatermarkActive({ ...clamped, enabled: false })).toBe(false);
    expect(isWatermarkActive({ ...clamped, text: "   " })).toBe(false);
  });

  it("exports a WebGL2 GLSL snippet with all 4 Sprint 6 lens uniforms and stage helpers", () => {
    expect(LENS_CORRECTIONS_GLSL_SNIPPET).toContain("u_lensDistortion");
    expect(LENS_CORRECTIONS_GLSL_SNIPPET).toContain("u_lensChromaticAberration");
    expect(LENS_CORRECTIONS_GLSL_SNIPPET).toContain("u_lensDefringe");
    expect(LENS_CORRECTIONS_GLSL_SNIPPET).toContain("u_lensVignette");
    expect(LENS_CORRECTIONS_GLSL_SNIPPET).toContain("applyLensDistortionUv");
    expect(LENS_CORRECTIONS_GLSL_SNIPPET).toContain(
      "sampleLensChromaticAberration"
    );
    expect(LENS_CORRECTIONS_GLSL_SNIPPET).toContain("applyLensVignetteStage");
    expect(LENS_CORRECTIONS_GLSL_SNIPPET).toContain("applyLensDefringeStage");
  });
});
