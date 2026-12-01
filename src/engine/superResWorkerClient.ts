/**
 * Deepening Sprint D4 (ARCH-025) — Non-Blocking Web Worker Client for Super Resolution.
 *
 * Guardrail #3: Lazily instantiates `new Worker(new URL("./workers/superRes.worker.ts", import.meta.url), { type: "module" })`
 * ONLY inside `runSuperResInWorker()` behind `typeof Worker !== "undefined"` (NEVER at module top-level),
 * with an identical chunked async fallback for Vitest/jsdom and guaranteed `< 50 ms` cancellation via `worker.terminate()`.
 */

import type {
  SuperResPixelResult,
  SuperResolutionOptions,
} from "../types/enhanceTypes";
import { DEFAULT_TILE_SIZE, planTiles } from "./structureTensorSuperRes";
import { upscaleImageRgba } from "./superResEngine";
import type {
  SuperResWorkerRequest,
  SuperResWorkerResponse,
} from "./workers/superRes.worker";

export class SuperResCancelledError extends Error {
  constructor(message = "Super Resolution was cancelled.") {
    super(message);
    this.name = "SuperResCancelledError";
  }
}

export interface SuperResProgressInfo {
  percent: number;
  completedTiles: number;
  totalTiles: number;
}

export interface SuperResWorkerTaskHandle {
  promise: Promise<SuperResPixelResult>;
  cancel: () => void;
}

export interface RunSuperResWorkerParams {
  srcRgba: Uint8ClampedArray;
  width: number;
  height: number;
  options?: Partial<SuperResolutionOptions>;
  maxEdge?: number;
  onProgress?: (progress: SuperResProgressInfo) => void;
  /** Optional worker factory for isolated testing without mutating global `Worker`. */
  createWorker?: () => Worker;
}

let nextRequestId = 1;

function estimateTotalTiles(width: number, height: number): number {
  if (Math.max(width, height) <= DEFAULT_TILE_SIZE) return 1;
  return Math.max(1, planTiles(width, height).length);
}

function runFallbackAsyncSuperRes(
  params: RunSuperResWorkerParams
): SuperResWorkerTaskHandle {
  const { srcRgba, width, height, options, maxEdge, onProgress } = params;
  const estimatedTiles = estimateTotalTiles(width, height);
  let cancelled = false;
  let settled = false;
  let timerId: ReturnType<typeof setTimeout> | null = null;
  let rejectFn: ((reason?: unknown) => void) | null = null;

  const promise = new Promise<SuperResPixelResult>((resolve, reject) => {
    rejectFn = reject;
    onProgress?.({
      percent: 0,
      completedTiles: 0,
      totalTiles: estimatedTiles,
    });

    timerId = setTimeout(() => {
      timerId = null;
      if (cancelled || settled) return;
      try {
        let lastPercent = 0;
        let lastTotal = estimatedTiles;
        const result = upscaleImageRgba(
          srcRgba,
          width,
          height,
          options,
          maxEdge,
          (completedTiles, totalTiles) => {
            if (cancelled) return;
            const safeTotal = Math.max(1, totalTiles);
            lastTotal = safeTotal;
            const percent = Math.min(
              100,
              Math.max(0, Math.round((completedTiles / safeTotal) * 100))
            );
            lastPercent = percent;
            onProgress?.({
              percent,
              completedTiles,
              totalTiles: safeTotal,
            });
          }
        );

        if (cancelled || settled) return;
        if (lastPercent < 100) {
          onProgress?.({
            percent: 100,
            completedTiles: lastTotal,
            totalTiles: lastTotal,
          });
        }
        settled = true;
        resolve(result);
      } catch (err) {
        if (cancelled || settled) return;
        settled = true;
        reject(err);
      }
    }, 0);
  });

  const cancel = () => {
    if (settled) return;
    cancelled = true;
    settled = true;
    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }
    rejectFn?.(new SuperResCancelledError());
  };

  return { promise, cancel };
}

/**
 * Executes Super Resolution in a dedicated zero-copy `Transferable` Web Worker when available,
 * falling back seamlessly to an async macrotask path in headless/jsdom environments.
 */
export function runSuperResInWorker(
  params: RunSuperResWorkerParams
): SuperResWorkerTaskHandle {
  const { srcRgba, width, height, options, maxEdge, onProgress, createWorker } =
    params;

  const canTryWorker =
    typeof createWorker === "function" || typeof Worker !== "undefined";

  if (!canTryWorker) {
    return runFallbackAsyncSuperRes(params);
  }

  let worker: Worker;
  try {
    worker = createWorker
      ? createWorker()
      : new Worker(new URL("./workers/superRes.worker.ts", import.meta.url), {
          type: "module",
        });
  } catch {
    return runFallbackAsyncSuperRes(params);
  }

  const id = nextRequestId++;
  const estimatedTiles = estimateTotalTiles(width, height);
  let settled = false;
  let lastPercent = 0;
  let lastTotal = estimatedTiles;
  let rejectFn: ((reason?: unknown) => void) | null = null;

  const cleanupWorker = () => {
    try {
      worker.onmessage = null;
      worker.onerror = null;
      worker.terminate();
    } catch {
      // Ignore worker termination errors
    }
  };

  const promise = new Promise<SuperResPixelResult>((resolve, reject) => {
    rejectFn = reject;

    onProgress?.({
      percent: 0,
      completedTiles: 0,
      totalTiles: estimatedTiles,
    });

    worker.onmessage = (event: MessageEvent<SuperResWorkerResponse>) => {
      const msg = event?.data;
      if (!msg || msg.id !== id || settled) return;

      if (msg.type === "progress") {
        lastPercent = msg.percent;
        lastTotal = Math.max(1, msg.totalTiles);
        onProgress?.({
          percent: msg.percent,
          completedTiles: msg.completedTiles,
          totalTiles: lastTotal,
        });
        return;
      }

      if (msg.type === "done") {
        settled = true;
        if (lastPercent < 100) {
          onProgress?.({
            percent: 100,
            completedTiles: lastTotal,
            totalTiles: lastTotal,
          });
        }
        cleanupWorker();
        resolve({
          rgba: new Uint8ClampedArray(msg.buffer),
          width: msg.width,
          height: msg.height,
          scale: msg.scale,
          engineUsed: msg.engineUsed,
          durationMs: msg.durationMs,
          onnxNotice: msg.onnxNotice,
        });
        return;
      }

      if (msg.type === "error") {
        settled = true;
        cleanupWorker();
        reject(new Error(msg.error || "Super Resolution worker error."));
      }
    };

    worker.onerror = (event: ErrorEvent) => {
      if (settled) return;
      settled = true;
      cleanupWorker();
      reject(
        new Error(event?.message || "Super Resolution Web Worker crashed.")
      );
    };

    try {
      // Copy into an owned ArrayBuffer so zero-copy transfer never neuters caller's RGBA buffer.
      const ownedCopy = new Uint8ClampedArray(srcRgba);
      const transferBuf = ownedCopy.buffer;
      const req: SuperResWorkerRequest = {
        id,
        buffer: transferBuf,
        width,
        height,
        options,
        maxEdge,
      };
      worker.postMessage(req, [transferBuf]);
    } catch (err) {
      settled = true;
      cleanupWorker();
      reject(err);
    }
  });

  const cancel = () => {
    if (settled) return;
    settled = true;
    cleanupWorker();
    rejectFn?.(new SuperResCancelledError());
  };

  return { promise, cancel };
}
