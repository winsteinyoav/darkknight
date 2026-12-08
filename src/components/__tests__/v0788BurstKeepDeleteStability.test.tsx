/**
 * @vitest-environment jsdom
 */
import { useSyncExternalStore } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { DEFAULT_EDIT_SETTINGS, type Flag, type PhotoRecord } from "../../types/darkknight";
import type { CatalogScanReport } from "../../types/ipc";
import { MediaCache } from "../../services/mediaCache";

// Reactive in-memory catalog store so setFlag / setFlagsBatch trigger authentic React re-renders
let storePhotos: PhotoRecord[] = [];
let storeListeners = new Set<() => void>();
let flagWriteDelayMs = 0;

function emitStoreChange() {
  for (const l of storeListeners) l();
}

function setStorePhotos(next: PhotoRecord[]) {
  storePhotos = next;
  emitStoreChange();
}

function getPhotoFlag(id: string): Flag | undefined {
  return storePhotos.find((p) => p.id === id)?.flag;
}

function applyFlagUpdates(updates: Array<{ photoId: string; flag: Flag }>) {
  const byId = new Map(updates.map((u) => [u.photoId, u.flag]));
  storePhotos = storePhotos.map((p) => {
    const nextFlag = byId.get(p.id);
    return nextFlag !== undefined ? { ...p, flag: nextFlag } : p;
  });
  emitStoreChange();
}

const mockCache = new MediaCache();
const mockSelectPhoto = vi.fn();
const mockEnsureThumbnail = vi.fn();
const mockEnsurePreview = vi.fn();
const mockSetActiveModule = vi.fn();
const mockShowToast = vi.fn();
const mockScanCatalog = vi.fn<() => Promise<CatalogScanReport>>();

const mockSetFlag = vi.fn(async (flag: Flag, photoId?: string) => {
  if (flagWriteDelayMs > 0) {
    await new Promise<void>((resolve) => window.setTimeout(resolve, flagWriteDelayMs));
  }
  if (photoId) applyFlagUpdates([{ photoId, flag }]);
});

const mockSetFlagsBatch = vi.fn(async (updates: Array<{ photoId: string; flag: Flag }>) => {
  if (flagWriteDelayMs > 0) {
    await new Promise<void>((resolve) => window.setTimeout(resolve, flagWriteDelayMs));
  }
  applyFlagUpdates(updates);
});

vi.mock("../../engine/webglRenderer", () => ({
  DevelopRenderer: class {
    setImage() {}
    render() {}
    dispose() {}
  },
  loadCachedPreviewImage: vi.fn().mockResolvedValue({
    img: { naturalWidth: 4000, naturalHeight: 3000 },
  }),
}));

vi.mock("../../store/useDarkKnightStore", () => ({
  useMediaCache: () => mockCache,
  useUi: () => ({
    isDesktop: false,
    setActiveModule: mockSetActiveModule,
    showToast: mockShowToast,
  }),
  useCatalog: () => {
    const allPhotos = useSyncExternalStore(
      (cb) => {
        storeListeners.add(cb);
        return () => storeListeners.delete(cb);
      },
      () => storePhotos
    );
    return {
      isLoading: false,
      allPhotos,
      selectPhoto: mockSelectPhoto,
      setFlag: mockSetFlag,
      setFlagsBatch: mockSetFlagsBatch,
      ensureThumbnail: mockEnsureThumbnail,
      ensurePreview: mockEnsurePreview,
    };
  },
}));

vi.mock("../../store/UiContext", () => ({
  useStoreInternals: () => ({
    backend: {
      scanCatalogDuplicatesAndIntegrity: mockScanCatalog,
    },
    bridgeRef: { current: { patchLocalPhoto: vi.fn() } },
    cache: mockCache,
  }),
}));

import { clearInboxScanReportCacheForTests, InboxView } from "../InboxView";
import { InboxStageCanvas } from "../InboxStageCanvas";
import {
  getOutboxSnapshot,
  resetOutboxForTests,
} from "../../services/outboxStore";
import {
  getCleanupTrashIds,
  resetCleanupTrashForTests,
  stageForCleanupTrash,
} from "../../services/cleanupTrashStore";

function makePhoto(
  id: string,
  capturedAt: string,
  flag: Flag = "none"
): PhotoRecord {
  return {
    id,
    fileName: `${id}.JPG`,
    filePath: `/photos/${id}.JPG`,
    folderPath: "/photos",
    format: "JPEG",
    width: 4000,
    height: 3000,
    fileSize: 2_000_000,
    importedAt: capturedAt,
    capturedAt,
    rating: 0,
    flag,
    colorLabel: "none",
    isVirtualCopy: false,
    parentPhotoId: null,
    copyName: null,
    edits: { ...DEFAULT_EDIT_SETTINGS },
    exif: {
      cameraMake: "Canon",
      cameraModel: "R6",
      lens: "35mm",
      focalLength: 35,
      aperture: 2.0,
      shutterSpeed: "1/500s",
      iso: 200,
    },
  };
}

function dispatchPointer(
  el: HTMLElement,
  type: "pointerdown" | "pointermove" | "pointerup",
  pointerType: "touch" | "mouse",
  pointerId: number,
  clientX: number,
  clientY: number
) {
  const ev = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX,
    clientY,
    button: 0,
  });
  Object.defineProperty(ev, "pointerType", { value: pointerType });
  Object.defineProperty(ev, "pointerId", { value: pointerId });
  Object.defineProperty(ev, "isPrimary", { value: true });
  fireEvent(el, ev);
}

function makeStandardBurstDeck() {
  const photos = [
    makePhoto("A1", "2026-06-01T10:00:00Z"),
    makePhoto("A2", "2026-06-01T10:00:01Z"),
    makePhoto("A3", "2026-06-01T10:00:02Z"),
    makePhoto("A4", "2026-06-01T10:00:03Z"),
    makePhoto("SOLO_2", "2026-06-01T10:05:00Z"),
    makePhoto("B1", "2026-06-01T10:10:00Z"),
    makePhoto("B2", "2026-06-01T10:10:01Z"),
  ];
  const report: CatalogScanReport = {
    scannedCount: photos.length,
    duplicateGroupCount: 0,
    burstGroupCount: 2,
    offlineCount: 0,
    offlinePhotoIds: [],
    durationMs: 5,
    groups: [
      {
        id: "burst_A",
        kind: "burst",
        photoIds: ["A1", "A2", "A3", "A4"],
        bestPhotoId: "A1",
        maxHammingDistance: 4,
        similarityPct: 96,
      },
      {
        id: "burst_B",
        kind: "burst",
        photoIds: ["B1", "B2"],
        bestPhotoId: "B1",
        maxHammingDistance: 4,
        similarityPct: 95,
      },
    ],
  };
  return { photos, report };
}

async function flushPromises(turns = 4) {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve();
  }
}

function getActiveCanvasPhotoId(): string | null {
  return screen.getByTestId("inbox-canvas").getAttribute("data-photo-id");
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.clearAllMocks();
  clearInboxScanReportCacheForTests();
  resetOutboxForTests();
  resetCleanupTrashForTests();
  flagWriteDelayMs = 0;
  storePhotos = [];
  storeListeners = new Set();
  mockCache.clear();
  window.localStorage.clear();
  window.sessionStorage.clear();
});

describe("v0.78.8 Similar Pictures / Burst Keep/Delete Jump & Stale-Swipe Fixes", () => {
  it("Bug #1: discarding a middle burst sibling (A3) advances strictly forward to A4 (never A1), and wraps only from end (A4 -> A1)", async () => {
    const { photos, report } = makeStandardBurstDeck();
    for (const p of photos) {
      mockCache.setPreview(p.id, {
        photoId: p.id,
        dataUrl: `data:image/jpeg;base64,${p.id}`,
        mimeType: "image/jpeg",
        width: 400,
        height: 300,
      });
    }
    setStorePhotos(photos);
    mockScanCatalog.mockResolvedValue(report);

    render(<InboxView />);
    await act(async () => {
      await flushPromises();
    });

    expect(getActiveCanvasPhotoId()).toBe("A1");

    // Select burst sibling A3 (index 2 of [A1, A2, A3, A4])
    fireEvent.click(screen.getByTestId("inbox-burst-thumb-A3"));
    expect(getActiveCanvasPhotoId()).toBe("A3");

    // Drag left on A3 -> underlay MUST preview A4 (NOT A1!)
    const vp = screen.getByTestId("inbox-stage-viewport");
    dispatchPointer(vp, "pointerdown", "touch", 1, 260, 200);
    dispatchPointer(vp, "pointermove", "touch", 1, 210, 202);
    const underlayImg = screen.getByTestId("inbox-underlay-card").querySelector("img");
    expect(underlayImg?.getAttribute("src")).toContain("A4");
    // Cancel short drag cleanly
    dispatchPointer(vp, "pointerup", "touch", 1, 240, 200);

    // Click Dock Delete on A3 -> MUST land on A4 (never jump backward to A1!)
    await act(async () => {
      fireEvent.click(screen.getByTestId("btn-inbox-discard"));
      await flushPromises();
    });
    expect(getPhotoFlag("A3")).toBe("reject");
    expect(getActiveCanvasPhotoId()).toBe("A4");

    // Now discard A4 (last in burst) -> wraps forward cleanly to A1!
    await act(async () => {
      fireEvent.click(screen.getByTestId("btn-inbox-discard"));
      await flushPromises();
    });
    expect(getPhotoFlag("A4")).toBe("reject");
    expect(getActiveCanvasPhotoId()).toBe("A1");
  });

  it("Bug #4: keeping or discarding an item before a partially-reviewed burst lands on first pending sibling B2 (never already-deleted B1)", async () => {
    const photos = [
      makePhoto("SOLO_1", "2026-06-01T10:00:00Z", "none"),
      makePhoto("SOLO_2", "2026-06-01T10:01:00Z", "none"),
      makePhoto("B1", "2026-06-01T10:02:00Z", "reject"),
      makePhoto("B2", "2026-06-01T10:02:01Z", "none"),
      makePhoto("B3", "2026-06-01T10:02:02Z", "none"),
    ];
    for (const p of photos) {
      mockCache.setPreview(p.id, {
        photoId: p.id,
        dataUrl: `data:image/jpeg;base64,${p.id}`,
        mimeType: "image/jpeg",
        width: 400,
        height: 300,
      });
    }
    setStorePhotos(photos);
    mockScanCatalog.mockResolvedValue({
      scannedCount: photos.length,
      duplicateGroupCount: 0,
      burstGroupCount: 1,
      offlineCount: 0,
      offlinePhotoIds: [],
      durationMs: 4,
      groups: [
        {
          id: "burst_B",
          kind: "burst",
          photoIds: ["B1", "B2", "B3"],
          bestPhotoId: "B1",
          maxHammingDistance: 4,
          similarityPct: 95,
        },
      ],
    });

    render(<InboxView />);
    await act(async () => {
      await flushPromises();
    });

    // Advance to SOLO_2
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(getActiveCanvasPhotoId()).toBe("SOLO_2");

    // Drag right on SOLO_2 -> underlay MUST preview B2 (skipping already-rejected B1!)
    const vp = screen.getByTestId("inbox-stage-viewport");
    dispatchPointer(vp, "pointerdown", "touch", 1, 100, 200);
    dispatchPointer(vp, "pointermove", "touch", 1, 160, 202);
    const underlayImg = screen.getByTestId("inbox-underlay-card").querySelector("img");
    expect(underlayImg?.getAttribute("src")).toContain("B2");
    dispatchPointer(vp, "pointerup", "touch", 1, 120, 200);

    // Keep SOLO_2 -> MUST land directly on B2 (never B1!)
    await act(async () => {
      fireEvent.click(screen.getByTestId("btn-inbox-keep"));
      await flushPromises();
    });
    expect(getPhotoFlag("SOLO_2")).toBe("pick");
    expect(getActiveCanvasPhotoId()).toBe("B2");
  });

  it("Bug #5: discarding the last pending sibling in a burst with an already-kept sibling jumps directly to SOLO_2 with zero flash to A1, and ArrowRight skips both kept & rejected siblings", async () => {
    const photos = [
      makePhoto("A1", "2026-06-01T10:00:00Z", "pick"),
      makePhoto("A2", "2026-06-01T10:00:01Z", "none"),
      makePhoto("SOLO_2", "2026-06-01T10:05:00Z", "none"),
    ];
    setStorePhotos(photos);
    mockScanCatalog.mockResolvedValue({
      scannedCount: photos.length,
      duplicateGroupCount: 0,
      burstGroupCount: 1,
      offlineCount: 0,
      offlinePhotoIds: [],
      durationMs: 4,
      groups: [
        {
          id: "burst_A",
          kind: "burst",
          photoIds: ["A1", "A2"],
          bestPhotoId: "A1",
          maxHammingDistance: 4,
          similarityPct: 96,
        },
      ],
    });

    const renderedIds: string[] = [];
    mockSelectPhoto.mockImplementation((id: string) => renderedIds.push(id));

    render(<InboxView />);
    await act(async () => {
      await flushPromises();
    });

    // Initial selection MUST skip already-kept A1 and land directly on pending A2
    expect(getActiveCanvasPhotoId()).toBe("A2");
    expect(renderedIds).not.toContain("A1");

    // ArrowRight from A2 MUST skip kept A1 and go straight to SOLO_2 (and back to A2)
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(getActiveCanvasPhotoId()).toBe("SOLO_2");
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    expect(getActiveCanvasPhotoId()).toBe("A2");
    expect(renderedIds).not.toContain("A1");

    // Discarding last pending sibling A2 MUST advance straight to SOLO_2 with ZERO flash to A1!
    await act(async () => {
      fireEvent.click(screen.getByTestId("btn-inbox-discard"));
      await flushPromises();
    });
    expect(getPhotoFlag("A2")).toBe("reject");
    expect(getActiveCanvasPhotoId()).toBe("SOLO_2");
    expect(renderedIds).not.toContain("A1");
  });

  it("Bug #2 (D1): Swipe-Left A1 -> at 90ms Dock Keep flushes A1=reject, keeps ONLY A2 (NEVER auto-rejecting A3..A4), and lands on A3", async () => {
    vi.useFakeTimers();
    const { photos, report } = makeStandardBurstDeck();
    setStorePhotos(photos);
    mockScanCatalog.mockResolvedValue(report);

    render(<InboxView />);
    await act(async () => {
      await flushPromises();
    });
    expect(getActiveCanvasPhotoId()).toBe("A1");

    const vp = screen.getByTestId("inbox-stage-viewport");
    // Swipe-Left A1
    dispatchPointer(vp, "pointerdown", "touch", 1, 260, 200);
    dispatchPointer(vp, "pointermove", "touch", 1, 130, 205);
    dispatchPointer(vp, "pointerup", "touch", 1, 130, 205);
    expect(screen.getByTestId("inbox-single-pane").getAttribute("data-swipe-state")).toBe("exiting-left");

    // At 90ms (mid-exit, seeing A2 underlay), user taps Dock Keep
    await act(async () => {
      vi.advanceTimersByTime(90);
      fireEvent.click(screen.getByTestId("btn-inbox-keep"));
      await flushPromises();
    });

    // Advance well past 235ms exit timer -> stale timer MUST NOT corrupt A3 or SOLO_2!
    await act(async () => {
      vi.advanceTimersByTime(400);
      await flushPromises();
    });

    expect(getPhotoFlag("A1")).toBe("reject");
    expect(getPhotoFlag("A2")).toBe("pick");
    expect(getPhotoFlag("A3")).toBe("none");
    expect(getPhotoFlag("A4")).toBe("none");
    expect(getPhotoFlag("SOLO_2")).toBe("none");
    expect(getActiveCanvasPhotoId()).toBe("A3");
  });

  it("Bug #2 (D2): Swipe-Left A1 -> at 90ms Click Burst Thumb A3 flushes A1=reject and stays locked on untouched A3", async () => {
    vi.useFakeTimers();
    const { photos, report } = makeStandardBurstDeck();
    setStorePhotos(photos);
    mockScanCatalog.mockResolvedValue(report);

    render(<InboxView />);
    await act(async () => {
      await flushPromises();
    });

    const vp = screen.getByTestId("inbox-stage-viewport");
    dispatchPointer(vp, "pointerdown", "touch", 1, 260, 200);
    dispatchPointer(vp, "pointermove", "touch", 1, 130, 205);
    dispatchPointer(vp, "pointerup", "touch", 1, 130, 205);

    await act(async () => {
      vi.advanceTimersByTime(90);
      fireEvent.click(screen.getByTestId("inbox-burst-thumb-A3"));
      await flushPromises();
    });

    expect(getActiveCanvasPhotoId()).toBe("A3");

    // Advance past 235ms -> stale timer MUST NOT delete A3 or jump back!
    await act(async () => {
      vi.advanceTimersByTime(400);
      await flushPromises();
    });

    expect(getPhotoFlag("A1")).toBe("reject");
    expect(getPhotoFlag("A2")).toBe("none");
    expect(getPhotoFlag("A3")).toBe("none");
    expect(getPhotoFlag("A4")).toBe("none");
    expect(getActiveCanvasPhotoId()).toBe("A3");
  });

  it("Bug #2 (D3): Swipe-Right A1 -> at 90ms Dock Delete flushes A1=pick (NEVER auto-rejecting siblings), discards A2, and lands on A3", async () => {
    vi.useFakeTimers();
    const { photos, report } = makeStandardBurstDeck();
    setStorePhotos(photos);
    mockScanCatalog.mockResolvedValue(report);

    render(<InboxView />);
    await act(async () => {
      await flushPromises();
    });

    const vp = screen.getByTestId("inbox-stage-viewport");
    // Swipe-Right A1
    dispatchPointer(vp, "pointerdown", "touch", 1, 100, 200);
    dispatchPointer(vp, "pointermove", "touch", 1, 240, 205);
    dispatchPointer(vp, "pointerup", "touch", 1, 240, 205);
    expect(screen.getByTestId("inbox-single-pane").getAttribute("data-swipe-state")).toBe("exiting-right");

    // At 90ms (seeing A2 underlay), user taps Dock Delete
    await act(async () => {
      vi.advanceTimersByTime(90);
      fireEvent.click(screen.getByTestId("btn-inbox-discard"));
      await flushPromises();
    });

    await act(async () => {
      vi.advanceTimersByTime(400);
      await flushPromises();
    });

    expect(getPhotoFlag("A1")).toBe("pick");
    expect(getPhotoFlag("A2")).toBe("reject");
    expect(getPhotoFlag("A3")).toBe("none");
    expect(getPhotoFlag("A4")).toBe("none");
    expect(getPhotoFlag("SOLO_2")).toBe("none");
    expect(getActiveCanvasPhotoId()).toBe("A3");
  });

  it("Bug #2 (D5): Swipe-Left A1 -> at 90ms ArrowRight flushes A1=reject and lands cleanly on untouched A2", async () => {
    vi.useFakeTimers();
    const { photos, report } = makeStandardBurstDeck();
    setStorePhotos(photos);
    mockScanCatalog.mockResolvedValue(report);

    render(<InboxView />);
    await act(async () => {
      await flushPromises();
    });

    const vp = screen.getByTestId("inbox-stage-viewport");
    dispatchPointer(vp, "pointerdown", "touch", 1, 260, 200);
    dispatchPointer(vp, "pointermove", "touch", 1, 130, 205);
    dispatchPointer(vp, "pointerup", "touch", 1, 130, 205);

    await act(async () => {
      vi.advanceTimersByTime(90);
      fireEvent.keyDown(window, { key: "ArrowRight" });
      await flushPromises();
    });

    expect(getActiveCanvasPhotoId()).toBe("A2");

    await act(async () => {
      vi.advanceTimersByTime(400);
      await flushPromises();
    });

    expect(getPhotoFlag("A1")).toBe("reject");
    expect(getPhotoFlag("A2")).toBe("none");
    expect(getPhotoFlag("A3")).toBe("none");
    expect(getPhotoFlag("A4")).toBe("none");
    expect(getActiveCanvasPhotoId()).toBe("A2");
  });

  it("Bug #2 (Safety Backstop): external activePhotoId swap mid-exit cancels stale exit timer completely", () => {
    vi.useFakeTimers();
    const onSwipeKeep = vi.fn();
    const onSwipeDiscard = vi.fn();
    const p1 = makePhoto("p1", "2026-06-01T10:00:00Z");
    const p2 = makePhoto("p2", "2026-06-01T10:01:00Z");

    const { rerender } = render(
      <InboxStageCanvas
        activePhoto={p1}
        nextKeepPhoto={p2}
        nextDiscardPhoto={p2}
        showBeforeExternal={false}
        activeAssessment={null}
        hasPrev={false}
        hasNext={true}
        ensurePreview={() => {}}
        onNavigate={() => {}}
        onSwipeKeep={onSwipeKeep}
        onSwipeDiscard={onSwipeDiscard}
      />
    );

    const vp = screen.getByTestId("inbox-stage-viewport");
    dispatchPointer(vp, "pointerdown", "touch", 1, 260, 200);
    dispatchPointer(vp, "pointermove", "touch", 1, 130, 205);
    dispatchPointer(vp, "pointerup", "touch", 1, 130, 205);
    expect(screen.getByTestId("inbox-single-pane").getAttribute("data-swipe-state")).toBe("exiting-left");

    // External photo switch at 90ms without calling flush
    act(() => {
      vi.advanceTimersByTime(90);
    });
    rerender(
      <InboxStageCanvas
        activePhoto={p2}
        nextKeepPhoto={null}
        nextDiscardPhoto={null}
        showBeforeExternal={false}
        activeAssessment={null}
        hasPrev={true}
        hasNext={false}
        ensurePreview={() => {}}
        onNavigate={() => {}}
        onSwipeKeep={onSwipeKeep}
        onSwipeDiscard={onSwipeDiscard}
      />
    );

    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(onSwipeDiscard).not.toHaveBeenCalled();
    expect(onSwipeKeep).not.toHaveBeenCalled();
  });

  it("Bug #3 (D4 Touch): rapid Swipe-Left A1 -> at 90ms start dragging Swipe-Right on A2 completes BOTH gestures cleanly without aborting gesture 2", async () => {
    vi.useFakeTimers();
    const { photos, report } = makeStandardBurstDeck();
    setStorePhotos(photos);
    mockScanCatalog.mockResolvedValue(report);

    render(<InboxView />);
    await act(async () => {
      await flushPromises();
    });
    expect(getActiveCanvasPhotoId()).toBe("A1");

    const vp = screen.getByTestId("inbox-stage-viewport");
    // Gesture 1: Touch Swipe-Left on A1
    dispatchPointer(vp, "pointerdown", "touch", 1, 260, 200);
    dispatchPointer(vp, "pointermove", "touch", 1, 130, 205);
    dispatchPointer(vp, "pointerup", "touch", 1, 130, 205);
    expect(screen.getByTestId("inbox-single-pane").getAttribute("data-swipe-state")).toBe("exiting-left");

    // At 90ms, user presses down on the incoming A2 card (flushing A1 -> A2 while finger is down!)
    await act(async () => {
      vi.advanceTimersByTime(90);
      dispatchPointer(vp, "pointerdown", "touch", 2, 120, 200);
      await flushPromises();
    });
    expect(getActiveCanvasPhotoId()).toBe("A2");
    expect(getPhotoFlag("A1")).toBe("reject");

    // Continue dragging Gesture 2 right on A2 -> MUST stay alive (NOT aborted by A1->A2 effect!)
    act(() => {
      dispatchPointer(vp, "pointermove", "touch", 2, 260, 204);
    });
    expect(screen.getByTestId("inbox-single-pane").getAttribute("data-swipe-state")).toBe("dragging");
    expect(screen.getByTestId("inbox-swipe-stamp-keep")).toBeTruthy();

    // Release Gesture 2 -> triggers exiting-right on A2
    act(() => {
      dispatchPointer(vp, "pointerup", "touch", 2, 260, 204);
    });
    expect(screen.getByTestId("inbox-single-pane").getAttribute("data-swipe-state")).toBe("exiting-right");

    // After 235ms exit completes, ONLY A2 is kept (A3..A4 stay pending!) and deck lands cleanly on A3!
    await act(async () => {
      vi.advanceTimersByTime(260);
      await flushPromises();
    });
    expect(getPhotoFlag("A1")).toBe("reject");
    expect(getPhotoFlag("A2")).toBe("pick");
    expect(getPhotoFlag("A3")).toBe("none");
    expect(getPhotoFlag("A4")).toBe("none");
    expect(getPhotoFlag("SOLO_2")).toBe("none");
    expect(getActiveCanvasPhotoId()).toBe("A3");
  });

  it("Bug #3 (D4 Mouse): rapid desktop mouse Swipe-Left A1 -> at 90ms Swipe-Right on A2 completes BOTH gestures cleanly", async () => {
    vi.useFakeTimers();
    const { photos, report } = makeStandardBurstDeck();
    setStorePhotos(photos);
    mockScanCatalog.mockResolvedValue(report);

    render(<InboxView />);
    await act(async () => {
      await flushPromises();
    });
    expect(getActiveCanvasPhotoId()).toBe("A1");

    const vp = screen.getByTestId("inbox-stage-viewport");
    // Gesture 1: Mouse Swipe-Left on A1
    dispatchPointer(vp, "pointerdown", "mouse", 10, 280, 200);
    dispatchPointer(vp, "pointermove", "mouse", 10, 140, 202);
    dispatchPointer(vp, "pointerup", "mouse", 10, 140, 202);
    expect(screen.getByTestId("inbox-single-pane").getAttribute("data-swipe-state")).toBe("exiting-left");

    // At 90ms, mouse down on incoming A2 -> flushes A1 -> A2 without killing mouseSwipeRef
    await act(async () => {
      vi.advanceTimersByTime(90);
      dispatchPointer(vp, "pointerdown", "mouse", 11, 120, 200);
      await flushPromises();
    });
    expect(getActiveCanvasPhotoId()).toBe("A2");

    // Drag mouse right on A2 and release -> commits Keep on A2
    act(() => {
      dispatchPointer(vp, "pointermove", "mouse", 11, 260, 204);
    });
    expect(screen.getByTestId("inbox-single-pane").getAttribute("data-swipe-state")).toBe("dragging");

    act(() => {
      dispatchPointer(vp, "pointerup", "mouse", 11, 260, 204);
    });
    expect(screen.getByTestId("inbox-single-pane").getAttribute("data-swipe-state")).toBe("exiting-right");

    await act(async () => {
      vi.advanceTimersByTime(260);
      await flushPromises();
    });
    expect(getPhotoFlag("A1")).toBe("reject");
    expect(getPhotoFlag("A2")).toBe("pick");
    expect(getPhotoFlag("A3")).toBe("none");
    expect(getPhotoFlag("A4")).toBe("none");
    expect(getPhotoFlag("SOLO_2")).toBe("none");
    expect(getActiveCanvasPhotoId()).toBe("A3");
  });

  it("Bug #2 (D1 async IPC): serialized action queue never drops Dock Keep even when flushed setFlag takes 40ms", async () => {
    vi.useFakeTimers();
    flagWriteDelayMs = 40;
    const { photos, report } = makeStandardBurstDeck();
    setStorePhotos(photos);
    mockScanCatalog.mockResolvedValue(report);

    render(<InboxView />);
    await act(async () => {
      await flushPromises();
    });

    const vp = screen.getByTestId("inbox-stage-viewport");
    dispatchPointer(vp, "pointerdown", "touch", 1, 260, 200);
    dispatchPointer(vp, "pointermove", "touch", 1, 130, 205);
    dispatchPointer(vp, "pointerup", "touch", 1, 130, 205);

    await act(async () => {
      vi.advanceTimersByTime(90);
      fireEvent.click(screen.getByTestId("btn-inbox-keep"));
      await flushPromises();
    });

    // Advance timers asynchronously so sequential 40ms queued writes both schedule & resolve
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
      await flushPromises();
    });

    expect(getPhotoFlag("A1")).toBe("reject");
    expect(getPhotoFlag("A2")).toBe("pick");
    expect(getPhotoFlag("A3")).toBe("none");
    expect(getPhotoFlag("A4")).toBe("none");
    expect(getPhotoFlag("SOLO_2")).toBe("none");
    expect(getActiveCanvasPhotoId()).toBe("A3");
  });

  it("Bug #3 (D4 same-tick flick): completing pointerdown+move+up before React re-renders still locks swipe #2 onto A2", async () => {
    vi.useFakeTimers();
    const { photos, report } = makeStandardBurstDeck();
    setStorePhotos(photos);
    mockScanCatalog.mockResolvedValue(report);

    render(<InboxView />);
    await act(async () => {
      await flushPromises();
    });

    const vp = screen.getByTestId("inbox-stage-viewport");
    // Gesture 1: Swipe-Left A1
    dispatchPointer(vp, "pointerdown", "touch", 1, 260, 200);
    dispatchPointer(vp, "pointermove", "touch", 1, 130, 205);
    dispatchPointer(vp, "pointerup", "touch", 1, 130, 205);

    // At 90ms, fire full Swipe-Right gesture in a SINGLE synchronous act tick before React renders A2
    await act(async () => {
      vi.advanceTimersByTime(90);
      dispatchPointer(vp, "pointerdown", "touch", 2, 120, 200);
      dispatchPointer(vp, "pointermove", "touch", 2, 260, 204);
      dispatchPointer(vp, "pointerup", "touch", 2, 260, 204);
      await flushPromises();
    });

    // Let A2's 235ms exit animation finish
    await act(async () => {
      vi.advanceTimersByTime(260);
      await flushPromises();
    });

    expect(getPhotoFlag("A1")).toBe("reject");
    expect(getPhotoFlag("A2")).toBe("pick");
    expect(getPhotoFlag("A3")).toBe("none");
    expect(getPhotoFlag("A4")).toBe("none");
    expect(getPhotoFlag("SOLO_2")).toBe("none");
    expect(getActiveCanvasPhotoId()).toBe("A3");
  });
});

describe("v0.79.0 Sprint A: Zero-Tolerance Triage State Machine & In-Sequence Keep", () => {
  it("BUG-01 (Burst & Duplicate): Keep NEVER auto-rejects siblings, shows next sibling in right-swipe underlay, and advances A1 -> A2 -> A3 -> A4 -> SOLO_2", async () => {
    const { photos, report } = makeStandardBurstDeck();
    for (const p of photos) {
      mockCache.setPreview(p.id, {
        photoId: p.id,
        dataUrl: `data:image/jpeg;base64,${p.id}`,
        mimeType: "image/jpeg",
        width: 400,
        height: 300,
      });
    }
    setStorePhotos(photos);
    mockScanCatalog.mockResolvedValue(report);

    render(<InboxView />);
    await act(async () => {
      await flushPromises();
    });

    expect(getActiveCanvasPhotoId()).toBe("A1");
    expect(screen.getByTestId("inbox-burst-thumb-A1").getAttribute("aria-current")).toBe("true");

    // Drag right on A1 -> underlay MUST preview A2 (NEVER SOLO_2!)
    const vp = screen.getByTestId("inbox-stage-viewport");
    dispatchPointer(vp, "pointerdown", "touch", 1, 100, 200);
    dispatchPointer(vp, "pointermove", "touch", 1, 150, 202);
    const underlayImg = screen.getByTestId("inbox-underlay-card").querySelector("img");
    expect(underlayImg?.getAttribute("src")).toContain("A2");
    dispatchPointer(vp, "pointerup", "touch", 1, 110, 200);

    // Keep all 4 burst siblings one by one -> ZERO auto-rejections, ZERO trash staging!
    for (const [keptId, expectedNext] of [
      ["A1", "A2"],
      ["A2", "A3"],
      ["A3", "A4"],
      ["A4", "SOLO_2"],
    ] as const) {
      await act(async () => {
        fireEvent.click(screen.getByTestId("btn-inbox-keep"));
        await flushPromises();
      });
      expect(getPhotoFlag(keptId)).toBe("pick");
      expect(getActiveCanvasPhotoId()).toBe(expectedNext);
      expect(getCleanupTrashIds()).toEqual([]);
    }
    expect(getPhotoFlag("A1")).toBe("pick");
    expect(getPhotoFlag("A2")).toBe("pick");
    expect(getPhotoFlag("A3")).toBe("pick");
    expect(getPhotoFlag("A4")).toBe("pick");
    expect(screen.getByTestId("btn-inbox-undo").textContent).not.toContain("similar");

    // Duplicate group behaves identically (zero auto-reject)
    cleanup();
    clearInboxScanReportCacheForTests();
    const dupPhotos = [
      makePhoto("D1", "2026-06-02T10:00:00Z"),
      makePhoto("D2", "2026-06-02T10:00:01Z"),
      makePhoto("D3", "2026-06-02T10:00:02Z"),
    ];
    setStorePhotos(dupPhotos);
    mockScanCatalog.mockResolvedValue({
      scannedCount: 3,
      duplicateGroupCount: 1,
      burstGroupCount: 0,
      offlineCount: 0,
      offlinePhotoIds: [],
      durationMs: 3,
      groups: [
        {
          id: "dup_1",
          kind: "duplicate",
          photoIds: ["D1", "D2", "D3"],
          bestPhotoId: "D1",
          maxHammingDistance: 2,
          similarityPct: 99,
        },
      ],
    });
    render(<InboxView />);
    await act(async () => {
      await flushPromises();
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("btn-inbox-keep"));
      await flushPromises();
    });
    expect(getPhotoFlag("D1")).toBe("pick");
    expect(getPhotoFlag("D2")).toBe("none");
    expect(getPhotoFlag("D3")).toBe("none");
    expect(getCleanupTrashIds()).toEqual([]);
    expect(getActiveCanvasPhotoId()).toBe("D2");
  });

  it("BUG-02 (Focus Trap): Click Delete -> Press Space ALWAYS Keeps next photo (NEVER deletes it!), even when focus stays on Delete or burst thumb", async () => {
    const { photos, report } = makeStandardBurstDeck();
    setStorePhotos(photos);
    mockScanCatalog.mockResolvedValue(report);

    render(<InboxView />);
    await act(async () => {
      await flushPromises();
    });

    const deleteBtn = screen.getByTestId("btn-inbox-discard");
    // 1. Click Delete on A1 -> blurs button automatically
    await act(async () => {
      deleteBtn.focus();
      fireEvent.click(deleteBtn);
      await flushPromises();
    });
    expect(getPhotoFlag("A1")).toBe("reject");
    expect(getActiveCanvasPhotoId()).toBe("A2");
    expect(document.activeElement).not.toBe(deleteBtn);

    // 2. Even if focus is explicitly forced back onto Delete button, Space MUST trigger Keep on A2 (NEVER Delete!)
    await act(async () => {
      deleteBtn.focus();
      fireEvent.keyDown(deleteBtn, { key: " " });
      await flushPromises();
    });
    expect(getPhotoFlag("A2")).toBe("pick");
    expect(getActiveCanvasPhotoId()).toBe("A3");

    // 3. Even if focus is on a burst thumb, Space MUST trigger Keep on A3 (NEVER click the thumb!)
    const thumbA4 = screen.getByTestId("inbox-burst-thumb-A4");
    await act(async () => {
      thumbA4.focus();
      fireEvent.keyDown(thumbA4, { key: " " });
      await flushPromises();
    });
    expect(getPhotoFlag("A3")).toBe("pick");
    expect(getActiveCanvasPhotoId()).toBe("A4");
  });

  it("P0-8 / P1-1 / P1-2: Optimistic flags update counter, burst strip check, and advance on Frame 0 before slow IPC resolves; rapid keypresses never drop", async () => {
    vi.useFakeTimers();
    flagWriteDelayMs = 80;
    const { photos, report } = makeStandardBurstDeck();
    setStorePhotos(photos);
    mockScanCatalog.mockResolvedValue(report);

    render(<InboxView />);
    await act(async () => {
      await flushPromises();
    });

    expect(screen.queryByTestId("inbox-remaining-photos")).toBeNull();
    expect(screen.getByTestId("inbox-progress-text").textContent).toContain("1 / 7");
    expect(screen.getByTestId("inbox-burst-badge").textContent).toContain("· 4 similar (1/4)");

    // Click Keep on A1 -> BEFORE the 80ms IPC resolves, Frame 0 ALREADY reflects A1=pick, 1 / 6, 3 similar (1/3), canvas=A2!
    act(() => {
      fireEvent.click(screen.getByTestId("btn-inbox-keep"));
    });
    expect(getPhotoFlag("A1")).toBe("none"); // IPC not finished yet
    expect(getActiveCanvasPhotoId()).toBe("A2");
    expect(screen.getByTestId("inbox-progress-text").textContent).toContain("1 / 6");
    expect(screen.getByTestId("inbox-burst-badge").textContent).toContain("· 3 similar (1/3)");
    expect(screen.getByTestId("inbox-burst-thumb-A1").className).toContain("flag-pick");

    // Rapid sub-frame P keypresses in the same tick step A2 -> A3 -> A4 without dropping!
    act(() => {
      fireEvent.keyDown(window, { key: "p" });
      fireEvent.keyDown(window, { key: "p" });
    });
    expect(getActiveCanvasPhotoId()).toBe("A4");
    expect(screen.getByTestId("inbox-progress-text").textContent).toContain("1 / 4");
    // Only 1 pending sibling (A4) remains in burst -> burst badge hides while burst strip stays visible
    expect(screen.queryByTestId("inbox-burst-badge")).toBeNull();
    expect(screen.getByTestId("inbox-burst-strip")).toBeTruthy();

    // Let all 3 queued 80ms IPC writes settle
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
      await flushPromises();
    });
    expect(getPhotoFlag("A1")).toBe("pick");
    expect(getPhotoFlag("A2")).toBe("pick");
    expect(getPhotoFlag("A3")).toBe("pick");
    expect(getPhotoFlag("A4")).toBe("none");
  });

  it("PM P0-2 / P0-7 / BUG-04: Multi-step Undo survives 6s pill hide, restores exact previousFlag on Keep -> Delete, removes Outbox on Keep -> Delete, and preserves delivered receipts", async () => {
    vi.useFakeTimers();
    const { photos, report } = makeStandardBurstDeck();
    setStorePhotos(photos);
    mockScanCatalog.mockResolvedValue(report);

    render(<InboxView />);
    await act(async () => {
      await flushPromises();
    });

    // Step 1: Keep A1 -> enqueues Outbox
    await act(async () => {
      fireEvent.click(screen.getByTestId("btn-inbox-keep"));
      await flushPromises();
    });
    expect(getPhotoFlag("A1")).toBe("pick");
    expect(getOutboxSnapshot().byPhotoId.has("A1")).toBe(true);

    // Step 2: Click back to A1 and Delete it (Keep -> Delete) -> MUST remove Outbox & stage Trash!
    await act(async () => {
      fireEvent.click(screen.getByTestId("inbox-burst-thumb-A1"));
      await flushPromises();
    });
    expect(screen.getByTestId("btn-inbox-keep").className).toContain("is-selected-state");
    await act(async () => {
      fireEvent.click(screen.getByTestId("btn-inbox-discard"));
      await flushPromises();
    });
    expect(getPhotoFlag("A1")).toBe("reject");
    expect(getOutboxSnapshot().byPhotoId.has("A1")).toBe(false);
    expect(getCleanupTrashIds()).toContain("A1");

    // Step 3: Delete A2 as well
    await act(async () => {
      fireEvent.click(screen.getByTestId("btn-inbox-discard"));
      await flushPromises();
    });
    expect(getPhotoFlag("A2")).toBe("reject");

    // Advance 6.5s so visual Undo pill auto-hides, while Undo stack remains active!
    await act(async () => {
      vi.advanceTimersByTime(6500);
      await flushPromises();
    });
    expect(screen.queryByTestId("btn-inbox-undo")).toBeNull();

    // Press Z #1 -> undoes A2 (reject -> none)
    await act(async () => {
      fireEvent.keyDown(window, { key: "z" });
      await flushPromises();
    });
    expect(getPhotoFlag("A2")).toBe("none");
    expect(getCleanupTrashIds()).not.toContain("A2");
    expect(getActiveCanvasPhotoId()).toBe("A2");

    // Press Ctrl+Z #2 -> undoes A1's Keep -> Delete, restoring exact previousFlag="pick" + Outbox + unstaging Trash!
    await act(async () => {
      fireEvent.keyDown(window, { key: "z", ctrlKey: true });
      await flushPromises();
    });
    expect(getPhotoFlag("A1")).toBe("pick");
    expect(getOutboxSnapshot().byPhotoId.has("A1")).toBe(true);
    expect(getCleanupTrashIds()).not.toContain("A1");

    // Press Z #3 -> undoes A1's original none -> Keep, restoring A1="none" & removing Outbox
    await act(async () => {
      fireEvent.keyDown(window, { key: "z" });
      await flushPromises();
    });
    expect(getPhotoFlag("A1")).toBe("none");
    expect(getOutboxSnapshot().byPhotoId.has("A1")).toBe(false);
  });

  it("PM P0-3 / BUG-08: showAllReviewed advances A1 -> A2 -> SOLO_2 -> A1 with zero ping-pong, shows Reviewed · Back pill, and auto-resets on newly imported pending photo", async () => {
    const photos = [
      makePhoto("A1", "2026-06-01T10:00:00Z", "pick"),
      makePhoto("A2", "2026-06-01T10:00:01Z", "pick"),
      makePhoto("SOLO_2", "2026-06-01T10:05:00Z", "pick"),
    ];
    setStorePhotos(photos);
    mockScanCatalog.mockResolvedValue({
      scannedCount: 3,
      duplicateGroupCount: 0,
      burstGroupCount: 1,
      offlineCount: 0,
      offlinePhotoIds: [],
      durationMs: 3,
      groups: [
        {
          id: "burst_A",
          kind: "burst",
          photoIds: ["A1", "A2"],
          bestPhotoId: "A1",
          maxHammingDistance: 4,
          similarityPct: 96,
        },
      ],
    });

    render(<InboxView />);
    await act(async () => {
      await flushPromises();
    });

    // All caught up -> click Browse reviewed photos
    fireEvent.click(screen.getByText("Browse reviewed photos"));
    expect(screen.getByTestId("btn-inbox-exit-reviewed")).toBeTruthy();
    expect(getActiveCanvasPhotoId()).toBe("A1");

    // Pressing Keep on already-kept photos advances cleanly A1 -> A2 -> SOLO_2 -> A1 (NEVER ping-ponging!)
    mockSetFlag.mockClear();
    fireEvent.click(screen.getByTestId("btn-inbox-keep"));
    expect(getActiveCanvasPhotoId()).toBe("A2");
    fireEvent.click(screen.getByTestId("btn-inbox-keep"));
    expect(getActiveCanvasPhotoId()).toBe("SOLO_2");
    fireEvent.click(screen.getByTestId("btn-inbox-keep"));
    expect(getActiveCanvasPhotoId()).toBe("A1");
    expect(mockSetFlag).not.toHaveBeenCalled();

    // Newly imported pending photo auto-resets showAllReviewed -> false
    await act(async () => {
      setStorePhotos([
        ...photos,
        makePhoto("NEW_1", "2026-06-01T10:10:00Z", "none"),
      ]);
      await flushPromises();
    });
    expect(screen.queryByTestId("btn-inbox-exit-reviewed")).toBeNull();
    expect(getActiveCanvasPhotoId()).toBe("NEW_1");
  });

  it("PM P0-4 / BUG-10 / Audit P1-4: scanReport cache avoids remount flash, chronological resume anchor avoids jump to Photo #1, and trash pill counts only rejected photos", async () => {
    const photos = [
      makePhoto("P1", "2026-06-01T10:00:00Z", "none"),
      makePhoto("P2", "2026-06-01T10:05:00Z", "none"),
      makePhoto("P3", "2026-06-01T10:10:00Z", "none"),
      makePhoto("P4", "2026-06-01T10:15:00Z", "none"),
      makePhoto("P5", "2026-06-01T10:15:01Z", "none"),
    ];
    setStorePhotos(photos);
    mockScanCatalog.mockResolvedValue({
      scannedCount: 5,
      duplicateGroupCount: 0,
      burstGroupCount: 1,
      offlineCount: 0,
      offlinePhotoIds: [],
      durationMs: 3,
      groups: [
        {
          id: "burst_P",
          kind: "burst",
          photoIds: ["P4", "P5"],
          bestPhotoId: "P4",
          maxHammingDistance: 4,
          similarityPct: 95,
        },
      ],
    });

    // Stage a stale kept/pending ID in cleanupTrashIds -> MUST NOT show in trash pill!
    stageForCleanupTrash(["P1"]);

    const { unmount } = render(<InboxView />);
    await act(async () => {
      await flushPromises();
    });
    expect(mockScanCatalog).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("cleanup-trash-pill")).toBeNull();

    // Navigate to P3 and unmount (simulating Review -> Edit -> flag P3 -> return to Review)
    fireEvent.keyDown(window, { key: "ArrowRight" });
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(getActiveCanvasPhotoId()).toBe("P3");
    unmount();

    // Remount with exact same catalog -> scanReport comes synchronously from cache (zero second scan!)
    const { unmount: unmount2 } = render(<InboxView />);
    expect(mockScanCatalog).toHaveBeenCalledTimes(1);
    expect(getActiveCanvasPhotoId()).toBe("P3");
    unmount2();

    // Now simulate P3 being flagged externally in Develop before remounting Review
    setStorePhotos(photos.map((p) => (p.id === "P3" ? { ...p, flag: "pick" as Flag } : p)));
    render(<InboxView />);
    // Chronological resume anchor MUST land on P4 (first item >= P3's timestamp), NOT P1!
    expect(getActiveCanvasPhotoId()).toBe("P4");
    // And burst strip for [P4, P5] is ALREADY visible on Frame 0 from cache!
    expect(screen.getByTestId("inbox-burst-strip")).toBeTruthy();
  });

  it("BUG-04 / Audit P0-5: Pressing Z or clicking Edit mid-exit cancels the flying swipe cleanly instead of committing and undoing an older photo", async () => {
    vi.useFakeTimers();
    const { photos, report } = makeStandardBurstDeck();
    setStorePhotos(photos);
    mockScanCatalog.mockResolvedValue(report);

    render(<InboxView />);
    await act(async () => {
      await flushPromises();
    });

    // Keep A1 first so undoStack has 1 older entry
    await act(async () => {
      fireEvent.click(screen.getByTestId("btn-inbox-keep"));
      await flushPromises();
    });
    expect(getPhotoFlag("A1")).toBe("pick");
    expect(getActiveCanvasPhotoId()).toBe("A2");

    // Swipe Left on A2 (starts 235ms exit animation)
    const vp = screen.getByTestId("inbox-stage-viewport");
    dispatchPointer(vp, "pointerdown", "touch", 1, 260, 200);
    dispatchPointer(vp, "pointermove", "touch", 1, 130, 205);
    dispatchPointer(vp, "pointerup", "touch", 1, 130, 205);
    expect(screen.getByTestId("inbox-single-pane").getAttribute("data-swipe-state")).toBe("exiting-left");

    // At 90ms (mid-flight), press Z -> MUST cancel A2's exit cleanly WITHOUT deleting A2 AND WITHOUT undoing A1!
    await act(async () => {
      vi.advanceTimersByTime(90);
      fireEvent.keyDown(window, { key: "z" });
      await flushPromises();
    });
    await act(async () => {
      vi.advanceTimersByTime(400);
      await flushPromises();
    });
    expect(getPhotoFlag("A1")).toBe("pick");
    expect(getPhotoFlag("A2")).toBe("none");
    expect(getActiveCanvasPhotoId()).toBe("A2");
    expect(screen.getByTestId("inbox-single-pane").getAttribute("data-swipe-state")).toBe("idle");

    // Swipe Left on A2 again, then click Edit mid-flight -> cancels swipe and opens A2 in Develop!
    dispatchPointer(vp, "pointerdown", "touch", 2, 260, 200);
    dispatchPointer(vp, "pointermove", "touch", 2, 130, 205);
    dispatchPointer(vp, "pointerup", "touch", 2, 130, 205);
    await act(async () => {
      vi.advanceTimersByTime(90);
      fireEvent.click(screen.getByTestId("btn-inbox-edit"));
      await flushPromises();
    });
    await act(async () => {
      vi.advanceTimersByTime(400);
      await flushPromises();
    });
    expect(getPhotoFlag("A2")).toBe("none");
    expect(mockSelectPhoto).toHaveBeenLastCalledWith("A2");
    expect(mockSetActiveModule).toHaveBeenLastCalledWith("develop");
  });
});
