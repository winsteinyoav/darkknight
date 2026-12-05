import React, { useEffect } from "react";
import { AlertTriangle, Check, Layers, X } from "lucide-react";
import type { PhotoRecord } from "../types/darkknight";
import type { TriageItem } from "../engine/triageQueue";
import { usePhotoThumbnail } from "../services/mediaCache";
import { useMediaCache } from "../store/useDarkKnightStore";
import { SafeImage } from "./SafeImage";

interface InboxRailRowProps {
  item: TriageItem;
  heroPhoto: PhotoRecord;
  isActive: boolean;
  ensureThumbnail: (photoId: string) => void;
  onSelect: () => void;
}

function formatShortTime(tsMs: number): string {
  if (!tsMs) return "";
  try {
    const d = new Date(tsMs);
    return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  } catch {
    return "";
  }
}

const InboxRailRow: React.FC<InboxRailRowProps> = React.memo(
  ({ item, heroPhoto, isActive, ensureThumbnail, onSelect }) => {
    const cache = useMediaCache();
    const thumb = usePhotoThumbnail(heroPhoto.id, cache);

    useEffect(() => {
      ensureThumbnail(heroPhoto.id);
    }, [ensureThumbnail, heroPhoto.id]);

    const timeLabel = formatShortTime(item.sortTimestampMs);

    return (
      <button
        type="button"
        data-testid={`inbox-rail-item-${item.id}`}
        className={`inbox-rail-row ${isActive ? "is-active" : ""} is-status-${item.status}`}
        onClick={onSelect}
      >
        <div className="inbox-rail-thumb-wrap">
          <SafeImage
            src={thumb?.dataUrl}
            alt={heroPhoto.fileName}
            className="inbox-rail-thumb"
            draggable={false}
            renderFallback={() => <div className="inbox-rail-thumb-fallback" />}
          />
          {item.photoIds.length > 1 && (
            <span className="inbox-rail-stack-badge tabular-nums">
              <Layers size={10} />
              {item.photoIds.length}
            </span>
          )}
        </div>

        <div className="inbox-rail-meta">
          <div className="inbox-rail-name truncate">{heroPhoto.fileName}</div>
          <div className="inbox-rail-sub">
            <span>{item.kind === "solo" ? "Photo" : `${item.photoIds.length} shots`}</span>
            {timeLabel && <span className="tabular-nums">{timeLabel}</span>}
          </div>
        </div>

        <div className="inbox-rail-status" aria-hidden="true">
          {item.status === "kept" && (
            <span className="inbox-status-dot is-kept">
              <Check size={11} />
            </span>
          )}
          {item.status === "discarded" && (
            <span className="inbox-status-dot is-discarded">
              <X size={11} />
            </span>
          )}
          {item.status === "mixed" && (
            <span className="inbox-status-dot is-mixed" />
          )}
          {item.status === "pending" && item.hasDangerDefect && (
            <span className="inbox-status-dot is-warn">
              <AlertTriangle size={11} />
            </span>
          )}
          {item.status === "pending" && !item.hasDangerDefect && (
            <span className="inbox-status-dot is-pending" />
          )}
        </div>
      </button>
    );
  }
);

export interface InboxGroupRailProps {
  items: readonly TriageItem[];
  activeItemId: string | null;
  photoById: ReadonlyMap<string, PhotoRecord>;
  ensureThumbnail: (photoId: string) => void;
  onSelectItem: (itemId: string) => void;
}

export const InboxGroupRail: React.FC<InboxGroupRailProps> = ({
  items,
  activeItemId,
  photoById,
  ensureThumbnail,
  onSelectItem,
}) => {
  return (
    <aside
      className="inbox-queue-rail"
      data-testid="inbox-queue-rail"
      aria-label="Chronological Review Queue"
    >
      <div className="inbox-rail-header">
        <span>Timeline</span>
        <span className="tabular-nums">{items.length}</span>
      </div>
      <div className="inbox-rail-list">
        {items.map((item) => {
          const hero = photoById.get(item.bestPhotoId) ?? photoById.get(item.photoIds[0]);
          if (!hero) return null;
          return (
            <InboxRailRow
              key={item.id}
              item={item}
              heroPhoto={hero}
              isActive={item.id === activeItemId}
              ensureThumbnail={ensureThumbnail}
              onSelect={() => onSelectItem(item.id)}
            />
          );
        })}
      </div>
    </aside>
  );
};
