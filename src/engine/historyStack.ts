import {
  EditSettings,
  HistoryEntry,
  areEditsEqual,
  clampEditSettings,
  createDefaultEditSettings,
  hasEdits,
} from "../types/darkknight";

export const MAX_HISTORY_ENTRIES = 50;

export interface PhotoHistory {
  entries: HistoryEntry[];
  index: number;
}

let historyCounter = 0;

function makeHistoryId(prefix: string): string {
  historyCounter += 1;
  return `${prefix}-${Date.now().toString(36)}-${historyCounter}`;
}

export function createInitialHistory(edits: EditSettings): PhotoHistory {
  const now = new Date().toISOString();
  const clamped = clampEditSettings(edits);
  const origin: HistoryEntry = {
    id: "origin",
    label: "Original",
    edits: createDefaultEditSettings(),
    timestamp: now,
  };

  if (!hasEdits(clamped)) {
    return { entries: [origin], index: 0 };
  }

  return {
    entries: [
      origin,
      {
        id: makeHistoryId("saved"),
        label: "Saved Edits",
        edits: clamped,
        timestamp: now,
      },
    ],
    index: 1,
  };
}

export function pushHistory(
  history: PhotoHistory,
  label: string,
  rawEdits: EditSettings
): PhotoHistory {
  const clamped = clampEditSettings(rawEdits);
  const current = history.entries[history.index];
  if (current && areEditsEqual(current.edits, clamped)) {
    return history;
  }

  const nextEntries = history.entries.slice(0, history.index + 1);
  nextEntries.push({
    id: makeHistoryId("step"),
    label,
    edits: clamped,
    timestamp: new Date().toISOString(),
  });

  if (nextEntries.length > MAX_HISTORY_ENTRIES) {
    const overflow = nextEntries.length - MAX_HISTORY_ENTRIES;
    const trimmed = nextEntries.slice(overflow);
    return {
      entries: trimmed,
      index: trimmed.length - 1,
    };
  }

  return {
    entries: nextEntries,
    index: nextEntries.length - 1,
  };
}

export function stepUndo(history: PhotoHistory): PhotoHistory {
  if (history.index <= 0) return history;
  return {
    entries: history.entries,
    index: history.index - 1,
  };
}

export function stepRedo(history: PhotoHistory): PhotoHistory {
  if (history.index >= history.entries.length - 1) return history;
  return {
    entries: history.entries,
    index: history.index + 1,
  };
}

export function jumpHistory(
  history: PhotoHistory,
  targetIndex: number
): PhotoHistory {
  if (history.entries.length === 0) return history;
  const clamped = Math.max(
    0,
    Math.min(history.entries.length - 1, Math.round(targetIndex))
  );
  if (clamped === history.index) return history;
  return {
    entries: history.entries,
    index: clamped,
  };
}

export function canUndoHistory(history: PhotoHistory | null | undefined): boolean {
  return Boolean(history && history.index > 0);
}

export function canRedoHistory(history: PhotoHistory | null | undefined): boolean {
  return Boolean(history && history.index < history.entries.length - 1);
}
