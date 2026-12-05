import type { PhotoRecord } from "../types/darkknight";
import type {
  PipelineDestinationKind,
  ProcessedDisposition,
  ProcessedPhotoEntry,
} from "../types/pipeline";
import { getMediaFormatRank, normalizeMediaStem } from "./rawPairDedupe";

const LEDGER_STORAGE_KEY = "dk_processed_ledger_v2";
const LEGACY_DISCARD_KEY = "dk_discard_memory_v1";
const MAX_LEDGER_ENTRIES = 25_000;

interface StoredLedgerV2 {
  entries: ProcessedPhotoEntry[];
}

let loaded = false;
let entriesByKey = new Map<string, ProcessedPhotoEntry>();
let entriesByNameSize = new Map<string, ProcessedPhotoEntry[]>();
let entriesByStemDay = new Map<string, ProcessedPhotoEntry>();
let saveTimer: ReturnType<typeof setTimeout> | null = null;
let listeners = new Set<() => void>();
let unloadWired = false;

function emitChange(): void {
  for (const fn of listeners) fn();
}

function wireUnloadFlush(): void {
  if (unloadWired || typeof window === "undefined") return;
  unloadWired = true;
  const flush = () => {
    if (saveTimer !== null) flushProcessedLedgerNow();
  };
  window.addEventListener("pagehide", flush);
  window.addEventListener("beforeunload", flush);
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) flush();
    });
  }
}

export function buildLedgerFingerprint(
  photo: Pick<PhotoRecord, "fileName" | "capturedAt" | "fileSize">
): string {
  const name = (photo.fileName || "").trim().toLowerCase();
  if (!name) return "";
  const captured = (photo.capturedAt || "").trim();
  const size = Math.max(0, Math.round(photo.fileSize || 0));
  return `${name}|${captured}|${size}`;
}

export function buildLedgerNameSizeKey(
  photo: Pick<PhotoRecord, "fileName" | "fileSize">
): string | null {
  const name = (photo.fileName || "").trim().toLowerCase();
  const size = Math.max(0, Math.round(photo.fileSize || 0));
  if (!name || size <= 0) return null;
  return `${name}|${size}`;
}

export function buildLedgerStemDayKey(
  fileName: string,
  capturedAt?: string | null
): string | null {
  const stem = normalizeMediaStem(fileName);
  const day = (capturedAt || "").trim().slice(0, 10);
  if (!stem || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  return `${stem}|${day}`;
}

function indexEntry(entry: ProcessedPhotoEntry): void {
  entriesByKey.set(entry.key, entry);
  if (entry.nameSizeKey) {
    const arr = entriesByNameSize.get(entry.nameSizeKey) ?? [];
    const idx = arr.findIndex((e) => e.key === entry.key);
    if (idx >= 0) arr[idx] = entry;
    else arr.push(entry);
    entriesByNameSize.set(entry.nameSizeKey, arr);
  }
  if (entry.stemDayKey) {
    entriesByStemDay.set(entry.stemDayKey, entry);
  }
}

function removeEntryFromIndexes(key: string): boolean {
  const existing = entriesByKey.get(key);
  if (!existing) return false;
  entriesByKey.delete(key);
  if (existing.nameSizeKey) {
    const arr = entriesByNameSize.get(existing.nameSizeKey);
    if (arr) {
      const next = arr.filter((e) => e.key !== key);
      if (next.length === 0) entriesByNameSize.delete(existing.nameSizeKey);
      else entriesByNameSize.set(existing.nameSizeKey, next);
    }
  }
  if (existing.stemDayKey) {
    const cur = entriesByStemDay.get(existing.stemDayKey);
    if (cur?.key === key) entriesByStemDay.delete(existing.stemDayKey);
  }
  return true;
}

function ensureLoaded(): void {
  if (loaded) return;
  loaded = true;
  entriesByKey = new Map();
  entriesByNameSize = new Map();
  entriesByStemDay = new Map();
  try {
    if (typeof localStorage !== "undefined") {
      const rawV2 = localStorage.getItem(LEDGER_STORAGE_KEY);
      if (rawV2) {
        const parsed = JSON.parse(rawV2) as Partial<StoredLedgerV2>;
        if (Array.isArray(parsed.entries)) {
          for (const e of parsed.entries) {
            if (
              e &&
              typeof e.key === "string" &&
              e.key.length > 0 &&
              (e.disposition === "skipped" || e.disposition === "delivered")
            ) {
              indexEntry(e);
            }
          }
        }
      }
      // Migrate legacy v1 discard memory entries transparently
      const rawV1 = localStorage.getItem(LEGACY_DISCARD_KEY);
      if (rawV1) {
        const parsed = JSON.parse(rawV1) as {
          ids?: string[];
          fingerprints?: string[];
          nameSizes?: string[];
        };
        const now = new Date().toISOString();
        for (const id of parsed.ids ?? []) {
          if (typeof id === "string" && id && !entriesByKey.has(`id:${id}`)) {
            indexEntry({
              key: `id:${id}`,
              nameSizeKey: null,
              stemDayKey: null,
              disposition: "skipped",
              processedAt: now,
            });
          }
        }
        for (const fp of parsed.fingerprints ?? []) {
          if (typeof fp !== "string" || !fp) continue;
          const parts = fp.split("|");
          const name = parts[0] ?? "";
          const captured = parts[1] ?? "";
          const size = Number(parts[2] ?? 0);
          const ns = name && size > 0 ? `${name}|${size}` : null;
          const sd = buildLedgerStemDayKey(name, captured);
          const key = `fp:${fp}`;
          if (!entriesByKey.has(key)) {
            indexEntry({
              key,
              nameSizeKey: ns,
              stemDayKey: sd,
              disposition: "skipped",
              processedAt: now,
            });
          }
        }
        for (const ns of parsed.nameSizes ?? []) {
          if (typeof ns === "string" && ns && !entriesByKey.has(`ns:${ns}`)) {
            indexEntry({
              key: `ns:${ns}`,
              nameSizeKey: ns,
              stemDayKey: null,
              disposition: "skipped",
              processedAt: now,
            });
          }
        }
      }
    }
  } catch {
    // ignore storage errors
  }
  wireUnloadFlush();
}

function flushNow(): void {
  if (!loaded || typeof localStorage === "undefined") return;
  try {
    let list = Array.from(entriesByKey.values());
    if (list.length > MAX_LEDGER_ENTRIES) {
      list = list.slice(list.length - MAX_LEDGER_ENTRIES);
      entriesByKey = new Map();
      entriesByNameSize = new Map();
      entriesByStemDay = new Map();
      for (const e of list) indexEntry(e);
    }
    localStorage.setItem(LEDGER_STORAGE_KEY, JSON.stringify({ entries: list }));
  } catch {
    // ignore quota errors
  }
}

function scheduleSave(): void {
  emitChange();
  if (saveTimer !== null) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    flushNow();
  }, 150);
}

export function flushProcessedLedgerNow(): void {
  if (saveTimer !== null) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  flushNow();
}

export function subscribeProcessedLedger(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/**
 * Records a photo decision (`skipped` or `delivered`) in the persistent Processed Ledger
 * across id, exact fingerprint, name|size, same-day stem (prevents `.CR3`/`.JPG` ghosts!),
 * and optional cloud `sourceUid` (e.g. `gdrive:<fileId>`).
 */
export function recordProcessedPhoto(
  photo: Partial<Pick<PhotoRecord, "id">> &
    Pick<PhotoRecord, "fileName" | "capturedAt" | "fileSize">,
  disposition: ProcessedDisposition,
  extra?: {
    sourceUid?: string | null;
    destinationKind?: PipelineDestinationKind | null;
    editHash?: string | null;
  }
): void {
  ensureLoaded();
  const now = new Date().toISOString();
  const fp = buildLedgerFingerprint(photo);
  const ns = buildLedgerNameSizeKey(photo);
  const sd = buildLedgerStemDayKey(photo.fileName, photo.capturedAt);
  const baseFields = {
    nameSizeKey: ns,
    stemDayKey: sd,
    isRaw: getMediaFormatRank(photo.fileName) >= 2,
    disposition,
    destinationKind: extra?.destinationKind ?? null,
    editHash: extra?.editHash ?? null,
    processedAt: now,
  };

  if (photo.id) indexEntry({ key: `id:${photo.id}`, ...baseFields });
  if (fp) indexEntry({ key: `fp:${fp}`, ...baseFields });
  if (extra?.sourceUid) indexEntry({ key: `src:${extra.sourceUid}`, ...baseFields });
  scheduleSave();
}

/** Removes any ledger entries matching this photo (e.g. on Undo or promoting Skipped -> Approve). */
export function forgetProcessedPhoto(
  photo: Partial<Pick<PhotoRecord, "id">> &
    Pick<PhotoRecord, "fileName" | "capturedAt" | "fileSize">,
  sourceUid?: string | null
): void {
  ensureLoaded();
  let changed = false;
  if (photo.id && removeEntryFromIndexes(`id:${photo.id}`)) changed = true;
  const fp = buildLedgerFingerprint(photo);
  if (fp && removeEntryFromIndexes(`fp:${fp}`)) changed = true;
  if (sourceUid && removeEntryFromIndexes(`src:${sourceUid}`)) changed = true;

  const ns = buildLedgerNameSizeKey(photo);
  if (ns) {
    const matches = entriesByNameSize.get(ns)?.slice() ?? [];
    for (const m of matches) {
      if (removeEntryFromIndexes(m.key)) changed = true;
    }
  }
  const sd = buildLedgerStemDayKey(photo.fileName, photo.capturedAt);
  if (sd) {
    const cur = entriesByStemDay.get(sd);
    if (cur && removeEntryFromIndexes(cur.key)) changed = true;
  }
  if (changed) scheduleSave();
}

/**
 * Looks up whether a photo has already been processed (`skipped` or `delivered`).
 * Enforces calendar-day guarding on `name|size` fallback so two distinct shoots
 * reusing `IMG_0001.CR3` on different dates never collide.
 */
export function lookupProcessedPhoto(
  photo: Partial<Pick<PhotoRecord, "id">> &
    Pick<PhotoRecord, "fileName" | "capturedAt" | "fileSize">,
  sourceUid?: string | null
): ProcessedPhotoEntry | null {
  ensureLoaded();
  if (sourceUid) {
    const bySrc = entriesByKey.get(`src:${sourceUid}`);
    if (bySrc) return bySrc;
  }
  if (photo.id) {
    const byId = entriesByKey.get(`id:${photo.id}`);
    if (byId) return byId;
  }
  const fp = buildLedgerFingerprint(photo);
  if (fp) {
    const byFp = entriesByKey.get(`fp:${fp}`);
    if (byFp) return byFp;
  }

  const ns = buildLedgerNameSizeKey(photo);
  if (ns) {
    const list = entriesByNameSize.get(ns);
    if (list && list.length > 0) {
      const candDay = (photo.capturedAt || "").trim().slice(0, 10);
      if (/^\d{4}-\d{2}-\d{2}$/.test(candDay)) {
        for (const e of list) {
          const eDay = e.stemDayKey?.split("|")[1] ?? "";
          if (/^\d{4}-\d{2}-\d{2}$/.test(eDay) && eDay === candDay) return e;
        }
      } else {
        return list[list.length - 1];
      }
    }
  }

  // Cross-format same-day stem guard: prevents a delivered/skipped `.CR3` from resurfacing
  // as a `.JPG`/`.HEIC` ghost (never lets one `.CR3` drop a distinct `.CR3` on same-day rollover!)
  const sd = buildLedgerStemDayKey(photo.fileName, photo.capturedAt);
  if (sd) {
    const byStem = entriesByStemDay.get(sd);
    const candIsRaw = getMediaFormatRank(photo.fileName) >= 2;
    if (byStem && typeof byStem.isRaw === "boolean" && byStem.isRaw !== candIsRaw) {
      return byStem;
    }
  }
  return null;
}

/**
 * Pre-download filter for cloud sources (e.g. Google Drive `image.canon`) so
 * already-skipped or already-delivered 30 MB `.CR3`s are never re-downloaded.
 */
export function filterUnprocessedCloudItems<
  T extends { id: string; name: string; size: number; createdTime?: string | null; modifiedTime?: string | null }
>(items: readonly T[], providerPrefix = "gdrive"): { fresh: T[]; skippedCount: number } {
  ensureLoaded();
  const fresh: T[] = [];
  let skippedCount = 0;
  for (const item of items) {
    const hit = lookupProcessedPhoto(
      {
        fileName: item.name,
        capturedAt: item.createdTime ?? item.modifiedTime ?? null,
        fileSize: item.size,
      },
      `${providerPrefix}:${item.id}`
    );
    if (hit) skippedCount += 1;
    else fresh.push(item);
  }
  return { fresh, skippedCount };
}

export function getProcessedLedgerCounts(): {
  skipped: number;
  delivered: number;
  total: number;
} {
  ensureLoaded();
  const uniqueSkipped = new Set<string>();
  const uniqueDelivered = new Set<string>();
  for (const e of entriesByKey.values()) {
    const dedup = e.nameSizeKey ?? e.stemDayKey ?? e.key;
    if (e.disposition === "delivered") uniqueDelivered.add(dedup);
    else uniqueSkipped.add(dedup);
  }
  return {
    skipped: uniqueSkipped.size,
    delivered: uniqueDelivered.size,
    total: uniqueSkipped.size + uniqueDelivered.size,
  };
}

export function clearProcessedLedger(): void {
  loaded = true;
  entriesByKey = new Map();
  entriesByNameSize = new Map();
  entriesByStemDay = new Map();
  if (saveTimer !== null) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(LEDGER_STORAGE_KEY);
      localStorage.removeItem(LEGACY_DISCARD_KEY);
    }
  } catch {
    // ignore
  }
  emitChange();
}

export function resetProcessedLedgerForTests(): void {
  loaded = false;
  entriesByKey = new Map();
  entriesByNameSize = new Map();
  entriesByStemDay = new Map();
  if (saveTimer !== null) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(LEDGER_STORAGE_KEY);
      localStorage.removeItem(LEGACY_DISCARD_KEY);
    }
  } catch {
    // ignore
  }
}
