import React from "react";
import { Aperture, Check, ChevronRight, Loader2, RefreshCw } from "lucide-react";
import type { PipelineSourceConfig, PipelineSourceKind } from "../types/pipeline";

export type PipelineStageId = "sources" | "polish" | "destination";

export function defaultSourceForKind(kind: PipelineSourceKind, isDesktop: boolean): PipelineSourceConfig {
  if (kind === "google_drive") {
    return {
      id: "src-google-drive",
      kind: "google_drive",
      enabled: true,
      label: "image.canon / Drive",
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
  if (isGate) {
    return (
      <header className="pipeline-gate-hero">
        <div className="pipeline-brand-mark">
          <Aperture size={20} />
          <span>DarkKnight</span>
        </div>
        <h1>Set up your pipeline</h1>
        <p>Pick where photos come in and where approved shots go.</p>
        <div className="pipeline-stage-rail is-two-stage" role="tablist" aria-label="Setup Steps">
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
              <span className={`stage-dot ${hasEnabledSources ? "is-ok" : "is-warn"}`} />
            </span>
            <strong className="stage-title">Sources</strong>
            <span className="stage-summary">{sourcesSummary}</span>
          </button>
          <ChevronRight size={14} className="stage-rail-arrow" aria-hidden="true" />
          <button
            type="button"
            role="tab"
            aria-selected={activeStage === "destination"}
            data-testid="pipeline-stage-destination"
            disabled={!hasEnabledSources}
            className={`pipeline-stage-tab ${activeStage === "destination" ? "is-active" : ""}`}
            onClick={() => onSelectStage("destination")}
          >
            <span className="stage-tab-top">
              <span className="stage-num">2</span>
              <span className={`stage-dot ${destReady ? "is-ok" : "is-warn"}`} />
            </span>
            <strong className="stage-title">Destination</strong>
            <span className="stage-summary">{destSummary}</span>
          </button>
        </div>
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
                <span className="state-dot" />
                <span>Active</span>
              </>
            ) : (
              <>
                <span className="state-dot" />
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

      <div className="pipeline-stage-rail is-three-stage" role="tablist" aria-label="Pipeline Stages">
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
            <span className={`stage-dot ${sourcesReady ? "is-ok" : "is-warn"}`} />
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
          className={`pipeline-stage-tab ${activeStage === "polish" ? "is-active" : ""}`}
          onClick={() => onSelectStage("polish")}
        >
          <span className="stage-tab-top">
            <span className="stage-num">2</span>
            <span className="stage-dot is-ok" />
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
          className={`pipeline-stage-tab ${activeStage === "destination" ? "is-active" : ""}`}
          onClick={() => onSelectStage("destination")}
        >
          <span className="stage-tab-top">
            <span className="stage-num">3</span>
            <span className={`stage-dot ${destReady ? "is-ok" : "is-warn"}`} />
          </span>
          <strong className="stage-title">Destination</strong>
          <span className="stage-summary">{destSummary}</span>
        </button>
      </div>
    </header>
  );
};
