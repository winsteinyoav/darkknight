import React, { useCallback, useEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import type { PhotoRecord } from "../types/darkknight";
import type { DuplicatePhotoAssessment } from "../types/ipc";
import { DevelopRenderer, loadCachedPreviewImage } from "../engine/webglRenderer";
import {
  computeFullResUploadMaxDim,
  computeHiDpiUploadMaxDim,
  getEffectiveDpr,
} from "../engine/hidpi";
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
import { useSwipeCardPhysics } from "./useSwipeCardPhysics";
import { SafeImage } from "./SafeImage";

interface LivePhotoCanvasProps {
  photo: PhotoRecord;
  showBefore: boolean;
  showHighlightClipping?: boolean;
  blinkBus?: HighlightBlinkBus;
  blinkActive?: boolean;
  suppressBlink?: boolean;
  isZoomed?: boolean;
  fullResUrl?: string | null;
  maxDimCap?: number;
  ensurePreview: (photoId: string) => void;
  style?: React.CSSProperties;
  testId?: string;
}

const LivePhotoCanvas = React.memo<LivePhotoCanvasProps>(function LivePhotoCanvas({
  photo,
  showBefore,
  showHighlightClipping = false,
  blinkBus,
  blinkActive = false,
  suppressBlink = false,
  isZoomed = false,
  fullResUrl = null,
  maxDimCap,
  ensurePreview,
  style,
  testId,
}) {
  const cache = useMediaCache();
  const preview = usePhotoPreview(photo.id, cache);
  const dpr = getEffectiveDpr();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const rendererRef = useRef<DevelopRenderer | null>(null);
  const loadedKeyRef = useRef<string>("");
  const lastPhotoIdRef = useRef<string>("");
  const latestEditsRef = useRef(photo.edits);
  latestEditsRef.current = photo.edits;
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

  useEffect(() => {
    ensurePreview(photo.id);
  }, [ensurePreview, photo.id]);

  useEffect(() => {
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
    };
  }, []);

  // Imperative 650ms highlight blink subscription — ZERO React re-renders per tick and
  // ZERO WebGL draws while ZoomRetinaTileOverlay covers the zoomed stage!
  useEffect(() => {
    if (!blinkBus) return;
    return blinkBus.subscribe((phaseOn) => {
      if (suppressBlinkRef.current) return;
      const effectiveOn = Boolean(blinkActiveRef.current && phaseOn);
      const canvas = canvasRef.current;
      if (canvas) {
        const nextAttr = effectiveOn ? "on" : "off";
        if (canvas.dataset.highlightBlinkPhase !== nextAttr) {
          canvas.dataset.highlightBlinkPhase = nextAttr;
        }
      }
      const renderer = rendererRef.current;
      if (!renderer || !loadedKeyRef.current) return;
      lastRenderedBlinkRef.current = effectiveOn;
      renderer.render(latestEditsRef.current, latestShowBeforeRef.current, -1, {
        highlightBlinkOverlay: effectiveOn,
      });
    });
  }, [blinkBus]);

  // Keep DOM attribute & WebGL buffer synced when blinkActive or suppressBlink flips
  useEffect(() => {
    if (suppressBlink) return;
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

  useEffect(() => {
    const renderer = rendererRef.current;
    const canvas = canvasRef.current;
    const url = (isZoomed && fullResUrl?.trim()) || preview?.dataUrl?.trim() || "";
    if (lastPhotoIdRef.current !== photo.id) {
      lastPhotoIdRef.current = photo.id;
      loadedKeyRef.current = "";
      if (canvas && !url) {
        canvas.width = 1;
        canvas.height = 1;
      }
    }
    if (!renderer || !url) return;
    let cancelled = false;
    const uploadMaxDim = isZoomed
      ? computeFullResUploadMaxDim()
      : maxDimCap
        ? Math.min(maxDimCap, computeHiDpiUploadMaxDim(dpr))
        : computeHiDpiUploadMaxDim(dpr);
    const key = `${photo.id}|${url}|${uploadMaxDim}`;

    const draw = async () => {
      try {
        if (loadedKeyRef.current !== key) {
          const { img } = await loadCachedPreviewImage(url, { computeHistogram: false });
          if (cancelled || !rendererRef.current) return;
          renderer.setImage(img, uploadMaxDim, null);
          loadedKeyRef.current = key;
        }
        const effectiveOn = Boolean(
          blinkActiveRef.current &&
            !suppressBlinkRef.current &&
            (blinkBusRef.current ? blinkBusRef.current.getPhase() : showHighlightClipRef.current)
        );
        lastRenderedBlinkRef.current = effectiveOn;
        if (canvasRef.current) {
          canvasRef.current.dataset.highlightBlinkPhase = effectiveOn ? "on" : "off";
        }
        renderer.render(photo.edits, showBefore, -1, {
          highlightBlinkOverlay: effectiveOn,
        });
      } catch {
        // Ignore transient decode errors
      }
    };
    void draw();
    return () => {
      cancelled = true;
    };
  }, [dpr, fullResUrl, isZoomed, maxDimCap, photo.edits, photo.id, preview?.dataUrl, showBefore]);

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
});

export interface InboxStageCanvasProps {
  activePhoto: PhotoRecord;
  nextKeepPhoto?: PhotoRecord | null;
  nextDiscardPhoto?: PhotoRecord | null;
  comparePartnerPhoto: PhotoRecord | null;
  compareMode: boolean;
  lookOpen?: boolean;
  showBeforeExternal: boolean;
  highlightBlinkies?: boolean;
  activeAssessment: DuplicatePhotoAssessment | null;
  isBestPick: boolean;
  partnerIsBestPick: boolean;
  hasPrev: boolean;
  hasNext: boolean;
  ensurePreview: (photoId: string) => void;
  backend?: BackendService | null;
  onNavigate: (delta: -1 | 1) => void;
  onSelectComparePartner?: (photoId: string) => void;
  onSwipeKeep: () => void;
  onSwipeDiscard: () => void;
}

export const InboxStageCanvas = React.memo<InboxStageCanvasProps>(function InboxStageCanvas({
  activePhoto,
  nextKeepPhoto = null,
  nextDiscardPhoto = null,
  comparePartnerPhoto,
  compareMode,
  lookOpen = false,
  showBeforeExternal,
  highlightBlinkies = false,
  activeAssessment,
  isBestPick,
  partnerIsBestPick,
  hasPrev,
  hasNext,
  ensurePreview,
  backend = null,
  onNavigate,
  onSelectComparePartner,
  onSwipeKeep,
  onSwipeDiscard,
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
  const [edgeFlash, setEdgeFlash] = useState<"left" | "right" | null>(null);
  const [, setViewportBoxTick] = useState(0);
  const edgeFlashTimerRef = useRef<number | null>(null);
  const lastTouchTsRef = useRef(-Infinity);
  const resetGesturesRef = useRef<() => void>(() => {});

  const activePreview = usePhotoPreview(activePhoto.id, cache);
  const showTwoUp = Boolean(
    compareMode && comparePartnerPhoto && comparePartnerPhoto.id !== activePhoto.id
  );
  const twoUpCap = showTwoUp && isMobile ? 1280 : undefined;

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
    if (showTwoUp || !vp) return null;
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

  const { fullResUrl, fullResMaxDim, isLoadingFullRes, needsGoogleAuth, retryFullRes } =
    useFullResZoomUrl({
      photoId: activePhoto.id,
      isZoomed: zoom !== "fit",
      backend,
    });
  const tileSourceUrl = fullResUrl?.trim() || activePreview?.dataUrl?.trim() || "";

  const swipe = useSwipeCardPhysics({
    activePhotoId: activePhoto.id,
    compareMode,
    showTwoUp,
    zoom,
    nextKeepPhoto,
    nextDiscardPhoto,
    cache,
    viewportRef,
    getViewportBox,
    onSwipeKeep,
    onSwipeDiscard,
    onResetPhotoView: () => {
      resetView();
      setHoldBefore(false);
      resetGesturesRef.current();
    },
  });

  useEffect(() => {
    return () => {
      if (edgeFlashTimerRef.current !== null) window.clearTimeout(edgeFlashTimerRef.current);
    };
  }, []);

  const flashEdge = (side: "left" | "right") => {
    setEdgeFlash(side);
    if (edgeFlashTimerRef.current !== null) window.clearTimeout(edgeFlashTimerRef.current);
    edgeFlashTimerRef.current = window.setTimeout(() => {
      edgeFlashTimerRef.current = null;
      setEdgeFlash(null);
    }, 200);
  };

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
        flashEdge("left");
        onNavigate(-1);
      } else if (side === "right" && hasNext) {
        flashEdge("right");
        onNavigate(1);
      }
    },
    edgeTapZoneFraction: 0.22,
    onHoldPreviewChange: setHoldBefore,
  });
  resetGesturesRef.current = touchGestures.resetGestures;

  const effectiveShowBefore = showBeforeExternal || holdBefore;
  const isInteracting = isDragging || isTouchInteracting;
  const blinkActiveNow =
    highlightBlinkies && !effectiveShowBefore && !isInteracting && swipe.swipeState === "idle";
  if (!blinkBusRef.current) {
    blinkBusRef.current = createHighlightBlinkBus(blinkActiveNow);
  }
  const retinaTileEligibleEdits =
    !showTwoUp && canUseRetinaTileForEdits(activePhoto.edits, effectiveShowBefore);
  const tileCoveringStage = Boolean(
    zoom !== "fit" && tileSourceUrl && retinaTileEligibleEdits && !isInteracting
  );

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

  const transformStyle = computeZoomTransformStyle(
    zoom,
    pan,
    isInteracting || isPhotoSwitching,
    fittedCanvasBox
  );

  return (
    <div
      ref={viewportRef}
      className={`inbox-stage-viewport ${showTwoUp ? "is-two-up" : ""}`}
      data-testid="inbox-stage-viewport"
      data-hold-before={effectiveShowBefore ? "true" : "false"}
      data-highlight-blinkies={highlightBlinkies ? "on" : "off"}
      data-compare-mode={showTwoUp ? "true" : "false"}
      onPointerDown={(e) => {
        if ((e.target as HTMLElement)?.closest("button")) return;
        swipe.flushPendingExitCommit();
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
              fullResUrl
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
            {isLoadingFullRes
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

      {!showTwoUp && (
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

      {!isMobile && hasPrev && (
        <button
          type="button"
          className="stage-nav-arrow inbox-nav-arrow stage-nav-left"
          data-testid="btn-inbox-prev"
          onClick={() => onNavigate(-1)}
          aria-label="Previous item"
        >
          <ChevronLeft size={20} />
        </button>
      )}

      {isMobile && zoom === "fit" && hasPrev && (
        <div
          className={`inbox-edge-hint is-left ${edgeFlash === "left" ? "is-flashing" : ""}`}
          data-testid="inbox-edge-hint-left"
          aria-hidden="true"
        >
          <ChevronLeft size={16} />
        </div>
      )}
      {isMobile && zoom === "fit" && hasNext && (
        <div
          className={`inbox-edge-hint is-right ${edgeFlash === "right" ? "is-flashing" : ""}`}
          data-testid="inbox-edge-hint-right"
          aria-hidden="true"
        >
          <ChevronRight size={16} />
        </div>
      )}

      {/* Keep primary canvas in a stable slot across 1-Up <-> 2-Up so WebGL2 never recompiles */}
      <div
        className={`${showTwoUp ? "inbox-two-up-grid" : "inbox-single-pane"}${swipe.isCardEntering ? " is-card-entering" : ""}`}
        data-testid={showTwoUp ? "inbox-two-up-grid" : "inbox-single-pane"}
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
        <div className={showTwoUp ? "inbox-two-up-pane is-active-pane" : "inbox-single-pane"}>
          {showTwoUp && (
            <div className={`inbox-pane-badge ${isBestPick ? "is-best" : ""}`}>
              {isBestPick ? "Sharpest · Selected" : "Selected"}
            </div>
          )}
          <LivePhotoCanvas
            photo={activePhoto}
            showBefore={effectiveShowBefore}
            blinkBus={blinkBusRef.current}
            blinkActive={blinkActiveNow}
            suppressBlink={tileCoveringStage}
            isZoomed={zoom !== "fit" && !retinaTileEligibleEdits}
            fullResUrl={retinaTileEligibleEdits ? null : fullResUrl}
            maxDimCap={twoUpCap}
            ensurePreview={ensurePreview}
            style={transformStyle}
            testId="inbox-canvas"
          />
        </div>

        {showTwoUp && comparePartnerPhoto && (
          <div
            className="inbox-two-up-pane is-selectable-pane"
            role="button"
            tabIndex={0}
            aria-label={`Select ${comparePartnerPhoto.fileName}`}
            onClick={() => onSelectComparePartner?.(comparePartnerPhoto.id)}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onSelectComparePartner?.(comparePartnerPhoto.id);
              }
            }}
          >
            <div className={`inbox-pane-badge ${partnerIsBestPick ? "is-best" : ""}`}>
              {partnerIsBestPick ? "Sharpest · Tap to pick" : "Tap to pick"}
            </div>
            <LivePhotoCanvas
              photo={comparePartnerPhoto}
              showBefore={effectiveShowBefore}
              blinkBus={blinkBusRef.current}
              blinkActive={blinkActiveNow}
              maxDimCap={twoUpCap}
              ensurePreview={ensurePreview}
              style={transformStyle}
              testId="inbox-canvas-partner"
            />
          </div>
        )}
      </div>

      {!isMobile && hasNext && (
        <button
          type="button"
          className="stage-nav-arrow inbox-nav-arrow stage-nav-right"
          data-testid="btn-inbox-next"
          onClick={() => onNavigate(1)}
          aria-label="Next item"
        >
          <ChevronRight size={20} />
        </button>
      )}
    </div>
  );
});
