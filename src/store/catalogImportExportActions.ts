import React from "react";
import {
  ImportFolderResult,
  ListPhotosFilter,
  PhotoRecord,
  SuperResolutionOptions,
  SuperResolutionResult,
} from "../types/darkknight";
import { BackendService } from "../services/backend";
import {
  AutoStackResultLocal,
  PhotoWithStack,
  StackOperationResultLocal,
  StoreBridge,
  ToastMessage,
} from "./storeTypes";

type StackBackendMethods = {
  stackPhotos?: (photoIds: string[]) => Promise<StackOperationResultLocal>;
  autoStackByCaptureTime?: (
    thresholdSeconds?: number | null
  ) => Promise<AutoStackResultLocal>;
};

export const catalogActionErrMsg = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);

export interface CatalogImportExportActionDeps {
  backend: BackendService;
  bridgeRef: React.MutableRefObject<StoreBridge>;
  filtersRef: React.MutableRefObject<ListPhotosFilter>;
  allPhotosRef: React.MutableRefObject<PhotoRecord[]>;
  photosRef: React.MutableRefObject<PhotoRecord[]>;
  selectedPhotoIdRef: React.MutableRefObject<string | null>;
  selectedPhotoIdsRef: React.MutableRefObject<string[]>;
  setExpandedStackIds: React.Dispatch<React.SetStateAction<Set<string>>>;
  setEnhanceModalOpenRaw: React.Dispatch<React.SetStateAction<boolean>>;
  patchLocalPhotos: (updated: PhotoRecord[]) => void;
  refreshCatalog: (
    nextFilters?: ListPhotosFilter,
    preferSelectedId?: string | null
  ) => Promise<void>;
  refreshKeywords: () => Promise<void>;
  refreshSmartCollections: () => Promise<void>;
  showToast: (
    message: string,
    detail?: string,
    type?: ToastMessage["type"],
    isExport?: boolean
  ) => void;
}

export function createCatalogImportExportActions(
  deps: CatalogImportExportActionDeps
) {
  const {
    backend,
    bridgeRef,
    filtersRef,
    allPhotosRef,
    photosRef,
    selectedPhotoIdRef,
    selectedPhotoIdsRef,
    setExpandedStackIds,
    setEnhanceModalOpenRaw,
    patchLocalPhotos,
    refreshCatalog,
    refreshKeywords,
    refreshSmartCollections,
    showToast,
  } = deps;

  const importFolderFlow = async () => {
    try {
      const folder = await backend.pickImportFolder();
      if (!folder) return;
      const res = await backend.importFolder(folder);
      if (typeof window !== "undefined") {
        window.dispatchEvent(new Event("dk-cache-poll"));
      }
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
      showToast("Import failed", catalogActionErrMsg(err), "error");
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
      showToast("File import failed", catalogActionErrMsg(err), "error");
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
      showToast("Failed to load demo gallery", catalogActionErrMsg(err), "error");
    }
  };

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
      showToast("Super Resolution failed", catalogActionErrMsg(err), "error");
      return null;
    }
  };

  const stackSelectedPhotos = async (
    photoIds?: string[]
  ): Promise<StackOperationResultLocal | null> => {
    const rawIds =
      photoIds && photoIds.length > 0 ? photoIds : selectedPhotoIdsRef.current;
    const primary = selectedPhotoIdRef.current;
    const dedup = Array.from(new Set(rawIds.filter(Boolean)));
    const orderedIds =
      !photoIds && primary && dedup.includes(primary)
        ? [primary, ...dedup.filter((id) => id !== primary)]
        : dedup;
    if (orderedIds.length < 2) {
      showToast(
        "Select 2 or more photos to stack",
        "Use Shift+Click or Ctrl/Cmd+Click in Library Grid",
        "info"
      );
      return null;
    }
    try {
      const fn = (backend as unknown as StackBackendMethods).stackPhotos;
      let res: StackOperationResultLocal;
      if (typeof fn === "function") {
        res = await fn(orderedIds);
      } else {
        const sid = `stack-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
        const source =
          allPhotosRef.current.length > 0
            ? allPhotosRef.current
            : photosRef.current;
        const byId = new Map(source.map((p) => [p.id, p]));
        const updated = orderedIds
          .map((id, idx) => {
            const p = byId.get(id);
            return p
              ? ({ ...p, stackId: sid, stackOrder: idx } as PhotoWithStack)
              : null;
          })
          .filter((p): p is PhotoWithStack => p !== null);
        res = { stackId: sid, count: updated.length, photos: updated };
      }
      if (res.photos.length > 0) patchLocalPhotos(res.photos);
      setExpandedStackIds((prev) => {
        if (!prev.has(res.stackId)) return prev;
        const next = new Set(prev);
        next.delete(res.stackId);
        return next;
      });
      showToast(
        `Stacked ${res.count} photos`,
        "Click stack badge to expand or press Ctrl/Cmd+G to unstack",
        "success"
      );
      return res;
    } catch (err) {
      showToast("Failed to stack photos", catalogActionErrMsg(err), "error");
      return null;
    }
  };

  const promoteToTopOfStack = async (photoId: string): Promise<void> => {
    const source =
      allPhotosRef.current.length > 0 ? allPhotosRef.current : photosRef.current;
    const target = source.find((p) => p.id === photoId) as
      | PhotoWithStack
      | undefined;
    const sid = target?.stackId;
    if (!sid) return;
    const members = source
      .filter((p) => (p as PhotoWithStack).stackId === sid)
      .sort(
        (a, b) =>
          ((a as PhotoWithStack).stackOrder ?? 0) -
          ((b as PhotoWithStack).stackOrder ?? 0)
      );
    const reordered = [
      photoId,
      ...members.filter((m) => m.id !== photoId).map((m) => m.id),
    ];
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
          .map((id, idx) => {
            const p = byId.get(id);
            return p
              ? ({ ...p, stackId: sid, stackOrder: idx } as PhotoWithStack)
              : null;
          })
          .filter((p): p is PhotoWithStack => p !== null);
      }
      if (updated.length > 0) patchLocalPhotos(updated);
      setExpandedStackIds((prev) => {
        if (!prev.has(sid) && nextSid === sid) return prev;
        const next = new Set(prev);
        if (next.has(sid)) {
          next.delete(sid);
          next.add(nextSid);
        }
        return next;
      });
      showToast("Promoted to top of stack", target?.fileName, "success");
    } catch (err) {
      showToast("Failed to promote stack photo", catalogActionErrMsg(err), "error");
    }
  };

  const autoStackByCaptureTime = async (
    thresholdSeconds = 3
  ): Promise<AutoStackResultLocal | null> => {
    const threshold = Math.max(1, Math.round(thresholdSeconds));
    try {
      const fn = (backend as unknown as StackBackendMethods)
        .autoStackByCaptureTime;
      let res: AutoStackResultLocal;
      if (typeof fn === "function") {
        res = await fn(threshold);
      } else {
        const source = (
          allPhotosRef.current.length > 0
            ? allPhotosRef.current
            : photosRef.current
        )
          .map((p) => ({
            p,
            ms: p.capturedAt ? Date.parse(p.capturedAt) : NaN,
          }))
          .filter((x) => Number.isFinite(x.ms))
          .sort((a, b) => a.ms - b.ms);
        const updated: PhotoRecord[] = [];
        let stacksCreated = 0;
        let run: PhotoRecord[] = [];
        const flushRun = () => {
          if (run.length >= 2) {
            const sid = `burst-${stacksCreated + 1}-${Date.now().toString(36)}`;
            stacksCreated += 1;
            run.forEach((item, idx) =>
              updated.push({
                ...item,
                stackId: sid,
                stackOrder: idx,
              } as PhotoWithStack)
            );
          }
          run = [];
        };
        for (let i = 0; i < source.length; i++) {
          if (
            run.length === 0 ||
            source[i].ms - source[i - 1].ms <= threshold * 1000
          ) {
            run.push(source[i].p);
          } else {
            flushRun();
            run = [source[i].p];
          }
        }
        flushRun();
        res = { stacksCreated, photosStacked: updated.length, photos: updated };
      }
      if (res.photos.length > 0) {
        patchLocalPhotos(res.photos);
        const newSids = new Set(
          res.photos
            .map((p) => (p as PhotoWithStack).stackId)
            .filter((s): s is string => Boolean(s))
        );
        setExpandedStackIds((prev) => {
          const next = new Set(prev);
          newSids.forEach((s) => next.delete(s));
          return next;
        });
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
      showToast("Auto-stack failed", catalogActionErrMsg(err), "error");
      return null;
    }
  };

  return {
    importFolderFlow,
    importBrowserFiles,
    loadDemoGallery,
    enhancePhotoSuperRes,
    stackSelectedPhotos,
    promoteToTopOfStack,
    autoStackByCaptureTime,
  };
}
