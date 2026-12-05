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
  Undo2,
} from "lucide-react";
import type { EditSettings, PhotoRecord } from "../types/darkknight";
import type { OutboxItem } from "../types/pipeline";
import { useCatalog, useMediaCache, useUi } from "../store/useDarkKnightStore";
import { usePhotoThumbnail } from "../services/mediaCache";
import { forgetDiscardedPhoto } from "../services/discardMemory";
import { preloadGisScript, signInWithGoogleWeb, useGoogleWebAuth } from "../services/googleWebAuth";
import {
  computeOutboxEditHash,
  deliverReadyToShareOutboxItems,
  enqueueApprovedPhoto,
  flushAllOutboxItems,
  prewarmReadyOutboxBlobs,
  removeOutboxItem,
  retryOutboxItem,
  useOutbox,
} from "../services/outboxStore";
import { usePipelineConfig } from "../services/pipelineConfig";
import { SafeImage } from "./SafeImage";

type OutboxFilter = "ready" | "delivered" | "skipped";

interface OutboxPhotoCardProps {
  photo: PhotoRecord;
  outboxItem?: OutboxItem;
  isSkipped?: boolean;
  onEdit: (photoId: string) => void;
  onUndo: (photo: PhotoRecord) => void;
  onRetry: (photo: PhotoRecord) => void;
  onRestoreApprove: (photo: PhotoRecord) => void;
}

function buildOutboxThumbFilter(edits: EditSettings): string | undefined {
  const parts: string[] = [];
  if (edits.bwEnabled) parts.push("grayscale(1)");
  const expBright = Math.max(0.55, Math.min(1.6, Math.pow(2, edits.exposure * 0.45)));
  if (Math.abs(expBright - 1) > 0.02) parts.push(`brightness(${expBright.toFixed(2)})`);
  const conScale = Math.max(0.65, Math.min(1.55, 1 + (edits.contrast + (edits.curveLights - edits.curveDarks) * 0.35) / 140));
  if (Math.abs(conScale - 1) > 0.02) parts.push(`contrast(${conScale.toFixed(2)})`);
  if (!edits.bwEnabled) {
    const satScale = Math.max(0.2, Math.min(1.75, 1 + (edits.vibrance * 0.55 + edits.saturation) / 100));
    if (Math.abs(satScale - 1) > 0.03) parts.push(`saturate(${satScale.toFixed(2)})`);
    if (edits.splitHighlightSat >= 10 && edits.temperature >= 6) parts.push("sepia(0.14)");
  }
  return parts.length > 0 ? parts.join(" ") : undefined;
}

const OutboxPhotoCard: React.FC<OutboxPhotoCardProps> = ({
  photo,
  outboxItem,
  isSkipped,
  onEdit,
  onUndo,
  onRetry,
  onRestoreApprove,
}) => {
  const { ensureThumbnail } = useCatalog();
  const cache = useMediaCache();
  const thumb = usePhotoThumbnail(photo.id, cache);

  useEffect(() => {
    ensureThumbnail(photo.id);
  }, [ensureThumbnail, photo.id]);

  const currentHash = computeOutboxEditHash(photo.edits);
  const editedAfterDelivery =
    outboxItem?.status === "delivered" && outboxItem.editHash !== currentHash;

  const badge = useMemo(() => {
    if (isSkipped) return { label: "Skipped", tone: "muted", icon: null };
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
  }, [isSkipped, outboxItem, editedAfterDelivery]);

  return (
    <article
      className={`outbox-card is-tone-${badge.tone}`}
      data-testid={`outbox-card-${photo.id}`}
    >
      <div className="outbox-card-media" onClick={() => onEdit(photo.id)}>
        <SafeImage
          src={thumb?.dataUrl}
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
            <button
              type="button"
              className="outbox-mini-btn is-primary"
              data-testid={`btn-outbox-restore-${photo.id}`}
              onClick={() => onRestoreApprove(photo)}
            >
              <RotateCcw size={12} />
              <span>Approve</span>
            </button>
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
};

export const OutboxView: React.FC = () => {
  const { isDesktop, setActiveModule, showToast } = useUi();
  const { allPhotos, selectPhoto, setFlag } = useCatalog();
  const outbox = useOutbox();
  const { config } = usePipelineConfig(isDesktop);
  const webAuth = useGoogleWebAuth();
  const [filter, setFilter] = useState<OutboxFilter>("ready");
  const [userPickedTab, setUserPickedTab] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const sharingRef = useRef(false);
  const reconnectingRef = useRef(false);
  const pendingPhotoActionsRef = useRef<Set<string>>(new Set());

  const photoById = useMemo(
    () => new Map(allPhotos.map((p) => [p.id, p])),
    [allPhotos]
  );

  const readyPhotos = useMemo(() => {
    const list: Array<{ photo: PhotoRecord; item?: OutboxItem }> = [];
    const seen = new Set<string>();
    for (const item of outbox.items) {
      if (item.status === "delivered") continue;
      const photo = photoById.get(item.photoId);
      if (photo) {
        list.push({ photo, item });
        seen.add(photo.id);
      }
    }
    for (const p of allPhotos) {
      if (p.flag === "pick" && !seen.has(p.id) && outbox.byPhotoId.get(p.id)?.status !== "delivered") {
        list.push({ photo: p, item: outbox.byPhotoId.get(p.id) });
      }
    }
    return list;
  }, [outbox, allPhotos, photoById]);

  const deliveredPhotos = useMemo(() => {
    const list: Array<{ photo: PhotoRecord; item: OutboxItem }> = [];
    for (const item of outbox.items) {
      if (item.status !== "delivered") continue;
      const photo = photoById.get(item.photoId);
      if (photo) list.push({ photo, item });
    }
    return list;
  }, [outbox.items, photoById]);

  const skippedPhotos = useMemo(
    () => allPhotos.filter((p) => p.flag === "reject"),
    [allPhotos]
  );

  // Pre-warm ready_to_share blobs & GIS script so 1-tap Save / Reconnect runs synchronously on iOS Safari
  useEffect(() => {
    prewarmReadyOutboxBlobs();
    if (!isDesktop) preloadGisScript();
  }, [isDesktop, outbox.readyToShareCount]);

  // If everything approved already finished delivering, show Delivered automatically until user switches tabs
  useEffect(() => {
    if (!userPickedTab && filter === "ready" && readyPhotos.length === 0 && deliveredPhotos.length > 0) {
      setFilter("delivered");
    }
  }, [userPickedTab, filter, readyPhotos.length, deliveredPhotos.length]);

  const liveReadyToShareCount = useMemo(
    () => readyPhotos.filter((r) => r.item?.status === "ready_to_share").length,
    [readyPhotos]
  );
  const liveFailedCount = useMemo(
    () => readyPhotos.filter((r) => r.item?.status === "failed").length,
    [readyPhotos]
  );
  const hasUnenqueuedPicks = useMemo(
    () => readyPhotos.some((r) => !r.item),
    [readyPhotos]
  );

  const destLabel =
    config.destination?.kind === "google_photos"
      ? `Google Photos${config.destination.albumTitle ? ` · ${config.destination.albumTitle}` : ""}`
      : config.destination?.kind === "local_folder"
        ? "Local Export Folder"
        : "Save to Device";

  const needsGoogleReconnect =
    !isDesktop &&
    config.destination?.kind === "google_photos" &&
    !webAuth.connected &&
    (outbox.waitingAuthCount > 0 || liveFailedCount > 0);

  const handleShareReady = async () => {
    if (sharingRef.current) return;
    sharingRef.current = true;
    setSharing(true);
    try {
      const res = await deliverReadyToShareOutboxItems();
      if (res.delivered > 0) {
        showToast(
          `Saved ${res.delivered} photo${res.delivered === 1 ? "" : "s"}`,
          "Delivered & cleared from Outbox",
          "success"
        );
      } else if (res.needsTapAgain) {
        showToast("Ready to Save", "Tap Save again to open Share Sheet", "info");
      }
    } catch (err) {
      showToast("Save failed", err instanceof Error ? err.message : String(err), "error");
    } finally {
      sharingRef.current = false;
      setSharing(false);
    }
  };

  const handleReconnectAndRetry = async () => {
    if (reconnectingRef.current) return;
    reconnectingRef.current = true;
    setReconnecting(true);
    try {
      await signInWithGoogleWeb();
      flushAllOutboxItems();
      showToast("Reconnected Google", "Resuming queued uploads…", "success");
    } catch (err) {
      showToast(
        "Google Sign-In failed",
        err instanceof Error ? err.message : String(err),
        "error"
      );
    } finally {
      reconnectingRef.current = false;
      setReconnecting(false);
    }
  };

  const handleEdit = (photoId: string) => {
    selectPhoto(photoId);
    setActiveModule("develop");
  };

  const handleUndo = async (photo: PhotoRecord) => {
    if (pendingPhotoActionsRef.current.has(photo.id)) return;
    pendingPhotoActionsRef.current.add(photo.id);
    try {
      removeOutboxItem(photo.id);
      await setFlag("none", photo.id);
      showToast("Returned to Review", photo.fileName, "info");
    } catch (err) {
      showToast("Undo failed", err instanceof Error ? err.message : String(err), "error");
    } finally {
      pendingPhotoActionsRef.current.delete(photo.id);
    }
  };

  const handleRetry = (photo: PhotoRecord) => {
    const existing = outbox.byPhotoId.get(photo.id);
    if (existing && (existing.status === "rendering" || existing.status === "uploading")) return;
    if (existing && existing.status === "failed") {
      retryOutboxItem(photo.id);
    } else {
      enqueueApprovedPhoto(photo, config.destination, { skipGrace: true });
    }
  };

  const handleRestoreApprove = async (photo: PhotoRecord) => {
    if (pendingPhotoActionsRef.current.has(photo.id)) return;
    pendingPhotoActionsRef.current.add(photo.id);
    try {
      forgetDiscardedPhoto(photo);
      await setFlag("pick", photo.id);
      enqueueApprovedPhoto(photo, config.destination);
      showToast("Approved → Outbox", photo.fileName, "success");
    } catch (err) {
      showToast("Approve failed", err instanceof Error ? err.message : String(err), "error");
    } finally {
      pendingPhotoActionsRef.current.delete(photo.id);
    }
  };

  return (
    <section className="outbox-shell" data-testid="outbox-view">
      <div className="outbox-header">
        <div className="outbox-filter-tabs" role="tablist" aria-label="Outbox filter">
          <button
            type="button"
            role="tab"
            aria-selected={filter === "ready"}
            data-testid="outbox-tab-ready"
            className={`outbox-tab ${filter === "ready" ? "is-active" : ""}`}
            onClick={() => {
              setUserPickedTab(true);
              setFilter("ready");
            }}
          >
            Ready <span className="tabular-nums">{readyPhotos.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={filter === "delivered"}
            data-testid="outbox-tab-delivered"
            className={`outbox-tab ${filter === "delivered" ? "is-active" : ""}`}
            onClick={() => {
              setUserPickedTab(true);
              setFilter("delivered");
            }}
          >
            Delivered <span className="tabular-nums">{deliveredPhotos.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={filter === "skipped"}
            data-testid="outbox-tab-skipped"
            className={`outbox-tab ${filter === "skipped" ? "is-active" : ""}`}
            onClick={() => {
              setUserPickedTab(true);
              setFilter("skipped");
            }}
          >
            Skipped <span className="tabular-nums">{skippedPhotos.length}</span>
          </button>
        </div>

        <div className="outbox-header-actions">
          <span className="outbox-dest-pill" data-testid="outbox-dest-label">
            → {destLabel}
          </span>
          {needsGoogleReconnect && (
            <button
              type="button"
              className="dk-btn dk-btn-primary"
              data-testid="btn-outbox-reconnect"
              disabled={reconnecting}
              onClick={() => void handleReconnectAndRetry()}
            >
              {reconnecting ? "Signing in…" : "Reconnect Google & Retry"}
            </button>
          )}
          {liveReadyToShareCount > 0 && (
            <button
              type="button"
              className="dk-btn dk-btn-primary"
              data-testid="btn-outbox-share-ready"
              disabled={sharing}
              onClick={() => void handleShareReady()}
            >
              <Share2 size={14} />
              <span>
                {sharing ? "Preparing…" : `Save ${liveReadyToShareCount} Ready`}
              </span>
            </button>
          )}
          {!needsGoogleReconnect &&
            (liveFailedCount > 0 ||
              hasUnenqueuedPicks ||
              (readyPhotos.length > 0 &&
                liveReadyToShareCount === 0 &&
                !config.destination?.autoDeliverOnApprove)) && (
              <button
                type="button"
                className="dk-btn dk-btn-primary"
                data-testid="btn-outbox-send-all"
                onClick={() => {
                  for (const { photo, item } of readyPhotos) {
                    if (!item) enqueueApprovedPhoto(photo, config.destination, { skipGrace: true });
                  }
                  flushAllOutboxItems();
                }}
              >
                <CloudUpload size={14} />
                <span>
                  {liveFailedCount > 0
                    ? `Retry ${liveFailedCount} Failed`
                    : `Send ${readyPhotos.length} Now`}
                </span>
              </button>
            )}
        </div>
      </div>

      <div className="outbox-grid-scroll">
        {filter === "ready" && readyPhotos.length === 0 && (
          <div className="outbox-empty">
            <CheckCircle2 size={28} className="outbox-empty-icon" />
            <h3>Outbox is clear</h3>
            <p>
              Swipe Right on photos in <strong>Review</strong> and they immediately become
              uploadable entities here for <strong>{destLabel}</strong>.
            </p>
            <button
              type="button"
              className="dk-btn dk-btn-primary"
              onClick={() => setActiveModule("inbox")}
            >
              Back to Review
            </button>
          </div>
        )}

        {filter === "delivered" && deliveredPhotos.length === 0 && (
          <div className="outbox-empty">
            <CloudUpload size={28} className="outbox-empty-icon" />
            <h3>No delivered photos yet</h3>
            <p>Approved photos delivered to {destLabel} appear here with permanent receipts.</p>
          </div>
        )}

        {filter === "skipped" && skippedPhotos.length === 0 && (
          <div className="outbox-empty">
            <h3>No skipped photos</h3>
            <p>Swiped-left photos stay non-destructively remembered here and are never deleted.</p>
          </div>
        )}

        <div className="outbox-grid">
          {filter === "ready" &&
            readyPhotos.map(({ photo, item }) => (
              <OutboxPhotoCard
                key={photo.id}
                photo={photo}
                outboxItem={item}
                onEdit={handleEdit}
                onUndo={handleUndo}
                onRetry={handleRetry}
                onRestoreApprove={handleRestoreApprove}
              />
            ))}
          {filter === "delivered" &&
            deliveredPhotos.map(({ photo, item }) => (
              <OutboxPhotoCard
                key={photo.id}
                photo={photo}
                outboxItem={item}
                onEdit={handleEdit}
                onUndo={handleUndo}
                onRetry={handleRetry}
                onRestoreApprove={handleRestoreApprove}
              />
            ))}
          {filter === "skipped" &&
            skippedPhotos.map((photo) => (
              <OutboxPhotoCard
                key={photo.id}
                photo={photo}
                isSkipped
                onEdit={handleEdit}
                onUndo={handleUndo}
                onRetry={handleRetry}
                onRestoreApprove={handleRestoreApprove}
              />
            ))}
        </div>
      </div>
    </section>
  );
};
