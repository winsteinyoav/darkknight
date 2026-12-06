import React, { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ClipboardCopy,
  Cloud,
  FolderPlus,
  Loader2,
  RotateCcw,
  Trash2,
} from "lucide-react";
import { formatFileSize, type PhotoRecord } from "../types/darkknight";
import { usePhotoThumbnail } from "../services/mediaCache";
import { useCatalog, useMediaCache, useUi } from "../store/useDarkKnightStore";
import { useStoreInternals } from "../store/UiContext";
import {
  clearCleanupTrashQueue,
  stageForCleanupTrash,
  unstageFromCleanupTrash,
  useCleanupTrashIds,
} from "../services/cleanupTrashStore";
import { forgetDiscardedPhoto } from "../services/discardMemory";
import {
  classifyTrashCandidates,
  copyPhotoChecklistToClipboard,
  executeSafePhotoTrash,
} from "../services/trashExecution";
import { SafeImage } from "./SafeImage";
import { TrashConfirmModal } from "./TrashConfirmModal";

type TrashTab = "queued" | "kept";

interface TrashCardProps {
  photo: PhotoRecord;
  isQueued: boolean;
  busy: boolean;
  ensureThumbnail: (id: string) => void;
  onRestore: (photo: PhotoRecord) => void;
  onStageTrash: (photo: PhotoRecord) => void;
}

const TrashPhotoCard: React.FC<TrashCardProps> = ({
  photo,
  isQueued,
  busy,
  ensureThumbnail,
  onRestore,
  onStageTrash,
}) => {
  const cache = useMediaCache();
  const thumb = usePhotoThumbnail(photo.id, cache);

  useEffect(() => {
    ensureThumbnail(photo.id);
  }, [ensureThumbnail, photo.id]);

  return (
    <div className="outbox-card trash-card" data-testid={`trash-card-${photo.id}`}>
      <div className="outbox-card-media">
        <SafeImage
          src={thumb?.dataUrl}
          alt={photo.fileName}
          className="outbox-card-img"
          renderFallback={() => <div className="outbox-card-fallback" />}
        />
        <span className={`outbox-status-pill ${isQueued ? "is-error" : "is-success"}`}>
          {isQueued ? <Trash2 size={11} /> : <Check size={11} />}
          <span>{isQueued ? "Trash" : "Kept"}</span>
        </span>
        {photo.fileSize > 0 && (
          <span className="trash-size-badge tabular-nums">{formatFileSize(photo.fileSize)}</span>
        )}
      </div>
      <div className="outbox-card-footer">
        <span className="outbox-card-name" title={photo.fileName}>
          {photo.fileName}
        </span>
        <div className="outbox-card-actions">
          {isQueued ? (
            <button
              type="button"
              className="outbox-mini-btn is-primary"
              data-testid={`btn-trash-restore-${photo.id}`}
              disabled={busy}
              onClick={() => onRestore(photo)}
            >
              <RotateCcw size={12} />
              <span>Restore</span>
            </button>
          ) : (
            <button
              type="button"
              className="outbox-mini-btn"
              data-testid={`btn-trash-stage-${photo.id}`}
              disabled={busy}
              onClick={() => onStageTrash(photo)}
            >
              <Trash2 size={12} />
              <span>Move to Trash</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
};

export const TrashQueueView: React.FC = () => {
  const { isDesktop, setActiveModule, showToast } = useUi();
  const { allPhotos, setFlag, ensureThumbnail } = useCatalog();
  const { backend, bridgeRef } = useStoreInternals();
  const stagedIds = useCleanupTrashIds();

  const [tab, setTab] = useState<TrashTab>("queued");
  const [busy, setBusy] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [celebration, setCelebration] = useState<{
    count: number;
    freedBytes: number;
    destinationLabel: string;
  } | null>(null);

  const queuedPhotos = useMemo(
    () => allPhotos.filter((p) => stagedIds.has(p.id)),
    [allPhotos, stagedIds]
  );
  const keptPhotos = useMemo(
    () => allPhotos.filter((p) => p.flag === "pick" && !stagedIds.has(p.id)),
    [allPhotos, stagedIds]
  );

  const classified = useMemo(
    () => classifyTrashCandidates(queuedPhotos, isDesktop),
    [queuedPhotos, isDesktop]
  );
  const {
    demoCount,
    driveCount,
    diskCount,
    browserLocalCount,
    deletablePhotos,
    browserLocalPhotos,
    totalBytes,
    deletableBytes,
    destinationLabel,
  } = classified;
  const hasDeletableItems = deletablePhotos.length > 0;
  const hasBrowserLocalItems = browserLocalCount > 0;

  const handleRestoreOne = async (photo: PhotoRecord) => {
    if (busy) return;
    setBusy(true);
    try {
      unstageFromCleanupTrash([photo.id]);
      forgetDiscardedPhoto(photo);
      await setFlag("pick", photo.id);
      showToast("Restored to Kept", photo.fileName, "info");
    } catch (err) {
      showToast("Restore failed", err instanceof Error ? err.message : String(err), "error");
    } finally {
      setBusy(false);
    }
  };

  const handleStageOne = async (photo: PhotoRecord) => {
    if (busy) return;
    setBusy(true);
    try {
      await setFlag("reject", photo.id);
      stageForCleanupTrash([photo.id]);
      setCelebration(null);
      showToast("Staged for Trash", photo.fileName, "info");
    } catch (err) {
      showToast("Could not stage photo", err instanceof Error ? err.message : String(err), "error");
    } finally {
      setBusy(false);
    }
  };

  const handleKeepAll = async () => {
    if (busy || queuedPhotos.length === 0) return;
    setBusy(true);
    try {
      const targets = queuedPhotos.slice();
      clearCleanupTrashQueue();
      await Promise.all(
        targets.map((p) => {
          forgetDiscardedPhoto(p);
          return setFlag("pick", p.id);
        })
      );
      showToast("Kept all photos", `Restored ${targets.length} photos out of Trash`, "success");
    } catch (err) {
      showToast("Keep All failed", err instanceof Error ? err.message : String(err), "error");
    } finally {
      setBusy(false);
    }
  };

  const handleCopyChecklist = async () => {
    if (browserLocalPhotos.length === 0) return;
    const ok = await copyPhotoChecklistToClipboard(
      "DarkKnight Trash Checklist",
      browserLocalPhotos,
      true
    );
    showToast(
      ok ? "Trash checklist copied" : "Copy unavailable",
      ok
        ? `${browserLocalPhotos.length} filenames ready to search & delete in your Photos app`
        : `${browserLocalPhotos.length} photos staged in Trash`,
      ok ? "success" : "info"
    );
  };

  const handleExecuteTrash = async () => {
    if (busy || deletablePhotos.length === 0) return;
    setConfirmOpen(false);
    setBusy(true);
    try {
      const outcome = await executeSafePhotoTrash({
        photos: deletablePhotos,
        backend,
        refreshCatalog: () => bridgeRef.current.refreshCatalog(),
      });
      if (!outcome.ok) {
        if (outcome.reason === "missing_google_client_id") {
          showToast(
            "Google App ID needed",
            "Configure Google Sign-In in Setup to move Google Drive files to Drive Trash.",
            "error"
          );
        }
        return;
      }
      const { result } = outcome;
      if (result.trashedIds.length > 0) {
        setCelebration({
          count: result.trashedIds.length,
          freedBytes: result.freedBytes,
          destinationLabel,
        });
      }
      if (result.failed.length > 0) {
        showToast(
          result.trashedIds.length > 0
            ? `Moved ${result.trashedIds.length} to Trash · ${result.failed.length} skipped`
            : "Could not move to Trash",
          result.failed[0]?.error ?? "Some files could not be trashed",
          result.trashedIds.length > 0 ? "info" : "error"
        );
      } else if (result.trashedIds.length > 0) {
        showToast(
          `Moved ${result.trashedIds.length} to ${destinationLabel}`,
          `Freed ${formatFileSize(result.freedBytes)}`,
          "success"
        );
      }
    } catch (err) {
      showToast("Trash failed", err instanceof Error ? err.message : String(err), "error");
    } finally {
      setBusy(false);
    }
  };

  const activeList = tab === "queued" ? queuedPhotos : keptPhotos;

  return (
    <section className="outbox-shell trash-queue-shell" data-testid="trash-queue-view">
      <header className="outbox-header">
        <div className="outbox-filter-tabs" role="tablist" aria-label="Cleanup Trash Views">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "queued"}
            data-testid="trash-tab-queued"
            className={`outbox-tab ${tab === "queued" ? "is-active" : ""}`}
            onClick={() => setTab("queued")}
          >
            <span>Trash Queue</span>
            <span className="tabular-nums">({queuedPhotos.length})</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "kept"}
            data-testid="trash-tab-kept"
            className={`outbox-tab ${tab === "kept" ? "is-active" : ""}`}
            onClick={() => setTab("kept")}
          >
            <span>Kept</span>
            <span className="tabular-nums">({keptPhotos.length})</span>
          </button>
        </div>

        <div className="outbox-header-actions">
          <span className="outbox-dest-pill tabular-nums" data-testid="trash-total-size">
            {queuedPhotos.length} {queuedPhotos.length === 1 ? "photo" : "photos"} ·{" "}
            {formatFileSize(totalBytes)}
          </span>

          {queuedPhotos.length > 0 && (
            <button
              type="button"
              className="dk-btn dk-btn-secondary"
              data-testid="btn-trash-keep-all"
              disabled={busy}
              onClick={() => void handleKeepAll()}
            >
              <RotateCcw size={13} />
              <span>Keep All</span>
            </button>
          )}

          {hasDeletableItems && (
            <button
              type="button"
              className="dk-btn dk-btn-danger"
              data-testid="btn-trash-execute"
              disabled={busy}
              onClick={() => setConfirmOpen(true)}
            >
              {busy ? (
                <Loader2 size={14} className="spin" />
              ) : driveCount > 0 && diskCount === 0 ? (
                <Cloud size={14} />
              ) : (
                <Trash2 size={14} />
              )}
              <span>
                {demoCount === deletablePhotos.length
                  ? `Move ${deletablePhotos.length} Sample Photos to Trash`
                  : `Move ${deletablePhotos.length} to ${destinationLabel}`}
              </span>
            </button>
          )}

          {hasBrowserLocalItems && (
            <button
              type="button"
              className={hasDeletableItems ? "dk-btn dk-btn-secondary" : "dk-btn dk-btn-primary"}
              data-testid="btn-trash-copy-checklist"
              disabled={busy}
              onClick={() => void handleCopyChecklist()}
            >
              <ClipboardCopy size={14} />
              <span>Copy Trash List ({browserLocalCount})</span>
            </button>
          )}
        </div>
      </header>

      {hasBrowserLocalItems && (
        <div className="trash-browser-callout" data-testid="trash-browser-callout">
          <AlertTriangle size={15} />
          <span>
            Web browsers cannot delete photos directly from your phone or computer gallery. Copy
            your Trash List to delete them in Photos — or connect <strong>Google Drive</strong> or
            use <strong>DarkKnight Desktop</strong> for 1-click Trash.
          </span>
        </div>
      )}

      <div className="outbox-grid-scroll">
        {celebration && queuedPhotos.length === 0 && tab === "queued" ? (
          <div className="outbox-empty" data-testid="trash-celebration">
            <CheckCircle2 size={36} className="outbox-empty-icon" />
            <h3>Cleaned up!</h3>
            <p className="empty-subtitle">
              Moved {celebration.count} {celebration.count === 1 ? "photo" : "photos"} to{" "}
              {celebration.destinationLabel} · Freed{" "}
              <strong>{formatFileSize(celebration.freedBytes)}</strong>.
            </p>
            <div className="inbox-empty-actions">
              <button
                type="button"
                className="dk-btn dk-btn-primary"
                onClick={() => setActiveModule("inbox")}
              >
                Back to Swipe Deck
              </button>
              <button
                type="button"
                className="dk-btn dk-btn-secondary"
                onClick={() => setActiveModule("pipeline")}
              >
                <FolderPlus size={14} />
                <span>Clean Another Folder</span>
              </button>
            </div>
          </div>
        ) : activeList.length === 0 ? (
          <div className="outbox-empty" data-testid="trash-empty-state">
            <CheckCircle2 size={32} className="outbox-empty-icon" />
            <h3>{tab === "queued" ? "Trash queue is empty" : "No kept photos yet"}</h3>
            <p className="empty-subtitle">
              {tab === "queued"
                ? "Swipe Left in Clean to stage unwanted shots here before moving them to Trash."
                : "Swipe Right on photos you want to keep — they stay untouched on your device."}
            </p>
            <button
              type="button"
              className="dk-btn dk-btn-primary"
              onClick={() => setActiveModule("inbox")}
            >
              Go to Swipe Deck
            </button>
          </div>
        ) : (
          <div className="outbox-grid">
            {activeList.map((photo) => (
              <TrashPhotoCard
                key={photo.id}
                photo={photo}
                isQueued={tab === "queued"}
                busy={busy}
                ensureThumbnail={ensureThumbnail}
                onRestore={(p) => void handleRestoreOne(p)}
                onStageTrash={(p) => void handleStageOne(p)}
              />
            ))}
          </div>
        )}
      </div>

      <TrashConfirmModal
        open={confirmOpen}
        busy={busy}
        photos={deletablePhotos}
        destinationLabel={destinationLabel}
        ariaLabel="Confirm Move to Trash"
        modalTestId="trash-confirm-modal"
        cancelTestId="btn-trash-confirm-cancel"
        confirmTestId="btn-trash-confirm-ok"
        title={
          <>
            Move {deletablePhotos.length} {deletablePhotos.length === 1 ? "photo" : "photos"} to{" "}
            {destinationLabel}?
          </>
        }
        body={
          demoCount === deletablePhotos.length ? (
            <>
              This removes <strong>{deletablePhotos.length} sample demo photos</strong> (
              {formatFileSize(deletableBytes)}) from the preview session. No real files are touched.
            </>
          ) : (
            <>
              This will move <strong>{deletablePhotos.length} files</strong> (
              <strong>{formatFileSize(deletableBytes)}</strong>) into{" "}
              <strong>{destinationLabel}</strong> — never permanently deleted. You can still recover
              them from {destinationLabel} if needed.
              {hasBrowserLocalItems && (
                <>
                  {" "}
                  ({browserLocalCount} browser-picked device{" "}
                  {browserLocalCount === 1 ? "photo" : "photos"} will remain in the checklist.)
                </>
              )}
            </>
          )
        }
        onCancel={() => setConfirmOpen(false)}
        onConfirm={() => void handleExecuteTrash()}
      />
    </section>
  );
};
