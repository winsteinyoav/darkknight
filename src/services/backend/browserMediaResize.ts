import { isJsdomEnv } from "../../engine/previewImageCache";
import {
  createNeutralRawPlaceholderDataUrl,
  uint8ArrayToDataUrl,
} from "./browserCr3Import";

export const BROWSER_IMPORT_THUMB_MAX_EDGE = 400;
export const BROWSER_IMPORT_PREVIEW_MAX_EDGE = 2048;
export const BROWSER_IMPORT_MOBILE_PREVIEW_MAX_EDGE = 2048;

/**
 * Detects true container format from file magic bytes so iOS Photos / Safari `<input type="file">`
 * quirks (e.g. handing raw 34 MB Canon `.CR3` `ftypcrx ` or Apple ProRAW `.DNG` bytes under a
 * `.jpeg` filename) route into the real RAW parser & 14-bit WASM decoder instead of failing JPEG decode.
 */
export function detectEffectiveExtensionFromBytes(
  bytes: Uint8Array,
  declaredExt: string
): string {
  // Canon CR3 ISOBMFF: [size:4]["ftyp"]["crx "]
  if (
    bytes.length >= 12 &&
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70
  ) {
    const brand = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]).toLowerCase();
    if (brand === "crx " || brand === "crx\0") return "cr3";
    if (
      brand === "heic" ||
      brand === "heix" ||
      brand === "mif1" ||
      brand === "msf1" ||
      brand === "hevc" ||
      brand === "hevx"
    ) {
      return "heic";
    }
  }
  // Canon CR2: "II*\0" + offset + "CR"
  if (
    bytes.length >= 10 &&
    bytes[0] === 0x49 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x2a &&
    bytes[3] === 0x00 &&
    bytes[8] === 0x43 &&
    bytes[9] === 0x52
  ) {
    return "cr2";
  }
  // Fujifilm RAF: "FUJIFILMCCD-RAW "
  if (
    bytes.length >= 16 &&
    bytes[0] === 0x46 &&
    bytes[1] === 0x55 &&
    bytes[2] === 0x4a &&
    bytes[3] === 0x49 &&
    bytes[4] === 0x46 &&
    bytes[5] === 0x49 &&
    bytes[6] === 0x4c &&
    bytes[7] === 0x4d
  ) {
    return "raf";
  }
  // TIFF-based RAWs (DNG / Apple ProRAW / NEF / ARW / ORF / RW2) renamed to .jpeg/.jpg by iOS
  const isDeclaredNonRaw =
    declaredExt === "jpeg" || declaredExt === "jpg" || declaredExt === "heic" || declaredExt === "heif";
  if (isDeclaredNonRaw && bytes.length >= 4) {
    const isTiffLe = bytes[0] === 0x49 && bytes[1] === 0x49 && (bytes[2] === 0x2a || bytes[2] === 0x52 || bytes[2] === 0x55);
    const isTiffBe = bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && bytes[3] === 0x2a;
    if (isTiffLe || isTiffBe) return "dng";
  }
  return declaredExt;
}

/**
 * Sniffs true container MIME from file magic bytes so iOS Photos HEIC/PNG/WebP/JPEG
 * exports whose filename extension disagrees with container bytes still decode cleanly.
 */
export function detectMimeTypeFromBytes(
  bytes: Uint8Array,
  fallbackMime: string
): string {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return "image/png";
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  if (
    bytes.length >= 12 &&
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70
  ) {
    const brand = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]).toLowerCase();
    if (
      brand === "heic" ||
      brand === "heix" ||
      brand === "mif1" ||
      brand === "msf1" ||
      brand === "hevc" ||
      brand === "hevx"
    ) {
      return "image/heic";
    }
  }
  return fallbackMime;
}

function getEffectivePreviewMaxEdge(): number {
  if (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(pointer: coarse)").matches
  ) {
    return BROWSER_IMPORT_MOBILE_PREVIEW_MAX_EDGE;
  }
  return BROWSER_IMPORT_PREVIEW_MAX_EDGE;
}

const DECODE_TIMEOUT_MS = 12_000;
const REENCODE_PREVIEW_THRESHOLD_CHARS = 2_500_000;

export function bytesToTempImageUrl(
  bytes: Uint8Array,
  mimeType: string
): { url: string; revoke: () => void } {
  if (
    typeof document !== "undefined" &&
    !isJsdomEnv() &&
    typeof URL !== "undefined" &&
    typeof URL.createObjectURL === "function" &&
    typeof Blob !== "undefined"
  ) {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const url = URL.createObjectURL(new Blob([copy], { type: mimeType }));
    return {
      url,
      revoke: () => {
        try {
          URL.revokeObjectURL(url);
        } catch {
          // ignore
        }
      },
    };
  }
  return { url: uint8ArrayToDataUrl(bytes, mimeType), revoke: () => {} };
}

export function formatBytesDiagnostic(
  bytes: Uint8Array,
  fileType: string,
  sniffedMime: string,
  reason: string
): string {
  const sz =
    bytes.byteLength >= 1_048_576
      ? `${(bytes.byteLength / 1_048_576).toFixed(1)}MB`
      : `${Math.round(bytes.byteLength / 1024)}KB`;
  let hex = "";
  const n = Math.min(8, bytes.length);
  for (let i = 0; i < n; i += 1) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  const ft = fileType ? fileType.replace(/^image\//, "") : "none";
  const sm = sniffedMime.replace(/^image\//, "");
  return `${sz} · hdr:${hex || "empty"} · ${ft}/${sm} · ${reason}`;
}

async function decodeViaBitmapResize(
  blob: Blob,
  cap: number,
  previewMime: string,
  orientation: number
): Promise<DownscaledImportMedia | null> {
  if (typeof createImageBitmap !== "function" || typeof document === "undefined") {
    return null;
  }
  let bmp: ImageBitmap | null = null;
  try {
    bmp = await createImageBitmap(blob);
    const natW = Math.max(1, bmp.width);
    const natH = Math.max(1, bmp.height);
    const drawToUrl = (maxEdge: number, mime: string, q?: number): string | null => {
      const scale = Math.min(1, maxEdge / Math.max(natW, natH));
      const drawW = Math.max(1, Math.round(natW * scale));
      const drawH = Math.max(1, Math.round(natH * scale));
      const oriented = computeOrientedDimensions(drawW, drawH, orientation);
      const canvas = document.createElement("canvas");
      canvas.width = oriented.width;
      canvas.height = oriented.height;
      try {
        const ctx = canvas.getContext("2d");
        if (!ctx) return null;
        if (orientation >= 2 && orientation <= 8) {
          applyOrientationTransform(ctx, oriented.width, oriented.height, orientation);
        }
        ctx.drawImage(bmp!, 0, 0, drawW, drawH);
        const out = q !== undefined ? canvas.toDataURL(mime, q) : canvas.toDataURL(mime);
        return out && out.startsWith("data:image/") && out.length > 32 ? out : null;
      } catch {
        return null;
      } finally {
        canvas.width = 0;
        canvas.height = 0;
      }
    };
    const isPng = previewMime === "image/png";
    const previewDataUrl = drawToUrl(cap, previewMime, isPng ? undefined : 0.9);
    if (!previewDataUrl) return null;
    const thumbnailDataUrl =
      drawToUrl(BROWSER_IMPORT_THUMB_MAX_EDGE, "image/jpeg", 0.82) ?? previewDataUrl;
    const oriented = computeOrientedDimensions(natW, natH, orientation);
    return {
      previewDataUrl,
      thumbnailDataUrl,
      width: oriented.width,
      height: oriented.height,
      mimeType: previewMime,
      decodeFailed: false,
    };
  } catch {
    return null;
  } finally {
    try {
      bmp?.close();
    } catch {
      // ignore
    }
  }
}

export interface DownscaledImportMedia {
  previewDataUrl: string;
  thumbnailDataUrl: string;
  width: number;
  height: number;
  mimeType: string;
  decodeFailed: boolean;
  failureReason?: string;
}

function normalizeExifOrientation(orientation?: number): number {
  if (
    typeof orientation === "number" &&
    Number.isInteger(orientation) &&
    orientation >= 1 &&
    orientation <= 8
  ) {
    return orientation;
  }
  return 1;
}

/**
 * Computes upright display dimensions for an EXIF orientation (`1..8`).
 * Orientations `5..8` involve a 90° rotation and swap `width` and `height`.
 */
export function computeOrientedDimensions(
  width: number,
  height: number,
  orientation?: number
): { width: number; height: number; swapped: boolean } {
  const ori = normalizeExifOrientation(orientation);
  const swapped = ori >= 5 && ori <= 8;
  return swapped
    ? { width: height, height: width, swapped: true }
    : { width, height, swapped: false };
}

/**
 * Applies the exact EXIF `1..8` 2D affine transform to `ctx` whose canvas dimensions are
 * already set to the oriented `(width, height)`, immediately before `ctx.drawImage(img, 0, 0, drawW, drawH)`.
 */
export function applyOrientationTransform(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  orientation: number
): void {
  switch (orientation) {
    case 2: // Flip horizontal
      ctx.transform(-1, 0, 0, 1, width, 0);
      break;
    case 3: // Rotate 180°
      ctx.transform(-1, 0, 0, -1, width, height);
      break;
    case 4: // Flip vertical
      ctx.transform(1, 0, 0, -1, 0, height);
      break;
    case 5: // Transpose (flipH + 90° CCW)
      ctx.transform(0, 1, 1, 0, 0, 0);
      break;
    case 6: // Rotate 90° CW
      ctx.transform(0, 1, -1, 0, width, 0);
      break;
    case 7: // Transverse (flipH + 90° CW)
      ctx.transform(0, -1, -1, 0, width, height);
      break;
    case 8: // Rotate 90° CCW
      ctx.transform(0, -1, 1, 0, 0, height);
      break;
    default: // 1 (normal) or out-of-range -> identity no-op
      break;
  }
}

function decodeImageWithTimeout(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const img = new Image();
    const finish = (cb: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cb();
    };
    const timer = setTimeout(() => finish(() => reject(new Error("Image decode timed out"))), DECODE_TIMEOUT_MS);
    img.onload = () => finish(() => resolve(img));
    img.onerror = () => finish(() => reject(new Error("Image decode failed")));
    img.src = dataUrl;
  });
}

function renderResizedDataUrl(
  img: HTMLImageElement,
  natW: number,
  natH: number,
  maxEdge: number,
  mimeType: string,
  quality?: number,
  orientation = 1
): string | null {
  const scale = Math.min(1, maxEdge / Math.max(natW, natH));
  const drawW = Math.max(1, Math.round(natW * scale));
  const drawH = Math.max(1, Math.round(natH * scale));
  const oriented = computeOrientedDimensions(drawW, drawH, orientation);
  const canvas = document.createElement("canvas");
  canvas.width = oriented.width;
  canvas.height = oriented.height;
  try {
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    if (orientation >= 2 && orientation <= 8) {
      applyOrientationTransform(ctx, oriented.width, oriented.height, orientation);
    }
    ctx.drawImage(img, 0, 0, drawW, drawH);
    const out =
      quality !== undefined
        ? canvas.toDataURL(mimeType, quality)
        : canvas.toDataURL(mimeType);
    return out && out.startsWith("data:image/") && out.length > 32 ? out : null;
  } catch {
    return null;
  } finally {
    // Critical for iOS Safari: immediately release WebKit canvas backing store RAM!
    canvas.width = 0;
    canvas.height = 0;
  }
}

/**
 * Decodes an imported browser image once into a <=400px JPEG thumbnail (q=0.82)
 * and <=2048px preview (q=0.92, preserving PNG), applying manual EXIF orientation (`2..8`)
 * when requested and falling back to an SVG placeholder on decode error.
 */
export async function downscaleImportedDataUrl(
  rawDataUrl: string,
  sourceMimeType: string,
  fallbackWidth: number,
  fallbackHeight: number,
  fallbackLabel: string,
  rawThumbnailDataUrl?: string | null,
  manualOrientation = 1,
  sourceBlob?: Blob | null
): Promise<DownscaledImportMedia> {
  const orientation = normalizeExifOrientation(manualOrientation);
  const orientedFallback = computeOrientedDimensions(fallbackWidth, fallbackHeight, orientation);

  if (
    !rawDataUrl ||
    sourceMimeType === "image/svg+xml" ||
    typeof document === "undefined" ||
    typeof Image === "undefined" ||
    isJsdomEnv()
  ) {
    return {
      previewDataUrl: rawDataUrl,
      thumbnailDataUrl: rawThumbnailDataUrl || rawDataUrl,
      width: orientedFallback.width,
      height: orientedFallback.height,
      mimeType: sourceMimeType,
      decodeFailed: false,
    };
  }

  const previewMaxEdge = getEffectivePreviewMaxEdge();
  let lastErr = "unknown";
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let img: HTMLImageElement | null = null;
    try {
      const cap = attempt === 0 ? previewMaxEdge : 1280;
      img = await decodeImageWithTimeout(rawDataUrl);
      const natW = Math.max(1, img.naturalWidth || img.width || fallbackWidth);
      const natH = Math.max(1, img.naturalHeight || img.height || fallbackHeight);
      const needsManualRotate = orientation >= 2 && orientation <= 8;
      const oriented = computeOrientedDimensions(natW, natH, orientation);
      const isPng = sourceMimeType === "image/png";
      const previewMime = isPng ? "image/png" : "image/jpeg";
      const isTempBlobUrl = rawDataUrl.startsWith("blob:");
      const needsPreviewResize =
        isTempBlobUrl ||
        needsManualRotate ||
        Math.max(natW, natH) > cap ||
        (!isPng && rawDataUrl.length > REENCODE_PREVIEW_THRESHOLD_CHARS);

      const renderedPreview = needsPreviewResize
        ? renderResizedDataUrl(
            img,
            natW,
            natH,
            cap,
            previewMime,
            isPng ? undefined : 0.9,
            orientation
          )
        : rawDataUrl;

      if (!renderedPreview || renderedPreview.startsWith("blob:")) {
        throw new Error("canvas-encode-empty");
      }
      const previewDataUrl = renderedPreview;

      const safeThumbFallback =
        rawThumbnailDataUrl && !rawThumbnailDataUrl.startsWith("blob:")
          ? rawThumbnailDataUrl
          : previewDataUrl;
      const thumbnailDataUrl =
        renderResizedDataUrl(
          img,
          natW,
          natH,
          BROWSER_IMPORT_THUMB_MAX_EDGE,
          "image/jpeg",
          0.82,
          orientation
        ) ?? safeThumbFallback;

      return {
        previewDataUrl,
        thumbnailDataUrl,
        width: oriented.width,
        height: oriented.height,
        mimeType: needsPreviewResize ? previewMime : sourceMimeType,
        decodeFailed: false,
      };
    } catch (err) {
      lastErr = err instanceof Error ? err.message : "decode-err";
      if (attempt === 0) {
        // Give iOS Safari WebKit a brief GC breath before retrying at a smaller cap
        await new Promise((r) => setTimeout(r, 80));
        continue;
      }
    } finally {
      if (img) {
        img.onload = null;
        img.onerror = null;
        img.src = "";
      }
    }
  }

  // Fallback 2: native createImageBitmap() decode (handles iOS Safari HEIC / HDR / 48MP quirks!)
  if (sourceBlob) {
    const isPng = sourceMimeType === "image/png";
    const bmpRes = await decodeViaBitmapResize(
      sourceBlob,
      1280,
      isPng ? "image/png" : "image/jpeg",
      orientation
    );
    if (bmpRes) return bmpRes;
  }

  const phW = Math.min(Math.max(orientedFallback.width, 320), 640);
  const phH = Math.min(Math.max(orientedFallback.height, 240), 480);
  const placeholder = createNeutralRawPlaceholderDataUrl(
    fallbackLabel,
    phW,
    phH,
    lastErr
  );
  return {
    previewDataUrl: placeholder,
    thumbnailDataUrl: placeholder,
    width: orientedFallback.width,
    height: orientedFallback.height,
    mimeType: "image/svg+xml",
    decodeFailed: true,
    failureReason: lastErr,
  };
}
