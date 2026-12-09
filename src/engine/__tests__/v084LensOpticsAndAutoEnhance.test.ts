import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_EDIT_SETTINGS,
  createDefaultEditSettings,
  hasLensCorrectionsEdits,
  normalizeEditSettings,
} from "../../types/darkknight";
import {
  ALL_LENS_SLIDER_SPECS,
  clampLensValue,
  formatLensValue,
} from "../../types/lensWatermark";
import {
  applyLensVignettePolyPixel,
  applySplitDefringePixel,
  computeChromaticAberrationUvs,
  computeEffectiveLensUniforms,
  evalLateralTcaScale,
  evalLensfunVignetteGain,
} from "../lensWatermarkMath";
import { parseLensfunXml } from "../lensfunLoader";
import {
  clearCustomLensProfiles,
  importLensfunXml,
  interpolateVignetteApertureTable,
  matchLensProfile,
} from "../lensProfiles";
import { applyFullPipelineToRgba } from "../colorPipeline";
import { COLOR_PASS_FRAGMENT_SHADER_SOURCE } from "../shaders/colorPass.frag";
import {
  analyzeSceneAreaAveraged,
  computeDeepAutoEnhance,
  evaluateProjectedClipForEdits,
  isInclusiveSkin,
} from "../sceneAutoEnhance";

afterEach(() => {
  clearCustomLensProfiles();
});

const MULTI_APERTURE_AND_CUBIC_TCA_XML = `
<lensdatabase version="2">
  <lens>
    <maker>OptiLab</maker>
    <model>Prime 35mm f/1.4 APO</model>
    <mount>Sony E</mount>
    <cropfactor>1.0</cropfactor>
    <calibration>
      <distortion model="poly5" focal="35" k1="-0.018" k2="0.002"/>
      <vignetting model="pa" focal="35" aperture="1.4" distance="1000" k1="-0.58" k2="0.14" k3="-0.06"/>
      <vignetting model="pa" focal="35" aperture="2.8" distance="1000" k1="-0.30" k2="0.06" k3="-0.02"/>
      <vignetting model="pa" focal="35" aperture="4.0" distance="1000" k1="-0.16" k2="0.02" k3="0.0"/>
      <vignetting model="pa" focal="35" aperture="8.0" distance="1000" k1="-0.05" k2="0.0" k3="0.0"/>
      <tca model="poly3" focal="35" vr="1.0008" cr="-0.0003" br="0.00025" vb="0.9994" cb="0.00015" bb="-0.00010"/>
    </calibration>
  </lens>
</lensdatabase>
`;

describe("v0.84.0 — Full Lensfun Optical Fidelity (Cubic R/B TCA, Multi-Aperture Vignette, Split Defringe)", () => {
  it("evaluates independent R/B cubic lateral TCA polynomials and clamps/defaults lensCaBlue cleanly", () => {
    // Identity & center invariance
    expect(evalLateralTcaScale(1.0, 0.0, 0.0, 0.0)).toBeCloseTo(1.0, 8);
    expect(evalLateralTcaScale(1.0, 0.0, 0.0, 0.85)).toBeCloseTo(1.0, 8);

    // Exact cubic scale polynomial: v + c*r + b*r^2
    const rScale = evalLateralTcaScale(1.0008, -0.0003, 0.00025, 0.8);
    const bScale = evalLateralTcaScale(0.9994, 0.00015, -0.00010, 0.8);
    expect(rScale).toBeCloseTo(1.0008 - 0.0003 * 0.8 + 0.00025 * 0.64, 8);
    expect(bScale).toBeCloseTo(0.9994 + 0.00015 * 0.8 - 0.00010 * 0.64, 8);
    expect(rScale).toBeGreaterThan(1.0);
    expect(bScale).toBeLessThan(1.0);
    // Asymmetric R vs B magnitude (not collapsed to symmetric scalar!)
    expect(Math.abs((rScale - 1.0) + (bScale - 1.0))).toBeGreaterThan(1e-4);

    // Clamping safety on pathological coefficients
    expect(evalLateralTcaScale(1.5, 0, 0, 1.0)).toBe(1.05);
    expect(evalLateralTcaScale(0.5, 0, 0, 1.0)).toBe(0.95);

    // Parse XML preserves exact tcaRed & tcaBlue tuples
    const parsed = parseLensfunXml(MULTI_APERTURE_AND_CUBIC_TCA_XML);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].calibration?.tca).toHaveLength(1);
    expect(parsed[0].calibration?.tca[0].tcaRed).toEqual([1.0008, -0.0003, 0.00025]);
    expect(parsed[0].calibration?.tca[0].tcaBlue).toEqual([0.9994, 0.00015, -0.00010]);

    // matchLensProfile exposes tcaRed, tcaBlue, and independent caBlue
    importLensfunXml(MULTI_APERTURE_AND_CUBIC_TCA_XML);
    const matched = matchLensProfile("OptiLab Prime 35mm f/1.4 APO", 35, { aperture: 1.4 });
    expect(matched).not.toBeNull();
    expect(matched!.tcaRed).toEqual([1.0008, -0.0003, 0.00025]);
    expect(matched!.tcaBlue).toEqual([0.9994, 0.00015, -0.00010]);
    expect(typeof matched!.caBlue).toBe("number");
    expect(matched!.caBlue!).toBeLessThan(0);

    // Backward-compatible defaults & clamping on EditSettings + lensWatermark helpers
    expect(DEFAULT_EDIT_SETTINGS.lensCaBlue).toBe(0);
    expect(DEFAULT_EDIT_SETTINGS.lensDefringeGreen).toBe(0);
    expect(DEFAULT_EDIT_SETTINGS.lensVignetteK2).toBe(0);
    const normalized = normalizeEditSettings({
      lensCaBlue: 250,
      lensDefringeGreen: -30,
      lensVignetteK2: -180,
    });
    expect(normalized.lensCaBlue).toBe(100);
    expect(normalized.lensDefringeGreen).toBe(0);
    expect(normalized.lensVignetteK2).toBe(-100);
    expect(hasLensCorrectionsEdits({ lensCaBlue: 15 })).toBe(true);
    expect(hasLensCorrectionsEdits({ lensDefringeGreen: 20 })).toBe(true);
    expect(clampLensValue("lensCaBlue", -140)).toBe(-100);
    expect(clampLensValue("lensDefringeGreen", 140)).toBe(100);
    expect(formatLensValue("lensCaBlue", 24)).toBe("+24");
    expect(formatLensValue("lensDefringeGreen", 42)).toBe("42");
    expect(ALL_LENS_SLIDER_SPECS.map((s) => s.key)).toContain("lensCaBlue");
    expect(ALL_LENS_SLIDER_SPECS.map((s) => s.key)).toContain("lensDefringeGreen");

    // Independent Blue-only CA shifts Blue while leaving Red at exact Green UV
    const blueOnly = computeChromaticAberrationUvs(0.9, 0.5, 0, 80);
    expect(blueOnly.r).toEqual(blueOnly.g);
    expect(blueOnly.b[0]).toBeGreaterThan(blueOnly.g[0]);

    // Asymmetric cubic TCA shifts R and B differently in computeChromaticAberrationUvs & uniform helper
    const cubicUvs = computeChromaticAberrationUvs(
      0.9,
      0.5,
      0,
      0,
      1.5,
      [1.003, 0.002, 0.001],
      [0.999, 0.0, -0.0005]
    );
    expect(cubicUvs.r[0] - cubicUvs.g[0]).toBeGreaterThan(0);
    expect(cubicUvs.g[0] - cubicUvs.b[0]).toBeGreaterThan(0);
    expect(
      Math.abs((cubicUvs.r[0] - cubicUvs.g[0]) - (cubicUvs.g[0] - cubicUvs.b[0]))
    ).toBeGreaterThan(0.0005);

    const effU = computeEffectiveLensUniforms({
      lensChromaticAberration: 50,
      lensCaBlue: -25,
      lensDefringe: 40,
      lensDefringeGreen: 65,
    });
    expect(effU.tcaRed[0]).toBeCloseTo(1.0 + 0.003, 6);
    expect(effU.tcaBlue[0]).toBeCloseTo(1.0 - 0.0015, 6);
    expect(effU.lensDefringe).toBe(40);
    expect(effU.lensDefringeGreen).toBe(65);

    // WebGL2 Pass 1 shader declares cubic TCA, split defringe, and vignette poly uniforms
    expect(COLOR_PASS_FRAGMENT_SHADER_SOURCE).toContain("uniform vec3 u_lensTcaRed;");
    expect(COLOR_PASS_FRAGMENT_SHADER_SOURCE).toContain("uniform vec3 u_lensTcaBlue;");
    expect(COLOR_PASS_FRAGMENT_SHADER_SOURCE).toContain("uniform float u_lensDefringeGreen;");
    expect(COLOR_PASS_FRAGMENT_SHADER_SOURCE).toContain("uniform vec3 u_lensVignettePoly;");
    expect(COLOR_PASS_FRAGMENT_SHADER_SOURCE).toContain("evalLateralTcaScale");
    // Compact +/-1..2px defringe taps, NOT legacy 0.0015 * max sparse cross, and strictly independent green defringe
    expect(COLOR_PASS_FRAGMENT_SHADER_SOURCE).toContain("vec2 px2 = px1 * 2.0;");
    expect(COLOR_PASS_FRAGMENT_SHADER_SOURCE).not.toContain("0.0015 * max(texSz.x, texSz.y)");
    expect(COLOR_PASS_FRAGMENT_SHADER_SOURCE).toContain(
      "float greenAmt = clamp(u_lensDefringeGreen, 0.0, 100.0) / 100.0;"
    );
    expect(COLOR_PASS_FRAGMENT_SHADER_SOURCE).not.toContain("purpleAmt * 0.85");
  });

  it("interpolates multi-aperture k1/k2/k3 vignette tables smoothly in log2(fNumber) across f/1.4, f/2.8, f/4, f/8", () => {
    importLensfunXml(MULTI_APERTURE_AND_CUBIC_TCA_XML);

    const m14 = matchLensProfile("OptiLab Prime 35mm f/1.4 APO", 35, { aperture: 1.4 })!;
    const m20 = matchLensProfile("OptiLab Prime 35mm f/1.4 APO", 35, { aperture: 2.0 })!;
    const m28 = matchLensProfile("OptiLab Prime 35mm f/1.4 APO", 35, { aperture: 2.8 })!;
    const m40 = matchLensProfile("OptiLab Prime 35mm f/1.4 APO", 35, { aperture: 4.0 })!;
    const m56 = matchLensProfile("OptiLab Prime 35mm f/1.4 APO", 35, { aperture: 5.6 })!;
    const m80 = matchLensProfile("OptiLab Prime 35mm f/1.4 APO", 35, { aperture: 8.0 })!;

    expect(m14.vignetteCoeffs).toEqual([-0.58, 0.14, -0.06]);
    expect(m28.vignetteCoeffs).toEqual([-0.30, 0.06, -0.02]);
    expect(m40.vignetteCoeffs).toEqual([-0.16, 0.02, 0.0]);
    expect(m80.vignetteCoeffs).toEqual([-0.05, 0.0, 0.0]);

    // Strictly different calibrated corner falloff at f/1.4 vs f/2.8 vs f/4 vs f/8!
    const gain14 = evalLensfunVignetteGain(1.0, ...m14.vignetteCoeffs!);
    const gain28 = evalLensfunVignetteGain(1.0, ...m28.vignetteCoeffs!);
    const gain40 = evalLensfunVignetteGain(1.0, ...m40.vignetteCoeffs!);
    const gain80 = evalLensfunVignetteGain(1.0, ...m80.vignetteCoeffs!);
    expect(gain14).toBeGreaterThan(gain28);
    expect(gain28).toBeGreaterThan(gain40);
    expect(gain40).toBeGreaterThan(gain80);
    expect(gain80).toBeGreaterThan(1.0);
    expect(m14.vignette).toBeGreaterThan(m28.vignette);
    expect(m28.vignette).toBeGreaterThan(m40.vignette);
    expect(m40.vignette).toBeGreaterThan(m80.vignette);

    // Exact log2(fNumber) interpolation at 1-stop midpoints: f/2.0 (between 1.4 & 2.8) and f/5.6 (between 4 & 8)
    const t20 = (Math.log2(2.0) - Math.log2(1.4)) / (Math.log2(2.8) - Math.log2(1.4));
    expect(m20.vignetteCoeffs![0]).toBeCloseTo(-0.58 + (-0.30 - -0.58) * t20, 5);
    expect(m20.vignetteCoeffs![1]).toBeCloseTo(0.14 + (0.06 - 0.14) * t20, 5);

    const t56 = (Math.log2(5.6) - Math.log2(4.0)) / (Math.log2(8.0) - Math.log2(4.0));
    expect(m56.vignetteCoeffs![0]).toBeCloseTo(-0.16 + (-0.05 - -0.16) * t56, 5);

    // Direct helper handles unsorted entries gracefully
    const unsortedInterp = interpolateVignetteApertureTable(
      [
        { aperture: 8.0, k1: -0.05, k2: 0, k3: 0 },
        { aperture: 1.4, k1: -0.58, k2: 0.14, k3: -0.06 },
      ],
      1.4
    );
    expect(unsortedInterp).toEqual([-0.58, 0.14, -0.06]);

    // Polynomial vignette pixel operator preserves center, lifts corners proportionally, and prevents highlight clipping
    const center = applyLensVignettePolyPixel(0.4, 0.4, 0.4, 0.5, 0.5, 1.5, -0.58, 0.14, -0.06);
    const corner14 = applyLensVignettePolyPixel(0.4, 0.4, 0.4, 0.0, 0.0, 1.5, -0.58, 0.14, -0.06);
    const corner80 = applyLensVignettePolyPixel(0.4, 0.4, 0.4, 0.0, 0.0, 1.5, -0.05, 0.0, 0.0);
    expect(center[0]).toBeCloseTo(0.4, 6);
    expect(corner14[0]).toBeGreaterThan(corner80[0]);
    expect(corner80[0]).toBeGreaterThan(center[0]);

    const skyCorner = applyLensVignettePolyPixel(0.45, 0.68, 0.90, 0.0, 0.0, 1.5, -0.58, 0.14, -0.06);
    expect(skyCorner[2]).toBeGreaterThan(0.90);
    expect(skyCorner[2]).toBeLessThan(1.0);
  });

  it("suppresses bright-edge purple & green fringes (>= 50%) while sparing flat/backlit green foliage (< 5% loss) and real purple fabric", () => {
    const w = 96;
    const h = 96;
    const src = new Uint8ClampedArray(w * h * 4);

    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        let r = 128;
        let g = 128;
        let b = 128;

        if (y < 48 && x < 48) {
          // Quadrant 1: Real backlit purple fabric (x <= 24) right up against bright white background (x > 24)
          if (x <= 24) {
            r = 188;
            g = 42;
            b = 198;
          } else {
            r = 246;
            g = 246;
            b = 246;
          }
        } else if (y >= 48 && x < 48) {
          // Quadrant 2: Real backlit green foliage (x <= 24) right up against bright white sky (x > 24)
          if (x <= 24) {
            r = 42;
            g = 192;
            b = 52;
          } else {
            r = 246;
            g = 246;
            b = 246;
          }
        } else if (y < 48 && x >= 48) {
          // Quadrant 3: Dark branch (x < 70) + 2px PURPLE fringe (x = 70, 71) + bright white sky (x > 71)
          if (x < 70) {
            r = 18;
            g = 18;
            b = 18;
          } else if (x === 70 || x === 71) {
            r = 216;
            g = 38;
            b = 224;
          } else {
            r = 246;
            g = 246;
            b = 246;
          }
        } else {
          // Quadrant 4: Dark branch (x < 70) + 2px GREEN fringe (x = 70, 71) + bright white sky (x > 71)
          if (x < 70) {
            r = 18;
            g = 18;
            b = 18;
          } else if (x === 70 || x === 71) {
            r = 36;
            g = 222;
            b = 42;
          } else {
            r = 246;
            g = 246;
            b = 246;
          }
        }
        src[i] = r;
        src[i + 1] = g;
        src[i + 2] = b;
        src[i + 3] = 255;
      }
    }

    const chromaAt = (buf: Uint8ClampedArray, x: number, y: number): number => {
      const i = (y * w + x) * 4;
      return Math.max(buf[i], buf[i + 1], buf[i + 2]) - Math.min(buf[i], buf[i + 1], buf[i + 2]);
    };

    // 1. Combined Split Purple + Green Defringe (both active)
    const dstBoth = new Uint8ClampedArray(src.length);
    applyFullPipelineToRgba(
      src,
      w,
      h,
      dstBoth,
      w,
      h,
      normalizeEditSettings({ processVersion: 2, lensDefringe: 90, lensDefringeGreen: 90 }),
      { applyCrop: false }
    );

    // Bright-edge purple fringe (both pixels of 2px band) suppressed >= 50%
    const purpleReduction0 = 1 - chromaAt(dstBoth, 70, 24) / chromaAt(src, 70, 24);
    const purpleReduction1 = 1 - chromaAt(dstBoth, 71, 24) / chromaAt(src, 71, 24);
    expect(purpleReduction0).toBeGreaterThanOrEqual(0.5);
    expect(purpleReduction1).toBeGreaterThanOrEqual(0.5);

    // Bright-edge green fringe (both pixels of 2px band) suppressed >= 50%
    const greenReduction0 = 1 - chromaAt(dstBoth, 70, 72) / chromaAt(src, 70, 72);
    const greenReduction1 = 1 - chromaAt(dstBoth, 71, 72) / chromaAt(src, 71, 72);
    expect(greenReduction0).toBeGreaterThanOrEqual(0.5);
    expect(greenReduction1).toBeGreaterThanOrEqual(0.5);

    // Flat AND backlit edge green foliage spared (< 5% chroma loss!)
    const foliageInteriorLoss = 1 - chromaAt(dstBoth, 12, 72) / chromaAt(src, 12, 72);
    const foliageEdgeLoss = 1 - chromaAt(dstBoth, 24, 72) / chromaAt(src, 24, 72);
    expect(foliageInteriorLoss).toBeLessThan(0.05);
    expect(foliageEdgeLoss).toBeLessThan(0.05);

    // Real purple fabric interior AND backlit bright edge spared (< 5% chroma loss!)
    const fabricInteriorLoss = 1 - chromaAt(dstBoth, 12, 24) / chromaAt(src, 12, 24);
    const fabricEdgeLoss = 1 - chromaAt(dstBoth, 24, 24) / chromaAt(src, 24, 24);
    expect(fabricInteriorLoss).toBeLessThan(0.05);
    expect(fabricEdgeLoss).toBeLessThan(0.05);

    // 2. Independent Purple-only Defringe (lensDefringe = 80, lensDefringeGreen = 0)
    const dstPurpleOnly = new Uint8ClampedArray(src.length);
    applyFullPipelineToRgba(
      src,
      w,
      h,
      dstPurpleOnly,
      w,
      h,
      normalizeEditSettings({ processVersion: 2, lensDefringe: 80, lensDefringeGreen: 0 }),
      { applyCrop: false }
    );
    expect(1 - chromaAt(dstPurpleOnly, 70, 24) / chromaAt(src, 70, 24)).toBeGreaterThanOrEqual(0.5);
    // Green fringe is 100% untouched when lensDefringeGreen === 0 (strict parity with Rust lens.rs)
    expect(chromaAt(dstPurpleOnly, 70, 72)).toBe(chromaAt(src, 70, 72));
    expect(chromaAt(dstPurpleOnly, 71, 72)).toBe(chromaAt(src, 71, 72));
    // Purple fabric still spared (< 5% chroma loss)
    expect(1 - chromaAt(dstPurpleOnly, 24, 24) / chromaAt(src, 24, 24)).toBeLessThan(0.05);

    // 3. Independent Green-only Defringe (lensDefringe = 0, lensDefringeGreen = 80)
    const dstGreenOnly = new Uint8ClampedArray(src.length);
    applyFullPipelineToRgba(
      src,
      w,
      h,
      dstGreenOnly,
      w,
      h,
      normalizeEditSettings({ processVersion: 2, lensDefringe: 0, lensDefringeGreen: 80 }),
      { applyCrop: false }
    );
    expect(1 - chromaAt(dstGreenOnly, 70, 72) / chromaAt(src, 70, 72)).toBeGreaterThanOrEqual(0.5);
    // Purple fringe is 100% untouched when lensDefringe === 0
    expect(chromaAt(dstGreenOnly, 70, 24)).toBe(chromaAt(src, 70, 24));
    expect(chromaAt(dstGreenOnly, 71, 24)).toBe(chromaAt(src, 71, 24));
    // Green foliage still spared (< 5% chroma loss)
    expect(1 - chromaAt(dstGreenOnly, 24, 72) / chromaAt(src, 24, 72)).toBeLessThan(0.05);

    // Pure pixel helper checks independent purple vs green channel isolation
    const [pr, pg, pb] = applySplitDefringePixel(0.85, 0.15, 0.88, 0.85, 0, 100, 1.0, 1.0, 0.95);
    expect(pr).toBeCloseTo(0.85, 6);
    expect(pg).toBeCloseTo(0.15, 6);
    expect(pb).toBeCloseTo(0.88, 6);
  });
});

describe("v0.84.0 — Auto-Enhance v2 Calibration (v2 DCP Clip Projection, 320x240 Area-Averaging, Non-Skin Rejection)", () => {
  it("models v2 linear tone + v2 Koschmieder DCP Dehaze accurately in evaluateProjectedClipForEdits", () => {
    const w = 120;
    const h = 90;
    const hazy = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const o = (y * w + x) * 4;
        // Bright hazy sky approaching highlight ceiling where legacy v1 dehaze vs v2 DCP dehaze diverge
        const t = x / (w - 1);
        hazy[o] = Math.round((0.72 + 0.22 * t) * 255);
        hazy[o + 1] = Math.round((0.76 + 0.18 * t) * 255);
        hazy[o + 2] = Math.round((0.82 + 0.14 * t) * 255);
        hazy[o + 3] = 255;
      }
    }

    const [v2ClipAny] = evaluateProjectedClipForEdits(hazy, w, h, {
      processVersion: 2,
      exposure: 0.2,
      dehaze: 45,
    });
    const [v1ClipAny] = evaluateProjectedClipForEdits(hazy, w, h, {
      processVersion: 1,
      exposure: 0.2,
      dehaze: 45,
    });

    // Legacy v1 per-pixel dehaze blindly boosts gain (1 + dh*0.28) + 0.04*dh, aggressively clipping bright haze,
    // whereas v2 linear rolloff + Koschmieder DCP dehaze preserves bright atmospheric sky highlights!
    expect(v1ClipAny).toBeGreaterThan(0.25);
    expect(v2ClipAny).toBeLessThan(v1ClipAny);

    // Verify v2 projected clip stays closely aligned with actual v2 full pipeline render
    const v2Edits = normalizeEditSettings({ processVersion: 2, exposure: 0.2, dehaze: 45 });
    const rendered = new Uint8ClampedArray(hazy.length);
    applyFullPipelineToRgba(hazy, w, h, rendered, w, h, v2Edits);
    let actualClip = 0;
    for (let i = 0; i < rendered.length; i += 4) {
      if (rendered[i] >= 253 || rendered[i + 1] >= 253 || rendered[i + 2] >= 253) actualClip++;
    }
    expect(Math.abs(v2ClipAny - actualClip / (w * h))).toBeLessThan(0.15);
  });

  it("performs 320x240 area-averaged analysis without strided nearest-neighbor aliasing", () => {
    // 640x480 1px checkerboard (0 and 240 alternating): strided step=2 nearest-neighbor would sample ONLY 0 (or ONLY 240)!
    // True 320x240 box area-averaging averages every 2x2 block cleanly to exact 120 / 255 (~0.4706)!
    const w = 640;
    const h = 480;
    const checker = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const val = ((x + y) & 1) === 0 ? 0 : 240;
        const o = (y * w + x) * 4;
        checker[o] = val;
        checker[o + 1] = val;
        checker[o + 2] = val;
        checker[o + 3] = 255;
      }
    }

    const res = analyzeSceneAreaAveraged(checker, w, h);
    expect(res.width).toBe(320);
    expect(res.height).toBe(240);
    expect(res.metrics.meanLum).toBeCloseTo(120 / 255, 2);
    expect(res.metrics.p50).toBeCloseTo(120 / 255, 2);
  });

  it("rejects warm brick, warm oak wood, and desert sand as non-skin while accepting Fitzpatrick I–VI skin tones", () => {
    // Real Fitzpatrick I–VI skin samples MUST pass
    expect(isInclusiveSkin(230 / 255, 178 / 255, 165 / 255)).toBe(true); // Fitzpatrick I
    expect(isInclusiveSkin(209 / 255, 150 / 255, 117 / 255)).toBe(true); // Fitzpatrick III
    expect(isInclusiveSkin(58 / 255, 36 / 255, 26 / 255)).toBe(true); // Fitzpatrick VI

    // Warm terracotta brick, oak wood, and golden desert sand MUST be rejected
    expect(isInclusiveSkin(178 / 255, 82 / 255, 58 / 255)).toBe(false); // Warm brick
    expect(isInclusiveSkin(168 / 255, 106 / 255, 42 / 255)).toBe(false); // Warm oak wood
    expect(isInclusiveSkin(205 / 255, 148 / 255, 72 / 255)).toBe(false); // Desert dune sand

    // Full-frame textured warm wood / brick scene must NOT trigger portrait skinFraction (> 0.03)
    const w = 160;
    const h = 120;
    const woodBuf = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const grain = Math.sin(y * 0.8 + Math.sin(x * 0.15) * 2.0) * 18;
        const o = (y * w + x) * 4;
        woodBuf[o] = Math.max(0, Math.min(255, Math.round(172 + grain)));
        woodBuf[o + 1] = Math.max(0, Math.min(255, Math.round(110 + grain * 0.7)));
        woodBuf[o + 2] = Math.max(0, Math.min(255, Math.round(48 + grain * 0.4)));
        woodBuf[o + 3] = 255;
      }
    }
    const woodAuto = computeDeepAutoEnhance(woodBuf, w, h, createDefaultEditSettings(), "balanced");
    expect(woodAuto.metrics.skinFraction).toBeLessThan(0.03);
  });
});

describe("v0.84.0 — Secondary Workspace Chrome Neutrality", () => {
  it("replaces cool blue-tinted dark gray backgrounds with neutral var(--bg-*) tokens across secondary CSS sheets", async () => {
    const fsMod = (await import(/* @vite-ignore */ ("node:" + "fs"))) as {
      readFileSync: (url: URL, encoding: string) => string;
    };
    const sheets: ReadonlyArray<[string, URL]> = [
      ["src/styles/inbox.css", new URL("../../styles/inbox.css", import.meta.url)],
      ["src/styles/duplicateCulling.css", new URL("../../styles/duplicateCulling.css", import.meta.url)],
      ["src/styles/duplicateFullscreen.css", new URL("../../styles/duplicateFullscreen.css", import.meta.url)],
      ["src/styles/googlePhotosPublish.css", new URL("../../styles/googlePhotosPublish.css", import.meta.url)],
    ];
    const forbiddenCoolHexes = [
      "#121216",
      "#141418",
      "#16161b",
      "#1a1a20",
      "#1c1c22",
      "#131317",
      "#131318",
      "#1a1a21",
    ];
    for (const [rel, url] of sheets) {
      const text = fsMod.readFileSync(url, "utf8");
      expect(text.length, `${rel} should be non-empty`).toBeGreaterThan(100);
      for (const hex of forbiddenCoolHexes) {
        expect(text.toLowerCase(), `${rel} still contains cool hex ${hex}`).not.toContain(hex);
      }
      expect(text, `${rel} should use neutral --bg-* tokens`).toMatch(
        /var\(--bg-(?:canvas|panel|elevated)\)/
      );
    }
  });
});
