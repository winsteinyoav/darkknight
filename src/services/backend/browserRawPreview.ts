import { readJpegExifOrientation } from "./browserCr3Import";

export interface WorldwideRawPreviewResult {
  jpegBytes: Uint8Array;
  orientation: number;
}

export const WORLDWIDE_RAW_PREVIEW_EXTENSIONS = new Set([
  "raf",
  "cr2",
  "arw",
  "nef",
  "dng",
  "orf",
  "rw2",
  "pef",
  "srw",
]);

const RAF_MAGIC = "FUJIFILMCCD-RAW ";
const RAF_HEADER_MIN_BYTES = 92;
const MIN_PREVIEW_JPEG_BYTES = 32;
const MAX_PREVIEW_JPEG_BYTES = 32 * 1024 * 1024;
const MAX_IFD_VISITS = 64;
const MAX_IFD_ENTRIES = 2048;
const MAX_SUBIFDS_PER_IFD = 32;

const TIFF_MAGIC_STANDARD = 42;
const TIFF_MAGIC_ORF_RO = 0x4f52;
const TIFF_MAGIC_ORF_RS = 0x5352;
const TIFF_MAGIC_RW2 = 0x0055;

const TAG_RW2_JPG_FROM_RAW = 0x002e;
const TAG_COMPRESSION = 0x0103;
const TAG_PHOTOMETRIC = 0x0106;
const TAG_STRIP_OFFSETS = 0x0111;
const TAG_ORIENTATION = 0x0112;
const TAG_STRIP_BYTE_COUNTS = 0x0117;
const TAG_SUB_IFDS = 0x014a;
const TAG_JPEG_INTERCHANGE_FORMAT = 0x0201;
const TAG_JPEG_INTERCHANGE_LENGTH = 0x0202;

const PHOTOMETRIC_CFA = 32803;
const PHOTOMETRIC_LINEAR_RAW = 34892;

function getExtensionLower(fileName: string): string {
  const dot = fileName.lastIndexOf(".");
  if (dot < 0 || dot === fileName.length - 1) return "";
  return fileName.slice(dot + 1).toLowerCase();
}

function readU16(bytes: Uint8Array, off: number, le: boolean): number {
  if (off < 0 || off + 2 > bytes.byteLength) return 0;
  return le
    ? bytes[off] | (bytes[off + 1] << 8)
    : (bytes[off] << 8) | bytes[off + 1];
}

function readU32(bytes: Uint8Array, off: number, le: boolean): number {
  if (off < 0 || off + 4 > bytes.byteLength) return 0;
  return le
    ? (bytes[off] |
        (bytes[off + 1] << 8) |
        (bytes[off + 2] << 16) |
        (bytes[off + 3] << 24)) >>>
        0
    : ((bytes[off] << 24) |
        (bytes[off + 1] << 16) |
        (bytes[off + 2] << 8) |
        bytes[off + 3]) >>>
        0;
}

function readInlineScalar(
  bytes: Uint8Array,
  valOff: number,
  type: number,
  le: boolean
): number | null {
  if (type === 3) return readU16(bytes, valOff, le);
  if (type === 4 || type === 13) return readU32(bytes, valOff, le);
  return null;
}

function matchesAsciiAt(bytes: Uint8Array, off: number, expected: string): boolean {
  if (off < 0 || off + expected.length > bytes.byteLength) return false;
  for (let i = 0; i < expected.length; i++) {
    if (bytes[off + i] !== expected.charCodeAt(i)) return false;
  }
  return true;
}

function isValidSpan(offset: number, length: number, totalLen: number): boolean {
  return (
    offset >= 0 &&
    length >= MIN_PREVIEW_JPEG_BYTES &&
    length <= MAX_PREVIEW_JPEG_BYTES &&
    offset + length <= totalLen
  );
}

function hasJpegSoi(bytes: Uint8Array, offset: number, length: number): boolean {
  return (
    length >= 3 &&
    offset + 3 <= bytes.byteLength &&
    bytes[offset] === 0xff &&
    bytes[offset + 1] === 0xd8 &&
    bytes[offset + 2] === 0xff
  );
}

function isLosslessJpegSof(bytes: Uint8Array, start: number, end: number): boolean {
  let pos = start + 2;
  while (pos + 1 < end) {
    if (bytes[pos] !== 0xff) {
      pos++;
      continue;
    }
    while (pos < end && bytes[pos] === 0xff) pos++;
    if (pos >= end) break;
    const marker = bytes[pos++];
    if (marker === 0xd9 || marker === 0xda) break;
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      continue;
    }
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) return false;
    if (marker === 0xc3 || marker === 0xc7 || marker === 0xcb || marker === 0xcf) {
      return true;
    }
    if (pos + 2 > end) break;
    const segLen = (bytes[pos] << 8) | bytes[pos + 1];
    if (segLen < 2 || pos + segLen > end) break;
    pos += segLen;
  }
  return false;
}

function extractRafPreview(bytes: Uint8Array): WorldwideRawPreviewResult | null {
  if (bytes.byteLength < RAF_HEADER_MIN_BYTES || !matchesAsciiAt(bytes, 0, RAF_MAGIC)) {
    return null;
  }
  const jpegOffset = readU32(bytes, 84, false);
  const jpegLength = readU32(bytes, 88, false);
  if (
    jpegOffset < RAF_HEADER_MIN_BYTES ||
    !isValidSpan(jpegOffset, jpegLength, bytes.byteLength) ||
    !hasJpegSoi(bytes, jpegOffset, jpegLength) ||
    isLosslessJpegSof(bytes, jpegOffset, jpegOffset + jpegLength)
  ) {
    return null;
  }
  const jpegBytes = bytes.slice(jpegOffset, jpegOffset + jpegLength);
  const orientation = readJpegExifOrientation(jpegBytes) ?? 1;
  return { jpegBytes, orientation };
}

interface JpegCandidate {
  offset: number;
  length: number;
}

function extractTiffRawPreview(bytes: Uint8Array): WorldwideRawPreviewResult | null {
  const totalLen = bytes.byteLength;
  if (totalLen < 16) return null;

  const b0 = bytes[0];
  const b1 = bytes[1];
  const le =
    b0 === 0x49 && b1 === 0x49 ? true : b0 === 0x4d && b1 === 0x4d ? false : null;
  if (le === null) return null;

  const magic = readU16(bytes, 2, le);
  const isRw2 = le && magic === TIFF_MAGIC_RW2;
  const validMagic =
    magic === TIFF_MAGIC_STANDARD ||
    (le &&
      (magic === TIFF_MAGIC_ORF_RO ||
        magic === TIFF_MAGIC_ORF_RS ||
        magic === TIFF_MAGIC_RW2));
  if (!validMagic) return null;

  const ifd0Offset = readU32(bytes, 4, le);
  if (ifd0Offset < 8 || ifd0Offset >= totalLen) return null;

  const queue: Array<{ offset: number; isIfd0: boolean }> = [
    { offset: ifd0Offset, isIfd0: true },
  ];
  const visited = new Set<number>();
  const candidates: JpegCandidate[] = [];
  let ifd0Orientation: number | null = null;

  while (queue.length > 0 && visited.size < MAX_IFD_VISITS) {
    const item = queue.shift();
    if (!item) break;
    const { offset, isIfd0 } = item;
    if (visited.has(offset) || offset < 8 || offset + 2 > totalLen) continue;
    visited.add(offset);

    const entryCount = readU16(bytes, offset, le);
    if (entryCount === 0 || entryCount > MAX_IFD_ENTRIES) continue;
    const entriesEnd = offset + 2 + entryCount * 12;
    if (entriesEnd > totalLen) continue;

    let compression: number | null = null;
    let photometric: number | null = null;
    let jpegOffset: number | null = null;
    let jpegLength: number | null = null;
    let stripOffset: number | null = null;
    let stripLength: number | null = null;

    for (let i = 0; i < entryCount; i++) {
      const entryOff = offset + 2 + i * 12;
      const tag = readU16(bytes, entryOff, le);
      const type = readU16(bytes, entryOff + 2, le);
      const count = readU32(bytes, entryOff + 4, le);
      const valOff = entryOff + 8;
      if (count === 0) continue;

      switch (tag) {
        case TAG_ORIENTATION: {
          if (isIfd0) {
            const val = readInlineScalar(bytes, valOff, type, le);
            if (val !== null && val >= 1 && val <= 8) ifd0Orientation = val;
          }
          break;
        }
        case TAG_COMPRESSION: {
          compression = readInlineScalar(bytes, valOff, type, le);
          break;
        }
        case TAG_PHOTOMETRIC: {
          photometric = readInlineScalar(bytes, valOff, type, le);
          break;
        }
        case TAG_JPEG_INTERCHANGE_FORMAT: {
          if (count === 1) {
            jpegOffset = readInlineScalar(bytes, valOff, type, le);
          } else if (type === 4 || type === 13) {
            const ptr = readU32(bytes, valOff, le);
            if (ptr >= 8 && ptr + 4 <= totalLen) jpegOffset = readU32(bytes, ptr, le);
          }
          break;
        }
        case TAG_JPEG_INTERCHANGE_LENGTH: {
          if (count === 1) {
            jpegLength = readInlineScalar(bytes, valOff, type, le);
          } else if (type === 4) {
            const ptr = readU32(bytes, valOff, le);
            if (ptr >= 8 && ptr + 4 <= totalLen) jpegLength = readU32(bytes, ptr, le);
          }
          break;
        }
        case TAG_STRIP_OFFSETS: {
          if (count === 1) stripOffset = readInlineScalar(bytes, valOff, type, le);
          break;
        }
        case TAG_STRIP_BYTE_COUNTS: {
          if (count === 1) stripLength = readInlineScalar(bytes, valOff, type, le);
          break;
        }
        case TAG_RW2_JPG_FROM_RAW: {
          if (isRw2 && (type === 1 || type === 7)) {
            const off = readU32(bytes, valOff, le);
            if (isValidSpan(off, count, totalLen)) {
              candidates.push({ offset: off, length: count });
            }
          }
          break;
        }
        case TAG_SUB_IFDS: {
          if (type !== 4 && type !== 13) break;
          if (count === 1) {
            const subOff = readU32(bytes, valOff, le);
            if (subOff >= 8 && subOff < totalLen && !visited.has(subOff)) {
              queue.push({ offset: subOff, isIfd0: false });
            }
          } else {
            const arrOff = readU32(bytes, valOff, le);
            const n = Math.min(count, MAX_SUBIFDS_PER_IFD);
            if (arrOff >= 8 && arrOff + n * 4 <= totalLen) {
              for (let k = 0; k < n; k++) {
                const subOff = readU32(bytes, arrOff + k * 4, le);
                if (subOff >= 8 && subOff < totalLen && !visited.has(subOff)) {
                  queue.push({ offset: subOff, isIfd0: false });
                }
              }
            }
          }
          break;
        }
        default:
          break;
      }
    }

    if (
      jpegOffset !== null &&
      jpegLength !== null &&
      isValidSpan(jpegOffset, jpegLength, totalLen)
    ) {
      candidates.push({ offset: jpegOffset, length: jpegLength });
    }
    const stripIsJpeg =
      (compression === 6 || compression === 7) &&
      photometric !== PHOTOMETRIC_CFA &&
      photometric !== PHOTOMETRIC_LINEAR_RAW;
    if (
      stripIsJpeg &&
      stripOffset !== null &&
      stripLength !== null &&
      isValidSpan(stripOffset, stripLength, totalLen)
    ) {
      candidates.push({ offset: stripOffset, length: stripLength });
    }

    if (entriesEnd + 4 <= totalLen) {
      const nextIfd = readU32(bytes, entriesEnd, le);
      if (nextIfd >= 8 && nextIfd < totalLen && !visited.has(nextIfd)) {
        queue.push({ offset: nextIfd, isIfd0: false });
      }
    }
  }

  candidates.sort((a, b) => b.length - a.length || a.offset - b.offset);

  for (const cand of candidates) {
    if (!hasJpegSoi(bytes, cand.offset, cand.length)) continue;
    if (isLosslessJpegSof(bytes, cand.offset, cand.offset + cand.length)) continue;
    const jpegBytes = bytes.slice(cand.offset, cand.offset + cand.length);
    const orientation = ifd0Orientation ?? readJpegExifOrientation(jpegBytes) ?? 1;
    return { jpegBytes, orientation };
  }

  return null;
}

/**
 * Pure-TS O(1) embedded JPEG preview + EXIF orientation (`1..8`) extractor for worldwide
 * non-CR3 camera RAW formats: Fujifilm `.RAF` and TIFF-based RAWs (`.CR2`, `.ARW`, `.NEF`,
 * `.DNG`, `.ORF`, `.RW2`, `.PEF`, `.SRW`). Never throws on corrupt or truncated input.
 */
export function extractWorldwideRawPreviewFromBytes(
  bytes: Uint8Array,
  fileName: string,
  effectiveExt?: string
): WorldwideRawPreviewResult | null {
  if (!bytes || bytes.byteLength < 16) return null;
  const ext = (effectiveExt || getExtensionLower(fileName)).toLowerCase();
  if (!WORLDWIDE_RAW_PREVIEW_EXTENSIONS.has(ext)) return null;
  if (ext === "raf") {
    return extractRafPreview(bytes);
  }
  return extractTiffRawPreview(bytes);
}
