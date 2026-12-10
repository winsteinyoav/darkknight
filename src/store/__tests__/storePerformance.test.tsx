import React, { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  DarkKnightProvider,
  useCatalog,
  useDarkKnight,
  useDevelop,
  useUi,
  useViewport,
} from "../useDarkKnightStore";
import { resetHistogramChannel } from "../histogramChannel";
import { Histogram } from "../../components/Histogram";
import { DevelopPanel } from "../../components/DevelopPanel";
import { DetailLoupePreview } from "../../components/DetailLoupePreview";
import { LibraryGrid } from "../../components/LibraryGrid";
import { Filmstrip } from "../../components/Filmstrip";
import { LeftPanel } from "../../components/LeftPanel";
import { Toast } from "../../components/Toast";
import { TopBar } from "../../components/TopBar";
import { FilterBar } from "../../components/FilterBar";
import { ErrorBoundary } from "../../components/ErrorBoundary";
import { LibraryLoupe } from "../../components/LibraryLoupe";
import { BatchExportModal } from "../../components/BatchExportModal";
import * as webglRenderer from "../../engine/webglRenderer";
import {
  computeHiDpiBackingSize,
  computeHiDpiUploadMaxDim,
  computePhysicalCanvasSize,
  computeTrue1to1CssSize,
  getEffectiveDpr,
} from "../../engine/hidpi";
import {
  SPATIAL_DISPLAY_PASS_FRAGMENT_SHADER_SOURCE,
  buildSpatialDisplayPassFragmentShaderSource,
} from "../../engine/shaders/spatialDisplayPass.frag";
import { BackendService, createBrowserBackend } from "../../services/backend";
import { createMediaCache, mediaCache } from "../../services/mediaCache";
import { HistogramData } from "../../engine/colorPipeline";
import {
  ImageDataResponse,
  ListPhotosFilter,
  PhotoRecord,
  createDefaultEditSettings,
  createDefaultMaskLayer,
} from "../../types/darkknight";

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
      const err = new Error("QuotaExceededError: storage full");
      err.name = "QuotaExceededError";
      throw err;
    }
    this.map.set(key, value);
  }
}

function makeHistogram(peakBin: number, clipHigh = false): HistogramData {
  const r = new Uint32Array(256);
  const g = new Uint32Array(256);
  const b = new Uint32Array(256);
  const luma = new Uint32Array(256);
  r[peakBin] = 500;
  g[peakBin] = 500;
  b[peakBin] = 500;
  luma[peakBin] = 500;
  return {
    r,
    g,
    b,
    luma,
    maxCount: 500,
    pixelCount: 500,
    hasShadowClipping: peakBin === 0,
    hasHighlightClipping: clipHigh || peakBin === 255,
  };
}

function makeSyntheticPhotos(count: number): PhotoRecord[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `photo-${String(i).padStart(4, "0")}`,
    filePath: `/photos/IMG_${i}.jpg`,
    fileName: `IMG_${String(i).padStart(4, "0")}.jpg`,
    folderPath: "/photos",
    width: 1200,
    height: 800,
    fileSize: 2_000_000,
    format: "jpeg",
    capturedAt: `2026-09-${String((i % 28) + 1).padStart(2, "0")}T12:00:00.000Z`,
    importedAt: "2026-09-30T12:00:00.000Z",
    rating: i % 6,
    flag: "none",
    colorLabel: "none",
    isVirtualCopy: false,
    parentPhotoId: null,
    copyName: null,
    exif: {
      cameraMake: "Sony",
      cameraModel: "A7IV",
      lens: "35mm",
      iso: 100,
      shutterSpeed: "1/200",
      aperture: 2.8,
      focalLength: 35,
    },
    edits: createDefaultEditSettings(),
  }));
}

function createFastMockBackend(photos: PhotoRecord[]): BackendService {
  const storage = new MemoryStorage();
  storage.setItem("darkknight_catalog_v1", JSON.stringify(photos));
  storage.setItem("darkknight_seeded_v1", "true");
  const base = createBrowserBackend({ storage, autoSeed: false });
  return {
    ...base,
    async getPhotoThumbnail(photoId: string): Promise<ImageDataResponse> {
      return {
        photoId,
        dataUrl: `data:image/gif;base64,R0lGODlhAQABAAAAACw=`,
        mimeType: "image/gif",
        width: 320,
        height: 213,
      };
    },
    async getPhotoPreview(photoId: string): Promise<ImageDataResponse> {
      return {
        photoId,
        dataUrl: `data:image/gif;base64,R0lGODlhAQABAAAAACw=`,
        mimeType: "image/gif",
        width: 1200,
        height: 800,
      };
    },
  };
}

describe("S4.5 Store Performance, Histogram Isolation, Virtualization & Storage Resilience", () => {
  beforeEach(() => {
    mediaCache.clear();
    resetHistogramChannel();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  });

  afterEach(() => {
    cleanup();
    mediaCache.clear();
    resetHistogramChannel();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("isolates setHistogram updates via histogramChannel with 0 re-renders in sibling consumers", async () => {
    const backend = createFastMockBackend(makeSyntheticPhotos(6));
    let siblingRenderCount = 0;
    let publishFn: ((d: HistogramData | null) => void) | null = null;

    const SiblingWorkspaceProbe: React.FC = () => {
      const { isLoading, photos, setHistogram } = useDarkKnight();
      siblingRenderCount++;
      publishFn = setHistogram;
      return (
        <div
          data-testid="sibling-count"
          data-loading={isLoading ? "true" : "false"}
        >
          {photos.length}
        </div>
      );
    };

    render(
      <DarkKnightProvider backend={backend}>
        <SiblingWorkspaceProbe />
        <Histogram />
      </DarkKnightProvider>
    );

    await waitFor(() => {
      const el = screen.getByTestId("sibling-count");
      expect(el.textContent).toBe("6");
      expect(el.getAttribute("data-loading")).toBe("false");
    });

    // Flush any remaining initial boot microtasks (e.g. refreshSnapshots)
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const rendersBeforeScrub = siblingRenderCount;
    expect(publishFn).not.toBeNull();

    // Simulate 25 rapid slider histogram readbacks
    act(() => {
      for (let i = 1; i <= 25; i++) {
        publishFn!(makeHistogram(i * 10, i === 25));
      }
    });

    // ZERO re-renders in DarkKnightProvider / sibling consumers!
    expect(siblingRenderCount).toBe(rendersBeforeScrub);

    // Histogram component itself received the live highlight clipping state!
    expect(
      screen.getByTestId("btn-clip-highlights").getAttribute("data-clipped")
    ).toBe("true");
  });

  it("virtualizes 500-photo LibraryGrid & Filmstrip to <= 80 mounted DOM cards while rendering small galleries directly", async () => {
    const backend500 = createFastMockBackend(makeSyntheticPhotos(500));

    render(
      <DarkKnightProvider backend={backend500}>
        <LibraryGrid />
        <Filmstrip />
      </DarkKnightProvider>
    );

    await waitFor(() => {
      const grid = screen.getByTestId("library-grid");
      expect(grid.getAttribute("data-total-photos")).toBe("500");
    });

    const grid = screen.getByTestId("library-grid");
    const renderedCards = Number(grid.getAttribute("data-rendered-cards"));
    expect(renderedCards).toBeGreaterThan(0);
    expect(renderedCards).toBeLessThanOrEqual(80);
    expect(grid.getAttribute("data-virtualized")).toBe("true");

    const domCards = document.querySelectorAll('[data-testid^="photo-card-"]');
    expect(domCards.length).toBe(renderedCards);
    expect(domCards.length).toBeLessThanOrEqual(80);

    // Filmstrip also virtualizes cleanly
    const filmstrip = screen.getByTestId("filmstrip");
    expect(filmstrip.getAttribute("data-total-photos")).toBe("500");
    const renderedFilmstrip = Number(
      filmstrip.getAttribute("data-rendered-items")
    );
    expect(renderedFilmstrip).toBeGreaterThan(0);
    expect(renderedFilmstrip).toBeLessThanOrEqual(40);

    // Scrolling updates the mounted card slice cleanly
    const scrollContainer = grid.parentElement as HTMLDivElement;
    fireEvent.scroll(scrollContainer, { target: { scrollTop: 5000 } });
    await waitFor(() => {
      const afterCards = document.querySelectorAll('[data-testid^="photo-card-"]');
      expect(afterCards.length).toBeGreaterThan(0);
      expect(afterCards.length).toBeLessThanOrEqual(80);
      expect(
        document.querySelector('[data-testid="photo-card-photo-0000"]')
      ).toBeNull();
    });

    cleanup();

    // Small 6-photo gallery renders directly with 0 virtualization wrappers
    const backend6 = createFastMockBackend(makeSyntheticPhotos(6));
    render(
      <DarkKnightProvider backend={backend6}>
        <LibraryGrid />
      </DarkKnightProvider>
    );

    await waitFor(() => {
      const smallGrid = screen.getByTestId("library-grid");
      expect(smallGrid.getAttribute("data-total-photos")).toBe("6");
      expect(smallGrid.getAttribute("data-rendered-cards")).toBe("6");
      expect(smallGrid.getAttribute("data-virtualized")).toBe("false");
    });
  });

  it("debounces searchQuery filtering (150ms) and drops stale out-of-order async listPhotos responses", async () => {
    const photos = makeSyntheticPhotos(10);
    const base = createFastMockBackend(photos);

    const resolvers: Array<{
      query: string;
      resolve: (rows: PhotoRecord[]) => void;
    }> = [];
    let filteredCalls = 0;

    const raceBackend: BackendService = {
      ...base,
      async listPhotos(filter?: ListPhotosFilter): Promise<PhotoRecord[]> {
        if (!filter || !filter.searchQuery) {
          return photos;
        }
        filteredCalls++;
        const q = filter.searchQuery;
        return new Promise<PhotoRecord[]>((resolve) => {
          resolvers.push({ query: q, resolve });
        });
      },
    };

    let setFiltersRef: ((patch: Partial<ListPhotosFilter>) => void) | null = null;
    const Probe: React.FC = () => {
      const { photos: visible, setFilters } = useDarkKnight();
      setFiltersRef = setFilters;
      return (
        <div data-testid="visible-ids">
          {visible.map((p) => p.id).join(",")}
        </div>
      );
    };

    render(
      <DarkKnightProvider backend={raceBackend}>
        <Probe />
      </DarkKnightProvider>
    );

    await waitFor(() => {
      expect(screen.getByTestId("visible-ids").textContent).toContain("photo-0000");
    });

    vi.useFakeTimers();

    // Rapid typing inside 150ms collapses to a single debounced backend call
    act(() => {
      setFiltersRef!({ searchQuery: "0" });
      setFiltersRef!({ searchQuery: "00" });
      setFiltersRef!({ searchQuery: "0001" });
    });
    expect(filteredCalls).toBe(0);

    await act(async () => {
      vi.advanceTimersByTime(160);
    });
    expect(filteredCalls).toBe(1);
    expect(resolvers[0].query).toBe("0001");

    // Fire a second newer query before the first resolves
    act(() => {
      setFiltersRef!({ searchQuery: "0009" });
    });
    await act(async () => {
      vi.advanceTimersByTime(160);
    });
    expect(filteredCalls).toBe(2);
    expect(resolvers[1].query).toBe("0009");

    // Resolve the NEWER query first, then the STALE older query second
    await act(async () => {
      resolvers[1].resolve([photos[9]]);
      await Promise.resolve();
    });
    expect(screen.getByTestId("visible-ids").textContent).toBe("photo-0009");

    await act(async () => {
      resolvers[0].resolve([photos[1]]);
      await Promise.resolve();
    });
    // Stale response MUST be ignored — photo-0009 stays active!
    expect(screen.getByTestId("visible-ids").textContent).toBe("photo-0009");
  });

  it("surfaces a non-blocking Toast when localStorage throws QuotaExceededError", async () => {
    const storage = new MemoryStorage();
    const backend = createBrowserBackend({ storage, autoSeed: true });
    await backend.listPhotos();

    // Trigger quota failure on next write
    storage.quotaLimitBytes = 10;

    let setRatingRef: ((r: number) => Promise<void>) | null = null;
    const QuotaProbe: React.FC = () => {
      const { toast, setRating } = useDarkKnight();
      useEffect(() => {
        setRatingRef = (r) => setRating(r);
      }, [setRating]);
      return <div data-testid="toast-msg">{toast?.message ?? ""}</div>;
    };

    render(
      <DarkKnightProvider backend={backend}>
        <QuotaProbe />
      </DarkKnightProvider>
    );

    await waitFor(() => {
      expect(setRatingRef).not.toBeNull();
    });

    await act(async () => {
      await setRatingRef!(5);
    });

    await waitFor(() => {
      expect(screen.getByTestId("toast-msg").textContent).toMatch(/quota/i);
    });
  });

  it("cancels queued thumbnails cleanly when cards unmount before fetch starts", async () => {
    const cache = createMediaCache({
      maxThumbnails: 50,
      maxPreviews: 8,
      maxConcurrentThumbnails: 1,
    });

    let releaseFirst!: () => void;
    const started: string[] = [];

    const fetcher = async (id: string): Promise<ImageDataResponse> => {
      started.push(id);
      if (id === "first") {
        await new Promise<void>((r) => {
          releaseFirst = r;
        });
      }
      return {
        photoId: id,
        dataUrl: `data:${id}`,
        mimeType: "image/jpeg",
        width: 100,
        height: 100,
      };
    };

    const p1 = cache.requestThumbnail("first", fetcher);
    const p2 = cache.requestThumbnail("scrolled-past", fetcher);
    const p3 = cache.requestThumbnail("visible", fetcher);

    // Cancel the scrolled-past item while still queued
    expect(cache.cancelQueuedThumbnail("scrolled-past")).toBe(true);
    expect(await p2).toBeNull();

    releaseFirst();
    await Promise.all([p1, p3]);

    expect(started).toEqual(["first", "visible"]);
  });

  it("triggers 0 re-renders in Catalog, Ui, Viewport consumers & TopBar during rapid Develop slider scrubs (ARCH-013)", async () => {
    const backend = createFastMockBackend(makeSyntheticPhotos(6));
    let catalogRenders = 0;
    let uiRenders = 0;
    let viewportRenders = 0;
    let developRenders = 0;
    let topBarRenders = 0;
    let setEditValueFn: ((key: "exposure", val: number) => void) | null = null;
    let commitSliderFn: (() => void) | null = null;

    const CatalogProbe: React.FC = () => {
      const { isLoading, photos } = useCatalog();
      catalogRenders++;
      return (
        <div
          data-testid="catalog-probe"
          data-loading={isLoading ? "true" : "false"}
        >
          {photos.length}
        </div>
      );
    };

    const UiProbe: React.FC = () => {
      const { activeModule } = useUi();
      uiRenders++;
      return <div data-testid="ui-probe">{activeModule}</div>;
    };

    const ViewportProbe: React.FC = () => {
      const { zoomLevel } = useViewport();
      viewportRenders++;
      return <div data-testid="viewport-probe">{String(zoomLevel)}</div>;
    };

    const TopBarSpy: React.FC = () => {
      topBarRenders++;
      return <TopBar />;
    };

    const DevelopProbe: React.FC = () => {
      const { activeEdits, setEditValue, commitSliderEdit } = useDevelop();
      developRenders++;
      setEditValueFn = (k, v) => setEditValue(k, v);
      commitSliderFn = commitSliderEdit;
      return (
        <div data-testid="develop-exposure">
          {activeEdits?.exposure ?? 0}
        </div>
      );
    };

    render(
      <DarkKnightProvider backend={backend}>
        <CatalogProbe />
        <UiProbe />
        <ViewportProbe />
        <TopBarSpy />
        <DevelopProbe />
      </DarkKnightProvider>
    );

    await waitFor(() => {
      const el = screen.getByTestId("catalog-probe");
      expect(el.textContent).toBe("6");
      expect(el.getAttribute("data-loading")).toBe("false");
    });

    // Settle initial boot microtasks
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const beforeCatalog = catalogRenders;
    const beforeUi = uiRenders;
    const beforeViewport = viewportRenders;
    const beforeTopBar = topBarRenders;
    const beforeDevelop = developRenders;

    // Simulate 25 rapid slider scrub ticks
    act(() => {
      for (let i = 1; i <= 25; i++) {
        setEditValueFn!("exposure", Number((i * 0.1).toFixed(2)));
      }
    });

    // Develop slice updated immediately to the final exposure value
    expect(screen.getByTestId("develop-exposure").textContent).toBe("2.5");
    expect(developRenders).toBeGreaterThan(beforeDevelop);

    // ZERO re-renders in Catalog, Ui, Viewport, or TopBar!
    expect(catalogRenders).toBe(beforeCatalog);
    expect(uiRenders).toBe(beforeUi);
    expect(viewportRenders).toBe(beforeViewport);
    expect(topBarRenders).toBe(beforeTopBar);

    // Releasing slider commits cleanly into CatalogContext
    act(() => {
      commitSliderFn!();
    });
    expect(catalogRenders).toBe(beforeCatalog + 1);
    expect(uiRenders).toBe(beforeUi);
    expect(viewportRenders).toBe(beforeViewport);
  });

  it("triggers 0 store provider or slice re-renders when background thumbnails load into mediaCache (ARCH-013)", async () => {
    const cache = createMediaCache();
    const backend = createFastMockBackend(makeSyntheticPhotos(6));

    let catalogRenders = 0;
    let uiRenders = 0;
    let developRenders = 0;
    let legacyFacadeRenders = 0;

    const SliceProbe: React.FC = () => {
      const { isLoading, photos } = useCatalog();
      const { activeModule } = useUi();
      const { activeEdits } = useDevelop();
      catalogRenders++;
      uiRenders++;
      developRenders++;
      return (
        <div
          data-testid="thumb-probe"
          data-loading={isLoading ? "true" : "false"}
        >
          {photos.length}:{activeModule}:{activeEdits?.exposure ?? 0}
        </div>
      );
    };

    const LegacyProbe: React.FC = () => {
      const { photos } = useDarkKnight();
      legacyFacadeRenders++;
      return <div data-testid="legacy-probe">{photos.length}</div>;
    };

    render(
      <DarkKnightProvider backend={backend} cache={cache}>
        <SliceProbe />
        <LegacyProbe />
      </DarkKnightProvider>
    );

    await waitFor(() => {
      expect(screen.getByTestId("thumb-probe").getAttribute("data-loading")).toBe(
        "false"
      );
    });

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const beforeCatalog = catalogRenders;
    const beforeUi = uiRenders;
    const beforeDevelop = developRenders;
    const beforeLegacy = legacyFacadeRenders;

    // Load 6 thumbnails in the background directly into MediaCache
    await act(async () => {
      for (let i = 0; i < 6; i++) {
        const id = `photo-${String(i).padStart(4, "0")}`;
        await cache.requestThumbnail(id, (pid) =>
          backend.getPhotoThumbnail(pid)
        );
      }
      await Promise.resolve();
    });

    expect(catalogRenders).toBe(beforeCatalog);
    expect(uiRenders).toBe(beforeUi);
    expect(developRenders).toBe(beforeDevelop);
    expect(legacyFacadeRenders).toBe(beforeLegacy);
  });

  it("isolates render errors inside scoped <ErrorBoundary> without crashing sibling panels (ARCH-013)", () => {
    const consoleErrSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    let shouldThrow = true;

    const CrashingPanel: React.FC = () => {
      if (shouldThrow) {
        throw new Error("Simulated Develop Panel crash");
      }
      return <div data-testid="recovered-panel">Recovered cleanly</div>;
    };

    const SiblingPanel: React.FC = () => (
      <div data-testid="healthy-sibling">Sibling stays alive</div>
    );

    render(
      <div>
        <ErrorBoundary panelName="Develop Panel">
          <CrashingPanel />
        </ErrorBoundary>
        <SiblingPanel />
      </div>
    );

    // Fallback alert renders with recovery controls
    const fallback = screen.getByTestId("error-boundary-fallback");
    expect(fallback.textContent).toContain("Develop Panel Recovery");
    expect(fallback.textContent).toContain("Simulated Develop Panel crash");

    // Sibling panel remains completely unaffected!
    expect(screen.getByTestId("healthy-sibling").textContent).toBe(
      "Sibling stays alive"
    );

    // Clicking Reload Panel recovers cleanly once error condition resolves
    shouldThrow = false;
    fireEvent.click(screen.getByTestId("btn-error-reload"));
    expect(screen.getByTestId("recovered-panel").textContent).toBe(
      "Recovered cleanly"
    );

    consoleErrSpy.mockRestore();
  });

  it("hardens LibraryLoupe against corrupt/offline previews with loupe-error-overlay and zero unhandled rejections", async () => {
    const consoleErrSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const cache = createMediaCache();
    const backend = createFastMockBackend(makeSyntheticPhotos(2));

    vi.spyOn(webglRenderer, "loadCachedPreviewImage").mockRejectedValue(
      new Error("Corrupt JPEG decode error")
    );

    render(
      <DarkKnightProvider backend={backend} cache={cache}>
        <LibraryLoupe />
      </DarkKnightProvider>
    );

    await waitFor(() => {
      const overlay = screen.getByTestId("loupe-error-overlay");
      expect(overlay.textContent).toContain("Source File Offline / Missing");
    });

    expect(screen.getByTestId("btn-loupe-retry-preview")).toBeTruthy();
    consoleErrSpy.mockRestore();
  });

  it("reads preview thumbnails directly from mediaCache in BatchExportModal when thumbnails prop is omitted", () => {
    const photos = makeSyntheticPhotos(2);
    mediaCache.setThumbnail(photos[0].id, {
      photoId: photos[0].id,
      dataUrl: "data:image/gif;base64,R0lGODlhAQABAAAAACw=",
      mimeType: "image/gif",
      width: 320,
      height: 213,
    });

    render(
      <BatchExportModal
        isOpen={true}
        photos={[photos[0]]}
        onClose={() => {}}
      />
    );

    const img = screen.getByAltText(photos[0].fileName) as HTMLImageElement;
    expect(img.src).toContain("data:image/gif;base64");
  });

  it("computes clamped HiDPI DPR sizing helpers and renders HiDPI Histogram & DetailLoupePreview safely without ResizeObserver (ARCH-024)", async () => {
    const prevDpr = Object.getOwnPropertyDescriptor(window, "devicePixelRatio");
    Object.defineProperty(window, "devicePixelRatio", {
      configurable: true,
      value: 2,
    });
    try {
      expect(getEffectiveDpr()).toBe(2);
      expect(computePhysicalCanvasSize(256, 108, 2)).toEqual({
        width: 512,
        height: 216,
      });
      expect(computeHiDpiUploadMaxDim(1)).toBe(1600);
      expect(computeHiDpiUploadMaxDim(2)).toBe(3200);
      expect(computeTrue1to1CssSize(1200, 800, 2)).toEqual({
        cssWidth: 600,
        cssHeight: 400,
      });
      expect(computeHiDpiBackingSize(1200, 800, 704, 469, 2)).toEqual({
        width: 1408,
        height: 939,
      });

      // Clamp DPR > 3 down to 3 (v0.87.0 supports 2.625x-3x Android OLED displays crisply)
      Object.defineProperty(window, "devicePixelRatio", {
        configurable: true,
        value: 3.5,
      });
      expect(getEffectiveDpr()).toBe(3);
      Object.defineProperty(window, "devicePixelRatio", {
        configurable: true,
        value: 2,
      });

      const backend = createFastMockBackend(makeSyntheticPhotos(2));
      const ReadyProbe: React.FC = () => {
        const { isLoading } = useCatalog();
        return <span data-testid="hidpi-ready" data-loading={String(isLoading)} />;
      };
      render(
        <DarkKnightProvider backend={backend}>
          <ReadyProbe />
          <Histogram />
          <DetailLoupePreview
            photoId="photo-0000"
            previewUrl={null}
            edits={createDefaultEditSettings()}
          />
        </DarkKnightProvider>
      );

      await waitFor(() => {
        expect(screen.getByTestId("hidpi-ready").getAttribute("data-loading")).toBe("false");
      });

      const histCanvas = screen.getByTestId(
        "develop-histogram"
      ) as HTMLCanvasElement;
      expect(histCanvas.getAttribute("data-dpr")).toBe("2");
      expect(histCanvas.width).toBe(512);
      expect(histCanvas.height).toBe(216);

      const loupeCanvas = screen.getByTestId(
        "detail-loupe-canvas"
      ) as HTMLCanvasElement;
      expect(loupeCanvas.getAttribute("data-dpr")).toBe("2");
      expect(loupeCanvas.width).toBe(440);
      expect(loupeCanvas.height).toBe(260);
    } finally {
      if (prevDpr) {
        Object.defineProperty(window, "devicePixelRatio", prevDpr);
      } else {
        Object.defineProperty(window, "devicePixelRatio", {
          configurable: true,
          value: 1,
        });
      }
    }
  });

  it("specializes Pass 2 shader with #ifdef ENABLE_MASKS & ENABLE_NIGHT_DENOISE and lazily caches/disposes 2-bit variants (ARCH-019 Phase 2)", () => {
    const baseSrc = buildSpatialDisplayPassFragmentShaderSource(false);
    const nightBoolSrc = buildSpatialDisplayPassFragmentShaderSource(true);
    const maskOnlySrc = buildSpatialDisplayPassFragmentShaderSource({
      enableMasks: true,
    });
    const bothSrc = buildSpatialDisplayPassFragmentShaderSource({
      enableNightDenoise: true,
      enableMasks: true,
    });

    expect(baseSrc).toBe(SPATIAL_DISPLAY_PASS_FRAGMENT_SHADER_SOURCE);
    expect(baseSrc.startsWith("#version 300 es")).toBe(true);
    expect(baseSrc).toContain("#ifdef ENABLE_MASKS");
    expect(baseSrc).toContain("#ifdef ENABLE_NIGHT_DENOISE");
    expect(baseSrc).not.toContain("ENABLE_NIGHT_NR");
    expect(baseSrc).not.toContain("#define ENABLE_MASKS 1");
    expect(baseSrc).not.toContain("#define ENABLE_NIGHT_DENOISE 1");

    expect(
      nightBoolSrc.startsWith("#version 300 es\n#define ENABLE_NIGHT_DENOISE 1\n")
    ).toBe(true);
    expect(nightBoolSrc).not.toContain("#define ENABLE_MASKS 1");

    expect(
      maskOnlySrc.startsWith("#version 300 es\n#define ENABLE_MASKS 1\n")
    ).toBe(true);
    expect(maskOnlySrc).not.toContain("#define ENABLE_NIGHT_DENOISE 1");

    expect(
      bothSrc.startsWith(
        "#version 300 es\n#define ENABLE_NIGHT_DENOISE 1\n#define ENABLE_MASKS 1\n"
      )
    ).toBe(true);

    // Verify DevelopRenderer compiles only base variant 0 on mount and lazily compiles & cleans up variants 1/2/3
    let programSeq = 1;
    const deletedPrograms: unknown[] = [];
    const mockGl = {
      VERTEX_SHADER: 0x8b31,
      FRAGMENT_SHADER: 0x8b30,
      COMPILE_STATUS: 0x8b81,
      LINK_STATUS: 0x8b82,
      TEXTURE_2D: 0x0de1,
      TEXTURE0: 0x84c0,
      TEXTURE1: 0x84c1,
      TEXTURE_WRAP_S: 0x2802,
      TEXTURE_WRAP_T: 0x2803,
      TEXTURE_MIN_FILTER: 0x2801,
      TEXTURE_MAG_FILTER: 0x2800,
      CLAMP_TO_EDGE: 0x812f,
      LINEAR: 0x2601,
      RGBA: 0x1908,
      RGBA8: 0x8058,
      UNSIGNED_BYTE: 0x1401,
      UNPACK_ALIGNMENT: 0x0cf5,
      FRAMEBUFFER: 0x8d40,
      COLOR_ATTACHMENT0: 0x8ce0,
      FRAMEBUFFER_COMPLETE: 0x8cd5,
      TRIANGLE_STRIP: 0x0005,
      isContextLost: () => false,
      createShader: () => ({}),
      shaderSource: () => {},
      compileShader: () => {},
      getShaderParameter: () => true,
      getShaderInfoLog: () => "",
      deleteShader: () => {},
      createProgram: () => ({ id: programSeq++ }),
      attachShader: () => {},
      linkProgram: () => {},
      getProgramParameter: () => true,
      getProgramInfoLog: () => "",
      deleteProgram: (p: unknown) => {
        deletedPrograms.push(p);
      },
      createVertexArray: () => ({}),
      deleteVertexArray: () => {},
      bindVertexArray: () => {},
      createTexture: () => ({}),
      deleteTexture: () => {},
      bindTexture: () => {},
      texParameteri: () => {},
      pixelStorei: () => {},
      texImage2D: () => {},
      texSubImage2D: () => {},
      activeTexture: () => {},
      createFramebuffer: () => ({}),
      deleteFramebuffer: () => {},
      bindFramebuffer: () => {},
      framebufferTexture2D: () => {},
      checkFramebufferStatus: () => 0x8cd5,
      getExtension: () => null,
      getUniformLocation: () => ({}),
      useProgram: () => {},
      viewport: () => {},
      uniform1i: () => {},
      uniform1f: () => {},
      uniform2f: () => {},
      uniform3f: () => {},
      uniform4f: () => {},
      uniform1fv: () => {},
      uniform3fv: () => {},
      uniform4fv: () => {},
      uniformMatrix3fv: () => {},
      drawArrays: () => {},
      flush: () => {},
      readPixels: () => {},
    } as unknown as WebGL2RenderingContext;

    const canvas = document.createElement("canvas");
    vi.spyOn(canvas, "getContext").mockReturnValue(mockGl as never);

    const renderer = new webglRenderer.DevelopRenderer(canvas);
    expect(renderer.mode).toBe("webgl2");
    expect(renderer.getCompiledPass2VariantCount()).toBe(1);
    expect(renderer.hasCompiledMaskShader()).toBe(false);
    expect(renderer.hasCompiledNightDenoiseShader()).toBe(false);

    // Upload a dummy canvas image and render base edits (stays on variant 0)
    const srcCanvas = document.createElement("canvas");
    srcCanvas.width = 64;
    srcCanvas.height = 64;
    renderer.setImage(srcCanvas, 1600, null);
    renderer.render(createDefaultEditSettings(), false);
    expect(renderer.getCompiledPass2VariantCount()).toBe(1);

    // Add a mask -> lazily compiles variant 2 (ENABLE_MASKS)
    const mask = createDefaultMaskLayer("linear", 1);
    renderer.render({ ...createDefaultEditSettings(), masks: [mask] }, false);
    expect(renderer.hasCompiledMaskShader()).toBe(true);
    expect(renderer.hasCompiledNightDenoiseShader()).toBe(false);
    expect(renderer.getCompiledPass2VariantCount()).toBe(2);

    // Enable night denoise with mask -> lazily compiles variant 3 (ENABLE_NIGHT_DENOISE + ENABLE_MASKS)
    renderer.render(
      {
        ...createDefaultEditSettings(),
        masks: [mask],
        nrNightMode: true,
        nrLuminance: 50,
      },
      false
    );
    expect(renderer.hasCompiledNightDenoiseShader()).toBe(true);
    expect(renderer.getCompiledPass2VariantCount()).toBe(3);

    // Dispose deletes ALL cached Pass 1 + Pass 2 programs cleanly
    renderer.dispose(true);
    expect(renderer.getCompiledPass2VariantCount()).toBe(0);
    // 1 pass1 base + 3 pass2 variants = 4 deleted programs
    expect(deletedPrograms.length).toBe(4);
  });

  it("isolates DevelopPanel from unrelated catalog mutations and isolates TopBar & sibling slices from Develop slider drags (AC-D3.2)", async () => {
    const backend = createFastMockBackend(makeSyntheticPhotos(6));
    let profiledDevelopPanelRenders = 0;
    let profiledTopBarRenders = 0;
    let catalogSliceRenders = 0;
    let uiSliceRenders = 0;
    let viewportSliceRenders = 0;

    let setEditValueFn: ((key: "exposure", val: number) => void) | null = null;
    let setRatingFn: ((rating: number, photoId?: string) => Promise<void>) | null =
      null;
    let setFlagFn: ((flag: "pick" | "reject" | "none", photoId?: string) => Promise<void>) | null =
      null;
    let nonSelectedPhotoId: string | null = null;

    const ActionBridge: React.FC = () => {
      const { setEditValue } = useDevelop();
      const {
        isLoading,
        photos,
        selectedPhotoId,
        setRating,
        setFlag,
      } = useCatalog();
      setEditValueFn = (k, v) => setEditValue(k, v);
      setRatingFn = setRating;
      setFlagFn = setFlag;
      nonSelectedPhotoId =
        photos.find((p) => p.id !== selectedPhotoId)?.id ?? null;
      return (
        <div
          data-testid="d3-bridge-ready"
          data-loading={isLoading ? "true" : "false"}
        >
          {photos.length}
        </div>
      );
    };

    const CatalogSliceProbe: React.FC = () => {
      const { photos } = useCatalog();
      catalogSliceRenders++;
      return <span>{photos.length}</span>;
    };
    const UiSliceProbe: React.FC = () => {
      const { activeModule } = useUi();
      uiSliceRenders++;
      return <span>{activeModule}</span>;
    };
    const ViewportSliceProbe: React.FC = () => {
      const { zoomLevel } = useViewport();
      viewportSliceRenders++;
      return <span>{String(zoomLevel)}</span>;
    };

    render(
      <DarkKnightProvider backend={backend}>
        <ActionBridge />
        <CatalogSliceProbe />
        <UiSliceProbe />
        <ViewportSliceProbe />
        <React.Profiler
          id="DevelopPanel"
          onRender={() => {
            profiledDevelopPanelRenders++;
          }}
        >
          <DevelopPanel />
        </React.Profiler>
        <React.Profiler
          id="TopBar"
          onRender={() => {
            profiledTopBarRenders++;
          }}
        >
          <TopBar />
        </React.Profiler>
      </DarkKnightProvider>
    );

    await waitFor(() => {
      const el = screen.getByTestId("d3-bridge-ready");
      expect(el.textContent).toBe("6");
      expect(el.getAttribute("data-loading")).toBe("false");
    });

    // Flush all initial async provider boot promises (presets, exportPresets, snapshots, collections)
    await act(async () => {
      await new Promise((r) => setTimeout(r, 25));
    });

    expect(nonSelectedPhotoId).not.toBeNull();

    // 1. Mutate an UNRELATED non-selected photo in CatalogContext -> 0 re-renders in DevelopPanel!
    const beforeCatalogMutDevelopPanel = profiledDevelopPanelRenders;
    await act(async () => {
      await setRatingFn!(5, nonSelectedPhotoId!);
      await setFlagFn!("pick", nonSelectedPhotoId!);
    });
    expect(profiledDevelopPanelRenders).toBe(beforeCatalogMutDevelopPanel);

    // 2. Scrub exposure slider 15 times in DevelopContext -> 0 re-renders in TopBar & Catalog/Ui/Viewport slices!
    const beforeScrubTopBar = profiledTopBarRenders;
    const beforeScrubCatalog = catalogSliceRenders;
    const beforeScrubUi = uiSliceRenders;
    const beforeScrubViewport = viewportSliceRenders;

    act(() => {
      for (let i = 1; i <= 15; i++) {
        setEditValueFn!("exposure", Number((i * 0.1).toFixed(2)));
      }
    });

    expect(profiledTopBarRenders).toBe(beforeScrubTopBar);
    expect(catalogSliceRenders).toBe(beforeScrubCatalog);
    expect(uiSliceRenders).toBe(beforeScrubUi);
    expect(viewportSliceRenders).toBe(beforeScrubViewport);
    expect(profiledDevelopPanelRenders).toBeGreaterThan(
      beforeCatalogMutDevelopPanel
    );
  });

  it("triggers EXACTLY 0 re-renders in Filmstrip, LeftPanel, Toast, TopBar, FilterBar, and LibraryGrid during continuous live Develop slider scrubbing (ARCH-062 / AC-D15.6)", async () => {
    const cache = createMediaCache();
    const backend = createFastMockBackend(makeSyntheticPhotos(6));

    const renders = {
      Filmstrip: 0,
      LeftPanel: 0,
      Toast: 0,
      TopBar: 0,
      FilterBar: 0,
      LibraryGrid: 0,
      DevelopProbe: 0,
    };

    let setEditValueFn: ((key: "exposure", val: number) => void) | null = null;
    let updateEditPatchFn:
      | ((patch: { exposure: number }, label?: string, commitHistory?: boolean) => void)
      | null = null;

    const DevelopScrubProbe: React.FC = () => {
      const { activeEdits, setEditValue, updateEditPatch } = useDevelop();
      const { isLoading, photos } = useCatalog();
      renders.DevelopProbe++;
      setEditValueFn = (k, v) => setEditValue(k, v);
      updateEditPatchFn = (patch, label, commitHistory) =>
        updateEditPatch(patch, label, commitHistory);
      return (
        <div
          data-testid="d15-scrub-probe"
          data-loading={isLoading ? "true" : "false"}
          data-count={String(photos.length)}
        >
          {activeEdits?.exposure ?? 0}
        </div>
      );
    };

    render(
      <DarkKnightProvider backend={backend} cache={cache}>
        <DevelopScrubProbe />
        <React.Profiler id="Filmstrip" onRender={() => { renders.Filmstrip++; }}>
          <Filmstrip />
        </React.Profiler>
        <React.Profiler id="LeftPanel" onRender={() => { renders.LeftPanel++; }}>
          <LeftPanel />
        </React.Profiler>
        <React.Profiler id="Toast" onRender={() => { renders.Toast++; }}>
          <Toast />
        </React.Profiler>
        <React.Profiler id="TopBar" onRender={() => { renders.TopBar++; }}>
          <TopBar />
        </React.Profiler>
        <React.Profiler id="FilterBar" onRender={() => { renders.FilterBar++; }}>
          <FilterBar />
        </React.Profiler>
        <React.Profiler id="LibraryGrid" onRender={() => { renders.LibraryGrid++; }}>
          <LibraryGrid />
        </React.Profiler>
      </DarkKnightProvider>
    );

    await waitFor(() => {
      const probe = screen.getByTestId("d15-scrub-probe");
      expect(probe.getAttribute("data-loading")).toBe("false");
      expect(probe.getAttribute("data-count")).toBe("6");
    });

    // Settle all initial boot microtasks & thumbnail fetches before capturing baselines
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });

    const baseline = { ...renders };

    // Continuous live Develop exposure scrubbing: 5 setEditValue + 5 live updateEditPatch updates
    act(() => {
      for (let i = 1; i <= 5; i++) {
        setEditValueFn!("exposure", Number((i * 0.25).toFixed(2)));
      }
    });
    expect(screen.getByTestId("d15-scrub-probe").textContent).toBe("1.25");

    act(() => {
      for (let i = 1; i <= 5; i++) {
        updateEditPatchFn!({ exposure: Number((1.25 + i * 0.25).toFixed(2)) }, "Exposure", false);
      }
    });
    expect(screen.getByTestId("d15-scrub-probe").textContent).toBe("2.5");

    // Develop consumer updated, while ALL 6 non-Develop workspace components had EXACTLY 0 re-renders!
    expect(renders.DevelopProbe).toBeGreaterThan(baseline.DevelopProbe);
    expect(renders.Filmstrip - baseline.Filmstrip).toBe(0);
    expect(renders.LeftPanel - baseline.LeftPanel).toBe(0);
    expect(renders.Toast - baseline.Toast).toBe(0);
    expect(renders.TopBar - baseline.TopBar).toBe(0);
    expect(renders.FilterBar - baseline.FilterBar).toBe(0);
    expect(renders.LibraryGrid - baseline.LibraryGrid).toBe(0);
  });
});
