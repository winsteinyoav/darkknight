import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Sparkles, Trash2, Undo2 } from "lucide-react";
import type { CatalogScanReport } from "../types/ipc";
import { formatFileSize, type PhotoRecord } from "../types/darkknight";
import {
  buildChronologicalTriageQueue,
  filterTriageItems,
  resolveStableActiveSelection,
  stepCyclicTriagePhoto,
} from "../engine/triageQueue";
import { useIsSyncing } from "../services/syncStatusStore";
import {
  InboxAutoLook,
  applyInboxAutoLook,
  burstSensitivityToMaxHamming,
  getAppliedAutoLook,
  getHighlightBlinkiesEnabled,
  hasToneOrColorEdits,
  setHighlightBlinkiesEnabled,
  toggleInboxAutoLevel,
  togglePhotoAutoEnhance,
  useBurstSensitivity,
  useHighlightBlinkies,
  usePreferredAutoLook,
  useTriageAutoEnhanceStatus,
} from "../services/triageAutoEnhance";
import { forgetDiscardedPhoto } from "../services/discardMemory";
import {
  enqueueApprovedPhoto,
  reconcileOutboxPhotoEdits,
  removeOutboxItem,
  setPendingOutboxTab,
  useOutbox,
} from "../services/outboxStore";
import { usePipelineConfig } from "../services/pipelineConfig";
import {
  stageForCleanupTrash,
  unstageFromCleanupTrash,
  useCleanupTrashIds,
} from "../services/cleanupTrashStore";
import { useCatalog, useUi } from "../store/useDarkKnightStore";
import { useStoreInternals } from "../store/UiContext";
import { InboxStageCanvas } from "./InboxStageCanvas";
import { BrandLogo } from "./BrandLogo";
import {
  BurstSiblingThumb,
  InboxActionDock,
  InboxAllCaughtUp,
  InboxEmptyDeck,
  InboxLookPopover,
} from "./InboxSubControls";
import {
  readInboxResumePhotoId,
  saveInboxResumePhotoId,
  useInboxBackgroundCache,
} from "./useInboxBackgroundCache";
import { useInboxKeybindings } from "./useInboxKeybindings";
import { useActivePhotoQualityAssessment } from "./useActivePhotoQualityAssessment";

interface LastSwipeUndo {
  kind: "approve" | "skip";
  photo: PhotoRecord;
  autoSkippedSiblingIds: string[];
  label: string;
}

const AutoPolishIndicator: React.FC = React.memo(() => {
  const autoStatus = useTriageAutoEnhanceStatus();
  if (!autoStatus.active) return null;
  return (
    <span className="deck-auto-dot" title={`Auto ${autoStatus.completed}/${autoStatus.total}`}>
      <Sparkles size={10} />
    </span>
  );
});
AutoPolishIndicator.displayName = "AutoPolishIndicator";

export const InboxView: React.FC = () => {
  const { isDesktop, setActiveModule, showToast } = useUi();
  const {
    isLoading,
    allPhotos,
    selectPhoto,
    setFlag,
    setFlagsBatch,
    ensureThumbnail,
    ensurePreview,
  } = useCatalog();
  const { backend, bridgeRef, cache } = useStoreInternals();
  const { config } = usePipelineConfig(isDesktop);
  const cleanupTrashIds = useCleanupTrashIds();
  const outbox = useOutbox();
  const isSyncing = useIsSyncing();
  const wasSyncingRef = useRef<boolean>(isSyncing);

  const [scanReport, setScanReport] = useState<CatalogScanReport | null>(null);
  const [showAllReviewed, setShowAllReviewed] = useState(false);
  // Single atomic source of truth for which photo the user is viewing:
  // anchoring directly on photoId prevents teleports when live sync inserts earlier photos,
  // merges solo photos into bursts, re-ranks burst siblings, or renumbers dup_group IDs.
  const [pinnedPhotoId, setPinnedPhotoId] = useState<string | null>(() => readInboxResumePhotoId());
  const lastValidItemIdxRef = useRef<number>(0);
  const [compareMode, setCompareMode] = useState(false);
  const highlightBlinkies = useHighlightBlinkies();
  const [lookOpen, setLookOpen] = useState(false);
  const [showBeforeKey, setShowBeforeKey] = useState(false);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [lastUndo, setLastUndo] = useState<LastSwipeUndo | null>(null);
  const undoTimerRef = useRef<number | null>(null);
  const [lookByPhotoId, setLookByPhotoId] = useState<Record<string, InboxAutoLook>>({});
  const defaultLook = usePreferredAutoLook();
  const burstSensitivity = useBurstSensitivity();
  const lastScannedKeyRef = useRef<string>("");
  const scanSeqRef = useRef<number>(0);
  const mountedRef = useRef<boolean>(true);
  const allPhotosRef = useRef(allPhotos);
  allPhotosRef.current = allPhotos;

  const toggleHighlightBlinkies = useCallback(() => {
    setHighlightBlinkiesEnabled(!getHighlightBlinkiesEnabled());
  }, []);

  const pinPhoto = useCallback((photoId: string | null) => {
    setPinnedPhotoId(photoId);
    if (photoId) saveInboxResumePhotoId(photoId);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (undoTimerRef.current !== null) window.clearTimeout(undoTimerRef.current);
    };
  }, []);

  const photoById = useMemo(() => new Map(allPhotos.map((p) => [p.id, p])), [allPhotos]);
  const catalogIdsKey = useMemo(() => allPhotos.map((p) => p.id).join(","), [allPhotos]);

  const runBurstScan = useCallback(async () => {
    const seq = ++scanSeqRef.current;
    if (allPhotosRef.current.length < 2) { setScanReport(null); return; }
    try {
      const report = await backend.scanCatalogDuplicatesAndIntegrity(
        burstSensitivityToMaxHamming(burstSensitivity)
      );
      if (mountedRef.current && scanSeqRef.current === seq) setScanReport(report);
    } catch {
      if (mountedRef.current && scanSeqRef.current === seq) setScanReport(null);
    }
  }, [backend, burstSensitivity]);

  useEffect(() => {
    const syncJustFinished = wasSyncingRef.current && !isSyncing;
    wasSyncingRef.current = isSyncing;
    const scanKey = `${catalogIdsKey}|${burstSensitivity}`;
    if (!catalogIdsKey) { lastScannedKeyRef.current = ""; scanSeqRef.current++; setScanReport(null); return; }
    if (scanKey === lastScannedKeyRef.current) return;
    // While actively downloading photos from Drive/image.canon, throttle burst clustering to
    // 6s intervals (with an immediate final pass once sync finishes) so browsing stays calm.
    const delayMs = isSyncing
      ? 6000
      : syncJustFinished
        ? 0
        : allPhotosRef.current.length > 16
          ? 450
          : 0;
    if (delayMs === 0) {
      lastScannedKeyRef.current = scanKey;
      void runBurstScan();
      return;
    }
    const timer = window.setTimeout(() => {
      lastScannedKeyRef.current = scanKey;
      void runBurstScan();
    }, delayMs);
    return () => window.clearTimeout(timer);
  }, [catalogIdsKey, burstSensitivity, runBurstScan, isSyncing]);

  const { items: allItems, stats } = useMemo(
    () => buildChronologicalTriageQueue(allPhotos, scanReport),
    [allPhotos, scanReport]
  );
  const allOrderedPhotoIds = useMemo(
    () => allItems.flatMap((i) => i.photoIds),
    [allItems]
  );
  const visibleItems = useMemo(
    () => filterTriageItems(allItems, showAllReviewed ? "all" : "pending"),
    [allItems, showAllReviewed]
  );
  const visiblePhotoCount = useMemo(
    () => visibleItems.reduce((sum, item) => sum + item.photoIds.length, 0),
    [visibleItems]
  );

  const resolvedSelection = useMemo(
    () => resolveStableActiveSelection(visibleItems, pinnedPhotoId, lastValidItemIdxRef.current),
    [pinnedPhotoId, visibleItems]
  );
  const activeItemIdx = resolvedSelection.itemIdx;
  const activeItem = activeItemIdx >= 0 ? visibleItems[activeItemIdx] : null;
  const clampedPhotoIdx = resolvedSelection.photoIdx;
  const activePhotoId = resolvedSelection.photoId;
  const activePhoto = activePhotoId ? photoById.get(activePhotoId) ?? null : null;
  if (activeItemIdx >= 0) {
    lastValidItemIdxRef.current = activeItemIdx;
  }

  const pixelScannedPhotoIds = useMemo(() => {
    const ids = new Set<string>();
    for (const g of scanReport?.groups ?? []) {
      for (const a of g.assessments ?? []) ids.add(a.photoId);
    }
    return ids;
  }, [scanReport]);

  useEffect(() => {
    if (activePhotoId && activePhotoId !== pinnedPhotoId) {
      setPinnedPhotoId(activePhotoId);
      setCompareMode(false);
      setLookOpen(false);
    }
    if (activePhotoId) {
      saveInboxResumePhotoId(activePhotoId);
    }
  }, [activePhotoId, pinnedPhotoId]);

  const comparePartnerId = useMemo(() => {
    if (!activeItem || !activePhotoId || activeItem.photoIds.length < 2) return null;
    if (activePhotoId !== activeItem.bestPhotoId) return activeItem.bestPhotoId;
    return activeItem.photoIds.find((id) => id !== activePhotoId) ?? null;
  }, [activeItem, activePhotoId]);
  const comparePartnerPhoto = comparePartnerId ? photoById.get(comparePartnerId) ?? null : null;

  const { nextKeepPhoto, nextDiscardPhoto } = useMemo(() => {
    if (!activeItem || activeItemIdx < 0) {
      return { nextKeepPhoto: null, nextDiscardPhoto: null };
    }
    const neighbor = visibleItems[activeItemIdx + 1] ?? visibleItems[activeItemIdx - 1] ?? null;
    const neighborPhoto = neighbor?.photoIds[0] ? photoById.get(neighbor.photoIds[0]) ?? null : null;
    let discardTarget = neighborPhoto;
    if (activeItem.photoIds.length > 1) {
      const nextSibId = activeItem.photoIds.find(
        (id, idx) => idx !== clampedPhotoIdx && (photoById.get(id)?.flag ?? "none") !== "reject"
      );
      if (nextSibId) discardTarget = photoById.get(nextSibId) ?? neighborPhoto;
    }
    return { nextKeepPhoto: neighborPhoto, nextDiscardPhoto: discardTarget };
  }, [activeItem, activeItemIdx, clampedPhotoIdx, photoById, visibleItems]);

  const activeQualityAssessment = useActivePhotoQualityAssessment({
    activePhoto,
    baseAssessment: activeItem && activePhoto ? activeItem.assessments[activePhoto.id] ?? null : null,
    hasPixelScanAssessment: Boolean(activePhoto && pixelScannedPhotoIds.has(activePhoto.id)),
    nextPhoto: nextKeepPhoto,
    backend,
    cache,
  });

  useEffect(() => {
    if (activePhotoId) selectPhoto(activePhotoId);
  }, [activePhotoId, selectPhoto]);

  useInboxBackgroundCache({
    catalogIdsKey,
    autoEnhanceOnIngest: config.autoEnhanceOnIngest,
    activePhotoId,
    activeItemIdx,
    clampedPhotoIdx,
    visibleItems,
    allPhotosRef,
    backend,
    cache,
    ensurePreview,
    onPhotoEnhanced: (updated) => {
      bridgeRef.current.patchLocalPhoto(updated);
      if (updated.flag === "pick") reconcileOutboxPhotoEdits(updated);
    },
  });

  const scheduleUndoPill = useCallback((action: LastSwipeUndo) => {
    if (undoTimerRef.current !== null) {
      window.clearTimeout(undoTimerRef.current);
    }
    setLastUndo(action);
    undoTimerRef.current = window.setTimeout(() => {
      undoTimerRef.current = null;
      if (mountedRef.current) setLastUndo(null);
    }, 5000);
  }, []);

  const rejectedBurstPhotoIds = useMemo(() => {
    if (showAllReviewed) return undefined;
    const set = new Set<string>();
    for (const p of allPhotos) {
      if (p.flag === "reject") set.add(p.id);
    }
    return set.size > 0 ? set : undefined;
  }, [allPhotos, showAllReviewed]);

  const advanceToNext = useCallback(
    (delta: -1 | 1) => {
      const target = stepCyclicTriagePhoto(visibleItems, activePhotoId, delta, rejectedBurstPhotoIds);
      if (!target) return;
      pinPhoto(target.photoId);
      if (activeItem && target.itemId !== activeItem.id) {
        setCompareMode(false);
      }
      setLookOpen(false);
    },
    [activeItem, activePhotoId, pinPhoto, rejectedBurstPhotoIds, visibleItems]
  );

  const destShortLabel =
    config.destination?.kind === "google_photos"
      ? "Google Photos"
      : config.destination?.kind === "local_folder"
        ? "Local Folder"
        : "Output";

  const handleKeep = useCallback(async () => {
    if (!activeItem || !activePhoto || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    const prevPinned = activePhoto.id;
    try {
      // Advance pinned photo BEFORE setFlag so intermediate renders NEVER flash Card #0!
      const nextNeighbor =
        visibleItems[activeItemIdx + 1] ?? visibleItems[activeItemIdx - 1] ?? null;
      if (nextNeighbor?.photoIds[0]) {
        pinPhoto(nextNeighbor.photoIds[0]);
      }
      unstageFromCleanupTrash([activePhoto.id]);
      const autoSkippedSiblingIds: string[] = [];
      const flagUpdates: Array<{ photoId: string; flag: "pick" | "reject" | "none" }> = [
        { photoId: activePhoto.id, flag: "pick" },
      ];
      if (activeItem.photoIds.length > 1) {
        const toSkip = activeItem.photoIds
          .filter((sid) => sid !== activePhoto.id)
          .map((sid) => photoById.get(sid))
          .filter((sib): sib is PhotoRecord => Boolean(sib && sib.flag === "none"));
        for (const sib of toSkip) {
          autoSkippedSiblingIds.push(sib.id);
          flagUpdates.push({ photoId: sib.id, flag: "reject" });
        }
      }
      await setFlagsBatch(flagUpdates);
      enqueueApprovedPhoto(activePhoto, config.destination);
      if (autoSkippedSiblingIds.length > 0) {
        stageForCleanupTrash(autoSkippedSiblingIds);
      }
      if (!mountedRef.current) return;
      const keepLabel =
        autoSkippedSiblingIds.length > 0
          ? `Kept · ${autoSkippedSiblingIds.length} similar → Delete`
          : `Kept → ${destShortLabel}`;
      scheduleUndoPill({
        kind: "approve",
        photo: activePhoto,
        autoSkippedSiblingIds,
        label: keepLabel,
      });
    } catch (err) {
      pinPhoto(prevPinned);
      if (mountedRef.current) showToast("Approve failed", err instanceof Error ? err.message : String(err), "error");
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  }, [activeItem, activeItemIdx, activePhoto, config.destination, destShortLabel, photoById, pinPhoto, scheduleUndoPill, setFlagsBatch, showToast, visibleItems]);

  const handleDiscard = useCallback(async () => {
    if (!activeItem || !activePhoto || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    const prevPinned = activePhoto.id;
    try {
      const nextSib =
        activeItem.photoIds.length > 1
          ? activeItem.photoIds.findIndex((id, idx) => idx !== clampedPhotoIdx && (photoById.get(id)?.flag ?? "none") !== "reject")
          : -1;
      const nextNeighbor = visibleItems[activeItemIdx + 1] ?? visibleItems[activeItemIdx - 1] ?? null;
      if (nextSib >= 0 && activeItem.photoIds[nextSib]) {
        pinPhoto(activeItem.photoIds[nextSib]);
      } else if (nextNeighbor?.photoIds[0]) {
        pinPhoto(nextNeighbor.photoIds[0]);
      }
      await setFlag("reject", activePhoto.id);
      stageForCleanupTrash([activePhoto.id]);
      if (!mountedRef.current) return;
      const discardLabel =
        activePhoto.fileSize > 0
          ? `To Delete (${formatFileSize(activePhoto.fileSize)})`
          : "Staged to Delete";
      scheduleUndoPill({
        kind: "skip",
        photo: activePhoto,
        autoSkippedSiblingIds: [],
        label: discardLabel,
      });
    } catch (err) {
      pinPhoto(prevPinned);
      if (mountedRef.current) showToast("Delete stage failed", err instanceof Error ? err.message : String(err), "error");
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  }, [activeItem, activeItemIdx, activePhoto, clampedPhotoIdx, photoById, pinPhoto, scheduleUndoPill, setFlag, showToast, visibleItems]);

  const runWithBusy = useCallback(async (label: string, fn: () => Promise<void>) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try { await fn(); }
    catch (err) {
      if (mountedRef.current) showToast(label, err instanceof Error ? err.message : String(err), "error");
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  }, [showToast]);

  const handleUndoLast = useCallback(async () => {
    if (!lastUndo || busyRef.current) return;
    const action = lastUndo;
    if (undoTimerRef.current !== null) { window.clearTimeout(undoTimerRef.current); undoTimerRef.current = null; }
    await runWithBusy("Undo failed", async () => {
      if (action.kind === "approve") removeOutboxItem(action.photo.id);
      else forgetDiscardedPhoto(action.photo);
      unstageFromCleanupTrash([action.photo.id, ...action.autoSkippedSiblingIds]);
      const flagUpdates: Array<{ photoId: string; flag: "none" }> = [
        { photoId: action.photo.id, flag: "none" },
      ];
      for (const sibId of action.autoSkippedSiblingIds) {
        const sib = photoById.get(sibId);
        if (sib) forgetDiscardedPhoto(sib);
        flagUpdates.push({ photoId: sibId, flag: "none" });
      }
      await setFlagsBatch(flagUpdates);
      if (!mountedRef.current) return;
      setLastUndo(null);
      pinPhoto(action.photo.id);
      showToast("Undone", action.photo.fileName, "info");
    });
  }, [lastUndo, photoById, pinPhoto, runWithBusy, setFlagsBatch, showToast]);

  const handleToggleAuto = useCallback(async () => {
    if (!activePhoto) return;
    await runWithBusy("Auto-Enhance failed", async () => {
      const outcome = await togglePhotoAutoEnhance({
        photo: activePhoto, backend, look: defaultLook,
        cachedThumbUrl: cache.getThumbnail(activePhoto.id)?.dataUrl ?? null,
        onUpdated: (u) => bridgeRef.current.patchLocalPhoto(u),
      });
      if (!mountedRef.current) return;
      if (outcome === "applied") {
        setLookByPhotoId((prev) => ({ ...prev, [activePhoto.id]: defaultLook }));
        showToast("Auto-Enhanced", activePhoto.fileName, "success");
      } else if (outcome === "reset") {
        setLookByPhotoId((prev) => { const n = { ...prev }; delete n[activePhoto.id]; return n; });
        showToast("Original restored", activePhoto.fileName, "info");
      } else {
        showToast("Still loading photo", "Wait a moment for the preview, then tap again.", "info");
      }
    });
  }, [activePhoto, backend, bridgeRef, cache, defaultLook, runWithBusy, showToast]);

  const handleSelectLook = useCallback(async (look: InboxAutoLook) => {
    if (!activePhoto) return;
    await runWithBusy("Look failed", async () => {
      const applied = await applyInboxAutoLook({
        photo: activePhoto, look, backend,
        cachedThumbUrl: cache.getThumbnail(activePhoto.id)?.dataUrl ?? null,
        onUpdated: (u) => {
          bridgeRef.current.patchLocalPhoto(u);
          if (u.flag === "pick") reconcileOutboxPhotoEdits(u);
        },
      });
      if (applied && mountedRef.current) {
        setLookByPhotoId((prev) => ({ ...prev, [activePhoto.id]: look }));
      } else if (!applied && mountedRef.current) {
        showToast("Still loading photo", "Wait a moment for the preview, then tap the look again.", "info");
      }
    });
  }, [activePhoto, backend, bridgeRef, cache, runWithBusy, showToast]);

  const handleAutoLevel = useCallback(async () => {
    if (!activePhoto) return;
    await runWithBusy("Auto-Level failed", async () => {
      const res = await toggleInboxAutoLevel({
        photo: activePhoto, backend,
        cachedThumbUrl: cache.getThumbnail(activePhoto.id)?.dataUrl ?? null,
        onUpdated: (u) => bridgeRef.current.patchLocalPhoto(u),
      });
      if (!mountedRef.current) return;
      if (res.state === "leveled") showToast("Auto-Leveled", `${res.angleDeg > 0 ? "+" : ""}${res.angleDeg.toFixed(1)}°`, "success");
      else if (res.state === "reset") showToast("Level Reset", "0.0°", "info");
      else showToast("Already Level", "Horizon looks straight", "info");
    });
  }, [activePhoto, backend, bridgeRef, cache, runWithBusy, showToast]);

  const handleOpenEdit = useCallback(() => {
    if (!activePhoto || busyRef.current) return;
    setLookOpen(false);
    saveInboxResumePhotoId(activePhoto.id);
    selectPhoto(activePhoto.id);
    setActiveModule("develop");
  }, [activePhoto, selectPhoto, setActiveModule]);

  const handleSelectComparePartner = useCallback((pid: string) => {
    pinPhoto(pid);
  }, [pinPhoto]);
  const handleSwipeKeep = useCallback(() => {
    void handleKeep();
  }, [handleKeep]);
  const handleSwipeDiscard = useCallback(() => {
    void handleDiscard();
  }, [handleDiscard]);
  const handleToggleCompare = useCallback(() => {
    setCompareMode((prev) => !prev);
  }, []);
  const handleToggleLook = useCallback(() => {
    setLookOpen((prev) => !prev);
  }, []);
  const handleCloseLook = useCallback(() => {
    setLookOpen(false);
  }, []);
  const handleSelectLookVoid = useCallback((look: InboxAutoLook) => {
    void handleSelectLook(look);
  }, [handleSelectLook]);
  const handleToggleAutoVoid = useCallback(() => {
    void handleToggleAuto();
  }, [handleToggleAuto]);
  const handleAutoLevelVoid = useCallback(() => {
    void handleAutoLevel();
  }, [handleAutoLevel]);

  const { isActiveAutoEnhanced, activeLook } = useMemo<{
    isActiveAutoEnhanced: boolean;
    activeLook: InboxAutoLook | null;
  }>(() => {
    if (!activePhoto) {
      return { isActiveAutoEnhanced: false, activeLook: null };
    }
    const enhanced = hasToneOrColorEdits(activePhoto.edits);
    const look =
      getAppliedAutoLook(activePhoto) ??
      (enhanced ? lookByPhotoId[activePhoto.id] ?? null : null);
    return { isActiveAutoEnhanced: enhanced, activeLook: look };
  }, [activePhoto, lookByPhotoId]);

  useInboxKeybindings({
    hasActivePhoto: Boolean(activePhoto),
    isBurstItem: Boolean(activeItem && activeItem.photoIds.length > 1),
    canUndo: Boolean(lastUndo),
    onKeep: handleSwipeKeep,
    onDiscard: handleSwipeDiscard,
    onUndo: () => void handleUndoLast(),
    onNavigate: advanceToNext,
    onToggleCompare: handleToggleCompare,
    onToggleBlinkies: toggleHighlightBlinkies,
    onToggleAuto: handleToggleAutoVoid,
    onAutoLevel: handleAutoLevelVoid,
    onOpenEdit: handleOpenEdit,
    onShowBeforeChange: setShowBeforeKey,
  });

  const { stagedTrashCount, stagedTrashSizeLabel } = useMemo(() => {
    let count = 0;
    let bytes = 0;
    for (const p of allPhotos) {
      if (cleanupTrashIds.has(p.id)) {
        count += 1;
        bytes += Math.max(0, p.fileSize || 0);
      }
    }
    return { stagedTrashCount: count, stagedTrashSizeLabel: formatFileSize(bytes) };
  }, [allPhotos, cleanupTrashIds]);

  if (isLoading) {
    return (
      <div className="inbox-workspace workspace-empty" data-testid="inbox-view">
        <BrandLogo size={48} framed className="empty-brand-logo" />
        <p className="empty-subtitle">Preparing your review deck…</p>
      </div>
    );
  }
  if (allPhotos.length === 0) {
    return (
      <InboxEmptyDeck
        onPullPhotos={() => window.dispatchEvent(new Event("dk-trigger-pipeline-sync"))}
        onOpenPipeline={() => setActiveModule("pipeline")}
      />
    );
  }

  const isBurstItem = Boolean(activeItem && activeItem.photoIds.length > 1);
  const isActiveBestPick = Boolean(isBurstItem && activePhoto && activeItem && activePhoto.id === activeItem.bestPhotoId);
  const totalPhotosCount = Math.max(stats.totalPhotos, allOrderedPhotoIds.length);
  const remainingPhotosCount = stats.pendingPhotos;
  const activeOrderedPhotoIdx = activePhotoId ? allOrderedPhotoIds.indexOf(activePhotoId) : -1;
  const displayPhotoPos = activeOrderedPhotoIdx >= 0 ? activeOrderedPhotoIdx + 1 : 1;
  const progressPct =
    totalPhotosCount > 0
      ? Math.round(((totalPhotosCount - remainingPhotosCount) / totalPhotosCount) * 100)
      : 0;

  return (
    <div className="inbox-workspace is-clean-deck" data-testid="inbox-view">
      <div className="deck-progress-hairline" aria-hidden="true">
        <div className="deck-progress-fill" style={{ width: `${progressPct}%` }} />
      </div>

      <div className="deck-floating-hud">
        {activeItem && activePhoto && (
          <span className="deck-counter-pill tabular-nums" data-testid="inbox-progress-text">
            {`${displayPhotoPos} / ${totalPhotosCount}`}
            {!showAllReviewed && remainingPhotosCount > 0 && (
              <span className="deck-remaining-counter" data-testid="inbox-remaining-photos">
                · {remainingPhotosCount} left
              </span>
            )}
            {isBurstItem && activeItem && (
              <span className="deck-burst-counter" data-testid="inbox-burst-badge">
                · {activeItem.photoIds.length} {activeItem.kind === "duplicate" ? "duplicates" : "similar"} ({clampedPhotoIdx + 1}/{activeItem.photoIds.length})
              </span>
            )}
            <AutoPolishIndicator />
          </span>
        )}
        {(stagedTrashCount > 0 || lastUndo) && (
          <div className="deck-hud-right">
            {stagedTrashCount > 0 && (
              <button
                type="button"
                className="deck-trash-pill tabular-nums"
                data-testid="cleanup-trash-pill"
                onClick={() => {
                  setPendingOutboxTab("skipped");
                  setActiveModule("library");
                }}
                title="Review staged source deletions & free space"
              >
                <Trash2 size={12} />
                <span>
                  {stagedTrashSizeLabel} · {stagedTrashCount}
                </span>
              </button>
            )}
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
        )}
      </div>

      <div className="inbox-stage-column is-clean-stage">
        {activeItem && activePhoto ? (
          <>
            <InboxStageCanvas
              activePhoto={activePhoto}
              nextKeepPhoto={nextKeepPhoto}
              nextDiscardPhoto={nextDiscardPhoto}
              comparePartnerPhoto={comparePartnerPhoto}
              compareMode={compareMode}
              lookOpen={lookOpen}
              showBeforeExternal={showBeforeKey}
              highlightBlinkies={highlightBlinkies}
              activeAssessment={activeQualityAssessment}
              isBestPick={isActiveBestPick}
              partnerIsBestPick={Boolean(comparePartnerPhoto && comparePartnerPhoto.id === activeItem.bestPhotoId)}
              hasPrev={visiblePhotoCount > 1}
              hasNext={visiblePhotoCount > 1}
              ensurePreview={ensurePreview}
              backend={backend}
              onNavigate={advanceToNext}
              onSelectComparePartner={handleSelectComparePartner}
              onSwipeKeep={handleSwipeKeep}
              onSwipeDiscard={handleSwipeDiscard}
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
                      onClick={handleSelectComparePartner}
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
                  onSelectLook={handleSelectLookVoid}
                  onToggleAuto={handleToggleAutoVoid}
                  onAutoLevel={handleAutoLevelVoid}
                  onClose={handleCloseLook}
                />
              )}
              <InboxActionDock
                activeFlag={activePhoto.flag}
                isBurstItem={isBurstItem}
                compareMode={compareMode}
                isAutoEnhanced={isActiveAutoEnhanced}
                lookOpen={lookOpen}
                busy={busy}
                onDiscard={handleSwipeDiscard}
                onToggleCompare={handleToggleCompare}
                onToggleLook={handleToggleLook}
                onKeep={handleSwipeKeep}
                onOpenEdit={handleOpenEdit}
              />
            </div>
          </>
        ) : (
          <InboxAllCaughtUp
            keptPhotos={stats.keptPhotos}
            stagedTrashCount={stagedTrashCount}
            stagedTrashSizeLabel={stagedTrashSizeLabel}
            totalItems={stats.totalItems}
            pendingOutboxCount={outbox.activePendingCount}
            onOpenOutbox={() => setActiveModule("library")}
            onPullMore={() => window.dispatchEvent(new Event("dk-trigger-pipeline-sync"))}
            onBrowseReviewed={() => setShowAllReviewed(true)}
          />
        )}
      </div>
    </div>
  );
};
