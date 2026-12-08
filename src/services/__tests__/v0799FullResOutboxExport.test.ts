import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  computeSafeExportDimensions,
  MAX_MOBILE_EXPORT_PIXELS,
} from "../../engine/blobExporter";
import * as blobExporter from "../../engine/blobExporter";
import { DevelopRenderer } from "../../engine/webglRenderer";
import { DEFAULT_EDIT_SETTINGS, type PhotoRecord } from "../../types/darkknight";
import type { OutboxItem } from "../../types/pipeline";
import type { BackendService } from "../backend/types";
import {
  getCachedOutboxBlobSync,
  resetOutboxRamBlobsForTests,
  saveOutboxBlobToIdb,
} from "../backend/browserOutboxBlobs";
import {
  FULL_QUALITY_OUTBOX_JPEG,
  hasVisualEditsForExport,
  renderBrowserEditedJpeg,
} from "../outboxDelivery";
import {
  getOutboxSnapshot,
  OUTBOX_FULLRES_MIGRATION_KEY,
  resetOutboxForTests,
} from "../outboxStore";
import {
  defaultDestinationForPlatform,
  resetPipelineConfigForTests,
} from "../pipelineConfig";

const origOnLineDesc = Object.getOwnPropertyDescriptor(navigator, "onLine");

function restoreOnLine(): void {
  if (origOnLineDesc) {
    Object.defineProperty(navigator, "onLine", origOnLineDesc);
  } else {
    delete (navigator as unknown as Record<string, unknown>).onLine;
  }
}

function makePhoto(id: string, overrides?: Partial<PhotoRecord>): PhotoRecord {
  return {
    id,
    filePath: `/trip/${id}.CR3`,
    fileName: `${id}.CR3`,
    folderPath: "/trip",
    format: "cr3",
    width: 6000,
    height: 4000,
    fileSize: 28_000_000,
    importedAt: "2026-12-01T10:00:00Z",
    capturedAt: "2026-12-01T09:30:00Z",
    rating: 0,
    flag: "pick",
    colorLabel: "none",
    exif: {
      cameraMake: "Canon",
      cameraModel: "EOS R50",
      lens: "RF-S 18-45mm",
      iso: 200,
      aperture: 4.5,
      shutterSpeed: "1/500",
      focalLength: 35,
    },
    edits: { ...DEFAULT_EDIT_SETTINGS },
    isVirtualCopy: false,
    parentPhotoId: null,
    copyName: null,
    ...overrides,
  };
}

function bytesToBase64DataUrl(bytes: Uint8Array, mime = "image/jpeg"): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 1) {
    bin += String.fromCharCode(bytes[i]);
  }
  return `data:${mime};base64,${btoa(bin)}`;
}

async function readBlobBytes(blob: Blob): Promise<Uint8Array> {
  return new Promise<Uint8Array>((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(new Uint8Array(fr.result as ArrayBuffer));
    fr.onerror = () => reject(fr.error ?? new Error("FileReader error"));
    fr.readAsArrayBuffer(blob);
  });
}

describe("v0.79.9 Full-Resolution, Full-Quality Outbox Export (Web / iOS PWA)", () => {
  beforeEach(() => {
    localStorage.clear();
    resetOutboxForTests();
    resetOutboxRamBlobsForTests();
    resetPipelineConfigForTests();
  });

  afterEach(() => {
    restoreOnLine();
    resetOutboxForTests();
    resetOutboxRamBlobsForTests();
    resetPipelineConfigForTests();
    vi.restoreAllMocks();
  });

  it("Test 1 (computeSafeExportDimensions): preserves full 24/45 MP on desktop, clamps mobile <= 15.9 MP preserving aspect ratio, and never upscales", () => {
    expect(MAX_MOBILE_EXPORT_PIXELS).toBe(15_900_000);

    // Desktop preserves full native 24 MP (6000x4000) and 45 MP (8192x5464)
    expect(computeSafeExportDimensions(6000, 4000, false)).toEqual({
      width: 6000,
      height: 4000,
    });
    expect(computeSafeExportDimensions(8192, 5464, false)).toEqual({
      width: 8192,
      height: 5464,
    });
    // Desktop optional maxEdge downscales cleanly and never upscales
    expect(computeSafeExportDimensions(6000, 4000, false, 3000)).toEqual({
      width: 3000,
      height: 2000,
    });
    expect(computeSafeExportDimensions(2048, 1365, false, 4096)).toEqual({
      width: 2048,
      height: 1365,
    });

    // Mobile clamps 6000x4000 strictly <= MAX_MOBILE_EXPORT_PIXELS (~4883x3255) preserving 3:2
    const mobile24Mp = computeSafeExportDimensions(6000, 4000, true);
    expect(mobile24Mp.width * mobile24Mp.height).toBeLessThanOrEqual(
      MAX_MOBILE_EXPORT_PIXELS
    );
    expect(mobile24Mp.width).toBeGreaterThanOrEqual(4870);
    expect(mobile24Mp.width).toBeLessThanOrEqual(4890);
    expect(mobile24Mp.width / mobile24Mp.height).toBeCloseTo(1.5, 2);

    // Mobile clamps 45 MP 8192x5464 cleanly <= MAX_MOBILE_EXPORT_PIXELS
    const mobile45Mp = computeSafeExportDimensions(8192, 5464, true);
    expect(mobile45Mp.width * mobile45Mp.height).toBeLessThanOrEqual(
      MAX_MOBILE_EXPORT_PIXELS
    );
    expect(mobile45Mp.width / mobile45Mp.height).toBeCloseTo(8192 / 5464, 2);

    // Mobile never upscales smaller photos
    expect(computeSafeExportDimensions(2048, 1365, true)).toEqual({
      width: 2048,
      height: 1365,
    });

    // Pipeline destination default quality upgraded from 92 -> 98
    expect(FULL_QUALITY_OUTBOX_JPEG).toBe(98);
    expect(defaultDestinationForPlatform(false).quality).toBe(98);
    expect(defaultDestinationForPlatform(true).quality).toBe(98);
  });

  it("Test 2 (renderBrowserEditedJpeg): prefers getPhotoFullResPreview over getPhotoPreview for edited photos and renders at quality 98", async () => {
    const editedPhoto = makePhoto("edited_01", {
      edits: { ...DEFAULT_EDIT_SETTINGS, exposure: 0.45 },
    });

    const fullResDataUrl = bytesToBase64DataUrl(
      new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0xaa, 0xbb, 0xff, 0xd9])
    );
    const getPhotoFullResPreview = vi.fn().mockResolvedValue({
      photoId: editedPhoto.id,
      dataUrl: fullResDataUrl,
      width: 6000,
      height: 4000,
      mimeType: "image/jpeg",
      fullResStatus: "ready",
    });
    const getPhotoPreview = vi.fn().mockResolvedValue({
      photoId: editedPhoto.id,
      dataUrl: "data:image/jpeg;base64,/9j/2w==",
      width: 2048,
      height: 1365,
      mimeType: "image/jpeg",
    });

    const renderSpy = vi.spyOn(blobExporter, "renderEditedBlob");
    const backend = {
      getPhotoFullResPreview,
      getPhotoPreview,
    } as unknown as BackendService;

    const blob = await renderBrowserEditedJpeg(
      editedPhoto,
      backend,
      FULL_QUALITY_OUTBOX_JPEG
    );

    expect(blob.size).toBeGreaterThan(0);
    expect(getPhotoFullResPreview).toHaveBeenCalledWith(editedPhoto.id, {
      forExport: true,
    });
    expect(getPhotoPreview).not.toHaveBeenCalled();
    expect(renderSpy).toHaveBeenCalledTimes(1);
    expect(renderSpy).toHaveBeenCalledWith(
      fullResDataUrl,
      editedPhoto.edits,
      "jpeg",
      98,
      null,
      { width: 6000, height: 4000 }
    );
  });

  it("Test 3 (Zero-recompression passthrough): returns exact original full-res JPEG bytes when unedited, and routes through renderEditedBlob for any visual edit", async () => {
    expect(hasVisualEditsForExport(DEFAULT_EDIT_SETTINGS)).toBe(false);
    expect(
      hasVisualEditsForExport({ ...DEFAULT_EDIT_SETTINGS, exposure: 0.3 })
    ).toBe(true);
    expect(
      hasVisualEditsForExport({
        ...DEFAULT_EDIT_SETTINGS,
        cropX: 0.1,
        cropW: 0.8,
      })
    ).toBe(true);

    const originalCameraJpeg = new Uint8Array([
      0xff, 0xd8, 0xff, 0xe1, 0x00, 0x0a, 0x45, 0x78, 0x69, 0x66, 0x11, 0x22,
      0x33, 0x44, 0xff, 0xd9,
    ]);
    const fullResDataUrl = bytesToBase64DataUrl(originalCameraJpeg, "image/jpeg");

    const uneditedPhoto = makePhoto("unedited_jpeg", {
      fileName: "IMG_1001.JPG",
      format: "jpg",
      edits: { ...DEFAULT_EDIT_SETTINGS },
    });

    const backend = {
      getPhotoFullResPreview: vi.fn().mockResolvedValue({
        photoId: uneditedPhoto.id,
        dataUrl: fullResDataUrl,
        width: 6000,
        height: 4000,
        mimeType: "image/jpeg",
        fullResStatus: "ready",
      }),
      getPhotoPreview: vi.fn(),
    } as unknown as BackendService;

    const renderSpy = vi.spyOn(blobExporter, "renderEditedBlob");
    const passthroughBlob = await renderBrowserEditedJpeg(
      uneditedPhoto,
      backend,
      98
    );

    // Zero canvas decode / zero recompression!
    expect(renderSpy).not.toHaveBeenCalled();
    expect(backend.getPhotoPreview).not.toHaveBeenCalled();
    const outBytes = await readBlobBytes(passthroughBlob);
    expect(Array.from(outBytes)).toEqual(Array.from(originalCameraJpeg));

    // Any visual edit (e.g. exposure: 0.3 or crop) MUST route through renderEditedBlob
    const exposureEdited = {
      ...uneditedPhoto,
      edits: { ...DEFAULT_EDIT_SETTINGS, exposure: 0.3 },
    };
    await renderBrowserEditedJpeg(exposureEdited, backend, 98);
    expect(renderSpy).toHaveBeenCalledTimes(1);

    const croppedEdited = {
      ...uneditedPhoto,
      edits: { ...DEFAULT_EDIT_SETTINGS, cropX: 0.1, cropW: 0.8 },
    };
    await renderBrowserEditedJpeg(croppedEdited, backend, 98);
    expect(renderSpy).toHaveBeenCalledTimes(2);
  });

  it("Test 4 (Auth-hold guard & offline fallback): throws online on needs_google_auth instead of downgrading to 2048px, and falls back gracefully offline or when fullRes is null", async () => {
    const drivePhoto = makePhoto("drive_cr3", {
      sourceUid: "gdrive:abc123",
      edits: { ...DEFAULT_EDIT_SETTINGS, contrast: 15 },
    });

    const previewUrl = bytesToBase64DataUrl(
      new Uint8Array([0xff, 0xd8, 0xff, 0xd9])
    );
    const getPhotoPreview = vi.fn().mockResolvedValue({
      photoId: drivePhoto.id,
      dataUrl: previewUrl,
      width: 2048,
      height: 1365,
      mimeType: "image/jpeg",
    });

    // 1. Online + needs_google_auth -> MUST throw auth error (never silently downgrade!)
    Object.defineProperty(navigator, "onLine", { value: true, configurable: true });
    const authExpiredBackend = {
      getPhotoFullResPreview: vi.fn().mockResolvedValue({
        photoId: drivePhoto.id,
        dataUrl: "",
        width: 0,
        height: 0,
        mimeType: "",
        fullResStatus: "needs_google_auth",
      }),
      getPhotoPreview,
    } as unknown as BackendService;

    await expect(
      renderBrowserEditedJpeg(drivePhoto, authExpiredBackend, 98)
    ).rejects.toThrow(/Google sign-in expired/i);
    expect(getPhotoPreview).not.toHaveBeenCalled();

    // 2. Offline + needs_google_auth -> gracefully falls back to getPhotoPreview
    Object.defineProperty(navigator, "onLine", { value: false, configurable: true });
    const offlineBlob = await renderBrowserEditedJpeg(
      drivePhoto,
      authExpiredBackend,
      98
    );
    expect(offlineBlob.size).toBeGreaterThan(0);
    expect(getPhotoPreview).toHaveBeenCalledTimes(1);

    // 3. Online + null fullRes (e.g. demo photo) -> gracefully falls back to getPhotoPreview
    Object.defineProperty(navigator, "onLine", { value: true, configurable: true });
    getPhotoPreview.mockClear();
    const demoBackend = {
      getPhotoFullResPreview: vi.fn().mockResolvedValue(null),
      getPhotoPreview,
    } as unknown as BackendService;

    const demoBlob = await renderBrowserEditedJpeg(drivePhoto, demoBackend, 98);
    expect(demoBlob.size).toBeGreaterThan(0);
    expect(getPhotoPreview).toHaveBeenCalledTimes(1);
  });

  it("Test 5 (One-time outboxStore migration): re-queues pre-v0.79.9 ready_to_share items while leaving delivered receipts untouched, and never re-migrates on subsequent loads", async () => {
    // Simulate a pre-v0.79.9 device (no OUTBOX_FULLRES_MIGRATION_KEY in localStorage)
    resetOutboxForTests({ clearMigrationFlag: true });
    expect(localStorage.getItem(OUTBOX_FULLRES_MIGRATION_KEY)).toBeNull();

    const now = "2026-12-01T10:00:00Z";
    const legacyReady1: OutboxItem = {
      id: "outbox-p1",
      photoId: "p1",
      fileName: "IMG_0001.CR3",
      destinationKind: "mobile_share",
      editHash: "aaaa1111",
      status: "ready_to_share",
      waitingReason: null,
      deliveryRunId: 1,
      attempts: 1,
      lastError: null,
      createdAt: now,
      updatedAt: now,
      deliveredAt: null,
      graceUntilMs: null,
      remoteMediaId: null,
      remoteUrl: null,
      exportedPath: null,
      renderedBlobKey: "outbox:p1",
    };
    const legacyReady2: OutboxItem = {
      ...legacyReady1,
      id: "outbox-p2",
      photoId: "p2",
      fileName: "IMG_0002.CR3",
      renderedBlobKey: "outbox:p2",
    };
    const alreadyDelivered: OutboxItem = {
      ...legacyReady1,
      id: "outbox-p3",
      photoId: "p3",
      fileName: "IMG_0003.CR3",
      status: "delivered",
      deliveredAt: "2026-12-01T11:00:00Z",
      renderedBlobKey: null,
    };

    await saveOutboxBlobToIdb(
      "outbox:p1",
      new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], { type: "image/jpeg" })
    );
    await saveOutboxBlobToIdb(
      "outbox:p2",
      new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], { type: "image/jpeg" })
    );

    localStorage.setItem(
      "dk_pipeline_outbox_v1",
      JSON.stringify([legacyReady1, legacyReady2, alreadyDelivered])
    );

    // First load on v0.79.9 triggers the one-time migration
    const migratedSnap = getOutboxSnapshot();
    expect(migratedSnap.queuedCount).toBe(2);
    expect(migratedSnap.readyToShareCount).toBe(0);
    expect(migratedSnap.deliveredCount).toBe(1);

    expect(migratedSnap.byPhotoId.get("p1")?.status).toBe("queued");
    expect(migratedSnap.byPhotoId.get("p1")?.renderedBlobKey).toBeNull();
    expect(migratedSnap.byPhotoId.get("p2")?.status).toBe("queued");
    expect(migratedSnap.byPhotoId.get("p2")?.renderedBlobKey).toBeNull();
    // Delivered receipt MUST remain untouched
    expect(migratedSnap.byPhotoId.get("p3")?.status).toBe("delivered");
    expect(migratedSnap.byPhotoId.get("p3")?.deliveredAt).toBe(
      "2026-12-01T11:00:00Z"
    );
    // Old 2048px blobs deleted from cache
    expect(getCachedOutboxBlobSync("outbox:p1")).toBeNull();
    expect(getCachedOutboxBlobSync("outbox:p2")).toBeNull();
    // Migration flag written immediately
    expect(localStorage.getItem(OUTBOX_FULLRES_MIGRATION_KEY)).toBe("1");

    // Subsequent boot (flag === "1"): newly rendered full-res ready_to_share items MUST NOT re-migrate!
    resetOutboxForTests();
    expect(localStorage.getItem(OUTBOX_FULLRES_MIGRATION_KEY)).toBe("1");
    localStorage.setItem(
      "dk_pipeline_outbox_v1",
      JSON.stringify([legacyReady1, alreadyDelivered])
    );

    const secondBootSnap = getOutboxSnapshot();
    expect(secondBootSnap.readyToShareCount).toBe(1);
    expect(secondBootSnap.queuedCount).toBe(0);
    expect(secondBootSnap.deliveredCount).toBe(1);
    expect(secondBootSnap.byPhotoId.get("p1")?.status).toBe("ready_to_share");
    expect(secondBootSnap.byPhotoId.get("p1")?.renderedBlobKey).toBe(
      "outbox:p1"
    );
  });

  it("DevelopRenderer offscreen detached canvas ignores devicePixelRatio so cropped exports are never 2x upscaled", () => {
    const prevDpr = Object.getOwnPropertyDescriptor(window, "devicePixelRatio");
    Object.defineProperty(window, "devicePixelRatio", {
      value: 3,
      configurable: true,
    });
    try {
      const offscreenCanvas = document.createElement("canvas");
      offscreenCanvas.getContext = vi.fn(() => null);
      expect(offscreenCanvas.isConnected).toBe(false);
      const renderer = new DevelopRenderer(offscreenCanvas);
      renderer.setImage(
        { naturalWidth: 4880, naturalHeight: 3253 } as HTMLImageElement,
        4880,
        null
      );
      renderer.render(
        { ...DEFAULT_EDIT_SETTINGS, cropX: 0.25, cropY: 0.25, cropW: 0.5, cropH: 0.5 },
        false,
        -1,
        { applyCrop: true }
      );
      // Must be exact cropped size (2440x1627), NOT 2x DPR upscaled to 4880x3253!
      expect(offscreenCanvas.width).toBe(2440);
      expect(offscreenCanvas.height).toBe(1627);
      renderer.dispose();
    } finally {
      if (prevDpr) {
        Object.defineProperty(window, "devicePixelRatio", prevDpr);
      }
    }
  });
});
