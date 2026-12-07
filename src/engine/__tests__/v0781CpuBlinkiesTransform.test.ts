import { describe, expect, it } from "vitest";
import { DEFAULT_EDIT_SETTINGS, EditSettings } from "../../types/darkknight";
import { getOutputDimensions } from "../colorPipeline";
import { renderCpu2dFrame, ResizeSurfaceState } from "../webglCpuFallback";

const BLINK_RGB = [13, 13, 18] as const;

function makeImageData(
  width: number,
  height: number,
  data = new Uint8ClampedArray(width * height * 4)
): ImageData {
  return {
    width,
    height,
    data,
    colorSpace: "srgb",
  } as ImageData;
}

function makeMock2dContext(): {
  ctx: CanvasRenderingContext2D;
  getLastFrame: () => ImageData | null;
} {
  let lastFrame: ImageData | null = null;
  const ctx = {
    imageSmoothingEnabled: true,
    createImageData: (w: number, h: number) => makeImageData(w, h),
    putImageData: (img: ImageData) => {
      lastFrame = img;
    },
    drawImage: () => {},
  } as unknown as CanvasRenderingContext2D;
  return { ctx, getLastFrame: () => lastFrame };
}

/**
 * 16x12 non-square 4-quadrant test fixture:
 *   TL = pure white [255, 255, 255]
 *   TR = red        [210,  36,  36]
 *   BL = green      [ 36, 190,  36]
 *   BR = blue       [ 36,  36, 210]
 */
function createFourQuadrantSource(width = 16, height = 12): ImageData {
  const halfW = width >> 1;
  const halfH = height >> 1;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      const isLeft = x < halfW;
      const isTop = y < halfH;
      if (isTop && isLeft) {
        data[o] = 255;
        data[o + 1] = 255;
        data[o + 2] = 255;
      } else if (isTop && !isLeft) {
        data[o] = 210;
        data[o + 1] = 36;
        data[o + 2] = 36;
      } else if (!isTop && isLeft) {
        data[o] = 36;
        data[o + 1] = 190;
        data[o + 2] = 36;
      } else {
        data[o] = 36;
        data[o + 1] = 36;
        data[o + 2] = 210;
      }
      data[o + 3] = 255;
    }
  }
  return makeImageData(width, height, data);
}

function getRgbAt(img: ImageData, x: number, y: number): [number, number, number] {
  const o = (y * img.width + x) * 4;
  return [img.data[o], img.data[o + 1], img.data[o + 2]];
}

function isBlinkRgb(rgb: readonly [number, number, number]): boolean {
  return rgb[0] === BLINK_RGB[0] && rgb[1] === BLINK_RGB[1] && rgb[2] === BLINK_RGB[2];
}

function renderWithEdits(
  source: ImageData,
  editPatch: Partial<EditSettings>,
  highlightBlinkOverlay = true,
  applyCrop = true
): ImageData {
  const edits: EditSettings = {
    ...DEFAULT_EDIT_SETTINGS,
    highlights: -80,
    ...editPatch,
  };
  const { width: outW, height: outH } = getOutputDimensions(
    source.width,
    source.height,
    edits,
    applyCrop
  );
  const { ctx, getLastFrame } = makeMock2dContext();
  const resizeSurface: ResizeSurfaceState = { canvas: null, ctx: null };

  renderCpu2dFrame({
    sourceImageData: source,
    imageWidth: source.width,
    imageHeight: source.height,
    outW,
    outH,
    backingW: outW,
    backingH: outH,
    edits,
    showBefore: false,
    activeSplit: -1,
    splitOrientation: "vertical",
    applyCrop,
    showShadowClipping: false,
    showHighlightClipping: false,
    highlightBlinkOverlay,
    clippingThresholdMode: "off",
    showMaskOverlay: false,
    activeMaskId: null,
    enableSoftProof: false,
    active2d: ctx,
    targetCanvas: null,
    unclipped2dBuffer: null,
    destImageData: null,
    resizeSurface,
  });

  const frame = getLastFrame();
  if (!frame) throw new Error("Expected renderCpu2dFrame to putImageData");
  return frame;
}

type QuadrantName = "TL" | "TR" | "BL" | "BR";

function assertQuadrantBlinkies(
  frame: ImageData,
  expectedBlinkingQuadrant: QuadrantName
): void {
  const w = frame.width;
  const h = frame.height;
  const points: Record<QuadrantName, [number, number]> = {
    TL: [Math.floor(w * 0.25), Math.floor(h * 0.25)],
    TR: [Math.floor(w * 0.75), Math.floor(h * 0.25)],
    BL: [Math.floor(w * 0.25), Math.floor(h * 0.75)],
    BR: [Math.floor(w * 0.75), Math.floor(h * 0.75)],
  };

  for (const quad of ["TL", "TR", "BL", "BR"] as const) {
    const [x, y] = points[quad];
    const rgb = getRgbAt(frame, x, y);
    if (quad === expectedBlinkingQuadrant) {
      expect(rgb, `Expected ${quad} (${x},${y}) to blink [13,13,18]`).toEqual([...BLINK_RGB]);
    } else {
      expect(isBlinkRgb(rgb), `Expected ${quad} (${x},${y}) NOT to blink, got ${rgb.join(",")}`).toBe(false);
    }
  }
}

describe("S1-3: Canvas2D fallback highlight blinkies under geometric transforms", () => {
  const source = createFourQuadrantSource(16, 12);

  it("sanity check: Auto-Polish highlights=-80 pulls TL white below 253 without blink overlay", () => {
    const frame = renderWithEdits(source, {}, false);
    const tl = getRgbAt(frame, 3, 2);
    expect(Math.max(tl[0], tl[1], tl[2])).toBeLessThan(253);
    expect(isBlinkRgb(tl)).toBe(false);
  });

  it("Base (identity): TL blinks [13,13,18], TR/BL/BR do NOT", () => {
    const frame = renderWithEdits(source, {});
    expect(frame.width).toBe(16);
    expect(frame.height).toBe(12);
    assertQuadrantBlinkies(frame, "TL");
  });

  it("Rotate 90° CW (sameDims=false): TR blinks [13,13,18], TL/BL/BR do NOT", () => {
    const frame = renderWithEdits(source, { rotation: 90 });
    expect(frame.width).toBe(12);
    expect(frame.height).toBe(16);
    assertQuadrantBlinkies(frame, "TR");
  });

  it("Rotate 180° (sameDims=true): BR blinks [13,13,18], TL/TR/BL do NOT", () => {
    const frame = renderWithEdits(source, { rotation: 180 });
    expect(frame.width).toBe(16);
    expect(frame.height).toBe(12);
    assertQuadrantBlinkies(frame, "BR");
  });

  it("Rotate 270° CW (sameDims=false): BL blinks [13,13,18], TL/TR/BR do NOT", () => {
    const frame = renderWithEdits(source, { rotation: 270 });
    expect(frame.width).toBe(12);
    expect(frame.height).toBe(16);
    assertQuadrantBlinkies(frame, "BL");
  });

  it("Flip H (sameDims=true): TR blinks [13,13,18], TL/BL/BR do NOT", () => {
    const frame = renderWithEdits(source, { flipH: true });
    expect(frame.width).toBe(16);
    expect(frame.height).toBe(12);
    assertQuadrantBlinkies(frame, "TR");
  });

  it("Flip V (sameDims=true): BL blinks [13,13,18], TL/TR/BR do NOT", () => {
    const frame = renderWithEdits(source, { flipV: true });
    expect(frame.width).toBe(16);
    expect(frame.height).toBe(12);
    assertQuadrantBlinkies(frame, "BL");
  });

  it("1:1 Crop around TL (sameDims=false): cropped TL blinks [13,13,18], non-white region does NOT", () => {
    // 16x12 cropped to x:[0..0.75], y:[0..1.0] -> 12x12 (1:1 aspect ratio)
    // Source TL (x:[0..7], y:[0..5]) occupies output x:[0..7], y:[0..5].
    // Source TR (red), BL (green), BR (blue) occupy the remaining output pixels.
    const frame = renderWithEdits(source, {
      cropX: 0,
      cropY: 0,
      cropW: 0.75,
      cropH: 1.0,
    });
    expect(frame.width).toBe(12);
    expect(frame.height).toBe(12);

    // Interior of cropped white TL region must blink
    expect(getRgbAt(frame, 1, 1)).toEqual([...BLINK_RGB]);
    expect(getRgbAt(frame, 4, 3)).toEqual([...BLINK_RGB]);
    expect(getRgbAt(frame, 6, 4)).toEqual([...BLINK_RGB]);

    // Non-white regions (cropped TR red, BL green, BR blue) must NOT blink
    expect(isBlinkRgb(getRgbAt(frame, 10, 2))).toBe(false);
    expect(isBlinkRgb(getRgbAt(frame, 3, 9))).toBe(false);
    expect(isBlinkRgb(getRgbAt(frame, 10, 9))).toBe(false);
  });
});
