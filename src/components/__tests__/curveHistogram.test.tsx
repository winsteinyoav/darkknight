import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
  HISTOGRAM_CHANNEL_FILLS,
  buildHistogramUnderlayPath,
} from "../CurveHistogramUnderlay";
import { PointCurveEditor } from "../PointCurveEditor";
import { ToneCurvePanel } from "../ToneCurvePanel";
import { ColorGradingPanel } from "../ColorGradingPanel";
import { ColorWheelControl } from "../ColorWheelControl";
import { DetailGrainSection } from "../DetailGrainSection";
import {
  publishHistogram,
  resetHistogramChannel,
} from "../../store/histogramChannel";
import type { HistogramData } from "../../engine/colorPipeline";
import { createDefaultPointCurves } from "../../types/masteryTools";
import { createDefaultCurveSettings } from "../../types/colorTools";
import { createDefaultColorGradingSlice } from "../../types/studioExport";

function makeDistinctChannelHistogram(scale = 1): HistogramData {
  const r = new Uint32Array(256);
  const g = new Uint32Array(256);
  const b = new Uint32Array(256);
  const luma = new Uint32Array(256);

  for (let i = 0; i < 256; i++) {
    // Distinct peaks per channel so every channel renders a measurably unique SVG path
    r[i] = Math.round(Math.max(0, 500 - Math.abs(i - 200) * 8) * scale);
    g[i] = Math.round(Math.max(0, 500 - Math.abs(i - 128) * 8) * scale);
    b[i] = Math.round(Math.max(0, 500 - Math.abs(i - 52) * 8) * scale);
    luma[i] = Math.round(
      (Math.max(0, 400 - Math.abs(i - 110) * 6) +
        Math.max(0, 300 - Math.abs(i - 175) * 7)) *
        scale
    );
  }

  return {
    r,
    g,
    b,
    luma,
    maxCount: Math.round(500 * scale),
    pixelCount: Math.round(50000 * scale),
  };
}

function makeAllZeroHistogram(): HistogramData {
  return {
    r: new Uint32Array(256),
    g: new Uint32Array(256),
    b: new Uint32Array(256),
    luma: new Uint32Array(256),
    maxCount: 0,
    pixelCount: 0,
  };
}

afterEach(() => {
  cleanup();
  resetHistogramChannel();
});

describe("buildHistogramUnderlayPath", () => {
  it("returns empty string for empty, all-zero, or invalid-dimension inputs", () => {
    expect(buildHistogramUnderlayPath([], 200, 140)).toBe("");
    expect(buildHistogramUnderlayPath(new Uint32Array(256), 200, 140)).toBe("");
    expect(buildHistogramUnderlayPath([0, 0, 0, 0], 200, 140)).toBe("");
    expect(buildHistogramUnderlayPath([10, 20, 30], 0, 140)).toBe("");
    expect(buildHistogramUnderlayPath([10, 20, 30], 200, 0)).toBe("");
    expect(buildHistogramUnderlayPath([10, 20, 30], 200, 140, 0)).toBe("");
  });

  it("downsamples 256 bins into a 64-bucket closed path anchored to bottom baseline", () => {
    const hist = makeDistinctChannelHistogram(1);
    const d = buildHistogramUnderlayPath(hist.luma, 200, 140, 64);

    expect(d.startsWith("M0.00,140.00 ")).toBe(true);
    expect(d.endsWith(" L200.00,140.00 Z")).toBe(true);

    // 64 bucket vertices + 1 closing bottom-right lineTo = 65 "L" segments
    const lineToMatches = d.match(/L[\d.]+,[\d.]+/g) ?? [];
    expect(lineToMatches).toHaveLength(65);
  });

  it("is invariant to uniform positive bin scaling (peak normalization)", () => {
    const base = makeDistinctChannelHistogram(1);
    const scaled = makeDistinctChannelHistogram(25);

    const pathBase = buildHistogramUnderlayPath(base.r, 200, 140, 64);
    const pathScaled = buildHistogramUnderlayPath(scaled.r, 200, 140, 64);

    expect(pathBase).not.toBe("");
    expect(pathScaled).toBe(pathBase);
  });
});

describe("PointCurveEditor histogram underlay", () => {
  it("sets data-has-histogram='false' when histogram is absent or all-zero, and 'true' when published", () => {
    render(
      <PointCurveEditor
        curves={createDefaultPointCurves()}
        onChange={vi.fn()}
        onCommit={vi.fn()}
      />
    );

    const svg = screen.getByTestId("point-curve-svg");
    expect(svg.getAttribute("data-has-histogram")).toBe("false");
    expect(screen.queryByTestId("curve-histogram-path")).toBeNull();

    act(() => {
      publishHistogram(makeAllZeroHistogram());
    });
    expect(svg.getAttribute("data-has-histogram")).toBe("false");
    expect(screen.queryByTestId("curve-histogram-path")).toBeNull();

    act(() => {
      publishHistogram(makeDistinctChannelHistogram(1));
    });
    expect(svg.getAttribute("data-has-histogram")).toBe("true");
    const path = screen.getByTestId("curve-histogram-path");
    expect(path.getAttribute("data-channel")).toBe("rgb");
    expect(path.getAttribute("fill")).toBe(HISTOGRAM_CHANNEL_FILLS.rgb);
    expect(path.getAttribute("d")).toBeTruthy();
  });

  it("switches channel-aware fill and path geometry across rgb, red, green, and blue tabs", () => {
    publishHistogram(makeDistinctChannelHistogram(1));
    render(
      <PointCurveEditor
        curves={createDefaultPointCurves()}
        onChange={vi.fn()}
        onCommit={vi.fn()}
      />
    );

    const seenPaths = new Map<string, string>();
    const channels: Array<"rgb" | "red" | "green" | "blue"> = [
      "rgb",
      "red",
      "green",
      "blue",
    ];

    for (const ch of channels) {
      fireEvent.click(screen.getByTestId(`point-curve-channel-${ch}`));
      const svg = screen.getByTestId("point-curve-svg");
      const path = screen.getByTestId("curve-histogram-path");

      expect(svg.getAttribute("data-has-histogram")).toBe("true");
      expect(path.getAttribute("data-channel")).toBe(ch);
      expect(path.getAttribute("fill")).toBe(HISTOGRAM_CHANNEL_FILLS[ch]);
      const d = path.getAttribute("d") ?? "";
      expect(d.length).toBeGreaterThan(20);
      seenPaths.set(ch, d);
    }

    // All 4 channels have distinct tonal profiles in our fixture
    expect(new Set(seenPaths.values()).size).toBe(4);
  });

  it("updates the underlay on live histogram ticks with zero parent re-renders", () => {
    publishHistogram(makeDistinctChannelHistogram(1));
    const curves = createDefaultPointCurves();
    const onChange = vi.fn();
    const onCommit = vi.fn();
    let parentRenders = 0;

    const ParentHarness: React.FC = () => {
      parentRenders++;
      return (
        <PointCurveEditor
          curves={curves}
          onChange={onChange}
          onCommit={onCommit}
        />
      );
    };

    render(<ParentHarness />);
    expect(parentRenders).toBe(1);

    const initialD = screen.getByTestId("curve-histogram-path").getAttribute("d");

    // Publish a shifted histogram simulating live slider scrubbing
    const shifted = makeDistinctChannelHistogram(1);
    shifted.luma.fill(0);
    shifted.luma[240] = 900;
    act(() => {
      publishHistogram(shifted);
    });

    const updatedD = screen.getByTestId("curve-histogram-path").getAttribute("d");
    expect(updatedD).not.toBe(initialD);
    expect(parentRenders).toBe(1);
  });
});

describe("ToneCurvePanel luminance histogram underlay", () => {
  it("renders luminance underlay and toggles data-has-histogram cleanly without parent re-renders", () => {
    const curve = createDefaultCurveSettings();
    const onChange = vi.fn();
    const onCommit = vi.fn();
    const onReset = vi.fn();
    let parentRenders = 0;

    const ParentHarness: React.FC = () => {
      parentRenders++;
      return (
        <ToneCurvePanel
          curve={curve}
          onChange={onChange}
          onCommit={onCommit}
          onReset={onReset}
        />
      );
    };

    render(<ParentHarness />);
    expect(parentRenders).toBe(1);

    const svg = screen.getByTestId("tone-curve-svg");
    expect(svg.getAttribute("data-has-histogram")).toBe("false");
    expect(screen.queryByTestId("curve-histogram-path")).toBeNull();

    act(() => {
      publishHistogram(makeDistinctChannelHistogram(1));
    });
    expect(svg.getAttribute("data-has-histogram")).toBe("true");
    const path = screen.getByTestId("curve-histogram-path");
    expect(path.getAttribute("data-channel")).toBe("rgb");
    expect(path.getAttribute("fill")).toBe(HISTOGRAM_CHANNEL_FILLS.rgb);
    expect(parentRenders).toBe(1);
  });
});

describe("ColorGradingPanel modularized controls smoke tests", () => {
  it("renders ColorGradingPanel with all preserved testids and wires grading & detail callbacks", () => {
    const onChange = vi.fn();
    const onCommit = vi.fn();
    const onResetGrading = vi.fn();
    const onResetDetail = vi.fn();

    render(
      <ColorGradingPanel
        edits={{
          ...createDefaultColorGradingSlice(),
          splitHighlightHue: 45,
          splitHighlightSat: 30,
          sharpness: 20,
        }}
        defaultOpen={{ colorGrading: true, detail: true }}
        onChange={onChange}
        onCommit={onCommit}
        onResetGrading={onResetGrading}
        onResetDetail={onResetDetail}
      />
    );

    expect(screen.getByTestId("panel-color-grading")).toBeTruthy();
    expect(screen.getByTestId("wheel-highlights")).toBeTruthy();
    expect(screen.getByTestId("wheel-shadows")).toBeTruthy();
    expect(screen.getByTestId("panel-detail")).toBeTruthy();

    fireEvent.change(screen.getByTestId("slider-splitHighlightHue"), {
      target: { value: "120" },
    });
    expect(onChange).toHaveBeenCalledWith({ splitHighlightHue: 120 });

    fireEvent.pointerUp(screen.getByTestId("slider-splitHighlightHue"));
    expect(onCommit).toHaveBeenCalledWith("Highlights Hue");

    fireEvent.change(screen.getByTestId("slider-splitBalance"), {
      target: { value: "-35" },
    });
    expect(onChange).toHaveBeenCalledWith({ splitBalance: -35 });

    fireEvent.change(screen.getByTestId("slider-sharpness"), {
      target: { value: "55" },
    });
    expect(onChange).toHaveBeenCalledWith({ sharpness: 55 });

    fireEvent.change(screen.getByTestId("slider-grainAmount"), {
      target: { value: "40" },
    });
    expect(onChange).toHaveBeenCalledWith({ grainAmount: 40 });

    fireEvent.change(screen.getByTestId("slider-grainSize"), {
      target: { value: "60" },
    });
    expect(onChange).toHaveBeenCalledWith({ grainSize: 60 });

    fireEvent.click(screen.getByTestId("btn-reset-grading"));
    expect(onResetGrading).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId("btn-reset-detail"));
    expect(onResetDetail).toHaveBeenCalledTimes(1);
  });

  it("supports standalone ColorWheelControl and DetailGrainSection interactions", () => {
    const onHueChange = vi.fn();
    const onSaturationChange = vi.fn();
    const onCommit = vi.fn();
    const onResetHue = vi.fn();
    const onResetSaturation = vi.fn();

    render(
      <ColorWheelControl
        zone="shadows"
        title="Shadows"
        hueFieldKey="splitShadowHue"
        satFieldKey="splitShadowSat"
        hue={210}
        saturation={40}
        onHueChange={onHueChange}
        onSaturationChange={onSaturationChange}
        onCommit={onCommit}
        onResetHue={onResetHue}
        onResetSaturation={onResetSaturation}
      />
    );

    expect(screen.getByTestId("slider-value-splitShadowHue").textContent).toBe("210°");
    expect(screen.getByTestId("slider-value-splitShadowSat").textContent).toBe("40");

    fireEvent.doubleClick(screen.getByTestId("slider-splitShadowHue"));
    expect(onResetHue).toHaveBeenCalledTimes(1);

    fireEvent.keyUp(screen.getByTestId("slider-splitShadowSat"), {
      key: "ArrowRight",
    });
    expect(onCommit).toHaveBeenCalledWith("Shadows Saturation");

    cleanup();

    const onToggleOpen = vi.fn();
    const onSharpnessChange = vi.fn();
    const onGrainAmountChange = vi.fn();
    const onGrainSizeChange = vi.fn();
    const onResetAll = vi.fn();
    const onResetField = vi.fn();

    render(
      <DetailGrainSection
        isOpen={true}
        onToggleOpen={onToggleOpen}
        sharpness={25}
        grainAmount={15}
        grainSize={30}
        modified={true}
        onSharpnessChange={onSharpnessChange}
        onGrainAmountChange={onGrainAmountChange}
        onGrainSizeChange={onGrainSizeChange}
        onCommit={onCommit}
        onResetAll={onResetAll}
        onResetField={onResetField}
      />
    );

    fireEvent.click(screen.getByTestId("accordion-header-detail"));
    expect(onToggleOpen).toHaveBeenCalledTimes(1);

    fireEvent.doubleClick(screen.getByTestId("slider-grainSize"));
    expect(onResetField).toHaveBeenCalledWith("grainSize", 25, "Grain Size");
  });
});
