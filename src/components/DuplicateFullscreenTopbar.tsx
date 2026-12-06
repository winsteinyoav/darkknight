import React from "react";
import {
  ArrowLeftRight,
  Check,
  ChevronLeft,
  ChevronRight,
  Columns2,
  FastForward,
  Info,
  Lock,
  Minus,
  X,
} from "lucide-react";
import type { PhotoRecord } from "../types/darkknight";
import type { DuplicateGroup, DuplicatePhotoAssessment } from "../types/ipc";
import {
  type CullDecision,
  qualityToneClass,
} from "../engine/photoQualityScore";

export interface DuplicateFullscreenTopbarProps {
  group: DuplicateGroup;
  groupIdx: number;
  safeGroupCount: number;
  effectiveChallengerIdx: number;
  activePhotoId: string;
  activePhoto: PhotoRecord | null;
  activeAssessment: DuplicatePhotoAssessment | null;
  activeDecision: CullDecision;
  compareMode: boolean;
  canCompare: boolean;
  autoAdvance: boolean;
  zoom: "fit" | number;
  showInspector: boolean;
  onGoGroup: (nextIdx: number) => void;
  onSetDecision: (photoId: string, decision: CullDecision) => void;
  onGoFrame: (delta: number) => void;
  onToggleCompare: () => void;
  onSwapLeader: () => void;
  onToggleAutoAdvance: () => void;
  onResetView: () => void;
  onSetZoom: (zoom: "fit" | number) => void;
  onToggleInspector: () => void;
  onClose: () => void;
}

export const DuplicateFullscreenTopbar: React.FC<DuplicateFullscreenTopbarProps> = ({
  group,
  groupIdx,
  safeGroupCount,
  effectiveChallengerIdx,
  activePhotoId,
  activePhoto,
  activeAssessment,
  activeDecision,
  compareMode,
  canCompare,
  autoAdvance,
  zoom,
  showInspector,
  onGoGroup,
  onSetDecision,
  onGoFrame,
  onToggleCompare,
  onSwapLeader,
  onToggleAutoAdvance,
  onResetView,
  onSetZoom,
  onToggleInspector,
  onClose,
}) => {
  const qualityScore = activeAssessment?.qualityScore ?? 0;
  const tags = activeAssessment?.tags ?? [];

  return (
    <header className="dup-fs-topbar">
      <div className="dup-fs-top-left">
        <span className="dup-fs-group-counter tabular-nums">
          Group {groupIdx + 1} / {safeGroupCount}
        </span>
        <span className={`dup-kind-pill is-${group.kind}`}>
          {group.kind === "duplicate" ? "Duplicate" : "Burst"}
        </span>
        <span className="dup-fs-frame-counter tabular-nums">
          {effectiveChallengerIdx + 1}/{group.photoIds.length}
        </span>
        {safeGroupCount > 1 && (
          <div className="dup-fs-group-nav">
            <button
              type="button"
              data-testid="dup-fs-prev-group"
              className="dup-fs-icon-btn"
              onClick={() => onGoGroup(groupIdx - 1)}
              title="Previous Group (↑)"
            >
              <ChevronLeft size={14} />
            </button>
            <button
              type="button"
              data-testid="dup-fs-next-group"
              className="dup-fs-icon-btn"
              onClick={() => onGoGroup(groupIdx + 1)}
              title="Next Group (↓)"
            >
              <ChevronRight size={14} />
            </button>
          </div>
        )}
      </div>

      <div className="dup-fs-top-center">
        <span className="dup-fs-filename truncate" data-testid="dup-fs-filename">
          {activePhoto?.fileName ?? activePhotoId}
        </span>
        <span
          className={`dup-fs-top-score tabular-nums ${qualityToneClass(qualityScore)}`}
          data-testid="dup-fs-quality-score"
          title="Quality score (press I for full technical inspector)"
        >
          {qualityScore}%
        </span>
        {tags.length > 0 && (
          <div className="dup-fs-top-tags" data-testid="dup-fs-tags">
            {tags.slice(0, 2).map((tag) => (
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
        {activeAssessment?.relativeNote && (
          <span className="dup-fs-rel-note">{activeAssessment.relativeNote}</span>
        )}
      </div>

      <div className="dup-fs-top-right">
        <div
          className="dup-fs-decision-group"
          data-testid="dup-fs-decision-bar"
          data-decision={activeDecision}
        >
          <button
            type="button"
            data-testid="dup-fs-btn-keep"
            className={`dup-decision-btn is-keep ${activeDecision === "keep" ? "is-active" : ""}`}
            onClick={() => {
              if (!activePhotoId) return;
              onSetDecision(activePhotoId, "keep");
              if (autoAdvance) onGoFrame(1);
            }}
            title={compareMode ? "Keep Challenger (K)" : "Keep / Pick (K)"}
          >
            <Check size={12} />
            <span>Keep</span>
            <kbd>K</kbd>
          </button>
          <button
            type="button"
            data-testid="dup-fs-btn-throw"
            className={`dup-decision-btn is-throw ${activeDecision === "throw" ? "is-active" : ""}`}
            onClick={() => {
              if (!activePhotoId) return;
              onSetDecision(activePhotoId, "throw");
              if (autoAdvance) onGoFrame(1);
            }}
            title={compareMode ? "Throw Challenger (X)" : "Throw Away / Reject (X)"}
          >
            <X size={12} />
            <span>Throw</span>
            <kbd>X</kbd>
          </button>
          <button
            type="button"
            data-testid="dup-fs-btn-undecided"
            className={`dup-decision-btn is-undecided ${activeDecision === "undecided" ? "is-active" : ""}`}
            onClick={() => activePhotoId && onSetDecision(activePhotoId, "undecided")}
            title="Skip / Undecided (U)"
          >
            <Minus size={12} />
            <kbd>U</kbd>
          </button>
        </div>

        {canCompare && (
          <button
            type="button"
            data-testid="dup-fs-toggle-compare"
            className={`dup-fs-icon-btn ${compareMode ? "is-active" : ""}`}
            onClick={onToggleCompare}
            title="2-Up Synced Side-by-Side Compare (C)"
          >
            <Columns2 size={13} />
            <span>2-Up</span>
          </button>
        )}
        {compareMode && canCompare && (
          <button
            type="button"
            data-testid="dup-fs-swap-leader"
            className="dup-fs-icon-btn"
            onClick={onSwapLeader}
            title="Swap Challenger into Leader (S)"
          >
            <ArrowLeftRight size={13} />
          </button>
        )}

        <button
          type="button"
          data-testid="dup-fs-toggle-autoadvance"
          className={`dup-fs-icon-btn ${autoAdvance ? "is-active" : ""}`}
          onClick={onToggleAutoAdvance}
          title="Auto-Advance after Keep/Throw (A)"
        >
          <FastForward size={12} />
        </button>

        <div className="dup-fs-zoom-group" role="group" aria-label="Zoom level">
          <button
            type="button"
            data-testid="dup-fs-zoom-fit"
            className={`dup-fs-zoom-btn ${zoom === "fit" ? "is-active" : ""}`}
            onClick={onResetView}
            title="Fit to screen (0 / F)"
          >
            Fit
          </button>
          <button
            type="button"
            data-testid="dup-fs-zoom-100"
            className={`dup-fs-zoom-btn ${zoom === 1 ? "is-active" : ""}`}
            onClick={() => onSetZoom(1)}
            title="1:1 Loupe Zoom (1) — stays locked across frames"
          >
            1:1
          </button>
          <button
            type="button"
            data-testid="dup-fs-zoom-200"
            className={`dup-fs-zoom-btn ${zoom === 2 ? "is-active" : ""}`}
            onClick={() => onSetZoom(2)}
            title="2:1 Micro-Focus Zoom (2) — stays locked across frames"
          >
            2:1
          </button>
          <button
            type="button"
            data-testid="dup-fs-zoom-400"
            className={`dup-fs-zoom-btn ${zoom === 4 ? "is-active" : ""}`}
            onClick={() => onSetZoom(4)}
            title="4:1 Detail Zoom — stays locked across frames"
          >
            4:1
          </button>
          <button
            type="button"
            data-testid="dup-fs-zoom-800"
            className={`dup-fs-zoom-btn ${zoom === 8 ? "is-active" : ""}`}
            onClick={() => onSetZoom(8)}
            title="8:1 Extreme Detail Zoom — stays locked across frames"
          >
            8:1
          </button>
        </div>
        {zoom !== "fit" && (
          <span className="dup-fs-lock-pill" title="Zoom & pan stay locked across frames">
            <Lock size={10} />
          </span>
        )}
        <button
          type="button"
          data-testid="dup-fs-toggle-hud"
          className={`dup-fs-icon-btn ${showInspector ? "is-active" : ""}`}
          onClick={onToggleInspector}
          title="Toggle Technical Metrics Inspector (I)"
          aria-label="Toggle Technical Inspector"
        >
          <Info size={14} />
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
  );
};
