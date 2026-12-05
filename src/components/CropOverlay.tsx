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
import {
  CropGuideBox,
  HandleId,
  HorizonRulerOverlay,
  RulerSegment,
  attachWindowPointerDrag,
  clampVal,
  getHorizonToolSnapshot,
  resizeCropRectFromHandle,
  setHorizonToolActive,
  subscribeHorizonTool,
} from "./CropOverlayGuides";

export { resizeCropRectFromHandle } from "./CropOverlayGuides";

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
      try {
        e.currentTarget.setPointerCapture?.(e.pointerId);
      } catch {
        // ignore in jsdom
      }
      const overlay = overlayRef.current;
      if (!overlay) return;
      const bounds = overlay.getBoundingClientRect();
      if (bounds.width <= 0 || bounds.height <= 0) return;

      const x1 = e.clientX - bounds.left;
      const y1 = e.clientY - bounds.top;
      let lastX = x1;
      let lastY = y1;
      setRulerLine({ x1, y1, x2: x1, y2: y1, angleDeg: 0 });

      attachWindowPointerDrag(
        (ev: PointerEvent) => {
          lastX = ev.clientX - bounds.left;
          lastY = ev.clientY - bounds.top;
          const angleDeg = computeHorizonRulerAngle(lastX - x1, lastY - y1);
          setRulerLine({ x1, y1, x2: lastX, y2: lastY, angleDeg });
        },
        (ev: PointerEvent) => {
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
        }
      );
    },
    [horizonToolActive, updateEditPatch]
  );

  const startDragMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (horizonToolActive || e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      try {
        e.currentTarget.setPointerCapture?.(e.pointerId);
      } catch {
        // ignore in jsdom
      }
      const overlay = overlayRef.current;
      if (!overlay) return;

      const bounds = overlay.getBoundingClientRect();
      if (bounds.width <= 0 || bounds.height <= 0) return;

      const startX = e.clientX;
      const startY = e.clientY;
      const startRect = { ...currentRect };

      attachWindowPointerDrag((ev: PointerEvent) => {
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
      });
    },
    [currentRect, horizonToolActive, setCropRect]
  );

  const startDragHandle = useCallback(
    (handle: HandleId) => (e: React.PointerEvent<HTMLDivElement>) => {
      if (horizonToolActive || e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      try {
        e.currentTarget.setPointerCapture?.(e.pointerId);
      } catch {
        // ignore in jsdom
      }
      const overlay = overlayRef.current;
      if (!overlay) return;

      const bounds = overlay.getBoundingClientRect();
      if (bounds.width <= 0 || bounds.height <= 0) return;

      const startX = e.clientX;
      const startY = e.clientY;
      const startRect = { ...currentRect };

      attachWindowPointerDrag((ev: PointerEvent) => {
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
      });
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
      <CropGuideBox
        cropX={edits.cropX}
        cropY={edits.cropY}
        cropW={edits.cropW}
        cropH={edits.cropH}
        horizonToolActive={horizonToolActive}
        onStartMove={startDragMove}
        onStartHandle={startDragHandle}
      />
      {rulerLine && <HorizonRulerOverlay rulerLine={rulerLine} />}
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
