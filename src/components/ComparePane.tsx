import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Flag as FlagIcon,
  RotateCcw,
  Star,
  X as XIcon,
} from "lucide-react";
import { PhotoRecord, hasEdits, isRawFormat } from "../types/darkknight";
import { DevelopRenderer, loadImageFromDataUrl } from "../engine/webglRenderer";
import { usePhotoPreview, usePhotoPreviewError } from "../services/mediaCache";
import { useCatalog, useMediaCache } from "../store/useDarkKnightStore";
import {
  PanOffset,
  StageZoomLevel,
  clampPanOffset,
  computeZoomTransformStyle,
} from "./useZoomPanViewport";

export interface ComparePaneProps {
  photo: PhotoRecord | null;
  role: "select" | "candidate";
  testId: string;
  emptyMessage: string;
  zoom: StageZoomLevel;
  pan: PanOffset;
  isDragging: boolean;
  onPanePan: (nextPan: PanOffset) => void;
  onToggleZoom: () => void;
  onWheelZoom: (dir: 1 | -1) => void;
}

function formatExifSummary(photo: PhotoRecord): string {
  const parts: string[] = [];
  if (photo.exif.focalLength != null) parts.push(`${photo.exif.focalLength}mm`);
  if (photo.exif.aperture != null) parts.push(`f/${photo.exif.aperture}`);
  if (photo.exif.shutterSpeed) parts.push(`${photo.exif.shutterSpeed}s`);
  if (photo.exif.iso != null) parts.push(`ISO ${photo.exif.iso}`);
  if (parts.length === 0) {
    return `${photo.width} × ${photo.height} px`;
  }
  return parts.join(" · ");
}

const COMPARE_ERROR_OVERLAY_STYLE: React.CSSProperties = {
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

export const ComparePane: React.FC<ComparePaneProps> = ({
  photo,
  role,
  testId,
  emptyMessage,
  zoom,
  pan,
  isDragging,
  onPanePan,
  onToggleZoom,
  onWheelZoom,
}) => {
  const cache = useMediaCache();
  const { ensurePreview, setFlag, setRating } = useCatalog();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const rendererRef = useRef<DevelopRenderer | null>(null);
  const loadedPhotoIdRef = useRef<string | null>(null);
  const loadedDataUrlRef = useRef<string | null>(null);
  const dragStartRef = useRef<{
    id: number;
    x: number;
    y: number;
    bx: number;
    by: number;
    moved: boolean;
  } | null>(null);
  const [localDragging, setLocalDragging] = useState(false);
  const [decodeError, setDecodeError] = useState<string | null>(null);
  const [retryCounter, setRetryCounter] = useState(0);

  const preview = usePhotoPreview(photo?.id, cache);
  const previewFetchError = usePhotoPreviewError(photo?.id, cache);

  const clearCanvasPixels = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    try {
      const ctx2d = canvas.getContext("2d");
      if (ctx2d) {
        ctx2d.clearRect(0, 0, canvas.width, canvas.height);
        return;
      }
      const gl = canvas.getContext("webgl2");
      if (gl) {
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
      }
    } catch {
      // Ignore context readback/clear restrictions in headless environments
    }
  }, []);

  useEffect(() => {
    setDecodeError(null);
    if (loadedPhotoIdRef.current !== (photo?.id ?? null)) {
      loadedPhotoIdRef.current = null;
      loadedDataUrlRef.current = null;
      clearCanvasPixels();
    }
  }, [photo?.id, preview?.dataUrl, clearCanvasPixels]);

  useEffect(() => {
    if (previewFetchError) {
      loadedPhotoIdRef.current = null;
      loadedDataUrlRef.current = null;
      clearCanvasPixels();
    }
  }, [previewFetchError, clearCanvasPixels]);

  useEffect(() => {
    if (photo) {
      ensurePreview(photo.id);
    }
  }, [ensurePreview, photo]);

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
  }, [Boolean(photo)]);

  useEffect(() => {
    if (!photo || !preview || !rendererRef.current) return;
    const previewUrl = preview.dataUrl?.trim() || "";
    if (!previewUrl) {
      loadedPhotoIdRef.current = null;
      loadedDataUrlRef.current = null;
      clearCanvasPixels();
      setDecodeError("Source File Offline / Missing");
      return;
    }
    let cancelled = false;

    const renderFrame = async () => {
      const renderer = rendererRef.current;
      if (!renderer) return;
      const needsUpload =
        loadedPhotoIdRef.current !== photo.id ||
        loadedDataUrlRef.current !== previewUrl ||
        retryCounter > 0;
      if (needsUpload) {
        try {
          setDecodeError(null);
          const img = await loadImageFromDataUrl(previewUrl);
          if (cancelled || !rendererRef.current) return;
          renderer.setImage(img, 1400);
          loadedPhotoIdRef.current = photo.id;
          loadedDataUrlRef.current = previewUrl;
        } catch {
          if (cancelled) return;
          loadedPhotoIdRef.current = null;
          loadedDataUrlRef.current = null;
          clearCanvasPixels();
          setDecodeError("Source File Offline / Missing");
          return;
        }
      }
      renderer.render(photo.edits, false);
    };

    void renderFrame();
    return () => {
      cancelled = true;
    };
  }, [photo, preview, retryCounter, clearCanvasPixels]);

  const edited = photo ? hasEdits(photo.edits) : false;
  const activeError = decodeError ?? previewFetchError;

  return (
    <section
      className={`compare-pane compare-pane-${role} ${
        photo?.flag === "reject" ? "is-rejected" : ""
      }`}
      data-testid={testId}
      data-photo-id={photo?.id ?? ""}
      data-flag={photo?.flag ?? "none"}
      data-rating={String(photo?.rating ?? 0)}
    >
      <div className="compare-pane-header">
        <div className="compare-pane-title-group">
          <span className={`compare-role-badge badge-${role}`}>
            {role === "select" ? "SELECT" : "CANDIDATE"}
          </span>
          {photo ? (
            <>
              <span className="compare-pane-filename truncate" title={photo.fileName}>
                {photo.fileName}
              </span>
              {isRawFormat(photo.format) && (
                <span
                  className="compare-raw-pill"
                  data-testid={`compare-raw-badge-${photo.id}`}
                  title={`Camera RAW (${photo.format.toUpperCase()})`}
                >
                  {photo.format.toUpperCase()}
                </span>
              )}
              {photo.isVirtualCopy && (
                <span className="compare-vc-pill">
                  VC{photo.copyName ? ` · ${photo.copyName}` : ""}
                </span>
              )}
              {edited && (
                <span className="compare-edited-pill" title="Has Develop adjustments">
                  ±
                </span>
              )}
            </>
          ) : (
            <span className="compare-pane-filename muted">—</span>
          )}
        </div>
        {photo && (
          <span className="compare-pane-exif tabular-nums">
            {formatExifSummary(photo)}
          </span>
        )}
      </div>

      <div
        className="compare-canvas-stage"
        style={{ position: "relative", overflow: "hidden" }}
        data-zoom={String(zoom)}
        data-pan-x={String(pan.x)}
        data-pan-y={String(pan.y)}
        onPointerDown={(e) => {
          if (zoom === "fit" || e.button !== 0 || (e.target as HTMLElement)?.closest("button")) return;
          e.currentTarget.setPointerCapture?.(e.pointerId);
          dragStartRef.current = {
            id: e.pointerId,
            x: e.clientX,
            y: e.clientY,
            bx: pan.x,
            by: pan.y,
            moved: false,
          };
          setLocalDragging(true);
        }}
        onPointerMove={(e) => {
          const d = dragStartRef.current;
          if (!d || d.id !== e.pointerId) return;
          const dx = e.clientX - d.x;
          const dy = e.clientY - d.y;
          if (Math.hypot(dx, dy) > 3) d.moved = true;
          onPanePan(clampPanOffset({ x: d.bx + dx, y: d.by + dy }, zoom));
        }}
        onPointerUp={(e) => {
          const d = dragStartRef.current;
          if (!d || d.id !== e.pointerId) return;
          e.currentTarget.releasePointerCapture?.(e.pointerId);
          setLocalDragging(false);
          setTimeout(() => {
            if (dragStartRef.current === d) dragStartRef.current = null;
          }, 0);
        }}
        onClick={(e) => {
          if ((e.target as HTMLElement)?.closest("button")) return;
          if (dragStartRef.current?.moved) {
            dragStartRef.current = null;
            return;
          }
          onToggleZoom();
        }}
        onWheel={(e) => {
          if (!e.ctrlKey && !e.metaKey && zoom === "fit") return;
          e.preventDefault();
          onWheelZoom(e.deltaY < 0 ? 1 : -1);
        }}
      >
        {photo ? (
          <>
            <canvas
              ref={canvasRef}
              className="compare-canvas"
              style={computeZoomTransformStyle(zoom, pan, isDragging || localDragging)}
              aria-label={`${role === "select" ? "Select" : "Candidate"}: ${photo.fileName}`}
            />
            {activeError && (
              <div
                data-testid={`compare-error-overlay-${role}`}
                role="alert"
                style={COMPARE_ERROR_OVERLAY_STYLE}
              >
                <AlertTriangle size={22} color="#f59e0b" />
                <div style={{ fontSize: "13px", fontWeight: 600 }}>{activeError}</div>
                <div style={{ fontSize: "12px", color: "#9ca3af" }}>
                  {photo.fileName} could not be decoded.
                </div>
                <button
                  type="button"
                  data-testid={`btn-compare-retry-${role}`}
                  className="dk-btn dk-btn-sm dk-btn-secondary"
                  onClick={() => {
                    loadedPhotoIdRef.current = null;
                    loadedDataUrlRef.current = null;
                    setDecodeError(null);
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
          </>
        ) : (
          <div className="compare-pane-empty">{emptyMessage}</div>
        )}
      </div>

      {photo && (
        <div className="compare-pane-footer">
          <div className="compare-pane-cull-group">
            <button
              type="button"
              className={`toolbar-icon-btn ${photo.flag === "pick" ? "is-active" : ""}`}
              onClick={() =>
                void setFlag(photo.flag === "pick" ? "none" : "pick", photo.id)
              }
              title={`Pick ${role === "select" ? "Select" : "Candidate"}`}
              aria-label={`Pick ${photo.fileName}`}
            >
              <FlagIcon size={12} fill={photo.flag === "pick" ? "currentColor" : "none"} />
            </button>
            <button
              type="button"
              className={`toolbar-icon-btn ${photo.flag === "reject" ? "is-active" : ""}`}
              onClick={() =>
                void setFlag(
                  photo.flag === "reject" ? "none" : "reject",
                  photo.id
                )
              }
              title={`Reject ${role === "select" ? "Select" : "Candidate"}`}
              aria-label={`Reject ${photo.fileName}`}
            >
              <XIcon size={12} />
            </button>
          </div>

          <div className="compare-pane-stars">
            {[1, 2, 3, 4, 5].map((star) => (
              <button
                key={star}
                type="button"
                className={`toolbar-star-btn ${photo.rating >= star ? "is-filled" : ""}`}
                onClick={() =>
                  void setRating(photo.rating === star ? 0 : star, photo.id)
                }
                title={`Rate ${star} star${star > 1 ? "s" : ""}`}
                aria-label={`Rate ${photo.fileName} ${star} stars`}
              >
                <Star
                  size={12}
                  fill={photo.rating >= star ? "currentColor" : "none"}
                />
              </button>
            ))}
          </div>
        </div>
      )}
    </section>
  );
};
