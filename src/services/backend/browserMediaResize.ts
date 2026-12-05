import { isJsdomEnv } from "../../engine/previewImageCache";
import { createNeutralRawPlaceholderDataUrl } from "./browserCr3Import";

export const BROWSER_IMPORT_THUMB_MAX_EDGE = 400;
export const BROWSER_IMPORT_PREVIEW_MAX_EDGE = 2048;

const DECODE_TIMEOUT_MS = 12_000;
const REENCODE_PREVIEW_THRESHOLD_CHARS = 2_500_000;

export interface DownscaledImportMedia {
  previewDataUrl: string;
  thumbnailDataUrl: string;
  width: number;
  height: number;
  mimeType: string;
  decodeFailed: boolean;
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
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  if (orientation >= 2 && orientation <= 8) {
    applyOrientationTransform(ctx, oriented.width, oriented.height, orientation);
  }
  ctx.drawImage(img, 0, 0, drawW, drawH);
  return quality !== undefined ? canvas.toDataURL(mimeType, quality) : canvas.toDataURL(mimeType);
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
  manualOrientation = 1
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

  try {
    const img = await decodeImageWithTimeout(rawDataUrl);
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
      Math.max(natW, natH) > BROWSER_IMPORT_PREVIEW_MAX_EDGE ||
      (!isPng && rawDataUrl.length > REENCODE_PREVIEW_THRESHOLD_CHARS);

    const renderedPreview = needsPreviewResize
      ? renderResizedDataUrl(
          img,
          natW,
          natH,
          BROWSER_IMPORT_PREVIEW_MAX_EDGE,
          previewMime,
          isPng ? undefined : 0.92,
          orientation
        )
      : rawDataUrl;

    if (!renderedPreview || renderedPreview.startsWith("blob:")) {
      throw new Error("Unable to encode persistent preview from temporary blob URL");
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
  } catch {
    const phW = Math.min(Math.max(orientedFallback.width, 320), 640);
    const phH = Math.min(Math.max(orientedFallback.height, 240), 480);
    const placeholder = createNeutralRawPlaceholderDataUrl(fallbackLabel, phW, phH);
    return {
      previewDataUrl: placeholder,
      thumbnailDataUrl: placeholder,
      width: orientedFallback.width,
      height: orientedFallback.height,
      mimeType: "image/svg+xml",
      decodeFailed: true,
    };
  }
}
