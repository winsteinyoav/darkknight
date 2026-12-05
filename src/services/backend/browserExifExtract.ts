import { parseTiffExifBlock } from "../../engine/cr3Parser";
import type { ExifData } from "../../types/darkknight";

export interface BrowserFileMetadata {
  exif: ExifData;
  capturedAt: string | null;
  orientation: number;
  width: number;
  height: number;
}

function emptyExif(): ExifData {
  return {
    cameraMake: null,
    cameraModel: null,
    lens: null,
    iso: null,
    shutterSpeed: null,
    aperture: null,
    focalLength: null,
  };
}

function emptyMetadata(): BrowserFileMetadata {
  return { exif: emptyExif(), capturedAt: null, orientation: 1, width: 0, height: 0 };
}

function readU16(bytes: Uint8Array, off: number, le: boolean): number {
  if (off < 0 || off + 2 > bytes.byteLength) return 0;
  return le ? bytes[off] | (bytes[off + 1] << 8) : (bytes[off] << 8) | bytes[off + 1];
}

function readU32(bytes: Uint8Array, off: number, le: boolean): number {
  if (off < 0 || off + 4 > bytes.byteLength) return 0;
  return le
    ? (bytes[off] | (bytes[off + 1] << 8) | (bytes[off + 2] << 16) | (bytes[off + 3] << 24)) >>> 0
    : ((bytes[off] << 24) | (bytes[off + 1] << 16) | (bytes[off + 2] << 8) | bytes[off + 3]) >>> 0;
}

/**
 * Extracts EXIF metadata, ISO-8601 `capturedAt`, and orientation from a JPEG's
 * `APP1 Exif\0\0` segment (supporting both little-endian `II` and big-endian `MM`).
 */
export function extractJpegExifMetadata(bytes: Uint8Array): BrowserFileMetadata {
  if (bytes.byteLength < 16 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return emptyMetadata();
  }
  let i = 2;
  while (i + 3 < bytes.byteLength) {
    if (bytes[i] !== 0xff) {
      i += 1;
      continue;
    }
    while (i < bytes.byteLength && bytes[i] === 0xff) i += 1;
    if (i >= bytes.byteLength) break;
    const marker = bytes[i++];
    if (marker === 0xd9 || marker === 0xda) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (i + 2 > bytes.byteLength) break;
    const segLen = readU16(bytes, i, false);
    if (segLen < 2 || i + segLen > bytes.byteLength) break;
    if (marker === 0xe1 && segLen >= 16) {
      const pStart = i + 2;
      const pEnd = i + segLen;
      if (
        bytes[pStart] === 0x45 &&
        bytes[pStart + 1] === 0x78 &&
        bytes[pStart + 2] === 0x69 &&
        bytes[pStart + 3] === 0x66 &&
        bytes[pStart + 4] === 0x00 &&
        bytes[pStart + 5] === 0x00
      ) {
        return parseTiffExifBlock(bytes, pStart + 6, pEnd);
      }
    }
    i += segLen;
  }
  return emptyMetadata();
}

/**
 * Finds the largest full-resolution `(width, height)` across TIFF IFD0 + SubIFDs
 * (critical for Adobe DNG / ProRAW / NEF / ARW where IFD0 holds a 1024px preview
 * and SubIFD holds the 24MP–48MP sensor dimensions).
 */
function findLargestTiffSensorDims(bytes: Uint8Array): { width: number; height: number } | null {
  const totalLen = bytes.byteLength;
  if (totalLen < 16) return null;
  const b0 = bytes[0];
  const b1 = bytes[1];
  const le = b0 === 0x49 && b1 === 0x49 ? true : b0 === 0x4d && b1 === 0x4d ? false : null;
  if (le === null) return null;
  const magic = readU16(bytes, 2, le);
  if (magic !== 42 && !(le && (magic === 0x4f52 || magic === 0x5352 || magic === 0x0055))) {
    return null;
  }
  const ifd0 = readU32(bytes, 4, le);
  if (ifd0 < 8 || ifd0 >= totalLen) return null;

  const queue: number[] = [ifd0];
  const visited = new Set<number>();
  let bestW = 0;
  let bestH = 0;

  while (queue.length > 0 && visited.size < 48) {
    const off = queue.shift()!;
    if (visited.has(off) || off < 8 || off + 2 > totalLen) continue;
    visited.add(off);
    const count = readU16(bytes, off, le);
    if (count === 0 || count > 2048) continue;
    const entriesEnd = off + 2 + count * 12;
    if (entriesEnd > totalLen) continue;

    let ifdW = 0;
    let ifdH = 0;
    let newSubfileType = -1;

    for (let k = 0; k < count; k += 1) {
      const eOff = off + 2 + k * 12;
      const tag = readU16(bytes, eOff, le);
      const type = readU16(bytes, eOff + 2, le);
      const cnt = readU32(bytes, eOff + 4, le);
      const valOff = eOff + 8;
      if (cnt === 0) continue;

      const scalar = type === 3 ? readU16(bytes, valOff, le) : type === 4 || type === 13 ? readU32(bytes, valOff, le) : null;
      if (tag === 0x00fe && scalar !== null) newSubfileType = scalar;
      else if (tag === 0x0100 && scalar !== null) ifdW = scalar;
      else if (tag === 0x0101 && scalar !== null) ifdH = scalar;
      else if (tag === 0x014a && (type === 4 || type === 13)) {
        if (cnt === 1) {
          const sub = readU32(bytes, valOff, le);
          if (sub >= 8 && sub < totalLen && !visited.has(sub)) queue.push(sub);
        } else {
          const arrOff = readU32(bytes, valOff, le);
          const n = Math.min(cnt, 16);
          if (arrOff >= 8 && arrOff + n * 4 <= totalLen) {
            for (let j = 0; j < n; j += 1) {
              const sub = readU32(bytes, arrOff + j * 4, le);
              if (sub >= 8 && sub < totalLen && !visited.has(sub)) queue.push(sub);
            }
          }
        }
      }
    }

    // Prefer full-res SubfileType=0 or largest pixel area up to 65536px
    if (ifdW >= 16 && ifdW <= 65536 && ifdH >= 16 && ifdH <= 65536) {
      const area = ifdW * ifdH;
      const bestArea = bestW * bestH;
      if (area > bestArea && (newSubfileType === 0 || newSubfileType === -1 || bestArea === 0)) {
        bestW = ifdW;
        bestH = ifdH;
      }
    }

    if (entriesEnd + 4 <= totalLen) {
      const next = readU32(bytes, entriesEnd, le);
      if (next >= 8 && next < totalLen && !visited.has(next)) queue.push(next);
    }
  }

  return bestW > 0 && bestH > 0 ? { width: bestW, height: bestH } : null;
}

/**
 * Extracts EXIF metadata, `capturedAt`, orientation, and full sensor dimensions
 * from TIFF-based RAW files (`.DNG`, `.CR2`, `.NEF`, `.ARW`, `.ORF`, `.RW2`, `.PEF`, `.SRW`).
 */
export function extractTiffRawExifMetadata(bytes: Uint8Array): BrowserFileMetadata {
  if (bytes.byteLength < 16) return emptyMetadata();
  const parsed = parseTiffExifBlock(bytes, 0, bytes.byteLength);
  const sensorDims = findLargestTiffSensorDims(bytes);
  if (sensorDims && sensorDims.width * sensorDims.height >= parsed.width * parsed.height) {
    parsed.width = sensorDims.width;
    parsed.height = sensorDims.height;
  }
  return parsed;
}

/**
 * Parses upright `(width, height)` from HEIF/HEIC `ispe` + `irot` boxes and locates
 * any embedded `Exif\0\0` TIFF block inside the container for camera EXIF & `capturedAt`.
 */
export function extractHeifExifMetadata(bytes: Uint8Array): BrowserFileMetadata {
  if (
    bytes.byteLength < 16 ||
    bytes[4] !== 0x66 ||
    bytes[5] !== 0x74 ||
    bytes[6] !== 0x79 ||
    bytes[7] !== 0x70
  ) {
    return emptyMetadata();
  }

  let bestW = 0;
  let bestH = 0;
  let swapWh = false;
  let exifRes: BrowserFileMetadata | null = null;
  const headerScanLimit = Math.min(bytes.byteLength, 512 * 1024);

  for (let i = 8; i + 16 <= headerScanLimit; i += 1) {
    // `ispe` box: [size:4]["ispe":4][ver+flags:4][w:4][h:4]
    if (
      bytes[i] === 0x69 &&
      bytes[i + 1] === 0x73 &&
      bytes[i + 2] === 0x70 &&
      bytes[i + 3] === 0x65
    ) {
      const w = readU32(bytes, i + 8, false);
      const h = readU32(bytes, i + 12, false);
      if (w >= 16 && w <= 65536 && h >= 16 && h <= 65536 && w * h > bestW * bestH) {
        bestW = w;
        bestH = h;
      }
    }
    // `irot` box: [size=9:4]["irot":4][angle_ccw_90_mod_4:1]
    if (
      i >= 4 &&
      bytes[i] === 0x69 &&
      bytes[i + 1] === 0x72 &&
      bytes[i + 2] === 0x6f &&
      bytes[i + 3] === 0x74
    ) {
      const boxSize = readU32(bytes, i - 4, false);
      if (boxSize === 9) {
        const angle = bytes[i + 4] & 0x03;
        if (angle === 1 || angle === 3) swapWh = true;
      }
    }
    // Embedded `Exif\0\0` + TIFF header (`II*\0` or `MM\0*`)
    if (
      !exifRes &&
      bytes[i] === 0x45 &&
      bytes[i + 1] === 0x78 &&
      bytes[i + 2] === 0x69 &&
      bytes[i + 3] === 0x66 &&
      bytes[i + 4] === 0x00 &&
      bytes[i + 5] === 0x00 &&
      i + 16 <= bytes.byteLength
    ) {
      const t = i + 6;
      const isLe = bytes[t] === 0x49 && bytes[t + 1] === 0x49 && bytes[t + 2] === 0x2a && bytes[t + 3] === 0x00;
      const isBe = bytes[t] === 0x4d && bytes[t + 1] === 0x4d && bytes[t + 2] === 0x00 && bytes[t + 3] === 0x2a;
      if (isLe || isBe) {
        const parsed = parseTiffExifBlock(bytes, t, Math.min(bytes.byteLength, t + 131_072));
        if (parsed.exif.cameraModel || parsed.capturedAt || parsed.exif.iso) {
          exifRes = parsed;
        }
      }
    }
  }

  // Some iPhone HEICs place the `Exif\0\0` payload inside `mdat` near the tail of the file
  if (!exifRes && bytes.byteLength > headerScanLimit) {
    const scanStart = Math.max(headerScanLimit - 16, bytes.byteLength - 512 * 1024);
    for (let i = scanStart; i + 16 <= bytes.byteLength; i += 1) {
      if (
        bytes[i] === 0x45 &&
        bytes[i + 1] === 0x78 &&
        bytes[i + 2] === 0x69 &&
        bytes[i + 3] === 0x66 &&
        bytes[i + 4] === 0x00 &&
        bytes[i + 5] === 0x00
      ) {
        const t = i + 6;
        const isLe = bytes[t] === 0x49 && bytes[t + 1] === 0x49 && bytes[t + 2] === 0x2a && bytes[t + 3] === 0x00;
        const isBe = bytes[t] === 0x4d && bytes[t + 1] === 0x4d && bytes[t + 2] === 0x00 && bytes[t + 3] === 0x2a;
        if (isLe || isBe) {
          const parsed = parseTiffExifBlock(bytes, t, Math.min(bytes.byteLength, t + 131_072));
          if (parsed.exif.cameraModel || parsed.capturedAt || parsed.exif.iso) {
            exifRes = parsed;
            break;
          }
        }
      }
    }
  }

  const out = exifRes ?? emptyMetadata();
  if (bestW > 0 && bestH > 0) {
    out.width = swapWh ? bestH : bestW;
    out.height = swapWh ? bestW : bestH;
  }
  return out;
}

const TIFF_RAW_EXTS = new Set(["dng", "cr2", "nef", "arw", "orf", "rw2", "pef", "srw"]);

/**
 * Extracts EXIF metadata, ISO-8601 `capturedAt`, orientation, and sensor dimensions
 * for browser-imported JPEG, HEIC/HEIF, and TIFF-based RAW files.
 */
export function extractBrowserFileMetadata(
  bytes: Uint8Array,
  effectiveExt: string
): BrowserFileMetadata {
  if (!bytes || bytes.byteLength < 16) return emptyMetadata();
  if (effectiveExt === "jpg" || effectiveExt === "jpeg") {
    return extractJpegExifMetadata(bytes);
  }
  if (effectiveExt === "heic" || effectiveExt === "heif" || effectiveExt === "hif") {
    return extractHeifExifMetadata(bytes);
  }
  if (TIFF_RAW_EXTS.has(effectiveExt)) {
    return extractTiffRawExifMetadata(bytes);
  }
  return emptyMetadata();
}
