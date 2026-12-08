import React, { useCallback, useEffect, useRef, useState } from "react";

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
  onWheel: (e: React.WheelEvent<HTMLElement> | WheelEvent) => void;
}

export interface UseZoomPanViewportOptions {
  /** Active photo ID; changing it synchronously resets zoom/pan to Fit on the first render frame. */
  activePhotoId?: string;
  /** Optional getter returning the fitted image box inside the viewport for exact pan bounds. */
  getFittedBox?: (viewport: ViewportBox | null) => ViewportBox | null;
  /** Optional cached viewport-size getter (e.g., ResizeObserver ref) to avoid forced layout reflows. */
  getViewportBox?: () => ViewportBox | null;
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
  viewport?: ViewportBox | null,
  fitted?: ViewportBox | null
): { x: number; y: number } {
  if (zoom === "fit") return { x: 0, y: 0 };
  const scale = stageZoomToCssScale(zoom);
  if (viewport && viewport.width > 40 && viewport.height > 40) {
    if (fitted && fitted.width > 20 && fitted.height > 20) {
      const overX = (fitted.width * scale - viewport.width) / 2;
      const overY = (fitted.height * scale - viewport.height) / 2;
      return {
        x: overX > 0 ? Math.round(overX + Math.min(12, overX)) : 0,
        y: overY > 0 ? Math.round(overY + Math.min(12, overY)) : 0,
      };
    }
    const overX = Math.max(0, ((scale - 1) * viewport.width) / 2);
    const overY = Math.max(0, ((scale - 1) * viewport.height) / 2);
    return {
      x: Math.round(overX),
      y: Math.round(overY),
    };
  }
  const fallback = Math.round(Math.max(240, (scale - 1) * 420));
  return { x: fallback, y: fallback };
}

export function clampPanOffset(
  pan: PanOffset,
  zoom: StageZoomLevel,
  viewport?: ViewportBox | null,
  fitted?: ViewportBox | null
): PanOffset {
  if (zoom === "fit") return { x: 0, y: 0 };
  const { x: limX, y: limY } = computeStageMaxPan(zoom, viewport, fitted);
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
  viewportRef?: React.RefObject<HTMLElement | null>,
  options?: UseZoomPanViewportOptions
) {
  const activePhotoId = options?.activePhotoId;
  const [zoomState, setZoomState] = useState<StageZoomLevel>(() => clampStageZoom(initialZoom));
  const [panState, setPanState] = useState<PanOffset>({ x: 0, y: 0 });
  const [isDraggingState, setIsDraggingState] = useState(false);
  const [statePhotoId, setStatePhotoId] = useState<string | undefined>(activePhotoId);

  const activePhotoIdRef = useRef<string | undefined>(activePhotoId);
  activePhotoIdRef.current = activePhotoId;
  const statePhotoIdRef = useRef<string | undefined>(statePhotoId);
  statePhotoIdRef.current = statePhotoId;
  const getFittedBoxRef = useRef(options?.getFittedBox);
  getFittedBoxRef.current = options?.getFittedBox;
  const getViewportBoxRef = useRef(options?.getViewportBox);
  getViewportBoxRef.current = options?.getViewportBox;

  const zoomStateRef = useRef<StageZoomLevel>(zoomState);
  zoomStateRef.current = zoomState;
  const panStateRef = useRef<PanOffset>(panState);
  panStateRef.current = panState;
  const isDraggingStateRef = useRef<boolean>(isDraggingState);
  isDraggingStateRef.current = isDraggingState;

  const hasDirtyViewState =
    zoomState !== "fit" || panState.x !== 0 || panState.y !== 0 || isDraggingState;
  const isPhotoSwitching =
    activePhotoId !== undefined && statePhotoId !== activePhotoId && hasDirtyViewState;
  const zoom: StageZoomLevel = isPhotoSwitching ? "fit" : zoomState;
  const pan: PanOffset = isPhotoSwitching ? { x: 0, y: 0 } : panState;
  const isDragging = isPhotoSwitching ? false : isDraggingState;

  const zoomRef = useRef<StageZoomLevel>(zoom);
  zoomRef.current = zoom;
  const panRef = useRef<PanOffset>(pan);
  panRef.current = pan;

  const getBounds = useCallback((): {
    viewport: ViewportBox | null;
    fitted: ViewportBox | null;
  } => {
    let viewport: ViewportBox | null = null;
    if (getViewportBoxRef.current) {
      viewport = getViewportBoxRef.current();
    } else {
      const el = viewportRef?.current;
      if (!el) return { viewport: null, fitted: null };
      const rect = el.getBoundingClientRect();
      viewport =
        rect.width > 40 && rect.height > 40 ? { width: rect.width, height: rect.height } : null;
    }
    const fitted = getFittedBoxRef.current ? getFittedBoxRef.current(viewport) : null;
    return { viewport, fitted };
  }, [viewportRef]);

  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    basePanX: number;
    basePanY: number;
    moved: boolean;
  } | null>(null);

  const syncActivePhotoIfNeeded = useCallback(() => {
    if (
      activePhotoIdRef.current !== undefined &&
      statePhotoIdRef.current !== activePhotoIdRef.current
    ) {
      statePhotoIdRef.current = activePhotoIdRef.current;
      setStatePhotoId(activePhotoIdRef.current);
    }
  }, []);

  useEffect(() => {
    if (activePhotoId === undefined) return;
    dragRef.current = null;
    const needsStateReset =
      zoomStateRef.current !== "fit" ||
      panStateRef.current.x !== 0 ||
      panStateRef.current.y !== 0 ||
      isDraggingStateRef.current;
    if (!needsStateReset) {
      zoomRef.current = "fit";
      panRef.current = { x: 0, y: 0 };
      return;
    }
    if (statePhotoIdRef.current !== activePhotoId) {
      zoomRef.current = "fit";
      panRef.current = { x: 0, y: 0 };
      statePhotoIdRef.current = activePhotoId;
      setStatePhotoId(activePhotoId);
      setZoomState("fit");
      setPanState((prev) => (prev.x === 0 && prev.y === 0 ? prev : { x: 0, y: 0 }));
      setIsDraggingState(false);
    }
  }, [activePhotoId]);

  const setPan = useCallback(
    (next: PanOffset | ((prev: PanOffset) => PanOffset)) => {
      syncActivePhotoIfNeeded();
      const { viewport, fitted } = getBounds();
      const curZoom = zoomRef.current;
      const resolved = typeof next === "function" ? next(panRef.current) : next;
      const clamped = clampPanOffset(resolved, curZoom, viewport, fitted);
      panRef.current = clamped;
      setPanState(clamped);
    },
    [getBounds, syncActivePhotoIfNeeded]
  );

  const setZoom = useCallback(
    (next: StageZoomLevel) => {
      syncActivePhotoIfNeeded();
      const normalized = clampStageZoom(next);
      const { viewport, fitted } = getBounds();
      const clampedPan = clampPanOffset(panRef.current, normalized, viewport, fitted);
      zoomRef.current = normalized;
      panRef.current = clampedPan;
      setZoomState(normalized);
      setPanState(clampedPan);
    },
    [getBounds, syncActivePhotoIfNeeded]
  );

  const setZoomAndPan = useCallback(
    (nextZoom: StageZoomLevel, nextPan: PanOffset) => {
      syncActivePhotoIfNeeded();
      const normalized = clampStageZoom(nextZoom);
      const { viewport, fitted } = getBounds();
      const clampedPan = clampPanOffset(nextPan, normalized, viewport, fitted);
      zoomRef.current = normalized;
      panRef.current = clampedPan;
      setZoomState(normalized);
      setPanState(clampedPan);
    },
    [getBounds, syncActivePhotoIfNeeded]
  );

  const toggleFit100 = useCallback(() => {
    syncActivePhotoIfNeeded();
    const next: StageZoomLevel = zoomRef.current === "fit" ? 1 : "fit";
    const { viewport, fitted } = getBounds();
    const clampedPan = clampPanOffset(
      next === "fit" ? { x: 0, y: 0 } : panRef.current,
      next,
      viewport,
      fitted
    );
    zoomRef.current = next;
    panRef.current = clampedPan;
    setZoomState(next);
    setPanState(clampedPan);
  }, [getBounds, syncActivePhotoIfNeeded]);

  const resetView = useCallback(() => {
    dragRef.current = null;
    zoomRef.current = "fit";
    panRef.current = { x: 0, y: 0 };
    const needsStateReset =
      zoomStateRef.current !== "fit" ||
      panStateRef.current.x !== 0 ||
      panStateRef.current.y !== 0 ||
      isDraggingStateRef.current;
    if (!needsStateReset) return;
    syncActivePhotoIfNeeded();
    setIsDraggingState(false);
    setZoomState("fit");
    setPanState((prev) => (prev.x === 0 && prev.y === 0 ? prev : { x: 0, y: 0 }));
  }, [syncActivePhotoIfNeeded]);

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
        setIsDraggingState(true);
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
        setIsDraggingState(false);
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
        setIsDraggingState(false);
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
    isPhotoSwitching,
    setZoom,
    setPan,
    setZoomAndPan,
    toggleFit100,
    resetView,
    createHandlers,
  };
}
