import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, Check, Loader2, RefreshCw } from "lucide-react";
import type {
  AppWorkflowMode,
  PipelineConfig,
  PipelineDestinationConfig,
  PipelineDestinationKind,
  PipelineSourceConfig,
  PipelineSourceKind,
  RejectedSourceAction,
} from "../types/pipeline";
import { BrandLogo } from "./BrandLogo";
import {
  CleanupSetupBody,
  RoleModeSwitcher,
  RoleWelcomeGate,
  SetupInstallAppCard,
} from "./CleanupSetupPanel";
import { PwaInstallGuideModal } from "./PwaInstallGuideModal";
import { clearCleanupTrashQueue, unstageFromCleanupTrash } from "../services/cleanupTrashStore";
import { useCatalog, useMediaCache, useUi } from "../store/useDarkKnightStore";
import { useStoreInternals } from "../store/UiContext";
import { useCloudPublish } from "../store/CloudPublishContext";
import {
  getCloudflareProxyUrl,
  normalizeCloudflareProxyUrl,
  setCloudflareProxyUrl,
} from "../services/cloudflareBridge";
import {
  getGoogleWebClientId,
  preloadGisScript,
  setGoogleWebClientId,
  signInWithGoogleWeb,
  signOutGoogleWeb,
  useGoogleWebAuth,
} from "../services/googleWebAuth";
import {
  clearAllPipelineSourceSyncCursors,
  defaultDestinationForPlatform,
  enterSampleSandbox,
  evaluatePipelineHealth,
  exitSampleSandbox,
  getRejectedSourceAction,
  getWorkflowMode,
  hasAutoSyncPipelineSource,
  savePipelineConfig,
  usePipelineConfig,
} from "../services/pipelineConfig";
import { clearDiscardMemory } from "../services/discardMemory";
import { removeOutboxItem } from "../services/outboxStore";
import { clearProcessedLedger, getProcessedLedgerCounts } from "../services/processedLedger";
import { syncPipelineSources } from "../services/pipelineSync";
import { isSyncInFlight, useSyncStatus } from "../services/syncStatusStore";
import {
  INBOX_AUTO_LOOKS,
  reapplyAutoLookToPendingPhotos,
  setBurstSensitivity,
  setPreferredAutoLook,
  useBurstSensitivity,
  usePreferredAutoLook,
} from "../services/triageAutoEnhance";
import { readInboxResumePhotoId } from "./useInboxBackgroundCache";
import { triggerPwaInstall, usePwaInstall } from "../services/pwaInstall";
import {
  PipelineAutoPolishStage,
  PipelineDestinationStage,
  PipelineSourcesStage,
} from "./PipelineSetupSections";
import { PipelineMaintenanceDrawer } from "./PipelineMaintenanceDrawer";
import {
  PipelineStageHeader,
  PipelineStageId,
  buildPipelineConfigFromDraft,
  defaultSourceForKind,
  shortSourceLabel,
} from "./PipelineStageRail";

export interface PipelineSetupViewProps {
  /** True when rendered as the mandatory first-run 2-step gate. */
  isGate?: boolean;
  onTriggerDevicePicker?: () => void;
}

export const PipelineSetupView: React.FC<PipelineSetupViewProps> = ({
  isGate = false,
  onTriggerDevicePicker,
}) => {
  const { isDesktop, setActiveModule, showToast } = useUi();
  const { allPhotos, importBrowserFiles, loadDemoGallery } = useCatalog();
  const cache = useMediaCache();
  const { backend, bridgeRef } = useStoreInternals();
  const { authStatus, cloudSettings, openPublishModal } = useCloudPublish();
  const { config, isSandbox } = usePipelineConfig(isDesktop);
  const webAuth = useGoogleWebAuth();
  const { installMode, isStandalone, isIos } = usePwaInstall();

  const persistedMode = getWorkflowMode(config);
  const [draftMode, setDraftMode] = useState<AppWorkflowMode>(() => persistedMode);
  const [gateStep, setGateStep] = useState<"role" | "configure">(() =>
    isGate ? "role" : "configure"
  );
  const [iosInstallOpen, setIosInstallOpen] = useState(false);
  const [rejectedSourceAction, setRejectedSourceAction] = useState<RejectedSourceAction>(() =>
    getRejectedSourceAction(config)
  );
  const [activeStage, setActiveStage] = useState<PipelineStageId>("sources");

  // Keep draftMode synced if switched externally (e.g. via Command Palette while already on Setup tab)
  useEffect(() => {
    if (!isGate) {
      setDraftMode(persistedMode);
      setRejectedSourceAction(getRejectedSourceAction(config));
    }
  }, [isGate, persistedMode, config.rejectedSourceAction]);
  const [draftSources, setDraftSources] = useState<PipelineSourceConfig[]>(() =>
    config.sources.length > 0
      ? config.sources
      : [defaultSourceForKind(isDesktop ? "google_drive" : "device_picker", isDesktop)]
  );
  const [draftDest, setDraftDest] = useState<PipelineDestinationConfig>(() =>
    config.destination ??
    defaultDestinationForPlatform(isDesktop, {
      albumTitle: cloudSettings?.defaultAlbumTitle ?? "DarkKnight",
    })
  );
  const [autoEnhanceOnIngest, setAutoEnhanceOnIngest] = useState(() => config.autoEnhanceOnIngest);
  const [driveFolderName, setDriveFolderName] = useState(
    () => config.sources.find((s) => s.kind === "google_drive")?.driveFolderName ?? "image.canon"
  );
  const [googleClientId, setGoogleClientId] = useState(() => getGoogleWebClientId());
  const [cfProxyInput, setCfProxyInput] = useState(() => getCloudflareProxyUrl());
  const [cfProxyError, setCfProxyError] = useState<string | null>(null);
  const defaultLook = usePreferredAutoLook();
  const burstSensitivity = useBurstSensitivity();
  const allPhotosRef = useRef(allPhotos);
  allPhotosRef.current = allPhotos;
  const globalSync = useSyncStatus();
  const syncing = globalSync.syncing;
  const syncStatus = globalSync.syncing ? globalSync.message : null;
  const [authBusy, setAuthBusy] = useState(false);
  const [cleaningQueue, setCleaningQueue] = useState(false);
  const [gateBusy, setGateBusy] = useState(false);
  const locksRef = useRef({ gate: false, sync: false, auth: false, clean: false, folder: false });
  const [justSaved, setJustSaved] = useState(false);
  const [ledgerTick, setLedgerTick] = useState(0);
  const saveFlashRef = useRef<number | null>(null);

  useEffect(() => {
    if (!isDesktop) preloadGisScript();
    return () => {
      if (saveFlashRef.current !== null) window.clearTimeout(saveFlashRef.current);
    };
  }, [isDesktop]);

  const flashSaved = useCallback(() => {
    if (isGate) return;
    setJustSaved(true);
    if (saveFlashRef.current !== null) window.clearTimeout(saveFlashRef.current);
    saveFlashRef.current = window.setTimeout(() => {
      saveFlashRef.current = null;
      setJustSaved(false);
    }, 1800);
  }, [isGate]);

  const queueCounts = useMemo(() => {
    let pending = 0;
    let demo = 0;
    for (const p of allPhotos) {
      if (p.flag === "none") pending += 1;
      if (p.filePath.startsWith("demo://")) demo += 1;
    }
    return { pending, total: allPhotos.length, demo };
  }, [allPhotos]);

  const ledgerCounts = useMemo(() => {
    void ledgerTick;
    return getProcessedLedgerCounts();
  }, [ledgerTick]);

  const enabledSources = useMemo(() => draftSources.filter((s) => s.enabled), [draftSources]);
  const enabledKinds = useMemo(
    () => new Set(enabledSources.map((s) => s.kind)),
    [enabledSources]
  );
  const preferCr3 = useMemo(() => draftSources.every((s) => s.preferCr3 !== false), [draftSources]);
  const googleConnected = Boolean(isDesktop ? authStatus?.connected : webAuth.connected);

  const buildConfig = useCallback(
    (
      s: PipelineSourceConfig[],
      d: PipelineDestinationConfig,
      a: boolean,
      f: string,
      modeOverride?: AppWorkflowMode,
      rejectActionOverride?: RejectedSourceAction
    ): PipelineConfig => {
      const m = modeOverride ?? draftMode;
      const base = buildPipelineConfigFromDraft(isDesktop, s, d, a, f);
      return {
        ...base,
        workflowMode: m,
        rejectedSourceAction:
          m === "cleanup" ? "delete" : (rejectActionOverride ?? rejectedSourceAction),
        destination: m === "cleanup" ? null : base.destination,
        autoEnhanceOnIngest: m === "cleanup" ? false : base.autoEnhanceOnIngest,
      };
    },
    [draftMode, isDesktop, rejectedSourceAction]
  );

  // Instant auto-save on live Pipeline tab (never locks user back onto Gate if 0 sources momentarily unchecked)
  const autoSaveLive = useCallback(
    (
      sources: PipelineSourceConfig[],
      dest: PipelineDestinationConfig,
      autoEnhance: boolean,
      folder: string,
      modeOverride?: AppWorkflowMode,
      rejectActionOverride?: RejectedSourceAction
    ) => {
      if (isGate || isSandbox) return;
      if (!sources.some((s) => s.enabled)) return;
      savePipelineConfig(
        buildConfig(sources, dest, autoEnhance, folder, modeOverride, rejectActionOverride)
      );
      flashSaved();
    },
    [isGate, isSandbox, buildConfig, flashSaved]
  );

  const handleInstallWebApp = useCallback(() => {
    void triggerPwaInstall().then((outcome) => {
      if (outcome === "show-ios-guide") {
        setIosInstallOpen(true);
      }
    });
  }, []);

  const ensureCleanupSources = useCallback(
    (sources: PipelineSourceConfig[]): PipelineSourceConfig[] => {
      const primaryKind: PipelineSourceKind = isDesktop ? "local_folder" : "device_picker";
      const existing = sources.find((s) => s.kind === primaryKind);
      return [
        existing
          ? { ...existing, enabled: true }
          : defaultSourceForKind(primaryKind, isDesktop),
      ];
    },
    [isDesktop]
  );

  const handleChooseGateRole = (chosenMode: AppWorkflowMode) => {
    if (draftMode === "cleanup" && chosenMode === "pipeline") {
      clearCleanupTrashQueue();
    }
    setDraftMode(chosenMode);
    if (chosenMode === "cleanup") {
      setDraftSources((prev) => ensureCleanupSources(prev));
    } else {
      setActiveStage("sources");
      setDraftSources((prev) =>
        prev.some((s) => s.enabled)
          ? prev
          : [defaultSourceForKind(isDesktop ? "google_drive" : "device_picker", isDesktop)]
      );
    }
    setGateStep("configure");
  };

  const handleSelectWorkflowMode = (nextMode: AppWorkflowMode) => {
    if (nextMode === draftMode) return;
    if (draftMode === "cleanup" && nextMode === "pipeline") {
      clearCleanupTrashQueue();
    }
    setDraftMode(nextMode);
    let nextSources = draftSources;
    if (nextMode === "cleanup") {
      nextSources = ensureCleanupSources(draftSources);
      setDraftSources(nextSources);
    } else if (!draftSources.some((s) => s.enabled)) {
      nextSources = [defaultSourceForKind(isDesktop ? "google_drive" : "device_picker", isDesktop)];
      setDraftSources(nextSources);
    }
    if (!isGate && !isSandbox) {
      autoSaveLive(
        nextSources,
        draftDest,
        nextMode === "cleanup" ? false : autoEnhanceOnIngest,
        driveFolderName,
        nextMode
      );
      showToast(
        nextMode === "cleanup" ? "Gallery Cleanup Mode" : "Photo Pipeline Mode",
        nextMode === "cleanup"
          ? "Swipe left to trash clutter, swipe right to keep."
          : "Full photographer Auto-Polish & Output delivery restored.",
        "info"
      );
    }
  };

  const persistWebProxy = useCallback(
    (rawUrl: string): boolean => {
      if (isDesktop) return true;
      try {
        setCloudflareProxyUrl(rawUrl.trim());
        setCfProxyError(null);
        flashSaved();
        return true;
      } catch (err) {
        setCfProxyError(err instanceof Error ? err.message : "Enter a valid https:// worker URL");
        return false;
      }
    },
    [isDesktop, flashSaved]
  );

  const handleToggleSource = (kind: PipelineSourceKind) => {
    const exists = draftSources.some((s) => s.kind === kind);
    const next = exists
      ? draftSources.map((s) => (s.kind === kind ? { ...s, enabled: !s.enabled } : s))
      : [...draftSources, defaultSourceForKind(kind, isDesktop)];
    setDraftSources(next);
    autoSaveLive(next, draftDest, autoEnhanceOnIngest, driveFolderName);
  };

  const handleSelectDestKind = (kind: PipelineDestinationKind) => {
    const next: PipelineDestinationConfig = {
      ...draftDest,
      kind,
      format: isDesktop && kind !== "mobile_share" ? draftDest.format : "jpeg",
    };
    setDraftDest(next);
    autoSaveLive(draftSources, next, autoEnhanceOnIngest, driveFolderName);
  };

  const handleUpdateDest = (patch: Partial<PipelineDestinationConfig>) => {
    const next = { ...draftDest, ...patch };
    setDraftDest(next);
    if (patch.autoDeliverOnApprove !== undefined || patch.outputDir !== undefined) {
      autoSaveLive(draftSources, next, autoEnhanceOnIngest, driveFolderName);
    }
  };

  const handleTogglePreferCr3 = (enabled: boolean) => {
    const next = draftSources.map((s) => ({ ...s, preferCr3: enabled }));
    setDraftSources(next);
    autoSaveLive(next, draftDest, autoEnhanceOnIngest, driveFolderName);
  };

  const handleToggleAutoEnhance = (enabled: boolean) => {
    setAutoEnhanceOnIngest(enabled);
    autoSaveLive(draftSources, draftDest, enabled, driveFolderName);
  };

  const handleChangeRejectedSourceAction = (nextAction: RejectedSourceAction) => {
    setRejectedSourceAction(nextAction);
    if (nextAction === "skip") {
      clearCleanupTrashQueue();
    }
    autoSaveLive(
      draftSources,
      draftDest,
      autoEnhanceOnIngest,
      driveFolderName,
      draftMode,
      nextAction
    );
  };

  const handleGoogleSignIn = async () => {
    if (isDesktop) { openPublishModal("setup"); return; }
    if (locksRef.current.auth) return;
    if (!googleClientId.trim()) {
      showToast("Google App ID needed", "Paste your Google App ID below first, then tap Sign in.", "info");
      return;
    }
    locksRef.current.auth = true;
    setAuthBusy(true);
    try {
      await signInWithGoogleWeb({ clientId: googleClientId });
      showToast("Signed in with Google", "Drive & Google Photos ready (60m session)", "success");
    } catch (err) {
      showToast("Couldn't sign in", err instanceof Error ? err.message : String(err), "error");
    } finally {
      locksRef.current.auth = false;
      setAuthBusy(false);
    }
  };

  const handlePickDesktopFolder = async (target: "source_drive" | "source_local" | "dest_local") => {
    if (locksRef.current.folder) return;
    locksRef.current.folder = true;
    try {
      const picked =
        target === "dest_local" ? await backend.pickExportDirectory() : await backend.pickImportFolder();
      if (!picked) return;
      if (target === "dest_local") {
        const nextDest: PipelineDestinationConfig = { ...draftDest, kind: "local_folder", outputDir: picked };
        setDraftDest(nextDest);
        autoSaveLive(draftSources, nextDest, autoEnhanceOnIngest, driveFolderName);
      } else {
        const kind: PipelineSourceKind = target === "source_drive" ? "google_drive" : "local_folder";
        const nextSources = draftSources.some((s) => s.kind === kind)
          ? draftSources.map((s) => (s.kind === kind ? { ...s, enabled: true, localPath: picked } : s))
          : [...draftSources, { ...defaultSourceForKind(kind, true), localPath: picked }];
        setDraftSources(nextSources);
        autoSaveLive(nextSources, draftDest, autoEnhanceOnIngest, driveFolderName);
        if (target === "source_drive" && isDesktop && typeof backend.saveCloudSettings === "function") {
          const base = cloudSettings ?? {
            vaultFolder: null, autoSyncVaultOnStartup: true, autoWriteXmpOnPublish: true,
            googleClientId: null, defaultAlbumTitle: "DarkKnight", defaultPublishFormat: "ultraHdrJpeg" as const,
          };
          await backend.saveCloudSettings({ ...base, vaultFolder: picked }).catch(() => {});
        }
      }
    } catch (err) {
      showToast("Folder picker failed", err instanceof Error ? err.message : String(err), "error");
    } finally {
      locksRef.current.folder = false;
    }
  };

  const purgePhotoSubset = async (
    predicate: (p: (typeof allPhotos)[number]) => boolean,
    doneTitle: string
  ) => {
    if (locksRef.current.clean || isSyncInFlight()) {
      if (isSyncInFlight()) showToast("Sync in progress", "Wait for active sync to finish before clearing queue.", "info");
      return;
    }
    locksRef.current.clean = true;
    setCleaningQueue(true);
    try {
      const live = await backend.listPhotos().catch(() => allPhotos);
      const targets = live.filter(predicate);
      for (const p of targets) {
        removeOutboxItem(p.id);
        unstageFromCleanupTrash([p.id]);
        await backend.deletePhotoFromCatalog(p.id).catch(() => {});
      }
      await bridgeRef.current.refreshCatalog();
      showToast(doneTitle, `Removed ${targets.length} from queue (originals untouched)`, "success");
    } catch (err) {
      showToast("Cleanup failed", err instanceof Error ? err.message : String(err), "error");
    } finally {
      locksRef.current.clean = false;
      setCleaningQueue(false);
    }
  };

  const clearDemoPhotosIfPureDemo = async () => {
    const live = await backend.listPhotos().catch(() => allPhotos);
    if (live.length === 0 || !live.every((p) => p.filePath.startsWith("demo://"))) return;
    for (const demo of live) {
      removeOutboxItem(demo.id);
      unstageFromCleanupTrash([demo.id]);
      await backend.deletePhotoFromCatalog(demo.id).catch(() => {});
    }
    await bridgeRef.current.refreshCatalog();
  };

  const persistWebCredentialsIfNeeded = (): boolean => {
    if (isDesktop) return true;
    if (draftMode === "pipeline") {
      setGoogleWebClientId(googleClientId);
      return persistWebProxy(cfProxyInput);
    }
    if (googleClientId.trim()) {
      setGoogleWebClientId(googleClientId);
    }
    return true;
  };

  const executeSyncForSources = async (sources: PipelineSourceConfig[]) => {
    locksRef.current.sync = true;
    try {
      if (isSandbox) await clearDemoPhotosIfPureDemo();
      const activeCfg = savePipelineConfig(
        buildConfig(sources, draftDest, autoEnhanceOnIngest, driveFolderName, draftMode)
      );
      const res = await syncPipelineSources({
        config: activeCfg, isDesktop, backend, existingPhotos: allPhotos,
        importBrowserFiles: async (files) => { await importBrowserFiles(files); },
        refreshCatalog: () => bridgeRef.current.refreshCatalog(),
        triggerDevicePicker: () => onTriggerDevicePicker?.(),
        openGooglePhotosPicker: () => openPublishModal("publish"),
        allowInteractiveAuth: true,
      });
      if (!res.joinedExistingSync) {
        showToast(res.message, undefined, "success");
        if (res.importedCount > 0) setActiveModule("inbox");
      }
    } catch (err) {
      showToast("Sync error", err instanceof Error ? err.message : String(err), "error");
    } finally {
      locksRef.current.sync = false;
    }
  };

  const handleStartPipeline = async () => {
    if (locksRef.current.gate) return;
    locksRef.current.gate = true;
    setGateBusy(true);
    try {
      if (!persistWebCredentialsIfNeeded()) return;
      if (enabledSources.length === 0) {
        showToast("Select at least one source", "Pick where photos come from.", "error");
        return;
      }
      await clearDemoPhotosIfPureDemo();
      setActiveModule("inbox");
      const finalCfg = savePipelineConfig(
        buildConfig(draftSources, draftDest, autoEnhanceOnIngest, driveFolderName, draftMode)
      );
      showToast(
        draftMode === "cleanup" ? "Cleanup mode ready" : "Pipeline active",
        draftMode === "cleanup"
          ? "Swipe Left to Trash · Swipe Right to Keep"
          : `${sourcesSummary} → ${destSummary}`,
        "success"
      );
      if (hasAutoSyncPipelineSource(finalCfg.sources, isDesktop)) {
        void syncPipelineSources({
          config: finalCfg, isDesktop, backend, existingPhotos: allPhotos,
          importBrowserFiles: async (files) => { await importBrowserFiles(files); },
          refreshCatalog: () => bridgeRef.current.refreshCatalog(),
          triggerDevicePicker: () => onTriggerDevicePicker?.(),
          openGooglePhotosPicker: () => openPublishModal("publish"),
          allowInteractiveAuth: false,
        }).catch(() => {});
      }
    } catch (err) {
      showToast("Could not start pipeline", err instanceof Error ? err.message : String(err), "error");
    } finally {
      locksRef.current.gate = false;
      setGateBusy(false);
    }
  };

  const handleSyncNow = async () => {
    if (locksRef.current.sync || isSyncInFlight()) return;
    if (!persistWebCredentialsIfNeeded()) return;
    if (enabledSources.length === 0) {
      setActiveStage("sources");
      showToast("Select at least one source", "Enable a photo source before syncing.", "error");
      return;
    }

    const hasAuto = hasAutoSyncPipelineSource(enabledSources, isDesktop);

    // Synchronous user-gesture fast path for mobile/web device picker (preserves iOS Safari activation!)
    if (!isDesktop && !hasAuto && enabledKinds.has("device_picker")) {
      savePipelineConfig(
        buildConfig(draftSources, draftDest, autoEnhanceOnIngest, driveFolderName, draftMode)
      );
      onTriggerDevicePicker?.();
      return;
    }

    // Desktop local folder with no path chosen yet -> prompt native folder picker instead of browser <input>
    if (isDesktop && !hasAuto && enabledKinds.has("local_folder")) {
      const picked = await backend.pickImportFolder().catch(() => null);
      if (!picked) return;
      const updatedSources = draftSources.map((s) =>
        s.kind === "local_folder" ? { ...s, enabled: true, localPath: picked } : s
      );
      setDraftSources(updatedSources);
      await executeSyncForSources(updatedSources);
      return;
    }

    await executeSyncForSources(draftSources);
  };

  const handlePreviewSample = async () => {
    if (locksRef.current.gate) return;
    locksRef.current.gate = true;
    setGateBusy(true);
    try {
      enterSampleSandbox(draftMode);
      await loadDemoGallery();
      setActiveModule("inbox");
      showToast(
        draftMode === "cleanup" ? "Sample Cleanup active" : "Sample Pipeline active",
        draftMode === "cleanup"
          ? "Swipe left to stage Trash — no real files are touched"
          : "Swipe right to approve — no real uploads happen",
        "info"
      );
    } finally {
      locksRef.current.gate = false;
      setGateBusy(false);
    }
  };

  // Live 1-line summaries & health status dots for the interactive stage rail
  const sourcesSummary =
    enabledSources.length === 0
      ? "None"
      : enabledSources.map((s) => shortSourceLabel(s.kind)).join(" · ");
  const polishSummary = !autoEnhanceOnIngest
    ? `Manual · ${rejectedSourceAction === "delete" ? "Delete" : "Skip"}`
    : `${defaultLook[0].toUpperCase()}${defaultLook.slice(1)} · ${rejectedSourceAction === "delete" ? "Delete" : "Skip"}`;
  const destSummary =
    draftDest.kind === "google_photos"
      ? "Google Photos"
      : draftDest.kind === "local_folder"
        ? "Local Folder"
        : "Save to Device";

  const hasValidWebProxy =
    !cfProxyError && Boolean(normalizeCloudflareProxyUrl(cfProxyInput));
  const { sourcesReady, destinationReady: destReady } = evaluatePipelineHealth({
    sources: draftSources,
    destination: draftMode === "cleanup" ? null : draftDest,
    workflowMode: draftMode,
    isDesktop,
    googleConnected,
    vaultFolderFallback: cloudSettings?.vaultFolder,
    cloudflareProxyUrl: cfProxyInput,
    cloudflareProxyInvalid: Boolean(cfProxyError),
    driveFolderNameOverride: driveFolderName,
    setupCompleted: true,
    isSandbox: false,
  });

  const localCleanupPath =
    draftSources.find((s) => s.kind === "local_folder")?.localPath ?? null;

  return (
    <>
      <section
        className={`pipeline-view ${isGate ? "is-gate" : "is-live"}`}
        data-testid={isGate ? "pipeline-setup-gate" : "pipeline-view"}
      >
        <div className="pipeline-container">
          {isGate && gateStep === "role" ? (
            <RoleWelcomeGate
              isDesktop={isDesktop}
              isStandalone={isStandalone}
              installMode={installMode}
              isIos={isIos}
              gateBusy={gateBusy}
              onChooseRole={handleChooseGateRole}
              onInstallApp={handleInstallWebApp}
              onTrySample={() => void handlePreviewSample()}
            />
          ) : (
            <>
              {isGate && (
                <div className="gate-step-backbar">
                  <button
                    type="button"
                    className="gate-back-role-btn"
                    data-testid="btn-gate-change-role"
                    onClick={() => setGateStep("role")}
                  >
                    <ArrowLeft size={14} />
                    <span>Change mode</span>
                  </button>
                  <span className="gate-step-indicator">Step 2 of 2</span>
                </div>
              )}

              {draftMode === "cleanup" ? (
                <>
                  <header className={`pipeline-live-header ${isGate ? "pipeline-gate-unified" : ""}`}>
                    {isSandbox && !isGate && (
                      <div className="pipeline-sandbox-banner">
                        <span>Sample cleanup preview · No real files touched</span>
                        <button
                          type="button"
                          className="dk-btn dk-btn-secondary"
                          data-testid="btn-exit-sandbox"
                          onClick={() => exitSampleSandbox()}
                        >
                          Configure Real Folder
                        </button>
                      </div>
                    )}
                    <div className="pipeline-command-bar">
                      <div className="pipeline-command-left">
                        {isGate && (
                          <div className="pipeline-brand-mark">
                            <BrandLogo size={20} />
                            <span>DarkKnight</span>
                          </div>
                        )}
                        <h1>{isGate ? "Photo Deleter Setup" : "Cleanup Settings"}</h1>
                        {!isGate && (
                          <span
                            className={`pipeline-state-pill ${
                              justSaved ? "is-saved" : sourcesReady ? "is-active" : "is-warn"
                            }`}
                            data-testid="pipeline-state-pill"
                          >
                            {justSaved ? (
                              <>
                                <Check size={11} />
                                <span>Saved</span>
                              </>
                            ) : sourcesReady ? (
                              <>
                                <Check
                                  size={11}
                                  strokeWidth={2.75}
                                  className="state-check"
                                  aria-hidden="true"
                                />
                                <span>Active</span>
                              </>
                            ) : (
                              <>
                                <span className="state-dot" aria-hidden="true" />
                                <span>Needs setup</span>
                              </>
                            )}
                          </span>
                        )}
                      </div>
                      {!isGate && (
                        <button
                          type="button"
                          className="dk-btn dk-btn-primary pipeline-sync-btn"
                          data-testid="btn-pipeline-sync-now"
                          disabled={syncing || enabledSources.length === 0}
                          onClick={() => void handleSyncNow()}
                        >
                          {syncing ? <Loader2 size={14} className="spin" /> : <RefreshCw size={14} />}
                          <span>{syncing ? "Scanning…" : "Load Photos"}</span>
                        </button>
                      )}
                    </div>
                    {!isGate && (
                      <RoleModeSwitcher mode={draftMode} onSelectMode={handleSelectWorkflowMode} />
                    )}
                  </header>

                  <CleanupSetupBody
                    isDesktop={isDesktop}
                    isGate={isGate}
                    isStandalone={isStandalone}
                    installMode={installMode}
                    isIos={isIos}
                    localFolderPath={localCleanupPath}
                    burstSensitivity={burstSensitivity}
                    onPickLocalFolder={() => void handlePickDesktopFolder("source_local")}
                    onChangeBurstSensitivity={(sens) => {
                      setBurstSensitivity(sens);
                      flashSaved();
                    }}
                    onInstallApp={handleInstallWebApp}
                  />
                </>
              ) : (
                <>
                  {!isGate && (
                    <RoleModeSwitcher mode={draftMode} onSelectMode={handleSelectWorkflowMode} />
                  )}
                  <PipelineStageHeader
                    isGate={isGate}
                    isSandbox={isSandbox}
                    activeStage={activeStage}
                    sourcesSummary={sourcesSummary}
                    polishSummary={polishSummary}
                    destSummary={destSummary}
                    sourcesReady={sourcesReady}
                    destReady={destReady}
                    hasEnabledSources={enabledSources.length > 0}
                    justSaved={justSaved}
                    syncing={syncing}
                    syncStatus={syncStatus}
                    onSelectStage={setActiveStage}
                    onExitSandbox={() => exitSampleSandbox()}
                    onSyncNow={() => void handleSyncNow()}
                  />

                  {isGate && !isDesktop && !isStandalone && activeStage === "sources" && (
                    <SetupInstallAppCard
                      installMode={installMode}
                      isIos={isIos}
                      onInstallApp={handleInstallWebApp}
                    />
                  )}

                  {activeStage === "sources" && (
                    <PipelineSourcesStage
                      isDesktop={isDesktop}
                      draftSources={draftSources}
                      enabledKinds={enabledKinds}
                      driveFolderName={driveFolderName}
                      vaultFolderFallback={cloudSettings?.vaultFolder}
                      googleConnected={googleConnected}
                      googleClientId={googleClientId}
                      hasValidWebProxy={hasValidWebProxy}
                      authBusy={authBusy}
                      onToggleSource={handleToggleSource}
                      onChangeDriveFolderName={setDriveFolderName}
                      onBlurDriveFolderName={() =>
                        autoSaveLive(draftSources, draftDest, autoEnhanceOnIngest, driveFolderName)
                      }
                      onPickDesktopFolder={(t) => void handlePickDesktopFolder(t)}
                      onChangeClientId={setGoogleClientId}
                      onBlurClientId={() => {
                        if (!isDesktop) {
                          setGoogleWebClientId(googleClientId);
                          flashSaved();
                        }
                      }}
                      onSignIn={() => void handleGoogleSignIn()}
                      onSignOut={signOutGoogleWeb}
                    />
                  )}

                  {activeStage === "polish" && (
                    <PipelineAutoPolishStage
                      defaultLook={defaultLook}
                      burstSensitivity={burstSensitivity}
                      rejectedSourceAction={rejectedSourceAction}
                      autoEnhanceOnIngest={autoEnhanceOnIngest}
                      preferCr3={preferCr3}
                      pendingCount={isGate ? 0 : queueCounts.pending}
                      onChangeRejectedSourceAction={handleChangeRejectedSourceAction}
                      onChangeDefaultLook={(look) => {
                        setPreferredAutoLook(look);
                        flashSaved();
                        if (!isGate && autoEnhanceOnIngest) {
                          const count = reapplyAutoLookToPendingPhotos({
                            photos: allPhotosRef.current,
                            look,
                            priorityPhotoId: readInboxResumePhotoId(),
                            backend,
                            getCachedThumbUrl: (id) => cache.getThumbnail(id)?.dataUrl ?? null,
                            getLatestPhoto: (id) =>
                              allPhotosRef.current.find((p) => p.id === id) ?? null,
                            onPhotoEnhanced: (updated) =>
                              bridgeRef.current.patchLocalPhoto(updated),
                          });
                          const label =
                            INBOX_AUTO_LOOKS.find((l) => l.key === look)?.label ?? look;
                          if (count > 0) {
                            showToast(
                              `Auto-Polish: ${label}`,
                              `Updating ${count} pending ${count === 1 ? "photo" : "photos"} in Review`,
                              "success"
                            );
                          }
                        }
                      }}
                      onChangeBurstSensitivity={(sens) => {
                        setBurstSensitivity(sens);
                        flashSaved();
                      }}
                      onToggleAutoEnhance={handleToggleAutoEnhance}
                      onTogglePreferCr3={handleTogglePreferCr3}
                      onOpenReview={() => setActiveModule("inbox")}
                    />
                  )}

                  {activeStage === "destination" && (
                    <PipelineDestinationStage
                      isDesktop={isDesktop}
                      draftDest={draftDest}
                      cfProxyInput={cfProxyInput}
                      cfProxyError={cfProxyError}
                      googleConnected={googleConnected}
                      googleClientId={googleClientId}
                      authBusy={authBusy}
                      onSelectDestKind={handleSelectDestKind}
                      onUpdateDest={handleUpdateDest}
                      onBlurAlbum={() =>
                        autoSaveLive(draftSources, draftDest, autoEnhanceOnIngest, driveFolderName)
                      }
                      onChangeCfProxy={(v) => {
                        setCfProxyInput(v);
                        if (cfProxyError) setCfProxyError(null);
                      }}
                      onBlurCfProxy={() => persistWebProxy(cfProxyInput)}
                      onPickDestFolder={() => void handlePickDesktopFolder("dest_local")}
                      onChangeClientId={setGoogleClientId}
                      onBlurClientId={() => {
                        if (!isDesktop) {
                          setGoogleWebClientId(googleClientId);
                          flashSaved();
                        }
                      }}
                      onSignIn={() => void handleGoogleSignIn()}
                      onSignOut={signOutGoogleWeb}
                    />
                  )}
                </>
              )}

              {!isGate && (
                <PipelineMaintenanceDrawer
                  isDesktop={isDesktop}
                  ledgerCounts={ledgerCounts}
                  queueCounts={queueCounts}
                  cleaningQueue={cleaningQueue}
                  showInstallApp={installMode !== "hidden"}
                  onRemoveDemoPhotos={() =>
                    void purgePhotoSubset(
                      (p) => p.filePath.startsWith("demo://"),
                      "Sample photos removed"
                    )
                  }
                  onClearPendingQueue={() =>
                    void purgePhotoSubset(
                      (p) => p.flag === "none" || p.filePath.startsWith("demo://"),
                      "Unreviewed queue cleared"
                    )
                  }
                  onClearAllQueue={() =>
                    void purgePhotoSubset(() => true, "Queue cleared — ready for a fresh start")
                  }
                  onResetMemory={() => {
                    clearProcessedLedger();
                    clearDiscardMemory();
                    clearAllPipelineSourceSyncCursors();
                    setDraftSources((prev) => prev.map((s) => ({ ...s, lastSyncedAt: null })));
                    setLedgerTick((n) => n + 1);
                    showToast(
                      "Sync history cleared",
                      "Future syncs will re-include older files",
                      "info"
                    );
                  }}
                  onInstallApp={handleInstallWebApp}
                />
              )}

              {isGate && (
                <footer className="pipeline-footer">
                  <div className="pipeline-gate-actions">
                    {draftMode === "cleanup" ? (
                      <button
                        type="button"
                        className="dk-btn dk-btn-primary pipeline-hero-cta"
                        data-testid="btn-gate-start-cleanup"
                        disabled={gateBusy || enabledSources.length === 0}
                        onClick={() => void handleStartPipeline()}
                      >
                        <span>{gateBusy ? "Starting…" : "Start Cleaning"}</span>
                        <ArrowRight size={15} />
                      </button>
                    ) : (
                      <>
                        {activeStage !== "sources" && (
                          <button
                            type="button"
                            className="dk-btn dk-btn-secondary"
                            onClick={() =>
                              setActiveStage(activeStage === "destination" ? "polish" : "sources")
                            }
                          >
                            ← Back
                          </button>
                        )}
                        {activeStage === "sources" ? (
                          <button
                            type="button"
                            className="dk-btn dk-btn-primary pipeline-hero-cta"
                            data-testid="btn-gate-next-polish"
                            disabled={enabledSources.length === 0}
                            onClick={() => setActiveStage("polish")}
                          >
                            <span>Next: Auto-Polish</span>
                            <ArrowRight size={15} />
                          </button>
                        ) : activeStage === "polish" ? (
                          <button
                            type="button"
                            className="dk-btn dk-btn-primary pipeline-hero-cta"
                            data-testid="btn-gate-next-dest"
                            onClick={() => setActiveStage("destination")}
                          >
                            <span>Next: Output</span>
                            <ArrowRight size={15} />
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="dk-btn dk-btn-primary pipeline-hero-cta"
                            data-testid="btn-gate-start-pipeline"
                            disabled={gateBusy}
                            onClick={() => void handleStartPipeline()}
                          >
                            <span>{gateBusy ? "Starting…" : "Start Pipeline"}</span>
                            <ArrowRight size={15} />
                          </button>
                        )}
                      </>
                    )}
                  </div>
                  <button
                    type="button"
                    className="pipeline-sandbox-link"
                    data-testid="btn-gate-try-sample"
                    disabled={gateBusy}
                    onClick={() => void handlePreviewSample()}
                  >
                    {draftMode === "cleanup"
                      ? "Try with sample photos"
                      : "Preview with sample photos"}
                  </button>
                </footer>
              )}
            </>
          )}
        </div>
      </section>

      <PwaInstallGuideModal open={iosInstallOpen} onClose={() => setIosInstallOpen(false)} />
    </>
  );
};
