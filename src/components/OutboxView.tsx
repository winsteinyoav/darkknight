import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  CheckCircle2,
  ClipboardCopy,
  CloudUpload,
  Loader2,
  Share2,
  Trash2,
} from "lucide-react";
import { formatFileSize, type PhotoRecord } from "../types/darkknight";
import type { OutboxItem } from "../types/pipeline";
import { useCatalog, useUi } from "../store/useDarkKnightStore";
import { useStoreInternals } from "../store/UiContext";
import { forgetDiscardedPhoto } from "../services/discardMemory";
import {
  unstageFromCleanupTrash,
  useCleanupTrashIds,
} from "../services/cleanupTrashStore";
import {
  preloadGisScript,
  signInWithGoogleWeb,
  useGoogleWebAuth,
} from "../services/googleWebAuth";
import {
  getMaxShareBatchSize,
  isIosShareEnvironment,
} from "../services/backend/browserOutboxBlobs";
import {
  consumePendingOutboxTab,
  deliverReadyToShareOutboxItems,
  enqueueApprovedPhoto,
  flushAllOutboxItems,
  OutboxTabKind,
  prewarmReadyOutboxBlobs,
  removeOutboxItem,
  retryOutboxItem,
  setPendingOutboxTab,
  useOutbox,
} from "../services/outboxStore";
import { usePipelineConfig } from "../services/pipelineConfig";
import {
  classifyTrashCandidates,
  copyPhotoChecklistToClipboard,
  executeSafePhotoTrash,
} from "../services/trashExecution";
import { OutboxPhotoCard } from "./OutboxPhotoCard";
import { TrashConfirmModal } from "./TrashConfirmModal";
import {
  ensureRustGoogleSessionToken,
  hasAndroidAuthBridge,
  isAndroidNativeRuntime,
  startAndroidOAuthFlow,
  useAndroidAuthStatus,
} from "../services/androidNativeBridge";

export const OutboxView: React.FC = () => {
  const { isDesktop, setActiveModule, showToast } = useUi();
  const { allPhotos, selectPhoto, setFlag } = useCatalog();
  const { backend, bridgeRef } = useStoreInternals();
  const outbox = useOutbox();
  const { config } = usePipelineConfig(isDesktop);
  const stagedTrashIds = useCleanupTrashIds();
  const webAuth = useGoogleWebAuth();
  const androidAuth = useAndroidAuthStatus();

  const [filter, setFilter] = useState<OutboxTabKind>(
    () => consumePendingOutboxTab() ?? "ready"
  );
  const [userPickedTab, setUserPickedTab] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const [trashing, setTrashing] = useState(false);
  const [trashProgress, setTrashProgress] = useState<{ completed: number; total: number } | null>(
    null
  );
  const [trashConfirmOpen, setTrashConfirmOpen] = useState(false);
  const [resumeTick, setResumeTick] = useState(0);
  const sharingRef = useRef(false);
  const reconnectingRef = useRef(false);
  const pendingPhotoActionsRef = useRef<Set<string>>(new Set());
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const observerRef = useRef<IntersectionObserver | null>(null);
  const visibilityCallbacksRef = useRef(new WeakMap<Element, (visible: boolean) => void>());
  const pendingObserveRef = useRef<Set<Element>>(new Set());
  const filterRef = useRef<OutboxTabKind>(filter);
  const outboxByPhotoIdRef = useRef(outbox.byPhotoId);
  const destinationRef = useRef(config.destination);
  filterRef.current = filter;
  outboxByPhotoIdRef.current = outbox.byPhotoId;
  destinationRef.current = config.destination;

  useEffect(() => {
    if (typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        const callbacks = visibilityCallbacksRef.current;
        for (const entry of entries) {
          const cb = callbacks.get(entry.target);
          if (cb) cb(entry.isIntersecting);
        }
      },
      {
        root: scrollContainerRef.current,
        rootMargin: "320px 0px",
        threshold: 0,
      }
    );
    observerRef.current = observer;
    for (const el of pendingObserveRef.current) {
      observer.observe(el);
    }
    pendingObserveRef.current.clear();
    return () => {
      observer.disconnect();
      if (observerRef.current === observer) {
        observerRef.current = null;
      }
    };
  }, []);

  const registerCardVisibility = useCallback(
    (el: HTMLElement, onVisibleChange: (visible: boolean) => void): (() => void) => {
      if (typeof IntersectionObserver === "undefined") {
        onVisibleChange(true);
        return () => {};
      }
      visibilityCallbacksRef.current.set(el, onVisibleChange);
      const observer = observerRef.current;
      if (observer) {
        observer.observe(el);
      } else {
        pendingObserveRef.current.add(el);
      }
      return () => {
        visibilityCallbacksRef.current.delete(el);
        pendingObserveRef.current.delete(el);
        observerRef.current?.unobserve(el);
      };
    },
    []
  );

  useEffect(() => {
    if (typeof document === "undefined" || typeof window === "undefined") return;
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        setResumeTick((t) => t + 1);
      }
    };
    const onPageShow = () => {
      if (document.visibilityState !== "hidden") {
        setResumeTick((t) => t + 1);
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("pageshow", onPageShow);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pageshow", onPageShow);
    };
  }, []);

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
      if (photo && photo.flag === "pick") {
        list.push({ photo, item });
        seen.add(photo.id);
      }
    }
    for (const p of allPhotos) {
      if (
        p.flag === "pick" &&
        !seen.has(p.id) &&
        outbox.byPhotoId.get(p.id)?.status !== "delivered"
      ) {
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

  const stagedDeletePhotos = useMemo(
    () => skippedPhotos.filter((p) => stagedTrashIds.has(p.id)),
    [skippedPhotos, stagedTrashIds]
  );
  const trashPlan = useMemo(
    () => classifyTrashCandidates(stagedDeletePhotos, isDesktop),
    [stagedDeletePhotos, isDesktop]
  );
  const isAndroidNative = isAndroidNativeRuntime();
  const trashDestinationLabel =
    isAndroidNative && trashPlan.diskCount > 0 && trashPlan.driveCount === 0
      ? "Android Trash"
      : isAndroidNative && trashPlan.diskCount > 0 && trashPlan.driveCount > 0
        ? "Android Trash & Google Drive Trash"
        : trashPlan.destinationLabel;

  useEffect(() => {
    prewarmReadyOutboxBlobs();
    if (!isDesktop) preloadGisScript();
  }, [isDesktop, outbox.readyToShareCount]);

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
      : isAndroidNativeRuntime()
        ? `Android Gallery · Pictures/${config.destination?.albumTitle?.trim() || "DarkKnight"}`
        : config.destination?.kind === "local_folder"
          ? "Local Export Folder"
          : "Save to Device";

  const needsGoogleReconnect =
    config.destination?.kind === "google_photos" &&
    (outbox.waitingAuthCount > 0 || liveFailedCount > 0) &&
    (isAndroidNative
      ? hasAndroidAuthBridge() && !androidAuth?.connected
      : !isDesktop && !webAuth.connected);

  const handleShareReady = async () => {
    if (sharingRef.current) return;
    sharingRef.current = true;
    setSharing(true);
    try {
      const res = await deliverReadyToShareOutboxItems();
      if (res.delivered > 0) {
        if (res.remainingReady > 0) {
          showToast(
            `Saved ${res.delivered} ${res.delivered === 1 ? "photo" : "photos"} · ${res.remainingReady} more ready`,
            "Tap Save again for the next batch",
            "success"
          );
        } else {
          showToast(
            `Saved ${res.delivered} photo${res.delivered === 1 ? "" : "s"}`,
            "Delivered & cleared from Output",
            "success"
          );
        }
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
      if (isAndroidNative && hasAndroidAuthBridge()) {
        await startAndroidOAuthFlow();
        const pushToken = backend.setGoogleSessionToken
          ? (p: { accessToken: string; expiresInSec?: number }) => backend.setGoogleSessionToken!(p)
          : undefined;
        await ensureRustGoogleSessionToken(false, pushToken).catch(() => {});
      } else {
        await signInWithGoogleWeb();
      }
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

  const handleEdit = useCallback(
    (photoId: string) => {
      setPendingOutboxTab(filterRef.current);
      selectPhoto(photoId);
      setActiveModule("develop");
    },
    [selectPhoto, setActiveModule]
  );

  const handleUndo = useCallback(
    async (photo: PhotoRecord) => {
      if (pendingPhotoActionsRef.current.has(photo.id)) return;
      pendingPhotoActionsRef.current.add(photo.id);
      try {
        await setFlag("none", photo.id);
        if (outboxByPhotoIdRef.current.get(photo.id)?.status !== "delivered") {
          removeOutboxItem(photo.id);
        }
        unstageFromCleanupTrash([photo.id]);
        forgetDiscardedPhoto(photo);
        showToast("Returned to Review", photo.fileName, "info");
      } catch (err) {
        showToast("Undo failed", err instanceof Error ? err.message : String(err), "error");
      } finally {
        pendingPhotoActionsRef.current.delete(photo.id);
      }
    },
    [setFlag, showToast]
  );

  const handleRetry = useCallback((photo: PhotoRecord) => {
    const existing = outboxByPhotoIdRef.current.get(photo.id);
    if (existing && (existing.status === "rendering" || existing.status === "uploading")) return;
    if (existing && existing.status === "failed") {
      retryOutboxItem(photo.id);
    } else {
      enqueueApprovedPhoto(photo, destinationRef.current, { skipGrace: true });
    }
  }, []);

  const handleRestoreApprove = useCallback(
    async (photo: PhotoRecord) => {
      if (pendingPhotoActionsRef.current.has(photo.id)) return;
      pendingPhotoActionsRef.current.add(photo.id);
      try {
        await setFlag("pick", photo.id);
        unstageFromCleanupTrash([photo.id]);
        forgetDiscardedPhoto(photo);
        enqueueApprovedPhoto(photo, destinationRef.current);
        showToast("Approved → Output", photo.fileName, "success");
      } catch (err) {
        showToast("Approve failed", err instanceof Error ? err.message : String(err), "error");
      } finally {
        pendingPhotoActionsRef.current.delete(photo.id);
      }
    },
    [setFlag, showToast]
  );

  const handleCopyDeleteChecklist = async () => {
    if (trashPlan.browserLocalPhotos.length === 0) return;
    const ok = await copyPhotoChecklistToClipboard(
      "DarkKnight Delete List",
      trashPlan.browserLocalPhotos,
      false
    );
    showToast(
      ok ? "Delete list copied" : "Copy unavailable",
      `${trashPlan.browserLocalPhotos.length} ${trashPlan.browserLocalPhotos.length === 1 ? "filename" : "filenames"} ${ok ? "copied" : "listed"}`,
      ok ? "success" : "info"
    );
  };

  const handleExecuteSourceDelete = async () => {
    if (trashing || trashPlan.deletablePhotos.length === 0) return;
    setTrashConfirmOpen(false);
    setTrashing(true);
    setTrashProgress({ completed: 0, total: trashPlan.deletablePhotos.length });
    try {
      const outcome = await executeSafePhotoTrash({
        photos: trashPlan.deletablePhotos,
        backend,
        refreshCatalog: () => bridgeRef.current.refreshCatalog(),
        onProgress: (completed, total) => setTrashProgress({ completed, total }),
      });
      if (!outcome.ok) {
        if (outcome.reason === "missing_google_client_id") {
          showToast(
            "Google App ID needed",
            "Configure Google Sign-In in Settings to move Drive RAW/source files to Drive Trash.",
            "error"
          );
        }
        return;
      }
      const { result, queuedDriveTrashCount, statusMessage } = outcome;
      if (queuedDriveTrashCount && queuedDriveTrashCount > 0) {
        showToast(
          statusMessage || "Queued for Drive Trash on Wi-Fi",
          `${queuedDriveTrashCount} Drive ${queuedDriveTrashCount === 1 ? "photo" : "photos"} will move to Google Drive Trash automatically on Wi-Fi.`,
          "info"
        );
      } else if (result.failed.length > 0) {
        showToast(
          result.trashedIds.length > 0
            ? `Moved ${result.trashedIds.length} to ${trashDestinationLabel} · ${result.failed.length} skipped`
            : "Could not delete source files",
          result.failed[0]?.error,
          result.trashedIds.length > 0 ? "info" : "error"
        );
      } else if (result.trashedIds.length > 0) {
        const movedCount = result.trashedIds.length;
        showToast(
          `Moved ${movedCount} source ${movedCount === 1 ? "file" : "files"} to ${trashDestinationLabel}`,
          `Freed ${formatFileSize(result.freedBytes)} · Kept RAWs untouched`,
          "success"
        );
      }
    } catch (err) {
      showToast("Delete failed", err instanceof Error ? err.message : String(err), "error");
    } finally {
      setTrashing(false);
      setTrashProgress(null);
    }
  };

  const selectTab = (next: OutboxTabKind) => {
    setUserPickedTab(true);
    setFilter(next);
  };

  const maxShareBatch = getMaxShareBatchSize();
  const shareReadyLabel =
    isIosShareEnvironment() || liveReadyToShareCount <= maxShareBatch
      ? `Save ${liveReadyToShareCount} Ready`
      : `Save ${maxShareBatch} of ${liveReadyToShareCount}`;

  const activeOutboxList = filter === "ready" ? readyPhotos : deliveredPhotos;

  return (
    <section className="outbox-shell" data-testid="outbox-view">
      <div className="outbox-header">
        <div className="outbox-filter-tabs" role="tablist" aria-label="Output filter">
          <button
            type="button"
            role="tab"
            aria-selected={filter === "ready"}
            data-testid="outbox-tab-ready"
            className={`outbox-tab ${filter === "ready" ? "is-active" : ""}`}
            onClick={() => selectTab("ready")}
          >
            Ready <span className="tabular-nums">{readyPhotos.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={filter === "delivered"}
            data-testid="outbox-tab-delivered"
            className={`outbox-tab ${filter === "delivered" ? "is-active" : ""}`}
            onClick={() => selectTab("delivered")}
          >
            Delivered <span className="tabular-nums">{deliveredPhotos.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={filter === "skipped"}
            data-testid="outbox-tab-skipped"
            className={`outbox-tab ${filter === "skipped" ? "is-active" : ""}`}
            onClick={() => selectTab("skipped")}
          >
            To Delete <span className="tabular-nums">{skippedPhotos.length}</span>
          </button>
        </div>

        <div className="outbox-header-actions">
          {filter === "skipped" && trashPlan.deletablePhotos.length > 0 && (
            <button
              type="button"
              className="dk-btn dk-btn-danger"
              data-testid="btn-outbox-delete-sources"
              disabled={trashing}
              onClick={() => setTrashConfirmOpen(true)}
            >
              {trashing ? <Loader2 size={14} className="spin" /> : <Trash2 size={14} />}
              <span>
                {trashing
                  ? trashProgress && trashProgress.total > 0
                    ? `Deleting ${trashProgress.completed} / ${trashProgress.total}…`
                    : "Deleting…"
                  : `Delete ${trashPlan.deletablePhotos.length} Source ${
                      trashPlan.deletablePhotos.length === 1 ? "File" : "Files"
                    } (${formatFileSize(trashPlan.deletableBytes)})`}
              </span>
            </button>
          )}
          {filter === "skipped" && trashPlan.browserLocalCount > 0 && (
            <button
              type="button"
              className="dk-btn dk-btn-secondary"
              data-testid="btn-outbox-copy-delete-list"
              onClick={() => void handleCopyDeleteChecklist()}
            >
              <ClipboardCopy size={14} />
              <span>Copy Delete List ({trashPlan.browserLocalCount})</span>
            </button>
          )}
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
              <span>{sharing ? "Preparing…" : shareReadyLabel}</span>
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

      <div className="outbox-grid-scroll" ref={scrollContainerRef}>
        {filter === "ready" && readyPhotos.length === 0 && (
          <div className="outbox-empty">
            <CheckCircle2 size={28} className="outbox-empty-icon" />
            <h3>Output is clear</h3>
            <p>
              Swipe Right on photos in <strong>Review</strong> to queue keepers here for{" "}
              <strong>{destLabel}</strong>.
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
            <h3>No source files queued to delete</h3>
            <p>
              Left-swiped RAW/source photos appear here for safe{" "}
              {isAndroidNative ? "Android Trash" : "Recycle Bin / Drive Trash"} review.
              Kept photos always keep both their RAW original and delivered final.
            </p>
          </div>
        )}

        <div className="outbox-grid">
          {filter !== "skipped"
            ? activeOutboxList.map(({ photo, item }) => (
                <OutboxPhotoCard
                  key={photo.id}
                  photo={photo}
                  outboxItem={item}
                  resumeTick={resumeTick}
                  registerVisibility={registerCardVisibility}
                  onEdit={handleEdit}
                  onUndo={handleUndo}
                  onRetry={handleRetry}
                  onRestoreApprove={handleRestoreApprove}
                />
              ))
            : skippedPhotos.map((photo) => (
                <OutboxPhotoCard
                  key={photo.id}
                  photo={photo}
                  isSkipped
                  isStagedDelete={stagedTrashIds.has(photo.id)}
                  resumeTick={resumeTick}
                  registerVisibility={registerCardVisibility}
                  onEdit={handleEdit}
                  onUndo={handleUndo}
                  onRetry={handleRetry}
                  onRestoreApprove={handleRestoreApprove}
                />
              ))}
        </div>
      </div>

      <TrashConfirmModal
        open={trashConfirmOpen}
        busy={trashing}
        photos={trashPlan.deletablePhotos}
        destinationLabel={trashDestinationLabel}
        ariaLabel="Confirm Move Source Files to Trash"
        modalTestId="outbox-trash-confirm-modal"
        cancelTestId="btn-outbox-trash-cancel"
        confirmTestId="btn-outbox-trash-confirm"
        title={
          <>
            Move {trashPlan.deletablePhotos.length} rejected source{" "}
            {trashPlan.deletablePhotos.length === 1 ? "file" : "files"} to{" "}
            {trashDestinationLabel}?
          </>
        }
        body={
          <>
            This moves{" "}
            <strong>
              {trashPlan.deletablePhotos.length} rejected RAW/source{" "}
              {trashPlan.deletablePhotos.length === 1 ? "file" : "files"}
            </strong>{" "}
            (<strong>{formatFileSize(trashPlan.deletableBytes)}</strong>) to{" "}
            <strong>{trashDestinationLabel}</strong> (recoverable). All kept photos preserve
            both their original RAW files and delivered finals.
          </>
        }
        onCancel={() => setTrashConfirmOpen(false)}
        onConfirm={() => void handleExecuteSourceDelete()}
      />
    </section>
  );
};
