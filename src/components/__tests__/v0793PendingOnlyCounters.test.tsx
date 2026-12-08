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
const storeListeners = new Set<() => void>();

function emitStoreChange() {
  for (const l of storeListeners) l();
}

function setStorePhotos(next: PhotoRecord[]) {
  storePhotos = next;
  emitStoreChange();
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
  if (photoId) applyFlagUpdates([{ photoId, flag }]);
});

const mockSetFlagsBatch = vi.fn(async (updates: Array<{ photoId: string; flag: Flag }>) => {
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
import { resetOutboxForTests } from "../../services/outboxStore";
import { resetCleanupTrashForTests } from "../../services/cleanupTrashStore";

function makePhoto(id: string, capturedAt: string, flag: Flag = "none"): PhotoRecord {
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

function emptyReport(count: number): CatalogScanReport {
  return {
    scannedCount: count,
    duplicateGroupCount: 0,
    burstGroupCount: 0,
    offlineCount: 0,
    offlinePhotoIds: [],
    durationMs: 2,
    groups: [],
  };
}

function getActiveCanvasPhotoId(): string | null {
  return screen.queryByTestId("inbox-canvas")?.getAttribute("data-photo-id") ?? null;
}

function getProgressFillWidth(container: HTMLElement): string {
  const fill = container.querySelector<HTMLElement>(".deck-progress-fill");
  return fill?.style.width ?? "";
}

async function flushPromises() {
  await Promise.resolve();
  await Promise.resolve();
}

describe("v0.79.3 Pending-Only Triage Counters (InboxView)", () => {
  afterEach(() => {
    cleanup();
    clearInboxScanReportCacheForTests();
    resetOutboxForTests();
    resetCleanupTrashForTests();
    sessionStorage.clear();
    localStorage.clear();
    storePhotos = [];
    vi.clearAllMocks();
  });

  it("AC-1, AC-2, AC-7: 6 solo photos walkthrough (Keep, Delete, ArrowRight, ArrowLeft, Undo, final catch-up) with hairline progress & zero redundant left badge", async () => {
    const photos = [
      makePhoto("P1", "2026-06-01T10:00:00Z"),
      makePhoto("P2", "2026-06-01T10:01:00Z"),
      makePhoto("P3", "2026-06-01T10:02:00Z"),
      makePhoto("P4", "2026-06-01T10:03:00Z"),
      makePhoto("P5", "2026-06-01T10:04:00Z"),
      makePhoto("P6", "2026-06-01T10:05:00Z"),
    ];
    setStorePhotos(photos);
    mockScanCatalog.mockResolvedValue(emptyReport(photos.length));

    const { container } = render(<InboxView />);
    await act(async () => {
      await flushPromises();
    });

    // Initial: P1 -> 1 / 6, hairline 0%, no inbox-remaining-photos
    expect(getActiveCanvasPhotoId()).toBe("P1");
    expect(screen.getByTestId("inbox-progress-text").textContent).toBe("1 / 6");
    expect(screen.queryByTestId("inbox-remaining-photos")).toBeNull();
    expect(screen.queryByTestId("inbox-burst-badge")).toBeNull();
    expect(getProgressFillWidth(container)).toBe("0%");

    // Keep P1 -> P2 -> 1 / 5, hairline 17%
    await act(async () => {
      fireEvent.click(screen.getByTestId("btn-inbox-keep"));
      await flushPromises();
    });
    expect(getActiveCanvasPhotoId()).toBe("P2");
    expect(screen.getByTestId("inbox-progress-text").textContent).toBe("1 / 5");
    expect(screen.queryByTestId("inbox-remaining-photos")).toBeNull();
    expect(getProgressFillWidth(container)).toBe("17%");

    // Delete P2 -> P3 -> 1 / 4, hairline 33%
    await act(async () => {
      fireEvent.click(screen.getByTestId("btn-inbox-discard"));
      await flushPromises();
    });
    expect(getActiveCanvasPhotoId()).toBe("P3");
    expect(screen.getByTestId("inbox-progress-text").textContent).toBe("1 / 4");
    expect(getProgressFillWidth(container)).toBe("33%");

    // ArrowRight -> P4 -> 2 / 4 (hairline stays 33%)
    await act(async () => {
      fireEvent.keyDown(window, { key: "ArrowRight" });
      await flushPromises();
    });
    expect(getActiveCanvasPhotoId()).toBe("P4");
    expect(screen.getByTestId("inbox-progress-text").textContent).toBe("2 / 4");
    expect(getProgressFillWidth(container)).toBe("33%");

    // ArrowRight -> P5 -> 3 / 4
    await act(async () => {
      fireEvent.keyDown(window, { key: "ArrowRight" });
      await flushPromises();
    });
    expect(getActiveCanvasPhotoId()).toBe("P5");
    expect(screen.getByTestId("inbox-progress-text").textContent).toBe("3 / 4");

    // ArrowLeft -> P4 -> 2 / 4
    await act(async () => {
      fireEvent.keyDown(window, { key: "ArrowLeft" });
      await flushPromises();
    });
    expect(getActiveCanvasPhotoId()).toBe("P4");
    expect(screen.getByTestId("inbox-progress-text").textContent).toBe("2 / 4");

    // Undo (undoes Delete on P2) -> returns to P2 -> 1 / 5, hairline steps back 33% -> 17%!
    await act(async () => {
      fireEvent.click(screen.getByTestId("btn-inbox-undo"));
      await flushPromises();
    });
    expect(getActiveCanvasPhotoId()).toBe("P2");
    expect(screen.getByTestId("inbox-progress-text").textContent).toBe("1 / 5");
    expect(getProgressFillWidth(container)).toBe("17%");

    // Finish remaining 5 photos -> All Caught Up & hairline 100%
    const expectedAfterKeep = ["1 / 4", "1 / 3", "1 / 2", "1 / 1"];
    for (const expected of expectedAfterKeep) {
      await act(async () => {
        fireEvent.click(screen.getByTestId("btn-inbox-keep"));
        await flushPromises();
      });
      expect(screen.getByTestId("inbox-progress-text").textContent).toBe(expected);
      expect(screen.queryByTestId("inbox-remaining-photos")).toBeNull();
    }

    await act(async () => {
      fireEvent.click(screen.getByTestId("btn-inbox-keep"));
      await flushPromises();
    });
    expect(screen.getByTestId("inbox-filtered-empty")).toBeTruthy();
    expect(screen.queryByTestId("inbox-progress-text")).toBeNull();
    expect(getProgressFillWidth(container)).toBe("100%");
  });

  it("AC-3, AC-4, AC-5: 4-photo burst counts pending siblings, hides badge at M=1 while keeping strip visible, and displays Kept/To Delete · Y left on reviewed sibling click", async () => {
    const photos = [
      makePhoto("A1", "2026-06-01T10:00:00Z"),
      makePhoto("A2", "2026-06-01T10:00:01Z"),
      makePhoto("A3", "2026-06-01T10:00:02Z"),
      makePhoto("A4", "2026-06-01T10:00:03Z"),
      makePhoto("S1", "2026-06-01T10:05:00Z"),
      makePhoto("S2", "2026-06-01T10:10:00Z"),
    ];
    const report: CatalogScanReport = {
      scannedCount: photos.length,
      duplicateGroupCount: 0,
      burstGroupCount: 1,
      offlineCount: 0,
      offlinePhotoIds: [],
      durationMs: 2,
      groups: [
        {
          id: "burst_A",
          kind: "burst",
          photoIds: ["A1", "A2", "A3", "A4"],
          bestPhotoId: "A1",
          maxHammingDistance: 4,
          similarityPct: 95,
        },
      ],
    };
    setStorePhotos(photos);
    mockScanCatalog.mockResolvedValue(report);

    render(<InboxView />);
    await act(async () => {
      await flushPromises();
    });

    // Initial: A1 -> 1 / 6 · 4 similar (1/4)
    expect(getActiveCanvasPhotoId()).toBe("A1");
    expect(screen.queryByTestId("inbox-remaining-photos")).toBeNull();
    expect(screen.getByTestId("inbox-progress-text").textContent).toBe("1 / 6· 4 similar (1/4)");
    expect(screen.getByTestId("inbox-burst-badge").textContent).toBe("· 4 similar (1/4)");

    // Keep A1 -> A2 -> 1 / 5 · 3 similar (1/3)
    await act(async () => {
      fireEvent.click(screen.getByTestId("btn-inbox-keep"));
      await flushPromises();
    });
    expect(getActiveCanvasPhotoId()).toBe("A2");
    expect(screen.getByTestId("inbox-progress-text").textContent).toContain("1 / 5");
    expect(screen.getByTestId("inbox-burst-badge").textContent).toBe("· 3 similar (1/3)");

    // Delete A2 -> A3 -> 1 / 4 · 2 similar (1/2)
    await act(async () => {
      fireEvent.click(screen.getByTestId("btn-inbox-discard"));
      await flushPromises();
    });
    expect(getActiveCanvasPhotoId()).toBe("A3");
    expect(screen.getByTestId("inbox-progress-text").textContent).toContain("1 / 4");
    expect(screen.getByTestId("inbox-burst-badge").textContent).toBe("· 2 similar (1/2)");

    // AC-5 (M=2): Click already-kept A1 in burst strip -> "Kept · 4 left" + "· 2 similar" (no 0/4, Y stays 4)
    await act(async () => {
      fireEvent.click(screen.getByTestId("inbox-burst-thumb-A1"));
      await flushPromises();
    });
    expect(getActiveCanvasPhotoId()).toBe("A1");
    expect(screen.getByTestId("inbox-progress-text").textContent).toContain("Kept · 4 left");
    expect(screen.getByTestId("inbox-progress-text").textContent).not.toContain("0 /");
    expect(screen.getByTestId("inbox-burst-badge").textContent).toBe("· 2 similar");

    // AC-5 (M=2): Click already-deleted A2 in burst strip -> "To Delete · 4 left" + "· 2 similar"
    await act(async () => {
      fireEvent.click(screen.getByTestId("inbox-burst-thumb-A2"));
      await flushPromises();
    });
    expect(getActiveCanvasPhotoId()).toBe("A2");
    expect(screen.getByTestId("inbox-progress-text").textContent).toContain("To Delete · 4 left");
    expect(screen.getByTestId("inbox-burst-badge").textContent).toBe("· 2 similar");

    // Return to pending A3 and Keep A3 -> only A4 pending in burst (M=1), total=3
    await act(async () => {
      fireEvent.click(screen.getByTestId("inbox-burst-thumb-A3"));
      await flushPromises();
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("btn-inbox-keep"));
      await flushPromises();
    });
    expect(getActiveCanvasPhotoId()).toBe("A4");
    // AC-4: M=1 hides inbox-burst-badge while keeping inbox-burst-strip visible!
    expect(screen.getByTestId("inbox-progress-text").textContent).toBe("1 / 3");
    expect(screen.queryByTestId("inbox-burst-badge")).toBeNull();
    expect(screen.getByTestId("inbox-burst-strip")).toBeTruthy();

    // AC-5 (M=1): Clicking already-kept A1 or already-deleted A2 shows status + 3 left and keeps badge hidden!
    await act(async () => {
      fireEvent.click(screen.getByTestId("inbox-burst-thumb-A1"));
      await flushPromises();
    });
    expect(screen.getByTestId("inbox-progress-text").textContent).toBe("Kept · 3 left");
    expect(screen.queryByTestId("inbox-burst-badge")).toBeNull();

    await act(async () => {
      fireEvent.click(screen.getByTestId("inbox-burst-thumb-A2"));
      await flushPromises();
    });
    expect(screen.getByTestId("inbox-progress-text").textContent).toBe("To Delete · 3 left");
    expect(screen.queryByTestId("inbox-burst-badge")).toBeNull();
  });

  it("AC-3 (duplicates wording): uses 'duplicates' label for exact duplicate groups and hides at M=1", async () => {
    const photos = [
      makePhoto("D1", "2026-06-01T10:00:00Z"),
      makePhoto("D2", "2026-06-01T10:00:01Z"),
      makePhoto("D3", "2026-06-01T10:00:02Z"),
    ];
    const report: CatalogScanReport = {
      scannedCount: photos.length,
      duplicateGroupCount: 1,
      burstGroupCount: 0,
      offlineCount: 0,
      offlinePhotoIds: [],
      durationMs: 2,
      groups: [
        {
          id: "dup_1",
          kind: "duplicate",
          photoIds: ["D1", "D2", "D3"],
          bestPhotoId: "D1",
          maxHammingDistance: 0,
          similarityPct: 100,
        },
      ],
    };
    setStorePhotos(photos);
    mockScanCatalog.mockResolvedValue(report);

    render(<InboxView />);
    await act(async () => {
      await flushPromises();
    });

    expect(screen.getByTestId("inbox-burst-badge").textContent).toBe("· 3 duplicates (1/3)");

    await act(async () => {
      fireEvent.click(screen.getByTestId("btn-inbox-keep"));
      await flushPromises();
    });
    expect(screen.getByTestId("inbox-burst-badge").textContent).toBe("· 2 duplicates (1/2)");

    await act(async () => {
      fireEvent.click(screen.getByTestId("btn-inbox-discard"));
      await flushPromises();
    });
    expect(getActiveCanvasPhotoId()).toBe("D3");
    expect(screen.queryByTestId("inbox-burst-badge")).toBeNull();
    expect(screen.getByTestId("inbox-burst-strip")).toBeTruthy();
  });

  it("AC-6: Reviewed archive mode (showAllReviewed === true) counts all photos and all burst siblings", async () => {
    const photos = [
      makePhoto("A1", "2026-06-01T10:00:00Z", "pick"),
      makePhoto("A2", "2026-06-01T10:00:01Z", "reject"),
      makePhoto("A3", "2026-06-01T10:00:02Z", "reject"),
      makePhoto("S1", "2026-06-01T10:05:00Z", "pick"),
    ];
    const report: CatalogScanReport = {
      scannedCount: photos.length,
      duplicateGroupCount: 0,
      burstGroupCount: 1,
      offlineCount: 0,
      offlinePhotoIds: [],
      durationMs: 2,
      groups: [
        {
          id: "burst_A",
          kind: "burst",
          photoIds: ["A1", "A2", "A3"],
          bestPhotoId: "A1",
          maxHammingDistance: 4,
          similarityPct: 95,
        },
      ],
    };
    setStorePhotos(photos);
    mockScanCatalog.mockResolvedValue(report);

    render(<InboxView />);
    await act(async () => {
      await flushPromises();
    });

    // All photos already reviewed -> All Caught Up screen -> click Browse reviewed photos
    expect(screen.getByTestId("inbox-filtered-empty")).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Browse reviewed photos/i }));
      await flushPromises();
    });

    // Now in Reviewed mode: shows full catalog 1 / 4 and full burst · 3 similar (1/3)
    expect(getActiveCanvasPhotoId()).toBe("A1");
    expect(screen.getByTestId("inbox-progress-text").textContent).toContain("1 / 4");
    expect(screen.getByTestId("inbox-burst-badge").textContent).toBe("· 3 similar (1/3)");
    expect(screen.queryByTestId("inbox-remaining-photos")).toBeNull();

    // Step forward through reviewed burst siblings & solo photo
    await act(async () => {
      fireEvent.keyDown(window, { key: "ArrowRight" });
      await flushPromises();
    });
    expect(getActiveCanvasPhotoId()).toBe("A2");
    expect(screen.getByTestId("inbox-progress-text").textContent).toContain("2 / 4");
    expect(screen.getByTestId("inbox-burst-badge").textContent).toBe("· 3 similar (2/3)");

    await act(async () => {
      fireEvent.keyDown(window, { key: "ArrowRight" });
      await flushPromises();
    });
    expect(getActiveCanvasPhotoId()).toBe("A3");
    expect(screen.getByTestId("inbox-progress-text").textContent).toContain("3 / 4");
    expect(screen.getByTestId("inbox-burst-badge").textContent).toBe("· 3 similar (3/3)");

    await act(async () => {
      fireEvent.keyDown(window, { key: "ArrowRight" });
      await flushPromises();
    });
    expect(getActiveCanvasPhotoId()).toBe("S1");
    expect(screen.getByTestId("inbox-progress-text").textContent).toBe("4 / 4");
    expect(screen.queryByTestId("inbox-burst-badge")).toBeNull();
  });
});
