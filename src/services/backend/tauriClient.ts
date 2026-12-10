import {
  BatchEditUpdateItem,
  BatchSyncEditsResult,
  CreatePresetInput,
  CreateSnapshotInput,
  EditSettings,
  ExportFormat,
  ImageDataResponse,
  ImportFolderResult,
  IptcMetadata,
  ListPhotosFilter,
  PhotoMetadataPatch,
  PhotoRecord,
  PresetRecord,
  SnapshotRecord,
  normalizeEditSettings,
  normalizeIptcMetadata,
} from "../../types/darkknight";
import type {
  DriveCacheEvictResult,
  DriveCacheStats,
  DriveSyncProgressEvent,
  DriveSyncResult,
  DriveTrashResult,
  FullResRegionResponse,
  GoogleOAuthClientImportResult,
} from "../../types/ipc";
import { applyFilterAndSort } from "./browserCatalog";
import { createTauriCloudMethods } from "./cloudMethods";
import { createTauriClientStudioMethods } from "./tauriClientStudio";
import {
  isAndroidNativeRuntime,
  pickAndroidFolder,
  requestTrashAndroidPhotos,
} from "../androidNativeBridge";
import {
  BackendService,
  BrowserBackendOptions,
  TauriImageDataResponse,
  TrashPhotosOptions,
  clonePreset,
  cloneRecord,
  cloneSnapshot,
  detectTauriRuntime,
  isDemoPhotoId,
} from "./types";

/**
 * Resolves a Tauri desktop `ImageDataResponse` to stream directly from disk via
 * `convertFileSrc(cachePath)` (`asset://`) when `cachePath` is populated — even
 * when `response.dataUrl` is omitted (`""`) on the S8.5 Base64-omitted fast path!
 * Gracefully falls back to `response.dataUrl` when `cachePath` is absent or fails.
 */
export async function resolveDesktopImageResponse(
  response: TauriImageDataResponse,
  convertFn?: (filePath: string) => string
): Promise<ImageDataResponse> {
  const rawPath =
    typeof response.cachePath === "string" ? response.cachePath.trim() : "";
  if (rawPath.length > 0) {
    try {
      const converter =
        convertFn ?? (await import("@tauri-apps/api/core")).convertFileSrc;
      const assetUrl = converter(rawPath);
      const cleanAssetUrl = typeof assetUrl === "string" ? assetUrl.trim() : "";
      if (cleanAssetUrl.length > 0) {
        return { ...response, dataUrl: cleanAssetUrl };
      }
    } catch {
      // Gracefully fall back to response.dataUrl
    }
  }
  const fallbackUrl =
    typeof response.dataUrl === "string" ? response.dataUrl.trim() : "";
  return { ...response, dataUrl: fallbackUrl };
}

/**
 * Registers a Tauri desktop listener for the `"dk://flush-before-close"` window
 * close handshake event. Executes `flushFn` to persist pending debounced edits
 * and acknowledges readiness via `invoke("confirm_close_ready")`.
 */
export async function registerCloseFlushListener(
  flushFn: () => void | Promise<void>
): Promise<() => void> {
  if (!detectTauriRuntime()) return () => {};
  try {
    const [{ listen }, { invoke }] = await Promise.all([
      import("@tauri-apps/api/event"),
      import("@tauri-apps/api/core"),
    ]);
    return await listen("dk://flush-before-close", async () => {
      try {
        await Promise.resolve(flushFn());
      } finally {
        try {
          await invoke("confirm_close_ready");
        } catch {
          // Ignore if backend already proceeded past safety timeout
        }
      }
    });
  } catch {
    return () => {};
  }
}

let lastImportFolderPickAt = 0;

export function wasImportFolderPickedRecently(withinMs = 5_000): boolean {
  return Date.now() - lastImportFolderPickAt < withinMs;
}

async function invokeTauriCommand<T>(
  cmd: string,
  args?: Record<string, unknown>
): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<T>(cmd, args);
}

/** Pushes a freshly obtained Google OAuth access token into Rust session state. */
export async function setGoogleSessionToken(params: {
  accessToken: string;
  expiresInSec?: number;
}): Promise<void> {
  await invokeTauriCommand<void>("set_google_session_token", {
    accessToken: params.accessToken,
    expiresInSec: params.expiresInSec ?? 3600,
  });
}

/** Imports a Google Cloud OAuth `client_secret*.json` payload into Rust credentials storage. */
export async function importGoogleOAuthClientJson(
  jsonContent: string
): Promise<GoogleOAuthClientImportResult> {
  return invokeTauriCommand<GoogleOAuthClientImportResult>(
    "import_google_oauth_client_json",
    { jsonContent }
  );
}

/** Downloads full-detail original RAW/image files from a Google Drive folder (including YYYY-MM-DD subfolders). */
export async function syncGoogleDriveSource(params: {
  folderName: string;
  accessToken: string;
  maxFiles?: number;
  maxCacheBytes?: number;
}): Promise<DriveSyncResult> {
  return invokeTauriCommand<DriveSyncResult>("sync_google_drive_source", {
    folderName: params.folderName,
    accessToken: params.accessToken,
    maxFiles: params.maxFiles ?? null,
    maxCacheBytes: params.maxCacheBytes ?? null,
  });
}

/** Moves rejected Drive-backed photos (and RAW/JPEG twins) to 30-day recoverable Google Drive Trash. */
export async function trashGoogleDrivePhotos(params: {
  photoIds: string[];
  accessToken: string;
}): Promise<DriveTrashResult> {
  return invokeTauriCommand<DriveTrashResult>("trash_google_drive_photos", {
    photoIds: params.photoIds,
    accessToken: params.accessToken,
  });
}

/** Returns local offline RAW cache byte/file usage statistics. */
export async function getDriveCacheStats(): Promise<DriveCacheStats> {
  return invokeTauriCommand<DriveCacheStats>("get_drive_cache_stats");
}

/** Evicts evictable local cached copies (already delivered or rejected) down to `targetMaxBytes`. */
export async function evictDriveCache(
  targetMaxBytes: number
): Promise<DriveCacheEvictResult> {
  return invokeTauriCommand<DriveCacheEvictResult>("evict_drive_cache", {
    targetMaxBytes: Math.max(0, Math.floor(targetMaxBytes)),
  });
}

/** Subscribes to live `"dk://drive-sync-progress"` events emitted by Rust during Google Drive sync. */
export async function listenDriveSyncProgress(
  onProgress: (ev: DriveSyncProgressEvent) => void
): Promise<() => void> {
  if (!detectTauriRuntime()) return () => {};
  try {
    const { listen } = await import("@tauri-apps/api/event");
    return await listen<DriveSyncProgressEvent>("dk://drive-sync-progress", (event) => {
      if (event?.payload) onProgress(event.payload);
    });
  } catch {
    return () => {};
  }
}

export function createTauriClient(
  createBrowserFallback: (options?: BrowserBackendOptions) => BackendService
): BackendService {
  const demoFallback = createBrowserFallback({ autoSeed: false });
  const demoCopyIds = new Set<string>();
  const inFlightFolderImports = new Map<string, Promise<ImportFolderResult>>();
  let demoEnabled = false;

  const isDemoOrDemoCopy = (photoId: string): boolean =>
    demoEnabled && (isDemoPhotoId(photoId) || demoCopyIds.has(photoId));

  const invokeCmd = async <T>(
    cmd: string,
    args?: Record<string, unknown>
  ): Promise<T> => {
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<T>(cmd, args);
  };

  const studioMethods = createTauriClientStudioMethods({
    demoFallback,
    demoCopyIds,
    isDemoEnabled: () => demoEnabled,
    isDemoOrDemoCopy,
    invokeCmd,
  });

  return {
    ...studioMethods,

    isDesktopRuntime() {
      return true;
    },

    async importFolder(folderPath: string): Promise<ImportFolderResult> {
      const key = folderPath.trim();
      const existing = inFlightFolderImports.get(key);
      if (existing) return existing;
      const run = invokeCmd<ImportFolderResult>("import_folder", { folderPath })
        .then((res) => ({ ...res, photos: res.photos.map(cloneRecord) }))
        .finally(() => {
          inFlightFolderImports.delete(key);
        });
      inFlightFolderImports.set(key, run);
      return run;
    },

    async importBrowserFiles(
      files: File[] | FileList
    ): Promise<ImportFolderResult> {
      demoEnabled = true;
      const res = await demoFallback.importBrowserFiles(files);
      for (const p of res.photos) demoCopyIds.add(p.id);
      return res;
    },

    async listPhotos(filter?: ListPhotosFilter): Promise<PhotoRecord[]> {
      const diskPhotos = (
        await invokeCmd<PhotoRecord[]>("list_photos", { filter: filter ?? null })
      ).map(cloneRecord);
      if (!demoEnabled || filter?.collectionId || filter?.smartCollectionId) {
        return diskPhotos;
      }
      const demoPhotos = await demoFallback.listPhotos(filter);
      return applyFilterAndSort([...diskPhotos, ...demoPhotos], filter);
    },

    async getPhotoThumbnail(photoId: string): Promise<ImageDataResponse> {
      if (isDemoOrDemoCopy(photoId)) return demoFallback.getPhotoThumbnail(photoId);
      const res = await invokeCmd<TauriImageDataResponse>("get_photo_thumbnail", { photoId });
      return resolveDesktopImageResponse(res);
    },

    async getPhotoPreview(photoId: string): Promise<ImageDataResponse> {
      if (isDemoOrDemoCopy(photoId)) return demoFallback.getPhotoPreview(photoId);
      const res = await invokeCmd<TauriImageDataResponse>("get_photo_preview", { photoId });
      return resolveDesktopImageResponse(res);
    },

    async getPhotoFullResRegion(
      photoId: string,
      normX: number,
      normY: number,
      normW: number,
      normH: number,
      targetMaxEdge: number
    ): Promise<FullResRegionResponse> {
      if (isDemoOrDemoCopy(photoId)) {
        throw new Error("Full-resolution region decode is unavailable for synthetic demo photos");
      }
      const res = await invokeCmd<FullResRegionResponse>("get_photo_fullres_region", {
        photoId,
        normX,
        normY,
        normW,
        normH,
        targetMaxEdge: Math.max(64, Math.round(targetMaxEdge)),
      });
      const resolved = await resolveDesktopImageResponse({
        photoId: res.photoId,
        width: res.regionWidth,
        height: res.regionHeight,
        mimeType: res.mimeType,
        dataUrl: res.dataUrl,
        cachePath: res.cachePath,
      });
      return {
        ...res,
        dataUrl: resolved.dataUrl,
      };
    },

    async evictFullResDecodeCache(): Promise<void> {
      try {
        await invokeCmd<void>("evict_fullres_decode_cache");
      } catch {
        // Non-fatal if cache is already empty or command unavailable
      }
    },

    async updatePhotoMetadata(
      photoId: string,
      patch: PhotoMetadataPatch
    ): Promise<PhotoRecord> {
      if (isDemoOrDemoCopy(photoId)) {
        return demoFallback.updatePhotoMetadata(photoId, patch);
      }
      return cloneRecord(
        await invokeCmd<PhotoRecord>("update_photo_metadata", { photoId, patch })
      );
    },

    async updatePhotoIptcBatch(
      photoIds: string[],
      iptc: IptcMetadata
    ): Promise<PhotoRecord[]> {
      if (!Array.isArray(photoIds) || photoIds.length === 0) return [];
      const cleanIptc = normalizeIptcMetadata(iptc);
      const demoIds = photoIds.filter((id) => isDemoOrDemoCopy(id));
      const diskIds = photoIds.filter((id) => !isDemoOrDemoCopy(id));
      const updated: PhotoRecord[] = [];
      if (diskIds.length > 0) {
        const res = await invokeCmd<PhotoRecord[]>("update_photo_iptc_batch", {
          photoIds: diskIds,
          iptc: cleanIptc,
        });
        updated.push(...res.map(cloneRecord));
      }
      if (demoIds.length > 0) {
        updated.push(...(await demoFallback.updatePhotoIptcBatch(demoIds, cleanIptc)));
      }
      return updated;
    },

    async updatePhotoEdits(photoId: string, edits: EditSettings): Promise<PhotoRecord> {
      const clamped = normalizeEditSettings(edits);
      if (isDemoOrDemoCopy(photoId)) {
        return demoFallback.updatePhotoEdits(photoId, clamped);
      }
      return cloneRecord(
        await invokeCmd<PhotoRecord>("update_photo_edits", { photoId, edits: clamped })
      );
    },

    async syncPhotoEditsBatch(
      items: BatchEditUpdateItem[]
    ): Promise<BatchSyncEditsResult> {
      if (!Array.isArray(items) || items.length === 0) {
        return { updatedCount: 0, photos: [] };
      }
      const demoItems: BatchEditUpdateItem[] = [];
      const diskItems: BatchEditUpdateItem[] = [];
      for (const item of items) {
        const sanitized: BatchEditUpdateItem = {
          photoId: item.photoId,
          edits: normalizeEditSettings(item.edits),
        };
        if (isDemoOrDemoCopy(item.photoId)) demoItems.push(sanitized);
        else diskItems.push(sanitized);
      }
      let updatedCount = 0;
      const photos: PhotoRecord[] = [];
      if (diskItems.length > 0) {
        const res = await invokeCmd<BatchSyncEditsResult>("sync_photo_edits_batch", {
          items: diskItems,
        });
        updatedCount += res.updatedCount;
        photos.push(...res.photos.map(cloneRecord));
      }
      if (demoItems.length > 0) {
        const res = await demoFallback.syncPhotoEditsBatch(demoItems);
        updatedCount += res.updatedCount;
        photos.push(...res.photos.map(cloneRecord));
      }
      return { updatedCount, photos };
    },

    async resetPhotoEdits(photoId: string): Promise<PhotoRecord> {
      if (isDemoOrDemoCopy(photoId)) return demoFallback.resetPhotoEdits(photoId);
      return cloneRecord(
        await invokeCmd<PhotoRecord>("reset_photo_edits", { photoId })
      );
    },

    async deletePhotoFromCatalog(photoId: string): Promise<boolean> {
      if (isDemoOrDemoCopy(photoId)) {
        demoCopyIds.delete(photoId);
        return demoFallback.deletePhotoFromCatalog(photoId);
      }
      return invokeCmd<boolean>("delete_photo_from_catalog", { photoId });
    },

    async restorePhotoToCatalog(photoId: string): Promise<PhotoRecord | null> {
      if (isDemoOrDemoCopy(photoId)) {
        return demoFallback.restorePhotoToCatalog?.(photoId) ?? null;
      }
      const restored = await invokeCmd<PhotoRecord | null>("restore_photo_to_catalog", { photoId });
      return restored ? cloneRecord(restored) : null;
    },

    async trashPhotos(
      photoIds: string[],
      options?: TrashPhotosOptions
    ): Promise<import("../../types/ipc").TrashPhotosResult> {
      if (!Array.isArray(photoIds) || photoIds.length === 0) {
        return { trashedIds: [], failed: [], freedBytes: 0 };
      }
      const fallbackIds: string[] = [];
      const diskIds: string[] = [];
      for (const id of photoIds) {
        if (typeof id !== "string" || !id.trim()) continue;
        if (isDemoOrDemoCopy(id)) fallbackIds.push(id);
        else diskIds.push(id);
      }
      const trashedIds: string[] = [];
      const failed: import("../../types/ipc").TrashPhotoFailure[] = [];
      let freedBytes = 0;
      const total = diskIds.length + fallbackIds.length;

      if (diskIds.length > 0) {
        if (isAndroidNativeRuntime()) {
          const allCatalog = await invokeCmd<PhotoRecord[]>("list_photos", { filter: null });
          const byId = new Map(allCatalog.map((p) => [p.id, p]));
          const idByPath = new Map<string, string[]>();
          const paths: string[] = [];
          for (const id of diskIds) {
            const p = byId.get(id);
            if (!p) {
              failed.push({ photoId: id, fileName: id, error: "Photo not found in catalog" });
              continue;
            }
            if (!idByPath.has(p.filePath)) {
              idByPath.set(p.filePath, []);
              paths.push(p.filePath);
            }
            idByPath.get(p.filePath)!.push(id);
          }
          if (paths.length > 0) {
            const androidRes = await requestTrashAndroidPhotos(paths);
            if (!androidRes.cancelled && androidRes.trashedPaths.length > 0) {
              const confirmedIds: string[] = [];
              for (const tp of androidRes.trashedPaths) {
                const ids = idByPath.get(tp);
                if (ids) confirmedIds.push(...ids);
              }
              if (confirmedIds.length > 0) {
                const fin = await invokeCmd<import("../../types/ipc").TrashPhotosResult>(
                  "finalize_external_trash",
                  { photoIds: confirmedIds }
                );
                trashedIds.push(...fin.trashedIds);
                failed.push(...fin.failed);
                freedBytes += fin.freedBytes;
              }
            }
            for (const fp of androidRes.failedPaths) {
              for (const id of idByPath.get(fp) ?? []) {
                const rec = byId.get(id);
                failed.push({
                  photoId: id,
                  fileName: rec?.fileName ?? id,
                  error: "Could not move item to Android Trash",
                });
              }
            }
          }
          options?.onProgress?.(diskIds.length, total);
        } else {
          const res = await invokeCmd<import("../../types/ipc").TrashPhotosResult>(
            "trash_photos_from_disk",
            { photoIds: diskIds }
          );
          trashedIds.push(...res.trashedIds);
          failed.push(...res.failed);
          freedBytes += res.freedBytes;
          options?.onProgress?.(diskIds.length, total);
        }
      }
      if (fallbackIds.length > 0 && demoFallback.trashPhotos) {
        const fallbackOpts: TrashPhotosOptions | undefined = options?.onProgress
          ? {
              onProgress: (done) =>
                options.onProgress?.(diskIds.length + done, total),
            }
          : options;
        const res = await demoFallback.trashPhotos(fallbackIds, fallbackOpts);
        for (const id of res.trashedIds) demoCopyIds.delete(id);
        trashedIds.push(...res.trashedIds);
        failed.push(...res.failed);
        freedBytes += res.freedBytes;
      }
      return { trashedIds, failed, freedBytes };
    },

    async pickImportFolder(): Promise<string | null> {
      if (isAndroidNativeRuntime()) {
        const picked = await pickAndroidFolder();
        if (!picked.cancelled && picked.importsDir) {
          lastImportFolderPickAt = Date.now();
          return picked.importsDir;
        }
        return null;
      }
      const { open } = await import("@tauri-apps/plugin-dialog");
      const selected = await open({
        directory: true,
        multiple: false,
        title: "Import Photo Folder",
      });
      if (typeof selected === "string" && selected.length > 0) {
        lastImportFolderPickAt = Date.now();
        return selected;
      }
      return null;
    },

    async pickExportPath(
      defaultFileName: string,
      format: ExportFormat
    ): Promise<string | null> {
      if (isAndroidNativeRuntime()) {
        const ext = format === "png" ? "png" : format === "webp" ? "webp" : format === "avif" || format === "hdrAvif" ? "avif" : format === "tiff16" || format === "tiff32f" ? "tif" : "jpg";
        const base = defaultFileName.replace(/\.[^.]+$/, "");
        return `Pictures/DarkKnight/${base}_edited.${ext}`;
      }
      const { save } = await import("@tauri-apps/plugin-dialog");
      const meta: Record<ExportFormat, { ext: string; name: string; exts: string[] }> = {
        jpeg: { ext: "jpg", name: "JPEG Image", exts: ["jpg", "jpeg"] },
        ultraHdrJpeg: { ext: "jpg", name: "Ultra HDR Gain-Map JPEG", exts: ["jpg", "jpeg"] },
        png: { ext: "png", name: "PNG Image", exts: ["png"] },
        webp: { ext: "webp", name: "WebP Image", exts: ["webp"] },
        avif: { ext: "avif", name: "AVIF Image", exts: ["avif"] },
        hdrAvif: { ext: "avif", name: "10-Bit HDR AVIF Image", exts: ["avif"] },
        tiff16: { ext: "tif", name: "16-Bit TIFF Image", exts: ["tif", "tiff"] },
        tiff32f: { ext: "tif", name: "32-Bit Float HDR TIFF", exts: ["tif", "tiff"] },
      };
      const entry = meta[format] ?? meta.jpeg;
      const base = defaultFileName.replace(/\.[^.]+$/, "");
      const chosen = await save({
        title: "Export Edited Photo",
        defaultPath: `${base}_edited.${entry.ext}`,
        filters: [{ name: entry.name, extensions: entry.exts }],
      });
      return typeof chosen === "string" && chosen.length > 0 ? chosen : null;
    },

    async pickExportDirectory(): Promise<string | null> {
      if (isAndroidNativeRuntime()) {
        return "Pictures/DarkKnight";
      }
      const { open } = await import("@tauri-apps/plugin-dialog");
      const selected = await open({
        directory: true,
        multiple: false,
        title: "Select Export Folder",
      });
      return typeof selected === "string" && selected.length > 0 ? selected : null;
    },

    async loadDemoGallery(): Promise<ImportFolderResult> {
      demoEnabled = true;
      return demoFallback.loadDemoGallery();
    },

    async listPresets(): Promise<PresetRecord[]> {
      return (await invokeCmd<PresetRecord[]>("list_presets", {})).map(clonePreset);
    },

    async createPreset(input: CreatePresetInput): Promise<PresetRecord> {
      const created = await invokeCmd<PresetRecord>("create_preset", {
        input: { ...input, edits: normalizeEditSettings(input.edits) },
      });
      return clonePreset(created);
    },

    async deletePreset(presetId: string): Promise<boolean> {
      return invokeCmd<boolean>("delete_preset", { presetId });
    },

    async listSnapshots(photoId: string): Promise<SnapshotRecord[]> {
      if (isDemoOrDemoCopy(photoId)) return demoFallback.listSnapshots(photoId);
      return (await invokeCmd<SnapshotRecord[]>("list_snapshots", { photoId })).map(cloneSnapshot);
    },

    async createSnapshot(input: CreateSnapshotInput): Promise<SnapshotRecord> {
      const sanitized: CreateSnapshotInput = {
        ...input,
        edits: normalizeEditSettings(input.edits),
      };
      if (isDemoOrDemoCopy(input.photoId)) {
        return demoFallback.createSnapshot(sanitized);
      }
      return cloneSnapshot(
        await invokeCmd<SnapshotRecord>("create_snapshot", { input: sanitized })
      );
    },

    async deleteSnapshot(snapshotId: string): Promise<boolean> {
      if (demoEnabled && (await demoFallback.deleteSnapshot(snapshotId))) return true;
      return invokeCmd<boolean>("delete_snapshot", { snapshotId });
    },

    async createVirtualCopy(
      photoId: string,
      copyName?: string | null
    ): Promise<PhotoRecord> {
      if (isDemoOrDemoCopy(photoId)) {
        const created = await demoFallback.createVirtualCopy(photoId, copyName);
        demoCopyIds.add(created.id);
        return created;
      }
      return cloneRecord(
        await invokeCmd<PhotoRecord>("create_virtual_copy", {
          photoId,
          copyName: copyName ?? null,
        })
      );
    },

    async mergeHdrBracket(
      photoIds: string[],
      align?: boolean
    ): Promise<PhotoRecord> {
      const allDemo =
        demoEnabled &&
        photoIds.length > 0 &&
        photoIds.every((id) => isDemoOrDemoCopy(id));
      if (allDemo) {
        const created = await demoFallback.mergeHdrBracket(photoIds, align);
        demoCopyIds.add(created.id);
        return created;
      }
      return cloneRecord(
        await invokeCmd<PhotoRecord>("merge_hdr_bracket", {
          photoIds,
          align: align ?? null,
        })
      );
    },

    async getBackgroundCacheStatus() {
      return invokeCmd<import("../../types/ipc").BackgroundCacheStatus>(
        "get_background_cache_status"
      );
    },
    ...createTauriCloudMethods(invokeCmd),
  };
}
