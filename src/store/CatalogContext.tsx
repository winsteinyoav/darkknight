import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  CollectionRecord,
  KeywordRecord,
  ListPhotosFilter,
  PhotoRecord,
  SmartCollectionRecord,
} from "../types/darkknight";
import { pickInitialCompareCandidate } from "./selectionHelpers";
import {
  CatalogContextValue,
  INITIAL_FILTERS,
  IptcMetadataLocal,
  PhotoWithStack,
  ShiftCaptureTimeResultLocal,
  StackOperationResultLocal,
  checkHasActiveFilters,
} from "./storeTypes";
import { useStoreInternals } from "./UiContext";
import { createCatalogLibraryActions } from "./catalogLibraryActions";
import { createCatalogSelectionActions } from "./catalogSelectionActions";

const CatalogContext = createContext<CatalogContextValue | null>(null);
const SEARCH_DEBOUNCE_MS = 150;

export const CatalogProvider: React.FC<{ children: React.ReactNode }> = ({
  children,
}) => {
  const {
    backend,
    cache,
    bridgeRef,
    setActiveModuleRaw,
    setLibraryViewRaw,
    setRemoveModalPhotoIdRaw,
    setSmartCollectionModalOpenRaw,
    setEnhanceModalOpenRaw,
    removeModalPhotoIdRef,
    showToast,
  } = useStoreInternals();

  const [isLoading, setIsLoading] = useState(true);
  const [allPhotos, setAllPhotos] = useState<PhotoRecord[]>([]);
  const [photos, setPhotos] = useState<PhotoRecord[]>([]);
  const [selectedPhotoId, setSelectedPhotoId] = useState<string | null>(null);
  const [selectedPhotoIds, setSelectedPhotoIds] = useState<string[]>([]);
  const [compareCandidateId, setCompareCandidateId] = useState<string | null>(
    null
  );
  const [filters, setFiltersState] = useState<ListPhotosFilter>(INITIAL_FILTERS);
  const [collections, setCollections] = useState<CollectionRecord[]>([]);
  const [keywords, setKeywords] = useState<KeywordRecord[]>([]);
  const [smartCollections, setSmartCollections] = useState<
    SmartCollectionRecord[]
  >([]);
  const [surveyPhotoIds, setSurveyPhotoIds] = useState<string[]>([]);
  const [expandedStackIds, setExpandedStackIds] = useState<Set<string>>(
    () => new Set()
  );

  const filtersRef = useRef<ListPhotosFilter>(filters);
  filtersRef.current = filters;
  const photosRef = useRef<PhotoRecord[]>(photos);
  photosRef.current = photos;
  const allPhotosRef = useRef<PhotoRecord[]>(allPhotos);
  allPhotosRef.current = allPhotos;
  const selectedPhotoIdRef = useRef<string | null>(selectedPhotoId);
  selectedPhotoIdRef.current = selectedPhotoId;
  const selectedPhotoIdsRef = useRef<string[]>(selectedPhotoIds);
  selectedPhotoIdsRef.current = selectedPhotoIds;
  const selectionAnchorIdRef = useRef<string | null>(null);
  const compareCandidateIdRef = useRef<string | null>(compareCandidateId);
  compareCandidateIdRef.current = compareCandidateId;
  const surveyPhotoIdsRef = useRef<string[]>(surveyPhotoIds);
  surveyPhotoIdsRef.current = surveyPhotoIds;
  const searchDebounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null
  );
  const catalogRequestIdRef = useRef<number>(0);

  useEffect(() => {
    return () => {
      if (searchDebounceTimerRef.current) {
        clearTimeout(searchDebounceTimerRef.current);
      }
    };
  }, []);

  const findPhotoById = useCallback(
    (photoId: string | null): PhotoRecord | null => {
      if (!photoId) return null;
      return (
        photosRef.current.find((p) => p.id === photoId) ??
        allPhotosRef.current.find((p) => p.id === photoId) ??
        null
      );
    },
    []
  );

  const patchLocalPhoto = useCallback((updated: PhotoRecord) => {
    allPhotosRef.current = allPhotosRef.current.map((p) =>
      p.id === updated.id ? updated : p
    );
    photosRef.current = photosRef.current.map((p) =>
      p.id === updated.id ? updated : p
    );
    setAllPhotos(allPhotosRef.current);
    setPhotos(photosRef.current);
  }, []);

  const patchLocalPhotos = useCallback((updated: PhotoRecord[]) => {
    if (updated.length === 0) return;
    const map = new Map(updated.map((p) => [p.id, p]));
    allPhotosRef.current = allPhotosRef.current.map((p) => map.get(p.id) ?? p);
    photosRef.current = photosRef.current.map((p) => map.get(p.id) ?? p);
    setAllPhotos(allPhotosRef.current);
    setPhotos(photosRef.current);
  }, []);

  const toggleStackExpanded = useCallback((stackId: string) => {
    if (!stackId) return;
    setExpandedStackIds((prev) => {
      const next = new Set(prev);
      if (next.has(stackId)) next.delete(stackId);
      else next.add(stackId);
      return next;
    });
  }, []);

  const refreshCatalog = useCallback(
    async (nextFilters?: ListPhotosFilter, preferSelectedId?: string | null) => {
      const reqId = ++catalogRequestIdRef.current;
      const activeFilters = nextFilters ?? filtersRef.current;
      const filtered = checkHasActiveFilters(activeFilters);

      let fullList: PhotoRecord[];
      let filteredList: PhotoRecord[];
      if (!filtered) {
        fullList = await backend.listPhotos();
        filteredList = fullList;
      } else {
        [fullList, filteredList] = await Promise.all([
          backend.listPhotos(),
          backend.listPhotos(activeFilters),
        ]);
      }
      if (reqId !== catalogRequestIdRef.current) return;

      allPhotosRef.current = fullList;
      photosRef.current = filteredList;
      setAllPhotos(fullList);
      setPhotos(filteredList);

      const candidateId =
        preferSelectedId !== undefined
          ? preferSelectedId
          : selectedPhotoIdRef.current;
      const filteredIdSet = new Set(filteredList.map((p) => p.id));
      const nextSelected =
        candidateId && filteredIdSet.has(candidateId)
          ? candidateId
          : (filteredList[0]?.id ?? null);

      selectedPhotoIdRef.current = nextSelected;
      setSelectedPhotoId(nextSelected);

      const survivingMulti =
        preferSelectedId !== undefined && nextSelected
          ? [nextSelected]
          : selectedPhotoIdsRef.current.filter((id) => filteredIdSet.has(id));
      const nextMulti =
        nextSelected === null
          ? []
          : survivingMulti.length > 0
            ? survivingMulti.includes(nextSelected)
              ? survivingMulti
              : [nextSelected, ...survivingMulti]
            : [nextSelected];
      selectedPhotoIdsRef.current = nextMulti;
      setSelectedPhotoIds(nextMulti);
      if (
        !selectionAnchorIdRef.current ||
        !filteredIdSet.has(selectionAnchorIdRef.current)
      ) {
        selectionAnchorIdRef.current = nextSelected;
      }

      const orderedIds = filteredList.map((p) => p.id);
      const nextCompare = pickInitialCompareCandidate(
        orderedIds,
        nextSelected,
        nextMulti,
        compareCandidateIdRef.current
      );
      compareCandidateIdRef.current = nextCompare;
      setCompareCandidateId(nextCompare);
    },
    [backend]
  );

  const refreshCollections = useCallback(async () => {
    try { setCollections(await backend.listCollections()); }
    catch (err) { console.error("Failed to load collections:", err); }
  }, [backend]);

  const refreshKeywords = useCallback(async () => {
    try { setKeywords(await backend.listKeywords()); }
    catch (err) { console.error("Failed to load keywords:", err); }
  }, [backend]);

  const refreshSmartCollections = useCallback(async () => {
    try { setSmartCollections(await backend.listSmartCollections()); }
    catch (err) { console.error("Failed to load smart collections:", err); }
  }, [backend]);

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        await Promise.all([
          refreshCatalog(INITIAL_FILTERS),
          bridgeRef.current.refreshPresets(),
          bridgeRef.current.refreshExportPresets(),
          refreshCollections(),
          refreshKeywords(),
          refreshSmartCollections(),
        ]);
      } catch (err) {
        console.error("Failed to load catalog:", err);
      } finally {
        if (active) setIsLoading(false);
      }
    })();
    return () => { active = false; };
  }, [bridgeRef, refreshCatalog, refreshCollections, refreshKeywords, refreshSmartCollections]);

  const ensureThumbnail = useCallback(
    (photoId: string) => {
      if (cache.touchThumbnail(photoId)) return;
      void cache
        .requestThumbnail(photoId, (id) => backend.getPhotoThumbnail(id))
        .catch((err) => console.error("Thumbnail load failed:", err));
    },
    [backend, cache]
  );

  const ensurePreview = useCallback(
    (photoId: string) => {
      if (cache.touchPreview(photoId)) {
        cache.clearPreviewError(photoId);
        return;
      }
      void cache
        .requestPreview(photoId, (id) => backend.getPhotoPreview(id))
        .catch((err) => {
          const raw = err instanceof Error ? err.message : String(err);
          const msg =
            raw && /source file offline/i.test(raw)
              ? raw
              : raw
                ? `Source File Offline / Missing (${raw})`
                : "Source File Offline / Missing";
          cache.setPreviewError(photoId, msg);
        });
    },
    [backend, cache]
  );

  const setFilters = useCallback(
    (patch: Partial<ListPhotosFilter>) => {
      const next = { ...filtersRef.current, ...patch };
      filtersRef.current = next;
      setFiltersState(next);
      if (searchDebounceTimerRef.current) {
        clearTimeout(searchDebounceTimerRef.current);
        searchDebounceTimerRef.current = null;
      }
      const keys = Object.keys(patch);
      const isSearchOnlyNonEmpty =
        keys.length === 1 &&
        keys[0] === "searchQuery" &&
        typeof patch.searchQuery === "string" &&
        patch.searchQuery.length > 0;
      if (isSearchOnlyNonEmpty) {
        searchDebounceTimerRef.current = setTimeout(() => {
          searchDebounceTimerRef.current = null;
          void refreshCatalog(filtersRef.current);
        }, SEARCH_DEBOUNCE_MS);
      } else {
        void refreshCatalog(next);
      }
    },
    [refreshCatalog]
  );

  const clearFilters = useCallback(() => {
    if (searchDebounceTimerRef.current) {
      clearTimeout(searchDebounceTimerRef.current);
      searchDebounceTimerRef.current = null;
    }
    filtersRef.current = INITIAL_FILTERS;
    setFiltersState(INITIAL_FILTERS);
    void refreshCatalog(INITIAL_FILTERS);
  }, [refreshCatalog]);

  const updatePhotoIptcBatch = useCallback(
    async (
      photoIds: string[],
      iptc: IptcMetadataLocal
    ): Promise<PhotoRecord[]> => {
      const uniqueIds = Array.from(new Set(photoIds.filter(Boolean)));
      if (uniqueIds.length === 0) return [];
      const norm = (v: string | null | undefined): string | null => {
        if (typeof v !== "string") return null;
        const trimmed = v.trim();
        return trimmed.length > 0 ? trimmed : null;
      };
      const cleanIptc: IptcMetadataLocal = {
        title: norm(iptc.title),
        caption: norm(iptc.caption),
        creator: norm(iptc.creator),
        copyright: norm(iptc.copyright),
      };

      try {
        const iptcBackend = backend as unknown as {
          updatePhotoIptcBatch?: (
            ids: string[],
            meta: IptcMetadataLocal
          ) => Promise<PhotoRecord[]>;
        };
        let updated: PhotoRecord[];
        if (typeof iptcBackend.updatePhotoIptcBatch === "function") {
          updated = await iptcBackend.updatePhotoIptcBatch(uniqueIds, cleanIptc);
        } else {
          const idSet = new Set(uniqueIds);
          const sourceList =
            allPhotosRef.current.length > 0 ? allPhotosRef.current : photosRef.current;
          updated = sourceList
            .filter((p) => idSet.has(p.id))
            .map((p) => ({ ...p, iptc: cleanIptc }) as PhotoRecord);
        }

        if (updated.length > 0) {
          const updatedMap = new Map(updated.map((p) => [p.id, p]));
          allPhotosRef.current = allPhotosRef.current.map(
            (p) => updatedMap.get(p.id) ?? p
          );
          photosRef.current = photosRef.current.map(
            (p) => updatedMap.get(p.id) ?? p
          );
          setAllPhotos(allPhotosRef.current);
          setPhotos(photosRef.current);
          if (updated.length === 1) {
            showToast("IPTC metadata saved", updated[0].fileName, "success");
          } else {
            showToast(
              `IPTC metadata applied to ${updated.length} photos`,
              cleanIptc.copyright ?? cleanIptc.creator ?? cleanIptc.title ?? undefined,
              "success"
            );
          }
        }
        return updated;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        showToast("Failed to save IPTC metadata", msg, "error");
        return [];
      }
    },
    [backend, showToast]
  );

  const selectionActions = useMemo(
    () =>
      createCatalogSelectionActions({
        backend,
        bridgeRef,
        filtersRef,
        photosRef,
        allPhotosRef,
        selectedPhotoIdRef,
        selectedPhotoIdsRef,
        selectionAnchorIdRef,
        compareCandidateIdRef,
        surveyPhotoIdsRef,
        setSelectedPhotoId,
        setSelectedPhotoIds,
        setCompareCandidateId,
        setSurveyPhotoIds,
        setActiveModuleRaw,
        setLibraryViewRaw,
        findPhotoById,
        patchLocalPhoto,
        refreshCatalog,
        refreshSmartCollections,
      }),
    [
      backend,
      bridgeRef,
      findPhotoById,
      patchLocalPhoto,
      refreshCatalog,
      refreshSmartCollections,
      setActiveModuleRaw,
      setLibraryViewRaw,
    ]
  );

  const shiftCaptureTimeBatch = useCallback(
    async (photoIds: string[], offsetSeconds: number): Promise<ShiftCaptureTimeResultLocal | null> => {
      const uniqueIds = Array.from(new Set(photoIds.filter(Boolean)));
      const cleanOffset = Math.round(offsetSeconds);
      if (uniqueIds.length === 0 || !Number.isFinite(cleanOffset)) return null;
      try {
        const fn = (backend as unknown as {
          shiftCaptureTimeBatch?: (
            ...args: [{ photoIds: string[]; offsetSeconds: number }] | [string[], number]
          ) => Promise<ShiftCaptureTimeResultLocal | PhotoRecord[]>;
        }).shiftCaptureTimeBatch;
        let res: ShiftCaptureTimeResultLocal;
        if (typeof fn === "function") {
          const raw = fn.length >= 2 ? await fn(uniqueIds, cleanOffset) : await fn({ photoIds: uniqueIds, offsetSeconds: cleanOffset });
          res = Array.isArray(raw) ? { updatedCount: raw.length, photos: raw } : raw;
        } else {
          const idSet = new Set(uniqueIds);
          const source = allPhotosRef.current.length > 0 ? allPhotosRef.current : photosRef.current;
          const updated = source.filter((p) => idSet.has(p.id)).map((p) => {
            const baseMs = Date.parse(p.capturedAt ?? p.importedAt);
            return { ...p, capturedAt: new Date((Number.isFinite(baseMs) ? baseMs : Date.now()) + cleanOffset * 1000).toISOString() };
          });
          res = { updatedCount: updated.length, photos: updated };
        }
        patchLocalPhotos(res.photos);
        const abs = Math.abs(cleanOffset);
        const detail = `${cleanOffset >= 0 ? "+" : "-"}${Math.floor(abs / 3600)}h ${Math.floor((abs % 3600) / 60)}m`;
        showToast(`Shifted capture time for ${res.updatedCount} photo${res.updatedCount === 1 ? "" : "s"}`, detail, "success");
        return res;
      } catch (err) {
        showToast("Failed to shift capture time", err instanceof Error ? err.message : String(err), "error");
        return null;
      }
    },
    [backend, patchLocalPhotos, showToast]
  );

  const unstackPhotos = useCallback(
    async (stackId: string): Promise<StackOperationResultLocal | null> => {
      if (!stackId) return null;
      try {
        const fn = (backend as unknown as {
          unstackPhotos?: (sid: string) => Promise<StackOperationResultLocal>;
        }).unstackPhotos;
        let res: StackOperationResultLocal;
        if (typeof fn === "function") {
          res = await fn(stackId);
        } else {
          const source = allPhotosRef.current.length > 0 ? allPhotosRef.current : photosRef.current;
          const updated = source
            .filter((p) => (p as PhotoWithStack).stackId === stackId)
            .map((p) => ({ ...p, stackId: null, stackOrder: 0 }) as PhotoWithStack);
          res = { stackId, count: updated.length, photos: updated };
        }
        patchLocalPhotos(res.photos);
        setExpandedStackIds((prev) => { if (!prev.has(stackId)) return prev; const next = new Set(prev); next.delete(stackId); return next; });
        showToast(`Unstacked ${res.count} photo${res.count === 1 ? "" : "s"}`, undefined, "info");
        return res;
      } catch (err) {
        showToast("Failed to unstack photos", err instanceof Error ? err.message : String(err), "error");
        return null;
      }
    },
    [backend, patchLocalPhotos, showToast]
  );

  const libraryActions = useMemo(
    () =>
      createCatalogLibraryActions({
        backend, cache, bridgeRef, filtersRef, allPhotosRef, photosRef,
        selectedPhotoIdRef, selectedPhotoIdsRef, surveyPhotoIdsRef, removeModalPhotoIdRef,
        setFiltersState, setSurveyPhotoIds, setExpandedStackIds,
        setRemoveModalPhotoIdRaw, setSmartCollectionModalOpenRaw, setEnhanceModalOpenRaw,
        patchLocalPhoto, patchLocalPhotos, refreshCatalog, refreshCollections,
        refreshKeywords, refreshSmartCollections, setFilters, showToast,
      }),
    [
      backend, bridgeRef, cache, patchLocalPhoto, patchLocalPhotos, refreshCatalog,
      refreshCollections, refreshKeywords, refreshSmartCollections, removeModalPhotoIdRef,
      setFilters, setRemoveModalPhotoIdRaw, setSmartCollectionModalOpenRaw,
      setEnhanceModalOpenRaw, showToast,
    ]
  );

  const toggleStackSelected = useCallback(async () => {
    const rawIds = selectedPhotoIdsRef.current.length > 0
      ? selectedPhotoIdsRef.current
      : selectedPhotoIdRef.current ? [selectedPhotoIdRef.current] : [];
    const ids = Array.from(new Set(rawIds.filter(Boolean)));
    if (ids.length === 0) return;
    const source = allPhotosRef.current.length > 0 ? allPhotosRef.current : photosRef.current;
    const byId = new Map(source.map((p) => [p.id, p]));
    const selected = ids.map((id) => byId.get(id)).filter((p): p is PhotoRecord => Boolean(p));
    const firstSid = (selected[0] as PhotoWithStack | undefined)?.stackId ?? null;
    if (selected.length === 1) {
      if (firstSid) { await unstackPhotos(firstSid); return; }
      showToast("Select 2 or more photos to stack", "Use Shift+Click or Ctrl/Cmd+Click in Library Grid", "info");
      return;
    }
    if (firstSid && selected.every((p) => (p as PhotoWithStack).stackId === firstSid)) {
      await unstackPhotos(firstSid);
      return;
    }
    await libraryActions.stackSelectedPhotos();
  }, [libraryActions, showToast, unstackPhotos]);

  // Register catalog bridge hooks synchronously
  bridgeRef.current.findPhotoById = findPhotoById;
  bridgeRef.current.getSelectedPhotoId = () => selectedPhotoIdRef.current;
  bridgeRef.current.getOrderedPhotoIds = () =>
    photosRef.current.map((p) => p.id);
  bridgeRef.current.patchLocalPhoto = patchLocalPhoto;
  bridgeRef.current.refreshCatalog = refreshCatalog;
  bridgeRef.current.refreshKeywords = refreshKeywords;
  bridgeRef.current.refreshSmartCollections = refreshSmartCollections;
  bridgeRef.current.hasActiveFiltersNow = () =>
    checkHasActiveFilters(filtersRef.current);
  bridgeRef.current.enterCompareView = selectionActions.enterCompareView;
  bridgeRef.current.enterSurveyView = selectionActions.enterSurveyView;

  const selectedPhoto = useMemo(
    () =>
      photos.find((p) => p.id === selectedPhotoId) ??
      allPhotos.find((p) => p.id === selectedPhotoId) ??
      null,
    [photos, allPhotos, selectedPhotoId]
  );

  const compareCandidatePhoto = useMemo(
    () =>
      photos.find((p) => p.id === compareCandidateId) ??
      allPhotos.find((p) => p.id === compareCandidateId) ??
      null,
    [photos, allPhotos, compareCandidateId]
  );

  const hasActiveFilters = useMemo(
    () => checkHasActiveFilters(filters),
    [filters]
  );

  const value = useMemo<CatalogContextValue>(
    () => ({
      isLoading,
      allPhotos,
      photos,
      selectedPhotoId,
      selectedPhoto,
      filters,
      hasActiveFilters,
      collections,
      activeCollectionId: filters.collectionId ?? null,
      selectedPhotoIds,
      compareCandidateId,
      compareCandidatePhoto,
      keywords,
      activeKeyword: filters.keyword ?? null,
      smartCollections,
      activeSmartCollectionId: filters.smartCollectionId ?? null,
      surveyPhotoIds,
      expandedStackIds,
      setFilters,
      clearFilters,
      ensureThumbnail,
      ensurePreview,
      updatePhotoIptcBatch,
      shiftCaptureTimeBatch,
      toggleStackExpanded,
      unstackPhotos,
      toggleStackSelected,
      ...selectionActions,
      ...libraryActions,
    }),
    [
      isLoading, allPhotos, photos, selectedPhotoId, selectedPhoto, filters,
      hasActiveFilters, collections, selectedPhotoIds, compareCandidateId,
      compareCandidatePhoto, keywords, smartCollections, surveyPhotoIds, expandedStackIds,
      setFilters, clearFilters, ensureThumbnail, ensurePreview, updatePhotoIptcBatch,
      shiftCaptureTimeBatch, toggleStackExpanded, unstackPhotos, toggleStackSelected,
      selectionActions, libraryActions,
    ]
  );

  return (
    <CatalogContext.Provider value={value}>{children}</CatalogContext.Provider>
  );
};

export function useCatalog(): CatalogContextValue {
  const ctx = useContext(CatalogContext);
  if (!ctx) {
    throw new Error("useCatalog must be used inside DarkKnightProvider");
  }
  return ctx;
}

export const useCatalogStore = useCatalog;
