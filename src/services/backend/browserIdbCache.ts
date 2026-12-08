import {
  StorageQuotaErrorInfo,
  isQuotaExceededError,
} from "../../store/storageGuard";
import type { OriginalMetadataPacket } from "../../engine/metadataPreservation";

export interface ImportedMediaEntry {
  thumbnailDataUrl: string;
  previewDataUrl: string;
  width: number;
  height: number;
  mimeType: string;
  previewSource?: "embedded-jpeg" | "wasm-raw-half8" | "wasm-raw-full8";
  asShotKelvin?: number;
  orientation?: number;
}

export interface StoredRawOriginalEntry {
  blob: Blob;
  fileName: string;
  ext: string;
  byteLength: number;
  lastAccessedAt: number;
}

// ============================================================================
// Lazy On-Demand IndexedDB Media Cache & Bounded 8-Slot RAM LRU (ARCH-027/030)
// ============================================================================

export const MAX_IMPORTED_MEDIA_RAM_ENTRIES = 8;
export const MAX_IMPORTED_THUMB_RAM_ENTRIES = 64;

export interface ImportedThumbEntry {
  thumbnailDataUrl: string;
  width: number;
  height: number;
  mimeType: string;
}

export interface ImportedThumbLruStore {
  get(photoId: string): ImportedThumbEntry | undefined;
  set(photoId: string, entry: ImportedThumbEntry): void;
  has(photoId: string): boolean;
  delete(photoId: string): boolean;
  clear(): void;
  size(): number;
}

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
const IDB_VERSION = 4;
const IDB_STORE = "media";
const IDB_RAW_STORE = "raw_originals";
export const IDB_OUTBOX_BLOBS_STORE = "outbox_blobs";
export const IDB_RAW_METADATA_STORE = "raw_metadata";
const rawStoreKey = (photoId: string) => `raw:${photoId}`;

const MAX_RAW_METADATA_RAM_ENTRIES = 200;
const rawMetadataRamCache = new Map<string, OriginalMetadataPacket>();

let idbQuotaExceededFlag = false;
let activeRamEntriesGetter: () => number = () => 0;
let sharedDbPromise: Promise<IDBDatabase | null> | null = null;
let sharedDbFactory: IDBFactory | null = null;
let fallbackLastRaw: { photoId: string; entry: StoredRawOriginalEntry } | null = null;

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
    width: typeof raw.width === "number" && Number.isFinite(raw.width) ? raw.width : 1200,
    height: typeof raw.height === "number" && Number.isFinite(raw.height) ? raw.height : 800,
    mimeType: typeof raw.mimeType === "string" ? raw.mimeType : "image/jpeg",
    previewSource:
      raw.previewSource === "embedded-jpeg" ||
      raw.previewSource === "wasm-raw-half8" ||
      raw.previewSource === "wasm-raw-full8"
        ? raw.previewSource
        : undefined,
    asShotKelvin:
      typeof raw.asShotKelvin === "number" && Number.isFinite(raw.asShotKelvin)
        ? raw.asShotKelvin
        : undefined,
    orientation:
      typeof raw.orientation === "number" && Number.isInteger(raw.orientation) && raw.orientation >= 1 && raw.orientation <= 8
        ? raw.orientation
        : undefined,
  };
}

const thumbLruByMediaProxy = new WeakMap<
  Record<string, ImportedMediaEntry>,
  ImportedThumbLruStore
>();

/**
 * Lightweight bounded in-memory LRU for tiny thumbnail data URLs (max 64 entries)
 * kept strictly separate from the 8-slot full preview/RAW `importedMediaLru` so burst
 * strip thumbnail reads NEVER evict active/upcoming full previews back to IndexedDB.
 */
export function createImportedThumbLru(
  maxEntries = MAX_IMPORTED_THUMB_RAM_ENTRIES
): ImportedThumbLruStore {
  const limit = Math.max(1, Math.floor(maxEntries));
  const map = new Map<string, ImportedThumbEntry>();

  const get = (photoId: string): ImportedThumbEntry | undefined => {
    const existing = map.get(photoId);
    if (!existing) return undefined;
    map.delete(photoId);
    map.set(photoId, existing);
    return existing;
  };

  const set = (photoId: string, entry: ImportedThumbEntry): void => {
    if (map.has(photoId)) map.delete(photoId);
    map.set(photoId, entry);
    while (map.size > limit) {
      const oldestKey = map.keys().next().value as string | undefined;
      if (oldestKey === undefined) break;
      map.delete(oldestKey);
    }
  };

  return {
    get,
    set,
    has: (photoId: string) => map.has(photoId),
    delete: (photoId: string) => map.delete(photoId),
    clear: () => map.clear(),
    size: () => map.size,
  };
}

export function getImportedThumbLruForMediaProxy(
  proxy: Record<string, ImportedMediaEntry>
): ImportedThumbLruStore | null {
  return thumbLruByMediaProxy.get(proxy) ?? null;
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
  const importedThumbLru = createImportedThumbLru(MAX_IMPORTED_THUMB_RAM_ENTRIES);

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
    importedThumbLru.set(photoId, {
      thumbnailDataUrl: entry.thumbnailDataUrl,
      width: entry.width,
      height: entry.height,
      mimeType: entry.mimeType,
    });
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
        if (typeof prop === "string") {
          map.delete(prop);
          importedThumbLru.delete(prop);
        }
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

  thumbLruByMediaProxy.set(proxy, importedThumbLru);

  return {
    proxy,
    get,
    set,
    has: (photoId: string) => map.has(photoId),
    delete: (photoId: string) => {
      importedThumbLru.delete(photoId);
      return map.delete(photoId);
    },
    clear: () => {
      map.clear();
      importedThumbLru.clear();
    },
    size: () => map.size,
    entries: () => Array.from(map.entries()),
  };
}

export function openMediaIdb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  if (sharedDbPromise && sharedDbFactory === indexedDB) return sharedDbPromise;
  const currentFactory = indexedDB;
  sharedDbFactory = currentFactory;
  sharedDbPromise = new Promise((resolve) => {
    try {
      const req = currentFactory.open(IDB_NAME, IDB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE);
        }
        if (!db.objectStoreNames.contains(IDB_RAW_STORE)) {
          db.createObjectStore(IDB_RAW_STORE);
        }
        if (!db.objectStoreNames.contains(IDB_OUTBOX_BLOBS_STORE)) {
          db.createObjectStore(IDB_OUTBOX_BLOBS_STORE);
        }
        if (!db.objectStoreNames.contains(IDB_RAW_METADATA_STORE)) {
          db.createObjectStore(IDB_RAW_METADATA_STORE);
        }
      };
      let blocked = false;
      req.onsuccess = () => {
        const db = req.result;
        if (blocked) {
          try { db.close(); } catch { /* ignore */ }
          return;
        }
        db.onclose = () => {
          if (sharedDbFactory === currentFactory) sharedDbPromise = null;
        };
        db.onversionchange = () => {
          try { db.close(); } catch { /* ignore */ }
          if (sharedDbFactory === currentFactory) sharedDbPromise = null;
        };
        resolve(db);
      };
      req.onerror = () => {
        if (sharedDbFactory === currentFactory) sharedDbPromise = null;
        resolve(null);
      };
      req.onblocked = () => {
        blocked = true;
        if (sharedDbFactory === currentFactory) sharedDbPromise = null;
        resolve(null);
      };
    } catch {
      if (sharedDbFactory === currentFactory) sharedDbPromise = null;
      resolve(null);
    }
  });
  return sharedDbPromise;
}

export function invalidateSharedMediaIdb(): void {
  sharedDbPromise = null;
}

export function resetSharedMediaIdbForTests(): void {
  sharedDbPromise = null;
  sharedDbFactory = null;
  fallbackLastRaw = null;
  rawMetadataRamCache.clear();
}

function isInvalidStateError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  return (err as { name?: unknown }).name === "InvalidStateError";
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
  const attemptWrite = async (): Promise<{
    ok: boolean;
    invalidState: boolean;
    quota: boolean;
    error: unknown;
  }> => {
    const db = await openMediaIdb();
    if (!db) return { ok: false, invalidState: false, quota: false, error: null };
    return new Promise((resolve) => {
      let settled = false;
      const finish = (
        ok: boolean,
        invalidState: boolean,
        quota: boolean,
        error: unknown
      ) => {
        if (settled) return;
        settled = true;
        resolve({ ok, invalidState, quota, error });
      };
      try {
        const tx = db.transaction(IDB_STORE, "readwrite");
        const req = tx.objectStore(IDB_STORE).put(entry, photoId);
        req.onerror = () => {
          const err = req.error ?? tx.error;
          finish(false, isInvalidStateError(err), isQuotaExceededError(err), err);
        };
        tx.oncomplete = () => finish(true, false, false, null);
        tx.onerror = () => {
          const err = tx.error ?? req.error;
          finish(false, isInvalidStateError(err), isQuotaExceededError(err), err);
        };
        tx.onabort = () => {
          const err = tx.error ?? req.error;
          finish(false, isInvalidStateError(err), isQuotaExceededError(err), err);
        };
      } catch (err) {
        finish(false, isInvalidStateError(err), isQuotaExceededError(err), err);
      }
    });
  };

  let res = await attemptWrite();
  if (res.ok) return;

  if (res.invalidState) {
    sharedDbPromise = null;
    res = await attemptWrite();
    if (res.ok) return;
  }

  if (res.quota) {
    const targetBytes = Math.max(
      4 * 1024 * 1024,
      entry.previewDataUrl.length + entry.thumbnailDataUrl.length
    );
    await evictOldestRawOriginalsFromIdb(targetBytes);
    res = await attemptWrite();
    if (res.ok) return;
  }

  if (res.error) {
    handleIdbWriteError(photoId, entry, res.error, onQuotaExceeded);
  }
}

/** Lazily loads a single imported photo's preview/thumbnail from IndexedDB by `photoId`. */
export async function loadImportedMediaByIdFromIdb(
  photoId: string
): Promise<ImportedMediaEntry | null> {
  const attemptRead = async (): Promise<{
    entry: ImportedMediaEntry | null;
    invalidState: boolean;
  }> => {
    const db = await openMediaIdb();
    if (!db) return { entry: null, invalidState: false };
    return new Promise((resolve) => {
      let settled = false;
      const finish = (entry: ImportedMediaEntry | null, invalidState = false) => {
        if (settled) return;
        settled = true;
        resolve({ entry, invalidState });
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
        req.onerror = () => finish(null, isInvalidStateError(req.error ?? tx.error));
        tx.onerror = () => finish(null, isInvalidStateError(tx.error ?? req.error));
        tx.onabort = () => finish(null, isInvalidStateError(tx.error ?? req.error));
      } catch (err) {
        finish(null, isInvalidStateError(err));
      }
    });
  };

  const first = await attemptRead();
  if (first.entry || !first.invalidState) {
    return first.entry;
  }
  sharedDbPromise = null;
  const retry = await attemptRead();
  return retry.entry;
}

export async function deleteImportedMediaFromIdb(
  photoId: string
): Promise<void> {
  if (fallbackLastRaw?.photoId === photoId) fallbackLastRaw = null;
  rawMetadataRamCache.delete(photoId);
  const db = await openMediaIdb();
  if (!db) return;
  const stores = [IDB_STORE];
  if (db.objectStoreNames.contains(IDB_RAW_STORE)) stores.push(IDB_RAW_STORE);
  if (db.objectStoreNames.contains(IDB_OUTBOX_BLOBS_STORE)) stores.push(IDB_OUTBOX_BLOBS_STORE);
  if (db.objectStoreNames.contains(IDB_RAW_METADATA_STORE)) stores.push(IDB_RAW_METADATA_STORE);
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    try {
      const tx = db.transaction(stores, "readwrite");
      tx.objectStore(IDB_STORE).delete(photoId);
      if (stores.includes(IDB_RAW_STORE)) tx.objectStore(IDB_RAW_STORE).delete(rawStoreKey(photoId));
      if (stores.includes(IDB_OUTBOX_BLOBS_STORE)) tx.objectStore(IDB_OUTBOX_BLOBS_STORE).delete(`outbox:${photoId}`);
      if (stores.includes(IDB_RAW_METADATA_STORE)) tx.objectStore(IDB_RAW_METADATA_STORE).delete(photoId);
      tx.oncomplete = finish; tx.onerror = finish; tx.onabort = finish;
    } catch { finish(); }
  });
}

// ============================================================================
// Compact Binary Original Metadata Store (v0.80.0 — IDB v4 `raw_metadata`)
// ============================================================================

function toUint8ArrayOrNull(value: unknown): Uint8Array | null {
  if (!value) return null;
  if (value instanceof Uint8Array) {
    return value.byteLength > 0 ? value : null;
  }
  if (value instanceof ArrayBuffer) {
    return value.byteLength > 0 ? new Uint8Array(value) : null;
  }
  if (ArrayBuffer.isView(value)) {
    return value.byteLength > 0
      ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
      : null;
  }
  return null;
}

function normalizeMetadataPacket(raw: unknown): OriginalMetadataPacket | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Partial<Record<keyof OriginalMetadataPacket, unknown>>;
  const exifTiff = toUint8ArrayOrNull(rec.exifTiff);
  const xmpXml = toUint8ArrayOrNull(rec.xmpXml);
  const iccProfile = toUint8ArrayOrNull(rec.iccProfile);
  const iptcBlock = toUint8ArrayOrNull(rec.iptcBlock);
  if (!exifTiff && !xmpXml && !iccProfile && !iptcBlock) return null;
  return { exifTiff, xmpXml, iccProfile, iptcBlock };
}

function setRawMetadataRamCache(photoId: string, packet: OriginalMetadataPacket): void {
  if (rawMetadataRamCache.has(photoId)) rawMetadataRamCache.delete(photoId);
  rawMetadataRamCache.set(photoId, packet);
  while (rawMetadataRamCache.size > MAX_RAW_METADATA_RAM_ENTRIES) {
    const oldestKey = rawMetadataRamCache.keys().next().value as string | undefined;
    if (oldestKey === undefined) break;
    rawMetadataRamCache.delete(oldestKey);
  }
}

function getRawMetadataRamCache(photoId: string): OriginalMetadataPacket | null {
  const existing = rawMetadataRamCache.get(photoId);
  if (!existing) return null;
  rawMetadataRamCache.delete(photoId);
  rawMetadataRamCache.set(photoId, existing);
  return existing;
}

/**
 * Persists a compact binary `OriginalMetadataPacket` (15–65 KB) into RAM LRU (synchronously
 * on line 1 so immediate post-import export sees it with zero race) and IDB `raw_metadata`.
 * Never evicted by `evictOldestRawOriginalsFromIdb`.
 */
export async function saveOriginalMetadataToIdb(
  photoId: string,
  packet: OriginalMetadataPacket
): Promise<void> {
  if (!photoId) return;
  const normalized = normalizeMetadataPacket(packet);
  if (!normalized) return;

  // CRITICAL: Populate RAM LRU synchronously BEFORE any IDB await so immediate Keep/Export
  // right after import always finds the full binary metadata packet with zero race!
  setRawMetadataRamCache(photoId, normalized);

  const attemptWrite = async (): Promise<{ ok: boolean; invalidState: boolean }> => {
    const db = await openMediaIdb();
    if (!db || !db.objectStoreNames.contains(IDB_RAW_METADATA_STORE)) {
      return { ok: false, invalidState: false };
    }
    return new Promise((resolve) => {
      let settled = false;
      const finish = (ok: boolean, invalidState: boolean) => {
        if (settled) return;
        settled = true;
        resolve({ ok, invalidState });
      };
      try {
        const tx = db.transaction(IDB_RAW_METADATA_STORE, "readwrite");
        const req = tx.objectStore(IDB_RAW_METADATA_STORE).put(normalized, photoId);
        req.onerror = () => {
          const err = req.error ?? tx.error;
          finish(false, isInvalidStateError(err));
        };
        tx.oncomplete = () => finish(true, false);
        tx.onerror = () => {
          const err = tx.error ?? req.error;
          finish(false, isInvalidStateError(err));
        };
        tx.onabort = () => {
          const err = tx.error ?? req.error;
          finish(false, isInvalidStateError(err));
        };
      } catch (err) {
        finish(false, isInvalidStateError(err));
      }
    });
  };

  const first = await attemptWrite();
  if (first.ok || !first.invalidState) return;
  sharedDbPromise = null;
  await attemptWrite();
}

export async function loadOriginalMetadataFromIdb(
  photoId: string
): Promise<OriginalMetadataPacket | null> {
  if (!photoId) return null;
  const ramHit = getRawMetadataRamCache(photoId);
  if (ramHit) return ramHit;

  const attemptRead = async (): Promise<{
    packet: OriginalMetadataPacket | null;
    invalidState: boolean;
  }> => {
    const db = await openMediaIdb();
    if (!db || !db.objectStoreNames.contains(IDB_RAW_METADATA_STORE)) {
      return { packet: null, invalidState: false };
    }
    return new Promise((resolve) => {
      let settled = false;
      const finish = (packet: OriginalMetadataPacket | null, invalidState = false) => {
        if (settled) return;
        settled = true;
        resolve({ packet, invalidState });
      };
      try {
        const tx = db.transaction(IDB_RAW_METADATA_STORE, "readonly");
        const req = tx.objectStore(IDB_RAW_METADATA_STORE).get(photoId);
        req.onsuccess = () => finish(normalizeMetadataPacket(req.result));
        req.onerror = () => finish(null, isInvalidStateError(req.error ?? tx.error));
        tx.onerror = () => finish(null, isInvalidStateError(tx.error ?? req.error));
        tx.onabort = () => finish(null, isInvalidStateError(tx.error ?? req.error));
      } catch (err) {
        finish(null, isInvalidStateError(err));
      }
    });
  };

  const first = await attemptRead();
  const resolved = first.packet
    ? first.packet
    : first.invalidState
      ? ((sharedDbPromise = null), (await attemptRead()).packet)
      : null;
  if (resolved) {
    setRawMetadataRamCache(photoId, resolved);
  }
  return resolved;
}

export async function deleteOriginalMetadataFromIdb(photoId: string): Promise<void> {
  if (!photoId) return;
  rawMetadataRamCache.delete(photoId);

  const attemptDelete = async (): Promise<{ ok: boolean; invalidState: boolean }> => {
    const db = await openMediaIdb();
    if (!db || !db.objectStoreNames.contains(IDB_RAW_METADATA_STORE)) {
      return { ok: false, invalidState: false };
    }
    return new Promise((resolve) => {
      let settled = false;
      const finish = (ok: boolean, invalidState: boolean) => {
        if (settled) return;
        settled = true;
        resolve({ ok, invalidState });
      };
      try {
        const tx = db.transaction(IDB_RAW_METADATA_STORE, "readwrite");
        const req = tx.objectStore(IDB_RAW_METADATA_STORE).delete(photoId);
        req.onerror = () => finish(false, isInvalidStateError(req.error ?? tx.error));
        tx.oncomplete = () => finish(true, false);
        tx.onerror = () => finish(false, isInvalidStateError(tx.error ?? req.error));
        tx.onabort = () => finish(false, isInvalidStateError(tx.error ?? req.error));
      } catch (err) {
        finish(false, isInvalidStateError(err));
      }
    });
  };

  const first = await attemptDelete();
  if (first.ok || !first.invalidState) return;
  sharedDbPromise = null;
  await attemptDelete();
}

/**
 * Persists an imported RAW original Blob into IDB v2 (`raw_originals`) for background WASM
 * RAW decoding & full-res export. Evicts oldest RAW blobs on QuotaExceededError while keeping
 * all `media` previews intact.
 */
export async function saveRawOriginalToIdb(
  photoId: string,
  blob: Blob,
  meta: { fileName: string; ext: string; byteLength: number }
): Promise<boolean> {
  const entry: StoredRawOriginalEntry = {
    blob,
    fileName: meta.fileName,
    ext: meta.ext,
    byteLength: meta.byteLength,
    lastAccessedAt: Date.now(),
  };
  fallbackLastRaw = { photoId, entry };
  const db = await openMediaIdb();
  if (!db || !db.objectStoreNames.contains(IDB_RAW_STORE)) return false;

  const tryPut = (): Promise<{ ok: boolean; quota: boolean }> =>
    new Promise((resolve) => {
      let settled = false;
      const done = (ok: boolean, quota: boolean) => {
        if (settled) return;
        settled = true;
        resolve({ ok, quota });
      };
      try {
        const tx = db.transaction(IDB_RAW_STORE, "readwrite");
        const req = tx.objectStore(IDB_RAW_STORE).put(entry, rawStoreKey(photoId));
        req.onerror = () => done(false, isQuotaExceededError(req.error ?? tx.error));
        tx.oncomplete = () => done(true, false);
        tx.onerror = () => done(false, isQuotaExceededError(tx.error ?? req.error));
        tx.onabort = () => done(false, isQuotaExceededError(tx.error ?? req.error));
      } catch (err) {
        done(false, isQuotaExceededError(err));
      }
    });

  const first = await tryPut();
  if (first.ok) {
    if (fallbackLastRaw?.photoId === photoId) fallbackLastRaw = null;
    return true;
  }
  if (!first.quota) return false;

  // Evict oldest RAW originals to free at least `byteLength` bytes and retry once
  await evictOldestRawOriginalsFromIdb(meta.byteLength, photoId);
  const retry = await tryPut();
  if (retry.ok && fallbackLastRaw?.photoId === photoId) {
    fallbackLastRaw = null;
  }
  return retry.ok;
}

export async function deleteRawOriginalFromIdb(photoId: string): Promise<void> {
  if (fallbackLastRaw?.photoId === photoId) fallbackLastRaw = null;
  const db = await openMediaIdb();
  if (!db || !db.objectStoreNames.contains(IDB_RAW_STORE)) return;
  await new Promise<void>((resolve) => {
    let settled = false;
    const done = () => { if (!settled) { settled = true; resolve(); } };
    try {
      const tx = db.transaction(IDB_RAW_STORE, "readwrite");
      tx.objectStore(IDB_RAW_STORE).delete(rawStoreKey(photoId));
      tx.oncomplete = done; tx.onerror = done; tx.onabort = done;
    } catch { done(); }
  });
}

export function clearRawOriginalFallbackCache(): void {
  fallbackLastRaw = null;
}

export async function loadRawOriginalFromIdb(
  photoId: string
): Promise<StoredRawOriginalEntry | null> {
  if (fallbackLastRaw?.photoId === photoId) {
    fallbackLastRaw.entry.lastAccessedAt = Date.now();
    return fallbackLastRaw.entry;
  }
  const db = await openMediaIdb();
  if (!db || !db.objectStoreNames.contains(IDB_RAW_STORE)) return null;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val: StoredRawOriginalEntry | null) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    try {
      const tx = db.transaction(IDB_RAW_STORE, "readonly");
      const req = tx.objectStore(IDB_RAW_STORE).get(rawStoreKey(photoId));
      req.onsuccess = () => {
        const raw = req.result as Partial<StoredRawOriginalEntry> | undefined;
        if (raw && raw.blob instanceof Blob) {
          finish({
            blob: raw.blob,
            fileName: typeof raw.fileName === "string" ? raw.fileName : "raw",
            ext: typeof raw.ext === "string" ? raw.ext : "raw",
            byteLength: typeof raw.byteLength === "number" ? raw.byteLength : raw.blob.size,
            lastAccessedAt: typeof raw.lastAccessedAt === "number" ? raw.lastAccessedAt : 0,
          });
        } else {
          finish(null);
        }
      };
      req.onerror = () => finish(null);
      tx.onerror = () => finish(null);
      tx.onabort = () => finish(null);
    } catch {
      finish(null);
    }
  });
}

export async function evictOldestRawOriginalsFromIdb(
  targetBytes: number,
  excludePhotoId?: string
): Promise<number> {
  const db = await openMediaIdb();
  if (!db || !db.objectStoreNames.contains(IDB_RAW_STORE)) return 0;
  const rows: Array<{ key: string; bytes: number; accessed: number }> = await new Promise(
    (resolve) => {
      const list: Array<{ key: string; bytes: number; accessed: number }> = [];
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve(list);
      };
      try {
        const tx = db.transaction(IDB_RAW_STORE, "readonly");
        const req = tx.objectStore(IDB_RAW_STORE).openCursor();
        req.onsuccess = () => {
          const cur = req.result;
          if (cur) {
            const val = cur.value as Partial<StoredRawOriginalEntry> | undefined;
            const excludeKey = excludePhotoId ? rawStoreKey(excludePhotoId) : null;
            if (typeof cur.key === "string" && cur.key !== excludeKey) {
              list.push({
                key: cur.key,
                bytes: typeof val?.byteLength === "number" ? val.byteLength : 0,
                accessed: typeof val?.lastAccessedAt === "number" ? val.lastAccessedAt : 0,
              });
            }
            cur.continue();
          } else {
            done();
          }
        };
        req.onerror = done;
        tx.onerror = done;
        tx.onabort = done;
      } catch {
        done();
      }
    }
  );
  rows.sort((a, b) => a.accessed - b.accessed);
  const toDelete: string[] = [];
  let freed = 0;
  for (const r of rows) {
    toDelete.push(r.key);
    freed += Math.max(1, r.bytes);
    if (freed >= targetBytes) break;
  }
  if (toDelete.length === 0) return 0;
  await new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    try {
      const tx = db.transaction(IDB_RAW_STORE, "readwrite");
      const store = tx.objectStore(IDB_RAW_STORE);
      for (const k of toDelete) store.delete(k);
      tx.oncomplete = done;
      tx.onerror = done;
      tx.onabort = done;
    } catch {
      done();
    }
  });
  return toDelete.length;
}

/** Sweeps orphaned IDB media & raw_originals keys for photos permanently absent from catalog. */
export async function pruneOrphanedIdbMedia(
  validPhotoIds: Set<string> | ((photoId: string) => boolean)
): Promise<number> {
  const isValid = typeof validPhotoIds === "function" ? validPhotoIds : (id: string) => validPhotoIds.has(id);
  for (const key of Array.from(rawMetadataRamCache.keys())) {
    if (!isValid(key)) rawMetadataRamCache.delete(key);
  }
  const db = await openMediaIdb();
  if (!db) return 0;
  const stores = [IDB_STORE];
  if (db.objectStoreNames.contains(IDB_RAW_STORE)) stores.push(IDB_RAW_STORE);
  if (db.objectStoreNames.contains(IDB_OUTBOX_BLOBS_STORE)) stores.push(IDB_OUTBOX_BLOBS_STORE);
  if (db.objectStoreNames.contains(IDB_RAW_METADATA_STORE)) stores.push(IDB_RAW_METADATA_STORE);
  let removed = 0;
  await new Promise<void>((resolve) => {
    let settled = false;
    const done = () => { if (!settled) { settled = true; resolve(); } };
    try {
      const tx = db.transaction(stores, "readwrite");
      for (const storeName of stores) {
        const store = tx.objectStore(storeName);
        const req = store.openKeyCursor();
        req.onsuccess = () => {
          const cur = req.result;
          if (!cur) return;
          if (typeof cur.key === "string") {
            const pid =
              storeName === IDB_RAW_STORE && cur.key.startsWith("raw:")
                ? cur.key.slice(4)
                : storeName === IDB_OUTBOX_BLOBS_STORE && cur.key.startsWith("outbox:")
                  ? cur.key.slice(7)
                  : cur.key;
            if (!isValid(pid)) { store.delete(cur.key); removed++; }
          }
          cur.continue();
        };
        req.onerror = () => {};
      }
      tx.oncomplete = done; tx.onerror = done; tx.onabort = done;
    } catch { done(); }
  });
  return removed;
}

export async function loadAllImportedMediaFromIdb(): Promise<Record<string, ImportedMediaEntry>> {
  const db = await openMediaIdb();
  if (!db) return {};
  return new Promise((resolve) => {
    const out: Record<string, ImportedMediaEntry> = {};
    const finish = () => resolve(out);
    try {
      const tx = db.transaction(IDB_STORE, "readonly");
      const req = tx.objectStore(IDB_STORE).openCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) { finish(); return; }
        const normalized = normalizeIdbMediaEntry(cursor.value as Partial<ImportedMediaEntry> | null | undefined);
        if (typeof cursor.key === "string" && normalized) out[cursor.key] = normalized;
        cursor.continue();
      };
      req.onerror = finish; tx.onerror = finish; tx.onabort = finish;
    } catch { finish(); }
  });
}
