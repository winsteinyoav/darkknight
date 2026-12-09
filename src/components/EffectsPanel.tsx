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
import { DevelopSliderRow } from "./DevelopSliderRow";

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
          return (
            <DevelopSliderRow
              key={spec.key}
              fieldKey={spec.key}
              label={spec.label}
              labelTestId={`slider-label-${spec.key}`}
              labelTitle={`${spec.hint} — double-click to reset`}
              valueText={formatSignedInt(val)}
              value={val}
              min={-100}
              max={100}
              modified={Math.abs(val) > 1e-4}
              disabled={disabled}
              commitLabel={spec.label}
              showCenterTick
              trackClass={
                spec.key === "vignette"
                  ? "slider-track-vignette"
                  : spec.key === "dehaze"
                    ? "slider-track-dehaze"
                    : ""
              }
              onChange={(raw) => onChange({ [spec.key]: clampSigned100(raw) })}
              onCommit={onCommit}
              onReset={() => resetSingleEffect(spec.key, spec.label)}
            />
          );
        })}
      </div>
    </div>
  );
};
