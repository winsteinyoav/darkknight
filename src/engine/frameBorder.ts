import {
  ExifData,
  ExportBorderOptions,
  ExportBorderStyle,
  sanitizeExportBorderOptions,
} from "../types/darkknight";

export interface BorderColorSpec {
  hex: string;
  rgb: readonly [number, number, number];
  innerStrokeHex?: string;
  innerStrokeRgb?: readonly [number, number, number];
  textHex?: string;
}

export const EXPORT_BORDER_COLORS: Record<
  Exclude<ExportBorderStyle, "none">,
  BorderColorSpec
> = {
  galleryWhite: {
    hex: "#f8f8f6",
    rgb: [248, 248, 246],
  },
  darkroomBlack: {
    hex: "#141414",
    rgb: [20, 20, 20],
  },
  warmRag: {
    hex: "#efeae0",
    rgb: [239, 234, 224],
    innerStrokeHex: "#d4cec2",
    innerStrokeRgb: [212, 206, 194],
  },
  exifMat: {
    hex: "#f6f5f2",
    rgb: [246, 245, 242],
    textHex: "#2b2b2b",
  },
};

export interface BorderPadding {
  top: number;
  right: number;
  bottom: number;
  left: number;
  pad: number;
}

export function computeBorderPadding(
  width: number,
  height: number,
  rawBorder?: Partial<ExportBorderOptions> | null
): BorderPadding {
  const border = sanitizeExportBorderOptions(rawBorder);
  if (!border || border.style === "none" || width <= 0 || height <= 0) {
    return { top: 0, right: 0, bottom: 0, left: 0, pad: 0 };
  }
  const pad = Math.max(4, Math.round(Math.min(width, height) * (border.widthPct / 100)));
  const bottom =
    border.style === "exifMat" ? Math.max(Math.round(pad * 1.9), 44) : pad;
  return { top: pad, right: pad, bottom, left: pad, pad };
}

export function formatExifMatCaption(exif?: Partial<ExifData> | null): string {
  if (!exif) return "DarkKnight Studio";
  const parts: string[] = [];
  const camera = [exif.cameraMake, exif.cameraModel]
    .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
    .join(" ")
    .trim();
  if (camera) parts.push(camera);
  if (typeof exif.lens === "string" && exif.lens.trim().length > 0) {
    parts.push(exif.lens.trim());
  }
  if (typeof exif.focalLength === "number" && Number.isFinite(exif.focalLength)) {
    parts.push(`${Math.round(exif.focalLength)}mm`);
  }
  if (typeof exif.aperture === "number" && Number.isFinite(exif.aperture)) {
    const fStr = Number.isInteger(exif.aperture)
      ? exif.aperture.toFixed(0)
      : exif.aperture.toFixed(1);
    parts.push(`f/${fStr}`);
  }
  if (typeof exif.shutterSpeed === "string" && exif.shutterSpeed.trim().length > 0) {
    parts.push(exif.shutterSpeed.trim());
  }
  if (typeof exif.iso === "number" && Number.isFinite(exif.iso)) {
    parts.push(`ISO ${Math.round(exif.iso)}`);
  }
  return parts.length > 0 ? parts.join("  ·  ") : "DarkKnight Studio";
}

export function applyExportFrameBorderToRgba(
  srcRgba: Uint8ClampedArray,
  width: number,
  height: number,
  rawBorder?: Partial<ExportBorderOptions> | null
): { rgba: Uint8ClampedArray; width: number; height: number } {
  const border = sanitizeExportBorderOptions(rawBorder);
  if (!border || border.style === "none") {
    return { rgba: srcRgba, width, height };
  }
  const padding = computeBorderPadding(width, height, border);
  const outW = width + padding.left + padding.right;
  const outH = height + padding.top + padding.bottom;
  const spec = EXPORT_BORDER_COLORS[border.style];
  const [bgR, bgG, bgB] = spec.rgb;

  const out = new Uint8ClampedArray(outW * outH * 4);
  for (let i = 0; i < out.length; i += 4) {
    out[i] = bgR;
    out[i + 1] = bgG;
    out[i + 2] = bgB;
    out[i + 3] = 255;
  }

  for (let y = 0; y < height; y++) {
    const srcStart = y * width * 4;
    const dstStart = ((y + padding.top) * outW + padding.left) * 4;
    out.set(srcRgba.subarray(srcStart, srcStart + width * 4), dstStart);
  }

  if (spec.innerStrokeRgb) {
    const [sr, sg, sb] = spec.innerStrokeRgb;
    const x0 = Math.max(0, padding.left - 1);
    const x1 = Math.min(outW - 1, padding.left + width);
    const y0 = Math.max(0, padding.top - 1);
    const y1 = Math.min(outH - 1, padding.top + height);
    const setPx = (x: number, y: number) => {
      const idx = (y * outW + x) << 2;
      out[idx] = sr;
      out[idx + 1] = sg;
      out[idx + 2] = sb;
      out[idx + 3] = 255;
    };
    for (let x = x0; x <= x1; x++) {
      setPx(x, y0);
      setPx(x, y1);
    }
    for (let y = y0; y <= y1; y++) {
      setPx(x0, y);
      setPx(x1, y);
    }
  }

  return { rgba: out, width: outW, height: outH };
}

export function applyExportFrameBorder(
  sourceCanvas: HTMLCanvasElement,
  rawBorder?: Partial<ExportBorderOptions> | null,
  exif?: Partial<ExifData> | null
): HTMLCanvasElement {
  const border = sanitizeExportBorderOptions(rawBorder);
  if (!border || border.style === "none" || typeof document === "undefined") {
    return sourceCanvas;
  }
  const w = sourceCanvas.width;
  const h = sourceCanvas.height;
  if (w <= 0 || h <= 0) return sourceCanvas;

  const padding = computeBorderPadding(w, h, border);
  const outW = w + padding.left + padding.right;
  const outH = h + padding.top + padding.bottom;
  const spec = EXPORT_BORDER_COLORS[border.style];

  const outCanvas = document.createElement("canvas");
  outCanvas.width = outW;
  outCanvas.height = outH;
  const ctx = outCanvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return sourceCanvas;

  ctx.fillStyle = spec.hex;
  ctx.fillRect(0, 0, outW, outH);
  ctx.drawImage(sourceCanvas, padding.left, padding.top, w, h);

  if (spec.innerStrokeHex) {
    ctx.save();
    ctx.strokeStyle = spec.innerStrokeHex;
    ctx.lineWidth = 1;
    ctx.strokeRect(padding.left - 0.5, padding.top - 0.5, w + 1, h + 1);
    ctx.restore();
  }

  if (border.style === "exifMat") {
    const caption = formatExifMatCaption(exif);
    const fontSize = Math.max(11, Math.min(28, Math.round(padding.bottom * 0.28)));
    ctx.save();
    ctx.fillStyle = spec.textHex ?? "#2b2b2b";
    ctx.font = `500 ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(
      caption,
      outW / 2,
      padding.top + h + padding.bottom / 2,
      Math.max(40, outW - padding.left * 2)
    );
    ctx.restore();
  }

  return outCanvas;
}
