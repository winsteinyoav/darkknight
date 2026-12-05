import React from "react";
import { Flag, FolderOpen, Info, SlidersHorizontal, Star, XCircle } from "lucide-react";
import { useCatalog, useUi } from "../store/useDarkKnightStore";

export interface MobileLibraryActionBarProps {
  onOpenCatalog: () => void;
  onOpenInspector: () => void;
}

export const MobileLibraryActionBar: React.FC<MobileLibraryActionBarProps> = ({
  onOpenCatalog,
  onOpenInspector,
}) => {
  const { setActiveModule } = useUi();
  const { selectedPhoto, setFlag, setRating } = useCatalog();

  const toggleFlag = (target: "pick" | "reject") => {
    if (!selectedPhoto) return;
    void setFlag(selectedPhoto.flag === target ? "none" : target, selectedPhoto.id);
  };

  return (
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
        <FolderOpen size={16} />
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
          <Flag size={15} />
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
          <XCircle size={15} />
        </button>

        <div className="mobile-cull-stars" role="group" aria-label="Star Rating">
          {[1, 2, 3, 4, 5].map((star) => {
            const active = (selectedPhoto?.rating ?? 0) >= star;
            return (
              <button
                key={star}
                type="button"
                className={`mobile-cull-star-btn ${active ? "is-filled" : ""}`}
                disabled={!selectedPhoto}
                onClick={() => {
                  if (!selectedPhoto) return;
                  void setRating(
                    selectedPhoto.rating === star ? 0 : star,
                    selectedPhoto.id
                  );
                }}
                aria-label={`Rate ${star} star${star === 1 ? "" : "s"}`}
              >
                <Star size={14} fill={active ? "currentColor" : "none"} />
              </button>
            );
          })}
        </div>
      </div>

      <button
        type="button"
        className="mobile-cull-btn"
        data-testid="btn-mobile-open-inspector"
        onClick={onOpenInspector}
        aria-label="Open Photo Info"
        title="Photo Info & EXIF"
      >
        <Info size={16} />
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
  );
};
