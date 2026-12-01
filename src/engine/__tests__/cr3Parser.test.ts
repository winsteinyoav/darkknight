import { describe, expect, it } from "vitest";
import {
  buildMinimalJpeg,
  buildSyntheticCr3Buffer,
  isCr3Buffer,
  parseCr3Buffer,
} from "../cr3Parser";
import { isRawFormat, RAW_FORMATS } from "../../types/cr3Types";

function makeFtyp(major: string, compat: string[]): Uint8Array {
  const size = 16 + compat.length * 4;
  const buf = new Uint8Array(size);
  const view = new DataView(buf.buffer);
  view.setUint32(0, size, false);
  const write4 = (offset: number, str: string) => {
    for (let i = 0; i < 4; i++) buf[offset + i] = str.charCodeAt(i);
  };
  write4(4, "ftyp");
  write4(8, major);
  view.setUint32(12, 1, false);
  compat.forEach((brand, idx) => write4(16 + idx * 4, brand));
  return buf;
}

describe("cr3Parser — Pure-TS Canon CR3 ISOBMFF Parser", () => {
  it("recognizes valid CR3 buffers via isCr3Buffer (Uint8Array and ArrayBuffer)", () => {
    const cr3 = buildSyntheticCr3Buffer();
    expect(isCr3Buffer(cr3)).toBe(true);
    expect(isCr3Buffer(cr3.buffer)).toBe(true);
  });

  it("recognizes CR3 when 'crx ' appears in compatible brands rather than major brand", () => {
    const ftyp = makeFtyp("isom", ["mp41", "crx "]);
    expect(isCr3Buffer(ftyp)).toBe(true);
  });

  it("rejects JPEG, MP4, empty, and undersized buffers via isCr3Buffer without throwing", () => {
    expect(isCr3Buffer(new Uint8Array(0))).toBe(false);
    expect(isCr3Buffer(new Uint8Array(12))).toBe(false);
    expect(isCr3Buffer(buildMinimalJpeg(640, 480))).toBe(false);
    expect(isCr3Buffer(makeFtyp("mp42", ["isom", "mp41"]))).toBe(false);
  });

  it("extracts Little-Endian (II) Canon EOS R50 CMT1 & CMT2 EXIF metadata accurately", () => {
    const cr3 = buildSyntheticCr3Buffer({ byteOrder: "II" });
    const parsed = parseCr3Buffer(cr3);

    expect(parsed.isCr3).toBe(true);
    expect(parsed.width).toBe(6000);
    expect(parsed.height).toBe(4000);
    expect(parsed.orientation).toBe(1);
    expect(parsed.exif).toEqual({
      cameraMake: "Canon",
      cameraModel: "Canon EOS R50",
      lens: "RF-S18-45mm F4.5-6.3 IS STM",
      iso: 200,
      shutterSpeed: "1/500",
      aperture: 5.6,
      focalLength: 35,
    });
    expect(parsed.capturedAt).toBe("2025-06-14T10:32:15");
  });

  it("extracts Big-Endian (MM) Canon EOS R50 CMT1 & CMT2 EXIF metadata accurately", () => {
    const cr3 = buildSyntheticCr3Buffer({
      byteOrder: "MM",
      make: "Canon",
      model: "Canon EOS R50",
      lens: "RF50mm F1.8 STM",
      iso: 800,
      exposureNum: 1,
      exposureDen: 1000,
      fNumberNum: 18,
      fNumberDen: 10,
      focalLengthNum: 50,
      focalLengthDen: 1,
      dateTimeOriginal: "2026:01:09 18:45:03",
      orientation: 6,
      width: 6000,
      height: 4000,
    });
    const parsed = parseCr3Buffer(cr3);

    expect(parsed.isCr3).toBe(true);
    expect(parsed.orientation).toBe(6);
    expect(parsed.exif.cameraMake).toBe("Canon");
    expect(parsed.exif.cameraModel).toBe("Canon EOS R50");
    expect(parsed.exif.lens).toBe("RF50mm F1.8 STM");
    expect(parsed.exif.iso).toBe(800);
    expect(parsed.exif.shutterSpeed).toBe("1/1000");
    expect(parsed.exif.aperture).toBe(1.8);
    expect(parsed.exif.focalLength).toBe(50);
    expect(parsed.capturedAt).toBe("2026-01-09T18:45:03");
  });

  it("formats long and fractional exposure times cleanly ('2s', '1.5s', '1/500')", () => {
    const twoSec = parseCr3Buffer(
      buildSyntheticCr3Buffer({ exposureNum: 2, exposureDen: 1 })
    );
    expect(twoSec.exif.shutterSpeed).toBe("2s");

    const onePointFive = parseCr3Buffer(
      buildSyntheticCr3Buffer({ exposureNum: 15, exposureDen: 10 })
    );
    expect(onePointFive.exif.shutterSpeed).toBe("1.5s");

    const scaledFrac = parseCr3Buffer(
      buildSyntheticCr3Buffer({ exposureNum: 10, exposureDen: 5000 })
    );
    expect(scaledFrac.exif.shutterSpeed).toBe("1/500");
  });

  it("extracts full-size PRVW and THMB embedded JPEGs with valid FF D8 .. FF D9 boundaries", () => {
    const expectedPreview = buildMinimalJpeg(1620, 1080);
    const expectedThumb = buildMinimalJpeg(160, 120);
    const cr3 = buildSyntheticCr3Buffer({
      previewJpeg: expectedPreview,
      thumbnailJpeg: expectedThumb,
    });
    const parsed = parseCr3Buffer(cr3);

    expect(parsed.previewJpeg).not.toBeNull();
    expect(parsed.thumbnailJpeg).not.toBeNull();

    const p = parsed.previewJpeg!;
    expect(p[0]).toBe(0xff);
    expect(p[1]).toBe(0xd8);
    expect(p[p.length - 2]).toBe(0xff);
    expect(p[p.length - 1]).toBe(0xd9);
    expect(Array.from(p)).toEqual(Array.from(expectedPreview));

    const t = parsed.thumbnailJpeg!;
    expect(t[0]).toBe(0xff);
    expect(t[1]).toBe(0xd8);
    expect(t[t.length - 2]).toBe(0xff);
    expect(t[t.length - 1]).toBe(0xd9);
    expect(Array.from(t)).toEqual(Array.from(expectedThumb));
  });

  it("extracts PRVW JPEG when top-level Canon Preview UUID includes an 8-byte header prefix", () => {
    const preview = buildMinimalJpeg(2400, 1600);
    const cr3 = buildSyntheticCr3Buffer({
      previewJpeg: preview,
      previewUuidPrefix: true,
    });
    const parsed = parseCr3Buffer(cr3);
    expect(parsed.previewJpeg).not.toBeNull();
    expect(Array.from(parsed.previewJpeg!)).toEqual(Array.from(preview));
  });

  it("falls back to PRVW JPEG SOF0 dimensions when CMT2 omits PixelX/YDimension", () => {
    const cr3 = buildSyntheticCr3Buffer({
      includePixelDimsInCmt2: false,
      previewJpeg: buildMinimalJpeg(1920, 1280),
      thumbnailJpeg: buildMinimalJpeg(160, 120),
    });
    const parsed = parseCr3Buffer(cr3);
    expect(parsed.width).toBe(1920);
    expect(parsed.height).toBe(1280);
  });

  it("handles 64-bit extended ISOBMFF box sizes (size == 1)", () => {
    const cr3 = buildSyntheticCr3Buffer({ useExtendedBoxSize: true });
    const parsed = parseCr3Buffer(cr3);

    expect(parsed.isCr3).toBe(true);
    expect(parsed.exif.cameraModel).toBe("Canon EOS R50");
    expect(parsed.exif.lens).toBe("RF-S18-45mm F4.5-6.3 IS STM");
    expect(parsed.previewJpeg).not.toBeNull();
    expect(parsed.thumbnailJpeg).not.toBeNull();
  });

  it("parses sliced Uint8Array views with a non-zero byteOffset accurately", () => {
    const cr3 = buildSyntheticCr3Buffer();
    const padded = new Uint8Array(cr3.byteLength + 37);
    padded.fill(0xaa);
    padded.set(cr3, 19);
    const slice = padded.subarray(19, 19 + cr3.byteLength);

    expect(isCr3Buffer(slice)).toBe(true);
    const parsed = parseCr3Buffer(slice);
    expect(parsed.isCr3).toBe(true);
    expect(parsed.exif.cameraModel).toBe("Canon EOS R50");
    expect(parsed.exif.iso).toBe(200);
    expect(parsed.previewJpeg).not.toBeNull();
  });

  it("falls back to CMT1 DateTime (0x0132) when CMT2 DateTimeOriginal is empty", () => {
    const cr3 = buildSyntheticCr3Buffer({
      dateTimeOriginal: "",
      dateTime: "2025:11:20 09:15:44",
    });
    const parsed = parseCr3Buffer(cr3);
    expect(parsed.capturedAt).toBe("2025-11-20T09:15:44");
  });

  it("handles byte-stuffed FF 00 sequences inside SOS entropy scan data without truncating JPEG", () => {
    const jpegWithStuffedBytes = new Uint8Array([
      0xff, 0xd8,
      0xff, 0xc0, 0x00, 0x0b, 0x08, 0x02, 0x00, 0x03, 0x00, 0x01, 0x01, 0x11, 0x00,
      0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00,
      0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56,
      0xff, 0xd9,
    ]);
    const cr3 = buildSyntheticCr3Buffer({
      previewJpeg: jpegWithStuffedBytes,
      includePixelDimsInCmt2: false,
    });
    const parsed = parseCr3Buffer(cr3);
    expect(parsed.previewJpeg).not.toBeNull();
    expect(Array.from(parsed.previewJpeg!)).toEqual(Array.from(jpegWithStuffedBytes));
    expect(parsed.width).toBe(768);
    expect(parsed.height).toBe(512);
  });

  it("handles missing PRVW / THMB boxes gracefully while still returning EXIF", () => {
    const cr3 = buildSyntheticCr3Buffer({
      previewJpeg: null,
      thumbnailJpeg: null,
    });
    const parsed = parseCr3Buffer(cr3);
    expect(parsed.isCr3).toBe(true);
    expect(parsed.exif.cameraModel).toBe("Canon EOS R50");
    expect(parsed.previewJpeg).toBeNull();
    expect(parsed.thumbnailJpeg).toBeNull();
  });

  it("returns clean non-CR3 result without throwing for non-CR3 buffers", () => {
    const parsed = parseCr3Buffer(buildMinimalJpeg(800, 600));
    expect(parsed.isCr3).toBe(false);
    expect(parsed.width).toBe(0);
    expect(parsed.height).toBe(0);
    expect(parsed.exif.cameraModel).toBeNull();
    expect(parsed.previewJpeg).toBeNull();
    expect(parsed.thumbnailJpeg).toBeNull();
  });

  it("survives truncated CR3 buffers without throwing", () => {
    const full = buildSyntheticCr3Buffer();
    const truncated = full.slice(0, Math.floor(full.byteLength / 2));
    expect(() => parseCr3Buffer(truncated)).not.toThrow();
    const parsed = parseCr3Buffer(truncated);
    expect(parsed.isCr3).toBe(true);
  });

  it("survives corrupt box lengths and garbage TIFF offsets without throwing or hanging", () => {
    const ftyp = makeFtyp("crx ", ["crx ", "isom"]);
    const corruptTail = new Uint8Array([
      0xff, 0xff, 0xff, 0xff, 0x6d, 0x6f, 0x6f, 0x76, // impossibly huge 'moov'
      0x00, 0x00, 0x00, 0x02, 0x75, 0x75, 0x69, 0x64, // box size < 8
    ]);
    const buf = new Uint8Array(ftyp.length + corruptTail.length);
    buf.set(ftyp, 0);
    buf.set(corruptTail, ftyp.length);

    expect(() => parseCr3Buffer(buf)).not.toThrow();
    const parsed = parseCr3Buffer(buf);
    expect(parsed.isCr3).toBe(true);
    expect(parsed.previewJpeg).toBeNull();
  });

  it("exports RAW_FORMATS including 'cr3' and validates isRawFormat accurately", () => {
    expect(RAW_FORMATS).toContain("cr3");
    expect(isRawFormat("cr3")).toBe(true);
    expect(isRawFormat(".CR3")).toBe(true);
    expect(isRawFormat("DNG")).toBe(true);
    expect(isRawFormat("jpeg")).toBe(false);
    expect(isRawFormat(null)).toBe(false);
  });
});
