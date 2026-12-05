import type { PhotoRecord } from "../types/darkknight";

function formatExifDate(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const m = iso.match(/^(\d{4})[-:](\d{2})[-:](\d{2})[T ](\d{2}):(\d{2}):(\d{2})/);
  if (m) return `${m[1]}:${m[2]}:${m[3]} ${m[4]}:${m[5]}:${m[6]}`;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}:${pad(d.getUTCMonth() + 1)}:${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

function encodeAscii(str: string): Uint8Array {
  const clean = str.replace(/[^\x20-\x7e]/g, "").slice(0, 64);
  const out = new Uint8Array(clean.length + 1);
  for (let i = 0; i < clean.length; i += 1) out[i] = clean.charCodeAt(i);
  out[clean.length] = 0;
  return out;
}

/**
 * Builds a minimal standards-compliant JPEG APP1 EXIF segment carrying
 * Make, Model, Orientation=1, and DateTimeOriginal/CreateDate so cloud uploads
 * (e.g. Google Photos) preserve shoot dates & camera metadata after canvas.toBlob().
 */
export function buildMinimalExifApp1(photo: Pick<PhotoRecord, "capturedAt" | "exif">): Uint8Array | null {
  const exifDate = formatExifDate(photo.capturedAt);
  const make = photo.exif?.cameraMake?.trim() || "";
  const model = photo.exif?.cameraModel?.trim() || "";
  if (!exifDate && !make && !model) return null;

  interface IfdEntry {
    tag: number;
    type: number; // 2=ASCII, 3=SHORT, 4=LONG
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
  // Orientation = 1 (Normal — canvas output is already upright)
  ifd0.push({ tag: 0x0112, type: 3, count: 1, inlineVal: 1 });
  if (exifDate) {
    const b = encodeAscii(exifDate);
    ifd0.push({ tag: 0x0132, type: 2, count: b.length, extraBytes: b });
  }

  const exifIfd: IfdEntry[] = [];
  if (exifDate) {
    const bOrig = encodeAscii(exifDate);
    const bDig = encodeAscii(exifDate);
    exifIfd.push({ tag: 0x9003, type: 2, count: bOrig.length, extraBytes: bOrig });
    exifIfd.push({ tag: 0x9004, type: 2, count: bDig.length, extraBytes: bDig });
  }
  if (exifIfd.length > 0) {
    ifd0.push({ tag: 0x8769, type: 4, count: 1, inlineVal: 0 }); // ExifIFDPointer placeholder
  }

  // Sort IFD entries by ascending tag as required by TIFF spec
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
  const app1 = new Uint8Array(4 + payloadLen);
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
 * Splices an APP1 EXIF segment right after the JPEG SOI marker (0xFF 0xD8).
 * Returns the original blob untouched if it's not a JPEG or already has EXIF.
 */
export async function injectMinimalExifIntoJpegBlob(
  blob: Blob,
  photo: Pick<PhotoRecord, "capturedAt" | "exif">
): Promise<Blob> {
  const app1 = buildMinimalExifApp1(photo);
  if (!app1 || blob.size < 4) return blob;
  try {
    const buf = await readBlobBytes(blob);
    if (buf[0] !== 0xff || buf[1] !== 0xd8) return blob;
    // Skip if APP1 Exif already present right after SOI
    if (buf.length > 10 && buf[2] === 0xff && buf[3] === 0xe1 && buf[6] === 0x45 && buf[7] === 0x78) {
      return blob;
    }
    const merged = new Uint8Array(buf.length + app1.length);
    merged[0] = 0xff;
    merged[1] = 0xd8;
    merged.set(app1, 2);
    merged.set(buf.subarray(2), 2 + app1.length);
    return new Blob([merged], { type: blob.type || "image/jpeg" });
  } catch {
    return blob;
  }
}
