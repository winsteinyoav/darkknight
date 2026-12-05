import React, { useState } from "react";
import {
  ArrowUpDown,
  CheckSquare,
  LayoutGrid,
  Search,
  SlidersHorizontal,
  Star,
  X,
} from "lucide-react";
import {
  COLOR_LABELS,
  ColorLabel,
  Flag,
  ListPhotosFilter,
} from "../types/darkknight";
import { useCatalog } from "../store/CatalogContext";
import { useUi } from "../store/UiContext";
import {
  cycleMobileGridCols,
  cycleMobileSortMode,
  setMobileMultiSelect,
  toggleMobileMultiSelect,
  useMobileLibraryState,
} from "../services/mobileLibraryState";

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

const SORT_LABELS: Record<string, string> = {
  default: "Order",
  newest: "Newest",
  rating: "Top ★",
  name: "A–Z",
};

export interface MobileLibraryFilterBarProps {
  searchText: string;
  onSearchChange: (val: string) => void;
  onClearAll: () => void;
  showClearBtn: boolean;
  activeFacetCount: number;
}

export const MobileLibraryFilterBar: React.FC<MobileLibraryFilterBarProps> = ({
  searchText,
  onSearchChange,
  onClearAll,
  showClearBtn,
  activeFacetCount,
}) => {
  const { filters, setFilters, selectedPhoto, selectPhoto } = useCatalog();
  const { libraryView, setLibraryView } = useUi();
  const { multiSelectMode, gridCols, sortMode } = useMobileLibraryState();
  const [searchOpen, setSearchOpen] = useState(Boolean(searchText));
  const [trayOpen, setTrayOpen] = useState(false);

  const activeFlag = filters.flag ?? "all";
  const activeRating = filters.minRating ?? 0;
  const activeColor = filters.colorLabel ?? "all";

  const activeFilterCount =
    (activeFlag !== "all" ? 1 : 0) +
    (activeRating > 0 ? 1 : 0) +
    (activeColor !== "all" ? 1 : 0) +
    activeFacetCount;

  const updateFilter = (patch: Partial<ListPhotosFilter>) => setFilters(patch);

  return (
    <div
      className="mobile-filter-shell"
      data-testid="filter-bar"
      role="region"
      aria-label="Mobile Library Filters"
    >
      <div className="mobile-filter-bar">
        {searchOpen ? (
          <div className="mobile-filter-search-wrap">
            <Search size={14} className="mobile-filter-search-icon" />
            <input
              type="search"
              data-testid="filter-search-input"
              className="mobile-filter-search-input"
              placeholder="Search photos, camera, lens..."
              value={searchText}
              onChange={(e) => onSearchChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  onSearchChange("");
                  setSearchOpen(false);
                }
              }}
              aria-label="Search photos"
              autoFocus
            />
            <button
              type="button"
              className="mobile-filter-icon-btn"
              onClick={() => {
                onSearchChange("");
                setSearchOpen(false);
              }}
              aria-label="Close search"
            >
              <X size={15} />
            </button>
          </div>
        ) : (
          <>
            <button
              type="button"
              data-testid="btn-mobile-search"
              className={`mobile-filter-pill ${searchText ? "is-active" : ""}`}
              onClick={() => setSearchOpen(true)}
              aria-label="Search photos"
            >
              <Search size={14} />
            </button>

            <button
              type="button"
              data-testid="btn-mobile-filters-toggle"
              className={`mobile-filter-pill ${
                trayOpen || activeFilterCount > 0 ? "is-active" : ""
              }`}
              aria-expanded={trayOpen}
              onClick={() => setTrayOpen((prev) => !prev)}
            >
              <SlidersHorizontal size={14} />
              <span>Filter</span>
              {activeFilterCount > 0 && (
                <span className="mobile-filter-badge tabular-nums">
                  {activeFilterCount}
                </span>
              )}
            </button>

            <button
              type="button"
              data-testid="btn-mobile-sort"
              className={`mobile-filter-pill ${sortMode !== "default" ? "is-active" : ""}`}
              onClick={cycleMobileSortMode}
              aria-label={`Sort order: ${SORT_LABELS[sortMode]}`}
            >
              <ArrowUpDown size={13} />
              <span>{SORT_LABELS[sortMode]}</span>
            </button>

            <button
              type="button"
              data-testid="btn-mobile-grid-density"
              className="mobile-filter-pill tabular-nums"
              onClick={cycleMobileGridCols}
              aria-label={`Grid columns: ${gridCols}`}
            >
              <LayoutGrid size={13} />
              <span>{gridCols}×</span>
            </button>

            <button
              type="button"
              data-testid="btn-mobile-multi-select"
              className={`mobile-filter-pill mobile-filter-select-btn ${
                multiSelectMode ? "is-active" : ""
              }`}
              aria-pressed={multiSelectMode}
              onClick={() => {
                if (multiSelectMode) {
                  if (selectedPhoto) selectPhoto(selectedPhoto.id);
                  setMobileMultiSelect(false);
                } else {
                  if (libraryView !== "grid") setLibraryView("grid");
                  toggleMobileMultiSelect();
                }
              }}
            >
              <CheckSquare size={13} />
              <span>{multiSelectMode ? "Done" : "Select"}</span>
            </button>
          </>
        )}
      </div>

      {trayOpen && (
        <div
          className="mobile-filter-tray"
          data-testid="mobile-filter-tray"
        >
          <div className="mobile-filter-tray-row">
            {FLAG_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                data-testid={opt.testId}
                className={`mobile-tray-chip ${activeFlag === opt.value ? "is-active" : ""}`}
                onClick={() => updateFilter({ flag: opt.value })}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <div className="mobile-filter-tray-row">
            <div className="mobile-tray-stars" role="group" aria-label="Minimum rating">
              {[1, 2, 3, 4, 5].map((star) => (
                <button
                  key={star}
                  type="button"
                  data-testid={`filter-min-rating-${star}`}
                  className={`mobile-tray-star ${activeRating >= star ? "is-active" : ""}`}
                  onClick={() =>
                    updateFilter({ minRating: activeRating === star ? 0 : star })
                  }
                  aria-label={`Minimum ${star} stars`}
                >
                  <Star size={14} fill={activeRating >= star ? "currentColor" : "none"} />
                </button>
              ))}
            </div>

            <div className="mobile-tray-colors" role="group" aria-label="Color label">
              {COLOR_LABELS.map((c) => (
                <button
                  key={c.key}
                  type="button"
                  data-testid={`filter-color-${c.key}`}
                  className={`mobile-tray-color ${activeColor === c.key ? "is-active" : ""}`}
                  style={{ backgroundColor: c.hex }}
                  aria-label={`Filter ${c.label}`}
                  onClick={() =>
                    updateFilter({
                      colorLabel:
                        activeColor === c.key ? "all" : (c.key as ColorLabel),
                    })
                  }
                />
              ))}
            </div>

            {showClearBtn && (
              <button
                type="button"
                data-testid="filter-clear-all"
                className="mobile-tray-chip is-clear"
                onClick={() => {
                  onClearAll();
                  setMobileMultiSelect(false);
                }}
              >
                Clear
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
