/**
 * @vitest-environment jsdom
 */
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { createBrowserBackend } from "../../services/backend";
import { mediaCache } from "../../services/mediaCache";
import { PhotoRecord } from "../../types/darkknight";
import { DarkKnightProvider, useCatalog } from "../../store/useDarkKnightStore";
import { FilterBar } from "../FilterBar";
import { LibraryGrid } from "../LibraryGrid";
import { Toast } from "../Toast";

class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  get length(): number {
    return this.map.size;
  }
  clear(): void {
    this.map.clear();
  }
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  key(index: number): string | null {
    return Array.from(this.map.keys())[index] ?? null;
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
}

beforeEach(() => {
  mediaCache.clear();
});

afterEach(async () => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  cleanup();
  mediaCache.clear();
  vi.restoreAllMocks();
});

describe("Merge HDR Library FilterBar UI & End-to-End Workflow", () => {
  it("disables btn-merge-hdr with < 2 photos selected, enables on 2+ selection, triggers mergeHdrBracket, and displays the merged HDR photo", async () => {
    const base = createBrowserBackend({
      storage: new MemoryStorage(),
      autoSeed: true,
    });
    const mergeSpy = vi.spyOn(base, "mergeHdrBracket");

    let photosSnap: PhotoRecord[] = [];
    let selectedIdSnap: string | null = null;
    let loadingSnap = true;

    const Probe: React.FC = () => {
      const { photos, selectedPhotoId, isLoading } = useCatalog();
      photosSnap = photos;
      selectedIdSnap = selectedPhotoId;
      loadingSnap = isLoading;
      return null;
    };

    render(
      <DarkKnightProvider backend={base}>
        <FilterBar />
        <LibraryGrid />
        <Toast />
        <Probe />
      </DarkKnightProvider>
    );

    await waitFor(() => {
      expect(loadingSnap).toBe(false);
      expect(photosSnap.length).toBeGreaterThanOrEqual(3);
    });

    const initialCount = photosSnap.length;
    const p0 = photosSnap[0];
    const p1 = photosSnap[1];

    // With only 1 photo selected initially, Merge HDR button must be disabled with explanatory tooltip
    const mergeBtn = screen.getByTestId("btn-merge-hdr") as HTMLButtonElement;
    expect(mergeBtn.disabled).toBe(true);
    expect(mergeBtn.title).toBe("Select 2+ bracketed photos to merge HDR");

    // Multi-select 2 bracketed photos via LibraryGrid
    fireEvent.click(screen.getByTestId(`photo-card-${p0.id}`));
    expect(mergeBtn.disabled).toBe(true);

    fireEvent.click(screen.getByTestId(`photo-card-${p1.id}`), {
      ctrlKey: true,
    });
    expect(mergeBtn.disabled).toBe(false);
    expect(mergeBtn.title).toBe("Merge 2-shot HDR");

    // Click Merge HDR -> triggers backend.mergeHdrBracket and updates catalog & selection
    fireEvent.click(mergeBtn);

    await waitFor(() => {
      expect(mergeSpy).toHaveBeenCalledTimes(1);
      expect(mergeSpy).toHaveBeenCalledWith([p0.id, p1.id], true);
      expect(photosSnap.length).toBe(initialCount + 1);
      expect(mergeBtn.textContent).toBe("Merge HDR");
    });

    const mergedPhoto = photosSnap.find((p) => p.fileName.includes("_HDR.png"));
    expect(mergedPhoto).toBeTruthy();
    expect(mergedPhoto?.format).toBe("png");
    expect(selectedIdSnap).toBe(mergedPhoto?.id);
    expect(screen.getByTestId(`photo-card-${mergedPhoto!.id}`)).toBeTruthy();
    expect(screen.getByTestId("status-toast").textContent).toContain(
      "Merged 2-shot HDR"
    );

    // After selecting the single new HDR composite, button returns to disabled
    expect(mergeBtn.disabled).toBe(true);
  });
});
