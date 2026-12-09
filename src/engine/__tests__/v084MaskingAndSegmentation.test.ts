import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_EDIT_SETTINGS,
  MAX_ALPHA_MAP_DIM,
  clampMaskLayer,
  createDefaultMaskLayer,
  createDefaultSubMask,
  hasMaskAdjustments,
  normalizeEditSettings,
} from "../../types/darkknight";
import {
  applyFullPipelineToRgba,
  applyLocalMaskAdjustmentsPixel,
  evaluateMaskAlphaPixel,
  srgbToLinear,
} from "../colorPipeline";
import { evaluateMaskAlpha } from "../maskMath";
import {
  MASK_ATLAS_FALLBACK_TILE_W,
  MASK_ATLAS_TILE_H,
  MASK_ATLAS_TILE_W,
  MASK_BRUSH_BAKE_DIM,
  WebglMaskAtlasManager,
  bakeMaskStrokesToAlphaMap,
  decodeMaskAlphaMap,
  maskUsesAtlas,
  rasterizeMaskTileR8,
  sampleDecodedAlphaMapBilinear,
} from "../maskAtlasCache";
import { buildSpatialDisplayPassFragmentShaderSource } from "../shaders/spatialDisplayPass.frag";
import {
  PASS2_ARRAY_UNIFORMS,
  bindPass2Uniforms,
  createUniformScratch,
} from "../webglUniformBinders";
import { detectAutoSkyDetailed } from "../autoSkyMask";
import { detectAutoSubjectDetailed } from "../autoSubjectMask";

function makeSolidRgba(
  w: number,
  h: number,
  r: number,
  g: number,
  b: number
): Uint8ClampedArray {
  const buf = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const o = i << 2;
    buf[o] = r;
    buf[o + 1] = g;
    buf[o + 2] = b;
    buf[o + 3] = 255;
  }
  return buf;
}

function measureLumaStdDev(rgba: Uint8ClampedArray, w: number, h: number, margin = 4): number {
  const vals: number[] = [];
  for (let y = margin; y < h - margin; y++) {
    for (let x = margin; x < w - margin; x++) {
      const o = (y * w + x) << 2;
      vals.push(0.2126 * rgba[o] + 0.7152 * rgba[o + 1] + 0.0722 * rgba[o + 2]);
    }
  }
  const mean = vals.reduce((a, b) => a + b, 0) / Math.max(1, vals.length);
  const variance = vals.reduce((a, v) => a + (v - mean) * (v - mean), 0) / Math.max(1, vals.length);
  return Math.sqrt(variance);
}

function measureMeanRgb(
  rgba: Uint8ClampedArray,
  w: number,
  h: number,
  margin = 2
): [number, number, number] {
  let sr = 0, sg = 0, sb = 0, count = 0;
  for (let y = margin; y < h - margin; y++) {
    for (let x = margin; x < w - margin; x++) {
      const o = (y * w + x) << 2;
      sr += rgba[o];
      sg += rgba[o + 1];
      sb += rgba[o + 2];
      count++;
    }
  }
  return [sr / count, sg / count, sb / count];
}

describe("v0.84.0 Sprint 4 — Pre-Grain Local Masking & Linear-Light Tone Science", () => {
  it("executes Local Masks BEFORE Film Grain so lifting mask Exposure +2 EV never amplifies grain", () => {
    const w = 64;
    const h = 64;
    // Start with dark-mid gray (64) and lift via full-frame mask +2 EV with strong Film Grain (75)
    const darkSrc = makeSolidRgba(w, h, 64, 64, 64);

    // Full-frame mask (Linear covering entire image) with +2.0 EV exposure lift
    const fullMask = createDefaultMaskLayer("linear", 1, "m-lift");
    fullMask.startY = 0.99;
    fullMask.endY = 1.0;
    fullMask.adjustments.exposure = 2.0;

    // Reference 1: Lift exposure +2 EV via mask WITHOUT grain to measure exact post-mask tone
    const liftedClean = new Uint8ClampedArray(darkSrc.length);
    applyFullPipelineToRgba(
      darkSrc,
      w,
      h,
      liftedClean,
      w,
      h,
      normalizeEditSettings({ ...DEFAULT_EDIT_SETTINGS, masks: [fullMask] })
    );
    const [targetR] = measureMeanRgb(liftedClean, w, h, 8);
    // Exact sRGB EOTF(64/255) * 2^2 -> OETF ~= 125/255
    expect(targetR).toBeGreaterThan(120);

    // Actual: Lift exposure +2 EV via mask WITH Film Grain = 75
    const maskedWithGrain = new Uint8ClampedArray(darkSrc.length);
    applyFullPipelineToRgba(
      darkSrc,
      w,
      h,
      maskedWithGrain,
      w,
      h,
      normalizeEditSettings({
        ...DEFAULT_EDIT_SETTINGS,
        grainAmount: 75,
        masks: [fullMask],
      })
    );

    // Reference 2: Identical post-exposure flat tone with Film Grain = 75 and NO mask
    const refSrc = makeSolidRgba(w, h, Math.round(targetR), Math.round(targetR), Math.round(targetR));
    const unmaskedWithGrain = new Uint8ClampedArray(refSrc.length);
    applyFullPipelineToRgba(
      refSrc,
      w,
      h,
      unmaskedWithGrain,
      w,
      h,
      normalizeEditSettings({ ...DEFAULT_EDIT_SETTINGS, grainAmount: 75 })
    );

    const maskedGrainStd = measureLumaStdDev(maskedWithGrain, w, h, 8);
    const refGrainStd = measureLumaStdDev(unmaskedWithGrain, w, h, 8);

    // If grain ran BEFORE the +2 EV mask lift, grain std-dev would be ~2x-3x higher!
    // Pre-grain local masking guarantees grain amplitude matches the reference within ~10%.
    expect(maskedGrainStd).toBeGreaterThan(2.0);
    expect(Math.abs(maskedGrainStd - refGrainStd) / refGrainStd).toBeLessThan(0.12);
  });

  it("orders GLSL Pass 2 stages as Denoise -> Local Masks -> Sharpness -> Film Grain -> Display Overlay", () => {
    const src = buildSpatialDisplayPassFragmentShaderSource({
      enableMasks: true,
      enableBrushMask: true,
    });
    const idxDenoise = src.indexOf("Stage F.25");
    const idxMasks = src.indexOf("Stage F.28");
    const idxSharp = src.indexOf("Stage F.3 — Sharpness");
    const idxGrain = src.indexOf("Stage F.4 — Deterministic Film Grain");
    const idxOverlay = src.indexOf("Stage G.1 — Display-Only Ruby-Red Mask Overlay");

    expect(idxDenoise).toBeGreaterThan(0);
    expect(idxMasks).toBeGreaterThan(idxDenoise);
    expect(idxSharp).toBeGreaterThan(idxMasks);
    expect(idxGrain).toBeGreaterThan(idxSharp);
    expect(idxOverlay).toBeGreaterThan(idxGrain);
  });

  it("uses white-point-anchored log2 Highlights & perceptual-toe Shadows in local masks (no muddy gray clouds)", () => {
    // Bright white cloud (0.98) pulled Highlights -100 stays luminous white (> 0.82), NOT muddy gray (~0.55)
    const [cr, cg, cb] = applyLocalMaskAdjustmentsPixel(0.98, 0.98, 0.98, { highlights: -100 });
    expect(cr).toBeGreaterThan(0.82);
    expect(cg).toBeCloseTo(cr, 4);
    expect(cb).toBeCloseTo(cr, 4);

    // Upper-mid cloud detail (0.80) recovers cleanly downward
    const [mr] = applyLocalMaskAdjustmentsPixel(0.80, 0.80, 0.80, { highlights: -100 });
    expect(mr).toBeLessThan(0.72);
    expect(mr).toBeGreaterThan(0.45);

    // Shadows +100 lifts dark shadow (0.15) cleanly while keeping pure black (0) strictly anchored at 0
    const [sr] = applyLocalMaskAdjustmentsPixel(0.15, 0.15, 0.15, { shadows: 100 });
    const [br] = applyLocalMaskAdjustmentsPixel(0.0, 0.0, 0.0, { shadows: 100 });
    expect(sr).toBeGreaterThan(0.22);
    expect(br).toBe(0);
  });

  it("uses linear-light luminance-conserving Local Mask WB (conserves neutral gray luminance within < 1% at Tint +100)", () => {
    const gray = 0.5;
    const baseLinY = srgbToLinear(gray);

    // Extreme Tint +100 on neutral gray: linear Rec.709 Y is conserved identically (< 1e-4) and sRGB Y within < 1%
    const [tr, tg, tb] = applyLocalMaskAdjustmentsPixel(gray, gray, gray, { tint: 100 });
    const outLinY = 0.2126 * srgbToLinear(tr) + 0.7152 * srgbToLinear(tg) + 0.0722 * srgbToLinear(tb);
    const outSrgbY = 0.2126 * tr + 0.7152 * tg + 0.0722 * tb;
    expect(Math.abs(outLinY - baseLinY) / baseLinY).toBeLessThan(0.005);
    expect(Math.abs(outSrgbY - gray) / gray).toBeLessThan(0.01);
    expect(tr).toBeGreaterThan(tg);
    expect(tb).toBeGreaterThan(tg);

    // Extreme Temperature +100 also conserves neutral gray luminance within < 1%
    const [wr, wg, wb] = applyLocalMaskAdjustmentsPixel(gray, gray, gray, { temperature: 100 });
    const warmSrgbY = 0.2126 * wr + 0.7152 * wg + 0.0722 * wb;
    expect(Math.abs(warmSrgbY - gray) / gray).toBeLessThan(0.01);
    expect(wr).toBeGreaterThan(wb);

    // Verify GLSL Pass 2 shader uses the exact same linear luminance-conserving WB formula
    const shader = buildSpatialDisplayPassFragmentShaderSource({ enableMasks: true });
    expect(shader).toContain("exp2(mt * 0.42 + mg * 0.08)");
    expect(shader).toContain("dot(wbG, vec3(0.2126, 0.7152, 0.0722))");
  });
});

describe("v0.84.0 Sprint 4 — Expanded MaskAdjustments (+7 Pro Sliders) & Backward Compatibility", () => {
  it("defaults all 7 new MaskAdjustments to 0 on legacy saved masks and exposes WebGL2 uniforms", () => {
    const legacyMask = clampMaskLayer({
      id: "legacy-1",
      type: "linear",
      adjustments: {
        exposure: 0,
        contrast: 0,
        highlights: 0,
        shadows: 0,
        temperature: 0,
        tint: 0,
        saturation: 0,
        clarity: 0,
        sharpness: 0,
      },
    });
    expect(legacyMask.adjustments.whites).toBe(0);
    expect(legacyMask.adjustments.blacks).toBe(0);
    expect(legacyMask.adjustments.texture).toBe(0);
    expect(legacyMask.adjustments.dehaze).toBe(0);
    expect(legacyMask.adjustments.vibrance).toBe(0);
    expect(legacyMask.adjustments.denoise).toBe(0);
    expect(legacyMask.adjustments.hueShift).toBe(0);
    expect(hasMaskAdjustments(legacyMask.adjustments)).toBe(false);

    // Out-of-range clamping for all 7 new fields
    const clamped = clampMaskLayer({
      type: "radial",
      adjustments: {
        whites: 250,
        blacks: -250,
        texture: 150,
        dehaze: -150,
        vibrance: 180,
        denoise: 200,
        hueShift: 360,
      },
    });
    expect(clamped.adjustments.whites).toBe(100);
    expect(clamped.adjustments.blacks).toBe(-100);
    expect(clamped.adjustments.texture).toBe(100);
    expect(clamped.adjustments.dehaze).toBe(-100);
    expect(clamped.adjustments.vibrance).toBe(100);
    expect(clamped.adjustments.denoise).toBe(100);
    expect(clamped.adjustments.hueShift).toBe(180);
    expect(hasMaskAdjustments(clamped.adjustments)).toBe(true);

    // Verify u_maskAdj2 & u_maskAdj3 are wired in Pass 2 uniform binder and shader
    expect(PASS2_ARRAY_UNIFORMS).toContain("u_maskAdj2");
    expect(PASS2_ARRAY_UNIFORMS).toContain("u_maskAdj3");
    const shader = buildSpatialDisplayPassFragmentShaderSource({ enableMasks: true });
    expect(shader).toContain("uniform vec4 u_maskAdj2[MAX_MASKS];");
    expect(shader).toContain("uniform vec4 u_maskAdj3[MAX_MASKS];");
  });

  it("applies all 7 new local sliders (whites, blacks, texture, dehaze, vibrance, denoise, hueShift) accurately", () => {
    // 1. Whites boosts bright tone cleanly
    const [wBright] = applyLocalMaskAdjustmentsPixel(0.78, 0.78, 0.78, { whites: 90 });
    const [wDark] = applyLocalMaskAdjustmentsPixel(0.10, 0.10, 0.10, { whites: 90 });
    expect(wBright).toBeGreaterThan(0.86);
    expect(Math.abs(wDark - 0.10)).toBeLessThan(0.01);

    // 2. Blacks deepens near-black tones cleanly
    const [bDark] = applyLocalMaskAdjustmentsPixel(0.20, 0.20, 0.20, { blacks: -90 });
    expect(bDark).toBeLessThan(0.14);

    // 3. Dehaze removes gray atmospheric veil & deepens contrast on hazy pixel
    const [dhR, , dhB] = applyLocalMaskAdjustmentsPixel(0.72, 0.76, 0.80, { dehaze: 85 });
    expect(dhR).toBeLessThan(0.62);
    expect(dhB - dhR).toBeGreaterThan(0.80 - 0.72);

    // 4. Skin-tone protected Vibrance boosts muted blue much more than skin hue (~24 deg)
    const [vbR, , vbB] = applyLocalMaskAdjustmentsPixel(0.42, 0.50, 0.62, { vibrance: 100 });
    const blueChromaGain = (vbB - vbR) - (0.62 - 0.42);
    const [vsR, , vsB] = applyLocalMaskAdjustmentsPixel(0.80, 0.59, 0.48, { vibrance: 100 });
    const skinChromaGain = (vsR - vsB) - (0.80 - 0.48);
    expect(blueChromaGain).toBeGreaterThan(0.08);
    expect(blueChromaGain).toBeGreaterThan(skinChromaGain * 1.5);

    // 5. Hue Shift +120 deg rotates red -> green while leaving neutral gray invariant
    const [hr, hg, hb] = applyLocalMaskAdjustmentsPixel(0.85, 0.15, 0.15, { hueShift: 120 });
    expect(hg).toBeGreaterThan(0.80);
    expect(hr).toBeLessThan(0.20);
    expect(hb).toBeLessThan(0.20);
    const [gr, gg, gb] = applyLocalMaskAdjustmentsPixel(0.5, 0.5, 0.5, { hueShift: 120 });
    expect(gr).toBeCloseTo(0.5, 5);
    expect(gg).toBeCloseTo(0.5, 5);
    expect(gb).toBeCloseTo(0.5, 5);

    // 6. Local Texture boosts medium-frequency stripe contrast in full RGBA pipeline
    const w = 48, h = 48;
    const striped = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const v = ((x >> 1) & 1) === 0 ? 145 : 115;
        const o = (y * w + x) << 2;
        striped[o] = striped[o + 1] = striped[o + 2] = v;
        striped[o + 3] = 255;
      }
    }
    const texMask = createDefaultMaskLayer("linear", 1, "m-tex");
    texMask.startY = 0.99;
    texMask.endY = 1.0;
    texMask.adjustments.texture = 90;
    const texDst = new Uint8ClampedArray(striped.length);
    applyFullPipelineToRgba(
      striped, w, h, texDst, w, h,
      normalizeEditSettings({ ...DEFAULT_EDIT_SETTINGS, masks: [texMask] })
    );
    expect(measureLumaStdDev(texDst, w, h, 6)).toBeGreaterThan(measureLumaStdDev(striped, w, h, 6) + 2);

    // 7. Local Denoise reduces high-frequency sensor noise variance inside the mask
    const noisy = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const v = ((x + y) & 1) === 0 ? 142 : 114;
        const o = (y * w + x) << 2;
        noisy[o] = noisy[o + 1] = noisy[o + 2] = v;
        noisy[o + 3] = 255;
      }
    }
    const nrMask = createDefaultMaskLayer("linear", 1, "m-nr");
    nrMask.startY = 0.99;
    nrMask.endY = 1.0;
    nrMask.adjustments.denoise = 100;
    const nrDst = new Uint8ClampedArray(noisy.length);
    applyFullPipelineToRgba(
      noisy, w, h, nrDst, w, h,
      normalizeEditSettings({ ...DEFAULT_EDIT_SETTINGS, masks: [nrMask] })
    );
    expect(measureLumaStdDev(nrDst, w, h, 6)).toBeLessThan(measureLumaStdDev(noisy, w, h, 6) * 0.65);
  });
});

describe("v0.84.0 Sprint 4 — Composable Boolean Add / Subtract / Intersect Sub-Masks", () => {
  it("excludes a foreground tree from a Linear Sky mask via Brush Subtract (analytic + 1024px atlas parity)", () => {
    const skyMask = createDefaultMaskLayer("linear", 1, "m-sky-comp");
    skyMask.startX = 0.5;
    skyMask.startY = 0.0;
    skyMask.endX = 0.5;
    skyMask.endY = 0.65;
    // Subtract a vertical tree trunk/canopy at x=0.5, y=0.10..0.45
    const treeSubtract = createDefaultSubMask("subtract", "brush", "sub-tree");
    treeSubtract.brushStrokes = [
      { x0: 0.5, y0: 0.1, x1: 0.5, y1: 0.45, radius: 0.08, feather: 15, flow: 100, erase: false },
    ];
    skyMask.subMasks = [treeSubtract];

    expect(maskUsesAtlas(skyMask)).toBe(true);

    // Analytic evaluation: sky left (0.15, 0.15) is selected; foreground tree (0.5, 0.25) is excluded!
    const clearSky = evaluateMaskAlphaPixel(skyMask, 0.15, 0.15, 0.3, 0.6, 0.9, 1.5);
    const onTree = evaluateMaskAlphaPixel(skyMask, 0.5, 0.25, 0.2, 0.4, 0.2, 1.5);
    const ground = evaluateMaskAlphaPixel(skyMask, 0.15, 0.85, 0.2, 0.3, 0.2, 1.5);
    expect(clearSky).toBeGreaterThan(0.85);
    expect(onTree).toBeLessThan(0.05);
    expect(ground).toBeLessThan(0.02);

    // Atlas rasterization matches analytic boolean Subtract cleanly
    const tile = new Uint8Array(256 * 256);
    rasterizeMaskTileR8(skyMask, 1.5, tile, 256, 256);
    const tileSky = tile[Math.round(0.15 * 255) * 256 + Math.round(0.15 * 255)] / 255;
    const tileTree = tile[Math.round(0.25 * 255) * 256 + Math.round(0.5 * 255)] / 255;
    expect(tileSky).toBeGreaterThan(0.85);
    expect(tileTree).toBeLessThan(0.05);
  });

  it("supports Add and Intersect composable sub-masks accurately and binds atlas slot in WebGL2", () => {
    // Linear top + Radial bottom Add
    const addMask = createDefaultMaskLayer("linear", 1, "m-add");
    addMask.startY = 0.0;
    addMask.endY = 0.3;
    const addRadial = createDefaultSubMask("add", "radial", "sub-add-rad");
    addRadial.centerX = 0.5;
    addRadial.centerY = 0.8;
    addRadial.radiusX = 0.15;
    addRadial.radiusY = 0.15;
    addRadial.feather = 20;
    addMask.subMasks = [addRadial];

    expect(evaluateMaskAlphaPixel(addMask, 0.5, 0.05, 0.5, 0.5, 0.5)).toBeGreaterThan(0.9);
    expect(evaluateMaskAlphaPixel(addMask, 0.5, 0.8, 0.5, 0.5, 0.5)).toBeGreaterThan(0.9);
    expect(evaluateMaskAlphaPixel(addMask, 0.5, 0.5, 0.5, 0.5, 0.5)).toBeLessThan(0.05);

    // Linear top ∩ Radial center Intersect
    const interMask = createDefaultMaskLayer("linear", 1, "m-inter");
    interMask.startY = 0.0;
    interMask.endY = 0.6;
    const interRad = createDefaultSubMask("intersect", "radial", "sub-int-rad");
    interRad.centerX = 0.5;
    interRad.centerY = 0.2;
    interRad.radiusX = 0.2;
    interRad.radiusY = 0.2;
    interRad.feather = 20;
    interMask.subMasks = [interRad];

    expect(evaluateMaskAlphaPixel(interMask, 0.5, 0.2, 0.5, 0.5, 0.5)).toBeGreaterThan(0.7);
    expect(evaluateMaskAlphaPixel(interMask, 0.1, 0.1, 0.5, 0.5, 0.5)).toBeLessThan(0.05);
    expect(evaluateMaskAlphaPixel(interMask, 0.5, 0.9, 0.5, 0.5, 0.5)).toBeLessThan(0.05);

    // Verify bindPass2Uniforms routes composable linear mask to atlas slot (typeCode == 4)
    const scratch = createUniformScratch();
    const uniform4fv = vi.fn();
    const mockGl = {
      TEXTURE0: 0x84c0,
      TEXTURE3: 0x84c3,
      TEXTURE_2D: 0x0de1,
      useProgram: vi.fn(),
      bindVertexArray: vi.fn(),
      activeTexture: vi.fn(),
      bindTexture: vi.fn(),
      uniform1i: vi.fn(),
      uniform1f: vi.fn(),
      uniform1fv: vi.fn(),
      uniform2f: vi.fn(),
      uniform3f: vi.fn(),
      uniform4f: vi.fn(),
      uniform4fv,
    } as unknown as WebGL2RenderingContext;
    const u2 = Object.fromEntries(
      ["u_pass1Tex", "u_maskCount", "u_maskMeta", "u_maskGeom", "u_maskAdj0", "u_maskAdj1", "u_maskAdj2", "u_maskAdj3", "u_maskSharpness", "u_maskIntersectA", "u_maskIntersectB", "u_maskAtlasTex"]
        .map((k) => [k, {} as WebGLUniformLocation])
    ) as unknown as Parameters<typeof bindPass2Uniforms>[0]["u2"];

    bindPass2Uniforms({
      gl: mockGl,
      program: {} as WebGLProgram,
      vao: null,
      pass1Tex: {} as WebGLTexture,
      u2,
      scratch,
      edits: normalizeEditSettings({ ...DEFAULT_EDIT_SETTINGS, masks: [addMask] }),
      showBefore: false,
      activeSplit: -1,
      applyCrop: true,
      outW: 400,
      outH: 300,
      targetW: 400,
      targetH: 300,
      showShadowClipping: false,
      showHighlightClipping: false,
      maskAtlasTexture: {} as WebGLTexture,
    });
    expect(scratch.maskMetaArray[0]).toBe(4); // Routed to GPU Atlas!
    expect(scratch.maskGeomArray[0]).toBe(0); // Atlas slot 0
  });

  it("applies mask.inverted to primary mask FIRST and composable Subtract Brush AFTER (Auto Sky -> Invert -> Subtract parity)", () => {
    // Primary Linear Sky mask covering top sky (y <= 0.15 -> 1.0, fades to 0.0 by y = 0.50),
    // then INVERTED to select foreground (y >= 0.50 -> 1.0, sky y <= 0.15 -> 0.0)
    const fgMask = createDefaultMaskLayer("linear", 1, "m-inv-sub");
    fgMask.startX = 0.5;
    fgMask.startY = 0.15;
    fgMask.endX = 0.5;
    fgMask.endY = 0.5;
    fgMask.inverted = true;

    // Subtract Brush over foreground subject at (0.5, 0.80)
    const subBrush = createDefaultSubMask("subtract", "brush", "sub-fg-erase");
    subBrush.brushStrokes = [
      { x0: 0.5, y0: 0.78, x1: 0.5, y1: 0.82, radius: 0.08, feather: 10, flow: 100, erase: false },
    ];
    fgMask.subMasks = [subBrush];

    // 1. Analytic evaluation (both maskMath.evaluateMaskAlpha & pipeline/masks.evaluateMaskAlphaPixel):
    //    - Inside subtracted brush stroke (0.5, 0.80): MUST be 0.0 (NOT inverted to 1.0!)
    //    - Unbrushed foreground (0.15, 0.80): MUST be 1.0 (inverted sky -> foreground!)
    //    - Sky region (0.5, 0.05): MUST be 0.0 (inverted sky!)
    expect(evaluateMaskAlpha(fgMask, 0.5, 0.8, [0.5, 0.5, 0.5])).toBeLessThan(0.01);
    expect(evaluateMaskAlpha(fgMask, 0.15, 0.8, [0.5, 0.5, 0.5])).toBeGreaterThan(0.99);
    expect(evaluateMaskAlpha(fgMask, 0.5, 0.05, [0.5, 0.5, 0.5])).toBeLessThan(0.01);

    expect(evaluateMaskAlphaPixel(fgMask, 0.5, 0.8, 0.5, 0.5, 0.5, 1.0)).toBeLessThan(0.01);
    expect(evaluateMaskAlphaPixel(fgMask, 0.15, 0.8, 0.5, 0.5, 0.5, 1.0)).toBeGreaterThan(0.99);
    expect(evaluateMaskAlphaPixel(fgMask, 0.5, 0.05, 0.5, 0.5, 0.5, 1.0)).toBeLessThan(0.01);

    // 2. GPU Atlas tile rasterization (rasterizeMaskTileR8): matches analytic order identically!
    const tile = new Uint8Array(256 * 256);
    rasterizeMaskTileR8(fgMask, 1.0, tile, 256, 256);
    const tileSubtracted = tile[Math.round(0.8 * 255) * 256 + Math.round(0.5 * 255)] / 255;
    const tileForeground = tile[Math.round(0.8 * 255) * 256 + Math.round(0.15 * 255)] / 255;
    const tileSky = tile[Math.round(0.05 * 255) * 256 + Math.round(0.5 * 255)] / 255;
    expect(tileSubtracted).toBeLessThan(0.01);
    expect(tileForeground).toBeGreaterThan(0.99);
    expect(tileSky).toBeLessThan(0.01);

    // 3. WebGL2 uniform binder clears `inverted` (meta.z = 0) for baked atlas slots so GLSL never double-inverts,
    //    while preserving `inverted` (meta.z = 1) for analytical non-atlas inverted masks!
    const plainInvLinear = createDefaultMaskLayer("linear", 2, "m-plain-inv");
    plainInvLinear.inverted = true;

    const scratch = createUniformScratch();
    const mockGl = {
      TEXTURE0: 0x84c0,
      TEXTURE3: 0x84c3,
      TEXTURE_2D: 0x0de1,
      useProgram: vi.fn(),
      bindVertexArray: vi.fn(),
      activeTexture: vi.fn(),
      bindTexture: vi.fn(),
      uniform1i: vi.fn(),
      uniform1f: vi.fn(),
      uniform1fv: vi.fn(),
      uniform2f: vi.fn(),
      uniform3f: vi.fn(),
      uniform4f: vi.fn(),
      uniform4fv: vi.fn(),
    } as unknown as WebGL2RenderingContext;
    const u2 = Object.fromEntries(
      ["u_pass1Tex", "u_maskCount", "u_maskMeta", "u_maskGeom", "u_maskAdj0", "u_maskAdj1", "u_maskAdj2", "u_maskAdj3", "u_maskSharpness", "u_maskIntersectA", "u_maskIntersectB", "u_maskAtlasTex"]
        .map((k) => [k, {} as WebGLUniformLocation])
    ) as unknown as Parameters<typeof bindPass2Uniforms>[0]["u2"];

    bindPass2Uniforms({
      gl: mockGl,
      program: {} as WebGLProgram,
      vao: null,
      pass1Tex: {} as WebGLTexture,
      u2,
      scratch,
      edits: normalizeEditSettings({ ...DEFAULT_EDIT_SETTINGS, masks: [fgMask, plainInvLinear] }),
      showBefore: false,
      activeSplit: -1,
      applyCrop: true,
      outW: 400,
      outH: 300,
      targetW: 400,
      targetH: 300,
      showShadowClipping: false,
      showHighlightClipping: false,
      maskAtlasTexture: {} as WebGLTexture,
    });
    // Slot 0 (baked atlas mask with inverted=true + Subtract Brush): typeCode=4, inverted meta.z MUST be 0!
    expect(scratch.maskMetaArray[0]).toBe(4);
    expect(scratch.maskMetaArray[2]).toBe(0);
    // Slot 1 (non-atlas inverted linear mask): typeCode=0, inverted meta.z MUST remain 1!
    expect(scratch.maskMetaArray[4]).toBe(0);
    expect(scratch.maskMetaArray[6]).toBe(1);
  });
});

describe("v0.84.0 Sprint 4 — 1024px Brush Backing, Dynamic Atlas Inset & Tiny-GPU Fallback", () => {
  it("bakes 1024x1024 crisp brush alphaMaps and replaces stale 0.5/256.0 inset with dynamic textureSize()", () => {
    expect(MAX_ALPHA_MAP_DIM).toBe(1024);
    expect(MASK_ATLAS_TILE_W).toBe(1024);
    expect(MASK_ATLAS_TILE_H).toBe(1024);
    expect(MASK_BRUSH_BAKE_DIM).toBe(1024);

    const brush = createDefaultMaskLayer("brush", 1, "m-1024");
    const baked = bakeMaskStrokesToAlphaMap(
      brush,
      [{ x0: 0.25, y0: 0.5, x1: 0.75, y1: 0.5, radius: 0.02, feather: 25, flow: 100, erase: false }],
      1.5
    );
    expect(baked.width).toBe(1024);
    expect(baked.height).toBe(1024);
    const decoded = decodeMaskAlphaMap(baked);
    expect(decoded).not.toBeNull();
    expect(sampleDecodedAlphaMapBilinear(decoded, 0.5, 0.5)).toBeGreaterThan(0.95);
    expect(sampleDecodedAlphaMapBilinear(decoded, 0.5, 0.44)).toBeLessThan(0.05);

    // GLSL shader uses dynamic textureSize(u_maskAtlasTex, 0) and has ZERO stale 0.5 / 256.0
    const shader = buildSpatialDisplayPassFragmentShaderSource({
      enableMasks: true,
      enableBrushMask: true,
    });
    expect(shader).toContain("textureSize(u_maskAtlasTex, 0)");
    expect(shader).not.toContain("0.5 / 256.0");
  });

  it("allocates 1024px atlas tiles when MAX_TEXTURE_SIZE >= 4096 and falls back to 512px on tiny GPUs", () => {
    const createMockGl = (maxTexSize: number) => {
      const texImage2D = vi.fn();
      const texSubImage2D = vi.fn();
      const gl = {
        TEXTURE_2D: 0x0de1,
        TEXTURE_WRAP_S: 0x2802,
        TEXTURE_WRAP_T: 0x2803,
        TEXTURE_MIN_FILTER: 0x2801,
        TEXTURE_MAG_FILTER: 0x2800,
        CLAMP_TO_EDGE: 0x812f,
        LINEAR: 0x2601,
        UNPACK_ALIGNMENT: 0x0cf5,
        MAX_TEXTURE_SIZE: 0x0d33,
        R8: 0x8229,
        RED: 0x1903,
        UNSIGNED_BYTE: 0x1401,
        getParameter: vi.fn((p: number) => (p === 0x0d33 ? maxTexSize : 0)),
        createTexture: vi.fn(() => ({} as WebGLTexture)),
        bindTexture: vi.fn(),
        texParameteri: vi.fn(),
        pixelStorei: vi.fn(),
        texImage2D,
        texSubImage2D,
        deleteTexture: vi.fn(),
        isContextLost: () => false,
      } as unknown as WebGL2RenderingContext;
      return { gl, texImage2D, texSubImage2D };
    };

    const brush = createDefaultMaskLayer("brush", 1, "m-gpu");
    brush.brushStrokes = [
      { x0: 0.4, y0: 0.5, x1: 0.6, y1: 0.5, radius: 0.04, feather: 40, flow: 100, erase: false },
    ];

    const hi = createMockGl(8192);
    const mgrHi = new WebglMaskAtlasManager();
    mgrHi.ensureAndSync(hi.gl, [brush], 1.5);
    expect(mgrHi.getTileSize()).toEqual({ width: 1024, height: 1024 });
    expect(hi.texImage2D).toHaveBeenCalledWith(
      hi.gl.TEXTURE_2D, 0, hi.gl.R8, 2048, 4096, 0, hi.gl.RED, hi.gl.UNSIGNED_BYTE, null
    );
    mgrHi.dispose(hi.gl);

    const lo = createMockGl(2048);
    const mgrLo = new WebglMaskAtlasManager();
    mgrLo.ensureAndSync(lo.gl, [brush], 1.5);
    expect(mgrLo.getTileSize()).toEqual({
      width: MASK_ATLAS_FALLBACK_TILE_W,
      height: MASK_ATLAS_FALLBACK_TILE_W,
    });
    expect(lo.texImage2D).toHaveBeenCalledWith(
      lo.gl.TEXTURE_2D, 0, lo.gl.R8, 1024, 2048, 0, lo.gl.RED, lo.gl.UNSIGNED_BYTE, null
    );
    mgrLo.dispose(lo.gl);
  });
});

describe("v0.84.0 Sprint 4 — High-Res 512px Multi-Pass Guided Auto-Sky & Auto-Subject Edge Precision", () => {
  it("separates a sharp 512x384 roofline & chimney silhouette cleanly without wide halos", () => {
    const w = 512;
    const h = 384;
    const scene = new Uint8ClampedArray(w * h * 4);
    const horizonY = 192; // exact midpoint y=0.50
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        // Protruding dark building tower/chimney rising into sky at x in [220..292], y >= 110
        const inBuilding = y >= horizonY || (x >= 220 && x <= 292 && y >= 110);
        const o = (y * w + x) << 2;
        if (!inBuilding) {
          // Clear sky gradient
          scene[o] = 52;
          scene[o + 1] = 142;
          scene[o + 2] = 232;
        } else {
          // Dark slate building & roofline
          scene[o] = 44;
          scene[o + 1] = 48;
          scene[o + 2] = 46;
        }
        scene[o + 3] = 255;
      }
    }

    const res = detectAutoSkyDetailed(scene, w, h, 0);
    expect(res.detected).toBe(true);
    expect(res.mask.alphaMap?.width).toBe(512);
    expect(res.mask.alphaMap?.height).toBe(384);

    // Razor-sharp edge precision just 3px above and 3px below the roofline (y=189 vs y=195 at x=100)
    const aboveRoof = res.alphaFloat[(horizonY - 3) * w + 100];
    const belowRoof = res.alphaFloat[(horizonY + 3) * w + 100];
    expect(aboveRoof).toBeGreaterThan(0.85);
    expect(belowRoof).toBeLessThan(0.15);

    // Building chimney protruding into sky MUST be cleanly excluded!
    const insideChimney = res.alphaFloat[145 * w + 256];
    const besideChimney = res.alphaFloat[145 * w + 205];
    expect(insideChimney).toBeLessThan(0.12);
    expect(besideChimney).toBeGreaterThan(0.85);
  });

  it("produces crisp 512x384 Guided Auto-Subject separation across a sharp silhouette edge", () => {
    const w = 512;
    const h = 384;
    const scene = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      const v = (y + 0.5) / h;
      const dy = (v - 0.52) / 0.26;
      for (let x = 0; x < w; x++) {
        const u = (x + 0.5) / w;
        const dx = (u - 0.5) / 0.18;
        const inSubject = dx * dx + dy * dy <= 1.0;
        const o = (y * w + x) << 2;
        if (inSubject) {
          // High-contrast warm subject
          scene[o] = 214;
          scene[o + 1] = 68;
          scene[o + 2] = 56;
        } else if (y < 140) {
          // Blue sky backdrop
          scene[o] = 66;
          scene[o + 1] = 148;
          scene[o + 2] = 228;
        } else {
          // Dark slate ground backdrop
          scene[o] = 42;
          scene[o + 1] = 54;
          scene[o + 2] = 64;
        }
        scene[o + 3] = 255;
      }
    }

    const res = detectAutoSubjectDetailed(scene, w, h, 0);
    expect(res.mask.alphaMap?.width).toBe(512);
    expect(res.mask.alphaMap?.height).toBe(384);

    // Crisp separation right across the subject's left silhouette boundary (u = 0.5 - 0.18 = 0.32 -> x ~= 164)
    const edgeX = Math.round(0.32 * w);
    const cy = Math.round(0.52 * h);
    const insideEdge = evaluateMaskAlphaPixel(res.mask, (edgeX + 5) / w, cy / h, 214 / 255, 68 / 255, 56 / 255);
    const outsideEdge = evaluateMaskAlphaPixel(res.mask, (edgeX - 5) / w, cy / h, 42 / 255, 54 / 255, 64 / 255);
    expect(insideEdge).toBeGreaterThan(0.85);
    expect(outsideEdge).toBeLessThan(0.12);
  });
});
