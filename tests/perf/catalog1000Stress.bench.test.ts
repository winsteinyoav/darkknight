import { describe, expect, it } from "vitest";
import { performance } from "node:perf_hooks";
import { createBrowserBackend } from "../../src/services/backend";
import { createMediaCache } from "../../src/services/mediaCache";
import { computeGridVirtualWindow } from "../../src/components/LibraryGrid";
import { computeFilmstripVirtualWindow } from "../../src/components/Filmstrip";
import {
  ColorLabel,
  Flag,
  ImageDataResponse,
  PhotoRecord,
  createDefaultEditSettings,
} from "../../src/types/darkknight";

class MemoryStorage implements Storage {
  private readonly map = new Map<string, string>();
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

const CATALOG_SIZE = 1000;
const SCROLL_SWEEPS = 50;

const CAMERA_PROFILES = [
  {
    ext: "CR3",
    format: "cr3",
    make: "Canon",
    model: "Canon EOS R50",
    lens: "RF-S18-45mm F4.5-6.3 IS STM",
    width: 6000,
    height: 4000,
    fileSize: 28_400_000,
  },
  {
    ext: "DNG",
    format: "dng",
    make: "Leica",
    model: "LEICA Q3",
    lens: "Summilux 28mm f/1.7 ASPH.",
    width: 9520,
    height: 6336,
    fileSize: 64_200_000,
  },
  {
    ext: "JPG",
    format: "jpeg",
    make: "Sony",
    model: "ILCE-7M4",
    lens: "FE 35mm F1.4 GM",
    width: 7008,
    height: 4672,
    fileSize: 8_900_000,
  },
] as const;

const KEYWORD_POOL = [
  "landscape",
  "golden-hour",
  "night-sky",
  "portrait",
  "architecture",
  "raw-studio",
  "street",
  "monochrome",
] as const;

function createSynthetic1000Catalog(count = CATALOG_SIZE): PhotoRecord[] {
  const flags: readonly Flag[] = ["none", "pick", "reject"];
  const colors: readonly ColorLabel[] = [
    "none",
    "red",
    "yellow",
    "green",
    "blue",
    "purple",
  ];
  const photos: PhotoRecord[] = [];

  for (let i = 0; i < count; i++) {
    const cam = CAMERA_PROFILES[i % CAMERA_PROFILES.length];
    const month = String((i % 12) + 1).padStart(2, "0");
    const day = String((i % 28) + 1).padStart(2, "0");
    const hour = String(i % 24).padStart(2, "0");
    const min = String(i % 60).padStart(2, "0");
    const sec = String((i * 7) % 60).padStart(2, "0");

    const edits = createDefaultEditSettings();
    if (i % 4 === 0) {
      edits.exposure = Number((((i % 9) - 4) * 0.25).toFixed(2));
      edits.contrast = ((i % 7) - 3) * 10;
    }

    const kwPrimary = KEYWORD_POOL[i % KEYWORD_POOL.length];
    const kwSecondary = KEYWORD_POOL[(i * 3 + 1) % KEYWORD_POOL.length];
    const keywords =
      kwPrimary === kwSecondary ? [kwPrimary] : [kwPrimary, kwSecondary];

    const sceneTag =
      i % 5 === 0
        ? "Golden_Alps"
        : i % 3 === 0
          ? "Night_Shibuya"
          : "Studio_Frame";

    photos.push({
      id: `stress-1k-${String(i).padStart(4, "0")}`,
      filePath: `/catalog/stress1k/DK_${String(i).padStart(4, "0")}_${sceneTag}.${cam.ext}`,
      fileName: `DK_${String(i).padStart(4, "0")}_${sceneTag}.${cam.ext}`,
      folderPath: "/catalog/stress1k",
      width: cam.width,
      height: cam.height,
      fileSize: cam.fileSize,
      format: cam.format,
      capturedAt: `2026-${month}-${day}T${hour}:${min}:${sec}.000Z`,
      importedAt: "2026-11-30T10:00:00.000Z",
      rating: i % 6, // 0..5 inclusive
      flag: flags[i % flags.length],
      colorLabel: colors[Math.floor(i / 4) % colors.length],
      isVirtualCopy: false,
      parentPhotoId: null,
      copyName: null,
      keywords,
      exif: {
        cameraMake: cam.make,
        cameraModel: cam.model,
        lens: cam.lens,
        iso: [100, 200, 400, 800, 1600, 3200, 6400][i % 7],
        shutterSpeed: ["1/1000", "1/500", "1/250", "1/125", "1/60"][i % 5],
        aperture: [1.4, 2.0, 2.8, 4.0, 5.6, 8.0][i % 6],
        focalLength: [24, 28, 35, 50, 85][i % 5],
      },
      edits,
    });
  }
  return photos;
}

function makeFakeImage(
  photoId: string,
  kind: "thumb" | "preview"
): ImageDataResponse {
  return {
    photoId,
    dataUrl: `data:image/jpeg;base64,${kind}_${photoId}`,
    mimeType: "image/jpeg",
    width: kind === "thumb" ? 320 : 1600,
    height: kind === "thumb" ? 213 : 1067,
  };
}

function median(samples: number[]): number {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

describe("D3 1,000-Photo Catalog Stress & Soak Benchmark (AC-D3.7 / AC-D3.8)", () => {
  const catalog = createSynthetic1000Catalog(CATALOG_SIZE);

  it("bounds virtualized LibraryGrid & Filmstrip to <= 80 mounted cards on initial render and across 50 scroll sweeps", () => {
    expect(catalog).toHaveLength(1000);
    expect(catalog.filter((p) => p.format === "cr3").length).toBeGreaterThan(300);
    expect(catalog.filter((p) => p.format === "dng").length).toBeGreaterThan(300);
    expect(catalog.filter((p) => p.format === "jpeg").length).toBeGreaterThan(300);

    let maxGridCards = 0;
    let maxFilmstripCards = 0;

    const viewports = [
      { width: 1024, height: 680, thumbSize: 160 },
      { width: 1280, height: 800, thumbSize: 190 },
      { width: 1440, height: 900, thumbSize: 120 },
      { width: 1920, height: 1080, thumbSize: 240 },
    ];

    for (const vp of viewports) {
      // Initial render (scrollTop = 0)
      const initialGrid = computeGridVirtualWindow({
        totalPhotos: CATALOG_SIZE,
        containerWidth: vp.width,
        viewportHeight: vp.height,
        scrollTop: 0,
        thumbSize: vp.thumbSize,
      });
      const initialCount = initialGrid.endIndex - initialGrid.startIndex;
      expect(initialGrid.virtualized).toBe(true);
      expect(initialCount).toBeGreaterThan(0);
      expect(initialCount).toBeLessThanOrEqual(80);
      maxGridCards = Math.max(maxGridCards, initialCount);

      const totalRows = Math.ceil(CATALOG_SIZE / initialGrid.cols);
      const maxScrollTop = Math.max(
        0,
        totalRows * initialGrid.rowHeight - vp.height
      );

      // 50 scroll sweeps spanning top (0 px) to bottom
      for (let sweep = 0; sweep < SCROLL_SWEEPS; sweep++) {
        const scrollTop = Math.round(
          (sweep / (SCROLL_SWEEPS - 1)) * maxScrollTop
        );
        const win = computeGridVirtualWindow({
          totalPhotos: CATALOG_SIZE,
          containerWidth: vp.width,
          viewportHeight: vp.height,
          scrollTop,
          thumbSize: vp.thumbSize,
        });
        const rendered = win.endIndex - win.startIndex;
        expect(win.virtualized).toBe(true);
        expect(rendered).toBeGreaterThan(0);
        expect(rendered).toBeLessThanOrEqual(80);
        maxGridCards = Math.max(maxGridCards, rendered);
      }

      // Filmstrip initial + 50 horizontal scroll sweeps
      const maxScrollLeft = Math.max(0, CATALOG_SIZE * 106 - vp.width);
      for (let sweep = 0; sweep < SCROLL_SWEEPS; sweep++) {
        const scrollLeft = Math.round(
          (sweep / (SCROLL_SWEEPS - 1)) * maxScrollLeft
        );
        const filmWin = computeFilmstripVirtualWindow({
          totalPhotos: CATALOG_SIZE,
          viewportWidth: vp.width,
          scrollLeft,
        });
        const filmRendered = filmWin.endIndex - filmWin.startIndex;
        expect(filmWin.virtualized).toBe(true);
        expect(filmRendered).toBeGreaterThan(0);
        expect(filmRendered).toBeLessThanOrEqual(80);
        maxFilmstripCards = Math.max(maxFilmstripCards, filmRendered);
      }
    }

    expect(maxGridCards).toBeLessThanOrEqual(80);
    expect(maxFilmstripCards).toBeLessThanOrEqual(80);
    console.info(
      `[D3 Stress] Virtualized bounds (1,000 photos × 50 sweeps): maxGridCards=${maxGridCards}, maxFilmstripCards=${maxFilmstripCards}`
    );
  });

  it("executes combined filter + search + sort over 1,000 photos in <= 25 ms median", async () => {
    const storage = new MemoryStorage();
    storage.setItem("darkknight_catalog_v1", JSON.stringify(catalog));
    storage.setItem("darkknight_seeded_v1", "true");

    const backend = createBrowserBackend({ storage, autoSeed: false });

    // Warmup load
    const warmup = await backend.listPhotos();
    expect(warmup).toHaveLength(CATALOG_SIZE);

    const unfilteredSamples: number[] = [];
    const combinedSamples: number[] = [];
    const keywordSamples: number[] = [];

    for (let i = 0; i < 15; i++) {
      const t0 = performance.now();
      const all = await backend.listPhotos();
      unfilteredSamples.push(performance.now() - t0);
      expect(all).toHaveLength(CATALOG_SIZE);

      // Combined flag + rating + color + filename search + deterministic rating/date sort
      const t1 = performance.now();
      const matched = await backend.listPhotos({
        flag: "pick",
        minRating: 3,
        colorLabel: "red",
        searchQuery: "alps",
      });
      matched.sort((a, b) => {
        if (b.rating !== a.rating) return b.rating - a.rating;
        return (b.capturedAt ?? "").localeCompare(a.capturedAt ?? "");
      });
      combinedSamples.push(performance.now() - t1);
      expect(matched.length).toBeGreaterThan(0);

      // Keyword + CR3 search
      const t2 = performance.now();
      const kwMatched = await backend.listPhotos({
        keyword: "golden-hour",
        searchQuery: ".cr3",
      });
      keywordSamples.push(performance.now() - t2);
      expect(kwMatched.length).toBeGreaterThan(0);
    }

    const medianUnfiltered = median(unfilteredSamples);
    const medianCombined = median(combinedSamples);
    const medianKeyword = median(keywordSamples);

    expect(medianUnfiltered).toBeLessThanOrEqual(25);
    expect(medianCombined).toBeLessThanOrEqual(25);
    expect(medianKeyword).toBeLessThanOrEqual(25);
    console.info(
      `[D3 Stress] 1,000-photo listPhotos medians: unfiltered=${medianUnfiltered.toFixed(2)}ms, combined+sort=${medianCombined.toFixed(2)}ms, keyword+cr3=${medianKeyword.toFixed(2)}ms`
    );
  });

  it("enforces MediaCache bounded LRU (<= 250 thumbs, <= 8 previews, <= 6 concurrent) across a 50-sweep soak over 1,000 photos with zero leaks", async () => {
    const cache = createMediaCache({
      maxThumbnails: 250,
      maxPreviews: 8,
      maxConcurrentThumbnails: 6,
    });

    let activeThumbs = 0;
    let peakObservedConcurrent = 0;
    let peakThumbCount = 0;
    let peakPreviewCount = 0;

    const thumbFetcher = async (id: string): Promise<ImageDataResponse> => {
      activeThumbs++;
      peakObservedConcurrent = Math.max(peakObservedConcurrent, activeThumbs);
      await new Promise((r) => setTimeout(r, 0));
      activeThumbs--;
      return makeFakeImage(id, "thumb");
    };

    const previewFetcher = async (id: string): Promise<ImageDataResponse> => {
      await new Promise((r) => setTimeout(r, 0));
      return makeFakeImage(id, "preview");
    };

    const totalRows = Math.ceil(CATALOG_SIZE / 6);
    const maxScrollTop = totalRows * 220;
    let previousVisibleIds: string[] = [];

    for (let sweep = 0; sweep < SCROLL_SWEEPS; sweep++) {
      const scrollTop = Math.round(
        (sweep / (SCROLL_SWEEPS - 1)) * maxScrollTop
      );
      const win = computeGridVirtualWindow({
        totalPhotos: CATALOG_SIZE,
        containerWidth: 1280,
        viewportHeight: 800,
        scrollTop,
        thumbSize: 190,
      });

      const currentSlice = catalog.slice(win.startIndex, win.endIndex);
      const currentSet = new Set(currentSlice.map((p) => p.id));

      // Cancel queued thumbnails that scrolled out of viewport (mirrors LibraryGrid)
      for (const oldId of previousVisibleIds) {
        if (!currentSet.has(oldId)) {
          cache.cancelQueuedThumbnail(oldId);
        }
      }

      // Request all thumbnails in current virtual window
      const thumbPromises = currentSlice.map((p) =>
        cache.requestThumbnail(p.id, thumbFetcher)
      );

      // Simulate active photo preview + +/-1 adjacent idle prefetch
      const centerIdx = Math.min(
        CATALOG_SIZE - 1,
        Math.floor((win.startIndex + win.endIndex) / 2)
      );
      const previewIds = [
        catalog[centerIdx].id,
        catalog[Math.min(CATALOG_SIZE - 1, centerIdx + 1)].id,
        catalog[Math.max(0, centerIdx - 1)].id,
      ];
      const previewPromises = previewIds.map((id) =>
        cache.requestPreview(id, previewFetcher)
      );

      await Promise.all([...thumbPromises, ...previewPromises]);

      const stats = cache.getStats();
      peakThumbCount = Math.max(peakThumbCount, stats.thumbnailCount);
      peakPreviewCount = Math.max(peakPreviewCount, stats.previewCount);

      expect(stats.thumbnailCount).toBeLessThanOrEqual(250);
      expect(stats.previewCount).toBeLessThanOrEqual(8);
      expect(stats.peakConcurrentThumbnails).toBeLessThanOrEqual(6);

      previousVisibleIds = currentSlice.map((p) => p.id);
    }

    expect(peakThumbCount).toBeLessThanOrEqual(250);
    expect(peakPreviewCount).toBeLessThanOrEqual(8);
    expect(peakObservedConcurrent).toBeLessThanOrEqual(6);
    expect(cache.getStats().peakConcurrentThumbnails).toBeLessThanOrEqual(6);
    expect(Object.keys(cache.getThumbnailRecord()).length).toBeLessThanOrEqual(
      250
    );
    expect(Object.keys(cache.getPreviewRecord()).length).toBeLessThanOrEqual(8);

    // Delete/evict 100 photos and verify zero leaked entries remain
    const evictedIds = catalog.slice(900, 1000).map((p) => p.id);
    for (const id of evictedIds) {
      cache.evict(id);
    }
    for (const id of evictedIds) {
      expect(cache.getThumbnail(id)).toBeUndefined();
      expect(cache.getPreview(id)).toBeUndefined();
    }

    const finalStats = cache.getStats();
    expect(finalStats.activeThumbnailFetches).toBe(0);
    expect(finalStats.queuedThumbnailFetches).toBe(0);
    expect(finalStats.activePreviewFetches).toBe(0);
    expect(finalStats.thumbnailCount).toBeLessThanOrEqual(250);
    expect(finalStats.previewCount).toBeLessThanOrEqual(8);

    console.info(
      `[D3 Stress] MediaCache 50-sweep soak: peakThumbs=${peakThumbCount}/250, peakPreviews=${peakPreviewCount}/8, peakConcurrent=${peakObservedConcurrent}/6`
    );
  });
});
