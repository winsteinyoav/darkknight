import React, { useEffect, useRef, useState } from "react";
import {
  Brush, ChevronDown, ChevronRight, CloudSun, Eraser, Focus, Layers, Pipette, RotateCcw, Trash2,
} from "lucide-react";
import { useDevelop } from "../store/DevelopContext";
import { useOptionalViewport } from "../store/ViewportContext";
import { runAutoSkyMaskClick } from "../engine/autoSkyMask";
import { runAutoSubjectMaskClick } from "../engine/autoSubjectMask";
import {
  DEFAULT_COLOR_FEATHER, DEFAULT_COLOR_HUE, DEFAULT_COLOR_RANGE, DEFAULT_COLOR_SAT_MIN,
  DEFAULT_LUMA_MAX, DEFAULT_LUMA_MIN, DEFAULT_LUMINANCE_FEATHER, DEFAULT_RADIAL_FEATHER,
  MASK_ADJUSTMENT_SPECS, MAX_MASK_LAYERS, MaskAdjustmentKey, MaskGeometryPatch, MaskLayer,
  MaskType, clampMaskAdjustmentValue, formatMaskAdjustmentValue, hasMaskAdjustments,
} from "../types/maskTypes";
import { MaskLayerList } from "./MaskLayerList";
import { MaskIntersectControls } from "./MaskIntersectControls";
import { PrecisionSlider } from "./PrecisionSlider";
import {
  DEFAULT_BRUSH_TOOL_SETTINGS,
  getMaskBrushStrokes,
  isBrushMask,
  setBrushToolSettings,
  useBrushToolSettings,
} from "./brushPaintHelper";

const ARROW_KEYS = new Set(["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"]);

export interface MasksPanelProps {
  masks: readonly MaskLayer[];
  activeMaskId: string | null;
  showMaskOverlay: boolean;
  disabled?: boolean;
  onAddMask: (type: MaskType) => void;
  onSelectMask: (id: string | null) => void;
  onToggleOverlay: () => void;
  onToggleEnabled: (id: string) => void;
  onToggleInverted: (id: string) => void;
  onDuplicateMask: (id: string) => void;
  onDeleteMask: (id: string) => void;
  onChangeGeometry: (id: string, patch: MaskGeometryPatch) => void;
  onChangeAdjustment: (id: string, key: MaskAdjustmentKey, value: number) => void;
  onCommit: (label?: string) => void;
  onResetMaskAdjustments: (id: string) => void;
  maskColorPickerActive?: boolean;
  onToggleMaskColorPicker?: () => void;
  defaultOpen?: boolean;
}

interface MaskSliderRowProps {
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

const MaskSliderRow: React.FC<MaskSliderRowProps> = ({
  id, testKey, label, value, displayValue, min, max, step, modified, disabled,
  commitLabel, rowClassName = "", trackClass = "", isBipolar = false,
  onChange, onCommit, onReset,
}) => (
  <div className={`slider-row ${rowClassName} ${modified ? "is-modified" : ""}`.trim()}>
    <div className="slider-row-top">
      <label
        htmlFor={id}
        data-testid={`slider-label-mask-${testKey}`}
        className="slider-label"
        onDoubleClick={onReset}
        title={`Double-click to reset ${label}`}
      >
        {label}
      </label>
      <span
        data-testid={`slider-value-mask-${testKey}`}
        className="slider-value tabular-nums"
        onDoubleClick={onReset}
        title="Double-click to reset"
      >
        {displayValue}
      </span>
    </div>
    <div className="slider-track-wrap">
      {isBipolar && <div className="slider-center-tick" aria-hidden="true" />}
      <input
        id={id}
        type="range"
        data-testid={`slider-mask-${testKey}`}
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        className={`dk-range develop-range ${trackClass}`.trim()}
        onChange={(e) => onChange(Number(e.target.value))}
        onPointerUp={() => onCommit(commitLabel)}
        onMouseUp={() => onCommit(commitLabel)}
        onBlur={() => onCommit(commitLabel)}
        onKeyUp={(e) => {
          if (ARROW_KEYS.has(e.key)) onCommit(commitLabel);
        }}
        onDoubleClick={onReset}
      />
    </div>
  </div>
);

interface AutoMaskBtnsProps {
  masks: readonly MaskLayer[];
  disabled: boolean;
  showMaskOverlay: boolean;
  maskMode: boolean;
  getBuffer: (photoId?: string | null) => ReturnType<NonNullable<ReturnType<typeof useOptionalViewport>>["getSourceAnalysisBuffer"]>;
  onSelectMask: (id: string) => void;
  toggleMaskMode?: () => void;
  onToggleOverlay: () => void;
  flashTimerRef: React.MutableRefObject<ReturnType<typeof setTimeout> | null>;
  overlayVisibleRef: React.MutableRefObject<boolean>;
}

const ConnectedAutoMaskButtons: React.FC<AutoMaskBtnsProps> = (props) => {
  const { updateEditPatch, selectedPhoto } = useDevelop();
  const isDisabled = props.disabled || props.masks.length >= MAX_MASK_LAYERS;
  const makeDeps = () => ({
    ...props,
    getBuffer: () => props.getBuffer(selectedPhoto?.id),
    updateEditPatch,
  });
  return (
    <>
      <button
        type="button" data-testid="btn-auto-mask-sky" className="masks-add-btn masks-auto-sky-btn"
        style={{ width: "100%", justifyContent: "center" }}
        disabled={isDisabled} onClick={() => runAutoSkyMaskClick(makeDeps())}
        title="One-click Auto Mask Sky (2D horizon + sky chromaticity detector)"
      >
        <CloudSun size={12} /><span>Auto Sky</span>
      </button>
      <button
        type="button" data-testid="btn-auto-mask-subject" className="masks-add-btn masks-auto-subject-btn"
        style={{ width: "100%", justifyContent: "center" }}
        disabled={isDisabled} onClick={() => runAutoSubjectMaskClick(makeDeps())}
        title="One-click Auto Mask Subject (Frequency-Tuned Lab saliency detector)"
      >
        <Focus size={12} /><span>Auto Subject</span>
      </button>
    </>
  );
};

export const MasksPanel: React.FC<MasksPanelProps> = ({
  masks, activeMaskId, showMaskOverlay, disabled = false,
  onAddMask, onSelectMask, onToggleOverlay, onToggleEnabled, onToggleInverted,
  onDuplicateMask, onDeleteMask, onChangeGeometry, onChangeAdjustment, onCommit,
  onResetMaskAdjustments, maskColorPickerActive, onToggleMaskColorPicker, defaultOpen = true,
}) => {
  const [isOpen, setIsOpen] = useState<boolean>(defaultOpen);
  const viewportCtx = useOptionalViewport();
  const overlayVisibleRef = useRef(showMaskOverlay);
  overlayVisibleRef.current = showMaskOverlay;
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isColorPickerActive =
    maskColorPickerActive ?? viewportCtx?.maskColorPickerActive ?? false;
  const handleToggleColorPicker =
    onToggleMaskColorPicker ?? viewportCtx?.toggleMaskColorPicker;

  useEffect(() => {
    if (activeMaskId) setIsOpen(true);
  }, [activeMaskId]);
  useEffect(() => () => { if (flashTimerRef.current) clearTimeout(flashTimerRef.current); }, []);

  const activeMask = masks.find((layer) => layer.id === activeMaskId) ?? null;
  const activeHasAdjustments = activeMask ? hasMaskAdjustments(activeMask.adjustments) : false;
  const brushSettings = useBrushToolSettings();
  const activeBrushStrokes = getMaskBrushStrokes(activeMask);

  const resetSingleLocalSlider = (maskId: string, key: MaskAdjustmentKey, label: string) => {
    if (disabled) return;
    onChangeAdjustment(maskId, key, 0);
    onCommit(`Reset Mask ${label}`);
  };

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
    <section
      className="accordion-section masks-panel-section"
      data-testid="panel-masks"
      data-expanded={isOpen ? "true" : "false"}
    >
      <div
        className="accordion-header masks-accordion-header"
        role="button"
        tabIndex={0}
        aria-expanded={isOpen}
        data-testid="accordion-header-masks"
        onClick={() => setIsOpen((open) => !open)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            setIsOpen((open) => !open);
          }
        }}
      >
        <span className="accordion-title">
          {isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          <Layers size={12} className="accordion-icon" />
          <span>Masking{masks.length > 0 ? ` (${masks.length})` : ""}</span>
        </span>
        <span className="masks-header-indicators">
          {showMaskOverlay && activeMask && (
            <span className="masks-ruby-dot" title="Ruby-Red Mask Overlay active (O)" aria-hidden="true" />
          )}
          {masks.length > 0 && (
            <span
              className="masks-active-dot"
              title={`${masks.length} mask layer${masks.length === 1 ? "" : "s"}`}
              aria-hidden="true"
            />
          )}
        </span>
      </div>

      {isOpen && (
        <div className="masks-panel-body">
          <div className="masks-ai-row" style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 5, marginBottom: 6 }}>
            {viewportCtx ? (
              <ConnectedAutoMaskButtons
                masks={masks} disabled={disabled} showMaskOverlay={showMaskOverlay}
                maskMode={viewportCtx.maskMode} getBuffer={viewportCtx.getSourceAnalysisBuffer}
                onSelectMask={onSelectMask} toggleMaskMode={viewportCtx.toggleMaskMode}
                onToggleOverlay={onToggleOverlay} flashTimerRef={flashTimerRef} overlayVisibleRef={overlayVisibleRef}
              />
            ) : (
              <>
                <button type="button" data-testid="btn-auto-mask-sky" className="masks-add-btn masks-auto-sky-btn" style={{ width: "100%", justifyContent: "center" }} disabled={disabled || masks.length >= MAX_MASK_LAYERS} onClick={() => onAddMask("linear")} title="One-click Auto Mask Sky (2D horizon + sky chromaticity detector)">
                  <CloudSun size={12} /><span>Auto Sky</span>
                </button>
                <button type="button" data-testid="btn-auto-mask-subject" className="masks-add-btn masks-auto-subject-btn" style={{ width: "100%", justifyContent: "center" }} disabled={disabled || masks.length >= MAX_MASK_LAYERS} onClick={() => onAddMask("radial")} title="One-click Auto Mask Subject (Frequency-Tuned Lab saliency detector)">
                  <Focus size={12} /><span>Auto Subject</span>
                </button>
              </>
            )}
          </div>
          <MaskLayerList
            masks={masks}
            activeMaskId={activeMaskId}
            disabled={disabled}
            onAddMask={onAddMask}
            onSelectMask={onSelectMask}
            onToggleEnabled={onToggleEnabled}
            onToggleInverted={onToggleInverted}
            onDuplicateMask={onDuplicateMask}
            onDeleteMask={onDeleteMask}
          />

          {activeMask && (
            <div className="mask-active-editor">
              <label
                className={`mask-overlay-row ${showMaskOverlay ? "is-overlay-active" : ""}`}
                title="Toggle Ruby-Red Mask Overlay preview (O)"
              >
                <input
                  type="checkbox"
                  data-testid="mask-overlay-toggle"
                  checked={showMaskOverlay}
                  disabled={disabled}
                  onChange={() => {
                    if (flashTimerRef.current) {
                      clearTimeout(flashTimerRef.current);
                      flashTimerRef.current = null;
                    }
                    onToggleOverlay();
                  }}
                />
                <span className="mask-overlay-swatch" aria-hidden="true" />
                <span className="mask-overlay-label">Show Red Overlay</span>
                <kbd className="mask-shortcut-kbd">O</kbd>
              </label>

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
                      onClick={() => handleToggleColorPicker?.()}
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

              {isBrushMask(activeMask) && (
                <div className="mask-geometry-block mask-brush-controls">
                  <div className="mask-brush-header">
                    <div className="mask-sub-header">Freehand Brush</div>
                    <span className="mask-brush-count-badge tabular-nums">
                      {activeBrushStrokes.length}/32 segs
                    </span>
                  </div>
                  <div className="mask-brush-actions-row">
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
                    <button
                      type="button"
                      data-testid="btn-brush-clear-strokes"
                      disabled={disabled || activeBrushStrokes.length === 0}
                      className="mask-brush-clear-btn"
                      onClick={() => {
                        onChangeGeometry(
                          activeMask.id,
                          { brushStrokes: [] } as unknown as MaskGeometryPatch
                        );
                        onCommit("Clear Brush Strokes");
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

              <MaskIntersectControls
                mask={activeMask}
                disabled={disabled}
                onChangeGeometry={onChangeGeometry}
                onCommit={onCommit}
              />

              <div className="mask-adjustments-block">
                <div className="mask-adjustments-header">
                  <span className="mask-sub-header">Local Adjustments</span>
                  <button
                    type="button"
                    data-testid="btn-reset-mask-adjustments"
                    className="mask-reset-btn"
                    disabled={disabled || !activeHasAdjustments}
                    onClick={() => onResetMaskAdjustments(activeMask.id)}
                    title="Reset all local adjustments on this mask"
                  >
                    <RotateCcw size={10} />
                    <span>Reset Mask Edits</span>
                  </button>
                </div>

                <div className="mask-sliders-list">
                  {MASK_ADJUSTMENT_SPECS.map((spec) => {
                    const val = activeMask.adjustments[spec.key];
                    return (
                      <MaskSliderRow
                        key={spec.key}
                        id={`dk-slider-mask-${spec.key}`}
                        testKey={spec.key}
                        label={spec.label}
                        value={val}
                        displayValue={formatMaskAdjustmentValue(spec.key, val)}
                        min={spec.min}
                        max={spec.max}
                        step={spec.step}
                        modified={Math.abs(val) > 1e-4}
                        disabled={disabled}
                        commitLabel={`Mask ${spec.label}`}
                        rowClassName="mask-slider-row"
                        trackClass={spec.trackClass}
                        isBipolar={spec.min < 0}
                        onChange={(nextVal) =>
                          onChangeAdjustment(
                            activeMask.id,
                            spec.key,
                            clampMaskAdjustmentValue(spec.key, nextVal)
                          )
                        }
                        onCommit={onCommit}
                        onReset={() =>
                          resetSingleLocalSlider(activeMask.id, spec.key, spec.label)
                        }
                      />
                    );
                  })}
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
};
