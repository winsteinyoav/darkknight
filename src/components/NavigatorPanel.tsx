import React, { useCallback, useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronRight, Compass } from "lucide-react";
import { ZoomLevel } from "../types/darkknight";
import { computeTrue1to1CssSize, getEffectiveDpr } from "../engine/hidpi";
import { usePhotoPreview, usePhotoThumbnail } from "../services/mediaCache";
import { useDevelop, useMediaCache, useViewport } from "../store/useDarkKnightStore";
import { SafeImage } from "./SafeImage";
import {
  STAGE_SURROUND_HEX,
  STAGE_SURROUND_LABELS,
  STAGE_SURROUND_ORDER,
  setStageSurround,
  useStageSurround,
} from "./DevelopStageOverlays";
import { setAutoSyncEnabled, useAutoSyncEnabled } from "./CopySettingsModal";

export interface NavigatorViewportRect {
  visible: boolean;
  widthPct: number;
  heightPct: number;
  leftPct: number;
  topPct: number;
  panSpanX: number;
  panSpanY: number;
  maxCenterShiftX: number;
  maxCenterShiftY: number;
}

const ZOOM_OPTIONS: ReadonlyArray<{
  level: ZoomLevel; label: string; testId: string; title: string;
}> = [
  { level: "fit", label: "Fit", testId: "btn-nav-zoom-fit", title: "Fit photo in viewport" },
  { level: 1, label: "1:1", testId: "btn-nav-zoom-100", title: "Zoom to 100% (1:1)" },
  { level: 2, label: "2:1", testId: "btn-nav-zoom-200", title: "Zoom to 200% (2:1)" },
  { level: 4, label: "4:1", testId: "btn-nav-zoom-400", title: "Zoom to 400% (4:1)" },
  { level: 8, label: "8:1", testId: "btn-nav-zoom-800", title: "Zoom to 800% (8:1)" },
];

const clamp = (v: number, min: number, max: number): number => Math.min(max, Math.max(min, v));

/** Pure bidirectional mapping from `(zoomLevel, panOffset)` to Navigator viewport rect. */
export function computeNavigatorViewportRect(
  zoomLevel: ZoomLevel,
  panOffset: { x: number; y: number },
  photoWidth: number,
  photoHeight: number,
  stageWidth = 720,
  stageHeight = 500,
  dpr = 1
): NavigatorViewportRect {
  const numericZoom = typeof zoomLevel === "number" ? zoomLevel : 0;
  if (zoomLevel === "fit" || !Number.isFinite(numericZoom) || numericZoom < 1) {
    return {
      visible: false, widthPct: 100, heightPct: 100, leftPct: 0, topPct: 0,
      panSpanX: 0, panSpanY: 0, maxCenterShiftX: 0, maxCenterShiftY: 0,
    };
  }
  const safeW = Math.max(1, Number.isFinite(photoWidth) ? photoWidth : 1200);
  const safeH = Math.max(1, Number.isFinite(photoHeight) ? photoHeight : 800);
  const safeStageW = Math.max(160, Number.isFinite(stageWidth) ? stageWidth : 720);
  const safeStageH = Math.max(120, Number.isFinite(stageHeight) ? stageHeight : 500);
  const true1to1 = computeTrue1to1CssSize(safeW, safeH, dpr);
  const zoomedW = Math.max(1, true1to1.cssWidth * numericZoom);
  const zoomedH = Math.max(1, true1to1.cssHeight * numericZoom);

  const fracW = clamp(safeStageW / zoomedW, 0.05, 0.82);
  const fracH = clamp(safeStageH / zoomedH, 0.05, 0.82);
  const maxCenterShiftX = Math.max(0.05, 0.5 - fracW / 2);
  const maxCenterShiftY = Math.max(0.05, 0.5 - fracH / 2);
  const panSpanX = Math.max(160, Math.round((zoomedW - safeStageW) * 0.5), Math.round(240 * numericZoom));
  const panSpanY = Math.max(120, Math.round((zoomedH - safeStageH) * 0.5), Math.round(180 * numericZoom));

  const normShiftX = clamp((Number.isFinite(panOffset.x) ? panOffset.x : 0) / panSpanX, -1, 1);
  const normShiftY = clamp((Number.isFinite(panOffset.y) ? panOffset.y : 0) / panSpanY, -1, 1);
  const cx = clamp(0.5 - normShiftX * maxCenterShiftX, fracW / 2, 1 - fracW / 2);
  const cy = clamp(0.5 - normShiftY * maxCenterShiftY, fracH / 2, 1 - fracH / 2);

  return {
    visible: true,
    widthPct: Number((fracW * 100).toFixed(2)),
    heightPct: Number((fracH * 100).toFixed(2)),
    leftPct: Number(((cx - fracW / 2) * 100).toFixed(2)),
    topPct: Number(((cy - fracH / 2) * 100).toFixed(2)),
    panSpanX, panSpanY, maxCenterShiftX, maxCenterShiftY,
  };
}

/** Inverse mapping: converts a normalized `[0, 1]^2` Navigator point to `panOffset`. */
export function computePanFromNavigatorPoint(
  normX: number, normY: number, rect: NavigatorViewportRect
): { x: number; y: number } {
  if (!rect.visible || rect.panSpanX <= 0 || rect.panSpanY <= 0) return { x: 0, y: 0 };
  const shiftX = clamp((0.5 - clamp(normX, 0, 1)) / rect.maxCenterShiftX, -1, 1);
  const shiftY = clamp((0.5 - clamp(normY, 0, 1)) / rect.maxCenterShiftY, -1, 1);
  return { x: Math.round(shiftX * rect.panSpanX), y: Math.round(shiftY * rect.panSpanY) };
}

function measureStageElement(el: Element | null): { width: number; height: number } {
  if (el instanceof HTMLElement) {
    const r = el.getBoundingClientRect();
    if (r.width >= 160 && r.height >= 120) {
      return { width: Math.round(r.width), height: Math.round(r.height) };
    }
  }
  return { width: 720, height: 500 };
}

export const NavigatorPanel: React.FC = React.memo(() => {
  const { selectedPhoto, selectedPhotoCount } = useDevelop();
  const { zoomLevel, panOffset, cropMode, setZoomLevel, setPanOffset } = useViewport();
  const cache = useMediaCache();
  const thumb = usePhotoThumbnail(selectedPhoto?.id, cache);
  const preview = usePhotoPreview(selectedPhoto?.id, cache);
  const surroundMode = useStageSurround();
  const autoSyncEnabled = useAutoSyncEnabled();

  const [isOpen, setIsOpen] = useState(true);
  const [isDragging, setIsDragging] = useState(false);
  const [stageDims, setStageDims] = useState<{ width: number; height: number }>({
    width: 720,
    height: 500,
  });
  const previewBoxRef = useRef<HTMLDivElement | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => () => { dragCleanupRef.current?.(); dragCleanupRef.current = null; }, []);

  // Cache stage viewport dimensions via ResizeObserver instead of querying DOM on every pan frame
  useEffect(() => {
    if (typeof document === "undefined") return undefined;
    const stageEl = document.querySelector('[data-testid="develop-stage-viewport"]');
    const syncDims = () => {
      const next = measureStageElement(stageEl);
      setStageDims((prev) =>
        prev.width === next.width && prev.height === next.height ? prev : next
      );
    };
    syncDims();
    if (stageEl && typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver((entries) => {
        const entry = entries[0];
        if (entry && entry.contentRect.width >= 160 && entry.contentRect.height >= 120) {
          const w = Math.round(entry.contentRect.width);
          const h = Math.round(entry.contentRect.height);
          setStageDims((prev) => (prev.width === w && prev.height === h ? prev : { width: w, height: h }));
        } else {
          syncDims();
        }
      });
      ro.observe(stageEl);
      return () => ro.disconnect();
    }
    window.addEventListener("resize", syncDims);
    return () => window.removeEventListener("resize", syncDims);
  }, []);

  const photoW = selectedPhoto?.width ?? 1200;
  const photoH = selectedPhoto?.height ?? 800;
  const effectiveZoom: ZoomLevel = cropMode ? "fit" : zoomLevel;
  const navRect = computeNavigatorViewportRect(
    effectiveZoom, panOffset, photoW, photoH, stageDims.width, stageDims.height, getEffectiveDpr()
  );

  const updatePanFromClient = useCallback(
    (clientX: number, clientY: number, bounds: DOMRect, snapshot: NavigatorViewportRect) => {
      if (bounds.width <= 0 || bounds.height <= 0) return;
      const nx = clamp((clientX - bounds.left) / bounds.width, 0, 1);
      const ny = clamp((clientY - bounds.top) / bounds.height, 0, 1);
      setPanOffset(computePanFromNavigatorPoint(nx, ny, snapshot));
    },
    [setPanOffset]
  );

  const handleStagePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0 || !selectedPhoto || !navRect.visible) return;
      const box = previewBoxRef.current;
      if (!box) return;
      const bounds = box.getBoundingClientRect();
      if (bounds.width <= 0 || bounds.height <= 0) return;
      e.preventDefault();
      e.stopPropagation();

      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
      const snapshot = navRect;
      setIsDragging(true);
      updatePanFromClient(e.clientX, e.clientY, bounds, snapshot);

      const onMove = (ev: PointerEvent) => updatePanFromClient(ev.clientX, ev.clientY, bounds, snapshot);
      const detach = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
      };
      const onUp = () => { detach(); dragCleanupRef.current = null; setIsDragging(false); };
      dragCleanupRef.current = () => { detach(); setIsDragging(false); };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    },
    [navRect, selectedPhoto, updatePanFromClient]
  );

  const disabled = !selectedPhoto || cropMode;
  const aspectRatio = `${Math.max(1, photoW)} / ${Math.max(1, photoH)}`;

  return (
    <section
      className="accordion-section navigator-panel-section"
      data-testid="navigator-panel"
      data-zoom-level={effectiveZoom === "fit" ? "fit" : String(Math.round(effectiveZoom * 100))}
    >
      <div className="accordion-header navigator-header">
        <button
          type="button" className="navigator-collapse-btn" aria-expanded={isOpen}
          onClick={() => setIsOpen((v) => !v)}
        >
          {isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          <Compass size={12} className="accordion-icon" />
          <span>Navigator</span>
        </button>
        <div className="navigator-zoom-pills" role="group" aria-label="Navigator zoom presets">
          {ZOOM_OPTIONS.map((opt) => {
            const isActive = effectiveZoom === opt.level;
            return (
              <button
                key={opt.testId} type="button" data-testid={opt.testId}
                aria-pressed={isActive} disabled={disabled} title={opt.title}
                className={`navigator-zoom-pill tabular-nums ${isActive ? "is-active" : ""}`}
                onClick={(e) => { e.stopPropagation(); setZoomLevel(opt.level); }}
              >
                {opt.label}
              </button>
            );
          })}
        </div>
      </div>

      {isOpen && (
        <div className="navigator-stage-wrap">
          {selectedPhoto ? (
            <div
              ref={previewBoxRef}
              className={`navigator-preview-stage ${navRect.visible ? "is-zoomed" : ""} ${isDragging ? "is-dragging" : ""}`}
              style={{ aspectRatio }}
              onPointerDown={handleStagePointerDown}
              title={navRect.visible ? "Click or drag to pan zoomed photo" : "Select 1:1 or 2:1 to pan with Navigator"}
            >
              <SafeImage
                src={thumb?.dataUrl}
                fallbackSrc={preview?.dataUrl}
                alt={selectedPhoto.fileName}
                data-testid="navigator-preview-img"
                className="navigator-preview-img"
                draggable={false}
                renderFallback={() => (
                  <div
                    data-testid="navigator-preview-img"
                    className="navigator-preview-placeholder"
                    aria-label={selectedPhoto.fileName}
                  >
                    <span className="truncate">{selectedPhoto.fileName}</span>
                  </div>
                )}
              />
              {navRect.visible && (
                <div
                  data-testid="navigator-viewport-rect"
                  className={`navigator-viewport-rect ${isDragging ? "is-dragging" : ""}`}
                  style={{
                    left: `${navRect.leftPct}%`, top: `${navRect.topPct}%`,
                    width: `${navRect.widthPct}%`, height: `${navRect.heightPct}%`,
                  }}
                />
              )}
            </div>
          ) : (
            <div className="navigator-empty-state">No photo selected</div>
          )}
          <div className="surround-selector-row" data-testid="surround-gray-selector">
            <span className="surround-selector-label">Surround</span>
            <div className="surround-swatch-group" role="radiogroup" aria-label="Canvas Surround Gray">
              {STAGE_SURROUND_ORDER.map((mode) => {
                const isSelected = surroundMode === mode;
                const label = STAGE_SURROUND_LABELS[mode];
                const hex = STAGE_SURROUND_HEX[mode];
                return (
                  <button
                    key={mode}
                    type="button"
                    role="radio"
                    aria-checked={isSelected}
                    data-testid={`btn-surround-${mode}`}
                    className={`surround-swatch-btn ${isSelected ? "is-active" : ""}`}
                    style={{ backgroundColor: hex }}
                    title={`Surround: ${label} (${hex})`}
                    aria-label={`Surround ${label}`}
                    onClick={() => setStageSurround(mode)}
                  />
                );
              })}
            </div>
          </div>
          {autoSyncEnabled && selectedPhotoCount >= 2 && (
            <button
              type="button"
              data-testid="auto-sync-indicator"
              className="auto-sync-indicator-pill tabular-nums"
              title="Auto Sync is active — committed edits propagate to all selected photos. Click to turn off."
              onClick={() => setAutoSyncEnabled(false)}
            >
              AUTO SYNC ({selectedPhotoCount})
            </button>
          )}
        </div>
      )}
    </section>
  );
});
NavigatorPanel.displayName = "NavigatorPanel";
