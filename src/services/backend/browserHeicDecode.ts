import { isJsdomEnv } from "../../engine/previewImageCache";
import {
  BROWSER_IMPORT_MOBILE_PREVIEW_MAX_EDGE,
  BROWSER_IMPORT_PREVIEW_MAX_EDGE,
  BROWSER_IMPORT_THUMB_MAX_EDGE,
  type DownscaledImportMedia,
} from "./browserMediaResize";
import type {
  LibHeifDecoder,
  LibHeifImageHandle,
  LibHeifModule,
} from "libheif-js/libheif-wasm/libheif-bundle.mjs";

const HEIC_DISPLAY_TIMEOUT_MS = 15_000;
let cachedLibheifPromise: Promise<LibHeifModule | null> | null = null;

async function loadLibheifWasm(): Promise<LibHeifModule | null> {
  if (typeof WebAssembly === "undefined" || isJsdomEnv()) return null;
  if (!cachedLibheifPromise) {
    cachedLibheifPromise = (async () => {
      try {
        const mod = await import("libheif-js/libheif-wasm/libheif-bundle.mjs");
        const exported = mod.default;
        const resolved = typeof exported === "function" ? exported() : exported;
        return resolved && typeof resolved.HeifDecoder === "function" ? resolved : null;
      } catch {
        cachedLibheifPromise = null;
        return null;
      }
    })();
  }
  return cachedLibheifPromise;
}

function getPreviewCap(): number {
  if (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(pointer: coarse)").matches
  ) {
    return BROWSER_IMPORT_MOBILE_PREVIEW_MAX_EDGE;
  }
  return BROWSER_IMPORT_PREVIEW_MAX_EDGE;
}

function renderDrawableToJpeg(
  src: CanvasImageSource,
  srcW: number,
  srcH: number,
  maxEdge: number,
  quality: number
): string | null {
  const scale = Math.min(1, maxEdge / Math.max(srcW, srcH));
  const outW = Math.max(1, Math.round(srcW * scale));
  const outH = Math.max(1, Math.round(srcH * scale));
  const dst = document.createElement("canvas");
  dst.width = outW;
  dst.height = outH;
  try {
    const ctx = dst.getContext("2d");
    if (!ctx) return null;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(src, 0, 0, srcW, srcH, 0, 0, outW, outH);
    const out = dst.toDataURL("image/jpeg", quality);
    return out && out.startsWith("data:image/") && out.length > 32 ? out : null;
  } catch {
    return null;
  } finally {
    dst.width = 0;
    dst.height = 0;
  }
}

function pickPrimaryHeifImage(images: LibHeifImageHandle[]): LibHeifImageHandle {
  for (const img of images) {
    try {
      if (img.is_primary?.()) return img;
    } catch {
      // ignore
    }
  }
  let best = images[0];
  let bestArea = best.get_width() * best.get_height();
  for (let i = 1; i < images.length; i += 1) {
    const area = images[i].get_width() * images[i].get_height();
    if (area > bestArea) {
      bestArea = area;
      best = images[i];
    }
  }
  return best;
}

/**
 * Lazy-loaded pure-WASM HEIC/HEIF/HIF decoder fallback (`libheif-js/libheif-wasm`).
 * Only invoked when native browser `<img>` and `createImageBitmap` cannot decode HEIC
 * (e.g., Chrome, Edge, Firefox, Windows WebKit), leaving iOS Safari hardware-accelerated
 * with 0 KB added to the main bundle. Always frees both image handles and the underlying
 * `heif_context` in WASM linear memory.
 */
export async function decodeHeicBytesViaWasm(
  bytes: Uint8Array,
  maxEdgeOverride?: number
): Promise<DownscaledImportMedia | null> {
  if (
    !bytes ||
    bytes.byteLength < 16 ||
    typeof document === "undefined" ||
    isJsdomEnv()
  ) {
    return null;
  }

  const libheif = await loadLibheifWasm();
  if (!libheif) return null;

  let decoder: LibHeifDecoder | null = null;
  let images: LibHeifImageHandle[] = [];
  let srcCanvas: HTMLCanvasElement | null = null;
  let scaledBmp: ImageBitmap | null = null;
  try {
    decoder = new libheif.HeifDecoder();
    images = decoder.decode(bytes);
    if (!Array.isArray(images) || images.length === 0) return null;

    const primary = pickPrimaryHeifImage(images);
    const width = primary.get_width();
    const height = primary.get_height();
    if (width <= 0 || height <= 0 || width * height > 100_000_000) return null;

    const rgba = new Uint8ClampedArray(width * height * 4);
    const imageData =
      typeof ImageData !== "undefined"
        ? new ImageData(rgba, width, height)
        : { data: rgba, width, height };

    const decoded = await new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(ok);
      };
      const timer = setTimeout(() => done(false), HEIC_DISPLAY_TIMEOUT_MS);
      try {
        primary.display(imageData, (displayData) => done(Boolean(displayData)));
      } catch {
        done(false);
      }
    });
    if (!decoded) return null;

    const cap =
      typeof maxEdgeOverride === "number" && Number.isFinite(maxEdgeOverride) && maxEdgeOverride > 0
        ? Math.round(maxEdgeOverride)
        : getPreviewCap();
    let previewDataUrl: string | null = null;
    let thumbnailDataUrl: string | null = null;

    // Prefer downscaled ImageBitmap so mobile/WebKit never allocates a >16MP full-res <canvas>
    if (typeof createImageBitmap === "function" && imageData instanceof ImageData) {
      try {
        const scale = Math.min(1, cap / Math.max(width, height));
        const outW = Math.max(1, Math.round(width * scale));
        const outH = Math.max(1, Math.round(height * scale));
        scaledBmp = await createImageBitmap(imageData, {
          resizeWidth: outW,
          resizeHeight: outH,
          resizeQuality: "high",
        });
        previewDataUrl = renderDrawableToJpeg(scaledBmp, outW, outH, cap, 0.9);
        thumbnailDataUrl =
          renderDrawableToJpeg(scaledBmp, outW, outH, BROWSER_IMPORT_THUMB_MAX_EDGE, 0.82) ??
          previewDataUrl;
      } catch {
        previewDataUrl = null;
      }
    }

    if (!previewDataUrl && width * height <= 16_000_000) {
      srcCanvas = document.createElement("canvas");
      srcCanvas.width = width;
      srcCanvas.height = height;
      const srcCtx = srcCanvas.getContext("2d");
      if (!srcCtx) return null;
      const canvasImg = srcCtx.createImageData(width, height);
      canvasImg.data.set(imageData.data);
      srcCtx.putImageData(canvasImg, 0, 0);
      previewDataUrl = renderDrawableToJpeg(srcCanvas, width, height, cap, 0.9);
      thumbnailDataUrl =
        renderDrawableToJpeg(srcCanvas, width, height, BROWSER_IMPORT_THUMB_MAX_EDGE, 0.82) ??
        previewDataUrl;
    }

    if (!previewDataUrl) return null;
    return {
      previewDataUrl,
      thumbnailDataUrl: thumbnailDataUrl ?? previewDataUrl,
      width,
      height,
      mimeType: "image/jpeg",
      decodeFailed: false,
    };
  } catch {
    return null;
  } finally {
    if (scaledBmp) {
      try { scaledBmp.close(); } catch { /* ignore */ }
    }
    if (srcCanvas) {
      srcCanvas.width = 0;
      srcCanvas.height = 0;
    }
    for (const handle of images) {
      try { handle.free?.(); } catch { /* ignore */ }
    }
    if (decoder?.decoder && typeof libheif.heif_context_free === "function") {
      try {
        libheif.heif_context_free(decoder.decoder);
        decoder.decoder = undefined;
      } catch {
        // ignore double-free
      }
    }
  }
}
