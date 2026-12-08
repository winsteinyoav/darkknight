/**
 * @vitest-environment jsdom
 */
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { buildMinimalJpeg, buildSyntheticCr3Buffer } from "../../engine/cr3Parser";
import type { TriageItem } from "../../engine/triageQueue";
import {
  computeInboxPrefetchLookaheadIds,
  useInboxBackgroundCache,
} from "../../components/useInboxBackgroundCache";
import { InboxView } from "../../components/InboxView";
import { DarkKnightProvider, useCatalog, useUi } from "../../store/useDarkKnightStore";
import {
  createDefaultEditSettings,
  type Flag,
  type ImageDataResponse,
  type PhotoRecord,
} from "../../types/darkknight";
import { createBrowserBackend, type BackendService } from "../backend";
import { mediaCache } from "../mediaCache";
import { clearProcessedLedger, resetProcessedLedgerForTests } from "../processedLedger";
import { resetDiscardMemoryForTests } from "../discardMemory";
import { resetCleanupTrashForTests } from "../cleanupTrashStore";
import { resetOutboxForTests } from "../outboxStore";
import { resetPipelineConfigForTests } from "../pipelineConfig";
import { clearGlobalUndo } from "../../engine/globalUndoStack";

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

function makeDistinctJpeg(seed: number, size = 128): Uint8Array<ArrayBuffer> {
  const base = buildMinimalJpeg(160, 120);
  const out = new Uint8Array(new ArrayBuffer(base.length + size));
  out.set(base, 0);
  for (let i = 0; i < size; i += 1) {
    out[base.length + i] = (seed * 31 + i * 17) & 0xff;
  }
  return out;
}

function makeJpegWithExifDate(dateTimeOriginal: string, seed = 1): Uint8Array<ArrayBuffer> {
  const dtBytes = new TextEncoder().encode(`${dateTimeOriginal}\0`);
  const exifIfdOffset = 8 + 18;
  const dtOffset = exifIfdOffset + 18;
  const tiff = new Uint8Array(dtOffset + dtBytes.length);
  const v = new DataView(tiff.buffer);
  tiff[0] = 0x49;
  tiff[1] = 0x49;
  v.setUint16(2, 42, true);
  v.setUint32(4, 8, true);
  v.setUint16(8, 1, true);
  v.setUint16(10, 0x8769, true);
  v.setUint16(12, 4, true);
  v.setUint32(14, 1, true);
  v.setUint32(18, exifIfdOffset, true);
  v.setUint32(22, 0, true);
  v.setUint16(exifIfdOffset, 1, true);
  v.setUint16(exifIfdOffset + 2, 0x9003, true);
  v.setUint16(exifIfdOffset + 4, 2, true);
  v.setUint32(exifIfdOffset + 6, dtBytes.length, true);
  v.setUint32(exifIfdOffset + 10, dtOffset, true);
  v.setUint32(exifIfdOffset + 14, 0, true);
  tiff.set(dtBytes, dtOffset);

  const app1PayloadLen = 2 + 6 + tiff.length;
  const app1 = new Uint8Array(2 + app1PayloadLen);
  app1[0] = 0xff;
  app1[1] = 0xe1;
  app1[2] = (app1PayloadLen >> 8) & 0xff;
  app1[3] = app1PayloadLen & 0xff;
  app1[4] = 0x45;
  app1[5] = 0x78;
  app1[6] = 0x69;
  app1[7] = 0x66;
  app1[8] = 0x00;
  app1[9] = 0x00;
  app1.set(tiff, 10);

  const body = makeDistinctJpeg(seed, 32);
  const out = new Uint8Array(new ArrayBuffer(2 + app1.length + (body.length - 2)));
  out[0] = 0xff;
  out[1] = 0xd8;
  out.set(app1, 2);
  out.set(body.subarray(2), 2 + app1.length);
  return out;
}

function makePhoto(id: string, overrides?: Partial<PhotoRecord>): PhotoRecord {
  return {
    id,
    filePath: `/photos/${id}.CR3`,
    fileName: `${id}.CR3`,
    folderPath: "/photos",
    width: 6000,
    height: 4000,
    fileSize: 28_000_000,
    format: "cr3",
    capturedAt: "2026-10-01T10:00:00.000Z",
    importedAt: "2026-10-01T10:05:00.000Z",
    rating: 0,
    flag: "none",
    colorLabel: "none",
    isVirtualCopy: false,
    parentPhotoId: null,
    copyName: null,
    keywords: [],
    exif: {
      cameraMake: "Canon",
      cameraModel: "EOS R6",
      lens: "RF 50mm",
      iso: 200,
      shutterSpeed: "1/500",
      aperture: 2.8,
      focalLength: 50,
    },
    edits: createDefaultEditSettings(),
    ...overrides,
  };
}

function makeTriageItem(id: string, photoIds: string[]): TriageItem {
  return {
    id,
    kind: photoIds.length > 1 ? "burst" : "solo",
    sortTimestampMs: 1_700_000_000_000,
    sortKey: id,
    photoIds,
    bestPhotoId: photoIds[0] ?? "",
    assessments: {},
    primaryTags: [],
    status: "pending",
    keptCount: 0,
    discardedCount: 0,
    pendingCount: photoIds.length,
    hasDangerDefect: false,
  };
}

function createFastBackend(photos: PhotoRecord[]): BackendService {
  const storage = new MemoryStorage();
  storage.setItem("darkknight_catalog_v1", JSON.stringify(photos));
  storage.setItem("darkknight_seeded_v1", "true");
  const base = createBrowserBackend({ storage, autoSeed: false });
  return {
    ...base,
    async getPhotoThumbnail(photoId: string): Promise<ImageDataResponse> {
      return {
        photoId,
        dataUrl: `data:image/jpeg;base64,thumb_${photoId}`,
        mimeType: "image/jpeg",
        width: 320,
        height: 213,
      };
    },
    async getPhotoPreview(photoId: string): Promise<ImageDataResponse> {
      return {
        photoId,
        dataUrl: `data:image/jpeg;base64,prev_${photoId}`,
        mimeType: "image/jpeg",
        width: 1200,
        height: 800,
      };
    },
  };
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  mediaCache.clear();
  clearGlobalUndo();
  clearProcessedLedger();
  resetProcessedLedgerForTests();
  resetDiscardMemoryForTests();
  resetCleanupTrashForTests();
  resetOutboxForTests();
  resetPipelineConfigForTests();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  mediaCache.clear();
  clearGlobalUndo();
});

describe("v0.79.1 BUG-12: Cross-batch RAW+JPEG upgrade preserves existing UUID & dispatches preview refresh", () => {
  it("preserves exact photo.id and importedAt when late-arriving CR3 upgrades an unreviewed JPEG in place", async () => {
    const backend = createBrowserBackend({ autoSeed: false });
    const jpgBytes = makeJpegWithExifDate("2026:08:15 11:00:00", 11);
    const cr3Bytes = buildSyntheticCr3Buffer({
      make: "Canon",
      model: "EOS R6",
      width: 6000,
      height: 4000,
      dateTimeOriginal: "2026:08:15 11:00:00",
      previewJpeg: makeDistinctJpeg(99, 256),
    });

    const batch1 = await backend.importBrowserFiles([
      new File([jpgBytes], "IMG_2020.JPG", { type: "image/jpeg" }),
    ]);
    expect(batch1.importedCount).toBe(1);
    const originalJpeg = batch1.photos[0];
    expect(originalJpeg.format).toBe("jpeg");

    // Put the JPEG in a collection to verify membership stays valid under the same UUID
    const col = await backend.createCollection({ name: "Favorites" });
    await backend.addToCollection({ collectionId: col.id, photoIds: [originalJpeg.id] });

    const previewEvents: Array<{ photoId?: string; dataUrl?: string; upgradeThumbnail?: boolean }> = [];
    const onWasmReady = (ev: Event) => {
      previewEvents.push((ev as CustomEvent).detail);
    };
    window.addEventListener("dk-wasm-preview-ready", onWasmReady);

    try {
      const batch2 = await backend.importBrowserFiles([
        new File([cr3Bytes], "IMG_2020.CR3", { type: "image/x-canon-cr3" }),
      ]);
      expect(batch2.importedCount).toBe(1);

      const upgraded = batch2.photos[0];
      const catalog = await backend.listPhotos();

      // Catalog length stays 1, exact UUID & importedAt preserved, format & filename upgraded
      expect(catalog).toHaveLength(1);
      expect(upgraded.id).toBe(originalJpeg.id);
      expect(catalog[0].id).toBe(originalJpeg.id);
      expect(catalog[0].importedAt).toBe(originalJpeg.importedAt);
      expect(catalog[0].format).toBe("cr3");
      expect(catalog[0].fileName).toBe("IMG_2020.CR3");
      expect(catalog[0].filePath).toBe(`browser://${originalJpeg.id}/IMG_2020.CR3`);

      // Media blob is stored and readable under the SAME preserved UUID (not deleted!)
      const preview = await backend.getPhotoPreview(originalJpeg.id);
      expect(preview.photoId).toBe(originalJpeg.id);
      expect(preview.dataUrl.length).toBeGreaterThan(0);

      // Collection still contains the upgraded photo under the same ID
      const inCol = await backend.listPhotos({ collectionId: col.id });
      expect(inCol.map((p) => p.id)).toEqual([originalJpeg.id]);

      // Seamless refresh event dispatched for active previews & quality assessments
      expect(previewEvents.length).toBe(1);
      expect(previewEvents[0].photoId).toBe(originalJpeg.id);
      expect(previewEvents[0].upgradeThumbnail).toBe(true);
    } finally {
      window.removeEventListener("dk-wasm-preview-ready", onWasmReady);
    }
  });
});

describe("v0.79.1 PM P1-3 & Audit P2-2: Pending-first prefetch & live index resolution", () => {
  it("skips already-kept/rejected siblings and prefers forward pending siblings + pickFirstActionablePhotoId of next items on 3-slot mobile LRU", () => {
    const visibleItems = [
      makeTriageItem("item-prev", ["P1"]),
      makeTriageItem("item-cur", ["A1", "A2", "A3"]),
      makeTriageItem("item-next-1", ["B1", "B2"]),
      makeTriageItem("item-next-2", ["C1"]),
    ];
    const photoFlags = new Map<string, Flag>([
      ["P1", "pick"],
      ["A1", "pick"],
      ["A2", "none"],
      ["A3", "none"],
      ["B1", "reject"],
      ["B2", "none"],
      ["C1", "none"],
    ]);

    // On a 3-slot mobile LRU (cap = 2): prefetches forward pending A3 + nextItem's first pending shot B2,
    // NEVER already-kept A1 or already-rejected B1!
    const mobileIds = computeInboxPrefetchLookaheadIds({
      visibleItems,
      activeItemIdx: 1,
      clampedPhotoIdx: 1,
      activePhotoId: "A2",
      maxPreviews: 3,
      isMobile: true,
      photoFlags,
    });
    expect(mobileIds).toEqual(["A3", "B2"]);

    // Even when only 1 pending photo remains ahead on a 3-slot mobile LRU, NEVER waste the spare slot on kept/rejected photos!
    const mobileSparseFlags = new Map<string, Flag>([
      ["P1", "pick"],
      ["A1", "pick"],
      ["A2", "none"],
      ["A3", "reject"],
      ["B1", "pick"],
      ["B2", "reject"],
      ["C1", "none"],
    ]);
    const mobileSparseIds = computeInboxPrefetchLookaheadIds({
      visibleItems,
      activeItemIdx: 1,
      clampedPhotoIdx: 1,
      activePhotoId: "A2",
      maxPreviews: 3,
      isMobile: true,
      photoFlags: mobileSparseFlags,
    });
    expect(mobileSparseIds).toEqual(["C1"]);

    // On desktop (maxPreviews = 8, isMobile = false), pending items still come FIRST and already-reviewed fallbacks fill trailing slots
    const desktopIds = computeInboxPrefetchLookaheadIds({
      visibleItems,
      activeItemIdx: 1,
      clampedPhotoIdx: 1,
      activePhotoId: "A2",
      maxPreviews: 8,
      isMobile: false,
      photoFlags,
    });
    expect(desktopIds.slice(0, 3)).toEqual(["A3", "B2", "C1"]);
    expect(desktopIds).toContain("A1");
  });

  it("re-resolves activeItemIdx and clampedPhotoIdx LIVE inside the 65ms prefetch timeout after visibleItems shifts", () => {
    vi.useFakeTimers();

    const photos: PhotoRecord[] = [
      makePhoto("early1", { flag: "none" }),
      makePhoto("early2", { flag: "none" }),
      makePhoto("A1", { flag: "pick" }),
      makePhoto("A2", { flag: "none" }),
      makePhoto("A3", { flag: "none" }),
      makePhoto("B1", { flag: "reject" }),
      makePhoto("B2", { flag: "none" }),
    ];
    const allPhotosRef = { current: photos };
    const requestedIds: string[] = [];

    const mockCache = {
      getThumbnail: () => null,
      getPreview: () => undefined,
      touchPreview: vi.fn(),
      getMaxPreviews: () => 3,
      requestPreview: vi.fn(async (photoId: string) => {
        requestedIds.push(photoId);
        return {
          photoId,
          dataUrl: `data:image/jpeg;base64,${photoId}`,
          mimeType: "image/jpeg",
          width: 800,
          height: 600,
        };
      }),
    };
    const backend = createFastBackend(photos);

    const initialItems = [
      makeTriageItem("burst-A", ["A1", "A2", "A3"]),
      makeTriageItem("burst-B", ["B1", "B2"]),
    ];

    const Harness: React.FC<{
      items: readonly TriageItem[];
      activeItemIdx: number;
      clampedPhotoIdx: number;
      activePhotoId: string;
    }> = ({ items, activeItemIdx, clampedPhotoIdx, activePhotoId }) => {
      useInboxBackgroundCache({
        catalogIdsKey: "k1",
        autoEnhanceOnIngest: false,
        activePhotoId,
        activeItemIdx,
        clampedPhotoIdx,
        visibleItems: items,
        allPhotosRef,
        backend,
        cache: mockCache,
        ensurePreview: () => {},
        onPhotoEnhanced: () => {},
      });
      return null;
    };

    const { rerender } = render(
      React.createElement(Harness, {
        items: initialItems,
        activeItemIdx: 0,
        clampedPhotoIdx: 1,
        activePhotoId: "A2",
      })
    );

    // Before the 65ms debounce fires, simulate streaming items prepending 2 earlier items
    // while keeping the old effect's closure indices (0, 1) unchanged!
    const shiftedItems = [
      makeTriageItem("early-1", ["early1"]),
      makeTriageItem("early-2", ["early2"]),
      makeTriageItem("burst-A", ["A1", "A2", "A3"]),
      makeTriageItem("burst-B", ["B1", "B2"]),
    ];
    rerender(
      React.createElement(Harness, {
        items: shiftedItems,
        activeItemIdx: 0,
        clampedPhotoIdx: 1,
        activePhotoId: "A2",
      })
    );

    act(() => {
      vi.advanceTimersByTime(70);
    });

    // Must resolve "A2" LIVE at index 2 (photoIdx 1) -> prefetches A3 + B2 (NOT early2!)
    expect(requestedIds).toEqual(["A3", "B2"]);
    expect(mockCache.touchPreview).toHaveBeenCalledWith("A2");
  });
});

describe("v0.79.1 Audit P1-8: Selection isolation in Review (InboxView & CatalogContext)", () => {
  it("CatalogContext preserves selectedPhotoId in inbox even when residual Library filters exclude it", async () => {
    const photos = [
      makePhoto("p-kept", { flag: "pick", capturedAt: "2026-10-01T10:00:00.000Z" }),
      makePhoto("p-pending", { flag: "none", capturedAt: "2026-10-01T10:01:00.000Z" }),
    ];
    const backend = createFastBackend(photos);

    const catalogRef: { current: ReturnType<typeof useCatalog> | null } = { current: null };
    const uiRef: { current: ReturnType<typeof useUi> | null } = { current: null };

    const Probe: React.FC = () => {
      catalogRef.current = useCatalog();
      uiRef.current = useUi();
      return React.createElement("div", {
        "data-testid": "sel",
        "data-selected": catalogRef.current.selectedPhotoId ?? "",
        "data-module": uiRef.current.activeModule,
      });
    };

    render(
      React.createElement(DarkKnightProvider, {
        backend,
        children: React.createElement(Probe),
      })
    );

    await waitFor(() => {
      expect(catalogRef.current?.allPhotos.length).toBe(2);
    });

    // User is in Review ("inbox") viewing pending photo "p-pending"
    expect(uiRef.current?.activeModule).toBe("inbox");
    act(() => {
      catalogRef.current!.selectPhoto("p-pending");
    });
    expect(catalogRef.current?.selectedPhotoId).toBe("p-pending");

    // Set a residual Library filter (flag: "pick") which excludes "p-pending" from filtered `photos`
    await act(async () => {
      await catalogRef.current!.setFilters({ flag: "pick" });
    });

    // In Review ("inbox"), selectedPhotoId MUST remain "p-pending" because it still exists in allPhotos!
    expect(catalogRef.current?.photos.map((p) => p.id)).toEqual(["p-kept"]);
    expect(catalogRef.current?.selectedPhotoId).toBe("p-pending");

    // Switching to Library and refreshing narrows selection to the filtered Library list ("p-kept")
    act(() => {
      uiRef.current!.setActiveModule("library");
    });
    await act(async () => {
      await catalogRef.current!.setFilters({ flag: "pick" });
    });
    expect(catalogRef.current?.selectedPhotoId).toBe("p-kept");
  });

  it("InboxView calls selectPhoto(null) when activePhotoId becomes null (empty/all-caught-up deck)", async () => {
    const photos = [
      makePhoto("p-done", { flag: "pick", capturedAt: "2026-10-01T10:00:00.000Z" }),
    ];
    const backend = createFastBackend(photos);

    const catalogRef: { current: ReturnType<typeof useCatalog> | null } = { current: null };
    const Probe: React.FC = () => {
      catalogRef.current = useCatalog();
      return null;
    };

    render(
      React.createElement(DarkKnightProvider, {
        backend,
        children: [
          React.createElement(Probe, { key: "probe" }),
          React.createElement(InboxView, { key: "inbox" }),
        ],
      })
    );

    // Initially catalog boots and all photos are already reviewed -> InboxView renders All Caught Up
    // with activePhotoId === null and MUST clear CatalogContext.selectedPhotoId to null!
    await waitFor(() => {
      expect(catalogRef.current?.allPhotos.length).toBe(1);
      expect(catalogRef.current?.selectedPhotoId).toBeNull();
    });
  });
});
