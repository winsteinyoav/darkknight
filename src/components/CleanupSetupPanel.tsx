import React from "react";
import {
  AlertTriangle,
  Camera,
  Check,
  Cloud,
  FolderOpen,
  HardDrive,
  Loader2,
  Sparkles,
  Trash2,
} from "lucide-react";
import type {
  AppWorkflowMode,
  PipelineSourceConfig,
  PipelineSourceKind,
} from "../types/pipeline";
import {
  BURST_SENSITIVITY_OPTIONS,
  BurstSensitivity,
} from "../services/triageAutoEnhance";

export interface RoleModeSwitcherProps {
  mode: AppWorkflowMode;
  onSelectMode: (mode: AppWorkflowMode) => void;
}

/**
 * Prominent 2-card Role Picker rendered at the top of both the first-run Setup Gate
 * and the live Setup/Pipeline tab so everyday users and photographers immediately get
 * the exact workflow tailored to them.
 */
export const RoleModeSwitcher: React.FC<RoleModeSwitcherProps> = ({
  mode,
  onSelectMode,
}) => (
  <div className="role-mode-picker" role="radiogroup" aria-label="Choose how you use DarkKnight">
    <button
      type="button"
      role="radio"
      aria-checked={mode === "pipeline"}
      data-testid="mode-card-pipeline"
      className={`role-mode-card ${mode === "pipeline" ? "is-selected" : ""}`}
      onClick={() => onSelectMode("pipeline")}
    >
      <div className="role-mode-icon">
        <Camera size={17} />
      </div>
      <div className="role-mode-copy">
        <strong>Photo Pipeline</strong>
        <span>For photographers · Auto-enhance, RAW, & deliver keepers</span>
      </div>
      <span className={`pipeline-check is-radio ${mode === "pipeline" ? "is-on" : ""}`}>
        {mode === "pipeline" && <span className="radio-dot" />}
      </span>
    </button>

    <button
      type="button"
      role="radio"
      aria-checked={mode === "cleanup"}
      data-testid="mode-card-cleanup"
      className={`role-mode-card is-cleanup ${mode === "cleanup" ? "is-selected" : ""}`}
      onClick={() => onSelectMode("cleanup")}
    >
      <div className="role-mode-icon is-cleanup">
        <Trash2 size={17} />
      </div>
      <div className="role-mode-copy">
        <strong>Clean Up Gallery</strong>
        <span>Everyday mode · Swipe left to trash clutter & free space</span>
      </div>
      <span className={`pipeline-check is-radio ${mode === "cleanup" ? "is-on" : ""}`}>
        {mode === "cleanup" && <span className="radio-dot" />}
      </span>
    </button>
  </div>
);

export interface CleanupSetupBodyProps {
  isDesktop: boolean;
  draftSources: PipelineSourceConfig[];
  enabledKinds: Set<PipelineSourceKind>;
  driveFolderName: string;
  googleConnected: boolean;
  googleClientId: string;
  authBusy: boolean;
  burstSensitivity: BurstSensitivity;
  onToggleSource: (kind: PipelineSourceKind) => void;
  onChangeDriveFolderName: (v: string) => void;
  onBlurDriveFolderName: () => void;
  onPickLocalFolder: () => void;
  onChangeClientId: (v: string) => void;
  onBlurClientId: () => void;
  onSignIn: () => void;
  onSignOut: () => void;
  onChangeBurstSensitivity: (s: BurstSensitivity) => void;
}

export const CleanupSetupBody: React.FC<CleanupSetupBodyProps> = ({
  isDesktop,
  draftSources,
  enabledKinds,
  driveFolderName,
  googleConnected,
  googleClientId,
  authBusy,
  burstSensitivity,
  onToggleSource,
  onChangeDriveFolderName,
  onBlurDriveFolderName,
  onPickLocalFolder,
  onChangeClientId,
  onBlurClientId,
  onSignIn,
  onSignOut,
  onChangeBurstSensitivity,
}) => {
  const localSrc = draftSources.find((s) => s.kind === "local_folder");
  const primaryKind: PipelineSourceKind = isDesktop ? "local_folder" : "device_picker";
  const primarySelected = enabledKinds.has(primaryKind);
  const driveSelected = enabledKinds.has("google_drive");

  return (
    <div className="pipeline-stage-panel" data-testid="cleanup-setup-panel">
      <div className="pipeline-panel-head">
        <h2>Which photos do you want to clean up?</h2>
        <p>
          Swipe <strong>Right</strong> to keep, swipe <strong>Left</strong> to stage in Trash.
          Nothing is deleted until you review &amp; confirm your Trash Queue.
        </p>
      </div>

      <div className="pipeline-cards-grid is-two-col">
        <button
          type="button"
          data-testid={`pipeline-source-${primaryKind}`}
          className={`pipeline-choice-card ${primarySelected ? "is-selected" : ""}`}
          onClick={() => onToggleSource(primaryKind)}
        >
          <div className="pipeline-card-icon-well">
            <HardDrive size={18} />
          </div>
          <div className="pipeline-card-copy">
            <div className="pipeline-card-title-row">
              <strong>{isDesktop ? "Local Folder / SD Card" : "Device Photos"}</strong>
              <span className="pipeline-card-badge">
                {isDesktop ? "1-Click Recycle Bin" : "Checklist Mode"}
              </span>
            </div>
            <span className="pipeline-card-desc">
              {isDesktop
                ? "Pick any folder on your computer — confirmed rejects move safely to Recycle Bin / Trash."
                : "Pick photos from your phone to sort duplicates & blurry shots quickly."}
            </span>
          </div>
          <span className={`pipeline-check is-multi ${primarySelected ? "is-on" : ""}`}>
            {primarySelected && <Check size={12} />}
          </span>
        </button>

        <button
          type="button"
          data-testid="pipeline-source-google_drive"
          className={`pipeline-choice-card ${driveSelected ? "is-selected" : ""}`}
          onClick={() => onToggleSource("google_drive")}
        >
          <div className="pipeline-card-icon-well">
            <Cloud size={18} />
          </div>
          <div className="pipeline-card-copy">
            <div className="pipeline-card-title-row">
              <strong>Google Drive</strong>
              <span className="pipeline-card-badge">30-Day Drive Trash</span>
            </div>
            <span className="pipeline-card-desc">
              Clean any Google Drive photo folder and move rejects straight to Drive Trash.
            </span>
          </div>
          <span className={`pipeline-check is-multi ${driveSelected ? "is-on" : ""}`}>
            {driveSelected && <Check size={12} />}
          </span>
        </button>
      </div>

      {!isDesktop && primarySelected && (
        <div className="cleanup-honest-callout" data-testid="cleanup-browser-notice">
          <AlertTriangle size={15} />
          <span>
            <strong>Heads up:</strong> Web browsers cannot delete photos directly from your
            phone&apos;s Camera Roll. You can still swipe fast to spot clutter &amp; copy your
            Trash checklist — or connect <strong>Google Drive</strong> / use{" "}
            <strong>DarkKnight Desktop</strong> for 1-click Trash.
          </span>
        </div>
      )}

      {isDesktop && primarySelected && (
        <div className="pipeline-subpanel">
          <div className="pipeline-setting-row">
            <div className="pipeline-setting-meta">
              <strong>Folder to clean</strong>
              {localSrc?.localPath ? (
                <code>{localSrc.localPath}</code>
              ) : (
                <span className="pipeline-account-status is-warn">
                  <span className="status-dot" aria-hidden="true" />
                  Not selected yet
                </span>
              )}
            </div>
            <button
              type="button"
              className="dk-btn dk-btn-secondary"
              data-testid="btn-cleanup-pick-folder"
              onClick={onPickLocalFolder}
            >
              <FolderOpen size={14} />
              <span>{localSrc?.localPath ? "Change" : "Choose Folder"}</span>
            </button>
          </div>
        </div>
      )}

      {driveSelected && (
        <div className="pipeline-subpanel">
          <label className="pipeline-field">
            <span>Google Drive folder name</span>
            <input
              type="text"
              className="dk-input"
              data-testid="input-cleanup-drive-folder"
              value={driveFolderName}
              onChange={(e) => onChangeDriveFolderName(e.target.value)}
              onBlur={onBlurDriveFolderName}
              placeholder="e.g. Photos or Vacation"
            />
            {!isDesktop && !driveFolderName.trim() && (
              <span className="pipeline-field-error">
                Enter a Google Drive folder name to clean.
              </span>
            )}
          </label>
          <div className="pipeline-account-row">
            <div className="pipeline-account-meta">
              <strong>Google Account</strong>
              <span className={`pipeline-account-status ${googleConnected ? "is-ok" : "is-warn"}`}>
                {googleConnected ? (
                  <Check size={12} strokeWidth={2.75} className="status-check" aria-hidden="true" />
                ) : (
                  <span className="status-dot" aria-hidden="true" />
                )}
                {googleConnected ? "Connected" : "Sign-in needed for Google Drive"}
              </span>
            </div>
            <div className="pipeline-account-actions">
              <button
                type="button"
                className={googleConnected ? "dk-btn dk-btn-secondary" : "dk-btn dk-btn-accent-outline"}
                data-testid="btn-cleanup-google-signin"
                disabled={authBusy}
                onClick={onSignIn}
              >
                {authBusy ? <Loader2 size={13} className="spin" /> : <Cloud size={13} />}
                <span>{googleConnected ? "Refresh" : "Sign in"}</span>
              </button>
              {!isDesktop && googleConnected && (
                <button type="button" className="pipeline-text-btn" onClick={onSignOut}>
                  Sign out
                </button>
              )}
            </div>
          </div>
          {!isDesktop && (
            <label className="pipeline-field">
              <span>Google App ID (Client ID)</span>
              <input
                type="text"
                className="dk-input"
                value={googleClientId}
                onChange={(e) => onChangeClientId(e.target.value)}
                onBlur={onBlurClientId}
                placeholder="1234567890-xxxx.apps.googleusercontent.com"
              />
            </label>
          )}
        </div>
      )}

      <div className="pipeline-subpanel">
        <div className="pipeline-setting-row">
          <div className="pipeline-setting-meta">
            <strong>
              <Sparkles size={13} style={{ display: "inline", verticalAlign: "-2px", marginRight: 5 }} />
              Group Similar Shots &amp; Duplicates
            </strong>
            <span>Stacks retakes together so 1 swipe right keeps the sharpest and trashes the rest.</span>
          </div>
          <div className="segmented-control" role="group" aria-label="Similar Photo Grouping">
            {BURST_SENSITIVITY_OPTIONS.map((opt) => (
              <button
                key={opt.key}
                type="button"
                className={`segmented-btn ${burstSensitivity === opt.key ? "is-active" : ""}`}
                onClick={() => onChangeBurstSensitivity(opt.key)}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
};
