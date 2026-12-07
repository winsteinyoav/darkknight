import { useSyncExternalStore } from "react";

const CLEANUP_TRASH_QUEUE_KEY = "dk_cleanup_trash_queue_v1";

/**
 * Isolated staging store for Gallery Cleanup Mode.
 *
 * CRITICAL SAFETY INVARIANT:
 * Photographer-mode skips (`flag === "reject"` / `discardMemory`) mean "skip publishing,
 * never delete original". This store tracks ONLY photo IDs explicitly staged for deletion
 * while in Cleanup Mode so switching modes can NEVER accidentally wipe previously skipped
 * photographer photos!
 */
let stagedSet: Set<string> | null = null;
const EMPTY_STAGED_SET: Set<string> = new Set();
const listeners = new Set<() => void>();

export function subscribeCleanupTrash(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

function loadSet(): Set<string> {
  if (stagedSet) return stagedSet;
  const next = new Set<string>();
  try {
    if (typeof localStorage !== "undefined") {
      const raw = localStorage.getItem(CLEANUP_TRASH_QUEUE_KEY);
      if (raw) {
        const parsed: unknown = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (typeof item === "string" && item.trim()) next.add(item);
          }
        }
      }
    }
  } catch {
    // ignore storage errors
  }
  stagedSet = next;
  return stagedSet;
}

function persistAndEmit(): void {
  const cur = loadSet();
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(CLEANUP_TRASH_QUEUE_KEY, JSON.stringify(Array.from(cur)));
    }
  } catch {
    // ignore quota errors
  }
  for (const fn of listeners) fn();
}

export function stageForCleanupTrash(photoIds: readonly string[]): void {
  const cur = loadSet();
  let next: Set<string> | null = null;
  for (const id of photoIds) {
    if (typeof id === "string" && id.trim() && !cur.has(id)) {
      if (!next) next = new Set(cur);
      next.add(id);
    }
  }
  if (next) {
    stagedSet = next;
    persistAndEmit();
  }
}

export function unstageFromCleanupTrash(photoIds: readonly string[]): void {
  const cur = loadSet();
  let next: Set<string> | null = null;
  for (const id of photoIds) {
    if (cur.has(id)) {
      if (!next) next = new Set(cur);
      next.delete(id);
    }
  }
  if (next) {
    stagedSet = next;
    persistAndEmit();
  }
}

export function clearCleanupTrashQueue(): void {
  const cur = loadSet();
  if (cur.size === 0) return;
  stagedSet = new Set();
  persistAndEmit();
}

export function getCleanupTrashIds(): string[] {
  return Array.from(loadSet());
}

export function isStagedForCleanupTrash(photoId: string): boolean {
  return loadSet().has(photoId);
}

function getCleanupTrashSnapshot(): Set<string> {
  return loadSet();
}

function getServerCleanupTrashSnapshot(): Set<string> {
  return EMPTY_STAGED_SET;
}

export function useCleanupTrashIds(): Set<string> {
  return useSyncExternalStore(
    subscribeCleanupTrash,
    getCleanupTrashSnapshot,
    getServerCleanupTrashSnapshot
  );
}

export function resetCleanupTrashForTests(): void {
  stagedSet = new Set();
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(CLEANUP_TRASH_QUEUE_KEY);
    }
  } catch {
    // ignore
  }
  for (const fn of listeners) fn();
}
