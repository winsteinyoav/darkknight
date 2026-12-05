import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_EDIT_SETTINGS, type PhotoRecord } from "../../types/darkknight";
import { buildMinimalExifApp1, injectMinimalExifIntoJpegBlob } from "../../engine/jpegExifSplice";
import { classifyTransientOutboxError, getCloudUploadHoldReason } from "../outboxDelivery";
import {
  configureOutboxWorkerContext,
  enqueueApprovedPhoto,
  getOutboxSnapshot,
  pumpOutboxWorker,
  resetOutboxForTests,
} from "../outboxStore";
import { resetPipelineConfigForTests, savePipelineConfig } from "../pipelineConfig";
import { resetProcessedLedgerForTests } from "../processedLedger";
import type { BackendService } from "../backend/types";

function makeTestPhoto(id: string): PhotoRecord {
  return {
    id,
    filePath: `/travel/${id}.CR3`,
    fileName: `${id}.CR3`,
    format: "cr3",
    width: 1620,
    height: 1080,
    fileSize: 28_000_000,
    capturedAt: "2026-07-14T18:30:00Z",
    importedAt: "2026-07-14T19:00:00Z",
    rating: 0,
    flag: "pick",
    colorLabel: "none",
    folderPath: "/travel",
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
      iso: 400,
    },
  };
}

describe("v0.72.0 Hands-Free Offline & Wi-Fi Background Pipeline", () => {
  const origOnLineDescriptor = Object.getOwnPropertyDescriptor(navigator, "onLine");

  beforeEach(() => {
    resetOutboxForTests();
    resetPipelineConfigForTests();
    resetProcessedLedgerForTests();
  });

  afterEach(() => {
    if (origOnLineDescriptor) {
      Object.defineProperty(navigator, "onLine", origOnLineDescriptor);
    } else {
      Object.defineProperty(navigator, "onLine", { value: true, configurable: true });
    }
    vi.restoreAllMocks();
  });

  it("holds cloud Outbox items offline without failing or burning a JPEG render, then auto-publishes when online", async () => {
    const photo = makeTestPhoto("IMG_OFFLINE_01");
    savePipelineConfig({
      schemaVersion: 1,
      setupCompleted: true,
      autoEnhanceOnIngest: true,
      sources: [{ id: "src-1", kind: "google_drive", enabled: true, label: "image.canon", preferCr3: true, driveFolderName: "image.canon" }],
      destination: {
        kind: "google_photos",
        albumTitle: "Trip 2026",
        outputDir: null,
        format: "jpeg",
        quality: 92,
        writeXmpSidecar: false,
        autoDeliverOnApprove: true,
      },
    });

    const publishMock = vi.fn().mockResolvedValue({
      items: [{ photoId: photo.id, ok: true, mediaItemId: "gp-1", productUrl: "https://photos.google.com/1" }],
    });
    const fakeBackend = {
      publishPhotosToGooglePhotos: publishMock,
      getPhotoPreview: vi.fn(),
    } as unknown as BackendService;

    // 1. Go offline before approving
    Object.defineProperty(navigator, "onLine", { value: false, configurable: true });
    configureOutboxWorkerContext({
      backend: fakeBackend,
      isDesktop: true,
      isCatalogReady: () => true,
      getPhoto: (id) => (id === photo.id ? photo : null),
    });

    enqueueApprovedPhoto(photo, undefined, { skipGrace: true });
    await pumpOutboxWorker();

    const offlineSnap = getOutboxSnapshot();
    expect(offlineSnap.failedCount).toBe(0);
    expect(offlineSnap.waitingWifiCount).toBe(1);
    expect(offlineSnap.byPhotoId.get(photo.id)?.status).toBe("queued");
    expect(offlineSnap.byPhotoId.get(photo.id)?.waitingReason).toBe("offline");
    expect(publishMock).not.toHaveBeenCalled();

    // 2. Come back online on Wi-Fi -> auto-publishes silently!
    Object.defineProperty(navigator, "onLine", { value: true, configurable: true });
    await pumpOutboxWorker();

    const onlineSnap = getOutboxSnapshot();
    expect(onlineSnap.deliveredCount).toBe(1);
    expect(onlineSnap.waitingWifiCount).toBe(0);
    expect(publishMock).toHaveBeenCalledTimes(1);
  });

  it("holds mobile cloud Outbox items with waitingReason='auth' when Google web token is missing", () => {
    Object.defineProperty(navigator, "onLine", { value: true, configurable: true });
    expect(getCloudUploadHoldReason("google_photos", false, false)).toBe("auth");
    expect(getCloudUploadHoldReason("mobile_share", false, false)).toBeNull();
    expect(classifyTransientOutboxError("TypeError: Failed to fetch")).toBe("offline");
    expect(classifyTransientOutboxError("Google sign-in expired (401)")).toBe("auth");
    expect(classifyTransientOutboxError("Unsupported format")).toBeNull();
  });

  it("splices a valid EXIF APP1 segment preserving camera Make/Model and DateTimeOriginal into exported JPEGs", async () => {
    const photo = makeTestPhoto("IMG_EXIF_01");
    const app1 = buildMinimalExifApp1(photo);
    expect(app1).not.toBeNull();
    expect(app1![0]).toBe(0xff);
    expect(app1![1]).toBe(0xe1);

    // Minimal fake JPEG (SOI + dummy scan + EOI)
    const rawJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xda, 0x00, 0x02, 0xff, 0xd9]);
    const inputBlob = new Blob([rawJpeg], { type: "image/jpeg" });
    const outBlob = await injectMinimalExifIntoJpegBlob(inputBlob, photo);
    const outBytes = await new Promise<Uint8Array>((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(new Uint8Array(fr.result as ArrayBuffer));
      fr.onerror = () => reject(fr.error);
      fr.readAsArrayBuffer(outBlob);
    });

    expect(outBytes[0]).toBe(0xff);
    expect(outBytes[1]).toBe(0xd8);
    expect(outBytes[2]).toBe(0xff);
    expect(outBytes[3]).toBe(0xe1);
    // Contains ASCII "Exif", "Canon EOS R50", and "2026:07:14 18:30:00"
    const ascii = new TextDecoder("ascii").decode(outBytes);
    expect(ascii).toContain("Exif");
    expect(ascii).toContain("Canon EOS R50");
    expect(ascii).toContain("2026:07:14 18:30:00");
    // Original JPEG tail still ends with EOI
    expect(outBytes[outBytes.length - 2]).toBe(0xff);
    expect(outBytes[outBytes.length - 1]).toBe(0xd9);
  });
});
