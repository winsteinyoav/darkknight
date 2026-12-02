import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  MAX_GLOBAL_UNDO_ENTRIES,
  clearGlobalUndo,
  getGlobalUndoSnapshot,
  isApplyingGlobalUndo,
  peekGlobalRedo,
  peekGlobalUndo,
  pushGlobalUndo,
  redoGlobal,
  undoGlobal,
} from "../globalUndoStack";

describe("v0.50.0: Global Undo for Everything (Library, Batch & Soft-Delete)", () => {
  beforeEach(() => {
    clearGlobalUndo();
  });

  it("executes undo/redo transactions in LIFO order with re-entrancy guard and clears redo on new push", async () => {
    const state = { flag: "none", rating: 0, restored: false };
    let reentrantAttempted = false;

    pushGlobalUndo({
      scope: "library",
      label: "Pick IMG_001.CR3",
      photoIds: ["p1"],
      undo: () => {
        expect(isApplyingGlobalUndo()).toBe(true);
        // Re-entrant pushes during undo must be ignored
        pushGlobalUndo({
          scope: "library",
          label: "Should be ignored",
          undo: () => {
            reentrantAttempted = true;
          },
          redo: () => {},
        });
        state.flag = "none";
      },
      redo: () => {
        state.flag = "pick";
      },
    });
    state.flag = "pick";

    pushGlobalUndo({
      scope: "batch",
      label: "Sync Settings (12 photos)",
      photoIds: ["p1", "p2"],
      undo: async () => {
        state.rating = 0;
      },
      redo: async () => {
        state.rating = 5;
      },
    });
    state.rating = 5;

    expect(getGlobalUndoSnapshot()).toMatchObject({
      canUndo: true,
      canRedo: false,
      undoCount: 2,
      lastUndoLabel: "Sync Settings (12 photos)",
    });

    const u1 = await undoGlobal();
    expect(u1).toEqual({ label: "Sync Settings (12 photos)", scope: "batch" });
    expect(state.rating).toBe(0);
    expect(peekGlobalRedo()?.label).toBe("Sync Settings (12 photos)");

    const u2 = await undoGlobal();
    expect(u2).toEqual({ label: "Pick IMG_001.CR3", scope: "library" });
    expect(state.flag).toBe("none");
    expect(reentrantAttempted).toBe(false);
    expect(getGlobalUndoSnapshot().canUndo).toBe(false);
    expect(getGlobalUndoSnapshot().redoCount).toBe(2);

    const r1 = await redoGlobal();
    expect(r1).toEqual({ label: "Pick IMG_001.CR3", scope: "library" });
    expect(state.flag).toBe("pick");

    // Pushing a new command invalidates remaining redo entries
    pushGlobalUndo({
      scope: "library",
      label: "Remove IMG_001.CR3",
      undo: () => {
        state.restored = true;
      },
      redo: () => {
        state.restored = false;
      },
    });
    expect(getGlobalUndoSnapshot().canRedo).toBe(false);
    expect(peekGlobalUndo()?.label).toBe("Remove IMG_001.CR3");
    await undoGlobal();
    expect(state.restored).toBe(true);
  });

  it("caps stack at MAX_GLOBAL_UNDO_ENTRIES and restores entry if undo throws", async () => {
    for (let i = 0; i < MAX_GLOBAL_UNDO_ENTRIES + 15; i++) {
      pushGlobalUndo({
        scope: "library",
        label: `Action #${i}`,
        undo: vi.fn(),
        redo: vi.fn(),
      });
    }
    expect(getGlobalUndoSnapshot().undoCount).toBe(MAX_GLOBAL_UNDO_ENTRIES);

    pushGlobalUndo({
      scope: "batch",
      label: "Failing Batch",
      undo: async () => {
        throw new Error("disk busy");
      },
      redo: async () => {},
    });
    await expect(undoGlobal()).rejects.toThrow("disk busy");
    // Entry must be re-queued so user does not lose it
    expect(peekGlobalUndo()?.label).toBe("Failing Batch");
    expect(isApplyingGlobalUndo()).toBe(false);
  });
});
