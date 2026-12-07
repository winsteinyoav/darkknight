/**
 * @vitest-environment jsdom
 */
import { Profiler } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { InboxStageCanvas } from "../InboxStageCanvas";
import {
  ZoomRetinaTileOverlay,
  createHighlightBlinkBus,
} from "../ZoomRetinaTileOverlay";
import { DEFAULT_EDIT_SETTINGS, type PhotoRecord } from "../../types/darkknight";
import { DevelopRenderer, loadCachedPreviewImage } from "../../engine/webglRenderer";
import type { BackendService } from "../../services/backend";

interface MockRendererInstance {
  canvas: HTMLCanvasElement;
  setImage: ReturnType<typeof vi.fn>;
  render: ReturnType<typeof vi.fn>;
  dispose: ReturnType<typeof vi.fn>;
}

const rendererInstances: MockRendererInstance[] = [];

vi.mock("../../engine/webglRenderer", () => {
  const instances: Array<{
    canvas: HTMLCanvasElement;
    setImage: ReturnType<typeof vi.fn>;
    render: ReturnType<typeof vi.fn>;
    dispose: ReturnType<typeof vi.fn>;
  }> = [];
  function MockDevelopRenderer(
    this: {
      canvas: HTMLCanvasElement;
      setImage: ReturnType<typeof vi.fn>;
      render: ReturnType<typeof vi.fn>;
      dispose: ReturnType<typeof vi.fn>;
    },
    canvas: HTMLCanvasElement
  ) {
    this.canvas = canvas;
    this.setImage = vi.fn();
    this.render = vi.fn();
    this.dispose = vi.fn();
    instances.push(this);
  }
  (MockDevelopRenderer as unknown as { instances: typeof instances }).instances = instances;
  return {
    DevelopRenderer: MockDevelopRenderer,
    loadCachedPreviewImage: vi.fn(),
  };
});

vi.mock("../../store/useDarkKnightStore", () => ({
  useMediaCache: () => ({
    getPreview: () => ({
      dataUrl: "data:image/jpeg;base64,PREVIEW==",
      width: 1600,
      height: 1067,
    }),
    getThumbnail: () => null,
    subscribe: () => () => {},
  }),
}));

vi.mock("../../services/mediaCache", () => ({
  usePhotoPreview: () => ({
    dataUrl: "data:image/jpeg;base64,PREVIEW==",
    width: 1600,
    height: 1067,
  }),
}));

const getRendererInstances = (): MockRendererInstance[] =>
  (DevelopRenderer as unknown as { instances: MockRendererInstance[] }).instances ?? rendererInstances;

function makePhoto(id: string, overrides?: Partial<PhotoRecord>): PhotoRecord {
  return {
    id,
    filePath: `/photos/${id}.jpg`,
    fileName: `${id}.jpg`,
    folderPath: "/photos",
    width: 6000,
    height: 4000,
    fileSize: 4_500_000,
    format: "jpeg",
    capturedAt: "2026-06-01T10:00:00Z",
    importedAt: "2026-06-01T10:00:00Z",
    rating: 0,
    flag: "none",
    colorLabel: "none",
    exif: {
      cameraMake: null,
      cameraModel: null,
      lens: null,
      focalLength: null,
      aperture: null,
      shutterSpeed: null,
      iso: null,
    },
    edits: { ...DEFAULT_EDIT_SETTINGS },
    isVirtualCopy: false,
    parentPhotoId: null,
    copyName: null,
    ...overrides,
  };
}

function makeFakeImg(width = 6000, height = 4000): HTMLImageElement {
  return {
    naturalWidth: width,
    naturalHeight: height,
    width,
    height,
  } as unknown as HTMLImageElement;
}

beforeEach(() => {
  getRendererInstances().length = 0;
  vi.mocked(loadCachedPreviewImage).mockResolvedValue({
    img: makeFakeImg(6000, 4000),
    sourceHistogram: null,
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("v0.78.3 S3-1 & S3-2: Stage Blinkies, Layout Reflow Elimination & Retina Tile Guard", () => {
  it("runs 3+ highlight blink intervals (2100ms) with ZERO extra React renders on InboxStageCanvas", async () => {
    vi.useFakeTimers();
    const photo = makePhoto("p-blink");
    const onRender = vi.fn();

    const { rerender } = render(
      <Profiler id="inbox-stage" onRender={onRender}>
        <InboxStageCanvas
          activePhoto={photo}
          comparePartnerPhoto={null}
          compareMode={false}
          showBeforeExternal={false}
          highlightBlinkies={true}
          activeAssessment={null}
          isBestPick={false}
          partnerIsBestPick={false}
          hasPrev={false}
          hasNext={true}
          ensurePreview={() => {}}
          onNavigate={() => {}}
          onSwipeKeep={() => {}}
          onSwipeDiscard={() => {}}
        />
      </Profiler>
    );

    // Flush async image load for LivePhotoCanvas
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const canvas = screen.getByTestId("inbox-canvas") as HTMLCanvasElement;
    expect(canvas.getAttribute("data-highlight-blink-phase")).toBe("on");

    const liveRenderer = getRendererInstances().find((r) => r.canvas === canvas)!;
    expect(liveRenderer).toBeTruthy();

    const commitsBeforeBlink = onRender.mock.calls.length;
    liveRenderer.render.mockClear();

    // Advance across 3+ blink intervals: 650ms (off), 1300ms (on), 1950ms (off), 2100ms total
    act(() => {
      vi.advanceTimersByTime(650);
    });
    expect(canvas.getAttribute("data-highlight-blink-phase")).toBe("off");

    act(() => {
      vi.advanceTimersByTime(650);
    });
    expect(canvas.getAttribute("data-highlight-blink-phase")).toBe("on");

    act(() => {
      vi.advanceTimersByTime(800);
    });
    expect(canvas.getAttribute("data-highlight-blink-phase")).toBe("off");

    // CRITICAL S3-1 AC: 0 extra React renders across 2100ms (3+ blink ticks)!
    expect(onRender.mock.calls.length).toBe(commitsBeforeBlink);

    // WebGL Pass-2 redraws still fired imperatively on every tick
    expect(liveRenderer.render).toHaveBeenCalledTimes(3);
    expect(liveRenderer.render.mock.calls.map((c) => c[3]?.highlightBlinkOverlay)).toEqual([
      false,
      true,
      false,
    ]);

    // Toggling highlightBlinkies off -> phase stays "off" and interval stops
    rerender(
      <Profiler id="inbox-stage" onRender={onRender}>
        <InboxStageCanvas
          activePhoto={photo}
          comparePartnerPhoto={null}
          compareMode={false}
          showBeforeExternal={false}
          highlightBlinkies={false}
          activeAssessment={null}
          isBestPick={false}
          partnerIsBestPick={false}
          hasPrev={false}
          hasNext={true}
          ensurePreview={() => {}}
          onNavigate={() => {}}
          onSwipeKeep={() => {}}
          onSwipeDiscard={() => {}}
        />
      </Profiler>
    );
    expect(canvas.getAttribute("data-highlight-blink-phase")).toBe("off");
    liveRenderer.render.mockClear();
    act(() => {
      vi.advanceTimersByTime(2100);
    });
    expect(liveRenderer.render).not.toHaveBeenCalled();
    expect(canvas.getAttribute("data-highlight-blink-phase")).toBe("off");
  });

  it("NEVER calls getBoundingClientRect during zoom === 'fit' renders or on 650ms blink ticks", async () => {
    vi.useFakeTimers();
    const gbrSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      width: 1000,
      height: 700,
      top: 0,
      left: 0,
      right: 1000,
      bottom: 700,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    const p1 = makePhoto("p-reflow-1");
    const p2 = makePhoto("p-reflow-2");

    const { rerender } = render(
      <InboxStageCanvas
        activePhoto={p1}
        comparePartnerPhoto={null}
        compareMode={false}
        showBeforeExternal={false}
        highlightBlinkies={true}
        activeAssessment={null}
        isBestPick={false}
        partnerIsBestPick={false}
        hasPrev={false}
        hasNext={true}
        ensurePreview={() => {}}
        onNavigate={() => {}}
        onSwipeKeep={() => {}}
        onSwipeDiscard={() => {}}
      />
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Zero getBoundingClientRect calls on initial Fit render
    expect(gbrSpy).not.toHaveBeenCalled();

    // Advance 3 blink intervals -> still 0 getBoundingClientRect calls
    act(() => {
      vi.advanceTimersByTime(2100);
    });
    expect(gbrSpy).not.toHaveBeenCalled();

    // Re-render in Fit mode with a new photo -> still 0 getBoundingClientRect calls
    rerender(
      <InboxStageCanvas
        activePhoto={p2}
        comparePartnerPhoto={null}
        compareMode={false}
        showBeforeExternal={false}
        highlightBlinkies={true}
        activeAssessment={null}
        isBestPick={true}
        partnerIsBestPick={false}
        hasPrev={true}
        hasNext={false}
        ensurePreview={() => {}}
        onNavigate={() => {}}
        onSwipeKeep={() => {}}
        onSwipeDiscard={() => {}}
      />
    );
    expect(gbrSpy).not.toHaveBeenCalled();
  });

  it("does NOT re-rasterize ZoomRetinaTileOverlay when passed a cloned photo with equal edits", async () => {
    const fakeCtx = {
      imageSmoothingEnabled: true,
      imageSmoothingQuality: "high",
      clearRect: vi.fn(),
      drawImage: vi.fn(),
    };
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
      fakeCtx as unknown as CanvasRenderingContext2D
    );

    const bus = createHighlightBlinkBus(false);
    const photoV1 = makePhoto("p-sync", {
      edits: { ...DEFAULT_EDIT_SETTINGS, exposure: 0.45, contrast: 12 },
    });

    const { rerender } = render(
      <ZoomRetinaTileOverlay
        photo={photoV1}
        fullResUrl="data:image/jpeg;base64,FULLRES=="
        showBefore={false}
        blinkBus={bus}
        blinkActive={true}
        zoom={2}
        pan={{ x: 0, y: 0 }}
        isInteracting={false}
        viewportBox={{ width: 1000, height: 700 }}
        fittedBox={{ width: 976, height: 650 }}
      />
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const tileCanvas = screen.getByTestId("inbox-retina-tile-canvas") as HTMLCanvasElement;
    const tileRenderer = getRendererInstances().find((r) => r.canvas === tileCanvas)!;
    expect(tileCanvas.getAttribute("data-tile-ready")).toBe("true");
    // Single render on tile completion (NO double-render from redundant blink useEffect!)
    expect(tileRenderer.render).toHaveBeenCalledTimes(1);
    expect(fakeCtx.drawImage).toHaveBeenCalledTimes(1);
    expect(tileRenderer.setImage).toHaveBeenCalledTimes(1);
    expect(loadCachedPreviewImage).toHaveBeenCalledTimes(1);

    // Simulate background sync refreshCatalog() passing a freshly cloned photo with deep-equal edits
    const photoCloned: PhotoRecord = {
      ...photoV1,
      edits: JSON.parse(JSON.stringify(photoV1.edits)),
    };
    expect(photoCloned).not.toBe(photoV1);
    expect(photoCloned.edits).not.toBe(photoV1.edits);

    rerender(
      <ZoomRetinaTileOverlay
        photo={photoCloned}
        fullResUrl="data:image/jpeg;base64,FULLRES=="
        showBefore={false}
        blinkBus={bus}
        blinkActive={true}
        zoom={2}
        pan={{ x: 0, y: 0 }}
        isInteracting={false}
        viewportBox={{ width: 1000, height: 700 }}
        fittedBox={{ width: 976, height: 650 }}
      />
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // ZERO re-rasterization on identical cloned edits!
    expect(loadCachedPreviewImage).toHaveBeenCalledTimes(1);
    expect(fakeCtx.drawImage).toHaveBeenCalledTimes(1);
    expect(tileRenderer.setImage).toHaveBeenCalledTimes(1);
    expect(tileRenderer.render).toHaveBeenCalledTimes(1);

    // Real edit change DOES trigger a fresh tile render
    const photoEdited: PhotoRecord = {
      ...photoV1,
      edits: { ...photoV1.edits, exposure: 1.1 },
    };
    rerender(
      <ZoomRetinaTileOverlay
        photo={photoEdited}
        fullResUrl="data:image/jpeg;base64,FULLRES=="
        showBefore={false}
        blinkBus={bus}
        blinkActive={true}
        zoom={2}
        pan={{ x: 0, y: 0 }}
        isInteracting={false}
        viewportBox={{ width: 1000, height: 700 }}
        fittedBox={{ width: 976, height: 650 }}
      />
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(fakeCtx.drawImage).toHaveBeenCalledTimes(2);
    expect(tileRenderer.setImage).toHaveBeenCalledTimes(2);
    expect(tileRenderer.render).toHaveBeenCalledTimes(2);
  });

  it("suppresses LivePhotoCanvas blink draws and full-res upload while ZoomRetinaTileOverlay covers zoomed stage", async () => {
    vi.useFakeTimers();
    const fakeCtx = {
      imageSmoothingEnabled: true,
      imageSmoothingQuality: "high",
      clearRect: vi.fn(),
      drawImage: vi.fn(),
    };
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
      fakeCtx as unknown as CanvasRenderingContext2D
    );
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      width: 1000,
      height: 700,
      top: 0,
      left: 0,
      right: 1000,
      bottom: 700,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    const mockBackend = {
      getPhotoFullResPreview: vi.fn().mockResolvedValue({
        dataUrl: "data:image/jpeg;base64,FULLRES_45MP==",
        width: 8192,
        height: 5464,
      }),
    } as unknown as BackendService;

    const photo = makePhoto("p-zoom-tile");

    render(
      <InboxStageCanvas
        activePhoto={photo}
        comparePartnerPhoto={null}
        compareMode={false}
        showBeforeExternal={false}
        highlightBlinkies={true}
        activeAssessment={null}
        isBestPick={false}
        partnerIsBestPick={false}
        hasPrev={false}
        hasNext={true}
        ensurePreview={() => {}}
        backend={mockBackend}
        onNavigate={() => {}}
        onSwipeKeep={() => {}}
        onSwipeDiscard={() => {}}
      />
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const liveCanvas = screen.getByTestId("inbox-canvas") as HTMLCanvasElement;
    const tileCanvas = screen.getByTestId("inbox-retina-tile-canvas") as HTMLCanvasElement;
    const liveRenderer = getRendererInstances().find((r) => r.canvas === liveCanvas)!;
    const tileRenderer = getRendererInstances().find((r) => r.canvas === tileCanvas)!;

    expect(liveRenderer.setImage).toHaveBeenCalledTimes(1);

    // Zoom in via click -> ZoomRetinaTileOverlay takes over full-sensor rendering!
    fireEvent.click(screen.getByTestId("inbox-stage-viewport"));

    // Flush useFullResZoomUrl 100ms debounce + async full-res & Retina tile load
    await act(async () => {
      vi.advanceTimersByTime(120);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(tileCanvas.getAttribute("data-tile-ready")).toBe("true");

    // Perf P1-1: LivePhotoCanvas did NOT re-upload fullResUrl when Retina tile is eligible!
    expect(liveRenderer.setImage).toHaveBeenCalledTimes(1);

    liveRenderer.render.mockClear();
    tileRenderer.render.mockClear();

    // Advance 3 blink intervals (2100ms):
    // QA #1: LivePhotoCanvas performs 0 WebGL draws while covered by ZoomRetinaTileOverlay;
    // ZoomRetinaTileOverlay alone executes the 3 blink redraws!
    act(() => {
      vi.advanceTimersByTime(2100);
    });

    expect(liveRenderer.render).toHaveBeenCalledTimes(0);
    expect(tileRenderer.render).toHaveBeenCalledTimes(3);
    expect(tileCanvas.getAttribute("data-highlight-blink-phase")).toBe("off");
  });

  it("falls back to fullResUrl + LivePhotoCanvas blinking for rotated photos and avoids getBoundingClientRect during zoomed pointermove", async () => {
    vi.useFakeTimers();

    // Stub ResizeObserver so viewportBoxRef is cached on mount with 0 getBoundingClientRect calls
    const origRO = globalThis.ResizeObserver;
    class MockResizeObserver {
      private cb: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb;
      }
      observe(target: Element) {
        this.cb(
          [
            {
              target,
              borderBoxSize: [{ inlineSize: 1000, blockSize: 700 }],
              contentRect: { width: 976, height: 676 },
            } as unknown as ResizeObserverEntry,
          ],
          this as unknown as ResizeObserver
        );
      }
      unobserve() {}
      disconnect() {}
    }
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;

    try {
      const gbrSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
        width: 1000,
        height: 700,
        top: 0,
        left: 0,
        right: 1000,
        bottom: 700,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      });

      const mockBackend = {
        getPhotoFullResPreview: vi.fn().mockResolvedValue({
          dataUrl: "data:image/jpeg;base64,FULLRES_ROTATED==",
          width: 6000,
          height: 4000,
        }),
      } as unknown as BackendService;

      const rotatedPhoto = makePhoto("p-rotated", {
        edits: { ...DEFAULT_EDIT_SETTINGS, rotation: 90 },
      });

      render(
        <InboxStageCanvas
          activePhoto={rotatedPhoto}
          comparePartnerPhoto={null}
          compareMode={false}
          showBeforeExternal={false}
          highlightBlinkies={true}
          activeAssessment={null}
          isBestPick={false}
          partnerIsBestPick={false}
          hasPrev={false}
          hasNext={true}
          ensurePreview={() => {}}
          backend={mockBackend}
          onNavigate={() => {}}
          onSwipeKeep={() => {}}
          onSwipeDiscard={() => {}}
        />
      );

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      const vp = screen.getByTestId("inbox-stage-viewport");
      const liveCanvas = screen.getByTestId("inbox-canvas") as HTMLCanvasElement;
      const liveRenderer = getRendererInstances().find((r) => r.canvas === liveCanvas)!;

      // Zoom in -> rotated photo is ineligible for Retina tile, so LivePhotoCanvas uploads fullResUrl
      fireEvent.click(vp);
      await act(async () => {
        vi.advanceTimersByTime(120);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(loadCachedPreviewImage).toHaveBeenCalledWith(
        "data:image/jpeg;base64,FULLRES_ROTATED==",
        { computeHistogram: false }
      );
      expect(liveRenderer.setImage.mock.calls.length).toBeGreaterThanOrEqual(2);

      // Mouse drag pan across multiple pointermove events -> 0 getBoundingClientRect calls!
      const downEv = new MouseEvent("pointerdown", {
        bubbles: true,
        cancelable: true,
        clientX: 400,
        clientY: 350,
        button: 0,
      });
      Object.defineProperty(downEv, "pointerType", { value: "mouse" });
      Object.defineProperty(downEv, "pointerId", { value: 1 });
      fireEvent(vp, downEv);

      for (let step = 1; step <= 5; step++) {
        const moveEv = new MouseEvent("pointermove", {
          bubbles: true,
          cancelable: true,
          clientX: 400 + step * 10,
          clientY: 350 + step * 8,
          button: 0,
        });
        Object.defineProperty(moveEv, "pointerType", { value: "mouse" });
        Object.defineProperty(moveEv, "pointerId", { value: 1 });
        fireEvent(vp, moveEv);
      }

      const upEv = new MouseEvent("pointerup", {
        bubbles: true,
        cancelable: true,
        clientX: 450,
        clientY: 390,
        button: 0,
      });
      Object.defineProperty(upEv, "pointerType", { value: "mouse" });
      Object.defineProperty(upEv, "pointerId", { value: 1 });
      fireEvent(vp, upEv);

      expect(gbrSpy).not.toHaveBeenCalled();

      // Rotated photo continues blinking on LivePhotoCanvas after pan ends
      liveRenderer.render.mockClear();
      act(() => {
        vi.advanceTimersByTime(1350);
      });
      expect(liveRenderer.render).toHaveBeenCalledTimes(2);
    } finally {
      globalThis.ResizeObserver = origRO;
    }
  });
});
