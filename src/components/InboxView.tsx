import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FolderPlus, Sparkles } from "lucide-react";
import type { CatalogScanReport } from "../types/ipc";
import {
  TriageFilterMode,
  buildChronologicalTriageQueue,
  filterTriageItems,
} from "../engine/triageQueue";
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
import { useCatalog, useUi } from "../store/useDarkKnightStore";
import { useStoreInternals } from "../store/UiContext";
import { useCloudPublish } from "../store/CloudPublishContext";
import { useViewportMode } from "../hooks/useViewportMode";
import { InboxGroupRail } from "./InboxGroupRail";
import { InboxStageCanvas } from "./InboxStageCanvas";
import {
  BurstSiblingThumb,
  InboxActionDock,
  InboxPolishStrip,
  InboxTopStrip,
} from "./InboxSubControls";
import { useInboxKeybindings } from "./useInboxKeybindings";

export const InboxView: React.FC = () => {
  const { isDesktop, setActiveModule, showToast } = useUi();
  const {
    isLoading,
    allPhotos,
    selectPhoto,
    setFlag,
    ensureThumbnail,
    ensurePreview,
    loadDemoGallery,
  } = useCatalog();
  const { backend, bridgeRef, cache } = useStoreInternals();
  const { openPublishModal } = useCloudPublish();
  const { isMobile } = useViewportMode();
  const autoStatus = useTriageAutoEnhanceStatus();

  const [scanReport, setScanReport] = useState<CatalogScanReport | null>(null);
  const [isScanning, setIsScanning] = useState(false);
  const [filterMode, setFilterMode] = useState<TriageFilterMode>("all");
  const [activeItemId, setActiveItemId] = useState<string | null>(null);
  const [activePhotoIdx, setActivePhotoIdx] = useState(0);
  const [compareMode, setCompareMode] = useState(false);
  const [showBeforeKey, setShowBeforeKey] = useState(false);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [lookByPhotoId, setLookByPhotoId] = useState<Record<string, InboxAutoLook>>({});
  const [defaultLook, setDefaultLook] = useState<InboxAutoLook>(() =>
    getPreferredAutoLook()
  );
  const lastScannedKeyRef = useRef<string>("");
  const scanSeqRef = useRef<number>(0);
  const mountedRef = useRef<boolean>(true);
  const allPhotosRef = useRef(allPhotos);
  allPhotosRef.current = allPhotos;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const photoById = useMemo(
    () => new Map(allPhotos.map((p) => [p.id, p])),
    [allPhotos]
  );

  const catalogIdsKey = useMemo(
    () => allPhotos.map((p) => p.id).join(","),
    [allPhotos]
  );

  const runBurstScan = useCallback(async () => {
    const seq = ++scanSeqRef.current;
    if (allPhotosRef.current.length < 2) {
      setScanReport(null);
      setIsScanning(false);
      return;
    }
    setIsScanning(true);
    try {
      const report = await backend.scanCatalogDuplicatesAndIntegrity(10);
      if (mountedRef.current && scanSeqRef.current === seq) {
        setScanReport(report);
      }
    } catch {
      if (mountedRef.current && scanSeqRef.current === seq) {
        setScanReport(null);
      }
    } finally {
      if (mountedRef.current && scanSeqRef.current === seq) {
        setIsScanning(false);
      }
    }
  }, [backend]);

  useEffect(() => {
    if (!catalogIdsKey) {
      lastScannedKeyRef.current = "";
      scanSeqRef.current++;
      setScanReport(null);
      return;
    }
    if (catalogIdsKey === lastScannedKeyRef.current) return;
    lastScannedKeyRef.current = catalogIdsKey;
    void runBurstScan();
  }, [catalogIdsKey, runBurstScan]);

  // Pre-filtration Auto-Enhance: keyed on catalogIdsKey (NOT allPhotos ref!) so local
  // patches & Keep/Discard flags never abort & restart the background batch!
  useEffect(() => {
    if (!catalogIdsKey) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      if (controller.signal.aborted) return;
      enqueuePreFiltrationAutoEnhance({
        photos: allPhotosRef.current,
        backend,
        getCachedThumbUrl: (id) => cache.getThumbnail(id)?.dataUrl ?? null,
        getLatestPhoto: (id) =>
          allPhotosRef.current.find((p) => p.id === id) ?? null,
        onPhotoEnhanced: (updated) => {
          bridgeRef.current.patchLocalPhoto(updated);
        },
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
    () => filterTriageItems(allItems, filterMode),
    [allItems, filterMode]
  );

  const activeItemIdx = useMemo(() => {
    if (visibleItems.length === 0) return -1;
    if (activeItemId) {
      const found = visibleItems.findIndex((i) => i.id === activeItemId);
      if (found >= 0) return found;
    }
    const firstPending = visibleItems.findIndex((i) => i.pendingCount > 0);
    return firstPending >= 0 ? firstPending : 0;
  }, [activeItemId, visibleItems]);

  const activeItem = activeItemIdx >= 0 ? visibleItems[activeItemIdx] : null;

  useEffect(() => {
    if (activeItem && activeItem.id !== activeItemId) {
      setActiveItemId(activeItem.id);
      if (filterMode === "discarded" && activeItem.photoIds.length > 1) {
        const rejIdx = activeItem.photoIds.findIndex(
          (id) => (photoById.get(id)?.flag ?? "none") === "reject"
        );
        setActivePhotoIdx(rejIdx >= 0 ? rejIdx : 0);
      } else {
        setActivePhotoIdx(0);
      }
      setCompareMode(false);
    }
  }, [activeItem, activeItemId, filterMode, photoById]);

  const clampedPhotoIdx = activeItem
    ? Math.max(0, Math.min(activePhotoIdx, activeItem.photoIds.length - 1))
    : 0;

  const activePhotoId = activeItem?.photoIds[clampedPhotoIdx] ?? null;
  const activePhoto = activePhotoId ? photoById.get(activePhotoId) ?? null : null;

  // Pair active photo cleanly for 2-Up: if viewing Best Pick, compare against Runner-Up (#2);
  // if viewing a sibling, compare against Best Pick!
  const comparePartnerId = useMemo(() => {
    if (!activeItem || !activePhotoId || activeItem.photoIds.length < 2) return null;
    if (activePhotoId !== activeItem.bestPhotoId) return activeItem.bestPhotoId;
    return activeItem.photoIds.find((id) => id !== activePhotoId) ?? null;
  }, [activeItem, activePhotoId]);
  const comparePartnerPhoto = comparePartnerId
    ? photoById.get(comparePartnerId) ?? null
    : null;

  useEffect(() => {
    if (activePhotoId) {
      selectPhoto(activePhotoId);
    }
  }, [activePhotoId, selectPhoto]);

  const advanceToNext = useCallback(
    (delta: -1 | 1) => {
      if (visibleItems.length === 0 || activeItemIdx < 0) return;
      const nextIdx = Math.max(
        0,
        Math.min(visibleItems.length - 1, activeItemIdx + delta)
      );
      const next = visibleItems[nextIdx];
      if (next) {
        setActiveItemId(next.id);
        setActivePhotoIdx(0);
        setCompareMode(false);
      }
    },
    [activeItemIdx, visibleItems]
  );

  const handleKeep = useCallback(async () => {
    if (!activeItem || !activePhoto || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      await setFlag("pick", activePhoto.id);
      if (activeItem.photoIds.length > 1) {
        for (const siblingId of activeItem.photoIds) {
          if (siblingId === activePhoto.id) continue;
          const sib = photoById.get(siblingId);
          if (sib && sib.flag === "none") {
            await setFlag("reject", siblingId);
          }
        }
      }
      if (mountedRef.current && activeItemIdx < visibleItems.length - 1) {
        advanceToNext(1);
      }
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  }, [
    activeItem,
    activeItemIdx,
    activePhoto,
    advanceToNext,
    photoById,
    setFlag,
    visibleItems.length,
  ]);

  const handleDiscard = useCallback(async () => {
    if (!activeItem || !activePhoto || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      await setFlag("reject", activePhoto.id);
      if (!mountedRef.current) return;
      if (activeItem.photoIds.length > 1) {
        const nextSib = activeItem.photoIds.findIndex(
          (id, idx) =>
            idx !== clampedPhotoIdx && (photoById.get(id)?.flag ?? "none") !== "reject"
        );
        if (nextSib >= 0) {
          setActivePhotoIdx(nextSib);
          return;
        }
      }
      if (activeItemIdx < visibleItems.length - 1) {
        advanceToNext(1);
      }
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  }, [
    activeItem,
    activeItemIdx,
    activePhoto,
    advanceToNext,
    clampedPhotoIdx,
    photoById,
    setFlag,
    visibleItems.length,
  ]);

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
      } finally {
        busyRef.current = false;
        if (mountedRef.current) setBusy(false);
      }
    },
    [activePhoto, backend, bridgeRef, cache]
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
        const sign = res.angleDeg > 0 ? "+" : "";
        showToast("Auto-Leveled", `${sign}${res.angleDeg.toFixed(1)}°`, "success");
      } else if (res.state === "reset") {
        showToast("Level Reset", "0.0°", "info");
      } else {
        showToast("Already Level", "Horizon looks straight", "info");
      }
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  }, [activePhoto, backend, bridgeRef, cache, showToast]);

  const handleOpenEdit = useCallback(() => {
    if (!activePhoto) return;
    selectPhoto(activePhoto.id);
    setActiveModule("develop");
  }, [activePhoto, selectPhoto, setActiveModule]);

  useInboxKeybindings({
    hasActivePhoto: Boolean(activePhoto),
    isBurstItem: Boolean(activeItem && activeItem.photoIds.length > 1),
    onKeep: () => void handleKeep(),
    onDiscard: () => void handleDiscard(),
    onNavigate: advanceToNext,
    onToggleCompare: () => setCompareMode((prev) => !prev),
    onToggleAuto: () => void handleToggleAuto(),
    onAutoLevel: () => void handleAutoLevel(),
    onOpenEdit: handleOpenEdit,
    onShowBeforeChange: setShowBeforeKey,
  });

  const triggerImport = () => {
    window.dispatchEvent(new Event("dk-open-import-hub"));
  };

  if (isLoading) {
    return (
      <div className="inbox-workspace workspace-empty" data-testid="inbox-view">
        <p className="empty-subtitle">Preparing your review inbox...</p>
      </div>
    );
  }

  if (allPhotos.length === 0) {
    return (
      <div className="inbox-workspace workspace-empty" data-testid="inbox-view">
        <div className="empty-card inbox-empty-card">
          <h2 className="empty-title">Review New Photos</h2>
          <p className="empty-subtitle">
            Import RAW (.CR3, .DNG) or JPEG photos. DarkKnight automatically
            auto-enhances every shot, groups bursts chronologically, and helps you
            pick keepers in minutes — never deleting your originals.
          </p>
          <div className="inbox-empty-actions">
            <button
              type="button"
              data-testid="btn-inbox-import"
              className="dk-btn dk-btn-primary inbox-empty-cta"
              onClick={triggerImport}
            >
              <FolderPlus size={16} />
              <span>Import Photos (Google Photos · Drive · Local)</span>
            </button>
            {!isDesktop && (
              <button
                type="button"
                data-testid="btn-inbox-demo"
                className="dk-btn dk-btn-secondary inbox-empty-cta"
                onClick={() => void loadDemoGallery()}
              >
                <Sparkles size={15} />
                <span>Try Demo Gallery</span>
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  const isBurstItem = Boolean(activeItem && activeItem.photoIds.length > 1);
  const isActiveBestPick = Boolean(
    isBurstItem && activePhoto && activeItem && activePhoto.id === activeItem.bestPhotoId
  );
  const isActiveAutoEnhanced = activePhoto ? hasToneOrColorEdits(activePhoto.edits) : false;
  const activeLook: InboxAutoLook | null = activePhoto
    ? activePhoto.edits.bwEnabled
      ? "bw"
      : lookByPhotoId[activePhoto.id] ?? (isActiveAutoEnhanced ? defaultLook : null)
    : null;

  return (
    <div className="inbox-workspace" data-testid="inbox-view">
      <InboxTopStrip
        stats={stats}
        filterMode={filterMode}
        autoStatus={autoStatus}
        isScanning={isScanning}
        onChangeFilter={(nextMode) => {
          setFilterMode(nextMode);
          if (nextMode === "discarded" && activeItem && activeItem.photoIds.length > 1) {
            const rejIdx = activeItem.photoIds.findIndex(
              (id) => (photoById.get(id)?.flag ?? "none") === "reject"
            );
            if (rejIdx >= 0) setActivePhotoIdx(rejIdx);
          }
        }}
        onRescan={() => void runBurstScan()}
        onPublishKeepers={() => openPublishModal("publish")}
      />

      <div className="inbox-body">
        {!isMobile && (
          <InboxGroupRail
            items={visibleItems}
            activeItemId={activeItem?.id ?? null}
            photoById={photoById}
            ensureThumbnail={ensureThumbnail}
            onSelectItem={(id) => {
              setActiveItemId(id);
              setActivePhotoIdx(0);
              setCompareMode(false);
            }}
          />
        )}

        <div className="inbox-stage-column">
          {activeItem && activePhoto ? (
            <>
              <InboxStageCanvas
                activePhoto={activePhoto}
                comparePartnerPhoto={comparePartnerPhoto}
                compareMode={compareMode}
                showBeforeExternal={showBeforeKey}
                activeAssessment={activeItem.assessments[activePhoto.id] ?? null}
                partnerAssessment={
                  comparePartnerPhoto
                    ? activeItem.assessments[comparePartnerPhoto.id] ?? null
                    : null
                }
                isBestPick={isActiveBestPick}
                partnerIsBestPick={Boolean(
                  comparePartnerPhoto && comparePartnerPhoto.id === activeItem.bestPhotoId
                )}
                hasPrev={activeItemIdx > 0}
                hasNext={activeItemIdx < visibleItems.length - 1}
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

              <InboxPolishStrip
                activeLook={activeLook}
                straightenDeg={activePhoto.edits.straighten}
                busy={busy}
                onSelectLook={(look) => void handleSelectLook(look)}
                onAutoLevel={() => void handleAutoLevel()}
              />

              <InboxActionDock
                activeFlag={activePhoto.flag}
                isBurstItem={isBurstItem}
                isBestPick={isActiveBestPick}
                compareMode={compareMode}
                isAutoEnhanced={isActiveAutoEnhanced}
                busy={busy}
                onDiscard={() => void handleDiscard()}
                onToggleCompare={() => setCompareMode((prev) => !prev)}
                onToggleAuto={() => void handleToggleAuto()}
                onKeep={() => void handleKeep()}
                onOpenEdit={handleOpenEdit}
              />
            </>
          ) : (
            <div className="inbox-filtered-empty" data-testid="inbox-filtered-empty">
              <h3>
                {filterMode === "pending"
                  ? "All caught up!"
                  : `No photos in "${filterMode}"`}
              </h3>
              <p className="empty-subtitle">
                {stats.keptPhotos} kept · {stats.discardedPhotos} discarded (all
                originals stay untouched).
              </p>
              <div className="inbox-empty-actions">
                {filterMode !== "all" && (
                  <button
                    type="button"
                    className="dk-btn dk-btn-secondary"
                    onClick={() => setFilterMode("all")}
                  >
                    Show Full Timeline
                  </button>
                )}
                {stats.keptPhotos > 0 && (
                  <button
                    type="button"
                    data-testid="btn-inbox-empty-publish"
                    className="dk-btn dk-btn-primary"
                    onClick={() => openPublishModal("publish")}
                  >
                    Publish {stats.keptPhotos} Keepers → Google Photos
                  </button>
                )}
                <button
                  type="button"
                  data-testid="btn-inbox-go-picks"
                  className={
                    stats.keptPhotos > 0
                      ? "dk-btn dk-btn-secondary"
                      : "dk-btn dk-btn-primary"
                  }
                  onClick={() => setActiveModule("library")}
                >
                  View Picks
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
