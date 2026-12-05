import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_EDIT_SETTINGS, type PhotoRecord } from "../../types/darkknight";
import { createBrowserBackend } from "../backend";
import { saveOutboxBlobToIdb } from "../backend/browserOutboxBlobs";
import {
  clearDiscardMemory,
  isPhotoRememberedDiscarded,
  rememberDiscardedPhoto,
} from "../discardMemory";
import { attachDriveFileMeta } from "../driveFileMeta";
import {
  getGoogleWebAuthState,
  invalidateGoogleAccessTokenInRam,
  setGoogleAccessTokenInRam,
  signOutGoogleWeb,
} from "../googleWebAuth";
import {
  configureOutboxWorkerContext,
  deliverReadyToShareOutboxItems,
  enqueueApprovedPhoto,
  getOutboxSnapshot,
  pumpOutboxWorker,
  removeOutboxItem,
  resetOutboxForTests,
} from "../outboxStore";
import {
  clearAllPipelineSourceSyncCursors,
  loadPipelineConfig,
  resetPipelineConfigForTests,
  savePipelineConfig,
  updatePipelineSourceSyncCursor,
} from "../pipelineConfig";
import { clearProcessedLedger, resetProcessedLedgerForTests } from "../processedLedger";
import type { BackendService } from "../backend/types";

function makePhoto(id: string, name = `${id}.CR3`): PhotoRecord {
  return {
    id,
    filePath: `/trip/${name}`,
    fileName: name,
    format: "cr3",
    width: 1620,
    height: 1080,
    fileSize: 28_000_000,
    capturedAt: "2026-08-10T14:00:00Z",
    importedAt: "2026-08-10T14:05:00Z",
    rating: 0,
    flag: "pick",
    colorLabel: "none",
    folderPath: "/trip",
    isVirtualCopy: false,
    parentPhotoId: null,
    copyName: null,
    edits: { ...DEFAULT_EDIT_SETTINGS },
    exif: {
      cameraMake: "Canon",
      cameraModel: "Canon EOS R50",
      lens: "RF-S18-45mm",
      focalLength: 35,
      aperture: 5.6,
      shutterSpeed: "1/500",
      iso: 200,
    },
  };
}

describe("v0.73.0 Chaos Idempotency, Double-Tap & Concurrency Hardening", () => {
  beforeEach(() => {
    resetOutboxForTests();
    resetPipelineConfigForTests();
    resetProcessedLedgerForTests();
    clearDiscardMemory();
    signOutGoogleWeb();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("serializes 5 overlapping importBrowserFiles calls for the same photo and inserts exactly 1 record", async () => {
    const backend = createBrowserBackend({ autoSeed: false });
    const pngHeader = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const files = Array.from({ length: 5 }, () =>
      attachDriveFileMeta(new File([pngHeader], "IMG_DDOS_01.png", { type: "image/png" }), {
        sourceUid: "gdrive:ddos_1",
        realFileSize: 123456,
        isSmartPreview: false,
      })
    );

    const results = await Promise.all(files.map((f) => backend.importBrowserFiles([f])));
    const totalImported = results.reduce((acc, r) => acc + r.importedCount, 0);
    const catalog = await backend.listPhotos();

    expect(totalImported).toBe(1);
    expect(catalog.length).toBe(1);
    expect(catalog[0].fileName).toBe("IMG_DDOS_01.png");
  });

  it("deduplicates 4 concurrent loadDemoGallery clicks so no duplicate PhotoRecord IDs ever appear", async () => {
    const backend = createBrowserBackend({ autoSeed: false });
    await Promise.all([
      backend.loadDemoGallery(),
      backend.loadDemoGallery(),
      backend.loadDemoGallery(),
      backend.loadDemoGallery(),
    ]);
    const catalog = await backend.listPhotos();
    const uniqueIds = new Set(catalog.map((p) => p.id));
    expect(catalog.length).toBeGreaterThan(0);
    expect(uniqueIds.size).toBe(catalog.length);
  });

  it("guards Save-to-Device Share Sheet against rapid triple-taps with a single-flight mutex", async () => {
    const photo = makePhoto("SHARE_DDOS_1", "IMG_SHARE_1.jpg");
    const blob = new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], { type: "image/jpeg" });
    await saveOutboxBlobToIdb(`outbox:${photo.id}`, blob);

    const shareMock = vi.fn(
      () => new Promise<void>((resolve) => setTimeout(resolve, 40))
    );
    Object.defineProperty(navigator, "share", { value: shareMock, configurable: true });
    Object.defineProperty(navigator, "canShare", {
      value: () => true,
      configurable: true,
    });

    // Seed ready_to_share item directly via storage + reset reload
    localStorage.setItem(
      "dk_pipeline_outbox_v1",
      JSON.stringify([
        {
          id: `outbox-${photo.id}`,
          photoId: photo.id,
          fileName: photo.fileName,
          destinationKind: "mobile_share",
          editHash: "abcd1234",
          status: "ready_to_share",
          attempts: 1,
          lastError: null,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          deliveredAt: null,
          renderedBlobKey: `outbox:${photo.id}`,
        },
      ])
    );

    const [r1, r2, r3] = await Promise.all([
      deliverReadyToShareOutboxItems(),
      deliverReadyToShareOutboxItems(),
      deliverReadyToShareOutboxItems(),
    ]);

    expect(shareMock).toHaveBeenCalledTimes(1);
    expect(r1.delivered + r2.delivered + r3.delivered).toBe(1);
  });

  it("prevents Undo + Re-approve during an in-flight upload from letting the stale run hijack the new item", async () => {
    const photo = makePhoto("RACE_UPLOAD_1");
    savePipelineConfig({
      schemaVersion: 1,
      setupCompleted: true,
      autoEnhanceOnIngest: true,
      sources: [],
      destination: {
        kind: "google_photos",
        albumTitle: "Iceland",
        outputDir: null,
        format: "jpeg",
        quality: 92,
        writeXmpSidecar: false,
        autoDeliverOnApprove: true,
      },
    });

    let resolveFirstUpload!: (val: unknown) => void;
    let calls = 0;
    const publishMock = vi.fn(() => {
      calls += 1;
      if (calls === 1) {
        return new Promise((resolve) => {
          resolveFirstUpload = resolve;
        });
      }
      return Promise.resolve({
        items: [{ photoId: photo.id, ok: true, mediaItemId: "gp-new", productUrl: "https://photos.google.com/new" }],
      });
    });

    configureOutboxWorkerContext({
      backend: { publishPhotosToGooglePhotos: publishMock } as unknown as BackendService,
      isDesktop: true,
      isCatalogReady: () => true,
      getPhoto: (id) => (id === photo.id ? photo : null),
    });

    // 1. Start upload #1
    enqueueApprovedPhoto(photo, undefined, { skipGrace: true });
    await new Promise((r) => setTimeout(r, 10));
    expect(getOutboxSnapshot().byPhotoId.get(photo.id)?.status).toBe("uploading");

    // 2. Undo while upload #1 is STILL in flight, then re-approve with grace timer!
    removeOutboxItem(photo.id);
    enqueueApprovedPhoto(photo, undefined, { skipGrace: false });
    expect(getOutboxSnapshot().byPhotoId.get(photo.id)?.status).toBe("grace_undo");

    // 3. Stale upload #1 resolves -> MUST NOT mark the new grace_undo item delivered!
    resolveFirstUpload({
      items: [{ photoId: photo.id, ok: true, mediaItemId: "gp-stale", productUrl: "https://photos.google.com/stale" }],
    });
    await new Promise((r) => setTimeout(r, 15));

    const snap = getOutboxSnapshot();
    expect(snap.byPhotoId.get(photo.id)?.status).toBe("grace_undo");
    expect(snap.byPhotoId.get(photo.id)?.remoteMediaId).toBeNull();
  });

  it("clears RAM discard memory + Drive sync cursor completely on Reset Sync History and invalidates RAM token on 401", () => {
    const p = makePhoto("RESET_01");
    rememberDiscardedPhoto(p);
    expect(isPhotoRememberedDiscarded(p)).toBe(true);

    savePipelineConfig({
      schemaVersion: 1,
      setupCompleted: true,
      autoEnhanceOnIngest: true,
      sources: [
        {
          id: "src-google-drive",
          kind: "google_drive",
          enabled: true,
          label: "image.canon",
          preferCr3: true,
          driveFolderName: "image.canon",
          lastSyncedAt: "2026-08-10T14:00:00Z",
        },
      ],
      destination: null,
    });
    updatePipelineSourceSyncCursor("src-google-drive", "2026-08-10T16:00:00Z", "image.canon");
    expect(loadPipelineConfig(false).sources[0].lastSyncedAt).toBe("2026-08-10T16:00:00Z");

    // Folder mismatch guard: stale sync for "OldFolder" cannot overwrite "image.canon" cursor
    updatePipelineSourceSyncCursor("src-google-drive", "2026-08-10T18:00:00Z", "OldFolder");
    expect(loadPipelineConfig(false).sources[0].lastSyncedAt).toBe("2026-08-10T16:00:00Z");

    clearProcessedLedger();
    clearDiscardMemory();
    clearAllPipelineSourceSyncCursors();

    expect(isPhotoRememberedDiscarded(p)).toBe(false);
    expect(loadPipelineConfig(false).sources[0].lastSyncedAt).toBeNull();

    // 401 invalidation flips webAuth.connected immediately
    setGoogleAccessTokenInRam("ya29.live-token", 3600);
    expect(getGoogleWebAuthState().connected).toBe(true);
    invalidateGoogleAccessTokenInRam("HTTP 401");
    expect(getGoogleWebAuthState().connected).toBe(false);
  });

  it("never drops concurrent pumpOutboxWorker re-entrancy triggers when a new item arrives mid-pass", async () => {
    const p1 = makePhoto("PUMP_1");
    const p2 = makePhoto("PUMP_2");
    savePipelineConfig({
      schemaVersion: 1,
      setupCompleted: true,
      autoEnhanceOnIngest: true,
      sources: [],
      destination: {
        kind: "google_photos",
        albumTitle: "Trip",
        outputDir: null,
        format: "jpeg",
        quality: 92,
        writeXmpSidecar: false,
        autoDeliverOnApprove: true,
      },
    });

    const deliveredIds: string[] = [];
    const publishMock = vi.fn(async ({ photoIds }: { photoIds: string[] }) => {
      await new Promise((r) => setTimeout(r, 15));
      deliveredIds.push(photoIds[0]);
      return {
        items: [{ photoId: photoIds[0], ok: true, mediaItemId: `gp-${photoIds[0]}`, productUrl: "https://photos.google.com/ok" }],
      };
    });

    configureOutboxWorkerContext({
      backend: { publishPhotosToGooglePhotos: publishMock } as unknown as BackendService,
      isDesktop: true,
      isCatalogReady: () => true,
      getPhoto: (id) => (id === p1.id ? p1 : id === p2.id ? p2 : null),
    });

    enqueueApprovedPhoto(p1, undefined, { skipGrace: true });
    // Trigger concurrent repump while p1 is still uploading, and enqueue p2 mid-flight
    enqueueApprovedPhoto(p2, undefined, { skipGrace: true });
    await Promise.all([pumpOutboxWorker({ force: true }), pumpOutboxWorker({ force: true })]);
    await new Promise((r) => setTimeout(r, 60));

    expect(deliveredIds).toEqual(["PUMP_1", "PUMP_2"]);
    expect(getOutboxSnapshot().deliveredCount).toBe(2);
  });
});
