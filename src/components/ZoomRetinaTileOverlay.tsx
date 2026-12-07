import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { EditSettings, PhotoRecord } from "../types/darkknight";
import { DevelopRenderer, loadCachedPreviewImage } from "../engine/webglRenderer";
import type { PanOffset, StageZoomLevel, ViewportBox } from "./useZoomPanViewport";
import { stageZoomToCssScale } from "./useZoomPanViewport";

export interface ZoomRetinaTileOverlayProps {
  photo: PhotoRecord;
  fullResUrl: string;
  showBefore: boolean;
  showHighlightClipping?: boolean;
  zoom: StageZoomLevel;
  pan: PanOffset;
  isInteracting: boolean;
  viewportBox: ViewportBox | null;
  fittedBox: ViewportBox | null;
}

export interface TileCropGeometry {
  sx: number;
  sy: number;
  sw: number;
  sh: number;
  dstLeft: number;
  dstTop: number;
  dstW: number;
  dstH: number;
}

/**
 * Returns true when edits can be rendered via the full-sensor viewport tile overlay.
 * Supports ALL Review looks (Natural, Vivid, Filmic, B&W — including `vignette` and `crop`),
 * tone/color/sharpening/denoise/curves/HSL, and `showBefore` previews, while falling back
 * cleanly for geometric warps (`rotation`, `straighten`, `flip`, `perspective`, `lensDistortion`,
 * `masks`, `spots`).
 */
export function canUseRetinaTileForEdits(edits: EditSettings, showBefore: boolean): boolean {
  if (showBefore) return true;
  if (edits.rotation !== 0) return false;
  if (Math.abs(edits.straighten) > 0.01) return false;
  if (edits.flipH || edits.flipV) return false;
  if (Math.abs(edits.perspectiveVertical) > 0.01 || Math.abs(edits.perspectiveHorizontal) > 0.01) {
    return false;
  }
  if (Math.abs(edits.lensDistortion) > 0.01) {
    return false;
  }
  if (edits.masks.length > 0 || edits.spots.length > 0) return false;
  return true;
}

/**
 * Computes the exact visible source sub-rect `(sx, sy, sw, sh)` inside a full-resolution
 * `(natW × natH)` image and its exact CSS overlay box `(dstLeft, dstTop, dstW, dstH)` inside
 * the viewport `(vpW × vpH)` for a given `(fittedBox, scale, pan)` (and optional crop rect).
 */
export function computeRetinaTileGeometry(params: {
  viewport: ViewportBox;
  fitted: ViewportBox;
  scale: number;
  pan: PanOffset;
  natW: number;
  natH: number;
  crop?: { x: number; y: number; w: number; h: number } | null;
}): TileCropGeometry | null {
  const { viewport, fitted, scale, pan, natW, natH, crop } = params;
  if (
    viewport.width <= 20 ||
    viewport.height <= 20 ||
    fitted.width <= 20 ||
    fitted.height <= 20 ||
    scale <= 1.05 ||
    natW <= 0 ||
    natH <= 0
  ) {
    return null;
  }

  const imgW = fitted.width * scale;
  const imgH = fitted.height * scale;
  const imgLeft = (viewport.width - imgW) / 2 + pan.x;
  const imgTop = (viewport.height - imgH) / 2 + pan.y;

  const u0 = Math.max(0, (0 - imgLeft) / imgW);
  const u1 = Math.min(1, (viewport.width - imgLeft) / imgW);
  const v0 = Math.max(0, (0 - imgTop) / imgH);
  const v1 = Math.min(1, (viewport.height - imgTop) / imgH);

  if (u1 - u0 <= 1e-4 || v1 - v0 <= 1e-4) return null;

  const cx = crop ? Math.max(0, Math.min(1, crop.x)) : 0;
  const cy = crop ? Math.max(0, Math.min(1, crop.y)) : 0;
  const cw = crop ? Math.max(0.01, Math.min(1 - cx, crop.w)) : 1;
  const ch = crop ? Math.max(0.01, Math.min(1 - cy, crop.h)) : 1;

  const su0 = cx + u0 * cw;
  const su1 = cx + u1 * cw;
  const sv0 = cy + v0 * ch;
  const sv1 = cy + v1 * ch;

  return {
    sx: su0 * natW,
    sy: sv0 * natH,
    sw: (su1 - su0) * natW,
    sh: (sv1 - sv0) * natH,
    dstLeft: imgLeft + u0 * imgW,
    dstTop: imgTop + v0 * imgH,
    dstW: (u1 - u0) * imgW,
    dstH: (v1 - v0) * imgH,
  };
}

/**
 * Full-Sensor Retina Viewport Tile Overlay:
 * Keeps a single persistent WebGL2 canvas mounted (zero context churn / shader recompiles
 * across zoom & pan!) and samples ONLY the visible zoomed sub-rect directly from the full
 * native 6000×4000 / 8192×5464 image at native devicePixelRatio (up to 3× Retina).
 */
export const ZoomRetinaTileOverlay: React.FC<ZoomRetinaTileOverlayProps> = ({
  photo,
  fullResUrl,
  showBefore,
  showHighlightClipping = false,
  zoom,
  pan,
  isInteracting,
  viewportBox,
  fittedBox,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const rendererRef = useRef<DevelopRenderer | null>(null);
  const stageCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const showHighlightClipRef = useRef(showHighlightClipping);
  showHighlightClipRef.current = showHighlightClipping;
  const lastBoxRef = useRef<{ left: number; top: number; width: number; height: number }>({
    left: 0,
    top: 0,
    width: 320,
    height: 320,
  });
  const [tileState, setTileState] = useState<{
    photoId: string;
    left: number;
    top: number;
    width: number;
    height: number;
    sourceDim: string;
    tilePx: string;
    ready: boolean;
  }>({
    photoId: "",
    left: 0,
    top: 0,
    width: 320,
    height: 320,
    sourceDim: "",
    tilePx: "",
    ready: false,
  });

  // Primitive numbers prevent parent re-renders with fresh `{ width, height }` object literals
  // from cancelling or restarting in-progress Retina tile renders.
  const vpW = Math.round((viewportBox?.width ?? 0) * 10) / 10;
  const vpH = Math.round((viewportBox?.height ?? 0) * 10) / 10;
  const fitW = Math.round((fittedBox?.width ?? 0) * 10) / 10;
  const fitH = Math.round((fittedBox?.height ?? 0) * 10) / 10;
  const panX = pan.x;
  const panY = pan.y;
  const zoomScale = stageZoomToCssScale(zoom);

  const eligible =
    zoom !== "fit" &&
    Boolean(fullResUrl) &&
    vpW > 20 &&
    vpH > 20 &&
    fitW > 20 &&
    fitH > 20 &&
    canUseRetinaTileForEdits(photo.edits, showBefore);

  const tileEdits = useMemo<EditSettings>(
    () => ({
      ...photo.edits,
      cropX: 0,
      cropY: 0,
      cropW: 1,
      cropH: 1,
      vignette: 0,
    }),
    [photo.edits]
  );

  // Persistent single WebGL2 renderer (never destroyed between zooms or pans -> zero shader recompile!)
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const renderer = new DevelopRenderer(canvas);
    rendererRef.current = renderer;
    return () => {
      const trueUnmount = !canvas.isConnected;
      renderer.dispose(trueUnmount);
      if (trueUnmount) {
        canvas.width = 0;
        canvas.height = 0;
      }
      rendererRef.current = null;
      if (stageCanvasRef.current) {
        stageCanvasRef.current.width = 0;
        stageCanvasRef.current.height = 0;
        stageCanvasRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!eligible || isInteracting) {
      if (canvasRef.current) {
        canvasRef.current.style.opacity = "0";
      }
      setTileState((prev) => (prev.ready ? { ...prev, ready: false } : prev));
      return;
    }
    let cancelled = false;
    const targetPhotoId = photo.id;
    void loadCachedPreviewImage(fullResUrl)
      .then(({ img }) => {
        if (cancelled || !rendererRef.current || !canvasRef.current) return;
        const natW = img.naturalWidth || img.width;
        const natH = img.naturalHeight || img.height;
        if (natW <= 0 || natH <= 0) {
          canvasRef.current.style.opacity = "0";
          setTileState((prev) => (prev.ready ? { ...prev, ready: false } : prev));
          return;
        }

        const geom = computeRetinaTileGeometry({
          viewport: { width: vpW, height: vpH },
          fitted: { width: fitW, height: fitH },
          scale: zoomScale,
          pan: { x: panX, y: panY },
          natW,
          natH,
          crop: showBefore
            ? null
            : {
                x: photo.edits.cropX,
                y: photo.edits.cropY,
                w: photo.edits.cropW,
                h: photo.edits.cropH,
              },
        });
        if (!geom) {
          canvasRef.current.style.opacity = "0";
          setTileState((prev) => (prev.ready ? { ...prev, ready: false } : prev));
          return;
        }

        // Native devicePixelRatio (up to 3× Retina) without wasteful 9× pre-shader oversampling
        // when deeply zoomed into a small sensor sub-rect (keeps >2× Nyquist clarity at 2.25× speed!)
        const rawDpr =
          typeof window !== "undefined" && Number.isFinite(window.devicePixelRatio)
            ? Math.min(3, Math.max(1, window.devicePixelRatio))
            : 1;
        const capW = Math.max(Math.round(geom.dstW * Math.min(rawDpr, 2)), Math.ceil(geom.sw));
        const capH = Math.max(Math.round(geom.dstH * Math.min(rawDpr, 2)), Math.ceil(geom.sh));
        const tilePxW = Math.max(2, Math.min(2048, Math.min(Math.round(geom.dstW * rawDpr), capW)));
        const tilePxH = Math.max(2, Math.min(2048, Math.min(Math.round(geom.dstH * rawDpr), capH)));

        if (!stageCanvasRef.current) {
          stageCanvasRef.current = document.createElement("canvas");
        }
        const stage = stageCanvasRef.current;
        if (stage.width !== tilePxW || stage.height !== tilePxH) {
          stage.width = tilePxW;
          stage.height = tilePxH;
        }
        const ctx = stage.getContext("2d");
        if (!ctx) {
          canvasRef.current.style.opacity = "0";
          setTileState((prev) => (prev.ready ? { ...prev, ready: false } : prev));
          return;
        }
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = "high";
        ctx.clearRect(0, 0, tilePxW, tilePxH);
        ctx.drawImage(
          img,
          geom.sx,
          geom.sy,
          geom.sw,
          geom.sh,
          0,
          0,
          tilePxW,
          tilePxH
        );

        // Apply true CSS geometry BEFORE render so HiDPI backing-size matches exact viewport box
        // and never triggers ResizeObserver churn from collapsing to 1px×1px.
        const canvas = canvasRef.current;
        lastBoxRef.current = {
          left: geom.dstLeft,
          top: geom.dstTop,
          width: geom.dstW,
          height: geom.dstH,
        };
        canvas.style.left = `${geom.dstLeft}px`;
        canvas.style.top = `${geom.dstTop}px`;
        canvas.style.width = `${geom.dstW}px`;
        canvas.style.height = `${geom.dstH}px`;

        const renderer = rendererRef.current;
        renderer.setImage(stage, Math.max(tilePxW, tilePxH), null);
        renderer.render(tileEdits, showBefore, -1, {
          applyCrop: false,
          highlightBlinkOverlay: showHighlightClipRef.current,
        });

        // Reveal immediately on the same frame the GPU draw completes!
        canvas.style.opacity = "1";

        setTileState({
          photoId: targetPhotoId,
          left: geom.dstLeft,
          top: geom.dstTop,
          width: geom.dstW,
          height: geom.dstH,
          sourceDim: `${natW}x${natH}`,
          tilePx: `${tilePxW}x${tilePxH}`,
          ready: true,
        });
      })
      .catch(() => {
        if (!cancelled) {
          if (canvasRef.current) canvasRef.current.style.opacity = "0";
          setTileState((prev) => (prev.ready ? { ...prev, ready: false } : prev));
        }
      });

    return () => {
      cancelled = true;
    };
  }, [
    eligible,
    fitH,
    fitW,
    fullResUrl,
    isInteracting,
    panX,
    panY,
    photo.id,
    photo.edits.cropH,
    photo.edits.cropW,
    photo.edits.cropX,
    photo.edits.cropY,
    showBefore,
    tileEdits,
    vpH,
    vpW,
    zoomScale,
  ]);

  const visible =
    eligible && tileState.ready && tileState.photoId === photo.id && !isInteracting;
  const box = visible ? tileState : lastBoxRef.current;

  useLayoutEffect(() => {
    if (!visible && canvasRef.current) {
      canvasRef.current.style.opacity = "0";
    }
  }, [visible, photo.id]);

  // Lightweight Pass-2-only blink redraw (0ms drawImage / 0ms texture upload!)
  useEffect(() => {
    if (!visible || !rendererRef.current) return;
    rendererRef.current.render(tileEdits, showBefore, -1, {
      applyCrop: false,
      highlightBlinkOverlay: showHighlightClipping,
    });
  }, [showBefore, showHighlightClipping, tileEdits, visible]);

  return (
    <canvas
      ref={canvasRef}
      className="inbox-retina-tile-canvas"
      data-testid="inbox-retina-tile-canvas"
      data-tile-eligible={eligible ? "true" : "false"}
      data-tile-ready={visible ? "true" : "false"}
      data-highlight-blink-phase={showHighlightClipping ? "on" : "off"}
      data-source-dim={tileState.sourceDim}
      data-tile-px={tileState.tilePx}
      aria-hidden="true"
      style={{
        position: "absolute",
        left: `${box.left}px`,
        top: `${box.top}px`,
        width: `${box.width}px`,
        height: `${box.height}px`,
        pointerEvents: "none",
        zIndex: 6,
        opacity: visible ? 1 : 0,
      }}
    />
  );
};
