import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  CloudUpload,
  ExternalLink,
  Loader2,
  RotateCcw,
  Share2,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Undo2,
} from "lucide-react";
import type { EditSettings, PhotoRecord } from "../types/darkknight";
import type { OutboxItem } from "../types/pipeline";
import { useCatalog, useMediaCache } from "../store/useDarkKnightStore";
import { usePhotoPreview, usePhotoThumbnail } from "../services/mediaCache";
import { computeOutboxEditHash } from "../services/outboxStore";
import { SafeImage } from "./SafeImage";

export function buildOutboxThumbFilter(edits: EditSettings): string | undefined {
  const parts: string[] = [];
  if (edits.bwEnabled) parts.push("grayscale(1)");
  const expBright = Math.max(0.55, Math.min(1.6, Math.pow(2, edits.exposure * 0.45)));
  if (Math.abs(expBright - 1) > 0.02) parts.push(`brightness(${expBright.toFixed(2)})`);
  const conScale = Math.max(
    0.65,
    Math.min(1.55, 1 + (edits.contrast + (edits.curveLights - edits.curveDarks) * 0.35) / 140)
  );
  if (Math.abs(conScale - 1) > 0.02) parts.push(`contrast(${conScale.toFixed(2)})`);
  if (!edits.bwEnabled) {
    const satScale = Math.max(
      0.2,
      Math.min(1.75, 1 + (edits.vibrance * 0.55 + edits.saturation) / 100)
    );
    if (Math.abs(satScale - 1) > 0.03) parts.push(`saturate(${satScale.toFixed(2)})`);
    if (edits.splitHighlightSat >= 10 && edits.temperature >= 6) parts.push("sepia(0.14)");
  }
  return parts.length > 0 ? parts.join(" ") : undefined;
}

export interface OutboxPhotoCardProps {
  photo: PhotoRecord;
  outboxItem?: OutboxItem;
  isSkipped?: boolean;
  isStagedDelete?: boolean;
  resumeTick?: number;
  registerVisibility?: (
    el: HTMLElement,
    onVisibleChange: (visible: boolean) => void
  ) => () => void;
  onEdit: (photoId: string) => void;
  onUndo: (photo: PhotoRecord) => void;
  onRetry: (photo: PhotoRecord) => void;
  onRestoreApprove: (photo: PhotoRecord) => void;
}

export const OutboxPhotoCard: React.FC<OutboxPhotoCardProps> = React.memo(({
  photo,
  outboxItem,
  isSkipped,
  isStagedDelete,
  resumeTick = 0,
  registerVisibility,
  onEdit,
  onUndo,
  onRetry,
  onRestoreApprove,
}) => {
  const { ensureThumbnail } = useCatalog();
  const cache = useMediaCache();
  const thumb = usePhotoThumbnail(photo.id, cache);
  const preview = usePhotoPreview(photo.id, cache);
  const displaySrc = thumb?.dataUrl ?? preview?.dataUrl;

  const cardRef = useRef<HTMLElement | null>(null);
  const [isNearViewport, setIsNearViewport] = useState<boolean>(
    () => !registerVisibility || typeof IntersectionObserver === "undefined"
  );

  useEffect(() => {
    const el = cardRef.current;
    if (!registerVisibility || !el) {
      setIsNearViewport(true);
      return;
    }
    return registerVisibility(el, setIsNearViewport);
  }, [registerVisibility]);

  useEffect(() => {
    if (!isNearViewport) {
      cache.cancelQueuedThumbnail(photo.id);
      return;
    }
    if (typeof document !== "undefined" && document.visibilityState === "hidden") {
      return;
    }
    if (!thumb && !preview) {
      ensureThumbnail(photo.id);
    }
  }, [isNearViewport, thumb, preview, cache, ensureThumbnail, photo.id, resumeTick]);

  useEffect(
    () => () => {
      cache.cancelQueuedThumbnail(photo.id);
    },
    [cache, photo.id]
  );

  const currentHash = computeOutboxEditHash(photo.edits);
  const editedAfterDelivery =
    outboxItem?.status === "delivered" && outboxItem.editHash !== currentHash;

  const badge = useMemo(() => {
    if (isSkipped) {
      return isStagedDelete
        ? { label: "To Delete", tone: "error", icon: <Trash2 size={11} /> }
        : { label: "Skipped", tone: "muted", icon: null };
    }
    if (!outboxItem) return { label: "Queued", tone: "info", icon: <Clock size={11} /> };
    if (editedAfterDelivery) {
      return { label: "Edited · Re-send", tone: "amber", icon: <Sparkles size={11} /> };
    }
    switch (outboxItem.status) {
      case "grace_undo":
        return { label: "Sending soon…", tone: "info", icon: <Clock size={11} /> };
      case "queued":
        if (outboxItem.waitingReason === "offline" || outboxItem.waitingReason === "metered") {
          return { label: "Waiting for Wi-Fi", tone: "amber", icon: <Clock size={11} /> };
        }
        if (outboxItem.waitingReason === "auth") {
          return { label: "Reconnect Google", tone: "amber", icon: <Clock size={11} /> };
        }
        return { label: "Queued", tone: "info", icon: <Clock size={11} /> };
      case "rendering":
        return { label: "Rendering…", tone: "info", icon: <Loader2 size={11} className="spin" /> };
      case "uploading":
        return { label: "Uploading…", tone: "info", icon: <Loader2 size={11} className="spin" /> };
      case "ready_to_share":
        return { label: "Ready to Save", tone: "accent", icon: <Share2 size={11} /> };
      case "delivered":
        return { label: "Delivered", tone: "success", icon: <CheckCircle2 size={11} /> };
      case "failed":
        return { label: "Failed", tone: "error", icon: <AlertCircle size={11} /> };
    }
  }, [isSkipped, isStagedDelete, outboxItem, editedAfterDelivery]);

  return (
    <article
      ref={cardRef}
      className={`outbox-card is-tone-${badge.tone}`}
      data-testid={`outbox-card-${photo.id}`}
    >
      <div className="outbox-card-media" onClick={() => onEdit(photo.id)}>
        <SafeImage
          src={displaySrc}
          alt={photo.fileName}
          className="outbox-card-img"
          style={{ filter: buildOutboxThumbFilter(photo.edits) }}
          draggable={false}
          renderFallback={() => <div className="outbox-card-fallback" />}
        />
        <span className={`outbox-status-pill is-${badge.tone}`}>
          {badge.icon}
          <span>{badge.label}</span>
        </span>
      </div>

      <div className="outbox-card-footer">
        <span className="outbox-card-name" title={photo.fileName}>
          {photo.fileName}
        </span>
        {outboxItem?.status === "failed" && outboxItem.lastError && (
          <p className="outbox-card-error" title={outboxItem.lastError}>
            {outboxItem.lastError}
          </p>
        )}
        <div className="outbox-card-actions">
          {isSkipped ? (
            <>
              <button
                type="button"
                className="outbox-mini-btn"
                data-testid={`btn-outbox-edit-${photo.id}`}
                onClick={() => onEdit(photo.id)}
                title="Open in DarkKnight Edit darkroom"
              >
                <SlidersHorizontal size={12} />
                <span>Edit</span>
              </button>
              <button
                type="button"
                className="outbox-mini-btn"
                data-testid="btn-outbox-return-review"
                data-photo-id={photo.id}
                onClick={() => onUndo(photo)}
                title="Return photo to pending Review deck"
              >
                <Undo2 size={12} />
                <span>Back to Review</span>
              </button>
              <button
                type="button"
                className="outbox-mini-btn is-primary"
                data-testid={`btn-outbox-restore-${photo.id}`}
                onClick={() => onRestoreApprove(photo)}
              >
                <RotateCcw size={12} />
                <span>Approve</span>
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className="outbox-mini-btn"
                data-testid={`btn-outbox-edit-${photo.id}`}
                onClick={() => onEdit(photo.id)}
                title="Open in DarkKnight Edit darkroom"
              >
                <SlidersHorizontal size={12} />
                <span>Edit</span>
              </button>
              {(outboxItem?.status === "failed" || editedAfterDelivery) && (
                <button
                  type="button"
                  className="outbox-mini-btn is-primary"
                  data-testid={`btn-outbox-retry-${photo.id}`}
                  onClick={() => onRetry(photo)}
                >
                  <CloudUpload size={12} />
                  <span>{editedAfterDelivery ? "Re-send" : "Retry"}</span>
                </button>
              )}
              {outboxItem?.remoteUrl && outboxItem.status === "delivered" && (
                <a
                  href={outboxItem.remoteUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="outbox-mini-btn"
                  title="Open in Google Photos"
                >
                  <ExternalLink size={12} />
                </a>
              )}
              {outboxItem?.status !== "delivered" && (
                <button
                  type="button"
                  className="outbox-mini-btn"
                  data-testid={`btn-outbox-undo-${photo.id}`}
                  onClick={() => onUndo(photo)}
                  title="Move back to Review deck"
                >
                  <Undo2 size={12} />
                </button>
              )}
            </>
          )}
        </div>
      </div>
    </article>
  );
});

OutboxPhotoCard.displayName = "OutboxPhotoCard";
