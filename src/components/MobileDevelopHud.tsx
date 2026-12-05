import React from "react";
import {
  Crop,
  Eye,
  Redo2,
  RotateCcw,
  Share2,
  Sparkles,
  Undo2,
} from "lucide-react";
import { hasCropEdits, hasEdits } from "../types/darkknight";
import { useDevelop, useUi, useViewport } from "../store/useDarkKnightStore";

/**
 * One-thumb 7-action quick HUD pinned at the top of `MobileDevelopSheet`.
 * Stays reachable even in `peek` detent so iPhone photographers never need
 * desktop hotkeys (Ctrl+Z, Backslash, R, or scrolling a 16-button toolbar).
 */
export const MobileDevelopHud: React.FC = () => {
  const {
    selectedPhoto,
    canUndo,
    canRedo,
    undo,
    redo,
    applyAutoEnhance,
    resetAllEdits,
  } = useDevelop();
  const { openExportModal } = useUi();
  const vp = useViewport();

  const hasPhoto = Boolean(selectedPhoto);
  const edited = selectedPhoto ? hasEdits(selectedPhoto.edits) : false;
  const cropped = selectedPhoto ? hasCropEdits(selectedPhoto.edits) : false;
  const canAuto = hasPhoto && Boolean(vp.sourceHistogram) && !vp.cropMode;

  return (
    <div
      className="mobile-develop-hud"
      data-testid="mobile-develop-hud"
      role="toolbar"
      aria-label="Quick Develop Actions"
    >
      <button
        type="button"
        className="mobile-hud-btn"
        data-testid="mobile-hud-undo"
        disabled={!canUndo}
        onClick={() => undo()}
        aria-label="Undo edit"
      >
        <Undo2 size={16} />
        <span>Undo</span>
      </button>

      <button
        type="button"
        className="mobile-hud-btn"
        data-testid="mobile-hud-redo"
        disabled={!canRedo}
        onClick={() => redo()}
        aria-label="Redo edit"
      >
        <Redo2 size={16} />
        <span>Redo</span>
      </button>

      <button
        type="button"
        className="mobile-hud-btn"
        data-testid="mobile-hud-auto"
        disabled={!canAuto}
        onClick={() => applyAutoEnhance()}
        aria-label="Auto enhance photo"
      >
        <Sparkles size={16} />
        <span>Auto</span>
      </button>

      <button
        type="button"
        className={`mobile-hud-btn ${vp.showBefore ? "is-active" : ""}`}
        data-testid="mobile-hud-before-after"
        disabled={!hasPhoto || vp.cropMode}
        aria-pressed={vp.showBefore}
        onClick={() => vp.toggleShowBefore()}
        aria-label="Toggle Before and After"
      >
        <Eye size={16} />
        <span>B/A</span>
      </button>

      <button
        type="button"
        className={`mobile-hud-btn ${vp.cropMode ? "is-active" : cropped ? "is-modified" : ""}`}
        data-testid="mobile-hud-crop"
        disabled={!hasPhoto}
        aria-pressed={vp.cropMode}
        onClick={() => vp.toggleCropMode()}
        aria-label="Crop and straighten"
      >
        <Crop size={16} />
        <span>Crop</span>
      </button>

      <button
        type="button"
        className="mobile-hud-btn"
        data-testid="mobile-hud-reset"
        disabled={!hasPhoto || !edited}
        onClick={() => void resetAllEdits()}
        aria-label="Reset all edits"
      >
        <RotateCcw size={16} />
        <span>Reset</span>
      </button>

      <button
        type="button"
        className="mobile-hud-btn is-accent"
        data-testid="mobile-hud-export"
        disabled={!hasPhoto}
        onClick={() => openExportModal()}
        aria-label="Share or export photo"
      >
        <Share2 size={16} />
        <span>Share</span>
      </button>
    </div>
  );
};
