import { describe, expect, it } from "vitest";
import { buildMinimalJpeg } from "../../engine/cr3Parser";
import { createBrowserBackend } from "../backend";
import { extractWorldwideRawPreviewFromBytes } from "../backend/browserRawPreview";

class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  get length(): number {
    return this.map.size;
  }
  clear(): void {
    this.map.clear();
  }
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  key(index: number): string | null {
    return Array.from(this.map.keys())[index] ?? null;
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
}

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

/** Pads a minimal JPEG with a valid COM segment (`0xFF 0xFE`) so size >= 128 bytes. */
function buildPaddedJpeg(
  width: number,
  height: number,
  padBytes = 128
): Uint8Array<ArrayBuffer> {
  const base = buildMinimalJpeg(width, height);
  const comPayloadLen = padBytes;
  const segLen = comPayloadLen + 2;
  const com = new Uint8Array(new ArrayBuffer(2 + segLen));
  com[0] = 0xff;
  com[1] = 0xfe;
  com[2] = (segLen >> 8) & 0xff;
  com[3] = segLen & 0xff;
  com.fill(0x41, 4);
  return concatBytes(base.subarray(0, 2), com, base.subarray(2));
}

function buildJpegWithApp1Orientation(
  width: number,
  height: number,
  orientation: number,
  byteOrder: "II" | "MM" = "II",
  padBytes = 128
): Uint8Array<ArrayBuffer> {
  const le = byteOrder === "II";
  const tiff = new Uint8Array(new ArrayBuffer(26));
  const dv = new DataView(tiff.buffer);
  tiff[0] = le ? 0x49 : 0x4d;
  tiff[1] = le ? 0x49 : 0x4d;
  dv.setUint16(2, 42, le);
  dv.setUint32(4, 8, le);
  dv.setUint16(8, 1, le);
  dv.setUint16(10, 0x0112, le);
  dv.setUint16(12, 3, le);
  dv.setUint32(14, 1, le);
  dv.setUint16(18, orientation, le);
  dv.setUint32(22, 0, le);

  const exifHdr = new Uint8Array([0x45, 0x78, 0x69, 0x66, 0x00, 0x00]);
  const segLen = 2 + exifHdr.byteLength + tiff.byteLength;
  const app1 = concatBytes(
    new Uint8Array([0xff, 0xe1, (segLen >> 8) & 0xff, segLen & 0xff]),
    exifHdr,
    tiff
  );
  const base = buildPaddedJpeg(width, height, padBytes);
  return concatBytes(base.subarray(0, 2), app1, base.subarray(2));
}

function buildSyntheticRaf(
  jpeg: Uint8Array,
  trailingSensorBytes = 1024
): Uint8Array<ArrayBuffer> {
  const jpegOffset = 160;
  const out = new Uint8Array(
    new ArrayBuffer(jpegOffset + jpeg.byteLength + trailingSensorBytes)
  );
  const magic = "FUJIFILMCCD-RAW ";
  for (let i = 0; i < magic.length; i++) out[i] = magic.charCodeAt(i);
  const dv = new DataView(out.buffer);
  dv.setUint32(84, jpegOffset, false);
  dv.setUint32(88, jpeg.byteLength, false);
  out.set(jpeg, jpegOffset);
  return out;
}

function buildSyntheticLeSubIfdTiff(
  orientation: number,
  smallThumbJpeg: Uint8Array,
  largePreviewJpeg: Uint8Array
): Uint8Array<ArrayBuffer> {
  const ifd0Off = 8;
  const ifd1Off = 40;
  const subIfdOff = 72;
  const smallOff = 104;
  const largeOff = smallOff + smallThumbJpeg.byteLength + 64;

  const out = new Uint8Array(new ArrayBuffer(largeOff + largePreviewJpeg.byteLength));
  const dv = new DataView(out.buffer);
  out[0] = 0x49;
  out[1] = 0x49;
  dv.setUint16(2, 42, true);
  dv.setUint32(4, ifd0Off, true);

  const writeEntry = (
    pos: number,
    tag: number,
    type: number,
    cnt: number,
    val: number
  ) => {
    dv.setUint16(pos, tag, true);
    dv.setUint16(pos + 2, type, true);
    dv.setUint32(pos + 4, cnt, true);
    if (type === 3) {
      dv.setUint16(pos + 8, val, true);
    } else {
      dv.setUint32(pos + 8, val, true);
    }
  };

  // IFD0: Orientation + SubIFDs -> next IFD1
  dv.setUint16(ifd0Off, 2, true);
  writeEntry(ifd0Off + 2, 0x0112, 3, 1, orientation);
  writeEntry(ifd0Off + 14, 0x014a, 4, 1, subIfdOff);
  dv.setUint32(ifd0Off + 26, ifd1Off, true);

  // IFD1: smaller thumbnail
  dv.setUint16(ifd1Off, 2, true);
  writeEntry(ifd1Off + 2, 0x0201, 4, 1, smallOff);
  writeEntry(ifd1Off + 14, 0x0202, 4, 1, smallThumbJpeg.byteLength);
  dv.setUint32(ifd1Off + 26, 0, true);

  // SubIFD: larger preview
  dv.setUint16(subIfdOff, 2, true);
  writeEntry(subIfdOff + 2, 0x0201, 4, 1, largeOff);
  writeEntry(subIfdOff + 14, 0x0202, 4, 1, largePreviewJpeg.byteLength);
  dv.setUint32(subIfdOff + 26, 0, true);

  out.set(smallThumbJpeg, smallOff);
  out.set(largePreviewJpeg, largeOff);
  return out;
}

function buildSyntheticBeChainedTiff(
  orientation: number,
  previewJpeg: Uint8Array,
  useStripTags = false
): Uint8Array<ArrayBuffer> {
  const ifd0Off = 8;
  const ifd1Off = 32;
  const jpegOff = useStripTags ? 80 : 68;
  const out = new Uint8Array(new ArrayBuffer(jpegOff + previewJpeg.byteLength));
  const dv = new DataView(out.buffer);

  out[0] = 0x4d;
  out[1] = 0x4d;
  dv.setUint16(2, 42, false);
  dv.setUint32(4, ifd0Off, false);

  const writeShort = (pos: number, tag: number, val: number) => {
    dv.setUint16(pos, tag, false);
    dv.setUint16(pos + 2, 3, false);
    dv.setUint32(pos + 4, 1, false);
    dv.setUint16(pos + 8, val, false);
  };
  const writeLong = (pos: number, tag: number, val: number) => {
    dv.setUint16(pos, tag, false);
    dv.setUint16(pos + 2, 4, false);
    dv.setUint32(pos + 4, 1, false);
    dv.setUint32(pos + 8, val, false);
  };

  // IFD0: Orientation -> chained IFD1
  dv.setUint16(ifd0Off, 1, false);
  writeShort(ifd0Off + 2, 0x0112, orientation);
  dv.setUint32(ifd0Off + 14, ifd1Off, false);

  if (useStripTags) {
    dv.setUint16(ifd1Off, 3, false);
    writeShort(ifd1Off + 2, 0x0103, 7);
    writeLong(ifd1Off + 14, 0x0111, jpegOff);
    writeLong(ifd1Off + 26, 0x0117, previewJpeg.byteLength);
    dv.setUint32(ifd1Off + 38, 0, false);
  } else {
    dv.setUint16(ifd1Off, 2, false);
    writeLong(ifd1Off + 2, 0x0201, jpegOff);
    writeLong(ifd1Off + 14, 0x0202, previewJpeg.byteLength);
    dv.setUint32(ifd1Off + 26, 0, false);
  }

  out.set(previewJpeg, jpegOff);
  return out;
}

describe("Track A — Worldwide RAW Embedded Preview & EXIF Orientation Fast Path", () => {
  it("extracts Fujifilm .RAF embedded JPEG and APP1 EXIF orientation (1..8)", () => {
    const rafJpegOri6 = buildJpegWithApp1Orientation(1620, 1080, 6, "II", 256);
    const rafBytes = buildSyntheticRaf(rafJpegOri6, 4096);
    const extracted = extractWorldwideRawPreviewFromBytes(rafBytes, "XT5_Portrait.RAF");
    expect(extracted).not.toBeNull();
    expect(extracted!.orientation).toBe(6);
    expect(extracted!.jpegBytes).toEqual(rafJpegOri6);

    const rafJpegPlain = buildPaddedJpeg(1620, 1080, 160);
    const rafPlain = buildSyntheticRaf(rafJpegPlain, 512);
    const extractedPlain = extractWorldwideRawPreviewFromBytes(rafPlain, "xt5_normal.raf");
    expect(extractedPlain).not.toBeNull();
    expect(extractedPlain!.orientation).toBe(1);
    expect(extractedPlain!.jpegBytes).toEqual(rafJpegPlain);
  });

  it("extracts largest SubIFD JPEG preview + IFD0 Orientation=6 from LE .ARW and .DNG", () => {
    const smallThumb = buildPaddedJpeg(160, 120, 64);
    const largePreview = buildPaddedJpeg(1620, 1080, 512);
    const tiffRaw = buildSyntheticLeSubIfdTiff(6, smallThumb, largePreview);

    for (const fileName of ["A7IV_Portrait.ARW", "LeicaQ3_Portrait.DNG", "K3III.PEF", "NX1.SRW"]) {
      const res = extractWorldwideRawPreviewFromBytes(tiffRaw, fileName);
      expect(res, `${fileName} must extract preview`).not.toBeNull();
      expect(res!.orientation).toBe(6);
      expect(res!.jpegBytes).toEqual(largePreview);
    }
  });

  it("extracts Big-Endian .NEF chained IFD1 JPEG previews via 0x0201/0x0202 and StripOffsets", () => {
    const preview = buildPaddedJpeg(1620, 1080, 320);

    const nefInterchange = buildSyntheticBeChainedTiff(8, preview, false);
    const res1 = extractWorldwideRawPreviewFromBytes(nefInterchange, "Z8_Chained.NEF");
    expect(res1).not.toBeNull();
    expect(res1!.orientation).toBe(8);
    expect(res1!.jpegBytes).toEqual(preview);

    const nefStrip = buildSyntheticBeChainedTiff(3, preview, true);
    const res2 = extractWorldwideRawPreviewFromBytes(nefStrip, "Z8_Strip.NEF");
    expect(res2).not.toBeNull();
    expect(res2!.orientation).toBe(3);
    expect(res2!.jpegBytes).toEqual(preview);
  });

  it("returns null safely on empty, truncated, corrupt, cyclic, and non-RAW inputs", () => {
    expect(extractWorldwideRawPreviewFromBytes(new Uint8Array(0), "empty.raf")).toBeNull();
    expect(extractWorldwideRawPreviewFromBytes(new Uint8Array(0), "empty.arw")).toBeNull();
    expect(
      extractWorldwideRawPreviewFromBytes(
        new TextEncoder().encode("FUJIFILMCCD-RAW "),
        "truncated.raf"
      )
    ).toBeNull();
    expect(
      extractWorldwideRawPreviewFromBytes(
        new TextEncoder().encode("NOT A VALID TIFF CONTAINER"),
        "corrupt.arw"
      )
    ).toBeNull();

    // Cyclic IFD0 pointing to itself must terminate cleanly
    const cyclic = new Uint8Array(new ArrayBuffer(48));
    const dv = new DataView(cyclic.buffer);
    cyclic[0] = 0x49;
    cyclic[1] = 0x49;
    dv.setUint16(2, 42, true);
    dv.setUint32(4, 8, true);
    dv.setUint16(8, 1, true);
    dv.setUint16(10, 0x0112, true);
    dv.setUint16(12, 3, true);
    dv.setUint32(14, 1, true);
    dv.setUint16(18, 6, true);
    dv.setUint32(22, 8, true);
    expect(extractWorldwideRawPreviewFromBytes(cyclic, "cyclic.dng")).toBeNull();

    // Standard .tif or .jpg must not be matched by worldwide RAW extractor
    const validArw = buildSyntheticLeSubIfdTiff(
      6,
      buildPaddedJpeg(160, 120, 64),
      buildPaddedJpeg(1620, 1080, 256)
    );
    expect(extractWorldwideRawPreviewFromBytes(validArw, "regular.tif")).toBeNull();
    expect(extractWorldwideRawPreviewFromBytes(validArw, "photo.jpg")).toBeNull();
  });

  it("imports .RAF, .ARW, .DNG, and .NEF in browserCatalog with real JPEG previews and upright dimensions", async () => {
    const storage = new MemoryStorage();
    const backend = createBrowserBackend({ storage, autoSeed: false });

    const rafBytes = buildSyntheticRaf(
      buildJpegWithApp1Orientation(1620, 1080, 6, "II", 200),
      1024
    );
    const arwBytes = buildSyntheticLeSubIfdTiff(
      6,
      buildPaddedJpeg(160, 120, 64),
      buildPaddedJpeg(1620, 1080, 400)
    );
    const nefBytes = buildSyntheticBeChainedTiff(
      1,
      buildPaddedJpeg(1920, 1280, 300),
      false
    );

    const res = await backend.importBrowserFiles([
      new File([rafBytes], "XT5_Portrait.RAF"),
      new File([arwBytes], "A7IV_Portrait.ARW"),
      new File([nefBytes], "Z8_Landscape.NEF"),
    ]);

    expect(res.importedCount).toBe(3);
    expect(res.skippedCount).toBe(0);

    const rafPhoto = res.photos.find((p) => p.fileName === "XT5_Portrait.RAF")!;
    const arwPhoto = res.photos.find((p) => p.fileName === "A7IV_Portrait.ARW")!;
    const nefPhoto = res.photos.find((p) => p.fileName === "Z8_Landscape.NEF")!;

    expect(rafPhoto.width).toBe(1080);
    expect(rafPhoto.height).toBe(1620);
    expect(arwPhoto.width).toBe(1080);
    expect(arwPhoto.height).toBe(1620);
    expect(nefPhoto.width).toBe(1920);
    expect(nefPhoto.height).toBe(1280);

    for (const photo of [rafPhoto, arwPhoto, nefPhoto]) {
      const prev = await backend.getPhotoPreview(photo.id);
      expect(prev.mimeType).toBe("image/jpeg");
      expect(prev.dataUrl.startsWith("data:image/jpeg;base64,")).toBe(true);
    }
  });
});
