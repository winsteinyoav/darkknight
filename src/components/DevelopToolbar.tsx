import React from "react";
import {
  AlertTriangle, CircleDot, Columns2, Crop, Download, Eraser, Eye,
  PanelLeft, Pipette, Printer, RotateCcw, Sparkles, SplitSquareHorizontal,
  SplitSquareVertical, ZoomIn, ZoomOut,
} from "lucide-react";
import { ZoomLevel, hasCropEdits, hasEdits } from "../types/darkknight";
import { useDevelop, useUi, useViewport } from "../store/useDarkKnightStore";

export interface DevelopToolbarProps {
  rendererMode: "webgl2" | "canvas2d";
}

const toolBtnClass = (active: boolean, modified = false) =>
  `dk-btn dk-btn-sm ${
    active
      ? "dk-btn-primary"
      : modified
        ? "dk-btn-secondary is-modified"
        : "dk-btn-secondary"
  }`;

export const DevelopToolbar: React.FC<DevelopToolbarProps> = React.memo(
  ({ rendererMode }) => {
    const { selectedPhoto, previewEdits, resetAllEdits } = useDevelop();
    const { openExportModal, openEnhanceModal } = useUi();
    const vp = useViewport();

    const effectiveEdits = previewEdits ?? selectedPhoto?.edits;
    const maskList = effectiveEdits?.masks ?? [];
    const spotList = effectiveEdits?.spots ?? [];
    const activeMask = vp.activeMaskId
      ? maskList.find((m) => m.id === vp.activeMaskId) ?? null
      : null;

    const isSplit = vp.beforeAfterMode === "split" && !vp.cropMode;
    const showReferenceSplit = Boolean(
      vp.referenceViewActive && !vp.cropMode && selectedPhoto
    );
    const effectiveMaskOverlay = Boolean(
      vp.showMaskOverlay && activeMask && !vp.cropMode && !vp.showBefore
    );
    const showClipping = vp.showShadowClipping || vp.showHighlightClipping;
    const isZoomed = vp.zoomLevel !== "fit" && !vp.cropMode;
    const zoomAttr =
      vp.zoomLevel === "fit" ? "fit" : String(Math.round(vp.zoomLevel * 100));

    const edited = selectedPhoto ? hasEdits(selectedPhoto.edits) : false;
    const cropActive = selectedPhoto ? hasCropEdits(selectedPhoto.edits) : false;
    const hasMasks = maskList.length > 0;
    const hasSpots = spotList.length > 0;
    const noPhotoOrCrop = !selectedPhoto || vp.cropMode;

    return (
      <div className="stage-bottom-toolbar">
        <button
          type="button"
          data-testid="btn-wb-eyedropper"
          className={toolBtnClass(vp.wbPickerMode)}
          disabled={noPhotoOrCrop}
          onClick={vp.toggleWbPickerMode}
          aria-pressed={vp.wbPickerMode}
          aria-label="White Balance Eyedropper (W)"
          title="White Balance Eyedropper (W)"
        >
          <Pipette size={13} />
          <span className="toolbar-btn-label">WB (W)</span>
        </button>

        <button
          type="button"
          data-testid="btn-crop-mode"
          className={toolBtnClass(vp.cropMode, cropActive)}
          disabled={!selectedPhoto}
          onClick={vp.toggleCropMode}
          aria-label="Crop & Straighten Overlay (R)"
          title="Crop & Straighten Overlay (R)"
        >
          <Crop size={13} />
          <span className="toolbar-btn-label">Crop (R)</span>
        </button>

        <button
          type="button"
          data-testid="btn-spot-mode"
          className={toolBtnClass(vp.spotMode, hasSpots)}
          disabled={!selectedPhoto}
          onClick={vp.toggleSpotMode}
          aria-label={
            hasSpots
              ? `Retouch — Remove / Heal / Clone / Red-Eye (${spotList.length} spots)`
              : "Retouch — Remove / Heal / Clone / Red-Eye (Q)"
          }
          title="Retouch — Remove / Heal / Clone / Red-Eye (Q)"
        >
          <Eraser size={13} />
          <span className="toolbar-btn-label">
            {hasSpots ? `Retouch (${spotList.length})` : "Retouch (Q)"}
          </span>
        </button>

        <button
          type="button"
          data-testid="btn-mask-mode"
          className={toolBtnClass(vp.maskMode, hasMasks)}
          disabled={!selectedPhoto}
          onClick={vp.toggleMaskMode}
          aria-label={
            hasMasks
              ? `Toggle Masking Mode (${maskList.length} masks)`
              : "Toggle Masking Mode (M)"
          }
          title="Toggle Masking Mode (M) • Shift+M adds Radial Gradient"
        >
          <CircleDot size={13} />
          <span className="toolbar-btn-label">
            {hasMasks ? `Masks (${maskList.length})` : "Masks (M)"}
          </span>
        </button>

        <button
          type="button"
          data-testid="btn-mask-overlay"
          className={`dk-btn dk-btn-sm ${
            effectiveMaskOverlay
              ? "dk-btn-secondary btn-mask-overlay-active"
              : "dk-btn-secondary"
          }`}
          disabled={!selectedPhoto || !activeMask || vp.cropMode}
          onClick={vp.toggleMaskOverlay}
          aria-pressed={effectiveMaskOverlay}
          aria-label="Toggle Ruby-Red Mask Overlay (O)"
          title="Toggle Ruby-Red Mask Overlay (O)"
        >
          <Eye size={13} />
          <span className="toolbar-btn-label">Overlay (O)</span>
        </button>

        <button
          type="button"
          data-testid="btn-before-after"
          className={toolBtnClass(vp.showBefore && !vp.cropMode)}
          disabled={noPhotoOrCrop}
          onClick={vp.toggleShowBefore}
          aria-label="Toggle Before / After (\)"
          title="Toggle Before / After (\)"
        >
          <Columns2 size={13} />
          <span className="toolbar-btn-label">Before / After (\)</span>
        </button>

        <button
          type="button"
          data-testid="btn-split-view"
          className={toolBtnClass(isSplit)}
          disabled={noPhotoOrCrop}
          onClick={vp.toggleSplitView}
          aria-label="Toggle Split-Screen Before / After (Y)"
          title="Toggle Split-Screen Before / After (Y)"
        >
          <SplitSquareHorizontal size={13} />
          <span className="toolbar-btn-label">Split (Y)</span>
        </button>

        {isSplit && (
          <button
            type="button"
            data-testid="btn-split-orientation"
            data-orientation={vp.splitOrientation}
            className={`dk-btn dk-btn-sm split-orientation-btn ${
              vp.splitOrientation === "horizontal"
                ? "dk-btn-primary"
                : "dk-btn-secondary"
            }`}
            disabled={noPhotoOrCrop}
            onClick={vp.toggleSplitOrientation}
            aria-pressed={vp.splitOrientation === "horizontal"}
            aria-label={
              vp.splitOrientation === "vertical"
                ? "Switch to Horizontal (Top/Bottom) Split"
                : "Switch to Vertical (Left/Right) Split"
            }
            title={
              vp.splitOrientation === "vertical"
                ? "Split: Vertical (Left/Right) — Click for Horizontal (Top/Bottom)"
                : "Split: Horizontal (Top/Bottom) — Click for Vertical (Left/Right)"
            }
          >
            {vp.splitOrientation === "vertical" ? (
              <SplitSquareHorizontal size={13} />
            ) : (
              <SplitSquareVertical size={13} />
            )}
            <span className="toolbar-btn-label">
              {vp.splitOrientation === "vertical" ? "L/R" : "T/B"}
            </span>
          </button>
        )}

        <button
          type="button"
          data-testid="btn-toggle-clipping"
          className={`dk-btn dk-btn-sm ${
            showClipping
              ? "dk-btn-secondary btn-clipping-active"
              : "dk-btn-secondary"
          }`}
          disabled={!selectedPhoto}
          onClick={vp.toggleClippingOverlays}
          aria-pressed={showClipping}
          aria-label="Toggle Highlight & Shadow Clipping Warning (J)"
          title="Toggle Highlight & Shadow Clipping Warning (J) • Hold Alt + drag Tone sliders for threshold mask"
        >
          <AlertTriangle size={13} />
          <span className="toolbar-btn-label">Clipping (J)</span>
        </button>

        <button
          type="button"
          data-testid="btn-soft-proof"
          data-active={vp.softProofMode ? "true" : "false"}
          className={`dk-btn dk-btn-sm ${
            vp.softProofMode
              ? "dk-btn-secondary btn-soft-proof-active"
              : "dk-btn-secondary"
          }`}
          disabled={noPhotoOrCrop}
          onClick={vp.toggleSoftProofMode}
          aria-pressed={vp.softProofMode}
          aria-label="Toggle Soft-Proofing Print-CMYK Gamut Warning (Shift+S)"
          title="Toggle Soft-Proofing Print-CMYK Gamut Warning (Shift+S)"
        >
          <Printer size={13} />
          <span className="toolbar-btn-label">Proof (Shift+S)</span>
        </button>

        <button
          type="button"
          data-testid="btn-reference-view"
          className={toolBtnClass(showReferenceSplit)}
          disabled={noPhotoOrCrop}
          onClick={vp.toggleReferenceView}
          aria-pressed={showReferenceSplit}
          aria-label="Toggle Side-by-Side Reference View (Shift+R)"
          title="Toggle Side-by-Side Reference View (Shift+R)"
        >
          <PanelLeft size={13} />
          <span className="toolbar-btn-label">Ref (Shift+R)</span>
        </button>

        <div className="toolbar-divider" />

        <button
          type="button"
          data-testid="btn-open-enhance"
          className="dk-btn dk-btn-sm dk-btn-secondary btn-enhance-accent"
          disabled={!selectedPhoto}
          onClick={openEnhanceModal}
          aria-label="Enhance & Super Resolution 2× / 4× (Ctrl/Cmd+Shift+I)"
          title="Enhance & Super Resolution 2× / 4× (Ctrl/Cmd+Shift+I)"
        >
          <Sparkles size={13} />
          <span className="toolbar-btn-label">Enhance</span>
        </button>

        <div className="toolbar-group">
          <button
            type="button"
            data-testid="btn-zoom-toggle"
            className={toolBtnClass(isZoomed)}
            disabled={noPhotoOrCrop}
            onClick={vp.toggleZoomFit100}
            aria-label={isZoomed ? "Zoom to Fit (Z)" : "Zoom to 100% (Z)"}
            title="Toggle Zoom Fit / 100% (Z)"
          >
            {isZoomed ? <ZoomOut size={13} /> : <ZoomIn size={13} />}
            <span className="toolbar-btn-label">{isZoomed ? "Fit" : "1:1"}</span>
          </button>

          <select
            data-testid="zoom-select"
            className="toolbar-zoom-select tabular-nums"
            disabled={noPhotoOrCrop}
            value={zoomAttr}
            onChange={(e) => {
              const v = e.target.value;
              if (v === "fit") vp.setZoomLevel("fit");
              else {
                const factor = Number(v) / 100;
                if (factor === 0.5 || factor === 1 || factor === 2) {
                  vp.setZoomLevel(factor as ZoomLevel);
                }
              }
            }}
            aria-label="Zoom level"
          >
            <option value="fit">Fit</option>
            <option value="50">50%</option>
            <option value="100">100%</option>
            <option value="200">200%</option>
          </select>
        </div>

        <button
          type="button"
          className="dk-btn dk-btn-sm dk-btn-ghost"
          disabled={!selectedPhoto || !edited}
          onClick={() => void resetAllEdits()}
          aria-label="Reset all adjustments"
          title="Reset all adjustments"
        >
          <RotateCcw size={13} />
          <span className="toolbar-btn-label">Reset</span>
        </button>

        <button
          type="button"
          className="dk-btn dk-btn-sm dk-btn-ghost"
          disabled={!selectedPhoto}
          onClick={openExportModal}
          aria-label="Export edited photo (Ctrl/Cmd+Shift+E)"
          title="Export edited photo (Ctrl/Cmd+Shift+E)"
        >
          <Download size={13} />
          <span className="toolbar-btn-label">Export...</span>
        </button>

        <div className="toolbar-spacer" />

        {selectedPhoto && (
          <div className="develop-readout tabular-nums">
            <span className="develop-readout-filename">{selectedPhoto.fileName}</span>
            <span className="readout-sep develop-readout-sep-dims">•</span>
            <span className="develop-readout-dims">
              {selectedPhoto.width} × {selectedPhoto.height}
            </span>
            <span className="readout-sep">•</span>
            <span className="renderer-pill">
              {rendererMode === "webgl2" ? "WebGL2 GPU" : "Canvas 2D"}
            </span>
          </div>
        )}
      </div>
    );
  }
);

DevelopToolbar.displayName = "DevelopToolbar";
