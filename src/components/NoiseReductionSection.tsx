import React, { useState } from "react";
import { ChevronDown, ChevronRight, RotateCcw, Sparkles } from "lucide-react";
import {
  DEFAULT_NOISE_REDUCTION,
  NR_SLIDER_SPECS,
  NoiseReductionKey,
  NoiseReductionPatch,
  NoiseReductionSlice,
  clampNoiseReduction,
  clampNrValue,
  formatNrValue,
  hasNoiseReductionEdits,
} from "../types/denoiseExportPresets";
import {
  DEFAULT_NIGHT_DENOISE_SLICE,
  NightDenoisePatch,
  NightDenoiseSlice,
  hasNightDenoiseEdits,
} from "../types/enhanceTypes";
import { DEFAULT_EDIT_SETTINGS, EditSettings } from "../types/darkknight";
import { DetailLoupePreview } from "./DetailLoupePreview";
import { NightDenoiseControls } from "./NightDenoiseControls";

const ARROW_KEYS = new Set([
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "ArrowDown",
]);

export interface NoiseReductionSectionProps {
  /** Current noise reduction + night denoise slice (directly assignable from EditSettings). */
  edits: NoiseReductionSlice & Partial<NightDenoiseSlice>;
  /** Full EditSettings for live 1:1 Detail Loupe rendering (Noise Reduction + Sharpness + Grain). */
  fullEdits?: EditSettings;
  /** Active photo ID for Detail Loupe crop caching. */
  photoId?: string | null;
  /** Active photo preview URL for Detail Loupe 1:1 pixel crop. */
  previewUrl?: string | null;
  /** Normalized Detail Loupe center `{ x, y }` in `[0, 1]`. */
  loupeCenter?: { x: number; y: number };
  /** Called when the user pans or resets the 1:1 Detail Loupe center. */
  onLoupeCenterChange?: (next: { x: number; y: number }) => void;
  /** Disables all sliders & reset controls when no photo is selected. */
  disabled?: boolean;
  /** Called live on every slider change with a partial noise reduction patch. */
  onChange: (patch: NoiseReductionPatch & NightDenoisePatch) => void;
  /** Called on slider release / reset to commit a History step. */
  onCommit: (label?: string) => void;
  /** Optional custom handler to reset all NR & Night Denoise sliders and commit. */
  onReset?: () => void;
  /** Optional 1-click Night Denoise preset handler. */
  onApplyNightDenoise?: () => void;
  /** Initial expanded state of the collapsible accordion (defaults to collapsed). */
  defaultOpen?: boolean;
}

export const NoiseReductionSection: React.FC<NoiseReductionSectionProps> = ({
  edits,
  fullEdits,
  photoId = null,
  previewUrl = null,
  loupeCenter,
  onLoupeCenterChange,
  disabled = false,
  onChange,
  onCommit,
  onReset,
  onApplyNightDenoise,
  defaultOpen = false,
}) => {
  const [isOpen, setIsOpen] = useState<boolean>(defaultOpen);

  const clamped = clampNoiseReduction(edits);
  const modified =
    hasNoiseReductionEdits(clamped) || hasNightDenoiseEdits(edits);

  const handleResetAll = () => {
    if (disabled) return;
    if (onReset) {
      onReset();
    } else {
      onChange({ ...DEFAULT_NOISE_REDUCTION, ...DEFAULT_NIGHT_DENOISE_SLICE });
      onCommit("Reset Noise Reduction");
    }
  };

  const resetSingle = (key: NoiseReductionKey, label: string) => {
    if (disabled) return;
    onChange({ [key]: 0 });
    onCommit(`Reset ${label}`);
  };

  return (
    <div className="develop-nr-accordion">
      <section
        className="accordion-section color-accordion-section nr-accordion-section"
        data-testid="panel-noise-reduction"
        data-expanded={isOpen ? "true" : "false"}
      >
        <div
          className="accordion-header color-accordion-header"
          role="button"
          tabIndex={0}
          aria-expanded={isOpen}
          data-testid="accordion-header-noise-reduction"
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
            <Sparkles size={12} className="accordion-icon" />
            <span>Noise Reduction</span>
          </span>
          {modified && (
            <span
              className="color-accordion-dot"
              title="Noise Reduction has active adjustments"
              aria-hidden="true"
            />
          )}
        </div>

        {isOpen && (
          <div className="color-panel-body nr-panel-body">
            <DetailLoupePreview
              photoId={photoId}
              previewUrl={previewUrl}
              edits={fullEdits ?? { ...DEFAULT_EDIT_SETTINGS, ...edits }}
              center={loupeCenter}
              onCenterChange={onLoupeCenterChange}
              disabled={disabled}
            />

            <div className="color-panel-toolbar">
              <span className="color-panel-subtitle">Detail Denoise</span>
              <button
                type="button"
                data-testid="btn-reset-nr"
                className="color-reset-btn"
                disabled={disabled || !modified}
                onClick={handleResetAll}
                title="Reset Luminance NR & Color NR to 0"
                aria-label="Reset Noise Reduction"
              >
                <RotateCcw size={11} />
                <span>Reset NR</span>
              </button>
            </div>

            <div className="color-sliders-list nr-sliders-list">
              {NR_SLIDER_SPECS.map((spec) => {
                const val = clamped[spec.key];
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
                        onDoubleClick={() => resetSingle(spec.key, spec.label)}
                        title={`${spec.hint} — double-click to reset`}
                      >
                        {spec.label}
                      </label>
                      <span
                        data-testid={`slider-value-${spec.key}`}
                        className="slider-value tabular-nums"
                        onDoubleClick={() => resetSingle(spec.key, spec.label)}
                        title="Double-click to reset"
                      >
                        {formatNrValue(val)}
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
                        className={`dk-range develop-range ${spec.trackClass ?? ""}`}
                        onChange={(e) =>
                          onChange({
                            [spec.key]: clampNrValue(Number(e.target.value)),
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
                        onDoubleClick={() => resetSingle(spec.key, spec.label)}
                      />
                    </div>
                  </div>
                );
              })}
            </div>

            <NightDenoiseControls
              edits={edits}
              disabled={disabled}
              onChange={onChange}
              onCommit={onCommit}
              onApplyNightDenoise={onApplyNightDenoise}
            />
          </div>
        )}
      </section>
    </div>
  );
};
