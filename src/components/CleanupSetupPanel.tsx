import React from "react";
import {
  AlertTriangle,
  ArrowRight,
  BookmarkPlus,
  Camera,
  Check,
  Download,
  FolderOpen,
  HardDrive,
  Smartphone,
  Sparkles,
  Trash2,
} from "lucide-react";
import type { AppWorkflowMode } from "../types/pipeline";
import type { PwaInstallMode } from "../services/pwaInstall";
import {
  BURST_SENSITIVITY_OPTIONS,
  BurstSensitivity,
} from "../services/triageAutoEnhance";
import { BrandLogo } from "./BrandLogo";

export interface SetupInstallAppCardProps {
  installMode: PwaInstallMode;
  isIos: boolean;
  onInstallApp: () => void;
}

/**
 * Prompts browser users during initial setup to install DarkKnight as a local
 * web app / Home Screen shortcut for standalone full-screen speed, offline caching,
 * and persistent storage (while remaining transparent about browser sandbox rules).
 */
export const SetupInstallAppCard: React.FC<SetupInstallAppCardProps> = ({
  installMode,
  isIos,
  onInstallApp,
}) => {
  const canPrompt = installMode === "native" || installMode === "ios";
  return (
    <div className="setup-install-card" data-testid="setup-install-app-card">
      <div className="setup-install-icon">
        {isIos ? <BookmarkPlus size={17} /> : <Download size={17} />}
      </div>
      <div className="setup-install-copy">
        <strong>
          {installMode === "ios"
            ? "Add DarkKnight to your Home Screen"
            : "Install DarkKnight as a Local Web App"}
        </strong>
        <span>
          {installMode === "native"
            ? "Install for full-screen launch, offline speed, and persistent storage. Direct Recycle Bin deletion is available in DarkKnight Desktop."
            : installMode === "ios"
              ? "Add as a Home Screen app for full-screen swipe culling and offline caching. (iOS Safari still keeps Camera Roll delete in the Photos app via your Trash checklist.)"
              : "Install or bookmark from your browser address bar for instant app-like launch and persistent local storage."}
        </span>
      </div>
      {canPrompt && (
        <button
          type="button"
          className="dk-btn dk-btn-secondary setup-install-btn"
          data-testid="btn-setup-install-app"
          onClick={onInstallApp}
        >
          {installMode === "ios" ? "How to Add" : "Install App"}
        </button>
      )}
    </div>
  );
};

export interface RoleWelcomeGateProps {
  isDesktop: boolean;
  isStandalone: boolean;
  installMode: PwaInstallMode;
  isIos: boolean;
  gateBusy: boolean;
  onChooseRole: (mode: AppWorkflowMode) => void;
  onInstallApp: () => void;
  onTrySample: () => void;
}

/**
 * Step 1 of first-run onboarding: quick, distraction-free role picker
 * ("Clean Up My Photos" vs. "Photographer Workflow") + optional local web app install card.
 */
export const RoleWelcomeGate: React.FC<RoleWelcomeGateProps> = ({
  isDesktop,
  isStandalone,
  installMode,
  isIos,
  gateBusy,
  onChooseRole,
  onInstallApp,
  onTrySample,
}) => (
  <div className="role-welcome-gate" data-testid="role-welcome-gate">
    <div className="role-welcome-head">
      <BrandLogo size={42} framed className="role-welcome-logo" />
      <h1>How will you use DarkKnight?</h1>
      <p>Choose your setup to get started in seconds — you can switch anytime in Settings.</p>
    </div>

    <div className="role-welcome-grid">
      <button
        type="button"
        data-testid="mode-card-cleanup"
        className="role-welcome-card is-cleanup"
        onClick={() => onChooseRole("cleanup")}
      >
        <div className="role-welcome-card-top">
          <div className="role-mode-icon is-cleanup">
            <Trash2 size={20} />
          </div>
          <ArrowRight size={16} className="role-welcome-arrow" />
        </div>
        <strong>Clean Up My Photos</strong>
        <span>
          Fast photo deleter for your gallery — swipe away duplicates, blurry shots &amp; clutter.
        </span>
      </button>

      <button
        type="button"
        data-testid="mode-card-pipeline"
        className="role-welcome-card is-pipeline"
        onClick={() => onChooseRole("pipeline")}
      >
        <div className="role-welcome-card-top">
          <div className="role-mode-icon">
            <Camera size={20} />
          </div>
          <ArrowRight size={16} className="role-welcome-arrow" />
        </div>
        <strong>Photographer Workflow</strong>
        <span>
          Auto-polish RAW &amp; JPEG shoots, compare bursts, and deliver keepers to your output.
        </span>
      </button>
    </div>

    {!isDesktop && !isStandalone && (
      <SetupInstallAppCard
        installMode={installMode}
        isIos={isIos}
        onInstallApp={onInstallApp}
      />
    )}

    <div className="role-welcome-footer">
      <button
        type="button"
        className="pipeline-sandbox-link"
        data-testid="btn-gate-try-sample"
        disabled={gateBusy}
        onClick={onTrySample}
      >
        Try with sample photos
      </button>
    </div>
  </div>
);

export interface RoleModeSwitcherProps {
  mode: AppWorkflowMode;
  onSelectMode: (mode: AppWorkflowMode) => void;
}

/**
 * Compact 2-card Role Switcher rendered in the live Settings tab so users can
 * switch between Photo Deleter and Photographer Workflow anytime.
 */
export const RoleModeSwitcher: React.FC<RoleModeSwitcherProps> = ({
  mode,
  onSelectMode,
}) => (
  <div className="role-mode-picker" role="radiogroup" aria-label="Choose how you use DarkKnight">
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
        <span>Photo deleter · Swipe away duplicates &amp; clutter</span>
      </div>
      <span className={`pipeline-check is-radio ${mode === "cleanup" ? "is-on" : ""}`}>
        {mode === "cleanup" && <span className="radio-dot" />}
      </span>
    </button>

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
        <span>For photographers · Auto-enhance, RAW &amp; output delivery</span>
      </div>
      <span className={`pipeline-check is-radio ${mode === "pipeline" ? "is-on" : ""}`}>
        {mode === "pipeline" && <span className="radio-dot" />}
      </span>
    </button>
  </div>
);

export interface CleanupSetupBodyProps {
  isDesktop: boolean;
  isGate?: boolean;
  isStandalone: boolean;
  installMode: PwaInstallMode;
  isIos: boolean;
  localFolderPath: string | null;
  burstSensitivity: BurstSensitivity;
  onPickLocalFolder: () => void;
  onChangeBurstSensitivity: (s: BurstSensitivity) => void;
  onInstallApp: () => void;
}

/**
 * Toned-down Photo Deleter setup: strictly local/device gallery (no Google Drive clutter),
 * optional local web app install prompt, and similar-shot grouping preference.
 */
export const CleanupSetupBody: React.FC<CleanupSetupBodyProps> = ({
  isDesktop,
  isGate = false,
  isStandalone,
  installMode,
  isIos,
  localFolderPath,
  burstSensitivity,
  onPickLocalFolder,
  onChangeBurstSensitivity,
  onInstallApp,
}) => (
  <div className="pipeline-stage-panel" data-testid="cleanup-setup-panel">
    <div className="pipeline-panel-head">
      <h2>{isDesktop ? "Choose your photo folder" : "Ready to clean your gallery"}</h2>
      <p>
        Swipe <strong>Right</strong> to keep, swipe <strong>Left</strong> to stage in Trash.
        Nothing is removed until you confirm your Trash Queue.
      </p>
    </div>

    <div
      className="pipeline-choice-card is-selected is-static"
      data-testid={`pipeline-source-${isDesktop ? "local_folder" : "device_picker"}`}
    >
      <div className="pipeline-card-icon-well">
        {isDesktop ? <HardDrive size={18} /> : <Smartphone size={18} />}
      </div>
      <div className="pipeline-card-copy">
        <div className="pipeline-card-title-row">
          <strong>{isDesktop ? "Local Photo Folder" : "Your Device Photo Library"}</strong>
          <span className="pipeline-card-badge">
            {isDesktop ? "1-Click Recycle Bin" : "Safe Trash Checklist"}
          </span>
        </div>
        <span className="pipeline-card-desc">
          {isDesktop
            ? "Pick any folder on your computer — confirmed rejects move safely to Recycle Bin / Trash."
            : "Load photos from your gallery to swipe through duplicates, blurry shots & clutter fast."}
        </span>
      </div>
      <span className="pipeline-check is-multi is-on" aria-hidden="true">
        <Check size={12} />
      </span>
    </div>

    {isDesktop && (
      <div className="pipeline-subpanel">
        <div className="pipeline-setting-row">
          <div className="pipeline-setting-meta">
            <strong>Folder to clean</strong>
            {localFolderPath ? (
              <code>{localFolderPath}</code>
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
            <span>{localFolderPath ? "Change" : "Choose Folder"}</span>
          </button>
        </div>
      </div>
    )}

    {!isDesktop && (
      <div className="cleanup-honest-callout" data-testid="cleanup-browser-notice">
        <AlertTriangle size={15} />
        <span>
          <strong>Heads up:</strong> Mobile &amp; web browsers cannot delete directly from your
          device&apos;s Camera Roll. Swipe fast to build your Trash Queue and copy a 1-tap delete
          checklist — or use <strong>DarkKnight Desktop</strong> for direct Recycle Bin deletion.
        </span>
      </div>
    )}

    {isGate && !isDesktop && !isStandalone && (
      <SetupInstallAppCard
        installMode={installMode}
        isIos={isIos}
        onInstallApp={onInstallApp}
      />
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
