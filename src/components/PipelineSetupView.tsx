import React, { useEffect, useMemo, useState } from "react";
import { Aperture, ArrowRight, Loader2, RefreshCw } from "lucide-react";
import type {
  PipelineConfig,
  PipelineDestinationConfig,
  PipelineDestinationKind,
  PipelineSourceConfig,
  PipelineSourceKind,
} from "../types/pipeline";
import { useCatalog, useUi } from "../store/useDarkKnightStore";
import { useStoreInternals } from "../store/UiContext";
import { useCloudPublish } from "../store/CloudPublishContext";
import {
  getCloudflareProxyUrl,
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
import { removeOutboxItem } from "../services/outboxStore";
import {
  enterSampleSandbox,
  exitSampleSandbox,
  savePipelineConfig,
  usePipelineConfig,
} from "../services/pipelineConfig";
import {
  clearProcessedLedger,
  getProcessedLedgerCounts,
} from "../services/processedLedger";
import { syncPipelineSources } from "../services/pipelineSync";
import {
  InboxAutoLook,
  getPreferredAutoLook,
  setPreferredAutoLook,
} from "../services/triageAutoEnhance";
import { triggerPwaInstall, usePwaInstall } from "../services/pwaInstall";
import {
  PipelineDestinationSection,
  PipelineGoogleAuthBox,
  PipelinePrefsSection,
  PipelineSourcesSection,
} from "./PipelineSetupSections";

export interface PipelineSetupViewProps {
  /** True when rendered as the mandatory first-run 2-step gate. */
  isGate?: boolean;
  onTriggerDevicePicker?: () => void;
}

function defaultSourceForKind(kind: PipelineSourceKind, isDesktop: boolean): PipelineSourceConfig {
  if (kind === "google_drive") {
    return {
      id: "src-google-drive",
      kind: "google_drive",
      enabled: true,
      label: "image.canon / Google Drive",
      preferCr3: true,
      driveFolderName: "image.canon",
      localPath: null,
    };
  }
  if (kind === "google_photos") {
    return {
      id: "src-google-photos",
      kind: "google_photos",
      enabled: true,
      label: "Google Photos Picker",
      preferCr3: true,
    };
  }
  if (kind === "local_folder") {
    return {
      id: "src-local-folder",
      kind: "local_folder",
      enabled: true,
      label: "Local Folder / SD Card",
      preferCr3: true,
      localPath: null,
    };
  }
  return {
    id: "src-device-picker",
    kind: isDesktop ? "local_folder" : "device_picker",
    enabled: true,
    label: isDesktop ? "Local Folder / SD Card" : "iPhone / Device Photos",
    preferCr3: true,
  };
}

export const PipelineSetupView: React.FC<PipelineSetupViewProps> = ({
  isGate = false,
  onTriggerDevicePicker,
}) => {
  const { isDesktop, setActiveModule, showToast } = useUi();
  const { allPhotos, importBrowserFiles, loadDemoGallery } = useCatalog();
  const { backend, bridgeRef } = useStoreInternals();
  const { authStatus, cloudSettings, openPublishModal } = useCloudPublish();
  const { config, isSandbox } = usePipelineConfig(isDesktop);
  const webAuth = useGoogleWebAuth();
  const { installMode } = usePwaInstall();

  const [step, setStep] = useState<1 | 2>(1);
  const [draftSources, setDraftSources] = useState<PipelineSourceConfig[]>(() =>
    config.sources.length > 0
      ? config.sources
      : [defaultSourceForKind(isDesktop ? "google_drive" : "device_picker", isDesktop)]
  );
  const [draftDest, setDraftDest] = useState<PipelineDestinationConfig>(() =>
    config.destination ?? {
      kind: isDesktop ? "google_photos" : "mobile_share",
      albumTitle: cloudSettings?.defaultAlbumTitle ?? "DarkKnight",
      outputDir: null,
      format: isDesktop ? "ultraHdrJpeg" : "jpeg",
      quality: 92,
      writeXmpSidecar: isDesktop,
      autoDeliverOnApprove: true,
    }
  );
  const [driveFolderName, setDriveFolderName] = useState(
    () =>
      config.sources.find((s) => s.kind === "google_drive")?.driveFolderName ?? "image.canon"
  );
  const [googleClientId, setGoogleClientId] = useState(() => getGoogleWebClientId());
  const [cfProxyInput, setCfProxyInput] = useState(() => getCloudflareProxyUrl());
  const [defaultLook, setDefaultLook] = useState<InboxAutoLook>(() => getPreferredAutoLook());
  const [syncing, setSyncing] = useState(false);
  const [syncStatus, setSyncStatus] = useState<string | null>(null);
  const [authBusy, setAuthBusy] = useState(false);
  const [cleaningQueue, setCleaningQueue] = useState(false);
  const [ledgerTick, setLedgerTick] = useState(0);

  const queueCounts = useMemo(() => {
    let pending = 0;
    let demo = 0;
    for (const p of allPhotos) {
      if (p.flag === "none") pending += 1;
      if (p.filePath.startsWith("demo://")) demo += 1;
    }
    return { pending, total: allPhotos.length, demo };
  }, [allPhotos]);

  const purgePhotoSubset = async (
    predicate: (p: (typeof allPhotos)[number]) => boolean,
    doneTitle: string
  ) => {
    setCleaningQueue(true);
    try {
      const live = await backend.listPhotos().catch(() => allPhotos);
      const targets = live.filter(predicate);
      for (const p of targets) {
        removeOutboxItem(p.id);
        await backend.deletePhotoFromCatalog(p.id).catch(() => {});
      }
      await bridgeRef.current.refreshCatalog();
      showToast(doneTitle, `Removed ${targets.length} from queue (originals untouched)`, "success");
    } catch (err) {
      showToast("Cleanup failed", err instanceof Error ? err.message : String(err), "error");
    } finally {
      setCleaningQueue(false);
    }
  };

  useEffect(() => {
    if (!isDesktop) preloadGisScript();
  }, [isDesktop]);

  const ledgerCounts = useMemo(() => {
    void ledgerTick;
    return getProcessedLedgerCounts();
  }, [ledgerTick]);

  const enabledKinds = useMemo(
    () => new Set(draftSources.filter((s) => s.enabled).map((s) => s.kind)),
    [draftSources]
  );

  const toggleSourceKind = (kind: PipelineSourceKind) => {
    setDraftSources((prev) => {
      const existing = prev.find((s) => s.kind === kind);
      if (existing) {
        return prev.map((s) => (s.kind === kind ? { ...s, enabled: !s.enabled } : s));
      }
      return [...prev, defaultSourceForKind(kind, isDesktop)];
    });
  };

  const selectDestinationKind = (kind: PipelineDestinationKind) => {
    setDraftDest((prev) => ({
      ...prev,
      kind,
      format: isDesktop && kind !== "mobile_share" ? prev.format : "jpeg",
    }));
  };

  const buildFinalConfig = (): PipelineConfig => ({
    schemaVersion: 1,
    setupCompleted: true,
    sources: draftSources.map((s) =>
      s.kind === "google_drive"
        ? { ...s, driveFolderName: driveFolderName.trim() || "image.canon" }
        : s
    ),
    destination: draftDest,
    autoEnhanceOnIngest: true,
  });

  const persistExtraWebSettings = () => {
    if (!isDesktop) {
      setGoogleWebClientId(googleClientId);
      try {
        setCloudflareProxyUrl(cfProxyInput.trim());
      } catch (err) {
        showToast("Invalid Cloudflare Worker URL", err instanceof Error ? err.message : "", "error");
        return false;
      }
    }
    return true;
  };

  const handleGoogleSignIn = async () => {
    if (isDesktop) {
      openPublishModal("setup");
      return;
    }
    setAuthBusy(true);
    try {
      await signInWithGoogleWeb({ clientId: googleClientId });
      showToast("Signed in with Google", "Drive & Google Photos ready (60m session)", "success");
    } catch (err) {
      showToast("Google Sign-In failed", err instanceof Error ? err.message : String(err), "error");
    } finally {
      setAuthBusy(false);
    }
  };

  const handlePickDesktopFolder = async (target: "source_drive" | "source_local" | "dest_local") => {
    try {
      const picked =
        target === "dest_local"
          ? await backend.pickExportDirectory()
          : await backend.pickImportFolder();
      if (!picked) return;
      if (target === "dest_local") {
        setDraftDest((prev) => ({ ...prev, kind: "local_folder", outputDir: picked }));
      } else {
        const kind: PipelineSourceKind = target === "source_drive" ? "google_drive" : "local_folder";
        setDraftSources((prev) =>
          prev.some((s) => s.kind === kind)
            ? prev.map((s) => (s.kind === kind ? { ...s, enabled: true, localPath: picked } : s))
            : [...prev, { ...defaultSourceForKind(kind, true), localPath: picked }]
        );
        if (target === "source_drive" && isDesktop && typeof backend.saveCloudSettings === "function") {
          const base = cloudSettings ?? {
            vaultFolder: null,
            autoSyncVaultOnStartup: true,
            autoWriteXmpOnPublish: true,
            googleClientId: null,
            defaultAlbumTitle: "DarkKnight",
            defaultPublishFormat: "ultraHdrJpeg" as const,
          };
          await backend.saveCloudSettings({ ...base, vaultFolder: picked }).catch(() => {});
        }
      }
    } catch (err) {
      showToast("Folder picker failed", err instanceof Error ? err.message : String(err), "error");
    }
  };

  const clearDemoPhotosIfPureDemo = async () => {
    const live = await backend.listPhotos().catch(() => allPhotos);
    if (live.length === 0) return;
    if (!live.every((p) => p.filePath.startsWith("demo://"))) return;
    for (const demo of live) {
      removeOutboxItem(demo.id);
      await backend.deletePhotoFromCatalog(demo.id).catch(() => {});
    }
    await bridgeRef.current.refreshCatalog();
  };

  const handleSaveAndStart = async () => {
    try {
      if (!persistExtraWebSettings()) return;
      if (draftSources.filter((s) => s.enabled).length === 0) {
        showToast("Select at least one source", "Where should DarkKnight pull photos from?", "error");
        return;
      }
      if (isGate || isSandbox) {
        await clearDemoPhotosIfPureDemo();
      }
      const finalCfg = savePipelineConfig(buildFinalConfig());
      setActiveModule("inbox");
      showToast(
        "Pipeline active",
        `${finalCfg.sources.filter((s) => s.enabled).map((s) => s.label).join(" + ")} → ${
          finalCfg.destination?.kind === "google_photos"
            ? "Google Photos"
            : finalCfg.destination?.kind === "local_folder"
              ? "Local Folder"
              : "Save to Device"
        }`,
        "success"
      );
      if (!isGate) return;
      const hasAuto = finalCfg.sources.some(
        (s) => s.enabled && (s.kind === "google_drive" || (isDesktop && s.kind === "local_folder" && s.localPath))
      );
      if (hasAuto) {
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
          allowInteractiveAuth: false,
        }).catch(() => {});
      }
    } catch (err) {
      showToast("Could not save pipeline", err instanceof Error ? err.message : String(err), "error");
    }
  };

  const handleSyncNow = async () => {
    if (!persistExtraWebSettings()) return;
    if (draftSources.filter((s) => s.enabled).length === 0) {
      showToast("Select at least one source", "Enable a photo source before syncing.", "error");
      return;
    }
    if (isSandbox) {
      await clearDemoPhotosIfPureDemo();
    }
    const activeCfg = savePipelineConfig(buildFinalConfig());
    setSyncing(true);
    setSyncStatus("Starting pipeline sync…");
    try {
      const res = await syncPipelineSources({
        config: activeCfg,
        isDesktop,
        backend,
        existingPhotos: allPhotos,
        importBrowserFiles: async (files) => {
          await importBrowserFiles(files);
        },
        refreshCatalog: () => bridgeRef.current.refreshCatalog(),
        triggerDevicePicker: () => onTriggerDevicePicker?.(),
        openGooglePhotosPicker: () => openPublishModal("publish"),
        onStatus: setSyncStatus,
        allowInteractiveAuth: true,
      });
      showToast(res.message, undefined, "success");
      if (res.importedCount > 0) setActiveModule("inbox");
    } catch (err) {
      showToast("Sync error", err instanceof Error ? err.message : String(err), "error");
    } finally {
      setSyncing(false);
      setSyncStatus(null);
    }
  };

  const handlePreviewSample = async () => {
    enterSampleSandbox();
    await loadDemoGallery();
    setActiveModule("inbox");
    showToast("Sample Pipeline active", "Swipe Right to test — no real uploads happen", "info");
  };

  const needsGoogleAuth =
    enabledKinds.has("google_drive") ||
    enabledKinds.has("google_photos") ||
    draftDest.kind === "google_photos";
  const canAdvanceSources = draftSources.some((s) => s.enabled);

  return (
    <section
      className={`pipeline-view ${isGate ? "is-gate" : ""}`}
      data-testid={isGate ? "pipeline-setup-gate" : "pipeline-view"}
    >
      <div className="pipeline-container">
        {isGate ? (
          <header className="pipeline-gate-hero">
            <div className="pipeline-brand-mark">
              <Aperture size={22} />
              <span>DarkKnight</span>
            </div>
            <h1>Set up your photo pipeline</h1>
            <p>
              Connect where photos come in and where approved shots go. Every photo is
              auto-enhanced before you swipe — swipe Right and it flows straight to your destination.
            </p>
            <div className="pipeline-stepper" role="tablist">
              <button
                type="button"
                className={`pipeline-step-pill ${step === 1 ? "is-active" : "is-done"}`}
                onClick={() => setStep(1)}
              >
                <span className="step-num">1</span> Sources
              </button>
              <ArrowRight size={14} className="step-arrow" />
              <button
                type="button"
                className={`pipeline-step-pill ${step === 2 ? "is-active" : ""}`}
                disabled={!canAdvanceSources}
                onClick={() => setStep(2)}
              >
                <span className="step-num">2</span> Destination
              </button>
            </div>
          </header>
        ) : (
          <header className="pipeline-live-header">
            {isSandbox && (
              <div className="pipeline-sandbox-banner">
                <span>You&apos;re in Sample Preview mode (no real uploads).</span>
                <button
                  type="button"
                  className="dk-btn dk-btn-primary"
                  data-testid="btn-exit-sandbox"
                  onClick={() => exitSampleSandbox()}
                >
                  Set Up Real Pipeline
                </button>
              </div>
            )}
            <div className="pipeline-flow-diagram">
              <div className="flow-node">
                <span className="flow-node-kicker">Sources</span>
                <strong>
                  {draftSources
                    .filter((s) => s.enabled)
                    .map((s) => s.label)
                    .join(" · ") || "None"}
                </strong>
              </div>
              <ArrowRight size={16} className="flow-arrow" />
              <div className="flow-node is-accent">
                <span className="flow-node-kicker">Tinder + Auto</span>
                <strong>{defaultLook.toUpperCase()} · .CR3</strong>
              </div>
              <ArrowRight size={16} className="flow-arrow" />
              <div className="flow-node">
                <span className="flow-node-kicker">Destination</span>
                <strong>
                  {draftDest.kind === "google_photos"
                    ? `Google Photos${draftDest.albumTitle ? ` (${draftDest.albumTitle})` : ""}`
                    : draftDest.kind === "local_folder"
                      ? "Local Folder"
                      : "Save to Device"}
                </strong>
              </div>
              <button
                type="button"
                className="dk-btn dk-btn-primary pipeline-sync-cta"
                data-testid="btn-pipeline-sync-now"
                disabled={syncing}
                onClick={() => void handleSyncNow()}
              >
                {syncing ? <Loader2 size={14} className="spin" /> : <RefreshCw size={14} />}
                <span>{syncing ? "Syncing…" : "Sync / Pull Now"}</span>
              </button>
            </div>
            {syncStatus && <p className="pipeline-sync-status">{syncStatus}</p>}
          </header>
        )}

        {(!isGate || step === 1) && (
          <PipelineSourcesSection
            isDesktop={isDesktop}
            draftSources={draftSources}
            enabledKinds={enabledKinds}
            driveFolderName={driveFolderName}
            vaultFolderFallback={cloudSettings?.vaultFolder}
            onToggleSource={toggleSourceKind}
            onChangeDriveFolderName={setDriveFolderName}
            onPickDesktopFolder={(t) => void handlePickDesktopFolder(t)}
          />
        )}

        {(!isGate || step === 2) && (
          <PipelineDestinationSection
            isDesktop={isDesktop}
            draftDest={draftDest}
            cfProxyInput={cfProxyInput}
            onSelectDestKind={selectDestinationKind}
            onUpdateDest={(patch) => setDraftDest((prev) => ({ ...prev, ...patch }))}
            onChangeCfProxy={setCfProxyInput}
            onPickDestFolder={() => void handlePickDesktopFolder("dest_local")}
          />
        )}

        {needsGoogleAuth && (!isGate || step === 2) && (
          <PipelineGoogleAuthBox
            isDesktop={isDesktop}
            connected={Boolean(isDesktop ? authStatus?.connected : webAuth.connected)}
            googleClientId={googleClientId}
            authBusy={authBusy}
            onChangeClientId={setGoogleClientId}
            onSignIn={() => void handleGoogleSignIn()}
            onSignOut={signOutGoogleWeb}
          />
        )}

        {!isGate && (
          <PipelinePrefsSection
            isDesktop={isDesktop}
            defaultLook={defaultLook}
            ledgerCounts={ledgerCounts}
            queueCounts={queueCounts}
            cleaningQueue={cleaningQueue}
            showInstallApp={installMode !== "hidden"}
            onChangeDefaultLook={(look) => {
              setDefaultLook(look);
              setPreferredAutoLook(look);
            }}
            onRemoveDemoPhotos={() =>
              void purgePhotoSubset((p) => p.filePath.startsWith("demo://"), "Sample photos removed")
            }
            onClearPendingQueue={() =>
              void purgePhotoSubset(
                (p) => p.flag === "none" || p.filePath.startsWith("demo://"),
                "Unreviewed queue cleared"
              )
            }
            onClearAllQueue={() => void purgePhotoSubset(() => true, "Queue cleared — ready for a fresh start")}
            onResetMemory={() => {
              clearProcessedLedger();
              setLedgerTick((n) => n + 1);
              showToast("Processed memory cleared", "Future syncs will re-include old files", "info");
            }}
            onInstallApp={() => {
              void triggerPwaInstall().then((outcome) => {
                if (outcome === "show-ios-guide") {
                  window.dispatchEvent(new Event("dk-open-ios-install-guide"));
                }
              });
            }}
          />
        )}

        <footer className="pipeline-footer">
          {isGate ? (
            <>
              <div className="pipeline-gate-actions">
                {step === 2 && (
                  <button
                    type="button"
                    className="dk-btn dk-btn-secondary"
                    onClick={() => setStep(1)}
                  >
                    ← Back
                  </button>
                )}
                {step === 1 ? (
                  <button
                    type="button"
                    className="dk-btn dk-btn-primary pipeline-hero-cta"
                    data-testid="btn-gate-next-dest"
                    disabled={!canAdvanceSources}
                    onClick={() => setStep(2)}
                  >
                    <span>Next: Pick Destination</span>
                    <ArrowRight size={15} />
                  </button>
                ) : (
                  <button
                    type="button"
                    className="dk-btn dk-btn-primary pipeline-hero-cta"
                    data-testid="btn-gate-start-pipeline"
                    onClick={() => void handleSaveAndStart()}
                  >
                    <span>Start Pipeline</span>
                    <ArrowRight size={15} />
                  </button>
                )}
              </div>
              <button
                type="button"
                className="pipeline-sandbox-link"
                data-testid="btn-gate-try-sample"
                onClick={() => void handlePreviewSample()}
              >
                Just looking? Preview with sample photos
              </button>
            </>
          ) : (
            <button
              type="button"
              className="dk-btn dk-btn-primary"
              data-testid="btn-pipeline-save"
              onClick={() => void handleSaveAndStart()}
            >
              Save Pipeline Settings
            </button>
          )}
        </footer>
      </div>
    </section>
  );
};
