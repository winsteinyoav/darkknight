/**
 * @vitest-environment jsdom
 */
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
  clampPanOffset,
  computeStageMaxPan,
  stageZoomToCssScale,
  useZoomPanViewport,
  type PanOffset,
  type StageZoomLevel,
  type ViewportBox,
} from "../useZoomPanViewport";
import { ZoomRetinaTileOverlay, computeRetinaTileGeometry } from "../ZoomRetinaTileOverlay";
import { loadCachedPreviewImage } from "../../engine/webglRenderer";
import { InboxStageCanvas } from "../InboxStageCanvas";
import { DEFAULT_EDIT_SETTINGS, type PhotoRecord } from "../../types/darkknight";

vi.mock("../../engine/webglRenderer", () => ({
  DevelopRenderer: class {
    setImage() {}
    render() {}
    dispose() {}
  },
  loadCachedPreviewImage: vi.fn().mockResolvedValue({ img: {}, sourceHistogram: undefined }),
}));

vi.mock("../../store/useDarkKnightStore", () => ({
  useMediaCache: () => ({
    getPreview: () => null,
    getThumbnail: () => null,
    subscribe: () => () => {},
  }),
}));

vi.mock("../../services/mediaCache", () => ({
  usePhotoPreview: () => null,
}));

function makePhoto(id: string, width = 6000, height = 4000): PhotoRecord {
  return {
    id,
    filePath: `/photos/${id}.jpg`,
    fileName: `${id}.jpg`,
    folderPath: "/photos",
    width,
    height,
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
  };
}

function assertPhotoStaysInViewport(
  zoom: StageZoomLevel,
  viewport: ViewportBox,
  fitted: ViewportBox,
  natW: number,
  natH: number
) {
  const scale = stageZoomToCssScale(zoom);
  const maxPan = computeStageMaxPan(zoom, viewport, fitted);
  const imgW = fitted.width * scale;
  const imgH = fitted.height * scale;

  const corners: PanOffset[] = [
    { x: maxPan.x, y: maxPan.y },
    { x: -maxPan.x, y: -maxPan.y },
    { x: maxPan.x, y: -maxPan.y },
    { x: -maxPan.x, y: maxPan.y },
  ];

  for (const pan of corners) {
    const imgLeft = (viewport.width - imgW) / 2 + pan.x;
    const imgRight = imgLeft + imgW;
    const imgTop = (viewport.height - imgH) / 2 + pan.y;
    const imgBottom = imgTop + imgH;

    // Photo edge must NEVER leave the viewport into black void!
    if (imgW > viewport.width) {
      expect(imgLeft).toBeLessThanOrEqual(12.5);
      expect(imgRight).toBeGreaterThanOrEqual(viewport.width - 12.5);
    } else {
      expect(maxPan.x).toBe(0);
      expect(imgLeft).toBeGreaterThanOrEqual(0);
      expect(imgRight).toBeLessThanOrEqual(viewport.width);
    }

    if (imgH > viewport.height) {
      expect(imgTop).toBeLessThanOrEqual(12.5);
      expect(imgBottom).toBeGreaterThanOrEqual(viewport.height - 12.5);
    } else {
      expect(maxPan.y).toBe(0);
      expect(imgTop).toBeGreaterThanOrEqual(0);
      expect(imgBottom).toBeLessThanOrEqual(viewport.height);
    }

    // Retina tile geometry must remain valid (never null) at every clamped corner
    const geom = computeRetinaTileGeometry({
      viewport,
      fitted,
      scale,
      pan,
      natW,
      natH,
    });
    expect(geom).not.toBeNull();
    expect(geom!.dstW).toBeGreaterThan(Math.min(viewport.width, imgW) - 25);
    expect(geom!.dstH).toBeGreaterThan(Math.min(viewport.height, imgH) - 25);
  }
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("v0.78.1 S1-1: computeStageMaxPan & computeRetinaTileGeometry bounds", () => {
  it("keeps landscape 3:2 photo inside mobile 375x667 viewport at 2x, 4x, and 16x", () => {
    const viewport: ViewportBox = { width: 375, height: 667 };
    const fitted: ViewportBox = { width: 363, height: 242 }; // 3:2 inside 375x667 with 12px pad

    // At 2x (zoom = 1): 726x484 -> fits vertically (484 < 667), so maxPanY MUST be 0
    const pan2x = computeStageMaxPan(1, viewport, fitted);
    expect(pan2x.y).toBe(0);
    expect(pan2x.x).toBeGreaterThan(170);
    expect(pan2x.x).toBeLessThanOrEqual(190);
    assertPhotoStaysInViewport(1, viewport, fitted, 6000, 4000);

    // At 4x (zoom = 2): 1452x968 -> overflows both axes cleanly
    assertPhotoStaysInViewport(2, viewport, fitted, 6000, 4000);

    // At 16x (zoom = 8): 5808x3872 -> old formula allowed ~5050px vertical void drag; new stays <= 1615px
    const pan16x = computeStageMaxPan(8, viewport, fitted);
    expect(pan16x.y).toBeLessThanOrEqual(1620);
    expect(pan16x.x).toBeLessThanOrEqual(2735);
    assertPhotoStaysInViewport(8, viewport, fitted, 6000, 4000);
  });

  it("keeps portrait 2:3 photo inside desktop 1280x800 viewport at 2x, 4x, and 16x", () => {
    const viewport: ViewportBox = { width: 1000, height: 700 };
    const fitted: ViewportBox = { width: (676 * 2) / 3, height: 676 }; // ~450.67x676

    // At 2x (zoom = 1): ~901x1352 -> fits horizontally (901 < 1000), so maxPanX MUST be 0
    const pan2x = computeStageMaxPan(1, viewport, fitted);
    expect(pan2x.x).toBe(0);
    expect(pan2x.y).toBeGreaterThan(320);
    expect(pan2x.y).toBeLessThanOrEqual(345);
    assertPhotoStaysInViewport(1, viewport, fitted, 4000, 6000);

    // At 4x (zoom = 2) and 16x (zoom = 8)
    assertPhotoStaysInViewport(2, viewport, fitted, 4000, 6000);
    const pan16x = computeStageMaxPan(8, viewport, fitted);
    expect(pan16x.x).toBeLessThanOrEqual(3125); // old formula allowed ~7548px horizontal void!
    assertPhotoStaysInViewport(8, viewport, fitted, 4000, 6000);
  });

  it("preserves generous 4x pan room on 390x844 mobile viewport for pinch + handoff pan", () => {
    const viewport: ViewportBox = { width: 390, height: 725 };
    const fitted: ViewportBox = { width: 378, height: 252 };
    const pan4x = computeStageMaxPan(2, viewport, fitted);
    expect(pan4x.x).toBeGreaterThan(550);
    expect(pan4x.y).toBeGreaterThan(140);
    const clamped = clampPanOffset({ x: -30, y: 20 }, 2, viewport, fitted);
    expect(clamped).toEqual({ x: -30, y: 20 });
  });

  it("falls back cleanly to (scale - 1) * viewport / 2 with zero +48 void overflow when fittedBox is null", () => {
    const viewport: ViewportBox = { width: 400, height: 600 };
    // scale = 2 (zoom = 1): (2 - 1) * 400 / 2 = 200, (2 - 1) * 600 / 2 = 300
    expect(computeStageMaxPan(1, viewport, null)).toEqual({ x: 200, y: 300 });
    // Low zoom scale = 1.08 (zoom = 0.54): no artificial 160px floor or +48px overflow
    expect(computeStageMaxPan(0.54, viewport, null)).toEqual({ x: 16, y: 24 });
    expect(computeStageMaxPan("fit", viewport, null)).toEqual({ x: 0, y: 0 });
  });

  it("returns null from computeRetinaTileGeometry when an unclamped pan moves the photo completely off-screen", () => {
    const offScreen = computeRetinaTileGeometry({
      viewport: { width: 375, height: 667 },
      fitted: { width: 363, height: 242 },
      scale: 16,
      pan: { x: 0, y: 5050 },
      natW: 6000,
      natH: 4000,
    });
    expect(offScreen).toBeNull();
  });
});

describe("v0.78.1 S1-2: Zero-flash synchronous zoom/pan reset on photo switch", () => {
  it("synchronously returns fit zoom and zero pan on the VERY FIRST render frame after activePhotoId changes", () => {
    const observedRenders: Array<{
      photoId: string;
      zoom: StageZoomLevel;
      pan: PanOffset;
      isPhotoSwitching: boolean;
    }> = [];

    let api: ReturnType<typeof useZoomPanViewport> | null = null;

    const Harness: React.FC<{ photoId: string }> = ({ photoId }) => {
      const vpRef = React.useRef<HTMLDivElement | null>(null);
      const state = useZoomPanViewport("fit", vpRef, {
        activePhotoId: photoId,
        getFittedBox: () => ({ width: 450, height: 676 }),
      });
      api = state;
      observedRenders.push({
        photoId,
        zoom: state.zoom,
        pan: state.pan,
        isPhotoSwitching: state.isPhotoSwitching,
      });
      return React.createElement("div", { ref: vpRef, "data-testid": "harness" });
    };

    const { rerender } = render(React.createElement(Harness, { photoId: "photo-a" }));
    const harnessEl = screen.getByTestId("harness");
    vi.spyOn(harnessEl, "getBoundingClientRect").mockReturnValue({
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

    // Zoom Photo A to 2x and attempt horizontal pan (portrait fits horizontally -> clamped to x=0!)
    act(() => {
      api!.setZoomAndPan(1, { x: 250, y: 120 });
    });
    expect(api!.zoom).toBe(1);
    expect(api!.pan).toEqual({ x: 0, y: 120 });

    // Zoom Photo A to 4x and pan both axes
    act(() => {
      api!.setZoomAndPan(2, { x: 180, y: -140 });
    });
    expect(api!.zoom).toBe(2);
    expect(api!.pan).toEqual({ x: 180, y: -140 });

    observedRenders.length = 0;

    // Switch to Photo B -> VERY FIRST render frame MUST already be fit & {0,0} with transition suppressed!
    rerender(React.createElement(Harness, { photoId: "photo-b" }));

    expect(observedRenders.length).toBeGreaterThanOrEqual(1);
    expect(observedRenders[0]).toEqual({
      photoId: "photo-b",
      zoom: "fit",
      pan: { x: 0, y: 0 },
      isPhotoSwitching: true,
    });
    expect(api!.zoom).toBe("fit");
    expect(api!.pan).toEqual({ x: 0, y: 0 });
  });

  it("hides ZoomRetinaTileOverlay on the very first render frame on photo switch and clears stale tile on !geom", async () => {
    const fakeImg = { naturalWidth: 6000, naturalHeight: 4000, width: 6000, height: 4000 };
    vi.mocked(loadCachedPreviewImage).mockResolvedValue({
      img: fakeImg as unknown as HTMLImageElement,
      sourceHistogram: null,
    });
    const fakeCtx = {
      imageSmoothingEnabled: true,
      imageSmoothingQuality: "high",
      clearRect: vi.fn(),
      drawImage: vi.fn(),
    };
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
      fakeCtx as unknown as CanvasRenderingContext2D
    );

    const pA = makePhoto("photo-a", 6000, 4000);
    const pB = makePhoto("photo-b", 6000, 4000);

    const { rerender } = render(
      React.createElement(ZoomRetinaTileOverlay, {
        photo: pA,
        fullResUrl: "data:image/jpeg;base64,AAA=",
        showBefore: false,
        zoom: 2,
        pan: { x: 0, y: 0 },
        isInteracting: false,
        viewportBox: { width: 390, height: 725 },
        fittedBox: { width: 378, height: 252 },
      })
    );

    // Wait for async tile load & GPU render to complete for Photo A
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const tileCanvas = screen.getByTestId("inbox-retina-tile-canvas") as HTMLCanvasElement;
    expect(tileCanvas.getAttribute("data-tile-ready")).toBe("true");
    expect(tileCanvas.style.opacity).toBe("1");

    // 1) Switch to Photo B (even while zoomed & before Photo B finishes decoding):
    //    tile MUST immediately hide (opacity: 0, data-tile-ready="false")!
    let resolveB!: (v: { img: HTMLImageElement; sourceHistogram: null }) => void;
    vi.mocked(loadCachedPreviewImage).mockReturnValueOnce(
      new Promise((res) => {
        resolveB = res;
      })
    );
    rerender(
      React.createElement(ZoomRetinaTileOverlay, {
        photo: pB,
        fullResUrl: "data:image/jpeg;base64,BBB=",
        showBefore: false,
        zoom: 2,
        pan: { x: 0, y: 0 },
        isInteracting: false,
        viewportBox: { width: 390, height: 725 },
        fittedBox: { width: 378, height: 252 },
      })
    );
    expect(tileCanvas.getAttribute("data-tile-ready")).toBe("false");
    expect(tileCanvas.style.opacity).toBe("0");

    // Finish Photo B render so tile is ready again
    await act(async () => {
      resolveB({ img: fakeImg as unknown as HTMLImageElement, sourceHistogram: null });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(tileCanvas.getAttribute("data-tile-ready")).toBe("true");
    expect(tileCanvas.style.opacity).toBe("1");

    // 2) Force !geom (out-of-bounds pan): stale tile MUST explicitly hide instead of freezing on screen
    rerender(
      React.createElement(ZoomRetinaTileOverlay, {
        photo: pB,
        fullResUrl: "data:image/jpeg;base64,BBB=",
        showBefore: false,
        zoom: 8,
        pan: { x: 0, y: 99999 },
        isInteracting: false,
        viewportBox: { width: 390, height: 725 },
        fittedBox: { width: 378, height: 252 },
      })
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(tileCanvas.getAttribute("data-tile-ready")).toBe("false");
    expect(tileCanvas.style.opacity).toBe("0");
  });
});

describe("v0.78.1 S1-4 & v0.78.7: Non-passive wheel listener, clean stage (zero visible nav arrows), and invisible edge-tap", () => {
  it("attaches native wheel listener with { passive: false }, prevents default on ctrl+wheel, renders zero visible nav arrows/edge hints, and preserves touch edge-tap navigation", () => {
    const addListenerSpy = vi.spyOn(HTMLElement.prototype, "addEventListener");
    const onNavigate = vi.fn();
    const p1 = makePhoto("p1", 6000, 4000);
    const p2 = makePhoto("p2", 6000, 4000);

    const { rerender } = render(
      React.createElement(InboxStageCanvas, {
        activePhoto: p1,
        showBeforeExternal: false,
        activeAssessment: null,
        hasPrev: true,
        hasNext: true,
        ensurePreview: () => {},
        onNavigate,
        onSwipeKeep: () => {},
        onSwipeDiscard: () => {},
      })
    );

    const vp = screen.getByTestId("inbox-stage-viewport");
    vi.spyOn(vp, "getBoundingClientRect").mockReturnValue({
      width: 400,
      height: 700,
      top: 0,
      left: 0,
      right: 400,
      bottom: 700,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    const wheelCall = addListenerSpy.mock.calls.find(
      ([type, , opts]) =>
        type === "wheel" &&
        typeof opts === "object" &&
        opts !== null &&
        (opts as AddEventListenerOptions).passive === false
    );
    expect(wheelCall).toBeTruthy();

    // v0.78.7: Zero visible prev/next buttons or mobile edge-hint chevrons on Review stage
    expect(screen.queryByTestId("btn-inbox-prev")).toBeNull();
    expect(screen.queryByTestId("btn-inbox-next")).toBeNull();
    expect(screen.queryByTestId("inbox-edge-hint-left")).toBeNull();
    expect(screen.queryByTestId("inbox-edge-hint-right")).toBeNull();

    // Invisible touch edge-tap on left (x=20) and right (x=380) edges still triggers onNavigate(-1) / onNavigate(1)
    const dispatchTouchPointer = (
      type: "pointerdown" | "pointerup",
      pointerId: number,
      clientX: number,
      clientY: number
    ) => {
      const ev = new MouseEvent(type, { bubbles: true, cancelable: true, clientX, clientY });
      Object.defineProperty(ev, "pointerType", { value: "touch" });
      Object.defineProperty(ev, "pointerId", { value: pointerId });
      Object.defineProperty(ev, "isPrimary", { value: true });
      fireEvent(vp, ev);
    };

    dispatchTouchPointer("pointerdown", 1, 20, 350);
    dispatchTouchPointer("pointerup", 1, 20, 350);
    expect(onNavigate).toHaveBeenCalledWith(-1);

    dispatchTouchPointer("pointerdown", 2, 380, 350);
    dispatchTouchPointer("pointerup", 2, 380, 350);
    expect(onNavigate).toHaveBeenCalledWith(1);

    // Dispatch native ctrl+wheel zoom-in -> must call preventDefault() and enter zoomed state
    const wheelEv = new WheelEvent("wheel", {
      deltaY: -120,
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      vp.dispatchEvent(wheelEv);
    });
    expect(wheelEv.defaultPrevented).toBe(true);
    expect(screen.getByTestId("inbox-zoom-pill")).toBeTruthy();

    // Still zero visible prev/next arrows while zoomed
    expect(screen.queryByTestId("btn-inbox-prev")).toBeNull();
    expect(screen.queryByTestId("btn-inbox-next")).toBeNull();
    expect(screen.queryByTestId("inbox-edge-hint-left")).toBeNull();
    expect(screen.queryByTestId("inbox-edge-hint-right")).toBeNull();

    // Switching to Photo 2 while zoomed immediately hides zoom pill and keeps Retina tile hidden
    rerender(
      React.createElement(InboxStageCanvas, {
        activePhoto: p2,
        showBeforeExternal: false,
        activeAssessment: null,
        hasPrev: true,
        hasNext: false,
        ensurePreview: () => {},
        onNavigate,
        onSwipeKeep: () => {},
        onSwipeDiscard: () => {},
      })
    );
    expect(screen.queryByTestId("inbox-zoom-pill")).toBeNull();
    expect(screen.getByTestId("inbox-retina-tile-canvas").getAttribute("data-tile-ready")).toBe(
      "false"
    );
    expect(screen.queryByTestId("btn-inbox-prev")).toBeNull();
    expect(screen.queryByTestId("btn-inbox-next")).toBeNull();
    expect(screen.queryByTestId("inbox-edge-hint-left")).toBeNull();
    expect(screen.queryByTestId("inbox-edge-hint-right")).toBeNull();
  });
});
