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
import { getOutboxSnapshot, removeOutboxItem } from "../services/outboxStore";
import { extractGoogleDriveFileId } from "../services/googleDriveWebImport";
import {
  getGoogleWebClientId,
  hasGoogleDriveTrashScope,
  signInForGoogleDriveTrash,
} from "../services/googleWebAuth";
import { SafeImage } from "./SafeImage";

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

  const totalTrashBytes = useMemo(
    () => queuedPhotos.reduce((acc, p) => acc + Math.max(0, p.fileSize || 0), 0),
    [queuedPhotos]
  );

  // Classify queued items so every platform gets 100% honest deletion copy & behavior
  const queueKinds = useMemo(() => {
    let demoCount = 0;
    let driveCount = 0;
    let diskCount = 0;
    let browserLocalCount = 0;
    for (const p of queuedPhotos) {
      if (p.filePath.startsWith("demo://")) demoCount += 1;
      else if (extractGoogleDriveFileId(p)) driveCount += 1;
      else if (isDesktop && !p.filePath.startsWith("browser://")) diskCount += 1;
      else browserLocalCount += 1;
    }
    return { demoCount, driveCount, diskCount, browserLocalCount };
  }, [isDesktop, queuedPhotos]);

  const deletablePhotos = useMemo(
    () =>
      queuedPhotos.filter(
        (p) =>
          p.filePath.startsWith("demo://") ||
          Boolean(extractGoogleDriveFileId(p)) ||
          (isDesktop && !p.filePath.startsWith("browser://"))
      ),
    [isDesktop, queuedPhotos]
  );
  const deletableBytes = useMemo(
    () => deletablePhotos.reduce((acc, p) => acc + Math.max(0, p.fileSize || 0), 0),
    [deletablePhotos]
  );

  const hasDeletableItems = deletablePhotos.length > 0;
  const hasBrowserLocalItems = queueKinds.browserLocalCount > 0;

  const osTrashName = useMemo(() => {
    if (typeof navigator !== "undefined" && /win/i.test(navigator.platform || navigator.userAgent)) {
      return "Recycle Bin";
    }
    return "Trash";
  }, []);

  const primaryDestinationLabel = useMemo(() => {
    if (queueKinds.demoCount === queuedPhotos.length && queueKinds.demoCount > 0) {
      return "Sample Trash (Demo)";
    }
    if (queueKinds.diskCount > 0 && queueKinds.driveCount > 0) {
      return `${osTrashName} & Google Drive Trash`;
    }
    if (queueKinds.driveCount > 0) return "Google Drive Trash";
    if (queueKinds.diskCount > 0) return osTrashName;
    return "Trash Checklist";
  }, [osTrashName, queueKinds, queuedPhotos.length]);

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
    if (queuedPhotos.length === 0) return;
    const lines = queuedPhotos.map(
      (p) => `${p.fileName}${p.fileSize > 0 ? ` (${formatFileSize(p.fileSize)})` : ""}`
    );
    const text = `DarkKnight Trash Checklist (${queuedPhotos.length} photos · ${formatFileSize(totalTrashBytes)}):\n${lines.join("\n")}`;
    try {
      await navigator.clipboard.writeText(text);
      showToast(
        "Trash checklist copied",
        `${queuedPhotos.length} filenames ready to search & delete in your Photos app`,
        "success"
      );
    } catch {
      showToast("Copy unavailable", `${queuedPhotos.length} photos staged in Trash`, "info");
    }
  };

  const handleExecuteTrash = async () => {
    if (busy || queuedPhotos.length === 0 || !backend.trashPhotos) return;
    setConfirmOpen(false);
    setBusy(true);
    try {
      // Request incremental Google Drive write scope strictly inside user click if Drive files are queued
      if (queueKinds.driveCount > 0 && !hasGoogleDriveTrashScope()) {
        const cid = getGoogleWebClientId();
        if (!cid) {
          showToast(
            "Google App ID needed",
            "Configure Google Sign-In in Setup to move Google Drive files to Drive Trash.",
            "error"
          );
          return;
        }
        await signInForGoogleDriveTrash(cid);
      }

      // Cancel any conflicting pending Outbox deliveries before trashing backing files
      const outboxByPhoto = getOutboxSnapshot().byPhotoId;
      const targetIds = queuedPhotos
        .filter(
          (p) =>
            p.filePath.startsWith("demo://") ||
            Boolean(extractGoogleDriveFileId(p)) ||
            (isDesktop && !p.filePath.startsWith("browser://"))
        )
        .map((p) => p.id);

      for (const id of targetIds) {
        if (outboxByPhoto.has(id)) removeOutboxItem(id);
      }

      const result = await backend.trashPhotos(targetIds);
      if (result.trashedIds.length > 0) {
        unstageFromCleanupTrash(result.trashedIds);
        await bridgeRef.current.refreshCatalog();
        setCelebration({
          count: result.trashedIds.length,
          freedBytes: result.freedBytes,
          destinationLabel: primaryDestinationLabel,
        });
      }

      if (result.failed.length > 0) {
        const firstErr = result.failed[0]?.error ?? "Some files could not be trashed";
        showToast(
          result.trashedIds.length > 0
            ? `Moved ${result.trashedIds.length} to Trash · ${result.failed.length} skipped`
            : "Could not move to Trash",
          firstErr,
          result.trashedIds.length > 0 ? "info" : "error"
        );
      } else if (result.trashedIds.length > 0) {
        showToast(
          `Moved ${result.trashedIds.length} to ${primaryDestinationLabel}`,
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
            {formatFileSize(totalTrashBytes)}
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
              ) : queueKinds.driveCount > 0 && queueKinds.diskCount === 0 ? (
                <Cloud size={14} />
              ) : (
                <Trash2 size={14} />
              )}
              <span>
                {queueKinds.demoCount === deletablePhotos.length
                  ? `Move ${deletablePhotos.length} Sample Photos to Trash`
                  : `Move ${deletablePhotos.length} to ${primaryDestinationLabel}`}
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
              <span>Copy Trash List ({queueKinds.browserLocalCount})</span>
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

      {confirmOpen && (
        <div
          className="cmd-palette-backdrop"
          data-testid="trash-confirm-modal"
          role="dialog"
          aria-modal="true"
          aria-label="Confirm Move to Trash"
          onClick={(e) => {
            if (e.target === e.currentTarget) setConfirmOpen(false);
          }}
        >
          <div className="trash-confirm-card">
            <div className="trash-confirm-head">
              <Trash2 size={20} className="trash-confirm-icon" />
              <h3>
                Move {deletablePhotos.length} {deletablePhotos.length === 1 ? "photo" : "photos"} to{" "}
                {primaryDestinationLabel}?
              </h3>
            </div>
            <p className="trash-confirm-body">
              {queueKinds.demoCount === deletablePhotos.length ? (
                <>
                  This removes <strong>{deletablePhotos.length} sample demo photos</strong> (
                  {formatFileSize(deletableBytes)}) from the preview session. No real files are
                  touched.
                </>
              ) : (
                <>
                  This will move <strong>{deletablePhotos.length} files</strong> (
                  <strong>{formatFileSize(deletableBytes)}</strong>) into{" "}
                  <strong>{primaryDestinationLabel}</strong> — never permanently deleted. You can
                  still recover them from {primaryDestinationLabel} if needed.
                  {hasBrowserLocalItems && (
                    <>
                      {" "}
                      ({queueKinds.browserLocalCount} browser-picked device{" "}
                      {queueKinds.browserLocalCount === 1 ? "photo" : "photos"} will remain in the
                      checklist.)
                    </>
                  )}
                </>
              )}
            </p>
            <ul className="trash-confirm-preview">
              {deletablePhotos.slice(0, 5).map((p) => (
                <li key={p.id}>
                  <span>{p.fileName}</span>
                  <span className="tabular-nums">{formatFileSize(p.fileSize)}</span>
                </li>
              ))}
              {deletablePhotos.length > 5 && (
                <li className="is-more">+ {deletablePhotos.length - 5} more files…</li>
              )}
            </ul>
            <div className="trash-confirm-actions">
              <button
                type="button"
                className="dk-btn dk-btn-secondary"
                data-testid="btn-trash-confirm-cancel"
                onClick={() => setConfirmOpen(false)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="dk-btn dk-btn-danger"
                data-testid="btn-trash-confirm-ok"
                disabled={busy}
                onClick={() => void handleExecuteTrash()}
              >
                <Trash2 size={14} />
                <span>Move to {primaryDestinationLabel}</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
};
