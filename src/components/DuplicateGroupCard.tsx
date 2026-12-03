import React, { useEffect } from "react";
import { Check, CheckCircle2, Maximize2, Minus, X } from "lucide-react";
import type { PhotoRecord } from "../types/darkknight";
import type { DuplicateGroup, DuplicatePhotoAssessment } from "../types/ipc";
import { type MediaCache, usePhotoThumbnail } from "../services/mediaCache";
import {
  type CullDecision,
  qualityToneClass,
} from "../engine/photoQualityScore";
import { SafeImage } from "./SafeImage";

interface DuplicateTileThumbProps {
  photoId: string;
  alt: string;
  cache: MediaCache;
  ensureThumbnail: (photoId: string) => void;
}

const DuplicateTileThumb: React.FC<DuplicateTileThumbProps> = React.memo(
  ({ photoId, alt, cache, ensureThumbnail }) => {
    const thumb = usePhotoThumbnail(photoId, cache);
    useEffect(() => {
      ensureThumbnail(photoId);
    }, [ensureThumbnail, photoId]);
    return (
      <SafeImage
        src={thumb?.dataUrl}
        alt={alt}
        className="dup-tile-img"
        draggable={false}
        renderFallback={() => <div className="dup-tile-placeholder" />}
      />
    );
  }
);
DuplicateTileThumb.displayName = "DuplicateTileThumb";

export interface DuplicateGroupCardProps {
  group: DuplicateGroup;
  groupIdx: number;
  photoById: ReadonlyMap<string, PhotoRecord>;
  assessmentById: ReadonlyMap<string, DuplicatePhotoAssessment>;
  applied?: { kept: number; thrown: number };
  isBusy: boolean;
  isGroupBusy: boolean;
  cache: MediaCache;
  ensureThumbnail: (photoId: string) => void;
  getDecision: (group: DuplicateGroup, photoId: string, rank: number) => CullDecision;
  onSetDecision: (photoId: string, decision: CullDecision) => void;
  onCycleDecision: (group: DuplicateGroup, photoId: string, rank: number) => void;
  onOpenFullscreen: (groupIdx: number, photoIdx: number) => void;
  onApplyGroup: (group: DuplicateGroup) => void;
}

export const DuplicateGroupCard: React.FC<DuplicateGroupCardProps> = React.memo(
  ({
    group,
    groupIdx,
    photoById,
    assessmentById,
    applied,
    isBusy,
    isGroupBusy,
    cache,
    ensureThumbnail,
    getDecision,
    onSetDecision,
    onCycleDecision,
    onOpenFullscreen,
    onApplyGroup,
  }) => {
    let gKeep = 0;
    let gThrow = 0;
    for (let i = 0; i < group.photoIds.length; i++) {
      const d = getDecision(group, group.photoIds[i], i);
      if (d === "keep") gKeep++;
      else if (d === "throw") gThrow++;
    }

    return (
      <section
        data-testid={`duplicate-group-${group.id}`}
        className={`dup-group-card ${applied ? "is-resolved" : ""}`}
      >
        <div className="dup-group-header">
          <div className="dup-group-meta">
            <span className={`dup-kind-pill is-${group.kind}`}>
              {group.kind === "duplicate" ? "Duplicate" : "Burst"}
            </span>
            <span className="dup-sim-badge tabular-nums">
              {group.similarityPct}% match
            </span>
            <span className="dup-frame-count tabular-nums">
              {group.photoIds.length} frames ·{" "}
              <strong className="dup-count-keep">{gKeep} Keep</strong> /{" "}
              <strong className="dup-count-throw">{gThrow} Throw</strong>
            </span>
          </div>
          <div className="dup-group-actions">
            <button
              type="button"
              data-testid={`btn-fullscreen-group-${group.id}`}
              className="dk-btn dk-btn-secondary dup-fs-launch-btn"
              disabled={isBusy}
              onClick={() => onOpenFullscreen(groupIdx, 0)}
              title="Open Fullscreen Review & 2-Up Compare for this group"
            >
              <Maximize2 size={12} />
              <span>Fullscreen Review</span>
            </button>
            <button
              type="button"
              data-testid={`btn-apply-group-${group.id}`}
              className="dk-btn dk-btn-primary dup-apply-group-btn"
              disabled={isBusy}
              onClick={() => onApplyGroup(group)}
            >
              <CheckCircle2 size={12} />
              <span>
                {isGroupBusy
                  ? "Applying..."
                  : applied
                    ? `Applied (${applied.kept}K / ${applied.thrown}X)`
                    : "Apply Group"}
              </span>
            </button>
          </div>
        </div>

        <div className="dup-thumb-strip">
          {group.photoIds.map((pid, pIdx) => {
            const photo = photoById.get(pid);
            const ass = assessmentById.get(pid);
            const score = ass?.qualityScore ?? 0;
            const decision = getDecision(group, pid, pIdx);
            // Calm v0.62.0: show at most 2 high-confidence pills (silence on clean siblings)
            const visibleTags = (ass?.tags ?? []).slice(0, 2);
            const relNote = ass?.relativeNote ?? null;
            return (
              <div
                key={pid}
                data-testid={`dup-photo-tile-${pid}`}
                data-decision={decision}
                data-quality-score={String(score)}
                className={`dup-photo-tile is-dec-${decision}`}
              >
                <div
                  className="dup-tile-thumb-wrap dup-tile-clickable"
                  onClick={() => onOpenFullscreen(groupIdx, pIdx)}
                  title="Click to inspect fullscreen at 1:1 / 2:1 or 2-Up Compare"
                >
                  <DuplicateTileThumb
                    photoId={pid}
                    alt={photo?.fileName ?? pid}
                    cache={cache}
                    ensureThumbnail={ensureThumbnail}
                  />
                  <span
                    className={`dup-score-pill tabular-nums ${qualityToneClass(score)}`}
                    title={
                      ass
                        ? `Quality ${score}% (Sharp ${ass.sharpnessScore} · Exp ${ass.exposureScore} · Clean ${ass.noiseScore}${ass.sensorVerified ? " · 14-bit RAW verified" : ""})`
                        : undefined
                    }
                  >
                    {score}%
                  </span>
                  <button
                    type="button"
                    data-testid={`btn-toggle-decision-${pid}`}
                    className={`dup-tile-dec-pill is-dec-${decision}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      onCycleDecision(group, pid, pIdx);
                    }}
                    title="Click to cycle Keep / Throw / Skip"
                  >
                    {decision === "keep" ? (
                      <>
                        <Check size={10} />
                        <span>Keep</span>
                      </>
                    ) : decision === "throw" ? (
                      <>
                        <X size={10} />
                        <span>Throw</span>
                      </>
                    ) : (
                      <>
                        <Minus size={10} />
                        <span>Skip</span>
                      </>
                    )}
                  </button>
                  {visibleTags.length > 0 && (
                    <div className="dup-tile-tags">
                      {visibleTags.map((tag) => (
                        <span
                          key={`${tag.id}-${tag.label}`}
                          className={`dup-qtag dup-qtag-sm is-${tag.severity}`}
                          title={tag.detail}
                        >
                          {tag.label}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
                <div className="dup-tile-footer">
                  <div className="dup-tile-meta-col">
                    <span className="dup-tile-name truncate" title={photo?.fileName ?? pid}>
                      {photo?.fileName ?? pid}
                    </span>
                    {relNote && (
                      <span className="dup-tile-rel-note" title={relNote}>
                        {relNote}
                      </span>
                    )}
                  </div>
                  <div className="dup-tile-quick-btns">
                    <button
                      type="button"
                      data-testid={`btn-keep-${pid}`}
                      className={`dup-mini-btn is-keep ${decision === "keep" ? "is-active" : ""}`}
                      onClick={() => onSetDecision(pid, "keep")}
                      aria-label={`Keep ${photo?.fileName ?? pid}`}
                      title="Keep (Pick)"
                    >
                      <Check size={11} />
                    </button>
                    <button
                      type="button"
                      data-testid={`btn-throw-${pid}`}
                      className={`dup-mini-btn is-throw ${decision === "throw" ? "is-active" : ""}`}
                      onClick={() => onSetDecision(pid, "throw")}
                      aria-label={`Throw away ${photo?.fileName ?? pid}`}
                      title="Throw Away (Reject)"
                    >
                      <X size={11} />
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </section>
    );
  }
);
DuplicateGroupCard.displayName = "DuplicateGroupCard";
