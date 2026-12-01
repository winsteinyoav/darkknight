import React, { useRef } from "react";
import {
  clampBalance,
  clampHue,
  clampPercent,
} from "../types/studioExport";
import { PrecisionSlider } from "./PrecisionSlider";

const ARROW_KEYS = new Set([
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "ArrowDown",
]);

const WHEEL_RADIUS_PX = 38;

function formatSignedInt(value: number): string {
  const clean = Math.abs(value) < 1e-6 ? 0 : Math.round(value);
  return clean > 0 ? `+${clean}` : String(clean);
}

function formatUnsignedInt(value: number): string {
  const clean = Math.abs(value) < 1e-6 ? 0 : Math.round(value);
  return String(clean);
}

function formatDegrees(value: number): string {
  const clean = Math.abs(value) < 1e-6 ? 0 : Math.round(value);
  return `${clean}°`;
}

export type ColorWheelZone = "highlights" | "shadows" | "midtones";

export interface ColorWheelControlProps {
  zone: ColorWheelZone;
  title: string;
  hueFieldKey: string;
  satFieldKey: string;
  hue: number;
  saturation: number;
  lumFieldKey?: string;
  luminance?: number;
  disabled?: boolean;
  onHueChange: (nextHue: number) => void;
  onSaturationChange: (nextSat: number) => void;
  onWheelChange?: (nextHue: number, nextSat: number) => void;
  onLuminanceChange?: (nextLum: number) => void;
  onCommit: (label: string) => void;
  onResetHue: () => void;
  onResetSaturation: () => void;
  onResetWheel?: () => void;
  onResetLuminance?: () => void;
}

export const ColorWheelControl: React.FC<ColorWheelControlProps> = ({
  zone,
  title,
  hueFieldKey,
  satFieldKey,
  hue,
  saturation,
  lumFieldKey,
  luminance = 0,
  disabled = false,
  onHueChange,
  onSaturationChange,
  onWheelChange,
  onLuminanceChange,
  onCommit,
  onResetHue,
  onResetSaturation,
  onResetWheel,
  onResetLuminance,
}) => {
  const safeHue = clampHue(hue);
  const safeSat = clampPercent(saturation);
  const safeLum = clampBalance(luminance);
  const hueLabel = `${title} Hue`;
  const satLabel = `${title} Saturation`;
  const lumLabel = `${title} Luminance`;
  const swatchColor = `hsl(${safeHue}, ${safeSat}%, 50%)`;
  const satTrackBg = `linear-gradient(90deg, #484848 0%, hsl(${safeHue}, 100%, 50%) 100%)`;

  const wheelRef = useRef<HTMLDivElement | null>(null);
  const draggingRef = useRef<boolean>(false);

  const hueRad = (safeHue * Math.PI) / 180;
  const puckOffsetX = Math.cos(hueRad) * (safeSat / 100) * WHEEL_RADIUS_PX;
  const puckOffsetY = Math.sin(hueRad) * (safeSat / 100) * WHEEL_RADIUS_PX;

  const updateFromPointer = (clientX: number, clientY: number) => {
    const el = wheelRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const radius = Math.max(1, Math.min(rect.width, rect.height) / 2);
    const dx = clientX - cx;
    const dy = clientY - cy;
    const dist = Math.hypot(dx, dy);
    const nextSat = clampPercent(Math.round(Math.min(1, dist / radius) * 100));
    const rawDeg = ((Math.atan2(dy, dx) * 180) / Math.PI + 360) % 360;
    const nextHue = nextSat === 0 ? 0 : clampHue(Math.round(rawDeg) % 360);
    if (onWheelChange) {
      onWheelChange(nextHue, nextSat);
    } else {
      onHueChange(nextHue);
      onSaturationChange(nextSat);
    }
  };

  const handleWheelPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (disabled || e.button !== 0) return;
    draggingRef.current = true;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore in jsdom / environments without pointer capture
    }
    updateFromPointer(e.clientX, e.clientY);
  };

  const handleWheelPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (disabled || !draggingRef.current) return;
    updateFromPointer(e.clientX, e.clientY);
  };

  const handleWheelPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Ignore in jsdom
    }
    onCommit(`${title} Color Wheel`);
  };

  const handleResetWheel = () => {
    if (disabled) return;
    if (onResetWheel) {
      onResetWheel();
    } else {
      onResetHue();
      onResetSaturation();
    }
  };

  return (
    <div className="grading-zone-group" data-testid={`wheel-${zone}`}>
      <div className="grading-zone-header">
        <span className="grading-zone-title">{title}</span>
        <span
          className="grading-color-dot"
          data-testid={`wheel-swatch-${zone}`}
          style={{ backgroundColor: swatchColor }}
          title={`${title} tint: ${formatDegrees(safeHue)}, Sat ${formatUnsignedInt(safeSat)}`}
          aria-hidden="true"
        />
      </div>

      <div className="grading-wheel-layout">
        <div
          ref={wheelRef}
          className={`grading-wheel-disc ${disabled ? "is-disabled" : ""}`}
          data-testid={`wheel-disc-${zone}`}
          role="group"
          aria-label={`${title} interactive color wheel (Hue ${formatDegrees(safeHue)}, Saturation ${formatUnsignedInt(safeSat)})`}
          tabIndex={disabled ? -1 : 0}
          title={`Drag to tint ${title} • Double-click to reset`}
          onPointerDown={handleWheelPointerDown}
          onPointerMove={handleWheelPointerMove}
          onPointerUp={handleWheelPointerUp}
          onPointerCancel={handleWheelPointerUp}
          onDoubleClick={handleResetWheel}
        >
          <span className="grading-wheel-crosshair-h" aria-hidden="true" />
          <span className="grading-wheel-crosshair-v" aria-hidden="true" />
          <span
            className={`grading-wheel-puck ${safeSat > 0 ? "is-active" : ""}`}
            style={{
              transform: `translate(${puckOffsetX.toFixed(1)}px, ${puckOffsetY.toFixed(1)}px)`,
              backgroundColor: swatchColor,
            }}
            aria-hidden="true"
          />
        </div>

        <div className="grading-wheel-sliders">
          <div className={`slider-row ${safeHue > 1e-4 ? "is-modified" : ""}`}>
            <div className="slider-row-top">
              <label
                htmlFor={`dk-slider-${hueFieldKey}`}
                className="slider-label"
                onDoubleClick={onResetHue}
                title={`Double-click to reset ${hueLabel}`}
              >
                Hue
              </label>
              <span
                data-testid={`slider-value-${hueFieldKey}`}
                className="slider-value tabular-nums"
                onDoubleClick={onResetHue}
                title="Double-click to reset"
              >
                {formatDegrees(safeHue)}
              </span>
            </div>
            <div className="slider-track-wrap">
              <input
                id={`dk-slider-${hueFieldKey}`}
                type="range"
                data-testid={`slider-${hueFieldKey}`}
                min={0}
                max={360}
                step={1}
                value={safeHue}
                disabled={disabled}
                className="dk-range develop-range slider-track-hue-spectrum"
                onChange={(e) => onHueChange(clampHue(Number(e.target.value)))}
                onPointerUp={() => onCommit(hueLabel)}
                onMouseUp={() => onCommit(hueLabel)}
                onBlur={() => onCommit(hueLabel)}
                onKeyUp={(e) => {
                  if (ARROW_KEYS.has(e.key)) onCommit(hueLabel);
                }}
                onDoubleClick={onResetHue}
              />
            </div>
          </div>

          <div className={`slider-row ${safeSat > 1e-4 ? "is-modified" : ""}`}>
            <div className="slider-row-top">
              <label
                htmlFor={`dk-slider-${satFieldKey}`}
                className="slider-label"
                onDoubleClick={onResetSaturation}
                title={`Double-click to reset ${satLabel}`}
              >
                Saturation
              </label>
              <span
                data-testid={`slider-value-${satFieldKey}`}
                className="slider-value tabular-nums"
                onDoubleClick={onResetSaturation}
                title="Double-click to reset"
              >
                {formatUnsignedInt(safeSat)}
              </span>
            </div>
            <div className="slider-track-wrap">
              <input
                id={`dk-slider-${satFieldKey}`}
                type="range"
                data-testid={`slider-${satFieldKey}`}
                min={0}
                max={100}
                step={1}
                value={safeSat}
                disabled={disabled}
                className="dk-range develop-range slider-track-tint-sat"
                style={{ background: satTrackBg }}
                onChange={(e) =>
                  onSaturationChange(clampPercent(Number(e.target.value)))
                }
                onPointerUp={() => onCommit(satLabel)}
                onMouseUp={() => onCommit(satLabel)}
                onBlur={() => onCommit(satLabel)}
                onKeyUp={(e) => {
                  if (ARROW_KEYS.has(e.key)) onCommit(satLabel);
                }}
                onDoubleClick={onResetSaturation}
              />
            </div>
          </div>
        </div>
      </div>

      {lumFieldKey && onLuminanceChange && (
        <div className="grading-lum-row">
          <PrecisionSlider
            sliderKey={lumFieldKey}
            label="Luminance"
            value={safeLum}
            min={-100}
            max={100}
            step={1}
            defaultValue={0}
            formatValue={formatSignedInt}
            disabled={disabled}
            labelTitle={`Double-click to reset ${lumLabel}`}
            sliderTitle={`${lumLabel} (-100 to +100)`}
            onChange={(next) => onLuminanceChange(clampBalance(next))}
            onCommit={() => onCommit(lumLabel)}
            onReset={onResetLuminance}
          />
        </div>
      )}
    </div>
  );
};

export interface SplitBalanceControlProps {
  balance: number;
  disabled?: boolean;
  onChange: (nextBalance: number) => void;
  onCommit: (label: string) => void;
  onReset: () => void;
}

export const SplitBalanceControl: React.FC<SplitBalanceControlProps> = ({
  balance,
  disabled = false,
  onChange,
  onCommit,
  onReset,
}) => {
  const safeBalance = clampBalance(balance);

  return (
    <div className="grading-balance-group">
      <div
        className={`slider-row ${Math.abs(safeBalance) > 1e-4 ? "is-modified" : ""}`}
      >
        <div className="slider-row-top">
          <label
            htmlFor="dk-slider-splitBalance"
            className="slider-label"
            onDoubleClick={onReset}
            title="Shift grading midpoint toward Shadows (-) or Highlights (+) — double-click to reset"
          >
            Balance
          </label>
          <span
            data-testid="slider-value-splitBalance"
            className="slider-value tabular-nums"
            onDoubleClick={onReset}
            title="Double-click to reset"
          >
            {formatSignedInt(safeBalance)}
          </span>
        </div>
        <div className="slider-track-wrap">
          <div className="slider-center-tick" aria-hidden="true" />
          <input
            id="dk-slider-splitBalance"
            type="range"
            data-testid="slider-splitBalance"
            min={-100}
            max={100}
            step={1}
            value={safeBalance}
            disabled={disabled}
            className="dk-range develop-range"
            onChange={(e) => onChange(clampBalance(Number(e.target.value)))}
            onPointerUp={() => onCommit("Split Balance")}
            onMouseUp={() => onCommit("Split Balance")}
            onBlur={() => onCommit("Split Balance")}
            onKeyUp={(e) => {
              if (ARROW_KEYS.has(e.key)) onCommit("Split Balance");
            }}
            onDoubleClick={onReset}
          />
        </div>
      </div>
    </div>
  );
};
