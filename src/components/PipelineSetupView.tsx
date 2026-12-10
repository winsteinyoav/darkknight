import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowRight } from "lucide-react";
import type {
  PipelineConfig,
  PipelineDestinationConfig,
  PipelineDestinationKind,
  PipelineSourceConfig,
  PipelineSourceKind,
} from "../types/pipeline";
import { unstageFromCleanupTrash } from "../services/cleanupTrashStore";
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
  getEffectiveMaxDriveCacheGb,
  getEffectiveWifiOnlyBackgroundSync,
  hasAutoSyncPipelineSource,
  savePipelineConfig,
  usePipelineConfig,
} from "../services/pipelineConfig";
import { evictDriveCache, getDriveCacheStats } from "../services/backend/tauriClient";
import type { DriveCacheStats } from "../types/ipc";
import { clearDiscardMemory } from "../services/discardMemory";
import { removeOutboxItem } from "../services/outboxStore";
import { clearProcessedLedger, getProcessedLedgerCounts } from "../services/processedLedger";
import { syncPipelineSources } from "../services/pipelineSync";
import { isSyncInFlight, useSyncStatus } from "../services/syncStatusStore";
import {
  INBOX_AUTO_LOOKS,
  reapplyAutoLookToPendingPhotos,
  setBurstSensitivity,
  setHighlightBlinkiesEnabled,
  setPreferredAutoLook,
  useBurstSensitivity,
  useHighlightBlinkies,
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
  ensureRustGoogleSessionToken,
  getFriendlyAndroidPathLabel,
  hasAndroidAuthBridge,
  importAndroidClientSecretJson,
  isAndroidNativeRuntime,
  saveAndroidClientConfig,
  scheduleAndroidUnmeteredWifiSync,
  signOutAndroidAuth,
  startAndroidOAuthFlow,
  useAndroidAuthStatus,
} from "../services/androidNativeBridge";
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
  const androidAuth = useAndroidAuthStatus();
  const { installMode } = usePwaInstall();
  const isAndroid = isAndroidNativeRuntime();

  const [activeStage, setActiveStage] = useState<PipelineStageId>("sources");
  const [visitedStages, setVisitedStages] = useState<ReadonlySet<PipelineStageId>>(
    () => new Set<PipelineStageId>(["sources"])
  );
  const selectStage = useCallback((stage: PipelineStageId) => {
    setActiveStage(stage);
    setVisitedStages((prev) => {
      if (prev.has(stage)) return prev;
      const next = new Set(prev);
      next.add(stage);
      return next;
    });
  }, []);
  const [draftSources, setDraftSources] = useState<PipelineSourceConfig[]>(() =>
    config.sources.length > 0
      ? config.sources
      : [
          defaultSourceForKind(
            isAndroidNativeRuntime()
              ? "local_folder"
              : isDesktop
                ? "google_drive"
                : "device_picker",
            isDesktop
          ),
        ]
  );
  const [draftDest, setDraftDest] = useState<PipelineDestinationConfig>(() =>
    config.destination ??
    defaultDestinationForPlatform(isDesktop, {
      albumTitle: cloudSettings?.defaultAlbumTitle ?? "DarkKnight",
    })
  );
  const [autoEnhanceOnIngest, setAutoEnhanceOnIngest] = useState(() => config.autoEnhanceOnIngest);
  const [wifiOnlyBackgroundSync, setWifiOnlyBackgroundSync] = useState(() =>
    getEffectiveWifiOnlyBackgroundSync(config)
  );
  const [maxDriveCacheGb, setMaxDriveCacheGb] = useState(() =>
    getEffectiveMaxDriveCacheGb(config)
  );
  const [driveCacheStats, setDriveCacheStats] = useState<DriveCacheStats | null>(null);
  const [freeingDriveCache, setFreeingDriveCache] = useState(false);
  const [driveFolderName, setDriveFolderName] = useState(
    () => config.sources.find((s) => s.kind === "google_drive")?.driveFolderName ?? "image.canon"
  );
  const [googleClientId, setGoogleClientId] = useState(() =>
    isAndroid ? (androidAuth?.clientId ?? "") : getGoogleWebClientId()
  );
  const [googleClientSecret, setGoogleClientSecret] = useState("");
  const [cfProxyInput, setCfProxyInput] = useState(() => getCloudflareProxyUrl());
  const [cfProxyError, setCfProxyError] = useState<string | null>(null);
  const defaultLook = usePreferredAutoLook();
  const burstSensitivity = useBurstSensitivity();
  const blinkBlownHighlights = useHighlightBlinkies();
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

  useEffect(() => {
    if (isAndroid && androidAuth?.clientId && !googleClientId) {
      setGoogleClientId(androidAuth.clientId);
    }
  }, [isAndroid, androidAuth?.clientId, googleClientId]);

  const refreshDriveCacheStats = useCallback(async () => {
    if (!isAndroid) return;
    try {
      const fn = backend.getDriveCacheStats ?? getDriveCacheStats;
      const stats = await fn();
      setDriveCacheStats(stats);
    } catch {
      // ignore when cache stats command unavailable in non-Tauri env
    }
  }, [isAndroid, backend]);

  useEffect(() => {
    if (isAndroid) {
      void refreshDriveCacheStats();
    }
  }, [isAndroid, refreshDriveCacheStats]);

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
  const googleConnected = Boolean(
    isAndroid
      ? androidAuth?.connected
      : isDesktop
        ? authStatus?.connected
        : webAuth.connected
  );

  const buildConfig = useCallback(
    (
      s: PipelineSourceConfig[],
      d: PipelineDestinationConfig,
      a: boolean,
      f: string,
      extra?: { wifiOnlyBackgroundSync?: boolean; maxDriveCacheGb?: number }
    ): PipelineConfig =>
      buildPipelineConfigFromDraft(isDesktop, s, d, a, f, {
        wifiOnlyBackgroundSync: extra?.wifiOnlyBackgroundSync ?? wifiOnlyBackgroundSync,
        maxDriveCacheGb: extra?.maxDriveCacheGb ?? maxDriveCacheGb,
      }),
    [isDesktop, wifiOnlyBackgroundSync, maxDriveCacheGb]
  );

  // Instant auto-save on live Pipeline tab (never locks user back onto Gate if 0 sources momentarily unchecked)
  const autoSaveLive = useCallback(
    (
      sources: PipelineSourceConfig[],
      dest: PipelineDestinationConfig,
      autoEnhance: boolean,
      folder: string,
      extra?: { wifiOnlyBackgroundSync?: boolean; maxDriveCacheGb?: number }
    ) => {
      if (isGate || isSandbox) return;
      if (!sources.some((s) => s.enabled)) return;
      savePipelineConfig(buildConfig(sources, dest, autoEnhance, folder, extra));
      flashSaved();
    },
    [isGate, isSandbox, buildConfig, flashSaved]
  );

  const handleInstallWebApp = useCallback(() => {
    void triggerPwaInstall().then((outcome) => {
      if (outcome === "show-ios-guide") {
        window.dispatchEvent(new Event("dk-open-ios-install-guide"));
      }
    });
  }, []);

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

  const handleToggleWifiOnlyBackgroundSync = (enabled: boolean) => {
    setWifiOnlyBackgroundSync(enabled);
    if (isAndroid) {
      scheduleAndroidUnmeteredWifiSync(enabled, 30);
    }
    autoSaveLive(draftSources, draftDest, autoEnhanceOnIngest, driveFolderName, {
      wifiOnlyBackgroundSync: enabled,
    });
  };

  const handleChangeMaxDriveCacheGb = (gb: number) => {
    setMaxDriveCacheGb(gb);
    autoSaveLive(draftSources, draftDest, autoEnhanceOnIngest, driveFolderName, {
      maxDriveCacheGb: gb,
    });
  };

  const handleFreeDriveCache = async () => {
    if (freeingDriveCache) return;
    setFreeingDriveCache(true);
    try {
      const fn = backend.evictDriveCache ?? evictDriveCache;
      const res = await fn(0);
      await refreshDriveCacheStats();
      const freedMb = Math.round(res.freedBytes / (1024 * 1024));
      showToast(
        res.evictedFiles > 0
          ? `Freed ${freedMb > 0 ? `${freedMb} MB` : `${res.evictedFiles} cached files`}`
          : "RAW cache is already clean",
        "Drive originals and Pictures/DarkKnight exports were not touched.",
        "success"
      );
    } catch (err) {
      showToast("Cache cleanup failed", err instanceof Error ? err.message : String(err), "error");
    } finally {
      setFreeingDriveCache(false);
    }
  };

  const handleSaveAndroidClientConfig = () => {
    if (!isAndroid) return;
    const cid = googleClientId.trim();
    if (!cid) {
      showToast("Google Client ID needed", "Import client_secret.json or paste your Client ID.", "info");
      return;
    }
    const res = saveAndroidClientConfig(cid, googleClientSecret);
    if (res.ok) {
      flashSaved();
      showToast("Google OAuth config saved", "Stored securely in Android Keystore.", "success");
    } else {
      showToast("Couldn't save OAuth config", res.error || "Check your Client ID", "error");
    }
  };

  const handleImportClientSecretJson = async (jsonContent: string) => {
    if (!isAndroid) return;
    try {
      const res = importAndroidClientSecretJson(jsonContent);
      if (!res.ok) {
        showToast("Invalid client_secret.json", res.error || "Could not parse Google OAuth JSON", "error");
        return;
      }
      if (res.clientId) {
        setGoogleClientId(res.clientId);
      }
      if (typeof backend.importGoogleOAuthClientJson === "function") {
        await backend.importGoogleOAuthClientJson(jsonContent).catch(() => null);
      }
      flashSaved();
      showToast(
        "Imported client_secret.json",
        res.clientId ? `Client ID saved (${res.clientId.slice(0, 20)}…)` : "Ready to sign in with Google",
        "success"
      );
    } catch (err) {
      showToast("Import failed", err instanceof Error ? err.message : String(err), "error");
    }
  };

  const handleGoogleSignIn = async () => {
    if (isAndroid) {
      if (locksRef.current.auth) return;
      if (!hasAndroidAuthBridge()) {
        showToast("Android Auth unavailable", "Update DarkKnight APK to enable native Google Sign-In.", "error");
        return;
      }
      if (!androidAuth?.hasClientConfig && !googleClientId.trim()) {
        showToast(
          "Google OAuth config needed",
          "Tap Import client_secret.json first, then tap Sign in.",
          "info"
        );
        return;
      }
      if (!androidAuth?.hasClientConfig && googleClientId.trim()) {
        saveAndroidClientConfig(googleClientId.trim(), googleClientSecret);
      }
      locksRef.current.auth = true;
      setAuthBusy(true);
      try {
        await startAndroidOAuthFlow();
        const pushToken = backend.setGoogleSessionToken
          ? (p: { accessToken: string; expiresInSec?: number }) => backend.setGoogleSessionToken!(p)
          : undefined;
        await ensureRustGoogleSessionToken(false, pushToken).catch(() => {});
        showToast(
          "Signed in with Google",
          "Connected · Permanently encrypted in Android Keystore",
          "success"
        );
      } catch (err) {
        showToast("Couldn't sign in", err instanceof Error ? err.message : String(err), "error");
      } finally {
        locksRef.current.auth = false;
        setAuthBusy(false);
      }
      return;
    }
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

  const handleGoogleSignOut = () => {
    if (isAndroid) {
      signOutAndroidAuth();
      showToast("Signed out of Google", "Tokens removed from Android Keystore.", "info");
      return;
    }
    signOutGoogleWeb();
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
        const isAndroid = isAndroidNativeRuntime();
        const friendlyLabel =
          isAndroid && kind === "local_folder"
            ? getFriendlyAndroidPathLabel(picked)
            : undefined;
        const nextSources = draftSources.some((s) => s.kind === kind)
          ? draftSources.map((s) =>
              s.kind === kind
                ? { ...s, enabled: true, localPath: picked, ...(friendlyLabel ? { label: friendlyLabel } : {}) }
                : s
            )
          : [
              ...draftSources,
              {
                ...defaultSourceForKind(kind, true),
                localPath: picked,
                ...(friendlyLabel ? { label: friendlyLabel } : {}),
              },
            ];
        setDraftSources(nextSources);
        if (target === "source_drive" && isDesktop && typeof backend.saveCloudSettings === "function") {
          const base = cloudSettings ?? {
            vaultFolder: null, autoSyncVaultOnStartup: true, autoWriteXmpOnPublish: true,
            googleClientId: null, defaultAlbumTitle: "DarkKnight", defaultPublishFormat: "ultraHdrJpeg" as const,
          };
          await backend.saveCloudSettings({ ...base, vaultFolder: picked }).catch(() => {});
        }
        if (isAndroid && target === "source_local" && !isGate) {
          await executeSyncForSources(nextSources);
        } else {
          autoSaveLive(nextSources, draftDest, autoEnhanceOnIngest, driveFolderName);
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
    setGoogleWebClientId(googleClientId);
    return persistWebProxy(cfProxyInput);
  };

  const executeSyncForSources = async (sources: PipelineSourceConfig[]) => {
    locksRef.current.sync = true;
    try {
      if (isSandbox) await clearDemoPhotosIfPureDemo();
      const activeCfg = savePipelineConfig(
        buildConfig(sources, draftDest, autoEnhanceOnIngest, driveFolderName)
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
        buildConfig(draftSources, draftDest, autoEnhanceOnIngest, driveFolderName)
      );
      const isAndroid = isAndroidNativeRuntime();
      const shouldAutoSync =
        hasAutoSyncPipelineSource(finalCfg.sources, isDesktop) ||
        (isAndroid && finalCfg.sources.some((s) => s.enabled && s.kind === "local_folder"));
      showToast("Pipeline active", `${sourcesSummary} → ${destSummary}`, "success");
      if (shouldAutoSync) {
        void syncPipelineSources({
          config: finalCfg,
          isDesktop,
          backend,
          existingPhotos: allPhotos,
          importBrowserFiles: async (files) => {
            await importBrowserFiles(files);
          },
          refreshCatalog: () => bridgeRef.current.refreshCatalog(),
          triggerDevicePicker: () => onTriggerDevicePicker?.(),
          openGooglePhotosPicker: () => openPublishModal("publish"),
          allowInteractiveAuth: isAndroid,
        })
          .then((res) => {
            if (!res.joinedExistingSync && res.importedCount > 0) {
              showToast(res.message, undefined, "success");
            }
          })
          .catch((err) => {
            if (isAndroid) {
              showToast(
                "Gallery scan paused",
                err instanceof Error ? err.message : String(err),
                "info"
              );
            }
          });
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
      selectStage("sources");
      showToast("Select at least one source", "Enable a photo source before syncing.", "error");
      return;
    }

    const hasAuto =
      hasAutoSyncPipelineSource(enabledSources, isDesktop) ||
      (isAndroidNativeRuntime() && enabledKinds.has("local_folder"));

    // Synchronous user-gesture fast path for mobile/web device picker (preserves iOS Safari activation!)
    if (!isDesktop && !hasAuto && enabledKinds.has("device_picker")) {
      savePipelineConfig(
        buildConfig(draftSources, draftDest, autoEnhanceOnIngest, driveFolderName)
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
      enterSampleSandbox();
      await loadDemoGallery();
      setActiveModule("inbox");
      showToast(
        "Sample Pipeline active",
        "Swipe right to approve — no real uploads happen",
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
      : enabledSources
          .map((s) =>
            isAndroid && s.kind === "local_folder"
              ? "Android Gallery"
              : shortSourceLabel(s.kind)
          )
          .join(" · ");
  const polishSummary = !autoEnhanceOnIngest
    ? "Manual"
    : `${defaultLook[0].toUpperCase()}${defaultLook.slice(1)}`;
  const destSummary =
    draftDest.kind === "google_photos"
      ? "Google Photos"
      : draftDest.kind === "local_folder"
        ? "Local Folder"
        : isAndroid
          ? "Android Gallery"
          : "Save to Device";

  const hasValidWebProxy =
    !cfProxyError && Boolean(normalizeCloudflareProxyUrl(cfProxyInput));
  const { sourcesReady, destinationReady: destReady } = evaluatePipelineHealth({
    sources: draftSources,
    destination: draftDest,
    isDesktop,
    googleConnected,
    vaultFolderFallback: cloudSettings?.vaultFolder,
    cloudflareProxyUrl: cfProxyInput,
    cloudflareProxyInvalid: Boolean(cfProxyError),
    driveFolderNameOverride: driveFolderName,
    setupCompleted: true,
    isSandbox: false,
  });

  return (
    <section
      className={`pipeline-view ${isGate ? "is-gate" : "is-live"}`}
      data-testid={isGate ? "pipeline-setup-gate" : "pipeline-view"}
    >
      <div className="pipeline-container">
        <PipelineStageHeader
          isGate={isGate}
          isSandbox={isSandbox}
          activeStage={activeStage}
          visitedStages={visitedStages}
          sourcesSummary={sourcesSummary}
          polishSummary={polishSummary}
          destSummary={destSummary}
          sourcesReady={sourcesReady}
          destReady={destReady}
          hasEnabledSources={enabledSources.length > 0}
          justSaved={justSaved}
                    syncing={syncing}
                    syncStatus={syncStatus}
                    onSelectStage={selectStage}
                    onExitSandbox={() => exitSampleSandbox()}
                    onSyncNow={() => void handleSyncNow()}
                  />

                  {activeStage === "sources" && (
                    <PipelineSourcesStage
                      isDesktop={isDesktop}
                      draftSources={draftSources}
                      enabledKinds={enabledKinds}
                      driveFolderName={driveFolderName}
                      vaultFolderFallback={cloudSettings?.vaultFolder}
                      googleConnected={googleConnected}
                      googleClientId={googleClientId}
                      googleClientSecret={googleClientSecret}
                      hasAndroidClientConfig={Boolean(androidAuth?.hasClientConfig)}
                      isBundledAndroidOAuth={Boolean(androidAuth?.isBundledConfig)}
                      hasValidWebProxy={hasValidWebProxy}
                      authBusy={authBusy}
                      wifiOnlyBackgroundSync={wifiOnlyBackgroundSync}
                      maxDriveCacheGb={maxDriveCacheGb}
                      driveCacheStats={driveCacheStats}
                      freeingDriveCache={freeingDriveCache}
                      onToggleSource={handleToggleSource}
                      onChangeDriveFolderName={setDriveFolderName}
                      onBlurDriveFolderName={() =>
                        autoSaveLive(draftSources, draftDest, autoEnhanceOnIngest, driveFolderName)
                      }
                      onToggleWifiOnlyBackgroundSync={handleToggleWifiOnlyBackgroundSync}
                      onChangeMaxDriveCacheGb={handleChangeMaxDriveCacheGb}
                      onFreeDriveCache={() => void handleFreeDriveCache()}
                      onPickDesktopFolder={(t) => void handlePickDesktopFolder(t)}
                      onChangeClientId={setGoogleClientId}
                      onBlurClientId={() => {
                        if (isAndroid) {
                          if (googleClientId.trim()) {
                            saveAndroidClientConfig(googleClientId.trim(), googleClientSecret);
                            flashSaved();
                          }
                        } else if (!isDesktop) {
                          setGoogleWebClientId(googleClientId);
                          flashSaved();
                        }
                      }}
                      onChangeClientSecret={setGoogleClientSecret}
                      onSaveAndroidClientConfig={handleSaveAndroidClientConfig}
                      onImportClientSecretJson={(json) => void handleImportClientSecretJson(json)}
                      onSignIn={() => void handleGoogleSignIn()}
                      onSignOut={handleGoogleSignOut}
                    />
                  )}

                  {activeStage === "polish" && (
                    <PipelineAutoPolishStage
                      defaultLook={defaultLook}
                      burstSensitivity={burstSensitivity}
                      autoEnhanceOnIngest={autoEnhanceOnIngest}
                      preferCr3={preferCr3}
                      blinkBlownHighlights={blinkBlownHighlights}
                      pendingCount={isGate ? 0 : queueCounts.pending}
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
                      onToggleBlinkBlownHighlights={(enabled) => {
                        setHighlightBlinkiesEnabled(enabled);
                        flashSaved();
                      }}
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
                      googleClientSecret={googleClientSecret}
                      hasAndroidClientConfig={Boolean(androidAuth?.hasClientConfig)}
                      isBundledAndroidOAuth={Boolean(androidAuth?.isBundledConfig)}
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
                        if (isAndroid) {
                          if (googleClientId.trim()) {
                            saveAndroidClientConfig(googleClientId.trim(), googleClientSecret);
                            flashSaved();
                          }
                        } else if (!isDesktop) {
                          setGoogleWebClientId(googleClientId);
                          flashSaved();
                        }
                      }}
                      onChangeClientSecret={setGoogleClientSecret}
                      onSaveAndroidClientConfig={handleSaveAndroidClientConfig}
                      onImportClientSecretJson={(json) => void handleImportClientSecretJson(json)}
                      onSignIn={() => void handleGoogleSignIn()}
                      onSignOut={handleGoogleSignOut}
                    />
                  )}

              {!isGate && (
                <PipelineMaintenanceDrawer
                  isDesktop={isDesktop}
                  isAndroid={isAndroid}
                  ledgerCounts={ledgerCounts}
                  queueCounts={queueCounts}
                  cleaningQueue={cleaningQueue}
                  showInstallApp={installMode !== "hidden"}
                  driveCacheStats={driveCacheStats}
                  maxDriveCacheGb={maxDriveCacheGb}
                  freeingDriveCache={freeingDriveCache}
                  onChangeMaxDriveCacheGb={handleChangeMaxDriveCacheGb}
                  onFreeDriveCache={() => void handleFreeDriveCache()}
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
                    {activeStage !== "sources" && (
                      <button
                        type="button"
                        className="dk-btn dk-btn-secondary pipeline-back-cta"
                        onClick={() =>
                          selectStage(activeStage === "destination" ? "polish" : "sources")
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
                        onClick={() => selectStage("polish")}
                      >
                        <span>Next: Auto-Polish</span>
                        <ArrowRight size={15} />
                      </button>
                    ) : activeStage === "polish" ? (
                      <button
                        type="button"
                        className="dk-btn dk-btn-primary pipeline-hero-cta"
                        data-testid="btn-gate-next-dest"
                        onClick={() => selectStage("destination")}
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
                  </div>
                  <button
                    type="button"
                    className="pipeline-sandbox-link"
                    data-testid="btn-gate-try-sample"
                    disabled={gateBusy}
                    onClick={() => void handlePreviewSample()}
                  >
                    Preview with sample photos
                  </button>
                </footer>
              )}
      </div>
    </section>
  );
};
