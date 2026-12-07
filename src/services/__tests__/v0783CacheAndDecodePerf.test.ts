/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DecodedImageLruCache,
  clearDecodedImageCache,
  loadCachedPreviewImage,
} from "../../engine/previewImageCache";
import { createMediaCache } from "../mediaCache";
import { computeInboxPrefetchLookaheadIds } from "../../components/useInboxBackgroundCache";
import * as browserExport from "../backend/browserExport";
import { createBrowserBackendState } from "../backend/browserState";
import { createBrowserStudioHelperMethods } from "../backend/browserStudioHelpers";
import {
  flushHandledSetNow,
  markAutoEnhanceHandled,
  resetTriageAutoEnhanceStateForTests,
} from "../triageAutoEnhance";
import {
  ImageDataResponse,
  PhotoRecord,
  createDefaultEditSettings,
} from "../../types/darkknight";

const ORIGINAL_UA = navigator.userAgent;
const ORIGINAL_IMAGE = globalThis.Image;

function setBrowserUserAgent(ua: string): void {
  Object.defineProperty(navigator, "userAgent", {
    value: ua,
    configurable: true,
  });
}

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

function makePreviewResp(photoId: string): ImageDataResponse {
  return {
    photoId,
    dataUrl: `data:image/jpeg;base64,prev_${photoId}`,
    mimeType: "image/jpeg",
    width: 1600,
    height: 1066,
  };
}

function makePhoto(id: string, overrides: Partial<PhotoRecord> = {}): PhotoRecord {
  return {
    id,
    filePath: `browser://${id}/${id}.jpg`,
    fileName: `${id}.jpg`,
    folderPath: "browser://imports",
    width: 4000,
    height: 3000,
    fileSize: 2_500_000,
    format: "jpeg",
    capturedAt: "2026-10-01T12:00:00.000Z",
    importedAt: "2026-10-01T12:05:00.000Z",
    rating: 0,
    flag: "none",
    colorLabel: "none",
    isVirtualCopy: false,
    parentPhotoId: null,
    copyName: null,
    exif: {
      cameraMake: "Canon",
      cameraModel: "EOS R5",
      lens: "RF 50mm f/1.2",
      iso: 200,
      shutterSpeed: "1/500",
      aperture: 2.0,
      focalLength: 50,
    },
    edits: createDefaultEditSettings(),
    ...overrides,
  };
}

function makeTexturedRgba(width: number, height: number, seed = 1): Uint8ClampedArray {
  const rgba = new Uint8ClampedArray(width * height * 4);
  const cx = (width - 1) * 0.5;
  const cy = (height - 1) * 0.5;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const sx = (x - cx) / (width * 0.5);
      const sy = (y - cy) / (height * 0.5);
      const horizon = 0.12 * Math.sin(sx * 2.1 + seed * 1.3);
      const isSky = sy < horizon;
      const base = isSky ? 185 - (sy + 1) * 35 : 70 + (sy - horizon) * 65;
      const ridge = 42 * Math.sin(sx * 3.4 + seed * 2.7) * Math.cos(sy * 2.9 + seed * 1.9);
      const tower = Math.abs(sx - 0.25) < 0.2 && sy > -0.5 && sy < 0.45 ? 55 : 0;
      const l = Math.max(10, Math.min(245, base + ridge + tower));
      const idx = (y * width + x) * 4;
      rgba[idx] = Math.max(0, Math.min(255, Math.round(l + (isSky ? 12 : 20))));
      rgba[idx + 1] = Math.max(0, Math.min(255, Math.round(l + (isSky ? 18 : 10))));
      rgba[idx + 2] = Math.max(0, Math.min(255, Math.round(l + (isSky ? 38 : -12))));
      rgba[idx + 3] = 255;
    }
  }
  return rgba;
}

async function flushMicrotasks(turns = 4): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve();
  }
}

describe("v0.78.3 S3-4a: previewImageCache optional histogram, in-flight dedupe & off-thread img.decode()", () => {
  beforeEach(() => {
    clearDecodedImageCache();
    setBrowserUserAgent("Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 Chrome/128.0.0.0 Safari/537.36");
  });

  afterEach(() => {
    clearDecodedImageCache();
    setBrowserUserAgent(ORIGINAL_UA);
    globalThis.Image = ORIGINAL_IMAGE;
    vi.restoreAllMocks();
  });

  it("skips histogram when computeHistogram=false, lazily populates when computeHistogram=true, awaits img.decode(), and deduplicates concurrent loads", async () => {
    let imageInstances = 0;
    let decodeCalls = 0;
    const pendingTriggers: Array<() => void> = [];

    class MockImage {
      crossOrigin = "";
      naturalWidth = 32;
      naturalHeight = 24;
      width = 32;
      height = 24;
      onload: (() => void) | null = null;
      onerror: ((err: unknown) => void) | null = null;
      private _src = "";

      constructor() {
        imageInstances += 1;
      }

      decode(): Promise<void> {
        decodeCalls += 1;
        return new Promise((resolve) => {
          setTimeout(resolve, 0);
        });
      }

      set src(val: string) {
        this._src = val;
        pendingTriggers.push(() => {
          this.onload?.();
        });
      }

      get src(): string {
        return this._src;
      }
    }

    globalThis.Image = MockImage as unknown as typeof Image;

    const getImageDataSpy = vi.fn((_x: number, _y: number, w: number, h: number) => ({
      data: makeTexturedRgba(w, h, 3),
      width: w,
      height: h,
    }));
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation((type) => {
      if (type !== "2d") return null;
      return {
        drawImage: vi.fn(),
        getImageData: getImageDataSpy,
      } as unknown as CanvasRenderingContext2D;
    });

    const customCache = new DecodedImageLruCache(4);
    const url = "data:image/jpeg;base64,FULLRES_TEST_PAYLOAD_A";

    // Two concurrent callers requesting the same URL with computeHistogram=false must share ONE load
    const p1 = loadCachedPreviewImage(url, { computeHistogram: false, cache: customCache });
    const p2 = loadCachedPreviewImage(url, { computeHistogram: false, cache: customCache });
    expect(imageInstances).toBe(1);
    expect(pendingTriggers.length).toBe(1);

    pendingTriggers.shift()!();
    const [res1, res2] = await Promise.all([p1, p2]);

    expect(imageInstances).toBe(1);
    expect(decodeCalls).toBe(1);
    expect(res1).toBe(res2);
    expect(res1.sourceHistogram).toBeNull();
    expect(getImageDataSpy).toHaveBeenCalledTimes(0);

    // Subsequent caller requesting computeHistogram=true lazily populates sourceHistogram without re-decoding
    const res3 = await loadCachedPreviewImage(url, { computeHistogram: true, cache: customCache });
    expect(imageInstances).toBe(1);
    expect(decodeCalls).toBe(1);
    expect(res3).toBe(res1);
    expect(res3.sourceHistogram).not.toBeNull();
    expect(res3.sourceHistogram!.pixelCount).toBeGreaterThan(0);
    expect(getImageDataSpy).toHaveBeenCalledTimes(1);

    // Subsequent call with computeHistogram=true hits cached histogram without re-reading canvas
    const res4 = await loadCachedPreviewImage(url, { computeHistogram: true, cache: customCache });
    expect(res4.sourceHistogram).toBe(res3.sourceHistogram);
    expect(getImageDataSpy).toHaveBeenCalledTimes(1);
  });

  it("populates histogram when one concurrent caller passes false and another passes true while still sharing 1 decode", async () => {
    let imageInstances = 0;
    const triggers: Array<() => void> = [];

    class MockImage {
      crossOrigin = "";
      naturalWidth = 16;
      naturalHeight = 16;
      onload: (() => void) | null = null;
      onerror: ((err: unknown) => void) | null = null;
      constructor() {
        imageInstances += 1;
      }
      decode(): Promise<void> {
        return Promise.resolve();
      }
      set src(_val: string) {
        triggers.push(() => this.onload?.());
      }
    }

    globalThis.Image = MockImage as unknown as typeof Image;
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: vi.fn(),
      getImageData: (_x: number, _y: number, w: number, h: number) => ({
        data: makeTexturedRgba(w, h, 7),
        width: w,
        height: h,
      }),
    } as unknown as CanvasRenderingContext2D);

    const customCache = new DecodedImageLruCache(4);
    const url = "data:image/jpeg;base64,CONCURRENT_MIXED_HIST";

    const pLow = loadCachedPreviewImage(url, { computeHistogram: false, cache: customCache });
    const pHigh = loadCachedPreviewImage(url, { computeHistogram: true, cache: customCache });
    expect(imageInstances).toBe(1);

    triggers.shift()!();
    const [rLow, rHigh] = await Promise.all([pLow, pHigh]);
    expect(imageInstances).toBe(1);
    expect(rLow).toBe(rHigh);
    expect(rHigh.sourceHistogram).not.toBeNull();
  });
});

describe("v0.78.3 S3-4b: MediaCache priority preview queue & mobile LRU self-eviction guard", () => {
  it("enforces maxConcurrentPreviews and serves high-priority active requests before low-priority prefetches", async () => {
    const cache = createMediaCache({ maxPreviews: 6, maxConcurrentPreviews: 1 });
    expect(cache.getMaxPreviews()).toBe(6);
    expect(cache.getMaxConcurrentPreviews()).toBe(1);

    const startedOrder: string[] = [];
    const resolvers = new Map<string, (resp: ImageDataResponse) => void>();
    let activeNow = 0;
    let peakObserved = 0;

    const fetcher = (photoId: string): Promise<ImageDataResponse> => {
      startedOrder.push(photoId);
      activeNow += 1;
      peakObserved = Math.max(peakObserved, activeNow);
      return new Promise<ImageDataResponse>((resolve) => {
        resolvers.set(photoId, (resp) => {
          activeNow -= 1;
          resolve(resp);
        });
      });
    };

    // Slot 1 occupied by p0
    const p0 = cache.requestPreview("p0", fetcher, { priority: "low" });
    // Queue 2 low-priority prefetches behind p0
    const pLow1 = cache.requestPreview("low-1", fetcher, { priority: "low" });
    const pLow2 = cache.requestPreview("low-2", fetcher, { priority: "low" });
    // Now user swipes to an active photo: high-priority MUST jump ahead of low-1 and low-2!
    const pHigh = cache.requestPreview("active-high", fetcher, { priority: "high" });
    // Also promote low-2 to high priority
    const pLow2Promoted = cache.requestPreview("low-2", fetcher, { priority: "high" });
    expect(pLow2Promoted).toBe(pLow2);

    // Let microtask start p0
    await flushMicrotasks();
    expect(startedOrder).toEqual(["p0"]);
    expect(cache.getStats().activePreviewFetches).toBe(1);
    expect(cache.getStats().queuedPreviewFetches).toBe(3);

    // Finish p0 -> active-high must start NEXT (ahead of low-1)
    resolvers.get("p0")!(makePreviewResp("p0"));
    await p0;
    await flushMicrotasks();
    expect(startedOrder).toEqual(["p0", "active-high"]);

    // Finish active-high -> promoted low-2 must start NEXT (ahead of low-1)
    resolvers.get("active-high")!(makePreviewResp("active-high"));
    await pHigh;
    await flushMicrotasks();
    expect(startedOrder).toEqual(["p0", "active-high", "low-2"]);

    // Finish low-2 -> finally low-1 runs
    resolvers.get("low-2")!(makePreviewResp("low-2"));
    await pLow2;
    await flushMicrotasks();
    expect(startedOrder).toEqual(["p0", "active-high", "low-2", "low-1"]);

    resolvers.get("low-1")!(makePreviewResp("low-1"));
    await pLow1;
    await flushMicrotasks();

    expect(peakObserved).toBe(1);
    expect(cache.getStats().peakConcurrentPreviews).toBe(1);
    expect(cache.getStats().activePreviewFetches).toBe(0);
    expect(cache.getStats().queuedPreviewFetches).toBe(0);
  });

  it("touchPreview protects the active photo from LRU eviction in a 3-slot mobile cache when bounded prefetches arrive", () => {
    const cache = createMediaCache({ maxPreviews: 3, maxConcurrentPreviews: 1 });
    // Active photo loaded earlier (currently oldest in LRU), followed by 2 old cards
    cache.setPreview("active", makePreviewResp("active"));
    cache.setPreview("old-1", makePreviewResp("old-1"));
    cache.setPreview("old-2", makePreviewResp("old-2"));

    // Promote active photo to MRU before enqueueing mobile-capped prefetches (cap = 2 for 3-slot cache)
    cache.touchPreview("active");

    const visibleItems = [
      { key: "k0", kind: "single" as const, photoIds: ["prev-1"] },
      { key: "k1", kind: "single" as const, photoIds: ["active"] },
      { key: "k2", kind: "single" as const, photoIds: ["next-1"] },
      { key: "k3", kind: "single" as const, photoIds: ["next-2"] },
      { key: "k4", kind: "single" as const, photoIds: ["next-3"] },
    ];
    const lookaheadIds = computeInboxPrefetchLookaheadIds({
      visibleItems,
      activeItemIdx: 1,
      clampedPhotoIdx: 0,
      activePhotoId: "active",
      maxPreviews: cache.getMaxPreviews(),
      isMobile: true,
    });

    // 3-slot mobile LRU caps lookahead to Math.max(1, Math.min(2, 3 - 1)) === 2
    expect(lookaheadIds).toEqual(["next-1", "next-2"]);

    for (const id of lookaheadIds) {
      cache.setPreview(id, makePreviewResp(id));
    }

    // Active photo AND immediate next swipe card MUST both survive in the 3-slot LRU!
    expect(cache.getPreview("active")).toBeDefined();
    expect(cache.getPreview("next-1")).toBeDefined();
    expect(cache.getPreview("next-2")).toBeDefined();
    expect(cache.getPreview("old-1")).toBeUndefined();
    expect(cache.getPreview("old-2")).toBeUndefined();
  });
});

describe("v0.78.3 S3-4c: Reusable decode canvas, cached burst quality & idle localStorage persistence", () => {
  afterEach(() => {
    setBrowserUserAgent(ORIGINAL_UA);
    globalThis.Image = ORIGINAL_IMAGE;
    resetTriageAutoEnhanceStateForTests();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("browserStudioHelpers burst quality cache avoids redundant decodeDataUrlToSmallRgba calls across repeated scans", async () => {
    const storage = new MemoryStorage();
    const state = createBrowserBackendState({ storage, autoSeed: false });
    await state.ensureInitialized();

    const p1 = makePhoto("burst-1", {
      capturedAt: "2026-10-01T12:00:00.000Z",
      filePath: "browser://burst-1/IMG_0001.jpg",
      fileName: "IMG_0001.jpg",
    });
    const p2 = makePhoto("burst-2", {
      capturedAt: "2026-10-01T12:00:00.400Z",
      filePath: "browser://burst-2/IMG_0002.jpg",
      fileName: "IMG_0002.jpg",
    });
    state.catalog = [p1, p2];
    await state.setImportedMedia("burst-1", {
      thumbnailDataUrl: "data:image/jpeg;base64,BURST_THUMB_1",
      previewDataUrl: "data:image/jpeg;base64,BURST_PREV_1",
      width: 4000,
      height: 3000,
      mimeType: "image/jpeg",
    });
    await state.setImportedMedia("burst-2", {
      thumbnailDataUrl: "data:image/jpeg;base64,BURST_THUMB_2",
      previewDataUrl: "data:image/jpeg;base64,BURST_PREV_2",
      width: 4000,
      height: 3000,
      mimeType: "image/jpeg",
    });

    // Return identical textured pixels so both photos cluster into a burst/duplicate group
    const rgba64 = makeTexturedRgba(64, 48, 1);
    const rgba160 = makeTexturedRgba(160, 120, 1);
    const decodeSpy = vi
      .spyOn(browserExport, "decodeDataUrlToSmallRgba")
      .mockImplementation(async (_url: string, maxDim = 36) => {
        if (maxDim >= 100) return { rgba: rgba160, width: 160, height: 120 };
        return { rgba: rgba64, width: 64, height: 48 };
      });
    const getMediaSpy = vi.spyOn(state, "getImportedMediaAsync");

    const helpers = createBrowserStudioHelperMethods(state);

    // Scan #1: computes perceptual fingerprints (2 decodes @ 64px) + burst quality assessment (2 decodes @ 160px)
    const report1 = await helpers.scanCatalogDuplicatesAndIntegrity(10);
    expect(report1.groups.length).toBe(1);
    expect(report1.groups[0].photoIds).toHaveLength(2);
    expect(report1.groups[0].assessments).toHaveLength(2);
    expect(decodeSpy).toHaveBeenCalledTimes(4);

    decodeSpy.mockClear();
    getMediaSpy.mockClear();

    // Scan #2 (e.g. during streaming sync): BOTH perceptualCache AND qualityAssessmentCache hit -> ZERO decodes & ZERO IDB reads!
    const report2 = await helpers.scanCatalogDuplicatesAndIntegrity(10);
    expect(report2.groups.length).toBe(1);
    expect(report2.groups[0].photoIds).toHaveLength(2);
    expect(report2.groups[0].assessments).toHaveLength(2);
    expect(decodeSpy).toHaveBeenCalledTimes(0);
    expect(getMediaSpy).toHaveBeenCalledTimes(0);
  });

  it("defers browserStudioHelpers persistPerceptualCache into requestIdleCallback instead of blocking the scan frame", async () => {
    setBrowserUserAgent("Mozilla/5.0 Chrome/128.0.0.0 Safari/537.36");
    const idleCallbacks: Array<() => void> = [];
    const ricMock = vi.fn((cb: () => void) => {
      idleCallbacks.push(cb);
      return idleCallbacks.length;
    });
    (window as unknown as Record<string, unknown>).requestIdleCallback = ricMock;

    try {
      const storage = new MemoryStorage();
      const state = createBrowserBackendState({ storage, autoSeed: false });
      await state.ensureInitialized();
      state.catalog = [
        makePhoto("idle-fp-1", {
          filePath: "browser://idle-fp-1/IMG_1.jpg",
          fileName: "IMG_1.jpg",
        }),
      ];
      await state.setImportedMedia("idle-fp-1", {
        thumbnailDataUrl: "data:image/jpeg;base64,IDLE_FP_THUMB",
        previewDataUrl: "data:image/jpeg;base64,IDLE_FP_PREV",
        width: 4000,
        height: 3000,
        mimeType: "image/jpeg",
      });
      vi.spyOn(browserExport, "decodeDataUrlToSmallRgba").mockResolvedValue({
        rgba: makeTexturedRgba(64, 48, 2),
        width: 64,
        height: 48,
      });

      const helpers = createBrowserStudioHelperMethods(state);
      await helpers.scanCatalogDuplicatesAndIntegrity(10);

      // Must NOT have synchronously stalled the scan frame with localStorage JSON write
      expect(storage.getItem("dk_perceptual_fp_cache_v3")).toBeNull();
      expect(ricMock).toHaveBeenCalledTimes(1);

      // Running the idle callback flushes the perceptual cache to storage
      idleCallbacks.shift()!();
      expect(storage.getItem("dk_perceptual_fp_cache_v3")).not.toBeNull();
    } finally {
      delete (window as unknown as Record<string, unknown>).requestIdleCallback;
    }
  });

  it("decodeDataUrlToSmallRgba reuses one module-level scratch canvas across repeated decodes", async () => {
    setBrowserUserAgent("Mozilla/5.0 Chrome/128.0.0.0 Safari/537.36");

    class FastMockImage {
      crossOrigin = "";
      naturalWidth = 100;
      naturalHeight = 80;
      onload: (() => void) | null = null;
      onerror: ((err: unknown) => void) | null = null;
      set src(_val: string) {
        queueMicrotask(() => this.onload?.());
      }
    }
    globalThis.Image = FastMockImage as unknown as typeof Image;

    const origCreateElement = document.createElement.bind(document);
    let canvasCreatedCount = 0;
    vi.spyOn(document, "createElement").mockImplementation(((tagName: string) => {
      const el = origCreateElement(tagName);
      if (tagName.toLowerCase() === "canvas") {
        canvasCreatedCount += 1;
      }
      return el;
    }) as typeof document.createElement);

    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation((type) => {
      if (type !== "2d") return null;
      return {
        imageSmoothingEnabled: true,
        imageSmoothingQuality: "high",
        clearRect: vi.fn(),
        drawImage: vi.fn(),
        getImageData: (_x: number, _y: number, w: number, h: number) => ({
          data: new Uint8ClampedArray(w * h * 4),
          width: w,
          height: h,
        }),
      } as unknown as CanvasRenderingContext2D;
    });

    const first = await browserExport.decodeDataUrlToSmallRgba("data:image/jpeg;base64,AAA", 36);
    const createdAfterFirst = canvasCreatedCount;
    const second = await browserExport.decodeDataUrlToSmallRgba("data:image/jpeg;base64,BBB", 36);
    const third = await browserExport.decodeDataUrlToSmallRgba("data:image/jpeg;base64,CCC", 64);

    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(third).not.toBeNull();
    // At most 1 scratch canvas created on first decode; 0 additional canvases created on subsequent decodes
    expect(createdAfterFirst).toBeLessThanOrEqual(1);
    expect(canvasCreatedCount).toBe(createdAfterFirst);
  });

  it("defers browserState catalog persist into requestIdleCallback in browser mode and flushes synchronously via flushCatalogPersistNow()", async () => {
    vi.useFakeTimers();
    setBrowserUserAgent("Mozilla/5.0 Chrome/128.0.0.0 Safari/537.36");

    const idleCallbacks: Array<() => void> = [];
    const ricMock = vi.fn((cb: () => void) => {
      idleCallbacks.push(cb);
      return idleCallbacks.length;
    });
    const cicMock = vi.fn();
    (window as unknown as Record<string, unknown>).requestIdleCallback = ricMock;
    (window as unknown as Record<string, unknown>).cancelIdleCallback = cicMock;

    try {
      const storage = new MemoryStorage();
      const setItemSpy = vi.spyOn(storage, "setItem");
      const state = createBrowserBackendState({ storage, autoSeed: false });
      await state.ensureInitialized();

      state.catalog = [makePhoto("idle-1")];
      state.persist();
      state.catalog.push(makePhoto("idle-2"));
      state.persist();

      // Not written synchronously during rapid swipes
      expect(setItemSpy).not.toHaveBeenCalled();

      // After 350ms debounce, hands off to requestIdleCallback instead of blocking main thread immediately
      vi.advanceTimersByTime(360);
      expect(ricMock).toHaveBeenCalledTimes(1);
      expect(setItemSpy).not.toHaveBeenCalled();

      // Direct flushCatalogPersistNow() cancels idle callback and persists synchronously immediately
      state.flushCatalogPersistNow();
      expect(cicMock).toHaveBeenCalledTimes(1);
      expect(setItemSpy).toHaveBeenCalledTimes(1);
      expect(JSON.parse(storage.getItem("darkknight_catalog_v1") ?? "[]")).toHaveLength(2);
    } finally {
      delete (window as unknown as Record<string, unknown>).requestIdleCallback;
      delete (window as unknown as Record<string, unknown>).cancelIdleCallback;
    }
  });

  it("coalesces triageAutoEnhance handled-set localStorage persistence via requestIdleCallback and supports immediate flush", () => {
    vi.useFakeTimers();
    setBrowserUserAgent("Mozilla/5.0 Chrome/128.0.0.0 Safari/537.36");
    resetTriageAutoEnhanceStateForTests();

    const idleCallbacks: Array<() => void> = [];
    const ricMock = vi.fn((cb: () => void) => {
      idleCallbacks.push(cb);
      return idleCallbacks.length;
    });
    const cicMock = vi.fn();
    (window as unknown as Record<string, unknown>).requestIdleCallback = ricMock;
    (window as unknown as Record<string, unknown>).cancelIdleCallback = cicMock;

    try {
      markAutoEnhanceHandled("photo-a");
      markAutoEnhanceHandled("photo-b");
      expect(localStorage.getItem("dk_triage_auto_enhanced_v1")).toBeNull();

      vi.advanceTimersByTime(260);
      expect(ricMock).toHaveBeenCalledTimes(1);
      expect(localStorage.getItem("dk_triage_auto_enhanced_v1")).toBeNull();

      // Running the idle callback flushes both coalesced IDs in one write
      idleCallbacks.shift()!();
      const stored = JSON.parse(localStorage.getItem("dk_triage_auto_enhanced_v1") ?? "[]");
      expect(stored).toContain("photo-a");
      expect(stored).toContain("photo-b");

      // And flushHandledSetNow() writes synchronously without waiting for idle
      markAutoEnhanceHandled("photo-c");
      flushHandledSetNow();
      const stored2 = JSON.parse(localStorage.getItem("dk_triage_auto_enhanced_v1") ?? "[]");
      expect(stored2).toContain("photo-c");
    } finally {
      delete (window as unknown as Record<string, unknown>).requestIdleCallback;
      delete (window as unknown as Record<string, unknown>).cancelIdleCallback;
    }
  });
});

describe("v0.78.3 S3-4d: pipelineClean.css mobile compositor paint relief", () => {
  it("removes backdrop-filter on .outbox-status-pill, adds content-visibility on .outbox-card, and strips coarse-pointer HUD blur", async () => {
    const fsMod = (await import(/* @vite-ignore */ ("node:" + "fs"))) as {
      readFileSync(p: string, enc: "utf8"): string;
    };
    const pathMod = (await import(/* @vite-ignore */ ("node:" + "path"))) as {
      dirname(p: string): string;
      resolve(...parts: string[]): string;
    };
    const urlMod = (await import(/* @vite-ignore */ ("node:" + "url"))) as {
      fileURLToPath(url: string): string;
    };
    const curDir = pathMod.dirname(urlMod.fileURLToPath(import.meta.url));
    const css = fsMod.readFileSync(
      pathMod.resolve(curDir, "../../styles/pipelineClean.css"),
      "utf8"
    );

    const outboxCardMatch = css.match(/\.outbox-card\s*\{[^}]+\}/);
    expect(outboxCardMatch?.[0]).toContain("content-visibility: auto");
    expect(outboxCardMatch?.[0]).toContain("contain-intrinsic-size: 220px 210px");

    const outboxPillMatch = css.match(/\.outbox-status-pill\s*\{[^}]+\}/);
    expect(outboxPillMatch?.[0]).not.toContain("backdrop-filter");
    expect(outboxPillMatch?.[0]).toContain("rgba(10, 12, 16, 0.86)");

    const coarseBlockMatch = css.match(/@media\s*\(pointer:\s*coarse\)\s*\{[\s\S]*?\}\s*\}/);
    expect(coarseBlockMatch?.[0]).toContain(".deck-counter-pill");
    expect(coarseBlockMatch?.[0]).toContain(".deck-trash-pill");
    expect(coarseBlockMatch?.[0]).toContain(".deck-undo-pill");
    expect(coarseBlockMatch?.[0]).toContain(".inbox-zoom-pill");
    expect(coarseBlockMatch?.[0]).toContain("backdrop-filter: none");
    expect(coarseBlockMatch?.[0]).toContain("rgba(12, 14, 18, 0.88)");
  });
});
