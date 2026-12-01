import React, { useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  RotateCcw,
  SlidersHorizontal,
} from "lucide-react";
import {
  CALIBRATION_GROUPS,
  CALIBRATION_SLIDER_SPECS,
  CalibrationKey,
  CalibrationPatch,
  CalibrationSlice,
  DEFAULT_CALIBRATION,
  clampCalibration,
  clampCalibrationSigned100,
  formatCalibrationValue,
  hasCalibrationEdits,
} from "../types/masteryTools";

const ARROW_KEYS = new Set([
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "ArrowDown",
]);

export interface CameraCalibrationPanelProps {
  /** Current Sprint 7 camera calibration slice (structurally compatible with EditSettings). */
  edits: CalibrationSlice;
  /** Disables all sliders & reset controls when no photo is selected. */
  disabled?: boolean;
  /** Called live on every slider change with a partial CalibrationSlice patch. */
  onChange: (patch: CalibrationPatch) => void;
  /** Called on slider release / single reset to commit a History step. */
  onCommit: (label?: string) => void;
  /** Optional custom handler to reset all 7 calibration sliders to 0 and commit. */
  onReset?: () => void;
  /** Initial expanded state of the collapsible accordion (defaults to false). */
  defaultOpen?: boolean;
}

export const CameraCalibrationPanel: React.FC<CameraCalibrationPanelProps> = ({
  edits,
  disabled = false,
  onChange,
  onCommit,
  onReset,
  defaultOpen = false,
}) => {
  const [isOpen, setIsOpen] = useState<boolean>(defaultOpen);

  const clamped = clampCalibration(edits);
  const modified = hasCalibrationEdits(clamped);

  const handleResetAll = () => {
    if (disabled) return;
    if (onReset) {
      onReset();
    } else {
      onChange({ ...DEFAULT_CALIBRATION });
      onCommit("Reset Camera Calibration");
    }
  };

  const resetSingle = (key: CalibrationKey, groupLabel: string, label: string) => {
    if (disabled) return;
    onChange({ [key]: 0 });
    onCommit(`Reset ${groupLabel} ${label}`);
  };

  return (
    <div className="develop-calibration-accordion">
      <section
        className="accordion-section color-accordion-section calibration-accordion-section"
        data-testid="panel-calibration"
        data-expanded={isOpen ? "true" : "false"}
      >
        <div
          className="accordion-header color-accordion-header"
          role="button"
          tabIndex={0}
          aria-expanded={isOpen}
          data-testid="accordion-header-calibration"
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
            <SlidersHorizontal size={12} className="accordion-icon" />
            <span>Camera Calibration</span>
          </span>
          {modified && (
            <span
              className="color-accordion-dot"
              title="Camera Calibration has active adjustments"
              aria-hidden="true"
            />
          )}
        </div>

        {isOpen && (
          <div className="color-panel-body calibration-panel-body">
            <div className="color-panel-toolbar">
              <span className="color-panel-subtitle">Primary Calibration</span>
              <button
                type="button"
                data-testid="btn-reset-calibration"
                className="color-reset-btn"
                disabled={disabled || !modified}
                onClick={handleResetAll}
                title="Reset Shadows Tint and Red, Green, Blue Primary Calibration"
                aria-label="Reset Camera Calibration"
              >
                <RotateCcw size={11} />
                <span>Reset Calibration</span>
              </button>
            </div>

            <div className="calibration-groups-wrap">
              {CALIBRATION_GROUPS.map((group) => {
                const groupSpecs = CALIBRATION_SLIDER_SPECS.filter(
                  (spec) => spec.group === group.name
                );
                return (
                  <div key={group.name} className="calibration-group">
                    <div className="calibration-group-header">
                      <span
                        className="calibration-group-dot"
                        style={{ backgroundColor: group.dotColor }}
                        aria-hidden="true"
                      />
                      <span className="calibration-group-title">
                        {group.name}
                      </span>
                    </div>

                    <div className="color-sliders-list calibration-sliders-list">
                      {groupSpecs.map((spec) => {
                        const val = clamped[spec.key];
                        const isModified = Math.abs(val) > 1e-4;
                        const sliderId = `dk-slider-${spec.key}`;
                        const commitLabel = `${spec.group} ${spec.label}`;

                        return (
                          <div
                            key={spec.key}
                            className={`slider-row ${
                              isModified ? "is-modified" : ""
                            }`}
                          >
                            <div className="slider-row-top">
                              <label
                                htmlFor={sliderId}
                                data-testid={`slider-label-${spec.key}`}
                                className="slider-label"
                                onDoubleClick={() =>
                                  resetSingle(spec.key, spec.group, spec.label)
                                }
                                title={`${spec.hint} — double-click to reset`}
                              >
                                {spec.label}
                              </label>
                              <span
                                data-testid={`slider-value-${spec.key}`}
                                className="slider-value tabular-nums"
                                onDoubleClick={() =>
                                  resetSingle(spec.key, spec.group, spec.label)
                                }
                                title="Double-click to reset"
                              >
                                {formatCalibrationValue(val)}
                              </span>
                            </div>

                            <div className="slider-track-wrap">
                              <div
                                className="slider-center-tick"
                                aria-hidden="true"
                              />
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
                                    [spec.key]: clampCalibrationSigned100(
                                      Number(e.target.value)
                                    ),
                                  })
                                }
                                onPointerUp={() => onCommit(commitLabel)}
                                onMouseUp={() => onCommit(commitLabel)}
                                onBlur={() => onCommit(commitLabel)}
                                onKeyUp={(e) => {
                                  if (ARROW_KEYS.has(e.key)) {
                                    onCommit(commitLabel);
                                  }
                                }}
                                onDoubleClick={() =>
                                  resetSingle(spec.key, spec.group, spec.label)
                                }
                              />
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </section>
    </div>
  );
};
