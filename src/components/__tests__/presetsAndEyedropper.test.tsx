import React, { useEffect } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PhotoRecord,
  createDefaultEditSettings,
  createDefaultMaskLayer,
} from "../../types/darkknight";
import { BackendService, createBrowserBackend } from "../../services/backend";
import { mediaCache } from "../../services/mediaCache";
import {
  DarkKnightProvider,
  useDevelop,
  useViewport,
} from "../../store/useDarkKnightStore";
import { DevelopLeftPanels } from "../DevelopLeftPanels";
import {
  PRESET_FAVORITES_STORAGE_KEY,
  PresetsSidebarPanel,
  isValidPresetFavorites,
} from "../PresetsSidebarPanel";
import { MasksPanel } from "../MasksPanel";
import {
  rgbToColorRangeParams,
  sampleColorRangePatchAtUv,
} from "../DevelopStageOverlays";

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

function makeTestPhoto(id: string): PhotoRecord {
  return {
    id,
    filePath: `test://${id}`,
    fileName: `${id}.jpg`,
    folderPath: "Studio",
    width: 1200,
    height: 800,
    fileSize: 2_500_000,
    format: "jpeg",
    capturedAt: "2026-06-01T10:00:00.000Z",
    importedAt: "2026-06-01T10:00:00.000Z",
    rating: 0,
    flag: "none",
    colorLabel: "none",
    exif: {
      cameraMake: "Canon",
      cameraModel: "EOS R5",
      lens: "RF 50mm f/1.2",
      iso: 100,
      shutterSpeed: "1/250",
      aperture: 2.8,
      focalLength: 50,
    },
    edits: createDefaultEditSettings(),
    isVirtualCopy: false,
    parentPhotoId: null,
    copyName: null,
    keywords: [],
  };
}

function createTestBackend(photos: PhotoRecord[]): BackendService {
  const storage = new MemoryStorage();
  storage.setItem("darkknight_catalog_v1", JSON.stringify(photos));
  storage.setItem("darkknight_seeded_v1", "true");
  const base = createBrowserBackend({ storage, autoSeed: false });
  return {
    ...base,
    async getPhotoThumbnail(photoId: string) {
      return {
        photoId,
        dataUrl: "data:image/gif;base64,R0lGODlhAQABAAAAACw=",
        mimeType: "image/gif",
        width: 320,
        height: 213,
      };
    },
    async getPhotoPreview(photoId: string) {
      return {
        photoId,
        dataUrl: "data:image/gif;base64,R0lGODlhAQABAAAAACw=",
        mimeType: "image/gif",
        width: 1200,
        height: 800,
      };
    },
  };
}

describe("Sprint D9 — Presets Quick-Search/Favorites & Color Range Eyedropper", () => {
  beforeEach(() => {
    window.localStorage.clear();
    mediaCache.clear();
  });

  afterEach(async () => {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    cleanup();
    window.localStorage.clear();
    mediaCache.clear();
    vi.restoreAllMocks();
  });

  describe("PresetsSidebarPanel & DevelopLeftPanels split (ARCH-041)", () => {
    it("filters instantaneously on search 'tri' and restores all presets on clear", async () => {
      const backend = createTestBackend([makeTestPhoto("p-1")]);

      render(
        <DarkKnightProvider backend={backend}>
          <DevelopLeftPanels />
        </DarkKnightProvider>
      );

      await waitFor(() => {
        expect(screen.getByTestId("preset-item-builtin-trix-mono")).toBeTruthy();
        expect(screen.getByTestId("preset-item-builtin-golden-hour")).toBeTruthy();
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      expect(screen.getByTestId("panel-presets")).toBeTruthy();
      expect(screen.getByTestId("panel-snapshots")).toBeTruthy();
      expect(screen.getByTestId("panel-history")).toBeTruthy();

      const searchInput = screen.getByTestId("input-preset-search");
      fireEvent.change(searchInput, { target: { value: "tri" } });

      expect(screen.getByTestId("preset-item-builtin-trix-mono")).toBeTruthy();
      expect(screen.queryByTestId("preset-item-builtin-golden-hour")).toBeNull();
      expect(screen.queryByTestId("preset-item-builtin-portra-warm")).toBeNull();

      const clearBtn = screen.getByTestId("btn-clear-preset-search");
      fireEvent.click(clearBtn);

      expect((searchInput as HTMLInputElement).value).toBe("");
      expect(screen.getByTestId("preset-item-builtin-golden-hour")).toBeTruthy();
      expect(screen.getByTestId("preset-item-builtin-portra-warm")).toBeTruthy();
      expect(screen.getByTestId("preset-item-builtin-trix-mono")).toBeTruthy();
    });

    it("pins starred preset uniquely to preset-category-favorites and persists in localStorage", async () => {
      const backend = createTestBackend([makeTestPhoto("p-1")]);

      const { unmount } = render(
        <DarkKnightProvider backend={backend}>
          <PresetsSidebarPanel />
        </DarkKnightProvider>
      );

      await waitFor(() => {
        expect(
          screen.getByTestId("btn-favorite-preset-builtin-golden-hour")
        ).toBeTruthy();
      });

      expect(screen.queryByTestId("preset-category-favorites")).toBeNull();

      const starBtn = screen.getByTestId("btn-favorite-preset-builtin-golden-hour");
      expect(starBtn.getAttribute("aria-pressed")).toBe("false");
      fireEvent.click(starBtn);

      // Pinned to Favorites with strict-mode DOM uniqueness (exactly 1 row & 1 star btn)
      const favCategory = screen.getByTestId("preset-category-favorites");
      expect(
        within(favCategory).getByTestId("preset-item-builtin-golden-hour")
      ).toBeTruthy();
      expect(screen.getAllByTestId("preset-item-builtin-golden-hour")).toHaveLength(1);
      expect(
        screen.getAllByTestId("btn-favorite-preset-builtin-golden-hour")
      ).toHaveLength(1);
      expect(
        screen
          .getByTestId("btn-favorite-preset-builtin-golden-hour")
          .getAttribute("aria-pressed")
      ).toBe("true");

      // Persisted under dk_preset_favorites_v1
      const rawStored = window.localStorage.getItem(PRESET_FAVORITES_STORAGE_KEY);
      expect(rawStored).toBe(JSON.stringify(["builtin-golden-hour"]));

      // Remount restores Favorites section cleanly from localStorage
      unmount();
      render(
        <DarkKnightProvider backend={backend}>
          <PresetsSidebarPanel />
        </DarkKnightProvider>
      );

      await waitFor(() => {
        expect(screen.getByTestId("preset-category-favorites")).toBeTruthy();
      });
      expect(
        within(screen.getByTestId("preset-category-favorites")).getByTestId(
          "preset-item-builtin-golden-hour"
        )
      ).toBeTruthy();

      // Unstarring returns preset to Color & Film and removes Favorites category
      fireEvent.click(
        screen.getByTestId("btn-favorite-preset-builtin-golden-hour")
      );
      expect(screen.queryByTestId("preset-category-favorites")).toBeNull();
      expect(screen.getByTestId("preset-item-builtin-golden-hour")).toBeTruthy();
      expect(window.localStorage.getItem(PRESET_FAVORITES_STORAGE_KEY)).toBe("[]");
    });

    it("gracefully ignores corrupt localStorage via storageGuard.ts", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      expect(isValidPresetFavorites(["a", "b"])).toBe(true);
      expect(isValidPresetFavorites([123, "a"])).toBe(false);
      expect(isValidPresetFavorites({ bad: true })).toBe(false);

      // Case 1: Malformed JSON string
      window.localStorage.setItem(PRESET_FAVORITES_STORAGE_KEY, "{not-valid-json");
      const backend = createTestBackend([makeTestPhoto("p-1")]);

      const { unmount } = render(
        <DarkKnightProvider backend={backend}>
          <PresetsSidebarPanel />
        </DarkKnightProvider>
      );

      await waitFor(() => {
        expect(screen.getByTestId("preset-item-builtin-golden-hour")).toBeTruthy();
      });
      expect(screen.queryByTestId("preset-category-favorites")).toBeNull();
      expect(warnSpy).toHaveBeenCalled();

      // Case 2: Valid JSON but invalid schema (non-string array)
      unmount();
      window.localStorage.setItem(
        PRESET_FAVORITES_STORAGE_KEY,
        JSON.stringify([42, null, ""])
      );
      render(
        <DarkKnightProvider backend={backend}>
          <PresetsSidebarPanel />
        </DarkKnightProvider>
      );

      await waitFor(() => {
        expect(screen.getByTestId("preset-item-builtin-trix-mono")).toBeTruthy();
      });
      expect(screen.queryByTestId("preset-category-favorites")).toBeNull();
    });
  });

  describe("Color Range Eyedropper math & interaction (ARCH-039)", () => {
    it("converts RGB to HSV colorHue (0°, 120°, 240°) and clamps colorSatMin to [0.05, 0.60]", () => {
      const red = rgbToColorRangeParams(1, 0, 0);
      expect(red.colorHue).toBe(0);
      expect(red.colorSatMin).toBe(0.45);
      expect(red.colorSatMin).toBeLessThanOrEqual(0.6);

      const red255 = rgbToColorRangeParams(255, 0, 0, true);
      expect(red255.colorHue).toBe(0);
      expect(red255.colorSatMin).toBe(0.45);

      const green = rgbToColorRangeParams(0, 1, 0);
      expect(green.colorHue).toBe(120);
      expect(green.colorSatMin).toBe(0.45);

      const blue = rgbToColorRangeParams(0, 0, 1);
      expect(blue.colorHue).toBe(240);
      expect(blue.colorSatMin).toBe(0.45);

      const neutral = rgbToColorRangeParams(0.5, 0.5, 0.5);
      expect(neutral.colorSatMin).toBe(0.05);

      const nearNeutral = rgbToColorRangeParams(0.51, 0.5, 0.5);
      expect(nearNeutral.colorSatMin).toBeGreaterThanOrEqual(0.05);

      const saturated = rgbToColorRangeParams(255, 0, 128, true);
      expect(saturated.colorHue).toBe(330);
      expect(saturated.colorSatMin).toBeGreaterThanOrEqual(0.05);
      expect(saturated.colorSatMin).toBeLessThanOrEqual(0.6);
    });

    it("averages 5×5 UV grid samples in sampleColorRangePatchAtUv and resists outlier noise", () => {
      let calls = 0;
      const sampled = sampleColorRangePatchAtUv(0.5, 0.5, (su, sv) => {
        calls += 1;
        expect(su).toBeGreaterThanOrEqual(0);
        expect(su).toBeLessThanOrEqual(1);
        expect(sv).toBeGreaterThanOrEqual(0);
        expect(sv).toBeLessThanOrEqual(1);
        // Single bright-red noise pixel among 24 pure-blue pixels
        if (calls === 13) return [255, 0, 0];
        return [0, 0, 240];
      });

      expect(calls).toBe(25);
      expect(sampled).not.toBeNull();
      expect(sampled!.colorHue).toBeGreaterThanOrEqual(235);
      expect(sampled!.colorHue).toBeLessThanOrEqual(245);
      expect(sampled!.colorSatMin).toBeGreaterThanOrEqual(0.05);
      expect(sampled!.colorSatMin).toBeLessThanOrEqual(0.6);
    });

    it("toggles btn-mask-color-picker aria-pressed and cancels cleanly on Escape without modifying mask", async () => {
      const backend = createTestBackend([makeTestPhoto("p-1")]);

      const Harness: React.FC = () => {
        const vp = useViewport();
        const dev = useDevelop();

        useEffect(() => {
          if (!vp.maskColorPickerActive) return;
          const onKeyDown = (e: KeyboardEvent) => {
            if (e.key === "Escape") {
              e.preventDefault();
              vp.exitMaskColorPicker();
            }
          };
          window.addEventListener("keydown", onKeyDown, true);
          return () => window.removeEventListener("keydown", onKeyDown, true);
        }, [vp.maskColorPickerActive, vp.exitMaskColorPicker]);

        const masks = dev.selectedPhoto?.edits.masks ?? [];
        return (
          <div>
            <button
              type="button"
              data-testid="test-add-color-mask"
              onClick={() => dev.addMask("colorRange")}
            >
              Add Color Mask
            </button>
            <button
              type="button"
              data-testid="test-toggle-wb"
              onClick={() => vp.toggleWbPickerMode()}
            >
              Toggle WB
            </button>
            <div data-testid="picker-state">
              {vp.maskColorPickerActive ? "active" : "idle"}
            </div>
            <MasksPanel
              masks={masks}
              activeMaskId={vp.activeMaskId}
              showMaskOverlay={vp.showMaskOverlay}
              onAddMask={dev.addMask}
              onSelectMask={vp.setActiveMaskId}
              onToggleOverlay={vp.toggleMaskOverlay}
              onToggleEnabled={dev.toggleMaskEnabled}
              onToggleInverted={dev.toggleMaskInverted}
              onDuplicateMask={dev.duplicateMask}
              onDeleteMask={dev.deleteMask}
              onChangeGeometry={(id, patch) => dev.updateMask(id, patch, false)}
              onChangeAdjustment={dev.updateMaskAdjustment}
              onCommit={dev.commitSliderEdit}
              onResetMaskAdjustments={dev.resetMaskAdjustments}
            />
          </div>
        );
      };

      render(
        <DarkKnightProvider backend={backend}>
          <Harness />
        </DarkKnightProvider>
      );

      await waitFor(() => {
        expect(screen.getByTestId("test-add-color-mask")).toBeTruthy();
      });

      // Add a Color Range mask -> btn-mask-color-picker appears
      fireEvent.click(screen.getByTestId("test-add-color-mask"));
      const pickerBtn = await screen.findByTestId("btn-mask-color-picker");
      expect(pickerBtn.getAttribute("aria-pressed")).toBe("false");

      const hueBefore = (
        screen.getByTestId("slider-mask-colorHue") as HTMLInputElement
      ).value;

      // Toggle picker active
      fireEvent.click(pickerBtn);
      expect(pickerBtn.getAttribute("aria-pressed")).toBe("true");
      expect(screen.getByTestId("picker-state").textContent).toBe("active");

      // Escape cancels picker cleanly without altering mask hue
      act(() => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      });
      expect(pickerBtn.getAttribute("aria-pressed")).toBe("false");
      expect(screen.getByTestId("picker-state").textContent).toBe("idle");
      expect(
        (screen.getByTestId("slider-mask-colorHue") as HTMLInputElement).value
      ).toBe(hueBefore);

      // Re-activate picker, then verify activating WB eyedropper mutually excludes it
      fireEvent.click(pickerBtn);
      expect(pickerBtn.getAttribute("aria-pressed")).toBe("true");
      fireEvent.click(screen.getByTestId("test-toggle-wb"));
      expect(pickerBtn.getAttribute("aria-pressed")).toBe("false");
    });

    it("does not render btn-mask-color-picker for radial or luminance masks", () => {
      const radialMask = { ...createDefaultMaskLayer("radial", 1), id: "m-rad" };
      render(
        <MasksPanel
          masks={[radialMask]}
          activeMaskId="m-rad"
          showMaskOverlay={false}
          onAddMask={vi.fn()}
          onSelectMask={vi.fn()}
          onToggleOverlay={vi.fn()}
          onToggleEnabled={vi.fn()}
          onToggleInverted={vi.fn()}
          onDuplicateMask={vi.fn()}
          onDeleteMask={vi.fn()}
          onChangeGeometry={vi.fn()}
          onChangeAdjustment={vi.fn()}
          onCommit={vi.fn()}
          onResetMaskAdjustments={vi.fn()}
        />
      );
      expect(screen.queryByTestId("btn-mask-color-picker")).toBeNull();
    });
  });
});
