import { useSyncExternalStore } from "react";

export type MobileGridCols = 2 | 3 | 4;
export type MobileLibrarySort = "default" | "newest" | "rating" | "name";

export interface MobileLibraryUiState {
  multiSelectMode: boolean;
  gridCols: MobileGridCols;
  sortMode: MobileLibrarySort;
}

const COLS_STORAGE_KEY = "dk_mobile_grid_cols";

function loadInitialGridCols(): MobileGridCols {
  try {
    const raw =
      typeof localStorage !== "undefined"
        ? localStorage.getItem(COLS_STORAGE_KEY)
        : null;
    if (raw === "2") return 2;
    if (raw === "4") return 4;
  } catch {
    // ignore storage failures
  }
  return 3;
}

let state: MobileLibraryUiState = {
  multiSelectMode: false,
  gridCols: loadInitialGridCols(),
  sortMode: "default",
};

const listeners = new Set<() => void>();

function emit(): void {
  for (const fn of listeners) fn();
}

export function setMobileMultiSelect(active: boolean): void {
  if (state.multiSelectMode === active) return;
  state = { ...state, multiSelectMode: active };
  emit();
}

export function toggleMobileMultiSelect(): void {
  setMobileMultiSelect(!state.multiSelectMode);
}

export function cycleMobileGridCols(): void {
  const next: MobileGridCols =
    state.gridCols === 3 ? 2 : state.gridCols === 2 ? 4 : 3;
  state = { ...state, gridCols: next };
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(COLS_STORAGE_KEY, String(next));
    }
  } catch {
    // ignore storage failures
  }
  emit();
}

export function cycleMobileSortMode(): void {
  const order: readonly MobileLibrarySort[] = ["default", "newest", "rating", "name"];
  const idx = order.indexOf(state.sortMode);
  const next = order[(idx + 1) % order.length];
  state = { ...state, sortMode: next };
  emit();
}

export function resetMobileLibraryState(): void {
  state = {
    multiSelectMode: false,
    gridCols: 3,
    sortMode: "default",
  };
  emit();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getSnapshot(): MobileLibraryUiState {
  return state;
}

export function useMobileLibraryState(): MobileLibraryUiState {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
