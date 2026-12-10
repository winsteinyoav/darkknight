import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { AlertTriangle, MoveHorizontal, MoveVertical, RotateCcw } from "lucide-react";
import { computeNeutralizingWb, getOutputDimensions } from "../engine/colorPipeline";
import { computeHiDpiUploadMaxDim, computeTrue1to1CssSize, getEffectiveDpr } from "../engine/hidpi";
import { DevelopRenderer, loadCachedPreviewImage } from "../engine/webglRenderer";
import {
  applyCurveTatDelta, applyHslTatDelta, computeCurveTatWeights, computeHslTatWeights,
  formatCurveTatHudLabel, formatHslTatHudLabel,
} from "../engine/tatMath";
import {
  ClippingThresholdMode, CropAspectPreset, EditSettings, HslChannel, MaskLayer, PhotoRecord, SpotRemoval, ZoomLevel,
} from "../types/darkknight";
import { SplitOrientation } from "../store/storeTypes";
import { usePhotoPreview } from "../services/mediaCache";
import { useMediaCache } from "../store/useDarkKnightStore";
import { CropOverlay } from "./CropOverlay";
import { MaskCanvasOverlay } from "./MaskCanvasOverlay";
import { SpotOverlay } from "./SpotOverlay";

// ============================================================================
// Stage Surround Gray & Side-by-Side Before/After Pub/Sub Stores
// ============================================================================

export type StageSurround =
  | "dark-gray"
  | "black"
  | "mid-gray"
  | "light-gray"
  | "white";

export const STAGE_SURROUND_STORAGE_KEY = "dk-stage-surround";

export const STAGE_SURROUND_ORDER: readonly StageSurround[] = [
  "dark-gray",
  "black",
  "mid-gray",
  "light-gray",
  "white",
];

export const STAGE_SURROUND_HEX: Record<StageSurround, string> = {
  "dark-gray": "#1e1e1e",
  black: "#0c0c0c",
  "mid-gray": "#555555",
  "light-gray": "#a0a0a0",
  white: "#e8e8e8",
};

export const STAGE_SURROUND_LABELS: Record<StageSurround, string> = {
  "dark-gray": "Dark Gray",
  black: "Black",
  "mid-gray": "Mid Gray",
  "light-gray": "Light Gray",
  white: "White",
};

function readInitialStageSurround(): StageSurround {
  try {
    if (typeof localStorage !== "undefined") {
      const saved = localStorage.getItem(STAGE_SURROUND_STORAGE_KEY);
      if (saved && (STAGE_SURROUND_ORDER as readonly string[]).includes(saved)) {
        return saved as StageSurround;
      }
    }
  } catch {
    // ignore storage errors
  }
  return "dark-gray";
}

function syncStageSurroundDom(surround: StageSurround): void {
  if (typeof document === "undefined" || !document.documentElement) return;
  document.documentElement.setAttribute("data-surround", surround);
  document.documentElement.style.setProperty(
    "--dk-stage-surround",
    STAGE_SURROUND_HEX[surround]
  );
}

let stageSurroundState: StageSurround = readInitialStageSurround();
syncStageSurroundDom(stageSurroundState);
const stageSurroundListeners = new Set<() => void>();

export function getStageSurround(): StageSurround {
  return stageSurroundState;
}

export function setStageSurround(surround: StageSurround): void {
  if (!(STAGE_SURROUND_ORDER as readonly string[]).includes(surround)) return;
  stageSurroundState = surround;
  syncStageSurroundDom(surround);
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(STAGE_SURROUND_STORAGE_KEY, surround);
    }
  } catch {
    // ignore storage errors
  }
  for (const fn of stageSurroundListeners) fn();
}

export function cycleStageSurround(): StageSurround {
  const idx = STAGE_SURROUND_ORDER.indexOf(stageSurroundState);
  const next = STAGE_SURROUND_ORDER[(idx + 1) % STAGE_SURROUND_ORDER.length];
  setStageSurround(next);
  return next;
}

export function subscribeStageSurround(listener: () => void): () => void {
  stageSurroundListeners.add(listener);
  return () => {
    stageSurroundListeners.delete(listener);
  };
}

export function useStageSurround(): StageSurround {
  return useSyncExternalStore(
    subscribeStageSurround,
    getStageSurround,
    getStageSurround
  );
}

// --- Side-by-Side Before/After mode ---
let sideBySideBeforeAfterState = false;
const sideBySideListeners = new Set<() => void>();

export function getSideBySideBeforeAfter(): boolean {
  return sideBySideBeforeAfterState;
}

export function setSideBySideBeforeAfter(active: boolean): void {
  if (sideBySideBeforeAfterState === active) return;
  sideBySideBeforeAfterState = active;
  for (const fn of sideBySideListeners) fn();
}

export function toggleSideBySideBeforeAfter(): boolean {
  const next = !sideBySideBeforeAfterState;
  setSideBySideBeforeAfter(next);
  return next;
}

export function subscribeSideBySideBeforeAfter(listener: () => void): () => void {
  sideBySideListeners.add(listener);
  return () => {
    sideBySideListeners.delete(listener);
  };
}

export function useSideBySideBeforeAfter(): boolean {
  return useSyncExternalStore(
    subscribeSideBySideBeforeAfter,
    getSideBySideBeforeAfter,
    getSideBySideBeforeAfter
  );
}

export interface BeforeSideBySidePaneProps {
  photo: PhotoRecord;
  zoomLevel: ZoomLevel;
  panOffset: { x: number; y: number };
  surround: StageSurround;
}

export const BeforeSideBySidePane: React.FC<BeforeSideBySidePaneProps> = React.memo(
  ({ photo, zoomLevel, panOffset, surround }) => {
    const cache = useMediaCache();
    const preview = usePhotoPreview(photo.id, cache);
    const previewUrl = preview?.dataUrl?.trim() || "";
    const dpr = getEffectiveDpr();

    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const rendererRef = useRef<DevelopRenderer | null>(null);
    const loadedKeyRef = useRef<string>("");
    const [ready, setReady] = useState(false);
    const [srcDims, setSrcDims] = useState({ width: photo.width || 1200, height: photo.height || 800 });

    useEffect(() => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const renderer = new DevelopRenderer(canvas);
      rendererRef.current = renderer;
      loadedKeyRef.current = "";
      setReady(false);
      return () => {
        renderer.dispose(true);
        rendererRef.current = null;
        loadedKeyRef.current = "";
      };
    }, []);

    useEffect(() => {
      const renderer = rendererRef.current;
      if (!renderer || !previewUrl) return;
      const key = `${photo.id}:${previewUrl}`;
      if (loadedKeyRef.current === key) return;
      let cancelled = false;
      setReady(false);
      loadCachedPreviewImage(previewUrl)
        .then(({ img }) => {
          if (cancelled || !rendererRef.current) return;
          rendererRef.current.setImage(img, computeHiDpiUploadMaxDim(getEffectiveDpr()), null);
          setSrcDims({
            width: rendererRef.current.imageWidth,
            height: rendererRef.current.imageHeight,
          });
          loadedKeyRef.current = key;
          rendererRef.current.render(photo.edits, true, -1, {
            applyCrop: true,
            showShadowClipping: false,
            showHighlightClipping: false,
            showMaskOverlay: false,
            activeMaskId: null,
          });
          setReady(true);
        })
        .catch(() => {});
      return () => {
        cancelled = true;
      };
    }, [photo.id, photo.edits, previewUrl]);

    useEffect(() => {
      const renderer = rendererRef.current;
      if (!renderer || !ready) return;
      renderer.render(photo.edits, true, -1, {
        applyCrop: true,
        showShadowClipping: false,
        showHighlightClipping: false,
        showMaskOverlay: false,
        activeMaskId: null,
      });
    }, [photo.edits, ready]);

    const isZoomed = zoomLevel !== "fit";
    const dims = getOutputDimensions(srcDims.width, srcDims.height, photo.edits, true);
    const true1to1 = computeTrue1to1CssSize(dims.width, dims.height, dpr);
    const zoomAttr = zoomLevel === "fit" ? "fit" : String(Math.round(Number(zoomLevel) * 100));
    const frameStyle: React.CSSProperties = isZoomed
      ? {
          display: "inline-flex",
          width: `${Math.round(true1to1.cssWidth * Number(zoomLevel))}px`,
          height: `${Math.round(true1to1.cssHeight * Number(zoomLevel))}px`,
          transform: `translate(${panOffset.x}px, ${panOffset.y}px)`,
        }
      : {
          display: "inline-flex",
          maxWidth: "100%",
          maxHeight: "100%",
        };

    return (
      <div
        className="develop-reference-pane develop-side-by-side-before-pane"
        data-testid="before-side-by-side-pane"
        data-zoom-level={zoomAttr}
        data-pan-x={String(Math.round(panOffset.x))}
        data-pan-y={String(Math.round(panOffset.y))}
        data-surround={surround}
      >
        <div className="reference-pane-header">
          <span className="reference-badge" data-testid="side-by-side-before-badge">
            BEFORE
          </span>
          <span className="reference-filename truncate">{photo.fileName}</span>
        </div>
        <div
          className="reference-canvas-stage"
          style={{
            position: "relative",
            overflow: "hidden",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: STAGE_SURROUND_HEX[surround],
          }}
        >
          <div style={frameStyle}>
            <canvas
              ref={canvasRef}
              data-testid="before-side-by-side-canvas"
              data-photo-id={photo.id}
              className="stage-canvas reference-canvas"
              style={isZoomed ? { width: "100%", height: "100%" } : undefined}
            />
          </div>
        </div>
      </div>
    );
  }
);
BeforeSideBySidePane.displayName = "BeforeSideBySidePane";

const PREVIEW_ERROR_STYLE: React.CSSProperties = {
  position: "absolute", inset: 0, zIndex: 25, display: "flex",
  flexDirection: "column", alignItems: "center", justifyContent: "center",
  gap: "10px", backgroundColor: "rgba(20, 20, 20, 0.92)", color: "#e5e5e5", padding: "20px",
};

export interface WbLoupeSample {
  x: number; y: number; r: number; g: number; b: number;
}

export interface TatDragHudState {
  x: number;
  y: number;
  mode: "hsl" | "curve";
  tag: string;
  readout: string;
  fineMode: boolean;
  swatchRgb: [number, number, number];
}

export interface SampledColorRange {
  colorHue: number;
  colorSatMin: number;
  hue: number;
  saturation: number;
  value: number;
}

const COLOR_PATCH_OFFSETS = [-2, -1, 0, 1, 2] as const;
const COLOR_PATCH_UV_STEP = 0.008;

/**
 * Converts RGB (`[0, 1]` or `[0, 255]`) to HSV (`H ∈ [0, 360)`, `S, V ∈ [0, 1]`)
 * and computes Color Range mask `(colorHue, colorSatMin)` parameters.
 */
export function rgbToColorRangeParams(
  rIn: number,
  gIn: number,
  bIn: number,
  is255Range = false
): SampledColorRange {
  const scale = is255Range || rIn > 1 || gIn > 1 || bIn > 1 ? 255 : 1;
  const r = Math.max(0, Math.min(1, Number.isFinite(rIn) ? rIn / scale : 0));
  const g = Math.max(0, Math.min(1, Number.isFinite(gIn) ? gIn / scale : 0));
  const b = Math.max(0, Math.min(1, Number.isFinite(bIn) ? bIn / scale : 0));

  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;

  let hue = 0;
  if (delta > 1e-6) {
    if (max === r) {
      hue = 60 * (((g - b) / delta) % 6);
    } else if (max === g) {
      hue = 60 * ((b - r) / delta + 2);
    } else {
      hue = 60 * ((r - g) / delta + 4);
    }
    if (hue < 0) hue += 360;
  }

  const saturation = max > 1e-6 ? delta / max : 0;
  const colorHue = Math.round(hue) % 360;
  const colorSatMin = Math.max(
    0.05,
    Math.min(0.60, Math.round(saturation * 0.45 * 100) / 100)
  );
  return { colorHue, colorSatMin, hue, saturation, value: max };
}

/**
 * Samples a 5×5 UV patch (`offsets = [-2..2] * 0.008`, clamped to `[0, 1]`)
 * and returns the averaged RGB in `[0, 1]`, preferring rendered pixels with source fallback.
 */
export function sampleRgbPatchAtUv(
  u: number,
  v: number,
  sampleRendered: (su: number, sv: number) => [number, number, number] | null,
  fallbackSampleSource?: (su: number, sv: number) => { r: number; g: number; b: number } | null
): { r: number; g: number; b: number } | null {
  if (!Number.isFinite(u) || !Number.isFinite(v)) return null;
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let count = 0;

  for (const oy of COLOR_PATCH_OFFSETS) {
    const sv = Math.max(0, Math.min(1, v + oy * COLOR_PATCH_UV_STEP));
    for (const ox of COLOR_PATCH_OFFSETS) {
      const su = Math.max(0, Math.min(1, u + ox * COLOR_PATCH_UV_STEP));
      const px = sampleRendered(su, sv);
      if (px && Number.isFinite(px[0]) && Number.isFinite(px[1]) && Number.isFinite(px[2])) {
        sumR += px[0] / 255;
        sumG += px[1] / 255;
        sumB += px[2] / 255;
        count += 1;
      } else if (fallbackSampleSource) {
        const src = fallbackSampleSource(su, sv);
        if (src && Number.isFinite(src.r) && Number.isFinite(src.g) && Number.isFinite(src.b)) {
          sumR += src.r;
          sumG += src.g;
          sumB += src.b;
          count += 1;
        }
      }
    }
  }

  if (count === 0) return null;
  return { r: sumR / count, g: sumG / count, b: sumB / count };
}

/**
 * Samples a 5×5 UV patch (`offsets = [-2..2] * 0.008`, clamped to `[0, 1]`),
 * averages valid RGB samples, and derives Color Range `(colorHue, colorSatMin)`.
 */
export function sampleColorRangePatchAtUv(
  u: number,
  v: number,
  sampleRendered: (su: number, sv: number) => [number, number, number] | null,
  fallbackSampleSource?: (su: number, sv: number) => { r: number; g: number; b: number } | null
): SampledColorRange | null {
  const avg = sampleRgbPatchAtUv(u, v, sampleRendered, fallbackSampleSource);
  if (!avg) return null;
  return rgbToColorRangeParams(avg.r, avg.g, avg.b, false);
}

const fmtSigned = (n: number): string => (n >= 0 ? `+${n}` : String(n));

export function attachWindowDrag(
  onMove: (ev: PointerEvent) => void,
  onEnd: () => void
): void {
  const onUp = () => {
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
    window.removeEventListener("pointercancel", onUp);
    onEnd();
  };
  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
  window.addEventListener("pointercancel", onUp);
}

const HSL_CHANNEL_TAGS: Record<HslChannel, string> = {
  h: "HSL Hue",
  s: "HSL Sat",
  l: "HSL Lum",
};

export interface StartTatDragOptions {
  mode: "hsl" | "curve";
  hslChannel: HslChannel;
  startClientX: number;
  startClientY: number;
  initialShiftKey: boolean;
  canvasRect: DOMRect;
  sampledRgb: { r: number; g: number; b: number };
  baseEdits: EditSettings;
  updateEditPatch: (patch: Partial<EditSettings>, label?: string, commitHistory?: boolean) => void;
  setTatHud: (hud: TatDragHudState | null) => void;
  onFinish: () => void;
}

/**
 * Starts a window-tracked vertical Targeted Adjustment Tool (`TAT`) drag session.
 * Returns a cleanup callback to abort safely on unmount or photo change.
 */
export function startTatDragSession(opts: StartTatDragOptions): () => void {
  const {
    mode, hslChannel, startClientX, startClientY, initialShiftKey,
    canvasRect, sampledRgb, baseEdits, updateEditPatch, setTatHud, onFinish,
  } = opts;
  const clampHudX = (cx: number) => Math.max(12, Math.min(canvasRect.width - 12, cx - canvasRect.left));
  const clampHudY = (cy: number) => Math.max(16, Math.min(canvasRect.height - 16, cy - canvasRect.top));

  const baseHsl = applyHslTatDelta(baseEdits.hsl, [], hslChannel, 0);
  const baseCurve = {
    curveShadows: baseEdits.curveShadows,
    curveDarks: baseEdits.curveDarks,
    curveLights: baseEdits.curveLights,
    curveHighlights: baseEdits.curveHighlights,
  };
  const hslWeights = mode === "hsl" ? computeHslTatWeights(sampledRgb.r, sampledRgb.g, sampledRgb.b) : null;
  const curveWeights = mode === "curve" ? computeCurveTatWeights(sampledRgb.r, sampledRgb.g, sampledRgb.b) : null;
  const tag = mode === "hsl" ? HSL_CHANNEL_TAGS[hslChannel] : "Tone Curve";
  const swatchRgb: [number, number, number] = [sampledRgb.r, sampledRgb.g, sampledRgb.b];

  const makeHud = (cx: number, cy: number, readout: string, fineMode: boolean): TatDragHudState => ({
    x: clampHudX(cx), y: clampHudY(cy), mode, tag, readout, fineMode, swatchRgb,
  });

  const initialReadout = hslWeights
    ? formatHslTatHudLabel(hslWeights.weights, baseHsl, hslChannel)
    : formatCurveTatHudLabel(curveWeights!, baseCurve);
  setTatHud(makeHud(startClientX, startClientY, initialReadout, initialShiftKey));

  let accumDelta = 0;
  let lastY = startClientY;
  let didMove = false;
  let finished = false;
  let latestPatch: Partial<EditSettings> | null = null;

  const detach = () => {
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
    window.removeEventListener("pointercancel", onUp);
    window.removeEventListener("keydown", onKeyDown, true);
  };

  const endSession = (commit: boolean, restore: boolean) => {
    if (finished) return;
    finished = true;
    detach();
    setTatHud(null);
    if (restore) {
      updateEditPatch(mode === "hsl" ? { hsl: baseHsl } : baseCurve, undefined, false);
    } else if (commit && didMove && latestPatch) {
      updateEditPatch(latestPatch, mode === "hsl" ? "TAT HSL" : "TAT Tone Curve", true);
    }
    onFinish();
  };

  const onMove = (ev: PointerEvent) => {
    if (finished) return;
    const dy = lastY - ev.clientY;
    lastY = ev.clientY;
    if (Math.abs(ev.clientY - startClientY) >= 1) didMove = true;
    accumDelta += dy * (ev.shiftKey ? 0.125 : 0.5);

    if (hslWeights) {
      const nextHsl = applyHslTatDelta(baseHsl, hslWeights.weights, hslChannel, accumDelta);
      latestPatch = { hsl: nextHsl };
      updateEditPatch(latestPatch, undefined, false);
      setTatHud(makeHud(ev.clientX, ev.clientY, formatHslTatHudLabel(hslWeights.weights, nextHsl, hslChannel), ev.shiftKey));
    } else if (curveWeights) {
      const nextCurve = applyCurveTatDelta(baseCurve, curveWeights, accumDelta);
      latestPatch = nextCurve;
      updateEditPatch(latestPatch, undefined, false);
      setTatHud(makeHud(ev.clientX, ev.clientY, formatCurveTatHudLabel(curveWeights, nextCurve), ev.shiftKey));
    }
  };

  const onKeyDown = (ev: KeyboardEvent) => {
    if (ev.key === "Escape") {
      ev.preventDefault();
      ev.stopPropagation();
      endSession(false, true);
    }
  };

  const onUp = () => endSession(true, false);

  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
  window.addEventListener("pointercancel", onUp);
  window.addEventListener("keydown", onKeyDown, true);

  return () => endSession(false, false);
}

export interface DevelopStageHudBadgesProps {
  selectedPhoto: PhotoRecord | null;
  showReferenceSplit: boolean;
  showSideBySide?: boolean;
  showBefore: boolean;
  cropMode: boolean;
  effectiveSoftProof: boolean;
  effectiveThresholdMode: ClippingThresholdMode;
  previewError: string | null;
  onRetryPreview: () => void;
}

export const DevelopStageHudBadges: React.FC<DevelopStageHudBadgesProps> = ({
  selectedPhoto, showReferenceSplit, showSideBySide = false, showBefore, cropMode,
  effectiveSoftProof, effectiveThresholdMode, previewError, onRetryPreview,
}) => {
  if (!selectedPhoto) return null;

  return (
    <>
      {showReferenceSplit && (
        <div className="reference-pane-header active-pane-header">
          <span className="active-pane-badge">ACTIVE</span>
          <span className="reference-filename truncate">{selectedPhoto.fileName}</span>
        </div>
      )}

      {showSideBySide && !showReferenceSplit && (
        <div className="reference-pane-header active-pane-header">
          <span className="active-pane-badge" data-testid="side-by-side-after-badge">AFTER</span>
          <span className="reference-filename truncate">{selectedPhoto.fileName}</span>
        </div>
      )}

      {showBefore && !cropMode && (
        <div className="before-badge" data-testid="before-badge">BEFORE</div>
      )}

      {effectiveSoftProof && (
        <div
          className="soft-proof-badge"
          data-testid="soft-proof-badge"
          role="status"
          aria-live="polite"
        >
          <span className="soft-proof-dot" aria-hidden="true" />
          <span>SOFT PROOF · CMYK GAMUT</span>
        </div>
      )}

      {effectiveThresholdMode !== "off" && (
        <div
          className={`alt-clipping-badge ${
            effectiveThresholdMode === "highlights" ? "is-highlights" : "is-shadows"
          }`}
          data-testid="alt-clipping-badge"
          data-mode={effectiveThresholdMode}
        >
          <span className="alt-clipping-dot" aria-hidden="true" />
          <span>
            {effectiveThresholdMode === "highlights"
              ? "HIGHLIGHT CLIPPING (ALT)"
              : "SHADOW CLIPPING (ALT)"}
          </span>
        </div>
      )}

      {previewError && (
        <div data-testid="preview-error-overlay" role="alert" style={PREVIEW_ERROR_STYLE}>
          <AlertTriangle size={22} color="#f59e0b" />
          <div style={{ fontSize: "13px", fontWeight: 600 }}>{previewError}</div>
          <div style={{ fontSize: "12px", color: "#9ca3af" }}>
            {selectedPhoto.fileName} could not be decoded.
          </div>
          <button type="button" className="dk-btn dk-btn-sm dk-btn-secondary" onClick={onRetryPreview}>
            <RotateCcw size={13} />
            <span>Retry Preview</span>
          </button>
        </div>
      )}
    </>
  );
};

export interface DevelopCanvasOverlaysProps {
  selectedPhoto: PhotoRecord | null;
  imageReady: boolean;
  wbPickerMode: boolean;
  wbLoupe: WbLoupeSample | null;
  tatHud?: TatDragHudState | null;
  cropMode: boolean;
  maskMode: boolean;
  maskColorPickerActive?: boolean;
  spotMode: boolean;
  activeMask: MaskLayer | null;
  spotList: SpotRemoval[];
  rotWidth: number;
  rotHeight: number;
  aspectPreset: CropAspectPreset;
  isSplit: boolean;
  splitPosition: number;
  splitOrientation?: SplitOrientation;
  canvasRef: React.RefObject<HTMLCanvasElement | null>;
  onSplitPositionChange: (pos: number) => void;
  onSplitRecenter?: () => void;
  onMaskDragStateChange: (dragging: boolean) => void;
}

export const DevelopCanvasOverlays: React.FC<DevelopCanvasOverlaysProps> = ({
  selectedPhoto, imageReady, wbPickerMode, wbLoupe, tatHud = null, cropMode, maskMode, maskColorPickerActive = false, spotMode,
  activeMask, spotList, rotWidth, rotHeight, aspectPreset, isSplit, splitPosition,
  splitOrientation = "vertical", canvasRef, onSplitPositionChange, onSplitRecenter, onMaskDragStateChange,
}) => {
  const isHorizontalSplit = splitOrientation === "horizontal";

  const handleDividerPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      e.stopPropagation();
      if (e.detail >= 2) return;
      e.preventDefault();
      const update = (clientX: number, clientY: number) => {
        const rect = canvasRef.current?.getBoundingClientRect();
        if (!rect) return;
        if (isHorizontalSplit) {
          if (rect.height > 0) onSplitPositionChange((clientY - rect.top) / rect.height);
        } else if (rect.width > 0) {
          onSplitPositionChange((clientX - rect.left) / rect.width);
        }
      };
      update(e.clientX, e.clientY);
      attachWindowDrag((ev) => update(ev.clientX, ev.clientY), () => {});
    },
    [canvasRef, isHorizontalSplit, onSplitPositionChange]
  );

  const handleDividerDoubleClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      e.preventDefault();
      e.stopPropagation();
      if (onSplitRecenter) onSplitRecenter();
      else onSplitPositionChange(0.5);
    },
    [onSplitPositionChange, onSplitRecenter]
  );

  const handleDividerKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (e.key === "Home" || e.key === "Enter") {
        e.preventDefault();
        if (onSplitRecenter) onSplitRecenter();
        else onSplitPositionChange(0.5);
        return;
      }
      const step = e.shiftKey ? 0.01 : 0.05;
      if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
        e.preventDefault();
        onSplitPositionChange(splitPosition - step);
      } else if (e.key === "ArrowRight" || e.key === "ArrowDown") {
        e.preventDefault();
        onSplitPositionChange(splitPosition + step);
      }
    },
    [onSplitPositionChange, onSplitRecenter, splitPosition]
  );

  if (!selectedPhoto) return null;

  const wbLoupePreview = wbLoupe ? computeNeutralizingWb(wbLoupe.r, wbLoupe.g, wbLoupe.b) : null;

  return (
    <>
      {wbPickerMode && !cropMode && wbLoupe && (
        <div
          className="wb-eyedropper-loupe tabular-nums"
          data-testid="wb-eyedropper-loupe"
          style={{ left: `${wbLoupe.x}px`, top: `${wbLoupe.y}px` }}
        >
          <span
            className="wb-loupe-swatch"
            style={{
              backgroundColor: `rgb(${Math.round(wbLoupe.r * 255)}, ${Math.round(wbLoupe.g * 255)}, ${Math.round(wbLoupe.b * 255)})`,
            }}
          />
          <span className="wb-loupe-rgb">
            R {Math.round(wbLoupe.r * 100)}% G {Math.round(wbLoupe.g * 100)}% B{" "}
            {Math.round(wbLoupe.b * 100)}%
          </span>
          {wbLoupePreview && (
            <span className="wb-loupe-delta">
              {fmtSigned(wbLoupePreview.temperature)}/{fmtSigned(wbLoupePreview.tint)}
            </span>
          )}
        </div>
      )}

      {tatHud && !cropMode && (
        <div
          className={`tat-drag-hud tabular-nums ${tatHud.fineMode ? "is-fine" : ""}`}
          data-testid="tat-drag-hud"
          data-tat-mode={tatHud.mode}
          data-fine={tatHud.fineMode ? "true" : "false"}
          role="status"
          aria-live="polite"
          style={{ left: `${tatHud.x}px`, top: `${tatHud.y}px` }}
        >
          <span
            className="tat-hud-swatch"
            style={{
              backgroundColor: `rgb(${Math.round(tatHud.swatchRgb[0] * 255)}, ${Math.round(tatHud.swatchRgb[1] * 255)}, ${Math.round(tatHud.swatchRgb[2] * 255)})`,
            }}
            aria-hidden="true"
          />
          <span className="tat-hud-tag">{tatHud.tag}</span>
          <span className="tat-hud-readout">{tatHud.readout}</span>
          {tatHud.fineMode && <span className="tat-hud-fine">FINE</span>}
        </div>
      )}

      {cropMode && imageReady && (
        <CropOverlay frameWidth={rotWidth} frameHeight={rotHeight} aspectPreset={aspectPreset} />
      )}
      {!cropMode && maskMode && !maskColorPickerActive && imageReady && activeMask && (
        <MaskCanvasOverlay mask={activeMask} onDragStateChange={onMaskDragStateChange} />
      )}
      {!cropMode && spotMode && imageReady && <SpotOverlay spots={spotList} />}

      {isSplit && (
        <>
          <div
            className={`split-label split-before-label ${isHorizontalSplit ? "is-horizontal" : "is-vertical"}`}
            data-testid="split-before-label"
          >
            <span className="split-badge-pill" data-testid="split-badge-before">BEFORE</span>
          </div>
          <div
            className={`split-label split-after-label ${isHorizontalSplit ? "is-horizontal" : "is-vertical"}`}
            data-testid="split-after-label"
          >
            <span className="split-badge-pill" data-testid="split-badge-after">AFTER</span>
          </div>
          <div
            className={`split-divider ${isHorizontalSplit ? "is-horizontal" : "is-vertical"}`}
            data-testid="split-divider"
            data-orientation={splitOrientation}
            style={isHorizontalSplit ? { top: `${splitPosition * 100}%` } : { left: `${splitPosition * 100}%` }}
            onPointerDown={handleDividerPointerDown}
            onDoubleClick={handleDividerDoubleClick}
            onKeyDown={handleDividerKeyDown}
            title="Drag to compare • Double-click to recenter at 50%"
            role="slider"
            aria-label="Split Before/After Divider"
            aria-orientation={splitOrientation}
            aria-valuemin={5}
            aria-valuemax={95}
            aria-valuenow={Math.round(splitPosition * 100)}
            tabIndex={0}
          >
            <div className="split-divider-line" />
            <div className="split-divider-handle">
              {isHorizontalSplit ? <MoveVertical size={13} /> : <MoveHorizontal size={13} />}
            </div>
          </div>
        </>
      )}
    </>
  );
};
