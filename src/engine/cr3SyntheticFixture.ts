import type { SyntheticCr3Options } from "../types/cr3Types";

/** Canon Metadata UUID inside `moov`: 85c0b687-820f-11e0-8111-f4ce462b6a48 */
export const CANON_META_UUID = new Uint8Array([
  0x85, 0xc0, 0xb6, 0x87, 0x82, 0x0f, 0x11, 0xe0,
  0x81, 0x11, 0xf4, 0xce, 0x46, 0x2b, 0x6a, 0x48,
]);

/** Canon Preview UUID at top-level: eaf42b5e-1c98-4b88-b9fb-b7dc406e4d16 */
export const CANON_PREVIEW_UUID = new Uint8Array([
  0xea, 0xf4, 0x2b, 0x5e, 0x1c, 0x98, 0x4b, 0x88,
  0xb9, 0xfb, 0xb7, 0xdc, 0x40, 0x6e, 0x4d, 0x16,
]);

function concatBytes(chunks: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const out = new Uint8Array(new ArrayBuffer(total));
  let pos = 0;
  for (const chunk of chunks) {
    out.set(chunk, pos);
    pos += chunk.byteLength;
  }
  return out;
}

function encodeAscii(str: string): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(str.length));
  for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i) & 0x7f;
  return out;
}

function makeBox(
  type: string,
  payload: Uint8Array,
  extended = false
): Uint8Array<ArrayBuffer> {
  const headerLen = extended ? 16 : 8;
  const total = headerLen + payload.byteLength;
  const out = new Uint8Array(new ArrayBuffer(total));
  const view = new DataView(out.buffer);
  out.set(encodeAscii(type), 4);
  if (extended) {
    view.setUint32(0, 1, false);
    view.setUint32(8, Math.floor(total / 0x100000000), false);
    view.setUint32(12, total >>> 0, false);
  } else {
    view.setUint32(0, total, false);
  }
  out.set(payload, headerLen);
  return out;
}

function makeUuidBox(
  uuid: Uint8Array,
  payload: Uint8Array,
  extended = false
): Uint8Array<ArrayBuffer> {
  return makeBox("uuid", concatBytes([uuid, payload]), extended);
}

interface TiffSpecEntry {
  tag: number;
  type: 2 | 3 | 4 | 5;
  str?: string;
  int?: number;
  rat?: [number, number];
}

function buildTiffIfd(
  entries: TiffSpecEntry[],
  le: boolean
): Uint8Array<ArrayBuffer> {
  const headerSize = 8;
  const dirSize = 2 + entries.length * 12 + 4;
  const dataChunks: Uint8Array[] = [];
  let nextDataOffset = headerSize + dirSize;
  const buf = new Uint8Array(new ArrayBuffer(headerSize + dirSize));
  const view = new DataView(buf.buffer);

  buf[0] = le ? 0x49 : 0x4d;
  buf[1] = le ? 0x49 : 0x4d;
  view.setUint16(2, 42, le);
  view.setUint32(4, headerSize, le);
  view.setUint16(headerSize, entries.length, le);

  entries.forEach((entry, idx) => {
    const pos = headerSize + 2 + idx * 12;
    view.setUint16(pos, entry.tag, le);
    view.setUint16(pos + 2, entry.type, le);
    if (entry.type === 2) {
      const bytes = encodeAscii(`${entry.str ?? ""}\0`);
      view.setUint32(pos + 4, bytes.byteLength, le);
      if (bytes.byteLength <= 4) {
        buf.set(bytes, pos + 8);
      } else {
        view.setUint32(pos + 8, nextDataOffset, le);
        dataChunks.push(bytes);
        nextDataOffset += bytes.byteLength;
      }
    } else if (entry.type === 3) {
      view.setUint32(pos + 4, 1, le);
      view.setUint16(pos + 8, entry.int ?? 0, le);
    } else if (entry.type === 4) {
      view.setUint32(pos + 4, 1, le);
      view.setUint32(pos + 8, entry.int ?? 0, le);
    } else if (entry.type === 5) {
      view.setUint32(pos + 4, 1, le);
      view.setUint32(pos + 8, nextDataOffset, le);
      const rBuf = new Uint8Array(new ArrayBuffer(8));
      const rView = new DataView(rBuf.buffer);
      rView.setUint32(0, entry.rat?.[0] ?? 0, le);
      rView.setUint32(4, entry.rat?.[1] ?? 1, le);
      dataChunks.push(rBuf);
      nextDataOffset += 8;
    }
  });
  return concatBytes([buf, ...dataChunks]);
}

export function buildMinimalJpeg(
  width: number,
  height: number
): Uint8Array<ArrayBuffer> {
  const bytes = [
    0xff, 0xd8,
    0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00,
    0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
    0xff, 0xc0, 0x00, 0x0b, 0x08,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x01, 0x01, 0x11, 0x00,
    0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00,
    0x00, 0x7f,
    0xff, 0xd9,
  ];
  const out = new Uint8Array(new ArrayBuffer(bytes.length));
  out.set(bytes);
  return out;
}

export function buildSyntheticCr3Buffer(
  opts: SyntheticCr3Options = {}
): Uint8Array<ArrayBuffer> {
  const le = (opts.byteOrder ?? "II") === "II";
  const width = opts.width ?? 6000;
  const height = opts.height ?? 4000;
  const extended = opts.useExtendedBoxSize ?? false;

  const ftypPayload = concatBytes([
    encodeAscii("crx "),
    new Uint8Array([0, 0, 0, 1]),
    encodeAscii("crx "),
    encodeAscii("isom"),
  ]);
  const cmt1Entries: TiffSpecEntry[] = [
    { tag: 0x010f, type: 2, str: opts.make ?? "Canon" },
    { tag: 0x0110, type: 2, str: opts.model ?? "Canon EOS R50" },
    { tag: 0x0112, type: 3, int: opts.orientation ?? 1 },
  ];
  if (opts.dateTime) cmt1Entries.push({ tag: 0x0132, type: 2, str: opts.dateTime });

  const cmt2Entries: TiffSpecEntry[] = [
    { tag: 0x829a, type: 5, rat: [opts.exposureNum ?? 1, opts.exposureDen ?? 500] },
    { tag: 0x829d, type: 5, rat: [opts.fNumberNum ?? 56, opts.fNumberDen ?? 10] },
    { tag: 0x8827, type: 3, int: opts.iso ?? 200 },
    { tag: 0x9003, type: 2, str: opts.dateTimeOriginal ?? "2025:06:14 10:32:15" },
    { tag: 0x920a, type: 5, rat: [opts.focalLengthNum ?? 35, opts.focalLengthDen ?? 1] },
    { tag: 0xa434, type: 2, str: opts.lens ?? "RF-S18-45mm F4.5-6.3 IS STM" },
  ];
  if (opts.includePixelDimsInCmt2 !== false) {
    cmt2Entries.push({ tag: 0xa002, type: 4, int: width });
    cmt2Entries.push({ tag: 0xa003, type: 4, int: height });
  }

  const metaChildren: Uint8Array[] = [
    makeBox("CMT1", buildTiffIfd(cmt1Entries, le)),
    makeBox("CMT2", buildTiffIfd(cmt2Entries, le)),
  ];
  const thumb =
    opts.thumbnailJpeg === undefined ? buildMinimalJpeg(160, 120) : opts.thumbnailJpeg;
  if (thumb) metaChildren.push(makeBox("THMB", concatBytes([new Uint8Array(16), thumb])));

  const moov = makeBox(
    "moov",
    makeUuidBox(CANON_META_UUID, concatBytes(metaChildren)),
    extended
  );
  const topBoxes: Uint8Array[] = [makeBox("ftyp", ftypPayload), moov];

  const preview =
    opts.previewJpeg === undefined ? buildMinimalJpeg(width, height) : opts.previewJpeg;
  if (preview) {
    const prvwBox = makeBox("PRVW", concatBytes([new Uint8Array(16), preview]));
    const prvwPayload = opts.previewUuidPrefix
      ? concatBytes([new Uint8Array(8), prvwBox])
      : prvwBox;
    topBoxes.push(makeUuidBox(CANON_PREVIEW_UUID, prvwPayload, extended));
  }
  return concatBytes(topBoxes);
}
