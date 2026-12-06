import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Sparkles, Trash2, Undo2 } from "lucide-react";
import type { CatalogScanReport } from "../types/ipc";
import { formatFileSize, type PhotoRecord } from "../types/darkknight";
import { buildChronologicalTriageQueue, filterTriageItems } from "../engine/triageQueue";
import {
  InboxAutoLook,
  applyInboxAutoLook,
  burstSensitivityToMaxHamming,
  getAppliedAutoLook,
  hasToneOrColorEdits,
  toggleInboxAutoLevel,
  togglePhotoAutoEnhance,
  useBurstSensitivity,
  usePreferredAutoLook,
  useTriageAutoEnhanceStatus,
} from "../services/triageAutoEnhance";
import { forgetDiscardedPhoto, rememberDiscardedPhoto } from "../services/discardMemory";
import {
  enqueueApprovedPhoto,
  reconcileOutboxPhotoEdits,
  removeOutboxItem,
  useOutbox,
} from "../services/outboxStore";
import {
  getRejectedSourceAction,
  getWorkflowMode,
  usePipelineConfig,
} from "../services/pipelineConfig";
import {
  stageForCleanupTrash,
  unstageFromCleanupTrash,
  useCleanupTrashIds,
} from "../services/cleanupTrashStore";
import { reclaimProcessedPhotoCache } from "../services/backend/browserCacheHygiene";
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
    selectPhoto,
    setFlag,
    ensureThumbnail,
    ensurePreview,
  } = useCatalog();
  const { backend, bridgeRef, cache } = useStoreInternals();
  const { config } = usePipelineConfig(isDesktop);
  const isCleanupMode = getWorkflowMode(config) === "cleanup";
  const isDeleteAction = getRejectedSourceAction(config) === "delete";
  const cleanupTrashIds = useCleanupTrashIds();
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
  const defaultLook = usePreferredAutoLook();
  const burstSensitivity = useBurstSensitivity();
  const lastScannedKeyRef = useRef<string>("");
  const scanSeqRef = useRef<number>(0);
  const mountedRef = useRef<boolean>(true);
  const allPhotosRef = useRef(allPhotos);
  allPhotosRef.current = allPhotos;

  const flushDeferredRawPurges = useCallback(() => {
    if (isDesktop || pendingRawPurgeRef.current.size === 0) return;
    const ids = Array.from(pendingRawPurgeRef.current);
    pendingRawPurgeRef.current.clear();
    const live = allPhotosRef.current;
    for (const id of ids) {
      const p = live.find((x) => x.id === id);
      if (!p || p.flag !== "reject") continue;
      const isParent = live.some((x) => x.parentPhotoId === id && x.flag !== "reject");
      void reclaimProcessedPhotoCache(id, { isReferencedByVirtualCopy: isParent });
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
      const report = await backend.scanCatalogDuplicatesAndIntegrity(
        burstSensitivityToMaxHamming(burstSensitivity)
      );
      if (mountedRef.current && scanSeqRef.current === seq) setScanReport(report);
    } catch {
      if (mountedRef.current && scanSeqRef.current === seq) setScanReport(null);
    }
  }, [backend, burstSensitivity]);

  useEffect(() => {
    const scanKey = `${catalogIdsKey}|${burstSensitivity}`;
    if (!catalogIdsKey) { lastScannedKeyRef.current = ""; scanSeqRef.current++; setScanReport(null); return; }
    if (scanKey === lastScannedKeyRef.current) return;
    lastScannedKeyRef.current = scanKey;
    void runBurstScan();
  }, [catalogIdsKey, burstSensitivity, runBurstScan]);

  const { items: allItems, stats } = useMemo(
    () => buildChronologicalTriageQueue(allPhotos, scanReport),
    [allPhotos, scanReport]
  );
  const visibleItems = useMemo(
    () => filterTriageItems(allItems, showAllReviewed ? "all" : "pending"),
    [allItems, showAllReviewed]
  );

  const resumePhotoIdRef = useRef<string | null>(readInboxResumePhotoId());
  const pinnedPhotoIdRef = useRef<string | null>(resumePhotoIdRef.current);

  const activeItemIdx = useMemo(() => {
    if (visibleItems.length === 0) return -1;
    // Restore ONLY the photo last viewed in Review (never CatalogContext's cold-boot newest-first item!)
    if (!restoredSelectionRef.current && resumePhotoIdRef.current) {
      const restored = visibleItems.findIndex((i) => i.photoIds.includes(resumePhotoIdRef.current!));
      if (restored >= 0) return restored;
    }
    if (activeItemId) {
      const found = visibleItems.findIndex((i) => i.id === activeItemId);
      if (found >= 0) return found;
    }
    if (pinnedPhotoIdRef.current) {
      const byPhoto = visibleItems.findIndex((i) => i.photoIds.includes(pinnedPhotoIdRef.current!));
      if (byPhoto >= 0) return byPhoto;
    }
    return 0;
  }, [activeItemId, visibleItems]);

  const activeItem = activeItemIdx >= 0 ? visibleItems[activeItemIdx] : null;

  useEffect(() => {
    if (!activeItem) return;
    if (!restoredSelectionRef.current) {
      restoredSelectionRef.current = true;
      const targetId = resumePhotoIdRef.current;
      const idx = targetId ? activeItem.photoIds.indexOf(targetId) : -1;
      setActiveItemId(activeItem.id);
      setActivePhotoIdx(idx >= 0 ? idx : 0);
      return;
    }
    if (activeItem.id !== activeItemId) {
      const pinnedIdx = pinnedPhotoIdRef.current
        ? activeItem.photoIds.indexOf(pinnedPhotoIdRef.current)
        : -1;
      setActiveItemId(activeItem.id);
      setActivePhotoIdx(pinnedIdx >= 0 ? pinnedIdx : 0);
      setCompareMode(false);
      setLookOpen(false);
    }
  }, [activeItem, activeItemId]);

  const clampedPhotoIdx = useMemo(() => {
    if (!activeItem) return 0;
    if (activeItem.id !== activeItemId && pinnedPhotoIdRef.current) {
      const idx = activeItem.photoIds.indexOf(pinnedPhotoIdRef.current);
      if (idx >= 0) return idx;
    }
    return Math.max(0, Math.min(activePhotoIdx, activeItem.photoIds.length - 1));
  }, [activeItem, activeItemId, activePhotoIdx]);
  const activePhotoId = activeItem?.photoIds[clampedPhotoIdx] ?? null;
  const activePhoto = activePhotoId ? photoById.get(activePhotoId) ?? null : null;

  useEffect(() => {
    if (activeItem && activeItem.id === activeItemId && activePhotoId) {
      pinnedPhotoIdRef.current = activePhotoId;
      saveInboxResumePhotoId(activePhotoId);
    }
  }, [activeItem, activeItemId, activePhotoId]);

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

  useEffect(() => {
    if (activePhotoId) selectPhoto(activePhotoId);
  }, [activePhotoId, selectPhoto]);

  useInboxBackgroundCache({
    catalogIdsKey,
    autoEnhanceOnIngest: isCleanupMode ? false : config.autoEnhanceOnIngest,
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
    const prevItemId = activeItem.id;
    const prevPhotoIdx = clampedPhotoIdx;
    const prevPinned = pinnedPhotoIdRef.current;
    try {
      // Advance pinned/active anchor BEFORE setFlag so intermediate renders NEVER flash Card #0!
      const nextNeighbor =
        visibleItems[activeItemIdx + 1] ?? visibleItems[activeItemIdx - 1] ?? null;
      if (nextNeighbor) {
        pinnedPhotoIdRef.current = nextNeighbor.photoIds[0] ?? null;
        setActiveItemId(nextNeighbor.id);
        setActivePhotoIdx(0);
      }
      pendingRawPurgeRef.current.delete(activePhoto.id);
      if (isDeleteAction) unstageFromCleanupTrash([activePhoto.id]);
      await setFlag("pick", activePhoto.id);
      if (!isCleanupMode) {
        enqueueApprovedPhoto(activePhoto, config.destination);
      }
      const autoSkippedSiblingIds: string[] = [];
      if (activeItem.photoIds.length > 1) {
        const toSkip = activeItem.photoIds
          .filter((sid) => sid !== activePhoto.id)
          .map((sid) => photoById.get(sid))
          .filter((sib): sib is PhotoRecord => Boolean(sib && sib.flag === "none"));
        if (toSkip.length > 0) {
          await Promise.all(
            toSkip.map((sib) => {
              if (!isDeleteAction) rememberDiscardedPhoto(sib);
              autoSkippedSiblingIds.push(sib.id);
              return setFlag("reject", sib.id);
            })
          );
          if (isDeleteAction) {
            stageForCleanupTrash(autoSkippedSiblingIds);
          }
        }
      }
      if (!mountedRef.current) return;
      const keepLabel = isCleanupMode
        ? autoSkippedSiblingIds.length > 0
          ? `Kept · ${autoSkippedSiblingIds.length} similar → Delete`
          : "Kept"
        : autoSkippedSiblingIds.length > 0
          ? `Kept · ${autoSkippedSiblingIds.length} similar ${isDeleteAction ? "→ Delete" : "skipped"}`
          : `Kept → ${destShortLabel}`;
      scheduleUndoPill(
        { kind: "approve", photo: activePhoto, autoSkippedSiblingIds, label: keepLabel },
        isDeleteAction ? [] : autoSkippedSiblingIds
      );
    } catch (err) {
      pinnedPhotoIdRef.current = prevPinned;
      setActiveItemId(prevItemId);
      setActivePhotoIdx(prevPhotoIdx);
      if (mountedRef.current) showToast("Approve failed", err instanceof Error ? err.message : String(err), "error");
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  }, [activeItem, activeItemIdx, activePhoto, clampedPhotoIdx, config.destination, destShortLabel, isCleanupMode, isDeleteAction, photoById, scheduleUndoPill, setFlag, showToast, visibleItems]);

  const handleDiscard = useCallback(async () => {
    if (!activeItem || !activePhoto || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    const prevItemId = activeItem.id;
    const prevPhotoIdx = clampedPhotoIdx;
    const prevPinned = pinnedPhotoIdRef.current;
    try {
      const nextSib =
        activeItem.photoIds.length > 1
          ? activeItem.photoIds.findIndex((id, idx) => idx !== clampedPhotoIdx && (photoById.get(id)?.flag ?? "none") !== "reject")
          : -1;
      const nextNeighbor = visibleItems[activeItemIdx + 1] ?? visibleItems[activeItemIdx - 1] ?? null;
      if (nextSib >= 0) {
        pinnedPhotoIdRef.current = activeItem.photoIds[nextSib] ?? null;
        setActivePhotoIdx(nextSib);
      } else if (nextNeighbor) {
        pinnedPhotoIdRef.current = nextNeighbor.photoIds[0] ?? null;
        setActiveItemId(nextNeighbor.id);
        setActivePhotoIdx(0);
      }
      await setFlag("reject", activePhoto.id);
      if (isDeleteAction) {
        stageForCleanupTrash([activePhoto.id]);
      } else {
        rememberDiscardedPhoto(activePhoto);
      }
      if (!mountedRef.current) return;
      const discardLabel = isDeleteAction
        ? activePhoto.fileSize > 0
          ? `To Delete (${formatFileSize(activePhoto.fileSize)})`
          : "Staged to Delete"
        : "Skipped";
      scheduleUndoPill(
        { kind: "skip", photo: activePhoto, autoSkippedSiblingIds: [], label: discardLabel },
        isDeleteAction ? [] : [activePhoto.id]
      );
    } catch (err) {
      pinnedPhotoIdRef.current = prevPinned;
      setActiveItemId(prevItemId);
      setActivePhotoIdx(prevPhotoIdx);
      if (mountedRef.current) showToast(isDeleteAction ? "Delete stage failed" : "Skip failed", err instanceof Error ? err.message : String(err), "error");
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  }, [activeItem, activeItemIdx, activePhoto, clampedPhotoIdx, isDeleteAction, photoById, scheduleUndoPill, setFlag, showToast, visibleItems]);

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
    pendingRawPurgeRef.current.delete(action.photo.id);
    for (const sibId of action.autoSkippedSiblingIds) pendingRawPurgeRef.current.delete(sibId);
    await runWithBusy("Undo failed", async () => {
      if (action.kind === "approve") removeOutboxItem(action.photo.id);
      else forgetDiscardedPhoto(action.photo);
      unstageFromCleanupTrash([action.photo.id, ...action.autoSkippedSiblingIds]);
      await Promise.all([
        setFlag("none", action.photo.id),
        ...action.autoSkippedSiblingIds.map((sibId) => {
          const sib = photoById.get(sibId);
          if (sib) forgetDiscardedPhoto(sib);
          return setFlag("none", sibId);
        }),
      ]);
      const restoredItem = allItems.find((i) => i.photoIds.includes(action.photo.id));
      if (!mountedRef.current) return;
      setLastUndo(null);
      if (restoredItem) {
        pinnedPhotoIdRef.current = action.photo.id;
        setActiveItemId(restoredItem.id);
        setActivePhotoIdx(Math.max(0, restoredItem.photoIds.indexOf(action.photo.id)));
      }
      showToast("Undone", action.photo.fileName, "info");
    });
  }, [allItems, lastUndo, photoById, runWithBusy, setFlag, showToast]);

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

  useInboxKeybindings({
    hasActivePhoto: Boolean(activePhoto),
    isBurstItem: Boolean(activeItem && activeItem.photoIds.length > 1),
    isCleanupMode,
    isDeleteAction,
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
        <BrandLogo size={48} framed className="empty-brand-logo" />
        <p className="empty-subtitle">Preparing your review deck…</p>
      </div>
    );
  }
  if (allPhotos.length === 0) {
    return (
      <InboxEmptyDeck
        isCleanupMode={isCleanupMode}
        onPullPhotos={() => window.dispatchEvent(new Event("dk-trigger-pipeline-sync"))}
        onOpenPipeline={() => setActiveModule("pipeline")}
      />
    );
  }

  const stagedTrashPhotos = isDeleteAction
    ? allPhotos.filter((p) => cleanupTrashIds.has(p.id))
    : [];
  const stagedTrashCount = stagedTrashPhotos.length;
  const stagedTrashBytes = stagedTrashPhotos.reduce(
    (sum, p) => sum + Math.max(0, p.fileSize || 0),
    0
  );
  const stagedTrashSizeLabel = formatFileSize(stagedTrashBytes);

  const isBurstItem = Boolean(activeItem && activeItem.photoIds.length > 1);
  const isActiveBestPick = Boolean(isBurstItem && activePhoto && activeItem && activePhoto.id === activeItem.bestPhotoId);
  const isActiveAutoEnhanced = activePhoto ? hasToneOrColorEdits(activePhoto.edits) : false;
  const activeLook: InboxAutoLook | null = activePhoto
    ? getAppliedAutoLook(activePhoto) ??
      (isActiveAutoEnhanced ? lookByPhotoId[activePhoto.id] ?? null : null)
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
            <span className="deck-burst-counter" data-testid="inbox-burst-badge">
              · {activeItem.photoIds.length} {activeItem.kind === "duplicate" ? "duplicates" : "similar"} ({clampedPhotoIdx + 1}/{activeItem.photoIds.length})
            </span>
          )}
          {!isCleanupMode && autoStatus.active && (
            <span className="deck-auto-dot" title={`Auto ${autoStatus.completed}/${autoStatus.total}`}>
              <Sparkles size={10} />
            </span>
          )}
        </span>
        {isDeleteAction && stagedTrashCount > 0 && !lastUndo && (
          <button
            type="button"
            className="deck-trash-pill tabular-nums"
            data-testid="cleanup-trash-pill"
            onClick={() => {
              if (!isCleanupMode) {
                try {
                  sessionStorage.setItem("dk_outbox_open_tab", "skipped");
                } catch {
                  // ignore
                }
              }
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

      <div className="inbox-stage-column is-clean-stage">
        {activeItem && activePhoto ? (
          <>
            <InboxStageCanvas
              activePhoto={activePhoto}
              nextKeepPhoto={nextKeepPhoto}
              nextDiscardPhoto={nextDiscardPhoto}
              isCleanupMode={isCleanupMode}
              isDeleteAction={isDeleteAction}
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
              onSelectComparePartner={(pid) => {
                const idx = activeItem.photoIds.indexOf(pid);
                if (idx >= 0) setActivePhotoIdx(idx);
              }}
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
              {!isCleanupMode && lookOpen && (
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
                isCleanupMode={isCleanupMode}
                isDeleteAction={isDeleteAction}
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
          <InboxAllCaughtUp
            isCleanupMode={isCleanupMode}
            isDeleteAction={isDeleteAction}
            keptPhotos={stats.keptPhotos}
            discardedPhotos={stats.discardedPhotos}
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
