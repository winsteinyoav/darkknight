/// <reference lib="webworker" />
/**
 * Dedicated Web Worker for real RAW decoding via `darkknight-raw-wasm` (rawler + DarkKnight MHC).
 * Runs off the main thread, paints directly from a zero-clone WASM linear memory view into an
 * OffscreenCanvas, immediately frees the Rust pixel buffer, and returns a compact JPEG Blob
 * (or RGB16 ArrayBuffer for 16-bit TIFF export).
 */

export type RawWasmMode = "half8" | "full8" | "full16";

export interface RawWasmDecodeRequest {
  type: "decode";
  jobId: number;
  buffer: ArrayBuffer;
  mode: RawWasmMode;
  maxPreviewEdge: number;
  fallbackOrientation: number;
}

export interface RawWasmDecodeMeta {
  make: string;
  model: string;
  asShotKelvin: number;
  orientation: number;
  decodeMs: number;
}

export type RawWasmWorkerResponse =
  | {
      type: "done";
      jobId: number;
      mode: RawWasmMode;
      width: number;
      height: number;
      blob?: Blob;
      rgbaBuffer?: ArrayBuffer;
      rgb16Buffer?: ArrayBuffer;
      meta: RawWasmDecodeMeta;
    }
  | {
      type: "error";
      jobId: number;
      unavailable: boolean;
      message: string;
    };

interface RawWasmExports {
  default: () => Promise<{ memory: WebAssembly.Memory }>;
  develop_raw: (
    bytes: Uint8Array,
    mode: number
  ) => {
    width: number;
    height: number;
    orientation: number;
    as_shot_kelvin: number;
    is_16bit: boolean;
    make: string;
    model: string;
    pixels_ptr: () => number;
    pixels_len: () => number;
    free: () => void;
  };
}

let wasmModPromise: Promise<{
  mod: RawWasmExports;
  memory: WebAssembly.Memory;
}> | null = null;

async function loadRawWasm(): Promise<{
  mod: RawWasmExports;
  memory: WebAssembly.Memory;
}> {
  if (!wasmModPromise) {
    wasmModPromise = (async () => {
      const mod = (await import(
        "../wasm/raw/darkknight_raw_wasm.js"
      )) as unknown as RawWasmExports;
      const instance = await mod.default();
      return { mod, memory: instance.memory };
    })();
  }
  return wasmModPromise;
}

function applyExifCanvasTransform(
  ctx: OffscreenCanvasRenderingContext2D,
  orientation: number,
  drawW: number,
  drawH: number
): void {
  switch (orientation) {
    case 2:
      ctx.transform(-1, 0, 0, 1, drawW, 0);
      break;
    case 3:
      ctx.transform(-1, 0, 0, -1, drawW, drawH);
      break;
    case 4:
      ctx.transform(1, 0, 0, -1, 0, drawH);
      break;
    case 5:
      ctx.transform(0, 1, 1, 0, 0, 0);
      break;
    case 6:
      ctx.transform(0, 1, -1, 0, drawH, 0);
      break;
    case 7:
      ctx.transform(0, -1, -1, 0, drawH, drawW);
      break;
    case 8:
      ctx.transform(0, -1, 1, 0, 0, drawW);
      break;
    default:
      break;
  }
}

function modeToCode(mode: RawWasmMode): number {
  if (mode === "half8") return 0;
  if (mode === "full16") return 2;
  return 1;
}

const workerScope = self as DedicatedWorkerGlobalScope;

workerScope.onmessage = async (event: MessageEvent<RawWasmDecodeRequest>) => {
  const req = event.data;
  if (!req || req.type !== "decode") return;

  const t0 = performance.now();
  let wasm: { mod: RawWasmExports; memory: WebAssembly.Memory };
  try {
    wasm = await loadRawWasm();
  } catch (err) {
    wasmModPromise = null;
    workerScope.postMessage({
      type: "error",
      jobId: req.jobId,
      unavailable: true,
      message: err instanceof Error ? err.message : String(err),
    } satisfies RawWasmWorkerResponse);
    return;
  }

  let output: ReturnType<RawWasmExports["develop_raw"]> | null = null;
  try {
    const inputBytes = new Uint8Array(req.buffer);
    output = wasm.mod.develop_raw(inputBytes, modeToCode(req.mode));
    const width = output.width;
    const height = output.height;
    const orientation =
      output.orientation >= 2 && output.orientation <= 8
        ? output.orientation
        : req.fallbackOrientation >= 2 && req.fallbackOrientation <= 8
          ? req.fallbackOrientation
          : 1;
    const meta: RawWasmDecodeMeta = {
      make: output.make,
      model: output.model,
      asShotKelvin: output.as_shot_kelvin,
      orientation,
      decodeMs: Math.round(performance.now() - t0),
    };

    const ptr = output.pixels_ptr();
    const len = output.pixels_len();

    if (req.mode === "full16" || output.is_16bit) {
      const view = new Uint8Array(wasm.memory.buffer, ptr, len);
      const copy = new Uint8Array(len);
      copy.set(view);
      output.free();
      output = null;
      const rgb16Buffer = copy.buffer;
      workerScope.postMessage(
        {
          type: "done",
          jobId: req.jobId,
          mode: req.mode,
          width,
          height,
          rgb16Buffer,
          meta,
        } satisfies RawWasmWorkerResponse,
        [rgb16Buffer]
      );
      return;
    }

    // 8-bit RGBA preview: paint into compact OffscreenCanvas (avoiding >16.7 MP iOS Safari canvas limit)
    const rgbaView = new Uint8ClampedArray(wasm.memory.buffer, ptr, len);
    const swapped = orientation >= 5 && orientation <= 8;
    const orientedW = swapped ? height : width;
    const orientedH = swapped ? width : height;
    const maxEdge = Math.max(512, req.maxPreviewEdge || 2048);
    const scale = Math.min(1, maxEdge / Math.max(orientedW, orientedH));
    const outW = Math.max(1, Math.round(orientedW * scale));
    const outH = Math.max(1, Math.round(orientedH * scale));
    const drawW = swapped ? outH : outW;
    const drawH = swapped ? outW : outH;

    const canOffscreen =
      typeof OffscreenCanvas !== "undefined" &&
      typeof OffscreenCanvas.prototype?.convertToBlob === "function" &&
      typeof ImageData !== "undefined";

    if (canOffscreen) {
      let imgData: ImageData | null = new ImageData(width, height);
      imgData.data.set(rgbaView);
      output.free();
      output = null;

      let bitmap: ImageBitmap | null = null;
      let srcCanvas: OffscreenCanvas | null = null;
      let dstCanvas: OffscreenCanvas | null = null;
      try {
        dstCanvas = new OffscreenCanvas(outW, outH);
        const dstCtx = dstCanvas.getContext("2d");
        if (!dstCtx) throw new Error("Destination OffscreenCanvas 2D context unavailable");
        dstCtx.imageSmoothingEnabled = true;
        dstCtx.imageSmoothingQuality = "high";
        applyExifCanvasTransform(dstCtx, orientation, drawW, drawH);

        if (typeof createImageBitmap === "function") {
          bitmap = await createImageBitmap(imgData, {
            resizeWidth: drawW,
            resizeHeight: drawH,
            resizeQuality: "high",
          });
          imgData = null;
          dstCtx.drawImage(bitmap, 0, 0, drawW, drawH);
          bitmap.close();
          bitmap = null;
        } else if (width * height <= 16_000_000) {
          srcCanvas = new OffscreenCanvas(width, height);
          const srcCtx = srcCanvas.getContext("2d");
          if (!srcCtx) throw new Error("Source OffscreenCanvas 2D context unavailable");
          srcCtx.putImageData(imgData, 0, 0);
          imgData = null;
          dstCtx.drawImage(srcCanvas, 0, 0, width, height, 0, 0, drawW, drawH);
          srcCanvas.width = 0;
          srcCanvas.height = 0;
          srcCanvas = null;
        } else {
          throw new Error("Exceeds safe canvas area without createImageBitmap");
        }

        const blob = await dstCanvas.convertToBlob({
          type: "image/jpeg",
          quality: 0.94,
        });
        workerScope.postMessage({
          type: "done",
          jobId: req.jobId,
          mode: req.mode,
          width: outW,
          height: outH,
          blob,
          meta,
        } satisfies RawWasmWorkerResponse);
        return;
      } catch {
        // Fall through to transferring RGBA buffer if imgData is still intact
        if (imgData) {
          const rgbaBuffer = imgData.data.buffer;
          imgData = null;
          workerScope.postMessage(
            {
              type: "done",
              jobId: req.jobId,
              mode: req.mode,
              width,
              height,
              rgbaBuffer,
              meta,
            } satisfies RawWasmWorkerResponse,
            [rgbaBuffer]
          );
          return;
        }
        throw new Error("OffscreenCanvas RAW preview encoding failed");
      } finally {
        if (bitmap) {
          try { bitmap.close(); } catch { /* ignore */ }
        }
        if (srcCanvas) {
          srcCanvas.width = 0;
          srcCanvas.height = 0;
        }
        if (dstCanvas) {
          dstCanvas.width = 0;
          dstCanvas.height = 0;
        }
      }
    }

    // Fallback when OffscreenCanvas is unavailable: transfer RGBA copy (main thread applies EXIF orientation & maxPreviewEdge)
    const copy = new Uint8ClampedArray(len);
    copy.set(rgbaView);
    output.free();
    output = null;
    const rgbaBuffer = copy.buffer;
    workerScope.postMessage(
      {
        type: "done",
        jobId: req.jobId,
        mode: req.mode,
        width,
        height,
        rgbaBuffer,
        meta,
      } satisfies RawWasmWorkerResponse,
      [rgbaBuffer]
    );
  } catch (err) {
    if (output) {
      try {
        output.free();
      } catch {
        // ignore double-free
      }
    }
    workerScope.postMessage({
      type: "error",
      jobId: req.jobId,
      unavailable: false,
      message: err instanceof Error ? err.message : String(err),
    } satisfies RawWasmWorkerResponse);
  }
};
