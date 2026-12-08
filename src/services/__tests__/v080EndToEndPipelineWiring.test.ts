import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildMinimalJpeg } from "../../engine/cr3Parser";
import {
  extractOriginalMetadataPacket,
  type OriginalMetadataPacket,
} from "../../engine/metadataPreservation";
import * as blobExporter from "../../engine/blobExporter";
import * as webglRenderer from "../../engine/webglRenderer";
import * as mobileShareExport from "../backend/mobileShareExport";
import { createBrowserExportMethods } from "../backend/browserExport";
import { DEFAULT_EDIT_SETTINGS, type PhotoRecord } from "../../types/darkknight";
import {
  deleteOriginalMetadataFromIdb,
  evictOldestRawOriginalsFromIdb,
  IDB_RAW_METADATA_STORE,
  loadOriginalMetadataFromIdb,
  loadRawOriginalFromIdb,
  openMediaIdb,
  resetSharedMediaIdbForTests,
  saveOriginalMetadataToIdb,
  saveRawOriginalToIdb,
} from "../backend/browserIdbCache";
import { reclaimProcessedPhotoCache } from "../backend/browserCacheHygiene";
import {
  clearFullResZoomCache,
  resolveBrowserFullResZoomPreview,
} from "../backend/browserFullResZoom";
import { createBrowserCatalogMethods } from "../backend/browserCatalog";
import type { BrowserBackendState } from "../backend/browserState";
import type { BackendService } from "../backend/types";
import {
  resetGoogleWebAuthForTests,
  setGoogleAccessTokenInRam,
} from "../googleWebAuth";
import {
  FULL_QUALITY_OUTBOX_JPEG,
  renderBrowserEditedJpeg,
} from "../outboxDelivery";
import { OUTBOX_FULLRES_MIGRATION_KEY } from "../outboxStore";

function concatBytes(...chunks: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const out = new Uint8Array(new ArrayBuffer(total));
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

function ascii(str: string): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(str.length));
  for (let i = 0; i < str.length; i += 1) out[i] = str.charCodeAt(i) & 0xff;
  return out;
}

function ascii0(str: string): Uint8Array<ArrayBuffer> {
  return ascii(`${str}\0`);
}

function u16(val: number, le = true): Uint8Array<ArrayBuffer> {
  const b = new Uint8Array(new ArrayBuffer(2));
  new DataView(b.buffer).setUint16(0, val, le);
  return b;
}

function u32(val: number, le = true): Uint8Array<ArrayBuffer> {
  const b = new Uint8Array(new ArrayBuffer(4));
  new DataView(b.buffer).setUint32(0, val >>> 0, le);
  return b;
}

function rat(num: number, den: number, le = true): Uint8Array<ArrayBuffer> {
  const b = new Uint8Array(new ArrayBuffer(8));
  const dv = new DataView(b.buffer);
  dv.setUint32(0, num >>> 0, le);
  dv.setUint32(4, den >>> 0, le);
  return b;
}

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(hex.length / 2));
  for (let i = 0; i < out.length; i += 1) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function makeIsoBox(type: string, payload: Uint8Array): Uint8Array<ArrayBuffer> {
  return concatBytes(u32(8 + payload.byteLength, false), ascii(type), payload);
}

function makeJpegSegment(marker: number, payload: Uint8Array): Uint8Array<ArrayBuffer> {
  const segLen = 2 + payload.byteLength;
  return concatBytes(
    new Uint8Array([0xff, marker, (segLen >> 8) & 0xff, segLen & 0xff]),
    payload
  );
}

interface TiffEntrySpec {
  tag: number;
  type: number;
  count: number;
  valueBytes: Uint8Array;
}

function buildSimpleTiff(opts: {
  ifd0: TiffEntrySpec[];
  exifIfd?: TiffEntrySpec[];
  gpsIfd?: TiffEntrySpec[];
}): Uint8Array<ArrayBuffer> {
  const ifd0 = [...opts.ifd0];
  const exifIfd = opts.exifIfd ? [...opts.exifIfd] : [];
  const gpsIfd = opts.gpsIfd ? [...opts.gpsIfd] : [];
  if (exifIfd.length > 0) ifd0.push({ tag: 0x8769, type: 4, count: 1, valueBytes: u32(0) });
  if (gpsIfd.length > 0) ifd0.push({ tag: 0x8825, type: 4, count: 1, valueBytes: u32(0) });
  ifd0.sort((a, b) => a.tag - b.tag);
  exifIfd.sort((a, b) => a.tag - b.tag);
  gpsIfd.sort((a, b) => a.tag - b.tag);

  let cursor = 8;
  const ifd0Off = cursor;
  cursor += 2 + ifd0.length * 12 + 4;
  const map0 = new Map<TiffEntrySpec, number>();
  for (const e of ifd0) {
    if (e.valueBytes.length > 4) {
      if (cursor % 2) cursor += 1;
      map0.set(e, cursor);
      cursor += e.valueBytes.length;
    }
  }
  let exifOff = 0;
  const mapE = new Map<TiffEntrySpec, number>();
  if (exifIfd.length > 0) {
    if (cursor % 2) cursor += 1;
    exifOff = cursor;
    cursor += 2 + exifIfd.length * 12 + 4;
    for (const e of exifIfd) {
      if (e.valueBytes.length > 4) {
        if (cursor % 2) cursor += 1;
        mapE.set(e, cursor);
        cursor += e.valueBytes.length;
      }
    }
  }
  let gpsOff = 0;
  const mapG = new Map<TiffEntrySpec, number>();
  if (gpsIfd.length > 0) {
    if (cursor % 2) cursor += 1;
    gpsOff = cursor;
    cursor += 2 + gpsIfd.length * 12 + 4;
    for (const e of gpsIfd) {
      if (e.valueBytes.length > 4) {
        if (cursor % 2) cursor += 1;
        mapG.set(e, cursor);
        cursor += e.valueBytes.length;
      }
    }
  }
  for (const e of ifd0) {
    if (e.tag === 0x8769) e.valueBytes = u32(exifOff);
    if (e.tag === 0x8825) e.valueBytes = u32(gpsOff);
  }

  const out = new Uint8Array(new ArrayBuffer(cursor));
  const dv = new DataView(out.buffer);
  out[0] = 0x49;
  out[1] = 0x49;
  dv.setUint16(2, 42, true);
  dv.setUint32(4, ifd0Off, true);

  const writeIfd = (off: number, entries: TiffEntrySpec[], valOffs: Map<TiffEntrySpec, number>) => {
    dv.setUint16(off, entries.length, true);
    let pos = off + 2;
    for (const e of entries) {
      dv.setUint16(pos, e.tag, true);
      dv.setUint16(pos + 2, e.type, true);
      dv.setUint32(pos + 4, e.count, true);
      if (e.valueBytes.length <= 4) {
        out.set(e.valueBytes, pos + 8);
      } else {
        const vo = valOffs.get(e)!;
        dv.setUint32(pos + 8, vo, true);
        out.set(e.valueBytes, vo);
      }
      pos += 12;
    }
    dv.setUint32(pos, 0, true);
  };
  writeIfd(ifd0Off, ifd0, map0);
  if (exifIfd.length > 0) writeIfd(exifOff, exifIfd, mapE);
  if (gpsIfd.length > 0) writeIfd(gpsOff, gpsIfd, mapG);
  return out;
}

function readTiffOrientation(tiff: Uint8Array): number | null {
  const dv = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
  const le = tiff[0] === 0x49 && tiff[1] === 0x49;
  const ifd0Off = dv.getUint32(4, le);
  const count = dv.getUint16(ifd0Off, le);
  for (let i = 0; i < count; i += 1) {
    const p = ifd0Off + 2 + i * 12;
    if (dv.getUint16(p, le) === 0x0112) {
      return dv.getUint16(p + 8, le);
    }
  }
  return null;
}

function readTiffAscii(tiff: Uint8Array, tagId: number, inExif = false): string | null {
  const dv = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
  const le = tiff[0] === 0x49 && tiff[1] === 0x49;
  const ifd0Off = dv.getUint32(4, le);
  const readFromIfd = (off: number, target: number): Uint8Array | null => {
    const cnt = dv.getUint16(off, le);
    for (let i = 0; i < cnt; i += 1) {
      const p = off + 2 + i * 12;
      if (dv.getUint16(p, le) === target) {
        const type = dv.getUint16(p + 2, le);
        const count = dv.getUint32(p + 4, le);
        const unit = type === 3 ? 2 : type === 4 ? 4 : type === 5 ? 8 : 1;
        const total = count * unit;
        const vp = total <= 4 ? p + 8 : dv.getUint32(p + 8, le);
        return tiff.subarray(vp, vp + total);
      }
    }
    return null;
  };
  let raw: Uint8Array | null = null;
  if (!inExif) {
    raw = readFromIfd(ifd0Off, tagId);
  } else {
    const ptr = readFromIfd(ifd0Off, 0x8769);
    if (ptr && ptr.byteLength >= 4) {
      const exifOff = new DataView(ptr.buffer, ptr.byteOffset, 4).getUint32(0, le);
      raw = readFromIfd(exifOff, tagId);
    }
  }
  if (!raw) return null;
  let out = "";
  for (const b of raw) {
    if (b === 0) break;
    out += String.fromCharCode(b);
  }
  return out;
}

function readBlobBytes(blob: Blob): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(new Uint8Array(fr.result as ArrayBuffer));
    fr.onerror = () => reject(fr.error ?? new Error("FileReader error"));
    fr.readAsArrayBuffer(blob);
  });
}

function bytesToDataUrl(bytes: Uint8Array, mime = "image/jpeg"): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
  return `data:${mime};base64,${btoa(bin)}`;
}

function createFakeIndexedDb() {
  const stores = new Map<string, Map<string, unknown>>();
  const makeReq = <T,>(resultFn: () => T) => {
    const req: Record<string, unknown> = { result: undefined, error: null };
    queueMicrotask(() => {
      try {
        req.result = resultFn();
        (req.onsuccess as (() => void) | undefined)?.();
      } catch (err) {
        req.error = err;
        (req.onerror as (() => void) | undefined)?.();
      }
    });
    return req;
  };
  const db = {
    objectStoreNames: {
      contains: (name: string) => stores.has(name),
    },
    createObjectStore: (name: string) => {
      if (!stores.has(name)) stores.set(name, new Map());
      return {};
    },
    transaction: (storeNames: string | string[]) => {
      const names = Array.isArray(storeNames) ? storeNames : [storeNames];
      const tx: Record<string, unknown> = { error: null };
      tx.objectStore = (name: string) => {
        const map = stores.get(name) ?? new Map();
        return {
          put: (val: unknown, key: string) => {
            map.set(key, val);
            queueMicrotask(() => (tx.oncomplete as (() => void) | undefined)?.());
            return makeReq(() => key);
          },
          get: (key: string) => makeReq(() => map.get(key)),
          delete: (key: string) => {
            map.delete(key);
            queueMicrotask(() => (tx.oncomplete as (() => void) | undefined)?.());
            return makeReq(() => undefined);
          },
          openCursor: () => {
            const entries = Array.from(map.entries());
            let idx = 0;
            const req: Record<string, unknown> = {};
            const emitNext = () => {
              queueMicrotask(() => {
                if (idx < entries.length) {
                  const [key, value] = entries[idx++];
                  req.result = { key, value, continue: emitNext };
                } else {
                  req.result = null;
                }
                (req.onsuccess as (() => void) | undefined)?.();
              });
            };
            emitNext();
            return req;
          },
        };
      };
      // Ensure names referenced
      void names;
      return tx;
    },
    close: () => {},
  };
  return {
    stores,
    factory: {
      open: () => {
        const req: Record<string, unknown> = { result: db };
        queueMicrotask(() => {
          (req.onupgradeneeded as (() => void) | undefined)?.();
          (req.onsuccess as (() => void) | undefined)?.();
        });
        return req;
      },
    } as unknown as IDBFactory,
  };
}

function makeRichCr3(opts: { orientation?: number } = {}) {
  const orientation = opts.orientation ?? 6;
  const cmt1 = buildSimpleTiff({
    ifd0: [
      { tag: 0x010f, type: 2, count: 6, valueBytes: ascii0("Canon") },
      { tag: 0x0110, type: 2, count: 14, valueBytes: ascii0("Canon EOS R50") },
      { tag: 0x0112, type: 3, count: 1, valueBytes: u16(orientation) },
    ],
  });
  const cmt2 = buildSimpleTiff({
    ifd0: [
      { tag: 0x829a, type: 5, count: 1, valueBytes: rat(1, 500) },
      { tag: 0x829d, type: 5, count: 1, valueBytes: rat(28, 10) },
      { tag: 0x8827, type: 3, count: 1, valueBytes: u16(400) },
      { tag: 0x9003, type: 2, count: 20, valueBytes: ascii0("2026:08:15 11:20:30") },
      { tag: 0x9011, type: 2, count: 7, valueBytes: ascii0("+03:00") },
      { tag: 0xa434, type: 2, count: 16, valueBytes: ascii0("RF50mm F1.8 STM") },
    ],
  });
  const cmt4 = buildSimpleTiff({
    ifd0: [
      { tag: 0x0001, type: 2, count: 2, valueBytes: ascii0("N") },
      { tag: 0x0003, type: 2, count: 2, valueBytes: ascii0("E") },
    ],
  });
  const cr3Xmp = '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF><rdf:Description xmp:Rating="4"/></rdf:RDF></x:xmpmeta>';
  const cr3Icc = ascii("CR3_TRACK0_P3_ICC");

  const bareBase = buildMinimalJpeg(6000, 4000);
  const track0Jpeg = concatBytes(
    bareBase.subarray(0, 2),
    makeJpegSegment(0xe2, concatBytes(ascii("ICC_PROFILE\0"), new Uint8Array([1, 1]), cr3Icc)),
    bareBase.subarray(2, bareBase.length - 2),
    new Uint8Array(60_000),
    bareBase.subarray(bareBase.length - 2)
  );

  const ftyp = makeIsoBox("ftyp", concatBytes(ascii("crx "), u32(1, false), ascii("crx isom")));
  const metaUuid = makeIsoBox(
    "uuid",
    concatBytes(
      hexToBytes("85c0b687820f11e08111f4ce462b6a48"),
      makeIsoBox("CMT1", cmt1),
      makeIsoBox("CMT2", cmt2),
      makeIsoBox("CMT4", cmt4)
    )
  );
  const xmpUuid = makeIsoBox(
    "uuid",
    concatBytes(hexToBytes("be7acfcb97a942e89c71999491e3afac"), ascii(cr3Xmp))
  );
  const makeTrak = (offset: number, size: number) => {
    const crawPayload = new Uint8Array(new ArrayBuffer(40));
    const dv = new DataView(crawPayload.buffer);
    dv.setUint16(24, 6000, false);
    dv.setUint16(26, 4000, false);
    const stsd = makeIsoBox("stsd", concatBytes(new Uint8Array(4), u32(1, false), makeIsoBox("CRAW", crawPayload)));
    const stsz = makeIsoBox("stsz", concatBytes(new Uint8Array(4), u32(size, false), u32(1, false)));
    const stco = makeIsoBox("stco", concatBytes(new Uint8Array(4), u32(1, false), u32(offset, false)));
    return makeIsoBox("trak", makeIsoBox("mdia", makeIsoBox("minf", makeIsoBox("stbl", concatBytes(stsd, stsz, stco)))));
  };
  const dummyMoov = makeIsoBox("moov", concatBytes(metaUuid, makeTrak(0, track0Jpeg.byteLength)));
  const offset = ftyp.byteLength + dummyMoov.byteLength + xmpUuid.byteLength + 8;
  const realMoov = makeIsoBox("moov", concatBytes(metaUuid, makeTrak(offset, track0Jpeg.byteLength)));
  const mdat = makeIsoBox("mdat", track0Jpeg);
  return {
    cr3Bytes: concatBytes(ftyp, realMoov, xmpUuid, mdat),
    expectedXmp: cr3Xmp,
    expectedIcc: cr3Icc,
  };
}

describe("v0.80.0 End-to-End Full-Resolution & Full-Metadata Pipeline Wiring (Dev M3)", () => {
  const origIndexedDbDesc = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    clearFullResZoomCache();
    resetSharedMediaIdbForTests();
    resetGoogleWebAuthForTests();
  });

  afterEach(() => {
    clearFullResZoomCache();
    resetSharedMediaIdbForTests();
    resetGoogleWebAuthForTests();
    globalThis.fetch = origFetch;
    if (origIndexedDbDesc) {
      Object.defineProperty(globalThis, "indexedDB", origIndexedDbDesc);
    } else {
      delete (globalThis as Record<string, unknown>).indexedDB;
    }
    vi.restoreAllMocks();
  });

  it("1. IDB v4 raw_metadata store: populates RAM cache synchronously, persists to IDB, survives evictOldestRawOriginalsFromIdb, and deletes cleanly", async () => {
    const fakeIdb = createFakeIndexedDb();
    Object.defineProperty(globalThis, "indexedDB", { value: fakeIdb.factory, configurable: true });

    const db = await openMediaIdb();
    expect(db).not.toBeNull();
    expect(db!.objectStoreNames.contains(IDB_RAW_METADATA_STORE)).toBe(true);

    // All-null packet is ignored cleanly
    await saveOriginalMetadataToIdb("empty-id", {
      exifTiff: null,
      xmpXml: null,
      iccProfile: null,
      iptcBlock: null,
    });
    expect(await loadOriginalMetadataFromIdb("empty-id")).toBeNull();

    const packet: OriginalMetadataPacket = {
      exifTiff: buildSimpleTiff({
        ifd0: [{ tag: 0x010f, type: 2, count: 6, valueBytes: ascii0("Canon") }],
      }),
      xmpXml: ascii("<x:xmpmeta/>"),
      iccProfile: ascii("DISPLAY_P3_ICC"),
      iptcBlock: ascii("8BIM_IPTC"),
    };

    // Write raw original + metadata; do NOT await saveOriginalMetadataToIdb before checking RAM hit!
    const writePromise = saveOriginalMetadataToIdb("p-meta-1", packet);
    const immediateHit = await loadOriginalMetadataFromIdb("p-meta-1");
    expect(immediateHit?.exifTiff).not.toBeNull();
    expect(immediateHit?.xmpXml).not.toBeNull();
    await writePromise;

    await saveRawOriginalToIdb("p-meta-1", new Blob([new Uint8Array(2048)]), {
      fileName: "IMG_1.CR3",
      ext: "cr3",
      byteLength: 2048,
    });

    // Evicting oldest raw_originals MUST NEVER touch raw_metadata!
    const evicted = await evictOldestRawOriginalsFromIdb(10_000);
    expect(evicted).toBe(1);
    expect(await loadRawOriginalFromIdb("p-meta-1")).toBeNull();

    // Clear RAM cache and confirm reload from IDB raw_metadata succeeds!
    resetSharedMediaIdbForTests();
    const reloaded = await loadOriginalMetadataFromIdb("p-meta-1");
    expect(reloaded).not.toBeNull();
    expect(readTiffAscii(reloaded!.exifTiff!, 0x010f)).toBe("Canon");
    expect(new TextDecoder().decode(reloaded!.xmpXml!)).toBe("<x:xmpmeta/>");
    expect(new TextDecoder().decode(reloaded!.iccProfile!)).toBe("DISPLAY_P3_ICC");
    expect(new TextDecoder().decode(reloaded!.iptcBlock!)).toBe("8BIM_IPTC");

    await deleteOriginalMetadataFromIdb("p-meta-1");
    expect(await loadOriginalMetadataFromIdb("p-meta-1")).toBeNull();
  });

  it("2. Unedited portrait Canon .CR3 Drive passthrough: extracts 2 MiB moov metadata + splices ALL EXIF/GPS/XMP/ICC with ZERO pixel re-encoding & Orientation=6 preserved", async () => {
    setGoogleAccessTokenInRam("ya29.valid-cr3-token", 3600);
    const { cr3Bytes, expectedXmp, expectedIcc } = makeRichCr3({ orientation: 6 });

    const seenRanges: string[] = [];
    globalThis.fetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const range = (init?.headers as Record<string, string> | undefined)?.Range ?? "";
      seenRanges.push(range);
      const m = range.match(/bytes=(\d+)-(\d+)/);
      if (m) {
        const start = Number(m[1]);
        const end = Math.min(cr3Bytes.length - 1, Number(m[2]));
        const slice = new Uint8Array(end - start + 1);
        slice.set(cr3Bytes.subarray(start, end + 1));
        return new Response(slice.buffer, { status: 206 });
      }
      return new Response(cr3Bytes.slice().buffer, { status: 200 });
    }) as unknown as typeof fetch;

    const photo: PhotoRecord = {
      id: "cr3-drive-portrait",
      fileName: "IMG_R50_9001.CR3",
      filePath: "browser://cr3-drive-portrait/IMG_R50_9001.CR3",
      folderPath: "Google Drive",
      sourceUid: "gdrive:cr3fileid12345",
      width: 4000,
      height: 6000,
      fileSize: cr3Bytes.byteLength,
      format: "cr3",
      capturedAt: "2026-08-15T11:20:30+03:00",
      importedAt: "2026-08-15T12:00:00Z",
      rating: 0,
      flag: "pick",
      colorLabel: "none",
      keywords: [],
      isVirtualCopy: false,
      parentPhotoId: null,
      copyName: null,
      stackId: null,
      edits: { ...DEFAULT_EDIT_SETTINGS },
      exif: {
        cameraMake: "Canon",
        cameraModel: "Canon EOS R50",
        lens: "RF50mm F1.8 STM",
        iso: 400,
        shutterSpeed: "1/500",
        aperture: 2.8,
        focalLength: 50,
      },
    };

    const fakeState = {
      catalog: [photo],
      ensureInitialized: vi.fn(async () => {}),
      getImportedMediaAsync: vi.fn(async () => ({
        thumbnailDataUrl: "data:image/jpeg;base64,AA==",
        previewDataUrl: "data:image/jpeg;base64,AA==",
        width: 1080,
        height: 1620,
        mimeType: "image/jpeg",
        orientation: 6,
      })),
      persist: vi.fn(),
    } as unknown as BrowserBackendState;

    const catalogMethods = createBrowserCatalogMethods(fakeState);
    const backend = {
      getPhotoFullResPreview: catalogMethods.getPhotoFullResPreview!.bind(catalogMethods),
      getPhotoOriginalMetadata: catalogMethods.getPhotoOriginalMetadata!.bind(catalogMethods),
      getPhotoPreview: vi.fn(),
    } as unknown as BackendService;

    const renderSpy = vi.spyOn(blobExporter, "renderEditedBlob");
    const outBlob = await renderBrowserEditedJpeg(photo, backend, FULL_QUALITY_OUTBOX_JPEG);

    // 2 MiB Range header used for moov + XMP
    expect(seenRanges[0]).toBe("bytes=0-2097151");
    // ZERO pixel re-encoding for unedited CR3!
    expect(renderSpy).not.toHaveBeenCalled();

    const outBytes = await readBlobBytes(outBlob);
    const outPacket = extractOriginalMetadataPacket(outBytes, "out.jpg");
    expect(outPacket.exifTiff).not.toBeNull();
    expect(readTiffOrientation(outPacket.exifTiff!)).toBe(6); // Portrait orientation preserved!
    expect(readTiffAscii(outPacket.exifTiff!, 0x010f)).toBe("Canon");
    expect(readTiffAscii(outPacket.exifTiff!, 0x0110)).toBe("Canon EOS R50");
    expect(readTiffAscii(outPacket.exifTiff!, 0xa434, true)).toBe("RF50mm F1.8 STM");
    expect(readTiffAscii(outPacket.exifTiff!, 0x9011, true)).toBe("+03:00");
    expect(new TextDecoder().decode(outPacket.xmpXml!)).toBe(expectedXmp);
    expect(Array.from(outPacket.iccProfile!)).toEqual(Array.from(expectedIcc));
  });

  it("3. Edited Outbox export splices full preserved EXIF/XMP/ICC/IPTC with Orientation=1 and falls back to extracting from fullRes JPEG bytes when packet is absent", async () => {
    const richTiff = buildSimpleTiff({
      ifd0: [
        { tag: 0x010f, type: 2, count: 6, valueBytes: ascii0("Nikon") },
        { tag: 0x0110, type: 2, count: 10, valueBytes: ascii0("NIKON Z 8") },
        { tag: 0x0112, type: 3, count: 1, valueBytes: u16(8) },
      ],
      exifIfd: [
        { tag: 0x9011, type: 2, count: 7, valueBytes: ascii0("+02:00") },
        { tag: 0xa434, type: 2, count: 22, valueBytes: ascii0("NIKKOR Z 24-70mm f/2.8") },
      ],
    });
    const xmp = '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF/></x:xmpmeta>';
    const baseJpeg = buildMinimalJpeg(8256, 5504);
    const srcJpeg = concatBytes(
      baseJpeg.subarray(0, 2),
      makeJpegSegment(0xe1, concatBytes(ascii("Exif\0\0"), richTiff)),
      makeJpegSegment(0xe1, concatBytes(ascii("http://ns.adobe.com/xap/1.0/\0"), ascii(xmp))),
      baseJpeg.subarray(2)
    );

    const editedPhoto: PhotoRecord = {
      id: "edited-z8",
      fileName: "DSC_0001.JPG",
      filePath: "browser://edited-z8/DSC_0001.JPG",
      folderPath: "Local Browser Import",
      width: 8256,
      height: 5504,
      fileSize: srcJpeg.byteLength,
      format: "jpeg",
      capturedAt: "2026-09-01T10:00:00Z",
      importedAt: "2026-09-01T10:05:00Z",
      rating: 0,
      flag: "pick",
      colorLabel: "none",
      keywords: [],
      isVirtualCopy: false,
      parentPhotoId: null,
      copyName: null,
      stackId: null,
      edits: { ...DEFAULT_EDIT_SETTINGS, exposure: 0.5 },
      exif: { cameraMake: "Nikon", cameraModel: "NIKON Z 8", lens: null, iso: 100, shutterSpeed: "1/1000", aperture: 2.8, focalLength: 50 },
    };

    const renderedJpeg = buildMinimalJpeg(8256, 5504);
    vi.spyOn(blobExporter, "renderEditedBlob").mockResolvedValue({
      blob: new Blob([renderedJpeg], { type: "image/jpeg" }),
      width: 8256,
      height: 5504,
    });

    const backend = {
      getPhotoFullResPreview: vi.fn().mockResolvedValue({
        photoId: editedPhoto.id,
        dataUrl: bytesToDataUrl(srcJpeg),
        width: 8256,
        height: 5504,
        mimeType: "image/jpeg",
      }),
      // Return null to verify fallback extraction directly from fullRes JPEG bytes!
      getPhotoOriginalMetadata: vi.fn().mockResolvedValue(null),
      getPhotoPreview: vi.fn(),
    } as unknown as BackendService;

    const outBlob = await renderBrowserEditedJpeg(editedPhoto, backend, 98);
    expect(backend.getPhotoFullResPreview).toHaveBeenCalledWith("edited-z8", { forExport: true });
    const outPacket = extractOriginalMetadataPacket(await readBlobBytes(outBlob));
    expect(outPacket.exifTiff).not.toBeNull();
    expect(readTiffOrientation(outPacket.exifTiff!)).toBe(1); // Normalized to 1 for rendered pixels!
    expect(readTiffAscii(outPacket.exifTiff!, 0x010f)).toBe("Nikon");
    expect(readTiffAscii(outPacket.exifTiff!, 0xa434, true)).toBe("NIKKOR Z 24-70mm f/2.8");
    expect(readTiffAscii(outPacket.exifTiff!, 0x9011, true)).toBe("+02:00");
    expect(new TextDecoder().decode(outPacket.xmpXml!)).toBe(xmp);
  });

  it("4. reclaimProcessedPhotoCache protects local originals and only deletes raw_originals for cloud-backed Drive photos", async () => {
    const fakeIdb = createFakeIndexedDb();
    Object.defineProperty(globalThis, "indexedDB", { value: fakeIdb.factory, configurable: true });

    await saveRawOriginalToIdb("local-1", new Blob([new Uint8Array(512)]), {
      fileName: "LOCAL.JPG",
      ext: "jpg",
      byteLength: 512,
    });
    await saveRawOriginalToIdb("drive-1", new Blob([new Uint8Array(512)]), {
      fileName: "DRIVE.CR3",
      ext: "cr3",
      byteLength: 512,
    });

    // Local import (no isCloudBacked or isCloudBacked: false) MUST remain intact!
    await reclaimProcessedPhotoCache("local-1");
    await reclaimProcessedPhotoCache("local-1", { isCloudBacked: false });
    expect(await loadRawOriginalFromIdb("local-1")).not.toBeNull();

    // Cloud-backed Google Drive photo is safely reclaimed!
    await reclaimProcessedPhotoCache("drive-1", { isCloudBacked: true });
    expect(await loadRawOriginalFromIdb("drive-1")).toBeNull();
  });

  it("5. Pre-v0.80.0 photo lazy backfill via getPhotoOriginalMetadata + OUTBOX_FULLRES_MIGRATION_KEY bumped to v080", async () => {
    expect(OUTBOX_FULLRES_MIGRATION_KEY).toBe("dk_outbox_fullres_meta_v080");

    const fakeIdb = createFakeIndexedDb();
    Object.defineProperty(globalThis, "indexedDB", { value: fakeIdb.factory, configurable: true });

    const legacyTiff = buildSimpleTiff({
      ifd0: [{ tag: 0x010f, type: 2, count: 5, valueBytes: ascii0("Sony") }],
    });
    const baseJpeg = buildMinimalJpeg(6000, 4000);
    const legacyJpeg = concatBytes(
      baseJpeg.subarray(0, 2),
      makeJpegSegment(0xe1, concatBytes(ascii("Exif\0\0"), legacyTiff)),
      baseJpeg.subarray(2)
    );

    // Seed ONLY raw_originals (simulate pre-v0.80.0 import before raw_metadata existed)
    await saveRawOriginalToIdb("legacy-sony", new Blob([legacyJpeg], { type: "image/jpeg" }), {
      fileName: "DSC00001.JPG",
      ext: "jpg",
      byteLength: legacyJpeg.byteLength,
    });

    const photo: PhotoRecord = {
      id: "legacy-sony",
      fileName: "DSC00001.JPG",
      filePath: "browser://legacy-sony/DSC00001.JPG",
      folderPath: "Local Browser Import",
      width: 6000,
      height: 4000,
      fileSize: legacyJpeg.byteLength,
      format: "jpeg",
      capturedAt: "2026-01-01T00:00:00Z",
      importedAt: "2026-01-01T00:00:00Z",
      rating: 0,
      flag: "none",
      colorLabel: "none",
      keywords: [],
      isVirtualCopy: false,
      parentPhotoId: null,
      copyName: null,
      stackId: null,
      edits: { ...DEFAULT_EDIT_SETTINGS },
      exif: { cameraMake: "Sony", cameraModel: "ILCE-7M4", lens: null, iso: 100, shutterSpeed: "1/250", aperture: 2.0, focalLength: 35 },
    };

    const fakeState = {
      catalog: [photo],
      ensureInitialized: vi.fn(async () => {}),
      getImportedMediaAsync: vi.fn(async () => null),
      persist: vi.fn(),
    } as unknown as BrowserBackendState;

    const catalogMethods = createBrowserCatalogMethods(fakeState);
    const packet = await catalogMethods.getPhotoOriginalMetadata!("legacy-sony");
    expect(packet?.exifTiff).not.toBeNull();
    expect(readTiffAscii(packet!.exifTiff!, 0x010f)).toBe("Sony");

    // Verify it was also persisted into raw_metadata for subsequent calls
    const persisted = await loadOriginalMetadataFromIdb("legacy-sony");
    expect(persisted?.exifTiff).not.toBeNull();
  });

  it("6. resolveBrowserFullResZoomPreview({ forExport: true }) bypasses zoom-capped cache entries", async () => {
    const fakeIdb = createFakeIndexedDb();
    Object.defineProperty(globalThis, "indexedDB", { value: fakeIdb.factory, configurable: true });

    const fullJpeg = buildMinimalJpeg(9000, 6000);
    await saveRawOriginalToIdb("hi-res-1", new Blob([fullJpeg], { type: "image/jpeg" }), {
      fileName: "A7R5_001.JPG",
      ext: "jpg",
      byteLength: fullJpeg.byteLength,
    });

    const photo: PhotoRecord = {
      id: "hi-res-1",
      fileName: "A7R5_001.JPG",
      filePath: "browser://hi-res-1/A7R5_001.JPG",
      folderPath: "Local Browser Import",
      width: 9000,
      height: 6000,
      fileSize: fullJpeg.byteLength,
      format: "jpeg",
      capturedAt: "2026-09-01T10:00:00Z",
      importedAt: "2026-09-01T10:00:00Z",
      rating: 0,
      flag: "pick",
      colorLabel: "none",
      keywords: [],
      isVirtualCopy: false,
      parentPhotoId: null,
      copyName: null,
      stackId: null,
      edits: { ...DEFAULT_EDIT_SETTINGS },
      exif: { cameraMake: "Sony", cameraModel: "ILCE-7RM5", lens: null, iso: 100, shutterSpeed: "1/500", aperture: 2.8, focalLength: 50 },
    };

    const fakeState = {
      catalog: [photo],
      getImportedMediaAsync: vi.fn(async () => ({
        thumbnailDataUrl: "data:image/jpeg;base64,AA==",
        previewDataUrl: "data:image/jpeg;base64,AA==",
        width: 2048,
        height: 1365,
        mimeType: "image/jpeg",
        orientation: 1,
      })),
      persist: vi.fn(),
    } as unknown as BrowserBackendState;

    const exportRes = await resolveBrowserFullResZoomPreview(fakeState, photo, { forExport: true });
    expect(exportRes).not.toBeNull();
    expect(exportRes!.width).toBe(9000);
    expect(exportRes!.height).toBe(6000);
  });

  it("7. Manual browser export (exportPhoto & exportBatch) uses full-res source and splices full preserved EXIF/XMP/ICC into JPEG exports", async () => {
    const fakeIdb = createFakeIndexedDb();
    Object.defineProperty(globalThis, "indexedDB", { value: fakeIdb.factory, configurable: true });

    const richTiff = buildSimpleTiff({
      ifd0: [
        { tag: 0x010f, type: 2, count: 6, valueBytes: ascii0("Leica") },
        { tag: 0x0110, type: 2, count: 9, valueBytes: ascii0("LEICA Q3") },
        { tag: 0x0112, type: 3, count: 1, valueBytes: u16(6) },
      ],
      exifIfd: [
        { tag: 0xa434, type: 2, count: 20, valueBytes: ascii0("SUMMILUX 28mm f/1.7") },
      ],
    });
    const xmp = '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF><rdf:Description dc:creator="Studio"/></rdf:RDF></x:xmpmeta>';
    const baseJpeg = buildMinimalJpeg(9000, 6000);
    const fullJpeg = concatBytes(
      baseJpeg.subarray(0, 2),
      makeJpegSegment(0xe1, concatBytes(ascii("Exif\0\0"), richTiff)),
      makeJpegSegment(0xe1, concatBytes(ascii("http://ns.adobe.com/xap/1.0/\0"), ascii(xmp))),
      baseJpeg.subarray(2)
    );

    await saveRawOriginalToIdb("manual-q3", new Blob([fullJpeg], { type: "image/jpeg" }), {
      fileName: "L1000001.JPG",
      ext: "jpg",
      byteLength: fullJpeg.byteLength,
    });
    await saveOriginalMetadataToIdb(
      "manual-q3",
      extractOriginalMetadataPacket(fullJpeg, "L1000001.JPG")
    );

    const photo: PhotoRecord = {
      id: "manual-q3",
      fileName: "L1000001.JPG",
      filePath: "browser://manual-q3/L1000001.JPG",
      folderPath: "Local Browser Import",
      width: 9000,
      height: 6000,
      fileSize: fullJpeg.byteLength,
      format: "jpeg",
      capturedAt: "2026-09-01T10:00:00Z",
      importedAt: "2026-09-01T10:00:00Z",
      rating: 5,
      flag: "pick",
      colorLabel: "none",
      keywords: [],
      isVirtualCopy: false,
      parentPhotoId: null,
      copyName: null,
      stackId: null,
      edits: { ...DEFAULT_EDIT_SETTINGS, contrast: 12 },
      exif: { cameraMake: "Leica", cameraModel: "LEICA Q3", lens: "SUMMILUX 28mm f/1.7", iso: 100, shutterSpeed: "1/1000", aperture: 1.7, focalLength: 28 },
    };

    const previewOnlyUrl = "data:image/jpeg;base64,SMALL_2048_PREVIEW";
    const fakeState = {
      catalog: [photo],
      ensureInitialized: vi.fn(async () => {}),
      getImportedMediaAsync: vi.fn(async () => ({
        thumbnailDataUrl: previewOnlyUrl,
        previewDataUrl: previewOnlyUrl,
        width: 2048,
        height: 1365,
        mimeType: "image/jpeg",
        orientation: 1,
      })),
      persist: vi.fn(),
    } as unknown as BrowserBackendState;

    const bareRendered = buildMinimalJpeg(9000, 6000);
    const renderSpy = vi
      .spyOn(webglRenderer, "renderEditedBlob")
      .mockResolvedValue({
        blob: new Blob([bareRendered], { type: "image/jpeg" }),
        width: 9000,
        height: 6000,
      });

    const deliveredBlobs: Blob[] = [];
    vi.spyOn(mobileShareExport, "deliverBrowserExport").mockImplementation(async (blob) => {
      deliveredBlobs.push(blob);
      return "downloaded";
    });
    vi.spyOn(mobileShareExport, "triggerBrowserDownload").mockImplementation((blob) => {
      deliveredBlobs.push(blob);
    });

    const exportMethods = createBrowserExportMethods(fakeState);
    const res = await exportMethods.exportPhoto("manual-q3", {
      format: "jpeg",
      quality: 98,
      outputPath: "L1000001_edited.jpg",
      includeExif: true,
    });

    expect(res.width).toBe(9000);
    expect(res.height).toBe(6000);
    // Must use full-res original URL, NOT the 2048px preview!
    expect(renderSpy.mock.calls[0][0]).not.toBe(previewOnlyUrl);
    expect(deliveredBlobs.length).toBe(1);

    const exportedPacket = extractOriginalMetadataPacket(await readBlobBytes(deliveredBlobs[0]));
    expect(exportedPacket.exifTiff).not.toBeNull();
    expect(readTiffOrientation(exportedPacket.exifTiff!)).toBe(1);
    expect(readTiffAscii(exportedPacket.exifTiff!, 0x010f)).toBe("Leica");
    expect(readTiffAscii(exportedPacket.exifTiff!, 0xa434, true)).toBe("SUMMILUX 28mm f/1.7");
    expect(new TextDecoder().decode(exportedPacket.xmpXml!)).toBe(xmp);

    // Also verify exportBatch splices preserved metadata!
    const batchRes = await exportMethods.exportBatch({
      photoIds: ["manual-q3"],
      format: "jpeg",
      quality: 98,
      maxEdge: null,
      outputDir: "Exports",
      namingTemplate: "{original}_batch",
      includeExif: true,
    });
    expect(batchRes.succeededCount).toBe(1);
    expect(deliveredBlobs.length).toBe(2);
    const batchPacket = extractOriginalMetadataPacket(await readBlobBytes(deliveredBlobs[1]));
    expect(readTiffAscii(batchPacket.exifTiff!, 0x010f)).toBe("Leica");
    expect(new TextDecoder().decode(batchPacket.xmpXml!)).toBe(xmp);
  });
});
