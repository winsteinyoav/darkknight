import { describe, expect, it } from "vitest";
import { performance } from "node:perf_hooks";
import { createBrowserBackend } from "../../src/services/backend";
import { createMediaCache } from "../../src/services/mediaCache";
import {
  getCurrentHistogram,
  getCurrentSourceHistogram,
  publishHistogram,
  publishSourceHistogram,
  resetHistogramChannel,
  subscribeHistogram,
} from "../../src/store/histogramChannel";
import {
  isQuotaExceededError,
  onStorageCorruptionRecovered,
  onStorageQuotaExceeded,
  safeWriteJson,
} from "../../src/store/storageGuard";
import { computeGridVirtualWindow } from "../../src/components/LibraryGrid";
import { computeFilmstripVirtualWindow } from "../../src/components/Filmstrip";
import { HistogramData } from "../../src/engine/colorPipeline";
import {
  ColorLabel,
  Flag,
  ImageDataResponse,
  PhotoRecord,
  createDefaultEditSettings,
} from "../../src/types/darkknight";

class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  public quotaLimitBytes: number | null = null;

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
    if (this.quotaLimitBytes !== null && value.length > this.quotaLimitBytes) {
      const err = new Error("Storage quota exceeded");
      err.name = "QuotaExceededError";
      throw err;
    }
    this.map.set(key, value);
  }
}

function createSyntheticPhotos(count: number): PhotoRecord[] {
  const flags: Flag[] = ["none", "pick", "reject"];
  const colors: ColorLabel[] = ["none", "red", "yellow", "green", "blue", "purple"];
  const list: PhotoRecord[] = [];
  for (let i = 0; i < count; i++) {
    const day = String((i % 28) + 1).padStart(2, "0");
    const hour = String(i % 24).padStart(2, "0");
    const min = String(i % 60).padStart(2, "0");
    list.push({
      id: `bench-photo-${String(i).padStart(4, "0")}`,
      filePath: `/catalog/shoot/DK_${String(i).padStart(4, "0")}.jpg`,
      fileName:
        i % 5 === 0
          ? `DK_${String(i).padStart(4, "0")}_Golden_Sunset.jpg`
          : `DK_${String(i).padStart(4, "0")}_Studio_Frame.jpg`,
      folderPath: "/catalog/shoot",
      width: 4000,
      height: 2667,
      fileSize: 6_500_000,
      format: "jpeg",
      capturedAt: `2026-08-${day}T${hour}:${min}:00.000Z`,
      importedAt: "2026-09-01T12:00:00.000Z",
      rating: (Math.floor(i / 5) % 5) + 1,
      flag: flags[i % flags.length],
      colorLabel: colors[Math.floor(i / 7) % colors.length],
      isVirtualCopy: false,
      parentPhotoId: null,
      copyName: null,
      exif: {
        cameraMake: "Sony",
        cameraModel: "ILCE-7M4",
        lens: "FE 35mm F1.4 GM",
        iso: 100,
        shutterSpeed: "1/250",
        aperture: 2.8,
        focalLength: 35,
      },
      edits: createDefaultEditSettings(),
    });
  }
  return list;
}

function makeFakeImage(photoId: string, kind: "thumb" | "preview"): ImageDataResponse {
  return {
    photoId,
    dataUrl: `data:image/jpeg;base64,${kind}_${photoId}`,
    mimeType: "image/jpeg",
    width: kind === "thumb" ? 320 : 1600,
    height: kind === "thumb" ? 213 : 1067,
  };
}

function makeMockHistogram(peakBin: number): HistogramData {
  const r = new Uint32Array(256);
  const g = new Uint32Array(256);
  const b = new Uint32Array(256);
  const luma = new Uint32Array(256);
  r[peakBin] = 1000;
  g[peakBin] = 900;
  b[peakBin] = 800;
  luma[peakBin] = 950;
  return {
    r,
    g,
    b,
    luma,
    maxCount: 1000,
    pixelCount: 1000,
    hasShadowClipping: peakBin === 0,
    hasHighlightClipping: peakBin === 255,
  };
}

describe("S4.5 Library, Cache, Storage & Histogram Performance Benchmarks", () => {
  it("filters 500-photo catalog in < 20 ms across unfiltered and combined queries", async () => {
    const storage = new MemoryStorage();
    const synthetic = createSyntheticPhotos(500);
    storage.setItem("darkknight_catalog_v1", JSON.stringify(synthetic));
    storage.setItem("darkknight_seeded_v1", "true");

    const backend = createBrowserBackend({ storage, autoSeed: false });
    // Warmup initialization
    const initial = await backend.listPhotos();
    expect(initial.length).toBe(500);

    const unfilteredSamples: number[] = [];
    const filteredSamples: number[] = [];

    for (let i = 0; i < 15; i++) {
      const t0 = performance.now();
      const all = await backend.listPhotos();
      unfilteredSamples.push(performance.now() - t0);
      expect(all.length).toBe(500);

      const t1 = performance.now();
      const matched = await backend.listPhotos({
        flag: "pick",
        minRating: 3,
        colorLabel: "red",
        searchQuery: "sunset",
      });
      filteredSamples.push(performance.now() - t1);
      expect(matched.length).toBeGreaterThan(0);
    }

    unfilteredSamples.sort((a, b) => a - b);
    filteredSamples.sort((a, b) => a - b);
    const medianUnfiltered = unfilteredSamples[Math.floor(unfilteredSamples.length / 2)];
    const medianFiltered = filteredSamples[Math.floor(filteredSamples.length / 2)];

    expect(medianUnfiltered).toBeLessThan(20);
    expect(medianFiltered).toBeLessThan(20);
  });

  it("bounds virtualized LibraryGrid & Filmstrip windows to <= 80 DOM cards for 500 and 2,000 photos", () => {
    for (const totalPhotos of [500, 1000, 2000]) {
      for (const thumbSize of [120, 190, 260]) {
        for (const scrollTop of [0, 1500, 8000, 50000]) {
          const win = computeGridVirtualWindow({
            totalPhotos,
            containerWidth: 1280,
            viewportHeight: 800,
            scrollTop,
            thumbSize,
          });
          const rendered = win.endIndex - win.startIndex;
          expect(win.virtualized).toBe(true);
          expect(rendered).toBeGreaterThan(0);
          expect(rendered).toBeLessThanOrEqual(80);
        }
      }

      const filmWin = computeFilmstripVirtualWindow({
        totalPhotos,
        viewportWidth: 1440,
        scrollLeft: 4000,
      });
      expect(filmWin.virtualized).toBe(true);
      expect(filmWin.endIndex - filmWin.startIndex).toBeLessThanOrEqual(30);
    }

    // Small galleries (<= 60 photos) render directly without virtualization
    const smallWin = computeGridVirtualWindow({
      totalPhotos: 6,
      containerWidth: 1280,
      viewportHeight: 800,
      scrollTop: 0,
      thumbSize: 190,
    });
    expect(smallWin.virtualized).toBe(false);
    expect(smallWin.startIndex).toBe(0);
    expect(smallWin.endIndex).toBe(6);
  });

  it("enforces MediaCache LRU bounds (<= 250 thumbs, <= 8 previews), <= 6 concurrent fetches, and deduplication", async () => {
    const cache = createMediaCache({
      maxThumbnails: 250,
      maxPreviews: 8,
      maxConcurrentThumbnails: 6,
    });

    // 1. Concurrency cap & in-flight deduplication across 60 simultaneous thumbnail requests
    let fetchCalls = 0;
    let inFlight = 0;
    let maxObservedConcurrent = 0;

    const fetcher = async (id: string): Promise<ImageDataResponse> => {
      fetchCalls++;
      inFlight++;
      maxObservedConcurrent = Math.max(maxObservedConcurrent, inFlight);
      await new Promise((r) => setTimeout(r, 2));
      inFlight--;
      return makeFakeImage(id, "thumb");
    };

    const promises: Promise<ImageDataResponse | null>[] = [];
    for (let i = 0; i < 40; i++) {
      // Request each ID twice concurrently to verify in-flight deduplication
      promises.push(cache.requestThumbnail(`p-${i}`, fetcher));
      promises.push(cache.requestThumbnail(`p-${i}`, fetcher));
    }
    await Promise.all(promises);

    expect(fetchCalls).toBe(40);
    expect(maxObservedConcurrent).toBeLessThanOrEqual(6);
    expect(cache.getStats().peakConcurrentThumbnails).toBeLessThanOrEqual(6);

    // 2. Bounded thumbnail LRU eviction: load 320 thumbnails -> never exceeds 250
    for (let i = 0; i < 320; i++) {
      cache.setThumbnail(`lru-thumb-${i}`, makeFakeImage(`lru-thumb-${i}`, "thumb"));
      expect(cache.getStats().thumbnailCount).toBeLessThanOrEqual(250);
    }
    expect(cache.getStats().thumbnailCount).toBe(250);
    expect(cache.getThumbnail("lru-thumb-0")).toBeUndefined();
    expect(cache.getThumbnail("lru-thumb-319")).toBeDefined();

    // 3. Bounded preview LRU eviction: load 20 previews -> never exceeds 8
    for (let i = 0; i < 20; i++) {
      await cache.requestPreview(`prev-${i}`, async (id) =>
        makeFakeImage(id, "preview")
      );
      expect(cache.getStats().previewCount).toBeLessThanOrEqual(8);
    }
    expect(cache.getStats().previewCount).toBe(8);
    expect(cache.getPreview("prev-0")).toBeUndefined();
    expect(cache.getPreview("prev-19")).toBeDefined();

    // 4. Explicit eviction removes both thumbnail & preview
    cache.setThumbnail("prev-19", makeFakeImage("prev-19", "thumb"));
    cache.evict("prev-19");
    expect(cache.getThumbnail("prev-19")).toBeUndefined();
    expect(cache.getPreview("prev-19")).toBeUndefined();
  });

  it("self-heals corrupt localStorage JSON cleanly and reports QuotaExceededError without crashing", async () => {
    const storage = new MemoryStorage();
    storage.setItem("darkknight_catalog_v1", "{corrupt truncated json[[");
    storage.setItem("darkknight_seeded_v1", "true");
    storage.setItem("darkknight_presets_v1", "not-valid-json");
    storage.setItem("darkknight_collections_v1", JSON.stringify({ wrong: "shape" }));

    const recoveredKeys: string[] = [];
    const unsubCorrupt = onStorageCorruptionRecovered((info) => {
      recoveredKeys.push(info.key);
    });

    try {
      const backend = createBrowserBackend({ storage, autoSeed: true });
      const photos = await backend.listPhotos();

      // Auto-healed back to clean 6-photo Demo Gallery with zero uncaught throw!
      expect(photos.length).toBe(6);
      expect(recoveredKeys).toContain("darkknight_catalog_v1");
      expect(recoveredKeys).toContain("darkknight_presets_v1");
      expect(recoveredKeys).toContain("darkknight_collections_v1");

      // Stored catalog key is now valid JSON again
      const healedRaw = storage.getItem("darkknight_catalog_v1");
      expect(healedRaw).not.toBeNull();
      expect(Array.isArray(JSON.parse(healedRaw!))).toBe(true);
    } finally {
      unsubCorrupt();
    }

    // QuotaExceededError handling: non-crashing + triggers callback & global listener
    const quotaStorage = new MemoryStorage();
    quotaStorage.quotaLimitBytes = 64;

    let globalQuotaHits = 0;
    let localQuotaHits = 0;
    const unsubQuota = onStorageQuotaExceeded((info) => {
      globalQuotaHits++;
      expect(isQuotaExceededError(info.error)).toBe(true);
    });

    try {
      const res = safeWriteJson(
        quotaStorage,
        "darkknight_catalog_v1",
        { huge: "x".repeat(500) },
        {
          onQuotaExceeded: () => {
            localQuotaHits++;
          },
        }
      );
      expect(res.ok).toBe(false);
      expect(res.quotaExceeded).toBe(true);
      expect(localQuotaHits).toBe(1);
      expect(globalQuotaHits).toBe(1);
    } finally {
      unsubQuota();
    }
  });

  it("publishes high-frequency histogram ticks through histogramChannel with O(1) notification isolation", () => {
    resetHistogramChannel();
    let notifications = 0;
    const unsub = subscribeHistogram(() => {
      notifications++;
    });

    try {
      const t0 = performance.now();
      for (let i = 0; i < 1000; i++) {
        publishHistogram(makeMockHistogram(i % 256));
      }
      const elapsedMs = performance.now() - t0;

      expect(notifications).toBe(1000);
      expect(getCurrentHistogram()?.pixelCount).toBe(1000);
      expect(elapsedMs).toBeLessThan(50);

      // Source histogram updates independently without triggering live histogram listeners
      const beforeSource = notifications;
      publishSourceHistogram(makeMockHistogram(128));
      expect(notifications).toBe(beforeSource);
      expect(getCurrentSourceHistogram()?.pixelCount).toBe(1000);
    } finally {
      unsub();
      resetHistogramChannel();
    }
  });
});
