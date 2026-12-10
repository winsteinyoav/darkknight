import React, { useEffect, useRef } from "react";
import {
  Check,
  CheckCircle2,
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
import { isAndroidNativeRuntime } from "../services/androidNativeBridge";

export interface BurstSiblingThumbProps {
  photoId: string;
  fileName: string;
  isSelected: boolean;
  isBest: boolean;
  flag: string;
  ensureThumbnail: (id: string) => void;
  onClick: (photoId: string) => void;
}

export const BurstSiblingThumb: React.FC<BurstSiblingThumbProps> = React.memo(({
  photoId,
  fileName,
  isSelected,
  isBest,
  flag,
  ensureThumbnail,
  onClick,
}) => {
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const cache = useMediaCache();
  const thumb = usePhotoThumbnail(photoId, cache);

  useEffect(() => {
    ensureThumbnail(photoId);
  }, [ensureThumbnail, photoId]);

  useEffect(() => {
    if (isSelected && typeof btnRef.current?.scrollIntoView === "function") {
      btnRef.current.scrollIntoView({
        behavior: "auto",
        block: "nearest",
        inline: "center",
      });
    }
  }, [isSelected]);

  return (
    <button
      ref={btnRef}
      type="button"
      data-testid={`inbox-burst-thumb-${photoId}`}
      className={`inbox-burst-thumb ${isSelected ? "is-selected" : ""} flag-${flag}`}
      aria-current={isSelected ? "true" : undefined}
      onClick={(e) => {
        e.currentTarget.blur();
        onClick(photoId);
      }}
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
});
BurstSiblingThumb.displayName = "BurstSiblingThumb";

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
              onClick={(e) => {
                e.currentTarget.blur();
                onSelectLook(item.key);
              }}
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
          onClick={(e) => {
            e.currentTarget.blur();
            onToggleAuto();
          }}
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
          onClick={(e) => {
            e.currentTarget.blur();
            onAutoLevel();
          }}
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
          className="inbox-level-btn is-done"
          onClick={(e) => {
            e.currentTarget.blur();
            onClose();
          }}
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
  lookOpen: boolean;
  busy: boolean;
  onDiscard: () => void;
  onToggleLook: () => void;
  onKeep: () => void;
  onOpenEdit: () => void;
}

export const InboxActionDock: React.FC<InboxActionDockProps> = React.memo(({
  activeFlag,
  lookOpen,
  busy,
  onDiscard,
  onToggleLook,
  onKeep,
  onOpenEdit,
}) => (
  <div
    className="inbox-action-dock is-clean-swipe-dock"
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
      onClick={(e) => {
        e.currentTarget.blur();
        onDiscard();
      }}
      title={
        isAndroidNativeRuntime()
          ? "Delete source — stage RAW/source for Android Trash; kept photos keep RAW + final (X / Delete)"
          : "Delete source — stage RAW/source for Recycle Bin / Drive Trash; kept photos keep RAW + final (X / Delete)"
      }
    >
      <Trash2 size={17} />
      <span>Delete</span>
    </button>

    <button
      type="button"
      className={`inbox-dock-btn ${lookOpen ? "is-active" : ""}`}
      data-testid="btn-inbox-look-toggle"
      disabled={busy}
      aria-expanded={lookOpen}
      onClick={(e) => {
        e.currentTarget.blur();
        onToggleLook();
      }}
      title="Quick Auto Look & Horizon Level (A / H)"
    >
      <Sparkles size={16} />
      <span>Look</span>
    </button>

    <button
      type="button"
      className="inbox-dock-btn"
      data-testid="btn-inbox-edit"
      disabled={busy}
      onClick={(e) => {
        e.currentTarget.blur();
        onOpenEdit();
      }}
      title="Fine-tune in full DarkKnight editor (E / D)"
    >
      <SlidersHorizontal size={16} />
      <span>Edit</span>
    </button>

    <button
      type="button"
      className={`inbox-dock-btn is-keep ${
        activeFlag === "pick" ? "is-selected-state" : ""
      }`}
      data-testid="btn-inbox-keep"
      disabled={busy}
      onClick={(e) => {
        e.currentTarget.blur();
        onKeep();
      }}
      title="Keep → send to Output & advance to next photo (Space / P / Y)"
    >
      <Check size={18} />
      <span>Keep</span>
    </button>
  </div>
));
InboxActionDock.displayName = "InboxActionDock";

export const InboxEmptyDeck: React.FC<{
  onPullPhotos: () => void;
  onOpenPipeline: () => void;
}> = ({ onPullPhotos, onOpenPipeline }) => {
  const mountedAtRef = React.useRef(Date.now());
  return (
    <div className="inbox-workspace workspace-empty" data-testid="inbox-view">
      <div className="empty-card inbox-empty-card">
        <BrandLogo size={56} framed className="empty-brand-logo" />
        <h2 className="empty-title">Ready for new photos</h2>
        <p className="empty-subtitle">
          Pull photos from your configured source. Every shot auto-enhances in the background —
          swipe Right to approve straight into your Output.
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
            <span>Pull Photos</span>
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
            <span>Pipeline Settings</span>
          </button>
        </div>
      </div>
    </div>
  );
};

export const InboxAllCaughtUp: React.FC<{
  keptPhotos: number;
  stagedTrashCount?: number;
  stagedTrashSizeLabel?: string;
  totalItems: number;
  pendingOutboxCount: number;
  onOpenOutbox: () => void;
  onPullMore: () => void;
  onBrowseReviewed: () => void;
}> = ({
  keptPhotos,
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
      {`${keptPhotos} kept (RAW + final) · ${stagedTrashCount} to delete (${stagedTrashSizeLabel} ready to free).`}
    </p>
    <div className="inbox-empty-actions">
      <button type="button" data-testid="btn-inbox-go-picks" className="dk-btn dk-btn-primary" onClick={onOpenOutbox}>
        {`Open Output ${pendingOutboxCount > 0 ? `(${pendingOutboxCount})` : ""}`}
      </button>
      <button type="button" className="dk-btn dk-btn-secondary" onClick={onPullMore}>
        Pull More Photos
      </button>
      {totalItems > 0 && (
        <button type="button" className="pipeline-sandbox-link" onClick={onBrowseReviewed}>
          Browse reviewed photos
        </button>
      )}
    </div>
  </div>
);
