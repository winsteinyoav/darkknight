import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildSyntheticCr3Buffer } from "../../engine/cr3Parser";
import { DEFAULT_EDIT_SETTINGS, type PhotoRecord } from "../../types/darkknight";
import { createBrowserBackend } from "../backend";
import { attachDriveFileMeta, getDriveFileMeta } from "../driveFileMeta";
import {
  downloadDriveFileFast,
  listDriveImageFiles,
  type DriveMediaFile,
} from "../googleDriveWebImport";
import { setGoogleAccessTokenInRam, resetGoogleWebAuthForTests } from "../googleWebAuth";
import { resetPipelineConfigForTests, savePipelineConfig } from "../pipelineConfig";
import { syncPipelineSources } from "../pipelineSync";
import { clearProcessedLedger } from "../processedLedger";
import { resetSyncStatusForTests } from "../syncStatusStore";

const TINY_PNG = new Uint8Array([
  137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1,
  0, 0, 0, 1, 8, 2, 0, 0, 0, 144, 119, 83, 222, 0, 0, 0, 12, 73, 68, 65, 84,
  8, 215, 99, 248, 207, 192, 0, 0, 3, 1, 1, 0, 24, 221, 141, 176, 0, 0, 0, 0,
  73, 69, 78, 68, 174, 66, 96, 130,
]);

describe("v0.71.0 Fast CR3 Range Sync, Zero-Duplicate Ingest & Single-Flight Lock", () => {
  beforeEach(() => {
    localStorage.clear();
    clearProcessedLedger();
    resetPipelineConfigForTests();
    resetGoogleWebAuthForTests();
    resetSyncStatusForTests();
  });

  it("prevents duplicate imports inside importBrowserFiles by sourceUid and fileName+fileSize", async () => {
    const backend = createBrowserBackend({ autoSeed: false });
    const f1 = attachDriveFileMeta(
      new File([TINY_PNG], "IMG_5001.png", { type: "image/png" }),
      { sourceUid: "gdrive:file-5001", realFileSize: 28_000_000, isSmartPreview: false }
    );
    const f1Dup = attachDriveFileMeta(
      new File([TINY_PNG], "IMG_5001.png", { type: "image/png" }),
      { sourceUid: "gdrive:file-5001", realFileSize: 28_000_000, isSmartPreview: false }
    );

    const first = await backend.importBrowserFiles([f1]);
    expect(first.importedCount).toBe(1);
    expect(first.photos[0].sourceUid).toBe("gdrive:file-5001");
    expect(first.photos[0].fileSize).toBe(28_000_000);

    // Second import of the same photo is cleanly skipped (zero duplicate!)
    const second = await backend.importBrowserFiles([f1Dup]);
    expect(second.importedCount).toBe(0);
    expect(second.skippedCount).toBe(1);
    expect((await backend.listPhotos()).length).toBe(1);
  });

  it("automatically collapses pre-existing duplicate photos in stored catalog on boot", async () => {
    const base: PhotoRecord = {
      id: "dup-1",
      filePath: "browser://dup-1/IMG_4007.CR3",
      fileName: "IMG_4007.CR3",
      folderPath: "Google Drive",
      width: 6000,
      height: 4000,
      fileSize: 31_000_000,
      format: "cr3",
      capturedAt: "2026-08-10T10:00:00Z",
      importedAt: "2026-08-10T10:01:00Z",
      rating: 0,
      flag: "none",
      colorLabel: "none",
      exif: {
        cameraMake: "Canon",
        cameraModel: "EOS R50",
        lens: null,
        iso: 200,
        shutterSpeed: "1/500",
        aperture: 4,
        focalLength: 35,
      },
      edits: { ...DEFAULT_EDIT_SETTINGS },
      isVirtualCopy: false,
      parentPhotoId: null,
      copyName: null,
    };
    const pickedCopy: PhotoRecord = { ...base, id: "dup-3", flag: "pick" };
    localStorage.setItem(
      "darkknight_catalog_v1",
      JSON.stringify([
        base,
        { ...base, id: "dup-2" },
        pickedCopy,
        { ...base, id: "dup-4" },
        { ...base, id: "dup-5" },
      ])
    );

    const backend = createBrowserBackend({ autoSeed: false });
    const photos = await backend.listPhotos();
    expect(photos.length).toBe(1);
    expect(photos[0].id).toBe("dup-3");
    expect(photos[0].flag).toBe("pick");
  });

  it("uses 3 MB HTTP Range Smart Preview for large .CR3 files and preserves realFileSize & sourceUid", async () => {
    // Build a valid synthetic CR3 with embedded PRVW JPEG (> 4 KB)
    const cr3Buf = buildSyntheticCr3Buffer({
      make: "Canon",
      model: "EOS R50",
      width: 6000,
      height: 4000,
      previewJpeg: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new Array(5000).fill(0x55), 0xff, 0xd9]),
    });

    const seenRanges: Array<string | null> = [];
    const mockFetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seenRanges.push(headers.Range ?? null);
      return new Response(cr3Buf, { status: 206 });
    }) as unknown as typeof fetch;

    const driveFile: DriveMediaFile = {
      id: "drv_cr3_99",
      name: "IMG_9099.CR3",
      mimeType: "image/x-canon-cr3",
      size: 31_457_280,
      modifiedTime: "2026-08-12T12:00:00Z",
      createdTime: "2026-08-12T11:55:00Z",
      isRaw: true,
      isCr3: true,
    };

    const res = await downloadDriveFileFast(driveFile, "ya29.test-token", mockFetch);
    expect(res.usedFastPreview).toBe(true);
    expect(seenRanges).toEqual(["bytes=0-3145727"]);
    const meta = getDriveFileMeta(res.file);
    expect(meta?.sourceUid).toBe("gdrive:drv_cr3_99");
    expect(meta?.realFileSize).toBe(31_457_280);
    expect(meta?.isSmartPreview).toBe(true);
  });

  it("enforces single-flight lock so concurrent syncPipelineSources calls never duplicate work", async () => {
    setGoogleAccessTokenInRam("ya29.test-token", 3600);
    const backend = createBrowserBackend({ autoSeed: false });
    const cfg = savePipelineConfig({
      schemaVersion: 1,
      setupCompleted: true,
      sources: [
        {
          id: "src-google-drive",
          kind: "google_drive",
          enabled: true,
          label: "image.canon / Drive",
          preferCr3: true,
          driveFolderName: "image.canon",
        },
      ],
      destination: {
        kind: "mobile_share",
        albumTitle: null,
        outputDir: null,
        format: "jpeg",
        quality: 92,
        writeXmpSidecar: false,
        autoDeliverOnApprove: true,
      },
      autoEnhanceOnIngest: true,
    });

    let listCalls = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (url: RequestInfo | URL) => {
      const s = decodeURIComponent(String(url));
      if (s.includes("mimeType = 'application/vnd.google-apps.folder'") || s.includes("mimeType='application/vnd.google-apps.folder'")) {
        await new Promise((r) => setTimeout(r, 30));
        return new Response(JSON.stringify({ files: [{ id: "fld_1", name: "image.canon" }] }), {
          status: 200,
        });
      }
      listCalls += 1;
      return new Response(JSON.stringify({ files: [] }), { status: 200 });
    }) as unknown as typeof fetch;

    try {
      const opts = {
        config: cfg,
        isDesktop: false,
        backend,
        importBrowserFiles: async () => {},
        refreshCatalog: async () => {},
        triggerDevicePicker: () => {},
        allowInteractiveAuth: false,
      };
      const [r1, r2, r3] = await Promise.all([
        syncPipelineSources(opts),
        syncPipelineSources(opts),
        syncPipelineSources(opts),
      ]);
      expect(listCalls).toBe(1);
      expect(r1.joinedExistingSync).toBeUndefined();
      expect(r2.joinedExistingSync).toBe(true);
      expect(r3.joinedExistingSync).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("lists and commits Drive downloads strictly oldest-to-newest by EXIF capture time even when downloads finish out of order", async () => {
    setGoogleAccessTokenInRam("ya29.test-token", 3600);
    const backend = createBrowserBackend({ autoSeed: false });
    const cfg = savePipelineConfig({
      schemaVersion: 1,
      setupCompleted: true,
      sources: [
        {
          id: "src-google-drive",
          kind: "google_drive",
          enabled: true,
          label: "image.canon / Drive",
          preferCr3: true,
          driveFolderName: "image.canon",
        },
      ],
      destination: {
        kind: "mobile_share",
        albumTitle: null,
        outputDir: null,
        format: "jpeg",
        quality: 92,
        writeXmpSidecar: false,
        autoDeliverOnApprove: true,
      },
      autoEnhanceOnIngest: true,
    });

    // Server returns files in scrambled upload order (createdTime does NOT match EXIF capture time!)
    const serverFiles = [
      {
        id: "id-3",
        name: "IMG_0003.png",
        mimeType: "image/png",
        size: TINY_PNG.byteLength,
        md5Checksum: "33333333333333333333333333333333",
        createdTime: "2026-08-20T12:00:01Z", // uploaded FIRST, captured THIRD
        modifiedTime: "2026-08-20T09:00:30Z",
        imageMediaMetadata: { time: "2026:08:20 09:00:30" },
      },
      {
        id: "id-1",
        name: "IMG_0001.png",
        mimeType: "image/png",
        size: TINY_PNG.byteLength,
        md5Checksum: "11111111111111111111111111111111",
        createdTime: "2026-08-20T12:00:05Z", // uploaded LAST, captured FIRST (oldest!)
        modifiedTime: "2026-08-20T09:00:10Z",
        imageMediaMetadata: { time: "2026:08:20 09:00:10" },
      },
      {
        id: "id-2",
        name: "IMG_0002.png",
        mimeType: "image/png",
        size: TINY_PNG.byteLength,
        md5Checksum: "22222222222222222222222222222222",
        createdTime: "2026-08-20T12:00:03Z", // uploaded SECOND, captured SECOND
        modifiedTime: "2026-08-20T09:00:20Z",
        imageMediaMetadata: { time: "2026:08:20 09:00:20" },
      },
    ];

    let capturedListUrl = "";
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (url: RequestInfo | URL) => {
      const rawUrl = String(url);
      const decoded = decodeURIComponent(rawUrl);
      if (decoded.includes("mimeType = 'application/vnd.google-apps.folder'")) {
        return new Response(JSON.stringify({ files: [{ id: "fld_chrono", name: "image.canon" }] }), {
          status: 200,
        });
      }
      if (rawUrl.includes("?q=")) {
        capturedListUrl = rawUrl;
        return new Response(JSON.stringify({ files: serverFiles }), { status: 200 });
      }
      // Deliberately make photo #1 (id-1) finish SLOWEST and photo #3 (id-3) finish FASTEST!
      if (rawUrl.includes("/files/id-1")) {
        await new Promise((r) => setTimeout(r, 60));
      } else if (rawUrl.includes("/files/id-2")) {
        await new Promise((r) => setTimeout(r, 25));
      } else if (rawUrl.includes("/files/id-3")) {
        await new Promise((r) => setTimeout(r, 5));
      }
      return new Response(TINY_PNG, { status: 200 });
    }) as unknown as typeof fetch;

    const importedOrder: string[] = [];
    const origImport = backend.importBrowserFiles.bind(backend);
    backend.importBrowserFiles = async (files) => {
      for (const f of Array.from(files)) importedOrder.push(f.name);
      return origImport(files);
    };

    try {
      // 1. Verify listing requests ascending order + EXIF imageMediaMetadata(time) and sorts oldest-first
      const listed = await listDriveImageFiles({
        accessToken: "ya29.test-token",
        folderName: "image.canon",
        preferRaw: true,
      });
      expect(capturedListUrl).toContain("orderBy=modifiedTime%20asc");
      expect(capturedListUrl).toContain("imageMediaMetadata(time)");
      expect(listed.files.map((f) => f.name)).toEqual([
        "IMG_0001.png",
        "IMG_0002.png",
        "IMG_0003.png",
      ]);

      // 2. Verify parallel streaming sync commits strictly oldest-to-newest despite out-of-order network completion
      const summary = await syncPipelineSources({
        config: cfg,
        isDesktop: false,
        backend,
        importBrowserFiles: async () => {},
        refreshCatalog: async () => {},
        triggerDevicePicker: () => {},
        allowInteractiveAuth: false,
      });
      expect(summary.importedCount).toBe(3);
      expect(importedOrder).toEqual(["IMG_0001.png", "IMG_0002.png", "IMG_0003.png"]);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
