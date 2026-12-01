import React from "react";
import { Stamp } from "lucide-react";
import {
  ExportWatermark,
  WATERMARK_FONT_SIZE_MAX,
  WATERMARK_FONT_SIZE_MIN,
  WATERMARK_MAX_TEXT_LENGTH,
  WATERMARK_OPACITY_MAX,
  WATERMARK_OPACITY_MIN,
  WATERMARK_POSITIONS,
  WATERMARK_POSITION_LABELS,
  WatermarkPosition,
  clampWatermarkFontSize,
  clampWatermarkOpacity,
  clampWatermarkOptions,
} from "../types/lensWatermark";

export interface ExportWatermarkControlsProps {
  /** Current watermark configuration (directly compatible with ExportWatermark / WatermarkOptions). */
  value: ExportWatermark;
  /** Called whenever any watermark option changes. */
  onChange: (next: ExportWatermark) => void;
  /** Disables all watermark inputs while export is running. */
  disabled?: boolean;
}

function getPreviewFlexStyles(position: WatermarkPosition): {
  justifyContent: React.CSSProperties["justifyContent"];
  alignItems: React.CSSProperties["alignItems"];
  textAlign: React.CSSProperties["textAlign"];
} {
  let justifyContent: React.CSSProperties["justifyContent"] = "center";
  let textAlign: React.CSSProperties["textAlign"] = "center";
  if (position.endsWith("-left")) {
    justifyContent = "flex-start";
    textAlign = "left";
  } else if (position.endsWith("-right")) {
    justifyContent = "flex-end";
    textAlign = "right";
  }

  let alignItems: React.CSSProperties["alignItems"] = "center";
  if (position.startsWith("top-")) {
    alignItems = "flex-start";
  } else if (position.startsWith("bottom-")) {
    alignItems = "flex-end";
  }

  return { justifyContent, alignItems, textAlign };
}

export const ExportWatermarkControls: React.FC<ExportWatermarkControlsProps> = ({
  value,
  onChange,
  disabled = false,
}) => {
  const clean = clampWatermarkOptions(value);

  const update = (patch: Partial<ExportWatermark>) => {
    if (disabled) return;
    onChange({
      ...clean,
      ...patch,
    });
  };

  const previewFlex = getPreviewFlexStyles(clean.position);
  const previewText = value.text.trim() || "© DarkKnight Studio";
  const previewFontPx = Math.max(
    9,
    Math.min(24, Math.round(clean.fontSize * 0.42))
  );

  return (
    <div
      className={`form-field export-watermark-section ${
        clean.enabled ? "is-enabled" : ""
      }`}
      data-testid="export-watermark-section"
    >
      <div className="export-watermark-header">
        <label
          htmlFor="export-watermark-checkbox"
          className="export-checkbox-label"
        >
          <input
            id="export-watermark-checkbox"
            type="checkbox"
            data-testid="export-watermark-toggle"
            className="export-checkbox"
            checked={clean.enabled}
            disabled={disabled}
            onChange={(e) => update({ enabled: e.target.checked })}
          />
          <Stamp size={13} className="export-watermark-icon" />
          <span>Include Text Watermark</span>
        </label>

        {clean.enabled && (
          <span className="export-watermark-badge tabular-nums">
            {WATERMARK_POSITION_LABELS[clean.position]} · {clean.opacity}%
          </span>
        )}
      </div>

      {clean.enabled && (
        <div className="export-watermark-body">
          {/* Custom Watermark Text */}
          <div className="export-watermark-field">
            <label
              htmlFor="export-watermark-text-input"
              className="form-label"
            >
              Watermark Text
            </label>
            <input
              id="export-watermark-text-input"
              type="text"
              data-testid="export-watermark-text"
              className="dk-text-input"
              value={value.text}
              maxLength={WATERMARK_MAX_TEXT_LENGTH}
              disabled={disabled}
              placeholder="© DarkKnight Studio"
              onChange={(e) =>
                update({
                  text: e.target.value.slice(0, WATERMARK_MAX_TEXT_LENGTH),
                })
              }
            />
          </div>

          {/* Opacity & Font Size Sliders */}
          <div className="export-watermark-sliders-grid">
            <div className="export-watermark-slider-col">
              <div className="form-label-row">
                <label
                  htmlFor="export-watermark-opacity-input"
                  className="form-label"
                >
                  Opacity
                </label>
                <span className="tabular-nums form-value">
                  {clean.opacity}%
                </span>
              </div>
              <input
                id="export-watermark-opacity-input"
                type="range"
                data-testid="export-watermark-opacity"
                min={WATERMARK_OPACITY_MIN}
                max={WATERMARK_OPACITY_MAX}
                step={1}
                value={clean.opacity}
                disabled={disabled}
                className="dk-range"
                onChange={(e) =>
                  update({ opacity: clampWatermarkOpacity(Number(e.target.value)) })
                }
              />
            </div>

            <div className="export-watermark-slider-col">
              <div className="form-label-row">
                <label
                  htmlFor="export-watermark-fontsize-input"
                  className="form-label"
                >
                  Font Size
                </label>
                <span className="tabular-nums form-value">
                  {clean.fontSize}px
                </span>
              </div>
              <input
                id="export-watermark-fontsize-input"
                type="range"
                data-testid="export-watermark-fontsize"
                min={WATERMARK_FONT_SIZE_MIN}
                max={WATERMARK_FONT_SIZE_MAX}
                step={1}
                value={clean.fontSize}
                disabled={disabled}
                className="dk-range"
                onChange={(e) =>
                  update({
                    fontSize: clampWatermarkFontSize(Number(e.target.value)),
                  })
                }
              />
            </div>
          </div>

          {/* 3x3 9-Grid Position Picker + Live Darkroom Preview */}
          <div className="export-watermark-layout-row">
            <div className="export-watermark-grid-col">
              <span className="form-label">Position</span>
              <div
                className="watermark-position-grid"
                role="group"
                aria-label="Watermark anchor position"
              >
                {WATERMARK_POSITIONS.map((pos) => {
                  const active = clean.position === pos;
                  const label = WATERMARK_POSITION_LABELS[pos];
                  return (
                    <button
                      key={pos}
                      type="button"
                      data-testid={`watermark-pos-${pos}`}
                      className={`watermark-grid-cell ${active ? "is-active" : ""}`}
                      aria-label={label}
                      aria-pressed={active}
                      title={label}
                      disabled={disabled}
                      onClick={() => update({ position: pos })}
                    >
                      <span className="watermark-grid-dot" aria-hidden="true" />
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="export-watermark-preview-col">
              <div className="form-label-row">
                <span className="form-label">Live Preview</span>
                <span className="export-watermark-preview-hint">
                  Non-destructive
                </span>
              </div>
              <div
                className="watermark-preview-box"
                data-testid="watermark-preview-box"
                data-position={clean.position}
                data-opacity={clean.opacity}
                data-fontsize={clean.fontSize}
                style={{
                  justifyContent: previewFlex.justifyContent,
                  alignItems: previewFlex.alignItems,
                }}
              >
                <span
                  className="watermark-preview-text"
                  style={{
                    opacity: clean.opacity / 100,
                    fontSize: `${previewFontPx}px`,
                    textAlign: previewFlex.textAlign,
                  }}
                >
                  {previewText}
                </span>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
