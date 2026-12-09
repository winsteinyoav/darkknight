import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Eye, EyeOff } from "lucide-react";
import { MaskLayer } from "../types/darkknight";
import { evaluateMaskAlphaPixel } from "../engine/colorPipeline";
import { getSourceAnalysisBuffer } from "../services/sourceAnalysisChannel";
import { useDevelop, useViewport } from "../store/useDarkKnightStore";
import {
  BrushPoint,
  MAX_BRUSH_SEGMENTS,
  buildBrushStrokeSegments,
  getActiveBrushSubMask,
  getBrushToolSettings,
  getMaskBrushStrokes,
  isBrushPaintActive,
  mergeBrushStrokes,
  setBrushToolSettings,
  stepBrushRadius,
  useBrushToolSettings,
} from "./brushPaintHelper";
import { MASK_BRUSH_BAKE_DIM, bakeMaskStrokesToAlphaMap } from "../engine/maskAtlasCache";
import {
  DragAnchorSnapshot,
  DragHandleKind,
  clamp01,
  computeDragUpdate,
  computeLinearAngleDeg,
  computeRadialFeatherFromPoint,
  computeRadialFeatherRingScale,
  formatInitialHud,
  snapLinearPoint45,
} from "./maskOverlayGeometry";

export {
  computeLinearAngleDeg,
  computeRadialFeatherFromPoint,
  computeRadialFeatherRingScale,
  snapLinearPoint45,
};

// ============================================================================
// Shared pub/sub stores for Mask Overlay Mode & Overlay Pins Visibility (H)
// ============================================================================

export type MaskOverlayMode = "ruby" | "emerald" | "bwMatte";

export const MASK_OVERLAY_MODES: readonly MaskOverlayMode[] = [
  "ruby",
  "emerald",
  "bwMatte",
];

export const MASK_OVERLAY_LABELS: Record<MaskOverlayMode, string> = {
  ruby: "Ruby Red",
  emerald: "Emerald Green",
  bwMatte: "B&W Matte",
};

export const MASK_OVERLAY_SWATCH_COLORS: Record<MaskOverlayMode, string> = {
  ruby: "#ef4444",
  emerald: "#10d676",
  bwMatte: "#e5e7eb",
};

let maskOverlayModeState: MaskOverlayMode = "ruby";
const maskOverlayModeListeners = new Set<() => void>();

export function getMaskOverlayMode(): MaskOverlayMode {
  return maskOverlayModeState;
}

export function setMaskOverlayMode(mode: MaskOverlayMode): void {
  if (maskOverlayModeState === mode) return;
  maskOverlayModeState = mode;
  for (const fn of maskOverlayModeListeners) fn();
}

export function subscribeMaskOverlayMode(listener: () => void): () => void {
  maskOverlayModeListeners.add(listener);
  return () => {
    maskOverlayModeListeners.delete(listener);
  };
}

export function useMaskOverlayMode(): MaskOverlayMode {
  return useSyncExternalStore(
    subscribeMaskOverlayMode,
    getMaskOverlayMode,
    getMaskOverlayMode
  );
}

// --- Hide / Show Overlay Pins (H key) shared by MaskCanvasOverlay & SpotOverlay ---
let overlayPinsHiddenState = false;
const overlayPinsHiddenListeners = new Set<() => void>();

export function getOverlayPinsHidden(): boolean {
  return overlayPinsHiddenState;
}

export function setOverlayPinsHidden(hidden: boolean): void {
  if (overlayPinsHiddenState === hidden) return;
  overlayPinsHiddenState = hidden;
  for (const fn of overlayPinsHiddenListeners) fn();
}

export function toggleOverlayPinsHidden(): boolean {
  const next = !overlayPinsHiddenState;
  setOverlayPinsHidden(next);
  return next;
}

export function subscribeOverlayPinsHidden(listener: () => void): () => void {
  overlayPinsHiddenListeners.add(listener);
  return () => {
    overlayPinsHiddenListeners.delete(listener);
  };
}

export function useOverlayPinsHidden(): boolean {
  return useSyncExternalStore(
    subscribeOverlayPinsHidden,
    getOverlayPinsHidden,
    getOverlayPinsHidden
  );
}

/** Adjusts brush feather cleanly by `delta` (clamped 0..100). */
export function stepBrushFeather(delta: number): void {
  const cur = getBrushToolSettings();
  setBrushToolSettings({ feather: cur.feather + delta });
}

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

const isJsdom = () =>
  typeof navigator !== "undefined" && /jsdom/i.test(navigator.userAgent);

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

const PINS_PILL_STYLE: React.CSSProperties = {
  position: "absolute",
  right: "10px",
  bottom: "10px",
  zIndex: 22,
  display: "inline-flex",
  alignItems: "center",
  gap: "5px",
  padding: "4px 9px",
  borderRadius: "999px",
  border: "1px solid rgba(255, 255, 255, 0.14)",
  background: "rgba(18, 18, 22, 0.86)",
  color: "#e5e7eb",
  fontSize: "11px",
  fontWeight: 500,
  cursor: "pointer",
  pointerEvents: "auto",
  boxShadow: "0 4px 14px rgba(0, 0, 0, 0.45)",
};

const MATTE_CANVAS_STYLE: React.CSSProperties = {
  position: "absolute",
  inset: 0,
  width: "100%",
  height: "100%",
  pointerEvents: "none",
  zIndex: 2,
};

export const MaskCanvasOverlay: React.FC<MaskCanvasOverlayProps> = ({
  mask,
  onDragStateChange,
  onChangeGeometry,
}) => {
  const { updateMask } = useDevelop();
  const { showMaskOverlay, setIsMaskDragging } = useViewport();
  const brushSettings = useBrushToolSettings();
  const overlayMode = useMaskOverlayMode();
  const pinsHidden = useOverlayPinsHidden();
  const activeBrushSubMask = getActiveBrushSubMask(mask, brushSettings);
  const isBrushActive = isBrushPaintActive(mask, brushSettings);

  const overlayRef = useRef<HTMLDivElement | null>(null);
  const matteCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const overlayRectRef = useRef<DOMRect | null>(null);
  const cursorGroupRef = useRef<SVGGElement | null>(null);
  const activeDragCleanupRef = useRef<(() => void) | null>(null);
  const altHeldRef = useRef<boolean>(false);

  const [size, setSize] = useState({ width: 600, height: 400 });
  const sizeRef = useRef(size);
  sizeRef.current = size;
  const [draggingHandle, setDraggingHandle] = useState<DragHandleKind | null>(null);
  const [dragHudLabel, setDragHudLabel] = useState<string | null>(null);
  const [altHeld, setAltHeld] = useState(false);
  const [liveStrokePoints, setLiveStrokePoints] = useState<BrushPoint[] | null>(null);
  const [liveStrokeErase, setLiveStrokeErase] = useState(false);

  const notifyDragState = onDragStateChange ?? setIsMaskDragging;
  const applyGeometry = onChangeGeometry ?? updateMask;
  const effectiveErase =
    activeBrushSubMask?.op === "subtract" ? !altHeld : brushSettings.erase || altHeld;
  const showMatteOverlay =
    (showMaskOverlay || draggingHandle !== null || liveStrokePoints !== null) &&
    overlayMode !== "ruby";

  // Render Emerald Green or B&W Matte overlay on a lightweight 160x160 canvas
  useEffect(() => {
    const canvas = matteCanvasRef.current;
    if (!canvas || !showMatteOverlay) return;
    const ctx = canvas.getContext?.("2d");
    if (!ctx) return;

    const mw = 160;
    const mh = Math.max(64, Math.round((size.height / Math.max(1, size.width)) * mw));
    if (canvas.width !== mw) canvas.width = mw;
    if (canvas.height !== mh) canvas.height = mh;
    const imgData = ctx.createImageData(mw, mh);
    const data = imgData.data;
    const srcBuf = getSourceAnalysisBuffer();
    const aspect = size.width / Math.max(1, size.height);

    for (let y = 0; y < mh; y++) {
      const v = (y + 0.5) / mh;
      const sy = srcBuf ? Math.min(srcBuf.height - 1, Math.floor(v * srcBuf.height)) : 0;
      for (let x = 0; x < mw; x++) {
        const u = (x + 0.5) / mw;
        let r = 0.5;
        let g = 0.5;
        let b = 0.5;
        if (srcBuf) {
          const sx = Math.min(srcBuf.width - 1, Math.floor(u * srcBuf.width));
          const si = (sy * srcBuf.width + sx) * 4;
          r = srcBuf.data[si] / 255;
          g = srcBuf.data[si + 1] / 255;
          b = srcBuf.data[si + 2] / 255;
        }
        const a = evaluateMaskAlphaPixel(mask, u, v, r, g, b, aspect);
        const idx = (y * mw + x) * 4;
        if (overlayMode === "bwMatte") {
          const lum = Math.round(clamp01(a) * 255);
          data[idx] = lum;
          data[idx + 1] = lum;
          data[idx + 2] = lum;
          data[idx + 3] = 255;
        } else {
          // Emerald Green
          data[idx] = 16;
          data[idx + 1] = 214;
          data[idx + 2] = 118;
          data[idx + 3] = Math.round(clamp01(a) * 148);
        }
      }
    }
    ctx.putImageData(imgData, 0, 0);
  }, [mask, overlayMode, showMatteOverlay, size.height, size.width]);

  const setCursorDomPosition = useCallback((pt: BrushPoint | null) => {
    const g = cursorGroupRef.current;
    if (!g) return;
    if (!pt) {
      g.style.display = "none";
      return;
    }
    const { width, height } = sizeRef.current;
    g.setAttribute("transform", `translate(${(pt.x * width).toFixed(1)}, ${(pt.y * height).toFixed(1)})`);
    g.style.display = "";
  }, []);

  useEffect(() => {
    const el = overlayRef.current;
    if (!el) return;
    const updateDims = () => {
      const rect = el.getBoundingClientRect();
      overlayRectRef.current = rect.width > 0 && rect.height > 0 ? rect : null;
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

  // Standalone H shortcut fallback to toggle overlay pins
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

  // Track Alt-held temporary Erase mode & [ / ] brush size + Shift+[ / Shift+] brush feather
  useEffect(() => {
    if (!isBrushActive) {
      altHeldRef.current = false;
      setAltHeld(false);
      setCursorDomPosition(null);
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Alt") {
        altHeldRef.current = true;
        setAltHeld(true);
        return;
      }
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || isEditableTarget(e.target)) {
        return;
      }
      const isDecreaseFeather =
        e.key === "{" || (e.shiftKey && (e.key === "[" || e.code === "BracketLeft"));
      const isIncreaseFeather =
        e.key === "}" || (e.shiftKey && (e.key === "]" || e.code === "BracketRight"));
      if (isDecreaseFeather) {
        e.preventDefault();
        stepBrushFeather(-10);
        return;
      }
      if (isIncreaseFeather) {
        e.preventDefault();
        stepBrushFeather(10);
        return;
      }
      if (e.key === "[" || e.key === "]") {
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
  }, [isBrushActive, setCursorDomPosition]);

  const beginHandleDrag = useCallback(
    (kind: DragHandleKind) => (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      if (e.pointerType === "touch" && !e.isPrimary) return;
      e.preventDefault();
      e.stopPropagation();
      const overlay = overlayRef.current;
      if (!overlay) return;
      const bounds = overlay.getBoundingClientRect();
      overlayRectRef.current = bounds;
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
      let pendingUpdate: { patch: Partial<MaskLayer>; hudLabel: string } | null = null;
      let rafId: number | null = null;
      let finished = false;
      const syncMode = isJsdom();

      setDraggingHandle(kind);
      setDragHudLabel(formatInitialHud(kind, anchor));
      notifyDragState?.(true);

      const commitLabel =
        kind === "linear-start" || kind === "linear-end"
          ? "Adjust Linear Gradient"
          : kind === "radial-feather" ? "Adjust Mask Feather" : "Adjust Radial Gradient";

      const cancelRaf = () => {
        if (rafId !== null) {
          cancelAnimationFrame(rafId);
          rafId = null;
        }
      };
      const flushPending = () => {
        const next = pendingUpdate;
        if (!next) return;
        pendingUpdate = null;
        setDragHudLabel(next.hudLabel);
        applyGeometry(maskId, next.patch, false);
      };
      const detach = () => {
        cancelRaf();
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
      };
      const onMove = (ev: PointerEvent) => {
        const normX = (ev.clientX - bounds.left) / bounds.width;
        const normY = (ev.clientY - bounds.top) / bounds.height;
        const update = computeDragUpdate(kind, anchor, normX, normY, ev.shiftKey);
        latestPatch = update.patch;
        if (syncMode) {
          setDragHudLabel(update.hudLabel);
          applyGeometry(maskId, update.patch, false);
          return;
        }
        pendingUpdate = update;
        if (rafId === null) {
          flushPending();
          rafId = requestAnimationFrame(() => {
            rafId = null;
            flushPending();
          });
        }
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

  const handleBrushPointerEnter = useCallback(() => {
    const el = overlayRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    overlayRectRef.current = rect.width > 0 && rect.height > 0 ? rect : null;
  }, []);

  const handleBrushHoverMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const overlay = overlayRef.current;
      if (!overlay) return;
      const bounds = overlayRectRef.current ?? overlay.getBoundingClientRect();
      if (bounds.width <= 0 || bounds.height <= 0) return;
      overlayRectRef.current = bounds;
      setCursorDomPosition({
        x: clamp01((e.clientX - bounds.left) / bounds.width),
        y: clamp01((e.clientY - bounds.top) / bounds.height),
      });
    },
    [setCursorDomPosition]
  );

  const handleBrushPointerLeave = useCallback(() => {
    overlayRectRef.current = null;
    setCursorDomPosition(null);
  }, [setCursorDomPosition]);

  const handleBrushPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!isBrushActive || e.button !== 0) return;
      if (e.pointerType === "touch" && !e.isPrimary) return;
      if ((e.target as HTMLElement).closest("button")) return;
      const overlay = overlayRef.current;
      if (!overlay) return;
      const bounds = overlay.getBoundingClientRect();
      overlayRectRef.current = bounds;
      if (bounds.width <= 0 || bounds.height <= 0) return;

      e.preventDefault();
      e.stopPropagation();

      activeDragCleanupRef.current?.();
      activeDragCleanupRef.current = null;

      const maskId = mask.id;
      const targetSubMask = activeBrushSubMask;
      const existingStrokes = targetSubMask
        ? (targetSubMask.brushStrokes ?? [])
        : getMaskBrushStrokes(mask);
      const erase = targetSubMask
        ? e.altKey || altHeldRef.current
        : brushSettings.erase || e.altKey || altHeldRef.current;
      const isSubtractVisual = targetSubMask ? targetSubMask.op === "subtract" && !erase : erase;
      const strokeSettings = { ...brushSettings, erase };
      const startPt: BrushPoint = {
        x: clamp01((e.clientX - bounds.left) / bounds.width),
        y: clamp01((e.clientY - bounds.top) / bounds.height),
      };
      const rawPoints: BrushPoint[] = [startPt];
      let finished = false;
      let rafId: number | null = null;
      let dirty = false;
      const syncMode = isJsdom();

      setCursorDomPosition(startPt);
      setLiveStrokeErase(isSubtractVisual);
      setLiveStrokePoints([startPt]);
      setDragHudLabel(`${isSubtractVisual ? "Subtract" : "Brush"} · Size ${brushSettings.radiusPct}% · Feather ${brushSettings.feather}%`);
      notifyDragState?.(true);

      const buildSubMasksPatch = (nextStrokes: ReturnType<typeof mergeBrushStrokes>) => {
        const subs = Array.isArray(mask.subMasks) ? mask.subMasks : [];
        return {
          subMasks: subs.map((s) =>
            s.id === targetSubMask?.id ? { ...s, brushStrokes: nextStrokes } : s
          ),
        } as unknown as Partial<MaskLayer>;
      };

      const pushPreview = (pts: BrushPoint[]) => {
        const added = buildBrushStrokeSegments(pts, strokeSettings);
        const merged = mergeBrushStrokes(existingStrokes, added);
        if (targetSubMask) {
          applyGeometry(maskId, buildSubMasksPatch(merged), false);
        } else {
          applyGeometry(maskId, { brushStrokes: merged } as unknown as Partial<MaskLayer>, false);
        }
      };
      pushPreview(rawPoints);

      const flushStroke = () => {
        if (!dirty) return;
        dirty = false;
        setLiveStrokePoints([...rawPoints]);
        pushPreview(rawPoints);
      };
      const detach = () => {
        if (rafId !== null) {
          cancelAnimationFrame(rafId);
          rafId = null;
        }
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
      };
      const onMove = (ev: PointerEvent) => {
        const pt: BrushPoint = {
          x: clamp01((ev.clientX - bounds.left) / bounds.width),
          y: clamp01((ev.clientY - bounds.top) / bounds.height),
        };
        setCursorDomPosition(pt);
        const prev = rawPoints[rawPoints.length - 1];
        if (Math.hypot(pt.x - prev.x, pt.y - prev.y) >= 0.002) {
          rawPoints.push(pt);
          dirty = true;
          if (syncMode) {
            flushStroke();
          } else if (rafId === null) {
            flushStroke();
            rafId = requestAnimationFrame(() => {
              rafId = null;
              flushStroke();
            });
          }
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
        if (targetSubMask) {
          const finalStrokes = mergeBrushStrokes(existingStrokes, simplified);
          applyGeometry(
            maskId,
            buildSubMasksPatch(finalStrokes),
            true,
            targetSubMask.op === "subtract" ? "Subtract Brush Stroke" : "Add Brush Stroke"
          );
        } else if (existingStrokes.length + simplified.length > MAX_BRUSH_SEGMENTS) {
          const aspect = bounds.width / Math.max(bounds.height, 1);
          const baked = bakeMaskStrokesToAlphaMap(mask, simplified, aspect, MASK_BRUSH_BAKE_DIM);
          applyGeometry(
            maskId,
            { type: "alphaMap", alphaMap: baked, brushStrokes: [] } as unknown as Partial<MaskLayer>,
            true,
            erase ? "Erase Brush Stroke" : "Brush Stroke"
          );
        } else {
          const finalStrokes = mergeBrushStrokes(existingStrokes, simplified);
          applyGeometry(
            maskId,
            { brushStrokes: finalStrokes } as unknown as Partial<MaskLayer>,
            true,
            erase ? "Erase Brush Stroke" : "Brush Stroke"
          );
        }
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
    [activeBrushSubMask, applyGeometry, brushSettings, isBrushActive, mask, notifyDragState, setCursorDomPosition]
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
      data-mask-overlay-mode={overlayMode}
      data-pins-hidden={pinsHidden ? "true" : "false"}
      data-brush-feather={String(brushSettings.feather)}
      data-brush-mode={isBrushActive ? (effectiveErase ? "erase" : "paint") : "off"}
      onClick={(e) => e.stopPropagation()}
      onPointerDown={isBrushActive ? handleBrushPointerDown : undefined}
      onPointerEnter={isBrushActive ? handleBrushPointerEnter : undefined}
      onPointerMove={isBrushActive ? handleBrushHoverMove : undefined}
      onPointerLeave={isBrushActive ? handleBrushPointerLeave : undefined}
    >
      {showMatteOverlay && (
        <canvas
          ref={matteCanvasRef}
          data-testid="mask-overlay-matte-canvas"
          data-overlay-mode={overlayMode}
          style={MATTE_CANVAS_STYLE}
          aria-hidden="true"
        />
      )}

      {dragHudLabel !== null && (
        <div className="mask-drag-hud tabular-nums" data-testid="mask-drag-hud" role="status" aria-live="polite">
          <span className="mask-drag-hud-dot" aria-hidden="true" />
          <span>{dragHudLabel}</span>
        </div>
      )}

      {!pinsHidden && mask.type === "linear" && (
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

      {!pinsHidden && mask.type === "radial" && (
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
          <g
            ref={cursorGroupRef}
            data-testid="mask-brush-cursor"
            style={{ display: "none" }}
          >
            <circle r={brushOuterPx} className={`mask-brush-cursor-ring ${effectiveErase ? "is-erase" : ""}`} />
            <circle r={brushInnerPx} className="mask-brush-cursor-inner" />
            <line x1={-4} y1={0} x2={4} y2={0} className="mask-brush-cursor-cross" />
            {!effectiveErase && <line x1={0} y1={-4} x2={0} y2={4} className="mask-brush-cursor-cross" />}
          </g>
        </svg>
      )}

      <button
        type="button"
        data-testid="btn-toggle-mask-pins"
        aria-pressed={pinsHidden}
        style={PINS_PILL_STYLE}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation();
          toggleOverlayPinsHidden();
        }}
        title={pinsHidden ? "Show overlay pins (H)" : "Hide overlay pins (H)"}
      >
        {pinsHidden ? <Eye size={12} /> : <EyeOff size={12} />}
        <span>{pinsHidden ? "Show Pins (H)" : "Hide Pins (H)"}</span>
      </button>
    </div>
  );
};
