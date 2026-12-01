import React from "react";
import { Frame } from "lucide-react";

export type ExportBorderStyleLocal =
  | "none"
  | "galleryWhite"
  | "darkroomBlack"
  | "warmRag"
  | "exifMat";

export interface ExportBorderOptionsLocal {
  style: ExportBorderStyleLocal;
  widthPct: number;
}

export const DEFAULT_EXPORT_BORDER_OPTIONS: Readonly<ExportBorderOptionsLocal> =
  Object.freeze({
    style: "none",
    widthPct: 5,
  });

const BORDER_STYLES: ReadonlyArray<{
  value: ExportBorderStyleLocal;
  label: string;
  swatch: string;
  hint: string;
}> = [
  {
    value: "none",
    label: "None",
    swatch: "transparent",
    hint: "Full-bleed export with no mat or frame.",
  },
  {
    value: "galleryWhite",
    label: "Gallery White",
    swatch: "#f8f8f6",
    hint: "Archival gallery white border (#F8F8F6) on all four sides.",
  },
  {
    value: "darkroomBlack",
    label: "Darkroom Black",
    swatch: "#141414",
    hint: "Deep obsidian darkroom border (#141414) for dramatic prints.",
  },
  {
    value: "warmRag",
    label: "Warm Rag",
    swatch: "#efeae0",
    hint: "Warm cotton rag mat (#EFEAE0) with hairline #D4CEC2 inner frame.",
  },
  {
    value: "exifMat",
    label: "EXIF Mat Frame",
    swatch: "#f6f5f2",
    hint: "Gallery mat with weighted bottom margin printing Camera, Lens & EXIF.",
  },
];

export function sanitizeExportBorderStyle(value: unknown): ExportBorderStyleLocal {
  switch (value) {
    case "galleryWhite":
    case "darkroomBlack":
    case "warmRag":
    case "exifMat":
      return value;
    default:
      return "none";
  }
}

export function clampExportBorderWidth(width: number): number {
  if (!Number.isFinite(width)) return 5;
  return Math.round(Math.max(1, Math.min(15, width)));
}

export interface ExportBorderSectionProps {
  border: ExportBorderOptionsLocal;
  disabled?: boolean;
  onChange: (next: ExportBorderOptionsLocal) => void;
}

export const ExportBorderSection: React.FC<ExportBorderSectionProps> = ({
  border,
  disabled = false,
  onChange,
}) => {
  const activeOption =
    BORDER_STYLES.find((opt) => opt.value === border.style) ?? BORDER_STYLES[0];
  const isBorderActive = border.style !== "none";

  return (
    <div
      className="form-field export-border-section"
      data-testid="export-border-section"
    >
      <div className="form-label-row export-border-header">
        <label
          htmlFor="export-border-style-select"
          className="form-label export-border-title"
        >
          <Frame size={12} />
          <span>Fine-Art Gallery Border</span>
        </label>
        {isBorderActive && (
          <span
            className={`export-border-swatch ${border.style === "warmRag" ? "has-inner-frame" : ""}`}
            style={{ backgroundColor: activeOption.swatch }}
            title={activeOption.label}
            aria-hidden="true"
          />
        )}
      </div>

      <select
        id="export-border-style-select"
        data-testid="select-export-border-style"
        className="export-preset-select"
        value={border.style}
        disabled={disabled}
        onChange={(e) =>
          onChange({
            style: sanitizeExportBorderStyle(e.target.value),
            widthPct: clampExportBorderWidth(border.widthPct),
          })
        }
      >
        {BORDER_STYLES.map((opt) => (
          <option key={opt.value} value={opt.value}>
            {opt.label}
          </option>
        ))}
      </select>

      <div
        className={`export-border-width-row ${!isBorderActive ? "is-muted" : ""}`}
      >
        <div className="form-label-row">
          <label htmlFor="export-border-width-range" className="form-label">
            Border Width
          </label>
          <span
            className="tabular-nums form-value"
            data-testid="slider-value-export-border-width"
          >
            {border.widthPct}%
          </span>
        </div>
        <input
          id="export-border-width-range"
          type="range"
          data-testid="slider-export-border-width"
          className="dk-range"
          min={1}
          max={15}
          step={1}
          value={border.widthPct}
          disabled={disabled || !isBorderActive}
          aria-label="Gallery Border Width Percentage"
          onChange={(e) =>
            onChange({
              ...border,
              widthPct: clampExportBorderWidth(Number(e.target.value)),
            })
          }
        />
      </div>

      <span className="export-metadata-hint">{activeOption.hint}</span>
    </div>
  );
};
