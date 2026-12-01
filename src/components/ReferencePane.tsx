import React, { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, Lock, RotateCcw } from "lucide-react";
import {
  DevelopRenderer,
  loadCachedPreviewImage,
} from "../engine/webglRenderer";
import { usePhotoPreview, usePhotoPreviewError } from "../services/mediaCache";
import { useCatalog, useMediaCache } from "../store/useDarkKnightStore";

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

export interface ReferencePaneProps {
  referencePhotoId: string | null;
}

export const ReferencePane: React.FC<ReferencePaneProps> = React.memo(
  ({ referencePhotoId }) => {
    const { allPhotos, photos, ensurePreview } = useCatalog();
    const cache = useMediaCache();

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

    return (
      <div
        className="develop-reference-pane"
        data-testid="develop-reference-pane"
        data-reference-photo-id={photo?.id ?? ""}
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
        </div>
        <div className="reference-canvas-stage" style={{ position: "relative" }}>
          <canvas
            ref={refCanvasRef}
            data-testid="reference-canvas"
            data-photo-id={photo?.id ?? ""}
            className="stage-canvas reference-canvas"
          />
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
                  cache.clearPreviewError(photo.id);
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
