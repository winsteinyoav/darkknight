import React, { useEffect, useRef } from "react";
import {
  Check,
  CheckCircle2,
  Columns2,
  Compass,
  FolderPlus,
  RefreshCw,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import {
  INBOX_AUTO_LOOKS,
  InboxAutoLook,
} from "../services/triageAutoEnhance";
import { usePhotoThumbnail } from "../services/mediaCache";
import { useMediaCache } from "../store/useDarkKnightStore";
import { SafeImage } from "./SafeImage";
import { BrandLogo } from "./BrandLogo";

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

export interface InboxLookPopoverProps {
  activeLook: InboxAutoLook | null;
  straightenDeg: number;
  isAutoEnhanced: boolean;
  busy: boolean;
  onSelectLook: (look: InboxAutoLook) => void;
  onToggleAuto: () => void;
  onAutoLevel: () => void;
  onClose: () => void;
}

export const InboxLookPopover: React.FC<InboxLookPopoverProps> = ({
  activeLook,
  straightenDeg,
  isAutoEnhanced,
  busy,
  onSelectLook,
  onToggleAuto,
  onAutoLevel,
  onClose,
}) => {
  const popRef = useRef<HTMLDivElement | null>(null);
  const isLeveled = Math.abs(straightenDeg) > 0.05;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        popRef.current &&
        target &&
        !popRef.current.contains(target) &&
        !target.closest('[data-testid="btn-inbox-look-toggle"]')
      ) {
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", onPointerDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", onPointerDown);
    };
  }, [onClose]);

  return (
    <div
      ref={popRef}
      className="inbox-look-popover"
      data-testid="inbox-polish-strip"
      role="dialog"
      aria-label="Quick Look and Level"
    >
      <div className="inbox-look-popover-row" role="group" aria-label="Auto Look">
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
      <div className="inbox-look-popover-footer">
        <button
          type="button"
          data-testid="btn-inbox-toggle-auto"
          aria-pressed={isAutoEnhanced}
          disabled={busy}
          className={`inbox-level-btn ${isAutoEnhanced ? "is-active" : ""}`}
          onClick={onToggleAuto}
        >
          <Sparkles size={13} />
          <span>{isAutoEnhanced ? "Auto On" : "Auto Off"}</span>
        </button>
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
        <button
          type="button"
          className="inbox-level-btn"
          onClick={onClose}
          aria-label="Close Look menu"
        >
          Done
        </button>
      </div>
    </div>
  );
};

export interface InboxActionDockProps {
  activeFlag: string;
  isBurstItem: boolean;
  isBestPick: boolean;
  isCleanupMode?: boolean;
  isDeleteAction?: boolean;
  compareMode: boolean;
  isAutoEnhanced: boolean;
  lookOpen: boolean;
  busy: boolean;
  onDiscard: () => void;
  onToggleCompare: () => void;
  onToggleLook: () => void;
  onKeep: () => void;
  onOpenEdit: () => void;
}

export const InboxActionDock: React.FC<InboxActionDockProps> = ({
  activeFlag,
  isBurstItem,
  isBestPick: _isBestPick,
  isCleanupMode = false,
  isDeleteAction = isCleanupMode,
  compareMode,
  isAutoEnhanced,
  lookOpen,
  busy,
  onDiscard,
  onToggleCompare,
  onToggleLook,
  onKeep,
  onOpenEdit,
}) => (
  <div
    className="inbox-action-dock is-clean-swipe-dock"
    data-testid="inbox-action-dock"
    role="toolbar"
    aria-label={isCleanupMode ? "Cleanup Actions" : "Triage Actions"}
  >
    <button
      type="button"
      className={`inbox-dock-btn is-discard ${
        activeFlag === "reject" ? "is-selected-state" : ""
      }`}
      data-testid="btn-inbox-discard"
      disabled={busy}
      onClick={onDiscard}
      title={
        isDeleteAction
          ? isCleanupMode
            ? "Delete — stage for Recycle Bin / Drive Trash (X / Delete)"
            : "Delete source — stage RAW/source for Recycle Bin / Drive Trash; kept photos keep RAW + final (X / Delete)"
          : "Skip — remembered forever, never deletes original (X / N)"
      }
    >
      {isDeleteAction ? <Trash2 size={17} /> : <X size={18} />}
      <span>{isDeleteAction ? "Delete" : "Skip"}</span>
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

    {!isCleanupMode && (
      <button
        type="button"
        className={`inbox-dock-btn ${lookOpen || isAutoEnhanced ? "is-active" : ""}`}
        data-testid="btn-inbox-look-toggle"
        disabled={busy}
        aria-expanded={lookOpen}
        onClick={onToggleLook}
        title="Quick Auto Look & Horizon Level (A / H)"
      >
        <Sparkles size={16} />
        <span>Look</span>
      </button>
    )}

    {!isCleanupMode && (
      <button
        type="button"
        className="inbox-dock-btn"
        data-testid="btn-inbox-edit"
        disabled={busy}
        onClick={onOpenEdit}
        title="Fine-tune in full DarkKnight editor (E / D)"
      >
        <SlidersHorizontal size={16} />
        <span>Edit</span>
      </button>
    )}

    <button
      type="button"
      className="inbox-dock-btn is-keep"
      data-testid="btn-inbox-keep"
      disabled={busy}
      onClick={onKeep}
      title={
        isCleanupMode
          ? "Keep photo untouched & stage similar retakes for Trash (Space / P / Y)"
          : "Keep → send to Outbox & skip similar burst shots (Space / P / Y)"
      }
    >
      <Check size={18} />
      <span>Keep</span>
    </button>
  </div>
);

export const InboxEmptyDeck: React.FC<{
  isCleanupMode?: boolean;
  onPullPhotos: () => void;
  onOpenPipeline: () => void;
}> = ({ isCleanupMode = false, onPullPhotos, onOpenPipeline }) => {
  const mountedAtRef = React.useRef(Date.now());
  return (
    <div className="inbox-workspace workspace-empty" data-testid="inbox-view">
      <div className="empty-card inbox-empty-card">
        <BrandLogo size={56} framed className="empty-brand-logo" />
        <h2 className="empty-title">
          {isCleanupMode ? "Ready to clean your gallery" : "Ready for new photos"}
        </h2>
        <p className="empty-subtitle">
          {isCleanupMode
            ? "Load photos from your folder or Google Drive — swipe Left to stage junk for Trash, swipe Right to keep."
            : "Pull photos from your configured source. Every shot auto-enhances in the background — swipe Right to approve straight into your Outbox."}
        </p>
        <div className="inbox-empty-actions">
          <button
            type="button"
            data-testid="btn-inbox-import"
            className="dk-btn dk-btn-primary inbox-empty-cta"
            onClick={() => {
              if (Date.now() - mountedAtRef.current < 220) return;
              onPullPhotos();
            }}
          >
            <FolderPlus size={16} />
            <span>{isCleanupMode ? "Load Photos" : "Pull Photos"}</span>
          </button>
          <button
            type="button"
            className="dk-btn dk-btn-secondary inbox-empty-cta"
            onClick={() => {
              if (Date.now() - mountedAtRef.current < 220) return;
              onOpenPipeline();
            }}
          >
            <RefreshCw size={15} />
            <span>{isCleanupMode ? "Cleanup Settings" : "Pipeline Settings"}</span>
          </button>
        </div>
      </div>
    </div>
  );
};

export const InboxAllCaughtUp: React.FC<{
  isCleanupMode?: boolean;
  isDeleteAction?: boolean;
  keptPhotos: number;
  discardedPhotos: number;
  stagedTrashCount?: number;
  stagedTrashSizeLabel?: string;
  totalItems: number;
  pendingOutboxCount: number;
  onOpenOutbox: () => void;
  onPullMore: () => void;
  onBrowseReviewed: () => void;
}> = ({
  isCleanupMode = false,
  isDeleteAction = isCleanupMode,
  keptPhotos,
  discardedPhotos,
  stagedTrashCount = 0,
  stagedTrashSizeLabel = "0 B",
  totalItems,
  pendingOutboxCount,
  onOpenOutbox,
  onPullMore,
  onBrowseReviewed,
}) => (
  <div className="inbox-filtered-empty" data-testid="inbox-filtered-empty">
    <CheckCircle2 size={32} className="outbox-empty-icon" />
    <h3>All caught up!</h3>
    <p className="empty-subtitle">
      {isCleanupMode
        ? `${keptPhotos} kept · ${stagedTrashCount} to delete (${stagedTrashSizeLabel} ready to free).`
        : isDeleteAction
          ? `${keptPhotos} kept (RAW + final) · ${stagedTrashCount} to delete (${stagedTrashSizeLabel} ready to free).`
          : `${keptPhotos} approved · ${discardedPhotos} skipped (originals stay untouched).`}
    </p>
    <div className="inbox-empty-actions">
      <button type="button" data-testid="btn-inbox-go-picks" className="dk-btn dk-btn-primary" onClick={onOpenOutbox}>
        {isCleanupMode
          ? stagedTrashCount > 0
            ? `Review Trash (${stagedTrashCount} · ${stagedTrashSizeLabel})`
            : "Open Trash Queue"
          : `Open Outbox ${pendingOutboxCount > 0 ? `(${pendingOutboxCount})` : ""}`}
      </button>
      <button type="button" className="dk-btn dk-btn-secondary" onClick={onPullMore}>
        {isCleanupMode ? "Load More Photos" : "Pull More Photos"}
      </button>
      {totalItems > 0 && (
        <button type="button" className="pipeline-sandbox-link" onClick={onBrowseReviewed}>
          Browse reviewed photos
        </button>
      )}
    </div>
  </div>
);
