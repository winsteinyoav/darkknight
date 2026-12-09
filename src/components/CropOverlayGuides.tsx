import React from "react";
import { CropAspectPreset, formatEditValue } from "../types/darkknight";
import { CropRect, getAspectPresetRatio } from "../engine/colorPipeline";

export const MIN_CROP = 0.05;

// ============================================================================
// Internal module pub/sub channels shared between CropToolbar, CropOverlay,
// and shortcutActions (zero external store edits required)
// ============================================================================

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

// --- Crop Guide Overlay Cycle (O key) ---
export type CropGuideMode = "thirds" | "phi" | "spiral" | "diagonal" | "off";

export const CROP_GUIDE_ORDER: readonly CropGuideMode[] = [
  "thirds",
  "phi",
  "spiral",
  "diagonal",
  "off",
];

export const CROP_GUIDE_LABELS: Record<CropGuideMode, string> = {
  thirds: "Rule of Thirds",
  phi: "Golden Ratio (Phi)",
  spiral: "Golden Spiral",
  diagonal: "Diagonal",
  off: "Off",
};

export const CROP_GUIDE_SHORT_LABELS: Record<CropGuideMode, string> = {
  thirds: "Thirds",
  phi: "Phi",
  spiral: "Spiral",
  diagonal: "Diagonal",
  off: "Off",
};

let cropGuideModeState: CropGuideMode = "thirds";
const cropGuideListeners = new Set<() => void>();

export function subscribeCropGuideMode(listener: () => void): () => void {
  cropGuideListeners.add(listener);
  return () => {
    cropGuideListeners.delete(listener);
  };
}

export function getCropGuideModeSnapshot(): CropGuideMode {
  return cropGuideModeState;
}

export function setCropGuideMode(mode: CropGuideMode): void {
  if (cropGuideModeState === mode) return;
  cropGuideModeState = mode;
  for (const listener of cropGuideListeners) listener();
}

export function cycleCropGuideMode(): CropGuideMode {
  const idx = CROP_GUIDE_ORDER.indexOf(cropGuideModeState);
  const next = CROP_GUIDE_ORDER[(idx + 1) % CROP_GUIDE_ORDER.length];
  setCropGuideMode(next);
  return next;
}

// --- Crop Aspect Flip (X key / Flip Aspect button) ---
let cropAspectFlippedState = false;
const cropAspectFlippedListeners = new Set<() => void>();
const cropAspectFlipRequestListeners = new Set<() => void>();

export function subscribeCropAspectFlipped(listener: () => void): () => void {
  cropAspectFlippedListeners.add(listener);
  return () => {
    cropAspectFlippedListeners.delete(listener);
  };
}

export function getCropAspectFlippedSnapshot(): boolean {
  return cropAspectFlippedState;
}

export function setCropAspectFlipped(flipped: boolean): void {
  if (cropAspectFlippedState === flipped) return;
  cropAspectFlippedState = flipped;
  for (const listener of cropAspectFlippedListeners) listener();
}

export function subscribeCropAspectFlipRequest(listener: () => void): () => void {
  cropAspectFlipRequestListeners.add(listener);
  return () => {
    cropAspectFlipRequestListeners.delete(listener);
  };
}

/** Triggers an aspect-orientation flip (`3:2 ↔ 2:3`, `4:3 ↔ 3:4`, `16:9 ↔ 9:16`, `4:5 ↔ 5:4`). */
export function triggerCropAspectFlip(): void {
  if (cropAspectFlipRequestListeners.size > 0) {
    for (const listener of cropAspectFlipRequestListeners) listener();
  } else {
    setCropAspectFlipped(!cropAspectFlippedState);
  }
}

export function getEffectiveAspectLabel(
  preset: CropAspectPreset,
  flipped: boolean
): string {
  if (!flipped) {
    switch (preset) {
      case "original":
        return "Original";
      case "free":
        return "Free";
      default:
        return preset;
    }
  }
  switch (preset) {
    case "3:2":
      return "2:3";
    case "4:3":
      return "3:4";
    case "16:9":
      return "9:16";
    case "4:5":
      return "5:4";
    case "original":
      return "Original (Flipped)";
    case "1:1":
      return "1:1";
    case "free":
      return "Free";
  }
}

export function getEffectiveAspectRatio(
  preset: CropAspectPreset,
  flipped: boolean,
  frameW: number,
  frameH: number
): number | null {
  const base = getAspectPresetRatio(preset, frameW, frameH);
  if (base === null || base <= 0) return null;
  return flipped ? 1 / base : base;
}

export function computeEffectiveAspectCropRect(
  preset: CropAspectPreset,
  flipped: boolean,
  frameW: number,
  frameH: number,
  currentRect?: CropRect
): CropRect {
  if (frameW <= 0 || frameH <= 0) {
    return { cropX: 0, cropY: 0, cropW: 1, cropH: 1 };
  }
  const frameAspect = frameW / frameH;
  const targetRatio = getEffectiveAspectRatio(preset, flipped, frameW, frameH);

  if (targetRatio === null) {
    // Free aspect flip: swap pixel dimensions of current crop box around center
    if (!currentRect) return { cropX: 0, cropY: 0, cropW: 1, cropH: 1 };
    const curPixW = currentRect.cropW * frameW;
    const curPixH = currentRect.cropH * frameH;
    let nextW = clampVal(curPixH / frameW, MIN_CROP, 1);
    let nextH = clampVal(curPixW / frameH, MIN_CROP, 1);
    const scale = Math.min(1, 1 / Math.max(nextW, nextH));
    nextW = clampVal(nextW * scale, MIN_CROP, 1);
    nextH = clampVal(nextH * scale, MIN_CROP, 1);
    const cx = currentRect.cropX + currentRect.cropW * 0.5;
    const cy = currentRect.cropY + currentRect.cropH * 0.5;
    const cropX = clampVal(cx - nextW * 0.5, 0, 1 - nextW);
    const cropY = clampVal(cy - nextH * 0.5, 0, 1 - nextH);
    return {
      cropX: Math.round(cropX * 1_000_000) / 1_000_000,
      cropY: Math.round(cropY * 1_000_000) / 1_000_000,
      cropW: Math.round(nextW * 1_000_000) / 1_000_000,
      cropH: Math.round(nextH * 1_000_000) / 1_000_000,
    };
  }

  const normRatio = targetRatio / frameAspect;
  let cropW: number;
  let cropH: number;
  if (normRatio >= 1.0) {
    cropW = 1.0;
    cropH = clampVal(1.0 / normRatio, MIN_CROP, 1.0);
  } else {
    cropH = 1.0;
    cropW = clampVal(normRatio, MIN_CROP, 1.0);
  }
  const cropX = Math.max(0, (1.0 - cropW) / 2.0);
  const cropY = Math.max(0, (1.0 - cropH) / 2.0);
  return {
    cropX: Math.round(cropX * 1_000_000) / 1_000_000,
    cropY: Math.round(cropY * 1_000_000) / 1_000_000,
    cropW: Math.round(cropW * 1_000_000) / 1_000_000,
    cropH: Math.round(cropH * 1_000_000) / 1_000_000,
  };
}

export interface RulerSegment {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  angleDeg: number;
}

export type HandleId = "nw" | "ne" | "sw" | "se" | "n" | "s" | "e" | "w";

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
  const startCenterX = startRect.cropX + startRect.cropW * 0.5;
  const startCenterY = startRect.cropY + startRect.cropH * 0.5;

  let cropX = startRect.cropX;
  let cropY = startRect.cropY;
  let cropW = startRect.cropW;
  let cropH = startRect.cropH;

  if (handle === "n") {
    const maxH = startBottom;
    const rawH = clampVal(startRect.cropH - dy, MIN_CROP, maxH);
    if (normRatio !== null) {
      const maxW = 1;
      let h = rawH;
      let w = h * normRatio;
      if (w > maxW) {
        w = maxW;
        h = w / normRatio;
      }
      cropW = clampVal(w, MIN_CROP, maxW);
      cropH = clampVal(h, MIN_CROP, maxH);
      cropX = clampVal(startCenterX - cropW * 0.5, 0, 1 - cropW);
      cropY = startBottom - cropH;
    } else {
      cropH = rawH;
      cropY = startBottom - cropH;
    }
  } else if (handle === "s") {
    const maxH = 1 - startRect.cropY;
    const rawH = clampVal(startRect.cropH + dy, MIN_CROP, maxH);
    if (normRatio !== null) {
      const maxW = 1;
      let h = rawH;
      let w = h * normRatio;
      if (w > maxW) {
        w = maxW;
        h = w / normRatio;
      }
      cropW = clampVal(w, MIN_CROP, maxW);
      cropH = clampVal(h, MIN_CROP, maxH);
      cropX = clampVal(startCenterX - cropW * 0.5, 0, 1 - cropW);
      cropY = startRect.cropY;
    } else {
      cropH = rawH;
      cropY = startRect.cropY;
    }
  } else if (handle === "e") {
    const maxW = 1 - startRect.cropX;
    const rawW = clampVal(startRect.cropW + dx, MIN_CROP, maxW);
    if (normRatio !== null) {
      const maxH = 1;
      let w = rawW;
      let h = w / normRatio;
      if (h > maxH) {
        h = maxH;
        w = h * normRatio;
      }
      cropW = clampVal(w, MIN_CROP, maxW);
      cropH = clampVal(h, MIN_CROP, maxH);
      cropX = startRect.cropX;
      cropY = clampVal(startCenterY - cropH * 0.5, 0, 1 - cropH);
    } else {
      cropW = rawW;
      cropX = startRect.cropX;
    }
  } else if (handle === "w") {
    const maxW = startRight;
    const rawW = clampVal(startRect.cropW - dx, MIN_CROP, maxW);
    if (normRatio !== null) {
      const maxH = 1;
      let w = rawW;
      let h = w / normRatio;
      if (h > maxH) {
        h = maxH;
        w = h * normRatio;
      }
      cropW = clampVal(w, MIN_CROP, maxW);
      cropH = clampVal(h, MIN_CROP, maxH);
      cropX = startRight - cropW;
      cropY = clampVal(startCenterY - cropH * 0.5, 0, 1 - cropH);
    } else {
      cropW = rawW;
      cropX = startRight - cropW;
    }
  } else if (handle === "se") {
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

// Inline SVG rotate cursor for outside-corner rotation zones
const ROTATE_CURSOR =
  `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='22' height='22' viewBox='0 0 24 24' fill='none' stroke='white' stroke-width='2.2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M21 12a9 9 0 1 1-2.64-6.36'/%3E%3Cpolyline points='21 3 21 9 15 9'/%3E%3C/svg%3E") 11 11, grab`;

const EDGE_HANDLE_BASE_STYLE: React.CSSProperties = {
  position: "absolute",
  zIndex: 12,
  touchAction: "none",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
};

const EDGE_BAR_STYLE_H: React.CSSProperties = {
  width: "26px",
  height: "3px",
  borderRadius: "2px",
  background: "rgba(255, 255, 255, 0.92)",
  boxShadow: "0 1px 2px rgba(0, 0, 0, 0.85)",
  pointerEvents: "none",
};

const EDGE_BAR_STYLE_V: React.CSSProperties = {
  width: "3px",
  height: "26px",
  borderRadius: "2px",
  background: "rgba(255, 255, 255, 0.92)",
  boxShadow: "0 1px 2px rgba(0, 0, 0, 0.85)",
  pointerEvents: "none",
};

const ROTATE_ZONE_BASE: React.CSSProperties = {
  position: "absolute",
  width: "24px",
  height: "24px",
  zIndex: 11,
  cursor: ROTATE_CURSOR,
  touchAction: "none",
};

export interface CropGuideBoxProps {
  cropX: number;
  cropY: number;
  cropW: number;
  cropH: number;
  horizonToolActive: boolean;
  guideMode?: CropGuideMode;
  onStartMove: (e: React.PointerEvent<HTMLDivElement>) => void;
  onStartHandle: (
    handle: HandleId
  ) => (e: React.PointerEvent<HTMLDivElement>) => void;
  onStartRotate?: (e: React.PointerEvent<HTMLDivElement>) => void;
}

const GUIDE_SVG_STYLE: React.CSSProperties = {
  position: "absolute",
  inset: 0,
  width: "100%",
  height: "100%",
  pointerEvents: "none",
};

const CropGuideLines: React.FC<{ guideMode: CropGuideMode }> = ({ guideMode }) => {
  if (guideMode === "off") return null;

  if (guideMode === "thirds") {
    return (
      <div className="crop-grid" data-testid="crop-guide-overlay" data-guide-mode="thirds" aria-hidden="true">
        <div className="crop-grid-v crop-grid-v1" />
        <div className="crop-grid-v crop-grid-v2" />
        <div className="crop-grid-h crop-grid-h1" />
        <div className="crop-grid-h crop-grid-h2" />
      </div>
    );
  }

  return (
    <svg
      className="crop-grid crop-guide-svg"
      data-testid="crop-guide-overlay"
      data-guide-mode={guideMode}
      viewBox="0 0 100 100"
      preserveAspectRatio="none"
      style={GUIDE_SVG_STYLE}
      aria-hidden="true"
    >
      {guideMode === "phi" && (
        <g stroke="rgba(255, 255, 255, 0.45)" strokeWidth="0.45" vectorEffect="non-scaling-stroke">
          <line x1="38.1966" y1="0" x2="38.1966" y2="100" />
          <line x1="61.8034" y1="0" x2="61.8034" y2="100" />
          <line x1="0" y1="38.1966" x2="100" y2="38.1966" />
          <line x1="0" y1="61.8034" x2="100" y2="61.8034" />
        </g>
      )}
      {guideMode === "spiral" && (
        <g fill="none" stroke="rgba(255, 255, 255, 0.55)" strokeWidth="0.65" vectorEffect="non-scaling-stroke">
          {/* Golden rectangle subdivisions */}
          <line x1="61.8" y1="0" x2="61.8" y2="100" strokeOpacity="0.35" />
          <line x1="61.8" y1="61.8" x2="100" y2="61.8" strokeOpacity="0.35" />
          <line x1="76.4" y1="61.8" x2="76.4" y2="100" strokeOpacity="0.35" />
          <line x1="61.8" y1="76.4" x2="76.4" y2="76.4" strokeOpacity="0.35" />
          {/* Logarithmic Golden Spiral approximation */}
          <path d="M 0 100 A 61.8 100 0 0 1 61.8 0 A 38.2 61.8 0 0 1 100 61.8 A 23.6 38.2 0 0 1 76.4 100 A 14.6 23.6 0 0 1 61.8 76.4 A 9.0 14.6 0 0 1 70.8 61.8 A 5.6 9.0 0 0 1 76.4 70.8" />
        </g>
      )}
      {guideMode === "diagonal" && (
        <g stroke="rgba(255, 255, 255, 0.48)" strokeWidth="0.5" vectorEffect="non-scaling-stroke">
          <line x1="0" y1="0" x2="100" y2="100" />
          <line x1="100" y1="0" x2="0" y2="100" />
          <line x1="0" y1="100" x2="61.8" y2="0" strokeOpacity="0.32" />
          <line x1="100" y1="0" x2="38.2" y2="100" strokeOpacity="0.32" />
        </g>
      )}
    </svg>
  );
};

export const CropGuideBox: React.FC<CropGuideBoxProps> = ({
  cropX,
  cropY,
  cropW,
  cropH,
  horizonToolActive,
  guideMode = "thirds",
  onStartMove,
  onStartHandle,
  onStartRotate,
}) => (
  <>
    {/* Inner clipped matte keeps darkened outer area inside photo bounds while letting outside-corner rotate zones remain unclipped */}
    <div className="crop-matte-clip" aria-hidden="true">
      <div
        className="crop-matte-cutout"
        style={{
          left: `${cropX * 100}%`,
          top: `${cropY * 100}%`,
          width: `${cropW * 100}%`,
          height: `${cropH * 100}%`,
        }}
      />
    </div>
    <div
      className="crop-box"
      data-testid="crop-box"
      data-crop-guide={guideMode}
      style={{
        left: `${cropX * 100}%`,
        top: `${cropY * 100}%`,
        width: `${cropW * 100}%`,
        height: `${cropH * 100}%`,
        pointerEvents: horizonToolActive ? "none" : undefined,
      }}
      onPointerDown={onStartMove}
    >
    {/* Cycleable Composition Guide Overlay (O) */}
    <CropGuideLines guideMode={guideMode} />

    {/* 4 Outside-Corner Drag-to-Rotate Zones */}
    {onStartRotate && (
      <>
        <div
          className="crop-rotate-zone crop-rotate-nw"
          data-testid="crop-rotate-nw"
          data-crop-rotate="true"
          style={{ ...ROTATE_ZONE_BASE, top: "-22px", left: "-22px" }}
          onPointerDown={onStartRotate}
          title="Drag outside corner to rotate / straighten"
          role="presentation"
        />
        <div
          className="crop-rotate-zone crop-rotate-ne"
          data-testid="crop-rotate-ne"
          data-crop-rotate="true"
          style={{ ...ROTATE_ZONE_BASE, top: "-22px", right: "-22px" }}
          onPointerDown={onStartRotate}
          title="Drag outside corner to rotate / straighten"
          role="presentation"
        />
        <div
          className="crop-rotate-zone crop-rotate-sw"
          data-testid="crop-rotate-sw"
          data-crop-rotate="true"
          style={{ ...ROTATE_ZONE_BASE, bottom: "-22px", left: "-22px" }}
          onPointerDown={onStartRotate}
          title="Drag outside corner to rotate / straighten"
          role="presentation"
        />
        <div
          className="crop-rotate-zone crop-rotate-se"
          data-testid="crop-rotate-se"
          data-crop-rotate="true"
          style={{ ...ROTATE_ZONE_BASE, bottom: "-22px", right: "-22px" }}
          onPointerDown={onStartRotate}
          title="Drag outside corner to rotate / straighten"
          role="presentation"
        />
      </>
    )}

    {/* 4 Draggable Midpoint Edge Handles (N / S / E / W) */}
    <div
      className="crop-edge-handle crop-handle-n"
      data-testid="crop-handle-n"
      data-crop-handle="n"
      style={{
        ...EDGE_HANDLE_BASE_STYLE,
        top: "-9px",
        left: "50%",
        transform: "translateX(-50%)",
        width: "40px",
        height: "18px",
        cursor: "ns-resize",
      }}
      onPointerDown={onStartHandle("n")}
      role="presentation"
    >
      <span style={EDGE_BAR_STYLE_H} />
    </div>
    <div
      className="crop-edge-handle crop-handle-s"
      data-testid="crop-handle-s"
      data-crop-handle="s"
      style={{
        ...EDGE_HANDLE_BASE_STYLE,
        bottom: "-9px",
        left: "50%",
        transform: "translateX(-50%)",
        width: "40px",
        height: "18px",
        cursor: "ns-resize",
      }}
      onPointerDown={onStartHandle("s")}
      role="presentation"
    >
      <span style={EDGE_BAR_STYLE_H} />
    </div>
    <div
      className="crop-edge-handle crop-handle-e"
      data-testid="crop-handle-e"
      data-crop-handle="e"
      style={{
        ...EDGE_HANDLE_BASE_STYLE,
        right: "-9px",
        top: "50%",
        transform: "translateY(-50%)",
        width: "18px",
        height: "40px",
        cursor: "ew-resize",
      }}
      onPointerDown={onStartHandle("e")}
      role="presentation"
    >
      <span style={EDGE_BAR_STYLE_V} />
    </div>
    <div
      className="crop-edge-handle crop-handle-w"
      data-testid="crop-handle-w"
      data-crop-handle="w"
      style={{
        ...EDGE_HANDLE_BASE_STYLE,
        left: "-9px",
        top: "50%",
        transform: "translateY(-50%)",
        width: "18px",
        height: "40px",
        cursor: "ew-resize",
      }}
      onPointerDown={onStartHandle("w")}
      role="presentation"
    >
      <span style={EDGE_BAR_STYLE_V} />
    </div>

    {/* 4 Draggable Corner Handles */}
    <div
      className="crop-handle crop-handle-nw"
      data-testid="crop-handle-nw"
      data-crop-handle="nw"
      onPointerDown={onStartHandle("nw")}
      role="presentation"
    />
    <div
      className="crop-handle crop-handle-ne"
      data-testid="crop-handle-ne"
      data-crop-handle="ne"
      onPointerDown={onStartHandle("ne")}
      role="presentation"
    />
    <div
      className="crop-handle crop-handle-sw"
      data-testid="crop-handle-sw"
      data-crop-handle="sw"
      onPointerDown={onStartHandle("sw")}
      role="presentation"
    />
    <div
      className="crop-handle crop-handle-se"
      data-testid="crop-handle-se"
      data-crop-handle="se"
      onPointerDown={onStartHandle("se")}
      role="presentation"
    />
    </div>
  </>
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
