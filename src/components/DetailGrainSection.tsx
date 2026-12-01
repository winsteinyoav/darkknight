import React from "react";
import { ChevronDown, ChevronRight, RotateCcw, Sparkles } from "lucide-react";
import {
  DEFAULT_GRAIN_SIZE,
  clampGrainSize,
  clampPercent,
} from "../types/studioExport";

const ARROW_KEYS = new Set(["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"]);

function formatUnsignedInt(value: number): string {
  return String(Math.abs(value) < 1e-6 ? 0 : Math.round(value));
}

interface DetailSliderRowProps {
  fieldKey: string;
  label: string;
  title: string;
  value: number;
  min: number;
  max: number;
  modified: boolean;
  disabled: boolean;
  commitLabel: string;
  onChange: (next: number) => void;
  onCommit: (label: string) => void;
  onReset: () => void;
}

const DetailSliderRow: React.FC<DetailSliderRowProps> = ({
  fieldKey, label, title, value, min, max, modified, disabled,
  commitLabel, onChange, onCommit, onReset,
}) => (
  <div className={`slider-row ${modified ? "is-modified" : ""}`}>
    <div className="slider-row-top">
      <label
        htmlFor={`dk-slider-${fieldKey}`}
        className="slider-label"
        onDoubleClick={onReset}
        title={title}
      >
        {label}
      </label>
      <span
        data-testid={`slider-value-${fieldKey}`}
        className="slider-value tabular-nums"
        onDoubleClick={onReset}
        title="Double-click to reset"
      >
        {formatUnsignedInt(value)}
      </span>
    </div>
    <div className="slider-track-wrap">
      <input
        id={`dk-slider-${fieldKey}`}
        type="range"
        data-testid={`slider-${fieldKey}`}
        min={min}
        max={max}
        step={1}
        value={value}
        disabled={disabled}
        className="dk-range develop-range"
        onChange={(e) => onChange(Number(e.target.value))}
        onPointerUp={() => onCommit(commitLabel)}
        onMouseUp={() => onCommit(commitLabel)}
        onBlur={() => onCommit(commitLabel)}
        onKeyUp={(e) => { if (ARROW_KEYS.has(e.key)) onCommit(commitLabel); }}
        onDoubleClick={onReset}
      />
    </div>
  </div>
);

export interface DetailGrainSectionProps {
  isOpen: boolean;
  onToggleOpen: () => void;
  sharpness: number;
  grainAmount: number;
  grainSize: number;
  modified: boolean;
  disabled?: boolean;
  onSharpnessChange: (next: number) => void;
  onGrainAmountChange: (next: number) => void;
  onGrainSizeChange: (next: number) => void;
  onCommit: (label?: string) => void;
  onResetAll: () => void;
  onResetField: (
    key: "sharpness" | "grainAmount" | "grainSize",
    defaultValue: number,
    label: string
  ) => void;
}

export const DetailGrainSection: React.FC<DetailGrainSectionProps> = ({
  isOpen, onToggleOpen, sharpness, grainAmount, grainSize, modified,
  disabled = false, onSharpnessChange, onGrainAmountChange, onGrainSizeChange,
  onCommit, onResetAll, onResetField,
}) => (
  <section
    className="accordion-section color-accordion-section"
    data-testid="panel-detail"
    data-expanded={isOpen ? "true" : "false"}
  >
    <div
      className="accordion-header color-accordion-header"
      role="button"
      tabIndex={0}
      aria-expanded={isOpen}
      data-testid="accordion-header-detail"
      onClick={onToggleOpen}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onToggleOpen();
        }
      }}
    >
      <span className="accordion-title">
        {isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        <Sparkles size={12} className="accordion-icon" />
        <span>Detail &amp; Grain</span>
      </span>
      {modified && (
        <span
          className="color-accordion-dot"
          title="Detail & Grain has active adjustments"
          aria-hidden="true"
        />
      )}
    </div>

    {isOpen && (
      <div className="color-panel-body detail-panel">
        <div className="color-panel-toolbar">
          <span className="color-panel-subtitle">Sharpening &amp; Texture</span>
          <button
            type="button"
            data-testid="btn-reset-detail"
            className="color-reset-btn"
            disabled={disabled || !modified}
            onClick={onResetAll}
            title="Reset Sharpness & Film Grain"
            aria-label="Reset Detail & Grain"
          >
            <RotateCcw size={11} />
            <span>Reset</span>
          </button>
        </div>

        <div className="color-sliders-list">
          <DetailSliderRow
            fieldKey="sharpness"
            label="Sharpness"
            title="Unsharp mask edge crispness — double-click to reset"
            value={sharpness}
            min={0}
            max={100}
            modified={sharpness > 1e-4}
            disabled={disabled}
            commitLabel="Sharpness"
            onChange={(raw) => onSharpnessChange(clampPercent(raw))}
            onCommit={onCommit}
            onReset={() => onResetField("sharpness", 0, "Sharpness")}
          />
          <DetailSliderRow
            fieldKey="grainAmount"
            label="Grain Amount"
            title="Organic midtone-weighted film grain — double-click to reset"
            value={grainAmount}
            min={0}
            max={100}
            modified={grainAmount > 1e-4}
            disabled={disabled}
            commitLabel="Film Grain"
            onChange={(raw) => onGrainAmountChange(clampPercent(raw))}
            onCommit={onCommit}
            onReset={() => onResetField("grainAmount", 0, "Film Grain")}
          />
          <DetailSliderRow
            fieldKey="grainSize"
            label="Grain Size"
            title="Grain particle scale (1–100) — double-click to reset"
            value={grainSize}
            min={1}
            max={100}
            modified={Math.abs(grainSize - DEFAULT_GRAIN_SIZE) > 1e-4}
            disabled={disabled}
            commitLabel="Grain Size"
            onChange={(raw) => onGrainSizeChange(clampGrainSize(raw))}
            onCommit={onCommit}
            onReset={() => onResetField("grainSize", DEFAULT_GRAIN_SIZE, "Grain Size")}
          />
        </div>
      </div>
    )}
  </section>
);
