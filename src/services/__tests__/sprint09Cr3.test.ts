import { describe, expect, it } from "vitest";
import {
  BUILTIN_SMART_COLLECTIONS,
  createBrowserBackend,
  evaluateSmartCollection,
  fallbackParseCr3Buffer,
  parseXmpSidecar,
  registerCr3Parser,
  serializePhotoToXmp,
} from "../backend";
import {
  CAMERA_PROFILES,
  RAW_FORMATS,
  areEditsEqual,
  createDefaultEditSettings,
  hasEdits,
  isRawFormat,
  normalizeCameraProfile,
  normalizeEditSettings,
} from "../../types/darkknight";
import {
  applyCameraProfileToRgb,
  applyEditSettingsToRgb,
  applyFullPipelineToRgba,
  getCameraProfileCode,
} from "../../engine/colorPipeline";
import { DEMO_PHOTO_SPECS } from "../demoGallery";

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

// Minimal synthetic ISOBMFF Canon EOS R50 .CR3 binary builder for browser import tests
function u32be(v: number): Uint8Array {
  return new Uint8Array([
    (v >>> 24) & 0xff,
    (v >>> 16) & 0xff,
    (v >>> 8) & 0xff,
    v & 0xff,
  ]);
}

function asciiBytes(str: string): Uint8Array {
  const out = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i);
  return out;
}

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

function makeIsoBox(type: string, payload: Uint8Array): Uint8Array {
  return concatBytes(u32be(8 + payload.length), asciiBytes(type), payload);
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function buildMinimalTiffLE(
  entries: Array<{
    tag: number;
    type: number;
    count: number;
    valueBytes: Uint8Array;
  }>
): Uint8Array {
  // Header (8) + count (2) + entries (12*n) + nextIFD (4) + heap
  const headerSize = 8;
  const ifdSize = 2 + entries.length * 12 + 4;
  let heapOffset = headerSize + ifdSize;
  const heapParts: Uint8Array[] = [];
  const ifdEntries = new Uint8Array(entries.length * 12);
  const dv = new DataView(ifdEntries.buffer);

  entries.forEach((entry, idx) => {
    const off = idx * 12;
    dv.setUint16(off, entry.tag, true);
    dv.setUint16(off + 2, entry.type, true);
    dv.setUint32(off + 4, entry.count, true);
    if (entry.valueBytes.length <= 4) {
      ifdEntries.set(entry.valueBytes, off + 8);
    } else {
      dv.setUint32(off + 8, heapOffset, true);
      heapParts.push(entry.valueBytes);
      heapOffset += entry.valueBytes.length;
    }
  });

  const header = new Uint8Array([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00]);
  const countBuf = new Uint8Array(2);
  new DataView(countBuf.buffer).setUint16(0, entries.length, true);
  const nextIfd = new Uint8Array(4);
  return concatBytes(header, countBuf, ifdEntries, nextIfd, ...heapParts);
}

function makeTinyValidJpeg(width = 64, height = 48): Uint8Array {
  // Minimal JPEG SOI + SOF0 (width/height) + EOI
  const sof0 = new Uint8Array([
    0xff, 0xc0, 0x00, 0x0b, 0x08,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x01, 0x01, 0x11, 0x00,
  ]);
  return concatBytes(new Uint8Array([0xff, 0xd8]), sof0, new Uint8Array([0xff, 0xd9]));
}

function buildSyntheticEosR50Cr3(): Uint8Array {
  const ftyp = makeIsoBox("ftyp", concatBytes(asciiBytes("crx "), u32be(0), asciiBytes("crx isom")));

  const str0 = (s: string) => asciiBytes(s + "\0");
  const ratLE = (num: number, den: number) => {
    const b = new Uint8Array(8);
    const dv = new DataView(b.buffer);
    dv.setUint32(0, num, true);
    dv.setUint32(4, den, true);
    return b;
  };
  const u16le = (v: number) => {
    const b = new Uint8Array(2);
    new DataView(b.buffer).setUint16(0, v, true);
    return b;
  };

  const cmt1 = makeIsoBox(
    "CMT1",
    buildMinimalTiffLE([
      { tag: 0x010f, type: 2, count: 6, valueBytes: str0("Canon") },
      { tag: 0x0110, type: 2, count: 14, valueBytes: str0("Canon EOS R50") },
    ])
  );

  const lensStr = "RF-S18-45mm F4.5-6.3 IS STM";
  const dateStr = "2026:10:05 16:30:00";
  const cmt2 = makeIsoBox(
    "CMT2",
    buildMinimalTiffLE([
      { tag: 0x829a, type: 5, count: 1, valueBytes: ratLE(1, 500) },
      { tag: 0x829d, type: 5, count: 1, valueBytes: ratLE(56, 10) },
      { tag: 0x8827, type: 3, count: 1, valueBytes: u16le(200) },
      { tag: 0x9003, type: 2, count: dateStr.length + 1, valueBytes: str0(dateStr) },
      { tag: 0x920a, type: 5, count: 1, valueBytes: ratLE(35, 1) },
      { tag: 0xa434, type: 2, count: lensStr.length + 1, valueBytes: str0(lensStr) },
    ])
  );

  const thmb = makeIsoBox("THMB", concatBytes(new Uint8Array(16), makeTinyValidJpeg(160, 120)));
  const metaUuid = makeIsoBox(
    "uuid",
    concatBytes(hexToBytes("85c0b687820f11e08111f4ce462b6a48"), cmt1, cmt2, thmb)
  );
  const moov = makeIsoBox("moov", metaUuid);

  const prvw = makeIsoBox("PRVW", concatBytes(new Uint8Array(16), makeTinyValidJpeg(1620, 1080)));
  const prvwUuid = makeIsoBox(
    "uuid",
    concatBytes(hexToBytes("eaf42b5e1c984b88b9fbb7dc406e4d16"), new Uint8Array(8), prvw)
  );

  return concatBytes(ftyp, moov, prvwUuid);
}

describe("Sprint 9 — Canon .CR3 Format Detection & EOS R50 Demo Sample", () => {
  it("recognizes cr3 across RAW_FORMATS and isRawFormat() case-insensitively", () => {
    expect(RAW_FORMATS).toContain("cr3");
    expect(isRawFormat("cr3")).toBe(true);
    expect(isRawFormat("CR3")).toBe(true);
    expect(isRawFormat(".cr3")).toBe(true);
    expect(isRawFormat("dng")).toBe(true);
    expect(isRawFormat("jpeg")).toBe(false);
    expect(isRawFormat(null)).toBe(false);
    expect(isRawFormat(undefined)).toBe(false);
  });

  it("retains exactly 6 Demo Sample Gallery photos with upgraded Canon EOS R50 CR3 record", () => {
    expect(DEMO_PHOTO_SPECS.length).toBe(6);
    const r50 = DEMO_PHOTO_SPECS.find((p) => p.id === "demo-05-atrium-geometry");
    expect(r50).toBeDefined();
    expect(r50!.fileName).toBe("DK_005_Atrium_R50.CR3");
    expect(r50!.format).toBe("cr3");
    expect(r50!.width).toBe(1000);
    expect(r50!.height).toBe(1000);
    expect(r50!.exif).toEqual({
      cameraMake: "Canon",
      cameraModel: "Canon EOS R50",
      lens: "RF-S18-45mm F4.5-6.3 IS STM",
      iso: 200,
      shutterSpeed: "1/500",
      aperture: 5.6,
      focalLength: 35,
      asShotKelvin: 5600,
    });
  });

  it("matches DK_005_Atrium_R50.CR3 in built-in Unedited RAWs Smart Collection (1 initially, 0 once edited)", async () => {
    const storage = new MemoryStorage();
    const backend = createBrowserBackend({ storage, autoSeed: true });
    const photos = await backend.listPhotos();
    expect(photos.length).toBe(6);

    const smartBefore = await backend.listSmartCollections();
    const uneditedRawsBefore = smartBefore.find(
      (sc) => sc.id === "smart-unedited-raws"
    )!;
    expect(uneditedRawsBefore.photoCount).toBe(1);

    const matched = await backend.listPhotos({
      smartCollectionId: "smart-unedited-raws",
    });
    expect(matched.map((p) => p.fileName)).toEqual(["DK_005_Atrium_R50.CR3"]);

    // Applying a Camera Profile counts as a Develop edit -> Unedited RAWs drops to 0
    await backend.updatePhotoEdits(matched[0].id, {
      ...createDefaultEditSettings(),
      cameraProfile: "portrait",
    });

    const smartAfter = await backend.listSmartCollections();
    expect(
      smartAfter.find((sc) => sc.id === "smart-unedited-raws")?.photoCount
    ).toBe(0);

    // Resetting restores cameraProfile to standard -> Unedited RAWs returns to 1
    const reset = await backend.resetPhotoEdits(matched[0].id);
    expect(reset.edits.cameraProfile).toBe("standard");
    expect(hasEdits(reset.edits)).toBe(false);

    const smartReset = await backend.listSmartCollections();
    expect(
      smartReset.find((sc) => sc.id === "smart-unedited-raws")?.photoCount
    ).toBe(1);
  });
});

describe("Sprint 9 — Camera Color Profiles Schema & Engine Math", () => {
  it("normalizes legacy edits to standard, tracks hasEdits & areEditsEqual, and round-trips XMP", async () => {
    const legacy = normalizeEditSettings({ exposure: 0 });
    expect(legacy.cameraProfile).toBe("standard");
    expect(hasEdits(legacy)).toBe(false);

    expect(normalizeCameraProfile("MONOCHROME")).toBe("monochrome");
    expect(normalizeCameraProfile("unknown-profile")).toBe("standard");
    expect(CAMERA_PROFILES).toEqual([
      "standard",
      "portrait",
      "landscape",
      "neutral",
      "monochrome",
    ]);

    const mono = normalizeEditSettings({ cameraProfile: "monochrome" });
    expect(hasEdits(mono)).toBe(true);
    expect(areEditsEqual(legacy, mono)).toBe(false);

    // XMP sidecar round-trip preserves cameraProfile
    const storage = new MemoryStorage();
    const backend = createBrowserBackend({ storage, autoSeed: true });
    const [photo] = await backend.listPhotos();
    const updated = await backend.updatePhotoEdits(photo.id, {
      ...createDefaultEditSettings(),
      cameraProfile: "landscape",
    });
    const xmp = serializePhotoToXmp(updated);
    expect(xmp).toContain('crs:CameraProfile="landscape"');
    const parsed = parseXmpSidecar(xmp);
    expect(parsed.edits?.cameraProfile).toBe("landscape");
  });

  it("evaluates standard as exact identity, monochrome as Rec.709 grayscale (R==G==B), and landscape with boosted chroma/contrast", () => {
    expect(getCameraProfileCode("standard")).toBe(0);
    expect(getCameraProfileCode("portrait")).toBe(1);
    expect(getCameraProfileCode("landscape")).toBe(2);
    expect(getCameraProfileCode("neutral")).toBe(3);
    expect(getCameraProfileCode("monochrome")).toBe(4);

    // 1. Standard is exact identity
    const [sr, sg, sb] = applyCameraProfileToRgb(0.72, 0.35, 0.18, "standard");
    expect(sr).toBe(0.72);
    expect(sg).toBe(0.35);
    expect(sb).toBe(0.18);

    // 2. Monochrome yields exact R == G == B in both single-pixel & full RGBA pipeline
    const [mr, mg, mb] = applyEditSettingsToRgb(0.82, 0.31, 0.19, {
      ...createDefaultEditSettings(),
      cameraProfile: "monochrome",
    });
    expect(mr).toBeCloseTo(mg, 6);
    expect(mg).toBeCloseTo(mb, 6);

    const src = new Uint8ClampedArray([210, 80, 48, 255, 45, 190, 110, 255]);
    const dst = new Uint8ClampedArray(8);
    applyFullPipelineToRgba(src, 2, 1, dst, 2, 1, {
      ...createDefaultEditSettings(),
      cameraProfile: "monochrome",
    });
    expect(dst[0]).toBe(dst[1]);
    expect(dst[1]).toBe(dst[2]);
    expect(dst[4]).toBe(dst[5]);
    expect(dst[5]).toBe(dst[6]);

    // 3. Landscape increases color saturation (chroma spread) relative to Standard
    const inCol: [number, number, number] = [0.65, 0.42, 0.30];
    const [lr, lg, lb] = applyCameraProfileToRgb(inCol[0], inCol[1], inCol[2], "landscape");
    const origChroma = Math.max(...inCol) - Math.min(...inCol);
    const landChroma = Math.max(lr, lg, lb) - Math.min(lr, lg, lb);
    expect(landChroma).toBeGreaterThan(origChroma);

    // 4. Portrait warms skin-tone balance (R rises relative to B)
    const [pr, , pb] = applyCameraProfileToRgb(0.5, 0.5, 0.5, "portrait");
    expect(pr).toBeGreaterThan(pb);

    // 5. Neutral flattens contrast (pulls bright highlights closer to midgray)
    const [nr] = applyCameraProfileToRgb(0.85, 0.85, 0.85, "neutral");
    expect(nr).toBeLessThan(0.85);
  });
});

describe("Sprint 9 — Browser Real .CR3 File Import & Reload Persistence", () => {
  it("imports a real-structure synthetic Canon EOS R50 .CR3 file, extracts EXIF & PRVW JPEG, and persists across reload", async () => {
    const cr3Bytes = buildSyntheticEosR50Cr3();
    const parsed = fallbackParseCr3Buffer(cr3Bytes);
    expect(parsed.isCr3).toBe(true);
    expect(parsed.exif.cameraMake).toBe("Canon");
    expect(parsed.exif.cameraModel).toBe("Canon EOS R50");
    expect(parsed.exif.lens).toBe("RF-S18-45mm F4.5-6.3 IS STM");
    expect(parsed.exif.iso).toBe(200);
    expect(parsed.exif.shutterSpeed).toBe("1/500");
    expect(parsed.exif.aperture).toBe(5.6);
    expect(parsed.exif.focalLength).toBe(35);
    expect(parsed.width).toBe(1620);
    expect(parsed.height).toBe(1080);
    expect(parsed.previewJpeg).not.toBeNull();
    expect(parsed.thumbnailJpeg).not.toBeNull();

    const storage = new MemoryStorage();
    const backend = createBrowserBackend({ storage, autoSeed: true });
    const cr3File = new File([cr3Bytes.buffer as ArrayBuffer], "IMG_R50_Test.CR3", {
      type: "image/x-canon-cr3",
    });
    const unsupportedFile = new File(["hello"], "notes.txt", {
      type: "text/plain",
    });

    const res = await backend.importBrowserFiles([cr3File, unsupportedFile]);
    expect(res.importedCount).toBe(1);
    expect(res.skippedCount).toBe(1);
    expect(res.photos.length).toBe(1);

    const imported = res.photos[0];
    expect(imported.fileName).toBe("IMG_R50_Test.CR3");
    expect(imported.format).toBe("cr3");
    expect(imported.width).toBe(1620);
    expect(imported.height).toBe(1080);
    expect(imported.exif.cameraModel).toBe("Canon EOS R50");

    // Matches Unedited RAWs Smart Collection (now 2: demo CR3 + imported CR3)
    const uneditedRawsRule = BUILTIN_SMART_COLLECTIONS.find(
      (s) => s.id === "smart-unedited-raws"
    )!;
    expect(evaluateSmartCollection(imported, uneditedRawsRule)).toBe(true);

    // Reload persistence: new backend instance restores photo, EXIF, and embedded preview!
    const reloaded = createBrowserBackend({ storage, autoSeed: true });
    const allAfterReload = await reloaded.listPhotos();
    expect(allAfterReload.length).toBe(7);
    const restored = allAfterReload.find((p) => p.id === imported.id)!;
    expect(restored.fileName).toBe("IMG_R50_Test.CR3");
    expect(restored.format).toBe("cr3");
    expect(restored.exif.cameraModel).toBe("Canon EOS R50");

    const preview = await reloaded.getPhotoPreview(restored.id);
    expect(preview.dataUrl.startsWith("data:image/jpeg;base64,")).toBe(true);
    expect(preview.width).toBe(1620);
    expect(preview.height).toBe(1080);

    // Pluggable hook registration works cleanly and resets cleanly (distinct bytes so exact-byte dedupe doesn't skip)
    let hookCalled = false;
    registerCr3Parser((buf) => {
      hookCalled = true;
      return fallbackParseCr3Buffer(buf);
    });
    const hookBytes = new Uint8Array(cr3Bytes.byteLength + 1);
    hookBytes.set(cr3Bytes, 0);
    hookBytes[cr3Bytes.byteLength] = 0x00;
    const hookFile = new File([hookBytes.buffer as ArrayBuffer], "IMG_R50_HookTest.CR3", {
      type: "image/x-canon-cr3",
    });
    await reloaded.importBrowserFiles([hookFile]);
    expect(hookCalled).toBe(true);
    registerCr3Parser(null);
  });
});
