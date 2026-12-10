import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  Download,
  Loader2,
  MoreHorizontal,
  Plus,
  RefreshCw,
} from "lucide-react";
import { useCatalog, useUi } from "../store/useDarkKnightStore";
import { useStoreInternals } from "../store/UiContext";
import { useCloudPublish } from "../store/CloudPublishContext";
import { useCloudflareProxyUrl } from "../services/cloudflareBridge";
import { useGoogleWebAuth } from "../services/googleWebAuth";
import { usePwaInstall, triggerPwaInstall } from "../services/pwaInstall";
import { useOutbox } from "../services/outboxStore";
import { reconcileAndLeaveDevelop } from "./shortcutActions";
import { useCleanupTrashIds } from "../services/cleanupTrashStore";
import {
  evaluatePipelineHealth,
  hasAutoSyncPipelineSource,
  savePipelineConfig,
  usePipelineConfig,
} from "../services/pipelineConfig";
import { syncPipelineSources } from "../services/pipelineSync";
import { isSyncInFlight, useIsSyncing } from "../services/syncStatusStore";
import { CommandPaletteModal } from "./CommandPaletteModal";
import { PwaInstallGuideModal } from "./PwaInstallGuideModal";
import { isAndroidNativeRuntime, useAndroidAuthStatus } from "../services/androidNativeBridge";

export interface TopBarProps {
  /** Tracks which non-Edit view the user drilled down from so `← Done` returns cleanly. */
  returnModule?: "inbox" | "library" | "pipeline";
}

export const TopBar: React.FC<TopBarProps> = ({ returnModule = "inbox" }) => {
  const {
    isDesktop,
    activeModule,
    exportModalOpen,
    enhanceModalOpen,
    setActiveModule,
    openExportModal,
    toggleShortcutsModal,
    showToast,
  } = useUi();
  const { allPhotos, selectedPhoto, selectedPhotoId, importBrowserFiles } = useCatalog();
  const { backend, bridgeRef } = useStoreInternals();
  const { authStatus, cloudSettings, publishModalOpen, openPublishModal } = useCloudPublish();
  const { config, isReady, isSandbox } = usePipelineConfig(isDesktop);
  const webAuth = useGoogleWebAuth();
  const androidAuth = useAndroidAuthStatus();
  const cfProxyUrl = useCloudflareProxyUrl();
  const googleConnected = Boolean(
    isAndroidNativeRuntime()
      ? androidAuth?.connected
      : isDesktop
        ? authStatus?.connected
        : webAuth.connected
  );
  const pipelineHealth = useMemo(
    () =>
      evaluatePipelineHealth({
        sources: config.sources,
        destination: config.destination,
        isDesktop,
        googleConnected,
        vaultFolderFallback: cloudSettings?.vaultFolder,
        cloudflareProxyUrl: cfProxyUrl,
        setupCompleted: config.setupCompleted,
        isSandbox,
      }),
    [
      config.sources,
      config.destination,
      config.setupCompleted,
      isDesktop,
      googleConnected,
      cloudSettings?.vaultFolder,
      cfProxyUrl,
      isSandbox,
    ]
  );
  const outbox = useOutbox();
  const stagedTrashIds = useCleanupTrashIds();
  const { installMode } = usePwaInstall();

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [iosInstallOpen, setIosInstallOpen] = useState(false);
  const syncing = useIsSyncing();

  const { pendingReviewCount, outboxReadyCount, stagedTrashCount } = useMemo(() => {
    let pending = 0;
    let unenqueued = 0;
    const liveIds = new Set<string>();
    for (const p of allPhotos) {
      liveIds.add(p.id);
      if (p.flag === "none") pending += 1;
      if (p.flag === "pick" && !outbox.byPhotoId.has(p.id)) unenqueued += 1;
    }
    let livePending = 0;
    const pendingOutboxIds = new Set<string>();
    for (const it of outbox.items) {
      if (it.status !== "delivered" && liveIds.has(it.photoId)) {
        livePending += 1;
        pendingOutboxIds.add(it.photoId);
      }
    }
    let stagedTrash = 0;
    for (const p of allPhotos) {
      if (p.flag === "reject" && stagedTrashIds.has(p.id) && !pendingOutboxIds.has(p.id)) {
        stagedTrash += 1;
      }
    }
    return {
      pendingReviewCount: pending,
      outboxReadyCount: livePending + unenqueued,
      stagedTrashCount: stagedTrash,
    };
  }, [allPhotos, outbox.items, outbox.byPhotoId, stagedTrashIds]);

  const canInstallApp = !isDesktop && installMode !== "hidden";
  const hasAutoSyncSource = isReady && hasAutoSyncPipelineSource(config.sources, isDesktop);

  const triggerDevicePicker = useCallback(() => {
    fileInputRef.current?.click();
  }, []);

  const handleInstallApp = async () => {
    const outcome = await triggerPwaInstall();
    if (outcome === "show-ios-guide") setIosInstallOpen(true);
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        exportModalOpen ||
        enhanceModalOpen ||
        publishModalOpen ||
        iosInstallOpen
      ) {
        return;
      }
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((prev) => !prev);
      }
    };
    const onOpenPicker = () => fileInputRef.current?.click();
    const onOpenIosGuide = () => setIosInstallOpen(true);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("dk-trigger-device-picker", onOpenPicker);
    window.addEventListener("dk-open-ios-install-guide", onOpenIosGuide);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("dk-trigger-device-picker", onOpenPicker);
      window.removeEventListener("dk-open-ios-install-guide", onOpenIosGuide);
    };
  }, [
    exportModalOpen,
    enhanceModalOpen,
    publishModalOpen,
    iosInstallOpen,
    setActiveModule,
  ]);

  const doneBusyRef = useRef(false);

  const handleQuickSyncOrPull = useCallback(async () => {
    if (syncing || isSyncInFlight()) return;
    if (isSandbox || !isReady) {
      triggerDevicePicker();
      return;
    }
    const enabled = config.sources.filter((s) => s.enabled);
    const hasAuto = hasAutoSyncPipelineSource(enabled, isDesktop);
    if (!hasAuto) {
      if (isDesktop && enabled.some((s) => s.kind === "local_folder")) {
        try {
          const picked = await backend.pickImportFolder();
          if (!picked) return;
          const nextSources = config.sources.map((s) =>
            s.kind === "local_folder" ? { ...s, enabled: true, localPath: picked } : s
          );
          savePipelineConfig({ ...config, sources: nextSources });
          const res = await backend.importFolder(picked);
          await bridgeRef.current.refreshCatalog();
          showToast(
            res.importedCount > 0
              ? `Loaded ${res.importedCount} ${res.importedCount === 1 ? "photo" : "photos"}`
              : "Folder already up to date",
            picked,
            "success"
          );
        } catch (err) {
          showToast("Folder import failed", err instanceof Error ? err.message : String(err), "error");
        }
        return;
      }
      triggerDevicePicker();
      return;
    }
    try {
      const res = await syncPipelineSources({
        config,
        isDesktop,
        backend,
        existingPhotos: allPhotos,
        importBrowserFiles: async (files) => {
          await importBrowserFiles(files);
        },
        refreshCatalog: () => bridgeRef.current.refreshCatalog(),
        triggerDevicePicker,
        openGooglePhotosPicker: () => openPublishModal("publish"),
        allowInteractiveAuth: true,
      });
      if (!res.triggeredDevicePicker && !res.joinedExistingSync) {
        showToast(res.message, undefined, "success");
      }
    } catch (err) {
      showToast("Sync error", err instanceof Error ? err.message : String(err), "error");
    }
  }, [
    syncing,
    isSandbox,
    isReady,
    config,
    isDesktop,
    backend,
    allPhotos,
    importBrowserFiles,
    bridgeRef,
    triggerDevicePicker,
    openPublishModal,
    showToast,
  ]);

  const handleDoneEditing = useCallback(async () => {
    if (doneBusyRef.current) return;
    doneBusyRef.current = true;
    try {
      await reconcileAndLeaveDevelop(returnModule, {
        selectedPhotoId,
        selectedPhoto,
        flushPendingEdits: (id) => bridgeRef.current.flushPendingEdits(id),
        findPhotoById: (id) => bridgeRef.current.findPhotoById(id),
        setActiveModule,
      });
    } finally {
      doneBusyRef.current = false;
    }
  }, [selectedPhotoId, selectedPhoto, bridgeRef, setActiveModule, returnModule]);

  const handleQuickSyncOrPullRef = useRef<() => void>(() => {});
  handleQuickSyncOrPullRef.current = () => {
    void handleQuickSyncOrPull();
  };

  useEffect(() => {
    const onPipelineSync = () => handleQuickSyncOrPullRef.current();
    window.addEventListener("dk-trigger-pipeline-sync", onPipelineSync);
    return () => window.removeEventListener("dk-trigger-pipeline-sync", onPipelineSync);
  }, []);

  const isEditDrilldown = activeModule === "develop";

  return (
    <>
      <header className={`top-bar pipeline-top-bar ${isEditDrilldown ? "is-edit-mode" : ""}`}>
        <input
          ref={fileInputRef}
          type="file"
          data-testid="browser-file-input"
          className="sr-only-file-input"
          accept=".cr3,.CR3,.dng,.DNG,.cr2,.CR2,.nef,.NEF,.arw,.ARW,.raf,.RAF,.orf,.ORF,.rw2,.RW2,.heic,.HEIC,.heif,.HEIF,.hif,.HIF,.jpg,.jpeg,.JPG,.JPEG,.png,.PNG,.webp,.WEBP,image/*"
          multiple
          onChange={(e) => {
            const files = e.target.files ? Array.from(e.target.files) : [];
            e.target.value = "";
            if (files.length > 0) {
              const inDevelop = activeModule === "develop";
              const importFiles = importBrowserFiles as (
                list: File[] | FileList,
                opts?: { preserveSelection?: boolean }
              ) => Promise<{ importedCount: number } | null>;
              void importFiles(
                files,
                inDevelop ? { preserveSelection: true } : undefined
              ).then((res) => {
                if (!res || res.importedCount <= 0) return;
                if (inDevelop) {
                  showToast(
                    `Imported ${res.importedCount} photo${res.importedCount === 1 ? "" : "s"} to Review`,
                    "Staying in Edit — new photos are queued in Review",
                    "success"
                  );
                } else {
                  setActiveModule("inbox");
                }
              });
            }
          }}
        />

        {isEditDrilldown ? (
          <>
            <button
              type="button"
              className="dk-btn dk-btn-secondary edit-back-btn"
              data-testid="btn-edit-done"
              onClick={() => void handleDoneEditing()}
            >
              <ArrowLeft size={14} />
              <span>Done</span>
            </button>
            <div className="edit-mode-title truncate">
              {selectedPhoto?.fileName ?? "Edit"}
            </div>
            <div className="top-bar-actions">
              <button
                type="button"
                data-testid="btn-open-export"
                className="dk-btn dk-btn-primary"
                disabled={!selectedPhotoId}
                onClick={openExportModal}
                title="Export local copy (Ctrl/Cmd+Shift+E)"
              >
                <Download size={14} />
                <span className="top-bar-btn-label">Export</span>
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="top-bar-brand">
              <span className="brand-name">DarkKnight</span>
            </div>

            <nav className="module-tabs pipeline-nav-tabs" aria-label="Main Views">
              <button
                type="button"
                data-testid="nav-inbox"
                className={`module-tab ${activeModule === "inbox" ? "is-active" : ""}`}
                onClick={() => setActiveModule("inbox")}
                title="Swipe Review (I)"
              >
                <span>Review</span>
                {pendingReviewCount > 0 && (
                  <span className="nav-pending-badge tabular-nums">{pendingReviewCount}</span>
                )}
              </button>
              <button
                type="button"
                data-testid="nav-library"
                className={`module-tab ${activeModule === "library" ? "is-active" : ""}`}
                onClick={() => setActiveModule("library")}
                title="Approved keepers & output delivery status (G)"
              >
                <span>Output</span>
                {outboxReadyCount > 0 ? (
                  <span className="nav-pending-badge is-outbox tabular-nums">
                    {outboxReadyCount}
                  </span>
                ) : stagedTrashCount > 0 ? (
                  <span
                    className="pipeline-status-dot is-trash"
                    data-testid="outbox-trash-dot"
                    title={`${stagedTrashCount} ${stagedTrashCount === 1 ? "photo" : "photos"} staged in To Delete`}
                    aria-label={`${stagedTrashCount} ${stagedTrashCount === 1 ? "photo" : "photos"} staged to delete`}
                  />
                ) : null}
              </button>
              <button
                type="button"
                data-testid="nav-pipeline"
                className={`module-tab ${activeModule === "pipeline" ? "is-active" : ""}`}
                onClick={() => setActiveModule("pipeline")}
                title={
                  !pipelineHealth.overallReady
                    ? "Settings require attention"
                    : "Sources, Auto-Polish & Output Settings"
                }
              >
                <span>Settings</span>
                {!pipelineHealth.overallReady && (
                  <span
                    className="pipeline-status-dot"
                    data-testid="pipeline-nav-status-warn"
                    aria-hidden="true"
                  />
                )}
              </button>
            </nav>

            <div className="top-bar-actions">
              <button
                type="button"
                data-testid="btn-import-folder"
                className="pipeline-sync-icon-btn"
                disabled={syncing}
                onClick={() => void handleQuickSyncOrPull()}
                aria-label="Pull or Sync Photos"
                title="Pull or Sync new photos into Review"
              >
                {syncing ? (
                  <Loader2 size={15} className="spin" />
                ) : hasAutoSyncSource ? (
                  <RefreshCw size={15} />
                ) : (
                  <Plus size={16} />
                )}
              </button>
              <button
                type="button"
                data-testid="btn-open-command-palette"
                className="pipeline-sync-icon-btn"
                onClick={() => setPaletteOpen(true)}
                aria-label="More tools & Command Palette (Ctrl/Cmd+K)"
                title="More tools (Ctrl/Cmd+K)"
              >
                <MoreHorizontal size={15} />
              </button>
            </div>
          </>
        )}
      </header>

      <CommandPaletteModal
        isOpen={paletteOpen}
        isDesktop={isDesktop}
        onClose={() => setPaletteOpen(false)}
        onImport={triggerDevicePicker}
        canInstallApp={canInstallApp}
        installMode={installMode}
        onInstallApp={() => void handleInstallApp()}
        onOpenShortcuts={toggleShortcutsModal}
      />

      <PwaInstallGuideModal
        open={iosInstallOpen}
        onClose={() => setIosInstallOpen(false)}
      />
    </>
  );
};
