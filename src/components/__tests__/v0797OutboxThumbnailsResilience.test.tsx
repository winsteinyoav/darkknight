/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createBrowserBackend } from "../../services/backend";
import {
  DEFAULT_MAX_PREVIEWS,
  DEFAULT_MAX_THUMBNAILS,
  MOBILE_MAX_CONCURRENT_THUMBNAILS,
  MOBILE_MAX_PREVIEWS,
  MOBILE_MAX_THUMBNAILS,
  MediaCache,
} from "../../services/mediaCache";
import {
  IDB_OUTBOX_BLOBS_STORE,
  ImportedMediaEntry,
  loadImportedMediaByIdFromIdb,
  resetImportedMediaCacheTelemetry,
  resetSharedMediaIdbForTests,
  saveImportedMediaToIdb,
} from "../../services/backend/browserIdbCache";
import {
  loadOutboxBlobFromIdb,
} from "../../services/backend/browserOutboxBlobs";
import {
  DEFAULT_EDIT_SETTINGS,
  ImageDataResponse,
  PhotoRecord,
} from "../../types/darkknight";
import { DarkKnightProvider } from "../../store/useDarkKnightStore";
import { CloudPublishProvider } from "../../store/CloudPublishContext";
import { resetOutboxForTests } from "../../services/outboxStore";
import {
  resetCleanupTrashForTests,
  stageForCleanupTrash,
} from "../../services/cleanupTrashStore";
import { OutboxView } from "../OutboxView";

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
  flag: "pick" | "reject" | "none",
  idx: number
): PhotoRecord {
  const ts = `2026-10-01T12:${String(Math.floor(idx / 60)).padStart(2, "0")}:${String(
    idx % 60
  ).padStart(2, "0")}.000Z`;
  return {
    id,
    filePath: `demo://${id}.jpg`,
    fileName: `${id}.jpg`,
    folderPath: "Shoot",
    width: 1600,
    height: 1067,
    fileSize: 500_000,
    format: "jpg",
    capturedAt: ts,
    importedAt: ts,
    rating: 0,
    flag,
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
  };
}

function createSeededBackend(photos: PhotoRecord[]) {
  const storage = new MemoryStorage();
  storage.setItem("darkknight_seeded_v1", "true");
  storage.setItem("darkknight_catalog_v1", JSON.stringify(photos));
  return createBrowserBackend({ storage, autoSeed: false });
}

function makeThumbResp(photoId: string, prefix = "thumb"): ImageDataResponse {
  return {
    photoId,
    dataUrl: `data:image/jpeg;base64,${prefix}_${photoId}`,
    width: 400,
    height: 300,
    mimeType: "image/jpeg",
  };
}

interface MockIoController {
  instances: MockIntersectionObserver[];
  setIntersecting(el: Element, isIntersecting: boolean): void;
  setIntersectingBatch(items: Array<{ el: Element; isIntersecting: boolean }>): void;
  restore(): void;
}

class MockIntersectionObserver implements IntersectionObserver {
  public readonly root: Element | Document | null;
  public readonly rootMargin: string;
  public readonly thresholds: ReadonlyArray<number>;
  public readonly observed = new Set<Element>();
  public readonly callback: IntersectionObserverCallback;
  public disconnected = false;

  constructor(
    callback: IntersectionObserverCallback,
    options?: IntersectionObserverInit
  ) {
    this.callback = callback;
    this.root = options?.root ?? null;
    this.rootMargin = options?.rootMargin ?? "0px";
    const t = options?.threshold ?? 0;
    this.thresholds = Array.isArray(t) ? t : [t];
  }

  observe(target: Element): void {
    this.observed.add(target);
  }

  unobserve(target: Element): void {
    this.observed.delete(target);
  }

  disconnect(): void {
    this.disconnected = true;
    this.observed.clear();
  }

  takeRecords(): IntersectionObserverEntry[] {
    return [];
  }
}

function installMockIntersectionObserver(): MockIoController {
  const original = globalThis.IntersectionObserver;
  const instances: MockIntersectionObserver[] = [];

  class TrackedIo extends MockIntersectionObserver {
    constructor(
      cb: IntersectionObserverCallback,
      opts?: IntersectionObserverInit
    ) {
      super(cb, opts);
      instances.push(this);
    }
  }

  (globalThis as unknown as Record<string, unknown>).IntersectionObserver =
    TrackedIo;

  const makeEntry = (
    el: Element,
    isIntersecting: boolean
  ): IntersectionObserverEntry =>
    ({
      target: el,
      isIntersecting,
      intersectionRatio: isIntersecting ? 1 : 0,
      boundingClientRect: el.getBoundingClientRect(),
      intersectionRect: el.getBoundingClientRect(),
      rootBounds: null,
      time: Date.now(),
    }) as IntersectionObserverEntry;

  return {
    instances,
    setIntersecting(el, isIntersecting) {
      for (const inst of instances) {
        if (inst.observed.has(el)) {
          inst.callback([makeEntry(el, isIntersecting)], inst);
        }
      }
    },
    setIntersectingBatch(items) {
      for (const inst of instances) {
        const matched = items
          .filter((item) => inst.observed.has(item.el))
          .map((item) => makeEntry(item.el, item.isIntersecting));
        if (matched.length > 0) {
          inst.callback(matched, inst);
        }
      }
    },
    restore() {
      if (original === undefined) {
        delete (globalThis as unknown as Record<string, unknown>)
          .IntersectionObserver;
      } else {
        globalThis.IntersectionObserver = original;
      }
    },
  };
}

function setDocumentVisibility(state: "visible" | "hidden"): void {
  Object.defineProperty(document, "visibilityState", {
    value: state,
    configurable: true,
  });
}

describe("v0.79.7 Outbox Zero-Blank Thumbnails & Safari IDB Resilience", () => {
  let ioCtrl: MockIoController | null = null;

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    resetOutboxForTests();
    resetCleanupTrashForTests();
    resetSharedMediaIdbForTests();
    resetImportedMediaCacheTelemetry();
    setDocumentVisibility("visible");
  });

  afterEach(() => {
    cleanup();
    ioCtrl?.restore();
    ioCtrl = null;
    resetSharedMediaIdbForTests();
    setDocumentVisibility("visible");
    vi.restoreAllMocks();
  });

  it("raises MediaCache thumbnail limits safely while keeping preview limits untouched", () => {
    expect(MOBILE_MAX_THUMBNAILS).toBe(96);
    expect(DEFAULT_MAX_THUMBNAILS).toBe(400);
    expect(MOBILE_MAX_CONCURRENT_THUMBNAILS).toBe(4);
    expect(MOBILE_MAX_PREVIEWS).toBe(8);
    expect(DEFAULT_MAX_PREVIEWS).toBe(16);
  });

  it("Test 1: loads thumbnails strictly for viewport-intersecting cards and cancels off-screen queued fetches", async () => {
    ioCtrl = installMockIntersectionObserver();
    const photos = Array.from({ length: 12 }, (_, i) =>
      makePhoto(`ready-${i}`, "pick", i)
    );
    const backend = createSeededBackend(photos);

    const resolvers = new Map<string, (resp: ImageDataResponse) => void>();
    const requestedIds: string[] = [];
    vi.spyOn(backend, "getPhotoThumbnail").mockImplementation(
      (photoId: string) => {
        requestedIds.push(photoId);
        return new Promise<ImageDataResponse>((resolve) => {
          resolvers.set(photoId, resolve);
        });
      }
    );

    const cache = new MediaCache({
      maxThumbnails: 32,
      maxConcurrentThumbnails: 2,
    });
    const cancelSpy = vi.spyOn(cache, "cancelQueuedThumbnail");

    render(
      <DarkKnightProvider backend={backend} cache={cache}>
        <CloudPublishProvider>
          <OutboxView />
        </CloudPublishProvider>
      </DarkKnightProvider>
    );

    await waitFor(
      () => {
        expect(screen.getByTestId("outbox-card-ready-0")).toBeTruthy();
        expect(screen.getByTestId("outbox-card-ready-11")).toBeTruthy();
        // Shared IntersectionObserver is attached to .outbox-grid-scroll with 320px rootMargin
        expect(ioCtrl!.instances.length).toBe(1);
        expect(ioCtrl!.instances[0].rootMargin).toBe("320px 0px");
        expect(ioCtrl!.instances[0].observed.size).toBe(12);
      },
      { timeout: 5000 }
    );

    // Before any card intersects viewport, ZERO thumbnail fetches are dispatched
    expect(requestedIds).toEqual([]);

    // Make only cards 0..3 intersect the viewport
    act(() => {
      ioCtrl!.setIntersectingBatch([
        { el: screen.getByTestId("outbox-card-ready-0"), isIntersecting: true },
        { el: screen.getByTestId("outbox-card-ready-1"), isIntersecting: true },
        { el: screen.getByTestId("outbox-card-ready-2"), isIntersecting: true },
        { el: screen.getByTestId("outbox-card-ready-3"), isIntersecting: true },
      ]);
    });

    // With maxConcurrentThumbnails=2 (LIFO), 2 are active and 2 are queued; off-screen 4..11 never requested
    await waitFor(() => {
      expect(requestedIds.length).toBe(2);
    });
    expect(cache.getStats().queuedThumbnailFetches).toBe(2);

    // Scroll card 0 out of viewport while it is still queued -> must cancelQueuedThumbnail
    act(() => {
      ioCtrl!.setIntersecting(screen.getByTestId("outbox-card-ready-0"), false);
    });
    expect(cancelSpy).toHaveBeenCalledWith("ready-0");
    expect(cache.getStats().queuedThumbnailFetches).toBe(1);

    // Resolve all active & remaining visible fetches (ready-1, ready-2, ready-3)
    while (resolvers.size > 0) {
      await act(async () => {
        for (const [id, resolve] of Array.from(resolvers.entries())) {
          resolvers.delete(id);
          resolve(makeThumbResp(id));
        }
        await Promise.resolve();
      });
    }

    // Off-screen cards ready-4..ready-11 were NEVER fetched
    for (let i = 4; i < 12; i++) {
      expect(requestedIds).not.toContain(`ready-${i}`);
    }
    expect(requestedIds).not.toContain("ready-0");

    // Visible cards ready-1, ready-2, ready-3 render loaded <img> elements
    for (const id of ["ready-1", "ready-2", "ready-3"]) {
      const img = screen
        .getByTestId(`outbox-card-${id}`)
        .querySelector("img.outbox-card-img");
      expect(img?.getAttribute("src")).toBe(`data:image/jpeg;base64,thumb_${id}`);
    }
  });

  it("Test 2: skips refetch while hidden after shedNonActive and auto-recovers all visible cards on visibilitychange -> visible", async () => {
    ioCtrl = installMockIntersectionObserver();
    const photos = Array.from({ length: 6 }, (_, i) =>
      makePhoto(`vis-${i}`, "pick", i)
    );
    const backend = createSeededBackend(photos);

    const getThumbSpy = vi
      .spyOn(backend, "getPhotoThumbnail")
      .mockImplementation(async (photoId: string) => makeThumbResp(photoId));

    const cache = new MediaCache({ maxThumbnails: 32, maxConcurrentThumbnails: 4 });

    render(
      <DarkKnightProvider backend={backend} cache={cache}>
        <CloudPublishProvider>
          <OutboxView />
        </CloudPublishProvider>
      </DarkKnightProvider>
    );

    await waitFor(
      () => {
        expect(screen.getByTestId("outbox-card-vis-5")).toBeTruthy();
        expect(ioCtrl!.instances.length).toBeGreaterThanOrEqual(1);
        expect(ioCtrl!.instances[0].observed.size).toBe(6);
      },
      { timeout: 5000 }
    );

    // All 6 cards enter viewport and finish loading
    act(() => {
      ioCtrl!.setIntersectingBatch(
        photos.map((p) => ({
          el: screen.getByTestId(`outbox-card-${p.id}`),
          isIntersecting: true,
        }))
      );
    });

    await waitFor(
      () => {
        for (const p of photos) {
          const img = screen
            .getByTestId(`outbox-card-${p.id}`)
            .querySelector("img.outbox-card-img");
          expect(img?.getAttribute("src")).toBe(
            `data:image/jpeg;base64,thumb_${p.id}`
          );
        }
      },
      { timeout: 5000 }
    );
    const callsBeforeBg = getThumbSpy.mock.calls.length;
    expect(callsBeforeBg).toBe(6);

    // iOS PWA moves to background and sheds thumbnails down to 1
    act(() => {
      setDocumentVisibility("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
      const shed = cache.shedNonActive(null, 1);
      expect(shed.evictedThumbs).toBe(5);
    });

    // While hidden, evicted cards must NOT refetch
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getThumbSpy.mock.calls.length).toBe(callsBeforeBg);

    // Return to foreground -> visibilitychange: visible triggers automatic reload of every evicted visible card!
    act(() => {
      setDocumentVisibility("visible");
      document.dispatchEvent(new Event("visibilitychange"));
    });

    await waitFor(
      () => {
        for (const p of photos) {
          const img = screen
            .getByTestId(`outbox-card-${p.id}`)
            .querySelector("img.outbox-card-img");
          expect(img?.getAttribute("src")).toBe(
            `data:image/jpeg;base64,thumb_${p.id}`
          );
        }
      },
      { timeout: 5000 }
    );
    expect(getThumbSpy.mock.calls.length).toBe(callsBeforeBg + 5);
  });

  it("Test 3: cancels queued thumbnails for every unmounted card on tab switch (To Delete -> Ready)", async () => {
    ioCtrl = installMockIntersectionObserver();
    const readyPhotos = Array.from({ length: 6 }, (_, i) =>
      makePhoto(`keep-${i}`, "pick", i)
    );
    const deletePhotos = Array.from({ length: 20 }, (_, i) =>
      makePhoto(`del-${i}`, "reject", 100 + i)
    );
    stageForCleanupTrash(deletePhotos.map((p) => p.id));

    const backend = createSeededBackend([...readyPhotos, ...deletePhotos]);

    const pendingDelResolvers = new Map<string, (resp: ImageDataResponse) => void>();
    vi.spyOn(backend, "getPhotoThumbnail").mockImplementation((photoId: string) => {
      if (photoId.startsWith("del-")) {
        return new Promise<ImageDataResponse>((resolve) => {
          pendingDelResolvers.set(photoId, resolve);
        });
      }
      return Promise.resolve(makeThumbResp(photoId));
    });

    const cache = new MediaCache({ maxThumbnails: 32, maxConcurrentThumbnails: 2 });
    const cancelSpy = vi.spyOn(cache, "cancelQueuedThumbnail");

    render(
      <DarkKnightProvider backend={backend} cache={cache}>
        <CloudPublishProvider>
          <OutboxView />
        </CloudPublishProvider>
      </DarkKnightProvider>
    );

    await waitFor(() => {
      expect(screen.getByTestId("outbox-tab-skipped")).toBeTruthy();
    });

    // Switch to To Delete tab and mark all 20 cards intersecting so 18 sit in queue
    fireEvent.click(screen.getByTestId("outbox-tab-skipped"));
    await waitFor(
      () => {
        expect(screen.getByTestId("outbox-card-del-19")).toBeTruthy();
        expect(ioCtrl!.instances.length).toBeGreaterThanOrEqual(1);
        expect(ioCtrl!.instances[0].observed.size).toBe(20);
      },
      { timeout: 5000 }
    );

    act(() => {
      ioCtrl!.setIntersectingBatch(
        deletePhotos.map((p) => ({
          el: screen.getByTestId(`outbox-card-${p.id}`),
          isIntersecting: true,
        }))
      );
    });

    await waitFor(() => {
      expect(cache.getStats().queuedThumbnailFetches).toBe(18);
    });

    cancelSpy.mockClear();

    // Switch back to Ready tab -> all 20 To Delete cards unmount and cancel their queued thumbnails!
    fireEvent.click(screen.getByTestId("outbox-tab-ready"));

    await waitFor(() => {
      expect(screen.getByTestId("outbox-card-keep-5")).toBeTruthy();
    });

    for (const p of deletePhotos) {
      expect(cancelSpy).toHaveBeenCalledWith(p.id);
    }
    expect(cache.getStats().queuedThumbnailFetches).toBe(0);

    // Finish the 2 in-flight del-* fetches and intersect Ready cards
    act(() => {
      for (const [id, resolve] of Array.from(pendingDelResolvers.entries())) {
        pendingDelResolvers.delete(id);
        resolve(makeThumbResp(id));
      }
      ioCtrl!.setIntersectingBatch(
        readyPhotos.map((p) => ({
          el: screen.getByTestId(`outbox-card-${p.id}`),
          isIntersecting: true,
        }))
      );
    });

    // All 6 Ready cards render with zero blanks!
    await waitFor(() => {
      for (const p of readyPhotos) {
        const img = screen
          .getByTestId(`outbox-card-${p.id}`)
          .querySelector("img.outbox-card-img");
        expect(img?.getAttribute("src")).toBe(
          `data:image/jpeg;base64,thumb_${p.id}`
        );
      }
    });
  });

  it("Test 4: renders usePhotoPreview fallback immediately if thumbnail slot was evicted while preview is in RAM", async () => {
    ioCtrl = installMockIntersectionObserver();
    const photo = makePhoto("prev-only", "pick", 0);
    const backend = createSeededBackend([photo]);

    const getThumbSpy = vi
      .spyOn(backend, "getPhotoThumbnail")
      .mockImplementation(() => new Promise(() => {}));

    const cache = new MediaCache({ maxThumbnails: 32, maxPreviews: 8 });
    cache.setPreview(photo.id, makeThumbResp(photo.id, "preview"));

    render(
      <DarkKnightProvider backend={backend} cache={cache}>
        <CloudPublishProvider>
          <OutboxView />
        </CloudPublishProvider>
      </DarkKnightProvider>
    );

    await waitFor(
      () => {
        expect(screen.getByTestId("outbox-card-prev-only")).toBeTruthy();
        expect(ioCtrl!.instances.length).toBeGreaterThanOrEqual(1);
        expect(ioCtrl!.instances[0].observed.size).toBe(1);
      },
      { timeout: 5000 }
    );

    // Card renders preview immediately even before thumbnail fetch resolves
    const img = screen
      .getByTestId("outbox-card-prev-only")
      .querySelector("img.outbox-card-img");
    expect(img?.getAttribute("src")).toBe(
      "data:image/jpeg;base64,preview_prev-only"
    );

    // Even when intersecting, since preview is already in RAM, it doesn't show a blank fallback
    act(() => {
      ioCtrl!.setIntersecting(
        screen.getByTestId("outbox-card-prev-only"),
        true
      );
    });
    expect(getThumbSpy).not.toHaveBeenCalled();

    // If preview is later evicted while card is visible, it automatically triggers ensureThumbnail recovery
    act(() => {
      cache.evictPreview(photo.id);
    });
    await waitFor(() => {
      expect(getThumbSpy).toHaveBeenCalledWith(photo.id);
    });
  });

  it("Test 5: browserIdbCache & browserOutboxBlobs retry once on Safari InvalidStateError and evict raw_originals on QuotaExceededError", async () => {
    const originalIdb = (globalThis as { indexedDB?: IDBFactory }).indexedDB;

    const mediaStore = new Map<string, unknown>();
    const rawStore = new Map<string, unknown>();
    const outboxBlobStore = new Map<string, unknown>();

    const storesByName: Record<string, Map<string, unknown>> = {
      media: mediaStore,
      raw_originals: rawStore,
      [IDB_OUTBOX_BLOBS_STORE]: outboxBlobStore,
    };

    let openCount = 0;
    let throwInvalidStateOnce = false;
    let failMediaPutQuotaOnce = false;

    const mockFactory = {
      open() {
        openCount += 1;
        const req: Record<string, unknown> = {};
        const db = {
          objectStoreNames: {
            contains: (name: string) => name in storesByName,
          },
          createObjectStore: () => ({}),
          close: () => {},
          transaction(storeName: string | string[], _mode: string) {
            if (throwInvalidStateOnce) {
              throwInvalidStateOnce = false;
              throw new DOMException(
                "The database connection is closing.",
                "InvalidStateError"
              );
            }
            const tx: Record<string, unknown> = {
              error: null,
              oncomplete: null,
              onerror: null,
              onabort: null,
              objectStore(name: string) {
                const target =
                  storesByName[name] ??
                  storesByName[
                    Array.isArray(storeName) ? storeName[0] : storeName
                  ];
                return {
                  put(val: unknown, key: string) {
                    const putReq: Record<string, unknown> = { error: null };
                    queueMicrotask(() => {
                      if (name === "media" && failMediaPutQuotaOnce) {
                        failMediaPutQuotaOnce = false;
                        const err = new DOMException(
                          "Quota exceeded",
                          "QuotaExceededError"
                        );
                        putReq.error = err;
                        tx.error = err;
                        if (typeof putReq.onerror === "function") {
                          (putReq.onerror as () => void)();
                        } else if (typeof tx.onerror === "function") {
                          (tx.onerror as () => void)();
                        }
                        return;
                      }
                      target.set(key, val);
                      if (typeof tx.oncomplete === "function") {
                        (tx.oncomplete as () => void)();
                      }
                    });
                    return putReq;
                  },
                  get(key: string) {
                    const getReq: Record<string, unknown> = { result: undefined };
                    queueMicrotask(() => {
                      getReq.result = target.get(key);
                      if (typeof getReq.onsuccess === "function") {
                        (getReq.onsuccess as () => void)();
                      }
                    });
                    return getReq;
                  },
                  delete(key: string) {
                    target.delete(key);
                    queueMicrotask(() => {
                      if (typeof tx.oncomplete === "function") {
                        (tx.oncomplete as () => void)();
                      }
                    });
                    return {};
                  },
                  openCursor() {
                    const curReq: Record<string, unknown> = { result: null };
                    const entries = Array.from(target.entries());
                    let idx = 0;
                    const step = () => {
                      queueMicrotask(() => {
                        if (idx < entries.length) {
                          const [k, v] = entries[idx++];
                          curReq.result = {
                            key: k,
                            value: v,
                            continue: step,
                          };
                        } else {
                          curReq.result = null;
                        }
                        if (typeof curReq.onsuccess === "function") {
                          (curReq.onsuccess as () => void)();
                        }
                      });
                    };
                    step();
                    return curReq;
                  },
                };
              },
            };
            return tx;
          },
        };
        queueMicrotask(() => {
          req.result = db;
          if (typeof req.onsuccess === "function") {
            (req.onsuccess as () => void)();
          }
        });
        return req;
      },
    };

    (globalThis as unknown as Record<string, unknown>).indexedDB = mockFactory;
    resetSharedMediaIdbForTests();

    const sampleEntry: ImportedMediaEntry = {
      thumbnailDataUrl: "data:image/jpeg;base64,thumb_ok",
      previewDataUrl: "data:image/jpeg;base64,prev_ok",
      width: 1600,
      height: 1067,
      mimeType: "image/jpeg",
    };

    try {
      // 1) saveImportedMediaToIdb recovers from Safari InvalidStateError by reopening DB once
      throwInvalidStateOnce = true;
      await saveImportedMediaToIdb("safari-save-1", sampleEntry);
      expect(mediaStore.has("safari-save-1")).toBe(true);
      expect(openCount).toBe(2);

      // 2) loadImportedMediaByIdFromIdb recovers from Safari InvalidStateError by reopening DB once
      throwInvalidStateOnce = true;
      const loaded = await loadImportedMediaByIdFromIdb("safari-save-1");
      expect(loaded?.thumbnailDataUrl).toBe("data:image/jpeg;base64,thumb_ok");
      expect(openCount).toBe(3);

      // 3) saveImportedMediaToIdb evicts oldest raw_originals on QuotaExceededError and retries once
      for (let i = 1; i <= 4; i++) {
        rawStore.set(`raw:old-${i}`, {
          blob: new Blob(["x"]),
          fileName: `old-${i}.cr3`,
          ext: "cr3",
          byteLength: 1_500_000,
          lastAccessedAt: i * 1000,
        });
      }
      const onQuota = vi.fn();
      failMediaPutQuotaOnce = true;
      await saveImportedMediaToIdb("quota-retry-1", sampleEntry, onQuota);
      expect(mediaStore.has("quota-retry-1")).toBe(true);
      expect(rawStore.size).toBeLessThan(4);
      expect(rawStore.has("raw:old-1")).toBe(false);
      expect(onQuota).not.toHaveBeenCalled();

      // 4) loadOutboxBlobFromIdb retries once on Safari InvalidStateError
      const expectedBlob = new Blob(["jpeg-bytes"], { type: "image/jpeg" });
      outboxBlobStore.set("outbox:blob-1", expectedBlob);
      throwInvalidStateOnce = true;
      const loadedBlob = await loadOutboxBlobFromIdb("outbox:blob-1");
      expect(loadedBlob).toBe(expectedBlob);
      expect(openCount).toBe(4);
    } finally {
      if (originalIdb === undefined) {
        delete (globalThis as unknown as Record<string, unknown>).indexedDB;
      } else {
        (globalThis as unknown as Record<string, unknown>).indexedDB =
          originalIdb;
      }
      resetSharedMediaIdbForTests();
    }
  });
});
