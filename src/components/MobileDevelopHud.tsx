import React, { useEffect, useRef, useState } from "react";
import {
  Crop,
  Eye,
  Loader2,
  Redo2,
  RotateCcw,
  Share2,
  Sparkles,
  Undo2,
  X,
} from "lucide-react";
import { EditSettings, hasCropEdits, hasEdits } from "../types/darkknight";
import { useDevelop, useUi, useViewport } from "../store/useDarkKnightStore";
import { useStoreInternals } from "../store/UiContext";
import {
  isAndroidNativeRuntime,
  shareFileViaAndroidSheet,
} from "../services/androidNativeBridge";

const UNDO_RESET_TIMEOUT_MS = 6000;

/**
 * One-thumb quick HUD pinned at the top of `MobileDevelopSheet`.
 * Enforces >= 44x44px touch targets and guards Reset with a crisp 1-tap "Undo Reset" toast.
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
    updateEditPatch,
  } = useDevelop();
  const { openExportModal, showToast } = useUi();
  const { backend, bridgeRef } = useStoreInternals();
  const vp = useViewport();

  const [sharingNative, setSharingNative] = useState(false);
  const sharingNativeRef = useRef(false);

  const [resetUndoGuard, setResetUndoGuard] = useState<{
    photoId: string;
    snapshot: EditSettings;
  } | null>(null);
  const dismissTimerRef = useRef<number | null>(null);

  const clearGuardTimer = () => {
    if (dismissTimerRef.current !== null) {
      window.clearTimeout(dismissTimerRef.current);
      dismissTimerRef.current = null;
    }
  };

  useEffect(() => {
    clearGuardTimer();
    setResetUndoGuard(null);
  }, [selectedPhoto?.id]);

  useEffect(() => () => clearGuardTimer(), []);

  const hasPhoto = Boolean(selectedPhoto);
  const edited = selectedPhoto ? hasEdits(selectedPhoto.edits) : false;
  const cropped = selectedPhoto ? hasCropEdits(selectedPhoto.edits) : false;
  const canAuto = hasPhoto && Boolean(vp.sourceHistogram) && !vp.cropMode;

  const handleGuardedReset = () => {
    if (!selectedPhoto || !edited) return;
    const snapshot = { ...selectedPhoto.edits };
    const photoId = selectedPhoto.id;
    void resetAllEdits();
    setResetUndoGuard({ photoId, snapshot });
    clearGuardTimer();
    dismissTimerRef.current = window.setTimeout(() => {
      dismissTimerRef.current = null;
      setResetUndoGuard(null);
    }, UNDO_RESET_TIMEOUT_MS);
  };

  const handleUndoReset = () => {
    const guard = resetUndoGuard;
    clearGuardTimer();
    setResetUndoGuard(null);
    if (!guard) return;
    if (canUndo) {
      const res = undo();
      if (res !== false) return;
    }
    updateEditPatch(guard.snapshot, "Undo Reset", true);
  };

  const handleShareClick = async () => {
    if (!selectedPhoto) return;
    if (!isAndroidNativeRuntime()) {
      openExportModal();
      return;
    }
    if (typeof backend.exportPhotoToTemp !== "function") {
      openExportModal();
      return;
    }
    if (sharingNativeRef.current) return;
    sharingNativeRef.current = true;
    setSharingNative(true);
    try {
      await bridgeRef.current.flushPendingEdits(selectedPhoto.id);
      const tempRes = await backend.exportPhotoToTemp(selectedPhoto.id, {
        format: "jpeg",
        quality: 98,
        includeExif: true,
        colorSpace: "srgb",
      });
      const stem =
        selectedPhoto.fileName.replace(/\.[^.]+$/, "").trim() ||
        selectedPhoto.id.slice(0, 8);
      await shareFileViaAndroidSheet({
        srcPath: tempRes.outputPath,
        displayName: `${stem}_edited.jpg`,
        mimeType: "image/jpeg",
      });
    } catch (err) {
      showToast(
        "Share failed",
        err instanceof Error ? err.message : String(err),
        "error"
      );
    } finally {
      sharingNativeRef.current = false;
      setSharingNative(false);
    }
  };

  return (
    <div className="mobile-develop-hud-wrap">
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
          onClick={() => {
            if (resetUndoGuard) {
              clearGuardTimer();
              setResetUndoGuard(null);
            }
            applyAutoEnhance();
          }}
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
          onClick={handleGuardedReset}
          aria-label="Reset all edits"
        >
          <RotateCcw size={16} />
          <span>Reset</span>
        </button>

        <button
          type="button"
          className="mobile-hud-btn is-accent"
          data-testid="mobile-hud-export"
          disabled={!hasPhoto || sharingNative}
          onClick={() => void handleShareClick()}
          aria-label="Share or export photo"
        >
          {sharingNative ? <Loader2 size={16} className="spin" /> : <Share2 size={16} />}
          <span>{sharingNative ? "Sharing…" : "Share"}</span>
        </button>
      </div>

      {resetUndoGuard && (
        <div
          className="mobile-reset-undo-toast"
          data-testid="mobile-reset-undo-toast"
          role="status"
          aria-live="polite"
        >
          <span className="mobile-reset-undo-text">All edits reset</span>
          <button
            type="button"
            className="mobile-reset-undo-btn"
            data-testid="btn-undo-mobile-reset"
            onClick={handleUndoReset}
          >
            <Undo2 size={14} />
            <span>Undo Reset</span>
          </button>
          <button
            type="button"
            className="mobile-reset-dismiss-btn"
            data-testid="btn-dismiss-mobile-reset"
            onClick={() => {
              clearGuardTimer();
              setResetUndoGuard(null);
            }}
            aria-label="Dismiss reset notification"
          >
            <X size={14} />
          </button>
        </div>
      )}
    </div>
  );
};
