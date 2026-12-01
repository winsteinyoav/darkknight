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
  quality?: number
): string | null {
  const scale = Math.min(1, maxEdge / Math.max(natW, natH));
  const w = Math.max(1, Math.round(natW * scale));
  const h = Math.max(1, Math.round(natH * scale));
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(img, 0, 0, w, h);
  return quality !== undefined ? canvas.toDataURL(mimeType, quality) : canvas.toDataURL(mimeType);
}

/**
 * Decodes an imported browser image once into a <=400px JPEG thumbnail (q=0.82)
 * and <=2048px preview (q=0.92, preserving PNG), falling back to an SVG placeholder on decode error.
 */
export async function downscaleImportedDataUrl(
  rawDataUrl: string,
  sourceMimeType: string,
  fallbackWidth: number,
  fallbackHeight: number,
  fallbackLabel: string,
  rawThumbnailDataUrl?: string | null
): Promise<DownscaledImportMedia> {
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
      width: fallbackWidth,
      height: fallbackHeight,
      mimeType: sourceMimeType,
      decodeFailed: false,
    };
  }

  try {
    const img = await decodeImageWithTimeout(rawDataUrl);
    const natW = Math.max(1, img.naturalWidth || img.width || fallbackWidth);
    const natH = Math.max(1, img.naturalHeight || img.height || fallbackHeight);
    const isPng = sourceMimeType === "image/png";
    const previewMime = isPng ? "image/png" : "image/jpeg";
    const needsPreviewResize =
      Math.max(natW, natH) > BROWSER_IMPORT_PREVIEW_MAX_EDGE ||
      (!isPng && rawDataUrl.length > REENCODE_PREVIEW_THRESHOLD_CHARS);

    const previewDataUrl = needsPreviewResize
      ? renderResizedDataUrl(img, natW, natH, BROWSER_IMPORT_PREVIEW_MAX_EDGE, previewMime, isPng ? undefined : 0.92) ??
        rawDataUrl
      : rawDataUrl;

    const thumbnailDataUrl =
      renderResizedDataUrl(img, natW, natH, BROWSER_IMPORT_THUMB_MAX_EDGE, "image/jpeg", 0.82) ??
      rawThumbnailDataUrl ??
      previewDataUrl;

    return {
      previewDataUrl,
      thumbnailDataUrl,
      width: natW,
      height: natH,
      mimeType: needsPreviewResize ? previewMime : sourceMimeType,
      decodeFailed: false,
    };
  } catch {
    const phW = Math.min(Math.max(fallbackWidth, 320), 640);
    const phH = Math.min(Math.max(fallbackHeight, 240), 480);
    const placeholder = createNeutralRawPlaceholderDataUrl(fallbackLabel, phW, phH);
    return {
      previewDataUrl: placeholder,
      thumbnailDataUrl: placeholder,
      width: fallbackWidth,
      height: fallbackHeight,
      mimeType: "image/svg+xml",
      decodeFailed: true,
    };
  }
}
