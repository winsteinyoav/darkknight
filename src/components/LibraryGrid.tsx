import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FolderPlus, Upload } from "lucide-react";
import type { PhotoRecord } from "../types/darkknight";
import type { PhotoWithStack } from "../store/storeTypes";
import { useCatalog, useUi } from "../store/useDarkKnightStore";
import { useCloudPublish } from "../store/CloudPublishContext";
import { useViewportMode } from "../hooks/useViewportMode";
import { useMobileLibraryState } from "../services/mobileLibraryState";
import { MobileLibraryEmptyState } from "./MobileLibraryEmptyState";
import { PhotoGridCard } from "./PhotoGridCard";

interface GridDisplayItem {
  photo: PhotoRecord;
  stackId: string | null;
  stackCount: number;
  stackPosition: number;
  isStackHero: boolean;
  isStackExpanded: boolean;
}

export function buildStackedGridItems(
  photos: readonly PhotoRecord[],
  expandedStackIds: ReadonlySet<string>
): GridDisplayItem[] {
  const stackGroups = new Map<string, PhotoRecord[]>();
  for (const p of photos) {
    const sid = (p as PhotoWithStack).stackId;
    if (!sid) continue;
    const list = stackGroups.get(sid);
    if (list) list.push(p);
    else stackGroups.set(sid, [p]);
  }
  for (const members of stackGroups.values()) {
    members.sort(
      (a, b) =>
        ((a as PhotoWithStack).stackOrder ?? 0) -
        ((b as PhotoWithStack).stackOrder ?? 0)
    );
  }

  const emittedStacks = new Set<string>();
  const items: GridDisplayItem[] = [];
  for (const p of photos) {
    const sid = (p as PhotoWithStack).stackId ?? null;
    const members = sid ? stackGroups.get(sid) : undefined;
    if (!sid || !members || members.length < 2) {
      items.push({
        photo: p,
        stackId: null,
        stackCount: 0,
        stackPosition: 0,
        isStackHero: false,
        isStackExpanded: false,
      });
      continue;
    }
    if (emittedStacks.has(sid)) continue;
    emittedStacks.add(sid);
    const expanded = expandedStackIds.has(sid);
    if (!expanded) {
      items.push({
        photo: members[0],
        stackId: sid,
        stackCount: members.length,
        stackPosition: 1,
        isStackHero: true,
        isStackExpanded: false,
      });
    } else {
      members.forEach((m, idx) => {
        items.push({
          photo: m,
          stackId: sid,
          stackCount: members.length,
          stackPosition: idx + 1,
          isStackHero: idx === 0,
          isStackExpanded: true,
        });
      });
    }
  }
  return items;
}

export const LIBRARY_VIRTUAL_THRESHOLD = 60;
const GRID_GAP = 12;
const CARD_CHROME_HEIGHT = 56;
const OVERSCAN_ROWS = 2;
const MAX_VIRTUAL_CARDS = 80;
const DEFAULT_CONTAINER_WIDTH = 1040;
const DEFAULT_VIEWPORT_HEIGHT = 720;

export interface GridVirtualWindow {
  virtualized: boolean;
  cols: number;
  rowHeight: number;
  startRow: number;
  endRow: number;
  startIndex: number;
  endIndex: number;
  topSpacerHeight: number;
  bottomSpacerHeight: number;
}

export function computeGridVirtualWindow(params: {
  totalPhotos: number;
  containerWidth: number;
  viewportHeight: number;
  scrollTop: number;
  thumbSize: number;
  fixedCols?: number;
  gridGap?: number;
  overscanRows?: number;
  maxRenderedCards?: number;
}): GridVirtualWindow {
  const {
    totalPhotos,
    containerWidth,
    viewportHeight,
    scrollTop,
    thumbSize,
    fixedCols,
    gridGap = GRID_GAP,
    overscanRows = OVERSCAN_ROWS,
    maxRenderedCards = MAX_VIRTUAL_CARDS,
  } = params;

  const effectiveWidth =
    containerWidth > 0 ? containerWidth : DEFAULT_CONTAINER_WIDTH;
  const effectiveHeight =
    viewportHeight > 0 ? viewportHeight : DEFAULT_VIEWPORT_HEIGHT;
  const safeThumbSize = Math.max(fixedCols ? 64 : 80, thumbSize);

  const cols = fixedCols
    ? Math.max(1, Math.floor(fixedCols))
    : Math.max(
        1,
        Math.floor((effectiveWidth + gridGap) / (safeThumbSize + gridGap))
      );
  const cardWidth = fixedCols
    ? Math.max(64, (effectiveWidth - gridGap * (cols - 1)) / cols)
    : Math.max(safeThumbSize, (effectiveWidth - gridGap * (cols - 1)) / cols);
  const rowHeight = Math.max(
    110,
    Math.ceil(cardWidth * 0.75 + CARD_CHROME_HEIGHT + gridGap)
  );
  const totalRows = Math.ceil(totalPhotos / cols);

  if (totalPhotos <= LIBRARY_VIRTUAL_THRESHOLD) {
    return {
      virtualized: false,
      cols,
      rowHeight,
      startRow: 0,
      endRow: Math.max(0, totalRows - 1),
      startIndex: 0,
      endIndex: totalPhotos,
      topSpacerHeight: 0,
      bottomSpacerHeight: 0,
    };
  }

  const clampedScrollTop = Math.max(0, scrollTop);
  const firstVisibleRow = Math.min(
    Math.max(0, totalRows - 1),
    Math.floor(clampedScrollTop / rowHeight)
  );
  const visibleRows = Math.max(1, Math.ceil(effectiveHeight / rowHeight));
  const maxRowsAllowed = Math.max(1, Math.floor(maxRenderedCards / cols));

  let startRow = Math.max(0, firstVisibleRow - overscanRows);
  let endRow = Math.min(
    totalRows - 1,
    firstVisibleRow + visibleRows + overscanRows
  );

  if (endRow - startRow + 1 > maxRowsAllowed) {
    const extraRows = Math.max(0, maxRowsAllowed - visibleRows);
    const padBefore = Math.floor(extraRows / 2);
    startRow = Math.max(0, firstVisibleRow - padBefore);
    endRow = Math.min(totalRows - 1, startRow + maxRowsAllowed - 1);
    startRow = Math.max(0, endRow - maxRowsAllowed + 1);
  }

  const startIndex = startRow * cols;
  const endIndex = Math.min(totalPhotos, (endRow + 1) * cols);
  const topSpacerHeight = startRow * rowHeight;
  const bottomSpacerHeight = Math.max(0, (totalRows - 1 - endRow) * rowHeight);

  return {
    virtualized: true,
    cols,
    rowHeight,
    startRow,
    endRow,
    startIndex,
    endIndex,
    topSpacerHeight,
    bottomSpacerHeight,
  };
}

export const LibraryGrid: React.FC = () => {
  const { thumbSize, isDesktop, setGridColumnCount, setLibraryView } = useUi();
  const { publishStatesById } = useCloudPublish();
  const {
    isLoading,
    allPhotos,
    photos,
    selectedPhotoId,
    selectedPhotoIds,
    expandedStackIds,
    hasActiveFilters,
    clearFilters,
    importFolderFlow,
    importBrowserFiles,
    loadDemoGallery,
    ensureThumbnail,
    selectPhoto,
    setRating,
    toggleStackExpanded,
    promoteToTopOfStack,
  } = useCatalog();

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const gridRef = useRef<HTMLDivElement | null>(null);
  const dragDepthRef = useRef<number>(0);

  const [viewport, setViewport] = useState<{ width: number; height: number }>({
    width: DEFAULT_CONTAINER_WIDTH,
    height: DEFAULT_VIEWPORT_HEIGHT,
  });
  const [scrollTop, setScrollTop] = useState<number>(0);
  const [isDragOver, setIsDragOver] = useState<boolean>(false);

  const handleDragEnter = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    const types = e.dataTransfer?.types;
    if (types && types.length > 0 && !Array.from(types).includes("Files")) {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current += 1;
    setIsDragOver(true);
  }, []);

  const handleDragOver = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    const types = e.dataTransfer?.types;
    if (types && types.length > 0 && !Array.from(types).includes("Files")) {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    if (e.dataTransfer) {
      e.dataTransfer.dropEffect = "copy";
    }
    setIsDragOver(true);
  }, []);

  const handleDragLeave = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsDragOver(false);
    }
  }, []);

  const handleDrop = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
      e.preventDefault();
      e.stopPropagation();
      dragDepthRef.current = 0;
      setIsDragOver(false);
      const files = e.dataTransfer?.files;
      if (files && files.length > 0) {
        void importBrowserFiles(files);
      }
    },
    [importBrowserFiles]
  );

  const dropzoneOverlay = isDragOver ? (
    <div
      className="library-dropzone-overlay"
      data-testid="dropzone-overlay"
      aria-live="polite"
    >
      <div className="library-dropzone-card">
        <Upload size={28} className="library-dropzone-icon" />
        <div className="library-dropzone-title">
          Drop Canon .CR3, RAW, or JPEG/PNG photos to import
        </div>
        <div className="library-dropzone-subtitle">
          Extracts Canon EXIF &amp; embedded preview locally · Non-destructive
        </div>
      </div>
    </div>
  ) : null;

  const selectedSet = useMemo(
    () => new Set(selectedPhotoIds),
    [selectedPhotoIds]
  );

  const handleScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
    setScrollTop(e.currentTarget.scrollTop);
  }, []);

  const { isMobile } = useViewportMode();
  const { multiSelectMode, gridCols, sortMode } = useMobileLibraryState();
  const effectiveThumbSize = useMemo(() => {
    if (!isMobile) return thumbSize;
    const width = viewport.width > 0 ? viewport.width : 375;
    const cols = gridCols;
    return Math.max(76, Math.floor((width - 8 * (cols - 1)) / cols));
  }, [gridCols, isMobile, thumbSize, viewport.width]);

  useEffect(() => {
    const scrollEl = scrollRef.current;
    const gridEl = gridRef.current;
    if (!scrollEl && !gridEl) return;
    const gap = isMobile ? 8 : GRID_GAP;

    const measure = () => {
      const gridWidth = gridEl?.clientWidth ?? 0;
      const scrollWidth = scrollEl ? Math.max(0, scrollEl.clientWidth - (isMobile ? 16 : 28)) : 0;
      const measuredWidth = gridWidth > 0 ? gridWidth : scrollWidth;
      const measuredHeight = scrollEl?.clientHeight ?? 0;

      const nextWidth =
        measuredWidth > 0 ? measuredWidth : DEFAULT_CONTAINER_WIDTH;
      const nextHeight =
        measuredHeight > 0 ? measuredHeight : DEFAULT_VIEWPORT_HEIGHT;

      setViewport((prev) =>
        prev.width === nextWidth && prev.height === nextHeight
          ? prev
          : { width: nextWidth, height: nextHeight }
      );

      if (measuredWidth > 0) {
        const cols = isMobile
          ? gridCols
          : Math.max(
              1,
              Math.floor((measuredWidth + gap) / (effectiveThumbSize + gap))
            );
        setGridColumnCount(cols);
      }
    };

    measure();
    const ro =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    if (scrollEl) ro?.observe(scrollEl);
    if (gridEl && gridEl !== scrollEl) ro?.observe(gridEl);
    return () => ro?.disconnect();
  }, [effectiveThumbSize, gridCols, isMobile, setGridColumnCount, photos.length]);

  const orderedPhotos = useMemo(() => {
    if (!isMobile || sortMode === "default") return photos;
    const copy = [...photos];
    if (sortMode === "newest") {
      copy.sort((a, b) =>
        (b.capturedAt || b.importedAt || "").localeCompare(
          a.capturedAt || a.importedAt || ""
        )
      );
    } else if (sortMode === "rating") {
      copy.sort((a, b) => b.rating - a.rating || a.fileName.localeCompare(b.fileName));
    } else if (sortMode === "name") {
      copy.sort((a, b) => a.fileName.localeCompare(b.fileName));
    }
    return copy;
  }, [isMobile, photos, sortMode]);

  const displayItems = useMemo(
    () => buildStackedGridItems(orderedPhotos, expandedStackIds),
    [orderedPhotos, expandedStackIds]
  );

  const virtualWindow = useMemo(
    () =>
      computeGridVirtualWindow({
        totalPhotos: displayItems.length,
        containerWidth: viewport.width,
        viewportHeight: viewport.height,
        scrollTop,
        thumbSize: effectiveThumbSize,
        fixedCols: isMobile ? gridCols : undefined,
        gridGap: isMobile ? 8 : GRID_GAP,
      }),
    [
      displayItems.length,
      viewport.width,
      viewport.height,
      scrollTop,
      effectiveThumbSize,
      isMobile,
      gridCols,
    ]
  );

  useEffect(() => {
    if (!virtualWindow.virtualized || !selectedPhotoId) return;
    const scrollEl = scrollRef.current;
    if (!scrollEl) return;

    const selIdx = displayItems.findIndex((item) => item.photo.id === selectedPhotoId);
    if (selIdx === -1) return;

    const selRow = Math.floor(selIdx / virtualWindow.cols);
    const rowTop = selRow * virtualWindow.rowHeight;
    const rowBottom = rowTop + virtualWindow.rowHeight;
    const curTop = scrollEl.scrollTop;
    const viewH = scrollEl.clientHeight || viewport.height;

    if (rowTop < curTop) {
      scrollEl.scrollTop = rowTop;
      setScrollTop(rowTop);
    } else if (rowBottom > curTop + viewH) {
      const nextTop = Math.max(0, rowBottom - viewH);
      scrollEl.scrollTop = nextTop;
      setScrollTop(nextTop);
    }
  }, [
    selectedPhotoId,
    displayItems,
    virtualWindow.virtualized,
    virtualWindow.cols,
    virtualWindow.rowHeight,
    viewport.height,
  ]);

  const visibleItems = useMemo(
    () =>
      virtualWindow.virtualized
        ? displayItems.slice(virtualWindow.startIndex, virtualWindow.endIndex)
        : displayItems,
    [
      displayItems,
      virtualWindow.virtualized,
      virtualWindow.startIndex,
      virtualWindow.endIndex,
    ]
  );

  if (isLoading) {
    return (
      <div
        className="workspace-empty"
        data-testid="library-grid"
        data-total-photos="0"
        data-rendered-cards="0"
      >
        <p className="empty-subtitle">Loading catalog...</p>
      </div>
    );
  }

  if (allPhotos.length === 0) {
    const triggerImport = () => {
      if (!isDesktop) {
        const input = document.querySelector<HTMLInputElement>(
          '[data-testid="browser-file-input"]'
        );
        if (input) {
          input.click();
          return;
        }
      }
      void importFolderFlow();
    };

    return (
      <div
        className={`workspace-empty library-drop-target ${isDragOver ? "is-drag-over" : ""}`}
        data-testid="library-grid"
        data-total-photos="0"
        data-rendered-cards="0"
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        {dropzoneOverlay}
        {isMobile ? (
          <MobileLibraryEmptyState
            onImportPhotos={triggerImport}
            onLoadDemo={!isDesktop ? () => void loadDemoGallery() : undefined}
          />
        ) : (
          <div className="empty-card">
            <h2 className="empty-title">DarkKnight</h2>
            <p className="empty-subtitle">
              Import a folder or drop RAW, HEIC, and JPEG photographs here to
              begin non-destructive culling and Develop editing.
            </p>
            <div className="empty-actions">
              <button
                type="button"
                className="dk-btn dk-btn-primary"
                onClick={triggerImport}
              >
                <FolderPlus size={15} />
                <span>{isDesktop ? "Import Folder" : "Import Photos"}</span>
              </button>
            </div>
          </div>
        )}
      </div>
    );
  }

  if (photos.length === 0 && hasActiveFilters) {
    return (
      <div
        className={`workspace-empty library-drop-target ${isDragOver ? "is-drag-over" : ""}`}
        data-testid="library-grid"
        data-total-photos="0"
        data-rendered-cards="0"
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        {dropzoneOverlay}
        <div className="empty-card">
          <h3 className="empty-title">No photos match the current filters</h3>
          <p className="empty-subtitle">
            Try loosening your flag, star rating, color label, or search criteria.
          </p>
          <button
            type="button"
            className="dk-btn dk-btn-secondary"
            onClick={clearFilters}
          >
            Clear Filters
          </button>
        </div>
      </div>
    );
  }

  return (
    <div
      ref={scrollRef}
      className={`library-grid-scroll library-drop-target ${isDragOver ? "is-drag-over" : ""}`}
      onScroll={virtualWindow.virtualized ? handleScroll : undefined}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {dropzoneOverlay}
      {virtualWindow.virtualized && virtualWindow.topSpacerHeight > 0 && (
        <div
          style={{ height: `${virtualWindow.topSpacerHeight}px` }}
          aria-hidden="true"
        />
      )}
      <div
        ref={gridRef}
        data-testid="library-grid"
        data-total-photos={String(photos.length)}
        data-rendered-cards={String(visibleItems.length)}
        data-virtualized={virtualWindow.virtualized ? "true" : "false"}
        className="library-grid"
        style={{
          gridTemplateColumns: isMobile
            ? `repeat(${gridCols}, minmax(0, 1fr))`
            : virtualWindow.virtualized
              ? `repeat(${virtualWindow.cols}, minmax(0, 1fr))`
              : `repeat(auto-fill, minmax(${effectiveThumbSize}px, 1fr))`,
        }}
      >
        {visibleItems.map((item) => (
          <PhotoGridCard
            key={item.photo.id}
            photo={item.photo}
            isSelected={selectedSet.has(item.photo.id) || item.photo.id === selectedPhotoId}
            isPrimarySelected={item.photo.id === selectedPhotoId}
            isMobile={isMobile}
            multiSelectMode={isMobile && multiSelectMode}
            ensureThumbnail={ensureThumbnail}
            selectPhoto={selectPhoto}
            setLibraryView={setLibraryView}
            setRating={setRating}
            stackId={item.stackId}
            stackCount={item.stackCount}
            stackPosition={item.stackPosition}
            isStackHero={item.isStackHero}
            isStackExpanded={item.isStackExpanded}
            onToggleStackExpanded={toggleStackExpanded}
            onPromoteToTopOfStack={(id) => void promoteToTopOfStack(id)}
            publishStatus={
              publishStatesById[item.photo.id]
                ? publishStatesById[item.photo.id].isModified
                  ? "modified"
                  : "published"
                : null
            }
          />
        ))}
      </div>
      {virtualWindow.virtualized && virtualWindow.bottomSpacerHeight > 0 && (
        <div
          style={{ height: `${virtualWindow.bottomSpacerHeight}px` }}
          aria-hidden="true"
        />
      )}
    </div>
  );
};
