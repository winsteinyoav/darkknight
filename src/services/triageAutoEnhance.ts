import { useSyncExternalStore } from "react";
import {
  EditSettings,
  PhotoRecord,
  createDefaultEditSettings,
  hasEdits,
} from "../types/darkknight";
import {
  AutoStyle,
  computeDeepAutoEnhance,
} from "../engine/sceneAutoEnhance";
import { detectHorizonAngle } from "../engine/autoStraighten";
import { isJsdomEnv } from "../engine/previewImageCache";
import { decodeDataUrlToSmallRgba } from "./backend/browserExport";
import type { BackendService } from "./backend/types";

export type InboxAutoLook = "balanced" | "natural" | "vivid" | "filmic" | "bw";

export const INBOX_AUTO_LOOKS: ReadonlyArray<{
  key: InboxAutoLook;
  label: string;
}> = [
  { key: "balanced", label: "Balanced" },
  { key: "natural", label: "Natural" },
  { key: "vivid", label: "Vivid" },
  { key: "filmic", label: "Filmic" },
  { key: "bw", label: "B&W" },
];

const HANDLED_STORAGE_KEY = "dk_triage_auto_enhanced_v1";
const PREFERRED_LOOK_KEY = "dk_preferred_auto_look_v1";
const MAX_TRACKED_IDS = 4000;

export function getPreferredAutoLook(): InboxAutoLook {
  try {
    const raw =
      typeof localStorage !== "undefined"
        ? localStorage.getItem(PREFERRED_LOOK_KEY)
        : null;
    if (
      raw === "balanced" ||
      raw === "natural" ||
      raw === "vivid" ||
      raw === "filmic" ||
      raw === "bw"
    ) {
      return raw;
    }
  } catch {
    // ignore
  }
  return "balanced";
}

export function setPreferredAutoLook(look: InboxAutoLook): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(PREFERRED_LOOK_KEY, look);
    }
  } catch {
    // ignore
  }
}

export interface TriageAutoEnhanceStatus {
  active: boolean;
  completed: number;
  total: number;
}

let status: TriageAutoEnhanceStatus = { active: false, completed: 0, total: 0 };
const listeners = new Set<() => void>();
const inFlightIds = new Map<string, symbol>();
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
 * Returns true if the photo has tone/color/effect edits (excluding crop/straighten/
 * rotation/flip geometry) so 1-tap Level never masquerades as Auto-Enhance and toggling
 * Auto off never wipes user leveling/crop.
 */
export function hasToneOrColorEdits(edits: EditSettings): boolean {
  const d = createDefaultEditSettings();
  return hasEdits({
    ...edits,
    cropX: d.cropX,
    cropY: d.cropY,
    cropW: d.cropW,
    cropH: d.cropH,
    straighten: d.straighten,
    rotation: d.rotation,
    flipH: d.flipH,
    flipV: d.flipV,
  });
}

function preserveGeometryFields(source: EditSettings, target: EditSettings): EditSettings {
  return {
    ...target,
    cropX: source.cropX,
    cropY: source.cropY,
    cropW: source.cropW,
    cropH: source.cropH,
    straighten: source.straighten,
    rotation: source.rotation,
    flipH: source.flipH,
    flipV: source.flipV,
  };
}

/**
 * Computes tasteful, non-destructive scene-adaptive Auto-Enhance edits for a single photo
 * from a small 160x120 thumbnail RGBA buffer (~76 KB RAM — iPhone-safe!).
 */
export async function computePhotoAutoEnhanceEdits(
  photo: PhotoRecord,
  backend: BackendService,
  cachedThumbUrl?: string | null,
  look?: InboxAutoLook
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
  const chosenLook = look ?? getPreferredAutoLook();
  const baseStyle: AutoStyle = chosenLook === "bw" ? "filmic" : chosenLook;
  const baseEdits = preserveGeometryFields(photo.edits, createDefaultEditSettings());
  const result = computeDeepAutoEnhance(
    decoded.rgba,
    decoded.width,
    decoded.height,
    baseEdits,
    baseStyle
  );
  if (chosenLook === "bw") {
    return {
      ...result.edits,
      bwEnabled: true,
      saturation: 0,
      vibrance: 0,
      contrast: Math.min(100, result.edits.contrast + 12),
    };
  }
  return { ...result.edits, bwEnabled: false };
}

/**
 * Enqueues all unedited, not-yet-processed photos for serialized background Auto-Enhance
 * prior to filtration. Re-checks live handled/edits status right before decoding & writing
 * so manual edits or Auto toggles are NEVER overwritten.
 */
export function enqueuePreFiltrationAutoEnhance(params: {
  photos: readonly PhotoRecord[];
  priorityPhotoIds?: readonly string[];
  backend: BackendService;
  getCachedThumbUrl?: (photoId: string) => string | null;
  getLatestPhoto?: (photoId: string) => PhotoRecord | null;
  onPhotoEnhanced: (updated: PhotoRecord) => void;
  signal?: AbortSignal;
}): void {
  if (typeof document === "undefined" || isJsdomEnv()) return;
  if (params.signal?.aborted) return;
  const handled = loadHandledSet();
  const priorityRank = new Map<string, number>();
  if (params.priorityPhotoIds) {
    params.priorityPhotoIds.forEach((id, idx) => {
      if (!priorityRank.has(id)) priorityRank.set(id, idx);
    });
  }
  const candidates = params.photos
    .filter(
      (p) =>
        p.flag !== "reject" &&
        !handled.has(p.id) &&
        !inFlightIds.has(p.id) &&
        !hasToneOrColorEdits(p.edits)
    )
    .sort((a, b) => {
      const ra = priorityRank.get(a.id) ?? Number.MAX_SAFE_INTEGER;
      const rb = priorityRank.get(b.id) ?? Number.MAX_SAFE_INTEGER;
      return ra - rb;
    });
  if (candidates.length === 0) return;

  const batchToken = Symbol("autoEnhanceBatch");
  for (const p of candidates) inFlightIds.set(p.id, batchToken);
  status = {
    active: true,
    completed: status.active ? status.completed : 0,
    total: (status.active ? status.total : 0) + candidates.length,
  };
  emit();

  // Release ONLY this batch's entries on abort so a newer mount's Batch #2 is never wiped!
  const onAbort = () => {
    for (const p of candidates) {
      if (inFlightIds.get(p.id) === batchToken) inFlightIds.delete(p.id);
    }
  };
  params.signal?.addEventListener("abort", onAbort, { once: true });

  queueChain = queueChain
    .then(async () => {
      for (const snapshot of candidates) {
        let skipped = false;
        try {
          if (params.signal?.aborted) {
            skipped = true;
            continue;
          }
          // Re-check live state before decoding so discarded photos & manual edits win
          const live = params.getLatestPhoto?.(snapshot.id) ?? snapshot;
          if (
            live.flag === "reject" ||
            isAutoEnhanceHandled(snapshot.id) ||
            hasToneOrColorEdits(live.edits)
          ) {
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
          // Never permanently blacklist a photo if thumbnail decode transiently returned null
          if (!enhanced) {
            skipped = true;
            continue;
          }

          // Re-check live state right before persisting
          const liveAfter = params.getLatestPhoto?.(snapshot.id) ?? live;
          if (
            liveAfter.flag === "reject" ||
            isAutoEnhanceHandled(snapshot.id) ||
            hasToneOrColorEdits(liveAfter.edits)
          ) {
            skipped = true;
            continue;
          }

          markAutoEnhanceHandled(snapshot.id);
          if (hasToneOrColorEdits(enhanced)) {
            const merged = preserveGeometryFields(liveAfter.edits, enhanced);
            const updated = await params.backend.updatePhotoEdits(
              snapshot.id,
              merged
            );
            // Always patch root CatalogProvider when DB write succeeded so UI & DB stay in sync
            params.onPhotoEnhanced(updated);
          }
        } catch {
          // Transient error: allow retry on next pass instead of permanently blacklisting
          skipped = true;
        } finally {
          const owned = inFlightIds.get(snapshot.id) === batchToken;
          if (owned) inFlightIds.delete(snapshot.id);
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
        // Yield to UI/WebGL main thread between background photos so swiping stays locked at 60fps
        await new Promise<void>((r) => {
          const ric = (window as unknown as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => void }).requestIdleCallback;
          if (typeof ric === "function") ric(() => r(), { timeout: 32 });
          else setTimeout(r, 8);
        });
      }
      params.signal?.removeEventListener("abort", onAbort);
      flushHandledSetNow();
      if (inFlightIds.size === 0 && status.active) {
        status = { active: false, completed: 0, total: 0 };
        emit();
      }
    })
    .catch(() => {
      params.signal?.removeEventListener("abort", onAbort);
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
  look?: InboxAutoLook;
  onUpdated: (updated: PhotoRecord) => void;
}): Promise<"applied" | "reset" | "skipped"> {
  const { photo, backend, cachedThumbUrl, look, onUpdated } = params;
  markAutoEnhanceHandled(photo.id);
  flushHandledSetNow();
  if (hasToneOrColorEdits(photo.edits)) {
    const resetEdits = preserveGeometryFields(
      photo.edits,
      createDefaultEditSettings()
    );
    const updated = await backend.updatePhotoEdits(photo.id, resetEdits);
    onUpdated(updated);
    return "reset";
  }
  const enhanced = await computePhotoAutoEnhanceEdits(
    photo,
    backend,
    cachedThumbUrl,
    look
  );
  if (!enhanced) return "skipped";
  const updated = await backend.updatePhotoEdits(photo.id, enhanced);
  onUpdated(updated);
  return "applied";
}

/**
 * 1-tap Look Pill switch directly in Inbox (Balanced / Natural / Vivid / Filmic / B&W).
 * Preserves crop/leveling and persists your preferred default look for future imports.
 */
export async function applyInboxAutoLook(params: {
  photo: PhotoRecord;
  look: InboxAutoLook;
  backend: BackendService;
  cachedThumbUrl?: string | null;
  onUpdated: (updated: PhotoRecord) => void;
}): Promise<boolean> {
  const { photo, look, backend, cachedThumbUrl, onUpdated } = params;
  markAutoEnhanceHandled(photo.id);
  flushHandledSetNow();
  const enhanced = await computePhotoAutoEnhanceEdits(
    photo,
    backend,
    cachedThumbUrl,
    look
  );
  if (!enhanced) return false;
  setPreferredAutoLook(look);
  const updated = await backend.updatePhotoEdits(photo.id, enhanced);
  onUpdated(updated);
  return true;
}

/**
 * 1-tap Auto-Level right in Inbox (<4ms horizon detection) with toggle-back to 0°.
 * Never marks tone Auto-Enhance as handled so leveling stays orthogonal to tone/look.
 */
export async function toggleInboxAutoLevel(params: {
  photo: PhotoRecord;
  backend: BackendService;
  cachedThumbUrl?: string | null;
  onUpdated: (updated: PhotoRecord) => void;
}): Promise<{ state: "leveled" | "reset" | "already-level"; angleDeg: number }> {
  const { photo, backend, cachedThumbUrl, onUpdated } = params;
  if (Math.abs(photo.edits.straighten) > 0.05) {
    const updated = await backend.updatePhotoEdits(photo.id, {
      ...photo.edits,
      straighten: 0,
    });
    onUpdated(updated);
    return { state: "reset", angleDeg: 0 };
  }
  let dataUrl = cachedThumbUrl?.trim() || "";
  if (!dataUrl && typeof document !== "undefined" && !isJsdomEnv()) {
    try {
      const resp = await backend.getPhotoThumbnail(photo.id);
      dataUrl = resp?.dataUrl?.trim() || "";
    } catch {
      return { state: "already-level", angleDeg: 0 };
    }
  }
  if (!dataUrl) return { state: "already-level", angleDeg: 0 };
  const decoded = await decodeDataUrlToSmallRgba(dataUrl, 160);
  if (!decoded || decoded.width < 12 || decoded.height < 12) {
    return { state: "already-level", angleDeg: 0 };
  }
  const detected = detectHorizonAngle(decoded.rgba, decoded.width, decoded.height);
  if (Math.abs(detected.angleDeg) < 0.25) {
    return { state: "already-level", angleDeg: 0 };
  }
  const updated = await backend.updatePhotoEdits(photo.id, {
    ...photo.edits,
    straighten: detected.angleDeg,
  });
  onUpdated(updated);
  return { state: "leveled", angleDeg: detected.angleDeg };
}
