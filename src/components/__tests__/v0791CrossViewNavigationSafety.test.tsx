/**
 * @vitest-environment jsdom
 */
import React, { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createBrowserBackend } from "../../services/backend";
import { MediaCache } from "../../services/mediaCache";
import {
  DEFAULT_EDIT_SETTINGS,
  EditSettings,
  PhotoRecord,
} from "../../types/darkknight";
import {
  DarkKnightProvider,
  useCatalog,
  useDevelop,
  useUi,
  useViewport,
} from "../../store/useDarkKnightStore";
import { CloudPublishProvider } from "../../store/CloudPublishContext";
import {
  computeOutboxEditHash,
  enqueueApprovedPhoto,
  getOutboxSnapshot,
  resetOutboxForTests,
} from "../../services/outboxStore";
import {
  isStagedForCleanupTrash,
  resetCleanupTrashForTests,
  stageForCleanupTrash,
} from "../../services/cleanupTrashStore";
import { useKeyboardShortcuts } from "../KeyboardShortcuts";
import { TopBar } from "../TopBar";
import { DevelopView } from "../DevelopView";
import { OutboxView } from "../OutboxView";
import { Toast } from "../Toast";
import {
  readInboxResumePhotoId,
  saveInboxResumePhotoId,
} from "../useInboxBackgroundCache";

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

function makePhoto(
  id: string,
  fileName: string,
  capturedAt: string,
  overrides: Partial<PhotoRecord> = {}
): PhotoRecord {
  return {
    id,
    filePath: `demo://${fileName}`,
    fileName,
    folderPath: "Shoot",
    width: 1600,
    height: 1067,
    fileSize: 500_000,
    format: "jpg",
    capturedAt,
    importedAt: capturedAt,
    rating: 0,
    flag: "none",
    colorLabel: "none",
    isVirtualCopy: false,
    parentPhotoId: null,
    copyName: null,
    keywords: [],
    exif: {
      cameraMake: "Canon",
      cameraModel: "EOS R5",
      lens: "RF 50mm",
      iso: 100,
      shutterSpeed: "1/250",
      aperture: 2.0,
      focalLength: 50,
    },
    edits: { ...DEFAULT_EDIT_SETTINGS },
    ...overrides,
  };
}

const KeyboardListener: React.FC = () => {
  useKeyboardShortcuts();
  return null;
};

// Mock HTMLImageElement loading for DevelopView preview texture upload in jsdom
let origImage: typeof window.Image;

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  resetOutboxForTests();
  resetCleanupTrashForTests();
  saveInboxResumePhotoId(null);
  origImage = window.Image;
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => null);
});

afterEach(() => {
  window.Image = origImage;
  cleanup();
  vi.restoreAllMocks();
  resetOutboxForTests();
  resetCleanupTrashForTests();
});

describe("v0.79.1 Cross-View Navigation, Ghost Shortcuts, Develop Order & Output Preservation", () => {
  it("BUG-03: blocks all ghost photo-mutating/navigation single-key shortcuts in Output (library) while keeping safe global keys", async () => {
    const p1 = makePhoto("p1", "IMG_0001.JPG", "2026-05-01T10:00:00.000Z", { flag: "pick" });
    const p2 = makePhoto("p2", "IMG_0002.JPG", "2026-05-01T10:01:00.000Z", { flag: "none" });
    const storage = new MemoryStorage();
    storage.setItem("darkknight_seeded_v1", "true");
    storage.setItem("darkknight_catalog_v1", JSON.stringify([p2, p1]));
    const backend = createBrowserBackend({ storage, autoSeed: false });

    let uiSnap: ReturnType<typeof useUi> | null = null;
    let catSnap: ReturnType<typeof useCatalog> | null = null;

    const Probe: React.FC = () => {
      const ui = useUi();
      const cat = useCatalog();
      uiSnap = ui;
      catSnap = cat;
      useEffect(() => {
        ui.setActiveModule("library");
      }, []);
      return (
        <div data-testid="module-probe" data-module={ui.activeModule} data-lights={ui.lightsOutMode}>
          {ui.activeModule === "library" && <OutboxView />}
        </div>
      );
    };

    render(
      <DarkKnightProvider backend={backend}>
        <CloudPublishProvider>
          <KeyboardListener />
          <TopBar />
          <Probe />
        </CloudPublishProvider>
      </DarkKnightProvider>
    );

    await waitFor(() => {
      expect(uiSnap?.activeModule).toBe("library");
      expect(catSnap?.allPhotos.length).toBe(2);
    });

    act(() => {
      catSnap!.selectPhoto("p1");
    });

    const ghostKeys = ["x", "p", "u", "1", "5", "6", "9", "ArrowRight", "ArrowLeft", "d", "c", "n", "e"];
    for (const key of ghostKeys) {
      await act(async () => {
        fireEvent.keyDown(window, { key });
      });
    }

    // Photo state & module must remain 100% untouched
    expect(uiSnap!.activeModule).toBe("library");
    expect(catSnap!.selectedPhotoId).toBe("p1");
    const freshP1 = catSnap!.allPhotos.find((p) => p.id === "p1")!;
    expect(freshP1.flag).toBe("pick");
    expect(freshP1.rating).toBe(0);
    expect(freshP1.colorLabel).toBe("none");

    // Safe global shortcuts still work: '?' opens shortcuts modal, Esc closes it, 'i' switches to Review
    fireEvent.keyDown(window, { key: "?" });
    expect(uiSnap!.shortcutsModalOpen).toBe(true);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(uiSnap!.shortcutsModalOpen).toBe(false);

    fireEvent.keyDown(window, { key: "l" });
    expect(uiSnap!.lightsOutMode).toBe("dimmed");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(uiSnap!.lightsOutMode).toBe("normal");

    fireEvent.keyDown(window, { key: "i" });
    await waitFor(() => expect(uiSnap!.activeModule).toBe("inbox"));
  });

  it("BUG-06 & PM P0-5: Develop Prev/Next & arrows step chronologically ASC and Done syncs Inbox resume ID + reconciles Outbox", async () => {
    const p1 = makePhoto("p1", "IMG_0001.JPG", "2026-05-01T10:00:00.000Z");
    const p2 = makePhoto("p2", "IMG_0002.JPG", "2026-05-01T10:05:00.000Z");
    const p3 = makePhoto("p3", "IMG_0003.JPG", "2026-05-01T10:10:00.000Z", { flag: "pick" });
    const p4 = makePhoto("p4", "IMG_0004.JPG", "2026-05-01T10:15:00.000Z");
    const storage = new MemoryStorage();
    storage.setItem("darkknight_seeded_v1", "true");
    // Catalog backend lists newest-first (DESC): [p4, p3, p2, p1]
    storage.setItem("darkknight_catalog_v1", JSON.stringify([p4, p3, p2, p1]));
    const backend = createBrowserBackend({ storage, autoSeed: false });

    // Queue p3 in Outbox before editing so we verify Done reconciles its edit hash
    enqueueApprovedPhoto(p3, {
      kind: "local_folder",
      autoDeliverOnApprove: false,
      writeXmpSidecar: false,
      format: "jpeg",
      quality: 90,
    });
    const initialHash = getOutboxSnapshot().byPhotoId.get("p3")!.editHash;

    let uiSnap: ReturnType<typeof useUi> | null = null;
    let catSnap: ReturnType<typeof useCatalog> | null = null;
    let devSnap: ReturnType<typeof useDevelop> | null = null;

    const Harness: React.FC = () => {
      const ui = useUi();
      const cat = useCatalog();
      const dev = useDevelop();
      uiSnap = ui;
      catSnap = cat;
      devSnap = dev;
      return (
        <>
          <KeyboardListener />
          <TopBar returnModule="inbox" />
          {ui.activeModule === "develop" && <DevelopView />}
        </>
      );
    };

    render(
      <DarkKnightProvider backend={backend}>
        <CloudPublishProvider>
          <Harness />
        </CloudPublishProvider>
      </DarkKnightProvider>
    );

    await waitFor(() => expect(catSnap?.photos.length).toBe(4));

    act(() => {
      catSnap!.selectPhoto("p2");
      uiSnap!.setActiveModule("develop");
    });

    await waitFor(() => expect(screen.getByTestId("btn-develop-next")).toBeTruthy());

    // Clicking Next from p2 moves FORWARD in time to p3 (NOT backwards to p1!)
    fireEvent.click(screen.getByTestId("btn-develop-next"));
    await waitFor(() => expect(catSnap!.selectedPhotoId).toBe("p3"));

    // Keyboard ArrowRight also moves forward chronologically to p4
    fireEvent.keyDown(window, { key: "ArrowRight" });
    await waitFor(() => expect(catSnap!.selectedPhotoId).toBe("p4"));
    expect((screen.getByTestId("btn-develop-next") as HTMLButtonElement).disabled).toBe(true);

    // Clicking Prev steps back chronologically to p3
    fireEvent.click(screen.getByTestId("btn-develop-prev"));
    await waitFor(() => expect(catSnap!.selectedPhotoId).toBe("p3"));

    // Make an edit on p3 and click Done
    act(() => {
      devSnap!.updateEditPatch({ exposure: 1.1 }, "Exposure +1.1", true);
    });

    fireEvent.click(screen.getByTestId("btn-edit-done"));

    await waitFor(() => expect(uiSnap!.activeModule).toBe("inbox"));
    expect(readInboxResumePhotoId()).toBe("p3");

    const rawAnchor = localStorage.getItem("dk_inbox_resume_anchor_v1");
    expect(rawAnchor).toBeTruthy();
    expect(JSON.parse(rawAnchor!).photoId).toBe("p3");

    const updatedOutbox = getOutboxSnapshot().byPhotoId.get("p3")!;
    expect(updatedOutbox.editHash).not.toBe(initialHash);
    expect(updatedOutbox.editHash).toBe(
      computeOutboxEditHash({ ...DEFAULT_EDIT_SETTINGS, exposure: 1.1 } as EditSettings)
    );
  });

  it("BUG-07: keyboard I/G exit from Develop reconciles Outbox + updates resume ID, and P/X in Develop sync Outbox & Trash", async () => {
    const p1 = makePhoto("p1", "IMG_0001.JPG", "2026-05-01T10:00:00.000Z", { flag: "pick" });
    const p2 = makePhoto("p2", "IMG_0002.JPG", "2026-05-01T10:05:00.000Z", { flag: "none" });
    const storage = new MemoryStorage();
    storage.setItem("darkknight_seeded_v1", "true");
    storage.setItem("darkknight_catalog_v1", JSON.stringify([p2, p1]));
    const backend = createBrowserBackend({ storage, autoSeed: false });

    enqueueApprovedPhoto(p1, {
      kind: "local_folder",
      autoDeliverOnApprove: false,
      writeXmpSidecar: false,
      format: "jpeg",
      quality: 90,
    });
    const hashBefore = getOutboxSnapshot().byPhotoId.get("p1")!.editHash;

    let uiSnap: ReturnType<typeof useUi> | null = null;
    let catSnap: ReturnType<typeof useCatalog> | null = null;
    let devSnap: ReturnType<typeof useDevelop> | null = null;

    const Harness: React.FC = () => {
      uiSnap = useUi();
      catSnap = useCatalog();
      devSnap = useDevelop();
      return <KeyboardListener />;
    };

    render(
      <DarkKnightProvider backend={backend}>
        <CloudPublishProvider>
          <Harness />
        </CloudPublishProvider>
      </DarkKnightProvider>
    );

    await waitFor(() => expect(catSnap?.allPhotos.length).toBe(2));

    // Enter Develop on picked p1, edit contrast, press 'i' -> flushes, reconciles Outbox, saves resume ID, returns to inbox
    act(() => {
      catSnap!.selectPhoto("p1");
      uiSnap!.setActiveModule("develop");
    });
    act(() => {
      devSnap!.updateEditPatch({ contrast: 25 }, "Contrast +25", true);
    });

    fireEvent.keyDown(window, { key: "i" });
    await waitFor(() => expect(uiSnap!.activeModule).toBe("inbox"));
    expect(readInboxResumePhotoId()).toBe("p1");
    expect(getOutboxSnapshot().byPhotoId.get("p1")!.editHash).not.toBe(hashBefore);
    expect(getOutboxSnapshot().byPhotoId.get("p1")!.editHash).toBe(
      computeOutboxEditHash({ ...DEFAULT_EDIT_SETTINGS, contrast: 25 })
    );

    // Re-enter Develop on unflagged p2: press 'p' -> sets flag pick AND enqueues to Outbox
    act(() => {
      catSnap!.selectPhoto("p2");
      uiSnap!.setActiveModule("develop");
    });
    await waitFor(() => expect(catSnap!.selectedPhotoId).toBe("p2"));

    fireEvent.keyDown(window, { key: "p" });
    await waitFor(() => {
      expect(catSnap!.allPhotos.find((p) => p.id === "p2")?.flag).toBe("pick");
      expect(getOutboxSnapshot().byPhotoId.get("p2")).toBeTruthy();
    });
    const runIdAfterFirstPick = getOutboxSnapshot().byPhotoId.get("p2")!.deliveryRunId;

    // Pressing 'p' again on already-picked p2 does NOT re-enqueue
    fireEvent.keyDown(window, { key: "p" });
    await act(async () => {
      await Promise.resolve();
    });
    expect(getOutboxSnapshot().byPhotoId.get("p2")!.deliveryRunId).toBe(runIdAfterFirstPick);

    // Pressing 'x' on p2 rejects it, removes undelivered Outbox item, and stages in Cleanup Trash
    fireEvent.keyDown(window, { key: "x" });
    await waitFor(() => {
      expect(catSnap!.allPhotos.find((p) => p.id === "p2")?.flag).toBe("reject");
      expect(getOutboxSnapshot().byPhotoId.get("p2")).toBeUndefined();
      expect(isStagedForCleanupTrash("p2")).toBe(true);
    });

    // Switch to picked p1, edit saturation, press 'g' -> reconciles Outbox and switches to Output (library)
    act(() => {
      catSnap!.selectPhoto("p1");
    });
    await waitFor(() => expect(catSnap!.selectedPhotoId).toBe("p1"));
    const hashBeforeG = getOutboxSnapshot().byPhotoId.get("p1")!.editHash;
    act(() => {
      devSnap!.updateEditPatch({ saturation: 18 }, "Saturation +18", true);
    });
    fireEvent.keyDown(window, { key: "g" });
    await waitFor(() => expect(uiSnap!.activeModule).toBe("library"));
    expect(getOutboxSnapshot().byPhotoId.get("p1")!.editHash).not.toBe(hashBeforeG);
  });

  it("BUG-09: OutboxView preserves active sub-tab (To Delete) across Edit -> Done round-trip", async () => {
    const kept = makePhoto("p-keep", "KEEP.JPG", "2026-05-01T10:00:00.000Z", { flag: "pick" });
    const rejected = makePhoto("p-rej", "REJECT.JPG", "2026-05-01T10:01:00.000Z", { flag: "reject" });
    const storage = new MemoryStorage();
    storage.setItem("darkknight_seeded_v1", "true");
    storage.setItem("darkknight_catalog_v1", JSON.stringify([rejected, kept]));
    const backend = createBrowserBackend({ storage, autoSeed: false });
    stageForCleanupTrash(["p-rej"]);

    let uiSnap: ReturnType<typeof useUi> | null = null;

    const Harness: React.FC = () => {
      const ui = useUi();
      uiSnap = ui;
      useEffect(() => {
        ui.setActiveModule("library");
      }, []);
      return (
        <>
          <TopBar returnModule="library" />
          {ui.activeModule === "library" && <OutboxView />}
          {ui.activeModule === "develop" && <div data-testid="mock-develop">Develop</div>}
        </>
      );
    };

    render(
      <DarkKnightProvider backend={backend}>
        <CloudPublishProvider>
          <Harness />
        </CloudPublishProvider>
      </DarkKnightProvider>
    );

    await waitFor(() => expect(screen.getByTestId("outbox-tab-skipped")).toBeTruthy());

    // Switch to To Delete sub-tab
    fireEvent.click(screen.getByTestId("outbox-tab-skipped"));
    expect(screen.getByTestId("outbox-tab-skipped").getAttribute("aria-selected")).toBe("true");

    // Click Edit on the rejected card
    const editBtn = await screen.findByTestId("btn-outbox-edit-p-rej");
    fireEvent.click(editBtn);

    await waitFor(() => expect(uiSnap!.activeModule).toBe("develop"));

    // Click Done -> returns to Output with To Delete STILL active!
    fireEvent.click(screen.getByTestId("btn-edit-done"));
    await waitFor(() => expect(uiSnap!.activeModule).toBe("library"));
    const skippedTabAfter = await screen.findByTestId("outbox-tab-skipped");
    expect(skippedTabAfter.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByTestId("outbox-tab-ready").getAttribute("aria-selected")).toBe("false");
  });

  it("BUG-11: importing files while in Develop keeps user in Develop, preserves selectedPhotoId, and shows Review toast", async () => {
    const p1 = makePhoto("p1", "IMG_0001.JPG", "2026-05-01T10:00:00.000Z");
    const p2 = makePhoto("p2", "IMG_0002.JPG", "2026-05-01T10:05:00.000Z");
    const pNew = makePhoto("p-new", "NEW_0003.JPG", "2026-05-01T10:10:00.000Z");
    const storage = new MemoryStorage();
    storage.setItem("darkknight_seeded_v1", "true");
    storage.setItem("darkknight_catalog_v1", JSON.stringify([p2, p1]));
    const baseBackend = createBrowserBackend({ storage, autoSeed: false });

    const listRef: PhotoRecord[] = [p2, p1];
    const customBackend = Object.assign(
      Object.create(Object.getPrototypeOf(baseBackend)),
      baseBackend,
      {
        listPhotos: vi.fn(async () => [...listRef]),
        importBrowserFiles: vi.fn(async () => {
          listRef.unshift(pNew);
          return {
            importedCount: 1,
            skippedCount: 0,
            photos: [pNew],
          };
        }),
      }
    );

    let uiSnap: ReturnType<typeof useUi> | null = null;
    let catSnap: ReturnType<typeof useCatalog> | null = null;

    const Harness: React.FC = () => {
      uiSnap = useUi();
      catSnap = useCatalog();
      return (
        <>
          <TopBar returnModule="inbox" />
          {uiSnap.activeModule === "develop" && <DevelopView />}
          <Toast />
        </>
      );
    };

    render(
      <DarkKnightProvider backend={customBackend}>
        <CloudPublishProvider>
          <Harness />
        </CloudPublishProvider>
      </DarkKnightProvider>
    );

    await waitFor(() => expect(catSnap?.allPhotos.length).toBe(2));

    act(() => {
      catSnap!.selectPhoto("p1");
      uiSnap!.setActiveModule("develop");
    });
    await waitFor(() => {
      expect(uiSnap!.activeModule).toBe("develop");
      expect(catSnap!.selectedPhotoId).toBe("p1");
    });

    // Import a new file while in Develop
    const input = screen.getByTestId("browser-file-input") as HTMLInputElement;
    const file = new File([new Uint8Array([1, 2, 3])], "NEW_0003.JPG", { type: "image/jpeg" });
    fireEvent.change(input, { target: { files: [file] } });

    await waitFor(() => {
      expect(catSnap!.allPhotos.length).toBe(3);
      expect(screen.getByTestId("status-toast").textContent).toContain("Imported 1 photo to Review");
    });

    // User stayed in Develop and selection was NOT hijacked to p-new!
    expect(uiSnap!.activeModule).toBe("develop");
    expect(catSnap!.selectedPhotoId).toBe("p1");
  });

  it("Audit P1-7: DevelopView resets loaded state & hides stale previous-photo pixels while next photo preview is loading", async () => {
    const p1 = makePhoto("p1", "IMG_0001.JPG", "2026-05-01T10:00:00.000Z");
    const p2 = makePhoto("p2", "IMG_0002.JPG", "2026-05-01T10:05:00.000Z");
    const storage = new MemoryStorage();
    storage.setItem("darkknight_seeded_v1", "true");
    storage.setItem("darkknight_catalog_v1", JSON.stringify([p2, p1]));
    const baseBackend = createBrowserBackend({ storage, autoSeed: false });

    const cache = new MediaCache();
    cache.setPreview("p1", {
      photoId: "p1",
      dataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8b8AAAAASUVORK5CYII=",
      width: 100,
      height: 100,
      mimeType: "image/png",
    });

    // Keep p2 preview pending forever so we can inspect DevelopView while p2 is still loading
    const customBackend = Object.assign(
      Object.create(Object.getPrototypeOf(baseBackend)),
      baseBackend,
      {
        getPhotoPreview: vi.fn(async (id: string) => {
          if (id === "p1") {
            return cache.getPreview("p1")!;
          }
          return new Promise<never>(() => {});
        }),
      }
    );

    // Mock Image so loadCachedPreviewImage resolves synchronously-ish in jsdom
    class MockImage {
      naturalWidth = 100;
      naturalHeight = 100;
      width = 100;
      height = 100;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      private _src = "";
      get src() {
        return this._src;
      }
      set src(val: string) {
        this._src = val;
        queueMicrotask(() => this.onload?.());
      }
    }
    window.Image = MockImage as unknown as typeof window.Image;

    let catSnap: ReturnType<typeof useCatalog> | null = null;
    let vpSnap: ReturnType<typeof useViewport> | null = null;

    const Harness: React.FC = () => {
      const ui = useUi();
      catSnap = useCatalog();
      vpSnap = useViewport();
      useEffect(() => {
        ui.setActiveModule("develop");
      }, []);
      return <DevelopView />;
    };

    render(
      <DarkKnightProvider backend={customBackend} cache={cache}>
        <CloudPublishProvider>
          <Harness />
        </CloudPublishProvider>
      </DarkKnightProvider>
    );

    await waitFor(() => expect(catSnap?.allPhotos.length).toBe(2));

    act(() => {
      catSnap!.selectPhoto("p1");
    });

    await waitFor(() => {
      const canvas = screen.getByTestId("develop-canvas");
      expect(canvas.getAttribute("data-photo-id")).toBe("p1");
      expect(canvas.getAttribute("data-image-ready")).toBe("true");
    });

    // Enable WB Eyedropper and step forward to p2 whose preview has NOT arrived yet
    act(() => {
      vpSnap!.toggleWbPickerMode();
    });
    fireEvent.click(screen.getByTestId("btn-develop-next"));

    await waitFor(() => {
      const canvas = screen.getByTestId("develop-canvas");
      expect(canvas.getAttribute("data-photo-id")).toBe("p2");
      expect(canvas.getAttribute("data-image-ready")).toBe("false");
      expect(canvas.style.opacity).toBe("0");
    });

    // Clicking canvas while p2 preview is not ready must NOT sample p1's stale pixels
    const tempBefore = catSnap!.allPhotos.find((p) => p.id === "p2")!.edits.temperature;
    fireEvent.click(screen.getByTestId("develop-canvas"), { clientX: 50, clientY: 50 });
    expect(catSnap!.allPhotos.find((p) => p.id === "p2")!.edits.temperature).toBe(tempBefore);
  });
});
