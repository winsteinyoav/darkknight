import React from "react";
import { formatEditValue } from "../types/darkknight";
import { CropRect } from "../engine/colorPipeline";

export const MIN_CROP = 0.05;

// Internal module pub/sub shared between CropToolbar and CropOverlay (zero DevelopView edits)
let horizonToolActiveState = false;
const horizonToolListeners = new Set<() => void>();

export function subscribeHorizonTool(listener: () => void): () => void {
  horizonToolListeners.add(listener);
  return () => {
    horizonToolListeners.delete(listener);
  };
}

export function getHorizonToolSnapshot(): boolean {
  return horizonToolActiveState;
}

export function setHorizonToolActive(active: boolean): void {
  if (horizonToolActiveState === active) return;
  horizonToolActiveState = active;
  for (const listener of horizonToolListeners) listener();
}

export interface RulerSegment {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  angleDeg: number;
}

export type HandleId = "nw" | "ne" | "sw" | "se";

export function clampVal(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

export function fitAspectSize(
  rawW: number,
  rawH: number,
  maxW: number,
  maxH: number,
  normRatio: number
): [number, number] {
  // Blend horizontal & vertical pointer intent so dragging along either axis responds smoothly
  const targetW = (rawW + rawH * normRatio) * 0.5;
  let w = clampVal(targetW, MIN_CROP, maxW);
  let h = w / normRatio;

  if (h > maxH) {
    h = maxH;
    w = h * normRatio;
  }
  if (h < MIN_CROP) {
    h = MIN_CROP;
    w = h * normRatio;
  }
  if (w > maxW) {
    w = maxW;
    h = w / normRatio;
  }
  if (w < MIN_CROP) {
    w = MIN_CROP;
    h = w / normRatio;
  }

  // Final safety clamp within bounds
  w = clampVal(w, MIN_CROP, maxW);
  h = clampVal(h, MIN_CROP, maxH);
  return [w, h];
}

export function resizeCropRectFromHandle(
  startRect: CropRect,
  handle: HandleId,
  dx: number,
  dy: number,
  normRatio: number | null
): CropRect {
  const startRight = startRect.cropX + startRect.cropW;
  const startBottom = startRect.cropY + startRect.cropH;

  let cropX = startRect.cropX;
  let cropY = startRect.cropY;
  let cropW = startRect.cropW;
  let cropH = startRect.cropH;

  if (handle === "se") {
    const maxW = 1 - startRect.cropX;
    const maxH = 1 - startRect.cropY;
    const rawW = clampVal(startRect.cropW + dx, MIN_CROP, maxW);
    const rawH = clampVal(startRect.cropH + dy, MIN_CROP, maxH);
    if (normRatio !== null) {
      [cropW, cropH] = fitAspectSize(rawW, rawH, maxW, maxH, normRatio);
    } else {
      cropW = rawW;
      cropH = rawH;
    }
    cropX = startRect.cropX;
    cropY = startRect.cropY;
  } else if (handle === "nw") {
    const maxW = startRight;
    const maxH = startBottom;
    const rawW = clampVal(startRect.cropW - dx, MIN_CROP, maxW);
    const rawH = clampVal(startRect.cropH - dy, MIN_CROP, maxH);
    if (normRatio !== null) {
      [cropW, cropH] = fitAspectSize(rawW, rawH, maxW, maxH, normRatio);
    } else {
      cropW = rawW;
      cropH = rawH;
    }
    cropX = startRight - cropW;
    cropY = startBottom - cropH;
  } else if (handle === "ne") {
    const maxW = 1 - startRect.cropX;
    const maxH = startBottom;
    const rawW = clampVal(startRect.cropW + dx, MIN_CROP, maxW);
    const rawH = clampVal(startRect.cropH - dy, MIN_CROP, maxH);
    if (normRatio !== null) {
      [cropW, cropH] = fitAspectSize(rawW, rawH, maxW, maxH, normRatio);
    } else {
      cropW = rawW;
      cropH = rawH;
    }
    cropX = startRect.cropX;
    cropY = startBottom - cropH;
  } else {
    // sw
    const maxW = startRight;
    const maxH = 1 - startRect.cropY;
    const rawW = clampVal(startRect.cropW - dx, MIN_CROP, maxW);
    const rawH = clampVal(startRect.cropH + dy, MIN_CROP, maxH);
    if (normRatio !== null) {
      [cropW, cropH] = fitAspectSize(rawW, rawH, maxW, maxH, normRatio);
    } else {
      cropW = rawW;
      cropH = rawH;
    }
    cropX = startRight - cropW;
    cropY = startRect.cropY;
  }

  return {
    cropX: Math.max(0, Math.min(1 - cropW, cropX)),
    cropY: Math.max(0, Math.min(1 - cropH, cropY)),
    cropW: clampVal(cropW, MIN_CROP, 1),
    cropH: clampVal(cropH, MIN_CROP, 1),
  };
}

export function attachWindowPointerDrag(
  onMove: (ev: PointerEvent) => void,
  onEnd?: (ev: PointerEvent) => void
): void {
  const onUp = (ev: PointerEvent) => {
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
    window.removeEventListener("pointercancel", onUp);
    onEnd?.(ev);
  };

  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
  window.addEventListener("pointercancel", onUp);
}

export interface CropGuideBoxProps {
  cropX: number;
  cropY: number;
  cropW: number;
  cropH: number;
  horizonToolActive: boolean;
  onStartMove: (e: React.PointerEvent<HTMLDivElement>) => void;
  onStartHandle: (
    handle: HandleId
  ) => (e: React.PointerEvent<HTMLDivElement>) => void;
}

export const CropGuideBox: React.FC<CropGuideBoxProps> = ({
  cropX,
  cropY,
  cropW,
  cropH,
  horizonToolActive,
  onStartMove,
  onStartHandle,
}) => (
  <div
    className="crop-box"
    data-testid="crop-box"
    style={{
      left: `${cropX * 100}%`,
      top: `${cropY * 100}%`,
      width: `${cropW * 100}%`,
      height: `${cropH * 100}%`,
      pointerEvents: horizonToolActive ? "none" : undefined,
    }}
    onPointerDown={onStartMove}
  >
    {/* 3x3 Rule of Thirds Grid */}
    <div className="crop-grid" aria-hidden="true">
      <div className="crop-grid-v crop-grid-v1" />
      <div className="crop-grid-v crop-grid-v2" />
      <div className="crop-grid-h crop-grid-h1" />
      <div className="crop-grid-h crop-grid-h2" />
    </div>

    {/* 4 Draggable Corner Handles */}
    <div
      className="crop-handle crop-handle-nw"
      data-testid="crop-handle-nw"
      onPointerDown={onStartHandle("nw")}
      role="presentation"
    />
    <div
      className="crop-handle crop-handle-ne"
      data-testid="crop-handle-ne"
      onPointerDown={onStartHandle("ne")}
      role="presentation"
    />
    <div
      className="crop-handle crop-handle-sw"
      data-testid="crop-handle-sw"
      onPointerDown={onStartHandle("sw")}
      role="presentation"
    />
    <div
      className="crop-handle crop-handle-se"
      data-testid="crop-handle-se"
      onPointerDown={onStartHandle("se")}
      role="presentation"
    />
  </div>
);

export const HorizonRulerOverlay: React.FC<{ rulerLine: RulerSegment }> = ({
  rulerLine,
}) => (
  <svg
    className="horizon-ruler-svg"
    style={{
      position: "absolute",
      inset: 0,
      width: "100%",
      height: "100%",
      pointerEvents: "none",
      overflow: "visible",
    }}
  >
    <line
      data-testid="horizon-ruler-line"
      x1={rulerLine.x1}
      y1={rulerLine.y1}
      x2={rulerLine.x2}
      y2={rulerLine.y2}
      stroke="#f5a623"
      strokeWidth={2}
      strokeDasharray="6 3"
    />
    <circle
      cx={rulerLine.x1}
      cy={rulerLine.y1}
      r={4}
      fill="#f5a623"
      stroke="#141414"
      strokeWidth={1.5}
    />
    <circle
      cx={rulerLine.x2}
      cy={rulerLine.y2}
      r={4}
      fill="#f5a623"
      stroke="#141414"
      strokeWidth={1.5}
    />
    <text
      x={(rulerLine.x1 + rulerLine.x2) * 0.5}
      y={(rulerLine.y1 + rulerLine.y2) * 0.5 - 10}
      textAnchor="middle"
      fill="#ffffff"
      fontSize={11}
      fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
      style={{ paintOrder: "stroke", stroke: "#141414", strokeWidth: 3 }}
    >
      {formatEditValue("straighten", rulerLine.angleDeg)}
    </text>
  </svg>
);
