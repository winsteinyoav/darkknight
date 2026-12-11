import { describe, expect, it } from "vitest";
import { DEFAULT_EDIT_SETTINGS, EditSettings } from "../../types/darkknight";
import { getOutputDimensions } from "../colorPipeline";
import { SPATIAL_DISPLAY_PASS_FRAGMENT_SHADER_SOURCE } from "../shaders/spatialDisplayPass.frag";
import { renderCpu2dFrame, ResizeSurfaceState } from "../webglCpuFallback";

const BLINK_RGB = [13, 13, 18] as const;
const DEVELOP_HI_CLIP_RGB = [255, 36, 36] as const;
const DEVELOP_SH_CLIP_RGB = [36, 110, 255] as const;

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

function makeSolidImageData(
  r: number,
  g: number,
  b: number,
  width = 8,
  height = 8
): ImageData {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const o = i * 4;
    data[o] = r;
    data[o + 1] = g;
    data[o + 2] = b;
    data[o + 3] = 255;
  }
  return makeImageData(width, height, data);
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

function isRgbEqual(
  rgb: readonly [number, number, number],
  target: readonly [number, number, number]
): boolean {
  return rgb[0] === target[0] && rgb[1] === target[1] && rgb[2] === target[2];
}

function isBlinkRgb(rgb: readonly [number, number, number]): boolean {
  return isRgbEqual(rgb, BLINK_RGB);
}

interface RenderTestOptions {
  highlightBlinkOverlay?: boolean;
  showHighlightClipping?: boolean;
  showShadowClipping?: boolean;
  applyCrop?: boolean;
}

function renderWithEdits(
  source: ImageData,
  editPatch: Partial<EditSettings> = {},
  options: RenderTestOptions | boolean = true,
  applyCropArg = true
): ImageData {
  const opts: RenderTestOptions =
    typeof options === "boolean"
      ? { highlightBlinkOverlay: options, applyCrop: applyCropArg }
      : options;
  const applyCrop = opts.applyCrop ?? true;
  const edits: EditSettings = {
    ...DEFAULT_EDIT_SETTINGS,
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
    showShadowClipping: opts.showShadowClipping ?? false,
    showHighlightClipping: opts.showHighlightClipping ?? false,
    highlightBlinkOverlay: opts.highlightBlinkOverlay ?? false,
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

  it("Base (identity, highlights=0): true clipped TL white blinks [13,13,18], TR/BL/BR do NOT", () => {
    const frame = renderWithEdits(source, { highlights: 0 }, true);
    expect(frame.width).toBe(16);
    expect(frame.height).toBe(12);
    assertQuadrantBlinkies(frame, "TL");
  });

  it("Rotate 90° CW (sameDims=false): TR blinks [13,13,18], TL/BL/BR do NOT", () => {
    const frame = renderWithEdits(source, { rotation: 90, highlights: 0 }, true);
    expect(frame.width).toBe(12);
    expect(frame.height).toBe(16);
    assertQuadrantBlinkies(frame, "TR");
  });

  it("Rotate 180° (sameDims=true): BR blinks [13,13,18], TL/TR/BL do NOT", () => {
    const frame = renderWithEdits(source, { rotation: 180, highlights: 0 }, true);
    expect(frame.width).toBe(16);
    expect(frame.height).toBe(12);
    assertQuadrantBlinkies(frame, "BR");
  });

  it("Rotate 270° CW (sameDims=false): BL blinks [13,13,18], TL/TR/BR do NOT", () => {
    const frame = renderWithEdits(source, { rotation: 270, highlights: 0 }, true);
    expect(frame.width).toBe(12);
    expect(frame.height).toBe(16);
    assertQuadrantBlinkies(frame, "BL");
  });

  it("Flip H (sameDims=true): TR blinks [13,13,18], TL/BL/BR do NOT", () => {
    const frame = renderWithEdits(source, { flipH: true, highlights: 0 }, true);
    expect(frame.width).toBe(16);
    expect(frame.height).toBe(12);
    assertQuadrantBlinkies(frame, "TR");
  });

  it("Flip V (sameDims=true): BL blinks [13,13,18], TL/TR/BR do NOT", () => {
    const frame = renderWithEdits(source, { flipV: true, highlights: 0 }, true);
    expect(frame.width).toBe(16);
    expect(frame.height).toBe(12);
    assertQuadrantBlinkies(frame, "BL");
  });

  it("1:1 Crop around TL (sameDims=false): cropped TL blinks [13,13,18], non-white region does NOT", () => {
    const frame = renderWithEdits(
      source,
      {
        highlights: 0,
        cropX: 0,
        cropY: 0,
        cropW: 0.75,
        cropH: 1.0,
      },
      true
    );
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

describe("Blinkies Accuracy & Clipping Parity (All-3-Channel Hard-Clipped White Only, Pre-Dither)", () => {
  it("1. Recovered highlights (highlights=-80 pulling [255,255,255] below 254) do NOT blink", () => {
    const white = makeSolidImageData(255, 255, 255, 8, 8);

    const noOverlay = renderWithEdits(white, { highlights: -80 }, { highlightBlinkOverlay: false });
    const recoveredRgb = getRgbAt(noOverlay, 4, 4);
    expect(Math.min(recoveredRgb[0], recoveredRgb[1], recoveredRgb[2])).toBeLessThan(254);

    const withBlinkies = renderWithEdits(white, { highlights: -80 }, { highlightBlinkOverlay: true });
    for (let y = 0; y < withBlinkies.height; y++) {
      for (let x = 0; x < withBlinkies.width; x++) {
        const rgb = getRgbAt(withBlinkies, x, y);
        expect(isBlinkRgb(rgb), `Recovered pixel (${x},${y}) must NOT blink`).toBe(false);
      }
    }
  });

  it("2. Normal bright whites/clouds ([248..253]) do NOT blink (even with TPDF dither active)", () => {
    for (const v of [248, 249, 250, 251, 252, 253]) {
      const cloud = makeSolidImageData(v, v, v, 8, 8);
      // Check both identity AND active-dither path (vibrance=10 leaves neutral gray untouched while enabling TPDF dither)
      for (const patch of [{}, { vibrance: 10 }] as const) {
        const reviewFrame = renderWithEdits(cloud, patch, { highlightBlinkOverlay: true });
        const developFrame = renderWithEdits(cloud, patch, { showHighlightClipping: true });
        for (let y = 0; y < 8; y++) {
          for (let x = 0; x < 8; x++) {
            expect(
              isBlinkRgb(getRgbAt(reviewFrame, x, y)),
              `Cloud [${v},${v},${v}] (${x},${y}) must NOT blink in Review`
            ).toBe(false);
            expect(
              isRgbEqual(getRgbAt(developFrame, x, y), DEVELOP_HI_CLIP_RGB),
              `Cloud [${v},${v},${v}] (${x},${y}) must NOT warn red in Develop J`
            ).toBe(false);
          }
        }
      }
    }
  });

  it("3. Saturated bright non-white colors do NOT blink in Review AND do NOT paint red/blue in Develop J", () => {
    const saturatedSamples: ReadonlyArray<readonly [string, number, number, number]> = [
      ["sunset orange", 255, 130, 40],
      ["bright blue sky", 110, 190, 255],
      ["red flower", 255, 40, 40],
      ["bright yellow", 255, 220, 40],
      ["pure saturated red (single-channel 0/255)", 255, 0, 0],
      ["pure saturated blue (single-channel 0/255)", 0, 0, 255],
    ];

    for (const [label, r, g, b] of saturatedSamples) {
      const img = makeSolidImageData(r, g, b, 6, 6);
      const reviewFrame = renderWithEdits(img, {}, { highlightBlinkOverlay: true });
      const developFrame = renderWithEdits(
        img,
        {},
        { showHighlightClipping: true, showShadowClipping: true }
      );
      const revRgb = getRgbAt(reviewFrame, 3, 3);
      const devRgb = getRgbAt(developFrame, 3, 3);
      expect(isBlinkRgb(revRgb), `${label} must NOT blink in Review`).toBe(false);
      expect(
        isRgbEqual(devRgb, DEVELOP_HI_CLIP_RGB),
        `${label} must NOT paint highlight red in Develop J`
      ).toBe(false);
      expect(
        isRgbEqual(devRgb, DEVELOP_SH_CLIP_RGB),
        `${label} must NOT paint shadow blue in Develop J`
      ).toBe(false);
    }
  });

  it("4. Genuine hard-clipped white ([254,254,254] & [255,255,255]) blinks [13,13,18] in Review and paints [255,36,36] in Develop J", () => {
    for (const v of [254, 255]) {
      const clippedWhite = makeSolidImageData(v, v, v, 8, 8);
      for (const patch of [{}, { vibrance: 10 }] as const) {
        const reviewFrame = renderWithEdits(clippedWhite, patch, { highlightBlinkOverlay: true });
        const developFrame = renderWithEdits(clippedWhite, patch, { showHighlightClipping: true });
        for (let y = 0; y < 8; y++) {
          for (let x = 0; x < 8; x++) {
            expect(
              getRgbAt(reviewFrame, x, y),
              `Hard-clipped [${v},${v},${v}] (${x},${y}) must blink [13,13,18] in Review`
            ).toEqual([...BLINK_RGB]);
            expect(
              getRgbAt(developFrame, x, y),
              `Hard-clipped [${v},${v},${v}] (${x},${y}) must paint [255,36,36] in Develop J`
            ).toEqual([...DEVELOP_HI_CLIP_RGB]);
          }
        }
      }
    }

    // Crushed all-3-channel black ([0,0,0] and [1,1,1]) paints [36,110,255] in Develop J
    for (const v of [0, 1]) {
      const crushedBlack = makeSolidImageData(v, v, v, 4, 4);
      const developFrame = renderWithEdits(crushedBlack, {}, { showShadowClipping: true });
      expect(getRgbAt(developFrame, 2, 2)).toEqual([...DEVELOP_SH_CLIP_RGB]);
    }
  });

  it("5. WebGL2 spatialDisplayPass.frag.ts uses preDitherRgb + all-3-channel min/max with NO 248/255 or u_sourceTex inside Review blinkies", () => {
    const src = SPATIAL_DISPLAY_PASS_FRAGMENT_SHADER_SOURCE;

    // Pre-dither snapshot is captured BEFORE Stage F.6 TPDF dithering
    const preDitherPos = src.indexOf("vec3 preDitherRgb = clamp(rgb, 0.0, 1.0);");
    const ditherPos = src.indexOf("if (u_ditherEnabled == 1");
    expect(preDitherPos).toBeGreaterThan(-1);
    expect(ditherPos).toBeGreaterThan(preDitherPos);

    // Inspect the Review blinkies branch (u_showHighlightClipping == 2)
    const blinkStart = src.indexOf("else if (u_showHighlightClipping == 2)");
    const devHiStart = src.indexOf("else if (u_showHighlightClipping == 1");
    expect(blinkStart).toBeGreaterThan(-1);
    expect(devHiStart).toBeGreaterThan(blinkStart);

    const blinkBlock = src.slice(blinkStart, devHiStart);
    expect(blinkBlock).toContain("min(preDitherRgb.r, min(preDitherRgb.g, preDitherRgb.b)) >= (254.0 / 255.0)");
    expect(blinkBlock).not.toContain("248.0 / 255.0");
    expect(blinkBlock).not.toContain("u_sourceTex");
    expect(blinkBlock).not.toContain("postMax");

    // Inspect Develop J highlight & shadow branches
    const stageG2 = src.slice(devHiStart, devHiStart + 450);
    expect(stageG2).toContain("min(preDitherRgb.r, min(preDitherRgb.g, preDitherRgb.b)) >= (254.0 / 255.0)");
    expect(stageG2).toContain("max(preDitherRgb.r, max(preDitherRgb.g, preDitherRgb.b)) <= (1.0 / 255.0)");
  });
});
