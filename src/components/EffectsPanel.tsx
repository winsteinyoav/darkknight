import React from "react";
import { RotateCcw } from "lucide-react";
import {
  EFFECTS_SLIDERS,
  EffectsKey,
  EffectsSettings,
  clampSigned100,
  formatSignedInt,
  hasEffectsEdits,
} from "../types/colorTools";

const ARROW_KEYS = new Set([
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "ArrowDown",
]);

export interface EffectsPanelProps {
  effects: EffectsSettings;
  disabled?: boolean;
  onChange: (patch: Partial<EffectsSettings>) => void;
  onCommit: (label?: string) => void;
  onReset: () => void;
  /** Optional root testid (omitted when wrapped by DevelopColorAccordion which owns `panel-effects`). */
  testId?: string;
}

export const EffectsPanel: React.FC<EffectsPanelProps> = ({
  effects,
  disabled = false,
  onChange,
  onCommit,
  onReset,
  testId,
}) => {
  const modified = hasEffectsEdits(effects);

  const resetSingleEffect = (key: EffectsKey, label: string) => {
    if (disabled) return;
    onChange({ [key]: 0 });
    onCommit(`Reset ${label}`);
  };

  return (
    <div className="color-panel-body effects-panel" data-testid={testId}>
      <div className="color-panel-toolbar">
        <span className="color-panel-subtitle">Presence &amp; Framing</span>
        <button
          type="button"
          data-testid="btn-reset-effects"
          className="color-reset-btn"
          disabled={disabled || !modified}
          onClick={onReset}
          title="Reset Clarity, Dehaze & Vignette"
          aria-label="Reset Effects"
        >
          <RotateCcw size={11} />
          <span>Reset</span>
        </button>
      </div>

      <div className="color-sliders-list">
        {EFFECTS_SLIDERS.map((spec) => {
          const val = effects[spec.key];
          const isModified = Math.abs(val) > 1e-4;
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
                  onDoubleClick={() => resetSingleEffect(spec.key, spec.label)}
                  title={`${spec.hint} — double-click to reset`}
                >
                  {spec.label}
                </label>
                <span
                  data-testid={`slider-value-${spec.key}`}
                  className="slider-value tabular-nums"
                  onDoubleClick={() => resetSingleEffect(spec.key, spec.label)}
                  title="Double-click to reset"
                >
                  {formatSignedInt(val)}
                </span>
              </div>

              <div className="slider-track-wrap">
                <div className="slider-center-tick" aria-hidden="true" />
                <input
                  id={sliderId}
                  type="range"
                  data-testid={`slider-${spec.key}`}
                  min={-100}
                  max={100}
                  step={1}
                  value={val}
                  disabled={disabled}
                  className={`dk-range develop-range ${
                    spec.key === "vignette" ? "slider-track-vignette" : ""
                  }`}
                  onChange={(e) =>
                    onChange({
                      [spec.key]: clampSigned100(Number(e.target.value)),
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
                  onDoubleClick={() => resetSingleEffect(spec.key, spec.label)}
                />
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};
