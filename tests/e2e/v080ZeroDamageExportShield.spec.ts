import crypto from "node:crypto";
import { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";

/**
 * DarkKnight v0.80.x — Permanent Zero-Damage Final JPEG Regression Shield
 *
 * Self-contained, zero-fixture, real-browser WebGL2 + StreamingJpegEncoder + Chrome CMS
 * E2E verification locking in all 6 zero-damage guarantees:
 *   1. Universal 4:4:4 Full-Chroma Q98 (Single-Canvas + Mobile Tiled >15.9 MP)
 *   2. Wide-Gamut Display P3 & Adobe RGB ICC Integrity (Zero Double-Conversion + Explicit Wide-Gamut)
 *   3. Full EXIF / GPS / XMP / IPTC / Canon .CR3 Preservation & Strict Binary Grammar Linter
 *   4. All 8 EXIF Orientations (1..8) + Portrait Canon .CR3 (Orientation=6)
 *   5. Zero Tiled Seams (Halation +60, Night Denoise +60, Cross-Tile Clone & Heal Spots)
 *   6. Multi-Generation Non-Destructive Re-Edit Bit-for-Bit Identity & Zero Runtime Errors
 */

const MOBILE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";

// 4224 x 3792 = 16,017,408 px (> MAX_MOBILE_EXPORT_PIXELS 15,900,000 -> real tiled WebGL2 + StreamingJpegEncoder on Mobile,
// strictly < MAX_DESKTOP_SINGLE_CANVAS_PIXELS 32,000,000 -> single-canvas lossless PNG ground truth on Desktop!)
const TILED_W = 4224;
const TILED_H = 3792;

// ============================================================================
// Pure Binary Builders (ICC v2.1, TIFF/EXIF/GPS, JPEG Segments, Canon .CR3)
// ============================================================================

function concatU8(chunks: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.byteLength;
  }
  return out;
}

function asciiBytes(str: string): Uint8Array {
  const out = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i) & 0x7f;
  return out;
}

function utf8Bytes(str: string): Uint8Array {
  return new TextEncoder().encode(str);
}

function sha256Hex(bytes: Uint8Array): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function pad4(buf: Uint8Array): Uint8Array {
  const rem = buf.byteLength % 4;
  if (rem === 0) return buf;
  const out = new Uint8Array(buf.byteLength + (4 - rem));
  out.set(buf);
  return out;
}

function s15Fixed16(val: number): number {
  return Math.round(val * 65536) | 0;
}

function u16(v: number, le = true): Uint8Array {
  const b = new Uint8Array(2);
  new DataView(b.buffer).setUint16(0, v & 0xffff, le);
  return b;
}

function u32(v: number, le = true): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, v >>> 0, le);
  return b;
}

function rats(pairs: ReadonlyArray<readonly [number, number]>, le = true): Uint8Array {
  const b = new Uint8Array(pairs.length * 8);
  const dv = new DataView(b.buffer);
  for (let i = 0; i < pairs.length; i++) {
    dv.setUint32(i * 8, pairs[i][0] >>> 0, le);
    dv.setUint32(i * 8 + 4, pairs[i][1] >>> 0, le);
  }
  return b;
}

function makeXyzTag(x: number, y: number, z: number): Uint8Array {
  const b = new Uint8Array(20);
  const dv = new DataView(b.buffer);
  b.set(asciiBytes("XYZ "), 0);
  dv.setInt32(8, s15Fixed16(x), false);
  dv.setInt32(12, s15Fixed16(y), false);
  dv.setInt32(16, s15Fixed16(z), false);
  return b;
}

function makeCurvGammaTag(gamma: number): Uint8Array {
  const b = new Uint8Array(14);
  const dv = new DataView(b.buffer);
  b.set(asciiBytes("curv"), 0);
  dv.setUint32(8, 1, false);
  dv.setUint16(12, Math.round(gamma * 256), false);
  return pad4(b);
}

function makeCurvSrgbTag(): Uint8Array {
  const n = 256;
  const b = new Uint8Array(12 + n * 2);
  const dv = new DataView(b.buffer);
  b.set(asciiBytes("curv"), 0);
  dv.setUint32(8, n, false);
  for (let i = 0; i < n; i++) {
    const u = i / (n - 1);
    const lin = u <= 0.04045 ? u / 12.92 : Math.pow((u + 0.055) / 1.055, 2.4);
    dv.setUint16(12 + i * 2, Math.max(0, Math.min(65535, Math.round(lin * 65535))), false);
  }
  return pad4(b);
}

function makeDescTag(text: string): Uint8Array {
  const asc = asciiBytes(text + "\0");
  const b = new Uint8Array(12 + asc.length + 4 + 4 + 2 + 1 + 67);
  const dv = new DataView(b.buffer);
  b.set(asciiBytes("desc"), 0);
  dv.setUint32(8, asc.length, false);
  b.set(asc, 12);
  return pad4(b);
}

function makeTextTag(text: string): Uint8Array {
  const asc = asciiBytes(text + "\0");
  const b = new Uint8Array(8 + asc.length);
  b.set(asciiBytes("text"), 0);
  b.set(asc, 8);
  return pad4(b);
}

function buildRgbIccProfile(opts: {
  name: string;
  rXYZ: readonly [number, number, number];
  gXYZ: readonly [number, number, number];
  bXYZ: readonly [number, number, number];
  trcTag: Uint8Array;
}): Uint8Array {
  const tags: Array<readonly [string, Uint8Array]> = [
    ["desc", makeDescTag(opts.name)],
    ["cprt", makeTextTag("DarkKnight E2E Shield")],
    ["wtpt", makeXyzTag(0.95047, 1.0, 1.08883)],
    ["rXYZ", makeXyzTag(opts.rXYZ[0], opts.rXYZ[1], opts.rXYZ[2])],
    ["gXYZ", makeXyzTag(opts.gXYZ[0], opts.gXYZ[1], opts.gXYZ[2])],
    ["bXYZ", makeXyzTag(opts.bXYZ[0], opts.bXYZ[1], opts.bXYZ[2])],
    ["rTRC", opts.trcTag],
    ["gTRC", opts.trcTag],
    ["bTRC", opts.trcTag],
  ];

  const headerSize = 128;
  const tagTableSize = 4 + tags.length * 12;
  let cursor = headerSize + tagTableSize;
  const tableBuf = new Uint8Array(tagTableSize);
  const tableDv = new DataView(tableBuf.buffer);
  tableDv.setUint32(0, tags.length, false);

  const dataChunks: Uint8Array[] = [];
  for (let i = 0; i < tags.length; i++) {
    const [sig, data] = tags[i];
    tableBuf.set(asciiBytes(sig), 4 + i * 12);
    tableDv.setUint32(4 + i * 12 + 4, cursor, false);
    tableDv.setUint32(4 + i * 12 + 8, data.byteLength, false);
    dataChunks.push(data);
    cursor += data.byteLength;
  }

  const header = new Uint8Array(headerSize);
  const hdv = new DataView(header.buffer);
  hdv.setUint32(0, cursor, false);
  header.set(asciiBytes("appl"), 4);
  hdv.setUint32(8, 0x02100000, false);
  header.set(asciiBytes("mntr"), 12);
  header.set(asciiBytes("RGB "), 16);
  header.set(asciiBytes("XYZ "), 20);
  hdv.setUint16(24, 2025, false);
  hdv.setUint16(26, 1, false);
  hdv.setUint16(28, 1, false);
  header.set(asciiBytes("acsp"), 36);
  header.set(asciiBytes("APPL"), 40);
  hdv.setUint32(64, 0, false);
  hdv.setInt32(68, s15Fixed16(0.9642), false);
  hdv.setInt32(72, s15Fixed16(1.0), false);
  hdv.setInt32(76, s15Fixed16(0.8249), false);

  return concatU8([header, tableBuf, ...dataChunks]);
}

const ICC_ADOBE_RGB = buildRgbIccProfile({
  name: "Adobe RGB (1998)",
  rXYZ: [0.60974, 0.31111, 0.01947],
  gXYZ: [0.20528, 0.62567, 0.06087],
  bXYZ: [0.14919, 0.06322, 0.74457],
  trcTag: makeCurvGammaTag(2.19921875),
});

const ICC_DISPLAY_P3 = buildRgbIccProfile({
  name: "Display P3",
  rXYZ: [0.51512, 0.2412, -0.00105],
  gXYZ: [0.29198, 0.69225, 0.04189],
  bXYZ: [0.1571, 0.06657, 0.78407],
  trcTag: makeCurvSrgbTag(),
});

interface TiffEntrySpec {
  tag: number;
  type: number;
  count: number;
  rawBytes: Uint8Array;
  _ptr?: "exif" | "gps";
}

function makeAsciiTag(tag: number, str: string): TiffEntrySpec {
  const b = concatU8([utf8Bytes(str), new Uint8Array([0])]);
  return { tag, type: 2, count: b.byteLength, rawBytes: b };
}
function makeShortTag(tag: number, val: number, le = true): TiffEntrySpec {
  return { tag, type: 3, count: 1, rawBytes: u16(val, le) };
}
function makeLongTag(tag: number, val: number, le = true): TiffEntrySpec {
  return { tag, type: 4, count: 1, rawBytes: u32(val, le) };
}
function makeByteTag(tag: number, arr: readonly number[]): TiffEntrySpec {
  const b = new Uint8Array(arr);
  return { tag, type: 1, count: b.byteLength, rawBytes: b };
}
function makeUndefTag(tag: number, b: Uint8Array): TiffEntrySpec {
  return { tag, type: 7, count: b.byteLength, rawBytes: b };
}
function makeRatTag(tag: number, pairs: ReadonlyArray<readonly [number, number]>, le = true): TiffEntrySpec {
  return { tag, type: 5, count: pairs.length, rawBytes: rats(pairs, le) };
}

function buildTiff(
  ifd0Raw: readonly TiffEntrySpec[],
  exifRaw: readonly TiffEntrySpec[] = [],
  gpsRaw: readonly TiffEntrySpec[] = [],
  le = true
): Uint8Array {
  const ifd0: TiffEntrySpec[] = [...ifd0Raw];
  const exif: TiffEntrySpec[] = [...exifRaw].sort((a, b) => a.tag - b.tag);
  const gps: TiffEntrySpec[] = [...gpsRaw].sort((a, b) => a.tag - b.tag);

  if (exif.length > 0) {
    ifd0.push({ tag: 0x8769, type: 4, count: 1, rawBytes: u32(0, le), _ptr: "exif" });
  }
  if (gps.length > 0) {
    ifd0.push({ tag: 0x8825, type: 4, count: 1, rawBytes: u32(0, le), _ptr: "gps" });
  }
  ifd0.sort((a, b) => a.tag - b.tag);

  let cursor = 8;
  const ifd0Off = cursor;
  cursor += 2 + ifd0.length * 12 + 4;
  const ifd0Data = new Map<TiffEntrySpec, number>();
  for (const e of ifd0) {
    if (e.rawBytes.byteLength > 4) {
      if (cursor % 2) cursor++;
      ifd0Data.set(e, cursor);
      cursor += e.rawBytes.byteLength;
    }
  }

  let exifOff = 0;
  const exifData = new Map<TiffEntrySpec, number>();
  if (exif.length > 0) {
    if (cursor % 2) cursor++;
    exifOff = cursor;
    cursor += 2 + exif.length * 12 + 4;
    for (const e of exif) {
      if (e.rawBytes.byteLength > 4) {
        if (cursor % 2) cursor++;
        exifData.set(e, cursor);
        cursor += e.rawBytes.byteLength;
      }
    }
  }

  let gpsOff = 0;
  const gpsData = new Map<TiffEntrySpec, number>();
  if (gps.length > 0) {
    if (cursor % 2) cursor++;
    gpsOff = cursor;
    cursor += 2 + gps.length * 12 + 4;
    for (const e of gps) {
      if (e.rawBytes.byteLength > 4) {
        if (cursor % 2) cursor++;
        gpsData.set(e, cursor);
        cursor += e.rawBytes.byteLength;
      }
    }
  }

  for (const e of ifd0) {
    if (e._ptr === "exif") e.rawBytes = u32(exifOff, le);
    if (e._ptr === "gps") e.rawBytes = u32(gpsOff, le);
  }

  const out = new Uint8Array(cursor);
  const dv = new DataView(out.buffer);
  out[0] = le ? 0x49 : 0x4d;
  out[1] = le ? 0x49 : 0x4d;
  dv.setUint16(2, 42, le);
  dv.setUint32(4, ifd0Off, le);

  const writeIfd = (off: number, entries: readonly TiffEntrySpec[], dataMap: Map<TiffEntrySpec, number>) => {
    dv.setUint16(off, entries.length, le);
    let pos = off + 2;
    for (const e of entries) {
      dv.setUint16(pos, e.tag, le);
      dv.setUint16(pos + 2, e.type, le);
      dv.setUint32(pos + 4, e.count, le);
      if (e.rawBytes.byteLength <= 4) {
        out.set(e.rawBytes, pos + 8);
      } else {
        const dOff = dataMap.get(e)!;
        dv.setUint32(pos + 8, dOff, le);
        out.set(e.rawBytes, dOff);
      }
      pos += 12;
    }
    dv.setUint32(pos, 0, le);
  };

  writeIfd(ifd0Off, ifd0, ifd0Data);
  if (exif.length > 0) writeIfd(exifOff, exif, exifData);
  if (gps.length > 0) writeIfd(gpsOff, gps, gpsData);
  return out;
}

function makeJpegSeg(marker: number, payload: Uint8Array): Uint8Array {
  const len = payload.byteLength + 2;
  return concatU8([new Uint8Array([0xff, marker, (len >> 8) & 0xff, len & 0xff]), payload]);
}

function buildIccApp2Segment(iccBytes: Uint8Array): Uint8Array {
  const prefix = asciiBytes("ICC_PROFILE\0");
  return makeJpegSeg(0xe2, concatU8([prefix, new Uint8Array([1, 1]), iccBytes]));
}

function buildSimpleExifApp1(orientation = 1, make = "Canon", model = "EOS R5"): Uint8Array {
  const tiff = buildTiff(
    [
      makeAsciiTag(0x010f, make),
      makeAsciiTag(0x0110, model),
      makeShortTag(0x0112, orientation, true),
      makeAsciiTag(0x0132, "2025:06:14 10:32:15"),
    ],
    [],
    [],
    true
  );
  return makeJpegSeg(0xe1, concatU8([asciiBytes("Exif\0\0"), tiff]));
}

function buildDeadSeaGpsTags(le = true): TiffEntrySpec[] {
  return [
    makeByteTag(0x0000, [2, 3, 0, 0]),
    makeAsciiTag(0x0001, "S"),
    makeRatTag(0x0002, [[31, 1], [33, 1], [3240, 100]], le),
    makeAsciiTag(0x0003, "W"),
    makeRatTag(0x0004, [[70, 1], [39, 1], [1850, 100]], le),
    makeByteTag(0x0005, [1]), // Below sea level (-430.5 m)
    makeRatTag(0x0006, [[4305, 10]], le),
    makeRatTag(0x0007, [[14, 1], [25, 1], [5975, 100]], le),
    makeAsciiTag(0x0010, "T"),
    makeRatTag(0x0011, [[2475, 10]], le),
    makeAsciiTag(0x001d, "2025:08:19"),
  ];
}

function buildRichMetadataSegments(origW: number, origH: number, orientation = 1): Uint8Array[] {
  const ifd0 = [
    makeLongTag(0x0100, origW, true), // Stale ImageWidth -> must be stripped on cropped/edited export
    makeLongTag(0x0101, origH, true), // Stale ImageLength -> must be stripped on cropped/edited export
    makeAsciiTag(0x010f, "Canon"),
    makeAsciiTag(0x0110, "Canon EOS R5 Mark II"),
    makeShortTag(0x0112, orientation, true),
    makeAsciiTag(0x0132, "2025:09:20 16:45:12"),
    makeAsciiTag(0x013b, "Yoav Shield QA"),
    makeAsciiTag(0x8298, "(c) 2025 DarkKnight Shield"),
  ];
  const exif = [
    makeRatTag(0x829a, [[1, 500]], true),
    makeRatTag(0x829d, [[28, 10]], true),
    makeShortTag(0x8827, 65535, true), // Saturated standard ISO -> true ISO in 0x8832!
    makeLongTag(0x8832, 102400, true), // RecommendedExposureIndex = ISO 102400
    makeAsciiTag(0x9003, "2025:09:20 16:45:12"),
    makeAsciiTag(0x9011, "+03:00"),
    makeRatTag(0x920a, [[50, 1]], true),
    makeUndefTag(0x927c, new Uint8Array(320).fill(0x5a)), // MakerNote -> must be stripped!
    makeAsciiTag(0x9291, "412"),
    makeShortTag(0xa001, 1, true),
    makeLongTag(0xa002, origW, true),
    makeLongTag(0xa003, origH, true),
    makeAsciiTag(0xa434, "RF50mm F1.2 L USM"),
  ];
  const gps = buildDeadSeaGpsTags(true);
  const tiff = buildTiff(ifd0, exif, gps, true);
  const exifSeg = makeJpegSeg(0xe1, concatU8([asciiBytes("Exif\0\0"), tiff]));

  const xmpXml = `<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmp:Rating="5"><dc:creator><rdf:Seq><rdf:li>Shield Rich Author</rdf:li></rdf:Seq></dc:creator></rdf:Description></rdf:RDF></x:xmpmeta><?xpacket end="w"?>`;
  const xmpSeg = makeJpegSeg(0xe1, concatU8([asciiBytes("http://ns.adobe.com/xap/1.0/\0"), utf8Bytes(xmpXml)]));

  const iptcRecord = concatU8([
    new Uint8Array([0x1c, 0x02, 0x50, 0x00, 0x0c]),
    asciiBytes("Yoav Shield!"),
  ]);
  const iptcPadded = iptcRecord.byteLength % 2 ? concatU8([iptcRecord, new Uint8Array([0])]) : iptcRecord;
  const bim = concatU8([
    asciiBytes("8BIM"),
    new Uint8Array([0x04, 0x04, 0x00, 0x00]),
    u32(iptcRecord.byteLength, false),
    iptcPadded,
  ]);
  const iptcSeg = makeJpegSeg(0xed, concatU8([asciiBytes("Photoshop 3.0\0"), bim]));

  return [exifSeg, xmpSeg, iptcSeg];
}

function stripApp2IccSegments(jpegBytes: Uint8Array): Uint8Array {
  if (jpegBytes[0] !== 0xff || jpegBytes[1] !== 0xd8) return jpegBytes;
  const out: Uint8Array[] = [jpegBytes.subarray(0, 2)];
  let pos = 2;
  while (pos + 1 < jpegBytes.byteLength) {
    if (jpegBytes[pos] !== 0xff) {
      out.push(jpegBytes.subarray(pos));
      break;
    }
    const segStart = pos;
    while (pos < jpegBytes.byteLength && jpegBytes[pos] === 0xff) pos++;
    if (pos >= jpegBytes.byteLength) {
      out.push(jpegBytes.subarray(segStart));
      break;
    }
    const marker = jpegBytes[pos++];
    if (marker === 0xda || marker === 0xd9) {
      out.push(jpegBytes.subarray(segStart));
      break;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      out.push(jpegBytes.subarray(segStart, pos));
      continue;
    }
    if (pos + 2 > jpegBytes.byteLength) {
      out.push(jpegBytes.subarray(segStart));
      break;
    }
    const segLen = (jpegBytes[pos] << 8) | jpegBytes[pos + 1];
    const segEnd = pos + segLen;
    let isIcc = false;
    if (marker === 0xe2 && segLen > 14) {
      const hdr = String.fromCharCode(...jpegBytes.subarray(pos + 2, pos + 14));
      if (hdr === "ICC_PROFILE\0") isIcc = true;
    }
    if (!isIcc) out.push(jpegBytes.subarray(segStart, segEnd));
    pos = segEnd;
  }
  return concatU8(out);
}

function injectSegmentsIntoJpeg(jpegBytes: Uint8Array, segments: readonly Uint8Array[]): Uint8Array {
  if (jpegBytes[0] !== 0xff || jpegBytes[1] !== 0xd8) throw new Error("Not a JPEG");
  let insertPos = 2;
  if (jpegBytes[2] === 0xff && jpegBytes[3] === 0xe0) {
    const app0Len = (jpegBytes[4] << 8) | jpegBytes[5];
    insertPos = 4 + app0Len;
  }
  return concatU8([jpegBytes.subarray(0, insertPos), ...segments, jpegBytes.subarray(insertPos)]);
}

const CANON_META_UUID = new Uint8Array([
  0x85, 0xc0, 0xb6, 0x87, 0x82, 0x0f, 0x11, 0xe0,
  0x81, 0x11, 0xf4, 0xce, 0x46, 0x2b, 0x6a, 0x48,
]);
const CANON_PRVW_UUID = new Uint8Array([
  0xea, 0xf4, 0x2b, 0x5e, 0x1c, 0x98, 0x4b, 0x88,
  0xb9, 0xfb, 0xb7, 0xdc, 0x40, 0x6e, 0x4d, 0x16,
]);
const XMP_UUID = new Uint8Array([
  0xbe, 0x7a, 0xcf, 0xcb, 0x97, 0xa9, 0x42, 0xe8,
  0x9c, 0x71, 0x99, 0x94, 0x91, 0xe3, 0xaf, 0xac,
]);

function makeIsoBox(type4: string, payload: Uint8Array): Uint8Array {
  const total = 8 + payload.byteLength;
  const hdr = new Uint8Array(8);
  new DataView(hdr.buffer).setUint32(0, total, false);
  hdr.set(asciiBytes(type4), 4);
  return concatU8([hdr, payload]);
}

function makeUuidBox(uuid16: Uint8Array, payload: Uint8Array): Uint8Array {
  return makeIsoBox("uuid", concatU8([uuid16, payload]));
}

function buildSyntheticCr3(opts: {
  bareJpeg: Uint8Array;
  rawWidth: number;
  rawHeight: number;
  cmt1: Uint8Array;
  cmt2?: Uint8Array;
  cmt3?: Uint8Array;
  cmt4?: Uint8Array;
  tailXmpXml?: Uint8Array;
}): Uint8Array {
  const ftyp = makeIsoBox(
    "ftyp",
    concatU8([asciiBytes("crx "), new Uint8Array([0, 0, 0, 1]), asciiBytes("crx "), asciiBytes("isom")])
  );
  const metaBoxes: Uint8Array[] = [makeIsoBox("CMT1", opts.cmt1)];
  if (opts.cmt2) metaBoxes.push(makeIsoBox("CMT2", opts.cmt2));
  if (opts.cmt3) metaBoxes.push(makeIsoBox("CMT3", opts.cmt3));
  if (opts.cmt4) metaBoxes.push(makeIsoBox("CMT4", opts.cmt4));
  const canonMetaUuid = makeUuidBox(CANON_META_UUID, concatU8(metaBoxes));

  const buildMoov = (trackOffset: number): Uint8Array => {
    const jpegEntryPayload = new Uint8Array(78);
    const jdv = new DataView(jpegEntryPayload.buffer);
    jdv.setUint16(24, opts.rawWidth, false);
    jdv.setUint16(26, opts.rawHeight, false);
    const jpegEntry = makeIsoBox("jpeg", jpegEntryPayload);
    const stsdHdr = new Uint8Array(8);
    new DataView(stsdHdr.buffer).setUint32(4, 1, false);
    const stsd = makeIsoBox("stsd", concatU8([stsdHdr, jpegEntry]));

    const stsz = makeIsoBox(
      "stsz",
      concatU8([new Uint8Array(4), u32(opts.bareJpeg.byteLength, false), u32(1, false)])
    );
    const stco = makeIsoBox(
      "stco",
      concatU8([new Uint8Array(4), u32(1, false), u32(trackOffset, false)])
    );
    const stbl = makeIsoBox("stbl", concatU8([stsd, stsz, stco]));
    const minf = makeIsoBox("minf", stbl);
    const mdia = makeIsoBox("mdia", minf);
    const trak = makeIsoBox("trak", mdia);
    return makeIsoBox("moov", concatU8([canonMetaUuid, trak]));
  };

  const prvwUuid = makeUuidBox(
    CANON_PRVW_UUID,
    makeIsoBox("PRVW", concatU8([new Uint8Array(16), opts.bareJpeg]))
  );
  const dummyMoov = buildMoov(0);
  const mdatOffset = ftyp.byteLength + dummyMoov.byteLength + prvwUuid.byteLength + 8;
  const realMoov = buildMoov(mdatOffset);
  const mdat = makeIsoBox("mdat", opts.bareJpeg);
  const tailXmp = opts.tailXmpXml ? makeUuidBox(XMP_UUID, opts.tailXmpXml) : new Uint8Array(0);

  return concatU8([ftyp, realMoov, prvwUuid, mdat, tailXmp]);
}

// ============================================================================
// Independent Strict Binary Grammar Linter (JPEG + TIFF 6.0 / EXIF 2.32 + ICC + XMP + IPTC)
// ============================================================================

interface LintTagEntry {
  tag: number;
  type: number;
  count: number;
  val: unknown;
}

interface LintResult {
  ok: boolean;
  errors: string[];
  meta: {
    size: number;
    sofWidth: number;
    sofHeight: number;
    subsampling: string;
    samplingHex: number[] | null;
    hasEoi: boolean;
    trailingBytes: number;
    hasExif: boolean;
    exifEndian: string | null;
    exifOrientation: number | null;
    exifColorSpace: number | null;
    exifPixelX: number | null;
    exifPixelY: number | null;
    hasMakerNote: boolean;
    hasStaleIfd0Dims: boolean;
    hasGpsIfd: boolean;
    hasXmp: boolean;
    hasIptc: boolean;
    hasIcc: boolean;
    iccSize: number;
    iccDesc: string | null;
  };
  iccBytes: Uint8Array | null;
  xmpText: string | null;
  ifd0: Map<number, LintTagEntry>;
  exifIfd: Map<number, LintTagEntry>;
  gpsIfd: Map<number, LintTagEntry>;
}

function strictLintJpeg(
  bytes: Uint8Array,
  opts: {
    expectEdited?: boolean;
    expectSubsampling?: string | null;
    expectColorSpace?: "srgb" | "displayP3" | "adobeRgb" | null;
    expectXmp?: boolean;
    expectIptc?: boolean;
    expectGps?: boolean;
  } = {}
): LintResult {
  const {
    expectEdited = true,
    expectSubsampling = null,
    expectColorSpace = null,
    expectXmp = false,
    expectIptc = false,
    expectGps = false,
  } = opts;

  const errors: string[] = [];
  const meta = {
    size: bytes.byteLength,
    sofWidth: 0,
    sofHeight: 0,
    subsampling: "unknown",
    samplingHex: null as number[] | null,
    hasEoi: false,
    trailingBytes: -1,
    hasExif: false,
    exifEndian: null as string | null,
    exifOrientation: null as number | null,
    exifColorSpace: null as number | null,
    exifPixelX: null as number | null,
    exifPixelY: null as number | null,
    hasMakerNote: false,
    hasStaleIfd0Dims: false,
    hasGpsIfd: false,
    hasXmp: false,
    hasIptc: false,
    hasIcc: false,
    iccSize: 0,
    iccDesc: null as string | null,
  };

  let ifd0 = new Map<number, LintTagEntry>();
  let exifIfd = new Map<number, LintTagEntry>();
  let gpsIfd = new Map<number, LintTagEntry>();
  let iccBytes: Uint8Array | null = null;
  let xmpText: string | null = null;

  if (bytes.byteLength < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    errors.push("Missing JPEG SOI (FF D8)");
    return { ok: false, errors, meta, iccBytes, xmpText, ifd0, exifIfd, gpsIfd };
  }

  let hasDqt = false;
  let hasSof0 = false;
  let hasDht = false;
  let hasSos = false;
  const iccChunks = new Map<number, Uint8Array>();
  let iccDeclaredTotal = 0;
  let exifTiff: Uint8Array | null = null;

  let pos = 2;
  let sosDataStart = -1;

  while (pos < bytes.byteLength) {
    if (bytes[pos] !== 0xff) {
      errors.push(`Non-FF byte 0x${bytes[pos].toString(16)} at offset ${pos} before SOS`);
      break;
    }
    while (pos < bytes.byteLength && bytes[pos] === 0xff) pos++;
    if (pos >= bytes.byteLength) {
      errors.push("Truncated marker at EOF before SOS");
      break;
    }
    const marker = bytes[pos++];
    if (marker === 0xd9) {
      errors.push("Premature EOI before SOS");
      break;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (pos + 2 > bytes.byteLength) {
      errors.push(`Truncated segment length for marker FF ${marker.toString(16)}`);
      break;
    }
    const segLen = (bytes[pos] << 8) | bytes[pos + 1];
    if (segLen < 2 || pos + segLen > bytes.byteLength) {
      errors.push(`Out-of-bounds segment length ${segLen} for marker FF ${marker.toString(16)}`);
      break;
    }
    const pStart = pos + 2;
    const pEnd = pos + segLen;

    if (marker === 0xdb) hasDqt = true;
    else if (marker === 0xc4) hasDht = true;
    else if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (marker === 0xc0) hasSof0 = true;
      if (segLen < 17) {
        errors.push(`SOF segment too short (${segLen})`);
      } else {
        meta.sofHeight = (bytes[pStart + 1] << 8) | bytes[pStart + 2];
        meta.sofWidth = (bytes[pStart + 3] << 8) | bytes[pStart + 4];
        if (bytes[pStart + 5] === 3) {
          const yS = bytes[pStart + 7];
          const cbS = bytes[pStart + 10];
          const crS = bytes[pStart + 13];
          meta.samplingHex = [yS, cbS, crS];
          if (yS === 0x11 && cbS === 0x11 && crS === 0x11) meta.subsampling = "4:4:4";
          else if (yS === 0x22 && cbS === 0x11 && crS === 0x11) meta.subsampling = "4:2:0";
          else if (yS === 0x21 && cbS === 0x11 && crS === 0x11) meta.subsampling = "4:2:2";
          else meta.subsampling = `0x${yS.toString(16)}/0x${cbS.toString(16)}/0x${crS.toString(16)}`;
        }
      }
    } else if (marker === 0xe1) {
      const head = new TextDecoder("latin1").decode(bytes.subarray(pStart, Math.min(pEnd, pStart + 32)));
      if (head.startsWith("Exif\0\0")) {
        meta.hasExif = true;
        if (!exifTiff) exifTiff = bytes.subarray(pStart + 6, pEnd);
      } else if (head.startsWith("http://ns.adobe.com/xap/1.0/\0")) {
        meta.hasXmp = true;
        xmpText = new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(pStart + 29, pEnd));
      }
    } else if (marker === 0xe2 && segLen > 16) {
      const head = new TextDecoder("latin1").decode(bytes.subarray(pStart, pStart + 12));
      if (head === "ICC_PROFILE\0") {
        const seq = bytes[pStart + 12];
        const tot = bytes[pStart + 13];
        if (seq < 1 || seq > tot) {
          errors.push(`Invalid ICC chunk sequence ${seq}/${tot}`);
        } else if (iccChunks.has(seq)) {
          errors.push(`Duplicate ICC chunk sequence ${seq}/${tot}`);
        } else {
          iccDeclaredTotal = tot;
          iccChunks.set(seq, bytes.subarray(pStart + 14, pEnd));
        }
      }
    } else if (marker === 0xed && segLen > 16) {
      const head = new TextDecoder("latin1").decode(bytes.subarray(pStart, pStart + 14));
      if (head === "Photoshop 3.0\0") meta.hasIptc = true;
    } else if (marker === 0xda) {
      hasSos = true;
      sosDataStart = pEnd;
      break;
    }

    pos = pEnd;
  }

  if (!hasDqt) errors.push("Missing DQT (FF DB)");
  if (!hasSof0) errors.push("Missing SOF0 (FF C0)");
  if (!hasDht) errors.push("Missing DHT (FF C4)");
  if (!hasSos) errors.push("Missing SOS (FF DA)");

  // Validate byte-stuffed entropy scan through EOI (FF D9) + 0 trailing bytes
  if (sosDataStart > 0) {
    let sp = sosDataStart;
    while (sp < bytes.byteLength) {
      if (bytes[sp] === 0xff) {
        if (sp + 1 >= bytes.byteLength) {
          errors.push(`Dangling 0xFF at EOF (offset ${sp})`);
          break;
        }
        const next = bytes[sp + 1];
        if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) {
          sp += 2;
          continue;
        }
        if (next === 0xff) {
          sp += 1;
          continue;
        }
        if (next === 0xd9) {
          meta.hasEoi = true;
          meta.trailingBytes = bytes.byteLength - (sp + 2);
          break;
        }
        errors.push(`Illegal unstuffed marker FF ${next.toString(16).toUpperCase()} in scan at ${sp}`);
        break;
      }
      sp++;
    }
    if (!meta.hasEoi) errors.push("Missing EOI (FF D9)");
    else if (meta.trailingBytes !== 0) errors.push(`Non-zero trailing bytes after EOI: ${meta.trailingBytes}`);
  }

  if (expectSubsampling && meta.subsampling !== expectSubsampling) {
    errors.push(`Expected subsampling ${expectSubsampling}, got ${meta.subsampling}`);
  }

  // Strictly validate TIFF 6.0 / EXIF 2.32
  if (exifTiff) {
    if (exifTiff.byteLength < 8) {
      errors.push(`EXIF TIFF truncated (${exifTiff.byteLength}B)`);
    } else {
      const le = exifTiff[0] === 0x49 && exifTiff[1] === 0x49;
      const be = exifTiff[0] === 0x4d && exifTiff[1] === 0x4d;
      meta.exifEndian = le ? "II" : be ? "MM" : "INVALID";
      if (!le && !be) {
        errors.push(`Invalid TIFF byte order`);
      } else {
        if (expectEdited && !le) errors.push(`Expected little-endian TIFF on edited render, got ${meta.exifEndian}`);
        const dv = new DataView(exifTiff.buffer, exifTiff.byteOffset, exifTiff.byteLength);
        if (dv.getUint16(2, le) !== 42) errors.push(`Invalid TIFF magic`);

        const typeSizes: Record<number, number> = {
          1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8,
        };
        const tiffBuf = exifTiff;
        const lintIfd = (ifdName: string, off: number): Map<number, LintTagEntry> => {
          const map = new Map<number, LintTagEntry>();
          if (off < 8 || off + 2 > tiffBuf.byteLength) {
            errors.push(`${ifdName}: IFD offset ${off} out of bounds`);
            return map;
          }
          const count = dv.getUint16(off, le);
          const endIfd = off + 2 + count * 12 + 4;
          if (endIfd > tiffBuf.byteLength) {
            errors.push(`${ifdName}: truncated IFD`);
            return map;
          }
          let prevTag = -1;
          for (let i = 0; i < count; i++) {
            const ep = off + 2 + i * 12;
            const tag = dv.getUint16(ep, le);
            const type = dv.getUint16(ep + 2, le);
            const cnt = dv.getUint32(ep + 4, le);
            if (tag <= prevTag) {
              errors.push(`${ifdName}: tags NOT strictly ascending (0x${tag.toString(16)} <= 0x${prevTag.toString(16)})`);
            }
            prevTag = tag;
            const elemSize = typeSizes[type];
            if (!elemSize) {
              errors.push(`${ifdName}: unknown TIFF type ${type} on 0x${tag.toString(16)}`);
              continue;
            }
            const byteLen = cnt * elemSize;
            let valOff = ep + 8;
            if (byteLen > 4) {
              valOff = dv.getUint32(ep + 8, le);
              if (valOff < 8 || valOff + byteLen > tiffBuf.byteLength) {
                errors.push(`${ifdName}: tag 0x${tag.toString(16)} offset ${valOff}+${byteLen} out of bounds`);
                continue;
              }
            }
            let val: unknown = null;
            if (type === 1 && cnt === 1) val = tiffBuf[valOff];
            else if (type === 3 && cnt === 1) val = dv.getUint16(valOff, le);
            else if (type === 4 && cnt === 1) val = dv.getUint32(valOff, le);
            else if (type === 2) {
              let end = valOff + byteLen;
              while (end > valOff && tiffBuf[end - 1] === 0) end--;
              val = new TextDecoder("utf-8", { fatal: false }).decode(tiffBuf.subarray(valOff, end));
            } else if (type === 5) {
              const arr: Array<[number, number]> = [];
              for (let k = 0; k < cnt; k++) {
                arr.push([dv.getUint32(valOff + k * 8, le), dv.getUint32(valOff + k * 8 + 4, le)]);
              }
              val = arr;
            }
            map.set(tag, { tag, type, count: cnt, val });
          }
          return map;
        };

        const ifd0Off = dv.getUint32(4, le);
        ifd0 = lintIfd("IFD0", ifd0Off);
        if (ifd0.has(0x0112)) meta.exifOrientation = Number(ifd0.get(0x0112)!.val);
        if (ifd0.has(0x0100) || ifd0.has(0x0101)) {
          meta.hasStaleIfd0Dims = true;
          if (expectEdited) errors.push("Stale IFD0 0x0100/0x0101 dimensions present on edited render");
        }
        if (expectEdited && meta.exifOrientation !== 1) {
          errors.push(`Edited render Orientation=${meta.exifOrientation} (expected 1)`);
        }

        const exifPtr = ifd0.get(0x8769)?.val;
        if (typeof exifPtr === "number" && exifPtr > 0) {
          exifIfd = lintIfd("ExifIFD", exifPtr);
          if (exifIfd.has(0xa001)) meta.exifColorSpace = Number(exifIfd.get(0xa001)!.val);
          if (exifIfd.has(0xa002)) meta.exifPixelX = Number(exifIfd.get(0xa002)!.val);
          if (exifIfd.has(0xa003)) meta.exifPixelY = Number(exifIfd.get(0xa003)!.val);
          if (exifIfd.has(0x927c)) {
            meta.hasMakerNote = true;
            if (expectEdited) errors.push("Forbidden 0x927C MakerNote present on edited render");
          }
          if (expectEdited) {
            if (meta.exifPixelX !== meta.sofWidth) {
              errors.push(`PixelXDimension (${meta.exifPixelX}) !== SOF0.width (${meta.sofWidth})`);
            }
            if (meta.exifPixelY !== meta.sofHeight) {
              errors.push(`PixelYDimension (${meta.exifPixelY}) !== SOF0.height (${meta.sofHeight})`);
            }
          }
        } else if (expectEdited) {
          errors.push("Missing ExifIFD (0x8769) on edited render");
        }

        const gpsPtr = ifd0.get(0x8825)?.val;
        if (typeof gpsPtr === "number" && gpsPtr > 0) {
          meta.hasGpsIfd = true;
          gpsIfd = lintIfd("GPSInfoIFD", gpsPtr);
        } else if (expectGps) {
          errors.push("Expected GPSInfoIFD (0x8825) missing");
        }
      }
    }
  } else if (expectEdited) {
    errors.push("Missing APP1 Exif segment on edited render");
  }

  // Strictly validate ICC v2.1 header & tag table bounds
  if (iccDeclaredTotal > 0) {
    if (iccChunks.size !== iccDeclaredTotal) {
      errors.push(`Incomplete ICC chunks: ${iccChunks.size}/${iccDeclaredTotal}`);
    } else {
      const ordered: Uint8Array[] = [];
      for (let i = 1; i <= iccDeclaredTotal; i++) {
        const ch = iccChunks.get(i);
        if (!ch) errors.push(`Missing ICC chunk ${i}`);
        else ordered.push(ch);
      }
      if (ordered.length === iccDeclaredTotal) {
        const icc = concatU8(ordered);
        iccBytes = icc;
        meta.hasIcc = true;
        meta.iccSize = icc.byteLength;
        if (icc.byteLength < 132) {
          errors.push(`ICC profile too small (${icc.byteLength}B)`);
        } else {
          const dv = new DataView(icc.buffer, icc.byteOffset, icc.byteLength);
          if (dv.getUint32(0, false) !== icc.byteLength) {
            errors.push(`ICC header profileSize mismatch`);
          }
          if (String.fromCharCode(...icc.subarray(36, 40)) !== "acsp") {
            errors.push("Invalid ICC acsp signature");
          }
          const tagCount = dv.getUint32(128, false);
          if (132 + tagCount * 12 > icc.byteLength) {
            errors.push("ICC tag table overflows profile");
          } else {
            for (let i = 0; i < tagCount; i++) {
              const base = 132 + i * 12;
              const sig = String.fromCharCode(...icc.subarray(base, base + 4));
              const off = dv.getUint32(base + 4, false);
              const sz = dv.getUint32(base + 8, false);
              if (off < 128 || sz === 0 || off + sz > icc.byteLength) {
                errors.push(`ICC tag "${sig}" out of bounds`);
                continue;
              }
              if (sig === "desc" && off + 12 <= icc.byteLength) {
                const dType = String.fromCharCode(...icc.subarray(off, off + 4));
                if (dType === "desc") {
                  const len = dv.getUint32(off + 8, false);
                  if (len > 0 && off + 12 + len <= icc.byteLength) {
                    meta.iccDesc = String.fromCharCode(...icc.subarray(off + 12, off + 12 + len - 1));
                  }
                } else if (dType === "mluc") {
                  meta.iccDesc = "mluc-profile";
                }
              }
            }
          }
        }
      }
    }
  } else if (expectEdited) {
    errors.push("Missing APP2 ICC_PROFILE segment");
  }

  if (expectColorSpace === "srgb") {
    if (!meta.iccDesc || !/srgb/i.test(meta.iccDesc)) {
      errors.push(`Expected sRGB ICC desc, got "${meta.iccDesc}"`);
    }
    if (meta.exifColorSpace !== 1) {
      errors.push(`Expected EXIF ColorSpace=1 for sRGB, got ${meta.exifColorSpace}`);
    }
  } else if (expectColorSpace === "displayP3") {
    if (!meta.iccDesc || !/p3/i.test(meta.iccDesc)) {
      errors.push(`Expected Display P3 ICC desc, got "${meta.iccDesc}"`);
    }
    if (meta.exifColorSpace !== 65535) {
      errors.push(`Expected EXIF ColorSpace=65535 for Display P3, got ${meta.exifColorSpace}`);
    }
  } else if (expectColorSpace === "adobeRgb") {
    if (!meta.iccDesc || !/adobe/i.test(meta.iccDesc)) {
      errors.push(`Expected Adobe RGB ICC desc, got "${meta.iccDesc}"`);
    }
    if (meta.exifColorSpace !== 65535) {
      errors.push(`Expected EXIF ColorSpace=65535 for Adobe RGB, got ${meta.exifColorSpace}`);
    }
  }

  if (expectXmp && (!meta.hasXmp || !xmpText || !xmpText.includes("<x:xmpmeta") || !xmpText.includes("</x:xmpmeta>"))) {
    errors.push("Expected valid XMP packet missing or malformed");
  }
  if (expectIptc && !meta.hasIptc) {
    errors.push("Expected APP13 IPTC segment missing");
  }

  return { ok: errors.length === 0, errors, meta, iccBytes, xmpText, ifd0, exifIfd, gpsIfd };
}

// ============================================================================
// Live Browser App Harness (Capture Exports, Import, Export UI & Outbox)
// ============================================================================

const DEFAULT_EDITS_OBJ = {
  processVersion: 2,
  cameraProfile: "standard",
  temperature: 0,
  tint: 0,
  exposure: 0,
  contrast: 0,
  highlights: 0,
  shadows: 0,
  whites: 0,
  blacks: 0,
  vibrance: 0,
  saturation: 0,
  cropX: 0,
  cropY: 0,
  cropW: 1,
  cropH: 1,
  straighten: 0,
  rotation: 0,
  flipH: false,
  flipV: false,
  texture: 0,
  clarity: 0,
  dehaze: 0,
  vignette: 0,
  curveHighlights: 0,
  curveLights: 0,
  curveDarks: 0,
  curveShadows: 0,
  hsl: {
    red: { h: 0, s: 0, l: 0 },
    orange: { h: 0, s: 0, l: 0 },
    yellow: { h: 0, s: 0, l: 0 },
    green: { h: 0, s: 0, l: 0 },
    aqua: { h: 0, s: 0, l: 0 },
    blue: { h: 0, s: 0, l: 0 },
    purple: { h: 0, s: 0, l: 0 },
    magenta: { h: 0, s: 0, l: 0 },
  },
  bwEnabled: false,
  bwMix: { red: 0, orange: 0, yellow: 0, green: 0, aqua: 0, blue: 0, purple: 0, magenta: 0 },
  splitHighlightHue: 0,
  splitHighlightSat: 0,
  splitMidtoneHue: 0,
  splitMidtoneSat: 0,
  splitShadowHue: 0,
  splitShadowSat: 0,
  splitBalance: 0,
  splitShadowLum: 0,
  splitMidtoneLum: 0,
  splitHighlightLum: 0,
  splitBlending: 50,
  sharpness: 0,
  grainAmount: 0,
  masks: [],
  lensDistortion: 0,
  lensDistortionK2: 0,
  lensConstrainCrop: true,
  lensChromaticAberration: 0,
  lensDefringe: 0,
  lensVignette: 0,
  perspectiveVertical: 0,
  perspectiveHorizontal: 0,
  pointCurveRgb: [{ x: 0, y: 0 }, { x: 1, y: 1 }],
  pointCurveRed: [{ x: 0, y: 0 }, { x: 1, y: 1 }],
  pointCurveGreen: [{ x: 0, y: 0 }, { x: 1, y: 1 }],
  pointCurveBlue: [{ x: 0, y: 0 }, { x: 1, y: 1 }],
  spots: [],
  calShadowTint: 0,
  calRedHue: 0,
  calRedSat: 0,
  calGreenHue: 0,
  calGreenSat: 0,
  calBlueHue: 0,
  calBlueSat: 0,
  nrLuminance: 0,
  nrColor: 0,
  nrDetail: 50,
  nrSmoothness: 50,
  nrNightMode: false,
  lut3d: { id: null, name: null, intensity: 100 },
  halationAmount: 0,
  halationThreshold: 82,
  halationSpread: 50,
};

interface AppSession {
  ctx: BrowserContext;
  page: Page;
  consoleErrors: string[];
  pageErrors: string[];
  close: () => Promise<void>;
}

async function createAppSession(
  browser: Browser,
  baseURL: string | undefined,
  isMobile: boolean,
  desktopViewport: { width: number; height: number } = { width: 1280, height: 800 }
): Promise<AppSession> {
  const ctx = await browser.newContext(
    isMobile
      ? {
          baseURL,
          viewport: { width: 390, height: 844 },
          userAgent: MOBILE_UA,
          hasTouch: true,
          isMobile: true,
          deviceScaleFactor: 2,
        }
      : {
          baseURL,
          viewport: desktopViewport,
          deviceScaleFactor: 1,
        }
  );
  const page = await ctx.newPage();
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];

  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  page.on("pageerror", (err) => {
    pageErrors.push(err.message || String(err));
  });

  await page.addInitScript(() => {
    const w = window as unknown as Record<string, unknown>;
    const exportsArr: Array<{ fileName: string; blob: Blob }> = [];
    const blobMap = new Map<string, Blob>();
    w.__CAPTURED_EXPORTS__ = exportsArr;
    w.__BLOB_URL_MAP__ = blobMap;

    // Seed pipeline config once per fresh browser context (eliminates an entire goto + reload cycle!)
    if (!sessionStorage.getItem("__dk_shield_init__")) {
      sessionStorage.setItem("__dk_shield_init__", "1");
      localStorage.clear();
      localStorage.setItem(
        "dk_pipeline_config_v1",
        JSON.stringify({
          schemaVersion: 1,
          setupCompleted: true,
          sources: [
            {
              id: "src-device",
              kind: "device_picker",
              label: "Device Files",
              enabled: true,
              preferCr3: true,
            },
          ],
          destination: {
            kind: "mobile_share",
            albumTitle: "DarkKnight",
            outputDir: null,
            format: "jpeg",
            quality: 98,
            writeXmpSidecar: false,
            autoDeliverOnApprove: true,
          },
          autoEnhanceOnIngest: false,
        })
      );
    }

    const origCreateObjUrl = URL.createObjectURL.bind(URL);
    URL.createObjectURL = function (obj: Blob | MediaSource) {
      const u = origCreateObjUrl(obj);
      if (obj instanceof Blob) blobMap.set(u, obj);
      return u;
    };

    const origClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () {
      if (this.download && this.href && blobMap.has(this.href)) {
        const list = w.__CAPTURED_EXPORTS__ as Array<{ fileName: string; blob: Blob }>;
        list.push({ fileName: this.download, blob: blobMap.get(this.href)! });
        return;
      }
      return origClick.apply(this);
    };

    try {
      Object.defineProperty(navigator, "canShare", { configurable: true, value: () => false });
    } catch {
      // ignore
    }
  });

  await page.goto("/", { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="browser-file-input"]', { state: "attached", timeout: 15_000 });

  return {
    ctx,
    page,
    consoleErrors,
    pageErrors,
    close: async () => {
      await ctx.close();
    },
  };
}

async function pollUntil<T>(fn: () => Promise<T | null | false | undefined>, timeoutMs: number, label: string): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}`);
}

async function importFileIntoApp(
  page: Page,
  file: { name: string; mimeType: string; bytes: Uint8Array }
): Promise<string> {
  const beforeIds = await page.evaluate(() => {
    const raw = localStorage.getItem("darkknight_catalog_v1");
    const arr: Array<{ id: string }> = raw ? JSON.parse(raw) : [];
    return arr.map((p) => p.id);
  });

  const input = page.locator('[data-testid="browser-file-input"]').first();
  await input.setInputFiles({
    name: file.name,
    mimeType: file.mimeType,
    buffer: Buffer.from(file.bytes),
  });

  const photoId = await pollUntil(
    async () =>
      await page.evaluate(
        ({ prev, targetName }: { prev: string[]; targetName: string }) => {
          const raw = localStorage.getItem("darkknight_catalog_v1");
          if (!raw) return null;
          const arr: Array<{ id: string; fileName: string }> = JSON.parse(raw);
          const added = arr.find((p) => p.fileName === targetName && !prev.includes(p.id));
          return added ? added.id : null;
        },
        { prev: beforeIds, targetName: file.name }
      ),
    25_000,
    `catalog entry for ${file.name}`
  );

  await pollUntil(
    async () =>
      await page.evaluate(async (pid: string) => {
        return await new Promise<boolean>((resolve) => {
          const req = indexedDB.open("darkknight_browser_media_v1");
          req.onsuccess = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains("raw_originals")) {
              db.close();
              return resolve(false);
            }
            const tx = db.transaction("raw_originals", "readonly");
            const g = tx.objectStore("raw_originals").get("raw:" + pid);
            g.onsuccess = () => {
              const ok = Boolean(g.result);
              db.close();
              resolve(ok);
            };
            g.onerror = () => {
              db.close();
              resolve(false);
            };
          };
          req.onerror = () => resolve(false);
        });
      }, photoId),
    20_000,
    `IDB raw_originals for ${file.name}`
  );

  return photoId;
}

async function exportPhotoViaUi(
  page: Page,
  photoId: string,
  editsPatch: Record<string, unknown> | null,
  isMobile: boolean,
  opts: {
    quality?: number;
    format?: "jpeg" | "png";
    colorSpace?: "srgb" | "displayP3" | "adobeRgb";
    timeoutMs?: number;
  } = {}
): Promise<{ bytes: Uint8Array; fileName: string }> {
  const { quality = 98, format = "jpeg", colorSpace = "srgb", timeoutMs = 40_000 } = opts;

  await page.evaluate(
    ({ pid, patch, def }) => {
      const raw = localStorage.getItem("darkknight_catalog_v1");
      const arr: Array<{ id: string; flag: string; edits: Record<string, unknown> }> = raw ? JSON.parse(raw) : [];
      const p = arr.find((x) => x.id === pid);
      if (!p) throw new Error("Photo not found in catalog: " + pid);
      for (const item of arr) item.flag = item.id === pid ? "none" : "reject";
      if (patch !== null) p.edits = { ...def, ...patch };
      localStorage.setItem("darkknight_catalog_v1", JSON.stringify(arr));
    },
    { pid: photoId, patch: editsPatch, def: DEFAULT_EDITS_OBJ }
  );

  await page.reload({ waitUntil: "domcontentloaded" });
  await page.evaluate(() => {
    (window as unknown as Record<string, unknown>).__CAPTURED_EXPORTS__ = [];
  });

  // Wait for InboxView to select the target photo, then open Export Modal directly via Ctrl+Shift+E
  // (skips DevelopView mount & duplicate preview render while exercising the exact real Export Modal!)
  await page.locator('[data-testid="btn-inbox-edit"]').waitFor({ state: "visible", timeout: 15_000 });
  await page.keyboard.press("Control+Shift+E");

  const modal = page.locator('[data-testid="export-modal"]');
  const openedByShortcut = await modal.waitFor({ state: "visible", timeout: 3_000 }).then(() => true).catch(() => false);
  if (!openedByShortcut) {
    await page.locator('[data-testid="btn-inbox-edit"]').click();
    const btnOpenExport = isMobile
      ? page.locator('[data-testid="mobile-hud-export"]')
      : page.locator('[data-testid="btn-open-export"]');
    await btnOpenExport.waitFor({ state: "visible", timeout: 15_000 });
    await btnOpenExport.click();
    await modal.waitFor({ state: "visible", timeout: 10_000 });
  }

  if (format !== "jpeg") {
    await page.locator(`[data-testid="export-format-${format}"]`).click();
  } else {
    await page.locator('[data-testid="export-quality-slider"]').fill(String(quality));
  }

  if (colorSpace !== "srgb") {
    await page.locator('[data-testid="select-export-color-space"]').selectOption(colorSpace);
  }

  await page.locator('[data-testid="btn-confirm-export"]').click();
  await page.waitForFunction(
    () => ((window as unknown as Record<string, unknown[]>).__CAPTURED_EXPORTS__?.length ?? 0) > 0,
    undefined,
    { timeout: timeoutMs }
  );

  const exported = await page.evaluate(async () => {
    const arr = (window as unknown as Record<string, Array<{ fileName: string; blob: Blob }>>).__CAPTURED_EXPORTS__;
    const cap = arr[arr.length - 1];
    const u8 = new Uint8Array(await cap.blob.arrayBuffer());
    let bin = "";
    const step = 32768;
    for (let i = 0; i < u8.length; i += step) {
      bin += String.fromCharCode(...u8.subarray(i, i + step));
    }
    return { fileName: cap.fileName, b64: btoa(bin) };
  });

  return {
    bytes: new Uint8Array(Buffer.from(exported.b64, "base64")),
    fileName: exported.fileName,
  };
}

async function exportPhotoViaOutbox(
  page: Page,
  photoId: string,
  editsPatch: Record<string, unknown> | null
): Promise<Uint8Array> {
  await page.evaluate(
    async ({ pid, patch, def }) => {
      const raw = localStorage.getItem("darkknight_catalog_v1");
      const arr: Array<{ id: string; fileName: string; flag: string; edits: Record<string, unknown> }> = raw
        ? JSON.parse(raw)
        : [];
      const p = arr.find((x) => x.id === pid);
      if (!p) throw new Error("Photo not found: " + pid);
      p.flag = "pick";
      if (patch !== null) p.edits = { ...def, ...patch };
      localStorage.setItem("darkknight_catalog_v1", JSON.stringify(arr));
      localStorage.setItem(
        "dk_pipeline_outbox_v1",
        JSON.stringify([
          {
            photoId: pid,
            fileName: p.fileName,
            destinationKind: "mobile_share",
            status: "queued",
            waitingReason: null,
            editHash: "shield-" + Date.now(),
            attempts: 0,
            enqueuedAt: new Date().toISOString(),
            deliveredAt: null,
            lastError: null,
            renderedBlobKey: null,
          },
        ])
      );
      await new Promise<void>((resolve) => {
        const req = indexedDB.open("darkknight_browser_media_v1");
        req.onsuccess = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains("outbox_blobs")) {
            db.close();
            return resolve();
          }
          const tx = db.transaction("outbox_blobs", "readwrite");
          tx.objectStore("outbox_blobs").delete("outbox:" + pid);
          tx.oncomplete = tx.onerror = () => {
            db.close();
            resolve();
          };
        };
        req.onerror = () => resolve();
      });
    },
    { pid: photoId, patch: editsPatch, def: DEFAULT_EDITS_OBJ }
  );

  await page.reload({ waitUntil: "domcontentloaded" });

  const val = await pollUntil(
    async () =>
      await page.evaluate(async (pid: string) => {
        const raw = localStorage.getItem("dk_pipeline_outbox_v1");
        const list: Array<{ photoId: string; status: string; lastError?: string }> = raw ? JSON.parse(raw) : [];
        const item = list.find((x) => x.photoId === pid);
        if (item?.status === "failed") return { error: item.lastError || "outbox failed" };
        if (item?.status !== "ready_to_share" && item?.status !== "delivered") return null;

        const b64 = await new Promise<string | null>((resolve) => {
          const req = indexedDB.open("darkknight_browser_media_v1");
          req.onsuccess = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains("outbox_blobs")) {
              db.close();
              return resolve(null);
            }
            const tx = db.transaction("outbox_blobs", "readonly");
            const g = tx.objectStore("outbox_blobs").get("outbox:" + pid);
            g.onsuccess = async () => {
              const blob = g.result;
              db.close();
              if (!(blob instanceof Blob)) return resolve(null);
              const u8 = new Uint8Array(await blob.arrayBuffer());
              let bin = "";
              const step = 32768;
              for (let i = 0; i < u8.length; i += step) {
                bin += String.fromCharCode(...u8.subarray(i, i + step));
              }
              resolve(btoa(bin));
            };
            g.onerror = () => {
              db.close();
              resolve(null);
            };
          };
          req.onerror = () => resolve(null);
        });
        return b64 ? { b64 } : null;
      }, photoId),
    30_000,
    `outbox blob for ${photoId}`
  );

  if (val.error || !val.b64) throw new Error("Outbox failed: " + val.error);
  return new Uint8Array(Buffer.from(val.b64, "base64"));
}

// ============================================================================
// Fast In-Browser Synthetic Image Generator & Chrome CMS / Pixel Metrics Engine
// (Runs RGBA generation & pixel metrics directly in V8 typed arrays -> zero 64MB CDP copies!)
// ============================================================================

async function createUtilPage(browser: Browser): Promise<{ ctx: BrowserContext; page: Page }> {
  const ctx = await browser.newContext({ viewport: { width: 800, height: 600 } });
  const page = await ctx.newPage();
  await page.setContent("<!doctype html><html><body></body></html>");
  return { ctx, page };
}

/**
 * Generates a 1px V & H Red/Green + Neutral Gray (0..255) chart inside Chrome, encodes PNG,
 * AND evaluates an exported JPEG directly against the exact in-memory ground-truth RGBA.
 */
async function generateChromaChartPngInBrowser(
  utilPage: Page,
  width: number,
  height: number,
  chartW = width,
  chartH = height
): Promise<Uint8Array> {
  const b64 = await utilPage.evaluate(async ({ W, H, CW, CH }) => {
    const rgba = new Uint8ClampedArray(W * H * 4);
    for (let i = 0; i < W * H; i++) {
      const o = i << 2;
      rgba[o] = 128;
      rgba[o + 1] = 128;
      rgba[o + 2] = 128;
      rgba[o + 3] = 255;
    }

    const grayBarW = Math.floor((CW - 128) / 256);
    const grayX0 = 64;
    const grayY0 = Math.floor(CH * 0.08);
    const grayY1 = Math.floor(CH * 0.28);
    for (let y = grayY0; y < grayY1; y++) {
      for (let v = 0; v < 256; v++) {
        const xs = grayX0 + v * grayBarW;
        for (let dx = 0; dx < grayBarW; dx++) {
          const o = (y * W + xs + dx) << 2;
          rgba[o] = v;
          rgba[o + 1] = v;
          rgba[o + 2] = v;
        }
      }
    }

    const fillStripes = (
      x0: number,
      y0: number,
      bw: number,
      bh: number,
      horiz: boolean,
      cA: [number, number, number],
      cB: [number, number, number]
    ) => {
      for (let y = y0; y < y0 + bh; y++) {
        for (let x = x0; x < x0 + bw; x++) {
          const idx = horiz ? y - y0 : x - x0;
          const c = (idx & 1) === 0 ? cA : cB;
          const o = (y * W + x) << 2;
          rgba[o] = c[0];
          rgba[o + 1] = c[1];
          rgba[o + 2] = c[2];
        }
      }
    };

    const py0 = Math.floor(CH * 0.36);
    const ph = Math.floor(CH * 0.26);
    const pw = Math.floor((CW - 160) / 4);
    const gap = 16;
    fillStripes(64, py0, pw, ph, false, [255, 0, 0], [0, 255, 0]);
    fillStripes(64 + (pw + gap), py0, pw, ph, true, [255, 0, 0], [0, 255, 0]);
    fillStripes(64 + (pw + gap) * 2, py0, pw, ph, false, [0, 0, 255], [255, 255, 0]);
    fillStripes(64 + (pw + gap) * 3, py0, pw, ph, true, [0, 0, 255], [255, 255, 0]);

    const c = document.createElement("canvas");
    c.width = W;
    c.height = H;
    c.getContext("2d")!.putImageData(new ImageData(rgba, W, H), 0, 0);
    const blob = await new Promise<Blob>((resolve) => c.toBlob((b) => resolve(b!), "image/png"));
    c.width = 0;
    c.height = 0;
    const ab = new Uint8Array(await blob.arrayBuffer());
    let s = "";
    for (let i = 0; i < ab.length; i += 32768) s += String.fromCharCode(...ab.subarray(i, i + 32768));
    return btoa(s);
  }, { W: width, H: height, CW: chartW, CH: chartH });

  return new Uint8Array(Buffer.from(b64, "base64"));
}

async function evaluateChromaChartExportInBrowser(
  utilPage: Page,
  jpegBytes: Uint8Array,
  expectedW: number,
  expectedH: number
): Promise<{
  width: number;
  height: number;
  vRedGreenPsnr: number;
  vRedGreenMaxErr: number;
  hRedGreenPsnr: number;
  hRedGreenMaxErr: number;
  grayMaxChromaDrift: number;
}> {
  const b64 = Buffer.from(jpegBytes).toString("base64");
  return await utilPage.evaluate(
    async ({ b64, W, H }) => {
      const bin = atob(b64);
      const u8 = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
      const url = URL.createObjectURL(new Blob([u8], { type: "image/jpeg" }));
      const img = await new Promise<HTMLImageElement>((res, rej) => {
        const el = new Image();
        el.onload = () => res(el);
        el.onerror = () => rej(new Error("JPEG decode failed"));
        el.src = url;
      });
      const width = img.naturalWidth;
      const height = img.naturalHeight;
      const c = document.createElement("canvas");
      c.width = width;
      c.height = height;
      const ctx = c.getContext("2d", { willReadFrequently: true })!;
      ctx.drawImage(img, 0, 0);
      URL.revokeObjectURL(url);
      const dec = ctx.getImageData(0, 0, width, height).data;
      c.width = 0;
      c.height = 0;

      const py0 = Math.floor(H * 0.36);
      const ph = Math.floor(H * 0.26);
      const pw = Math.floor((W - 160) / 4);
      const gap = 16;

      const measureStripePatch = (x0: number, y0: number, bw: number, bh: number, horiz: boolean) => {
        let sumSq = 0;
        let maxErr = 0;
        let count = 0;
        const rx0 = x0 + 16;
        const ry0 = y0 + 16;
        const rx1 = x0 + bw - 16;
        const ry1 = y0 + bh - 16;
        for (let y = ry0; y < ry1; y++) {
          for (let x = rx0; x < rx1; x++) {
            const idx = horiz ? y - y0 : x - x0;
            const refR = (idx & 1) === 0 ? 255 : 0;
            const refG = (idx & 1) === 0 ? 0 : 255;
            const o = (y * width + x) << 2;
            const dr = Math.abs(dec[o] - refR);
            const dg = Math.abs(dec[o + 1] - refG);
            const db = dec[o + 2];
            sumSq += dr * dr + dg * dg + db * db;
            const m = Math.max(dr, dg, db);
            if (m > maxErr) maxErr = m;
            count++;
          }
        }
        const mse = sumSq / Math.max(1, count * 3);
        const psnr = mse === 0 ? 999 : Number((10 * Math.log10((255 * 255) / mse)).toFixed(2));
        return { psnr, maxErr };
      };

      const vRg = measureStripePatch(64, py0, pw, ph, false);
      const hRg = measureStripePatch(64 + (pw + gap), py0, pw, ph, true);

      const grayBarW = Math.floor((W - 128) / 256);
      const grayX0 = 64;
      const grayY0 = Math.floor(H * 0.08) + 16;
      const grayY1 = Math.floor(H * 0.28) - 16;
      let grayMaxChromaDrift = 0;
      for (let v = 0; v < 256; v++) {
        const cx = grayX0 + v * grayBarW + Math.floor(grayBarW / 2);
        for (let y = grayY0; y < grayY1; y += 4) {
          const o = (y * width + cx) << 2;
          const r = dec[o];
          const g = dec[o + 1];
          const b = dec[o + 2];
          const drift = Math.max(Math.abs(r - g), Math.abs(g - b), Math.abs(r - b));
          if (drift > grayMaxChromaDrift) grayMaxChromaDrift = drift;
        }
      }

      return {
        width,
        height,
        vRedGreenPsnr: vRg.psnr,
        vRedGreenMaxErr: vRg.maxErr,
        hRedGreenPsnr: hRg.psnr,
        hRedGreenMaxErr: hRg.maxErr,
        grayMaxChromaDrift,
      };
    },
    { b64, W: expectedW, H: expectedH }
  );
}

// Color patches shared by Shield 2 (6-patch grid)
const WIDE_PATCHES = [
  { name: "SatRed", rgb: [235, 30, 30] as const, col: 0, row: 0 },
  { name: "SatGreen", rgb: [30, 220, 40] as const, col: 1, row: 0 },
  { name: "SatBlue", rgb: [30, 50, 235] as const, col: 2, row: 0 },
  { name: "MidGreen", rgb: [80, 185, 80] as const, col: 0, row: 1 },
  { name: "SkinTone", rgb: [210, 150, 120] as const, col: 1, row: 1 },
  { name: "NeutralGray", rgb: [128, 128, 128] as const, col: 2, row: 1 },
] as const;

async function generateColorPatchImageInBrowser(
  utilPage: Page,
  width: number,
  height: number,
  mime: "image/jpeg" | "image/png",
  quality = 0.99
): Promise<Uint8Array> {
  const b64 = await utilPage.evaluate(
    async ({ W, H, mime, quality, patches }) => {
      const rgba = new Uint8ClampedArray(W * H * 4);
      const cellW = Math.floor(W / 3);
      const cellH = Math.floor(H / 2);
      for (const p of patches) {
        const x0 = p.col * cellW;
        const x1 = p.col === 2 ? W : (p.col + 1) * cellW;
        const y0 = p.row * cellH;
        const y1 = p.row === 1 ? H : (p.row + 1) * cellH;
        for (let y = y0; y < y1; y++) {
          for (let x = x0; x < x1; x++) {
            const o = (y * W + x) << 2;
            rgba[o] = p.rgb[0];
            rgba[o + 1] = p.rgb[1];
            rgba[o + 2] = p.rgb[2];
            rgba[o + 3] = 255;
          }
        }
      }
      const c = document.createElement("canvas");
      c.width = W;
      c.height = H;
      c.getContext("2d")!.putImageData(new ImageData(rgba, W, H), 0, 0);
      const blob = await new Promise<Blob>((res) =>
        c.toBlob((b) => res(b!), mime, mime === "image/png" ? undefined : quality)
      );
      c.width = 0;
      c.height = 0;
      const ab = new Uint8Array(await blob.arrayBuffer());
      let s = "";
      for (let i = 0; i < ab.length; i += 32768) s += String.fromCharCode(...ab.subarray(i, i + 32768));
      return btoa(s);
    },
    { W: width, H: height, mime, quality, patches: WIDE_PATCHES }
  );
  return new Uint8Array(Buffer.from(b64, "base64"));
}

async function sampleColorPatchesInChrome(
  utilPage: Page,
  bytes: Uint8Array,
  mime: "image/jpeg" | "image/png" = "image/jpeg"
): Promise<Record<string, [number, number, number]>> {
  const b64 = Buffer.from(bytes).toString("base64");
  return await utilPage.evaluate(
    async ({ b64, mime, patches }) => {
      const bin = atob(b64);
      const u8 = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
      const url = URL.createObjectURL(new Blob([u8], { type: mime }));
      const img = await new Promise<HTMLImageElement>((res, rej) => {
        const el = new Image();
        el.onload = () => res(el);
        el.onerror = () => rej(new Error("Chrome decode failed"));
        el.src = url;
      });
      const W = img.naturalWidth;
      const H = img.naturalHeight;
      const c = document.createElement("canvas");
      c.width = W;
      c.height = H;
      const ctx = c.getContext("2d", { willReadFrequently: true })!;
      ctx.drawImage(img, 0, 0);
      URL.revokeObjectURL(url);
      const data = ctx.getImageData(0, 0, W, H).data;
      c.width = 0;
      c.height = 0;

      const cellW = Math.floor(W / 3);
      const cellH = Math.floor(H / 2);
      const out: Record<string, [number, number, number]> = {};
      for (const p of patches) {
        const cx = Math.floor(p.col * cellW + cellW / 2);
        const cy = Math.floor(p.row * cellH + cellH / 2);
        let r = 0, g = 0, b = 0, n = 0;
        for (let y = cy - 16; y <= cy + 16; y++) {
          for (let x = cx - 16; x <= cx + 16; x++) {
            const o = (y * W + x) << 2;
            r += data[o];
            g += data[o + 1];
            b += data[o + 2];
            n++;
          }
        }
        out[p.name] = [Number((r / n).toFixed(2)), Number((g / n).toFixed(2)), Number((b / n).toFixed(2))];
      }
      return out;
    },
    { b64, mime, patches: WIDE_PATCHES }
  );
}

function maxPatchDelta(
  expected: Record<string, readonly [number, number, number]>,
  actual: Record<string, readonly [number, number, number]>
): number {
  let maxD = 0;
  for (const key of Object.keys(expected)) {
    const e = expected[key];
    const a = actual[key];
    const d = Math.max(Math.abs(a[0] - e[0]), Math.abs(a[1] - e[1]), Math.abs(a[2] - e[2]));
    if (d > maxD) maxD = d;
  }
  return Number(maxD.toFixed(2));
}

/**
 * Generates an inverse-EXIF-oriented corner-marked JPEG inside Chrome.
 * Upright corners: TL=RED, TR=GREEN, BL=BLUE, BR=YELLOW.
 */
async function generateOrientedCornerJpegInBrowser(
  utilPage: Page,
  upW: number,
  upH: number,
  ori: number,
  textured = false,
  quality = 0.94
): Promise<{ jpeg: Uint8Array; rawW: number; rawH: number }> {
  const res = await utilPage.evaluate(
    async ({ upW, upH, ori, textured, quality }) => {
      const swapped = ori >= 5 && ori <= 8;
      const rawW = swapped ? upH : upW;
      const rawH = swapped ? upW : upH;
      const hw = upW >> 1;
      const hh = upH >> 1;
      const raw = new Uint8ClampedArray(rawW * rawH * 4);

      for (let ry = 0; ry < rawH; ry++) {
        for (let rx = 0; rx < rawW; rx++) {
          let ux = rx;
          let uy = ry;
          switch (ori) {
            case 2: ux = rawW - 1 - rx; break;
            case 3: ux = rawW - 1 - rx; uy = rawH - 1 - ry; break;
            case 4: uy = rawH - 1 - ry; break;
            case 5: ux = ry; uy = rx; break;
            case 6: ux = rawH - 1 - ry; uy = rx; break;
            case 7: ux = rawH - 1 - ry; uy = rawW - 1 - rx; break;
            case 8: ux = ry; uy = rawW - 1 - rx; break;
          }
          const tex = textured ? (((ux * 17 + uy * 31) ^ (ux >> 2) ^ (uy >> 2)) & 31) - 15 : 0;
          let r: number, g: number, b: number;
          if (uy < hh && ux < hw) { r = 230 + tex; g = 30 + tex; b = 30 + tex; }
          else if (uy < hh && ux >= hw) { r = 30 + tex; g = 210 + tex; b = 30 + tex; }
          else if (uy >= hh && ux < hw) { r = 30 + tex; g = 30 + tex; b = 230 + tex; }
          else { r = 230 + tex; g = 220 + tex; b = 30 + tex; }
          const o = (ry * rawW + rx) << 2;
          raw[o] = r;
          raw[o + 1] = g;
          raw[o + 2] = b;
          raw[o + 3] = 255;
        }
      }

      const c = document.createElement("canvas");
      c.width = rawW;
      c.height = rawH;
      c.getContext("2d")!.putImageData(new ImageData(raw, rawW, rawH), 0, 0);
      const blob = await new Promise<Blob>((r) => c.toBlob((b) => r(b!), "image/jpeg", quality));
      c.width = 0;
      c.height = 0;
      const ab = new Uint8Array(await blob.arrayBuffer());
      let s = "";
      for (let i = 0; i < ab.length; i += 32768) s += String.fromCharCode(...ab.subarray(i, i + 32768));
      return { b64: btoa(s), rawW, rawH };
    },
    { upW, upH, ori, textured, quality }
  );
  return { jpeg: new Uint8Array(Buffer.from(res.b64, "base64")), rawW: res.rawW, rawH: res.rawH };
}

async function verifyUprightCornersInChrome(
  utilPage: Page,
  jpegBytes: Uint8Array
): Promise<{ width: number; height: number; tl: string; tr: string; bl: string; br: string }> {
  const b64 = Buffer.from(jpegBytes).toString("base64");
  return await utilPage.evaluate(async (b64) => {
    const bin = atob(b64);
    const u8 = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    const url = URL.createObjectURL(new Blob([u8], { type: "image/jpeg" }));
    const img = await new Promise<HTMLImageElement>((res, rej) => {
      const el = new Image();
      el.onload = () => res(el);
      el.onerror = () => rej(new Error("Chrome decode failed"));
      el.src = url;
    });
    const W = img.naturalWidth;
    const H = img.naturalHeight;
    const c = document.createElement("canvas");
    c.width = W;
    c.height = H;
    const ctx = c.getContext("2d", { willReadFrequently: true })!;
    ctx.drawImage(img, 0, 0);
    URL.revokeObjectURL(url);
    const data = ctx.getImageData(0, 0, W, H).data;
    c.width = 0;
    c.height = 0;

    const classify = (cx: number, cy: number) => {
      let r = 0, g = 0, b = 0, n = 0;
      const x0 = Math.max(0, Math.round(cx - 8));
      const x1 = Math.min(W - 1, Math.round(cx + 8));
      const y0 = Math.max(0, Math.round(cy - 8));
      const y1 = Math.min(H - 1, Math.round(cy + 8));
      for (let y = y0; y <= y1; y++) {
        for (let x = x0; x <= x1; x++) {
          const o = (y * W + x) << 2;
          r += data[o];
          g += data[o + 1];
          b += data[o + 2];
          n++;
        }
      }
      r /= n; g /= n; b /= n;
      if (r > 160 && g < 90 && b < 90) return "RED";
      if (g > 150 && r < 90 && b < 90) return "GREEN";
      if (b > 160 && r < 90 && g < 90) return "BLUE";
      if (r > 160 && g > 150 && b < 90) return "YELLOW";
      return `OTHER(${Math.round(r)},${Math.round(g)},${Math.round(b)})`;
    };

    return {
      width: W,
      height: H,
      tl: classify(W * 0.2, H * 0.2),
      tr: classify(W * 0.8, H * 0.2),
      bl: classify(W * 0.2, H * 0.8),
      br: classify(W * 0.8, H * 0.8),
    };
  }, b64);
}

/**
 * Builds a rich photographic tiled-seam torture scene (4224 x 3792) inside Chrome:
 *   - Specular highlight bars straddling y=256 & x=1024 (Halation +60)
 *   - Clone landmark (950, 300) -> blemish at (1200, 512) right on y=512 band seam
 *   - Heal landmark (1800, 850) -> blemish at (2048, 1024) right on (x=2048, y=1024) corner seam
 *   - High-ISO dark noisy band across y=2560, 2816 & x=1024, 2048, 3072 (Night Denoise +60)
 */
async function generateTiledSeamSceneJpegInBrowser(utilPage: Page, width: number, height: number): Promise<Uint8Array> {
  const b64 = await utilPage.evaluate(async ({ W, H }) => {
    const rgba = new Uint8ClampedArray(W * H * 4);
    let seed = 0x12345678;
    const rand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return (seed >>> 8) / 16777216;
    };

    for (let y = 0; y < H; y++) {
      const ty = y / H;
      const rowOff = y * W;
      for (let x = 0; x < W; x++) {
        const tx = x / W;
        const o = (rowOff + x) << 2;
        let r: number, g: number, b: number;
        if (y < 220) {
          const k = y / 220;
          r = 40 + 150 * k + 14 * Math.sin(x * 0.008) * Math.cos(y * 0.011);
          g = 80 + 110 * k + 12 * Math.cos(x * 0.013 + y * 0.007);
          b = 175 + 50 * (1 - k);
        } else if (y >= 220 && y <= 580 && x < 1280) {
          // High-ISO dark noisy night band straddling horizontal seams y=256,512 & vertical seam x=1024
          const nL = (rand() - 0.5) * 40;
          const nC = (rand() - 0.5) * 48;
          r = 34 + nL + nC;
          g = 38 + nL - 0.5 * nC;
          b = 52 + nL + nC * 0.8;
        } else if (y < 660 && x < 1280) {
          const wave = 18 * Math.sin(x * 0.04) * Math.cos(y * 0.04);
          r = 55 + 155 * tx + wave;
          g = 75 + 120 * Math.sin(ty * Math.PI) + wave * 0.7;
          b = 180 - 110 * tx - wave * 0.5;
        } else {
          r = 30;
          g = 34;
          b = 46;
        }

        // Bright specular highlight bars right across y=256 & x=1024 inside the 1280x640 tiled region for Halation +60
        if (
          (y >= 246 && y <= 266 && x >= 180 && x <= 740) ||
          (x >= 1016 && x <= 1032 && y >= 60 && y <= 340)
        ) {
          r = 255; g = 255; b = 255;
        } else if (
          (y >= 224 && y <= 288 && x >= 160 && x <= 760) ||
          (x >= 996 && x <= 1052 && y >= 40 && y <= 360)
        ) {
          r = 18; g = 20; b = 28;
        }

        // Clone source landmark (420, 360) & target blemish on y=512 seam (620, 512)
        const dxCS = x - 420, dyCS = y - 360;
        if (dxCS * dxCS + dyCS * dyCS < 70 * 70) {
          const chk = (((x >> 4) + (y >> 4)) & 1) === 0;
          r = chk ? 235 : 30;
          g = chk ? 115 : 190;
          b = chk ? 35 : 210;
        }
        const dxCT = x - 620, dyCT = y - 512;
        if (dxCT * dxCT + dyCT * dyCT < 55 * 55) {
          r = 15; g = 18; b = 22;
        }

        // Heal source landmark (820, 380) & target blemish on (x=1024, y=512) corner seam
        const dxHS = x - 820, dyHS = y - 380;
        if (dxHS * dxHS + dyHS * dyHS < 70 * 70) {
          const wv = 0.5 + 0.5 * Math.sin((x + y) * 0.22);
          r = 65 + 130 * wv;
          g = 110 + 90 * (1 - wv);
          b = 75 + 105 * wv;
        }
        const dxHT = x - 1024, dyHT = y - 512;
        if (dxHT * dxHT + dyHT * dyHT < 55 * 55) {
          r = 240; g = 25; b = 35;
        }

        rgba[o] = r;
        rgba[o + 1] = g;
        rgba[o + 2] = b;
        rgba[o + 3] = 255;
      }
    }

    const c = document.createElement("canvas");
    c.width = W;
    c.height = H;
    c.getContext("2d")!.putImageData(new ImageData(rgba, W, H), 0, 0);
    const blob = await new Promise<Blob>((res) => c.toBlob((b) => res(b!), "image/jpeg", 0.98));
    c.width = 0;
    c.height = 0;
    const ab = new Uint8Array(await blob.arrayBuffer());
    let s = "";
    for (let i = 0; i < ab.length; i += 32768) s += String.fromCharCode(...ab.subarray(i, i + 32768));
    return btoa(s);
  }, { W: width, H: height });
  return new Uint8Array(Buffer.from(b64, "base64"));
}

/**
 * Compares two encoded images (e.g. Mobile Tiled Q98 JPEG vs Desktop Single-Canvas Lossless PNG)
 * directly inside Chrome V8 typed arrays, returning PSNR, MaxDiff, and Tile Seam discontinuity metrics!
 */
async function compareImagesAndSeamsInBrowser(
  utilPage: Page,
  refBytes: Uint8Array,
  refMime: "image/png" | "image/jpeg",
  testBytes: Uint8Array,
  testMime: "image/jpeg" | "image/png",
  checkSeams: boolean
): Promise<{
  width: number;
  height: number;
  dimsMatch: boolean;
  psnrDb: number;
  maxDiff: number;
  maxVertSeamExcess: number;
  meanVertSeamExcess: number;
  maxHorizSeamExcess: number;
  meanHorizSeamExcess: number;
  interiorBaselineMax: number;
  interiorBaselineMean: number;
}> {
  const refB64 = Buffer.from(refBytes).toString("base64");
  const testB64 = Buffer.from(testBytes).toString("base64");
  return await utilPage.evaluate(
    async ({ refB64, refMime, testB64, testMime, checkSeams }) => {
      const decode = async (b64: string, mime: string) => {
        const bin = atob(b64);
        const u8 = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
        const url = URL.createObjectURL(new Blob([u8], { type: mime }));
        const img = await new Promise<HTMLImageElement>((res, rej) => {
          const el = new Image();
          el.onload = () => res(el);
          el.onerror = () => rej(new Error("Decode failed"));
          el.src = url;
        });
        const w = img.naturalWidth;
        const h = img.naturalHeight;
        const c = document.createElement("canvas");
        c.width = w;
        c.height = h;
        const ctx = c.getContext("2d", { willReadFrequently: true })!;
        ctx.drawImage(img, 0, 0);
        URL.revokeObjectURL(url);
        const data = ctx.getImageData(0, 0, w, h).data;
        c.width = 0;
        c.height = 0;
        return { w, h, data };
      };

      const ref = await decode(refB64, refMime);
      const test = await decode(testB64, testMime);
      const dimsMatch = ref.w === test.w && ref.h === test.h;
      if (!dimsMatch) {
        return {
          width: test.w,
          height: test.h,
          dimsMatch: false,
          psnrDb: 0,
          maxDiff: 255,
          maxVertSeamExcess: 255,
          meanVertSeamExcess: 255,
          maxHorizSeamExcess: 255,
          meanHorizSeamExcess: 255,
          interiorBaselineMax: 0,
          interiorBaselineMean: 0,
        };
      }

      const w = ref.w;
      const h = ref.h;
      const a = ref.data;
      const b = test.data;
      let sumSq = 0;
      let maxDiff = 0;
      const nPx = w * h;
      for (let i = 0; i < nPx * 4; i += 4) {
        const dr = Math.abs(a[i] - b[i]);
        const dg = Math.abs(a[i + 1] - b[i + 1]);
        const db = Math.abs(a[i + 2] - b[i + 2]);
        sumSq += dr * dr + dg * dg + db * db;
        const m = dr > dg ? (dr > db ? dr : db) : dg > db ? dg : db;
        if (m > maxDiff) maxDiff = m;
      }
      const mse = sumSq / Math.max(1, nPx * 3);
      const psnrDb = mse === 0 ? Infinity : Number((10 * Math.log10((255 * 255) / mse)).toFixed(2));

      let maxVertSeamExcess = 0, sumVert = 0, vertCnt = 0;
      let maxHorizSeamExcess = 0, sumHoriz = 0, horizCnt = 0;
      let interiorBaselineMax = 0, sumInt = 0, intCnt = 0;

      if (checkSeams) {
        for (let sx = 1024; sx < w - 1; sx += 1024) {
          for (let y = 2; y < h - 2; y++) {
            const iL = (y * w + sx - 1) << 2;
            const iR = (y * w + sx) << 2;
            let localMax = 0;
            for (let ch = 0; ch < 3; ch++) {
              const ex = Math.abs((b[iR + ch] - b[iL + ch]) - (a[iR + ch] - a[iL + ch]));
              if (ex > localMax) localMax = ex;
            }
            if (localMax > maxVertSeamExcess) maxVertSeamExcess = localMax;
            sumVert += localMax;
            vertCnt++;
          }
        }
        for (let sy = 256; sy < h - 1; sy += 256) {
          for (let x = 2; x < w - 2; x++) {
            const iU = ((sy - 1) * w + x) << 2;
            const iD = (sy * w + x) << 2;
            let localMax = 0;
            for (let ch = 0; ch < 3; ch++) {
              const ex = Math.abs((b[iD + ch] - b[iU + ch]) - (a[iD + ch] - a[iU + ch]));
              if (ex > localMax) localMax = ex;
            }
            if (localMax > maxHorizSeamExcess) maxHorizSeamExcess = localMax;
            sumHoriz += localMax;
            horizCnt++;
          }
        }
        for (let sx = 512; sx < w - 1; sx += 1024) {
          for (let y = 2; y < h - 2; y += 2) {
            const iL = (y * w + sx - 1) << 2;
            const iR = (y * w + sx) << 2;
            let localMax = 0;
            for (let ch = 0; ch < 3; ch++) {
              const ex = Math.abs((b[iR + ch] - b[iL + ch]) - (a[iR + ch] - a[iL + ch]));
              if (ex > localMax) localMax = ex;
            }
            if (localMax > interiorBaselineMax) interiorBaselineMax = localMax;
            sumInt += localMax;
            intCnt++;
          }
        }
      }

      return {
        width: w,
        height: h,
        dimsMatch: true,
        psnrDb: Number.isFinite(psnrDb) ? psnrDb : 999,
        maxDiff,
        maxVertSeamExcess,
        meanVertSeamExcess: Number((sumVert / Math.max(1, vertCnt)).toFixed(3)),
        maxHorizSeamExcess,
        meanHorizSeamExcess: Number((sumHoriz / Math.max(1, horizCnt)).toFixed(3)),
        interiorBaselineMax,
        interiorBaselineMean: Number((sumInt / Math.max(1, intCnt)).toFixed(3)),
      };
    },
    { refB64, refMime, testB64, testMime, checkSeams }
  );
}

// ============================================================================
// Permanent Zero-Damage Regression Shield Suite (All 6 Shields)
// ============================================================================

test.describe("DarkKnight v0.80 Zero-Damage Final JPEG Shield", () => {
  test.setTimeout(45_000);

  let utilCtx: BrowserContext;
  let utilPage: Page;

  test.beforeAll(async ({ browser }) => {
    const u = await createUtilPage(browser);
    utilCtx = u.ctx;
    utilPage = u.page;
  });

  test.afterAll(async () => {
    await utilCtx?.close();
  });

  // --------------------------------------------------------------------------
  // Shield 5 — Zero Tiled Seams (Halation +60, Night Denoise +60, Cross-Tile Clone & Heal Spots)
  // (Scheduled first for optimal 2-worker parallel runtime!)
  // --------------------------------------------------------------------------
  test("Shield 5: Zero Tiled Seams (Halation +60, Night Denoise +60, Cross-Tile Clone + Heal Spots)", async ({
    browser,
    baseURL,
  }) => {
    const [mob, desk] = await Promise.all([
      createAppSession(browser, baseURL, true),
      // Smaller Desktop viewport keeps Inbox preview lightweight on CPU SwiftShader while keeping full Desktop single-canvas export!
      createAppSession(browser, baseURL, false, { width: 840, height: 540 }),
    ]);
    try {
      const sceneJpg = await generateTiledSeamSceneJpegInBrowser(utilPage, TILED_W, TILED_H);

      const [mobId, deskId] = await Promise.all([
        importFileIntoApp(mob.page, { name: "shield5_seam_torture.jpg", mimeType: "image/jpeg", bytes: sceneJpg }),
        importFileIntoApp(desk.page, { name: "shield5_seam_torture.jpg", mimeType: "image/jpeg", bytes: sceneJpg }),
      ]);

      // Source is 4224x3792 (16.02 MP > MAX_MOBILE_EXPORT_PIXELS 15.9 MP), so shouldUseTiledExport() === TRUE on Mobile!
      // Cropping to 1280x640 renders 6 real WebGL2 tiles (2 horizontal columns crossing x=1024 x 3 vertical bands crossing y=256,512)
      // while simultaneously proving zero seams across ALL FOUR features: Halation +60, Night Denoise +60, Cross-Tile Clone & Heal Spots!
      const outW = 1280;
      const outH = 640;
      const combinedEdits = {
        cropX: 0,
        cropY: 0,
        cropW: outW / TILED_W,
        cropH: outH / TILED_H,
        halationAmount: 60,
        halationThreshold: 80,
        halationSpread: 55,
        nrLuminance: 60,
        nrColor: 40,
        nrDetail: 50,
        nrSmoothness: 50,
        nrNightMode: true,
        spots: [
          {
            id: "shield5-clone-y512",
            mode: "clone",
            targetX: 620 / outW,
            targetY: 512 / outH, // straddles y=512 band seam
            sourceX: 420 / outW,
            sourceY: 360 / outH, // inside previous band 256..512
            radius: 0.075,
            feather: 40,
            opacity: 100,
          },
          {
            id: "shield5-heal-corner",
            mode: "heal",
            targetX: 1024 / outW, // right on x=1024 vertical tile seam
            targetY: 512 / outH, // right on y=512 horizontal band seam
            sourceX: 820 / outW,
            sourceY: 380 / outH,
            radius: 0.075,
            feather: 45,
            opacity: 100,
          },
        ],
      };

      // Mobile renders via Outbox (real tiled WebGL2 + StreamingJpegEncoder Q98 4:4:4 across 6 tiles!)
      // Desktop renders single-canvas lossless PNG ground truth via Export Modal.
      const [mobBytes, deskPng] = await Promise.all([
        exportPhotoViaOutbox(mob.page, mobId, combinedEdits),
        exportPhotoViaUi(desk.page, deskId, combinedEdits, false, { quality: 100, format: "png" }),
      ]);

      const lint = strictLintJpeg(mobBytes, { expectEdited: true, expectSubsampling: "4:4:4" });
      expect(lint.errors).toEqual([]);
      expect(lint.meta.sofWidth).toBe(outW);
      expect(lint.meta.sofHeight).toBe(outH);

      const cmp = await compareImagesAndSeamsInBrowser(
        utilPage,
        deskPng.bytes,
        "image/png",
        mobBytes,
        "image/jpeg",
        true
      );
      expect(cmp.dimsMatch).toBe(true);
      expect(cmp.psnrDb, `PSNR too low: ${JSON.stringify(cmp)}`).toBeGreaterThanOrEqual(45);
      expect(cmp.maxDiff, `MaxDiff too high: ${JSON.stringify(cmp)}`).toBeLessThanOrEqual(15);

      const seamLimit = Math.max(15, cmp.interiorBaselineMax + 8);
      const meanSeamLimit = cmp.interiorBaselineMean + 0.5;
      expect(cmp.maxVertSeamExcess, `Vert seam spike: ${JSON.stringify(cmp)}`).toBeLessThanOrEqual(seamLimit);
      expect(cmp.maxHorizSeamExcess, `Horiz seam spike: ${JSON.stringify(cmp)}`).toBeLessThanOrEqual(seamLimit);
      expect(cmp.meanVertSeamExcess, `Mean vert seam: ${JSON.stringify(cmp)}`).toBeLessThanOrEqual(meanSeamLimit);
      expect(cmp.meanHorizSeamExcess, `Mean horiz seam: ${JSON.stringify(cmp)}`).toBeLessThanOrEqual(meanSeamLimit);

      expect(mob.consoleErrors).toEqual([]);
      expect(mob.pageErrors).toEqual([]);
      expect(desk.consoleErrors).toEqual([]);
      expect(desk.pageErrors).toEqual([]);
    } finally {
      await mob.close();
      await desk.close();
    }
  });

  // --------------------------------------------------------------------------
  // Shield 3 — Full EXIF / GPS / XMP / IPTC / Canon .CR3 Preservation & Strict Binary Linter
  // --------------------------------------------------------------------------
  test("Shield 3: Full EXIF / GPS / XMP / IPTC / CR3 Preservation & Strict Binary Grammar Linter", async ({
    browser,
    baseURL,
  }) => {
    const desk = await createAppSession(browser, baseURL, false);
    try {
      // A. Rich JPEG with stale IFD0 dims, MakerNote 0x927C, ISO 102400 (0x8832), Dead Sea GPS, XMP, IPTC -> cropped export
      const W = 1200;
      const H = 800;
      const baseJpg = stripApp2IccSegments(
        (await generateOrientedCornerJpegInBrowser(utilPage, W, H, 1, true, 0.94)).jpeg
      );
      const richJpg = injectSegmentsIntoJpeg(baseJpg, buildRichMetadataSegments(W, H, 1));

      // B. Synthetic Canon .CR3 with CMT1 + CMT2 (ISO 102400, no LensModel) + CMT3 (LensModel 0x0095) + CMT4 (Dead Sea GPS) + tail uuid(XMP) after mdat
      const cmt1 = buildTiff(
        [
          makeAsciiTag(0x010f, "Canon"),
          makeAsciiTag(0x0110, "Canon EOS R3"),
          makeShortTag(0x0112, 1, true),
          makeAsciiTag(0x013b, "Yoav CR3 Shield"),
          makeAsciiTag(0x8298, "(c) 2025 DarkKnight CR3"),
        ],
        [],
        [],
        true
      );
      const cmt2 = buildTiff(
        [
          makeRatTag(0x829a, [[1, 125]], true),
          makeRatTag(0x829d, [[14, 10]], true),
          makeShortTag(0x8827, 65535, true),
          makeLongTag(0x8832, 102400, true),
          makeAsciiTag(0x9003, "2025:11:02 22:15:09"),
          makeAsciiTag(0x9011, "+02:00"),
          makeUndefTag(0x927c, new Uint8Array(256).fill(0xab)), // MakerNote -> must be stripped
          makeAsciiTag(0x9291, "479"),
          makeLongTag(0xa002, W, true),
          makeLongTag(0xa003, H, true),
        ],
        [],
        [],
        true
      );
      const cmt3 = buildTiff([makeAsciiTag(0x0095, "EF 85mm f/1.2L II USM")], [], [], true);
      const cmt4 = buildTiff(buildDeadSeaGpsTags(true), [], [], true);
      const tailXmpXml = utf8Bytes(
        `<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmp:Rating="5"><dc:creator><rdf:Seq><rdf:li>CR3 Tail XMP Author</rdf:li></rdf:Seq></dc:creator></rdf:Description></rdf:RDF></x:xmpmeta><?xpacket end="w"?>`
      );

      // Ensure bareJpeg > 60KB so CR3 full-res JPEG track selector picks trak[0]
      const cr3BareJpg =
        baseJpg.byteLength >= 60_000
          ? baseJpg
          : concatU8([
              baseJpg.subarray(0, 2),
              makeJpegSeg(0xfe, new Uint8Array(60_000).fill(0x20)),
              baseJpg.subarray(2),
            ]);

      const cr3Bytes = buildSyntheticCr3({
        bareJpeg: cr3BareJpg,
        rawWidth: W,
        rawHeight: H,
        cmt1,
        cmt2,
        cmt3,
        cmt4,
        tailXmpXml,
      });

      // Import both Rich JPEG & Synthetic Canon .CR3 and render both via one Outbox Q98 pass!
      const jpgId = await importFileIntoApp(desk.page, {
        name: "shield3_rich.jpg",
        mimeType: "image/jpeg",
        bytes: richJpg,
      });
      const cr3Id = await importFileIntoApp(desk.page, {
        name: "shield3_canon_r3.CR3",
        mimeType: "application/octet-stream",
        bytes: cr3Bytes,
      });

      await desk.page.evaluate(
        ({ jpgId, cr3Id, def }) => {
          const raw = localStorage.getItem("darkknight_catalog_v1");
          const arr: Array<{ id: string; fileName: string; flag: string; edits: Record<string, unknown> }> = raw
            ? JSON.parse(raw)
            : [];
          const now = new Date().toISOString();
          const queue: Array<Record<string, unknown>> = [];
          for (const p of arr) {
            if (p.id === jpgId) {
              p.flag = "pick";
              p.edits = { ...def, exposure: 0.15, cropX: 0.1, cropY: 0.1, cropW: 0.8, cropH: 0.8 };
              queue.push({
                photoId: p.id,
                fileName: p.fileName,
                destinationKind: "mobile_share",
                status: "queued",
                waitingReason: null,
                editHash: "shield3-jpg-" + Date.now(),
                attempts: 0,
                enqueuedAt: now,
                deliveredAt: null,
                lastError: null,
                renderedBlobKey: null,
              });
            } else if (p.id === cr3Id) {
              p.flag = "pick";
              p.edits = { ...def, exposure: 0.15 };
              queue.push({
                photoId: p.id,
                fileName: p.fileName,
                destinationKind: "mobile_share",
                status: "queued",
                waitingReason: null,
                editHash: "shield3-cr3-" + Date.now(),
                attempts: 0,
                enqueuedAt: now,
                deliveredAt: null,
                lastError: null,
                renderedBlobKey: null,
              });
            } else {
              p.flag = "reject";
            }
          }
          localStorage.setItem("darkknight_catalog_v1", JSON.stringify(arr));
          localStorage.setItem("dk_pipeline_outbox_v1", JSON.stringify(queue));
        },
        { jpgId, cr3Id, def: DEFAULT_EDITS_OBJ }
      );
      await desk.page.reload({ waitUntil: "domcontentloaded" });

      const bothRes = await pollUntil(
        async () =>
          await desk.page.evaluate(async (ids: string[]) => {
            const raw = localStorage.getItem("dk_pipeline_outbox_v1");
            const list: Array<{ photoId: string; status: string; lastError?: string }> = raw ? JSON.parse(raw) : [];
            for (const pid of ids) {
              const item = list.find((x) => x.photoId === pid);
              if (item?.status === "failed") return { error: item.lastError || "failed" };
              if (item?.status !== "ready_to_share" && item?.status !== "delivered") return null;
            }
            const blobs = await new Promise<Record<string, string> | null>((resolve) => {
              const req = indexedDB.open("darkknight_browser_media_v1");
              req.onsuccess = () => {
                const db = req.result;
                if (!db.objectStoreNames.contains("outbox_blobs")) {
                  db.close();
                  return resolve(null);
                }
                const tx = db.transaction("outbox_blobs", "readonly");
                const st = tx.objectStore("outbox_blobs");
                const out: Record<string, string> = {};
                let rem = ids.length;
                let fail = false;
                for (const pid of ids) {
                  const g = st.get("outbox:" + pid);
                  g.onsuccess = async () => {
                    if (!(g.result instanceof Blob)) fail = true;
                    else {
                      const u8 = new Uint8Array(await g.result.arrayBuffer());
                      let bin = "";
                      for (let k = 0; k < u8.length; k += 32768) bin += String.fromCharCode(...u8.subarray(k, k + 32768));
                      out[pid] = btoa(bin);
                    }
                    if (--rem === 0) {
                      db.close();
                      resolve(fail ? null : out);
                    }
                  };
                  g.onerror = () => {
                    fail = true;
                    if (--rem === 0) {
                      db.close();
                      resolve(null);
                    }
                  };
                }
              };
              req.onerror = () => resolve(null);
            });
            return blobs ? { blobs } : null;
          }, [jpgId, cr3Id]),
        25_000,
        "Shield 3 Rich JPEG + CR3 Outbox renders"
      );
      expect((bothRes as { error?: string }).error).toBeUndefined();
      const blobs = (bothRes as { blobs: Record<string, string> }).blobs;
      const croppedBytes = new Uint8Array(Buffer.from(blobs[jpgId], "base64"));
      const cr3OutBytes = new Uint8Array(Buffer.from(blobs[cr3Id], "base64"));

      const jpgLint = strictLintJpeg(croppedBytes, {
        expectEdited: true,
        expectSubsampling: "4:4:4",
        expectGps: true,
        expectXmp: true,
        expectIptc: true,
      });
      expect(jpgLint.errors).toEqual([]);
      expect(jpgLint.meta.trailingBytes).toBe(0);
      expect(jpgLint.meta.hasMakerNote).toBe(false);
      expect(jpgLint.meta.hasStaleIfd0Dims).toBe(false);
      expect(jpgLint.meta.sofWidth).toBe(960);
      expect(jpgLint.meta.sofHeight).toBe(640);
      expect(jpgLint.meta.exifPixelX).toBe(960);
      expect(jpgLint.meta.exifPixelY).toBe(640);
      expect(jpgLint.exifIfd.get(0x8832)?.val).toBe(102400);
      expect(jpgLint.exifIfd.get(0xa434)?.val).toBe("RF50mm F1.2 L USM");
      expect(jpgLint.gpsIfd.get(0x0001)?.val).toBe("S");
      expect(jpgLint.gpsIfd.get(0x0003)?.val).toBe("W");
      expect(jpgLint.gpsIfd.get(0x0005)?.val).toBe(1);
      expect(jpgLint.gpsIfd.get(0x0006)?.val).toEqual([[4305, 10]]);
      expect(jpgLint.xmpText).toContain("Shield Rich Author");

      const cr3Lint = strictLintJpeg(cr3OutBytes, {
        expectEdited: true,
        expectSubsampling: "4:4:4",
        expectGps: true,
        expectXmp: true,
      });
      expect(cr3Lint.errors).toEqual([]);
      expect(cr3Lint.meta.trailingBytes).toBe(0);
      expect(cr3Lint.meta.hasMakerNote).toBe(false);
      expect(cr3Lint.meta.exifPixelX).toBe(cr3Lint.meta.sofWidth);
      expect(cr3Lint.meta.exifPixelY).toBe(cr3Lint.meta.sofHeight);
      expect(cr3Lint.exifIfd.get(0x8832)?.val).toBe(102400);
      expect(cr3Lint.exifIfd.get(0xa434)?.val).toBe("EF 85mm f/1.2L II USM");
      expect(cr3Lint.gpsIfd.get(0x0001)?.val).toBe("S");
      expect(cr3Lint.gpsIfd.get(0x0003)?.val).toBe("W");
      expect(cr3Lint.gpsIfd.get(0x0005)?.val).toBe(1);
      expect(cr3Lint.gpsIfd.get(0x0006)?.val).toEqual([[4305, 10]]);
      expect(cr3Lint.xmpText).toContain("CR3 Tail XMP Author");

      expect(desk.consoleErrors).toEqual([]);
      expect(desk.pageErrors).toEqual([]);
    } finally {
      await desk.close();
    }
  });

  // --------------------------------------------------------------------------
  // Shield 4 — All 8 EXIF Orientations (1..8) + Portrait Canon .CR3 (Orientation=6)
  // --------------------------------------------------------------------------
  test("Shield 4: All 8 EXIF Orientations (1..8) & Portrait Canon .CR3 (Orientation=6) Render Upright", async ({
    browser,
    baseURL,
  }) => {
    const desk = await createAppSession(browser, baseURL, false);
    try {
      const upW = 480;
      const upH = 320;

      // Generate all 8 EXIF-oriented JPEGs + 1 Portrait Canon .CR3 (800x1200 upright, Ori=6) in-memory
      const files: Array<{ name: string; mimeType: string; bytes: Uint8Array; expW: number; expH: number }> = [];
      for (let ori = 1; ori <= 8; ori++) {
        const gen = await generateOrientedCornerJpegInBrowser(utilPage, upW, upH, ori, false, 0.94);
        const oriJpg = injectSegmentsIntoJpeg(gen.jpeg, [buildSimpleExifApp1(ori)]);
        files.push({ name: `shield4_ori_${ori}.jpg`, mimeType: "image/jpeg", bytes: oriJpg, expW: upW, expH: upH });
      }

      const cr3UpW = 800;
      const cr3UpH = 1200;
      const cr3Gen = await generateOrientedCornerJpegInBrowser(utilPage, cr3UpW, cr3UpH, 6, true, 0.94);
      const cr3Bare = stripApp2IccSegments(cr3Gen.jpeg);
      const cr3BarePadded =
        cr3Bare.byteLength >= 60_000
          ? cr3Bare
          : concatU8([cr3Bare.subarray(0, 2), makeJpegSeg(0xfe, new Uint8Array(60_000).fill(0x20)), cr3Bare.subarray(2)]);
      const cr3Cmt1 = buildTiff(
        [
          makeAsciiTag(0x010f, "Canon"),
          makeAsciiTag(0x0110, "Canon EOS R5"),
          makeShortTag(0x0112, 6, true),
        ],
        [],
        [],
        true
      );
      const cr3Bytes = buildSyntheticCr3({
        bareJpeg: cr3BarePadded,
        rawWidth: cr3Gen.rawW,
        rawHeight: cr3Gen.rawH,
        cmt1: cr3Cmt1,
      });
      files.push({
        name: "shield4_portrait_ori6.CR3",
        mimeType: "application/octet-stream",
        bytes: cr3Bytes,
        expW: cr3UpW,
        expH: cr3UpH,
      });

      // Import all 9 files in one fast batch!
      const input = desk.page.locator('[data-testid="browser-file-input"]').first();
      await input.setInputFiles(
        files.map((f) => ({ name: f.name, mimeType: f.mimeType, buffer: Buffer.from(f.bytes) }))
      );

      // Wait until all 9 photos exist in catalog & raw_originals in IDB
      await pollUntil(
        async () =>
          await desk.page.evaluate(async (expectedCount: number) => {
            const raw = localStorage.getItem("darkknight_catalog_v1");
            if (!raw) return false;
            const arr: Array<{ id: string }> = JSON.parse(raw);
            if (arr.length < expectedCount) return false;
            return await new Promise<boolean>((resolve) => {
              const req = indexedDB.open("darkknight_browser_media_v1");
              req.onsuccess = () => {
                const db = req.result;
                if (!db.objectStoreNames.contains("raw_originals")) {
                  db.close();
                  return resolve(false);
                }
                const tx = db.transaction("raw_originals", "readonly");
                const cReq = tx.objectStore("raw_originals").count();
                cReq.onsuccess = () => {
                  const ok = cReq.result >= expectedCount;
                  db.close();
                  resolve(ok);
                };
                cReq.onerror = () => {
                  db.close();
                  resolve(false);
                };
              };
              req.onerror = () => resolve(false);
            });
          }, files.length),
        25_000,
        "all 9 orientation files in catalog + IDB"
      );

      // Queue ALL 9 imported photos with exposure=+0.1 in Outbox in ONE shot, reload ONCE, and read all 9 rendered JPEGs!
      const orderedExpected = await desk.page.evaluate(
        ({ def, expectedByName }) => {
          const raw = localStorage.getItem("darkknight_catalog_v1");
          const arr: Array<{ id: string; fileName: string; flag: string; edits: Record<string, unknown> }> = raw
            ? JSON.parse(raw)
            : [];
          const matched: Array<{ id: string; fileName: string; expW: number; expH: number }> = [];
          const outboxItems: Array<Record<string, unknown>> = [];
          const now = new Date().toISOString();
          for (const p of arr) {
            const spec = expectedByName[p.fileName];
            if (spec) {
              p.flag = "pick";
              p.edits = { ...def, exposure: 0.1 };
              matched.push({ id: p.id, fileName: p.fileName, expW: spec.expW, expH: spec.expH });
              outboxItems.push({
                photoId: p.id,
                fileName: p.fileName,
                destinationKind: "mobile_share",
                status: "queued",
                waitingReason: null,
                editHash: "shield4-" + p.id + "-" + Date.now(),
                attempts: 0,
                enqueuedAt: now,
                deliveredAt: null,
                lastError: null,
                renderedBlobKey: null,
              });
            } else {
              p.flag = "reject";
            }
          }
          localStorage.setItem("darkknight_catalog_v1", JSON.stringify(arr));
          localStorage.setItem("dk_pipeline_outbox_v1", JSON.stringify(outboxItems));
          return matched;
        },
        {
          def: DEFAULT_EDITS_OBJ,
          expectedByName: Object.fromEntries(files.map((f) => [f.name, { expW: f.expW, expH: f.expH }])),
        }
      );

      expect(orderedExpected.length).toBe(9);
      await desk.page.reload({ waitUntil: "domcontentloaded" });

      // Wait for Outbox worker to render all 9 photos and fetch all 9 JPEG blobs in one batch
      const renderedMap = await pollUntil(
        async () =>
          await desk.page.evaluate(async (ids: string[]) => {
            const raw = localStorage.getItem("dk_pipeline_outbox_v1");
            const list: Array<{ photoId: string; status: string; lastError?: string }> = raw ? JSON.parse(raw) : [];
            for (const pid of ids) {
              const item = list.find((x) => x.photoId === pid);
              if (item?.status === "failed") return { error: `${pid}: ${item.lastError || "failed"}` };
              if (item?.status !== "ready_to_share" && item?.status !== "delivered") return null;
            }
            const blobs = await new Promise<Record<string, string> | null>((resolve) => {
              const req = indexedDB.open("darkknight_browser_media_v1");
              req.onsuccess = () => {
                const db = req.result;
                if (!db.objectStoreNames.contains("outbox_blobs")) {
                  db.close();
                  return resolve(null);
                }
                const tx = db.transaction("outbox_blobs", "readonly");
                const store = tx.objectStore("outbox_blobs");
                const out: Record<string, string> = {};
                let remaining = ids.length;
                let failed = false;
                for (const pid of ids) {
                  const g = store.get("outbox:" + pid);
                  g.onsuccess = async () => {
                    const blob = g.result;
                    if (!(blob instanceof Blob)) {
                      failed = true;
                    } else {
                      const u8 = new Uint8Array(await blob.arrayBuffer());
                      let bin = "";
                      for (let k = 0; k < u8.length; k += 32768) {
                        bin += String.fromCharCode(...u8.subarray(k, k + 32768));
                      }
                      out[pid] = btoa(bin);
                    }
                    remaining--;
                    if (remaining === 0) {
                      db.close();
                      resolve(failed ? null : out);
                    }
                  };
                  g.onerror = () => {
                    failed = true;
                    remaining--;
                    if (remaining === 0) {
                      db.close();
                      resolve(null);
                    }
                  };
                }
              };
              req.onerror = () => resolve(null);
            });
            return blobs ? { blobs } : null;
          }, orderedExpected.map((x) => x.id)),
        30_000,
        "all 9 orientation Outbox renders"
      );

      expect((renderedMap as { error?: string }).error).toBeUndefined();
      const blobsById = (renderedMap as { blobs: Record<string, string> }).blobs;

      for (const spec of orderedExpected) {
        const expBytes = new Uint8Array(Buffer.from(blobsById[spec.id], "base64"));

        const lint = strictLintJpeg(expBytes, { expectEdited: true, expectSubsampling: "4:4:4" });
        expect(lint.errors, `Lint failed for ${spec.fileName}`).toEqual([]);
        expect(lint.meta.exifOrientation, `Orientation not normalized for ${spec.fileName}`).toBe(1);
        expect(lint.meta.sofWidth, `SOF width mismatch for ${spec.fileName}`).toBe(spec.expW);
        expect(lint.meta.sofHeight, `SOF height mismatch for ${spec.fileName}`).toBe(spec.expH);

        const corners = await verifyUprightCornersInChrome(utilPage, expBytes);
        expect(corners, `Corner/dimension mismatch for ${spec.fileName}`).toEqual({
          width: spec.expW,
          height: spec.expH,
          tl: "RED",
          tr: "GREEN",
          bl: "BLUE",
          br: "YELLOW",
        });
      }

      expect(desk.consoleErrors).toEqual([]);
      expect(desk.pageErrors).toEqual([]);
    } finally {
      await desk.close();
    }
  });

  // --------------------------------------------------------------------------
  // Shield 1 — Universal 4:4:4 Full-Chroma Q98 (Single-Canvas + Tiled)
  // --------------------------------------------------------------------------
  test("Shield 1: Universal 4:4:4 Full-Chroma Q98 (Single-Canvas 1200x800 + Mobile Tiled 4224x3792)", async ({
    browser,
    baseURL,
  }) => {
    const [desk, mob] = await Promise.all([
      createAppSession(browser, baseURL, false),
      createAppSession(browser, baseURL, true),
    ]);
    try {
      const tiledOutW = 1280;
      const tiledOutH = 640;
      const [pngSmall, pngTiled] = await Promise.all([
        generateChromaChartPngInBrowser(utilPage, 1200, 800),
        // 4224x3792 = 16.02 MP > MAX_MOBILE_EXPORT_PIXELS (15.9 MP) -> real tiled WebGL2 + StreamingJpegEncoder!
        // Chart placed in top-left 1280x640 so tiled export renders 6 real tiles (2 cols crossing x=1024 x 3 bands crossing y=256,512) rapidly!
        generateChromaChartPngInBrowser(utilPage, TILED_W, TILED_H, tiledOutW, tiledOutH),
      ]);

      const [deskId, mobId] = await Promise.all([
        importFileIntoApp(desk.page, { name: "shield1_1200x800.png", mimeType: "image/png", bytes: pngSmall }),
        importFileIntoApp(mob.page, { name: "shield1_tiled.png", mimeType: "image/png", bytes: pngTiled }),
      ]);

      const [deskExp, mobBytes] = await Promise.all([
        exportPhotoViaUi(desk.page, deskId, {}, false, { quality: 98, format: "jpeg" }),
        exportPhotoViaOutbox(mob.page, mobId, {
          cropX: 0,
          cropY: 0,
          cropW: tiledOutW / TILED_W,
          cropH: tiledOutH / TILED_H,
        }),
      ]);

      const deskLint = strictLintJpeg(deskExp.bytes, { expectEdited: true, expectSubsampling: "4:4:4" });
      expect(deskLint.errors).toEqual([]);
      expect(deskLint.meta.samplingHex).toEqual([0x11, 0x11, 0x11]);
      expect(deskLint.meta.sofWidth).toBe(1200);
      expect(deskLint.meta.sofHeight).toBe(800);

      const mobLint = strictLintJpeg(mobBytes, { expectEdited: true, expectSubsampling: "4:4:4" });
      expect(mobLint.errors).toEqual([]);
      expect(mobLint.meta.samplingHex).toEqual([0x11, 0x11, 0x11]);
      expect(mobLint.meta.sofWidth).toBe(tiledOutW);
      expect(mobLint.meta.sofHeight).toBe(tiledOutH);

      const deskMetrics = await evaluateChromaChartExportInBrowser(utilPage, deskExp.bytes, 1200, 800);
      expect(deskMetrics.vRedGreenPsnr).toBeGreaterThanOrEqual(50);
      expect(deskMetrics.hRedGreenPsnr).toBeGreaterThanOrEqual(50);
      expect(deskMetrics.vRedGreenMaxErr).toBeLessThanOrEqual(3);
      expect(deskMetrics.hRedGreenMaxErr).toBeLessThanOrEqual(3);
      expect(deskMetrics.grayMaxChromaDrift).toBe(0);

      const mobMetrics = await evaluateChromaChartExportInBrowser(utilPage, mobBytes, tiledOutW, tiledOutH);
      expect(mobMetrics.vRedGreenPsnr).toBeGreaterThanOrEqual(50);
      expect(mobMetrics.hRedGreenPsnr).toBeGreaterThanOrEqual(50);
      expect(mobMetrics.vRedGreenMaxErr).toBeLessThanOrEqual(3);
      expect(mobMetrics.hRedGreenMaxErr).toBeLessThanOrEqual(3);
      expect(mobMetrics.grayMaxChromaDrift).toBe(0);

      expect(desk.consoleErrors).toEqual([]);
      expect(desk.pageErrors).toEqual([]);
      expect(mob.consoleErrors).toEqual([]);
      expect(mob.pageErrors).toEqual([]);
    } finally {
      await desk.close();
      await mob.close();
    }
  });

  // --------------------------------------------------------------------------
  // Shield 2 — Wide-Gamut Display P3 & Adobe RGB ICC Integrity (Zero Double-Conversion)
  // --------------------------------------------------------------------------
  test("Shield 2: Wide-Gamut Display P3 & Adobe RGB ICC Passthrough, Edited sRGB Normalization & Explicit Wide-Gamut Export", async ({
    browser,
    baseURL,
  }) => {
    const [deskA, deskB] = await Promise.all([
      createAppSession(browser, baseURL, false),
      createAppSession(browser, baseURL, false),
    ]);
    try {
      const W = 480;
      const H = 320;
      const [rawBaseJpg, srgbPng] = await Promise.all([
        generateColorPatchImageInBrowser(utilPage, W, H, "image/jpeg", 0.99),
        generateColorPatchImageInBrowser(utilPage, W, H, "image/png"),
      ]);
      const untaggedJpg = stripApp2IccSegments(rawBaseJpg);
      const untaggedPatches = await sampleColorPatchesInChrome(utilPage, untaggedJpg, "image/jpeg");

      const expectedSrgbMap: Record<string, readonly [number, number, number]> = {};
      for (const p of WIDE_PATCHES) expectedSrgbMap[p.name] = p.rgb;

      // Run Part A (Wide-gamut source passthrough + edited sRGB) & Part B (Explicit Display P3 / Adobe RGB) in parallel!
      const partA = async () => {
        const wideSpecs = [
          { label: "DisplayP3", name: "shield2_DisplayP3.jpg", iccBytes: ICC_DISPLAY_P3 },
          { label: "AdobeRGB", name: "shield2_AdobeRGB.jpg", iccBytes: ICC_ADOBE_RGB },
        ] as const;

        const prepared: Array<{
          label: string;
          id: string;
          iccBytes: Uint8Array;
          expectedCmsPatches: Record<string, [number, number, number]>;
        }> = [];

        for (const spec of wideSpecs) {
          const wideJpg = injectSegmentsIntoJpeg(untaggedJpg, [
            buildSimpleExifApp1(1, "Canon", `EOS R5 ${spec.label}`),
            buildIccApp2Segment(spec.iccBytes),
          ]);
          const expectedCmsPatches = await sampleColorPatchesInChrome(utilPage, wideJpg, "image/jpeg");
          expect(maxPatchDelta(untaggedPatches, expectedCmsPatches)).toBeGreaterThanOrEqual(15);
          const id = await importFileIntoApp(deskA.page, {
            name: spec.name,
            mimeType: "image/jpeg",
            bytes: wideJpg,
          });
          prepared.push({ label: spec.label, id, iccBytes: spec.iccBytes, expectedCmsPatches });
        }

        // Batch helper: render both wide-gamut photos in one Outbox reload!
        const renderBothViaOutbox = async (patch: Record<string, unknown>) => {
          const ids = prepared.map((p) => p.id);
          await deskA.page.evaluate(
            async ({ ids, patch, def }) => {
              const raw = localStorage.getItem("darkknight_catalog_v1");
              const arr: Array<{ id: string; fileName: string; flag: string; edits: Record<string, unknown> }> = raw
                ? JSON.parse(raw)
                : [];
              const now = new Date().toISOString();
              const queue: Array<Record<string, unknown>> = [];
              for (const p of arr) {
                if (ids.includes(p.id)) {
                  p.flag = "pick";
                  p.edits = { ...def, ...patch };
                  queue.push({
                    photoId: p.id,
                    fileName: p.fileName,
                    destinationKind: "mobile_share",
                    status: "queued",
                    waitingReason: null,
                    editHash: "shield2-" + p.id + "-" + Date.now() + "-" + Math.random(),
                    attempts: 0,
                    enqueuedAt: now,
                    deliveredAt: null,
                    lastError: null,
                    renderedBlobKey: null,
                  });
                }
              }
              localStorage.setItem("darkknight_catalog_v1", JSON.stringify(arr));
              localStorage.setItem("dk_pipeline_outbox_v1", JSON.stringify(queue));
              await new Promise<void>((resolve) => {
                const req = indexedDB.open("darkknight_browser_media_v1");
                req.onsuccess = () => {
                  const db = req.result;
                  if (!db.objectStoreNames.contains("outbox_blobs")) {
                    db.close();
                    return resolve();
                  }
                  const tx = db.transaction("outbox_blobs", "readwrite");
                  const st = tx.objectStore("outbox_blobs");
                  for (const pid of ids) st.delete("outbox:" + pid);
                  tx.oncomplete = tx.onerror = () => {
                    db.close();
                    resolve();
                  };
                };
                req.onerror = () => resolve();
              });
            },
            { ids, patch, def: DEFAULT_EDITS_OBJ }
          );
          await deskA.page.reload({ waitUntil: "domcontentloaded" });
          const res = await pollUntil(
            async () =>
              await deskA.page.evaluate(async (ids: string[]) => {
                const raw = localStorage.getItem("dk_pipeline_outbox_v1");
                const list: Array<{ photoId: string; status: string; lastError?: string }> = raw ? JSON.parse(raw) : [];
                for (const pid of ids) {
                  const item = list.find((x) => x.photoId === pid);
                  if (item?.status === "failed") return { error: item.lastError || "failed" };
                  if (item?.status !== "ready_to_share" && item?.status !== "delivered") return null;
                }
                const blobs = await new Promise<Record<string, string> | null>((resolve) => {
                  const req = indexedDB.open("darkknight_browser_media_v1");
                  req.onsuccess = () => {
                    const db = req.result;
                    if (!db.objectStoreNames.contains("outbox_blobs")) {
                      db.close();
                      return resolve(null);
                    }
                    const tx = db.transaction("outbox_blobs", "readonly");
                    const st = tx.objectStore("outbox_blobs");
                    const out: Record<string, string> = {};
                    let rem = ids.length;
                    let fail = false;
                    for (const pid of ids) {
                      const g = st.get("outbox:" + pid);
                      g.onsuccess = async () => {
                        if (!(g.result instanceof Blob)) fail = true;
                        else {
                          const u8 = new Uint8Array(await g.result.arrayBuffer());
                          let bin = "";
                          for (let k = 0; k < u8.length; k += 32768) bin += String.fromCharCode(...u8.subarray(k, k + 32768));
                          out[pid] = btoa(bin);
                        }
                        if (--rem === 0) {
                          db.close();
                          resolve(fail ? null : out);
                        }
                      };
                      g.onerror = () => {
                        fail = true;
                        if (--rem === 0) {
                          db.close();
                          resolve(null);
                        }
                      };
                    }
                  };
                  req.onerror = () => resolve(null);
                });
                return blobs ? { blobs } : null;
              }, ids),
            25_000,
            "Shield 2 Part A batch Outbox"
          );
          expect((res as { error?: string }).error).toBeUndefined();
          const map = (res as { blobs: Record<string, string> }).blobs;
          return Object.fromEntries(ids.map((pid) => [pid, new Uint8Array(Buffer.from(map[pid], "base64"))]));
        };

        // 1) Unedited passthrough preserves exact source wide-gamut ICC byte-for-byte (SHA-256 identical)
        const passthroughMap = await renderBothViaOutbox({});
        for (const item of prepared) {
          const passLint = strictLintJpeg(passthroughMap[item.id], { expectEdited: false });
          expect(passLint.errors).toEqual([]);
          expect(passLint.iccBytes).not.toBeNull();
          expect(sha256Hex(passLint.iccBytes!)).toBe(sha256Hex(item.iccBytes));
          const passPatches = await sampleColorPatchesInChrome(utilPage, passthroughMap[item.id], "image/jpeg");
          expect(maxPatchDelta(item.expectedCmsPatches, passPatches)).toBeLessThanOrEqual(1);
        }

        // 2) Edited sRGB render replaces wide-gamut ICC with canonical sRGB + EXIF ColorSpace=1, Max ΔRGB <= 3
        const editedSrgbMap = await renderBothViaOutbox({ exposure: 0.01 });
        for (const item of prepared) {
          const srgbLint = strictLintJpeg(editedSrgbMap[item.id], {
            expectEdited: true,
            expectSubsampling: "4:4:4",
            expectColorSpace: "srgb",
          });
          expect(srgbLint.errors).toEqual([]);
          expect(srgbLint.meta.exifColorSpace).toBe(1);
          const srgbPatches = await sampleColorPatchesInChrome(utilPage, editedSrgbMap[item.id], "image/jpeg");
          expect(maxPatchDelta(item.expectedCmsPatches, srgbPatches)).toBeLessThanOrEqual(3);
        }
      };

      const partB = async () => {
        const srgbPid = await importFileIntoApp(deskB.page, {
          name: "shield2_srgb_source.png",
          mimeType: "image/png",
          bytes: srgbPng,
        });

        // Open Export Modal ONCE for srgbPid and export BOTH displayP3 & adobeRgb without reloading between them!
        await deskB.page.evaluate(
          ({ pid, def }) => {
            const raw = localStorage.getItem("darkknight_catalog_v1");
            const arr: Array<{ id: string; flag: string; edits: Record<string, unknown> }> = raw ? JSON.parse(raw) : [];
            for (const item of arr) {
              item.flag = item.id === pid ? "none" : "reject";
              if (item.id === pid) item.edits = { ...def };
            }
            localStorage.setItem("darkknight_catalog_v1", JSON.stringify(arr));
          },
          { pid: srgbPid, def: DEFAULT_EDITS_OBJ }
        );
        await deskB.page.reload({ waitUntil: "domcontentloaded" });
        await deskB.page.locator('[data-testid="btn-inbox-edit"]').waitFor({ state: "visible", timeout: 15_000 });

        for (const targetCs of ["displayP3", "adobeRgb"] as const) {
          await deskB.page.evaluate(() => {
            (window as unknown as Record<string, unknown>).__CAPTURED_EXPORTS__ = [];
          });
          await deskB.page.keyboard.press("Control+Shift+E");
          const modal = deskB.page.locator('[data-testid="export-modal"]');
          await modal.waitFor({ state: "visible", timeout: 8_000 });
          await deskB.page.locator('[data-testid="export-quality-slider"]').fill("98");
          await deskB.page.locator('[data-testid="select-export-color-space"]').selectOption(targetCs);
          await deskB.page.locator('[data-testid="btn-confirm-export"]').click();
          await deskB.page.waitForFunction(
            () => ((window as unknown as Record<string, unknown[]>).__CAPTURED_EXPORTS__?.length ?? 0) > 0,
            undefined,
            { timeout: 25_000 }
          );
          const b64 = await deskB.page.evaluate(async () => {
            const arr = (window as unknown as Record<string, Array<{ blob: Blob }>>).__CAPTURED_EXPORTS__;
            const u8 = new Uint8Array(await arr[arr.length - 1].blob.arrayBuffer());
            let bin = "";
            for (let k = 0; k < u8.length; k += 32768) bin += String.fromCharCode(...u8.subarray(k, k + 32768));
            return btoa(bin);
          });
          await deskB.page.keyboard.press("Escape");
          await modal.waitFor({ state: "hidden", timeout: 5_000 }).catch(() => {});

          const bytes = new Uint8Array(Buffer.from(b64, "base64"));
          const lint = strictLintJpeg(bytes, {
            expectEdited: true,
            expectSubsampling: "4:4:4",
            expectColorSpace: targetCs,
          });
          expect(lint.errors).toEqual([]);
          expect(lint.meta.exifColorSpace).toBe(65535);

          // Round-trip under Chrome CMS within Max ΔRGB <= 4
          const cmsPatches = await sampleColorPatchesInChrome(utilPage, bytes, "image/jpeg");
          expect(
            maxPatchDelta(expectedSrgbMap, cmsPatches),
            `Explicit ${targetCs} CMS round-trip mismatch: ${JSON.stringify({ expected: expectedSrgbMap, actual: cmsPatches })}`
          ).toBeLessThanOrEqual(4);

          // Raw stripped bytes MUST differ by >= 15 on saturated green (proving true gamut matrix conversion!)
          const rawStripped = stripApp2IccSegments(bytes);
          const rawPatches = await sampleColorPatchesInChrome(utilPage, rawStripped, "image/jpeg");
          const satGreenRawDelta = Math.max(
            Math.abs(rawPatches.SatGreen[0] - expectedSrgbMap.SatGreen[0]),
            Math.abs(rawPatches.SatGreen[1] - expectedSrgbMap.SatGreen[1]),
            Math.abs(rawPatches.SatGreen[2] - expectedSrgbMap.SatGreen[2])
          );
          expect(satGreenRawDelta).toBeGreaterThanOrEqual(15);
        }
      };

      await Promise.all([partA(), partB()]);

      expect(deskA.consoleErrors).toEqual([]);
      expect(deskA.pageErrors).toEqual([]);
      expect(deskB.consoleErrors).toEqual([]);
      expect(deskB.pageErrors).toEqual([]);
    } finally {
      await deskA.close();
      await deskB.close();
    }
  });

  // --------------------------------------------------------------------------
  // Shield 6 — Multi-Generation Non-Destructive Re-Edit Identity & Zero Runtime Errors
  // --------------------------------------------------------------------------
  test("Shield 6: Multi-Generation Re-Edit (Edit 1 -> 2 -> 3) SHA-256 Bit-for-Bit Identical to Direct Edit 3", async ({
    browser,
    baseURL,
  }) => {
    const [deskA, deskB] = await Promise.all([
      createAppSession(browser, baseURL, false),
      createAppSession(browser, baseURL, false),
    ]);
    try {
      const W = 480;
      const H = 360;
      const baseJpg = stripApp2IccSegments(
        (await generateOrientedCornerJpegInBrowser(utilPage, W, H, 1, true, 0.96)).jpeg
      );
      const richJpg = injectSegmentsIntoJpeg(baseJpg, buildRichMetadataSegments(W, H, 1));

      const edit1 = { exposure: 0.7, contrast: 25, temperature: 20, vignette: -30 };
      const edit2 = { exposure: -0.5, saturation: -40, clarity: 45, straighten: 2.5 };
      const edit3 = {
        exposure: 0.35,
        highlights: -35,
        shadows: 30,
        vibrance: 25,
        sharpness: 40,
        splitHighlightHue: 45,
        splitHighlightSat: 20,
      };

      const [idA, idB] = await Promise.all([
        importFileIntoApp(deskA.page, { name: "shield6_multigen.jpg", mimeType: "image/jpeg", bytes: richJpg }),
        importFileIntoApp(deskB.page, { name: "shield6_multigen.jpg", mimeType: "image/jpeg", bytes: richJpg }),
      ]);

      // Run Session A (Edit 1 -> Export 1 -> Edit 2 -> Export 2 -> Edit 3 -> Export 3) & Session B (Direct Edit 3) in parallel!
      const [sessionAExports, exp3Direct] = await Promise.all([
        (async () => {
          const exp1Bytes = await exportPhotoViaOutbox(deskA.page, idA, edit1);
          const exp2Bytes = await exportPhotoViaOutbox(deskA.page, idA, edit2);
          const exp3Gen = await exportPhotoViaUi(deskA.page, idA, edit3, false, { quality: 98, format: "jpeg" });
          return { exp1Bytes, exp2Bytes, exp3Gen };
        })(),
        exportPhotoViaUi(deskB.page, idB, edit3, false, { quality: 98, format: "jpeg" }),
      ]);
      const { exp1Bytes, exp2Bytes, exp3Gen } = sessionAExports;

      for (const bytes of [exp1Bytes, exp2Bytes, exp3Gen.bytes, exp3Direct.bytes]) {
        const lint = strictLintJpeg(bytes, {
          expectEdited: true,
          expectSubsampling: "4:4:4",
          expectGps: true,
          expectXmp: true,
          expectIptc: true,
        });
        expect(lint.errors).toEqual([]);
      }

      // Bit-for-bit SHA-256 identity!
      expect(sha256Hex(exp3Gen.bytes)).toBe(sha256Hex(exp3Direct.bytes));
      expect(exp3Gen.bytes.byteLength).toBe(exp3Direct.bytes.byteLength);

      // Pixel identity (MaxDiff === 0, PSNR === Infinity -> 999 sentinel)
      const cmp = await compareImagesAndSeamsInBrowser(
        utilPage,
        exp3Direct.bytes,
        "image/jpeg",
        exp3Gen.bytes,
        "image/jpeg",
        false
      );
      expect(cmp.dimsMatch).toBe(true);
      expect(cmp.maxDiff).toBe(0);
      expect(cmp.psnrDb).toBe(999);

      expect(deskA.consoleErrors).toEqual([]);
      expect(deskA.pageErrors).toEqual([]);
      expect(deskB.consoleErrors).toEqual([]);
      expect(deskB.pageErrors).toEqual([]);
    } finally {
      await deskA.close();
      await deskB.close();
    }
  });
});
