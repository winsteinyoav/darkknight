// @vitest-environment jsdom
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createDefaultEditSettings, createDefaultHslAdjustments } from "../../types/darkknight";
import { startTatDragSession, TatDragHudState } from "../DevelopStageOverlays";
import { HslColorPanel } from "../HslColorPanel";
import { ToneCurvePanel } from "../ToneCurvePanel";

afterEach(() => {
  cleanup();
});

describe("ARCH-051: Targeted Adjustment Tool (TAT) Drag Session & Panel UI", () => {
  it("tracks TAT drag session live, commits 1 History step on pointerup, and cancels cleanly on Escape", () => {
    const baseEdits = createDefaultEditSettings();
    const updateEditPatch = vi.fn();
    const hudUpdates: Array<TatDragHudState | null> = [];
    const onFinish = vi.fn();
    const rect = { left: 0, top: 0, width: 400, height: 300 } as DOMRect;

    // 1. Normal HSL drag -> live updates + 1 History commit on pointerup
    startTatDragSession({
      mode: "hsl",
      hslChannel: "s",
      startClientX: 200,
      startClientY: 150,
      initialShiftKey: false,
      canvasRect: rect,
      sampledRgb: { r: 0, g: 0.25, b: 1.0 },
      baseEdits,
      updateEditPatch,
      setTatHud: (h) => hudUpdates.push(h),
      onFinish,
    });

    expect(hudUpdates[0]?.readout).toBe("Blues 0 • Aquas 0");
    window.dispatchEvent(new MouseEvent("pointermove", { clientX: 200, clientY: 86, shiftKey: false }));
    expect(updateEditPatch).toHaveBeenCalledTimes(1);
    expect(updateEditPatch.mock.calls[0][2]).toBe(false);
    expect(hudUpdates[hudUpdates.length - 1]?.readout).toBe("Blues +24 • Aquas +8");

    window.dispatchEvent(new MouseEvent("pointerup", { clientX: 200, clientY: 86 }));
    expect(updateEditPatch).toHaveBeenCalledTimes(2);
    expect(updateEditPatch.mock.calls[1][1]).toBe("TAT HSL");
    expect(updateEditPatch.mock.calls[1][2]).toBe(true);
    expect(hudUpdates[hudUpdates.length - 1]).toBeNull();
    expect(onFinish).toHaveBeenCalledTimes(1);

    // 2. Tone Curve drag + Shift fine precision + Escape cancel -> restores pre-drag snapshot, 0 History commits
    updateEditPatch.mockClear();
    const onFinishEsc = vi.fn();
    startTatDragSession({
      mode: "curve",
      hslChannel: "s",
      startClientX: 200,
      startClientY: 150,
      initialShiftKey: true,
      canvasRect: rect,
      sampledRgb: { r: 0.85, g: 0.85, b: 0.85 },
      baseEdits,
      updateEditPatch,
      setTatHud: (h) => hudUpdates.push(h),
      onFinish: onFinishEsc,
    });

    window.dispatchEvent(new MouseEvent("pointermove", { clientX: 200, clientY: 70, shiftKey: true }));
    expect(updateEditPatch).toHaveBeenCalledTimes(1);
    expect(updateEditPatch.mock.calls[0][0].curveHighlights).toBeGreaterThan(0);
    expect(updateEditPatch.mock.calls[0][0].curveHighlights).toBeLessThanOrEqual(12); // Shift 0.25x

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    expect(updateEditPatch).toHaveBeenCalledTimes(2);
    expect(updateEditPatch.mock.calls[1][0]).toEqual({
      curveShadows: 0,
      curveDarks: 0,
      curveLights: 0,
      curveHighlights: 0,
    });
    expect(updateEditPatch.mock.calls[1][2]).toBe(false);
    expect(onFinishEsc).toHaveBeenCalledTimes(1);
  });

  it("renders btn-tat-hsl and btn-tat-curve with aria-pressed state", () => {
    render(
      React.createElement(HslColorPanel, {
        hsl: createDefaultHslAdjustments(),
        onChange: vi.fn(),
        onCommit: vi.fn(),
        onReset: vi.fn(),
      })
    );
    const hslBtn = screen.getByTestId("btn-tat-hsl");
    expect(hslBtn.getAttribute("aria-pressed")).toBe("false");

    render(
      React.createElement(ToneCurvePanel, {
        curve: { curveShadows: 0, curveDarks: 0, curveLights: 0, curveHighlights: 0 },
        onChange: vi.fn(),
        onCommit: vi.fn(),
        onReset: vi.fn(),
      })
    );
    const curveBtn = screen.getByTestId("btn-tat-curve");
    expect(curveBtn.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(curveBtn); // safe no-op without provider
  });
});
