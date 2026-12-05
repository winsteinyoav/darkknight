import { useCallback, useRef } from "react";
import type React from "react";
import type { ZoomLevel } from "../types/darkknight";

export interface TouchPinchPanOptions {
  enabled: boolean;
  isZoomed: boolean;
  zoomLevel: ZoomLevel;
  panOffset: { x: number; y: number };
  maxPanX?: number;
  maxPanY?: number;
  setZoomLevel: (level: ZoomLevel) => void;
  setPanOffset: (offset: { x: number; y: number }) => void;
  toggleZoomFit100: () => void;
  onSwipeNavigate?: (delta: -1 | 1) => void;
}

interface TouchSession {
  mode: "idle" | "single" | "pinch";
  startX: number;
  startY: number;
  startTime: number;
  startPan: { x: number; y: number };
  pinchStartDist: number;
  pinchStartZoom: number;
  moved: boolean;
}

function snapZoomLevel(scale: number): ZoomLevel {
  if (scale < 0.65) return "fit";
  if (scale < 0.85) return 0.5;
  if (scale < 1.5) return 1;
  return 2;
}

/**
 * Pure Pointer-Events touch gesture handler for Develop & Loupe viewports:
 * - Only activates for `e.pointerType === "touch"` (mouse desktop behavior 100% untouched)
 * - Two-finger pinch-to-zoom, single-finger pan when zoomed, double-tap Fit↔100%,
 *   and horizontal swipe prev/next when in Fit mode.
 */
export function useTouchPinchPan(opts: TouchPinchPanOptions) {
  const pointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const sessionRef = useRef<TouchSession>({
    mode: "idle",
    startX: 0,
    startY: 0,
    startTime: 0,
    startPan: { x: 0, y: 0 },
    pinchStartDist: 1,
    pinchStartZoom: 1,
    moved: false,
  });
  const lastTapRef = useRef<{ time: number; x: number; y: number }>({
    time: 0,
    x: 0,
    y: 0,
  });

  const onTouchPointerDown = useCallback(
    (e: React.PointerEvent<HTMLElement>): boolean => {
      if (!opts.enabled || e.pointerType !== "touch") return false;
      pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // ignore in jsdom
      }

      if (pointersRef.current.size === 1) {
        sessionRef.current = {
          mode: "single",
          startX: e.clientX,
          startY: e.clientY,
          startTime: performance.now(),
          startPan: { ...opts.panOffset },
          pinchStartDist: 1,
          pinchStartZoom: opts.zoomLevel === "fit" ? 0.5 : opts.zoomLevel,
          moved: false,
        };
      } else if (pointersRef.current.size === 2) {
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
    [opts.enabled, opts.panOffset, opts.zoomLevel]
  );

  const onTouchPointerMove = useCallback(
    (e: React.PointerEvent<HTMLElement>): boolean => {
      if (e.pointerType !== "touch" || !pointersRef.current.has(e.pointerId)) {
        return false;
      }
      pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
      const s = sessionRef.current;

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
        if (Math.hypot(dx, dy) > 8) s.moved = true;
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
        }
        return true;
      }
      return false;
    },
    [opts]
  );

  const onTouchPointerUpOrCancel = useCallback(
    (e: React.PointerEvent<HTMLElement>): boolean => {
      if (e.pointerType !== "touch" || !pointersRef.current.has(e.pointerId)) {
        return false;
      }
      const s = sessionRef.current;
      pointersRef.current.delete(e.pointerId);

      if (pointersRef.current.size === 0 && s.mode === "single") {
        const dx = e.clientX - s.startX;
        const dy = e.clientY - s.startY;
        const dt = performance.now() - s.startTime;

        if (!s.moved && dt < 300) {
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

      if (pointersRef.current.size === 0) {
        sessionRef.current.mode = "idle";
      }
      return true;
    },
    [opts]
  );

  return {
    onTouchPointerDown,
    onTouchPointerMove,
    onTouchPointerUpOrCancel,
  };
}
