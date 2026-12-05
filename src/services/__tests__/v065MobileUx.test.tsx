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
          hasSelection
          lightsOutMode="normal"
          onClose={vi.fn()}
          onImport={vi.fn()}
          onExport={vi.fn()}
          onOpenDuplicates={vi.fn()}
          onOpenDateShift={vi.fn()}
          onOpenContactSheet={vi.fn()}
          onOpenBackup={vi.fn()}
          onCycleLightsOut={vi.fn()}
          onOpenShortcuts={vi.fn()}
          onGoLibrary={vi.fn()}
          onGoDevelop={vi.fn()}
        />
      );
      expect(document.activeElement).not.toBe(screen.getByTestId("command-palette-input"));
      expect(screen.getByTestId("btn-close-command-palette")).toBeTruthy();
    } finally {
      Object.defineProperty(window, "innerWidth", { value: prevWidth, configurable: true });
    }
  });
});
