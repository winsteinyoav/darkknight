import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  areEditsEqual,
  type ClippingThresholdMode,
  type EditSettings,
  type SplitOrientation,
} from "../types/darkknight";
import { getOutputDimensions } from "../engine/colorPipeline";
import { isMobileMemoryConstrained } from "../engine/deviceProfile";
import { getEffectiveDpr } from "../engine/hidpi";
import { loadImageFromDataUrl } from "../engine/previewImageCache";
import {
  computeTileHaloPx,
  computeTileSourceSubRect,
  DevelopRenderer,
  type DevelopRenderOptions,
} from "../engine/webglRenderer";
import type { BackendService } from "../services/backend";
import type { HighlightBlinkBus } from "./ZoomRetinaTileOverlay";

export const REGION_OVERFETCH_MARGIN = 0.25;
export const REGION_FETCH_DEBOUNCE_MS = 55;
export const NATIVE_ZOOM_MIN_ACTIVATION = 1.05;

export interface NormRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface VisiblePostCropLayout {
  visRect: NormRect;
  frameLeft: number;
  frameTop: number;
  visLeftInFrame: number;
  visTopInFrame: number;
  visLeftInViewport: number;
  visTopInViewport: number;
  visCssW: number;
  visCssH: number;
}

export interface CachedFetchedRegion {
  photoId: string;
  cropX: number;
  cropY: number;
  cropW: number;
  cropH: number;
  fullW: number;
  fullH: number;
  regionWidth: number;
  regionHeight: number;
}

export interface NativeZoomTileOverlayProps {
  photoId: string;
  fullWidth: number;
  fullHeight: number;
  edits: EditSettings;
  backend: BackendService | null;
  /** Effective magnification relative to Fit (> 1.05 activates Tier-2 native region overlay). */
  zoom: number;
  pan: { x: number; y: number };
  viewportBox: { width: number; height: number } | null;
  frameBox: { width: number; height: number } | null;
  /** `"frame"` positions inside `.develop-canvas-frame` (`z-index: 2`); `"viewport"` inside `.inbox-stage-viewport` (`z-index: 6`). */
  positioningMode?: "frame" | "viewport";
  disabled?: boolean;
  isInteracting?: boolean;
  showBefore?: boolean;
  splitPosition?: number;
  splitOrientation?: SplitOrientation;
  showShadowClipping?: boolean;
  showHighlightClipping?: boolean;
  highlightBlinkOverlay?: boolean;
  clippingThresholdMode?: ClippingThresholdMode;
  showMaskOverlay?: boolean;
  activeMaskId?: string | null;
  softProofMode?: boolean;
  blinkBus?: HighlightBlinkBus;
  blinkActive?: boolean;
  visualizeSpotsFilter?: boolean;
  onActiveChange?: (active: boolean) => void;
  testId?: string;
}

function clamp01(v: number): number {
  return !Number.isFinite(v) ? 0 : v <= 0 ? 0 : v >= 1 ? 1 : v;
}

/**
 * Computes the exact visible post-crop normalized rectangle `[0, 1]^2` and CSS overlay
 * placement (both frame-relative for Develop and viewport-relative for Review).
 */
export function computeVisiblePostCropRect(params: {
  viewportW: number;
  viewportH: number;
  frameW: number;
  frameH: number;
  panX: number;
  panY: number;
}): VisiblePostCropLayout | null {
  const { viewportW, viewportH, frameW, frameH, panX, panY } = params;
  if (
    !Number.isFinite(viewportW) ||
    !Number.isFinite(viewportH) ||
    !Number.isFinite(frameW) ||
    !Number.isFinite(frameH) ||
    viewportW <= 20 ||
    viewportH <= 20 ||
    frameW <= 20 ||
    frameH <= 20
  ) {
    return null;
  }

  const frameLeft = (viewportW - frameW) * 0.5 + panX;
  const frameTop = (viewportH - frameH) * 0.5 + panY;

  const u0 = clamp01((0 - frameLeft) / frameW);
  const u1 = clamp01((viewportW - frameLeft) / frameW);
  const v0 = clamp01((0 - frameTop) / frameH);
  const v1 = clamp01((viewportH - frameTop) / frameH);

  const w = u1 - u0;
  const h = v1 - v0;
  if (w <= 1e-4 || h <= 1e-4) return null;

  const visLeftInFrame = u0 * frameW;
  const visTopInFrame = v0 * frameH;
  const visCssW = w * frameW;
  const visCssH = h * frameH;

  return {
    visRect: { x: u0, y: v0, w, h },
    frameLeft,
    frameTop,
    visLeftInFrame,
    visTopInFrame,
    visLeftInViewport: frameLeft + visLeftInFrame,
    visTopInViewport: frameTop + visTopInFrame,
    visCssW,
    visCssH,
  };
}

/**
 * Expands a normalized rectangle by `marginFraction` (default 25%) on each side, clamped to `[0, 1]`.
 */
export function expandRectWithMargin(
  rect: NormRect,
  marginFraction = REGION_OVERFETCH_MARGIN
): NormRect {
  const padX = rect.w * marginFraction;
  const padY = rect.h * marginFraction;
  const x0 = clamp01(rect.x - padX);
  const y0 = clamp01(rect.y - padY);
  const x1 = clamp01(rect.x + rect.w + padX);
  const y1 = clamp01(rect.y + rect.h + padY);
  return {
    x: x0,
    y: y0,
    w: Math.max(1e-4, x1 - x0),
    h: Math.max(1e-4, y1 - y0),
  };
}

/**
 * Uses the exact conservative inverse-mapping geometry (`computeTileSourceSubRect`) to find
 * the source-sensor bounding box `[0, 1]^2` needed to render `postCropRect`, accounting for
 * crop, rotation, straighten, flip, perspective, lens distortion, defringe pad, spatial halo,
 * and active spot donors.
 */
export function computeRequiredSourceRect(
  fullW: number,
  fullH: number,
  postCropRect: NormRect,
  edits: EditSettings
): NormRect {
  const safeW = Math.max(1, Math.round(fullW));
  const safeH = Math.max(1, Math.round(fullH));
  const fullOut = getOutputDimensions(safeW, safeH, edits, true);
  const halo = computeTileHaloPx(edits, fullOut.width, fullOut.height);

  const p1X = Math.max(0, Math.floor(postCropRect.x * fullOut.width) - halo);
  const p1Y = Math.max(0, Math.floor(postCropRect.y * fullOut.height) - halo);
  const p1Right = Math.min(
    fullOut.width,
    Math.ceil((postCropRect.x + postCropRect.w) * fullOut.width) + halo
  );
  const p1Bottom = Math.min(
    fullOut.height,
    Math.ceil((postCropRect.y + postCropRect.h) * fullOut.height) + halo
  );
  const p1W = Math.max(1, p1Right - p1X);
  const p1H = Math.max(1, p1Bottom - p1Y);

  const sub = computeTileSourceSubRect(
    safeW,
    safeH,
    fullOut.width,
    fullOut.height,
    p1X,
    p1Y,
    p1W,
    p1H,
    edits
  );
  const x = clamp01(sub.srcRectX);
  const y = clamp01(sub.srcRectY);
  const w = Math.max(1e-4, Math.min(1 - x, sub.srcRectW));
  const h = Math.max(1e-4, Math.min(1 - y, sub.srcRectH));
  return { x, y, w, h };
}

/**
 * Computes the over-fetched source rect (+25% each side) and optimal `targetMaxEdge`
 * for a Rust `get_photo_fullres_region` IPC call.
 */
export function computeRegionFetchPlan(params: {
  fullW: number;
  fullH: number;
  visRect: NormRect;
  edits: EditSettings;
  canvasPxW: number;
  canvasPxH: number;
  maxTextureSize: number;
  isMobile: boolean;
  marginFraction?: number;
}): { reqSrc: NormRect; targetMaxEdge: number } {
  const {
    fullW,
    fullH,
    visRect,
    edits,
    canvasPxW,
    canvasPxH,
    maxTextureSize,
    isMobile,
    marginFraction = REGION_OVERFETCH_MARGIN,
  } = params;
  const expandedPostCrop = expandRectWithMargin(visRect, marginFraction);
  const reqSrc = computeRequiredSourceRect(fullW, fullH, expandedPostCrop, edits);

  const nativeCropMax = Math.ceil(Math.max(reqSrc.w * fullW, reqSrc.h * fullH));
  const overfetchRatioX = expandedPostCrop.w / Math.max(1e-4, visRect.w);
  const overfetchRatioY = expandedPostCrop.h / Math.max(1e-4, visRect.h);
  const desiredEdgeForCanvas = Math.ceil(
    Math.max(canvasPxW * overfetchRatioX, canvasPxH * overfetchRatioY)
  );
  const texCap = Math.min(Math.max(256, maxTextureSize), isMobile ? 2048 : 4096);
  const targetMaxEdge = Math.max(256, Math.min(texCap, nativeCropMax, desiredEdgeForCanvas));
  return { reqSrc, targetMaxEdge };
}

/**
 * Returns `true` when `cached` completely covers `neededSrc` AND provides sufficient
 * texel density for the current `canvasPxW × canvasPxH` zoom level — enabling zero-IPC
 * 60 FPS panning, zooming deeper at 1:1+, and live slider scrubbing!
 */
export function isFetchedRegionCacheHit(
  cached: CachedFetchedRegion,
  neededSrc: NormRect,
  canvasPxW: number,
  canvasPxH: number,
  maxTextureSize = 4096,
  isMobile = false
): boolean {
  const eps = 1e-4;
  const coversBounds =
    neededSrc.x >= cached.cropX - eps &&
    neededSrc.y >= cached.cropY - eps &&
    neededSrc.x + neededSrc.w <= cached.cropX + cached.cropW + eps &&
    neededSrc.y + neededSrc.h <= cached.cropY + cached.cropH + eps;
  if (!coversBounds) return false;

  const fetchedMaxEdge = Math.max(cached.regionWidth, cached.regionHeight);
  const fetchedNativeMax = Math.max(1, cached.cropW * cached.fullW, cached.cropH * cached.fullH);
  const fetchedDensity = Math.min(1, fetchedMaxEdge / fetchedNativeMax);

  const neededNativeMax = Math.max(1, neededSrc.w * cached.fullW, neededSrc.h * cached.fullH);
  const texCap = Math.min(Math.max(256, maxTextureSize), isMobile ? 2048 : 4096);
  const maxAchievableDensity = Math.min(1, texCap / neededNativeMax);
  const neededDensity = Math.min(
    maxAchievableDensity,
    Math.max(canvasPxW, canvasPxH) / neededNativeMax
  );

  // 8% hysteresis prevents thrashing on tiny pinch adjustments; native 1:1 (>= 0.99) always hits
  return fetchedDensity >= neededDensity * 0.92;
}

/**
 * Unified Tier-2 Native 1:1 Region Zoom Overlay for BOTH Develop (live editing) and Review.
 *
 * Streams cropped native-sensor regions via Rust `get_photo_fullres_region` with a 25%
 * over-fetch pan margin, renders live 60 FPS WebGL2 edits via `DevelopRenderer.renderViewportRegion`,
 * and releases 100% of Tier-2 VRAM (`releaseFbos()`) + decoded bitmaps on return to `"fit"`.
 */
export const NativeZoomTileOverlay = React.memo<NativeZoomTileOverlayProps>(
  function NativeZoomTileOverlay({
    photoId,
    fullWidth,
    fullHeight,
    edits,
    backend,
    zoom,
    pan,
    viewportBox,
    frameBox,
    positioningMode = "frame",
    disabled = false,
    isInteracting = false,
    showBefore = false,
    splitPosition = -1,
    splitOrientation = "vertical",
    showShadowClipping = false,
    showHighlightClipping = false,
    highlightBlinkOverlay = false,
    clippingThresholdMode = "off",
    showMaskOverlay = false,
    activeMaskId = null,
    softProofMode = false,
    blinkBus,
    blinkActive = false,
    visualizeSpotsFilter = false,
    onActiveChange,
    testId = "native-zoom-tile-canvas",
  }) {
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const rendererRef = useRef<DevelopRenderer | null>(null);
    const fetchedRegionRef = useRef<CachedFetchedRegion | null>(null);
    const activeImgRef = useRef<HTMLImageElement | null>(null);
    const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const fetchSeqRef = useRef(0);
    const visibleRef = useRef(false);
    const lastActiveNotifiedRef = useRef(false);
    const lastBoxRef = useRef({ left: 0, top: 0, width: 1, height: 1 });
    const lastLayoutRef = useRef<{
      visRect: NormRect;
      canvasPxW: number;
      canvasPxH: number;
    } | null>(null);

    const [overlayMeta, setOverlayMeta] = useState<{
      photoId: string;
      ready: boolean;
      cropAttr: string;
      pxAttr: string;
      left: number;
      top: number;
      width: number;
      height: number;
    }>({
      photoId: "",
      ready: false,
      cropAttr: "",
      pxAttr: "",
      left: 0,
      top: 0,
      width: 1,
      height: 1,
    });

    // Guard edits by deep equality so catalog refreshes with cloned identical edits don't re-trigger
    const stableEditsRef = useRef<EditSettings>(edits);
    if (!areEditsEqual(stableEditsRef.current, edits)) {
      stableEditsRef.current = edits;
    }
    const stableEdits = stableEditsRef.current;

    const dpr = getEffectiveDpr();
    const isMobile = isMobileMemoryConstrained();
    const vpW = Math.round((viewportBox?.width ?? 0) * 10) / 10;
    const vpH = Math.round((viewportBox?.height ?? 0) * 10) / 10;
    const frameW = Math.round((frameBox?.width ?? 0) * 10) / 10;
    const frameH = Math.round((frameBox?.height ?? 0) * 10) / 10;
    const panX = pan.x;
    const panY = pan.y;

    const hasBackendRegion = typeof backend?.getPhotoFullResRegion === "function";
    const eligible =
      hasBackendRegion &&
      !disabled &&
      zoom > NATIVE_ZOOM_MIN_ACTIVATION &&
      Boolean(photoId) &&
      fullWidth > 0 &&
      fullHeight > 0 &&
      vpW > 20 &&
      vpH > 20 &&
      frameW > 20 &&
      frameH > 20;

    const notifyActive = (active: boolean) => {
      if (lastActiveNotifiedRef.current !== active) {
        lastActiveNotifiedRef.current = active;
        onActiveChange?.(active);
      }
    };

    const latestParamsRef = useRef({
      photoId,
      edits: stableEdits,
      showBefore,
      splitPosition,
      splitOrientation,
      showShadowClipping,
      showHighlightClipping,
      highlightBlinkOverlay,
      clippingThresholdMode,
      showMaskOverlay,
      activeMaskId,
      softProofMode,
      blinkBus,
      blinkActive,
      positioningMode,
      onActiveChange,
    });
    latestParamsRef.current = {
      photoId,
      edits: stableEdits,
      showBefore,
      splitPosition,
      splitOrientation,
      showShadowClipping,
      showHighlightClipping,
      highlightBlinkOverlay,
      clippingThresholdMode,
      showMaskOverlay,
      activeMaskId,
      softProofMode,
      blinkBus,
      blinkActive,
      positioningMode,
      onActiveChange,
    };

    const releaseEphemeralImage = () => {
      if (activeImgRef.current) {
        try {
          activeImgRef.current.src = "";
        } catch {
          // ignore
        }
        activeImgRef.current = null;
      }
    };

    const clearPendingFetch = () => {
      if (debounceTimerRef.current !== null) {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
    };

    const buildRenderOptions = (blinkOverride?: boolean): DevelopRenderOptions => {
      const p = latestParamsRef.current;
      const effectiveBlink =
        blinkOverride !== undefined
          ? blinkOverride
          : Boolean(
              p.blinkBus
                ? p.blinkActive && p.blinkBus.getPhase()
                : p.highlightBlinkOverlay
            );
      return {
        applyCrop: true,
        showShadowClipping: p.showShadowClipping,
        showHighlightClipping: p.showHighlightClipping,
        highlightBlinkOverlay: effectiveBlink,
        clippingThresholdMode: p.clippingThresholdMode,
        showMaskOverlay: p.showMaskOverlay,
        activeMaskId: p.activeMaskId,
        softProofMode: p.softProofMode,
        splitOrientation: p.splitOrientation,
      };
    };

    const applyBoxAndRender = (
      layout: VisiblePostCropLayout,
      canvasPxW: number,
      canvasPxH: number,
      region: CachedFetchedRegion,
      blinkOverride?: boolean
    ) => {
      const canvas = canvasRef.current;
      const renderer = rendererRef.current;
      if (!canvas || !renderer) return;

      const p = latestParamsRef.current;
      const boxLeft =
        p.positioningMode === "frame" ? layout.visLeftInFrame : layout.visLeftInViewport;
      const boxTop =
        p.positioningMode === "frame" ? layout.visTopInFrame : layout.visTopInViewport;
      const boxW = layout.visCssW;
      const boxH = layout.visCssH;

      lastBoxRef.current = { left: boxLeft, top: boxTop, width: boxW, height: boxH };
      lastLayoutRef.current = { visRect: layout.visRect, canvasPxW, canvasPxH };

      canvas.style.left = `${boxLeft}px`;
      canvas.style.top = `${boxTop}px`;
      canvas.style.width = `${boxW}px`;
      canvas.style.height = `${boxH}px`;

      const opts = buildRenderOptions(blinkOverride);
      canvas.dataset.highlightBlinkPhase = opts.highlightBlinkOverlay ? "on" : "off";

      renderer.renderViewportRegion(
        p.edits,
        layout.visRect,
        canvasPxW,
        canvasPxH,
        p.showBefore,
        p.splitPosition,
        opts
      );

      canvas.style.opacity = "1";
      visibleRef.current = true;
      notifyActive(true);

      const cropAttr = `${region.cropX.toFixed(3)},${region.cropY.toFixed(3)},${region.cropW.toFixed(3)},${region.cropH.toFixed(3)}`;
      const pxAttr = `${canvasPxW}x${canvasPxH}`;
      setOverlayMeta((prev) =>
        prev.ready &&
        prev.photoId === region.photoId &&
        prev.cropAttr === cropAttr &&
        prev.pxAttr === pxAttr &&
        Math.abs(prev.left - boxLeft) < 0.5 &&
        Math.abs(prev.top - boxTop) < 0.5 &&
        Math.abs(prev.width - boxW) < 0.5 &&
        Math.abs(prev.height - boxH) < 0.5
          ? prev
          : {
              photoId: region.photoId,
              ready: true,
              cropAttr,
              pxAttr,
              left: boxLeft,
              top: boxTop,
              width: boxW,
              height: boxH,
            }
      );
    };

    // Single persistent lazy-initialized WebGL2 renderer (0 contexts allocated in Fit mode!)
    useEffect(() => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const renderer = new DevelopRenderer(canvas, undefined, { lazyInit: true });
      rendererRef.current = renderer;
      return () => {
        clearPendingFetch();
        fetchSeqRef.current += 1;
        releaseEphemeralImage();
        fetchedRegionRef.current = null;
        visibleRef.current = false;
        const trueUnmount = !canvas.isConnected;
        renderer.dispose(trueUnmount);
        if (trueUnmount) {
          canvas.width = 0;
          canvas.height = 0;
        }
        rendererRef.current = null;
      };
    }, []);

    // Reset cached region when switching photo
    useEffect(() => {
      clearPendingFetch();
      fetchSeqRef.current += 1;
      releaseEphemeralImage();
      fetchedRegionRef.current = null;
      lastLayoutRef.current = null;
      visibleRef.current = false;
      if (canvasRef.current) {
        canvasRef.current.style.opacity = "0";
      }
      notifyActive(false);
      setOverlayMeta((prev) => (prev.ready ? { ...prev, ready: false } : prev));
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [photoId]);

    // Release 100% of Tier-2 VRAM when returning to "fit" or disabled
    useEffect(() => {
      if (eligible) return;
      clearPendingFetch();
      fetchSeqRef.current += 1;
      releaseEphemeralImage();
      fetchedRegionRef.current = null;
      lastLayoutRef.current = null;
      visibleRef.current = false;
      if (canvasRef.current) {
        canvasRef.current.style.opacity = "0";
      }
      rendererRef.current?.releaseFbos();
      notifyActive(false);
      setOverlayMeta((prev) => (prev.ready ? { ...prev, ready: false } : prev));
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [eligible]);

    // Main pan / zoom / live-edit render & debounced region fetch loop
    useEffect(() => {
      if (!eligible || !backend?.getPhotoFullResRegion) return;
      const renderer = rendererRef.current;
      const canvas = canvasRef.current;
      if (!renderer || !canvas) return;

      const layout = computeVisiblePostCropRect({
        viewportW: vpW,
        viewportH: vpH,
        frameW,
        frameH,
        panX,
        panY,
      });
      if (!layout) {
        canvas.style.opacity = "0";
        visibleRef.current = false;
        notifyActive(false);
        return;
      }

      const maxTex = renderer.getMaxTextureSize() ?? 4096;
      const canvasCap = Math.min(maxTex, isMobile ? 2048 : 3840);
      const canvasPxW = Math.max(2, Math.min(canvasCap, Math.round(layout.visCssW * dpr)));
      const canvasPxH = Math.max(2, Math.min(canvasCap, Math.round(layout.visCssH * dpr)));

      const cached = fetchedRegionRef.current;
      if (cached && cached.photoId === photoId) {
        const neededSrc = computeRequiredSourceRect(
          cached.fullW,
          cached.fullH,
          layout.visRect,
          stableEdits
        );
        if (isFetchedRegionCacheHit(cached, neededSrc, canvasPxW, canvasPxH, maxTex, isMobile)) {
          // Smart 25% over-fetch pan-cache hit: ZERO Rust IPC, instant 60 FPS GPU re-render!
          clearPendingFetch();
          applyBoxAndRender(layout, canvasPxW, canvasPxH, cached);
          return;
        }
      }

      // Cache miss: hide stale region while dragging outside bounds so Tier-1 shows cleanly
      if (isInteracting) {
        canvas.style.opacity = "0";
        visibleRef.current = false;
        notifyActive(false);
      }

      clearPendingFetch();
      const seq = ++fetchSeqRef.current;
      const { reqSrc, targetMaxEdge } = computeRegionFetchPlan({
        fullW: fullWidth,
        fullH: fullHeight,
        visRect: layout.visRect,
        edits: stableEdits,
        canvasPxW,
        canvasPxH,
        maxTextureSize: maxTex,
        isMobile,
      });

      debounceTimerRef.current = setTimeout(() => {
        debounceTimerRef.current = null;
        if (seq !== fetchSeqRef.current || !backend.getPhotoFullResRegion) return;

        void backend
          .getPhotoFullResRegion(
            photoId,
            reqSrc.x,
            reqSrc.y,
            reqSrc.w,
            reqSrc.h,
            targetMaxEdge
          )
          .then(async (res) => {
            if (seq !== fetchSeqRef.current) return;
            const url = res?.dataUrl?.trim();
            if (!url) return;
            // Ephemeral decode — NEVER stored in previewImageLruCache!
            const img = await loadImageFromDataUrl(url);
            if (seq !== fetchSeqRef.current || !rendererRef.current || !canvasRef.current) {
              try {
                img.src = "";
              } catch {
                // ignore
              }
              return;
            }
            releaseEphemeralImage();
            activeImgRef.current = img;

            const resolvedFullW = Math.max(1, res.fullWidth || fullWidth);
            const resolvedFullH = Math.max(1, res.fullHeight || fullHeight);
            // Rust get_photo_fullres_region returns integer pixel coordinates (cropX/Y/W/H in 0..fullWidth/fullHeight).
            // Normalize cleanly into [0, 1] UV coordinates while remaining compatible with normalized mocks.
            const isPixelCoords =
              res.cropW > 1 ||
              res.cropH > 1 ||
              res.cropX > 1 ||
              res.cropY > 1 ||
              (Number.isInteger(res.cropW) &&
                Number.isInteger(res.cropH) &&
                res.cropW === res.regionWidth &&
                resolvedFullW > 1 &&
                res.cropW >= 1);
            const normCropX = isPixelCoords ? res.cropX / resolvedFullW : res.cropX;
            const normCropY = isPixelCoords ? res.cropY / resolvedFullH : res.cropY;
            const normCropW = isPixelCoords ? res.cropW / resolvedFullW : res.cropW;
            const normCropH = isPixelCoords ? res.cropH / resolvedFullH : res.cropH;

            const nextRegion: CachedFetchedRegion = {
              photoId: res.photoId || photoId,
              cropX: normCropX,
              cropY: normCropY,
              cropW: normCropW,
              cropH: normCropH,
              fullW: resolvedFullW,
              fullH: resolvedFullH,
              regionWidth: res.regionWidth || img.naturalWidth || img.width,
              regionHeight: res.regionHeight || img.naturalHeight || img.height,
            };

            rendererRef.current.setRegionSource(img, {
              cropX: nextRegion.cropX,
              cropY: nextRegion.cropY,
              cropW: nextRegion.cropW,
              cropH: nextRegion.cropH,
              fullW: nextRegion.fullW,
              fullH: nextRegion.fullH,
            });
            fetchedRegionRef.current = nextRegion;
            applyBoxAndRender(layout, canvasPxW, canvasPxH, nextRegion);
          })
          .catch(() => {
            if (seq !== fetchSeqRef.current) return;
            if (canvasRef.current) {
              canvasRef.current.style.opacity = "0";
            }
            visibleRef.current = false;
            notifyActive(false);
          });
      }, REGION_FETCH_DEBOUNCE_MS);

      return () => {
        clearPendingFetch();
      };
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [
      eligible,
      backend,
      photoId,
      fullWidth,
      fullHeight,
      vpW,
      vpH,
      frameW,
      frameH,
      panX,
      panY,
      dpr,
      isMobile,
      isInteracting,
      stableEdits,
      showBefore,
      splitPosition,
      splitOrientation,
      showShadowClipping,
      showHighlightClipping,
      highlightBlinkOverlay,
      clippingThresholdMode,
      showMaskOverlay,
      activeMaskId,
      softProofMode,
    ]);

    // Imperative 650ms Review highlight blink subscription (ZERO React re-renders per tick,
    // and ZERO subscription overhead while in Fit mode!)
    useEffect(() => {
      if (!blinkBus || !eligible) return;
      return blinkBus.subscribe((phaseOn) => {
        const p = latestParamsRef.current;
        const effectiveOn = Boolean(p.blinkActive && phaseOn);
        const canvas = canvasRef.current;
        if (canvas) {
          const nextAttr = effectiveOn ? "on" : "off";
          if (canvas.dataset.highlightBlinkPhase !== nextAttr) {
            canvas.dataset.highlightBlinkPhase = nextAttr;
          }
        }
        if (!visibleRef.current || !rendererRef.current || !lastLayoutRef.current) return;
        const { visRect, canvasPxW, canvasPxH } = lastLayoutRef.current;
        rendererRef.current.renderViewportRegion(
          p.edits,
          visRect,
          canvasPxW,
          canvasPxH,
          p.showBefore,
          p.splitPosition,
          buildRenderOptions(effectiveOn)
        );
      });
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [blinkBus, eligible]);

    const visible = eligible && overlayMeta.ready && overlayMeta.photoId === photoId;
    useLayoutEffect(() => {
      if (!visible && canvasRef.current) {
        canvasRef.current.style.opacity = "0";
        visibleRef.current = false;
      }
    }, [visible, photoId]);

    const box = visible ? overlayMeta : lastBoxRef.current;
    const initialBlinkOn = Boolean(
      blinkBus ? blinkActive && blinkBus.getPhase() : highlightBlinkOverlay
    );

    return (
      <canvas
        ref={canvasRef}
        className={
          positioningMode === "frame"
            ? "develop-native-zoom-canvas"
            : "inbox-retina-tile-canvas"
        }
        data-testid={testId}
        data-native-region="true"
        data-tile-eligible={eligible ? "true" : "false"}
        data-tile-ready={visible ? "true" : "false"}
        data-region-ready={visible ? "true" : "false"}
        data-region-crop={overlayMeta.cropAttr}
        data-region-px={overlayMeta.pxAttr}
        data-highlight-blink-phase={initialBlinkOn ? "on" : "off"}
        aria-hidden="true"
        style={{
          position: "absolute",
          left: `${box.left}px`,
          top: `${box.top}px`,
          width: `${box.width}px`,
          height: `${box.height}px`,
          pointerEvents: "none",
          zIndex: positioningMode === "frame" ? 2 : 6,
          opacity: visible ? 1 : 0,
          ...(visualizeSpotsFilter
            ? { filter: "url(#dk-visualize-spots-filter) contrast(220%)" }
            : undefined),
        }}
      />
    );
  }
);
NativeZoomTileOverlay.displayName = "NativeZoomTileOverlay";
