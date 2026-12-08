import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Sparkles, Trash2, Undo2 } from "lucide-react";
import type { CatalogScanReport } from "../types/ipc";
import { formatFileSize, type Flag, type PhotoRecord } from "../types/darkknight";
import {
  buildChronologicalTriageQueue,
  computeTriageCounters,
  filterTriageItems,
  parsePhotoTimestampMs,
  pickFirstActionablePhotoId,
  pickNextBurstSiblingAfterDecision,
  resolveStableActiveSelection,
  stepCyclicTriagePhoto,
  type TriageItem,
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
  getOutboxSnapshot,
  reconcileOutboxPhotoEdits,
  removeOutboxItem,
  setPendingOutboxTab,
  useOutbox,
} from "../services/outboxStore";
import { usePipelineConfig } from "../services/pipelineConfig";
import {
  isStagedForCleanupTrash,
  stageForCleanupTrash,
  unstageFromCleanupTrash,
  useCleanupTrashIds,
} from "../services/cleanupTrashStore";
import { useCatalog, useUi } from "../store/useDarkKnightStore";
import { useStoreInternals } from "../store/UiContext";
import { InboxStageCanvas } from "./InboxStageCanvas";
import type { SwipeCommitOptions, SwipePhysicsController } from "./useSwipeCardPhysics";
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

const MAX_INBOX_UNDO_STACK = 20;
const UNDO_PILL_VISIBLE_MS = 6000;
const SCAN_REPORT_CACHE_MAX = 8;
const RESUME_PERSIST_DEBOUNCE_MS = 200;
const SELECT_PHOTO_SYNC_DEBOUNCE_MS = 180;
const INBOX_RESUME_ANCHOR_KEY = "dk_inbox_resume_anchor_v1";
const INBOX_SHOW_ALL_REVIEWED_KEY = "dk_inbox_show_all_reviewed_v1";

const scanReportCache = new Map<string, CatalogScanReport>();

export function clearInboxScanReportCacheForTests(): void {
  scanReportCache.clear();
  try {
    if (typeof sessionStorage !== "undefined") {
      sessionStorage.removeItem(INBOX_SHOW_ALL_REVIEWED_KEY);
    }
  } catch {
    // ignore storage errors
  }
}

interface InboxResumeAnchor {
  photoId: string;
  sortTimestampMs: number;
  sortKey: string;
}

function readInboxResumeAnchor(): InboxResumeAnchor | null {
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem(INBOX_RESUME_ANCHOR_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<InboxResumeAnchor>;
    if (
      parsed &&
      typeof parsed.photoId === "string" &&
      parsed.photoId.trim() &&
      typeof parsed.sortTimestampMs === "number" &&
      Number.isFinite(parsed.sortTimestampMs) &&
      typeof parsed.sortKey === "string"
    ) {
      return {
        photoId: parsed.photoId.trim(),
        sortTimestampMs: parsed.sortTimestampMs,
        sortKey: parsed.sortKey,
      };
    }
  } catch {
    // ignore storage errors
  }
  return null;
}

function saveInboxResumeAnchor(anchor: InboxResumeAnchor | null): void {
  try {
    if (typeof localStorage === "undefined") return;
    if (anchor) {
      localStorage.setItem(INBOX_RESUME_ANCHOR_KEY, JSON.stringify(anchor));
    } else {
      localStorage.removeItem(INBOX_RESUME_ANCHOR_KEY);
    }
  } catch {
    // ignore storage errors
  }
}

function compareChronologicalAnchor(
  itemTs: number,
  itemKey: string,
  anchorTs: number,
  anchorKey: string
): number {
  if (itemTs !== anchorTs) {
    if (itemTs === 0) return 1;
    if (anchorTs === 0) return -1;
    return itemTs - anchorTs;
  }
  return itemKey.localeCompare(anchorKey);
}

function findChronologicalFallbackItemIdx(
  visibleItems: readonly TriageItem[],
  anchor: InboxResumeAnchor | null,
  defaultIdx: number
): number {
  if (visibleItems.length === 0) return 0;
  if (!anchor) return defaultIdx;
  for (let i = 0; i < visibleItems.length; i++) {
    const item = visibleItems[i];
    if (
      compareChronologicalAnchor(
        item.sortTimestampMs,
        item.sortKey,
        anchor.sortTimestampMs,
        anchor.sortKey
      ) >= 0
    ) {
      return i;
    }
  }
  return visibleItems.length - 1;
}

interface InboxUndoEntry {
  kind: "approve" | "skip";
  photo: PhotoRecord;
  previousFlag: Flag;
  wasStagedTrash: boolean;
  hadOutboxItem: boolean;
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
    selectedPhotoId,
    selectPhoto,
    setFlag,
    ensureThumbnail,
    ensurePreview,
  } = useCatalog();
  const { backend, bridgeRef, cache } = useStoreInternals();
  const { config } = usePipelineConfig(isDesktop);
  const cleanupTrashIds = useCleanupTrashIds();
  const outbox = useOutbox();
  const isSyncing = useIsSyncing();
  const wasSyncingRef = useRef<boolean>(isSyncing);

  const defaultLook = usePreferredAutoLook();
  const burstSensitivity = useBurstSensitivity();
  const catalogIdsKey = useMemo(() => allPhotos.map((p) => p.id).join(","), [allPhotos]);

  const initialScanKey = catalogIdsKey ? `${catalogIdsKey}|${burstSensitivity}` : "";
  const [scanReport, setScanReport] = useState<CatalogScanReport | null>(() =>
    initialScanKey ? scanReportCache.get(initialScanKey) ?? null : null
  );
  const [showAllReviewed, setShowAllReviewedState] = useState<boolean>(() => {
    try {
      return (
        typeof sessionStorage !== "undefined" &&
        sessionStorage.getItem(INBOX_SHOW_ALL_REVIEWED_KEY) === "1"
      );
    } catch {
      return false;
    }
  });
  const setShowAllReviewed = useCallback((next: boolean) => {
    setShowAllReviewedState(next);
    try {
      if (typeof sessionStorage !== "undefined") {
        if (next) sessionStorage.setItem(INBOX_SHOW_ALL_REVIEWED_KEY, "1");
        else sessionStorage.removeItem(INBOX_SHOW_ALL_REVIEWED_KEY);
      }
    } catch {
      // ignore storage errors
    }
  }, []);
  // Single atomic source of truth for which photo the user is viewing:
  // anchoring directly on photoId prevents teleports when live sync inserts earlier photos,
  // merges solo photos into bursts, re-ranks burst siblings, or renumbers dup_group IDs.
  const [pinnedPhotoId, setPinnedPhotoId] = useState<string | null>(() => readInboxResumePhotoId());
  const pinnedPhotoIdRef = useRef<string | null>(pinnedPhotoId);
  const resumeInitRef = useRef<boolean>(false);
  const savedResumeIdRef = useRef<string | null>(null);
  const savedResumeAnchorRef = useRef<InboxResumeAnchor | null>(null);
  const lastResumeKeyRef = useRef<string>("");
  if (!resumeInitRef.current) {
    resumeInitRef.current = true;
    const initAnchor = readInboxResumeAnchor();
    savedResumeIdRef.current = pinnedPhotoId;
    savedResumeAnchorRef.current = initAnchor;
    if (pinnedPhotoId && initAnchor && initAnchor.photoId === pinnedPhotoId) {
      lastResumeKeyRef.current = `${pinnedPhotoId}|${initAnchor.sortTimestampMs}|${initAnchor.sortKey}`;
    }
  }
  const resumePersistTimerRef = useRef<number | null>(null);
  const resumeDirtyRef = useRef<boolean>(false);
  const selectPhotoTimerRef = useRef<number | null>(null);
  const pendingSelectPhotoIdRef = useRef<string | null | undefined>(undefined);
  const selectedPhotoIdRef = useRef(selectedPhotoId);
  selectedPhotoIdRef.current = selectedPhotoId;
  const selectPhotoRef = useRef(selectPhoto);
  selectPhotoRef.current = selectPhoto;
  const lastValidItemIdxRef = useRef<number>(0);
  const highlightBlinkies = useHighlightBlinkies();
  const [lookOpen, setLookOpen] = useState(false);
  const [showBeforeKey, setShowBeforeKey] = useState(false);
  // Split busy state: photo editing (Auto/Look/Level) NEVER blocks or clobbers Keep/Delete/Undo
  const [isEditingPhoto, setIsEditingPhoto] = useState(false);
  const isEditingPhotoRef = useRef(false);
  const [pendingTriageCount, setPendingTriageCount] = useState(0);
  const swipeControllerRef = useRef<SwipePhysicsController | null>(null);
  const actionQueueRef = useRef<Promise<void>>(Promise.resolve());
  const pendingActionCountRef = useRef<number>(0);
  const pendingPhotoOpsRef = useRef<Map<string, number>>(new Map());
  const inFlightDecisionPhotoIdsRef = useRef<Set<string>>(new Set());
  const [optimisticFlags, setOptimisticFlagsState] = useState<ReadonlyMap<string, Flag>>(
    () => new Map()
  );
  const optimisticFlagsRef = useRef<ReadonlyMap<string, Flag>>(optimisticFlags);
  const lastFlushPlanRef = useRef<{ resolved: boolean; nextPhotoId: string | null }>({
    resolved: false,
    nextPhotoId: null,
  });
  const [undoStack, setUndoStack] = useState<InboxUndoEntry[]>([]);
  const undoStackRef = useRef<InboxUndoEntry[]>([]);
  const [undoPillVisible, setUndoPillVisible] = useState(false);
  const undoTimerRef = useRef<number | null>(null);
  const [lookByPhotoId, setLookByPhotoId] = useState<Record<string, InboxAutoLook>>({});
  const lastScannedKeyRef = useRef<string>(
    initialScanKey && scanReportCache.has(initialScanKey) ? initialScanKey : ""
  );
  const scanSeqRef = useRef<number>(0);
  const mountedRef = useRef<boolean>(true);
  const prevKnownPhotoIdsRef = useRef<Set<string>>(new Set(allPhotos.map((p) => p.id)));
  const allPhotosRef = useRef(allPhotos);
  allPhotosRef.current = allPhotos;

  const setOptimisticFlag = useCallback((photoId: string, flag: Flag) => {
    const next = new Map(optimisticFlagsRef.current);
    next.set(photoId, flag);
    optimisticFlagsRef.current = next;
    setOptimisticFlagsState(next);
  }, []);

  // Reconcile optimistic flags ONLY once allPhotos commits the expected flag and no ops for that photo remain
  useEffect(() => {
    const cur = optimisticFlagsRef.current;
    if (cur.size === 0) return;
    const rawMap = new Map(allPhotos.map((p) => [p.id, p]));
    let changed = false;
    const next = new Map(cur);
    for (const [id, expectedFlag] of cur.entries()) {
      if ((pendingPhotoOpsRef.current.get(id) ?? 0) > 0) continue;
      const actual = rawMap.get(id);
      if (!actual || actual.flag === expectedFlag) {
        next.delete(id);
        changed = true;
      }
    }
    if (changed) {
      optimisticFlagsRef.current = next;
      setOptimisticFlagsState(next);
    }
  }, [allPhotos, pendingTriageCount]);

  // Auto-exit Reviewed mode whenever newly imported pending photos arrive
  useEffect(() => {
    const prevIds = prevKnownPhotoIdsRef.current;
    let hasNewlyImportedPending = false;
    for (const p of allPhotos) {
      if (!prevIds.has(p.id) && p.flag === "none") {
        hasNewlyImportedPending = true;
        break;
      }
    }
    prevKnownPhotoIdsRef.current = new Set(allPhotos.map((p) => p.id));
    if (hasNewlyImportedPending && showAllReviewedRef.current) {
      setShowAllReviewed(false);
    }
  }, [allPhotos]);

  const toggleHighlightBlinkies = useCallback(() => {
    setHighlightBlinkiesEnabled(!getHighlightBlinkiesEnabled());
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (undoTimerRef.current !== null) window.clearTimeout(undoTimerRef.current);
    };
  }, []);

  const rawPhotoById = useMemo(() => new Map(allPhotos.map((p) => [p.id, p])), [allPhotos]);
  const rawPhotoByIdRef = useRef(rawPhotoById);
  rawPhotoByIdRef.current = rawPhotoById;

  const effectivePhotos = useMemo(() => {
    if (optimisticFlags.size === 0) return allPhotos;
    let mutated = false;
    const mapped = allPhotos.map((p) => {
      const opt = optimisticFlags.get(p.id);
      if (opt !== undefined && opt !== p.flag) {
        mutated = true;
        return { ...p, flag: opt };
      }
      return p;
    });
    return mutated ? mapped : allPhotos;
  }, [allPhotos, optimisticFlags]);

  const photoById = useMemo(
    () => new Map(effectivePhotos.map((p) => [p.id, p])),
    [effectivePhotos]
  );
  const effectivePhotoFlags = useMemo(() => {
    const map = new Map<string, Flag>();
    for (const p of effectivePhotos) {
      map.set(p.id, p.flag);
    }
    return map;
  }, [effectivePhotos]);

  const runBurstScan = useCallback(
    async (scanKey: string) => {
      const seq = ++scanSeqRef.current;
      if (allPhotosRef.current.length < 2) {
        setScanReport(null);
        return;
      }
      try {
        const report = await backend.scanCatalogDuplicatesAndIntegrity(
          burstSensitivityToMaxHamming(burstSensitivity)
        );
        if (scanReportCache.size >= SCAN_REPORT_CACHE_MAX) {
          const oldestKey = scanReportCache.keys().next().value;
          if (oldestKey !== undefined) scanReportCache.delete(oldestKey);
        }
        scanReportCache.set(scanKey, report);
        if (mountedRef.current && scanSeqRef.current === seq) setScanReport(report);
      } catch {
        if (mountedRef.current && scanSeqRef.current === seq) setScanReport(null);
      }
    },
    [backend, burstSensitivity]
  );

  useEffect(() => {
    const syncJustFinished = wasSyncingRef.current && !isSyncing;
    wasSyncingRef.current = isSyncing;
    const scanKey = `${catalogIdsKey}|${burstSensitivity}`;
    if (!catalogIdsKey) {
      lastScannedKeyRef.current = "";
      scanSeqRef.current++;
      setScanReport(null);
      return;
    }
    const cached = scanReportCache.get(scanKey);
    if (cached) {
      lastScannedKeyRef.current = scanKey;
      setScanReport((prev) => (prev === cached ? prev : cached));
      return;
    }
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
      void runBurstScan(scanKey);
      return;
    }
    const timer = window.setTimeout(() => {
      lastScannedKeyRef.current = scanKey;
      void runBurstScan(scanKey);
    }, delayMs);
    return () => window.clearTimeout(timer);
  }, [catalogIdsKey, burstSensitivity, runBurstScan, isSyncing]);

  const { items: allItems, stats } = useMemo(
    () => buildChronologicalTriageQueue(effectivePhotos, scanReport),
    [effectivePhotos, scanReport]
  );
  const allItemsRef = useRef(allItems);
  allItemsRef.current = allItems;
  const visibleItems = useMemo(
    () => filterTriageItems(allItems, showAllReviewed ? "all" : "pending"),
    [allItems, showAllReviewed]
  );
  const visiblePhotoCount = useMemo(
    () => visibleItems.reduce((sum, item) => sum + item.photoIds.length, 0),
    [visibleItems]
  );

  const fallbackItemIdx = useMemo(
    () =>
      findChronologicalFallbackItemIdx(
        visibleItems,
        savedResumeAnchorRef.current,
        lastValidItemIdxRef.current
      ),
    [visibleItems]
  );

  const resolvedSelection = useMemo(
    () =>
      resolveStableActiveSelection(visibleItems, pinnedPhotoId, fallbackItemIdx, {
        photoFlags: effectivePhotoFlags,
        includeReviewed: showAllReviewed,
      }),
    [effectivePhotoFlags, fallbackItemIdx, pinnedPhotoId, showAllReviewed, visibleItems]
  );
  const activeItemIdx = resolvedSelection.itemIdx;
  const activeItem = activeItemIdx >= 0 ? visibleItems[activeItemIdx] : null;
  const clampedPhotoIdx = resolvedSelection.photoIdx;
  const activePhotoId = resolvedSelection.photoId;
  const activePhoto = activePhotoId ? photoById.get(activePhotoId) ?? null : null;
  if (activeItemIdx >= 0) {
    lastValidItemIdxRef.current = activeItemIdx;
  }

  const visibleItemsRef = useRef(visibleItems);
  visibleItemsRef.current = visibleItems;
  const photoByIdRef = useRef(photoById);
  photoByIdRef.current = photoById;
  const showAllReviewedRef = useRef(showAllReviewed);
  showAllReviewedRef.current = showAllReviewed;
  const activePhotoIdRef = useRef(activePhotoId);
  if (pinnedPhotoIdRef.current === pinnedPhotoId) {
    activePhotoIdRef.current = activePhotoId;
  }

  const buildResumeAnchorForPhoto = useCallback((photoId: string): InboxResumeAnchor | null => {
    for (const item of allItemsRef.current) {
      if (item.photoIds.includes(photoId)) {
        return {
          photoId,
          sortTimestampMs: item.sortTimestampMs,
          sortKey: item.sortKey,
        };
      }
    }
    const photo = photoByIdRef.current.get(photoId) ?? rawPhotoByIdRef.current.get(photoId);
    if (!photo) return null;
    return {
      photoId,
      sortTimestampMs: parsePhotoTimestampMs(photo),
      sortKey: photo.fileName.toLowerCase(),
    };
  }, []);

  const flushResumePersistNow = useCallback(
    (explicitPhotoId?: string) => {
      if (resumePersistTimerRef.current !== null) {
        window.clearTimeout(resumePersistTimerRef.current);
        resumePersistTimerRef.current = null;
      }
      const targetId = explicitPhotoId ?? savedResumeIdRef.current;
      if (!targetId) {
        resumeDirtyRef.current = false;
        return;
      }
      if (explicitPhotoId) {
        savedResumeIdRef.current = explicitPhotoId;
        const freshAnchor = buildResumeAnchorForPhoto(explicitPhotoId);
        if (freshAnchor) {
          savedResumeAnchorRef.current = freshAnchor;
        }
      } else if (!resumeDirtyRef.current) {
        return;
      }
      resumeDirtyRef.current = false;
      saveInboxResumePhotoId(targetId);
      const anchor =
        savedResumeAnchorRef.current && savedResumeAnchorRef.current.photoId === targetId
          ? savedResumeAnchorRef.current
          : buildResumeAnchorForPhoto(targetId);
      if (anchor) {
        savedResumeAnchorRef.current = anchor;
        saveInboxResumeAnchor(anchor);
        lastResumeKeyRef.current = `${targetId}|${anchor.sortTimestampMs}|${anchor.sortKey}`;
      } else {
        lastResumeKeyRef.current = targetId;
      }
    },
    [buildResumeAnchorForPhoto]
  );

  const scheduleResumePersist = useCallback(
    (photoId: string) => {
      savedResumeIdRef.current = photoId;
      const anchor = buildResumeAnchorForPhoto(photoId);
      if (anchor) {
        savedResumeAnchorRef.current = anchor;
      }
      const key = anchor
        ? `${photoId}|${anchor.sortTimestampMs}|${anchor.sortKey}`
        : photoId;
      if (lastResumeKeyRef.current === key && !resumeDirtyRef.current) return;
      lastResumeKeyRef.current = key;
      resumeDirtyRef.current = true;
      if (resumePersistTimerRef.current !== null) {
        window.clearTimeout(resumePersistTimerRef.current);
      }
      resumePersistTimerRef.current = window.setTimeout(() => {
        resumePersistTimerRef.current = null;
        flushResumePersistNow();
      }, RESUME_PERSIST_DEBOUNCE_MS);
    },
    [buildResumeAnchorForPhoto, flushResumePersistNow]
  );

  const flushSelectPhotoNow = useCallback((explicitPhotoId?: string | null) => {
    if (selectPhotoTimerRef.current !== null) {
      window.clearTimeout(selectPhotoTimerRef.current);
      selectPhotoTimerRef.current = null;
    }
    if (explicitPhotoId !== undefined) {
      pendingSelectPhotoIdRef.current = undefined;
      selectPhotoRef.current(explicitPhotoId);
      return;
    }
    const pending = pendingSelectPhotoIdRef.current;
    if (pending === undefined) return;
    pendingSelectPhotoIdRef.current = undefined;
    if (selectedPhotoIdRef.current !== pending) {
      selectPhotoRef.current(pending);
    }
  }, []);

  useEffect(() => {
    const onPageHide = () => flushResumePersistNow();
    const onVisibilityChange = () => {
      if (
        typeof document !== "undefined" &&
        (document.hidden || document.visibilityState === "hidden")
      ) {
        flushResumePersistNow();
      }
    };
    window.addEventListener("pagehide", onPageHide);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      flushResumePersistNow();
      flushSelectPhotoNow();
    };
  }, [flushResumePersistNow, flushSelectPhotoNow]);

  const pinPhoto = useCallback(
    (photoId: string | null) => {
      pinnedPhotoIdRef.current = photoId;
      activePhotoIdRef.current = photoId;
      if (photoId) {
        savedResumeIdRef.current = photoId;
        const anchor = buildResumeAnchorForPhoto(photoId);
        if (anchor) {
          savedResumeAnchorRef.current = anchor;
        }
        const key = anchor
          ? `${photoId}|${anchor.sortTimestampMs}|${anchor.sortKey}`
          : photoId;
        if (lastResumeKeyRef.current !== key) {
          resumeDirtyRef.current = true;
        }
      }
      setPinnedPhotoId(photoId);
    },
    [buildResumeAnchorForPhoto]
  );

  const pixelScannedPhotoIds = useMemo(() => {
    const ids = new Set<string>();
    for (const g of scanReport?.groups ?? []) {
      for (const a of g.assessments ?? []) ids.add(a.photoId);
    }
    return ids;
  }, [scanReport]);

  useEffect(() => {
    const waitingForSavedResume =
      (isLoading || isSyncing) &&
      Boolean(savedResumeIdRef.current) &&
      !rawPhotoById.has(savedResumeIdRef.current!);
    if (waitingForSavedResume) return;

    if (activePhotoId && activePhotoId !== pinnedPhotoId) {
      pinnedPhotoIdRef.current = activePhotoId;
      activePhotoIdRef.current = activePhotoId;
      setPinnedPhotoId(activePhotoId);
      setLookOpen(false);
    }
    if (activePhotoId) {
      scheduleResumePersist(activePhotoId);
    }
  }, [activePhotoId, isLoading, isSyncing, pinnedPhotoId, rawPhotoById, scheduleResumePersist]);

  const { nextKeepPhoto, nextDiscardPhoto } = useMemo(() => {
    if (!activeItem || activeItemIdx < 0) {
      return { nextKeepPhoto: null, nextDiscardPhoto: null };
    }
    const nextSibId = pickNextBurstSiblingAfterDecision(
      activeItem,
      clampedPhotoIdx,
      effectivePhotoFlags,
      showAllReviewed
    );
    let nextId = nextSibId;
    if (!nextId) {
      const pickFromItem = (item: TriageItem): string | null => {
        if (showAllReviewed) {
          return pickFirstActionablePhotoId(item, effectivePhotoFlags, true);
        }
        const hasPending = item.photoIds.some(
          (id) => (effectivePhotoFlags.get(id) ?? "none") === "none"
        );
        if (!hasPending) return null;
        return pickFirstActionablePhotoId(item, effectivePhotoFlags, false);
      };
      for (let i = activeItemIdx + 1; i < visibleItems.length; i++) {
        const candidate = pickFromItem(visibleItems[i]);
        if (candidate) {
          nextId = candidate;
          break;
        }
      }
      if (!nextId) {
        for (let i = 0; i < activeItemIdx; i++) {
          const candidate = pickFromItem(visibleItems[i]);
          if (candidate) {
            nextId = candidate;
            break;
          }
        }
      }
    }
    const nextPhoto =
      nextId && nextId !== activePhotoId ? photoById.get(nextId) ?? null : null;
    return { nextKeepPhoto: nextPhoto, nextDiscardPhoto: nextPhoto };
  }, [
    activeItem,
    activeItemIdx,
    activePhotoId,
    clampedPhotoIdx,
    effectivePhotoFlags,
    photoById,
    showAllReviewed,
    visibleItems,
  ]);

  const activeQualityAssessment = useActivePhotoQualityAssessment({
    activePhoto,
    baseAssessment: activeItem && activePhoto ? activeItem.assessments[activePhoto.id] ?? null : null,
    hasPixelScanAssessment: Boolean(activePhoto && pixelScannedPhotoIds.has(activePhoto.id)),
    nextPhoto: nextKeepPhoto,
    backend,
    cache,
  });

  useEffect(() => {
    const targetId = activePhotoId ?? null;
    if (selectedPhotoId === targetId) {
      if (selectPhotoTimerRef.current !== null) {
        window.clearTimeout(selectPhotoTimerRef.current);
        selectPhotoTimerRef.current = null;
      }
      pendingSelectPhotoIdRef.current = undefined;
      return;
    }
    if (targetId === null) {
      if (selectPhotoTimerRef.current !== null) {
        window.clearTimeout(selectPhotoTimerRef.current);
        selectPhotoTimerRef.current = null;
      }
      pendingSelectPhotoIdRef.current = undefined;
      selectPhoto(null);
      return;
    }
    pendingSelectPhotoIdRef.current = targetId;
    if (selectPhotoTimerRef.current !== null) {
      window.clearTimeout(selectPhotoTimerRef.current);
    }
    selectPhotoTimerRef.current = window.setTimeout(() => {
      selectPhotoTimerRef.current = null;
      const pending = pendingSelectPhotoIdRef.current;
      pendingSelectPhotoIdRef.current = undefined;
      if (pending !== undefined && selectedPhotoIdRef.current !== pending) {
        selectPhotoRef.current(pending);
      }
    }, SELECT_PHOTO_SYNC_DEBOUNCE_MS);
    return () => {
      if (selectPhotoTimerRef.current !== null) {
        window.clearTimeout(selectPhotoTimerRef.current);
        selectPhotoTimerRef.current = null;
      }
    };
  }, [activePhotoId, selectedPhotoId, selectPhoto]);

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

  const pushUndoEntry = useCallback((entry: InboxUndoEntry) => {
    const next = [...undoStackRef.current.slice(-(MAX_INBOX_UNDO_STACK - 1)), entry];
    undoStackRef.current = next;
    setUndoStack(next);
    setUndoPillVisible(true);
    if (undoTimerRef.current !== null) {
      window.clearTimeout(undoTimerRef.current);
    }
    undoTimerRef.current = window.setTimeout(() => {
      undoTimerRef.current = null;
      if (mountedRef.current) setUndoPillVisible(false);
    }, UNDO_PILL_VISIBLE_MS);
  }, []);

  const removeUndoEntry = useCallback((entry: InboxUndoEntry) => {
    const idx = undoStackRef.current.lastIndexOf(entry);
    if (idx < 0) return;
    const next = [
      ...undoStackRef.current.slice(0, idx),
      ...undoStackRef.current.slice(idx + 1),
    ];
    undoStackRef.current = next;
    if (mountedRef.current) {
      setUndoStack(next);
      if (next.length === 0) setUndoPillVisible(false);
    }
  }, []);

  const reviewedBurstPhotoIds = useMemo(() => {
    if (showAllReviewed) return undefined;
    const set = new Set<string>();
    for (const p of effectivePhotos) {
      if (p.flag !== "none") set.add(p.id);
    }
    return set.size > 0 ? set : undefined;
  }, [effectivePhotos, showAllReviewed]);

  const getEffectiveFlag = useCallback((photoId: string): Flag => {
    const opt = optimisticFlagsRef.current.get(photoId);
    if (opt !== undefined) return opt;
    return rawPhotoByIdRef.current.get(photoId)?.flag ?? "none";
  }, []);

  const findItemForPhotoId = useCallback(
    (photoId: string): { item: TriageItem; itemIdx: number; photoIdx: number } | null => {
      const items = visibleItemsRef.current;
      for (let i = 0; i < items.length; i++) {
        const pIdx = items[i].photoIds.indexOf(photoId);
        if (pIdx >= 0) return { item: items[i], itemIdx: i, photoIdx: pIdx };
      }
      return null;
    },
    []
  );

  const findNextNeighborPhotoId = useCallback(
    (
      items: readonly TriageItem[],
      currentItemIdx: number,
      includeReviewed: boolean
    ): string | null => {
      const pickFromItem = (item: TriageItem): string | null => {
        if (includeReviewed) {
          return pickFirstActionablePhotoId(item, getEffectiveFlag, true);
        }
        const hasPending = item.photoIds.some((id) => getEffectiveFlag(id) === "none");
        if (!hasPending) return null;
        return pickFirstActionablePhotoId(item, getEffectiveFlag, false);
      };
      for (let i = currentItemIdx + 1; i < items.length; i++) {
        const candidate = pickFromItem(items[i]);
        if (candidate) return candidate;
      }
      for (let i = 0; i < currentItemIdx; i++) {
        const candidate = pickFromItem(items[i]);
        if (candidate) return candidate;
      }
      return null;
    },
    [getEffectiveFlag]
  );

  const enqueueSerializedAction = useCallback(
    (photoId: string, task: () => Promise<void>): Promise<void> => {
      pendingActionCountRef.current += 1;
      pendingPhotoOpsRef.current.set(
        photoId,
        (pendingPhotoOpsRef.current.get(photoId) ?? 0) + 1
      );
      if (mountedRef.current) setPendingTriageCount(pendingActionCountRef.current);
      const run = async () => {
        try {
          await task();
        } finally {
          const nextOps = Math.max(0, (pendingPhotoOpsRef.current.get(photoId) ?? 1) - 1);
          if (nextOps === 0) pendingPhotoOpsRef.current.delete(photoId);
          else pendingPhotoOpsRef.current.set(photoId, nextOps);
          pendingActionCountRef.current = Math.max(0, pendingActionCountRef.current - 1);
          if (mountedRef.current) setPendingTriageCount(pendingActionCountRef.current);
        }
      };
      const next = actionQueueRef.current.then(run, run);
      actionQueueRef.current = next;
      return next;
    },
    []
  );

  const advanceToNext = useCallback(
    (delta: -1 | 1) => {
      swipeControllerRef.current?.flushPendingExitCommit({ suppressPin: true });
      const currentId = activePhotoIdRef.current;
      const includeReviewed = showAllReviewedRef.current;
      let skipSet = reviewedBurstPhotoIds;
      if (!includeReviewed && optimisticFlagsRef.current.size > 0) {
        const merged = new Set<string>(reviewedBurstPhotoIds);
        for (const [id, flag] of optimisticFlagsRef.current.entries()) {
          if (flag !== "none") merged.add(id);
          else merged.delete(id);
        }
        skipSet = merged.size > 0 ? merged : undefined;
      }
      const target = stepCyclicTriagePhoto(visibleItemsRef.current, currentId, delta, skipSet);
      if (!target) return;
      pinPhoto(target.photoId);
      setLookOpen(false);
    },
    [pinPhoto, reviewedBurstPhotoIds]
  );

  const destShortLabel =
    config.destination?.kind === "google_photos"
      ? "Google Photos"
      : config.destination?.kind === "local_folder"
        ? "Local Folder"
        : "Output";

  const executeKeep = useCallback(
    (
      targetPhotoId: string,
      options?: SwipeCommitOptions & { fromSwipeExit?: boolean }
    ): { accepted: boolean; nextPhotoId: string | null } => {
      const suppressPin = Boolean(options?.suppressPin);

      if (inFlightDecisionPhotoIdsRef.current.has(targetPhotoId)) {
        return { accepted: false, nextPhotoId: null };
      }
      const targetPhoto = photoByIdRef.current.get(targetPhotoId);
      const found = findItemForPhotoId(targetPhotoId);
      if (!targetPhoto || !found) {
        return { accepted: false, nextPhotoId: null };
      }

      const includeReviewed = showAllReviewedRef.current;
      const previousFlag = getEffectiveFlag(targetPhotoId);

      // Already kept: advance cleanly to the next photo without snap-back or duplicate writes
      if (previousFlag === "pick") {
        const nextSibId = pickNextBurstSiblingAfterDecision(
          found.item,
          found.photoIdx,
          getEffectiveFlag,
          includeReviewed
        );
        const nextPhotoId =
          nextSibId ??
          findNextNeighborPhotoId(visibleItemsRef.current, found.itemIdx, includeReviewed);
        lastFlushPlanRef.current = { resolved: true, nextPhotoId };
        if (!suppressPin && nextPhotoId) {
          pinPhoto(nextPhotoId);
        }
        setLookOpen(false);
        return { accepted: true, nextPhotoId };
      }

      const prevPinned = targetPhoto.id;
      const wasStagedTrash = isStagedForCleanupTrash(targetPhoto.id);
      const hadOutboxItem = Boolean(getOutboxSnapshot().byPhotoId.get(targetPhoto.id));

      inFlightDecisionPhotoIdsRef.current.add(targetPhoto.id);
      setOptimisticFlag(targetPhoto.id, "pick");
      setLookOpen(false);

      // Advance to next pending shot in the SAME similar/duplicate sequence first; NEVER auto-reject siblings!
      const nextSibId = pickNextBurstSiblingAfterDecision(
        found.item,
        found.photoIdx,
        getEffectiveFlag,
        includeReviewed
      );
      const nextPhotoId =
        nextSibId ??
        findNextNeighborPhotoId(visibleItemsRef.current, found.itemIdx, includeReviewed);
      lastFlushPlanRef.current = { resolved: true, nextPhotoId };
      if (!suppressPin && nextPhotoId) {
        pinPhoto(nextPhotoId);
      }

      const undoEntry: InboxUndoEntry = {
        kind: "approve",
        photo: targetPhoto,
        previousFlag,
        wasStagedTrash,
        hadOutboxItem,
        label: `Kept → ${destShortLabel}`,
      };
      pushUndoEntry(undoEntry);

      void enqueueSerializedAction(targetPhoto.id, async () => {
        try {
          await setFlag("pick", targetPhoto.id, { skipGlobalUndo: true });
          unstageFromCleanupTrash([targetPhoto.id]);
          const latestTarget =
            bridgeRef.current.findPhotoById?.(targetPhoto.id) ?? {
              ...targetPhoto,
              flag: "pick" as const,
            };
          enqueueApprovedPhoto(latestTarget, config.destination);
        } catch (err) {
          removeUndoEntry(undoEntry);
          setOptimisticFlag(targetPhoto.id, previousFlag);
          if (!suppressPin) pinPhoto(prevPinned);
          if (mountedRef.current) {
            showToast(
              "Approve failed",
              err instanceof Error ? err.message : String(err),
              "error"
            );
          }
        } finally {
          inFlightDecisionPhotoIdsRef.current.delete(targetPhoto.id);
        }
      });

      return { accepted: true, nextPhotoId };
    },
    [
      config.destination,
      destShortLabel,
      enqueueSerializedAction,
      findItemForPhotoId,
      findNextNeighborPhotoId,
      getEffectiveFlag,
      pinPhoto,
      pushUndoEntry,
      removeUndoEntry,
      setFlag,
      setOptimisticFlag,
      showToast,
    ]
  );

  const executeDiscard = useCallback(
    (
      targetPhotoId: string,
      options?: SwipeCommitOptions & { fromSwipeExit?: boolean }
    ): { accepted: boolean; nextPhotoId: string | null } => {
      const suppressPin = Boolean(options?.suppressPin);

      if (inFlightDecisionPhotoIdsRef.current.has(targetPhotoId)) {
        return { accepted: false, nextPhotoId: null };
      }
      const targetPhoto = photoByIdRef.current.get(targetPhotoId);
      const found = findItemForPhotoId(targetPhotoId);
      if (!targetPhoto || !found) {
        return { accepted: false, nextPhotoId: null };
      }

      const includeReviewed = showAllReviewedRef.current;
      const previousFlag = getEffectiveFlag(targetPhotoId);

      // Already rejected: advance cleanly without snap-back or duplicate Trash/Outbox writes
      if (previousFlag === "reject") {
        const nextSibId = pickNextBurstSiblingAfterDecision(
          found.item,
          found.photoIdx,
          getEffectiveFlag,
          includeReviewed
        );
        const nextPhotoId =
          nextSibId ??
          findNextNeighborPhotoId(visibleItemsRef.current, found.itemIdx, includeReviewed);
        lastFlushPlanRef.current = { resolved: true, nextPhotoId };
        if (!suppressPin && nextPhotoId) {
          pinPhoto(nextPhotoId);
        }
        setLookOpen(false);
        return { accepted: true, nextPhotoId };
      }

      const prevPinned = targetPhoto.id;
      const wasStagedTrash = isStagedForCleanupTrash(targetPhoto.id);
      const hadOutboxItem = Boolean(getOutboxSnapshot().byPhotoId.get(targetPhoto.id));

      inFlightDecisionPhotoIdsRef.current.add(targetPhoto.id);
      setOptimisticFlag(targetPhoto.id, "reject");
      setLookOpen(false);

      const nextSibId = pickNextBurstSiblingAfterDecision(
        found.item,
        found.photoIdx,
        getEffectiveFlag,
        includeReviewed
      );
      const nextPhotoId =
        nextSibId ??
        findNextNeighborPhotoId(visibleItemsRef.current, found.itemIdx, includeReviewed);
      lastFlushPlanRef.current = { resolved: true, nextPhotoId };
      if (!suppressPin && nextPhotoId) {
        pinPhoto(nextPhotoId);
      }

      const discardLabel =
        targetPhoto.fileSize > 0
          ? `To Delete (${formatFileSize(targetPhoto.fileSize)})`
          : "Staged to Delete";
      const undoEntry: InboxUndoEntry = {
        kind: "skip",
        photo: targetPhoto,
        previousFlag,
        wasStagedTrash,
        hadOutboxItem,
        label: discardLabel,
      };
      pushUndoEntry(undoEntry);

      void enqueueSerializedAction(targetPhoto.id, async () => {
        try {
          await setFlag("reject", targetPhoto.id, { skipGlobalUndo: true });
          removeOutboxItem(targetPhoto.id);
          stageForCleanupTrash([targetPhoto.id]);
        } catch (err) {
          removeUndoEntry(undoEntry);
          setOptimisticFlag(targetPhoto.id, previousFlag);
          if (!suppressPin) pinPhoto(prevPinned);
          if (mountedRef.current) {
            showToast(
              "Delete stage failed",
              err instanceof Error ? err.message : String(err),
              "error"
            );
          }
        } finally {
          inFlightDecisionPhotoIdsRef.current.delete(targetPhoto.id);
        }
      });

      return { accepted: true, nextPhotoId };
    },
    [
      enqueueSerializedAction,
      findItemForPhotoId,
      findNextNeighborPhotoId,
      getEffectiveFlag,
      pinPhoto,
      pushUndoEntry,
      removeUndoEntry,
      setFlag,
      setOptimisticFlag,
      showToast,
    ]
  );

  const handleKeep = useCallback(
    (targetPhotoId?: string) => {
      if (targetPhotoId) {
        executeKeep(targetPhotoId);
        return;
      }
      const pending = swipeControllerRef.current?.getPendingExit() ?? null;
      if (pending) {
        lastFlushPlanRef.current = { resolved: false, nextPhotoId: null };
        swipeControllerRef.current?.flushPendingExitCommit();
        const nextTargetId = lastFlushPlanRef.current.resolved
          ? lastFlushPlanRef.current.nextPhotoId
          : pending.nextPhotoId;
        if (nextTargetId && nextTargetId !== pending.photoId) {
          executeKeep(nextTargetId);
        }
        return;
      }
      const curId = activePhotoIdRef.current;
      if (curId) executeKeep(curId);
    },
    [executeKeep]
  );

  const handleDiscard = useCallback(
    (targetPhotoId?: string) => {
      if (targetPhotoId) {
        executeDiscard(targetPhotoId);
        return;
      }
      const pending = swipeControllerRef.current?.getPendingExit() ?? null;
      if (pending) {
        lastFlushPlanRef.current = { resolved: false, nextPhotoId: null };
        swipeControllerRef.current?.flushPendingExitCommit();
        const nextTargetId = lastFlushPlanRef.current.resolved
          ? lastFlushPlanRef.current.nextPhotoId
          : pending.nextPhotoId;
        if (nextTargetId && nextTargetId !== pending.photoId) {
          executeDiscard(nextTargetId);
        }
        return;
      }
      const curId = activePhotoIdRef.current;
      if (curId) executeDiscard(curId);
    },
    [executeDiscard]
  );

  const runWithBusy = useCallback(async (label: string, fn: () => Promise<void>) => {
    if (isEditingPhotoRef.current) return;
    isEditingPhotoRef.current = true;
    setIsEditingPhoto(true);
    try {
      await fn();
    } catch (err) {
      if (mountedRef.current) {
        showToast(label, err instanceof Error ? err.message : String(err), "error");
      }
    } finally {
      isEditingPhotoRef.current = false;
      if (mountedRef.current) setIsEditingPhoto(false);
    }
  }, [showToast]);

  const handleUndoLast = useCallback(async () => {
    // If a swipe exit animation is mid-flight, cancel it cleanly instead of committing and undoing an older photo!
    if (swipeControllerRef.current?.cancelPendingExit?.()) {
      return;
    }

    const stack = undoStackRef.current;
    if (stack.length === 0) return;
    const action = stack[stack.length - 1];
    const remaining = stack.slice(0, -1);
    undoStackRef.current = remaining;
    setUndoStack(remaining);
    if (undoTimerRef.current !== null) {
      window.clearTimeout(undoTimerRef.current);
      undoTimerRef.current = null;
    }
    if (remaining.length > 0) {
      setUndoPillVisible(true);
      undoTimerRef.current = window.setTimeout(() => {
        undoTimerRef.current = null;
        if (mountedRef.current) setUndoPillVisible(false);
      }, UNDO_PILL_VISIBLE_MS);
    } else {
      setUndoPillVisible(false);
    }

    inFlightDecisionPhotoIdsRef.current.delete(action.photo.id);
    setOptimisticFlag(action.photo.id, action.previousFlag);
    pinPhoto(action.photo.id);
    setLookOpen(false);

    await enqueueSerializedAction(action.photo.id, async () => {
      try {
        await setFlag(action.previousFlag, action.photo.id, { skipGlobalUndo: true });
        const latestPhoto = rawPhotoByIdRef.current.get(action.photo.id) ?? action.photo;
        if (action.previousFlag === "pick") {
          forgetDiscardedPhoto(latestPhoto);
          unstageFromCleanupTrash([action.photo.id]);
          enqueueApprovedPhoto(latestPhoto, config.destination);
        } else if (action.previousFlag === "reject") {
          const existingOutbox = getOutboxSnapshot().byPhotoId.get(action.photo.id);
          if (existingOutbox && existingOutbox.status !== "delivered") {
            removeOutboxItem(action.photo.id);
          }
          if (action.wasStagedTrash) {
            stageForCleanupTrash([action.photo.id]);
          } else {
            unstageFromCleanupTrash([action.photo.id]);
          }
        } else {
          // Restoring back to pending ("none")
          if (action.kind === "approve") {
            const existingOutbox = getOutboxSnapshot().byPhotoId.get(action.photo.id);
            if (existingOutbox && existingOutbox.status !== "delivered") {
              removeOutboxItem(action.photo.id);
            }
          } else {
            forgetDiscardedPhoto(latestPhoto);
          }
          if (action.wasStagedTrash) {
            stageForCleanupTrash([action.photo.id]);
          } else {
            unstageFromCleanupTrash([action.photo.id]);
          }
        }
        if (mountedRef.current) {
          showToast("Undone", action.photo.fileName, "info");
        }
      } catch (err) {
        const restored = [...undoStackRef.current, action].slice(-MAX_INBOX_UNDO_STACK);
        undoStackRef.current = restored;
        setOptimisticFlag(
          action.photo.id,
          action.kind === "approve" ? "pick" : "reject"
        );
        if (mountedRef.current) {
          setUndoStack(restored);
          showToast("Undo failed", err instanceof Error ? err.message : String(err), "error");
        }
      }
    });
  }, [config.destination, enqueueSerializedAction, pinPhoto, setFlag, setOptimisticFlag, showToast]);

  const handleToggleAuto = useCallback(async () => {
    swipeControllerRef.current?.flushPendingExitCommit();
    const targetId = activePhotoIdRef.current;
    const targetPhoto = (targetId ? photoByIdRef.current.get(targetId) : null) ?? activePhoto;
    if (!targetPhoto) return;
    await runWithBusy("Auto-Enhance failed", async () => {
      const outcome = await togglePhotoAutoEnhance({
        photo: targetPhoto, backend, look: defaultLook,
        cachedThumbUrl: cache.getThumbnail(targetPhoto.id)?.dataUrl ?? null,
        onUpdated: (u) => bridgeRef.current.patchLocalPhoto(u),
      });
      if (!mountedRef.current) return;
      if (outcome === "applied") {
        setLookByPhotoId((prev) => ({ ...prev, [targetPhoto.id]: defaultLook }));
        showToast("Auto-Enhanced", targetPhoto.fileName, "success");
      } else if (outcome === "reset") {
        setLookByPhotoId((prev) => { const n = { ...prev }; delete n[targetPhoto.id]; return n; });
        showToast("Original restored", targetPhoto.fileName, "info");
      } else {
        showToast("Still loading photo", "Wait a moment for the preview, then tap again.", "info");
      }
    });
  }, [activePhoto, backend, bridgeRef, cache, defaultLook, runWithBusy, showToast]);

  const handleSelectLook = useCallback(async (look: InboxAutoLook) => {
    swipeControllerRef.current?.flushPendingExitCommit();
    const targetId = activePhotoIdRef.current;
    const targetPhoto = (targetId ? photoByIdRef.current.get(targetId) : null) ?? activePhoto;
    if (!targetPhoto) return;
    await runWithBusy("Look failed", async () => {
      const applied = await applyInboxAutoLook({
        photo: targetPhoto, look, backend,
        cachedThumbUrl: cache.getThumbnail(targetPhoto.id)?.dataUrl ?? null,
        onUpdated: (u) => {
          bridgeRef.current.patchLocalPhoto(u);
          if (u.flag === "pick") reconcileOutboxPhotoEdits(u);
        },
      });
      if (applied && mountedRef.current) {
        setLookByPhotoId((prev) => ({ ...prev, [targetPhoto.id]: look }));
      } else if (!applied && mountedRef.current) {
        showToast("Still loading photo", "Wait a moment for the preview, then tap the look again.", "info");
      }
    });
  }, [activePhoto, backend, bridgeRef, cache, runWithBusy, showToast]);

  const handleAutoLevel = useCallback(async () => {
    swipeControllerRef.current?.flushPendingExitCommit();
    const targetId = activePhotoIdRef.current;
    const targetPhoto = (targetId ? photoByIdRef.current.get(targetId) : null) ?? activePhoto;
    if (!targetPhoto) return;
    await runWithBusy("Auto-Level failed", async () => {
      const res = await toggleInboxAutoLevel({
        photo: targetPhoto, backend,
        cachedThumbUrl: cache.getThumbnail(targetPhoto.id)?.dataUrl ?? null,
        onUpdated: (u) => bridgeRef.current.patchLocalPhoto(u),
      });
      if (!mountedRef.current) return;
      if (res.state === "leveled") showToast("Auto-Leveled", `${res.angleDeg > 0 ? "+" : ""}${res.angleDeg.toFixed(1)}°`, "success");
      else if (res.state === "reset") showToast("Level Reset", "0.0°", "info");
      else showToast("Already Level", "Horizon looks straight", "info");
    });
  }, [activePhoto, backend, bridgeRef, cache, runWithBusy, showToast]);

  const handleOpenEdit = useCallback(() => {
    const ctrl = swipeControllerRef.current;
    const pending = ctrl?.getPendingExit() ?? null;
    if (pending) {
      if (ctrl?.cancelPendingExit?.()) {
        const photo = photoByIdRef.current.get(pending.photoId) ?? activePhoto;
        if (!photo) return;
        setLookOpen(false);
        flushResumePersistNow(photo.id);
        flushSelectPhotoNow(photo.id);
        setActiveModule("develop");
        return;
      }
      ctrl?.flushPendingExitCommit();
      const nextId = activePhotoIdRef.current;
      if (!nextId || nextId === pending.photoId) return;
      setLookOpen(false);
      flushResumePersistNow(nextId);
      flushSelectPhotoNow(nextId);
      setActiveModule("develop");
      return;
    }
    const curId = activePhotoIdRef.current;
    const curPhoto = (curId ? photoByIdRef.current.get(curId) : null) ?? activePhoto;
    if (!curPhoto) return;
    setLookOpen(false);
    flushResumePersistNow(curPhoto.id);
    flushSelectPhotoNow(curPhoto.id);
    setActiveModule("develop");
  }, [activePhoto, flushResumePersistNow, flushSelectPhotoNow, setActiveModule]);

  const handleSelectBurstSibling = useCallback(
    (pid: string) => {
      swipeControllerRef.current?.flushPendingExitCommit({ suppressPin: true });
      pinPhoto(pid);
      setLookOpen(false);
    },
    [pinPhoto]
  );
  const handleSwipeKeep = useCallback(
    (targetPhotoId: string, options?: SwipeCommitOptions) =>
      executeKeep(targetPhotoId, { ...options, fromSwipeExit: true }),
    [executeKeep]
  );
  const handleSwipeDiscard = useCallback(
    (targetPhotoId: string, options?: SwipeCommitOptions) =>
      executeDiscard(targetPhotoId, { ...options, fromSwipeExit: true }),
    [executeDiscard]
  );
  const handleDockKeep = useCallback(() => {
    handleKeep();
  }, [handleKeep]);
  const handleDockDiscard = useCallback(() => {
    handleDiscard();
  }, [handleDiscard]);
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

  const topUndo = undoStack.length > 0 ? undoStack[undoStack.length - 1] : null;
  const showUndoPill = Boolean(undoPillVisible && topUndo);

  useInboxKeybindings({
    hasActivePhoto: Boolean(activePhoto),
    canUndo: undoStack.length > 0,
    onKeep: handleDockKeep,
    onDiscard: handleDockDiscard,
    onUndo: () => void handleUndoLast(),
    onNavigate: advanceToNext,
    onToggleBlinkies: toggleHighlightBlinkies,
    onToggleAuto: handleToggleAutoVoid,
    onAutoLevel: handleAutoLevelVoid,
    onOpenEdit: handleOpenEdit,
    onShowBeforeChange: setShowBeforeKey,
  });

  const navigablePhotoCount = useMemo(() => {
    if (showAllReviewed) return visiblePhotoCount;
    let count = 0;
    for (const item of visibleItems) {
      for (const pid of item.photoIds) {
        if (pid === activePhotoId || effectivePhotoFlags.get(pid) === "none") {
          count += 1;
        }
      }
    }
    return count;
  }, [activePhotoId, effectivePhotoFlags, showAllReviewed, visibleItems, visiblePhotoCount]);

  const { stagedTrashCount, stagedTrashSizeLabel } = useMemo(() => {
    let count = 0;
    let bytes = 0;
    for (const p of effectivePhotos) {
      if (p.flag === "reject" && cleanupTrashIds.has(p.id)) {
        count += 1;
        bytes += Math.max(0, p.fileSize || 0);
      }
    }
    return { stagedTrashCount: count, stagedTrashSizeLabel: formatFileSize(bytes) };
  }, [effectivePhotos, cleanupTrashIds]);

  const counters = useMemo(
    () =>
      computeTriageCounters({
        visibleItems,
        activeItem,
        activePhotoId,
        photoFlags: effectivePhotoFlags,
        showAllReviewed,
        totalCatalogPhotos: stats.totalPhotos,
        pendingCatalogPhotos: stats.pendingPhotos,
      }),
    [
      visibleItems,
      activeItem,
      activePhotoId,
      effectivePhotoFlags,
      showAllReviewed,
      stats.totalPhotos,
      stats.pendingPhotos,
    ]
  );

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

  return (
    <div className="inbox-workspace is-clean-deck" data-testid="inbox-view">
      <div className="deck-progress-hairline" aria-hidden="true">
        <div className="deck-progress-fill" style={{ width: `${counters.progressPct}%` }} />
      </div>

      <div className="deck-floating-hud">
        <div className="deck-hud-left">
          {activeItem && activePhoto && (
            <span className="deck-counter-pill tabular-nums" data-testid="inbox-progress-text">
              {counters.primaryText}
              {counters.burstBadgeText && (
                <span className="deck-burst-counter" data-testid="inbox-burst-badge">
                  {counters.burstBadgeText}
                </span>
              )}
              <AutoPolishIndicator />
            </span>
          )}
          {showAllReviewed && (
            <button
              type="button"
              className="deck-reviewed-back-pill"
              data-testid="btn-inbox-exit-reviewed"
              onClick={(e) => {
                e.currentTarget.blur();
                setShowAllReviewed(false);
              }}
              title="Return to pending review deck"
            >
              Reviewed · Back
            </button>
          )}
        </div>
        {(stagedTrashCount > 0 || showUndoPill) && (
          <div className="deck-hud-right">
            {stagedTrashCount > 0 && (
              <button
                type="button"
                className="deck-trash-pill tabular-nums"
                data-testid="cleanup-trash-pill"
                onClick={(e) => {
                  e.currentTarget.blur();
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
            {showUndoPill && topUndo && (
              <button
                type="button"
                className="deck-undo-pill"
                data-testid="btn-inbox-undo"
                onClick={(e) => {
                  e.currentTarget.blur();
                  void handleUndoLast();
                }}
              >
                <span className="deck-undo-label">{topUndo.label}</span>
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
              lookOpen={lookOpen}
              showBeforeExternal={showBeforeKey}
              highlightBlinkies={highlightBlinkies}
              activeAssessment={activeQualityAssessment}
              hasPrev={navigablePhotoCount > 1}
              hasNext={navigablePhotoCount > 1}
              ensurePreview={ensurePreview}
              backend={backend}
              onNavigate={advanceToNext}
              onSwipeKeep={handleSwipeKeep}
              onSwipeDiscard={handleSwipeDiscard}
              swipeControllerRef={swipeControllerRef}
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
                      onClick={handleSelectBurstSibling}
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
                  busy={isEditingPhoto}
                  onSelectLook={handleSelectLookVoid}
                  onToggleAuto={handleToggleAutoVoid}
                  onAutoLevel={handleAutoLevelVoid}
                  onClose={handleCloseLook}
                />
              )}
              <InboxActionDock
                activeFlag={activePhoto.flag}
                lookOpen={lookOpen}
                busy={isEditingPhoto}
                onDiscard={handleDockDiscard}
                onToggleLook={handleToggleLook}
                onKeep={handleDockKeep}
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
