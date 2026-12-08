import type { PhotoRecord } from "../types/darkknight";
import { buildMinimalExifApp1 } from "./jpegExifSplice";

export interface OriginalMetadataPacket {
  /** Raw TIFF payload starting with "II*\0" or "MM\0*" containing IFD0 + ExifIFD + GPSInfoIFD */
  exifTiff: Uint8Array | null;
  /** Raw UTF-8 Adobe XMP XML packet (without "http://ns.adobe.com/xap/1.0/\0" prefix) */
  xmpXml: Uint8Array | null;
  /** Raw ICC color profile bytes (without "ICC_PROFILE\0" chunk headers) */
  iccProfile: Uint8Array | null;
  /** Raw IPTC Photoshop 3.0 8BIM block (without "Photoshop 3.0\0" prefix) */
  iptcBlock: Uint8Array | null;
}

export type ExportColorSpacePolicy = "preserve_source" | "srgb" | "displayP3" | "adobeRgb";

export interface NormalizeExifTiffOptions {
  outWidth?: number;
  outHeight?: number;
  forceOrientation1?: boolean;
  software?: string;
  fallbackPhoto?: Pick<PhotoRecord, "capturedAt" | "exif"> | null;
  colorSpacePolicy?: ExportColorSpacePolicy;
}

export interface SplicePreservedMetadataOptions {
  photo?: Pick<PhotoRecord, "capturedAt" | "exif"> | null;
  outWidth?: number;
  outHeight?: number;
  forceOrientation1?: boolean;
  fallbackOrientation?: number;
  software?: string;
  colorSpacePolicy?: ExportColorSpacePolicy;
}

interface RawTiffEntry {
  tag: number;
  type: number;
  count: number;
  /** Value bytes normalized to little-endian ("II") byte order */
  valueBytes: Uint8Array;
}

interface IsoBox {
  type: string;
  start: number;
  payloadStart: number;
  end: number;
  uuidOffset: number;
}

const EXIF_HEADER = new Uint8Array([0x45, 0x78, 0x69, 0x66, 0x00, 0x00]); // "Exif\0\0"
const XMP_PREFIX = encodeAsciiBytes("http://ns.adobe.com/xap/1.0/\0");
const ICC_PREFIX = encodeAsciiBytes("ICC_PROFILE\0");
const IPTC_PREFIX = encodeAsciiBytes("Photoshop 3.0\0");

/** Canon Metadata UUID inside `moov`: 85c0b687-820f-11e0-8111-f4ce462b6a48 */
const CANON_META_UUID = new Uint8Array([
  0x85, 0xc0, 0xb6, 0x87, 0x82, 0x0f, 0x11, 0xe0,
  0x81, 0x11, 0xf4, 0xce, 0x46, 0x2b, 0x6a, 0x48,
]);

/** Adobe XMP UUID in ISOBMFF / Canon CR3: be7acfcb-97a9-42e8-9c71-999491e3afac */
const XMP_UUID = new Uint8Array([
  0xbe, 0x7a, 0xcf, 0xcb, 0x97, 0xa9, 0x42, 0xe8,
  0x9c, 0x71, 0x99, 0x94, 0x91, 0xe3, 0xaf, 0xac,
]);

const HEIF_BRANDS = new Set([
  "heic",
  "heix",
  "hevc",
  "hevx",
  "mif1",
  "msf1",
  "heim",
  "heis",
  "hevm",
  "hevs",
  "avif",
  "avis",
]);

const MAX_APP1_TIFF_BYTES = 65_525;
const MAX_APP1_XMP_BYTES = 65_500;
const MAX_APP2_ICC_CHUNK_BYTES = 65_519;
const MAX_APP13_IPTC_BYTES = 65_510;

function encodeAsciiBytes(str: string): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(str.length));
  for (let i = 0; i < str.length; i += 1) {
    out[i] = str.charCodeAt(i) & 0xff;
  }
  return out;
}

function allocBytes(len: number): Uint8Array<ArrayBuffer> {
  return new Uint8Array(new ArrayBuffer(len));
}

function copySlice(bytes: Uint8Array, start: number, end: number): Uint8Array<ArrayBuffer> {
  const safeStart = Math.max(0, start);
  const safeEnd = Math.max(safeStart, Math.min(bytes.length, end));
  const out = allocBytes(safeEnd - safeStart);
  out.set(bytes.subarray(safeStart, safeEnd));
  return out;
}

function concatBytes(chunks: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const out = allocBytes(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.byteLength;
  }
  return out;
}

function startsWithBytes(bytes: Uint8Array, offset: number, prefix: Uint8Array): boolean {
  if (offset < 0 || offset + prefix.length > bytes.length) return false;
  for (let i = 0; i < prefix.length; i += 1) {
    if (bytes[offset + i] !== prefix[i]) return false;
  }
  return true;
}

function readAscii(bytes: Uint8Array, start: number, len: number): string {
  const end = Math.min(bytes.length, start + len);
  let out = "";
  for (let i = start; i < end; i += 1) {
    out += String.fromCharCode(bytes[i]);
  }
  return out;
}

function matchesUuid(bytes: Uint8Array, offset: number, uuid: Uint8Array): boolean {
  if (offset < 0 || offset + 16 > bytes.length) return false;
  for (let i = 0; i < 16; i += 1) {
    if (bytes[offset + i] !== uuid[i]) return false;
  }
  return true;
}

function emptyPacket(): OriginalMetadataPacket {
  return {
    exifTiff: null,
    xmpXml: null,
    iccProfile: null,
    iptcBlock: null,
  };
}

// ============================================================================
// Canonical ICC v2.1.0 RGB Matrix Profile Builders (sRGB, Display P3, Adobe RGB)
// ============================================================================

const ICC_D50_XYZ_FIXED: readonly [number, number, number] = [0x0000f6d6, 0x00010000, 0x0000d32d];

/** Official Bradford D65 -> D50 chromatic adaptation matrix (s15Fixed16) */
const ICC_BRADFORD_D65_TO_D50: readonly number[] = [
  0x00010c42, 0x000005de, -0x00000cda,
  0x00000793, 0x0000fd90, -0x0000045e,
  -0x0000025d, 0x000003dc, 0x0000c06e,
];

function writeAscii4(out: Uint8Array, offset: number, fourCC: string): void {
  out[offset] = fourCC.charCodeAt(0) & 0xff;
  out[offset + 1] = fourCC.charCodeAt(1) & 0xff;
  out[offset + 2] = fourCC.charCodeAt(2) & 0xff;
  out[offset + 3] = fourCC.charCodeAt(3) & 0xff;
}

function makeIccDescTag(description: string): Uint8Array<ArrayBuffer> {
  const asciiLen = description.length + 1; // includes trailing NUL
  // 'desc' (4) + reserved (4) + asciiCount (4) + ascii + unicodeLang(4) + unicodeCount(4) + scriptCode(2) + scriptCount(1) + macScript(67)
  const out = allocBytes(12 + asciiLen + 78);
  const dv = new DataView(out.buffer);
  writeAscii4(out, 0, "desc");
  dv.setUint32(8, asciiLen, false);
  for (let i = 0; i < description.length; i += 1) {
    out[12 + i] = description.charCodeAt(i) & 0xff;
  }
  return out;
}

function makeIccTextTag(text: string): Uint8Array<ArrayBuffer> {
  const out = allocBytes(8 + text.length + 1);
  writeAscii4(out, 0, "text");
  for (let i = 0; i < text.length; i += 1) {
    out[8 + i] = text.charCodeAt(i) & 0xff;
  }
  return out;
}

function makeIccXyzTag(xyzFixed: readonly [number, number, number]): Uint8Array<ArrayBuffer> {
  const out = allocBytes(20);
  const dv = new DataView(out.buffer);
  writeAscii4(out, 0, "XYZ ");
  dv.setInt32(8, xyzFixed[0], false);
  dv.setInt32(12, xyzFixed[1], false);
  dv.setInt32(16, xyzFixed[2], false);
  return out;
}

function makeIccSf32Tag(values: readonly number[]): Uint8Array<ArrayBuffer> {
  const out = allocBytes(8 + values.length * 4);
  const dv = new DataView(out.buffer);
  writeAscii4(out, 0, "sf32");
  for (let i = 0; i < values.length; i += 1) {
    dv.setInt32(8 + i * 4, values[i], false);
  }
  return out;
}

function makeIccGammaCurvTag(gammaU8Fixed8: number): Uint8Array<ArrayBuffer> {
  const out = allocBytes(14);
  const dv = new DataView(out.buffer);
  writeAscii4(out, 0, "curv");
  dv.setUint32(8, 1, false);
  dv.setUint16(12, gammaU8Fixed8 & 0xffff, false);
  return out;
}

function makeIccSrgbCurvTag(): Uint8Array<ArrayBuffer> {
  const count = 256;
  const out = allocBytes(12 + count * 2);
  const dv = new DataView(out.buffer);
  writeAscii4(out, 0, "curv");
  dv.setUint32(8, count, false);
  for (let i = 0; i < count; i += 1) {
    const x = i / (count - 1);
    const y = x <= 0.04045 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
    dv.setUint16(12 + i * 2, Math.max(0, Math.min(65535, Math.round(y * 65535))), false);
  }
  return out;
}

function buildCanonicalRgbMatrixIccProfile(spec: {
  description: string;
  rXyz: readonly [number, number, number];
  gXyz: readonly [number, number, number];
  bXyz: readonly [number, number, number];
  trcTag: Uint8Array<ArrayBuffer>;
}): Uint8Array<ArrayBuffer> {
  const desc = makeIccDescTag(spec.description);
  const cprt = makeIccTextTag("DarkKnight Canonical ICC v2");
  const wtpt = makeIccXyzTag(ICC_D50_XYZ_FIXED);
  const chad = makeIccSf32Tag(ICC_BRADFORD_D65_TO_D50);
  const rXYZ = makeIccXyzTag(spec.rXyz);
  const gXYZ = makeIccXyzTag(spec.gXyz);
  const bXYZ = makeIccXyzTag(spec.bXyz);
  const trc = spec.trcTag;

  const uniqueBlocks: Array<{ key: string; data: Uint8Array<ArrayBuffer> }> = [
    { key: "desc", data: desc },
    { key: "cprt", data: cprt },
    { key: "wtpt", data: wtpt },
    { key: "chad", data: chad },
    { key: "rXYZ", data: rXYZ },
    { key: "gXYZ", data: gXYZ },
    { key: "bXYZ", data: bXYZ },
    { key: "trc", data: trc },
  ];

  const tagEntries: Array<{ sig: string; blockKey: string }> = [
    { sig: "desc", blockKey: "desc" },
    { sig: "cprt", blockKey: "cprt" },
    { sig: "wtpt", blockKey: "wtpt" },
    { sig: "chad", blockKey: "chad" },
    { sig: "rXYZ", blockKey: "rXYZ" },
    { sig: "gXYZ", blockKey: "gXYZ" },
    { sig: "bXYZ", blockKey: "bXYZ" },
    { sig: "rTRC", blockKey: "trc" },
    { sig: "gTRC", blockKey: "trc" },
    { sig: "bTRC", blockKey: "trc" },
  ];

  let cursor = 128 + 4 + tagEntries.length * 12;
  const blockLayout = new Map<string, { offset: number; size: number; data: Uint8Array<ArrayBuffer> }>();
  for (const b of uniqueBlocks) {
    cursor = (cursor + 3) & ~3;
    blockLayout.set(b.key, { offset: cursor, size: b.data.byteLength, data: b.data });
    cursor += b.data.byteLength;
  }
  const totalSize = (cursor + 3) & ~3;

  const out = allocBytes(totalSize);
  const dv = new DataView(out.buffer);

  // 128-byte ICC v2.1.0 header
  dv.setUint32(0, totalSize, false); // Profile size
  dv.setUint32(8, 0x02100000, false); // Version 2.1.0
  writeAscii4(out, 12, "mntr"); // Display device class
  writeAscii4(out, 16, "RGB "); // Data color space
  writeAscii4(out, 20, "XYZ "); // PCS
  dv.setUint16(24, 2026, false); // Year
  dv.setUint16(26, 1, false); // Month
  dv.setUint16(28, 1, false); // Day
  writeAscii4(out, 36, "acsp"); // Profile file signature
  dv.setUint32(64, 0, false); // Rendering intent: Perceptual
  dv.setInt32(68, ICC_D50_XYZ_FIXED[0], false); // PCS illuminant X
  dv.setInt32(72, ICC_D50_XYZ_FIXED[1], false); // PCS illuminant Y
  dv.setInt32(76, ICC_D50_XYZ_FIXED[2], false); // PCS illuminant Z
  writeAscii4(out, 80, "DKNT"); // Creator

  // Tag table
  dv.setUint32(128, tagEntries.length, false);
  let tablePos = 132;
  for (const entry of tagEntries) {
    const info = blockLayout.get(entry.blockKey)!;
    writeAscii4(out, tablePos, entry.sig);
    dv.setUint32(tablePos + 4, info.offset, false);
    dv.setUint32(tablePos + 8, info.size, false);
    tablePos += 12;
  }

  for (const info of blockLayout.values()) {
    out.set(info.data, info.offset);
  }

  return out;
}

let cachedSrgbIcc: Uint8Array<ArrayBuffer> | null = null;
let cachedDisplayP3Icc: Uint8Array<ArrayBuffer> | null = null;
let cachedAdobeRgbIcc: Uint8Array<ArrayBuffer> | null = null;

/**
 * Builds a compact, standards-compliant ICC v2.1.0 sRGB (IEC 61966-2.1) RGB matrix profile
 * with exact D50-adapted primaries (`rXYZ + gXYZ + bXYZ == D50`) and 256-entry sRGB TRC.
 */
export function buildCanonicalSrgbIccProfile(): Uint8Array<ArrayBuffer> {
  if (!cachedSrgbIcc) {
    cachedSrgbIcc = buildCanonicalRgbMatrixIccProfile({
      description: "sRGB IEC61966-2.1",
      rXyz: [28576, 14581, 912],
      gXyz: [25240, 46983, 6361],
      bXyz: [9374, 3972, 46788],
      trcTag: makeIccSrgbCurvTag(),
    });
  }
  return copySlice(cachedSrgbIcc, 0, cachedSrgbIcc.byteLength);
}

/**
 * Builds a compact, standards-compliant ICC v2.1.0 Display P3 RGB matrix profile
 * with exact D50-adapted P3 primaries and 256-entry sRGB TRC.
 */
export function buildCanonicalDisplayP3IccProfile(): Uint8Array<ArrayBuffer> {
  if (!cachedDisplayP3Icc) {
    cachedDisplayP3Icc = buildCanonicalRgbMatrixIccProfile({
      description: "Display P3",
      rXyz: [33759, 15807, -69],
      gXyz: [19135, 45367, 2745],
      bXyz: [10296, 4362, 51385],
      trcTag: makeIccSrgbCurvTag(),
    });
  }
  return copySlice(cachedDisplayP3Icc, 0, cachedDisplayP3Icc.byteLength);
}

/**
 * Builds a compact, standards-compliant ICC v2.1.0 Adobe RGB (1998) RGB matrix profile
 * with exact D50-adapted Adobe RGB primaries and gamma 2.19921875 (`563/256`) TRC.
 */
export function buildCanonicalAdobeRgbIccProfile(): Uint8Array<ArrayBuffer> {
  if (!cachedAdobeRgbIcc) {
    cachedAdobeRgbIcc = buildCanonicalRgbMatrixIccProfile({
      description: "Adobe RGB (1998)",
      rXyz: [39960, 20389, 1276],
      gXyz: [13453, 41004, 3989],
      bXyz: [9777, 4143, 48796],
      trcTag: makeIccGammaCurvTag(0x0233), // 563 / 256 = 2.19921875
    });
  }
  return copySlice(cachedAdobeRgbIcc, 0, cachedAdobeRgbIcc.byteLength);
}

// ============================================================================
// Pure-TS Synchronous RFC-1950/1951 Zlib Inflate (for PNG iCCP & compressed iTXt)
// ============================================================================

interface HuffmanTable {
  counts: Uint16Array;
  symbols: Uint16Array;
}

const DEFLATE_CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
const DEFLATE_LEN_BASE = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31,
  35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258,
];
const DEFLATE_LEN_EXTRA = [
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2,
  3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
];
const DEFLATE_DIST_BASE = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193,
  257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
];
const DEFLATE_DIST_EXTRA = [
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6,
  7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
];
const MAX_ZLIB_INFLATE_BYTES = 4 * 1024 * 1024;

function buildHuffmanTable(lengths: Uint8Array, numSymbols: number): HuffmanTable | null {
  const counts = new Uint16Array(16);
  for (let i = 0; i < numSymbols; i += 1) {
    const len = lengths[i];
    if (len > 15) return null;
    counts[len] += 1;
  }
  let left = 1;
  for (let len = 1; len <= 15; len += 1) {
    left = (left << 1) - counts[len];
    if (left < 0) return null; // oversubscribed tree
  }
  const offsets = new Uint16Array(16);
  for (let len = 1; len < 15; len += 1) {
    offsets[len + 1] = offsets[len] + counts[len];
  }
  const totalCoded = offsets[15] + counts[15];
  const symbols = new Uint16Array(totalCoded);
  for (let sym = 0; sym < numSymbols; sym += 1) {
    const len = lengths[sym];
    if (len !== 0) {
      symbols[offsets[len]] = sym;
      offsets[len] += 1;
    }
  }
  return { counts, symbols };
}

let fixedLitLenTable: HuffmanTable | null = null;
let fixedDistTable: HuffmanTable | null = null;

function getFixedHuffmanTables(): { litLen: HuffmanTable; dist: HuffmanTable } {
  if (!fixedLitLenTable || !fixedDistTable) {
    const litLens = new Uint8Array(288);
    litLens.fill(8, 0, 144);
    litLens.fill(9, 144, 256);
    litLens.fill(7, 256, 280);
    litLens.fill(8, 280, 288);
    fixedLitLenTable = buildHuffmanTable(litLens, 288)!;

    const distLens = new Uint8Array(32);
    distLens.fill(5, 0, 32);
    fixedDistTable = buildHuffmanTable(distLens, 32)!;
  }
  return { litLen: fixedLitLenTable, dist: fixedDistTable };
}

function inflateZlib(input: Uint8Array): Uint8Array<ArrayBuffer> | null {
  if (input.byteLength < 6) return null;
  const cmf = input[0];
  const flg = input[1];
  if (((cmf << 8) | flg) % 31 !== 0) return null;
  if ((cmf & 0x0f) !== 8 || ((cmf >> 4) & 0x0f) > 7) return null;
  if ((flg & 0x20) !== 0) return null; // preset dictionary not supported

  let bytePos = 2;
  let bitBuf = 0;
  let bitCount = 0;
  let eof = false;

  const readBits = (n: number): number => {
    if (n === 0) return 0;
    while (bitCount < n) {
      if (bytePos >= input.byteLength) {
        eof = true;
        return 0;
      }
      bitBuf |= input[bytePos++] << bitCount;
      bitCount += 8;
    }
    const val = bitBuf & ((1 << n) - 1);
    bitBuf >>>= n;
    bitCount -= n;
    return val;
  };

  const decodeSym = (table: HuffmanTable): number => {
    let code = 0;
    let first = 0;
    let index = 0;
    for (let len = 1; len <= 15; len += 1) {
      code |= readBits(1);
      if (eof) return -1;
      const count = table.counts[len];
      if (code - count < first) {
        return table.symbols[index + (code - first)];
      }
      index += count;
      first = (first + count) << 1;
      code <<= 1;
    }
    return -1;
  };

  let out = allocBytes(Math.min(Math.max(256, input.byteLength * 4), MAX_ZLIB_INFLATE_BYTES));
  let outPos = 0;

  const ensureCap = (extra: number): boolean => {
    const needed = outPos + extra;
    if (needed > MAX_ZLIB_INFLATE_BYTES) return false;
    if (needed <= out.byteLength) return true;
    let nextCap = out.byteLength * 2;
    while (nextCap < needed) nextCap *= 2;
    if (nextCap > MAX_ZLIB_INFLATE_BYTES) nextCap = MAX_ZLIB_INFLATE_BYTES;
    const grown = allocBytes(nextCap);
    grown.set(out.subarray(0, outPos));
    out = grown;
    return true;
  };

  let bfinal = 0;
  while (bfinal === 0) {
    bfinal = readBits(1);
    const btype = readBits(2);
    if (eof) return null;

    if (btype === 0) {
      // Stored block: rewind any unused buffered whole bytes back into bytePos
      bytePos -= bitCount >> 3;
      bitBuf = 0;
      bitCount = 0;
      if (bytePos + 4 > input.byteLength) return null;
      const len = input[bytePos] | (input[bytePos + 1] << 8);
      const nlen = input[bytePos + 2] | (input[bytePos + 3] << 8);
      bytePos += 4;
      if ((len ^ nlen) !== 0xffff || bytePos + len > input.byteLength) return null;
      if (!ensureCap(len)) return null;
      out.set(input.subarray(bytePos, bytePos + len), outPos);
      outPos += len;
      bytePos += len;
    } else if (btype === 1 || btype === 2) {
      let litLenTable: HuffmanTable;
      let distTable: HuffmanTable;

      if (btype === 1) {
        const fixed = getFixedHuffmanTables();
        litLenTable = fixed.litLen;
        distTable = fixed.dist;
      } else {
        const hlit = readBits(5) + 257;
        const hdist = readBits(5) + 1;
        const hclen = readBits(4) + 4;
        if (eof || hlit > 286 || hdist > 30) return null;

        const clLens = new Uint8Array(19);
        for (let i = 0; i < hclen; i += 1) {
          clLens[DEFLATE_CL_ORDER[i]] = readBits(3);
        }
        if (eof) return null;
        const clTable = buildHuffmanTable(clLens, 19);
        if (!clTable) return null;

        const totalCodes = hlit + hdist;
        const lens = new Uint8Array(totalCodes);
        let idx = 0;
        while (idx < totalCodes) {
          const sym = decodeSym(clTable);
          if (sym < 0) return null;
          if (sym < 16) {
            lens[idx++] = sym;
          } else {
            let repeatVal = 0;
            let repeatCount = 0;
            if (sym === 16) {
              if (idx === 0) return null;
              repeatVal = lens[idx - 1];
              repeatCount = 3 + readBits(2);
            } else if (sym === 17) {
              repeatCount = 3 + readBits(3);
            } else {
              repeatCount = 11 + readBits(7);
            }
            if (eof || idx + repeatCount > totalCodes) return null;
            for (let r = 0; r < repeatCount; r += 1) {
              lens[idx++] = repeatVal;
            }
          }
        }

        const builtLit = buildHuffmanTable(lens.subarray(0, hlit), hlit);
        const builtDist = buildHuffmanTable(lens.subarray(hlit, totalCodes), hdist);
        if (!builtLit || !builtDist) return null;
        litLenTable = builtLit;
        distTable = builtDist;
      }

      while (true) {
        const sym = decodeSym(litLenTable);
        if (sym < 0) return null;
        if (sym < 256) {
          if (!ensureCap(1)) return null;
          out[outPos++] = sym;
        } else if (sym === 256) {
          break;
        } else if (sym <= 285) {
          const lenIdx = sym - 257;
          const length = DEFLATE_LEN_BASE[lenIdx] + readBits(DEFLATE_LEN_EXTRA[lenIdx]);
          if (eof) return null;
          const distSym = decodeSym(distTable);
          if (distSym < 0 || distSym > 29) return null;
          const dist = DEFLATE_DIST_BASE[distSym] + readBits(DEFLATE_DIST_EXTRA[distSym]);
          if (eof || dist <= 0 || dist > outPos) return null;
          if (!ensureCap(length)) return null;
          for (let i = 0; i < length; i += 1) {
            out[outPos] = out[outPos - dist];
            outPos += 1;
          }
        } else {
          return null;
        }
      }
    } else {
      return null;
    }
  }

  return copySlice(out, 0, outPos);
}

// ============================================================================
// Low-level TIFF 6.0 / EXIF 2.32 IFD Parser & Serializer (II + MM -> II)
// ============================================================================

function tiffTypeSize(type: number): number {
  switch (type) {
    case 1: // BYTE
    case 2: // ASCII
    case 6: // SBYTE
    case 7: // UNDEFINED
      return 1;
    case 3: // SHORT
    case 8: // SSHORT
      return 2;
    case 4: // LONG
    case 9: // SLONG
    case 11: // FLOAT
    case 13: // IFD
      return 4;
    case 5: // RATIONAL
    case 10: // SRATIONAL
    case 12: // DOUBLE
      return 8;
    default:
      return 0;
  }
}

function parseTiffHeader(
  bytes: Uint8Array,
  view: DataView,
  start: number,
  end: number,
  allowRawMagic: boolean
): { le: boolean; ifd0Offset: number } | null {
  if (end - start < 8) return null;
  const b0 = bytes[start];
  const b1 = bytes[start + 1];
  let le: boolean;
  if (b0 === 0x49 && b1 === 0x49) {
    le = true;
  } else if (b0 === 0x4d && b1 === 0x4d) {
    le = false;
  } else {
    return null;
  }
  const magic = view.getUint16(start + 2, le);
  const validStandard = magic === 42;
  // Olympus ORF ("IIRO" = 0x4F52, "IIRS" = 0x5352) and Panasonic RW2 ("IIU\0" = 0x0055)
  const validRawMagic =
    allowRawMagic && le && (magic === 0x4f52 || magic === 0x5352 || magic === 0x0055);
  if (!validStandard && !validRawMagic) return null;

  const ifd0Offset = view.getUint32(start + 4, le);
  if (ifd0Offset < 8 || start + ifd0Offset + 2 > end) return null;
  return { le, ifd0Offset };
}

function normalizeValueBytesToLE(
  bytes: Uint8Array,
  valPos: number,
  totalBytes: number,
  type: number,
  srcLe: boolean
): Uint8Array<ArrayBuffer> {
  const out = copySlice(bytes, valPos, valPos + totalBytes);
  if (srcLe) return out;

  if (type === 3 || type === 8) {
    // 2-byte SHORT / SSHORT
    for (let i = 0; i + 1 < out.length; i += 2) {
      const t = out[i];
      out[i] = out[i + 1];
      out[i + 1] = t;
    }
  } else if (type === 4 || type === 9 || type === 11 || type === 13 || type === 5 || type === 10) {
    // 4-byte LONG / SLONG / FLOAT / IFD, and 4-byte pairs for RATIONAL / SRATIONAL
    for (let i = 0; i + 3 < out.length; i += 4) {
      const b0 = out[i];
      const b1 = out[i + 1];
      out[i] = out[i + 3];
      out[i + 1] = out[i + 2];
      out[i + 2] = b1;
      out[i + 3] = b0;
    }
  } else if (type === 12) {
    // 8-byte DOUBLE
    for (let i = 0; i + 7 < out.length; i += 8) {
      for (let j = 0; j < 4; j += 1) {
        const t = out[i + j];
        out[i + j] = out[i + 7 - j];
        out[i + 7 - j] = t;
      }
    }
  }
  // Types 1 (BYTE), 2 (ASCII), 6 (SBYTE), 7 (UNDEFINED) stay verbatim!
  return out;
}

function readSingleIfdEntries(
  bytes: Uint8Array,
  view: DataView,
  tiffStart: number,
  tiffEnd: number,
  ifdOffset: number,
  le: boolean
): {
  entries: RawTiffEntry[];
  rawTagSlices: Map<number, Uint8Array<ArrayBuffer>>;
} {
  const entries: RawTiffEntry[] = [];
  const rawTagSlices = new Map<number, Uint8Array<ArrayBuffer>>();
  const ifdPos = tiffStart + ifdOffset;
  if (ifdPos < tiffStart + 8 || ifdPos + 2 > tiffEnd) {
    return { entries, rawTagSlices };
  }

  const entryCount = view.getUint16(ifdPos, le);
  const safeCount = Math.min(entryCount, 4096);
  for (let i = 0; i < safeCount; i += 1) {
    const entryPos = ifdPos + 2 + i * 12;
    if (entryPos + 12 > tiffEnd) break;
    const tag = view.getUint16(entryPos, le);
    const type = view.getUint16(entryPos + 2, le);
    const count = view.getUint32(entryPos + 4, le);
    const unit = tiffTypeSize(type);
    if (unit === 0 || count === 0) continue;

    const totalBytes = count * unit;
    if (!Number.isFinite(totalBytes) || totalBytes <= 0 || totalBytes > tiffEnd - tiffStart) {
      continue;
    }

    const valPos =
      totalBytes <= 4
        ? entryPos + 8
        : tiffStart + view.getUint32(entryPos + 8, le);
    if (valPos < tiffStart || valPos + totalBytes > tiffEnd) continue;

    if (tag === 0x02bc || tag === 0x8773 || tag === 0x83bb || tag === 0x8649) {
      rawTagSlices.set(tag, copySlice(bytes, valPos, valPos + totalBytes));
    }

    const valueBytes = normalizeValueBytesToLE(bytes, valPos, totalBytes, type, le);
    entries.push({ tag, type, count, valueBytes });
  }
  return { entries, rawTagSlices };
}

function readPointerValueLE(entry: RawTiffEntry): number | null {
  if (entry.valueBytes.byteLength < 2) return null;
  const dv = new DataView(
    entry.valueBytes.buffer,
    entry.valueBytes.byteOffset,
    entry.valueBytes.byteLength
  );
  if (entry.type === 4 || entry.type === 13) {
    return entry.valueBytes.byteLength >= 4 ? dv.getUint32(0, true) : null;
  }
  if (entry.type === 3) {
    return dv.getUint16(0, true);
  }
  return null;
}

interface ParsedTiffTree {
  ifd0: RawTiffEntry[];
  exifIfd: RawTiffEntry[];
  gpsIfd: RawTiffEntry[];
  rawIfd0Blobs: Map<number, Uint8Array<ArrayBuffer>>;
}

function parseTiffTree(
  bytes: Uint8Array,
  start = 0,
  end = bytes.length,
  allowRawMagic = false
): ParsedTiffTree | null {
  const limit = Math.min(bytes.length, end);
  if (limit - start < 10) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const hdr = parseTiffHeader(bytes, view, start, limit, allowRawMagic);
  if (!hdr) return null;

  const root = readSingleIfdEntries(bytes, view, start, limit, hdr.ifd0Offset, hdr.le);
  const ifd0: RawTiffEntry[] = [];
  let exifPtr: number | null = null;
  let gpsPtr: number | null = null;

  for (const e of root.entries) {
    if (e.tag === 0x8769) {
      const p = readPointerValueLE(e);
      if (p !== null && p >= 8 && p !== hdr.ifd0Offset) exifPtr = p;
    } else if (e.tag === 0x8825) {
      const p = readPointerValueLE(e);
      if (p !== null && p >= 8 && p !== hdr.ifd0Offset) gpsPtr = p;
    } else {
      ifd0.push(e);
    }
  }

  let exifIfd: RawTiffEntry[] = [];
  if (exifPtr !== null) {
    const sub = readSingleIfdEntries(bytes, view, start, limit, exifPtr, hdr.le);
    exifIfd = sub.entries.filter((e) => e.tag !== 0xa005 && e.tag !== 0x8769 && e.tag !== 0x8825);
  }

  let gpsIfd: RawTiffEntry[] = [];
  if (gpsPtr !== null) {
    const sub = readSingleIfdEntries(bytes, view, start, limit, gpsPtr, hdr.le);
    gpsIfd = sub.entries.filter((e) => e.tag !== 0x8769 && e.tag !== 0x8825);
  }

  return {
    ifd0,
    exifIfd,
    gpsIfd,
    rawIfd0Blobs: root.rawTagSlices,
  };
}

function makeShortEntry(tag: number, value: number): RawTiffEntry {
  const valueBytes = allocBytes(2);
  new DataView(valueBytes.buffer).setUint16(0, value & 0xffff, true);
  return { tag, type: 3, count: 1, valueBytes };
}

function makeLongEntry(tag: number, value: number): RawTiffEntry {
  const valueBytes = allocBytes(4);
  new DataView(valueBytes.buffer).setUint32(0, value >>> 0, true);
  return { tag, type: 4, count: 1, valueBytes };
}

function makeAsciiEntry(tag: number, text: string): RawTiffEntry {
  const clean = text.replace(/[^\x20-\x7e]/g, "").slice(0, 128);
  const valueBytes = allocBytes(clean.length + 1);
  for (let i = 0; i < clean.length; i += 1) {
    valueBytes[i] = clean.charCodeAt(i);
  }
  valueBytes[clean.length] = 0;
  return { tag, type: 2, count: valueBytes.length, valueBytes };
}

function dedupeAndSort(entries: RawTiffEntry[]): RawTiffEntry[] {
  const map = new Map<number, RawTiffEntry>();
  for (const e of entries) {
    map.set(e.tag, e);
  }
  return Array.from(map.values()).sort((a, b) => a.tag - b.tag);
}

function serializeTiffIfds(
  rawIfd0: RawTiffEntry[],
  rawExifIfd: RawTiffEntry[],
  rawGpsIfd: RawTiffEntry[]
): Uint8Array<ArrayBuffer> | null {
  const exifEntries = dedupeAndSort(
    rawExifIfd.filter((e) => e.tag !== 0xa005 && e.tag !== 0x8769 && e.tag !== 0x8825)
  );
  const gpsEntries = dedupeAndSort(
    rawGpsIfd.filter((e) => e.tag !== 0x8769 && e.tag !== 0x8825)
  );

  const ifd0Base = rawIfd0.filter((e) => e.tag !== 0x8769 && e.tag !== 0x8825);
  if (ifd0Base.length === 0 && exifEntries.length === 0 && gpsEntries.length === 0) {
    return null;
  }

  const ifd0Map = new Map<number, RawTiffEntry>();
  for (const e of ifd0Base) ifd0Map.set(e.tag, e);
  if (exifEntries.length > 0) ifd0Map.set(0x8769, makeLongEntry(0x8769, 0));
  if (gpsEntries.length > 0) ifd0Map.set(0x8825, makeLongEntry(0x8825, 0));
  const ifd0Entries = Array.from(ifd0Map.values()).sort((a, b) => a.tag - b.tag);

  // Compute layout (all offsets relative to TIFF byte 0, word-aligned to even offsets)
  let cursor = 8; // TIFF header ("II*\0" + offset 8)
  const ifd0Offset = cursor;
  cursor += 2 + ifd0Entries.length * 12 + 4; // count + entries + nextIfd(0)

  const ifd0DataOffsets = new Map<number, number>();
  for (const e of ifd0Entries) {
    if (e.valueBytes.byteLength > 4) {
      if (cursor % 2 !== 0) cursor += 1;
      ifd0DataOffsets.set(e.tag, cursor);
      cursor += e.valueBytes.byteLength;
    }
  }

  let exifIfdOffset = 0;
  const exifDataOffsets = new Map<number, number>();
  if (exifEntries.length > 0) {
    if (cursor % 2 !== 0) cursor += 1;
    exifIfdOffset = cursor;
    cursor += 2 + exifEntries.length * 12 + 4;
    for (const e of exifEntries) {
      if (e.valueBytes.byteLength > 4) {
        if (cursor % 2 !== 0) cursor += 1;
        exifDataOffsets.set(e.tag, cursor);
        cursor += e.valueBytes.byteLength;
      }
    }
  }

  let gpsIfdOffset = 0;
  const gpsDataOffsets = new Map<number, number>();
  if (gpsEntries.length > 0) {
    if (cursor % 2 !== 0) cursor += 1;
    gpsIfdOffset = cursor;
    cursor += 2 + gpsEntries.length * 12 + 4;
    for (const e of gpsEntries) {
      if (e.valueBytes.byteLength > 4) {
        if (cursor % 2 !== 0) cursor += 1;
        gpsDataOffsets.set(e.tag, cursor);
        cursor += e.valueBytes.byteLength;
      }
    }
  }

  // Patch pointer offsets into IFD0 entries
  for (const e of ifd0Entries) {
    if (e.tag === 0x8769 && exifIfdOffset > 0) {
      new DataView(e.valueBytes.buffer, e.valueBytes.byteOffset, 4).setUint32(
        0,
        exifIfdOffset,
        true
      );
    } else if (e.tag === 0x8825 && gpsIfdOffset > 0) {
      new DataView(e.valueBytes.buffer, e.valueBytes.byteOffset, 4).setUint32(
        0,
        gpsIfdOffset,
        true
      );
    }
  }

  const out = allocBytes(cursor);
  const view = new DataView(out.buffer);
  out[0] = 0x49; // 'I'
  out[1] = 0x49; // 'I'
  view.setUint16(2, 42, true);
  view.setUint32(4, ifd0Offset, true);

  const writeIfd = (
    offset: number,
    entries: RawTiffEntry[],
    dataOffsets: Map<number, number>
  ) => {
    view.setUint16(offset, entries.length, true);
    let pos = offset + 2;
    for (const e of entries) {
      view.setUint16(pos, e.tag, true);
      view.setUint16(pos + 2, e.type, true);
      view.setUint32(pos + 4, e.count, true);
      if (e.valueBytes.byteLength <= 4) {
        out.set(e.valueBytes, pos + 8);
      } else {
        const valOff = dataOffsets.get(e.tag)!;
        view.setUint32(pos + 8, valOff, true);
        out.set(e.valueBytes, valOff);
      }
      pos += 12;
    }
    view.setUint32(pos, 0, true); // nextIFD = 0 (always strips IFD1 thumbnail)
  };

  writeIfd(ifd0Offset, ifd0Entries, ifd0DataOffsets);
  if (exifEntries.length > 0) writeIfd(exifIfdOffset, exifEntries, exifDataOffsets);
  if (gpsEntries.length > 0) writeIfd(gpsIfdOffset, gpsEntries, gpsDataOffsets);

  return out;
}

function readTrimmedAsciiEntry(entry: RawTiffEntry): string {
  let out = "";
  for (let i = 0; i < entry.valueBytes.byteLength; i += 1) {
    const c = entry.valueBytes[i];
    if (c === 0) break;
    out += String.fromCharCode(c);
  }
  return out.trim();
}

// ============================================================================
// Canon CR3 CMT1 + CMT2 + CMT3 (LensModel fallback) + CMT4 Merger
// ============================================================================

/**
 * Merges Canon CR3 standalone TIFF boxes `CMT1` (IFD0), `CMT2` (ExifIFD),
 * `CMT4` (GPSInfoIFD), and optional `CMT3` (Canon MakerNote IFD for `0x0095` LensModel fallback)
 * into ONE standards-compliant little-endian (`II*\0`) TIFF block.
 */
export function mergeCr3CmtBlocksToTiff(
  cmt1: Uint8Array | null,
  cmt2: Uint8Array | null,
  cmt4: Uint8Array | null = null,
  cmt3: Uint8Array | null = null
): Uint8Array | null {
  const ifd0: RawTiffEntry[] = [];
  const exifIfd: RawTiffEntry[] = [];
  const gpsIfd: RawTiffEntry[] = [];

  if (cmt1 && cmt1.byteLength >= 10) {
    const parsed1 = parseTiffTree(cmt1);
    if (parsed1) {
      ifd0.push(...parsed1.ifd0);
      if (!cmt2 && parsed1.exifIfd.length > 0) exifIfd.push(...parsed1.exifIfd);
      if (!cmt4 && parsed1.gpsIfd.length > 0) gpsIfd.push(...parsed1.gpsIfd);
    }
  }

  if (cmt2 && cmt2.byteLength >= 10) {
    const parsed2 = parseTiffTree(cmt2);
    if (parsed2) {
      exifIfd.push(...parsed2.ifd0);
      if (parsed2.exifIfd.length > 0) exifIfd.push(...parsed2.exifIfd);
    }
  }

  const hasLensModel = exifIfd.some(
    (e) => e.tag === 0xa434 && readTrimmedAsciiEntry(e).length > 0
  );
  if (!hasLensModel && cmt3 && cmt3.byteLength >= 10) {
    const parsed3 = parseTiffTree(cmt3);
    if (parsed3) {
      const tag95 = parsed3.ifd0.find((e) => e.tag === 0x0095);
      if (tag95) {
        const lensStr = readTrimmedAsciiEntry(tag95);
        if (lensStr.length > 0) {
          exifIfd.push(makeAsciiEntry(0xa434, lensStr));
        }
      }
    }
  }

  if (cmt4 && cmt4.byteLength >= 10) {
    const parsed4 = parseTiffTree(cmt4);
    if (parsed4) {
      gpsIfd.push(...parsed4.ifd0);
      if (parsed4.gpsIfd.length > 0) gpsIfd.push(...parsed4.gpsIfd);
    }
  }

  return serializeTiffIfds(ifd0, exifIfd, gpsIfd);
}

// ============================================================================
// ISOBMFF Box Walker (Shared by CR3 & HEIC/HEIF)
// ============================================================================

function readIsoBox(
  bytes: Uint8Array,
  view: DataView,
  offset: number,
  containerEnd: number
): IsoBox | null {
  if (offset < 0 || offset + 8 > containerEnd) return null;
  const size32 = view.getUint32(offset, false);
  const type = readAscii(bytes, offset + 4, 4);
  if (type.length < 4) return null;

  let headerSize = 8;
  let boxSize: number;
  if (size32 === 1) {
    if (offset + 16 > containerEnd) return null;
    const hi = view.getUint32(offset + 8, false);
    const lo = view.getUint32(offset + 12, false);
    boxSize = hi * 0x100000000 + lo;
    headerSize = 16;
  } else if (size32 === 0) {
    boxSize = containerEnd - offset;
  } else {
    boxSize = size32;
  }

  let uuidOffset = -1;
  if (type === "uuid") {
    uuidOffset = offset + headerSize;
    headerSize += 16;
  }

  if (!Number.isFinite(boxSize) || boxSize < headerSize) return null;
  const end = offset + boxSize;
  if (end > containerEnd) return null;
  return { type, start: offset, payloadStart: offset + headerSize, end, uuidOffset };
}

function walkIsoBoxes(
  bytes: Uint8Array,
  view: DataView,
  start: number,
  end: number,
  onBox: (box: IsoBox) => void
): void {
  let pos = start;
  while (pos + 8 <= end) {
    const box = readIsoBox(bytes, view, pos, end);
    if (!box || box.end <= pos) break;
    onBox(box);
    pos = box.end;
  }
}

function readFtypBrands(bytes: Uint8Array, view: DataView): string[] | null {
  if (bytes.byteLength < 16) return null;
  const ftyp = readIsoBox(bytes, view, 0, bytes.byteLength);
  if (!ftyp || ftyp.type !== "ftyp" || ftyp.end - ftyp.payloadStart < 8) return null;
  const brands: string[] = [readAscii(bytes, ftyp.payloadStart, 4)];
  for (let pos = ftyp.payloadStart + 8; pos + 4 <= ftyp.end; pos += 4) {
    brands.push(readAscii(bytes, pos, 4));
  }
  return brands;
}

// ============================================================================
// Container Extractors: JPEG, Canon CR3, TIFF-RAW, HEIC/HEIF, PNG, WebP
// ============================================================================

function extractFromJpeg(bytes: Uint8Array): OriginalMetadataPacket {
  const packet = emptyPacket();
  if (bytes.byteLength < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return packet;

  const iccChunks = new Map<number, Uint8Array>();
  let iccTotal = 0;

  let pos = 2;
  while (pos + 1 < bytes.byteLength) {
    if (bytes[pos] !== 0xff) {
      pos += 1;
      continue;
    }
    while (pos < bytes.byteLength && bytes[pos] === 0xff) pos += 1;
    if (pos >= bytes.byteLength) break;
    const marker = bytes[pos++];

    if (marker === 0xda || marker === 0xd9) break; // SOS or EOI
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      continue;
    }

    if (pos + 2 > bytes.byteLength) break;
    const segLen = (bytes[pos] << 8) | bytes[pos + 1];
    if (segLen < 2 || pos + segLen > bytes.byteLength) break;

    const payloadStart = pos + 2;
    const payloadEnd = pos + segLen;
    const payloadLen = payloadEnd - payloadStart;

    if (marker === 0xe1) {
      if (!packet.exifTiff && payloadLen >= 14 && startsWithBytes(bytes, payloadStart, EXIF_HEADER)) {
        packet.exifTiff = copySlice(bytes, payloadStart + 6, payloadEnd);
      } else if (
        !packet.xmpXml &&
        payloadLen > XMP_PREFIX.length &&
        startsWithBytes(bytes, payloadStart, XMP_PREFIX)
      ) {
        packet.xmpXml = copySlice(bytes, payloadStart + XMP_PREFIX.length, payloadEnd);
      }
    } else if (marker === 0xe2) {
      if (payloadLen > ICC_PREFIX.length + 2 && startsWithBytes(bytes, payloadStart, ICC_PREFIX)) {
        const seq = bytes[payloadStart + ICC_PREFIX.length];
        const total = bytes[payloadStart + ICC_PREFIX.length + 1];
        if (seq >= 1 && total >= 1 && seq <= total) {
          if (iccTotal === 0) {
            iccTotal = total;
          }
          if (total === iccTotal && !iccChunks.has(seq)) {
            iccChunks.set(seq, bytes.subarray(payloadStart + ICC_PREFIX.length + 2, payloadEnd));
          }
        }
      }
    } else if (marker === 0xed) {
      if (
        !packet.iptcBlock &&
        payloadLen > IPTC_PREFIX.length &&
        startsWithBytes(bytes, payloadStart, IPTC_PREFIX)
      ) {
        packet.iptcBlock = copySlice(bytes, payloadStart + IPTC_PREFIX.length, payloadEnd);
      }
    }

    pos += segLen;
  }

  if (iccTotal > 0 && iccChunks.size === iccTotal) {
    const ordered: Uint8Array[] = [];
    let valid = true;
    for (let i = 1; i <= iccTotal; i += 1) {
      const chunk = iccChunks.get(i);
      if (!chunk) {
        valid = false;
        break;
      }
      ordered.push(chunk);
    }
    if (valid && ordered.length > 0) {
      packet.iccProfile = concatBytes(ordered);
    }
  }

  return packet;
}

function extractCr3Track0Icc(bytes: Uint8Array, view: DataView, moovStart: number, moovEnd: number): Uint8Array | null {
  let bestOffset = 0;
  let bestSize = 0;

  walkIsoBoxes(bytes, view, moovStart, moovEnd, (mBox) => {
    if (mBox.type !== "trak") return;
    walkIsoBoxes(bytes, view, mBox.payloadStart, mBox.end, (tBox) => {
      if (tBox.type !== "mdia") return;
      walkIsoBoxes(bytes, view, tBox.payloadStart, tBox.end, (dBox) => {
        if (dBox.type !== "minf") return;
        walkIsoBoxes(bytes, view, dBox.payloadStart, dBox.end, (iBox) => {
          if (iBox.type !== "stbl") return;
          let offset = 0;
          let size = 0;
          let looksLikeJpeg = false;

          walkIsoBoxes(bytes, view, iBox.payloadStart, iBox.end, (box) => {
            const p = box.payloadStart;
            if (box.type === "stsz" && p + 12 <= box.end) {
              const sampleSize = view.getUint32(p + 4, false);
              const sampleCount = view.getUint32(p + 8, false);
              if (sampleSize > 0) size = sampleSize;
              else if (sampleCount >= 1 && p + 16 <= box.end) size = view.getUint32(p + 12, false);
            } else if (box.type === "co64" && p + 16 <= box.end) {
              if (view.getUint32(p + 4, false) >= 1) {
                offset =
                  view.getUint32(p + 8, false) * 0x100000000 + view.getUint32(p + 12, false);
              }
            } else if (box.type === "stco" && p + 12 <= box.end) {
              if (view.getUint32(p + 4, false) >= 1) {
                offset = view.getUint32(p + 8, false);
              }
            } else if (box.type === "stsd" && p + 16 <= box.end) {
              const entry = readIsoBox(bytes, view, p + 8, box.end);
              if (entry) {
                const entryType = entry.type.toLowerCase();
                if (entryType === "jpeg" || entryType === "craw") {
                  let hasCmp1 = false;
                  for (let scan = entry.start + 36; scan + 4 <= entry.end; scan += 1) {
                    if (
                      bytes[scan] === 0x43 &&
                      bytes[scan + 1] === 0x4d &&
                      bytes[scan + 2] === 0x50 &&
                      bytes[scan + 3] === 0x31
                    ) {
                      hasCmp1 = true;
                      break;
                    }
                  }
                  if (entryType === "jpeg" || !hasCmp1) looksLikeJpeg = true;
                }
              }
            }
          });

          if (
            looksLikeJpeg &&
            offset > 0 &&
            size >= 32 &&
            offset + size <= bytes.byteLength &&
            bytes[offset] === 0xff &&
            bytes[offset + 1] === 0xd8 &&
            size > bestSize
          ) {
            bestOffset = offset;
            bestSize = size;
          }
        });
      });
    });
  });

  if (bestOffset > 0 && bestSize > 0) {
    const jpegPacket = extractFromJpeg(bytes.subarray(bestOffset, bestOffset + bestSize));
    if (jpegPacket.iccProfile) return jpegPacket.iccProfile;
  }
  return null;
}

function extractFromCr3(bytes: Uint8Array, view: DataView): OriginalMetadataPacket {
  const packet = emptyPacket();
  let cmt1: Uint8Array | null = null;
  let cmt2: Uint8Array | null = null;
  let cmt3: Uint8Array | null = null;
  let cmt4: Uint8Array | null = null;
  let moovStart = -1;
  let moovEnd = -1;

  // Walk top-level boxes tolerantly so truncated Range prefixes still yield moov metadata
  let pos = 0;
  while (pos + 8 <= bytes.byteLength) {
    const size32 = view.getUint32(pos, false);
    const type = readAscii(bytes, pos + 4, 4);
    if (type.length < 4) break;

    let headerSize = 8;
    let boxSize: number;
    if (size32 === 1) {
      if (pos + 16 > bytes.byteLength) break;
      boxSize =
        view.getUint32(pos + 8, false) * 0x100000000 + view.getUint32(pos + 12, false);
      headerSize = 16;
    } else if (size32 === 0) {
      boxSize = bytes.byteLength - pos;
    } else {
      boxSize = size32;
    }
    if (!Number.isFinite(boxSize) || boxSize < headerSize) break;

    let uuidOffset = -1;
    if (type === "uuid") {
      uuidOffset = pos + headerSize;
      headerSize += 16;
      if (pos + headerSize > bytes.byteLength) break;
    }

    const rawEnd = pos + boxSize;
    const clampedEnd = Math.min(bytes.byteLength, rawEnd);
    const payloadStart = pos + headerSize;

    if (type === "moov") {
      moovStart = payloadStart;
      moovEnd = clampedEnd;
      walkIsoBoxes(bytes, view, payloadStart, clampedEnd, (mBox) => {
        if (mBox.type === "uuid" && matchesUuid(bytes, mBox.uuidOffset, CANON_META_UUID)) {
          walkIsoBoxes(bytes, view, mBox.payloadStart, mBox.end, (child) => {
            if (child.type === "CMT1" && !cmt1) {
              cmt1 = bytes.subarray(child.payloadStart, child.end);
            } else if (child.type === "CMT2" && !cmt2) {
              cmt2 = bytes.subarray(child.payloadStart, child.end);
            } else if (child.type === "CMT3" && !cmt3) {
              cmt3 = bytes.subarray(child.payloadStart, child.end);
            } else if (child.type === "CMT4" && !cmt4) {
              cmt4 = bytes.subarray(child.payloadStart, child.end);
            }
          });
        } else if (
          !packet.xmpXml &&
          mBox.type === "uuid" &&
          matchesUuid(bytes, mBox.uuidOffset, XMP_UUID)
        ) {
          packet.xmpXml = trimTrailingNulls(copySlice(bytes, mBox.payloadStart, mBox.end));
        }
      });
    } else if (
      !packet.xmpXml &&
      type === "uuid" &&
      matchesUuid(bytes, uuidOffset, XMP_UUID)
    ) {
      packet.xmpXml = trimTrailingNulls(copySlice(bytes, payloadStart, clampedEnd));
    }

    if (rawEnd <= pos || rawEnd > bytes.byteLength) break;
    pos = rawEnd;
  }

  packet.exifTiff = mergeCr3CmtBlocksToTiff(cmt1, cmt2, cmt4, cmt3);
  if (moovStart >= 0 && moovEnd > moovStart) {
    packet.iccProfile = extractCr3Track0Icc(bytes, view, moovStart, moovEnd);
  }
  return packet;
}

function isStrippedTiffRawTag(tag: number): boolean {
  if (tag >= 0x0100 && tag <= 0x0103) return true; // ImageWidth, ImageLength, BitsPerSample, Compression
  if (tag === 0x0106) return true; // PhotometricInterpretation
  if (tag === 0x0111) return true; // StripOffsets
  if (tag >= 0x0115 && tag <= 0x0117) return true; // SamplesPerPixel, RowsPerStrip, StripByteCounts
  if (tag === 0x011c) return true; // PlanarConfiguration
  if (tag >= 0x0142 && tag <= 0x0145) return true; // TileWidth, TileLength, TileOffsets, TileByteCounts
  if (tag === 0x014a) return true; // SubIFDs
  if (tag === 0x0201 || tag === 0x0202) return true; // JPEGInterchangeFormat / Length
  if (tag === 0x02bc || tag === 0x8773 || tag === 0x83bb || tag === 0x8649) return true; // XMP, ICC, IPTC, Photoshop 8BIM (extracted separately)
  if (tag === 0x828d || tag === 0x828e) return true; // CFARepeatPatternDim, CFAPattern
  if (tag >= 0xc612 && tag <= 0xc7ff) return true; // DNG tags
  return false;
}

function wrapRawIptcIn8Bim(rawIptc: Uint8Array): Uint8Array<ArrayBuffer> {
  const len = rawIptc.byteLength;
  const pad = len % 2;
  const out = allocBytes(12 + len + pad);
  out[0] = 0x38; // '8'
  out[1] = 0x42; // 'B'
  out[2] = 0x49; // 'I'
  out[3] = 0x4d; // 'M'
  out[4] = 0x04;
  out[5] = 0x04; // IPTC-NAA resource ID
  out[6] = 0x00;
  out[7] = 0x00; // empty Pascal string name (padded to even)
  new DataView(out.buffer).setUint32(8, len >>> 0, false);
  out.set(rawIptc, 12);
  return out;
}

function trimTrailingNulls(bytes: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> | null {
  let end = bytes.byteLength;
  while (end > 0 && bytes[end - 1] === 0) end -= 1;
  if (end === 0) return null;
  return end === bytes.byteLength ? bytes : copySlice(bytes, 0, end);
}

function extractFromTiffRaw(bytes: Uint8Array): OriginalMetadataPacket {
  const packet = emptyPacket();
  const tree = parseTiffTree(bytes, 0, bytes.byteLength, true);
  if (!tree) return packet;

  const rawXmp = tree.rawIfd0Blobs.get(0x02bc);
  if (rawXmp && rawXmp.byteLength > 0) {
    packet.xmpXml = trimTrailingNulls(rawXmp);
  }
  const rawIcc = tree.rawIfd0Blobs.get(0x8773);
  if (rawIcc && rawIcc.byteLength > 0) {
    packet.iccProfile = rawIcc;
  }
  const rawPhotoshop8Bim = tree.rawIfd0Blobs.get(0x8649);
  if (rawPhotoshop8Bim && rawPhotoshop8Bim.byteLength > 0) {
    packet.iptcBlock = rawPhotoshop8Bim;
  } else {
    const rawIptc = tree.rawIfd0Blobs.get(0x83bb);
    if (rawIptc && rawIptc.byteLength > 0) {
      packet.iptcBlock = wrapRawIptcIn8Bim(rawIptc);
    }
  }

  const cleanIfd0 = tree.ifd0.filter((e) => !isStrippedTiffRawTag(e.tag));
  packet.exifTiff = serializeTiffIfds(cleanIfd0, tree.exifIfd, tree.gpsIfd);
  return packet;
}

function readUintBE(bytes: Uint8Array, offset: number, size: number): number {
  if (size <= 0 || offset < 0 || offset + size > bytes.byteLength) return 0;
  let val = 0;
  for (let i = 0; i < size; i += 1) {
    val = val * 256 + bytes[offset + i];
  }
  return val;
}

function readNullTerminatedAscii(bytes: Uint8Array, start: number, end: number): {
  text: string;
  nextPos: number;
} {
  let pos = start;
  let out = "";
  while (pos < end && bytes[pos] !== 0) {
    out += String.fromCharCode(bytes[pos]);
    pos += 1;
  }
  return { text: out, nextPos: pos < end ? pos + 1 : end };
}

function extractFromHeif(bytes: Uint8Array, view: DataView): OriginalMetadataPacket {
  const packet = emptyPacket();

  let exifItemId: number | null = null;
  let xmpItemId: number | null = null;
  const ilocExtents = new Map<
    number,
    { constructionMethod: number; extents: Array<{ offset: number; length: number }> }
  >();
  let idatPayloadStart = -1;

  walkIsoBoxes(bytes, view, 0, bytes.byteLength, (top) => {
    if (top.type !== "meta") return;
    // `meta` is a FullBox (4-byte version + flags)
    const metaChildStart = top.payloadStart + 4;
    if (metaChildStart >= top.end) return;

    walkIsoBoxes(bytes, view, metaChildStart, top.end, (mBox) => {
      if (mBox.type === "iinf" && mBox.payloadStart + 6 <= mBox.end) {
        const version = bytes[mBox.payloadStart];
        const childrenStart = version === 0 ? mBox.payloadStart + 6 : mBox.payloadStart + 8;
        if (childrenStart >= mBox.end) return;

        walkIsoBoxes(bytes, view, childrenStart, mBox.end, (infe) => {
          if (infe.type !== "infe" || infe.payloadStart + 12 > infe.end) return;
          const ip = infe.payloadStart;
          const infeVer = bytes[ip];
          let itemId = -1;
          let itemType = "";
          let restPos = ip;

          if (infeVer === 2 && ip + 12 <= infe.end) {
            itemId = view.getUint16(ip + 4, false);
            itemType = readAscii(bytes, ip + 8, 4);
            restPos = ip + 12;
          } else if (infeVer === 3 && ip + 14 <= infe.end) {
            itemId = view.getUint32(ip + 4, false);
            itemType = readAscii(bytes, ip + 10, 4);
            restPos = ip + 14;
          } else {
            return;
          }

          if (itemType === "Exif" && exifItemId === null) {
            exifItemId = itemId;
          } else if (itemType === "mime" && xmpItemId === null) {
            const nameRes = readNullTerminatedAscii(bytes, restPos, infe.end);
            const contentRes = readNullTerminatedAscii(bytes, nameRes.nextPos, infe.end);
            const lowerContent = contentRes.text.toLowerCase();
            const lowerName = nameRes.text.toLowerCase();
            if (
              lowerContent.includes("application/rdf+xml") ||
              lowerName.includes("application/rdf+xml")
            ) {
              xmpItemId = itemId;
            }
          }
        });
      } else if (mBox.type === "iloc" && mBox.payloadStart + 8 <= mBox.end) {
        const p = mBox.payloadStart;
        const version = bytes[p];
        const offsetSize = (bytes[p + 4] >> 4) & 0x0f;
        const lengthSize = bytes[p + 4] & 0x0f;
        const baseOffsetSize = (bytes[p + 5] >> 4) & 0x0f;
        const indexSize = version === 1 || version === 2 ? bytes[p + 5] & 0x0f : 0;

        let cur = p + 6;
        let itemCount = 0;
        if (version < 2) {
          if (cur + 2 > mBox.end) return;
          itemCount = view.getUint16(cur, false);
          cur += 2;
        } else {
          if (cur + 4 > mBox.end) return;
          itemCount = view.getUint32(cur, false);
          cur += 4;
        }

        for (let i = 0; i < itemCount && cur < mBox.end; i += 1) {
          let itemId = 0;
          if (version < 2) {
            if (cur + 2 > mBox.end) break;
            itemId = view.getUint16(cur, false);
            cur += 2;
          } else {
            if (cur + 4 > mBox.end) break;
            itemId = view.getUint32(cur, false);
            cur += 4;
          }

          let constructionMethod = 0;
          if (version === 1 || version === 2) {
            if (cur + 2 > mBox.end) break;
            constructionMethod = view.getUint16(cur, false) & 0x0f;
            cur += 2;
          }

          if (cur + 2 + baseOffsetSize + 2 > mBox.end) break;
          cur += 2; // data_reference_index
          const baseOffset = readUintBE(bytes, cur, baseOffsetSize);
          cur += baseOffsetSize;
          const extentCount = view.getUint16(cur, false);
          cur += 2;

          const extents: Array<{ offset: number; length: number }> = [];
          for (let e = 0; e < extentCount; e += 1) {
            if ((version === 1 || version === 2) && indexSize > 0) {
              if (cur + indexSize > mBox.end) break;
              cur += indexSize;
            }
            if (cur + offsetSize + lengthSize > mBox.end) break;
            const extentOffset = readUintBE(bytes, cur, offsetSize);
            cur += offsetSize;
            const extentLength = readUintBE(bytes, cur, lengthSize);
            cur += lengthSize;
            extents.push({ offset: baseOffset + extentOffset, length: extentLength });
          }

          if (constructionMethod === 0 || constructionMethod === 1) {
            ilocExtents.set(itemId, { constructionMethod, extents });
          }
        }
      } else if (mBox.type === "idat") {
        idatPayloadStart = mBox.payloadStart;
      } else if (mBox.type === "iprp") {
        let hasEmbeddedIcc = false;
        walkIsoBoxes(bytes, view, mBox.payloadStart, mBox.end, (iprpChild) => {
          if (iprpChild.type !== "ipco") return;
          walkIsoBoxes(bytes, view, iprpChild.payloadStart, iprpChild.end, (prop) => {
            if (prop.type !== "colr") return;
            if (prop.payloadStart + 4 >= prop.end) return;
            const colourType = readAscii(bytes, prop.payloadStart, 4);
            if ((colourType === "prof" || colourType === "rICC") && !hasEmbeddedIcc) {
              packet.iccProfile = copySlice(bytes, prop.payloadStart + 4, prop.end);
              hasEmbeddedIcc = true;
            } else if (
              colourType === "nclx" &&
              !packet.iccProfile &&
              prop.payloadStart + 6 <= prop.end
            ) {
              const colourPrimaries = view.getUint16(prop.payloadStart + 4, false);
              if (colourPrimaries === 12) {
                packet.iccProfile = buildCanonicalDisplayP3IccProfile();
              }
            }
          });
        });
      }
    });
  });

  const readItemBytes = (itemId: number | null): Uint8Array<ArrayBuffer> | null => {
    if (itemId === null) return null;
    const loc = ilocExtents.get(itemId);
    if (!loc || loc.extents.length === 0) return null;
    const baseShift = loc.constructionMethod === 1 ? idatPayloadStart : 0;
    if (loc.constructionMethod === 1 && idatPayloadStart < 0) return null;

    const chunks: Uint8Array[] = [];
    for (const ext of loc.extents) {
      const start = baseShift + ext.offset;
      const end = start + ext.length;
      if (start < 0 || ext.length <= 0 || end > bytes.byteLength) return null;
      chunks.push(bytes.subarray(start, end));
    }
    return concatBytes(chunks);
  };

  const rawExif = readItemBytes(exifItemId);
  if (rawExif && rawExif.byteLength > 4) {
    const dv = new DataView(rawExif.buffer, rawExif.byteOffset, rawExif.byteLength);
    const tiffOffset = dv.getUint32(0, false);
    let pos = 4 + tiffOffset;
    if (pos + 6 <= rawExif.byteLength && startsWithBytes(rawExif, pos, EXIF_HEADER)) {
      pos += 6;
    }
    if (pos + 8 <= rawExif.byteLength) {
      packet.exifTiff = copySlice(rawExif, pos, rawExif.byteLength);
    }
  }

  const rawXmp = readItemBytes(xmpItemId);
  if (rawXmp && rawXmp.byteLength > 0) {
    packet.xmpXml = trimTrailingNulls(rawXmp);
  }

  return packet;
}

function extractFromPng(bytes: Uint8Array, view: DataView): OriginalMetadataPacket {
  const packet = emptyPacket();
  // PNG signature: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.byteLength < 16 ||
    bytes[0] !== 0x89 ||
    bytes[1] !== 0x50 ||
    bytes[2] !== 0x4e ||
    bytes[3] !== 0x47
  ) {
    return packet;
  }

  let pos = 8;
  while (pos + 12 <= bytes.byteLength) {
    const len = view.getUint32(pos, false);
    const type = readAscii(bytes, pos + 4, 4);
    const dataStart = pos + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > bytes.byteLength) break;

    if (type === "eXIf" && !packet.exifTiff && len >= 8) {
      let start = dataStart;
      if (len >= 14 && startsWithBytes(bytes, dataStart, EXIF_HEADER)) {
        start += 6;
      }
      packet.exifTiff = copySlice(bytes, start, dataEnd);
    } else if (type === "iCCP" && !packet.iccProfile && len > 8) {
      const nameRes = readNullTerminatedAscii(bytes, dataStart, dataEnd);
      if (nameRes.nextPos + 1 < dataEnd) {
        const compressionMethod = bytes[nameRes.nextPos];
        if (compressionMethod === 0) {
          const inflated = inflateZlib(bytes.subarray(nameRes.nextPos + 1, dataEnd));
          if (inflated && inflated.byteLength > 0) {
            packet.iccProfile = inflated;
          }
        }
      }
    } else if (type === "iTXt" && !packet.xmpXml && len > 20) {
      const kw = readNullTerminatedAscii(bytes, dataStart, dataEnd);
      if (kw.text === "XML:com.adobe.xmp" && kw.nextPos + 2 <= dataEnd) {
        const compressionFlag = bytes[kw.nextPos];
        const compressionMethod = bytes[kw.nextPos + 1];
        const lang = readNullTerminatedAscii(bytes, kw.nextPos + 2, dataEnd);
        const trans = readNullTerminatedAscii(bytes, lang.nextPos, dataEnd);
        if (trans.nextPos < dataEnd) {
          if (compressionFlag === 0) {
            packet.xmpXml = trimTrailingNulls(copySlice(bytes, trans.nextPos, dataEnd));
          } else if (compressionFlag === 1 && compressionMethod === 0) {
            const inflated = inflateZlib(bytes.subarray(trans.nextPos, dataEnd));
            if (inflated && inflated.byteLength > 0) {
              packet.xmpXml = trimTrailingNulls(inflated);
            }
          }
        }
      }
    } else if (type === "IEND") {
      break;
    }

    pos = dataEnd + 4; // skip 4-byte CRC
  }
  return packet;
}

function extractFromWebp(bytes: Uint8Array, view: DataView): OriginalMetadataPacket {
  const packet = emptyPacket();
  if (
    bytes.byteLength < 12 ||
    readAscii(bytes, 0, 4) !== "RIFF" ||
    readAscii(bytes, 8, 4) !== "WEBP"
  ) {
    return packet;
  }

  let pos = 12;
  while (pos + 8 <= bytes.byteLength) {
    const fourCC = readAscii(bytes, pos, 4);
    const chunkSize = view.getUint32(pos + 4, true);
    const dataStart = pos + 8;
    const dataEnd = dataStart + chunkSize;
    if (dataEnd > bytes.byteLength) break;

    if (fourCC === "EXIF" && !packet.exifTiff && chunkSize >= 8) {
      let start = dataStart;
      if (chunkSize >= 14 && startsWithBytes(bytes, dataStart, EXIF_HEADER)) {
        start += 6;
      }
      packet.exifTiff = copySlice(bytes, start, dataEnd);
    } else if (fourCC === "XMP " && !packet.xmpXml && chunkSize > 0) {
      packet.xmpXml = trimTrailingNulls(copySlice(bytes, dataStart, dataEnd));
    } else if (fourCC === "ICCP" && !packet.iccProfile && chunkSize > 0) {
      packet.iccProfile = copySlice(bytes, dataStart, dataEnd);
    }

    pos = dataEnd + (chunkSize % 2);
  }
  return packet;
}

/**
 * Extracts raw binary EXIF TIFF, Adobe XMP XML, ICC color profile, and IPTC 8BIM blocks
 * from JPEG, Canon CR3, TIFF-based RAWs (CR2/DNG/NEF/ARW/ORF/RW2/PEF/SRW), HEIC/HEIF, PNG, and WebP.
 */
export function extractOriginalMetadataPacket(
  bytes: Uint8Array,
  _fileName?: string
): OriginalMetadataPacket {
  if (!bytes || bytes.byteLength < 12) return emptyPacket();

  // 1. JPEG (FF D8)
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    return extractFromJpeg(bytes);
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  // 2. PNG (89 50 4E 47)
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return extractFromPng(bytes, view);
  }

  // 3. WebP (RIFF....WEBP)
  if (readAscii(bytes, 0, 4) === "RIFF" && readAscii(bytes, 8, 4) === "WEBP") {
    return extractFromWebp(bytes, view);
  }

  // 4. ISOBMFF containers: Canon CR3 (`crx `) and HEIC / HEIF (`heic`/`mif1`/...)
  const brands = readFtypBrands(bytes, view);
  if (brands) {
    if (brands.includes("crx ")) {
      return extractFromCr3(bytes, view);
    }
    if (brands.some((b) => HEIF_BRANDS.has(b))) {
      return extractFromHeif(bytes, view);
    }
  }

  // 5. TIFF-based RAWs (`II*\0`, `MM\0*`, `IIRO`, `IIU\0`)
  if (parseTiffHeader(bytes, view, 0, bytes.byteLength, true)) {
    return extractFromTiffRaw(bytes);
  }

  return emptyPacket();
}

// ============================================================================
// EXIF TIFF Normalization for Standards-Compliant JPEG Export
// ============================================================================

const PROTECTED_EXIF_TAGS = new Set<number>([
  0x829a, // ExposureTime
  0x829d, // FNumber
  0x8822, // ExposureProgram
  0x8827, // ISOSpeedRatings
  0x8832, // RecommendedExposureIndex
  0x9000, // ExifVersion
  0x9003, // DateTimeOriginal
  0x9004, // DateTimeDigitized
  0x9010, // OffsetTime
  0x9011, // OffsetTimeOriginal
  0x9012, // OffsetTimeDigitized
  0x9204, // ExposureBiasValue
  0x9207, // MeteringMode
  0x9209, // Flash
  0x920a, // FocalLength
  0x9290, // SubSecTime
  0x9291, // SubSecTimeOriginal
  0x9292, // SubSecTimeDigitized
  0xa001, // ColorSpace
  0xa002, // PixelXDimension
  0xa003, // PixelYDimension
  0xa403, // WhiteBalance
  0xa405, // FocalLengthIn35mmFilm
  0xa431, // BodySerialNumber
  0xa432, // LensSpecification
  0xa433, // LensMake
  0xa434, // LensModel
  0xa435, // LensSerialNumber
]);

const PROTECTED_IFD0_TAGS = new Set<number>([
  0x010e, // ImageDescription
  0x010f, // Make
  0x0110, // Model
  0x0112, // Orientation
  0x0131, // Software
  0x0132, // DateTime
  0x013b, // Artist
  0x8298, // Copyright
]);

/**
 * Normalizes a raw TIFF EXIF block (supporting both `II*\0` and `MM\0*` inputs) for
 * embedding inside a JPEG `APP1 Exif` segment:
 * - Normalizes endianness to little-endian (`II*\0`)
 * - Sets `Orientation = 1` (unless `forceOrientation1 === false`)
 * - Updates `PixelXDimension`/`PixelYDimension` when `outWidth`/`outHeight` are provided
 * - Strips IFD1 (`nextIfdOffset = 0`) so stale camera thumbnails are never preserved
 * - Preserves all Camera, Lens, Exposure, Date/Offset/SubSec, and GPSInfoIFD tags verbatim
 * - Enforces JPEG APP1 64 KB hard limit (`<= 65,525` bytes), dropping `0x927C` MakerNote first
 */
export function normalizeExifTiffForJpegExport(
  tiffBytes: Uint8Array,
  opts: NormalizeExifTiffOptions = {}
): Uint8Array | null {
  if (!tiffBytes || tiffBytes.byteLength < 10) return null;
  const tree = parseTiffTree(tiffBytes, 0, tiffBytes.byteLength, false);
  if (!tree) return null;

  const ifd0Map = new Map<number, RawTiffEntry>();
  for (const e of tree.ifd0) {
    // Strip dangling raw/TIFF geometry tags (including stale pre-crop 0x0100/0x0101, 0x014A, 0x0111, 0x0201/0x0202)
    // and unconditionally drop 0x927C MakerNote (internal offsets break upon re-serialization / MM->II conversion)
    if (isStrippedTiffRawTag(e.tag) || e.tag === 0x927c) continue;
    ifd0Map.set(e.tag, e);
  }

  if (opts.forceOrientation1 !== false) {
    ifd0Map.set(0x0112, makeShortEntry(0x0112, 1));
  }

  if (opts.software && opts.software.trim().length > 0) {
    ifd0Map.set(0x0131, makeAsciiEntry(0x0131, opts.software.trim()));
  }

  const exifMap = new Map<number, RawTiffEntry>();
  for (const e of tree.exifIfd) {
    // Unconditionally delete 0x927C MakerNote so corrupt internal offsets are never written
    if (e.tag === 0x927c) continue;
    exifMap.set(e.tag, e);
  }

  if (opts.colorSpacePolicy === "srgb") {
    exifMap.set(0xa001, makeShortEntry(0xa001, 1));
  } else if (opts.colorSpacePolicy === "displayP3" || opts.colorSpacePolicy === "adobeRgb") {
    exifMap.set(0xa001, makeShortEntry(0xa001, 65535));
  }

  if (
    typeof opts.outWidth === "number" &&
    opts.outWidth > 0 &&
    typeof opts.outHeight === "number" &&
    opts.outHeight > 0
  ) {
    exifMap.set(0xa002, makeLongEntry(0xa002, Math.round(opts.outWidth)));
    exifMap.set(0xa003, makeLongEntry(0xa003, Math.round(opts.outHeight)));
  }

  const gpsEntries = dedupeAndSort(tree.gpsIfd);

  let serialized = serializeTiffIfds(
    Array.from(ifd0Map.values()),
    Array.from(exifMap.values()),
    gpsEntries
  );
  if (!serialized) return null;

  // Enforce 64 KB APP1 ceiling: drop largest non-essential tags while NEVER touching
  // GPS, Camera, Lens, Exposure, or Date/Offset/SubSec tags.
  while (serialized.byteLength > MAX_APP1_TIFF_BYTES) {
    let victim: { map: Map<number, RawTiffEntry>; tag: number; size: number } | null = null;

    for (const [tag, e] of exifMap) {
      if (PROTECTED_EXIF_TAGS.has(tag)) continue;
      if (!victim || e.valueBytes.byteLength > victim.size) {
        victim = { map: exifMap, tag, size: e.valueBytes.byteLength };
      }
    }
    for (const [tag, e] of ifd0Map) {
      if (PROTECTED_IFD0_TAGS.has(tag)) continue;
      if (!victim || e.valueBytes.byteLength > victim.size) {
        victim = { map: ifd0Map, tag, size: e.valueBytes.byteLength };
      }
    }

    if (!victim) break;
    victim.map.delete(victim.tag);
    const next = serializeTiffIfds(
      Array.from(ifd0Map.values()),
      Array.from(exifMap.values()),
      gpsEntries
    );
    if (!next) return null;
    serialized = next;
  }

  return serialized.byteLength <= MAX_APP1_TIFF_BYTES ? serialized : null;
}

// ============================================================================
// JPEG Binary Segment Builder & Lossless Metadata Splicer
// ============================================================================

function buildJpegSegment(
  marker: number,
  prefix: Uint8Array | null,
  payload: Uint8Array
): Uint8Array<ArrayBuffer> {
  const prefixLen = prefix ? prefix.byteLength : 0;
  const segLen = 2 + prefixLen + payload.byteLength;
  const out = allocBytes(2 + segLen);
  out[0] = 0xff;
  out[1] = marker & 0xff;
  out[2] = (segLen >> 8) & 0xff;
  out[3] = segLen & 0xff;
  if (prefix) out.set(prefix, 4);
  out.set(payload, 4 + prefixLen);
  return out;
}

function buildIccApp2Segments(iccProfile: Uint8Array): Uint8Array<ArrayBuffer>[] {
  if (iccProfile.byteLength === 0) return [];
  const totalChunks = Math.ceil(iccProfile.byteLength / MAX_APP2_ICC_CHUNK_BYTES);
  if (totalChunks > 255) return [];

  const segments: Uint8Array<ArrayBuffer>[] = [];
  for (let i = 0; i < totalChunks; i += 1) {
    const start = i * MAX_APP2_ICC_CHUNK_BYTES;
    const end = Math.min(iccProfile.byteLength, start + MAX_APP2_ICC_CHUNK_BYTES);
    const chunk = iccProfile.subarray(start, end);
    const header = allocBytes(ICC_PREFIX.byteLength + 2);
    header.set(ICC_PREFIX, 0);
    header[ICC_PREFIX.byteLength] = i + 1;
    header[ICC_PREFIX.byteLength + 1] = totalChunks;
    segments.push(buildJpegSegment(0xe2, header, chunk));
  }
  return segments;
}

async function readBlobBytes(blob: Blob): Promise<Uint8Array> {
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

/**
 * Splices full preserved binary metadata (EXIF TIFF, Adobe XMP, ICC color profile, IPTC 8BIM)
 * into a rendered JPEG `Blob` in canonical order:
 * `SOI` -> `APP0` (if present) -> `APP1 Exif` -> `APP1 XMP` -> `APP2 ICC` -> `APP13 IPTC` -> image segments -> `SOS..EOI`.
 */
export async function splicePreservedMetadataIntoJpegBlob(
  jpegBlob: Blob,
  packet: OriginalMetadataPacket | null,
  opts: SplicePreservedMetadataOptions = {}
): Promise<Blob> {
  if (!jpegBlob || jpegBlob.size < 4) return jpegBlob;

  let bytes: Uint8Array;
  try {
    bytes = await readBlobBytes(jpegBlob);
  } catch {
    return jpegBlob;
  }

  if (bytes.byteLength < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return jpegBlob;
  }

  const colorSpacePolicy: ExportColorSpacePolicy =
    opts.colorSpacePolicy ?? (opts.forceOrientation1 === false ? "preserve_source" : "srgb");

  // 1. Build new APP1 Exif segment (normalized original TIFF or upgraded minimal fallback)
  let exifApp1: Uint8Array<ArrayBuffer> | null = null;
  if (packet?.exifTiff) {
    const normalized = normalizeExifTiffForJpegExport(packet.exifTiff, {
      outWidth: opts.outWidth,
      outHeight: opts.outHeight,
      forceOrientation1: opts.forceOrientation1,
      software: opts.software,
      fallbackPhoto: opts.photo,
      colorSpacePolicy,
    });
    if (normalized) {
      exifApp1 = buildJpegSegment(0xe1, EXIF_HEADER, normalized);
    }
  }
  if (!exifApp1 && opts.photo) {
    const fallbackOri = opts.forceOrientation1 === false ? (opts.fallbackOrientation ?? 1) : 1;
    const fallback = buildMinimalExifApp1(opts.photo, fallbackOri);
    if (fallback) {
      const normalizedFallback = normalizeExifTiffForJpegExport(fallback.subarray(10), {
        outWidth: opts.outWidth,
        outHeight: opts.outHeight,
        forceOrientation1: opts.forceOrientation1,
        software: opts.software,
        fallbackPhoto: opts.photo,
        colorSpacePolicy,
      });
      exifApp1 = normalizedFallback
        ? buildJpegSegment(0xe1, EXIF_HEADER, normalizedFallback)
        : copySlice(fallback, 0, fallback.byteLength);
    }
  }

  // 2. Build APP1 XMP segment
  let xmpApp1: Uint8Array<ArrayBuffer> | null = null;
  if (
    packet?.xmpXml &&
    packet.xmpXml.byteLength > 0 &&
    packet.xmpXml.byteLength <= MAX_APP1_XMP_BYTES
  ) {
    xmpApp1 = buildJpegSegment(0xe1, XMP_PREFIX, packet.xmpXml);
  }

  // 3. Build APP2 ICC_PROFILE segments strictly aligned with pixel colorSpacePolicy
  let iccApp2Segments: Uint8Array<ArrayBuffer>[] = [];
  let stripExistingIcc = false;
  if (colorSpacePolicy === "srgb") {
    iccApp2Segments = buildIccApp2Segments(buildCanonicalSrgbIccProfile());
    stripExistingIcc = true;
  } else if (colorSpacePolicy === "displayP3") {
    iccApp2Segments = buildIccApp2Segments(buildCanonicalDisplayP3IccProfile());
    stripExistingIcc = true;
  } else if (colorSpacePolicy === "adobeRgb") {
    iccApp2Segments = buildIccApp2Segments(buildCanonicalAdobeRgbIccProfile());
    stripExistingIcc = true;
  } else if (packet?.iccProfile && packet.iccProfile.byteLength > 0) {
    // "preserve_source": splice original source ICC verbatim (e.g., unedited passthrough)
    iccApp2Segments = buildIccApp2Segments(packet.iccProfile);
    stripExistingIcc = true;
  }

  // 4. Build APP13 IPTC segment
  let iptcApp13: Uint8Array<ArrayBuffer> | null = null;
  if (
    packet?.iptcBlock &&
    packet.iptcBlock.byteLength > 0 &&
    packet.iptcBlock.byteLength <= MAX_APP13_IPTC_BYTES
  ) {
    iptcApp13 = buildJpegSegment(0xed, IPTC_PREFIX, packet.iptcBlock);
  }

  if (!exifApp1 && !xmpApp1 && iccApp2Segments.length === 0 && !iptcApp13) {
    return jpegBlob;
  }

  // Walk existing JPEG segments between SOI (2) and SOS (FF DA) / EOI (FF D9)
  const app0Segments: Uint8Array<ArrayBuffer>[] = [];
  const keptSegments: Uint8Array<ArrayBuffer>[] = [];
  let tailStart = bytes.byteLength;

  let pos = 2;
  while (pos + 1 < bytes.byteLength) {
    if (bytes[pos] !== 0xff) {
      // Unexpected non-marker byte; keep remainder verbatim
      tailStart = pos;
      break;
    }
    const markerStart = pos;
    while (pos < bytes.byteLength && bytes[pos] === 0xff) pos += 1;
    if (pos >= bytes.byteLength) {
      tailStart = markerStart;
      break;
    }
    const marker = bytes[pos++];

    if (marker === 0xda || marker === 0xd9) {
      tailStart = markerStart;
      break;
    }
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      keptSegments.push(copySlice(bytes, markerStart, pos));
      continue;
    }

    if (pos + 2 > bytes.byteLength) {
      tailStart = markerStart;
      break;
    }
    const segLen = (bytes[pos] << 8) | bytes[pos + 1];
    if (segLen < 2 || pos + segLen > bytes.byteLength) {
      tailStart = markerStart;
      break;
    }

    const payloadStart = pos + 2;
    const segEnd = pos + segLen;

    let strip = false;
    if (marker === 0xe1) {
      if (exifApp1 && startsWithBytes(bytes, payloadStart, EXIF_HEADER)) {
        strip = true;
      } else if (xmpApp1 && startsWithBytes(bytes, payloadStart, XMP_PREFIX)) {
        strip = true;
      }
    } else if (marker === 0xe2) {
      if (stripExistingIcc && startsWithBytes(bytes, payloadStart, ICC_PREFIX)) {
        strip = true;
      }
    } else if (marker === 0xed) {
      if (iptcApp13 && startsWithBytes(bytes, payloadStart, IPTC_PREFIX)) {
        strip = true;
      }
    }

    if (!strip) {
      const segBytes = allocBytes(2 + segLen);
      segBytes[0] = 0xff;
      segBytes[1] = marker;
      segBytes.set(bytes.subarray(pos, segEnd), 2);
      if (marker === 0xe0 && keptSegments.length === 0) {
        app0Segments.push(segBytes);
      } else {
        keptSegments.push(segBytes);
      }
    }

    pos = segEnd;
  }

  const parts: Uint8Array<ArrayBuffer>[] = [new Uint8Array(new ArrayBuffer(2))];
  parts[0][0] = 0xff;
  parts[0][1] = 0xd8;

  for (const s of app0Segments) parts.push(s);
  if (exifApp1) parts.push(exifApp1);
  if (xmpApp1) parts.push(xmpApp1);
  for (const s of iccApp2Segments) parts.push(s);
  if (iptcApp13) parts.push(iptcApp13);
  for (const s of keptSegments) parts.push(s);
  if (tailStart < bytes.byteLength) {
    parts.push(copySlice(bytes, tailStart, bytes.byteLength));
  }

  return new Blob(parts, { type: "image/jpeg" });
}
