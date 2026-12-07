import React, { useCallback, useRef, useState } from "react";

export type StageZoomLevel = "fit" | number;

/**
 * Stage zoom range:
 * - `"fit"` renders at CSS `scale(1)`.
 * - Numeric `zoom` in `[0.54, 8]` renders at CSS `scale(zoom * 2)` (`1.08×` → `16×` relative to Fit),
 *   so `zoom = 1` is 2× Fit (~1:1 on mobile), `zoom = 2` is 4× Fit, `zoom = 4` is 8× Fit,
 *   and `zoom = 8` is 16× Fit (deep pattern/pixel inspection well past 1:1 on any screen).
 */
export const MIN_STAGE_ZOOM = 0.54;
export const MAX_STAGE_ZOOM = 8;

export interface PanOffset {
  x: number;
  y: number;
}

export interface ViewportBox {
  width: number;
  height: number;
}

export interface ZoomPanHandlers {
  onPointerDown: (e: React.PointerEvent<HTMLElement>) => void;
  onPointerMove: (e: React.PointerEvent<HTMLElement>) => void;
  onPointerUp: (e: React.PointerEvent<HTMLElement>) => void;
  onPointerCancel: (e: React.PointerEvent<HTMLElement>) => void;
  onClick: (e: React.MouseEvent<HTMLElement>) => void;
  onWheel: (e: React.WheelEvent<HTMLElement>) => void;
}

export function clampStageZoom(zoom: StageZoomLevel): StageZoomLevel {
  if (zoom === "fit" || typeof zoom !== "number" || !Number.isFinite(zoom)) return "fit";
  if (zoom < MIN_STAGE_ZOOM) return "fit";
  const clamped = Math.min(MAX_STAGE_ZOOM, zoom);
  return Math.round(clamped * 1000) / 1000;
}

export function stageZoomToCssScale(zoom: StageZoomLevel): number {
  if (zoom === "fit" || typeof zoom !== "number" || !Number.isFinite(zoom)) return 1;
  return Math.max(1, zoom * 2);
}

export function stepStageZoom(zoom: StageZoomLevel, dir: 1 | -1): StageZoomLevel {
  const cur = zoom === "fit" ? 0.5 : zoom;
  if (dir > 0) {
    const next = zoom === "fit" ? 1 : cur * 1.45;
    return clampStageZoom(next);
  }
  const next = cur / 1.45;
  return next < MIN_STAGE_ZOOM ? "fit" : clampStageZoom(next);
}

export function computeStageMaxPan(
  zoom: StageZoomLevel,
  viewport?: ViewportBox | null
): { x: number; y: number } {
  if (zoom === "fit") return { x: 0, y: 0 };
  const scale = stageZoomToCssScale(zoom);
  if (viewport && viewport.width > 40 && viewport.height > 40) {
    const overX = Math.max(0, ((scale - 1) * viewport.width) / 2);
    const overY = Math.max(0, ((scale - 1) * viewport.height) / 2);
    return {
      x: Math.round(Math.max(160, overX + 48)),
      y: Math.round(Math.max(160, overY + 48)),
    };
  }
  const fallback = Math.round(Math.max(240, (scale - 1) * 420));
  return { x: fallback, y: fallback };
}

export function clampPanOffset(
  pan: PanOffset,
  zoom: StageZoomLevel,
  viewport?: ViewportBox | null
): PanOffset {
  if (zoom === "fit") return { x: 0, y: 0 };
  const { x: limX, y: limY } = computeStageMaxPan(zoom, viewport);
  return {
    x: Math.max(-limX, Math.min(limX, Math.round(pan.x))),
    y: Math.max(-limY, Math.min(limY, Math.round(pan.y))),
  };
}

export function computeZoomTransformStyle(
  zoom: StageZoomLevel,
  pan: PanOffset,
  isInteracting: boolean,
  fittedSize?: ViewportBox | null
): React.CSSProperties {
  if (zoom === "fit") {
    return {
      transform: "translate3d(0px, 0px, 0px) scale(1)",
      cursor: "zoom-in",
      transition: isInteracting ? "none" : "transform 120ms ease-out",
    };
  }
  const scale = stageZoomToCssScale(zoom);
  if (fittedSize && fittedSize.width > 20 && fittedSize.height > 20) {
    // True CSS layout sizing (NO CSS `scale()`): prevents iOS Safari & Android Chrome from
    // stretching a low-res 390px compositor bitmap when zooming into a 4096px/8192px WebGL canvas!
    return {
      width: `${Math.round(fittedSize.width * scale)}px`,
      height: `${Math.round(fittedSize.height * scale)}px`,
      maxWidth: "none",
      maxHeight: "none",
      flexShrink: 0,
      transform: `translate3d(${pan.x}px, ${pan.y}px, 0px)`,
      transformOrigin: "center center",
      cursor: isInteracting ? "grabbing" : "grab",
      transition: isInteracting ? "none" : "transform 110ms ease-out",
    };
  }
  return {
    transform: `translate3d(${pan.x}px, ${pan.y}px, 0px) scale(${scale})`,
    transformOrigin: "center center",
    willChange: "transform",
    cursor: isInteracting ? "grabbing" : "grab",
    transition: isInteracting ? "none" : "transform 110ms ease-out",
  };
}

export function useZoomPanViewport(
  initialZoom: StageZoomLevel = "fit",
  viewportRef?: React.RefObject<HTMLElement | null>
) {
  const [zoom, setZoomState] = useState<StageZoomLevel>(() => clampStageZoom(initialZoom));
  const [pan, setPanState] = useState<PanOffset>({ x: 0, y: 0 });
  const [isDragging, setIsDragging] = useState(false);
  const zoomRef = useRef<StageZoomLevel>(zoom);
  zoomRef.current = zoom;
  const panRef = useRef<PanOffset>(pan);
  panRef.current = pan;

  const getViewportBox = useCallback((): ViewportBox | null => {
    const el = viewportRef?.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    return rect.width > 40 && rect.height > 40
      ? { width: rect.width, height: rect.height }
      : null;
  }, [viewportRef]);

  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    basePanX: number;
    basePanY: number;
    moved: boolean;
  } | null>(null);

  const setPan = useCallback(
    (next: PanOffset | ((prev: PanOffset) => PanOffset)) => {
      const box = getViewportBox();
      const curZoom = zoomRef.current;
      const resolved = typeof next === "function" ? next(panRef.current) : next;
      const clamped = clampPanOffset(resolved, curZoom, box);
      panRef.current = clamped;
      setPanState(clamped);
    },
    [getViewportBox]
  );

  const setZoom = useCallback(
    (next: StageZoomLevel) => {
      const normalized = clampStageZoom(next);
      const clampedPan = clampPanOffset(panRef.current, normalized, getViewportBox());
      zoomRef.current = normalized;
      panRef.current = clampedPan;
      setZoomState(normalized);
      setPanState(clampedPan);
    },
    [getViewportBox]
  );

  const setZoomAndPan = useCallback(
    (nextZoom: StageZoomLevel, nextPan: PanOffset) => {
      const normalized = clampStageZoom(nextZoom);
      const clampedPan = clampPanOffset(nextPan, normalized, getViewportBox());
      zoomRef.current = normalized;
      panRef.current = clampedPan;
      setZoomState(normalized);
      setPanState(clampedPan);
    },
    [getViewportBox]
  );

  const toggleFit100 = useCallback(() => {
    const next: StageZoomLevel = zoomRef.current === "fit" ? 1 : "fit";
    const clampedPan = clampPanOffset(
      next === "fit" ? { x: 0, y: 0 } : panRef.current,
      next,
      getViewportBox()
    );
    zoomRef.current = next;
    panRef.current = clampedPan;
    setZoomState(next);
    setPanState(clampedPan);
  }, [getViewportBox]);

  const resetView = useCallback(() => {
    dragRef.current = null;
    setIsDragging(false);
    zoomRef.current = "fit";
    panRef.current = { x: 0, y: 0 };
    setZoomState("fit");
    setPanState({ x: 0, y: 0 });
  }, []);

  const createHandlers = useCallback(
    (onPanDelta?: (dx: number, dy: number) => void): ZoomPanHandlers => ({
      onPointerDown: (e) => {
        if (zoomRef.current === "fit" || e.button !== 0) return;
        if ((e.target as HTMLElement)?.closest("button")) return;
        e.currentTarget.setPointerCapture?.(e.pointerId);
        dragRef.current = {
          pointerId: e.pointerId,
          startX: e.clientX,
          startY: e.clientY,
          basePanX: panRef.current.x,
          basePanY: panRef.current.y,
          moved: false,
        };
        setIsDragging(true);
      },
      onPointerMove: (e) => {
        const d = dragRef.current;
        if (!d || d.pointerId !== e.pointerId) return;
        const dx = e.clientX - d.startX;
        const dy = e.clientY - d.startY;
        if (Math.hypot(dx, dy) > 3) d.moved = true;
        if (onPanDelta) {
          onPanDelta(dx, dy);
        } else {
          setPan({ x: d.basePanX + dx, y: d.basePanY + dy });
        }
      },
      onPointerUp: (e) => {
        const d = dragRef.current;
        if (!d || d.pointerId !== e.pointerId) return;
        try {
          e.currentTarget.releasePointerCapture?.(e.pointerId);
        } catch {
          // ignore if capture already released
        }
        setIsDragging(false);
        setTimeout(() => {
          if (dragRef.current === d) dragRef.current = null;
        }, 0);
      },
      onPointerCancel: (e) => {
        const d = dragRef.current;
        if (!d || d.pointerId !== e.pointerId) return;
        try {
          e.currentTarget.releasePointerCapture?.(e.pointerId);
        } catch {
          // ignore if capture already lost
        }
        setIsDragging(false);
        // Defer clearing `dragRef` by 1 tick when user actually moved so a lostpointercapture
        // arriving between pointerup and click never triggers an accidental toggleFit100()!
        if (d.moved) {
          setTimeout(() => {
            if (dragRef.current === d) dragRef.current = null;
          }, 0);
        } else {
          dragRef.current = null;
        }
      },
      onClick: (e) => {
        if ((e.target as HTMLElement)?.closest("button")) return;
        if (dragRef.current?.moved) {
          dragRef.current = null;
          return;
        }
        toggleFit100();
      },
      onWheel: (e) => {
        if (!e.ctrlKey && !e.metaKey && zoomRef.current === "fit") return;
        e.preventDefault();
        setZoom(stepStageZoom(zoomRef.current, e.deltaY < 0 ? 1 : -1));
      },
    }),
    [setPan, toggleFit100, setZoom]
  );

  return {
    zoom,
    pan,
    isDragging,
    setZoom,
    setPan,
    setZoomAndPan,
    toggleFit100,
    resetView,
    createHandlers,
  };
}
