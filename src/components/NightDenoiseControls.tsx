import React from "react";
import { MoonStar } from "lucide-react";
import {
  NIGHT_DENOISE_PRESET,
  NIGHT_DENOISE_SLIDER_SPECS,
  NightDenoisePatch,
  NightDenoiseSlice,
  NightDenoiseSliderKey,
  clampNightDenoiseSlice,
  clampStrength100,
  formatNightSliderValue,
} from "../types/enhanceTypes";
import { DevelopSliderRow } from "./DevelopSliderRow";

export interface NightDenoiseControlsProps {
  /** Current noise reduction + night denoise slice (structurally assignable from EditSettings). */
  edits: Partial<NightDenoiseSlice>;
  /** Disables all controls when no photo is selected. */
  disabled?: boolean;
  /** Called live on every slider change, toggle, or preset click with partial EditSettings patch. */
  onChange: (patch: NightDenoisePatch) => void;
  /** Called on slider release, toggle, reset, or preset click to commit a History step. */
  onCommit: (label?: string) => void;
  /** Optional override for the 1-click Night Denoise preset button. */
  onApplyNightDenoise?: () => void;
}

export const NightDenoiseControls: React.FC<NightDenoiseControlsProps> = ({
  edits,
  disabled = false,
  onChange,
  onCommit,
  onApplyNightDenoise,
}) => {
  const clamped = clampNightDenoiseSlice(edits);

  const handleNightDenoiseClick = () => {
    if (disabled) return;
    if (onApplyNightDenoise) {
      onApplyNightDenoise();
      return;
    }
    onChange({ ...NIGHT_DENOISE_PRESET });
    onCommit("Night Denoise");
  };

  const handleToggleNightMode = () => {
    if (disabled) return;
    const next = !clamped.nrNightMode;
    onChange({ nrNightMode: next });
    onCommit(next ? "Enable Night Mode" : "Disable Night Mode");
  };

  const resetSingle = (
    key: NightDenoiseSliderKey,
    defaultValue: number,
    label: string
  ) => {
    if (disabled) return;
    onChange({ [key]: defaultValue });
    onCommit(`Reset ${label}`);
  };

  const isPresetActive =
    clamped.nrNightMode &&
    clamped.nrLuminance === NIGHT_DENOISE_PRESET.nrLuminance &&
    clamped.nrColor === NIGHT_DENOISE_PRESET.nrColor &&
    clamped.nrDetail === NIGHT_DENOISE_PRESET.nrDetail &&
    clamped.nrSmoothness === NIGHT_DENOISE_PRESET.nrSmoothness;

  return (
    <div
      className={`night-denoise-section ${
        clamped.nrNightMode ? "is-night-active" : ""
      }`}
      data-testid="night-denoise-section"
    >
      <div className="night-denoise-header">
        <button
          type="button"
          data-testid="btn-night-denoise"
          className={`night-denoise-preset-btn ${
            isPresetActive ? "is-active" : ""
          }`}
          disabled={disabled}
          onClick={handleNightDenoiseClick}
          title="1-Click high-ISO Night Photo Denoise (Multi-Scale NLM + Wide Chroma)"
        >
          <MoonStar size={13} className="night-denoise-moon-icon" />
          <span>Night Denoise</span>
        </button>
      </div>

      <div className="night-mode-toggle-row">
        <span className="night-mode-toggle-label">Night Mode (Multi-Scale)</span>
        <button
          type="button"
          role="switch"
          aria-checked={clamped.nrNightMode}
          aria-label="Night Mode Multi-Scale"
          data-testid="toggle-nr-night-mode"
          data-active={clamped.nrNightMode ? "true" : "false"}
          disabled={disabled}
          className={`night-mode-switch ${
            clamped.nrNightMode ? "is-on" : ""
          }`}
          onClick={handleToggleNightMode}
        >
          <span className="night-mode-switch-thumb" />
        </button>
      </div>

      <div className="color-sliders-list night-denoise-sliders">
        {NIGHT_DENOISE_SLIDER_SPECS.map((spec) => {
          const val = clamped[spec.key];
          return (
            <DevelopSliderRow
              key={spec.key}
              fieldKey={spec.key}
              label={spec.label}
              labelTestId={`slider-label-${spec.key}`}
              labelTitle={`${spec.hint} — double-click to reset to ${spec.defaultValue}`}
              valueTitle={`Double-click to reset to ${spec.defaultValue}`}
              valueText={formatNightSliderValue(val, spec.defaultValue)}
              value={val}
              min={spec.min}
              max={spec.max}
              step={spec.step}
              modified={Math.abs(val - spec.defaultValue) > 1e-4}
              disabled={disabled}
              commitLabel={spec.label}
              trackClass={spec.trackClass}
              onChange={(raw) =>
                onChange({ [spec.key]: clampStrength100(raw, spec.defaultValue) })
              }
              onCommit={onCommit}
              onReset={() => resetSingle(spec.key, spec.defaultValue, spec.label)}
            />
          );
        })}
      </div>
    </div>
  );
};
