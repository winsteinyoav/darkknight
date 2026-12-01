import React, { useState } from "react";
import { ChevronDown, ChevronRight, Flame, RotateCcw } from "lucide-react";
import type { EditSettings } from "../types/darkknight";
import { PrecisionSlider } from "./PrecisionSlider";

export const DEFAULT_HALATION_AMOUNT = 0;
export const DEFAULT_HALATION_THRESHOLD = 82;
export const DEFAULT_HALATION_SPREAD = 50;

export interface HalationFields {
  halationAmount: number;
  halationThreshold: number;
  halationSpread: number;
}

export type HalationEditsLike = EditSettings & Partial<HalationFields>;

function readClamped(
  edits: EditSettings,
  key: keyof HalationFields,
  min: number,
  max: number,
  fallback: number
): number {
  const raw = (edits as unknown as Partial<HalationFields>)[key];
  return typeof raw === "number" && Number.isFinite(raw)
    ? Math.round(Math.min(max, Math.max(min, raw)))
    : fallback;
}

export function readHalationFields(edits: EditSettings): HalationFields {
  return {
    halationAmount: readClamped(edits, "halationAmount", 0, 100, DEFAULT_HALATION_AMOUNT),
    halationThreshold: readClamped(edits, "halationThreshold", 50, 98, DEFAULT_HALATION_THRESHOLD),
    halationSpread: readClamped(edits, "halationSpread", 10, 100, DEFAULT_HALATION_SPREAD),
  };
}

const SLIDERS: ReadonlyArray<{
  key: keyof HalationFields;
  label: string;
  min: number;
  max: number;
  defaultValue: number;
  suffix?: string;
  hint: string;
}> = [
  { key: "halationAmount", label: "Amount", min: 0, max: 100, defaultValue: DEFAULT_HALATION_AMOUNT, hint: "Red-orange highlight scatter intensity (0–100)" },
  { key: "halationThreshold", label: "Threshold", min: 50, max: 98, defaultValue: DEFAULT_HALATION_THRESHOLD, suffix: "%", hint: "Luminance threshold for specular bloom (50–98)" },
  { key: "halationSpread", label: "Spread", min: 10, max: 100, defaultValue: DEFAULT_HALATION_SPREAD, hint: "Optical scatter radius across film base (10–100)" },
];

export interface HalationSectionProps {
  edits: EditSettings;
  disabled?: boolean;
  onPatch: (
    patch: Partial<EditSettings> & Partial<HalationFields>,
    label?: string,
    commitHistory?: boolean
  ) => void;
  onCommit: (label?: string) => void;
  defaultOpen?: boolean;
}

export const HalationSection: React.FC<HalationSectionProps> = ({
  edits,
  disabled = false,
  onPatch,
  onCommit,
  defaultOpen = false,
}) => {
  const [isOpen, setIsOpen] = useState<boolean>(defaultOpen);
  const values = readHalationFields(edits);
  const isModified =
    values.halationAmount > 0 ||
    values.halationThreshold !== DEFAULT_HALATION_THRESHOLD ||
    values.halationSpread !== DEFAULT_HALATION_SPREAD;

  const handleResetAll = () => {
    if (disabled || !isModified) return;
    onPatch(
      {
        halationAmount: DEFAULT_HALATION_AMOUNT,
        halationThreshold: DEFAULT_HALATION_THRESHOLD,
        halationSpread: DEFAULT_HALATION_SPREAD,
      },
      "Reset Film Halation",
      true
    );
  };

  return (
    <div className="develop-halation-accordion">
      <section
        className="accordion-section color-accordion-section halation-accordion-section"
        data-testid="panel-halation"
        data-expanded={isOpen ? "true" : "false"}
      >
        <div
          className="accordion-header color-accordion-header"
          role="button"
          tabIndex={0}
          aria-expanded={isOpen}
          data-testid="accordion-header-halation"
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
            <Flame size={12} className="accordion-icon halation-accordion-icon" />
            <span>Film Halation</span>
          </span>
          {isModified && (
            <span className="color-accordion-dot halation-active-dot" title="Film Halation has active adjustments" aria-hidden="true" />
          )}
        </div>

        {isOpen && (
          <div className="color-panel-body halation-panel-body">
            <div className="color-panel-toolbar">
              <span className="color-panel-subtitle">35mm Emulsion Bloom</span>
              <button
                type="button"
                data-testid="btn-reset-halation"
                className="color-reset-btn"
                disabled={disabled || !isModified}
                onClick={handleResetAll}
                title="Reset Film Halation (1 undoable step)"
                aria-label="Reset Film Halation"
              >
                <RotateCcw size={11} />
                <span>Reset</span>
              </button>
            </div>

            <div className="color-sliders-list">
              {SLIDERS.map((s) => (
                <PrecisionSlider
                  key={s.key}
                  sliderKey={s.key}
                  label={s.label}
                  value={values[s.key]}
                  min={s.min}
                  max={s.max}
                  step={1}
                  defaultValue={s.defaultValue}
                  formatValue={(v) => `${Math.round(v)}${s.suffix ?? ""}`}
                  disabled={disabled}
                  labelTitle={`${s.hint} — double-click to reset`}
                  sliderTitle={s.hint}
                  onChange={(next) => onPatch({ [s.key]: next }, undefined, false)}
                  onCommit={() => onCommit(`Film Halation ${s.label}`)}
                  onReset={() => !disabled && onPatch({ [s.key]: s.defaultValue }, `Reset Halation ${s.label}`, true)}
                />
              ))}
            </div>
          </div>
        )}
      </section>
    </div>
  );
};
