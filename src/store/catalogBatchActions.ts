import React from "react";
import { ListPhotosFilter, PhotoRecord } from "../types/darkknight";
import { BackendService } from "../services/backend";
import { pushGlobalUndo } from "../engine/globalUndoStack";
import {
  IptcMetadataLocal,
  PhotoWithStack,
  ShiftCaptureTimeResultLocal,
  StackOperationResultLocal,
  ToastMessage,
} from "./storeTypes";

export interface CatalogBatchActionDeps {
  backend: BackendService;
  allPhotosRef: React.MutableRefObject<PhotoRecord[]>;
  photosRef: React.MutableRefObject<PhotoRecord[]>;
  selectedPhotoIdRef: React.MutableRefObject<string | null>;
  selectedPhotoIdsRef: React.MutableRefObject<string[]>;
  setExpandedStackIds: React.Dispatch<React.SetStateAction<Set<string>>>;
  patchLocalPhotos: (updated: PhotoRecord[]) => void;
  refreshCatalog: (
    nextFilters?: ListPhotosFilter,
    preferSelectedId?: string | null
  ) => Promise<void>;
  refreshKeywords: () => Promise<void>;
  refreshSmartCollections: () => Promise<void>;
  stackSelectedPhotos: (
    photoIds?: string[]
  ) => Promise<StackOperationResultLocal | null>;
  showToast: (
    message: string,
    detail?: string,
    type?: ToastMessage["type"],
    isExport?: boolean
  ) => void;
}

export function createCatalogBatchActions(deps: CatalogBatchActionDeps) {
  const {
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
    stackSelectedPhotos,
    showToast,
  } = deps;

  const updatePhotoIptcBatch = async (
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
      const sourceList =
        allPhotosRef.current.length > 0 ? allPhotosRef.current : photosRef.current;
      const beforeIptcById = new Map(
        sourceList
          .filter((p) => uniqueIds.includes(p.id))
          .map((p) => [p.id, p.iptc ?? { title: null, caption: null, creator: null, copyright: null }])
      );

      let updated: PhotoRecord[];
      if (typeof iptcBackend.updatePhotoIptcBatch === "function") {
        updated = await iptcBackend.updatePhotoIptcBatch(uniqueIds, cleanIptc);
      } else {
        const idSet = new Set(uniqueIds);
        updated = sourceList
          .filter((p) => idSet.has(p.id))
          .map((p) => ({ ...p, iptc: cleanIptc }) as PhotoRecord);
      }

      if (updated.length > 0) {
        patchLocalPhotos(updated);
        if (updated.length === 1) {
          showToast("IPTC metadata saved", updated[0].fileName, "success");
        } else {
          showToast(
            `IPTC metadata applied to ${updated.length} photos`,
            cleanIptc.copyright ?? cleanIptc.creator ?? cleanIptc.title ?? undefined,
            "success"
          );
        }
        const undoEntries = Array.from(beforeIptcById.entries());
        const redoIds = [...uniqueIds];
        pushGlobalUndo({
          scope: "batch",
          label: `IPTC Metadata (${updated.length} photo${updated.length === 1 ? "" : "s"})`,
          photoIds: redoIds,
          undo: async () => {
            const restored: PhotoRecord[] = [];
            for (const [pid, prevMeta] of undoEntries) {
              if (typeof iptcBackend.updatePhotoIptcBatch === "function") {
                const res = await iptcBackend.updatePhotoIptcBatch([pid], prevMeta);
                restored.push(...res);
              }
            }
            if (restored.length > 0) patchLocalPhotos(restored);
          },
          redo: async () => {
            if (typeof iptcBackend.updatePhotoIptcBatch === "function") {
              const res = await iptcBackend.updatePhotoIptcBatch(redoIds, cleanIptc);
              if (res.length > 0) patchLocalPhotos(res);
            }
          },
        });
      }
      return updated;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      showToast("Failed to save IPTC metadata", msg, "error");
      return [];
    }
  };

  const shiftCaptureTimeBatch = async (
    photoIds: string[],
    offsetSeconds: number
  ): Promise<ShiftCaptureTimeResultLocal | null> => {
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
        const raw =
          fn.length >= 2
            ? await fn(uniqueIds, cleanOffset)
            : await fn({ photoIds: uniqueIds, offsetSeconds: cleanOffset });
        res = Array.isArray(raw) ? { updatedCount: raw.length, photos: raw } : raw;
      } else {
        const idSet = new Set(uniqueIds);
        const source =
          allPhotosRef.current.length > 0 ? allPhotosRef.current : photosRef.current;
        const updated = source
          .filter((p) => idSet.has(p.id))
          .map((p) => {
            const baseMs = Date.parse(p.capturedAt ?? p.importedAt);
            return {
              ...p,
              capturedAt: new Date(
                (Number.isFinite(baseMs) ? baseMs : Date.now()) + cleanOffset * 1000
              ).toISOString(),
            };
          });
        res = { updatedCount: updated.length, photos: updated };
      }
      patchLocalPhotos(res.photos);
      const abs = Math.abs(cleanOffset);
      const detail = `${cleanOffset >= 0 ? "+" : "-"}${Math.floor(abs / 3600)}h ${Math.floor((abs % 3600) / 60)}m`;
      showToast(
        `Shifted capture time for ${res.updatedCount} photo${res.updatedCount === 1 ? "" : "s"}`,
        detail,
        "success"
      );
      if (cleanOffset !== 0 && res.updatedCount > 0 && typeof fn === "function") {
        const undoIds = [...uniqueIds];
        pushGlobalUndo({
          scope: "batch",
          label: `Shift Capture Time (${detail})`,
          photoIds: undoIds,
          undo: async () => {
            const raw =
              fn.length >= 2
                ? await fn(undoIds, -cleanOffset)
                : await fn({ photoIds: undoIds, offsetSeconds: -cleanOffset });
            const rev = Array.isArray(raw) ? { updatedCount: raw.length, photos: raw } : raw;
            patchLocalPhotos(rev.photos);
          },
          redo: async () => {
            const raw =
              fn.length >= 2
                ? await fn(undoIds, cleanOffset)
                : await fn({ photoIds: undoIds, offsetSeconds: cleanOffset });
            const fwd = Array.isArray(raw) ? { updatedCount: raw.length, photos: raw } : raw;
            patchLocalPhotos(fwd.photos);
          },
        });
      }
      return res;
    } catch (err) {
      showToast(
        "Failed to shift capture time",
        err instanceof Error ? err.message : String(err),
        "error"
      );
      return null;
    }
  };

  const unstackPhotos = async (
    stackId: string
  ): Promise<StackOperationResultLocal | null> => {
    if (!stackId) return null;
    try {
      const fn = (backend as unknown as {
        unstackPhotos?: (sid: string) => Promise<StackOperationResultLocal>;
      }).unstackPhotos;
      let res: StackOperationResultLocal;
      if (typeof fn === "function") {
        res = await fn(stackId);
      } else {
        const source =
          allPhotosRef.current.length > 0 ? allPhotosRef.current : photosRef.current;
        const updated = source
          .filter((p) => (p as PhotoWithStack).stackId === stackId)
          .map((p) => ({ ...p, stackId: null, stackOrder: 0 }) as PhotoWithStack);
        res = { stackId, count: updated.length, photos: updated };
      }
      patchLocalPhotos(res.photos);
      setExpandedStackIds((prev) => {
        if (!prev.has(stackId)) return prev;
        const next = new Set(prev);
        next.delete(stackId);
        return next;
      });
      showToast(
        `Unstacked ${res.count} photo${res.count === 1 ? "" : "s"}`,
        undefined,
        "info"
      );
      return res;
    } catch (err) {
      showToast(
        "Failed to unstack photos",
        err instanceof Error ? err.message : String(err),
        "error"
      );
      return null;
    }
  };

  const toggleStackSelected = async () => {
    const rawIds =
      selectedPhotoIdsRef.current.length > 0
        ? selectedPhotoIdsRef.current
        : selectedPhotoIdRef.current
          ? [selectedPhotoIdRef.current]
          : [];
    const ids = Array.from(new Set(rawIds.filter(Boolean)));
    if (ids.length === 0) return;
    const source =
      allPhotosRef.current.length > 0 ? allPhotosRef.current : photosRef.current;
    const byId = new Map(source.map((p) => [p.id, p]));
    const selected = ids
      .map((id) => byId.get(id))
      .filter((p): p is PhotoRecord => Boolean(p));
    const firstSid = (selected[0] as PhotoWithStack | undefined)?.stackId ?? null;
    if (selected.length === 1) {
      if (firstSid) {
        await unstackPhotos(firstSid);
        return;
      }
      showToast(
        "Select 2 or more photos to stack",
        "Use Shift+Click or Ctrl/Cmd+Click in Library Grid",
        "info"
      );
      return;
    }
    if (firstSid && selected.every((p) => (p as PhotoWithStack).stackId === firstSid)) {
      await unstackPhotos(firstSid);
      return;
    }
    await stackSelectedPhotos();
  };

  const mergeHdrSelected = async (): Promise<PhotoRecord | null> => {
    const rawIds =
      selectedPhotoIdsRef.current.length > 0
        ? selectedPhotoIdsRef.current
        : selectedPhotoIdRef.current
          ? [selectedPhotoIdRef.current]
          : [];
    const ids = Array.from(new Set(rawIds.filter(Boolean)));
    if (ids.length < 2) {
      showToast(
        "Select 2+ bracketed photos to merge HDR",
        "Use Shift+Click or Ctrl/Cmd+Click in Library Grid",
        "info"
      );
      return null;
    }
    try {
      const merged = await backend.mergeHdrBracket(ids, true);
      await Promise.all([
        refreshCatalog(undefined, merged.id),
        refreshKeywords(),
        refreshSmartCollections(),
      ]);
      showToast(`Merged ${ids.length}-shot HDR`, merged.fileName, "success");
      return merged;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      showToast("Failed to merge HDR bracket", msg, "error");
      return null;
    }
  };

  return {
    updatePhotoIptcBatch,
    shiftCaptureTimeBatch,
    unstackPhotos,
    toggleStackSelected,
    mergeHdrSelected,
  };
}
