import { useSyncExternalStore } from "react";
import type { PhotoRecord } from "../types/darkknight";
import type {
  OutboxItem,
  PipelineDestinationConfig,
} from "../types/pipeline";
import { reclaimProcessedPhotoCache } from "./backend/browserCacheHygiene";
import {
  deleteOutboxBlobFromIdb,
  getCachedOutboxBlobSync,
  prewarmOutboxBlobs,
} from "./backend/browserOutboxBlobs";
import { deliverBrowserExport } from "./backend/mobileShareExport";
import { loadPipelineConfig } from "./pipelineConfig";
import { recordProcessedPhoto } from "./processedLedger";
import { normalizeMediaStem } from "./rawPairDedupe";
import {
  classifyTransientOutboxError,
  executeOutboxDelivery,
  getCloudUploadHoldReason,
  OutboxWorkerContext,
} from "./outboxDelivery";

const OUTBOX_STORAGE_KEY = "dk_pipeline_outbox_v1";
/** Strictly longer than the 5000ms Undo pill so Undo always cancels before upload begins! */
const GRACE_UNDO_MS = 5200;
const MAX_OUTBOX_HISTORY = 1000;

export interface OutboxSnapshot {
  items: OutboxItem[];
  byPhotoId: Map<string, OutboxItem>;
  queuedCount: number;
  renderingCount: number;
  uploadingCount: number;
  readyToShareCount: number;
  deliveredCount: number;
  failedCount: number;
  waitingWifiCount: number;
  waitingAuthCount: number;
  activePendingCount: number;
}

let loaded = false;
let items: OutboxItem[] = [];
let snapshotCache: OutboxSnapshot | null = null;
const graceTimers = new Map<string, ReturnType<typeof setTimeout>>();
let workerRunning = false;
let workerContext: OutboxWorkerContext | null = null;
const listeners = new Set<() => void>();
let lifecycleListenersWired = false;

export function computeOutboxEditHash(edits: unknown): string {
  const raw = JSON.stringify(edits ?? {});
  let h = 2166136261 >>> 0;
  for (let i = 0; i < raw.length; i += 1) {
    h ^= raw.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

function buildSnapshot(list: OutboxItem[]): OutboxSnapshot {
  const byPhotoId = new Map<string, OutboxItem>();
  let queuedCount = 0;
  let renderingCount = 0;
  let uploadingCount = 0;
  let readyToShareCount = 0;
  let deliveredCount = 0;
  let failedCount = 0;
  let waitingWifiCount = 0;
  let waitingAuthCount = 0;
  for (const it of list) {
    byPhotoId.set(it.photoId, it);
    if (it.status === "queued" || it.status === "grace_undo") {
      queuedCount += 1;
      if (it.waitingReason === "offline" || it.waitingReason === "metered") waitingWifiCount += 1;
      else if (it.waitingReason === "auth") waitingAuthCount += 1;
    } else if (it.status === "rendering") renderingCount += 1;
    else if (it.status === "uploading") uploadingCount += 1;
    else if (it.status === "ready_to_share") readyToShareCount += 1;
    else if (it.status === "delivered") deliveredCount += 1;
    else if (it.status === "failed") failedCount += 1;
  }
  return {
    items: list,
    byPhotoId,
    queuedCount,
    renderingCount,
    uploadingCount,
    readyToShareCount,
    deliveredCount,
    failedCount,
    waitingWifiCount,
    waitingAuthCount,
    activePendingCount: queuedCount + renderingCount + uploadingCount + readyToShareCount + failedCount,
  };
}

function emit(): void {
  snapshotCache = buildSnapshot(items);
  for (const fn of listeners) fn();
}

function persist(): void {
  if (items.length > MAX_OUTBOX_HISTORY) {
    // Keep newest items (items are prepended at index 0); drop oldest tail items and free any blobs
    const evicted = items.slice(MAX_OUTBOX_HISTORY);
    for (const ev of evicted) {
      if (ev.renderedBlobKey) void deleteOutboxBlobFromIdb(ev.renderedBlobKey);
    }
    items = items.slice(0, MAX_OUTBOX_HISTORY);
  }
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(OUTBOX_STORAGE_KEY, JSON.stringify(items));
    }
  } catch {
    // Ignore quota errors
  }
}

function ensureLoaded(): void {
  if (loaded) return;
  loaded = true;
  try {
    if (typeof localStorage !== "undefined") {
      const raw = localStorage.getItem(OUTBOX_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          items = parsed
            .filter((x): x is OutboxItem => Boolean(x && typeof x.photoId === "string"))
            .map((x) => {
              // Recover interrupted in-flight deliveries after app close / iOS tab kill
              if (x.status === "rendering" || x.status === "uploading" || x.status === "grace_undo") {
                return { ...x, status: "queued", graceUntilMs: null };
              }
              return x;
            });
        }
      }
    }
  } catch {
    items = [];
  }
  snapshotCache = buildSnapshot(items);
}

function clearGraceTimer(photoId: string): void {
  const t = graceTimers.get(photoId);
  if (t) {
    clearTimeout(t);
    graceTimers.delete(photoId);
  }
}

function updateItem(photoId: string, patch: Partial<OutboxItem>): void {
  let changed = false;
  items = items.map((it) => {
    if (it.photoId !== photoId) return it;
    changed = true;
    return { ...it, ...patch, updatedAt: new Date().toISOString() };
  });
  if (changed) {
    persist();
    emit();
  }
}

function wireLifecycleResume(): void {
  if (lifecycleListenersWired || typeof window === "undefined") return;
  lifecycleListenersWired = true;
  const resume = () => {
    if (typeof document !== "undefined" && document.hidden) return;
    void pumpOutboxWorker();
  };
  window.addEventListener("online", resume);
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", resume);
  }
  const conn = (
    navigator as unknown as {
      connection?: { addEventListener?: (ev: string, fn: () => void) => void };
    }
  )?.connection;
  conn?.addEventListener?.("change", resume);
}

export function configureOutboxWorkerContext(ctx: OutboxWorkerContext): void {
  workerContext = ctx;
  wireLifecycleResume();
  ensureLoaded();
  if (!ctx.isCatalogReady || ctx.isCatalogReady()) {
    void pumpOutboxWorker();
  }
}

/** Pre-warms up to 10 ready_to_share blobs into RAM LRU so iPhone Safari share tap is 0ms synchronous. */
export function prewarmReadyOutboxBlobs(): void {
  ensureLoaded();
  const keys = items
    .filter((i) => i.status === "ready_to_share" && Boolean(i.renderedBlobKey))
    .slice(0, 10)
    .map((i) => i.renderedBlobKey!);
  if (keys.length > 0) {
    void prewarmOutboxBlobs(keys);
  }
}

/**
 * Mints (or updates) a durable, destination-uploadable Outbox entity immediately on Right-Swipe.
 */
export function enqueueApprovedPhoto(
  photo: PhotoRecord,
  destination?: PipelineDestinationConfig | null,
  options?: { skipGrace?: boolean }
): OutboxItem {
  ensureLoaded();
  const cfg = loadPipelineConfig(workerContext?.isDesktop ?? false);
  const dest: PipelineDestinationConfig = destination ??
    cfg.destination ?? {
      kind: "mobile_share",
      albumTitle: "DarkKnight",
      outputDir: null,
      format: "jpeg",
      quality: 92,
      writeXmpSidecar: false,
      autoDeliverOnApprove: true,
    };

  const editHash = computeOutboxEditHash(photo.edits);
  const existing = items.find((i) => i.photoId === photo.id);
  if (existing && existing.status === "delivered" && existing.editHash === editHash) {
    return existing;
  }

  clearGraceTimer(photo.id);
  const now = new Date().toISOString();
  const useGrace =
    !options?.skipGrace &&
    dest.autoDeliverOnApprove &&
    dest.kind !== "mobile_share";

  const nextItem: OutboxItem = {
    id: existing?.id ?? `outbox-${photo.id}`,
    photoId: photo.id,
    fileName: photo.fileName,
    destinationKind: dest.kind,
    editHash,
    status: useGrace ? "grace_undo" : "queued",
    attempts: existing?.attempts ?? 0,
    lastError: null,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    deliveredAt: null,
    graceUntilMs: useGrace ? Date.now() + GRACE_UNDO_MS : null,
    remoteMediaId: existing?.remoteMediaId ?? null,
    remoteUrl: existing?.remoteUrl ?? null,
    exportedPath: existing?.exportedPath ?? null,
    renderedBlobKey: existing?.renderedBlobKey ?? null,
  };

  const idx = items.findIndex((i) => i.photoId === photo.id);
  items = idx >= 0 ? items.map((it, i) => (i === idx ? nextItem : it)) : [nextItem, ...items];
  persist();
  emit();

  if (useGrace) {
    const timer = setTimeout(() => {
      graceTimers.delete(photo.id);
      const cur = items.find((i) => i.photoId === photo.id);
      if (cur && cur.status === "grace_undo") {
        updateItem(photo.id, { status: "queued", graceUntilMs: null });
        void pumpOutboxWorker();
      }
    }, GRACE_UNDO_MS);
    graceTimers.set(photo.id, timer);
  } else if (dest.autoDeliverOnApprove || dest.kind === "mobile_share" || options?.skipGrace) {
    void pumpOutboxWorker({ force: Boolean(options?.skipGrace) });
  }

  return nextItem;
}

/** Cancels and removes an Outbox entity (e.g. Undo right-swipe or deleting a photo). */
export function removeOutboxItem(photoId: string): void {
  ensureLoaded();
  clearGraceTimer(photoId);
  const existing = items.find((i) => i.photoId === photoId);
  if (!existing) return;
  if (existing.renderedBlobKey) {
    void deleteOutboxBlobFromIdb(existing.renderedBlobKey);
  }
  items = items.filter((i) => i.photoId !== photoId);
  persist();
  emit();
}

/** Immediately promotes a grace_undo or failed item to queued and starts the worker. */
export function retryOutboxItem(photoId: string): void {
  ensureLoaded();
  clearGraceTimer(photoId);
  const cur = items.find((i) => i.photoId === photoId);
  if (!cur) return;
  updateItem(photoId, { status: "queued", lastError: null, graceUntilMs: null });
  void pumpOutboxWorker({ force: true });
}

/** Promotes all grace_undo / failed items to queued and starts delivery. */
export function flushAllOutboxItems(): void {
  ensureLoaded();
  let changed = false;
  items = items.map((it) => {
    if (it.status === "grace_undo" || it.status === "failed") {
      clearGraceTimer(it.photoId);
      changed = true;
      return { ...it, status: "queued", lastError: null, graceUntilMs: null, updatedAt: new Date().toISOString() };
    }
    return it;
  });
  if (changed) {
    persist();
    emit();
  }
  void pumpOutboxWorker({ force: true });
}

/** Reconciles post-approve edits made in the Edit darkroom against any existing Outbox entity. */
export function reconcileOutboxPhotoEdits(photo: PhotoRecord): void {
  ensureLoaded();
  const cur = items.find((i) => i.photoId === photo.id);
  if (!cur) return;
  const newHash = computeOutboxEditHash(photo.edits);
  if (cur.editHash === newHash) return;

  if (
    cur.status === "grace_undo" ||
    cur.status === "queued" ||
    cur.status === "ready_to_share" ||
    cur.status === "failed"
  ) {
    clearGraceTimer(photo.id);
    if (cur.renderedBlobKey) void deleteOutboxBlobFromIdb(cur.renderedBlobKey);
    updateItem(photo.id, {
      editHash: newHash,
      status: "queued",
      graceUntilMs: null,
      renderedBlobKey: null,
      lastError: null,
    });
    void pumpOutboxWorker();
  }
}

export async function pumpOutboxWorker(opts?: { force?: boolean }): Promise<void> {
  ensureLoaded();
  if (workerRunning || !workerContext) return;
  if (workerContext.isCatalogReady && !workerContext.isCatalogReady()) return;
  const cfg = loadPipelineConfig(workerContext.isDesktop);
  const autoSend = cfg.destination?.autoDeliverOnApprove ?? true;
  if (!opts?.force && !autoSend && cfg.destination?.kind !== "mobile_share") return;

  // Automatically rescue transient network/auth failed items so hotel Wi-Fi / reconnect heals silently!
  let rescued = false;
  items = items.map((it) => {
    if (it.status === "failed" && it.lastError && classifyTransientOutboxError(it.lastError)) {
      rescued = true;
      return { ...it, status: "queued", waitingReason: null, lastError: null, updatedAt: new Date().toISOString() };
    }
    return it;
  });
  if (rescued) {
    persist();
    emit();
  }

  workerRunning = true;
  const heldThisPass = new Set<string>();
  let iterations = 0;
  const maxIterations = Math.max(20, items.length * 3);
  try {
    while (iterations++ < maxIterations) {
      const next = items.find((i) => i.status === "queued" && !heldThisPass.has(i.photoId));
      if (!next) break;
      const effDest = cfg.destination?.kind ?? next.destinationKind;
      const holdReason = getCloudUploadHoldReason(effDest, workerContext.isDesktop, opts?.force);
      if (holdReason) {
        heldThisPass.add(next.photoId);
        if (next.waitingReason !== holdReason || next.lastError !== null) {
          updateItem(next.photoId, { waitingReason: holdReason, lastError: null });
        }
        continue;
      }
      await executeOutboxDelivery(
        next,
        workerContext,
        updateItem,
        (pid) => items.some((i) => i.photoId === pid),
        computeOutboxEditHash,
        opts
      );
      const after = items.find((i) => i.photoId === next.photoId);
      if (after?.status === "queued" && after.waitingReason) {
        heldThisPass.add(next.photoId);
      }
    }
  } finally {
    workerRunning = false;
  }
}

/**
 * Delivers pre-rendered `ready_to_share` items via native iPhone/Android Share Sheet
 * synchronously on the first tick of a user tap (chunks <= 10 files).
 * Never marks items delivered unless share/download genuinely succeeded!
 */
export async function deliverReadyToShareOutboxItems(
  targetPhotoIds?: readonly string[]
): Promise<{ delivered: number; cancelled: boolean; needsTapAgain?: boolean }> {
  ensureLoaded();
  const candidates = items.filter(
    (i) =>
      i.status === "ready_to_share" &&
      i.renderedBlobKey &&
      (!targetPhotoIds || targetPhotoIds.includes(i.photoId))
  );
  if (candidates.length === 0) return { delivered: 0, cancelled: false };

  const batch = candidates.slice(0, 10);
  // Check synchronous RAM LRU first so iOS Safari never expires transient user activation on IDB await!
  const missingKeys = batch
    .map((it) => it.renderedBlobKey!)
    .filter((key) => !getCachedOutboxBlobSync(key));

  if (missingKeys.length > 0) {
    const warmed = await prewarmOutboxBlobs(missingKeys);
    if (warmed === 0) {
      for (const it of batch) {
        if (!getCachedOutboxBlobSync(it.renderedBlobKey!)) {
          updateItem(it.photoId, { status: "queued", renderedBlobKey: null });
        }
      }
      void pumpOutboxWorker({ force: true });
      return { delivered: 0, cancelled: false };
    }
    // Blobs are now hot in RAM LRU; prompt user to tap once more so navigator.share runs synchronously!
    return { delivered: 0, cancelled: false, needsTapAgain: true };
  }

  const files: File[] = [];
  const validItems: OutboxItem[] = [];
  for (const it of batch) {
    const blob = getCachedOutboxBlobSync(it.renderedBlobKey!);
    if (!blob) continue;
    const stem = normalizeMediaStem(it.fileName) || it.photoId.slice(0, 8);
    files.push(new File([blob], `${stem}_edited.jpg`, { type: "image/jpeg" }));
    validItems.push(it);
  }
  if (files.length === 0) return { delivered: 0, cancelled: false };

  const succeededItems: OutboxItem[] = [];
  let canNativeShare = false;
  try {
    canNativeShare = Boolean(
      typeof navigator !== "undefined" &&
        typeof navigator.share === "function" &&
        typeof navigator.canShare === "function" &&
        navigator.canShare({ files })
    );
  } catch {
    canNativeShare = false;
  }

  if (canNativeShare) {
    try {
      await navigator.share({ files, title: `DarkKnight (${files.length})` });
      succeededItems.push(...validItems);
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        return { delivered: 0, cancelled: true };
      }
      if (err instanceof DOMException && err.name === "NotAllowedError") {
        return { delivered: 0, cancelled: false, needsTapAgain: true };
      }
    }
  }

  if (succeededItems.length === 0) {
    for (let i = 0; i < files.length; i += 1) {
      const outcome = await deliverBrowserExport(files[i], files[i].name, false);
      if (outcome === "shared" || outcome === "downloaded") {
        succeededItems.push(validItems[i]);
      } else if (outcome === "cancelled") {
        break;
      }
    }
  }

  if (succeededItems.length === 0) {
    return { delivered: 0, cancelled: false, needsTapAgain: true };
  }

  const now = new Date().toISOString();
  for (const it of succeededItems) {
    if (it.renderedBlobKey) void deleteOutboxBlobFromIdb(it.renderedBlobKey);
    updateItem(it.photoId, {
      status: "delivered",
      deliveredAt: now,
      renderedBlobKey: null,
      lastError: null,
    });
    const photo = workerContext?.getPhoto(it.photoId);
    if (photo) {
      recordProcessedPhoto(photo, "delivered", {
        destinationKind: "mobile_share",
        editHash: it.editHash,
        sourceUid: photo.sourceUid ?? null,
      });
    }
    void reclaimProcessedPhotoCache(it.photoId);
  }
  return { delivered: succeededItems.length, cancelled: false };
}

export function getOutboxSnapshot(): OutboxSnapshot {
  ensureLoaded();
  if (!snapshotCache) snapshotCache = buildSnapshot(items);
  return snapshotCache;
}

export function useOutbox(): OutboxSnapshot {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    getOutboxSnapshot,
    getOutboxSnapshot
  );
}

export function resetOutboxForTests(): void {
  for (const t of graceTimers.values()) clearTimeout(t);
  graceTimers.clear();
  loaded = false;
  items = [];
  snapshotCache = null;
  workerRunning = false;
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(OUTBOX_STORAGE_KEY);
    }
  } catch {
    // ignore
  }
  emit();
}
