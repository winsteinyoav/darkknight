/**
 * @vitest-environment jsdom
 */
import React, { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
  clearPendingNativeShare,
  deliverBrowserExport,
  getPendingNativeShare,
  retryPendingNativeShare,
} from "../backend/mobileShareExport";
import { useTouchPinchPan } from "../../components/useTouchPinchPan";
import { PrecisionSlider } from "../../components/PrecisionSlider";
import { CommandPaletteModal } from "../../components/CommandPaletteModal";
import {
  MobileDevelopSheet,
  MobileDevelopTab,
  MobileSheetHeight,
} from "../../components/MobileDevelopSheet";

const origCreateObjectUrl = URL.createObjectURL;

afterEach(() => {
  cleanup();
  clearPendingNativeShare();
  Object.defineProperty(URL, "createObjectURL", {
    value: origCreateObjectUrl,
    configurable: true,
    writable: true,
  });
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("v0.65.0 Mobile Share Export (Web Share API + iOS Activation Recovery)", () => {
  it("shares image File via navigator.share on mobile when supported", async () => {
    const shareSpy = vi.fn().mockResolvedValue(undefined);
    const canShareSpy = vi.fn().mockReturnValue(true);
    Object.defineProperty(navigator, "share", { value: shareSpy, configurable: true });
    Object.defineProperty(navigator, "canShare", { value: canShareSpy, configurable: true });

    const blob = new Blob([new Uint8Array([0xff, 0xd8, 0xff])], { type: "image/jpeg" });
    const outcome = await deliverBrowserExport(blob, "sunset.jpg", true);

    expect(outcome).toBe("shared");
    expect(shareSpy).toHaveBeenCalledTimes(1);
    const arg = shareSpy.mock.calls[0][0] as { files: File[]; title: string };
    expect(arg.files[0].name).toBe("sunset.jpg");
    expect(arg.files[0].type).toBe("image/jpeg");
    expect(getPendingNativeShare()).toBeNull();
  });

  it("treats AbortError as silent cancellation without fallback download", async () => {
    const abortErr = Object.assign(new Error("User cancelled"), { name: "AbortError" });
    Object.defineProperty(navigator, "share", {
      value: vi.fn().mockRejectedValue(abortErr),
      configurable: true,
    });
    Object.defineProperty(navigator, "canShare", {
      value: vi.fn().mockReturnValue(true),
      configurable: true,
    });

    const createUrlSpy = vi.fn(() => "blob:mock");
    Object.defineProperty(URL, "createObjectURL", {
      value: createUrlSpy,
      configurable: true,
    });
    const blob = new Blob([new Uint8Array([1, 2, 3])], { type: "image/jpeg" });
    const outcome = await deliverBrowserExport(blob, "cancel.jpg", true);

    expect(outcome).toBe("cancelled");
    expect(createUrlSpy).not.toHaveBeenCalled();
    expect(getPendingNativeShare()).toBeNull();
  });

  it("surfaces pending share on NotAllowedError and retries cleanly on fresh tap", async () => {
    const notAllowed = Object.assign(new Error("Gesture expired"), {
      name: "NotAllowedError",
    });
    const shareSpy = vi
      .fn()
      .mockRejectedValueOnce(notAllowed)
      .mockResolvedValueOnce(undefined);
    Object.defineProperty(navigator, "share", { value: shareSpy, configurable: true });
    Object.defineProperty(navigator, "canShare", {
      value: vi.fn().mockReturnValue(true),
      configurable: true,
    });

    const blob = new Blob([new Uint8Array([1, 2, 3])], { type: "image/jpeg" });
    const first = await deliverBrowserExport(blob, "raw_slow.jpg", true);
    expect(first).toBe("needs-user-gesture");
    expect(getPendingNativeShare()?.fileName).toBe("raw_slow.jpg");

    const retry = await retryPendingNativeShare();
    expect(retry).toBe("shared");
    expect(getPendingNativeShare()).toBeNull();
    expect(shareSpy).toHaveBeenCalledTimes(2);
  });

  it("falls back to download when preferShare is false (desktop)", async () => {
    const shareSpy = vi.fn();
    Object.defineProperty(navigator, "share", { value: shareSpy, configurable: true });
    Object.defineProperty(navigator, "canShare", {
      value: vi.fn().mockReturnValue(true),
      configurable: true,
    });
    const blob = new Blob([new Uint8Array([1, 2])], { type: "image/jpeg" });
    const outcome = await deliverBrowserExport(blob, "desktop.jpg", false);
    expect(outcome).toBe("downloaded");
    expect(shareSpy).not.toHaveBeenCalled();
  });
});

describe("v0.65.0 Touch Press-and-Hold Before/After, Slider Reset & Sheet UX", () => {
  it("activates press-and-hold Before/After after 260ms stationary touch and cancels on movement", () => {
    vi.useFakeTimers();
    const onHold = vi.fn();
    const onSwipe = vi.fn();
    const onToggleZoom = vi.fn();

    const Harness: React.FC = () => {
      const g = useTouchPinchPan({
        enabled: true,
        isZoomed: false,
        zoomLevel: "fit",
        panOffset: { x: 0, y: 0 },
        setZoomLevel: vi.fn(),
        setPanOffset: vi.fn(),
        toggleZoomFit100: onToggleZoom,
        onSwipeNavigate: onSwipe,
        onHoldPreviewChange: onHold,
      });
      return (
        <div
          data-testid="touch-stage"
          onPointerDown={g.onTouchPointerDown}
          onPointerMove={g.onTouchPointerMove}
          onPointerUp={g.onTouchPointerUpOrCancel}
          onPointerCancel={g.onTouchPointerUpOrCancel}
        />
      );
    };

    render(<Harness />);
    const stage = screen.getByTestId("touch-stage");

    const dispatchTouchPointer = (
      type: "pointerdown" | "pointermove" | "pointerup",
      pointerId: number,
      clientX: number,
      clientY: number
    ) => {
      const ev = new Event(type, { bubbles: true, cancelable: true });
      Object.assign(ev, { pointerId, pointerType: "touch", clientX, clientY });
      fireEvent(stage, ev);
    };

    // Stationary hold >= 260ms activates Before preview, then releases on pointerup
    dispatchTouchPointer("pointerdown", 1, 100, 100);
    act(() => {
      vi.advanceTimersByTime(280);
    });
    expect(onHold).toHaveBeenCalledWith(true);
    dispatchTouchPointer("pointerup", 1, 100, 100);
    expect(onHold).toHaveBeenCalledWith(false);
    expect(onToggleZoom).not.toHaveBeenCalled();

    // Fast horizontal swipe cancels hold timer and navigates instead
    onHold.mockClear();
    dispatchTouchPointer("pointerdown", 2, 220, 100);
    dispatchTouchPointer("pointermove", 2, 120, 102);
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(onHold).not.toHaveBeenCalled();
    dispatchTouchPointer("pointerup", 2, 120, 102);
    expect(onSwipe).toHaveBeenCalledWith(1);
  });

  it("renders single-tap reset button on modified PrecisionSlider and triggers onReset", () => {
    const onReset = vi.fn();
    render(
      <PrecisionSlider
        sliderKey="exposure"
        label="Exposure"
        value={1.25}
        defaultValue={0}
        min={-5}
        max={5}
        step={0.05}
        onChange={vi.fn()}
        onReset={onReset}
      />
    );
    const resetBtn = screen.getByTestId("slider-reset-exposure");
    fireEvent.click(resetBtn);
    expect(onReset).toHaveBeenCalledTimes(1);
  });

  it("renders MobileDevelopSheet with pinned HUD and 4th Tools tab", () => {
    const Harness = () => {
      const [height, setHeight] = useState<MobileSheetHeight>("half");
      const [tab, setTab] = useState<MobileDevelopTab>("edit");
      return (
        <MobileDevelopSheet
          height={height}
          activeTab={tab}
          onChangeHeight={setHeight}
          onChangeTab={setTab}
          hud={<div data-testid="mock-hud">HUD</div>}
          developPanel={<div>Edit</div>}
          toolsPanel={<div data-testid="mock-tools">Tools Grid</div>}
          presetsPanel={<div>Presets</div>}
        />
      );
    };
    render(<Harness />);
    expect(screen.getByTestId("mock-hud")).toBeTruthy();
    fireEvent.click(screen.getByTestId("mobile-develop-tab-tools"));
    expect(screen.getByTestId("mock-tools")).toBeTruthy();
  });

  it("skips auto-focusing CommandPaletteModal input on mobile width so iOS keyboard stays closed", () => {
    const prevWidth = window.innerWidth;
    Object.defineProperty(window, "innerWidth", { value: 390, configurable: true });
    try {
      render(
        <CommandPaletteModal
          isOpen
          isDesktop={false}
          onClose={vi.fn()}
          onImport={vi.fn()}
          onOpenShortcuts={vi.fn()}
        />
      );
      expect(document.activeElement).not.toBe(screen.getByTestId("command-palette-input"));
      expect(screen.getByTestId("btn-close-command-palette")).toBeTruthy();
    } finally {
      Object.defineProperty(window, "innerWidth", { value: prevWidth, configurable: true });
    }
  });

  it("supports continuous pinch-to-zoom well past 1:1 and 2:1 up to 8x", () => {
    const zoomUpdates: Array<"fit" | number> = [];
    const Harness: React.FC = () => {
      const [zoom, setZoom] = useState<"fit" | number>(2);
      const [pan, setPan] = useState({ x: 0, y: 0 });
      const g = useTouchPinchPan({
        enabled: true,
        isZoomed: zoom !== "fit",
        zoomLevel: zoom,
        panOffset: pan,
        minZoom: 0.54,
        maxZoom: 8,
        fitBaseZoom: 0.5,
        setZoomLevel: (lvl) => {
          zoomUpdates.push(lvl);
          setZoom(lvl);
        },
        setPanOffset: setPan,
        toggleZoomFit100: vi.fn(),
      });
      return (
        <div
          data-testid="deep-pinch-stage"
          data-zoom={String(zoom)}
          onPointerDown={g.onTouchPointerDown}
          onPointerMove={g.onTouchPointerMove}
          onPointerUp={g.onTouchPointerUpOrCancel}
        />
      );
    };

    render(<Harness />);
    const stage = screen.getByTestId("deep-pinch-stage");
    const fireTouch = (type: string, id: number, x: number, y: number) => {
      const ev = new Event(type, { bubbles: true, cancelable: true });
      Object.assign(ev, { pointerId: id, pointerType: "touch", clientX: x, clientY: y, isPrimary: id === 1 });
      fireEvent(stage, ev);
    };

    // Start 2-finger pinch 40px apart at zoom=2, then spread to 120px (3x -> zoom=6), then 240px (clamped to 8)
    fireTouch("pointerdown", 1, 100, 100);
    fireTouch("pointerdown", 2, 140, 100);
    fireTouch("pointermove", 2, 220, 100);
    expect(Number(stage.getAttribute("data-zoom"))).toBeCloseTo(6, 1);

    fireTouch("pointermove", 2, 340, 100);
    expect(Number(stage.getAttribute("data-zoom"))).toBe(8);
    expect(zoomUpdates.some((z) => typeof z === "number" && z > 2)).toBe(true);
  });

  it("pans zoomed image smoothly with zero deadzone jump, zero pinch-to-pan handoff jump, and disables transitions during drag", () => {
    const interactingEvents: boolean[] = [];
    const panHistory: Array<{ x: number; y: number }> = [];
    const Harness: React.FC = () => {
      const [zoom, setZoom] = useState<"fit" | number>("fit");
      const [pan, setPan] = useState({ x: 0, y: 0 });
      const g = useTouchPinchPan({
        enabled: true,
        isZoomed: zoom !== "fit",
        zoomLevel: zoom,
        panOffset: pan,
        minZoom: 0.54,
        maxZoom: 8,
        fitBaseZoom: 0.5,
        getMaxPanForZoom: () => ({ x: 1200, y: 1200 }),
        setZoomLevel: setZoom,
        setPanOffset: (next) => {
          panHistory.push(next);
          setPan(next);
        },
        setZoomAndPan: (z, p) => {
          panHistory.push(p);
          setZoom(z);
          setPan(p);
        },
        toggleZoomFit100: vi.fn(),
        onInteractingChange: (active) => interactingEvents.push(active),
      });
      return (
        <div
          data-testid="smooth-pan-stage"
          data-zoom={String(zoom)}
          data-pan={`${pan.x},${pan.y}`}
          onPointerDown={g.onTouchPointerDown}
          onPointerMove={g.onTouchPointerMove}
          onPointerUp={g.onTouchPointerUpOrCancel}
        />
      );
    };

    render(<Harness />);
    const stage = screen.getByTestId("smooth-pan-stage");
    vi.spyOn(stage, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      width: 400,
      height: 600,
      right: 400,
      bottom: 600,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    const fireTouch = (type: string, id: number, x: number, y: number, isPrimary = id === 1) => {
      const ev = new Event(type, { bubbles: true, cancelable: true });
      Object.assign(ev, { pointerId: id, pointerType: "touch", clientX: x, clientY: y, isPrimary });
      fireEvent(stage, ev);
    };

    // 1. Pinch off-center from Fit -> focal point pan must be preserved (never reset to 0,0)
    fireTouch("pointerdown", 1, 260, 300, true);
    fireTouch("pointerdown", 2, 340, 300, false);
    fireTouch("pointermove", 2, 420, 300, false); // dist 80 -> 160 (2x scale -> zoom=1)
    expect(Number(stage.getAttribute("data-zoom"))).toBeCloseTo(1, 2);
    const afterPinch = panHistory[panHistory.length - 1];
    expect(afterPinch.x).not.toBe(0);
    expect(interactingEvents[interactingEvents.length - 1]).toBe(true);

    // 2. Lift finger #1 while keeping finger #2 down -> seamless handoff to 1-finger pan with ZERO jump
    fireTouch("pointerup", 1, 260, 300, true);
    fireTouch("pointermove", 2, 430, 315, false); // +10x, +15y from remaining finger's position (420,300)
    const afterHandoff = panHistory[panHistory.length - 1];
    expect(afterHandoff.x).toBe(afterPinch.x + 10);
    expect(afterHandoff.y).toBe(afterPinch.y + 15);

    // 3. Place finger #1 back down with isPrimary=true while finger #2 is still active -> MUST re-enter pinch, NOT wipe finger #2!
    fireTouch("pointerdown", 3, 270, 315, true);
    fireTouch("pointermove", 3, 110, 315, true); // dist 160 -> 320 (zoom 1 -> 2)
    expect(Number(stage.getAttribute("data-zoom"))).toBeCloseTo(2, 1);

    // Lift both fingers -> interacting resets to false
    fireTouch("pointerup", 2, 430, 315, false);
    fireTouch("pointerup", 3, 110, 315, true);
    expect(interactingEvents[interactingEvents.length - 1]).toBe(false);

    // 4. Fresh 1-finger zoomed pan -> disables transition immediately and starts with ZERO deadzone teleport
    const basePan = panHistory[panHistory.length - 1];
    fireTouch("pointerdown", 4, 200, 300, true);
    expect(interactingEvents[interactingEvents.length - 1]).toBe(true);
    fireTouch("pointermove", 4, 205, 300, true); // crosses 3px threshold -> re-anchors at (205,300), 0px jump!
    fireTouch("pointermove", 4, 215, 310, true); // +10x, +10y past anchor
    const afterDrag = panHistory[panHistory.length - 1];
    expect(afterDrag.x).toBe(basePan.x + 10);
    expect(afterDrag.y).toBe(basePan.y + 10);
    fireTouch("pointerup", 4, 215, 310, true);
    expect(interactingEvents[interactingEvents.length - 1]).toBe(false);
  });

  it("preserves full-resolution backing dimensions when zoomed and resolves original Blob on getPhotoFullResPreview", async () => {
    const {
      computeFullResUploadMaxDim,
      computeHiDpiBackingSize,
      FULL_RES_DESKTOP_UPLOAD_DIM,
      FULL_RES_MOBILE_UPLOAD_DIM,
    } = await import("../../engine/hidpi");
    expect(computeFullResUploadMaxDim(true)).toBe(FULL_RES_MOBILE_UPLOAD_DIM);
    expect(computeFullResUploadMaxDim(false)).toBe(FULL_RES_DESKTOP_UPLOAD_DIM);

    // Without override, backing is capped at Fit ceiling; with full-res override, 4096x2731 stays full 4096x2731!
    const fullMobile = computeHiDpiBackingSize(4096, 2731, 390, 260, 2, 4096);
    expect(fullMobile).toEqual({ width: 4096, height: 2731 });

    const { createBrowserBackend } = await import("../backend");
    const { clearFullResZoomCache } = await import("../backend/browserFullResZoom");
    const { saveRawOriginalToIdb, clearRawOriginalFallbackCache } = await import(
      "../backend/browserIdbCache"
    );
    clearFullResZoomCache();
    clearRawOriginalFallbackCache();
    const backend = createBrowserBackend({ autoSeed: false });
    const jpegBytes = new Uint8Array([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9,
    ]);
    const fakeJpeg = new File([jpegBytes], "pattern_test.jpg", {
      type: "image/jpeg",
    });
    const imported = await backend.importBrowserFiles([fakeJpeg]);
    expect(imported.photos.length).toBe(1);
    const photoId = imported.photos[0].id;
    await saveRawOriginalToIdb(photoId, new Blob([jpegBytes], { type: "image/jpeg" }), {
      fileName: "pattern_test.jpg",
      ext: "jpg",
      byteLength: jpegBytes.byteLength,
    });
    const fullRes = await backend.getPhotoFullResPreview?.(photoId);
    expect(fullRes).toBeTruthy();
    expect(fullRes!.photoId).toBe(photoId);
    expect(fullRes!.dataUrl.startsWith("data:image/jpeg")).toBe(true);
    clearFullResZoomCache();
    clearRawOriginalFallbackCache();
  });

  it("computes exact full-sensor Retina viewport tile sub-rect for 16x zoom on a 6000x4000 photo", async () => {
    const { computeRetinaTileGeometry, canUseRetinaTileForEdits } = await import(
      "../../components/ZoomRetinaTileOverlay"
    );
    const { createDefaultEditSettings } = await import("../../types/darkknight");

    const defaultEdits = createDefaultEditSettings();
    expect(canUseRetinaTileForEdits({ ...defaultEdits, exposure: 0.4, vibrance: 18 }, false)).toBe(true);
    expect(canUseRetinaTileForEdits({ ...defaultEdits, rotation: 90 }, false)).toBe(false);
    expect(canUseRetinaTileForEdits({ ...defaultEdits, rotation: 90 }, true)).toBe(true);

    const geom = computeRetinaTileGeometry({
      viewport: { width: 390, height: 700 },
      fitted: { width: 378, height: 252 },
      scale: 16,
      pan: { x: 0, y: 0 },
      natW: 6000,
      natH: 4000,
    });
    expect(geom).toBeTruthy();
    expect(geom!.dstLeft).toBeCloseTo(0, 2);
    expect(geom!.dstTop).toBeCloseTo(0, 2);
    expect(geom!.dstW).toBeCloseTo(390, 2);
    expect(geom!.dstH).toBeCloseTo(700, 2);
    // Samples exact center slice (~387 x 694 real sensor pixels) from 6000x4000!
    expect(geom!.sw).toBeCloseTo((390 / (378 * 16)) * 6000, 1);
    expect(geom!.sh).toBeCloseTo((700 / (252 * 16)) * 4000, 1);
  });
});
