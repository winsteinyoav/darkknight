import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  Columns2,
  FastForward,
  Flag as FlagIcon,
  Grid,
  Layers,
  LayoutGrid,
  Maximize2,
  Search,
  SlidersHorizontal,
  Sparkles,
  Star,
  Sun,
  X,
} from "lucide-react";
import {
  COLOR_LABELS,
  ColorLabel,
  Flag,
  ListPhotosFilter,
} from "../types/darkknight";
import { useCatalog } from "../store/CatalogContext";
import type { PhotoWithStack } from "../store/storeTypes";
import { useUi } from "../store/UiContext";
import {
  D14ListPhotosFilter,
  hasMetadataFacetFilter,
} from "../store/catalogMetadataFacets";
import { MetadataFacetStrip } from "./MetadataFacetStrip";
import { useViewportMode } from "../hooks/useViewportMode";
import { MobileLibraryFilterBar } from "./MobileLibraryFilterBar";

const FLAG_OPTIONS: ReadonlyArray<{
  value: Flag | "all";
  label: string;
  testId: string;
}> = [
  { value: "all", label: "All", testId: "filter-flag-all" },
  { value: "pick", label: "Picked", testId: "filter-flag-pick" },
  { value: "none", label: "Unflagged", testId: "filter-flag-none" },
  { value: "reject", label: "Rejected", testId: "filter-flag-reject" },
];

export const FilterBar: React.FC = React.memo(() => {
  const {
    allPhotos,
    photos,
    selectedPhoto,
    selectedPhotoIds,
    filters,
    hasActiveFilters,
    setFilters,
    clearFilters,
    enterCompareView,
    enterSurveyView,
    toggleStackSelected,
    autoStackByCaptureTime,
    mergeHdrSelected,
  } = useCatalog();

  const {
    thumbSize,
    libraryView,
    autoAdvance,
    setThumbSize,
    setLibraryView,
    toggleAutoAdvance,
  } = useUi();

  const [facetsOpen, setFacetsOpen] = useState(false);
  const [isMergingHdr, setIsMergingHdr] = useState(false);
  const [searchText, setSearchText] = useState(filters.searchQuery ?? "");
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Sync local search text when Clear Filters is pressed
  useEffect(() => {
    setSearchText(filters.searchQuery ?? "");
  }, [filters.searchQuery]);

  const handleSearchChange = (value: string) => {
    setSearchText(value);
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => {
      setFilters({ searchQuery: value });
    }, 150);
  };

  useEffect(() => {
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
  }, []);

  const d14Filters = filters as D14ListPhotosFilter;
  const hasFacetFilter = hasMetadataFacetFilter(d14Filters);
  const showClearBtn = hasActiveFilters || hasFacetFilter;

  const activeFacetCount =
    (d14Filters.cameraModel ? 1 : 0) +
    (d14Filters.lens ? 1 : 0) +
    (d14Filters.isoRange ? 1 : 0) +
    (d14Filters.format ? 1 : 0);

  const handleFacetChange = useCallback(
    (patch: Partial<D14ListPhotosFilter>) => {
      setFilters(patch as Partial<ListPhotosFilter>);
    },
    [setFilters]
  );

  const handleClearAll = useCallback(() => {
    setSearchText("");
    clearFilters();
  }, [clearFilters]);

  const handleMergeHdr = useCallback(async () => {
    if (selectedPhotoIds.length < 2 || isMergingHdr) return;
    setIsMergingHdr(true);
    try {
      await mergeHdrSelected();
    } finally {
      setIsMergingHdr(false);
    }
  }, [isMergingHdr, mergeHdrSelected, selectedPhotoIds.length]);

  const { isMobile } = useViewportMode();
  const activeFlag = filters.flag ?? "all";
  const activeRating = filters.minRating ?? 0;
  const activeColor = filters.colorLabel ?? "all";

  if (isMobile) {
    return (
      <MobileLibraryFilterBar
        searchText={searchText}
        onSearchChange={handleSearchChange}
        onClearAll={handleClearAll}
        showClearBtn={showClearBtn}
        activeFacetCount={activeFacetCount}
      />
    );
  }

  const selectedRecords = (() => {
    const ids = selectedPhotoIds.length > 0 ? selectedPhotoIds : selectedPhoto ? [selectedPhoto.id] : [];
    const byId = new Map(allPhotos.map((p) => [p.id, p]));
    return ids.map((id) => byId.get(id)).filter((p): p is PhotoWithStack => Boolean(p));
  })();
  const firstSelectedStackId = selectedRecords[0]?.stackId ?? null;
  const isSelectedStacked = Boolean(
    firstSelectedStackId &&
      selectedRecords.length > 0 &&
      selectedRecords.every((p) => p.stackId === firstSelectedStackId)
  );
  const canToggleStack = selectedRecords.length >= 2 || isSelectedStacked;
  const canMergeHdr = selectedPhotoIds.length >= 2 && !isMergingHdr;

  return (
    <div className="filter-bar-shell">
      <div className="filter-bar">
        <div className="filter-group">
          <span className="filter-group-label" title="Filter by Flag">
            <FlagIcon size={12} />
          </span>
          <div className="pill-group" role="group" aria-label="Flag Filter">
            {FLAG_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                data-testid={opt.testId}
                className={`filter-pill ${activeFlag === opt.value ? "is-active" : ""}`}
                onClick={() => setFilters({ flag: opt.value })}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        <div className="filter-divider" />

        <div className="filter-group" role="group" aria-label="Minimum Rating Filter">
          <span className="filter-group-label">Rating</span>
          <button
            type="button"
            data-testid="filter-rating-0"
            className={`rating-filter-zero ${activeRating === 0 ? "is-active" : ""}`}
            onClick={() => setFilters({ minRating: 0 })}
            title="All ratings"
          >
            Any
          </button>
          <div className="rating-filter-stars">
            {[1, 2, 3, 4, 5].map((star) => (
              <button
                key={star}
                type="button"
                data-testid={`filter-rating-${star}`}
                className={`rating-star-btn ${activeRating >= star ? "is-filled" : ""}`}
                onClick={() =>
                  setFilters({ minRating: activeRating === star ? 0 : star })
                }
                title={`Minimum ${star} star${star > 1 ? "s" : ""}`}
              >
                <Star size={12} fill={activeRating >= star ? "currentColor" : "none"} />
              </button>
            ))}
          </div>
        </div>

        <div className="filter-divider" />

        <div className="filter-group" role="group" aria-label="Color Label Filter">
          <button
            type="button"
            data-testid="filter-color-all"
            className={`filter-pill ${activeColor === "all" ? "is-active" : ""}`}
            onClick={() => setFilters({ colorLabel: "all" })}
            title="All color labels"
          >
            All
          </button>
          {COLOR_LABELS.map((c) => {
            const isSelected = activeColor === c.key;
            return (
              <button
                key={c.key}
                type="button"
                data-testid={`filter-color-${c.key}`}
                className={`color-swatch-btn ${isSelected ? "is-active" : ""}`}
                onClick={() =>
                  setFilters({
                    colorLabel: (isSelected ? "all" : c.key) as ColorLabel | "all",
                  })
                }
                title={`Filter ${c.label}`}
                aria-label={`Filter ${c.label}`}
              >
                <span
                  className="color-swatch-dot"
                  style={{ backgroundColor: c.hex }}
                />
              </button>
            );
          })}
        </div>

        <div className="filter-divider" />

        <button
          type="button"
          data-testid="btn-toggle-metadata-facets"
          className={`metadata-facets-toggle-btn ${
            facetsOpen ? "is-open" : ""
          } ${hasFacetFilter ? "has-active-facets" : ""}`}
          aria-pressed={facetsOpen ? "true" : "false"}
          onClick={() => setFacetsOpen((prev) => !prev)}
          title="Filter by EXIF Metadata (Camera, Lens, ISO, Format)"
        >
          <SlidersHorizontal size={12} />
          <span>Metadata</span>
          {activeFacetCount > 0 && (
            <span className="metadata-facets-badge tabular-nums">
              {activeFacetCount}
            </span>
          )}
        </button>

        <div className="filter-divider" />

        <div className="filter-search-wrap">
          <Search size={12} className="filter-search-icon" />
          <input
            type="text"
            data-testid="filter-search-input"
            className="filter-search-input"
            placeholder="Search filename..."
            value={searchText}
            onChange={(e) => handleSearchChange(e.target.value)}
          />
          {searchText && (
            <button
              type="button"
              className="filter-search-clear"
              onClick={() => {
                setSearchText("");
                setFilters({ searchQuery: "" });
              }}
              aria-label="Clear search"
            >
              <X size={11} />
            </button>
          )}
        </div>

        {showClearBtn && (
          <button
            type="button"
            data-testid="filter-clear"
            className="dk-btn dk-btn-subtle filter-clear-btn"
            onClick={handleClearAll}
          >
            Clear Filters
          </button>
        )}

        <div className="filter-spacer" />

        {selectedPhotoIds.length > 1 && (
          <span
            className="selection-count-pill tabular-nums"
            data-testid="selection-count"
          >
            {selectedPhotoIds.length} selected
          </span>
        )}

        <span className="photo-count tabular-nums" data-testid="photo-count">
          Showing {photos.length} of {allPhotos.length} photos
        </span>

        <div className="filter-divider" />

        <button
          type="button"
          data-testid="btn-stack-toggle"
          className={`stack-action-btn ${isSelectedStacked ? "is-active" : ""}`}
          disabled={!canToggleStack}
          onClick={() => void toggleStackSelected()}
          title={
            isSelectedStacked
              ? "Unstack Selected Photos (Ctrl/Cmd+G)"
              : "Stack Selected Photos (Ctrl/Cmd+G)"
          }
        >
          <Layers size={12} />
          <span>{isSelectedStacked ? "Unstack" : "Stack"}</span>
        </button>

        <button
          type="button"
          data-testid="btn-merge-hdr"
          className="stack-action-btn"
          disabled={!canMergeHdr}
          onClick={() => void handleMergeHdr()}
          title={
            selectedPhotoIds.length >= 2
              ? `Merge ${selectedPhotoIds.length}-shot HDR`
              : "Select 2+ bracketed photos to merge HDR"
          }
        >
          <Sun size={12} />
          <span>{isMergingHdr ? "Merging..." : "Merge HDR"}</span>
        </button>

        <button
          type="button"
          data-testid="btn-auto-stack"
          className="stack-action-btn"
          disabled={allPhotos.length < 2}
          onClick={() => void autoStackByCaptureTime(3)}
          title="Auto-Stack by Capture Burst (<= 3s between frames)"
        >
          <Sparkles size={12} />
          <span>Auto-Stack</span>
        </button>

        <div className="filter-divider" />

        <button
          type="button"
          data-testid="btn-auto-advance"
          className={`auto-advance-btn ${autoAdvance ? "is-active" : ""}`}
          aria-pressed={autoAdvance ? "true" : "false"}
          onClick={toggleAutoAdvance}
          title="Auto-Advance Culling (CapsLock) — jump to next photo after P/X/U or 0–5"
        >
          <FastForward size={12} />
          <span>Auto-Advance</span>
        </button>

        <div className="filter-divider" />

        <div className="thumb-size-control" title="Thumbnail Size">
          <span className="thumb-size-label">Size</span>
          <input
            type="range"
            min={120}
            max={320}
            step={10}
            value={thumbSize}
            onChange={(e) => setThumbSize(Number(e.target.value))}
            className="dk-range dk-range-compact"
            aria-label="Thumbnail Size"
          />
        </div>

        <div className="view-toggle-group" role="group" aria-label="Library View">
          <button
            type="button"
            data-testid="btn-view-grid"
            className={`icon-toggle-btn ${libraryView === "grid" ? "is-active" : ""}`}
            onClick={() => setLibraryView("grid")}
            title="Grid View (G)"
            aria-label="Grid View"
          >
            <Grid size={14} />
          </button>
          <button
            type="button"
            data-testid="btn-view-loupe"
            className={`icon-toggle-btn ${libraryView === "loupe" ? "is-active" : ""}`}
            onClick={() => setLibraryView("loupe")}
            title="Loupe View (E)"
            aria-label="Loupe View"
          >
            <Maximize2 size={14} />
          </button>
          <button
            type="button"
            data-testid="btn-view-compare"
            className={`icon-toggle-btn ${libraryView === "compare" ? "is-active" : ""}`}
            onClick={() => enterCompareView()}
            title="Compare View (C)"
            aria-label="Compare View"
          >
            <Columns2 size={14} />
          </button>
          <button
            type="button"
            data-testid="btn-view-survey"
            className={`icon-toggle-btn ${libraryView === "survey" ? "is-active" : ""}`}
            onClick={() => enterSurveyView()}
            title="Survey View (N)"
            aria-label="Survey View"
          >
            <LayoutGrid size={14} />
          </button>
        </div>
      </div>

      {facetsOpen && (
        <MetadataFacetStrip
          allPhotos={allPhotos}
          filters={d14Filters}
          onChangeFilter={handleFacetChange}
        />
      )}
    </div>
  );
});

FilterBar.displayName = "FilterBar";
