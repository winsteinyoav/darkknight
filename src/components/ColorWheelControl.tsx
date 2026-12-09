import React, { useRef } from "react";
import {
  clampBalance,
  clampHue,
  clampPercent,
} from "../types/studioExport";
import { PrecisionSlider } from "./PrecisionSlider";
import { DevelopSliderRow } from "./DevelopSliderRow";

const DEFAULT_WHEEL_SIZE_PX = 80;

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

export type ColorWheelZone = "highlights" | "shadows" | "midtones" | "global";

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
  wheelSizePx?: number;
  expanded?: boolean;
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
  wheelSizePx = DEFAULT_WHEEL_SIZE_PX,
  expanded = false,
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
  const dragAnchorRef = useRef<{ startHue: number; startSat: number } | null>(null);

  const puckRadius = Math.max(12, wheelSizePx / 2 - 2);
  const hueRad = (safeHue * Math.PI) / 180;
  const puckOffsetX = Math.cos(hueRad) * (safeSat / 100) * puckRadius;
  const puckOffsetY = Math.sin(hueRad) * (safeSat / 100) * puckRadius;

  const updateFromPointer = (
    clientX: number,
    clientY: number,
    mods: { shiftKey?: boolean; lockSat?: boolean } = {}
  ) => {
    const el = wheelRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const radius = Math.max(1, Math.min(rect.width, rect.height) / 2);
    const dx = clientX - cx;
    const dy = clientY - cy;
    const dist = Math.hypot(dx, dy);
    const rawSat = clampPercent(Math.round(Math.min(1, dist / radius) * 100));
    const rawDeg = ((Math.atan2(dy, dx) * 180) / Math.PI + 360) % 360;
    const rawHue = clampHue(Math.round(rawDeg) % 360);

    const anchor = dragAnchorRef.current;
    let nextHue = rawSat === 0 ? 0 : rawHue;
    let nextSat = rawSat;

    if (mods.shiftKey && anchor) {
      // Shift locks hue along the current hue ray (varying saturation only)
      nextHue = anchor.startHue > 0 || anchor.startSat > 0 ? anchor.startHue : rawHue;
      nextSat = rawSat;
    } else if (mods.lockSat && anchor) {
      // Ctrl/Alt locks saturation on a fixed circle (varying hue only)
      nextSat = anchor.startSat;
      nextHue = rawHue;
    }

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
    dragAnchorRef.current = { startHue: safeHue, startSat: safeSat };
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore in jsdom / environments without pointer capture
    }
    updateFromPointer(e.clientX, e.clientY, {
      shiftKey: e.shiftKey,
      lockSat: e.ctrlKey || e.altKey,
    });
  };

  const handleWheelPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (disabled || !draggingRef.current) return;
    updateFromPointer(e.clientX, e.clientY, {
      shiftKey: e.shiftKey,
      lockSat: e.ctrlKey || e.altKey,
    });
  };

  const handleWheelPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    dragAnchorRef.current = null;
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

      <div className={`grading-wheel-layout ${expanded ? "is-expanded" : ""}`.trim()}>
        <div
          ref={wheelRef}
          className={`grading-wheel-disc ${expanded ? "is-expanded" : ""} ${disabled ? "is-disabled" : ""}`.trim()}
          data-testid={`wheel-disc-${zone}`}
          data-wheel-size={String(wheelSizePx)}
          style={{ width: wheelSizePx, height: wheelSizePx }}
          role="group"
          aria-label={`${title} interactive color wheel (Hue ${formatDegrees(safeHue)}, Saturation ${formatUnsignedInt(safeSat)})`}
          tabIndex={disabled ? -1 : 0}
          title={`Drag to tint ${title} • Shift: lock hue • Alt/Ctrl: lock sat • Double-click to reset`}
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
          <DevelopSliderRow
            fieldKey={hueFieldKey}
            label="Hue"
            labelTitle={`Double-click to reset ${hueLabel}`}
            valueText={formatDegrees(safeHue)}
            value={safeHue}
            min={0}
            max={360}
            modified={safeHue > 1e-4}
            disabled={disabled}
            commitLabel={hueLabel}
            trackClass="slider-track-hue-spectrum"
            onChange={(v) => onHueChange(clampHue(v))}
            onCommit={onCommit}
            onReset={onResetHue}
          />
          <DevelopSliderRow
            fieldKey={satFieldKey}
            label="Saturation"
            labelTitle={`Double-click to reset ${satLabel}`}
            valueText={formatUnsignedInt(safeSat)}
            value={safeSat}
            min={0}
            max={100}
            modified={safeSat > 1e-4}
            disabled={disabled}
            commitLabel={satLabel}
            trackClass="slider-track-tint-sat"
            inputStyle={{ background: satTrackBg }}
            onChange={(v) => onSaturationChange(clampPercent(v))}
            onCommit={onCommit}
            onReset={onResetSaturation}
          />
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
      <DevelopSliderRow
        fieldKey="splitBalance"
        label="Balance"
        labelTitle="Shift grading midpoint toward Shadows (-) or Highlights (+) — double-click to reset"
        valueText={formatSignedInt(safeBalance)}
        value={safeBalance}
        min={-100}
        max={100}
        modified={Math.abs(safeBalance) > 1e-4}
        disabled={disabled}
        commitLabel="Split Balance"
        showCenterTick
        onChange={(v) => onChange(clampBalance(v))}
        onCommit={onCommit}
        onReset={onReset}
      />
    </div>
  );
};
