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

const ARROW_KEYS = new Set([
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "ArrowDown",
]);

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
          const isModified = Math.abs(val - spec.defaultValue) > 1e-4;
          const sliderId = `dk-slider-${spec.key}`;

          return (
            <div
              key={spec.key}
              className={`slider-row ${isModified ? "is-modified" : ""}`}
            >
              <div className="slider-row-top">
                <label
                  htmlFor={sliderId}
                  data-testid={`slider-label-${spec.key}`}
                  className="slider-label"
                  onDoubleClick={() =>
                    resetSingle(spec.key, spec.defaultValue, spec.label)
                  }
                  title={`${spec.hint} — double-click to reset to ${spec.defaultValue}`}
                >
                  {spec.label}
                </label>
                <span
                  data-testid={`slider-value-${spec.key}`}
                  className="slider-value tabular-nums"
                  onDoubleClick={() =>
                    resetSingle(spec.key, spec.defaultValue, spec.label)
                  }
                  title={`Double-click to reset to ${spec.defaultValue}`}
                >
                  {formatNightSliderValue(val, spec.defaultValue)}
                </span>
              </div>

              <div className="slider-track-wrap">
                <input
                  id={sliderId}
                  type="range"
                  data-testid={`slider-${spec.key}`}
                  min={spec.min}
                  max={spec.max}
                  step={spec.step}
                  value={val}
                  disabled={disabled}
                  className={`dk-range develop-range ${spec.trackClass}`}
                  onChange={(e) =>
                    onChange({
                      [spec.key]: clampStrength100(
                        Number(e.target.value),
                        spec.defaultValue
                      ),
                    })
                  }
                  onPointerUp={() => onCommit(spec.label)}
                  onMouseUp={() => onCommit(spec.label)}
                  onBlur={() => onCommit(spec.label)}
                  onKeyUp={(e) => {
                    if (ARROW_KEYS.has(e.key)) {
                      onCommit(spec.label);
                    }
                  }}
                  onDoubleClick={() =>
                    resetSingle(spec.key, spec.defaultValue, spec.label)
                  }
                />
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};
