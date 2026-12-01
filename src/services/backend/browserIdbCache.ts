import {
  StorageQuotaErrorInfo,
  isQuotaExceededError,
} from "../../store/storageGuard";

export interface ImportedMediaEntry {
  thumbnailDataUrl: string;
  previewDataUrl: string;
  width: number;
  height: number;
  mimeType: string;
}

// ============================================================================
// Lazy On-Demand IndexedDB Media Cache & Bounded 8-Slot RAM LRU (ARCH-027/030)
// ============================================================================

export const MAX_IMPORTED_MEDIA_RAM_ENTRIES = 8;

export interface ImportedMediaCacheStats {
  ramEntries: number;
  maxRamEntries: number;
  idbQuotaExceeded: boolean;
}

export interface ImportedMediaLruStore {
  proxy: Record<string, ImportedMediaEntry>;
  get(photoId: string): ImportedMediaEntry | undefined;
  set(photoId: string, entry: ImportedMediaEntry): void;
  has(photoId: string): boolean;
  delete(photoId: string): boolean;
  clear(): void;
  size(): number;
  entries(): Array<[string, ImportedMediaEntry]>;
}

const IDB_NAME = "darkknight_browser_media_v1";
const IDB_STORE = "media";

let idbQuotaExceededFlag = false;
let activeRamEntriesGetter: () => number = () => 0;

export function setActiveImportedMediaRamCounter(getter: () => number): void {
  activeRamEntriesGetter = getter;
}

export function getImportedMediaCacheStats(): ImportedMediaCacheStats {
  return {
    ramEntries: activeRamEntriesGetter(),
    maxRamEntries: MAX_IMPORTED_MEDIA_RAM_ENTRIES,
    idbQuotaExceeded: idbQuotaExceededFlag,
  };
}

export function resetImportedMediaCacheTelemetry(): void {
  idbQuotaExceededFlag = false;
}

function normalizeIdbMediaEntry(
  raw: Partial<ImportedMediaEntry> | null | undefined
): ImportedMediaEntry | null {
  if (
    !raw ||
    typeof raw !== "object" ||
    typeof raw.previewDataUrl !== "string" ||
    typeof raw.thumbnailDataUrl !== "string"
  ) {
    return null;
  }
  return {
    previewDataUrl: raw.previewDataUrl,
    thumbnailDataUrl: raw.thumbnailDataUrl,
    width:
      typeof raw.width === "number" && Number.isFinite(raw.width)
        ? raw.width
        : 1200,
    height:
      typeof raw.height === "number" && Number.isFinite(raw.height)
        ? raw.height
        : 800,
    mimeType: typeof raw.mimeType === "string" ? raw.mimeType : "image/jpeg",
  };
}

/**
 * Bounded in-memory LRU cache exposed both via explicit methods and a transparent
 * `Record<string, ImportedMediaEntry>` Proxy so legacy callers remain strictly bounded.
 */
export function createImportedMediaLru(
  maxEntries = MAX_IMPORTED_MEDIA_RAM_ENTRIES
): ImportedMediaLruStore {
  const limit = Math.max(1, Math.floor(maxEntries));
  const map = new Map<string, ImportedMediaEntry>();

  const get = (photoId: string): ImportedMediaEntry | undefined => {
    const existing = map.get(photoId);
    if (!existing) return undefined;
    map.delete(photoId);
    map.set(photoId, existing);
    return existing;
  };

  const set = (photoId: string, entry: ImportedMediaEntry): void => {
    if (map.has(photoId)) map.delete(photoId);
    map.set(photoId, entry);
    while (map.size > limit) {
      const oldestKey = map.keys().next().value as string | undefined;
      if (oldestKey === undefined) break;
      map.delete(oldestKey);
    }
  };

  const proxy = new Proxy<Record<string, ImportedMediaEntry>>(
    {},
    {
      get(_target, prop) {
        return typeof prop === "string" ? get(prop) : undefined;
      },
      set(_target, prop, value: ImportedMediaEntry) {
        if (typeof prop === "string" && value && typeof value === "object") {
          set(prop, value);
        }
        return true;
      },
      deleteProperty(_target, prop) {
        if (typeof prop === "string") map.delete(prop);
        return true;
      },
      has(_target, prop) {
        return typeof prop === "string" && map.has(prop);
      },
      ownKeys() {
        return Array.from(map.keys());
      },
      getOwnPropertyDescriptor(_target, prop) {
        if (typeof prop === "string" && map.has(prop)) {
          return {
            enumerable: true,
            configurable: true,
            value: map.get(prop),
            writable: true,
          };
        }
        return undefined;
      },
    }
  );

  return {
    proxy,
    get,
    set,
    has: (photoId: string) => map.has(photoId),
    delete: (photoId: string) => map.delete(photoId),
    clear: () => map.clear(),
    size: () => map.size,
    entries: () => Array.from(map.entries()),
  };
}

function openMediaIdb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

function handleIdbWriteError(
  photoId: string,
  entry: ImportedMediaEntry,
  err: unknown,
  onQuotaExceeded?: (info: StorageQuotaErrorInfo) => void
): void {
  if (!isQuotaExceededError(err)) return;
  idbQuotaExceededFlag = true;
  const byteLength =
    entry.previewDataUrl.length + entry.thumbnailDataUrl.length;
  onQuotaExceeded?.({
    key: `${IDB_NAME}:${photoId}`,
    byteLength,
    error: err,
  });
  if (typeof console !== "undefined" && typeof console.warn === "function") {
    console.warn(
      `[DarkKnight IDB] QuotaExceededError while caching imported media "${photoId}". Preview remains available in current session RAM LRU.`
    );
  }
}

export async function saveImportedMediaToIdb(
  photoId: string,
  entry: ImportedMediaEntry,
  onQuotaExceeded?: (info: StorageQuotaErrorInfo) => void
): Promise<void> {
  const db = await openMediaIdb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      try { db.close(); } catch { /* ignore close error */ }
      resolve();
    };
    try {
      const tx = db.transaction(IDB_STORE, "readwrite");
      const req = tx.objectStore(IDB_STORE).put(entry, photoId);
      req.onerror = () => {
        handleIdbWriteError(photoId, entry, req.error ?? tx.error, onQuotaExceeded);
        finish();
      };
      tx.oncomplete = () => finish();
      tx.onerror = () => {
        handleIdbWriteError(photoId, entry, tx.error ?? req.error, onQuotaExceeded);
        finish();
      };
      tx.onabort = () => {
        handleIdbWriteError(photoId, entry, tx.error ?? req.error, onQuotaExceeded);
        finish();
      };
    } catch (err) {
      handleIdbWriteError(photoId, entry, err, onQuotaExceeded);
      finish();
    }
  });
}

/** Lazily loads a single imported photo's preview/thumbnail from IndexedDB by `photoId`. */
export async function loadImportedMediaByIdFromIdb(
  photoId: string
): Promise<ImportedMediaEntry | null> {
  const db = await openMediaIdb();
  if (!db) return null;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: ImportedMediaEntry | null) => {
      if (settled) return;
      settled = true;
      try { db.close(); } catch { /* ignore close error */ }
      resolve(value);
    };
    try {
      const tx = db.transaction(IDB_STORE, "readonly");
      const req = tx.objectStore(IDB_STORE).get(photoId);
      req.onsuccess = () => {
        finish(
          normalizeIdbMediaEntry(
            req.result as Partial<ImportedMediaEntry> | null | undefined
          )
        );
      };
      req.onerror = () => finish(null);
      tx.onerror = () => finish(null);
      tx.onabort = () => finish(null);
    } catch {
      finish(null);
    }
  });
}

export async function deleteImportedMediaFromIdb(
  photoId: string
): Promise<void> {
  const db = await openMediaIdb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    const finish = () => {
      try { db.close(); } catch { /* ignore close error */ }
      resolve();
    };
    try {
      const tx = db.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).delete(photoId);
      tx.oncomplete = finish;
      tx.onerror = finish;
    } catch {
      finish();
    }
  });
}

/**
 * Backward-compatible helper retained for external callers/tests.
 * Startup boot (`browserState.ts`) uses lazy `loadImportedMediaByIdFromIdb(photoId)`
 * + bounded 8-slot RAM LRU instead.
 */
export async function loadAllImportedMediaFromIdb(): Promise<
  Record<string, ImportedMediaEntry>
> {
  const db = await openMediaIdb();
  if (!db) return {};
  return new Promise((resolve) => {
    const out: Record<string, ImportedMediaEntry> = {};
    const finish = () => {
      try { db.close(); } catch { /* ignore close error */ }
      resolve(out);
    };
    try {
      const tx = db.transaction(IDB_STORE, "readonly");
      const req = tx.objectStore(IDB_STORE).openCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (cursor) {
          const normalized = normalizeIdbMediaEntry(
            cursor.value as Partial<ImportedMediaEntry> | null | undefined
          );
          if (typeof cursor.key === "string" && normalized) {
            out[cursor.key] = normalized;
          }
          cursor.continue();
        } else {
          finish();
        }
      };
      req.onerror = finish;
    } catch {
      finish();
    }
  });
}
