import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  Histogram,
  computeClippingChannelColor,
} from "../Histogram";
import {
  DetailLoupePreview,
  nearestNeighborScaleRgba,
} from "../DetailLoupePreview";
import { BatchExportModal } from "../BatchExportModal";
import {
  AUTO_ENHANCE_INT_KEYS,
  interpolateAutoEnhanceEdits,
} from "../../store/developWorkflowActions";
import {
  VALID_EXPORT_FORMATS,
  isExportFormat,
  sanitizeCreateExportPresetInput,
} from "../../types/denoiseExportPresets";
import {
  formatExportFilename,
  getFormatExtension,
} from "../../types/studioExport";
import {
  encodeRgbaToTiff16Blob,
  formatBatchExportFilename,
} from "../../services/backend/browserExport";
import {
  ClipChannelColor,
  createDefaultEditSettings,
} from "../../types/darkknight";
import type { HistogramData } from "../../engine/colorPipeline";

const mockToggleShadow = vi.fn();
const mockToggleHighlight = vi.fn();

vi.mock("../../store/useDarkKnightStore", () => ({
  useViewport: () => ({
    showShadowClipping: false,
    showHighlightClipping: false,
    toggleShadowClipping: mockToggleShadow,
    toggleHighlightClipping: mockToggleHighlight,
  }),
  useDevelop: () => ({
    activeEdits: createDefaultEditSettings(),
    updateEditPatch: vi.fn(),
  }),
}));

vi.mock("../../store/histogramChannel", () => ({
  useHistogramData: () => null,
}));

function createMockCanvas2dContext(): CanvasRenderingContext2D {
  const noop = vi.fn();
  return {
    fillStyle: "#000000",
    strokeStyle: "#000000",
    lineWidth: 1,
    globalCompositeOperation: "source-over",
    globalAlpha: 1,
    font: "10px sans-serif",
    textAlign: "left",
    textBaseline: "alphabetic",
    imageSmoothingEnabled: true,
    imageSmoothingQuality: "high",
    clearRect: noop,
    fillRect: noop,
    strokeRect: noop,
    beginPath: noop,
    moveTo: noop,
    lineTo: noop,
    closePath: noop,
    arc: noop,
    rect: noop,
    clip: noop,
    fill: noop,
    stroke: noop,
    save: noop,
    restore: noop,
    scale: noop,
    translate: noop,
    setTransform: noop,
    drawImage: noop,
    fillText: noop,
    strokeText: noop,
    putImageData: noop,
    createImageData: (w: number, h: number) =>
      ({
        width: w,
        height: h,
        data: new Uint8ClampedArray(Math.max(0, w * h * 4)),
        colorSpace: "srgb",
      }) as ImageData,
    getImageData: (_x: number, _y: number, w: number, h: number) =>
      ({
        width: w,
        height: h,
        data: new Uint8ClampedArray(Math.max(0, w * h * 4)),
        colorSpace: "srgb",
      }) as ImageData,
  } as unknown as CanvasRenderingContext2D;
}

let originalGetContext: typeof HTMLCanvasElement.prototype.getContext;

beforeAll(() => {
  originalGetContext = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = vi.fn((contextId: string) =>
    contextId === "2d" ? createMockCanvas2dContext() : null
  ) as unknown as typeof HTMLCanvasElement.prototype.getContext;
});

afterAll(() => {
  HTMLCanvasElement.prototype.getContext = originalGetContext;
});

function makeHistogram(opts?: {
  shadow?: [number, number, number];
  highlight?: [number, number, number];
  pixelCount?: number;
}): HistogramData {
  const r = new Uint32Array(256);
  const g = new Uint32Array(256);
  const b = new Uint32Array(256);
  const luma = new Uint32Array(256);
  const mid = 500;
  r[128] = mid;
  g[128] = mid;
  b[128] = mid;
  luma[128] = mid;

  if (opts?.shadow) {
    r[0] = opts.shadow[0];
    g[0] = opts.shadow[1];
    b[0] = opts.shadow[2];
  }
  if (opts?.highlight) {
    r[255] = opts.highlight[0];
    g[255] = opts.highlight[1];
    b[255] = opts.highlight[2];
  }

  return {
    r,
    g,
    b,
    luma,
    maxCount: mid,
    pixelCount: opts?.pixelCount ?? 1000,
    hasShadowClipping: Boolean(
      opts?.shadow && opts.shadow.some((v) => v > 0)
    ),
    hasHighlightClipping: Boolean(
      opts?.highlight && opts.highlight.some((v) => v > 0)
    ),
  };
}

describe("ARCH-029: Per-Channel RGB Histogram Clipping Triangles", () => {
  const cases: ReadonlyArray<
    [boolean, boolean, boolean, ClipChannelColor]
  > = [
    [false, false, false, "none"],
    [true, false, false, "red"],
    [false, true, false, "green"],
    [false, false, true, "blue"],
    [true, true, false, "yellow"],
    [false, true, true, "cyan"],
    [true, false, true, "magenta"],
    [true, true, true, "white"],
  ];

  it("maps all 8 RGB clipping bit combinations to exact standard indicator colors", () => {
    for (const [r, g, b, expected] of cases) {
      expect(computeClippingChannelColor(r, g, b)).toBe(expected);
    }
  });

  it("exposes data-shadow-clip-color and data-highlight-clip-color on clipping buttons while preserving toggle clicks", () => {
    mockToggleShadow.mockClear();
    mockToggleHighlight.mockClear();

    const hist = makeHistogram({
      shadow: [0, 0, 24], // blue shadow clip
      highlight: [40, 35, 0], // yellow (R+G) highlight clip
    });

    render(<Histogram data={hist} />);

    const shadowBtn = screen.getByTestId("btn-clip-shadows");
    const highlightBtn = screen.getByTestId("btn-clip-highlights");

    expect(shadowBtn.getAttribute("data-shadow-clip-color")).toBe("blue");
    expect(highlightBtn.getAttribute("data-highlight-clip-color")).toBe("yellow");

    fireEvent.click(shadowBtn);
    fireEvent.click(highlightBtn);
    expect(mockToggleShadow).toHaveBeenCalledTimes(1);
    expect(mockToggleHighlight).toHaveBeenCalledTimes(1);
  });
});

describe("ARCH-029: DetailLoupePreview 1:1 / 2:1 / 4:1 Magnification", () => {
  it("defaults to 1:1 and switches crisply across 1x, 2x, and 4x zoom levels", () => {
    render(
      <DetailLoupePreview
        photoId="photo-1"
        previewUrl={null}
        edits={createDefaultEditSettings()}
      />
    );

    const canvas = screen.getByTestId("detail-loupe-canvas");
    const btn1x = screen.getByTestId("btn-loupe-zoom-1x");
    const btn2x = screen.getByTestId("btn-loupe-zoom-2x");
    const btn4x = screen.getByTestId("btn-loupe-zoom-4x");

    expect(canvas.getAttribute("data-loupe-zoom")).toBe("1");
    expect(btn1x.getAttribute("aria-pressed")).toBe("true");
    expect(btn2x.getAttribute("aria-pressed")).toBe("false");
    expect(btn4x.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(btn2x);
    expect(canvas.getAttribute("data-loupe-zoom")).toBe("2");
    expect(btn2x.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText("2:1 Detail Preview")).toBeTruthy();

    fireEvent.click(btn4x);
    expect(canvas.getAttribute("data-loupe-zoom")).toBe("4");
    expect(btn4x.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText("4:1 Detail Preview")).toBeTruthy();

    fireEvent.click(btn1x);
    expect(canvas.getAttribute("data-loupe-zoom")).toBe("1");
  });

  it("nearestNeighborScaleRgba replicates exact pixel blocks with zero bilinear blending", () => {
    // 2x2 distinct RGB pixels -> 4x4 (2x magnification)
    const src = new Uint8ClampedArray([
      255, 0, 0, 255,   0, 255, 0, 255,
      0, 0, 255, 255,   255, 255, 0, 255,
    ]);
    const scaled = nearestNeighborScaleRgba(src, 2, 2, 4, 4);
    expect(scaled.length).toBe(4 * 4 * 4);
    // Top-left 2x2 block must all be pure red (255,0,0,255)
    for (const [x, y] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
      const o = (y * 4 + x) * 4;
      expect(Array.from(scaled.slice(o, o + 4))).toEqual([255, 0, 0, 255]);
    }
    // Bottom-right 2x2 block must all be pure yellow (255,255,0,255)
    for (const [x, y] of [[2, 2], [3, 2], [2, 3], [3, 3]]) {
      const o = (y * 4 + x) * 4;
      expect(Array.from(scaled.slice(o, o + 4))).toEqual([255, 255, 0, 255]);
    }
  });
});

describe("ARCH-029: Auto Enhance 0%–150% Amount Interpolation & Rust i32 Rounding Guardrail", () => {
  const baseline = createDefaultEditSettings();
  baseline.temperature = 5;
  baseline.exposure = 0.2;
  baseline.contrast = 10;

  const target = {
    ...baseline,
    temperature: -18,
    tint: 9,
    exposure: 0.95,
    contrast: 27,
    highlights: -43,
    shadows: 37,
    whites: 21,
    blacks: -19,
    clarity: 13,
    vibrance: 23,
    saturation: 7,
    dehaze: 11,
  };

  it("restores exact baseline at 0%, exact target at 100%, and amplifies proportionally at 150%", () => {
    const at0 = interpolateAutoEnhanceEdits(baseline, target, 0);
    expect(at0.temperature).toBe(baseline.temperature);
    expect(at0.exposure).toBe(baseline.exposure);
    expect(at0.contrast).toBe(baseline.contrast);
    expect(at0.highlights).toBe(0);

    const at100 = interpolateAutoEnhanceEdits(baseline, target, 100);
    expect(at100.temperature).toBe(target.temperature);
    expect(at100.exposure).toBe(target.exposure);
    expect(at100.highlights).toBe(target.highlights);
    expect(at100.shadows).toBe(target.shadows);

    const at150 = interpolateAutoEnhanceEdits(baseline, target, 150);
    // 0.2 + (0.95 - 0.2) * 1.5 = 1.325 -> rounded to 2 dp = 1.33
    expect(at150.exposure).toBe(1.33);
    expect(at150.highlights).toBe(Math.round(-43 * 1.5));
    expect(at150.shadows).toBe(Math.round(37 * 1.5));
  });

  it("strictly rounds EVERY integer slider to an exact integer at fractional amounts (e.g. 135%) so Rust i32 IPC never fails", () => {
    for (const amount of [0, 35, 75, 100, 135, 145, 150]) {
      const interpolated = interpolateAutoEnhanceEdits(baseline, target, amount);
      for (const key of AUTO_ENHANCE_INT_KEYS) {
        const val = interpolated[key];
        expect(
          Number.isInteger(val),
          `Expected ${key} at amount=${amount}% to be integer, got ${val}`
        ).toBe(true);
      }
      // Exposure stays fractional (rounded to at most 2 decimal places)
      expect(
        Math.abs(interpolated.exposure * 100 - Math.round(interpolated.exposure * 100))
      ).toBeLessThan(1e-6);
    }

    // Extreme clamping test at 150%
    const extremeTarget = {
      ...baseline,
      highlights: -85,
      shadows: 90,
      exposure: 4.5,
    };
    const clamped150 = interpolateAutoEnhanceEdits(baseline, extremeTarget, 150);
    expect(clamped150.highlights).toBe(-100);
    expect(clamped150.shadows).toBe(100);
    expect(clamped150.exposure).toBe(5);
  });
});

describe("ARCH-026: TIFF 16-bit Export Format, Preset Sanitization & EXIF Toggle", () => {
  it("preserves tiff16 in VALID_EXPORT_FORMATS and sanitizeCreateExportPresetInput without downgrading to jpeg", () => {
    expect(VALID_EXPORT_FORMATS.has("tiff16")).toBe(true);
    expect(isExportFormat("tiff16")).toBe(true);

    const sanitized = sanitizeCreateExportPresetInput({
      name: "Print Master 16-bit",
      format: "tiff16",
      quality: 100,
      maxEdge: null,
      namingTemplate: "{original}_master",
      watermark: null,
    });
    expect(sanitized.format).toBe("tiff16");
    expect(getFormatExtension("tiff16")).toBe("tif");
    expect(
      formatExportFilename("{original}_master", "IMG_0042.CR3", 1, "2026-06-01", "tiff16")
    ).toBe("IMG_0042_master.tif");
    expect(
      formatBatchExportFilename(
        {
          id: "p1",
          fileName: "IMG_0042.CR3",
          filePath: "/IMG_0042.CR3",
          folderPath: "/",
          format: "cr3",
          width: 4000,
          height: 3000,
          fileSize: 1000,
          capturedAt: "2026-06-01T00:00:00Z",
          importedAt: "2026-06-01T00:00:00Z",
          rating: 0,
          flag: "none",
          colorLabel: "none",
          exif: {
            cameraMake: "Canon",
            cameraModel: "EOS R5",
            lens: "RF 50mm F1.2L",
            iso: 100,
            shutterSpeed: "1/250",
            aperture: 2.8,
            focalLength: 50,
          },
          edits: createDefaultEditSettings(),
          isVirtualCopy: false,
          parentPhotoId: null,
          copyName: null,
        },
        "{original}_print",
        1,
        "tiff16"
      )
    ).toBe("IMG_0042_print.tif");
  });

  it("encodeRgbaToTiff16Blob emits a valid little-endian 16-bit RGB uncompressed TIFF", async () => {
    const rgba = new Uint8ClampedArray([
      255, 128, 0, 255,
      10, 20, 30, 255,
    ]);
    const blob = encodeRgbaToTiff16Blob(rgba, 2, 1);
    expect(blob.type).toBe("image/tiff");
    expect(blob.size).toBe(170);

    const ab = await new Promise<ArrayBuffer>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as ArrayBuffer);
      reader.onerror = () => reject(reader.error ?? new Error("FileReader failed"));
      reader.readAsArrayBuffer(blob);
    });
    const view = new DataView(ab);
    const bytes = new Uint8Array(ab);

    // Header: "II" + magic 42 + IFD offset 8
    expect(bytes[0]).toBe(0x49);
    expect(bytes[1]).toBe(0x49);
    expect(view.getUint16(2, true)).toBe(42);
    expect(view.getUint32(4, true)).toBe(8);

    // First pixel expanded to 16-bit (offset 158): R=65535, G=128*257=32896, B=0
    expect(view.getUint16(158, true)).toBe(65535);
    expect(view.getUint16(160, true)).toBe(128 * 257);
    expect(view.getUint16(162, true)).toBe(0);
    // Total size: 158 header/IFD/tags + 2*1*6 pixel bytes = 170
    expect(ab.byteLength).toBe(170);
  });

  it("BatchExportModal renders TIFF 16-bit format button, swaps .tif, disables quality slider, and passes includeExif", async () => {
    const onExportSingle = vi.fn().mockResolvedValue(undefined);

    render(
      <BatchExportModal
        isOpen
        photos={[
          {
            id: "photo-1",
            fileName: "DSC_1234.CR3",
            width: 6000,
            height: 4000,
          },
        ]}
        onClose={vi.fn()}
        onExportSingle={onExportSingle}
      />
    );

    const tiffBtn = screen.getByTestId("export-format-tiff16");
    const qualitySlider = screen.getByTestId("export-quality-slider") as HTMLInputElement;
    const filenameInput = screen.getByTestId("export-filename-input") as HTMLInputElement;
    const exifCheckbox = screen.getByTestId("toggle-export-include-exif") as HTMLInputElement;

    expect(exifCheckbox.checked).toBe(true);
    expect(qualitySlider.disabled).toBe(false);

    fireEvent.click(tiffBtn);
    expect(filenameInput.value).toMatch(/\.tif$/i);
    expect(qualitySlider.disabled).toBe(true);

    // Toggle EXIF off and submit
    fireEvent.click(exifCheckbox);
    expect(exifCheckbox.checked).toBe(false);

    fireEvent.click(screen.getByTestId("btn-confirm-export"));

    await waitFor(() => {
      expect(onExportSingle).toHaveBeenCalledTimes(1);
    });
    expect(onExportSingle).toHaveBeenCalledWith(
      "photo-1",
      expect.objectContaining({
        format: "tiff16",
        includeExif: false,
        outputPath: "DSC_1234_edited.tif",
      })
    );
  });
});
