import React, { useCallback, useEffect, useRef, useState } from "react";
import { Maximize2 } from "lucide-react";
import { SuperResPixelResult, SuperResScale, formatSuperResDimensions } from "../types/enhanceTypes";

export const SUPER_RES_CROP_W = 112;
export const SUPER_RES_CROP_H = 76;
export const SUPER_RES_CANVAS_W = 448;
export const SUPER_RES_CANVAS_H = 304;
const WORKER_CONFIRM_MAX_EDGE = 384;

export interface CropBuffer {
  rgba: Uint8ClampedArray;
  width: number;
  height: number;
}

export interface SuperResPreviewPaneProps {
  isOpen: boolean;
  scale: SuperResScale;
  splitPercent: number;
  onSplitPercentChange: (percent: number) => void;
  sourceCrop: CropBuffer;
  enhancedCrop: SuperResPixelResult | null;
  isProcessing: boolean;
}

/** Procedural darkroom calibration patch used as instant fallback before an image decodes. */
export function createFallbackCrop(w = SUPER_RES_CROP_W, h = SUPER_RES_CROP_H): CropBuffer {
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    const ny = y / h;
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) << 2;
      const nx = x / w;
      const isBuilding = ny > 0.56 && (nx < 0.34 || (nx > 0.44 && nx < 0.72) || nx > 0.8);
      const isWindow = isBuilding && x % 7 >= 2 && x % 7 <= 4 && y % 8 >= 2 && y % 8 <= 5;
      const isStar = !isBuilding && (x * 37 + y * 53) % 197 === 0;
      const [r, g, b] = isWindow
        ? [235, 192, 112]
        : isStar
          ? [248, 246, 235]
          : isBuilding
            ? [18, 20, 26]
            : [20 + Math.round(ny * 28), 28 + Math.round(ny * 36), 46 + Math.round(ny * 58)];
      rgba[idx] = r; rgba[idx + 1] = g; rgba[idx + 2] = b; rgba[idx + 3] = 255;
    }
  }
  return { rgba, width: w, height: h };
}

export function extractCenterCropFromImageData(img: ImageData): CropBuffer {
  const cw = Math.min(SUPER_RES_CROP_W, Math.max(16, img.width));
  const ch = Math.min(SUPER_RES_CROP_H, Math.max(16, img.height));
  const sx = Math.max(0, Math.floor((img.width - cw) / 2));
  const sy = Math.max(0, Math.floor((img.height - ch) / 2));
  const out = new Uint8ClampedArray(cw * ch * 4);
  for (let y = 0; y < ch; y++) {
    const srcOff = ((sy + y) * img.width + sx) * 4;
    out.set(img.data.subarray(srcOff, srcOff + cw * 4), y * cw * 4);
  }
  return { rgba: out, width: cw, height: ch };
}

function sampleImageToCrop(
  img: HTMLImageElement,
  sx: number, sy: number, sw: number, sh: number, dw: number, dh: number
): CropBuffer | null {
  const off = document.createElement("canvas");
  off.width = dw;
  off.height = dh;
  const ctx = off.getContext("2d");
  if (!ctx) return null;
  ctx.drawImage(img, sx, sy, sw, sh, 0, 0, dw, dh);
  return { rgba: ctx.getImageData(0, 0, dw, dh).data, width: dw, height: dh };
}

function makeOffscreenCanvas(rgba: Uint8ClampedArray, w: number, h: number): HTMLCanvasElement | null {
  if (typeof document === "undefined") return null;
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const ctx = c.getContext("2d");
  if (!ctx) return null;
  const imgData = ctx.createImageData(w, h);
  imgData.data.set(rgba);
  ctx.putImageData(imgData, 0, 0);
  return c;
}

function drawClippedCanvas(
  ctx: CanvasRenderingContext2D,
  off: HTMLCanvasElement | null,
  clipX: number, clipW: number, smooth: boolean
): void {
  if (!off) return;
  ctx.save();
  ctx.beginPath();
  ctx.rect(clipX, 0, clipW, SUPER_RES_CANVAS_H);
  ctx.clip();
  ctx.imageSmoothingEnabled = smooth;
  if (smooth) ctx.imageSmoothingQuality = "high";
  ctx.drawImage(off, 0, 0, SUPER_RES_CANVAS_W, SUPER_RES_CANVAS_H);
  ctx.restore();
}

/** Loads centered detail crop & bounded worker source from `previewImageData` or `previewUrl`. */
export function useSuperResPreviewSource(
  isOpen: boolean,
  previewUrl?: string | null,
  previewImageData?: ImageData | null
): {
  sourceCrop: CropBuffer;
  previewFullRef: React.MutableRefObject<CropBuffer | null>;
} {
  const [sourceCrop, setSourceCrop] = useState<CropBuffer>(() => createFallbackCrop());
  const previewFullRef = useRef<CropBuffer | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    if (previewImageData) {
      setSourceCrop(extractCenterCropFromImageData(previewImageData));
      previewFullRef.current = {
        rgba: new Uint8ClampedArray(previewImageData.data),
        width: previewImageData.width,
        height: previewImageData.height,
      };
      return;
    }
    if (!previewUrl) {
      previewFullRef.current = null;
      setSourceCrop(createFallbackCrop());
      return;
    }

    let cancelled = false;
    const img = new Image();
    img.crossOrigin = "anonymous";
    const resetFallback = () => {
      if (cancelled) return;
      previewFullRef.current = null;
      setSourceCrop(createFallbackCrop());
    };
    img.onload = () => {
      if (cancelled) return;
      try {
        const iw = img.naturalWidth || img.width;
        const ih = img.naturalHeight || img.height;
        if (iw <= 0 || ih <= 0) return;
        const cw = Math.min(SUPER_RES_CROP_W, iw);
        const ch = Math.min(SUPER_RES_CROP_H, ih);
        const crop = sampleImageToCrop(
          img, Math.max(0, Math.floor((iw - cw) / 2)), Math.max(0, Math.floor((ih - ch) / 2)),
          cw, ch, cw, ch
        );
        if (!crop) return;
        setSourceCrop(crop);

        const ratio = Math.min(1, WORKER_CONFIRM_MAX_EDGE / Math.max(iw, ih));
        const full = sampleImageToCrop(
          img, 0, 0, iw, ih, Math.max(16, Math.round(iw * ratio)), Math.max(16, Math.round(ih * ratio))
        );
        if (full) previewFullRef.current = full;
      } catch {
        resetFallback();
      }
    };
    img.onerror = resetFallback;
    img.src = previewUrl;
    return () => { cancelled = true; };
  }, [isOpen, previewUrl, previewImageData]);

  return { sourceCrop, previewFullRef };
}

export const SuperResDimensionsCard: React.FC<{
  fileName: string;
  width: number;
  height: number;
  scale: SuperResScale;
}> = ({ fileName, width, height, scale }) => (
  <div className="super-res-dims-card">
    <div className="super-res-dims-top">
      <Maximize2 size={12} className="super-res-accent-icon" />
      <span className="super-res-file-name truncate">{fileName}</span>
    </div>
    <div className="super-res-dims-readout tabular-nums" data-testid="super-res-dimensions-readout">
      {formatSuperResDimensions(width, height, scale)}
    </div>
    <div className="super-res-non-destructive-note">
      Saves a new enhanced photo — original remains untouched.
    </div>
  </div>
);

export const SuperResPreviewPane: React.FC<SuperResPreviewPaneProps> = ({
  isOpen, scale, splitPercent, onSplitPercentChange, sourceCrop, enhancedCrop, isProcessing,
}) => {
  const [isDraggingSplit, setIsDraggingSplit] = useState(false);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    if (!isOpen || !enhancedCrop) return;
    const ctx = canvasRef.current?.getContext("2d");
    if (!ctx) return;

    const origOff = makeOffscreenCanvas(sourceCrop.rgba, sourceCrop.width, sourceCrop.height);
    const enhOff = makeOffscreenCanvas(enhancedCrop.rgba, enhancedCrop.width, enhancedCrop.height);
    const splitX = Math.round((splitPercent / 100) * SUPER_RES_CANVAS_W);

    ctx.clearRect(0, 0, SUPER_RES_CANVAS_W, SUPER_RES_CANVAS_H);
    ctx.fillStyle = "#121212";
    ctx.fillRect(0, 0, SUPER_RES_CANVAS_W, SUPER_RES_CANVAS_H);
    drawClippedCanvas(ctx, origOff, 0, splitX, false);
    drawClippedCanvas(ctx, enhOff, splitX, SUPER_RES_CANVAS_W - splitX, true);

    const midY = SUPER_RES_CANVAS_H / 2;
    ctx.save();
    ctx.strokeStyle = "rgba(255, 255, 255, 0.9)";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(splitX + 0.5, 0);
    ctx.lineTo(splitX + 0.5, SUPER_RES_CANVAS_H);
    ctx.stroke();

    ctx.fillStyle = "#1c1c1c";
    ctx.strokeStyle = "#4c8bf5";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(splitX, midY, 11, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = "#e8e8e8";
    ctx.font = "600 10px Inter, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText("↔", splitX, midY + 0.5);
    ctx.restore();
  }, [isOpen, sourceCrop, enhancedCrop, splitPercent]);

  const updateSplitFromClientX = useCallback(
    (clientX: number) => {
      const rect = canvasRef.current?.getBoundingClientRect();
      if (!rect || rect.width <= 0) return;
      onSplitPercentChange(Math.round(Math.min(95, Math.max(5, ((clientX - rect.left) / rect.width) * 100))));
    },
    [onSplitPercentChange]
  );

  return (
    <div className="super-res-preview-section">
      <div className="super-res-preview-frame" data-split-percent={splitPercent} data-scale={scale}>
        <canvas
          ref={canvasRef}
          width={SUPER_RES_CANVAS_W}
          height={SUPER_RES_CANVAS_H}
          data-testid="super-res-preview-canvas"
          className={`super-res-preview-canvas ${isDraggingSplit ? "is-dragging" : ""}`}
          onPointerDown={(e) => {
            setIsDraggingSplit(true);
            e.currentTarget.setPointerCapture?.(e.pointerId);
            updateSplitFromClientX(e.clientX);
          }}
          onPointerMove={(e) => { if (isDraggingSplit) updateSplitFromClientX(e.clientX); }}
          onPointerUp={() => setIsDraggingSplit(false)}
          onPointerCancel={() => setIsDraggingSplit(false)}
        />
        <span className="super-res-loupe-tag is-left">1× ORIGINAL</span>
        <span className="super-res-loupe-tag is-right">{scale}× ENHANCED</span>
      </div>

      <div className="super-res-split-bar">
        <label htmlFor="super-res-split-range" className="super-res-split-label">Split Compare</label>
        <input
          id="super-res-split-range" type="range" data-testid="super-res-split-slider"
          min={5} max={95} step={1} value={splitPercent} disabled={isProcessing}
          className="dk-range super-res-split-range"
          onChange={(e) => onSplitPercentChange(Number(e.target.value))}
        />
        <span className="super-res-split-pct tabular-nums">{splitPercent}%</span>
      </div>
    </div>
  );
};
