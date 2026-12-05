import React, { useCallback, useRef, useState } from "react";

export type StageZoomLevel = "fit" | 1 | 2;

export interface PanOffset {
  x: number;
  y: number;
}

export interface ZoomPanHandlers {
  onPointerDown: (e: React.PointerEvent<HTMLElement>) => void;
  onPointerMove: (e: React.PointerEvent<HTMLElement>) => void;
  onPointerUp: (e: React.PointerEvent<HTMLElement>) => void;
  onPointerCancel: (e: React.PointerEvent<HTMLElement>) => void;
  onClick: (e: React.MouseEvent<HTMLElement>) => void;
  onWheel: (e: React.WheelEvent<HTMLElement>) => void;
}

export function clampPanOffset(pan: PanOffset, zoom: StageZoomLevel): PanOffset {
  if (zoom === "fit") return { x: 0, y: 0 };
  // Bound pan proportionally so photo never slides fully off-screen
  const limit = zoom === 2 ? 900 : 480;
  return {
    x: Math.max(-limit, Math.min(limit, Math.round(pan.x))),
    y: Math.max(-limit, Math.min(limit, Math.round(pan.y))),
  };
}

export function computeZoomTransformStyle(
  zoom: StageZoomLevel,
  pan: PanOffset,
  isDragging: boolean
): React.CSSProperties {
  if (zoom === "fit") {
    return {
      transform: "translate3d(0px, 0px, 0px) scale(1)",
      cursor: "zoom-in",
      transition: "transform 120ms ease-out",
    };
  }
  const scale = zoom === 2 ? 2.6 : 1.75;
  return {
    transform: `translate3d(${pan.x}px, ${pan.y}px, 0px) scale(${scale})`,
    transformOrigin: "center center",
    cursor: isDragging ? "grabbing" : "grab",
    transition: isDragging ? "none" : "transform 110ms ease-out",
  };
}

export function useZoomPanViewport(initialZoom: StageZoomLevel = "fit") {
  const [zoom, setZoomState] = useState<StageZoomLevel>(initialZoom);
  const [pan, setPan] = useState<PanOffset>({ x: 0, y: 0 });
  const [isDragging, setIsDragging] = useState(false);

  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    basePanX: number;
    basePanY: number;
    moved: boolean;
  } | null>(null);

  const setZoom = useCallback((next: StageZoomLevel) => {
    setZoomState(next);
    setPan((prev) => clampPanOffset(prev, next));
  }, []);

  const toggleFit100 = useCallback(() => {
    setZoomState((prev) => {
      const next: StageZoomLevel = prev === "fit" ? 1 : "fit";
      setPan((p) => clampPanOffset(p, next));
      return next;
    });
  }, []);

  const resetView = useCallback(() => {
    dragRef.current = null;
    setIsDragging(false);
    setZoomState("fit");
    setPan({ x: 0, y: 0 });
  }, []);

  const createHandlers = useCallback(
    (onPanDelta?: (dx: number, dy: number) => void): ZoomPanHandlers => ({
      onPointerDown: (e) => {
        if (zoom === "fit" || e.button !== 0) return;
        if ((e.target as HTMLElement)?.closest("button")) return;
        e.currentTarget.setPointerCapture?.(e.pointerId);
        dragRef.current = {
          pointerId: e.pointerId,
          startX: e.clientX,
          startY: e.clientY,
          basePanX: pan.x,
          basePanY: pan.y,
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
          setPan(clampPanOffset({ x: d.basePanX + dx, y: d.basePanY + dy }, zoom));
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
        if (!e.ctrlKey && !e.metaKey && zoom === "fit") return;
        e.preventDefault();
        if (e.deltaY < 0) {
          setZoom(zoom === "fit" ? 1 : 2);
        } else {
          setZoom(zoom === 2 ? 1 : "fit");
        }
      },
    }),
    [zoom, pan.x, pan.y, toggleFit100, setZoom]
  );

  return {
    zoom,
    pan,
    isDragging,
    setZoom,
    setPan,
    toggleFit100,
    resetView,
    createHandlers,
  };
}
