import { useCallback, useEffect, useRef } from "react";
import type React from "react";
import type { ZoomLevel } from "../types/darkknight";

export interface TouchPinchPanOptions {
  enabled: boolean;
  isZoomed: boolean;
  zoomLevel: ZoomLevel;
  panOffset: { x: number; y: number };
  maxPanX?: number;
  maxPanY?: number;
  holdDelayMs?: number;
  setZoomLevel: (level: ZoomLevel) => void;
  setPanOffset: (offset: { x: number; y: number }) => void;
  toggleZoomFit100: () => void;
  onSwipeNavigate?: (delta: -1 | 1) => void;
  onSwipeDrag?: (drag: { dx: number; dy: number; active: boolean }) => void;
  onSwipeCommit?: (
    direction: "right" | "left",
    release?: { dx: number; dy: number; dt: number }
  ) => void;
  onEdgeTap?: (side: "left" | "right") => void;
  edgeTapZoneFraction?: number;
  onHoldPreviewChange?: (active: boolean) => void;
}

interface TouchSession {
  mode: "idle" | "single" | "hold" | "pinch";
  startX: number;
  startY: number;
  startTime: number;
  startPan: { x: number; y: number };
  pinchStartDist: number;
  pinchStartZoom: number;
  moved: boolean;
  swipeAxis: "none" | "horizontal" | "vertical";
}

function snapZoomLevel(scale: number): ZoomLevel {
  if (scale < 0.65) return "fit";
  if (scale < 0.85) return 0.5;
  if (scale < 1.5) return 1;
  return 2;
}

/**
 * Pure Pointer-Events touch gesture handler for Develop & Loupe viewports:
 * - Only activates for `e.pointerType === "touch"` (desktop mouse behavior untouched)
 * - Stationary press-and-hold (>= holdDelayMs) activates instant Before/After preview
 * - Two-finger pinch-to-zoom, single-finger clamped pan when zoomed, double-tap
 *   Fit↔100%, and horizontal swipe prev/next when in Fit mode.
 */
export function useTouchPinchPan(opts: TouchPinchPanOptions) {
  const pointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const holdTimerRef = useRef<number | null>(null);
  const holdActiveRef = useRef(false);
  const onHoldChangeRef = useRef(opts.onHoldPreviewChange);
  onHoldChangeRef.current = opts.onHoldPreviewChange;
  const onSwipeDragRef = useRef(opts.onSwipeDrag);
  onSwipeDragRef.current = opts.onSwipeDrag;
  const swipeDragActiveRef = useRef(false);

  const sessionRef = useRef<TouchSession>({
    mode: "idle",
    startX: 0,
    startY: 0,
    startTime: 0,
    startPan: { x: 0, y: 0 },
    pinchStartDist: 1,
    pinchStartZoom: 1,
    moved: false,
    swipeAxis: "none",
  });
  const lastTapRef = useRef<{ time: number; x: number; y: number }>({
    time: 0,
    x: 0,
    y: 0,
  });

  const clearHoldTimer = useCallback(() => {
    if (holdTimerRef.current !== null) {
      window.clearTimeout(holdTimerRef.current);
      holdTimerRef.current = null;
    }
  }, []);

  const releaseHoldPreview = useCallback(() => {
    clearHoldTimer();
    if (holdActiveRef.current) {
      holdActiveRef.current = false;
      onHoldChangeRef.current?.(false);
    }
  }, [clearHoldTimer]);

  const clearSwipeDrag = useCallback(() => {
    if (swipeDragActiveRef.current) {
      swipeDragActiveRef.current = false;
      onSwipeDragRef.current?.({ dx: 0, dy: 0, active: false });
    }
  }, []);

  // Safety cleanup on disable, window blur, or unmount so hold-compare never gets stuck
  useEffect(() => {
    if (!opts.enabled) {
      releaseHoldPreview();
      clearSwipeDrag();
      pointersRef.current.clear();
      sessionRef.current.mode = "idle";
    }
  }, [clearSwipeDrag, opts.enabled, releaseHoldPreview]);

  const resetGestures = useCallback(() => {
    releaseHoldPreview();
    clearSwipeDrag();
    pointersRef.current.clear();
    sessionRef.current.mode = "idle";
    sessionRef.current.moved = false;
    sessionRef.current.swipeAxis = "none";
  }, [clearSwipeDrag, releaseHoldPreview]);

  useEffect(() => {
    const onVisChange = () => {
      if (document.hidden) resetGestures();
    };
    window.addEventListener("blur", resetGestures);
    document.addEventListener("visibilitychange", onVisChange);
    return () => {
      window.removeEventListener("blur", resetGestures);
      document.removeEventListener("visibilitychange", onVisChange);
      releaseHoldPreview();
      clearSwipeDrag();
    };
  }, [clearSwipeDrag, releaseHoldPreview, resetGestures]);

  const onTouchPointerDown = useCallback(
    (e: React.PointerEvent<HTMLElement>): boolean => {
      if (!opts.enabled || e.pointerType !== "touch") return false;
      // Prune any ghost pointers left behind if iOS dropped a pointerup/pointercancel
      if (e.isPrimary && pointersRef.current.size > 0) {
        pointersRef.current.clear();
      }
      pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // ignore in jsdom
      }

      if (pointersRef.current.size === 1) {
        releaseHoldPreview();
        clearSwipeDrag();
        sessionRef.current = {
          mode: "single",
          startX: e.clientX,
          startY: e.clientY,
          startTime: performance.now(),
          startPan: { ...opts.panOffset },
          pinchStartDist: 1,
          pinchStartZoom: opts.zoomLevel === "fit" ? 0.5 : opts.zoomLevel,
          moved: false,
          swipeAxis: "none",
        };
        if (onHoldChangeRef.current) {
          const delay = Math.max(120, opts.holdDelayMs ?? 260);
          holdTimerRef.current = window.setTimeout(() => {
            holdTimerRef.current = null;
            const cur = sessionRef.current;
            if (cur.mode === "single" && pointersRef.current.size === 1 && !cur.moved) {
              cur.mode = "hold";
              lastTapRef.current = { time: 0, x: 0, y: 0 };
              holdActiveRef.current = true;
              onHoldChangeRef.current?.(true);
            }
          }, delay);
        }
      } else if (pointersRef.current.size === 2) {
        releaseHoldPreview();
        clearSwipeDrag();
        const pts = Array.from(pointersRef.current.values());
        const dist = Math.max(10, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y));
        sessionRef.current = {
          ...sessionRef.current,
          mode: "pinch",
          pinchStartDist: dist,
          pinchStartZoom: opts.zoomLevel === "fit" ? 0.5 : opts.zoomLevel,
          moved: true,
        };
      }
      return true;
    },
    [opts.enabled, opts.holdDelayMs, opts.panOffset, opts.zoomLevel, releaseHoldPreview]
  );

  const onTouchPointerMove = useCallback(
    (e: React.PointerEvent<HTMLElement>): boolean => {
      if (e.pointerType !== "touch" || !pointersRef.current.has(e.pointerId)) {
        return false;
      }
      pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
      const s = sessionRef.current;

      if (s.mode === "hold") {
        // Ignore small thumb tremor while comparing Before/After
        return true;
      }

      if (s.mode === "pinch" && pointersRef.current.size >= 2) {
        const pts = Array.from(pointersRef.current.values());
        const dist = Math.max(10, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y));
        const ratio = dist / s.pinchStartDist;
        const targetZoom = snapZoomLevel(s.pinchStartZoom * ratio);
        if (targetZoom !== opts.zoomLevel) {
          opts.setZoomLevel(targetZoom);
        }
        return true;
      }

      if (s.mode === "single") {
        const dx = e.clientX - s.startX;
        const dy = e.clientY - s.startY;
        if (Math.hypot(dx, dy) > 6) {
          s.moved = true;
          clearHoldTimer();
        }
        if (opts.isZoomed && s.moved) {
          let nextX = s.startPan.x + dx;
          let nextY = s.startPan.y + dy;
          if (typeof opts.maxPanX === "number" && Number.isFinite(opts.maxPanX)) {
            const limX = Math.max(0, opts.maxPanX);
            nextX = Math.max(-limX, Math.min(limX, nextX));
          }
          if (typeof opts.maxPanY === "number" && Number.isFinite(opts.maxPanY)) {
            const limY = Math.max(0, opts.maxPanY);
            nextY = Math.max(-limY, Math.min(limY, nextY));
          }
          opts.setPanOffset({ x: nextX, y: nextY });
        } else if (!opts.isZoomed && s.moved && onSwipeDragRef.current) {
          // Free 2D card tracking: never lock out natural diagonal/curved one-handed thumb arcs!
          swipeDragActiveRef.current = true;
          onSwipeDragRef.current({ dx, dy, active: true });
        }
        return true;
      }
      return false;
    },
    [clearHoldTimer, opts]
  );

  const onTouchPointerUpOrCancel = useCallback(
    (e: React.PointerEvent<HTMLElement>): boolean => {
      if (e.pointerType !== "touch" || !pointersRef.current.has(e.pointerId)) {
        return false;
      }
      const s = sessionRef.current;
      pointersRef.current.delete(e.pointerId);
      clearHoldTimer();
      const isCancelled = e.type === "pointercancel" || e.type === "lostpointercapture";

      if (s.mode === "hold" || isCancelled) {
        releaseHoldPreview();
        clearSwipeDrag();
        if (pointersRef.current.size === 0) {
          sessionRef.current.mode = "idle";
        }
        return true;
      }

      if (pointersRef.current.size === 0 && s.mode === "single") {
        const dx = e.clientX - s.startX;
        const dy = e.clientY - s.startY;
        const dt = performance.now() - s.startTime;

        const canSwipeCommit = Boolean(s.moved && !opts.isZoomed && opts.onSwipeCommit);
        const pastDist = Math.abs(dx) >= 68;
        const fastFlick = dt < 320 && Math.abs(dx) >= 40 && Math.abs(dx) >= Math.abs(dy) * 0.65;
        const willCommitSwipe = canSwipeCommit && (pastDist || fastFlick);

        if (willCommitSwipe && opts.onSwipeCommit) {
          // Hand off directly from live drag position into fly-out animation without snapping back to 0!
          swipeDragActiveRef.current = false;
          opts.onSwipeCommit(dx > 0 ? "right" : "left", { dx, dy, dt });
        } else {
          clearSwipeDrag();

          if (!s.moved && dt < 300) {
            if (!opts.isZoomed && opts.onEdgeTap) {
              const rect = e.currentTarget.getBoundingClientRect();
              const zone = Math.max(0.12, Math.min(0.32, opts.edgeTapZoneFraction ?? 0.22));
              if (rect.width > 40) {
                const relX = (e.clientX - rect.left) / rect.width;
                if (relX <= zone) {
                  lastTapRef.current = { time: 0, x: 0, y: 0 };
                  opts.onEdgeTap("left");
                  sessionRef.current.mode = "idle";
                  return true;
                }
                if (relX >= 1 - zone) {
                  lastTapRef.current = { time: 0, x: 0, y: 0 };
                  opts.onEdgeTap("right");
                  sessionRef.current.mode = "idle";
                  return true;
                }
              }
            }
            const now = performance.now();
            const prev = lastTapRef.current;
            if (now - prev.time < 300 && Math.hypot(e.clientX - prev.x, e.clientY - prev.y) < 32) {
              lastTapRef.current = { time: 0, x: 0, y: 0 };
              opts.toggleZoomFit100();
            } else {
              lastTapRef.current = { time: now, x: e.clientX, y: e.clientY };
            }
          } else if (
            !opts.isZoomed &&
            opts.onSwipeNavigate &&
            dt < 380 &&
            Math.abs(dx) > 56 &&
            Math.abs(dx) > Math.abs(dy) * 1.7
          ) {
            opts.onSwipeNavigate(dx < 0 ? 1 : -1);
          }
        }
      }

      if (pointersRef.current.size === 0) {
        sessionRef.current.mode = "idle";
      }
      return true;
    },
    [clearHoldTimer, clearSwipeDrag, opts, releaseHoldPreview]
  );

  return {
    onTouchPointerDown,
    onTouchPointerMove,
    onTouchPointerUpOrCancel,
    resetGestures,
  };
}
