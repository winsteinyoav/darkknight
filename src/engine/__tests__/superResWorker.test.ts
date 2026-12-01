// @vitest-environment jsdom
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  upscaleStructureTensorAutoRgba,
  upscaleStructureTensorTiledRgba,
} from "../structureTensorSuperRes";
import {
  applyMultiScaleNightDenoise,
  upscaleImageRgba,
} from "../superResEngine";
import { applyPatchNlmNightDenoise } from "../nightDenoise";
import {
  SuperResWorkerRequest,
  SuperResWorkerResponse,
  processSuperResWorkerRequest,
} from "../workers/superRes.worker";
import {
  SuperResCancelledError,
  SuperResProgressInfo,
  runSuperResInWorker,
} from "../superResWorkerClient";
import { SuperResolutionModal } from "../../components/SuperResolutionModal";
import { createDefaultEditSettings, PhotoRecord } from "../../types/darkknight";
import { NIGHT_DENOISE_PRESET } from "../../types/enhanceTypes";
import { createBrowserBackend } from "../../services/backend";
import {
  MAX_IMPORTED_MEDIA_RAM_ENTRIES,
  getImportedMediaCacheStats,
  resetImportedMediaCacheTelemetry,
} from "../../services/backend/browserCr3Import";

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
    this.map.set(key, String(value));
  }
}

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

function buildSyntheticCr3Bytes(width: number, height: number, markerByte: number): Uint8Array {
  const ftyp = makeIsoBox(
    "ftyp",
    concatBytes(asciiBytes("crx "), u32be(0), asciiBytes("crx isom"))
  );
  // Minimal valid JPEG SOI + SOF0 + unique APP0 comment payload + EOI
  const sof0 = new Uint8Array([
    0xff, 0xc0, 0x00, 0x0b, 0x08,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x01, 0x01, 0x11, 0x00,
  ]);
  const com = new Uint8Array([0xff, 0xfe, 0x00, 0x04, markerByte & 0xff, 0x42]);
  const jpeg = concatBytes(
    new Uint8Array([0xff, 0xd8]),
    sof0,
    com,
    new Uint8Array([0xff, 0xd9])
  );
  const prvw = makeIsoBox("PRVW", concatBytes(new Uint8Array(16), jpeg));
  const prvwUuid = makeIsoBox(
    "uuid",
    concatBytes(
      hexToBytes("eaf42b5e1c984b88b9fbb7dc406e4d16"),
      new Uint8Array(8),
      prvw
    )
  );
  return concatBytes(ftyp, prvwUuid);
}

function makeGradientRgba(w: number, h: number): Uint8ClampedArray {
  const buf = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) << 2;
      buf[i] = Math.round((x / Math.max(1, w - 1)) * 220) + 15;
      buf[i + 1] = Math.round((y / Math.max(1, h - 1)) * 200) + 20;
      buf[i + 2] = ((x + y) & 1) ? 140 : 90;
      buf[i + 3] = 255;
    }
  }
  return buf;
}

function makeMockPhoto(): PhotoRecord {
  return {
    id: "photo-worker-test-1",
    filePath: "demo://demo-05-atrium-geometry",
    fileName: "DK_005_Atrium_R50.CR3",
    folderPath: "Demo Sample Gallery",
    width: 1000,
    height: 1000,
    fileSize: 24_000_000,
    format: "cr3",
    capturedAt: "2026-10-05T16:30:00.000Z",
    importedAt: "2026-10-05T16:30:00.000Z",
    rating: 0,
    flag: "none",
    colorLabel: "none",
    exif: {
      cameraMake: "Canon",
      cameraModel: "Canon EOS R50",
      lens: "RF-S18-45mm F4.5-6.3 IS STM",
      iso: 200,
      shutterSpeed: "1/500",
      aperture: 5.6,
      focalLength: 35,
    },
    edits: createDefaultEditSettings(),
    isVirtualCopy: false,
    parentPhotoId: null,
    copyName: null,
    keywords: [],
  };
}

interface MockIdbControls {
  store: Map<string, unknown>;
  cursorOpenCount: number;
  getCount: number;
  putCount: number;
  failPutWithQuota: boolean;
  install: () => void;
  restore: () => void;
}

function createMockIndexedDb(): MockIdbControls {
  const original = (globalThis as { indexedDB?: IDBFactory }).indexedDB;
  const controls: MockIdbControls = {
    store: new Map<string, unknown>(),
    cursorOpenCount: 0,
    getCount: 0,
    putCount: 0,
    failPutWithQuota: false,
    install() {
      const mockFactory = {
        open() {
          const req: Record<string, unknown> = {};
          const db = {
            objectStoreNames: { contains: () => true },
            createObjectStore: () => ({}),
            close: () => {},
            transaction(_storeName: string, _mode: string) {
              const tx: Record<string, unknown> = {
                error: null,
                oncomplete: null,
                onerror: null,
                onabort: null,
                objectStore() {
                  return {
                    put(val: unknown, key: string) {
                      controls.putCount++;
                      const putReq: Record<string, unknown> = { error: null };
                      queueMicrotask(() => {
                        if (controls.failPutWithQuota) {
                          const err = new DOMException(
                            "The quota has been exceeded.",
                            "QuotaExceededError"
                          );
                          putReq.error = err;
                          tx.error = err;
                          if (typeof putReq.onerror === "function") {
                            (putReq.onerror as () => void)();
                          } else if (typeof tx.onerror === "function") {
                            (tx.onerror as () => void)();
                          }
                          return;
                        }
                        controls.store.set(key, val);
                        if (typeof tx.oncomplete === "function") {
                          (tx.oncomplete as () => void)();
                        }
                      });
                      return putReq;
                    },
                    get(key: string) {
                      controls.getCount++;
                      const getReq: Record<string, unknown> = { result: undefined };
                      queueMicrotask(() => {
                        getReq.result = controls.store.get(key);
                        if (typeof getReq.onsuccess === "function") {
                          (getReq.onsuccess as () => void)();
                        }
                      });
                      return getReq;
                    },
                    delete(key: string) {
                      controls.store.delete(key);
                      queueMicrotask(() => {
                        if (typeof tx.oncomplete === "function") {
                          (tx.oncomplete as () => void)();
                        }
                      });
                      return {};
                    },
                    openCursor() {
                      controls.cursorOpenCount++;
                      const entries = Array.from(controls.store.entries());
                      let idx = 0;
                      const cursorReq: Record<string, unknown> = { result: null };
                      const step = () => {
                        if (idx < entries.length) {
                          const [k, v] = entries[idx++];
                          cursorReq.result = {
                            key: k,
                            value: v,
                            continue: () => queueMicrotask(step),
                          };
                        } else {
                          cursorReq.result = null;
                        }
                        if (typeof cursorReq.onsuccess === "function") {
                          (cursorReq.onsuccess as () => void)();
                        }
                      };
                      queueMicrotask(step);
                      return cursorReq;
                    },
                  };
                },
              };
              return tx;
            },
          };
          queueMicrotask(() => {
            req.result = db;
            if (typeof req.onsuccess === "function") {
              (req.onsuccess as () => void)();
            }
          });
          return req;
        },
      };
      Object.defineProperty(globalThis, "indexedDB", {
        value: mockFactory,
        configurable: true,
        writable: true,
      });
    },
    restore() {
      Object.defineProperty(globalThis, "indexedDB", {
        value: original,
        configurable: true,
        writable: true,
      });
    },
  };
  return controls;
}

afterEach(() => {
  cleanup();
  resetImportedMediaCacheTelemetry();
  vi.restoreAllMocks();
});

describe("ARCH-025 — Structure-Tensor Tile Progress & Patch-NLM Deduplication", () => {
  it("emits per-tile progress callbacks cleanly for both untiled and multi-tile runs", () => {
    const small = makeGradientRgba(32, 24);
    const smallEvents: Array<[number, number]> = [];
    upscaleStructureTensorAutoRgba(
      small,
      32,
      24,
      64,
      48,
      2,
      55,
      (done, total) => smallEvents.push([done, total])
    );
    expect(smallEvents).toEqual([[1, 1]]);

    // 4-tile grid (2x2 with tileSize=64 on 100x100)
    const tiledSrc = makeGradientRgba(100, 100);
    const tileEvents: Array<[number, number]> = [];
    const out = upscaleStructureTensorTiledRgba(
      tiledSrc,
      100,
      100,
      2,
      55,
      64,
      16,
      (done, total) => tileEvents.push([done, total])
    );
    expect(out.length).toBe(200 * 200 * 4);
    expect(tileEvents).toEqual([
      [1, 4],
      [2, 4],
      [3, 4],
      [4, 4],
    ]);
  });

  it("delegates superResEngine.applyMultiScaleNightDenoise directly to star-preserving applyPatchNlmNightDenoise", () => {
    const w = 36;
    const h = 36;
    const src = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) << 2;
        const n = ((x * 37 + y * 53) % 29) - 14;
        src[i] = Math.max(0, Math.min(255, 32 + n));
        src[i + 1] = Math.max(0, Math.min(255, 30 - n));
        src[i + 2] = Math.max(0, Math.min(255, 36 + n));
        src[i + 3] = 255;
      }
    }
    // Plant a sharp 1x1 star in center
    const starIdx = (18 * w + 18) << 2;
    src[starIdx] = 250;
    src[starIdx + 1] = 248;
    src[starIdx + 2] = 242;

    const viaEngine = applyMultiScaleNightDenoise(src, w, h, NIGHT_DENOISE_PRESET);
    const viaPatchNlm = applyPatchNlmNightDenoise(src, w, h, NIGHT_DENOISE_PRESET);

    // Bit-exact delegation parity!
    expect(viaEngine).toEqual(viaPatchNlm);
    // Star peak preserved sharply
    expect(viaEngine[starIdx]).toBeGreaterThanOrEqual(240);

    // nrNightMode: false returns an unmodified copy cleanly
    const bypassed = applyMultiScaleNightDenoise(src, w, h, {
      ...NIGHT_DENOISE_PRESET,
      nrNightMode: false,
    });
    expect(bypassed).toEqual(src);
    expect(bypassed).not.toBe(src);
  });
});

describe("ARCH-025 — Zero-Copy Transferable SuperRes Web Worker Client & < 50 ms Cancel", () => {
  it("runs cleanly in jsdom fallback when global Worker is undefined, emitting 0 -> 100% progress", async () => {
    expect(typeof Worker).toBe("undefined");
    const src = makeGradientRgba(28, 20);
    const progressLog: SuperResProgressInfo[] = [];

    const handle = runSuperResInWorker({
      srcRgba: src,
      width: 28,
      height: 20,
      options: { scale: 2, denoiseStrength: 10, sharpenStrength: 55 },
      onProgress: (info) => progressLog.push(info),
    });

    const result = await handle.promise;
    const direct = upscaleImageRgba(src, 28, 20, {
      scale: 2,
      denoiseStrength: 10,
      sharpenStrength: 55,
    });

    expect(result.width).toBe(56);
    expect(result.height).toBe(40);
    expect(result.rgba).toEqual(direct.rgba);
    expect(progressLog.length).toBeGreaterThanOrEqual(2);
    expect(progressLog[0].percent).toBe(0);
    expect(progressLog[progressLog.length - 1].percent).toBe(100);
  });

  it("cancels jsdom fallback cleanly in < 50 ms with SuperResCancelledError", async () => {
    const src = makeGradientRgba(48, 48);
    const handle = runSuperResInWorker({
      srcRgba: src,
      width: 48,
      height: 48,
      options: { scale: 4, denoiseStrength: 20, sharpenStrength: 60 },
    });

    const t0 = performance.now();
    handle.cancel();

    await expect(handle.promise).rejects.toBeInstanceOf(SuperResCancelledError);
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(50);
  });

  it("transfers ArrayBuffers zero-copy via Worker protocol, forwards progress 0 -> 100%, and terminates on done", async () => {
    const src = makeGradientRgba(24, 16);
    const srcSnapshot = new Uint8ClampedArray(src);
    let transferredIn: Transferable[] | undefined;
    let transferredOut: Transferable[] | undefined;
    let terminated = false;

    const fakeWorker = {
      onmessage: null as ((ev: MessageEvent<SuperResWorkerResponse>) => void) | null,
      onerror: null as ((ev: ErrorEvent) => void) | null,
      postMessage(req: SuperResWorkerRequest, transfer?: Transferable[]) {
        transferredIn = transfer;
        queueMicrotask(() => {
          processSuperResWorkerRequest(req, (msg, outTransfer) => {
            if (outTransfer) transferredOut = outTransfer;
            fakeWorker.onmessage?.({ data: msg } as MessageEvent<SuperResWorkerResponse>);
          });
        });
      },
      terminate() {
        terminated = true;
      },
    } as unknown as Worker;

    const percents: number[] = [];
    const { promise } = runSuperResInWorker({
      srcRgba: src,
      width: 24,
      height: 16,
      options: { scale: 2, denoiseStrength: 0, sharpenStrength: 55 },
      onProgress: ({ percent }) => percents.push(percent),
      createWorker: () => fakeWorker,
    });

    const res = await promise;
    expect(res.width).toBe(48);
    expect(res.height).toBe(32);
    expect(percents[0]).toBe(0);
    expect(percents[percents.length - 1]).toBe(100);
    expect(transferredIn?.length).toBe(1);
    expect(transferredIn?.[0]).toBeInstanceOf(ArrayBuffer);
    expect(transferredOut?.length).toBe(1);
    expect(transferredOut?.[0]).toBeInstanceOf(ArrayBuffer);
    expect(terminated).toBe(true);
    // Caller's input buffer remains intact and un-neutered
    expect(src).toEqual(srcSnapshot);
  });

  it("terminates active Web Worker immediately (< 50 ms) on cancel() with SuperResCancelledError", async () => {
    const src = makeGradientRgba(32, 32);
    let terminated = false;

    const hangingWorker = {
      onmessage: null as ((ev: MessageEvent<SuperResWorkerResponse>) => void) | null,
      onerror: null as ((ev: ErrorEvent) => void) | null,
      postMessage() {
        // Simulates a long-running multi-tile 4x upscale in flight
      },
      terminate() {
        terminated = true;
      },
    } as unknown as Worker;

    const handle = runSuperResInWorker({
      srcRgba: src,
      width: 32,
      height: 32,
      options: { scale: 4, denoiseStrength: 25, sharpenStrength: 55 },
      createWorker: () => hangingWorker,
    });

    const t0 = performance.now();
    handle.cancel();

    await expect(handle.promise).rejects.toBeInstanceOf(SuperResCancelledError);
    const elapsedMs = performance.now() - t0;
    expect(terminated).toBe(true);
    expect(elapsedMs).toBeLessThan(50);
  });

  it("SuperResolutionModal exposes live progress bar/label and enabled Cancel button that aborts without calling onConfirm", async () => {
    let terminated = false;
    const originalWorker = (globalThis as { Worker?: typeof Worker }).Worker;

    // Install a controlled mock Worker so modal stays in-flight while we inspect progress UI and click Cancel
    const pendingCallbacks: Array<() => void> = [];
    class ControlledMockWorker {
      onmessage: ((ev: MessageEvent<SuperResWorkerResponse>) => void) | null = null;
      onerror: ((ev: ErrorEvent) => void) | null = null;
      postMessage(req: SuperResWorkerRequest) {
        pendingCallbacks.push(() => {
          this.onmessage?.({
            data: {
              type: "progress",
              id: req.id,
              percent: 50,
              completedTiles: 2,
              totalTiles: 4,
            },
          } as MessageEvent<SuperResWorkerResponse>);
        });
      }
      terminate() {
        terminated = true;
      }
    }

    Object.defineProperty(globalThis, "Worker", {
      value: ControlledMockWorker,
      configurable: true,
      writable: true,
    });

    try {
      const onClose = vi.fn();
      const onConfirm = vi.fn();

      render(
        React.createElement(SuperResolutionModal, {
          isOpen: true,
          photo: makeMockPhoto(),
          onClose,
          onConfirm,
        })
      );

      expect(screen.getByTestId("super-res-engine-badge").textContent).toContain(
        "Structure-Tensor IBP (Tiled)"
      );

      // Start upscale
      fireEvent.click(screen.getByTestId("btn-confirm-super-res"));

      const progressBar = await screen.findByTestId("super-res-progress-bar");
      const progressLabel = screen.getByTestId("super-res-progress-label");
      const cancelBtn = screen.getByTestId("btn-cancel-super-res") as HTMLButtonElement;

      expect(progressBar).toBeTruthy();
      expect(cancelBtn.disabled).toBe(false);

      // Deliver 50% tile progress inside act()
      await act(async () => {
        const cb = pendingCallbacks[pendingCallbacks.length - 1];
        cb?.();
      });

      await waitFor(() => {
        expect(progressBar.getAttribute("aria-valuenow")).toBe("50");
        expect(progressLabel.textContent).toContain("50%");
      });

      const t0 = performance.now();
      await act(async () => {
        fireEvent.click(cancelBtn);
        await Promise.resolve();
      });
      const cancelElapsed = performance.now() - t0;

      expect(cancelElapsed).toBeLessThan(50);
      expect(terminated).toBe(true);
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(onConfirm).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(globalThis, "Worker", {
        value: originalWorker,
        configurable: true,
        writable: true,
      });
    }
  });
});

describe("ARCH-027 — Lazy On-Demand IndexedDB CR3 Media Cache & Bounded 8-Slot RAM LRU", () => {
  it("performs 0 eager IDB cursor dumps on boot, bounds 20 imported .CR3 photos to <= 8 RAM entries, and reloads evicted items lazily", async () => {
    const mockIdb = createMockIndexedDb();
    mockIdb.install();
    try {
      const storage = new MemoryStorage();
      const backend = createBrowserBackend({ storage, autoSeed: false });

      // Boot must NOT call openCursor() / loadAllImportedMediaFromIdb()!
      await backend.listPhotos();
      expect(mockIdb.cursorOpenCount).toBe(0);
      expect(getImportedMediaCacheStats().ramEntries).toBe(0);
      expect(getImportedMediaCacheStats().maxRamEntries).toBe(
        MAX_IMPORTED_MEDIA_RAM_ENTRIES
      );
      expect(MAX_IMPORTED_MEDIA_RAM_ENTRIES).toBe(8);

      // Import 20 distinct synthetic Canon .CR3 files
      const files: File[] = [];
      for (let i = 0; i < 20; i++) {
        const bytes = buildSyntheticCr3Bytes(1600 + i * 2, 1000 + i * 2, i + 1);
        files.push(
          new File(
            [bytes.buffer as ArrayBuffer],
            `EOS_R50_${String(i + 1).padStart(2, "0")}.CR3`,
            { type: "image/x-canon-cr3" }
          )
        );
      }

      const imported = await backend.importBrowserFiles(files);
      expect(imported.importedCount).toBe(20);
      expect(imported.photos.length).toBe(20);

      // RAM LRU is strictly bounded to <= 8 entries even after importing 20 .CR3 photos!
      const statsAfterImport = getImportedMediaCacheStats();
      expect(statsAfterImport.ramEntries).toBeLessThanOrEqual(8);
      expect(statsAfterImport.ramEntries).toBe(8);
      expect(statsAfterImport.maxRamEntries).toBe(8);
      expect(statsAfterImport.idbQuotaExceeded).toBe(false);
      expect(mockIdb.store.size).toBe(20);
      expect(mockIdb.cursorOpenCount).toBe(0);

      // Request evicted photo #0 -> lazily loaded from IndexedDB on demand!
      const evictedPhoto0 = imported.photos[0];
      const getCountBefore = mockIdb.getCount;
      const preview0 = await backend.getPhotoPreview(evictedPhoto0.id);
      expect(mockIdb.getCount).toBeGreaterThan(getCountBefore);
      expect(preview0.dataUrl.startsWith("data:image/jpeg;base64,")).toBe(true);
      expect(preview0.width).toBe(1600);
      expect(preview0.height).toBe(1000);

      // RAM LRU stays strictly <= 8 after reloading evicted entry!
      expect(getImportedMediaCacheStats().ramEntries).toBeLessThanOrEqual(8);

      // Simulate full app reload (fresh backend instance backed by same storage + IDB):
      // Boot performs 0 eager cursor dumps and 0 RAM entries until a photo is actually requested!
      const reloaded = createBrowserBackend({ storage, autoSeed: false });
      const reloadedPhotos = await reloaded.listPhotos();
      expect(reloadedPhotos.length).toBe(20);
      expect(mockIdb.cursorOpenCount).toBe(0);
      expect(getImportedMediaCacheStats().ramEntries).toBe(0);

      // Demand-loading photo #2 fetches only that photo cleanly from IDB
      const evictedPhoto2 = imported.photos[2];
      const thumb2 = await reloaded.getPhotoThumbnail(evictedPhoto2.id);
      expect(thumb2.dataUrl.startsWith("data:image/jpeg;base64,")).toBe(true);
      expect(thumb2.width).toBe(1604);
      expect(getImportedMediaCacheStats().ramEntries).toBe(1);
    } finally {
      mockIdb.restore();
    }
  });

  it("handles IndexedDB QuotaExceededError gracefully without throwing and exposes idbQuotaExceeded telemetry", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const mockIdb = createMockIndexedDb();
    mockIdb.failPutWithQuota = true;
    mockIdb.install();
    try {
      const storage = new MemoryStorage();
      const quotaEvents: string[] = [];
      const backend = createBrowserBackend({
        storage,
        autoSeed: false,
        onQuotaExceeded: (info) => quotaEvents.push(info.key),
      });

      const bytes = buildSyntheticCr3Bytes(1620, 1080, 99);
      const file = new File(
        [bytes.buffer as ArrayBuffer],
        "IMG_QUOTA_TEST.CR3",
        { type: "image/x-canon-cr3" }
      );

      const res = await backend.importBrowserFiles([file]);
      expect(res.importedCount).toBe(1);

      const stats = getImportedMediaCacheStats();
      expect(stats.idbQuotaExceeded).toBe(true);
      expect(stats.ramEntries).toBe(1);
      expect(quotaEvents.length).toBeGreaterThanOrEqual(1);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("QuotaExceededError")
      );

      // Preview is still served cleanly from RAM LRU!
      const preview = await backend.getPhotoPreview(res.photos[0].id);
      expect(preview.dataUrl.startsWith("data:image/jpeg;base64,")).toBe(true);
    } finally {
      warnSpy.mockRestore();
      mockIdb.restore();
    }
  });
});
