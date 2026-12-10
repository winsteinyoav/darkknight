import React, { Suspense, lazy, useEffect, useMemo, useRef, useState } from "react";
import {
  DarkKnightProvider,
  useCatalog,
  useDevelop,
  useMediaCache,
  useUi,
} from "./store/useDarkKnightStore";
import { useStoreInternals } from "./store/UiContext";
import { CloudPublishProvider, useCloudPublish } from "./store/CloudPublishContext";
import { usePhotoPreview } from "./services/mediaCache";
import { useViewportMode } from "./hooks/useViewportMode";
import { TopBar } from "./components/TopBar";
import { PipelineSyncBanner } from "./components/PipelineSyncBanner";
import { InboxView } from "./components/InboxView";
import { OutboxView } from "./components/OutboxView";
import { PipelineSetupView } from "./components/PipelineSetupView";
import { DevelopView } from "./components/DevelopView";
import { DevelopPanel } from "./components/DevelopPanel";
import { MobileWorkspaceDevelopSheet } from "./components/MobileWorkspaceChrome";
import type { D14ExportColorSpace } from "./components/ExportPresetsBar";
import type { ExportBorderOptionsLocal } from "./components/ExportBorderSection";
import type { BatchExportOptions, ExportOptions } from "./types/darkknight";
import { Toast } from "./components/Toast";
import { CacheStatusIndicator } from "./components/CacheStatusIndicator";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { useKeyboardShortcuts } from "./components/KeyboardShortcuts";
import { getBackend } from "./services/backend";
import {
  getEffectiveWifiOnlyBackgroundSync,
  hasAutoSyncPipelineSource,
  usePipelineConfig,
} from "./services/pipelineConfig";
import { configureOutboxWorkerContext, pumpOutboxWorker } from "./services/outboxStore";
import { syncPipelineSources } from "./services/pipelineSync";
import { isSyncInFlight } from "./services/syncStatusStore";
import { wasImportFolderPickedRecently } from "./services/backend/tauriClient";
import { getValidGoogleAccessToken, useGoogleWebAuth } from "./services/googleWebAuth";
import { isSlowOrMeteredConnection } from "./services/driveFileMeta";
import { requestPersistentOfflineStorage } from "./services/backend/browserCacheHygiene";
import {
  isAndroidNativeRuntime,
  pickAndroidPhotos,
  registerAndroidBackHandler,
  scheduleAndroidUnmeteredWifiSync,
  subscribeAndroidNetworkState,
  subscribeAndroidWifiSyncTrigger,
} from "./services/androidNativeBridge";
import { runAndroidWifiBackgroundCycle } from "./services/androidWifiBackgroundOrchestrator";

const LazyBatchExportModal = lazy(() =>
  import("./components/BatchExportModal").then((m) => ({
    default: m.BatchExportModal,
  }))
);
const LazySuperResolutionModal = lazy(() =>
  import("./components/SuperResolutionModal").then((m) => ({
    default: m.SuperResolutionModal,
  }))
);
const LazyCopySettingsModal = lazy(() =>
  import("./components/CopySettingsModal").then((m) => ({
    default: m.CopySettingsModal,
  }))
);
const LazyShortcutsModal = lazy(() =>
  import("./components/ShortcutsModal").then((m) => ({
    default: m.ShortcutsModal,
  }))
);
const LazyGooglePhotosPublishModal = lazy(() =>
  import("./components/GooglePhotosPublishModal").then((m) => ({
    default: m.GooglePhotosPublishModal,
  }))
);

const KeyboardShortcutsListener: React.FC = () => {
  useKeyboardShortcuts();
  return null;
};

const ExportModalConnected: React.FC = () => {
  const { isDesktop, exportModalOpen, closeExportModal } = useUi();
  const { photos, allPhotos, selectedPhoto, selectedPhotoIds } = useCatalog();
  const {
    exportSelectedPhoto,
    exportBatchPhotos,
    exportPresets,
    createExportPreset,
    deleteExportPreset,
  } = useDevelop();

  const exportTargets = useMemo(() => {
    if (selectedPhotoIds.length > 1) {
      const idSet = new Set(selectedPhotoIds);
      const fromVisible = photos.filter((p) => idSet.has(p.id));
      if (fromVisible.length > 1) return fromVisible;
      const fromAll = allPhotos.filter((p) => idSet.has(p.id));
      if (fromAll.length > 1) return fromAll;
    }
    return selectedPhoto ? [selectedPhoto] : [];
  }, [selectedPhotoIds, photos, allPhotos, selectedPhoto]);

  return (
    <Suspense fallback={null}>
      <LazyBatchExportModal
        isOpen={exportModalOpen}
        photos={exportTargets}
        isDesktop={isDesktop}
        onClose={closeExportModal}
        onBrowsePath={async (mode, defaultName, format) => {
          const backend = getBackend();
          return mode === "batch"
            ? backend.pickExportDirectory()
            : backend.pickExportPath(defaultName, format);
        }}
        onExportSingle={async (photoId, opts) => {
          const colorSpace: D14ExportColorSpace = opts.colorSpace ?? "srgb";
          if (opts.format === "webp" || opts.maxEdge !== null) {
            const batchPayload: BatchExportOptions & {
              colorSpace?: D14ExportColorSpace;
              border?: ExportBorderOptionsLocal | null;
            } = {
              photoIds: [photoId],
              outputDir: opts.outputPath,
              format: opts.format,
              quality: opts.quality,
              maxEdge: opts.maxEdge,
              namingTemplate: "{original}_edited",
              watermark: opts.watermark ?? null,
              includeExif: opts.includeExif ?? true,
              colorSpace,
              ...(opts.border ? { border: opts.border } : {}),
              ...(opts.outputSharpening
                ? { outputSharpening: opts.outputSharpening }
                : {}),
            };
            await exportBatchPhotos(batchPayload);
          } else {
            const singlePayload: ExportOptions & {
              colorSpace?: D14ExportColorSpace;
              border?: ExportBorderOptionsLocal | null;
            } = {
              format: opts.format,
              quality: opts.quality,
              outputPath: opts.outputPath,
              watermark: opts.watermark ?? null,
              includeExif: opts.includeExif ?? true,
              colorSpace,
              ...(opts.border ? { border: opts.border } : {}),
              ...(opts.outputSharpening
                ? { outputSharpening: opts.outputSharpening }
                : {}),
            };
            await exportSelectedPhoto(singlePayload);
          }
        }}
        onExportBatch={async (options) => {
          const result = await exportBatchPhotos({
            ...options,
            colorSpace: options.colorSpace ?? "srgb",
          });
          return result ?? undefined;
        }}
        exportPresets={exportPresets}
        onSaveExportPreset={async (input) => {
          const created = await createExportPreset(input);
          return created ?? undefined;
        }}
        onDeleteExportPreset={deleteExportPreset}
      />
    </Suspense>
  );
};

const ExportModalHost: React.FC = () => {
  const { exportModalOpen, closeExportModal } = useUi();
  if (!exportModalOpen) return null;
  return (
    <ErrorBoundary
      panelName="Export Modal"
      resetKey={exportModalOpen ? "open" : "closed"}
      onReset={closeExportModal}
    >
      <ExportModalConnected />
    </ErrorBoundary>
  );
};

const SuperResolutionModalConnected: React.FC = () => {
  const { enhanceModalOpen, closeEnhanceModal } = useUi();
  const { selectedPhoto, enhancePhotoSuperRes } = useCatalog();
  const cache = useMediaCache();
  const preview = usePhotoPreview(selectedPhoto?.id, cache);

  return (
    <Suspense fallback={null}>
      <LazySuperResolutionModal
        isOpen={enhanceModalOpen}
        photo={selectedPhoto}
        previewUrl={preview?.dataUrl ?? null}
        onClose={closeEnhanceModal}
        onConfirm={async (options) => {
          if (!selectedPhoto) return;
          const result = await enhancePhotoSuperRes(options, selectedPhoto.id);
          if (result) closeEnhanceModal();
        }}
      />
    </Suspense>
  );
};

const LazyDialogsHost: React.FC = () => {
  const {
    copySettingsModalOpen,
    shortcutsModalOpen,
    enhanceModalOpen,
    closeEnhanceModal,
  } = useUi();
  const { publishModalOpen, closePublishModal } = useCloudPublish();

  return (
    <>
      {enhanceModalOpen && (
        <ErrorBoundary
          panelName="Super Resolution Modal"
          resetKey="open"
          onReset={closeEnhanceModal}
        >
          <SuperResolutionModalConnected />
        </ErrorBoundary>
      )}
      {copySettingsModalOpen && (
        <Suspense fallback={null}>
          <LazyCopySettingsModal />
        </Suspense>
      )}
      {shortcutsModalOpen && (
        <Suspense fallback={null}>
          <LazyShortcutsModal />
        </Suspense>
      )}
      {publishModalOpen && (
        <ErrorBoundary panelName="Google Photos Setup" resetKey="open" onReset={closePublishModal}>
          <Suspense fallback={null}>
            <LazyGooglePhotosPublishModal />
          </Suspense>
        </ErrorBoundary>
      )}
    </>
  );
};

const DarkKnightWorkspace: React.FC = () => {
  const {
    isDesktop,
    activeModule,
    setActiveModule,
    lightsOutMode,
    showToast,
    exportModalOpen,
    closeExportModal,
    enhanceModalOpen,
    closeEnhanceModal,
    copySettingsModalOpen,
    closeCopySettingsModal,
    shortcutsModalOpen,
    closeShortcutsModal,
  } = useUi();
  const { publishModalOpen, closePublishModal } = useCloudPublish();
  const { isLoading, allPhotos, selectedPhotoId, importBrowserFiles } = useCatalog();
  const { backend, bridgeRef } = useStoreInternals();
  const { mode: viewportMode, isMobile } = useViewportMode();
  const { config, isReady, isSandbox } = usePipelineConfig(isDesktop);
  const webAuth = useGoogleWebAuth();

  const [returnModule, setReturnModule] = useState<"inbox" | "library" | "pipeline">("inbox");
  const allPhotosRef = useRef(allPhotos);
  allPhotosRef.current = allPhotos;
  const isLoadingRef = useRef(isLoading);
  isLoadingRef.current = isLoading;
  const lastAutoSyncRef = useRef(0);
  const gateFileInputRef = useRef<HTMLInputElement | null>(null);

  // Track which tab the user drilled down from before entering Edit
  useEffect(() => {
    if (activeModule !== "develop") {
      setReturnModule(activeModule);
    }
  }, [activeModule]);

  // Android Native: hardware / gesture Back button & native SAF multi-photo picker
  const activeModuleRef = useRef(activeModule);
  activeModuleRef.current = activeModule;
  const returnModuleRef = useRef(returnModule);
  returnModuleRef.current = returnModule;
  const modalBackRef = useRef({
    exportModalOpen,
    closeExportModal,
    enhanceModalOpen,
    closeEnhanceModal,
    copySettingsModalOpen,
    closeCopySettingsModal,
    shortcutsModalOpen,
    closeShortcutsModal,
    publishModalOpen,
    closePublishModal,
  });
  modalBackRef.current = {
    exportModalOpen,
    closeExportModal,
    enhanceModalOpen,
    closeEnhanceModal,
    copySettingsModalOpen,
    closeCopySettingsModal,
    shortcutsModalOpen,
    closeShortcutsModal,
    publishModalOpen,
    closePublishModal,
  };

  useEffect(() => {
    if (!isAndroidNativeRuntime()) return;
    const unregBack = registerAndroidBackHandler(() => {
      const m = modalBackRef.current;
      if (m.exportModalOpen) {
        m.closeExportModal();
        return true;
      }
      if (m.enhanceModalOpen) {
        m.closeEnhanceModal();
        return true;
      }
      if (m.copySettingsModalOpen) {
        m.closeCopySettingsModal();
        return true;
      }
      if (m.shortcutsModalOpen) {
        m.closeShortcutsModal();
        return true;
      }
      if (m.publishModalOpen) {
        m.closePublishModal();
        return true;
      }
      const openDialogDismiss = document.querySelector<HTMLElement>(
        '[role="dialog"] button[aria-label*="Close" i], [role="dialog"] [data-testid*="cancel"], [data-testid="trash-confirm-cancel"]'
      );
      if (openDialogDismiss) {
        openDialogDismiss.click();
        return true;
      }
      if (document.querySelector('[role="dialog"]')) {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        return true;
      }
      if (activeModuleRef.current === "develop") {
        setActiveModule(returnModuleRef.current);
        return true;
      }
      if (activeModuleRef.current === "library" || activeModuleRef.current === "pipeline") {
        setActiveModule("inbox");
        return true;
      }
      return false;
    });
    const onAndroidPickPhotos = () => {
      void pickAndroidPhotos()
        .then(async (res) => {
          if (res.cancelled || res.stagedCount <= 0) return;
          const imp = await backend.importFolder(res.importsDir);
          await bridgeRef.current.refreshCatalog();
          showToast(
            `Imported ${imp.importedCount} photo${imp.importedCount === 1 ? "" : "s"}`,
            "Ready in Swipe Review",
            "success"
          );
        })
        .catch((err) => {
          showToast(
            "Photo import failed",
            err instanceof Error ? err.message : String(err),
            "error"
          );
        });
    };
    window.addEventListener("dk-trigger-device-picker", onAndroidPickPhotos);
    return () => {
      unregBack();
      window.removeEventListener("dk-trigger-device-picker", onAndroidPickPhotos);
    };
  }, [backend, bridgeRef, setActiveModule, showToast]);

  // Wire Outbox delivery worker to live backend + catalog readiness (never fails cold-boot items!)
  useEffect(() => {
    configureOutboxWorkerContext({
      backend,
      isDesktop,
      isCatalogReady: () => !isLoadingRef.current,
      getPhoto: (id) =>
        bridgeRef.current.findPhotoById?.(id) ??
        allPhotosRef.current.find((p) => p.id === id) ??
        null,
      onNotify: (msg, detail, type) => showToast(msg, detail, type ?? "info"),
    });
  }, [backend, isDesktop, showToast]);

  // Protect offline travel caches from aggressive browser eviction + auto-pump Outbox on boot/auth
  useEffect(() => {
    if (!isDesktop) requestPersistentOfflineStorage();
  }, [isDesktop]);

  useEffect(() => {
    if (!isLoading) {
      void pumpOutboxWorker();
    }
  }, [isLoading, webAuth.connected]);

  const configRef = useRef(config);
  configRef.current = config;
  const prevConnectedRef = useRef(webAuth.connected);

  // Automatic background pipeline sync: runs on Google Sign-In transition, app resume/reconnect,
  // Wi-Fi transitions, and periodically while open & online (never fires redundant syncs on config edits!).
  const hasAutoSource =
    hasAutoSyncPipelineSource(config.sources, isDesktop) ||
    (isAndroidNativeRuntime() &&
      config.sources.some((s) => s.enabled && s.kind === "local_folder"));

  useEffect(() => {
    const justConnected = !prevConnectedRef.current && webAuth.connected;
    prevConnectedRef.current = webAuth.connected;
    if (!isReady || isSandbox || !hasAutoSource) return;

    const tryQuietSync = (forceImmediate = false) => {
      if (isSyncInFlight()) return;
      if (!forceImmediate && wasImportFolderPickedRecently(5_000)) return;
      if (!isDesktop && !getValidGoogleAccessToken()) return;
      if (typeof navigator !== "undefined" && navigator.onLine === false) return;
      if (!forceImmediate && isSlowOrMeteredConnection()) return;
      const now = Date.now();
      if (!forceImmediate && now - lastAutoSyncRef.current < 45_000) return;
      lastAutoSyncRef.current = now;
      void syncPipelineSources({
        config: configRef.current,
        isDesktop,
        backend,
        existingPhotos: allPhotosRef.current,
        importBrowserFiles: async (files) => {
          await importBrowserFiles(files);
        },
        refreshCatalog: () => bridgeRef.current.refreshCatalog(),
        triggerDevicePicker: () => {},
        allowInteractiveAuth: false,
        reason: isAndroidNativeRuntime() ? "background-wifi" : "startup",
      }).catch(() => {});
    };

    tryQuietSync(justConnected);

    const onVisible = () => {
      if (document.visibilityState === "visible") {
        void pumpOutboxWorker();
        tryQuietSync(false);
      }
    };
    const onNetworkReady = () => {
      void pumpOutboxWorker();
      tryQuietSync(false);
    };
    const onSwMessage = (ev: MessageEvent) => {
      if (ev.data?.type === "DK_PERIODIC_SYNC") {
        void pumpOutboxWorker();
        tryQuietSync(false);
      }
    };
    const pollTimer = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        void pumpOutboxWorker();
        tryQuietSync(false);
      }
    }, 90_000);

    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", onNetworkReady);
    const conn = (
      navigator as unknown as {
        connection?: {
          addEventListener?: (ev: string, fn: () => void) => void;
          removeEventListener?: (ev: string, fn: () => void) => void;
        };
      }
    )?.connection;
    conn?.addEventListener?.("change", onNetworkReady);
    navigator.serviceWorker?.addEventListener?.("message", onSwMessage);

    // Best-effort Periodic Background Sync registration on Chromium/Android PWAs
    if (!isDesktop && typeof navigator !== "undefined" && "serviceWorker" in navigator) {
      void navigator.serviceWorker.ready
        .then((reg) => {
          const ps = (reg as unknown as { periodicSync?: { register: (tag: string, o: { minInterval: number }) => Promise<void> } }).periodicSync;
          return ps?.register("dk-drive-sync", { minInterval: 15 * 60 * 1000 });
        })
        .catch(() => {});
    }

    return () => {
      window.clearInterval(pollTimer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", onNetworkReady);
      conn?.removeEventListener?.("change", onNetworkReady);
      navigator.serviceWorker?.removeEventListener?.("message", onSwMessage);
    };
  }, [isReady, isSandbox, hasAutoSource, isDesktop, backend, importBrowserFiles, bridgeRef, webAuth.connected]);

  // Android Native: schedule periodic JobScheduler unmetered Wi-Fi wakeup & handle live Wi-Fi background triggers
  const wifiOnlyBgSync = getEffectiveWifiOnlyBackgroundSync(config);
  const hasAndroidCloudWorkConfigured =
    config.sources.some((s) => s.enabled && s.kind === "google_drive") ||
    config.destination?.kind === "google_photos";

  useEffect(() => {
    if (!isAndroidNativeRuntime()) return;
    scheduleAndroidUnmeteredWifiSync(
      Boolean(isReady && !isSandbox && wifiOnlyBgSync && hasAndroidCloudWorkConfigured),
      30
    );
  }, [isReady, isSandbox, wifiOnlyBgSync, hasAndroidCloudWorkConfigured]);

  useEffect(() => {
    if (!isAndroidNativeRuntime() || !isReady || isSandbox) return;

    const triggerCycle = (reason: string) => {
      void runAndroidWifiBackgroundCycle({
        backend,
        getConfig: () => configRef.current,
        getExistingPhotos: () => allPhotosRef.current,
        importBrowserFiles: async (files) => {
          await importBrowserFiles(files);
        },
        refreshCatalog: () => bridgeRef.current.refreshCatalog(),
        reason,
      }).catch(() => {});
    };

    const unsubTrigger = subscribeAndroidWifiSyncTrigger(({ reason }) => {
      triggerCycle(reason);
    });
    const unsubNet = subscribeAndroidNetworkState((net) => {
      if (net.isOnline && net.isUnmeteredWifi) {
        triggerCycle("wifi-connected");
      }
    });

    return () => {
      unsubTrigger();
      unsubNet();
    };
  }, [isReady, isSandbox, backend, importBrowserFiles, bridgeRef]);

  const showGate = !isReady && !isSandbox;

  if (showGate) {
    return (
      <div
        className="darkknight-shell is-pipeline-gate"
        data-testid="app-shell"
        data-viewport-mode={viewportMode}
      >
        <input
          ref={gateFileInputRef}
          type="file"
          data-testid="browser-file-input"
          className="sr-only-file-input"
          accept=".cr3,.CR3,.dng,.DNG,.cr2,.CR2,.nef,.NEF,.arw,.ARW,.raf,.RAF,.orf,.ORF,.rw2,.RW2,.heic,.HEIC,.heif,.HEIF,.hif,.HIF,.jpg,.jpeg,.JPG,.JPEG,.png,.PNG,.webp,.WEBP,image/*"
          multiple
          onChange={(e) => {
            const files = e.target.files ? Array.from(e.target.files) : [];
            e.target.value = "";
            if (files.length > 0) void importBrowserFiles(files);
          }}
        />
        <PipelineSetupView
          isGate
          onTriggerDevicePicker={() => {
            if (isAndroidNativeRuntime()) {
              window.dispatchEvent(new Event("dk-trigger-device-picker"));
            } else {
              gateFileInputRef.current?.click();
            }
          }}
        />
        <LazyDialogsHost />
        <Toast />
      </div>
    );
  }

  const isEdit = activeModule === "develop";

  return (
    <div
      className="darkknight-shell is-clean-pipeline"
      data-testid="app-shell"
      data-viewport-mode={viewportMode}
      data-left-collapsed="true"
      data-right-collapsed={isEdit && !isMobile ? "false" : "true"}
      data-solo-stage="false"
      data-lights-out={lightsOutMode}
    >
      <KeyboardShortcutsListener />
      <TopBar returnModule={returnModule} />
      <PipelineSyncBanner />

      <div className="workspace-body">
        <main className="center-stage">
          {activeModule === "inbox" ? (
            <ErrorBoundary
              panelName="Review Deck"
              resetKey="inbox"
              onReturnToLibrary={() => setActiveModule("library")}
            >
              <InboxView />
            </ErrorBoundary>
          ) : activeModule === "library" ? (
            <ErrorBoundary panelName="Output" resetKey="outbox">
              <OutboxView />
            </ErrorBoundary>
          ) : activeModule === "pipeline" ? (
            <ErrorBoundary panelName="Pipeline Setup" resetKey="pipeline">
              <PipelineSetupView
                onTriggerDevicePicker={() =>
                  window.dispatchEvent(new Event("dk-trigger-device-picker"))
                }
              />
            </ErrorBoundary>
          ) : (
            <DevelopView />
          )}
        </main>

        {isEdit && !isMobile && (
          <ErrorBoundary
            panelName="Develop Panel"
            resetKey={selectedPhotoId}
            onReturnToLibrary={() => setActiveModule(returnModule)}
          >
            <DevelopPanel />
          </ErrorBoundary>
        )}

        {isEdit && <MobileWorkspaceDevelopSheet isMobile={isMobile} />}
      </div>

      <ExportModalHost />
      <LazyDialogsHost />
      <CacheStatusIndicator />
      <Toast />
    </div>
  );
};

export const App: React.FC = () => (
  <DarkKnightProvider>
    <CloudPublishProvider>
      <DarkKnightWorkspace />
    </CloudPublishProvider>
  </DarkKnightProvider>
);

export default App;
