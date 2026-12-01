import React from "react";
import {
  CurvePoint,
  PointCurveChannel,
} from "../types/masteryTools";
import { CurveHistogramUnderlay } from "./CurveHistogramUnderlay";

export const CURVE_SVG_WIDTH = 220;
export const CURVE_SVG_HEIGHT = 160;
export const CURVE_PAD_X = 10;
export const CURVE_PAD_Y = 10;
export const CURVE_PLOT_W = CURVE_SVG_WIDTH - CURVE_PAD_X * 2;
export const CURVE_PLOT_H = CURVE_SVG_HEIGHT - CURVE_PAD_Y * 2;

export interface GhostCurvePath {
  channel: PointCurveChannel;
  stroke: string;
  d: string;
}

export interface PointCurveSvgCanvasProps {
  svgRef: React.RefObject<SVGSVGElement>;
  activeChannel: PointCurveChannel;
  activeLabel: string;
  activeStroke: string;
  activeFillTint: string;
  activePoints: CurvePoint[];
  activePath: string;
  areaPath: string;
  ghostCurves: GhostCurvePath[];
  hasHistogram: boolean;
  selectedIndex: number | null;
  draggingIndex: number | null;
  disabled: boolean;
  onSvgPointerDown: (e: React.PointerEvent<SVGSVGElement>) => void;
  onSvgPointerMove: (e: React.PointerEvent<SVGSVGElement>) => void;
  onFinishDrag: (e: React.PointerEvent<SVGSVGElement>) => void;
  onNodePointerDown: (
    e: React.PointerEvent<SVGCircleElement>,
    index: number
  ) => void;
  onNodeDoubleClick: (
    e: React.MouseEvent<SVGCircleElement>,
    index: number
  ) => void;
  onNodeKeyDown: (
    e: React.KeyboardEvent<SVGCircleElement>,
    index: number
  ) => void;
}

export const PointCurveSvgCanvas: React.FC<PointCurveSvgCanvasProps> = ({
  svgRef,
  activeChannel,
  activeLabel,
  activeStroke,
  activeFillTint,
  activePoints,
  activePath,
  areaPath,
  ghostCurves,
  hasHistogram,
  selectedIndex,
  draggingIndex,
  disabled,
  onSvgPointerDown,
  onSvgPointerMove,
  onFinishDrag,
  onNodePointerDown,
  onNodeDoubleClick,
  onNodeKeyDown,
}) => {
  return (
    <div
      className={`point-curve-graph-wrap ${
        draggingIndex !== null ? "is-dragging" : ""
      } ${disabled ? "is-disabled" : ""}`}
    >
      <svg
        ref={svgRef}
        data-testid="point-curve-svg"
        data-has-histogram={hasHistogram ? "true" : "false"}
        className="point-curve-svg"
        viewBox={`0 0 ${CURVE_SVG_WIDTH} ${CURVE_SVG_HEIGHT}`}
        role="img"
        aria-label={`${activeLabel} Point Tone Curve editor — click to insert control points, drag handles to shape tone`}
        onPointerDown={onSvgPointerDown}
        onPointerMove={onSvgPointerMove}
        onPointerUp={onFinishDrag}
        onPointerCancel={onFinishDrag}
      >
        {/* Plot background */}
        <rect
          x={CURVE_PAD_X}
          y={CURVE_PAD_Y}
          width={CURVE_PLOT_W}
          height={CURVE_PLOT_H}
          fill="#161616"
          stroke="#2f2f2f"
          strokeWidth={1}
        />

        {/* Live channel-aware histogram silhouette underlay */}
        <CurveHistogramUnderlay
          channel={activeChannel}
          width={CURVE_PLOT_W}
          height={CURVE_PLOT_H}
          x={CURVE_PAD_X}
          y={CURVE_PAD_Y}
        />

        {/* 4x4 darkroom tonal grid */}
        {[0.25, 0.5, 0.75].map((frac) => {
          const gx = CURVE_PAD_X + frac * CURVE_PLOT_W;
          const gy = CURVE_PAD_Y + frac * CURVE_PLOT_H;
          return (
            <g key={frac}>
              <line
                x1={gx}
                y1={CURVE_PAD_Y}
                x2={gx}
                y2={CURVE_PAD_Y + CURVE_PLOT_H}
                stroke="rgba(255, 255, 255, 0.08)"
                strokeWidth={1}
              />
              <line
                x1={CURVE_PAD_X}
                y1={gy}
                x2={CURVE_PAD_X + CURVE_PLOT_W}
                y2={gy}
                stroke="rgba(255, 255, 255, 0.08)"
                strokeWidth={1}
              />
            </g>
          );
        })}

        {/* Diagonal identity reference line */}
        <line
          x1={CURVE_PAD_X}
          y1={CURVE_PAD_Y + CURVE_PLOT_H}
          x2={CURVE_PAD_X + CURVE_PLOT_W}
          y2={CURVE_PAD_Y}
          stroke="rgba(255, 255, 255, 0.2)"
          strokeWidth={1}
          strokeDasharray="3 3"
        />

        {/* Ghost curves of other modified channels */}
        {ghostCurves.map((ghost) => (
          <path
            key={ghost.channel}
            d={ghost.d}
            fill="none"
            stroke={ghost.stroke}
            strokeWidth={1.15}
            strokeOpacity={0.32}
            strokeLinecap="round"
            strokeLinejoin="round"
            pointerEvents="none"
          />
        ))}

        {/* Subtle tinted fill under active curve */}
        <path
          d={areaPath}
          fill={activeFillTint}
          stroke="none"
          pointerEvents="none"
        />

        {/* Live Fritsch-Carlson monotonic cubic spline path */}
        <path
          data-testid="point-curve-path"
          d={activePath}
          fill="none"
          stroke={activeStroke}
          strokeWidth={1.85}
          strokeLinecap="round"
          strokeLinejoin="round"
          pointerEvents="none"
        />

        {/* Interactive control point handles */}
        {activePoints.map((pt, idx) => {
          const cx = CURVE_PAD_X + pt.x * CURVE_PLOT_W;
          const cy = CURVE_PAD_Y + (1 - pt.y) * CURVE_PLOT_H;
          const isEndpoint = idx === 0 || idx === activePoints.length - 1;
          const isSelected = selectedIndex === idx;
          const isDragging = draggingIndex === idx;

          return (
            <g key={`${activeChannel}-${idx}`}>
              {(isSelected || isDragging) && (
                <circle
                  cx={cx}
                  cy={cy}
                  r={8}
                  fill="none"
                  stroke={activeStroke}
                  strokeOpacity={0.35}
                  strokeWidth={1.5}
                  pointerEvents="none"
                />
              )}
              <circle
                data-testid={`point-curve-handle-${idx}`}
                data-endpoint={isEndpoint ? "true" : "false"}
                className={`point-curve-handle ${
                  isDragging ? "is-dragging" : ""
                } ${isSelected ? "is-selected" : ""}`}
                cx={cx}
                cy={cy}
                r={isDragging ? 5.2 : isSelected ? 4.8 : 4.2}
                fill={isSelected || isDragging ? activeStroke : "#1c1c1c"}
                stroke={activeStroke}
                strokeWidth={1.6}
                tabIndex={disabled ? -1 : 0}
                role="slider"
                aria-label={`${activeLabel} curve handle ${idx + 1} (In ${Math.round(
                  pt.x * 255
                )}, Out ${Math.round(pt.y * 255)})`}
                aria-valuemin={0}
                aria-valuemax={255}
                aria-valuenow={Math.round(pt.y * 255)}
                onPointerDown={(e) => onNodePointerDown(e, idx)}
                onDoubleClick={(e) => onNodeDoubleClick(e, idx)}
                onKeyDown={(e) => onNodeKeyDown(e, idx)}
              />
            </g>
          );
        })}
      </svg>

      <div className="point-curve-axis-bar" aria-hidden="true">
        <span>Blacks</span>
        <span>Shadows</span>
        <span>Midtones</span>
        <span>Highlights</span>
      </div>
    </div>
  );
};
