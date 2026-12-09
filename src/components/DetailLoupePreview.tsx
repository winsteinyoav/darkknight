import React, { useCallback, useEffect, useRef, useState } from "react";
import { Crosshair, SplitSquareHorizontal } from "lucide-react";
import type { DetailLoupeZoom, EditSettings } from "../types/darkknight";
import { renderDetailLoupeCrop } from "../engine/nightDenoise";
import { computePhysicalCanvasSize, getEffectiveDpr } from "../engine/hidpi";
import { acquireUint8ClampedScratch } from "../engine/scratchBufferPool";

export interface DetailLoupePreviewProps {
  photoId: string | null;
  previewUrl: string | null;
  edits: EditSettings;
  center?: { x: number; y: number };
  onCenterChange?: (next: { x: number; y: number }) => void;
  disabled?: boolean;
}

const LOUPE_W = 220;
const LOUPE_H = 130;
const FALLBACK_W = 640;
const FALLBACK_H = 400;
const DEFAULT_CENTER = { x: 0.5, y: 0.5 };
const MAX_IMAGE_CACHE = 8;
const LOUPE_ZOOM_LEVELS: readonly DetailLoupeZoom[] = [1, 2, 4];

/**
 * Crisp nearest-neighbor RGBA pixel scaler so 2:1 and 4:1 Detail Loupe views
 * show exact individual sensor pixels and star PSFs with zero bilinear blur.
 */
export function nearestNeighborScaleRgba(
  src: Uint8ClampedArray,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
  dst?: Uint8ClampedArray
): Uint8ClampedArray {
  if (srcW === dstW && srcH === dstH) return src;
  const outLen = dstW * dstH * 4;
  const out =
    dst && dst.length >= outLen
      ? dst.length === outLen
        ? dst
        : dst.subarray(0, outLen)
      : new Uint8ClampedArray(outLen);
  for (let dy = 0; dy < dstH; dy++) {
    const sy = Math.min(srcH - 1, Math.floor((dy * srcH) / dstH));
    const srcRow = sy * srcW;
    const dstRow = dy * dstW;
    for (let dx = 0; dx < dstW; dx++) {
      const sx = Math.min(srcW - 1, Math.floor((dx * srcW) / dstW));
      const si = (srcRow + sx) << 2;
      const di = (dstRow + dx) << 2;
      out[di] = src[si];
      out[di + 1] = src[si + 1];
      out[di + 2] = src[si + 2];
      out[di + 3] = src[si + 3];
    }
  }
  return out;
}

const imageCache = new Map<string, HTMLImageElement>();
let cachedFallbackRgba: Uint8ClampedArray | null = null;
let scratchCanvas: HTMLCanvasElement | null = null;
let scratchCtx: CanvasRenderingContext2D | null = null;

const clampCoord = (v: number): number =>
  !Number.isFinite(v) ? 0.5 : v < 0.05 ? 0.05 : v > 0.95 ? 0.95 : v;
const clampCenter = (c: { x: number; y: number }) => ({
  x: clampCoord(c.x),
  y: clampCoord(c.y),
});

function getCacheKey(url: string): string {
  if (url.length <= 128) return url;
  const mid = url.length >> 1;
  return `${url.length}:${url.slice(0, 48)}:${url.slice(mid, mid + 32)}:${url.slice(-48)}`;
}

function getFallbackCalibrationBuffer(): Uint8ClampedArray {
  if (cachedFallbackRgba) return cachedFallbackRgba;
  const buf = new Uint8ClampedArray(FALLBACK_W * FALLBACK_H * 4);
  const stars = [[120, 68], [186, 92], [228, 76], [274, 108], [318, 64], [154, 128], [248, 122]];
  for (let y = 0; y < FALLBACK_H; y++) {
    const skyGrad = y / FALLBACK_H, isRoof = y >= 158;
    for (let x = 0; x < FALLBACK_W; x++) {
      const blotch = Math.sin(x * 0.24 + y * 0.17) * Math.cos(x * 0.13 - y * 0.21);
      const h1 = Math.sin(x * 12.9898 + y * 78.233) * 43758.5453;
      const nL = ((h1 - Math.floor(h1)) * 2.0 - 1.0) * 18.0;
      const r = (isRoof ? 124 : 20 + skyGrad * 20) + nL + blotch * 14.0;
      const g = (isRoof ? 130 : 25 + skyGrad * 24) + nL - blotch * 12.0;
      const b = (isRoof ? 140 : 38 + skyGrad * 30) + nL + blotch * 16.0;
      const i4 = (y * FALLBACK_W + x) << 2;
      buf[i4] = Math.max(0, Math.min(255, Math.round(r)));
      buf[i4 + 1] = Math.max(0, Math.min(255, Math.round(g)));
      buf[i4 + 2] = Math.max(0, Math.min(255, Math.round(b)));
      buf[i4 + 3] = 255;
    }
  }
  for (const [sx, sy] of stars) {
    for (let dy = 0; dy < 2; dy++) {
      for (let dx = 0; dx < 2; dx++) {
        const i4 = ((sy + dy) * FALLBACK_W + (sx + dx)) << 2;
        buf[i4] = 242; buf[i4 + 1] = 238; buf[i4 + 2] = 228; buf[i4 + 3] = 255;
      }
    }
  }
  cachedFallbackRgba = buf;
  return buf;
}

function extractFallbackCrop(
  cx: number,
  cy: number,
  outW: number,
  outH: number
): Uint8ClampedArray {
  const src = getFallbackCalibrationBuffer();
  const out = acquireUint8ClampedScratch("detailLoupe.fallbackCrop", outW * outH * 4);
  const copyW = Math.min(outW, FALLBACK_W);
  const copyH = Math.min(outH, FALLBACK_H);
  const startX = Math.max(0, Math.min(FALLBACK_W - copyW, Math.round(cx * FALLBACK_W - copyW / 2)));
  const startY = Math.max(0, Math.min(FALLBACK_H - copyH, Math.round(cy * FALLBACK_H - copyH / 2)));
  for (let y = 0; y < copyH; y++) {
    const srcOff = ((startY + y) * FALLBACK_W + startX) << 2;
    out.set(src.subarray(srcOff, srcOff + (copyW << 2)), (y * outW) << 2);
  }
  return out;
}

function extractImageCrop1to1(
  img: HTMLImageElement,
  cx: number,
  cy: number,
  outW: number,
  outH: number
): Uint8ClampedArray | null {
  try {
    const natW = img.naturalWidth, natH = img.naturalHeight;
    if (natW <= 0 || natH <= 0 || typeof document === "undefined") return null;
    if (!scratchCanvas) {
      scratchCanvas = document.createElement("canvas");
      scratchCtx = scratchCanvas.getContext("2d", { willReadFrequently: true });
    }
    if (!scratchCtx) return null;
    if (scratchCanvas.width !== outW || scratchCanvas.height !== outH) {
      scratchCanvas.width = outW;
      scratchCanvas.height = outH;
    }
    scratchCtx.imageSmoothingEnabled = false;
    scratchCtx.fillStyle = "#111111";
    scratchCtx.fillRect(0, 0, outW, outH);
    const srcW = Math.min(outW, natW), srcH = Math.min(outH, natH);
    const sx = Math.max(0, Math.min(natW - srcW, Math.round(cx * natW - srcW / 2)));
    const sy = Math.max(0, Math.min(natH - srcH, Math.round(cy * natH - srcH / 2)));
    scratchCtx.drawImage(img, sx, sy, srcW, srcH, (outW - srcW) >> 1, (outH - srcH) >> 1, srcW, srcH);
    return scratchCtx.getImageData(0, 0, outW, outH).data;
  } catch {
    return null;
  }
}

export const DetailLoupePreview: React.FC<DetailLoupePreviewProps> = ({
  photoId,
  previewUrl,
  edits,
  center,
  onCenterChange,
  disabled = false,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const imageDataRef = useRef<ImageData | null>(null);
  const [zoom, setZoom] = useState<DetailLoupeZoom>(1);
  const [showBefore, setShowBefore] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const [loadedImg, setLoadedImg] = useState<HTMLImageElement | null>(null);
  const [localCenter, setLocalCenter] = useState(() => clampCenter(center ?? DEFAULT_CENTER));
  const dragRef = useRef<{
    pointerId: number; startX: number; startY: number; cx: number; cy: number;
  } | null>(null);

  useEffect(() => {
    if (center) setLocalCenter(clampCenter(center));
  }, [center?.x, center?.y]);

  const activeCenter = onCenterChange && center ? clampCenter(center) : localCenter;

  const commitCenter = useCallback(
    (next: { x: number; y: number }) => {
      const clamped = clampCenter(next);
      setLocalCenter(clamped);
      onCenterChange?.(clamped);
    },
    [onCenterChange]
  );

  useEffect(() => {
    if (!previewUrl) { setLoadedImg(null); return; }
    const key = getCacheKey(previewUrl);
    const cached = imageCache.get(key);
    if (cached && cached.complete && cached.naturalWidth > 0) { setLoadedImg(cached); return; }

    let cancelled = false;
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      if (cancelled) return;
      if (imageCache.size >= MAX_IMAGE_CACHE) {
        const oldest = imageCache.keys().next().value;
        if (oldest !== undefined) imageCache.delete(oldest);
      }
      imageCache.set(key, img);
      setLoadedImg(img);
    };
    img.onerror = () => { if (!cancelled) setLoadedImg(null); };
    img.src = previewUrl;
    return () => { cancelled = true; };
  }, [previewUrl]);

  const dpr = getEffectiveDpr();
  const { width: backingW, height: backingH } = computePhysicalCanvasSize(
    LOUPE_W,
    LOUPE_H,
    dpr
  );

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    if (canvas.width !== backingW || canvas.height !== backingH) {
      canvas.width = backingW;
      canvas.height = backingH;
    }
    ctx.imageSmoothingEnabled = false;
    const sampleW = Math.max(1, Math.round(backingW / zoom));
    const sampleH = Math.max(1, Math.round(backingH / zoom));
    const imageCrop = loadedImg
      ? extractImageCrop1to1(loadedImg, activeCenter.x, activeCenter.y, sampleW, sampleH)
      : null;
    const rawCrop =
      imageCrop ?? extractFallbackCrop(activeCenter.x, activeCenter.y, sampleW, sampleH);
    const fullImageWidth =
      imageCrop && loadedImg && loadedImg.naturalWidth > 0 ? loadedImg.naturalWidth : FALLBACK_W;
    const fullImageHeight =
      imageCrop && loadedImg && loadedImg.naturalHeight > 0 ? loadedImg.naturalHeight : FALLBACK_H;
    const processed = renderDetailLoupeCrop(rawCrop, sampleW, sampleH, edits, {
      showBefore,
      usePooledOutput: true,
      fullImageWidth,
      fullImageHeight,
    });
    const displayPixels =
      zoom === 1
        ? processed
        : nearestNeighborScaleRgba(
            processed,
            sampleW,
            sampleH,
            backingW,
            backingH,
            acquireUint8ClampedScratch("detailLoupe.scaled", backingW * backingH * 4)
          );
    let imageData = imageDataRef.current;
    if (!imageData || imageData.width !== backingW || imageData.height !== backingH) {
      imageData = ctx.createImageData(backingW, backingH);
      imageDataRef.current = imageData;
    }
    imageData.data.set(displayPixels);
    ctx.putImageData(imageData, 0, 0);
  }, [
    photoId, loadedImg, activeCenter.x, activeCenter.y, showBefore, zoom,
    backingW, backingH,
    edits.processVersion,
    edits.nrLuminance, edits.nrColor, edits.nrDetail, edits.nrSmoothness,
    edits.nrNightMode, edits.sharpness, edits.grainAmount, edits.grainSize,
  ]);

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (disabled) return;
    e.preventDefault();
    dragRef.current = {
      pointerId: e.pointerId, startX: e.clientX, startY: e.clientY,
      cx: activeCenter.x, cy: activeCenter.y,
    };
    setIsDragging(true);
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* headless */ }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const drag = dragRef.current;
    if (!drag || disabled) return;
    commitCenter({
      x: drag.cx - (e.clientX - drag.startX) / (LOUPE_W * zoom),
      y: drag.cy - (e.clientY - drag.startY) / (LOUPE_H * zoom),
    });
  };

  const finishDrag = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    dragRef.current = null;
    setIsDragging(false);
    try {
      if (e.currentTarget.hasPointerCapture(drag.pointerId)) {
        e.currentTarget.releasePointerCapture(drag.pointerId);
      }
    } catch { /* headless */ }
  };

  const isCentered =
    Math.abs(activeCenter.x - 0.5) < 0.002 && Math.abs(activeCenter.y - 0.5) < 0.002;

  return (
    <div
      className={`detail-loupe-container ${disabled ? "is-disabled" : ""}`}
      data-testid="detail-loupe-container"
    >
      <div className="detail-loupe-header">
        <span className="detail-loupe-title">{zoom}:1 Detail Preview</span>
        <div className="detail-loupe-actions">
          <div
            className="detail-loupe-zoom-group"
            role="group"
            aria-label="Detail Loupe Magnification"
          >
            {LOUPE_ZOOM_LEVELS.map((z) => (
              <button
                key={z}
                type="button"
                data-testid={`btn-loupe-zoom-${z}x`}
                className={`detail-loupe-zoom-btn tabular-nums ${
                  zoom === z ? "is-active" : ""
                }`}
                aria-pressed={zoom === z}
                disabled={disabled}
                onClick={() => setZoom(z)}
                title={`Inspect at ${z}:1 crisp pixel magnification`}
              >
                {z}:1
              </button>
            ))}
          </div>
          <button
            type="button"
            data-testid="btn-loupe-before-after"
            className={`detail-loupe-btn ${showBefore ? "is-active" : ""}`}
            aria-pressed={showBefore}
            disabled={disabled}
            onClick={() => setShowBefore((v) => !v)}
            title={`Toggle unmodified Before vs live After ${zoom}:1 preview`}
          >
            <SplitSquareHorizontal size={11} />
            <span>Before / After</span>
          </button>
          <button
            type="button"
            data-testid="btn-loupe-reset-center"
            className={`detail-loupe-icon-btn ${isCentered ? "is-centered" : ""}`}
            disabled={disabled}
            onClick={() => !disabled && commitCenter(DEFAULT_CENTER)}
            title={`Recenter ${zoom}:1 preview to photo center (50%, 50%)`}
            aria-label="Reset 1:1 Loupe Center"
          >
            <Crosshair size={11} />
          </button>
        </div>
      </div>

      <div className={`detail-loupe-viewport ${isDragging ? "is-dragging" : ""}`}>
        <canvas
          ref={canvasRef}
          width={backingW}
          height={backingH}
          className="detail-loupe-canvas"
          data-testid="detail-loupe-canvas"
          data-dpr={String(dpr)}
          data-loupe-zoom={String(zoom)}
          data-loupe-x={activeCenter.x.toFixed(3)}
          data-loupe-y={activeCenter.y.toFixed(3)}
          data-loupe-before={showBefore ? "true" : "false"}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={finishDrag}
          onPointerCancel={finishDrag}
        />
        <span className="detail-loupe-badge detail-loupe-badge-zoom tabular-nums" aria-hidden="true">
          {zoom}:1
        </span>
        {showBefore && (
          <span className="detail-loupe-badge detail-loupe-badge-before" aria-hidden="true">BEFORE</span>
        )}
        {isDragging && <span className="detail-loupe-reticle" aria-hidden="true" />}
      </div>

      <div className="detail-loupe-footer">
        <span className="detail-loupe-hint">Drag to inspect {zoom}:1 pixels</span>
        <span className="detail-loupe-coords tabular-nums">
          {Math.round(activeCenter.x * 100)}%, {Math.round(activeCenter.y * 100)}%
        </span>
      </div>
    </div>
  );
};
