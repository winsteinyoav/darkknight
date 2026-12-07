/**
 * Single-worker serialized WASM RAW decoder scheduler with iPhone Safari memory discipline:
 * - Strictly 1 worker at a time (never runs 2 WASM heaps concurrently on mobile)
 * - Priority queue so selecting a photo in Develop jumps it to the front
 * - Automatic idle & post-export `worker.terminate()` so WebKit reclaims WASM linear memory
 * - Never executes under Tauri Desktop, Vitest/jsdom, or when `.wasm` cannot load
 */

import { detectRawDecodeProfile } from "./deviceProfile";
import { isJsdomEnv } from "./previewImageCache";
import type {
  RawWasmDecodeMeta,
  RawWasmDecodeRequest,
  RawWasmMode,
  RawWasmWorkerResponse,
} from "./rawWasm.worker";

export type { RawWasmDecodeMeta, RawWasmMode };

export interface RawWasmDecodedResult {
  mode: RawWasmMode;
  width: number;
  height: number;
  blob?: Blob;
  dataUrl?: string;
  rgb16Buffer?: ArrayBuffer;
  meta: RawWasmDecodeMeta;
}

interface QueuedRawJob {
  jobId: number;
  photoId: string;
  loadBytes: () => Promise<ArrayBuffer | null>;
  mode: RawWasmMode;
  maxPreviewEdge: number;
  fallbackOrientation: number;
  recycleAfter: boolean;
  skipDataUrl: boolean;
  resolve: (res: RawWasmDecodedResult | null) => void;
}

let nextJobId = 1;
let activeWorker: Worker | null = null;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let wasmUnavailable = false;
let runningJob: QueuedRawJob | null = null;
const pendingQueue: QueuedRawJob[] = [];

function isTauriRuntime(): boolean {
  return (
    typeof window !== "undefined" &&
    ("__TAURI_INTERNALS__" in window ||
      "__TAURI__" in window ||
      window.location?.protocol === "tauri:" ||
      window.location?.hostname === "tauri.localhost")
  );
}

export function isRawWasmSupported(): boolean {
  if (wasmUnavailable) return false;
  if (isTauriRuntime() || isJsdomEnv()) return false;
  if (typeof window === "undefined") return false;
  if (typeof Worker === "undefined" || typeof WebAssembly === "undefined") return false;
  return true;
}

function clearIdleTimer(): void {
  if (idleTimer !== null) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
}

export function terminateRawWasmWorker(): void {
  clearIdleTimer();
  const inflight = runningJob;
  runningJob = null;
  if (activeWorker) {
    try {
      activeWorker.terminate();
    } catch {
      // ignore
    }
    activeWorker = null;
  }
  if (inflight) {
    inflight.resolve(null);
  }
}

function scheduleIdleRecycle(): void {
  clearIdleTimer();
  const profile = detectRawDecodeProfile();
  idleTimer = setTimeout(() => {
    if (!runningJob && pendingQueue.length === 0) {
      terminateRawWasmWorker();
    }
  }, profile.workerIdleRecycleMs);
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(new Error("Failed to encode decoded RAW preview"));
    reader.readAsDataURL(blob);
  });
}

function applyExif2dTransform(
  ctx: CanvasRenderingContext2D,
  orientation: number,
  drawW: number,
  drawH: number
): void {
  switch (orientation) {
    case 2: ctx.transform(-1, 0, 0, 1, drawW, 0); break;
    case 3: ctx.transform(-1, 0, 0, -1, drawW, drawH); break;
    case 4: ctx.transform(1, 0, 0, -1, 0, drawH); break;
    case 5: ctx.transform(0, 1, 1, 0, 0, 0); break;
    case 6: ctx.transform(0, 1, -1, 0, drawH, 0); break;
    case 7: ctx.transform(0, -1, -1, 0, drawH, drawW); break;
    case 8: ctx.transform(0, -1, 1, 0, 0, drawW); break;
    default: break;
  }
}

function rgbaBufferToDataUrl(
  rgbaBuffer: ArrayBuffer,
  width: number,
  height: number,
  orientation: number,
  maxPreviewEdge: number
): { dataUrl: string; width: number; height: number } | null {
  if (typeof document === "undefined" || typeof ImageData === "undefined") return null;
  const srcCanvas = document.createElement("canvas");
  srcCanvas.width = width;
  srcCanvas.height = height;
  const srcCtx = srcCanvas.getContext("2d");
  if (!srcCtx) return null;
  const imgData = new ImageData(new Uint8ClampedArray(rgbaBuffer), width, height);
  srcCtx.putImageData(imgData, 0, 0);

  const swapped = orientation >= 5 && orientation <= 8;
  const orientedW = swapped ? height : width;
  const orientedH = swapped ? width : height;
  const cap = Math.max(512, maxPreviewEdge || 2048);
  const scale = Math.min(1, cap / Math.max(orientedW, orientedH));
  const outW = Math.max(1, Math.round(orientedW * scale));
  const outH = Math.max(1, Math.round(orientedH * scale));
  const drawW = swapped ? outH : outW;
  const drawH = swapped ? outW : outH;

  const dstCanvas = document.createElement("canvas");
  dstCanvas.width = outW;
  dstCanvas.height = outH;
  const dstCtx = dstCanvas.getContext("2d");
  if (!dstCtx) {
    srcCanvas.width = 0;
    srcCanvas.height = 0;
    return null;
  }
  dstCtx.imageSmoothingEnabled = true;
  dstCtx.imageSmoothingQuality = "high";
  applyExif2dTransform(dstCtx, orientation, drawW, drawH);
  dstCtx.drawImage(srcCanvas, 0, 0, width, height, 0, 0, drawW, drawH);
  srcCanvas.width = 0;
  srcCanvas.height = 0;

  const dataUrl = dstCanvas.toDataURL("image/jpeg", 0.94);
  dstCanvas.width = 0;
  dstCanvas.height = 0;
  return { dataUrl, width: outW, height: outH };
}

function ensureWorker(): Worker | null {
  if (!isRawWasmSupported()) return null;
  if (activeWorker) return activeWorker;
  try {
    const worker = new Worker(
      new URL("./rawWasm.worker.ts", import.meta.url),
      { type: "module" }
    );
    worker.onmessage = (event: MessageEvent<RawWasmWorkerResponse>) => {
      const msg = event.data;
      const job = runningJob;
      if (!job || !msg || msg.jobId !== job.jobId) return;

      const completeJob = async () => {
        if (msg.type === "error") {
          if (msg.unavailable) {
            wasmUnavailable = true;
            runningJob = null;
            terminateRawWasmWorker();
            flushPendingWithNull();
            job.resolve(null);
            return;
          }
          runningJob = null;
          job.resolve(null);
        } else {
          let dataUrl: string | undefined;
          let outWidth = msg.width;
          let outHeight = msg.height;
          if (msg.blob) {
            if (!job.skipDataUrl) {
              try {
                dataUrl = await blobToDataUrl(msg.blob);
              } catch {
                dataUrl = undefined;
              }
            }
          } else if (msg.rgbaBuffer) {
            const converted = rgbaBufferToDataUrl(
              msg.rgbaBuffer,
              msg.width,
              msg.height,
              msg.meta.orientation,
              job.maxPreviewEdge
            );
            if (converted) {
              dataUrl = converted.dataUrl;
              outWidth = converted.width;
              outHeight = converted.height;
            }
          }
          if (runningJob === job) runningJob = null;
          job.resolve({
            mode: msg.mode,
            width: outWidth,
            height: outHeight,
            blob: msg.blob,
            dataUrl,
            rgb16Buffer: msg.rgb16Buffer,
            meta: msg.meta,
          });
        }

        if (job.recycleAfter) {
          terminateRawWasmWorker();
        }
        void pumpNextJob();
      };
      void completeJob();
    };
    worker.onerror = () => {
      terminateRawWasmWorker();
      void pumpNextJob();
    };
    activeWorker = worker;
    return worker;
  } catch {
    wasmUnavailable = true;
    return null;
  }
}

function flushPendingWithNull(): void {
  while (pendingQueue.length > 0) {
    const item = pendingQueue.shift();
    item?.resolve(null);
  }
}

async function pumpNextJob(): Promise<void> {
  if (runningJob) return;
  if (pendingQueue.length === 0) {
    scheduleIdleRecycle();
    return;
  }
  clearIdleTimer();
  const next = pendingQueue.shift()!;
  if (!isRawWasmSupported()) {
    next.resolve(null);
    flushPendingWithNull();
    return;
  }

  // Claim runningJob synchronously BEFORE awaiting loadBytes() to prevent concurrent RAM spikes/races
  runningJob = next;
  let buffer: ArrayBuffer | null = null;
  try {
    buffer = await next.loadBytes();
  } catch {
    buffer = null;
  }
  // If terminated mid-load (e.g., iOS backgrounding), exit cleanly without touching the resolved job
  if (runningJob !== next) return;

  if (!buffer || buffer.byteLength === 0) {
    runningJob = null;
    next.resolve(null);
    void pumpNextJob();
    return;
  }

  const worker = ensureWorker();
  if (!worker) {
    runningJob = null;
    next.resolve(null);
    flushPendingWithNull();
    return;
  }

  const req: RawWasmDecodeRequest = {
    type: "decode",
    jobId: next.jobId,
    buffer,
    mode: next.mode,
    maxPreviewEdge: next.maxPreviewEdge,
    fallbackOrientation: next.fallbackOrientation,
  };
  try {
    worker.postMessage(req, [buffer]);
  } catch {
    runningJob = null;
    next.resolve(null);
    void pumpNextJob();
  }
}

export function decodeRawViaWasm(options: {
  photoId: string;
  loadBytes: () => Promise<ArrayBuffer | null>;
  mode?: RawWasmMode;
  maxPreviewEdge?: number;
  fallbackOrientation?: number;
  priority?: "high" | "normal";
  recycleAfter?: boolean;
  skipDataUrl?: boolean;
}): Promise<RawWasmDecodedResult | null> {
  if (!isRawWasmSupported()) return Promise.resolve(null);
  const profile = detectRawDecodeProfile();
  const mode = options.mode ?? profile.previewMode;
  const maxPreviewEdge = options.maxPreviewEdge ?? profile.maxPreviewEdge;
  const recycleAfter =
    options.recycleAfter ?? (mode !== profile.previewMode && profile.recycleAfterExport);

  return new Promise<RawWasmDecodedResult | null>((resolve) => {
    const job: QueuedRawJob = {
      jobId: nextJobId++,
      photoId: options.photoId,
      loadBytes: options.loadBytes,
      mode,
      maxPreviewEdge,
      fallbackOrientation: options.fallbackOrientation ?? 1,
      recycleAfter,
      skipDataUrl: Boolean(options.skipDataUrl),
      resolve,
    };
    if (options.priority === "high") {
      pendingQueue.unshift(job);
    } else {
      pendingQueue.push(job);
    }
    void pumpNextJob();
  });
}

export function prioritizeRawWasmPhoto(photoId: string): void {
  const idx = pendingQueue.findIndex((j) => j.photoId === photoId);
  if (idx > 0) {
    const [job] = pendingQueue.splice(idx, 1);
    pendingQueue.unshift(job);
  }
}

export function cancelRawWasmJobsForPhoto(photoId: string): void {
  for (let i = pendingQueue.length - 1; i >= 0; i--) {
    if (pendingQueue[i].photoId === photoId) {
      const [removed] = pendingQueue.splice(i, 1);
      removed.resolve(null);
    }
  }
}
