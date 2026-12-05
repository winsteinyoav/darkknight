import { useSyncExternalStore } from "react";

export type SyncPhase = "idle" | "listing" | "downloading" | "upgrading" | "done" | "error";

export interface PipelineSyncStatus {
  syncing: boolean;
  phase: SyncPhase;
  sourceLabel: string;
  completed: number;
  total: number;
  imported: number;
  skippedExisting: number;
  upgradedToCr3: number;
  fastPreviewCount: number;
  currentFileName: string | null;
  message: string | null;
  lastSyncedAt: string | null;
  error: string | null;
}

const INITIAL_STATUS: PipelineSyncStatus = {
  syncing: false,
  phase: "idle",
  sourceLabel: "",
  completed: 0,
  total: 0,
  imported: 0,
  skippedExisting: 0,
  upgradedToCr3: 0,
  fastPreviewCount: 0,
  currentFileName: null,
  message: null,
  lastSyncedAt: null,
  error: null,
};

let status: PipelineSyncStatus = { ...INITIAL_STATUS };
let inFlightPromise: Promise<unknown> | null = null;
const listeners = new Set<() => void>();
let fadeTimer: ReturnType<typeof setTimeout> | null = null;

function emit(): void {
  for (const fn of listeners) fn();
}

export function getSyncStatusSnapshot(): PipelineSyncStatus {
  return status;
}

export function isSyncInFlight(): boolean {
  return inFlightPromise !== null;
}

export function getInFlightSyncPromise<T>(): Promise<T> | null {
  return inFlightPromise as Promise<T> | null;
}

export function setInFlightSyncPromise<T>(p: Promise<T> | null): void {
  inFlightPromise = p;
}

export function updateSyncStatus(patch: Partial<PipelineSyncStatus>): void {
  if (fadeTimer !== null && patch.syncing) {
    clearTimeout(fadeTimer);
    fadeTimer = null;
  }
  status = { ...status, ...patch };
  emit();
}

export function beginSyncRun(sourceLabel: string): void {
  if (fadeTimer !== null) {
    clearTimeout(fadeTimer);
    fadeTimer = null;
  }
  status = {
    ...INITIAL_STATUS,
    syncing: true,
    phase: "listing",
    sourceLabel,
    message: `Checking ${sourceLabel}…`,
    lastSyncedAt: status.lastSyncedAt,
  };
  emit();
}

export function finishSyncRun(summary: {
  imported: number;
  skippedExisting: number;
  upgradedToCr3: number;
  fastPreviewCount: number;
  message: string;
  error?: string | null;
}): void {
  status = {
    ...status,
    syncing: false,
    phase: summary.error ? "error" : "done",
    imported: summary.imported,
    skippedExisting: summary.skippedExisting,
    upgradedToCr3: summary.upgradedToCr3,
    fastPreviewCount: summary.fastPreviewCount,
    currentFileName: null,
    message: summary.message,
    error: summary.error ?? null,
    lastSyncedAt: summary.error ? status.lastSyncedAt : new Date().toISOString(),
  };
  emit();

  if (fadeTimer !== null) clearTimeout(fadeTimer);
  const fadeMs = summary.error ? 12_000 : 6_000;
  fadeTimer = setTimeout(() => {
    fadeTimer = null;
    if (!status.syncing && (status.phase === "done" || status.phase === "error")) {
      status = { ...status, phase: "idle", error: null };
      emit();
    }
  }, fadeMs);
}

export function dismissSyncBanner(): void {
  if (status.syncing) return;
  if (fadeTimer !== null) {
    clearTimeout(fadeTimer);
    fadeTimer = null;
  }
  status = { ...status, phase: "idle", error: null };
  emit();
}

export function useSyncStatus(): PipelineSyncStatus {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    getSyncStatusSnapshot,
    getSyncStatusSnapshot
  );
}

export function resetSyncStatusForTests(): void {
  if (fadeTimer !== null) {
    clearTimeout(fadeTimer);
    fadeTimer = null;
  }
  inFlightPromise = null;
  status = { ...INITIAL_STATUS };
  emit();
}
