import {
  BUILT_IN_EXPORT_PRESET_IDS,
  CollectionRecord,
  ExportPresetRecord,
  IptcMetadata,
  PhotoRecord,
  PresetRecord,
  SmartCollectionRecord,
  SnapshotRecord,
  normalizeIptcMetadata,
} from "../../types/darkknight";
import { BUILTIN_PRESET_IDS } from "../builtinPresets";
import {
  StoredCollectionRecord,
  isUnknownArray,
  isValidCollectionPhotosMap,
  isValidExportPresetRecord,
  isValidPhotoRecord,
  isValidPresetRecord,
  isValidSmartCollectionRecord,
  isValidSnapshotRecord,
  isValidStoredCollection,
  safeReadJson,
  safeSetItem,
  safeWriteJson,
  sanitizePhotoRecord,
} from "../../store/storageGuard";
import {
  BUILTIN_SMART_COLLECTIONS,
  BUILTIN_SMART_COLLECTION_IDS,
  evaluateSmartCollection,
} from "./browserXmp";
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
  cloneExportPreset,
  clonePreset,
  cloneSnapshot,
  loadDemoGalleryModule,
} from "./types";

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
  /** Bounded in-memory LRU cache (`<= 8` entries) backed by lazy on-demand IndexedDB/storage reads. */
  importedMedia: Record<string, ImportedMediaEntry>;
  setImportedMedia(photoId: string, entry: ImportedMediaEntry): Promise<void>;
  getImportedMediaAsync(photoId: string): Promise<ImportedMediaEntry | null>;
  deleteImportedMediaAsync(photoId: string): Promise<void>;
  getImportedMediaCacheStats(): ImportedMediaCacheStats;
  persist(): void;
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
  const importedMediaLru = createImportedMediaLru(MAX_IMPORTED_MEDIA_RAM_ENTRIES);
  setActiveImportedMediaRamCounter(() => importedMediaLru.size());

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
    // Lazy backward-compatible fallback for legacy bundled localStorage map
    const legacy = safeReadJson<Record<string, unknown>>(
      storage,
      STORAGE_IMPORTED_MEDIA_KEY,
      (v): v is Record<string, unknown> =>
        typeof v === "object" && v !== null && !Array.isArray(v),
      {},
      { quarantineOnCorrupt: false }
    );
    if (legacy.found && photoId in legacy.value) {
      return parseStoredImportedMediaEntry(legacy.value[photoId]);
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
    importedMedia: importedMediaLru.proxy,

    async setImportedMedia(
      photoId: string,
      entry: ImportedMediaEntry
    ): Promise<void> {
      setActiveImportedMediaRamCounter(() => importedMediaLru.size());
      importedMediaLru.set(photoId, entry);
      persistSingleMediaEntryToStorage(photoId, entry);
      await saveImportedMediaToIdb(photoId, entry, writeOpts?.onQuotaExceeded);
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
      safeWriteJson(storage, STORAGE_CATALOG_KEY, state.catalog, writeOpts);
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
      const combined = [
        ...BUILTIN_SMART_COLLECTIONS.map((sc) => ({
          ...sc,
          rules: sc.rules.map((r) => ({ ...r })),
        })),
        ...state.userSmartCollections.map((sc) => ({
          ...sc,
          isBuiltin: false,
          rules: sc.rules.map((r) => ({ ...r })),
        })),
      ];
      return combined.map((sc) => ({
        ...sc,
        photoCount: state.catalog.reduce(
          (acc, photo) => acc + (evaluateSmartCollection(photo, sc) ? 1 : 0),
          0
        ),
      }));
    },

    toCollectionRecord(col: StoredCollectionRecord): CollectionRecord {
      const validIds = new Set(state.catalog.map((p) => p.id));
      const memberIds = (state.collectionPhotos[col.id] ?? []).filter((id) =>
        validIds.has(id)
      );
      return {
        id: col.id,
        name: col.name,
        photoCount: memberIds.length,
        createdAt: col.createdAt,
      };
    },

    ensureInitialized(): Promise<void> {
      if (initialized) return Promise.resolve();
      if (!initPromise) {
        initPromise = runInitialize().then(() => {
          initialized = true;
        });
      }
      return initPromise;
    },
  };

  async function runInitialize(): Promise<void> {
    let loadedFromStorage = false;
    let catalogRecovered = false;

    if (storage) {
      const catRead = safeReadJson<unknown[]>(
        storage,
        STORAGE_CATALOG_KEY,
        isUnknownArray,
        [],
        { quarantineOnCorrupt: true }
      );
      if (catRead.recovered) {
        catalogRecovered = true;
      } else if (catRead.found) {
        const validPhotos: PhotoRecord[] = [];
        let dropped = 0;
        for (const item of catRead.value) {
          if (isValidPhotoRecord(item)) {
            const sanitized = sanitizePhotoRecord(item);
            const rawIptc = (item as { iptc?: unknown }).iptc;
            if (rawIptc && typeof rawIptc === "object") {
              sanitized.iptc = normalizeIptcMetadata(rawIptc as Partial<IptcMetadata>);
            }
            const rawStackId = (item as { stackId?: unknown }).stackId;
            if (typeof rawStackId === "string" && rawStackId.trim().length > 0) {
              sanitized.stackId = rawStackId.trim();
            } else if (rawStackId === null) {
              sanitized.stackId = null;
            }
            const rawStackOrder = (item as { stackOrder?: unknown }).stackOrder;
            if (typeof rawStackOrder === "number" && Number.isFinite(rawStackOrder)) {
              sanitized.stackOrder = Math.max(0, Math.round(rawStackOrder));
            }
            validPhotos.push(sanitized);
          } else {
            dropped++;
          }
        }
        state.catalog = validPhotos;
        loadedFromStorage = true;
        if (dropped > 0) {
          if (validPhotos.length === 0 && catRead.value.length > 0) {
            catalogRecovered = true;
          } else {
            state.persist();
          }
        }
      }

      const presetRead = safeReadJson<unknown[]>(
        storage,
        STORAGE_PRESETS_KEY,
        isUnknownArray,
        [],
        { quarantineOnCorrupt: true }
      );
      if (presetRead.found) {
        const valid: PresetRecord[] = [];
        let dropped = 0;
        for (const item of presetRead.value) {
          if (
            isValidPresetRecord(item) &&
            !item.isBuiltin &&
            !BUILTIN_PRESET_IDS.has(item.id)
          ) {
            valid.push(clonePreset(item));
          } else {
            dropped++;
          }
        }
        state.userPresets = valid;
        if (dropped > 0) state.persistPresets();
      }

      const snapRead = safeReadJson<unknown[]>(
        storage,
        STORAGE_SNAPSHOTS_KEY,
        isUnknownArray,
        [],
        { quarantineOnCorrupt: true }
      );
      if (snapRead.found) {
        const valid: SnapshotRecord[] = [];
        let dropped = 0;
        for (const item of snapRead.value) {
          if (isValidSnapshotRecord(item)) valid.push(cloneSnapshot(item));
          else dropped++;
        }
        state.snapshots = valid;
        if (dropped > 0) state.persistSnapshots();
      }

      const colRead = safeReadJson<unknown[]>(
        storage,
        STORAGE_COLLECTIONS_KEY,
        isUnknownArray,
        [],
        { quarantineOnCorrupt: true }
      );
      if (colRead.found) {
        const valid: StoredCollectionRecord[] = [];
        let dropped = 0;
        for (const item of colRead.value) {
          if (isValidStoredCollection(item)) {
            valid.push({
              id: item.id,
              name: item.name,
              createdAt:
                typeof item.createdAt === "string"
                  ? item.createdAt
                  : new Date().toISOString(),
            });
          } else {
            dropped++;
          }
        }
        state.collections = valid;
        if (dropped > 0) state.persistCollections();
      }

      const colPhotosRead = safeReadJson<Record<string, string[]>>(
        storage,
        STORAGE_COLLECTION_PHOTOS_KEY,
        isValidCollectionPhotosMap,
        {},
        { quarantineOnCorrupt: true }
      );
      if (colPhotosRead.found) {
        const sanitized: Record<string, string[]> = {};
        for (const [k, v] of Object.entries(colPhotosRead.value)) {
          if (Array.isArray(v)) {
            sanitized[k] = Array.from(
              new Set(v.filter((id) => typeof id === "string"))
            );
          }
        }
        state.collectionPhotos = sanitized;
      }

      const smartRead = safeReadJson<unknown[]>(
        storage,
        STORAGE_SMART_COLLECTIONS_KEY,
        isUnknownArray,
        [],
        { quarantineOnCorrupt: true }
      );
      if (smartRead.found) {
        const valid: SmartCollectionRecord[] = [];
        let dropped = 0;
        for (const item of smartRead.value) {
          if (
            isValidSmartCollectionRecord(item) &&
            !item.isBuiltin &&
            !BUILTIN_SMART_COLLECTION_IDS.has(item.id)
          ) {
            valid.push({
              ...item,
              isBuiltin: false,
              photoCount: 0,
              rules: item.rules.map((r) => ({ ...r })),
              createdAt:
                typeof item.createdAt === "string"
                  ? item.createdAt
                  : new Date().toISOString(),
            });
          } else {
            dropped++;
          }
        }
        state.userSmartCollections = valid;
        if (dropped > 0) state.persistSmartCollections();
      }

      const xmpRead = safeReadJson<Record<string, unknown>>(
        storage,
        STORAGE_XMP_CACHE_KEY,
        (v): v is Record<string, unknown> =>
          typeof v === "object" && v !== null && !Array.isArray(v),
        {},
        { quarantineOnCorrupt: true }
      );
      if (xmpRead.found) {
        const sanitizedXmp: Record<string, string> = {};
        for (const [k, v] of Object.entries(xmpRead.value)) {
          if (typeof v === "string") sanitizedXmp[k] = v;
        }
        state.xmpCache = sanitizedXmp;
      }

      const exportPresetRead = safeReadJson<unknown[]>(
        storage,
        STORAGE_EXPORT_PRESETS_KEY,
        isUnknownArray,
        [],
        { quarantineOnCorrupt: true }
      );
      if (exportPresetRead.found) {
        const valid: ExportPresetRecord[] = [];
        let dropped = 0;
        for (const item of exportPresetRead.value) {
          if (
            isValidExportPresetRecord(item) &&
            !item.isBuiltin &&
            !BUILT_IN_EXPORT_PRESET_IDS.has(item.id)
          ) {
            valid.push(cloneExportPreset({ ...item, isBuiltin: false }));
          } else {
            dropped++;
          }
        }
        state.userExportPresets = valid;
        if (dropped > 0) state.persistExportPresets();
      }
    }

    // ARCH-027: Startup performs ZERO eager IndexedDB / imported-media RAM dumps.
    // Imported .CR3/local previews are loaded lazily on demand by `getImportedMediaAsync(photoId)`
    // into the bounded 8-slot RAM LRU.

    let alreadySeeded = false;
    try {
      alreadySeeded = storage?.getItem(STORAGE_SEEDED_KEY) === "true";
    } catch {
      alreadySeeded = false;
    }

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
  }

  return state;
}
