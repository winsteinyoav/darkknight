import React, { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  Check,
  ChevronLeft,
  ChevronRight,
  Eye,
  EyeOff,
  Lock,
  Minus,
  X,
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
import {
  computeZoomTransformStyle,
  useZoomPanViewport,
} from "./useZoomPanViewport";
import { SafeImage } from "./SafeImage";

export interface DuplicateFullscreenReviewProps {
  groups: readonly DuplicateGroup[];
  initialGroupIdx: number;
  initialPhotoIdx: number;
  photoById: ReadonlyMap<string, PhotoRecord>;
  assessmentById: ReadonlyMap<string, DuplicatePhotoAssessment>;
  getDecision: (group: DuplicateGroup, photoId: string, rank: number) => CullDecision;
  onSetDecision: (photoId: string, decision: CullDecision) => void;
  onApplyGroup: (group: DuplicateGroup) => Promise<void>;
  isBusy: boolean;
  cache: MediaCache;
  ensureThumbnail: (photoId: string) => void;
  ensurePreview: (photoId: string) => void;
  onClose: () => void;
}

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

export const DuplicateFullscreenReview: React.FC<DuplicateFullscreenReviewProps> = ({
  groups,
  initialGroupIdx,
  initialPhotoIdx,
  photoById,
  assessmentById,
  getDecision,
  onSetDecision,
  onApplyGroup,
  isBusy,
  cache,
  ensureThumbnail,
  ensurePreview,
  onClose,
}) => {
  const safeGroupCount = groups.length;
  const [groupIdx, setGroupIdx] = useState(() =>
    Math.max(0, Math.min(initialGroupIdx, Math.max(0, safeGroupCount - 1)))
  );
  const [photoIdx, setPhotoIdx] = useState(() => Math.max(0, initialPhotoIdx));
  const [showHud, setShowHud] = useState(true);

  const viewport = useZoomPanViewport("fit");
  const { zoom, pan, isDragging, setZoom, toggleFit100, resetView, createHandlers } = viewport;
  const stageHandlers = useMemo(() => createHandlers(), [createHandlers]);

  const group = groups[groupIdx] ?? null;
  const clampedPhotoIdx = group
    ? Math.max(0, Math.min(photoIdx, Math.max(0, group.photoIds.length - 1)))
    : 0;
  const activePhotoId = group?.photoIds[clampedPhotoIdx] ?? "";
  const activePhoto = activePhotoId ? photoById.get(activePhotoId) ?? null : null;
  const activeAssessment = activePhotoId
    ? assessmentById.get(activePhotoId) ??
      group?.assessments?.find((a) => a.photoId === activePhotoId) ??
      null
    : null;

  const activeThumb = usePhotoThumbnail(activePhotoId || undefined, cache);
  const activePreview = usePhotoPreview(activePhotoId || undefined, cache);
  const displaySrc = activePreview?.dataUrl || activeThumb?.dataUrl;

  // Prefetch active frame, next 2 frames, prev frame, AND cross-group neighbor frames so
  // continuous left/right scrolling across aggregates is instantaneous.
  useEffect(() => {
    if (!group) return;
    const ids = group.photoIds;
    const targets: string[] = [];
    for (const offset of [0, 1, 2, -1]) {
      const idx = clampedPhotoIdx + offset;
      if (idx >= 0 && idx < ids.length) {
        targets.push(ids[idx]);
      } else if (safeGroupCount > 1) {
        if (idx >= ids.length) {
          const nextG = groups[(groupIdx + 1) % safeGroupCount];
          if (nextG?.photoIds[0]) targets.push(nextG.photoIds[0]);
        } else if (idx < 0) {
          const prevG = groups[(groupIdx - 1 + safeGroupCount) % safeGroupCount];
          const lastId = prevG?.photoIds[prevG.photoIds.length - 1];
          if (lastId) targets.push(lastId);
        }
      }
    }
    for (const pid of new Set(targets)) {
      ensureThumbnail(pid);
      ensurePreview(pid);
    }
  }, [group, groups, groupIdx, safeGroupCount, clampedPhotoIdx, ensureThumbnail, ensurePreview]);

  const activeDecision: CullDecision =
    group && activePhotoId
      ? getDecision(group, activePhotoId, clampedPhotoIdx)
      : "undecided";

  const goGroup = (nextIdx: number) => {
    if (safeGroupCount === 0) return;
    const wrapped = (nextIdx + safeGroupCount) % safeGroupCount;
    setGroupIdx(wrapped);
    setPhotoIdx(0);
    resetView();
  };

  // Continuous left/right navigation flows seamlessly across different duplicate/burst groups
  // (keeps locked 1:1/2:1 zoom & pan inside the same group; resets to Fit when entering a new group).
  const goFrame = (delta: number) => {
    if (!group || group.photoIds.length === 0) return;
    const nextIdx = clampedPhotoIdx + delta;
    if (nextIdx >= 0 && nextIdx < group.photoIds.length) {
      setPhotoIdx(nextIdx);
      return;
    }
    if (safeGroupCount <= 1) {
      const len = group.photoIds.length;
      setPhotoIdx((nextIdx + len) % len);
      return;
    }
    if (nextIdx >= group.photoIds.length) {
      const nextGroupIdx = (groupIdx + 1) % safeGroupCount;
      setGroupIdx(nextGroupIdx);
      setPhotoIdx(0);
      resetView();
    } else {
      const prevGroupIdx = (groupIdx - 1 + safeGroupCount) % safeGroupCount;
      const prevGroupLen = groups[prevGroupIdx]?.photoIds.length ?? 1;
      setGroupIdx(prevGroupIdx);
      setPhotoIdx(Math.max(0, prevGroupLen - 1));
      resetView();
    }
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      const key = e.key;
      const lower = key.toLowerCase();

      if (key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        return;
      }
      if (key === "ArrowRight") {
        e.preventDefault();
        e.stopPropagation();
        goFrame(1);
        return;
      }
      if (key === "ArrowLeft") {
        e.preventDefault();
        e.stopPropagation();
        goFrame(-1);
        return;
      }
      if (key === "ArrowDown" || (key === "Tab" && !e.shiftKey)) {
        e.preventDefault();
        e.stopPropagation();
        goGroup(groupIdx + 1);
        return;
      }
      if (key === "ArrowUp" || (key === "Tab" && e.shiftKey)) {
        e.preventDefault();
        e.stopPropagation();
        goGroup(groupIdx - 1);
        return;
      }
      if (!activePhotoId) return;

      if (lower === "k" || lower === "p") {
        e.preventDefault();
        e.stopPropagation();
        onSetDecision(activePhotoId, "keep");
        if (e.shiftKey) goFrame(1);
      } else if (lower === "x") {
        e.preventDefault();
        e.stopPropagation();
        onSetDecision(activePhotoId, "throw");
        if (e.shiftKey) goFrame(1);
      } else if (lower === "u") {
        e.preventDefault();
        e.stopPropagation();
        onSetDecision(activePhotoId, "undecided");
      } else if (key === " ") {
        e.preventDefault();
        e.stopPropagation();
        onSetDecision(activePhotoId, activeDecision === "keep" ? "throw" : "keep");
      } else if (key === "1") {
        e.preventDefault();
        e.stopPropagation();
        toggleFit100();
      } else if (key === "2") {
        e.preventDefault();
        e.stopPropagation();
        setZoom(zoom === 2 ? "fit" : 2);
      } else if (key === "0" || lower === "f") {
        e.preventDefault();
        e.stopPropagation();
        resetView();
      } else if (lower === "i") {
        e.preventDefault();
        e.stopPropagation();
        setShowHud((v) => !v);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  });

  if (!group) return null;

  const qualityScore = activeAssessment?.qualityScore ?? 0;
  const tags = activeAssessment?.tags ?? [];
  const exifText = formatExifTelemetry(activePhoto);

  return (
    <div
      className="dup-fs-overlay"
      data-testid="dup-fullscreen-review"
      role="dialog"
      aria-modal="true"
      aria-label="Fullscreen Duplicate Quality Review"
    >
      {/* Top Floating HUD */}
      <header className="dup-fs-topbar">
        <div className="dup-fs-top-left">
          <span className="dup-fs-group-counter tabular-nums">
            Group {groupIdx + 1} / {safeGroupCount}
          </span>
          <span className={`dup-kind-pill is-${group.kind}`}>
            {group.kind === "duplicate" ? "Duplicate" : "Burst"}
          </span>
          <span className="dup-fs-frame-counter tabular-nums">
            Frame {clampedPhotoIdx + 1} of {group.photoIds.length}
          </span>
          {safeGroupCount > 1 && (
            <div className="dup-fs-group-nav">
              <button
                type="button"
                data-testid="dup-fs-prev-group"
                className="dup-fs-icon-btn"
                onClick={() => goGroup(groupIdx - 1)}
                title="Previous Group (↑)"
              >
                <ChevronLeft size={14} />
              </button>
              <button
                type="button"
                data-testid="dup-fs-next-group"
                className="dup-fs-icon-btn"
                onClick={() => goGroup(groupIdx + 1)}
                title="Next Group (↓)"
              >
                <ChevronRight size={14} />
              </button>
            </div>
          )}
        </div>

        <div className="dup-fs-top-center">
          <div className="dup-fs-filename truncate" data-testid="dup-fs-filename">
            {activePhoto?.fileName ?? activePhotoId}
          </div>
          {exifText && (
            <div className="dup-fs-exif tabular-nums" data-testid="dup-fs-exif">
              {exifText}
            </div>
          )}
        </div>

        <div className="dup-fs-top-right">
          <div className="dup-fs-zoom-group" role="group" aria-label="Zoom level">
            <button
              type="button"
              data-testid="dup-fs-zoom-fit"
              className={`dup-fs-zoom-btn ${zoom === "fit" ? "is-active" : ""}`}
              onClick={resetView}
              title="Fit to screen (0 / F)"
            >
              Fit
            </button>
            <button
              type="button"
              data-testid="dup-fs-zoom-100"
              className={`dup-fs-zoom-btn ${zoom === 1 ? "is-active" : ""}`}
              onClick={() => setZoom(1)}
              title="1:1 Loupe Zoom (1) — stays locked across frames"
            >
              1:1
            </button>
            <button
              type="button"
              data-testid="dup-fs-zoom-200"
              className={`dup-fs-zoom-btn ${zoom === 2 ? "is-active" : ""}`}
              onClick={() => setZoom(2)}
              title="2:1 Micro-Focus Zoom (2) — stays locked across frames"
            >
              2:1
            </button>
          </div>
          {zoom !== "fit" && (
            <span className="dup-fs-lock-pill" title="Zoom & pan stay locked when flipping frames in this group">
              <Lock size={11} />
              <span>Synced</span>
            </span>
          )}
          <button
            type="button"
            data-testid="dup-fs-toggle-hud"
            className="dup-fs-icon-btn"
            onClick={() => setShowHud((v) => !v)}
            title="Toggle Quality & Defect Tags HUD (I)"
            aria-label="Toggle Quality HUD"
          >
            {showHud ? <Eye size={14} /> : <EyeOff size={14} />}
          </button>
          <button
            type="button"
            data-testid="dup-fs-close"
            className="dup-fs-close-btn"
            onClick={onClose}
            title="Return to Group Summary (Esc)"
          >
            <X size={14} />
            <span>Summary</span>
          </button>
        </div>
      </header>

      {/* Center Full-Bleed Photo Stage */}
      <div
        className="dup-fs-stage"
        data-testid="dup-fs-stage"
        data-zoom={String(zoom)}
        {...stageHandlers}
      >
        <div
          className="dup-fs-media-wrap"
          style={computeZoomTransformStyle(zoom, pan, isDragging)}
        >
          <SafeImage
            src={displaySrc}
            alt={activePhoto?.fileName ?? activePhotoId}
            className="dup-fs-main-img"
            draggable={false}
            renderFallback={() => <div className="dup-fs-main-placeholder" />}
          />
        </div>

        {/* Left/Right quick navigation arrows (flow across all groups seamlessly) */}
        {(group.photoIds.length > 1 || safeGroupCount > 1) && (
          <>
            <button
              type="button"
              className="dup-fs-nav-arrow is-left"
              data-testid="dup-fs-prev-frame"
              onClick={(e) => {
                e.stopPropagation();
                goFrame(-1);
              }}
              aria-label="Previous photo in group"
            >
              <ChevronLeft size={22} />
            </button>
            <button
              type="button"
              className="dup-fs-nav-arrow is-right"
              data-testid="dup-fs-next-frame"
              onClick={(e) => {
                e.stopPropagation();
                goFrame(1);
              }}
              aria-label="Next photo in group"
            >
              <ChevronRight size={22} />
            </button>
          </>
        )}

        {/* Floating Top-Left Quality & Defect Tags Overlay */}
        {showHud && activeAssessment && (
          <div className="dup-fs-hud-left" data-testid="dup-fs-quality-hud">
            <div className={`dup-fs-score-card ${qualityToneClass(qualityScore)}`}>
              <span className="dup-fs-score-num tabular-nums" data-testid="dup-fs-quality-score">
                {qualityScore}%
              </span>
              <div className="dup-fs-score-sub tabular-nums">
                <span>Sharp {activeAssessment.sharpnessScore}</span>
                <span>·</span>
                <span>Exp {activeAssessment.exposureScore}</span>
                <span>·</span>
                <span>Clean {activeAssessment.noiseScore}</span>
              </div>
            </div>
            {tags.length > 0 && (
              <div className="dup-fs-tags-stack" data-testid="dup-fs-tags">
                {tags.map((tag) => (
                  <span
                    key={`${tag.id}-${tag.label}`}
                    className={`dup-qtag is-${tag.severity}`}
                    title={tag.detail}
                  >
                    {tag.label}
                  </span>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Floating Top-Right Keep / Throw / Undecided Stamp & Controls */}
        <div
          className="dup-fs-hud-right"
          data-testid="dup-fs-decision-bar"
          data-decision={activeDecision}
          onClick={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            data-testid="dup-fs-btn-keep"
            className={`dup-decision-btn is-keep ${activeDecision === "keep" ? "is-active" : ""}`}
            onClick={() => activePhotoId && onSetDecision(activePhotoId, "keep")}
            title="Mark as Keep / Pick (K)"
          >
            <Check size={13} />
            <span>Keep</span>
            <kbd>K</kbd>
          </button>
          <button
            type="button"
            data-testid="dup-fs-btn-throw"
            className={`dup-decision-btn is-throw ${activeDecision === "throw" ? "is-active" : ""}`}
            onClick={() => activePhotoId && onSetDecision(activePhotoId, "throw")}
            title="Mark as Throw Away / Reject (X)"
          >
            <X size={13} />
            <span>Throw</span>
            <kbd>X</kbd>
          </button>
          <button
            type="button"
            data-testid="dup-fs-btn-undecided"
            className={`dup-decision-btn is-undecided ${activeDecision === "undecided" ? "is-active" : ""}`}
            onClick={() => activePhotoId && onSetDecision(activePhotoId, "undecided")}
            title="Leave Undecided (U)"
          >
            <Minus size={13} />
            <span>Skip</span>
            <kbd>U</kbd>
          </button>
        </div>
      </div>

      {/* Bottom Mini-Filmstrip for Current Group (Sorted Highest -> Lowest Quality) */}
      <footer className="dup-fs-footer">
        <div className="dup-fs-strip" role="listbox" aria-label="Current group photos">
          {group.photoIds.map((pid, idx) => {
            const p = photoById.get(pid);
            const ass =
              assessmentById.get(pid) ??
              group.assessments?.find((a) => a.photoId === pid);
            const dec = getDecision(group, pid, idx);
            const hasDanger = Boolean(ass?.tags.some((t) => t.severity === "danger"));
            const score = ass?.qualityScore ?? 0;
            return (
              <button
                key={pid}
                type="button"
                role="option"
                aria-selected={idx === clampedPhotoIdx}
                data-testid={`dup-fs-strip-item-${pid}`}
                data-decision={dec}
                className={`dup-fs-strip-tile is-dec-${dec} ${
                  idx === clampedPhotoIdx ? "is-current" : ""
                }`}
                onClick={() => setPhotoIdx(idx)}
                title={`${p?.fileName ?? pid} — ${score}% (${dec})`}
              >
                <MiniStripThumb
                  photoId={pid}
                  alt={p?.fileName ?? pid}
                  cache={cache}
                  ensureThumbnail={ensureThumbnail}
                />
                <span className={`dup-score-pill dup-fs-strip-score tabular-nums ${qualityToneClass(score)}`}>
                  {score}%
                </span>
                {hasDanger && (
                  <span className="dup-fs-strip-warn" title="Has technical defect warning">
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
            <span>Space Toggle</span>
            <span>1/2 Zoom</span>
            <span>←/→ Frame</span>
            <span>↑/↓ Group</span>
            <span>I HUD</span>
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
    </div>
  );
};
