import {
  AutoStackResult,
  BatchEditUpdateItem,
  BatchSyncEditsResult,
  EditSettings,
  IptcMetadata,
  PhotoMetadataPatch,
  PhotoRecord,
  ShiftCaptureTimeInput,
  ShiftCaptureTimeResult,
  StackOperationResult,
  createDefaultEditSettings,
  normalizeEditSettings,
  normalizeIptcMetadata,
} from "../../types/darkknight";
import type { BrowserBackendState } from "./browserState";
import type { TrashPhotoFailure, TrashPhotosResult } from "../../types/ipc";
import { cancelRawWasmJobsForPhoto } from "../../engine/rawWasmClient";
import { deleteRawOriginalFromIdb } from "./browserIdbCache";
import {
  extractGoogleDriveFileId,
  trashGoogleDriveFile,
} from "../googleDriveWebImport";
import {
  getValidGoogleAccessToken,
  invalidateGoogleAccessTokenInRam,
} from "../googleWebAuth";
import { BackendService, cloneRecord, generateUuid } from "./types";

export type BrowserPhotoMutationMethods = Pick<
  BackendService,
  | "updatePhotoMetadata"
  | "updatePhotoIptcBatch"
  | "updatePhotoEdits"
  | "syncPhotoEditsBatch"
  | "resetPhotoEdits"
  | "deletePhotoFromCatalog"
  | "restorePhotoToCatalog"
  | "trashPhotos"
  | "createVirtualCopy"
  | "shiftCaptureTimeBatch"
  | "stackPhotos"
  | "unstackPhotos"
  | "autoStackByCaptureTime"
>;

function cleanupSingletonStacks(catalog: PhotoRecord[]): void {
  const counts = new Map<string, number>();
  for (const photo of catalog) {
    if (photo.stackId) {
      counts.set(photo.stackId, (counts.get(photo.stackId) ?? 0) + 1);
    }
  }
  for (let i = 0; i < catalog.length; i++) {
    const sid = catalog[i].stackId;
    if (sid && (counts.get(sid) ?? 0) < 2) {
      catalog[i] = { ...catalog[i], stackId: null, stackOrder: 0 };
    }
  }
}

export function createBrowserPhotoMutationMethods(
  state: BrowserBackendState
): BrowserPhotoMutationMethods {
  const softDeleted = new Map<
    string,
    {
      photo: PhotoRecord;
      snapshots: typeof state.snapshots;
      collectionIds: string[];
    }
  >();

  return {
    async updatePhotoMetadata(
      photoId: string,
      patch: PhotoMetadataPatch
    ): Promise<PhotoRecord> {
      await state.ensureInitialized();
      const idx = state.catalog.findIndex((p) => p.id === photoId);
      if (idx === -1) throw new Error(`Photo not found: ${photoId}`);
      const current = state.catalog[idx];
      const next: PhotoRecord = {
        ...current,
        rating:
          patch.rating !== undefined
            ? Math.max(0, Math.min(5, Math.round(patch.rating)))
            : current.rating,
        flag: patch.flag !== undefined ? patch.flag : current.flag,
        colorLabel:
          patch.colorLabel !== undefined ? patch.colorLabel : current.colorLabel,
      };
      state.catalog[idx] = next;
      state.persist();
      return cloneRecord(next);
    },

    async updatePhotoIptcBatch(
      photoIds: string[],
      iptc: IptcMetadata
    ): Promise<PhotoRecord[]> {
      await state.ensureInitialized();
      if (!Array.isArray(photoIds) || photoIds.length === 0) return [];
      const cleanIptc = normalizeIptcMetadata(iptc);
      const idSet = new Set(photoIds.filter((id) => typeof id === "string" && id.length > 0));
      const updated: PhotoRecord[] = [];
      for (let i = 0; i < state.catalog.length; i++) {
        if (!idSet.has(state.catalog[i].id)) continue;
        const next: PhotoRecord = { ...state.catalog[i], iptc: { ...cleanIptc } };
        state.catalog[i] = next;
        updated.push(cloneRecord(next));
      }
      if (updated.length > 0) state.persist();
      return updated;
    },

    async updatePhotoEdits(
      photoId: string,
      edits: EditSettings
    ): Promise<PhotoRecord> {
      await state.ensureInitialized();
      const idx = state.catalog.findIndex((p) => p.id === photoId);
      if (idx === -1) throw new Error(`Photo not found: ${photoId}`);
      const next: PhotoRecord = {
        ...state.catalog[idx],
        edits: normalizeEditSettings(edits),
      };
      state.catalog[idx] = next;
      state.persist();
      return cloneRecord(next);
    },

    async syncPhotoEditsBatch(
      items: BatchEditUpdateItem[]
    ): Promise<BatchSyncEditsResult> {
      await state.ensureInitialized();
      if (!Array.isArray(items) || items.length === 0) {
        return { updatedCount: 0, photos: [] };
      }
      const indexById = new Map<string, number>();
      for (let i = 0; i < state.catalog.length; i++) {
        indexById.set(state.catalog[i].id, i);
      }
      const updatedById = new Map<string, PhotoRecord>();
      for (const item of items) {
        if (!item || typeof item.photoId !== "string") continue;
        const idx = indexById.get(item.photoId);
        if (idx === undefined) continue;
        const next: PhotoRecord = {
          ...state.catalog[idx],
          edits: normalizeEditSettings(item.edits),
        };
        state.catalog[idx] = next;
        updatedById.set(next.id, next);
      }
      if (updatedById.size > 0) state.persist();
      const photos = Array.from(updatedById.values(), cloneRecord);
      return { updatedCount: photos.length, photos };
    },

    async resetPhotoEdits(photoId: string): Promise<PhotoRecord> {
      await state.ensureInitialized();
      const idx = state.catalog.findIndex((p) => p.id === photoId);
      if (idx === -1) throw new Error(`Photo not found: ${photoId}`);
      const next: PhotoRecord = {
        ...state.catalog[idx],
        edits: createDefaultEditSettings(),
      };
      state.catalog[idx] = next;
      state.persist();
      return cloneRecord(next);
    },

    async deletePhotoFromCatalog(photoId: string): Promise<boolean> {
      await state.ensureInitialized();
      const idx = state.catalog.findIndex((p) => p.id === photoId);
      if (idx === -1) return false;
      const [removedPhoto] = state.catalog.splice(idx, 1);
      cancelRawWasmJobsForPhoto(photoId);
      cleanupSingletonStacks(state.catalog);

      const removedSnaps = state.snapshots.filter((s) => s.photoId === photoId);
      const prevSnapCount = state.snapshots.length;
      state.snapshots = state.snapshots.filter((s) => s.photoId !== photoId);
      if (state.snapshots.length !== prevSnapCount) state.persistSnapshots();

      const removedColIds: string[] = [];
      let colChanged = false;
      for (const colId of Object.keys(state.collectionPhotos)) {
        const filtered = state.collectionPhotos[colId].filter((id) => id !== photoId);
        if (filtered.length !== state.collectionPhotos[colId].length) {
          state.collectionPhotos[colId] = filtered;
          removedColIds.push(colId);
          colChanged = true;
        }
      }
      if (colChanged) state.persistCollections();

      softDeleted.set(photoId, {
        photo: cloneRecord(removedPhoto),
        snapshots: removedSnaps.map((s) => ({ ...s, edits: { ...s.edits } })),
        collectionIds: removedColIds,
      });

      state.persist();
      return true;
    },

    async restorePhotoToCatalog(photoId: string): Promise<PhotoRecord | null> {
      await state.ensureInitialized();
      const entry = softDeleted.get(photoId);
      if (!entry) return null;
      softDeleted.delete(photoId);
      if (!state.catalog.some((p) => p.id === photoId)) {
        state.catalog.unshift(cloneRecord(entry.photo));
      }
      if (entry.snapshots.length > 0) {
        state.snapshots.push(...entry.snapshots);
        state.persistSnapshots();
      }
      if (entry.collectionIds.length > 0) {
        for (const colId of entry.collectionIds) {
          const list = state.collectionPhotos[colId];
          if (list && !list.includes(photoId)) list.push(photoId);
        }
        state.persistCollections();
      }
      state.persist();
      return cloneRecord(entry.photo);
    },

    async trashPhotos(photoIds: string[]): Promise<TrashPhotosResult> {
      await state.ensureInitialized();
      const uniqueIds: string[] = [];
      const seen = new Set<string>();
      for (const id of photoIds) {
        if (typeof id === "string" && id.trim() && !seen.has(id)) {
          seen.add(id);
          uniqueIds.push(id);
          if (uniqueIds.length >= 5000) break;
        }
      }
      const idSet = new Set(uniqueIds);
      const trashedIds: string[] = [];
      const failed: TrashPhotoFailure[] = [];
      let freedBytes = 0;

      const hardRemoveLocalRecord = (photoId: string) => {
        const idx = state.catalog.findIndex((p) => p.id === photoId);
        const removed = idx >= 0 ? state.catalog[idx] : null;
        if (idx >= 0) state.catalog.splice(idx, 1);
        softDeleted.delete(photoId);
        cancelRawWasmJobsForPhoto(photoId);
        state.perceptualCache.delete(photoId);
        state.perceptualCache.delete(`master:${photoId}`);
        if (removed?.filePath?.trim()) {
          state.perceptualCache.delete(`file:${removed.filePath.trim()}`);
        }
        if (removed?.fileName) {
          state.perceptualCache.delete(`name:${removed.fileName.toLowerCase()}`);
        }
        void state.deleteImportedMediaAsync(photoId).catch(() => {});
        void deleteRawOriginalFromIdb(photoId).catch(() => {});
        state.snapshots = state.snapshots.filter((s) => s.photoId !== photoId);
        for (const colId of Object.keys(state.collectionPhotos)) {
          state.collectionPhotos[colId] = state.collectionPhotos[colId].filter((x) => x !== photoId);
        }
      };

      let authHalted = false;
      const trashedDriveIds = new Set<string>();

      for (const photoId of uniqueIds) {
        const photo = state.catalog.find((p) => p.id === photoId);
        if (!photo) {
          failed.push({ photoId, fileName: photoId, error: "Photo no longer in catalog" });
          continue;
        }

        // Sample demo photos: safe catalog removal only
        if (photo.filePath.startsWith("demo://")) {
          freedBytes += Math.max(0, Math.round(photo.fileSize || 0));
          hardRemoveLocalRecord(photoId);
          trashedIds.push(photoId);
          continue;
        }

        // Google Drive imported files: move to 30-day recoverable Google Drive Trash via PATCH
        const driveId = extractGoogleDriveFileId(photo);
        if (driveId) {
          if (authHalted) {
            failed.push({
              photoId,
              fileName: photo.fileName,
              error: "Google session expired — sign in again to trash remaining Drive files.",
            });
            continue;
          }
          // Virtual copy / shared backing guard
          const hasUnbatchedSibling = state.catalog.some(
            (other) =>
              other.id !== photo.id &&
              !idSet.has(other.id) &&
              (other.parentPhotoId === photo.id ||
                (photo.isVirtualCopy && photo.parentPhotoId === other.id) ||
                (other.sourceUid && other.sourceUid === photo.sourceUid))
          );
          if (hasUnbatchedSibling) {
            failed.push({
              photoId,
              fileName: photo.fileName,
              error: "Photo has active virtual copies; include or remove copies before trashing.",
            });
            continue;
          }
          const token = getValidGoogleAccessToken();
          if (!token) {
            authHalted = true;
            failed.push({
              photoId,
              fileName: photo.fileName,
              error: "Sign in to Google Drive with Trash permission to move Drive files to Trash.",
            });
            continue;
          }
          try {
            const firstTrash = !trashedDriveIds.has(driveId);
            if (firstTrash) {
              await trashGoogleDriveFile(driveId, token);
              trashedDriveIds.add(driveId);
              freedBytes += Math.max(0, Math.round(photo.fileSize || 0));
            }
            hardRemoveLocalRecord(photoId);
            trashedIds.push(photoId);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (/HTTP 401/i.test(msg)) {
              invalidateGoogleAccessTokenInRam("Google session expired", token);
              authHalted = true;
            }
            failed.push({ photoId, fileName: photo.fileName, error: msg });
          }
          continue;
        }

        // Browser-picked local files cannot be deleted from OS/Camera Roll due to browser sandboxing
        failed.push({
          photoId,
          fileName: photo.fileName,
          error:
            "Web browsers cannot delete local device files — copy the Trash checklist or use Google Drive / Desktop app.",
        });
      }

      if (trashedIds.length > 0) {
        cleanupSingletonStacks(state.catalog);
        state.persist();
        state.persistSnapshots();
        state.persistCollections();
      }
      return { trashedIds, failed, freedBytes };
    },

    async createVirtualCopy(
      photoId: string,
      copyName?: string | null
    ): Promise<PhotoRecord> {
      await state.ensureInitialized();
      const source = state.catalog.find((p) => p.id === photoId);
      if (!source) throw new Error(`Photo not found: ${photoId}`);
      const rootMasterId = source.parentPhotoId ?? source.id;
      const existingNames = new Set(
        state.catalog
          .filter((p) => p.isVirtualCopy && p.parentPhotoId === rootMasterId)
          .map((p) => (p.copyName ?? "").trim().toLowerCase())
      );
      let resolvedCopyName = copyName?.trim().slice(0, 64) ?? "";
      if (!resolvedCopyName) {
        let n = 1;
        while (existingNames.has(`copy ${n}`)) n++;
        resolvedCopyName = `Copy ${n}`;
      }
      const copy: PhotoRecord = {
        ...cloneRecord(source),
        id: generateUuid(),
        importedAt: new Date().toISOString(),
        isVirtualCopy: true,
        parentPhotoId: rootMasterId,
        copyName: resolvedCopyName,
        stackId: null,
        stackOrder: 0,
      };
      state.catalog.push(copy);
      state.persist();
      return cloneRecord(copy);
    },

    async shiftCaptureTimeBatch(
      input: ShiftCaptureTimeInput
    ): Promise<ShiftCaptureTimeResult> {
      await state.ensureInitialized();
      if (
        !input ||
        !Array.isArray(input.photoIds) ||
        input.photoIds.length === 0 ||
        typeof input.offsetSeconds !== "number" ||
        !Number.isFinite(input.offsetSeconds)
      ) {
        return { updatedCount: 0, photos: [] };
      }
      const offsetMs = Math.round(input.offsetSeconds) * 1000;
      const idSet = new Set(
        input.photoIds.filter((id) => typeof id === "string" && id.length > 0)
      );
      const updated: PhotoRecord[] = [];
      for (let i = 0; i < state.catalog.length; i++) {
        const photo = state.catalog[i];
        if (!idSet.has(photo.id)) continue;
        const baseIso = photo.capturedAt ?? photo.importedAt;
        let baseMs = Date.parse(baseIso);
        if (Number.isNaN(baseMs)) baseMs = Date.parse(photo.importedAt);
        if (Number.isNaN(baseMs)) continue;
        const next: PhotoRecord = {
          ...photo,
          capturedAt: new Date(baseMs + offsetMs).toISOString(),
        };
        state.catalog[i] = next;
        updated.push(cloneRecord(next));
      }
      if (updated.length > 0) state.persist();
      return { updatedCount: updated.length, photos: updated };
    },

    async stackPhotos(photoIds: string[]): Promise<StackOperationResult> {
      await state.ensureInitialized();
      if (!Array.isArray(photoIds) || photoIds.length < 2) {
        return { stackId: "", count: 0, photos: [] };
      }
      const indexById = new Map<string, number>();
      for (let i = 0; i < state.catalog.length; i++) {
        indexById.set(state.catalog[i].id, i);
      }
      const seen = new Set<string>();
      const validIds: string[] = [];
      for (const id of photoIds) {
        if (typeof id !== "string" || seen.has(id) || !indexById.has(id)) continue;
        seen.add(id);
        validIds.push(id);
      }
      if (validIds.length < 2) {
        return { stackId: "", count: 0, photos: [] };
      }
      const stackId = generateUuid();
      const photos: PhotoRecord[] = [];
      for (let order = 0; order < validIds.length; order++) {
        const idx = indexById.get(validIds[order])!;
        const next: PhotoRecord = {
          ...state.catalog[idx],
          stackId,
          stackOrder: order,
        };
        state.catalog[idx] = next;
        photos.push(cloneRecord(next));
      }
      cleanupSingletonStacks(state.catalog);
      state.persist();
      return { stackId, count: photos.length, photos };
    },

    async unstackPhotos(stackId: string): Promise<StackOperationResult> {
      await state.ensureInitialized();
      const trimmed = typeof stackId === "string" ? stackId.trim() : "";
      if (!trimmed) return { stackId: "", count: 0, photos: [] };
      const updated: PhotoRecord[] = [];
      for (let i = 0; i < state.catalog.length; i++) {
        if (state.catalog[i].stackId !== trimmed) continue;
        const next: PhotoRecord = {
          ...state.catalog[i],
          stackId: null,
          stackOrder: 0,
        };
        state.catalog[i] = next;
        updated.push(cloneRecord(next));
      }
      if (updated.length > 0) state.persist();
      return { stackId: trimmed, count: updated.length, photos: updated };
    },

    async autoStackByCaptureTime(
      thresholdSeconds?: number | null
    ): Promise<AutoStackResult> {
      await state.ensureInitialized();
      const thresholdSec =
        typeof thresholdSeconds === "number" &&
        Number.isFinite(thresholdSeconds) &&
        thresholdSeconds > 0
          ? Math.max(1, Math.round(thresholdSeconds))
          : 3;
      const thresholdMs = thresholdSec * 1000;

      const candidates: Array<{ idx: number; ts: number; fileName: string; id: string }> = [];
      for (let i = 0; i < state.catalog.length; i++) {
        const photo = state.catalog[i];
        if (photo.stackId || !photo.capturedAt) continue;
        const ts = Date.parse(photo.capturedAt);
        if (Number.isNaN(ts)) continue;
        candidates.push({ idx: i, ts, fileName: photo.fileName, id: photo.id });
      }
      candidates.sort((a, b) =>
        a.ts !== b.ts
          ? a.ts - b.ts
          : a.fileName !== b.fileName
            ? a.fileName.localeCompare(b.fileName)
            : a.id.localeCompare(b.id)
      );

      let stacksCreated = 0;
      let photosStacked = 0;
      const stackedPhotos: PhotoRecord[] = [];

      let runStart = 0;
      while (runStart < candidates.length) {
        let runEnd = runStart + 1;
        while (
          runEnd < candidates.length &&
          candidates[runEnd].ts - candidates[runEnd - 1].ts <= thresholdMs
        ) {
          runEnd++;
        }
        if (runEnd - runStart >= 2) {
          const stackId = generateUuid();
          stacksCreated += 1;
          for (let order = 0; order < runEnd - runStart; order++) {
            const c = candidates[runStart + order];
            const next: PhotoRecord = {
              ...state.catalog[c.idx],
              stackId,
              stackOrder: order,
            };
            state.catalog[c.idx] = next;
            stackedPhotos.push(cloneRecord(next));
            photosStacked += 1;
          }
        }
        runStart = runEnd;
      }

      if (stacksCreated > 0) state.persist();
      return { stacksCreated, photosStacked, photos: stackedPhotos };
    },
  };
}
