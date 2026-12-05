import { describe, expect, it } from "vitest";
import { buildMinimalJpeg } from "../../../engine/cr3Parser";
import {
  extractBrowserFileMetadata,
  extractHeifExifMetadata,
  extractJpegExifMetadata,
  extractTiffRawExifMetadata,
} from "../browserExifExtract";
import { extractWorldwideRawPreviewFromBytes } from "../browserRawPreview";

function u16(v: number, le: boolean): number[] {
  return le ? [v & 0xff, (v >> 8) & 0xff] : [(v >> 8) & 0xff, v & 0xff];
}

function u32(v: number, le: boolean): number[] {
  return le
    ? [v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >>> 24) & 0xff]
    : [(v >>> 24) & 0xff, (v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff];
}

function buildSyntheticTiffExif(options: {
  le: boolean;
  make?: string;
  model?: string;
  orientation?: number;
  iso?: number;
  dateOriginal?: string;
  tzOffset?: string;
  lens?: string;
  ifd0W?: number;
  ifd0H?: number;
  subIfdW?: number;
  subIfdH?: number;
  embeddedJpeg?: Uint8Array;
}): Uint8Array {
  const { le } = options;
  const out: number[] = le ? [0x49, 0x49, 0x2a, 0x00] : [0x4d, 0x4d, 0x00, 0x2a];
  out.push(...u32(8, le)); // IFD0 offset = 8

  interface Entry {
    tag: number;
    type: number;
    count: number;
    inline?: number[];
    data?: Uint8Array;
    patchOffset?: (pos: number) => void;
  }

  const ifd0: Entry[] = [];
  const exifIfd: Entry[] = [];
  const subIfd: Entry[] = [];

  const strBytes = (s: string) => new TextEncoder().encode(`${s}\0`);

  if (options.ifd0W) ifd0.push({ tag: 0x0100, type: 4, count: 1, inline: u32(options.ifd0W, le) });
  if (options.ifd0H) ifd0.push({ tag: 0x0101, type: 4, count: 1, inline: u32(options.ifd0H, le) });
  if (options.make) ifd0.push({ tag: 0x010f, type: 2, count: options.make.length + 1, data: strBytes(options.make) });
  if (options.model) ifd0.push({ tag: 0x0110, type: 2, count: options.model.length + 1, data: strBytes(options.model) });
  if (options.orientation) {
    ifd0.push({ tag: 0x0112, type: 3, count: 1, inline: [...u16(options.orientation, le), 0, 0] });
  }
  if (options.embeddedJpeg) {
    ifd0.push({ tag: 0x0201, type: 4, count: 1, inline: [0, 0, 0, 0] }); // patched below
    ifd0.push({ tag: 0x0202, type: 4, count: 1, inline: u32(options.embeddedJpeg.length, le) });
  }

  if (options.subIfdW && options.subIfdH) {
    subIfd.push({ tag: 0x00fe, type: 4, count: 1, inline: u32(0, le) });
    subIfd.push({ tag: 0x0100, type: 4, count: 1, inline: u32(options.subIfdW, le) });
    subIfd.push({ tag: 0x0101, type: 4, count: 1, inline: u32(options.subIfdH, le) });
    ifd0.push({ tag: 0x014a, type: 4, count: 1, inline: [0, 0, 0, 0] }); // patched below
  }

  if (options.iso) {
    exifIfd.push({ tag: 0x8827, type: 3, count: 1, inline: [...u16(options.iso, le), 0, 0] });
  }
  if (options.dateOriginal) {
    exifIfd.push({
      tag: 0x9003,
      type: 2,
      count: options.dateOriginal.length + 1,
      data: strBytes(options.dateOriginal),
    });
  }
  if (options.tzOffset) {
    exifIfd.push({
      tag: 0x9011,
      type: 2,
      count: options.tzOffset.length + 1,
      data: strBytes(options.tzOffset),
    });
  }
  if (options.lens) {
    exifIfd.push({
      tag: 0xa434,
      type: 2,
      count: options.lens.length + 1,
      data: strBytes(options.lens),
    });
  }
  if (exifIfd.length > 0) {
    ifd0.push({ tag: 0x8769, type: 4, count: 1, inline: [0, 0, 0, 0] }); // patched below
  }

  const writeIfd = (entries: Entry[]) => {
    const start = out.length;
    out.push(...u16(entries.length, le));
    const patchSlots: Array<{ valPos: number; entry: Entry }> = [];
    for (const entry of entries) {
      out.push(...u16(entry.tag, le));
      out.push(...u16(entry.type, le));
      out.push(...u32(entry.count, le));
      const valPos = out.length;
      if (entry.data && entry.data.length <= 4) {
        const padded = [0, 0, 0, 0];
        for (let i = 0; i < entry.data.length; i++) padded[i] = entry.data[i];
        out.push(...padded);
      } else if (entry.data) {
        out.push(0, 0, 0, 0);
        patchSlots.push({ valPos, entry });
      } else {
        out.push(...(entry.inline ?? [0, 0, 0, 0]));
        if (entry.tag === 0x8769 || entry.tag === 0x014a || entry.tag === 0x0201) {
          patchSlots.push({ valPos, entry });
        }
      }
    }
    out.push(...u32(0, le)); // next IFD = 0
    for (const slot of patchSlots) {
      if (slot.entry.data) {
        const dataPos = out.length;
        const enc = u32(dataPos, le);
        for (let i = 0; i < 4; i++) out[slot.valPos + i] = enc[i];
        for (const b of slot.entry.data) out.push(b);
      }
    }
    return { start, patchSlots };
  };

  const main = writeIfd(ifd0);
  if (exifIfd.length > 0) {
    const exifStart = writeIfd(exifIfd).start;
    const slot = main.patchSlots.find((s) => s.entry.tag === 0x8769)!;
    const enc = u32(exifStart, le);
    for (let i = 0; i < 4; i++) out[slot.valPos + i] = enc[i];
  }
  if (subIfd.length > 0) {
    const subStart = writeIfd(subIfd).start;
    const slot = main.patchSlots.find((s) => s.entry.tag === 0x014a)!;
    const enc = u32(subStart, le);
    for (let i = 0; i < 4; i++) out[slot.valPos + i] = enc[i];
  }
  if (options.embeddedJpeg) {
    const jpegPos = out.length;
    const slot = main.patchSlots.find((s) => s.entry.tag === 0x0201)!;
    const enc = u32(jpegPos, le);
    for (let i = 0; i < 4; i++) out[slot.valPos + i] = enc[i];
    for (const b of options.embeddedJpeg) out.push(b);
  }
  return new Uint8Array(out);
}

function wrapJpegWithApp1(tiffBytes: Uint8Array): Uint8Array {
  const minimal = buildMinimalJpeg(64, 48);
  const exifHeader = new Uint8Array([0x45, 0x78, 0x69, 0x66, 0x00, 0x00]);
  const payloadLen = 2 + exifHeader.length + tiffBytes.length;
  const out = new Uint8Array(2 + 2 + payloadLen + (minimal.length - 2));
  let p = 0;
  out[p++] = 0xff;
  out[p++] = 0xd8;
  out[p++] = 0xff;
  out[p++] = 0xe1;
  out[p++] = (payloadLen >> 8) & 0xff;
  out[p++] = payloadLen & 0xff;
  out.set(exifHeader, p);
  p += exifHeader.length;
  out.set(tiffBytes, p);
  p += tiffBytes.length;
  out.set(minimal.subarray(2), p);
  return out;
}

describe("browserExifExtract & disguised RAW preview extraction", () => {
  it("extracts full EXIF, timezone-aware capturedAt, and orientation from little-endian and big-endian JPEGs", () => {
    for (const le of [true, false]) {
      const tiff = buildSyntheticTiffExif({
        le,
        make: "Canon",
        model: "Canon EOS R50",
        orientation: 8,
        iso: 1600,
        dateOriginal: "2025:04:12 18:45:09",
        tzOffset: "+02:00",
        lens: "RF-S18-150mm F3.5-6.3 IS STM",
      });
      const jpeg = wrapJpegWithApp1(tiff);
      const parsed = extractJpegExifMetadata(jpeg);
      expect(parsed.exif.cameraMake).toBe("Canon");
      expect(parsed.exif.cameraModel).toBe("Canon EOS R50");
      expect(parsed.exif.iso).toBe(1600);
      expect(parsed.exif.lens).toBe("RF-S18-150mm F3.5-6.3 IS STM");
      expect(parsed.orientation).toBe(8);
      expect(parsed.capturedAt).toBe("2025-04-12T18:45:09+02:00");
    }
  });

  it("extracts full SubIFD sensor dimensions, EXIF, and embedded preview from DNG even when disguised as .jpeg", () => {
    const previewJpeg = buildMinimalJpeg(1024, 683);
    const dng = buildSyntheticTiffExif({
      le: true,
      make: "Canon",
      model: "Canon EOS R50",
      orientation: 8,
      iso: 800,
      dateOriginal: "2025:01:15 09:30:00",
      ifd0W: 1024,
      ifd0H: 683,
      subIfdW: 6000,
      subIfdH: 4000,
      embeddedJpeg: previewJpeg,
    });

    const meta = extractTiffRawExifMetadata(dng);
    expect(meta.width).toBe(6000);
    expect(meta.height).toBe(4000);
    expect(meta.orientation).toBe(8);
    expect(meta.exif.cameraModel).toBe("Canon EOS R50");
    expect(meta.exif.iso).toBe(800);
    expect(meta.capturedAt).toBe("2025-01-15T09:30:00");

    // Disguised as .jpeg (iOS ProRAW / PHPicker quirk) must still extract preview via effectiveExt="dng"
    const withoutEffective = extractWorldwideRawPreviewFromBytes(dng, "IMG_9999.jpeg");
    expect(withoutEffective).toBeNull();
    const withEffective = extractWorldwideRawPreviewFromBytes(dng, "IMG_9999.jpeg", "dng");
    expect(withEffective).not.toBeNull();
    expect(withEffective!.orientation).toBe(8);
    expect(withEffective!.jpegBytes.length).toBe(previewJpeg.length);
  });

  it("extracts upright ispe+irot dimensions and embedded EXIF from synthetic HEIC containers", () => {
    const tiff = buildSyntheticTiffExif({
      le: false,
      make: "Apple",
      model: "iPhone 15 Pro",
      orientation: 6,
      iso: 64,
      dateOriginal: "2025:06:01 12:15:30",
      tzOffset: "+03:00",
    });
    // Build synthetic HEIC: ftyp(24) + ispe(20) + irot(9) + Exif\0\0 + tiff
    const ftyp = new Uint8Array([
      0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63,
      0, 0, 0, 0, 0x6d, 0x69, 0x66, 0x31, 0x68, 0x65, 0x69, 0x63,
    ]);
    const ispe = new Uint8Array([
      0, 0, 0, 20, 0x69, 0x73, 0x70, 0x65, 0, 0, 0, 0,
      ...u32(4032, false), ...u32(3024, false),
    ]);
    const irot = new Uint8Array([0, 0, 0, 9, 0x69, 0x72, 0x6f, 0x74, 3]); // 270 CCW -> swap
    const exifHdr = new Uint8Array([0x45, 0x78, 0x69, 0x66, 0x00, 0x00]);
    const heic = new Uint8Array(ftyp.length + ispe.length + irot.length + exifHdr.length + tiff.length);
    let p = 0;
    for (const part of [ftyp, ispe, irot, exifHdr, tiff]) {
      heic.set(part, p);
      p += part.length;
    }

    const meta = extractHeifExifMetadata(heic);
    expect(meta.width).toBe(3024);
    expect(meta.height).toBe(4032);
    expect(meta.exif.cameraMake).toBe("Apple");
    expect(meta.exif.cameraModel).toBe("iPhone 15 Pro");
    expect(meta.exif.iso).toBe(64);
    expect(meta.capturedAt).toBe("2025-06-01T12:15:30+03:00");
  });

  it("never throws on truncated, empty, or malformed buffers", () => {
    for (const ext of ["jpeg", "heic", "dng", "png"]) {
      expect(extractBrowserFileMetadata(new Uint8Array(0), ext).capturedAt).toBeNull();
      expect(extractBrowserFileMetadata(new Uint8Array([0xff, 0xd8, 0xff, 0xe1]), ext).orientation).toBe(1);
      expect(extractBrowserFileMetadata(new Uint8Array(64).fill(0xff), ext).exif.cameraModel).toBeNull();
    }
  });
});
