import React from "react";
import { Brush, Eraser, Pipette, Trash2 } from "lucide-react";
import {
  DEFAULT_COLOR_FEATHER,
  DEFAULT_COLOR_HUE,
  DEFAULT_COLOR_RANGE,
  DEFAULT_COLOR_SAT_MIN,
  DEFAULT_LUMA_MAX,
  DEFAULT_LUMA_MIN,
  DEFAULT_LUMINANCE_FEATHER,
  DEFAULT_RADIAL_FEATHER,
  MaskGeometryPatch,
  MaskLayer,
} from "../types/maskTypes";
import { PrecisionSlider } from "./PrecisionSlider";
import {
  DEFAULT_BRUSH_TOOL_SETTINGS,
  getActiveBrushSubMask,
  getMaskBrushStrokes,
  isBrushPaintActive,
  setBrushToolSettings,
  useBrushToolSettings,
} from "./brushPaintHelper";

export interface MaskSliderRowProps {
  id: string;
  testKey: string;
  label: string;
  value: number;
  displayValue: string;
  min: number;
  max: number;
  step: number;
  modified: boolean;
  disabled: boolean;
  commitLabel: string;
  rowClassName?: string;
  trackClass?: string;
  isBipolar?: boolean;
  onChange: (val: number) => void;
  onCommit: (label: string) => void;
  onReset: () => void;
}

export const MaskSliderRow: React.FC<MaskSliderRowProps> = ({
  id,
  testKey,
  label,
  value,
  displayValue,
  min,
  max,
  step,
  modified,
  disabled,
  commitLabel,
  rowClassName = "",
  trackClass = "",
  isBipolar = false,
  onChange,
  onCommit,
  onReset,
}) => (
  <PrecisionSlider
    id={id}
    sliderKey={`mask-${testKey}`}
    label={label}
    value={value}
    min={min}
    max={max}
    step={step}
    defaultValue={isBipolar ? 0 : min}
    modified={modified}
    showCenterTick={isBipolar}
    disabled={disabled}
    formatValue={() => displayValue}
    commitLabel={commitLabel}
    rowClassName={rowClassName}
    trackClass={trackClass}
    labelTestId={`slider-label-mask-${testKey}`}
    valueTestId={`slider-value-mask-${testKey}`}
    inputTestId={`slider-mask-${testKey}`}
    onChange={onChange}
    onCommit={() => onCommit(commitLabel)}
    onReset={onReset}
  />
);

export interface MaskRangeControlsProps {
  activeMask: MaskLayer;
  disabled: boolean;
  isColorPickerActive: boolean;
  onToggleColorPicker?: () => void;
  onChangeGeometry: (id: string, patch: MaskGeometryPatch) => void;
  onCommit: (label?: string) => void;
}

export const MaskRangeControls: React.FC<MaskRangeControlsProps> = ({
  activeMask,
  disabled,
  isColorPickerActive,
  onToggleColorPicker,
  onChangeGeometry,
  onCommit,
}) => {
  const brushSettings = useBrushToolSettings();
  const activeBrushSubMask = getActiveBrushSubMask(activeMask, brushSettings);
  const activeBrushStrokes = activeBrushSubMask
    ? (activeBrushSubMask.brushStrokes ?? [])
    : getMaskBrushStrokes(activeMask);

  const handleFeatherReset = (mask: MaskLayer) => {
    if (disabled) return;
    const defaultFeather =
      mask.type === "luminance" ? DEFAULT_LUMINANCE_FEATHER : DEFAULT_RADIAL_FEATHER;
    onChangeGeometry(mask.id, { feather: defaultFeather });
    onCommit("Reset Mask Feather");
  };

  const handleLumaMinChange = (mask: MaskLayer, rawValue: number) => {
    const nextMin = Math.min(1, Math.max(0, Number(rawValue)));
    onChangeGeometry(
      mask.id,
      nextMin > mask.lumaMax ? { lumaMin: nextMin, lumaMax: nextMin } : { lumaMin: nextMin }
    );
  };

  const handleLumaMaxChange = (mask: MaskLayer, rawValue: number) => {
    const nextMax = Math.min(1, Math.max(0, Number(rawValue)));
    onChangeGeometry(
      mask.id,
      nextMax < mask.lumaMin ? { lumaMin: nextMax, lumaMax: nextMax } : { lumaMax: nextMax }
    );
  };

  const handleLumaMinReset = (mask: MaskLayer) => {
    if (disabled) return;
    onChangeGeometry(mask.id, { lumaMin: Math.min(DEFAULT_LUMA_MIN, mask.lumaMax) });
    onCommit("Reset Luminance Min");
  };

  const handleLumaMaxReset = (mask: MaskLayer) => {
    if (disabled) return;
    onChangeGeometry(mask.id, { lumaMax: Math.max(DEFAULT_LUMA_MAX, mask.lumaMin) });
    onCommit("Reset Luminance Max");
  };

  const resetColorRangeField = (
    mask: MaskLayer,
    patch: MaskGeometryPatch,
    label: string
  ) => {
    if (disabled) return;
    onChangeGeometry(mask.id, patch);
    onCommit(label);
  };

  return (
    <>
      {activeMask.type === "radial" && (
        <div className="mask-geometry-block">
          <div className="mask-sub-header">Radial Geometry</div>
          <MaskSliderRow
            id="dk-slider-mask-feather" testKey="feather" label="Feather"
            value={activeMask.feather} displayValue={String(Math.round(activeMask.feather))}
            min={0} max={100} step={1} disabled={disabled}
            modified={Math.abs(activeMask.feather - DEFAULT_RADIAL_FEATHER) > 1e-4}
            commitLabel="Mask Feather" onCommit={onCommit}
            onChange={(feather) => onChangeGeometry(activeMask.id, { feather })}
            onReset={() => handleFeatherReset(activeMask)}
          />
        </div>
      )}

      {activeMask.type === "luminance" && (
        <div className="mask-geometry-block">
          <div className="mask-sub-header">Luminance Range</div>
          <div
            className="mask-luma-bar" aria-hidden="true"
            title={`Target luminance: ${Math.round(activeMask.lumaMin * 100)}%–${Math.round(activeMask.lumaMax * 100)}%`}
          >
            <div
              className="mask-luma-selection"
              style={{
                left: `${activeMask.lumaMin * 100}%`,
                width: `${Math.max(2, (activeMask.lumaMax - activeMask.lumaMin) * 100)}%`,
              }}
            />
          </div>
          <MaskSliderRow
            id="dk-slider-mask-lumaMin" testKey="lumaMin" label="Range Min"
            value={activeMask.lumaMin} displayValue={`${Math.round(activeMask.lumaMin * 100)}%`}
            min={0} max={1} step={0.01} disabled={disabled}
            modified={Math.abs(activeMask.lumaMin - DEFAULT_LUMA_MIN) > 1e-4}
            commitLabel="Luminance Range Min" onCommit={onCommit}
            onChange={(v) => handleLumaMinChange(activeMask, v)}
            onReset={() => handleLumaMinReset(activeMask)}
          />
          <MaskSliderRow
            id="dk-slider-mask-lumaMax" testKey="lumaMax" label="Range Max"
            value={activeMask.lumaMax} displayValue={`${Math.round(activeMask.lumaMax * 100)}%`}
            min={0} max={1} step={0.01} disabled={disabled}
            modified={Math.abs(activeMask.lumaMax - DEFAULT_LUMA_MAX) > 1e-4}
            commitLabel="Luminance Range Max" onCommit={onCommit}
            onChange={(v) => handleLumaMaxChange(activeMask, v)}
            onReset={() => handleLumaMaxReset(activeMask)}
          />
          <MaskSliderRow
            id="dk-slider-mask-feather" testKey="feather" label="Feather"
            value={activeMask.feather} displayValue={String(Math.round(activeMask.feather))}
            min={0} max={100} step={1} disabled={disabled}
            modified={Math.abs(activeMask.feather - DEFAULT_LUMINANCE_FEATHER) > 1e-4}
            commitLabel="Mask Feather" onCommit={onCommit}
            onChange={(feather) => onChangeGeometry(activeMask.id, { feather })}
            onReset={() => handleFeatherReset(activeMask)}
          />
        </div>
      )}

      {activeMask.type === "colorRange" && (
        <div className="mask-geometry-block">
          <div className="mask-color-range-header">
            <div className="mask-sub-header">Color Range</div>
            <button
              type="button"
              data-testid="btn-mask-color-picker"
              className={`mask-color-picker-btn ${isColorPickerActive ? "is-active" : ""}`.trim()}
              aria-pressed={isColorPickerActive}
              disabled={disabled}
              onClick={() => onToggleColorPicker?.()}
              title="Sample target color directly from the photo (Esc to cancel)"
            >
              <Pipette size={11} />
              <span>{isColorPickerActive ? "Click photo to pick…" : "Pick Color"}</span>
            </button>
          </div>
          <div
            className="mask-color-hue-bar"
            aria-hidden="true"
            title={`Target Hue: ${Math.round(activeMask.colorHue)}° ±${Math.round(activeMask.colorRange)}°`}
            style={{
              position: "relative", height: 6, borderRadius: 3, marginBottom: 8,
              background: "linear-gradient(to right,#ff3333,#ffff33,#33ff33,#33ffff,#3333ff,#ff33ff,#ff3333)",
            }}
          >
            <div
              style={{
                position: "absolute", top: -2, width: 4, height: 10, marginLeft: -2,
                borderRadius: 2, background: "#fff", border: "1px solid #141414",
                left: `${(activeMask.colorHue / 360) * 100}%`,
              }}
            />
          </div>
          <MaskSliderRow
            id="dk-slider-mask-colorHue" testKey="colorHue" label="Target Hue"
            value={activeMask.colorHue} displayValue={`${Math.round(activeMask.colorHue)}°`}
            min={0} max={360} step={1} disabled={disabled}
            modified={Math.abs(activeMask.colorHue - DEFAULT_COLOR_HUE) > 1e-4}
            commitLabel="Color Range Hue" onCommit={onCommit}
            onChange={(colorHue) => onChangeGeometry(activeMask.id, { colorHue })}
            onReset={() => resetColorRangeField(activeMask, { colorHue: DEFAULT_COLOR_HUE }, "Reset Color Range Hue")}
          />
          <MaskSliderRow
            id="dk-slider-mask-colorRange" testKey="colorRange" label="Hue Range"
            value={activeMask.colorRange} displayValue={`±${Math.round(activeMask.colorRange)}°`}
            min={5} max={90} step={1} disabled={disabled}
            modified={Math.abs(activeMask.colorRange - DEFAULT_COLOR_RANGE) > 1e-4}
            commitLabel="Color Range Width" onCommit={onCommit}
            onChange={(colorRange) => onChangeGeometry(activeMask.id, { colorRange })}
            onReset={() => resetColorRangeField(activeMask, { colorRange: DEFAULT_COLOR_RANGE }, "Reset Color Range Width")}
          />
          <MaskSliderRow
            id="dk-slider-mask-colorSatMin" testKey="colorSatMin" label="Min Saturation"
            value={activeMask.colorSatMin} displayValue={`${Math.round(activeMask.colorSatMin * 100)}%`}
            min={0} max={1} step={0.01} disabled={disabled}
            modified={Math.abs(activeMask.colorSatMin - DEFAULT_COLOR_SAT_MIN) > 1e-4}
            commitLabel="Color Range Min Saturation" onCommit={onCommit}
            onChange={(colorSatMin) => onChangeGeometry(activeMask.id, { colorSatMin })}
            onReset={() => resetColorRangeField(activeMask, { colorSatMin: DEFAULT_COLOR_SAT_MIN }, "Reset Color Range Min Saturation")}
          />
          <MaskSliderRow
            id="dk-slider-mask-colorFeather" testKey="colorFeather" label="Feather"
            value={activeMask.colorFeather} displayValue={String(Math.round(activeMask.colorFeather))}
            min={0} max={100} step={1} disabled={disabled}
            modified={Math.abs(activeMask.colorFeather - DEFAULT_COLOR_FEATHER) > 1e-4}
            commitLabel="Color Range Feather" onCommit={onCommit}
            onChange={(colorFeather) => onChangeGeometry(activeMask.id, { colorFeather })}
            onReset={() => resetColorRangeField(activeMask, { colorFeather: DEFAULT_COLOR_FEATHER }, "Reset Color Range Feather")}
          />
        </div>
      )}

      {activeMask.type === "alphaMap" && (
        <div className="mask-geometry-block" data-testid="mask-alphamap-controls">
          <div className="mask-brush-header">
            <div className="mask-sub-header">AI Mask Refinement</div>
            <button
              type="button"
              data-testid="btn-alphamap-refine-brush"
              aria-pressed={brushSettings.refineAlphaMap}
              disabled={disabled}
              className={`mask-brush-toggle-btn ${brushSettings.refineAlphaMap ? "is-active" : ""}`.trim()}
              onClick={() => setBrushToolSettings({ refineAlphaMap: !brushSettings.refineAlphaMap })}
              title="Paint (Add) or Alt-drag (Erase) directly on top of this AI mask"
            >
              <Brush size={11} />
              <span>{brushSettings.refineAlphaMap ? "Done Brushing" : "Refine Brush"}</span>
            </button>
          </div>
          <MaskSliderRow
            id="dk-slider-mask-density" testKey="density" label="Density"
            value={activeMask.density ?? 100} displayValue={`${Math.round(activeMask.density ?? 100)}%`}
            min={0} max={100} step={1} disabled={disabled}
            modified={Math.abs((activeMask.density ?? 100) - 100) > 1e-4}
            commitLabel="Mask Density" onCommit={onCommit}
            onChange={(density) => onChangeGeometry(activeMask.id, { density })}
            onReset={() => {
              onChangeGeometry(activeMask.id, { density: 100 });
              onCommit("Reset Mask Density");
            }}
          />
          <MaskSliderRow
            id="dk-slider-mask-refineEdge" testKey="refineEdge" label="Refine Edge"
            value={activeMask.refineEdge ?? 0}
            displayValue={(activeMask.refineEdge ?? 0) > 0 ? `+${Math.round(activeMask.refineEdge ?? 0)}` : String(Math.round(activeMask.refineEdge ?? 0))}
            min={-100} max={100} step={1} disabled={disabled} isBipolar
            modified={Math.abs(activeMask.refineEdge ?? 0) > 1e-4}
            commitLabel="Mask Refine Edge" onCommit={onCommit}
            onChange={(refineEdge) => onChangeGeometry(activeMask.id, { refineEdge })}
            onReset={() => {
              onChangeGeometry(activeMask.id, { refineEdge: 0 });
              onCommit("Reset Mask Refine Edge");
            }}
          />
        </div>
      )}

      {isBrushPaintActive(activeMask, brushSettings) && (
        <div className="mask-geometry-block mask-brush-controls">
          <div className="mask-brush-header">
            <div className="mask-sub-header">
              {activeBrushSubMask
                ? activeBrushSubMask.op === "subtract"
                  ? "Subtract Brush Sub-Mask"
                  : activeBrushSubMask.op === "intersect"
                    ? "Intersect Brush Sub-Mask"
                    : "Add Brush Sub-Mask"
                : activeMask.type === "alphaMap"
                  ? "Brush Touch-Up (AI Mask)"
                  : "Freehand Brush"}
            </div>
            <span className="mask-brush-count-badge tabular-nums">
              {activeBrushStrokes.length}/32 segs
            </span>
          </div>
          <div className="mask-brush-actions-row">
            {activeBrushSubMask ? (
              <button
                type="button"
                data-testid="btn-submask-brush-done"
                disabled={disabled}
                className="mask-brush-toggle-btn is-active"
                onClick={() => setBrushToolSettings({ activeSubMaskId: null })}
                title="Finish painting this composable brush sub-mask"
              >
                <Brush size={11} />
                <span>Done Painting</span>
              </button>
            ) : (
              <button
                type="button"
                data-testid="btn-brush-erase-toggle"
                aria-pressed={brushSettings.erase}
                disabled={disabled}
                className={`mask-brush-toggle-btn ${brushSettings.erase ? "is-erase" : ""}`}
                onClick={() => setBrushToolSettings({ erase: !brushSettings.erase })}
                title="Toggle Paint / Erase brush mode (or hold Alt while dragging)"
              >
                {brushSettings.erase ? <Eraser size={11} /> : <Brush size={11} />}
                <span>{brushSettings.erase ? "Erase (Alt)" : "Paint"}</span>
              </button>
            )}
            <button
              type="button"
              data-testid="btn-brush-clear-strokes"
              disabled={disabled || activeBrushStrokes.length === 0}
              className="mask-brush-clear-btn"
              onClick={() => {
                if (activeBrushSubMask) {
                  const nextSubs = (activeMask.subMasks ?? []).map((s) =>
                    s.id === activeBrushSubMask.id ? { ...s, brushStrokes: [] } : s
                  );
                  onChangeGeometry(activeMask.id, { subMasks: nextSubs });
                  onCommit("Clear Sub-Mask Brush Strokes");
                } else {
                  onChangeGeometry(
                    activeMask.id,
                    { brushStrokes: [] } as unknown as MaskGeometryPatch
                  );
                  onCommit("Clear Brush Strokes");
                }
              }}
              title="Clear all painted brush strokes on this mask"
            >
              <Trash2 size={11} />
              <span>Clear</span>
            </button>
          </div>
          <PrecisionSlider
            id="dk-slider-brush-radius" sliderKey="brush-radius" label="Size"
            value={brushSettings.radiusPct} min={1} max={25} step={1}
            defaultValue={DEFAULT_BRUSH_TOOL_SETTINGS.radiusPct}
            formatValue={(v) => `${Math.round(v)}%`} disabled={disabled}
            labelTitle="Brush radius (% of image height) — [ / ] to resize, double-click to reset"
            sliderTitle="Brush Size ([ / ] to resize)"
            onChange={(radiusPct) => setBrushToolSettings({ radiusPct })}
            onReset={() => setBrushToolSettings({ radiusPct: DEFAULT_BRUSH_TOOL_SETTINGS.radiusPct })}
          />
          <PrecisionSlider
            id="dk-slider-brush-feather" sliderKey="brush-feather" label="Feather"
            value={brushSettings.feather} min={0} max={100} step={1}
            defaultValue={DEFAULT_BRUSH_TOOL_SETTINGS.feather}
            formatValue={(v) => String(Math.round(v))} disabled={disabled}
            labelTitle="Brush edge softness — double-click to reset"
            onChange={(feather) => setBrushToolSettings({ feather })}
            onReset={() => setBrushToolSettings({ feather: DEFAULT_BRUSH_TOOL_SETTINGS.feather })}
          />
          <PrecisionSlider
            id="dk-slider-brush-flow" sliderKey="brush-flow" label="Flow"
            value={brushSettings.flow} min={1} max={100} step={1}
            defaultValue={DEFAULT_BRUSH_TOOL_SETTINGS.flow}
            formatValue={(v) => `${Math.round(v)}%`} disabled={disabled}
            labelTitle="Brush opacity per pass — double-click to reset"
            onChange={(flow) => setBrushToolSettings({ flow })}
            onReset={() => setBrushToolSettings({ flow: DEFAULT_BRUSH_TOOL_SETTINGS.flow })}
          />
        </div>
      )}
    </>
  );
};
