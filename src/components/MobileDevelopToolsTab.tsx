import React from "react";
import {
  AlertTriangle,
  CircleDot,
  Columns2,
  Eraser,
  Pipette,
  Printer,
  Sparkles,
  SplitSquareHorizontal,
  SplitSquareVertical,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { useDevelop, useUi, useViewport } from "../store/useDarkKnightStore";
import type { ZoomLevel } from "../types/darkknight";

export interface MobileDevelopToolsTabProps {
  /** Switches the mobile darkroom sheet straight to the Masks editor panel. */
  onOpenMasks?: () => void;
}

/**
 * Clean 2-column 44px touch grid inside the MobileDevelopSheet "Tools" tab
 * exposing all pro darkroom overlays & zoom tools without crowding the phone canvas.
 */
export const MobileDevelopToolsTab: React.FC<MobileDevelopToolsTabProps> = ({
  onOpenMasks,
}) => {
  const { selectedPhoto, previewEdits } = useDevelop();
  const { openEnhanceModal } = useUi();
  const vp = useViewport();

  const edits = previewEdits ?? selectedPhoto?.edits;
  const hasMasks = (edits?.masks?.length ?? 0) > 0;
  const hasSpots = (edits?.spots?.length ?? 0) > 0;
  const isSplit = vp.beforeAfterMode === "split" && !vp.cropMode;
  const showClipping = vp.showShadowClipping || vp.showHighlightClipping;
  const disabled = !selectedPhoto || vp.cropMode;

  const zoomOptions: ReadonlyArray<{ value: ZoomLevel; label: string }> = [
    { value: "fit", label: "Fit" },
    { value: 1, label: "100%" },
    { value: 2, label: "200%" },
  ];

  return (
    <div className="mobile-tools-tab" data-testid="mobile-develop-tools-tab">
      <div className="mobile-tools-section-label">Darkroom Tools</div>
      <div className="mobile-tools-grid">
        <button
          type="button"
          className={`mobile-tool-tile ${vp.wbPickerMode ? "is-active" : ""}`}
          data-testid="mobile-tool-wb"
          disabled={disabled}
          aria-pressed={vp.wbPickerMode}
          onClick={vp.toggleWbPickerMode}
        >
          <Pipette size={16} />
          <span>WB Eyedropper</span>
        </button>

        <button
          type="button"
          className={`mobile-tool-tile ${isSplit ? "is-active" : ""}`}
          data-testid="mobile-tool-split"
          disabled={disabled}
          aria-pressed={isSplit}
          onClick={vp.toggleSplitView}
        >
          <Columns2 size={16} />
          <span>Split Compare</span>
        </button>

        {isSplit && (
          <button
            type="button"
            className="mobile-tool-tile is-active"
            data-testid="mobile-tool-split-orient"
            onClick={vp.toggleSplitOrientation}
          >
            {vp.splitOrientation === "vertical" ? (
              <SplitSquareHorizontal size={16} />
            ) : (
              <SplitSquareVertical size={16} />
            )}
            <span>{vp.splitOrientation === "vertical" ? "Split: L / R" : "Split: T / B"}</span>
          </button>
        )}

        <button
          type="button"
          className={`mobile-tool-tile ${vp.maskMode ? "is-active" : hasMasks ? "is-modified" : ""}`}
          data-testid="mobile-tool-mask"
          disabled={disabled}
          aria-pressed={vp.maskMode}
          onClick={() => {
            if (onOpenMasks) {
              if (!vp.maskMode) vp.toggleMaskMode();
              onOpenMasks();
            } else {
              vp.toggleMaskMode();
            }
          }}
        >
          <CircleDot size={16} />
          <span>Masks{hasMasks ? ` (${edits?.masks.length})` : ""}</span>
        </button>

        <button
          type="button"
          className={`mobile-tool-tile ${vp.spotMode ? "is-active" : hasSpots ? "is-modified" : ""}`}
          data-testid="mobile-tool-spot"
          disabled={disabled}
          aria-pressed={vp.spotMode}
          onClick={vp.toggleSpotMode}
        >
          <Eraser size={16} />
          <span>Retouch{hasSpots ? ` (${edits?.spots.length})` : ""}</span>
        </button>

        <button
          type="button"
          className={`mobile-tool-tile ${showClipping ? "is-active" : ""}`}
          data-testid="mobile-tool-clipping"
          disabled={disabled}
          aria-pressed={showClipping}
          onClick={vp.toggleClippingOverlays}
        >
          <AlertTriangle size={16} />
          <span>Clipping</span>
        </button>

        <button
          type="button"
          className={`mobile-tool-tile ${vp.softProofMode ? "is-active" : ""}`}
          data-testid="mobile-tool-proof"
          disabled={disabled}
          aria-pressed={vp.softProofMode}
          onClick={vp.toggleSoftProofMode}
        >
          <Printer size={16} />
          <span>Soft Proof</span>
        </button>

        <button
          type="button"
          className="mobile-tool-tile"
          data-testid="mobile-tool-enhance"
          disabled={!selectedPhoto}
          onClick={openEnhanceModal}
        >
          <Sparkles size={16} />
          <span>Super Res 2×/4×</span>
        </button>
      </div>

      <div className="mobile-tools-section-label">Canvas Zoom</div>
      <div className="mobile-tools-zoom-row">
        {zoomOptions.map((opt) => (
          <button
            key={String(opt.value)}
            type="button"
            className={`mobile-tool-tile ${vp.zoomLevel === opt.value ? "is-active" : ""}`}
            data-testid={`mobile-tool-zoom-${String(opt.value)}`}
            disabled={disabled}
            onClick={() => vp.setZoomLevel(opt.value)}
          >
            {opt.value === "fit" ? <ZoomOut size={15} /> : <ZoomIn size={15} />}
            <span>{opt.label}</span>
          </button>
        ))}
      </div>
      <p className="mobile-tools-tip">
        Tip: Press and hold directly on the photo canvas to preview the unedited original anytime.
      </p>
    </div>
  );
};
