import { describe, expect, it, vi } from "vitest";
import {
  LENS_CORRECTIONS_GLSL_SNIPPET,
  applyDefringePixel,
  applyLensVignetteOpticalPixel,
  applyLensVignettePixel,
  computeChromaticAberrationUvs,
  computeLensAutoScale,
  computeLensVignetteGain,
  computeRadialDistortionUv,
  computeWatermarkAnchor,
  computeWatermarkMargin,
  computeWatermarkScaledFontSize,
  drawWatermarkOverlay,
  renderWatermarkToCanvas,
  warpLensUvOptical,
} from "../lensWatermarkMath";
import { applyFullPipelineToRgba } from "../colorPipeline";
import { createDefaultEditSettings } from "../../types/darkknight";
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

describe("warpLensUvOptical & computeLensAutoScale (v0.30 Aspect-Normalized Brown-Conrady k1 + k2*r^4)", () => {
  it("is an exact identity when k1 = 0 and k2 = 0 across any aspect ratio and preserves optical center", () => {
    for (const aspect of [0.6667, 1.0, 1.5, 16 / 9]) {
      expect(computeLensAutoScale(aspect, 0, 0)).toBe(1.0);
      for (const [u, v] of [[0, 0], [0.25, 0.75], [0.5, 0.5], [1, 1]] as [number, number][]) {
        const [wu, wv] = warpLensUvOptical(u, v, aspect, 0, 0, true);
        expect(wu).toBeCloseTo(u, 6);
        expect(wv).toBeCloseTo(v, 6);
      }
      for (const [d1, d2] of [[-48, 18], [60, -20], [-100, 100], [100, 100]] as [number, number][]) {
        const [cu, cv] = warpLensUvOptical(0.5, 0.5, aspect, d1, d2, true);
        expect(cu).toBeCloseTo(0.5, 6);
        expect(cv).toBeCloseTo(0.5, 6);
      }
    }
  });

  it("maintains exact physical sensor circular symmetry on non-square 3:2 frames", () => {
    const aspect = 1.5;
    const d = 0.25; // physical vertical offset
    const [uHoriz] = warpLensUvOptical(0.5 + d / aspect, 0.5, aspect, -48, 18, true);
    const [, vVert] = warpLensUvOptical(0.5, 0.5 + d, aspect, -48, 18, true);
    const horizFactor = (uHoriz - 0.5) / (d / aspect);
    const vertFactor = (vVert - 0.5) / d;
    expect(horizFactor).toBeCloseTo(vertFactor, 6);
  });

  it("computes exact largest inscribed rectangle with zero out-of-bounds pixels for barrel, pincushion, and mustache profiles", () => {
    const cases: Array<[string, number, number, number]> = [
      ["barrel-3:2", 1.5, -100, 0],
      ["canon-rf16-mustache", 1.5, -48, 18],
      ["pincushion-3:2", 1.5, 80, 0],
      ["pincushion-k2-16:9", 16 / 9, 60, 40],
      ["mustache-pos-k2", 1.5, -80, 100],
      ["reverse-mustache-neg-k2", 1.5, 35, -100],
      ["portrait-2:3", 2 / 3, -55, 25],
    ];

    for (const [label, aspect, d1, d2] of cases) {
      const scale = computeLensAutoScale(aspect, d1, d2);
      expect(scale, `${label} scale finite`).toBeGreaterThan(0.5);
      const invDiag = 1.0 / Math.sqrt(aspect * aspect + 1.0);
      const ax = aspect * invDiag;
      const ay = invDiag;
      const k1 = (d1 / 100.0) * 0.30;
      const k2 = (d2 / 100.0) * 0.14;

      let maxBoundaryMult = 0;
      for (let i = 0; i <= 100; i++) {
        const t = i / 100;
        // Top/bottom edge and left/right edge
        for (const [u, v] of [[0.5 + 0.5 * t, 1.0], [1.0, 0.5 + 0.5 * t]] as [number, number][]) {
          const px = (u - 0.5) * 2.0 * ax;
          const py = (v - 0.5) * 2.0 * ay;
          const r2 = px * px + py * py;
          const mult = (1.0 + k1 * r2 + k2 * r2 * r2) * scale;
          expect(mult, `${label} OOB at (${u},${v})`).toBeLessThanOrEqual(1.0 + 1e-5);
          if (mult > maxBoundaryMult) maxBoundaryMult = mult;
        }
      }
      // Exact largest inscribed frame: boundary touches 1.0 within 1e-4!
      expect(maxBoundaryMult, `${label} exact inscribed touch`).toBeCloseTo(1.0, 4);
    }
  });

  it("changes framing proportionally when Constrain Crop is toggled on vs off", () => {
    const scale = computeLensAutoScale(1.5, -48, 18);
    expect(scale).toBeGreaterThan(1.03);
    const [uConstrained] = warpLensUvOptical(0.75, 0.5, 1.5, -48, 18, true);
    const [uUnconstrained] = warpLensUvOptical(0.75, 0.5, 1.5, -48, 18, false);
    expect((uConstrained - 0.5) / (uUnconstrained - 0.5)).toBeCloseTo(scale, 5);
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

describe("applyLensVignetteOpticalPixel (v0.33 Circular Corner-Normalized Vignette + Highlight Rolloff)", () => {
  it("preserves exact circular physical sensor symmetry on 3:2 frames and prevents top-edge sky over-brightening", () => {
    const aspect = 1.5;
    const d = 0.25; // physical vertical offset
    // Equal physical sensor distance along horizontal vs vertical axes gets identical gain
    const horiz = applyLensVignetteOpticalPixel(0.4, 0.4, 0.4, 0.5 + d / aspect, 0.5, aspect, 60);
    const vert = applyLensVignetteOpticalPixel(0.4, 0.4, 0.4, 0.5, 0.5 + d, aspect, 60);
    expect(horiz[0]).toBeCloseTo(vert[0], 6);
    expect(horiz[1]).toBeCloseTo(vert[1], 6);
    expect(horiz[2]).toBeCloseTo(vert[2], 6);

    // Center is strictly invariant for any setting
    expect(applyLensVignetteOpticalPixel(0.4, 0.5, 0.6, 0.5, 0.5, aspect, 80)).toEqual([0.4, 0.5, 0.6]);
    expect(applyLensVignetteOpticalPixel(0.4, 0.5, 0.6, 0, 0, aspect, 0)).toEqual([0.4, 0.5, 0.6]);

    // On 3:2, top mid-edge (r2 = 0.308) receives > 2.25x less lift than corner (r2 = 1.0)
    const [topR] = applyLensVignetteOpticalPixel(0.4, 0.4, 0.4, 0.5, 0.0, aspect, 60);
    const [cornerR] = applyLensVignetteOpticalPixel(0.4, 0.4, 0.4, 0.0, 0.0, aspect, 60);
    const topBoost = topR - 0.4;
    const cornerBoost = cornerR - 0.4;
    expect(topBoost).toBeGreaterThan(0);
    expect(cornerBoost / topBoost).toBeGreaterThan(2.25);

    // Negative vignette darkens corners cleanly
    const [darkR] = applyLensVignetteOpticalPixel(0.6, 0.6, 0.6, 0.0, 0.0, aspect, -80);
    expect(darkR).toBeCloseTo(0.6 * (1.0 - 0.8 * 0.65), 5);
  });

  it("prevents bright blue sky (0.45, 0.68, 0.90) at RF 16mm corner (+46) from clipping into a cyan/white halo", () => {
    const sky: [number, number, number] = [0.45, 0.68, 0.90];
    // Legacy formula clips blue hard to 1.0 (0.90 * 1.299 = 1.169 -> 1.0)
    const [, , legacyB] = applyLensVignettePixel(sky[0], sky[1], sky[2], 0, 0, 46);
    expect(legacyB).toBe(1.0);

    // Optical vignette with highlight rolloff lifts gently without clipping blue or shifting hue
    const [outR, outG, outB] = applyLensVignetteOpticalPixel(sky[0], sky[1], sky[2], 0, 0, 1.5, 46);
    expect(outB).toBeGreaterThan(sky[2]);
    expect(outB).toBeLessThan(0.99);
    // Exact hue ratio preserved (r/b and g/b unchanged)
    expect(outR / outB).toBeCloseTo(sky[0] / sky[2], 5);
    expect(outG / outB).toBeCloseTo(sky[1] / sky[2], 5);

    // Even at extreme +100 on very bright sky, positive vignette never darkens and never clips
    const [, , hiB] = applyLensVignetteOpticalPixel(0.5, 0.72, 0.96, 0, 0, 1.5, 100);
    expect(hiB).toBeGreaterThanOrEqual(0.96);
    expect(hiB).toBeLessThan(1.0);
  });

  it("matches full v2 CPU pipeline applyFullPipelineToRgba on a 3:2 frame within <= 2/255", () => {
    const w = 31;
    const h = 21; // ~3:2 aspect
    const aspect = w / h;
    const src = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      src[i * 4] = Math.round(0.45 * 255);
      src[i * 4 + 1] = Math.round(0.68 * 255);
      src[i * 4 + 2] = Math.round(0.90 * 255);
      src[i * 4 + 3] = 255;
    }
    const dst = new Uint8ClampedArray(src.length);
    applyFullPipelineToRgba(
      src,
      w,
      h,
      dst,
      w,
      h,
      { ...createDefaultEditSettings(), processVersion: 2, lensVignette: 46 },
      { applyCrop: false }
    );
    const pts: Array<[number, number]> = [
      [0, 0],
      [15, 0],
      [0, 10],
      [15, 10],
    ];
    for (const [px, py] of pts) {
      const idx = (py * w + px) * 4;
      const [er, eg, eb] = applyLensVignetteOpticalPixel(
        src[idx] / 255,
        src[idx + 1] / 255,
        src[idx + 2] / 255,
        px / (w - 1),
        py / (h - 1),
        aspect,
        46
      );
      expect(Math.abs(dst[idx] / 255 - er)).toBeLessThanOrEqual(2 / 255);
      expect(Math.abs(dst[idx + 1] / 255 - eg)).toBeLessThanOrEqual(2 / 255);
      expect(Math.abs(dst[idx + 2] / 255 - eb)).toBeLessThanOrEqual(2 / 255);
    }
    // Corner blue pixel stays strictly unclipped (< 255)
    expect(dst[2]).toBeLessThan(255);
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
    expect(LENS_SLIDER_SPECS).toHaveLength(5);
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
      lensDistortionK2: -130,
      lensConstrainCrop: false,
      lensChromaticAberration: -150,
      lensDefringe: -10,
      lensVignette: 75,
    });
    expect(clamped).toEqual({
      lensDistortion: 100,
      lensDistortionK2: -100,
      lensConstrainCrop: false,
      lensChromaticAberration: -100,
      lensDefringe: 0,
      lensVignette: 75,
    });
    expect(hasLensCorrectionsEdits(clamped)).toBe(true);
    expect(hasLensCorrectionsEdits({ ...DEFAULT_LENS_CORRECTIONS, lensDistortionK2: 12 })).toBe(true);

    expect(formatLensValue("lensDistortion", 42)).toBe("+42");
    expect(formatLensValue("lensDistortionK2", 18)).toBe("+18");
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

  it("exports a WebGL2 GLSL snippet with all v0.30 optical lens uniforms and stage helpers", () => {
    expect(LENS_CORRECTIONS_GLSL_SNIPPET).toContain("u_lensDistortion");
    expect(LENS_CORRECTIONS_GLSL_SNIPPET).toContain("u_lensDistortionK2");
    expect(LENS_CORRECTIONS_GLSL_SNIPPET).toContain("u_lensConstrainCrop");
    expect(LENS_CORRECTIONS_GLSL_SNIPPET).toContain("u_imageAspect");
    expect(LENS_CORRECTIONS_GLSL_SNIPPET).toContain("u_lensChromaticAberration");
    expect(LENS_CORRECTIONS_GLSL_SNIPPET).toContain("u_lensDefringe");
    expect(LENS_CORRECTIONS_GLSL_SNIPPET).toContain("u_lensVignette");
    expect(LENS_CORRECTIONS_GLSL_SNIPPET).toContain("computeLensAutoScaleGlsl");
    expect(LENS_CORRECTIONS_GLSL_SNIPPET).toContain("applyLensDistortionUv");
    expect(LENS_CORRECTIONS_GLSL_SNIPPET).toContain(
      "sampleLensChromaticAberration"
    );
    expect(LENS_CORRECTIONS_GLSL_SNIPPET).toContain("applyLensVignetteStage");
    expect(LENS_CORRECTIONS_GLSL_SNIPPET).toContain("applyLensDefringeStage");
  });
});
