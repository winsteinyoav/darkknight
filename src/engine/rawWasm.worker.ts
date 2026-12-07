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

function downsampleRgbaDirectlyToImageData(
  src: Uint8ClampedArray,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number
): ImageData {
  const out = new ImageData(dstW, dstH);
  const dst = out.data;
  if (srcW === dstW && srcH === dstH) {
    dst.set(src);
    return out;
  }
  const scaleX = srcW / dstW;
  const scaleY = srcH / dstH;
  const srcMaxX = srcW - 1;
  const srcMaxY = srcH - 1;
  for (let y = 0; y < dstH; y++) {
    const sy = (y + 0.5) * scaleY - 0.5;
    const y0 = Math.max(0, Math.min(srcMaxY, Math.floor(sy)));
    const y1 = Math.min(srcMaxY, y0 + 1);
    const fy = Math.max(0, sy - y0);
    const invFy = 1 - fy;
    const row0 = y0 * srcW;
    const row1 = y1 * srcW;
    const dstRow = y * dstW;
    for (let x = 0; x < dstW; x++) {
      const sx = (x + 0.5) * scaleX - 0.5;
      const x0 = Math.max(0, Math.min(srcMaxX, Math.floor(sx)));
      const x1 = Math.min(srcMaxX, x0 + 1);
      const fx = Math.max(0, sx - x0);
      const invFx = 1 - fx;

      const w00 = invFx * invFy;
      const w10 = fx * invFy;
      const w01 = invFx * fy;
      const w11 = fx * fy;

      const i00 = (row0 + x0) << 2;
      const i10 = (row0 + x1) << 2;
      const i01 = (row1 + x0) << 2;
      const i11 = (row1 + x1) << 2;
      const o = (dstRow + x) << 2;

      dst[o] = (src[i00] * w00 + src[i10] * w10 + src[i01] * w01 + src[i11] * w11 + 0.5) | 0;
      dst[o + 1] =
        (src[i00 + 1] * w00 + src[i10 + 1] * w10 + src[i01 + 1] * w01 + src[i11 + 1] * w11 + 0.5) |
        0;
      dst[o + 2] =
        (src[i00 + 2] * w00 + src[i10 + 2] * w10 + src[i01 + 2] * w01 + src[i11 + 2] * w11 + 0.5) |
        0;
      dst[o + 3] = 255;
    }
  }
  return out;
}

    // 8-bit RGBA preview: downsample directly from WASM linear memory to (drawW x drawH) BEFORE
    // allocating ImageData / OffscreenCanvas so 24MP-45MP cameras NEVER allocate a 96-180 MB
    // ImageData or trip iOS Safari's 16.7 MP canvas / createImageBitmap({ resizeWidth }) limits!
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
      let compactImgData: ImageData | null = downsampleRgbaDirectlyToImageData(
        rgbaView,
        width,
        height,
        drawW,
        drawH
      );
      output.free();
      output = null;

      let srcCanvas: OffscreenCanvas | null = null;
      let dstCanvas: OffscreenCanvas | null = null;
      try {
        if (orientation === 1) {
          dstCanvas = new OffscreenCanvas(outW, outH);
          const dstCtx = dstCanvas.getContext("2d");
          if (!dstCtx) throw new Error("Destination OffscreenCanvas 2D context unavailable");
          dstCtx.putImageData(compactImgData, 0, 0);
          compactImgData = null;
        } else {
          srcCanvas = new OffscreenCanvas(drawW, drawH);
          const srcCtx = srcCanvas.getContext("2d");
          if (!srcCtx) throw new Error("Source OffscreenCanvas 2D context unavailable");
          srcCtx.putImageData(compactImgData, 0, 0);
          compactImgData = null;

          dstCanvas = new OffscreenCanvas(outW, outH);
          const dstCtx = dstCanvas.getContext("2d");
          if (!dstCtx) throw new Error("Destination OffscreenCanvas 2D context unavailable");
          applyExifCanvasTransform(dstCtx, orientation, drawW, drawH);
          dstCtx.drawImage(srcCanvas, 0, 0, drawW, drawH);
          srcCanvas.width = 0;
          srcCanvas.height = 0;
          srcCanvas = null;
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
        // Fall through to transferring compact RGBA buffer if intact
        if (compactImgData) {
          const rgbaBuffer = compactImgData.data.buffer;
          compactImgData = null;
          workerScope.postMessage(
            {
              type: "done",
              jobId: req.jobId,
              mode: req.mode,
              width: drawW,
              height: drawH,
              rgbaBuffer,
              meta,
            } satisfies RawWasmWorkerResponse,
            [rgbaBuffer]
          );
          return;
        }
        throw new Error("OffscreenCanvas RAW preview encoding failed");
      } finally {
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
