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
const listeners = new Set<() => void>();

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
  let changed = false;
  for (const id of photoIds) {
    if (typeof id === "string" && id.trim() && !cur.has(id)) {
      cur.add(id);
      changed = true;
    }
  }
  if (changed) persistAndEmit();
}

export function unstageFromCleanupTrash(photoIds: readonly string[]): void {
  const cur = loadSet();
  let changed = false;
  for (const id of photoIds) {
    if (cur.delete(id)) changed = true;
  }
  if (changed) persistAndEmit();
}

export function clearCleanupTrashQueue(): void {
  const cur = loadSet();
  if (cur.size === 0) return;
  cur.clear();
  persistAndEmit();
}

export function getCleanupTrashIds(): string[] {
  return Array.from(loadSet());
}

export function isStagedForCleanupTrash(photoId: string): boolean {
  return loadSet().has(photoId);
}

export function useCleanupTrashIds(): Set<string> {
  const key = useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => Array.from(loadSet()).join("|"),
    () => ""
  );
  void key;
  return new Set(loadSet());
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
