import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CheckCircle2, FolderPlus, RefreshCw, Sparkles, Undo2 } from "lucide-react";
import type { CatalogScanReport } from "../types/ipc";
import type { PhotoRecord } from "../types/darkknight";
import { buildChronologicalTriageQueue, filterTriageItems } from "../engine/triageQueue";
import {
  InboxAutoLook,
  applyInboxAutoLook,
  enqueuePreFiltrationAutoEnhance,
  getPreferredAutoLook,
  hasToneOrColorEdits,
  toggleInboxAutoLevel,
  togglePhotoAutoEnhance,
  useTriageAutoEnhanceStatus,
} from "../services/triageAutoEnhance";
import { forgetDiscardedPhoto, rememberDiscardedPhoto } from "../services/discardMemory";
import { enqueueApprovedPhoto, removeOutboxItem, useOutbox } from "../services/outboxStore";
import { usePipelineConfig } from "../services/pipelineConfig";
import { deleteRawOriginalFromIdb } from "../services/backend/browserIdbCache";
import { useCatalog, useUi } from "../store/useDarkKnightStore";
import { useStoreInternals } from "../store/UiContext";
import { InboxStageCanvas } from "./InboxStageCanvas";
import { BurstSiblingThumb, InboxActionDock, InboxLookPopover } from "./InboxSubControls";
import { useInboxKeybindings } from "./useInboxKeybindings";

interface LastSwipeUndo {
  kind: "approve" | "skip";
  photo: PhotoRecord;
  autoSkippedSiblingIds: string[];
  label: string;
}

export const InboxView: React.FC = () => {
  const { isDesktop, setActiveModule, showToast } = useUi();
  const {
    isLoading,
    allPhotos,
    selectedPhotoId,
    selectPhoto,
    setFlag,
    ensureThumbnail,
    ensurePreview,
  } = useCatalog();
  const { backend, bridgeRef, cache } = useStoreInternals();
  const { config } = usePipelineConfig(isDesktop);
  const outbox = useOutbox();
  const autoStatus = useTriageAutoEnhanceStatus();

  const [scanReport, setScanReport] = useState<CatalogScanReport | null>(null);
  const [showAllReviewed, setShowAllReviewed] = useState(false);
  const [activeItemId, setActiveItemId] = useState<string | null>(null);
  const [activePhotoIdx, setActivePhotoIdx] = useState(0);
  const [compareMode, setCompareMode] = useState(false);
  const [lookOpen, setLookOpen] = useState(false);
  const [showBeforeKey, setShowBeforeKey] = useState(false);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [lastUndo, setLastUndo] = useState<LastSwipeUndo | null>(null);
  const undoTimerRef = useRef<number | null>(null);
  const pendingRawPurgeRef = useRef<Set<string>>(new Set());
  const restoredSelectionRef = useRef(false);
  const [lookByPhotoId, setLookByPhotoId] = useState<Record<string, InboxAutoLook>>({});
  const [defaultLook, setDefaultLook] = useState<InboxAutoLook>(() => getPreferredAutoLook());
  const lastScannedKeyRef = useRef<string>("");
  const scanSeqRef = useRef<number>(0);
  const mountedRef = useRef<boolean>(true);
  const allPhotosRef = useRef(allPhotos);
  allPhotosRef.current = allPhotos;

  const flushDeferredRawPurges = useCallback(() => {
    if (isDesktop || pendingRawPurgeRef.current.size === 0) return;
    const ids = Array.from(pendingRawPurgeRef.current);
    pendingRawPurgeRef.current.clear();
    for (const id of ids) {
      void deleteRawOriginalFromIdb(id).catch(() => {});
    }
  }, [isDesktop]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (undoTimerRef.current !== null) window.clearTimeout(undoTimerRef.current);
      flushDeferredRawPurges();
    };
  }, [flushDeferredRawPurges]);

  const photoById = useMemo(() => new Map(allPhotos.map((p) => [p.id, p])), [allPhotos]);
  const catalogIdsKey = useMemo(() => allPhotos.map((p) => p.id).join(","), [allPhotos]);

  const runBurstScan = useCallback(async () => {
    const seq = ++scanSeqRef.current;
    if (allPhotosRef.current.length < 2) { setScanReport(null); return; }
    try {
      const report = await backend.scanCatalogDuplicatesAndIntegrity(10);
      if (mountedRef.current && scanSeqRef.current === seq) setScanReport(report);
    } catch {
      if (mountedRef.current && scanSeqRef.current === seq) setScanReport(null);
    }
  }, [backend]);

  useEffect(() => {
    if (!catalogIdsKey) { lastScannedKeyRef.current = ""; scanSeqRef.current++; setScanReport(null); return; }
    if (catalogIdsKey === lastScannedKeyRef.current) return;
    lastScannedKeyRef.current = catalogIdsKey;
    void runBurstScan();
  }, [catalogIdsKey, runBurstScan]);

  useEffect(() => {
    if (!catalogIdsKey) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      if (controller.signal.aborted) return;
      enqueuePreFiltrationAutoEnhance({
        photos: allPhotosRef.current,
        backend,
        getCachedThumbUrl: (id) => cache.getThumbnail(id)?.dataUrl ?? null,
        getLatestPhoto: (id) => allPhotosRef.current.find((p) => p.id === id) ?? null,
        onPhotoEnhanced: (updated) => bridgeRef.current.patchLocalPhoto(updated),
        signal: controller.signal,
      });
    }, 350);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [catalogIdsKey, backend, bridgeRef, cache]);

  const { items: allItems, stats } = useMemo(
    () => buildChronologicalTriageQueue(allPhotos, scanReport),
    [allPhotos, scanReport]
  );
  const visibleItems = useMemo(
    () => filterTriageItems(allItems, showAllReviewed ? "all" : "pending"),
    [allItems, showAllReviewed]
  );

  // Restore exact Review deck card after returning from Edit -> Done
  useEffect(() => {
    if (restoredSelectionRef.current || !selectedPhotoId || visibleItems.length === 0) return;
    const match = visibleItems.find((i) => i.photoIds.includes(selectedPhotoId));
    restoredSelectionRef.current = true;
    if (match) {
      setActiveItemId(match.id);
      const idx = match.photoIds.indexOf(selectedPhotoId);
      setActivePhotoIdx(idx >= 0 ? idx : 0);
    }
  }, [selectedPhotoId, visibleItems]);

  const activeItemIdx = useMemo(() => {
    if (visibleItems.length === 0) return -1;
    if (activeItemId) {
      const found = visibleItems.findIndex((i) => i.id === activeItemId);
      if (found >= 0) return found;
    }
    return 0;
  }, [activeItemId, visibleItems]);

  const activeItem = activeItemIdx >= 0 ? visibleItems[activeItemIdx] : null;

  useEffect(() => {
    if (activeItem && activeItem.id !== activeItemId) {
      setActiveItemId(activeItem.id);
      setActivePhotoIdx(0);
      setCompareMode(false);
      setLookOpen(false);
    }
  }, [activeItem, activeItemId]);

  const clampedPhotoIdx = activeItem
    ? Math.max(0, Math.min(activePhotoIdx, activeItem.photoIds.length - 1))
    : 0;
  const activePhotoId = activeItem?.photoIds[clampedPhotoIdx] ?? null;
  const activePhoto = activePhotoId ? photoById.get(activePhotoId) ?? null : null;

  const comparePartnerId = useMemo(() => {
    if (!activeItem || !activePhotoId || activeItem.photoIds.length < 2) return null;
    if (activePhotoId !== activeItem.bestPhotoId) return activeItem.bestPhotoId;
    return activeItem.photoIds.find((id) => id !== activePhotoId) ?? null;
  }, [activeItem, activePhotoId]);
  const comparePartnerPhoto = comparePartnerId ? photoById.get(comparePartnerId) ?? null : null;

  useEffect(() => {
    if (activePhotoId) selectPhoto(activePhotoId);
  }, [activePhotoId, selectPhoto]);

  const scheduleUndoPill = useCallback(
    (action: LastSwipeUndo, deferRawPurgeIds: string[] = []) => {
      if (undoTimerRef.current !== null) {
        window.clearTimeout(undoTimerRef.current);
        flushDeferredRawPurges();
      }
      for (const id of deferRawPurgeIds) pendingRawPurgeRef.current.add(id);
      setLastUndo(action);
      undoTimerRef.current = window.setTimeout(() => {
        undoTimerRef.current = null;
        flushDeferredRawPurges();
        if (mountedRef.current) setLastUndo(null);
      }, 5000);
    },
    [flushDeferredRawPurges]
  );

  const advanceToNext = useCallback(
    (delta: -1 | 1) => {
      if (visibleItems.length === 0 || activeItemIdx < 0) return;
      const curItem = visibleItems[activeItemIdx];
      // Step photo-by-photo through similar/burst siblings FIRST so Left/Right never skips over them!
      if (curItem && curItem.photoIds.length > 1) {
        const nextSibIdx = clampedPhotoIdx + delta;
        if (nextSibIdx >= 0 && nextSibIdx < curItem.photoIds.length) {
          setActivePhotoIdx(nextSibIdx);
          setLookOpen(false);
          return;
        }
      }
      const nextItemIdx = activeItemIdx + delta;
      if (nextItemIdx < 0 || nextItemIdx >= visibleItems.length) return;
      const next = visibleItems[nextItemIdx];
      if (next) {
        setActiveItemId(next.id);
        // Going backward into a multi-photo burst lands on its last sibling for seamless linear browsing
        setActivePhotoIdx(delta < 0 && next.photoIds.length > 1 ? next.photoIds.length - 1 : 0);
        setCompareMode(false);
        setLookOpen(false);
      }
    },
    [activeItemIdx, clampedPhotoIdx, visibleItems]
  );

  const destShortLabel =
    config.destination?.kind === "google_photos"
      ? "Google Photos"
      : config.destination?.kind === "local_folder"
        ? "Local Folder"
        : "Outbox";

  const handleKeep = useCallback(async () => {
    if (!activeItem || !activePhoto || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      await setFlag("pick", activePhoto.id);
      enqueueApprovedPhoto(activePhoto, config.destination);
      const autoSkippedSiblingIds: string[] = [];
      if (activeItem.photoIds.length > 1) {
        for (const siblingId of activeItem.photoIds) {
          if (siblingId === activePhoto.id) continue;
          const sib = photoById.get(siblingId);
          if (sib && sib.flag === "none") {
            await setFlag("reject", siblingId);
            rememberDiscardedPhoto(sib);
            autoSkippedSiblingIds.push(siblingId);
          }
        }
      }
      if (!mountedRef.current) return;
      scheduleUndoPill(
        { kind: "approve", photo: activePhoto, autoSkippedSiblingIds, label: `Approved → ${destShortLabel}` },
        autoSkippedSiblingIds
      );
      if (showAllReviewed && activeItemIdx < visibleItems.length - 1) advanceToNext(1);
    } catch (err) {
      if (mountedRef.current) {
        showToast("Approve failed", err instanceof Error ? err.message : String(err), "error");
      }
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  }, [
    activeItem, activeItemIdx, activePhoto, advanceToNext, config.destination,
    destShortLabel, photoById, scheduleUndoPill, setFlag, showAllReviewed, showToast, visibleItems.length,
  ]);

  const handleDiscard = useCallback(async () => {
    if (!activeItem || !activePhoto || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      await setFlag("reject", activePhoto.id);
      rememberDiscardedPhoto(activePhoto);
      if (!mountedRef.current) return;
      scheduleUndoPill(
        { kind: "skip", photo: activePhoto, autoSkippedSiblingIds: [], label: "Skipped" },
        [activePhoto.id]
      );
      if (activeItem.photoIds.length > 1) {
        const nextSib = activeItem.photoIds.findIndex(
          (id, idx) => idx !== clampedPhotoIdx && (photoById.get(id)?.flag ?? "none") !== "reject"
        );
        if (nextSib >= 0) {
          setActivePhotoIdx(nextSib);
          return;
        }
      }
      if (showAllReviewed && activeItemIdx < visibleItems.length - 1) advanceToNext(1);
    } catch (err) {
      if (mountedRef.current) {
        showToast("Skip failed", err instanceof Error ? err.message : String(err), "error");
      }
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  }, [
    activeItem, activeItemIdx, activePhoto, advanceToNext, clampedPhotoIdx,
    photoById, scheduleUndoPill, setFlag, showAllReviewed, showToast, visibleItems.length,
  ]);

  const handleUndoLast = useCallback(async () => {
    if (!lastUndo || busyRef.current) return;
    const action = lastUndo;
    if (undoTimerRef.current !== null) {
      window.clearTimeout(undoTimerRef.current);
      undoTimerRef.current = null;
    }
    pendingRawPurgeRef.current.delete(action.photo.id);
    for (const sibId of action.autoSkippedSiblingIds) pendingRawPurgeRef.current.delete(sibId);
    busyRef.current = true;
    setBusy(true);
    try {
      if (action.kind === "approve") removeOutboxItem(action.photo.id);
      else forgetDiscardedPhoto(action.photo);
      await setFlag("none", action.photo.id);
      for (const sibId of action.autoSkippedSiblingIds) {
        const sib = photoById.get(sibId);
        if (sib) forgetDiscardedPhoto(sib);
        await setFlag("none", sibId);
      }
      const restoredItem = allItems.find((i) => i.photoIds.includes(action.photo.id));
      if (mountedRef.current) {
        setLastUndo(null);
        if (restoredItem) {
          setActiveItemId(restoredItem.id);
          const idx = restoredItem.photoIds.indexOf(action.photo.id);
          setActivePhotoIdx(idx >= 0 ? idx : 0);
        }
        showToast("Undone", action.photo.fileName, "info");
      }
    } catch (err) {
      if (mountedRef.current) {
        showToast("Undo failed", err instanceof Error ? err.message : String(err), "error");
      }
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  }, [allItems, lastUndo, photoById, setFlag, showToast]);

  const handleToggleAuto = useCallback(async () => {
    if (!activePhoto || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      const outcome = await togglePhotoAutoEnhance({
        photo: activePhoto,
        backend,
        cachedThumbUrl: cache.getThumbnail(activePhoto.id)?.dataUrl ?? null,
        look: defaultLook,
        onUpdated: (updated) => bridgeRef.current.patchLocalPhoto(updated),
      });
      if (!mountedRef.current) return;
      if (outcome === "applied") {
        setLookByPhotoId((prev) => ({ ...prev, [activePhoto.id]: defaultLook }));
        showToast("Auto-Enhanced", activePhoto.fileName, "success");
      } else if (outcome === "reset") {
        setLookByPhotoId((prev) => {
          const next = { ...prev };
          delete next[activePhoto.id];
          return next;
        });
        showToast("Original restored", activePhoto.fileName, "info");
      }
    } catch (err) {
      if (mountedRef.current) showToast("Auto-Enhance failed", err instanceof Error ? err.message : String(err), "error");
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  }, [activePhoto, backend, bridgeRef, cache, defaultLook, showToast]);

  const handleSelectLook = useCallback(
    async (look: InboxAutoLook) => {
      if (!activePhoto || busyRef.current) return;
      busyRef.current = true;
      setBusy(true);
      try {
        const applied = await applyInboxAutoLook({
          photo: activePhoto,
          look,
          backend,
          cachedThumbUrl: cache.getThumbnail(activePhoto.id)?.dataUrl ?? null,
          onUpdated: (updated) => bridgeRef.current.patchLocalPhoto(updated),
        });
        if (applied && mountedRef.current) {
          setDefaultLook(look);
          setLookByPhotoId((prev) => ({ ...prev, [activePhoto.id]: look }));
        }
      } catch (err) {
        if (mountedRef.current) showToast("Look failed", err instanceof Error ? err.message : String(err), "error");
      } finally {
        busyRef.current = false;
        if (mountedRef.current) setBusy(false);
      }
    },
    [activePhoto, backend, bridgeRef, cache, showToast]
  );

  const handleAutoLevel = useCallback(async () => {
    if (!activePhoto || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      const res = await toggleInboxAutoLevel({
        photo: activePhoto,
        backend,
        cachedThumbUrl: cache.getThumbnail(activePhoto.id)?.dataUrl ?? null,
        onUpdated: (updated) => bridgeRef.current.patchLocalPhoto(updated),
      });
      if (!mountedRef.current) return;
      if (res.state === "leveled") {
        showToast("Auto-Leveled", `${res.angleDeg > 0 ? "+" : ""}${res.angleDeg.toFixed(1)}°`, "success");
      } else if (res.state === "reset") {
        showToast("Level Reset", "0.0°", "info");
      } else {
        showToast("Already Level", "Horizon looks straight", "info");
      }
    } catch (err) {
      if (mountedRef.current) showToast("Auto-Level failed", err instanceof Error ? err.message : String(err), "error");
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  }, [activePhoto, backend, bridgeRef, cache, showToast]);

  const handleOpenEdit = useCallback(() => {
    if (!activePhoto || busyRef.current) return;
    setLookOpen(false);
    selectPhoto(activePhoto.id);
    setActiveModule("develop");
  }, [activePhoto, selectPhoto, setActiveModule]);

  useInboxKeybindings({
    hasActivePhoto: Boolean(activePhoto),
    isBurstItem: Boolean(activeItem && activeItem.photoIds.length > 1),
    canUndo: Boolean(lastUndo),
    onKeep: () => void handleKeep(),
    onDiscard: () => void handleDiscard(),
    onUndo: () => void handleUndoLast(),
    onNavigate: advanceToNext,
    onToggleCompare: () => setCompareMode((prev) => !prev),
    onToggleAuto: () => void handleToggleAuto(),
    onAutoLevel: () => void handleAutoLevel(),
    onOpenEdit: handleOpenEdit,
    onShowBeforeChange: setShowBeforeKey,
  });

  if (isLoading) {
    return (
      <div className="inbox-workspace workspace-empty" data-testid="inbox-view">
        <p className="empty-subtitle">Preparing your review deck…</p>
      </div>
    );
  }
  if (allPhotos.length === 0) {
    return (
      <div className="inbox-workspace workspace-empty" data-testid="inbox-view">
        <div className="empty-card inbox-empty-card">
          <h2 className="empty-title">Ready for new photos</h2>
          <p className="empty-subtitle">
            Pull photos from your configured source. Every shot auto-enhances in the background — swipe Right to approve straight into your Outbox.
          </p>
          <div className="inbox-empty-actions">
            <button type="button" data-testid="btn-inbox-import" className="dk-btn dk-btn-primary inbox-empty-cta" onClick={() => window.dispatchEvent(new Event("dk-trigger-device-picker"))}>
              <FolderPlus size={16} /><span>Pull Photos</span>
            </button>
            <button type="button" className="dk-btn dk-btn-secondary inbox-empty-cta" onClick={() => setActiveModule("pipeline")}>
              <RefreshCw size={15} /><span>Pipeline Settings</span>
            </button>
          </div>
        </div>
      </div>
    );
  }

  const isBurstItem = Boolean(activeItem && activeItem.photoIds.length > 1);
  const isActiveBestPick = Boolean(isBurstItem && activePhoto && activeItem && activePhoto.id === activeItem.bestPhotoId);
  const isActiveAutoEnhanced = activePhoto ? hasToneOrColorEdits(activePhoto.edits) : false;
  const activeLook: InboxAutoLook | null = activePhoto
    ? activePhoto.edits.bwEnabled
      ? "bw"
      : lookByPhotoId[activePhoto.id] ?? (isActiveAutoEnhanced ? defaultLook : null)
    : null;
  const progressPct = stats.totalItems > 0 ? Math.round((stats.reviewedItems / stats.totalItems) * 100) : 0;

  return (
    <div className="inbox-workspace is-clean-deck" data-testid="inbox-view">
      <div className="deck-progress-hairline" aria-hidden="true">
        <div className="deck-progress-fill" style={{ width: `${progressPct}%` }} />
      </div>

      <div className="deck-floating-hud">
        <span className="deck-counter-pill tabular-nums" data-testid="inbox-progress-text">
          {showAllReviewed ? `${Math.max(1, activeItemIdx + 1)} / ${visibleItems.length}` : `${stats.pendingItems} left`}
          {isBurstItem && activeItem && (
            <span className="deck-burst-counter">
              · {clampedPhotoIdx + 1}/{activeItem.photoIds.length}
            </span>
          )}
          {autoStatus.active && (
            <span className="deck-auto-dot" title={`Auto ${autoStatus.completed}/${autoStatus.total}`}>
              <Sparkles size={10} />
            </span>
          )}
        </span>
        {lastUndo && (
          <button
            type="button"
            className="deck-undo-pill"
            data-testid="btn-inbox-undo"
            onClick={() => void handleUndoLast()}
          >
            <span className="deck-undo-label">{lastUndo.label}</span>
            <span className="deck-undo-cta">
              <Undo2 size={12} /> Undo
            </span>
          </button>
        )}
      </div>

      <div className="inbox-stage-column is-clean-stage">
        {activeItem && activePhoto ? (
          <>
            <InboxStageCanvas
              activePhoto={activePhoto}
              comparePartnerPhoto={comparePartnerPhoto}
              compareMode={compareMode}
              showBeforeExternal={showBeforeKey}
              activeAssessment={activeItem.assessments[activePhoto.id] ?? null}
              partnerAssessment={comparePartnerPhoto ? activeItem.assessments[comparePartnerPhoto.id] ?? null : null}
              isBestPick={isActiveBestPick}
              partnerIsBestPick={Boolean(comparePartnerPhoto && comparePartnerPhoto.id === activeItem.bestPhotoId)}
              hasPrev={clampedPhotoIdx > 0 || activeItemIdx > 0}
              hasNext={
                clampedPhotoIdx < activeItem.photoIds.length - 1 ||
                activeItemIdx < visibleItems.length - 1
              }
              ensurePreview={ensurePreview}
              onNavigate={advanceToNext}
              onSwipeKeep={() => void handleKeep()}
              onSwipeDiscard={() => void handleDiscard()}
            />

            {isBurstItem && (
              <div className="inbox-burst-strip" data-testid="inbox-burst-strip">
                {activeItem.photoIds.map((pid, idx) => {
                  const p = photoById.get(pid);
                  if (!p) return null;
                  return (
                    <BurstSiblingThumb
                      key={pid}
                      photoId={pid}
                      fileName={p.fileName}
                      isSelected={idx === clampedPhotoIdx}
                      isBest={pid === activeItem.bestPhotoId}
                      flag={p.flag}
                      ensureThumbnail={ensureThumbnail}
                      onClick={() => setActivePhotoIdx(idx)}
                    />
                  );
                })}
              </div>
            )}

            <div className="inbox-dock-anchor">
              {lookOpen && (
                <InboxLookPopover
                  activeLook={activeLook}
                  straightenDeg={activePhoto.edits.straighten}
                  isAutoEnhanced={isActiveAutoEnhanced}
                  busy={busy}
                  onSelectLook={(look) => void handleSelectLook(look)}
                  onToggleAuto={() => void handleToggleAuto()}
                  onAutoLevel={() => void handleAutoLevel()}
                  onClose={() => setLookOpen(false)}
                />
              )}
              <InboxActionDock
                activeFlag={activePhoto.flag}
                isBurstItem={isBurstItem}
                isBestPick={isActiveBestPick}
                compareMode={compareMode}
                isAutoEnhanced={isActiveAutoEnhanced}
                lookOpen={lookOpen}
                busy={busy}
                onDiscard={() => void handleDiscard()}
                onToggleCompare={() => setCompareMode((prev) => !prev)}
                onToggleLook={() => setLookOpen((prev) => !prev)}
                onKeep={() => void handleKeep()}
                onOpenEdit={handleOpenEdit}
              />
            </div>
          </>
        ) : (
          <div className="inbox-filtered-empty" data-testid="inbox-filtered-empty">
            <CheckCircle2 size={32} className="outbox-empty-icon" />
            <h3>All caught up!</h3>
            <p className="empty-subtitle">{stats.keptPhotos} approved · {stats.discardedPhotos} skipped (originals stay untouched).</p>
            <div className="inbox-empty-actions">
              <button type="button" data-testid="btn-inbox-go-picks" className="dk-btn dk-btn-primary" onClick={() => setActiveModule("library")}>
                Open Outbox {outbox.activePendingCount > 0 ? `(${outbox.activePendingCount})` : ""}
              </button>
              <button type="button" className="dk-btn dk-btn-secondary" onClick={() => window.dispatchEvent(new Event("dk-trigger-device-picker"))}>
                Pull More Photos
              </button>
              {stats.totalItems > 0 && (
                <button type="button" className="pipeline-sandbox-link" onClick={() => setShowAllReviewed(true)}>
                  Browse reviewed photos
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
