import { useSyncExternalStore } from "react";
import type { PhotoRecord } from "../types/darkknight";
import type {
  OutboxItem,
  PipelineDestinationConfig,
} from "../types/pipeline";
import {
  deleteOutboxBlobFromIdb,
  getMaxShareBatchSize,
  prewarmOutboxBlobs,
  resetOutboxRamBlobsForTests,
} from "./backend/browserOutboxBlobs";
import {
  defaultDestinationForPlatform,
  loadPipelineConfig,
} from "./pipelineConfig";
import { subscribeAndroidNetworkState } from "./androidNativeBridge";
import {
  classifyTransientOutboxError,
  executeOutboxDelivery,
  getCloudUploadHoldReason,
  OutboxWorkerContext,
} from "./outboxDelivery";
import {
  executeReadyToShareDelivery,
  type ReadyToShareDeliveryResult,
  resetShareDeliveryLockForTests,
} from "./outboxShareDelivery";

const OUTBOX_STORAGE_KEY = "dk_pipeline_outbox_v1";
export const OUTBOX_FULLRES_MIGRATION_KEY = "dk_outbox_fullres_meta_v080";
const OUTBOX_PENDING_TAB_KEY = "dk_outbox_open_tab";
/** Strictly longer than the 5000ms Undo pill so Undo always cancels before upload begins! */
const GRACE_UNDO_MS = 5200;

export type OutboxTabKind = "ready" | "delivered" | "skipped";

export function setPendingOutboxTab(tab: OutboxTabKind): void {
  try {
    sessionStorage.setItem(OUTBOX_PENDING_TAB_KEY, tab);
  } catch {
    // ignore storage errors
  }
}

export function consumePendingOutboxTab(): OutboxTabKind | null {
  try {
    const raw = sessionStorage.getItem(OUTBOX_PENDING_TAB_KEY);
    if (raw === "ready" || raw === "delivered" || raw === "skipped") {
      sessionStorage.removeItem(OUTBOX_PENDING_TAB_KEY);
      return raw;
    }
  } catch {
    // ignore storage errors
  }
  return null;
}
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
const activeAbortControllers = new Map<string, AbortController>();
let deliveryRunSeq = 1;
let workerRunning = false;
let repumpRequested = false;
let pendingForce = false;
let workerContext: OutboxWorkerContext | null = null;
const listeners = new Set<() => void>();
let lifecycleListenersWired = false;

function abortActiveDelivery(photoId: string): void {
  const ctrl = activeAbortControllers.get(photoId);
  if (ctrl) {
    activeAbortControllers.delete(photoId);
    try { ctrl.abort(); } catch { /* ignore */ }
  }
}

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
    // Evict oldest DELIVERED items first so active/queued/failed keepers are never silently dropped!
    let excess = items.length - MAX_OUTBOX_HISTORY;
    const kept: OutboxItem[] = [];
    for (let i = items.length - 1; i >= 0; i -= 1) {
      const it = items[i];
      if (excess > 0 && it.status === "delivered") {
        excess -= 1;
        if (it.renderedBlobKey) void deleteOutboxBlobFromIdb(it.renderedBlobKey);
        continue;
      }
      kept.push(it);
    }
    kept.reverse();
    items = kept.length > MAX_OUTBOX_HISTORY ? kept.slice(0, MAX_OUTBOX_HISTORY) : kept;
  }
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(OUTBOX_STORAGE_KEY, JSON.stringify(items));
      localStorage.setItem(OUTBOX_FULLRES_MIGRATION_KEY, "1");
    }
  } catch {
    // Ignore quota errors
  }
}

function ensureLoaded(): void {
  if (loaded) return;
  loaded = true;
  let migratedReadyItems = false;
  try {
    if (typeof localStorage !== "undefined") {
      const needsFullResMigration =
        localStorage.getItem(OUTBOX_FULLRES_MIGRATION_KEY) !== "1";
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
              // One-time v0.79.9 migration: re-queue pre-v0.79.9 2048px ready_to_share blobs
              // so they automatically re-render at full resolution + quality 98 (never touch delivered receipts!)
              if (needsFullResMigration && x.status === "ready_to_share") {
                migratedReadyItems = true;
                if (x.renderedBlobKey) {
                  void deleteOutboxBlobFromIdb(x.renderedBlobKey);
                }
                return {
                  ...x,
                  status: "queued",
                  waitingReason: null,
                  renderedBlobKey: null,
                  lastError: null,
                  updatedAt: new Date().toISOString(),
                };
              }
              return x;
            });
        }
      }
      if (needsFullResMigration) {
        localStorage.setItem(OUTBOX_FULLRES_MIGRATION_KEY, "1");
      }
    }
  } catch {
    items = [];
  }
  if (migratedReadyItems) {
    persist();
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
  subscribeAndroidNetworkState((net) => {
    if (net.isOnline) {
      void pumpOutboxWorker();
    }
  });
}

export function configureOutboxWorkerContext(ctx: OutboxWorkerContext): void {
  workerContext = ctx;
  wireLifecycleResume();
  ensureLoaded();
  if (!ctx.isCatalogReady || ctx.isCatalogReady()) {
    void pumpOutboxWorker();
  }
}

/** Pre-warms ready_to_share blobs into RAM LRU (all on iOS, up to 10 on Android) for 0ms synchronous share taps. */
export function prewarmReadyOutboxBlobs(): void {
  ensureLoaded();
  const maxBatch = getMaxShareBatchSize();
  const ready = items.filter((i) => i.status === "ready_to_share" && Boolean(i.renderedBlobKey));
  const keys = (Number.isFinite(maxBatch) ? ready.slice(0, maxBatch) : ready).map(
    (i) => i.renderedBlobKey!
  );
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
  const dest: PipelineDestinationConfig =
    destination ?? cfg.destination ?? defaultDestinationForPlatform(false);

  const editHash = computeOutboxEditHash(photo.edits);
  const existing = items.find((i) => i.photoId === photo.id);
  if (
    existing &&
    existing.editHash === editHash &&
    existing.destinationKind === dest.kind &&
    (existing.status === "delivered" ||
      existing.status === "rendering" ||
      existing.status === "uploading")
  ) {
    return existing;
  }

  clearGraceTimer(photo.id);
  abortActiveDelivery(photo.id);
  if (existing?.renderedBlobKey) {
    void deleteOutboxBlobFromIdb(existing.renderedBlobKey);
  }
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
    waitingReason: null,
    deliveryRunId: ++deliveryRunSeq,
    attempts: existing?.attempts ?? 0,
    lastError: null,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    deliveredAt: null,
    graceUntilMs: useGrace ? Date.now() + GRACE_UNDO_MS : null,
    remoteMediaId: null,
    remoteUrl: null,
    exportedPath: null,
    renderedBlobKey: null,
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
  abortActiveDelivery(photoId);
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
  if (!cur || cur.status === "rendering" || cur.status === "uploading" || cur.status === "delivered") {
    return;
  }
  updateItem(photoId, {
    status: "queued",
    waitingReason: null,
    deliveryRunId: ++deliveryRunSeq,
    lastError: null,
    graceUntilMs: null,
  });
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
    cur.status === "failed" ||
    cur.status === "rendering" ||
    cur.status === "uploading"
  ) {
    clearGraceTimer(photo.id);
    abortActiveDelivery(photo.id);
    if (cur.renderedBlobKey) void deleteOutboxBlobFromIdb(cur.renderedBlobKey);
    updateItem(photo.id, {
      editHash: newHash,
      status: "queued",
      waitingReason: null,
      deliveryRunId: ++deliveryRunSeq,
      graceUntilMs: null,
      renderedBlobKey: null,
      lastError: null,
    });
    void pumpOutboxWorker();
  }
}

export async function pumpOutboxWorker(opts?: { force?: boolean }): Promise<void> {
  ensureLoaded();
  if (!workerContext) return;
  if (workerRunning) {
    // Never drop online/Reconnect/Send-Now/burst-approval wakeups while a pass is active!
    repumpRequested = true;
    if (opts?.force) pendingForce = true;
    return;
  }
  if (workerContext.isCatalogReady && !workerContext.isCatalogReady()) return;
  const initialCfg = loadPipelineConfig(workerContext.isDesktop);
  const autoSend = initialCfg.destination?.autoDeliverOnApprove ?? true;
  if (!opts?.force && !autoSend && initialCfg.destination?.kind !== "mobile_share") return;

  // Automatically rescue transient cloud network/auth failed items ONLY when online!
  const isOnline = typeof navigator === "undefined" || navigator.onLine !== false;
  if (isOnline) {
    let rescued = false;
    items = items.map((it) => {
      const effDest = initialCfg.destination?.kind ?? it.destinationKind;
      if (
        effDest === "google_photos" &&
        it.status === "failed" &&
        it.lastError &&
        classifyTransientOutboxError(it.lastError)
      ) {
        rescued = true;
        return {
          ...it,
          status: "queued",
          waitingReason: null,
          deliveryRunId: ++deliveryRunSeq,
          lastError: null,
          updatedAt: new Date().toISOString(),
        };
      }
      return it;
    });
    if (rescued) {
      persist();
      emit();
    }
  }

  workerRunning = true;
  const heldThisPass = new Set<string>();
  let consecutiveNoProgress = 0;
  try {
    while (consecutiveNoProgress < 50) {
      const cfg = loadPipelineConfig(workerContext.isDesktop);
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
      const runId = next.deliveryRunId ?? ++deliveryRunSeq;
      if (next.deliveryRunId !== runId) {
        updateItem(next.photoId, { deliveryRunId: runId });
      }
      const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
      if (ctrl) activeAbortControllers.set(next.photoId, ctrl);
      const prevStatus = next.status;
      try {
        await executeOutboxDelivery(
          next,
          workerContext,
          updateItem,
          (pid, expectedRunId) =>
            items.some(
              (i) =>
                i.photoId === pid &&
                (i.deliveryRunId ?? 0) === expectedRunId &&
                (i.status === "queued" || i.status === "rendering" || i.status === "uploading")
            ),
          computeOutboxEditHash,
          { ...opts, runId, signal: ctrl?.signal }
        );
      } finally {
        if (ctrl && activeAbortControllers.get(next.photoId) === ctrl) {
          activeAbortControllers.delete(next.photoId);
        }
      }
      const after = items.find((i) => i.photoId === next.photoId);
      if (after?.status === "queued" && after.waitingReason) {
        heldThisPass.add(next.photoId);
      } else if (after?.status === prevStatus) {
        consecutiveNoProgress += 1;
      } else {
        consecutiveNoProgress = 0;
      }
    }
  } finally {
    workerRunning = false;
    if (repumpRequested) {
      const nextForce = pendingForce;
      repumpRequested = false;
      pendingForce = false;
      queueMicrotask(() => {
        void pumpOutboxWorker({ force: nextForce });
      });
    }
  }
}

/**
 * Delivers pre-rendered `ready_to_share` items via native iPhone/Android Share Sheet
 * synchronously on the first tick of a user tap (unlimited on iOS with adaptive
 * `canShare` negotiation; up to 10 files / 45 MB on Android Chrome).
 * Never marks items delivered unless share/download genuinely succeeded!
 */
export async function deliverReadyToShareOutboxItems(
  targetPhotoIds?: readonly string[]
): Promise<ReadyToShareDeliveryResult> {
  ensureLoaded();
  const result = await executeReadyToShareDelivery({
    getItems: () => items,
    getPhoto: (pid) => workerContext?.getPhoto(pid) ?? null,
    updateItem,
    nextRunId: () => ++deliveryRunSeq,
    repumpWorker: () => void pumpOutboxWorker({ force: true }),
    targetPhotoIds,
  });
  if (result.delivered > 0 && result.remainingReady > 0) {
    prewarmReadyOutboxBlobs();
  }
  return result;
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

export function resetOutboxForTests(options?: { clearMigrationFlag?: boolean }): void {
  for (const t of graceTimers.values()) clearTimeout(t);
  graceTimers.clear();
  for (const ctrl of activeAbortControllers.values()) {
    try { ctrl.abort(); } catch { /* ignore */ }
  }
  activeAbortControllers.clear();
  loaded = false;
  items = [];
  snapshotCache = null;
  workerRunning = false;
  repumpRequested = false;
  pendingForce = false;
  resetShareDeliveryLockForTests();
  resetOutboxRamBlobsForTests();
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(OUTBOX_STORAGE_KEY);
      if (options?.clearMigrationFlag) {
        localStorage.removeItem(OUTBOX_FULLRES_MIGRATION_KEY);
      } else {
        localStorage.setItem(OUTBOX_FULLRES_MIGRATION_KEY, "1");
      }
    }
  } catch {
    // ignore
  }
  emit();
}
