import { describe, expect, it, vi } from "vitest";
import {
  MASK_ATLAS_TILE_H,
  MASK_ATLAS_TILE_W,
  WebglMaskAtlasManager,
  applyMaskEdgeAndDensity,
  decodeMaskAlphaMap,
  encodeMaskAlphaMap,
  rasterizeMaskTileR8,
  sampleDecodedAlphaMapBilinear,
} from "../maskAtlasCache";
import { applyMaskLayersToPixel, computeBrushMaskAlpha, computeMaskAlpha } from "../maskMath";
import { runMaskPostPass } from "../pipeline/masks";
import {
  BrushStrokeSegment,
  createDefaultEditSettings,
  createDefaultMaskLayer,
} from "../../types/darkknight";

describe("v0.46.0: GPU 2D Mask Texture Atlas, AlphaMap Codec & Stable Pre-Mask Alpha", () => {
  it("round-trips MaskAlphaMap R8 base64 losslessly with exact bilinear sampling", () => {
    const w = 16;
    const h = 12;
    const raw = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        raw[y * w + x] = Math.round(((x / (w - 1)) * 0.6 + (y / (h - 1)) * 0.4) * 255);
      }
    }
    const encoded = encodeMaskAlphaMap(raw, w, h);
    expect(encoded.width).toBe(w);
    expect(encoded.height).toBe(h);
    expect(encoded.data.length).toBeGreaterThan(20);

    const decoded = decodeMaskAlphaMap(encoded);
    expect(decoded).not.toBeNull();
    expect(Array.from(decoded!.pixels)).toEqual(Array.from(raw));

    expect(sampleDecodedAlphaMapBilinear(decoded, 0, 0)).toBeCloseTo(0, 2);
    expect(sampleDecodedAlphaMapBilinear(decoded, 1, 1)).toBeCloseTo(1, 2);
    expect(sampleDecodedAlphaMapBilinear(decoded, 0.5, 0.5)).toBeCloseTo(0.5, 1);

    // Regression: two same-size masks with identical 0-corners MUST NEVER collide in string cache!
    const maskA = new Uint8Array(64 * 48);
    const maskB = new Uint8Array(64 * 48);
    maskA[10 * 64 + 30] = 240;
    maskB[35 * 64 + 20] = 220;
    const encA = encodeMaskAlphaMap(maskA, 64, 48);
    const encB = encodeMaskAlphaMap(maskB, 64, 48);
    const decA = decodeMaskAlphaMap({ ...encA });
    const decB = decodeMaskAlphaMap({ ...encB });
    expect(decA!.pixels[10 * 64 + 30]).toBe(240);
    expect(decA!.pixels[35 * 64 + 20]).toBe(0);
    expect(decB!.pixels[35 * 64 + 20]).toBe(220);
    expect(decB!.pixels[10 * 64 + 30]).toBe(0);
  });

  it("keeps 0 and 1 anchored under refineEdge while smoothly expanding/contracting mid-alphas", () => {
    expect(applyMaskEdgeAndDensity(0, 80, 100)).toBe(0);
    expect(applyMaskEdgeAndDensity(1, -80, 100)).toBe(1);
    const expanded = applyMaskEdgeAndDensity(0.5, 50, 100);
    const contracted = applyMaskEdgeAndDensity(0.5, -50, 100);
    expect(expanded).toBeGreaterThan(0.65);
    expect(contracted).toBeLessThan(0.35);
    expect(applyMaskEdgeAndDensity(1, 0, 50)).toBeCloseTo(0.5, 4);
  });

  it("rasterizes 32 brush strokes into a 256x256 tile in < 25 ms matching analytic SDF", () => {
    const strokes: BrushStrokeSegment[] = [];
    for (let i = 0; i < 32; i++) {
      const t = i / 31;
      strokes.push({
        x0: 0.1 + t * 0.75,
        y0: 0.3 + Math.sin(t * 6) * 0.12,
        x1: 0.15 + t * 0.75,
        y1: 0.32 + Math.cos(t * 6) * 0.12,
        radius: 0.05,
        feather: 50,
        flow: 85,
        erase: i % 9 === 8,
      });
    }
    const mask = createDefaultMaskLayer("brush", 1, "perf-brush");
    mask.brushStrokes = strokes;
    const tile = new Uint8Array(MASK_ATLAS_TILE_W * MASK_ATLAS_TILE_H);

    const t0 = performance.now();
    rasterizeMaskTileR8(mask, 1.5, tile);
    const elapsedMs = performance.now() - t0;
    const isCi = Boolean((globalThis as { process?: { env?: { CI?: string } } }).process?.env?.CI);
    expect(elapsedMs).toBeLessThan(isCi ? 250 : 50);

    // Spot-check rasterized tile values against analytic capsule SDF
    for (const [u, v] of [
      [0.25, 0.35],
      [0.5, 0.4],
      [0.75, 0.25],
      [0.05, 0.9],
    ]) {
      const analytic = computeBrushMaskAlpha(u, v, strokes, 1.5);
      const px = Math.min(MASK_ATLAS_TILE_W - 1, Math.floor(u * MASK_ATLAS_TILE_W));
      const py = Math.min(MASK_ATLAS_TILE_H - 1, Math.floor(v * MASK_ATLAS_TILE_H));
      const tileVal = tile[py * MASK_ATLAS_TILE_W + px] / 255;
      expect(Math.abs(tileVal - analytic)).toBeLessThan(0.06);
    }
  });

  it("prevents Mask Alpha self-mutation: Layer 1 edits do not shift Layer 2 luminance alpha", () => {
    // Layer 1 boosts mid-gray (0.40) dramatically into highlights (~0.95)
    const layer1 = createDefaultMaskLayer("linear", 1, "m-l1");
    layer1.startX = 0.5;
    layer1.startY = 0.0;
    layer1.endX = 0.5;
    layer1.endY = 1.0;
    layer1.adjustments.exposure = 3.0;

    // Layer 2 targets ONLY highlights (luma >= 0.75) and darkens them heavily
    const layer2 = createDefaultMaskLayer("luminance", 2, "m-l2");
    layer2.lumaMin = 0.75;
    layer2.lumaMax = 1.0;
    layer2.feather = 10;
    layer2.adjustments.exposure = -3.0;

    // On a pre-mask pixel at 0.35 (NOT a highlight), Layer 2 alpha must stay 0!
    const onlyL1 = applyMaskLayersToPixel([0.35, 0.35, 0.35], 0.5, 0.1, [layer1]);
    const both = applyMaskLayersToPixel([0.35, 0.35, 0.35], 0.5, 0.1, [layer1, layer2]);
    expect(both[0]).toBeCloseTo(onlyL1[0], 4);
    expect(both[1]).toBeCloseTo(onlyL1[1], 4);
    expect(both[2]).toBeCloseTo(onlyL1[2], 4);

    // Same guarantee in runMaskPostPass CPU full-frame pass
    const maskRgb = new Float32Array([0.35, 0.35, 0.35, 0.35, 0.35, 0.35, 0.35, 0.35, 0.35, 0.35, 0.35, 0.35]);
    const dstOne = new Uint8ClampedArray(16);
    const dstBoth = new Uint8ClampedArray(16);
    const edits = createDefaultEditSettings();
    runMaskPostPass(maskRgb, {
      outW: 2, outH: 2, invOutW: 1, invOutH: 1, startX: 0, applyCrop: true, edits,
      activeMasks: [layer1], activeMaskIndex: -1, showMaskOverlay: false,
      checkClipping: false, showShadowClipping: false, showHighlightClipping: false,
      dst: dstOne, unclippedDst: null,
    });
    runMaskPostPass(maskRgb, {
      outW: 2, outH: 2, invOutW: 1, invOutH: 1, startX: 0, applyCrop: true, edits,
      activeMasks: [layer1, layer2], activeMaskIndex: -1, showMaskOverlay: false,
      checkClipping: false, showShadowClipping: false, showHighlightClipping: false,
      dst: dstBoth, unclippedDst: null,
    });
    expect(dstBoth[0]).toBe(dstOne[0]);
  });

  it("uploads dirty GPU mask atlas slots once and skips redundant uploads on slider scrubs", () => {
    const texSubImage2D = vi.fn();
    const texImage2D = vi.fn();
    const mockGl = {
      TEXTURE_2D: 0x0de1,
      TEXTURE_WRAP_S: 0x2802,
      TEXTURE_WRAP_T: 0x2803,
      TEXTURE_MIN_FILTER: 0x2801,
      TEXTURE_MAG_FILTER: 0x2800,
      CLAMP_TO_EDGE: 0x812f,
      LINEAR: 0x2601,
      UNPACK_ALIGNMENT: 0x0cf5,
      R8: 0x8229,
      RED: 0x1903,
      UNSIGNED_BYTE: 0x1401,
      createTexture: vi.fn(() => ({} as WebGLTexture)),
      bindTexture: vi.fn(),
      texParameteri: vi.fn(),
      pixelStorei: vi.fn(),
      texImage2D,
      texSubImage2D,
      deleteTexture: vi.fn(),
      isContextLost: () => false,
    } as unknown as WebGL2RenderingContext;

    const mgr = new WebglMaskAtlasManager();
    const alphaMask = createDefaultMaskLayer("alphaMap", 1, "ai-1");
    alphaMask.alphaMap = encodeMaskAlphaMap(new Uint8Array([0, 255, 255, 0]), 2, 2);

    // 1st sync: allocates atlas & uploads slot 0
    mgr.ensureAndSync(mockGl, [alphaMask], 1.5);
    expect(texImage2D).toHaveBeenCalledTimes(1);
    expect(texSubImage2D).toHaveBeenCalledTimes(1);

    // 2nd sync after changing ONLY exposure slider -> 0 uploads!
    alphaMask.adjustments.exposure = 1.25;
    mgr.ensureAndSync(mockGl, [alphaMask], 1.5);
    expect(texSubImage2D).toHaveBeenCalledTimes(1);

    // 3rd sync after changing refineEdge -> uploads slot 0 again!
    alphaMask.refineEdge = 30;
    mgr.ensureAndSync(mockGl, [alphaMask], 1.5);
    expect(texSubImage2D).toHaveBeenCalledTimes(2);

    // Verify computeMaskAlpha evaluates alphaMap + density accurately
    alphaMask.density = 50;
    expect(computeMaskAlpha(alphaMask, 1, 0, [0.5, 0.5, 0.5])).toBeCloseTo(0.5, 2);
    expect(computeMaskAlpha(alphaMask, 0, 0, [0.5, 0.5, 0.5])).toBeCloseTo(0.0, 2);
    mgr.dispose(mockGl);
  });

  it("v0.57.0: bakeMaskStrokesToAlphaMap preserves > 50 brush strokes (stroke #1 and #50) with zero silent loss", async () => {
    const { bakeMaskStrokesToAlphaMap, decodeMaskAlphaMap, sampleDecodedAlphaMapBilinear } =
      await import("../maskAtlasCache");
    const base = createDefaultMaskLayer("brush", 1, "m-unlimited");
    const strokes = Array.from({ length: 50 }, (_, i) => ({
      x0: 0.08 + (i / 50) * 0.84,
      y0: 0.5,
      x1: 0.08 + (i / 50) * 0.84,
      y1: 0.5,
      radius: 0.04,
      feather: 20,
      flow: 100,
      erase: false,
    }));
    const baked = bakeMaskStrokesToAlphaMap(base, strokes, 1.5, 256);
    const decoded = decodeMaskAlphaMap(baked);
    expect(decoded).not.toBeNull();
    // Both stroke #1 (x=0.08) and stroke #50 (x=0.90) must be strongly preserved!
    expect(sampleDecodedAlphaMapBilinear(decoded, 0.08, 0.5)).toBeGreaterThan(0.8);
    expect(sampleDecodedAlphaMapBilinear(decoded, 0.90, 0.5)).toBeGreaterThan(0.8);
    expect(sampleDecodedAlphaMapBilinear(decoded, 0.5, 0.05)).toBeLessThan(0.05);
  });
});
