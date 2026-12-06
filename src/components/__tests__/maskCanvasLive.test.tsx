import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
  MaskCanvasOverlay,
  computeLinearAngleDeg,
  computeRadialFeatherFromPoint,
  computeRadialFeatherRingScale,
  snapLinearPoint45,
} from "../MaskCanvasOverlay";
import {
  clampDetailLoupeCenter,
  clampPanOffset,
  clampSplitPosition,
  clampZoom,
  computeNextBeforeAfterMode,
  computeNextSpotDefaults,
  computeNextZoomToggle,
  reconcileActiveMaskId,
  reconcileActiveSpotId,
  resolveReferencePhotoId,
  toggleSetMember,
} from "../../store/viewportToolHelpers";
import { DEFAULT_SPOT_TOOL_DEFAULTS } from "../../store/storeTypes";
import { createDefaultMaskLayer } from "../../types/darkknight";
import type { MaskLayer } from "../../types/darkknight";
import { MaskRangeControls } from "../MaskRangeControls";
import { resetBrushToolSettings } from "../brushPaintHelper";

const mockUpdateMask = vi.fn();
const mockSetIsMaskDragging = vi.fn();

const originalPointerEvent = globalThis.PointerEvent;

beforeAll(() => {
  if (typeof globalThis.PointerEvent === "undefined") {
    class PolyfillPointerEvent extends MouseEvent {
      readonly pointerId: number;
      readonly pointerType: string;
      constructor(type: string, init: PointerEventInit = {}) {
        super(type, init);
        this.pointerId = init.pointerId ?? 1;
        this.pointerType = init.pointerType ?? "mouse";
      }
    }
    (globalThis as unknown as { PointerEvent: typeof PointerEvent }).PointerEvent =
      PolyfillPointerEvent as unknown as typeof PointerEvent;
  }
});

afterAll(() => {
  if (originalPointerEvent === undefined) {
    delete (globalThis as unknown as { PointerEvent?: typeof PointerEvent }).PointerEvent;
  } else {
    globalThis.PointerEvent = originalPointerEvent;
  }
});

afterEach(cleanup);

vi.mock("../../store/useDarkKnightStore", () => ({
  useDevelop: () => ({
    updateMask: mockUpdateMask,
  }),
  useViewport: () => ({
    showMaskOverlay: false,
    setIsMaskDragging: mockSetIsMaskDragging,
  }),
}));

function mockOverlayBounds(
  overlay: HTMLElement,
  width = 600,
  height = 400
): void {
  vi.spyOn(overlay, "getBoundingClientRect").mockReturnValue({
    left: 0,
    top: 0,
    right: width,
    bottom: height,
    width,
    height,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  } as DOMRect);
}

describe("viewportToolHelpers — pure clamping & reconciliation", () => {
  it("clamps splitPosition, zoomLevel, panOffset, and detailLoupeCenter safely", () => {
    expect(clampSplitPosition(0.01)).toBe(0.05);
    expect(clampSplitPosition(0.99)).toBe(0.95);
    expect(clampSplitPosition(0.42)).toBe(0.42);
    expect(clampSplitPosition(Number.NaN)).toBe(0.5);

    expect(clampZoom("fit")).toBe("fit");
    expect(clampZoom(0.5)).toBe(0.5);
    expect(clampZoom(1)).toBe(1);
    expect(clampZoom(2)).toBe(2);
    expect(clampZoom(1.8)).toBe(1.8);
    expect(clampZoom(4.5)).toBe(4.5);
    expect(clampZoom(8)).toBe(8);
    expect(clampZoom(14)).toBe(8);
    expect(clampZoom(0.2)).toBe(0.5);
    expect(clampZoom(Number.POSITIVE_INFINITY)).toBe("fit");
    expect(computeNextZoomToggle("fit")).toBe(1);
    expect(computeNextZoomToggle(1)).toBe("fit");
    expect(computeNextZoomToggle(2)).toBe("fit");

    expect(clampPanOffset({ x: 14.6, y: -22.3 })).toEqual({ x: 15, y: -22 });
    expect(clampPanOffset({ x: 500, y: -900 }, 300, 200)).toEqual({
      x: 300,
      y: -200,
    });
    expect(clampPanOffset({ x: Number.NaN, y: Number.POSITIVE_INFINITY })).toEqual({
      x: 0,
      y: 0,
    });

    expect(clampDetailLoupeCenter({ x: -0.5, y: 1.4 })).toEqual({ x: 0, y: 1 });
    expect(clampDetailLoupeCenter({ x: Number.NaN, y: 0.25 })).toEqual({
      x: 0.5,
      y: 0.25,
    });
  });

  it("sanitizes spot tool defaults and reconciles active mask/spot IDs", () => {
    const nextSpot = computeNextSpotDefaults(DEFAULT_SPOT_TOOL_DEFAULTS, {
      mode: "clone",
      radius: 0.9,
      feather: -20,
      opacity: 0,
    });
    expect(nextSpot).toEqual({
      mode: "clone",
      radius: 0.15,
      feather: 0,
      opacity: 1,
    });

    const masks = [{ id: "m1" }, { id: "m2" }, { id: "m3" }];
    expect(reconcileActiveMaskId("m2", masks, "first")).toBe("m2");
    expect(reconcileActiveMaskId("missing", masks, "first")).toBe("m1");
    expect(reconcileActiveMaskId("missing", masks, "last")).toBe("m3");
    expect(reconcileActiveMaskId("m1", [], "first")).toBeNull();

    const spots = [{ id: "s1" }, { id: "s2" }];
    expect(reconcileActiveSpotId("s1", spots, "last")).toBe("s1");
    expect(reconcileActiveSpotId("gone", spots, "first")).toBe("s1");
    expect(reconcileActiveSpotId("gone", spots, "last")).toBe("s2");
    expect(reconcileActiveSpotId(null, [], "first")).toBeNull();
  });

  it("resolves reference photo ID, toggles before/after modes, and toggles sets immutably", () => {
    expect(
      resolveReferencePhotoId("p2", "p1", ["p1", "p2", "p3"], (id) => id === "p2")
    ).toBe("p2");
    expect(
      resolveReferencePhotoId("gone", "p1", ["p1", "p2", "p3"], () => false)
    ).toBe("p2");
    expect(
      resolveReferencePhotoId(null, "p1", ["p1"], () => false)
    ).toBe("p1");

    expect(computeNextBeforeAfterMode("off", "before")).toBe("before");
    expect(computeNextBeforeAfterMode("before", "before")).toBe("off");
    expect(computeNextBeforeAfterMode("before", "split")).toBe("split");
    expect(computeNextBeforeAfterMode("split", "split")).toBe("off");

    const base = new Set(["basic"]);
    const added = toggleSetMember(base, "hsl");
    expect(added.has("basic")).toBe(true);
    expect(added.has("hsl")).toBe(true);
    expect(base.has("hsl")).toBe(false);
    const removed = toggleSetMember(added, "basic");
    expect(removed.has("basic")).toBe(false);
    expect(removed.has("hsl")).toBe(true);
  });
});

describe("MaskCanvasOverlay — pure feather & 45° snap math", () => {
  it("maps elliptical radial distance cleanly to feather 0..100", () => {
    expect(computeRadialFeatherFromPoint(0.5, 0.5, 0.3, 0.25, 0.5, 0.5)).toBe(100);
    expect(computeRadialFeatherFromPoint(0.5, 0.5, 0.3, 0.25, 0.5, 0.375)).toBe(50);
    expect(computeRadialFeatherFromPoint(0.5, 0.5, 0.3, 0.25, 0.5, 0.25)).toBe(0);
    expect(computeRadialFeatherFromPoint(0.5, 0.5, 0.3, 0.25, 0.5, 0.1)).toBe(0);
    expect(computeRadialFeatherRingScale(50)).toBeCloseTo(0.5, 4);
    expect(computeRadialFeatherRingScale(100)).toBe(0.02);
    expect(computeRadialFeatherRingScale(0)).toBe(0.99);
  });

  it("snaps linear vectors to exact 45° increments", () => {
    const snapped45 = snapLinearPoint45(0.5, 0.5, 0.72, 0.68);
    expect(computeLinearAngleDeg(0.5, 0.5, snapped45.x, snapped45.y)).toBe(45);

    const snapped90 = snapLinearPoint45(0.5, 0.2, 0.53, 0.7);
    expect(computeLinearAngleDeg(0.5, 0.2, snapped90.x, snapped90.y)).toBe(90);

    const snapped0 = snapLinearPoint45(0.2, 0.5, 0.7, 0.54);
    expect(computeLinearAngleDeg(0.2, 0.5, snapped0.x, snapped0.y)).toBe(0);
  });
});

describe("ARCH-033: MaskCanvasOverlay — Auto Overlay, Live Feather Ring & Shift Snap", () => {
  beforeEach(() => {
    mockUpdateMask.mockClear();
    mockSetIsMaskDragging.mockClear();
  });

  it("triggers onDragStateChange(true/false) and toggles mask-drag-hud on Linear handle drag & unmount", () => {
    const linearMask: MaskLayer = {
      ...createDefaultMaskLayer("linear", 1, "mask-linear-1"),
      startX: 0.5,
      startY: 0.2,
      endX: 0.5,
      endY: 0.7,
    };
    const onDragStateChange = vi.fn();

    const { unmount } = render(
      <MaskCanvasOverlay
        mask={linearMask}
        onDragStateChange={onDragStateChange}
      />
    );

    const overlay = screen.getByTestId("mask-canvas-overlay");
    mockOverlayBounds(overlay, 600, 400);

    expect(screen.queryByTestId("mask-drag-hud")).toBeNull();
    expect(screen.getByTestId("mask-handle-start")).toBeTruthy();
    expect(screen.getByTestId("mask-handle-end")).toBeTruthy();

    const startHandle = screen.getByTestId("mask-handle-start");
    fireEvent.pointerDown(startHandle, { button: 0, clientX: 300, clientY: 80 });

    expect(onDragStateChange).toHaveBeenCalledTimes(1);
    expect(onDragStateChange).toHaveBeenLastCalledWith(true);
    expect(screen.getByTestId("mask-drag-hud").textContent).toContain("Angle 90°");

    fireEvent.pointerUp(window, { clientX: 300, clientY: 120 });

    expect(onDragStateChange).toHaveBeenCalledTimes(2);
    expect(onDragStateChange).toHaveBeenLastCalledWith(false);
    expect(screen.queryByTestId("mask-drag-hud")).toBeNull();

    // Start a second drag and unmount mid-drag -> must still call onDragStateChange(false)
    fireEvent.pointerDown(startHandle, { button: 0, clientX: 300, clientY: 80 });
    expect(onDragStateChange).toHaveBeenLastCalledWith(true);
    unmount();
    expect(onDragStateChange).toHaveBeenLastCalledWith(false);
  });

  it("drags mask-radial-feather-handle live, displays Feather N% in HUD, and commits Adjust Mask Feather on release", () => {
    const radialMask: MaskLayer = {
      ...createDefaultMaskLayer("radial", 1, "mask-radial-1"),
      centerX: 0.5,
      centerY: 0.5,
      radiusX: 0.3,
      radiusY: 0.25,
      feather: 50,
    };
    const onDragStateChange = vi.fn();

    render(
      <MaskCanvasOverlay
        mask={radialMask}
        onDragStateChange={onDragStateChange}
      />
    );

    const overlay = screen.getByTestId("mask-canvas-overlay");
    mockOverlayBounds(overlay, 600, 400);

    // Existing Sprint 5 handles remain intact alongside the new feather handle
    expect(screen.getByTestId("mask-handle-center")).toBeTruthy();
    expect(screen.getByTestId("mask-handle-radius-x")).toBeTruthy();
    expect(screen.getByTestId("mask-handle-radius-y")).toBeTruthy();
    const featherHandle = screen.getByTestId("mask-radial-feather-handle");
    expect(featherHandle).toBeTruthy();

    fireEvent.pointerDown(featherHandle, { button: 0, clientX: 300, clientY: 150 });
    expect(onDragStateChange).toHaveBeenLastCalledWith(true);
    expect(screen.getByTestId("mask-drag-hud").textContent).toContain("Feather 50%");

    // Drag inward to y = 180 on height 400 -> normY = 0.45 -> d = |0.45 - 0.5| / 0.25 = 0.2 -> feather = 80%
    fireEvent.pointerMove(window, { clientX: 300, clientY: 180 });
    expect(screen.getByTestId("mask-drag-hud").textContent).toContain("Feather 80%");
    expect(mockUpdateMask).toHaveBeenCalledWith(
      "mask-radial-1",
      { feather: 80 },
      false
    );

    // Drag outward to y = 125 on height 400 -> normY = 0.3125 -> d = 0.1875 / 0.25 = 0.75 -> feather = 25%
    fireEvent.pointerMove(window, { clientX: 300, clientY: 125 });
    expect(screen.getByTestId("mask-drag-hud").textContent).toContain("Feather 25%");
    expect(mockUpdateMask).toHaveBeenLastCalledWith(
      "mask-radial-1",
      { feather: 25 },
      false
    );

    fireEvent.pointerUp(window, { clientX: 300, clientY: 125 });
    expect(onDragStateChange).toHaveBeenLastCalledWith(false);
    expect(screen.queryByTestId("mask-drag-hud")).toBeNull();
    expect(mockUpdateMask).toHaveBeenLastCalledWith(
      "mask-radial-1",
      { feather: 25 },
      true,
      "Adjust Mask Feather"
    );
  });

  it("locks Radial drag to a perfect circle (radiusY === radiusX) when Shift is held", () => {
    const radialMask: MaskLayer = {
      ...createDefaultMaskLayer("radial", 1, "mask-radial-circle"),
      centerX: 0.5,
      centerY: 0.5,
      radiusX: 0.25,
      radiusY: 0.15,
      feather: 40,
    };

    render(<MaskCanvasOverlay mask={radialMask} />);
    const overlay = screen.getByTestId("mask-canvas-overlay");
    mockOverlayBounds(overlay, 600, 400);

    const rxHandle = screen.getByTestId("mask-handle-radius-x");
    fireEvent.pointerDown(rxHandle, { button: 0, clientX: 450, clientY: 200 });

    // Move to x = 480 / 600 = 0.80 -> radiusX = 0.30, Shift locks radiusY = 0.30
    fireEvent.pointerMove(window, {
      clientX: 480,
      clientY: 200,
      shiftKey: true,
    });

    const hudText = screen.getByTestId("mask-drag-hud").textContent ?? "";
    expect(hudText).toContain("Radius 30% × 30%");
    expect(hudText).toContain("Circle");

    const liveCall = mockUpdateMask.mock.calls.at(-1);
    expect(liveCall?.[0]).toBe("mask-radial-circle");
    expect(liveCall?.[1].radiusX).toBeCloseTo(0.3, 4);
    expect(liveCall?.[1].radiusY).toBeCloseTo(0.3, 4);
    expect(liveCall?.[2]).toBe(false);

    fireEvent.pointerUp(window, { clientX: 480, clientY: 200, shiftKey: true });
    const commitCall = mockUpdateMask.mock.calls.at(-1);
    expect(commitCall?.[1].radiusX).toBeCloseTo(commitCall?.[1].radiusY, 6);
    expect(commitCall?.[2]).toBe(true);
    expect(commitCall?.[3]).toBe("Adjust Radial Gradient");
  });

  it("snaps Linear gradient pin drag to exact 45° increments when Shift is held", () => {
    const linearMask: MaskLayer = {
      ...createDefaultMaskLayer("linear", 1, "mask-linear-snap"),
      startX: 0.5,
      startY: 0.5,
      endX: 0.5,
      endY: 0.8,
    };

    render(<MaskCanvasOverlay mask={linearMask} />);
    const overlay = screen.getByTestId("mask-canvas-overlay");
    mockOverlayBounds(overlay, 500, 500);

    const endHandle = screen.getByTestId("mask-handle-end");
    fireEvent.pointerDown(endHandle, { button: 0, clientX: 250, clientY: 400 });

    // Move to ~(0.74, 0.69) (~38° from center) with Shift held -> must snap cleanly to 45°
    fireEvent.pointerMove(window, {
      clientX: 370,
      clientY: 345,
      shiftKey: true,
    });

    const hudText = screen.getByTestId("mask-drag-hud").textContent ?? "";
    expect(hudText).toContain("Angle 45°");
    expect(hudText).toContain("Snapped");

    const livePatch = mockUpdateMask.mock.calls.at(-1)?.[1] as Partial<MaskLayer>;
    const snappedAngle = computeLinearAngleDeg(
      0.5,
      0.5,
      livePatch.endX ?? 0.5,
      livePatch.endY ?? 0.5
    );
    expect(snappedAngle).toBe(45);
    expect(snappedAngle % 45).toBe(0);

    fireEvent.pointerUp(window, { clientX: 370, clientY: 345, shiftKey: true });
    expect(screen.queryByTestId("mask-drag-hud")).toBeNull();
    expect(mockUpdateMask).toHaveBeenLastCalledWith(
      "mask-linear-snap",
      expect.objectContaining({ endX: livePatch.endX, endY: livePatch.endY }),
      true,
      "Adjust Linear Gradient"
    );
  });

  it("handles pointercancel cleanly, locks radial-ry Shift circle, and preserves luminance HUD", () => {
    const radialMask: MaskLayer = {
      ...createDefaultMaskLayer("radial", 1, "mask-radial-ry"),
      centerX: 0.5,
      centerY: 0.5,
      radiusX: 0.2,
      radiusY: 0.25,
    };
    const onDragStateChange = vi.fn();

    const { rerender } = render(
      <MaskCanvasOverlay mask={radialMask} onDragStateChange={onDragStateChange} />
    );
    const overlay = screen.getByTestId("mask-canvas-overlay");
    mockOverlayBounds(overlay, 500, 500);

    const ryHandle = screen.getByTestId("mask-handle-radius-y");
    fireEvent.pointerDown(ryHandle, { button: 0, clientX: 250, clientY: 375 });
    fireEvent.pointerMove(window, { clientX: 250, clientY: 425, shiftKey: true });
    const patch = mockUpdateMask.mock.calls.at(-1)?.[1] as Partial<MaskLayer>;
    expect(patch.radiusY).toBeCloseTo(0.35, 4);
    expect(patch.radiusX).toBeCloseTo(0.35, 4);

    fireEvent.pointerCancel(window, { clientX: 250, clientY: 425 });
    expect(onDragStateChange).toHaveBeenLastCalledWith(false);
    expect(screen.queryByTestId("mask-drag-hud")).toBeNull();

    const lumaMask = createDefaultMaskLayer("luminance", 1, "mask-luma-1");
    rerender(<MaskCanvasOverlay mask={lumaMask} />);
    expect(screen.getByTestId("mask-luminance-hud")).toBeTruthy();
  });

  it("v0.48.0: toggles Refine Brush on AI alphaMap masks and paints/erases refinement strokes live", () => {
    resetBrushToolSettings();
    const alphaMask: MaskLayer = {
      ...createDefaultMaskLayer("alphaMap", 1, "mask-ai-sky"),
      name: "Auto Sky",
      alphaMap: { width: 4, height: 4, data: "////////////////////AA==" },
      brushStrokes: [],
    };
    const onChangeGeometry = vi.fn();
    const onCommit = vi.fn();

    render(
      <>
        <MaskRangeControls
          activeMask={alphaMask}
          disabled={false}
          isColorPickerActive={false}
          onChangeGeometry={onChangeGeometry}
          onCommit={onCommit}
        />
        <MaskCanvasOverlay mask={alphaMask} />
      </>
    );

    const overlay = screen.getByTestId("mask-canvas-overlay");
    mockOverlayBounds(overlay, 400, 400);

    // Off by default for alphaMap so panning/inspection isn't interrupted
    expect(overlay.getAttribute("data-brush-mode")).toBe("off");
    expect(screen.queryByTestId("btn-brush-erase-toggle")).toBeNull();

    // Toggle Refine Brush ON -> paint mode active + brush toolbar visible
    fireEvent.click(screen.getByTestId("btn-alphamap-refine-brush"));
    expect(overlay.getAttribute("data-brush-mode")).toBe("paint");
    expect(screen.getByTestId("btn-brush-erase-toggle")).toBeTruthy();

    // Paint a stroke across the canvas -> commits brushStrokes on the alphaMap layer
    fireEvent.pointerDown(overlay, { button: 0, clientX: 80, clientY: 80 });
    fireEvent.pointerMove(window, { clientX: 200, clientY: 160 });
    fireEvent.pointerUp(window, { clientX: 200, clientY: 160 });
    const lastCall = mockUpdateMask.mock.calls.at(-1);
    expect(lastCall?.[0]).toBe("mask-ai-sky");
    expect(Array.isArray((lastCall?.[1] as MaskLayer).brushStrokes)).toBe(true);
    expect(((lastCall?.[1] as MaskLayer).brushStrokes ?? []).length).toBeGreaterThan(0);

    // Switch to Erase mode -> overlay switches to erase mode cleanly
    fireEvent.click(screen.getByTestId("btn-brush-erase-toggle"));
    expect(overlay.getAttribute("data-brush-mode")).toBe("erase");

    // Disable Refine Brush via toggle button -> returns to off cleanly with zero act warnings
    fireEvent.click(screen.getByTestId("btn-alphamap-refine-brush"));
    expect(overlay.getAttribute("data-brush-mode")).toBe("off");
    cleanup();
    resetBrushToolSettings();
  });
});
