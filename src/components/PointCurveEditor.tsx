import React, { useMemo, useRef, useState } from "react";
import { RotateCcw } from "lucide-react";
import {
  CurvePoint, MAX_CURVE_POINTS, MIN_CURVE_POINT_GAP, POINT_CURVE_CHANNELS,
  PointCurveChannel, PointCurvePatch, PointCurveSlice, ToneCurveMode,
  clampUnit, createIdentityCurve, isIdentityCurve, pointCurveKeyForChannel,
  sanitizeCurvePoints,
} from "../types/masteryTools";
import { buildPointCurveSvgPath } from "../engine/masteryMath";
import {
  POINT_CURVE_PRESETS,
  cloneCurvePresetPoints,
  getCurvePresetById,
  matchCurvePresetId,
} from "../engine/curvePresets";
import { useHasHistogram } from "./CurveHistogramUnderlay";
import {
  CURVE_PAD_X, CURVE_PAD_Y, CURVE_PLOT_H, CURVE_PLOT_W,
  CURVE_SVG_HEIGHT, CURVE_SVG_WIDTH, PointCurveSvgCanvas,
} from "./PointCurveSvgCanvas";

const DRAG_MIN_X_GAP = 0.015;
const DRAG_OUT_REMOVE_MARGIN_PX = 18;

interface DragSession {
  pointerId: number;
  pointIndex: number;
  originPoints: CurvePoint[];
  points: CurvePoint[];
  inserted: boolean;
  didMove: boolean;
  draggedOutOfBounds: boolean;
  startClientX: number;
  startClientY: number;
}

export interface CurveModeToggleProps {
  mode: ToneCurveMode;
  onChange: (mode: ToneCurveMode) => void;
  disabled?: boolean;
}

export const CurveModeToggle: React.FC<CurveModeToggleProps> = ({
  mode,
  onChange,
  disabled = false,
}) => (
  <div className="curve-mode-toggle" role="group" aria-label="Tone Curve Mode">
    <button
      type="button"
      data-testid="curve-mode-parametric"
      className={`curve-mode-btn ${mode === "parametric" ? "is-active" : ""}`}
      aria-pressed={mode === "parametric"}
      disabled={disabled}
      onClick={() => onChange("parametric")}
      title="Parametric 4-Zone Tone Curve"
    >
      Parametric
    </button>
    <button
      type="button"
      data-testid="curve-mode-point"
      className={`curve-mode-btn ${mode === "point" ? "is-active" : ""}`}
      aria-pressed={mode === "point"}
      disabled={disabled}
      onClick={() => onChange("point")}
      title="RGB / Red / Green / Blue Point Curve"
    >
      Point
    </button>
  </div>
);

export interface PointCurveEditorProps {
  curves: PointCurveSlice;
  disabled?: boolean;
  onChange: (patch: PointCurvePatch) => void;
  onCommit: (label?: string) => void;
  onResetChannel?: (channel: PointCurveChannel) => void;
  activeChannel?: PointCurveChannel;
  onChannelChange?: (channel: PointCurveChannel) => void;
  testId?: string;
}

function roundCoord(v: number): number {
  return Math.round(clampUnit(v) * 10000) / 10000;
}

export const PointCurveEditor: React.FC<PointCurveEditorProps> = ({
  curves,
  disabled = false,
  onChange,
  onCommit,
  onResetChannel,
  activeChannel: controlledChannel,
  onChannelChange,
  testId = "panel-point-curve",
}) => {
  const [internalChannel, setInternalChannel] = useState<PointCurveChannel>("rgb");
  const activeChannel = controlledChannel ?? internalChannel;
  const hasHistogram = useHasHistogram(activeChannel);

  const [selectedIndex, setSelectedIndex] = useState<number | null>(null);
  const [draggingIndex, setDraggingIndex] = useState<number | null>(null);
  const [dragRemoving, setDragRemoving] = useState<boolean>(false);

  const svgRef = useRef<SVGSVGElement | null>(null);
  const dragRef = useRef<DragSession | null>(null);

  const setChannel = (next: PointCurveChannel) => {
    setSelectedIndex(null);
    setDraggingIndex(null);
    setDragRemoving(false);
    dragRef.current = null;
    if (controlledChannel === undefined) setInternalChannel(next);
    onChannelChange?.(next);
  };

  const activeMeta =
    POINT_CURVE_CHANNELS.find((c) => c.channel === activeChannel) ??
    POINT_CURVE_CHANNELS[0];

  const activePoints = useMemo(
    () => sanitizeCurvePoints(curves[activeMeta.key]),
    [curves, activeMeta.key]
  );
  const activeIsIdentity = isIdentityCurve(activePoints);

  const activePath = useMemo(
    () => buildPointCurveSvgPath(activePoints, CURVE_SVG_WIDTH, CURVE_SVG_HEIGHT, CURVE_PAD_X, CURVE_PAD_Y, 96),
    [activePoints]
  );

  const areaPath = useMemo(() => {
    const bottomY = (CURVE_PAD_Y + CURVE_PLOT_H).toFixed(2);
    const rightX = (CURVE_PAD_X + CURVE_PLOT_W).toFixed(2);
    return `${activePath} L${rightX},${bottomY} L${CURVE_PAD_X.toFixed(2)},${bottomY} Z`;
  }, [activePath]);

  const ghostCurves = useMemo(() => {
    return POINT_CURVE_CHANNELS.filter((m) => m.channel !== activeChannel)
      .map((m) => {
        const pts = sanitizeCurvePoints(curves[m.key]);
        if (isIdentityCurve(pts)) return null;
        return {
          channel: m.channel,
          stroke: m.stroke,
          d: buildPointCurveSvgPath(pts, CURVE_SVG_WIDTH, CURVE_SVG_HEIGHT, CURVE_PAD_X, CURVE_PAD_Y, 64),
        };
      })
      .filter((g): g is NonNullable<typeof g> => g !== null);
  }, [curves, activeChannel]);

  const clientToNormalized = (clientX: number, clientY: number): { nx: number; ny: number } => {
    const svg = svgRef.current;
    if (!svg) return { nx: 0.5, ny: 0.5 };
    const rect = svg.getBoundingClientRect();
    const width = rect.width > 0 ? rect.width : CURVE_SVG_WIDTH;
    const height = rect.height > 0 ? rect.height : CURVE_SVG_HEIGHT;
    const scaleX = width / CURVE_SVG_WIDTH;
    const scaleY = height / CURVE_SVG_HEIGHT;
    const nx = clampUnit((clientX - rect.left - CURVE_PAD_X * scaleX) / Math.max(1, CURVE_PLOT_W * scaleX));
    const ny = clampUnit(1 - (clientY - rect.top - CURVE_PAD_Y * scaleY) / Math.max(1, CURVE_PLOT_H * scaleY));
    return { nx: roundCoord(nx), ny: roundCoord(ny) };
  };

  const emitPoints = (nextPoints: CurvePoint[]) => {
    onChange({ [pointCurveKeyForChannel(activeChannel)]: nextPoints });
  };

  const startHandleDrag = (
    e: React.PointerEvent<Element>,
    index: number,
    pointsSnapshot: CurvePoint[],
    inserted: boolean
  ) => {
    const cloned = pointsSnapshot.map((p) => ({ ...p }));
    dragRef.current = {
      pointerId: e.pointerId,
      pointIndex: index,
      originPoints: cloned.map((p) => ({ ...p })),
      points: cloned,
      inserted,
      didMove: false,
      draggedOutOfBounds: false,
      startClientX: e.clientX,
      startClientY: e.clientY,
    };
    setSelectedIndex(index);
    setDragRemoving(false);
    if (inserted) {
      setDraggingIndex(index);
      try { svgRef.current?.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    }
  };

  const handleSvgPointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
    if (disabled || e.button !== 0 || activePoints.length >= MAX_CURVE_POINTS) return;
    const { nx, ny } = clientToNormalized(e.clientX, e.clientY);
    const existingIdx = activePoints.findIndex((pt) => Math.abs(pt.x - nx) < MIN_CURVE_POINT_GAP * 2);
    if (existingIdx !== -1) {
      startHandleDrag(e, existingIdx, activePoints, false);
      return;
    }
    const nextPoints = [...activePoints, { x: nx, y: ny }].sort((a, b) => a.x - b.x);
    const insertedIdx = nextPoints.findIndex((pt) => pt.x === nx && pt.y === ny);
    emitPoints(nextPoints);
    startHandleDrag(e, insertedIdx === -1 ? 1 : insertedIdx, nextPoints, true);
  };

  const handleNodePointerDown = (e: React.PointerEvent<SVGCircleElement>, index: number) => {
    if (disabled || e.button !== 0) return;
    e.stopPropagation();
    startHandleDrag(e, index, activePoints, false);
  };

  const handleSvgPointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    if (disabled) return;
    const session = dragRef.current;
    if (!session || session.pointerId !== e.pointerId) return;

    const dxPx = Math.abs(e.clientX - session.startClientX);
    const dyPx = Math.abs(e.clientY - session.startClientY);
    if (!session.didMove && (dxPx >= 1.5 || dyPx >= 1.5)) {
      session.didMove = true;
      setDraggingIndex(session.pointIndex);
      try {
        if (!svgRef.current?.hasPointerCapture(e.pointerId)) {
          svgRef.current?.setPointerCapture(e.pointerId);
        }
      } catch { /* ignore */ }
    }
    if (!session.didMove && !session.inserted) return;

    const idx = session.pointIndex;
    const isInterior = idx > 0 && idx < session.originPoints.length - 1;
    const rect = svgRef.current?.getBoundingClientRect();
    const isOutsideBox =
      isInterior &&
      rect != null &&
      rect.width > 0 &&
      rect.height > 0 &&
      (e.clientX < rect.left - DRAG_OUT_REMOVE_MARGIN_PX ||
        e.clientX > rect.right + DRAG_OUT_REMOVE_MARGIN_PX ||
        e.clientY < rect.top - DRAG_OUT_REMOVE_MARGIN_PX ||
        e.clientY > rect.bottom + DRAG_OUT_REMOVE_MARGIN_PX);

    if (isOutsideBox) {
      if (!session.draggedOutOfBounds) {
        session.draggedOutOfBounds = true;
        setDragRemoving(true);
        emitPoints(session.originPoints.filter((_, i) => i !== idx));
      }
      return;
    }

    if (session.draggedOutOfBounds) {
      session.draggedOutOfBounds = false;
      setDragRemoving(false);
    }

    const { nx, ny } = clientToNormalized(e.clientX, e.clientY);
    const pts = session.points;
    let clampedX = nx;
    if (idx === 0) {
      const upper = pts.length > 1 ? pts[1].x - DRAG_MIN_X_GAP : 0.95;
      clampedX = roundCoord(Math.min(Math.max(0, nx), Math.max(0, upper)));
    } else if (idx === pts.length - 1) {
      const lower = pts.length > 1 ? pts[pts.length - 2].x + DRAG_MIN_X_GAP : 0.05;
      clampedX = roundCoord(Math.max(Math.min(1, nx), Math.min(1, lower)));
    } else {
      clampedX = roundCoord(Math.min(Math.max(pts[idx - 1].x + DRAG_MIN_X_GAP, nx), pts[idx + 1].x - DRAG_MIN_X_GAP));
    }

    const updated = pts.map((p, i) => (i === idx ? { x: clampedX, y: roundCoord(ny) } : p));
    session.points = updated;
    emitPoints(updated);
  };

  const finishDrag = (e: React.PointerEvent<SVGSVGElement>) => {
    const session = dragRef.current;
    if (!session || session.pointerId !== e.pointerId) return;
    dragRef.current = null;
    setDraggingIndex(null);
    setDragRemoving(false);
    try {
      if (svgRef.current?.hasPointerCapture(e.pointerId)) {
        svgRef.current.releasePointerCapture(e.pointerId);
      }
    } catch { /* ignore */ }

    if (
      session.draggedOutOfBounds &&
      session.pointIndex > 0 &&
      session.pointIndex < session.originPoints.length - 1
    ) {
      setSelectedIndex(null);
      emitPoints(session.originPoints.filter((_, i) => i !== session.pointIndex));
      onCommit(`Remove Point Curve Node (${activeMeta.label})`);
      return;
    }

    if (session.inserted) {
      onCommit(session.didMove ? `Point Curve (${activeMeta.label})` : `Add Point Curve Node (${activeMeta.label})`);
    } else if (session.didMove) {
      onCommit(`Point Curve (${activeMeta.label})`);
    }
  };

  const handleDeleteNode = (index: number) => {
    if (disabled || index <= 0 || index >= activePoints.length - 1) return;
    setSelectedIndex(null);
    emitPoints(activePoints.filter((_, i) => i !== index));
    onCommit(`Remove Point Curve Node (${activeMeta.label})`);
  };

  const handleNodeDoubleClick = (e: React.MouseEvent<SVGCircleElement>, index: number) => {
    e.stopPropagation();
    handleDeleteNode(index);
  };

  const handleNodeKeyDown = (e: React.KeyboardEvent<SVGCircleElement>, index: number) => {
    if (disabled) return;
    if (e.key === "Delete" || e.key === "Backspace") {
      if (index > 0 && index < activePoints.length - 1) { e.preventDefault(); handleDeleteNode(index); }
      return;
    }
    const step = e.shiftKey ? 0.005 : 0.02;
    let dx = 0;
    let dy = 0;
    if (e.key === "ArrowUp") dy = step;
    else if (e.key === "ArrowDown") dy = -step;
    else if (e.key === "ArrowRight") dx = step;
    else if (e.key === "ArrowLeft") dx = -step;
    else return;

    e.preventDefault();
    const cur = activePoints[index];
    const minX = index === 0 ? 0 : activePoints[index - 1].x + DRAG_MIN_X_GAP;
    const maxX = index === activePoints.length - 1 ? 1 : activePoints[index + 1].x - DRAG_MIN_X_GAP;
    const nextPoints = activePoints.map((p, i) =>
      i === index
        ? { x: roundCoord(Math.min(maxX, Math.max(minX, cur.x + dx))), y: roundCoord(clampUnit(cur.y + dy)) }
        : p
    );
    emitPoints(nextPoints);
    onCommit(`Point Curve (${activeMeta.label})`);
  };

  const handleResetActiveChannel = () => {
    if (disabled) return;
    setSelectedIndex(null);
    if (onResetChannel) {
      onResetChannel(activeChannel);
    } else {
      emitPoints(createIdentityCurve());
      onCommit(`Reset ${activeMeta.label} Point Curve`);
    }
  };

  const matchedPresetId = useMemo(
    () => matchCurvePresetId(curves.pointCurveRgb),
    [curves.pointCurveRgb]
  );

  const handlePresetChange = (e: React.ChangeEvent<HTMLSelectElement>) => {
    if (disabled) return;
    const preset = getCurvePresetById(e.target.value);
    if (!preset) return;
    setSelectedIndex(null);
    if (activeChannel !== "rgb") setChannel("rgb");
    onChange({ pointCurveRgb: cloneCurvePresetPoints(preset.id) });
    onCommit(`Curve Preset: ${preset.label}`);
  };

  const activePoint =
    selectedIndex !== null && selectedIndex < activePoints.length
      ? activePoints[selectedIndex]
      : null;

  const handleNumericCoordChange = (axis: "x" | "y", rawText: string) => {
    if (disabled || selectedIndex === null || selectedIndex >= activePoints.length) return;
    const parsed = Number(rawText);
    if (!Number.isFinite(parsed)) return;
    const norm = clampUnit(Math.round(parsed) / 255);
    const idx = selectedIndex;
    const cur = activePoints[idx];
    const minX = idx === 0 ? 0 : activePoints[idx - 1].x + DRAG_MIN_X_GAP;
    const maxX = idx === activePoints.length - 1 ? 1 : activePoints[idx + 1].x - DRAG_MIN_X_GAP;
    const nextPt: CurvePoint =
      axis === "x"
        ? { x: roundCoord(Math.min(maxX, Math.max(minX, norm))), y: cur.y }
        : { x: cur.x, y: roundCoord(norm) };
    const nextPoints = activePoints.map((p, i) => (i === idx ? nextPt : p));
    emitPoints(nextPoints);
  };

  const commitNumericCoord = () => {
    if (disabled || selectedIndex === null) return;
    onCommit(`Point Curve (${activeMeta.label})`);
  };

  return (
    <div className="color-panel-body point-curve-panel" data-testid={testId} data-channel={activeChannel}>
      <div className="point-curve-header-bar">
        <div className="point-curve-channel-strip" role="tablist" aria-label="Point Curve Channel">
          {POINT_CURVE_CHANNELS.map((meta) => {
            const isSelected = meta.channel === activeChannel;
            const channelMod = !isIdentityCurve(curves[meta.key]);
            return (
              <button
                key={meta.channel}
                type="button"
                role="tab"
                aria-selected={isSelected}
                data-testid={`point-curve-channel-${meta.channel}`}
                className={`point-curve-channel-btn is-ch-${meta.channel} ${isSelected ? "is-active" : ""}`}
                disabled={disabled}
                onClick={() => setChannel(meta.channel)}
                title={`${meta.label} Point Curve`}
              >
                <span data-testid={`point-curve-tab-${meta.channel}`} className="point-curve-tab-inner">
                  <span className="point-curve-channel-swatch" style={{ backgroundColor: meta.stroke }} aria-hidden="true" />
                  <span>{meta.label}</span>
                  {channelMod && (
                    <span className="point-curve-mod-dot" style={{ backgroundColor: meta.stroke }} aria-hidden="true" />
                  )}
                </span>
              </button>
            );
          })}
        </div>

        <button
          type="button"
          data-testid="btn-reset-point-curve"
          className="color-reset-btn"
          disabled={disabled || activeIsIdentity}
          onClick={handleResetActiveChannel}
          title={`Reset ${activeMeta.label} Point Curve`}
          aria-label={`Reset ${activeMeta.label} Point Curve`}
        >
          <RotateCcw size={11} />
          <span>Reset</span>
        </button>
      </div>

      <div
        className="point-curve-preset-row"
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          marginBottom: 4,
        }}
      >
        <label
          htmlFor="dk-select-curve-preset"
          className="slider-label"
          style={{ fontSize: "10.5px", color: "var(--text-secondary, #a8a8a8)" }}
        >
          Point Curve
        </label>
        <select
          id="dk-select-curve-preset"
          data-testid="select-curve-preset"
          aria-label="Point Curve Preset"
          className="dk-select"
          value={matchedPresetId}
          disabled={disabled}
          onChange={handlePresetChange}
          style={{
            flex: "0 1 auto",
            width: "136px",
            height: "22px",
            padding: "0 18px 0 6px",
            fontSize: "10.5px",
          }}
        >
          {POINT_CURVE_PRESETS.map((preset) => (
            <option key={preset.id} value={preset.id}>
              {preset.label}
            </option>
          ))}
          {matchedPresetId === "custom" && (
            <option value="custom" disabled>
              Custom
            </option>
          )}
        </select>
      </div>

      <div className="point-curve-status-row">
        <span className="point-curve-coords tabular-nums">
          {activePoint ? (
            <>
              <label className="point-curve-coord-label" htmlFor="dk-curve-in-input">In</label>{" "}
              <input
                id="dk-curve-in-input"
                type="number"
                data-testid="point-curve-in-input"
                aria-label="Curve point input value (0 to 255)"
                className="point-curve-coord-input tabular-nums"
                min={0}
                max={255}
                step={1}
                disabled={disabled}
                value={Math.round(activePoint.x * 255)}
                onChange={(e) => handleNumericCoordChange("x", e.target.value)}
                onBlur={commitNumericCoord}
                onKeyDown={(e) => {
                  e.stopPropagation();
                  if (e.key === "Enter") {
                    e.preventDefault();
                    commitNumericCoord();
                  }
                }}
              />
              <span className="point-curve-coord-sep">·</span>
              <label className="point-curve-coord-label" htmlFor="dk-curve-out-input">Out</label>{" "}
              <input
                id="dk-curve-out-input"
                type="number"
                data-testid="point-curve-out-input"
                aria-label="Curve point output value (0 to 255)"
                className="point-curve-coord-input tabular-nums"
                min={0}
                max={255}
                step={1}
                disabled={disabled}
                value={Math.round(activePoint.y * 255)}
                onChange={(e) => handleNumericCoordChange("y", e.target.value)}
                onBlur={commitNumericCoord}
                onKeyDown={(e) => {
                  e.stopPropagation();
                  if (e.key === "Enter") {
                    e.preventDefault();
                    commitNumericCoord();
                  }
                }}
              />
            </>
          ) : (
            `${activeMeta.label} Curve · ${activePoints.length} pts`
          )}
        </span>
        <span className="point-curve-hint">
          {dragRemoving ? "Release to remove node" : "Drag off or dbl-click to remove"}
        </span>
      </div>

      <PointCurveSvgCanvas
        svgRef={svgRef}
        activeChannel={activeChannel}
        activeLabel={activeMeta.label}
        activeStroke={activeMeta.stroke}
        activeFillTint={activeMeta.fillTint}
        activePoints={activePoints}
        activePath={activePath}
        areaPath={areaPath}
        ghostCurves={ghostCurves}
        hasHistogram={hasHistogram}
        selectedIndex={selectedIndex}
        draggingIndex={draggingIndex}
        disabled={disabled}
        onSvgPointerDown={handleSvgPointerDown}
        onSvgPointerMove={handleSvgPointerMove}
        onFinishDrag={finishDrag}
        onNodePointerDown={handleNodePointerDown}
        onNodeDoubleClick={handleNodeDoubleClick}
        onNodeKeyDown={handleNodeKeyDown}
      />
    </div>
  );
};
