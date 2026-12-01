import React, {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  Check,
  FlipHorizontal2,
  FlipVertical2,
  RotateCcw,
  RotateCw,
  Ruler,
  Undo2,
  Wand2,
} from "lucide-react";
import {
  CropAspectPreset,
  DEFAULT_EDIT_SETTINGS,
  formatEditValue,
  hasCropEdits,
} from "../types/darkknight";
import {
  CropRect,
  computeAspectCropRect,
  getAspectPresetRatio,
} from "../engine/colorPipeline";
import {
  computeHorizonRulerAngle,
  detectHorizonAngle,
} from "../engine/autoStraighten";
import { getSourceAnalysisBuffer } from "../services/sourceAnalysisChannel";
import { useDevelop, useUi, useViewport } from "../store/useDarkKnightStore";

const MIN_CROP = 0.05;

// Internal module pub/sub shared between CropToolbar and CropOverlay (zero DevelopView edits)
let horizonToolActiveState = false;
const horizonToolListeners = new Set<() => void>();

function subscribeHorizonTool(listener: () => void): () => void {
  horizonToolListeners.add(listener);
  return () => {
    horizonToolListeners.delete(listener);
  };
}

function getHorizonToolSnapshot(): boolean {
  return horizonToolActiveState;
}

function setHorizonToolActive(active: boolean): void {
  if (horizonToolActiveState === active) return;
  horizonToolActiveState = active;
  for (const listener of horizonToolListeners) listener();
}

interface RulerSegment {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  angleDeg: number;
}

type HandleId = "nw" | "ne" | "sw" | "se";

function clampVal(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

function fitAspectSize(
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

interface CropOverlayProps {
  frameWidth: number;
  frameHeight: number;
  aspectPreset: CropAspectPreset;
}

export const CropOverlay: React.FC<CropOverlayProps> = ({
  frameWidth,
  frameHeight,
  aspectPreset,
}) => {
  const { selectedPhoto, setCropRect, updateEditPatch } = useDevelop();
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const horizonToolActive = useSyncExternalStore(
    subscribeHorizonTool,
    getHorizonToolSnapshot,
    getHorizonToolSnapshot
  );
  const [rulerLine, setRulerLine] = useState<RulerSegment | null>(null);

  useEffect(() => {
    return () => setHorizonToolActive(false);
  }, []);

  const edits = selectedPhoto?.edits ?? DEFAULT_EDIT_SETTINGS;
  const currentRect: CropRect = {
    cropX: edits.cropX,
    cropY: edits.cropY,
    cropW: edits.cropW,
    cropH: edits.cropH,
  };

  const targetRatio = getAspectPresetRatio(
    aspectPreset,
    frameWidth,
    frameHeight
  );
  const frameAspect = frameHeight > 0 ? frameWidth / frameHeight : 1;
  const normRatio = targetRatio !== null ? targetRatio / frameAspect : null;

  const startHorizonRulerDrag = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!horizonToolActive || e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      const overlay = overlayRef.current;
      if (!overlay) return;
      const bounds = overlay.getBoundingClientRect();
      if (bounds.width <= 0 || bounds.height <= 0) return;

      const x1 = e.clientX - bounds.left;
      const y1 = e.clientY - bounds.top;
      let lastX = x1;
      let lastY = y1;
      setRulerLine({ x1, y1, x2: x1, y2: y1, angleDeg: 0 });

      const onMove = (ev: PointerEvent) => {
        lastX = ev.clientX - bounds.left;
        lastY = ev.clientY - bounds.top;
        const angleDeg = computeHorizonRulerAngle(lastX - x1, lastY - y1);
        setRulerLine({ x1, y1, x2: lastX, y2: lastY, angleDeg });
      };

      const onUp = (ev: PointerEvent) => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
        const endX = ev.clientX - bounds.left;
        const endY = ev.clientY - bounds.top;
        const dx = endX - x1;
        const dy = endY - y1;
        setRulerLine(null);
        setHorizonToolActive(false);
        if (Math.hypot(dx, dy) >= 4) {
          const nextAngle = computeHorizonRulerAngle(dx, dy);
          updateEditPatch({ straighten: nextAngle }, "Horizon Level", true);
        }
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    },
    [horizonToolActive, updateEditPatch]
  );

  const startDragMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (horizonToolActive || e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      const overlay = overlayRef.current;
      if (!overlay) return;

      const bounds = overlay.getBoundingClientRect();
      if (bounds.width <= 0 || bounds.height <= 0) return;

      const startX = e.clientX;
      const startY = e.clientY;
      const startRect = { ...currentRect };

      const onMove = (ev: PointerEvent) => {
        const dx = (ev.clientX - startX) / bounds.width;
        const dy = (ev.clientY - startY) / bounds.height;
        const nextX = clampVal(startRect.cropX + dx, 0, 1 - startRect.cropW);
        const nextY = clampVal(startRect.cropY + dy, 0, 1 - startRect.cropH);
        setCropRect({
          cropX: nextX,
          cropY: nextY,
          cropW: startRect.cropW,
          cropH: startRect.cropH,
        });
      };

      const onUp = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    },
    [currentRect, horizonToolActive, setCropRect]
  );

  const startDragHandle = useCallback(
    (handle: HandleId) => (e: React.PointerEvent<HTMLDivElement>) => {
      if (horizonToolActive || e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      const overlay = overlayRef.current;
      if (!overlay) return;

      const bounds = overlay.getBoundingClientRect();
      if (bounds.width <= 0 || bounds.height <= 0) return;

      const startX = e.clientX;
      const startY = e.clientY;
      const startRect = { ...currentRect };

      const onMove = (ev: PointerEvent) => {
        const dx = (ev.clientX - startX) / bounds.width;
        const dy = (ev.clientY - startY) / bounds.height;
        const next = resizeCropRectFromHandle(
          startRect,
          handle,
          dx,
          dy,
          normRatio
        );
        setCropRect(next);
      };

      const onUp = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    },
    [currentRect, horizonToolActive, normRatio, setCropRect]
  );

  return (
    <div
      ref={overlayRef}
      className={`crop-overlay ${horizonToolActive ? "is-horizon-mode" : ""}`.trim()}
      data-testid="crop-overlay"
      data-horizon-mode={horizonToolActive ? "true" : "false"}
      style={horizonToolActive ? { cursor: "crosshair" } : undefined}
      onPointerDown={startHorizonRulerDrag}
      onClick={(e) => e.stopPropagation()}
    >
      <div
        className="crop-box"
        data-testid="crop-box"
        style={{
          left: `${edits.cropX * 100}%`,
          top: `${edits.cropY * 100}%`,
          width: `${edits.cropW * 100}%`,
          height: `${edits.cropH * 100}%`,
          pointerEvents: horizonToolActive ? "none" : undefined,
        }}
        onPointerDown={startDragMove}
      >
        {/* 3x3 Rule of Thirds Grid */}
        <div className="crop-grid" aria-hidden="true">
          <div className="crop-grid-v crop-grid-v1" />
          <div className="crop-grid-v crop-grid-v2" />
          <div className="crop-grid-h crop-grid-h1" />
          <div className="crop-grid-h crop-grid-h2" />
        </div>

        {/* 4 Draggable Corner Handles */}
        <div className="crop-handle crop-handle-nw" data-testid="crop-handle-nw" onPointerDown={startDragHandle("nw")} role="presentation" />
        <div className="crop-handle crop-handle-ne" data-testid="crop-handle-ne" onPointerDown={startDragHandle("ne")} role="presentation" />
        <div className="crop-handle crop-handle-sw" data-testid="crop-handle-sw" onPointerDown={startDragHandle("sw")} role="presentation" />
        <div className="crop-handle crop-handle-se" data-testid="crop-handle-se" onPointerDown={startDragHandle("se")} role="presentation" />
      </div>

      {rulerLine && (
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
          <circle cx={rulerLine.x1} cy={rulerLine.y1} r={4} fill="#f5a623" stroke="#141414" strokeWidth={1.5} />
          <circle cx={rulerLine.x2} cy={rulerLine.y2} r={4} fill="#f5a623" stroke="#141414" strokeWidth={1.5} />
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
      )}
    </div>
  );
};

interface CropToolbarProps {
  frameWidth: number;
  frameHeight: number;
  aspectPreset: CropAspectPreset;
  onAspectPresetChange: (preset: CropAspectPreset) => void;
}

const ARROW_KEYS = new Set([
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "ArrowDown",
]);

export const CropToolbar: React.FC<CropToolbarProps> = ({
  frameWidth,
  frameHeight,
  aspectPreset,
  onAspectPresetChange,
}) => {
  const {
    selectedPhoto,
    setCropRect,
    setEditValue,
    updateEditPatch,
    commitSliderEdit,
    resetSingleEdit,
    rotate90CCW,
    rotate90CW,
    toggleFlipH,
    toggleFlipV,
    resetCrop,
  } = useDevelop();
  const { exitCropMode } = useViewport();
  const { showToast } = useUi();

  const horizonToolActive = useSyncExternalStore(
    subscribeHorizonTool,
    getHorizonToolSnapshot,
    getHorizonToolSnapshot
  );

  const edits = selectedPhoto?.edits ?? DEFAULT_EDIT_SETTINGS;
  const cropDirty = selectedPhoto ? hasCropEdits(selectedPhoto.edits) : false;

  const handleAspectChange = (e: React.ChangeEvent<HTMLSelectElement>) => {
    const nextPreset = e.target.value as CropAspectPreset;
    onAspectPresetChange(nextPreset);
    if (nextPreset !== "free") {
      const nextRect = computeAspectCropRect(nextPreset, frameWidth, frameHeight);
      setCropRect(nextRect, false);
    }
  };

  const handleAutoStraighten = () => {
    setHorizonToolActive(false);
    const buf = getSourceAnalysisBuffer(selectedPhoto?.id);
    if (!buf) {
      showToast("Auto Straighten", "Source analysis buffer unavailable", "info");
      return;
    }
    const { angleDeg } = detectHorizonAngle(buf.data, buf.width, buf.height);
    const label = `Auto Straighten ${formatEditValue("straighten", angleDeg)}`;
    updateEditPatch({ straighten: angleDeg }, label, true);
  };

  const handleResetCrop = () => {
    setHorizonToolActive(false);
    onAspectPresetChange("free");
    resetCrop();
  };

  return (
    <div className="crop-toolbar" data-testid="crop-toolbar">
      <div className="crop-toolbar-group">
        <label htmlFor="dk-crop-aspect" className="crop-toolbar-label">
          Aspect
        </label>
        <select
          id="dk-crop-aspect"
          data-testid="crop-aspect-select"
          className="dk-select crop-aspect-select"
          value={aspectPreset}
          onChange={handleAspectChange}
          aria-label="Crop aspect ratio"
        >
          <option value="original">Original</option>
          <option value="free">Free</option>
          <option value="1:1">1:1</option>
          <option value="4:3">4:3</option>
          <option value="3:2">3:2</option>
          <option value="16:9">16:9</option>
          <option value="4:5">4:5</option>
        </select>
      </div>

      <div className="toolbar-divider" />

      <div className="crop-toolbar-group crop-straighten-group">
        <label
          htmlFor="dk-slider-straighten"
          data-testid="slider-label-straighten"
          className="crop-toolbar-label crop-straighten-label"
          onDoubleClick={() => resetSingleEdit("straighten")}
          title="Double-click to reset Straighten to 0.0°"
        >
          Angle
        </label>
        <input
          id="dk-slider-straighten"
          type="range"
          data-testid="slider-straighten"
          className="dk-range crop-straighten-range"
          min={-45}
          max={45}
          step={0.5}
          value={edits.straighten}
          onChange={(e) => setEditValue("straighten", Number(e.target.value))}
          onPointerUp={commitSliderEdit}
          onMouseUp={commitSliderEdit}
          onBlur={commitSliderEdit}
          onKeyUp={(e) => {
            if (ARROW_KEYS.has(e.key)) commitSliderEdit();
          }}
          onDoubleClick={() => resetSingleEdit("straighten")}
        />
        <span
          data-testid="slider-value-straighten"
          className="crop-straighten-value tabular-nums"
          onDoubleClick={() => resetSingleEdit("straighten")}
          title="Double-click to reset Straighten"
        >
          {formatEditValue("straighten", edits.straighten)}
        </span>
        <button
          type="button"
          data-testid="btn-auto-straighten"
          className="dk-btn dk-btn-sm dk-btn-subtle crop-auto-straighten-btn"
          onClick={handleAutoStraighten}
          title="Automatically detect and level horizon tilt"
        >
          <Wand2 size={12} />
          <span>Auto</span>
        </button>
        <button
          type="button"
          data-testid="btn-horizon-tool"
          className={`dk-btn dk-btn-sm dk-btn-subtle crop-horizon-btn ${horizonToolActive ? "is-active" : ""}`.trim()}
          aria-pressed={horizonToolActive}
          onClick={() => setHorizonToolActive(!horizonToolActive)}
          title="Drag a line along any horizon or vertical edge to level"
        >
          <Ruler size={12} />
          <span>Level</span>
        </button>
      </div>

      <div className="toolbar-divider" />

      <div className="crop-toolbar-group">
        <button type="button" data-testid="btn-rotate-ccw" className="dk-btn dk-btn-subtle crop-icon-btn" onClick={rotate90CCW} title="Rotate 90° Counter-Clockwise ([)" aria-label="Rotate 90 degrees counter-clockwise">
          <RotateCcw size={13} />
        </button>
        <button type="button" data-testid="btn-rotate-cw" className="dk-btn dk-btn-subtle crop-icon-btn" onClick={rotate90CW} title="Rotate 90° Clockwise (])" aria-label="Rotate 90 degrees clockwise">
          <RotateCw size={13} />
        </button>
        <button type="button" data-testid="btn-flip-h" className={`dk-btn dk-btn-subtle crop-icon-btn ${edits.flipH ? "is-active" : ""}`} onClick={toggleFlipH} aria-pressed={edits.flipH} title="Flip Horizontal" aria-label="Flip horizontal">
          <FlipHorizontal2 size={13} />
        </button>
        <button type="button" data-testid="btn-flip-v" className={`dk-btn dk-btn-subtle crop-icon-btn ${edits.flipV ? "is-active" : ""}`} onClick={toggleFlipV} aria-pressed={edits.flipV} title="Flip Vertical" aria-label="Flip vertical">
          <FlipVertical2 size={13} />
        </button>
      </div>

      <div className="toolbar-spacer" />

      <div className="crop-toolbar-group">
        <button type="button" data-testid="btn-reset-crop" className="dk-btn dk-btn-sm dk-btn-ghost" disabled={!cropDirty} onClick={handleResetCrop} title="Reset crop, straighten, rotation, and flip">
          <Undo2 size={12} />
          <span>Reset Crop</span>
        </button>
        <button type="button" data-testid="btn-crop-done" className="dk-btn dk-btn-sm dk-btn-primary" onClick={exitCropMode} title="Apply crop and exit Crop Mode (Enter / R)">
          <Check size={13} />
          <span>Done</span>
        </button>
      </div>
    </div>
  );
};
