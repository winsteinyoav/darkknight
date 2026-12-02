// @vitest-environment jsdom
import React from "react";
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { DarkKnightProvider, useCatalog } from "../../store/useDarkKnightStore";
import { createBrowserBackend } from "../../services/backend";
import { TopBar } from "../TopBar";
import { DuplicateReviewModal } from "../DuplicateReviewModal";
import { Toast } from "../Toast";
import type { CatalogScanReport } from "../../types/ipc";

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

describe("v0.61.0 Assisted Quality Culling & Fullscreen Nitpick Browser", () => {
  it("sorts by quality, auto-keeps acceptable threshold while preserving manual overrides, and supports fullscreen nitpick flow", async () => {
    const baseBackend = createBrowserBackend({ storage: new MemoryStorage() });
    const photos = await baseBackend.listPhotos();
    const [pA, pB, pC, pD, pE] = photos;

    const mockedReport: CatalogScanReport = {
      scannedCount: photos.length,
      duplicateGroupCount: 1,
      burstGroupCount: 1,
      offlineCount: 0,
      offlinePhotoIds: [],
      durationMs: 18,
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
              noiseScore: 90,
              motionBlurScore: 6,
              blownHighlightsPct: 0.2,
              crushedShadowsPct: 1.0,
              focusVerdict: "sharp",
              exposureVerdict: "wellExposed",
              isRaw: true,
              tags: [
                { id: "top_pick", label: "Top Pick", severity: "positive" },
                { id: "sharp", label: "Sharp", severity: "positive" },
              ],
            },
            {
              photoId: pB.id,
              qualityScore: 84,
              sharpnessScore: 82,
              exposureScore: 86,
              noiseScore: 80,
              motionBlurScore: 14,
              blownHighlightsPct: 1.5,
              crushedShadowsPct: 2.0,
              focusVerdict: "acceptable",
              exposureVerdict: "wellExposed",
              isRaw: false,
              tags: [{ id: "high_iso", label: "High ISO 3200", severity: "warn" }],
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
              noiseScore: 92,
              motionBlurScore: 5,
              blownHighlightsPct: 0,
              crushedShadowsPct: 0,
              focusVerdict: "sharp",
              exposureVerdict: "wellExposed",
              isRaw: false,
              tags: [{ id: "top_pick", label: "Top Pick", severity: "positive" }],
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

    render(
      <DarkKnightProvider backend={customBackend}>
        <FlagsProbe />
        <TopBar />
        <DuplicateReviewModal />
        <Toast />
      </DarkKnightProvider>
    );

    await waitFor(() => {
      expect(screen.getByTestId("flags-probe").textContent).toContain(pA.id);
    });

    // Open Duplicates via Command Palette and run scan
    fireEvent.click(screen.getByTestId("btn-open-command-palette"));
    fireEvent.click(screen.getByTestId("btn-open-duplicate-review"));
    fireEvent.click(await screen.findByTestId("btn-run-duplicate-scan"));

    await screen.findByTestId("duplicate-group-burst-1");

    // Default threshold >= 80%: pA (94%) Keep, pB (84%) Keep, pC (48%) Throw
    expect(screen.getByTestId(`dup-photo-tile-${pA.id}`).getAttribute("data-decision")).toBe("keep");
    expect(screen.getByTestId(`dup-photo-tile-${pB.id}`).getAttribute("data-decision")).toBe("keep");
    expect(screen.getByTestId(`dup-photo-tile-${pC.id}`).getAttribute("data-decision")).toBe("throw");

    // Raise Acceptable Quality threshold to 90% -> pB (84%) flips to Throw automatically
    fireEvent.change(screen.getByTestId("dup-quality-threshold-slider"), { target: { value: "90" } });
    expect(screen.getByTestId(`dup-photo-tile-${pB.id}`).getAttribute("data-decision")).toBe("throw");

    // Open Fullscreen Nitpick & Select Browser
    fireEvent.click(screen.getByTestId("btn-fullscreen-group-burst-1"));
    expect(screen.getByTestId("dup-fullscreen-review")).toBeTruthy();
    expect(screen.getByTestId("dup-fs-quality-score").textContent).toBe("94%");

    // Lock 1:1 zoom, navigate right to pB (84%) & pC (48%) — zoom stays locked at "1"
    fireEvent.keyDown(window, { key: "1" });
    expect(screen.getByTestId("dup-fs-stage").getAttribute("data-zoom")).toBe("1");

    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(screen.getByTestId("dup-fs-quality-score").textContent).toBe("84%");
    expect(screen.getByTestId("dup-fs-stage").getAttribute("data-zoom")).toBe("1");

    // Manually mark pB Keep via 'K' hotkey inside fullscreen
    fireEvent.keyDown(window, { key: "k" });
    expect(screen.getByTestId("dup-fs-decision-bar").getAttribute("data-decision")).toBe("keep");

    // Navigate to pC and confirm technical defect tags are visible
    fireEvent.keyDown(window, { key: "ArrowRight" });
    const tagsText = screen.getByTestId("dup-fs-tags").textContent ?? "";
    expect(tagsText).toContain("Motion Blur");
    expect(tagsText).toContain("Blown Highlights");

    // v0.61.1: Pressing ArrowRight on last frame of Group 1 seamlessly flows into Group 2 Frame 1 (and resets zoom to Fit)
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(screen.getByTestId("dup-fs-quality-score").textContent).toBe("91%");
    expect(screen.getByTestId("dup-fs-stage").getAttribute("data-zoom")).toBe("fit");

    // Pressing ArrowLeft flows right back to Group 1's last frame (pC, 48%)
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    expect(screen.getByTestId("dup-fs-quality-score").textContent).toBe("48%");

    // Esc closes fullscreen and returns to modal with pB manual Keep preserved
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("dup-fullscreen-review")).toBeNull();
    expect(screen.getByTestId(`dup-photo-tile-${pB.id}`).getAttribute("data-decision")).toBe("keep");

    // Apply All Decisions -> pA & pB become pick, pC becomes reject
    fireEvent.click(screen.getByTestId("btn-apply-all-decisions"));
    await waitFor(() => {
      const flags = screen.getByTestId("flags-probe").textContent ?? "";
      expect(flags).toContain(`${pA.id}:pick`);
      expect(flags).toContain(`${pB.id}:pick`);
      expect(flags).toContain(`${pC.id}:reject`);
    });
  });
});
