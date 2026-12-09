import React, { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, ArrowLeftRight, Lock, RotateCcw, X } from "lucide-react";
import { getOutputDimensions } from "../engine/colorPipeline";
import { computeTrue1to1CssSize, getEffectiveDpr } from "../engine/hidpi";
import {
  DevelopRenderer,
  loadCachedPreviewImage,
} from "../engine/webglRenderer";
import { usePhotoPreview, usePhotoPreviewError } from "../services/mediaCache";
import { useCatalog, useMediaCache, useViewport } from "../store/useDarkKnightStore";

const REFERENCE_ERROR_OVERLAY_STYLE: React.CSSProperties = {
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
};

const REF_HEADER_ACTIONS_STYLE: React.CSSProperties = {
  marginLeft: "auto",
  display: "inline-flex",
  alignItems: "center",
  gap: "4px",
  flexShrink: 0,
};

const REF_ACTION_BTN_STYLE: React.CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: "3px",
  height: "20px",
  padding: "0 6px",
  borderRadius: "4px",
  border: "1px solid rgba(255, 255, 255, 0.12)",
  background: "rgba(255, 255, 255, 0.06)",
  color: "#d4d4d8",
  fontSize: "10px",
  fontWeight: 600,
  cursor: "pointer",
};

export interface ReferencePaneProps {
  referencePhotoId: string | null;
}

export const ReferencePane: React.FC<ReferencePaneProps> = React.memo(
  ({ referencePhotoId }) => {
    const { allPhotos, photos, selectedPhotoId, selectPhoto, ensurePreview } = useCatalog();
    const vp = useViewport();
    const cache = useMediaCache();
    const dpr = getEffectiveDpr();

    const photo = useMemo(() => {
      if (!referencePhotoId) return null;
      return (
        allPhotos.find((p) => p.id === referencePhotoId) ??
        photos.find((p) => p.id === referencePhotoId) ??
        null
      );
    }, [allPhotos, photos, referencePhotoId]);

    const preview = usePhotoPreview(photo?.id, cache);
    const previewFetchError = usePhotoPreviewError(photo?.id, cache);
    const previewDataUrl = preview?.dataUrl;

    const refCanvasRef = useRef<HTMLCanvasElement | null>(null);
    const refRendererRef = useRef<DevelopRenderer | null>(null);
    const loadedIdRef = useRef<string | null>(null);
    const loadedUrlRef = useRef<string | null>(null);
    const [refReady, setRefReady] = useState(false);
    const [decodeError, setDecodeError] = useState<string | null>(null);
    const [retryCounter, setRetryCounter] = useState(0);
    const [srcDims, setSrcDims] = useState({ width: 1200, height: 800 });

    useEffect(() => {
      setDecodeError(null);
    }, [photo?.id, previewDataUrl]);

    useEffect(() => {
      if (photo) {
        ensurePreview(photo.id);
      }
    }, [ensurePreview, photo]);

    useEffect(() => {
      const canvas = refCanvasRef.current;
      if (!canvas) return;
      const renderer = new DevelopRenderer(canvas);
      refRendererRef.current = renderer;
      loadedIdRef.current = null;
      loadedUrlRef.current = null;
      setRefReady(false);
      return () => {
        renderer.dispose(true);
        refRendererRef.current = null;
        loadedIdRef.current = null;
        loadedUrlRef.current = null;
      };
    }, []);

    useEffect(() => {
      if (!photo || !preview || !refRendererRef.current) return;
      const trimmedUrl = previewDataUrl?.trim() || "";
      if (!trimmedUrl) {
        loadedIdRef.current = null;
        loadedUrlRef.current = null;
        setRefReady(false);
        setDecodeError("Source File Offline / Missing");
        return;
      }
      if (
        loadedIdRef.current === photo.id &&
        loadedUrlRef.current === trimmedUrl &&
        retryCounter === 0
      ) {
        return;
      }

      let cancelled = false;
      setRefReady(false);
      setDecodeError(null);
      loadCachedPreviewImage(trimmedUrl)
        .then(({ img }) => {
          if (cancelled || !refRendererRef.current) return;
          refRendererRef.current.setImage(img, 1200, null);
          setSrcDims({
            width: refRendererRef.current.imageWidth,
            height: refRendererRef.current.imageHeight,
          });
          loadedIdRef.current = photo.id;
          loadedUrlRef.current = trimmedUrl;
          refRendererRef.current.render(photo.edits, false, -1, {
            applyCrop: true,
            showShadowClipping: false,
            showHighlightClipping: false,
            showMaskOverlay: false,
            activeMaskId: null,
          });
          setRefReady(true);
        })
        .catch(() => {
          if (!cancelled) {
            loadedIdRef.current = null;
            loadedUrlRef.current = null;
            setRefReady(false);
            setDecodeError("Source File Offline / Missing");
          }
        });

      return () => {
        cancelled = true;
      };
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [photo?.id, previewDataUrl, retryCounter]);

    useEffect(() => {
      const renderer = refRendererRef.current;
      if (!renderer || !photo || !refReady) return;
      if (loadedIdRef.current !== photo.id) return;
      renderer.render(photo.edits, false, -1, {
        applyCrop: true,
        showShadowClipping: false,
        showHighlightClipping: false,
        showMaskOverlay: false,
        activeMaskId: null,
      });
    }, [photo, refReady]);

    const activeError = decodeError ?? previewFetchError;
    const isZoomed = vp.zoomLevel !== "fit" && !vp.cropMode;
    const zoomAttr =
      vp.zoomLevel === "fit" ? "fit" : String(Math.round(Number(vp.zoomLevel) * 100));
    const outDims = photo
      ? getOutputDimensions(srcDims.width, srcDims.height, photo.edits, true)
      : srcDims;
    const true1to1 = computeTrue1to1CssSize(outDims.width, outDims.height, dpr);
    const frameStyle: React.CSSProperties = isZoomed
      ? {
          display: "inline-flex",
          width: `${Math.round(true1to1.cssWidth * Number(vp.zoomLevel))}px`,
          height: `${Math.round(true1to1.cssHeight * Number(vp.zoomLevel))}px`,
          transform: `translate(${vp.panOffset.x}px, ${vp.panOffset.y}px)`,
          flexShrink: 0,
        }
      : {
          display: "inline-flex",
          maxWidth: "100%",
          maxHeight: "100%",
        };

    const canSwap = Boolean(photo && selectedPhotoId && selectedPhotoId !== photo.id);

    const handleSwapReference = () => {
      if (!photo || !selectedPhotoId || selectedPhotoId === photo.id) return;
      const prevActiveId = selectedPhotoId;
      const prevRefId = photo.id;
      vp.pinReferencePhoto(prevActiveId);
      selectPhoto(prevRefId);
    };

    const handleUnpinReference = () => {
      if (vp.referenceViewActive) {
        vp.toggleReferenceView();
      }
    };

    return (
      <div
        className="develop-reference-pane"
        data-testid="develop-reference-pane"
        data-reference-photo-id={photo?.id ?? ""}
        data-zoom-level={zoomAttr}
        data-pan-x={String(Math.round(vp.panOffset.x))}
        data-pan-y={String(Math.round(vp.panOffset.y))}
      >
        <div className="reference-pane-header">
          <span className="reference-badge" data-testid="reference-badge">
            <Lock size={10} />
            <span>REFERENCE</span>
          </span>
          {photo && (
            <span
              className="reference-filename truncate"
              data-testid="reference-filename"
            >
              {photo.fileName}
            </span>
          )}
          <div style={REF_HEADER_ACTIONS_STYLE}>
            <button
              type="button"
              data-testid="btn-reference-swap"
              style={REF_ACTION_BTN_STYLE}
              disabled={!canSwap}
              onClick={handleSwapReference}
              title="Swap Reference photo with Active Develop photo"
              aria-label="Swap Reference and Active photo"
            >
              <ArrowLeftRight size={11} />
              <span>Swap</span>
            </button>
            <button
              type="button"
              data-testid="btn-reference-unpin"
              style={REF_ACTION_BTN_STYLE}
              onClick={handleUnpinReference}
              title="Unpin and exit Reference View (Shift+R)"
              aria-label="Unpin Reference photo"
            >
              <X size={11} />
              <span>Unpin</span>
            </button>
          </div>
        </div>
        <div
          className="reference-canvas-stage"
          style={{
            position: "relative",
            overflow: "hidden",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <div className="reference-canvas-frame" data-testid="reference-canvas-frame" style={frameStyle}>
            <canvas
              ref={refCanvasRef}
              data-testid="reference-canvas"
              data-photo-id={photo?.id ?? ""}
              className="stage-canvas reference-canvas"
              style={isZoomed ? { width: "100%", height: "100%" } : undefined}
            />
          </div>
          {photo && activeError && (
            <div
              data-testid="reference-error-overlay"
              role="alert"
              style={REFERENCE_ERROR_OVERLAY_STYLE}
            >
              <AlertTriangle size={22} color="#f59e0b" />
              <div style={{ fontSize: "13px", fontWeight: 600 }}>
                {activeError}
              </div>
              <div style={{ fontSize: "12px", color: "#9ca3af" }}>
                {photo.fileName} could not be decoded.
              </div>
              <button
                type="button"
                data-testid="btn-reference-retry-preview"
                className="dk-btn dk-btn-sm dk-btn-secondary"
                onClick={() => {
                  loadedIdRef.current = null;
                  loadedUrlRef.current = null;
                  setDecodeError(null);
                  setRefReady(false);
                  cache.evictPreview(photo.id);
                  setRetryCounter((c) => c + 1);
                  ensurePreview(photo.id);
                }}
              >
                <RotateCcw size={13} />
                <span>Retry Preview</span>
              </button>
            </div>
          )}
          {!photo && (
            <div className="workspace-empty">
              <p className="empty-subtitle">
                Pin any photo from the Filmstrip as Reference.
              </p>
            </div>
          )}
        </div>
      </div>
    );
  }
);

ReferencePane.displayName = "ReferencePane";
