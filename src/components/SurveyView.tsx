import React, { useEffect, useMemo, useRef } from "react";
import {
  Flag as FlagIcon,
  Grid,
  Sliders,
  Star,
  Trophy,
  X as XIcon,
} from "lucide-react";
import {
  COLOR_LABEL_HEX,
  PhotoRecord,
  hasEdits,
  isRawFormat,
} from "../types/darkknight";
import {
  applyFullPipelineToRgba,
  getOutputDimensions,
} from "../engine/colorPipeline";
import { loadImageFromDataUrl } from "../engine/webglRenderer";
import {
  usePhotoPreview,
  usePhotoPreviewError,
  usePhotoThumbnail,
} from "../services/mediaCache";
import {
  useCatalog,
  useMediaCache,
  useUi,
} from "../store/useDarkKnightStore";
import { SafeImage } from "./SafeImage";

interface SurveyCardProps {
  photo: PhotoRecord;
  isSelected: boolean;
  isWinner: boolean;
  onSelect: () => void;
  onDevelop: () => void;
  onDismiss: () => void;
}

const SurveyCard: React.FC<SurveyCardProps> = ({
  photo,
  isSelected,
  isWinner,
  onSelect,
  onDevelop,
  onDismiss,
}) => {
  const cache = useMediaCache();
  const { ensureThumbnail, ensurePreview, setFlag, setRating } = useCatalog();
  const thumb = usePhotoThumbnail(photo.id, cache);
  const preview = usePhotoPreview(photo.id, cache);
  const previewError = usePhotoPreviewError(photo.id, cache);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const edited = hasEdits(photo.edits);

  useEffect(() => {
    ensureThumbnail(photo.id);
    ensurePreview(photo.id);
  }, [ensurePreview, ensureThumbnail, photo.id]);

  const previewUrl = preview?.dataUrl?.trim() || thumb?.dataUrl?.trim() || "";

  // Render edited Survey cards via Canvas2D so up to 12 finalists use ZERO WebGL2 contexts
  useEffect(() => {
    if (!edited || !previewUrl) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    if (
      typeof navigator !== "undefined" &&
      /jsdom/i.test(navigator.userAgent)
    ) {
      return;
    }

    let cancelled = false;
    void (async () => {
      try {
        const img = await loadImageFromDataUrl(previewUrl);
        if (cancelled) return;
        const naturalW = img.naturalWidth || 640;
        const naturalH = img.naturalHeight || 420;
        const scale = Math.min(1, 640 / Math.max(naturalW, naturalH));
        const srcW = Math.max(1, Math.round(naturalW * scale));
        const srcH = Math.max(1, Math.round(naturalH * scale));

        const off = document.createElement("canvas");
        off.width = srcW;
        off.height = srcH;
        const offCtx = off.getContext("2d", { willReadFrequently: true });
        const dstCtx = canvas.getContext("2d");
        if (!offCtx || !dstCtx) return;

        offCtx.drawImage(img, 0, 0, srcW, srcH);
        const srcData = offCtx.getImageData(0, 0, srcW, srcH);
        const { width: outW, height: outH } = getOutputDimensions(
          srcW,
          srcH,
          photo.edits,
          true
        );

        canvas.width = outW;
        canvas.height = outH;
        const outImg = dstCtx.createImageData(outW, outH);
        applyFullPipelineToRgba(
          srcData.data,
          srcW,
          srcH,
          outImg.data,
          outW,
          outH,
          photo.edits,
          { applyCrop: true }
        );
        dstCtx.putImageData(outImg, 0, 0);
      } catch {
        // Fallback silently in headless environments without Canvas2D
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [edited, photo.edits, previewUrl]);

  const labelHex = COLOR_LABEL_HEX[photo.colorLabel];

  return (
    <article
      data-testid={`survey-card-${photo.id}`}
      data-photo-id={photo.id}
      data-flag={photo.flag}
      data-rating={String(photo.rating)}
      className={`survey-card ${isSelected ? "is-selected" : ""} ${
        isWinner ? "is-winner" : ""
      } ${photo.flag === "reject" ? "is-rejected" : ""}`}
      onClick={onSelect}
      onDoubleClick={(e) => {
        if ((e.target as HTMLElement)?.closest("button")) return;
        onDevelop();
      }}
    >
      <button
        type="button"
        data-testid={`btn-survey-dismiss-${photo.id}`}
        className="survey-dismiss-btn"
        onClick={(e) => {
          e.stopPropagation();
          onDismiss();
        }}
        title="Dismiss from Survey (keeps photo in catalog)"
        aria-label={`Dismiss ${photo.fileName} from survey`}
      >
        <XIcon size={13} />
      </button>

      {isWinner && (
        <div className="survey-winner-badge">
          <Trophy size={11} />
          <span>Winner</span>
        </div>
      )}

      <div className="survey-media-frame">
        {previewUrl ? (
          edited ? (
            <canvas
              ref={canvasRef}
              className="survey-media-canvas"
              aria-label={photo.fileName}
            />
          ) : (
            <SafeImage
              src={preview?.dataUrl}
              fallbackSrc={thumb?.dataUrl}
              alt={photo.fileName}
              className="survey-media-img"
              draggable={false}
              renderFallback={() => (
                <div className="survey-media-placeholder">Preview unavailable</div>
              )}
            />
          )
        ) : (
          <div className="survey-media-placeholder">
            {previewError ? "Preview unavailable" : "Loading preview..."}
          </div>
        )}
      </div>

      <div className="survey-card-footer">
        <div className="survey-card-meta">
          {photo.colorLabel !== "none" && (
            <span
              className="survey-color-dot"
              style={{ backgroundColor: labelHex }}
            />
          )}
          <span className="survey-card-name truncate" title={photo.fileName}>
            {photo.fileName}
          </span>
          {isRawFormat(photo.format) && (
            <span
              className="survey-raw-pill"
              data-testid={`survey-raw-badge-${photo.id}`}
              title={`Camera RAW (${photo.format.toUpperCase()})`}
            >
              {photo.format.toUpperCase()}
            </span>
          )}
          {photo.isVirtualCopy && (
            <span className="survey-meta-pill">VC</span>
          )}
          {edited && (
            <span className="survey-meta-pill" title="Edited">
              ±
            </span>
          )}
        </div>

        <div className="survey-card-controls">
          <div className="survey-cull-group">
            <button
              type="button"
              className={`toolbar-icon-btn ${photo.flag === "pick" ? "is-active" : ""}`}
              onClick={(e) => {
                e.stopPropagation();
                void setFlag(photo.flag === "pick" ? "none" : "pick", photo.id);
              }}
              title="Pick (P)"
              aria-label={`Pick ${photo.fileName}`}
            >
              <FlagIcon
                size={11}
                fill={photo.flag === "pick" ? "currentColor" : "none"}
              />
            </button>
            <button
              type="button"
              className={`toolbar-icon-btn ${photo.flag === "reject" ? "is-active" : ""}`}
              onClick={(e) => {
                e.stopPropagation();
                void setFlag(
                  photo.flag === "reject" ? "none" : "reject",
                  photo.id
                );
              }}
              title="Reject (X)"
              aria-label={`Reject ${photo.fileName}`}
            >
              <XIcon size={11} />
            </button>
          </div>

          <div className="survey-stars-group">
            {[1, 2, 3, 4, 5].map((star) => (
              <button
                key={star}
                type="button"
                className={`toolbar-star-btn ${photo.rating >= star ? "is-filled" : ""}`}
                onClick={(e) => {
                  e.stopPropagation();
                  void setRating(photo.rating === star ? 0 : star, photo.id);
                }}
                title={`Rate ${star} star${star > 1 ? "s" : ""}`}
                aria-label={`Rate ${photo.fileName} ${star} stars`}
              >
                <Star
                  size={11}
                  fill={photo.rating >= star ? "currentColor" : "none"}
                />
              </button>
            ))}
          </div>
        </div>
      </div>
    </article>
  );
};

export const SurveyView: React.FC = () => {
  const { setActiveModule, setLibraryView } = useUi();
  const {
    allPhotos,
    photos,
    surveyPhotoIds,
    selectedPhotoId,
    selectPhoto,
    dismissFromSurvey,
  } = useCatalog();

  const surveyPhotos = useMemo(() => {
    const byId = new Map<string, PhotoRecord>();
    for (const p of allPhotos) byId.set(p.id, p);
    for (const p of photos) byId.set(p.id, p);
    return surveyPhotoIds
      .map((id) => byId.get(id))
      .filter((p): p is PhotoRecord => Boolean(p));
  }, [allPhotos, photos, surveyPhotoIds]);

  const winnerPhoto = surveyPhotos.length === 1 ? surveyPhotos[0] : null;

  const openInDevelop = (photoId: string) => {
    selectPhoto(photoId);
    setActiveModule("develop");
  };

  return (
    <div className="survey-stage" data-testid="library-survey">
      <div className="survey-topbar">
        <div className="survey-topbar-left">
          <span
            className="survey-count-label tabular-nums"
            data-testid="survey-count"
            data-count={String(surveyPhotos.length)}
          >
            Survey: {surveyPhotos.length}{" "}
            {surveyPhotos.length === 1 ? "finalist" : "finalists"}
          </span>
          <span className="survey-hint">
            Click × to dismiss runners-up · Double-click or press D to Develop
          </span>
        </div>

        <div className="survey-topbar-actions">
          {winnerPhoto && (
            <button
              type="button"
              data-testid="btn-survey-develop-winner"
              className="dk-btn dk-btn-primary dk-btn-sm"
              onClick={() => openInDevelop(winnerPhoto.id)}
            >
              <Sliders size={13} />
              <span>Open Winner in Develop</span>
            </button>
          )}
          <button
            type="button"
            className="dk-btn dk-btn-ghost dk-btn-sm"
            onClick={() => setLibraryView("grid")}
            title="Return to Grid View (G)"
          >
            <Grid size={13} />
            <span>Done</span>
          </button>
        </div>
      </div>

      {surveyPhotos.length === 0 ? (
        <div className="survey-empty">
          <p className="empty-subtitle">
            All finalists have been dismissed from Survey. Photos remain safely in
            your catalog.
          </p>
          <button
            type="button"
            className="dk-btn dk-btn-secondary dk-btn-sm"
            onClick={() => setLibraryView("grid")}
          >
            <Grid size={13} />
            <span>Return to Grid</span>
          </button>
        </div>
      ) : (
        <div
          className="survey-grid"
          data-count={String(surveyPhotos.length)}
        >
          {surveyPhotos.map((photo) => (
            <SurveyCard
              key={photo.id}
              photo={photo}
              isSelected={photo.id === selectedPhotoId}
              isWinner={surveyPhotos.length === 1}
              onSelect={() => selectPhoto(photo.id)}
              onDevelop={() => openInDevelop(photo.id)}
              onDismiss={() => dismissFromSurvey(photo.id)}
            />
          ))}
        </div>
      )}
    </div>
  );
};
