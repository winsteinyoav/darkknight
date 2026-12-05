import React from "react";
import {
  CollectionRecord,
  CreateSmartCollectionInput,
  ListPhotosFilter,
  PhotoRecord,
  SmartCollectionRecord,
} from "../types/darkknight";
import { BackendService } from "../services/backend";
import { MediaCache } from "../services/mediaCache";
import {
  StoreBridge,
  ToastMessage,
  checkHasActiveFilters,
} from "./storeTypes";
import {
  catalogActionErrMsg,
  createCatalogImportExportActions,
} from "./catalogImportExportActions";
import { pushGlobalUndo } from "../engine/globalUndoStack";
import { removeOutboxItem } from "../services/outboxStore";

export interface CatalogLibraryActionDeps {
  backend: BackendService;
  cache: MediaCache;
  bridgeRef: React.MutableRefObject<StoreBridge>;
  filtersRef: React.MutableRefObject<ListPhotosFilter>;
  allPhotosRef: React.MutableRefObject<PhotoRecord[]>;
  photosRef: React.MutableRefObject<PhotoRecord[]>;
  selectedPhotoIdRef: React.MutableRefObject<string | null>;
  selectedPhotoIdsRef: React.MutableRefObject<string[]>;
  surveyPhotoIdsRef: React.MutableRefObject<string[]>;
  removeModalPhotoIdRef: React.MutableRefObject<string | null>;
  setFiltersState: React.Dispatch<React.SetStateAction<ListPhotosFilter>>;
  setSurveyPhotoIds: React.Dispatch<React.SetStateAction<string[]>>;
  setExpandedStackIds: React.Dispatch<React.SetStateAction<Set<string>>>;
  setRemoveModalPhotoIdRaw: React.Dispatch<React.SetStateAction<string | null>>;
  setSmartCollectionModalOpenRaw: React.Dispatch<React.SetStateAction<boolean>>;
  setEnhanceModalOpenRaw: React.Dispatch<React.SetStateAction<boolean>>;
  patchLocalPhoto: (updated: PhotoRecord) => void;
  patchLocalPhotos: (updated: PhotoRecord[]) => void;
  refreshCatalog: (
    nextFilters?: ListPhotosFilter,
    preferSelectedId?: string | null
  ) => Promise<void>;
  refreshCollections: () => Promise<void>;
  refreshKeywords: () => Promise<void>;
  refreshSmartCollections: () => Promise<void>;
  setFilters: (patch: Partial<ListPhotosFilter>) => void;
  showToast: (
    message: string,
    detail?: string,
    type?: ToastMessage["type"],
    isExport?: boolean
  ) => void;
}

export function createCatalogLibraryActions(deps: CatalogLibraryActionDeps) {
  const {
    backend,
    cache,
    bridgeRef,
    filtersRef,
    photosRef,
    selectedPhotoIdRef,
    selectedPhotoIdsRef,
    surveyPhotoIdsRef,
    removeModalPhotoIdRef,
    setFiltersState,
    setSurveyPhotoIds,
    setRemoveModalPhotoIdRaw,
    setSmartCollectionModalOpenRaw,
    patchLocalPhoto,
    refreshCatalog,
    refreshCollections,
    refreshKeywords,
    refreshSmartCollections,
    setFilters,
    showToast,
  } = deps;

  const importExportActions = createCatalogImportExportActions(deps);

  const createVirtualCopy = async (
    photoId?: string,
    copyName?: string | null
  ): Promise<PhotoRecord | null> => {
    const id = photoId ?? selectedPhotoIdRef.current;
    if (!id) return null;
    await bridgeRef.current.flushPendingEdits(id);
    try {
      const copy = await backend.createVirtualCopy(id, copyName);
      await Promise.all([
        refreshCatalog(filtersRef.current, copy.id),
        refreshKeywords(),
        refreshSmartCollections(),
      ]);
      showToast(
        `Created virtual copy "${copy.copyName ?? "Copy"}"`,
        `${copy.fileName} — zero disk duplication`,
        "success"
      );
      return copy;
    } catch (err) {
      showToast("Failed to create virtual copy", catalogActionErrMsg(err), "error");
      return null;
    }
  };

  const createCollection = async (
    name: string
  ): Promise<CollectionRecord | null> => {
    try {
      const created = await backend.createCollection({ name });
      await refreshCollections();
      showToast(`Created collection "${created.name}"`, undefined, "success");
      return created;
    } catch (err) {
      showToast("Failed to create collection", catalogActionErrMsg(err), "error");
      return null;
    }
  };

  const deleteCollection = async (collectionId: string): Promise<boolean> => {
    try {
      const deleted = await backend.deleteCollection(collectionId);
      if (deleted) {
        await refreshCollections();
        if (filtersRef.current.collectionId === collectionId) {
          const next = { ...filtersRef.current, collectionId: null };
          filtersRef.current = next;
          setFiltersState(next);
          await refreshCatalog(next);
        }
        showToast(
          "Deleted collection",
          "All photographs remain safely in your catalog.",
          "info"
        );
      }
      return deleted;
    } catch (err) {
      showToast("Failed to delete collection", catalogActionErrMsg(err), "error");
      return false;
    }
  };

  const addSelectedToCollection = async (
    collectionId: string,
    photoIds?: string[]
  ): Promise<CollectionRecord | null> => {
    const ids =
      photoIds && photoIds.length > 0
        ? photoIds
        : selectedPhotoIdsRef.current.length > 0
          ? selectedPhotoIdsRef.current
          : selectedPhotoIdRef.current
            ? [selectedPhotoIdRef.current]
            : [];
    if (ids.length === 0) return null;
    try {
      const updated = await backend.addToCollection({
        collectionId,
        photoIds: ids,
      });
      await refreshCollections();
      if (filtersRef.current.collectionId === collectionId) {
        await refreshCatalog(filtersRef.current);
      }
      showToast(
        `Added ${ids.length} photo${ids.length === 1 ? "" : "s"} to "${updated.name}"`,
        `${updated.photoCount} total in collection`,
        "success"
      );
      const colName = updated.name;
      const undoIds = [...ids];
      pushGlobalUndo({
        scope: "library",
        label: `Add ${undoIds.length} to "${colName}"`,
        photoIds: undoIds,
        undo: async () => {
          await backend.removeFromCollection({ collectionId, photoIds: undoIds });
          await refreshCollections();
          if (filtersRef.current.collectionId === collectionId) {
            await refreshCatalog(filtersRef.current);
          }
        },
        redo: async () => {
          await backend.addToCollection({ collectionId, photoIds: undoIds });
          await refreshCollections();
          if (filtersRef.current.collectionId === collectionId) {
            await refreshCatalog(filtersRef.current);
          }
        },
      });
      return updated;
    } catch (err) {
      showToast("Failed to add to collection", catalogActionErrMsg(err), "error");
      return null;
    }
  };

  const removePhotoFromCollection = async (
    collectionId: string,
    photoIds: string[]
  ): Promise<CollectionRecord | null> => {
    if (photoIds.length === 0) return null;
    try {
      const updated = await backend.removeFromCollection({
        collectionId,
        photoIds,
      });
      await refreshCollections();
      if (filtersRef.current.collectionId === collectionId) {
        await refreshCatalog(filtersRef.current);
      }
      showToast(
        `Removed ${photoIds.length} photo${photoIds.length === 1 ? "" : "s"} from "${updated.name}"`,
        undefined,
        "info"
      );
      const colName = updated.name;
      const undoIds = [...photoIds];
      pushGlobalUndo({
        scope: "library",
        label: `Remove ${undoIds.length} from "${colName}"`,
        photoIds: undoIds,
        undo: async () => {
          await backend.addToCollection({ collectionId, photoIds: undoIds });
          await refreshCollections();
          if (filtersRef.current.collectionId === collectionId) {
            await refreshCatalog(filtersRef.current);
          }
        },
        redo: async () => {
          await backend.removeFromCollection({ collectionId, photoIds: undoIds });
          await refreshCollections();
          if (filtersRef.current.collectionId === collectionId) {
            await refreshCatalog(filtersRef.current);
          }
        },
      });
      return updated;
    } catch (err) {
      showToast(
        "Failed to remove from collection",
        catalogActionErrMsg(err),
        "error"
      );
      return null;
    }
  };

  const setActiveCollection = (collectionId: string | null) =>
    setFilters({ collectionId, smartCollectionId: null });

  const confirmRemovePhoto = async () => {
    const targetId = removeModalPhotoIdRef.current;
    if (!targetId) return;
    bridgeRef.current.clearPendingEditsForPhoto(targetId);

    const list = photosRef.current;
    const idx = list.findIndex((p) => p.id === targetId);
    const nextCandidate = list[idx + 1]?.id ?? list[idx - 1]?.id ?? null;

    try {
      const removed = await backend.deletePhotoFromCatalog(targetId);
      setRemoveModalPhotoIdRaw(null);
      if (removed) {
        removeOutboxItem(targetId);
        cache.evict(targetId);
        bridgeRef.current.evictPhotoHistory(targetId);
        await Promise.all([
          refreshCatalog(filtersRef.current, nextCandidate),
          refreshCollections(),
          refreshKeywords(),
          refreshSmartCollections(),
        ]);
        surveyPhotoIdsRef.current = surveyPhotoIdsRef.current.filter(
          (id) => id !== targetId
        );
        setSurveyPhotoIds(surveyPhotoIdsRef.current);
        const removedName = list[idx]?.fileName ?? "photo";
        showToast(
          "Removed from catalog",
          "Original file on disk was not modified. Press Ctrl/Cmd+Z to undo.",
          "info"
        );
        if (typeof backend.restorePhotoToCatalog === "function") {
          pushGlobalUndo({
            scope: "library",
            label: `Remove ${removedName}`,
            photoIds: [targetId],
            undo: async () => {
              const restored = await backend.restorePhotoToCatalog?.(targetId);
              if (restored) {
                await Promise.all([
                  refreshCatalog(filtersRef.current, targetId),
                  refreshCollections(),
                  refreshKeywords(),
                  refreshSmartCollections(),
                ]);
              }
            },
            redo: async () => {
              const delAgain = await backend.deletePhotoFromCatalog(targetId);
              if (delAgain) {
                cache.evict(targetId);
                await Promise.all([
                  refreshCatalog(filtersRef.current, nextCandidate),
                  refreshCollections(),
                  refreshKeywords(),
                  refreshSmartCollections(),
                ]);
              }
            },
          });
        }
      }
    } catch (err) {
      setRemoveModalPhotoIdRaw(null);
      showToast("Failed to remove photo", catalogActionErrMsg(err), "error");
    }
  };

  const addPhotoKeywords = async (
    rawKeywords: string[],
    photoId?: string
  ): Promise<PhotoRecord | null> => {
    const id = photoId ?? selectedPhotoIdRef.current;
    if (!id) return null;
    const cleaned = rawKeywords
      .flatMap((s) => s.split(","))
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    if (cleaned.length === 0) return null;
    try {
      const updated = await backend.addKeywords(id, cleaned);
      patchLocalPhoto(updated);
      const tasks: Promise<unknown>[] = [
        refreshKeywords(),
        refreshSmartCollections(),
      ];
      if (checkHasActiveFilters(filtersRef.current)) {
        tasks.push(refreshCatalog(filtersRef.current, id));
      }
      await Promise.all(tasks);
      const addedTags = [...cleaned];
      pushGlobalUndo({
        scope: "library",
        label: `Add keyword "${addedTags[0]}"`,
        photoIds: [id],
        undo: async () => {
          let latest = updated;
          for (const tag of addedTags) {
            latest = await backend.removeKeyword(id, tag);
          }
          patchLocalPhoto(latest);
          await Promise.all([refreshKeywords(), refreshSmartCollections()]);
        },
        redo: async () => {
          const again = await backend.addKeywords(id, addedTags);
          patchLocalPhoto(again);
          await Promise.all([refreshKeywords(), refreshSmartCollections()]);
        },
      });
      return updated;
    } catch (err) {
      showToast("Failed to add keywords", catalogActionErrMsg(err), "error");
      return null;
    }
  };

  const removePhotoKeyword = async (
    keyword: string,
    photoId?: string
  ): Promise<PhotoRecord | null> => {
    const id = photoId ?? selectedPhotoIdRef.current;
    if (!id) return null;
    try {
      const updated = await backend.removeKeyword(id, keyword);
      patchLocalPhoto(updated);
      const tasks: Promise<unknown>[] = [
        refreshKeywords(),
        refreshSmartCollections(),
      ];
      if (checkHasActiveFilters(filtersRef.current)) {
        tasks.push(refreshCatalog(filtersRef.current, id));
      }
      await Promise.all(tasks);
      pushGlobalUndo({
        scope: "library",
        label: `Remove keyword "${keyword}"`,
        photoIds: [id],
        undo: async () => {
          const restored = await backend.addKeywords(id, [keyword]);
          patchLocalPhoto(restored);
          await Promise.all([refreshKeywords(), refreshSmartCollections()]);
        },
        redo: async () => {
          const again = await backend.removeKeyword(id, keyword);
          patchLocalPhoto(again);
          await Promise.all([refreshKeywords(), refreshSmartCollections()]);
        },
      });
      return updated;
    } catch (err) {
      showToast("Failed to remove keyword", catalogActionErrMsg(err), "error");
      return null;
    }
  };

  const setActiveKeyword = (keyword: string | null) =>
    setFilters({ keyword: keyword && keyword.trim() ? keyword.trim() : null });

  const createSmartCollection = async (
    input: CreateSmartCollectionInput
  ): Promise<SmartCollectionRecord | null> => {
    try {
      const created = await backend.createSmartCollection(input);
      await refreshSmartCollections();
      setSmartCollectionModalOpenRaw(false);
      showToast(
        `Created Smart Collection "${created.name}"`,
        `${created.photoCount} matching photo${created.photoCount === 1 ? "" : "s"}`,
        "success"
      );
      return created;
    } catch (err) {
      showToast(
        "Failed to create Smart Collection",
        catalogActionErrMsg(err),
        "error"
      );
      return null;
    }
  };

  const deleteSmartCollection = async (
    smartCollectionId: string
  ): Promise<boolean> => {
    try {
      const deleted = await backend.deleteSmartCollection(smartCollectionId);
      if (deleted) {
        await refreshSmartCollections();
        if (filtersRef.current.smartCollectionId === smartCollectionId) {
          const next = { ...filtersRef.current, smartCollectionId: null };
          filtersRef.current = next;
          setFiltersState(next);
          await refreshCatalog(next);
        }
        showToast(
          "Deleted Smart Collection",
          "All photographs remain safely in your catalog.",
          "info"
        );
      }
      return deleted;
    } catch (err) {
      showToast(
        "Could not delete Smart Collection",
        catalogActionErrMsg(err),
        "error"
      );
      return false;
    }
  };

  const setActiveSmartCollection = (smartCollectionId: string | null) =>
    setFilters({ smartCollectionId, collectionId: null });

  return {
    ...importExportActions,
    createVirtualCopy,
    createCollection,
    deleteCollection,
    addSelectedToCollection,
    removePhotoFromCollection,
    setActiveCollection,
    confirmRemovePhoto,
    addPhotoKeywords,
    removePhotoKeyword,
    setActiveKeyword,
    createSmartCollection,
    deleteSmartCollection,
    setActiveSmartCollection,
  };
}
