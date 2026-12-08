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

export interface PendingSwipeExitInfo {
  photoId: string;
  dir: "left" | "right";
  nextPhotoId: string | null;
}

export interface SwipeCommitOptions {
  /** When true, commit the flag mutation without overriding the caller's explicit pin navigation. */
  suppressPin?: boolean;
  /** Internal hint indicating the flush was triggered by a new pointerdown on the incoming card. */
  fromPointerDown?: boolean;
}

export interface SwipeCommitResult {
  accepted: boolean;
  nextPhotoId: string | null;
}

export interface SwipePhysicsController {
  /** Returns info about any in-flight swipe exit commit, or null if idle. */
  getPendingExit: () => PendingSwipeExitInfo | null;
  /** Returns true if an exit animation commit is currently pending for `photoId`. */
  hasPendingExitFor: (photoId: string) => boolean;
  /**
   * Synchronously cancels the exit timer and immediately commits the pending swipe
   * for its locked `photoId`. Returns the flushed pending exit info, or null if none.
   */
  flushPendingExitCommit: (options?: SwipeCommitOptions) => PendingSwipeExitInfo | null;
  /**
   * Cancels any in-flight swipe exit animation & commit timers WITHOUT committing.
   * Returns true if a pending exit was cancelled, false if none was pending.
   */
  cancelPendingExit: () => boolean;
}

interface SwipeExitState {
  photoId: string;
  dir: "left" | "right";
  targetX: number;
  targetY: number;
  tiltDeg: number;
}

interface PendingExitRecord extends PendingSwipeExitInfo {
  commit: (options?: SwipeCommitOptions) => SwipeCommitResult | void;
}

export interface UseSwipeCardPhysicsOptions {
  activePhotoId: string;
  zoom: StageZoomLevel;
  nextKeepPhoto: PhotoRecord | null;
  nextDiscardPhoto: PhotoRecord | null;
  cache: MediaCache;
  viewportRef: React.RefObject<HTMLDivElement | null>;
  getViewportBox?: () => { width: number; height: number } | null;
  hasActiveTouchPointer?: () => boolean;
  swipeControllerRef?: React.MutableRefObject<SwipePhysicsController | null>;
  onSwipeKeep: (targetPhotoId: string, options?: SwipeCommitOptions) => SwipeCommitResult | void;
  onSwipeDiscard: (targetPhotoId: string, options?: SwipeCommitOptions) => SwipeCommitResult | void;
  onResetPhotoView: (options?: { preserveActiveGesture?: boolean }) => void;
}

export function useSwipeCardPhysics(opts: UseSwipeCardPhysicsOptions) {
  const {
    activePhotoId,
    zoom,
    nextKeepPhoto,
    nextDiscardPhoto,
    cache,
    viewportRef,
    getViewportBox,
    hasActiveTouchPointer,
    swipeControllerRef,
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
  const pendingExitRef = useRef<PendingExitRecord | null>(null);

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
  const nextKeepPhotoIdRef = useRef<string | null>(nextKeepPhoto?.id ?? null);
  nextKeepPhotoIdRef.current = nextKeepPhoto?.id ?? null;
  const nextDiscardPhotoIdRef = useRef<string | null>(nextDiscardPhoto?.id ?? null);
  nextDiscardPhotoIdRef.current = nextDiscardPhoto?.id ?? null;
  const onResetPhotoViewRef = useRef(onResetPhotoView);
  onResetPhotoViewRef.current = onResetPhotoView;
  const getViewportBoxRef = useRef(getViewportBox);
  getViewportBoxRef.current = getViewportBox;
  const hasActiveTouchPointerRef = useRef(hasActiveTouchPointer);
  hasActiveTouchPointerRef.current = hasActiveTouchPointer;
  const swipeControllerRefHolder = useRef(swipeControllerRef);
  swipeControllerRefHolder.current = swipeControllerRef;

  // Keep pendingExit's nextPhotoId fresh once React renders the matching activePhotoId
  if (pendingExitRef.current && pendingExitRef.current.photoId === activePhotoId) {
    pendingExitRef.current.nextPhotoId =
      pendingExitRef.current.dir === "right"
        ? nextKeepPhoto?.id ?? null
        : nextDiscardPhoto?.id ?? null;
  }

  // Rapid consecutive swipe tracking: preserves a 2nd gesture started mid-exit on pointerdown
  const flushedOnPointerDownRef = useRef(false);
  const lastFlushedPhotoIdRef = useRef<string | null>(null);
  const flushedTargetPhotoIdRef = useRef<string | null>(null);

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

  const resetFlushedTracking = () => {
    flushedOnPointerDownRef.current = false;
    lastFlushedPhotoIdRef.current = null;
    flushedTargetPhotoIdRef.current = null;
  };

  const cancelPendingExit = (): boolean => {
    const pending = pendingExitRef.current;
    clearExitTimers();
    if (!pending) return false;
    pendingExitRef.current = null;
    swipeExitRef.current = null;
    resetFlushedTracking();
    setSwipeExit(null);
    setSwipeDrag({ dx: 0, dy: 0, active: false });
    setSpringBack(false);
    return true;
  };

  const flushPendingExitCommit = (options?: SwipeCommitOptions): PendingSwipeExitInfo | null => {
    const pending = pendingExitRef.current;
    if (!pending) return null;
    pendingExitRef.current = null;
    clearExitTimers();

    const info: PendingSwipeExitInfo = {
      photoId: pending.photoId,
      dir: pending.dir,
      nextPhotoId: pending.nextPhotoId,
    };

    if (options?.fromPointerDown) {
      flushedOnPointerDownRef.current = true;
      lastFlushedPhotoIdRef.current = pending.photoId;
      flushedTargetPhotoIdRef.current = pending.nextPhotoId;
    }

    swipeExitRef.current = null;
    setSwipeExit(null);
    setSwipeDrag({ dx: 0, dy: 0, active: false });
    setSpringBack(false);

    let keepFlushed = false;
    try {
      const result = pending.commit(options);
      if (options?.fromPointerDown) {
        if (result !== undefined) {
          if (result.accepted && result.nextPhotoId && result.nextPhotoId !== pending.photoId) {
            flushedOnPointerDownRef.current = true;
            lastFlushedPhotoIdRef.current = pending.photoId;
            flushedTargetPhotoIdRef.current = result.nextPhotoId;
            info.nextPhotoId = result.nextPhotoId;
            keepFlushed = true;
          }
        } else if (pending.nextPhotoId && pending.nextPhotoId !== pending.photoId) {
          keepFlushed = true;
        }
      } else if (result?.accepted) {
        info.nextPhotoId = result.nextPhotoId;
      }
    } finally {
      if (options?.fromPointerDown && !keepFlushed) {
        resetFlushedTracking();
      }
    }
    return info;
  };

  if (swipeControllerRef) {
    swipeControllerRef.current = {
      getPendingExit: () => {
        const p = pendingExitRef.current;
        return p ? { photoId: p.photoId, dir: p.dir, nextPhotoId: p.nextPhotoId } : null;
      },
      hasPendingExitFor: (photoId: string) => pendingExitRef.current?.photoId === photoId,
      flushPendingExitCommit,
      cancelPendingExit,
    };
  }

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
    const currentId =
      flushedTargetPhotoIdRef.current &&
      activePhotoIdRef.current === lastFlushedPhotoIdRef.current
        ? flushedTargetPhotoIdRef.current
        : activePhotoIdRef.current;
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

    const nextExit: SwipeExitState = { photoId: currentId, dir, targetX, targetY, tiltDeg };
    swipeExitRef.current = nextExit;
    setSwipeDrag({ dx: startDx, dy: startDy, active: false });
    setSwipeExit(nextExit);

    const isSameTickNext =
      currentId !== activePhotoIdRef.current && currentId === flushedTargetPhotoIdRef.current;
    const nextPhotoId = isSameTickNext
      ? null
      : dir === "right"
        ? nextKeepPhotoIdRef.current
        : nextDiscardPhotoIdRef.current;

    pendingExitRef.current = {
      photoId: currentId,
      dir,
      nextPhotoId,
      commit: (commitOpts?: SwipeCommitOptions) =>
        dir === "right"
          ? onSwipeKeepRef.current(currentId, commitOpts)
          : onSwipeDiscardRef.current(currentId, commitOpts),
    };
    clearExitTimers();

    exitCommitTimerRef.current = window.setTimeout(() => {
      exitCommitTimerRef.current = null;
      const pending = pendingExitRef.current;
      if (!pending || pending.photoId !== currentId) return;
      pendingExitRef.current = null;
      pending.commit();
    }, SWIPE_EXIT_DURATION_MS);

    exitSafetyTimerRef.current = window.setTimeout(() => {
      exitSafetyTimerRef.current = null;
      if (swipeExitRef.current?.photoId === currentId) {
        swipeExitRef.current = null;
        setSwipeExit(null);
        setSwipeDrag({ dx: 0, dy: 0, active: false });
      }
    }, SWIPE_EXIT_DURATION_MS + 320);
  };

  useEffect(() => {
    const flushedViaPointerDown = flushedOnPointerDownRef.current;
    flushedOnPointerDownRef.current = false;

    // Safety backstop: if activePhotoId changed externally while a pending exit commit is still
    // scheduled for a DIFFERENT photoId, cancel the stale timer immediately!
    if (pendingExitRef.current && pendingExitRef.current.photoId !== activePhotoId) {
      pendingExitRef.current = null;
      clearExitTimers();
    }

    if (
      flushedTargetPhotoIdRef.current &&
      (activePhotoId === flushedTargetPhotoIdRef.current ||
        activePhotoId !== lastFlushedPhotoIdRef.current)
    ) {
      flushedTargetPhotoIdRef.current = null;
      lastFlushedPhotoIdRef.current = null;
    }

    // If a rapid 2nd swipe ALREADY triggered exit for this incoming activePhotoId in the same tick,
    // keep its exit animation and timer intact.
    if (swipeExitRef.current && swipeExitRef.current.photoId === activePhotoId) {
      onResetPhotoViewRef.current({ preserveActiveGesture: true });
      return;
    }

    // If activePhotoId transitioned because a new pointerdown flushed the previous exiting card,
    // preserve the active touch/mouse pointer & live drag so the 2nd swipe is never aborted!
    const hasActivePointer = Boolean(
      flushedViaPointerDown &&
        (mouseSwipeRef.current !== null || hasActiveTouchPointerRef.current?.())
    );
    if (hasActivePointer) {
      onResetPhotoViewRef.current({ preserveActiveGesture: true });
      swipeExitRef.current = null;
      setSwipeExit(null);
      setSpringBack(false);
      setEnteringPhotoId(null);
      return;
    }

    const cameFromSwipeExit = Boolean(
      swipeExitRef.current && swipeExitRef.current.photoId !== activePhotoId
    );
    onResetPhotoViewRef.current({ preserveActiveGesture: false });
    setSwipeDrag((prev) =>
      prev.dx === 0 && prev.dy === 0 && !prev.active ? prev : { dx: 0, dy: 0, active: false }
    );
    setSpringBack(false);
    mouseSwipeRef.current = null;
    if (cameFromSwipeExit) {
      swipeExitRef.current = null;
      setSwipeExit(null);
      setEnteringPhotoId(activePhotoId);
      if (enterTimerRef.current !== null) window.clearTimeout(enterTimerRef.current);
      enterTimerRef.current = window.setTimeout(() => {
        enterTimerRef.current = null;
        setEnteringPhotoId((cur) => (cur === activePhotoId ? null : cur));
      }, SWIPE_ENTER_DURATION_MS + 20);
    }
  }, [activePhotoId]);

  // Clear in-progress mouse swipe state whenever viewport zooms off "fit" (P1-10.3)
  useEffect(() => {
    if (zoom !== "fit") {
      mouseSwipeRef.current = null;
      if (
        swipeDragRef.current.active ||
        swipeDragRef.current.dx !== 0 ||
        swipeDragRef.current.dy !== 0
      ) {
        setSwipeDrag({ dx: 0, dy: 0, active: false });
      }
      setSpringBack(false);
    }
  }, [zoom]);

  useEffect(() => {
    return () => {
      if (springBackTimerRef.current !== null) window.clearTimeout(springBackTimerRef.current);
      if (enterTimerRef.current !== null) window.clearTimeout(enterTimerRef.current);
      const pending = pendingExitRef.current;
      pendingExitRef.current = null;
      swipeExitRef.current = null;
      clearExitTimers();
      if (pending) {
        // Commit any in-flight swipe exit on unmount so switching tabs within 235ms never drops it
        pending.commit({ suppressPin: true });
      }
      if (swipeControllerRefHolder.current) {
        swipeControllerRefHolder.current.current = null;
      }
    };
  }, []);

  const onMousePointerDown = (e: React.PointerEvent<HTMLElement>): boolean => {
    if (zoom !== "fit" || e.button !== 0) return false;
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
    if (zoom !== "fit") {
      if (ms.dragging) setSwipeDrag({ dx: 0, dy: 0, active: false });
      return false;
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
    cancelPendingExit,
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
