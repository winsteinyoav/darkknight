import React, { useEffect, useMemo, useRef, useState } from "react";
import { Lock } from "lucide-react";
import {
  DevelopRenderer,
  loadCachedPreviewImage,
} from "../engine/webglRenderer";
import { usePhotoPreview } from "../services/mediaCache";
import { useCatalog, useMediaCache } from "../store/useDarkKnightStore";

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
    const previewDataUrl = preview?.dataUrl;

    const refCanvasRef = useRef<HTMLCanvasElement | null>(null);
    const refRendererRef = useRef<DevelopRenderer | null>(null);
    const loadedIdRef = useRef<string | null>(null);
    const loadedUrlRef = useRef<string | null>(null);
    const [refReady, setRefReady] = useState(false);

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
      if (!photo || !previewDataUrl || !refRendererRef.current) return;
      if (
        loadedIdRef.current === photo.id &&
        loadedUrlRef.current === previewDataUrl
      ) {
        return;
      }

      let cancelled = false;
      setRefReady(false);
      loadCachedPreviewImage(previewDataUrl)
        .then(({ img }) => {
          if (cancelled || !refRendererRef.current) return;
          refRendererRef.current.setImage(img, 1200, null);
          loadedIdRef.current = photo.id;
          loadedUrlRef.current = previewDataUrl;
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
          if (!cancelled) setRefReady(false);
        });

      return () => {
        cancelled = true;
      };
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [photo?.id, previewDataUrl]);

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
        <div className="reference-canvas-stage">
          <canvas
            ref={refCanvasRef}
            data-testid="reference-canvas"
            data-photo-id={photo?.id ?? ""}
            className="stage-canvas reference-canvas"
          />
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
