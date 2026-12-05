import React from "react";

const ARROW_KEYS = new Set([
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "ArrowDown",
]);

export interface DevelopSliderRowProps {
  fieldKey: string;
  label: React.ReactNode;
  valueText: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  modified: boolean;
  disabled?: boolean;
  commitLabel: string;
  labelTitle?: string;
  valueTitle?: string;
  showCenterTick?: boolean;
  trackClass?: string;
  rowClassName?: string;
  labelClassName?: string;
  labelTestId?: string;
  valueTestId?: string;
  inputTestId?: string;
  inputStyle?: React.CSSProperties;
  onChange: (nextValue: number) => void;
  onCommit: (label: string) => void;
  onReset: () => void;
  onMouseEnter?: () => void;
  onMouseLeave?: () => void;
}

export const DevelopSliderRow: React.FC<DevelopSliderRowProps> = ({
  fieldKey,
  label,
  valueText,
  value,
  min,
  max,
  step = 1,
  modified,
  disabled = false,
  commitLabel,
  labelTitle,
  valueTitle = "Double-click to reset",
  showCenterTick = false,
  trackClass = "",
  rowClassName = "",
  labelClassName = "",
  labelTestId,
  valueTestId,
  inputTestId,
  inputStyle,
  onChange,
  onCommit,
  onReset,
  onMouseEnter,
  onMouseLeave,
}) => {
  const sliderId = `dk-slider-${fieldKey}`;
  return (
    <div
      className={`slider-row ${modified ? "is-modified" : ""} ${rowClassName}`.trim()}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
    >
      <div className="slider-row-top">
        <label
          htmlFor={sliderId}
          data-testid={labelTestId}
          className={`slider-label ${labelClassName}`.trim()}
          onDoubleClick={onReset}
          title={labelTitle}
        >
          {label}
        </label>
        <span
          data-testid={valueTestId ?? `slider-value-${fieldKey}`}
          className="slider-value tabular-nums"
          onDoubleClick={onReset}
          title={valueTitle}
        >
          {valueText}
        </span>
      </div>
      <div className="slider-track-wrap">
        {showCenterTick && <div className="slider-center-tick" aria-hidden="true" />}
        <input
          id={sliderId}
          type="range"
          data-testid={inputTestId ?? `slider-${fieldKey}`}
          min={min}
          max={max}
          step={step}
          value={value}
          disabled={disabled}
          style={inputStyle}
          className={`dk-range develop-range ${trackClass}`.trim()}
          onChange={(e) => onChange(Number(e.target.value))}
          onPointerUp={() => onCommit(commitLabel)}
          onMouseUp={() => onCommit(commitLabel)}
          onBlur={() => onCommit(commitLabel)}
          onKeyUp={(e) => {
            if (ARROW_KEYS.has(e.key)) onCommit(commitLabel);
          }}
          onDoubleClick={onReset}
        />
      </div>
    </div>
  );
};
