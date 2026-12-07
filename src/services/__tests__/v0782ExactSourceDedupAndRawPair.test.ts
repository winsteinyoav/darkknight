import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildMinimalJpeg, buildSyntheticCr3Buffer } from "../../engine/cr3Parser";
import { createBrowserBackend } from "../backend";
import { computeSha256ContentHash, sha256HexPureJs } from "../backend/browserCatalog";
import { decodeSingleBrowserFile } from "../backend/browserFileDecode";
import { downloadWebPickerItemAsFile } from "../cloudflareBridge";
import { getDriveFileMeta } from "../driveFileMeta";
import {
  dedupePreferRawDriveFiles,
  downloadDriveFileFast,
  getFileContentHash,
  listDriveImageFiles,
  type DriveMediaFile,
} from "../googleDriveWebImport";
import { resetGoogleWebAuthForTests, setGoogleAccessTokenInRam } from "../googleWebAuth";
import { resetPipelineConfigForTests, savePipelineConfig } from "../pipelineConfig";
import { syncPipelineSources } from "../pipelineSync";
import {
  clearProcessedLedger,
  filterUnprocessedCloudItems,
  lookupProcessedPhoto,
  recordProcessedPhoto,
  resetProcessedLedgerForTests,
} from "../processedLedger";
import { resetSyncStatusForTests } from "../syncStatusStore";

function makeDistinctJpeg(seed: number, size = 128): Uint8Array<ArrayBuffer> {
  const base = buildMinimalJpeg(160, 120);
  const out = new Uint8Array(new ArrayBuffer(base.length + size));
  out.set(base, 0);
  for (let i = 0; i < size; i += 1) {
    out[base.length + i] = (seed * 31 + i * 17) & 0xff;
  }
  return out;
}

/** Builds a minimal valid JPEG containing an APP1 Exif block with DateTimeOriginal (0x9003). */
function makeJpegWithExifDate(dateTimeOriginal: string, seed = 1): Uint8Array<ArrayBuffer> {
  const dtBytes = new TextEncoder().encode(`${dateTimeOriginal}\0`); // 20 bytes
  // Little-endian TIFF header (8) + IFD0 (2 + 12 + 4 = 18) + ExifIFD (2 + 12 + 4 = 18) + dtBytes
  const exifIfdOffset = 8 + 18; // 26
  const dtOffset = exifIfdOffset + 18; // 44
  const tiff = new Uint8Array(dtOffset + dtBytes.length);
  const v = new DataView(tiff.buffer);
  // "II", 42, IFD0 at 8
  tiff[0] = 0x49;
  tiff[1] = 0x49;
  v.setUint16(2, 42, true);
  v.setUint32(4, 8, true);
  // IFD0: 1 entry -> ExifIFDPointer (0x8769), LONG (4), count 1, offset exifIfdOffset
  v.setUint16(8, 1, true);
  v.setUint16(10, 0x8769, true);
  v.setUint16(12, 4, true);
  v.setUint32(14, 1, true);
  v.setUint32(18, exifIfdOffset, true);
  v.setUint32(22, 0, true);
  // ExifIFD: 1 entry -> DateTimeOriginal (0x9003), ASCII (2), count dtBytes.length, offset dtOffset
  v.setUint16(exifIfdOffset, 1, true);
  v.setUint16(exifIfdOffset + 2, 0x9003, true);
  v.setUint16(exifIfdOffset + 4, 2, true);
  v.setUint32(exifIfdOffset + 6, dtBytes.length, true);
  v.setUint32(exifIfdOffset + 10, dtOffset, true);
  v.setUint32(exifIfdOffset + 14, 0, true);
  tiff.set(dtBytes, dtOffset);

  const app1PayloadLen = 2 + 6 + tiff.length;
  const app1 = new Uint8Array(2 + app1PayloadLen);
  app1[0] = 0xff;
  app1[1] = 0xe1;
  app1[2] = (app1PayloadLen >> 8) & 0xff;
  app1[3] = app1PayloadLen & 0xff;
  app1[4] = 0x45; // E
  app1[5] = 0x78; // x
  app1[6] = 0x69; // i
  app1[7] = 0x66; // f
  app1[8] = 0x00;
  app1[9] = 0x00;
  app1.set(tiff, 10);

  const body = makeDistinctJpeg(seed, 32);
  // Insert APP1 right after SOI (FF D8)
  const out = new Uint8Array(new ArrayBuffer(2 + app1.length + (body.length - 2)));
  out[0] = 0xff;
  out[1] = 0xd8;
  out.set(app1, 2);
  out.set(body.subarray(2), 2 + app1.length);
  return out;
}

describe("v0.78.2 Sprint 2A: Exact Source Dedup & Cross-Batch RAW+JPEG Pairing", () => {
  beforeEach(() => {
    localStorage.clear();
    clearProcessedLedger();
    resetProcessedLedgerForTests();
    resetPipelineConfigForTests();
    resetGoogleWebAuthForTests();
    resetSyncStatusForTests();
  });

  it("rejects renamed exact byte-identical files across batches and computes matching SHA-256", async () => {
    const backend = createBrowserBackend({ autoSeed: false });
    const bytes = makeDistinctJpeg(42, 256);

    // Pure-JS SHA-256 fallback matches WebCrypto SHA-256 bit-for-bit
    const webCryptoHash = await computeSha256ContentHash(bytes);
    const pureJsHash = `sha256:${sha256HexPureJs(bytes)}`;
    expect(webCryptoHash).toBe(pureJsHash);
    expect(webCryptoHash).toMatch(/^sha256:[0-9a-f]{64}$/);

    const f1 = new File([bytes], "IMG_1001.JPG", {
      type: "image/jpeg",
      lastModified: Date.parse("2026-08-15T10:00:00Z"),
    });
    const f2 = new File([bytes], "IMG_1001 (1).JPG", {
      type: "image/jpeg",
      lastModified: Date.parse("2026-08-16T12:00:00Z"),
    });
    const f3 = new File([bytes], "Copy_photo.JPG", {
      type: "image/jpeg",
      lastModified: Date.parse("2026-08-17T08:00:00Z"),
    });

    const batch1 = await backend.importBrowserFiles([f1]);
    expect(batch1.importedCount).toBe(1);
    expect(batch1.photos[0].contentHash).toBe(webCryptoHash);

    const batch2 = await backend.importBrowserFiles([f2, f3]);
    expect(batch2.importedCount).toBe(0);
    expect(batch2.skippedCount).toBe(2);

    const catalog = await backend.listPhotos();
    expect(catalog.length).toBe(1);
    expect(catalog[0].fileName).toBe("IMG_1001.JPG");
  });

  it("dedupes Drive listings by md5Checksum pre-download while keeping distinct same-named rollover CR3s", async () => {
    let seenListUrl = "";
    const serverFiles = [
      // Exact byte-identical copy in Drive with renamed filename -> MUST collapse to 1
      {
        id: "drv-dup-copy",
        name: "IMG_1234 (1).JPG",
        mimeType: "image/jpeg",
        size: "2400000",
        md5Checksum: "AABBCCDD11223344556677889900FFEE",
        createdTime: "2026-08-12T10:05:00Z",
        modifiedTime: "2026-08-12T10:05:00Z",
        imageMediaMetadata: { time: "2026:08:12 10:00:00" },
      },
      {
        id: "drv-dup-orig",
        name: "IMG_1234.JPG",
        mimeType: "image/jpeg",
        size: "2400000",
        md5Checksum: "aabbccdd11223344556677889900ffee",
        createdTime: "2026-08-12T10:01:00Z",
        modifiedTime: "2026-08-12T10:01:00Z",
        imageMediaMetadata: { time: "2026:08:12 10:00:00" },
      },
      // Exact byte-identical copy of a CR3 -> MUST collapse to canonical IMG_5555.CR3
      {
        id: "drv-cr3-copy",
        name: "Copy of IMG_5555.CR3",
        mimeType: "image/x-canon-cr3",
        size: "30000000",
        md5Checksum: "11111111111111111111111111111111",
        createdTime: "2026-08-13T10:05:00Z",
        modifiedTime: "2026-08-13T10:05:00Z",
        imageMediaMetadata: { time: "2026:08:13 09:00:00" },
      },
      {
        id: "drv-cr3-orig",
        name: "IMG_5555.CR3",
        mimeType: "image/x-canon-cr3",
        size: "30000000",
        md5Checksum: "11111111111111111111111111111111",
        createdTime: "2026-08-13T10:00:00Z",
        modifiedTime: "2026-08-13T10:00:00Z",
        imageMediaMetadata: { time: "2026:08:13 09:00:00" },
      },
      // Camera counter rollover: TWO genuinely different IMG_0001.CR3 files on different dates/MD5s -> MUST KEEP BOTH!
      {
        id: "drv-rollover-jan",
        name: "IMG_0001.CR3",
        mimeType: "image/x-canon-cr3",
        size: "28500000",
        md5Checksum: "22222222222222222222222222222222",
        createdTime: "2026-01-10T11:00:00Z",
        modifiedTime: "2026-01-10T11:00:00Z",
        imageMediaMetadata: { time: "2026:01:10 10:30:00" },
      },
      {
        id: "drv-rollover-aug",
        name: "IMG_0001.CR3",
        mimeType: "image/x-canon-cr3",
        size: "31200000",
        md5Checksum: "33333333333333333333333333333333",
        createdTime: "2026-08-20T15:00:00Z",
        modifiedTime: "2026-08-20T15:00:00Z",
        imageMediaMetadata: { time: "2026:08:20 14:30:00" },
      },
    ];

    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (decodeURIComponent(url).includes("mimeType = 'application/vnd.google-apps.folder'")) {
        return new Response(JSON.stringify({ files: [{ id: "fld-canon", name: "image.canon" }] }), {
          status: 200,
        });
      }
      seenListUrl = url;
      return new Response(JSON.stringify({ files: serverFiles }), { status: 200 });
    }) as unknown as typeof fetch;

    const listed = await listDriveImageFiles({
      accessToken: "ya29.test-token",
      folderName: "image.canon",
      preferRaw: true,
      fetchImpl: mockFetch,
    });

    // Verify md5Checksum is requested in Drive v3 fields
    expect(seenListUrl).toContain("md5Checksum");
    // 6 server files -> 2 exact MD5 copies collapsed -> 4 distinct files remain (both IMG_0001.CR3 kept!)
    expect(listed.files.length).toBe(4);
    expect(listed.files.map((f) => f.id)).toEqual([
      "drv-rollover-jan",
      "drv-dup-orig",
      "drv-cr3-orig",
      "drv-rollover-aug",
    ]);
    expect(listed.files.find((f) => f.id === "drv-dup-orig")?.name).toBe("IMG_1234.JPG");
    expect(listed.files.find((f) => f.id === "drv-cr3-orig")?.name).toBe("IMG_5555.CR3");
    expect(listed.files.find((f) => f.id === "drv-dup-orig")?.md5Checksum).toBe(
      "aabbccdd11223344556677889900ffee"
    );

    // Also verify direct dedupePreferRawDriveFiles pairs same-day RAW+JPEG while keeping different-day rollover
    const direct = dedupePreferRawDriveFiles([
      {
        id: "r1",
        name: "IMG_0001.CR3",
        mimeType: "image/x-canon-cr3",
        size: 29_000_000,
        capturedTime: "2026-01-10T10:00:00",
        modifiedTime: "2026-01-10T10:00:00Z",
        createdTime: "2026-01-10T10:05:00Z",
        md5Checksum: "aaaa",
        isRaw: true,
        isCr3: true,
      },
      {
        id: "j1",
        name: "IMG_0001.JPG",
        mimeType: "image/jpeg",
        size: 3_000_000,
        capturedTime: "2026-01-10T10:00:00",
        modifiedTime: "2026-01-10T10:00:00Z",
        createdTime: "2026-01-10T10:05:00Z",
        md5Checksum: "bbbb",
        isRaw: false,
        isCr3: false,
      },
      {
        id: "r2",
        name: "IMG_0001.CR3",
        mimeType: "image/x-canon-cr3",
        size: 30_000_000,
        capturedTime: "2026-08-10T10:00:00",
        modifiedTime: "2026-08-10T10:00:00Z",
        createdTime: "2026-08-10T10:05:00Z",
        md5Checksum: "cccc",
        isRaw: true,
        isCr3: true,
      },
    ]);
    expect(direct.upgradedCount).toBe(1);
    expect(direct.selected.map((f) => f.id)).toEqual(["r1", "r2"]);
  });

  it("downloadDriveFileFast uses capturedTime for lastModified and attaches md5 contentHash, and pipelineSync skips MD5 matches pre-download", async () => {
    const cr3Buf = buildSyntheticCr3Buffer({
      make: "Canon",
      model: "EOS R50",
      width: 6000,
      height: 4000,
      dateTimeOriginal: "2026:07-04 08:15:00".replace("-", ":"),
      previewJpeg: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new Array(5000).fill(0x44), 0xff, 0xd9]),
    });

    const driveFile: DriveMediaFile = {
      id: "drv_fast_md5_1",
      name: "IMG_7700.CR3",
      mimeType: "image/x-canon-cr3",
      size: 31_000_000,
      capturedTime: "2026-07-04T08:15:00Z",
      createdTime: "2026-07-09T20:00:00Z",
      modifiedTime: "2026-07-09T20:00:00Z",
      md5Checksum: "DEADBEEF00112233445566778899AABB",
      isRaw: true,
      isCr3: true,
    };

    const fastFetch = vi.fn(async () => new Response(cr3Buf, { status: 206 })) as unknown as typeof fetch;
    const { file, usedFastPreview } = await downloadDriveFileFast(driveFile, "ya29.tok", fastFetch);
    expect(usedFastPreview).toBe(true);
    expect(file.lastModified).toBe(Date.parse("2026-07-04T08:15:00Z"));
    expect(getFileContentHash(file)).toBe("md5:deadbeef00112233445566778899aabb");

    // Import into backend -> stores trusted md5:<hex> contentHash (not partial 3MB sha256!)
    const backend = createBrowserBackend({ autoSeed: false });
    const imp = await backend.importBrowserFiles([file]);
    expect(imp.importedCount).toBe(1);
    expect(imp.photos[0].contentHash).toBe("md5:deadbeef00112233445566778899aabb");

    // Now simulate a Drive sync returning a renamed copy with a DIFFERENT Drive file id but SAME md5Checksum
    // -> pipelineSync MUST skip it pre-download (0 media download calls!)
    setGoogleAccessTokenInRam("ya29.sync-token", 3600);
    const cfg = savePipelineConfig({
      schemaVersion: 1,
      setupCompleted: true,
      autoEnhanceOnIngest: true,
      sources: [
        {
          id: "src-drive",
          kind: "google_drive",
          enabled: true,
          label: "image.canon",
          preferCr3: true,
          driveFolderName: "image.canon",
        },
      ],
      destination: null,
    });

    let downloadCalls = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (decodeURIComponent(url).includes("mimeType = 'application/vnd.google-apps.folder'")) {
        return new Response(JSON.stringify({ files: [{ id: "fld-1", name: "image.canon" }] }), {
          status: 200,
        });
      }
      if (url.includes("/files?q=")) {
        return new Response(
          JSON.stringify({
            files: [
              {
                id: "drv_renamed_copy_999",
                name: "IMG_7700 (1).CR3",
                mimeType: "image/x-canon-cr3",
                size: "31000000",
                md5Checksum: "deadbeef00112233445566778899aabb",
                createdTime: "2026-07-10T12:00:00Z",
                modifiedTime: "2026-07-10T12:00:00Z",
                imageMediaMetadata: { time: "2026:07:04 08:15:00" },
              },
            ],
          }),
          { status: 200 }
        );
      }
      downloadCalls += 1;
      return new Response(cr3Buf, { status: 200 });
    }) as unknown as typeof fetch;

    try {
      const summary = await syncPipelineSources({
        config: cfg,
        isDesktop: false,
        backend,
        importBrowserFiles: async () => {},
        refreshCatalog: async () => {},
        triggerDevicePicker: () => {},
        allowInteractiveAuth: false,
      });
      expect(summary.importedCount).toBe(0);
      expect(summary.skippedProcessedCount).toBe(1);
      expect(downloadCalls).toBe(0);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("handles cross-batch RAW+JPEG pairing in both orders while protecting approved/edited JPEGs and rollover dates", async () => {
    const backend = createBrowserBackend({ autoSeed: false });

    // Order 1 (Case B): Batch 1 imports unreviewed IMG_2020.JPG -> Batch 2 imports IMG_2020.CR3 -> upgrades in place!
    const jpg2020Bytes = makeJpegWithExifDate("2026:08:15 11:00:00", 11);
    const cr32020Bytes = buildSyntheticCr3Buffer({
      make: "Canon",
      model: "EOS R6",
      width: 6000,
      height: 4000,
      dateTimeOriginal: "2026:08:15 11:00:00",
      previewJpeg: makeDistinctJpeg(12, 200),
    });

    const b1 = await backend.importBrowserFiles([
      new File([jpg2020Bytes], "IMG_2020.JPG", { type: "image/jpeg" }),
    ]);
    expect(b1.importedCount).toBe(1);
    expect((await backend.listPhotos()).map((p) => p.fileName)).toEqual(["IMG_2020.JPG"]);

    const b2 = await backend.importBrowserFiles([
      new File([cr32020Bytes], "IMG_2020.CR3", { type: "image/x-canon-cr3" }),
    ]);
    expect(b2.importedCount).toBe(1);
    const afterUpgrade = await backend.listPhotos();
    expect(afterUpgrade.length).toBe(1);
    expect(afterUpgrade[0].fileName).toBe("IMG_2020.CR3");
    expect(afterUpgrade[0].format).toBe("cr3");

    // Order 2 (Case A): Late-arriving IMG_2020.JPG when IMG_2020.CR3 is ALREADY in catalog -> skipped!
    const lateJpg = new File([makeJpegWithExifDate("2026:08:15 11:00:00", 13)], "IMG_2020.JPG", {
      type: "image/jpeg",
    });
    const b3 = await backend.importBrowserFiles([lateJpg]);
    expect(b3.importedCount).toBe(0);
    expect(b3.skippedCount).toBe(1);
    expect((await backend.listPhotos()).length).toBe(1);

    // Protection test: Approved (flag === "pick") JPEG is NEVER deleted when late RAW arrives
    const jpgPicked = new File([makeJpegWithExifDate("2026:08:16 14:00:00", 21)], "IMG_3030.JPG", {
      type: "image/jpeg",
    });
    const resPick = await backend.importBrowserFiles([jpgPicked]);
    await backend.updatePhotoMetadata(resPick.photos[0].id, { flag: "pick" });

    const cr33030 = new File(
      [
        buildSyntheticCr3Buffer({
          make: "Canon",
          model: "EOS R6",
          width: 6000,
          height: 4000,
          dateTimeOriginal: "2026:08:16 14:00:00",
          previewJpeg: makeDistinctJpeg(22, 200),
        }),
      ],
      "IMG_3030.CR3",
      { type: "image/x-canon-cr3" }
    );
    await backend.importBrowserFiles([cr33030]);
    const namesAfterProtected = (await backend.listPhotos()).map((p) => p.fileName);
    expect(namesAfterProtected).toContain("IMG_3030.JPG");
    expect(namesAfterProtected).toContain("IMG_3030.CR3");

    // Different-day camera rollover: IMG_2020.JPG from 6 months later is NOT paired with 2026-08-15 CR3!
    const rolloverJpg = new File(
      [makeJpegWithExifDate("2026:02:01 09:00:00", 31)],
      "IMG_2020.JPG",
      { type: "image/jpeg" }
    );
    const resRollover = await backend.importBrowserFiles([rolloverJpg]);
    expect(resRollover.importedCount).toBe(1);
  });

  it("filterUnprocessedCloudItems uses capturedTime (not createdTime) and md5Checksum to catch cross-day twins and renamed copies", () => {
    // User previously skipped IMG_4040.CR3 captured on 2026-08-10 (with Drive md5)
    recordProcessedPhoto(
      {
        id: "p-4040",
        fileName: "IMG_4040.CR3",
        capturedAt: "2026-08-10T14:22:00Z",
        fileSize: 29_500_000,
        contentHash: "md5:0123456789abcdef0123456789abcdef",
      },
      "skipped",
      { sourceUid: "gdrive:orig-4040" }
    );

    // Direct lookup by contentHash hits even with a completely new filename and sourceUid
    const directHit = lookupProcessedPhoto(
      {
        fileName: "Completely_Renamed_File.CR3",
        capturedAt: null,
        fileSize: 29_500_000,
        contentHash: "MD5:0123456789ABCDEF0123456789ABCDEF",
      },
      "gdrive:brand-new-id"
    );
    expect(directHit?.disposition).toBe("skipped");

    // Pre-download cloud filter:
    // 1) Cross-day upload JPEG twin: captured 2026-08-10, uploaded 5 days later (createdTime = 2026-08-15)!
    //    Old buggy code used createdTime (2026-08-15) and missed the 2026-08-10 stemDay match!
    // 2) Renamed exact MD5 copy with new Drive id and different createdTime!
    // 3) Genuinely new photo IMG_4041.CR3 -> stays fresh!
    const filtered = filterUnprocessedCloudItems([
      {
        id: "jpg-twin-late-upload",
        name: "IMG_4040.JPG",
        size: 3_400_000,
        capturedTime: "2026:08:10 14:22:00",
        createdTime: "2026-08-15T19:00:00Z",
        modifiedTime: "2026-08-15T19:00:00Z",
        md5Checksum: "ffffffffffffffffffffffffffffffff",
      },
      {
        id: "renamed-md5-copy",
        name: "Copy of IMG_4040.CR3",
        size: 29_500_000,
        capturedTime: "2026-08-10T14:22:00Z",
        createdTime: "2026-08-18T10:00:00Z",
        modifiedTime: "2026-08-18T10:00:00Z",
        md5Checksum: "0123456789ABCDEF0123456789ABCDEF",
      },
      {
        id: "fresh-new-4041",
        name: "IMG_4041.CR3",
        size: 30_100_000,
        capturedTime: "2026-08-10T14:25:00Z",
        createdTime: "2026-08-15T19:05:00Z",
        modifiedTime: "2026-08-15T19:05:00Z",
        md5Checksum: "99999999999999999999999999999999",
      },
    ]);

    expect(filtered.skippedCount).toBe(2);
    expect(filtered.fresh.map((i) => i.id)).toEqual(["fresh-new-4041"]);
  });

  it("sets capturedAtSource to 'exif' when EXIF date is present and 'file_mtime' when absent", async () => {
    const jpegWithExif = makeJpegWithExifDate("2026:09:01 16:45:12", 77);
    const jpegWithExifFile = new File([jpegWithExif], "IMG_EXIF.JPG", {
      type: "image/jpeg",
      lastModified: Date.parse("2026-09-05T00:00:00Z"),
    });
    const decodedExifJpg = await decodeSingleBrowserFile(jpegWithExifFile, jpegWithExif, "jpg", "jpg");
    expect(decodedExifJpg.capturedAtSource).toBe("exif");
    expect(decodedExifJpg.capturedAt).toContain("2026-09-01");

    const jpegNoExif = makeDistinctJpeg(78, 64);
    const jpegNoExifFile = new File([jpegNoExif], "IMG_NO_EXIF.JPG", {
      type: "image/jpeg",
      lastModified: Date.parse("2026-09-05T12:30:00Z"),
    });
    const decodedNoExif = await decodeSingleBrowserFile(jpegNoExifFile, jpegNoExif, "jpg", "jpg");
    expect(decodedNoExif.capturedAtSource).toBe("file_mtime");
    expect(decodedNoExif.capturedAt).toBe("2026-09-05T12:30:00.000Z");

    const cr3WithExif = new Uint8Array(
      buildSyntheticCr3Buffer({
        make: "Canon",
        model: "EOS R50",
        width: 6000,
        height: 4000,
        dateTimeOriginal: "2026:09:02 07:30:00",
        previewJpeg: makeDistinctJpeg(79, 128),
      })
    );
    const cr3File = new File([cr3WithExif], "IMG_CR3_EXIF.CR3", {
      type: "image/x-canon-cr3",
      lastModified: Date.parse("2026-09-10T00:00:00Z"),
    });
    const decodedCr3 = await decodeSingleBrowserFile(cr3File, cr3WithExif, "cr3", "cr3");
    expect(decodedCr3.capturedAtSource).toBe("exif");
    expect(decodedCr3.capturedAt).toContain("2026-09-02");

    // Verify browserCatalog persists capturedAtSource onto PhotoRecord
    const backend = createBrowserBackend({ autoSeed: false });
    const imp = await backend.importBrowserFiles([jpegWithExifFile, jpegNoExifFile]);
    expect(imp.importedCount).toBe(2);
    const byName = new Map(imp.photos.map((p) => [p.fileName, p]));
    expect(byName.get("IMG_EXIF.JPG")?.capturedAtSource).toBe("exif");
    expect(byName.get("IMG_NO_EXIF.JPG")?.capturedAtSource).toBe("file_mtime");
  });

  it("attaches gphotos:<id> sourceUid in downloadWebPickerItemAsFile so re-picking never duplicates", async () => {
    const mockBytes = makeDistinctJpeg(91, 100);
    const mockFetch = vi.fn(async () => new Response(mockBytes, { status: 200 })) as unknown as typeof fetch;

    const pickedFile1 = await downloadWebPickerItemAsFile(
      "https://dk-proxy.example.workers.dev",
      "ya29.gphotos-token",
      {
        id: "AP1GczM1234567890",
        filename: "PXL_20260820_100000.jpg",
        mimeType: "image/jpeg",
        baseUrl: "https://lh3.googleusercontent.com/test",
        createTime: "2026-08-20T10:00:00Z",
      },
      mockFetch
    );

    expect(getDriveFileMeta(pickedFile1)?.sourceUid).toBe("gphotos:AP1GczM1234567890");

    // Re-picking the same item (even with different bytes/re-encoded download) skips by sourceUid
    const reencodedBytes = makeDistinctJpeg(92, 120);
    const mockFetch2 = vi.fn(async () => new Response(reencodedBytes, { status: 200 })) as unknown as typeof fetch;
    const pickedFile2 = await downloadWebPickerItemAsFile(
      "https://dk-proxy.example.workers.dev",
      "ya29.gphotos-token",
      {
        id: "AP1GczM1234567890",
        filename: "PXL_20260820_100000.jpg",
        mimeType: "image/jpeg",
        baseUrl: "https://lh3.googleusercontent.com/test",
        createTime: "2026-08-20T10:00:00Z",
      },
      mockFetch2
    );

    const backend = createBrowserBackend({ autoSeed: false });
    const r1 = await backend.importBrowserFiles([pickedFile1]);
    expect(r1.importedCount).toBe(1);
    expect(r1.photos[0].sourceUid).toBe("gphotos:AP1GczM1234567890");
    expect(r1.photos[0].folderPath).toBe("Google Photos");

    const r2 = await backend.importBrowserFiles([pickedFile2]);
    expect(r2.importedCount).toBe(0);
    expect(r2.skippedCount).toBe(1);
    expect((await backend.listPhotos()).length).toBe(1);
  });
});
