import React, { useCallback, useEffect, useRef, useState } from "react";
import { RotateCcw } from "lucide-react";

const ARROW_KEYS = new Set(["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"]);
const NUMERIC_INPUT_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)$/;

export interface PrecisionSliderProps {
  id?: string;
  sliderKey: string;
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  defaultValue?: number;
  formatValue?: (value: number) => string;
  disabled?: boolean;
  trackClass?: string;
  labelTitle?: string;
  sliderTitle?: string;
  onChange: (value: number) => void;
  onCommit?: (label?: string) => void;
  onReset?: () => void;
  onPointerDown?: React.PointerEventHandler<HTMLInputElement>;
  onPointerUp?: React.PointerEventHandler<HTMLInputElement>;
  onMouseDown?: React.MouseEventHandler<HTMLInputElement>;
  onMouseUp?: React.MouseEventHandler<HTMLInputElement>;
  onKeyDown?: React.KeyboardEventHandler<HTMLInputElement>;
  onKeyUp?: React.KeyboardEventHandler<HTMLInputElement>;
  onBlur?: React.FocusEventHandler<HTMLInputElement>;
}

const clampVal = (v: number, min: number, max: number): number =>
  Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : min;

/**
 * Guardrail #3A: integer sliders (step >= 1) ALWAYS emit strict integers so
 * Rust i32 IPC never receives fractional floats; float sliders round to 2 dp.
 */
export function sanitizeSliderValue(raw: number, min: number, max: number, step: number): number {
  const clamped = clampVal(raw, min, max);
  const rounded = step >= 1 ? Math.round(clamped) : Math.round(clamped * 100) / 100;
  return Math.abs(rounded) < 1e-6 ? 0 : rounded;
}

const snapToNormalStep = (raw: number, min: number, max: number, step: number): number =>
  sanitizeSliderValue(Math.round(raw / (step > 0 ? step : 1)) * (step > 0 ? step : 1), min, max, step);

const defaultFormat = (value: number, step: number): string => {
  const clean = Math.abs(value) < 1e-6 ? 0 : value;
  if (step < 1) return clean > 0 ? `+${clean.toFixed(2)}` : clean.toFixed(2);
  const rounded = Math.round(clean);
  return rounded > 0 ? `+${rounded}` : String(rounded);
};

export const PrecisionSlider: React.FC<PrecisionSliderProps> = ({
  id,
  sliderKey,
  label,
  value,
  min,
  max,
  step,
  defaultValue = 0,
  formatValue,
  disabled = false,
  trackClass,
  labelTitle,
  sliderTitle,
  onChange,
  onCommit,
  onReset,
  onPointerDown,
  onPointerUp,
  onMouseDown,
  onMouseUp,
  onKeyDown,
  onKeyUp,
  onBlur,
}) => {
  const inputId = id ?? `dk-slider-${sliderKey}`;
  const isInteger = step >= 1;
  // Guardrail #3B: step=0.01 for floats so exact values like 1.37 are never snapped back to 1.35.
  const htmlStep = isInteger ? 1 : 0.01;
  const fineStep = isInteger ? 1 : Number((step * 0.2).toFixed(4));

  const [isEditing, setIsEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const textInputRef = useRef<HTMLInputElement | null>(null);
  const editHandledRef = useRef(false);
  const shiftHeldRef = useRef(false);
  const dragAnchorRef = useRef<{ startVal: number } | null>(null);
  const dirtyRef = useRef(false);

  useEffect(() => {
    if (isEditing && textInputRef.current) {
      textInputRef.current.focus();
      textInputRef.current.select();
    }
  }, [isEditing]);

  useEffect(() => {
    const onKD = (e: KeyboardEvent) => { if (e.key === "Shift") shiftHeldRef.current = true; };
    const onKU = (e: KeyboardEvent) => { if (e.key === "Shift") shiftHeldRef.current = false; };
    const onWB = () => { shiftHeldRef.current = false; dragAnchorRef.current = null; };
    window.addEventListener("keydown", onKD);
    window.addEventListener("keyup", onKU);
    window.addEventListener("blur", onWB);
    return () => {
      window.removeEventListener("keydown", onKD);
      window.removeEventListener("keyup", onKU);
      window.removeEventListener("blur", onWB);
    };
  }, []);

  const commitPending = useCallback(() => {
    if (dirtyRef.current) {
      dirtyRef.current = false;
      onCommit?.(label);
    }
  }, [label, onCommit]);

  const startEdit = useCallback(() => {
    if (disabled) return;
    editHandledRef.current = false;
    const clean = Math.abs(value) < 1e-6 ? 0 : value;
    setDraft(step < 1 ? clean.toFixed(2) : String(Math.round(clean)));
    setIsEditing(true);
  }, [disabled, step, value]);

  const cancelEdit = useCallback(() => {
    editHandledRef.current = true;
    setIsEditing(false);
  }, []);

  const commitDraft = useCallback(() => {
    if (editHandledRef.current) return;
    editHandledRef.current = true;
    setIsEditing(false);
    const cleaned = draft.trim().replace(/°$/, "");
    if (!NUMERIC_INPUT_RE.test(cleaned)) return;
    const parsed = Number(cleaned);
    if (!Number.isFinite(parsed)) return;
    onChange(sanitizeSliderValue(parsed, min, max, step));
    onCommit?.(label);
  }, [draft, label, max, min, onChange, onCommit, step]);

  const handleReset = useCallback(() => {
    if (disabled) return;
    dirtyRef.current = false;
    onReset?.();
  }, [disabled, onReset]);

  const scrubSheetRef = useRef<HTMLElement | null>(null);
  const scrubCleanupRef = useRef<(() => void) | null>(null);
  const unlockMobileSheetScroll = useCallback(() => {
    scrubCleanupRef.current?.();
    scrubCleanupRef.current = null;
    if (scrubSheetRef.current) {
      scrubSheetRef.current.removeAttribute("data-slider-scrubbing");
      scrubSheetRef.current = null;
    }
  }, []);
  const lockMobileSheetScroll = useCallback((el: HTMLElement | null) => {
    unlockMobileSheetScroll();
    const sheet = el?.closest(".mobile-sheet-content") as HTMLElement | null;
    if (sheet) {
      sheet.setAttribute("data-slider-scrubbing", "true");
      scrubSheetRef.current = sheet;
      const release = () => unlockMobileSheetScroll();
      window.addEventListener("pointerup", release, true);
      window.addEventListener("pointercancel", release, true);
      window.addEventListener("touchend", release, true);
      window.addEventListener("touchcancel", release, true);
      window.addEventListener("blur", release);
      scrubCleanupRef.current = () => {
        window.removeEventListener("pointerup", release, true);
        window.removeEventListener("pointercancel", release, true);
        window.removeEventListener("touchend", release, true);
        window.removeEventListener("touchcancel", release, true);
        window.removeEventListener("blur", release);
      };
    }
  }, [unlockMobileSheetScroll]);
  useEffect(() => {
    if (disabled) unlockMobileSheetScroll();
  }, [disabled, unlockMobileSheetScroll]);
  useEffect(() => unlockMobileSheetScroll, [unlockMobileSheetScroll]);

  const handleRangeKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Shift") shiftHeldRef.current = true;
    if (!disabled && ARROW_KEYS.has(e.key)) {
      e.preventDefault();
      const dir = e.key === "ArrowRight" || e.key === "ArrowUp" ? 1 : -1;
      const next = (e.shiftKey || shiftHeldRef.current)
        ? sanitizeSliderValue(value + dir * fineStep, min, max, step)
        : snapToNormalStep(value + dir * step, min, max, step);
      dirtyRef.current = true;
      onChange(next);
    }
    onKeyDown?.(e);
  };

  const handleRangeKeyUp = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Shift") shiftHeldRef.current = false;
    if (ARROW_KEYS.has(e.key)) commitPending();
    onKeyUp?.(e);
  };

  const handleRangeChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const raw = Number(e.target.value);
    if (!Number.isFinite(raw)) return;
    const next = shiftHeldRef.current && !isInteger && dragAnchorRef.current
      ? sanitizeSliderValue(dragAnchorRef.current.startVal + (raw - dragAnchorRef.current.startVal) * 0.2, min, max, step)
      : shiftHeldRef.current
        ? sanitizeSliderValue(raw, min, max, step)
        : snapToNormalStep(raw, min, max, step);
    dirtyRef.current = true;
    onChange(next);
  };

  const isModified = Math.abs(value - defaultValue) > 1e-4;
  const displayText = formatValue ? formatValue(value) : defaultFormat(value, step);
  const span = Math.max(1e-6, max - min);
  const originPct = ((clampVal(defaultValue, min, max) - min) / span) * 100;
  const valuePct = ((clampVal(value, min, max) - min) / span) * 100;
  const fillStart = Math.min(originPct, valuePct);
  const fillEnd = Math.max(originPct, valuePct);

  const trackStyle = {
    "--slider-fill-start": `${fillStart.toFixed(2)}%`,
    "--slider-fill-end": `${fillEnd.toFixed(2)}%`,
    "--slider-fill-width": `${(fillEnd - fillStart).toFixed(2)}%`,
    "--slider-origin": `${originPct.toFixed(2)}%`,
  } as React.CSSProperties;

  return (
    <div className={`slider-row precision-slider-row ${isModified ? "is-modified" : ""}`}>
      <div className="slider-row-top">
        <label
          htmlFor={inputId}
          data-testid={`slider-label-${sliderKey}`}
          className="slider-label"
          onDoubleClick={handleReset}
          title={labelTitle ?? `Double-click to reset ${label}`}
        >
          {label}
        </label>

        {isEditing ? (
          <input
            ref={textInputRef}
            type="text"
            inputMode="decimal"
            data-testid={`slider-input-${sliderKey}`}
            aria-label={`${label} numeric value`}
            className="precision-slider-input tabular-nums"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={commitDraft}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === "Enter") { e.preventDefault(); commitDraft(); }
              else if (e.key === "Escape") { e.preventDefault(); cancelEdit(); }
            }}
          />
        ) : (
          <div className="precision-slider-value-group">
            {isModified && onReset && !disabled && (
              <button
                type="button"
                data-testid={`slider-reset-${sliderKey}`}
                className="precision-slider-touch-reset"
                onClick={handleReset}
                aria-label={`Reset ${label}`}
                title={`Reset ${label}`}
              >
                <RotateCcw size={11} />
              </button>
            )}
            <span
              data-testid={`slider-value-${sliderKey}`}
              className="slider-value tabular-nums precision-slider-value"
              role="button"
              tabIndex={disabled ? -1 : 0}
              aria-label={`Edit ${label} value (${displayText})`}
              onClick={startEdit}
              onDoubleClick={handleReset}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") { e.preventDefault(); startEdit(); }
              }}
              title={disabled ? undefined : `Click to type exact ${label} • Double-click to reset`}
            >
              {displayText}
            </span>
          </div>
        )}
      </div>

      <div className="slider-track-wrap precision-slider-track-wrap" data-testid={`slider-track-${sliderKey}`} style={trackStyle}>
        {originPct > 1 && originPct < 99 && (
          <div className="slider-center-tick precision-slider-origin-tick" aria-hidden="true" />
        )}
        <div className="precision-slider-fill" aria-hidden="true" />
        <input
          id={inputId}
          type="range"
          data-testid={`slider-${sliderKey}`}
          min={min}
          max={max}
          step={htmlStep}
          value={value}
          disabled={disabled}
          className={`dk-range develop-range precision-slider-range ${trackClass ?? ""}`}
          title={sliderTitle ?? `${label} (Hold Shift for fine precision)`}
          onPointerDown={(e) => {
            if (e.shiftKey) shiftHeldRef.current = true;
            if (e.pointerType === "touch") lockMobileSheetScroll(e.currentTarget);
            dragAnchorRef.current = { startVal: value };
            onPointerDown?.(e);
          }}
          onMouseDown={(e) => { if (e.shiftKey) shiftHeldRef.current = true; if (!dragAnchorRef.current) dragAnchorRef.current = { startVal: value }; onMouseDown?.(e); }}
          onChange={handleRangeChange}
          onPointerUp={(e) => { dragAnchorRef.current = null; unlockMobileSheetScroll(); onPointerUp?.(e); commitPending(); }}
          onPointerCancel={() => { dragAnchorRef.current = null; unlockMobileSheetScroll(); commitPending(); }}
          onMouseUp={(e) => { dragAnchorRef.current = null; onMouseUp?.(e); commitPending(); }}
          onBlur={(e) => { dragAnchorRef.current = null; unlockMobileSheetScroll(); onBlur?.(e); commitPending(); }}
          onKeyDown={handleRangeKeyDown}
          onKeyUp={handleRangeKeyUp}
          onDoubleClick={handleReset}
        />
      </div>
    </div>
  );
};
