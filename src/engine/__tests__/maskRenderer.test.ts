import { describe, expect, it } from "vitest";
import {
  DEFAULT_EDIT_SETTINGS,
  EditClipboard,
  MAX_MASK_LAYERS,
  MaskLayer,
  applyClipboardToEdits,
  areEditsEqual,
  buildClipboardEdits,
  clampMaskLayer,
  createDefaultEditSettings,
  createDefaultMaskLayer,
  hasEdits,
  isCopyGroupModified,
  normalizeEditSettings,
} from "../../types/darkknight";
import {
  applyFullPipelineToRgba,
  applyMaskOverlayPixel,
  evaluateMaskAlphaPixel,
} from "../colorPipeline";
import { createBrowserBackend } from "../../services/backend";

function createSolidRgba(
  width: number,
  height: number,
  r: number,
  g: number,
  b: number
): Uint8ClampedArray {
  const buf = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const off = i * 4;
    buf[off] = r;
    buf[off + 1] = g;
    buf[off + 2] = b;
    buf[off + 3] = 255;
  }
  return buf;
}

function getPixelRgb(
  rgba: Uint8ClampedArray,
  width: number,
  x: number,
  y: number
): [number, number, number] {
  const off = (y * width + x) * 4;
  return [rgba[off], rgba[off + 1], rgba[off + 2]];
}

function lumaOf(r: number, g: number, b: number): number {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

describe("Sprint 5 Mask Schema, Clamping & Backward Compatibility", () => {
  it("normalizes legacy Sprint 1–4 EditSettings without masks to empty []", () => {
    const legacy = {
      exposure: 0.75,
      contrast: 15,
      cropW: 1,
      cropH: 1,
    } as unknown as Parameters<typeof normalizeEditSettings>[0];

    const normalized = normalizeEditSettings(legacy);
    expect(normalized.masks).toEqual([]);
    expect(normalized.exposure).toBe(0.75);
  });

  it("clamps out-of-range mask coordinates, luma bounds, adjustments, and caps at MAX_MASK_LAYERS", () => {
    const clamped = clampMaskLayer({
      type: "luminance",
      feather: 180,
      startX: -0.5,
      startY: 2.5,
      endX: 1.8,
      endY: -1.2,
      centerX: 1.5,
      centerY: -0.3,
      radiusX: 0.001,
      radiusY: 9.0,
      lumaMin: 0.8,
      lumaMax: 0.3, // below lumaMin -> must clamp to >= lumaMin
      adjustments: {
        exposure: 9.5,
        contrast: -250,
        highlights: 200,
        shadows: -150,
        temperature: 300,
        tint: -300,
        saturation: 120,
        clarity: -120,
        sharpness: -25,
      },
    });

    expect(clamped.feather).toBe(100);
    expect(clamped.startX).toBe(0);
    expect(clamped.startY).toBe(1);
    expect(clamped.endX).toBe(1);
    expect(clamped.endY).toBe(0);
    expect(clamped.centerX).toBe(1);
    expect(clamped.centerY).toBe(0);
    expect(clamped.radiusX).toBe(0.02);
    expect(clamped.radiusY).toBe(1.5);
    expect(clamped.lumaMin).toBe(0.8);
    expect(clamped.lumaMax).toBe(0.8);
    expect(clamped.adjustments.exposure).toBe(4);
    expect(clamped.adjustments.contrast).toBe(-100);
    expect(clamped.adjustments.highlights).toBe(100);
    expect(clamped.adjustments.sharpness).toBe(0);

    const tooMany: MaskLayer[] = Array.from({ length: 12 }, (_, idx) =>
      createDefaultMaskLayer("radial", idx + 1)
    );
    const normalized = normalizeEditSettings({
      ...createDefaultEditSettings(),
      masks: tooMany,
    });
    expect(normalized.masks.length).toBe(MAX_MASK_LAYERS);
  });

  it("integrates masks into hasEdits and areEditsEqual", () => {
    const base = createDefaultEditSettings();
    expect(hasEdits(base)).toBe(false);

    const mask = createDefaultMaskLayer("linear", 1);
    const withMask = normalizeEditSettings({ ...base, masks: [mask] });
    expect(hasEdits(withMask)).toBe(true);
    expect(areEditsEqual(base, withMask)).toBe(false);

    const withInverted = normalizeEditSettings({
      ...base,
      masks: [{ ...mask, inverted: true }],
    });
    expect(areEditsEqual(withMask, withInverted)).toBe(false);
    expect(areEditsEqual(withMask, normalizeEditSettings(withMask))).toBe(true);
  });
});

describe("Sprint 5 Mask Alpha Math (Linear, Radial, Luminance & Invert)", () => {
  it("evaluates Linear Gradient alpha accurately across start, mid, end, and invert", () => {
    const mask = createDefaultMaskLayer("linear", 1);
    // Default linear: start=(0.5, 0.15) -> end=(0.5, 0.65)
    expect(evaluateMaskAlphaPixel(mask, 0.5, 0.05, 0.5, 0.5, 0.5)).toBeCloseTo(1.0, 5);
    expect(evaluateMaskAlphaPixel(mask, 0.5, 0.15, 0.5, 0.5, 0.5)).toBeCloseTo(1.0, 5);
    expect(evaluateMaskAlphaPixel(mask, 0.5, 0.4, 0.5, 0.5, 0.5)).toBeCloseTo(0.5, 5);
    expect(evaluateMaskAlphaPixel(mask, 0.5, 0.65, 0.5, 0.5, 0.5)).toBeCloseTo(0.0, 5);
    expect(evaluateMaskAlphaPixel(mask, 0.5, 0.9, 0.5, 0.5, 0.5)).toBeCloseTo(0.0, 5);

    const inverted: MaskLayer = { ...mask, inverted: true };
    expect(evaluateMaskAlphaPixel(inverted, 0.5, 0.05, 0.5, 0.5, 0.5)).toBeCloseTo(0.0, 5);
    expect(evaluateMaskAlphaPixel(inverted, 0.5, 0.9, 0.5, 0.5, 0.5)).toBeCloseTo(1.0, 5);

    const disabled: MaskLayer = { ...mask, enabled: false };
    expect(evaluateMaskAlphaPixel(disabled, 0.5, 0.05, 0.5, 0.5, 0.5)).toBe(0.0);
  });

  it("evaluates Radial Gradient alpha with feather and invert", () => {
    const mask: MaskLayer = {
      ...createDefaultMaskLayer("radial", 1),
      centerX: 0.5,
      centerY: 0.5,
      radiusX: 0.25,
      radiusY: 0.25,
      feather: 50,
    };

    expect(evaluateMaskAlphaPixel(mask, 0.5, 0.5, 0.5, 0.5, 0.5)).toBeCloseTo(1.0, 5);
    expect(evaluateMaskAlphaPixel(mask, 0.5, 0.6, 0.5, 0.5, 0.5)).toBeCloseTo(1.0, 5);
    const midEdge = evaluateMaskAlphaPixel(mask, 0.5, 0.6875, 0.5, 0.5, 0.5);
    expect(midEdge).toBeGreaterThan(0.2);
    expect(midEdge).toBeLessThan(0.8);
    expect(evaluateMaskAlphaPixel(mask, 0.0, 0.0, 0.5, 0.5, 0.5)).toBeCloseTo(0.0, 5);

    const inverted: MaskLayer = { ...mask, inverted: true };
    expect(evaluateMaskAlphaPixel(inverted, 0.5, 0.5, 0.5, 0.5, 0.5)).toBeCloseTo(0.0, 5);
    expect(evaluateMaskAlphaPixel(inverted, 0.0, 0.0, 0.5, 0.5, 0.5)).toBeCloseTo(1.0, 5);
  });

  it("evaluates Luminance Range alpha selectively for bright vs dark tones", () => {
    const mask: MaskLayer = {
      ...createDefaultMaskLayer("luminance", 1),
      lumaMin: 0.6,
      lumaMax: 1.0,
      feather: 30,
    };

    const brightAlpha = evaluateMaskAlphaPixel(mask, 0.5, 0.5, 0.9, 0.9, 0.9);
    const darkAlpha = evaluateMaskAlphaPixel(mask, 0.5, 0.5, 0.15, 0.15, 0.15);
    expect(brightAlpha).toBeGreaterThan(0.95);
    expect(darkAlpha).toBeLessThan(0.05);
  });
});

describe("Sprint 5 Multi-Mask RGBA Pipeline & Ruby-Red Overlay Non-Exportability", () => {
  it("renders Linear Gradient darkening top quarter while leaving bottom quarter unchanged", () => {
    const w = 40;
    const h = 40;
    const src = createSolidRgba(w, h, 160, 160, 160);
    const dst = new Uint8ClampedArray(src.length);

    const linearMask = createDefaultMaskLayer("linear", 1);
    linearMask.startY = 0.15;
    linearMask.endY = 0.65;
    linearMask.adjustments.exposure = -2.5;

    const edits = normalizeEditSettings({
      ...DEFAULT_EDIT_SETTINGS,
      masks: [linearMask],
    });

    applyFullPipelineToRgba(src, w, h, dst, w, h, edits);

    const [topR, topG, topB] = getPixelRgb(dst, w, 20, 4);
    const [botR, botG, botB] = getPixelRgb(dst, w, 20, 36);

    expect(lumaOf(160, 160, 160) - lumaOf(topR, topG, topB)).toBeGreaterThan(30);
    expect(Math.abs(lumaOf(botR, botG, botB) - lumaOf(160, 160, 160))).toBeLessThan(2);
  });

  it("renders Radial Gradient and flips behavior cleanly when inverted", () => {
    const w = 40;
    const h = 40;
    const src = createSolidRgba(w, h, 110, 110, 110);
    const dstNormal = new Uint8ClampedArray(src.length);
    const dstInverted = new Uint8ClampedArray(src.length);

    const radial = createDefaultMaskLayer("radial", 1);
    radial.centerX = 0.5;
    radial.centerY = 0.5;
    radial.radiusX = 0.25;
    radial.radiusY = 0.25;
    radial.adjustments.exposure = 2.0;

    applyFullPipelineToRgba(
      src,
      w,
      h,
      dstNormal,
      w,
      h,
      normalizeEditSettings({ ...DEFAULT_EDIT_SETTINGS, masks: [radial] })
    );

    applyFullPipelineToRgba(
      src,
      w,
      h,
      dstInverted,
      w,
      h,
      normalizeEditSettings({
        ...DEFAULT_EDIT_SETTINGS,
        masks: [{ ...radial, inverted: true }],
      })
    );

    const normCenter = lumaOf(...getPixelRgb(dstNormal, w, 20, 20));
    const normCorner = lumaOf(...getPixelRgb(dstNormal, w, 1, 1));
    expect(normCenter - normCorner).toBeGreaterThan(40);

    const invCenter = lumaOf(...getPixelRgb(dstInverted, w, 20, 20));
    const invCorner = lumaOf(...getPixelRgb(dstInverted, w, 1, 1));
    expect(invCorner - invCenter).toBeGreaterThan(40);
    expect(Math.abs(invCenter - 110)).toBeLessThan(2);
  });

  it("renders Luminance Range mask selectively darkening bright half while leaving dark half unchanged", () => {
    const w = 40;
    const h = 40;
    const src = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const off = (y * w + x) * 4;
        const val = y < h / 2 ? 220 : 35;
        src[off] = val;
        src[off + 1] = val;
        src[off + 2] = val;
        src[off + 3] = 255;
      }
    }
    const dst = new Uint8ClampedArray(src.length);

    const lumaMask = createDefaultMaskLayer("luminance", 1);
    lumaMask.lumaMin = 0.6;
    lumaMask.lumaMax = 1.0;
    lumaMask.feather = 30;
    lumaMask.adjustments.exposure = -2.5;

    applyFullPipelineToRgba(
      src,
      w,
      h,
      dst,
      w,
      h,
      normalizeEditSettings({ ...DEFAULT_EDIT_SETTINGS, masks: [lumaMask] })
    );

    const brightLuma = lumaOf(...getPixelRgb(dst, w, 20, 5));
    const darkLuma = lumaOf(...getPixelRgb(dst, w, 20, 35));

    expect(220 - brightLuma).toBeGreaterThan(60);
    expect(Math.abs(darkLuma - 35)).toBeLessThan(2);
  });

  it("stacks multiple independent masks (Linear + Radial) sequentially", () => {
    const w = 40;
    const h = 40;
    const src = createSolidRgba(w, h, 128, 128, 128);
    const dst = new Uint8ClampedArray(src.length);

    const topDarken = createDefaultMaskLayer("linear", 1);
    topDarken.startY = 0.1;
    topDarken.endY = 0.4;
    topDarken.adjustments.exposure = -2.0;

    const centerWarm = createDefaultMaskLayer("radial", 2);
    centerWarm.centerX = 0.5;
    centerWarm.centerY = 0.7;
    centerWarm.radiusX = 0.2;
    centerWarm.radiusY = 0.2;
    centerWarm.adjustments.temperature = 100;

    applyFullPipelineToRgba(
      src,
      w,
      h,
      dst,
      w,
      h,
      normalizeEditSettings({
        ...DEFAULT_EDIT_SETTINGS,
        masks: [topDarken, centerWarm],
      })
    );

    // Top should be darkened by mask 1
    const topLuma = lumaOf(...getPixelRgb(dst, w, 20, 2));
    expect(topLuma).toBeLessThan(90);

    // Lower-center should be warmed (R > B) by mask 2 without darkening (v2 linear WB gives ΔR-B ~= 34)
    const [cR, , cB] = getPixelRgb(dst, w, 20, 28);
    expect(cR - cB).toBeGreaterThan(30);

    // Bottom corner should remain neutral gray
    const [bR, bG, bB] = getPixelRgb(dst, w, 1, 38);
    expect(Math.abs(bR - 128)).toBeLessThan(2);
    expect(Math.abs(bG - 128)).toBeLessThan(2);
    expect(Math.abs(bB - 128)).toBeLessThan(2);
  });

  it("applies display-only Ruby-Red Overlay on preview canvas while NEVER baking it into unclipped histogram/export output", () => {
    const w = 40;
    const h = 40;
    const src = createSolidRgba(w, h, 140, 140, 140);
    const displayDst = new Uint8ClampedArray(src.length);
    const unclippedHistDst = new Uint8ClampedArray(src.length);
    const exportDst = new Uint8ClampedArray(src.length);

    const linear = createDefaultMaskLayer("linear", 1);
    linear.startY = 0.15;
    linear.endY = 0.55;
    linear.adjustments.exposure = -1.0;

    const edits = normalizeEditSettings({
      ...DEFAULT_EDIT_SETTINGS,
      masks: [linear],
    });

    // Display pass WITH Ruby-Red Overlay enabled
    applyFullPipelineToRgba(src, w, h, displayDst, w, h, edits, {
      showMaskOverlay: true,
      activeMaskId: linear.id,
      unclippedDst: unclippedHistDst,
    });

    // Export pass WITHOUT Ruby-Red Overlay
    applyFullPipelineToRgba(src, w, h, exportDst, w, h, edits, {
      showMaskOverlay: false,
      activeMaskId: null,
    });

    // Inside masked top region on display canvas: vivid ruby-red tint (R - G > 25)
    const [dispTopR, dispTopG] = getPixelRgb(displayDst, w, 20, 4);
    expect(dispTopR - dispTopG).toBeGreaterThan(25);

    // Outside masked bottom region on display canvas: neutral (R == G)
    const [dispBotR, dispBotG] = getPixelRgb(displayDst, w, 20, 36);
    expect(Math.abs(dispBotR - dispBotG)).toBeLessThan(2);

    // Export & unclipped histogram buffer MUST be identical and completely free of Ruby-Red tint!
    const [expTopR, expTopG, expTopB] = getPixelRgb(exportDst, w, 20, 4);
    expect(Math.abs(expTopR - expTopG)).toBeLessThan(2);
    expect(Math.abs(expTopG - expTopB)).toBeLessThan(2);
    expect(unclippedHistDst).toEqual(exportDst);

    // Pure helper sanity check
    const [ovR, ovG, ovB] = applyMaskOverlayPixel(0.5, 0.5, 0.5, 1.0);
    expect(ovR).toBeCloseTo(0.5 + (0.9 - 0.5) * 0.55, 4);
    expect(ovG).toBeCloseTo(0.5 + (0.18 - 0.5) * 0.55, 4);
    expect(ovB).toBeCloseTo(0.5 + (0.18 - 0.5) * 0.55, 4);
  });
});

describe("ARCH-010 Full-Schema EditClipboard Group Copy/Paste", () => {
  it("detects modified Sprint 3–5 groups and deep-clones HSL & Mask IDs on paste", () => {
    const maskA = createDefaultMaskLayer("radial", 1);
    maskA.adjustments.exposure = 1.5;

    const photoAEdits = normalizeEditSettings({
      ...createDefaultEditSettings(),
      exposure: 0.85,
      contrast: 22,
      curveHighlights: -30,
      hsl: {
        ...createDefaultEditSettings().hsl,
        blue: { h: -15, s: 25, l: -10 },
      },
      clarity: 18,
      splitHighlightHue: 45,
      splitHighlightSat: 35,
      sharpness: 40,
      cropX: 0.1,
      cropW: 0.8,
      masks: [maskA],
    });

    expect(isCopyGroupModified(photoAEdits, "toneCurve")).toBe(true);
    expect(isCopyGroupModified(photoAEdits, "hsl")).toBe(true);
    expect(isCopyGroupModified(photoAEdits, "effects")).toBe(true);
    expect(isCopyGroupModified(photoAEdits, "colorGrading")).toBe(true);
    expect(isCopyGroupModified(photoAEdits, "detail")).toBe(true);
    expect(isCopyGroupModified(photoAEdits, "cropTransform")).toBe(true);
    expect(isCopyGroupModified(photoAEdits, "masks")).toBe(true);

    const partial = buildClipboardEdits(
      photoAEdits,
      ["exposure"],
      ["hsl", "toneCurve", "masks"]
    );
    const clipboard: EditClipboard = {
      sourcePhotoId: "photo-a",
      sourcePhotoName: "photo-a.dng",
      selectedKeys: ["exposure"],
      selectedGroups: ["hsl", "toneCurve", "masks"],
      edits: partial,
    };

    const photoBBase = normalizeEditSettings({
      ...createDefaultEditSettings(),
      contrast: -12,
      clarity: 50,
    });

    const pastedB = applyClipboardToEdits(photoBBase, clipboard);

    // Copied fields transferred
    expect(pastedB.exposure).toBe(0.85);
    expect(pastedB.curveHighlights).toBe(-30);
    expect(pastedB.hsl.blue).toEqual({ h: -15, s: 25, l: -10 });
    expect(pastedB.masks.length).toBe(1);
    expect(pastedB.masks[0].adjustments.exposure).toBe(1.5);

    // Unselected fields on Photo B preserved untouched
    expect(pastedB.contrast).toBe(-12);
    expect(pastedB.clarity).toBe(50);

    // Critical AC-5.8 requirement: pasted mask IDs MUST be deep-cloned with fresh UUIDs!
    expect(pastedB.masks[0].id).not.toBe(maskA.id);
    // Mutating pasted mask or HSL must not mutate source clipboard
    pastedB.masks[0].adjustments.exposure = -3.0;
    pastedB.hsl.blue.s = -99;
    expect(clipboard.edits.masks?.[0].adjustments.exposure).toBe(1.5);
    expect(clipboard.edits.hsl?.blue.s).toBe(25);
  });

  it("persists masks cleanly across browser backend reload and clears masks on resetPhotoEdits", async () => {
    const store = new Map<string, string>();
    const memoryStorage: Storage = {
      get length() {
        return store.size;
      },
      clear: () => store.clear(),
      getItem: (k: string) => store.get(k) ?? null,
      key: (i: number) => Array.from(store.keys())[i] ?? null,
      removeItem: (k: string) => store.delete(k),
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
    };

    const backend1 = createBrowserBackend({ storage: memoryStorage });
    const photos1 = await backend1.listPhotos();
    expect(photos1.length).toBeGreaterThan(0);
    const target = photos1[0];

    const m1 = createDefaultMaskLayer("linear", 1);
    m1.adjustments.exposure = -1.75;
    const m2 = createDefaultMaskLayer("radial", 1);
    m2.inverted = true;
    m2.adjustments.temperature = 35;

    await backend1.updatePhotoEdits(
      target.id,
      normalizeEditSettings({ ...target.edits, masks: [m1, m2] })
    );

    // Simulate full reload with fresh backend instance backed by the same storage
    const backend2 = createBrowserBackend({ storage: memoryStorage });
    const reloaded = (await backend2.listPhotos()).find((p) => p.id === target.id);
    expect(reloaded).toBeDefined();
    expect(reloaded!.edits.masks.length).toBe(2);
    expect(reloaded!.edits.masks[0].type).toBe("linear");
    expect(reloaded!.edits.masks[0].adjustments.exposure).toBe(-1.75);
    expect(reloaded!.edits.masks[1].type).toBe("radial");
    expect(reloaded!.edits.masks[1].inverted).toBe(true);
    expect(reloaded!.edits.masks[1].adjustments.temperature).toBe(35);

    // Reset clears masks back to []
    const resetRecord = await backend2.resetPhotoEdits(target.id);
    expect(resetRecord.edits.masks).toEqual([]);
  });
});
