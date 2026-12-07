import type { PhotoRecord } from "../../types/darkknight";
import {
  createNeutralRawPlaceholderDataUrl,
  extractEmbeddedJpeg,
  parseCr3BytesForBrowser,
  readJpegExifOrientation,
  shouldApplyManualOrientation,
  sniffImageDimensions,
  uint8ArrayToDataUrl,
} from "./browserCr3Import";
import { extractBrowserFileMetadata } from "./browserExifExtract";
import { decodeHeicBytesViaWasm } from "./browserHeicDecode";
import {
  bytesToTempImageUrl,
  computeOrientedDimensions,
  detectMimeTypeFromBytes,
  downscaleImportedDataUrl,
  formatBytesDiagnostic,
} from "./browserMediaResize";
import { extractWorldwideRawPreviewFromBytes } from "./browserRawPreview";

export interface DecodedBrowserFileResult {
  width: number;
  height: number;
  capturedAt: string | null;
  capturedAtSource: "exif" | "file_mtime";
  exif: PhotoRecord["exif"];
  previewDataUrl: string;
  thumbnailDataUrl: string;
  mimeType: string;
  fallbackOrientation: number;
}

const RASTER_EXTS = new Set(["jpeg", "jpg", "png", "webp", "heic", "heif", "hif"]);

/**
 * Decodes a single browser-imported file (`CR3`, `DNG`/TIFF-RAW, `RAF`, `JPEG`, `PNG`, `WebP`,
 * or `HEIC`/`HEIF`) into upright preview + thumbnail data URLs, EXIF metadata, ISO-8601
 * `capturedAt`, full oriented dimensions, and EXIF orientation (`1..8`).
 */
export async function decodeSingleBrowserFile(
  file: File,
  bytes: Uint8Array,
  declaredExt: string,
  effectiveExt: string
): Promise<DecodedBrowserFileResult> {
  let width = 1200;
  let height = 800;
  let capturedAt: string | null =
    typeof file.lastModified === "number" && file.lastModified > 0
      ? new Date(file.lastModified).toISOString()
      : null;
  let capturedAtSource: "exif" | "file_mtime" = "file_mtime";
  let exif: PhotoRecord["exif"] = {
    cameraMake: null,
    cameraModel: null,
    lens: null,
    iso: null,
    shutterSpeed: null,
    aperture: null,
    focalLength: null,
  };
  let previewDataUrl: string;
  let thumbnailDataUrl: string;
  let mimeType = "image/jpeg";
  let fallbackOrientation = 1;

  if (effectiveExt === "cr3") {
    const parsed = parseCr3BytesForBrowser(bytes);
    exif = { ...parsed.exif };
    if (parsed.capturedAt) {
      capturedAt = parsed.capturedAt;
      capturedAtSource = "exif";
    }
    const prevBytes = parsed.previewJpeg ?? parsed.thumbnailJpeg;
    const thumbBytes = parsed.thumbnailJpeg ?? parsed.previewJpeg;
    const cr3Orientation = parsed.orientation ?? 1;
    fallbackOrientation = cr3Orientation;
    if (parsed.width > 0 && parsed.height > 0) {
      width = parsed.width;
      height = parsed.height;
    } else if (prevBytes) {
      const dims = sniffImageDimensions(prevBytes);
      if (dims) {
        width = dims.width;
        height = dims.height;
      }
    }
    const orientedDims = computeOrientedDimensions(width, height, cr3Orientation);
    const manualOrientation = shouldApplyManualOrientation(prevBytes, cr3Orientation)
      ? cr3Orientation
      : 1;
    if (prevBytes && prevBytes.length > 0) {
      const prevSrc = bytesToTempImageUrl(prevBytes, "image/jpeg");
      const thumbSrc =
        thumbBytes && thumbBytes.length > 0
          ? bytesToTempImageUrl(thumbBytes, "image/jpeg")
          : null;
      try {
        const resized = await downscaleImportedDataUrl(
          prevSrc.url,
          "image/jpeg",
          width,
          height,
          `${file.name} (CR3)`,
          thumbSrc?.url ?? null,
          manualOrientation
        );
        previewDataUrl = resized.previewDataUrl;
        thumbnailDataUrl = resized.thumbnailDataUrl;
        mimeType = resized.mimeType;
      } finally {
        prevSrc.revoke();
        thumbSrc?.revoke();
      }
      width = orientedDims.width;
      height = orientedDims.height;
    } else {
      width = orientedDims.width;
      height = orientedDims.height;
      previewDataUrl = createNeutralRawPlaceholderDataUrl(
        `${file.name} (CR3)`,
        Math.min(width, 640),
        Math.min(height, 480)
      );
      thumbnailDataUrl = previewDataUrl;
      mimeType = "image/svg+xml";
    }
    return {
      width,
      height,
      capturedAt,
      capturedAtSource,
      exif,
      previewDataUrl,
      thumbnailDataUrl,
      mimeType,
      fallbackOrientation,
    };
  }

  if (RASTER_EXTS.has(effectiveExt)) {
    const extMime =
      effectiveExt === "png"
        ? "image/png"
        : effectiveExt === "webp"
          ? "image/webp"
          : effectiveExt === "heic" || effectiveExt === "heif" || effectiveExt === "hif"
            ? "image/heic"
            : "image/jpeg";
    mimeType = detectMimeTypeFromBytes(bytes, extMime);
    const isHeic =
      effectiveExt === "heic" ||
      effectiveExt === "heif" ||
      effectiveExt === "hif" ||
      mimeType === "image/heic";

    const meta = extractBrowserFileMetadata(bytes, isHeic ? "heic" : effectiveExt);
    exif = { ...meta.exif };
    if (meta.capturedAt) {
      capturedAt = meta.capturedAt;
      capturedAtSource = "exif";
    }
    fallbackOrientation = meta.orientation;

    const dims = sniffImageDimensions(bytes);
    if (dims) {
      const oriented = computeOrientedDimensions(dims.width, dims.height, meta.orientation);
      width = oriented.width;
      height = oriented.height;
    } else if (meta.width > 0 && meta.height > 0) {
      width = meta.width;
      height = meta.height;
    }

    if (bytes.length > 0) {
      const src = bytesToTempImageUrl(bytes, mimeType);
      try {
        let resized = await downscaleImportedDataUrl(
          src.url,
          mimeType,
          width,
          height,
          file.name,
          null,
          1,
          file
        );
        if (resized.decodeFailed && isHeic) {
          const heicDecoded = await decodeHeicBytesViaWasm(bytes);
          if (heicDecoded) resized = heicDecoded;
        }
        const isRealRasterMagic =
          (bytes[0] === 0xff && bytes[1] === 0xd8) ||
          (bytes[0] === 0x89 && bytes[1] === 0x50) ||
          (bytes[0] === 0x52 && bytes[1] === 0x49);
        if (
          resized.decodeFailed &&
          resized.failureReason === "canvas-encode-empty" &&
          isRealRasterMagic &&
          bytes.byteLength <= 12_000_000 &&
          (mimeType === "image/jpeg" || mimeType === "image/png" || mimeType === "image/webp")
        ) {
          const rawUrl = uint8ArrayToDataUrl(bytes, mimeType);
          previewDataUrl = rawUrl;
          thumbnailDataUrl = rawUrl;
        } else if (resized.decodeFailed) {
          const diag = formatBytesDiagnostic(
            bytes,
            file.type || "",
            mimeType,
            resized.failureReason ?? "decode-fail"
          );
          previewDataUrl = createNeutralRawPlaceholderDataUrl(file.name, 480, 320, diag);
          thumbnailDataUrl = previewDataUrl;
          mimeType = "image/svg+xml";
        } else {
          previewDataUrl = resized.previewDataUrl;
          thumbnailDataUrl = resized.thumbnailDataUrl;
          width = resized.width;
          height = resized.height;
          mimeType = resized.mimeType;
        }
      } finally {
        src.revoke();
      }
    } else {
      const diag = formatBytesDiagnostic(bytes, file.type || "", mimeType, "0-bytes");
      previewDataUrl = createNeutralRawPlaceholderDataUrl(file.name, 480, 320, diag);
      thumbnailDataUrl = previewDataUrl;
      mimeType = "image/svg+xml";
    }
    return {
      width,
      height,
      capturedAt,
      capturedAtSource,
      exif,
      previewDataUrl,
      thumbnailDataUrl,
      mimeType,
      fallbackOrientation,
    };
  }

  // Non-CR3 camera RAWs (DNG / ProRAW / CR2 / NEF / ARW / RAF / ORF / RW2 / PEF / SRW)
  const rawMeta = extractBrowserFileMetadata(bytes, effectiveExt);
  exif = { ...rawMeta.exif };
  if (rawMeta.capturedAt) {
    capturedAt = rawMeta.capturedAt;
    capturedAtSource = "exif";
  }

  const worldwide = extractWorldwideRawPreviewFromBytes(bytes, file.name, effectiveExt);
  const embedded = worldwide?.jpegBytes ?? extractEmbeddedJpeg(bytes);
  const rawOrientation =
    worldwide?.orientation ??
    (rawMeta.orientation > 1 ? rawMeta.orientation : null) ??
    (embedded ? readJpegExifOrientation(embedded) ?? 1 : 1);
  fallbackOrientation = rawOrientation;

  const hasSensorDims = rawMeta.width > 0 && rawMeta.height > 0;
  if (embedded && embedded.length > 0) {
    const embDims = sniffImageDimensions(embedded);
    const previewW = embDims?.width ?? width;
    const previewH = embDims?.height ?? height;
    const baseW = hasSensorDims ? rawMeta.width : previewW;
    const baseH = hasSensorDims ? rawMeta.height : previewH;
    const orientedDims = computeOrientedDimensions(baseW, baseH, rawOrientation);
    const manualOrientation = shouldApplyManualOrientation(embedded, rawOrientation)
      ? rawOrientation
      : 1;
    const src = bytesToTempImageUrl(embedded, "image/jpeg");
    try {
      const resized = await downscaleImportedDataUrl(
        src.url,
        "image/jpeg",
        previewW,
        previewH,
        `${(effectiveExt || declaredExt).toUpperCase()} RAW`,
        null,
        manualOrientation
      );
      previewDataUrl = resized.previewDataUrl;
      thumbnailDataUrl = resized.thumbnailDataUrl;
      mimeType = resized.mimeType;
    } finally {
      src.revoke();
    }
    width = orientedDims.width;
    height = orientedDims.height;
  } else {
    if (hasSensorDims) {
      const orientedDims = computeOrientedDimensions(rawMeta.width, rawMeta.height, rawOrientation);
      width = orientedDims.width;
      height = orientedDims.height;
    }
    previewDataUrl = createNeutralRawPlaceholderDataUrl(
      `${(effectiveExt || declaredExt).toUpperCase()} RAW`,
      480,
      320
    );
    thumbnailDataUrl = previewDataUrl;
    mimeType = "image/svg+xml";
  }

  return {
    width,
    height,
    capturedAt,
    capturedAtSource,
    exif,
    previewDataUrl,
    thumbnailDataUrl,
    mimeType,
    fallbackOrientation,
  };
}
