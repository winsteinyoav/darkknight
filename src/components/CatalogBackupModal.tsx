import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Archive, CheckCircle2, Download, FileCode2, ShieldAlert, Upload, X,
} from "lucide-react";
import { useCatalog, useUi } from "../store/useDarkKnightStore";
import { useStoreInternals } from "../store/UiContext";
import { INITIAL_FILTERS } from "../store/storeTypes";

type StatusTone = "idle" | "success" | "error" | "info";
interface ModalStatus { tone: StatusTone; text: string; }

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.round(bytes))} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function downloadTextFile(content: string, fileName: string, mimeType: string): void {
  if (typeof document === "undefined" || typeof Blob === "undefined" || typeof URL?.createObjectURL !== "function") return;
  try {
    const url = URL.createObjectURL(new Blob([content], { type: mimeType }));
    const link = document.createElement("a");
    link.href = url;
    link.download = fileName;
    link.style.display = "none";
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(() => { try { URL.revokeObjectURL(url); } catch { /* ignore */ } }, 1000);
  } catch { /* ignore non-browser download failures */ }
}

async function readFileAsText(file: File): Promise<string> {
  if (typeof file.text === "function") return file.text();
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(new Error("Failed to read selected catalog backup file"));
    reader.readAsText(file);
  });
}

export const CatalogBackupModal: React.FC = () => {
  const { isDesktop, catalogBackupModalOpen, setCatalogBackupModalOpen, showToast } = useUi();
  const { allPhotos, selectedPhotoIds } = useCatalog();
  const { backend, bridgeRef } = useStoreInternals();

  const [busyAction, setBusyAction] = useState<null | "backup" | "restore" | "xmp">(null);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [status, setStatus] = useState<ModalStatus>({ tone: "idle", text: "" });
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const closeModal = useCallback(() => setCatalogBackupModalOpen(false), [setCatalogBackupModalOpen]);

  useEffect(() => {
    if (!catalogBackupModalOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.preventDefault(); closeModal(); }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [catalogBackupModalOpen, closeModal]);

  const xmpTargetIds = useMemo(
    () => (selectedPhotoIds.length >= 2 ? selectedPhotoIds : allPhotos.map((p) => p.id)),
    [selectedPhotoIds, allPhotos]
  );

  if (!catalogBackupModalOpen) return null;
  const isBusy = busyAction !== null;

  const handleExportBackup = async () => {
    if (isBusy) return;
    setBusyAction("backup");
    try {
      await bridgeRef.current.flushPendingEdits();
      const res = await backend.backupCatalog();
      if (res.payloadJson) {
        downloadTextFile(res.payloadJson, res.backupPath, "application/json;charset=utf-8");
      }
      const verified = res.verifiedOk ? "Verified OK" : "Unverified";
      const summary = `Catalog backup ${verified} — ${res.photoCount} photo${res.photoCount === 1 ? "" : "s"} (${formatBytes(res.fileSize)}) saved to ${res.backupPath}`;
      setStatus({ tone: "success", text: summary });
      showToast("Catalog backup verified", summary, "success");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setStatus({ tone: "error", text: `Backup failed: ${msg}` });
      showToast("Catalog backup failed", msg, "error");
    } finally {
      setBusyAction(null);
    }
  };

  const handleRestoreBackup = async () => {
    if (isBusy) return;
    setBusyAction("restore");
    try {
      let sourcePayload: string;
      if (isDesktop && !selectedFile) {
        const { open } = await import("@tauri-apps/plugin-dialog");
        const picked = await open({
          directory: false,
          multiple: false,
          title: "Select Catalog Backup File",
          filters: [{ name: "DarkKnight Catalog Backup", extensions: ["db", "json"] }],
        });
        if (typeof picked !== "string" || picked.trim().length === 0) {
          setBusyAction(null);
          return;
        }
        sourcePayload = picked.trim();
      } else {
        if (!selectedFile) {
          setStatus({ tone: "error", text: "Please select a .dkcatalog.json backup file first." });
          setBusyAction(null);
          return;
        }
        sourcePayload = await readFileAsText(selectedFile);
      }

      const prevPhotoIds = allPhotos.map((p) => p.id);
      const res = await backend.restoreCatalog(sourcePayload);

      bridgeRef.current.clearPreviewEdits();
      for (const pid of prevPhotoIds) {
        bridgeRef.current.clearPendingEditsForPhoto(pid);
        bridgeRef.current.evictPhotoHistory(pid);
      }
      await Promise.all([
        bridgeRef.current.refreshCatalog(INITIAL_FILTERS),
        bridgeRef.current.refreshPresets(),
        bridgeRef.current.refreshKeywords(),
        bridgeRef.current.refreshSmartCollections(),
      ]);

      setSelectedFile(null);
      if (fileInputRef.current) fileInputRef.current.value = "";
      const summary = `Restored ${res.photoCount} photo${res.photoCount === 1 ? "" : "s"} from backup cleanly.`;
      setStatus({ tone: "success", text: summary });
      showToast("Catalog restored", summary, "success");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setStatus({ tone: "error", text: `Restore rejected: ${msg}` });
      showToast("Catalog restore failed", msg, "error");
    } finally {
      setBusyAction(null);
    }
  };

  const handleExportBatchXmp = async () => {
    if (isBusy || xmpTargetIds.length === 0) return;
    setBusyAction("xmp");
    try {
      await bridgeRef.current.flushPendingEdits();
      const res = await backend.exportXmpSidecarsBatch(xmpTargetIds);
      if (res.bundleText) {
        const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, "");
        const fileName =
          res.succeededCount === 1 && res.items[0]?.xmpPath
            ? res.items[0].xmpPath
            : `darkknight-xmp-sidecars-${stamp}.xmp.txt`;
        downloadTextFile(res.bundleText, fileName, "application/rdf+xml;charset=utf-8");
      }
      const summary = `Exported ${res.succeededCount} of ${res.totalCount} XMP sidecar${res.totalCount === 1 ? "" : "s"}${res.failedCount > 0 ? ` (${res.failedCount} failed)` : ""}.`;
      const tone: StatusTone = res.failedCount > 0 ? "info" : "success";
      setStatus({ tone, text: summary });
      showToast("Batch XMP sidecars exported", summary, tone);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setStatus({ tone: "error", text: `Batch XMP export failed: ${msg}` });
      showToast("Batch XMP export failed", msg, "error");
    } finally {
      setBusyAction(null);
    }
  };

  const xmpScopeLabel =
    selectedPhotoIds.length >= 2
      ? `${selectedPhotoIds.length} selected photos`
      : `all ${allPhotos.length} catalog photo${allPhotos.length === 1 ? "" : "s"}`;

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="catalog-backup-modal-title"
      onClick={(e) => { if (e.target === e.currentTarget && !isBusy) closeModal(); }}
    >
      <div className="modal-card modal-card-backup" data-testid="catalog-backup-modal">
        <div className="modal-header">
          <h2 id="catalog-backup-modal-title" className="modal-title">
            <Archive size={16} />
            <span>Catalog Backup &amp; XMP Sidecars</span>
          </h2>
          <button
            type="button"
            data-testid="btn-close-catalog-backup"
            className="modal-close-btn"
            onClick={closeModal}
            disabled={isBusy}
            aria-label="Close catalog backup modal"
          >
            <X size={16} />
          </button>
        </div>

        <div className="modal-body">
          {status.text && (
            <div
              data-testid="catalog-backup-status"
              data-status={status.tone}
              className={`backup-status-banner is-${status.tone}`}
              role={status.tone === "error" ? "alert" : "status"}
            >
              {status.tone === "error" ? (
                <ShieldAlert size={14} className="backup-status-icon" />
              ) : (
                <CheckCircle2 size={14} className="backup-status-icon" />
              )}
              <span>{status.text}</span>
            </div>
          )}

          <section className="backup-section-card">
            <div className="backup-section-header">
              <Download size={14} />
              <h3>Backup Catalog</h3>
              <span className="backup-count-pill tabular-nums">{allPhotos.length} photos</span>
            </div>
            <p className="backup-section-desc">
              {isDesktop
                ? "Create an atomic SQLite VACUUM INTO snapshot verified with PRAGMA quick_check."
                : "Export a verified .dkcatalog.json snapshot containing all photos, Develop edits, ratings, flags, keywords, collections, snapshots, and custom presets."}
            </p>
            <div className="backup-section-actions">
              <button
                type="button"
                data-testid="btn-export-catalog-backup"
                className="dk-btn dk-btn-primary"
                disabled={isBusy}
                onClick={() => void handleExportBackup()}
              >
                <Download size={13} />
                <span>{busyAction === "backup" ? "Verifying Backup..." : "Export Verified Backup"}</span>
              </button>
            </div>
          </section>

          <section className="backup-section-card">
            <div className="backup-section-header">
              <Upload size={14} />
              <h3>Restore Catalog</h3>
            </div>
            <p className="backup-section-desc">
              Validate and restore a saved catalog backup. Corrupt or invalid files are rejected automatically without altering your live catalog.
            </p>
            <div className="backup-file-row">
              <input
                ref={fileInputRef}
                type="file"
                data-testid="input-restore-catalog-file"
                className="backup-file-input"
                accept=".json,.dkcatalog.json"
                disabled={isBusy}
                aria-label="Choose catalog backup file to restore"
                onChange={(e) => setSelectedFile(e.target.files?.[0] ?? null)}
              />
            </div>
            <div className="backup-section-actions">
              <button
                type="button"
                data-testid="btn-restore-catalog-backup"
                className="dk-btn dk-btn-secondary"
                disabled={isBusy || (!isDesktop && !selectedFile)}
                onClick={() => void handleRestoreBackup()}
              >
                <Upload size={13} />
                <span>{busyAction === "restore" ? "Validating & Restoring..." : "Restore Catalog Backup"}</span>
              </button>
            </div>
          </section>

          <section className="backup-section-card">
            <div className="backup-section-header">
              <FileCode2 size={14} />
              <h3>Batch XMP Sidecars</h3>
              <span className="backup-count-pill tabular-nums">
                {xmpTargetIds.length} target{xmpTargetIds.length === 1 ? "" : "s"}
              </span>
            </div>
            <p className="backup-section-desc">
              Write Adobe Camera Raw compatible RDF/XMP sidecars for <strong>{xmpScopeLabel}</strong> while leaving original image files untouched.
            </p>
            <div className="backup-section-actions">
              <button
                type="button"
                data-testid="btn-export-batch-xmp"
                className="dk-btn dk-btn-secondary"
                disabled={isBusy || xmpTargetIds.length === 0}
                onClick={() => void handleExportBatchXmp()}
              >
                <FileCode2 size={13} />
                <span>{busyAction === "xmp" ? "Exporting Sidecars..." : `Export Batch XMP (${xmpTargetIds.length})`}</span>
              </button>
            </div>
          </section>
        </div>

        <div className="modal-footer">
          <button type="button" className="dk-btn dk-btn-ghost" onClick={closeModal} disabled={isBusy}>
            Done
          </button>
        </div>
      </div>
    </div>
  );
};
