import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { DevelopRenderer, loadCachedPreviewImage } from "../engine/webglRenderer";
import {
  computeFullResUploadMaxDim,
  computeHiDpiUploadMaxDim,
  computeTrue1to1CssSize,
  getEffectiveDpr,
} from "../engine/hidpi";
import { ClippingThresholdMode, CropAspectPreset, HdrFboMode } from "../types/darkknight";
import { usePhotoPreview, usePhotoPreviewError } from "../services/mediaCache";
import { clearSourceAnalysisProvider, registerSourceAnalysisProvider } from "../services/sourceAnalysisChannel";
import { publishCursorRgb } from "../store/histogramChannel";
import { useCatalog, useDevelop, useMediaCache, useUi, useViewport } from "../store/useDarkKnightStore";
import { useStoreInternals } from "../store/UiContext";
import { setDevelopImportSelectionGuard } from "../store/catalogImportExportActions";
import { sortPhotosChronologicalAsc } from "./shortcutActions";
import { useViewportMode } from "../hooks/useViewportMode";
import { useTouchPinchPan } from "./useTouchPinchPan";
import { useFullResZoomUrl } from "./useFullResZoomUrl";
import { MobileDevelopStageControls } from "./MobileDevelopStageControls";
import { CropToolbar } from "./CropOverlay";
import { ErrorBoundary } from "./ErrorBoundary";
import { ReferencePane } from "./ReferencePane";
import { DevelopToolbar } from "./DevelopToolbar";
import { applyPanelBypasses } from "./PanelBypassSwitch";
import { DevelopRenderScheduler, createDevelopRenderScheduler } from "./developRenderScheduler";
import {
  DevelopCanvasOverlays, DevelopStageHudBadges, TatDragHudState, WbLoupeSample,
  startTatDragSession,
} from "./DevelopStageOverlays";
import {
  RenderSnapshot, computeDevelopFrameLayout, renderFromSnapshot, sampleColorRangeAtClientPoint,
  sampleCursorRgbAtClientPoint, sampleTatRgbAtClientPoint, sampleWbLoupeAtClientPoint,
  scheduleAdjacentPhotoPrefetch, startViewportPanDrag,
} from "./developStageHelpers";

const MASK_PICK_FLASH_MS = 700;

const DevelopStageInner: React.FC = () => {
  const { selectedPhoto, previewEdits, applyWbEyedropperSample, updateMask, updateEditPatch } = useDevelop();
  const { photos, ensurePreview, selectPhoto } = useCatalog();
  const { isMobile } = useViewportMode();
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
  const canvasRectRef = useRef<DOMRect | null>(null);
  const lastHistInputsRef = useRef<{
    photoId: string;
    edits: typeof effectiveEdits;
    showBefore: boolean;
    isSplit: boolean;
    splitPosition: number;
    splitOrientation: typeof vp.splitOrientation;
    cropMode: boolean;
    thresholdMode: ClippingThresholdMode;
    softProof: boolean;
  } | null>(null);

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
  const [holdBeforePreview, setHoldBeforePreview] = useState(false);

  const effectiveShowBefore = (vp.showBefore || holdBeforePreview) && !vp.cropMode;
  const isSplit = vp.beforeAfterMode === "split" && !vp.cropMode && !holdBeforePreview;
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
    (vp.showMaskOverlay || vp.isMaskDragging) && activeMask && !vp.cropMode && !effectiveShowBefore
  );
  const isAutoMaskOverlay = Boolean(vp.isMaskDragging && !vp.showMaskOverlay && effectiveMaskOverlay);
  const showClipping = vp.showShadowClipping || vp.showHighlightClipping;
  const { backend } = useStoreInternals();
  const isZoomed = vp.zoomLevel !== "fit" && !vp.cropMode;
  const { fullResUrl } = useFullResZoomUrl({
    photoId: selectedPhoto?.id ?? null,
    isZoomed,
    backend,
  });
  const loadedUploadMaxDimRef = useRef<number>(0);
  const zoomAttr = vp.zoomLevel === "fit" ? "fit" : String(Math.round(vp.zoomLevel * 100));
  const effectiveThresholdMode: ClippingThresholdMode =
    !vp.cropMode && !effectiveShowBefore ? vp.clippingThresholdMode : "off";
  const effectiveSoftProof = Boolean(vp.softProofMode && !vp.cropMode && !effectiveShowBefore);

  const latestRenderParamsRef = useRef<RenderSnapshot>(null as unknown as RenderSnapshot);
  latestRenderParamsRef.current = {
    edits: effectiveEdits, showBefore: effectiveShowBefore, isSplit, splitPosition: vp.splitPosition,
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
    setDevelopImportSelectionGuard(true);
    return () => setDevelopImportSelectionGuard(false);
  }, []);

  useEffect(() => {
    clearMaskFlashTimer();
    tatDragCleanupRef.current?.();
    tatDragCleanupRef.current = null;
    cancelPendingRenderWork();
    clearSourceAnalysisProvider();
    loadedPhotoIdRef.current = null;
    loadedDataUrlRef.current = null;
    loadedUploadMaxDimRef.current = 0;
    setImageReady(false);
    setAspectPreset("free");
    setPreviewError(null);
    setWbLoupe(null);
    setTatHud(null);
    setHoldBeforePreview(false);
    setPrefetchCount(0);
    publishCursorRgb(null);
  }, [cancelPendingRenderWork, clearMaskFlashTimer, selectedPhoto?.id]);

  useEffect(() => { if (vp.cropMode) setHoldBeforePreview(false); }, [vp.cropMode]);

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
    const basePreviewUrl = preview.dataUrl?.trim() || "";
    const effectiveUrl = (isZoomed && fullResUrl?.trim()) || basePreviewUrl;
    if (!effectiveUrl) {
      cancelPendingRenderWork();
      loadedPhotoIdRef.current = null;
      loadedDataUrlRef.current = null;
      loadedUploadMaxDimRef.current = 0;
      setImageReady(false);
      setPreviewError("Source File Offline / Missing");
      return;
    }
    const uploadMaxDim = isZoomed ? computeFullResUploadMaxDim() : computeHiDpiUploadMaxDim(dpr);
    if (
      loadedPhotoIdRef.current === selectedPhoto.id &&
      loadedDataUrlRef.current === effectiveUrl &&
      loadedUploadMaxDimRef.current === uploadMaxDim &&
      retryCounter === 0
    ) {
      return;
    }
    const isSamePhotoUpgrade = loadedPhotoIdRef.current === selectedPhoto.id && retryCounter === 0;
    let cancelled = false;
    if (!isSamePhotoUpgrade) {
      setImageReady(false);
      setPreviewError(null);
      cancelPendingRenderWork();
    }

    loadCachedPreviewImage(effectiveUrl)
      .then(({ img, sourceHistogram }) => {
        if (cancelled || !rendererRef.current) return;
        const renderer = rendererRef.current;
        renderer.setImage(img, uploadMaxDim, sourceHistogram);
        registerSourceAnalysisProvider(selectedPhoto.id, () => renderer.getSourceAnalysisBuffer(160, 120));
        // Keep zoomed CSS frame dimensions stable when sharpening in-place so pan never jumps
        if (!isSamePhotoUpgrade) {
          setSourceDims({ width: renderer.imageWidth, height: renderer.imageHeight });
        }
        loadedPhotoIdRef.current = selectedPhoto.id;
        loadedDataUrlRef.current = effectiveUrl;
        loadedUploadMaxDimRef.current = uploadMaxDim;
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
        if (isSamePhotoUpgrade) return;
        console.error("Failed to upload preview texture:", err);
        setPreviewError("Source File Offline / Missing");
        setImageReady(false);
      });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedPhoto?.id, preview?.dataUrl, fullResUrl, isZoomed, retryCounter]);

  // Keep HiDPI backing store & cached canvas rect crisp when stage/zoom layout changes
  useEffect(() => {
    canvasRectRef.current = null;
    if (!imageReady || !canvasRef.current || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      canvasRectRef.current = null;
      if (dpr > 1) rendererRef.current?.syncHiDpiBackingSize();
    });
    observer.observe(canvasRef.current);
    return () => observer.disconnect();
  }, [dpr, imageReady, vp.zoomLevel, vp.panOffset.x, vp.panOffset.y]);

  const chronologicalPhotos = useMemo(
    () => sortPhotosChronologicalAsc(photos),
    [photos]
  );

  // Cancellable +/-1 adjacent-photo idle prefetch (strictly bounded by 8-slot MediaCache LRU)
  useEffect(() => {
    if (!imageReady || !selectedPhoto) return;
    return scheduleAdjacentPhotoPrefetch({
      photoId: selectedPhoto.id,
      photos: chronologicalPhotos,
      cache,
      ensurePreview,
      onWarmedCountChange: setPrefetchCount,
    });
  }, [imageReady, selectedPhoto?.id, chronologicalPhotos, cache, ensurePreview]);

  // rAF-coalesced 2-pass WebGL2 update + deferred Histogram FBO readback (0 stalls on overlays/drags!)
  useEffect(() => {
    const renderer = rendererRef.current;
    if (!renderer || !selectedPhoto || !effectiveEdits || !imageReady) return;
    if (loadedPhotoIdRef.current !== selectedPhoto.id) return;
    const photoId = selectedPhoto.id;
    const prevHist = lastHistInputsRef.current;
    const histInputsChanged =
      !prevHist ||
      prevHist.photoId !== photoId ||
      prevHist.edits !== effectiveEdits ||
      prevHist.showBefore !== effectiveShowBefore ||
      prevHist.isSplit !== isSplit ||
      prevHist.splitPosition !== vp.splitPosition ||
      prevHist.splitOrientation !== vp.splitOrientation ||
      prevHist.cropMode !== vp.cropMode ||
      prevHist.thresholdMode !== effectiveThresholdMode ||
      prevHist.softProof !== effectiveSoftProof;

    const shouldRunHistogram = histInputsChanged && !vp.isMaskDragging;
    if (shouldRunHistogram) {
      lastHistInputsRef.current = {
        photoId,
        edits: effectiveEdits,
        showBefore: effectiveShowBefore,
        isSplit,
        splitPosition: vp.splitPosition,
        splitOrientation: vp.splitOrientation,
        cropMode: vp.cropMode,
        thresholdMode: effectiveThresholdMode,
        softProof: effectiveSoftProof,
      };
    }

    schedulerRef.current?.scheduleRender(
      () => {
        const active = rendererRef.current;
        const latest = latestRenderParamsRef.current;
        if (!active || !latest.edits || loadedPhotoIdRef.current !== photoId) return;
        renderFromSnapshot(active, latest.edits, latest);
      },
      shouldRunHistogram
        ? () => {
            const active = rendererRef.current;
            if (!active || loadedPhotoIdRef.current !== photoId) return;
            setHistogram(active.computeHistogram());
          }
        : undefined
    );
  }, [
    selectedPhoto, effectiveEdits, effectiveShowBefore, isSplit, vp.splitPosition, vp.splitOrientation,
    vp.cropMode, vp.showShadowClipping, vp.showHighlightClipping, effectiveThresholdMode,
    effectiveMaskOverlay, activeMask?.id, effectiveSoftProof, vp.isMaskDragging, imageReady, setHistogram,
  ]);

  const isPhotoPixelsReady = Boolean(
    selectedPhoto &&
      imageReady &&
      loadedPhotoIdRef.current === selectedPhoto.id &&
      preview?.dataUrl?.trim()
  );
  const canSampleWb = vp.wbPickerMode && isPhotoPixelsReady && !vp.cropMode;
  const canSampleMaskColor =
    vp.maskColorPickerActive &&
    isPhotoPixelsReady &&
    !vp.cropMode &&
    activeMask?.type === "colorRange";

  const handleCanvasPointerEnter = useCallback(() => {
    canvasRectRef.current = canvasRef.current?.getBoundingClientRect() ?? null;
  }, []);

  const handleCanvasPointerMove = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>) => {
      if (isPhotoPixelsReady && rendererRef.current) {
        if (!canvasRectRef.current && canvasRef.current) {
          canvasRectRef.current = canvasRef.current.getBoundingClientRect();
        }
        const res = sampleCursorRgbAtClientPoint(
          canvasRef.current, rendererRef.current, e.clientX, e.clientY, canvasRectRef.current
        );
        if (res.hit) publishCursorRgb(res.sample);
      }
      if (!canSampleWb) return;
      const sample = sampleWbLoupeAtClientPoint(canvasRef.current, rendererRef.current, e.clientX, e.clientY);
      if (sample) setWbLoupe(sample);
    },
    [canSampleWb, isPhotoPixelsReady]
  );

  const handleCanvasPointerLeave = useCallback(() => {
    canvasRectRef.current = null;
    publishCursorRgb(null);
    if (vp.wbPickerMode) setWbLoupe(null);
  }, [vp.wbPickerMode]);

  const handleCanvasClick = useCallback(
    (e: React.MouseEvent<HTMLCanvasElement>) => {
      if (canSampleMaskColor && activeMask) {
        e.preventDefault();
        e.stopPropagation();
        const sampled = sampleColorRangeAtClientPoint(canvasRef.current, rendererRef.current, e.clientX, e.clientY);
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
        exitMaskColorPicker();
        return;
      }
      if (!canSampleWb) return;
      e.preventDefault();
      e.stopPropagation();
      const rgb =
        sampleWbLoupeAtClientPoint(canvasRef.current, rendererRef.current, e.clientX, e.clientY) ??
        wbLoupe ?? { r: 0.5, g: 0.5, b: 0.5 };
      applyWbEyedropperSample(rgb.r, rgb.g, rgb.b);
      setWbLoupe(null);
    },
    [
      canSampleMaskColor, activeMask, updateMask, clearMaskFlashTimer, setIsMaskDragging,
      exitMaskColorPicker, canSampleWb, wbLoupe, applyWbEyedropperSample,
    ]
  );

  const handleCanvasPointerDown = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>) => {
      if (e.button !== 0 || vp.tatMode === "off" || !selectedPhoto || !isPhotoPixelsReady || vp.cropMode) return;
      const hit = sampleTatRgbAtClientPoint(canvasRef.current, rendererRef.current, e.clientX, e.clientY);
      if (!hit) return;
      e.preventDefault();
      e.stopPropagation();
      tatDragCleanupRef.current?.();
      tatDragCleanupRef.current = startTatDragSession({
        mode: vp.tatMode,
        hslChannel: vp.tatHslChannel,
        startClientX: e.clientX,
        startClientY: e.clientY,
        initialShiftKey: e.shiftKey,
        canvasRect: hit.rect,
        sampledRgb: hit.sampledRgb,
        baseEdits: selectedPhoto.edits,
        updateEditPatch,
        setTatHud,
        onFinish: () => { tatDragCleanupRef.current = null; },
      });
    },
    [vp.tatMode, vp.tatHslChannel, vp.cropMode, selectedPhoto, isPhotoPixelsReady, updateEditPatch]
  );

  const touchZoomScale = vp.zoomLevel === "fit" ? 0 : Number(vp.zoomLevel);
  const touchZoomCss = computeTrue1to1CssSize(sourceDims.width, sourceDims.height, dpr);
  const getDevelopMaxPan = useCallback(
    (lvl: number | "fit") => {
      const z = lvl === "fit" ? 0 : Number(lvl);
      return {
        x: Math.max(200, Math.round(touchZoomCss.cssWidth * z * 0.55)),
        y: Math.max(200, Math.round(touchZoomCss.cssHeight * z * 0.55)),
      };
    },
    [touchZoomCss.cssWidth, touchZoomCss.cssHeight]
  );
  const currentPhotoIndex = selectedPhoto
    ? chronologicalPhotos.findIndex((p) => p.id === selectedPhoto.id)
    : -1;
  const hasPrevPhoto = currentPhotoIndex > 0;
  const hasNextPhoto =
    currentPhotoIndex >= 0 && currentPhotoIndex < chronologicalPhotos.length - 1;

  const selectChronologicalRelativePhoto = useCallback(
    (delta: number) => {
      if (chronologicalPhotos.length === 0) return;
      if (currentPhotoIndex === -1) {
        selectPhoto(chronologicalPhotos[0].id);
        return;
      }
      const nextIdx = Math.max(
        0,
        Math.min(chronologicalPhotos.length - 1, currentPhotoIndex + delta)
      );
      if (nextIdx !== currentPhotoIndex) {
        selectPhoto(chronologicalPhotos[nextIdx].id);
      }
    },
    [chronologicalPhotos, currentPhotoIndex, selectPhoto]
  );

  const touchGestures = useTouchPinchPan({
    enabled: Boolean(
      selectedPhoto &&
        !vp.cropMode &&
        !vp.maskMode &&
        !vp.spotMode &&
        !vp.wbPickerMode &&
        !vp.maskColorPickerActive &&
        vp.tatMode === "off"
    ),
    isZoomed,
    zoomLevel: vp.zoomLevel,
    panOffset: vp.panOffset,
    maxPanX: Math.max(200, touchZoomCss.cssWidth * touchZoomScale * 0.55),
    maxPanY: Math.max(200, touchZoomCss.cssHeight * touchZoomScale * 0.55),
    getMaxPanForZoom: getDevelopMaxPan,
    minZoom: 0.5,
    maxZoom: 8,
    fitBaseZoom: 0.5,
    setZoomLevel: vp.setZoomLevel,
    setPanOffset,
    setZoomAndPan: (lvl, nextPan) => {
      vp.setZoomLevel(lvl);
      if (lvl !== "fit") setPanOffset(nextPan);
    },
    toggleZoomFit100,
    onInteractingChange: setIsPanning,
    onSwipeNavigate: chronologicalPhotos.length > 1 ? selectChronologicalRelativePhoto : undefined,
    onHoldPreviewChange: setHoldBeforePreview,
  });

  const handleViewportPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const target = e.target as HTMLElement;
      if (
        target.closest(
          ".split-divider, .crop-overlay, .mask-canvas-overlay, .spot-canvas-overlay, .mobile-stage-nav-btn, .develop-stage-nav-btn, button"
        )
      ) {
        return;
      }
      if (e.pointerType === "touch") {
        touchGestures.onTouchPointerDown(e);
        return;
      }
      if (
        e.button !== 0 || !selectedPhoto || vp.cropMode ||
        vp.wbPickerMode || vp.maskColorPickerActive || vp.tatMode !== "off"
      ) return;
      if (vp.zoomLevel === "fit") {
        if (target === canvasRef.current && !vp.maskMode && !vp.spotMode) toggleZoomFit100();
        return;
      }
      e.preventDefault();
      startViewportPanDrag({
        startX: e.clientX, startY: e.clientY, startPanX: vp.panOffset.x, startPanY: vp.panOffset.y,
        sourceWidth: sourceDims.width, sourceHeight: sourceDims.height, dpr, zoomLevel: vp.zoomLevel,
        setIsPanning, setPanOffset, onClickWithoutDrag: toggleZoomFit100,
      });
    },
    [
      touchGestures, vp.cropMode, vp.maskMode, vp.maskColorPickerActive, vp.spotMode, vp.wbPickerMode, vp.tatMode, vp.zoomLevel,
      vp.panOffset.x, vp.panOffset.y, selectedPhoto, setPanOffset, sourceDims.height, sourceDims.width,
      dpr, toggleZoomFit100,
    ]
  );

  const handleRetryPreview = useCallback(() => {
    if (!selectedPhoto) return;
    loadedPhotoIdRef.current = null;
    loadedDataUrlRef.current = null;
    setPreviewError(null);
    cache.evictPreview(selectedPhoto.id);
    setRetryCounter((c) => c + 1);
    void ensurePreview(selectedPhoto.id);
  }, [cache, ensurePreview, selectedPhoto]);

  const { dims, frameStyle, viewportCursorClass } = computeDevelopFrameLayout({
    hasSelectedPhoto: Boolean(selectedPhoto), effectiveEdits, sourceDims, dpr,
    cropMode: vp.cropMode, zoomLevel: vp.zoomLevel, panOffset: vp.panOffset, isZoomed, isPanning,
    maskMode: vp.maskMode, spotMode: vp.spotMode, wbPickerMode: vp.wbPickerMode,
    maskColorPickerActive: vp.maskColorPickerActive, tatMode: vp.tatMode,
  });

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
            showBefore={effectiveShowBefore} cropMode={vp.cropMode}
            effectiveSoftProof={effectiveSoftProof} effectiveThresholdMode={effectiveThresholdMode}
            previewError={previewError ?? previewFetchError} onRetryPreview={handleRetryPreview}
          />
          <div
            className={`develop-stage-viewport ${viewportCursorClass}`}
            data-testid="develop-stage-viewport"
            data-zoom-level={zoomAttr}
            data-pan-x={String(Math.round(vp.panOffset.x))}
            data-pan-y={String(Math.round(vp.panOffset.y))}
            data-hold-before={holdBeforePreview ? "true" : "false"}
            data-prefetch-ready={prefetchCount > 0 ? "true" : "false"}
            data-prefetch-count={String(prefetchCount)}
            onPointerDown={handleViewportPointerDown}
            onPointerMove={(e) => { touchGestures.onTouchPointerMove(e); }}
            onPointerUp={(e) => { touchGestures.onTouchPointerUpOrCancel(e); }}
            onPointerCancel={(e) => { touchGestures.onTouchPointerUpOrCancel(e); }}
            onLostPointerCapture={(e) => { touchGestures.onTouchPointerUpOrCancel(e); }}
            onContextMenu={(e) => {
              if (isMobile || window.matchMedia?.("(pointer: coarse)").matches) {
                e.preventDefault();
              }
            }}
          >
            <MobileDevelopStageControls
              visible={isMobile && chronologicalPhotos.length > 1 && !vp.cropMode}
              onPrev={() => selectChronologicalRelativePhoto(-1)}
              onNext={() => selectChronologicalRelativePhoto(1)}
            />
            {!isMobile && chronologicalPhotos.length > 1 && !vp.cropMode && (
              <>
                <button
                  type="button"
                  className="develop-stage-nav-btn is-prev"
                  data-testid="btn-develop-prev"
                  disabled={!hasPrevPhoto}
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    selectChronologicalRelativePhoto(-1);
                  }}
                  aria-label="Previous Photo"
                  title="Previous Photo (←)"
                >
                  <ChevronLeft size={20} />
                </button>
                <button
                  type="button"
                  className="develop-stage-nav-btn is-next"
                  data-testid="btn-develop-next"
                  disabled={!hasNextPhoto}
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    selectChronologicalRelativePhoto(1);
                  }}
                  aria-label="Next Photo"
                  title="Next Photo (→)"
                >
                  <ChevronRight size={20} />
                </button>
              </>
            )}
            <div className={`develop-canvas-frame ${isZoomed ? "is-zoomed" : ""}`} style={frameStyle}>
              <canvas
                ref={canvasRef}
                data-testid="develop-canvas"
                data-dpr={String(dpr)}
                data-renderer={rendererMode}
                data-hdr-fbo={hdrFboMode}
                data-photo-id={selectedPhoto?.id ?? ""}
                data-image-ready={isPhotoPixelsReady ? "true" : "false"}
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
                style={isPhotoPixelsReady ? undefined : { opacity: 0 }}
                className={`stage-canvas develop-canvas ${vp.maskColorPickerActive ? "is-mask-color-picker" : ""} ${vp.tatMode !== "off" ? "is-tat-active" : ""}`.trim()}
                onPointerDown={handleCanvasPointerDown}
                onPointerEnter={handleCanvasPointerEnter}
                onPointerMove={handleCanvasPointerMove}
                onPointerLeave={handleCanvasPointerLeave}
                onClick={handleCanvasClick}
              />
              <DevelopCanvasOverlays
                selectedPhoto={selectedPhoto} imageReady={isPhotoPixelsReady}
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
