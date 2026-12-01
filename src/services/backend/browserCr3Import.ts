import { ExifData } from "../../types/darkknight";

export {
  MAX_IMPORTED_MEDIA_RAM_ENTRIES,
  createImportedMediaLru,
  deleteImportedMediaFromIdb,
  getImportedMediaCacheStats,
  loadAllImportedMediaFromIdb,
  loadImportedMediaByIdFromIdb,
  resetImportedMediaCacheTelemetry,
  saveImportedMediaToIdb,
  setActiveImportedMediaRamCounter,
  type ImportedMediaCacheStats,
  type ImportedMediaEntry,
  type ImportedMediaLruStore,
} from "./browserIdbCache";

export interface BrowserCr3ParseResult {
  isCr3: boolean;
  width: number;
  height: number;
  orientation?: number;
  exif: ExifData;
  capturedAt: string | null;
  previewJpeg: Uint8Array | null;
  thumbnailJpeg: Uint8Array | null;
}

export type Cr3BufferParserFn = (
  buffer: ArrayBuffer | Uint8Array
) => BrowserCr3ParseResult;

let registeredCr3Parser: Cr3BufferParserFn | null = null;

/**
 * Registers the full `parseCr3Buffer()` engine with zero edits to browser importer call sites.
 */
export function registerCr3Parser(parser: Cr3BufferParserFn | null): void {
  registeredCr3Parser = parser;
}

// Canon ISOBMFF UUIDs (Section 3.2)
const CANON_META_UUID = "85c0b687820f11e08111f4ce462b6a48";
const CANON_PRVW_UUID = "eaf42b5e1c984b88b9fbb7dc406e4d16";

function bytesToAscii(bytes: Uint8Array, start: number, len: number): string {
  const end = Math.min(bytes.length, start + len);
  let out = "";
  for (let i = start; i < end; i++) {
    const ch = bytes[i];
    if (ch === 0) break;
    out += String.fromCharCode(ch);
  }
  return out;
}

function bytesToHex(bytes: Uint8Array, start: number, len: number): string {
  const end = Math.min(bytes.length, start + len);
  let out = "";
  for (let i = start; i < end; i++) out += bytes[i].toString(16).padStart(2, "0");
  return out;
}

function readU16(bytes: Uint8Array, off: number, le: boolean): number {
  if (off < 0 || off + 2 > bytes.length) return 0;
  return le ? bytes[off] | (bytes[off + 1] << 8) : (bytes[off] << 8) | bytes[off + 1];
}

function readU32(bytes: Uint8Array, off: number, le: boolean): number {
  if (off < 0 || off + 4 > bytes.length) return 0;
  return le
    ? (bytes[off] | (bytes[off + 1] << 8) | (bytes[off + 2] << 16) | (bytes[off + 3] << 24)) >>> 0
    : ((bytes[off] << 24) | (bytes[off + 1] << 16) | (bytes[off + 2] << 8) | bytes[off + 3]) >>> 0;
}

interface IsoBox {
  type: string;
  start: number;
  payloadStart: number;
  end: number;
}

function walkIsoBoxes(bytes: Uint8Array, start: number, end: number): IsoBox[] {
  const boxes: IsoBox[] = [];
  let offset = start;
  const limit = Math.min(bytes.length, end);

  while (offset + 8 <= limit) {
    const rawSize = readU32(bytes, offset, false);
    const type = bytesToAscii(bytes, offset + 4, 4);
    let headerSize = 8;
    let boxSize = rawSize;

    if (rawSize === 1) {
      if (offset + 16 > limit) break;
      boxSize = readU32(bytes, offset + 8, false) * 4294967296 + readU32(bytes, offset + 12, false);
      headerSize = 16;
    } else if (rawSize === 0) {
      boxSize = limit - offset;
    }

    if (boxSize < headerSize || offset + boxSize > limit) break;
    boxes.push({ type, start: offset, payloadStart: offset + headerSize, end: offset + boxSize });
    offset += boxSize;
  }

  return boxes;
}

function formatShutterSpeed(num: number, den: number): string | null {
  if (den <= 0 || num <= 0) return null;
  if (num < den) {
    const inv = Math.round(den / num);
    return inv > 1 ? `1/${inv}` : `${+(num / den).toFixed(2)}s`;
  }
  const sec = num / den;
  return Number.isInteger(sec) ? `${sec}s` : `${+sec.toFixed(2)}s`;
}

function exifDateToIso(raw: string): string | null {
  const m = /^(\d{4}):(\d{2}):(\d{2})\s+(\d{2}):(\d{2}):(\d{2})/.exec(raw.trim());
  return m ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}.000Z` : null;
}

interface TiffParseTarget {
  exif: ExifData;
  capturedAt: string | null;
  width: number;
  height: number;
  orientation: number;
}

function parseTiffIfd(
  bytes: Uint8Array,
  tiffStart: number,
  tiffEnd: number,
  ifdRelOffset: number,
  le: boolean,
  target: TiffParseTarget
): void {
  const ifdAbs = tiffStart + ifdRelOffset;
  if (ifdAbs + 2 > tiffEnd) return;
  const count = readU16(bytes, ifdAbs, le);
  let cursor = ifdAbs + 2;

  for (let i = 0; i < count; i++) {
    if (cursor + 12 > tiffEnd) break;
    const tag = readU16(bytes, cursor, le);
    const type = readU16(bytes, cursor + 2, le);
    const numValues = readU32(bytes, cursor + 4, le);
    const valFieldOff = cursor + 8;
    cursor += 12;

    const unitSize =
      type === 1 || type === 2 || type === 7 ? 1
        : type === 3 ? 2
          : type === 4 || type === 9 ? 4
            : type === 5 || type === 10 ? 8 : 0;
    if (unitSize === 0 || numValues === 0) continue;

    const totalBytes = unitSize * numValues;
    const dataOff = totalBytes <= 4 ? valFieldOff : tiffStart + readU32(bytes, valFieldOff, le);
    if (dataOff < tiffStart || dataOff + totalBytes > tiffEnd) continue;

    const readAscii = () => bytesToAscii(bytes, dataOff, totalBytes).trim();
    const readInt = () => (type === 3 ? readU16(bytes, dataOff, le) : readU32(bytes, dataOff, le));
    const readRat = (): [number, number] => [readU32(bytes, dataOff, le), readU32(bytes, dataOff + 4, le)];

    switch (tag) {
      case 0x010f: { const s = readAscii(); if (s) target.exif.cameraMake = s; break; }
      case 0x0110: { const s = readAscii(); if (s) target.exif.cameraModel = s; break; }
      case 0x0112: { const v = readInt(); if (v >= 1 && v <= 8) target.orientation = v; break; }
      case 0x0132: { const iso = exifDateToIso(readAscii()); if (iso && !target.capturedAt) target.capturedAt = iso; break; }
      case 0x829a: { const ss = formatShutterSpeed(...readRat()); if (ss) target.exif.shutterSpeed = ss; break; }
      case 0x829d: { const [n, d] = readRat(); if (d > 0) target.exif.aperture = Math.round((n / d) * 10) / 10; break; }
      case 0x8827: { const v = readInt(); if (v > 0) target.exif.iso = v; break; }
      case 0x9003: { const iso = exifDateToIso(readAscii()); if (iso) target.capturedAt = iso; break; }
      case 0x920a: { const [n, d] = readRat(); if (d > 0) target.exif.focalLength = Math.round((n / d) * 10) / 10; break; }
      case 0xa434: { const s = readAscii(); if (s) target.exif.lens = s; break; }
      case 0xa002: { const w = readInt(); if (w > 0) target.width = w; break; }
      case 0xa003: { const h = readInt(); if (h > 0) target.height = h; break; }
      case 0x8769: {
        const subOff = readInt();
        if (subOff > 0 && tiffStart + subOff < tiffEnd) {
          parseTiffIfd(bytes, tiffStart, tiffEnd, subOff, le, target);
        }
        break;
      }
    }
  }
}

function parseTiffBlock(
  bytes: Uint8Array,
  start: number,
  end: number,
  target: TiffParseTarget
): void {
  if (end - start < 8) return;
  const b0 = bytes[start], b1 = bytes[start + 1];
  const le = b0 === 0x49 && b1 === 0x49 ? true : b0 === 0x4d && b1 === 0x4d ? false : null;
  if (le === null || readU16(bytes, start + 2, le) !== 42) return;
  const ifd0 = readU32(bytes, start + 4, le);
  if (ifd0 < 8 || start + ifd0 >= end) return;
  parseTiffIfd(bytes, start, end, ifd0, le, target);
}

/**
 * Marker-aware segment-walking JPEG extractor. Scans `[start, end)` for all
 * complete valid JPEG streams (`FF D8 FF [C0..FE] ... FF D9`) and returns the
 * largest one so multi-MB RAW files never extract corrupt trailing sensor bytes.
 */
export function extractEmbeddedJpeg(
  bytes: Uint8Array,
  start = 0,
  end = bytes.length
): Uint8Array | null {
  const limit = Math.min(bytes.length, end);
  let bestStart = -1;
  let bestEnd = -1;

  for (let i = Math.max(0, start); i + 3 < limit; i++) {
    if (
      bytes[i] !== 0xff ||
      bytes[i + 1] !== 0xd8 ||
      bytes[i + 2] !== 0xff ||
      bytes[i + 3] < 0xc0 ||
      bytes[i + 3] === 0xff
    ) {
      continue;
    }

    let pos = i + 2;
    let foundEnd = -1;
    while (pos + 1 < limit) {
      if (bytes[pos] !== 0xff) break;
      while (pos < limit && bytes[pos] === 0xff) pos++;
      if (pos >= limit) break;
      const marker = bytes[pos++];
      if (marker === 0xd9) {
        foundEnd = pos;
        break;
      }
      if (marker === 0x00) break;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
      if (pos + 2 > limit) break;
      const segLen = (bytes[pos] << 8) | bytes[pos + 1];
      if (segLen < 2 || pos + segLen > limit) break;
      pos += segLen;
      if (marker === 0xda) {
        while (pos + 1 < limit) {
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

    if (foundEnd > i + 2) {
      if (foundEnd - i > bestEnd - bestStart) {
        bestStart = i;
        bestEnd = foundEnd;
      }
      i = foundEnd - 1;
    }
  }

  return bestEnd > bestStart ? bytes.slice(bestStart, bestEnd) : null;
}

/** Extracts natural image dimensions from JPEG (SOF0/SOF2), PNG (IHDR), or WebP headers. */
export function sniffImageDimensions(
  bytes: Uint8Array
): { width: number; height: number } | null {
  if (bytes.length < 16) return null;

  // PNG: 89 50 4E 47 + IHDR
  if (
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes.length >= 24
  ) {
    const width = readU32(bytes, 16, false);
    const height = readU32(bytes, 20, false);
    if (width > 0 && height > 0) return { width, height };
  }

  // JPEG: FF D8 ... SOF0 (C0) / SOF1 (C1) / SOF2 (C2)
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    let i = 2;
    while (i + 9 < bytes.length) {
      if (bytes[i] !== 0xff) { i++; continue; }
      while (i < bytes.length && bytes[i] === 0xff) i++;
      if (i >= bytes.length) break;
      const marker = bytes[i++];
      if (marker === 0xd9 || marker === 0xda) break;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
      if (i + 2 > bytes.length) break;
      const segLen = readU16(bytes, i, false);
      if (segLen < 2 || i + segLen > bytes.length) break;
      if ((marker === 0xc0 || marker === 0xc1 || marker === 0xc2) && segLen >= 7) {
        const height = readU16(bytes, i + 3, false);
        const width = readU16(bytes, i + 5, false);
        if (width > 0 && height > 0) return { width, height };
      }
      i += segLen;
    }
  }

  // WebP: RIFF....WEBP
  if (bytesToAscii(bytes, 0, 4) === "RIFF" && bytesToAscii(bytes, 8, 4) === "WEBP" && bytes.length >= 30) {
    const chunk = bytesToAscii(bytes, 12, 4);
    if (chunk === "VP8X") {
      const w = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
      const h = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
      if (w > 0 && h > 0) return { width: w, height: h };
    } else if (chunk === "VP8 ") {
      const w = readU16(bytes, 26, true) & 0x3fff;
      const h = readU16(bytes, 28, true) & 0x3fff;
      if (w > 0 && h > 0) return { width: w, height: h };
    } else if (chunk === "VP8L" && bytes.length >= 25) {
      const b0 = bytes[21], b1 = bytes[22], b2 = bytes[23], b3 = bytes[24];
      const w = 1 + (b0 | ((b1 & 0x3f) << 8));
      const h = 1 + (((b1 & 0xc0) >> 6) | (b2 << 2) | ((b3 & 0x0f) << 10));
      if (w > 0 && h > 0) return { width: w, height: h };
    }
  }

  return null;
}

/**
 * Reads EXIF IFD0 Orientation (`0x0112`, values `1..8`) from a JPEG APP1 (`Exif\0\0`) segment.
 * Returns `null` when the JPEG carries no APP1 EXIF orientation tag.
 */
export function readJpegExifOrientation(bytes: Uint8Array): number | null {
  if (bytes.length < 12 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let i = 2;
  while (i + 3 < bytes.length) {
    if (bytes[i] !== 0xff) { i++; continue; }
    while (i < bytes.length && bytes[i] === 0xff) i++;
    if (i >= bytes.length) break;
    const marker = bytes[i++];
    if (marker === 0xd9 || marker === 0xda) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (i + 2 > bytes.length) break;
    const segLen = readU16(bytes, i, false);
    if (segLen < 2 || i + segLen > bytes.length) break;
    if (marker === 0xe1 && segLen >= 16) {
      const pStart = i + 2;
      const pEnd = i + segLen;
      if (
        bytes[pStart] === 0x45 && bytes[pStart + 1] === 0x78 &&
        bytes[pStart + 2] === 0x69 && bytes[pStart + 3] === 0x66 &&
        bytes[pStart + 4] === 0x00 && bytes[pStart + 5] === 0x00
      ) {
        const tStart = pStart + 6;
        if (pEnd - tStart >= 8) {
          const b0 = bytes[tStart], b1 = bytes[tStart + 1];
          const le = b0 === 0x49 && b1 === 0x49 ? true : b0 === 0x4d && b1 === 0x4d ? false : null;
          if (le !== null && readU16(bytes, tStart + 2, le) === 42) {
            const ifd0 = readU32(bytes, tStart + 4, le);
            const ifdAbs = tStart + ifd0;
            if (ifd0 >= 8 && ifdAbs + 2 <= pEnd) {
              const count = readU16(bytes, ifdAbs, le);
              for (let k = 0; k < count; k++) {
                const off = ifdAbs + 2 + k * 12;
                if (off + 12 > pEnd) break;
                if (readU16(bytes, off, le) === 0x0112) {
                  const type = readU16(bytes, off + 2, le);
                  const num = readU32(bytes, off + 4, le);
                  if (num >= 1) {
                    const val = type === 3 ? readU16(bytes, off + 8, le) : type === 4 ? readU32(bytes, off + 8, le) : 0;
                    if (val >= 1 && val <= 8) return val;
                  }
                }
              }
            }
          }
        }
      }
    }
    i += segLen;
  }
  return null;
}

/**
 * Returns `true` when the JPEG carries a non-identity EXIF APP1 orientation (`2..8`)
 * that modern browsers automatically apply on decode.
 */
export function jpegHasExifOrientation(bytes: Uint8Array): boolean {
  const orientation = readJpegExifOrientation(bytes);
  return orientation !== null && orientation >= 2 && orientation <= 8;
}

/**
 * Returns `true` when manual canvas orientation transform should be applied for an embedded
 * CR3 JPEG preview (only when `cr3Orientation` is `2..8` and the JPEG does not already
 * carry a non-1 EXIF APP1 orientation tag).
 */
export function shouldApplyManualOrientation(
  jpegBytes: Uint8Array | null | undefined,
  cr3Orientation?: number
): boolean {
  if (
    typeof cr3Orientation !== "number" ||
    !Number.isInteger(cr3Orientation) ||
    cr3Orientation < 2 ||
    cr3Orientation > 8
  ) {
    return false;
  }
  if (!jpegBytes || jpegBytes.length === 0) return true;
  return !jpegHasExifOrientation(jpegBytes);
}

/**
 * Pure-TS CR3 ISOBMFF fallback parser. Extracts Canon `CMT1`/`CMT2` EXIF and
 * embedded `PRVW`/`THMB` JPEG previews cleanly without throwing on malformed input.
 */
export function fallbackParseCr3Buffer(
  input: ArrayBuffer | Uint8Array
): BrowserCr3ParseResult {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const target: TiffParseTarget = {
    exif: {
      cameraMake: null, cameraModel: null, lens: null,
      iso: null, shutterSpeed: null, aperture: null, focalLength: null,
    },
    capturedAt: null,
    width: 0,
    height: 0,
    orientation: 1,
  };

  let isCr3 = false;
  let previewJpeg: Uint8Array | null = null;
  let thumbnailJpeg: Uint8Array | null = null;

  for (const box of walkIsoBoxes(bytes, 0, bytes.length)) {
    if (box.type === "ftyp") {
      if (bytesToAscii(bytes, box.payloadStart, 4) === "crx ") {
        isCr3 = true;
      } else {
        for (let p = box.payloadStart + 8; p + 4 <= box.end; p += 4) {
          if (bytesToAscii(bytes, p, 4) === "crx ") { isCr3 = true; break; }
        }
      }
    } else if (box.type === "moov") {
      for (const mc of walkIsoBoxes(bytes, box.payloadStart, box.end)) {
        if (mc.type === "uuid" && mc.end - mc.payloadStart >= 16 && bytesToHex(bytes, mc.payloadStart, 16) === CANON_META_UUID) {
          isCr3 = true;
          for (const mb of walkIsoBoxes(bytes, mc.payloadStart + 16, mc.end)) {
            if (mb.type === "CMT1" || mb.type === "CMT2") {
              parseTiffBlock(bytes, mb.payloadStart, mb.end, target);
            } else if (mb.type === "THMB") {
              const jpg = extractEmbeddedJpeg(bytes, mb.payloadStart, mb.end);
              if (jpg) thumbnailJpeg = jpg;
            }
          }
        }
      }
    } else if (
      box.type === "uuid" &&
      box.end - box.payloadStart >= 16 &&
      bytesToHex(bytes, box.payloadStart, 16) === CANON_PRVW_UUID
    ) {
      isCr3 = true;
      const direct = walkIsoBoxes(bytes, box.payloadStart + 16, box.end);
      const children =
        direct.length > 0
          ? direct
          : box.payloadStart + 24 < box.end
            ? walkIsoBoxes(bytes, box.payloadStart + 24, box.end)
            : [];
      for (const pc of children) {
        if (pc.type === "PRVW") {
          const jpg = extractEmbeddedJpeg(bytes, pc.payloadStart, pc.end);
          if (jpg) previewJpeg = jpg;
        }
      }
      if (!previewJpeg) {
        previewJpeg = extractEmbeddedJpeg(bytes, box.payloadStart + 16, box.end);
      }
    }
  }

  if (!previewJpeg && !thumbnailJpeg && isCr3) {
    previewJpeg = extractEmbeddedJpeg(bytes, 0, bytes.length);
  }

  const dimSource = previewJpeg ?? thumbnailJpeg;
  if ((target.width <= 0 || target.height <= 0) && dimSource) {
    const dims = sniffImageDimensions(dimSource);
    if (dims) { target.width = dims.width; target.height = dims.height; }
  }

  return {
    isCr3,
    width: target.width,
    height: target.height,
    orientation: target.orientation,
    exif: target.exif,
    capturedAt: target.capturedAt,
    previewJpeg,
    thumbnailJpeg,
  };
}

export function parseCr3BytesForBrowser(
  input: ArrayBuffer | Uint8Array
): BrowserCr3ParseResult {
  if (registeredCr3Parser) {
    try {
      return registeredCr3Parser(input);
    } catch {
      // Fall back defensively if registered parser throws
    }
  }
  return fallbackParseCr3Buffer(input);
}

const BASE64_CHARS =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function encodeBase64Pure(bytes: Uint8Array): string {
  let out = "";
  const len = bytes.length;
  for (let i = 0; i < len; i += 3) {
    const triplet =
      (bytes[i] << 16) |
      ((i + 1 < len ? bytes[i + 1] : 0) << 8) |
      (i + 2 < len ? bytes[i + 2] : 0);
    out += BASE64_CHARS[(triplet >>> 18) & 0x3f];
    out += BASE64_CHARS[(triplet >>> 12) & 0x3f];
    out += i + 1 < len ? BASE64_CHARS[(triplet >>> 6) & 0x3f] : "=";
    out += i + 2 < len ? BASE64_CHARS[triplet & 0x3f] : "=";
  }
  return out;
}

export function uint8ArrayToDataUrl(bytes: Uint8Array, mimeType: string): string {
  if (typeof btoa === "function") {
    const chunkSize = 0x8000;
    let binary = "";
    for (let i = 0; i < bytes.length; i += chunkSize) {
      binary += String.fromCharCode(...bytes.subarray(i, Math.min(i + chunkSize, bytes.length)));
    }
    return `data:${mimeType};base64,${btoa(binary)}`;
  }
  return `data:${mimeType};base64,${encodeBase64Pure(bytes)}`;
}

export async function readFileAsUint8Array(file: File): Promise<Uint8Array> {
  if (typeof file.arrayBuffer === "function") {
    return new Uint8Array(await file.arrayBuffer());
  }
  return new Promise<Uint8Array>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () =>
      resolve(reader.result instanceof ArrayBuffer ? new Uint8Array(reader.result) : new Uint8Array(0));
    reader.onerror = () => reject(reader.error ?? new Error("FileReader failed"));
    reader.readAsArrayBuffer(file);
  });
}

function escapeSvgXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function createNeutralRawPlaceholderDataUrl(
  label = "CR3 RAW",
  width = 480,
  height = 320
): string {
  const safeLabel = escapeSvgXml(String(label));
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect width="100%" height="100%" fill="#1e1e1e"/><rect x="16" y="16" width="${width - 32}" height="${height - 32}" rx="8" fill="#262626" stroke="#3a3a3a"/><text x="50%" y="50%" fill="#d9a441" font-family="system-ui,sans-serif" font-size="20" font-weight="600" text-anchor="middle" dominant-baseline="middle">${safeLabel}</text></svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}
