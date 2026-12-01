/**
 * Deepening Sprint D4 (ARCH-025) — Zero-Copy Transferable Super Resolution Web Worker.
 *
 * 100% pure engine module (ZERO React / DOM imports). Receives transferred RGBA
 * ArrayBuffer, executes Patch-NLM pre-denoise + tiled Structure-Tensor IBP,
 * posts per-tile progress updates, and transfers the upscaled ArrayBuffer back zero-copy.
 */

import type {
  SuperResEngineUsed,
  SuperResScale,
  SuperResolutionOptions,
} from "../../types/enhanceTypes";
import { upscaleImageRgba } from "../superResEngine";

export interface SuperResWorkerRequest {
  id: number;
  buffer: ArrayBuffer;
  width: number;
  height: number;
  options?: Partial<SuperResolutionOptions>;
  maxEdge?: number;
}

export interface SuperResWorkerProgressMessage {
  type: "progress";
  id: number;
  percent: number;
  completedTiles: number;
  totalTiles: number;
}

export interface SuperResWorkerDoneMessage {
  type: "done";
  id: number;
  buffer: ArrayBuffer;
  width: number;
  height: number;
  scale: SuperResScale;
  engineUsed: SuperResEngineUsed;
  durationMs: number;
  onnxNotice: string | null;
}

export interface SuperResWorkerErrorMessage {
  type: "error";
  id: number;
  error: string;
}

export type SuperResWorkerResponse =
  | SuperResWorkerProgressMessage
  | SuperResWorkerDoneMessage
  | SuperResWorkerErrorMessage;

interface DedicatedWorkerScopeLike {
  onmessage: ((event: MessageEvent<SuperResWorkerRequest>) => void) | null;
  postMessage(message: SuperResWorkerResponse, transfer?: Transferable[]): void;
}

/** Pure message handler so both the Web Worker runtime and unit tests exercise the identical protocol. */
export function processSuperResWorkerRequest(
  req: SuperResWorkerRequest,
  post: (message: SuperResWorkerResponse, transfer?: Transferable[]) => void
): void {
  const { id, buffer, width, height, options, maxEdge } = req;
  try {
    const srcRgba = new Uint8ClampedArray(buffer);
    const result = upscaleImageRgba(
      srcRgba,
      width,
      height,
      options,
      maxEdge,
      (completedTiles, totalTiles) => {
        const safeTotal = Math.max(1, totalTiles);
        const percent = Math.min(
          100,
          Math.max(0, Math.round((completedTiles / safeTotal) * 100))
        );
        post({
          type: "progress",
          id,
          percent,
          completedTiles,
          totalTiles: safeTotal,
        });
      }
    );

    const outBuffer: ArrayBuffer =
      result.rgba.byteOffset === 0 &&
      result.rgba.byteLength === result.rgba.buffer.byteLength &&
      result.rgba.buffer instanceof ArrayBuffer
        ? result.rgba.buffer
        : result.rgba.slice().buffer;

    post(
      {
        type: "done",
        id,
        buffer: outBuffer,
        width: result.width,
        height: result.height,
        scale: result.scale,
        engineUsed: result.engineUsed,
        durationMs: result.durationMs,
        onnxNotice: result.onnxNotice,
      },
      [outBuffer]
    );
  } catch (err) {
    post({
      type: "error",
      id,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

const workerGlobal =
  typeof self !== "undefined"
    ? (self as unknown as Partial<DedicatedWorkerScopeLike>)
    : null;

if (
  workerGlobal &&
  typeof workerGlobal.postMessage === "function" &&
  typeof (globalThis as unknown as { document?: unknown }).document === "undefined"
) {
  workerGlobal.onmessage = (event: MessageEvent<SuperResWorkerRequest>) => {
    if (!event?.data) return;
    processSuperResWorkerRequest(event.data, (msg, transfer) => {
      if (transfer && transfer.length > 0) {
        workerGlobal.postMessage!(msg, transfer);
      } else {
        workerGlobal.postMessage!(msg);
      }
    });
  };
}
