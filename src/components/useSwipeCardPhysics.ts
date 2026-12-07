import React, { useEffect, useRef, useState } from "react";
import type { PhotoRecord } from "../types/darkknight";
import type { MediaCache } from "../services/mediaCache";
import type { StageZoomLevel } from "./useZoomPanViewport";

export const SWIPE_EXIT_DURATION_MS = 235;
export const SWIPE_SPRING_BACK_MS = 220;
export const SWIPE_ENTER_DURATION_MS = 180;

/**
 * Shared release-commit threshold for both touch (`useTouchPinchPan`) and desktop mouse
 * drag (`useSwipeCardPhysics`) so swipe feel is identical across devices:
 * - Distance commit: >= 68px horizontal travel regardless of vertical arc
 * - Fast flick commit: quick flick (< 320ms) >= 40px horizontal (up to ~57° diagonal)
 */
export function shouldCommitSwipeRelease(dx: number, dy: number, dt: number): boolean {
  const pastDist = Math.abs(dx) >= 68;
  const fastFlick = dt < 320 && Math.abs(dx) >= 40 && Math.abs(dx) >= Math.abs(dy) * 0.65;
  return pastDist || fastFlick;
}

interface SwipeExitState {
  photoId: string;
  dir: "left" | "right";
  targetX: number;
  targetY: number;
  tiltDeg: number;
}

export interface UseSwipeCardPhysicsOptions {
  activePhotoId: string;
  compareMode: boolean;
  showTwoUp: boolean;
  zoom: StageZoomLevel;
  nextKeepPhoto: PhotoRecord | null;
  nextDiscardPhoto: PhotoRecord | null;
  cache: MediaCache;
  viewportRef: React.RefObject<HTMLDivElement | null>;
  getViewportBox?: () => { width: number; height: number } | null;
  onSwipeKeep: () => void;
  onSwipeDiscard: () => void;
  onResetPhotoView: () => void;
}

export function useSwipeCardPhysics(opts: UseSwipeCardPhysicsOptions) {
  const {
    activePhotoId,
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
    onResetPhotoView,
  } = opts;

  const [swipeDrag, setSwipeDrag] = useState<{ dx: number; dy: number; active: boolean }>({
    dx: 0,
    dy: 0,
    active: false,
  });
  const [springBack, setSpringBack] = useState(false);
  const [swipeExit, setSwipeExit] = useState<SwipeExitState | null>(null);
  const [enteringPhotoId, setEnteringPhotoId] = useState<string | null>(null);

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
  const activePhotoIdRef = useRef(activePhotoId);
  activePhotoIdRef.current = activePhotoId;
  const onResetPhotoViewRef = useRef(onResetPhotoView);
  onResetPhotoViewRef.current = onResetPhotoView;
  const getViewportBoxRef = useRef(getViewportBox);
  getViewportBoxRef.current = getViewportBox;

  const mouseSwipeRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    startTime: number;
    dragging: boolean;
  } | null>(null);
  const suppressNextMouseClickRef = useRef(false);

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
    const vpWidth =
      getViewportBoxRef.current?.()?.width ||
      viewportRef.current?.clientWidth ||
      window.innerWidth ||
      390;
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

    pendingExitActionRef.current = () => {
      if (dir === "right") onSwipeKeepRef.current();
      else onSwipeDiscardRef.current();
    };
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
      swipeExitRef.current && swipeExitRef.current.photoId !== activePhotoId
    );
    onResetPhotoViewRef.current();
    setSwipeDrag({ dx: 0, dy: 0, active: false });
    setSpringBack(false);
    mouseSwipeRef.current = null;
    if (cameFromSwipeExit) {
      setSwipeExit(null);
      setEnteringPhotoId(activePhotoId);
      if (enterTimerRef.current !== null) window.clearTimeout(enterTimerRef.current);
      enterTimerRef.current = window.setTimeout(() => {
        enterTimerRef.current = null;
        setEnteringPhotoId((cur) => (cur === activePhotoId ? null : cur));
      }, SWIPE_ENTER_DURATION_MS + 20);
    }
  }, [activePhotoId, compareMode]);

  useEffect(() => {
    return () => {
      if (springBackTimerRef.current !== null) window.clearTimeout(springBackTimerRef.current);
      if (enterTimerRef.current !== null) window.clearTimeout(enterTimerRef.current);
      clearExitTimers();
    };
  }, []);

  const onMousePointerDown = (e: React.PointerEvent<HTMLElement>): boolean => {
    if (zoom !== "fit" || e.button !== 0 || showTwoUp) return false;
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
    return true;
  };

  const onMousePointerMove = (e: React.PointerEvent<HTMLElement>): boolean => {
    const ms = mouseSwipeRef.current;
    if (!ms || ms.pointerId !== e.pointerId || zoom !== "fit") return false;
    const dx = e.clientX - ms.startX;
    const dy = e.clientY - ms.startY;
    if (!ms.dragging && Math.hypot(dx, dy) > 8) ms.dragging = true;
    if (ms.dragging) handleSwipeDragUpdate({ dx, dy, active: true });
    return true;
  };

  const onMousePointerUp = (e: React.PointerEvent<HTMLElement>): boolean => {
    const ms = mouseSwipeRef.current;
    if (!ms || ms.pointerId !== e.pointerId) return false;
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
      if (shouldCommitSwipeRelease(dx, dy, dt)) {
        triggerSwipeExit(dx > 0 ? "right" : "left", { dx, dy, dt });
      } else {
        handleSwipeDragUpdate({ dx: 0, dy: 0, active: false });
      }
    }
    return true;
  };

  const onMousePointerCancel = (e: React.PointerEvent<HTMLElement>): boolean => {
    const ms = mouseSwipeRef.current;
    if (!ms || ms.pointerId !== e.pointerId) return false;
    mouseSwipeRef.current = null;
    if (ms.dragging) handleSwipeDragUpdate({ dx: 0, dy: 0, active: false });
    return true;
  };

  const consumeSuppressedClick = (): boolean => {
    if (!suppressNextMouseClickRef.current) return false;
    suppressNextMouseClickRef.current = false;
    return true;
  };

  const isExitingCurrent = Boolean(swipeExit && swipeExit.photoId === activePhotoId);
  const isSwappingFromExit = Boolean(swipeExit && swipeExit.photoId !== activePhotoId);
  const isCardEntering =
    (isSwappingFromExit || enteringPhotoId === activePhotoId) &&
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
    underlayPhoto && underlayPhoto.id !== activePhotoId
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

  return {
    handleSwipeDragUpdate,
    triggerSwipeExit,
    flushPendingExitCommit,
    onMousePointerDown,
    onMousePointerMove,
    onMousePointerUp,
    onMousePointerCancel,
    consumeSuppressedClick,
    isCardEntering,
    keepOpacity,
    discardOpacity,
    swipeState,
    swipeCardStyle,
    underlayUrl,
    underlayStyle,
  };
}
