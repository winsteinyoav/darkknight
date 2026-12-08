/**
 * Off-main-thread Web Worker for pixel-level photo quality scoring (`v0.79.5`).
 *
 * Pure engine module (zero React / DOM imports). Accepts transferred downscaled
 * RGBA `Uint8ClampedArray` buffers, executes `assessPhotoQualityTs`, and returns
 * the resulting `DuplicatePhotoAssessment`.
 */

import type { PhotoRecord } from "../types/darkknight";
import type { DuplicatePhotoAssessment } from "../types/ipc";
import { assessPhotoQualityTs } from "./photoQualityScore";

export interface PhotoQualityWorkerRequest {
  id: number;
  photo: PhotoRecord;
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

export interface PhotoQualityWorkerResponse {
  id: number;
  assessment?: DuplicatePhotoAssessment;
  error?: string;
}

interface DedicatedWorkerScopeLike {
  onmessage: ((event: MessageEvent<PhotoQualityWorkerRequest>) => void) | null;
  postMessage(message: PhotoQualityWorkerResponse): void;
}

/** Pure message handler shared between the Web Worker runtime and isolated tests. */
export function processPhotoQualityWorkerRequest(
  req: PhotoQualityWorkerRequest,
  post: (message: PhotoQualityWorkerResponse) => void
): void {
  const { id, photo, width, height, data } = req;
  try {
    const assessment = assessPhotoQualityTs(photo, {
      rgba: data,
      width,
      height,
    });
    post({ id, assessment });
  } catch (err) {
    post({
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
  workerGlobal.onmessage = (event: MessageEvent<PhotoQualityWorkerRequest>) => {
    if (!event?.data) return;
    processPhotoQualityWorkerRequest(event.data, (msg) => {
      workerGlobal.postMessage!(msg);
    });
  };
}
