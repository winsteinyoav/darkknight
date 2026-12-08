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

import { InboxView } from "../InboxView";
import { InboxStageCanvas } from "../InboxStageCanvas";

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

  it("Bug #2 (D1): Swipe-Left A1 -> at 90ms Dock Keep flushes A1=reject, keeps A2 (+ auto-skips A3..A4), and leaves SOLO_2 untouched", async () => {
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

    // Advance well past 235ms exit timer -> stale timer MUST NOT corrupt SOLO_2!
    await act(async () => {
      vi.advanceTimersByTime(400);
      await flushPromises();
    });

    expect(getPhotoFlag("A1")).toBe("reject");
    expect(getPhotoFlag("A2")).toBe("pick");
    expect(getPhotoFlag("A3")).toBe("reject");
    expect(getPhotoFlag("A4")).toBe("reject");
    expect(getPhotoFlag("SOLO_2")).toBe("none");
    expect(getActiveCanvasPhotoId()).toBe("SOLO_2");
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

  it("Bug #2 (D3): Swipe-Right A1 -> at 90ms Dock Delete flushes A1=pick (auto-skipping A2..A4), discards SOLO_2, and leaves B1 untouched", async () => {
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

    // At 90ms (seeing SOLO_2 underlay), user taps Dock Delete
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
    expect(getPhotoFlag("A3")).toBe("reject");
    expect(getPhotoFlag("A4")).toBe("reject");
    expect(getPhotoFlag("SOLO_2")).toBe("reject");
    expect(getPhotoFlag("B1")).toBe("none");
    expect(getActiveCanvasPhotoId()).toBe("B1");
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

    // After 235ms exit completes, A2 is kept (A3..A4 auto-skipped) and deck lands cleanly on SOLO_2!
    await act(async () => {
      vi.advanceTimersByTime(260);
      await flushPromises();
    });
    expect(getPhotoFlag("A1")).toBe("reject");
    expect(getPhotoFlag("A2")).toBe("pick");
    expect(getPhotoFlag("A3")).toBe("reject");
    expect(getPhotoFlag("A4")).toBe("reject");
    expect(getPhotoFlag("SOLO_2")).toBe("none");
    expect(getActiveCanvasPhotoId()).toBe("SOLO_2");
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
    expect(getPhotoFlag("A3")).toBe("reject");
    expect(getPhotoFlag("A4")).toBe("reject");
    expect(getPhotoFlag("SOLO_2")).toBe("none");
    expect(getActiveCanvasPhotoId()).toBe("SOLO_2");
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
    expect(getPhotoFlag("A3")).toBe("reject");
    expect(getPhotoFlag("A4")).toBe("reject");
    expect(getPhotoFlag("SOLO_2")).toBe("none");
    expect(getActiveCanvasPhotoId()).toBe("SOLO_2");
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
    expect(getPhotoFlag("A3")).toBe("reject");
    expect(getPhotoFlag("A4")).toBe("reject");
    expect(getPhotoFlag("SOLO_2")).toBe("none");
    expect(getActiveCanvasPhotoId()).toBe("SOLO_2");
  });
});
