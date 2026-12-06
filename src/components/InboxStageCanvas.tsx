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
import { SafeImage } from "./SafeImage";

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
  nextKeepPhoto?: PhotoRecord | null;
  nextDiscardPhoto?: PhotoRecord | null;
  isCleanupMode?: boolean;
  isDeleteAction?: boolean;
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

interface SwipeExitState {
  photoId: string;
  dir: "left" | "right";
  targetX: number;
  targetY: number;
  tiltDeg: number;
}

const SWIPE_EXIT_DURATION_MS = 235;
const SWIPE_SPRING_BACK_MS = 220;
const SWIPE_ENTER_DURATION_MS = 180;

export const InboxStageCanvas: React.FC<InboxStageCanvasProps> = ({
  activePhoto,
  nextKeepPhoto = null,
  nextDiscardPhoto = null,
  isCleanupMode = false,
  isDeleteAction = isCleanupMode,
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
  const cache = useMediaCache();
  const { isMobile } = useViewportMode();
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const [holdBefore, setHoldBefore] = useState(false);
  const [swipeDrag, setSwipeDrag] = useState<{ dx: number; dy: number; active: boolean }>({
    dx: 0,
    dy: 0,
    active: false,
  });
  const [springBack, setSpringBack] = useState(false);
  const [swipeExit, setSwipeExit] = useState<SwipeExitState | null>(null);
  const [enteringPhotoId, setEnteringPhotoId] = useState<string | null>(null);
  const [edgeFlash, setEdgeFlash] = useState<"left" | "right" | null>(null);

  const edgeFlashTimerRef = useRef<number | null>(null);
  const springBackTimerRef = useRef<number | null>(null);
  const enterTimerRef = useRef<number | null>(null);
  const exitCommitTimerRef = useRef<number | null>(null);
  const exitSafetyTimerRef = useRef<number | null>(null);
  const pendingExitActionRef = useRef<(() => void) | null>(null);
  const swipeDragRef = useRef(swipeDrag);
  swipeDragRef.current = swipeDrag;
  const swipeExitRef = useRef(swipeExit);
  swipeExitRef.current = swipeExit;
  const onSwipeKeepRef = useRef(onSwipeKeep);
  onSwipeKeepRef.current = onSwipeKeep;
  const onSwipeDiscardRef = useRef(onSwipeDiscard);
  onSwipeDiscardRef.current = onSwipeDiscard;
  const activePhotoIdRef = useRef(activePhoto.id);
  activePhotoIdRef.current = activePhoto.id;

  const mouseSwipeRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    startTime: number;
    dragging: boolean;
  } | null>(null);
  const suppressNextMouseClickRef = useRef(false);

  const lastTouchTsRef = useRef(0);
  const resetGesturesRef = useRef<() => void>(() => {});
  const { zoom, pan, isDragging, setZoom, setPan, toggleFit100, resetView, createHandlers } =
    useZoomPanViewport("fit");
  const zoomHandlers = createHandlers();

  const clearExitTimers = () => {
    if (exitCommitTimerRef.current !== null) {
      window.clearTimeout(exitCommitTimerRef.current);
      exitCommitTimerRef.current = null;
    }
    if (exitSafetyTimerRef.current !== null) {
      window.clearTimeout(exitSafetyTimerRef.current);
      exitSafetyTimerRef.current = null;
    }
  };

  const flushPendingExitCommit = () => {
    const fn = pendingExitActionRef.current;
    if (!fn) return;
    pendingExitActionRef.current = null;
    clearExitTimers();
    fn();
  };

  const handleSwipeDragUpdate = (next: { dx: number; dy: number; active: boolean }) => {
    const prev = swipeDragRef.current;
    if (!next.active && prev.active && (Math.abs(prev.dx) > 2 || Math.abs(prev.dy) > 2)) {
      setSpringBack(true);
      if (springBackTimerRef.current !== null) window.clearTimeout(springBackTimerRef.current);
      springBackTimerRef.current = window.setTimeout(() => {
        springBackTimerRef.current = null;
        setSpringBack(false);
      }, SWIPE_SPRING_BACK_MS + 20);
    } else if (next.active) {
      if (springBackTimerRef.current !== null) {
        window.clearTimeout(springBackTimerRef.current);
        springBackTimerRef.current = null;
      }
      setSpringBack(false);
    }
    setSwipeDrag(next);
  };

  const triggerSwipeExit = (
    dir: "left" | "right",
    release?: { dx: number; dy: number; dt: number }
  ) => {
    const currentId = activePhotoIdRef.current;
    if (swipeExitRef.current?.photoId === currentId) return;

    if (springBackTimerRef.current !== null) {
      window.clearTimeout(springBackTimerRef.current);
      springBackTimerRef.current = null;
    }
    setSpringBack(false);

    try {
      navigator.vibrate?.(10);
    } catch {
      // ignore
    }

    const startDx = release?.dx ?? swipeDragRef.current.dx;
    const startDy = release?.dy ?? swipeDragRef.current.dy;
    const vpWidth = viewportRef.current?.clientWidth || window.innerWidth || 390;
    const sign = dir === "right" ? 1 : -1;
    const targetX = sign * Math.max(Math.round(vpWidth * 0.95), Math.abs(startDx) + 260, 360);
    const targetY = Math.round(startDy * 0.65) + 32;
    const baseTilt = Math.max(-14, Math.min(14, startDx / 22));
    const tiltDeg =
      sign > 0
        ? Math.max(16, Math.min(24, baseTilt + 10))
        : Math.min(-16, Math.max(-24, baseTilt - 10));

    setSwipeDrag({ dx: startDx, dy: startDy, active: false });
    setSwipeExit({ photoId: currentId, dir, targetX, targetY, tiltDeg });

    const commitAction = () => {
      if (dir === "right") onSwipeKeepRef.current();
      else onSwipeDiscardRef.current();
    };
    pendingExitActionRef.current = commitAction;
    clearExitTimers();

    exitCommitTimerRef.current = window.setTimeout(() => {
      exitCommitTimerRef.current = null;
      const fn = pendingExitActionRef.current;
      pendingExitActionRef.current = null;
      fn?.();
    }, SWIPE_EXIT_DURATION_MS);

    exitSafetyTimerRef.current = window.setTimeout(() => {
      exitSafetyTimerRef.current = null;
      if (swipeExitRef.current?.photoId === currentId) {
        setSwipeExit(null);
        setSwipeDrag({ dx: 0, dy: 0, active: false });
      }
    }, SWIPE_EXIT_DURATION_MS + 320);
  };

  useEffect(() => {
    const cameFromSwipeExit = Boolean(
      swipeExitRef.current && swipeExitRef.current.photoId !== activePhoto.id
    );
    resetView();
    setHoldBefore(false);
    setSwipeDrag({ dx: 0, dy: 0, active: false });
    setSpringBack(false);
    mouseSwipeRef.current = null;
    if (cameFromSwipeExit) {
      setSwipeExit(null);
      setEnteringPhotoId(activePhoto.id);
      if (enterTimerRef.current !== null) window.clearTimeout(enterTimerRef.current);
      enterTimerRef.current = window.setTimeout(() => {
        enterTimerRef.current = null;
        setEnteringPhotoId((cur) => (cur === activePhoto.id ? null : cur));
      }, SWIPE_ENTER_DURATION_MS + 20);
    }
    resetGesturesRef.current();
  }, [activePhoto.id, compareMode, resetView]);

  useEffect(() => {
    return () => {
      if (edgeFlashTimerRef.current !== null) window.clearTimeout(edgeFlashTimerRef.current);
      if (springBackTimerRef.current !== null) window.clearTimeout(springBackTimerRef.current);
      if (enterTimerRef.current !== null) window.clearTimeout(enterTimerRef.current);
      clearExitTimers();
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
    onSwipeDrag: handleSwipeDragUpdate,
    onSwipeCommit: triggerSwipeExit,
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

  const isExitingCurrent = Boolean(swipeExit && swipeExit.photoId === activePhoto.id);
  const isSwappingFromExit = Boolean(swipeExit && swipeExit.photoId !== activePhoto.id);
  const isCardEntering =
    (isSwappingFromExit || enteringPhotoId === activePhoto.id) &&
    !swipeDrag.active &&
    !isExitingCurrent;

  const keepOpacity = isExitingCurrent
    ? swipeExit!.dir === "right"
      ? 1
      : 0
    : swipeDrag.active && swipeDrag.dx > 14
      ? Math.min(1, (swipeDrag.dx - 14) / 56)
      : 0;
  const discardOpacity = isExitingCurrent
    ? swipeExit!.dir === "left"
      ? 1
      : 0
    : swipeDrag.active && swipeDrag.dx < -14
      ? Math.min(1, (-swipeDrag.dx - 14) / 56)
      : 0;

  const cardTiltDeg = Math.max(-14, Math.min(14, swipeDrag.dx / 22));
  const swipeState = isExitingCurrent
    ? `exiting-${swipeExit!.dir}`
    : swipeDrag.active
      ? "dragging"
      : springBack
        ? "spring-back"
        : "idle";

  const swipeCardStyle: React.CSSProperties | undefined =
    zoom !== "fit"
      ? undefined
      : isExitingCurrent
        ? {
            transform: `translate3d(${swipeExit!.targetX}px, ${swipeExit!.targetY}px, 0) rotate(${swipeExit!.tiltDeg.toFixed(1)}deg) scale(0.94)`,
            opacity: 0,
            transition: `transform ${SWIPE_EXIT_DURATION_MS}ms cubic-bezier(0.2, 0.85, 0.32, 1), opacity ${SWIPE_EXIT_DURATION_MS - 65}ms ease-in 65ms`,
            willChange: "transform, opacity",
          }
        : swipeDrag.active
          ? {
              transform: `translate3d(${swipeDrag.dx}px, ${Math.round(swipeDrag.dy * 0.55)}px, 0) rotate(${cardTiltDeg.toFixed(2)}deg)`,
              transition: "none",
              willChange: "transform",
            }
          : springBack
            ? {
                transform: "translate3d(0px, 0px, 0) rotate(0deg)",
                transition: `transform ${SWIPE_SPRING_BACK_MS}ms cubic-bezier(0.22, 1, 0.36, 1)`,
                willChange: "transform",
              }
            : undefined;

  const showUnderlay =
    !showTwoUp &&
    zoom === "fit" &&
    (isExitingCurrent || (swipeDrag.active && Math.abs(swipeDrag.dx) > 6));
  const underlayPhoto = showUnderlay
    ? (isExitingCurrent ? swipeExit!.dir === "right" : swipeDrag.dx >= 0)
      ? nextKeepPhoto
      : nextDiscardPhoto
    : null;
  const underlayUrl =
    underlayPhoto && underlayPhoto.id !== activePhoto.id
      ? cache.getPreview(underlayPhoto.id)?.dataUrl ??
        cache.getThumbnail(underlayPhoto.id)?.dataUrl ??
        null
      : null;
  const dragProgress = isExitingCurrent ? 1 : Math.min(1, Math.abs(swipeDrag.dx) / 140);
  const underlayStyle: React.CSSProperties | undefined = underlayUrl
    ? {
        transform: `scale(${(0.94 + dragProgress * 0.055).toFixed(3)})`,
        opacity: Number((0.38 + dragProgress * 0.52).toFixed(3)),
        transition: isExitingCurrent
          ? `transform ${SWIPE_EXIT_DURATION_MS}ms cubic-bezier(0.22, 1, 0.36, 1), opacity ${SWIPE_EXIT_DURATION_MS}ms ease-out`
          : "none",
      }
    : undefined;

  return (
    <div
      ref={viewportRef}
      className={`inbox-stage-viewport ${showTwoUp ? "is-two-up" : ""}`}
      data-testid="inbox-stage-viewport"
      data-hold-before={effectiveShowBefore ? "true" : "false"}
      data-compare-mode={showTwoUp ? "true" : "false"}
      onPointerDown={(e) => {
        if ((e.target as HTMLElement)?.closest("button")) return;
        if (pendingExitActionRef.current) {
          flushPendingExitCommit();
        }
        if (e.pointerType === "touch") {
          lastTouchTsRef.current = performance.now();
          touchGestures.onTouchPointerDown(e);
          return;
        }
        if (zoom === "fit" && e.button === 0 && !showTwoUp) {
          mouseSwipeRef.current = {
            pointerId: e.pointerId,
            startX: e.clientX,
            startY: e.clientY,
            startTime: performance.now(),
            dragging: false,
          };
          try {
            e.currentTarget.setPointerCapture?.(e.pointerId);
          } catch {
            // ignore
          }
          return;
        }
        zoomHandlers.onPointerDown(e);
      }}
      onPointerMove={(e) => {
        if (e.pointerType === "touch") {
          touchGestures.onTouchPointerMove(e);
          return;
        }
        const ms = mouseSwipeRef.current;
        if (ms && ms.pointerId === e.pointerId && zoom === "fit") {
          const dx = e.clientX - ms.startX;
          const dy = e.clientY - ms.startY;
          if (!ms.dragging && Math.hypot(dx, dy) > 8) {
            ms.dragging = true;
          }
          if (ms.dragging) {
            handleSwipeDragUpdate({ dx, dy, active: true });
          }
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
        const ms = mouseSwipeRef.current;
        if (ms && ms.pointerId === e.pointerId) {
          mouseSwipeRef.current = null;
          try {
            e.currentTarget.releasePointerCapture?.(e.pointerId);
          } catch {
            // ignore
          }
          if (ms.dragging) {
            suppressNextMouseClickRef.current = true;
            window.setTimeout(() => {
              suppressNextMouseClickRef.current = false;
            }, 0);
            const dx = e.clientX - ms.startX;
            const dy = e.clientY - ms.startY;
            const dt = performance.now() - ms.startTime;
            const pastDist = Math.abs(dx) >= 68;
            const fastFlick =
              dt < 320 && Math.abs(dx) >= 40 && Math.abs(dx) >= Math.abs(dy) * 0.65;
            if (pastDist || fastFlick) {
              triggerSwipeExit(dx > 0 ? "right" : "left", { dx, dy, dt });
            } else {
              handleSwipeDragUpdate({ dx: 0, dy: 0, active: false });
            }
          }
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
        const ms = mouseSwipeRef.current;
        if (ms && ms.pointerId === e.pointerId) {
          mouseSwipeRef.current = null;
          if (ms.dragging) {
            handleSwipeDragUpdate({ dx: 0, dy: 0, active: false });
          }
          return;
        }
        zoomHandlers.onPointerCancel(e);
      }}
      onLostPointerCapture={(e) => {
        if (e.pointerType === "touch") {
          touchGestures.onTouchPointerUpOrCancel(e);
          return;
        }
        const ms = mouseSwipeRef.current;
        if (ms && ms.pointerId === e.pointerId) {
          mouseSwipeRef.current = null;
          if (ms.dragging) {
            handleSwipeDragUpdate({ dx: 0, dy: 0, active: false });
          }
          return;
        }
        zoomHandlers.onPointerCancel(e);
      }}
      onClick={(e) => {
        if (suppressNextMouseClickRef.current) {
          suppressNextMouseClickRef.current = false;
          return;
        }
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
      {underlayUrl && (
        <div
          className="inbox-underlay-card"
          data-testid="inbox-underlay-card"
          style={underlayStyle}
          aria-hidden="true"
        >
          <SafeImage
            src={underlayUrl}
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
        className={`${showTwoUp ? "inbox-two-up-grid" : "inbox-single-pane"}${isCardEntering ? " is-card-entering" : ""}`}
        data-testid={showTwoUp ? "inbox-two-up-grid" : "inbox-single-pane"}
        data-swipe-state={swipeState}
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
            {isDeleteAction ? "DELETE" : "SKIP"}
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
                  {isDeleteAction ? "To Delete" : "Skipped"}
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
