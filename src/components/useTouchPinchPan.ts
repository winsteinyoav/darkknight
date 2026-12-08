import { useCallback, useEffect, useRef } from "react";
import type React from "react";
import type { ZoomLevel } from "../types/darkknight";
import { shouldCommitSwipeRelease } from "./useSwipeCardPhysics";

export interface TouchPinchPanOptions {
  enabled: boolean;
  isZoomed: boolean;
  zoomLevel: ZoomLevel;
  panOffset: { x: number; y: number };
  maxPanX?: number;
  maxPanY?: number;
  /** Optional dynamic pan bounds computed for any target zoom level during live pinching. */
  getMaxPanForZoom?: (zoom: ZoomLevel) => { x: number; y: number };
  /** Optional cached viewport-size getter (e.g., ResizeObserver ref) to avoid forced layout reflows. */
  getViewportBox?: () => { width: number; height: number; left?: number } | null;
  /** Minimum numeric zoom before snapping back to `"fit"` (default 0.5). */
  minZoom?: number;
  /** Maximum numeric zoom reachable by pinch-to-zoom (default 8). */
  maxZoom?: number;
  /** Numeric zoom baseline corresponding to `"fit"` at pinch start (default 0.5). */
  fitBaseZoom?: number;
  holdDelayMs?: number;
  setZoomLevel: (level: ZoomLevel) => void;
  setPanOffset: (offset: { x: number; y: number }) => void;
  /** Optional atomic setter to update zoom + pan together without stale-closure clamping races. */
  setZoomAndPan?: (level: ZoomLevel, offset: { x: number; y: number }) => void;
  toggleZoomFit100: () => void;
  /** Fires true during active touch pinch OR zoomed 1-finger pan so CSS transitions stay disabled. */
  onInteractingChange?: (interacting: boolean) => void;
  /** Legacy alias for pinch-only state notifications. */
  onPinchStateChange?: (pinching: boolean) => void;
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

interface ActivePointer {
  x: number;
  y: number;
  isPrimary: boolean;
}

interface TouchSession {
  mode: "idle" | "single" | "hold" | "pinch";
  startX: number;
  startY: number;
  startTime: number;
  startPan: { x: number; y: number };
  pinchStartDist: number;
  pinchStartZoom: number;
  pinchStartMid: { x: number; y: number };
  pinchStartCenter: { x: number; y: number };
  pinchStartPan: { x: number; y: number };
  pinchHasCenter: boolean;
  moved: boolean;
  swipeAxis: "none" | "horizontal" | "vertical";
}

function resolveContinuousPinchZoom(
  scale: number,
  minZoom: number,
  maxZoom: number
): ZoomLevel {
  if (!Number.isFinite(scale) || scale < minZoom) return "fit";
  const clamped = Math.min(maxZoom, scale);
  return Math.round(clamped * 1000) / 1000;
}

/**
 * Pure Pointer-Events touch gesture handler for Review, Develop & Loupe viewports:
 * - Only activates for `e.pointerType === "touch"` (desktop mouse behavior untouched)
 * - Stationary press-and-hold (>= holdDelayMs) in Fit mode activates instant Before/After preview
 * - Continuous focal-point two-finger pinch-to-zoom with simultaneous two-finger pan
 * - Zero-jump handoff from 2-finger pinch to 1-finger pan and zero-lag single-finger panning
 * - Double-tap Fit↔100%, edge-tap prev/next, and horizontal swipe in Fit mode.
 */
export function useTouchPinchPan(opts: TouchPinchPanOptions) {
  const optsRef = useRef(opts);
  optsRef.current = opts;

  const pointersRef = useRef<Map<number, ActivePointer>>(new Map());
  const holdTimerRef = useRef<number | null>(null);
  const holdActiveRef = useRef(false);
  const swipeDragActiveRef = useRef(false);
  const pinchActiveRef = useRef(false);
  const interactingActiveRef = useRef(false);

  // Synchronous mirrors of zoom/pan so rapid multi-event frames (pinch -> lift 1 finger -> pan)
  // NEVER read 1-frame-stale React props.
  const liveZoomRef = useRef<ZoomLevel>(opts.zoomLevel);
  const livePanRef = useRef<{ x: number; y: number }>({ ...opts.panOffset });
  if (pointersRef.current.size === 0) {
    liveZoomRef.current = opts.zoomLevel;
    livePanRef.current = { ...opts.panOffset };
  }

  const sessionRef = useRef<TouchSession>({
    mode: "idle",
    startX: 0,
    startY: 0,
    startTime: 0,
    startPan: { x: 0, y: 0 },
    pinchStartDist: 1,
    pinchStartZoom: 1,
    pinchStartMid: { x: 0, y: 0 },
    pinchStartCenter: { x: 0, y: 0 },
    pinchStartPan: { x: 0, y: 0 },
    pinchHasCenter: false,
    moved: false,
    swipeAxis: "none",
  });
  const lastTapRef = useRef<{ time: number; x: number; y: number }>({
    time: 0,
    x: 0,
    y: 0,
  });
  const cachedEdgeRectRef = useRef<{
    target: HTMLElement;
    left: number;
    width: number;
  } | null>(null);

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
      optsRef.current.onHoldPreviewChange?.(false);
    }
  }, [clearHoldTimer]);

  const clearSwipeDrag = useCallback(() => {
    if (swipeDragActiveRef.current) {
      swipeDragActiveRef.current = false;
      optsRef.current.onSwipeDrag?.({ dx: 0, dy: 0, active: false });
    }
  }, []);

  const setPinchActive = useCallback((active: boolean) => {
    if (pinchActiveRef.current !== active) {
      pinchActiveRef.current = active;
      optsRef.current.onPinchStateChange?.(active);
    }
  }, []);

  const setInteracting = useCallback((active: boolean) => {
    if (interactingActiveRef.current !== active) {
      interactingActiveRef.current = active;
      optsRef.current.onInteractingChange?.(active);
    }
  }, []);

  const clampForZoom = useCallback(
    (x: number, y: number, targetZoom: ZoomLevel): { x: number; y: number } => {
      if (targetZoom === "fit") return { x: 0, y: 0 };
      const cur = optsRef.current;
      const dynMax = cur.getMaxPanForZoom?.(targetZoom);
      const limX = dynMax ? dynMax.x : cur.maxPanX;
      const limY = dynMax ? dynMax.y : cur.maxPanY;
      let cx = x;
      let cy = y;
      if (typeof limX === "number" && Number.isFinite(limX)) {
        const bx = Math.max(0, limX);
        cx = Math.max(-bx, Math.min(bx, cx));
      }
      if (typeof limY === "number" && Number.isFinite(limY)) {
        const by = Math.max(0, limY);
        cy = Math.max(-by, Math.min(by, cy));
      }
      return { x: Math.round(cx), y: Math.round(cy) };
    },
    []
  );

  // Safety cleanup on disable, window blur, or unmount so hold-compare never gets stuck
  useEffect(() => {
    if (!opts.enabled) {
      releaseHoldPreview();
      clearSwipeDrag();
      setPinchActive(false);
      setInteracting(false);
      pointersRef.current.clear();
      sessionRef.current.mode = "idle";
    }
  }, [clearSwipeDrag, opts.enabled, releaseHoldPreview, setInteracting, setPinchActive]);

  const resetGestures = useCallback(() => {
    releaseHoldPreview();
    clearSwipeDrag();
    setPinchActive(false);
    setInteracting(false);
    pointersRef.current.clear();
    sessionRef.current.mode = "idle";
    sessionRef.current.moved = false;
    sessionRef.current.swipeAxis = "none";
  }, [clearSwipeDrag, releaseHoldPreview, setInteracting, setPinchActive]);

  useEffect(() => {
    const onVisChange = () => {
      if (document.hidden) resetGestures();
    };
    const onResize = () => {
      cachedEdgeRectRef.current = null;
    };
    window.addEventListener("blur", resetGestures);
    window.addEventListener("resize", onResize);
    document.addEventListener("visibilitychange", onVisChange);
    return () => {
      window.removeEventListener("blur", resetGestures);
      window.removeEventListener("resize", onResize);
      document.removeEventListener("visibilitychange", onVisChange);
      releaseHoldPreview();
      clearSwipeDrag();
      setPinchActive(false);
      setInteracting(false);
    };
  }, [clearSwipeDrag, releaseHoldPreview, resetGestures, setInteracting, setPinchActive]);

  const onTouchPointerDown = useCallback(
    (e: React.PointerEvent<HTMLElement>): boolean => {
      const cur = optsRef.current;
      if (!cur.enabled || e.pointerType !== "touch") return false;

      // Only prune a ghost primary pointer (never wipe an active non-primary finger when the user
      // lifts finger #1 and places it back down to pinch again!).
      if (e.isPrimary && pointersRef.current.size > 0) {
        for (const [pid, ptr] of pointersRef.current.entries()) {
          if (ptr.isPrimary) pointersRef.current.delete(pid);
        }
      }

      if (pointersRef.current.size === 0) {
        liveZoomRef.current = cur.zoomLevel;
        livePanRef.current = { ...cur.panOffset };
      }

      pointersRef.current.set(e.pointerId, {
        x: e.clientX,
        y: e.clientY,
        isPrimary: Boolean(e.isPrimary),
      });
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // ignore in jsdom
      }

      const curZoom = liveZoomRef.current;
      const curPan = livePanRef.current;
      const isCurrentlyZoomed = curZoom !== "fit";

      if (pointersRef.current.size === 1) {
        releaseHoldPreview();
        clearSwipeDrag();
        if (isCurrentlyZoomed) {
          // Disable CSS transition BEFORE the very first pan frame so zoomed drag has 0ms lag
          setInteracting(true);
        }
        const fitBase = cur.fitBaseZoom ?? 0.5;
        sessionRef.current = {
          mode: "single",
          startX: e.clientX,
          startY: e.clientY,
          startTime: performance.now(),
          startPan: { ...curPan },
          pinchStartDist: 1,
          pinchStartZoom: curZoom === "fit" ? fitBase : curZoom,
          pinchStartMid: { x: e.clientX, y: e.clientY },
          pinchStartCenter: { x: 0, y: 0 },
          pinchStartPan: { ...curPan },
          pinchHasCenter: false,
          moved: false,
          swipeAxis: "none",
        };
        if (cur.onHoldPreviewChange && !isCurrentlyZoomed) {
          const delay = Math.max(120, cur.holdDelayMs ?? 260);
          holdTimerRef.current = window.setTimeout(() => {
            holdTimerRef.current = null;
            const s = sessionRef.current;
            if (s.mode === "single" && pointersRef.current.size === 1 && !s.moved) {
              s.mode = "hold";
              lastTapRef.current = { time: 0, x: 0, y: 0 };
              holdActiveRef.current = true;
              optsRef.current.onHoldPreviewChange?.(true);
            }
          }, delay);
        }
      } else if (pointersRef.current.size === 2) {
        releaseHoldPreview();
        clearSwipeDrag();
        const pts = Array.from(pointersRef.current.values());
        const dist = Math.max(10, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y));
        const mid = { x: (pts[0].x + pts[1].x) / 2, y: (pts[0].y + pts[1].y) / 2 };
        const rect = e.currentTarget.getBoundingClientRect();
        const hasCenter = rect.width > 40 && rect.height > 40;
        const fitBase = cur.fitBaseZoom ?? 0.5;
        sessionRef.current = {
          ...sessionRef.current,
          mode: "pinch",
          pinchStartDist: dist,
          pinchStartZoom: curZoom === "fit" ? fitBase : curZoom,
          pinchStartMid: mid,
          pinchStartCenter: hasCenter
            ? { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
            : { x: mid.x, y: mid.y },
          pinchStartPan: curZoom === "fit" ? { x: 0, y: 0 } : { ...curPan },
          pinchHasCenter: hasCenter,
          moved: true,
        };
        setPinchActive(true);
        setInteracting(true);
      }
      return true;
    },
    [clearSwipeDrag, releaseHoldPreview, setInteracting, setPinchActive]
  );

  const onTouchPointerMove = useCallback(
    (e: React.PointerEvent<HTMLElement>): boolean => {
      const existing = pointersRef.current.get(e.pointerId);
      if (e.pointerType !== "touch" || !existing) {
        return false;
      }
      pointersRef.current.set(e.pointerId, {
        x: e.clientX,
        y: e.clientY,
        isPrimary: existing.isPrimary,
      });
      const s = sessionRef.current;
      const cur = optsRef.current;

      if (s.mode === "hold") {
        // Ignore small thumb tremor while comparing Before/After
        return true;
      }

      if (s.mode === "pinch" && pointersRef.current.size >= 2) {
        const pts = Array.from(pointersRef.current.values());
        const dist = Math.max(10, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y));
        const ratio = dist / s.pinchStartDist;
        const minZoom = cur.minZoom ?? 0.5;
        const maxZoom = cur.maxZoom ?? 8;
        const targetZoom = resolveContinuousPinchZoom(s.pinchStartZoom * ratio, minZoom, maxZoom);

        let nextPan: { x: number; y: number } = { x: 0, y: 0 };
        if (targetZoom !== "fit") {
          if (s.pinchHasCenter) {
            const curMid = { x: (pts[0].x + pts[1].x) / 2, y: (pts[0].y + pts[1].y) / 2 };
            const scaleRatio = targetZoom / Math.max(0.05, s.pinchStartZoom);
            const relX = s.pinchStartMid.x - s.pinchStartCenter.x;
            const relY = s.pinchStartMid.y - s.pinchStartCenter.y;
            const rawX =
              (s.pinchStartPan.x - relX) * scaleRatio + (curMid.x - s.pinchStartCenter.x);
            const rawY =
              (s.pinchStartPan.y - relY) * scaleRatio + (curMid.y - s.pinchStartCenter.y);
            nextPan = clampForZoom(rawX, rawY, targetZoom);
          } else {
            nextPan = clampForZoom(livePanRef.current.x, livePanRef.current.y, targetZoom);
          }
        }

        liveZoomRef.current = targetZoom;
        livePanRef.current = nextPan;

        if (cur.setZoomAndPan) {
          cur.setZoomAndPan(targetZoom, nextPan);
        } else {
          if (targetZoom !== cur.zoomLevel) {
            cur.setZoomLevel(targetZoom);
          }
          cur.setPanOffset(nextPan);
        }
        return true;
      }

      if (s.mode === "single") {
        const isCurrentlyZoomed = liveZoomRef.current !== "fit";
        const dx = e.clientX - s.startX;
        const dy = e.clientY - s.startY;
        const moveThreshold = isCurrentlyZoomed ? 3 : 6;
        if (!s.moved && Math.hypot(dx, dy) > moveThreshold) {
          s.moved = true;
          clearHoldTimer();
          if (isCurrentlyZoomed) {
            // Re-anchor origin at threshold crossing so zoomed pan starts smoothly with ZERO jump
            s.startX = e.clientX;
            s.startY = e.clientY;
            s.startPan = { ...livePanRef.current };
            setInteracting(true);
            return true;
          }
        }
        if (isCurrentlyZoomed && s.moved) {
          const nextPan = clampForZoom(
            s.startPan.x + (e.clientX - s.startX),
            s.startPan.y + (e.clientY - s.startY),
            liveZoomRef.current
          );
          livePanRef.current = nextPan;
          cur.setPanOffset(nextPan);
        } else if (!isCurrentlyZoomed && s.moved && cur.onSwipeDrag) {
          // Free 2D card tracking: never lock out natural diagonal/curved one-handed thumb arcs!
          swipeDragActiveRef.current = true;
          cur.onSwipeDrag({ dx, dy, active: true });
        }
        return true;
      }
      return false;
    },
    [clampForZoom, clearHoldTimer, setInteracting]
  );

  const onTouchPointerUpOrCancel = useCallback(
    (e: React.PointerEvent<HTMLElement>): boolean => {
      if (e.pointerType !== "touch" || !pointersRef.current.has(e.pointerId)) {
        return false;
      }
      const s = sessionRef.current;
      const cur = optsRef.current;
      pointersRef.current.delete(e.pointerId);
      clearHoldTimer();
      const isCancelled = e.type === "pointercancel" || e.type === "lostpointercapture";

      if (s.mode === "hold" || isCancelled) {
        releaseHoldPreview();
        clearSwipeDrag();
        setPinchActive(false);
        if (pointersRef.current.size === 0) {
          setInteracting(false);
          sessionRef.current.mode = "idle";
        }
        return true;
      }

      const isCurrentlyZoomed = liveZoomRef.current !== "fit";

      if (s.mode === "pinch" && pointersRef.current.size < 2) {
        setPinchActive(false);
        if (pointersRef.current.size === 1 && isCurrentlyZoomed) {
          // Smoothly hand off the remaining finger to 1-finger pan using the synchronous live pan
          // (never stale React props) so there is zero jump!
          const remaining = Array.from(pointersRef.current.values())[0];
          sessionRef.current = {
            ...s,
            mode: "single",
            startX: remaining.x,
            startY: remaining.y,
            startPan: { ...livePanRef.current },
            moved: true,
          };
          setInteracting(true);
          return true;
        }
      }

      if (pointersRef.current.size === 0 && s.mode === "single") {
        const dx = e.clientX - s.startX;
        const dy = e.clientY - s.startY;
        const dt = performance.now() - s.startTime;

        const canSwipeCommit = Boolean(s.moved && !isCurrentlyZoomed && cur.onSwipeCommit);
        const willCommitSwipe = canSwipeCommit && shouldCommitSwipeRelease(dx, dy, dt);

        if (willCommitSwipe && cur.onSwipeCommit) {
          // Hand off directly from live drag position into fly-out animation without snapping back to 0!
          swipeDragActiveRef.current = false;
          cur.onSwipeCommit(dx > 0 ? "right" : "left", { dx, dy, dt });
        } else {
          clearSwipeDrag();

          if (!s.moved && dt < 300) {
            if (!isCurrentlyZoomed && cur.onEdgeTap) {
              let rectLeft = 0;
              let rectWidth = 0;
              const vpBox = cur.getViewportBox?.();
              const cached = cachedEdgeRectRef.current;
              if (vpBox && vpBox.width > 40 && typeof vpBox.left === "number") {
                rectLeft = vpBox.left;
                rectWidth = vpBox.width;
              } else if (
                cached &&
                cached.target === e.currentTarget &&
                (!vpBox || vpBox.width <= 40 || Math.abs(cached.width - vpBox.width) <= 1)
              ) {
                rectLeft = cached.left;
                rectWidth = cached.width;
              } else if (
                vpBox &&
                vpBox.width > 40 &&
                typeof window !== "undefined" &&
                Math.abs(vpBox.width - window.innerWidth) <= 1
              ) {
                rectLeft = 0;
                rectWidth = vpBox.width;
              } else {
                const rect = e.currentTarget.getBoundingClientRect();
                rectLeft = rect.left;
                rectWidth = rect.width;
                if (rectWidth > 40) {
                  cachedEdgeRectRef.current = {
                    target: e.currentTarget,
                    left: rectLeft,
                    width: rectWidth,
                  };
                }
              }
              const zone = Math.max(0.12, Math.min(0.32, cur.edgeTapZoneFraction ?? 0.22));
              if (rectWidth > 40) {
                const relX = (e.clientX - rectLeft) / rectWidth;
                if (relX <= zone) {
                  lastTapRef.current = { time: 0, x: 0, y: 0 };
                  cur.onEdgeTap("left");
                  setInteracting(false);
                  sessionRef.current.mode = "idle";
                  return true;
                }
                if (relX >= 1 - zone) {
                  lastTapRef.current = { time: 0, x: 0, y: 0 };
                  cur.onEdgeTap("right");
                  setInteracting(false);
                  sessionRef.current.mode = "idle";
                  return true;
                }
              }
            }
            const now = performance.now();
            const prev = lastTapRef.current;
            if (now - prev.time < 300 && Math.hypot(e.clientX - prev.x, e.clientY - prev.y) < 32) {
              lastTapRef.current = { time: 0, x: 0, y: 0 };
              setInteracting(false);
              cur.toggleZoomFit100();
            } else {
              lastTapRef.current = { time: now, x: e.clientX, y: e.clientY };
            }
          } else if (
            !isCurrentlyZoomed &&
            cur.onSwipeNavigate &&
            dt < 380 &&
            Math.abs(dx) > 56 &&
            Math.abs(dx) > Math.abs(dy) * 1.7
          ) {
            cur.onSwipeNavigate(dx < 0 ? 1 : -1);
          }
        }
      }

      if (pointersRef.current.size === 0) {
        setPinchActive(false);
        setInteracting(false);
        sessionRef.current.mode = "idle";
      }
      return true;
    },
    [clearHoldTimer, clearSwipeDrag, releaseHoldPreview, setInteracting, setPinchActive]
  );

  const hasActivePointers = useCallback(() => pointersRef.current.size > 0, []);

  return {
    onTouchPointerDown,
    onTouchPointerMove,
    onTouchPointerUpOrCancel,
    resetGestures,
    hasActivePointers,
  };
}
