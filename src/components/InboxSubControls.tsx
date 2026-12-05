import React, { useEffect } from "react";
import {
  Check,
  CloudUpload,
  Columns2,
  Compass,
  RefreshCw,
  SlidersHorizontal,
  Sparkles,
  X,
} from "lucide-react";
import type { TriageFilterMode, TriageSummaryStats } from "../engine/triageQueue";
import {
  INBOX_AUTO_LOOKS,
  InboxAutoLook,
  TriageAutoEnhanceStatus,
} from "../services/triageAutoEnhance";
import { usePhotoThumbnail } from "../services/mediaCache";
import { useMediaCache } from "../store/useDarkKnightStore";
import { SafeImage } from "./SafeImage";

export interface BurstSiblingThumbProps {
  photoId: string;
  fileName: string;
  isSelected: boolean;
  isBest: boolean;
  flag: string;
  ensureThumbnail: (id: string) => void;
  onClick: () => void;
}

export const BurstSiblingThumb: React.FC<BurstSiblingThumbProps> = ({
  photoId,
  fileName,
  isSelected,
  isBest,
  flag,
  ensureThumbnail,
  onClick,
}) => {
  const cache = useMediaCache();
  const thumb = usePhotoThumbnail(photoId, cache);

  useEffect(() => {
    ensureThumbnail(photoId);
  }, [ensureThumbnail, photoId]);

  return (
    <button
      type="button"
      data-testid={`inbox-burst-thumb-${photoId}`}
      className={`inbox-burst-thumb ${isSelected ? "is-selected" : ""} flag-${flag}`}
      onClick={onClick}
      aria-label={fileName}
    >
      <SafeImage
        src={thumb?.dataUrl}
        alt={fileName}
        className="inbox-burst-thumb-img"
        draggable={false}
        renderFallback={() => <div className="inbox-rail-thumb-fallback" />}
      />
      {isBest && <span className="inbox-burst-best-tag">Best</span>}
      {flag === "pick" && (
        <span className="inbox-burst-flag-dot is-kept">
          <Check size={9} />
        </span>
      )}
      {flag === "reject" && (
        <span className="inbox-burst-flag-dot is-discarded">
          <X size={9} />
        </span>
      )}
    </button>
  );
};

export interface InboxTopStripProps {
  stats: TriageSummaryStats;
  filterMode: TriageFilterMode;
  autoStatus: TriageAutoEnhanceStatus;
  isScanning: boolean;
  onChangeFilter: (mode: TriageFilterMode) => void;
  onRescan: () => void;
  onPublishKeepers?: () => void;
}

export const InboxTopStrip: React.FC<InboxTopStripProps> = ({
  stats,
  filterMode,
  autoStatus,
  isScanning,
  onChangeFilter,
  onRescan,
  onPublishKeepers,
}) => {
  const progressPct =
    stats.totalItems > 0
      ? Math.round((stats.reviewedItems / stats.totalItems) * 100)
      : 0;

  const filterChips: ReadonlyArray<{
    mode: TriageFilterMode;
    label: string;
    count: number;
  }> = [
    { mode: "all", label: "All", count: stats.totalItems },
    { mode: "pending", label: "To Review", count: stats.pendingItems },
    { mode: "bursts", label: "Bursts", count: stats.burstGroupCount },
    { mode: "kept", label: "Kept", count: stats.keptItems },
    { mode: "discarded", label: "Discarded", count: stats.discardedItems },
  ];

  return (
    <div className="inbox-top-strip">
      <div className="inbox-progress-group">
        <span
          className="inbox-progress-text tabular-nums"
          data-testid="inbox-progress-text"
        >
          {stats.reviewedItems} / {stats.totalItems} reviewed
        </span>
        <span className="inbox-counts-sub tabular-nums">
          {stats.keptPhotos} kept · {stats.discardedPhotos} discarded
        </span>
        <div className="inbox-progress-track" aria-hidden="true">
          <div className="inbox-progress-fill" style={{ width: `${progressPct}%` }} />
        </div>
      </div>

      <div className="inbox-filter-pills" role="tablist" aria-label="Inbox Filter">
        {filterChips.map((chip) => (
          <button
            key={chip.mode}
            type="button"
            role="tab"
            aria-selected={filterMode === chip.mode}
            data-testid={`inbox-filter-${chip.mode}`}
            className={`inbox-filter-pill ${filterMode === chip.mode ? "is-active" : ""}`}
            onClick={() => onChangeFilter(chip.mode)}
          >
            <span>{chip.label}</span>
            <span className="inbox-filter-count tabular-nums">{chip.count}</span>
          </button>
        ))}
      </div>

      <div className="inbox-top-meta">
        {stats.keptPhotos > 0 && onPublishKeepers && (
          <button
            type="button"
            className="inbox-publish-pill tabular-nums"
            data-testid="btn-inbox-publish-keepers"
            onClick={onPublishKeepers}
            title="Publish your Kept photos to Google Photos"
          >
            <CloudUpload size={13} />
            <span>
              Publish {stats.keptPhotos}
              <span className="inbox-publish-pill-label-full"> → Google Photos</span>
            </span>
          </button>
        )}
        {autoStatus.active ? (
          <span
            className="inbox-auto-badge is-running tabular-nums"
            data-testid="inbox-auto-status"
          >
            <Sparkles size={12} />
            <span>
              Auto {autoStatus.completed}/{autoStatus.total}
            </span>
          </span>
        ) : (
          <span className="inbox-auto-badge" data-testid="inbox-auto-status">
            <Sparkles size={12} />
            <span>Auto Ready</span>
          </span>
        )}
        <button
          type="button"
          className="inbox-rescan-btn"
          data-testid="btn-inbox-rescan"
          disabled={isScanning}
          onClick={onRescan}
          title="Rescan burst groups"
          aria-label="Rescan burst groups"
        >
          <RefreshCw size={13} className={isScanning ? "spin" : ""} />
        </button>
      </div>
    </div>
  );
};

export interface InboxPolishStripProps {
  activeLook: InboxAutoLook | null;
  straightenDeg: number;
  busy: boolean;
  onSelectLook: (look: InboxAutoLook) => void;
  onAutoLevel: () => void;
}

export const InboxPolishStrip: React.FC<InboxPolishStripProps> = ({
  activeLook,
  straightenDeg,
  busy,
  onSelectLook,
  onAutoLevel,
}) => {
  const isLeveled = Math.abs(straightenDeg) > 0.05;
  return (
    <div
      className="inbox-polish-strip"
      data-testid="inbox-polish-strip"
      role="toolbar"
      aria-label="Quick Auto Looks and Level"
    >
      <div className="inbox-look-pills" role="group" aria-label="Auto Look">
        {INBOX_AUTO_LOOKS.map((item) => {
          const isActive = activeLook === item.key;
          return (
            <button
              key={item.key}
              type="button"
              data-testid={`btn-inbox-look-${item.key}`}
              aria-pressed={isActive}
              disabled={busy}
              className={`inbox-look-pill ${isActive ? "is-active" : ""}`}
              onClick={() => onSelectLook(item.key)}
            >
              {item.label}
            </button>
          );
        })}
      </div>
      <div className="inbox-polish-divider" aria-hidden="true" />
      <button
        type="button"
        data-testid="btn-inbox-auto-level"
        aria-pressed={isLeveled}
        disabled={busy}
        className={`inbox-level-btn ${isLeveled ? "is-active" : ""}`}
        onClick={onAutoLevel}
        title="1-Tap Auto-Level Horizon (H)"
      >
        <Compass size={13} />
        <span className="tabular-nums">
          {isLeveled
            ? `${straightenDeg > 0 ? "+" : ""}${straightenDeg.toFixed(1)}°`
            : "Level"}
        </span>
      </button>
    </div>
  );
};

export interface InboxActionDockProps {
  activeFlag: string;
  isBurstItem: boolean;
  isBestPick: boolean;
  compareMode: boolean;
  isAutoEnhanced: boolean;
  busy: boolean;
  onDiscard: () => void;
  onToggleCompare: () => void;
  onToggleAuto: () => void;
  onKeep: () => void;
  onOpenEdit: () => void;
}

export const InboxActionDock: React.FC<InboxActionDockProps> = ({
  activeFlag,
  isBurstItem,
  isBestPick,
  compareMode,
  isAutoEnhanced,
  busy,
  onDiscard,
  onToggleCompare,
  onToggleAuto,
  onKeep,
  onOpenEdit,
}) => (
  <div
    className="inbox-action-dock"
    data-testid="inbox-action-dock"
    role="toolbar"
    aria-label="Triage Actions"
  >
    <button
      type="button"
      className={`inbox-dock-btn is-discard ${
        activeFlag === "reject" ? "is-selected-state" : ""
      }`}
      data-testid="btn-inbox-discard"
      disabled={busy}
      onClick={onDiscard}
      title="Discard — remembered, never deleted from Google Drive (X)"
    >
      <X size={17} />
      <span>Discard</span>
    </button>

    {isBurstItem && (
      <button
        type="button"
        className={`inbox-dock-btn ${compareMode ? "is-active" : ""}`}
        data-testid="btn-inbox-two-up"
        aria-pressed={compareMode}
        onClick={onToggleCompare}
        title="Compare Best Pick side-by-side (C)"
      >
        <Columns2 size={16} />
        <span>2-Up</span>
      </button>
    )}

    <button
      type="button"
      className={`inbox-dock-btn ${isAutoEnhanced ? "is-active" : ""}`}
      data-testid="btn-inbox-toggle-auto"
      disabled={busy}
      aria-pressed={isAutoEnhanced}
      onClick={onToggleAuto}
      title="Toggle Auto-Enhance on this photo"
    >
      <Sparkles size={16} />
      <span>Auto</span>
    </button>

    <button
      type="button"
      className="inbox-dock-btn is-keep"
      data-testid="btn-inbox-keep"
      disabled={busy}
      onClick={onKeep}
      title="Keep photo & advance (Space / P)"
    >
      <Check size={17} />
      <span>{isBurstItem && isBestPick ? "Keep Best" : "Keep"}</span>
    </button>

    <button
      type="button"
      className="inbox-dock-btn"
      data-testid="btn-inbox-edit"
      onClick={onOpenEdit}
      title="Dig into full DarkKnight editor (D)"
    >
      <SlidersHorizontal size={16} />
      <span>Edit</span>
    </button>
  </div>
);
