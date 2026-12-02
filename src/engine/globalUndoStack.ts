import { useSyncExternalStore } from "react";

export type GlobalUndoScope = "library" | "develop" | "batch";

export interface GlobalUndoCommand {
  id: string;
  scope: GlobalUndoScope;
  label: string;
  photoIds?: string[];
  undo: () => Promise<void> | void;
  redo: () => Promise<void> | void;
}

export interface GlobalUndoSnapshot {
  canUndo: boolean;
  canRedo: boolean;
  undoCount: number;
  redoCount: number;
  lastUndoLabel: string | null;
  lastRedoLabel: string | null;
}

export const MAX_GLOBAL_UNDO_ENTRIES = 100;

let undoStack: GlobalUndoCommand[] = [];
let redoStack: GlobalUndoCommand[] = [];
let applyingDepth = 0;
let seq = 0;

let cachedSnapshot: GlobalUndoSnapshot = Object.freeze({
  canUndo: false,
  canRedo: false,
  undoCount: 0,
  redoCount: 0,
  lastUndoLabel: null,
  lastRedoLabel: null,
});

const listeners = new Set<() => void>();

function refreshSnapshot(): void {
  const next: GlobalUndoSnapshot = Object.freeze({
    canUndo: undoStack.length > 0,
    canRedo: redoStack.length > 0,
    undoCount: undoStack.length,
    redoCount: redoStack.length,
    lastUndoLabel: undoStack.length > 0 ? undoStack[undoStack.length - 1].label : null,
    lastRedoLabel: redoStack.length > 0 ? redoStack[redoStack.length - 1].label : null,
  });
  cachedSnapshot = next;
  for (const fn of listeners) fn();
}

export function isApplyingGlobalUndo(): boolean {
  return applyingDepth > 0;
}

export function createGlobalUndoId(prefix = "cmd"): string {
  seq += 1;
  return `${prefix}-${Date.now()}-${seq}`;
}

export function pushGlobalUndo(command: Omit<GlobalUndoCommand, "id"> & { id?: string }): void {
  if (applyingDepth > 0) return;
  const entry: GlobalUndoCommand = {
    id: command.id ?? createGlobalUndoId(command.scope),
    scope: command.scope,
    label: command.label,
    photoIds: command.photoIds,
    undo: command.undo,
    redo: command.redo,
  };
  undoStack.push(entry);
  if (undoStack.length > MAX_GLOBAL_UNDO_ENTRIES) {
    undoStack = undoStack.slice(undoStack.length - MAX_GLOBAL_UNDO_ENTRIES);
  }
  redoStack = [];
  refreshSnapshot();
}

export function peekGlobalUndo(): GlobalUndoCommand | null {
  return undoStack.length > 0 ? undoStack[undoStack.length - 1] : null;
}

export function peekGlobalRedo(): GlobalUndoCommand | null {
  return redoStack.length > 0 ? redoStack[redoStack.length - 1] : null;
}

export async function undoGlobal(): Promise<{ label: string; scope: GlobalUndoScope } | null> {
  if (applyingDepth > 0 || undoStack.length === 0) return null;
  const cmd = undoStack.pop()!;
  applyingDepth += 1;
  try {
    await cmd.undo();
    redoStack.push(cmd);
    if (redoStack.length > MAX_GLOBAL_UNDO_ENTRIES) {
      redoStack = redoStack.slice(redoStack.length - MAX_GLOBAL_UNDO_ENTRIES);
    }
    refreshSnapshot();
    return { label: cmd.label, scope: cmd.scope };
  } catch (err) {
    // Re-queue on unexpected failure so the user does not lose the transaction
    undoStack.push(cmd);
    refreshSnapshot();
    throw err;
  } finally {
    applyingDepth = Math.max(0, applyingDepth - 1);
  }
}

export async function redoGlobal(): Promise<{ label: string; scope: GlobalUndoScope } | null> {
  if (applyingDepth > 0 || redoStack.length === 0) return null;
  const cmd = redoStack.pop()!;
  applyingDepth += 1;
  try {
    await cmd.redo();
    undoStack.push(cmd);
    if (undoStack.length > MAX_GLOBAL_UNDO_ENTRIES) {
      undoStack = undoStack.slice(undoStack.length - MAX_GLOBAL_UNDO_ENTRIES);
    }
    refreshSnapshot();
    return { label: cmd.label, scope: cmd.scope };
  } catch (err) {
    redoStack.push(cmd);
    refreshSnapshot();
    throw err;
  } finally {
    applyingDepth = Math.max(0, applyingDepth - 1);
  }
}

export function clearGlobalUndo(): void {
  undoStack = [];
  redoStack = [];
  applyingDepth = 0;
  refreshSnapshot();
}

export function getGlobalUndoSnapshot(): GlobalUndoSnapshot {
  return cachedSnapshot;
}

function subscribeGlobalUndo(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useGlobalUndoState(): GlobalUndoSnapshot {
  return useSyncExternalStore(
    subscribeGlobalUndo,
    getGlobalUndoSnapshot,
    getGlobalUndoSnapshot
  );
}
