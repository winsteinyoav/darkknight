import React, { useEffect } from "react";
import {
  ArrowUpToLine,
  Check,
  Cloud,
  Flag as FlagIcon,
  Layers,
  Star,
  X as XIcon,
} from "lucide-react";
import {
  COLOR_LABEL_HEX,
  LibraryView,
  PhotoRecord,
  hasEdits,
  isRawFormat,
} from "../types/darkknight";
import {
  type SelectionModifiers,
  useMediaCache,
} from "../store/useDarkKnightStore";
import { usePhotoThumbnail } from "../services/mediaCache";
import { SafeImage } from "./SafeImage";

export interface PhotoGridCardProps {
  photo: PhotoRecord;
  isSelected: boolean;
  isPrimarySelected: boolean;
  isMobile?: boolean;
  multiSelectMode?: boolean;
  ensureThumbnail: (photoId: string) => void;
  selectPhoto: (photoId: string | null, modifiers?: SelectionModifiers) => void;
  setLibraryView: (view: LibraryView) => void;
  setRating: (rating: number, photoId?: string) => Promise<void>;
  stackId?: string | null;
  stackCount?: number;
  stackPosition?: number;
  isStackHero?: boolean;
  isStackExpanded?: boolean;
  onToggleStackExpanded?: (stackId: string) => void;
  onPromoteToTopOfStack?: (photoId: string) => void;
  publishStatus?: "published" | "modified" | null;
}

export const PhotoGridCard: React.FC<PhotoGridCardProps> = React.memo(
  ({
    photo,
    isSelected,
    isPrimarySelected,
    isMobile = false,
    multiSelectMode = false,
    ensureThumbnail,
    selectPhoto,
    setLibraryView,
    setRating,
    stackId = null,
    stackCount = 0,
    stackPosition = 0,
    isStackHero = false,
    isStackExpanded = false,
    onToggleStackExpanded,
    onPromoteToTopOfStack,
    publishStatus = null,
  }) => {
    const cache = useMediaCache();
    const thumb = usePhotoThumbnail(photo.id, cache);

    useEffect(() => {
      ensureThumbnail(photo.id);
      return () => {
        cache.cancelQueuedThumbnail(photo.id);
      };
    }, [cache, ensureThumbnail, photo.id]);

    const edited = hasEdits(photo.edits);
    const isRejected = photo.flag === "reject";
    const isRaw = isRawFormat(photo.format);
    const colorHex = COLOR_LABEL_HEX[photo.colorLabel];
    const inStack = Boolean(stackId && stackCount > 1);
    const isCollapsedStackHero = inStack && isStackHero && !isStackExpanded;

    return (
      <div
        data-testid={`photo-card-${photo.id}`}
        data-selected={isSelected ? "true" : "false"}
        data-primary-selected={isPrimarySelected ? "true" : "false"}
        data-virtual-copy={photo.isVirtualCopy ? "true" : "false"}
        data-flag={photo.flag}
        data-rating={String(photo.rating)}
        data-color={photo.colorLabel}
        data-edited={edited ? "true" : "false"}
        data-stack-id={stackId ?? ""}
        data-stack-hero={isStackHero ? "true" : "false"}
        className={`photo-card ${isSelected ? "is-selected" : ""} ${
          isPrimarySelected ? "is-primary-selected" : ""
        } ${isRejected ? "is-rejected" : ""} ${
          photo.isVirtualCopy ? "is-virtual-copy" : ""
        } ${isCollapsedStackHero ? "is-stack-collapsed" : ""} ${
          inStack && isStackExpanded ? "is-stack-expanded" : ""
        } ${inStack && isStackExpanded && !isStackHero ? "is-stack-member" : ""}`}
        onClick={(e) => {
          if (multiSelectMode) {
            selectPhoto(photo.id, { ctrlKey: true });
            return;
          }
          if (isMobile && isPrimarySelected && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
            setLibraryView("loupe");
            return;
          }
          selectPhoto(photo.id, {
            ctrlKey: e.ctrlKey,
            metaKey: e.metaKey,
            shiftKey: e.shiftKey,
          });
        }}
        onDoubleClick={() => {
          if (multiSelectMode) return;
          selectPhoto(photo.id);
          setLibraryView("loupe");
        }}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            if (multiSelectMode) {
              selectPhoto(photo.id, { ctrlKey: true });
              return;
            }
            selectPhoto(photo.id);
            setLibraryView("loupe");
          }
        }}
      >
        <div className="photo-card-frame">
          <SafeImage
            src={thumb?.dataUrl}
            alt={photo.fileName}
            className="photo-card-img"
            draggable={false}
            renderFallback={() => <div className="photo-card-placeholder" />}
          />

          {multiSelectMode && (
            <span
              className={`photo-card-select-check ${isSelected ? "is-checked" : ""}`}
              data-testid={`photo-select-check-${photo.id}`}
              aria-hidden="true"
            >
              {isSelected && <Check size={12} strokeWidth={3} />}
            </span>
          )}

          {photo.flag !== "none" && (
            <span
              className={`photo-card-flag flag-${photo.flag}`}
              title={photo.flag === "pick" ? "Picked" : "Rejected"}
            >
              {photo.flag === "pick" ? (
                <FlagIcon size={12} fill="currentColor" />
              ) : (
                <XIcon size={12} strokeWidth={2.5} />
              )}
            </span>
          )}

          {edited && !multiSelectMode && (
            <span
              className="photo-card-edited-badge"
              data-testid={`edited-badge-${photo.id}`}
              title="Has Develop adjustments"
            >
              ±
            </span>
          )}

          {isRaw && (
            <span
              className="photo-card-raw-badge"
              data-testid={`raw-badge-${photo.id}`}
              title={`Camera RAW (${photo.format.toUpperCase()})`}
            >
              {photo.format.toUpperCase()}
            </span>
          )}

          {photo.isVirtualCopy && (
            <span
              className="photo-card-vc-badge"
              data-testid={`virtual-copy-badge-${photo.id}`}
              title={`Virtual Copy: ${photo.copyName ?? "Copy"}`}
            >
              VC
            </span>
          )}

          {publishStatus && (
            <span
              className={`photo-card-publish-badge ${
                publishStatus === "modified" ? "is-modified" : ""
              }`}
              data-testid={`publish-badge-${photo.id}`}
              data-publish-state={publishStatus}
              title={
                publishStatus === "modified"
                  ? "Published to Google Photos (modified locally — re-publish to update)"
                  : "Published to Google Photos (up to date)"
              }
            >
              <Cloud size={12} />
            </span>
          )}

          {inStack && stackId && isStackHero && (
            <button
              type="button"
              className={`photo-card-stack-badge ${isStackExpanded ? "is-expanded" : ""}`}
              data-testid={`stack-badge-${stackId}`}
              aria-expanded={isStackExpanded ? "true" : "false"}
              title={
                isStackExpanded
                  ? `Collapse stack (${stackCount} photos)`
                  : `Expand stack (${stackCount} photos)`
              }
              onClick={(e) => {
                e.stopPropagation();
                onToggleStackExpanded?.(stackId);
              }}
            >
              <Layers size={10} />
              <span className="tabular-nums">{stackCount}</span>
            </button>
          )}

          {inStack && isStackExpanded && !isStackHero && (
            <button
              type="button"
              className="photo-card-promote-btn"
              data-testid={`btn-promote-stack-top-${photo.id}`}
              title={`Promote to top of stack (#${stackPosition} of ${stackCount})`}
              aria-label={`Promote ${photo.fileName} to top of stack`}
              onClick={(e) => {
                e.stopPropagation();
                onPromoteToTopOfStack?.(photo.id);
              }}
            >
              <ArrowUpToLine size={10} />
              <span>Top</span>
            </button>
          )}
        </div>

        <div className="photo-card-footer">
          <div
            className="photo-card-name"
            title={
              photo.copyName
                ? `${photo.fileName} — ${photo.copyName}`
                : photo.fileName
            }
          >
            <span className="truncate">{photo.fileName}</span>
            {photo.copyName && (
              <span className="photo-card-copy-tag">{photo.copyName}</span>
            )}
          </div>
          <div className="photo-card-meta-row">
            <div
              className="photo-card-stars"
              onClick={(e) => e.stopPropagation()}
            >
              {[1, 2, 3, 4, 5].map((star) => (
                <button
                  key={star}
                  type="button"
                  className={`card-star-btn ${photo.rating >= star ? "is-filled" : ""}`}
                  onClick={() =>
                    void setRating(photo.rating === star ? 0 : star, photo.id)
                  }
                  title={`Rate ${star} star${star > 1 ? "s" : ""}`}
                  aria-label={`Rate ${star} star${star > 1 ? "s" : ""}`}
                >
                  <Star
                    size={10}
                    fill={photo.rating >= star ? "currentColor" : "none"}
                  />
                </button>
              ))}
            </div>
            <span className="photo-card-dims tabular-nums">
              {photo.width}×{photo.height}
            </span>
          </div>
        </div>

        {photo.colorLabel !== "none" && (
          <div
            className="photo-card-color-stripe"
            style={{ backgroundColor: colorHex }}
            title={`Color label: ${photo.colorLabel}`}
          />
        )}
      </div>
    );
  }
);

PhotoGridCard.displayName = "PhotoGridCard";
