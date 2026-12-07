import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildMinimalJpeg,
  buildSyntheticCr3Buffer,
  parseCr3Buffer,
} from "../../engine/cr3Parser";
import * as previewImageCache from "../../engine/previewImageCache";
import { createBrowserBackend, registerCr3Parser } from "../backend";
import {
  fallbackParseCr3Buffer,
  jpegHasExifOrientation,
  readJpegExifOrientation,
  shouldApplyManualOrientation,
} from "../backend/browserCr3Import";
import {
  applyOrientationTransform,
  computeOrientedDimensions,
  downscaleImportedDataUrl,
} from "../backend/browserMediaResize";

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

function concatBytes(...chunks: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const out = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

/** Builds a valid minimal JPEG with an APP1 (`Exif\0\0`) IFD0 containing tag `0x0112`. */
function buildJpegWithExifOrientation(
  width: number,
  height: number,
  orientation: number,
  byteOrder: "II" | "MM" = "II"
): Uint8Array<ArrayBuffer> {
  const le = byteOrder === "II";
  const tiff = new Uint8Array(26);
  const dv = new DataView(tiff.buffer);
  tiff[0] = le ? 0x49 : 0x4d;
  tiff[1] = le ? 0x49 : 0x4d;
  dv.setUint16(2, 42, le);
  dv.setUint32(4, 8, le); // IFD0 offset
  dv.setUint16(8, 1, le); // 1 entry
  dv.setUint16(10, 0x0112, le); // Orientation tag
  dv.setUint16(12, 3, le); // SHORT
  dv.setUint32(14, 1, le); // count = 1
  dv.setUint16(18, orientation, le);
  dv.setUint32(22, 0, le); // next IFD = 0

  const exifHeader = new Uint8Array([0x45, 0x78, 0x69, 0x66, 0x00, 0x00]);
  const segLen = 2 + exifHeader.length + tiff.length;
  const app1 = concatBytes(
    new Uint8Array([0xff, 0xe1, (segLen >> 8) & 0xff, segLen & 0xff]),
    exifHeader,
    tiff
  );

  const base = buildMinimalJpeg(width, height);
  // Insert APP1 right after SOI (0xFF 0xD8)
  return concatBytes(base.subarray(0, 2), app1, base.subarray(2));
}

type Matrix6 = [number, number, number, number, number, number];

function applyMatrixPoint(m: Matrix6, x: number, y: number): [number, number] {
  const [a, b, c, d, e, f] = m;
  return [a * x + c * y + e, b * x + d * y + f];
}

function installBrowserCanvasStub(natW: number, natH: number) {
  vi.spyOn(previewImageCache, "isJsdomEnv").mockReturnValue(false);

  const OriginalImage = globalThis.Image;
  class StubImage {
    naturalWidth = natW;
    naturalHeight = natH;
    width = natW;
    height = natH;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    set src(_value: string) {
      queueMicrotask(() => this.onload?.());
    }
  }
  Object.defineProperty(globalThis, "Image", {
    value: StubImage,
    configurable: true,
    writable: true,
  });

  const renders: Array<{
    canvasWidth: number;
    canvasHeight: number;
    transforms: Matrix6[];
    drawArgs: Array<[number, number, number, number]>;
    mimeType: string;
  }> = [];

  const origCreateElement = document.createElement.bind(document);
  vi.spyOn(document, "createElement").mockImplementation(((tagName: string) => {
    if (tagName.toLowerCase() !== "canvas") {
      return origCreateElement(tagName);
    }
    const record = {
      canvasWidth: 0,
      canvasHeight: 0,
      transforms: [] as Matrix6[],
      drawArgs: [] as Array<[number, number, number, number]>,
      mimeType: "",
    };
    const fakeCtx = {
      imageSmoothingEnabled: false,
      imageSmoothingQuality: "low",
      transform(a: number, b: number, c: number, d: number, e: number, f: number) {
        record.transforms.push([a, b, c, d, e, f]);
      },
      drawImage(_img: unknown, dx: number, dy: number, dw: number, dh: number) {
        record.drawArgs.push([dx, dy, dw, dh]);
      },
    };
    const fakeCanvas = {
      get width() {
        return record.canvasWidth;
      },
      set width(v: number) {
        record.canvasWidth = v;
      },
      get height() {
        return record.canvasHeight;
      },
      set height(v: number) {
        record.canvasHeight = v;
      },
      getContext(type: string) {
        return type === "2d" ? fakeCtx : null;
      },
      toDataURL(mime = "image/jpeg") {
        record.mimeType = mime;
        renders.push(record);
        return `data:${mime};base64,ROTATED_${record.canvasWidth}x${record.canvasHeight}`;
      },
    };
    return fakeCanvas as unknown as HTMLCanvasElement;
  }) as typeof document.createElement);

  return {
    renders,
    restore() {
      Object.defineProperty(globalThis, "Image", {
        value: OriginalImage,
        configurable: true,
        writable: true,
      });
    },
  };
}

afterEach(() => {
  registerCr3Parser((bytes) => parseCr3Buffer(bytes));
  vi.restoreAllMocks();
});

describe("Track C — EXIF Orientation Dimension & Canvas Affine Transform Math (1..8)", () => {
  it("computes oriented dimensions accurately for orientations 1..8 and invalid inputs", () => {
    for (const ori of [1, 2, 3, 4]) {
      expect(computeOrientedDimensions(1620, 1080, ori)).toEqual({
        width: 1620,
        height: 1080,
        swapped: false,
      });
    }
    for (const ori of [5, 6, 7, 8]) {
      expect(computeOrientedDimensions(1620, 1080, ori)).toEqual({
        width: 1080,
        height: 1620,
        swapped: true,
      });
    }
    expect(computeOrientedDimensions(1620, 1080, undefined)).toEqual({
      width: 1620,
      height: 1080,
      swapped: false,
    });
    expect(computeOrientedDimensions(1620, 1080, 0)).toEqual({
      width: 1620,
      height: 1080,
      swapped: false,
    });
    expect(computeOrientedDimensions(1620, 1080, 9)).toEqual({
      width: 1620,
      height: 1080,
      swapped: false,
    });
  });

  it("applies exact EXIF 1..8 affine transforms mapping all 4 source corners onto oriented canvas", () => {
    const drawW = 160;
    const drawH = 100;

    const expected: Record<
      number,
      {
        matrix: Matrix6 | null;
        tl: [number, number];
        tr: [number, number];
        bl: [number, number];
        br: [number, number];
      }
    > = {
      1: { matrix: null, tl: [0, 0], tr: [160, 0], bl: [0, 100], br: [160, 100] },
      2: { matrix: [-1, 0, 0, 1, 160, 0], tl: [160, 0], tr: [0, 0], bl: [160, 100], br: [0, 100] },
      3: { matrix: [-1, 0, 0, -1, 160, 100], tl: [160, 100], tr: [0, 100], bl: [160, 0], br: [0, 0] },
      4: { matrix: [1, 0, 0, -1, 0, 100], tl: [0, 100], tr: [160, 100], bl: [0, 0], br: [160, 0] },
      5: { matrix: [0, 1, 1, 0, 0, 0], tl: [0, 0], tr: [0, 160], bl: [100, 0], br: [100, 160] },
      6: { matrix: [0, 1, -1, 0, 100, 0], tl: [100, 0], tr: [100, 160], bl: [0, 0], br: [0, 160] },
      7: { matrix: [0, -1, -1, 0, 100, 160], tl: [100, 160], tr: [100, 0], bl: [0, 160], br: [0, 0] },
      8: { matrix: [0, -1, 1, 0, 0, 160], tl: [0, 160], tr: [0, 0], bl: [100, 160], br: [100, 0] },
    };

    for (let ori = 1; ori <= 8; ori++) {
      const { width: canvasW, height: canvasH } = computeOrientedDimensions(drawW, drawH, ori);
      const transformSpy = vi.fn();
      const ctx = { transform: transformSpy } as unknown as CanvasRenderingContext2D;

      applyOrientationTransform(ctx, canvasW, canvasH, ori);

      const spec = expected[ori];
      if (spec.matrix === null) {
        expect(transformSpy).not.toHaveBeenCalled();
      } else {
        expect(transformSpy).toHaveBeenCalledTimes(1);
        expect(transformSpy).toHaveBeenCalledWith(...spec.matrix);
        const m = transformSpy.mock.calls[0] as Matrix6;
        expect(applyMatrixPoint(m, 0, 0)).toEqual(spec.tl);
        expect(applyMatrixPoint(m, drawW, 0)).toEqual(spec.tr);
        expect(applyMatrixPoint(m, 0, drawH)).toEqual(spec.bl);
        expect(applyMatrixPoint(m, drawW, drawH)).toEqual(spec.br);
      }
    }
  });
});

describe("Track C — JPEG APP1 EXIF Orientation Guard & Double-Rotation Prevention", () => {
  it("detects absence vs presence of non-1 APP1 EXIF orientation in both II and MM byte orders", () => {
    const plainPrvw = buildMinimalJpeg(1620, 1080);
    expect(readJpegExifOrientation(plainPrvw)).toBeNull();
    expect(jpegHasExifOrientation(plainPrvw)).toBe(false);
    expect(shouldApplyManualOrientation(plainPrvw, 6)).toBe(true);
    expect(shouldApplyManualOrientation(plainPrvw, 8)).toBe(true);
    expect(shouldApplyManualOrientation(plainPrvw, 3)).toBe(true);
    expect(shouldApplyManualOrientation(plainPrvw, 1)).toBe(false);
    expect(shouldApplyManualOrientation(plainPrvw, undefined)).toBe(false);

    // Embedded JPEG explicitly tagged Orientation=1 still requires CR3 CMT1 manual rotation
    const app1NormalLE = buildJpegWithExifOrientation(1620, 1080, 1, "II");
    expect(readJpegExifOrientation(app1NormalLE)).toBe(1);
    expect(jpegHasExifOrientation(app1NormalLE)).toBe(false);
    expect(shouldApplyManualOrientation(app1NormalLE, 6)).toBe(true);

    // Embedded JPEG already carrying Orientation=6 (LE & BE) suppresses manual rotation
    const app1Rot6LE = buildJpegWithExifOrientation(1620, 1080, 6, "II");
    const app1Rot6BE = buildJpegWithExifOrientation(1620, 1080, 6, "MM");
    expect(readJpegExifOrientation(app1Rot6LE)).toBe(6);
    expect(readJpegExifOrientation(app1Rot6BE)).toBe(6);
    expect(jpegHasExifOrientation(app1Rot6LE)).toBe(true);
    expect(jpegHasExifOrientation(app1Rot6BE)).toBe(true);
    expect(shouldApplyManualOrientation(app1Rot6LE, 6)).toBe(false);
    expect(shouldApplyManualOrientation(app1Rot6BE, 6)).toBe(false);

    const app1Rot8BE = buildJpegWithExifOrientation(1620, 1080, 8, "MM");
    expect(readJpegExifOrientation(app1Rot8BE)).toBe(8);
    expect(jpegHasExifOrientation(app1Rot8BE)).toBe(true);
    expect(shouldApplyManualOrientation(app1Rot8BE, 8)).toBe(false);
  });
});

describe("Track C — Fallback CR3 Parser Orientation Extraction & Upright Browser Import", () => {
  it("extracts CMT1 TIFF tag 0x0112 orientation in fallbackParseCr3Buffer across II/MM byte orders", () => {
    for (const byteOrder of ["II", "MM"] as const) {
      for (const orientation of [1, 3, 6, 8]) {
        const cr3 = buildSyntheticCr3Buffer({
          byteOrder,
          orientation,
          width: 6000,
          height: 4000,
          previewJpeg: buildMinimalJpeg(1620, 1080),
        });
        const fullParsed = parseCr3Buffer(cr3);
        const fallbackParsed = fallbackParseCr3Buffer(cr3);
        expect(fallbackParsed.isCr3).toBe(true);
        expect(fallbackParsed.orientation).toBe(orientation);
        expect(fallbackParsed.orientation).toBe(fullParsed.orientation);
      }
    }
  });

  it("re-encodes both preview and thumbnail upright in downscaleImportedDataUrl even when <=2048px", async () => {
    const stub = installBrowserCanvasStub(1620, 1080);
    try {
      const rot6 = await downscaleImportedDataUrl(
        "data:image/jpeg;base64,RAW_LANDSCAPE",
        "image/jpeg",
        1620,
        1080,
        "IMG_R50_Portrait.CR3",
        null,
        6
      );
      expect(rot6.width).toBe(1080);
      expect(rot6.height).toBe(1620);
      expect(rot6.previewDataUrl).toBe("data:image/jpeg;base64,ROTATED_1080x1620");
      expect(rot6.thumbnailDataUrl).toBe("data:image/jpeg;base64,ROTATED_267x400");
      expect(stub.renders.length).toBe(2);
      expect(stub.renders[0].transforms).toEqual([[0, 1, -1, 0, 1080, 0]]);
      expect(stub.renders[0].drawArgs).toEqual([[0, 0, 1620, 1080]]);
      expect(stub.renders[1].transforms).toEqual([[0, 1, -1, 0, 267, 0]]);
      expect(stub.renders[1].drawArgs).toEqual([[0, 0, 400, 267]]);

      stub.renders.length = 0;
      const rot8 = await downscaleImportedDataUrl(
        "data:image/jpeg;base64,RAW_LANDSCAPE",
        "image/jpeg",
        1620,
        1080,
        "IMG_R50_CCW.CR3",
        null,
        8
      );
      expect(rot8.width).toBe(1080);
      expect(rot8.height).toBe(1620);
      expect(stub.renders[0].transforms).toEqual([[0, -1, 1, 0, 0, 1620]]);

      stub.renders.length = 0;
      const rot3 = await downscaleImportedDataUrl(
        "data:image/jpeg;base64,RAW_LANDSCAPE",
        "image/jpeg",
        1620,
        1080,
        "IMG_R50_180.CR3",
        null,
        3
      );
      expect(rot3.width).toBe(1620);
      expect(rot3.height).toBe(1080);
      expect(stub.renders[0].transforms).toEqual([[-1, 0, 0, -1, 1620, 1080]]);

      // Orientation=1 keeps zero-overhead pass-through for <=2048px preview
      stub.renders.length = 0;
      const normal = await downscaleImportedDataUrl(
        "data:image/jpeg;base64,RAW_LANDSCAPE",
        "image/jpeg",
        1620,
        1080,
        "IMG_R50_Landscape.CR3",
        null,
        1
      );
      expect(normal.width).toBe(1620);
      expect(normal.height).toBe(1080);
      expect(normal.previewDataUrl).toBe("data:image/jpeg;base64,RAW_LANDSCAPE");
      expect(stub.renders.length).toBe(1); // thumbnail only
      expect(stub.renders[0].transforms).toEqual([]);
    } finally {
      stub.restore();
    }
  });

  it("imports portrait Canon EOS R50 .CR3 (Orientation=6 & 8) with upright swapped dimensions in jsdom & fallback parser", async () => {
    const storage = new MemoryStorage();
    const backend = createBrowserBackend({ storage, autoSeed: false });

    const cr3Ori6 = buildSyntheticCr3Buffer({
      orientation: 6,
      width: 6000,
      height: 4000,
      previewJpeg: buildMinimalJpeg(1620, 1080),
      thumbnailJpeg: buildMinimalJpeg(160, 120),
    });
    const cr3Ori8NoCmt2Dims = buildSyntheticCr3Buffer({
      orientation: 8,
      includePixelDimsInCmt2: false,
      previewJpeg: buildMinimalJpeg(1620, 1080),
      thumbnailJpeg: buildMinimalJpeg(160, 120),
    });

    const f6 = new File([cr3Ori6], "R50_Portrait_Ori6.CR3", { type: "image/x-canon-cr3" });
    const f8 = new File([cr3Ori8NoCmt2Dims], "R50_Portrait_Ori8.CR3", { type: "image/x-canon-cr3" });

    const res = await backend.importBrowserFiles([f6, f8]);
    expect(res.importedCount).toBe(2);

    const p6 = res.photos.find((p) => p.fileName === "R50_Portrait_Ori6.CR3")!;
    const p8 = res.photos.find((p) => p.fileName === "R50_Portrait_Ori8.CR3")!;
    expect(p6.width).toBe(4000);
    expect(p6.height).toBe(6000);
    expect(p8.width).toBe(1080);
    expect(p8.height).toBe(1620);

    const prev6 = await backend.getPhotoPreview(p6.id);
    expect(prev6.width).toBe(4000);
    expect(prev6.height).toBe(6000);

    // Fallback parser path (registered parser cleared) preserves upright portrait dimensions
    registerCr3Parser(null);
    const fallbackBackend = createBrowserBackend({ storage: new MemoryStorage(), autoSeed: false });
    const fallbackRes = await fallbackBackend.importBrowserFiles([
      new File([cr3Ori6], "R50_Fallback_Ori6.CR3", { type: "image/x-canon-cr3" }),
    ]);
    expect(fallbackRes.photos[0].width).toBe(4000);
    expect(fallbackRes.photos[0].height).toBe(6000);
  });

  it("rotates CR3 PRVW without APP1 orientation and skips double-rotation when PRVW already carries APP1 Orientation=6", async () => {
    const stub = installBrowserCanvasStub(1620, 1080);
    try {
      const storage = new MemoryStorage();
      const backend = createBrowserBackend({ storage, autoSeed: false });

      // Case 1: Typical Canon CR3 PRVW has NO APP1 orientation -> manual 90° CW transform applied
      const cr3NoApp1 = buildSyntheticCr3Buffer({
        orientation: 6,
        width: 6000,
        height: 4000,
        previewJpeg: buildMinimalJpeg(1620, 1080),
      });
      const res1 = await backend.importBrowserFiles([
        new File([cr3NoApp1], "R50_NoApp1_Ori6.CR3", { type: "image/x-canon-cr3" }),
      ]);
      expect(res1.photos[0].width).toBe(4000);
      expect(res1.photos[0].height).toBe(6000);
      expect(stub.renders.length).toBe(2);
      expect(stub.renders[0].transforms).toEqual([[0, 1, -1, 0, 1080, 0]]);
      expect(stub.renders[1].transforms).toEqual([[0, 1, -1, 0, 267, 0]]);

      // Case 2: Embedded PRVW JPEG already carries APP1 Orientation=6 -> zero manual transform (no double-rotate)
      stub.renders.length = 0;
      const cr3WithApp1 = buildSyntheticCr3Buffer({
        orientation: 6,
        width: 6000,
        height: 4000,
        previewJpeg: buildJpegWithExifOrientation(1620, 1080, 6, "II"),
      });
      const res2 = await backend.importBrowserFiles([
        new File([cr3WithApp1], "R50_WithApp1_Ori6.CR3", { type: "image/x-canon-cr3" }),
      ]);
      expect(res2.photos[0].width).toBe(4000);
      expect(res2.photos[0].height).toBe(6000);
      expect(stub.renders.length).toBe(1); // thumbnail only, no manual rotation transform
      expect(stub.renders[0].transforms).toEqual([]);
    } finally {
      stub.restore();
    }
  });
});
