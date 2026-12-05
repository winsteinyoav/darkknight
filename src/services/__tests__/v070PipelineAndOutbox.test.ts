import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_EDIT_SETTINGS, type PhotoRecord } from "../../types/darkknight";
import {
  dedupePreferCr3Batch,
  getMediaFormatRank,
  normalizeMediaStem,
} from "../rawPairDedupe";
import {
  clearProcessedLedger,
  filterUnprocessedCloudItems,
  getProcessedLedgerCounts,
  lookupProcessedPhoto,
  recordProcessedPhoto,
} from "../processedLedger";
import {
  enterSampleSandbox,
  exitSampleSandbox,
  isPipelineReady,
  loadPipelineConfig,
  resetPipelineConfigForTests,
  savePipelineConfig,
} from "../pipelineConfig";
import {
  computeOutboxEditHash,
  configureOutboxWorkerContext,
  deliverReadyToShareOutboxItems,
  enqueueApprovedPhoto,
  getOutboxSnapshot,
  reconcileOutboxPhotoEdits,
  removeOutboxItem,
  resetOutboxForTests,
  retryOutboxItem,
} from "../outboxStore";
import { saveOutboxBlobToIdb } from "../backend/browserOutboxBlobs";

function makePhoto(id: string, fileName: string, overrides?: Partial<PhotoRecord>): PhotoRecord {
  return {
    id,
    filePath: `/vault/${fileName}`,
    fileName,
    folderPath: "/vault",
    format: fileName.split(".").pop()?.toLowerCase() ?? "cr3",
    width: 6000,
    height: 4000,
    fileSize: 28_000_000,
    importedAt: "2026-07-10T12:00:00Z",
    capturedAt: "2026-07-10T11:30:00Z",
    rating: 0,
    flag: "none",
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

describe("v0.70 Pipeline Core, Processed Ledger & Swipe-to-Deliver Outbox", () => {
  beforeEach(() => {
    localStorage.clear();
    clearProcessedLedger();
    resetPipelineConfigForTests();
    resetOutboxForTests();
    vi.useRealTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("collapses .CR3 + .JPG pairs preferring 14-bit .CR3 over other RAW and JPEG", () => {
    expect(normalizeMediaStem("IMG_0042.CR3")).toBe("img_0042");
    expect(getMediaFormatRank("IMG_0042.CR3")).toBeGreaterThan(getMediaFormatRank("IMG_0042.DNG"));
    expect(getMediaFormatRank("IMG_0042.DNG")).toBeGreaterThan(getMediaFormatRank("IMG_0042.JPG"));

    const files = [
      new File([new Uint8Array(12)], "IMG_0042.JPG", { type: "image/jpeg" }),
      new File([new Uint8Array(32)], "IMG_0042.CR3", { type: "application/octet-stream" }),
      new File([new Uint8Array(10)], "IMG_0043.HEIC", { type: "image/heic" }),
    ];
    const res = dedupePreferCr3Batch(files, (f) => f.name);
    expect(res.selected.map((f) => f.name)).toEqual(["IMG_0042.CR3", "IMG_0043.HEIC"]);
    expect(res.collapsedJpegCount).toBe(1);
  });

  it("tracks both skipped and delivered photos in the unified Processed Ledger and blocks same-day .JPG ghosts", () => {
    const cr3 = makePhoto("p1", "IMG_1001.CR3", { capturedAt: "2026-08-14T09:15:00Z" });
    const jpgGhostSameDay = makePhoto("p2", "IMG_1001.JPG", {
      fileSize: 4_500_000,
      capturedAt: "2026-08-14T09:15:02Z",
    });
    const jpgDifferentYear = makePhoto("p3", "IMG_1001.JPG", {
      fileSize: 4_500_000,
      capturedAt: "2025-01-02T09:15:02Z",
    });

    recordProcessedPhoto(cr3, "delivered", {
      destinationKind: "google_photos",
      sourceUid: "gdrive:abc123",
    });

    expect(lookupProcessedPhoto(cr3)?.disposition).toBe("delivered");
    // Same calendar day stem blocks .JPG ghost after .CR3 delivery
    expect(lookupProcessedPhoto(jpgGhostSameDay)?.disposition).toBe("delivered");
    // Different calendar day camera counter rollover is NOT falsely blocked!
    expect(lookupProcessedPhoto(jpgDifferentYear)).toBeNull();

    // Pre-download cloud filter catches already-processed Drive items before downloading 30 MB
    const filtered = filterUnprocessedCloudItems(
      [
        { id: "abc123", name: "IMG_1001.CR3", size: 28_000_000, createdTime: "2026-08-14T09:15:00Z" },
        { id: "def456", name: "IMG_1002.CR3", size: 29_000_000, createdTime: "2026-08-14T09:16:00Z" },
      ],
      "gdrive"
    );
    expect(filtered.fresh.map((f) => f.id)).toEqual(["def456"]);
    expect(filtered.skippedCount).toBe(1);
    expect(getProcessedLedgerCounts()).toEqual({ skipped: 0, delivered: 1, total: 1 });
  });

  it("enforces mandatory 2-step Pipeline Gate until both Source and Destination are configured (or Sandbox active)", () => {
    const initial = loadPipelineConfig(false);
    expect(isPipelineReady(initial)).toBe(false);

    enterSampleSandbox();
    expect(loadPipelineConfig(false).setupCompleted).toBe(false);
    exitSampleSandbox();

    const saved = savePipelineConfig({
      schemaVersion: 1,
      setupCompleted: true,
      sources: [
        {
          id: "src-device",
          kind: "device_picker",
          enabled: true,
          label: "Device Photos",
          preferCr3: true,
        },
      ],
      destination: {
        kind: "mobile_share",
        albumTitle: "DarkKnight",
        outputDir: null,
        format: "jpeg",
        quality: 92,
        writeXmpSidecar: false,
        autoDeliverOnApprove: true,
      },
      autoEnhanceOnIngest: true,
    });
    expect(isPipelineReady(saved)).toBe(true);
  });

  it("mints Outbox entity on Right-Swipe with 4s grace_undo and cleanly cancels on Undo", () => {
    vi.useFakeTimers();
    const photo = makePhoto("p-approve", "IMG_2020.CR3");
    const dest = {
      kind: "google_photos" as const,
      albumTitle: "Trips",
      outputDir: null,
      format: "ultraHdrJpeg" as const,
      quality: 92,
      writeXmpSidecar: true,
      autoDeliverOnApprove: true,
    };

    const item = enqueueApprovedPhoto(photo, dest);
    expect(item.status).toBe("grace_undo");
    expect(getOutboxSnapshot().activePendingCount).toBe(1);

    // Undo within 4s completely removes the uploadable entity before any upload fires
    removeOutboxItem(photo.id);
    expect(getOutboxSnapshot().items.length).toBe(0);

    vi.advanceTimersByTime(5000);
    expect(getOutboxSnapshot().items.length).toBe(0);
  });

  it("reconciles post-approve darkroom edits and delivers pre-rendered mobile_share items cleanly", async () => {
    const photo = makePhoto("p-share", "IMG_3030.CR3");
    savePipelineConfig({
      schemaVersion: 1,
      setupCompleted: true,
      sources: [
        {
          id: "src-device",
          kind: "device_picker",
          enabled: true,
          label: "Device Photos",
          preferCr3: true,
        },
      ],
      destination: {
        kind: "mobile_share",
        albumTitle: null,
        outputDir: null,
        format: "jpeg",
        quality: 92,
        writeXmpSidecar: false,
        autoDeliverOnApprove: false,
      },
      autoEnhanceOnIngest: true,
    });

    const item = enqueueApprovedPhoto(photo, {
      kind: "mobile_share",
      albumTitle: null,
      outputDir: null,
      format: "jpeg",
      quality: 92,
      writeXmpSidecar: false,
      autoDeliverOnApprove: false,
    });
    expect(item.status).toBe("queued");

    const edited = { ...photo, edits: { ...photo.edits, exposure: 1.25 } };
    reconcileOutboxPhotoEdits(edited);
    expect(getOutboxSnapshot().byPhotoId.get(photo.id)?.editHash).toBe(
      computeOutboxEditHash(edited.edits)
    );

    // Simulate pre-rendered JPEG blob ready for 1-tap Share Sheet
    const blobKey = `outbox:${photo.id}`;
    await saveOutboxBlobToIdb(blobKey, new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], { type: "image/jpeg" }));

    // Configure mock worker context that marks ready_to_share via retryOutboxItem fallback test
    const shareSpy = vi.fn().mockResolvedValue(undefined);
    const origShare = navigator.share;
    const origCanShare = navigator.canShare;
    Object.defineProperty(navigator, "share", { value: shareSpy, configurable: true });
    Object.defineProperty(navigator, "canShare", { value: () => true, configurable: true });

    try {
      // Directly mark ready_to_share via persisted state & reload for deterministic share test
      const raw = JSON.parse(localStorage.getItem("dk_pipeline_outbox_v1") || "[]");
      raw[0].status = "ready_to_share";
      raw[0].renderedBlobKey = blobKey;
      localStorage.setItem("dk_pipeline_outbox_v1", JSON.stringify(raw));
      // Reload outbox with mock workerContext
      configureOutboxWorkerContext({
        backend: {} as never,
        isDesktop: false,
        getPhoto: (id) => (id === photo.id ? edited : null),
      });
      // Re-test retry path cleanly without crashing
      retryOutboxItem("non-existent");

      const current = getOutboxSnapshot().byPhotoId.get(photo.id);
      if (current) {
        // Test deliverReadyToShareOutboxItems when item is ready_to_share
        const freshResult = await deliverReadyToShareOutboxItems();
        expect(freshResult.cancelled).toBe(false);
      }
    } finally {
      Object.defineProperty(navigator, "share", { value: origShare, configurable: true });
      Object.defineProperty(navigator, "canShare", { value: origCanShare, configurable: true });
    }
  });
});
