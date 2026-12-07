/**
 * @vitest-environment jsdom
 */
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import {
  clearCleanupTrashQueue,
  resetCleanupTrashForTests,
  stageForCleanupTrash,
  unstageFromCleanupTrash,
  useCleanupTrashIds,
} from "../../services/cleanupTrashStore";
import {
  createDefaultPipelineConfig,
  enterSampleSandbox,
  exitSampleSandbox,
  resetPipelineConfigForTests,
  savePipelineConfig,
  usePipelineConfig,
} from "../../services/pipelineConfig";
import {
  beginSyncRun,
  finishSyncRun,
  resetSyncStatusForTests,
  subscribeIsSyncing,
  updateSyncStatus,
  useIsSyncing,
} from "../../services/syncStatusStore";
import {
  DarkKnightProvider,
  useCatalog,
  useDevelop,
  useUi,
  useViewport,
} from "../useDarkKnightStore";
import { BackendService, createBrowserBackend } from "../../services/backend";
import { mediaCache } from "../../services/mediaCache";
import {
  ImageDataResponse,
  PhotoRecord,
  createDefaultEditSettings,
} from "../../types/darkknight";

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

function makeTestPhotos(count: number): PhotoRecord[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `photo-${i + 1}`,
    filePath: `/photos/IMG_${i + 1}.jpg`,
    fileName: `IMG_${i + 1}.jpg`,
    folderPath: "/photos",
    width: 1200,
    height: 800,
    fileSize: 2_000_000,
    format: "jpeg",
    capturedAt: `2026-10-01T10:00:0${i}.000Z`,
    importedAt: "2026-10-01T10:01:00.000Z",
    rating: 0,
    flag: "none",
    colorLabel: "none",
    isVirtualCopy: false,
    parentPhotoId: null,
    copyName: null,
    exif: {
      cameraMake: "Canon",
      cameraModel: "EOS R6",
      lens: "RF 50mm",
      iso: 200,
      shutterSpeed: "1/250",
      aperture: 2.8,
      focalLength: 50,
    },
    edits: createDefaultEditSettings(),
  }));
}

function createFastTestBackend(photos: PhotoRecord[]): BackendService {
  const storage = new MemoryStorage();
  storage.setItem("darkknight_catalog_v1", JSON.stringify(photos));
  storage.setItem("darkknight_seeded_v1", "true");
  const base = createBrowserBackend({ storage, autoSeed: false });
  return {
    ...base,
    async getPhotoThumbnail(photoId: string): Promise<ImageDataResponse> {
      return {
        photoId,
        dataUrl: "data:image/gif;base64,R0lGODlhAQABAAAAACw=",
        mimeType: "image/gif",
        width: 320,
        height: 213,
      };
    },
    async getPhotoPreview(photoId: string): Promise<ImageDataResponse> {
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

describe("v0.78.3 Store, Sync & Review Re-render Storm Guards", () => {
  beforeEach(() => {
    localStorage.clear();
    mediaCache.clear();
    resetCleanupTrashForTests();
    resetPipelineConfigForTests();
    resetSyncStatusForTests();
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    mediaCache.clear();
    resetCleanupTrashForTests();
    resetPipelineConfigForTests();
    resetSyncStatusForTests();
    vi.restoreAllMocks();
  });

  it("useCleanupTrashIds() returns the exact same Set reference across re-renders when unchanged and a new Set only on mutation", () => {
    const observedSets: Set<string>[] = [];

    const Probe: React.FC<{ tick: number }> = ({ tick }) => {
      const ids = useCleanupTrashIds();
      observedSets.push(ids);
      return React.createElement("div", { "data-testid": "trash-probe" }, `${tick}:${ids.size}`);
    };

    const { rerender } = render(React.createElement(Probe, { tick: 1 }));
    const firstSet = observedSets[observedSets.length - 1];
    expect(firstSet.size).toBe(0);

    // Unrelated parent re-render -> MUST return exact same Set reference!
    rerender(React.createElement(Probe, { tick: 2 }));
    const afterRerenderSet = observedSets[observedSets.length - 1];
    expect(afterRerenderSet).toBe(firstSet);

    // Staging a new photo -> MUST return a NEW Set containing that photo
    act(() => {
      stageForCleanupTrash(["p-1"]);
    });
    const afterStageSet = observedSets[observedSets.length - 1];
    expect(afterStageSet).not.toBe(firstSet);
    expect(afterStageSet.has("p-1")).toBe(true);

    // Re-staging the same ID (no-op) + parent rerender -> exact same Set reference
    act(() => {
      stageForCleanupTrash(["p-1"]);
    });
    rerender(React.createElement(Probe, { tick: 3 }));
    expect(observedSets[observedSets.length - 1]).toBe(afterStageSet);

    // Unstaging -> MUST return a NEW Set without that photo
    act(() => {
      unstageFromCleanupTrash(["p-1"]);
    });
    const afterUnstageSet = observedSets[observedSets.length - 1];
    expect(afterUnstageSet).not.toBe(afterStageSet);
    expect(afterUnstageSet.has("p-1")).toBe(false);

    // Stage and clear -> MUST return a NEW empty Set
    act(() => {
      stageForCleanupTrash(["p-2", "p-3"]);
    });
    const stagedTwo = observedSets[observedSets.length - 1];
    expect(stagedTwo.size).toBe(2);

    act(() => {
      clearCleanupTrashQueue();
    });
    const afterClear = observedSets[observedSets.length - 1];
    expect(afterClear).not.toBe(stagedTwo);
    expect(afterClear.size).toBe(0);
  });

  it("usePipelineConfig() returns the exact same object reference across renders when unchanged", () => {
    const snapshots: ReturnType<typeof usePipelineConfig>[] = [];

    const Probe: React.FC<{ tick: number; isDesktop?: boolean }> = ({
      tick,
      isDesktop = false,
    }) => {
      const snap = usePipelineConfig(isDesktop);
      snapshots.push(snap);
      return React.createElement(
        "div",
        { "data-testid": "pipeline-probe" },
        `${tick}:${snap.isSandbox ? "sandbox" : "live"}:${snap.config.setupCompleted}`
      );
    };

    const { rerender } = render(React.createElement(Probe, { tick: 1 }));
    const first = snapshots[snapshots.length - 1];

    // Re-render without writes -> exact same object reference (zero JSON.stringify churn)
    rerender(React.createElement(Probe, { tick: 2 }));
    expect(snapshots[snapshots.length - 1]).toBe(first);

    rerender(React.createElement(Probe, { tick: 3 }));
    expect(snapshots[snapshots.length - 1]).toBe(first);

    // Writing sandbox state bumps version -> new object reference with isSandbox = true
    act(() => {
      enterSampleSandbox();
    });
    const inSandbox = snapshots[snapshots.length - 1];
    expect(inSandbox).not.toBe(first);
    expect(inSandbox.isSandbox).toBe(true);

    // Re-render while still in sandbox -> exact same object reference
    rerender(React.createElement(Probe, { tick: 4 }));
    expect(snapshots[snapshots.length - 1]).toBe(inSandbox);

    // Saving config bumps version -> new object reference
    act(() => {
      const cfg = createDefaultPipelineConfig(false);
      cfg.sources = [
        {
          id: "src-1",
          kind: "google_drive",
          label: "image.canon",
          enabled: true,
          driveFolderName: "image.canon",
          preferCr3: true,
        },
      ];
      cfg.setupCompleted = true;
      savePipelineConfig(cfg);
    });
    const afterSave = snapshots[snapshots.length - 1];
    expect(afterSave).not.toBe(inSandbox);
    expect(afterSave.isReady).toBe(true);
    expect(afterSave.isSandbox).toBe(false);

    // Calling exitSampleSandbox when already false is a no-op -> exact same object reference
    act(() => {
      exitSampleSandbox();
    });
    rerender(React.createElement(Probe, { tick: 5 }));
    expect(snapshots[snapshots.length - 1]).toBe(afterSave);
  });

  it("useIsSyncing() only notifies subscribers when syncing transitions false <-> true, NOT on progress ticks", () => {
    const rawSubSpy = vi.fn();
    const unsub = subscribeIsSyncing(rawSubSpy);

    let renderCount = 0;
    const Probe: React.FC = () => {
      const syncing = useIsSyncing();
      renderCount += 1;
      return React.createElement("div", { "data-testid": "sync-probe" }, String(syncing));
    };

    try {
      render(React.createElement(Probe));
      expect(screen.getByTestId("sync-probe").textContent).toBe("false");
      const rendersAfterMount = renderCount;
      expect(rawSubSpy).toHaveBeenCalledTimes(0);

      // false -> true transition notifies ONCE
      act(() => {
        beginSyncRun("image.canon");
      });
      expect(screen.getByTestId("sync-probe").textContent).toBe("true");
      expect(rawSubSpy).toHaveBeenCalledTimes(1);
      expect(renderCount).toBe(rendersAfterMount + 1);

      const rendersWhileSyncing = renderCount;

      // 25 rapid progress/message/count ticks while syncing stays true -> 0 notifications & 0 re-renders!
      act(() => {
        for (let i = 1; i <= 25; i++) {
          updateSyncStatus({
            phase: "downloading",
            completed: i,
            total: 25,
            imported: i,
            currentFileName: `IMG_${i}.CR3`,
            message: `Downloading ${i}/25…`,
          });
        }
      });
      expect(rawSubSpy).toHaveBeenCalledTimes(1);
      expect(renderCount).toBe(rendersWhileSyncing);

      // true -> false transition notifies ONCE
      act(() => {
        finishSyncRun({
          imported: 25,
          skippedExisting: 0,
          upgradedToCr3: 0,
          fastPreviewCount: 25,
          message: "Imported 25 photos",
        });
      });
      expect(screen.getByTestId("sync-probe").textContent).toBe("false");
      expect(rawSubSpy).toHaveBeenCalledTimes(2);
      expect(renderCount).toBe(rendersWhileSyncing + 1);

      // Subsequent non-syncing status update -> 0 notifications & 0 re-renders
      const rendersAfterDone = renderCount;
      act(() => {
        updateSyncStatus({ phase: "idle", message: null });
      });
      expect(rawSubSpy).toHaveBeenCalledTimes(2);
      expect(renderCount).toBe(rendersAfterDone);
    } finally {
      unsub();
    }
  });

  it("ViewportContext resetViewportForNavigation() produces 0 re-renders when viewport is already at default", async () => {
    const backend = createFastTestBackend(makeTestPhotos(4));
    let viewportRenders = 0;
    let selectPhotoFn: ((id: string | null) => void) | null = null;
    let setZoomLevelFn: ((z: "fit" | number) => void) | null = null;
    let setPanOffsetFn: ((p: { x: number; y: number }) => void) | null = null;

    const ViewportProbe: React.FC = () => {
      const vp = useViewport();
      viewportRenders += 1;
      setZoomLevelFn = vp.setZoomLevel;
      setPanOffsetFn = vp.setPanOffset;
      return React.createElement(
        "div",
        { "data-testid": "vp-state" },
        `${String(vp.zoomLevel)}:${vp.panOffset.x},${vp.panOffset.y}`
      );
    };

    const CatalogControl: React.FC = () => {
      const { isLoading, selectedPhotoId, selectPhoto } = useCatalog();
      selectPhotoFn = selectPhoto;
      return React.createElement(
        "div",
        {
          "data-testid": "cat-ctrl",
          "data-loading": String(isLoading),
        },
        selectedPhotoId ?? ""
      );
    };

    render(
      React.createElement(
        DarkKnightProvider,
        {
          backend,
          children: React.createElement(
            React.Fragment,
            null,
            React.createElement(CatalogControl),
            React.createElement(ViewportProbe)
          ),
        }
      )
    );

    await waitFor(() => {
      expect(screen.getByTestId("cat-ctrl").getAttribute("data-loading")).toBe("false");
      expect(screen.getByTestId("cat-ctrl").textContent).toBe("photo-4");
    });

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const baselineViewportRenders = viewportRenders;

    // Navigate across multiple photos while viewport is already at default -> 0 ViewportContext re-renders!
    act(() => {
      selectPhotoFn!("photo-3");
    });
    expect(screen.getByTestId("cat-ctrl").textContent).toBe("photo-3");
    expect(viewportRenders).toBe(baselineViewportRenders);

    act(() => {
      selectPhotoFn!("photo-2");
    });
    expect(screen.getByTestId("cat-ctrl").textContent).toBe("photo-2");
    expect(viewportRenders).toBe(baselineViewportRenders);

    act(() => {
      selectPhotoFn!("photo-1");
    });
    expect(screen.getByTestId("cat-ctrl").textContent).toBe("photo-1");
    expect(viewportRenders).toBe(baselineViewportRenders);

    // Now mutate zoom & pan, then navigate -> viewport DOES reset cleanly back to fit / (0, 0)
    act(() => {
      setZoomLevelFn!(2);
      setPanOffsetFn!({ x: 40, y: -20 });
    });
    expect(screen.getByTestId("vp-state").textContent).toBe("2:40,-20");

    act(() => {
      selectPhotoFn!("photo-4");
    });
    expect(screen.getByTestId("vp-state").textContent).toBe("fit:0,0");

    // Subsequent navigation once back at default -> again 0 ViewportContext re-renders!
    const afterResetRenders = viewportRenders;
    act(() => {
      selectPhotoFn!("photo-2");
    });
    expect(viewportRenders).toBe(afterResetRenders);
  });

  it("DevelopContext defers listSnapshots & history creation until activeModule === 'develop', and CatalogContext setFlagsBatch batches burst flags with deferred smart collections", async () => {
    const backend = createFastTestBackend(makeTestPhotos(4));
    const listSnapshotsSpy = vi.spyOn(backend, "listSnapshots");
    const listSmartCollectionsSpy = vi.spyOn(backend, "listSmartCollections");

    let catalogRenders = 0;
    let selectPhotoFn: ((id: string | null) => void) | null = null;
    let setFlagsBatchFn: ((u: Array<{ photoId: string; flag: "pick" | "reject" | "none" }>) => Promise<void>) | null = null;
    let setActiveModuleFn: ((m: "inbox" | "library" | "develop" | "pipeline") => void) | null = null;

    const Probe: React.FC = () => {
      const ui = useUi();
      const cat = useCatalog();
      const dev = useDevelop();
      setActiveModuleFn = ui.setActiveModule;
      selectPhotoFn = cat.selectPhoto;
      setFlagsBatchFn = cat.setFlagsBatch;
      return React.createElement(
        "div",
        {
          "data-testid": "dev-cat-probe",
          "data-loading": String(cat.isLoading),
          "data-module": ui.activeModule,
          "data-history-len": String(dev.historyEntries.length),
          "data-flags": cat.allPhotos.map((p) => `${p.id}:${p.flag}`).join(","),
        }
      );
    };

    const CatalogOnlyProbe: React.FC = () => {
      const { allPhotos } = useCatalog();
      catalogRenders += 1;
      return React.createElement("span", { "data-testid": "cat-only" }, allPhotos.length);
    };

    render(
      React.createElement(
        DarkKnightProvider,
        {
          backend,
          children: React.createElement(
            React.Fragment,
            null,
            React.createElement(Probe),
            React.createElement(CatalogOnlyProbe)
          ),
        }
      )
    );

    await waitFor(() => {
      expect(screen.getByTestId("dev-cat-probe").getAttribute("data-loading")).toBe("false");
    });

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // While in Review ("inbox"), switching photos MUST NOT call backend.listSnapshots or create Develop history!
    expect(listSnapshotsSpy).toHaveBeenCalledTimes(0);
    expect(screen.getByTestId("dev-cat-probe").getAttribute("data-history-len")).toBe("0");

    act(() => {
      selectPhotoFn!("photo-2");
    });
    act(() => {
      selectPhotoFn!("photo-3");
    });
    expect(listSnapshotsSpy).toHaveBeenCalledTimes(0);
    expect(screen.getByTestId("dev-cat-probe").getAttribute("data-history-len")).toBe("0");

    // Batch-updating 3 burst flags in "inbox" causes ONE Catalog re-render and ZERO eager listSmartCollections calls!
    const smartCallsBeforeBatch = listSmartCollectionsSpy.mock.calls.length;
    const catalogRendersBeforeBatch = catalogRenders;

    await act(async () => {
      await setFlagsBatchFn!([
        { photoId: "photo-1", flag: "pick" },
        { photoId: "photo-2", flag: "reject" },
        { photoId: "photo-3", flag: "reject" },
      ]);
    });

    expect(screen.getByTestId("dev-cat-probe").getAttribute("data-flags")).toBe(
      "photo-4:none,photo-3:reject,photo-2:reject,photo-1:pick"
    );
    expect(catalogRenders).toBe(catalogRendersBeforeBatch + 1);
    expect(listSmartCollectionsSpy).toHaveBeenCalledTimes(smartCallsBeforeBatch);

    // Entering "library" flushes the deferred smart collections refresh once
    await act(async () => {
      setActiveModuleFn!("library");
    });
    await waitFor(() => {
      expect(listSmartCollectionsSpy).toHaveBeenCalledTimes(smartCallsBeforeBatch + 1);
    });

    // Entering "develop" immediately runs Develop history initialization & listSnapshots!
    await act(async () => {
      setActiveModuleFn!("develop");
    });
    await waitFor(() => {
      expect(listSnapshotsSpy).toHaveBeenCalledWith("photo-3");
      expect(
        Number(screen.getByTestId("dev-cat-probe").getAttribute("data-history-len"))
      ).toBeGreaterThanOrEqual(1);
    });
  });
});
