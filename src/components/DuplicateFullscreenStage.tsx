import React, { useEffect } from "react";
import {
  AlertTriangle,
  Check,
  ChevronLeft,
  ChevronRight,
} from "lucide-react";
import type { PhotoRecord } from "../types/darkknight";
import type { DuplicateGroup, DuplicatePhotoAssessment } from "../types/ipc";
import {
  type MediaCache,
  usePhotoPreview,
  usePhotoThumbnail,
} from "../services/mediaCache";
import {
  type CullDecision,
  formatExifTelemetry,
  qualityToneClass,
} from "../engine/photoQualityScore";
import { SafeImage } from "./SafeImage";
import type { ZoomPanHandlers } from "./useZoomPanViewport";

interface MiniStripThumbProps {
  photoId: string;
  alt: string;
  cache: MediaCache;
  ensureThumbnail: (photoId: string) => void;
}

const MiniStripThumb: React.FC<MiniStripThumbProps> = React.memo(
  ({ photoId, alt, cache, ensureThumbnail }) => {
    const thumb = usePhotoThumbnail(photoId, cache);
    useEffect(() => {
      ensureThumbnail(photoId);
    }, [ensureThumbnail, photoId]);
    return (
      <SafeImage
        src={thumb?.dataUrl}
        alt={alt}
        className="dup-fs-strip-img"
        draggable={false}
        renderFallback={() => <div className="dup-fs-strip-placeholder" />}
      />
    );
  }
);
MiniStripThumb.displayName = "MiniStripThumb";

export interface DuplicateFullscreenStageProps {
  group: DuplicateGroup;
  safeGroupCount: number;
  compareMode: boolean;
  canCompare: boolean;
  zoom: "fit" | number;
  sharedZoomStyle: React.CSSProperties;
  stageHandlers: ZoomPanHandlers;
  activePhotoId: string;
  activePhoto: PhotoRecord | null;
  activeAssessment: DuplicatePhotoAssessment | null;
  leaderPhotoId: string;
  leaderPhoto: PhotoRecord | null;
  leaderAssessment: DuplicatePhotoAssessment | null;
  showInspector: boolean;
  groupBanner: string | null;
  cache: MediaCache;
  onGoFrame: (delta: number) => void;
}

export const DuplicateFullscreenStage: React.FC<DuplicateFullscreenStageProps> = ({
  group,
  safeGroupCount,
  compareMode,
  canCompare,
  zoom,
  sharedZoomStyle,
  stageHandlers,
  activePhotoId,
  activePhoto,
  activeAssessment,
  leaderPhotoId,
  leaderPhoto,
  leaderAssessment,
  showInspector,
  groupBanner,
  cache,
  onGoFrame,
}) => {
  const activeThumb = usePhotoThumbnail(activePhotoId || undefined, cache);
  const activePreview = usePhotoPreview(activePhotoId || undefined, cache);
  const leaderThumb = usePhotoThumbnail(
    compareMode && canCompare ? leaderPhotoId || undefined : undefined,
    cache
  );
  const leaderPreview = usePhotoPreview(
    compareMode && canCompare ? leaderPhotoId || undefined : undefined,
    cache
  );

  const displaySrc = activePreview?.dataUrl || activeThumb?.dataUrl;
  const leaderDisplaySrc = leaderPreview?.dataUrl || leaderThumb?.dataUrl;
  const waitingForFullRes =
    zoom !== "fit" &&
    ((Boolean(activeThumb?.dataUrl) && !activePreview?.dataUrl) ||
      (compareMode && canCompare && Boolean(leaderThumb?.dataUrl) && !leaderPreview?.dataUrl));
  const exifText = formatExifTelemetry(activePhoto);
  const tags = activeAssessment?.tags ?? [];

  return (
    <div
      className="dup-fs-stage"
      data-testid="dup-fs-stage"
      data-zoom={String(zoom)}
      data-compare-mode={compareMode && canCompare ? "2up" : "1up"}
      {...stageHandlers}
    >
      {compareMode && canCompare ? (
        <div className="dup-fs-compare-split" data-testid="dup-fs-compare-split">
          <div className="dup-fs-compare-pane is-leader">
            <div className="dup-fs-compare-label tabular-nums">
              <span className="dup-fs-compare-role">Leader</span>
              <span className="truncate">{leaderPhoto?.fileName ?? leaderPhotoId}</span>
              {leaderAssessment && <span>{leaderAssessment.qualityScore}%</span>}
            </div>
            <div className="dup-fs-media-wrap" style={sharedZoomStyle}>
              <SafeImage
                src={leaderDisplaySrc}
                alt={leaderPhoto?.fileName ?? leaderPhotoId}
                className="dup-fs-main-img"
                draggable={false}
                renderFallback={() => <div className="dup-fs-main-placeholder" />}
              />
            </div>
          </div>
          <div className="dup-fs-compare-pane is-challenger">
            <div className="dup-fs-compare-label tabular-nums">
              <span className="dup-fs-compare-role">Challenger</span>
              <span className="truncate">{activePhoto?.fileName ?? activePhotoId}</span>
              {activeAssessment && <span>{activeAssessment.qualityScore}%</span>}
            </div>
            <div className="dup-fs-media-wrap" style={sharedZoomStyle}>
              <SafeImage
                src={displaySrc}
                alt={activePhoto?.fileName ?? activePhotoId}
                className="dup-fs-main-img"
                draggable={false}
                renderFallback={() => <div className="dup-fs-main-placeholder" />}
              />
            </div>
          </div>
        </div>
      ) : (
        <div className="dup-fs-media-wrap" style={sharedZoomStyle}>
          <SafeImage
            src={displaySrc}
            alt={activePhoto?.fileName ?? activePhotoId}
            className="dup-fs-main-img"
            draggable={false}
            renderFallback={() => <div className="dup-fs-main-placeholder" />}
          />
        </div>
      )}

      {(group.photoIds.length > 1 || safeGroupCount > 1) && (
        <>
          <button
            type="button"
            className="dup-fs-nav-arrow is-left"
            data-testid="dup-fs-prev-frame"
            onClick={(e) => {
              e.stopPropagation();
              onGoFrame(-1);
            }}
            aria-label="Previous photo"
          >
            <ChevronLeft size={22} />
          </button>
          <button
            type="button"
            className="dup-fs-nav-arrow is-right"
            data-testid="dup-fs-next-frame"
            onClick={(e) => {
              e.stopPropagation();
              onGoFrame(1);
            }}
            aria-label="Next photo"
          >
            <ChevronRight size={22} />
          </button>
        </>
      )}

      {groupBanner && (
        <div className="dup-fs-group-banner tabular-nums" data-testid="dup-fs-group-banner">
          {groupBanner}
        </div>
      )}

      {waitingForFullRes && (
        <div className="dup-fs-res-guard" data-testid="dup-fs-res-guard">
          Loading full res…
        </div>
      )}

      {showInspector && activeAssessment && (
        <div className="dup-fs-inspector-card tabular-nums" data-testid="dup-fs-inspector">
          {exifText && (
            <div className="dup-fs-inspector-exif" data-testid="dup-fs-exif">
              {exifText}
            </div>
          )}
          <div className="dup-fs-inspector-row">
            <span>Sharp {activeAssessment.sharpnessScore}</span>
            <span>·</span>
            <span>Exp {activeAssessment.exposureScore}</span>
            <span>·</span>
            <span>Clean {activeAssessment.noiseScore}</span>
            {activeAssessment.sensorVerified && (
              <span className="dup-fs-sensor-badge">14-bit RAW Verified</span>
            )}
          </div>
          {tags.map((tag) =>
            tag.detail ? (
              <div key={`detail-${tag.id}-${tag.label}`}>
                <strong>{tag.label}:</strong> {tag.detail}
              </div>
            ) : null
          )}
        </div>
      )}
    </div>
  );
};

export interface DuplicateFullscreenFooterProps {
  group: DuplicateGroup;
  effectiveChallengerIdx: number;
  clampedLeaderIdx: number;
  compareMode: boolean;
  photoById: ReadonlyMap<string, PhotoRecord>;
  assessmentById: ReadonlyMap<string, DuplicatePhotoAssessment>;
  getDecision: (group: DuplicateGroup, photoId: string, rank: number) => CullDecision;
  isBusy: boolean;
  cache: MediaCache;
  ensureThumbnail: (photoId: string) => void;
  onSelectFrame: (idx: number) => void;
  onApplyGroup: (group: DuplicateGroup) => Promise<void>;
}

export const DuplicateFullscreenFooter: React.FC<DuplicateFullscreenFooterProps> = ({
  group,
  effectiveChallengerIdx,
  clampedLeaderIdx,
  compareMode,
  photoById,
  assessmentById,
  getDecision,
  isBusy,
  cache,
  ensureThumbnail,
  onSelectFrame,
  onApplyGroup,
}) => (
  <footer className="dup-fs-footer">
    <div className="dup-fs-strip" role="listbox" aria-label="Current group photos">
      {group.photoIds.map((pid, idx) => {
        const p = photoById.get(pid);
        const ass =
          assessmentById.get(pid) ?? group.assessments?.find((a) => a.photoId === pid);
        const dec = getDecision(group, pid, idx);
        const hasDanger = Boolean(ass?.tags.some((t) => t.severity === "danger"));
        const score = ass?.qualityScore ?? 0;
        return (
          <button
            key={pid}
            type="button"
            role="option"
            aria-selected={idx === effectiveChallengerIdx}
            data-testid={`dup-fs-strip-item-${pid}`}
            data-decision={dec}
            className={`dup-fs-strip-tile is-dec-${dec} ${
              idx === effectiveChallengerIdx ? "is-current" : ""
            } ${compareMode && idx === clampedLeaderIdx ? "is-leader" : ""}`}
            onClick={() => onSelectFrame(idx)}
            title={`${p?.fileName ?? pid} — ${score}% (${dec})`}
          >
            <MiniStripThumb
              photoId={pid}
              alt={p?.fileName ?? pid}
              cache={cache}
              ensureThumbnail={ensureThumbnail}
            />
            <span
              className={`dup-score-pill dup-fs-strip-score tabular-nums ${qualityToneClass(score)}`}
            >
              {score}%
            </span>
            {hasDanger && (
              <span className="dup-fs-strip-warn" title="Has verified technical defect">
                <AlertTriangle size={10} />
              </span>
            )}
          </button>
        );
      })}
    </div>

    <div className="dup-fs-footer-right">
      <div className="dup-fs-hints tabular-nums">
        <span>K Keep</span>
        <span>X Throw</span>
        <span>Enter Pick &amp; Next</span>
        <span>C 2-Up</span>
        <span>1/2 Zoom</span>
        <span>←/→ Frame</span>
        <span>I Info</span>
      </div>
      <button
        type="button"
        data-testid="dup-fs-apply-group"
        className="dk-btn dk-btn-primary"
        disabled={isBusy}
        onClick={() => void onApplyGroup(group)}
      >
        <Check size={13} />
        <span>Apply Group</span>
      </button>
    </div>
  </footer>
);
