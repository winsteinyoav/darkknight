import React from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PhotoRecord,
  createDefaultEditSettings,
  createDefaultMaskLayer,
} from "../../types/darkknight";
import {
  BackendService,
  createBrowserBackend,
} from "../../services/backend";
import { mediaCache } from "../../services/mediaCache";
import {
  DarkKnightProvider,
  useCatalog,
  useDevelop,
  useUi,
} from "../../store/useDarkKnightStore";
import { CopySettingsModal } from "../CopySettingsModal";
import { MasksPanel } from "../MasksPanel";
import { BatchExportModal } from "../BatchExportModal";

class SpyMemoryStorage implements Storage {
  private map = new Map<string, string>();
  public setItemCalls = 0;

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
    this.setItemCalls++;
    this.map.set(key, value);
  }
}

function makeTestPhoto(
  id: string,
  fileName: string,
  editsOverride?: Partial<PhotoRecord["edits"]>
): PhotoRecord {
  const baseEdits = createDefaultEditSettings();
  return {
    id,
    filePath: `test://${id}`,
    fileName,
    folderPath: "Test Shoot",
    width: 1600,
    height: 1067,
    fileSize: 4_200_000,
    format: "jpeg",
    capturedAt: "2026-06-01T10:00:00.000Z",
    importedAt: "2026-06-01T10:00:00.000Z",
    rating: 0,
    flag: "none",
    colorLabel: "none",
    exif: {
      cameraMake: "Canon",
      cameraModel: "EOS R50",
      lens: "RF 50mm f/1.8",
      iso: 200,
      shutterSpeed: "1/500",
      aperture: 2.8,
      focalLength: 50,
    },
    edits: { ...baseEdits, ...editsOverride },
    isVirtualCopy: false,
    parentPhotoId: null,
    copyName: null,
    keywords: [],
  };
}

function createTestBackend(
  photos: PhotoRecord[],
  storage = new SpyMemoryStorage()
): { backend: BackendService; storage: SpyMemoryStorage } {
  storage.setItem("darkknight_catalog_v1", JSON.stringify(photos));
  storage.setItem("darkknight_seeded_v1", "true");
  storage.setItemCalls = 0;
  const base = createBrowserBackend({ storage, autoSeed: false });
  const backend: BackendService = {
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
  return { backend, storage };
}

describe("Deepening Sprint D6 — Multi-Photo Batch Develop Sync & Modular Panels", () => {
  beforeEach(() => {
    mediaCache.clear();
  });

  afterEach(() => {
    cleanup();
    mediaCache.clear();
    vi.restoreAllMocks();
  });

  describe("browserCatalog.syncPhotoEditsBatch", () => {
    it("updates 100 photos atomically in one persist call (< 20 ms), clamps edits, and safely skips unknown IDs", async () => {
      const photos = Array.from({ length: 100 }, (_, i) =>
        makeTestPhoto(`photo-${i}`, `IMG_${String(i).padStart(4, "0")}.JPG`)
      );
      const { backend, storage } = createTestBackend(photos);
      await backend.listPhotos();
      storage.setItemCalls = 0;

      const batchItems = [
        ...photos.map((p, idx) => ({
          photoId: p.id,
          edits: {
            ...createDefaultEditSettings(),
            exposure: idx === 0 ? 99 : 1.25,
            saturation: idx === 0 ? -999 : -40,
            highlights: idx === 0 ? 500 : -30,
          },
        })),
        {
          photoId: "non-existent-photo-id",
          edits: { ...createDefaultEditSettings(), exposure: 2.0 },
        },
      ];

      const start = performance.now();
      const result = await backend.syncPhotoEditsBatch(batchItems);
      const elapsedMs = performance.now() - start;

      expect(result.updatedCount).toBe(100);
      expect(result.photos).toHaveLength(100);
      expect(storage.setItemCalls).toBe(1);
      const isCi = Boolean((globalThis as { process?: { env?: { CI?: string } } }).process?.env?.CI);
      expect(elapsedMs).toBeLessThan(isCi ? 100 : 20);

      // Verify clamping on out-of-range values
      const first = result.photos.find((p) => p.id === "photo-0")!;
      expect(first.edits.exposure).toBe(5);
      expect(first.edits.saturation).toBe(-100);
      expect(first.edits.highlights).toBe(100);

      const second = result.photos.find((p) => p.id === "photo-1")!;
      expect(second.edits.exposure).toBe(1.25);
      expect(second.edits.saturation).toBe(-40);
      expect(second.edits.highlights).toBe(-30);

      // Empty batch is a clean no-op without persisting
      storage.setItemCalls = 0;
      const emptyRes = await backend.syncPhotoEditsBatch([]);
      expect(emptyRes).toEqual({ updatedCount: 0, photos: [] });
      expect(storage.setItemCalls).toBe(0);
    });
  });

  describe("CopySettingsModal Sync Mode, Deep-Cloned UUIDs & Per-Photo Undo History", () => {
    it("shows helpful toast when < 2 photos are selected and syncs deep-cloned masks/spots + undoable history when 3 photos are selected", async () => {
      const sourceMask = {
        ...createDefaultMaskLayer("radial", 1),
        id: "mask-source-001",
        adjustments: {
          ...createDefaultMaskLayer("radial", 1).adjustments,
          exposure: 1.15,
        },
      };
      const sourceSpot = {
        id: "spot-source-001",
        mode: "heal" as const,
        targetX: 0.4,
        targetY: 0.45,
        sourceX: 0.5,
        sourceY: 0.45,
        radius: 0.03,
        feather: 50,
        opacity: 100,
      };

      const p1 = makeTestPhoto("p-1", "hero-01.jpg", {
        exposure: 1.4,
        saturation: -50,
        highlights: -35,
        contrast: 22,
        masks: [sourceMask],
        spots: [sourceSpot],
      });
      const p2 = makeTestPhoto("p-2", "frame-02.jpg", {
        contrast: -15,
        exposure: 0,
      });
      const p3 = makeTestPhoto("p-3", "frame-03.jpg", {
        contrast: 5,
        exposure: 0,
      });

      const { backend } = createTestBackend([p1, p2, p3]);
      const syncSpy = vi.spyOn(backend, "syncPhotoEditsBatch");

      let uiHandle!: ReturnType<typeof useUi>;
      let catalogHandle!: ReturnType<typeof useCatalog>;
      let developHandle!: ReturnType<typeof useDevelop>;

      const Harness: React.FC = () => {
        uiHandle = useUi();
        catalogHandle = useCatalog();
        developHandle = useDevelop();
        return (
          <div>
            <div data-testid="probe-loading">
              {catalogHandle.isLoading ? "loading" : "ready"}
            </div>
            <div data-testid="probe-toast">{uiHandle.toast?.message ?? ""}</div>
            <div data-testid="probe-selected">{catalogHandle.selectedPhotoId ?? ""}</div>
            <div data-testid="probe-history-len">
              {developHandle.historyEntries.length}
            </div>
            <CopySettingsModal />
          </div>
        );
      };

      render(
        <DarkKnightProvider backend={backend}>
          <Harness />
        </DarkKnightProvider>
      );

      await waitFor(() => {
        expect(screen.getByTestId("probe-loading").textContent).toBe("ready");
      });

      // 1. With only 1 photo selected, openSyncSettingsModal shows info toast and does NOT open modal
      await act(async () => {
        catalogHandle.selectPhoto("p-1");
      });
      await act(async () => {
        uiHandle.openSyncSettingsModal();
      });
      expect(screen.queryByTestId("copy-settings-modal")).toBeNull();
      expect(screen.getByTestId("probe-toast").textContent).toContain(
        "Select 2 or more photos to Sync Settings"
      );

      // 2. Verify "copy" mode still preserves btn-confirm-copy without sync badge
      await act(async () => {
        uiHandle.openCopySettingsModal();
      });
      expect(screen.getByTestId("copy-settings-modal")).toBeTruthy();
      expect(screen.getByTestId("btn-confirm-copy")).toBeTruthy();
      expect(screen.queryByTestId("sync-target-count")).toBeNull();
      expect(screen.queryByTestId("btn-confirm-sync-settings")).toBeNull();
      await act(async () => {
        uiHandle.closeCopySettingsModal();
      });

      // 3. Multi-select p-1 (primary), p-2, p-3 and open Sync Settings modal
      await act(async () => {
        catalogHandle.selectPhoto("p-1");
        catalogHandle.selectPhoto("p-2", { ctrlKey: true });
        catalogHandle.selectPhoto("p-3", { ctrlKey: true });
        // Keep p-1 as primary while keeping p-2 and p-3 in multi-selection:
        // selectAllPhotos keeps current selectedPhotoId ("p-1") as primary!
        catalogHandle.selectPhoto("p-1");
      });
      await act(async () => {
        catalogHandle.selectAllPhotos();
      });
      expect(catalogHandle.selectedPhotoId).toBe("p-1");
      expect(new Set(catalogHandle.selectedPhotoIds)).toEqual(
        new Set(["p-1", "p-2", "p-3"])
      );

      await act(async () => {
        uiHandle.openSyncSettingsModal();
      });

      const modal = screen.getByTestId("copy-settings-modal");
      expect(modal.getAttribute("data-mode")).toBe("sync");
      expect(screen.getByText("Sync Develop Settings")).toBeTruthy();
      expect(screen.getByTestId("sync-target-count").textContent).toContain(
        "2 selected photos"
      );

      // Uncheck contrast so p-2 keeps its original contrast (-15); explicitly opt in masks & spots (unchecked by default in v0.83.0)
      fireEvent.click(screen.getByTestId("copy-checkbox-contrast"));
      fireEvent.click(screen.getByTestId("copy-checkbox-masks"));
      fireEvent.click(screen.getByTestId("copy-checkbox-spots"));

      const confirmBtn = screen.getByTestId("btn-confirm-sync-settings");
      expect(confirmBtn.textContent).toContain("Synchronize");

      await act(async () => {
        fireEvent.click(confirmBtn);
      });

      await waitFor(() => {
        expect(screen.queryByTestId("copy-settings-modal")).toBeNull();
      });

      // Exactly ONE atomic batch sync IPC call for the 2 target photos
      expect(syncSpy).toHaveBeenCalledTimes(1);
      expect(syncSpy.mock.calls[0][0]).toHaveLength(2);
      expect(screen.getByTestId("probe-toast").textContent).toBe(
        "Synced settings to 2 photos"
      );

      const updatedP1 = catalogHandle.allPhotos.find((p) => p.id === "p-1")!;
      const updatedP2 = catalogHandle.allPhotos.find((p) => p.id === "p-2")!;
      const updatedP3 = catalogHandle.allPhotos.find((p) => p.id === "p-3")!;

      // Synced values applied; unchecked contrast preserved
      expect(updatedP2.edits.exposure).toBe(1.4);
      expect(updatedP2.edits.saturation).toBe(-50);
      expect(updatedP2.edits.highlights).toBe(-35);
      expect(updatedP2.edits.contrast).toBe(-15);

      expect(updatedP3.edits.exposure).toBe(1.4);
      expect(updatedP3.edits.saturation).toBe(-50);
      expect(updatedP3.edits.highlights).toBe(-35);
      expect(updatedP3.edits.contrast).toBe(5);

      // Mask & Spot UUIDs MUST be deep-cloned uniquely per target photo (never aliased!)
      expect(updatedP2.edits.masks).toHaveLength(1);
      expect(updatedP3.edits.masks).toHaveLength(1);
      expect(updatedP2.edits.spots).toHaveLength(1);
      expect(updatedP3.edits.spots).toHaveLength(1);

      const maskIds = new Set([
        updatedP1.edits.masks[0].id,
        updatedP2.edits.masks[0].id,
        updatedP3.edits.masks[0].id,
      ]);
      const spotIds = new Set([
        updatedP1.edits.spots[0].id,
        updatedP2.edits.spots[0].id,
        updatedP3.edits.spots[0].id,
      ]);
      expect(maskIds.size).toBe(3);
      expect(spotIds.size).toBe(3);
      expect(updatedP2.edits.masks[0].adjustments.exposure).toBe(1.15);

      // Per-photo Undoable History: select p-2 and undo "Sync Settings"
      await act(async () => {
        catalogHandle.selectPhoto("p-2");
      });
      expect(developHandle.canUndo).toBe(true);
      expect(
        developHandle.historyEntries[developHandle.historyIndex]?.label
      ).toBe("Sync Settings");

      await act(async () => {
        developHandle.undo();
      });

      const undoneP2 = catalogHandle.allPhotos.find((p) => p.id === "p-2")!;
      expect(undoneP2.edits.exposure).toBe(0);
      expect(undoneP2.edits.saturation).toBe(0);
      expect(undoneP2.edits.masks).toHaveLength(0);
      // Photo 3 stays synced untouched
      const untouchedP3 = catalogHandle.allPhotos.find((p) => p.id === "p-3")!;
      expect(untouchedP3.edits.exposure).toBe(1.4);
    });
  });

  describe("Modularity Wave 5 UI Smoke Verification (ExportWatermarkSection & MaskLayerList)", () => {
    it("MasksPanel preserves all MaskLayerList & local slider testids", () => {
      const mask = { ...createDefaultMaskLayer("radial", 1), id: "m-1" };
      const onAddMask = vi.fn();
      const onToggleEnabled = vi.fn();

      render(
        <MasksPanel
          masks={[mask]}
          activeMaskId="m-1"
          showMaskOverlay={false}
          onAddMask={onAddMask}
          onSelectMask={vi.fn()}
          onToggleOverlay={vi.fn()}
          onToggleEnabled={onToggleEnabled}
          onToggleInverted={vi.fn()}
          onDuplicateMask={vi.fn()}
          onDeleteMask={vi.fn()}
          onChangeGeometry={vi.fn()}
          onChangeAdjustment={vi.fn()}
          onCommit={vi.fn()}
          onResetMaskAdjustments={vi.fn()}
        />
      );

      fireEvent.click(screen.getByTestId("btn-add-mask-radial"));
      expect(onAddMask).toHaveBeenCalledWith("radial");

      expect(screen.getByTestId("mask-layer-m-1")).toBeTruthy();
      fireEvent.click(screen.getByTestId("btn-mask-toggle-m-1"));
      expect(onToggleEnabled).toHaveBeenCalledWith("m-1");
      expect(screen.getByTestId("slider-mask-feather")).toBeTruthy();
      expect(screen.getByTestId("slider-mask-exposure")).toBeTruthy();
    });

    it("BatchExportModal preserves all ExportWatermarkSection & delivery testids", () => {
      render(
        <BatchExportModal
          isOpen
          photos={[
            { id: "e-1", fileName: "shot1.jpg", width: 2000, height: 1333 },
            { id: "e-2", fileName: "shot2.jpg", width: 2000, height: 1333 },
          ]}
          onClose={vi.fn()}
          onExportBatch={vi.fn()}
        />
      );

      expect(screen.getByTestId("export-modal")).toBeTruthy();
      expect(screen.getByTestId("toggle-export-include-exif")).toBeTruthy();
      expect(screen.getByTestId("export-resize-toggle")).toBeTruthy();
      expect(screen.getByTestId("export-template-input")).toBeTruthy();
      expect(screen.getByTestId("export-filename-preview")).toBeTruthy();
      expect(screen.getByTestId("export-watermark-toggle")).toBeTruthy();
      expect(screen.getByTestId("btn-confirm-export")).toBeTruthy();
    });

    it("v0.56.0: Full-parity Batch Sync copies texture/B&W/LUT/halation/perspective/midtones and recomputes AI Sky per target frame", async () => {
      const { buildSprint1To8ClipboardEdits, recomputeAiMasksForTarget } = await import(
        "../../store/developBatchSyncActions"
      );
      const { createDefaultEditSettings } = await import("../../types/darkknight");
      const { detectAutoSkyMask } = await import("../../engine/autoSkyMask");

      const src = createDefaultEditSettings();
      src.texture = 35;
      src.bwEnabled = true;
      src.bwMix.red = 42;
      src.cameraProfile = "portrait";
      src.halationAmount = 55;
      src.perspectiveVertical = -18;
      src.splitMidtoneHue = 210;
      src.splitMidtoneSat = 28;
      src.splitBlending = 72;
      src.lut3d = { id: "kodak-2383", name: "Kodak 2383", intensity: 80 };

      const clip = buildSprint1To8ClipboardEdits(
        src,
        [],
        ["hsl", "effects", "colorGrading", "cropTransform"]
      );
      expect(clip.texture).toBe(35);
      expect(clip.bwEnabled).toBe(true);
      expect(clip.bwMix?.red).toBe(42);
      expect(clip.cameraProfile).toBe("portrait");
      expect(clip.halationAmount).toBe(55);
      expect(clip.perspectiveVertical).toBe(-18);
      expect(clip.splitMidtoneSat).toBe(28);
      expect(clip.splitBlending).toBe(72);
      expect(clip.lut3d?.id).toBe("kodak-2383");

      // Recompute Auto Sky on a target photo with a lower horizon than Photo A
      const makeSky = (horizonFrac: number) => {
        const w = 160;
        const h = 120;
        const data = new Uint8ClampedArray(w * h * 4);
        for (let y = 0; y < h; y++) {
          const isSky = y < h * horizonFrac;
          for (let x = 0; x < w; x++) {
            const o = (y * w + x) * 4;
            data[o] = isSky ? 110 : 40;
            data[o + 1] = isSky ? 165 : 55;
            data[o + 2] = isSky ? 235 : 35;
            data[o + 3] = 255;
          }
        }
        return { data, width: w, height: h };
      };
      const imgA = makeSky(0.3);
      const imgB = makeSky(0.65);
      const skyA = detectAutoSkyMask(imgA.data, imgA.width, imgA.height, 0);
      skyA.adjustments.exposure = -1.2;
      const syncedForB = await recomputeAiMasksForTarget([skyA], imgB);
      expect(syncedForB[0].adjustments.exposure).toBe(-1.2);
      expect(syncedForB[0].alphaMap?.data).not.toBe(skyA.alphaMap?.data);
    });
  });
});
