/**
 * @vitest-environment jsdom
 */
import React, { useEffect, useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createBrowserBackend, type BackendService } from "../../services/backend";
import { createMediaCache } from "../../services/mediaCache";
import {
  DarkKnightProvider,
  useCatalog,
  useUi,
} from "../../store/useDarkKnightStore";
import * as webglRenderer from "../../engine/webglRenderer";
import { SafeImage } from "../SafeImage";
import { PhotoGridCard } from "../PhotoGridCard";
import { Filmstrip } from "../Filmstrip";
import { NavigatorPanel } from "../NavigatorPanel";
import { SurveyView } from "../SurveyView";
import { ContactSheetModal } from "../ContactSheetModal";
import {
  type CatalogScanReportLocal,
  DuplicateReviewModal,
} from "../DuplicateReviewModal";
import { BatchExportModal } from "../BatchExportModal";
import { ExportFormatSection } from "../ExportFormatSection";
import { LibraryLoupe } from "../LibraryLoupe";
import { CompareView } from "../CompareView";
import { ReferencePane } from "../ReferencePane";
import { DevelopView } from "../DevelopView";
import { createDefaultOutputSharpeningOptions } from "../../types/ipc";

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

interface MinimalFs {
  readdirSync(
    p: string,
    opts: { withFileTypes: true }
  ): Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>;
  readFileSync(p: string, enc: "utf8"): string;
}

interface MinimalPath {
  dirname(p: string): string;
  resolve(...parts: string[]): string;
  join(...parts: string[]): string;
  basename(p: string): string;
  relative(from: string, to: string): string;
}

interface MinimalUrl {
  fileURLToPath(url: string): string;
}

function collectComponentTsxFiles(
  fsMod: MinimalFs,
  pathMod: MinimalPath,
  dir: string
): string[] {
  const out: string[] = [];
  for (const entry of fsMod.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "__tests__") continue;
    const full = pathMod.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectComponentTsxFiles(fsMod, pathMod, full));
    } else if (entry.isFile() && entry.name.endsWith(".tsx")) {
      out.push(full);
    }
  }
  return out;
}

function assertNoEmptyImgSrc(container: HTMLElement): void {
  const emptyImgs = Array.from(container.querySelectorAll("img")).filter((img) => {
    const src = img.getAttribute("src");
    return !src || src.trim() === "";
  });
  expect(emptyImgs).toHaveLength(0);
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Display Areas Resilience — Test 1: Static Repo-Wide Raw <img> Guard", () => {
  it("forbids raw <img> elements in every src/components/**/*.tsx file outside SafeImage.tsx", async () => {
    const fsSpec = "node:" + "fs";
    const pathSpec = "node:" + "path";
    const urlSpec = "node:" + "url";
    const fsMod = (await import(/* @vite-ignore */ fsSpec)) as MinimalFs;
    const pathMod = (await import(/* @vite-ignore */ pathSpec)) as MinimalPath;
    const urlMod = (await import(/* @vite-ignore */ urlSpec)) as MinimalUrl;

    const currentDir = pathMod.dirname(urlMod.fileURLToPath(import.meta.url));
    const componentsDir = pathMod.resolve(currentDir, "..");
    const tsxFiles = collectComponentTsxFiles(fsMod, pathMod, componentsDir);
    expect(tsxFiles.length).toBeGreaterThan(10);

    const violations: string[] = [];
    let safeImageFound = false;

    for (const filePath of tsxFiles) {
      const base = pathMod.basename(filePath);
      const source = fsMod.readFileSync(filePath, "utf8");
      if (base === "SafeImage.tsx") {
        safeImageFound = /<img[\s>]/.test(source);
        continue;
      }
      if (/<img[\s>]/.test(source)) {
        violations.push(pathMod.relative(componentsDir, filePath));
      }
    }

    expect(safeImageFound).toBe(true);
    expect(violations).toEqual([]);
  });
});

describe("Display Areas Resilience — Test 2: SafeImage Fallback Chain Contract", () => {
  it("renders fallback immediately for empty/whitespace src, falls over on error, and resets when src updates", () => {
    const renderFallback = () => <div data-testid="safe-fallback">Placeholder</div>;

    const { container, rerender } = render(
      <SafeImage
        src="   "
        fallbackSrc=""
        alt="empty"
        data-testid="safe-img"
        renderFallback={renderFallback}
      />
    );

    expect(container.querySelectorAll("img")).toHaveLength(0);
    expect(screen.getByTestId("safe-fallback")).toBeTruthy();

    rerender(
      <SafeImage
        src="http://asset.localhost/primary.jpg"
        fallbackSrc="http://asset.localhost/secondary.jpg"
        alt="chain"
        data-testid="safe-img"
        renderFallback={renderFallback}
      />
    );

    const primaryImg = screen.getByTestId("safe-img") as HTMLImageElement;
    expect(primaryImg.tagName).toBe("IMG");
    expect(primaryImg.getAttribute("src")).toBe("http://asset.localhost/primary.jpg");

    fireEvent.error(primaryImg);
    const fallbackImg = screen.getByTestId("safe-img") as HTMLImageElement;
    expect(fallbackImg.tagName).toBe("IMG");
    expect(fallbackImg.getAttribute("src")).toBe("http://asset.localhost/secondary.jpg");

    fireEvent.error(fallbackImg);
    expect(container.querySelectorAll("img")).toHaveLength(0);
    expect(screen.getByTestId("safe-fallback")).toBeTruthy();

    rerender(
      <SafeImage
        src="http://asset.localhost/recovered.jpg"
        fallbackSrc="http://asset.localhost/secondary.jpg"
        alt="chain"
        data-testid="safe-img"
        renderFallback={renderFallback}
      />
    );

    const recoveredImg = screen.getByTestId("safe-img") as HTMLImageElement;
    expect(recoveredImg.tagName).toBe("IMG");
    expect(recoveredImg.getAttribute("src")).toBe("http://asset.localhost/recovered.jpg");
  });

  it("deduplicates identical src and fallbackSrc so a single error renders fallback", () => {
    const { container } = render(
      <SafeImage
        src="http://asset.localhost/same.jpg"
        fallbackSrc="  http://asset.localhost/same.jpg  "
        alt="dup"
        data-testid="safe-dup"
        renderFallback={() => <div data-testid="dup-fallback">Fallback</div>}
      />
    );

    fireEvent.error(screen.getByTestId("safe-dup"));
    expect(container.querySelectorAll("img")).toHaveLength(0);
    expect(screen.getByTestId("dup-fallback")).toBeTruthy();
  });
});

describe("Display Areas Resilience — Test 3: Full Image Display-Area Matrix", () => {
  it("keeps PhotoGridCard, Filmstrip, NavigatorPanel, SurveyView, ExportModal, ContactSheetModal, and DuplicateReviewModal free of empty/broken <img>", async () => {
    const baseBackend = createBrowserBackend({ storage: new MemoryStorage(), autoSeed: true });
    const seeded = await baseBackend.listPhotos();
    const target = seeded[0];
    const second = seeded[1];

    const mockReport: CatalogScanReportLocal = {
      scannedCount: seeded.length,
      duplicateGroupCount: 1,
      burstGroupCount: 0,
      offlineCount: 0,
      offlinePhotoIds: [],
      groups: [
        {
          id: "dup-g1",
          kind: "duplicate",
          photoIds: [target.id, second.id],
          bestPhotoId: target.id,
          similarityPct: 99,
          maxHammingDistance: 1,
        },
      ],
      durationMs: 4,
    };

    const backend = Object.assign(
      Object.create(Object.getPrototypeOf(baseBackend)),
      baseBackend,
      {
        getPhotoThumbnail: vi.fn().mockResolvedValue({
          photoId: target.id,
          dataUrl: "",
          width: target.width,
          height: target.height,
          mimeType: "image/jpeg",
        }),
        getPhotoPreview: vi.fn().mockResolvedValue({
          photoId: target.id,
          dataUrl: "",
          width: target.width,
          height: target.height,
          mimeType: "image/jpeg",
        }),
        scanCatalogDuplicatesAndIntegrity: vi.fn().mockResolvedValue(mockReport),
      }
    ) as BackendService;

    const cache = createMediaCache();
    // Seed empty preview + valid thumb for SurveyView empty-string masking check
    cache.setPreview(target.id, {
      photoId: target.id,
      dataUrl: "",
      width: target.width,
      height: target.height,
      mimeType: "image/jpeg",
    });
    cache.setThumbnail(target.id, {
      photoId: target.id,
      dataUrl: "http://asset.localhost/survey_thumb.jpg",
      width: target.width,
      height: target.height,
      mimeType: "image/jpeg",
    });

    const MatrixHarness: React.FC = () => {
      const {
        exportModalOpen,
        closeExportModal,
        openExportModal,
        openContactSheetModal,
        openDuplicateModal,
      } = useUi();
      const { photos, enterSurveyView, selectPhoto } = useCatalog();
      const initializedRef = useRef(false);
      useEffect(() => {
        if (initializedRef.current || photos.length < 2) return;
        initializedRef.current = true;
        selectPhoto(target.id);
        enterSurveyView();
        openExportModal();
        openContactSheetModal();
        openDuplicateModal();
      }, [
        photos.length,
        enterSurveyView,
        openContactSheetModal,
        openDuplicateModal,
        openExportModal,
        selectPhoto,
      ]);

      return (
        <div>
          <PhotoGridCard
            photo={target}
            isSelected
            isPrimarySelected
            ensureThumbnail={() => {}}
            selectPhoto={() => {}}
            setLibraryView={() => {}}
            setRating={async () => {}}
          />
          <Filmstrip />
          <NavigatorPanel />
          <SurveyView />
          <BatchExportModal
            isOpen={exportModalOpen}
            photos={[target]}
            onClose={closeExportModal}
          />
          <ContactSheetModal />
          <DuplicateReviewModal />
        </div>
      );
    };

    const { container } = render(
      <DarkKnightProvider backend={backend} cache={cache}>
        <MatrixHarness />
      </DarkKnightProvider>
    );

    await waitFor(() => {
      expect(screen.getByTestId("navigator-panel")).toBeTruthy();
      expect(screen.getByTestId(`survey-card-${target.id}`)).toBeTruthy();
      expect(screen.getByTestId("export-modal")).toBeTruthy();
      expect(screen.getByTestId("contact-sheet-modal")).toBeTruthy();
      expect(screen.getByTestId("duplicate-review-modal")).toBeTruthy();
    });

    // Run duplicate scan so DuplicateTileThumb mounts
    fireEvent.click(screen.getByTestId("btn-run-duplicate-scan"));
    await waitFor(() => {
      expect(screen.getByTestId("duplicate-group-dup-g1")).toBeTruthy();
    });

    assertNoEmptyImgSrc(container);

    // SurveyView must NOT be masked by preview.dataUrl: "" -> uses thumb URL
    const surveyCard = screen.getByTestId(`survey-card-${target.id}`);
    const surveyImg = surveyCard.querySelector("img") as HTMLImageElement | null;
    expect(surveyImg).not.toBeNull();
    expect(surveyImg?.getAttribute("src")).toBe("http://asset.localhost/survey_thumb.jpg");

    // NavigatorPanel thumb-fail -> automatic preview-fallback recovery
    await act(async () => {
      cache.setThumbnail(target.id, {
        photoId: target.id,
        dataUrl: "http://asset.localhost/broken_nav_thumb.jpg",
        width: target.width,
        height: target.height,
        mimeType: "image/jpeg",
      });
      cache.setPreview(target.id, {
        photoId: target.id,
        dataUrl: "http://asset.localhost/valid_nav_preview.jpg",
        width: target.width,
        height: target.height,
        mimeType: "image/jpeg",
      });
    });

    const navImg = screen.getByTestId("navigator-preview-img") as HTMLImageElement;
    expect(navImg.tagName).toBe("IMG");
    expect(navImg.getAttribute("src")).toBe("http://asset.localhost/broken_nav_thumb.jpg");

    fireEvent.error(navImg);
    const navRecovered = screen.getByTestId("navigator-preview-img") as HTMLImageElement;
    expect(navRecovered.tagName).toBe("IMG");
    expect(navRecovered.getAttribute("src")).toBe("http://asset.localhost/valid_nav_preview.jpg");

    // Firing error on every remaining <img> across all 7 mounted display areas leaves 0 broken <img>
    for (let pass = 0; pass < 3; pass++) {
      const imgs = Array.from(container.querySelectorAll("img"));
      if (imgs.length === 0) break;
      await act(async () => {
        for (const img of imgs) fireEvent.error(img);
      });
    }

    expect(container.querySelectorAll("img")).toHaveLength(0);
    expect(surveyCard.textContent).toContain("Preview unavailable");
    expect(screen.getByTestId("navigator-preview-img").className).toContain(
      "navigator-preview-placeholder"
    );
  });

  it("handles ExportFormatSection batch + single null/empty/broken URLs without empty or broken <img>", () => {
    const baseProps = {
      photoCount: 3,
      primaryFileName: "IMG_1001.CR3",
      primaryWidth: 6000,
      primaryHeight: 4000,
      effectiveMaxEdge: null,
      format: "jpeg" as const,
      colorSpace: "srgb" as const,
      quality: 90,
      outputSharpening: createDefaultOutputSharpeningOptions(),
      disabled: false,
      onFormatChange: vi.fn(),
      onColorSpaceChange: vi.fn(),
      onQualityChange: vi.fn(),
      onOutputSharpeningChange: vi.fn(),
    };

    const { container, rerender } = render(
      <ExportFormatSection
        {...baseProps}
        isBatch
        previewThumbs={[
          { id: "a", fileName: "a.jpg", url: null },
          { id: "b", fileName: "b.jpg", url: "   " },
        ]}
      />
    );
    expect(container.querySelectorAll("img")).toHaveLength(0);
    expect(container.querySelectorAll(".export-batch-thumb-placeholder")).toHaveLength(1);

    rerender(
      <ExportFormatSection
        {...baseProps}
        isBatch
        previewThumbs={[
          { id: "a", fileName: "a.jpg", url: "http://asset.localhost/batch_broken.jpg" },
        ]}
      />
    );
    const batchImg = container.querySelector("img") as HTMLImageElement;
    expect(batchImg.getAttribute("src")).toBe("http://asset.localhost/batch_broken.jpg");
    fireEvent.error(batchImg);
    expect(container.querySelectorAll("img")).toHaveLength(0);
    expect(container.querySelectorAll(".export-batch-thumb-placeholder")).toHaveLength(1);

    rerender(
      <ExportFormatSection
        {...baseProps}
        isBatch={false}
        photoCount={1}
        previewThumbs={[{ id: "a", fileName: "a.jpg", url: "" }]}
      />
    );
    expect(container.querySelectorAll("img")).toHaveLength(0);
    expect(container.querySelector(".photo-card-placeholder")).toBeTruthy();

    rerender(
      <ExportFormatSection
        {...baseProps}
        isBatch={false}
        photoCount={1}
        previewThumbs={[{ id: "a", fileName: "a.jpg", url: "http://asset.localhost/single_broken.jpg" }]}
      />
    );
    const singleImg = container.querySelector("img") as HTMLImageElement;
    fireEvent.error(singleImg);
    expect(container.querySelectorAll("img")).toHaveLength(0);
    expect(container.querySelector(".photo-card-placeholder")).toBeTruthy();
  });
});

describe("Display Areas Resilience — Test 4: Canvas Stage Error Overlays & Recovery", () => {
  function stubCanvasAndDecode() {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    const fakeImg = { naturalWidth: 640, naturalHeight: 420 } as HTMLImageElement;
    vi.spyOn(webglRenderer, "loadCachedPreviewImage").mockResolvedValue({
      img: fakeImg,
      sourceHistogram: null,
    });
    vi.spyOn(webglRenderer, "loadImageFromDataUrl").mockResolvedValue(fakeImg);
  }

  it("displays loupe-error-overlay on getPhotoPreview rejection and recovers on Retry", async () => {
    stubCanvasAndDecode();
    const baseBackend = createBrowserBackend({ storage: new MemoryStorage(), autoSeed: true });
    let calls = 0;
    const flakyBackend: BackendService = {
      ...baseBackend,
      async getPhotoPreview(photoId: string) {
        calls += 1;
        if (calls === 1) throw new Error("Loupe source offline");
        return baseBackend.getPhotoPreview(photoId);
      },
    };

    render(
      <DarkKnightProvider backend={flakyBackend} cache={createMediaCache()}>
        <LibraryLoupe />
      </DarkKnightProvider>
    );

    const overlay = await screen.findByTestId("loupe-error-overlay");
    expect(overlay.textContent).toContain("Source File Offline / Missing");

    await act(async () => {
      fireEvent.click(screen.getByTestId("btn-loupe-retry-preview"));
    });

    await waitFor(() => {
      expect(calls).toBeGreaterThanOrEqual(2);
      expect(screen.queryByTestId("loupe-error-overlay")).toBeNull();
    });
  });

  it("displays compare-error-overlay-select on getPhotoPreview rejection and recovers on Retry", async () => {
    stubCanvasAndDecode();
    const baseBackend = createBrowserBackend({ storage: new MemoryStorage(), autoSeed: true });
    const seeded = await baseBackend.listPhotos();
    const selectId = seeded[0].id;
    let selectCalls = 0;

    const flakyBackend: BackendService = {
      ...baseBackend,
      async getPhotoPreview(photoId: string) {
        if (photoId === selectId) {
          selectCalls += 1;
          if (selectCalls === 1) throw new Error("Compare source offline");
        }
        return baseBackend.getPhotoPreview(photoId);
      },
    };

    render(
      <DarkKnightProvider backend={flakyBackend} cache={createMediaCache()}>
        <CompareView />
      </DarkKnightProvider>
    );

    const overlay = await screen.findByTestId("compare-error-overlay-select");
    expect(overlay.textContent).toContain("Source File Offline / Missing");

    await act(async () => {
      fireEvent.click(screen.getByTestId("btn-compare-retry-select"));
    });

    await waitFor(() => {
      expect(selectCalls).toBeGreaterThanOrEqual(2);
      expect(screen.queryByTestId("compare-error-overlay-select")).toBeNull();
    });
  });

  it("displays reference-error-overlay on getPhotoPreview rejection and recovers on Retry", async () => {
    stubCanvasAndDecode();
    const baseBackend = createBrowserBackend({ storage: new MemoryStorage(), autoSeed: true });
    const seeded = await baseBackend.listPhotos();
    const refId = seeded[0].id;
    let refCalls = 0;

    const flakyBackend: BackendService = {
      ...baseBackend,
      async getPhotoPreview(photoId: string) {
        if (photoId === refId) {
          refCalls += 1;
          if (refCalls === 1) throw new Error("Reference source offline");
        }
        return baseBackend.getPhotoPreview(photoId);
      },
    };

    render(
      <DarkKnightProvider backend={flakyBackend} cache={createMediaCache()}>
        <ReferencePane referencePhotoId={refId} />
      </DarkKnightProvider>
    );

    const overlay = await screen.findByTestId("reference-error-overlay");
    expect(overlay.textContent).toContain("Source File Offline / Missing");

    await act(async () => {
      fireEvent.click(screen.getByTestId("btn-reference-retry-preview"));
    });

    await waitFor(() => {
      expect(refCalls).toBeGreaterThanOrEqual(2);
      expect(screen.queryByTestId("reference-error-overlay")).toBeNull();
    });
  });

  it("surfaces preview-error-overlay in DevelopView when preview arrives with empty dataUrl", async () => {
    stubCanvasAndDecode();
    const baseBackend = createBrowserBackend({ storage: new MemoryStorage(), autoSeed: true });
    const seeded = await baseBackend.listPhotos();
    const cache = createMediaCache();
    cache.setPreview(seeded[0].id, {
      photoId: seeded[0].id,
      dataUrl: "   ",
      width: seeded[0].width,
      height: seeded[0].height,
      mimeType: "image/jpeg",
    });

    render(
      <DarkKnightProvider backend={baseBackend} cache={cache}>
        <DevelopView />
      </DarkKnightProvider>
    );

    const overlay = await screen.findByTestId("preview-error-overlay");
    expect(overlay.textContent).toContain("Source File Offline / Missing");
  });
});
