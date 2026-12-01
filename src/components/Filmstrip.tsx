import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Flag as FlagIcon, Pin, RefreshCw, Star, X as XIcon } from "lucide-react";
import {
  COLOR_LABEL_HEX,
  PhotoRecord,
  hasEdits,
  isRawFormat,
} from "../types/darkknight";
import {
  SelectionModifiers,
  useCatalog,
  useMediaCache,
  useUi,
  useViewport,
} from "../store/useDarkKnightStore";
import { usePhotoThumbnail } from "../services/mediaCache";

export const FILMSTRIP_VIRTUAL_THRESHOLD = 60;
const FILMSTRIP_ITEM_STRIDE = 106; // 98px item width + 8px gap
const FILMSTRIP_OVERSCAN = 4;
const DEFAULT_FILMSTRIP_WIDTH = 1200;

export interface FilmstripVirtualWindow {
  virtualized: boolean;
  startIndex: number;
  endIndex: number;
  leftSpacerWidth: number;
  rightSpacerWidth: number;
}

export function computeFilmstripVirtualWindow(params: {
  totalPhotos: number;
  viewportWidth: number;
  scrollLeft: number;
  overscan?: number;
}): FilmstripVirtualWindow {
  const {
    totalPhotos,
    viewportWidth,
    scrollLeft,
    overscan = FILMSTRIP_OVERSCAN,
  } = params;

  if (totalPhotos <= FILMSTRIP_VIRTUAL_THRESHOLD) {
    return {
      virtualized: false,
      startIndex: 0,
      endIndex: totalPhotos,
      leftSpacerWidth: 0,
      rightSpacerWidth: 0,
    };
  }

  const effectiveWidth =
    viewportWidth > 0 ? viewportWidth : DEFAULT_FILMSTRIP_WIDTH;
  const clampedScrollLeft = Math.max(0, scrollLeft);
  const firstVisible = Math.floor(clampedScrollLeft / FILMSTRIP_ITEM_STRIDE);
  const visibleCount = Math.max(
    1,
    Math.ceil(effectiveWidth / FILMSTRIP_ITEM_STRIDE)
  );

  const startIndex = Math.max(0, firstVisible - overscan);
  const endIndex = Math.min(totalPhotos, firstVisible + visibleCount + overscan);

  const leftSpacerWidth = startIndex * FILMSTRIP_ITEM_STRIDE;
  const rightSpacerWidth = Math.max(
    0,
    (totalPhotos - endIndex) * FILMSTRIP_ITEM_STRIDE
  );

  return {
    virtualized: true,
    startIndex,
    endIndex,
    leftSpacerWidth,
    rightSpacerWidth,
  };
}

interface FilmstripItemProps {
  photo: PhotoRecord;
  isSelected: boolean;
  isPrimarySelected: boolean;
  isReference: boolean;
  showPinAction: boolean;
  ensureThumbnail: (photoId: string) => void;
  selectPhoto: (photoId: string | null, modifiers?: SelectionModifiers) => void;
  pinReferencePhoto: (photoId: string) => void;
}

const FilmstripItem: React.FC<FilmstripItemProps> = React.memo(
  ({
    photo,
    isSelected,
    isPrimarySelected,
    isReference,
    showPinAction,
    ensureThumbnail,
    selectPhoto,
    pinReferencePhoto,
  }) => {
    const cache = useMediaCache();
    const thumb = usePhotoThumbnail(photo.id, cache);
    const thumbSrc = thumb?.dataUrl || "";
    const [imgFailed, setImgFailed] = useState(false);
    const itemRef = useRef<HTMLDivElement | null>(null);

    useEffect(() => {
      setImgFailed(false);
    }, [thumbSrc]);

    useEffect(() => {
      ensureThumbnail(photo.id);
      return () => {
        cache.cancelQueuedThumbnail(photo.id);
      };
    }, [cache, ensureThumbnail, photo.id]);

    useEffect(() => {
      if (
        isPrimarySelected &&
        itemRef.current &&
        typeof itemRef.current.scrollIntoView === "function"
      ) {
        itemRef.current.scrollIntoView({
          behavior: "smooth",
          block: "nearest",
          inline: "nearest",
        });
      }
    }, [isPrimarySelected]);

    const edited = hasEdits(photo.edits);
    const isRaw = isRawFormat(photo.format);
    const colorHex = COLOR_LABEL_HEX[photo.colorLabel];

    return (
      <div
        ref={itemRef}
        role="button"
        tabIndex={0}
        data-testid={`filmstrip-item-${photo.id}`}
        data-selected={isSelected ? "true" : "false"}
        data-virtual-copy={photo.isVirtualCopy ? "true" : "false"}
        data-is-reference={isReference ? "true" : "false"}
        className={`filmstrip-item ${isSelected ? "is-selected" : ""} ${
          isPrimarySelected ? "is-primary-selected" : ""
        } ${isReference ? "is-reference-pinned" : ""} ${
          photo.flag === "reject" ? "is-rejected" : ""
        }`}
        onClick={(e) =>
          selectPhoto(photo.id, {
            ctrlKey: e.ctrlKey,
            metaKey: e.metaKey,
            shiftKey: e.shiftKey,
          })
        }
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            selectPhoto(photo.id);
          }
        }}
        title={
          photo.copyName
            ? `${photo.fileName} (${photo.copyName})`
            : photo.fileName
        }
      >
        <div className="filmstrip-thumb-box">
          {thumbSrc && !imgFailed ? (
            <img
              src={thumbSrc}
              alt={photo.fileName}
              className="filmstrip-img"
              draggable={false}
              onError={() => setImgFailed(true)}
            />
          ) : (
            <div className="filmstrip-placeholder" />
          )}

          {photo.flag !== "none" && (
            <span className={`filmstrip-flag flag-${photo.flag}`}>
              {photo.flag === "pick" ? (
                <FlagIcon size={9} fill="currentColor" />
              ) : (
                <XIcon size={9} strokeWidth={2.5} />
              )}
            </span>
          )}

          <button
            type="button"
            data-testid={`btn-pin-reference-${photo.id}`}
            className={`filmstrip-pin-ref-btn ${isReference ? "is-pinned" : ""} ${
              showPinAction ? "is-visible" : ""
            }`}
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              pinReferencePhoto(photo.id);
            }}
            title="Pin as Reference photo"
            aria-label={`Pin ${photo.fileName} as Reference`}
            aria-pressed={isReference}
          >
            <Pin size={9} />
          </button>

          {edited && <span className="filmstrip-edited-dot">±</span>}

          {isRaw && (
            <span
              className="filmstrip-raw-badge"
              data-raw-badge={photo.id}
              title={`Camera RAW (${photo.format.toUpperCase()})`}
            >
              {photo.format.toUpperCase()}
            </span>
          )}

          {photo.isVirtualCopy && (
            <span
              className="filmstrip-vc-badge"
              title={`Virtual Copy: ${photo.copyName ?? "Copy"}`}
            >
              VC
            </span>
          )}
        </div>

        <div className="filmstrip-meta">
          {photo.rating > 0 ? (
            <span className="filmstrip-stars">
              {Array.from({ length: photo.rating }).map((_, idx) => (
                <Star key={idx} size={8} fill="currentColor" />
              ))}
            </span>
          ) : (
            <span className="filmstrip-name truncate">
              {photo.copyName
                ? `${photo.fileName} · ${photo.copyName}`
                : photo.fileName}
            </span>
          )}
        </div>

        {photo.colorLabel !== "none" && (
          <span
            className="filmstrip-color-bar"
            style={{ backgroundColor: colorHex }}
          />
        )}
      </div>
    );
  }
);

FilmstripItem.displayName = "FilmstripItem";

export const Filmstrip: React.FC = () => {
  const { activeModule, openSyncSettingsModal } = useUi();
  const {
    photos,
    selectedPhotoId,
    selectedPhotoIds,
    ensureThumbnail,
    selectPhoto,
  } = useCatalog();
  const { referenceViewActive, referencePhotoId, pinReferencePhoto } =
    useViewport();

  const footerRef = useRef<HTMLElement | null>(null);
  const [viewportWidth, setViewportWidth] = useState<number>(
    DEFAULT_FILMSTRIP_WIDTH
  );
  const [scrollLeft, setScrollLeft] = useState<number>(0);

  const selectedSet = useMemo(
    () => new Set(selectedPhotoIds),
    [selectedPhotoIds]
  );

  const handleScroll = useCallback((e: React.UIEvent<HTMLElement>) => {
    setScrollLeft(e.currentTarget.scrollLeft);
  }, []);

  useEffect(() => {
    const el = footerRef.current;
    if (!el) return;
    const measure = () => {
      const w = el.clientWidth;
      if (w > 0) {
        setViewportWidth(w);
      }
    };
    measure();
    const ro =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    ro?.observe(el);
    return () => ro?.disconnect();
  }, []);

  const virtualWindow = useMemo(
    () =>
      computeFilmstripVirtualWindow({
        totalPhotos: photos.length,
        viewportWidth,
        scrollLeft,
      }),
    [photos.length, viewportWidth, scrollLeft]
  );

  // Scroll selected filmstrip item into view when virtualized
  useEffect(() => {
    if (!virtualWindow.virtualized || !selectedPhotoId) return;
    const el = footerRef.current;
    if (!el) return;

    const idx = photos.findIndex((p) => p.id === selectedPhotoId);
    if (idx === -1) return;

    const itemLeft = idx * FILMSTRIP_ITEM_STRIDE;
    const itemRight = itemLeft + FILMSTRIP_ITEM_STRIDE;
    const curLeft = el.scrollLeft;
    const viewW = el.clientWidth || viewportWidth;

    if (itemLeft < curLeft) {
      el.scrollLeft = itemLeft;
      setScrollLeft(itemLeft);
    } else if (itemRight > curLeft + viewW) {
      const nextLeft = Math.max(0, itemRight - viewW);
      el.scrollLeft = nextLeft;
      setScrollLeft(nextLeft);
    }
  }, [selectedPhotoId, photos, virtualWindow.virtualized, viewportWidth]);

  const visiblePhotos = useMemo(
    () =>
      virtualWindow.virtualized
        ? photos.slice(virtualWindow.startIndex, virtualWindow.endIndex)
        : photos,
    [
      photos,
      virtualWindow.virtualized,
      virtualWindow.startIndex,
      virtualWindow.endIndex,
    ]
  );

  return (
    <footer
      ref={footerRef}
      className="filmstrip"
      data-testid="filmstrip"
      data-total-photos={String(photos.length)}
      data-rendered-items={String(visiblePhotos.length)}
      onScroll={virtualWindow.virtualized ? handleScroll : undefined}
    >
      <div className="filmstrip-track">
        {selectedPhotoIds.length >= 2 && (
          <button
            type="button"
            data-testid="btn-filmstrip-sync-settings"
            className="dk-btn dk-btn-secondary dk-btn-sm"
            onClick={openSyncSettingsModal}
            title={`Sync Develop Settings across ${selectedPhotoIds.length} selected photos (Ctrl/Cmd+Shift+S)`}
            style={{
              position: "sticky",
              left: 0,
              zIndex: 4,
              flexShrink: 0,
              alignSelf: "center",
              marginRight: 4,
              whiteSpace: "nowrap",
            }}
          >
            <RefreshCw size={11} />
            <span>Sync ({selectedPhotoIds.length})</span>
          </button>
        )}
        {photos.length === 0 ? (
          <div className="filmstrip-empty">No photos in current view</div>
        ) : (
          <>
            {virtualWindow.virtualized && virtualWindow.leftSpacerWidth > 0 && (
              <div
                style={{
                  width: `${virtualWindow.leftSpacerWidth}px`,
                  flexShrink: 0,
                }}
                aria-hidden="true"
              />
            )}
            {visiblePhotos.map((photo) => (
              <FilmstripItem
                key={photo.id}
                photo={photo}
                isSelected={
                  selectedSet.has(photo.id) || photo.id === selectedPhotoId
                }
                isPrimarySelected={photo.id === selectedPhotoId}
                isReference={
                  referenceViewActive && referencePhotoId === photo.id
                }
                showPinAction={activeModule === "develop" || referenceViewActive}
                ensureThumbnail={ensureThumbnail}
                selectPhoto={selectPhoto}
                pinReferencePhoto={pinReferencePhoto}
              />
            ))}
            {virtualWindow.virtualized &&
              virtualWindow.rightSpacerWidth > 0 && (
                <div
                  style={{
                    width: `${virtualWindow.rightSpacerWidth}px`,
                    flexShrink: 0,
                  }}
                  aria-hidden="true"
                />
              )}
          </>
        )}
      </div>
    </footer>
  );
};
