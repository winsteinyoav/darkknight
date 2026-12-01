import React, { useCallback, useEffect, useRef, useState } from "react";
import { MaskLayer } from "../types/darkknight";
import { useDevelop, useViewport } from "../store/useDarkKnightStore";
import {
  BrushPoint,
  buildBrushStrokeSegments,
  getMaskBrushStrokes,
  isBrushMask,
  mergeBrushStrokes,
  stepBrushRadius,
  useBrushToolSettings,
} from "./brushPaintHelper";

export interface MaskCanvasOverlayProps {
  mask: MaskLayer;
  onDragStateChange?: (dragging: boolean) => void;
  onChangeGeometry?: (
    maskId: string,
    patch: Partial<MaskLayer>,
    commitHistory?: boolean,
    label?: string
  ) => void;
}

type DragHandleKind =
  | "linear-start"
  | "linear-end"
  | "radial-center"
  | "radial-rx"
  | "radial-ry"
  | "radial-feather";

const clamp01 = (v: number): number => Math.min(1, Math.max(0, v));
const clampRadius = (v: number): number => Math.min(1.5, Math.max(0.02, v));
const clampFeather = (v: number): number => Math.min(100, Math.max(0, Math.round(v)));

/** Normalized inner feather ellipse scale in `[0.02, 0.99]`. */
export function computeRadialFeatherRingScale(feather: number): number {
  const safe = Math.min(100, Math.max(0, feather));
  return Math.min(0.99, Math.max(0.02, 1 - safe / 100));
}

/** Computes gradient angle in `[0, 360)` degrees from Linear Start to End pin. */
export function computeLinearAngleDeg(
  startX: number, startY: number, endX: number, endY: number
): number {
  const raw = Math.round((Math.atan2(endY - startY, endX - startX) * 180) / Math.PI);
  const normalized = ((raw % 360) + 360) % 360;
  return normalized === 360 ? 0 : normalized;
}

/** Snaps `(anchor -> target)` onto the nearest 45° increment inside `[0, 1]^2`. */
export function snapLinearPoint45(
  anchorX: number, anchorY: number, targetX: number, targetY: number
): { x: number; y: number } {
  const dx = targetX - anchorX;
  const dy = targetY - anchorY;
  const len = Math.hypot(dx, dy);
  if (len <= 1e-4) return { x: clamp01(targetX), y: clamp01(targetY) };
  const snappedAngle = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
  const dirX = Math.cos(snappedAngle);
  const dirY = Math.sin(snappedAngle);
  let maxT = len;
  if (dirX > 1e-6) maxT = Math.min(maxT, (1 - anchorX) / dirX);
  else if (dirX < -1e-6) maxT = Math.min(maxT, -anchorX / dirX);
  if (dirY > 1e-6) maxT = Math.min(maxT, (1 - anchorY) / dirY);
  else if (dirY < -1e-6) maxT = Math.min(maxT, -anchorY / dirY);
  const t = Math.max(0, maxT);
  return { x: clamp01(anchorX + dirX * t), y: clamp01(anchorY + dirY * t) };
}

/** Maps a normalized point `(normX, normY)` to Radial `feather` (`0..100`). */
export function computeRadialFeatherFromPoint(
  centerX: number, centerY: number, radiusX: number, radiusY: number,
  normX: number, normY: number
): number {
  const rx = Math.max(radiusX, 0.02);
  const ry = Math.max(radiusY, 0.02);
  const d = Math.hypot((normX - centerX) / rx, (normY - centerY) / ry);
  return clampFeather((1 - d) * 100);
}

interface DragAnchorSnapshot {
  startX: number; startY: number; endX: number; endY: number;
  centerX: number; centerY: number; radiusX: number; radiusY: number; feather: number;
}

function formatInitialHud(kind: DragHandleKind, anchor: DragAnchorSnapshot): string {
  switch (kind) {
    case "linear-start":
    case "linear-end":
      return `Angle ${computeLinearAngleDeg(anchor.startX, anchor.startY, anchor.endX, anchor.endY)}°`;
    case "radial-center":
      return `Center ${Math.round(anchor.centerX * 100)}%, ${Math.round(anchor.centerY * 100)}%`;
    case "radial-rx":
    case "radial-ry":
      return `Radius ${Math.round(anchor.radiusX * 100)}% × ${Math.round(anchor.radiusY * 100)}%`;
    case "radial-feather":
      return `Feather ${clampFeather(anchor.feather)}%`;
  }
}

function computeDragUpdate(
  kind: DragHandleKind, anchor: DragAnchorSnapshot,
  normX: number, normY: number, shiftKey: boolean
): { patch: Partial<MaskLayer>; hudLabel: string } {
  switch (kind) {
    case "linear-start": {
      const pt = shiftKey
        ? snapLinearPoint45(anchor.endX, anchor.endY, normX, normY)
        : { x: clamp01(normX), y: clamp01(normY) };
      const deg = computeLinearAngleDeg(pt.x, pt.y, anchor.endX, anchor.endY);
      return { patch: { startX: pt.x, startY: pt.y }, hudLabel: shiftKey ? `Angle ${deg}° · Snapped` : `Angle ${deg}°` };
    }
    case "linear-end": {
      const pt = shiftKey
        ? snapLinearPoint45(anchor.startX, anchor.startY, normX, normY)
        : { x: clamp01(normX), y: clamp01(normY) };
      const deg = computeLinearAngleDeg(anchor.startX, anchor.startY, pt.x, pt.y);
      return { patch: { endX: pt.x, endY: pt.y }, hudLabel: shiftKey ? `Angle ${deg}° · Snapped` : `Angle ${deg}°` };
    }
    case "radial-center": {
      const cx = clamp01(normX);
      const cy = clamp01(normY);
      return { patch: { centerX: cx, centerY: cy }, hudLabel: `Center ${Math.round(cx * 100)}%, ${Math.round(cy * 100)}%` };
    }
    case "radial-rx": {
      const rx = clampRadius(Math.abs(normX - anchor.centerX));
      const ry = shiftKey ? rx : anchor.radiusY;
      return {
        patch: shiftKey ? { radiusX: rx, radiusY: ry } : { radiusX: rx },
        hudLabel: shiftKey
          ? `Radius ${Math.round(rx * 100)}% × ${Math.round(ry * 100)}% · Circle`
          : `Radius ${Math.round(rx * 100)}% × ${Math.round(ry * 100)}%`,
      };
    }
    case "radial-ry": {
      const ry = clampRadius(Math.abs(normY - anchor.centerY));
      const rx = shiftKey ? ry : anchor.radiusX;
      return {
        patch: shiftKey ? { radiusX: rx, radiusY: ry } : { radiusY: ry },
        hudLabel: shiftKey
          ? `Radius ${Math.round(rx * 100)}% × ${Math.round(ry * 100)}% · Circle`
          : `Radius ${Math.round(rx * 100)}% × ${Math.round(ry * 100)}%`,
      };
    }
    case "radial-feather": {
      const feather = computeRadialFeatherFromPoint(
        anchor.centerX, anchor.centerY, anchor.radiusX, anchor.radiusY, normX, normY
      );
      return { patch: { feather }, hudLabel: `Feather ${feather}%` };
    }
  }
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

export const MaskCanvasOverlay: React.FC<MaskCanvasOverlayProps> = ({
  mask,
  onDragStateChange,
  onChangeGeometry,
}) => {
  const { updateMask } = useDevelop();
  const { showMaskOverlay, setIsMaskDragging } = useViewport();
  const brushSettings = useBrushToolSettings();
  const isBrushActive = isBrushMask(mask);

  const overlayRef = useRef<HTMLDivElement | null>(null);
  const activeDragCleanupRef = useRef<(() => void) | null>(null);
  const altHeldRef = useRef<boolean>(false);

  const [size, setSize] = useState({ width: 600, height: 400 });
  const [draggingHandle, setDraggingHandle] = useState<DragHandleKind | null>(null);
  const [dragHudLabel, setDragHudLabel] = useState<string | null>(null);
  const [altHeld, setAltHeld] = useState(false);
  const [cursorPos, setCursorPos] = useState<BrushPoint | null>(null);
  const [liveStrokePoints, setLiveStrokePoints] = useState<BrushPoint[] | null>(null);
  const [liveStrokeErase, setLiveStrokeErase] = useState(false);

  const notifyDragState = onDragStateChange ?? setIsMaskDragging;
  const applyGeometry = onChangeGeometry ?? updateMask;
  const effectiveErase = brushSettings.erase || altHeld;

  useEffect(() => {
    const el = overlayRef.current;
    if (!el) return;
    const updateDims = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setSize((prev) =>
          Math.abs(prev.width - rect.width) < 0.5 && Math.abs(prev.height - rect.height) < 0.5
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

  useEffect(() => {
    return () => {
      activeDragCleanupRef.current?.();
      activeDragCleanupRef.current = null;
    };
  }, []);

  // Track Alt-held temporary Erase mode & standalone [ / ] brush size adjustment
  useEffect(() => {
    if (!isBrushActive) {
      altHeldRef.current = false;
      setAltHeld(false);
      setCursorPos(null);
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Alt") {
        altHeldRef.current = true;
        setAltHeld(true);
        return;
      }
      if (
        (e.key === "[" || e.key === "]") &&
        !e.defaultPrevented && !e.ctrlKey && !e.metaKey && !e.altKey &&
        !isEditableTarget(e.target)
      ) {
        e.preventDefault();
        stepBrushRadius(e.key === "]" ? 1 : -1);
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === "Alt") {
        altHeldRef.current = false;
        setAltHeld(false);
      }
    };
    const onBlur = () => {
      altHeldRef.current = false;
      setAltHeld(false);
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
    };
  }, [isBrushActive]);

  const beginHandleDrag = useCallback(
    (kind: DragHandleKind) => (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      const overlay = overlayRef.current;
      if (!overlay) return;
      const bounds = overlay.getBoundingClientRect();
      if (bounds.width <= 0 || bounds.height <= 0) return;

      activeDragCleanupRef.current?.();
      activeDragCleanupRef.current = null;

      const maskId = mask.id;
      const anchor: DragAnchorSnapshot = {
        startX: mask.startX, startY: mask.startY, endX: mask.endX, endY: mask.endY,
        centerX: mask.centerX, centerY: mask.centerY,
        radiusX: mask.radiusX, radiusY: mask.radiusY, feather: mask.feather,
      };
      let latestPatch: Partial<MaskLayer> | null = null;
      let finished = false;

      setDraggingHandle(kind);
      setDragHudLabel(formatInitialHud(kind, anchor));
      notifyDragState?.(true);

      const commitLabel =
        kind === "linear-start" || kind === "linear-end"
          ? "Adjust Linear Gradient"
          : kind === "radial-feather" ? "Adjust Mask Feather" : "Adjust Radial Gradient";

      const detach = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
      };
      const onMove = (ev: PointerEvent) => {
        const normX = (ev.clientX - bounds.left) / bounds.width;
        const normY = (ev.clientY - bounds.top) / bounds.height;
        const { patch, hudLabel } = computeDragUpdate(kind, anchor, normX, normY, ev.shiftKey);
        latestPatch = patch;
        setDragHudLabel(hudLabel);
        applyGeometry(maskId, patch, false);
      };
      const onUp = (ev: PointerEvent) => {
        if (finished) return;
        finished = true;
        detach();
        activeDragCleanupRef.current = null;
        setDraggingHandle(null);
        setDragHudLabel(null);
        notifyDragState?.(false);
        const normX = (ev.clientX - bounds.left) / bounds.width;
        const normY = (ev.clientY - bounds.top) / bounds.height;
        const finalPatch = latestPatch ?? computeDragUpdate(kind, anchor, normX, normY, ev.shiftKey).patch;
        applyGeometry(maskId, finalPatch, true, commitLabel);
      };

      activeDragCleanupRef.current = () => {
        if (finished) return;
        finished = true;
        detach();
        notifyDragState?.(false);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    },
    [
      applyGeometry, mask.centerX, mask.centerY, mask.endX, mask.endY,
      mask.feather, mask.id, mask.radiusX, mask.radiusY, mask.startX, mask.startY,
      notifyDragState,
    ]
  );

  const handleBrushHoverMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const overlay = overlayRef.current;
    if (!overlay) return;
    const bounds = overlay.getBoundingClientRect();
    if (bounds.width <= 0 || bounds.height <= 0) return;
    setCursorPos({
      x: clamp01((e.clientX - bounds.left) / bounds.width),
      y: clamp01((e.clientY - bounds.top) / bounds.height),
    });
  }, []);

  const handleBrushPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!isBrushActive || e.button !== 0) return;
      const overlay = overlayRef.current;
      if (!overlay) return;
      const bounds = overlay.getBoundingClientRect();
      if (bounds.width <= 0 || bounds.height <= 0) return;

      e.preventDefault();
      e.stopPropagation();

      activeDragCleanupRef.current?.();
      activeDragCleanupRef.current = null;

      const maskId = mask.id;
      const existingStrokes = getMaskBrushStrokes(mask);
      const erase = brushSettings.erase || e.altKey || altHeldRef.current;
      const strokeSettings = { ...brushSettings, erase };
      const startPt: BrushPoint = {
        x: clamp01((e.clientX - bounds.left) / bounds.width),
        y: clamp01((e.clientY - bounds.top) / bounds.height),
      };
      const rawPoints: BrushPoint[] = [startPt];
      let finished = false;

      setCursorPos(startPt);
      setLiveStrokeErase(erase);
      setLiveStrokePoints([startPt]);
      setDragHudLabel(`${erase ? "Erase" : "Brush"} · Size ${brushSettings.radiusPct}%`);
      notifyDragState?.(true);

      const pushPreview = (pts: BrushPoint[]) => {
        const added = buildBrushStrokeSegments(pts, strokeSettings);
        const merged = mergeBrushStrokes(existingStrokes, added);
        applyGeometry(maskId, { brushStrokes: merged } as unknown as Partial<MaskLayer>, false);
      };
      pushPreview(rawPoints);

      const detach = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
      };
      const onMove = (ev: PointerEvent) => {
        const pt: BrushPoint = {
          x: clamp01((ev.clientX - bounds.left) / bounds.width),
          y: clamp01((ev.clientY - bounds.top) / bounds.height),
        };
        setCursorPos(pt);
        const prev = rawPoints[rawPoints.length - 1];
        if (Math.hypot(pt.x - prev.x, pt.y - prev.y) >= 0.002) {
          rawPoints.push(pt);
          setLiveStrokePoints([...rawPoints]);
          pushPreview(rawPoints);
        }
      };
      const onUp = (ev: PointerEvent) => {
        if (finished) return;
        finished = true;
        detach();
        activeDragCleanupRef.current = null;
        setLiveStrokePoints(null);
        setDragHudLabel(null);
        notifyDragState?.(false);

        const endPt: BrushPoint = {
          x: clamp01((ev.clientX - bounds.left) / bounds.width),
          y: clamp01((ev.clientY - bounds.top) / bounds.height),
        };
        const prev = rawPoints[rawPoints.length - 1];
        if (Math.hypot(endPt.x - prev.x, endPt.y - prev.y) >= 0.002) {
          rawPoints.push(endPt);
        }
        const simplified = buildBrushStrokeSegments(rawPoints, strokeSettings);
        const finalStrokes = mergeBrushStrokes(existingStrokes, simplified);
        applyGeometry(
          maskId,
          { brushStrokes: finalStrokes } as unknown as Partial<MaskLayer>,
          true,
          erase ? "Erase Brush Stroke" : "Brush Stroke"
        );
      };

      activeDragCleanupRef.current = () => {
        if (finished) return;
        finished = true;
        detach();
        setLiveStrokePoints(null);
        notifyDragState?.(false);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    },
    [applyGeometry, brushSettings, isBrushActive, mask, notifyDragState]
  );

  const w = size.width;
  const h = size.height;
  const sx = mask.startX * w;
  const sy = mask.startY * h;
  const ex = mask.endX * w;
  const ey = mask.endY * h;
  const vLen = Math.hypot(ex - sx, ey - sy);
  const perpX = vLen > 1e-3 ? -(ey - sy) / vLen : 1;
  const perpY = vLen > 1e-3 ? (ex - sx) / vLen : 0;
  const guideHalfLen = Math.max(w, h) * 1.5;

  const cx = mask.centerX * w;
  const cy = mask.centerY * h;
  const rxPx = mask.radiusX * w;
  const ryPx = mask.radiusY * h;
  const innerRingScale = computeRadialFeatherRingScale(mask.feather);
  const eastHandleNormX = Math.min(0.985, Math.max(0.015, mask.centerX + mask.radiusX));
  const southHandleNormY = Math.min(0.985, Math.max(0.015, mask.centerY + mask.radiusY));
  const featherHandleNormX = Math.min(0.985, Math.max(0.015, mask.centerX));
  const featherHandleNormY = Math.min(0.985, Math.max(0.015, mask.centerY - mask.radiusY * innerRingScale));

  const brushOuterPx = Math.max(4, (brushSettings.radiusPct / 100) * h);
  const brushInnerPx = brushOuterPx * Math.max(0.05, 1 - brushSettings.feather / 100);
  const brushPathD = liveStrokePoints && liveStrokePoints.length > 0
    ? liveStrokePoints.map((p, idx) => `${idx === 0 ? "M" : "L"} ${(p.x * w).toFixed(1)} ${(p.y * h).toFixed(1)}`).join(" ")
    : "";

  return (
    <div
      ref={overlayRef}
      className={`mask-canvas-overlay ${!mask.enabled ? "is-disabled" : ""} ${isBrushActive ? "is-brush-active" : ""}`.trim()}
      data-testid="mask-canvas-overlay"
      data-mask-type={mask.type}
      data-mask-id={mask.id}
      data-brush-mode={isBrushActive ? (effectiveErase ? "erase" : "paint") : "off"}
      onClick={(e) => e.stopPropagation()}
      onPointerDown={isBrushActive ? handleBrushPointerDown : undefined}
      onPointerMove={isBrushActive ? handleBrushHoverMove : undefined}
      onPointerLeave={isBrushActive ? () => setCursorPos(null) : undefined}
    >
      {dragHudLabel !== null && (
        <div className="mask-drag-hud tabular-nums" data-testid="mask-drag-hud" role="status" aria-live="polite">
          <span className="mask-drag-hud-dot" aria-hidden="true" />
          <span>{dragHudLabel}</span>
        </div>
      )}

      {mask.type === "linear" && (
        <>
          <svg className="mask-overlay-svg" width={w} height={h} viewBox={`0 0 ${w} ${h}`} aria-hidden="true">
            <line x1={sx - perpX * guideHalfLen} y1={sy - perpY * guideHalfLen} x2={sx + perpX * guideHalfLen} y2={sy + perpY * guideHalfLen} className="mask-guide-line mask-guide-strong" />
            <line x1={(sx + ex) * 0.5 - perpX * guideHalfLen} y1={(sy + ey) * 0.5 - perpY * guideHalfLen} x2={(sx + ex) * 0.5 + perpX * guideHalfLen} y2={(sy + ey) * 0.5 + perpY * guideHalfLen} className="mask-guide-line mask-guide-mid" />
            <line x1={ex - perpX * guideHalfLen} y1={ey - perpY * guideHalfLen} x2={ex + perpX * guideHalfLen} y2={ey + perpY * guideHalfLen} className="mask-guide-line mask-guide-fade" />
            <line x1={sx} y1={sy} x2={ex} y2={ey} className="mask-axis-line" />
          </svg>
          <div
            className={`mask-pin mask-pin-start ${draggingHandle === "linear-start" ? "is-dragging" : ""}`}
            data-testid="mask-handle-start"
            style={{ left: `${mask.startX * 100}%`, top: `${mask.startY * 100}%` }}
            onPointerDown={beginHandleDrag("linear-start")}
            title="Drag Linear Gradient Start (100% strength; hold Shift to snap 45°)"
            role="slider" aria-label="Linear gradient start handle" aria-valuenow={Math.round(mask.startY * 100)} tabIndex={0}
          />
          <div
            className={`mask-pin mask-pin-end ${draggingHandle === "linear-end" ? "is-dragging" : ""}`}
            data-testid="mask-handle-end"
            style={{ left: `${mask.endX * 100}%`, top: `${mask.endY * 100}%` }}
            onPointerDown={beginHandleDrag("linear-end")}
            title="Drag Linear Gradient End (0% fade; hold Shift to snap 45°)"
            role="slider" aria-label="Linear gradient end handle" aria-valuenow={Math.round(mask.endY * 100)} tabIndex={0}
          />
        </>
      )}

      {mask.type === "radial" && (
        <>
          <svg className="mask-overlay-svg" width={w} height={h} viewBox={`0 0 ${w} ${h}`} aria-hidden="true">
            <ellipse cx={cx} cy={cy} rx={rxPx} ry={ryPx} className="mask-radial-ellipse" />
            <ellipse cx={cx} cy={cy} rx={rxPx * innerRingScale} ry={ryPx * innerRingScale} className={`mask-radial-inner ${draggingHandle === "radial-feather" ? "is-dragging" : ""}`} />
          </svg>
          <div
            className={`mask-pin mask-pin-center ${draggingHandle === "radial-center" ? "is-dragging" : ""}`}
            data-testid="mask-handle-center"
            style={{ left: `${mask.centerX * 100}%`, top: `${mask.centerY * 100}%` }}
            onPointerDown={beginHandleDrag("radial-center")}
            title="Drag Radial Gradient Center"
            role="slider" aria-label="Radial gradient center handle" aria-valuenow={Math.round(mask.centerX * 100)} tabIndex={0}
          />
          <div
            className={`mask-radius-handle mask-radius-handle-x ${draggingHandle === "radial-rx" ? "is-dragging" : ""}`}
            data-testid="mask-handle-radius-x"
            style={{ left: `${eastHandleNormX * 100}%`, top: `${mask.centerY * 100}%` }}
            onPointerDown={beginHandleDrag("radial-rx")}
            title="Drag Horizontal Radius (hold Shift for perfect circle)"
            role="slider" aria-label="Radial gradient horizontal radius handle" aria-valuenow={Math.round(mask.radiusX * 100)} tabIndex={0}
          />
          <div
            className={`mask-radius-handle mask-radius-handle-y ${draggingHandle === "radial-ry" ? "is-dragging" : ""}`}
            data-testid="mask-handle-radius-y"
            style={{ left: `${mask.centerX * 100}%`, top: `${southHandleNormY * 100}%` }}
            onPointerDown={beginHandleDrag("radial-ry")}
            title="Drag Vertical Radius (hold Shift for perfect circle)"
            role="slider" aria-label="Radial gradient vertical radius handle" aria-valuenow={Math.round(mask.radiusY * 100)} tabIndex={0}
          />
          <div
            className={`mask-feather-handle ${draggingHandle === "radial-feather" ? "is-dragging" : ""}`}
            data-testid="mask-radial-feather-handle"
            style={{ left: `${featherHandleNormX * 100}%`, top: `${featherHandleNormY * 100}%` }}
            onPointerDown={beginHandleDrag("radial-feather")}
            title={`Drag Feather Ring (${Math.round(mask.feather)}%)`}
            role="slider" aria-label="Radial gradient feather handle"
            aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(mask.feather)} tabIndex={0}
          />
        </>
      )}

      {mask.type === "luminance" && (
        <div className="mask-luma-hud tabular-nums" data-testid="mask-luminance-hud">
          <span>Luminance Range Mask (Range: {Math.round(mask.lumaMin * 100)}%–{Math.round(mask.lumaMax * 100)}%)</span>
          <span className="mask-luma-hud-sep">•</span>
          <span className="mask-luma-hud-hint">{showMaskOverlay ? "Overlay On (O)" : "Press O for Overlay"}</span>
        </div>
      )}

      {isBrushActive && (
        <svg className="mask-overlay-svg" width={w} height={h} viewBox={`0 0 ${w} ${h}`} aria-hidden="true">
          {brushPathD && (
            <path
              d={brushPathD}
              data-testid="mask-brush-stroke-preview"
              className={`mask-brush-stroke-preview ${liveStrokeErase ? "is-erase" : ""}`}
              strokeWidth={brushOuterPx * 2}
              strokeLinecap="round"
              strokeLinejoin="round"
              fill="none"
            />
          )}
          {cursorPos && (
            <g data-testid="mask-brush-cursor" transform={`translate(${(cursorPos.x * w).toFixed(1)}, ${(cursorPos.y * h).toFixed(1)})`}>
              <circle r={brushOuterPx} className={`mask-brush-cursor-ring ${effectiveErase ? "is-erase" : ""}`} />
              <circle r={brushInnerPx} className="mask-brush-cursor-inner" />
              <line x1={-4} y1={0} x2={4} y2={0} className="mask-brush-cursor-cross" />
              {!effectiveErase && <line x1={0} y1={-4} x2={0} y2={4} className="mask-brush-cursor-cross" />}
            </g>
          )}
        </svg>
      )}
    </div>
  );
};
