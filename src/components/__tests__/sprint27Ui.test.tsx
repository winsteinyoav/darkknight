/**
 * @vitest-environment jsdom
 */
import React from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createBrowserBackend } from "../../services/backend";
import {
  DarkKnightProvider,
  useCatalog,
  useUi,
} from "../../store/useDarkKnightStore";
import * as storeTypes from "../../store/storeTypes";
import * as catalogStoreTypes from "../../store/catalogStoreTypes";
import * as developStoreTypes from "../../store/developStoreTypes";
import { Histogram } from "../Histogram";
import {
  VectorscopeCanvas,
  analyzeVectorscopePixels,
} from "../VectorscopeCanvas";
import {
  CatalogScanReportLocal,
  DuplicateReviewModal,
} from "../DuplicateReviewModal";
import {
  ContactSheetModal,
  ContactSheetOptionsLocal,
} from "../ContactSheetModal";
import { Toast } from "../Toast";
import type { HistogramData } from "../../engine/colorPipeline";

class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  get length(): number { return this.map.size; }
  clear(): void { this.map.clear(); }
  getItem(key: string): string | null { return this.map.get(key) ?? null; }
  key(index: number): string | null { return Array.from(this.map.keys())[index] ?? null; }
  removeItem(key: string): void { this.map.delete(key); }
  setItem(key: string, value: string): void { this.map.set(key, value); }
}

interface RecordedOps {
  strokeStyles: string[];
  fillStyles: string[];
  fillRects: number;
  strokeRects: number;
}

function makeSolidRgba(r: number, g: number, b: number, count = 200): Uint8Array {
  const buf = new Uint8Array(count * 4);
  for (let i = 0; i < count; i++) {
    const o = i << 2;
    buf[o] = r;
    buf[o + 1] = g;
    buf[o + 2] = b;
    buf[o + 3] = 255;
  }
  return buf;
}

function makeSampleHistogram(): HistogramData {
  const r = new Uint32Array(256);
  const g = new Uint32Array(256);
  const b = new Uint32Array(256);
  const luma = new Uint32Array(256);
  r[190] = 600;
  g[140] = 500;
  b[110] = 450;
  luma[150] = 550;
  return {
    r,
    g,
    b,
    luma,
    maxCount: 600,
    pixelCount: 1550,
    hasShadowClipping: false,
    hasHighlightClipping: false,
  };
}

let origGetContext: typeof HTMLCanvasElement.prototype.getContext;
let ops: RecordedOps;

beforeAll(() => {
  origGetContext = HTMLCanvasElement.prototype.getContext;
  ops = { strokeStyles: [], fillStyles: [], fillRects: 0, strokeRects: 0 };
  HTMLCanvasElement.prototype.getContext = vi.fn((id: string) => {
    if (id !== "2d") return null;
    let strokeStyle = "#000";
    let fillStyle = "#000";
    const noop = vi.fn();
    return {
      get strokeStyle() { return strokeStyle; },
      set strokeStyle(v: string) { strokeStyle = v; ops.strokeStyles.push(String(v)); },
      get fillStyle() { return fillStyle; },
      set fillStyle(v: string) { fillStyle = v; ops.fillStyles.push(String(v)); },
      lineWidth: 1,
      globalCompositeOperation: "source-over",
      font: "10px sans-serif",
      textAlign: "left",
      textBaseline: "alphabetic",
      setTransform: noop,
      fillRect: () => { ops.fillRects++; },
      strokeRect: () => { ops.strokeRects++; },
      clearRect: noop,
      beginPath: noop,
      moveTo: noop,
      lineTo: noop,
      closePath: noop,
      arc: noop,
      fill: noop,
      stroke: noop,
      fillText: noop,
      drawImage: noop,
      getImageData: (_x: number, _y: number, w: number, h: number) => ({
        width: w,
        height: h,
        data: new Uint8ClampedArray(w * h * 4),
      }),
    } as unknown as CanvasRenderingContext2D;
  }) as unknown as typeof HTMLCanvasElement.prototype.getContext;
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  ops.strokeStyles.length = 0;
  ops.fillStyles.length = 0;
  ops.fillRects = 0;
  ops.strokeRects = 0;
});

afterAll(() => {
  HTMLCanvasElement.prototype.getContext = origGetContext;
});

describe("ARCH-073: storeTypes.ts Modular Split & 100% Re-Export Parity", () => {
  it("re-exports all catalogStoreTypes and developStoreTypes runtime symbols identically", () => {
    expect(storeTypes.INITIAL_FILTERS).toBe(catalogStoreTypes.INITIAL_FILTERS);
    expect(storeTypes.checkHasActiveFilters).toBe(catalogStoreTypes.checkHasActiveFilters);
    expect(storeTypes.DEFAULT_SPOT_TOOL_DEFAULTS).toBe(developStoreTypes.DEFAULT_SPOT_TOOL_DEFAULTS);
    expect(storeTypes.getSliderLabel).toBe(developStoreTypes.getSliderLabel);
    expect(storeTypes.getMaskAdjustmentLabel).toBe(developStoreTypes.getMaskAdjustmentLabel);
    expect(storeTypes.getSliderLabel("exposure")).toBe("Exposure");
    expect(storeTypes.getMaskAdjustmentLabel("clarity")).toBe("Clarity");
  });
});

const HydrationProbe: React.FC = () => {
  const { isLoading, selectedPhotoId } = useCatalog();
  return (
    <div
      data-testid="provider-hydrated"
      data-ready={!isLoading && Boolean(selectedPhotoId) ? "true" : "false"}
    />
  );
};

async function waitForProviderHydration(): Promise<void> {
  await waitFor(() => {
    expect(screen.getByTestId("provider-hydrated").getAttribute("data-ready")).toBe("true");
  });
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("ARCH-070: Broadcast BT.709 Vectorscope & 123° Skin-Tone I-Line", () => {
  it("maps Rec.709 primaries to exact BT.709 angles and classifies skin-tone casts accurately", () => {
    const red = analyzeVectorscopePixels(makeSolidRgba(255, 0, 0, 16));
    const redDeg = ((Math.atan2(red.samples[0].cr2, red.samples[0].cb2) * 180) / Math.PI + 360) % 360;
    expect(redDeg).toBeCloseTo(102.9, 0);

    const blue = analyzeVectorscopePixels(makeSolidRgba(0, 0, 255, 16));
    const blueDeg = ((Math.atan2(blue.samples[0].cr2, blue.samples[0].cb2) * 180) / Math.PI + 360) % 360;
    expect(blueDeg).toBeCloseTo(354.8, 0);

    const green = analyzeVectorscopePixels(makeSolidRgba(0, 255, 0, 16));
    const greenDeg = ((Math.atan2(green.samples[0].cr2, green.samples[0].cb2) * 180) / Math.PI + 360) % 360;
    expect(greenDeg).toBeCloseTo(229.7, 0);

    // Neutral gray -> no skin tones
    expect(analyzeVectorscopePixels(makeSolidRgba(128, 128, 128)).skinHint.status).toBe("none");

    // Aligned skin tone (~123° I-line)
    const aligned = analyzeVectorscopePixels(makeSolidRgba(210, 150, 122));
    expect(aligned.skinHint.status).toBe("aligned");
    expect(aligned.skinHint.message).toBe("Skin tones aligned on I-line");

    // Green-cast skin tone (130° < deg <= 150°, here ~141.1°)
    const greenCast = analyzeVectorscopePixels(makeSolidRgba(210, 168, 120));
    expect(greenCast.skinHint.status).toBe("green-cast");
    expect(greenCast.skinHint.message).toContain("+Tint");

    // Magenta-cast skin tone (< 116°)
    const magentaCast = analyzeVectorscopePixels(makeSolidRgba(215, 138, 145));
    expect(magentaCast.skinHint.status).toBe("magenta-cast");
    expect(magentaCast.skinHint.message).toContain("-Tint");
  });

  it("renders VectorscopeCanvas with 123° I-line, 6 Rec.709 targets, and reactive skin-hint status", () => {
    const { rerender } = render(
      <VectorscopeCanvas pixels={makeSolidRgba(210, 150, 122)} />
    );

    const canvas = screen.getByTestId("vectorscope-canvas");
    expect(canvas.getAttribute("data-dpr")).toBeTruthy();
    expect(ops.strokeStyles).toContain("#e5a657"); // 123° Skin-Tone I-Line
    expect(ops.strokeRects).toBeGreaterThanOrEqual(6); // 6 Rec.709 target boxes
    expect(ops.fillRects).toBeGreaterThan(10); // Chroma scatter points

    const hint = screen.getByTestId("vectorscope-skin-hint");
    expect(hint.getAttribute("data-skin-status")).toBe("aligned");

    rerender(<VectorscopeCanvas pixels={makeSolidRgba(210, 168, 120)} />);
    expect(screen.getByTestId("vectorscope-skin-hint").getAttribute("data-skin-status")).toBe("green-cast");

    rerender(<VectorscopeCanvas pixels={makeSolidRgba(215, 138, 145)} />);
    expect(screen.getByTestId("vectorscope-skin-hint").getAttribute("data-skin-status")).toBe("magenta-cast");
  });

  it("switches Histogram to Vectorscope mode via btn-histogram-mode-vectorscope and back cleanly", async () => {
    const backend = createBrowserBackend({ storage: new MemoryStorage() });
    render(
      <DarkKnightProvider backend={backend}>
        <HydrationProbe />
        <Histogram data={makeSampleHistogram()} />
      </DarkKnightProvider>
    );

    await waitForProviderHydration();

    const vecBtn = await screen.findByTestId("btn-histogram-mode-vectorscope");
    expect(screen.getByTestId("develop-histogram").getAttribute("data-scope-mode")).toBe("overlay");

    fireEvent.click(vecBtn);
    await waitFor(() => {
      expect(vecBtn.getAttribute("aria-pressed")).toBe("true");
      expect(screen.getByTestId("develop-histogram").getAttribute("data-scope-mode")).toBe("vectorscope");
    });
    expect(screen.getByTestId("vectorscope-canvas")).toBeTruthy();
    expect(screen.getByTestId("vectorscope-skin-hint")).toBeTruthy();

    // Switch back to overlay
    fireEvent.click(screen.getByTestId("btn-scope-overlay"));
    await waitFor(() => {
      expect(screen.getByTestId("develop-histogram").getAttribute("data-scope-mode")).toBe("overlay");
      expect(screen.queryByTestId("vectorscope-canvas")).toBeNull();
    });
    await act(async () => {
      await Promise.resolve();
    });
  });
});

describe("ARCH-071: Lazy DuplicateReviewModal & Non-Destructive Keep Best", () => {
  const DuplicateHarness: React.FC = () => {
    const { allPhotos } = useCatalog();
    const { openDuplicateModal } = useUi();
    return (
      <>
        <HydrationProbe />
        <button type="button" data-testid="btn-open-duplicate-review" onClick={openDuplicateModal}>
          Dup
        </button>
        <DuplicateReviewModal />
        <Toast />
        <div data-testid="photo-flags-debug">
          {allPhotos.map((p) => `${p.id}:${p.flag}`).join(",")}
        </div>
      </>
    );
  };

  it("scans catalog, displays summary & offline count, and non-destructively rejects non-best duplicates", async () => {
    const baseBackend = createBrowserBackend({ storage: new MemoryStorage() });
    const seeded = await baseBackend.listPhotos();
    const keepId = seeded[0].id;
    const dupId = seeded[1].id;

    const mockReport: CatalogScanReportLocal = {
      scannedCount: seeded.length,
      duplicateGroupCount: 1,
      burstGroupCount: 0,
      offlineCount: 1,
      offlinePhotoIds: [seeded[2].id],
      groups: [
        {
          id: "g1",
          kind: "duplicate",
          photoIds: [keepId, dupId],
          bestPhotoId: keepId,
          similarityPct: 98,
          maxHammingDistance: 1,
        },
      ],
      durationMs: 7,
    };

    const customBackend = Object.assign(Object.create(Object.getPrototypeOf(baseBackend)), baseBackend, {
      scanCatalogDuplicatesAndIntegrity: vi.fn().mockResolvedValue(mockReport),
    });

    render(
      <DarkKnightProvider backend={customBackend}>
        <DuplicateHarness />
      </DarkKnightProvider>
    );

    await waitForProviderHydration();

    fireEvent.click(await screen.findByTestId("btn-open-duplicate-review"));
    const modal = await screen.findByTestId("duplicate-review-modal");
    expect(modal.getAttribute("role")).toBe("dialog");

    fireEvent.click(screen.getByTestId("btn-run-duplicate-scan"));

    await waitFor(() => {
      expect(screen.getByTestId("duplicate-group-g1")).toBeTruthy();
    });
    expect(screen.getByTestId("duplicate-scan-summary").textContent).toContain("1 duplicate group");
    expect(screen.getByTestId("offline-integrity-count").getAttribute("data-offline-count")).toBe("1");

    fireEvent.click(screen.getByTestId(`btn-throw-${dupId}`));
    fireEvent.click(screen.getByTestId("btn-apply-group-g1"));

    await waitFor(() => {
      const flags = screen.getByTestId("photo-flags-debug").textContent ?? "";
      expect(flags).toContain(`${dupId}:reject`);
      expect(flags).toContain(`${keepId}:pick`);
    });
    expect(screen.getByTestId("status-toast").textContent).toContain("Culling decisions applied");
    await act(async () => {
      await Promise.resolve();
    });
  });
});

describe("ARCH-072: Lazy ContactSheetModal & Export Toast Flow", () => {
  const ContactSheetHarness: React.FC = () => {
    const { openContactSheetModal } = useUi();
    return (
      <>
        <HydrationProbe />
        <button type="button" data-testid="btn-open-contact-sheet" onClick={openContactSheetModal}>
          Contact
        </button>
        <ContactSheetModal />
        <Toast />
      </>
    );
  };

  it("configures grid, paper, theme, title, toggles and exports cleanly with export-toast", async () => {
    const baseBackend = createBrowserBackend({ storage: new MemoryStorage() });
    const capturedCalls: ContactSheetOptionsLocal[] = [];
    const customBackend = Object.assign(Object.create(Object.getPrototypeOf(baseBackend)), baseBackend, {
      exportContactSheet: vi.fn(async (opts: ContactSheetOptionsLocal) => {
        capturedCalls.push(opts);
        return {
          outputPath: "studio-proof-2x2-square.jpg",
          width: 2400,
          height: 2400,
          photoCount: opts.photoIds.length,
          fileSize: 642000,
          format: "jpeg",
        };
      }),
    });

    render(
      <DarkKnightProvider backend={customBackend}>
        <ContactSheetHarness />
      </DarkKnightProvider>
    );

    await waitForProviderHydration();

    fireEvent.click(await screen.findByTestId("btn-open-contact-sheet"));
    const modal = await screen.findByTestId("contact-sheet-modal");
    expect(modal.getAttribute("role")).toBe("dialog");

    fireEvent.change(screen.getByTestId("select-contact-grid"), { target: { value: "2x2" } });
    fireEvent.change(screen.getByTestId("select-contact-paper"), { target: { value: "square" } });
    fireEvent.change(screen.getByTestId("select-contact-theme"), { target: { value: "dark" } });
    fireEvent.change(screen.getByTestId("input-contact-title"), { target: { value: "Autumn Client Proofs" } });
    fireEvent.click(screen.getByTestId("toggle-contact-filenames"));
    fireEvent.click(screen.getByTestId("toggle-contact-ratings"));

    fireEvent.click(screen.getByTestId("btn-confirm-contact-sheet"));

    await waitFor(() => {
      expect(capturedCalls.length).toBe(1);
    });
    expect(capturedCalls[0]).toMatchObject({
      grid: "2x2",
      paper: "square",
      theme: "dark",
      title: "Autumn Client Proofs",
      showFilenames: false,
      showRatings: false,
    });
    expect(capturedCalls[0].photoIds.length).toBe(4);

    // Modal closed & export-toast emitted
    await waitFor(() => {
      expect(screen.queryByTestId("contact-sheet-modal")).toBeNull();
      expect(screen.getByTestId("export-toast")).toBeTruthy();
    });
    expect(screen.getByTestId("export-toast").textContent).toContain("Contact sheet exported");
    await act(async () => {
      await Promise.resolve();
    });
  });
});
