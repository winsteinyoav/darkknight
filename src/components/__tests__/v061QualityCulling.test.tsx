// @vitest-environment jsdom
import React from "react";
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { DarkKnightProvider, useCatalog, useUi } from "../../store/useDarkKnightStore";
import { createBrowserBackend } from "../../services/backend";
import { DuplicateReviewModal } from "../DuplicateReviewModal";
import { CacheStatusIndicator } from "../CacheStatusIndicator";
import { Toast } from "../Toast";
import { useKeyboardShortcuts } from "../KeyboardShortcuts";
import type { CatalogScanReport } from "../../types/ipc";

const ShortcutsHarness: React.FC = () => {
  useKeyboardShortcuts();
  return null;
};

class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  get length() { return this.map.size; }
  clear() { this.map.clear(); }
  getItem(k: string) { return this.map.get(k) ?? null; }
  key(i: number) { return Array.from(this.map.keys())[i] ?? null; }
  removeItem(k: string) { this.map.delete(k); }
  setItem(k: string, v: string) { this.map.set(k, v); }
}

const FlagsProbe: React.FC = () => {
  const { allPhotos } = useCatalog();
  return (
    <div data-testid="flags-probe">
      {allPhotos.map((p) => `${p.id}:${p.flag}`).join(",")}
    </div>
  );
};

describe("v0.62.0 Calm Assisted Quality Culling & 2-Up Fullscreen Review", () => {
  it("supports calm presets, unobstructed fullscreen with 2-Up compare, Enter Pick & Next, group banner, and exit guard", async () => {
    const baseBackend = createBrowserBackend({ storage: new MemoryStorage() });
    const photos = await baseBackend.listPhotos();
    const [pA, pB, pC, pD, pE] = photos;

    const mockedReport: CatalogScanReport = {
      scannedCount: photos.length,
      duplicateGroupCount: 1,
      burstGroupCount: 1,
      offlineCount: 0,
      offlinePhotoIds: [],
      durationMs: 14,
      groups: [
        {
          id: "burst-1",
          kind: "burst",
          photoIds: [pA.id, pB.id, pC.id],
          bestPhotoId: pA.id,
          similarityPct: 92,
          maxHammingDistance: 5,
          assessments: [
            {
              photoId: pA.id,
              qualityScore: 94,
              sharpnessScore: 95,
              exposureScore: 92,
              noiseScore: 96,
              motionBlurScore: 6,
              blownHighlightsPct: 0.2,
              crushedShadowsPct: 1.0,
              focusVerdict: "sharp",
              exposureVerdict: "wellExposed",
              isRaw: true,
              sensorVerified: true,
              relativeNote: "+13 sharper than #2",
              tags: [{ id: "sharpest", label: "Sharpest", severity: "positive" }],
            },
            {
              photoId: pB.id,
              qualityScore: 88,
              sharpnessScore: 82,
              exposureScore: 86,
              noiseScore: 92,
              motionBlurScore: 14,
              blownHighlightsPct: 1.5,
              crushedShadowsPct: 2.0,
              focusVerdict: "acceptable",
              exposureVerdict: "wellExposed",
              isRaw: false,
              sensorVerified: false,
              relativeNote: null,
              tags: [],
            },
            {
              photoId: pC.id,
              qualityScore: 48,
              sharpnessScore: 22,
              exposureScore: 44,
              noiseScore: 50,
              motionBlurScore: 76,
              blownHighlightsPct: 18.4,
              crushedShadowsPct: 3.0,
              focusVerdict: "motionBlurred",
              exposureVerdict: "overexposed",
              isRaw: false,
              sensorVerified: false,
              relativeNote: "-73 softer than Best",
              tags: [
                { id: "motion_blur", label: "Motion Blur", severity: "danger" },
                { id: "blown_highlights", label: "Blown Highlights", severity: "danger" },
              ],
            },
          ],
        },
        {
          id: "dup-2",
          kind: "duplicate",
          photoIds: [pD.id, pE.id],
          bestPhotoId: pD.id,
          similarityPct: 98,
          maxHammingDistance: 1,
          assessments: [
            {
              photoId: pD.id,
              qualityScore: 91,
              sharpnessScore: 90,
              exposureScore: 90,
              noiseScore: 94,
              motionBlurScore: 5,
              blownHighlightsPct: 0,
              crushedShadowsPct: 0,
              focusVerdict: "sharp",
              exposureVerdict: "wellExposed",
              isRaw: false,
              relativeNote: "Best in group",
              tags: [{ id: "top_pick", label: "Best", severity: "positive" }],
            },
            {
              photoId: pE.id,
              qualityScore: 62,
              sharpnessScore: 60,
              exposureScore: 70,
              noiseScore: 40,
              motionBlurScore: 12,
              blownHighlightsPct: 0,
              crushedShadowsPct: 0,
              focusVerdict: "acceptable",
              exposureVerdict: "wellExposed",
              isRaw: false,
              tags: [{ id: "noisy", label: "Noisy", severity: "warn" }],
            },
          ],
        },
      ],
    };

    const customBackend = Object.assign(Object.create(Object.getPrototypeOf(baseBackend)), baseBackend, {
      scanCatalogDuplicatesAndIntegrity: vi.fn(async () => mockedReport),
    });

    const OpenDupTrigger: React.FC = () => {
      const { openDuplicateModal } = useUi();
      return (
        <button type="button" data-testid="btn-open-duplicate-review" onClick={openDuplicateModal}>
          Dup
        </button>
      );
    };

    render(
      <DarkKnightProvider backend={customBackend}>
        <ShortcutsHarness />
        <FlagsProbe />
        <OpenDupTrigger />
        <DuplicateReviewModal />
        <CacheStatusIndicator />
        <Toast />
      </DarkKnightProvider>
    );

    await waitFor(() => {
      expect(screen.getByTestId("flags-probe").textContent).toContain(pA.id);
    });

    fireEvent.click(screen.getByTestId("btn-open-duplicate-review"));
    fireEvent.click(await screen.findByTestId("btn-run-duplicate-scan"));

    await screen.findByTestId("duplicate-group-burst-1");

    // Default preset: Acceptable (Within 8% of Best): pA (94%) Keep, pB (88%, -6%) Keep, pC (48%) Throw
    expect(screen.getByTestId(`dup-photo-tile-${pA.id}`).getAttribute("data-decision")).toBe("keep");
    expect(screen.getByTestId(`dup-photo-tile-${pB.id}`).getAttribute("data-decision")).toBe("keep");
    expect(screen.getByTestId(`dup-photo-tile-${pC.id}`).getAttribute("data-decision")).toBe("throw");

    // Tighten max drop slider to 3% -> pB (-6%) flips to Throw automatically
    fireEvent.change(screen.getByTestId("dup-quality-threshold-slider"), { target: { value: "3" } });
    expect(screen.getByTestId(`dup-photo-tile-${pB.id}`).getAttribute("data-decision")).toBe("throw");

    // Clear Defects preset -> only pC (confirmed danger defects) is Throw; pA & pB undecided
    fireEvent.click(screen.getByTestId("dup-preset-defects"));
    expect(screen.getByTestId(`dup-photo-tile-${pA.id}`).getAttribute("data-decision")).toBe("undecided");
    expect(screen.getByTestId(`dup-photo-tile-${pC.id}`).getAttribute("data-decision")).toBe("throw");

    // Back to Best 1 preset -> pA Keep, pB & pC Throw
    fireEvent.click(screen.getByTestId("dup-preset-best1"));
    expect(screen.getByTestId(`dup-photo-tile-${pA.id}`).getAttribute("data-decision")).toBe("keep");
    expect(screen.getByTestId(`dup-photo-tile-${pB.id}`).getAttribute("data-decision")).toBe("throw");

    // Open Fullscreen Review (100% unobstructed by default: inspector hidden until 'I')
    fireEvent.click(screen.getByTestId("btn-fullscreen-group-burst-1"));
    expect(screen.getByTestId("dup-fullscreen-review")).toBeTruthy();
    expect(screen.getByTestId("dup-fs-quality-score").textContent).toBe("94%");
    expect(screen.queryByTestId("dup-fs-inspector")).toBeNull();

    // Press 'I' to open technical inspector and verify 14-bit RAW Verified badge
    fireEvent.keyDown(window, { key: "i" });
    expect(screen.getByTestId("dup-fs-inspector").textContent).toContain("14-bit RAW Verified");

    // Toggle 2-Up Synced Compare ('C') -> Leader = pA (94%), Challenger auto-syncs to pB (88%)
    fireEvent.keyDown(window, { key: "c" });
    expect(screen.getByTestId("dup-fs-stage").getAttribute("data-compare-mode")).toBe("2up");
    expect(screen.getByTestId("dup-fs-compare-split")).toBeTruthy();
    expect(screen.getByTestId("dup-fs-quality-score").textContent).toBe("88%");

    // Critic 2 regression guard: ArrowRight in 2-Up advances Challenger pB -> pC (never swallowed!)
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(screen.getByTestId("dup-fs-quality-score").textContent).toBe("48%");
    // ArrowLeft steps Challenger cleanly back to pB (88%) without ejecting groups
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    expect(screen.getByTestId("dup-fs-quality-score").textContent).toBe("88%");

    // Toggle back to 1-Up ('C') and step back to pA (94%)
    fireEvent.keyDown(window, { key: "c" });
    expect(screen.getByTestId("dup-fs-stage").getAttribute("data-compare-mode")).toBe("1up");
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    expect(screen.getByTestId("dup-fs-quality-score").textContent).toBe("94%");

    // Critic 2 regression guard: Ctrl+K must NOT trigger single-key Keep inside fullscreen
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });

    // Lock 1:1 zoom, navigate right to pB (88%) — zoom stays locked at "1"
    fireEvent.keyDown(window, { key: "1" });
    expect(screen.getByTestId("dup-fs-stage").getAttribute("data-zoom")).toBe("1");

    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(screen.getByTestId("dup-fs-quality-score").textContent).toBe("88%");
    expect(screen.getByTestId("dup-fs-stage").getAttribute("data-zoom")).toBe("1");

    // Manually mark pB Keep via 'K' hotkey inside fullscreen
    fireEvent.keyDown(window, { key: "k" });
    expect(screen.getByTestId("dup-fs-decision-bar").getAttribute("data-decision")).toBe("keep");

    // Navigate to pC and confirm verified defect tags in top bar
    fireEvent.keyDown(window, { key: "ArrowRight" });
    const tagsText = screen.getByTestId("dup-fs-tags").textContent ?? "";
    expect(tagsText).toContain("Motion Blur");
    expect(tagsText).toContain("Blown Highlights");

    // Continuous ArrowRight crosses into Group 2, resets zoom to Fit, and shows Group-Boundary Banner
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(screen.getByTestId("dup-fs-quality-score").textContent).toBe("91%");
    expect(screen.getByTestId("dup-fs-stage").getAttribute("data-zoom")).toBe("fit");
    expect(screen.getByTestId("dup-fs-group-banner").textContent).toContain("Group 2 of 2");

    // Pressing Enter picks pD as Winner (pE -> Throw) and advances back to Group 1
    fireEvent.keyDown(window, { key: "Enter" });
    expect(screen.getByTestId("dup-fs-quality-score").textContent).toBe("94%");

    // Esc closes fullscreen and returns to modal (with KeyboardShortcuts mounted, modal stays open!)
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("dup-fullscreen-review")).toBeNull();
    expect(screen.getByTestId("duplicate-review-modal")).toBeTruthy();
    expect(screen.getByTestId(`dup-photo-tile-${pB.id}`).getAttribute("data-decision")).toBe("keep");

    // Attempting to close with unapplied overrides opens inline Exit Guard instead of discarding silently
    fireEvent.click(screen.getByTestId("btn-close-duplicate-review"));
    expect(screen.getByTestId("dup-exit-guard")).toBeTruthy();

    // Apply All & Close commits pA & pB as pick, pC & pE as reject
    fireEvent.click(screen.getByTestId("dup-exit-apply"));
    await waitFor(() => {
      const flags = screen.getByTestId("flags-probe").textContent ?? "";
      expect(flags).toContain(`${pA.id}:pick`);
      expect(flags).toContain(`${pB.id}:pick`);
      expect(flags).toContain(`${pC.id}:reject`);
      expect(flags).toContain(`${pD.id}:pick`);
      expect(flags).toContain(`${pE.id}:reject`);
    });
  });

  it("displays bottom Caching X / Y progress indicator during background SQLite indexing", async () => {
    const baseBackend = createBrowserBackend({ storage: new MemoryStorage() });
    const customBackend = Object.assign(Object.create(Object.getPrototypeOf(baseBackend)), baseBackend, {
      getBackgroundCacheStatus: vi.fn(async () => ({
        active: true,
        completed: 120,
        total: 420,
        label: "Caching catalog",
      })),
    });

    render(
      <DarkKnightProvider backend={customBackend}>
        <CacheStatusIndicator />
      </DarkKnightProvider>
    );

    const pill = await screen.findByTestId("cache-status-indicator");
    expect(pill.textContent).toContain("Caching 120 / 420");
  });
});
