import React from "react";
import {
  ActiveModule,
  ColorLabel,
  Flag,
  LibraryView,
  ListPhotosFilter,
  PhotoMetadataPatch,
  PhotoRecord,
} from "../types/darkknight";
import { BackendService } from "../services/backend";
import {
  forgetDiscardedPhoto,
  rememberDiscardedPhoto,
} from "../services/discardMemory";
import { unstageFromCleanupTrash } from "../services/cleanupTrashStore";
import { getOutboxSnapshot, removeOutboxItem } from "../services/outboxStore";
import { pushGlobalUndo } from "../engine/globalUndoStack";
import {
  SelectionModifiers,
  computeNextSelection,
  pickInitialCompareCandidate,
  stepCompareCandidate,
} from "./selectionHelpers";
import { StoreBridge, checkHasActiveFilters } from "./storeTypes";

export interface FlagMutationOptions {
  skipGlobalUndo?: boolean;
}

export interface CatalogSelectionActionDeps {
  backend: BackendService;
  bridgeRef: React.MutableRefObject<StoreBridge>;
  filtersRef: React.MutableRefObject<ListPhotosFilter>;
  photosRef: React.MutableRefObject<PhotoRecord[]>;
  allPhotosRef: React.MutableRefObject<PhotoRecord[]>;
  selectedPhotoIdRef: React.MutableRefObject<string | null>;
  selectedPhotoIdsRef: React.MutableRefObject<string[]>;
  selectionAnchorIdRef: React.MutableRefObject<string | null>;
  compareCandidateIdRef: React.MutableRefObject<string | null>;
  surveyPhotoIdsRef: React.MutableRefObject<string[]>;
  setSelectedPhotoId: React.Dispatch<React.SetStateAction<string | null>>;
  setSelectedPhotoIds: React.Dispatch<React.SetStateAction<string[]>>;
  setCompareCandidateId: React.Dispatch<React.SetStateAction<string | null>>;
  setSurveyPhotoIds: React.Dispatch<React.SetStateAction<string[]>>;
  setActiveModuleRaw: React.Dispatch<React.SetStateAction<ActiveModule>>;
  setLibraryViewRaw: React.Dispatch<React.SetStateAction<LibraryView>>;
  findPhotoById: (photoId: string | null) => PhotoRecord | null;
  patchLocalPhoto: (updated: PhotoRecord) => void;
  patchLocalPhotos: (updated: PhotoRecord[]) => void;
  patchLocalPhotoMetadata?: (photoId: string, patch: PhotoMetadataPatch) => void;
  patchLocalPhotosMetadata?: (
    updates: Array<{ photoId: string; patch: PhotoMetadataPatch }>
  ) => void;
  activeModuleRef: React.MutableRefObject<ActiveModule>;
  smartCollectionsDirtyRef: React.MutableRefObject<boolean>;
  refreshCatalog: (
    nextFilters?: ListPhotosFilter,
    preferSelectedId?: string | null
  ) => Promise<void>;
  refreshSmartCollections: () => Promise<void>;
}

export function createCatalogSelectionActions(
  deps: CatalogSelectionActionDeps
) {
  const {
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
  } = deps;

  const selectPhoto = (
    photoId: string | null,
    modifiers?: SelectionModifiers
  ) => {
    const orderedIds = photosRef.current.map((p) => p.id);
    const nextSel = computeNextSelection(
      orderedIds,
      {
        selectedPhotoId: selectedPhotoIdRef.current,
        selectedPhotoIds: selectedPhotoIdsRef.current,
        anchorPhotoId: selectionAnchorIdRef.current,
      },
      photoId,
      modifiers
    );
    if (nextSel.selectedPhotoId !== selectedPhotoIdRef.current) {
      void bridgeRef.current.flushPendingEdits();
      bridgeRef.current.clearPreviewEdits();
      bridgeRef.current.resetViewportForNavigation();
      bridgeRef.current.syncActiveMaskForPhoto(
        findPhotoById(nextSel.selectedPhotoId)
      );
    }
    selectedPhotoIdRef.current = nextSel.selectedPhotoId;
    selectedPhotoIdsRef.current = nextSel.selectedPhotoIds;
    selectionAnchorIdRef.current = nextSel.anchorPhotoId;
    setSelectedPhotoId(nextSel.selectedPhotoId);
    setSelectedPhotoIds(nextSel.selectedPhotoIds);

    if (
      nextSel.selectedPhotoId &&
      compareCandidateIdRef.current === nextSel.selectedPhotoId
    ) {
      const nextCandidate = pickInitialCompareCandidate(
        orderedIds,
        nextSel.selectedPhotoId,
        nextSel.selectedPhotoIds,
        null
      );
      compareCandidateIdRef.current = nextCandidate;
      setCompareCandidateId(nextCandidate);
    }
  };

  const selectAllPhotos = () => {
    const orderedIds = photosRef.current.map((p) => p.id);
    if (orderedIds.length === 0) return;
    const primary =
      selectedPhotoIdRef.current &&
      orderedIds.includes(selectedPhotoIdRef.current)
        ? selectedPhotoIdRef.current
        : orderedIds[0];
    selectedPhotoIdRef.current = primary;
    selectedPhotoIdsRef.current = orderedIds;
    selectionAnchorIdRef.current = orderedIds[0];
    setSelectedPhotoId(primary);
    setSelectedPhotoIds(orderedIds);
  };

  const clearMultiSelection = () => {
    const primary = selectedPhotoIdRef.current;
    const nextIds = primary ? [primary] : [];
    selectedPhotoIdsRef.current = nextIds;
    selectionAnchorIdRef.current = primary;
    setSelectedPhotoIds(nextIds);
  };

  const selectRelativePhoto = (delta: number) => {
    const list = photosRef.current;
    if (list.length === 0) return;
    const curIdx = list.findIndex((p) => p.id === selectedPhotoIdRef.current);
    if (curIdx === -1) {
      selectPhoto(list[0].id);
      return;
    }
    const nextIdx = Math.max(0, Math.min(list.length - 1, curIdx + delta));
    if (nextIdx !== curIdx) selectPhoto(list[nextIdx].id);
  };

  const enterCompareView = () => {
    void bridgeRef.current.flushPendingEdits();
    bridgeRef.current.clearPreviewEdits();
    bridgeRef.current.resetViewportForNavigation();
    const orderedIds = photosRef.current.map((p) => p.id);
    let selectId = selectedPhotoIdRef.current;
    if (!selectId || !orderedIds.includes(selectId)) {
      selectId = orderedIds[0] ?? null;
      selectedPhotoIdRef.current = selectId;
      setSelectedPhotoId(selectId);
    }
    const nextCandidate = pickInitialCompareCandidate(
      orderedIds,
      selectId,
      selectedPhotoIdsRef.current,
      compareCandidateIdRef.current
    );
    compareCandidateIdRef.current = nextCandidate;
    setCompareCandidateId(nextCandidate);
    setActiveModuleRaw("library");
    setLibraryViewRaw("compare");
  };

  const enterSurveyView = () => {
    void bridgeRef.current.flushPendingEdits();
    bridgeRef.current.clearPreviewEdits();
    bridgeRef.current.resetViewportForNavigation();
    const visibleIds = photosRef.current.map((p) => p.id);
    const visibleSet = new Set(visibleIds);
    const allIdSet = new Set(allPhotosRef.current.map((p) => p.id));
    const multiSelected = selectedPhotoIdsRef.current.filter((id) =>
      allIdSet.has(id)
    );
    let candidates: string[];
    if (multiSelected.length >= 2) {
      const multiSet = new Set(multiSelected);
      candidates = [
        ...visibleIds.filter((id) => multiSet.has(id)),
        ...multiSelected.filter((id) => !visibleSet.has(id)),
      ].slice(0, 12);
    } else {
      const base = visibleIds.slice(0, 6);
      const primary = selectedPhotoIdRef.current;
      candidates =
        primary && visibleSet.has(primary) && !base.includes(primary)
          ? [primary, ...base.slice(0, 5)]
          : base;
    }
    surveyPhotoIdsRef.current = candidates;
    setSurveyPhotoIds(candidates);
    if (
      candidates.length > 0 &&
      (!selectedPhotoIdRef.current ||
        !candidates.includes(selectedPhotoIdRef.current))
    ) {
      selectedPhotoIdRef.current = candidates[0];
      setSelectedPhotoId(candidates[0]);
    }
    setActiveModuleRaw("library");
    setLibraryViewRaw("survey");
  };

  const dismissFromSurvey = (photoId: string) => {
    const next = surveyPhotoIdsRef.current.filter((id) => id !== photoId);
    surveyPhotoIdsRef.current = next;
    setSurveyPhotoIds(next);
    if (selectedPhotoIdRef.current === photoId && next.length > 0) {
      selectedPhotoIdRef.current = next[0];
      setSelectedPhotoId(next[0]);
    }
    const nextMulti = selectedPhotoIdsRef.current.filter((id) => id !== photoId);
    const resolvedMulti =
      nextMulti.length > 0 ? nextMulti : next.length > 0 ? [next[0]] : [];
    if (resolvedMulti.length > 0) {
      selectedPhotoIdsRef.current = resolvedMulti;
      setSelectedPhotoIds(resolvedMulti);
    }
  };

  const cycleCompareCandidate = (delta: number) => {
    const next = stepCompareCandidate(
      photosRef.current.map((p) => p.id),
      selectedPhotoIdRef.current,
      compareCandidateIdRef.current,
      delta
    );
    compareCandidateIdRef.current = next;
    setCompareCandidateId(next);
  };

  const swapComparePhotos = () => {
    const sel = selectedPhotoIdRef.current;
    const cand = compareCandidateIdRef.current;
    if (!sel || !cand || sel === cand) return;
    selectedPhotoIdRef.current = cand;
    selectedPhotoIdsRef.current = [cand];
    selectionAnchorIdRef.current = cand;
    compareCandidateIdRef.current = sel;
    setSelectedPhotoId(cand);
    setSelectedPhotoIds([cand]);
    setCompareCandidateId(sel);
  };

  const makeCandidateSelect = () => {
    const cand = compareCandidateIdRef.current;
    if (!cand) return;
    const nextCandidate = stepCompareCandidate(
      photosRef.current.map((p) => p.id),
      cand,
      cand,
      1
    );
    selectedPhotoIdRef.current = cand;
    selectedPhotoIdsRef.current = [cand];
    selectionAnchorIdRef.current = cand;
    compareCandidateIdRef.current = nextCandidate;
    setSelectedPhotoId(cand);
    setSelectedPhotoIds([cand]);
    setCompareCandidateId(nextCandidate);
  };

  const removeUndeliveredOutboxItem = (photoId: string) => {
    const existing = getOutboxSnapshot().byPhotoId.get(photoId);
    if (existing && existing.status !== "delivered") {
      removeOutboxItem(photoId);
    }
  };

  const applyMetadataUpdate = async (photoId: string, patch: PhotoMetadataPatch) => {
    const updated = await backend.updatePhotoMetadata(photoId, patch);
    // Centralized Flag Side-Effect Invariant (P0-4 & P1-4): run AFTER backend mutation succeeds!
    if (patch.flag !== undefined) {
      if (updated.flag === "reject") {
        rememberDiscardedPhoto(updated);
        removeUndeliveredOutboxItem(updated.id);
      } else if (updated.flag === "none") {
        forgetDiscardedPhoto(updated);
        unstageFromCleanupTrash([updated.id]);
        removeUndeliveredOutboxItem(updated.id);
      } else if (updated.flag === "pick") {
        forgetDiscardedPhoto(updated);
        unstageFromCleanupTrash([updated.id]);
      }
    }
    if (patchLocalPhotoMetadata) {
      const appliedPatch: PhotoMetadataPatch = {};
      if (patch.flag !== undefined) appliedPatch.flag = updated.flag;
      if (patch.rating !== undefined) appliedPatch.rating = updated.rating;
      if (patch.colorLabel !== undefined) appliedPatch.colorLabel = updated.colorLabel;
      patchLocalPhotoMetadata(photoId, appliedPatch);
    } else {
      patchLocalPhoto(updated);
    }
    const tasks: Promise<unknown>[] = [];
    const isInboxFlagOnly =
      activeModuleRef.current === "inbox" &&
      patch.flag !== undefined &&
      patch.rating === undefined &&
      patch.colorLabel === undefined;
    if (isInboxFlagOnly) {
      smartCollectionsDirtyRef.current = true;
    } else {
      tasks.push(refreshSmartCollections());
    }
    if (checkHasActiveFilters(filtersRef.current)) {
      const preferId = selectedPhotoIdRef.current ?? photoId;
      tasks.push(refreshCatalog(filtersRef.current, preferId));
    }
    if (tasks.length > 0) await Promise.all(tasks);
  };

  const applyFlagsBatch = async (
    updates: Array<{ photoId: string; flag: Flag }>
  ): Promise<PhotoRecord[]> => {
    if (updates.length === 0) return [];
    const updatedPhotos = await Promise.all(
      updates.map(({ photoId, flag }) => backend.updatePhotoMetadata(photoId, { flag }))
    );
    // Centralized Flag Side-Effect Invariant (P0-4 & P1-4): run AFTER all backend mutations succeed!
    const toUnstage: string[] = [];
    for (const updated of updatedPhotos) {
      if (updated.flag === "reject") {
        rememberDiscardedPhoto(updated);
        removeUndeliveredOutboxItem(updated.id);
      } else if (updated.flag === "none") {
        forgetDiscardedPhoto(updated);
        toUnstage.push(updated.id);
        removeUndeliveredOutboxItem(updated.id);
      } else if (updated.flag === "pick") {
        forgetDiscardedPhoto(updated);
        toUnstage.push(updated.id);
      }
    }
    if (toUnstage.length > 0) {
      unstageFromCleanupTrash(toUnstage);
    }
    if (patchLocalPhotosMetadata) {
      patchLocalPhotosMetadata(
        updatedPhotos.map((u) => ({ photoId: u.id, patch: { flag: u.flag } }))
      );
    } else {
      patchLocalPhotos(updatedPhotos);
    }
    const tasks: Promise<unknown>[] = [];
    if (activeModuleRef.current === "inbox") {
      smartCollectionsDirtyRef.current = true;
    } else {
      tasks.push(refreshSmartCollections());
    }
    if (checkHasActiveFilters(filtersRef.current)) {
      const preferId = selectedPhotoIdRef.current ?? updates[0].photoId;
      tasks.push(refreshCatalog(filtersRef.current, preferId));
    }
    if (tasks.length > 0) await Promise.all(tasks);
    return updatedPhotos;
  };

  const updateMetadata = async (
    photoId: string,
    patch: PhotoMetadataPatch,
    options?: FlagMutationOptions
  ) => {
    const before = findPhotoById(photoId);
    const prevPatch: PhotoMetadataPatch = {};
    if (before) {
      if (patch.rating !== undefined && patch.rating !== before.rating) prevPatch.rating = before.rating;
      if (patch.flag !== undefined && patch.flag !== before.flag) prevPatch.flag = before.flag;
      if (patch.colorLabel !== undefined && patch.colorLabel !== before.colorLabel) {
        prevPatch.colorLabel = before.colorLabel;
      }
    }
    try {
      await applyMetadataUpdate(photoId, patch);
      if (!options?.skipGlobalUndo && before && Object.keys(prevPatch).length > 0) {
        const label =
          patch.flag !== undefined
            ? `${patch.flag === "pick" ? "Pick" : patch.flag === "reject" ? "Reject" : "Unflag"} ${before.fileName}`
            : patch.rating !== undefined
              ? `Rate ${patch.rating}★ ${before.fileName}`
              : `Label ${patch.colorLabel} ${before.fileName}`;
        pushGlobalUndo({
          scope: "library",
          label,
          photoIds: [photoId],
          undo: async () => {
            await applyMetadataUpdate(photoId, prevPatch);
            // In Compare View, keep the locked Select photo intact when undoing a Candidate flag
            if (compareCandidateIdRef.current && selectedPhotoIdRef.current !== photoId) {
              compareCandidateIdRef.current = photoId;
              setCompareCandidateId(photoId);
            } else {
              selectPhoto(photoId);
            }
          },
          redo: async () => {
            await applyMetadataUpdate(photoId, patch);
            if (compareCandidateIdRef.current && selectedPhotoIdRef.current !== photoId) {
              compareCandidateIdRef.current = photoId;
              setCompareCandidateId(photoId);
            } else {
              selectPhoto(photoId);
            }
          },
        });
      }
    } catch (err) {
      console.error("Failed to update metadata:", err);
      throw err;
    }
  };

  const setRating = async (rating: number, photoId?: string) => {
    const id = photoId ?? selectedPhotoIdRef.current;
    if (id) await updateMetadata(id, { rating });
  };

  const setFlag = async (
    flag: Flag,
    photoId?: string,
    options?: FlagMutationOptions
  ) => {
    const id = photoId ?? selectedPhotoIdRef.current;
    if (id) await updateMetadata(id, { flag }, options);
  };

  const setFlagsBatch = async (
    updates: Array<{ photoId: string; flag: Flag }>,
    options?: FlagMutationOptions
  ): Promise<void> => {
    if (updates.length === 0) return;
    const dedupMap = new Map<string, Flag>();
    for (const u of updates) {
      if (u.photoId) dedupMap.set(u.photoId, u.flag);
    }
    const normalized = Array.from(dedupMap.entries()).map(([photoId, flag]) => ({
      photoId,
      flag,
    }));
    if (normalized.length === 0) return;

    const prevUpdates: Array<{ photoId: string; flag: Flag }> = [];
    for (const u of normalized) {
      const before = findPhotoById(u.photoId);
      if (before && before.flag !== u.flag) {
        prevUpdates.push({ photoId: u.photoId, flag: before.flag });
      }
    }

    try {
      await applyFlagsBatch(normalized);
      if (!options?.skipGlobalUndo && prevUpdates.length > 0) {
        const firstPhoto = findPhotoById(normalized[0].photoId);
        const label =
          normalized.length === 1 && firstPhoto
            ? `${normalized[0].flag === "pick" ? "Pick" : normalized[0].flag === "reject" ? "Reject" : "Unflag"} ${firstPhoto.fileName}`
            : `Update ${normalized.length} flags`;
        pushGlobalUndo({
          scope: "library",
          label,
          photoIds: normalized.map((u) => u.photoId),
          undo: async () => {
            await applyFlagsBatch(prevUpdates);
          },
          redo: async () => {
            await applyFlagsBatch(normalized);
          },
        });
      }
    } catch (err) {
      console.error("Failed to batch update flags:", err);
      throw err;
    }
  };

  const setColorLabel = async (colorLabel: ColorLabel, photoId?: string) => {
    const id = photoId ?? selectedPhotoIdRef.current;
    if (id) await updateMetadata(id, { colorLabel });
  };

  const toggleColorLabel = async (colorLabel: ColorLabel, photoId?: string) => {
    const id = photoId ?? selectedPhotoIdRef.current;
    if (!id) return;
    const cur = findPhotoById(id);
    await updateMetadata(id, {
      colorLabel: cur?.colorLabel === colorLabel ? "none" : colorLabel,
    });
  };

  return {
    selectPhoto,
    selectAllPhotos,
    clearMultiSelection,
    selectRelativePhoto,
    enterCompareView,
    enterSurveyView,
    dismissFromSurvey,
    cycleCompareCandidate,
    swapComparePhotos,
    makeCandidateSelect,
    updateMetadata,
    setRating,
    setFlag,
    setFlagsBatch,
    setColorLabel,
    toggleColorLabel,
  };
}
