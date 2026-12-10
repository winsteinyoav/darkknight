import React, {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  ArrowLeftRight,
  Check,
  FlipHorizontal2,
  FlipVertical2,
  Grid3X3,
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
import { CropRect } from "../engine/colorPipeline";
import {
  computeHorizonRulerAngle,
  detectHorizonAngle,
} from "../engine/autoStraighten";
import { getSourceAnalysisBuffer } from "../services/sourceAnalysisChannel";
import { useDevelop, useUi, useViewport } from "../store/useDarkKnightStore";
import {
  CROP_GUIDE_LABELS,
  CROP_GUIDE_SHORT_LABELS,
  CropGuideBox,
  HandleId,
  HorizonRulerOverlay,
  RulerSegment,
  attachWindowPointerDrag,
  clampVal,
  computeEffectiveAspectCropRect,
  cycleCropGuideMode,
  getCropAspectFlippedSnapshot,
  getCropGuideModeSnapshot,
  getEffectiveAspectLabel,
  getEffectiveAspectRatio,
  getHorizonToolSnapshot,
  resizeCropRectFromHandle,
  setCropAspectFlipped,
  setHorizonToolActive,
  subscribeCropAspectFlipRequest,
  subscribeCropAspectFlipped,
  subscribeCropGuideMode,
  subscribeHorizonTool,
  triggerCropAspectFlip,
} from "./CropOverlayGuides";

export {
  cycleCropGuideMode,
  getCropAspectFlippedSnapshot,
  getCropGuideModeSnapshot,
  resizeCropRectFromHandle,
  setCropAspectFlipped,
  setCropGuideMode,
  triggerCropAspectFlip,
} from "./CropOverlayGuides";

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return (
    tag === "INPUT" ||
    tag === "TEXTAREA" ||
    tag === "SELECT" ||
    target.isContentEditable
  );
}

interface CropOverlayProps {
  frameWidth: number;
  frameHeight: number;
  aspectPreset: CropAspectPreset;
}

const ROTATE_HUD_STYLE: React.CSSProperties = {
  position: "absolute",
  top: "12px",
  left: "50%",
  transform: "translateX(-50%)",
  zIndex: 24,
  padding: "4px 10px",
  borderRadius: "999px",
  background: "rgba(18, 18, 22, 0.88)",
  border: "1px solid rgba(255, 255, 255, 0.14)",
  color: "#f5f5f7",
  fontSize: "12px",
  fontWeight: 600,
  pointerEvents: "none",
  boxShadow: "0 6px 20px rgba(0, 0, 0, 0.45)",
};

export const CropOverlay: React.FC<CropOverlayProps> = ({
  frameWidth,
  frameHeight,
  aspectPreset,
}) => {
  const { selectedPhoto, setCropRect, setEditValue, updateEditPatch } =
    useDevelop();
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const horizonToolActive = useSyncExternalStore(
    subscribeHorizonTool,
    getHorizonToolSnapshot,
    getHorizonToolSnapshot
  );
  const guideMode = useSyncExternalStore(
    subscribeCropGuideMode,
    getCropGuideModeSnapshot,
    getCropGuideModeSnapshot
  );
  const aspectFlipped = useSyncExternalStore(
    subscribeCropAspectFlipped,
    getCropAspectFlippedSnapshot,
    getCropAspectFlippedSnapshot
  );
  const [rulerLine, setRulerLine] = useState<RulerSegment | null>(null);
  const [rotateHudAngle, setRotateHudAngle] = useState<number | null>(null);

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

  const flipAspectNow = useCallback(() => {
    const nextFlipped = !getCropAspectFlippedSnapshot();
    setCropAspectFlipped(nextFlipped);
    const nextRect = computeEffectiveAspectCropRect(
      aspectPreset,
      nextFlipped,
      frameWidth,
      frameHeight,
      currentRect
    );
    setCropRect(nextRect, true);
  }, [aspectPreset, currentRect, frameHeight, frameWidth, setCropRect]);

  // Listen to shared aspect-flip trigger (from shortcutActions `X` or CropToolbar button)
  useEffect(() => {
    return subscribeCropAspectFlipRequest(flipAspectNow);
  }, [flipAspectNow]);

  // Standalone keyboard fallbacks for X (Flip Aspect) and O (Guide Cycle) when not handled upstream
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
      if (isEditableTarget(e.target)) return;
      const lower = e.key.toLowerCase();
      if (lower === "x") {
        e.preventDefault();
        flipAspectNow();
      } else if (lower === "o") {
        e.preventDefault();
        cycleCropGuideMode();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [flipAspectNow]);

  const targetRatio = getEffectiveAspectRatio(
    aspectPreset,
    aspectFlipped,
    frameWidth,
    frameHeight
  );
  const frameAspect = frameHeight > 0 ? frameWidth / frameHeight : 1;
  const normRatio = targetRatio !== null ? targetRatio / frameAspect : null;

  const startDragRotate = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (horizonToolActive || e.button !== 0) return;
      if (e.pointerType === "touch" && !e.isPrimary) return;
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

      const centerX =
        bounds.left + (currentRect.cropX + currentRect.cropW * 0.5) * bounds.width;
      const centerY =
        bounds.top + (currentRect.cropY + currentRect.cropH * 0.5) * bounds.height;
      const startAngleDeg =
        (Math.atan2(e.clientY - centerY, e.clientX - centerX) * 180) / Math.PI;
      const baseStraighten = edits.straighten;
      let latestAngle = baseStraighten;
      let didRotate = false;
      setRotateHudAngle(baseStraighten);

      attachWindowPointerDrag(
        (ev: PointerEvent) => {
          const curAngleDeg =
            (Math.atan2(ev.clientY - centerY, ev.clientX - centerX) * 180) /
            Math.PI;
          let delta = curAngleDeg - startAngleDeg;
          while (delta > 180) delta -= 360;
          while (delta < -180) delta += 360;
          const nextAngle =
            Math.round(clampVal(baseStraighten + delta, -45, 45) * 10) / 10;
          if (Math.abs(nextAngle - baseStraighten) >= 0.05) didRotate = true;
          latestAngle = nextAngle;
          setRotateHudAngle(nextAngle);
          setEditValue("straighten", nextAngle);
        },
        () => {
          setRotateHudAngle(null);
          if (didRotate) {
            updateEditPatch(
              { straighten: latestAngle },
              `Straighten ${formatEditValue("straighten", latestAngle)}`,
              true
            );
          }
        }
      );
    },
    [
      currentRect.cropH,
      currentRect.cropW,
      currentRect.cropX,
      currentRect.cropY,
      edits.straighten,
      horizonToolActive,
      setEditValue,
      updateEditPatch,
    ]
  );

  const handleOverlayPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      if (e.pointerType === "touch" && !e.isPrimary) return;

      if (!horizonToolActive) {
        // Clicking/dragging outside the crop box rotates/straightens smoothly
        if (e.target === overlayRef.current) {
          startDragRotate(e);
        }
        return;
      }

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
    [horizonToolActive, startDragRotate, updateEditPatch]
  );

  const startDragMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (horizonToolActive || e.button !== 0) return;
      if (e.pointerType === "touch" && !e.isPrimary) return;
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
      if (e.pointerType === "touch" && !e.isPrimary) return;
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
      data-crop-guide={guideMode}
      data-aspect-flipped={aspectFlipped ? "true" : "false"}
      style={horizonToolActive ? { cursor: "crosshair" } : undefined}
      onPointerDown={handleOverlayPointerDown}
      onClick={(e) => e.stopPropagation()}
    >
      <CropGuideBox
        cropX={edits.cropX}
        cropY={edits.cropY}
        cropW={edits.cropW}
        cropH={edits.cropH}
        horizonToolActive={horizonToolActive}
        guideMode={guideMode}
        onStartMove={startDragMove}
        onStartHandle={startDragHandle}
        onStartRotate={startDragRotate}
      />
      {rotateHudAngle !== null && (
        <div
          className="crop-rotate-hud tabular-nums"
          data-testid="crop-rotate-hud"
          style={ROTATE_HUD_STYLE}
          role="status"
          aria-live="polite"
        >
          {formatEditValue("straighten", rotateHudAngle)}
        </div>
      )}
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
  const guideMode = useSyncExternalStore(
    subscribeCropGuideMode,
    getCropGuideModeSnapshot,
    getCropGuideModeSnapshot
  );
  const aspectFlipped = useSyncExternalStore(
    subscribeCropAspectFlipped,
    getCropAspectFlippedSnapshot,
    getCropAspectFlippedSnapshot
  );

  const edits = selectedPhoto?.edits ?? DEFAULT_EDIT_SETTINGS;
  const cropDirty = selectedPhoto ? hasCropEdits(selectedPhoto.edits) : false;

  const handleAspectChange = (e: React.ChangeEvent<HTMLSelectElement>) => {
    const nextPreset = e.target.value as CropAspectPreset;
    setCropAspectFlipped(false);
    onAspectPresetChange(nextPreset);
    if (nextPreset !== "free") {
      const nextRect = computeEffectiveAspectCropRect(
        nextPreset,
        false,
        frameWidth,
        frameHeight
      );
      setCropRect(nextRect, false);
    }
  };

  const handleFlipAspectClick = () => {
    triggerCropAspectFlip();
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
    setCropAspectFlipped(false);
    onAspectPresetChange("free");
    resetCrop();
  };

  const effectiveAspectLabel = getEffectiveAspectLabel(
    aspectPreset,
    aspectFlipped
  );

  return (
    <div className="crop-toolbar" data-testid="crop-toolbar">
      <div className="crop-toolbar-group crop-aspect-group">
        <label htmlFor="dk-crop-aspect" className="crop-toolbar-label crop-aspect-label">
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
          <option value="original">{aspectFlipped && aspectPreset === "original" ? "Orig (V)" : "Original"}</option>
          <option value="free">Free</option>
          <option value="1:1">1:1</option>
          <option value="4:3">{aspectFlipped && aspectPreset === "4:3" ? "3:4" : "4:3"}</option>
          <option value="3:2">{aspectFlipped && aspectPreset === "3:2" ? "2:3" : "3:2"}</option>
          <option value="16:9">{aspectFlipped && aspectPreset === "16:9" ? "9:16" : "16:9"}</option>
          <option value="4:5">{aspectFlipped && aspectPreset === "4:5" ? "5:4" : "4:5"}</option>
        </select>
        <button
          type="button"
          data-testid="btn-crop-flip-aspect"
          data-aspect-flipped={aspectFlipped ? "true" : "false"}
          data-effective-aspect={effectiveAspectLabel}
          className={`dk-btn dk-btn-sm dk-btn-subtle crop-flip-aspect-btn ${aspectFlipped ? "is-active" : ""}`.trim()}
          aria-pressed={aspectFlipped}
          onClick={handleFlipAspectClick}
          title="Flip Portrait / Landscape aspect orientation (X)"
          aria-label={`Flip aspect ratio (${effectiveAspectLabel})`}
        >
          <ArrowLeftRight size={12} />
          <span>{effectiveAspectLabel}</span>
        </button>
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
          step={0.1}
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

      <div className="crop-toolbar-group crop-transform-group">
        <button
          type="button"
          data-testid="btn-crop-guide-cycle"
          data-guide-mode={guideMode}
          className="dk-btn dk-btn-sm dk-btn-subtle crop-guide-btn"
          onClick={() => cycleCropGuideMode()}
          title={`Crop Guide: ${CROP_GUIDE_LABELS[guideMode]} — Press O to cycle`}
          aria-label={`Cycle crop guide overlay (${CROP_GUIDE_LABELS[guideMode]})`}
        >
          <Grid3X3 size={12} />
          <span>{CROP_GUIDE_SHORT_LABELS[guideMode]}</span>
        </button>
        <button type="button" data-testid="btn-rotate-ccw" className="dk-btn dk-btn-subtle crop-icon-btn crop-rotate-btn" onClick={rotate90CCW} title="Rotate 90° Counter-Clockwise ([)" aria-label="Rotate 90 degrees counter-clockwise">
          <RotateCcw size={13} />
        </button>
        <button type="button" data-testid="btn-rotate-cw" className="dk-btn dk-btn-subtle crop-icon-btn crop-rotate-btn" onClick={rotate90CW} title="Rotate 90° Clockwise (])" aria-label="Rotate 90 degrees clockwise">
          <RotateCw size={13} />
        </button>
        <button type="button" data-testid="btn-flip-h" className={`dk-btn dk-btn-subtle crop-icon-btn crop-flip-btn ${edits.flipH ? "is-active" : ""}`} onClick={toggleFlipH} aria-pressed={edits.flipH} title="Flip Horizontal" aria-label="Flip horizontal">
          <FlipHorizontal2 size={13} />
        </button>
        <button type="button" data-testid="btn-flip-v" className={`dk-btn dk-btn-subtle crop-icon-btn crop-flip-btn ${edits.flipV ? "is-active" : ""}`} onClick={toggleFlipV} aria-pressed={edits.flipV} title="Flip Vertical" aria-label="Flip vertical">
          <FlipVertical2 size={13} />
        </button>
      </div>

      <div className="toolbar-spacer" />

      <div className="crop-toolbar-group crop-actions-group">
        <button type="button" data-testid="btn-reset-crop" className="dk-btn dk-btn-sm dk-btn-ghost crop-reset-btn" disabled={!cropDirty} onClick={handleResetCrop} title="Reset crop, straighten, rotation, and flip">
          <Undo2 size={12} />
          <span>Reset<span className="crop-reset-suffix"> Crop</span></span>
        </button>
        <button type="button" data-testid="btn-crop-done" className="dk-btn dk-btn-sm dk-btn-primary crop-done-btn" onClick={exitCropMode} title="Apply crop and exit Crop Mode (Enter / R)">
          <Check size={13} />
          <span>Done</span>
        </button>
      </div>
    </div>
  );
};
