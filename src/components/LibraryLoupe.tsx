import React, { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  ChevronLeft,
  ChevronRight,
  Flag as FlagIcon,
  RotateCcw,
  Sliders,
  Star,
  X as XIcon,
} from "lucide-react";
import { COLOR_LABELS, ColorLabel } from "../types/darkknight";
import {
  DevelopRenderer,
  loadCachedPreviewImage,
} from "../engine/webglRenderer";
import {
  computeFullResUploadMaxDim,
  computeHiDpiUploadMaxDim,
  getEffectiveDpr,
  scheduleCancellableIdle,
} from "../engine/hidpi";
import { usePhotoPreview, usePhotoPreviewError } from "../services/mediaCache";
import {
  useCatalog,
  useMediaCache,
  useUi,
} from "../store/useDarkKnightStore";
import { useStoreInternals } from "../store/UiContext";
import { useFullResZoomUrl } from "./useFullResZoomUrl";
import {
  MAX_STAGE_ZOOM,
  MIN_STAGE_ZOOM,
  computeStageMaxPan,
  computeZoomTransformStyle,
  useZoomPanViewport,
} from "./useZoomPanViewport";
import { useViewportMode } from "../hooks/useViewportMode";
import { useTouchPinchPan } from "./useTouchPinchPan";

export const LibraryLoupe: React.FC = () => {
  const {
    photos,
    selectedPhoto,
    ensurePreview,
    selectRelativePhoto,
    setFlag,
    setRating,
    setColorLabel,
  } = useCatalog();
  const { setActiveModule, setLibraryView } = useUi();
  const { backend } = useStoreInternals();
  const { isMobile } = useViewportMode();
  const cache = useMediaCache();
  const preview = usePhotoPreview(selectedPhoto?.id, cache);
  const previewFetchError = usePhotoPreviewError(selectedPhoto?.id, cache);
  const dpr = getEffectiveDpr();

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const rendererRef = useRef<DevelopRenderer | null>(null);
  const loadedPhotoIdRef = useRef<string | null>(null);
  const loadedDataUrlRef = useRef<string | null>(null);
  const loadedUploadMaxDimRef = useRef<number>(0);

  const [previewError, setPreviewError] = useState<string | null>(null);
  const [retryCounter, setRetryCounter] = useState(0);
  const [loupeReady, setLoupeReady] = useState(false);
  const [isTouchInteracting, setIsTouchInteracting] = useState(false);
  const lastTouchTsRef = useRef<number>(0);
  const { zoom, pan, isDragging, setZoom, setPan, setZoomAndPan, toggleFit100, createHandlers } =
    useZoomPanViewport("fit");
  const { fullResUrl } = useFullResZoomUrl({
    photoId: selectedPhoto?.id ?? null,
    isZoomed: zoom !== "fit",
    backend,
  });
  const zoomHandlers = createHandlers();
  const maxPan = computeStageMaxPan(zoom);
  const touchGestures = useTouchPinchPan({
    enabled: Boolean(selectedPhoto),
    isZoomed: zoom !== "fit",
    zoomLevel: zoom,
    panOffset: pan,
    maxPanX: maxPan.x,
    maxPanY: maxPan.y,
    getMaxPanForZoom: (z) => computeStageMaxPan(z),
    minZoom: MIN_STAGE_ZOOM,
    maxZoom: MAX_STAGE_ZOOM,
    fitBaseZoom: 0.5,
    setZoomLevel: setZoom,
    setPanOffset: setPan,
    setZoomAndPan,
    toggleZoomFit100: toggleFit100,
    onInteractingChange: setIsTouchInteracting,
    onSwipeNavigate: photos.length > 1 ? selectRelativePhoto : undefined,
  });

  useEffect(() => {
    setPreviewError(null);
    setLoupeReady(false);
  }, [selectedPhoto?.id]);

  useEffect(() => {
    if (selectedPhoto) {
      ensurePreview(selectedPhoto.id);
    }
  }, [ensurePreview, selectedPhoto]);

  const hasSelectedPhoto = Boolean(selectedPhoto);

  // Initialize renderer whenever the Loupe canvas mounts
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const renderer = new DevelopRenderer(canvas);
    rendererRef.current = renderer;
    return () => {
      renderer.dispose();
      rendererRef.current = null;
      loadedPhotoIdRef.current = null;
      loadedDataUrlRef.current = null;
    };
  }, [hasSelectedPhoto]);

  // Upload preview via LRU-cached decode with full error boundary handling (auto-upgrades on zoom)
  useEffect(() => {
    if (!selectedPhoto || !preview || !rendererRef.current) return;
    const isZoomed = zoom !== "fit";
    const previewUrl = (isZoomed && fullResUrl?.trim()) || preview.dataUrl?.trim() || "";
    if (!previewUrl) {
      loadedPhotoIdRef.current = null;
      loadedDataUrlRef.current = null;
      loadedUploadMaxDimRef.current = 0;
      setLoupeReady(false);
      setPreviewError("Source File Offline / Missing");
      return;
    }
    let cancelled = false;
    const uploadMaxDim = isZoomed ? computeFullResUploadMaxDim() : computeHiDpiUploadMaxDim(dpr);

    const renderPhoto = async () => {
      const renderer = rendererRef.current;
      if (!renderer) return;
      try {
        const needsUpload =
          loadedPhotoIdRef.current !== selectedPhoto.id ||
          loadedDataUrlRef.current !== previewUrl ||
          loadedUploadMaxDimRef.current !== uploadMaxDim ||
          retryCounter > 0;
        if (needsUpload) {
          setPreviewError(null);
          const { img, sourceHistogram } = await loadCachedPreviewImage(
            previewUrl
          );
          if (cancelled || !rendererRef.current) return;
          renderer.setImage(img, uploadMaxDim, sourceHistogram);
          loadedPhotoIdRef.current = selectedPhoto.id;
          loadedDataUrlRef.current = previewUrl;
          loadedUploadMaxDimRef.current = uploadMaxDim;
        }
        renderer.render(selectedPhoto.edits, false);
        setLoupeReady(true);
      } catch (err) {
        if (cancelled) return;
        console.error("Failed to decode loupe preview:", err);
        loadedPhotoIdRef.current = null;
        loadedDataUrlRef.current = null;
        loadedUploadMaxDimRef.current = 0;
        setLoupeReady(false);
        setPreviewError("Source File Offline / Missing");
      }
    };

    void renderPhoto();
    return () => {
      cancelled = true;
    };
  }, [selectedPhoto, preview, fullResUrl, zoom, retryCounter, dpr]);

  // Keep HiDPI backing store crisp on layout resize (guarded for jsdom)
  useEffect(() => {
    if (dpr <= 1 || !loupeReady) return;
    const canvas = canvasRef.current;
    if (!canvas || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      rendererRef.current?.syncHiDpiBackingSize();
    });
    observer.observe(canvas);
    return () => observer.disconnect();
  }, [dpr, loupeReady]);

  // Cancellable +/-1 adjacent-photo idle prefetch (respects 8-slot MediaCache LRU)
  useEffect(() => {
    if (!loupeReady || !selectedPhoto) return;
    const idx = photos.findIndex((p) => p.id === selectedPhoto.id);
    if (idx < 0) return;

    const neighborIds: string[] = [];
    if (idx + 1 < photos.length) neighborIds.push(photos[idx + 1].id);
    if (idx - 1 >= 0) neighborIds.push(photos[idx - 1].id);
    if (neighborIds.length === 0) return;

    let cancelled = false;
    const unsubscribers: Array<() => void> = [];

    const warmDecoded = (dataUrl: string) => {
      void loadCachedPreviewImage(dataUrl).catch(() => {
        /* ignore background prefetch decode errors */
      });
    };

    const cancelIdle = scheduleCancellableIdle(() => {
      if (cancelled) return;
      for (const neighborId of neighborIds) {
        const cachedUrl = cache.getPreview(neighborId)?.dataUrl?.trim();
        if (cachedUrl) {
          warmDecoded(cachedUrl);
          continue;
        }
        let unsub: (() => void) | null = null;
        unsub = cache.subscribePreview(neighborId, () => {
          if (cancelled) return;
          const arrivedUrl = cache.getPreview(neighborId)?.dataUrl?.trim();
          if (arrivedUrl) {
            unsub?.();
            unsub = null;
            warmDecoded(arrivedUrl);
          }
        });
        unsubscribers.push(() => {
          unsub?.();
          unsub = null;
        });
        ensurePreview(neighborId);
      }
    }, 80);

    return () => {
      cancelled = true;
      cancelIdle();
      for (const fn of unsubscribers) fn();
    };
  }, [loupeReady, selectedPhoto?.id, photos, cache, ensurePreview]);

  if (!selectedPhoto) {
    return (
      <div className="loupe-stage workspace-empty" data-testid="library-loupe">
        <p className="empty-subtitle">Select a photo to inspect in Loupe View</p>
      </div>
    );
  }

  const currentIdx = photos.findIndex((p) => p.id === selectedPhoto.id);
  const activePreviewError = previewError ?? previewFetchError;

  return (
    <div className="loupe-stage" data-testid="library-loupe">
      <div
        className="loupe-canvas-wrap"
        style={{ position: "relative", overflow: "hidden" }}
        data-zoom={String(zoom)}
        data-pan-x={String(pan.x)}
        data-pan-y={String(pan.y)}
        onPointerDown={(e) => {
          if ((e.target as HTMLElement)?.closest("button")) return;
          if (e.pointerType === "touch") {
            lastTouchTsRef.current = performance.now();
            touchGestures.onTouchPointerDown(e);
            return;
          }
          zoomHandlers.onPointerDown(e);
        }}
        onPointerMove={(e) => {
          if (e.pointerType === "touch") {
            touchGestures.onTouchPointerMove(e);
            return;
          }
          zoomHandlers.onPointerMove(e);
        }}
        onPointerUp={(e) => {
          if (e.pointerType === "touch") {
            lastTouchTsRef.current = performance.now();
            touchGestures.onTouchPointerUpOrCancel(e);
            return;
          }
          zoomHandlers.onPointerUp(e);
        }}
        onPointerCancel={(e) => {
          if (e.pointerType === "touch") {
            lastTouchTsRef.current = performance.now();
            touchGestures.onTouchPointerUpOrCancel(e);
            return;
          }
          zoomHandlers.onPointerCancel(e);
        }}
        onLostPointerCapture={(e) => {
          if (e.pointerType === "touch") {
            touchGestures.onTouchPointerUpOrCancel(e);
          }
        }}
        onClick={(e) => {
          if (isMobile || performance.now() - lastTouchTsRef.current < 500) return;
          zoomHandlers.onClick(e);
        }}
        onWheel={zoomHandlers.onWheel}
      >
        {isMobile && (
          <div className="mobile-loupe-topbar" data-testid="mobile-loupe-topbar">
            <button
              type="button"
              className="mobile-loupe-pill-btn"
              data-testid="btn-mobile-loupe-back-grid"
              onClick={() => setLibraryView("grid")}
            >
              <ChevronLeft size={14} />
              <span>Grid</span>
            </button>
            <span className="mobile-loupe-counter tabular-nums">
              {currentIdx >= 0 ? `${currentIdx + 1} / ${photos.length}` : ""}
            </span>
            <button
              type="button"
              className="mobile-loupe-pill-btn tabular-nums"
              data-testid="btn-mobile-loupe-zoom"
              onClick={toggleFit100}
            >
              {zoom === "fit" ? "Fit" : `${Math.round(zoom * 100)}%`}
            </button>
          </div>
        )}
        <button
          type="button"
          className="stage-nav-arrow stage-nav-left"
          disabled={currentIdx <= 0}
          onClick={() => selectRelativePhoto(-1)}
          aria-label="Previous photo"
        >
          <ChevronLeft size={20} />
        </button>

        <canvas
          ref={canvasRef}
          className="stage-canvas"
          data-dpr={String(dpr)}
          style={computeZoomTransformStyle(zoom, pan, isDragging || isTouchInteracting)}
          aria-label={selectedPhoto.fileName}
        />

        {activePreviewError && (
          <div
            data-testid="loupe-error-overlay"
            role="alert"
            style={{
              position: "absolute",
              inset: 0,
              zIndex: 20,
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              justifyContent: "center",
              gap: "10px",
              backgroundColor: "rgba(20, 20, 20, 0.92)",
              color: "#e5e5e5",
              padding: "20px",
            }}
          >
            <AlertTriangle size={22} color="#f59e0b" />
            <div style={{ fontSize: "13px", fontWeight: 600 }}>
              {activePreviewError}
            </div>
            <div style={{ fontSize: "12px", color: "#9ca3af" }}>
              {selectedPhoto.fileName} could not be decoded.
            </div>
            <button
              type="button"
              data-testid="btn-loupe-retry-preview"
              className="dk-btn dk-btn-sm dk-btn-secondary"
              onClick={() => {
                loadedPhotoIdRef.current = null;
                loadedDataUrlRef.current = null;
                setPreviewError(null);
                cache.evictPreview(selectedPhoto.id);
                setRetryCounter((c) => c + 1);
                ensurePreview(selectedPhoto.id);
              }}
            >
              <RotateCcw size={13} />
              <span>Retry Preview</span>
            </button>
          </div>
        )}

        <button
          type="button"
          className="stage-nav-arrow stage-nav-right"
          disabled={currentIdx === -1 || currentIdx >= photos.length - 1}
          onClick={() => selectRelativePhoto(1)}
          aria-label="Next photo"
        >
          <ChevronRight size={20} />
        </button>
      </div>

      <div className="stage-bottom-toolbar">
        <div className="toolbar-group">
          <button
            type="button"
            className={`toolbar-icon-btn ${selectedPhoto.flag === "pick" ? "is-active" : ""}`}
            onClick={() =>
              void setFlag(selectedPhoto.flag === "pick" ? "none" : "pick")
            }
            title="Pick (P)"
          >
            <FlagIcon size={13} />
          </button>
          <button
            type="button"
            className={`toolbar-icon-btn ${selectedPhoto.flag === "reject" ? "is-active" : ""}`}
            onClick={() =>
              void setFlag(selectedPhoto.flag === "reject" ? "none" : "reject")
            }
            title="Reject (X)"
          >
            <XIcon size={13} />
          </button>
        </div>

        <div className="toolbar-divider" />

        <div className="toolbar-group">
          {[1, 2, 3, 4, 5].map((star) => (
            <button
              key={star}
              type="button"
              className={`toolbar-star-btn ${selectedPhoto.rating >= star ? "is-filled" : ""}`}
              onClick={() =>
                void setRating(selectedPhoto.rating === star ? 0 : star)
              }
              title={`Set rating ${star}`}
            >
              <Star
                size={13}
                fill={selectedPhoto.rating >= star ? "currentColor" : "none"}
              />
            </button>
          ))}
        </div>

        <div className="toolbar-divider" />

        <div className="toolbar-group">
          {COLOR_LABELS.map((c) => (
            <button
              key={c.key}
              type="button"
              className={`color-swatch-btn ${selectedPhoto.colorLabel === c.key ? "is-active" : ""}`}
              onClick={() =>
                void setColorLabel(
                  (selectedPhoto.colorLabel === c.key
                    ? "none"
                    : c.key) as ColorLabel
                )
              }
              title={`Color ${c.label}`}
            >
              <span
                className="color-swatch-dot"
                style={{ backgroundColor: c.hex }}
              />
            </button>
          ))}
        </div>

        <div className="toolbar-spacer" />

        <div className="toolbar-group">
          <button
            type="button"
            data-testid="btn-loupe-zoom-fit"
            className={`dk-btn dk-btn-ghost dk-btn-sm ${zoom === "fit" ? "is-active" : ""}`}
            onClick={() => setZoom("fit")}
            title="Fit photo in view"
          >
            Fit
          </button>
          <button
            type="button"
            data-testid="btn-loupe-zoom-100"
            className={`dk-btn dk-btn-ghost dk-btn-sm ${zoom === 1 ? "is-active" : ""}`}
            onClick={() => setZoom(1)}
            title="Zoom 1:1 (click photo to toggle)"
          >
            1:1
          </button>
          <button
            type="button"
            data-testid="btn-loupe-zoom-200"
            className={`dk-btn dk-btn-ghost dk-btn-sm ${zoom === 2 ? "is-active" : ""}`}
            onClick={() => setZoom(2)}
            title="Zoom 2:1 close-up"
          >
            2:1
          </button>
          <button
            type="button"
            data-testid="btn-loupe-zoom-400"
            className={`dk-btn dk-btn-ghost dk-btn-sm ${zoom === 4 ? "is-active" : ""}`}
            onClick={() => setZoom(4)}
            title="Zoom 4:1 micro-detail"
          >
            4:1
          </button>
          <button
            type="button"
            data-testid="btn-loupe-zoom-800"
            className={`dk-btn dk-btn-ghost dk-btn-sm ${zoom === 8 ? "is-active" : ""}`}
            onClick={() => setZoom(8)}
            title="Zoom 8:1 extreme detail"
          >
            8:1
          </button>
        </div>

        <span className="stage-counter tabular-nums">
          {currentIdx >= 0 ? `${currentIdx + 1} of ${photos.length}` : "—"}
        </span>

        <button
          type="button"
          className="dk-btn dk-btn-primary dk-btn-sm"
          onClick={() => setActiveModule("develop")}
        >
          <Sliders size={13} />
          <span>Edit in Develop</span>
        </button>
      </div>
    </div>
  );
};
