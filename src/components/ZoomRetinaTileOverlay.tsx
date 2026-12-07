import React, { useEffect, useRef, useState } from "react";
import type { EditSettings, PhotoRecord } from "../types/darkknight";
import { DevelopRenderer, loadCachedPreviewImage } from "../engine/webglRenderer";
import type { PanOffset, StageZoomLevel, ViewportBox } from "./useZoomPanViewport";
import { stageZoomToCssScale } from "./useZoomPanViewport";

export interface ZoomRetinaTileOverlayProps {
  photo: PhotoRecord;
  fullResUrl: string;
  showBefore: boolean;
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
 * Returns true when edits are pure global tone/color/sharpening/curves/HSL/B&W (no geometry
 * warps, crop, vignette, masks, or healing spots) so a viewport-cropped tile renders identically
 * to the full-frame shader while displaying 100% of the native 24MP–48MP sensor pixels!
 */
export function canUseRetinaTileForEdits(edits: EditSettings, showBefore: boolean): boolean {
  if (showBefore) return true;
  if (edits.rotation !== 0) return false;
  if (Math.abs(edits.straighten) > 0.01) return false;
  if (edits.flipH || edits.flipV) return false;
  if (edits.cropX > 0.001 || edits.cropY > 0.001 || edits.cropW < 0.999 || edits.cropH < 0.999) {
    return false;
  }
  if (Math.abs(edits.perspectiveVertical) > 0.01 || Math.abs(edits.perspectiveHorizontal) > 0.01) {
    return false;
  }
  if (Math.abs(edits.lensDistortion) > 0.01 || Math.abs(edits.vignette) > 0.01) {
    return false;
  }
  if (edits.masks.length > 0 || edits.spots.length > 0) return false;
  return true;
}

/**
 * Computes the exact visible source sub-rect `(sx, sy, sw, sh)` inside a full-resolution
 * `(natW × natH)` image and its exact CSS overlay box `(dstLeft, dstTop, dstW, dstH)` inside
 * the viewport `(vpW × vpH)` for a given `(fittedBox, scale, pan)`.
 */
export function computeRetinaTileGeometry(params: {
  viewport: ViewportBox;
  fitted: ViewportBox;
  scale: number;
  pan: PanOffset;
  natW: number;
  natH: number;
}): TileCropGeometry | null {
  const { viewport, fitted, scale, pan, natW, natH } = params;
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

  return {
    sx: u0 * natW,
    sy: v0 * natH,
    sw: (u1 - u0) * natW,
    sh: (v1 - v0) * natH,
    dstLeft: imgLeft + u0 * imgW,
    dstTop: imgTop + v0 * imgH,
    dstW: (u1 - u0) * imgW,
    dstH: (v1 - v0) * imgH,
  };
}

/**
 * Full-Sensor Retina Viewport Tile Overlay:
 * Samples ONLY the visible zoomed sub-rect directly from the full native 6000×4000 / 8192×5464
 * image (bypassing both the 4096px mobile WebGL texture cap AND Safari's >4096px CSS compositor
 * layer downscaling!), rendering at native devicePixelRatio (up to 3× Retina) in ~9 MB VRAM.
 */
export const ZoomRetinaTileOverlay: React.FC<ZoomRetinaTileOverlayProps> = ({
  photo,
  fullResUrl,
  showBefore,
  zoom,
  pan,
  isInteracting,
  viewportBox,
  fittedBox,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const rendererRef = useRef<DevelopRenderer | null>(null);
  const stageCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const [tileRect, setTileRect] = useState<{
    left: number;
    top: number;
    width: number;
    height: number;
  } | null>(null);
  const [ready, setReady] = useState(false);

  const eligible =
    zoom !== "fit" &&
    Boolean(fullResUrl) &&
    Boolean(viewportBox && fittedBox) &&
    canUseRetinaTileForEdits(photo.edits, showBefore);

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
    if (!eligible || isInteracting || !viewportBox || !fittedBox) {
      setReady(false);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void loadCachedPreviewImage(fullResUrl)
        .then(({ img }) => {
          if (cancelled || !rendererRef.current) return;
          const natW = img.naturalWidth || img.width;
          const natH = img.naturalHeight || img.height;
          if (natW <= 0 || natH <= 0) return;

          const scale = stageZoomToCssScale(zoom);
          const geom = computeRetinaTileGeometry({
            viewport: viewportBox,
            fitted: fittedBox,
            scale,
            pan,
            natW,
            natH,
          });
          if (!geom) return;

          // Use true devicePixelRatio (up to 3x on iPhone Retina!) for maximum micro-pattern clarity
          const rawDpr =
            typeof window !== "undefined" && Number.isFinite(window.devicePixelRatio)
              ? Math.min(3, Math.max(1, window.devicePixelRatio))
              : 1;
          const tilePxW = Math.max(2, Math.min(2400, Math.round(geom.dstW * rawDpr)));
          const tilePxH = Math.max(2, Math.min(2400, Math.round(geom.dstH * rawDpr)));

          if (!stageCanvasRef.current) {
            stageCanvasRef.current = document.createElement("canvas");
          }
          const stage = stageCanvasRef.current;
          if (stage.width !== tilePxW || stage.height !== tilePxH) {
            stage.width = tilePxW;
            stage.height = tilePxH;
          }
          const ctx = stage.getContext("2d");
          if (!ctx) return;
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

          const renderer = rendererRef.current;
          renderer.setImage(stage, Math.max(tilePxW, tilePxH), null);
          renderer.render(photo.edits, showBefore, -1, { applyCrop: false });

          setTileRect({
            left: geom.dstLeft,
            top: geom.dstTop,
            width: geom.dstW,
            height: geom.dstH,
          });
          setReady(true);
        })
        .catch(() => {
          if (!cancelled) setReady(false);
        });
    }, 55);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    eligible,
    fittedBox,
    fullResUrl,
    isInteracting,
    pan,
    photo.edits,
    showBefore,
    viewportBox,
    zoom,
  ]);

  if (!eligible) return null;

  return (
    <canvas
      ref={canvasRef}
      className="inbox-retina-tile-canvas"
      data-testid="inbox-retina-tile-canvas"
      aria-hidden="true"
      style={
        ready && tileRect && !isInteracting
          ? {
              position: "absolute",
              left: `${tileRect.left}px`,
              top: `${tileRect.top}px`,
              width: `${tileRect.width}px`,
              height: `${tileRect.height}px`,
              pointerEvents: "none",
              zIndex: 4,
              opacity: 1,
            }
          : {
              position: "absolute",
              left: 0,
              top: 0,
              width: 1,
              height: 1,
              pointerEvents: "none",
              zIndex: 4,
              opacity: 0,
            }
      }
    />
  );
};
