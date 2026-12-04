import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  CloudUpload,
  ExternalLink,
  History,
  Settings2,
  Sparkles,
  X,
} from "lucide-react";
import type { ExportFormat } from "../types/darkknight";
import type {
  CloudVaultSettings,
  GooglePhotosPublishResult,
} from "../types/ipc";
import { useCatalog, useUi } from "../store/useDarkKnightStore";
import { useStoreInternals } from "../store/UiContext";
import { useCloudPublish } from "../store/CloudPublishContext";
import { GooglePhotosSetupTab } from "./GooglePhotosSetupTab";

const DEFAULT_SETTINGS: CloudVaultSettings = {
  vaultFolder: null,
  autoSyncVaultOnStartup: true,
  autoWriteXmpOnPublish: true,
  googleClientId: null,
  defaultAlbumTitle: "DarkKnight",
  defaultPublishFormat: "ultraHdrJpeg",
};

type PublishScope = "selected" | "picked";
type ModalTab = "publish" | "setup";

export const GooglePhotosPublishModal: React.FC = () => {
  const { isDesktop, setActiveModule } = useUi();
  const { backend, bridgeRef, showToast } = useStoreInternals();
  const {
    photos,
    allPhotos,
    selectedPhoto,
    selectedPhotoIds,
    selectPhoto,
  } = useCatalog();
  const {
    publishModalOpen,
    closePublishModal,
    publishStatesById,
    cloudSettings,
    authStatus,
    refreshPublishStates,
    setCloudSettingsLocal,
    setAuthStatusLocal,
  } = useCloudPublish();

  const settings = cloudSettings ?? DEFAULT_SETTINGS;
  const [activeTab, setActiveTab] = useState<ModalTab>("publish");
  const [scope, setScope] = useState<PublishScope>("selected");
  const [format, setFormat] = useState<ExportFormat>(
    (settings.defaultPublishFormat as ExportFormat) || "ultraHdrJpeg"
  );
  const [albumTitle, setAlbumTitle] = useState(
    cloudSettings ? (cloudSettings.defaultAlbumTitle ?? "") : "DarkKnight"
  );
  const [writeXmp, setWriteXmp] = useState(settings.autoWriteXmpOnPublish);
  const [skipUnchanged, setSkipUnchanged] = useState(true);
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [result, setResult] = useState<GooglePhotosPublishResult | null>(null);

  const hydratedForOpenRef = useRef(false);
  const formDirtyRef = useRef(false);

  // Reset transient modal state only when opening, never on unrelated cloudSettings updates
  useEffect(() => {
    if (!publishModalOpen) {
      hydratedForOpenRef.current = false;
      formDirtyRef.current = false;
      return;
    }
    setErrorMsg(null);
    setResult(null);
  }, [publishModalOpen]);

  // Hydrate Publish-tab defaults once per open when cloudSettings is available (respecting null album!)
  useEffect(() => {
    if (!publishModalOpen || !cloudSettings || hydratedForOpenRef.current || formDirtyRef.current) {
      return;
    }
    hydratedForOpenRef.current = true;
    setFormat(((cloudSettings.defaultPublishFormat as ExportFormat) || "ultraHdrJpeg"));
    setAlbumTitle(cloudSettings.defaultAlbumTitle ?? "");
    setWriteXmp(cloudSettings.autoWriteXmpOnPublish);
  }, [publishModalOpen, cloudSettings]);

  // Escape closes cleanly without leaking into underlying workspace shortcuts
  useEffect(() => {
    if (!publishModalOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        if (!busy) closePublishModal();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [publishModalOpen, busy, closePublishModal]);

  const selectedTargets = useMemo(() => {
    if (selectedPhotoIds.length > 1) {
      const idSet = new Set(selectedPhotoIds);
      const fromVisible = photos.filter((p) => idSet.has(p.id));
      if (fromVisible.length > 0) return fromVisible;
      return allPhotos.filter((p) => idSet.has(p.id));
    }
    return selectedPhoto ? [selectedPhoto] : [];
  }, [selectedPhotoIds, photos, allPhotos, selectedPhoto]);

  const pickedTargets = useMemo(
    () => allPhotos.filter((p) => p.flag === "pick"),
    [allPhotos]
  );

  const activeTargets = scope === "picked" ? pickedTargets : selectedTargets;

  const statusCounts = useMemo(() => {
    let fresh = 0;
    let modified = 0;
    let upToDate = 0;
    for (const p of activeTargets) {
      const st = publishStatesById[p.id];
      if (!st) fresh += 1;
      else if (st.isModified) modified += 1;
      else upToDate += 1;
    }
    return { fresh, modified, upToDate };
  }, [activeTargets, publishStatesById]);

  const toUploadCount = skipUnchanged
    ? statusCounts.fresh + statusCounts.modified
    : activeTargets.length;

  if (!publishModalOpen) return null;

  const connected = Boolean(authStatus?.connected);

  const handleUpdateSettings = async (next: CloudVaultSettings) => {
    if (typeof backend.saveCloudSettings !== "function") return;
    try {
      const saved = await backend.saveCloudSettings(next);
      setCloudSettingsLocal(saved);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleBrowseVaultFolder = async () => {
    try {
      const chosen = await backend.pickImportFolder();
      if (!chosen) return;
      await handleUpdateSettings({ ...settings, vaultFolder: chosen });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSyncVaultNow = async () => {
    if (typeof backend.syncDriveVaultFolder !== "function") return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await backend.syncDriveVaultFolder();
      await bridgeRef.current.refreshCatalog();
      window.dispatchEvent(new Event("dk-cache-poll"));
      showToast(
        res.importedCount > 0
          ? `Synced ${res.importedCount} new photo${res.importedCount === 1 ? "" : "s"} from Drive Vault`
          : "Drive Vault is already up to date",
        settings.vaultFolder ?? undefined,
        "success"
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleConnectGoogle = async (
    clientId: string,
    clientSecret: string
  ): Promise<boolean> => {
    if (typeof backend.connectGooglePhotos !== "function") return false;
    setBusy(true);
    setErrorMsg(null);
    try {
      const status = await backend.connectGooglePhotos(
        clientId,
        clientSecret || null
      );
      setAuthStatusLocal(status);
      setCloudSettingsLocal({ ...settings, googleClientId: clientId });
      showToast("Connected to Google Photos", status.tokenStorage, "success");
      return true;
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const handleDisconnectGoogle = async () => {
    if (typeof backend.disconnectGooglePhotos !== "function") return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const status = await backend.disconnectGooglePhotos();
      setAuthStatusLocal(status);
      showToast("Disconnected from Google Photos", undefined, "info");
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handlePublish = async () => {
    if (typeof backend.publishPhotosToGooglePhotos !== "function") return;
    if (activeTargets.length === 0) return;
    setBusy(true);
    setErrorMsg(null);
    setResult(null);
    let pollPulseId: number | null = null;
    try {
      const cleanAlbum = albumTitle.trim() || null;
      await handleUpdateSettings({
        ...settings,
        defaultAlbumTitle: cleanAlbum,
        defaultPublishFormat: format,
        autoWriteXmpOnPublish: writeXmp,
      });
      // Kick CacheStatusIndicator right as Rust begins publishing and keep it awake until done
      window.dispatchEvent(new Event("dk-cache-poll"));
      pollPulseId = window.setInterval(() => {
        window.dispatchEvent(new Event("dk-cache-poll"));
      }, 450);

      const res = await backend.publishPhotosToGooglePhotos({
        photoIds: activeTargets.map((p) => p.id),
        format,
        quality: 92,
        albumTitle: cleanAlbum,
        writeXmpSidecars: writeXmp,
        skipUnchanged,
      });
      setResult(res);
      await refreshPublishStates();
      window.dispatchEvent(new Event("dk-cache-poll"));
      if (res.publishedCount === 0 && res.failedCount > 0) {
        showToast(
          `Publish failed for ${res.failedCount} photo${res.failedCount === 1 ? "" : "s"}`,
          res.items.find((i) => i.error)?.error ?? undefined,
          "error"
        );
      } else {
        showToast(
          `Published ${res.publishedCount} photo${res.publishedCount === 1 ? "" : "s"} to Google Photos`,
          res.skippedCount > 0 ? `${res.skippedCount} already up-to-date` : undefined,
          res.failedCount > 0 ? "info" : "success"
        );
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      if (pollPulseId !== null) window.clearInterval(pollPulseId);
      setBusy(false);
    }
  };

  const handleOpenExternal = async (url: string) => {
    if (typeof backend.openGoogleUrl !== "function") return;
    try {
      await backend.openGoogleUrl(url);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRelinkFile = async (manualPath?: string) => {
    if (typeof backend.relinkExportedFile !== "function") return null;
    setErrorMsg(null);
    setBusy(true);
    try {
      const chosen =
        manualPath && manualPath.length > 0
          ? manualPath
          : typeof backend.pickRelinkFile === "function"
            ? await backend.pickRelinkFile()
            : null;
      if (!chosen) return null;
      return await backend.relinkExportedFile(chosen);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
      return null;
    } finally {
      setBusy(false);
    }
  };

  const handleOpenRelinkedMaster = (photoId: string) => {
    selectPhoto(photoId);
    setActiveModule("develop");
    closePublishModal();
  };

  const resultHeaderClass =
    result && result.failedCount > 0
      ? result.publishedCount === 0
        ? "is-error"
        : "is-warn"
      : "";

  return (
    <div
      className="modal-backdrop"
      data-testid="google-photos-publish-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) closePublishModal();
      }}
    >
      <div
        className="dk-gp-modal"
        role="dialog"
        aria-modal="true"
        aria-label="Google Photos Publish and Drive Vault"
      >
        <header className="dk-gp-header">
          <div className="dk-gp-header-title">
            <CloudUpload size={17} />
            <div>
              <h3>Google Photos &amp; Drive Vault</h3>
              <p className="dk-gp-muted">
                Keep 14-bit RAWs + .xmp lossless in Google Drive; publish finished keepers to Google Photos.
              </p>
            </div>
          </div>
          <button
            type="button"
            className="dk-gp-close-btn"
            aria-label="Close"
            disabled={busy}
            onClick={closePublishModal}
          >
            <X size={16} />
          </button>
        </header>

        <div className="dk-gp-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            data-testid="gp-tab-publish"
            aria-selected={activeTab === "publish"}
            className={`dk-gp-tab ${activeTab === "publish" ? "is-active" : ""}`}
            onClick={() => setActiveTab("publish")}
          >
            <CloudUpload size={14} />
            Publish Keepers
          </button>
          <button
            type="button"
            role="tab"
            data-testid="gp-tab-setup"
            aria-selected={activeTab === "setup"}
            className={`dk-gp-tab ${activeTab === "setup" ? "is-active" : ""}`}
            onClick={() => setActiveTab("setup")}
          >
            <Settings2 size={14} />
            Drive Vault &amp; Setup
          </button>
        </div>

        <div className="dk-gp-body">
          {errorMsg && (
            <div className="dk-gp-error" role="alert" data-testid="gp-error-banner">
              <AlertCircle size={14} />
              <span>{errorMsg}</span>
            </div>
          )}

          {activeTab === "setup" ? (
            <GooglePhotosSetupTab
              isDesktop={isDesktop}
              settings={settings}
              authStatus={authStatus}
              busy={busy}
              onUpdateSettings={handleUpdateSettings}
              onBrowseVaultFolder={handleBrowseVaultFolder}
              onSyncVaultNow={handleSyncVaultNow}
              onConnectGoogle={handleConnectGoogle}
              onDisconnectGoogle={handleDisconnectGoogle}
              onRelinkFile={handleRelinkFile}
              onOpenRelinkedMaster={handleOpenRelinkedMaster}
            />
          ) : (
            <div className="dk-gp-publish-stack" data-testid="gp-publish-tab">
              {!connected && (
                <div className="dk-gp-callout" data-testid="gp-not-connected-callout">
                  <div>
                    <strong>Connect Google Photos ($0 Free, No 7-Day Relogs)</strong>
                    <p className="dk-gp-muted">
                      Link your free personal Google OAuth Desktop app once to publish Ultra HDR keepers straight from DarkKnight.
                    </p>
                  </div>
                  <button
                    type="button"
                    className="dk-btn dk-btn-primary"
                    data-testid="gp-btn-go-setup"
                    onClick={() => setActiveTab("setup")}
                  >
                    Open Setup
                  </button>
                </div>
              )}

              <div className="dk-gp-scope-row">
                <button
                  type="button"
                  className={`dk-gp-scope-pill ${scope === "selected" ? "is-active" : ""}`}
                  data-testid="gp-scope-selected"
                  onClick={() => setScope("selected")}
                >
                  Selected ({selectedTargets.length})
                </button>
                <button
                  type="button"
                  className={`dk-gp-scope-pill ${scope === "picked" ? "is-active" : ""}`}
                  data-testid="gp-scope-picked"
                  onClick={() => setScope("picked")}
                >
                  All Picked [P] ({pickedTargets.length})
                </button>
              </div>

              <div className="dk-gp-summary-strip" data-testid="gp-status-summary">
                <span>
                  <strong>{statusCounts.fresh}</strong> New
                </span>
                <span className="is-modified">
                  <strong>{statusCounts.modified}</strong> Modified
                </span>
                <span className="is-published">
                  <strong>{statusCounts.upToDate}</strong> Up-to-Date
                </span>
              </div>

              <div className="dk-gp-form-grid">
                <label className="dk-gp-field">
                  <span>Publish Format</span>
                  <select
                    className="dk-gp-select"
                    data-testid="gp-format-select"
                    value={format}
                    onChange={(e) => {
                      formDirtyRef.current = true;
                      setFormat(e.target.value as ExportFormat);
                    }}
                  >
                    <option value="ultraHdrJpeg">
                      Ultra HDR JPEG — Recommended (10-bit HDR Gain Map + Universal Compatibility)
                    </option>
                    <option value="jpeg">Standard JPEG (Q92 · sRGB)</option>
                    <option value="hdrAvif">10-Bit HDR AVIF (Rec.2020 PQ)</option>
                  </select>
                </label>

                <label className="dk-gp-field">
                  <span>Google Photos Album (optional)</span>
                  <input
                    type="text"
                    className="dk-gp-input"
                    data-testid="gp-album-input"
                    value={albumTitle}
                    placeholder="e.g. DarkKnight, Japan 2026 (leave blank for main library)"
                    onChange={(e) => {
                      formDirtyRef.current = true;
                      setAlbumTitle(e.target.value);
                    }}
                  />
                </label>
              </div>

              <div className="dk-gp-check-row">
                <label className="dk-gp-checkbox">
                  <input
                    type="checkbox"
                    data-testid="gp-skip-unchanged"
                    checked={skipUnchanged}
                    onChange={(e) => setSkipUnchanged(e.target.checked)}
                  />
                  <span>Skip photos already published with identical edits</span>
                </label>
                <label className="dk-gp-checkbox">
                  <input
                    type="checkbox"
                    data-testid="gp-write-xmp"
                    checked={writeXmp}
                    onChange={(e) => {
                      formDirtyRef.current = true;
                      setWriteXmp(e.target.checked);
                    }}
                  />
                  <span>Save .xmp sidecars beside RAWs in Google Drive Vault</span>
                </label>
              </div>

              {result && (
                <div className="dk-gp-results" data-testid="gp-publish-results">
                  <div className="dk-gp-results-head">
                    <span className={`dk-gp-results-title ${resultHeaderClass}`}>
                      {result.failedCount > 0 ? (
                        <AlertCircle size={15} />
                      ) : (
                        <CheckCircle2 size={15} />
                      )}
                      Published {result.publishedCount}
                      {result.skippedCount > 0 ? ` · Skipped ${result.skippedCount}` : ""}
                      {result.failedCount > 0 ? ` · Failed ${result.failedCount}` : ""}
                    </span>
                    {result.albumUrl && (
                      <button
                        type="button"
                        className="dk-gp-link-btn"
                        data-testid="gp-btn-open-album"
                        onClick={() => void handleOpenExternal(result.albumUrl!)}
                      >
                        Open Album <ExternalLink size={12} />
                      </button>
                    )}
                  </div>
                  <ul className="dk-gp-results-list">
                    {result.items.map((item) => (
                      <li key={item.photoId} className="dk-gp-result-row">
                        <span className="dk-gp-result-name">{item.fileName}</span>
                        <span className="dk-gp-result-actions">
                          {item.skipped && <em className="dk-gp-muted">Up-to-date</em>}
                          {item.error && <span className="dk-gp-item-err">{item.error}</span>}
                          {item.productUrl && !item.skipped && (
                            <button
                              type="button"
                              className="dk-gp-link-btn"
                              onClick={() => void handleOpenExternal(item.productUrl!)}
                            >
                              View <ExternalLink size={11} />
                            </button>
                          )}
                          {item.prevProductUrl && (
                            <button
                              type="button"
                              className="dk-gp-link-btn is-subtle"
                              data-testid={`gp-open-prev-${item.photoId}`}
                              title="Open previous Google Photos version so you can delete the old copy in 2 seconds"
                              onClick={() => void handleOpenExternal(item.prevProductUrl!)}
                            >
                              <History size={11} />
                              Open previous version
                            </button>
                          )}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
        </div>

        <footer className="dk-gp-footer">
          <span className="dk-gp-footer-note">
            <Sparkles size={12} />
            14-bit RAW originals stay untouched; published JPEGs carry Smart Relink provenance.
          </span>
          <div className="dk-gp-footer-actions">
            <button
              type="button"
              className="dk-btn dk-btn-secondary"
              disabled={busy}
              onClick={closePublishModal}
            >
              Close
            </button>
            {activeTab === "publish" && (
              <button
                type="button"
                className="dk-btn dk-btn-primary"
                data-testid="gp-btn-publish-now"
                disabled={busy || !connected || toUploadCount === 0}
                onClick={() => void handlePublish()}
              >
                <CloudUpload size={14} />
                {busy
                  ? "Publishing..."
                  : `Publish ${toUploadCount} Photo${toUploadCount === 1 ? "" : "s"}`}
              </button>
            )}
          </div>
        </footer>
      </div>
    </div>
  );
};
