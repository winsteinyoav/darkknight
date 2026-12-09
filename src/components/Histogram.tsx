import React, { useCallback, useEffect, useRef, useState } from "react";
import { HistogramData } from "../engine/colorPipeline";
import { computePhysicalCanvasSize, getEffectiveDpr } from "../engine/hidpi";
import { ClipChannelColor, formatEditValue } from "../types/darkknight";
import * as histogramChannel from "../store/histogramChannel";
import type { CursorRgbSample } from "../store/histogramChannel";
import { useDevelop, useViewport } from "../store/useDarkKnightStore";
import { VectorscopeCanvas } from "./VectorscopeCanvas";

export type ScopeMode = "overlay" | "parade" | "luma" | "vectorscope";

const EMPTY_CURSOR_RGB = (): CursorRgbSample | null => null;
const useSafeCursorRgb: () => CursorRgbSample | null = (() => {
  try {
    const fn = histogramChannel.useCursorRgb;
    return typeof fn === "function" ? fn : EMPTY_CURSOR_RGB;
  } catch {
    return EMPTY_CURSOR_RGB;
  }
})();

const SCOPE_MODE_OPTIONS: ReadonlyArray<{
  mode: ScopeMode;
  label: string;
  testId: string;
  title: string;
}> = [
  { mode: "overlay", label: "RGB", testId: "btn-scope-overlay", title: "RGB Overlay Histogram" },
  { mode: "parade", label: "Parade", testId: "btn-scope-parade", title: "RGB Parade Scope (R | G | B)" },
  { mode: "luma", label: "Luma", testId: "btn-scope-luma", title: "Rec.709 Luminance Scope" },
  { mode: "vectorscope", label: "Vector", testId: "btn-histogram-mode-vectorscope", title: "Broadcast BT.709 Vectorscope & 123° Skin-Tone I-Line" },
];

/**
 * Maps 3-bit RGB per-channel clipping state to industry-standard indicator colors:
 * R+G+B -> white, R+G -> yellow, G+B -> cyan, R+B -> magenta, single -> red/green/blue, none -> none.
 */
export function computeClippingChannelColor(
  rClip: boolean,
  gClip: boolean,
  bClip: boolean
): ClipChannelColor {
  if (rClip && gClip && bClip) return "white";
  if (rClip && gClip) return "yellow";
  if (gClip && bClip) return "cyan";
  if (rClip && bClip) return "magenta";
  if (rClip) return "red";
  if (gClip) return "green";
  if (bClip) return "blue";
  return "none";
}

const CLIP_CHANNEL_TOOLTIP: Record<ClipChannelColor, string> = {
  none: "",
  red: "Red",
  green: "Green",
  blue: "Blue",
  yellow: "Red + Green (Yellow)",
  cyan: "Green + Blue (Cyan)",
  magenta: "Red + Blue (Magenta)",
  white: "All RGB Channels (White)",
};

export const CLIP_PIXEL_FRACTION_THRESHOLD = 0.0005; // 0.05% of total pixels

export function computeClipPixelThreshold(pixelCount: number): number {
  if (!Number.isFinite(pixelCount) || pixelCount <= 0) return 1;
  return Math.max(1, Math.ceil(pixelCount * CLIP_PIXEL_FRACTION_THRESHOLD));
}

export function isShadowBinClipped(bins: Uint32Array, pixelCount: number): boolean {
  if (pixelCount <= 0) return false;
  const threshold = computeClipPixelThreshold(pixelCount);
  return bins[0] >= threshold;
}

export function isHighlightBinClipped(bins: Uint32Array, pixelCount: number): boolean {
  if (pixelCount <= 0) return false;
  const threshold = computeClipPixelThreshold(pixelCount);
  return bins[255] >= threshold;
}

interface HistogramProps {
  data?: HistogramData | null;
}

type HistogramZoneKey =
  | "blacks"
  | "shadows"
  | "exposure"
  | "highlights"
  | "whites";

interface HistogramZoneSpec {
  key: HistogramZoneKey;
  label: string;
  shortLabel: string;
  startPct: number;
  widthPct: number;
  min: number;
  max: number;
  step: number;
  perPx: number;
}

const HISTOGRAM_ZONES: readonly HistogramZoneSpec[] = [
  { key: "blacks", label: "Blacks", shortLabel: "Blacks", startPct: 0, widthPct: 20, min: -100, max: 100, step: 1, perPx: 1 },
  { key: "shadows", label: "Shadows", shortLabel: "Shadows", startPct: 20, widthPct: 20, min: -100, max: 100, step: 1, perPx: 1 },
  { key: "exposure", label: "Exposure", shortLabel: "Exp", startPct: 40, widthPct: 20, min: -5.0, max: 5.0, step: 0.05, perPx: 0.02 },
  { key: "highlights", label: "Highlights", shortLabel: "High", startPct: 60, widthPct: 20, min: -100, max: 100, step: 1, perPx: 1 },
  { key: "whites", label: "Whites", shortLabel: "Whites", startPct: 80, widthPct: 20, min: -100, max: 100, step: 1, perPx: 1 },
] as const;

const DEFAULT_WIDTH = 256;
const DEFAULT_HEIGHT = 108;

function pickZoneIndex(clientX: number, rect: DOMRect): number {
  if (rect.width <= 0) return 2;
  const norm = Math.min(0.9999, Math.max(0, (clientX - rect.left) / rect.width));
  return Math.min(4, Math.max(0, Math.floor(norm * 5)));
}

function drawBinsRegion(
  ctx: CanvasRenderingContext2D,
  bins: Uint32Array,
  maxVal: number,
  x0: number,
  width: number,
  cssH: number,
  maxH: number,
  fillStyle: string,
  strokeStyle?: string,
  lineWidth = 1
): void {
  const xScale = width / 255;
  ctx.fillStyle = fillStyle;
  ctx.beginPath();
  ctx.moveTo(x0, cssH);
  for (let i = 0; i < 256; i++) {
    const norm = Math.min(1, bins[i] / maxVal);
    const h = Math.pow(norm, 0.78) * maxH;
    ctx.lineTo(x0 + i * xScale, cssH - h);
  }
  ctx.lineTo(x0 + width, cssH);
  ctx.closePath();
  ctx.fill();

  if (strokeStyle) {
    ctx.strokeStyle = strokeStyle;
    ctx.lineWidth = lineWidth;
    ctx.beginPath();
    for (let i = 0; i < 256; i++) {
      const norm = Math.min(1, bins[i] / maxVal);
      const y = cssH - Math.pow(norm, 0.78) * maxH;
      const x = x0 + i * xScale;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
  }
}

/**
 * Isolated leaf subscriber to `histogramChannel.useCursorRgb()`:
 * updates live R% G% B% · L* telemetry at pointer frequency with ZERO
 * re-renders in Histogram canvas, DevelopPanel, DevelopView, Filmstrip, or TopBar.
 */
const CursorRgbReadout: React.FC = React.memo(() => {
  const sample = useSafeCursorRgb();
  const active = sample !== null;
  return (
    <div
      data-testid="cursor-rgb-readout"
      data-active={active ? "true" : "false"}
      className={`cursor-rgb-readout tabular-nums ${active ? "is-active" : ""}`}
      aria-live="off"
    >
      <span className="cursor-rgb-ch cursor-rgb-ch-r">
        <span className="cursor-rgb-tag">R</span>{" "}
        <span>{active ? `${sample.rPct.toFixed(1)}%` : "—"}</span>
      </span>{" "}
      <span className="cursor-rgb-ch cursor-rgb-ch-g">
        <span className="cursor-rgb-tag">G</span>{" "}
        <span>{active ? `${sample.gPct.toFixed(1)}%` : "—"}</span>
      </span>{" "}
      <span className="cursor-rgb-ch cursor-rgb-ch-b">
        <span className="cursor-rgb-tag">B</span>{" "}
        <span>{active ? `${sample.bPct.toFixed(1)}%` : "—"}</span>
      </span>{" "}
      <span className="cursor-rgb-sep" aria-hidden="true">·</span>{" "}
      <span className="cursor-rgb-ch cursor-rgb-ch-l">
        <span className="cursor-rgb-tag">L*</span>{" "}
        <span>{active ? sample.lStar.toFixed(1) : "—"}</span>
      </span>
    </div>
  );
});
CursorRgbReadout.displayName = "CursorRgbReadout";

export const Histogram: React.FC<HistogramProps> = ({ data }) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const liveHistogram = histogramChannel.useHistogramData();
  const activeData = liveHistogram ?? data ?? null;

  const {
    showShadowClipping,
    showHighlightClipping,
    toggleShadowClipping,
    toggleHighlightClipping,
  } = useViewport();
  const { activeEdits, updateEditPatch } = useDevelop();

  const dpr = getEffectiveDpr();
  const [scopeMode, setScopeMode] = useState<ScopeMode>("overlay");
  const [cssSize, setCssSize] = useState<{ width: number; height: number }>({
    width: DEFAULT_WIDTH,
    height: DEFAULT_HEIGHT,
  });
  const [hoveredZoneIdx, setHoveredZoneIdx] = useState<number | null>(null);
  const [draggingZoneIdx, setDraggingZoneIdx] = useState<number | null>(null);
  const draggingRef = useRef<boolean>(false);

  const shadowClipColor: ClipChannelColor = activeData
    ? computeClippingChannelColor(
        isShadowBinClipped(activeData.r, activeData.pixelCount),
        isShadowBinClipped(activeData.g, activeData.pixelCount),
        isShadowBinClipped(activeData.b, activeData.pixelCount)
      )
    : "none";
  const highlightClipColor: ClipChannelColor = activeData
    ? computeClippingChannelColor(
        isHighlightBinClipped(activeData.r, activeData.pixelCount),
        isHighlightBinClipped(activeData.g, activeData.pixelCount),
        isHighlightBinClipped(activeData.b, activeData.pixelCount)
      )
    : "none";

  const anyShadowEdgePixel =
    activeData != null &&
    (activeData.r[0] > 0 || activeData.g[0] > 0 || activeData.b[0] > 0);
  const anyHighlightEdgePixel =
    activeData != null &&
    (activeData.r[255] > 0 || activeData.g[255] > 0 || activeData.b[255] > 0);

  const hasShadowClip =
    shadowClipColor !== "none" ||
    (!anyShadowEdgePixel && Boolean(activeData?.hasShadowClipping));
  const hasHighlightClip =
    highlightClipColor !== "none" ||
    (!anyHighlightEdgePixel && Boolean(activeData?.hasHighlightClipping));
  const shadowClipTooltip =
    shadowClipColor !== "none"
      ? `Shadow Clipping: ${CLIP_CHANNEL_TOOLTIP[shadowClipColor]} — Press J`
      : "Shadow Clipping Warning (J)";
  const highlightClipTooltip =
    highlightClipColor !== "none"
      ? `Highlight Clipping: ${CLIP_CHANNEL_TOOLTIP[highlightClipColor]} — Press J`
      : "Highlight Clipping Warning (J)";

  // 5 tonal drag zones only apply to single-axis luminance/RGB histograms (never Parade or Vectorscope!)
  const tonalZonesEnabled = scopeMode === "overlay" || scopeMode === "luma";
  const activeZoneIdx = tonalZonesEnabled ? (draggingZoneIdx ?? hoveredZoneIdx) : null;
  const activeZone =
    activeZoneIdx !== null ? HISTOGRAM_ZONES[activeZoneIdx] : null;

  useEffect(() => {
    if (!tonalZonesEnabled) {
      setHoveredZoneIdx(null);
      setDraggingZoneIdx(null);
      draggingRef.current = false;
    }
  }, [tonalZonesEnabled]);

  // Observe CSS canvas dimensions for crisp HiDPI backing store (guarded for jsdom)
  useEffect(() => {
    if (scopeMode === "vectorscope") return undefined;
    const canvas = canvasRef.current;
    if (!canvas) return undefined;

    const syncCssSize = () => {
      const rect =
        typeof canvas.getBoundingClientRect === "function"
          ? canvas.getBoundingClientRect()
          : null;
      const nextW =
        rect && rect.width > 0 ? Math.round(rect.width) : DEFAULT_WIDTH;
      const nextH =
        rect && rect.height > 0 ? Math.round(rect.height) : DEFAULT_HEIGHT;
      setCssSize((prev) =>
        prev.width === nextW && prev.height === nextH
          ? prev
          : { width: nextW, height: nextH }
      );
    };

    syncCssSize();
    if (typeof ResizeObserver !== "undefined") {
      const observer = new ResizeObserver(() => syncCssSize());
      observer.observe(canvas);
      return () => observer.disconnect();
    }
    return undefined;
  }, [scopeMode]);

  const physSize = computePhysicalCanvasSize(cssSize.width, cssSize.height, dpr);

  useEffect(() => {
    if (scopeMode === "vectorscope") return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const cssW = cssSize.width;
    const cssH = cssSize.height;
    const { width: physW, height: physH } = computePhysicalCanvasSize(
      cssW,
      cssH,
      dpr
    );
    if (canvas.width !== physW || canvas.height !== physH) {
      canvas.width = physW;
      canvas.height = physH;
    }
    if (typeof ctx.setTransform === "function") {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    // Dark neutral histogram backdrop (#1c1c1c)
    ctx.globalCompositeOperation = "source-over";
    ctx.fillStyle = "#1c1c1c";
    ctx.fillRect(0, 0, cssW, cssH);

    // Subtle hovered/active tonal zone band (disabled in RGB Parade mode)
    if (tonalZonesEnabled && activeZoneIdx !== null) {
      const bandX = Math.round((activeZoneIdx / 5) * cssW);
      const bandW = Math.round(((activeZoneIdx + 1) / 5) * cssW) - bandX;
      ctx.fillStyle =
        draggingZoneIdx !== null
          ? "rgba(255, 255, 255, 0.12)"
          : "rgba(255, 255, 255, 0.08)";
      ctx.fillRect(bandX, 0, bandW, cssH);
    }

    const maxH = Math.max(1, cssH - 6);

    if (scopeMode === "parade") {
      // Subtle horizontal amplitude reference lines (25% / 50% / 75%)
      ctx.strokeStyle = "rgba(255, 255, 255, 0.05)";
      ctx.lineWidth = 1;
      for (const frac of [0.25, 0.5, 0.75]) {
        const y = Math.round(cssH * frac) + 0.5;
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(cssW, y);
        ctx.stroke();
      }

      const col1 = Math.floor(cssW / 3);
      const col2 = Math.floor((cssW * 2) / 3);

      if (activeData && activeData.pixelCount > 0) {
        const maxVal = Math.max(1, activeData.maxCount);
        drawBinsRegion(ctx, activeData.r, maxVal, 0, Math.max(1, col1 - 1), cssH, maxH, "rgba(224, 72, 72, 0.72)", "#e04848", 1);
        drawBinsRegion(ctx, activeData.g, maxVal, col1 + 1, Math.max(1, col2 - col1 - 2), cssH, maxH, "rgba(76, 184, 102, 0.72)", "#4cb866", 1);
        drawBinsRegion(ctx, activeData.b, maxVal, col2 + 1, Math.max(1, cssW - col2 - 1), cssH, maxH, "rgba(74, 137, 220, 0.76)", "#4a89dc", 1);
      }

      // Crisp 1px darkroom dividers between Red | Green | Blue columns
      ctx.strokeStyle = "#3a3a3a";
      ctx.lineWidth = 1;
      for (const divX of [col1, col2]) {
        const x = divX + 0.5;
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, cssH);
        ctx.stroke();
      }
      return;
    }

    // 4-stop tonal zone grid lines (Blacks | Shadows | Exposure | Highlights | Whites)
    ctx.strokeStyle = "rgba(255, 255, 255, 0.08)";
    ctx.lineWidth = 1;
    for (let stop = 1; stop <= 4; stop++) {
      const x = Math.round((stop / 5) * cssW) + 0.5;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, cssH);
      ctx.stroke();
    }

    if (!activeData || activeData.pixelCount === 0) return;

    const maxVal = Math.max(1, activeData.maxCount);

    if (scopeMode === "luma") {
      drawBinsRegion(
        ctx,
        activeData.luma,
        maxVal,
        0,
        cssW,
        cssH,
        maxH,
        "rgba(224, 224, 224, 0.34)",
        "#e0e0e0",
        1.25
      );
      return;
    }

    // Default "overlay": additive/screen RGB channels + subtle luminance silhouette
    ctx.globalCompositeOperation = "screen";
    drawBinsRegion(ctx, activeData.r, maxVal, 0, cssW, cssH, maxH, "rgba(224, 68, 68, 0.72)");
    drawBinsRegion(ctx, activeData.g, maxVal, 0, cssW, cssH, maxH, "rgba(64, 196, 102, 0.72)");
    drawBinsRegion(ctx, activeData.b, maxVal, 0, cssW, cssH, maxH, "rgba(72, 134, 240, 0.78)");

    ctx.globalCompositeOperation = "source-over";
    const xScale = cssW / 255;
    ctx.strokeStyle = "rgba(235, 235, 235, 0.55)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let i = 0; i < 256; i++) {
      const norm = Math.min(1, activeData.luma[i] / maxVal);
      const y = cssH - Math.pow(norm, 0.78) * maxH;
      const x = i * xScale;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
  }, [activeData, activeZoneIdx, draggingZoneIdx, cssSize.width, cssSize.height, dpr, scopeMode, tonalZonesEnabled]);

  const handleCanvasPointerMove = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>) => {
      if (!tonalZonesEnabled || draggingRef.current) return;
      const canvas = canvasRef.current;
      if (!canvas) return;
      const idx = pickZoneIndex(e.clientX, canvas.getBoundingClientRect());
      setHoveredZoneIdx((prev) => (prev === idx ? prev : idx));
    },
    [tonalZonesEnabled]
  );

  const handleCanvasPointerLeave = useCallback(() => {
    if (draggingRef.current) return;
    setHoveredZoneIdx(null);
  }, []);

  const handleCanvasPointerDown = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>) => {
      if (!tonalZonesEnabled || e.button !== 0 || !activeEdits) return;
      const canvas = canvasRef.current;
      if (!canvas) return;
      e.preventDefault();

      const idx = pickZoneIndex(e.clientX, canvas.getBoundingClientRect());
      const zone = HISTOGRAM_ZONES[idx];
      const startX = e.clientX;
      const startVal = activeEdits[zone.key];
      let lastSnapped = startVal;
      let didMove = false;

      draggingRef.current = true;
      setHoveredZoneIdx(idx);
      setDraggingZoneIdx(idx);

      const onMove = (ev: PointerEvent) => {
        const dx = ev.clientX - startX;
        if (!didMove && Math.abs(dx) < 1) return;
        didMove = true;
        const raw = startVal + dx * zone.perPx;
        const clamped = Math.min(zone.max, Math.max(zone.min, raw));
        const snapped =
          zone.step < 1
            ? Math.round(clamped / zone.step) * zone.step
            : Math.round(clamped);
        lastSnapped = snapped;
        updateEditPatch({ [zone.key]: snapped }, undefined, false);
      };

      const onUp = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
        draggingRef.current = false;
        setDraggingZoneIdx(null);
        if (didMove) {
          updateEditPatch(
            { [zone.key]: lastSnapped },
            `${zone.label} ${formatEditValue(zone.key, lastSnapped)}`,
            true
          );
        }
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    },
    [activeEdits, tonalZonesEnabled, updateEditPatch]
  );

  const currentZoneVal =
    activeZone && activeEdits ? activeEdits[activeZone.key] : 0;

  return (
    <div className="histogram-box">
      <div className="histogram-scope-header">
        <span className="histogram-scope-title">Scope</span>
        <div
          className="histogram-scope-switcher"
          role="group"
          aria-label="Histogram Scope Mode"
        >
          {SCOPE_MODE_OPTIONS.map((opt) => (
            <button
              key={opt.mode}
              type="button"
              data-testid={opt.testId}
              className={`histogram-scope-btn ${scopeMode === opt.mode ? "is-active" : ""}`}
              aria-pressed={scopeMode === opt.mode}
              title={opt.title}
              onClick={() => setScopeMode(opt.mode)}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      <div className="histogram-canvas-stage">
        <button
          type="button"
          data-testid="btn-clip-shadows"
          className={`histogram-clip-btn clip-shadows clip-channel-${shadowClipColor} ${
            hasShadowClip ? "is-detected is-clipped" : ""
          } ${showShadowClipping ? "is-active" : ""}`}
          data-clipped={hasShadowClip ? "true" : "false"}
          data-active={showShadowClipping ? "true" : "false"}
          data-shadow-clip-color={shadowClipColor}
          aria-pressed={showShadowClipping}
          aria-label="Toggle shadow clipping warning"
          title={shadowClipTooltip}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={toggleShadowClipping}
        >
          <svg width="9" height="9" viewBox="0 0 10 10" aria-hidden="true">
            <polygon points="5,1 9,8.5 1,8.5" fill="currentColor" />
          </svg>
        </button>

        <button
          type="button"
          data-testid="btn-clip-highlights"
          className={`histogram-clip-btn clip-highlights clip-channel-${highlightClipColor} ${
            hasHighlightClip ? "is-detected is-clipped" : ""
          } ${showHighlightClipping ? "is-active" : ""}`}
          data-clipped={hasHighlightClip ? "true" : "false"}
          data-active={showHighlightClipping ? "true" : "false"}
          data-highlight-clip-color={highlightClipColor}
          aria-pressed={showHighlightClipping}
          aria-label="Toggle highlight clipping warning"
          title={highlightClipTooltip}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={toggleHighlightClipping}
        >
          <svg width="9" height="9" viewBox="0 0 10 10" aria-hidden="true">
            <polygon points="5,1 9,8.5 1,8.5" fill="currentColor" />
          </svg>
        </button>

        {tonalZonesEnabled && activeZone && activeEdits && (
          <div
            className={`histogram-zone-hud tabular-nums ${
              draggingZoneIdx !== null ? "is-dragging" : ""
            }`}
            data-testid="histogram-zone-label"
            data-zone={activeZone.key}
          >
            <span>{activeZone.label}</span>
            <span className="histogram-zone-hud-val">
              {formatEditValue(activeZone.key, currentZoneVal)}
            </span>
          </div>
        )}

        {scopeMode === "vectorscope" ? (
          <div
            data-testid="develop-histogram"
            data-scope-mode="vectorscope"
            className="vectorscope-stage"
          >
            <VectorscopeCanvas data={activeData} />
          </div>
        ) : (
          <canvas
            ref={canvasRef}
            data-testid="develop-histogram"
            data-dpr={String(dpr)}
            data-scope-mode={scopeMode}
            data-tonal-scrub={tonalZonesEnabled ? "true" : "false"}
            width={physSize.width}
            height={physSize.height}
            className={`histogram-canvas ${activeEdits && tonalZonesEnabled ? "is-scrubbable" : ""}`}
            aria-label={
              scopeMode === "parade"
                ? "RGB Parade Scope (Red | Green | Blue)"
                : "Live RGB Histogram — drag horizontally to scrub tonal zones"
            }
            onPointerEnter={handleCanvasPointerMove}
            onPointerMove={handleCanvasPointerMove}
            onPointerLeave={handleCanvasPointerLeave}
            onPointerDown={handleCanvasPointerDown}
          />
        )}
      </div>

      {tonalZonesEnabled && (
        <div className="histogram-zone-labels" data-testid="histogram-zone-labels">
          {HISTOGRAM_ZONES.map((z, idx) => (
            <span
              key={z.key}
              className={activeZoneIdx === idx ? "is-active" : undefined}
            >
              {z.shortLabel}
            </span>
          ))}
        </div>
      )}
      {scopeMode === "parade" && (
        <div className="histogram-zone-labels histogram-parade-labels" data-testid="histogram-parade-labels">
          <span className="parade-label-r">Red</span>
          <span className="parade-label-g">Green</span>
          <span className="parade-label-b">Blue</span>
        </div>
      )}

      <CursorRgbReadout />
    </div>
  );
};
