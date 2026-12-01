import {
  PhotoRecord,
  SuperResScale,
  SuperResolutionOptions,
  SuperResolutionResult,
} from "../../types/darkknight";
import { isJsdomEnv, loadImageFromDataUrl } from "../../engine/previewImageCache";
import { ImportedMediaEntry } from "./browserCr3Import";
import type { BrowserBackendState } from "./browserState";
import {
  cloneRecord,
  generateUuid,
  loadDemoGalleryModule,
  resolveDemoSpecId,
} from "./types";

export interface SuperResRunnerOutput {
  rgba: Uint8ClampedArray;
  width: number;
  height: number;
  engineUsed: "edge-ibp" | "onnx";
}

export type SuperResRunnerFn = (
  srcRgba: Uint8ClampedArray,
  width: number,
  height: number,
  options: SuperResolutionOptions
) => SuperResRunnerOutput;

let registeredSuperResRunner: SuperResRunnerFn | null = null;

/**
 * Registers an external high-order Super Resolution engine (e.g. Branch C's
 * `runSuperResolution` from `src/engine/superResEngine.ts`) to power Browser
 * fallback `enhancePhotoSuperRes`. Pass `null` to restore built-in canvas fallback.
 */
export function registerSuperResRunner(fn: SuperResRunnerFn | null): void {
  registeredSuperResRunner = fn;
}

export function getRegisteredSuperResRunner(): SuperResRunnerFn | null {
  return registeredSuperResRunner;
}

const MAX_BROWSER_RASTER_EDGE = 3200;
const THUMBNAIL_MAX_EDGE = 420;

function buildEnhancedFileName(sourceFileName: string, scale: SuperResScale): string {
  const dot = sourceFileName.lastIndexOf(".");
  const stem = dot > 0 ? sourceFileName.slice(0, dot) : sourceFileName;
  return `${stem}_Enhanced-SR${scale}x.png`;
}

function estimateDataUrlBytes(dataUrl: string): number {
  const comma = dataUrl.indexOf(",");
  if (comma < 0) return dataUrl.length;
  return Math.max(1024, Math.floor(((dataUrl.length - comma - 1) * 3) / 4));
}

function canUseDomCanvas(): boolean {
  if (typeof document === "undefined" || isJsdomEnv()) return false;
  try {
    const c = document.createElement("canvas");
    return Boolean(c.getContext && c.getContext("2d"));
  } catch {
    return false;
  }
}

function applyLightEdgeSharpenRgba(
  rgba: Uint8ClampedArray,
  w: number,
  h: number,
  sharpenStrength: number
): void {
  const amount = Math.min(100, Math.max(0, sharpenStrength)) / 100.0;
  if (amount <= 0.01 || w < 3 || h < 3) return;
  const copy = new Uint8ClampedArray(rgba);
  const gain = amount * 0.45;
  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    for (let x = 1; x < w - 1; x++) {
      const idx = (row + x) << 2;
      const idxL = (row + x - 1) << 2;
      const idxR = (row + x + 1) << 2;
      const idxU = (row - w + x) << 2;
      const idxD = (row + w + x) << 2;
      for (let c = 0; c < 3; c++) {
        const center = copy[idx + c];
        const blur =
          0.25 *
          (copy[idxL + c] + copy[idxR + c] + copy[idxU + c] + copy[idxD + c]);
        const detail = Math.max(-28, Math.min(28, center - blur));
        const out = Math.round(center + detail * gain);
        rgba[idx + c] = out < 0 ? 0 : out > 255 ? 255 : out;
      }
    }
  }
}

async function resolveSourcePreviewDataUrl(
  state: BrowserBackendState,
  source: PhotoRecord
): Promise<{ dataUrl: string; mimeType: string }> {
  const imported =
    (await state.getImportedMediaAsync(source.id)) ??
    (source.parentPhotoId
      ? await state.getImportedMediaAsync(source.parentPhotoId)
      : null);
  if (imported) {
    return {
      dataUrl: imported.previewDataUrl,
      mimeType: imported.mimeType,
    };
  }
  if (source.filePath.startsWith("browser://")) {
    throw new Error("Source File Offline / Missing: imported media unavailable");
  }
  const { renderDemoImage } = await loadDemoGalleryModule();
  const rendered = renderDemoImage(resolveDemoSpecId(source), "preview");
  return {
    dataUrl: rendered.dataUrl,
    mimeType: rendered.mimeType,
  };
}

export async function runBrowserEnhancePhotoSuperRes(
  state: BrowserBackendState,
  photoId: string,
  rawOptions: SuperResolutionOptions
): Promise<SuperResolutionResult> {
  const t0 = typeof performance !== "undefined" ? performance.now() : Date.now();
  await state.ensureInitialized();

  const source = state.catalog.find((p) => p.id === photoId);
  if (!source) {
    throw new Error(`Photo not found: ${photoId}`);
  }

  const scale: SuperResScale = rawOptions?.scale === 4 ? 4 : 2;
  const denoiseStrength = Math.min(
    100,
    Math.max(0, Number.isFinite(rawOptions?.denoiseStrength) ? rawOptions.denoiseStrength : 25)
  );
  const sharpenStrength = Math.min(
    100,
    Math.max(0, Number.isFinite(rawOptions?.sharpenStrength) ? rawOptions.sharpenStrength : 55)
  );
  const options: SuperResolutionOptions = {
    scale,
    denoiseStrength,
    sharpenStrength,
    onnxModelPath: rawOptions?.onnxModelPath ?? null,
  };

  const srcW = Math.max(1, source.width || 1200);
  const srcH = Math.max(1, source.height || 800);
  const targetW = srcW * scale;
  const targetH = srcH * scale;

  const srcMedia = await resolveSourcePreviewDataUrl(state, source);
  let previewDataUrl = srcMedia.dataUrl;
  let thumbnailDataUrl = srcMedia.dataUrl;
  let mimeType = "image/png";
  let engineUsed: "edge-ibp" | "onnx" = "edge-ibp";

  if (canUseDomCanvas() && srcMedia.dataUrl) {
    try {
      const img = await loadImageFromDataUrl(srcMedia.dataUrl);
      const natW = Math.max(1, img.naturalWidth || srcW);
      const natH = Math.max(1, img.naturalHeight || srcH);

      // Keep browser raster cap <= 3200px longest edge so Playwright/Web stays instant
      const desiredW = natW * scale;
      const desiredH = natH * scale;
      const capScale = Math.min(
        1,
        MAX_BROWSER_RASTER_EDGE / Math.max(desiredW, desiredH)
      );
      const rasterW = Math.max(1, Math.round(desiredW * capScale));
      const rasterH = Math.max(1, Math.round(desiredH * capScale));

      const outCanvas = document.createElement("canvas");
      outCanvas.width = rasterW;
      outCanvas.height = rasterH;
      const outCtx = outCanvas.getContext("2d", { willReadFrequently: true });

      if (outCtx) {
        if (registeredSuperResRunner) {
          // Run registered Super Resolution engine (e.g., Branch C's Edge-IBP engine)
          // Cap input so runner output stays within MAX_BROWSER_RASTER_EDGE
          const maxInEdge = Math.max(1, Math.floor(MAX_BROWSER_RASTER_EDGE / scale));
          const inScale = Math.min(1, maxInEdge / Math.max(natW, natH));
          const inW = Math.max(1, Math.round(natW * inScale));
          const inH = Math.max(1, Math.round(natH * inScale));

          const srcCanvas = document.createElement("canvas");
          srcCanvas.width = inW;
          srcCanvas.height = inH;
          const srcCtx = srcCanvas.getContext("2d", { willReadFrequently: true });
          if (srcCtx) {
            srcCtx.imageSmoothingEnabled = true;
            srcCtx.imageSmoothingQuality = "high";
            srcCtx.drawImage(img, 0, 0, inW, inH);
            const srcData = srcCtx.getImageData(0, 0, inW, inH);
            const srOut = registeredSuperResRunner(srcData.data, inW, inH, options);
            engineUsed = srOut.engineUsed;
            outCanvas.width = srOut.width;
            outCanvas.height = srOut.height;
            const imgData = outCtx.createImageData(srOut.width, srOut.height);
            imgData.data.set(srOut.rgba);
            outCtx.putImageData(imgData, 0, 0);
          }
        } else {
          // Built-in standalone high-quality canvas bicubic + light edge synthesis fallback
          outCtx.imageSmoothingEnabled = true;
          outCtx.imageSmoothingQuality = "high";
          outCtx.drawImage(img, 0, 0, rasterW, rasterH);
          if (sharpenStrength > 0 && rasterW * rasterH <= 4_200_000) {
            const imgData = outCtx.getImageData(0, 0, rasterW, rasterH);
            applyLightEdgeSharpenRgba(imgData.data, rasterW, rasterH, sharpenStrength);
            outCtx.putImageData(imgData, 0, 0);
          }
        }

        // Encode compact high-quality preview & thumbnail so IDB/localStorage stay fast & resilient
        previewDataUrl = outCanvas.toDataURL("image/jpeg", 0.92);
        mimeType = "image/jpeg";

        const thumbScale = Math.min(
          1,
          THUMBNAIL_MAX_EDGE / Math.max(outCanvas.width, outCanvas.height)
        );
        const thumbCanvas = document.createElement("canvas");
        thumbCanvas.width = Math.max(1, Math.round(outCanvas.width * thumbScale));
        thumbCanvas.height = Math.max(1, Math.round(outCanvas.height * thumbScale));
        const thumbCtx = thumbCanvas.getContext("2d");
        if (thumbCtx) {
          thumbCtx.imageSmoothingEnabled = true;
          thumbCtx.imageSmoothingQuality = "high";
          thumbCtx.drawImage(outCanvas, 0, 0, thumbCanvas.width, thumbCanvas.height);
          thumbnailDataUrl = thumbCanvas.toDataURL("image/jpeg", 0.85);
        } else {
          thumbnailDataUrl = previewDataUrl;
        }
      }
    } catch {
      // Fallback cleanly to source preview dataUrl if image decoding fails
    }
  }

  const id = generateUuid();
  const fileName = buildEnhancedFileName(source.fileName, scale);
  const nowIso = new Date().toISOString();

  const enhancedRecord: PhotoRecord = {
    ...cloneRecord(source),
    id,
    filePath: `browser://${id}/${fileName}`,
    fileName,
    width: targetW,
    height: targetH,
    fileSize: Math.max(source.fileSize * scale, estimateDataUrlBytes(previewDataUrl)),
    format: "png",
    importedAt: nowIso,
    isVirtualCopy: false,
    parentPhotoId: null,
    copyName: null,
  };

  const mediaEntry: ImportedMediaEntry = {
    thumbnailDataUrl,
    previewDataUrl,
    width: targetW,
    height: targetH,
    mimeType,
  };

  await state.setImportedMedia(id, mediaEntry);
  state.catalog.push(enhancedRecord);
  state.persist();

  const t1 = typeof performance !== "undefined" ? performance.now() : Date.now();
  return {
    photo: cloneRecord(enhancedRecord),
    sourcePhotoId: source.id,
    scale,
    engineUsed,
    durationMs: Math.max(1, Math.round(t1 - t0)),
  };
}
