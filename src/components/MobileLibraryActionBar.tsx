import React, { useEffect, useRef, useState } from "react";
import {
  Download,
  Flag,
  FolderOpen,
  Grid,
  Info,
  Maximize2,
  SlidersHorizontal,
  Star,
  XCircle,
} from "lucide-react";
import { useCatalog, useUi } from "../store/useDarkKnightStore";
import {
  setMobileMultiSelect,
  useMobileLibraryState,
} from "../services/mobileLibraryState";

export interface MobileLibraryActionBarProps {
  onOpenCatalog: () => void;
  onOpenInspector: () => void;
}

export const MobileLibraryActionBar: React.FC<MobileLibraryActionBarProps> = ({
  onOpenCatalog,
  onOpenInspector,
}) => {
  const { setActiveModule, libraryView, setLibraryView, openExportModal } = useUi();
  const {
    photos,
    selectedPhoto,
    selectedPhotoIds,
    selectPhoto,
    selectAllPhotos,
    setFlag,
    setRating,
  } = useCatalog();
  const { multiSelectMode } = useMobileLibraryState();
  const [ratingPopoverOpen, setRatingPopoverOpen] = useState(false);
  const dockWrapRef = useRef<HTMLDivElement | null>(null);

  // Close rating popover when selection changes or entering multi-select
  useEffect(() => {
    setRatingPopoverOpen(false);
  }, [selectedPhoto?.id, multiSelectMode]);

  // Dismiss rating popover on outside tap or Escape
  useEffect(() => {
    if (!ratingPopoverOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (dockWrapRef.current && !dockWrapRef.current.contains(e.target as Node)) {
        setRatingPopoverOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setRatingPopoverOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [ratingPopoverOpen]);

  const toggleFlag = (target: "pick" | "reject") => {
    if (!selectedPhoto) return;
    void setFlag(selectedPhoto.flag === target ? "none" : target, selectedPhoto.id);
  };

  const applyBatchFlag = async (target: "pick" | "reject") => {
    const ids =
      selectedPhotoIds.length > 0
        ? selectedPhotoIds
        : selectedPhoto
          ? [selectedPhoto.id]
          : [];
    for (const id of ids) {
      await setFlag(target, id);
    }
  };

  if (multiSelectMode) {
    const count = selectedPhotoIds.length;
    const allSelected = photos.length > 0 && count >= photos.length;
    return (
      <div
        className="mobile-cull-bar is-batch-mode"
        data-testid="mobile-library-action-bar"
        role="toolbar"
        aria-label="Mobile Batch Actions"
      >
        <button
          type="button"
          className="mobile-batch-pill"
          data-testid="btn-mobile-batch-select-all"
          onClick={() => (allSelected ? selectPhoto(null) : selectAllPhotos())}
        >
          {allSelected ? "None" : "All"}
        </button>

        <span
          className="mobile-batch-count tabular-nums"
          data-testid="mobile-batch-count"
        >
          {count} selected
        </span>

        <div className="mobile-cull-group">
          <button
            type="button"
            className="mobile-cull-btn"
            data-testid="btn-mobile-batch-pick"
            disabled={count === 0}
            onClick={() => void applyBatchFlag("pick")}
            aria-label="Flag selected as Pick"
          >
            <Flag size={16} />
          </button>
          <button
            type="button"
            className="mobile-cull-btn"
            data-testid="btn-mobile-batch-reject"
            disabled={count === 0}
            onClick={() => void applyBatchFlag("reject")}
            aria-label="Flag selected as Reject"
          >
            <XCircle size={16} />
          </button>
        </div>

        <button
          type="button"
          className="dk-btn dk-btn-primary mobile-cull-develop-btn"
          data-testid="btn-mobile-batch-export"
          disabled={count === 0}
          onClick={() => {
            setMobileMultiSelect(false);
            openExportModal();
          }}
        >
          <Download size={14} />
          <span>Export{count > 0 ? ` (${count})` : ""}</span>
        </button>
      </div>
    );
  }

  const currentRating = selectedPhoto?.rating ?? 0;

  return (
    <div ref={dockWrapRef} className="mobile-cull-dock-wrap">
      {ratingPopoverOpen && selectedPhoto && (
        <div
          className="mobile-rating-popover"
          data-testid="mobile-rating-popover"
          role="group"
          aria-label="Choose Star Rating"
        >
          <button
            type="button"
            className={`mobile-rating-pop-btn ${currentRating === 0 ? "is-active" : ""}`}
            data-testid="mobile-rate-0"
            onClick={() => {
              void setRating(0, selectedPhoto.id);
              setRatingPopoverOpen(false);
            }}
            aria-label="Clear star rating"
          >
            0
          </button>
          {[1, 2, 3, 4, 5].map((star) => {
            const active = currentRating >= star;
            return (
              <button
                key={star}
                type="button"
                data-testid={`mobile-rate-${star}`}
                className={`mobile-rating-pop-btn ${active ? "is-filled" : ""}`}
                onClick={() => {
                  void setRating(currentRating === star ? 0 : star, selectedPhoto.id);
                  setRatingPopoverOpen(false);
                }}
                aria-label={`Rate ${star} star${star === 1 ? "" : "s"}`}
              >
                <Star size={18} fill={active ? "currentColor" : "none"} />
              </button>
            );
          })}
        </div>
      )}

      <div
        className="mobile-cull-bar"
        data-testid="mobile-library-action-bar"
        role="toolbar"
        aria-label="Mobile Library Actions"
      >
        <button
          type="button"
          className="mobile-cull-btn"
          data-testid="btn-mobile-open-catalog"
          onClick={onOpenCatalog}
          aria-label="Open Catalog & Collections"
          title="Catalog & Collections"
        >
          <FolderOpen size={17} />
        </button>

        <div className="mobile-cull-group">
          <button
            type="button"
            className={`mobile-cull-btn ${selectedPhoto?.flag === "pick" ? "is-pick" : ""}`}
            data-testid="btn-mobile-flag-pick"
            disabled={!selectedPhoto}
            onClick={() => toggleFlag("pick")}
            aria-label="Flag as Pick"
            aria-pressed={selectedPhoto?.flag === "pick"}
          >
            <Flag size={16} />
          </button>
          <button
            type="button"
            className={`mobile-cull-btn ${selectedPhoto?.flag === "reject" ? "is-reject" : ""}`}
            data-testid="btn-mobile-flag-reject"
            disabled={!selectedPhoto}
            onClick={() => toggleFlag("reject")}
            aria-label="Flag as Reject"
            aria-pressed={selectedPhoto?.flag === "reject"}
          >
            <XCircle size={16} />
          </button>

          <button
            type="button"
            className={`mobile-cull-rating-trigger ${
              ratingPopoverOpen || currentRating > 0 ? "is-filled" : ""
            }`}
            data-testid="btn-mobile-rating-trigger"
            disabled={!selectedPhoto}
            aria-expanded={ratingPopoverOpen}
            aria-label={`Star rating: ${currentRating} of 5`}
            onClick={() => setRatingPopoverOpen((prev) => !prev)}
          >
            <Star size={15} fill={currentRating > 0 ? "currentColor" : "none"} />
            <span className="tabular-nums">{currentRating}</span>
          </button>

          <button
            type="button"
            className={`mobile-cull-btn ${libraryView === "loupe" ? "is-pick" : ""}`}
            data-testid="btn-mobile-toggle-loupe"
            disabled={!selectedPhoto && libraryView === "grid"}
            onClick={() =>
              setLibraryView(libraryView === "loupe" ? "grid" : "loupe")
            }
            aria-label={libraryView === "loupe" ? "Return to Grid" : "Inspect in Loupe"}
            title={libraryView === "loupe" ? "Grid View" : "Loupe View"}
          >
            {libraryView === "loupe" ? <Grid size={16} /> : <Maximize2 size={16} />}
          </button>
        </div>

        <button
          type="button"
          className="mobile-cull-btn"
          data-testid="btn-mobile-open-inspector"
          onClick={onOpenInspector}
          aria-label="Open Photo Info"
          title="Photo Info & EXIF"
        >
          <Info size={17} />
        </button>

        <button
          type="button"
          className="dk-btn dk-btn-primary mobile-cull-develop-btn"
          data-testid="btn-mobile-edit-develop"
          disabled={!selectedPhoto}
          onClick={() => setActiveModule("develop")}
        >
          <SlidersHorizontal size={14} />
          <span>Edit</span>
        </button>
      </div>
    </div>
  );
};
