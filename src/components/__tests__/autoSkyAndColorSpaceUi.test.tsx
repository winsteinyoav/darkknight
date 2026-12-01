// @vitest-environment jsdom
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { cloneCurvePresetPoints } from "../../engine/curvePresets";
import { PointCurveEditor } from "../PointCurveEditor";
import { createDefaultPointCurves } from "../../types/masteryTools";

afterEach(() => {
  cleanup();
});

describe("AC-D14.4 / ARCH-061: PointCurveEditor Preset Selector UI", () => {
  it("updates pointCurveRgb and commits 1 undoable History step when selecting presets in PointCurveEditor", () => {
    const onChange = vi.fn();
    const onCommit = vi.fn();
    const curves = createDefaultPointCurves();

    const { rerender } = render(
      React.createElement(PointCurveEditor, {
        curves,
        onChange,
        onCommit,
      })
    );

    const select = screen.getByTestId("select-curve-preset") as HTMLSelectElement;
    expect(select.value).toBe("linear");

    fireEvent.change(select, { target: { value: "matte-film" } });
    expect(onChange).toHaveBeenLastCalledWith({
      pointCurveRgb: [
        { x: 0, y: 0.1 },
        { x: 0.25, y: 0.24 },
        { x: 0.75, y: 0.78 },
        { x: 1, y: 0.94 },
      ],
    });
    expect(onCommit).toHaveBeenLastCalledWith("Curve Preset: Matte Film Fade");

    // Re-render with Matte Film points and verify select reflects "matte-film" & restores "linear"
    rerender(
      React.createElement(PointCurveEditor, {
        curves: {
          ...curves,
          pointCurveRgb: cloneCurvePresetPoints("matte-film"),
        },
        onChange,
        onCommit,
      })
    );
    expect(select.value).toBe("matte-film");

    fireEvent.change(select, { target: { value: "linear" } });
    expect(onChange).toHaveBeenLastCalledWith({
      pointCurveRgb: [
        { x: 0, y: 0 },
        { x: 1, y: 1 },
      ],
    });
    expect(onCommit).toHaveBeenLastCalledWith("Curve Preset: Linear");
  });
});
