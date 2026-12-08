import type { PhotoRecord } from "../types/darkknight";
import {
  buildCanonicalAdobeRgbIccProfile,
  buildCanonicalDisplayP3IccProfile,
  buildCanonicalSrgbIccProfile,
  extractOriginalMetadataPacket,
  mergeCr3CmtBlocksToTiff,
  normalizeExifTiffForJpegExport,
  splicePreservedMetadataIntoJpegBlob,
  type ExportColorSpacePolicy,
  type NormalizeExifTiffOptions,
  type OriginalMetadataPacket,
  type SplicePreservedMetadataOptions,
} from "./metadataPreservation";

export {
  buildCanonicalAdobeRgbIccProfile,
  buildCanonicalDisplayP3IccProfile,
  buildCanonicalSrgbIccProfile,
  extractOriginalMetadataPacket,
  mergeCr3CmtBlocksToTiff,
  normalizeExifTiffForJpegExport,
  splicePreservedMetadataIntoJpegBlob,
  type ExportColorSpacePolicy,
  type NormalizeExifTiffOptions,
  type OriginalMetadataPacket,
  type SplicePreservedMetadataOptions,
};

function formatExifDate(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const m = iso.match(/^(\d{4})[-:](\d{2})[-:](\d{2})[T ](\d{2}):(\d{2}):(\d{2})/);
  if (m) return `${m[1]}:${m[2]}:${m[3]} ${m[4]}:${m[5]}:${m[6]}`;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}:${pad(d.getUTCMonth() + 1)}:${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

function extractExifOffsetTime(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const trimmed = iso.trim();
  const tzMatch = trimmed.match(/([+-]\d{2}):?(\d{2})$/);
  if (tzMatch) return `${tzMatch[1]}:${tzMatch[2]}`;
  if (/[Zz]$/.test(trimmed)) return "+00:00";
  return null;
}

function encodeAscii(str: string): Uint8Array<ArrayBuffer> {
  const clean = str.replace(/[^\x20-\x7e]/g, "").slice(0, 128);
  const out = new Uint8Array(new ArrayBuffer(clean.length + 1));
  for (let i = 0; i < clean.length; i += 1) out[i] = clean.charCodeAt(i);
  out[clean.length] = 0;
  return out;
}

function gcd(a: number, b: number): number {
  let x = Math.abs(Math.round(a));
  let y = Math.abs(Math.round(b));
  while (y !== 0) {
    const t = y;
    y = x % y;
    x = t;
  }
  return x || 1;
}

function encodeRationalLE(num: number, den: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(8));
  const dv = new DataView(out.buffer);
  dv.setUint32(0, Math.max(0, Math.round(num)) >>> 0, true);
  dv.setUint32(4, Math.max(1, Math.round(den)) >>> 0, true);
  return out;
}

function parseShutterSpeedRational(raw: string | null | undefined): [number, number] | null {
  if (!raw) return null;
  const trimmed = raw.trim().replace(/\s*sec\.?$/i, "").replace(/\s*s$/i, "").trim();
  if (!trimmed) return null;

  const frac = trimmed.match(/^(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)$/);
  if (frac) {
    const n = Number(frac[1]);
    const d = Number(frac[2]);
    if (Number.isFinite(n) && Number.isFinite(d) && n > 0 && d > 0) {
      if (Number.isInteger(n) && Number.isInteger(d)) {
        return [n, d];
      }
      const scale = 1000;
      const sn = Math.round(n * scale);
      const sd = Math.round(d * scale);
      const g = gcd(sn, sd);
      return [sn / g, sd / g];
    }
    return null;
  }

  const dec = Number(trimmed);
  if (!Number.isFinite(dec) || dec <= 0) return null;
  if (Number.isInteger(dec)) return [dec, 1];
  const scale = 10000;
  const sn = Math.round(dec * scale);
  const g = gcd(sn, scale);
  return [sn / g, scale / g];
}

function numberToRational(val: number | null | undefined): [number, number] | null {
  if (typeof val !== "number" || !Number.isFinite(val) || val <= 0) return null;
  if (Number.isInteger(val)) return [val, 1];
  const x10 = val * 10;
  if (Math.abs(x10 - Math.round(x10)) < 1e-4) {
    return [Math.round(x10), 10];
  }
  const x100 = val * 100;
  return [Math.round(x100), 100];
}

/**
 * Builds a standards-compliant JPEG APP1 EXIF segment carrying
 * Make, Model, Orientation=1, DateTime, DateTimeOriginal, DateTimeDigitized,
 * OffsetTimeOriginal, ExposureTime, FNumber, ISOSpeedRatings, FocalLength, and LensModel
 * so exports without an original binary packet still preserve shoot & camera metadata.
 */
export function buildMinimalExifApp1(
  photo: Pick<PhotoRecord, "capturedAt" | "exif">,
  orientation = 1
): Uint8Array | null {
  const safeOrientation = Number.isFinite(orientation)
    ? Math.max(1, Math.min(8, Math.round(orientation)))
    : 1;
  const exifDate = formatExifDate(photo.capturedAt);
  const offsetTime = extractExifOffsetTime(photo.capturedAt);
  const make = photo.exif?.cameraMake?.trim() || "";
  const model = photo.exif?.cameraModel?.trim() || "";
  const lens = photo.exif?.lens?.trim() || "";
  const exposureRat = parseShutterSpeedRational(photo.exif?.shutterSpeed);
  const fNumberRat = numberToRational(photo.exif?.aperture);
  const focalRat = numberToRational(photo.exif?.focalLength);
  const rawIso =
    typeof photo.exif?.iso === "number" && Number.isFinite(photo.exif.iso) && photo.exif.iso > 0
      ? Math.round(photo.exif.iso)
      : null;
  const iso = rawIso !== null ? Math.min(65535, rawIso) : null;
  const isoRei = rawIso !== null && rawIso > 65535 ? rawIso : null;

  if (
    !exifDate &&
    !make &&
    !model &&
    !lens &&
    !exposureRat &&
    !fNumberRat &&
    !focalRat &&
    iso === null
  ) {
    return null;
  }

  interface IfdEntry {
    tag: number;
    type: number; // 2=ASCII, 3=SHORT, 4=LONG, 5=RATIONAL
    count: number;
    inlineVal?: number;
    extraBytes?: Uint8Array;
  }

  const ifd0: IfdEntry[] = [];
  if (make) {
    const b = encodeAscii(make);
    ifd0.push({ tag: 0x010f, type: 2, count: b.length, extraBytes: b });
  }
  if (model) {
    const b = encodeAscii(model);
    ifd0.push({ tag: 0x0110, type: 2, count: b.length, extraBytes: b });
  }
  // Orientation (defaults to 1 = Normal when canvas output is upright; clamped 1..8)
  ifd0.push({ tag: 0x0112, type: 3, count: 1, inlineVal: safeOrientation });
  if (exifDate) {
    const b = encodeAscii(exifDate);
    ifd0.push({ tag: 0x0132, type: 2, count: b.length, extraBytes: b });
  }

  const exifIfd: IfdEntry[] = [];
  if (exposureRat) {
    exifIfd.push({
      tag: 0x829a,
      type: 5,
      count: 1,
      extraBytes: encodeRationalLE(exposureRat[0], exposureRat[1]),
    });
  }
  if (fNumberRat) {
    exifIfd.push({
      tag: 0x829d,
      type: 5,
      count: 1,
      extraBytes: encodeRationalLE(fNumberRat[0], fNumberRat[1]),
    });
  }
  if (iso !== null) {
    exifIfd.push({ tag: 0x8827, type: 3, count: 1, inlineVal: iso });
  }
  if (isoRei !== null) {
    exifIfd.push({ tag: 0x8832, type: 4, count: 1, inlineVal: isoRei });
  }
  if (exifDate) {
    const bOrig = encodeAscii(exifDate);
    const bDig = encodeAscii(exifDate);
    exifIfd.push({ tag: 0x9003, type: 2, count: bOrig.length, extraBytes: bOrig });
    exifIfd.push({ tag: 0x9004, type: 2, count: bDig.length, extraBytes: bDig });
  }
  if (offsetTime) {
    const bTz = encodeAscii(offsetTime);
    exifIfd.push({ tag: 0x9011, type: 2, count: bTz.length, extraBytes: bTz });
  }
  if (focalRat) {
    exifIfd.push({
      tag: 0x920a,
      type: 5,
      count: 1,
      extraBytes: encodeRationalLE(focalRat[0], focalRat[1]),
    });
  }
  if (lens) {
    const bLens = encodeAscii(lens);
    exifIfd.push({ tag: 0xa434, type: 2, count: bLens.length, extraBytes: bLens });
  }

  if (exifIfd.length > 0) {
    ifd0.push({ tag: 0x8769, type: 4, count: 1, inlineVal: 0 }); // ExifIFDPointer placeholder
  }

  // Sort IFD entries by ascending tag as required by TIFF 6.0 spec
  ifd0.sort((a, b) => a.tag - b.tag);
  exifIfd.sort((a, b) => a.tag - b.tag);

  // Layout inside TIFF header (little-endian "II"):
  // 0..7: TIFF header (8 bytes), IFD0 offset = 8
  const ifd0Size = 2 + ifd0.length * 12 + 4;
  let dataCursor = 8 + ifd0Size;
  const ifd0Offsets = new Map<IfdEntry, number>();
  for (const e of ifd0) {
    if (e.extraBytes && e.extraBytes.length > 4) {
      ifd0Offsets.set(e, dataCursor);
      dataCursor += e.extraBytes.length + (e.extraBytes.length % 2);
    }
  }
  const exifIfdOffset = dataCursor;
  if (exifIfd.length > 0) {
    const ptr = ifd0.find((e) => e.tag === 0x8769);
    if (ptr) ptr.inlineVal = exifIfdOffset;
    dataCursor += 2 + exifIfd.length * 12 + 4;
  }
  const exifOffsets = new Map<IfdEntry, number>();
  for (const e of exifIfd) {
    if (e.extraBytes && e.extraBytes.length > 4) {
      exifOffsets.set(e, dataCursor);
      dataCursor += e.extraBytes.length + (e.extraBytes.length % 2);
    }
  }

  const tiffLen = dataCursor;
  // APP1: 0xFF 0xE1 [lenHi lenLo] "Exif\0\0" [TIFF...]
  const payloadLen = 6 + tiffLen;
  const app1 = new Uint8Array(new ArrayBuffer(4 + payloadLen));
  const view = new DataView(app1.buffer);
  app1[0] = 0xff;
  app1[1] = 0xe1;
  view.setUint16(2, payloadLen + 2, false);
  app1.set([0x45, 0x78, 0x69, 0x66, 0x00, 0x00], 4); // "Exif\0\0"

  const base = 10;
  app1[base] = 0x49; // 'I'
  app1[base + 1] = 0x49; // 'I'
  view.setUint16(base + 2, 42, true);
  view.setUint32(base + 4, 8, true);

  const writeIfd = (offset: number, entries: IfdEntry[], valueOffsets: Map<IfdEntry, number>) => {
    view.setUint16(base + offset, entries.length, true);
    let pos = offset + 2;
    for (const e of entries) {
      view.setUint16(base + pos, e.tag, true);
      view.setUint16(base + pos + 2, e.type, true);
      view.setUint32(base + pos + 4, e.count, true);
      if (e.extraBytes) {
        if (e.extraBytes.length <= 4) {
          app1.set(e.extraBytes, base + pos + 8);
        } else {
          const valOff = valueOffsets.get(e)!;
          view.setUint32(base + pos + 8, valOff, true);
          app1.set(e.extraBytes, base + valOff);
        }
      } else if (e.type === 3) {
        view.setUint16(base + pos + 8, e.inlineVal ?? 0, true);
      } else {
        view.setUint32(base + pos + 8, e.inlineVal ?? 0, true);
      }
      pos += 12;
    }
    view.setUint32(base + pos, 0, true); // next IFD = 0
  };

  writeIfd(8, ifd0, ifd0Offsets);
  if (exifIfd.length > 0) writeIfd(exifIfdOffset, exifIfd, exifOffsets);
  return app1;
}

/**
 * Splices an upgraded minimal APP1 EXIF segment right after SOI (and APP0 if present),
 * cleanly stripping any bare/stub APP1 Exif segments already present in the JPEG.
 * Returns the original blob untouched if it's not a JPEG or photo has no metadata.
 */
export async function injectMinimalExifIntoJpegBlob(
  blob: Blob,
  photo: Pick<PhotoRecord, "capturedAt" | "exif">
): Promise<Blob> {
  return splicePreservedMetadataIntoJpegBlob(blob, null, { photo });
}
