import React, { useEffect, useRef, useState } from "react";
import {
  CheckCircle2,
  Cloud,
  CloudDownload,
  FolderOpen,
  HardDrive,
  Loader2,
  RefreshCw,
  Sparkles,
  X,
} from "lucide-react";
import type { GooglePhotosPickerSession } from "../types/ipc";
import { useCatalog, useUi } from "../store/useDarkKnightStore";
import { useStoreInternals } from "../store/UiContext";
import { useCloudPublish } from "../store/CloudPublishContext";
import { applyDiscardMemoryToImportedPhotos } from "../services/discardMemory";
import {
  DriveMediaFile,
  downloadDriveFileAsFile,
  listDriveImageFiles,
} from "../services/googleDriveWebImport";

export interface ImportSourcesHubModalProps {
  isOpen: boolean;
  onClose: () => void;
  onTriggerBrowserFiles: () => void;
}

export const ImportSourcesHubModal: React.FC<ImportSourcesHubModalProps> = ({
  isOpen,
  onClose,
  onTriggerBrowserFiles,
}) => {
  const { isDesktop, setActiveModule, showToast } = useUi();
  const { importFolderFlow, importBrowserFiles, loadDemoGallery } = useCatalog();
  const { backend, bridgeRef } = useStoreInternals();
  const {
    cloudSettings,
    authStatus,
    openPublishModal,
    refreshCloudState,
  } = useCloudPublish();

  const [busyCard, setBusyCard] = useState<"photos" | "drive" | "local" | null>(
    null
  );
  const [statusNote, setStatusNote] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Desktop Google Photos Picker live session state
  const [pickerSession, setPickerSession] =
    useState<GooglePhotosPickerSession | null>(null);
  const [importingPicker, setImportingPicker] = useState(false);
  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const importingPickerRef = useRef(false);
  const openEpochRef = useRef(0);
  const mountedRef = useRef(true);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // Web/iPhone Google Drive CORS state (token kept strictly in RAM, never persisted!)
  const [driveFolderName, setDriveFolderName] = useState("image.canon");
  const [driveAccessToken, setDriveAccessToken] = useState("");
  const [driveFiles, setDriveFiles] = useState<DriveMediaFile[]>([]);
  const [driveUpgradedCount, setDriveUpgradedCount] = useState(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      openEpochRef.current += 1;
      if (pollTimerRef.current) clearTimeout(pollTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!isOpen) {
      openEpochRef.current += 1;
      if (pollTimerRef.current) {
        clearTimeout(pollTimerRef.current);
        pollTimerRef.current = null;
      }
      importingPickerRef.current = false;
      setImportingPicker(false);
      setBusyCard(null);
      setPickerSession(null);
      setStatusNote(null);
      setErrorMsg(null);
      setDriveAccessToken("");
      setDriveFiles([]);
      setDriveUpgradedCount(0);
      return;
    }
    void refreshCloudState();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onCloseRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isOpen, refreshCloudState]);

  if (!isOpen) return null;

  const isEpochCurrent = (epoch: number) =>
    mountedRef.current && openEpochRef.current === epoch;

  const finishDesktopPickerImport = async (sessionId: string, epoch: number) => {
    if (typeof backend.importGooglePhotosPickerSession !== "function") return;
    if (importingPickerRef.current || !isEpochCurrent(epoch)) return;
    if (pollTimerRef.current) {
      clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    importingPickerRef.current = true;
    setImportingPicker(true);
    setBusyCard("photos");
    setStatusNote("Importing selected Google Photos & checking Drive Vault for .CR3...");
    setErrorMsg(null);
    try {
      const res = await backend.importGooglePhotosPickerSession(sessionId);
      if (res.photos.length > 0) {
        await applyDiscardMemoryToImportedPhotos(res.photos, backend);
      }
      await bridgeRef.current.refreshCatalog();
      window.dispatchEvent(new Event("dk-cache-poll"));
      if (!isEpochCurrent(epoch)) return;
      setPickerSession(null);
      setActiveModule("inbox");
      const rawNote =
        res.upgradedToRawCount > 0
          ? `${res.upgradedToRawCount} auto-upgraded to 14-bit .CR3 RAW`
          : `${res.totalPicked} picked`;
      showToast(
        `Imported ${res.importedCount} photo${res.importedCount === 1 ? "" : "s"} from Google Photos`,
        rawNote,
        "success"
      );
      onCloseRef.current();
    } catch (err) {
      if (isEpochCurrent(epoch)) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      }
    } finally {
      importingPickerRef.current = false;
      if (isEpochCurrent(epoch)) {
        setImportingPicker(false);
        setBusyCard(null);
        setStatusNote(null);
      }
    }
  };

  const schedulePickerPoll = (session: GooglePhotosPickerSession, epoch: number) => {
    if (!isEpochCurrent(epoch)) return;
    if (pollTimerRef.current) clearTimeout(pollTimerRef.current);
    pollTimerRef.current = setTimeout(async () => {
      if (!isEpochCurrent(epoch)) return;
      if (typeof backend.pollGooglePhotosPickerSession !== "function") return;
      try {
        const updated = await backend.pollGooglePhotosPickerSession(session.sessionId);
        if (!isEpochCurrent(epoch)) return;
        setPickerSession(updated);
        if (updated.mediaItemsSet) {
          await finishDesktopPickerImport(updated.sessionId, epoch);
        } else {
          schedulePickerPoll(updated, epoch);
        }
      } catch (err) {
        if (isEpochCurrent(epoch)) {
          setErrorMsg(err instanceof Error ? err.message : String(err));
          setBusyCard(null);
        }
      }
    }, Math.max(1800, session.pollIntervalMs || 3000));
  };

  const handleStartGooglePhotosPicker = async () => {
    if (!isDesktop || !authStatus?.connected) {
      onCloseRef.current();
      openPublishModal();
      return;
    }
    if (typeof backend.createGooglePhotosPickerSession !== "function") return;
    const epoch = openEpochRef.current;
    setBusyCard("photos");
    setErrorMsg(null);
    setStatusNote("Opening Google Photos Picker in your browser...");
    try {
      const session = await backend.createGooglePhotosPickerSession(true);
      if (!isEpochCurrent(epoch)) return;
      setPickerSession(session);
      setStatusNote(
        "Select photos in Google Photos and click Done — DarkKnight is waiting..."
      );
      schedulePickerPoll(session, epoch);
    } catch (err) {
      if (isEpochCurrent(epoch)) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
        setBusyCard(null);
      }
    }
  };

  const handleDesktopVaultSync = async () => {
    if (typeof backend.syncDriveVaultFolder !== "function") return;
    const epoch = openEpochRef.current;
    setBusyCard("drive");
    setErrorMsg(null);
    try {
      const currentSettings =
        cloudSettings ??
        (typeof backend.getCloudSettings === "function"
          ? await backend.getCloudSettings()
          : null);
      if (!isEpochCurrent(epoch)) return;
      if (!currentSettings?.vaultFolder) {
        const chosen = await backend.pickImportFolder();
        if (!chosen || !isEpochCurrent(epoch)) return;
        if (typeof backend.saveCloudSettings === "function") {
          await backend.saveCloudSettings({
            vaultFolder: chosen,
            autoSyncVaultOnStartup: currentSettings?.autoSyncVaultOnStartup ?? true,
            autoWriteXmpOnPublish: currentSettings?.autoWriteXmpOnPublish ?? true,
            googleClientId: currentSettings?.googleClientId ?? null,
            defaultAlbumTitle: currentSettings?.defaultAlbumTitle ?? "DarkKnight",
            defaultPublishFormat:
              currentSettings?.defaultPublishFormat ?? "ultraHdrJpeg",
          });
          await refreshCloudState();
        }
      }
      if (!isEpochCurrent(epoch)) return;
      const res = await backend.syncDriveVaultFolder();
      if (res.photos.length > 0) {
        await applyDiscardMemoryToImportedPhotos(res.photos, backend);
      }
      await bridgeRef.current.refreshCatalog();
      window.dispatchEvent(new Event("dk-cache-poll"));
      if (!isEpochCurrent(epoch)) return;
      setActiveModule("inbox");
      showToast(
        res.importedCount > 0
          ? `Synced ${res.importedCount} new photo${res.importedCount === 1 ? "" : "s"} from Drive Vault`
          : "Google Drive Vault is already up to date",
        currentSettings?.vaultFolder ?? undefined,
        "success"
      );
      onCloseRef.current();
    } catch (err) {
      if (isEpochCurrent(epoch)) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (isEpochCurrent(epoch)) setBusyCard(null);
    }
  };

  const handleWebDriveScan = async () => {
    if (!driveAccessToken.trim()) {
      setErrorMsg("Paste a Google Drive OAuth access token (drive.readonly) to browse.");
      return;
    }
    const epoch = openEpochRef.current;
    setBusyCard("drive");
    setErrorMsg(null);
    try {
      const res = await listDriveImageFiles({
        accessToken: driveAccessToken,
        folderName: driveFolderName,
        preferRaw: true,
      });
      if (!isEpochCurrent(epoch)) return;
      setDriveFiles(res.files);
      setDriveUpgradedCount(res.upgradedCount);
      if (driveFolderName.trim() && !res.folderMatched) {
        setErrorMsg(
          `Folder "${driveFolderName.trim()}" was not found in your Google Drive. Clear the folder box to scan recent Drive photos.`
        );
        setStatusNote(null);
      } else if (res.files.length === 0) {
        setStatusNote(`No RAW/JPEG images found in "${driveFolderName || "My Drive"}".`);
      } else {
        setStatusNote(
          `Found ${res.files.length} photo${res.files.length === 1 ? "" : "s"} (${res.files.filter((f) => f.isCr3).length} .CR3 RAWs)`
        );
      }
    } catch (err) {
      if (isEpochCurrent(epoch)) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (isEpochCurrent(epoch)) setBusyCard(null);
    }
  };

  const handleWebDriveImport = async () => {
    if (driveFiles.length === 0 || !driveAccessToken.trim()) return;
    const epoch = openEpochRef.current;
    setBusyCard("drive");
    setErrorMsg(null);
    try {
      const toImport = driveFiles.slice(0, 20);
      const downloaded: File[] = [];
      for (let i = 0; i < toImport.length; i += 1) {
        if (!isEpochCurrent(epoch)) return;
        setStatusNote(`Downloading ${i + 1}/${toImport.length}: ${toImport[i].name}...`);
        const file = await downloadDriveFileAsFile(toImport[i], driveAccessToken);
        downloaded.push(file);
      }
      if (!isEpochCurrent(epoch)) return;
      await importBrowserFiles(downloaded);
      if (!isEpochCurrent(epoch)) return;
      setActiveModule("inbox");
      showToast(
        `Imported ${downloaded.length} photo${downloaded.length === 1 ? "" : "s"} from Google Drive`,
        driveUpgradedCount > 0 ? `${driveUpgradedCount} paired with .CR3 RAW` : undefined,
        "success"
      );
      onCloseRef.current();
    } catch (err) {
      if (isEpochCurrent(epoch)) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (isEpochCurrent(epoch)) {
        setBusyCard(null);
        setStatusNote(null);
      }
    }
  };

  const handleLocalImport = async () => {
    if (isDesktop) {
      setBusyCard("local");
      try {
        await importFolderFlow();
        setActiveModule("inbox");
        onClose();
      } finally {
        if (mountedRef.current) setBusyCard(null);
      }
      return;
    }
    onClose();
    onTriggerBrowserFiles();
  };

  return (
    <div
      className="modal-backdrop"
      data-testid="import-hub-modal"
      role="dialog"
      aria-modal="true"
      aria-label="Import Photos"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="modal-card import-hub-card">
        <div className="modal-header">
          <div className="import-hub-title-group">
            <CloudDownload size={17} />
            <h3>Import Photos to Inbox</h3>
          </div>
          <button
            type="button"
            className="modal-close-btn"
            data-testid="btn-close-import-hub"
            onClick={onClose}
            aria-label="Close Import Hub"
          >
            <X size={16} />
          </button>
        </div>

        <p className="import-hub-subtitle">
          Every imported photo is automatically enhanced before review, kept strictly
          chronological, and prefers 14-bit <code>.CR3</code> RAW whenever available.
        </p>

        {errorMsg && (
          <div className="import-hub-banner is-error" role="alert">
            {errorMsg}
          </div>
        )}
        {statusNote && (
          <div className="import-hub-banner is-info" data-testid="import-hub-status">
            {busyCard && <Loader2 size={13} className="spin" />}
            <span>{statusNote}</span>
          </div>
        )}

        <div className="import-hub-grid">
          {/* Card 1: Google Photos Picker API */}
          <section
            className="import-source-card"
            data-testid="import-card-google-photos"
          >
            <div className="import-source-head">
              <Cloud size={18} className="import-source-icon is-photos" />
              <span className="import-source-badge">Auto .CR3 Upgrade</span>
            </div>
            <h4>Google Photos</h4>
            <p>
              Pick recent shots via the official Google Photos Picker. Matches against
              your Drive Vault to import 14-bit <code>.CR3</code> RAWs when present.
            </p>
            <div className="import-source-actions">
              {pickerSession ? (
                <button
                  type="button"
                  data-testid="btn-import-picker-now"
                  className="dk-btn dk-btn-primary"
                  disabled={importingPicker}
                  onClick={() =>
                    void finishDesktopPickerImport(
                      pickerSession.sessionId,
                      openEpochRef.current
                    )
                  }
                >
                  <CheckCircle2 size={14} />
                  <span>{importingPicker ? "Importing..." : "Import Selected"}</span>
                </button>
              ) : (
                <button
                  type="button"
                  data-testid="btn-import-google-photos"
                  className="dk-btn dk-btn-primary"
                  disabled={busyCard !== null}
                  onClick={() => void handleStartGooglePhotosPicker()}
                >
                  <CloudDownload size={14} />
                  <span>
                    {isDesktop
                      ? authStatus?.connected
                        ? "Open Google Photos Picker"
                        : "Connect Google Photos"
                      : "Setup Cloudflare Proxy"}
                  </span>
                </button>
              )}
            </div>
          </section>

          {/* Card 2: Google Drive / image.canon RAWs */}
          <section
            className="import-source-card"
            data-testid="import-card-google-drive"
          >
            <div className="import-source-head">
              <HardDrive size={18} className="import-source-icon is-drive" />
              <span className="import-source-badge is-raw">Prefers .CR3 RAW</span>
            </div>
            <h4>Google Drive / image.canon</h4>
            {isDesktop ? (
              <>
                <p>
                  Pulls new 14-bit <code>.CR3</code> RAWs directly from your mounted
                  Google Drive Negative Vault — originals stay untouched.
                </p>
                {cloudSettings?.vaultFolder && (
                  <div className="import-vault-path truncate">
                    {cloudSettings.vaultFolder}
                  </div>
                )}
                <div className="import-source-actions">
                  <button
                    type="button"
                    data-testid="btn-import-drive-sync"
                    className="dk-btn dk-btn-primary"
                    disabled={busyCard !== null}
                    onClick={() => void handleDesktopVaultSync()}
                  >
                    <RefreshCw size={14} className={busyCard === "drive" ? "spin" : ""} />
                    <span>
                      {cloudSettings?.vaultFolder
                        ? "Sync Drive Vault Now"
                        : "Link Drive Vault Folder"}
                    </span>
                  </button>
                </div>
              </>
            ) : (
              <>
                <p>
                  Direct browser-CORS Drive import (zero server). Deduplicates RAW+JPEG
                  pairs to pull <code>.CR3</code> originals straight to iPhone/web.
                </p>
                <div className="import-drive-inputs">
                  <input
                    type="text"
                    className="dk-input"
                    data-testid="input-drive-folder"
                    value={driveFolderName}
                    onChange={(e) => setDriveFolderName(e.target.value)}
                    placeholder="Folder name (e.g. image.canon)"
                    aria-label="Google Drive folder name"
                  />
                  <input
                    type="password"
                    className="dk-input"
                    data-testid="input-drive-token"
                    autoComplete="off"
                    spellCheck={false}
                    value={driveAccessToken}
                    onChange={(e) => setDriveAccessToken(e.target.value)}
                    placeholder="Google Drive OAuth token (RAM only)"
                    aria-label="Google Drive access token"
                  />
                </div>
                <div className="import-source-actions">
                  <button
                    type="button"
                    data-testid="btn-scan-web-drive"
                    className="dk-btn dk-btn-secondary"
                    disabled={busyCard !== null}
                    onClick={() => void handleWebDriveScan()}
                  >
                    <RefreshCw size={13} />
                    <span>Scan Drive</span>
                  </button>
                  {driveFiles.length > 0 && (
                    <button
                      type="button"
                      data-testid="btn-import-web-drive"
                      className="dk-btn dk-btn-primary"
                      disabled={busyCard !== null}
                      onClick={() => void handleWebDriveImport()}
                    >
                      <CloudDownload size={13} />
                      <span>Import {Math.min(20, driveFiles.length)}</span>
                    </button>
                  )}
                </div>
              </>
            )}
          </section>

          {/* Card 3: Local Folder / iPhone Photos */}
          <section className="import-source-card" data-testid="import-card-local">
            <div className="import-source-head">
              <FolderOpen size={18} className="import-source-icon is-local" />
              <span className="import-source-badge">Instant Offline</span>
            </div>
            <h4>{isDesktop ? "Local Folder / SD Card" : "Device / iPhone Photos"}</h4>
            <p>
              Import Canon <code>.CR3</code>, DNG, HEIC, or JPEG files directly from
              your {isDesktop ? "disk or camera card" : "iPhone Photos or Files app"}.
            </p>
            <div className="import-source-actions">
              <button
                type="button"
                data-testid="btn-import-local-source"
                className="dk-btn dk-btn-primary"
                disabled={busyCard !== null}
                onClick={() => void handleLocalImport()}
              >
                <FolderOpen size={14} />
                <span>{isDesktop ? "Choose Folder" : "Pick Photos / .CR3"}</span>
              </button>
              {!isDesktop && (
                <button
                  type="button"
                  data-testid="btn-import-hub-demo"
                  className="dk-btn dk-btn-secondary"
                  disabled={busyCard !== null}
                  onClick={async () => {
                    await loadDemoGallery();
                    setActiveModule("inbox");
                    onClose();
                  }}
                >
                  <Sparkles size={13} />
                  <span>Demo</span>
                </button>
              )}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
};
