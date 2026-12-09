import React from "react";
import { PrecisionSlider } from "./PrecisionSlider";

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
  const labelText = typeof label === "string" ? label : commitLabel;
  const defaultValue = showCenterTick || (min < 0 && max > 0) ? 0 : min;

  return (
    <PrecisionSlider
      id={`dk-slider-${fieldKey}`}
      sliderKey={fieldKey}
      label={labelText}
      labelNode={typeof label === "string" ? undefined : label}
      value={value}
      min={min}
      max={max}
      step={step}
      defaultValue={defaultValue}
      modified={modified}
      showCenterTick={showCenterTick}
      disabled={disabled}
      formatValue={() => valueText}
      commitLabel={commitLabel}
      commitOnArrowKeyUp
      labelTitle={labelTitle}
      trackClass={trackClass}
      rowClassName={rowClassName}
      labelClassName={labelClassName}
      labelTestId={labelTestId}
      valueTestId={valueTestId ?? `slider-value-${fieldKey}`}
      inputTestId={inputTestId ?? `slider-${fieldKey}`}
      inputStyle={inputStyle}
      onChange={onChange}
      onCommit={() => onCommit(commitLabel)}
      onReset={onReset}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
    />
  );
};
