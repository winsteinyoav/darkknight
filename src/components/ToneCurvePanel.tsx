import React, { useMemo, useRef, useState } from "react";
import { Crosshair, RotateCcw } from "lucide-react";
import {
  PARAMETRIC_CURVE_SLIDERS,
  ParametricCurveKey,
  ParametricCurveSettings,
  clampSigned100,
  formatSignedInt,
  hasCurveEdits,
} from "../types/colorTools";
import {
  buildToneCurveSvgPath,
  evaluateParametricCurve,
} from "../engine/colorToolsMath";
import {
  CurveHistogramUnderlay,
  useHasHistogram,
} from "./CurveHistogramUnderlay";
import { useOptionalViewport } from "../store/ViewportContext";

const SVG_WIDTH = 220;
const SVG_HEIGHT = 140;
const PAD_X = 10;
const PAD_Y = 10;
const PLOT_W = SVG_WIDTH - PAD_X * 2;
const PLOT_H = SVG_HEIGHT - PAD_Y * 2;

const ARROW_KEYS = new Set([
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "ArrowDown",
]);

interface DragSession {
  pointerId: number;
  zoneKey: ParametricCurveKey;
  zoneLabel: string;
  startClientY: number;
  startValue: number;
  plotHeightPx: number;
  didMove: boolean;
}

export interface ToneCurvePanelProps {
  curve: ParametricCurveSettings;
  disabled?: boolean;
  onChange: (patch: Partial<ParametricCurveSettings>) => void;
  onCommit: (label?: string) => void;
  onReset: () => void;
  /** Optional root testid (omitted when wrapped by DevelopColorAccordion which owns `panel-tone-curve`). */
  testId?: string;
}

function zoneForNormalizedX(nx: number): {
  key: ParametricCurveKey;
  label: string;
  index: number;
} {
  if (nx < 0.25) return { key: "curveShadows", label: "Shadows", index: 0 };
  if (nx < 0.5) return { key: "curveDarks", label: "Darks", index: 1 };
  if (nx < 0.75) return { key: "curveLights", label: "Lights", index: 2 };
  return { key: "curveHighlights", label: "Highlights", index: 3 };
}

function zoneIndexForKey(key: ParametricCurveKey): number {
  switch (key) {
    case "curveShadows":
      return 0;
    case "curveDarks":
      return 1;
    case "curveLights":
      return 2;
    case "curveHighlights":
      return 3;
  }
}

export const ToneCurvePanel: React.FC<ToneCurvePanelProps> = ({
  curve,
  disabled = false,
  onChange,
  onCommit,
  onReset,
  testId,
}) => {
  const svgRef = useRef<SVGSVGElement | null>(null);
  const dragRef = useRef<DragSession | null>(null);

  const [hoveredZone, setHoveredZone] = useState<ParametricCurveKey | null>(
    null
  );
  const [draggingZone, setDraggingZone] = useState<ParametricCurveKey | null>(
    null
  );
  const hasHistogram = useHasHistogram("rgb");
  const viewport = useOptionalViewport();
  const tatActive = viewport?.tatMode === "curve";

  const modified = hasCurveEdits(curve);

  const curvePath = useMemo(
    () =>
      buildToneCurveSvgPath(curve, SVG_WIDTH, SVG_HEIGHT, PAD_X, PAD_Y, 64),
    [
      curve.curveHighlights,
      curve.curveLights,
      curve.curveDarks,
      curve.curveShadows,
    ]
  );

  const areaPath = useMemo(() => {
    const bottomY = (PAD_Y + PLOT_H).toFixed(2);
    const rightX = (PAD_X + PLOT_W).toFixed(2);
    const leftX = PAD_X.toFixed(2);
    return `${curvePath} L${rightX},${bottomY} L${leftX},${bottomY} Z`;
  }, [curvePath]);

  const anchorPoints = useMemo(() => {
    return PARAMETRIC_CURVE_SLIDERS.map((spec) => {
      const yVal = evaluateParametricCurve(spec.centerX, curve);
      return {
        key: spec.key,
        label: spec.label,
        cx: PAD_X + spec.centerX * PLOT_W,
        cy: PAD_Y + (1 - yVal) * PLOT_H,
        value: curve[spec.key],
      };
    });
  }, [
    curve.curveHighlights,
    curve.curveLights,
    curve.curveDarks,
    curve.curveShadows,
  ]);

  const activeZone = draggingZone ?? hoveredZone;
  const activeZoneIndex = activeZone ? zoneIndexForKey(activeZone) : null;
  const activeZoneMeta = activeZone
    ? PARAMETRIC_CURVE_SLIDERS.find((s) => s.key === activeZone) ?? null
    : null;

  const getNormalizedXFromEvent = (
    e: React.PointerEvent<SVGSVGElement> | React.MouseEvent<SVGSVGElement>
  ): { nx: number; plotHeightPx: number } => {
    const svg = svgRef.current;
    if (!svg) return { nx: 0.5, plotHeightPx: PLOT_H };
    const rect = svg.getBoundingClientRect();
    const scaleX = rect.width / SVG_WIDTH;
    const scaleY = rect.height / SVG_HEIGHT;
    const padXPx = PAD_X * scaleX;
    const plotWPx = Math.max(1, PLOT_W * scaleX);
    const plotHPx = Math.max(24, PLOT_H * scaleY);
    const nx = Math.min(
      1,
      Math.max(0, (e.clientX - rect.left - padXPx) / plotWPx)
    );
    return { nx, plotHeightPx: plotHPx };
  };

  const handleSvgPointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
    if (disabled || e.button !== 0) return;
    const { nx, plotHeightPx } = getNormalizedXFromEvent(e);
    const zone = zoneForNormalizedX(nx);
    dragRef.current = {
      pointerId: e.pointerId,
      zoneKey: zone.key,
      zoneLabel: zone.label,
      startClientY: e.clientY,
      startValue: curve[zone.key],
      plotHeightPx,
      didMove: false,
    };
    setDraggingZone(zone.key);
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Synthetic events in jsdom may not support pointer capture
    }
  };

  const handleSvgPointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    if (disabled) return;
    const session = dragRef.current;
    if (session && session.pointerId === e.pointerId) {
      const dyPx = session.startClientY - e.clientY;
      if (Math.abs(dyPx) >= 1) {
        session.didMove = true;
      }
      const deltaVal = Math.round((dyPx / session.plotHeightPx) * 200);
      const nextVal = clampSigned100(session.startValue + deltaVal);
      if (nextVal !== curve[session.zoneKey]) {
        onChange({ [session.zoneKey]: nextVal });
      }
      return;
    }

    const { nx } = getNormalizedXFromEvent(e);
    setHoveredZone(zoneForNormalizedX(nx).key);
  };

  const finishDrag = (e: React.PointerEvent<SVGSVGElement>) => {
    const session = dragRef.current;
    if (!session || session.pointerId !== e.pointerId) return;
    dragRef.current = null;
    setDraggingZone(null);
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Ignore in non-supporting environments
    }
    if (session.didMove) {
      onCommit(`Tone Curve (${session.zoneLabel})`);
    }
  };

  const handleSvgDoubleClick = (e: React.MouseEvent<SVGSVGElement>) => {
    if (disabled) return;
    const { nx } = getNormalizedXFromEvent(e);
    const zone = zoneForNormalizedX(nx);
    if (Math.abs(curve[zone.key]) > 1e-4) {
      onChange({ [zone.key]: 0 });
      onCommit(`Reset Curve ${zone.label}`);
    }
  };

  const resetSingleZone = (key: ParametricCurveKey, label: string) => {
    if (disabled) return;
    onChange({ [key]: 0 });
    onCommit(`Reset Curve ${label}`);
  };

  return (
    <div
      className="color-panel-body tone-curve-panel"
      data-testid={testId}
    >
      <div className="color-panel-toolbar">
        <span className="color-panel-subtitle">
          {activeZoneMeta ? (
            <>
              <span className="curve-zone-tag">{activeZoneMeta.label}</span>
              <span className="curve-zone-val tabular-nums">
                {formatSignedInt(curve[activeZoneMeta.key])}
              </span>
            </>
          ) : (
            "Parametric Curve"
          )}
        </span>
        <div className="color-panel-toolbar-actions">
          <button
            type="button"
            data-testid="btn-tat-curve"
            aria-pressed={tatActive}
            className={`tat-toggle-btn ${tatActive ? "is-active" : ""}`}
            disabled={disabled || !viewport}
            onClick={() => viewport?.toggleTatMode("curve")}
            title="Targeted Adjustment Tool (TAT) — drag vertically on photo to sculpt tonal zones (Shift = fine precision, Esc = exit)"
            aria-label="Tone Curve Targeted Adjustment Tool"
          >
            <Crosshair size={11} />
            <span>TAT</span>
          </button>

          <button
            type="button"
            data-testid="btn-reset-curve"
            className="color-reset-btn"
            disabled={disabled || !modified}
            onClick={onReset}
            title="Reset Tone Curve"
            aria-label="Reset Tone Curve"
          >
            <RotateCcw size={11} />
            <span>Reset</span>
          </button>
        </div>
      </div>

      <div
        className={`tone-curve-graph-wrap ${
          draggingZone ? "is-dragging" : ""
        } ${disabled ? "is-disabled" : ""}`}
      >
        <svg
          ref={svgRef}
          data-testid="tone-curve-svg"
          data-has-histogram={hasHistogram ? "true" : "false"}
          className="tone-curve-svg"
          viewBox={`0 0 ${SVG_WIDTH} ${SVG_HEIGHT}`}
          role="img"
          aria-label="Parametric Tone Curve graph — drag vertically in any tonal zone to adjust"
          onPointerDown={handleSvgPointerDown}
          onPointerMove={handleSvgPointerMove}
          onPointerUp={finishDrag}
          onPointerCancel={finishDrag}
          onPointerLeave={() => {
            if (!dragRef.current) setHoveredZone(null);
          }}
          onDoubleClick={handleSvgDoubleClick}
        >
          {/* Plot background */}
          <rect
            x={PAD_X}
            y={PAD_Y}
            width={PLOT_W}
            height={PLOT_H}
            fill="#181818"
            stroke="#2f2f2f"
            strokeWidth={1}
          />

          {/* Live luminance histogram silhouette underlay */}
          <CurveHistogramUnderlay
            channel="rgb"
            width={PLOT_W}
            height={PLOT_H}
            x={PAD_X}
            y={PAD_Y}
          />

          {/* Active hover/drag tonal quadrant highlight */}
          {activeZoneIndex !== null && (
            <rect
              x={PAD_X + (PLOT_W / 4) * activeZoneIndex}
              y={PAD_Y}
              width={PLOT_W / 4}
              height={PLOT_H}
              fill="rgba(76, 139, 245, 0.10)"
            />
          )}

          {/* 4x4 tonal zone grid */}
          {[0.25, 0.5, 0.75].map((frac) => {
            const gx = PAD_X + frac * PLOT_W;
            const gy = PAD_Y + frac * PLOT_H;
            return (
              <g key={frac}>
                <line
                  x1={gx}
                  y1={PAD_Y}
                  x2={gx}
                  y2={PAD_Y + PLOT_H}
                  stroke="rgba(255, 255, 255, 0.08)"
                  strokeWidth={1}
                />
                <line
                  x1={PAD_X}
                  y1={gy}
                  x2={PAD_X + PLOT_W}
                  y2={gy}
                  stroke="rgba(255, 255, 255, 0.08)"
                  strokeWidth={1}
                />
              </g>
            );
          })}

          {/* Diagonal identity reference line */}
          <line
            x1={PAD_X}
            y1={PAD_Y + PLOT_H}
            x2={PAD_X + PLOT_W}
            y2={PAD_Y}
            stroke="rgba(255, 255, 255, 0.22)"
            strokeWidth={1}
            strokeDasharray="3 3"
          />

          {/* Subtle translucent fill under transfer curve */}
          <path d={areaPath} fill="rgba(224, 224, 224, 0.05)" stroke="none" />

          {/* Live parametric transfer curve */}
          <path
            data-testid="tone-curve-path"
            d={curvePath}
            fill="none"
            stroke="#e0e0e0"
            strokeWidth={1.75}
            strokeLinecap="round"
            strokeLinejoin="round"
          />

          {/* Anchored black & white endpoints */}
          <circle
            cx={PAD_X}
            cy={PAD_Y + PLOT_H}
            r={2.4}
            fill="#9a9a9a"
          />
          <circle
            cx={PAD_X + PLOT_W}
            cy={PAD_Y}
            r={2.4}
            fill="#e0e0e0"
          />

          {/* 4 tonal zone control markers */}
          {anchorPoints.map((pt) => {
            const isActive = activeZone === pt.key;
            const isZoneMod = Math.abs(pt.value) > 1e-4;
            return (
              <circle
                key={pt.key}
                cx={pt.cx}
                cy={pt.cy}
                r={isActive ? 3.5 : 2.3}
                fill={
                  isActive
                    ? "#4c8bf5"
                    : isZoneMod
                      ? "#e0e0e0"
                      : "rgba(224, 224, 224, 0.45)"
                }
                stroke="#141414"
                strokeWidth={1}
              />
            );
          })}
        </svg>

        <div className="tone-curve-zone-axis" aria-hidden="true">
          <span>Shadows</span>
          <span>Darks</span>
          <span>Lights</span>
          <span>Highlights</span>
        </div>
      </div>

      {/* 4 Parametric Zone Sliders */}
      <div className="color-sliders-list">
        {PARAMETRIC_CURVE_SLIDERS.map((spec) => {
          const val = curve[spec.key];
          const isModified = Math.abs(val) > 1e-4;
          const isHighlighted = activeZone === spec.key;

          return (
            <div
              key={spec.key}
              className={`slider-row ${isModified ? "is-modified" : ""} ${
                isHighlighted ? "is-zone-highlighted" : ""
              }`}
              onMouseEnter={() => {
                if (!dragRef.current) setHoveredZone(spec.key);
              }}
              onMouseLeave={() => {
                if (!dragRef.current) setHoveredZone(null);
              }}
            >
              <div className="slider-row-top">
                <label
                  htmlFor={`dk-slider-${spec.key}`}
                  data-testid={`slider-label-${spec.key}`}
                  className="slider-label"
                  onDoubleClick={() => resetSingleZone(spec.key, spec.label)}
                  title={`Double-click to reset ${spec.label}`}
                >
                  {spec.label}
                </label>
                <span
                  data-testid={`slider-value-${spec.key}`}
                  className="slider-value tabular-nums"
                  onDoubleClick={() => resetSingleZone(spec.key, spec.label)}
                  title="Double-click to reset"
                >
                  {formatSignedInt(val)}
                </span>
              </div>

              <div className="slider-track-wrap">
                <div className="slider-center-tick" aria-hidden="true" />
                <input
                  id={`dk-slider-${spec.key}`}
                  type="range"
                  data-testid={`slider-${spec.key}`}
                  min={-100}
                  max={100}
                  step={1}
                  value={val}
                  disabled={disabled}
                  className="dk-range develop-range"
                  onChange={(e) =>
                    onChange({
                      [spec.key]: clampSigned100(Number(e.target.value)),
                    })
                  }
                  onPointerUp={() => onCommit(`Tone Curve (${spec.label})`)}
                  onMouseUp={() => onCommit(`Tone Curve (${spec.label})`)}
                  onBlur={() => onCommit(`Tone Curve (${spec.label})`)}
                  onKeyUp={(e) => {
                    if (ARROW_KEYS.has(e.key)) {
                      onCommit(`Tone Curve (${spec.label})`);
                    }
                  }}
                  onDoubleClick={() => resetSingleZone(spec.key, spec.label)}
                />
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};
