import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_EDIT_SETTINGS, type PhotoRecord } from "../../types/darkknight";
import type { OutboxItem } from "../../types/pipeline";
import {
  IDB_OUTBOX_BLOBS_STORE,
  resetSharedMediaIdbForTests,
} from "../backend/browserIdbCache";
import {
  getCachedOutboxBlobSync,
  getMaxShareBatchSize,
  isIosShareEnvironment,
  MAX_ANDROID_SHARE_BATCH,
  MAX_ANDROID_SHARE_BYTES,
  prewarmOutboxBlobs,
  resetOutboxRamBlobsForTests,
  saveOutboxBlobToIdb,
} from "../backend/browserOutboxBlobs";
import {
  configureOutboxWorkerContext,
  deliverReadyToShareOutboxItems,
  getOutboxSnapshot,
  resetOutboxForTests,
} from "../outboxStore";
import { resetProcessedLedgerForTests } from "../processedLedger";

const IPHONE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3 Mobile/15E148 Safari/604.1";
const ANDROID_CHROME_UA =
  "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Mobile Safari/537.36";

const origUserAgentDesc = Object.getOwnPropertyDescriptor(navigator, "userAgent");
const origPlatformDesc = Object.getOwnPropertyDescriptor(navigator, "platform");
const origMaxTouchDesc = Object.getOwnPropertyDescriptor(navigator, "maxTouchPoints");
const origShareDesc = Object.getOwnPropertyDescriptor(navigator, "share");
const origCanShareDesc = Object.getOwnPropertyDescriptor(navigator, "canShare");
const origIndexedDbDesc = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
const origCreateObjectUrl = URL.createObjectURL;

function mockPlatform(opts: { userAgent: string; platform: string; maxTouchPoints: number }): void {
  Object.defineProperty(navigator, "userAgent", {
    value: opts.userAgent,
    configurable: true,
  });
  Object.defineProperty(navigator, "platform", {
    value: opts.platform,
    configurable: true,
  });
  Object.defineProperty(navigator, "maxTouchPoints", {
    value: opts.maxTouchPoints,
    configurable: true,
  });
}

function restoreDescriptor(
  target: object,
  prop: string,
  desc: PropertyDescriptor | undefined
): void {
  if (desc) {
    Object.defineProperty(target, prop, desc);
  } else {
    delete (target as Record<string, unknown>)[prop];
  }
}

function makePhoto(index: number): PhotoRecord {
  const id = `photo_${String(index).padStart(3, "0")}`;
  const fileName = `IMG_${String(index).padStart(4, "0")}.CR3`;
  return {
    id,
    filePath: `/trip/${fileName}`,
    fileName,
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
  };
}

function makeReadyOutboxItem(photo: PhotoRecord): OutboxItem {
  const now = "2026-12-01T10:05:00Z";
  return {
    id: `outbox-${photo.id}`,
    photoId: photo.id,
    fileName: photo.fileName,
    destinationKind: "mobile_share",
    editHash: "deadbeef",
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
    renderedBlobKey: `outbox:${photo.id}`,
  };
}

function makeJpegBlob(byteSize?: number): Blob {
  const blob = new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], { type: "image/jpeg" });
  if (typeof byteSize === "number") {
    Object.defineProperty(blob, "size", { value: byteSize, configurable: true });
  }
  return blob;
}

interface MockIdbHandle {
  storeMap: Map<string, Blob>;
  openCalls: number;
  readonlyTxCalls: number;
  readwriteTxCalls: number;
  failNextReadonlyTxWithInvalidState: number;
}

function installMockOutboxIdb(): MockIdbHandle {
  const handle: MockIdbHandle = {
    storeMap: new Map<string, Blob>(),
    openCalls: 0,
    readonlyTxCalls: 0,
    readwriteTxCalls: 0,
    failNextReadonlyTxWithInvalidState: 0,
  };

  const factory = {
    open: () => {
      handle.openCalls += 1;
      const req: Record<string, unknown> = {
        result: null,
        onsuccess: null,
        onerror: null,
        onupgradeneeded: null,
        onblocked: null,
      };
      const db = {
        objectStoreNames: {
          contains: (name: string) => name === IDB_OUTBOX_BLOBS_STORE,
        },
        close: () => {},
        onclose: null,
        onversionchange: null,
        transaction: (storeName: string, mode: IDBTransactionMode) => {
          if (storeName !== IDB_OUTBOX_BLOBS_STORE) {
            throw new Error(`Unexpected store: ${storeName}`);
          }
          if (mode === "readonly") {
            handle.readonlyTxCalls += 1;
            if (handle.failNextReadonlyTxWithInvalidState > 0) {
              handle.failNextReadonlyTxWithInvalidState -= 1;
              throw Object.assign(new Error("The database connection is closing."), {
                name: "InvalidStateError",
              });
            }
          } else {
            handle.readwriteTxCalls += 1;
          }

          const tx: Record<string, unknown> = {
            error: null,
            oncomplete: null,
            onerror: null,
            onabort: null,
          };
          let pendingOps = 0;
          const finishOp = () => {
            pendingOps -= 1;
            if (pendingOps <= 0) {
              queueMicrotask(() => {
                (tx.oncomplete as (() => void) | null)?.();
              });
            }
          };

          const store = {
            get: (key: string) => {
              pendingOps += 1;
              const getReq: Record<string, unknown> = {
                result: undefined,
                error: null,
                onsuccess: null,
                onerror: null,
              };
              queueMicrotask(() => {
                getReq.result = handle.storeMap.get(key);
                (getReq.onsuccess as (() => void) | null)?.();
                finishOp();
              });
              return getReq;
            },
            put: (value: Blob, key: string) => {
              pendingOps += 1;
              handle.storeMap.set(key, value);
              const putReq: Record<string, unknown> = { onsuccess: null, onerror: null };
              queueMicrotask(() => {
                (putReq.onsuccess as (() => void) | null)?.();
                finishOp();
              });
              return putReq;
            },
            delete: (key: string) => {
              pendingOps += 1;
              handle.storeMap.delete(key);
              const delReq: Record<string, unknown> = { onsuccess: null, onerror: null };
              queueMicrotask(() => {
                (delReq.onsuccess as (() => void) | null)?.();
                finishOp();
              });
              return delReq;
            },
          };

          tx.objectStore = () => store;
          return tx;
        },
      };

      queueMicrotask(() => {
        req.result = db;
        (req.onsuccess as (() => void) | null)?.();
      });
      return req;
    },
  };

  Object.defineProperty(globalThis, "indexedDB", {
    value: factory,
    configurable: true,
    writable: true,
  });
  resetSharedMediaIdbForTests();
  return handle;
}

function seedReadyOutboxPhotos(photos: PhotoRecord[]): void {
  const readyItems = photos.map(makeReadyOutboxItem);
  localStorage.setItem("dk_pipeline_outbox_v1", JSON.stringify(readyItems));
  const photoMap = new Map(photos.map((p) => [p.id, p]));
  configureOutboxWorkerContext({
    backend: {} as never,
    isDesktop: false,
    isCatalogReady: () => true,
    getPhoto: (id) => photoMap.get(id) ?? null,
  });
}

describe("v0.79.8 Unlimited iOS Share Batching, Single-Tx Prewarm & Adaptive canShare", () => {
  beforeEach(() => {
    localStorage.clear();
    resetOutboxForTests();
    resetOutboxRamBlobsForTests();
    resetProcessedLedgerForTests();
    resetSharedMediaIdbForTests();
  });

  afterEach(() => {
    restoreDescriptor(navigator, "userAgent", origUserAgentDesc);
    restoreDescriptor(navigator, "platform", origPlatformDesc);
    restoreDescriptor(navigator, "maxTouchPoints", origMaxTouchDesc);
    restoreDescriptor(navigator, "share", origShareDesc);
    restoreDescriptor(navigator, "canShare", origCanShareDesc);
    restoreDescriptor(globalThis, "indexedDB", origIndexedDbDesc);
    Object.defineProperty(URL, "createObjectURL", {
      value: origCreateObjectUrl,
      configurable: true,
      writable: true,
    });
    resetOutboxForTests();
    resetOutboxRamBlobsForTests();
    resetSharedMediaIdbForTests();
    vi.restoreAllMocks();
  });

  it("Test 1 (iOS 78-photo single-tap share): shares all 78 files in 1 navigator.share call, marks all 78 delivered, and clears all 78 blobs", async () => {
    mockPlatform({ userAgent: IPHONE_UA, platform: "iPhone", maxTouchPoints: 5 });
    expect(isIosShareEnvironment()).toBe(true);
    expect(getMaxShareBatchSize()).toBe(Number.POSITIVE_INFINITY);

    const photos = Array.from({ length: 78 }, (_, i) => makePhoto(i + 1));
    seedReadyOutboxPhotos(photos);

    for (const p of photos) {
      await saveOutboxBlobToIdb(`outbox:${p.id}`, makeJpegBlob());
    }
    // Verify all 78 blobs remain synchronously resident in RAM (never evicted by a 10-slot cap)
    for (const p of photos) {
      expect(getCachedOutboxBlobSync(`outbox:${p.id}`)).not.toBeNull();
    }

    const shareSpy = vi.fn().mockResolvedValue(undefined);
    const canShareSpy = vi.fn().mockReturnValue(true);
    Object.defineProperty(navigator, "share", { value: shareSpy, configurable: true });
    Object.defineProperty(navigator, "canShare", { value: canShareSpy, configurable: true });

    const res = await deliverReadyToShareOutboxItems();

    expect(shareSpy).toHaveBeenCalledTimes(1);
    const sharedArg = shareSpy.mock.calls[0][0] as { files: File[]; title: string };
    expect(sharedArg.files.length).toBe(78);
    expect(res).toEqual({ delivered: 78, cancelled: false, remainingReady: 0 });

    const snap = getOutboxSnapshot();
    expect(snap.deliveredCount).toBe(78);
    expect(snap.readyToShareCount).toBe(0);
    for (const p of photos) {
      expect(getCachedOutboxBlobSync(`outbox:${p.id}`)).toBeNull();
    }
  });

  it("Test 2 (iOS canShare binary-search fallback): shares exact 55 files out of 120 without falling back to individual downloads", async () => {
    mockPlatform({ userAgent: IPHONE_UA, platform: "iPhone", maxTouchPoints: 5 });

    const photos = Array.from({ length: 120 }, (_, i) => makePhoto(i + 1));
    seedReadyOutboxPhotos(photos);

    for (const p of photos) {
      await saveOutboxBlobToIdb(`outbox:${p.id}`, makeJpegBlob());
    }

    const shareSpy = vi.fn().mockResolvedValue(undefined);
    const canShareSpy = vi.fn((data?: ShareData) => (data?.files?.length ?? 0) <= 55);
    const createUrlSpy = vi.fn(() => "blob:should-not-download");
    Object.defineProperty(navigator, "share", { value: shareSpy, configurable: true });
    Object.defineProperty(navigator, "canShare", { value: canShareSpy, configurable: true });
    Object.defineProperty(URL, "createObjectURL", { value: createUrlSpy, configurable: true });

    const res = await deliverReadyToShareOutboxItems();

    expect(shareSpy).toHaveBeenCalledTimes(1);
    const sharedArg = shareSpy.mock.calls[0][0] as { files: File[]; title: string };
    expect(sharedArg.files.length).toBe(55);
    expect(createUrlSpy).not.toHaveBeenCalled();

    expect(res).toEqual({ delivered: 55, cancelled: false, remainingReady: 65 });
    const snap = getOutboxSnapshot();
    expect(snap.deliveredCount).toBe(55);
    expect(snap.readyToShareCount).toBe(65);
  });

  it("Test 3 (Android Chrome 78-photo cap + 45 MB byte cap): slices to 10, prewarms next 10, and enforces 45 MB byte budget", async () => {
    mockPlatform({
      userAgent: ANDROID_CHROME_UA,
      platform: "Linux armv8l",
      maxTouchPoints: 5,
    });
    expect(isIosShareEnvironment()).toBe(false);
    expect(getMaxShareBatchSize()).toBe(MAX_ANDROID_SHARE_BATCH);

    const mockIdb = installMockOutboxIdb();
    const photos = Array.from({ length: 78 }, (_, i) => makePhoto(i + 1));
    seedReadyOutboxPhotos(photos);

    // Put all 78 blobs into IDB, then prewarm first 10 into RAM
    for (const p of photos) {
      mockIdb.storeMap.set(`outbox:${p.id}`, makeJpegBlob(1024));
    }
    await prewarmOutboxBlobs(photos.slice(0, 10).map((p) => `outbox:${p.id}`));

    const shareSpy = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "share", { value: shareSpy, configurable: true });
    Object.defineProperty(navigator, "canShare", { value: () => true, configurable: true });

    const res = await deliverReadyToShareOutboxItems();

    expect(shareSpy).toHaveBeenCalledTimes(1);
    expect((shareSpy.mock.calls[0][0] as { files: File[] }).files.length).toBe(10);
    expect(res).toEqual({ delivered: 10, cancelled: false, remainingReady: 68 });

    const snap = getOutboxSnapshot();
    expect(snap.deliveredCount).toBe(10);
    expect(snap.readyToShareCount).toBe(68);

    // Wait briefly for the automatic post-delivery prewarmReadyOutboxBlobs() IDB read
    await new Promise((r) => setTimeout(r, 15));
    // Next 10 items (indices 10..19 -> photos 11..20) must now be hot in RAM!
    for (let i = 10; i < 20; i += 1) {
      expect(getCachedOutboxBlobSync(`outbox:${photos[i].id}`)).not.toBeNull();
    }

    // Verify 45 MB byte cap on Android Chrome (5 x 15 MB = 75 MB -> shares 3 = 45 MB)
    resetOutboxForTests();
    resetOutboxRamBlobsForTests();
    const heavyPhotos = Array.from({ length: 5 }, (_, i) => makePhoto(200 + i));
    seedReadyOutboxPhotos(heavyPhotos);
    for (const p of heavyPhotos) {
      await saveOutboxBlobToIdb(`outbox:${p.id}`, makeJpegBlob(15 * 1024 * 1024));
    }
    shareSpy.mockClear();

    const heavyRes = await deliverReadyToShareOutboxItems();
    expect(shareSpy).toHaveBeenCalledTimes(1);
    const heavyShared = (shareSpy.mock.calls[0][0] as { files: File[] }).files;
    expect(heavyShared.length).toBe(Math.floor(MAX_ANDROID_SHARE_BYTES / (15 * 1024 * 1024)));
    expect(heavyRes).toEqual({ delivered: 3, cancelled: false, remainingReady: 2 });

    // Single oversized file (> 45 MB) is still shared (always takes at least 1 file)
    resetOutboxForTests();
    resetOutboxRamBlobsForTests();
    const hugePhoto = [makePhoto(301), makePhoto(302)];
    seedReadyOutboxPhotos(hugePhoto);
    await saveOutboxBlobToIdb(`outbox:${hugePhoto[0].id}`, makeJpegBlob(60 * 1024 * 1024));
    await saveOutboxBlobToIdb(`outbox:${hugePhoto[1].id}`, makeJpegBlob(2 * 1024 * 1024));
    shareSpy.mockClear();

    const hugeRes = await deliverReadyToShareOutboxItems();
    expect(shareSpy).toHaveBeenCalledTimes(1);
    expect((shareSpy.mock.calls[0][0] as { files: File[] }).files.length).toBe(1);
    expect(hugeRes).toEqual({ delivered: 1, cancelled: false, remainingReady: 1 });
  });

  it("Test 4 (Single-transaction prewarmOutboxBlobs + InvalidStateError retry): warms 78 blobs in 1 IDB tx on iOS and retries cleanly on closed DB", async () => {
    mockPlatform({ userAgent: IPHONE_UA, platform: "iPhone", maxTouchPoints: 5 });
    const mockIdb = installMockOutboxIdb();

    const keys = Array.from({ length: 78 }, (_, i) => `outbox:photo_${String(i + 1).padStart(3, "0")}`);
    for (const k of keys) {
      mockIdb.storeMap.set(k, makeJpegBlob());
    }

    // 1. Happy path: 78 blobs prewarmed in ONE readonly IDB transaction and NONE evicted
    const warmed = await prewarmOutboxBlobs(keys);
    expect(warmed).toBe(78);
    expect(mockIdb.readonlyTxCalls).toBe(1);
    for (const k of keys) {
      expect(getCachedOutboxBlobSync(k)).not.toBeNull();
    }

    // 2. InvalidStateError retry path (simulates iOS closing IDB connection in background)
    resetOutboxRamBlobsForTests();
    mockIdb.readonlyTxCalls = 0;
    const opensBefore = mockIdb.openCalls;
    mockIdb.failNextReadonlyTxWithInvalidState = 1;

    const retriedWarmed = await prewarmOutboxBlobs(keys);
    expect(retriedWarmed).toBe(78);
    expect(mockIdb.openCalls).toBe(opensBefore + 1); // invalidated + reopened fresh IDB connection
    expect(mockIdb.readonlyTxCalls).toBe(2); // 1 failed InvalidStateError + 1 single-tx retry
    for (const k of keys) {
      expect(getCachedOutboxBlobSync(k)).not.toBeNull();
    }
  });

  it("Test 5 (User cancels iOS Share Sheet AbortError): marks zero of 78 delivered and preserves all 78 blobs", async () => {
    mockPlatform({ userAgent: IPHONE_UA, platform: "iPhone", maxTouchPoints: 5 });

    const photos = Array.from({ length: 78 }, (_, i) => makePhoto(i + 1));
    seedReadyOutboxPhotos(photos);

    for (const p of photos) {
      await saveOutboxBlobToIdb(`outbox:${p.id}`, makeJpegBlob());
    }

    const abortErr = Object.assign(new Error("Share canceled"), { name: "AbortError" });
    const shareSpy = vi.fn().mockRejectedValue(abortErr);
    Object.defineProperty(navigator, "share", { value: shareSpy, configurable: true });
    Object.defineProperty(navigator, "canShare", { value: () => true, configurable: true });

    const res = await deliverReadyToShareOutboxItems();

    expect(shareSpy).toHaveBeenCalledTimes(1);
    expect(res).toEqual({ delivered: 0, cancelled: true, remainingReady: 78 });

    const snap = getOutboxSnapshot();
    expect(snap.deliveredCount).toBe(0);
    expect(snap.readyToShareCount).toBe(78);
    for (const p of photos) {
      expect(getCachedOutboxBlobSync(`outbox:${p.id}`)).not.toBeNull();
    }
  });

  it("detects iPadOS desktop-class MacIntel multi-touch as iOS and desktop macOS as non-iOS", () => {
    mockPlatform({
      userAgent:
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15",
      platform: "MacIntel",
      maxTouchPoints: 5,
    });
    expect(isIosShareEnvironment()).toBe(true);
    expect(getMaxShareBatchSize()).toBe(Number.POSITIVE_INFINITY);

    mockPlatform({
      userAgent:
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15",
      platform: "MacIntel",
      maxTouchPoints: 0,
    });
    expect(isIosShareEnvironment()).toBe(false);
    expect(getMaxShareBatchSize()).toBe(10);
  });
});
