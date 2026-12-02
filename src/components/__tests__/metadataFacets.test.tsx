/**
 * @vitest-environment jsdom
 */
import React, { Profiler } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  PhotoRecord,
  createDefaultEditSettings,
} from "../../types/darkknight";
import {
  D14ListPhotosFilter,
  classifyIsoRange,
  computeMetadataFacets,
  normalizeCameraLabel,
  slugifyFacet,
} from "../../store/catalogMetadataFacets";
import { applyFilterAndSort } from "../../services/backend/browserCatalog";
import { createBrowserBackend } from "../../services/backend";
import {
  DarkKnightProvider,
  useDevelop,
} from "../../store/useDarkKnightStore";
import { FilterBar } from "../FilterBar";
import { BatchExportModal } from "../BatchExportModal";
import type { ExportPresetRecord } from "../../types/denoiseExportPresets";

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

function makeSyntheticPhoto(
  idx: number,
  overrides: Partial<PhotoRecord> = {}
): PhotoRecord {
  const cameras = [
    { make: "Canon", model: "Canon EOS R50", lens: "RF-S18-45mm F4.5-6.3 IS STM", fmt: "cr3" },
    { make: "Sony", model: "ILCE-7M4", lens: "FE 24-70mm F2.8 GM II", fmt: "jpeg" },
    { make: "FUJIFILM", model: "X-T5", lens: "XF33mmF1.4 R LM WR", fmt: "jpeg" },
    { make: "NIKON CORPORATION", model: "NIKON Z 8", lens: "NIKKOR Z 70-200mm f/2.8 VR S", fmt: "png" },
  ];
  const isos = [100, 200, 400, 800, 1600, 3200, 6400];
  const cam = cameras[idx % cameras.length];
  const iso = isos[idx % isos.length];
  return {
    id: `synth-${idx}`,
    filePath: `demo://synth-${idx}`,
    fileName: `DK_${String(idx).padStart(4, "0")}.${cam.fmt}`,
    folderPath: "Synthetic Benchmark",
    width: 1200,
    height: 800,
    fileSize: 4_000_000,
    format: cam.fmt,
    capturedAt: "2026-09-10T12:00:00.000Z",
    importedAt: "2026-09-10T12:05:00.000Z",
    rating: 0,
    flag: "none",
    colorLabel: "none",
    isVirtualCopy: false,
    parentPhotoId: null,
    copyName: null,
    keywords: [],
    exif: {
      cameraMake: cam.make,
      cameraModel: cam.model,
      lens: cam.lens,
      iso,
      shutterSpeed: "1/250",
      aperture: 4,
      focalLength: 35,
    },
    edits: createDefaultEditSettings(),
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
});

describe("ARCH-060: catalogMetadataFacets aggregator & browserCatalog filtering", () => {
  it("slugifies labels, normalizes camera names, and classifies ISO ranges accurately", () => {
    expect(slugifyFacet("Canon EOS R50")).toBe("canon-eos-r50");
    expect(slugifyFacet("RF-S 18-45mm")).toBe("rf-s-18-45mm");
    expect(
      normalizeCameraLabel({
        cameraMake: "Canon",
        cameraModel: "EOS R50",
        lens: null,
        iso: null,
        shutterSpeed: null,
        aperture: null,
        focalLength: null,
      })
    ).toBe("Canon EOS R50");
    expect(
      normalizeCameraLabel({
        cameraMake: "Canon",
        cameraModel: "Canon EOS R50",
        lens: null,
        iso: null,
        shutterSpeed: null,
        aperture: null,
        focalLength: null,
      })
    ).toBe("Canon EOS R50");
    expect(classifyIsoRange(64)).toBe("low");
    expect(classifyIsoRange(200)).toBe("low");
    expect(classifyIsoRange(201)).toBe("mid");
    expect(classifyIsoRange(1600)).toBe("mid");
    expect(classifyIsoRange(1601)).toBe("high");
    expect(classifyIsoRange(null)).toBeNull();
  });

  it("computes facets over 1,000 synthetic photos in < 3 ms with exact counts", () => {
    const photos: PhotoRecord[] = [];
    for (let i = 0; i < 1000; i++) {
      photos.push(makeSyntheticPhoto(i));
    }

    // Warm JIT once before timing
    computeMetadataFacets(photos.slice(0, 50));

    const t0 = performance.now();
    const summary = computeMetadataFacets(photos);
    const elapsedMs = performance.now() - t0;

    const isCi = Boolean((globalThis as { process?: { env?: { CI?: string } } }).process?.env?.CI);
    expect(elapsedMs).toBeLessThan(isCi ? 30 : 3);
    expect(summary.cameras).toHaveLength(4);
    expect(summary.cameras[0].count).toBe(250);
    expect(summary.lenses).toHaveLength(4);
    expect(summary.formats[0]).toMatchObject({ value: "jpeg", count: 500 });
    expect(summary.formats.find((f) => f.value === "cr3")?.count).toBe(250);
    expect(summary.formats.find((f) => f.value === "png")?.count).toBe(250);

    const totalIso = summary.isoRanges.reduce((sum, b) => sum + b.count, 0);
    expect(totalIso).toBe(1000);
  });

  it("filters browser catalog records by cameraModel, lens, isoRange, and format", () => {
    const photos = [
      makeSyntheticPhoto(0), // Canon EOS R50, cr3, iso 100
      makeSyntheticPhoto(1), // Sony ILCE-7M4, jpeg, iso 200
      makeSyntheticPhoto(2), // FUJIFILM X-T5, jpeg, iso 400
      makeSyntheticPhoto(5), // Sony ILCE-7M4, jpeg, iso 3200
    ];

    const byCamera = applyFilterAndSort(photos, {
      cameraModel: "Canon EOS R50",
    } as D14ListPhotosFilter);
    expect(byCamera.map((p) => p.id)).toEqual(["synth-0"]);

    const byNormalizedSony = applyFilterAndSort(photos, {
      cameraModel: "Sony ILCE-7M4",
    } as D14ListPhotosFilter);
    expect(byNormalizedSony.map((p) => p.id)).toEqual(["synth-1", "synth-5"]);

    const byIsoHigh = applyFilterAndSort(photos, {
      isoRange: "high",
    } as D14ListPhotosFilter);
    expect(byIsoHigh.map((p) => p.id)).toEqual(["synth-5"]);

    const byFormatCr3 = applyFilterAndSort(photos, {
      format: "cr3",
    } as D14ListPhotosFilter);
    expect(byFormatCr3.map((p) => p.id)).toEqual(["synth-0"]);

    const byLens = applyFilterAndSort(photos, {
      lens: "XF33mmF1.4 R LM WR",
    } as D14ListPhotosFilter);
    expect(byLens.map((p) => p.id)).toEqual(["synth-2"]);
  });
});

describe("ARCH-060: FilterBar + MetadataFacetStrip UI & granular slice isolation", () => {
  it("toggles facet bar, filters by Canon EOS R50 & CR3, clears cleanly, and ignores Develop edits", async () => {
    const storage = new MemoryStorage();
    const backend = createBrowserBackend({ storage, autoSeed: true });
    let filterBarRenderCount = 0;

    const DevelopDriver: React.FC = () => {
      const { setEditValue } = useDevelop();
      return (
        <button
          type="button"
          data-testid="driver-bump-exposure"
          onClick={() => setEditValue("exposure", 1.35)}
        >
          Bump Exposure
        </button>
      );
    };

    render(
      <DarkKnightProvider backend={backend}>
        <Profiler
          id="FilterBar"
          onRender={() => {
            filterBarRenderCount += 1;
          }}
        >
          <FilterBar />
        </Profiler>
        <DevelopDriver />
      </DarkKnightProvider>
    );

    await waitFor(() => {
      expect(screen.getByTestId("photo-count").textContent).toContain(
        "Showing 6 of 6 photos"
      );
    });

    // Verify FilterBar does NOT re-render on live Develop slider edits
    const rendersBeforeDevelop = filterBarRenderCount;
    fireEvent.click(screen.getByTestId("driver-bump-exposure"));
    expect(filterBarRenderCount).toBe(rendersBeforeDevelop);

    // Open Metadata Facet Strip
    const toggleBtn = screen.getByTestId("btn-toggle-metadata-facets");
    expect(toggleBtn.getAttribute("aria-pressed")).toBe("false");
    expect(screen.queryByTestId("metadata-facet-strip")).toBeNull();

    fireEvent.click(toggleBtn);
    expect(toggleBtn.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByTestId("metadata-facet-strip")).toBeTruthy();

    // Filter by Canon EOS R50 -> narrows to DK_005_Atrium_R50.CR3 (1 of 6)
    const canonBtn = screen.getByTestId("facet-camera-canon-eos-r50");
    fireEvent.click(canonBtn);
    await waitFor(() => {
      expect(screen.getByTestId("photo-count").textContent).toContain(
        "Showing 1 of 6 photos"
      );
    });
    expect(canonBtn.getAttribute("aria-pressed")).toBe("true");

    // Clicking active facet again toggles it off
    fireEvent.click(canonBtn);
    await waitFor(() => {
      expect(screen.getByTestId("photo-count").textContent).toContain(
        "Showing 6 of 6 photos"
      );
    });
    expect(canonBtn.getAttribute("aria-pressed")).toBe("false");

    // Filter by CR3 format -> narrows to 1 photo, then Clear Filters restores all 6
    const cr3Btn = screen.getByTestId("facet-format-cr3");
    fireEvent.click(cr3Btn);
    await waitFor(() => {
      expect(screen.getByTestId("photo-count").textContent).toContain(
        "Showing 1 of 6 photos"
      );
    });
    expect(cr3Btn.getAttribute("aria-pressed")).toBe("true");

    const clearBtn = screen.getByTestId("filter-clear");
    fireEvent.click(clearBtn);
    await waitFor(() => {
      expect(screen.getByTestId("photo-count").textContent).toContain(
        "Showing 6 of 6 photos"
      );
    });
    expect(cr3Btn.getAttribute("aria-pressed")).toBe("false");

    // ISO low (<=200) matches 4 of the 6 demo photos
    fireEvent.click(screen.getByTestId("facet-iso-low"));
    await waitFor(() => {
      expect(screen.getByTestId("photo-count").textContent).toContain(
        "Showing 4 of 6 photos"
      );
    });
  });
});

describe("ARCH-058: BatchExportModal Color Space selector & preset persistence", () => {
  const samplePhoto = {
    id: "p1",
    fileName: "DK_005_Atrium_R50.CR3",
    width: 1000,
    height: 1000,
  };

  it("defaults to sRGB and forwards Display P3 / Adobe RGB on submit", async () => {
    const onExportSingle = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();

    render(
      <BatchExportModal
        isOpen
        photos={[samplePhoto]}
        onClose={onClose}
        onExportSingle={onExportSingle}
      />
    );

    const select = screen.getByTestId(
      "select-export-color-space"
    ) as HTMLSelectElement;
    expect(select.value).toBe("srgb");

    fireEvent.change(select, { target: { value: "displayP3" } });
    expect(select.value).toBe("displayP3");

    fireEvent.click(screen.getByTestId("btn-confirm-export"));
    await waitFor(() => {
      expect(onExportSingle).toHaveBeenCalledTimes(1);
    });
    expect(onExportSingle).toHaveBeenCalledWith(
      "p1",
      expect.objectContaining({ colorSpace: "displayP3" })
    );

    fireEvent.change(select, { target: { value: "adobeRgb" } });
    fireEvent.click(screen.getByTestId("btn-confirm-export"));
    await waitFor(() => {
      expect(onExportSingle).toHaveBeenCalledTimes(2);
    });
    expect(onExportSingle).toHaveBeenLastCalledWith(
      "p1",
      expect.objectContaining({ colorSpace: "adobeRgb" })
    );
  });

  it("saves and restores colorSpace through Export Presets & browser backend", async () => {
    const storage = new MemoryStorage();
    const backend = createBrowserBackend({ storage, autoSeed: false });

    const created = await backend.createExportPreset({
      name: "Wide Print Master",
      format: "tiff16",
      quality: 100,
      maxEdge: null,
      namingTemplate: "{original}_p3",
      watermark: null,
      colorSpace: "adobeRgb",
    } as Parameters<typeof backend.createExportPreset>[0]);

    const listed = await backend.listExportPresets();
    const found = listed.find((p) => p.id === created.id) as
      | (ExportPresetRecord & { colorSpace?: string })
      | undefined;
    expect(found?.colorSpace).toBe("adobeRgb");

    const onSaveExportPreset = vi.fn().mockResolvedValue(created);
    render(
      <BatchExportModal
        isOpen
        photos={[samplePhoto]}
        onClose={vi.fn()}
        exportPresets={listed}
        onSaveExportPreset={onSaveExportPreset}
      />
    );

    const csSelect = screen.getByTestId(
      "select-export-color-space"
    ) as HTMLSelectElement;
    expect(csSelect.value).toBe("srgb");

    // Apply saved Adobe RGB preset -> restores select-export-color-space to adobeRgb
    fireEvent.change(screen.getByTestId("export-preset-select"), {
      target: { value: created.id },
    });
    expect(csSelect.value).toBe("adobeRgb");

    // Switch to Display P3 and save a new custom preset -> forwards colorSpace
    fireEvent.change(csSelect, { target: { value: "displayP3" } });
    fireEvent.click(screen.getByTestId("btn-save-export-preset-toggle"));
    fireEvent.change(screen.getByTestId("export-preset-name-input"), {
      target: { value: "Display P3 Web" },
    });
    fireEvent.click(screen.getByTestId("btn-confirm-save-export-preset"));

    await waitFor(() => {
      expect(onSaveExportPreset).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "Display P3 Web",
          colorSpace: "displayP3",
        })
      );
    });
  });
});
