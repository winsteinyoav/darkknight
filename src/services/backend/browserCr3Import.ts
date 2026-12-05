import { parseCr3Buffer } from "../../engine/cr3Parser";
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

function bytesToAscii(bytes: Uint8Array, offset: number, length: number): string {
  let out = "";
  const end = Math.min(bytes.length, offset + length);
  for (let i = offset; i < end; i++) out += String.fromCharCode(bytes[i]);
  return out;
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
 * Pure-TS CR3 ISOBMFF fallback parser — delegates directly to the canonical `cr3Parser` engine.
 */
export function fallbackParseCr3Buffer(
  input: ArrayBuffer | Uint8Array
): BrowserCr3ParseResult {
  const parsed = parseCr3Buffer(input);
  if (parsed.isCr3 && !parsed.previewJpeg && !parsed.thumbnailJpeg) {
    const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
    const jpeg = extractEmbeddedJpeg(bytes);
    if (jpeg) {
      parsed.previewJpeg = jpeg;
      if (parsed.width === 0 || parsed.height === 0) {
        const dims = sniffImageDimensions(jpeg);
        if (dims) {
          parsed.width = parsed.width || dims.width;
          parsed.height = parsed.height || dims.height;
        }
      }
    }
  }
  return parsed;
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
  height = 320,
  diagnostic?: string
): string {
  const safeLabel = escapeSvgXml(String(label));
  const safeDiag = diagnostic ? escapeSvgXml(diagnostic.slice(0, 90)) : "";
  const diagNode = safeDiag
    ? `<text x="50%" y="62%" fill="#9ca3af" font-family="ui-monospace,monospace" font-size="11" text-anchor="middle" dominant-baseline="middle">${safeDiag}</text>`
    : "";
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect width="100%" height="100%" fill="#1e1e1e"/><rect x="16" y="16" width="${width - 32}" height="${height - 32}" rx="8" fill="#262626" stroke="#3a3a3a"/><text x="50%" y="${safeDiag ? "46%" : "50%"}" fill="#d9a441" font-family="system-ui,sans-serif" font-size="20" font-weight="600" text-anchor="middle" dominant-baseline="middle">${safeLabel}</text>${diagNode}</svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}
