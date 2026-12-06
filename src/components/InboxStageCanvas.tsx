import React, { useEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import type { PhotoRecord } from "../types/darkknight";
import type { DuplicatePhotoAssessment } from "../types/ipc";
import { DevelopRenderer, loadCachedPreviewImage } from "../engine/webglRenderer";
import { computeHiDpiUploadMaxDim, getEffectiveDpr } from "../engine/hidpi";
import { usePhotoPreview } from "../services/mediaCache";
import { useMediaCache } from "../store/useDarkKnightStore";
import { useViewportMode } from "../hooks/useViewportMode";
import {
  clampPanOffset,
  computeZoomTransformStyle,
  useZoomPanViewport,
} from "./useZoomPanViewport";
import { useTouchPinchPan } from "./useTouchPinchPan";

interface LivePhotoCanvasProps {
  photo: PhotoRecord;
  showBefore: boolean;
  maxDimCap?: number;
  ensurePreview: (photoId: string) => void;
  style?: React.CSSProperties;
  testId?: string;
}

const LivePhotoCanvas: React.FC<LivePhotoCanvasProps> = ({
  photo,
  showBefore,
  maxDimCap,
  ensurePreview,
  style,
  testId,
}) => {
  const cache = useMediaCache();
  const preview = usePhotoPreview(photo.id, cache);
  const dpr = getEffectiveDpr();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const rendererRef = useRef<DevelopRenderer | null>(null);
  const loadedKeyRef = useRef<string>("");
  const lastPhotoIdRef = useRef<string>("");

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

  useEffect(() => {
    const renderer = rendererRef.current;
    const canvas = canvasRef.current;
    const url = preview?.dataUrl?.trim() || "";
    if (lastPhotoIdRef.current !== photo.id) {
      lastPhotoIdRef.current = photo.id;
      loadedKeyRef.current = "";
      if (canvas && !url) {
        // Clear previous frame immediately so stale pixels never ghost behind new HUD pills
        canvas.width = 1;
        canvas.height = 1;
      }
    }
    if (!renderer || !url) return;
    let cancelled = false;
    const key = `${photo.id}|${url}`;
    const uploadMaxDim = maxDimCap
      ? Math.min(maxDimCap, computeHiDpiUploadMaxDim(dpr))
      : computeHiDpiUploadMaxDim(dpr);

    const draw = async () => {
      try {
        if (loadedKeyRef.current !== key) {
          const { img, sourceHistogram } = await loadCachedPreviewImage(url);
          if (cancelled || !rendererRef.current) return;
          renderer.setImage(img, uploadMaxDim, sourceHistogram);
          loadedKeyRef.current = key;
        }
        renderer.render(photo.edits, showBefore);
      } catch {
        // Ignore transient decode errors
      }
    };
    void draw();
    return () => {
      cancelled = true;
    };
  }, [dpr, maxDimCap, photo.edits, photo.id, preview?.dataUrl, showBefore]);

  return (
    <canvas
      ref={canvasRef}
      className="inbox-stage-canvas"
      data-testid={testId}
      data-photo-id={photo.id}
      data-show-before={showBefore ? "true" : "false"}
      style={style}
      aria-label={photo.fileName}
    />
  );
};

export interface InboxStageCanvasProps {
  activePhoto: PhotoRecord;
  comparePartnerPhoto: PhotoRecord | null;
  compareMode: boolean;
  showBeforeExternal: boolean;
  activeAssessment: DuplicatePhotoAssessment | null;
  partnerAssessment: DuplicatePhotoAssessment | null;
  isBestPick: boolean;
  partnerIsBestPick: boolean;
  hasPrev: boolean;
  hasNext: boolean;
  ensurePreview: (photoId: string) => void;
  onNavigate: (delta: -1 | 1) => void;
  onSelectComparePartner?: (photoId: string) => void;
  onSwipeKeep: () => void;
  onSwipeDiscard: () => void;
}

export const InboxStageCanvas: React.FC<InboxStageCanvasProps> = ({
  activePhoto,
  comparePartnerPhoto,
  compareMode,
  showBeforeExternal,
  activeAssessment,
  partnerAssessment: _partnerAssessment,
  isBestPick,
  partnerIsBestPick,
  hasPrev,
  hasNext,
  ensurePreview,
  onNavigate,
  onSelectComparePartner,
  onSwipeKeep,
  onSwipeDiscard,
}) => {
  const { isMobile } = useViewportMode();
  const [holdBefore, setHoldBefore] = useState(false);
  const [swipeDrag, setSwipeDrag] = useState<{ dx: number; dy: number; active: boolean }>({
    dx: 0,
    dy: 0,
    active: false,
  });
  const [edgeFlash, setEdgeFlash] = useState<"left" | "right" | null>(null);
  const edgeFlashTimerRef = useRef<number | null>(null);
  const lastTouchTsRef = useRef(0);
  const resetGesturesRef = useRef<() => void>(() => {});
  const { zoom, pan, isDragging, setZoom, setPan, toggleFit100, resetView, createHandlers } =
    useZoomPanViewport("fit");
  const zoomHandlers = createHandlers();

  useEffect(() => {
    resetView();
    setHoldBefore(false);
    setSwipeDrag({ dx: 0, dy: 0, active: false });
    resetGesturesRef.current();
  }, [activePhoto.id, compareMode, resetView]);

  useEffect(() => {
    return () => {
      if (edgeFlashTimerRef.current !== null) {
        window.clearTimeout(edgeFlashTimerRef.current);
      }
    };
  }, []);

  const flashEdge = (side: "left" | "right") => {
    setEdgeFlash(side);
    if (edgeFlashTimerRef.current !== null) {
      window.clearTimeout(edgeFlashTimerRef.current);
    }
    edgeFlashTimerRef.current = window.setTimeout(() => {
      edgeFlashTimerRef.current = null;
      setEdgeFlash(null);
    }, 200);
  };

  const touchGestures = useTouchPinchPan({
    enabled: true,
    isZoomed: zoom !== "fit",
    zoomLevel: zoom,
    panOffset: pan,
    maxPanX: zoom === 2 ? 900 : 480,
    maxPanY: zoom === 2 ? 900 : 480,
    setZoomLevel: (lvl) => {
      const mapped = lvl === 0.5 ? 1 : lvl;
      if (mapped !== zoom) setZoom(mapped);
    },
    setPanOffset: (next) => setPan(clampPanOffset(next, zoom)),
    toggleZoomFit100: toggleFit100,
    onSwipeDrag: setSwipeDrag,
    onSwipeCommit: (dir) => {
      setSwipeDrag({ dx: 0, dy: 0, active: false });
      try {
        navigator.vibrate?.(10);
      } catch {
        // ignore
      }
      if (dir === "right") onSwipeKeep();
      else onSwipeDiscard();
    },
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
  const transformStyle = computeZoomTransformStyle(zoom, pan, isDragging);
  const showTwoUp = Boolean(
    compareMode && comparePartnerPhoto && comparePartnerPhoto.id !== activePhoto.id
  );
  const twoUpCap = showTwoUp && isMobile ? 1280 : undefined;

  const keepOpacity =
    swipeDrag.active && swipeDrag.dx > 14
      ? Math.min(1, (swipeDrag.dx - 14) / 56)
      : 0;
  const discardOpacity =
    swipeDrag.active && swipeDrag.dx < -14
      ? Math.min(1, (-swipeDrag.dx - 14) / 56)
      : 0;
  const cardTiltDeg = Math.max(-14, Math.min(14, swipeDrag.dx / 22));
  const swipeCardStyle: React.CSSProperties | undefined =
    zoom === "fit" && (swipeDrag.active || swipeDrag.dx !== 0 || swipeDrag.dy !== 0)
      ? {
          transform: `translate3d(${swipeDrag.dx}px, ${Math.round(swipeDrag.dy * 0.55)}px, 0) rotate(${cardTiltDeg.toFixed(2)}deg)`,
          transition: swipeDrag.active
            ? "none"
            : "transform 180ms cubic-bezier(0.22, 1, 0.36, 1)",
        }
      : undefined;

  return (
    <div
      className={`inbox-stage-viewport ${showTwoUp ? "is-two-up" : ""}`}
      data-testid="inbox-stage-viewport"
      data-hold-before={effectiveShowBefore ? "true" : "false"}
      data-compare-mode={showTwoUp ? "true" : "false"}
      onPointerDown={(e) => {
        if ((e.target as HTMLElement)?.closest("button")) return;
        if (e.pointerType === "touch") {
          lastTouchTsRef.current = performance.now();
          touchGestures.onTouchPointerDown(e);
          return;
        }
        zoomHandlers.onPointerDown(e);
      }}
      onPointerMove={(e) => {
        if (e.pointerType === "touch") {
          touchGestures.onTouchPointerMove(e);
          return;
        }
        zoomHandlers.onPointerMove(e);
      }}
      onPointerUp={(e) => {
        if (e.pointerType === "touch") {
          lastTouchTsRef.current = performance.now();
          touchGestures.onTouchPointerUpOrCancel(e);
          return;
        }
        zoomHandlers.onPointerUp(e);
      }}
      onPointerCancel={(e) => {
        if (e.pointerType === "touch") {
          lastTouchTsRef.current = performance.now();
          touchGestures.onTouchPointerUpOrCancel(e);
          return;
        }
        zoomHandlers.onPointerCancel(e);
      }}
      onLostPointerCapture={(e) => {
        if (e.pointerType === "touch") touchGestures.onTouchPointerUpOrCancel(e);
        else zoomHandlers.onPointerCancel(e);
      }}
      onClick={(e) => {
        if (isMobile || performance.now() - lastTouchTsRef.current < 500) return;
        zoomHandlers.onClick(e);
      }}
      onWheel={zoomHandlers.onWheel}
      onContextMenu={(e) => {
        if (isMobile || window.matchMedia?.("(pointer: coarse)").matches) {
          e.preventDefault();
        }
      }}
    >
      {effectiveShowBefore && (
        <div className="inbox-before-pill" data-testid="inbox-before-badge">
          ORIGINAL (BEFORE AUTO)
        </div>
      )}

      {!isMobile && hasPrev && (
        <button
          type="button"
          className="stage-nav-arrow stage-nav-left"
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
        className={showTwoUp ? "inbox-two-up-grid" : "inbox-single-pane"}
        data-testid={showTwoUp ? "inbox-two-up-grid" : "inbox-single-pane"}
        style={swipeCardStyle}
      >
        {keepOpacity > 0.02 && (
          <div
            className="inbox-swipe-stamp is-keep"
            data-testid="inbox-swipe-stamp-keep"
            style={{ opacity: keepOpacity }}
            aria-hidden="true"
          >
            KEEP
          </div>
        )}
        {discardOpacity > 0.02 && (
          <div
            className="inbox-swipe-stamp is-discard"
            data-testid="inbox-swipe-stamp-discard"
            style={{ opacity: discardOpacity }}
            aria-hidden="true"
          >
            SKIP
          </div>
        )}
        <div className={showTwoUp ? "inbox-two-up-pane is-active-pane" : "inbox-single-pane"}>
          {showTwoUp ? (
            <div className={`inbox-pane-badge ${isBestPick ? "is-best" : ""}`}>
              {isBestPick ? "Sharpest · Selected" : "Selected"}
            </div>
          ) : (
            <div className="inbox-hud-pills">
              {activePhoto.flag === "pick" && (
                <span className="inbox-hud-pill is-kept">Kept</span>
              )}
              {activePhoto.flag === "reject" && (
                <span
                  className="inbox-hud-pill is-discarded"
                  data-testid="inbox-discarded-pill"
                >
                  Skipped
                </span>
              )}
              {activeAssessment?.tags.slice(0, 2).map((tag) => (
                <span key={tag.id} className={`inbox-hud-pill is-${tag.severity}`}>
                  {tag.label}
                </span>
              ))}
            </div>
          )}
          <LivePhotoCanvas
            photo={activePhoto}
            showBefore={effectiveShowBefore}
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
          className="stage-nav-arrow stage-nav-right"
          data-testid="btn-inbox-next"
          onClick={() => onNavigate(1)}
          aria-label="Next item"
        >
          <ChevronRight size={20} />
        </button>
      )}
    </div>
  );
};
