import React, { useCallback, useState } from "react";
import {
  ArrowLeftRight,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Flag as FlagIcon,
  Grid,
  Lock,
  Unlock,
  X as XIcon,
} from "lucide-react";
import { useCatalog, useUi } from "../store/useDarkKnightStore";
import { ComparePane } from "./ComparePane";
import {
  PanOffset,
  StageZoomLevel,
  clampPanOffset,
  stepStageZoom,
  useZoomPanViewport,
} from "./useZoomPanViewport";

export const CompareView: React.FC = () => {
  const { setLibraryView } = useUi();
  const {
    photos,
    selectedPhoto,
    compareCandidatePhoto,
    cycleCompareCandidate,
    swapComparePhotos,
    makeCandidateSelect,
    setFlag,
    clearFilters,
  } = useCatalog();

  const {
    zoom,
    pan: sharedPan,
    isDragging,
    setZoom,
    setPan: setSharedPan,
    toggleFit100,
  } = useZoomPanViewport("fit");
  const [panLocked, setPanLocked] = useState(true);
  const [candidatePan, setCandidatePan] = useState<PanOffset>({ x: 0, y: 0 });

  const handleSelectPan = useCallback(
    (next: PanOffset) => {
      setSharedPan(next);
      if (panLocked) setCandidatePan(next);
    },
    [panLocked, setSharedPan]
  );

  const handleCandidatePan = useCallback(
    (next: PanOffset) => {
      setCandidatePan(next);
      if (panLocked) setSharedPan(next);
    },
    [panLocked, setSharedPan]
  );

  const handleZoomChange = useCallback(
    (next: StageZoomLevel) => {
      setZoom(next);
      setCandidatePan((p) => clampPanOffset(p, next));
    },
    [setZoom]
  );

  const handleWheelZoom = useCallback(
    (dir: 1 | -1) => {
      handleZoomChange(stepStageZoom(zoom, dir));
    },
    [zoom, handleZoomChange]
  );

  if (!selectedPhoto) {
    return (
      <div className="compare-stage workspace-empty" data-testid="library-compare">
        <p className="empty-subtitle">
          No matching photos visible in Compare view (your active filter may have hidden flagged photos).
        </p>
        <div className="toolbar-group" style={{ marginTop: 12 }}>
          <button
            type="button"
            className="dk-btn dk-btn-secondary dk-btn-sm"
            onClick={() => void clearFilters()}
          >
            Clear Filters
          </button>
          <button
            type="button"
            className="dk-btn dk-btn-primary dk-btn-sm"
            onClick={() => setLibraryView("grid")}
          >
            <Grid size={13} />
            <span>Return to Grid</span>
          </button>
        </div>
      </div>
    );
  }

  const candidateIdx = compareCandidatePhoto
    ? photos.findIndex((p) => p.id === compareCandidatePhoto.id)
    : -1;
  const canNavigateCandidates = photos.length > 1;
  const activeCandidatePan = panLocked ? sharedPan : candidatePan;

  return (
    <div className="compare-stage" data-testid="library-compare">
      <div className="compare-panes">
        <ComparePane
          photo={selectedPhoto}
          role="select"
          testId="compare-select-pane"
          emptyMessage="No Select photo chosen"
          zoom={zoom}
          pan={sharedPan}
          isDragging={isDragging}
          onPanePan={handleSelectPan}
          onToggleZoom={toggleFit100}
          onWheelZoom={handleWheelZoom}
        />
        <ComparePane
          photo={compareCandidatePhoto}
          role="candidate"
          testId="compare-candidate-pane"
          emptyMessage="Add another photo or create a Virtual Copy to compare side-by-side."
          zoom={zoom}
          pan={activeCandidatePan}
          isDragging={isDragging}
          onPanePan={handleCandidatePan}
          onToggleZoom={toggleFit100}
          onWheelZoom={handleWheelZoom}
        />
      </div>

      <div className="stage-bottom-toolbar compare-toolbar">
        <div className="toolbar-group">
          <button
            type="button"
            data-testid="btn-compare-zoom-fit"
            className={`dk-btn dk-btn-ghost dk-btn-sm ${zoom === "fit" ? "is-active" : ""}`}
            onClick={() => handleZoomChange("fit")}
            title="Fit both photos in view"
          >
            Fit
          </button>
          <button
            type="button"
            data-testid="btn-compare-zoom-100"
            className={`dk-btn dk-btn-ghost dk-btn-sm ${zoom === 1 ? "is-active" : ""}`}
            onClick={() => handleZoomChange(1)}
            title="Zoom 1:1 to inspect sharpness"
          >
            1:1
          </button>
          <button
            type="button"
            data-testid="btn-compare-zoom-200"
            className={`dk-btn dk-btn-ghost dk-btn-sm ${zoom === 2 ? "is-active" : ""}`}
            onClick={() => handleZoomChange(2)}
            title="Zoom 2:1 close-up"
          >
            2:1
          </button>
          <button
            type="button"
            data-testid="btn-compare-zoom-400"
            className={`dk-btn dk-btn-ghost dk-btn-sm ${zoom === 4 ? "is-active" : ""}`}
            onClick={() => handleZoomChange(4)}
            title="Zoom 4:1 micro-detail"
          >
            4:1
          </button>
          <button
            type="button"
            data-testid="btn-compare-zoom-800"
            className={`dk-btn dk-btn-ghost dk-btn-sm ${zoom === 8 ? "is-active" : ""}`}
            onClick={() => handleZoomChange(8)}
            title="Zoom 8:1 extreme detail"
          >
            8:1
          </button>
          <button
            type="button"
            data-testid="btn-compare-lock-pan"
            className={`toolbar-icon-btn ${panLocked ? "is-active" : ""}`}
            onClick={() => {
              setPanLocked((prev) => {
                const next = !prev;
                if (next) setCandidatePan(sharedPan);
                return next;
              });
            }}
            title={panLocked ? "Pan Locked (click to unlock panes)" : "Pan Unlocked (click to sync panes)"}
            aria-label={panLocked ? "Unlock Compare Pan" : "Lock Compare Pan"}
          >
            {panLocked ? <Lock size={13} /> : <Unlock size={13} />}
          </button>
        </div>

        <div className="toolbar-divider" />

        <div className="toolbar-group">
          <button
            type="button"
            data-testid="btn-compare-swap"
            className="dk-btn dk-btn-secondary dk-btn-sm"
            disabled={!compareCandidatePhoto}
            onClick={swapComparePhotos}
            title="Swap Select and Candidate"
          >
            <ArrowLeftRight size={13} />
            <span>Swap</span>
          </button>

          <button
            type="button"
            data-testid="btn-compare-make-select"
            className="dk-btn dk-btn-secondary dk-btn-sm"
            disabled={!compareCandidatePhoto}
            onClick={makeCandidateSelect}
            title="Promote Candidate to Select"
          >
            <CheckCircle2 size={13} />
            <span>Make Select</span>
          </button>
        </div>

        <div className="toolbar-divider" />

        <div className="toolbar-group">
          <button
            type="button"
            data-testid="btn-compare-prev"
            className="toolbar-icon-btn"
            disabled={!canNavigateCandidates}
            onClick={() => cycleCompareCandidate(-1)}
            title="Previous Candidate (←)"
            aria-label="Previous Candidate"
          >
            <ChevronLeft size={14} />
          </button>
          <span className="compare-counter tabular-nums">
            {candidateIdx >= 0
              ? `Candidate ${candidateIdx + 1} / ${photos.length}`
              : "1 photo"}
          </span>
          <button
            type="button"
            data-testid="btn-compare-next"
            className="toolbar-icon-btn"
            disabled={!canNavigateCandidates}
            onClick={() => cycleCompareCandidate(1)}
            title="Next Candidate (→)"
            aria-label="Next Candidate"
          >
            <ChevronRight size={14} />
          </button>
        </div>

        <div className="toolbar-divider" />

        {compareCandidatePhoto && (
          <div className="toolbar-group">
            <button
              type="button"
              className={`dk-btn dk-btn-ghost dk-btn-sm ${
                compareCandidatePhoto.flag === "pick" ? "is-active-pick" : ""
              }`}
              onClick={() =>
                void setFlag(
                  compareCandidatePhoto.flag === "pick" ? "none" : "pick",
                  compareCandidatePhoto.id
                )
              }
              title="Flag Candidate as Pick (P)"
            >
              <FlagIcon size={12} />
              <span>Pick (P)</span>
            </button>
            <button
              type="button"
              className={`dk-btn dk-btn-ghost dk-btn-sm ${
                compareCandidatePhoto.flag === "reject" ? "is-active-reject" : ""
              }`}
              onClick={() =>
                void setFlag(
                  compareCandidatePhoto.flag === "reject" ? "none" : "reject",
                  compareCandidatePhoto.id
                )
              }
              title="Flag Candidate as Reject (X)"
            >
              <XIcon size={12} />
              <span>Reject (X)</span>
            </button>
          </div>
        )}

        <div className="toolbar-spacer" />

        <button
          type="button"
          className="dk-btn dk-btn-ghost dk-btn-sm"
          onClick={() => setLibraryView("grid")}
          title="Return to Grid View (G)"
        >
          <Grid size={13} />
          <span>Done</span>
        </button>
      </div>
    </div>
  );
};
