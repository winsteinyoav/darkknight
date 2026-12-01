import React from "react";
import {
  CollectionRecord,
  CreateSmartCollectionInput,
  ImportFolderResult,
  ListPhotosFilter,
  PhotoRecord,
  SmartCollectionRecord,
  SuperResolutionOptions,
  SuperResolutionResult,
} from "../types/darkknight";
import { BackendService } from "../services/backend";
import { MediaCache } from "../services/mediaCache";
import {
  AutoStackResultLocal,
  PhotoWithStack,
  StackOperationResultLocal,
  StoreBridge,
  ToastMessage,
  checkHasActiveFilters,
} from "./storeTypes";

type StackBackendMethods = {
  stackPhotos?: (photoIds: string[]) => Promise<StackOperationResultLocal>;
  autoStackByCaptureTime?: (thresholdSeconds?: number | null) => Promise<AutoStackResultLocal>;
};

const errMsg = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);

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
    allPhotosRef,
    photosRef,
    selectedPhotoIdRef,
    selectedPhotoIdsRef,
    surveyPhotoIdsRef,
    removeModalPhotoIdRef,
    setFiltersState,
    setSurveyPhotoIds,
    setExpandedStackIds,
    setRemoveModalPhotoIdRaw,
    setSmartCollectionModalOpenRaw,
    setEnhanceModalOpenRaw,
    patchLocalPhoto,
    patchLocalPhotos,
    refreshCatalog,
    refreshCollections,
    refreshKeywords,
    refreshSmartCollections,
    setFilters,
    showToast,
  } = deps;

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
      showToast("Failed to create virtual copy", errMsg(err), "error");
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
      showToast("Failed to create collection", errMsg(err), "error");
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
      showToast("Failed to delete collection", errMsg(err), "error");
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
      return updated;
    } catch (err) {
      showToast("Failed to add to collection", errMsg(err), "error");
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
      return updated;
    } catch (err) {
      showToast("Failed to remove from collection", errMsg(err), "error");
      return null;
    }
  };

  const setActiveCollection = (collectionId: string | null) =>
    setFilters({ collectionId, smartCollectionId: null });

  const importFolderFlow = async () => {
    try {
      const folder = await backend.pickImportFolder();
      if (!folder) return;
      const res = await backend.importFolder(folder);
      await Promise.all([
        refreshCatalog(filtersRef.current, res.photos[0]?.id),
        refreshKeywords(),
        refreshSmartCollections(),
      ]);
      if (res.importedCount > 0) {
        showToast(
          `Imported ${res.importedCount} photo${res.importedCount === 1 ? "" : "s"}`,
          res.skippedCount > 0 ? `${res.skippedCount} skipped` : folder,
          "success"
        );
      } else {
        showToast(
          "No new photos imported",
          `${res.skippedCount} already in catalog`,
          "info"
        );
      }
    } catch (err) {
      showToast("Import failed", errMsg(err), "error");
    }
  };

  const importBrowserFiles = async (
    files: File[] | FileList
  ): Promise<ImportFolderResult | null> => {
    try {
      const res = await backend.importBrowserFiles(files);
      await Promise.all([
        refreshCatalog(filtersRef.current, res.photos[0]?.id),
        refreshKeywords(),
        refreshSmartCollections(),
      ]);
      if (res.importedCount > 0) {
        const firstFile = res.photos[0]?.fileName ?? "";
        showToast(
          `Imported ${res.importedCount} photo${res.importedCount === 1 ? "" : "s"}`,
          res.importedCount === 1
            ? firstFile
            : res.skippedCount > 0
              ? `${firstFile} (+${res.importedCount - 1} more, ${res.skippedCount} skipped)`
              : `${firstFile} (+${res.importedCount - 1} more)`,
          "success"
        );
      } else {
        showToast(
          "No supported photos found",
          "Supported formats: Canon .CR3, RAW, JPEG, PNG, WebP",
          "info"
        );
      }
      return res;
    } catch (err) {
      showToast("File import failed", errMsg(err), "error");
      return null;
    }
  };

  const loadDemoGallery = async () => {
    try {
      const res = await backend.loadDemoGallery();
      await Promise.all([
        refreshCatalog(filtersRef.current, res.photos[0]?.id),
        refreshKeywords(),
        refreshSmartCollections(),
      ]);
      if (res.importedCount > 0) {
        showToast(
          `Loaded ${res.importedCount} Demo Sample photo${res.importedCount === 1 ? "" : "s"}`,
          "Ready for non-destructive culling & Develop editing",
          "success"
        );
      } else {
        showToast("Demo Sample Gallery is already loaded", undefined, "info");
      }
    } catch (err) {
      showToast("Failed to load demo gallery", errMsg(err), "error");
    }
  };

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
        showToast(
          "Removed from catalog",
          "Original file on disk was not modified or deleted.",
          "info"
        );
      }
    } catch (err) {
      setRemoveModalPhotoIdRaw(null);
      showToast("Failed to remove photo", errMsg(err), "error");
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
      return updated;
    } catch (err) {
      showToast("Failed to add keywords", errMsg(err), "error");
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
      return updated;
    } catch (err) {
      showToast("Failed to remove keyword", errMsg(err), "error");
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
      showToast("Failed to create Smart Collection", errMsg(err), "error");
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
      showToast("Could not delete Smart Collection", errMsg(err), "error");
      return false;
    }
  };

  const setActiveSmartCollection = (smartCollectionId: string | null) =>
    setFilters({ smartCollectionId, collectionId: null });

  const enhancePhotoSuperRes = async (
    options: SuperResolutionOptions,
    photoId?: string
  ): Promise<SuperResolutionResult | null> => {
    const id = photoId ?? selectedPhotoIdRef.current;
    if (!id) return null;
    await bridgeRef.current.flushPendingEdits(id);
    try {
      const result = await backend.enhancePhotoSuperRes(id, options);
      await Promise.all([
        refreshCatalog(filtersRef.current, result.photo.id),
        refreshKeywords(),
        refreshSmartCollections(),
      ]);
      setEnhanceModalOpenRaw(false);
      showToast(
        `Enhanced ${result.scale}× Super Resolution`,
        `${result.photo.fileName} (${result.photo.width} × ${result.photo.height} px)`,
        "success"
      );
      return result;
    } catch (err) {
      showToast("Super Resolution failed", errMsg(err), "error");
      return null;
    }
  };

  const stackSelectedPhotos = async (photoIds?: string[]): Promise<StackOperationResultLocal | null> => {
    const rawIds = photoIds && photoIds.length > 0 ? photoIds : selectedPhotoIdsRef.current;
    const primary = selectedPhotoIdRef.current;
    const dedup = Array.from(new Set(rawIds.filter(Boolean)));
    const orderedIds = !photoIds && primary && dedup.includes(primary)
      ? [primary, ...dedup.filter((id) => id !== primary)]
      : dedup;
    if (orderedIds.length < 2) {
      showToast("Select 2 or more photos to stack", "Use Shift+Click or Ctrl/Cmd+Click in Library Grid", "info");
      return null;
    }
    try {
      const fn = (backend as unknown as StackBackendMethods).stackPhotos;
      let res: StackOperationResultLocal;
      if (typeof fn === "function") {
        res = await fn(orderedIds);
      } else {
        const sid = `stack-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
        const source = allPhotosRef.current.length > 0 ? allPhotosRef.current : photosRef.current;
        const byId = new Map(source.map((p) => [p.id, p]));
        const updated = orderedIds
          .map((id, idx) => { const p = byId.get(id); return p ? ({ ...p, stackId: sid, stackOrder: idx } as PhotoWithStack) : null; })
          .filter((p): p is PhotoWithStack => p !== null);
        res = { stackId: sid, count: updated.length, photos: updated };
      }
      if (res.photos.length > 0) patchLocalPhotos(res.photos);
      setExpandedStackIds((prev) => { if (!prev.has(res.stackId)) return prev; const next = new Set(prev); next.delete(res.stackId); return next; });
      showToast(`Stacked ${res.count} photos`, "Click stack badge to expand or press Ctrl/Cmd+G to unstack", "success");
      return res;
    } catch (err) {
      showToast("Failed to stack photos", errMsg(err), "error");
      return null;
    }
  };

  const promoteToTopOfStack = async (photoId: string): Promise<void> => {
    const source = allPhotosRef.current.length > 0 ? allPhotosRef.current : photosRef.current;
    const target = source.find((p) => p.id === photoId) as PhotoWithStack | undefined;
    const sid = target?.stackId;
    if (!sid) return;
    const members = source
      .filter((p) => (p as PhotoWithStack).stackId === sid)
      .sort((a, b) => ((a as PhotoWithStack).stackOrder ?? 0) - ((b as PhotoWithStack).stackOrder ?? 0));
    const reordered = [photoId, ...members.filter((m) => m.id !== photoId).map((m) => m.id)];
    if (reordered.length < 2) return;
    try {
      const fn = (backend as unknown as StackBackendMethods).stackPhotos;
      let nextSid = sid;
      let updated: PhotoRecord[];
      if (typeof fn === "function") {
        const res = await fn(reordered);
        nextSid = res.stackId;
        updated = res.photos;
      } else {
        const byId = new Map(members.map((m) => [m.id, m]));
        updated = reordered
          .map((id, idx) => { const p = byId.get(id); return p ? ({ ...p, stackId: sid, stackOrder: idx } as PhotoWithStack) : null; })
          .filter((p): p is PhotoWithStack => p !== null);
      }
      if (updated.length > 0) patchLocalPhotos(updated);
      setExpandedStackIds((prev) => {
        if (!prev.has(sid) && nextSid === sid) return prev;
        const next = new Set(prev);
        if (next.has(sid)) { next.delete(sid); next.add(nextSid); }
        return next;
      });
      showToast("Promoted to top of stack", target?.fileName, "success");
    } catch (err) {
      showToast("Failed to promote stack photo", errMsg(err), "error");
    }
  };

  const autoStackByCaptureTime = async (thresholdSeconds = 3): Promise<AutoStackResultLocal | null> => {
    const threshold = Math.max(1, Math.round(thresholdSeconds));
    try {
      const fn = (backend as unknown as StackBackendMethods).autoStackByCaptureTime;
      let res: AutoStackResultLocal;
      if (typeof fn === "function") {
        res = await fn(threshold);
      } else {
        const source = (allPhotosRef.current.length > 0 ? allPhotosRef.current : photosRef.current)
          .map((p) => ({ p, ms: p.capturedAt ? Date.parse(p.capturedAt) : NaN }))
          .filter((x) => Number.isFinite(x.ms))
          .sort((a, b) => a.ms - b.ms);
        const updated: PhotoRecord[] = [];
        let stacksCreated = 0;
        let run: PhotoRecord[] = [];
        const flushRun = () => {
          if (run.length >= 2) {
            const sid = `burst-${stacksCreated + 1}-${Date.now().toString(36)}`;
            stacksCreated += 1;
            run.forEach((item, idx) => updated.push({ ...item, stackId: sid, stackOrder: idx } as PhotoWithStack));
          }
          run = [];
        };
        for (let i = 0; i < source.length; i++) {
          if (run.length === 0 || source[i].ms - source[i - 1].ms <= threshold * 1000) run.push(source[i].p);
          else { flushRun(); run = [source[i].p]; }
        }
        flushRun();
        res = { stacksCreated, photosStacked: updated.length, photos: updated };
      }
      if (res.photos.length > 0) {
        patchLocalPhotos(res.photos);
        const newSids = new Set(res.photos.map((p) => (p as PhotoWithStack).stackId).filter((s): s is string => Boolean(s)));
        setExpandedStackIds((prev) => { const next = new Set(prev); newSids.forEach((s) => next.delete(s)); return next; });
      }
      showToast(
        res.stacksCreated > 0
          ? `Auto-stacked ${res.photosStacked} photos into ${res.stacksCreated} burst stack${res.stacksCreated === 1 ? "" : "s"}`
          : `No capture bursts found within ${threshold}s`,
        res.stacksCreated > 0 ? `Threshold <= ${threshold}s` : undefined,
        res.stacksCreated > 0 ? "success" : "info"
      );
      return res;
    } catch (err) {
      showToast("Auto-stack failed", errMsg(err), "error");
      return null;
    }
  };

  return {
    createVirtualCopy, createCollection, deleteCollection, addSelectedToCollection,
    removePhotoFromCollection, setActiveCollection, importFolderFlow, importBrowserFiles,
    loadDemoGallery, confirmRemovePhoto, addPhotoKeywords, removePhotoKeyword,
    setActiveKeyword, createSmartCollection, deleteSmartCollection, setActiveSmartCollection,
    enhancePhotoSuperRes, stackSelectedPhotos, promoteToTopOfStack, autoStackByCaptureTime,
  };
}
