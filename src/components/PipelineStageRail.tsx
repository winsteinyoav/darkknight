import React from "react";
import { Check, ChevronRight, Loader2, RefreshCw } from "lucide-react";
import { BrandLogo } from "./BrandLogo";
import type {
  PipelineConfig,
  PipelineDestinationConfig,
  PipelineSourceConfig,
  PipelineSourceKind,
} from "../types/pipeline";
import { loadPipelineConfig } from "../services/pipelineConfig";

export type PipelineStageId = "sources" | "polish" | "destination";

export function buildPipelineConfigFromDraft(
  isDesktop: boolean,
  sources: PipelineSourceConfig[],
  dest: PipelineDestinationConfig,
  autoEnhance: boolean,
  folder: string,
  extra?: {
    wifiOnlyBackgroundSync?: boolean;
    maxDriveCacheGb?: number;
  }
): PipelineConfig {
  const persistedConfig = loadPipelineConfig(isDesktop);
  const persisted = persistedConfig.sources;
  const cleanFolder = folder.trim();
  const wifiOnlyBackgroundSync =
    extra?.wifiOnlyBackgroundSync ?? persistedConfig.wifiOnlyBackgroundSync;
  const maxDriveCacheGb =
    extra?.maxDriveCacheGb ?? persistedConfig.maxDriveCacheGb;
  return {
    schemaVersion: 1,
    setupCompleted: true,
    sources: sources.map((s) => {
      const prev = persisted.find((p) => p.id === s.id);
      const nextDriveFolder = s.kind === "google_drive" ? cleanFolder : s.driveFolderName;
      const changedTarget =
        (prev?.driveFolderName ?? "") !== (nextDriveFolder ?? "") ||
        (prev?.localPath ?? "") !== (s.localPath ?? "") ||
        (prev?.preferCr3 ?? true) !== (s.preferCr3 ?? true);
      return {
        ...s,
        driveFolderName: nextDriveFolder,
        lastSyncedAt: changedTarget
          ? null
          : prev
            ? (prev.lastSyncedAt ?? null)
            : (s.lastSyncedAt ?? null),
      };
    }),
    destination: dest,
    autoEnhanceOnIngest: autoEnhance,
    ...(wifiOnlyBackgroundSync !== undefined ? { wifiOnlyBackgroundSync } : {}),
    ...(maxDriveCacheGb !== undefined ? { maxDriveCacheGb } : {}),
  };
}

export function defaultSourceForKind(kind: PipelineSourceKind, isDesktop: boolean): PipelineSourceConfig {
  if (kind === "google_drive") {
    return {
      id: "src-google-drive",
      kind: "google_drive",
      enabled: true,
      label: "image.canon (Google Drive)",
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
      label: "Google Photos",
      preferCr3: true,
    };
  }
  if (kind === "local_folder") {
    return {
      id: "src-local-folder",
      kind: "local_folder",
      enabled: true,
      label: "Local Folder",
      preferCr3: true,
      localPath: null,
    };
  }
  return {
    id: "src-device-picker",
    kind: isDesktop ? "local_folder" : "device_picker",
    enabled: true,
    label: isDesktop ? "Local Folder" : "iPhone Photos",
    preferCr3: true,
  };
}

export function shortSourceLabel(kind: PipelineSourceKind): string {
  if (kind === "google_drive") return "Drive";
  if (kind === "google_photos") return "G. Photos";
  if (kind === "local_folder") return "Local";
  return "Device";
}

export interface PipelineHeaderProps {
  isGate: boolean;
  isSandbox: boolean;
  activeStage: PipelineStageId;
  visitedStages?: ReadonlySet<PipelineStageId>;
  sourcesSummary: string;
  polishSummary: string;
  destSummary: string;
  sourcesReady: boolean;
  destReady: boolean;
  hasEnabledSources: boolean;
  justSaved: boolean;
  syncing: boolean;
  syncStatus: string | null;
  onSelectStage: (stage: PipelineStageId) => void;
  onExitSandbox: () => void;
  onSyncNow: () => void;
}

export const PipelineStageHeader: React.FC<PipelineHeaderProps> = ({
  isGate,
  isSandbox,
  activeStage,
  visitedStages,
  sourcesSummary,
  polishSummary,
  destSummary,
  sourcesReady,
  destReady,
  hasEnabledSources,
  justSaved,
  syncing,
  syncStatus,
  onSelectStage,
  onExitSandbox,
  onSyncNow,
}) => {
  const showSourcesStatus = !isGate || !visitedStages || visitedStages.has("sources");
  const showPolishStatus = !isGate || !visitedStages || visitedStages.has("polish");
  const showDestStatus = !isGate || !visitedStages || visitedStages.has("destination");

  const stageRail = (
    <div
      className="pipeline-stage-rail is-three-stage"
      role="tablist"
      aria-label={isGate ? "Setup Pipeline Stages" : "Pipeline Stages"}
    >
      <button
        type="button"
        role="tab"
        aria-selected={activeStage === "sources"}
        data-testid="pipeline-stage-sources"
        className={`pipeline-stage-tab ${activeStage === "sources" ? "is-active" : ""}`}
        onClick={() => onSelectStage("sources")}
      >
        <span className="stage-tab-top">
          <span className="stage-num">1</span>
          {showSourcesStatus &&
            (sourcesReady ? (
              <Check
                size={13}
                strokeWidth={2.75}
                className="stage-check is-ok"
                data-testid="stage-sources-ok"
                aria-hidden="true"
              />
            ) : (
              <span className="stage-dot is-warn" data-testid="stage-sources-warn" aria-hidden="true" />
            ))}
        </span>
        <strong className="stage-title">Sources</strong>
        <span className="stage-summary">{sourcesSummary}</span>
      </button>
      <ChevronRight size={13} className="stage-rail-arrow" aria-hidden="true" />
      <button
        type="button"
        role="tab"
        aria-selected={activeStage === "polish"}
        data-testid="pipeline-stage-polish"
        disabled={isGate && !hasEnabledSources}
        className={`pipeline-stage-tab ${activeStage === "polish" ? "is-active" : ""}`}
        onClick={() => onSelectStage("polish")}
      >
        <span className="stage-tab-top">
          <span className="stage-num">2</span>
          {showPolishStatus && (
            <Check
              size={13}
              strokeWidth={2.75}
              className="stage-check is-ok"
              data-testid="stage-polish-ok"
              aria-hidden="true"
            />
          )}
        </span>
        <strong className="stage-title">Auto-Polish</strong>
        <span className="stage-summary">{polishSummary}</span>
      </button>
      <ChevronRight size={13} className="stage-rail-arrow" aria-hidden="true" />
      <button
        type="button"
        role="tab"
        aria-selected={activeStage === "destination"}
        data-testid="pipeline-stage-destination"
        disabled={isGate && !hasEnabledSources}
        className={`pipeline-stage-tab ${activeStage === "destination" ? "is-active" : ""}`}
        onClick={() => onSelectStage("destination")}
      >
        <span className="stage-tab-top">
          <span className="stage-num">3</span>
          {showDestStatus &&
            (destReady ? (
              <Check
                size={13}
                strokeWidth={2.75}
                className="stage-check is-ok"
                data-testid="stage-dest-ok"
                aria-hidden="true"
              />
            ) : (
              <span className="stage-dot is-warn" data-testid="stage-dest-warn" aria-hidden="true" />
            ))}
        </span>
        <strong className="stage-title">Output</strong>
        <span className="stage-summary">{destSummary}</span>
      </button>
    </div>
  );

  if (isGate) {
    return (
      <header className="pipeline-live-header pipeline-gate-unified">
        <div className="pipeline-command-bar">
          <div className="pipeline-command-left">
            <div className="pipeline-brand-mark">
              <BrandLogo size={20} />
              <span>DarkKnight</span>
            </div>
            <h1>Pipeline Setup</h1>
          </div>
        </div>
        <p className="pipeline-sync-status">
          Configure inputs, auto-polish, and output once — you can tweak them anytime in Pipeline.
        </p>
        {stageRail}
      </header>
    );
  }

  return (
    <header className="pipeline-live-header">
      {isSandbox && (
        <div className="pipeline-sandbox-banner">
          <span>Sample preview · No real uploads</span>
          <button
            type="button"
            className="dk-btn dk-btn-secondary"
            data-testid="btn-exit-sandbox"
            onClick={onExitSandbox}
          >
            Configure Real Pipeline
          </button>
        </div>
      )}

      <div className="pipeline-command-bar">
        <div className="pipeline-command-left">
          <h1>Pipeline</h1>
          <span
            className={`pipeline-state-pill ${
              justSaved ? "is-saved" : sourcesReady && destReady ? "is-active" : "is-warn"
            }`}
            data-testid="pipeline-state-pill"
          >
            {justSaved ? (
              <>
                <Check size={11} />
                <span>Saved</span>
              </>
            ) : sourcesReady && destReady ? (
              <>
                <Check size={11} strokeWidth={2.75} className="state-check" aria-hidden="true" />
                <span>Active</span>
              </>
            ) : (
              <>
                <span className="state-dot" aria-hidden="true" />
                <span>Needs setup</span>
              </>
            )}
          </span>
        </div>
        <button
          type="button"
          className="dk-btn dk-btn-primary pipeline-sync-btn"
          data-testid="btn-pipeline-sync-now"
          disabled={syncing || !hasEnabledSources}
          onClick={onSyncNow}
        >
          {syncing ? <Loader2 size={14} className="spin" /> : <RefreshCw size={14} />}
          <span>{syncing ? "Syncing…" : "Sync Now"}</span>
        </button>
      </div>
      {syncStatus && <p className="pipeline-sync-status">{syncStatus}</p>}

      {stageRail}
    </header>
  );
};
