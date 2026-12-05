import { useSyncExternalStore } from "react";
import {
  EditSettings,
  PhotoRecord,
  createDefaultEditSettings,
  hasEdits,
} from "../types/darkknight";
import { computeDeepAutoEnhance } from "../engine/sceneAutoEnhance";
import { isJsdomEnv } from "../engine/previewImageCache";
import { decodeDataUrlToSmallRgba } from "./backend/browserExport";
import type { BackendService } from "./backend/types";

const HANDLED_STORAGE_KEY = "dk_triage_auto_enhanced_v1";
const MAX_TRACKED_IDS = 4000;

export interface TriageAutoEnhanceStatus {
  active: boolean;
  completed: number;
  total: number;
}

let status: TriageAutoEnhanceStatus = { active: false, completed: 0, total: 0 };
const listeners = new Set<() => void>();
const inFlightIds = new Set<string>();
let handledCache: Set<string> | null = null;
let queueChain: Promise<void> = Promise.resolve();
let persistTimer: ReturnType<typeof setTimeout> | null = null;

function emit(): void {
  for (const fn of listeners) fn();
}

function loadHandledSet(): Set<string> {
  if (handledCache) return handledCache;
  const set = new Set<string>();
  try {
    const raw =
      typeof localStorage !== "undefined"
        ? localStorage.getItem(HANDLED_STORAGE_KEY)
        : null;
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const id of parsed) {
          if (typeof id === "string" && id.length > 0) set.add(id);
        }
      }
    }
  } catch {
    // ignore storage errors
  }
  handledCache = set;
  return set;
}

function flushHandledSetNow(): void {
  if (!handledCache) return;
  try {
    if (typeof localStorage === "undefined") return;
    const arr = Array.from(handledCache);
    const trimmed =
      arr.length > MAX_TRACKED_IDS ? arr.slice(arr.length - MAX_TRACKED_IDS) : arr;
    localStorage.setItem(HANDLED_STORAGE_KEY, JSON.stringify(trimmed));
  } catch {
    // ignore quota errors
  }
}

function schedulePersistHandledSet(): void {
  if (persistTimer !== null) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    flushHandledSetNow();
  }, 250);
}

export function isAutoEnhanceHandled(photoId: string): boolean {
  return loadHandledSet().has(photoId);
}

/**
 * Records that a photo has been auto-enhanced (or intentionally reset/edited by the user)
 * so the pre-filtration queue never overwrites manual decisions.
 */
export function markAutoEnhanceHandled(photoId: string): void {
  if (!photoId) return;
  const set = loadHandledSet();
  if (!set.has(photoId)) {
    set.add(photoId);
    schedulePersistHandledSet();
  }
}

export function resetTriageAutoEnhanceStateForTests(): void {
  if (persistTimer !== null) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  handledCache = new Set<string>();
  inFlightIds.clear();
  queueChain = Promise.resolve();
  status = { active: false, completed: 0, total: 0 };
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(HANDLED_STORAGE_KEY);
    }
  } catch {
    // ignore
  }
  emit();
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function getSnapshot(): TriageAutoEnhanceStatus {
  return status;
}

export function useTriageAutoEnhanceStatus(): TriageAutoEnhanceStatus {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/**
 * Computes tasteful, non-destructive scene-adaptive Auto-Enhance edits for a single photo
 * from a small 160x120 thumbnail RGBA buffer (~76 KB RAM — iPhone-safe!).
 */
export async function computePhotoAutoEnhanceEdits(
  photo: PhotoRecord,
  backend: BackendService,
  cachedThumbUrl?: string | null
): Promise<EditSettings | null> {
  if (typeof document === "undefined" || isJsdomEnv()) return null;
  let dataUrl = cachedThumbUrl?.trim() || "";
  if (!dataUrl) {
    try {
      const resp = await backend.getPhotoThumbnail(photo.id);
      dataUrl = resp?.dataUrl?.trim() || "";
    } catch {
      return null;
    }
  }
  if (!dataUrl) return null;
  const decoded = await decodeDataUrlToSmallRgba(dataUrl, 160);
  if (!decoded || decoded.width < 8 || decoded.height < 8) return null;
  const result = computeDeepAutoEnhance(
    decoded.rgba,
    decoded.width,
    decoded.height,
    photo.edits,
    "balanced"
  );
  return result.edits;
}

/**
 * Enqueues all unedited, not-yet-processed photos for serialized background Auto-Enhance
 * prior to filtration. Re-checks live handled/edits status right before decoding & writing
 * so manual edits or Auto toggles are NEVER overwritten.
 */
export function enqueuePreFiltrationAutoEnhance(params: {
  photos: readonly PhotoRecord[];
  backend: BackendService;
  getCachedThumbUrl?: (photoId: string) => string | null;
  getLatestPhoto?: (photoId: string) => PhotoRecord | null;
  onPhotoEnhanced: (updated: PhotoRecord) => void;
  signal?: AbortSignal;
}): void {
  if (typeof document === "undefined" || isJsdomEnv()) return;
  if (params.signal?.aborted) return;
  const handled = loadHandledSet();
  const candidates = params.photos.filter(
    (p) => !handled.has(p.id) && !inFlightIds.has(p.id) && !hasEdits(p.edits)
  );
  if (candidates.length === 0) return;

  for (const p of candidates) inFlightIds.add(p.id);
  status = {
    active: true,
    completed: status.active ? status.completed : 0,
    total: (status.active ? status.total : 0) + candidates.length,
  };
  emit();

  queueChain = queueChain
    .then(async () => {
      for (const snapshot of candidates) {
        let skipped = false;
        try {
          if (params.signal?.aborted) {
            skipped = true;
            continue;
          }
          // Re-check live state before decoding so manual toggles/edits win
          const live = params.getLatestPhoto?.(snapshot.id) ?? snapshot;
          if (isAutoEnhanceHandled(snapshot.id) || hasEdits(live.edits)) {
            skipped = true;
            continue;
          }

          const enhanced = await computePhotoAutoEnhanceEdits(
            live,
            params.backend,
            params.getCachedThumbUrl?.(snapshot.id)
          );
          if (params.signal?.aborted) {
            skipped = true;
            continue;
          }

          // Re-check live state right before persisting
          const liveAfter = params.getLatestPhoto?.(snapshot.id) ?? live;
          if (isAutoEnhanceHandled(snapshot.id) || hasEdits(liveAfter.edits)) {
            skipped = true;
            continue;
          }

          markAutoEnhanceHandled(snapshot.id);
          if (enhanced && hasEdits(enhanced)) {
            const updated = await params.backend.updatePhotoEdits(
              snapshot.id,
              enhanced
            );
            // Always patch UI state when DB write succeeded so UI/DB stay in sync
            params.onPhotoEnhanced(updated);
          }
        } catch {
          if (!params.signal?.aborted) markAutoEnhanceHandled(snapshot.id);
        } finally {
          inFlightIds.delete(snapshot.id);
          if (skipped) {
            status = {
              active: inFlightIds.size > 0,
              completed: status.completed,
              total: Math.max(status.completed, status.total - 1),
            };
          } else {
            status = {
              active: inFlightIds.size > 0,
              completed: status.completed + 1,
              total: status.total,
            };
          }
          if (!status.active) {
            status = { active: false, completed: 0, total: 0 };
          }
          emit();
        }
        // Yield briefly to UI/WebGL main thread between photos on mobile
        await new Promise<void>((r) => setTimeout(r, 12));
      }
      flushHandledSetNow();
      if (inFlightIds.size === 0 && status.active) {
        status = { active: false, completed: 0, total: 0 };
        emit();
      }
    })
    .catch(() => {
      inFlightIds.clear();
      status = { active: false, completed: 0, total: 0 };
      emit();
    });
}

/**
 * 1-tap Auto-Enhance On/Off helper for the active Inbox photo.
 */
export async function togglePhotoAutoEnhance(params: {
  photo: PhotoRecord;
  backend: BackendService;
  cachedThumbUrl?: string | null;
  onUpdated: (updated: PhotoRecord) => void;
}): Promise<"applied" | "reset" | "skipped"> {
  const { photo, backend, cachedThumbUrl, onUpdated } = params;
  markAutoEnhanceHandled(photo.id);
  flushHandledSetNow();
  if (hasEdits(photo.edits)) {
    const resetEdits = createDefaultEditSettings();
    const updated = await backend.updatePhotoEdits(photo.id, resetEdits);
    onUpdated(updated);
    return "reset";
  }
  const enhanced = await computePhotoAutoEnhanceEdits(photo, backend, cachedThumbUrl);
  if (!enhanced) return "skipped";
  const updated = await backend.updatePhotoEdits(photo.id, enhanced);
  onUpdated(updated);
  return "applied";
}
