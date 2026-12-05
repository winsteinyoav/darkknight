import type { PhotoRecord } from "../types/darkknight";
import type { BackendService } from "./backend/types";
import {
  forgetProcessedPhoto,
  recordProcessedPhoto,
} from "./processedLedger";

const DISCARD_MEMORY_KEY = "dk_discard_memory_v1";
const MAX_REMEMBERED_DISCARDS = 10_000;

interface StoredDiscardMemory {
  ids: string[];
  fingerprints: string[];
  nameSizes?: string[];
}

let cachedIds: Set<string> | null = null;
let cachedFingerprints: Set<string> | null = null;
let cachedNameSizes: Set<string> | null = null;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
let unloadListenersWired = false;

function wireUnloadFlushListeners(): void {
  if (unloadListenersWired || typeof window === "undefined") return;
  unloadListenersWired = true;
  const flushIfPending = () => {
    if (saveTimer !== null) {
      flushDiscardMemoryNow();
    }
  };
  window.addEventListener("pagehide", flushIfPending);
  window.addEventListener("beforeunload", flushIfPending);
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) flushIfPending();
    });
  }
}

function ensureLoaded(): {
  ids: Set<string>;
  fingerprints: Set<string>;
  nameSizes: Set<string>;
} {
  if (cachedIds && cachedFingerprints && cachedNameSizes) {
    return {
      ids: cachedIds,
      fingerprints: cachedFingerprints,
      nameSizes: cachedNameSizes,
    };
  }
  const ids = new Set<string>();
  const fingerprints = new Set<string>();
  const nameSizes = new Set<string>();
  try {
    const raw =
      typeof localStorage !== "undefined"
        ? localStorage.getItem(DISCARD_MEMORY_KEY)
        : null;
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<StoredDiscardMemory>;
      if (Array.isArray(parsed.ids)) {
        for (const id of parsed.ids) {
          if (typeof id === "string" && id.length > 0) ids.add(id);
        }
      }
      if (Array.isArray(parsed.fingerprints)) {
        for (const fp of parsed.fingerprints) {
          if (typeof fp !== "string" || fp.length === 0) continue;
          if (fp.startsWith("ns:")) nameSizes.add(fp.slice(3));
          else fingerprints.add(fp);
        }
      }
      if (Array.isArray(parsed.nameSizes)) {
        for (const ns of parsed.nameSizes) {
          if (typeof ns === "string" && ns.length > 0) nameSizes.add(ns);
        }
      }
    }
  } catch {
    // Ignore storage read errors
  }
  cachedIds = ids;
  cachedFingerprints = fingerprints;
  cachedNameSizes = nameSizes;
  wireUnloadFlushListeners();
  return { ids, fingerprints, nameSizes };
}

function trimCap(arr: string[]): string[] {
  return arr.length > MAX_REMEMBERED_DISCARDS
    ? arr.slice(arr.length - MAX_REMEMBERED_DISCARDS)
    : arr;
}

function flushNow(): void {
  if (!cachedIds || !cachedFingerprints || !cachedNameSizes) return;
  try {
    if (typeof localStorage === "undefined") return;
    const payload: StoredDiscardMemory = {
      ids: trimCap(Array.from(cachedIds)),
      fingerprints: trimCap(Array.from(cachedFingerprints)),
      nameSizes: trimCap(Array.from(cachedNameSizes)),
    };
    localStorage.setItem(DISCARD_MEMORY_KEY, JSON.stringify(payload));
  } catch {
    // Ignore quota errors
  }
}

function scheduleSave(): void {
  if (saveTimer !== null) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    flushNow();
  }, 150);
}

/** Clears both RAM sets and localStorage so Reset Sync History never resurrects cleared skips. */
export function clearDiscardMemory(): void {
  if (saveTimer !== null) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  cachedIds = new Set();
  cachedFingerprints = new Set();
  cachedNameSizes = new Set();
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(DISCARD_MEMORY_KEY);
    }
  } catch {
    // ignore
  }
}

/**
 * Deterministic fingerprint for cross-session Discard Memory:
 * `(lowercase filename | capture timestamp | file size)`.
 * Requires non-empty filename so anonymous/corrupt entries never collide.
 */
export function buildDiscardFingerprint(
  photo: Pick<PhotoRecord, "fileName" | "capturedAt" | "fileSize">
): string {
  const name = (photo.fileName || "").trim().toLowerCase();
  if (!name) return "";
  const captured = (photo.capturedAt || "").trim();
  const size = Math.max(0, Math.round(photo.fileSize || 0));
  return `${name}|${captured}|${size}`;
}

function buildNameSizeKey(
  photo: Pick<PhotoRecord, "fileName" | "fileSize">
): string | null {
  const name = (photo.fileName || "").trim().toLowerCase();
  const size = Math.max(0, Math.round(photo.fileSize || 0));
  if (!name || size <= 0) return null;
  return `${name}|${size}`;
}

export function rememberDiscardedPhoto(
  photo: Pick<PhotoRecord, "id" | "fileName" | "capturedAt" | "fileSize"> & {
    sourceUid?: string | null;
  }
): void {
  const { ids, fingerprints, nameSizes } = ensureLoaded();
  let changed = false;
  if (photo.id && !ids.has(photo.id)) {
    ids.add(photo.id);
    changed = true;
  }
  const fp = buildDiscardFingerprint(photo);
  if (fp && !fingerprints.has(fp)) {
    fingerprints.add(fp);
    changed = true;
  }
  const nsKey = buildNameSizeKey(photo);
  if (nsKey && !nameSizes.has(nsKey)) {
    nameSizes.add(nsKey);
    changed = true;
  }
  if (changed) scheduleSave();
  recordProcessedPhoto(photo, "skipped", { sourceUid: photo.sourceUid ?? null });
}

export function forgetDiscardedPhoto(
  photo: Pick<PhotoRecord, "id" | "fileName" | "capturedAt" | "fileSize"> & {
    sourceUid?: string | null;
  }
): void {
  const { ids, fingerprints, nameSizes } = ensureLoaded();
  let changed = false;
  if (photo.id && ids.delete(photo.id)) changed = true;
  const fp = buildDiscardFingerprint(photo);
  if (fp && fingerprints.delete(fp)) changed = true;

  // Also purge matching name|size and any timestamp variants (name|*|size) so
  // promoting a photo back to Keep never leaves an orphan fingerprint behind!
  const nsKey = buildNameSizeKey(photo);
  if (nsKey) {
    if (nameSizes.delete(nsKey)) changed = true;
    const name = (photo.fileName || "").trim().toLowerCase();
    const sizeStr = String(Math.max(0, Math.round(photo.fileSize || 0)));
    const prefix = `${name}|`;
    const suffix = `|${sizeStr}`;
    for (const existing of Array.from(fingerprints)) {
      if (existing.startsWith(prefix) && existing.endsWith(suffix)) {
        fingerprints.delete(existing);
        changed = true;
      }
    }
  }
  if (changed) scheduleSave();
  forgetProcessedPhoto(photo, photo.sourceUid ?? null);
}

export function isPhotoRememberedDiscarded(
  photo: Partial<Pick<PhotoRecord, "id">> &
    Pick<PhotoRecord, "fileName" | "capturedAt" | "fileSize">
): boolean {
  const { ids, fingerprints, nameSizes } = ensureLoaded();
  if (photo.id && ids.has(photo.id)) return true;
  const fp = buildDiscardFingerprint(photo);
  if (fp && fingerprints.has(fp)) return true;

  const nsKey = buildNameSizeKey(photo);
  if (!nsKey || !nameSizes.has(nsKey)) return false;

  // Guard against false positives when two distinct shoots have different EXIF dates:
  // If we stored an exact fingerprint for this name+size with a DIFFERENT calendar day,
  // do not match via name|size fallback! (Same day or missing timestamp matches cleanly.)
  const candDate = (photo.capturedAt || "").trim().slice(0, 10);
  if (candDate.length === 10) {
    const name = (photo.fileName || "").trim().toLowerCase();
    const sizeStr = String(Math.max(0, Math.round(photo.fileSize || 0)));
    const prefix = `${name}|`;
    const suffix = `|${sizeStr}`;
    let sawSameNameSizeWithDate = false;
    let sawMatchingDay = false;
    for (const existing of fingerprints) {
      if (existing.startsWith(prefix) && existing.endsWith(suffix)) {
        const storedTs = existing.slice(prefix.length, existing.length - suffix.length);
        if (storedTs.length >= 10) {
          sawSameNameSizeWithDate = true;
          if (storedTs.slice(0, 10) === candDate) {
            sawMatchingDay = true;
            break;
          }
        }
      }
    }
    if (sawSameNameSizeWithDate && !sawMatchingDay) {
      return false;
    }
  }
  return true;
}

/**
 * Applies persistent Discard Memory non-destructively to newly imported or
 * Google Drive Vault-synced photos (marks remembered discards as `"reject"`).
 */
export async function applyDiscardMemoryToImportedPhotos(
  photos: readonly PhotoRecord[],
  backend: Pick<BackendService, "updatePhotoMetadata">
): Promise<number> {
  const rememberedIds = photos
    .filter((p) => p.flag === "none" && isPhotoRememberedDiscarded(p))
    .map((p) => p.id);
  if (rememberedIds.length === 0) return 0;
  await Promise.all(
    rememberedIds.map((id) =>
      backend.updatePhotoMetadata(id, { flag: "reject" }).catch(() => null)
    )
  );
  return rememberedIds.length;
}

export function getRememberedDiscardCount(): number {
  const { fingerprints, ids } = ensureLoaded();
  return Math.max(fingerprints.size, ids.size);
}

export function flushDiscardMemoryNow(): void {
  if (saveTimer !== null) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  flushNow();
}

export function resetDiscardMemoryForTests(): void {
  if (saveTimer !== null) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  cachedIds = new Set<string>();
  cachedFingerprints = new Set<string>();
  cachedNameSizes = new Set<string>();
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(DISCARD_MEMORY_KEY);
    }
  } catch {
    // ignore
  }
}
