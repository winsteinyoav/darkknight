import type { ExifData } from "../types/photo";
import type {
  Cr3ParseResult,
  ParsedCr3File,
  SyntheticCr3Options,
} from "../types/cr3Types";
import {
  CANON_META_UUID,
  CANON_PREVIEW_UUID,
  buildMinimalJpeg,
  buildSyntheticCr3Buffer,
} from "./cr3SyntheticFixture";

export type { Cr3ParseResult, ParsedCr3File, SyntheticCr3Options };
export { buildMinimalJpeg, buildSyntheticCr3Buffer };

interface IsoBox {
  type: string;
  start: number;
  payloadStart: number;
  end: number;
  uuidOffset: number;
}

function toUint8Array(buffer: ArrayBuffer | Uint8Array): Uint8Array {
  return buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
}

function readAscii(bytes: Uint8Array, start: number, len: number): string {
  const end = Math.min(bytes.length, start + len);
  let out = "";
  for (let i = start; i < end && bytes[i] !== 0; i++) {
    out += String.fromCharCode(bytes[i]);
  }
  return out;
}

function matchesUuid(bytes: Uint8Array, offset: number, uuid: Uint8Array): boolean {
  if (offset < 0 || offset + 16 > bytes.length) return false;
  for (let i = 0; i < 16; i++) if (bytes[offset + i] !== uuid[i]) return false;
  return true;
}

function readBox(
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

function walkBoxes(
  bytes: Uint8Array,
  view: DataView,
  start: number,
  end: number,
  onBox: (box: IsoBox) => void
): void {
  let pos = start;
  while (pos + 8 <= end) {
    const box = readBox(bytes, view, pos, end);
    if (!box || box.end <= pos) break;
    onBox(box);
    pos = box.end;
  }
}

export function isCr3Buffer(buffer: ArrayBuffer | Uint8Array): boolean {
  const bytes = toUint8Array(buffer);
  if (bytes.byteLength < 16) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ftyp = readBox(bytes, view, 0, bytes.byteLength);
  if (!ftyp || ftyp.type !== "ftyp" || ftyp.end - ftyp.payloadStart < 8) {
    return false;
  }
  if (readAscii(bytes, ftyp.payloadStart, 4) === "crx ") return true;
  for (let pos = ftyp.payloadStart + 8; pos + 4 <= ftyp.end; pos += 4) {
    if (readAscii(bytes, pos, 4) === "crx ") return true;
  }
  return false;
}

function formatShutterSpeed(num: number, den: number): string | null {
  if (den <= 0 || num <= 0) return null;
  const seconds = num / den;
  if (seconds >= 1) {
    const rounded = Math.round(seconds);
    return Math.abs(seconds - rounded) < 1e-4
      ? `${rounded}s`
      : `${Number(seconds.toFixed(1))}s`;
  }
  if (num === 1) return `1/${den}`;
  const inv = Math.round(den / num);
  return inv >= 1 ? `1/${inv}` : `${Number(seconds.toFixed(2))}s`;
}

function normalizeExifTzOffset(raw: string): string | null {
  const tz = raw.trim();
  if (!tz) return null;
  if (tz === "Z" || tz === "z") return "Z";
  if (/^[+-]\d{2}:\d{2}$/.test(tz)) return tz;
  const compact = tz.match(/^([+-]\d{2})(\d{2})$/);
  if (compact) return `${compact[1]}:${compact[2]}`;
  return null;
}

function normalizeExifSubSec(raw: string): string | null {
  const cleaned = raw.trim().replace(/^\./, "");
  return /^\d+$/.test(cleaned) ? cleaned.slice(0, 6) : null;
}

function formatExifDate(
  raw: string,
  tzOffset?: string | null,
  subSec?: string | null
): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const match = trimmed.match(
    /^(\d{4})[:\-](\d{2})[:\-](\d{2})[ T](\d{2}):(\d{2}):(\d{2})/
  );
  if (match) {
    let base = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}`;
    const frac = subSec ? normalizeExifSubSec(subSec) : null;
    if (frac) {
      base = `${base}.${frac}`;
    }
    const tz = tzOffset ? normalizeExifTzOffset(tzOffset) : null;
    if (tz) {
      return `${base}${tz}`;
    }
    return base;
  }
  return trimmed;
}

function tiffTypeSize(type: number): number {
  if (type === 1 || type === 2 || type === 6 || type === 7) return 1;
  if (type === 3 || type === 8) return 2;
  if (type === 4 || type === 9 || type === 11) return 4;
  if (type === 5 || type === 10 || type === 12) return 8;
  return 0;
}

type TiffTagVisitor = (
  tag: number,
  readStr: () => string,
  readInt: () => number | null,
  readRat: () => [number, number] | null
) => void;

function parseTiffIfd(
  bytes: Uint8Array,
  view: DataView,
  start: number,
  end: number,
  onTag: TiffTagVisitor
): void {
  if (end - start < 10) return;
  const b0 = bytes[start];
  const b1 = bytes[start + 1];
  const le = b0 === 0x49 && b1 === 0x49 ? true : b0 === 0x4d && b1 === 0x4d ? false : null;
  if (le === null || view.getUint16(start + 2, le) !== 42) return;

  const ifdPos = start + view.getUint32(start + 4, le);
  if (ifdPos < start + 8 || ifdPos + 2 > end) return;
  parseTiffIfdAt(bytes, view, start, end, ifdPos, le, onTag, true);
}

function parseTiffIfdAt(
  bytes: Uint8Array,
  view: DataView,
  start: number,
  end: number,
  ifdPos: number,
  le: boolean,
  onTag: TiffTagVisitor,
  recurseExif: boolean
): void {
  const entryCount = view.getUint16(ifdPos, le);
  for (let i = 0; i < entryCount; i++) {
    const entryPos = ifdPos + 2 + i * 12;
    if (entryPos + 12 > end) break;
    const tag = view.getUint16(entryPos, le);
    const type = view.getUint16(entryPos + 2, le);
    const count = view.getUint32(entryPos + 4, le);
    const unit = tiffTypeSize(type);
    if (unit === 0 || count === 0) continue;
    const totalBytes = count * unit;
    const valPos =
      totalBytes <= 4 ? entryPos + 8 : start + view.getUint32(entryPos + 8, le);
    if (valPos < start || valPos + totalBytes > end) continue;

    if (recurseExif && tag === 0x8769 && (type === 3 || type === 4)) {
      const subIfdOff = type === 3 ? view.getUint16(valPos, le) : view.getUint32(valPos, le);
      const subPos = start + subIfdOff;
      if (subPos >= start + 8 && subPos + 2 <= end && subPos !== ifdPos) {
        parseTiffIfdAt(bytes, view, start, end, subPos, le, onTag, false);
      }
      continue;
    }

    const readStr = () => readAscii(bytes, valPos, totalBytes).trim();
    const readInt = (): number | null => {
      if (type === 3) return view.getUint16(valPos, le);
      if (type === 4) return view.getUint32(valPos, le);
      if (type === 8) return view.getInt16(valPos, le);
      if (type === 9) return view.getInt32(valPos, le);
      return null;
    };
    const readRat = (): [number, number] | null => {
      if (type === 5 && totalBytes >= 8) {
        return [view.getUint32(valPos, le), view.getUint32(valPos + 4, le)];
      }
      if (type === 10 && totalBytes >= 8) {
        return [view.getInt32(valPos, le), view.getInt32(valPos + 4, le)];
      }
      return null;
    };
    onTag(tag, readStr, readInt, readRat);
  }
}

function extractEmbeddedJpeg(
  bytes: Uint8Array,
  start: number,
  end: number
): Uint8Array | null {
  let soi = -1;
  for (let i = start; i + 3 < end; i++) {
    if (
      bytes[i] === 0xff &&
      bytes[i + 1] === 0xd8 &&
      bytes[i + 2] === 0xff &&
      bytes[i + 3] >= 0xc0 &&
      bytes[i + 3] !== 0xff
    ) {
      soi = i;
      break;
    }
  }
  if (soi < 0) return null;

  let pos = soi + 2;
  while (pos + 1 < end) {
    if (bytes[pos] !== 0xff) {
      pos++;
      continue;
    }
    while (pos < end && bytes[pos] === 0xff) pos++;
    if (pos >= end) break;
    const marker = bytes[pos++];
    if (marker === 0xd9) return bytes.slice(soi, pos);
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      continue;
    }
    if (pos + 2 > end) break;
    const segLen = (bytes[pos] << 8) | bytes[pos + 1];
    if (segLen < 2 || pos + segLen > end) break;
    pos += segLen;
    if (marker === 0xda) {
      while (pos + 1 < end) {
        if (bytes[pos] === 0xff) {
          const next = bytes[pos + 1];
          if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) {
            pos += 2;
            continue;
          }
          if (next === 0xff) {
            pos++;
            continue;
          }
          break;
        }
        pos++;
      }
    }
  }

  for (let i = end - 2; i >= soi + 2; i--) {
    if (bytes[i] === 0xff && bytes[i + 1] === 0xd9) {
      return bytes.slice(soi, i + 2);
    }
  }
  return null;
}

function parseJpegDimensions(jpeg: Uint8Array): { width: number; height: number } | null {
  let pos = 2;
  while (pos + 3 < jpeg.length) {
    if (jpeg[pos] !== 0xff) {
      pos++;
      continue;
    }
    while (pos < jpeg.length && jpeg[pos] === 0xff) pos++;
    if (pos >= jpeg.length) break;
    const marker = jpeg[pos++];
    if (marker === 0xd9 || marker === 0xda) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (pos + 2 > jpeg.length) break;
    const segLen = (jpeg[pos] << 8) | jpeg[pos + 1];
    if (segLen < 2 || pos + segLen > jpeg.length) break;
    if ((marker === 0xc0 || marker === 0xc1 || marker === 0xc2) && segLen >= 7) {
      const height = (jpeg[pos + 3] << 8) | jpeg[pos + 4];
      const width = (jpeg[pos + 5] << 8) | jpeg[pos + 6];
      if (width > 0 && height > 0) return { width, height };
    }
    pos += segLen;
  }
  return null;
}

export interface ParsedTiffExifBlock {
  exif: ExifData;
  capturedAt: string | null;
  orientation: number;
  width: number;
  height: number;
}

/**
 * Parses a standard TIFF EXIF block (`II*\0` or `MM\0*`) within `bytes[start..end)`
 * into DarkKnight `ExifData`, ISO-8601 `capturedAt`, EXIF orientation (`1..8`),
 * and optional pixel dimensions (`ImageWidth`/`ImageLength` or `PixelXDimension`/`PixelYDimension`).
 */
export function parseTiffExifBlock(
  bytes: Uint8Array,
  start = 0,
  end = bytes.length
): ParsedTiffExifBlock {
  const limit = Math.min(bytes.length, end);
  const exif = emptyExif();
  let orientation = 1;
  let ifdW = 0;
  let ifdH = 0;
  let exifW = 0;
  let exifH = 0;
  let rawDateOriginal: string | null = null;
  let rawDateDigitized: string | null = null;
  let rawDateTime: string | null = null;
  let tzOffsetOriginal: string | null = null;
  let tzOffsetDigitized: string | null = null;
  let tzOffset: string | null = null;
  let subSecOriginal: string | null = null;
  let subSecDigitized: string | null = null;
  let subSec: string | null = null;
  let fallbackIso: number | null = null;

  if (limit - start >= 10) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    parseTiffIfd(bytes, view, start, limit, (tag, str, int, rat) => {
      if (tag === 0x010f) exif.cameraMake = str() || exif.cameraMake;
      else if (tag === 0x0110) exif.cameraModel = str() || exif.cameraModel;
      else if (tag === 0x0112) {
        const o = int();
        if (o !== null && o >= 1 && o <= 8) orientation = o;
      } else if (tag === 0x0100) {
        const w = int();
        if (w !== null && w > 0) ifdW = w;
      } else if (tag === 0x0101) {
        const h = int();
        if (h !== null && h > 0) ifdH = h;
      } else if (tag === 0x0132) {
        rawDateTime = str() || rawDateTime;
      } else if (tag === 0x829a) {
        const r = rat();
        if (r) exif.shutterSpeed = formatShutterSpeed(r[0], r[1]);
      } else if (tag === 0x829d) {
        const r = rat();
        if (r && r[1] > 0) exif.aperture = Number((r[0] / r[1]).toFixed(1));
      } else if (tag === 0x8827) {
        const v = int();
        if (v !== null && v > 0) exif.iso = v;
      } else if (tag === 0x8832) {
        const v = int();
        if (v !== null && v > 0) fallbackIso = v;
      } else if (tag === 0x9003) {
        rawDateOriginal = str() || rawDateOriginal;
      } else if (tag === 0x9004) {
        rawDateDigitized = str() || rawDateDigitized;
      } else if (tag === 0x9010) {
        tzOffset = normalizeExifTzOffset(str()) ?? tzOffset;
      } else if (tag === 0x9011) {
        tzOffsetOriginal = normalizeExifTzOffset(str()) ?? tzOffsetOriginal;
      } else if (tag === 0x9012) {
        tzOffsetDigitized = normalizeExifTzOffset(str()) ?? tzOffsetDigitized;
      } else if (tag === 0x920a) {
        const r = rat();
        if (r && r[1] > 0) exif.focalLength = Number((r[0] / r[1]).toFixed(1));
      } else if (tag === 0x9290) {
        subSec = normalizeExifSubSec(str()) ?? subSec;
      } else if (tag === 0x9291) {
        subSecOriginal = normalizeExifSubSec(str()) ?? subSecOriginal;
      } else if (tag === 0x9292) {
        subSecDigitized = normalizeExifSubSec(str()) ?? subSecDigitized;
      } else if (tag === 0xa434) {
        exif.lens = str() || exif.lens;
      } else if (tag === 0xa002) {
        const w = int();
        if (w !== null && w > 0) exifW = w;
      } else if (tag === 0xa003) {
        const h = int();
        if (h !== null && h > 0) exifH = h;
      }
    });
  }

  // Pair (width, height) coherently so mismatched IFD0/ExifIFD orientations never mix into a square
  let width = 0;
  let height = 0;
  const ifdArea = ifdW > 0 && ifdH > 0 ? ifdW * ifdH : 0;
  const exifArea = exifW > 0 && exifH > 0 ? exifW * exifH : 0;
  if (exifArea >= ifdArea && exifArea > 0) {
    width = exifW;
    height = exifH;
  } else if (ifdArea > 0) {
    width = ifdW;
    height = ifdH;
  }

  if ((exif.iso === null || exif.iso === 65535) && fallbackIso !== null) exif.iso = fallbackIso;
  const rawDate = rawDateOriginal ?? rawDateDigitized ?? rawDateTime;
  const effectiveTz = tzOffsetOriginal ?? tzOffsetDigitized ?? tzOffset;
  const effectiveSubSec = rawDateOriginal
    ? (subSecOriginal ?? subSec)
    : rawDateDigitized
      ? (subSecDigitized ?? subSecOriginal ?? subSec)
      : (subSec ?? subSecOriginal);
  const capturedAt = rawDate ? formatExifDate(rawDate, effectiveTz, effectiveSubSec) : null;
  return { exif, capturedAt, orientation, width, height };
}

function emptyExif(): ExifData {
  return {
    cameraMake: null, cameraModel: null, lens: null,
    iso: null, shutterSpeed: null, aperture: null, focalLength: null,
  };
}

export function parseCr3Buffer(buffer: ArrayBuffer | Uint8Array): ParsedCr3File {
  const bytes = toUint8Array(buffer);
  const result: ParsedCr3File = {
    isCr3: false, width: 0, height: 0, orientation: 1,
    exif: emptyExif(), capturedAt: null, previewJpeg: null, thumbnailJpeg: null,
  };
  if (!isCr3Buffer(bytes)) return result;

  result.isCr3 = true;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let rawDateOriginal: string | null = null;
  let rawDateDigitized: string | null = null;
  let rawDateTime: string | null = null;
  let tzOffsetOriginal: string | null = null;
  let tzOffsetDigitized: string | null = null;
  let tzOffset: string | null = null;
  let subSecOriginal: string | null = null;
  let subSecDigitized: string | null = null;
  let subSec: string | null = null;
  let fallbackIso: number | null = null;
  let cmt3LensModel: string | null = null;
  let fallbackLensMake: string | null = null;

  const parseMetaChildren = (start: number, end: number) => {
    walkBoxes(bytes, view, start, end, (child) => {
      if (child.type === "CMT1" || child.type === "CMT2") {
        parseTiffIfd(bytes, view, child.payloadStart, child.end, (tag, str, int, rat) => {
          if (tag === 0x010f) result.exif.cameraMake = str() || null;
          else if (tag === 0x0110) result.exif.cameraModel = str() || null;
          else if (tag === 0x0112) {
            const o = int();
            if (o !== null && o >= 1 && o <= 8) result.orientation = o;
          } else if (tag === 0x0132) {
            rawDateTime = str() || rawDateTime;
          } else if (tag === 0x829a) {
            const r = rat();
            if (r) result.exif.shutterSpeed = formatShutterSpeed(r[0], r[1]);
          } else if (tag === 0x829d) {
            const r = rat();
            if (r && r[1] > 0) result.exif.aperture = Number((r[0] / r[1]).toFixed(1));
          } else if (tag === 0x8827) {
            const v = int();
            if (v !== null && v > 0) result.exif.iso = v;
          } else if (tag === 0x8832) {
            const v = int();
            if (v !== null && v > 0) fallbackIso = v;
          } else if (tag === 0x9003) {
            rawDateOriginal = str() || rawDateOriginal;
          } else if (tag === 0x9004) {
            rawDateDigitized = str() || rawDateDigitized;
          } else if (tag === 0x9010) {
            tzOffset = normalizeExifTzOffset(str()) ?? tzOffset;
          } else if (tag === 0x9011) {
            tzOffsetOriginal = normalizeExifTzOffset(str()) ?? tzOffsetOriginal;
          } else if (tag === 0x9012) {
            tzOffsetDigitized = normalizeExifTzOffset(str()) ?? tzOffsetDigitized;
          } else if (tag === 0x920a) {
            const r = rat();
            if (r && r[1] > 0) result.exif.focalLength = Number((r[0] / r[1]).toFixed(1));
          } else if (tag === 0x9290) {
            subSec = normalizeExifSubSec(str()) ?? subSec;
          } else if (tag === 0x9291) {
            subSecOriginal = normalizeExifSubSec(str()) ?? subSecOriginal;
          } else if (tag === 0x9292) {
            subSecDigitized = normalizeExifSubSec(str()) ?? subSecDigitized;
          } else if (tag === 0xa433) {
            fallbackLensMake = str() || fallbackLensMake;
          } else if (tag === 0xa434) {
            result.exif.lens = str() || null;
          } else if (tag === 0xa002) {
            result.width = int() ?? result.width;
          } else if (tag === 0xa003) {
            result.height = int() ?? result.height;
          }
        });
      } else if (child.type === "CMT3") {
        parseTiffIfd(bytes, view, child.payloadStart, child.end, (tag, str) => {
          if (tag === 0x0095) {
            const lens = str();
            if (lens) cmt3LensModel = lens;
          }
        });
      } else if (child.type === "THMB" && !result.thumbnailJpeg) {
        result.thumbnailJpeg = extractEmbeddedJpeg(bytes, child.payloadStart, child.end);
      }
    });
  };

  walkBoxes(bytes, view, 0, bytes.byteLength, (top) => {
    if (top.type === "moov") {
      walkBoxes(bytes, view, top.payloadStart, top.end, (mBox) => {
        if (mBox.type === "uuid" && matchesUuid(bytes, mBox.uuidOffset, CANON_META_UUID)) {
          parseMetaChildren(mBox.payloadStart, mBox.end);
        }
      });
    } else if (
      top.type === "uuid" &&
      matchesUuid(bytes, top.uuidOffset, CANON_PREVIEW_UUID) &&
      !result.previewJpeg
    ) {
      const scanPrvw = (start: number) =>
        walkBoxes(bytes, view, start, top.end, (pBox) => {
          if (pBox.type === "PRVW" && !result.previewJpeg) {
            result.previewJpeg = extractEmbeddedJpeg(bytes, pBox.payloadStart, pBox.end);
          }
        });
      scanPrvw(top.payloadStart);
      if (!result.previewJpeg && top.payloadStart + 8 < top.end) {
        scanPrvw(top.payloadStart + 8);
      }
      if (!result.previewJpeg) {
        result.previewJpeg = extractEmbeddedJpeg(bytes, top.payloadStart, top.end);
      }
    }
  });

  if ((result.exif.iso === null || result.exif.iso === 65535) && fallbackIso !== null) {
    result.exif.iso = fallbackIso;
  }
  if (!result.exif.lens && cmt3LensModel) {
    result.exif.lens = cmt3LensModel;
  }
  if (!result.exif.lens && fallbackLensMake) {
    result.exif.lens = fallbackLensMake;
  }
  const rawDate = rawDateOriginal ?? rawDateDigitized ?? rawDateTime;
  const effectiveTz = tzOffsetOriginal ?? tzOffsetDigitized ?? tzOffset;
  const effectiveSubSec = rawDateOriginal
    ? (subSecOriginal ?? subSec)
    : rawDateDigitized
      ? (subSecDigitized ?? subSecOriginal ?? subSec)
      : (subSec ?? subSecOriginal);
  if (rawDate) {
    result.capturedAt = formatExifDate(rawDate, effectiveTz, effectiveSubSec);
  }
  if (result.width === 0 || result.height === 0) {
    const dims =
      (result.previewJpeg && parseJpegDimensions(result.previewJpeg)) ||
      (result.thumbnailJpeg && parseJpegDimensions(result.thumbnailJpeg));
    if (dims) {
      result.width = result.width || dims.width;
      result.height = result.height || dims.height;
    }
  }
  return result;
}

export interface Cr3FullJpegTrackLocation {
  offset: number;
  size: number;
  width: number;
  height: number;
}

/**
 * Reads `moov -> trak -> mdia -> minf -> stbl` (`stsz` + `co64`/`stco`) from a Canon `.CR3`
 * header (even a 512 KB HTTP Range prefix!) to locate the full-resolution embedded JPEG
 * (typically 6000×4000 / 8192×5464, 2–5 MB) inside `mdat` without downloading or WASM-demosaicing
 * the entire 30–50 MB RAW sensor payload.
 */
export function extractCr3FullJpegTrackLocation(
  buffer: ArrayBuffer | Uint8Array
): Cr3FullJpegTrackLocation | null {
  const bytes = toUint8Array(buffer);
  if (!isCr3Buffer(bytes)) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  let found: Cr3FullJpegTrackLocation | null = null;

  const inspectStbl = (start: number, end: number) => {
    let offset = 0;
    let size = 0;
    let trackW = 0;
    let trackH = 0;
    let looksLikeJpegTrack = false;

    walkBoxes(bytes, view, start, end, (box) => {
      const p = box.payloadStart;
      if (box.type === "stsz" && p + 12 <= box.end) {
        const sampleSize = view.getUint32(p + 4, false);
        const sampleCount = view.getUint32(p + 8, false);
        if (sampleSize > 0) {
          size = sampleSize;
        } else if (sampleCount >= 1 && p + 16 <= box.end) {
          size = view.getUint32(p + 12, false);
        }
      } else if (box.type === "co64" && p + 16 <= box.end) {
        const count = view.getUint32(p + 4, false);
        if (count >= 1) {
          const hi = view.getUint32(p + 8, false);
          const lo = view.getUint32(p + 12, false);
          offset = hi * 0x100000000 + lo;
        }
      } else if (box.type === "stco" && p + 12 <= box.end) {
        const count = view.getUint32(p + 4, false);
        if (count >= 1) {
          offset = view.getUint32(p + 8, false);
        }
      } else if (box.type === "stsd" && p + 16 <= box.end) {
        // First sample entry starts at p + 8 (after 4B version/flags + 4B entry_count)
        const entry = readBox(bytes, view, p + 8, box.end);
        if (entry) {
          const entryType = entry.type.toLowerCase();
          if (entryType === "jpeg" || entryType === "craw") {
            // VisualSampleEntry / Canon CRAW stores width/height at +24/+26 inside payload (entry.start + 32/+34)
            if (entry.start + 36 <= entry.end) {
              trackW = view.getUint16(entry.start + 32, false);
              trackH = view.getUint16(entry.start + 34, false);
            }
            // Canon CRAW JPEG track has no CMP1/RAW codec box; RAW track has CMP1 inside CRAW
            let hasCmp1 = false;
            for (let scan = entry.start + 36; scan + 4 <= entry.end; scan++) {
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
            if (entryType === "jpeg" || !hasCmp1) {
              looksLikeJpegTrack = true;
            }
          }
        }
      }
    });

    if (
      looksLikeJpegTrack &&
      offset > 0 &&
      size >= 50_000 &&
      size <= 80_000_000 &&
      (!found || size > found.size)
    ) {
      found = { offset, size, width: trackW, height: trackH };
    }
  };

  // Walk top-level boxes tolerantly so even if `moov` is slightly truncated at the tail
  // of a Range prefix, `trak[0]` (full-res JPEG, always first inside `moov`) is still extracted!
  let pos = 0;
  while (pos + 8 <= bytes.byteLength) {
    const size32 = view.getUint32(pos, false);
    const type = readAscii(bytes, pos + 4, 4);
    if (type.length < 4) break;
    let headerSize = 8;
    let boxSize: number;
    if (size32 === 1) {
      if (pos + 16 > bytes.byteLength) break;
      boxSize = view.getUint32(pos + 8, false) * 0x100000000 + view.getUint32(pos + 12, false);
      headerSize = 16;
    } else if (size32 === 0) {
      boxSize = bytes.byteLength - pos;
    } else {
      boxSize = size32;
    }
    if (!Number.isFinite(boxSize) || boxSize < headerSize) break;
    const rawEnd = pos + boxSize;
    const clampedEnd = Math.min(bytes.byteLength, rawEnd);
    if (type === "moov") {
      walkBoxes(bytes, view, pos + headerSize, clampedEnd, (mBox) => {
        if (mBox.type !== "trak") return;
        walkBoxes(bytes, view, mBox.payloadStart, mBox.end, (tBox) => {
          if (tBox.type !== "mdia") return;
          walkBoxes(bytes, view, tBox.payloadStart, tBox.end, (dBox) => {
            if (dBox.type !== "minf") return;
            walkBoxes(bytes, view, dBox.payloadStart, dBox.end, (iBox) => {
              if (iBox.type === "stbl") {
                inspectStbl(iBox.payloadStart, iBox.end);
              }
            });
          });
        });
      });
      break;
    }
    if (rawEnd <= pos || rawEnd > bytes.byteLength) break;
    pos = rawEnd;
  }

  return found;
}

export interface Cr3ExtendedMetadata {
  lensMake: string | null;
  exposureBiasEv: number | null;
  gps: {
    latitude: number | null;
    longitude: number | null;
    altitude: number | null;
  } | null;
}

function readGpsDms(
  view: DataView,
  tiffStart: number,
  tiffEnd: number,
  entryPos: number,
  le: boolean
): number | null {
  const type = view.getUint16(entryPos + 2, le);
  const count = view.getUint32(entryPos + 4, le);
  if (type !== 5 || count < 3) return null;
  const valPos = tiffStart + view.getUint32(entryPos + 8, le);
  if (valPos < tiffStart || valPos + 24 > tiffEnd) return null;
  const degN = view.getUint32(valPos, le);
  const degD = view.getUint32(valPos + 4, le);
  const minN = view.getUint32(valPos + 8, le);
  const minD = view.getUint32(valPos + 12, le);
  const secN = view.getUint32(valPos + 16, le);
  const secD = view.getUint32(valPos + 20, le);
  if (degD === 0 || minD === 0 || secD === 0) return null;
  return degN / degD + minN / minD / 60 + secN / secD / 3600;
}

/**
 * Parses Canon CR3 `CMT4` (GPS IFD) plus `CMT2` `0xA433` (`LensMake`) and
 * `0x9204` (`ExposureBiasValue`) without mutating the core `Cr3ParseResult` shape.
 */
export function parseCr3ExtendedMetadata(
  buffer: ArrayBuffer | Uint8Array
): Cr3ExtendedMetadata {
  const bytes = toUint8Array(buffer);
  const out: Cr3ExtendedMetadata = {
    lensMake: null,
    exposureBiasEv: null,
    gps: null,
  };
  if (!isCr3Buffer(bytes)) return out;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  let latRef = "N";
  let lonRef = "E";
  let latVal: number | null = null;
  let lonVal: number | null = null;
  let altRef = 0;
  let altVal: number | null = null;

  walkBoxes(bytes, view, 0, bytes.byteLength, (top) => {
    if (top.type !== "moov") return;
    walkBoxes(bytes, view, top.payloadStart, top.end, (mBox) => {
      if (mBox.type !== "uuid" || !matchesUuid(bytes, mBox.uuidOffset, CANON_META_UUID)) return;
      walkBoxes(bytes, view, mBox.payloadStart, mBox.end, (child) => {
        if (child.type === "CMT2") {
          parseTiffIfd(bytes, view, child.payloadStart, child.end, (tag, str, _int, rat) => {
            if (tag === 0xa433) {
              out.lensMake = str() || out.lensMake;
            } else if (tag === 0x9204) {
              const r = rat();
              if (r && r[1] !== 0) {
                out.exposureBiasEv = Number((r[0] / r[1]).toFixed(2));
              }
            }
          });
        } else if (child.type === "CMT4") {
          const start = child.payloadStart;
          const end = child.end;
          if (end - start < 10) return;
          const le =
            bytes[start] === 0x49 && bytes[start + 1] === 0x49
              ? true
              : bytes[start] === 0x4d && bytes[start + 1] === 0x4d
                ? false
                : null;
          if (le === null || view.getUint16(start + 2, le) !== 42) return;
          const ifdPos = start + view.getUint32(start + 4, le);
          if (ifdPos < start + 8 || ifdPos + 2 > end) return;
          const count = view.getUint16(ifdPos, le);
          for (let i = 0; i < count; i += 1) {
            const entryPos = ifdPos + 2 + i * 12;
            if (entryPos + 12 > end) break;
            const tag = view.getUint16(entryPos, le);
            const type = view.getUint16(entryPos + 2, le);
            const valCount = view.getUint32(entryPos + 4, le);
            const unit = tiffTypeSize(type);
            const total = valCount * unit;
            if (unit === 0 || total === 0) continue;
            const valPos =
              total <= 4 ? entryPos + 8 : start + view.getUint32(entryPos + 8, le);
            if (valPos < start || valPos + total > end) continue;

            if (tag === 0x0001) {
              latRef = readAscii(bytes, valPos, total).trim().toUpperCase() || latRef;
            } else if (tag === 0x0002) {
              latVal = readGpsDms(view, start, end, entryPos, le);
            } else if (tag === 0x0003) {
              lonRef = readAscii(bytes, valPos, total).trim().toUpperCase() || lonRef;
            } else if (tag === 0x0004) {
              lonVal = readGpsDms(view, start, end, entryPos, le);
            } else if (tag === 0x0005 && total >= 1) {
              altRef = bytes[valPos];
            } else if (tag === 0x0006 && type === 5 && total >= 8) {
              const num = view.getUint32(valPos, le);
              const den = view.getUint32(valPos + 4, le);
              if (den > 0) altVal = num / den;
            }
          }
        }
      });
    });
  });

  if (latVal !== null || lonVal !== null || altVal !== null) {
    out.gps = {
      latitude: latVal !== null ? (latRef === "S" ? -latVal : latVal) : null,
      longitude: lonVal !== null ? (lonRef === "W" ? -lonVal : lonVal) : null,
      altitude: altVal !== null ? (altRef === 1 ? -altVal : altVal) : null,
    };
  }
  return out;
}
