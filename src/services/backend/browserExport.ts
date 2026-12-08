import {
  BatchExportItemResult, BatchExportOptions, BatchExportResult, ContactSheetOptions,
  ContactSheetResult, EditSettings, ExifData, ExportBorderOptions, ExportColorSpace,
  ExportFormat, ExportOptions, ExportResult, ImageDataResponse, OutputSharpeningOptions, PhotoRecord,
  WatermarkOptions, sanitizeExportBorderOptions, sanitizeExportColorSpace,
} from "../../types/darkknight";
import { applyExportColorSpaceRgba } from "../../engine/colorSpaceExport";
import {
  ContactSheetCanvasItem, exportContactSheetCanvasToBlob, getContactSheetGridDims,
  renderContactSheetCanvas,
} from "../../engine/contactSheetRenderer";
import { applyExportFrameBorder } from "../../engine/frameBorder";
import { applyOutputSharpeningRgba } from "../../engine/outputSharpen";
import { isJsdomEnv } from "../../engine/previewImageCache";
import { renderEditedBlob, stampWatermarkOnCanvas } from "../../engine/webglRenderer";
import {
  extractOriginalMetadataPacket,
  splicePreservedMetadataIntoJpegBlob,
  type OriginalMetadataPacket,
} from "../../engine/metadataPreservation";
import {
  hasRealExifSegment,
  hasVisualEditsForExport,
  resolveOriginalUrlToBlob,
} from "../outboxDelivery";
import { readJpegExifOrientation, sniffImageDimensions } from "./browserCr3Import";
import { resolveBrowserFullResZoomPreview } from "./browserFullResZoom";
import {
  loadOriginalMetadataFromIdb,
  loadRawOriginalFromIdb,
  saveOriginalMetadataToIdb,
} from "./browserIdbCache";
import {
  clearPendingNativeShare,
  deliverBrowserExport,
  triggerBrowserDownload,
} from "./mobileShareExport";
import type { BrowserBackendState } from "./browserState";
import { BackendService, loadDemoGalleryModule, resolveDemoSpecId } from "./types";

export { triggerBrowserDownload };

function getExportExt(format: ExportFormat): string {
  if (format === "png") return "png";
  if (format === "webp") return "webp";
  if (format === "avif" || format === "hdrAvif") return "avif";
  if (format === "tiff16" || format === "tiff32f") return "tif";
  return "jpg";
}

/**
 * Encodes RGBA8 pixel data into a spec-compliant uncompressed 16-bit RGB
 * Baseline TIFF (little-endian `"II"`, magic `42`, `BitsPerSample = [16,16,16]`,
 * `SamplesPerPixel = 3`, `PhotometricInterpretation = 2` RGB) for Browser mode.
 */
export function encodeRgbaToTiff16Blob(
  rgba: Uint8ClampedArray,
  width: number,
  height: number
): Blob {
  const w = Math.max(1, Math.floor(width));
  const h = Math.max(1, Math.floor(height));
  const pixelBytes = w * h * 6; // 3 channels * 2 bytes per sample
  const numEntries = 11;
  const ifdOffset = 8;
  const ifdSize = 2 + numEntries * 12 + 4; // 138 bytes
  const bpsOffset = ifdOffset + ifdSize; // 146 (6 bytes)
  const sfOffset = bpsOffset + 6; // 152 (6 bytes)
  const pixelOffset = sfOffset + 6; // 158
  const totalBytes = pixelOffset + pixelBytes;

  const buf = new ArrayBuffer(totalBytes);
  const view = new DataView(buf);
  const bytes = new Uint8Array(buf);

  // TIFF Header: "II" (little-endian), magic 42, offset to IFD0
  bytes[0] = 0x49;
  bytes[1] = 0x49;
  view.setUint16(2, 42, true);
  view.setUint32(4, ifdOffset, true);

  // IFD0 entries (must be sorted strictly ascending by tag ID)
  let pos = ifdOffset;
  view.setUint16(pos, numEntries, true);
  pos += 2;
  const writeEntry = (
    tag: number,
    type: number,
    count: number,
    valueOrOffset: number
  ) => {
    view.setUint16(pos, tag, true);
    view.setUint16(pos + 2, type, true);
    view.setUint32(pos + 4, count, true);
    if (type === 3 && count === 1) {
      view.setUint16(pos + 8, valueOrOffset, true);
      view.setUint16(pos + 10, 0, true);
    } else {
      view.setUint32(pos + 8, valueOrOffset, true);
    }
    pos += 12;
  };

  writeEntry(256, 4, 1, w); // ImageWidth (LONG)
  writeEntry(257, 4, 1, h); // ImageLength (LONG)
  writeEntry(258, 3, 3, bpsOffset); // BitsPerSample [16, 16, 16]
  writeEntry(259, 3, 1, 1); // Compression = None
  writeEntry(262, 3, 1, 2); // PhotometricInterpretation = RGB
  writeEntry(273, 4, 1, pixelOffset); // StripOffsets
  writeEntry(277, 3, 1, 3); // SamplesPerPixel = 3
  writeEntry(278, 4, 1, h); // RowsPerStrip
  writeEntry(279, 4, 1, pixelBytes); // StripByteCounts
  writeEntry(284, 3, 1, 1); // PlanarConfiguration = Chunky
  writeEntry(339, 3, 3, sfOffset); // SampleFormat [1, 1, 1] (unsigned int)
  view.setUint32(pos, 0, true); // Next IFD offset = 0

  // BitsPerSample [16, 16, 16] & SampleFormat [1, 1, 1]
  view.setUint16(bpsOffset, 16, true);
  view.setUint16(bpsOffset + 2, 16, true);
  view.setUint16(bpsOffset + 4, 16, true);
  view.setUint16(sfOffset, 1, true);
  view.setUint16(sfOffset + 2, 1, true);
  view.setUint16(sfOffset + 4, 1, true);

  // Expand 8-bit RGB channels to full 16-bit range (v * 257 -> 0..65535)
  const pxCount = w * h;
  const maxSrcIdx = rgba.length;
  let outOff = pixelOffset;
  for (let i = 0; i < pxCount; i++) {
    const s = i << 2;
    const r16 = (s < maxSrcIdx ? rgba[s] : 0) * 257;
    const g16 = (s + 1 < maxSrcIdx ? rgba[s + 1] : 0) * 257;
    const b16 = (s + 2 < maxSrcIdx ? rgba[s + 2] : 0) * 257;
    view.setUint16(outOff, r16, true);
    view.setUint16(outOff + 2, g16, true);
    view.setUint16(outOff + 4, b16, true);
    outOff += 6;
  }

  return new Blob([bytes], { type: "image/tiff" });
}

async function decodeBlobToRgba(
  blob: Blob,
  width: number,
  height: number
): Promise<Uint8ClampedArray | null> {
  if (
    typeof document === "undefined" ||
    typeof URL === "undefined" ||
    typeof URL.createObjectURL !== "function"
  ) {
    return null;
  }
  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Failed to decode rendered export blob"));
      el.src = url;
    });
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0, width, height);
    return ctx.getImageData(0, 0, width, height).data;
  } catch {
    return null;
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function encodeRgbaWithWatermark(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  format: ExportFormat,
  quality: number,
  watermark: WatermarkOptions | null,
  border?: ExportBorderOptions | null,
  exif?: ExifData | null
): Promise<{ blob: Blob; width: number; height: number } | null> {
  if (typeof document === "undefined") return null;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;

  const imgData = ctx.createImageData(width, height);
  imgData.data.set(rgba);
  ctx.putImageData(imgData, 0, 0);
  // Watermark stamping runs strictly AFTER post-resize output sharpening
  const stamped = stampWatermarkOnCanvas(ctx, width, height, watermark);
  const finalCanvas =
    border && border.style !== "none"
      ? applyExportFrameBorder(canvas, border, exif)
      : canvas;
  const outW = finalCanvas.width;
  const outH = finalCanvas.height;

  if (format === "tiff16") {
    const finalCtx =
      finalCanvas === canvas
        ? ctx
        : finalCanvas.getContext("2d", { willReadFrequently: true });
    const finalRgba =
      finalCanvas !== canvas || stamped
        ? finalCtx?.getImageData(0, 0, outW, outH).data ?? rgba
        : rgba;
    return {
      blob: encodeRgbaToTiff16Blob(finalRgba, outW, outH),
      width: outW,
      height: outH,
    };
  }

  const mime =
    format === "png"
      ? "image/png"
      : format === "webp"
        ? "image/webp"
        : format === "avif"
          ? "image/avif"
          : "image/jpeg";
  const clampedQuality = Math.min(1, Math.max(0.01, quality / 100));
  const qualityArg = format === "png" ? undefined : clampedQuality;
  const encode = (m: string, q?: number) =>
    new Promise<Blob | null>((resolve) =>
      finalCanvas.toBlob((b) => resolve(b), m, q)
    );

  let blob = await encode(mime, qualityArg);
  if (!blob && (format === "webp" || format === "avif")) {
    blob = await encode("image/jpeg", clampedQuality);
  }
  return blob ? { blob, width: outW, height: outH } : null;
}

async function renderBlobForFormat(
  sourceDataUrl: string, edits: EditSettings, format: ExportFormat, quality: number,
  maxEdge: number | null, fallbackNaturalSize: { width: number; height: number },
  watermark: WatermarkOptions | null, outputSharpening?: OutputSharpeningOptions | null,
  colorSpace?: ExportColorSpace, rawBorder?: ExportBorderOptions | null, exif?: ExifData | null
): Promise<{ blob: Blob; width: number; height: number }> {
  const effectiveColorSpace = sanitizeExportColorSpace(colorSpace);
  const needsColorTransform = effectiveColorSpace !== "srgb";
  const border = sanitizeExportBorderOptions(rawBorder);
  const needsBorder = Boolean(border && border.style !== "none");

  if (
    format === "jpeg" &&
    needsColorTransform &&
    !outputSharpening?.enabled &&
    !needsBorder
  ) {
    return renderEditedBlob(
      sourceDataUrl,
      edits,
      "jpeg",
      quality,
      maxEdge,
      fallbackNaturalSize,
      watermark,
      (rgba) => applyExportColorSpaceRgba(rgba, effectiveColorSpace)
    );
  }

  if (outputSharpening?.enabled || needsColorTransform || needsBorder) {
    // Render post-resize lossless RGBA WITHOUT watermark, sharpen, convert gamut, then stamp watermark & border
    const lossless = await renderEditedBlob(
      sourceDataUrl, edits, "png", 100, maxEdge, fallbackNaturalSize, null
    );
    const rgba = await decodeBlobToRgba(lossless.blob, lossless.width, lossless.height);
    if (rgba) {
      const sharpened = outputSharpening?.enabled
        ? applyOutputSharpeningRgba(rgba, lossless.width, lossless.height, outputSharpening)
        : rgba;
      const converted = applyExportColorSpaceRgba(sharpened, effectiveColorSpace);
      const encoded = await encodeRgbaWithWatermark(
        converted, lossless.width, lossless.height, format, quality, watermark, border, exif
      );
      if (encoded) return encoded;
    }
  }

  if (format === "tiff32f" || format === "hdrAvif" || format === "ultraHdrJpeg") {
    throw new Error(
      `Native ${format === "tiff32f" ? "32-bit Float HDR TIFF" : format === "hdrAvif" ? "10-bit PQ HDR AVIF" : "Ultra HDR Gain-Map JPEG"} encoding requires the DarkKnight Desktop app (no silent SDR downgrade).`
    );
  }
  if (format !== "tiff16") {
    return renderEditedBlob(sourceDataUrl, edits, format, quality, maxEdge, fallbackNaturalSize, watermark);
  }
  const lossless = await renderEditedBlob(sourceDataUrl, edits, "png", 100, maxEdge, fallbackNaturalSize, watermark);
  const rgba = await decodeBlobToRgba(lossless.blob, lossless.width, lossless.height);
  const tiffBlob = rgba
    ? encodeRgbaToTiff16Blob(rgba, lossless.width, lossless.height)
    : encodeRgbaToTiff16Blob(new Uint8ClampedArray(16), 2, 2);
  return { blob: tiffBlob, width: lossless.width, height: lossless.height };
}

function formatDateToken(photo: PhotoRecord): string {
  const iso = photo.capturedAt ?? photo.importedAt ?? new Date().toISOString();
  const d = new Date(iso);
  const src = Number.isNaN(d.getTime()) ? new Date() : d;
  return `${src.getUTCFullYear()}${String(src.getUTCMonth() + 1).padStart(2, "0")}${String(src.getUTCDate()).padStart(2, "0")}`;
}

export function formatBatchExportFilename(
  photo: PhotoRecord,
  template: string,
  seqIndex1Based: number,
  format: ExportFormat
): string {
  const ext = getExportExt(format);
  const originalStem = photo.fileName.replace(/\.[^.]+$/, "");
  const dateStr = formatDateToken(photo);
  const seqStr = String(seqIndex1Based).padStart(3, "0");

  const rawTemplate =
    template && template.trim().length > 0
      ? template.trim()
      : "{original}_edited";

  let rendered = rawTemplate
    .replace(/\{original\}/g, originalStem)
    .replace(/\{date\}/g, dateStr)
    .replace(/\{seq\}/g, seqStr)
    .replace(/[<>:"/\\|?*]+/g, "_")
    .trim()
    .replace(/\.(jpe?g|png|webp|tiff?)$/i, "");

  if (!rendered) rendered = `${originalStem}_edited`;
  return `${rendered}.${ext}`;
}

let sharedSmallRgbaCanvas: HTMLCanvasElement | null = null;
let sharedSmallRgbaCtx: CanvasRenderingContext2D | null = null;

export async function decodeDataUrlToSmallRgba(
  dataUrl: string,
  maxDim = 36
): Promise<{ rgba: Uint8ClampedArray; width: number; height: number } | null> {
  if (typeof document === "undefined" || typeof Image === "undefined" || isJsdomEnv() || !dataUrl) return null;
  // Never analyze temporary grey SVG placeholders emitted while WASM RAW decode is still running
  if (/^data:image\/svg\+xml/i.test(dataUrl.trim())) return null;
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      // Required for Tauri Desktop `http://asset.localhost/...` and `asset://localhost/...` URLs
      // so ctx.getImageData() does not throw SecurityError on cross-origin cached thumbnails!
      if (!/^(data:|blob:)/i.test(dataUrl.trim())) {
        el.crossOrigin = "anonymous";
      }
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("decode failed"));
      el.src = dataUrl;
    });
    const nw = img.naturalWidth || img.width || 1, nh = img.naturalHeight || img.height || 1;
    const scale = Math.min(1, maxDim / Math.max(nw, nh));
    const w = Math.max(4, Math.round(nw * scale)), h = Math.max(4, Math.round(nh * scale));
    if (!sharedSmallRgbaCanvas || !sharedSmallRgbaCtx) {
      const canvas = document.createElement("canvas");
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (!ctx) return null;
      sharedSmallRgbaCanvas = canvas;
      sharedSmallRgbaCtx = ctx;
    }
    if (sharedSmallRgbaCanvas.width !== w || sharedSmallRgbaCanvas.height !== h) {
      sharedSmallRgbaCanvas.width = w;
      sharedSmallRgbaCanvas.height = h;
    } else {
      sharedSmallRgbaCtx.clearRect(0, 0, w, h);
    }
    sharedSmallRgbaCtx.imageSmoothingEnabled = true;
    sharedSmallRgbaCtx.imageSmoothingQuality = "high";
    sharedSmallRgbaCtx.drawImage(img, 0, 0, w, h);
    return { rgba: sharedSmallRgbaCtx.getImageData(0, 0, w, h).data, width: w, height: h };
  } catch {
    return null;
  }
}

async function readBlobToUint8Array(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === "function") {
    return new Uint8Array(await blob.arrayBuffer());
  }
  return new Promise<Uint8Array>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (reader.result instanceof ArrayBuffer) {
        resolve(new Uint8Array(reader.result));
      } else {
        reject(new Error("Failed to read Blob bytes"));
      }
    };
    reader.onerror = () => reject(reader.error ?? new Error("FileReader error"));
    reader.readAsArrayBuffer(blob);
  });
}

async function loadMetadataPacketForExport(
  photo: PhotoRecord
): Promise<OriginalMetadataPacket | null> {
  const sourcePhotoId = photo.parentPhotoId ?? photo.id;
  const stored = await loadOriginalMetadataFromIdb(sourcePhotoId);
  if (stored) return stored;

  const rawEntry = await loadRawOriginalFromIdb(sourcePhotoId);
  if (!rawEntry || rawEntry.blob.size === 0) return null;
  try {
    const rawBytes = await readBlobToUint8Array(rawEntry.blob);
    const packet = extractOriginalMetadataPacket(
      rawBytes,
      rawEntry.fileName || photo.fileName
    );
    if (packet.exifTiff || packet.xmpXml || packet.iccProfile || packet.iptcBlock) {
      await saveOriginalMetadataToIdb(sourcePhotoId, packet);
      return packet;
    }
  } catch {
    // ignore extraction errors
  }
  return null;
}

function isCr3Photo(photo: PhotoRecord): boolean {
  return (
    (photo.format || "").trim().toLowerCase() === "cr3" ||
    /\.cr3$/i.test(photo.fileName || "")
  );
}

function isJpegPhoto(photo: PhotoRecord): boolean {
  const fmt = (photo.format || "").trim().toLowerCase();
  return fmt === "jpg" || fmt === "jpeg" || /\.jpe?g$/i.test(photo.fileName || "");
}

function hasMetadataPacketContent(packet: OriginalMetadataPacket | null): boolean {
  return Boolean(
    packet &&
      (packet.exifTiff || packet.xmpXml || packet.iccProfile || packet.iptcBlock)
  );
}

async function tryUneditedJpegPassthrough(
  photo: PhotoRecord,
  fullRes: ImageDataResponse | null,
  options: {
    format: ExportFormat;
    maxEdge: number | null;
    watermark?: WatermarkOptions | null;
    border?: ExportBorderOptions | null;
    outputSharpening?: OutputSharpeningOptions | null;
    colorSpace?: ExportColorSpace;
    includeExif?: boolean;
  }
): Promise<{ blob: Blob; width: number; height: number } | null> {
  if (options.format !== "jpeg") return null;
  if (options.includeExif === false) return null;
  if (options.maxEdge != null) return null;
  if (options.watermark?.enabled) return null;
  const border = sanitizeExportBorderOptions(options.border);
  if (border && border.style !== "none") return null;
  if (options.outputSharpening?.enabled) return null;
  if (sanitizeExportColorSpace(options.colorSpace) !== "srgb") return null;
  if (hasVisualEditsForExport(photo.edits)) return null;
  if (
    !fullRes ||
    fullRes.mimeType !== "image/jpeg" ||
    !fullRes.dataUrl ||
    fullRes.dataUrl.startsWith("data:image/svg+xml")
  ) {
    return null;
  }

  const isCr3 = isCr3Photo(photo);
  if (!isCr3 && !isJpegPhoto(photo)) return null;

  const rawBlob = await resolveOriginalUrlToBlob(fullRes.dataUrl, "image/jpeg");
  if (!rawBlob || rawBlob.size < 4) return null;
  const normalizedRawBlob =
    rawBlob.type === "image/jpeg" ? rawBlob : new Blob([rawBlob], { type: "image/jpeg" });
  const rawBytes = await readBlobToUint8Array(normalizedRawBlob);
  if (rawBytes.byteLength < 4 || rawBytes[0] !== 0xff || rawBytes[1] !== 0xd8) return null;

  const hasRealExif = hasRealExifSegment(rawBytes);
  const codedDims = sniffImageDimensions(rawBytes);
  const outWidth = fullRes.width || codedDims?.width || photo.width;
  const outHeight = fullRes.height || codedDims?.height || photo.height;

  // Native camera JPEG with real EXIF: return 100% byte-for-byte untouched (zero re-compression,
  // zero color conversion, 100% original wide-gamut ICC & EXIF preserved).
  if (!isCr3 && hasRealExif) {
    return { blob: normalizedRawBlob, width: outWidth, height: outHeight };
  }

  // Unedited Canon .CR3 trak[0] bare track (or bare JPEG without real EXIF): splice preserved
  // metadata with zero pixel re-encoding while preserving source orientation & source ICC.
  let packet = await loadMetadataPacketForExport(photo);
  if (!hasMetadataPacketContent(packet) && hasRealExif) {
    const extracted = extractOriginalMetadataPacket(rawBytes, photo.fileName);
    if (hasMetadataPacketContent(extracted)) {
      packet = extracted;
    }
  }
  const fallbackOrientation = readJpegExifOrientation(rawBytes) ?? 1;
  const blob = await splicePreservedMetadataIntoJpegBlob(normalizedRawBlob, packet, {
    photo,
    outWidth: codedDims?.width,
    outHeight: codedDims?.height,
    forceOrientation1: false,
    fallbackOrientation,
    colorSpacePolicy: "preserve_source",
  });
  return { blob, width: outWidth, height: outHeight };
}

async function maybeSpliceMetadataForJpegExport(
  blob: Blob,
  format: ExportFormat,
  photo: PhotoRecord,
  width: number,
  height: number,
  includeExif?: boolean,
  colorSpace?: ExportColorSpace
): Promise<Blob> {
  if ((format !== "jpeg" && format !== "ultraHdrJpeg") || includeExif === false) {
    return blob;
  }
  const colorSpacePolicy = sanitizeExportColorSpace(colorSpace);
  const packet = await loadMetadataPacketForExport(photo);
  return splicePreservedMetadataIntoJpegBlob(blob, packet, {
    photo,
    outWidth: width,
    outHeight: height,
    forceOrientation1: true,
    colorSpacePolicy,
  });
}

async function resolveExportSource(
  state: BrowserBackendState,
  photo: PhotoRecord,
  demoKind: "preview" | "thumbnail" = "preview"
): Promise<{ dataUrl: string; fullRes: ImageDataResponse | null }> {
  if (demoKind === "preview") {
    const fullRes = await resolveBrowserFullResZoomPreview(state, photo, {
      forExport: true,
    });
    if (fullRes?.dataUrl && !fullRes.dataUrl.startsWith("data:image/svg+xml")) {
      return { dataUrl: fullRes.dataUrl, fullRes };
    }
  }
  const imported =
    (await state.getImportedMediaAsync(photo.id)) ??
    (photo.parentPhotoId
      ? await state.getImportedMediaAsync(photo.parentPhotoId)
      : null);
  if (imported) {
    return { dataUrl: imported.previewDataUrl, fullRes: null };
  }
  if (photo.filePath.startsWith("browser://")) {
    throw new Error("Source File Offline / Missing: imported media unavailable");
  }
  const { renderDemoImage } = await loadDemoGalleryModule();
  return { dataUrl: renderDemoImage(resolveDemoSpecId(photo), demoKind).dataUrl, fullRes: null };
}

async function resolveExportSourceDataUrl(
  state: BrowserBackendState,
  photo: PhotoRecord,
  demoKind: "preview" | "thumbnail" = "preview"
): Promise<string> {
  return (await resolveExportSource(state, photo, demoKind)).dataUrl;
}

export async function exportContactSheetBrowser(
  state: BrowserBackendState,
  options: ContactSheetOptions
): Promise<ContactSheetResult> {
  await state.ensureInitialized();
  const ids = Array.isArray(options.photoIds) ? options.photoIds.filter(Boolean) : [];
  if (ids.length === 0) throw new Error("No photos selected for contact sheet");

  const { cols, rows } = getContactSheetGridDims(options.grid);
  const selectedIds = ids.slice(0, cols * rows);
  const items: ContactSheetCanvasItem[] = [];

  for (const pid of selectedIds) {
    const photo = state.catalog.find((p) => p.id === pid);
    if (!photo) continue;
    const sourceDataUrl = await resolveExportSourceDataUrl(state, photo, "thumbnail");
    let image: HTMLImageElement | null = null;
    let w = photo.width || 600, h = photo.height || 400;
    try {
      const rendered = await renderEditedBlob(
        sourceDataUrl, photo.edits, "png", 95, 640, { width: w, height: h }, null
      );
      w = rendered.width; h = rendered.height;
      if (!isJsdomEnv() && typeof Image !== "undefined" && typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
        const url = URL.createObjectURL(rendered.blob);
        try {
          image = await new Promise<HTMLImageElement>((resolve, reject) => {
            const el = new Image();
            el.onload = () => resolve(el);
            el.onerror = () => reject(new Error("Contact sheet tile decode failed"));
            el.src = url;
          });
        } finally {
          URL.revokeObjectURL(url);
        }
      }
    } catch {
      image = null;
    }
    items.push({ photoId: photo.id, fileName: photo.fileName, rating: photo.rating, width: w, height: h, image });
  }
  if (items.length === 0) throw new Error("No valid photos found for contact sheet");

  const format: "jpeg" | "png" = options.format === "png" ? "png" : "jpeg";
  const quality = typeof options.quality === "number" && Number.isFinite(options.quality) ? options.quality : 92;
  const { canvas, width, height, photoCount } = renderContactSheetCanvas(items, options, 1600);
  const blob = await exportContactSheetCanvasToBlob(canvas, format, quality);
  const ext = format === "png" ? "png" : "jpg";
  const outputPath = options.outputPath?.trim() || `darkknight-contact-sheet-${options.grid}.${ext}`;
  triggerBrowserDownload(blob, outputPath);

  const result: ContactSheetResult = { outputPath, width, height, photoCount, fileSize: blob.size, format };
  if (typeof window !== "undefined") {
    const win = window as unknown as {
      __DARKKNIGHT_LAST_CONTACT_SHEET__?: ContactSheetResult;
      __DARKKNIGHT_LAST_EXPORT__?: ExportResult;
    };
    win.__DARKKNIGHT_LAST_CONTACT_SHEET__ = result;
    win.__DARKKNIGHT_LAST_EXPORT__ = {
      photoId: items[0].photoId, outputPath, width, height, fileSize: blob.size, format,
    };
  }
  return result;
}

export type BrowserExportMethods = Pick<
  BackendService,
  "exportPhoto" | "exportBatch"
>;

export function createBrowserExportMethods(
  state: BrowserBackendState
): BrowserExportMethods {
  return {
    async exportPhoto(
      photoId: string,
      exportOptions: ExportOptions
    ): Promise<ExportResult> {
      clearPendingNativeShare();
      await state.ensureInitialized();
      const photo = state.catalog.find((p) => p.id === photoId);
      if (!photo) throw new Error(`Photo not found: ${photoId}`);
      const source = await resolveExportSource(state, photo, "preview");
      const passthrough = await tryUneditedJpegPassthrough(photo, source.fullRes, {
        format: exportOptions.format,
        maxEdge: null,
        watermark: exportOptions.watermark,
        border: exportOptions.border,
        outputSharpening: exportOptions.outputSharpening,
        colorSpace: exportOptions.colorSpace,
        includeExif: exportOptions.includeExif,
      });

      let width: number;
      let height: number;
      let blob: Blob;
      if (passthrough) {
        width = passthrough.width;
        height = passthrough.height;
        blob = passthrough.blob;
      } else {
        const rendered = await renderBlobForFormat(
          source.dataUrl,
          photo.edits,
          exportOptions.format,
          exportOptions.quality,
          null,
          { width: photo.width, height: photo.height },
          exportOptions.watermark ?? null,
          exportOptions.outputSharpening ?? null,
          exportOptions.colorSpace,
          exportOptions.border ?? null,
          photo.exif
        );
        width = rendered.width;
        height = rendered.height;
        blob = await maybeSpliceMetadataForJpegExport(
          rendered.blob,
          exportOptions.format,
          photo,
          width,
          height,
          exportOptions.includeExif,
          exportOptions.colorSpace
        );
      }

      const ext = getExportExt(exportOptions.format);
      const fileName =
        exportOptions.outputPath.trim() ||
        `${photo.fileName.replace(/\.[^.]+$/, "")}_edited.${ext}`;
      await deliverBrowserExport(blob, fileName);

      const result: ExportResult = {
        photoId: photo.id,
        outputPath: fileName,
        width,
        height,
        fileSize: blob.size,
        format: exportOptions.format,
      };
      if (typeof window !== "undefined") {
        (
          window as unknown as { __DARKKNIGHT_LAST_EXPORT__?: ExportResult }
        ).__DARKKNIGHT_LAST_EXPORT__ = result;
      }
      return result;
    },

    async exportBatch(batchOptions: BatchExportOptions): Promise<BatchExportResult> {
      clearPendingNativeShare();
      await state.ensureInitialized();
      if (!batchOptions.photoIds || batchOptions.photoIds.length === 0) {
        throw new Error("No photos selected for batch export");
      }

      const outDir = batchOptions.outputDir.trim() || "Exports";
      const items: BatchExportItemResult[] = [];
      let succeededCount = 0;
      let failedCount = 0;
      const usedNames = new Set<string>();

      for (let i = 0; i < batchOptions.photoIds.length; i++) {
        const pid = batchOptions.photoIds[i];
        const photo = state.catalog.find((p) => p.id === pid);
        if (!photo) {
          failedCount++;
          items.push({
            photoId: pid,
            fileName: "",
            outputPath: "",
            width: 0,
            height: 0,
            fileSize: 0,
            success: false,
            error: `Photo not found: ${pid}`,
          });
          continue;
        }

        try {
          let fileName = formatBatchExportFilename(
            photo,
            batchOptions.namingTemplate,
            i + 1,
            batchOptions.format
          );
          if (usedNames.has(fileName.toLowerCase())) {
            const dotIdx = fileName.lastIndexOf(".");
            const stem = dotIdx >= 0 ? fileName.slice(0, dotIdx) : fileName;
            const ext = dotIdx >= 0 ? fileName.slice(dotIdx) : "";
            let suffix = 2;
            while (usedNames.has(`${stem}_${suffix}${ext}`.toLowerCase())) suffix++;
            fileName = `${stem}_${suffix}${ext}`;
          }
          usedNames.add(fileName.toLowerCase());

          const source = await resolveExportSource(state, photo, "preview");
          const passthrough = await tryUneditedJpegPassthrough(photo, source.fullRes, {
            format: batchOptions.format,
            maxEdge: batchOptions.maxEdge,
            watermark: batchOptions.watermark,
            border: batchOptions.border,
            outputSharpening: batchOptions.outputSharpening,
            colorSpace: batchOptions.colorSpace,
            includeExif: batchOptions.includeExif,
          });

          let width: number;
          let height: number;
          let blob: Blob;
          if (passthrough) {
            width = passthrough.width;
            height = passthrough.height;
            blob = passthrough.blob;
          } else {
            const rendered = await renderBlobForFormat(
              source.dataUrl,
              photo.edits,
              batchOptions.format,
              batchOptions.quality,
              batchOptions.maxEdge,
              { width: photo.width, height: photo.height },
              batchOptions.watermark ?? null,
              batchOptions.outputSharpening ?? null,
              batchOptions.colorSpace,
              batchOptions.border ?? null,
              photo.exif
            );
            width = rendered.width;
            height = rendered.height;
            blob = await maybeSpliceMetadataForJpegExport(
              rendered.blob,
              batchOptions.format,
              photo,
              width,
              height,
              batchOptions.includeExif,
              batchOptions.colorSpace
            );
          }
          if (batchOptions.photoIds.length === 1) {
            await deliverBrowserExport(blob, fileName);
          } else {
            triggerBrowserDownload(blob, fileName);
          }

          succeededCount++;
          items.push({
            photoId: photo.id,
            fileName,
            outputPath: outDir ? `${outDir}/${fileName}` : fileName,
            width,
            height,
            fileSize: blob.size,
            success: true,
            error: null,
          });
        } catch (err) {
          failedCount++;
          items.push({
            photoId: photo.id,
            fileName: photo.fileName,
            outputPath: "",
            width: 0,
            height: 0,
            fileSize: 0,
            success: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      const result: BatchExportResult = {
        totalCount: batchOptions.photoIds.length,
        succeededCount,
        failedCount,
        outputDir: outDir,
        items,
      };
      if (typeof window !== "undefined") {
        const w = window as unknown as {
          __DARKKNIGHT_LAST_BATCH_EXPORT__?: BatchExportResult;
          __DARKKNIGHT_LAST_EXPORT__?: ExportResult;
        };
        w.__DARKKNIGHT_LAST_BATCH_EXPORT__ = result;
        if (items.length === 1 && items[0].success) {
          w.__DARKKNIGHT_LAST_EXPORT__ = {
            photoId: items[0].photoId,
            outputPath: items[0].fileName,
            width: items[0].width,
            height: items[0].height,
            fileSize: items[0].fileSize,
            format: batchOptions.format,
          };
        }
      }
      return result;
    },
  };
}
