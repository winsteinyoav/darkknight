import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { DevelopRenderer, loadCachedPreviewImage } from "../engine/webglRenderer";
import { computeSourceHistogramFromImage } from "../engine/previewImageCache";
import {
  MOBILE_MAX_UPLOAD_DIM,
  computeFullResUploadMaxDim,
  computeHiDpiUploadMaxDim,
  computeTrue1to1CssSize,
  getEffectiveDpr,
  getFitEffectiveDpr,
  scheduleCancellableIdle,
} from "../engine/hidpi";
import { ClippingThresholdMode, CropAspectPreset, HdrFboMode, ZoomLevel } from "../types/darkknight";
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
import { NativeZoomTileOverlay } from "./NativeZoomTileOverlay";
import { MobileDevelopStageControls } from "./MobileDevelopStageControls";
import { CropToolbar, setCropAspectFlipped } from "./CropOverlay";
import { ErrorBoundary } from "./ErrorBoundary";
import { ReferencePane } from "./ReferencePane";
import { DevelopToolbar } from "./DevelopToolbar";
import { applyPanelBypasses } from "./PanelBypassSwitch";
import { DevelopRenderScheduler, createDevelopRenderScheduler } from "./developRenderScheduler";
import { useMaskOverlayMode } from "./MaskCanvasOverlay";
import { useVisualizeSpots } from "./SpotOverlay";
import {
  BeforeSideBySidePane,
  DevelopCanvasOverlays,
  DevelopStageHudBadges,
  STAGE_SURROUND_HEX,
  STAGE_SURROUND_LABELS,
  STAGE_SURROUND_ORDER,
  StageSurround,
  TatDragHudState,
  WbLoupeSample,
  setStageSurround,
  startTatDragSession,
  useSideBySideBeforeAfter,
  useStageSurround,
} from "./DevelopStageOverlays";
import {
  RenderSnapshot, computeDevelopFrameLayout, renderFromSnapshot, sampleColorRangeAtClientPoint,
  sampleCursorRgbAtClientPoint, sampleTatRgbAtClientPoint, sampleWbLoupeAtClientPoint,
  scheduleAdjacentPhotoPrefetch, startViewportPanDrag,
} from "./developStageHelpers";

const MASK_PICK_FLASH_MS = 700;

function computeDevelopFitUploadMaxDim(
  vpBox: { width: number; height: number } | null,
  photoW: number,
  photoH: number,
  rotation: number,
  cropW: number,
  cropH: number,
  isMobile: boolean,
  dpr: number
): number {
  if (!isMobile) {
    return computeHiDpiUploadMaxDim(dpr, false);
  }
  const fitDpr = getFitEffectiveDpr(true);
  const effectiveVp =
    vpBox && vpBox.width > 40 && vpBox.height > 40
      ? vpBox
      : typeof window !== "undefined" && window.innerWidth > 40 && window.innerHeight > 40
        ? {
            width: window.innerWidth,
            height: Math.max(240, Math.round(window.innerHeight * 0.56)),
          }
        : null;
  if (!effectiveVp) return MOBILE_MAX_UPLOAD_DIM;
  const availW = Math.max(40, effectiveVp.width - 12);
  const availH = Math.max(40, effectiveVp.height - 12);
  let fitMaxSide: number;
  if (photoW > 0 && photoH > 0) {
    const rotSwapped = rotation === 90 || rotation === 270;
    const cw = Math.max(0.05, cropW || 1);
    const ch = Math.max(0.05, cropH || 1);
    const ar =
      ((rotSwapped ? photoH : photoW) * cw) /
      Math.max(1e-4, (rotSwapped ? photoW : photoH) * ch);
    const fitW = availW / availH > ar ? availH * ar : availW;
    const fitH = availW / availH > ar ? availH : availW / ar;
    fitMaxSide = Math.max(fitW, fitH);
  } else {
    fitMaxSide = Math.max(availW, availH);
  }
  const physicalMax = Math.max(1024, Math.ceil(fitMaxSide * fitDpr));
  const bucketed = Math.ceil(physicalMax / 64) * 64;
  return Math.min(MOBILE_MAX_UPLOAD_DIM, bucketed);
}

function isMobileHistogramVisible(): boolean {
  if (typeof document === "undefined") return false;
  return Boolean(document.querySelector('[data-testid="develop-histogram"], .point-curve-svg'));
}

/**
 * Anchors `sourceDims` to true native sensor dimensions (`photo.width × photo.height`)
 * whenever valid and aspect-consistent within 2% of the loaded Tier-1 preview so
 * 100% (1:1) zoom represents true 1:1 native sensor pixels even with 2560px previews.
 */
function resolveNativeSourceDims(
  photo: { width?: number; height?: number } | null | undefined,
  loadedW: number,
  loadedH: number
): { width: number; height: number } {
  const nw = photo?.width ?? 0;
  const nh = photo?.height ?? 0;
  if (nw > 0 && nh > 0 && loadedW > 0 && loadedH > 0) {
    const nativeAr = nw / nh;
    const loadedAr = loadedW / loadedH;
    if (Math.abs(nativeAr - loadedAr) / Math.max(nativeAr, loadedAr) <= 0.02) {
      return { width: nw, height: nh };
    }
  }
  return { width: Math.max(1, loadedW), height: Math.max(1, loadedH) };
}

function isSpacePanIgnoredTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || tag === "BUTTON" || tag === "A") {
    return true;
  }
  return target.isContentEditable || target.getAttribute("role") === "button";
}

/**
 * Pure cursor-focal pan calculation for Fit -> 1:1 click zoom and Ctrl/Cmd+Wheel zoom.
 * Keeps the exact image pixel under `(clientX, clientY)` stationary in viewport coordinates.
 */
export function computeCursorFocalPan(opts: {
  clientX: number;
  clientY: number;
  viewportRect: Pick<DOMRect, "left" | "top" | "width" | "height">;
  canvasRect: Pick<DOMRect, "left" | "top" | "width" | "height">;
  currentZoom: ZoomLevel;
  currentPan: { x: number; y: number };
  nextZoom: number;
  base1to1Width: number;
  base1to1Height: number;
  maxPanX: number;
  maxPanY: number;
}): { x: number; y: number } {
  const vpCenterX = opts.viewportRect.left + opts.viewportRect.width * 0.5;
  const vpCenterY = opts.viewportRect.top + opts.viewportRect.height * 0.5;
  const relX = opts.clientX - vpCenterX;
  const relY = opts.clientY - vpCenterY;

  let rawX: number;
  let rawY: number;

  if (opts.currentZoom === "fit") {
    const cWidth = Math.max(1, opts.canvasRect.width);
    const cHeight = Math.max(1, opts.canvasRect.height);
    const cCenterX = opts.canvasRect.left + cWidth * 0.5;
    const cCenterY = opts.canvasRect.top + cHeight * 0.5;
    const u = Math.max(-0.5, Math.min(0.5, (opts.clientX - cCenterX) / cWidth));
    const v = Math.max(-0.5, Math.min(0.5, (opts.clientY - cCenterY) / cHeight));
    const nextW = opts.base1to1Width * opts.nextZoom;
    const nextH = opts.base1to1Height * opts.nextZoom;
    rawX = relX - u * nextW;
    rawY = relY - v * nextH;
  } else {
    const scaleRatio = opts.nextZoom / Math.max(0.05, Number(opts.currentZoom));
    rawX = (opts.currentPan.x - relX) * scaleRatio + relX;
    rawY = (opts.currentPan.y - relY) * scaleRatio + relY;
  }

  return {
    x: Math.round(Math.max(-opts.maxPanX, Math.min(opts.maxPanX, rawX))),
    y: Math.round(Math.max(-opts.maxPanY, Math.min(opts.maxPanY, rawY))),
  };
}

const SURROUND_MENU_STYLE: React.CSSProperties = {
  position: "fixed",
  zIndex: 180,
  minWidth: "152px",
  padding: "5px",
  borderRadius: "8px",
  background: "rgba(28, 28, 28, 0.96)",
  border: "1px solid rgba(255, 255, 255, 0.12)",
  boxShadow: "0 12px 32px rgba(0, 0, 0, 0.65)",
  display: "flex",
  flexDirection: "column",
  gap: "2px",
};

const DevelopStageInner: React.FC = () => {
  const { selectedPhoto, previewEdits, applyWbEyedropperSample, updateMask, updateEditPatch } = useDevelop();
  const { photos, ensurePreview, selectPhoto } = useCatalog();
  const { lightsOutMode } = useUi();
  const { isMobile } = useViewportMode();
  const vp = useViewport();
  const cache = useMediaCache();
  const preview = usePhotoPreview(selectedPhoto?.id, cache);
  const previewFetchError = usePhotoPreviewError(selectedPhoto?.id, cache);
  const dpr = getEffectiveDpr();
  const surround = useStageSurround();
  const sideBySideActive = useSideBySideBeforeAfter();
  const maskOverlayMode = useMaskOverlayMode();
  const visualizeSpots = useVisualizeSpots();

  const viewportRef = useRef<HTMLDivElement | null>(null);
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

  // Track active touch pointers so 2-finger pinch-zoom & pan work inside Crop/Mask/Spot/WB/TAT
  const activeTouchPointersRef = useRef<Map<number, { clientX: number; clientY: number; isPrimary: boolean }>>(new Map());
  const twoFingerToolGestureRef = useRef<boolean>(false);

  const [rendererMode, setRendererMode] = useState<"webgl2" | "canvas2d">("webgl2");
  const [hdrFboMode, setHdrFboMode] = useState<HdrFboMode>("rgba8");
  const [imageReady, setImageReady] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [retryCounter, setRetryCounter] = useState(0);
  const [isPanning, setIsPanning] = useState(false);
  const [spacePanActive, setSpacePanActive] = useState(false);
  const spacePanRef = useRef(false);
  spacePanRef.current = spacePanActive;
  const [surroundMenuPos, setSurroundMenuPos] = useState<{ x: number; y: number } | null>(null);
  const [aspectPreset, setAspectPreset] = useState<CropAspectPreset>("free");
  const [sourceDims, setSourceDims] = useState({ width: 1200, height: 800 });
  const [wbLoupe, setWbLoupe] = useState<WbLoupeSample | null>(null);
  const [tatHud, setTatHud] = useState<TatDragHudState | null>(null);
  const [prefetchCount, setPrefetchCount] = useState(0);
  const [holdBeforePreview, setHoldBeforePreview] = useState(false);
  const [developViewportBox, setDevelopViewportBox] = useState<{ width: number; height: number } | null>(null);
  const [nativeRegionReady, setNativeRegionReady] = useState(false);
  const baseCanvasDirtyWhileZoomedRef = useRef(false);

  const showReferenceSplit = Boolean(vp.referenceViewActive && !vp.cropMode && selectedPhoto);
  const showSideBySide = Boolean(sideBySideActive && !vp.cropMode && selectedPhoto && !showReferenceSplit);
  const effectiveShowBefore = (vp.showBefore || holdBeforePreview) && !vp.cropMode && !showSideBySide;
  const isSplit = vp.beforeAfterMode === "split" && !vp.cropMode && !holdBeforePreview && !showSideBySide;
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
  const hasNativeRegionZoom = typeof backend?.getPhotoFullResRegion === "function";
  const isZoomed = vp.zoomLevel !== "fit";
  const baseCanvasHiddenByNativeZoom = Boolean(
    hasNativeRegionZoom && nativeRegionReady && isZoomed && !vp.cropMode
  );
  const { fullResUrl } = useFullResZoomUrl({
    photoId: selectedPhoto?.id ?? null,
    isZoomed: isZoomed && !hasNativeRegionZoom,
    backend,
  });
  const loadedUploadMaxDimRef = useRef<number>(0);
  const zoomAttr = vp.zoomLevel === "fit" ? "fit" : String(Math.round(vp.zoomLevel * 100));
  const effectiveThresholdMode: ClippingThresholdMode =
    !vp.cropMode && !effectiveShowBefore ? vp.clippingThresholdMode : "off";
  const effectiveSoftProof = Boolean(vp.softProofMode && !vp.cropMode && !effectiveShowBefore);
  const effectiveVisualizeSpots = Boolean(vp.spotMode && !vp.cropMode && visualizeSpots);
  const hasLocalCanvasTool = Boolean(
    vp.cropMode ||
      vp.maskMode ||
      vp.spotMode ||
      vp.wbPickerMode ||
      vp.maskColorPickerActive ||
      vp.tatMode !== "off"
  );

  const latestRenderParamsRef = useRef<RenderSnapshot>(null as unknown as RenderSnapshot);
  latestRenderParamsRef.current = {
    edits: effectiveEdits, showBefore: effectiveShowBefore, isSplit, splitPosition: vp.splitPosition,
    splitOrientation: vp.splitOrientation, cropMode: vp.cropMode,
    showShadowClipping: vp.showShadowClipping, showHighlightClipping: vp.showHighlightClipping,
    clippingThresholdMode: effectiveThresholdMode,
    showMaskOverlay: effectiveMaskOverlay && maskOverlayMode === "ruby",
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
    return () => {
      setDevelopImportSelectionGuard(false);
      void backend?.evictFullResDecodeCache?.();
    };
  }, [backend]);

  // Measure Develop stage viewport bounds for Tier-2 native 1:1 region overlay placement
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const updateBox = (w: number, h: number) => {
      if (w > 20 && h > 20) {
        const nw = Math.round(w * 10) / 10;
        const nh = Math.round(h * 10) / 10;
        setDevelopViewportBox((prev) =>
          prev && prev.width === nw && prev.height === nh ? prev : { width: nw, height: nh }
        );
      }
    };
    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver((entries) => {
        const entry = entries[entries.length - 1];
        if (entry) updateBox(entry.contentRect.width, entry.contentRect.height);
      });
      ro.observe(el);
      const rect = el.getBoundingClientRect();
      updateBox(rect.width, rect.height);
      return () => ro.disconnect();
    }
    const onResize = () => {
      const rect = el.getBoundingClientRect();
      updateBox(rect.width, rect.height);
    };
    onResize();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // Spacebar temporary Hand Pan (works seamlessly while in Crop/Mask/Spot/WB/TAT without exiting tool!)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code !== "Space" && e.key !== " ") return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (isSpacePanIgnoredTarget(e.target)) return;
      if (!selectedPhoto) return;
      e.preventDefault();
      if (!spacePanRef.current) {
        spacePanRef.current = true;
        setSpacePanActive(true);
      }
    };
    const releaseSpace = () => {
      if (spacePanRef.current) {
        spacePanRef.current = false;
        setSpacePanActive(false);
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === "Space" || e.key === " ") {
        releaseSpace();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", releaseSpace);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", releaseSpace);
    };
  }, [selectedPhoto]);

  // Dismiss desktop surround context menu on outside click or Escape
  useEffect(() => {
    if (!surroundMenuPos) return;
    const close = () => setSurroundMenuPos(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    window.addEventListener("pointerdown", close);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", close);
      window.removeEventListener("keydown", onKey);
    };
  }, [surroundMenuPos]);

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
    setCropAspectFlipped(false);
    setPreviewError(null);
    setWbLoupe(null);
    setTatHud(null);
    setHoldBeforePreview(false);
    setNativeRegionReady(false);
    baseCanvasDirtyWhileZoomedRef.current = false;
    setPrefetchCount(0);
    publishCursorRgb(null);
  }, [cancelPendingRenderWork, clearMaskFlashTimer, selectedPhoto?.id]);

  useEffect(() => {
    if (!isZoomed || vp.cropMode) {
      setNativeRegionReady(false);
    }
  }, [isZoomed, vp.cropMode]);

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
    const uploadMaxDim =
      isZoomed && !hasNativeRegionZoom
        ? computeFullResUploadMaxDim()
        : computeDevelopFitUploadMaxDim(
            developViewportBox,
            selectedPhoto.width || preview.width || 0,
            selectedPhoto.height || preview.height || 0,
            selectedPhoto.edits.rotation,
            selectedPhoto.edits.cropW,
            selectedPhoto.edits.cropH,
            isMobile,
            dpr
          );
    if (
      loadedPhotoIdRef.current === selectedPhoto.id &&
      loadedDataUrlRef.current === effectiveUrl &&
      loadedUploadMaxDimRef.current >= uploadMaxDim &&
      retryCounter === 0
    ) {
      return;
    }
    const isSamePhotoUpgrade = loadedPhotoIdRef.current === selectedPhoto.id && retryCounter === 0;
    let cancelled = false;
    let cancelIdleSourceHist: (() => void) | null = null;
    let cancelIdleInitialHist: (() => void) | null = null;
    if (!isSamePhotoUpgrade) {
      setImageReady(false);
      setPreviewError(null);
      cancelPendingRenderWork();
    }

    loadCachedPreviewImage(effectiveUrl, { computeHistogram: false })
      .then((cached) => {
        if (cancelled || !rendererRef.current) return;
        const { img, sourceHistogram } = cached;
        const renderer = rendererRef.current;
        renderer.setImage(img, uploadMaxDim, sourceHistogram);
        registerSourceAnalysisProvider(selectedPhoto.id, () =>
          renderer.imageHeight > renderer.imageWidth
            ? renderer.getSourceAnalysisBuffer(384, 512)
            : renderer.getSourceAnalysisBuffer(512, 384)
        );
        if (!isSamePhotoUpgrade) {
          setSourceDims(
            resolveNativeSourceDims(selectedPhoto, renderer.imageWidth, renderer.imageHeight)
          );
        }
        loadedPhotoIdRef.current = selectedPhoto.id;
        loadedDataUrlRef.current = effectiveUrl;
        loadedUploadMaxDimRef.current = uploadMaxDim;
        const initialSourceHist = renderer.getSourceHistogram();
        setSourceHistogram(initialSourceHist);
        const latest = latestRenderParamsRef.current;
        const deferInitialHistOnMobile = isMobile && !isMobileHistogramVisible();
        schedulerRef.current?.renderImmediate(
          () => renderFromSnapshot(renderer, latest.edits ?? selectedPhoto.edits, latest),
          deferInitialHistOnMobile ? undefined : () => setHistogram(renderer.computeHistogram())
        );
        setImageReady(true);
        if (deferInitialHistOnMobile) {
          cancelIdleInitialHist = scheduleCancellableIdle(() => {
            if (cancelled || !rendererRef.current || loadedPhotoIdRef.current !== selectedPhoto.id) {
              return;
            }
            setHistogram(rendererRef.current.computeHistogram());
          }, 120);
        }
        if (!initialSourceHist) {
          cancelIdleSourceHist = scheduleCancellableIdle(() => {
            if (cancelled || loadedPhotoIdRef.current !== selectedPhoto.id) return;
            const deferredHist = computeSourceHistogramFromImage(img);
            if (deferredHist) {
              cached.sourceHistogram = deferredHist;
              setSourceHistogram(deferredHist);
            }
          }, 80);
        }
      })
      .catch((err) => {
        if (cancelled) return;
        if (isSamePhotoUpgrade) return;
        console.error("Failed to upload preview texture:", err);
        setPreviewError("Source File Offline / Missing");
        setImageReady(false);
      });
    return () => {
      cancelled = true;
      cancelIdleSourceHist?.();
      cancelIdleInitialHist?.();
    };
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

  // rAF-coalesced 2-pass WebGL2 update + deferred Histogram FBO readback
  useEffect(() => {
    const renderer = rendererRef.current;
    if (!renderer || !selectedPhoto || !effectiveEdits || !imageReady) return;
    if (loadedPhotoIdRef.current !== selectedPhoto.id) return;
    // While Tier-2 1:1 NativeZoomTileOverlay covers the zoomed stage, pause the hidden base
    // canvas completely (cuts zoomed GPU load by 50%); re-render cleanly when exiting zoom!
    if (baseCanvasHiddenByNativeZoom) {
      baseCanvasDirtyWhileZoomedRef.current = true;
      return;
    }
    baseCanvasDirtyWhileZoomedRef.current = false;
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

    const isScrubbing = previewEdits !== null;
    const skipHiddenMobileScrubHist = isMobile && isScrubbing && !isMobileHistogramVisible();
    const shouldRunHistogram = histInputsChanged && !vp.isMaskDragging && !skipHiddenMobileScrubHist;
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
    selectedPhoto, effectiveEdits, previewEdits, effectiveShowBefore, isSplit, vp.splitPosition,
    vp.splitOrientation, vp.cropMode, vp.showShadowClipping, vp.showHighlightClipping,
    effectiveThresholdMode, effectiveMaskOverlay, maskOverlayMode, activeMask?.id,
    effectiveSoftProof, vp.isMaskDragging, imageReady, baseCanvasHiddenByNativeZoom, isMobile,
    setHistogram,
  ]);

  const isPhotoPixelsReady = Boolean(
    selectedPhoto &&
      imageReady &&
      loadedPhotoIdRef.current === selectedPhoto.id &&
      preview?.dataUrl?.trim()
  );
  const canSampleWb = vp.wbPickerMode && isPhotoPixelsReady && !vp.cropMode && !spacePanActive;
  const canSampleMaskColor =
    vp.maskColorPickerActive &&
    isPhotoPixelsReady &&
    !vp.cropMode &&
    !spacePanActive &&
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
      if (spacePanRef.current) return;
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
      if (spacePanRef.current) return;
      if (e.pointerType === "touch" && !e.isPrimary) return;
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

  const { dims, frameStyle, viewportCursorClass } = computeDevelopFrameLayout({
    hasSelectedPhoto: Boolean(selectedPhoto), effectiveEdits, sourceDims, dpr,
    cropMode: vp.cropMode, zoomLevel: vp.zoomLevel, panOffset: vp.panOffset, isZoomed, isPanning,
    maskMode: vp.maskMode, spotMode: vp.spotMode, wbPickerMode: vp.wbPickerMode,
    maskColorPickerActive: vp.maskColorPickerActive, tatMode: vp.tatMode,
  });

  const touchZoomScale = vp.zoomLevel === "fit" ? 0 : Number(vp.zoomLevel);
  const touchZoomCss = computeTrue1to1CssSize(dims.width, dims.height, dpr);
  const developFrameBox = useMemo(() => {
    if (!isZoomed) return null;
    return {
      width: Math.max(1, Math.round(touchZoomCss.cssWidth * touchZoomScale)),
      height: Math.max(1, Math.round(touchZoomCss.cssHeight * touchZoomScale)),
    };
  }, [isZoomed, touchZoomCss.cssWidth, touchZoomCss.cssHeight, touchZoomScale]);
  const developOverlayZoom = useMemo(() => {
    if (!isZoomed || !developFrameBox) return 1;
    if (!developViewportBox || developViewportBox.width <= 20 || developViewportBox.height <= 20) {
      return Math.max(touchZoomScale, 1.1);
    }
    const ar = Math.max(1, dims.width) / Math.max(1, dims.height);
    const fitW = Math.min(developViewportBox.width, developViewportBox.height * ar);
    return Math.max(touchZoomScale, developFrameBox.width / Math.max(1, fitW));
  }, [isZoomed, developFrameBox, developViewportBox, dims.width, dims.height, touchZoomScale]);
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

  // ALWAYS keep 2-finger pinch-zoom & pan enabled across Crop, Mask, Spot, WB Picker & TAT!
  const touchGestures = useTouchPinchPan({
    enabled: Boolean(selectedPhoto),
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
    onSwipeNavigate:
      !hasLocalCanvasTool && chronologicalPhotos.length > 1
        ? selectChronologicalRelativePhoto
        : undefined,
    onHoldPreviewChange: hasLocalCanvasTool ? undefined : setHoldBeforePreview,
  });

  // Non-passive wheel handler for smooth Ctrl/Cmd+Wheel & trackpad pinch zoom + zoomed pan
  const wheelStateRef = useRef({
    selectedPhoto,
    cropMode: vp.cropMode,
    zoomLevel: vp.zoomLevel,
    panOffset: vp.panOffset,
    setZoomLevel: vp.setZoomLevel,
    setPanOffset,
    base1to1Width: touchZoomCss.cssWidth,
    base1to1Height: touchZoomCss.cssHeight,
    getDevelopMaxPan,
  });
  wheelStateRef.current = {
    selectedPhoto,
    cropMode: vp.cropMode,
    zoomLevel: vp.zoomLevel,
    panOffset: vp.panOffset,
    setZoomLevel: vp.setZoomLevel,
    setPanOffset,
    base1to1Width: touchZoomCss.cssWidth,
    base1to1Height: touchZoomCss.cssHeight,
    getDevelopMaxPan,
  };

  useEffect(() => {
    const vpEl = viewportRef.current;
    if (!vpEl) return;
    const onWheel = (e: WheelEvent) => {
      const st = wheelStateRef.current;
      if (!st.selectedPhoto || st.cropMode) return;

      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        const canvasRect = canvasRef.current?.getBoundingClientRect() ?? vpEl.getBoundingClientRect();
        const vpRect = vpEl.getBoundingClientRect();
        const curNumZoom =
          st.zoomLevel === "fit"
            ? Math.max(0.25, Math.min(1, canvasRect.width / Math.max(1, st.base1to1Width)))
            : Number(st.zoomLevel);
        const mult = Math.max(0.5, Math.min(2.0, Math.exp(-e.deltaY * 0.004)));
        const rawNext = curNumZoom * mult;
        if (rawNext < 0.5 && e.deltaY > 0) {
          st.setZoomLevel("fit");
          return;
        }
        const nextZoom = Math.round(Math.max(0.5, Math.min(8, rawNext)) * 1000) / 1000;
        const maxPan = st.getDevelopMaxPan(nextZoom);
        const nextPan = computeCursorFocalPan({
          clientX: e.clientX,
          clientY: e.clientY,
          viewportRect: vpRect,
          canvasRect,
          currentZoom: st.zoomLevel,
          currentPan: st.panOffset,
          nextZoom,
          base1to1Width: st.base1to1Width,
          base1to1Height: st.base1to1Height,
          maxPanX: maxPan.x,
          maxPanY: maxPan.y,
        });
        st.setZoomLevel(nextZoom as ZoomLevel);
        st.setPanOffset(nextPan);
        return;
      }

      if (st.zoomLevel !== "fit") {
        e.preventDefault();
        const maxPan = st.getDevelopMaxPan(st.zoomLevel);
        const nextX = Math.max(-maxPan.x, Math.min(maxPan.x, st.panOffset.x - e.deltaX));
        const nextY = Math.max(-maxPan.y, Math.min(maxPan.y, st.panOffset.y - e.deltaY));
        st.setPanOffset({ x: Math.round(nextX), y: Math.round(nextY) });
      }
    };

    vpEl.addEventListener("wheel", onWheel, { passive: false });
    return () => vpEl.removeEventListener("wheel", onWheel);
  }, []);

  // Capture-phase multi-touch router: lets 1-finger draw/edit in local tools while
  // 2-finger pinch-zoom & 2-finger pan work seamlessly inside Crop/Mask/Spot/WB/TAT!
  const handleViewportPointerDownCapture = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.pointerType !== "touch") return;
      activeTouchPointersRef.current.set(e.pointerId, {
        clientX: e.clientX,
        clientY: e.clientY,
        isPrimary: Boolean(e.isPrimary),
      });

      if (!hasLocalCanvasTool) return;

      if (activeTouchPointersRef.current.size >= 2) {
        e.stopPropagation();
        if (!twoFingerToolGestureRef.current) {
          twoFingerToolGestureRef.current = true;
          // Feed stored first finger + current second finger into useTouchPinchPan so pinch starts cleanly
          const entries = Array.from(activeTouchPointersRef.current.entries());
          for (const [pid, pt] of entries) {
            if (pid === e.pointerId) continue;
            touchGestures.onTouchPointerDown({
              ...e,
              pointerId: pid,
              clientX: pt.clientX,
              clientY: pt.clientY,
              isPrimary: pt.isPrimary,
              currentTarget: e.currentTarget,
            } as unknown as React.PointerEvent<HTMLDivElement>);
          }
        }
        touchGestures.onTouchPointerDown(e);
      }
    },
    [hasLocalCanvasTool, touchGestures]
  );

  const handleViewportPointerMoveCapture = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.pointerType !== "touch") return;
      const existing = activeTouchPointersRef.current.get(e.pointerId);
      if (existing) {
        activeTouchPointersRef.current.set(e.pointerId, {
          clientX: e.clientX,
          clientY: e.clientY,
          isPrimary: existing.isPrimary,
        });
      }
      if (hasLocalCanvasTool && twoFingerToolGestureRef.current) {
        e.stopPropagation();
        touchGestures.onTouchPointerMove(e);
      }
    },
    [hasLocalCanvasTool, touchGestures]
  );

  const handleViewportPointerUpOrCancelCapture = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.pointerType !== "touch") return;
      activeTouchPointersRef.current.delete(e.pointerId);
      if (hasLocalCanvasTool && twoFingerToolGestureRef.current) {
        e.stopPropagation();
        touchGestures.onTouchPointerUpOrCancel(e);
        if (activeTouchPointersRef.current.size === 0) {
          twoFingerToolGestureRef.current = false;
        }
      }
    },
    [hasLocalCanvasTool, touchGestures]
  );

  const handleViewportPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const target = e.target as HTMLElement;
      if (
        target.closest(
          ".mobile-stage-nav-btn, .develop-stage-nav-btn, button"
        )
      ) {
        return;
      }

      // Spacebar Temporary Hand Pan: intercepts drags over ANY active tool without exiting it!
      if (spacePanRef.current && e.pointerType !== "touch" && e.button === 0 && selectedPhoto) {
        e.preventDefault();
        e.stopPropagation();
        if (vp.zoomLevel !== "fit") {
          startViewportPanDrag({
            startX: e.clientX, startY: e.clientY, startPanX: vp.panOffset.x, startPanY: vp.panOffset.y,
            sourceWidth: dims.width, sourceHeight: dims.height, dpr, zoomLevel: vp.zoomLevel,
            setIsPanning, setPanOffset, onClickWithoutDrag: () => {},
          });
        }
        return;
      }

      if (
        target.closest(
          ".split-divider, .crop-overlay, .mask-canvas-overlay, .spot-canvas-overlay"
        )
      ) {
        return;
      }
      if (e.pointerType === "touch") {
        if (!hasLocalCanvasTool) {
          touchGestures.onTouchPointerDown(e);
        }
        return;
      }
      if (
        e.button !== 0 || !selectedPhoto || vp.cropMode ||
        vp.wbPickerMode || vp.maskColorPickerActive || vp.tatMode !== "off"
      ) return;
      if (vp.zoomLevel === "fit") {
        if (target === canvasRef.current && !vp.maskMode && !vp.spotMode) {
          const vpRect = viewportRef.current?.getBoundingClientRect();
          const cRect = canvasRef.current?.getBoundingClientRect();
          if (vpRect && cRect && vpRect.width > 0 && cRect.height > 0) {
            const maxPan = getDevelopMaxPan(1);
            const focalPan = computeCursorFocalPan({
              clientX: e.clientX,
              clientY: e.clientY,
              viewportRect: vpRect,
              canvasRect: cRect,
              currentZoom: "fit",
              currentPan: { x: 0, y: 0 },
              nextZoom: 1,
              base1to1Width: touchZoomCss.cssWidth,
              base1to1Height: touchZoomCss.cssHeight,
              maxPanX: maxPan.x,
              maxPanY: maxPan.y,
            });
            vp.setZoomLevel(1);
            setPanOffset(focalPan);
          } else {
            toggleZoomFit100();
          }
        }
        return;
      }
      e.preventDefault();
      startViewportPanDrag({
        startX: e.clientX, startY: e.clientY, startPanX: vp.panOffset.x, startPanY: vp.panOffset.y,
        sourceWidth: dims.width, sourceHeight: dims.height, dpr, zoomLevel: vp.zoomLevel,
        setIsPanning, setPanOffset, onClickWithoutDrag: toggleZoomFit100,
      });
    },
    [
      dims.height, dims.width, dpr, getDevelopMaxPan, hasLocalCanvasTool,
      selectedPhoto, setPanOffset, toggleZoomFit100, touchGestures,
      touchZoomCss.cssHeight, touchZoomCss.cssWidth, vp,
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

  const viewportStyle: React.CSSProperties = {
    ...(lightsOutMode === "normal" ? { backgroundColor: STAGE_SURROUND_HEX[surround] } : undefined),
    ...(spacePanActive ? { cursor: isPanning ? "grabbing" : "grab" } : undefined),
  };

  const canvasStyle: React.CSSProperties = {
    ...(isPhotoPixelsReady ? undefined : { opacity: 0 }),
    ...(effectiveVisualizeSpots
      ? { filter: "url(#dk-visualize-spots-filter) contrast(220%)" }
      : undefined),
  };

  return (
    <div className="develop-stage">
      <div
        className={`develop-canvas-wrap ${showReferenceSplit || showSideBySide ? "is-reference-view" : ""} ${showSideBySide ? "is-side-by-side-ba" : ""}`.trim()}
        data-surround={surround}
      >
        {showReferenceSplit && <ReferencePane referencePhotoId={vp.referencePhotoId} />}
        {showSideBySide && selectedPhoto && (
          <BeforeSideBySidePane
            photo={selectedPhoto}
            zoomLevel={vp.zoomLevel}
            panOffset={vp.panOffset}
            surround={surround}
          />
        )}
        <div
          className={showReferenceSplit || showSideBySide ? "develop-active-pane" : "develop-single-pane"}
          data-testid={showReferenceSplit ? "develop-active-pane" : showSideBySide ? "after-side-by-side-pane" : undefined}
          data-active-photo-id={selectedPhoto?.id ?? ""}
        >
          <DevelopStageHudBadges
            selectedPhoto={selectedPhoto} showReferenceSplit={showReferenceSplit}
            showSideBySide={showSideBySide}
            showBefore={effectiveShowBefore} cropMode={vp.cropMode}
            effectiveSoftProof={effectiveSoftProof} effectiveThresholdMode={effectiveThresholdMode}
            previewError={previewError ?? previewFetchError} onRetryPreview={handleRetryPreview}
          />
          <div
            ref={viewportRef}
            className={`develop-stage-viewport ${viewportCursorClass} ${spacePanActive ? "is-space-pan" : ""}`.trim()}
            data-testid="develop-stage-viewport"
            data-zoom-level={zoomAttr}
            data-pan-x={String(Math.round(vp.panOffset.x))}
            data-pan-y={String(Math.round(vp.panOffset.y))}
            data-surround={surround}
            data-space-pan={spacePanActive ? "true" : "false"}
            data-pinch-enabled={selectedPhoto ? "true" : "false"}
            data-hold-before={holdBeforePreview ? "true" : "false"}
            data-prefetch-ready={prefetchCount > 0 ? "true" : "false"}
            data-prefetch-count={String(prefetchCount)}
            style={viewportStyle}
            onPointerDownCapture={handleViewportPointerDownCapture}
            onPointerMoveCapture={handleViewportPointerMoveCapture}
            onPointerUpCapture={handleViewportPointerUpOrCancelCapture}
            onPointerCancelCapture={handleViewportPointerUpOrCancelCapture}
            onPointerDown={handleViewportPointerDown}
            onPointerMove={(e) => {
              if (!hasLocalCanvasTool) touchGestures.onTouchPointerMove(e);
            }}
            onPointerUp={(e) => {
              if (!hasLocalCanvasTool) touchGestures.onTouchPointerUpOrCancel(e);
            }}
            onPointerCancel={(e) => {
              if (!hasLocalCanvasTool) touchGestures.onTouchPointerUpOrCancel(e);
            }}
            onLostPointerCapture={(e) => {
              if (!hasLocalCanvasTool) touchGestures.onTouchPointerUpOrCancel(e);
            }}
            onContextMenu={(e) => {
              if (isMobile || window.matchMedia?.("(pointer: coarse)").matches) {
                e.preventDefault();
                return;
              }
              if (selectedPhoto) {
                e.preventDefault();
                setSurroundMenuPos({ x: e.clientX, y: e.clientY });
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
                data-before-after={showSideBySide ? "side-by-side" : vp.beforeAfterMode}
                data-split-orientation={vp.splitOrientation}
                data-clipping={showClipping ? "true" : "false"}
                data-clipping-threshold={effectiveThresholdMode}
                data-soft-proof={effectiveSoftProof ? "true" : "false"}
                data-crop-mode={vp.cropMode ? "true" : "false"}
                data-spot-mode={vp.spotMode ? "true" : "false"}
                data-visualize-spots={effectiveVisualizeSpots ? "true" : "false"}
                data-wb-picker={vp.wbPickerMode ? "true" : "false"}
                data-tat-mode={vp.tatMode}
                data-mask-color-picker={vp.maskColorPickerActive ? "true" : "false"}
                data-mask-overlay={effectiveMaskOverlay ? "true" : "false"}
                data-mask-overlay-mode={maskOverlayMode}
                data-mask-overlay-auto={isAutoMaskOverlay ? "true" : "false"}
                data-active-mask-id={activeMask?.id ?? ""}
                data-rotation={String(effectiveEdits?.rotation ?? 0)}
                style={Object.keys(canvasStyle).length > 0 ? canvasStyle : undefined}
                className={`stage-canvas develop-canvas ${vp.maskColorPickerActive ? "is-mask-color-picker" : ""} ${vp.tatMode !== "off" ? "is-tat-active" : ""}`.trim()}
                onPointerDown={handleCanvasPointerDown}
                onPointerEnter={handleCanvasPointerEnter}
                onPointerMove={handleCanvasPointerMove}
                onPointerLeave={handleCanvasPointerLeave}
                onClick={handleCanvasClick}
              />
              {hasNativeRegionZoom && selectedPhoto && effectiveEdits && (
                <NativeZoomTileOverlay
                  photoId={selectedPhoto.id}
                  fullWidth={sourceDims.width}
                  fullHeight={sourceDims.height}
                  edits={effectiveEdits}
                  backend={backend}
                  zoom={developOverlayZoom}
                  pan={vp.panOffset}
                  viewportBox={developViewportBox}
                  frameBox={developFrameBox}
                  positioningMode="frame"
                  disabled={vp.cropMode || !isPhotoPixelsReady}
                  isInteracting={isPanning}
                  showBefore={effectiveShowBefore}
                  splitPosition={isSplit ? vp.splitPosition : -1}
                  splitOrientation={vp.splitOrientation}
                  showShadowClipping={vp.showShadowClipping}
                  showHighlightClipping={vp.showHighlightClipping}
                  clippingThresholdMode={effectiveThresholdMode}
                  showMaskOverlay={effectiveMaskOverlay && maskOverlayMode === "ruby"}
                  activeMaskId={activeMask?.id ?? null}
                  softProofMode={effectiveSoftProof}
                  visualizeSpotsFilter={effectiveVisualizeSpots}
                  onActiveChange={setNativeRegionReady}
                  testId="develop-native-zoom-overlay"
                />
              )}
              <div
                style={
                  spacePanActive
                    ? { pointerEvents: "none", position: "absolute", inset: 0 }
                    : { display: "contents" }
                }
              >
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

      {surroundMenuPos && (
        <div
          data-testid="surround-context-menu"
          role="menu"
          aria-label="Canvas Surround Color"
          style={{
            ...SURROUND_MENU_STYLE,
            left: `${Math.min(window.innerWidth - 170, Math.max(8, surroundMenuPos.x))}px`,
            top: `${Math.min(window.innerHeight - 190, Math.max(8, surroundMenuPos.y))}px`,
          }}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <div style={{ fontSize: "10px", fontWeight: 600, color: "#9ca3af", padding: "3px 7px", textTransform: "uppercase", letterSpacing: "0.05em" }}>
            Canvas Surround
          </div>
          {STAGE_SURROUND_ORDER.map((item: StageSurround) => {
            const active = surround === item;
            return (
              <button
                key={item}
                type="button"
                role="menuitemradio"
                aria-checked={active}
                data-testid={`surround-option-${item}`}
                onClick={() => {
                  setStageSurround(item);
                  setSurroundMenuPos(null);
                }}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: "8px",
                  width: "100%",
                  padding: "5px 8px",
                  border: "none",
                  borderRadius: "5px",
                  background: active ? "rgba(76, 139, 245, 0.22)" : "transparent",
                  color: active ? "#bfdbfe" : "#e5e7eb",
                  fontSize: "11.5px",
                  fontWeight: active ? 600 : 500,
                  cursor: "pointer",
                  textAlign: "left",
                }}
              >
                <span
                  aria-hidden="true"
                  style={{
                    width: "12px",
                    height: "12px",
                    borderRadius: "3px",
                    backgroundColor: STAGE_SURROUND_HEX[item],
                    border: "1px solid rgba(255, 255, 255, 0.35)",
                  }}
                />
                <span>{STAGE_SURROUND_LABELS[item]}</span>
              </button>
            );
          })}
        </div>
      )}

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
