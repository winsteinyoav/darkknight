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
  ActiveModule,
  CollectionRecord,
  EditSettings,
  Flag,
  KeywordRecord,
  ListPhotosFilter,
  PhotoMetadataPatch,
  PhotoRecord,
  SmartCollectionRecord,
  areEditsEqual,
} from "../types/darkknight";
import { reconcileOutboxPhotoEdits } from "../services/outboxStore";
import { pickInitialCompareCandidate } from "./selectionHelpers";
import {
  CatalogContextValue,
  INITIAL_FILTERS,
  StoreBridge,
  checkHasActiveFilters,
} from "./storeTypes";
import { useStoreInternals, useUi } from "./UiContext";
import { createCatalogBatchActions } from "./catalogBatchActions";
import { createCatalogLibraryActions } from "./catalogLibraryActions";
import {
  FlagMutationOptions,
  createCatalogSelectionActions,
} from "./catalogSelectionActions";

export type CatalogContextWithBatchFlags = Omit<
  CatalogContextValue,
  "setFlag" | "updateMetadata"
> & {
  updateMetadata: (
    photoId: string,
    patch: PhotoMetadataPatch,
    options?: FlagMutationOptions
  ) => Promise<void>;
  setFlag: (
    flag: Flag,
    photoId?: string,
    options?: FlagMutationOptions
  ) => Promise<void>;
  setFlagsBatch: (
    updates: Array<{ photoId: string; flag: Flag }>,
    options?: FlagMutationOptions
  ) => Promise<void>;
  patchLocalPhotoEdits: (photoId: string, edits: EditSettings) => void;
  patchLocalPhotoMetadata: (photoId: string, patch: PhotoMetadataPatch) => void;
};

type ExtendedStoreBridge = StoreBridge & {
  patchLocalPhotoEdits?: (photoId: string, edits: EditSettings) => void;
  patchLocalPhotoMetadata?: (photoId: string, patch: PhotoMetadataPatch) => void;
};

interface RecentPhotoPatch {
  seq: number;
  photo: PhotoRecord;
  flagTs: number;
  flagSeq: number;
  editsTs: number;
  editsSeq: number;
}

const CatalogContext = createContext<CatalogContextWithBatchFlags | null>(null);
const SEARCH_DEBOUNCE_MS = 150;
const RECENT_PATCHES_CAP = 512;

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
  const { activeModule } = useUi();
  const activeModuleRef = useRef<ActiveModule>(activeModule);
  activeModuleRef.current = activeModule;
  const smartCollectionsDirtyRef = useRef<boolean>(false);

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

  const recentPatchesRef = useRef<Map<string, RecentPhotoPatch>>(new Map());
  const localMutationSeqRef = useRef(0);

  const recordRecentPatch = useCallback((id: string, entry: RecentPhotoPatch) => {
    if (recentPatchesRef.current.has(id)) {
      recentPatchesRef.current.delete(id);
    }
    recentPatchesRef.current.set(id, entry);
    while (recentPatchesRef.current.size > RECENT_PATCHES_CAP) {
      const oldestKey = recentPatchesRef.current.keys().next().value;
      if (oldestKey === undefined) break;
      recentPatchesRef.current.delete(oldestKey);
    }
  }, []);

  const mergeIncomingPhoto = useCallback(
    (
      cur: PhotoRecord | undefined,
      incoming: PhotoRecord,
      prevPatch: RecentPhotoPatch | undefined,
      seq: number,
      now: number
    ): { merged: PhotoRecord; patch: RecentPhotoPatch; editsChanged: boolean } => {
      if (!cur) {
        return {
          merged: incoming,
          patch: {
            seq,
            photo: incoming,
            flagTs: prevPatch?.flagTs ?? 0,
            flagSeq: prevPatch?.flagSeq ?? 0,
            editsTs: prevPatch?.editsTs ?? 0,
            editsSeq: prevPatch?.editsSeq ?? 0,
          },
          editsChanged: false,
        };
      }

      const flagDiffers = incoming.flag !== cur.flag;
      const editsDiffer = !areEditsEqual(cur.edits, incoming.edits);

      let merged = incoming;
      let flagTs = prevPatch?.flagTs ?? 0;
      let flagSeq = prevPatch?.flagSeq ?? 0;
      let editsTs = prevPatch?.editsTs ?? 0;
      let editsSeq = prevPatch?.editsSeq ?? 0;
      let effectiveEditsChanged = false;

      if (flagDiffers && editsDiffer) {
        // Concurrent stale-snapshot race: preserve newer field instead of clobbering!
        const flagIsNewerOrResurrecting =
          (prevPatch && prevPatch.flagSeq > 0 && prevPatch.flagSeq >= prevPatch.editsSeq) ||
          (cur.flag !== "none" && incoming.flag === "none");
        if (flagIsNewerOrResurrecting) {
          merged = {
            ...incoming,
            flag: cur.flag,
            rating: cur.rating,
            colorLabel: cur.colorLabel,
          };
          editsTs = now;
          editsSeq = seq;
          effectiveEditsChanged = true;
        } else {
          merged = {
            ...incoming,
            edits: cur.edits,
          };
          flagTs = now;
          flagSeq = seq;
        }
      } else if (editsDiffer) {
        editsTs = now;
        editsSeq = seq;
        effectiveEditsChanged = true;
      } else if (flagDiffers) {
        flagTs = now;
        flagSeq = seq;
      }

      return {
        merged,
        patch: {
          seq,
          photo: merged,
          flagTs,
          flagSeq,
          editsTs,
          editsSeq,
        },
        editsChanged: effectiveEditsChanged,
      };
    },
    []
  );

  const patchLocalPhotoEdits = useCallback(
    (photoId: string, edits: EditSettings) => {
      const cur =
        allPhotosRef.current.find((p) => p.id === photoId) ??
        photosRef.current.find((p) => p.id === photoId);
      if (!cur) return;
      const editsChanged = !areEditsEqual(cur.edits, edits);
      const merged: PhotoRecord = { ...cur, edits };
      const seq = ++localMutationSeqRef.current;
      const now = Date.now();
      const prev = recentPatchesRef.current.get(photoId);
      recordRecentPatch(photoId, {
        seq,
        photo: merged,
        flagTs: prev?.flagTs ?? 0,
        flagSeq: prev?.flagSeq ?? 0,
        editsTs: editsChanged ? now : (prev?.editsTs ?? 0),
        editsSeq: editsChanged ? seq : (prev?.editsSeq ?? 0),
      });
      allPhotosRef.current = allPhotosRef.current.map((p) =>
        p.id === photoId ? merged : p
      );
      photosRef.current = photosRef.current.map((p) =>
        p.id === photoId ? merged : p
      );
      setAllPhotos(allPhotosRef.current);
      setPhotos(photosRef.current);
      if (editsChanged && merged.flag === "pick") {
        reconcileOutboxPhotoEdits(merged);
      }
    },
    [recordRecentPatch]
  );

  const patchLocalPhotoMetadata = useCallback(
    (photoId: string, patch: PhotoMetadataPatch) => {
      const cur =
        allPhotosRef.current.find((p) => p.id === photoId) ??
        photosRef.current.find((p) => p.id === photoId);
      if (!cur) return;
      const merged: PhotoRecord = {
        ...cur,
        ...(patch.flag !== undefined ? { flag: patch.flag } : {}),
        ...(patch.rating !== undefined ? { rating: patch.rating } : {}),
        ...(patch.colorLabel !== undefined ? { colorLabel: patch.colorLabel } : {}),
      };
      const seq = ++localMutationSeqRef.current;
      const now = Date.now();
      const prev = recentPatchesRef.current.get(photoId);
      recordRecentPatch(photoId, {
        seq,
        photo: merged,
        flagTs: patch.flag !== undefined ? now : (prev?.flagTs ?? 0),
        flagSeq: patch.flag !== undefined ? seq : (prev?.flagSeq ?? 0),
        editsTs: prev?.editsTs ?? 0,
        editsSeq: prev?.editsSeq ?? 0,
      });
      allPhotosRef.current = allPhotosRef.current.map((p) =>
        p.id === photoId ? merged : p
      );
      photosRef.current = photosRef.current.map((p) =>
        p.id === photoId ? merged : p
      );
      setAllPhotos(allPhotosRef.current);
      setPhotos(photosRef.current);
    },
    [recordRecentPatch]
  );

  const patchLocalPhotosMetadata = useCallback(
    (updates: Array<{ photoId: string; patch: PhotoMetadataPatch }>) => {
      if (updates.length === 0) return;
      const seq = ++localMutationSeqRef.current;
      const now = Date.now();
      const curById = new Map<string, PhotoRecord>();
      for (const p of allPhotosRef.current) curById.set(p.id, p);
      for (const p of photosRef.current) {
        if (!curById.has(p.id)) curById.set(p.id, p);
      }
      const mergedById = new Map<string, PhotoRecord>();
      for (const { photoId, patch } of updates) {
        const cur = mergedById.get(photoId) ?? curById.get(photoId);
        if (!cur) continue;
        const merged: PhotoRecord = {
          ...cur,
          ...(patch.flag !== undefined ? { flag: patch.flag } : {}),
          ...(patch.rating !== undefined ? { rating: patch.rating } : {}),
          ...(patch.colorLabel !== undefined ? { colorLabel: patch.colorLabel } : {}),
        };
        mergedById.set(photoId, merged);
        const prev = recentPatchesRef.current.get(photoId);
        recordRecentPatch(photoId, {
          seq,
          photo: merged,
          flagTs: patch.flag !== undefined ? now : (prev?.flagTs ?? 0),
          flagSeq: patch.flag !== undefined ? seq : (prev?.flagSeq ?? 0),
          editsTs: prev?.editsTs ?? 0,
          editsSeq: prev?.editsSeq ?? 0,
        });
      }
      if (mergedById.size === 0) return;
      allPhotosRef.current = allPhotosRef.current.map(
        (p) => mergedById.get(p.id) ?? p
      );
      photosRef.current = photosRef.current.map(
        (p) => mergedById.get(p.id) ?? p
      );
      setAllPhotos(allPhotosRef.current);
      setPhotos(photosRef.current);
    },
    [recordRecentPatch]
  );

  const patchLocalPhoto = useCallback(
    (updated: PhotoRecord) => {
      const seq = ++localMutationSeqRef.current;
      const now = Date.now();
      const cur =
        allPhotosRef.current.find((p) => p.id === updated.id) ??
        photosRef.current.find((p) => p.id === updated.id);
      const prev = recentPatchesRef.current.get(updated.id);
      const { merged, patch, editsChanged } = mergeIncomingPhoto(
        cur,
        updated,
        prev,
        seq,
        now
      );
      recordRecentPatch(updated.id, patch);
      allPhotosRef.current = allPhotosRef.current.map((p) =>
        p.id === merged.id ? merged : p
      );
      photosRef.current = photosRef.current.map((p) =>
        p.id === merged.id ? merged : p
      );
      setAllPhotos(allPhotosRef.current);
      setPhotos(photosRef.current);
      if (editsChanged && merged.flag === "pick") {
        reconcileOutboxPhotoEdits(merged);
      }
    },
    [mergeIncomingPhoto, recordRecentPatch]
  );

  const patchLocalPhotos = useCallback(
    (updated: PhotoRecord[]) => {
      if (updated.length === 0) return;
      const seq = ++localMutationSeqRef.current;
      const now = Date.now();
      const curById = new Map<string, PhotoRecord>();
      for (const p of allPhotosRef.current) curById.set(p.id, p);
      for (const p of photosRef.current) {
        if (!curById.has(p.id)) curById.set(p.id, p);
      }
      const map = new Map<string, PhotoRecord>();
      const outboxReconcileList: PhotoRecord[] = [];
      for (const p of updated) {
        const cur = map.get(p.id) ?? curById.get(p.id);
        const prev = recentPatchesRef.current.get(p.id);
        const { merged, patch, editsChanged } = mergeIncomingPhoto(
          cur,
          p,
          prev,
          seq,
          now
        );
        recordRecentPatch(p.id, patch);
        map.set(p.id, merged);
        if (editsChanged && merged.flag === "pick") {
          outboxReconcileList.push(merged);
        }
      }
      allPhotosRef.current = allPhotosRef.current.map((p) => map.get(p.id) ?? p);
      photosRef.current = photosRef.current.map((p) => map.get(p.id) ?? p);
      setAllPhotos(allPhotosRef.current);
      setPhotos(photosRef.current);
      for (const photo of outboxReconcileList) {
        reconcileOutboxPhotoEdits(photo);
      }
    },
    [mergeIncomingPhoto, recordRecentPatch]
  );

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
      const startMutationSeq = localMutationSeqRef.current;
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

      // Preserve any swipes/Auto-Polish edits that occurred while backend.listPhotos() was in flight!
      if (localMutationSeqRef.current > startMutationSeq && recentPatchesRef.current.size > 0) {
        const mergePatched = (list: PhotoRecord[]) =>
          list.map((p) => {
            const recent = recentPatchesRef.current.get(p.id);
            if (!recent || recent.seq <= startMutationSeq) return p;
            let merged = p;
            const hasFlagPatch = recent.flagSeq > startMutationSeq;
            const hasEditsPatch = recent.editsSeq > startMutationSeq;
            if (!hasFlagPatch && !hasEditsPatch) {
              return recent.photo;
            }
            if (hasFlagPatch) {
              merged = {
                ...merged,
                flag: recent.photo.flag,
                rating: recent.photo.rating,
                colorLabel: recent.photo.colorLabel,
              };
            }
            if (hasEditsPatch) {
              merged = {
                ...merged,
                edits: recent.photo.edits,
              };
            }
            return merged;
          });
        fullList = mergePatched(fullList);
        filteredList = filtered ? mergePatched(filteredList) : fullList;
      }

      allPhotosRef.current = fullList;
      photosRef.current = filteredList;
      setAllPhotos(fullList);
      setPhotos(filteredList);

      const candidateId =
        preferSelectedId !== undefined
          ? preferSelectedId
          : selectedPhotoIdRef.current;
      const filteredIdSet = new Set(filteredList.map((p) => p.id));
      // Audit P1-8: In Review ("inbox"), preserve selectedPhotoId whenever it still exists in
      // unfiltered allPhotos (even if residual Library filters hide it from filteredList).
      const inboxAllIdSet =
        activeModuleRef.current === "inbox"
          ? new Set(fullList.map((p) => p.id))
          : null;
      const validSelectionIdSet = inboxAllIdSet ?? filteredIdSet;
      const nextSelected =
        candidateId && validSelectionIdSet.has(candidateId)
          ? candidateId
          : (filteredList[0]?.id ?? null);

      selectedPhotoIdRef.current = nextSelected;
      setSelectedPhotoId(nextSelected);

      const survivingMulti =
        preferSelectedId !== undefined && nextSelected
          ? [nextSelected]
          : selectedPhotoIdsRef.current.filter((id) =>
              validSelectionIdSet.has(id)
            );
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
        !validSelectionIdSet.has(selectionAnchorIdRef.current)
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
    smartCollectionsDirtyRef.current = false;
    try { setSmartCollections(await backend.listSmartCollections()); }
    catch (err) { console.error("Failed to load smart collections:", err); }
  }, [backend]);

  useEffect(() => {
    if (activeModule !== "inbox" && smartCollectionsDirtyRef.current) {
      void refreshSmartCollections();
    }
  }, [activeModule, refreshSmartCollections]);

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
        .catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          if (/photo not found/i.test(msg)) return;
          console.error("Thumbnail load failed:", err);
        });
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
        patchLocalPhotos,
        patchLocalPhotoMetadata,
        patchLocalPhotosMetadata,
        activeModuleRef,
        smartCollectionsDirtyRef,
        refreshCatalog,
        refreshSmartCollections,
      }),
    [
      backend,
      bridgeRef,
      findPhotoById,
      patchLocalPhoto,
      patchLocalPhotos,
      patchLocalPhotoMetadata,
      patchLocalPhotosMetadata,
      refreshCatalog,
      refreshSmartCollections,
      setActiveModuleRaw,
      setLibraryViewRaw,
    ]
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

  const batchActions = useMemo(
    () =>
      createCatalogBatchActions({
        backend,
        allPhotosRef,
        photosRef,
        selectedPhotoIdRef,
        selectedPhotoIdsRef,
        setExpandedStackIds,
        patchLocalPhotos,
        refreshCatalog,
        refreshKeywords,
        refreshSmartCollections,
        stackSelectedPhotos: libraryActions.stackSelectedPhotos,
        showToast,
      }),
    [
      backend,
      libraryActions.stackSelectedPhotos,
      patchLocalPhotos,
      refreshCatalog,
      refreshKeywords,
      refreshSmartCollections,
      showToast,
    ]
  );

  // Register catalog bridge hooks synchronously
  const extBridge = bridgeRef.current as ExtendedStoreBridge;
  bridgeRef.current.findPhotoById = findPhotoById;
  bridgeRef.current.getSelectedPhotoId = () => selectedPhotoIdRef.current;
  bridgeRef.current.getOrderedPhotoIds = () =>
    photosRef.current.map((p) => p.id);
  bridgeRef.current.patchLocalPhoto = patchLocalPhoto;
  extBridge.patchLocalPhotoEdits = patchLocalPhotoEdits;
  extBridge.patchLocalPhotoMetadata = patchLocalPhotoMetadata;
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

  const value = useMemo<CatalogContextWithBatchFlags>(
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
      toggleStackExpanded,
      patchLocalPhotoEdits,
      patchLocalPhotoMetadata,
      ...batchActions,
      ...selectionActions,
      ...libraryActions,
    }),
    [
      isLoading, allPhotos, photos, selectedPhotoId, selectedPhoto, filters,
      hasActiveFilters, collections, selectedPhotoIds, compareCandidateId,
      compareCandidatePhoto, keywords, smartCollections, surveyPhotoIds, expandedStackIds,
      setFilters, clearFilters, ensureThumbnail, ensurePreview, toggleStackExpanded,
      patchLocalPhotoEdits, patchLocalPhotoMetadata,
      batchActions, selectionActions, libraryActions,
    ]
  );

  return (
    <CatalogContext.Provider value={value}>{children}</CatalogContext.Provider>
  );
};

export function useCatalog(): CatalogContextWithBatchFlags {
  const ctx = useContext(CatalogContext);
  if (!ctx) {
    throw new Error("useCatalog must be used inside DarkKnightProvider");
  }
  return ctx;
}

export const useCatalogStore = useCatalog;
