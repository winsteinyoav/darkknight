import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { areEditsEqual, hasEdits, type EditSettings, type PhotoRecord } from "../types/darkknight";
import type { DuplicatePhotoAssessment } from "../types/ipc";
import type { HistogramData } from "../engine/colorPipeline";
import { DevelopRenderer, loadCachedPreviewImage } from "../engine/webglRenderer";
import { peekCachedPreviewImage } from "../engine/previewImageCache";
import {
  MOBILE_FIT_MAX_DPR,
  computeFullResUploadMaxDim,
  computeHiDpiUploadMaxDim,
  getEffectiveDpr,
  getFitEffectiveDpr,
} from "../engine/hidpi";
import * as mediaCacheModule from "../services/mediaCache";
import { usePhotoPreview } from "../services/mediaCache";
import type { BackendService } from "../services/backend";
import { signInWithGoogleWeb } from "../services/googleWebAuth";
import { useMediaCache } from "../store/useDarkKnightStore";
import { useViewportMode } from "../hooks/useViewportMode";
import { useFullResZoomUrl } from "./useFullResZoomUrl";
import {
  canUseRetinaTileForEdits,
  createHighlightBlinkBus,
  type HighlightBlinkBus,
  ZoomRetinaTileOverlay,
} from "./ZoomRetinaTileOverlay";
import { NativeZoomTileOverlay } from "./NativeZoomTileOverlay";
import {
  MAX_STAGE_ZOOM,
  MIN_STAGE_ZOOM,
  type StageZoomLevel,
  type ViewportBox,
  computeStageMaxPan,
  computeZoomTransformStyle,
  stageZoomToCssScale,
  useZoomPanViewport,
} from "./useZoomPanViewport";
import { useTouchPinchPan } from "./useTouchPinchPan";
import {
  useSwipeCardPhysics,
  type SwipeCommitOptions,
  type SwipeCommitResult,
  type SwipePhysicsController,
} from "./useSwipeCardPhysics";
import { SafeImage } from "./SafeImage";

const usePhotoThumbnailHook: typeof mediaCacheModule.usePhotoThumbnail = (() => {
  try {
    if (
      Object.prototype.hasOwnProperty.call(mediaCacheModule, "usePhotoThumbnail") &&
      typeof mediaCacheModule.usePhotoThumbnail === "function"
    ) {
      return mediaCacheModule.usePhotoThumbnail;
    }
  } catch {
    // Partial vi.mock("../../services/mediaCache") without usePhotoThumbnail
  }
  return (photoId, cacheObj) => {
    const subscribe = useCallback(
      (listener: () => void) =>
        photoId && typeof cacheObj?.subscribeThumbnail === "function"
          ? cacheObj.subscribeThumbnail(photoId, listener)
          : () => {},
      [cacheObj, photoId]
    );
    const getSnapshot = useCallback(
      () =>
        photoId && typeof cacheObj?.getThumbnail === "function"
          ? cacheObj.getThumbnail(photoId)
          : undefined,
      [cacheObj, photoId]
    );
    return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  };
})();

function histogramHasHardWhiteClip(hist: HistogramData | null | undefined): boolean {
  if (!hist) return true;
  const rHi = (hist.r[254] ?? 0) + (hist.r[255] ?? 0);
  const gHi = (hist.g[254] ?? 0) + (hist.g[255] ?? 0);
  const bHi = (hist.b[254] ?? 0) + (hist.b[255] ?? 0);
  const lHi = (hist.luma[254] ?? 0) + (hist.luma[255] ?? 0);
  return rHi > 0 && gHi > 0 && bHi > 0 && lHi > 0;
}

function computeFitUploadMaxDim(
  vp: ViewportBox | null | undefined,
  photoW: number,
  photoH: number,
  rotation: number,
  cropW: number,
  cropH: number,
  isMobile: boolean,
  dpr: number
): number {
  const fitDpr = isMobile ? Math.min(dpr, MOBILE_FIT_MAX_DPR) : Math.min(dpr, 3);
  const hiDpiCap = computeHiDpiUploadMaxDim(fitDpr, isMobile);
  const effectiveVp =
    vp && vp.width > 40 && vp.height > 40
      ? vp
      : typeof window !== "undefined" && window.innerWidth > 40 && window.innerHeight > 40
        ? {
            width: window.innerWidth,
            height: Math.max(41, window.innerHeight - (isMobile ? 160 : 120)),
          }
        : null;
  if (!effectiveVp) return hiDpiCap;
  const padX = isMobile ? 12 : 36;
  const padY = isMobile ? 12 : 82;
  const availW = Math.max(40, effectiveVp.width - padX);
  const availH = Math.max(40, effectiveVp.height - padY);
  let fitMaxSide: number;
  if (photoW > 0 && photoH > 0) {
    const rotSwapped = rotation === 90 || rotation === 270;
    const cw = Math.max(0.05, cropW || 1);
    const ch = Math.max(0.05, cropH || 1);
    const ar =
      ((rotSwapped ? photoH : photoW) * cw) /
      Math.max(1e-4, (rotSwapped ? photoW : photoH) * ch);
    const fitW = availW / availH > ar ? availH * ar : availW;
    const fitH = availW / availH > ar ? availH : availW / ar;
    fitMaxSide = Math.max(fitW, fitH);
  } else {
    fitMaxSide = Math.max(availW, availH);
  }
  const minPhysical = isMobile ? 768 : 960;
  const physicalMax = Math.max(minPhysical, Math.ceil(fitMaxSide * fitDpr));
  const bucketed = Math.ceil(physicalMax / 64) * 64;
  return Math.min(hiDpiCap, bucketed);
}

interface LivePhotoCanvasProps {
  photo: PhotoRecord;
  showBefore: boolean;
  showHighlightClipping?: boolean;
  blinkBus?: HighlightBlinkBus;
  blinkActive?: boolean;
  suppressBlink?: boolean;
  isZoomed?: boolean;
  fullResUrl?: string | null;
  viewportBoxRef?: React.RefObject<ViewportBox | null>;
  isMobile?: boolean;
  ensurePreview: (photoId: string) => void;
  style?: React.CSSProperties;
  testId?: string;
}

const LivePhotoCanvas = React.memo<LivePhotoCanvasProps>(
  function LivePhotoCanvas({
    photo,
    showBefore,
    showHighlightClipping = false,
    blinkBus,
    blinkActive = false,
    suppressBlink = false,
    isZoomed = false,
    fullResUrl = null,
    viewportBoxRef,
    isMobile = false,
    ensurePreview,
    style,
    testId,
  }) {
    const cache = useMediaCache();
    const preview = usePhotoPreview(photo.id, cache);
    const thumbnail = usePhotoThumbnailHook(photo.id, cache);
    const dpr = getEffectiveDpr();
    const fitDpr = getFitEffectiveDpr(isMobile);
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const rendererRef = useRef<DevelopRenderer | null>(null);
    const loadedKeyRef = useRef<string>("");
    const loadedSourceRef = useRef<{ photoId: string; url: string; uploadMaxDim: number } | null>(
      null
    );
    const lastPhotoIdRef = useRef<string>("");
    const lastRenderedEditsRef = useRef<EditSettings | null>(null);
    const lastRenderedShowBeforeRef = useRef<boolean | null>(null);
    // null = unknown (probe lazily on first blink tick); false = proven 0 hard-clipped whites (skip 650ms GPU redraws!)
    const hasClippedHighlightsRef = useRef<boolean | null>(null);

    const stableEditsRef = useRef<EditSettings>(photo.edits);
    if (!areEditsEqual(stableEditsRef.current, photo.edits)) {
      stableEditsRef.current = photo.edits;
    }
    const stableEdits = stableEditsRef.current;

    const latestEditsRef = useRef(stableEdits);
    latestEditsRef.current = stableEdits;
    const latestShowBeforeRef = useRef(showBefore);
    latestShowBeforeRef.current = showBefore;
    const blinkBusRef = useRef(blinkBus);
    blinkBusRef.current = blinkBus;
    const blinkActiveRef = useRef(blinkActive);
    blinkActiveRef.current = blinkActive;
    const suppressBlinkRef = useRef(suppressBlink);
    suppressBlinkRef.current = suppressBlink;
    const showHighlightClipRef = useRef(showHighlightClipping);
    showHighlightClipRef.current = showHighlightClipping;
    const lastRenderedBlinkRef = useRef<boolean>(false);

    const previewUrl = preview?.dataUrl?.trim() || "";
    const thumbUrl = thumbnail?.dataUrl?.trim() || "";
    const url = (isZoomed && fullResUrl?.trim()) || previewUrl || thumbUrl || "";
    const uploadMaxDim = isZoomed
      ? fullResUrl?.trim()
        ? computeFullResUploadMaxDim()
        : computeHiDpiUploadMaxDim(dpr, isMobile)
      : computeFitUploadMaxDim(
          viewportBoxRef?.current,
          photo.width || preview?.width || 0,
          photo.height || preview?.height || 0,
          stableEdits.rotation,
          stableEdits.cropW,
          stableEdits.cropH,
          isMobile,
          fitDpr
        );

    useEffect(() => {
      ensurePreview(photo.id);
    }, [ensurePreview, photo.id]);

    useLayoutEffect(() => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const renderer = new DevelopRenderer(canvas);
      rendererRef.current = renderer;
      return () => {
        // Only force-lose context & zero backing store on true DOM unmount (StrictMode-safe!)
        const trueUnmount = !canvas.isConnected;
        renderer.dispose(trueUnmount);
        if (trueUnmount) {
          canvas.width = 0;
          canvas.height = 0;
        }
        rendererRef.current = null;
        loadedKeyRef.current = "";
        loadedSourceRef.current = null;
        lastRenderedEditsRef.current = null;
        lastRenderedShowBeforeRef.current = null;
      };
    }, []);

    // Imperative 650ms highlight blink subscription — ZERO React re-renders per tick,
    // ZERO WebGL draws while ZoomRetinaTileOverlay covers the zoomed stage, and ZERO idle
    // GPU re-renders on photos proven to have 0 hard-clipped white pixels (>= 254 all 3 channels)!
    useEffect(() => {
      if (!blinkBus) return;
      return blinkBus.subscribe((phaseOn) => {
        if (suppressBlinkRef.current) return;
        const renderer = rendererRef.current;
        const canvas = canvasRef.current;
        if (!renderer || !loadedKeyRef.current) return;

        // Lazily probe clipped highlights ONCE on the first blink tick (never during rapid swipe!)
        if (
          blinkActiveRef.current &&
          hasClippedHighlightsRef.current === null &&
          typeof renderer.computeHistogram === "function"
        ) {
          const hist = renderer.computeHistogram();
          if (hist) {
            hasClippedHighlightsRef.current = histogramHasHardWhiteClip(hist);
          }
        }

        if (hasClippedHighlightsRef.current === false) {
          if (canvas && canvas.dataset.highlightBlinkPhase !== "off") {
            canvas.dataset.highlightBlinkPhase = "off";
          }
          lastRenderedBlinkRef.current = false;
          return;
        }

        const effectiveOn = Boolean(blinkActiveRef.current && phaseOn);
        if (canvas) {
          const nextAttr = effectiveOn ? "on" : "off";
          if (canvas.dataset.highlightBlinkPhase !== nextAttr) {
            canvas.dataset.highlightBlinkPhase = nextAttr;
          }
        }
        lastRenderedBlinkRef.current = effectiveOn;
        renderer.render(latestEditsRef.current, latestShowBeforeRef.current, -1, {
          highlightBlinkOverlay: effectiveOn,
        });
      });
    }, [blinkBus]);

    // Keep DOM attribute & WebGL buffer synced when blinkActive or suppressBlink flips
    useEffect(() => {
      if (suppressBlink) return;
      if (hasClippedHighlightsRef.current === false) {
        const canvas = canvasRef.current;
        if (canvas && canvas.dataset.highlightBlinkPhase !== "off") {
          canvas.dataset.highlightBlinkPhase = "off";
        }
        lastRenderedBlinkRef.current = false;
        return;
      }
      const effectiveOn = Boolean(
        blinkActive && (blinkBusRef.current ? blinkBusRef.current.getPhase() : showHighlightClipping)
      );
      const canvas = canvasRef.current;
      if (canvas) {
        const nextAttr = effectiveOn ? "on" : "off";
        if (canvas.dataset.highlightBlinkPhase !== nextAttr) {
          canvas.dataset.highlightBlinkPhase = nextAttr;
        }
      }
      const renderer = rendererRef.current;
      if (!renderer || !loadedKeyRef.current) return;
      if (lastRenderedBlinkRef.current !== effectiveOn) {
        lastRenderedBlinkRef.current = effectiveOn;
        renderer.render(latestEditsRef.current, latestShowBeforeRef.current, -1, {
          highlightBlinkOverlay: effectiveOn,
        });
      }
    }, [blinkActive, suppressBlink, showHighlightClipping]);

    // Zero-flash synchronous render on decoded-cache hit (preview or instant thumbnail fallback)
    // BEFORE browser paint! Never destroys the WebGL backbuffer with 1x1 resets on preview miss.
    useLayoutEffect(() => {
      const renderer = rendererRef.current;
      const canvas = canvasRef.current;
      const photoChanged = lastPhotoIdRef.current !== photo.id;
      if (photoChanged) {
        lastPhotoIdRef.current = photo.id;
        loadedKeyRef.current = "";
        loadedSourceRef.current = null;
        lastRenderedEditsRef.current = null;
        lastRenderedShowBeforeRef.current = null;
        hasClippedHighlightsRef.current = null;
      }
      if (!renderer || !canvas) return;

      const renderSync = (knownSourceHist?: HistogramData | null) => {
        if (knownSourceHist && (showBefore || !hasEdits(stableEdits))) {
          hasClippedHighlightsRef.current = histogramHasHardWhiteClip(knownSourceHist);
        } else {
          hasClippedHighlightsRef.current = null;
        }
        const effectiveOn = Boolean(
          hasClippedHighlightsRef.current !== false &&
            blinkActiveRef.current &&
            !suppressBlinkRef.current &&
            (blinkBusRef.current ? blinkBusRef.current.getPhase() : showHighlightClipRef.current)
        );
        lastRenderedBlinkRef.current = effectiveOn;
        canvas.dataset.highlightBlinkPhase = effectiveOn ? "on" : "off";
        renderer.render(stableEdits, showBefore, -1, {
          highlightBlinkOverlay: effectiveOn,
        });
        lastRenderedEditsRef.current = stableEdits;
        lastRenderedShowBeforeRef.current = showBefore;
        canvas.style.opacity = "1";
      };

      if (!url) {
        if (photoChanged) {
          canvas.style.opacity = "0";
        }
        return;
      }

      const loaded = loadedSourceRef.current;
      const sameSourceLoaded =
        loaded !== null &&
        loaded.photoId === photo.id &&
        loaded.url === url &&
        uploadMaxDim <= loaded.uploadMaxDim;

      if (sameSourceLoaded) {
        if (
          lastRenderedEditsRef.current !== stableEdits ||
          lastRenderedShowBeforeRef.current !== showBefore
        ) {
          renderSync();
        }
        return;
      }

      const syncHit = peekCachedPreviewImage(url);
      if (syncHit) {
        renderer.setImage(syncHit.img, uploadMaxDim, null);
        loadedSourceRef.current = { photoId: photo.id, url, uploadMaxDim };
        loadedKeyRef.current = `${photo.id}|${url}|${uploadMaxDim}`;
        renderSync(syncHit.sourceHistogram);
        return;
      }

      // If preview isn't decoded yet, paint already-decoded thumbnail synchronously to avoid blank frames
      if (!isZoomed && thumbUrl && thumbUrl !== url) {
        const syncThumb = peekCachedPreviewImage(thumbUrl);
        if (syncThumb) {
          renderer.setImage(syncThumb.img, uploadMaxDim, null);
          loadedSourceRef.current = { photoId: photo.id, url: thumbUrl, uploadMaxDim };
          loadedKeyRef.current = `${photo.id}|${thumbUrl}|${uploadMaxDim}`;
          renderSync(syncThumb.sourceHistogram);
          return;
        }
      }

      if (photoChanged) {
        canvas.style.opacity = "0";
      }
    }, [isZoomed, photo.id, showBefore, stableEdits, thumbUrl, uploadMaxDim, url]);

    useEffect(() => {
      const renderer = rendererRef.current;
      if (!renderer || !url) return;

      const loaded = loadedSourceRef.current;
      const alreadyRendered =
        loaded !== null &&
        loaded.photoId === photo.id &&
        loaded.url === url &&
        uploadMaxDim <= loaded.uploadMaxDim &&
        lastRenderedEditsRef.current === stableEdits &&
        lastRenderedShowBeforeRef.current === showBefore;
      if (alreadyRendered) return;

      let cancelled = false;
      const draw = async () => {
        try {
          const curLoaded = loadedSourceRef.current;
          const needsUpload =
            !curLoaded ||
            curLoaded.photoId !== photo.id ||
            curLoaded.url !== url ||
            uploadMaxDim > curLoaded.uploadMaxDim;
          let knownSourceHist: HistogramData | null = null;
          if (needsUpload) {
            const { img, sourceHistogram } = await loadCachedPreviewImage(url, {
              computeHistogram: false,
            });
            if (cancelled || rendererRef.current !== renderer) return;
            knownSourceHist = sourceHistogram;
            renderer.setImage(img, uploadMaxDim, null);
            loadedSourceRef.current = { photoId: photo.id, url, uploadMaxDim };
            loadedKeyRef.current = `${photo.id}|${url}|${uploadMaxDim}`;
          }
          if (cancelled || rendererRef.current !== renderer) return;
          if (knownSourceHist && (showBefore || !hasEdits(stableEdits))) {
            hasClippedHighlightsRef.current = histogramHasHardWhiteClip(knownSourceHist);
          } else {
            hasClippedHighlightsRef.current = null;
          }
          const effectiveOn = Boolean(
            hasClippedHighlightsRef.current !== false &&
              blinkActiveRef.current &&
              !suppressBlinkRef.current &&
              (blinkBusRef.current ? blinkBusRef.current.getPhase() : showHighlightClipRef.current)
          );
          lastRenderedBlinkRef.current = effectiveOn;
          if (canvasRef.current) {
            canvasRef.current.dataset.highlightBlinkPhase = effectiveOn ? "on" : "off";
          }
          renderer.render(stableEdits, showBefore, -1, {
            highlightBlinkOverlay: effectiveOn,
          });
          lastRenderedEditsRef.current = stableEdits;
          lastRenderedShowBeforeRef.current = showBefore;
          if (canvasRef.current) {
            canvasRef.current.style.opacity = "1";
          }
        } catch {
          // Ensure previous-photo pixels are NEVER left frozen on screen on decode failure
          if (!cancelled && canvasRef.current && loadedKeyRef.current === "") {
            canvasRef.current.style.opacity = "0";
          }
        }
      };
      void draw();
      return () => {
        cancelled = true;
      };
    }, [photo.id, showBefore, stableEdits, uploadMaxDim, url]);

    const initialBlinkOn = Boolean(
      blinkActive &&
        !suppressBlink &&
        (blinkBus ? blinkBus.getPhase() : showHighlightClipping)
    );

    return (
      <canvas
        ref={canvasRef}
        className="inbox-stage-canvas"
        data-testid={testId}
        data-photo-id={photo.id}
        data-show-before={showBefore ? "true" : "false"}
        data-highlight-blink-phase={initialBlinkOn ? "on" : "off"}
        style={style}
        aria-label={photo.fileName}
      />
    );
  },
  (prev, next) =>
    prev.photo.id === next.photo.id &&
    prev.photo.width === next.photo.width &&
    prev.photo.height === next.photo.height &&
    prev.photo.fileName === next.photo.fileName &&
    areEditsEqual(prev.photo.edits, next.photo.edits) &&
    prev.showBefore === next.showBefore &&
    prev.showHighlightClipping === next.showHighlightClipping &&
    prev.blinkBus === next.blinkBus &&
    prev.blinkActive === next.blinkActive &&
    prev.suppressBlink === next.suppressBlink &&
    prev.isZoomed === next.isZoomed &&
    prev.fullResUrl === next.fullResUrl &&
    prev.viewportBoxRef === next.viewportBoxRef &&
    prev.isMobile === next.isMobile &&
    prev.ensurePreview === next.ensurePreview &&
    prev.style === next.style &&
    prev.testId === next.testId
);

export interface InboxStageCanvasProps {
  activePhoto: PhotoRecord;
  nextKeepPhoto?: PhotoRecord | null;
  nextDiscardPhoto?: PhotoRecord | null;
  lookOpen?: boolean;
  showBeforeExternal: boolean;
  highlightBlinkies?: boolean;
  activeAssessment: DuplicatePhotoAssessment | null;
  hasPrev: boolean;
  hasNext: boolean;
  ensurePreview: (photoId: string) => void;
  backend?: BackendService | null;
  onNavigate: (delta: -1 | 1) => void;
  onSwipeKeep: (targetPhotoId: string, options?: SwipeCommitOptions) => SwipeCommitResult | void;
  onSwipeDiscard: (targetPhotoId: string, options?: SwipeCommitOptions) => SwipeCommitResult | void;
  swipeControllerRef?: React.MutableRefObject<SwipePhysicsController | null>;
}

export const InboxStageCanvas = React.memo<InboxStageCanvasProps>(function InboxStageCanvas({
  activePhoto,
  nextKeepPhoto = null,
  nextDiscardPhoto = null,
  lookOpen = false,
  showBeforeExternal,
  highlightBlinkies = false,
  activeAssessment,
  hasPrev,
  hasNext,
  ensurePreview,
  backend = null,
  onNavigate,
  onSwipeKeep,
  onSwipeDiscard,
  swipeControllerRef,
}) {
  const cache = useMediaCache();
  const { isMobile } = useViewportMode();
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const viewportBoxRef = useRef<ViewportBox | null>(null);
  const zoomRef = useRef<StageZoomLevel>("fit");
  const blinkBusRef = useRef<HighlightBlinkBus | null>(null);
  const [holdBefore, setHoldBefore] = useState(false);
  const [isTouchInteracting, setIsTouchInteracting] = useState(false);
  const [reconnectingHd, setReconnectingHd] = useState(false);
  const [nativeRegionReady, setNativeRegionReady] = useState(false);
  const [, setViewportBoxTick] = useState(0);
  const lastTouchTsRef = useRef(-Infinity);
  const resetGesturesRef = useRef<() => void>(() => {});
  const hasActiveTouchPointerRef = useRef<() => boolean>(() => false);

  const activePreview = usePhotoPreview(activePhoto.id, cache);

  // Read ResizeObserver-cached viewport dimensions with a lazy fallback ONLY when still null.
  // Never call this during render (especially in Fit mode) to avoid forced layout reflows.
  const getViewportBox = useCallback((): ViewportBox | null => {
    if (viewportBoxRef.current) return viewportBoxRef.current;
    const el = viewportRef.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    if (rect.width > 40 && rect.height > 40) {
      const box: ViewportBox = { width: rect.width, height: rect.height };
      viewportBoxRef.current = box;
      return box;
    }
    return null;
  }, []);

  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const commitBox = (w: number, h: number) => {
      if (w > 40 && h > 40) {
        const nextW = Math.round(w * 10) / 10;
        const nextH = Math.round(h * 10) / 10;
        const prev = viewportBoxRef.current;
        if (!prev || prev.width !== nextW || prev.height !== nextH) {
          viewportBoxRef.current = { width: nextW, height: nextH };
          if (zoomRef.current !== "fit") {
            setViewportBoxTick((t) => t + 1);
          }
        }
      }
    };
    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver((entries) => {
        const entry = entries[0];
        if (!entry) return;
        const borderBox = Array.isArray(entry.borderBoxSize)
          ? entry.borderBoxSize[0]
          : (entry.borderBoxSize as unknown as ResizeObserverSize | undefined);
        const w = borderBox?.inlineSize || entry.contentRect.width;
        const h = borderBox?.blockSize || entry.contentRect.height;
        commitBox(w, h);
      });
      ro.observe(el);
      return () => ro.disconnect();
    }
    const onResize = () => {
      viewportBoxRef.current = null;
      if (zoomRef.current !== "fit") {
        setViewportBoxTick((t) => t + 1);
      }
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const computeFittedBoxForViewport = (vp: ViewportBox | null): ViewportBox | null => {
    if (!vp) return null;
    const padX = isMobile ? 12 : 36;
    const padY = isMobile ? 12 : 82;
    const availW = Math.max(40, vp.width - padX);
    const availH = Math.max(40, vp.height - padY);
    const pw = Math.max(1, activePhoto.width || activePreview?.width || 3);
    const ph = Math.max(1, activePhoto.height || activePreview?.height || 2);
    const rotSwapped =
      activePhoto.edits.rotation === 90 || activePhoto.edits.rotation === 270;
    const cropW = Math.max(0.05, activePhoto.edits.cropW || 1);
    const cropH = Math.max(0.05, activePhoto.edits.cropH || 1);
    const ar = ((rotSwapped ? ph : pw) * cropW) / Math.max(1e-4, (rotSwapped ? pw : ph) * cropH);
    return availW / availH > ar
      ? { width: availH * ar, height: availH }
      : { width: availW, height: availW / ar };
  };

  const {
    zoom,
    pan,
    isDragging,
    isPhotoSwitching,
    setZoom,
    setPan,
    setZoomAndPan,
    toggleFit100,
    resetView,
    createHandlers,
  } = useZoomPanViewport("fit", viewportRef, {
    activePhotoId: activePhoto.id,
    getFittedBox: computeFittedBoxForViewport,
    getViewportBox,
  });
  zoomRef.current = zoom;
  const zoomHandlers = createHandlers();
  const wheelHandlerRef = useRef(zoomHandlers.onWheel);
  wheelHandlerRef.current = zoomHandlers.onWheel;

  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const onNativeWheel = (e: WheelEvent) => {
      wheelHandlerRef.current(e);
    };
    el.addEventListener("wheel", onNativeWheel, { passive: false });
    return () => {
      el.removeEventListener("wheel", onNativeWheel);
    };
  }, []);

  const hasNativeRegionZoom = typeof backend?.getPhotoFullResRegion === "function";
  const { fullResUrl, fullResMaxDim, isLoadingFullRes, needsGoogleAuth, retryFullRes } =
    useFullResZoomUrl({
      photoId: activePhoto.id,
      isZoomed: zoom !== "fit" && !hasNativeRegionZoom,
      backend,
    });
  const tileSourceUrl = fullResUrl?.trim() || activePreview?.dataUrl?.trim() || "";

  const swipe = useSwipeCardPhysics({
    activePhotoId: activePhoto.id,
    zoom,
    nextKeepPhoto,
    nextDiscardPhoto,
    cache,
    viewportRef,
    getViewportBox,
    hasActiveTouchPointer: () => hasActiveTouchPointerRef.current(),
    swipeControllerRef,
    onSwipeKeep,
    onSwipeDiscard,
    onResetPhotoView: ({ preserveActiveGesture } = {}) => {
      resetView();
      setHoldBefore(false);
      if (!preserveActiveGesture) {
        resetGesturesRef.current();
      }
    },
  });

  const currentViewportBox = zoom !== "fit" ? viewportBoxRef.current : null;
  const fittedCanvasBox = zoom !== "fit" ? computeFittedBoxForViewport(currentViewportBox) : null;
  const stageMaxPan =
    zoom !== "fit"
      ? computeStageMaxPan(zoom, currentViewportBox, fittedCanvasBox)
      : { x: 0, y: 0 };

  const touchGestures = useTouchPinchPan({
    enabled: true,
    isZoomed: zoom !== "fit",
    zoomLevel: zoom,
    panOffset: pan,
    maxPanX: stageMaxPan.x,
    maxPanY: stageMaxPan.y,
    getViewportBox,
    getMaxPanForZoom: (z) => {
      const vp = getViewportBox();
      return computeStageMaxPan(z, vp, computeFittedBoxForViewport(vp));
    },
    minZoom: MIN_STAGE_ZOOM,
    maxZoom: MAX_STAGE_ZOOM,
    fitBaseZoom: 0.5,
    setZoomLevel: setZoom,
    setPanOffset: setPan,
    setZoomAndPan,
    toggleZoomFit100: toggleFit100,
    onInteractingChange: setIsTouchInteracting,
    onSwipeDrag: swipe.handleSwipeDragUpdate,
    onSwipeCommit: swipe.triggerSwipeExit,
    onEdgeTap: (side) => {
      if (side === "left" && hasPrev) {
        onNavigate(-1);
      } else if (side === "right" && hasNext) {
        onNavigate(1);
      }
    },
    edgeTapZoneFraction: 0.22,
    onHoldPreviewChange: setHoldBefore,
  });
  resetGesturesRef.current = touchGestures.resetGestures;
  hasActiveTouchPointerRef.current = touchGestures.hasActivePointers;

  const effectiveShowBefore = showBeforeExternal || holdBefore;
  const isInteracting = isDragging || isTouchInteracting;
  const blinkActiveNow =
    highlightBlinkies && !effectiveShowBefore && !isInteracting && swipe.swipeState === "idle";
  if (!blinkBusRef.current) {
    blinkBusRef.current = createHighlightBlinkBus(blinkActiveNow);
  }
  const retinaTileEligibleEdits = canUseRetinaTileForEdits(
    activePhoto.edits,
    effectiveShowBefore
  );
  const tileCoveringStage = hasNativeRegionZoom
    ? Boolean(zoom !== "fit" && nativeRegionReady && !isInteracting)
    : Boolean(zoom !== "fit" && tileSourceUrl && retinaTileEligibleEdits && !isInteracting);

  // Camera-style highlight warning ("blinkies"): pulses clipped highlights (~650ms on / 650ms off)
  // via an imperative subscription bus with ZERO React setState / re-renders per tick.
  useEffect(() => {
    const bus = blinkBusRef.current;
    if (!bus) return;
    if (!blinkActiveNow) {
      bus.emit(false);
      return;
    }
    bus.emit(true);
    const interval = window.setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      bus.emit(!bus.getPhase());
    }, 650);
    return () => window.clearInterval(interval);
  }, [blinkActiveNow, activePhoto.id]);

  const fittedBoxW = fittedCanvasBox?.width ?? 0;
  const fittedBoxH = fittedCanvasBox?.height ?? 0;
  const hasFittedBox = fittedCanvasBox !== null;
  const inboxZoomScale = stageZoomToCssScale(zoom);
  const inboxFrameBox = useMemo(
    () =>
      hasFittedBox && zoom !== "fit"
        ? {
            width: fittedBoxW * inboxZoomScale,
            height: fittedBoxH * inboxZoomScale,
          }
        : null,
    [hasFittedBox, zoom, fittedBoxW, fittedBoxH, inboxZoomScale]
  );
  const suppressTransformTransition = isInteracting || isPhotoSwitching;
  const panX = pan.x;
  const panY = pan.y;
  const transformStyle = useMemo(
    () =>
      computeZoomTransformStyle(
        zoom,
        { x: panX, y: panY },
        suppressTransformTransition,
        hasFittedBox ? { width: fittedBoxW, height: fittedBoxH } : null
      ),
    [zoom, panX, panY, suppressTransformTransition, hasFittedBox, fittedBoxW, fittedBoxH]
  );

  return (
    <div
      ref={viewportRef}
      className="inbox-stage-viewport"
      data-testid="inbox-stage-viewport"
      data-hold-before={effectiveShowBefore ? "true" : "false"}
      data-highlight-blinkies={highlightBlinkies ? "on" : "off"}
      onPointerDown={(e) => {
        if ((e.target as HTMLElement)?.closest("button")) return;
        swipe.flushPendingExitCommit({ fromPointerDown: true });
        if (e.pointerType === "touch") {
          lastTouchTsRef.current = performance.now();
          touchGestures.onTouchPointerDown(e);
          return;
        }
        if (swipe.onMousePointerDown(e)) return;
        zoomHandlers.onPointerDown(e);
      }}
      onPointerMove={(e) => {
        if (e.pointerType === "touch") {
          touchGestures.onTouchPointerMove(e);
          return;
        }
        if (swipe.onMousePointerMove(e)) return;
        zoomHandlers.onPointerMove(e);
      }}
      onPointerUp={(e) => {
        if (e.pointerType === "touch") {
          lastTouchTsRef.current = performance.now();
          touchGestures.onTouchPointerUpOrCancel(e);
          return;
        }
        if (swipe.onMousePointerUp(e)) return;
        zoomHandlers.onPointerUp(e);
      }}
      onPointerCancel={(e) => {
        if (e.pointerType === "touch") {
          lastTouchTsRef.current = performance.now();
          touchGestures.onTouchPointerUpOrCancel(e);
          return;
        }
        if (swipe.onMousePointerCancel(e)) return;
        zoomHandlers.onPointerCancel(e);
      }}
      onLostPointerCapture={(e) => {
        if (e.pointerType === "touch") {
          touchGestures.onTouchPointerUpOrCancel(e);
          return;
        }
        if (swipe.onMousePointerCancel(e)) return;
        zoomHandlers.onPointerCancel(e);
      }}
      onClick={(e) => {
        if (swipe.consumeSuppressedClick()) return;
        if (isMobile || performance.now() - lastTouchTsRef.current < 500) return;
        zoomHandlers.onClick(e);
      }}
      onContextMenu={(e) => {
        if (isMobile || window.matchMedia?.("(pointer: coarse)").matches) {
          e.preventDefault();
        }
      }}
    >
      {swipe.underlayUrl && (
        <div
          className="inbox-underlay-card"
          data-testid="inbox-underlay-card"
          style={swipe.underlayStyle}
          aria-hidden="true"
        >
          <SafeImage
            src={swipe.underlayUrl}
            alt=""
            className="inbox-stage-canvas"
            draggable={false}
            renderFallback={() => null}
          />
        </div>
      )}

      {effectiveShowBefore && (
        <div className="inbox-before-pill" data-testid="inbox-before-badge">
          ORIGINAL (BEFORE AUTO)
        </div>
      )}

      {zoom !== "fit" && (
        <div className="inbox-zoom-controls">
          {needsGoogleAuth && (
            <button
              type="button"
              className="inbox-zoom-pill is-hd-cta"
              data-testid="btn-inbox-hd-signin"
              disabled={reconnectingHd}
              onClick={() => {
                if (reconnectingHd) return;
                setReconnectingHd(true);
                void signInWithGoogleWeb()
                  .then(() => retryFullRes())
                  .catch(() => {})
                  .finally(() => setReconnectingHd(false));
              }}
              title="Sign in to Google Drive to load full-resolution RAW/original"
            >
              {reconnectingHd ? "Signing in…" : "Sign in for HD"}
            </button>
          )}
          <button
            type="button"
            className="inbox-zoom-pill tabular-nums"
            data-testid="inbox-zoom-pill"
            data-zoom-scale={String(stageZoomToCssScale(zoom))}
            data-full-res={
              hasNativeRegionZoom
                ? nativeRegionReady
                  ? "ready"
                  : "loading"
                : fullResUrl
                  ? "ready"
                  : isLoadingFullRes
                    ? "loading"
                    : needsGoogleAuth
                      ? "needs_auth"
                      : "preview"
            }
            onClick={resetView}
            title="Reset zoom to Fit"
          >
            {stageZoomToCssScale(zoom).toFixed(1)}×
            {hasNativeRegionZoom
              ? " · HD"
              : isLoadingFullRes
                ? " · HD…"
                : fullResUrl
                  ? fullResMaxDim >= 2000
                    ? ` · ${fullResMaxDim}px`
                    : " · HD"
                  : needsGoogleAuth
                    ? " · Preview"
                    : activePreview && Math.max(activePreview.width || 0, activePreview.height || 0) > 0
                      ? ` · ${Math.max(activePreview.width || 0, activePreview.height || 0)}px`
                      : ""}{" "}
            · Fit
          </button>
        </div>
      )}

      {(() => {
        const visibleTags = activeAssessment?.tags.slice(0, 3) ?? [];
        const hasFlagPill = activePhoto.flag === "pick" || activePhoto.flag === "reject";
        if (!hasFlagPill && visibleTags.length === 0) return null;
        return (
          <div
            className={`inbox-hud-pills${lookOpen ? " is-hidden-for-look" : ""}${zoom !== "fit" ? " is-zoomed" : ""}`}
            data-testid="inbox-hud-pills"
            aria-hidden={lookOpen || undefined}
          >
            {activePhoto.flag === "pick" && (
              <span className="inbox-hud-pill is-kept">Kept</span>
            )}
            {activePhoto.flag === "reject" && (
              <span
                className="inbox-hud-pill is-discarded"
                data-testid="inbox-discarded-pill"
              >
                To Delete
              </span>
            )}
            {visibleTags.map((tag) => (
              <span
                key={tag.id}
                className={`inbox-hud-pill is-${tag.severity}`}
                data-testid="inbox-quality-tag"
                data-tag-id={tag.id}
                title={tag.detail ?? tag.label}
              >
                {tag.label}
              </span>
            ))}
          </div>
        );
      })()}

      {hasNativeRegionZoom ? (
        <NativeZoomTileOverlay
          photoId={activePhoto.id}
          fullWidth={activePhoto.width || activePreview?.width || 0}
          fullHeight={activePhoto.height || activePreview?.height || 0}
          edits={activePhoto.edits}
          backend={backend}
          zoom={inboxZoomScale}
          pan={pan}
          viewportBox={currentViewportBox}
          frameBox={inboxFrameBox}
          positioningMode="viewport"
          isInteracting={isInteracting}
          showBefore={effectiveShowBefore}
          blinkBus={blinkBusRef.current}
          blinkActive={blinkActiveNow}
          onActiveChange={setNativeRegionReady}
          testId="inbox-retina-tile-canvas"
        />
      ) : (
        <ZoomRetinaTileOverlay
          photo={activePhoto}
          fullResUrl={tileSourceUrl}
          showBefore={effectiveShowBefore}
          blinkBus={blinkBusRef.current}
          blinkActive={blinkActiveNow}
          zoom={zoom}
          pan={pan}
          isInteracting={isInteracting}
          viewportBox={currentViewportBox}
          fittedBox={fittedCanvasBox}
        />
      )}

      <div
        className={`inbox-single-pane${swipe.isCardEntering ? " is-card-entering" : ""}`}
        data-testid="inbox-single-pane"
        data-swipe-state={swipe.swipeState}
        style={swipe.swipeCardStyle}
      >
        {swipe.keepOpacity > 0.02 && (
          <div
            className="inbox-swipe-stamp is-keep"
            data-testid="inbox-swipe-stamp-keep"
            style={{ opacity: swipe.keepOpacity }}
            aria-hidden="true"
          >
            KEEP
          </div>
        )}
        {swipe.discardOpacity > 0.02 && (
          <div
            className="inbox-swipe-stamp is-discard"
            data-testid="inbox-swipe-stamp-discard"
            style={{ opacity: swipe.discardOpacity }}
            aria-hidden="true"
          >
            DELETE
          </div>
        )}
        <LivePhotoCanvas
          photo={activePhoto}
          showBefore={effectiveShowBefore}
          blinkBus={blinkBusRef.current}
          blinkActive={blinkActiveNow}
          suppressBlink={tileCoveringStage}
          isZoomed={zoom !== "fit" && !hasNativeRegionZoom && !retinaTileEligibleEdits}
          fullResUrl={hasNativeRegionZoom || retinaTileEligibleEdits ? null : fullResUrl}
          viewportBoxRef={viewportBoxRef}
          isMobile={isMobile}
          ensurePreview={ensurePreview}
          style={transformStyle}
          testId="inbox-canvas"
        />
      </div>
    </div>
  );
});
