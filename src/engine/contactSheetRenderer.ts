import type {
  ContactSheetGrid,
  ContactSheetOptions,
  ContactSheetPaper,
  ContactSheetTheme,
} from "../types/darkknight";
import { isJsdomEnv } from "./previewImageCache";

/** Browser Contact Sheet / Client Proof Sheet Renderer (`ARCH-072`, Spec §3.3). */

export const CONTACT_SHEET_PAPER_DPI300: Readonly<
  Record<ContactSheetPaper, Readonly<{ width: number; height: number }>>
> = Object.freeze({
  letter: Object.freeze({ width: 2550, height: 3300 }),
  a4: Object.freeze({ width: 2480, height: 3508 }),
  square: Object.freeze({ width: 2400, height: 2400 }),
  uhd4k: Object.freeze({ width: 3840, height: 2160 }),
});

export interface ContactSheetThemePalette {
  bgHex: string; bgRgb: readonly [number, number, number]; cellBgHex: string;
  borderHex: string; borderRgb: readonly [number, number, number];
  textHex: string; subtextHex: string; starHex: string;
}

export const CONTACT_SHEET_THEMES: Readonly<Record<ContactSheetTheme, ContactSheetThemePalette>> =
  Object.freeze({
    light: Object.freeze({
      bgHex: "#f6f5f2", bgRgb: [246, 245, 242] as const, cellBgHex: "#eceae4",
      borderHex: "#d4d1c9", borderRgb: [212, 209, 201] as const,
      textHex: "#1c1c1c", subtextHex: "#62605b", starHex: "#c98a1c",
    }),
    dark: Object.freeze({
      bgHex: "#181818", bgRgb: [24, 24, 24] as const, cellBgHex: "#222222",
      borderHex: "#343434", borderRgb: [52, 52, 52] as const,
      textHex: "#ebebeb", subtextHex: "#9b9b9b", starHex: "#eab308",
    }),
  });

export interface ContactSheetRgbaItem {
  photoId: string; fileName: string; rating: number; width: number; height: number;
  rgba: Uint8Array | Uint8ClampedArray;
}

export interface ContactSheetCanvasItem {
  photoId: string; fileName: string; rating: number; width: number; height: number;
  image?: HTMLImageElement | HTMLCanvasElement | ImageBitmap | null;
  rgba?: Uint8Array | Uint8ClampedArray | null;
}

export interface ContactSheetCellLayout {
  x: number; y: number; w: number; h: number; imageH: number; captionH: number;
}

export function getContactSheetGridDims(grid: ContactSheetGrid): { cols: number; rows: number } {
  if (grid === "2x2") return { cols: 2, rows: 2 };
  if (grid === "4x4") return { cols: 4, rows: 4 };
  if (grid === "5x5") return { cols: 5, rows: 5 };
  return { cols: 3, rows: 3 };
}

export function getContactSheetDimensions(
  paper: ContactSheetPaper,
  maxLongEdge = 1600
): { width: number; height: number } {
  const base = CONTACT_SHEET_PAPER_DPI300[paper] ?? CONTACT_SHEET_PAPER_DPI300.letter;
  const fullLong = Math.max(base.width, base.height);
  if (maxLongEdge <= 0 || maxLongEdge >= fullLong) return { width: base.width, height: base.height };
  const scale = maxLongEdge / fullLong;
  return { width: Math.max(64, Math.round(base.width * scale)), height: Math.max(64, Math.round(base.height * scale)) };
}

export function fitRectInBox(
  srcW: number, srcH: number, boxX: number, boxY: number, boxW: number, boxH: number
): { x: number; y: number; w: number; h: number } {
  const sw = Math.max(1, srcW), sh = Math.max(1, srcH);
  const scale = Math.min(boxW / sw, boxH / sh);
  const w = Math.max(1, Math.round(sw * scale)), h = Math.max(1, Math.round(sh * scale));
  return { x: boxX + Math.floor((boxW - w) * 0.5), y: boxY + Math.floor((boxH - h) * 0.5), w, h };
}

export function computeContactSheetLayout(
  sheetW: number, sheetH: number, grid: ContactSheetGrid, hasCaptions: boolean
): { headerH: number; margin: number; cells: ContactSheetCellLayout[] } {
  const { cols, rows } = getContactSheetGridDims(grid);
  const margin = Math.max(16, Math.round(Math.min(sheetW, sheetH) * 0.04));
  const headerH = Math.max(36, Math.round(sheetH * 0.065));
  const gap = Math.max(10, Math.round(Math.min(sheetW, sheetH) * 0.018));
  const cellW = Math.max(8, Math.floor((sheetW - margin * 2 - gap * (cols - 1)) / cols));
  const cellH = Math.max(8, Math.floor((sheetH - margin * 2 - headerH - gap * (rows - 1)) / rows));
  const captionH = hasCaptions ? Math.max(18, Math.min(34, Math.round(cellH * 0.14))) : 0;
  const imageH = Math.max(4, cellH - captionH);
  const cells: ContactSheetCellLayout[] = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      cells.push({ x: margin + c * (cellW + gap), y: margin + headerH + r * (cellH + gap), w: cellW, h: cellH, imageH, captionH });
    }
  }
  return { headerH, margin, cells };
}

export function renderContactSheetRgba(
  items: readonly ContactSheetRgbaItem[],
  options: Pick<ContactSheetOptions, "grid" | "paper" | "theme" | "showFilenames" | "showRatings">,
  maxLongEdge = 1600
): { rgba: Uint8ClampedArray; width: number; height: number; photoCount: number } {
  const { width, height } = getContactSheetDimensions(options.paper, maxLongEdge);
  const palette = CONTACT_SHEET_THEMES[options.theme === "dark" ? "dark" : "light"];
  const rgba = new Uint8ClampedArray(width * height * 4);
  const [bgR, bgG, bgB] = palette.bgRgb;
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = bgR; rgba[i + 1] = bgG; rgba[i + 2] = bgB; rgba[i + 3] = 255;
  }

  const { headerH, margin, cells } = computeContactSheetLayout(
    width, height, options.grid, Boolean(options.showFilenames || options.showRatings)
  );
  const ruleY = Math.min(height - 1, margin + headerH - Math.max(4, Math.round(headerH * 0.18)));
  const [bdR, bdG, bdB] = palette.borderRgb;
  for (let x = margin; x < width - margin; x++) {
    const off = (ruleY * width + x) << 2;
    rgba[off] = bdR; rgba[off + 1] = bdG; rgba[off + 2] = bdB;
  }

  const count = Math.min(items.length, cells.length);
  for (let i = 0; i < count; i++) {
    const item = items[i], cell = cells[i];
    const fit = fitRectInBox(item.width, item.height, cell.x, cell.y, cell.w, cell.imageH);
    const sw = Math.max(1, item.width | 0), sh = Math.max(1, item.height | 0);
    for (let dy = 0; dy < fit.h; dy++) {
      const sy = Math.min(sh - 1, Math.floor(((dy + 0.5) * sh) / fit.h));
      const dstRow = (fit.y + dy) * width, srcRow = sy * sw;
      for (let dx = 0; dx < fit.w; dx++) {
        const sx = Math.min(sw - 1, Math.floor(((dx + 0.5) * sw) / fit.w));
        const sOff = (srcRow + sx) << 2, dOff = (dstRow + fit.x + dx) << 2;
        if (sOff + 2 < item.rgba.length && dOff + 3 < rgba.length) {
          rgba[dOff] = item.rgba[sOff]; rgba[dOff + 1] = item.rgba[sOff + 1];
          rgba[dOff + 2] = item.rgba[sOff + 2]; rgba[dOff + 3] = 255;
        }
      }
    }
  }
  return { rgba, width, height, photoCount: count };
}

export function renderContactSheetCanvas(
  items: readonly ContactSheetCanvasItem[],
  options: Pick<ContactSheetOptions, "grid" | "paper" | "theme" | "title" | "showFilenames" | "showRatings">,
  maxLongEdge = 1600
): { canvas: HTMLCanvasElement; width: number; height: number; photoCount: number } {
  const { width, height } = getContactSheetDimensions(options.paper, maxLongEdge);
  const canvas = document.createElement("canvas");
  canvas.width = width; canvas.height = height;
  const ctx = isJsdomEnv() ? null : canvas.getContext("2d");
  const { cols, rows } = getContactSheetGridDims(options.grid);
  const photoCount = Math.min(items.length, cols * rows);
  if (!ctx) return { canvas, width, height, photoCount };

  const palette = CONTACT_SHEET_THEMES[options.theme === "dark" ? "dark" : "light"];
  const hasCaptions = Boolean(options.showFilenames || options.showRatings);
  const { headerH, margin, cells } = computeContactSheetLayout(width, height, options.grid, hasCaptions);
  ctx.fillStyle = palette.bgHex;
  ctx.fillRect(0, 0, width, height);

  const titleSize = Math.max(16, Math.round(headerH * 0.38));
  ctx.fillStyle = palette.textHex;
  ctx.font = `600 ${titleSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
  ctx.textBaseline = "middle";
  ctx.fillText((options.title ?? "").trim() || "DarkKnight Contact Sheet", margin, margin + headerH * 0.42);
  ctx.fillStyle = palette.subtextHex;
  ctx.font = `400 ${Math.max(11, Math.round(titleSize * 0.58))}px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
  ctx.textAlign = "right";
  ctx.fillText(`${photoCount} photo${photoCount === 1 ? "" : "s"} • ${options.grid.toUpperCase()}`, width - margin, margin + headerH * 0.42);
  ctx.textAlign = "left";

  ctx.strokeStyle = palette.borderHex;
  ctx.lineWidth = Math.max(1, Math.round(width / 1200));
  ctx.beginPath();
  ctx.moveTo(margin, margin + headerH * 0.82);
  ctx.lineTo(width - margin, margin + headerH * 0.82);
  ctx.stroke();

  const capFontPx = Math.max(10, Math.min(16, Math.round(width / 96)));
  const fontStack = '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  for (let i = 0; i < photoCount; i++) {
    const item = items[i], cell = cells[i];
    ctx.fillStyle = palette.cellBgHex;
    ctx.fillRect(cell.x, cell.y, cell.w, cell.imageH);
    const fit = fitRectInBox(item.width, item.height, cell.x, cell.y, cell.w, cell.imageH);
    if (item.image) {
      ctx.drawImage(item.image, fit.x, fit.y, fit.w, fit.h);
    } else if (item.rgba && item.width > 0 && item.height > 0) {
      const tmp = document.createElement("canvas");
      tmp.width = item.width; tmp.height = item.height;
      const tctx = tmp.getContext("2d");
      if (tctx) {
        const imgData = tctx.createImageData(item.width, item.height);
        imgData.data.set(item.rgba.subarray(0, imgData.data.length));
        tctx.putImageData(imgData, 0, 0);
        ctx.drawImage(tmp, fit.x, fit.y, fit.w, fit.h);
      }
    }
    ctx.strokeStyle = palette.borderHex;
    ctx.strokeRect(fit.x + 0.5, fit.y + 0.5, Math.max(1, fit.w - 1), Math.max(1, fit.h - 1));
    if (hasCaptions) {
      const capY = cell.y + cell.imageH + cell.captionH * 0.55;
      if (options.showFilenames) {
        ctx.fillStyle = palette.textHex;
        ctx.font = `400 ${capFontPx}px ${fontStack}`;
        ctx.fillText(item.fileName.slice(0, 32), cell.x, capY, cell.w * 0.72);
      }
      if (options.showRatings && item.rating > 0) {
        ctx.fillStyle = palette.starHex;
        ctx.font = `600 ${capFontPx}px ${fontStack}`;
        ctx.textAlign = "right";
        ctx.fillText("★".repeat(Math.max(0, Math.min(5, Math.round(item.rating)))), cell.x + cell.w, capY);
        ctx.textAlign = "left";
      }
    }
  }
  return { canvas, width, height, photoCount };
}

export async function exportContactSheetCanvasToBlob(
  canvas: HTMLCanvasElement,
  format: "jpeg" | "png" = "jpeg",
  quality = 92
): Promise<Blob> {
  const mime = format === "png" ? "image/png" : "image/jpeg";
  const q = format === "png" ? undefined : Math.min(1, Math.max(0.1, quality / 100));
  if (!isJsdomEnv() && typeof canvas.toBlob === "function") {
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob((b) => resolve(b), mime, q));
    if (blob) return blob;
  }
  return new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], { type: mime });
}
