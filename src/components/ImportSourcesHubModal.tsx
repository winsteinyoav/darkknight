import React, { useEffect, useRef, useState } from "react";
import { CloudDownload, Loader2, X } from "lucide-react";
import type { GooglePhotosPickerSession } from "../types/ipc";
import { ImportSourceCards } from "./ImportSourceCards";
import { useCatalog, useUi } from "../store/useDarkKnightStore";
import { useStoreInternals } from "../store/UiContext";
import { useCloudPublish } from "../store/CloudPublishContext";
import { applyDiscardMemoryToImportedPhotos } from "../services/discardMemory";
import {
  DriveMediaFile,
  downloadDriveFileAsFile,
  listDriveImageFiles,
} from "../services/googleDriveWebImport";
import {
  createWebPickerSession,
  downloadWebPickerItemAsFile,
  getCloudflareProxyUrl,
  isAllowedGooglePickerUri,
  listWebPickerItems,
  pollWebPickerSession,
} from "../services/cloudflareBridge";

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
  const backdropMouseDownRef = useRef(false);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const prevFocusRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // Web/iPhone Google Drive CORS & Cloudflare Picker state (tokens kept strictly in RAM!)
  const [cfProxyUrl, setCfProxyUrl] = useState("");
  const [webPhotosToken, setWebPhotosToken] = useState("");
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
      setWebPhotosToken("");
      setDriveAccessToken("");
      setDriveFiles([]);
      setDriveUpgradedCount(0);
      prevFocusRef.current?.focus?.();
      prevFocusRef.current = null;
      return;
    }
    prevFocusRef.current = document.activeElement as HTMLElement | null;
    setCfProxyUrl(getCloudflareProxyUrl());
    void refreshCloudState();
    const raf = requestAnimationFrame(() => closeBtnRef.current?.focus());
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (!importingPickerRef.current) onCloseRef.current();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("keydown", onKey, true);
    };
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

  const cancelActivePicker = () => {
    if (pollTimerRef.current) {
      clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    openEpochRef.current += 1;
    importingPickerRef.current = false;
    setImportingPicker(false);
    setPickerSession(null);
    setBusyCard(null);
    setStatusNote(null);
  };

  const schedulePickerPoll = (session: GooglePhotosPickerSession, epoch: number) => {
    if (!isEpochCurrent(epoch) || importingPickerRef.current) return;
    if (pollTimerRef.current) clearTimeout(pollTimerRef.current);
    pollTimerRef.current = setTimeout(async () => {
      if (!isEpochCurrent(epoch) || importingPickerRef.current) return;
      if (typeof backend.pollGooglePhotosPickerSession !== "function") return;
      try {
        const updated = await backend.pollGooglePhotosPickerSession(session.sessionId);
        if (!isEpochCurrent(epoch) || importingPickerRef.current) return;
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

  const finishWebPickerImport = async (sessionId: string, epoch: number) => {
    if (!cfProxyUrl || !webPhotosToken.trim()) return;
    if (importingPickerRef.current || !isEpochCurrent(epoch)) return;
    if (pollTimerRef.current) {
      clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    importingPickerRef.current = true;
    setImportingPicker(true);
    setBusyCard("photos");
    setStatusNote("Downloading selected Google Photos via Cloudflare proxy...");
    setErrorMsg(null);
    try {
      const items = await listWebPickerItems(cfProxyUrl, webPhotosToken, sessionId);
      if (!isEpochCurrent(epoch)) return;
      const toPull = items.slice(0, 20);
      const files: File[] = [];
      for (let i = 0; i < toPull.length; i += 1) {
        if (!isEpochCurrent(epoch)) return;
        setStatusNote(`Downloading ${i + 1}/${toPull.length}: ${toPull[i].filename}...`);
        const f = await downloadWebPickerItemAsFile(cfProxyUrl, webPhotosToken, toPull[i]);
        files.push(f);
      }
      if (!isEpochCurrent(epoch)) return;
      if (files.length > 0) {
        await importBrowserFiles(files);
        setActiveModule("inbox");
        showToast(
          `Imported ${files.length} photo${files.length === 1 ? "" : "s"} from Google Photos`,
          "Via stateless Cloudflare proxy",
          "success"
        );
        onCloseRef.current();
      } else {
        setStatusNote("No photos were selected in Google Photos Picker.");
      }
    } catch (err) {
      if (isEpochCurrent(epoch)) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      }
    } finally {
      importingPickerRef.current = false;
      if (isEpochCurrent(epoch)) {
        setImportingPicker(false);
        setBusyCard(null);
      }
    }
  };

  const handleStartGooglePhotosPicker = async () => {
    if (!isDesktop) {
      if (!cfProxyUrl) {
        onCloseRef.current();
        openPublishModal("setup");
        return;
      }
      const tokenSnapshot = webPhotosToken.trim();
      if (!tokenSnapshot) {
        setErrorMsg(
          "Paste a Google Photos Picker OAuth token (RAM only) to launch Picker via your Cloudflare Worker."
        );
        return;
      }
      const epoch = openEpochRef.current;
      setBusyCard("photos");
      setErrorMsg(null);
      setStatusNote("Creating Google Photos Picker session via Cloudflare proxy...");
      try {
        const session = await createWebPickerSession(cfProxyUrl, tokenSnapshot);
        if (!isEpochCurrent(epoch)) return;
        if (!isAllowedGooglePickerUri(session.pickerUri)) {
          throw new Error("Refused untrusted Google Photos Picker URI");
        }
        setPickerSession(session);
        window.open(session.pickerUri, "_blank", "noopener,noreferrer");
        setStatusNote(
          "Select photos in Google Photos (use 'Open Picker' below if Safari blocked the popup), then tap Import Selected."
        );
        const pollWeb = (cur: GooglePhotosPickerSession) => {
          if (!isEpochCurrent(epoch) || importingPickerRef.current) return;
          if (pollTimerRef.current) clearTimeout(pollTimerRef.current);
          pollTimerRef.current = setTimeout(async () => {
            if (!isEpochCurrent(epoch) || importingPickerRef.current) return;
            try {
              const next = await pollWebPickerSession(
                cfProxyUrl,
                tokenSnapshot,
                cur.sessionId
              );
              if (!isEpochCurrent(epoch) || importingPickerRef.current) return;
              setPickerSession(next);
              if (next.mediaItemsSet) {
                await finishWebPickerImport(next.sessionId, epoch);
              } else {
                pollWeb(next);
              }
            } catch (pollErr) {
              if (isEpochCurrent(epoch)) {
                setErrorMsg(
                  pollErr instanceof Error ? pollErr.message : String(pollErr)
                );
                setStatusNote(null);
                setBusyCard(null);
              }
            }
          }, Math.max(2000, cur.pollIntervalMs || 3000));
        };
        pollWeb(session);
      } catch (err) {
        if (isEpochCurrent(epoch)) {
          setErrorMsg(err instanceof Error ? err.message : String(err));
          setBusyCard(null);
        }
      }
      return;
    }
    if (!authStatus?.connected) {
      onCloseRef.current();
      openPublishModal("setup");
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
      onMouseDown={(e) => {
        backdropMouseDownRef.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        if (
          e.target === e.currentTarget &&
          backdropMouseDownRef.current &&
          !importingPickerRef.current
        ) {
          onCloseRef.current();
        }
        backdropMouseDownRef.current = false;
      }}
    >
      <div
        className="modal-card import-hub-card"
        role="dialog"
        aria-modal="true"
        aria-label="Import Photos"
      >
        <div className="modal-header import-hub-header">
          <div className="import-hub-title-group">
            <CloudDownload size={17} />
            <h3>Import Photos to Inbox</h3>
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            className="modal-close-btn"
            data-testid="btn-close-import-hub"
            disabled={importingPicker}
            onClick={() => onCloseRef.current()}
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

        <ImportSourceCards
          isDesktop={isDesktop}
          isConnected={Boolean(authStatus?.connected)}
          vaultFolder={cloudSettings?.vaultFolder ?? null}
          cfProxyUrl={cfProxyUrl}
          webPhotosToken={webPhotosToken}
          onWebPhotosTokenChange={setWebPhotosToken}
          pickerSession={pickerSession}
          importingPicker={importingPicker}
          busyCard={busyCard}
          driveFolderName={driveFolderName}
          onDriveFolderNameChange={setDriveFolderName}
          driveAccessToken={driveAccessToken}
          onDriveAccessTokenChange={setDriveAccessToken}
          driveFiles={driveFiles}
          onStartGooglePhotosPicker={() => void handleStartGooglePhotosPicker()}
          onFinishPickerImport={() => {
            if (!pickerSession) return;
            void (isDesktop
              ? finishDesktopPickerImport(pickerSession.sessionId, openEpochRef.current)
              : finishWebPickerImport(pickerSession.sessionId, openEpochRef.current));
          }}
          onCancelPicker={cancelActivePicker}
          onDesktopVaultSync={() => void handleDesktopVaultSync()}
          onWebDriveScan={() => void handleWebDriveScan()}
          onWebDriveImport={() => void handleWebDriveImport()}
          onLocalImport={() => void handleLocalImport()}
          onLoadDemo={() => {
            void (async () => {
              await loadDemoGallery();
              setActiveModule("inbox");
              onCloseRef.current();
            })();
          }}
        />
      </div>
    </div>
  );
};
