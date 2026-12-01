import React, { useCallback, useEffect, useRef, useState } from "react";
import { DevelopRenderOptions, DevelopRenderer, loadCachedPreviewImage } from "../engine/webglRenderer";
import { getOutputDimensions } from "../engine/colorPipeline";
import {
  computeHiDpiUploadMaxDim, computeTrue1to1CssSize, getEffectiveDpr, scheduleCancellableIdle,
} from "../engine/hidpi";
import { ClippingThresholdMode, CropAspectPreset, EditSettings, HdrFboMode } from "../types/darkknight";
import { usePhotoPreview, usePhotoPreviewError } from "../services/mediaCache";
import { clearSourceAnalysisProvider, registerSourceAnalysisProvider } from "../services/sourceAnalysisChannel";
import { computeCieLStar, publishCursorRgb } from "../store/histogramChannel";
import { SplitOrientation } from "../store/storeTypes";
import { useCatalog, useDevelop, useMediaCache, useUi, useViewport } from "../store/useDarkKnightStore";
import { CropToolbar } from "./CropOverlay";
import { ErrorBoundary } from "./ErrorBoundary";
import { ReferencePane } from "./ReferencePane";
import { DevelopToolbar } from "./DevelopToolbar";
import { applyPanelBypasses } from "./PanelBypassSwitch";
import { DevelopRenderScheduler, createDevelopRenderScheduler } from "./developRenderScheduler";
import {
  DevelopCanvasOverlays, DevelopStageHudBadges, TatDragHudState, WbLoupeSample,
  attachWindowDrag, sampleColorRangePatchAtUv, sampleRgbPatchAtUv, startTatDragSession,
} from "./DevelopStageOverlays";

const MASK_PICK_FLASH_MS = 700;

type ExtendedRenderOptions = DevelopRenderOptions & { splitOrientation?: SplitOrientation };

interface RenderSnapshot {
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

function renderFromSnapshot(renderer: DevelopRenderer, edits: EditSettings, s: RenderSnapshot): void {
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

const DevelopStageInner: React.FC = () => {
  const { selectedPhoto, previewEdits, applyWbEyedropperSample, updateMask, updateEditPatch } = useDevelop();
  const { photos, ensurePreview } = useCatalog();
  const vp = useViewport();
  const cache = useMediaCache();
  const preview = usePhotoPreview(selectedPhoto?.id, cache);
  const previewFetchError = usePhotoPreviewError(selectedPhoto?.id, cache);
  const dpr = getEffectiveDpr();

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const rendererRef = useRef<DevelopRenderer | null>(null);
  const loadedPhotoIdRef = useRef<string | null>(null);
  const loadedDataUrlRef = useRef<string | null>(null);
  const schedulerRef = useRef<DevelopRenderScheduler | null>(null);
  if (!schedulerRef.current) schedulerRef.current = createDevelopRenderScheduler();
  const maskFlashTimerRef = useRef<number | null>(null);
  const tatDragCleanupRef = useRef<(() => void) | null>(null);

  const [rendererMode, setRendererMode] = useState<"webgl2" | "canvas2d">("webgl2");
  const [hdrFboMode, setHdrFboMode] = useState<HdrFboMode>("rgba8");
  const [imageReady, setImageReady] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [retryCounter, setRetryCounter] = useState(0);
  const [isPanning, setIsPanning] = useState(false);
  const [aspectPreset, setAspectPreset] = useState<CropAspectPreset>("free");
  const [sourceDims, setSourceDims] = useState({ width: 1200, height: 800 });
  const [wbLoupe, setWbLoupe] = useState<WbLoupeSample | null>(null);
  const [tatHud, setTatHud] = useState<TatDragHudState | null>(null);
  const [prefetchCount, setPrefetchCount] = useState(0);

  const isSplit = vp.beforeAfterMode === "split" && !vp.cropMode;
  const showReferenceSplit = Boolean(vp.referenceViewActive && !vp.cropMode && selectedPhoto);
  const rawEffectiveEdits = previewEdits ?? selectedPhoto?.edits;
  const effectiveEdits =
    rawEffectiveEdits && vp.bypassedPanels.size > 0
      ? applyPanelBypasses(rawEffectiveEdits, vp.bypassedPanels)
      : rawEffectiveEdits;
  const maskList = effectiveEdits?.masks ?? [];
  const spotList = effectiveEdits?.spots ?? [];
  const activeMask = vp.activeMaskId ? maskList.find((m) => m.id === vp.activeMaskId) ?? null : null;
  const effectiveMaskOverlay = Boolean(
    (vp.showMaskOverlay || vp.isMaskDragging) && activeMask && !vp.cropMode && !vp.showBefore
  );
  const isAutoMaskOverlay = Boolean(vp.isMaskDragging && !vp.showMaskOverlay && effectiveMaskOverlay);
  const showClipping = vp.showShadowClipping || vp.showHighlightClipping;
  const isZoomed = vp.zoomLevel !== "fit" && !vp.cropMode;
  const zoomAttr = vp.zoomLevel === "fit" ? "fit" : String(Math.round(vp.zoomLevel * 100));
  const effectiveThresholdMode: ClippingThresholdMode =
    !vp.cropMode && !vp.showBefore ? vp.clippingThresholdMode : "off";
  const effectiveSoftProof = Boolean(vp.softProofMode && !vp.cropMode && !vp.showBefore);

  const latestRenderParamsRef = useRef<RenderSnapshot>(null as unknown as RenderSnapshot);
  latestRenderParamsRef.current = {
    edits: effectiveEdits, showBefore: vp.showBefore, isSplit, splitPosition: vp.splitPosition,
    splitOrientation: vp.splitOrientation, cropMode: vp.cropMode,
    showShadowClipping: vp.showShadowClipping, showHighlightClipping: vp.showHighlightClipping,
    clippingThresholdMode: effectiveThresholdMode, showMaskOverlay: effectiveMaskOverlay,
    activeMaskId: activeMask?.id ?? null, softProofMode: effectiveSoftProof,
  };

  const {
    setHistogram, setSourceHistogram, setSplitPosition, recenterSplitPosition,
    setPanOffset, toggleZoomFit100, setIsMaskDragging, exitMaskColorPicker, setTatMode,
  } = vp;

  const clearMaskFlashTimer = useCallback(() => {
    if (maskFlashTimerRef.current !== null) {
      window.clearTimeout(maskFlashTimerRef.current);
      maskFlashTimerRef.current = null;
    }
  }, []);
  const cancelPendingRenderWork = useCallback(() => { schedulerRef.current?.cancelAll(); }, []);

  useEffect(() => {
    clearMaskFlashTimer();
    tatDragCleanupRef.current?.();
    tatDragCleanupRef.current = null;
    setAspectPreset("free");
    setPreviewError(null);
    setWbLoupe(null);
    setTatHud(null);
    setPrefetchCount(0);
    publishCursorRgb(null);
  }, [clearMaskFlashTimer, selectedPhoto?.id]);

  useEffect(() => { if (!vp.wbPickerMode) setWbLoupe(null); }, [vp.wbPickerMode]);
  useEffect(() => {
    if (vp.tatMode === "off") {
      tatDragCleanupRef.current?.();
      tatDragCleanupRef.current = null;
      setTatHud(null);
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !tatDragCleanupRef.current) {
        e.preventDefault();
        e.stopPropagation();
        setTatMode("off");
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [vp.tatMode, setTatMode]);
  useEffect(() => {
    if (!vp.maskColorPickerActive) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        exitMaskColorPicker();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [vp.maskColorPickerActive, exitMaskColorPicker]);
  useEffect(() => () => { clearMaskFlashTimer(); tatDragCleanupRef.current?.(); }, [clearMaskFlashTimer]);
  useEffect(() => { if (selectedPhoto) ensurePreview(selectedPhoto.id); }, [ensurePreview, selectedPhoto]);

  // Mount WebGL2 renderer & explicitly release WebGL context on unmount (ARCH-018)
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const renderer = new DevelopRenderer(canvas, (mode) => {
      setRendererMode(mode);
      setHdrFboMode(renderer.getHdrFboMode());
    });
    renderer.setOnHdrFboModeChange(setHdrFboMode);
    rendererRef.current = renderer;
    setRendererMode(renderer.mode);
    setHdrFboMode(renderer.getHdrFboMode());
    loadedPhotoIdRef.current = null;
    loadedDataUrlRef.current = null;
    setImageReady(false);
    return () => {
      cancelPendingRenderWork();
      clearSourceAnalysisProvider();
      publishCursorRgb(null);
      renderer.dispose(true);
      rendererRef.current = null;
      loadedPhotoIdRef.current = null;
      loadedDataUrlRef.current = null;
      setHistogram(null);
      setSourceHistogram(null);
    };
  }, [cancelPendingRenderWork, setHistogram, setSourceHistogram]);

  // Upload source preview texture when selected photo or preview changes (LRU cached)
  useEffect(() => {
    if (!selectedPhoto || !preview || !rendererRef.current) return;
    const previewUrl = preview.dataUrl?.trim() || "";
    if (!previewUrl) {
      cancelPendingRenderWork();
      loadedPhotoIdRef.current = null;
      loadedDataUrlRef.current = null;
      setImageReady(false);
      setPreviewError("Source File Offline / Missing");
      return;
    }
    if (loadedPhotoIdRef.current === selectedPhoto.id && loadedDataUrlRef.current === previewUrl && retryCounter === 0) {
      return;
    }
    let cancelled = false;
    setImageReady(false);
    setPreviewError(null);
    cancelPendingRenderWork();

    loadCachedPreviewImage(previewUrl)
      .then(({ img, sourceHistogram }) => {
        if (cancelled || !rendererRef.current) return;
        const renderer = rendererRef.current;
        renderer.setImage(img, computeHiDpiUploadMaxDim(dpr), sourceHistogram);
        registerSourceAnalysisProvider(selectedPhoto.id, () => renderer.getSourceAnalysisBuffer(160, 120));
        setSourceDims({ width: renderer.imageWidth, height: renderer.imageHeight });
        loadedPhotoIdRef.current = selectedPhoto.id;
        loadedDataUrlRef.current = previewUrl;
        setSourceHistogram(renderer.getSourceHistogram());
        const latest = latestRenderParamsRef.current;
        schedulerRef.current?.renderImmediate(
          () => renderFromSnapshot(renderer, latest.edits ?? selectedPhoto.edits, latest),
          () => setHistogram(renderer.computeHistogram())
        );
        setImageReady(true);
      })
      .catch((err) => {
        if (cancelled) return;
        console.error("Failed to upload preview texture:", err);
        setPreviewError("Source File Offline / Missing");
        setImageReady(false);
      });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedPhoto?.id, preview?.dataUrl, retryCounter]);

  // Keep HiDPI backing store crisp when stage/zoom layout changes (guarded for jsdom)
  useEffect(() => {
    if (dpr <= 1 || !imageReady || !canvasRef.current || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => rendererRef.current?.syncHiDpiBackingSize());
    observer.observe(canvasRef.current);
    return () => observer.disconnect();
  }, [dpr, imageReady]);

  // Cancellable +/-1 adjacent-photo idle prefetch (strictly bounded by 8-slot MediaCache LRU)
  useEffect(() => {
    if (!imageReady || !selectedPhoto) return;
    const idx = photos.findIndex((p) => p.id === selectedPhoto.id);
    if (idx < 0) return;
    const neighborIds = [photos[idx + 1]?.id, photos[idx - 1]?.id].filter((id): id is string => Boolean(id));
    if (neighborIds.length === 0) return;

    let cancelled = false;
    const warmed = new Set<string>();
    const unsubscribers: Array<() => void> = [];
    const warmDecoded = (id: string, dataUrl: string) => {
      void loadCachedPreviewImage(dataUrl).then(() => {
        if (!cancelled && !warmed.has(id)) { warmed.add(id); setPrefetchCount(warmed.size); }
      }).catch(() => {});
    };

    const cancelIdle = scheduleCancellableIdle(() => {
      if (cancelled) return;
      for (const neighborId of neighborIds) {
        const cached = cache.getPreview(neighborId);
        const cachedUrl = cached?.dataUrl?.trim();
        if (cachedUrl) { warmDecoded(neighborId, cachedUrl); continue; }
        let unsub: (() => void) | null = null;
        unsub = cache.subscribePreview(neighborId, () => {
          if (cancelled) return;
          const arrivedUrl = cache.getPreview(neighborId)?.dataUrl?.trim();
          if (arrivedUrl) { unsub?.(); unsub = null; warmDecoded(neighborId, arrivedUrl); }
        });
        unsubscribers.push(() => { unsub?.(); unsub = null; });
        ensurePreview(neighborId);
      }
    }, 80);
    return () => { cancelled = true; cancelIdle(); for (const fn of unsubscribers) fn(); };
  }, [imageReady, selectedPhoto?.id, photos, cache, ensurePreview]);

  // rAF-coalesced 2-pass WebGL2 update + 64ms scrub-throttled 160x120 Histogram FBO update
  useEffect(() => {
    const renderer = rendererRef.current;
    if (!renderer || !selectedPhoto || !effectiveEdits || !imageReady) return;
    if (loadedPhotoIdRef.current !== selectedPhoto.id) return;
    const photoId = selectedPhoto.id;
    schedulerRef.current?.scheduleRender(
      () => {
        const active = rendererRef.current;
        const latest = latestRenderParamsRef.current;
        if (!active || !latest.edits || loadedPhotoIdRef.current !== photoId) return;
        renderFromSnapshot(active, latest.edits, latest);
      },
      () => {
        const active = rendererRef.current;
        if (!active || loadedPhotoIdRef.current !== photoId) return;
        setHistogram(active.computeHistogram());
      }
    );
  }, [
    selectedPhoto, effectiveEdits, vp.showBefore, isSplit, vp.splitPosition, vp.splitOrientation,
    vp.cropMode, vp.showShadowClipping, vp.showHighlightClipping, effectiveThresholdMode,
    effectiveMaskOverlay, activeMask?.id, effectiveSoftProof, imageReady, setHistogram,
  ]);

  const sampleCanvasAtClientPoint = useCallback((clientX: number, clientY: number): WbLoupeSample | null => {
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return null;
    const normX = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const normY = Math.max(0, Math.min(1, (clientY - rect.top) / rect.height));
    const rgb = rendererRef.current?.sampleSourcePixelRgb(normX, normY) ?? { r: 0.5, g: 0.5, b: 0.5 };
    return {
      x: Math.max(8, Math.min(rect.width - 8, clientX - rect.left)),
      y: Math.max(8, Math.min(rect.height - 8, clientY - rect.top)),
      ...rgb,
    };
  }, []);

  const canSampleWb = vp.wbPickerMode && Boolean(selectedPhoto) && imageReady && !vp.cropMode;
  const canSampleMaskColor =
    vp.maskColorPickerActive &&
    Boolean(selectedPhoto) &&
    imageReady &&
    !vp.cropMode &&
    activeMask?.type === "colorRange";

  const handleCanvasPointerMove = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>) => {
      const rect = canvasRef.current?.getBoundingClientRect();
      if (rect && rect.width > 0 && rect.height > 0 && imageReady && selectedPhoto && rendererRef.current) {
        const u = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
        const v = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
        const rgb = rendererRef.current.sampleRenderedPixelAtUv(u, v);
        if (rgb) {
          const [r01, g01, b01] = [rgb[0] / 255, rgb[1] / 255, rgb[2] / 255];
          publishCursorRgb({
            rPct: Math.round(r01 * 1000) / 10, gPct: Math.round(g01 * 1000) / 10,
            bPct: Math.round(b01 * 1000) / 10, lStar: Math.round(computeCieLStar(r01, g01, b01) * 10) / 10,
          });
        } else {
          publishCursorRgb(null);
        }
      }
      if (!canSampleWb) return;
      const sample = sampleCanvasAtClientPoint(e.clientX, e.clientY);
      if (sample) setWbLoupe(sample);
    },
    [canSampleWb, imageReady, sampleCanvasAtClientPoint, selectedPhoto]
  );

  const handleCanvasPointerLeave = useCallback(() => {
    publishCursorRgb(null);
    if (vp.wbPickerMode) setWbLoupe(null);
  }, [vp.wbPickerMode]);

  const handleCanvasClick = useCallback(
    (e: React.MouseEvent<HTMLCanvasElement>) => {
      if (canSampleMaskColor && activeMask) {
        e.preventDefault();
        e.stopPropagation();
        const rect = canvasRef.current?.getBoundingClientRect();
        const renderer = rendererRef.current;
        if (rect && rect.width > 0 && rect.height > 0 && renderer) {
          const u = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
          const v = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
          const sampled = sampleColorRangePatchAtUv(
            u,
            v,
            (su, sv) => renderer.sampleRenderedPixelAtUv(su, sv),
            (su, sv) => renderer.sampleSourcePixelRgb(su, sv)
          );
          if (sampled) {
            updateMask(
              activeMask.id,
              { colorHue: sampled.colorHue, colorSatMin: sampled.colorSatMin },
              true,
              `Pick Color Range Hue ${sampled.colorHue}°`
            );
            clearMaskFlashTimer();
            setIsMaskDragging(true);
            maskFlashTimerRef.current = window.setTimeout(() => {
              maskFlashTimerRef.current = null;
              setIsMaskDragging(false);
            }, MASK_PICK_FLASH_MS);
          }
        }
        exitMaskColorPicker();
        return;
      }
      if (!canSampleWb) return;
      e.preventDefault();
      e.stopPropagation();
      const rgb = sampleCanvasAtClientPoint(e.clientX, e.clientY) ?? wbLoupe ?? { r: 0.5, g: 0.5, b: 0.5 };
      applyWbEyedropperSample(rgb.r, rgb.g, rgb.b);
      setWbLoupe(null);
    },
    [
      canSampleMaskColor, activeMask, updateMask, clearMaskFlashTimer, setIsMaskDragging,
      exitMaskColorPicker, canSampleWb, sampleCanvasAtClientPoint, wbLoupe, applyWbEyedropperSample,
    ]
  );

  const handleCanvasPointerDown = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>) => {
      if (e.button !== 0 || vp.tatMode === "off" || !selectedPhoto || !imageReady || vp.cropMode) return;
      const rect = canvasRef.current?.getBoundingClientRect();
      const renderer = rendererRef.current;
      if (!rect || rect.width <= 0 || rect.height <= 0 || !renderer) return;
      e.preventDefault();
      e.stopPropagation();
      const u = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
      const v = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
      const sampledRgb =
        sampleRgbPatchAtUv(
          u, v,
          (su, sv) => renderer.sampleRenderedPixelAtUv(su, sv),
          (su, sv) => renderer.sampleSourcePixelRgb(su, sv)
        ) ?? { r: 0.5, g: 0.5, b: 0.5 };
      tatDragCleanupRef.current?.();
      tatDragCleanupRef.current = startTatDragSession({
        mode: vp.tatMode,
        hslChannel: vp.tatHslChannel,
        startClientX: e.clientX,
        startClientY: e.clientY,
        initialShiftKey: e.shiftKey,
        canvasRect: rect,
        sampledRgb,
        baseEdits: selectedPhoto.edits,
        updateEditPatch,
        setTatHud,
        onFinish: () => { tatDragCleanupRef.current = null; },
      });
    },
    [vp.tatMode, vp.tatHslChannel, vp.cropMode, selectedPhoto, imageReady, updateEditPatch]
  );

  const handleViewportPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (
        e.button !== 0 || !selectedPhoto || vp.cropMode ||
        vp.wbPickerMode || vp.maskColorPickerActive || vp.tatMode !== "off"
      ) return;
      const target = e.target as HTMLElement;
      if (target.closest(".split-divider, .crop-overlay, .mask-canvas-overlay, .spot-canvas-overlay")) return;
      if (vp.zoomLevel === "fit") {
        if (target === canvasRef.current && !vp.maskMode && !vp.spotMode) toggleZoomFit100();
        return;
      }
      e.preventDefault();
      const [startX, startY, startPanX, startPanY] = [e.clientX, e.clientY, vp.panOffset.x, vp.panOffset.y];
      const pan1to1 = computeTrue1to1CssSize(sourceDims.width, sourceDims.height, dpr);
      const maxPanX = Math.max(400, pan1to1.cssWidth * Number(vp.zoomLevel));
      const maxPanY = Math.max(400, pan1to1.cssHeight * Number(vp.zoomLevel));
      let didDrag = false;
      setIsPanning(true);
      attachWindowDrag(
        (ev) => {
          const [dx, dy] = [ev.clientX - startX, ev.clientY - startY];
          if (Math.abs(dx) > 3 || Math.abs(dy) > 3) didDrag = true;
          if (didDrag) {
            setPanOffset({
              x: Math.max(-maxPanX, Math.min(maxPanX, startPanX + dx)),
              y: Math.max(-maxPanY, Math.min(maxPanY, startPanY + dy)),
            });
          }
        },
        () => { setIsPanning(false); if (!didDrag) toggleZoomFit100(); }
      );
    },
    [
      vp.cropMode, vp.maskMode, vp.maskColorPickerActive, vp.spotMode, vp.wbPickerMode, vp.tatMode, vp.zoomLevel,
      vp.panOffset.x, vp.panOffset.y, selectedPhoto, setPanOffset, sourceDims.height, sourceDims.width,
      dpr, toggleZoomFit100,
    ]
  );

  const handleRetryPreview = useCallback(() => {
    if (!selectedPhoto) return;
    loadedPhotoIdRef.current = null;
    loadedDataUrlRef.current = null;
    setPreviewError(null);
    cache.clearPreviewError(selectedPhoto.id);
    setRetryCounter((c) => c + 1);
    void ensurePreview(selectedPhoto.id);
  }, [cache, ensurePreview, selectedPhoto]);

  const dims = effectiveEdits
    ? getOutputDimensions(sourceDims.width, sourceDims.height, effectiveEdits, !vp.cropMode)
    : { ...sourceDims, rotWidth: sourceDims.width, rotHeight: sourceDims.height };
  const true1to1 = computeTrue1to1CssSize(dims.width, dims.height, dpr);
  const frameStyle: React.CSSProperties = !selectedPhoto
    ? { display: "none" }
    : isZoomed
      ? {
          display: "inline-flex",
          width: `${Math.round(true1to1.cssWidth * Number(vp.zoomLevel))}px`,
          height: `${Math.round(true1to1.cssHeight * Number(vp.zoomLevel))}px`,
          transform: `translate(${vp.panOffset.x}px, ${vp.panOffset.y}px)`,
        }
      : { display: "inline-flex" };
  const viewportCursorClass =
    selectedPhoto && !vp.cropMode
      ? isZoomed ? `is-zoomed ${isPanning ? "is-panning" : ""}`
        : vp.maskMode || vp.spotMode || vp.wbPickerMode || vp.maskColorPickerActive || vp.tatMode !== "off"
          ? ""
          : "can-zoom-in"
      : "";

  return (
    <div className="develop-stage">
      <div className={`develop-canvas-wrap ${showReferenceSplit ? "is-reference-view" : ""}`}>
        {showReferenceSplit && <ReferencePane referencePhotoId={vp.referencePhotoId} />}
        <div
          className={showReferenceSplit ? "develop-active-pane" : "develop-single-pane"}
          data-testid={showReferenceSplit ? "develop-active-pane" : undefined}
          data-active-photo-id={selectedPhoto?.id ?? ""}
        >
          <DevelopStageHudBadges
            selectedPhoto={selectedPhoto} showReferenceSplit={showReferenceSplit}
            showBefore={vp.showBefore} cropMode={vp.cropMode}
            effectiveSoftProof={effectiveSoftProof} effectiveThresholdMode={effectiveThresholdMode}
            previewError={previewError ?? previewFetchError} onRetryPreview={handleRetryPreview}
          />
          <div
            className={`develop-stage-viewport ${viewportCursorClass}`}
            data-testid="develop-stage-viewport"
            data-zoom-level={zoomAttr}
            data-pan-x={String(Math.round(vp.panOffset.x))}
            data-pan-y={String(Math.round(vp.panOffset.y))}
            data-prefetch-ready={prefetchCount > 0 ? "true" : "false"}
            data-prefetch-count={String(prefetchCount)}
            onPointerDown={handleViewportPointerDown}
          >
            <div className={`develop-canvas-frame ${isZoomed ? "is-zoomed" : ""}`} style={frameStyle}>
              <canvas
                ref={canvasRef}
                data-testid="develop-canvas"
                data-dpr={String(dpr)}
                data-renderer={rendererMode}
                data-hdr-fbo={hdrFboMode}
                data-photo-id={selectedPhoto?.id ?? ""}
                data-before-after={vp.beforeAfterMode}
                data-split-orientation={vp.splitOrientation}
                data-clipping={showClipping ? "true" : "false"}
                data-clipping-threshold={effectiveThresholdMode}
                data-soft-proof={effectiveSoftProof ? "true" : "false"}
                data-crop-mode={vp.cropMode ? "true" : "false"}
                data-spot-mode={vp.spotMode ? "true" : "false"}
                data-wb-picker={vp.wbPickerMode ? "true" : "false"}
                data-tat-mode={vp.tatMode}
                data-mask-color-picker={vp.maskColorPickerActive ? "true" : "false"}
                data-mask-overlay={effectiveMaskOverlay ? "true" : "false"}
                data-mask-overlay-auto={isAutoMaskOverlay ? "true" : "false"}
                data-active-mask-id={activeMask?.id ?? ""}
                data-rotation={String(effectiveEdits?.rotation ?? 0)}
                className={`stage-canvas develop-canvas ${vp.maskColorPickerActive ? "is-mask-color-picker" : ""} ${vp.tatMode !== "off" ? "is-tat-active" : ""}`.trim()}
                onPointerDown={handleCanvasPointerDown}
                onPointerMove={handleCanvasPointerMove}
                onPointerLeave={handleCanvasPointerLeave}
                onClick={handleCanvasClick}
              />
              <DevelopCanvasOverlays
                selectedPhoto={selectedPhoto} imageReady={imageReady}
                wbPickerMode={vp.wbPickerMode} wbLoupe={wbLoupe} tatHud={tatHud}
                cropMode={vp.cropMode} maskMode={vp.maskMode}
                maskColorPickerActive={vp.maskColorPickerActive} spotMode={vp.spotMode}
                activeMask={activeMask} spotList={spotList}
                rotWidth={dims.rotWidth} rotHeight={dims.rotHeight}
                aspectPreset={aspectPreset} isSplit={isSplit} splitPosition={vp.splitPosition}
                splitOrientation={vp.splitOrientation}
                canvasRef={canvasRef} onSplitPositionChange={setSplitPosition}
                onSplitRecenter={recenterSplitPosition}
                onMaskDragStateChange={vp.setIsMaskDragging}
              />
            </div>
            {!selectedPhoto && (
              <div className="workspace-empty">
                <p className="empty-subtitle">
                  Select a photo from the filmstrip or Library to edit in Develop.
                </p>
              </div>
            )}
          </div>
        </div>
      </div>
      {vp.cropMode && selectedPhoto && (
        <CropToolbar
          frameWidth={dims.rotWidth} frameHeight={dims.rotHeight}
          aspectPreset={aspectPreset} onAspectPresetChange={setAspectPreset}
        />
      )}
      <DevelopToolbar rendererMode={rendererMode} />
    </div>
  );
};

export const DevelopView: React.FC = () => {
  const { selectedPhoto } = useDevelop();
  const { setActiveModule } = useUi();
  return (
    <ErrorBoundary
      panelName="Develop Viewport"
      resetKey={selectedPhoto?.id ?? null}
      onReturnToLibrary={() => setActiveModule("library")}
    >
      <DevelopStageInner />
    </ErrorBoundary>
  );
};
