import { describe, expect, it } from "vitest";
import { createBrowserBackend } from "../../services/backend";
import { DEFAULT_EDIT_SETTINGS } from "../../types/darkknight";
import { parseCr3Buffer, parseTiffExifBlock } from "../cr3Parser";
import { CANON_META_UUID } from "../cr3SyntheticFixture";
import {
  clusterPhotoDuplicates,
  clusterPhotoDuplicatesAsync,
  computeDHash64,
  computeRotationFingerprint,
  rotationFingerprintDistance,
  type PerceptualHashEntry,
} from "../perceptualHash";

// ── Synthetic CR3 & TIFF builders for 0x9010 / 0x9011 / 0x9291 EXIF tags ──

function concatBytes(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const chunk of chunks) {
    out.set(chunk, pos);
    pos += chunk.byteLength;
  }
  return out;
}

function encodeAscii(str: string): Uint8Array {
  const out = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i) & 0x7f;
  return out;
}

function makeBox(type: string, payload: Uint8Array): Uint8Array {
  const total = 8 + payload.byteLength;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, total, false);
  out.set(encodeAscii(type), 4);
  out.set(payload, 8);
  return out;
}

interface SimpleTiffEntry {
  tag: number;
  type: 2 | 3 | 4;
  str?: string;
  int?: number;
}

function buildTiffBlock(entries: SimpleTiffEntry[], le = true): Uint8Array {
  const headerSize = 8;
  const dirSize = 2 + entries.length * 12 + 4;
  const dataChunks: Uint8Array[] = [];
  let nextOffset = headerSize + dirSize;
  const buf = new Uint8Array(headerSize + dirSize);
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
        view.setUint32(pos + 8, nextOffset, le);
        dataChunks.push(bytes);
        nextOffset += bytes.byteLength;
      }
    } else if (entry.type === 3) {
      view.setUint32(pos + 4, 1, le);
      view.setUint16(pos + 8, entry.int ?? 0, le);
    } else if (entry.type === 4) {
      view.setUint32(pos + 4, 1, le);
      view.setUint32(pos + 8, entry.int ?? 0, le);
    }
  });

  return concatBytes([buf, ...dataChunks]);
}

function buildCr3WithExifTags(opts: {
  byteOrder?: "II" | "MM";
  dateTimeOriginal?: string;
  dateTime?: string;
  offsetTimeOriginal?: string;
  offsetTime?: string;
  subSecTimeOriginal?: string;
  subSecTime?: string;
}): Uint8Array {
  const le = (opts.byteOrder ?? "II") === "II";
  const ftypPayload = concatBytes([
    encodeAscii("crx "),
    new Uint8Array([0, 0, 0, 1]),
    encodeAscii("crx "),
    encodeAscii("isom"),
  ]);

  const cmt1Entries: SimpleTiffEntry[] = [
    { tag: 0x010f, type: 2, str: "Canon" },
    { tag: 0x0110, type: 2, str: "Canon EOS R6 Mark II" },
    { tag: 0x0112, type: 3, int: 1 },
  ];
  if (opts.dateTime !== undefined) {
    cmt1Entries.push({ tag: 0x0132, type: 2, str: opts.dateTime });
  }

  const cmt2Entries: SimpleTiffEntry[] = [
    { tag: 0x8827, type: 3, int: 400 },
  ];
  if (opts.dateTimeOriginal !== undefined) {
    cmt2Entries.push({ tag: 0x9003, type: 2, str: opts.dateTimeOriginal });
  }
  if (opts.offsetTime !== undefined) {
    cmt2Entries.push({ tag: 0x9010, type: 2, str: opts.offsetTime });
  }
  if (opts.offsetTimeOriginal !== undefined) {
    cmt2Entries.push({ tag: 0x9011, type: 2, str: opts.offsetTimeOriginal });
  }
  if (opts.subSecTime !== undefined) {
    cmt2Entries.push({ tag: 0x9290, type: 2, str: opts.subSecTime });
  }
  if (opts.subSecTimeOriginal !== undefined) {
    cmt2Entries.push({ tag: 0x9291, type: 2, str: opts.subSecTimeOriginal });
  }
  cmt2Entries.push({ tag: 0xa002, type: 4, int: 6000 });
  cmt2Entries.push({ tag: 0xa003, type: 4, int: 4000 });

  const metaChildren = concatBytes([
    makeBox("CMT1", buildTiffBlock(cmt1Entries, le)),
    makeBox("CMT2", buildTiffBlock(cmt2Entries, le)),
  ]);
  const uuidBox = makeBox("uuid", concatBytes([CANON_META_UUID, metaChildren]));
  const moovBox = makeBox("moov", uuidBox);
  return concatBytes([makeBox("ftyp", ftypPayload), moovBox]);
}

// ── Synthetic RGBA scene generators ──

function renderSceneRgba(
  w: number,
  h: number,
  seed: number,
  opts?: {
    deg?: number;
    panX?: number;
    panY?: number;
    exposureGain?: number;
    tint?: readonly [number, number, number];
    subjectBox?: { x0: number; y0: number; x1: number; y1: number; r: number; g: number; b: number };
  }
): Uint8ClampedArray {
  const rgba = new Uint8ClampedArray(w * h * 4);
  const cx = (w - 1) * 0.5;
  const cy = (h - 1) * 0.5;
  const deg = opts?.deg ?? 0;
  const panX = opts?.panX ?? 0;
  const panY = opts?.panY ?? 0;
  const gain = opts?.exposureGain ?? 1.0;
  const tint = opts?.tint ?? [1.0, 0.96, 0.92];
  const rad = (deg * Math.PI) / 180;
  const cosA = Math.cos(rad);
  const sinA = Math.sin(rad);

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const dx = x - cx + panX;
      const dy = y - cy + panY;
      const sx = (dx * cosA - dy * sinA) / (w * 0.5);
      const sy = (dx * sinA + dy * cosA) / (h * 0.5);

      const horizon = 0.1 * Math.sin(sx * 2.1 + seed * 1.3) + 0.04 * Math.cos(seed);
      const isSky = sy < horizon;
      const base = isSky ? 170 - (sy + 1) * 30 : 72 + (sy - horizon) * 60;
      const ridge =
        38 * Math.sin(sx * 3.2 + seed * 2.5) * Math.cos(sy * 2.8 + seed * 1.7);
      const building =
        Math.abs(sx - 0.32 * Math.sin(seed * 1.9)) < 0.2 && sy > -0.5 && sy < 0.45 ? 52 : 0;

      const l = Math.max(12, Math.min(240, base + ridge + building));
      let r = Math.max(0, Math.min(255, Math.round((l * tint[0] + (isSky ? 10 : 28)) * gain)));
      let g = Math.max(0, Math.min(255, Math.round((l * tint[1] + (isSky ? 20 : 12)) * gain)));
      let b = Math.max(0, Math.min(255, Math.round((l * tint[2] + (isSky ? 55 : -18)) * gain)));

      const sb = opts?.subjectBox;
      if (sb && x >= sb.x0 && x < sb.x1 && y >= sb.y0 && y < sb.y1) {
        r = sb.r;
        g = sb.g;
        b = sb.b;
      }

      const o = (y * w + x) * 4;
      rgba[o] = r;
      rgba[o + 1] = g;
      rgba[o + 2] = b;
      rgba[o + 3] = 255;
    }
  }
  return rgba;
}

function makeFlatNightSkyRgba(w: number, h: number, level = 8): Uint8ClampedArray {
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    rgba[i * 4] = level;
    rgba[i * 4 + 1] = level;
    rgba[i * 4 + 2] = level + 2;
    rgba[i * 4 + 3] = 255;
  }
  return rgba;
}

describe("v0.78.2 — S2-3a: Canon CR3 Timezone Offset (0x9011) & SubSec (0x9291)", () => {
  it("parses 0x9011 (+03:00) and 0x9291 (45) from CR3 CMT2 into timezone + subsec ISO timestamp", () => {
    const cr3 = buildCr3WithExifTags({
      byteOrder: "II",
      dateTimeOriginal: "2026:05:01 14:30:00",
      offsetTimeOriginal: "+03:00",
      subSecTimeOriginal: "45",
    });

    const parsed = parseCr3Buffer(cr3);
    expect(parsed.isCr3).toBe(true);
    expect(parsed.capturedAt).toBe("2026-05-01T14:30:00.45+03:00");
    expect(Date.parse(parsed.capturedAt!)).toBe(Date.parse("2026-05-01T11:30:00.450Z"));
  });

  it("parses Big-Endian CR3 with negative offset (-05:00) and 3-digit subsec (123)", () => {
    const cr3 = buildCr3WithExifTags({
      byteOrder: "MM",
      dateTimeOriginal: "2026:05:01 14:30:00",
      offsetTimeOriginal: "-05:00",
      subSecTimeOriginal: "123",
    });

    const parsed = parseCr3Buffer(cr3);
    expect(parsed.capturedAt).toBe("2026-05-01T14:30:00.123-05:00");
    expect(Date.parse(parsed.capturedAt!)).toBe(Date.parse("2026-05-01T19:30:00.123Z"));
  });

  it("falls back to 0x9010 (OffsetTime) when 0x9011 is absent or unset whitespace", () => {
    const cr3 = buildCr3WithExifTags({
      dateTimeOriginal: "2026:05:01 14:30:00",
      offsetTimeOriginal: "   :  ",
      offsetTime: "+02:00",
      subSecTimeOriginal: "08",
    });

    const parsed = parseCr3Buffer(cr3);
    expect(parsed.capturedAt).toBe("2026-05-01T14:30:00.08+02:00");
  });

  it("aligns parseTiffExifBlock (JPEG/HEIC EXIF) with parseCr3Buffer for 0x9011 + 0x9291", () => {
    const tiff = buildTiffBlock([
      { tag: 0x9003, type: 2, str: "2026:05:01 14:30:00" },
      { tag: 0x9011, type: 2, str: "+03:00" },
      { tag: 0x9291, type: 2, str: "45" },
    ]);
    const cr3 = buildCr3WithExifTags({
      dateTimeOriginal: "2026:05:01 14:30:00",
      offsetTimeOriginal: "+03:00",
      subSecTimeOriginal: "45",
    });

    const jpegExif = parseTiffExifBlock(tiff);
    const cr3Exif = parseCr3Buffer(cr3);
    expect(jpegExif.capturedAt).toBe("2026-05-01T14:30:00.45+03:00");
    expect(cr3Exif.capturedAt).toBe(jpegExif.capturedAt);
    expect(Math.abs(Date.parse(cr3Exif.capturedAt!) - Date.parse(jpegExif.capturedAt!))).toBe(0);
  });
});

describe("v0.78.2 — S2-1b: Content-Hash Exact Duplicate Short-Circuit Before isLowEntropy", () => {
  it("groups two low-entropy all-black/night-sky photos with identical contentHash as kind:'duplicate' (dist=0)", async () => {
    const w = 48;
    const h = 32;
    const darkA = makeFlatNightSkyRgba(w, h, 6);
    const darkB = makeFlatNightSkyRgba(w, h, 6);
    const fpA = computeRotationFingerprint(darkA, w, h);
    const fpB = computeRotationFingerprint(darkB, w, h);

    // Sanity: both are low-entropy and would normally be rejected without contentHash
    expect(fpA.isLowEntropy).toBe(true);
    expect(fpB.isLowEntropy).toBe(true);
    expect(rotationFingerprintDistance(fpA, fpB).dist).toBe(64);

    // With identical contentHash, rotationFingerprintDistance short-circuits before isLowEntropy
    const sharedHash = "sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";
    const direct = rotationFingerprintDistance(fpA, fpB, {
      contentHashA: sharedHash,
      contentHashB: sharedHash,
    });
    expect(direct.dist).toBe(0);
    expect(direct.isDuplicate).toBe(true);
    expect(direct.exactByteDuplicate).toBe(true);

    // Full clustering (sync & async) groups them as kind: "duplicate" with dist === 0
    const entries: PerceptualHashEntry[] = [
      {
        photoId: "night-sky-1",
        hash: computeDHash64(darkA, w, h),
        fingerprint: fpA,
        contentHash: sharedHash,
        capturedAtMs: Date.parse("2026-05-01T22:00:00Z"),
        width: 6000,
        height: 4000,
        sourceKey: "file:browser://uuid-1/IMG_0001.JPG",
      },
      {
        photoId: "night-sky-2",
        hash: computeDHash64(darkB, w, h),
        fingerprint: fpB,
        contentHash: sharedHash,
        capturedAtMs: Date.parse("2026-05-05T08:15:00Z"), // days later!
        width: 6000,
        height: 4000,
        sourceKey: "file:browser://uuid-2/IMG_0001_copy.JPG",
      },
    ];

    const syncGroups = clusterPhotoDuplicates(entries, 10);
    expect(syncGroups).toHaveLength(1);
    expect(syncGroups[0].kind).toBe("duplicate");
    expect(syncGroups[0].maxHammingDistance).toBe(0);
    expect(syncGroups[0].similarityPct).toBe(100);
    expect(syncGroups[0].photoIds).toEqual(["night-sky-1", "night-sky-2"]);

    const asyncGroups = await clusterPhotoDuplicatesAsync(entries, 10);
    expect(asyncGroups).toEqual(syncGroups);
  });

  it("still rejects two distinct low-entropy photos when contentHash differs or is absent", () => {
    const w = 48;
    const h = 32;
    const darkA = makeFlatNightSkyRgba(w, h, 6);
    const darkB = makeFlatNightSkyRgba(w, h, 14);

    const groups = clusterPhotoDuplicates(
      [
        {
          photoId: "dark-a",
          hash: computeDHash64(darkA, w, h),
          fingerprint: computeRotationFingerprint(darkA, w, h),
          contentHash: "sha256:aaaa",
          width: 6000,
          height: 4000,
        },
        {
          photoId: "dark-b",
          hash: computeDHash64(darkB, w, h),
          fingerprint: computeRotationFingerprint(darkB, w, h),
          contentHash: "sha256:bbbb",
          width: 6000,
          height: 4000,
        },
      ],
      10
    );
    expect(groups).toHaveLength(0);
  });

  it("clusters two Browser catalog photos sharing a contentHash despite distinct browser://<uuid> paths", async () => {
    const backend = createBrowserBackend({ storage: null, autoSeed: false });
    const sharedHash = "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    const baseExif = {
      cameraMake: "Canon",
      cameraModel: "Canon EOS R6",
      lens: null,
      iso: 100,
      shutterSpeed: "1/500",
      aperture: 4,
      focalLength: 50,
    };
    const backup = {
      format: "darkknight-catalog-backup",
      schemaVersion: 1,
      exportedAt: "2026-05-02T10:00:00Z",
      photos: [
        {
          id: "photo-hash-1",
          filePath: "browser://uuid-aaa-111/IMG_9001.JPG",
          fileName: "IMG_9001.JPG",
          folderPath: "Browser Imports",
          width: 4000,
          height: 2667,
          fileSize: 120_000,
          format: "jpeg",
          capturedAt: "2026-05-01T14:30:00.45+03:00",
          capturedAtSource: "exif" as const,
          contentHash: sharedHash,
          importedAt: "2026-05-01T15:00:00Z",
          rating: 0,
          flag: "none" as const,
          colorLabel: "none" as const,
          exif: baseExif,
          edits: { ...DEFAULT_EDIT_SETTINGS },
          isVirtualCopy: false,
          parentPhotoId: null,
          copyName: null,
        },
        {
          id: "photo-hash-2",
          filePath: "browser://uuid-bbb-222/IMG_9001_renamed.JPG",
          fileName: "IMG_9001_renamed.JPG",
          folderPath: "Browser Imports",
          width: 4000,
          height: 2667,
          fileSize: 120_000,
          format: "jpeg",
          capturedAt: "2026-05-02T09:00:00Z",
          capturedAtSource: "file_mtime" as const,
          contentHash: sharedHash.toUpperCase(),
          importedAt: "2026-05-02T09:00:00Z",
          rating: 0,
          flag: "none" as const,
          colorLabel: "none" as const,
          exif: baseExif,
          edits: { ...DEFAULT_EDIT_SETTINGS },
          isVirtualCopy: false,
          parentPhotoId: null,
          copyName: null,
        },
      ],
      collections: [],
      presets: [],
      snapshots: [],
    };
    await backend.restoreCatalog(JSON.stringify(backup));

    const report = await backend.scanCatalogDuplicatesAndIntegrity(10);
    expect(report.duplicateGroupCount).toBe(1);
    expect(report.groups[0].kind).toBe("duplicate");
    expect(report.groups[0].maxHammingDistance).toBe(0);
    expect(report.groups[0].photoIds).toEqual(["photo-hash-1", "photo-hash-2"]);
  });
});

describe("v0.78.2 — S2-3b: Burst Grouping Accuracy (EXIF-less guard, action bursts, brackets, long-gap)", () => {
  it("blocks consecutive-burst temporal boost and false merges for EXIF-less file_mtime downloads", () => {
    const w = 48;
    const h = 32;
    const t0 = Date.parse("2026-06-01T12:00:00Z");

    // 1. Two unrelated visually-distant photos downloaded at the exact same mtime
    const sceneA = renderSceneRgba(w, h, 2);
    const sceneB = renderSceneRgba(w, h, 17, { tint: [0.92, 1.0, 0.94] });
    const fpA = computeRotationFingerprint(sceneA, w, h);
    const fpB = computeRotationFingerprint(sceneB, w, h);

    const groupsUnrelated = clusterPhotoDuplicates(
      [
        {
          photoId: "dl-1",
          hash: computeDHash64(sceneA, w, h),
          fingerprint: fpA,
          capturedAtMs: t0,
          capturedAtSource: "file_mtime",
          width: 4000,
          height: 2667,
        },
        {
          photoId: "dl-2",
          hash: computeDHash64(sceneB, w, h),
          fingerprint: fpB,
          capturedAtMs: t0,
          capturedAtSource: "file_mtime",
          width: 4000,
          height: 2667,
        },
      ],
      10
    );
    expect(groupsUnrelated).toHaveLength(0);

    // 2. Drifted pair: trusted EXIF receives -2 temporal burst boost, file_mtime receives ZERO boost
    const drifted = renderSceneRgba(w, h, 2, { deg: 11.5, panX: 5.5, panY: -2.0 });
    const fpDrifted = computeRotationFingerprint(drifted, w, h);
    const noTime = rotationFingerprintDistance(fpA, fpDrifted, { allowTemporalBoost: false });
    const exifNear = rotationFingerprintDistance(fpA, fpDrifted, {
      capturedAtMsA: t0,
      capturedAtMsB: t0 + 2_000,
      capturedAtSourceA: "exif",
      capturedAtSourceB: "exif",
      allowTemporalBoost: true,
    });
    const mtimeSame = rotationFingerprintDistance(fpA, fpDrifted, {
      capturedAtMsA: t0,
      capturedAtMsB: t0,
      capturedAtSourceA: "file_mtime",
      capturedAtSourceB: "file_mtime",
      allowTemporalBoost: true,
    });

    expect(noTime.visualDist).toBeGreaterThan(5);
    expect(noTime.visualDist).toBeLessThan(64);
    expect(exifNear.dist).toBe(Math.max(5, noTime.visualDist - 2));
    expect(mtimeSame.dist).toBe(noTime.visualDist);
  });

  it("keeps rapid action burst (dt=300ms with high-contrast moving subject shifting quadrants) grouped", () => {
    const w = 64;
    const h = 42;
    const t0 = Date.parse("2026-06-10T16:20:00.000Z");

    // Moving high-contrast subject (runner/dog) crossing from bottom-left quadrant into bottom-right quadrant in 0.3s
    const shot1 = renderSceneRgba(w, h, 6, {
      subjectBox: { x0: 21, y0: 23, x1: 30, y1: 35, r: 230, g: 220, b: 205 },
    });
    const shot2 = renderSceneRgba(w, h, 6, {
      subjectBox: { x0: 33, y0: 23, x1: 42, y1: 35, r: 230, g: 220, b: 205 },
    });

    const fp1 = computeRotationFingerprint(shot1, w, h);
    const fp2 = computeRotationFingerprint(shot2, w, h);

    const rapidMatch = rotationFingerprintDistance(fp1, fp2, {
      capturedAtMsA: t0,
      capturedAtMsB: t0 + 300,
      capturedAtSourceA: "exif",
      capturedAtSourceB: "exif",
      allowTemporalBoost: true,
    });
    const noTsMatch = rotationFingerprintDistance(fp1, fp2, {
      allowTemporalBoost: false,
    });

    expect(rapidMatch.dist).toBeLessThan(noTsMatch.dist);
    expect(rapidMatch.dist).toBeLessThanOrEqual(10);

    const groups = clusterPhotoDuplicates(
      [
        {
          photoId: "action-1",
          hash: computeDHash64(shot1, w, h),
          fingerprint: fp1,
          capturedAtMs: t0,
          capturedAtSource: "exif",
          width: 6000,
          height: 4000,
        },
        {
          photoId: "action-2",
          hash: computeDHash64(shot2, w, h),
          fingerprint: fp2,
          capturedAtMs: t0 + 300,
          capturedAtSource: "exif",
          width: 6000,
          height: 4000,
        },
      ],
      10
    );

    expect(groups).toHaveLength(1);
    expect(groups[0].kind).toBe("burst");
    expect(groups[0].photoIds).toEqual(["action-1", "action-2"]);

    // Negative guard: two genuinely unrelated scenes shot 300ms apart must still NOT merge
    const unrelated = renderSceneRgba(w, h, 23, { tint: [0.9, 1.0, 0.94] });
    const fpUnrelated = computeRotationFingerprint(unrelated, w, h);
    const unrelatedRapid = rotationFingerprintDistance(fp1, fpUnrelated, {
      capturedAtMsA: t0,
      capturedAtMsB: t0 + 300,
      capturedAtSourceA: "exif",
      capturedAtSourceB: "exif",
      allowTemporalBoost: true,
    });
    expect(unrelatedRapid.dist).toBeGreaterThan(14);
  });

  it("keeps exposure bracket (dt=1000ms, -2/0/+2 EV brightness & chroma shift) grouped as a burst", () => {
    const w = 64;
    const h = 42;
    const t0 = Date.parse("2026-06-12T18:45:00.000Z");

    // Colorful sky+warm foreground scene bracketed across dark (-1.5 EV), normal (0 EV), bright (+1.5 EV)
    const darkEv = renderSceneRgba(w, h, 3, { exposureGain: 0.48, tint: [1.15, 0.92, 0.78] });
    const midEv = renderSceneRgba(w, h, 3, { exposureGain: 1.0, tint: [1.15, 0.92, 0.78] });
    const brightEv = renderSceneRgba(w, h, 3, { exposureGain: 1.75, tint: [1.15, 0.92, 0.78] });

    const fpDark = computeRotationFingerprint(darkEv, w, h);
    const fpMid = computeRotationFingerprint(midEv, w, h);
    const fpBright = computeRotationFingerprint(brightEv, w, h);

    const bracketMatch = rotationFingerprintDistance(fpDark, fpBright, {
      capturedAtMsA: t0,
      capturedAtMsB: t0 + 1_000,
      capturedAtSourceA: "exif",
      capturedAtSourceB: "exif",
      allowTemporalBoost: true,
    });
    expect(bracketMatch.dist).toBeLessThanOrEqual(10);
    expect(bracketMatch.isDuplicate).toBe(false);

    const groups = clusterPhotoDuplicates(
      [
        {
          photoId: "bracket-dark",
          hash: computeDHash64(darkEv, w, h),
          fingerprint: fpDark,
          capturedAtMs: t0,
          capturedAtSource: "exif",
          width: 6000,
          height: 4000,
        },
        {
          photoId: "bracket-mid",
          hash: computeDHash64(midEv, w, h),
          fingerprint: fpMid,
          capturedAtMs: t0 + 500,
          capturedAtSource: "exif",
          width: 6000,
          height: 4000,
        },
        {
          photoId: "bracket-bright",
          hash: computeDHash64(brightEv, w, h),
          fingerprint: fpBright,
          capturedAtMs: t0 + 1_000,
          capturedAtSource: "exif",
          width: 6000,
          height: 4000,
        },
      ],
      10
    );

    expect(groups).toHaveLength(1);
    expect(groups[0].kind).toBe("burst");
    expect(groups[0].photoIds).toHaveLength(3);
  });

  it("prevents long-gap false merges (>30s and 4-minute walk gaps) in Balanced mode while allowing rapid bursts", () => {
    const w = 48;
    const h = 32;
    const t0 = Date.parse("2026-06-15T10:00:00Z");

    const shotA = renderSceneRgba(w, h, 4);
    const shotB = renderSceneRgba(w, h, 4, { deg: 9.5, panX: 2.5, panY: -1.0 });
    const fpA = computeRotationFingerprint(shotA, w, h);
    const fpB = computeRotationFingerprint(shotB, w, h);

    // Verify they ARE grouped when taken 2 seconds apart (real burst)
    const rapidGroups = clusterPhotoDuplicates(
      [
        {
          photoId: "walk-a",
          hash: computeDHash64(shotA, w, h),
          fingerprint: fpA,
          capturedAtMs: t0,
          capturedAtSource: "exif",
          width: 4000,
          height: 2667,
        },
        {
          photoId: "walk-b",
          hash: computeDHash64(shotB, w, h),
          fingerprint: fpB,
          capturedAtMs: t0 + 2_000,
          capturedAtSource: "exif",
          width: 4000,
          height: 2667,
        },
      ],
      10
    );
    expect(rapidGroups).toHaveLength(1);

    // 4 minutes apart (240_000ms) in Balanced mode -> MUST NOT falsely merge
    const walk4MinGroups = clusterPhotoDuplicates(
      [
        {
          photoId: "walk-a",
          hash: computeDHash64(shotA, w, h),
          fingerprint: fpA,
          capturedAtMs: t0,
          capturedAtSource: "exif",
          width: 4000,
          height: 2667,
        },
        {
          photoId: "walk-b",
          hash: computeDHash64(shotB, w, h),
          fingerprint: fpB,
          capturedAtMs: t0 + 240_000,
          capturedAtSource: "exif",
          width: 4000,
          height: 2667,
        },
      ],
      10
    );
    expect(walk4MinGroups).toHaveLength(0);

    // 60 seconds apart (>30s tightening): if visualDist is 9..10, Balanced threshold tightens to 8 -> no merge
    const baseDist = rotationFingerprintDistance(fpA, fpB, { allowTemporalBoost: false }).visualDist;
    if (baseDist >= 9 && baseDist <= 10) {
      const walk60sGroups = clusterPhotoDuplicates(
        [
          {
            photoId: "walk-a",
            hash: computeDHash64(shotA, w, h),
            fingerprint: fpA,
            capturedAtMs: t0,
            capturedAtSource: "exif",
            width: 4000,
            height: 2667,
          },
          {
            photoId: "walk-b",
            hash: computeDHash64(shotB, w, h),
            fingerprint: fpB,
            capturedAtMs: t0 + 60_000,
            capturedAtSource: "exif",
            width: 4000,
            height: 2667,
          },
        ],
        10
      );
      expect(walk60sGroups).toHaveLength(0);
    }
  });
});
