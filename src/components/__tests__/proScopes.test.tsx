import React from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Histogram } from "../Histogram";
import {
  computeCieLStar,
  getCurrentCursorRgb,
  publishCursorRgb,
  resetHistogramChannel,
  subscribeHistogram,
  subscribeHistogramChannel,
  useCursorRgb,
} from "../../store/histogramChannel";
import {
  DevelopRenderer,
  HISTOGRAM_FBO_HEIGHT,
  HISTOGRAM_FBO_WIDTH,
} from "../../engine/webglRenderer";
import type { HistogramData } from "../../engine/colorPipeline";
import { createDefaultEditSettings } from "../../types/darkknight";
import * as browserIdbCache from "../../services/backend/browserIdbCache";
import * as browserCr3Import from "../../services/backend/browserCr3Import";

vi.mock("../../store/useDarkKnightStore", () => ({
  useViewport: () => ({
    showShadowClipping: false,
    showHighlightClipping: false,
    toggleShadowClipping: vi.fn(),
    toggleHighlightClipping: vi.fn(),
  }),
  useDevelop: () => ({
    activeEdits: createDefaultEditSettings(),
    updateEditPatch: vi.fn(),
  }),
}));

interface RecordedCanvasOps {
  fillStyles: string[];
  strokeStyles: string[];
  fills: number;
  strokes: number;
}

function createRecordingCanvas2dContext(
  ops: RecordedCanvasOps
): CanvasRenderingContext2D {
  let fillStyle = "#000000";
  let strokeStyle = "#000000";
  const noop = vi.fn();

  return {
    get fillStyle() {
      return fillStyle;
    },
    set fillStyle(v: string) {
      fillStyle = v;
      ops.fillStyles.push(String(v));
    },
    get strokeStyle() {
      return strokeStyle;
    },
    set strokeStyle(v: string) {
      strokeStyle = v;
      ops.strokeStyles.push(String(v));
    },
    lineWidth: 1,
    globalCompositeOperation: "source-over",
    globalAlpha: 1,
    font: "10px sans-serif",
    textAlign: "left",
    textBaseline: "alphabetic",
    imageSmoothingEnabled: true,
    clearRect: noop,
    fillRect: noop,
    strokeRect: noop,
    beginPath: noop,
    moveTo: noop,
    lineTo: noop,
    closePath: noop,
    arc: noop,
    rect: noop,
    clip: noop,
    fill: () => {
      ops.fills++;
    },
    stroke: () => {
      ops.strokes++;
    },
    save: noop,
    restore: noop,
    scale: noop,
    translate: noop,
    setTransform: noop,
    drawImage: noop,
    fillText: noop,
    strokeText: noop,
    putImageData: noop,
    createImageData: (w: number, h: number) =>
      ({
        width: w,
        height: h,
        data: new Uint8ClampedArray(Math.max(0, w * h * 4)),
        colorSpace: "srgb",
      }) as ImageData,
    getImageData: (_x: number, _y: number, w: number, h: number) =>
      ({
        width: w,
        height: h,
        data: new Uint8ClampedArray(Math.max(0, w * h * 4)),
        colorSpace: "srgb",
      }) as ImageData,
  } as unknown as CanvasRenderingContext2D;
}

function makeSampleHistogram(): HistogramData {
  const r = new Uint32Array(256);
  const g = new Uint32Array(256);
  const b = new Uint32Array(256);
  const luma = new Uint32Array(256);
  r[180] = 600;
  g[128] = 500;
  b[72] = 400;
  luma[132] = 550;
  return {
    r,
    g,
    b,
    luma,
    maxCount: 600,
    pixelCount: 1500,
    hasShadowClipping: false,
    hasHighlightClipping: false,
  };
}

let originalGetContext: typeof HTMLCanvasElement.prototype.getContext;
let recordedOps: RecordedCanvasOps;

beforeAll(() => {
  originalGetContext = HTMLCanvasElement.prototype.getContext;
  recordedOps = { fillStyles: [], strokeStyles: [], fills: 0, strokes: 0 };
  HTMLCanvasElement.prototype.getContext = vi.fn((contextId: string) =>
    contextId === "2d" ? createRecordingCanvas2dContext(recordedOps) : null
  ) as unknown as typeof HTMLCanvasElement.prototype.getContext;
});

afterEach(() => {
  cleanup();
  resetHistogramChannel();
  recordedOps.fillStyles.length = 0;
  recordedOps.strokeStyles.length = 0;
  recordedOps.fills = 0;
  recordedOps.strokes = 0;
});

afterAll(() => {
  HTMLCanvasElement.prototype.getContext = originalGetContext;
});

describe("ARCH-032: CIE L* Perceptual Luminance & Zero-Re-Render Cursor RGB Channel", () => {
  it("computes accurate CIE 1976 L* from sRGB channels across black, white, mid-gray, linear toe & primaries", () => {
    expect(computeCieLStar(0, 0, 0)).toBe(0);
    expect(computeCieLStar(1, 1, 1)).toBeCloseTo(100, 4);
    // sRGB 0.5 -> linear ~0.214041 -> L* ~53.389
    expect(computeCieLStar(0.5, 0.5, 0.5)).toBeCloseTo(53.389, 2);
    // Dark toe (Y <= 0.008856): 0.01 / 12.92 * 903.3 ≈ 0.6991
    expect(computeCieLStar(0.01, 0.01, 0.01)).toBeCloseTo(0.6991, 3);
    // Rec.709 perceptual weighting: green > red > blue
    const lR = computeCieLStar(1, 0, 0);
    const lG = computeCieLStar(0, 1, 0);
    const lB = computeCieLStar(0, 0, 1);
    expect(lG).toBeGreaterThan(lR);
    expect(lR).toBeGreaterThan(lB);
    // Clamping & NaN safety
    expect(computeCieLStar(-0.5, Number.NaN, 2.5)).toBeGreaterThanOrEqual(0);
    expect(computeCieLStar(2, 2, 2)).toBe(100);
  });

  it("publishes cursor RGB samples via useCursorRgb with 0 histogram-channel notifications and 0 sibling re-renders", () => {
    const histListener = vi.fn();
    const anyListener = vi.fn();
    const unsubHist = subscribeHistogram(histListener);
    const unsubAny = subscribeHistogramChannel(anyListener);

    let siblingRenders = 0;
    let probeRenders = 0;

    const SiblingProbe: React.FC = React.memo(() => {
      siblingRenders++;
      return <div data-testid="sibling-probe">static</div>;
    });

    const CursorProbe: React.FC = () => {
      const sample = useCursorRgb();
      probeRenders++;
      return (
        <div data-testid="cursor-probe">
          {sample ? `${sample.rPct}/${sample.lStar}` : "idle"}
        </div>
      );
    };

    render(
      <>
        <SiblingProbe />
        <CursorProbe />
      </>
    );

    const beforeSibling = siblingRenders;
    const beforeProbe = probeRenders;
    expect(screen.getByTestId("cursor-probe").textContent).toBe("idle");

    act(() => {
      publishCursorRgb({ rPct: 74.2, gPct: 61.5, bPct: 48.0, lStar: 66.1 });
      // Identical sample must be deduplicated
      publishCursorRgb({ rPct: 74.2, gPct: 61.5, bPct: 48.0, lStar: 66.1 });
    });

    expect(getCurrentCursorRgb()).toEqual({
      rPct: 74.2,
      gPct: 61.5,
      bPct: 48.0,
      lStar: 66.1,
    });
    expect(screen.getByTestId("cursor-probe").textContent).toBe("74.2/66.1");
    expect(probeRenders).toBe(beforeProbe + 1);
    expect(siblingRenders).toBe(beforeSibling);
    expect(histListener).not.toHaveBeenCalled();
    expect(anyListener).not.toHaveBeenCalled();

    act(() => {
      resetHistogramChannel();
    });
    expect(getCurrentCursorRgb()).toBeNull();
    expect(screen.getByTestId("cursor-probe").textContent).toBe("idle");

    unsubHist();
    unsubAny();
  });
});

describe("ARCH-032: Pro 3-Mode Histogram Scopes & Live cursor-rgb-readout", () => {
  it("defaults to overlay and switches cleanly across RGB Overlay, RGB Parade, and Luminance modes", () => {
    render(<Histogram data={makeSampleHistogram()} />);

    const canvas = screen.getByTestId("develop-histogram");
    const btnOverlay = screen.getByTestId("btn-scope-overlay");
    const btnParade = screen.getByTestId("btn-scope-parade");
    const btnLuma = screen.getByTestId("btn-scope-luma");

    expect(canvas.getAttribute("data-scope-mode")).toBe("overlay");
    expect(btnOverlay.getAttribute("aria-pressed")).toBe("true");
    expect(btnParade.getAttribute("aria-pressed")).toBe("false");
    expect(btnLuma.getAttribute("aria-pressed")).toBe("false");

    // Switch to RGB Parade
    recordedOps.fillStyles.length = 0;
    recordedOps.strokeStyles.length = 0;
    fireEvent.click(btnParade);
    expect(canvas.getAttribute("data-scope-mode")).toBe("parade");
    expect(btnParade.getAttribute("aria-pressed")).toBe("true");
    expect(recordedOps.strokeStyles).toContain("#e04848");
    expect(recordedOps.strokeStyles).toContain("#4cb866");
    expect(recordedOps.strokeStyles).toContain("#4a89dc");
    expect(recordedOps.strokeStyles).toContain("#3a3a3a");

    // Switch to Luminance
    recordedOps.fillStyles.length = 0;
    recordedOps.strokeStyles.length = 0;
    fireEvent.click(btnLuma);
    expect(canvas.getAttribute("data-scope-mode")).toBe("luma");
    expect(btnLuma.getAttribute("aria-pressed")).toBe("true");
    expect(recordedOps.strokeStyles).toContain("#e0e0e0");

    // Restore Overlay
    fireEvent.click(btnOverlay);
    expect(canvas.getAttribute("data-scope-mode")).toBe("overlay");
    expect(btnOverlay.getAttribute("aria-pressed")).toBe("true");
  });

  it("renders cursor-rgb-readout live without re-rendering the Histogram canvas redraw effect", () => {
    render(<Histogram data={makeSampleHistogram()} />);

    const readout = screen.getByTestId("cursor-rgb-readout");
    expect(readout.getAttribute("data-active")).toBe("false");
    expect(readout.textContent).toContain("R —");
    expect(readout.textContent).toContain("L* —");

    const fillsBefore = recordedOps.fills;

    act(() => {
      publishCursorRgb({ rPct: 74.2, gPct: 61.5, bPct: 48.0, lStar: 66.1 });
    });

    expect(readout.getAttribute("data-active")).toBe("true");
    expect(readout.textContent).toContain("R 74.2%");
    expect(readout.textContent).toContain("G 61.5%");
    expect(readout.textContent).toContain("B 48.0%");
    expect(readout.textContent).toContain("L* 66.1");
    // Histogram canvas did NOT re-render on cursor movement
    expect(recordedOps.fills).toBe(fillsBefore);

    act(() => {
      publishCursorRgb(null);
    });
    expect(readout.getAttribute("data-active")).toBe("false");
    expect(readout.textContent).toContain("R —");
  });

  it("DevelopRenderer.sampleRenderedPixelAtUv reads cached WebGL2 bottom-up FBO buffer with 0 extra GPU readbacks", () => {
    const canvas = document.createElement("canvas");
    const renderer = new DevelopRenderer(canvas);

    // Seed internal cached 160x120 histReadbackBuffer in simulated WebGL2 mode
    const intern = renderer as unknown as {
      mode: "webgl2" | "canvas2d";
      hasHistReadback: boolean;
      fboManager: { getHistReadbackBuffer(): Uint8Array };
    };
    const buf = intern.fboManager.getHistReadbackBuffer();
    // WebGL bottom-up row 0 corresponds to screen bottom (v = 1.0)
    const bottomLeftIdx = 0;
    buf[bottomLeftIdx] = 12;
    buf[bottomLeftIdx + 1] = 34;
    buf[bottomLeftIdx + 2] = 56;
    // WebGL top row (H - 1) corresponds to screen top (v = 0.0)
    const topRightIdx =
      ((HISTOGRAM_FBO_HEIGHT - 1) * HISTOGRAM_FBO_WIDTH +
        (HISTOGRAM_FBO_WIDTH - 1)) <<
      2;
    buf[topRightIdx] = 210;
    buf[topRightIdx + 1] = 140;
    buf[topRightIdx + 2] = 70;

    intern.mode = "webgl2";
    intern.hasHistReadback = true;

    expect(renderer.sampleRenderedPixelAtUv(0, 1)).toEqual([12, 34, 56]);
    expect(renderer.sampleRenderedPixelAtUv(1, 0)).toEqual([210, 140, 70]);
    expect(renderer.sampleRenderedPixelAtUv(Number.NaN, 0.5)).toBeNull();

    renderer.dispose();
  });
});

describe("ARCH-030: browserIdbCache.ts Modularity Wave 5 & 100% Re-Export Parity", () => {
  it("re-exports every IDB & bounded RAM LRU symbol from browserCr3Import.ts identically", () => {
    expect(browserCr3Import.MAX_IMPORTED_MEDIA_RAM_ENTRIES).toBe(
      browserIdbCache.MAX_IMPORTED_MEDIA_RAM_ENTRIES
    );
    expect(browserCr3Import.MAX_IMPORTED_MEDIA_RAM_ENTRIES).toBe(8);
    expect(browserCr3Import.createImportedMediaLru).toBe(
      browserIdbCache.createImportedMediaLru
    );
    expect(browserCr3Import.getImportedMediaCacheStats).toBe(
      browserIdbCache.getImportedMediaCacheStats
    );
    expect(browserCr3Import.setActiveImportedMediaRamCounter).toBe(
      browserIdbCache.setActiveImportedMediaRamCounter
    );
    expect(browserCr3Import.resetImportedMediaCacheTelemetry).toBe(
      browserIdbCache.resetImportedMediaCacheTelemetry
    );
    expect(browserCr3Import.saveImportedMediaToIdb).toBe(
      browserIdbCache.saveImportedMediaToIdb
    );
    expect(browserCr3Import.loadImportedMediaByIdFromIdb).toBe(
      browserIdbCache.loadImportedMediaByIdFromIdb
    );
    expect(browserCr3Import.deleteImportedMediaFromIdb).toBe(
      browserIdbCache.deleteImportedMediaFromIdb
    );
    expect(browserCr3Import.loadAllImportedMediaFromIdb).toBe(
      browserIdbCache.loadAllImportedMediaFromIdb
    );
  });

  it("enforces bounded 8-slot RAM LRU eviction and MRU promotion via createImportedMediaLru", () => {
    const lru = browserIdbCache.createImportedMediaLru(
      browserIdbCache.MAX_IMPORTED_MEDIA_RAM_ENTRIES
    );
    const makeEntry = (n: number): browserIdbCache.ImportedMediaEntry => ({
      thumbnailDataUrl: `data:image/jpeg;base64,thumb${n}`,
      previewDataUrl: `data:image/jpeg;base64,prev${n}`,
      width: 1200,
      height: 800,
      mimeType: "image/jpeg",
    });

    for (let i = 1; i <= 8; i++) {
      lru.proxy[`photo-${i}`] = makeEntry(i);
    }
    expect(lru.size()).toBe(8);

    // Promote photo-1 to MRU, then insert photo-9 -> photo-2 must be evicted
    expect(lru.proxy["photo-1"]?.previewDataUrl).toContain("prev1");
    lru.proxy["photo-9"] = makeEntry(9);
    expect(lru.size()).toBe(8);
    expect(lru.has("photo-1")).toBe(true);
    expect(lru.has("photo-2")).toBe(false);
    expect(lru.has("photo-9")).toBe(true);
  });
});
