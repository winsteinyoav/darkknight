import React from "react";
import {
  AlertTriangle, CircleDot, Columns2, Crop, Eraser, Eye,
  LayoutPanelLeft, PanelLeft, Pipette, Printer, Sparkles, SplitSquareHorizontal,
  SplitSquareVertical, ZoomIn, ZoomOut,
} from "lucide-react";
import { ZoomLevel, hasCropEdits } from "../types/darkknight";
import { useDevelop, useUi, useViewport } from "../store/useDarkKnightStore";
import {
  STAGE_SURROUND_HEX,
  STAGE_SURROUND_LABELS,
  cycleStageSurround,
  setSideBySideBeforeAfter,
  toggleSideBySideBeforeAfter,
  useSideBySideBeforeAfter,
  useStageSurround,
} from "./DevelopStageOverlays";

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
    const { selectedPhoto, previewEdits } = useDevelop();
    const { openEnhanceModal } = useUi();
    const vp = useViewport();
    const surround = useStageSurround();
    const sideBySideActive = useSideBySideBeforeAfter();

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

    const cropActive = selectedPhoto ? hasCropEdits(selectedPhoto.edits) : false;
    const hasMasks = maskList.length > 0;
    const hasSpots = spotList.length > 0;
    const noPhotoOrCrop = !selectedPhoto || vp.cropMode;

    type ToolSpec = {
      key: string;
      testId?: string;
      className: string;
      disabled: boolean;
      onClick: () => void;
      ariaPressed?: boolean;
      ariaLabel: string;
      title: string;
      dataActive?: string;
      dataOrientation?: string;
      icon: React.ReactNode;
      label: string;
    };

    const renderTool = (t: ToolSpec) => (
      <button
        key={t.key}
        type="button"
        data-testid={t.testId}
        data-active={t.dataActive}
        data-orientation={t.dataOrientation}
        className={t.className}
        disabled={t.disabled}
        onClick={t.onClick}
        aria-pressed={t.ariaPressed}
        aria-label={t.ariaLabel}
        title={t.title}
      >
        {t.icon}
        <span className="toolbar-btn-label">{t.label}</span>
      </button>
    );

    const primaryTools: ToolSpec[] = [
      {
        key: "wb",
        testId: "btn-wb-eyedropper",
        className: toolBtnClass(vp.wbPickerMode),
        disabled: noPhotoOrCrop,
        onClick: vp.toggleWbPickerMode,
        ariaPressed: vp.wbPickerMode,
        ariaLabel: "White Balance Eyedropper (W)",
        title: "White Balance Eyedropper (W)",
        icon: <Pipette size={15} />,
        label: "WB (W)",
      },
      {
        key: "crop",
        testId: "btn-crop-mode",
        className: toolBtnClass(vp.cropMode, cropActive),
        disabled: !selectedPhoto,
        onClick: vp.toggleCropMode,
        ariaLabel: "Crop & Straighten Overlay (R)",
        title: "Crop & Straighten Overlay (R)",
        icon: <Crop size={15} />,
        label: "Crop (R)",
      },
      {
        key: "spot",
        testId: "btn-spot-mode",
        className: toolBtnClass(vp.spotMode, hasSpots),
        disabled: !selectedPhoto,
        onClick: vp.toggleSpotMode,
        ariaLabel: hasSpots
          ? `Retouch — Remove / Heal / Clone / Red-Eye (${spotList.length} spots)`
          : "Retouch — Remove / Heal / Clone / Red-Eye (Q)",
        title: "Retouch — Remove / Heal / Clone / Red-Eye (Q)",
        icon: <Eraser size={15} />,
        label: hasSpots ? `Retouch (${spotList.length})` : "Retouch (Q)",
      },
      {
        key: "mask",
        testId: "btn-mask-mode",
        className: toolBtnClass(vp.maskMode, hasMasks),
        disabled: !selectedPhoto,
        onClick: vp.toggleMaskMode,
        ariaLabel: hasMasks
          ? `Toggle Masking Mode (${maskList.length} masks)`
          : "Toggle Masking Mode (M)",
        title: "Toggle Masking Mode (M) • Shift+M adds Radial Gradient",
        icon: <CircleDot size={15} />,
        label: hasMasks ? `Masks (${maskList.length})` : "Masks (M)",
      },
      {
        key: "overlay",
        testId: "btn-mask-overlay",
        className: `dk-btn dk-btn-sm dk-btn-secondary${effectiveMaskOverlay ? " btn-mask-overlay-active" : ""}`,
        disabled: !selectedPhoto || !activeMask || vp.cropMode,
        onClick: vp.toggleMaskOverlay,
        ariaPressed: effectiveMaskOverlay,
        ariaLabel: "Toggle Ruby-Red Mask Overlay (O)",
        title: "Toggle Ruby-Red Mask Overlay (O)",
        icon: <Eye size={15} />,
        label: "Overlay (O)",
      },
      {
        key: "before-after",
        testId: "btn-before-after",
        className: toolBtnClass(vp.showBefore && !vp.cropMode && !sideBySideActive),
        disabled: noPhotoOrCrop,
        onClick: () => {
          if (sideBySideActive) setSideBySideBeforeAfter(false);
          vp.toggleShowBefore();
        },
        ariaLabel: "Toggle Before / After (\\ — hold to peek)",
        title: "Toggle Before / After (\\ — tap to toggle, hold >220ms to peek)",
        icon: <Columns2 size={15} />,
        label: "Before / After (\\)",
      },
      {
        key: "split",
        testId: "btn-split-view",
        className: toolBtnClass(isSplit && !sideBySideActive),
        disabled: noPhotoOrCrop,
        onClick: () => {
          if (sideBySideActive) setSideBySideBeforeAfter(false);
          vp.toggleSplitView();
        },
        ariaLabel: "Toggle Split-Screen Before / After (Y)",
        title: "Toggle Split-Screen Before / After (Y)",
        icon: <SplitSquareHorizontal size={15} />,
        label: "Split (Y)",
      },
      {
        key: "side-by-side",
        testId: "btn-side-by-side",
        className: toolBtnClass(sideBySideActive && !vp.cropMode),
        disabled: noPhotoOrCrop,
        onClick: () => {
          const next = toggleSideBySideBeforeAfter();
          if (next && vp.beforeAfterMode !== "off") {
            vp.setShowBefore(false);
          }
        },
        ariaPressed: sideBySideActive && !vp.cropMode,
        dataActive: sideBySideActive && !vp.cropMode ? "true" : "false",
        ariaLabel: "Toggle Side-by-Side Before / After",
        title: "Toggle Side-by-Side Before / After Comparison",
        icon: <LayoutPanelLeft size={15} />,
        label: "Side-by-Side",
      },
      ...(isSplit
        ? [
            {
              key: "split-orient",
              testId: "btn-split-orientation",
              dataOrientation: vp.splitOrientation,
              className: `dk-btn dk-btn-sm split-orientation-btn ${
                vp.splitOrientation === "horizontal" ? "dk-btn-primary" : "dk-btn-secondary"
              }`,
              disabled: noPhotoOrCrop,
              onClick: vp.toggleSplitOrientation,
              ariaPressed: vp.splitOrientation === "horizontal",
              ariaLabel:
                vp.splitOrientation === "vertical"
                  ? "Switch to Horizontal (Top/Bottom) Split"
                  : "Switch to Vertical (Left/Right) Split",
              title:
                vp.splitOrientation === "vertical"
                  ? "Split: Vertical (Left/Right) — Click for Horizontal (Top/Bottom)"
                  : "Split: Horizontal (Top/Bottom) — Click for Vertical (Left/Right)",
              icon:
                vp.splitOrientation === "vertical" ? (
                  <SplitSquareHorizontal size={15} />
                ) : (
                  <SplitSquareVertical size={15} />
                ),
              label: vp.splitOrientation === "vertical" ? "L/R" : "T/B",
            },
          ]
        : []),
      {
        key: "clipping",
        testId: "btn-toggle-clipping",
        className: `dk-btn dk-btn-sm dk-btn-secondary${showClipping ? " btn-clipping-active" : ""}`,
        disabled: !selectedPhoto,
        onClick: vp.toggleClippingOverlays,
        ariaPressed: showClipping,
        ariaLabel: "Toggle Highlight & Shadow Clipping Warning (J)",
        title:
          "Toggle Highlight & Shadow Clipping Warning (J) • Hold Alt + drag Tone sliders for threshold mask",
        icon: <AlertTriangle size={15} />,
        label: "Clipping (J)",
      },
      {
        key: "proof",
        testId: "btn-soft-proof",
        dataActive: vp.softProofMode ? "true" : "false",
        className: `dk-btn dk-btn-sm dk-btn-secondary${vp.softProofMode ? " btn-soft-proof-active" : ""}`,
        disabled: noPhotoOrCrop,
        onClick: vp.toggleSoftProofMode,
        ariaPressed: vp.softProofMode,
        ariaLabel: "Toggle Soft-Proofing Print-CMYK Gamut Warning (Shift+S)",
        title: "Toggle Soft-Proofing Print-CMYK Gamut Warning (Shift+S)",
        icon: <Printer size={15} />,
        label: "Proof (Shift+S)",
      },
      {
        key: "ref",
        testId: "btn-reference-view",
        className: toolBtnClass(showReferenceSplit),
        disabled: noPhotoOrCrop,
        onClick: vp.toggleReferenceView,
        ariaPressed: showReferenceSplit,
        ariaLabel: "Toggle Side-by-Side Reference View (Shift+R)",
        title: "Toggle Side-by-Side Reference View (Shift+R)",
        icon: <PanelLeft size={15} />,
        label: "Ref (Shift+R)",
      },
    ];

    return (
      <div className="stage-bottom-toolbar">
        {primaryTools.map(renderTool)}
        <div className="toolbar-divider" />
        {renderTool({
          key: "enhance",
          testId: "btn-open-enhance",
          className: "dk-btn dk-btn-sm dk-btn-secondary btn-enhance-accent",
          disabled: !selectedPhoto,
          onClick: openEnhanceModal,
          ariaLabel: "Enhance & Super Resolution 2× / 4× (Ctrl/Cmd+Shift+I)",
          title: "Enhance & Super Resolution 2× / 4× (Ctrl/Cmd+Shift+I)",
          icon: <Sparkles size={15} />,
          label: "Enhance",
        })}

        <div className="toolbar-group">
          {renderTool({
            key: "zoom",
            testId: "btn-zoom-toggle",
            className: toolBtnClass(isZoomed),
            disabled: noPhotoOrCrop,
            onClick: vp.toggleZoomFit100,
            ariaLabel: isZoomed ? "Zoom to Fit (Z)" : "Zoom to 100% (Z)",
            title: "Toggle Zoom Fit / 100% (Z)",
            icon: isZoomed ? <ZoomOut size={15} /> : <ZoomIn size={15} />,
            label: isZoomed ? "Fit" : "1:1",
          })}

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
                if (Number.isFinite(factor) && factor >= 0.5 && factor <= 8) {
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
            <option value="400">400%</option>
            <option value="800">800%</option>
            {zoomAttr !== "fit" &&
              !["50", "100", "200", "400", "800"].includes(zoomAttr) && (
                <option value={zoomAttr}>{zoomAttr}%</option>
              )}
          </select>

          <button
            type="button"
            data-testid="btn-surround-toggle"
            data-surround={surround}
            className="dk-btn dk-btn-sm dk-btn-secondary"
            onClick={() => cycleStageSurround()}
            aria-label={`Canvas surround: ${STAGE_SURROUND_LABELS[surround]} (click to cycle)`}
            title={`Canvas Surround: ${STAGE_SURROUND_LABELS[surround]} (${STAGE_SURROUND_HEX[surround]}) — Click or right-click canvas to change`}
            style={{ display: "inline-flex", alignItems: "center", gap: "5px" }}
          >
            <span
              aria-hidden="true"
              style={{
                width: "11px",
                height: "11px",
                borderRadius: "3px",
                backgroundColor: STAGE_SURROUND_HEX[surround],
                border: "1px solid rgba(255, 255, 255, 0.35)",
                flexShrink: 0,
              }}
            />
            <span className="toolbar-btn-label">{STAGE_SURROUND_LABELS[surround]}</span>
          </button>
        </div>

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
