import React, { useCallback, useEffect, useRef } from "react";
import {
  ClipboardPaste,
  Copy,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Wand2,
} from "lucide-react";
import {
  ClippingThresholdMode,
  DEFAULT_EDIT_SETTINGS,
  EDIT_SLIDER_SPECS,
  EditSettingKey,
  EditSettings,
  SliderSpec,
  formatEditValue,
  hasEdits,
} from "../types/darkknight";
import {
  useDevelop,
  useMediaCache,
  useUi,
  useViewport,
} from "../store/useDarkKnightStore";
import { usePhotoPreview } from "../services/mediaCache";
import { Histogram } from "./Histogram";
import { DevelopColorAccordion } from "./DevelopColorAccordion";
import { BwMixerPanel } from "./BwMixerPanel";
import { ColorGradingPanel } from "./ColorGradingPanel";
import { Lut3dPanel } from "./Lut3dPanel";
import { HalationSection } from "./HalationSection";
import { MasksPanel } from "./MasksPanel";
import { LensCorrectionsPanel } from "./LensCorrectionsPanel";
import { CameraCalibrationPanel } from "./CameraCalibrationPanel";
import { SpotRemovalPanel } from "./SpotRemovalPanel";
import { NoiseReductionSection } from "./NoiseReductionSection";
import { RawInfoBanner } from "./RawInfoBanner";
import { PrecisionSlider } from "./PrecisionSlider";
import { PanelBypassSwitch } from "./PanelBypassSwitch";
import {
  WB_PRESETS,
  formatKelvin,
  getDisplayKelvin,
  matchWbPresetId,
  wbSliderToKelvin,
} from "../engine/whiteBalanceKelvin";

const GROUPS: ReadonlyArray<SliderSpec["group"]> = [
  "White Balance",
  "Tone",
  "Presence",
];

const WB_HEADER_STYLE: React.CSSProperties = {
  display: "flex", alignItems: "center", justifyContent: "space-between", gap: "6px",
};
const WB_CONTROLS_STYLE: React.CSSProperties = {
  display: "flex", alignItems: "center", gap: "6px", minWidth: 0,
};
const WB_KELVIN_STYLE: React.CSSProperties = {
  fontSize: "10.5px", fontWeight: 500, letterSpacing: "0.01em",
  textTransform: "none", color: "var(--text-primary, #e0e0e0)", whiteSpace: "nowrap",
};
const WB_SELECT_STYLE: React.CSSProperties = {
  flex: "0 1 auto", width: "118px", height: "20px",
  padding: "0 16px 0 6px", fontSize: "10.5px", textTransform: "none", letterSpacing: "normal",
};

const SLIDER_CLIPPING_MODE: Partial<
  Record<EditSettingKey, ClippingThresholdMode>
> = {
  exposure: "highlights",
  highlights: "highlights",
  whites: "highlights",
  shadows: "shadows",
  blacks: "shadows",
};

export const DevelopPanel: React.FC = React.memo(() => {
  const {
    selectedPhoto,
    selectedPhotoCount,
    clipboard,
    setEditValue,
    commitSliderEdit,
    resetSingleEdit,
    resetAllEdits,
    applyAutoTone,
    applyAutoEnhance,
    lastAutoEnhanceScene,
    autoEnhanceAmount,
    setAutoEnhanceAmount,
    pasteSettings,
    updateEditPatch,
    resetToneCurve,
    resetHsl,
    resetEffects,
    resetColorGrading,
    resetDetailGrain,
    addMask,
    toggleMaskEnabled,
    toggleMaskInverted,
    duplicateMask,
    deleteMask,
    updateMask,
    updateMaskAdjustment,
    resetMaskAdjustments,
    resetLensCorrections,
    updateSpot,
    deleteSpot,
    clearSpots,
    resetPointCurve,
    resetCalibration,
    resetNoiseReduction,
    applyNightDenoisePreset,
    setCameraProfile,
  } = useDevelop();

  const {
    sourceHistogram,
    setClippingThresholdMode,
    activeMaskId,
    showMaskOverlay,
    setActiveMaskId,
    toggleMaskOverlay,
    spotMode,
    activeSpotId,
    spotToolDefaults,
    toggleSpotMode,
    setActiveSpotId,
    setSpotToolDefaults,
    detailLoupeCenter,
    setDetailLoupeCenter,
    bypassedPanels,
    togglePanelBypass,
    getSourceAnalysisBuffer,
  } = useViewport();

  const { openCopySettingsModal, openSyncSettingsModal, showToast } = useUi();

  const mediaCache = useMediaCache();
  const activePreview = usePhotoPreview(selectedPhoto?.id, mediaCache);

  const edits = selectedPhoto?.edits ?? DEFAULT_EDIT_SETTINGS;
  const disabled = !selectedPhoto;
  const edited = selectedPhoto ? hasEdits(selectedPhoto.edits) : false;
  const canSync = !disabled && selectedPhotoCount >= 2;
  const syncTargetCount = Math.max(0, selectedPhotoCount - 1);

  const altHeldRef = useRef<boolean>(false);
  const activeScrubKeyRef = useRef<EditSettingKey | null>(null);

  const clearAltClipping = useCallback(() => {
    activeScrubKeyRef.current = null;
    setClippingThresholdMode("off");
  }, [setClippingThresholdMode]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Alt") {
        altHeldRef.current = true;
        const activeKey = activeScrubKeyRef.current;
        if (activeKey) {
          const mode = SLIDER_CLIPPING_MODE[activeKey];
          if (mode) setClippingThresholdMode(mode);
        }
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === "Alt") {
        altHeldRef.current = false;
        setClippingThresholdMode("off");
      }
    };
    const onPointerUp = () => {
      if (activeScrubKeyRef.current !== null) {
        activeScrubKeyRef.current = null;
      }
      setClippingThresholdMode("off");
    };
    const onBlur = () => {
      altHeldRef.current = false;
      activeScrubKeyRef.current = null;
      setClippingThresholdMode("off");
    };

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("mouseup", onPointerUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("mouseup", onPointerUp);
      window.removeEventListener("blur", onBlur);
      setClippingThresholdMode("off");
    };
  }, [setClippingThresholdMode]);

  const handleBasicSliderPress = (
    key: EditSettingKey,
    altKey: boolean
  ) => {
    activeScrubKeyRef.current = key;
    if (altKey) altHeldRef.current = true;
    const mode = SLIDER_CLIPPING_MODE[key];
    if (mode && (altKey || altHeldRef.current)) {
      setClippingThresholdMode(mode);
    } else {
      setClippingThresholdMode("off");
    }
  };

  const asShotKelvin = (selectedPhoto?.exif as { asShotKelvin?: number } | undefined)?.asShotKelvin;
  const wbToKelvin = wbSliderToKelvin as (temp: number, baseKelvin?: number) => number;
  const matchedWbPreset = matchWbPresetId(edits.temperature, edits.tint);
  const displayKelvin =
    matchedWbPreset === "as-shot"
      ? typeof asShotKelvin === "number" && Number.isFinite(asShotKelvin)
        ? asShotKelvin
        : wbToKelvin(edits.temperature, asShotKelvin)
      : matchedWbPreset === "custom"
        ? wbToKelvin(edits.temperature, asShotKelvin)
        : getDisplayKelvin(edits.temperature, edits.tint);
  const displayKelvinLabel = formatKelvin(displayKelvin);

  const handlePanelCommit = useCallback(
    (label?: string) => {
      if (label) {
        updateEditPatch({}, label, true);
      } else {
        commitSliderEdit();
      }
    },
    [commitSliderEdit, updateEditPatch]
  );

  const handleWbPresetChange = useCallback(
    (e: React.ChangeEvent<HTMLSelectElement>) => {
      const preset = WB_PRESETS.find((p) => p.id === e.target.value);
      if (!preset) return;
      updateEditPatch(
        { temperature: preset.temperature, tint: preset.tint },
        `WB Preset: ${preset.label}`,
        true
      );
    },
    [updateEditPatch]
  );

  return (
    <aside className="side-panel side-panel-right develop-right-panel">
      <div className="panel-section histogram-section">
        <div className="panel-section-header">Histogram</div>
        <Histogram />
      </div>

      <div className="develop-sliders-scroll">
        <RawInfoBanner
          format={selectedPhoto?.format ?? null}
          exif={selectedPhoto?.exif ?? null}
          cameraProfile={edits.cameraProfile}
          disabled={disabled}
          onChangeProfile={setCameraProfile}
        />

        <div className="panel-section basic-panel-header">
          <div className="basic-header-row">
            <div className="panel-section-header">Basic</div>
            <div className="basic-auto-actions">
              <PanelBypassSwitch
                section="basic"
                bypassed={bypassedPanels.has("basic")}
                onToggle={togglePanelBypass}
                disabled={disabled}
              />
              <button
                type="button"
                data-testid="btn-auto-tone"
                className="dk-btn dk-btn-subtle auto-tone-btn"
                disabled={disabled || !sourceHistogram}
                onClick={applyAutoTone}
                title="Auto Tone — balance tone from source histogram"
              >
                <Wand2 size={11} />
                <span>Auto</span>
              </button>
              <button
                type="button"
                data-testid="btn-auto-enhance"
                className="dk-btn dk-btn-subtle auto-enhance-btn"
                disabled={disabled || !sourceHistogram}
                onClick={applyAutoEnhance}
                title="Auto Enhance (Shift+A) — Scene-Adaptive WB, Tone & Presence"
              >
                <Sparkles size={11} />
                <span>Enhance</span>
              </button>
              {lastAutoEnhanceScene &&
                selectedPhoto &&
                lastAutoEnhanceScene.photoId === selectedPhoto.id && (
                  <span
                    data-testid="auto-enhance-scene-pill"
                    data-scene={lastAutoEnhanceScene.scene}
                    className="auto-enhance-scene-pill"
                    title={`Auto Enhance detected: ${lastAutoEnhanceScene.label}`}
                  >
                    {lastAutoEnhanceScene.label}
                  </span>
                )}
            </div>
          </div>
          {lastAutoEnhanceScene &&
            selectedPhoto &&
            lastAutoEnhanceScene.photoId === selectedPhoto.id && (
              <div
                className="auto-enhance-amount-row"
                data-testid="auto-enhance-amount-row"
              >
                <label
                  htmlFor="dk-slider-auto-enhance-amount"
                  className="auto-enhance-amount-label"
                  title="Double-click to reset Auto Enhance Amount to 100%"
                  onDoubleClick={() => setAutoEnhanceAmount(100, true)}
                >
                  Amount
                </label>
                <input
                  id="dk-slider-auto-enhance-amount"
                  type="range"
                  min={0}
                  max={150}
                  step={5}
                  value={autoEnhanceAmount}
                  disabled={disabled}
                  data-testid="slider-auto-enhance-amount"
                  aria-label="Auto Enhance Amount"
                  className="dk-range auto-enhance-amount-slider"
                  onChange={(e) =>
                    setAutoEnhanceAmount(Number(e.target.value), false)
                  }
                  onPointerUp={() => commitSliderEdit()}
                  onMouseUp={() => commitSliderEdit()}
                  onKeyUp={() => commitSliderEdit()}
                  onBlur={() => commitSliderEdit()}
                  onDoubleClick={() => setAutoEnhanceAmount(100, true)}
                />
                <span
                  className="auto-enhance-amount-value tabular-nums"
                  data-testid="slider-value-auto-enhance-amount"
                >
                  {autoEnhanceAmount}%
                </span>
              </div>
            )}
        </div>

        {GROUPS.map((groupName) => {
          const specs = EDIT_SLIDER_SPECS.filter((s) => s.group === groupName);
          return (
            <div key={groupName} className="panel-section slider-group">
              {groupName === "White Balance" ? (
                <div className="slider-group-title wb-group-header" style={WB_HEADER_STYLE}>
                  <span>{groupName}</span>
                  <div style={WB_CONTROLS_STYLE}>
                    <span
                      data-testid="wb-kelvin-readout"
                      className="tabular-nums"
                      title="Approximate correlated color temperature (Kelvin)"
                      style={WB_KELVIN_STYLE}
                    >
                      {displayKelvinLabel}
                    </span>
                    <select
                      data-testid="wb-preset-select"
                      aria-label="White Balance Preset"
                      className={`raw-profile-select ${matchedWbPreset !== "as-shot" ? "is-modified" : ""}`}
                      value={matchedWbPreset}
                      disabled={disabled}
                      onChange={handleWbPresetChange}
                      style={WB_SELECT_STYLE}
                    >
                      {WB_PRESETS.map((preset) => (
                        <option key={preset.id} value={preset.id}>{preset.label}</option>
                      ))}
                      <option value="custom" disabled>Custom</option>
                    </select>
                  </div>
                </div>
              ) : (
                <div className="slider-group-title">{groupName}</div>
              )}
              {specs.map((spec) => {
                const val = edits[spec.key];
                const thresholdMode = SLIDER_CLIPPING_MODE[spec.key];
                const altHint = thresholdMode
                  ? ` • Hold Alt while dragging for ${thresholdMode} clipping mask`
                  : "";
                return (
                  <PrecisionSlider
                    key={spec.key}
                    id={`dk-slider-${spec.key}`}
                    sliderKey={spec.key}
                    label={spec.label}
                    value={val}
                    min={spec.min}
                    max={spec.max}
                    step={spec.step}
                    defaultValue={0}
                    formatValue={(v) => formatEditValue(spec.key, v)}
                    disabled={disabled}
                    trackClass={spec.trackClass}
                    labelTitle={`Double-click to reset ${spec.label}${altHint}`}
                    sliderTitle={
                      thresholdMode
                        ? `${spec.label} — hold Alt while dragging to preview ${thresholdMode} clipping`
                        : spec.label
                    }
                    onPointerDown={(e) =>
                      handleBasicSliderPress(spec.key, e.altKey)
                    }
                    onMouseDown={(e) =>
                      handleBasicSliderPress(spec.key, e.altKey)
                    }
                    onChange={(nextVal) => {
                      if (thresholdMode && altHeldRef.current) {
                        setClippingThresholdMode(thresholdMode);
                      }
                      setEditValue(spec.key, nextVal);
                    }}
                    onCommit={() => {
                      clearAltClipping();
                      commitSliderEdit();
                    }}
                    onReset={() => resetSingleEdit(spec.key)}
                    onPointerUp={() => {
                      clearAltClipping();
                    }}
                    onMouseUp={() => {
                      clearAltClipping();
                    }}
                    onBlur={() => {
                      clearAltClipping();
                    }}
                    onKeyUp={(e) => {
                      if (e.key === "Alt") {
                        altHeldRef.current = false;
                        setClippingThresholdMode("off");
                      }
                    }}
                  />
                );
              })}
            </div>
          );
        })}

        <DevelopColorAccordion
          edits={edits}
          disabled={disabled}
          onChange={(patch) => updateEditPatch(patch)}
          onCommit={handlePanelCommit}
          onResetCurve={resetToneCurve}
          onResetHsl={resetHsl}
          onResetEffects={resetEffects}
          pointCurves={edits}
          onChangePointCurves={(patch) => updateEditPatch(patch)}
          onResetPointCurve={resetPointCurve}
        />

        <BwMixerPanel
          edits={edits}
          disabled={disabled}
          onPatch={(patch, label, commit) => updateEditPatch(patch as Partial<EditSettings>, label, commit)}
          onCommit={handlePanelCommit}
          getSourceAnalysisBuffer={() => getSourceAnalysisBuffer(selectedPhoto?.id)}
        />

        <ColorGradingPanel
          edits={edits}
          disabled={disabled}
          onChange={(patch) => updateEditPatch(patch)}
          onCommit={handlePanelCommit}
          onResetGrading={resetColorGrading}
          onResetDetail={resetDetailGrain}
        />

        <Lut3dPanel
          edits={edits}
          photoName={selectedPhoto?.fileName ?? null}
          disabled={disabled}
          onPatch={(patch, label, commit) => updateEditPatch(patch as Partial<EditSettings>, label, commit)}
          onCommit={handlePanelCommit}
          onNotify={showToast}
        />

        <HalationSection
          edits={edits}
          disabled={disabled}
          onPatch={(patch, label, commit) => updateEditPatch(patch as Partial<EditSettings>, label, commit)}
          onCommit={handlePanelCommit}
        />

        <NoiseReductionSection
          edits={edits}
          fullEdits={edits}
          photoId={selectedPhoto?.id ?? null}
          previewUrl={activePreview?.dataUrl ?? null}
          loupeCenter={detailLoupeCenter}
          onLoupeCenterChange={setDetailLoupeCenter}
          disabled={disabled}
          onChange={(patch) => updateEditPatch(patch)}
          onCommit={handlePanelCommit}
          onReset={resetNoiseReduction}
          onApplyNightDenoise={applyNightDenoisePreset}
        />

        <MasksPanel
          masks={edits.masks}
          activeMaskId={activeMaskId}
          showMaskOverlay={showMaskOverlay}
          disabled={disabled}
          onAddMask={addMask}
          onSelectMask={setActiveMaskId}
          onToggleOverlay={toggleMaskOverlay}
          onToggleEnabled={toggleMaskEnabled}
          onToggleInverted={toggleMaskInverted}
          onDuplicateMask={duplicateMask}
          onDeleteMask={deleteMask}
          onChangeGeometry={(id, patch) => updateMask(id, patch, false)}
          onChangeAdjustment={updateMaskAdjustment}
          onCommit={handlePanelCommit}
          onResetMaskAdjustments={resetMaskAdjustments}
        />

        <LensCorrectionsPanel
          edits={edits}
          disabled={disabled}
          onChange={(patch) => updateEditPatch(patch)}
          onCommit={handlePanelCommit}
          onReset={resetLensCorrections}
        />

        <SpotRemovalPanel
          spots={edits.spots}
          activeSpotId={activeSpotId}
          spotModeActive={spotMode}
          toolDefaults={spotToolDefaults}
          disabled={disabled}
          onToggleSpotMode={toggleSpotMode}
          onSelectSpot={setActiveSpotId}
          onChangeToolDefaults={setSpotToolDefaults}
          onUpdateSpot={(id, patch) => updateSpot(id, patch, false)}
          onCommit={handlePanelCommit}
          onDeleteSpot={deleteSpot}
          onClearSpots={clearSpots}
        />

        <CameraCalibrationPanel
          edits={edits}
          disabled={disabled}
          onChange={(patch) => updateEditPatch(patch)}
          onCommit={handlePanelCommit}
          onReset={resetCalibration}
        />
      </div>

      <div className="panel-section develop-reset-footer">
        <div className="develop-footer-grid" style={{ gridTemplateColumns: "1fr 1fr" }}>
          <button
            type="button" data-testid="btn-copy-settings" className="dk-btn dk-btn-secondary dk-btn-sm"
            disabled={disabled} onClick={openCopySettingsModal} title="Copy Develop Settings (Ctrl/Cmd+Shift+C)"
          >
            <Copy size={12} /><span>Copy...</span>
          </button>
          <button
            type="button" data-testid="btn-paste-settings" className="dk-btn dk-btn-secondary dk-btn-sm"
            disabled={disabled || !clipboard} onClick={pasteSettings}
            title={clipboard ? `Paste ${clipboard.selectedKeys.length} setting(s) from ${clipboard.sourcePhotoName} (Ctrl/Cmd+Shift+V)` : "Copy settings from a photo first"}
          >
            <ClipboardPaste size={12} /><span>Paste</span>
          </button>
          <button
            type="button" data-testid="btn-sync-settings" className="dk-btn dk-btn-secondary dk-btn-sm"
            disabled={!canSync} onClick={openSyncSettingsModal}
            title={canSync ? `Sync Develop Settings to ${syncTargetCount} other selected ${syncTargetCount === 1 ? "photo" : "photos"} (Ctrl/Cmd+Shift+S)` : "Select 2+ photos to sync settings (Ctrl/Cmd+Shift+S)"}
          >
            <RefreshCw size={12} /><span>{canSync ? `Sync (${selectedPhotoCount})` : "Sync..."}</span>
          </button>
          <button
            type="button" data-testid="btn-reset-edits" className="dk-btn dk-btn-secondary dk-btn-sm"
            disabled={disabled || !edited} onClick={() => void resetAllEdits()} title="Reset all Basic adjustments"
          >
            <RotateCcw size={12} /><span>Reset All</span>
          </button>
        </div>
      </div>
    </aside>
  );
});
DevelopPanel.displayName = "DevelopPanel";
