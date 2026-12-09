import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Eye, EyeOff, ScanSearch } from "lucide-react";
import { SpotRemoval } from "../types/darkknight";
import { formatSpotModeLabel } from "../types/masteryTools";
import { useDevelop, useViewport } from "../store/useDarkKnightStore";
import { simplifyPolylineRdp } from "./brushPaintHelper";
import {
  toggleOverlayPinsHidden,
  useOverlayPinsHidden,
} from "./MaskCanvasOverlay";

// ============================================================================
// Shared pub/sub for "Visualize Spots" high-contrast edge/dust finder mode
// ============================================================================

let visualizeSpotsState = false;
const visualizeSpotsListeners = new Set<() => void>();

export function getVisualizeSpots(): boolean {
  return visualizeSpotsState;
}

export function setVisualizeSpots(active: boolean): void {
  if (visualizeSpotsState === active) return;
  visualizeSpotsState = active;
  for (const fn of visualizeSpotsListeners) fn();
}

export function toggleVisualizeSpots(): boolean {
  const next = !visualizeSpotsState;
  setVisualizeSpots(next);
  return next;
}

export function subscribeVisualizeSpots(listener: () => void): () => void {
  visualizeSpotsListeners.add(listener);
  return () => {
    visualizeSpotsListeners.delete(listener);
  };
}

export function useVisualizeSpots(): boolean {
  return useSyncExternalStore(
    subscribeVisualizeSpots,
    getVisualizeSpots,
    getVisualizeSpots
  );
}

interface SpotOverlayProps {
  spots: readonly SpotRemoval[];
}

function clamp01(v: number): number {
  return Math.min(1, Math.max(0, v));
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

const HUD_TOGGLE_BTN_STYLE: React.CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: "4px",
  padding: "2px 7px",
  borderRadius: "999px",
  border: "1px solid rgba(255, 255, 255, 0.14)",
  background: "rgba(255, 255, 255, 0.06)",
  color: "#e5e7eb",
  fontSize: "10.5px",
  fontWeight: 600,
  cursor: "pointer",
  pointerEvents: "auto",
};

const HUD_TOGGLE_BTN_ACTIVE_STYLE: React.CSSProperties = {
  ...HUD_TOGGLE_BTN_STYLE,
  background: "rgba(76, 139, 245, 0.28)",
  borderColor: "rgba(76, 139, 245, 0.65)",
  color: "#bfdbfe",
};

export const SpotOverlay: React.FC<SpotOverlayProps> = ({ spots }) => {
  const { activeSpotId, spotToolDefaults, setActiveSpotId } = useViewport();
  const { addSpot, updateSpot } = useDevelop();
  const pinsHidden = useOverlayPinsHidden();
  const visualizeSpots = useVisualizeSpots();

  const overlayRef = useRef<HTMLDivElement | null>(null);
  const [size, setSize] = useState<{ width: number; height: number }>({
    width: 600,
    height: 400,
  });
  const [dragging, setDragging] = useState<{
    spotId: string;
    part: "target" | "source";
  } | null>(null);
  const [cursorUv, setCursorUv] = useState<{ x: number; y: number } | null>(
    null
  );
  const [liveStroke, setLiveStroke] = useState<Array<[number, number]> | null>(
    null
  );

  useEffect(() => {
    return () => {
      setVisualizeSpots(false);
    };
  }, []);

  // Standalone H key fallback to toggle spot pins visibility
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        e.defaultPrevented ||
        e.ctrlKey ||
        e.metaKey ||
        e.altKey ||
        isEditableTarget(e.target)
      ) {
        return;
      }
      if (e.key.toLowerCase() === "h") {
        e.preventDefault();
        toggleOverlayPinsHidden();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(() => {
    const el = overlayRef.current;
    if (!el) return;

    const updateDims = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setSize((prev) =>
          Math.abs(prev.width - rect.width) < 0.5 &&
          Math.abs(prev.height - rect.height) < 0.5
            ? prev
            : { width: rect.width, height: rect.height }
        );
      }
    };

    updateDims();

    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(updateDims);
      ro.observe(el);
      return () => ro.disconnect();
    }
    window.addEventListener("resize", updateDims);
    return () => window.removeEventListener("resize", updateDims);
  }, []);

  const handleCanvasPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      if (e.pointerType === "touch" && !e.isPrimary) return;
      const target = e.target as HTMLElement;
      if (target.closest(".spot-ring, .spot-hud, button")) return;

      e.preventDefault();
      e.stopPropagation();

      const overlay = overlayRef.current;
      if (!overlay) return;
      const bounds = overlay.getBoundingClientRect();
      if (bounds.width <= 0 || bounds.height <= 0) return;

      const u = clamp01((e.clientX - bounds.left) / bounds.width);
      const v = clamp01((e.clientY - bounds.top) / bounds.height);

      // Click-and-drag freehand brush strokes in Content-Aware Remove mode
      if (spotToolDefaults.mode === "remove") {
        const startX = e.clientX;
        const startY = e.clientY;
        const rawPts: Array<{ x: number; y: number }> = [{ x: u, y: v }];
        let didDrag = false;
        setLiveStroke([[u, v]]);

        const onMove = (ev: PointerEvent) => {
          const nu = clamp01((ev.clientX - bounds.left) / bounds.width);
          const nv = clamp01((ev.clientY - bounds.top) / bounds.height);
          setCursorUv({ x: nu, y: nv });
          if (!didDrag && Math.hypot(ev.clientX - startX, ev.clientY - startY) > 5) {
            didDrag = true;
          }
          const last = rawPts[rawPts.length - 1];
          if (Math.hypot(nu - last.x, nv - last.y) >= 0.004) {
            rawPts.push({ x: nu, y: nv });
            setLiveStroke(rawPts.map((p) => [p.x, p.y]));
          }
        };

        const onUp = () => {
          window.removeEventListener("pointermove", onMove);
          window.removeEventListener("pointerup", onUp);
          window.removeEventListener("pointercancel", onUp);
          setLiveStroke(null);
          if (didDrag && rawPts.length >= 2) {
            let simplified = simplifyPolylineRdp(rawPts, 0.005);
            if (simplified.length > 32) {
              const step = (simplified.length - 1) / 31;
              simplified = Array.from({ length: 32 }, (_, i) => simplified[Math.round(i * step)]);
            }
            const mid = simplified[Math.floor(simplified.length / 2)];
            const pts: Array<[number, number]> = simplified.map((p) => [
              Math.round(p.x * 10_000) / 10_000,
              Math.round(p.y * 10_000) / 10_000,
            ]);
            addSpot(mid.x, mid.y, { points: pts });
          } else {
            addSpot(u, v);
          }
        };

        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
        window.addEventListener("pointercancel", onUp);
        return;
      }

      addSpot(u, v);
    },
    [addSpot, spotToolDefaults.mode]
  );

  const handleCanvasPointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (dragging) return;
      const overlay = overlayRef.current;
      if (!overlay) return;
      const bounds = overlay.getBoundingClientRect();
      if (bounds.width <= 0 || bounds.height <= 0) return;
      setCursorUv({
        x: clamp01((e.clientX - bounds.left) / bounds.width),
        y: clamp01((e.clientY - bounds.top) / bounds.height),
      });
    },
    [dragging]
  );

  const beginRingDrag = useCallback(
    (spot: SpotRemoval, part: "target" | "source") =>
      (e: React.PointerEvent<HTMLDivElement>) => {
        if (e.button !== 0) return;
        if (e.pointerType === "touch" && !e.isPrimary) return;
        e.preventDefault();
        e.stopPropagation();

        setActiveSpotId(spot.id);
        const overlay = overlayRef.current;
        if (!overlay) return;
        const bounds = overlay.getBoundingClientRect();
        if (bounds.width <= 0 || bounds.height <= 0) return;

        const spotId = spot.id;
        let didMove = false;
        let latestPatch: Partial<SpotRemoval> | null = null;
        setDragging({ spotId, part });

        const computePatch = (
          clientX: number,
          clientY: number
        ): Partial<SpotRemoval> => {
          const u = clamp01((clientX - bounds.left) / bounds.width);
          const v = clamp01((clientY - bounds.top) / bounds.height);
          return part === "target"
            ? { targetX: u, targetY: v }
            : { sourceX: u, sourceY: v };
        };

        const commitLabel =
          part === "target" ? "Move Spot Target" : "Move Spot Source";

        const onMove = (ev: PointerEvent) => {
          didMove = true;
          const patch = computePatch(ev.clientX, ev.clientY);
          latestPatch = patch;
          updateSpot(spotId, patch, false);
        };

        const onUp = (ev: PointerEvent) => {
          window.removeEventListener("pointermove", onMove);
          window.removeEventListener("pointerup", onUp);
          window.removeEventListener("pointercancel", onUp);
          setDragging(null);
          if (didMove) {
            const finalPatch =
              latestPatch ?? computePatch(ev.clientX, ev.clientY);
            updateSpot(spotId, finalPatch, true, commitLabel);
          }
        };

        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
        window.addEventListener("pointercancel", onUp);
      },
    [setActiveSpotId, updateSpot]
  );

  const w = size.width;
  const h = size.height;
  const brushRadiusPx = Math.max(8, spotToolDefaults.radius * h);

  return (
    <div
      ref={overlayRef}
      className={`spot-canvas-overlay ${dragging ? "is-dragging" : ""} ${visualizeSpots ? "is-visualize-spots" : ""}`.trim()}
      data-testid="spot-canvas-overlay"
      data-spot-mode={spotToolDefaults.mode}
      data-spot-count={String(spots.length)}
      data-pins-hidden={pinsHidden ? "true" : "false"}
      data-visualize-spots={visualizeSpots ? "true" : "false"}
      onPointerDown={handleCanvasPointerDown}
      onPointerMove={handleCanvasPointerMove}
      onPointerLeave={() => setCursorUv(null)}
      onClick={(e) => e.stopPropagation()}
    >
      {/* Hidden SVG filter definition for real-time high-contrast edge/dust detection */}
      <svg width="0" height="0" style={{ position: "absolute", pointerEvents: "none" }} aria-hidden="true">
        <defs>
          <filter id="dk-visualize-spots-filter" colorInterpolationFilters="sRGB">
            <feColorMatrix type="saturate" values="0" />
            <feConvolveMatrix
              order="3"
              kernelMatrix="-1 -1 -1 -1 8 -1 -1 -1 -1"
              divisor="1"
              bias="0"
              preserveAlpha="true"
            />
            <feComponentTransfer>
              <feFuncR type="linear" slope="4.5" intercept="0" />
              <feFuncG type="linear" slope="4.5" intercept="0" />
              <feFuncB type="linear" slope="4.5" intercept="0" />
            </feComponentTransfer>
          </filter>
        </defs>
      </svg>

      {visualizeSpots && (
        <div
          data-testid="visualize-spots-overlay"
          role="status"
          aria-live="polite"
          style={{
            position: "absolute",
            top: "10px",
            left: "10px",
            pointerEvents: "none",
            padding: "4px 10px",
            borderRadius: "999px",
            background: "rgba(24, 24, 24, 0.88)",
            border: "1px solid rgba(255, 255, 255, 0.16)",
            color: "#f5f5f5",
            fontSize: "11px",
            fontWeight: 600,
            letterSpacing: "0.02em",
            zIndex: 6,
          }}
        >
          VISUALIZE SPOTS · DUST FINDER
        </div>
      )}

      <svg
        className="spot-overlay-svg"
        width={w}
        height={h}
        viewBox={`0 0 ${w} ${h}`}
        style={{ position: "relative", zIndex: 2 }}
        aria-hidden="true"
      >
        <defs>
          <marker
            id="spot-arrow-active"
            markerWidth="7"
            markerHeight="7"
            refX="6"
            refY="3.5"
            orient="auto"
          >
            <polygon points="0,1 6.5,3.5 0,6" fill="#4c8bf5" />
          </marker>
          <marker
            id="spot-arrow-idle"
            markerWidth="7"
            markerHeight="7"
            refX="6"
            refY="3.5"
            orient="auto"
          >
            <polygon points="0,1 6.5,3.5 0,6" fill="rgba(224,224,224,0.8)" />
          </marker>
        </defs>

        {!pinsHidden && spots.map((spot) => {
          if (Array.isArray(spot.points) && spot.points.length >= 2) {
            const isActive = spot.id === activeSpotId;
            const strokeW = Math.max(8, spot.radius * h * 2);
            const innerW = Math.max(2, strokeW - 3.5);
            const maskId = `spot-hollow-mask-${spot.id}`;
            const ptsAttr = spot.points.map(([px, py]) => `${(px * w).toFixed(1)},${(py * h).toFixed(1)}`).join(" ");
            return (
              <g key={`stroke-${spot.id}`} data-testid={`spot-stroke-${spot.id}`}>
                <mask id={maskId}>
                  <polyline
                    points={ptsAttr}
                    fill="none"
                    stroke="white"
                    strokeWidth={strokeW}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                  <polyline
                    points={ptsAttr}
                    fill="none"
                    stroke="black"
                    strokeWidth={innerW}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </mask>
                <polyline
                  points={ptsAttr}
                  fill="none"
                  stroke={isActive ? "rgba(76, 139, 245, 0.92)" : "rgba(255, 255, 255, 0.68)"}
                  strokeWidth={strokeW}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  mask={`url(#${maskId})`}
                />
              </g>
            );
          }
          if (spot.mode !== "heal" && spot.mode !== "clone") return null;
          const tx = spot.targetX * w;
          const ty = spot.targetY * h;
          const sx = spot.sourceX * w;
          const sy = spot.sourceY * h;
          const rPx = Math.max(8, spot.radius * h);
          const dx = tx - sx;
          const dy = ty - sy;
          const dist = Math.hypot(dx, dy);
          const isActive = spot.id === activeSpotId;

          if (dist <= rPx * 2.1) return null;
          const ux = dx / dist;
          const uy = dy / dist;
          const x1 = sx + ux * rPx;
          const y1 = sy + uy * rPx;
          const x2 = tx - ux * (rPx + 2);
          const y2 = ty - uy * (rPx + 2);

          return (
            <line
              key={`conn-${spot.id}`}
              x1={x1}
              y1={y1}
              x2={x2}
              y2={y2}
              className={`spot-connector-line ${isActive ? "is-active" : ""}`}
              markerEnd={
                isActive ? "url(#spot-arrow-active)" : "url(#spot-arrow-idle)"
              }
            />
          );
        })}

        {liveStroke && liveStroke.length >= 2 && (
          <polyline
            data-testid="spot-live-stroke"
            points={liveStroke.map(([px, py]) => `${(px * w).toFixed(1)},${(py * h).toFixed(1)}`).join(" ")}
            fill="none"
            stroke="rgba(239, 68, 68, 0.55)"
            strokeWidth={brushRadiusPx * 2}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}
      </svg>

      {cursorUv && !dragging && (
        <div
          className="spot-cursor-ring"
          style={{
            left: `${cursorUv.x * 100}%`,
            top: `${cursorUv.y * 100}%`,
            width: `${brushRadiusPx * 2}px`,
            height: `${brushRadiusPx * 2}px`,
            zIndex: 3,
          }}
        />
      )}

      {!pinsHidden && spots.map((spot) => {
        const rPx = Math.max(8, spot.radius * h);
        const diameter = Math.round(rPx * 2);
        const isActive = spot.id === activeSpotId;
        const isTargetDragging =
          dragging?.spotId === spot.id && dragging.part === "target";
        const isSourceDragging =
          dragging?.spotId === spot.id && dragging.part === "source";

        const hasManualSource = spot.mode === "heal" || spot.mode === "clone";
        const hasFreehandStroke = Array.isArray(spot.points) && spot.points.length >= 2;
        const targetDiameter = hasFreehandStroke ? 14 : diameter;
        return (
          <React.Fragment key={spot.id}>
            {hasManualSource && (
              <div
                className={`spot-ring spot-ring-source ${
                  isActive ? "is-active" : ""
                } ${isSourceDragging ? "is-dragging" : ""}`}
                data-testid={`spot-source-${spot.id}`}
                data-spot-id={spot.id}
                data-active={isActive ? "true" : "false"}
                style={{
                  left: `${spot.sourceX * 100}%`,
                  top: `${spot.sourceY * 100}%`,
                  width: `${diameter}px`,
                  height: `${diameter}px`,
                  zIndex: 4,
                }}
                onPointerDown={beginRingDrag(spot, "source")}
                title={`Drag ${spot.mode} source patch`}
                role="slider"
                aria-label={`Spot source handle ${spot.id}`}
                aria-valuenow={Math.round(spot.sourceX * 100)}
                tabIndex={0}
              />
            )}

            <div
              className={`spot-ring spot-ring-target ${
                isActive ? "is-active" : ""
              } ${isTargetDragging ? "is-dragging" : ""}`}
              data-testid={`spot-target-${spot.id}`}
              data-spot-id={spot.id}
              data-active={isActive ? "true" : "false"}
              style={{
                left: `${spot.targetX * 100}%`,
                top: `${spot.targetY * 100}%`,
                width: `${targetDiameter}px`,
                height: `${targetDiameter}px`,
                zIndex: 4,
              }}
              onPointerDown={beginRingDrag(spot, "target")}
              title={`Drag ${spot.mode} target spot (Del to delete)`}
              role="slider"
              aria-label={`Spot target handle ${spot.id}`}
              aria-valuenow={Math.round(spot.targetX * 100)}
              tabIndex={0}
            />
          </React.Fragment>
        );
      })}

      <div
        className="spot-hud tabular-nums"
        style={{ zIndex: 10, pointerEvents: "auto" }}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => e.stopPropagation()}
      >
        <span className="spot-hud-mode">
          {formatSpotModeLabel(spotToolDefaults.mode)}
        </span>
        <span className="spot-hud-sep">•</span>
        {spotToolDefaults.mode === "remove" ? (
          <span>Click or drag to remove</span>
        ) : spotToolDefaults.mode === "redeye" || spotToolDefaults.mode === "peteye" ? (
          <span>Click pupil to fix</span>
        ) : (
          <>
            <span>Click to place</span>
            <span className="spot-hud-sep">•</span>
            <span>Drag rings</span>
          </>
        )}
        <span className="spot-hud-sep">•</span>
        <button
          type="button"
          data-testid="btn-visualize-spots"
          aria-pressed={visualizeSpots}
          style={visualizeSpots ? HUD_TOGGLE_BTN_ACTIVE_STYLE : HUD_TOGGLE_BTN_STYLE}
          onClick={() => toggleVisualizeSpots()}
          title="High-contrast inverted edge finder to reveal sensor dust spots"
        >
          <ScanSearch size={12} />
          <span>Visualize Spots</span>
        </button>
        <button
          type="button"
          data-testid="btn-toggle-spot-pins"
          aria-pressed={pinsHidden}
          style={pinsHidden ? HUD_TOGGLE_BTN_ACTIVE_STYLE : HUD_TOGGLE_BTN_STYLE}
          onClick={() => toggleOverlayPinsHidden()}
          title={pinsHidden ? "Show spot pins (H)" : "Hide spot pins (H)"}
        >
          {pinsHidden ? <Eye size={12} /> : <EyeOff size={12} />}
          <span>{pinsHidden ? "Show Pins (H)" : "Hide Pins (H)"}</span>
        </button>
        <span className="spot-hud-sep">•</span>
        <span>Del remove</span>
        <span className="spot-hud-sep">•</span>
        <span>Esc exit</span>
      </div>
    </div>
  );
};
