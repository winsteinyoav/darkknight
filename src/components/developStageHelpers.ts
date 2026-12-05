import type React from "react";
import { getOutputDimensions } from "../engine/colorPipeline";
import { isMobileMemoryConstrained } from "../engine/deviceProfile";
import { computeTrue1to1CssSize, scheduleCancellableIdle } from "../engine/hidpi";
import { DevelopRenderOptions, DevelopRenderer, loadCachedPreviewImage } from "../engine/webglRenderer";
import type { MediaCache } from "../services/mediaCache";
import { CursorRgbSample, computeCieLStar } from "../store/histogramChannel";
import type { SplitOrientation, TatMode } from "../store/storeTypes";
import type { ClippingThresholdMode, EditSettings, PhotoRecord, ZoomLevel } from "../types/darkknight";
import {
  SampledColorRange, WbLoupeSample, attachWindowDrag, sampleColorRangePatchAtUv, sampleRgbPatchAtUv,
} from "./DevelopStageOverlays";

type ExtendedRenderOptions = DevelopRenderOptions & { splitOrientation?: SplitOrientation };

export interface RenderSnapshot {
  edits: EditSettings | undefined;
  showBefore: boolean;
  isSplit: boolean;
  splitPosition: number;
  splitOrientation: SplitOrientation;
  cropMode: boolean;
  showShadowClipping: boolean;
  showHighlightClipping: boolean;
  clippingThresholdMode: ClippingThresholdMode;
  showMaskOverlay: boolean;
  activeMaskId: string | null;
  softProofMode: boolean;
}

export function renderFromSnapshot(renderer: DevelopRenderer, edits: EditSettings, s: RenderSnapshot): void {
  const options: ExtendedRenderOptions = {
    applyCrop: !s.cropMode,
    showShadowClipping: s.showShadowClipping,
    showHighlightClipping: s.showHighlightClipping,
    clippingThresholdMode: s.cropMode ? "off" : s.clippingThresholdMode,
    showMaskOverlay: s.showMaskOverlay,
    activeMaskId: s.activeMaskId,
    softProofMode: s.softProofMode,
    splitOrientation: s.splitOrientation,
  };
  renderer.render(edits, s.showBefore && !s.cropMode, s.isSplit ? s.splitPosition : -1, options);
}

function getCanvasUvAtClientPoint(
  canvas: HTMLCanvasElement | null,
  clientX: number,
  clientY: number,
  cachedRect?: DOMRect | null
) {
  const rect =
    cachedRect && cachedRect.width > 0 && cachedRect.height > 0
      ? cachedRect
      : canvas?.getBoundingClientRect();
  if (!rect || rect.width <= 0 || rect.height <= 0) return null;
  return {
    rect,
    u: Math.max(0, Math.min(1, (clientX - rect.left) / rect.width)),
    v: Math.max(0, Math.min(1, (clientY - rect.top) / rect.height)),
  };
}

export function sampleWbLoupeAtClientPoint(
  canvas: HTMLCanvasElement | null, renderer: DevelopRenderer | null, clientX: number, clientY: number
): WbLoupeSample | null {
  const hit = getCanvasUvAtClientPoint(canvas, clientX, clientY);
  if (!hit) return null;
  const rgb = renderer?.sampleSourcePixelRgb(hit.u, hit.v) ?? { r: 0.5, g: 0.5, b: 0.5 };
  return {
    x: Math.max(8, Math.min(hit.rect.width - 8, clientX - hit.rect.left)),
    y: Math.max(8, Math.min(hit.rect.height - 8, clientY - hit.rect.top)),
    ...rgb,
  };
}

export function sampleCursorRgbAtClientPoint(
  canvas: HTMLCanvasElement | null,
  renderer: DevelopRenderer | null,
  clientX: number,
  clientY: number,
  cachedRect?: DOMRect | null
): { hit: boolean; sample: CursorRgbSample | null } {
  const hit = getCanvasUvAtClientPoint(canvas, clientX, clientY, cachedRect);
  if (!hit || !renderer) return { hit: false, sample: null };
  const rgb = renderer.sampleRenderedPixelAtUv(hit.u, hit.v);
  if (!rgb) return { hit: true, sample: null };
  const [r01, g01, b01] = [rgb[0] / 255, rgb[1] / 255, rgb[2] / 255];
  return {
    hit: true,
    sample: {
      rPct: Math.round(r01 * 1000) / 10, gPct: Math.round(g01 * 1000) / 10,
      bPct: Math.round(b01 * 1000) / 10, lStar: Math.round(computeCieLStar(r01, g01, b01) * 10) / 10,
    },
  };
}

export function sampleColorRangeAtClientPoint(
  canvas: HTMLCanvasElement | null, renderer: DevelopRenderer | null, clientX: number, clientY: number
): SampledColorRange | null {
  const hit = getCanvasUvAtClientPoint(canvas, clientX, clientY);
  if (!hit || !renderer) return null;
  return sampleColorRangePatchAtUv(
    hit.u, hit.v,
    (su, sv) => renderer.sampleRenderedPixelAtUv(su, sv),
    (su, sv) => renderer.sampleSourcePixelRgb(su, sv)
  );
}

export function sampleTatRgbAtClientPoint(
  canvas: HTMLCanvasElement | null, renderer: DevelopRenderer | null, clientX: number, clientY: number
): { rect: DOMRect; sampledRgb: { r: number; g: number; b: number } } | null {
  const hit = getCanvasUvAtClientPoint(canvas, clientX, clientY);
  if (!hit || !renderer) return null;
  const sampledRgb =
    sampleRgbPatchAtUv(
      hit.u, hit.v,
      (su, sv) => renderer.sampleRenderedPixelAtUv(su, sv),
      (su, sv) => renderer.sampleSourcePixelRgb(su, sv)
    ) ?? { r: 0.5, g: 0.5, b: 0.5 };
  return { rect: hit.rect, sampledRgb };
}

export interface ViewportPanDragOptions {
  startX: number; startY: number; startPanX: number; startPanY: number;
  sourceWidth: number; sourceHeight: number; dpr: number; zoomLevel: ZoomLevel;
  setIsPanning: (panning: boolean) => void;
  setPanOffset: (offset: { x: number; y: number }) => void;
  onClickWithoutDrag: () => void;
}

export function startViewportPanDrag(opts: ViewportPanDragOptions): void {
  const pan1to1 = computeTrue1to1CssSize(opts.sourceWidth, opts.sourceHeight, opts.dpr);
  const maxPanX = Math.max(400, pan1to1.cssWidth * Number(opts.zoomLevel));
  const maxPanY = Math.max(400, pan1to1.cssHeight * Number(opts.zoomLevel));
  let didDrag = false;
  opts.setIsPanning(true);
  attachWindowDrag(
    (ev) => {
      const [dx, dy] = [ev.clientX - opts.startX, ev.clientY - opts.startY];
      if (Math.abs(dx) > 3 || Math.abs(dy) > 3) didDrag = true;
      if (didDrag) {
        opts.setPanOffset({
          x: Math.max(-maxPanX, Math.min(maxPanX, opts.startPanX + dx)),
          y: Math.max(-maxPanY, Math.min(maxPanY, opts.startPanY + dy)),
        });
      }
    },
    () => { opts.setIsPanning(false); if (!didDrag) opts.onClickWithoutDrag(); }
  );
}

export interface AdjacentPrefetchOptions {
  photoId: string;
  photos: readonly PhotoRecord[];
  cache: MediaCache;
  ensurePreview: (photoId: string) => void;
  onWarmedCountChange: (count: number) => void;
}

export function scheduleAdjacentPhotoPrefetch(opts: AdjacentPrefetchOptions): () => void {
  const idx = opts.photos.findIndex((p) => p.id === opts.photoId);
  if (idx < 0) return () => {};
  const rawNeighbors = isMobileMemoryConstrained()
    ? [opts.photos[idx + 1]?.id]
    : [opts.photos[idx + 1]?.id, opts.photos[idx - 1]?.id];
  const neighborIds = rawNeighbors.filter((id): id is string => Boolean(id));
  if (neighborIds.length === 0) return () => {};

  let cancelled = false;
  const warmed = new Set<string>();
  const unsubscribers: Array<() => void> = [];
  const warmDecoded = (id: string, dataUrl: string) => {
    void loadCachedPreviewImage(dataUrl).then(() => {
      if (!cancelled && !warmed.has(id)) { warmed.add(id); opts.onWarmedCountChange(warmed.size); }
    }).catch(() => {});
  };

  const cancelIdle = scheduleCancellableIdle(() => {
    if (cancelled) return;
    for (const neighborId of neighborIds) {
      const cachedUrl = opts.cache.getPreview(neighborId)?.dataUrl?.trim();
      if (cachedUrl) { warmDecoded(neighborId, cachedUrl); continue; }
      let unsub: (() => void) | null = null;
      unsub = opts.cache.subscribePreview(neighborId, () => {
        if (cancelled) return;
        const arrivedUrl = opts.cache.getPreview(neighborId)?.dataUrl?.trim();
        if (arrivedUrl) { unsub?.(); unsub = null; warmDecoded(neighborId, arrivedUrl); }
      });
      unsubscribers.push(() => { unsub?.(); unsub = null; });
      opts.ensurePreview(neighborId);
    }
  }, 80);
  return () => { cancelled = true; cancelIdle(); for (const fn of unsubscribers) fn(); };
}

export interface DevelopFrameLayoutInput {
  hasSelectedPhoto: boolean;
  effectiveEdits: EditSettings | undefined;
  sourceDims: { width: number; height: number };
  dpr: number; cropMode: boolean; zoomLevel: ZoomLevel; panOffset: { x: number; y: number };
  isZoomed: boolean; isPanning: boolean; maskMode: boolean; spotMode: boolean;
  wbPickerMode: boolean; maskColorPickerActive: boolean; tatMode: TatMode;
}

export function computeDevelopFrameLayout(input: DevelopFrameLayoutInput): {
  dims: { width: number; height: number; rotWidth: number; rotHeight: number };
  frameStyle: React.CSSProperties;
  viewportCursorClass: string;
} {
  const dims = input.effectiveEdits
    ? getOutputDimensions(input.sourceDims.width, input.sourceDims.height, input.effectiveEdits, !input.cropMode)
    : { ...input.sourceDims, rotWidth: input.sourceDims.width, rotHeight: input.sourceDims.height };
  const true1to1 = computeTrue1to1CssSize(dims.width, dims.height, input.dpr);
  const ar = Number((Math.max(1, dims.width) / Math.max(1, dims.height)).toFixed(6));
  const frameStyle: React.CSSProperties = !input.hasSelectedPhoto
    ? { display: "none" }
    : input.isZoomed
      ? {
          display: "inline-flex",
          width: `${Math.round(true1to1.cssWidth * Number(input.zoomLevel))}px`,
          height: `${Math.round(true1to1.cssHeight * Number(input.zoomLevel))}px`,
          transform: `translate(${input.panOffset.x}px, ${input.panOffset.y}px)`,
        }
      : {
          display: "inline-flex",
          width: `min(100cqw, calc(100cqh * ${ar}))`,
          height: `min(100cqh, calc(100cqw / ${ar}))`,
        };
  const viewportCursorClass =
    input.hasSelectedPhoto && !input.cropMode
      ? input.isZoomed
        ? `is-zoomed ${input.isPanning ? "is-panning" : ""}`
        : input.maskMode || input.spotMode || input.wbPickerMode || input.maskColorPickerActive || input.tatMode !== "off"
          ? ""
          : "can-zoom-in"
      : "";
  return { dims, frameStyle, viewportCursorClass };
}
