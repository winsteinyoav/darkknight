import type { PhotoRecord } from "../types/darkknight";
import type {
  PipelineDestinationKind,
  ProcessedDisposition,
  ProcessedPhotoEntry,
} from "../types/pipeline";
import { getMediaFormatRank, normalizeMediaStem } from "./rawPairDedupe";

const LEDGER_STORAGE_KEY = "dk_processed_ledger_v2";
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

function normalizeLedgerTimestamp(raw?: string | null): string | null {
  const s = (raw ?? "").trim();
  if (!s) return null;
  if (/^\d{4}:\d{2}:\d{2}\s/.test(s)) {
    return `${s.slice(0, 4)}-${s.slice(5, 7)}-${s.slice(8, 10)}T${s.slice(11)}`;
  }
  return s;
}

export function normalizeLedgerContentHash(raw?: string | null): string | null {
  const clean = (raw ?? "").trim().toLowerCase();
  return clean.length > 0 ? clean : null;
}

export function buildLedgerStemDayKey(
  fileName: string,
  capturedAt?: string | null
): string | null {
  const stem = normalizeMediaStem(fileName);
  const normTs = normalizeLedgerTimestamp(capturedAt);
  const day = (normTs || "").slice(0, 10);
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

function removeEntryFromIndexes(
  key: string,
  dispositionFilter?: ProcessedDisposition
): boolean {
  const existing = entriesByKey.get(key);
  if (!existing) return false;
  if (dispositionFilter && existing.disposition !== dispositionFilter) return false;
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
 * optional cloud `sourceUid` (e.g. `gdrive:<fileId>`), and optional `contentHash` (`sha256:...` / `md5:...`).
 */
export function recordProcessedPhoto(
  photo: Partial<Pick<PhotoRecord, "id" | "contentHash">> &
    Pick<PhotoRecord, "fileName" | "capturedAt" | "fileSize">,
  disposition: ProcessedDisposition,
  extra?: {
    sourceUid?: string | null;
    contentHash?: string | null;
    destinationKind?: PipelineDestinationKind | null;
    editHash?: string | null;
  }
): void {
  ensureLoaded();
  const now = new Date().toISOString();
  const fp = buildLedgerFingerprint(photo);
  const ns = buildLedgerNameSizeKey(photo);
  const sd = buildLedgerStemDayKey(photo.fileName, photo.capturedAt);
  const hash = normalizeLedgerContentHash(extra?.contentHash ?? photo.contentHash);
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
  if (hash) indexEntry({ key: `hash:${hash}`, ...baseFields });
  scheduleSave();
}

/**
 * Removes ledger entries matching this photo (e.g. on Undo or promoting Skipped -> Approve).
 * When `dispositionFilter` is provided (e.g. `"skipped"`), entries with a different disposition
 * (such as permanent `"delivered"` receipts) are strictly preserved.
 */
export function forgetProcessedPhoto(
  photo: Partial<Pick<PhotoRecord, "id" | "contentHash" | "sourceUid">> &
    Pick<PhotoRecord, "fileName" | "capturedAt" | "fileSize">,
  dispositionFilter?: ProcessedDisposition
): void;
export function forgetProcessedPhoto(
  photo: Partial<Pick<PhotoRecord, "id" | "contentHash" | "sourceUid">> &
    Pick<PhotoRecord, "fileName" | "capturedAt" | "fileSize">,
  sourceUid?: string | null,
  contentHash?: string | null,
  dispositionFilter?: ProcessedDisposition
): void;
export function forgetProcessedPhoto(
  photo: Partial<Pick<PhotoRecord, "id" | "contentHash" | "sourceUid">> &
    Pick<PhotoRecord, "fileName" | "capturedAt" | "fileSize">,
  arg2?: string | null,
  arg3?: string | null,
  arg4?: ProcessedDisposition
): void {
  ensureLoaded();
  let sourceUid: string | null | undefined;
  let contentHash: string | null | undefined;
  let filter: ProcessedDisposition | undefined = arg4;
  if (arg2 === "skipped" || arg2 === "delivered") {
    filter = arg2;
    sourceUid = photo.sourceUid ?? null;
  } else {
    sourceUid = arg2 ?? photo.sourceUid ?? null;
    if (arg3 === "skipped" || arg3 === "delivered") {
      filter = arg3;
    } else {
      contentHash = arg3;
    }
  }

  let changed = false;
  if (photo.id && removeEntryFromIndexes(`id:${photo.id}`, filter)) changed = true;
  const fp = buildLedgerFingerprint(photo);
  if (fp && removeEntryFromIndexes(`fp:${fp}`, filter)) changed = true;
  if (sourceUid && removeEntryFromIndexes(`src:${sourceUid}`, filter)) changed = true;
  const hash = normalizeLedgerContentHash(contentHash ?? photo.contentHash);
  if (hash && removeEntryFromIndexes(`hash:${hash}`, filter)) changed = true;

  const ns = buildLedgerNameSizeKey(photo);
  if (ns) {
    const matches = entriesByNameSize.get(ns)?.slice() ?? [];
    for (const m of matches) {
      if (removeEntryFromIndexes(m.key, filter)) changed = true;
    }
  }
  const sd = buildLedgerStemDayKey(photo.fileName, photo.capturedAt);
  if (sd) {
    const cur = entriesByStemDay.get(sd);
    if (cur && removeEntryFromIndexes(cur.key, filter)) changed = true;
  }
  if (changed) scheduleSave();
}

/**
 * Looks up whether a photo has already been processed (`skipped` or `delivered`).
 * Checks immutable `sourceUid` and cryptographic/MD5 `contentHash` first, then enforces
 * calendar-day guarding on `name|size` fallback so two distinct shoots reusing `IMG_0001.CR3`
 * on different dates never collide.
 */
export function lookupProcessedPhoto(
  photo: Partial<Pick<PhotoRecord, "id" | "contentHash">> &
    Pick<PhotoRecord, "fileName" | "capturedAt" | "fileSize">,
  sourceUid?: string | null,
  contentHash?: string | null
): ProcessedPhotoEntry | null {
  ensureLoaded();
  if (sourceUid) {
    const bySrc = entriesByKey.get(`src:${sourceUid}`);
    if (bySrc) return bySrc;
  }
  const hash = normalizeLedgerContentHash(contentHash ?? photo.contentHash);
  if (hash) {
    const byHash = entriesByKey.get(`hash:${hash}`);
    if (byHash) return byHash;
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
      const candDay = (normalizeLedgerTimestamp(photo.capturedAt) || "").slice(0, 10);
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
 * already-skipped or already-delivered 30 MB `.CR3`s, cross-day upload RAW+JPEG twins,
 * and renamed MD5 copies are never re-downloaded.
 */
export function filterUnprocessedCloudItems<
  T extends {
    id: string;
    name: string;
    size: number;
    capturedTime?: string | null;
    createdTime?: string | null;
    modifiedTime?: string | null;
    md5Checksum?: string | null;
  }
>(items: readonly T[], providerPrefix = "gdrive"): { fresh: T[]; skippedCount: number } {
  ensureLoaded();
  const fresh: T[] = [];
  let skippedCount = 0;
  for (const item of items) {
    const capturedAt =
      normalizeLedgerTimestamp(item.capturedTime) ??
      item.createdTime ??
      item.modifiedTime ??
      null;
    const rawMd5 = (item.md5Checksum ?? "").trim().toLowerCase();
    const contentHash = rawMd5
      ? rawMd5.startsWith("md5:")
        ? rawMd5
        : `md5:${rawMd5}`
      : null;
    const hit = lookupProcessedPhoto(
      {
        fileName: item.name,
        capturedAt,
        fileSize: item.size,
        contentHash,
      },
      `${providerPrefix}:${item.id}`,
      contentHash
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
    }
  } catch {
    // ignore
  }
}
