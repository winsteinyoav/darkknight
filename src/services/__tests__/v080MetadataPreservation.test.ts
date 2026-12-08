import { describe, expect, it } from "vitest";
import {
  buildMinimalJpeg,
  extractCr3FullJpegTrackLocation,
  parseCr3ExtendedMetadata,
} from "../../engine/cr3Parser";
import {
  buildMinimalExifApp1,
  extractOriginalMetadataPacket,
  injectMinimalExifIntoJpegBlob,
  mergeCr3CmtBlocksToTiff,
  normalizeExifTiffForJpegExport,
  splicePreservedMetadataIntoJpegBlob,
} from "../../engine/jpegExifSplice";

// ============================================================================
// Binary Fixture Builders & Independent TIFF/JPEG Inspectors for Test Assertions
// ============================================================================

function concatBytes(...chunks: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const out = new Uint8Array(new ArrayBuffer(total));
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

function ascii(str: string): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(str.length));
  for (let i = 0; i < str.length; i += 1) out[i] = str.charCodeAt(i) & 0xff;
  return out;
}

function ascii0(str: string): Uint8Array<ArrayBuffer> {
  return ascii(`${str}\0`);
}

function u16(val: number, le: boolean): Uint8Array<ArrayBuffer> {
  const b = new Uint8Array(new ArrayBuffer(2));
  new DataView(b.buffer).setUint16(0, val, le);
  return b;
}

function u32(val: number, le: boolean): Uint8Array<ArrayBuffer> {
  const b = new Uint8Array(new ArrayBuffer(4));
  new DataView(b.buffer).setUint32(0, val >>> 0, le);
  return b;
}

function rat(num: number, den: number, le: boolean): Uint8Array<ArrayBuffer> {
  const b = new Uint8Array(new ArrayBuffer(8));
  const dv = new DataView(b.buffer);
  dv.setUint32(0, num >>> 0, le);
  dv.setUint32(4, den >>> 0, le);
  return b;
}

function srat(num: number, den: number, le: boolean): Uint8Array<ArrayBuffer> {
  const b = new Uint8Array(new ArrayBuffer(8));
  const dv = new DataView(b.buffer);
  dv.setInt32(0, num, le);
  dv.setInt32(4, den, le);
  return b;
}

function f64(val: number, le: boolean): Uint8Array<ArrayBuffer> {
  const b = new Uint8Array(new ArrayBuffer(8));
  new DataView(b.buffer).setFloat64(0, val, le);
  return b;
}

function rat3(
  a: [number, number],
  b: [number, number],
  c: [number, number],
  le: boolean
): Uint8Array<ArrayBuffer> {
  return concatBytes(rat(a[0], a[1], le), rat(b[0], b[1], le), rat(c[0], c[1], le));
}

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(hex.length / 2));
  for (let i = 0; i < out.length; i += 1) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

interface TestTiffEntry {
  tag: number;
  type: number;
  count: number;
  valueBytes: Uint8Array;
}

function buildTestTiff(opts: {
  le: boolean;
  ifd0: TestTiffEntry[];
  exifIfd?: TestTiffEntry[];
  gpsIfd?: TestTiffEntry[];
  includeDummyIfd1?: boolean;
}): Uint8Array<ArrayBuffer> {
  const le = opts.le;
  const ifd0 = [...opts.ifd0];
  const exifIfd = opts.exifIfd ? [...opts.exifIfd] : [];
  const gpsIfd = opts.gpsIfd ? [...opts.gpsIfd] : [];

  if (exifIfd.length > 0) {
    ifd0.push({ tag: 0x8769, type: 4, count: 1, valueBytes: u32(0, le) });
  }
  if (gpsIfd.length > 0) {
    ifd0.push({ tag: 0x8825, type: 4, count: 1, valueBytes: u32(0, le) });
  }
  ifd0.sort((a, b) => a.tag - b.tag);
  exifIfd.sort((a, b) => a.tag - b.tag);
  gpsIfd.sort((a, b) => a.tag - b.tag);

  let cursor = 8;
  const ifd0Off = cursor;
  cursor += 2 + ifd0.length * 12 + 4;
  const ifd0ValOffs = new Map<TestTiffEntry, number>();
  for (const e of ifd0) {
    if (e.valueBytes.length > 4) {
      if (cursor % 2 !== 0) cursor += 1;
      ifd0ValOffs.set(e, cursor);
      cursor += e.valueBytes.length;
    }
  }

  let exifOff = 0;
  const exifValOffs = new Map<TestTiffEntry, number>();
  if (exifIfd.length > 0) {
    if (cursor % 2 !== 0) cursor += 1;
    exifOff = cursor;
    cursor += 2 + exifIfd.length * 12 + 4;
    for (const e of exifIfd) {
      if (e.valueBytes.length > 4) {
        if (cursor % 2 !== 0) cursor += 1;
        exifValOffs.set(e, cursor);
        cursor += e.valueBytes.length;
      }
    }
  }

  let gpsOff = 0;
  const gpsValOffs = new Map<TestTiffEntry, number>();
  if (gpsIfd.length > 0) {
    if (cursor % 2 !== 0) cursor += 1;
    gpsOff = cursor;
    cursor += 2 + gpsIfd.length * 12 + 4;
    for (const e of gpsIfd) {
      if (e.valueBytes.length > 4) {
        if (cursor % 2 !== 0) cursor += 1;
        gpsValOffs.set(e, cursor);
        cursor += e.valueBytes.length;
      }
    }
  }

  let ifd1Off = 0;
  if (opts.includeDummyIfd1) {
    if (cursor % 2 !== 0) cursor += 1;
    ifd1Off = cursor;
    cursor += 2 + 12 + 4; // 1 dummy entry
  }

  for (const e of ifd0) {
    if (e.tag === 0x8769) e.valueBytes = u32(exifOff, le);
    if (e.tag === 0x8825) e.valueBytes = u32(gpsOff, le);
  }

  const out = new Uint8Array(new ArrayBuffer(cursor));
  const dv = new DataView(out.buffer);
  out[0] = le ? 0x49 : 0x4d;
  out[1] = le ? 0x49 : 0x4d;
  dv.setUint16(2, 42, le);
  dv.setUint32(4, ifd0Off, le);

  const writeIfd = (
    offset: number,
    entries: TestTiffEntry[],
    valOffs: Map<TestTiffEntry, number>,
    nextIfd = 0
  ) => {
    dv.setUint16(offset, entries.length, le);
    let pos = offset + 2;
    for (const e of entries) {
      dv.setUint16(pos, e.tag, le);
      dv.setUint16(pos + 2, e.type, le);
      dv.setUint32(pos + 4, e.count, le);
      if (e.valueBytes.length <= 4) {
        out.set(e.valueBytes, pos + 8);
      } else {
        const off = valOffs.get(e)!;
        dv.setUint32(pos + 8, off, le);
        out.set(e.valueBytes, off);
      }
      pos += 12;
    }
    dv.setUint32(pos, nextIfd, le);
  };

  writeIfd(ifd0Off, ifd0, ifd0ValOffs, ifd1Off);
  if (exifIfd.length > 0) writeIfd(exifOff, exifIfd, exifValOffs, 0);
  if (gpsIfd.length > 0) writeIfd(gpsOff, gpsIfd, gpsValOffs, 0);
  if (ifd1Off > 0) {
    writeIfd(ifd1Off, [{ tag: 0x0103, type: 3, count: 1, valueBytes: u16(6, le) }], new Map(), 0);
  }

  return out;
}

function makeJpegSegment(marker: number, payload: Uint8Array): Uint8Array<ArrayBuffer> {
  const segLen = 2 + payload.byteLength;
  return concatBytes(
    new Uint8Array([0xff, marker, (segLen >> 8) & 0xff, segLen & 0xff]),
    payload
  );
}

function makeIsoBox(type: string, payload: Uint8Array): Uint8Array<ArrayBuffer> {
  return concatBytes(u32(8 + payload.byteLength, false), ascii(type), payload);
}

interface InspectedTiff {
  byteOrder: "II" | "MM";
  nextIfd0Offset: number;
  ifd0Tags: number[];
  exifTags: number[];
  gpsTags: number[];
  ifd0: Map<number, { type: number; count: number; bytes: Uint8Array }>;
  exif: Map<number, { type: number; count: number; bytes: Uint8Array }>;
  gps: Map<number, { type: number; count: number; bytes: Uint8Array }>;
}

function inspectTiff(tiff: Uint8Array): InspectedTiff {
  const dv = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
  const le = tiff[0] === 0x49 && tiff[1] === 0x49;
  expect(dv.getUint16(2, le)).toBe(42);
  const ifd0Off = dv.getUint32(4, le);

  const unitSize = (t: number) =>
    t === 1 || t === 2 || t === 6 || t === 7
      ? 1
      : t === 3 || t === 8
        ? 2
        : t === 4 || t === 9 || t === 11
          ? 4
          : t === 5 || t === 10 || t === 12
            ? 8
            : 0;

  const readIfd = (off: number) => {
    const count = dv.getUint16(off, le);
    const map = new Map<number, { type: number; count: number; bytes: Uint8Array }>();
    const tags: number[] = [];
    for (let i = 0; i < count; i += 1) {
      const p = off + 2 + i * 12;
      const tag = dv.getUint16(p, le);
      const type = dv.getUint16(p + 2, le);
      const cnt = dv.getUint32(p + 4, le);
      const total = cnt * unitSize(type);
      const vp = total <= 4 ? p + 8 : dv.getUint32(p + 8, le);
      tags.push(tag);
      map.set(tag, { type, count: cnt, bytes: tiff.slice(vp, vp + total) });
    }
    const nextIfd = dv.getUint32(off + 2 + count * 12, le);
    return { map, tags, nextIfd };
  };

  const r0 = readIfd(ifd0Off);
  const exifPtrEntry = r0.map.get(0x8769);
  const gpsPtrEntry = r0.map.get(0x8825);

  const rExif = exifPtrEntry
    ? readIfd(new DataView(exifPtrEntry.bytes.buffer).getUint32(0, le))
    : { map: new Map(), tags: [], nextIfd: 0 };
  const rGps = gpsPtrEntry
    ? readIfd(new DataView(gpsPtrEntry.bytes.buffer).getUint32(0, le))
    : { map: new Map(), tags: [], nextIfd: 0 };

  return {
    byteOrder: le ? "II" : "MM",
    nextIfd0Offset: r0.nextIfd,
    ifd0Tags: r0.tags,
    exifTags: rExif.tags,
    gpsTags: rGps.tags,
    ifd0: r0.map,
    exif: rExif.map,
    gps: rGps.map,
  };
}

function readAsciiVal(entry?: { bytes: Uint8Array }): string {
  if (!entry) return "";
  let s = "";
  for (const b of entry.bytes) {
    if (b === 0) break;
    s += String.fromCharCode(b);
  }
  return s;
}

function readU16LE(entry?: { bytes: Uint8Array }): number {
  if (!entry) return -1;
  return new DataView(entry.bytes.buffer, entry.bytes.byteOffset, entry.bytes.byteLength).getUint16(
    0,
    true
  );
}

function readU32LE(entry?: { bytes: Uint8Array }): number {
  if (!entry) return -1;
  return new DataView(entry.bytes.buffer, entry.bytes.byteOffset, entry.bytes.byteLength).getUint32(
    0,
    true
  );
}

function readRatLE(entry?: { bytes: Uint8Array }): [number, number] {
  const dv = new DataView(entry!.bytes.buffer, entry!.bytes.byteOffset, entry!.bytes.byteLength);
  return [dv.getUint32(0, true), dv.getUint32(4, true)];
}

function readSRatLE(entry?: { bytes: Uint8Array }): [number, number] {
  const dv = new DataView(entry!.bytes.buffer, entry!.bytes.byteOffset, entry!.bytes.byteLength);
  return [dv.getInt32(0, true), dv.getInt32(4, true)];
}

function readRat3LE(entry?: { bytes: Uint8Array }): Array<[number, number]> {
  const dv = new DataView(entry!.bytes.buffer, entry!.bytes.byteOffset, entry!.bytes.byteLength);
  return [
    [dv.getUint32(0, true), dv.getUint32(4, true)],
    [dv.getUint32(8, true), dv.getUint32(12, true)],
    [dv.getUint32(16, true), dv.getUint32(20, true)],
  ];
}

function countJpegSegments(jpeg: Uint8Array, marker: number, prefix?: Uint8Array): number {
  let count = 0;
  let pos = 2;
  while (pos + 1 < jpeg.length) {
    if (jpeg[pos] !== 0xff) break;
    while (pos < jpeg.length && jpeg[pos] === 0xff) pos += 1;
    const m = jpeg[pos++];
    if (m === 0xda || m === 0xd9) break;
    if (m === 0x00 || m === 0x01 || (m >= 0xd0 && m <= 0xd8)) continue;
    const len = (jpeg[pos] << 8) | jpeg[pos + 1];
    if (m === marker) {
      if (!prefix) {
        count += 1;
      } else {
        let match = true;
        for (let i = 0; i < prefix.length; i += 1) {
          if (jpeg[pos + 2 + i] !== prefix[i]) {
            match = false;
            break;
          }
        }
        if (match) count += 1;
      }
    }
    pos += len;
  }
  return count;
}

function isAscending(nums: number[]): boolean {
  for (let i = 1; i < nums.length; i += 1) {
    if (nums[i] <= nums[i - 1]) return false;
  }
  return true;
}

async function blobToUint8Array(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === "function") {
    return new Uint8Array(await blob.arrayBuffer());
  }
  return new Promise<Uint8Array>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (reader.result instanceof ArrayBuffer) resolve(new Uint8Array(reader.result));
      else reject(new Error("Failed to read Blob bytes"));
    };
    reader.onerror = () => reject(reader.error ?? new Error("FileReader error"));
    reader.readAsArrayBuffer(blob);
  });
}

// ============================================================================
// Test Suite: v0.80.0 Full Binary Metadata Preservation
// ============================================================================

describe("v0.80.0 — Full Binary Metadata Preservation (JPEG, CR3, TIFF-RAW, HEIC, PNG, WebP)", () => {
  it("1. JPEG full round-trip preserves 18+ EXIF/GPS tags + XMP + multi-chunk ICC + IPTC, normalizes Orientation=1 & PixelDims=9000x6000, strips IFD1, and replaces stale canvas ICC", async () => {
    const le = true;
    const fullTiff = buildTestTiff({
      le,
      includeDummyIfd1: true,
      ifd0: [
        { tag: 0x010f, type: 2, count: 6, valueBytes: ascii0("Canon") },
        { tag: 0x0110, type: 2, count: 14, valueBytes: ascii0("Canon EOS R50") },
        { tag: 0x0112, type: 3, count: 1, valueBytes: u16(6, le) }, // Portrait CW
        { tag: 0x0132, type: 2, count: 20, valueBytes: ascii0("2026:03:18 14:22:09") },
        { tag: 0x013b, type: 2, count: 12, valueBytes: ascii0("Yoav Studio") },
        { tag: 0x8298, type: 2, count: 22, valueBytes: ascii0("Copyright 2026 Studio") },
      ],
      exifIfd: [
        { tag: 0x829a, type: 5, count: 1, valueBytes: rat(1, 500, le) }, // ExposureTime
        { tag: 0x829d, type: 5, count: 1, valueBytes: rat(28, 10, le) }, // FNumber
        { tag: 0x8827, type: 3, count: 1, valueBytes: u16(400, le) }, // ISO
        { tag: 0x9003, type: 2, count: 20, valueBytes: ascii0("2026:03:18 14:22:09") }, // DateTimeOriginal
        { tag: 0x9004, type: 2, count: 20, valueBytes: ascii0("2026:03:18 14:22:09") }, // DateTimeDigitized
        { tag: 0x9011, type: 2, count: 7, valueBytes: ascii0("+02:00") }, // OffsetTimeOriginal
        { tag: 0x9204, type: 10, count: 1, valueBytes: srat(-1, 3, le) }, // ExposureBiasValue -0.33 EV
        { tag: 0x920a, type: 5, count: 1, valueBytes: rat(50, 1, le) }, // FocalLength
        { tag: 0x9291, type: 2, count: 4, valueBytes: ascii0("742") }, // SubSecTimeOriginal
        { tag: 0xa002, type: 4, count: 1, valueBytes: u32(6000, le) }, // PixelXDimension
        { tag: 0xa003, type: 4, count: 1, valueBytes: u32(4000, le) }, // PixelYDimension
        { tag: 0xa433, type: 2, count: 6, valueBytes: ascii0("Canon") }, // LensMake
        { tag: 0xa434, type: 2, count: 16, valueBytes: ascii0("RF50mm F1.8 STM") }, // LensModel
      ],
      gpsIfd: [
        { tag: 0x0000, type: 1, count: 4, valueBytes: new Uint8Array([2, 3, 0, 0]) },
        { tag: 0x0001, type: 2, count: 2, valueBytes: ascii0("N") },
        { tag: 0x0002, type: 5, count: 3, valueBytes: rat3([32, 1], [4, 1], [4836, 100], le) },
        { tag: 0x0003, type: 2, count: 2, valueBytes: ascii0("E") },
        { tag: 0x0004, type: 5, count: 3, valueBytes: rat3([34, 1], [46, 1], [5412, 100], le) },
        { tag: 0x0005, type: 1, count: 1, valueBytes: new Uint8Array([0]) },
        { tag: 0x0006, type: 5, count: 1, valueBytes: rat(125, 1, le) },
      ],
    });

    const xmpText =
      '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description dc:creator="Yoav"/></rdf:RDF></x:xmpmeta>';
    const iccChunk1 = ascii("SRC_DISPLAY_P3_PART1_");
    const iccChunk2 = ascii("SRC_DISPLAY_P3_PART2_END");
    const expectedIcc = concatBytes(iccChunk1, iccChunk2);
    const expectedIptc = concatBytes(ascii("8BIM"), new Uint8Array([0x04, 0x04, 0, 0, 0, 0, 0, 4]), ascii("TEST"));

    const baseJpeg = buildMinimalJpeg(6000, 4000);
    const sourceJpeg = concatBytes(
      baseJpeg.subarray(0, 2),
      makeJpegSegment(0xe1, concatBytes(ascii("Exif\0\0"), fullTiff)),
      makeJpegSegment(0xe1, concatBytes(ascii("http://ns.adobe.com/xap/1.0/\0"), ascii(xmpText))),
      // Deliberately place chunk 2 before chunk 1 to verify sequence sorting!
      makeJpegSegment(0xe2, concatBytes(ascii("ICC_PROFILE\0"), new Uint8Array([2, 2]), iccChunk2)),
      makeJpegSegment(0xe2, concatBytes(ascii("ICC_PROFILE\0"), new Uint8Array([1, 2]), iccChunk1)),
      makeJpegSegment(0xed, concatBytes(ascii("Photoshop 3.0\0"), expectedIptc)),
      baseJpeg.subarray(2)
    );

    const packet = extractOriginalMetadataPacket(sourceJpeg, "IMG_0001.JPG");
    expect(packet.exifTiff).not.toBeNull();
    expect(packet.xmpXml).not.toBeNull();
    expect(packet.iccProfile).not.toBeNull();
    expect(packet.iptcBlock).not.toBeNull();
    expect(Array.from(packet.iccProfile!)).toEqual(Array.from(expectedIcc));

    // Fresh canvas-like rendered JPEG with a stale synthetic Chrome sRGB APP2 ICC segment
    const staleCanvasIcc = ascii("CANVAS_STALE_SRGB_ICC");
    const renderedBase = buildMinimalJpeg(9000, 6000);
    const renderedJpegWithStaleIcc = concatBytes(
      renderedBase.subarray(0, 2),
      makeJpegSegment(
        0xe2,
        concatBytes(ascii("ICC_PROFILE\0"), new Uint8Array([1, 1]), staleCanvasIcc)
      ),
      renderedBase.subarray(2)
    );

    const splicedBlob = await splicePreservedMetadataIntoJpegBlob(
      new Blob([renderedJpegWithStaleIcc], { type: "image/jpeg" }),
      packet,
      { outWidth: 9000, outHeight: 6000, forceOrientation1: true }
    );
    const splicedBytes = await blobToUint8Array(splicedBlob);

    // Exactly ONE APP2 ICC segment (stale canvas ICC was replaced cleanly!)
    expect(countJpegSegments(splicedBytes, 0xe2, ascii("ICC_PROFILE\0"))).toBe(1);

    const roundTrip = extractOriginalMetadataPacket(splicedBytes);
    expect(roundTrip.exifTiff).not.toBeNull();
    expect(new TextDecoder().decode(roundTrip.xmpXml!)).toBe(xmpText);
    expect(Array.from(roundTrip.iccProfile!)).toEqual(Array.from(expectedIcc));
    expect(Array.from(roundTrip.iptcBlock!)).toEqual(Array.from(expectedIptc));

    const t = inspectTiff(roundTrip.exifTiff!);
    expect(t.byteOrder).toBe("II");
    expect(t.nextIfd0Offset).toBe(0); // IFD1 thumbnail stripped!
    expect(isAscending(t.ifd0Tags)).toBe(true);
    expect(isAscending(t.exifTags)).toBe(true);
    expect(isAscending(t.gpsTags)).toBe(true);

    // Verify all 18+ tags
    expect(readAsciiVal(t.ifd0.get(0x010f))).toBe("Canon");
    expect(readAsciiVal(t.ifd0.get(0x0110))).toBe("Canon EOS R50");
    expect(readU16LE(t.ifd0.get(0x0112))).toBe(1); // Normalized Orientation=1!
    expect(readAsciiVal(t.ifd0.get(0x0132))).toBe("2026:03:18 14:22:09");
    expect(readAsciiVal(t.ifd0.get(0x013b))).toBe("Yoav Studio");
    expect(readAsciiVal(t.ifd0.get(0x8298))).toBe("Copyright 2026 Studio");

    expect(readRatLE(t.exif.get(0x829a))).toEqual([1, 500]);
    expect(readRatLE(t.exif.get(0x829d))).toEqual([28, 10]);
    expect(readU16LE(t.exif.get(0x8827))).toBe(400);
    expect(readAsciiVal(t.exif.get(0x9003))).toBe("2026:03:18 14:22:09");
    expect(readAsciiVal(t.exif.get(0x9004))).toBe("2026:03:18 14:22:09");
    expect(readAsciiVal(t.exif.get(0x9011))).toBe("+02:00");
    expect(readSRatLE(t.exif.get(0x9204))).toEqual([-1, 3]);
    expect(readRatLE(t.exif.get(0x920a))).toEqual([50, 1]);
    expect(readAsciiVal(t.exif.get(0x9291))).toBe("742");
    expect(readU32LE(t.exif.get(0xa002))).toBe(9000);
    expect(readU32LE(t.exif.get(0xa003))).toBe(6000);
    expect(readAsciiVal(t.exif.get(0xa433))).toBe("Canon");
    expect(readAsciiVal(t.exif.get(0xa434))).toBe("RF50mm F1.8 STM");

    expect(Array.from(t.gps.get(0x0000)!.bytes)).toEqual([2, 3, 0, 0]);
    expect(readAsciiVal(t.gps.get(0x0001))).toBe("N");
    expect(readRat3LE(t.gps.get(0x0002))).toEqual([
      [32, 1],
      [4, 1],
      [4836, 100],
    ]);
    expect(readAsciiVal(t.gps.get(0x0003))).toBe("E");
    expect(readRat3LE(t.gps.get(0x0004))).toEqual([
      [34, 1],
      [46, 1],
      [5412, 100],
    ]);
    expect(t.gps.get(0x0005)!.bytes[0]).toBe(0);
    expect(readRatLE(t.gps.get(0x0006))).toEqual([125, 1]);

    // When packet.iccProfile is null, canvas's existing APP2 ICC MUST be preserved untouched!
    const keptCanvasBlob = await splicePreservedMetadataIntoJpegBlob(
      new Blob([renderedJpegWithStaleIcc], { type: "image/jpeg" }),
      { ...packet, iccProfile: null },
      { outWidth: 9000, outHeight: 6000 }
    );
    const keptCanvasPacket = extractOriginalMetadataPacket(await blobToUint8Array(keptCanvasBlob));
    expect(Array.from(keptCanvasPacket.iccProfile!)).toEqual(Array.from(staleCanvasIcc));
  });

  it("2. Canon .CR3 (CMT1 + CMT2 + CMT4 GPS + uuid XMP + trak[0] ICC) preserves 17+ tags verbatim and supports >25 MB stsz", async () => {
    const cmt1 = buildTestTiff({
      le: true,
      ifd0: [
        { tag: 0x010f, type: 2, count: 6, valueBytes: ascii0("Canon") },
        { tag: 0x0110, type: 2, count: 14, valueBytes: ascii0("Canon EOS R50") },
        { tag: 0x0112, type: 3, count: 1, valueBytes: u16(8, true) },
        { tag: 0x0132, type: 2, count: 20, valueBytes: ascii0("2026:07:21 19:05:11") },
      ],
    });

    // Mix big-endian CMT2 with little-endian CMT1 & CMT4 to verify per-box endianness normalization!
    const cmt2 = buildTestTiff({
      le: false,
      ifd0: [
        { tag: 0x829a, type: 5, count: 1, valueBytes: rat(1, 1250, false) },
        { tag: 0x829d, type: 5, count: 1, valueBytes: rat(40, 10, false) },
        { tag: 0x8827, type: 3, count: 1, valueBytes: u16(800, false) },
        { tag: 0x9003, type: 2, count: 20, valueBytes: ascii0("2026:07:21 19:05:11") },
        { tag: 0x9004, type: 2, count: 20, valueBytes: ascii0("2026:07:21 19:05:11") },
        { tag: 0x9011, type: 2, count: 7, valueBytes: ascii0("+03:00") },
        { tag: 0x9204, type: 10, count: 1, valueBytes: srat(2, 3, false) }, // +0.67 EV
        { tag: 0x920a, type: 5, count: 1, valueBytes: rat(85, 1, false) },
        { tag: 0x9291, type: 2, count: 3, valueBytes: ascii0("89") },
        { tag: 0xa002, type: 4, count: 1, valueBytes: u32(6000, false) },
        { tag: 0xa003, type: 4, count: 1, valueBytes: u32(4000, false) },
        { tag: 0xa433, type: 2, count: 6, valueBytes: ascii0("Canon") },
        { tag: 0xa434, type: 2, count: 26, valueBytes: ascii0("RF85mm F2 MACRO IS STM   ") },
      ],
    });

    const cmt4 = buildTestTiff({
      le: true,
      ifd0: [
        { tag: 0x0000, type: 1, count: 4, valueBytes: new Uint8Array([2, 3, 0, 0]) },
        { tag: 0x0001, type: 2, count: 2, valueBytes: ascii0("N") },
        { tag: 0x0002, type: 5, count: 3, valueBytes: rat3([48, 1], [51, 1], [2952, 100], true) },
        { tag: 0x0003, type: 2, count: 2, valueBytes: ascii0("E") },
        { tag: 0x0004, type: 5, count: 3, valueBytes: rat3([2, 1], [21, 1], [792, 100], true) },
        { tag: 0x0005, type: 1, count: 1, valueBytes: new Uint8Array([0]) },
        { tag: 0x0006, type: 5, count: 1, valueBytes: rat(350, 10, true) },
      ],
    });

    const cr3Xmp =
      '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF><rdf:Description xmp:Rating="5"/></rdf:RDF></x:xmpmeta>';
    const cr3Icc = ascii("CANON_CR3_TRACK0_ADOBERGB_ICC");

    // Build an embedded trak[0] JPEG carrying APP2 ICC_PROFILE inside mdat
    const innerBaseJpeg = buildMinimalJpeg(6000, 4000);
    const track0Jpeg = concatBytes(
      innerBaseJpeg.subarray(0, 2),
      makeJpegSegment(0xe2, concatBytes(ascii("ICC_PROFILE\0"), new Uint8Array([1, 1]), cr3Icc)),
      innerBaseJpeg.subarray(2)
    );

    const ftyp = makeIsoBox("ftyp", concatBytes(ascii("crx "), u32(1, false), ascii("crx isom")));
    const metaUuid = makeIsoBox(
      "uuid",
      concatBytes(
        hexToBytes("85c0b687820f11e08111f4ce462b6a48"),
        makeIsoBox("CMT1", cmt1),
        makeIsoBox("CMT2", cmt2),
        makeIsoBox("CMT4", cmt4)
      )
    );
    const xmpUuid = makeIsoBox(
      "uuid",
      concatBytes(hexToBytes("be7acfcb97a942e89c71999491e3afac"), ascii(cr3Xmp))
    );

    // Build trak[0] pointing into mdat where track0Jpeg will live
    const makeTrak = (jpegOffset: number, jpegSize: number) => {
      const visualEntryPayload = new Uint8Array(new ArrayBuffer(32));
      const vdv = new DataView(visualEntryPayload.buffer);
      vdv.setUint16(24, 6000, false);
      vdv.setUint16(26, 4000, false);
      const stsd = makeIsoBox(
        "stsd",
        concatBytes(new Uint8Array(4), u32(1, false), makeIsoBox("jpeg", visualEntryPayload))
      );
      const stsz = makeIsoBox("stsz", concatBytes(new Uint8Array(4), u32(jpegSize, false), u32(1, false)));
      const stco = makeIsoBox("stco", concatBytes(new Uint8Array(4), u32(1, false), u32(jpegOffset, false)));
      return makeIsoBox("trak", makeIsoBox("mdia", makeIsoBox("minf", makeIsoBox("stbl", concatBytes(stsd, stsz, stco)))));
    };

    const dummyMoov = makeIsoBox("moov", concatBytes(metaUuid, makeTrak(0, track0Jpeg.byteLength)));
    const mdatHeaderSize = 8;
    const realJpegOffset = ftyp.byteLength + dummyMoov.byteLength + xmpUuid.byteLength + mdatHeaderSize;
    const realMoov = makeIsoBox("moov", concatBytes(metaUuid, makeTrak(realJpegOffset, track0Jpeg.byteLength)));
    const mdat = makeIsoBox("mdat", track0Jpeg);
    const cr3Buffer = concatBytes(ftyp, realMoov, xmpUuid, mdat);

    // Direct merge helper sanity check
    const mergedTiff = mergeCr3CmtBlocksToTiff(cmt1, cmt2, cmt4);
    expect(mergedTiff).not.toBeNull();

    // Full CR3 extraction + splice into bare JPEG
    const packet = extractOriginalMetadataPacket(cr3Buffer, "IMG_R50_0042.CR3");
    expect(packet.exifTiff).not.toBeNull();
    expect(new TextDecoder().decode(packet.xmpXml!)).toBe(cr3Xmp);
    expect(Array.from(packet.iccProfile!)).toEqual(Array.from(cr3Icc));

    const bareJpeg = buildMinimalJpeg(6000, 4000);
    const outBlob = await splicePreservedMetadataIntoJpegBlob(
      new Blob([bareJpeg], { type: "image/jpeg" }),
      packet,
      { outWidth: 6000, outHeight: 4000, forceOrientation1: true }
    );
    const outPacket = extractOriginalMetadataPacket(await blobToUint8Array(outBlob));
    const t = inspectTiff(outPacket.exifTiff!);

    expect(t.byteOrder).toBe("II");
    expect(readAsciiVal(t.ifd0.get(0x010f))).toBe("Canon");
    expect(readAsciiVal(t.ifd0.get(0x0110))).toBe("Canon EOS R50");
    expect(readU16LE(t.ifd0.get(0x0112))).toBe(1);
    expect(readAsciiVal(t.ifd0.get(0x0132))).toBe("2026:07:21 19:05:11");
    expect(readRatLE(t.exif.get(0x829a))).toEqual([1, 1250]);
    expect(readRatLE(t.exif.get(0x829d))).toEqual([40, 10]);
    expect(readU16LE(t.exif.get(0x8827))).toBe(800);
    expect(readAsciiVal(t.exif.get(0x9003))).toBe("2026:07:21 19:05:11");
    expect(readAsciiVal(t.exif.get(0x9004))).toBe("2026:07:21 19:05:11");
    expect(readAsciiVal(t.exif.get(0x9011))).toBe("+03:00");
    expect(readSRatLE(t.exif.get(0x9204))).toEqual([2, 3]);
    expect(readRatLE(t.exif.get(0x920a))).toEqual([85, 1]);
    expect(readAsciiVal(t.exif.get(0x9291))).toBe("89");
    expect(readAsciiVal(t.exif.get(0xa433))).toBe("Canon");
    expect(readAsciiVal(t.exif.get(0xa434)).trim()).toBe("RF85mm F2 MACRO IS STM");
    expect(readAsciiVal(t.gps.get(0x0001))).toBe("N");
    expect(readRat3LE(t.gps.get(0x0002))).toEqual([
      [48, 1],
      [51, 1],
      [2952, 100],
    ]);
    expect(readAsciiVal(t.gps.get(0x0003))).toBe("E");
    expect(readRat3LE(t.gps.get(0x0004))).toEqual([
      [2, 1],
      [21, 1],
      [792, 100],
    ]);
    expect(readRatLE(t.gps.get(0x0006))).toEqual([350, 10]);
    expect(new TextDecoder().decode(outPacket.xmpXml!)).toBe(cr3Xmp);
    expect(Array.from(outPacket.iccProfile!)).toEqual(Array.from(cr3Icc));

    // Also verify cr3Parser extended metadata (CMT4 GPS + LensMake + ExposureBias) & raised 80 MB stsz cap
    const ext = parseCr3ExtendedMetadata(cr3Buffer);
    expect(ext.lensMake).toBe("Canon");
    expect(ext.exposureBiasEv).toBeCloseTo(0.67, 2);
    expect(ext.gps?.latitude).toBeCloseTo(48 + 51 / 60 + 29.52 / 3600, 5);
    expect(ext.gps?.longitude).toBeCloseTo(2 + 21 / 60 + 7.92 / 3600, 5);
    expect(ext.gps?.altitude).toBeCloseTo(35, 3);

    const big54MpMoov = makeIsoBox("moov", makeTrak(4096, 42_000_000));
    const loc = extractCr3FullJpegTrackLocation(concatBytes(ftyp, big54MpMoov));
    expect(loc).toEqual({ offset: 4096, size: 42_000_000, width: 6000, height: 4000 });
  });

  it("3. Normalizes Big-Endian (MM\\0*) TIFF EXIF input cleanly to valid Little-Endian (II*\\0) TIFF", () => {
    const mmTiff = buildTestTiff({
      le: false,
      ifd0: [
        { tag: 0x010f, type: 2, count: 6, valueBytes: ascii0("Nikon") },
        { tag: 0x0110, type: 2, count: 10, valueBytes: ascii0("NIKON Z 8") },
        { tag: 0x0112, type: 3, count: 1, valueBytes: u16(8, false) },
      ],
      exifIfd: [
        { tag: 0x829a, type: 5, count: 1, valueBytes: rat(1, 250, false) },
        { tag: 0x829d, type: 5, count: 1, valueBytes: rat(28, 10, false) },
        { tag: 0x8827, type: 3, count: 1, valueBytes: u16(1600, false) },
        { tag: 0x9204, type: 10, count: 1, valueBytes: srat(-2, 3, false) },
        { tag: 0xa434, type: 2, count: 22, valueBytes: ascii0("NIKKOR Z 24-70mm f/2.8") },
        // Custom DOUBLE tag to verify 8-byte endian swapping
        { tag: 0xc001, type: 12, count: 1, valueBytes: f64(3.1415926535, false) },
      ],
      gpsIfd: [
        { tag: 0x0001, type: 2, count: 2, valueBytes: ascii0("S") },
        { tag: 0x0002, type: 5, count: 3, valueBytes: rat3([33, 1], [52, 1], [768, 100], false) },
        { tag: 0x0006, type: 5, count: 1, valueBytes: rat(425, 10, false) },
      ],
    });

    const normalized = normalizeExifTiffForJpegExport(mmTiff, {
      outWidth: 8256,
      outHeight: 5504,
      forceOrientation1: true,
    });
    expect(normalized).not.toBeNull();
    expect(normalized![0]).toBe(0x49);
    expect(normalized![1]).toBe(0x49);
    expect(normalized![2]).toBe(0x2a);
    expect(normalized![3]).toBe(0x00);

    const t = inspectTiff(normalized!);
    expect(t.byteOrder).toBe("II");
    expect(readAsciiVal(t.ifd0.get(0x010f))).toBe("Nikon");
    expect(readAsciiVal(t.ifd0.get(0x0110))).toBe("NIKON Z 8");
    expect(readU16LE(t.ifd0.get(0x0112))).toBe(1);
    expect(readRatLE(t.exif.get(0x829a))).toEqual([1, 250]);
    expect(readRatLE(t.exif.get(0x829d))).toEqual([28, 10]);
    expect(readU16LE(t.exif.get(0x8827))).toBe(1600);
    expect(readSRatLE(t.exif.get(0x9204))).toEqual([-2, 3]);
    expect(readAsciiVal(t.exif.get(0xa434))).toBe("NIKKOR Z 24-70mm f/2.8");
    expect(readU32LE(t.exif.get(0xa002))).toBe(8256);
    expect(readU32LE(t.exif.get(0xa003))).toBe(5504);

    const dblEntry = t.exif.get(0xc001)!;
    const dblVal = new DataView(dblEntry.bytes.buffer, dblEntry.bytes.byteOffset, 8).getFloat64(0, true);
    expect(dblVal).toBeCloseTo(3.1415926535, 9);

    expect(readAsciiVal(t.gps.get(0x0001))).toBe("S");
    expect(readRat3LE(t.gps.get(0x0002))).toEqual([
      [33, 1],
      [52, 1],
      [768, 100],
    ]);
    expect(readRatLE(t.gps.get(0x0006))).toEqual([425, 10]);
  });

  it("4. TIFF-RAW (.DNG/.CR2) strips raw geometry & DNG tags while preserving Camera/Lens/Exposure/GPS/XMP/ICC/IPTC", () => {
    const dngXmp = '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF/></x:xmpmeta>';
    const dngIcc = ascii("PROPHOTO_RGB_DNG_ICC");
    const dngIptc = ascii("8BIM_DNG_IPTC_BLOCK");

    const dngBytes = buildTestTiff({
      le: true,
      ifd0: [
        // Raw geometry / DNG tags that MUST be stripped
        { tag: 0x0100, type: 4, count: 1, valueBytes: u32(6000, true) }, // ImageWidth
        { tag: 0x0101, type: 4, count: 1, valueBytes: u32(4000, true) }, // ImageLength
        { tag: 0x0102, type: 3, count: 1, valueBytes: u16(14, true) }, // BitsPerSample
        { tag: 0x0103, type: 3, count: 1, valueBytes: u16(7, true) }, // Compression
        { tag: 0x0106, type: 3, count: 1, valueBytes: u16(32803, true) }, // PhotometricInterpretation (CFA)
        { tag: 0x0111, type: 4, count: 1, valueBytes: u32(4096, true) }, // StripOffsets
        { tag: 0x0115, type: 3, count: 1, valueBytes: u16(1, true) }, // SamplesPerPixel
        { tag: 0x0116, type: 4, count: 1, valueBytes: u32(4000, true) }, // RowsPerStrip
        { tag: 0x0117, type: 4, count: 1, valueBytes: u32(12000000, true) }, // StripByteCounts
        { tag: 0x011c, type: 3, count: 1, valueBytes: u16(1, true) }, // PlanarConfiguration
        { tag: 0x014a, type: 4, count: 1, valueBytes: u32(2048, true) }, // SubIFDs
        { tag: 0x828d, type: 3, count: 2, valueBytes: concatBytes(u16(2, true), u16(2, true)) }, // CFARepeatPatternDim
        { tag: 0x828e, type: 1, count: 4, valueBytes: new Uint8Array([0, 1, 1, 2]) }, // CFAPattern
        { tag: 0xc612, type: 1, count: 4, valueBytes: new Uint8Array([1, 4, 0, 0]) }, // DNGVersion
        { tag: 0xc621, type: 10, count: 1, valueBytes: srat(6500, 10000, true) }, // ColorMatrix1
        // Container-level metadata blobs extracted into separate packet fields
        { tag: 0x02bc, type: 1, count: dngXmp.length, valueBytes: ascii(dngXmp) },
        { tag: 0x8773, type: 7, count: dngIcc.length, valueBytes: dngIcc },
        { tag: 0x83bb, type: 7, count: dngIptc.length, valueBytes: dngIptc },
        // Camera tags that MUST be preserved
        { tag: 0x010f, type: 2, count: 6, valueBytes: ascii0("Leica") },
        { tag: 0x0110, type: 2, count: 10, valueBytes: ascii0("LEICA Q3 ") },
        { tag: 0x0112, type: 3, count: 1, valueBytes: u16(1, true) },
      ],
      exifIfd: [
        { tag: 0x829a, type: 5, count: 1, valueBytes: rat(1, 2000, true) },
        { tag: 0x829d, type: 5, count: 1, valueBytes: rat(17, 10, true) },
        { tag: 0x8827, type: 3, count: 1, valueBytes: u16(100, true) },
        { tag: 0x9003, type: 2, count: 20, valueBytes: ascii0("2026:05:10 08:12:33") },
        { tag: 0x920a, type: 5, count: 1, valueBytes: rat(28, 1, true) },
        { tag: 0xa434, type: 2, count: 24, valueBytes: ascii0("Summilux 28 f/1.7 ASPH.") },
      ],
      gpsIfd: [
        { tag: 0x0001, type: 2, count: 2, valueBytes: ascii0("N") },
        { tag: 0x0002, type: 5, count: 3, valueBytes: rat3([35, 1], [40, 1], [3432, 100], true) },
      ],
    });

    const packet = extractOriginalMetadataPacket(dngBytes, "L1000412.DNG");
    expect(packet.exifTiff).not.toBeNull();
    expect(new TextDecoder().decode(packet.xmpXml!)).toBe(dngXmp);
    expect(Array.from(packet.iccProfile!)).toEqual(Array.from(dngIcc));
    expect(Array.from(packet.iptcBlock!)).toEqual(Array.from(dngIptc));

    const t = inspectTiff(packet.exifTiff!);
    // Verify stripped tags are gone
    for (const stripped of [0x0100, 0x0101, 0x0102, 0x0103, 0x0106, 0x0111, 0x0115, 0x0116, 0x0117, 0x011c, 0x014a, 0x828d, 0x828e, 0xc612, 0xc621, 0x02bc, 0x8773, 0x83bb]) {
      expect(t.ifd0.has(stripped)).toBe(false);
    }
    // Verify Camera, Lens, Exposure, Date, and GPS tags survived
    expect(readAsciiVal(t.ifd0.get(0x010f))).toBe("Leica");
    expect(readAsciiVal(t.ifd0.get(0x0110)).trim()).toBe("LEICA Q3");
    expect(readRatLE(t.exif.get(0x829a))).toEqual([1, 2000]);
    expect(readRatLE(t.exif.get(0x829d))).toEqual([17, 10]);
    expect(readU16LE(t.exif.get(0x8827))).toBe(100);
    expect(readAsciiVal(t.exif.get(0x9003))).toBe("2026:05:10 08:12:33");
    expect(readAsciiVal(t.exif.get(0xa434))).toBe("Summilux 28 f/1.7 ASPH.");
    expect(readAsciiVal(t.gps.get(0x0001))).toBe("N");
  });

  it("5. HEIC (meta/iinf/iloc Exif + XMP + iprp/ipco/colr ICC) extracts all 3 metadata blocks accurately", () => {
    const heicTiff = buildTestTiff({
      le: false,
      ifd0: [
        { tag: 0x010f, type: 2, count: 6, valueBytes: ascii0("Apple") },
        { tag: 0x0110, type: 2, count: 14, valueBytes: ascii0("iPhone 16 Pro") },
        { tag: 0x0112, type: 3, count: 1, valueBytes: u16(6, false) },
      ],
      exifIfd: [
        { tag: 0x9003, type: 2, count: 20, valueBytes: ascii0("2026:08:01 11:20:30") },
        { tag: 0xa434, type: 2, count: 26, valueBytes: ascii0("iPhone 16 Pro main 24mm  ") },
      ],
    });
    const heicExifItem = concatBytes(u32(6, false), ascii("Exif\0\0"), heicTiff);
    const heicXmpItem = ascii('<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF/></x:xmpmeta>');
    const heicIcc = ascii("APPLE_DISPLAY_P3_HEIC_ICC");

    const ftyp = makeIsoBox("ftyp", concatBytes(ascii("heic"), u32(0, false), ascii("mif1heic")));
    const infeExif = makeIsoBox(
      "infe",
      concatBytes(new Uint8Array([2, 0, 0, 0]), u16(10, false), u16(0, false), ascii("Exif"), ascii0("Exif"))
    );
    const infeXmp = makeIsoBox(
      "infe",
      concatBytes(
        new Uint8Array([2, 0, 0, 0]),
        u16(11, false),
        u16(0, false),
        ascii("mime"),
        ascii0(""),
        ascii0("application/rdf+xml")
      )
    );
    const iinf = makeIsoBox(
      "iinf",
      concatBytes(new Uint8Array([0, 0, 0, 0]), u16(2, false), infeExif, infeXmp)
    );
    const colr = makeIsoBox("colr", concatBytes(ascii("prof"), heicIcc));
    const iprp = makeIsoBox("iprp", makeIsoBox("ipco", colr));

    const makeIloc = (exifOff: number, xmpOff: number) =>
      makeIsoBox(
        "iloc",
        concatBytes(
          new Uint8Array([1, 0, 0, 0]), // version 1
          new Uint8Array([0x44, 0x00]), // offsetSize=4, lengthSize=4, baseOffsetSize=0, indexSize=0
          u16(2, false), // 2 items
          // Item 10: Exif (construction_method=0)
          u16(10, false),
          u16(0, false), // construction_method=0
          u16(0, false), // data_ref_index
          u16(1, false), // extent_count
          u32(exifOff, false),
          u32(heicExifItem.byteLength, false),
          // Item 11: XMP (construction_method=0)
          u16(11, false),
          u16(0, false),
          u16(0, false),
          u16(1, false),
          u32(xmpOff, false),
          u32(heicXmpItem.byteLength, false)
        )
      );

    const dummyMeta = makeIsoBox("meta", concatBytes(new Uint8Array(4), iinf, makeIloc(0, 0), iprp));
    const mdatStart = ftyp.byteLength + dummyMeta.byteLength + 8;
    const exifFileOffset = mdatStart;
    const xmpFileOffset = mdatStart + heicExifItem.byteLength;
    const realMeta = makeIsoBox(
      "meta",
      concatBytes(new Uint8Array(4), iinf, makeIloc(exifFileOffset, xmpFileOffset), iprp)
    );
    const mdat = makeIsoBox("mdat", concatBytes(heicExifItem, heicXmpItem));
    const heicBytes = concatBytes(ftyp, realMeta, mdat);

    const packet = extractOriginalMetadataPacket(heicBytes, "IMG_9001.HEIC");
    expect(packet.exifTiff).not.toBeNull();
    expect(packet.xmpXml).not.toBeNull();
    expect(packet.iccProfile).not.toBeNull();

    const t = inspectTiff(packet.exifTiff!);
    expect(readAsciiVal(t.ifd0.get(0x010f))).toBe("Apple");
    expect(readAsciiVal(t.ifd0.get(0x0110))).toBe("iPhone 16 Pro");
    expect(readAsciiVal(t.exif.get(0x9003))).toBe("2026:08:01 11:20:30");
    expect(new TextDecoder().decode(packet.xmpXml!)).toBe(new TextDecoder().decode(heicXmpItem));
    expect(Array.from(packet.iccProfile!)).toEqual(Array.from(heicIcc));
  });

  it("6. 64 KB APP1 MakerNote overflow drops ONLY 0x927C MakerNote while preserving GPS, Lens, Camera, Exposure, and Date tags", () => {
    const hugeMakerNote = new Uint8Array(new ArrayBuffer(70_000));
    hugeMakerNote.fill(0x5a);

    const overflowingTiff = buildTestTiff({
      le: true,
      ifd0: [
        { tag: 0x010f, type: 2, count: 5, valueBytes: ascii0("Sony") },
        { tag: 0x0110, type: 2, count: 9, valueBytes: ascii0("ILCE-7M4") },
        { tag: 0x0112, type: 3, count: 1, valueBytes: u16(6, true) },
      ],
      exifIfd: [
        { tag: 0x829a, type: 5, count: 1, valueBytes: rat(1, 800, true) },
        { tag: 0x829d, type: 5, count: 1, valueBytes: rat(14, 10, true) },
        { tag: 0x8827, type: 3, count: 1, valueBytes: u16(320, true) },
        { tag: 0x9003, type: 2, count: 20, valueBytes: ascii0("2026:09:12 17:44:01") },
        { tag: 0x9011, type: 2, count: 7, valueBytes: ascii0("-07:00") },
        { tag: 0x927c, type: 7, count: hugeMakerNote.byteLength, valueBytes: hugeMakerNote },
        { tag: 0xa434, type: 2, count: 19, valueBytes: ascii0("FE 35mm F1.4 GM   ") },
      ],
      gpsIfd: [
        { tag: 0x0001, type: 2, count: 2, valueBytes: ascii0("N") },
        { tag: 0x0002, type: 5, count: 3, valueBytes: rat3([37, 1], [46, 1], [2964, 100], true) },
        { tag: 0x0003, type: 2, count: 2, valueBytes: ascii0("W") },
        { tag: 0x0004, type: 5, count: 3, valueBytes: rat3([122, 1], [25, 1], [984, 100], true) },
      ],
    });
    expect(overflowingTiff.byteLength).toBeGreaterThan(65_525);

    const normalized = normalizeExifTiffForJpegExport(overflowingTiff, {
      outWidth: 7008,
      outHeight: 4672,
    });
    expect(normalized).not.toBeNull();
    expect(normalized!.byteLength).toBeLessThanOrEqual(65_525);

    const t = inspectTiff(normalized!);
    expect(t.exif.has(0x927c)).toBe(false); // MakerNote dropped!
    expect(readAsciiVal(t.ifd0.get(0x010f))).toBe("Sony");
    expect(readAsciiVal(t.ifd0.get(0x0110))).toBe("ILCE-7M4");
    expect(readU16LE(t.ifd0.get(0x0112))).toBe(1);
    expect(readRatLE(t.exif.get(0x829a))).toEqual([1, 800]);
    expect(readRatLE(t.exif.get(0x829d))).toEqual([14, 10]);
    expect(readU16LE(t.exif.get(0x8827))).toBe(320);
    expect(readAsciiVal(t.exif.get(0x9003))).toBe("2026:09:12 17:44:01");
    expect(readAsciiVal(t.exif.get(0x9011))).toBe("-07:00");
    expect(readAsciiVal(t.exif.get(0xa434)).trim()).toBe("FE 35mm F1.4 GM");
    expect(readAsciiVal(t.gps.get(0x0001))).toBe("N");
    expect(readAsciiVal(t.gps.get(0x0003))).toBe("W");
  });

  it("7. PNG (eXIf + iTXt XMP) and WebP (EXIF + XMP + ICCP) extraction work cleanly", () => {
    const sampleTiff = buildTestTiff({
      le: true,
      ifd0: [{ tag: 0x010f, type: 2, count: 9, valueBytes: ascii0("FUJIFILM") }],
      exifIfd: [{ tag: 0x9003, type: 2, count: 20, valueBytes: ascii0("2026:04:01 12:00:00") }],
    });
    const sampleXmp = '<x:xmpmeta xmlns:x="adobe:ns:meta/">PNG_WEBP_XMP</x:xmpmeta>';
    const sampleIcc = ascii("WEBP_SRGB_ICC");

    // PNG container
    const makePngChunk = (type: string, data: Uint8Array) =>
      concatBytes(u32(data.byteLength, false), ascii(type), data, new Uint8Array(4));
    const itxtData = concatBytes(
      ascii0("XML:com.adobe.xmp"),
      new Uint8Array([0, 0]), // uncompressed
      ascii0(""), // languageTag
      ascii0(""), // translatedKeyword
      ascii(sampleXmp)
    );
    const pngBytes = concatBytes(
      new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      makePngChunk("eXIf", sampleTiff),
      makePngChunk("iTXt", itxtData),
      makePngChunk("IEND", new Uint8Array(0))
    );
    const pngPacket = extractOriginalMetadataPacket(pngBytes, "shot.png");
    expect(readAsciiVal(inspectTiff(pngPacket.exifTiff!).ifd0.get(0x010f))).toBe("FUJIFILM");
    expect(new TextDecoder().decode(pngPacket.xmpXml!)).toBe(sampleXmp);

    // WebP container (odd chunk sizes padded to even)
    const makeRiffChunk = (fourCC: string, data: Uint8Array) =>
      concatBytes(
        ascii(fourCC),
        u32(data.byteLength, true),
        data,
        data.byteLength % 2 === 1 ? new Uint8Array([0]) : new Uint8Array(0)
      );
    const webpBody = concatBytes(
      ascii("WEBP"),
      makeRiffChunk("EXIF", concatBytes(ascii("Exif\0\0"), sampleTiff)),
      makeRiffChunk("XMP ", ascii(sampleXmp)),
      makeRiffChunk("ICCP", sampleIcc)
    );
    const webpBytes = concatBytes(ascii("RIFF"), u32(webpBody.byteLength, true), webpBody);
    const webpPacket = extractOriginalMetadataPacket(webpBytes, "shot.webp");
    expect(readAsciiVal(inspectTiff(webpPacket.exifTiff!).ifd0.get(0x010f))).toBe("FUJIFILM");
    expect(new TextDecoder().decode(webpPacket.xmpXml!)).toBe(sampleXmp);
    expect(Array.from(webpPacket.iccProfile!)).toEqual(Array.from(sampleIcc));
  });

  it("8. Upgraded buildMinimalExifApp1 writes full exposure/lens/offset tags & injectMinimalExifIntoJpegBlob replaces stub APP1 instead of silently skipping", async () => {
    const photo = {
      capturedAt: "2026-06-14T10:32:15+03:00",
      exif: {
        cameraMake: "Canon",
        cameraModel: "Canon EOS R50",
        lens: "RF-S18-45mm F4.5-6.3 IS STM",
        iso: 400,
        shutterSpeed: "1/500s",
        aperture: 5.6,
        focalLength: 35,
      },
    };

    const app1 = buildMinimalExifApp1(photo);
    expect(app1).not.toBeNull();
    const parsedApp1 = inspectTiff(app1!.subarray(10));
    expect(readAsciiVal(parsedApp1.ifd0.get(0x010f))).toBe("Canon");
    expect(readAsciiVal(parsedApp1.ifd0.get(0x0110))).toBe("Canon EOS R50");
    expect(readU16LE(parsedApp1.ifd0.get(0x0112))).toBe(1);
    expect(readAsciiVal(parsedApp1.ifd0.get(0x0132))).toBe("2026:06:14 10:32:15");
    expect(readRatLE(parsedApp1.exif.get(0x829a))).toEqual([1, 500]);
    expect(readRatLE(parsedApp1.exif.get(0x829d))).toEqual([56, 10]);
    expect(readU16LE(parsedApp1.exif.get(0x8827))).toBe(400);
    expect(readAsciiVal(parsedApp1.exif.get(0x9003))).toBe("2026:06:14 10:32:15");
    expect(readAsciiVal(parsedApp1.exif.get(0x9004))).toBe("2026:06:14 10:32:15");
    expect(readAsciiVal(parsedApp1.exif.get(0x9011))).toBe("+03:00");
    expect(readRatLE(parsedApp1.exif.get(0x920a))).toEqual([35, 1]);
    expect(readAsciiVal(parsedApp1.exif.get(0xa434))).toBe("RF-S18-45mm F4.5-6.3 IS STM");

    // Also verify decimal shutter speed ("0.5s" -> [1, 2])
    const halfSecApp1 = buildMinimalExifApp1({
      capturedAt: "2026-06-14T10:32:15Z",
      exif: { ...photo.exif, shutterSpeed: "0.5s" },
    });
    const parsedHalf = inspectTiff(halfSecApp1!.subarray(10));
    expect(readRatLE(parsedHalf.exif.get(0x829a))).toEqual([1, 2]);
    expect(readAsciiVal(parsedHalf.exif.get(0x9011))).toBe("+00:00");

    // Build a JPEG with a bare 36-byte Orientation-only APP1 stub right after SOI
    const stubTiff = buildTestTiff({
      le: true,
      ifd0: [{ tag: 0x0112, type: 3, count: 1, valueBytes: u16(1, true) }],
    });
    const bareJpeg = buildMinimalJpeg(1600, 1200);
    const jpegWithStub = concatBytes(
      bareJpeg.subarray(0, 2),
      makeJpegSegment(0xe1, concatBytes(ascii("Exif\0\0"), stubTiff)),
      bareJpeg.subarray(2)
    );

    const injectedBlob = await injectMinimalExifIntoJpegBlob(
      new Blob([jpegWithStub], { type: "image/jpeg" }),
      photo
    );
    const injectedBytes = await blobToUint8Array(injectedBlob);
    expect(countJpegSegments(injectedBytes, 0xe1, ascii("Exif\0\0"))).toBe(1);

    const extracted = extractOriginalMetadataPacket(injectedBytes);
    const t = inspectTiff(extracted.exifTiff!);
    expect(readAsciiVal(t.ifd0.get(0x010f))).toBe("Canon");
    expect(readAsciiVal(t.ifd0.get(0x0110))).toBe("Canon EOS R50");
    expect(readAsciiVal(t.exif.get(0xa434))).toBe("RF-S18-45mm F4.5-6.3 IS STM");
  });
});
