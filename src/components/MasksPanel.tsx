import React, { useEffect, useRef, useState } from "react";
import {
  Brush,
  ChevronDown,
  ChevronRight,
  CloudSun,
  Focus,
  Layers,
  Minus,
  Plus,
  RotateCcw,
  X,
} from "lucide-react";
import { useDevelop } from "../store/DevelopContext";
import { useOptionalViewport } from "../store/ViewportContext";
import { useUi } from "../store/UiContext";
import { runAutoSkyMaskClick } from "../engine/autoSkyMask";
import { runAutoSubjectMaskClick } from "../engine/autoSubjectMask";
import {
  MASK_ADJUSTMENT_SPECS, MAX_MASK_LAYERS, MAX_SUB_MASKS, MaskAdjustmentKey, MaskBooleanOp,
  MaskGeometryPatch, MaskLayer, MaskSubComponentType, MaskType,
  clampMaskAdjustmentValue, createDefaultSubMask, formatMaskAdjustmentValue, hasMaskAdjustments,
} from "../types/maskTypes";
import { MaskLayerList } from "./MaskLayerList";
import { MaskIntersectControls } from "./MaskIntersectControls";
import { MaskRangeControls, MaskSliderRow } from "./MaskRangeControls";
import { setBrushToolSettings, useBrushToolSettings } from "./brushPaintHelper";
import {
  MASK_OVERLAY_LABELS,
  MASK_OVERLAY_MODES,
  MASK_OVERLAY_SWATCH_COLORS,
  setMaskOverlayMode,
  useMaskOverlayMode,
} from "./MaskCanvasOverlay";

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
  const { showToast } = useUi();
  const isDisabled = props.disabled || props.masks.length >= MAX_MASK_LAYERS;
  const makeDeps = () => ({
    ...props,
    getBuffer: () => props.getBuffer(selectedPhoto?.id),
    updateEditPatch,
    onNotify: (msg: string, detail?: string, type?: "info" | "success" | "error") =>
      showToast(msg, detail, type),
  });
  return (
    <>
      <button
        type="button" data-testid="btn-auto-mask-sky" className="masks-add-btn masks-auto-sky-btn"
        style={{ width: "100%", justifyContent: "center" }}
        disabled={isDisabled} onClick={() => runAutoSkyMaskClick(makeDeps())}
        title="One-click Auto Mask Sky (2D geodesic + RGB guided-filter matte)"
      >
        <CloudSun size={12} /><span>Auto Sky</span>
      </button>
      <button
        type="button" data-testid="btn-auto-mask-subject" className="masks-add-btn masks-auto-subject-btn"
        style={{ width: "100%", justifyContent: "center" }}
        disabled={isDisabled} onClick={() => runAutoSubjectMaskClick(makeDeps())}
        title="One-click Auto Mask Subject (2D MBD + GrabCut-lite + guided-filter matte)"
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
  const overlayMode = useMaskOverlayMode();
  const overlayVisibleRef = useRef(showMaskOverlay);
  overlayVisibleRef.current = showMaskOverlay;
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isColorPickerActive =
    maskColorPickerActive ?? viewportCtx?.maskColorPickerActive ?? false;
  const handleToggleColorPicker =
    onToggleMaskColorPicker ?? viewportCtx?.toggleMaskColorPicker;

  useEffect(() => {
    if (activeMaskId || viewportCtx?.maskMode) setIsOpen(true);
  }, [activeMaskId, viewportCtx?.maskMode]);
  useEffect(() => () => { if (flashTimerRef.current) clearTimeout(flashTimerRef.current); }, []);

  const activeMask = masks.find((layer) => layer.id === activeMaskId) ?? null;
  const activeHasAdjustments = activeMask ? hasMaskAdjustments(activeMask.adjustments) : false;
  const brushSettings = useBrushToolSettings();
  const activeSubMasks = activeMask?.subMasks ?? [];

  const handleAddSubMask = (op: MaskBooleanOp, type: MaskSubComponentType) => {
    if (!activeMask || disabled || activeSubMasks.length >= MAX_SUB_MASKS) return;
    const sub = createDefaultSubMask(op, type);
    const nextSubs = [...activeSubMasks, sub];
    onChangeGeometry(activeMask.id, { subMasks: nextSubs });
    const label =
      op === "add"
        ? "Add Brush Sub-Mask"
        : op === "subtract"
          ? "Subtract Brush Sub-Mask"
          : "Intersect Sub-Mask";
    onCommit(label);
    if (type === "brush") {
      setBrushToolSettings({ activeSubMaskId: sub.id, erase: false });
    }
  };

  const handleToggleSubMask = (subId: string) => {
    if (!activeMask || disabled) return;
    const nextSubs = activeSubMasks.map((s) =>
      s.id === subId ? { ...s, enabled: s.enabled === false ? true : false } : s
    );
    onChangeGeometry(activeMask.id, { subMasks: nextSubs });
    onCommit("Toggle Sub-Mask");
  };

  const handleRemoveSubMask = (subId: string) => {
    if (!activeMask || disabled) return;
    const nextSubs = activeSubMasks.filter((s) => s.id !== subId);
    if (brushSettings.activeSubMaskId === subId) {
      setBrushToolSettings({ activeSubMaskId: null });
    }
    onChangeGeometry(activeMask.id, { subMasks: nextSubs });
    onCommit("Remove Sub-Mask");
  };

  const resetSingleLocalSlider = (maskId: string, key: MaskAdjustmentKey, label: string) => {
    if (disabled) return;
    onChangeAdjustment(maskId, key, 0);
    onCommit(`Reset Mask ${label}`);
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
                title={`Toggle ${MASK_OVERLAY_LABELS[overlayMode]} Mask Overlay preview (O)`}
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
                <span
                  className="mask-overlay-swatch"
                  style={{ backgroundColor: MASK_OVERLAY_SWATCH_COLORS[overlayMode] }}
                  aria-hidden="true"
                />
                <span className="mask-overlay-label">
                  Show {MASK_OVERLAY_LABELS[overlayMode]} Overlay
                </span>
                <kbd className="mask-shortcut-kbd">O</kbd>
              </label>

              <div
                className="mask-overlay-mode-selector"
                data-testid="mask-overlay-mode-selector"
                role="group"
                aria-label="Mask Overlay Mode"
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(3, minmax(0, 1fr))",
                  gap: "3px",
                  marginTop: "4px",
                  marginBottom: "6px",
                  padding: "2px",
                  borderRadius: "6px",
                  background: "rgba(255, 255, 255, 0.04)",
                  border: "1px solid rgba(255, 255, 255, 0.08)",
                }}
              >
                {MASK_OVERLAY_MODES.map((mode) => {
                  const active = overlayMode === mode;
                  return (
                    <button
                      key={mode}
                      type="button"
                      data-testid={`mask-overlay-mode-${mode}`}
                      aria-pressed={active}
                      disabled={disabled}
                      onClick={() => setMaskOverlayMode(mode)}
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        justifyContent: "center",
                        gap: "4px",
                        height: "22px",
                        padding: "0 4px",
                        border: "none",
                        borderRadius: "4px",
                        fontSize: "10px",
                        fontWeight: active ? 600 : 500,
                        cursor: disabled ? "not-allowed" : "pointer",
                        background: active ? "var(--accent, #3b82f6)" : "transparent",
                        color: active ? "#ffffff" : "var(--text-secondary, #a3a3a3)",
                        whiteSpace: "nowrap",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                      }}
                      title={`Mask Overlay: ${MASK_OVERLAY_LABELS[mode]}`}
                    >
                      <span
                        aria-hidden="true"
                        style={{
                          width: "7px",
                          height: "7px",
                          borderRadius: "999px",
                          backgroundColor: MASK_OVERLAY_SWATCH_COLORS[mode],
                          border: "1px solid rgba(0, 0, 0, 0.45)",
                          flexShrink: 0,
                        }}
                      />
                      <span>{MASK_OVERLAY_LABELS[mode]}</span>
                    </button>
                  );
                })}
              </div>

              <div
                className="mask-geometry-block mask-composable-block"
                data-testid="mask-composable-section"
              >
                <div className="mask-sub-header" style={{ marginBottom: 5 }}>
                  Refine Mask (Boolean)
                </div>
                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns: "repeat(3, minmax(0, 1fr))",
                    gap: "4px",
                  }}
                >
                  <button
                    type="button"
                    data-testid="btn-submask-add-brush"
                    className="masks-add-btn"
                    style={{ justifyContent: "center", fontSize: "10px", padding: "4px 4px" }}
                    disabled={disabled || activeSubMasks.length >= MAX_SUB_MASKS}
                    onClick={() => handleAddSubMask("add", "brush")}
                    title="Add to this mask with a composable brush sub-mask"
                  >
                    <Plus size={10} />
                    <span>Add Brush</span>
                  </button>
                  <button
                    type="button"
                    data-testid="btn-submask-subtract-brush"
                    className="masks-add-btn"
                    style={{ justifyContent: "center", fontSize: "10px", padding: "4px 4px" }}
                    disabled={disabled || activeSubMasks.length >= MAX_SUB_MASKS}
                    onClick={() => handleAddSubMask("subtract", "brush")}
                    title="Subtract / erase from this mask with a composable brush sub-mask"
                  >
                    <Minus size={10} />
                    <span>Subtract Brush</span>
                  </button>
                  <button
                    type="button"
                    data-testid="btn-submask-intersect"
                    className="masks-add-btn"
                    style={{ justifyContent: "center", fontSize: "10px", padding: "4px 4px" }}
                    disabled={disabled || activeSubMasks.length >= MAX_SUB_MASKS}
                    onClick={() => handleAddSubMask("intersect", "radial")}
                    title="Intersect this mask with a composable radial sub-mask"
                  >
                    <span>∩ Intersect</span>
                  </button>
                </div>

                {activeSubMasks.length > 0 && (
                  <div
                    data-testid="mask-submasks-list"
                    style={{ display: "flex", flexDirection: "column", gap: "3px", marginTop: "6px" }}
                  >
                    {activeSubMasks.map((sub, idx) => {
                      const isPainting = brushSettings.activeSubMaskId === sub.id;
                      const opBadge =
                        sub.op === "add" ? "+ Add" : sub.op === "subtract" ? "− Sub" : "∩ Int";
                      const typeLabel =
                        sub.type === "brush" ? "Brush" : sub.type === "radial" ? "Radial" : "Linear";
                      return (
                        <div
                          key={sub.id}
                          data-testid={`submask-row-${idx}`}
                          style={{
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "space-between",
                            gap: "4px",
                            padding: "3px 6px",
                            borderRadius: "4px",
                            fontSize: "10px",
                            background: isPainting
                              ? "rgba(59, 130, 246, 0.22)"
                              : "rgba(255, 255, 255, 0.04)",
                            border: isPainting
                              ? "1px solid rgba(59, 130, 246, 0.55)"
                              : "1px solid rgba(255, 255, 255, 0.07)",
                            opacity: sub.enabled === false ? 0.5 : 1,
                          }}
                        >
                          <button
                            type="button"
                            disabled={disabled}
                            onClick={() => {
                              if (sub.type === "brush") {
                                setBrushToolSettings({
                                  activeSubMaskId: isPainting ? null : sub.id,
                                  erase: false,
                                });
                              } else {
                                handleToggleSubMask(sub.id);
                              }
                            }}
                            style={{
                              display: "inline-flex",
                              alignItems: "center",
                              gap: "4px",
                              background: "transparent",
                              border: "none",
                              color: "inherit",
                              cursor: disabled ? "not-allowed" : "pointer",
                              padding: 0,
                              fontSize: "10px",
                            }}
                            title={
                              sub.type === "brush"
                                ? isPainting
                                  ? "Stop painting this sub-mask"
                                  : "Click to paint into this sub-mask"
                                : "Toggle sub-mask enabled"
                            }
                          >
                            {sub.type === "brush" && <Brush size={10} />}
                            <span style={{ fontWeight: 600 }}>{opBadge}</span>
                            <span>{typeLabel}</span>
                          </button>
                          <button
                            type="button"
                            data-testid={`btn-remove-submask-${idx}`}
                            disabled={disabled}
                            onClick={() => handleRemoveSubMask(sub.id)}
                            style={{
                              display: "inline-flex",
                              alignItems: "center",
                              background: "transparent",
                              border: "none",
                              color: "var(--text-secondary, #a3a3a3)",
                              cursor: disabled ? "not-allowed" : "pointer",
                              padding: "1px",
                            }}
                            title="Remove sub-mask"
                            aria-label="Remove sub-mask"
                          >
                            <X size={10} />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              <MaskRangeControls
                activeMask={activeMask}
                disabled={disabled}
                isColorPickerActive={isColorPickerActive}
                onToggleColorPicker={handleToggleColorPicker}
                onChangeGeometry={onChangeGeometry}
                onCommit={onCommit}
              />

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
                    const val = activeMask.adjustments[spec.key] ?? 0;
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
                        onChange={(nextVal) => {
                          if (flashTimerRef.current) {
                            clearTimeout(flashTimerRef.current);
                            flashTimerRef.current = null;
                            if (overlayVisibleRef.current) onToggleOverlay();
                          }
                          onChangeAdjustment(
                            activeMask.id,
                            spec.key,
                            clampMaskAdjustmentValue(spec.key, nextVal)
                          );
                        }}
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
