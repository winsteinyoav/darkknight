import React, { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { PrecisionSlider, sanitizeSliderValue } from "../PrecisionSlider";
import {
  DevelopPanelSection,
  PanelBypassSwitch,
  applyPanelBypasses,
} from "../PanelBypassSwitch";
import {
  createDefaultEditSettings,
  formatEditValue,
} from "../../types/darkknight";

afterEach(cleanup);

function ControlledExposureSlider({
  initial = 0,
  onChangeSpy,
  onCommitSpy,
  onResetSpy,
  onPointerDownSpy,
  onPointerUpSpy,
  onMouseDownSpy,
  onMouseUpSpy,
  disabled = false,
}: {
  initial?: number;
  onChangeSpy?: (v: number) => void;
  onCommitSpy?: (label?: string) => void;
  onResetSpy?: () => void;
  onPointerDownSpy?: React.PointerEventHandler<HTMLInputElement>;
  onPointerUpSpy?: React.PointerEventHandler<HTMLInputElement>;
  onMouseDownSpy?: React.MouseEventHandler<HTMLInputElement>;
  onMouseUpSpy?: React.MouseEventHandler<HTMLInputElement>;
  disabled?: boolean;
}) {
  const [val, setVal] = useState(initial);
  return (
    <PrecisionSlider
      sliderKey="exposure"
      label="Exposure"
      value={val}
      min={-5}
      max={5}
      step={0.05}
      defaultValue={0}
      disabled={disabled}
      formatValue={(v) => formatEditValue("exposure", v)}
      onChange={(next) => {
        setVal(next);
        onChangeSpy?.(next);
      }}
      onCommit={onCommitSpy}
      onReset={() => {
        setVal(0);
        onResetSpy?.();
      }}
      onPointerDown={onPointerDownSpy}
      onPointerUp={onPointerUpSpy}
      onMouseDown={onMouseDownSpy}
      onMouseUp={onMouseUpSpy}
    />
  );
}

function ControlledContrastSlider({
  initial = 0,
  onChangeSpy,
  onCommitSpy,
}: {
  initial?: number;
  onChangeSpy?: (v: number) => void;
  onCommitSpy?: (label?: string) => void;
}) {
  const [val, setVal] = useState(initial);
  return (
    <PrecisionSlider
      sliderKey="contrast"
      label="Contrast"
      value={val}
      min={-100}
      max={100}
      step={1}
      defaultValue={0}
      formatValue={(v) => formatEditValue("contrast", v)}
      onChange={(next) => {
        setVal(next);
        onChangeSpy?.(next);
      }}
      onCommit={onCommitSpy}
      onReset={() => setVal(0)}
    />
  );
}

describe("PrecisionSlider (D3 Craft & Guardrails #3A/#3B)", () => {
  it("opens inline numeric entry on click and commits exact 1.37 without snapping to 1.35", () => {
    const onChange = vi.fn();
    const onCommit = vi.fn();
    render(
      <ControlledExposureSlider onChangeSpy={onChange} onCommitSpy={onCommit} />
    );

    const valueEl = screen.getByTestId("slider-value-exposure");
    expect(valueEl.textContent).toBe("0.00");

    // Range input uses step=0.01 (not 0.05) so exact typed/fine values survive
    const rangeInput = screen.getByTestId("slider-exposure") as HTMLInputElement;
    expect(rangeInput.step).toBe("0.01");

    fireEvent.click(valueEl);
    const numInput = screen.getByTestId(
      "slider-input-exposure"
    ) as HTMLInputElement;
    expect(document.activeElement).toBe(numInput);

    fireEvent.change(numInput, { target: { value: "1.37" } });
    fireEvent.keyDown(numInput, { key: "Enter" });

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith(1.37);
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith("Exposure");

    // Exited edit mode, formatted readout matches exact +1.37, range holds 1.37
    expect(screen.queryByTestId("slider-input-exposure")).toBeNull();
    expect(screen.getByTestId("slider-value-exposure").textContent).toBe("+1.37");
    expect((screen.getByTestId("slider-exposure") as HTMLInputElement).value).toBe(
      "1.37"
    );
  });

  it("clamps out-of-bounds typed values to [min, max] on exposure", () => {
    const onChange = vi.fn();
    const onCommit = vi.fn();
    render(
      <ControlledExposureSlider onChangeSpy={onChange} onCommitSpy={onCommit} />
    );

    // Upper clamp: "99" -> 5.0
    fireEvent.click(screen.getByTestId("slider-value-exposure"));
    const upperInput = screen.getByTestId("slider-input-exposure");
    fireEvent.change(upperInput, { target: { value: "99" } });
    fireEvent.keyDown(upperInput, { key: "Enter" });
    expect(onChange).toHaveBeenLastCalledWith(5);
    expect(screen.getByTestId("slider-value-exposure").textContent).toBe("+5.00");

    // Lower clamp: "-999" -> -5.0
    fireEvent.click(screen.getByTestId("slider-value-exposure"));
    const lowerInput = screen.getByTestId("slider-input-exposure");
    fireEvent.change(lowerInput, { target: { value: "-999" } });
    fireEvent.keyDown(lowerInput, { key: "Enter" });
    expect(onChange).toHaveBeenLastCalledWith(-5);
    expect(screen.getByTestId("slider-value-exposure").textContent).toBe("-5.00");
  });

  it("rounds integer sliders (contrast) to strict integers so Rust i32 IPC never sees fractional floats", () => {
    const onChange = vi.fn();
    const onCommit = vi.fn();
    render(
      <ControlledContrastSlider onChangeSpy={onChange} onCommitSpy={onCommit} />
    );

    const range = screen.getByTestId("slider-contrast") as HTMLInputElement;
    expect(range.step).toBe("1");

    fireEvent.click(screen.getByTestId("slider-value-contrast"));
    const input = screen.getByTestId("slider-input-contrast");
    fireEvent.change(input, { target: { value: "12.7" } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(onChange).toHaveBeenCalledWith(13);
    expect(Number.isInteger(onChange.mock.calls[0][0])).toBe(true);
    expect(onCommit).toHaveBeenCalledWith("Contrast");
    expect(screen.getByTestId("slider-value-contrast").textContent).toBe("+13");
  });

  it("cancels on Escape and safely reverts invalid non-numeric input without calling onChange/onCommit", () => {
    const onChange = vi.fn();
    const onCommit = vi.fn();
    render(
      <ControlledExposureSlider
        initial={0.5}
        onChangeSpy={onChange}
        onCommitSpy={onCommit}
      />
    );

    // Escape cancels cleanly
    fireEvent.click(screen.getByTestId("slider-value-exposure"));
    const input1 = screen.getByTestId("slider-input-exposure");
    fireEvent.change(input1, { target: { value: "3.25" } });
    fireEvent.keyDown(input1, { key: "Escape" });

    expect(onChange).not.toHaveBeenCalled();
    expect(onCommit).not.toHaveBeenCalled();
    expect(screen.getByTestId("slider-value-exposure").textContent).toBe("+0.50");

    // Invalid garbage "abc" safely reverts on Enter and Blur
    fireEvent.click(screen.getByTestId("slider-value-exposure"));
    const input2 = screen.getByTestId("slider-input-exposure");
    fireEvent.change(input2, { target: { value: "abc" } });
    fireEvent.keyDown(input2, { key: "Enter" });

    expect(onChange).not.toHaveBeenCalled();
    expect(onCommit).not.toHaveBeenCalled();
    expect(screen.getByTestId("slider-value-exposure").textContent).toBe("+0.50");

    // Partial garbage "12abc" also safely reverts on blur
    fireEvent.click(screen.getByTestId("slider-value-exposure"));
    const input3 = screen.getByTestId("slider-input-exposure");
    fireEvent.change(input3, { target: { value: "12abc" } });
    fireEvent.blur(input3);

    expect(onChange).not.toHaveBeenCalled();
    expect(onCommit).not.toHaveBeenCalled();
    expect(screen.getByTestId("slider-value-exposure").textContent).toBe("+0.50");
  });

  it("commits valid value on blur when user clicks away", () => {
    const onChange = vi.fn();
    const onCommit = vi.fn();
    render(
      <ControlledExposureSlider onChangeSpy={onChange} onCommitSpy={onCommit} />
    );

    fireEvent.click(screen.getByTestId("slider-value-exposure"));
    const input = screen.getByTestId("slider-input-exposure");
    fireEvent.change(input, { target: { value: "-1.42" } });
    fireEvent.blur(input);

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith(-1.42);
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("slider-value-exposure").textContent).toBe("-1.42");
  });

  it("steps exposure by +0.01 EV on Shift+ArrowRight and keeps integer contrast strictly integer", () => {
    const expChange = vi.fn();
    const expCommit = vi.fn();
    render(
      <ControlledExposureSlider
        initial={0}
        onChangeSpy={expChange}
        onCommitSpy={expCommit}
      />
    );

    const expSlider = screen.getByTestId("slider-exposure");
    // Shift + ArrowRight -> +0.01 EV (0.2x of 0.05)
    fireEvent.keyDown(expSlider, { key: "ArrowRight", shiftKey: true });
    fireEvent.keyUp(expSlider, { key: "ArrowRight", shiftKey: true });
    expect(expChange).toHaveBeenLastCalledWith(0.01);
    expect(expCommit).toHaveBeenCalledTimes(1);

    // Another Shift + ArrowRight -> +0.02 EV
    fireEvent.keyDown(expSlider, { key: "ArrowRight", shiftKey: true });
    fireEvent.keyUp(expSlider, { key: "ArrowRight", shiftKey: true });
    expect(expChange).toHaveBeenLastCalledWith(0.02);

    // Normal ArrowRight (no Shift) -> snaps cleanly to 0.05 step
    fireEvent.keyDown(expSlider, { key: "ArrowRight", shiftKey: false });
    fireEvent.keyUp(expSlider, { key: "ArrowRight", shiftKey: false });
    expect(expChange).toHaveBeenLastCalledWith(0.05);

    cleanup();

    // Integer slider contrast: Shift + ArrowRight stays strictly integer (+1, NEVER +0.2)
    const conChange = vi.fn();
    render(<ControlledContrastSlider initial={10} onChangeSpy={conChange} />);
    const conSlider = screen.getByTestId("slider-contrast");
    fireEvent.keyDown(conSlider, { key: "ArrowRight", shiftKey: true });
    fireEvent.keyUp(conSlider, { key: "ArrowRight", shiftKey: true });
    expect(conChange).toHaveBeenLastCalledWith(11);
    expect(Number.isInteger(conChange.mock.calls[0][0])).toBe(true);
  });

  it("scales float pointer drag by 0.2x when Shift is held and passes through Alt-drag & double-click reset", () => {
    const onChange = vi.fn();
    const onReset = vi.fn();
    const onPointerDown = vi.fn();
    const onPointerUp = vi.fn();
    const onMouseDown = vi.fn();
    const onMouseUp = vi.fn();

    render(
      <ControlledExposureSlider
        initial={1.0}
        onChangeSpy={onChange}
        onResetSpy={onReset}
        onPointerDownSpy={onPointerDown}
        onPointerUpSpy={onPointerUp}
        onMouseDownSpy={onMouseDown}
        onMouseUpSpy={onMouseUp}
      />
    );

    const slider = screen.getByTestId("slider-exposure");
    // Start Shift-drag from 1.0, move raw range to 2.0 -> 0.2x delta => 1.20
    fireEvent.pointerDown(slider, { shiftKey: true, altKey: true });
    fireEvent.mouseDown(slider, { shiftKey: true, altKey: true });
    fireEvent.change(slider, { target: { value: "2.0" } });
    fireEvent.pointerUp(slider);
    fireEvent.mouseUp(slider);

    expect(onPointerDown).toHaveBeenCalledTimes(1);
    expect(onPointerUp).toHaveBeenCalledTimes(1);
    expect(onMouseDown).toHaveBeenCalledTimes(1);
    expect(onMouseUp).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith(1.2);

    // Double-click reset on label and track/range input (value pill is click-to-edit only)
    fireEvent.doubleClick(screen.getByTestId("slider-label-exposure"));
    fireEvent.doubleClick(screen.getByTestId("slider-value-exposure"));
    fireEvent.doubleClick(slider);
    expect(onReset).toHaveBeenCalledTimes(2);
  });

  it("computes accurate origin-fill CSS variables for bipolar and unipolar tracks", () => {
    const { rerender } = render(
      <PrecisionSlider
        sliderKey="exposure"
        label="Exposure"
        value={2.5}
        min={-5}
        max={5}
        step={0.05}
        defaultValue={0}
        onChange={vi.fn()}
      />
    );

    const track = screen.getByTestId("slider-track-exposure");
    expect(track.style.getPropertyValue("--slider-fill-start")).toBe("50.00%");
    expect(track.style.getPropertyValue("--slider-fill-end")).toBe("75.00%");

    // Negative bipolar fill: 25% -> 50%
    rerender(
      <PrecisionSlider
        sliderKey="exposure"
        label="Exposure"
        value={-2.5}
        min={-5}
        max={5}
        step={0.05}
        defaultValue={0}
        onChange={vi.fn()}
      />
    );
    expect(track.style.getPropertyValue("--slider-fill-start")).toBe("25.00%");
    expect(track.style.getPropertyValue("--slider-fill-end")).toBe("50.00%");

    // Direct helper sanity check
    expect(sanitizeSliderValue(-0.0000001, -5, 5, 0.05)).toBe(0);
    expect(sanitizeSliderValue(14.6, -100, 100, 1)).toBe(15);
  });
});

describe("PanelBypassSwitch & applyPanelBypasses (Guardrail #4)", () => {
  it("toggles switch without propagating clicks to parent accordion header", () => {
    const parentClick = vi.fn();
    const onToggle = vi.fn();

    const { rerender } = render(
      <div onClick={parentClick} data-testid="mock-accordion-header">
        <PanelBypassSwitch
          section="toneCurve"
          bypassed={false}
          onToggle={onToggle}
        />
      </div>
    );

    const sw = screen.getByTestId("btn-bypass-toneCurve");
    expect(sw.getAttribute("role")).toBe("switch");
    expect(sw.getAttribute("aria-checked")).toBe("true");

    fireEvent.click(sw);
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(onToggle).toHaveBeenCalledWith("toneCurve");
    expect(parentClick).not.toHaveBeenCalled();

    rerender(
      <div onClick={parentClick} data-testid="mock-accordion-header">
        <PanelBypassSwitch
          section="toneCurve"
          bypassed={true}
          onToggle={onToggle}
        />
      </div>
    );
    expect(sw.getAttribute("aria-checked")).toBe("false");
  });

  it("cleanly zeroes ONLY bypassed sections without mutating original edits", () => {
    const base = createDefaultEditSettings();
    base.exposure = 1.25;
    base.contrast = 25;
    base.curveHighlights = 30;
    base.pointCurveRgb = [
      { x: 0, y: 0 },
      { x: 0.5, y: 0.65 },
      { x: 1, y: 1 },
    ];
    base.hsl.red.s = 40;
    base.clarity = 35;
    base.dehaze = 20;
    base.splitHighlightHue = 45;
    base.splitHighlightSat = 50;
    base.sharpness = 60;
    base.grainAmount = 22;
    base.nrLuminance = 45;
    base.nrNightMode = true;
    base.lensDistortion = -18;
    base.calRedHue = 15;

    const bypassed = new Set<DevelopPanelSection>([
      "toneCurve",
      "hsl",
      "noiseReduction",
      "calibration",
    ]);
    const effective = applyPanelBypasses(base, bypassed);

    // Bypassed sections are reset to neutral defaults
    expect(effective.curveHighlights).toBe(0);
    expect(effective.pointCurveRgb).toEqual([
      { x: 0, y: 0 },
      { x: 1, y: 1 },
    ]);
    expect(effective.hsl.red.s).toBe(0);
    expect(effective.nrLuminance).toBe(0);
    expect(effective.nrDetail).toBe(50);
    expect(effective.nrSmoothness).toBe(50);
    expect(effective.nrNightMode).toBe(false);
    expect(effective.calRedHue).toBe(0);

    // Non-bypassed sections stay 100% intact
    expect(effective.exposure).toBe(1.25);
    expect(effective.contrast).toBe(25);
    expect(effective.clarity).toBe(35);
    expect(effective.dehaze).toBe(20);
    expect(effective.splitHighlightHue).toBe(45);
    expect(effective.splitHighlightSat).toBe(50);
    expect(effective.sharpness).toBe(60);
    expect(effective.grainAmount).toBe(22);
    expect(effective.lensDistortion).toBe(-18);

    // Original edits object was NEVER mutated
    expect(base.curveHighlights).toBe(30);
    expect(base.pointCurveRgb).toHaveLength(3);
    expect(base.hsl.red.s).toBe(40);
    expect(base.nrLuminance).toBe(45);
    expect(base.nrNightMode).toBe(true);
    expect(base.calRedHue).toBe(15);

    // Test remaining sections bypassed
    const restBypassed = new Set<DevelopPanelSection>([
      "basic",
      "effects",
      "colorGrading",
      "detail",
      "lens",
    ]);
    const restEffective = applyPanelBypasses(base, restBypassed);
    expect(restEffective.exposure).toBe(0);
    expect(restEffective.contrast).toBe(0);
    expect(restEffective.clarity).toBe(0);
    expect(restEffective.dehaze).toBe(0);
    expect(restEffective.splitHighlightSat).toBe(0);
    expect(restEffective.sharpness).toBe(0);
    expect(restEffective.grainAmount).toBe(0);
    expect(restEffective.lensDistortion).toBe(0);
    // And non-bypassed sections remain intact
    expect(restEffective.curveHighlights).toBe(30);
    expect(restEffective.hsl.red.s).toBe(40);
    expect(restEffective.calRedHue).toBe(15);
  });
});
