import {
  CollectionRecord,
  ExportPresetRecord,
  PhotoRecord,
  PresetRecord,
  SmartCollectionRecord,
  SnapshotRecord,
} from "../../types/darkknight";
import type { RotationPerceptualFingerprint } from "../../engine/perceptualHash";
import { isJsdomEnv } from "../../engine/previewImageCache";
import {
  StoredCollectionRecord,
  safeReadJson,
  safeSetItem,
  safeWriteJson,
} from "../../store/storageGuard";
import {
  ImportedMediaCacheStats,
  ImportedMediaEntry,
  MAX_IMPORTED_MEDIA_RAM_ENTRIES,
  createImportedMediaLru,
  deleteImportedMediaFromIdb,
  getImportedMediaCacheStats as getGlobalImportedMediaCacheStats,
  loadImportedMediaByIdFromIdb,
  saveImportedMediaToIdb,
  setActiveImportedMediaRamCounter,
} from "./browserCr3Import";
import { pruneOrphanedIdbMedia } from "./browserIdbCache";
export {
  MAX_IMPORTED_MEDIA_RAM_ENTRIES,
  getImportedMediaCacheStats,
} from "./browserCr3Import";
export type { ImportedMediaCacheStats } from "./browserCr3Import";
import {
  BrowserBackendOptions,
  STORAGE_CATALOG_KEY,
  STORAGE_COLLECTIONS_KEY,
  STORAGE_COLLECTION_PHOTOS_KEY,
  STORAGE_EXPORT_PRESETS_KEY,
  STORAGE_IMPORTED_MEDIA_KEY,
  STORAGE_PRESETS_KEY,
  STORAGE_SEEDED_KEY,
  STORAGE_SMART_COLLECTIONS_KEY,
  STORAGE_SNAPSHOTS_KEY,
  STORAGE_XMP_CACHE_KEY,
  loadDemoGalleryModule,
} from "./types";
import {
  buildAllSmartCollections,
  buildCollectionRecord,
  isStorageAlreadySeeded,
  loadStoredCatalog,
  loadStoredCollectionPhotos,
  loadStoredCollections,
  loadStoredExportPresets,
  loadStoredSmartCollections,
  loadStoredSnapshots,
  loadStoredUserPresets,
  loadStoredXmpCache,
} from "./browserStateCatalogHelpers";

const MAX_LOCALSTORAGE_FALLBACK_MEDIA_BYTES = 65_536;

function getPerPhotoMediaStorageKey(photoId: string): string {
  return `${STORAGE_IMPORTED_MEDIA_KEY}:${photoId}`;
}

function parseStoredImportedMediaEntry(raw: unknown): ImportedMediaEntry | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.previewDataUrl !== "string" ||
    typeof obj.thumbnailDataUrl !== "string"
  ) {
    return null;
  }
  return {
    previewDataUrl: obj.previewDataUrl,
    thumbnailDataUrl: obj.thumbnailDataUrl,
    width:
      typeof obj.width === "number" && Number.isFinite(obj.width)
        ? obj.width
        : 1200,
    height:
      typeof obj.height === "number" && Number.isFinite(obj.height)
        ? obj.height
        : 800,
    mimeType: typeof obj.mimeType === "string" ? obj.mimeType : "image/jpeg",
  };
}

export interface BrowserBackendState {
  storage: Storage | null;
  writeOpts: { onQuotaExceeded: NonNullable<BrowserBackendOptions["onQuotaExceeded"]> } | undefined;
  catalog: PhotoRecord[];
  userPresets: PresetRecord[];
  snapshots: SnapshotRecord[];
  collections: StoredCollectionRecord[];
  collectionPhotos: Record<string, string[]>;
  userSmartCollections: SmartCollectionRecord[];
  userExportPresets: ExportPresetRecord[];
  xmpCache: Record<string, string>;
  /** Session-persistent rotation-tolerant perceptual fingerprint cache keyed by sourceKey. */
  perceptualCache: Map<
    string,
    { hash: bigint; fingerprint: RotationPerceptualFingerprint }
  >;
  /** Bounded in-memory LRU cache (`<= 8` entries) backed by lazy on-demand IndexedDB/storage reads. */
  importedMedia: Record<string, ImportedMediaEntry>;
  setImportedMedia(photoId: string, entry: ImportedMediaEntry): Promise<void>;
  getImportedMediaAsync(photoId: string): Promise<ImportedMediaEntry | null>;
  deleteImportedMediaAsync(photoId: string): Promise<void>;
  getImportedMediaCacheStats(): ImportedMediaCacheStats;
  persist(): void;
  flushCatalogPersistNow(): void;
  persistPresets(): void;
  persistSnapshots(): void;
  persistCollections(): void;
  persistSmartCollections(): void;
  persistXmpCache(): void;
  persistExportPresets(): void;
  persistImportedMedia(): void;
  markSeeded(): void;
  getAllSmartCollections(): SmartCollectionRecord[];
  toCollectionRecord(col: StoredCollectionRecord): CollectionRecord;
  ensureInitialized(): Promise<void>;
}

export function createBrowserBackendState(
  options?: BrowserBackendOptions
): BrowserBackendState {
  const storage =
    options?.storage !== undefined
      ? options.storage
      : typeof window !== "undefined"
        ? window.localStorage
        : null;
  const autoSeed = options?.autoSeed ?? true;
  const writeOpts = options?.onQuotaExceeded
    ? { onQuotaExceeded: options.onQuotaExceeded }
    : undefined;

  let initialized = false;
  let initPromise: Promise<void> | null = null;
  let persistTimer: number | null = null;
  let persistIdleId: number | null = null;
  let persistDirty = false;
  const importedMediaLru = createImportedMediaLru(MAX_IMPORTED_MEDIA_RAM_ENTRIES);
  const inFlightMediaWrites = new Set<string>();
  setActiveImportedMediaRamCounter(() => importedMediaLru.size());

  const cancelScheduledCatalogPersist = (): void => {
    if (typeof window === "undefined") return;
    if (persistTimer !== null) {
      window.clearTimeout(persistTimer);
      persistTimer = null;
    }
    if (persistIdleId !== null) {
      const w = window as Window & { cancelIdleCallback?: (id: number) => void };
      w.cancelIdleCallback?.(persistIdleId);
      persistIdleId = null;
    }
  };

  const flushCatalogPersistNow = (): void => {
    cancelScheduledCatalogPersist();
    if (!persistDirty) return;
    persistDirty = false;
    safeWriteJson(storage, STORAGE_CATALOG_KEY, state.catalog, writeOpts);
  };

  if (typeof window !== "undefined" && !isJsdomEnv()) {
    const onLifecycleFlush = () => flushCatalogPersistNow();
    window.addEventListener("pagehide", onLifecycleFlush);
    window.addEventListener("beforeunload", onLifecycleFlush);
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", () => {
        if (document.hidden) flushCatalogPersistNow();
      });
    }
  }

  const persistSingleMediaEntryToStorage = (
    photoId: string,
    entry: ImportedMediaEntry
  ): void => {
    if (!storage) return;
    // Never write multi-MB base64 payloads into localStorage: persist in IndexedDB
    // in real browsers, and only fall back to localStorage when IndexedDB is absent
    // (e.g. jsdom unit tests) AND the serialized payload is < 64 KiB.
    if (typeof indexedDB !== "undefined") return;
    try {
      const serialized = JSON.stringify(entry);
      if (serialized.length >= MAX_LOCALSTORAGE_FALLBACK_MEDIA_BYTES) return;
      safeSetItem(
        storage,
        getPerPhotoMediaStorageKey(photoId),
        serialized,
        writeOpts
      );
    } catch {
      // Ignore serialization errors
    }
  };

  const readSingleMediaEntryFromStorage = (
    photoId: string
  ): ImportedMediaEntry | null => {
    if (!storage) return null;
    const perPhoto = safeReadJson<unknown>(
      storage,
      getPerPhotoMediaStorageKey(photoId),
      (v): v is unknown => typeof v === "object" && v !== null && !Array.isArray(v),
      null,
      { quarantineOnCorrupt: true }
    );
    if (perPhoto.found) {
      const parsed = parseStoredImportedMediaEntry(perPhoto.value);
      if (parsed) return parsed;
    }
    return null;
  };

  const state: BrowserBackendState = {
    storage,
    writeOpts,
    catalog: [],
    userPresets: [],
    snapshots: [],
    collections: [],
    collectionPhotos: {},
    userSmartCollections: [],
    userExportPresets: [],
    xmpCache: {},
    perceptualCache: new Map(),
    importedMedia: importedMediaLru.proxy,

    async setImportedMedia(
      photoId: string,
      entry: ImportedMediaEntry
    ): Promise<void> {
      inFlightMediaWrites.add(photoId);
      try {
        setActiveImportedMediaRamCounter(() => importedMediaLru.size());
        importedMediaLru.set(photoId, entry);
        persistSingleMediaEntryToStorage(photoId, entry);
        await saveImportedMediaToIdb(photoId, entry, writeOpts?.onQuotaExceeded);
      } finally {
        inFlightMediaWrites.delete(photoId);
      }
    },

    async getImportedMediaAsync(
      photoId: string
    ): Promise<ImportedMediaEntry | null> {
      setActiveImportedMediaRamCounter(() => importedMediaLru.size());
      const cached = importedMediaLru.get(photoId);
      if (cached) return cached;

      const fromIdb = await loadImportedMediaByIdFromIdb(photoId);
      if (fromIdb) {
        importedMediaLru.set(photoId, fromIdb);
        return fromIdb;
      }

      const fromStorage = readSingleMediaEntryFromStorage(photoId);
      if (fromStorage) {
        importedMediaLru.set(photoId, fromStorage);
        return fromStorage;
      }

      return null;
    },

    async deleteImportedMediaAsync(photoId: string): Promise<void> {
      setActiveImportedMediaRamCounter(() => importedMediaLru.size());
      importedMediaLru.delete(photoId);
      if (storage) {
        try {
          storage.removeItem(getPerPhotoMediaStorageKey(photoId));
        } catch {
          // Ignore storage removal errors
        }
      }
      await deleteImportedMediaFromIdb(photoId);
    },

    getImportedMediaCacheStats(): ImportedMediaCacheStats {
      return {
        ramEntries: importedMediaLru.size(),
        maxRamEntries: MAX_IMPORTED_MEDIA_RAM_ENTRIES,
        idbQuotaExceeded: getGlobalImportedMediaCacheStats().idbQuotaExceeded,
      };
    },

    persist() {
      // In real browsers with 300+ photos (~1 MB catalog JSON), coalesce rapid swipe/Auto-Polish
      // writes into one deferred idle localStorage write so main-thread panning/swiping stays 60fps.
      if (typeof window !== "undefined" && !isJsdomEnv()) {
        persistDirty = true;
        cancelScheduledCatalogPersist();
        persistTimer = window.setTimeout(() => {
          persistTimer = null;
          const w = window as Window & {
            requestIdleCallback?: (cb: () => void, opts?: { timeout?: number }) => number;
          };
          if (typeof w.requestIdleCallback === "function") {
            persistIdleId = w.requestIdleCallback(
              () => {
                persistIdleId = null;
                flushCatalogPersistNow();
              },
              { timeout: 1000 }
            );
          } else {
            flushCatalogPersistNow();
          }
        }, 350);
        return;
      }
      safeWriteJson(storage, STORAGE_CATALOG_KEY, state.catalog, writeOpts);
    },
    flushCatalogPersistNow() {
      flushCatalogPersistNow();
    },
    persistPresets() {
      safeWriteJson(storage, STORAGE_PRESETS_KEY, state.userPresets, writeOpts);
    },
    persistSnapshots() {
      safeWriteJson(storage, STORAGE_SNAPSHOTS_KEY, state.snapshots, writeOpts);
    },
    persistCollections() {
      safeWriteJson(storage, STORAGE_COLLECTIONS_KEY, state.collections, writeOpts);
      safeWriteJson(
        storage,
        STORAGE_COLLECTION_PHOTOS_KEY,
        state.collectionPhotos,
        writeOpts
      );
    },
    persistSmartCollections() {
      safeWriteJson(
        storage,
        STORAGE_SMART_COLLECTIONS_KEY,
        state.userSmartCollections,
        writeOpts
      );
    },
    persistXmpCache() {
      safeWriteJson(storage, STORAGE_XMP_CACHE_KEY, state.xmpCache, writeOpts);
    },
    persistExportPresets() {
      safeWriteJson(
        storage,
        STORAGE_EXPORT_PRESETS_KEY,
        state.userExportPresets,
        writeOpts
      );
    },
    persistImportedMedia() {
      // Persist only per-photo entries currently resident in the bounded RAM LRU
      // without ever clobbering evicted keys or dumping the entire IDB table.
      for (const [id, entry] of importedMediaLru.entries()) {
        persistSingleMediaEntryToStorage(id, entry);
      }
    },
    markSeeded() {
      safeSetItem(storage, STORAGE_SEEDED_KEY, "true", writeOpts);
    },

    getAllSmartCollections(): SmartCollectionRecord[] {
      return buildAllSmartCollections(state.catalog, state.userSmartCollections);
    },

    toCollectionRecord(col: StoredCollectionRecord): CollectionRecord {
      return buildCollectionRecord(col, state.catalog, state.collectionPhotos);
    },

    ensureInitialized(): Promise<void> {
      if (initialized) return Promise.resolve();
      if (!initPromise) {
        initPromise = runInitialize()
          .then(() => {
            initialized = true;
          })
          .catch((err) => {
            initPromise = null;
            throw err;
          });
      }
      return initPromise;
    },
  };

  async function runInitialize(): Promise<void> {
    let loadedFromStorage = false;
    let catalogRecovered = false;

    if (storage) {
      const catalogLoad = loadStoredCatalog(storage);
      if (catalogLoad.catalog !== null) {
        // Auto-deduplicate any pre-existing duplicate imports (keeps picked/edited copy, drops clones)
        const kept: PhotoRecord[] = [];
        const byKey = new Map<string, number>();
        const scorePhoto = (p: PhotoRecord) =>
          (p.flag === "pick" ? 4 : p.flag === "reject" ? 2 : 0) +
          (p.sourceUid ? 2 : 0) +
          (!p.remoteRawPending ? 1 : 0);
        let dedupedAny = false;
        for (const p of catalogLoad.catalog) {
          if (p.isVirtualCopy) {
            kept.push(p);
            continue;
          }
          const lower = (p.fileName || "").trim().toLowerCase();
          const key = p.sourceUid
            ? `uid:${p.sourceUid}`
            : p.fileSize > 0
              ? `ns:${lower}|${Math.round(p.fileSize)}`
              : p.capturedAt
                ? `nc:${lower}|${p.capturedAt}`
                : `id:${p.id}`;
          const prevIdx = byKey.get(key);
          if (prevIdx === undefined) {
            byKey.set(key, kept.length);
            kept.push(p);
          } else {
            dedupedAny = true;
            if (scorePhoto(p) > scorePhoto(kept[prevIdx])) {
              kept[prevIdx] = p;
            }
          }
        }
        state.catalog = kept;
        if (dedupedAny) state.persist();
      }
      loadedFromStorage = catalogLoad.loadedFromStorage;
      catalogRecovered = catalogLoad.catalogRecovered;
      if (catalogLoad.shouldPersist) state.persist();

      const presetsLoad = loadStoredUserPresets(storage);
      if (presetsLoad.items !== null) {
        state.userPresets = presetsLoad.items;
        if (presetsLoad.shouldPersist) state.persistPresets();
      }

      const snapshotsLoad = loadStoredSnapshots(storage);
      if (snapshotsLoad.items !== null) {
        state.snapshots = snapshotsLoad.items;
        if (snapshotsLoad.shouldPersist) state.persistSnapshots();
      }

      const collectionsLoad = loadStoredCollections(storage);
      if (collectionsLoad.items !== null) {
        state.collections = collectionsLoad.items;
        if (collectionsLoad.shouldPersist) state.persistCollections();
      }

      const colPhotos = loadStoredCollectionPhotos(storage);
      if (colPhotos !== null) state.collectionPhotos = colPhotos;

      const smartLoad = loadStoredSmartCollections(storage);
      if (smartLoad.items !== null) {
        state.userSmartCollections = smartLoad.items;
        if (smartLoad.shouldPersist) state.persistSmartCollections();
      }

      const xmpCache = loadStoredXmpCache(storage);
      if (xmpCache !== null) state.xmpCache = xmpCache;

      const exportPresetsLoad = loadStoredExportPresets(storage);
      if (exportPresetsLoad.items !== null) {
        state.userExportPresets = exportPresetsLoad.items;
        if (exportPresetsLoad.shouldPersist) state.persistExportPresets();
      }
    }

    // ARCH-027: Startup performs ZERO eager IndexedDB / imported-media RAM dumps.
    // Imported .CR3/local previews are loaded lazily on demand by `getImportedMediaAsync(photoId)`
    // into the bounded 8-slot RAM LRU.

    const alreadySeeded = isStorageAlreadySeeded(storage);
    const shouldSeed =
      autoSeed &&
      ((!alreadySeeded && (!loadedFromStorage || state.catalog.length === 0)) ||
        (catalogRecovered && state.catalog.length === 0));

    if (shouldSeed) {
      const { createDemoPhotoRecords } = await loadDemoGalleryModule();
      state.catalog = createDemoPhotoRecords();
      state.markSeeded();
      state.persist();
    }

    // Idle sweep of orphaned IDB media / raw_originals using a live predicate so in-flight
    // imports and RAM-LRU entries can never be deleted mid-import.
    if (typeof window !== "undefined" && typeof indexedDB !== "undefined") {
      window.setTimeout(() => {
        if (inFlightMediaWrites.size > 0) return;
        const isLivePhotoId = (pid: string): boolean => {
          if (inFlightMediaWrites.has(pid) || importedMediaLru.has(pid)) return true;
          return state.catalog.some((p) => p.id === pid || p.parentPhotoId === pid);
        };
        void pruneOrphanedIdbMedia(isLivePhotoId).catch(() => {});
      }, 4000);
    }
  }

  return state;
}
