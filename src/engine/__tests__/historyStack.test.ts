import { describe, expect, it } from "vitest";
import { createDefaultEditSettings } from "../../types/darkknight";
import {
  MAX_HISTORY_ENTRIES,
  canRedoHistory,
  canUndoHistory,
  createInitialHistory,
  jumpHistory,
  pushHistory,
  stepRedo,
  stepUndo,
} from "../historyStack";

describe("historyStack (Sprint 02 Section 4.1)", () => {
  it("initializes with Original for unedited photos and [Original, Saved Edits] for pre-edited photos", () => {
    const clean = createInitialHistory(createDefaultEditSettings());
    expect(clean.entries.length).toBe(1);
    expect(clean.entries[0].label).toBe("Original");
    expect(clean.index).toBe(0);
    expect(canUndoHistory(clean)).toBe(false);
    expect(canRedoHistory(clean)).toBe(false);

    const preEdited = createInitialHistory({
      ...createDefaultEditSettings(),
      exposure: 1.25,
    });
    expect(preEdited.entries.length).toBe(2);
    expect(preEdited.entries[0].label).toBe("Original");
    expect(preEdited.entries[1].label).toBe("Saved Edits");
    expect(preEdited.index).toBe(1);
    expect(canUndoHistory(preEdited)).toBe(true);
  });

  it("supports undo, redo, time-travel jump, and redo truncation on branch", () => {
    let h = createInitialHistory(createDefaultEditSettings());
    const step1 = { ...createDefaultEditSettings(), exposure: 1.5 };
    const step2 = { ...step1, saturation: -80 };

    h = pushHistory(h, "Exposure +1.50", step1);
    h = pushHistory(h, "Saturation -80", step2);
    expect(h.entries.length).toBe(3);
    expect(h.index).toBe(2);

    // No-op push with identical edits does not duplicate
    const same = pushHistory(h, "Duplicate", step2);
    expect(same).toBe(h);

    // Undo step 2 -> step 1
    h = stepUndo(h);
    expect(h.index).toBe(1);
    expect(h.entries[h.index].edits).toEqual(step1);
    expect(canRedoHistory(h)).toBe(true);

    // Jump straight back to Original (index 0)
    h = jumpHistory(h, 0);
    expect(h.index).toBe(0);
    expect(h.entries.length).toBe(3); // Redo future still preserved

    // Redo forward to step 1
    h = stepRedo(h);
    expect(h.index).toBe(1);

    // Branching with a new edit truncates step 2
    const branch = { ...step1, contrast: 30 };
    h = pushHistory(h, "Contrast +30", branch);
    expect(h.entries.length).toBe(3);
    expect(h.index).toBe(2);
    expect(h.entries[2].label).toBe("Contrast +30");
    expect(canRedoHistory(h)).toBe(false);
  });

  it("caps history length at MAX_HISTORY_ENTRIES (50)", () => {
    let h = createInitialHistory(createDefaultEditSettings());
    for (let i = 1; i <= MAX_HISTORY_ENTRIES + 15; i++) {
      h = pushHistory(h, `Step ${i}`, {
        ...createDefaultEditSettings(),
        contrast: i % 100,
        exposure: Math.min(5, i * 0.05),
      });
    }
    expect(h.entries.length).toBe(MAX_HISTORY_ENTRIES);
    expect(h.index).toBe(MAX_HISTORY_ENTRIES - 1);
  });
});
